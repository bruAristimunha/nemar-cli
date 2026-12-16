/**
 * Unit and integration tests for the compressed BIDS `.tsv.gz` reader (`shared/readers/tsv-gz.ts`;
 * issue #2951): `*_physio.tsv.gz`, `*_eyetrack.tsv.gz`, gzip member headers, bounded-memory
 * prefix streaming, and end-to-end `screenLocalDataset` coverage.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  bufferSource,
  cachedSource,
  formatCoverage,
  readerFor,
} from "../shared/identifier-readers";
import {
  TSV_GZ_MAX_INFLATED_BYTES,
  TSV_GZ_READER,
  TSV_GZ_READER_LIMITS,
} from "../shared/readers/tsv-gz";
import { screenLocalDataset } from "../src/lib/dataset-screen";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nemar-tsv-gz-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop() as string;
    rmSync(dir, { recursive: true, force: true });
  }
});

function gz(text: string): Uint8Array {
  return new Uint8Array(gzipSync(Buffer.from(text, "utf8")));
}

/** Build a gzip buffer with RFC 1952 `FNAME` and/or `FCOMMENT` set in the member header. */
function gzWithHeader(text: string, opts: { fname?: string; fcomment?: string }): Uint8Array {
  const base = gz(text);
  const enc = new TextEncoder();
  const extraParts: Uint8Array[] = [];
  let flags = base[3] as number;
  if (opts.fname !== undefined) {
    flags |= 0x08;
    extraParts.push(enc.encode(opts.fname), new Uint8Array([0]));
  }
  if (opts.fcomment !== undefined) {
    flags |= 0x10;
    extraParts.push(enc.encode(opts.fcomment), new Uint8Array([0]));
  }
  const extraLen = extraParts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(base.length + extraLen);
  out.set(base.subarray(0, 10), 0);
  out[3] = flags;
  let at = 10;
  for (const part of extraParts) {
    out.set(part, at);
    at += part.length;
  }
  out.set(base.subarray(10), at);
  return out;
}

async function scanBytes(bytes: Uint8Array, path = "sub-01/eeg/sub-01_task-rest_physio.tsv.gz") {
  const src = cachedSource(bufferSource(bytes), TSV_GZ_READER_LIMITS);
  const result = await TSV_GZ_READER.scan(src, path, TSV_GZ_READER_LIMITS);
  return { result, tally: src.tally };
}

describe("tsv-gz reader registration and coverage", () => {
  test("matches *_physio.tsv.gz and *_eyetrack.tsv.gz", () => {
    expect(readerFor("sub-01/eeg/sub-01_task-rest_physio.tsv.gz")?.id).toBe("tsv-gz");
    expect(readerFor("sub-01/beh/sub-01_task-rest_eyetrack.tsv.gz")?.id).toBe("tsv-gz");
    expect(readerFor("sub-01/func/sub-01_task-rest_stim.tsv.gz")?.id).toBe("tsv-gz");
    expect(
      formatCoverage([
        "sub-01/eeg/sub-01_task-rest_physio.tsv.gz",
        "sub-01/beh/sub-01_task-rest_eyetrack.tsv.gz",
      ]),
    ).toEqual({
      byReader: { "tsv-gz": 2 },
      unscreened: {},
    });
  });
});

