/**
 * Quantized-safe bad-channel detector for `nemar dataset qc-channels`.
 *
 * Includes pure-TS binary readers for EDF (int16 LE), BDF (int24 LE), and
 * BrainVision `.vhdr`/`.eeg` (`INT_16`, `UINT_16`, `IEEE_FLOAT_32`) so `--fix`
 * inspects real recordings on disk and updates `*_channels.tsv` end-to-end.
 *
 * Designed so short quantized plateaus (e.g. 1-second steps on low-bit fNIRS/EEG
 * ADCs) are not over-marked, while genuinely flat, railed/saturated, or very
 * weak channels are flagged with canonical `status_description` values.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

export type ChannelQcReason = "flat" | "railed" | "weak";

export interface ChannelQcVerdict {
  bad: boolean;
  reason: ChannelQcReason | null;
  description: string | null;
}

export interface ChannelQcFinding {
  file: string;
  channel: string;
  reason: ChannelQcReason;
  description: string;
}

export interface ChannelQcResult {
  ok: boolean;
  path: string;
  filesScanned: number;
  recordingsInspected: number;
  findings: ChannelQcFinding[];
  updatedFiles: string[];
}

export interface RecordingSignals {
  channelNames: string[];
  samplingFrequencyHz: number;
  channels: number[][];
}

export const MIN_FLAT_SECONDS = 10;
export const MIN_FLAT_SAMPLES = 25;
export const WEAK_STD_RATIO = 2e-3;
export const RAILED_FRACTION_THRESHOLD = 0.5;

const SKIP_DIRS = new Set([".git", "node_modules", "derivatives", ".venv", "__pycache__"]);

const REASON_DESCRIPTIONS: Record<ChannelQcReason, string> = {
  flat: "flat/constant signal detected by automated QC",
  railed: "railed/saturated signal detected by automated QC",
  weak: "very weak signal variance relative to median good channel",
};

/** Compute population standard deviation of finite samples. */
export function channelStd(samples: readonly number[]): number {
  let count = 0;
  let mean = 0;
  let m2 = 0;
  for (const v of samples) {
    if (!Number.isFinite(v)) continue;
    count += 1;
    const delta = v - mean;
    mean += delta / count;
    const delta2 = v - mean;
    m2 += delta * delta2;
  }
  if (count === 0) return 0;
  return Math.sqrt(m2 / count);
}

/** Longest contiguous run of identical finite values. */
export function longestConstantRun(samples: readonly number[]): number {
  let best = 0;
  let current = 0;
  let prev: number | null = null;
  for (const v of samples) {
    if (!Number.isFinite(v)) {
      current = 0;
      prev = null;
      continue;
    }
    if (prev !== null && v === prev) {
      current += 1;
    } else {
      current = 1;
      prev = v;
    }
    if (current > best) best = current;
  }
  return best;
}

/** Compute median of a non-empty list of finite numbers. */
function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] as number;
  return ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/**
 * Classify a single channel's time series as clean, flat, railed, or very weak.
 */
export function classifyChannelSamples(
  samples: readonly number[],
  samplingFrequencyHz: number,
  medianGoodStd: number,
): ChannelQcVerdict {
  const finite = samples.filter((v) => Number.isFinite(v));
  if (finite.length === 0) {
    return { bad: true, reason: "flat", description: REASON_DESCRIPTIONS.flat };
  }

  let minVal = finite[0] as number;
  let maxVal = finite[0] as number;
  for (const v of finite) {
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }

  if (maxVal === minVal) {
    return { bad: true, reason: "flat", description: REASON_DESCRIPTIONS.flat };
  }

  if (maxVal > minVal) {
    let atExtreme = 0;
    for (const v of finite) {
      if (v === minVal || v === maxVal) atExtreme += 1;
    }
    if (atExtreme / finite.length >= RAILED_FRACTION_THRESHOLD) {
      return { bad: true, reason: "railed", description: REASON_DESCRIPTIONS.railed };
    }
  }

  const minFlatLen = Math.max(
    MIN_FLAT_SAMPLES,
    Math.ceil(Math.max(0, samplingFrequencyHz) * MIN_FLAT_SECONDS),
  );
  if (longestConstantRun(finite) >= minFlatLen) {
    return { bad: true, reason: "flat", description: REASON_DESCRIPTIONS.flat };
  }

  const std = channelStd(finite);
  if (medianGoodStd > 0 && std < WEAK_STD_RATIO * medianGoodStd) {
    return { bad: true, reason: "weak", description: REASON_DESCRIPTIONS.weak };
  }

  return { bad: false, reason: null, description: null };
}

