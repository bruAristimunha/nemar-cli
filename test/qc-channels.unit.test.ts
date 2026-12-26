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

  test("scans real EDF binary and updates *_channels.tsv with --fix", () => {
    const dir = makeTempDir();
    const numSignals = 2;
    const samplesPerRec = 50;
    const numRecs = 4;
    const headerBytes = 256 + numSignals * 256;
    const buf = Buffer.alloc(headerBytes + numRecs * numSignals * samplesPerRec * 2);

    buf.write("0       ", 0, "ascii");
    buf.write(String(headerBytes).padEnd(8, " "), 184, "ascii");
    buf.write(String(numRecs).padEnd(8, " "), 236, "ascii");
    buf.write("1       ".padEnd(8, " "), 244, "ascii");
    buf.write(String(numSignals).padEnd(4, " "), 252, "ascii");
    buf.write("Cz              ", 256, "ascii");
    buf.write("FlatCh          ", 256 + 16, "ascii");

    const sprOffset = 256 + numSignals * (16 + 80 + 8 + 8 + 8 + 8 + 8 + 80);
    buf.write(String(samplesPerRec).padEnd(8, " "), sprOffset, "ascii");
    buf.write(String(samplesPerRec).padEnd(8, " "), sprOffset + 8, "ascii");

    let offset = headerBytes;
    for (let r = 0; r < numRecs; r += 1) {
      for (let s = 0; s < samplesPerRec; s += 1) {
        buf.writeInt16LE(Math.round(Math.sin((r * samplesPerRec + s) * 0.2) * 1000), offset);
        offset += 2;
      }
      for (let s = 0; s < samplesPerRec; s += 1) {
        buf.writeInt16LE(0, offset);
        offset += 2;
      }
    }

    writeFileSync(join(dir, "sub-01_task-rest_eeg.edf"), buf);
    writeFileSync(
      join(dir, "sub-01_task-rest_channels.tsv"),
      "name\ttype\tunits\tstatus\tstatus_description\nCz\tEEG\tuV\tgood\tn/a\nFlatCh\tEEG\tuV\tgood\tn/a\n",
      "utf-8",
    );

    const res = scanDatasetChannelsTsv(dir, { fix: true });
    expect(res.recordingsInspected).toBe(1);
    expect(res.updatedFiles).toEqual(["sub-01_task-rest_channels.tsv"]);
    expect(res.findings.some((f) => f.channel === "FlatCh" && f.reason === "flat")).toBe(true);
    expect(readFileSync(join(dir, "sub-01_task-rest_channels.tsv"), "utf-8")).toContain(
      "FlatCh\tEEG\tuV\tbad\t",
    );
  });

  test("scans real BrainVision .vhdr/.eeg pair and marks flat channel bad", () => {
    const dir = makeTempDir();
    const numChannels = 2;
    const totalSamples = 200;
    const data = Buffer.alloc(totalSamples * numChannels * 4);
    for (let s = 0; s < totalSamples; s += 1) {
      data.writeFloatLE(Math.sin(s * 0.25) * 10, s * 8);
      data.writeFloatLE(0, s * 8 + 4);
    }

    writeFileSync(join(dir, "sub-01_task-bv_eeg.eeg"), data);
    writeFileSync(
      join(dir, "sub-01_task-bv_eeg.vhdr"),
      [
        "[Common Infos]",
        "DataFile=sub-01_task-bv_eeg.eeg",
        "DataFormat=BINARY",
        "DataOrientation=MULTIPLEXED",
        "NumberOfChannels=2",
        "SamplingInterval=100000",
        "[Binary Infos]",
        "BinaryFormat=IEEE_FLOAT_32",
        "[Channel Infos]",
        "Ch1=Pz,,1,uV",
        "Ch2=DeadCh,,1,uV",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(dir, "sub-01_task-bv_channels.tsv"),
      "name\ttype\tunits\nPz\tEEG\tuV\nDeadCh\tEEG\tuV\n",
      "utf-8",
    );

    const res = scanDatasetChannelsTsv(dir, { fix: true });
    expect(res.recordingsInspected).toBe(1);
    expect(res.updatedFiles).toEqual(["sub-01_task-bv_channels.tsv"]);
    expect(res.findings.some((f) => f.channel === "DeadCh" && f.reason === "flat")).toBe(true);
    expect(readFileSync(join(dir, "sub-01_task-bv_channels.tsv"), "utf-8")).toContain(
      "DeadCh\tEEG\tuV\tbad\t",
    );
  });
});
