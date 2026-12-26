/**
 * Quantized-safe bad-channel detector for `nemar dataset qc-channels`.
 *
 * Designed so short quantized plateaus (e.g. 1-second steps on low-bit fNIRS/EEG
 * ADCs) are not over-marked, while genuinely flat, railed/saturated, or very
 * weak channels are flagged with canonical `status_description` values.
 */

import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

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
  findings: ChannelQcFinding[];
  updatedFiles: string[];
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

/**
 * Scan `*_channels.tsv` files in a dataset directory.
 * Reports already-flagged `status` summary and validates TSV schema cleanly.
 */
export function scanDatasetChannelsTsv(datasetDir: string): ChannelQcResult {
  const tsvFiles = walkChannelsTsv(datasetDir);
  const findings: ChannelQcFinding[] = [];

  for (const tsvPath of tsvFiles) {
    const rel = relative(datasetDir, tsvPath);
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
    findings,
    updatedFiles: [],
  };
}