/**
 * Read channel samples from an EDF (int16 LE) or BDF (int24 LE) file.
 */
export function readEdfBdfSignals(filePath: string): RecordingSignals | null {
  const buf = readFileSync(filePath);
  if (buf.length < 256) return null;

  const isBdf = buf[0] === 0xff && buf.subarray(1, 8).toString("ascii") === "BIOSEMI";
  const sampleBytes = isBdf ? 3 : 2;
  const headerBytes = Number.parseInt(buf.subarray(184, 192).toString("ascii").trim(), 10);
  const numRecords = Number.parseInt(buf.subarray(236, 244).toString("ascii").trim(), 10);
  const recordDuration = Number.parseFloat(buf.subarray(244, 252).toString("ascii").trim());
  const numSignals = Number.parseInt(buf.subarray(252, 256).toString("ascii").trim(), 10);

  if (
    !Number.isFinite(headerBytes) ||
    !Number.isFinite(numSignals) ||
    numSignals <= 0 ||
    buf.length < headerBytes
  ) {
    return null;
  }

  const labels: string[] = [];
  for (let ch = 0; ch < numSignals; ch += 1) {
    const start = 256 + ch * 16;
    labels.push(
      buf
        .subarray(start, start + 16)
        .toString("ascii")
        .trim(),
    );
  }

  const samplesPerRecordOffset = 256 + numSignals * (16 + 80 + 8 + 8 + 8 + 8 + 8 + 80);
  const samplesPerRecord: number[] = [];
  for (let ch = 0; ch < numSignals; ch += 1) {
    const start = samplesPerRecordOffset + ch * 8;
    const count = Number.parseInt(
      buf
        .subarray(start, start + 8)
        .toString("ascii")
        .trim(),
      10,
    );
    samplesPerRecord.push(Number.isFinite(count) && count > 0 ? count : 0);
  }

  const recordBytes = samplesPerRecord.reduce((sum, n) => sum + n * sampleBytes, 0);
  if (recordBytes <= 0) return null;

  const availableRecords = Math.floor((buf.length - headerBytes) / recordBytes);
  const totalRecords =
    Number.isFinite(numRecords) && numRecords > 0
      ? Math.min(numRecords, availableRecords)
      : availableRecords;
  if (totalRecords <= 0) return null;

  const channels: number[][] = Array.from({ length: numSignals }, () => []);
  let offset = headerBytes;
  for (let rec = 0; rec < totalRecords; rec += 1) {
    for (let ch = 0; ch < numSignals; ch += 1) {
      const n = samplesPerRecord[ch] ?? 0;
      const target = channels[ch] as number[];
      for (let s = 0; s < n; s += 1) {
        if (isBdf) {
          const b0 = buf[offset] ?? 0;
          const b1 = buf[offset + 1] ?? 0;
          const b2 = buf[offset + 2] ?? 0;
          let val = b0 | (b1 << 8) | (b2 << 16);
          if (val & 0x800000) val -= 0x1000000;
          target.push(val);
        } else {
          target.push(buf.readInt16LE(offset));
        }
        offset += sampleBytes;
      }
    }
  }

  const firstCount = samplesPerRecord[0] ?? 0;
  const samplingFrequencyHz =
    Number.isFinite(recordDuration) && recordDuration > 0 && firstCount > 0
      ? firstCount / recordDuration
      : 100;

  return { channelNames: labels, samplingFrequencyHz, channels };
}

/**
 * Read channel samples from a BrainVision `.vhdr` + `.eeg` pair.
 * Supports `INT_16`, `UINT_16`, and `IEEE_FLOAT_32` binary formats (MULTIPLEXED/VECTORIZED).
 */