describe("tsv-gz reader unit checks", () => {
  test("clean headerless numeric BIDS *_physio.tsv.gz is complete with no findings", async () => {
    const rows = Array.from(
      { length: 50 },
      (_, i) => `${(i * 0.001).toFixed(3)}\t0.42\t-1.25\t0`,
    ).join("\n");
    const { result } = await scanBytes(gz(`${rows}\n`));
    expect(result.coverage).toBe("complete");
    expect(result.findings).toEqual([]);
  });

  test("clean headered *_eyetrack.tsv.gz with numeric gaze data is complete with no findings", async () => {
    const tsv = [
      "timestamp\tgaze_x\tgaze_y\tpupil_size",
      "0.000\t512.4\t384.1\t3.2",
      "0.004\t513.0\t383.9\tn/a",
    ].join("\n");
    const { result } = await scanBytes(
      gz(`${tsv}\n`),
      "sub-01/beh/sub-01_task-rest_eyetrack.tsv.gz",
    );
    expect(result.coverage).toBe("complete");
    expect(result.findings).toEqual([]);
  });

  test("flags identifier column header as direct identifier without leaking raw values", async () => {
    const tsv = ["timestamp\tpatient_name\tdob\tcardiac", "0.001\tJane Doe\t1988-07-14\t0.51"].join(
      "\n",
    );
    const { result } = await scanBytes(gz(`${tsv}\n`));
    expect(result.coverage).toBe("complete");
    const kinds = result.findings.map((f) => f.kind);
    expect(kinds).toContain("tsv-gz-identifier-column");
    expect(result.findings.some((f) => f.severity === "identifier")).toBe(true);
    expect(JSON.stringify(result.findings)).not.toContain("Jane");
    expect(JSON.stringify(result.findings)).not.toContain("Doe");
  });

  test("flags name-like participant_id value in a headered table", async () => {
    const tsv = ["participant_id\tgaze_x\tgaze_y", "sub-Marlow\t100.1\t200.2"].join("\n");
    const { result } = await scanBytes(
      gz(`${tsv}\n`),
      "sub-01/beh/sub-01_task-rest_eyetrack.tsv.gz",
    );
    expect(result.coverage).toBe("complete");
    expect(result.findings.some((f) => f.kind === "tsv-gz-identifier-column")).toBe(true);
    expect(JSON.stringify(result.findings)).not.toContain("Marlow");
  });

  test("flags calendar timestamps finer than year as tsv-gz-date (and allows year-only 1 January)", async () => {
    const dated = ["time\tecg", "2024-03-15T10:22:01Z\t0.12"].join("\n");
    const { result } = await scanBytes(gz(`${dated}\n`));
    expect(result.coverage).toBe("complete");
    expect(result.findings.map((f) => f.kind)).toEqual(["tsv-gz-date"]);
    expect(result.findings[0]?.severity).toBe("review");

    const yearOnly = ["time\tecg", "2024-01-01T00:00:00Z\t0.12"].join("\n");
    const clean = await scanBytes(gz(`${yearOnly}\n`));
    expect(clean.result.coverage).toBe("complete");
    expect(clean.result.findings).toEqual([]);
  });

  test("flags local user paths and contact details in table rows", async () => {
    const tsv = [
      "note\tvalue",
      "exported from /Users/jsmith/biopac/session1.acq\t1.0",
      "contact alice@hospital.org for questions\t2.0",
    ].join("\n");
    const { result } = await scanBytes(gz(`${tsv}\n`));
    expect(result.coverage).toBe("complete");
    const kinds = result.findings.map((f) => f.kind);
    expect(kinds).toContain("local-user-path");
    expect(kinds).toContain("tsv-gz-freetext");
    expect(JSON.stringify(result.findings)).not.toContain("jsmith");
    expect(JSON.stringify(result.findings)).not.toContain("alice");
  });

  test("flags metadata preamble lines with identifier keys or person names", async () => {
    const tsv = ["# PatientName: Margaret Holloway", "0.001\t0.5\t0.6"].join("\n");
    const { result } = await scanBytes(gz(`${tsv}\n`));
    expect(result.coverage).toBe("complete");
    expect(result.findings.some((f) => f.kind === "tsv-gz-identifier-column")).toBe(true);
    expect(JSON.stringify(result.findings)).not.toContain("Margaret");
  });

  test("inspects RFC 1952 gzip FNAME and FCOMMENT headers for paths and contacts", async () => {
    const bytes = gzWithHeader("0.01\t0.2\n", {
      fname: "/Users/kpatel/recordings/sub01_physio.tsv",
      fcomment: "recorded by bob@clinic.edu",
    });
    const { result } = await scanBytes(bytes);
    expect(result.coverage).toBe("complete");
    const kinds = result.findings.map((f) => f.kind);
    expect(kinds).toContain("local-user-path");
    expect(kinds).toContain("tsv-gz-freetext");
    expect(JSON.stringify(result.findings)).not.toContain("kpatel");
    expect(JSON.stringify(result.findings)).not.toContain("bob");
  });

  test("large continuous numeric .tsv.gz is bounded in memory and completes cleanly", async () => {
    // > 1 MiB uncompressed numeric physio stream (> 4x TSV_GZ_MAX_INFLATED_BYTES)
    const line = "0.123456\t-1.234567\t2.345678\t0.000123\t42.5\n";
    const repeats = Math.ceil((TSV_GZ_MAX_INFLATED_BYTES * 5) / line.length);
    const bigText = line.repeat(repeats);
    expect(bigText.length).toBeGreaterThan(1024 * 1024);
    const compressed = gz(bigText);

    const { result, tally } = await scanBytes(compressed);
    expect(result.coverage).toBe("complete");
    expect(result.findings).toEqual([]);
    expect(tally.bytes).toBeLessThanOrEqual(TSV_GZ_READER_LIMITS.maxBytes);
  });

  test("corrupt or non-gzip payload returns partial (corrupt), AppleDouble returns not-applicable", async () => {
    const bad = await scanBytes(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
    expect(bad.result.coverage).toBe("partial");
    expect(bad.result.incomplete).toBe("corrupt");

    const truncatedGz = await scanBytes(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00]));
    expect(truncatedGz.result.coverage).toBe("partial");
    expect(truncatedGz.result.incomplete).toBe("corrupt");

    const appleDouble = await scanBytes(new Uint8Array([0x00, 0x05, 0x16, 0x07, 0x00, 0x02]));
    expect(appleDouble.result.coverage).toBe("not-applicable");
  });
});

