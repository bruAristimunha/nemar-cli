import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChannelQcVerdict,
  applyChannelQcToTsv,
  classifyChannelSamples,
  longestConstantRun,
  scanDatasetChannelsTsv,
} from "../src/lib/qc-channels.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nemar-qc-channels-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("qc-channels detector", () => {
  test("clean sinusoidal channel passes", () => {
    const samples = Array.from({ length: 200 }, (_, i) => Math.sin(i * 0.2));
    const verdict = classifyChannelSamples(samples, 10, 0.7);
    expect(verdict.bad).toBe(false);
    expect(verdict.reason).toBeNull();
  });

  test("short 1-second quantized plateau is not over-marked as flat", () => {
    const samples = [
      ...Array.from({ length: 10 }, () => 1.5),
      ...Array.from({ length: 190 }, (_, i) => Math.sin(i * 0.2)),
    ];
    expect(longestConstantRun(samples)).toBe(10);
    expect(classifyChannelSamples(samples, 10, 0.7).bad).toBe(false);
  });

  test("long constant run >= max(10s, 25 samples) is marked flat", () => {
    const samples = [
      ...Array.from({ length: 100 }, () => 0),
      ...Array.from({ length: 100 }, (_, i) => Math.sin(i * 0.2)),
    ];
    const verdict = classifyChannelSamples(samples, 10, 0.7);
    expect(verdict.bad).toBe(true);
    expect(verdict.reason).toBe("flat");
  });

  test("railed channel pinned at ceiling >= 50% is marked railed", () => {
    const samples = [
      ...Array.from({ length: 110 }, () => 100),
      ...Array.from({ length: 90 }, (_, i) => i % 10),
    ];
    const verdict = classifyChannelSamples(samples, 10, 10);
    expect(verdict.bad).toBe(true);
    expect(verdict.reason).toBe("railed");
  });

  test("very weak channel below 2e-3 * medianGoodStd is marked weak", () => {
    const samples = Array.from({ length: 200 }, (_, i) => 0.0001 * Math.sin(i * 0.3));
    const verdict = classifyChannelSamples(samples, 10, 1.0);
    expect(verdict.bad).toBe(true);
    expect(verdict.reason).toBe("weak");
  });

  test("applyChannelQcToTsv updates status=bad and preserves existing bad rows", () => {
    const dir = makeTempDir();
    const tsvPath = join(dir, "sub-01_task-rest_channels.tsv");
    writeFileSync(
      tsvPath,
      [
        "name\ttype\tunits\tstatus\tstatus_description",
        "Cz\tEEG\tuV\tgood\tn/a",
        "Pz\tEEG\tuV\tgood\tn/a",
        "Oz\tEEG\tuV\tbad\tmanual upstream exclusion",
      ].join("\n"),
      "utf-8",
    );

    const verdicts = new Map<string, ChannelQcVerdict>([
      ["Pz", { bad: true, reason: "flat", description: "flat/constant signal" }],
      ["Oz", { bad: true, reason: "railed", description: "should not overwrite" }],
    ]);
    const changed = applyChannelQcToTsv(tsvPath, verdicts);
    expect(changed).toBe(1);

    const updated = readFileSync(tsvPath, "utf-8");
    expect(updated).toContain("Pz\tEEG\tuV\tbad\tflat/constant signal");
    expect(updated).toContain("Oz\tEEG\tuV\tbad\tmanual upstream exclusion");

    const scan = scanDatasetChannelsTsv(dir);
    expect(scan.filesScanned).toBe(1);
    expect(scan.findings.length).toBe(2);
  });
});