export function readBrainVisionSignals(vhdrPath: string): RecordingSignals | null {
  if (!existsSync(vhdrPath)) return null;
  const text = readFileSync(vhdrPath, "utf-8");
  const lines = text.split(/\r?\n/);

  let dataFile = "";
  let dataFormat = "BINARY";
  let dataOrientation = "MULTIPLEXED";
  let binaryFormat = "INT_16";
  let numChannels = 0;
  let samplingIntervalUs = 0;
  const channelNames: string[] = [];

  let section = "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).toLowerCase();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();

    if (section === "common infos") {
      if (key === "DataFile") dataFile = val;
      else if (key === "DataFormat") dataFormat = val.toUpperCase();
      else if (key === "DataOrientation") dataOrientation = val.toUpperCase();
      else if (key === "NumberOfChannels") numChannels = Number.parseInt(val, 10);
      else if (key === "SamplingInterval") samplingIntervalUs = Number.parseFloat(val);
    } else if (section === "binary infos") {
      if (key === "BinaryFormat") binaryFormat = val.toUpperCase();
    } else if (section === "channel infos" && /^Ch\d+$/i.test(key)) {
      channelNames.push((val.split(",")[0] ?? key).trim());
    }
  }

  if (dataFormat !== "BINARY" || !dataFile || numChannels <= 0) return null;
  const eegPath = join(dirname(vhdrPath), dataFile);
  if (!existsSync(eegPath)) return null;

  const bytesPerSample = binaryFormat === "IEEE_FLOAT_32" ? 4 : 2;
  const buf = readFileSync(eegPath);
  const totalSamples = Math.floor(buf.length / (numChannels * bytesPerSample));
  if (totalSamples <= 0) return null;

  const readSample = (off: number): number => {
    if (binaryFormat === "IEEE_FLOAT_32") return buf.readFloatLE(off);
    if (binaryFormat === "UINT_16") return buf.readUInt16LE(off);
    return buf.readInt16LE(off);
  };

  const channels: number[][] = Array.from({ length: numChannels }, () => []);
  if (dataOrientation === "VECTORIZED") {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const target = channels[ch] as number[];
      for (let s = 0; s < totalSamples; s += 1) {
        target.push(readSample((ch * totalSamples + s) * bytesPerSample));
      }
    }
  } else {
    for (let s = 0; s < totalSamples; s += 1) {
      for (let ch = 0; ch < numChannels; ch += 1) {
        (channels[ch] as number[]).push(readSample((s * numChannels + ch) * bytesPerSample));
      }
    }
  }

  const samplingFrequencyHz =
    Number.isFinite(samplingIntervalUs) && samplingIntervalUs > 0
      ? 1_000_000 / samplingIntervalUs
      : 100;

  while (channelNames.length < numChannels) {
    channelNames.push(`Ch${channelNames.length + 1}`);
  }

  return { channelNames, samplingFrequencyHz, channels };
}

/**
 * Evaluate all channels of a decoded recording against the quantized-safe QC rules.
 */
export function evaluateRecordingChannels(
  signals: RecordingSignals,
): Map<string, ChannelQcVerdict> {
  const stds = signals.channels.map((ch) => channelStd(ch)).filter((s) => s > 0);
  const medianGoodStd = median(stds);
  const verdicts = new Map<string, ChannelQcVerdict>();
  for (let i = 0; i < signals.channelNames.length; i += 1) {
    const name = signals.channelNames[i] ?? `Ch${i + 1}`;
    const samples = signals.channels[i] ?? [];
    verdicts.set(name, classifyChannelSamples(samples, signals.samplingFrequencyHz, medianGoodStd));
  }
  return verdicts;
}

/**
 * Update a `*_channels.tsv` file in place with bad-channel verdicts.
 * Preserves existing `status=bad` rows and ensures `status` / `status_description` columns exist.
 */
