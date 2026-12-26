import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findDuplicateJsonKeys, runPublishCheck } from "../src/lib/publish-check.js";

const tempDirs: string[] = [];

function makeTempDataset(): string {
  const dir = mkdtempSync(join(tmpdir(), "nemar-publish-check-"));
  tempDirs.push(dir);
  return dir;
}

function writeCleanDataset(dir: string): void {
  writeFileSync(
    join(dir, "dataset_description.json"),
    JSON.stringify(
      {
        Name: "Auditory Oddball EEG Recordings in Healthy Adults",
        BIDSVersion: "1.9.0",
        License: "CC-BY-4.0",
        Authors: ["Ada Lovelace", "Grace Hopper"],
        EthicsApprovals: ["University IRB protocol 2024-001"],
      },
      null,
      2,
    ),
    "utf-8",
  );
  writeFileSync(
    join(dir, "LICENSE"),
    "Creative Commons Attribution 4.0 International\nhttps://creativecommons.org/licenses/by/4.0/\n",
    "utf-8",
  );
  mkdirSync(join(dir, ".nemar"), { recursive: true });
  writeFileSync(
    join(dir, ".nemar", "metadata.json"),
    JSON.stringify(
      {
        name: "Auditory Oddball EEG Recordings in Healthy Adults",
        authors: ["Ada Lovelace", "Grace Hopper"],
        license: "CC-BY-4.0",
      },
      null,
      2,
    ),
    "utf-8",
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("findDuplicateJsonKeys", () => {
  test("returns empty for unique keys", () => {
    expect(findDuplicateJsonKeys('{"Name": "x", "Nested": {"a": 1, "b": 2}}')).toEqual([]);
  });

  test("detects duplicate keys at root and nested levels", () => {
    const dupes = findDuplicateJsonKeys(
      '{"Name": "first", "Name": "second", "Items": [{"DOI": "1", "DOI": "2"}]}',
    );
    expect(dupes).toEqual(["$.Name", "$.Items[0].DOI"]);
  });
});

describe("runPublishCheck", () => {
  test("passes a clean dataset", () => {
    const dir = makeTempDataset();
    writeCleanDataset(dir);
    const result = runPublishCheck(dir);
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.summary.errors).toBe(0);
  });

  test("flags submission minimums via shared module", () => {
    const dir = makeTempDataset();
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({
        Name: "Too short",
        Authors: ["Anonymous"],
        License: "CC0-1.0",
      }),
      "utf-8",
    );
    writeFileSync(join(dir, "LICENSE"), "CC0 1.0 Universal\n", "utf-8");

    const result = runPublishCheck(dir);
    const codes = result.findings.map((f) => f.code);
    expect(result.ok).toBe(false);
    expect(codes).toContain("name_too_short");
    expect(codes).toContain("authors_missing");
    expect(codes).toContain("ethics_statement_missing");
  });

  test("flags never-data-paper DOI in SourceDatasets", () => {
    const dir = makeTempDataset();
    writeCleanDataset(dir);
    const descPath = join(dir, "dataset_description.json");
    const desc = JSON.parse(readFileSync(descPath, "utf-8")) as Record<string, unknown>;
    desc.SourceDatasets = [{ DOI: "https://doi.org/10.1038/sdata.2016.44" }];
    writeFileSync(descPath, JSON.stringify(desc, null, 2), "utf-8");

    const result = runPublishCheck(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.code === "never_data_paper_doi")).toBe(true);
  });

  test("detects and fixes missing LICENSE and metadata drift", () => {
    const dir = makeTempDataset();
    writeCleanDataset(dir);
    rmSync(join(dir, "LICENSE"));
    writeFileSync(
      join(dir, ".nemar", "metadata.json"),
      JSON.stringify({ name: "Old Name", authors: ["Old Author"], license: "MIT" }),
      "utf-8",
    );

    const before = runPublishCheck(dir);
    expect(before.ok).toBe(false);
    expect(before.findings.some((f) => f.code === "license_file_missing")).toBe(true);
    expect(before.findings.some((f) => f.code === "metadata_parity_mismatch")).toBe(true);

    const after = runPublishCheck(dir, { fix: true });
    expect(after.ok).toBe(true);
    expect(after.fixed.length).toBe(2);
    expect(readFileSync(join(dir, "LICENSE"), "utf-8")).toContain(
      "https://creativecommons.org/licenses/by/4.0/",
    );
    const synced = JSON.parse(readFileSync(join(dir, ".nemar", "metadata.json"), "utf-8")) as {
      name: string;
      license: string;
    };
    expect(synced.name).toBe("Auditory Oddball EEG Recordings in Healthy Adults");
    expect(synced.license).toBe("CC-BY-4.0");
  });

  test("detects flattened git-annex pointer and channel count mismatch", () => {
    const dir = makeTempDataset();
    writeCleanDataset(dir);
    const eegDir = join(dir, "sub-01", "eeg");
    mkdirSync(eegDir, { recursive: true });
    writeFileSync(
      join(eegDir, "sub-01_task-rest_eeg.edf"),
      "../../.git/annex/objects/ab/cd/MD5E-s10--abc.edf/MD5E-s10--abc.edf\n",
      "utf-8",
    );
    writeFileSync(
      join(eegDir, "sub-01_task-rest_eeg.json"),
      JSON.stringify({ EEGChannelCount: 4, EOGChannelCount: 1 }),
      "utf-8",
    );
    writeFileSync(
      join(eegDir, "sub-01_task-rest_channels.tsv"),
      "name\ttype\tunits\nCz\tEEG\tuV\nPz\tEEG\tuV\nEOG1\tEOG\tuV\n",
      "utf-8",
    );

    const result = runPublishCheck(dir);
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.code === "flattened_annex_pointer")).toBe(true);
    expect(result.findings.some((f) => f.code === "channel_count_mismatch")).toBe(true);
  });

  test("CLI publish check --json returns structured output", () => {
    const dir = makeTempDataset();
    writeCleanDataset(dir);
    const proc = Bun.spawnSync(
      [process.execPath, "run", "src/index.ts", "dataset", "publish", "check", dir, "--json"],
      {
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(proc.exitCode).toBe(0);
    const parsed = JSON.parse(proc.stdout.toString()) as { ok: boolean };
    expect(parsed.ok).toBe(true);
  }, 60000);

  test("preserves object-form authors with orcid and affiliations on --fix", () => {
    const dir = makeTempDataset();
    writeCleanDataset(dir);
    writeFileSync(
      join(dir, ".nemar", "metadata.json"),
      JSON.stringify(
        {
          name: "Auditory Oddball EEG Recordings in Healthy Adults",
          authors: {
            "Grace Hopper": { orcid: "0000-0001-2345-6789", affiliations: ["USN"] },
            "Ada Lovelace": { orcid: "0000-0002-3456-7890", affiliations: ["Analytical Lab"] },
          },
          license: "CC-BY-4.0",
        },
        null,
        2,
      ),
      "utf-8",
    );

    const before = runPublishCheck(dir);
    expect(before.ok).toBe(false);
    expect(before.findings.some((f) => f.code === "metadata_parity_mismatch")).toBe(true);

    const after = runPublishCheck(dir, { fix: true });
    expect(after.ok).toBe(true);
    const synced = JSON.parse(readFileSync(join(dir, ".nemar", "metadata.json"), "utf-8")) as {
      authors: Record<string, { orcid?: string; affiliations?: string[] }>;
    };
    expect(Object.keys(synced.authors)).toEqual(["Ada Lovelace", "Grace Hopper"]);
    expect(synced.authors["Ada Lovelace"]?.orcid).toBe("0000-0002-3456-7890");
    expect(synced.authors["Grace Hopper"]?.affiliations).toEqual(["USN"]);
  });

  test("treats metadata name-only drift as non-blocking warning", () => {
    const dir = makeTempDataset();
    writeCleanDataset(dir);
    writeFileSync(
      join(dir, ".nemar", "metadata.json"),
      JSON.stringify({
        name: "Server Webhook Name",
        authors: ["Ada Lovelace", "Grace Hopper"],
        license: "CC-BY-4.0",
      }),
      "utf-8",
    );

    const res = runPublishCheck(dir);
    expect(res.ok).toBe(true);
    expect(res.summary.errors).toBe(0);
    expect(res.summary.warnings).toBe(1);
    expect(res.findings[0]?.code).toBe("metadata_parity_mismatch");
    expect(res.findings[0]?.severity).toBe("warning");
  });
});