describe("tsv-gz end-to-end via screenLocalDataset", () => {
  test("clean BIDS dataset with *_physio.tsv.gz and *_eyetrack.tsv.gz achieves clean status", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "sub-01", "eeg"), { recursive: true });
    mkdirSync(join(dir, "sub-01", "beh"), { recursive: true });
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({ Name: "Physio Test", BIDSVersion: "1.9.0" }),
    );
    writeFileSync(
      join(dir, "sub-01", "eeg", "sub-01_task-rest_physio.tsv.gz"),
      gz("0.1\t0.2\t0.3\n0.2\t0.3\t0.4\n"),
    );
    writeFileSync(
      join(dir, "sub-01", "beh", "sub-01_task-rest_eyetrack.tsv.gz"),
      gz("timestamp\tgaze_x\tgaze_y\n0.0\t500.0\t400.0\n0.01\t501.2\t399.8\n"),
    );

    const screen = await screenLocalDataset(dir, { committed: false });
    expect(screen.status).toBe("clean");
    expect(screen.report.scan?.unscreened_formats).toEqual({});
    expect(screen.report.scan?.read_by_format?.["tsv-gz"]).toEqual({
      files: 2,
      read: 2,
      partial: 0,
      failed: 0,
    });
  });

  test("BIDS dataset with PII in *_physio.tsv.gz produces direct-identifiers verdict", async () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, "sub-01", "eeg"), { recursive: true });
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({ Name: "Physio PII", BIDSVersion: "1.9.0" }),
    );
    writeFileSync(
      join(dir, "sub-01", "eeg", "sub-01_task-rest_physio.tsv.gz"),
      gz("timestamp\tpatient_name\tecg\n0.0\tJohn Smith\t0.15\n"),
    );

    const screen = await screenLocalDataset(dir, { committed: false });
    expect(screen.status).toBe("direct-identifiers");
    expect(screen.report.scan?.findings_by_kind?.["tsv-gz-identifier-column"]).toBe(1);
  });
});