export function applyChannelQcToTsv(
  tsvPath: string,
  verdicts: ReadonlyMap<string, ChannelQcVerdict>,
): number {
  const raw = readFileSync(tsvPath, "utf-8");
  const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return 0;

  const header = (lines[0] ?? "").split("\t");
  const nameIdx = header.indexOf("name");
  if (nameIdx === -1) return 0;

  let statusIdx = header.indexOf("status");
  if (statusIdx === -1) {
    statusIdx = header.length;
    header.push("status");
  }
  let descIdx = header.indexOf("status_description");
  if (descIdx === -1) {
    descIdx = header.length;
    header.push("status_description");
  }

  let changed = 0;
  const outLines: string[] = [header.join("\t")];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = (lines[i] ?? "").split("\t");
    while (cols.length < header.length) cols.push("n/a");
    const name = cols[nameIdx] ?? "";
    const verdict = verdicts.get(name);
    if (verdict?.bad && (cols[statusIdx] ?? "").trim().toLowerCase() !== "bad") {
      cols[statusIdx] = "bad";
      cols[descIdx] = verdict.description ?? "bad channel detected by automated QC";
      changed += 1;
    }
    outLines.push(cols.join("\t"));
  }

  if (changed > 0) {
    writeFileSync(tsvPath, `${outLines.join("\n")}\n`, "utf-8");
  }
  return changed;
}

function walkChannelsTsv(rootDir: string): string[] {
  const results: string[] = [];
  function visit(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      try {
        const stat = lstatSync(full);
        if (stat.isDirectory()) {
          visit(full);
        } else if (stat.isFile() && basename(full).endsWith("_channels.tsv")) {
          results.push(full);
        }
      } catch {
        // Ignore unreadable entries.
      }
    }
  }
  visit(rootDir);
  return results;
}

function findMatchingSignals(tsvPath: string): RecordingSignals | null {
  const prefix = tsvPath.slice(0, -"_channels.tsv".length);
  for (const suffix of ["_eeg.edf", "_ieeg.edf", "_eeg.bdf", "_ieeg.bdf"]) {
    const candidate = `${prefix}${suffix}`;
    if (existsSync(candidate)) {
      return readEdfBdfSignals(candidate);
    }
  }
  for (const suffix of ["_eeg.vhdr", "_ieeg.vhdr"]) {
    const candidate = `${prefix}${suffix}`;
    if (existsSync(candidate)) {
      return readBrainVisionSignals(candidate);
    }
  }
  return null;
}

/**
 * Scan `*_channels.tsv` files in a dataset directory, inspect matching binary
 * recordings (`.edf`, `.bdf`, `.vhdr`/`.eeg`) when present, and optionally apply
 * bad-channel verdicts in place with `options.fix`.
 */
export function scanDatasetChannelsTsv(
  datasetDir: string,
  options: { fix?: boolean } = {},
): ChannelQcResult {
  const tsvFiles = walkChannelsTsv(datasetDir);
  const findings: ChannelQcFinding[] = [];
  const updatedFiles: string[] = [];
  let recordingsInspected = 0;

  for (const tsvPath of tsvFiles) {
    const rel = relative(datasetDir, tsvPath);
    const signals = findMatchingSignals(tsvPath);
    if (signals !== null) {
      recordingsInspected += 1;
      const verdicts = evaluateRecordingChannels(signals);
      if (options.fix && applyChannelQcToTsv(tsvPath, verdicts) > 0) {
        updatedFiles.push(rel);
      }
      for (const [channel, verdict] of verdicts) {
        if (verdict.bad && verdict.reason) {
          findings.push({
            file: rel,
            channel,
            reason: verdict.reason,
            description: verdict.description ?? "bad channel detected by automated QC",
          });
        }
      }
      continue;
    }

    const raw = readFileSync(tsvPath, "utf-8");
    const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length === 0) continue;
    const header = (lines[0] ?? "").split("\t");
    const nameIdx = header.indexOf("name");
    const statusIdx = header.indexOf("status");
    const descIdx = header.indexOf("status_description");
    if (nameIdx === -1 || statusIdx === -1) continue;
    for (let i = 1; i < lines.length; i += 1) {
      const cols = (lines[i] ?? "").split("\t");
      if ((cols[statusIdx] ?? "").trim().toLowerCase() === "bad") {
        const desc = (descIdx >= 0 ? cols[descIdx] : "") ?? "";
        const reason: ChannelQcReason = desc.includes("railed")
          ? "railed"
          : desc.includes("weak")
            ? "weak"
            : "flat";
        findings.push({
          file: rel,
          channel: cols[nameIdx] ?? "",
          reason,
          description: desc || "marked bad",
        });
      }
    }
  }

  return {
    ok: true,
    path: datasetDir,
    filesScanned: tsvFiles.length,
    recordingsInspected,
    findings,
    updatedFiles,
  };
}
