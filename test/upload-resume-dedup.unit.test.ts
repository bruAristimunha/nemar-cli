/**
 * Unit tests for upload resume target resolution and dedup self-match exclusion (#2946).
 *
 * Real HTTP against a local Bun.serve stand-in, real temporary git repositories,
 * and isolated NEMAR_CONFIG_DIR. No mocks.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUploadCommand } from "../src/commands/dataset";
import type { Dataset } from "../src/lib/api/datasets";
import { readLocalConfig, writeLocalConfig } from "../src/lib/dataset-config";
import {
  buildLocalConfigFromDataset,
  checkResumeTargetEligibility,
  filterBlockingDuplicateMatches,
  parseNemarDatasetIdFromRemoteUrl,
  resolveResumeTargetStep,
} from "../src/lib/upload/resume";

function makeDataset(overrides: Partial<Dataset> = {}): Dataset {
  return {
    id: 1,
    dataset_id: "nm001314",
    name: "Large EEG Study",
    description: null,
    owner_username: "alice",
    status: "active",
    visibility: "private",
    github_repo: "nemarDatasets/nm001314",
    concept_doi: null,
    latest_version: null,
    withdrawn_at: null,
    created_at: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

let server: ReturnType<typeof Bun.serve> | undefined;
let datasetsById = new Map<string, Dataset>();
let configDir: string;
let datasetDir: string;
let previousApiUrl: string | undefined;
let previousConfigDir: string | undefined;

beforeAll(() => {
  previousApiUrl = process.env.TEST_API_URL;
  previousConfigDir = process.env.NEMAR_CONFIG_DIR;
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const match = url.pathname.match(/^\/datasets\/([^/]+)$/);
      if (match) {
        const ds = datasetsById.get(match[1]);
        if (!ds) return Response.json({ error: "Dataset not found" }, { status: 404 });
        return Response.json({ dataset: ds });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });
  process.env.TEST_API_URL = `http://localhost:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (previousApiUrl === undefined) delete process.env.TEST_API_URL;
  else process.env.TEST_API_URL = previousApiUrl;
  if (previousConfigDir === undefined) delete process.env.NEMAR_CONFIG_DIR;
  else process.env.NEMAR_CONFIG_DIR = previousConfigDir;
});

beforeEach(() => {
  datasetsById = new Map<string, Dataset>();
  configDir = mkdtempSync(join(tmpdir(), "nemar-resume-cfg-"));
  datasetDir = mkdtempSync(join(tmpdir(), "nemar-resume-ds-"));
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      activeAccount: "alice",
      accounts: { alice: { apiKey: "test-key", username: "alice" } },
    }),
  );
  process.env.NEMAR_CONFIG_DIR = configDir;
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
  rmSync(datasetDir, { recursive: true, force: true });
});

function initGitWithRemote(dir: string, remoteUrl: string): void {
  const init = Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  expect(init.exitCode).toBe(0);
  const add = Bun.spawnSync(["git", "remote", "add", "origin", remoteUrl], { cwd: dir });
  expect(add.exitCode).toBe(0);
}

describe("filterBlockingDuplicateMatches (#2946)", () => {
  test("excludes self-match when resuming into the same target nm repository", () => {
    const matches = [{ dataset_id: "nm001314", doi: "10.60600/YU/EZOCCC" }];
    expect(filterBlockingDuplicateMatches(matches, "nm001314")).toEqual([]);
    expect(filterBlockingDuplicateMatches(matches, "NM001314")).toEqual([]);
  });

  test("preserves real cross-dataset duplicate blockers while excluding self-match", () => {
    const matches = [
      { dataset_id: "nm001314", doi: "10.60600/YU/EZOCCC" },
      { dataset_id: "nm000512", doi: "10.60600/YU/EZOCCC" },
    ];
    expect(filterBlockingDuplicateMatches(matches, "nm001314")).toEqual([
      { dataset_id: "nm000512", doi: "10.60600/YU/EZOCCC" },
    ]);
  });

  test("rejects all matching repositories on a fresh upload (no resume target)", () => {
    const matches = [{ dataset_id: "nm000512", doi: "10.60600/YU/EZOCCC" }];
    expect(filterBlockingDuplicateMatches(matches, null)).toEqual(matches);
    expect(filterBlockingDuplicateMatches(matches, undefined)).toEqual(matches);
  });
});

describe("parseNemarDatasetIdFromRemoteUrl", () => {
  test("parses SSH, HTTPS, and sandbox nemarDatasets remotes", () => {
    expect(parseNemarDatasetIdFromRemoteUrl("git@github.com:nemarDatasets/nm001314.git")).toBe(
      "nm001314",
    );
    expect(parseNemarDatasetIdFromRemoteUrl("https://github.com/nemarDatasets/nm001314.git")).toBe(
      "nm001314",
    );
    expect(parseNemarDatasetIdFromRemoteUrl("https://github.com/nemarDatasets/nm001314")).toBe(
      "nm001314",
    );
    expect(
      parseNemarDatasetIdFromRemoteUrl("ssh://git@github.com/nemarDatasets/xx000042.git"),
    ).toBe("xx000042");
    expect(parseNemarDatasetIdFromRemoteUrl("https://github.com/NEMARDATASETS/NM001314")).toBe(
      "nm001314",
    );
  });

  test("returns null for non-NEMAR remotes and non-upload prefixes", () => {
    expect(
      parseNemarDatasetIdFromRemoteUrl("https://github.com/OpenNeuroDatasets/ds000117.git"),
    ).toBeNull();
    expect(parseNemarDatasetIdFromRemoteUrl("git@github.com:alice/nm001314.git")).toBeNull();
    expect(
      parseNemarDatasetIdFromRemoteUrl("https://github.com/nemarDatasets/on000123.git"),
    ).toBeNull();
    expect(
      parseNemarDatasetIdFromRemoteUrl("https://github.com/nemarDatasets/.github.git"),
    ).toBeNull();
  });
});

describe("checkResumeTargetEligibility", () => {
  test("allows an active unfinished private dataset owned by the caller", () => {
    expect(checkResumeTargetEligibility(makeDataset(), "alice")).toEqual({ eligible: true });
    expect(checkResumeTargetEligibility(makeDataset(), "ALICE")).toEqual({ eligible: true });
  });

  test("rejects another user's repository", () => {
    const res = checkResumeTargetEligibility(makeDataset({ owner_username: "bob" }), "alice");
    expect(res.eligible).toBe(false);
    if (!res.eligible) expect(res.reason).toBe("not-owner");
  });

  test("rejects public or already-published datasets", () => {
    const pub = checkResumeTargetEligibility(makeDataset({ visibility: "public" }), "alice");
    expect(pub.eligible).toBe(false);
    if (!pub.eligible) expect(pub.reason).toBe("already-published");

    const withDoi = checkResumeTargetEligibility(
      makeDataset({ concept_doi: "10.18112/nemar.nm001314" }),
      "alice",
    );
    expect(withDoi.eligible).toBe(false);
    if (!withDoi.eligible) expect(withDoi.reason).toBe("already-published");

    const withVersion = checkResumeTargetEligibility(
      makeDataset({ latest_version: "1.0.0" }),
      "alice",
    );
    expect(withVersion.eligible).toBe(false);
    if (!withVersion.eligible) expect(withVersion.reason).toBe("already-published");
  });

  test("rejects inactive or withdrawn datasets", () => {
    const archived = checkResumeTargetEligibility(makeDataset({ status: "archived" }), "alice");
    expect(archived.eligible).toBe(false);
    if (!archived.eligible) expect(archived.reason).toBe("not-active");

    const withdrawn = checkResumeTargetEligibility(
      makeDataset({ withdrawn_at: "2026-12-05T00:00:00.000Z" }),
      "alice",
    );
    expect(withdrawn.eligible).toBe(false);
    if (!withdrawn.eligible) expect(withdrawn.reason).toBe("withdrawn");
  });
});

describe("resolveResumeTargetStep", () => {
  test("auto-detects caller's unfinished private nm repo from git origin and writes local config", async () => {
    datasetsById.set("nm001314", makeDataset());
    initGitWithRemote(datasetDir, "git@github.com:nemarDatasets/nm001314.git");

    const res = await resolveResumeTargetStep(datasetDir, {}, { username: "alice" });
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.value.source).toBe("git-remote");
      expect(res.value.config?.dataset_id).toBe("nm001314");
      expect(res.value.config?.ssh_url).toBe("git@github.com:nemarDatasets/nm001314.git");
    }
    expect(readLocalConfig(datasetDir)?.dataset_id).toBe("nm001314");
  });

  test("honors explicit --resume <id> and skips writing local config on --dry-run", async () => {
    datasetsById.set("nm001314", makeDataset());

    const res = await resolveResumeTargetStep(
      datasetDir,
      { resume: "nm001314", dryRun: true },
      { username: "alice" },
    );
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.value.source).toBe("flag");
      expect(res.value.config?.dataset_id).toBe("nm001314");
    }
    expect(readLocalConfig(datasetDir)).toBeNull();
  });

  test("fails when auto-detected or --resume target belongs to another user or is published", async () => {
    datasetsById.set("nm001314", makeDataset({ owner_username: "bob" }));
    initGitWithRemote(datasetDir, "git@github.com:nemarDatasets/nm001314.git");

    const otherOwner = await resolveResumeTargetStep(datasetDir, {}, { username: "alice" });
    expect(otherOwner.status).toBe("fail");

    datasetsById.set("nm001315", makeDataset({ dataset_id: "nm001315", visibility: "public" }));
    const published = await resolveResumeTargetStep(
      datasetDir,
      { resume: "nm001315" },
      { username: "alice" },
    );
    expect(published.status).toBe("fail");
  });

  test("fails on conflicting --resume and existing .nemar/config.json, or invalid flags", async () => {
    writeLocalConfig(
      datasetDir,
      buildLocalConfigFromDataset(makeDataset({ dataset_id: "nm001314" })),
    );

    const conflict = await resolveResumeTargetStep(
      datasetDir,
      { resume: "nm009999" },
      { username: "alice" },
    );
    expect(conflict.status).toBe("fail");

    const combined = await resolveResumeTargetStep(
      datasetDir,
      { resume: "nm001314", datasetId: "nm099998" },
      { username: "alice" },
    );
    expect(combined.status).toBe("fail");

    const invalid = await resolveResumeTargetStep(
      datasetDir,
      { resume: "ds000117" },
      { username: "alice" },
    );
    expect(invalid.status).toBe("fail");
  });

  test("ignores non-NEMAR git remotes and treats them as fresh uploads", async () => {
    initGitWithRemote(datasetDir, "https://github.com/alice/my-eeg-dataset.git");

    const res = await resolveResumeTargetStep(datasetDir, {}, { username: "alice" });
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      expect(res.value.source).toBe("none");
      expect(res.value.config).toBeNull();
    }
  });

  test("exposes --resume option on createUploadCommand", () => {
    const option = createUploadCommand().options.find((o) => o.long === "--resume");
    expect(option).toBeDefined();
    expect(option?.attributeName()).toBe("resume");
  });
});
