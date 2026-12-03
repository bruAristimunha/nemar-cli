/**
 * Enrichment finds the README by the one shared name list (#1754).
 *
 * `enrichDataset` used to look for `README.md`, `README` and `readme.md` only, so a dataset whose
 * README is `README.rst` or `README.txt` (both allowed by BIDS, and read by the submission gate and
 * the anonymity sweep) was skipped with "No README found in repository" and never enriched. It now
 * picks the file through `README_CANDIDATES` like those two.
 *
 * The real `enrichDataset` runs, against a real in-memory SQLite database and a local `Bun.serve`
 * fake GitHub (through `NEMAR_GITHUB_API_URL`). The README blob is refused (HTTP 400) on purpose:
 * the run then stops the moment it asks for the README, so no model is called, and what the test
 * asserts is which blob was asked for, and that the run was not skipped as "no README".
 *
 * CI TIER: unit-pure. Offline: the only network is the loopback fake.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { README_CANDIDATES } from "../../shared/readme-candidates";
import { type FakeGithubServer, json, startFakeGithub } from "../../test/helpers/fetch-counter";
import { enrichDataset } from "../src/services/enrich-dataset";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const REPO = "nm099991";
const COMMIT_SHA = "c0".repeat(20);
const TREE_SHA = "e0".repeat(20);

/** The root files of the fake dataset repository, by path; the blob sha is `blob-<path>`. */
let rootFiles: string[] = [];
let fake: FakeGithubServer;

beforeAll(() => {
  fake = startFakeGithub({
    [`GET /repos/nemarDatasets/${REPO}`]: () => json(200, { default_branch: "main" }),
    [`GET /repos/nemarDatasets/${REPO}/commits/main`]: () =>
      json(200, { sha: COMMIT_SHA, commit: { tree: { sha: TREE_SHA } } }),
    [`GET /repos/nemarDatasets/${REPO}/git/trees/${TREE_SHA}`]: () =>
      json(200, {
        sha: TREE_SHA,
        truncated: false,
        tree: rootFiles.map((path) => ({
          path,
          mode: "100644",
          type: "blob",
          sha: `blob-${path}`,
          size: 10,
        })),
      }),
    // Every blob read is refused with a status GitHub does not retry, so the run ends at its first
    // read of a file.
    ...Object.fromEntries(
      [...README_CANDIDATES, "readme.md", "Readme.RST", "dataset_description.json"].map((path) => [
        `GET /repos/nemarDatasets/${REPO}/git/blobs/blob-${path}`,
        () => json(400, { message: "the test stops here" }),
      ]),
    ),
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = fake.url;
});

afterAll(() => {
  fake.stop();
  Reflect.deleteProperty(globalThis, "NEMAR_GITHUB_API_URL");
});

let db: Database;

beforeEach(() => {
  fake.reset();
  rootFiles = [];
  db = freshDb();
  db.prepare(
    `INSERT INTO users (id, username, email, github_username, status, role)
     VALUES (7, 'owner', 'owner@example.org', 'owner-gh', 'approved', 'user')`,
  ).run();
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, description, owner_user_id, status, visibility,
                           is_sandbox, github_repo)
     VALUES (?, 'A study', 'description', 7, 'active', 'public', 0, ?)`,
  ).run(REPO, `nemarDatasets/${REPO}`);
});

function envFor(): Bindings {
  return {
    DB: realD1(db),
    ANTHROPIC_API_KEY: "test-key",
    // Never reached: the run ends at the README blob. Pointed at the fake so a stray call stays local.
    ANTHROPIC_BASE_URL: fake.url,
    ANTHROPIC_WORKSPACE_ID: "wrkspc_test",
    GITHUB_ADMIN_PAT: "fake-pat",
  } as unknown as Bindings;
}

function blobReads(): string[] {
  return fake.calls
    .filter((c) => c.method === "GET" && c.path.includes("/git/blobs/"))
    .map((c) => c.path.split("/git/blobs/")[1] as string);
}

describe("enrichment finds the README through the shared name list", () => {
  for (const name of README_CANDIDATES) {
    test(`a dataset whose only README is ${name} is not skipped as having none`, async () => {
      rootFiles = [name, "dataset_description.json"];
      const out = await enrichDataset(envFor(), { datasetId: REPO, clientCommits: true });
      const body = out.body as Record<string, unknown>;
      expect(body.error).not.toBe("No README found in repository");
      expect(body.skipped).toBeUndefined();
      // The run read the README's blob first, and no other file's.
      expect(blobReads()[0]).toBe(`blob-${name}`);
    });
  }

  // Enrichment always found a lowercase `readme.md`; moving to the shared list must not lose it.
  test("a dataset whose only README is the legacy readme.md is still enriched", async () => {
    rootFiles = ["readme.md", "dataset_description.json"];
    const out = await enrichDataset(envFor(), { datasetId: REPO, clientCommits: true });
    expect((out.body as Record<string, unknown>).skipped).toBeUndefined();
    expect(blobReads()[0]).toBe("blob-readme.md");
  });

  // It is the only other casing: the gate, the sweep and the review read no other one.
  for (const name of ["Readme.RST", "readme.rst", "Readme.md"]) {
    test(`a dataset whose only README is ${name} has none, as for the gate and the sweep`, async () => {
      rootFiles = [name, "dataset_description.json"];
      const out = await enrichDataset(envFor(), { datasetId: REPO, clientCommits: true });
      expect(out.body).toEqual({ error: "No README found in repository", skipped: true });
      expect(blobReads()).toEqual([]);
    });
  }

  test("an exact-case README wins over a differently cased one", async () => {
    rootFiles = ["readme.md", "README.txt", "dataset_description.json"];
    await enrichDataset(envFor(), { datasetId: REPO, clientCommits: true });
    expect(blobReads()[0]).toBe("blob-README.txt");
  });

  test("with two README forms the first in README_CANDIDATES order is the one read", async () => {
    rootFiles = ["README.txt", "README.rst", "dataset_description.json"];
    await enrichDataset(envFor(), { datasetId: REPO, clientCommits: true });
    expect(blobReads()[0]).toBe("blob-README.rst");
  });

  test("a dataset with no README form is skipped, as before", async () => {
    rootFiles = ["dataset_description.json", "participants.tsv"];
    const out = await enrichDataset(envFor(), { datasetId: REPO, clientCommits: true });
    expect(out.ok).toBe(true);
    expect(out.body).toEqual({ error: "No README found in repository", skipped: true });
    expect(blobReads()).toEqual([]);
  });
});
