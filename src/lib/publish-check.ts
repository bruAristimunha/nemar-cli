/**
 * Deterministic local pre-submission checks for `nemar dataset publish check`.
 *
 * Reuses existing `shared/` single-source modules (ADR 0057) rather than
 * duplicating submission, DOI, ethics, or license rules.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { ETHICS_RECOMMENDATION_DOCS_URL } from "../../shared/ethics-recommendation.js";
import { generateLicenseText } from "../../shared/license-text.js";
import { isNeverDataPaperDoi, normalizeDoiKey } from "../../shared/never-data-paper.js";
import {
  type MinimumFailure,
  SUBMISSION_POLICY_URL,
  evaluateSubmissionMinimums,
  submissionMinimumFailures,
} from "../../shared/submission-minimums.js";

export type PublishCheckSeverity = "error" | "warning" | "info";

export interface PublishCheckFinding {
  code: string;
  severity: PublishCheckSeverity;
  message: string;
  path?: string;
  fixable?: boolean;
}

export interface PublishCheckOptions {
  fix?: boolean;
  anonymous?: boolean;
}

export interface PublishCheckSummary {
  errors: number;
  warnings: number;
  info: number;
  fixed: number;
}

export interface PublishCheckResult {
  ok: boolean;
  path: string;
  findings: PublishCheckFinding[];
  fixed: string[];
  summary: PublishCheckSummary;
}

const SKIP_DIRS = new Set([".git", "node_modules", "derivatives", ".venv", "__pycache__"]);

const SIDECAR_SUFFIXES = ["_eeg.json", "_ieeg.json", "_meg.json", "_nirs.json"] as const;

const CHANNEL_COUNT_TYPE_MAP: ReadonlyArray<readonly [string, string[]]> = [
  ["EEGChannelCount", ["EEG"]],
  ["EOGChannelCount", ["EOG", "HEOG", "VEOG"]],
  ["ECGChannelCount", ["ECG", "EKG"]],
  ["EMGChannelCount", ["EMG"]],
  ["MiscChannelCount", ["MISC"]],
  ["TriggerChannelCount", ["TRIG"]],
];

/**
 * Scan raw JSON text for duplicate keys inside any object literal.
 * Returns JSON-pointer-like paths (e.g. `$.Name`, `$.SourceDatasets[0].DOI`).
 */
export function findDuplicateJsonKeys(text: string): string[] {
  const duplicates: string[] = [];
  let i = 0;
  const len = text.length;

  function skipWhitespace(): void {
    while (i < len) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i += 1;
      } else {
        break;
      }
    }
  }

  function parseString(): string | null {
    if (text[i] !== '"') return null;
    i += 1;
    let out = "";
    while (i < len) {
      const ch = text[i];
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === undefined) return null;
        out += next;
        i += 2;
      } else if (ch === '"') {
        i += 1;
        return out;
      } else {
        out += ch;
        i += 1;
      }
    }
    return null;
  }

  function parsePrimitive(): void {
    while (i < len) {
      const ch = text[i];
      if (
        ch === "," ||
        ch === "}" ||
        ch === "]" ||
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n"
      ) {
        break;
      }
      i += 1;
    }
  }

  function parseValue(path: string): void {
    skipWhitespace();
    const ch = text[i];
    if (ch === "{") {
      parseObject(path);
    } else if (ch === "[") {
      parseArray(path);
    } else if (ch === '"') {
      parseString();
    } else {
      parsePrimitive();
    }
  }

  function parseObject(path: string): void {
    i += 1; // skip '{'
    const seen = new Set<string>();
    skipWhitespace();
    if (text[i] === "}") {
      i += 1;
      return;
    }
    while (i < len) {
      skipWhitespace();
      if (text[i] !== '"') break;
      const key = parseString();
      if (key === null) break;
      const keyPath = `${path}.${key}`;
      if (seen.has(key)) {
        duplicates.push(keyPath);
      } else {
        seen.add(key);
      }
      skipWhitespace();
      if (text[i] !== ":") break;
      i += 1; // skip ':'
      parseValue(keyPath);
      skipWhitespace();
      if (text[i] === ",") {
        i += 1;
      } else if (text[i] === "}") {
        i += 1;
        break;
      } else {
        break;
      }
    }
  }

  function parseArray(path: string): void {
    i += 1; // skip '['
    let idx = 0;
    skipWhitespace();
    if (text[i] === "]") {
      i += 1;
      return;
    }
    while (i < len) {
      parseValue(`${path}[${idx}]`);
      idx += 1;
      skipWhitespace();
      if (text[i] === ",") {
        i += 1;
      } else if (text[i] === "]") {
        i += 1;
        break;
      } else {
        break;
      }
    }
  }

  parseValue("$");
  return duplicates;
}

function isFlattenedAnnexPointer(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 1024) {
      return false;
    }
    const content = readFileSync(filePath, "utf-8").trim();
    return (
      content.startsWith(".git/annex/objects/") ||
      /^(\.\.\/)+\.git\/annex\/objects\//.test(content) ||
      content.startsWith("/annex/objects/")
    );
  } catch {
    return false;
  }
}

function walkDatasetFiles(rootDir: string): string[] {
  const results: string[] = [];
  function visit(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      try {
        const stat = lstatSync(full);
        if (stat.isDirectory()) {
          visit(full);
        } else if (stat.isFile()) {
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

function arraysEqualStrings(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  return a.every((v, idx) => typeof v === "string" && v === b[idx]);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function authorsMatch(metaAuthors: unknown, descAuthors: string[]): boolean {
  if (Array.isArray(metaAuthors)) {
    return arraysEqualStrings(metaAuthors, descAuthors);
  }
  if (isPlainObject(metaAuthors)) {
    return arraysEqualStrings(Object.keys(metaAuthors), descAuthors);
  }
  return false;
}

function syncAuthorsPreservingEntries(
  metaAuthors: unknown,
  descAuthors: string[],
): string[] | Record<string, unknown> {
  if (isPlainObject(metaAuthors)) {
    const out: Record<string, unknown> = {};
    for (const name of descAuthors) {
      out[name] = Object.prototype.hasOwnProperty.call(metaAuthors, name) ? metaAuthors[name] : {};
    }
    return out;
  }
  return descAuthors;
}

function parseChannelsTsvTypes(tsvPath: string): Map<string, number> | null {
  try {
    const text = readFileSync(tsvPath, "utf-8");
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return new Map();
    const header = (lines[0] ?? "").split("\t").map((h) => h.trim().toLowerCase());
    const typeIdx = header.indexOf("type");
    if (typeIdx === -1) return null;
    const counts = new Map<string, number>();
    for (let idx = 1; idx < lines.length; idx += 1) {
      const cols = (lines[idx] ?? "").split("\t");
      const rawType = (cols[typeIdx] ?? "").trim().toUpperCase();
      counts.set(rawType, (counts.get(rawType) ?? 0) + 1);
    }
    return counts;
  } catch {
    return null;
  }
}

/**
 * Run deterministic local pre-submission checks on a dataset directory.
 */
export function runPublishCheck(
  datasetDir: string,
  options: PublishCheckOptions = {},
): PublishCheckResult {
  const findings: PublishCheckFinding[] = [];
  const fixed: string[] = [];

  const descPath = join(datasetDir, "dataset_description.json");
  const readmePath = join(datasetDir, "README");
  const readmeMdPath = join(datasetDir, "README.md");
  const licensePath = join(datasetDir, "LICENSE");
  const metadataPath = join(datasetDir, ".nemar", "metadata.json");

  const descRaw = existsSync(descPath) ? readFileSync(descPath, "utf-8") : null;
  const readmeRaw = existsSync(readmePath)
    ? readFileSync(readmePath, "utf-8")
    : existsSync(readmeMdPath)
      ? readFileSync(readmeMdPath, "utf-8")
      : null;

  // 1. Raw duplicate JSON keys in dataset_description.json
  if (descRaw !== null) {
    const dupes = findDuplicateJsonKeys(descRaw);
    for (const keyPath of dupes) {
      findings.push({
        code: "duplicate_json_key",
        severity: "error",
        path: "dataset_description.json",
        message: `Duplicate JSON key ${keyPath} in dataset_description.json.`,
      });
    }
  }

  // 2. Shared submission minimums (Name, Authors, EthicsApprovals / README ethics)
  const minOptions = { anonymousRelease: options.anonymous === true };
  const minCodes: MinimumFailure[] = submissionMinimumFailures(descRaw, readmeRaw, minOptions);
  const minSentences = evaluateSubmissionMinimums(descRaw, readmeRaw, minOptions);
  for (let i = 0; i < minCodes.length; i += 1) {
    const code = minCodes[i] ?? "description_missing";
    const sentence = minSentences[i] ?? "";
    const isEthics = code === "ethics_statement_missing";
    findings.push({
      code,
      severity: "error",
      path: "dataset_description.json",
      message: isEthics
        ? `${sentence} See ${ETHICS_RECOMMENDATION_DOCS_URL}`
        : `${sentence} Policy: ${SUBMISSION_POLICY_URL}`,
    });
  }

  let desc: Record<string, unknown> | null = null;
  if (descRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(descRaw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        desc = parsed as Record<string, unknown>;
      }
    } catch {
      // Already reported by submissionMinimumFailures.
    }
  }

  // 3. Never-data-paper DOI check on SourceDatasets
  if (desc !== null && Array.isArray(desc.SourceDatasets)) {
    for (const entry of desc.SourceDatasets) {
      if (typeof entry !== "object" || entry === null) continue;
      const rec = entry as Record<string, unknown>;
      const rawDoi =
        typeof rec.DOI === "string" ? rec.DOI : typeof rec.URL === "string" ? rec.URL : null;
      if (rawDoi && isNeverDataPaperDoi(rawDoi)) {
        findings.push({
          code: "never_data_paper_doi",
          severity: "error",
          path: "dataset_description.json",
          message: `SourceDatasets references standard/software/platform DOI ${normalizeDoiKey(rawDoi)}, which is never a dataset's data paper.`,
        });
      }
    }
  }

  // 4. LICENSE file check (+ --fix writes official SPDX reference text)
  const declaredLicense =
    desc !== null && typeof desc.License === "string" && desc.License.trim().length > 0
      ? desc.License.trim()
      : null;

  if (!existsSync(licensePath)) {
    if (options.fix && declaredLicense !== null) {
      writeFileSync(licensePath, generateLicenseText(declaredLicense), "utf-8");
      fixed.push(`Wrote LICENSE for ${declaredLicense}`);
    } else {
      findings.push({
        code: "license_file_missing",
        severity: "error",
        path: "LICENSE",
        fixable: declaredLicense !== null,
        message:
          declaredLicense !== null
            ? `Root LICENSE file is missing (dataset_description.json declares ${declaredLicense}). Run with --fix to generate it.`
            : "Root LICENSE file is missing and dataset_description.json has no License field.",
      });
    }
  } else if (isFlattenedAnnexPointer(licensePath)) {
    findings.push({
      code: "license_file_annexed",
      severity: "error",
      path: "LICENSE",
      message: "Root LICENSE is a flattened git-annex pointer, not plain text in git.",
    });
  } else {
    const licText = readFileSync(licensePath, "utf-8").trim();
    if (licText.length === 0) {
      if (options.fix && declaredLicense !== null) {
        writeFileSync(licensePath, generateLicenseText(declaredLicense), "utf-8");
        fixed.push(`Populated empty LICENSE for ${declaredLicense}`);
      } else {
        findings.push({
          code: "license_file_empty",
          severity: "error",
          path: "LICENSE",
          fixable: declaredLicense !== null,
          message: "Root LICENSE file is empty.",
        });
      }
    }
  }

  // 5. .nemar/metadata.json parity (+ --fix syncs from dataset_description.json)
  if (desc !== null) {
    let meta: Record<string, unknown> = {};
    let metaExists = false;
    if (existsSync(metadataPath)) {
      metaExists = true;
      const metaRaw = readFileSync(metadataPath, "utf-8");
      const metaDupes = findDuplicateJsonKeys(metaRaw);
      for (const keyPath of metaDupes) {
        findings.push({
          code: "duplicate_json_key",
          severity: "error",
          path: ".nemar/metadata.json",
          message: `Duplicate JSON key ${keyPath} in .nemar/metadata.json.`,
        });
      }
      try {
        const parsed: unknown = JSON.parse(metaRaw);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          meta = parsed as Record<string, unknown>;
        }
      } catch {
        findings.push({
          code: "metadata_not_json",
          severity: "error",
          path: ".nemar/metadata.json",
          message: ".nemar/metadata.json is not valid JSON.",
        });
      }
    }

    const driftFields: string[] = [];
    if (typeof desc.Name === "string" && meta.name !== desc.Name) {
      driftFields.push("name");
    }
    if (
      Array.isArray(desc.Authors) &&
      !authorsMatch(
        meta.authors,
        desc.Authors.filter((a): a is string => typeof a === "string"),
      )
    ) {
      driftFields.push("authors");
    }
    if (typeof desc.License === "string" && meta.license !== desc.License) {
      driftFields.push("license");
    }

    if (metaExists && driftFields.length > 0) {
      if (options.fix) {
        const updated: Record<string, unknown> = { ...meta };
        if (typeof desc.Name === "string") updated.name = desc.Name;
        if (Array.isArray(desc.Authors)) {
          updated.authors = syncAuthorsPreservingEntries(
            meta.authors,
            desc.Authors.filter((a): a is string => typeof a === "string"),
          );
        }
        if (typeof desc.License === "string") updated.license = desc.License;
        mkdirSync(dirname(metadataPath), { recursive: true });
        writeFileSync(metadataPath, `${JSON.stringify(updated, null, 2)}\n`, "utf-8");
        fixed.push(`Synced .nemar/metadata.json (${driftFields.join(", ")})`);
      } else {
        const blockingFields = driftFields.filter((f) => f !== "name");
        const isNameOnly = blockingFields.length === 0;
        findings.push({
          code: "metadata_parity_mismatch",
          severity: isNameOnly ? "warning" : "error",
          path: ".nemar/metadata.json",
          fixable: !isNameOnly,
          message: isNameOnly
            ? ".nemar/metadata.json differs from dataset_description.json on: name (may be overwritten by server metadata webhook)."
            : `.nemar/metadata.json differs from dataset_description.json on: ${driftFields.join(", ")}. Run with --fix to sync.`,
        });
      }
    } else if (!metaExists && options.fix) {
      const created: Record<string, unknown> = {};
      if (typeof desc.Name === "string") created.name = desc.Name;
      if (Array.isArray(desc.Authors)) created.authors = desc.Authors;
      if (typeof desc.License === "string") created.license = desc.License;
      mkdirSync(dirname(metadataPath), { recursive: true });
      writeFileSync(metadataPath, `${JSON.stringify(created, null, 2)}\n`, "utf-8");
      fixed.push("Created .nemar/metadata.json from dataset_description.json");
    }
  }

  // 6. Walk dataset files: flattened 120000 annex pointers, duplicate sidecar JSON keys, channel count parity
  const files = walkDatasetFiles(datasetDir);
  for (const filePath of files) {
    const relPath = relative(datasetDir, filePath);
    if (relPath === "dataset_description.json" || relPath === ".nemar/metadata.json") continue;

    if (isFlattenedAnnexPointer(filePath)) {
      findings.push({
        code: "flattened_annex_pointer",
        severity: "error",
        path: relPath,
        message: `${relPath} is a flattened git-annex pointer file instead of a mode-120000 symlink.`,
      });
      continue;
    }

    const base = basename(filePath);
    if (SIDECAR_SUFFIXES.some((suffix) => base.endsWith(suffix))) {
      try {
        const sidecarRaw = readFileSync(filePath, "utf-8");
        const dupes = findDuplicateJsonKeys(sidecarRaw);
        for (const keyPath of dupes) {
          findings.push({
            code: "duplicate_json_key",
            severity: "error",
            path: relPath,
            message: `Duplicate JSON key ${keyPath} in ${relPath}.`,
          });
        }
      } catch {
        // Skip unreadable sidecars.
      }
    }

    if (base.endsWith("_channels.tsv")) {
      const prefix = filePath.slice(0, -"_channels.tsv".length);
      const sidecarPath = SIDECAR_SUFFIXES.map((s) => `${prefix}${s}`).find((p) => existsSync(p));
      if (!sidecarPath) continue;
      const tsvCounts = parseChannelsTsvTypes(filePath);
      if (tsvCounts === null) continue;
      try {
        const sidecar = JSON.parse(readFileSync(sidecarPath, "utf-8")) as Record<string, unknown>;
        for (const [field, tsvTypes] of CHANNEL_COUNT_TYPE_MAP) {
          const declared = sidecar[field];
          if (typeof declared !== "number" || !Number.isFinite(declared)) continue;
          const actual = tsvTypes.reduce((sum, t) => sum + (tsvCounts.get(t) ?? 0), 0);
          if (declared !== actual) {
            findings.push({
              code: "channel_count_mismatch",
              severity: "error",
              path: relPath,
              message: `${relative(datasetDir, sidecarPath)} declares ${field}=${declared}, but ${relPath} has ${actual} ${tsvTypes.join("/")} row(s).`,
            });
          }
        }
      } catch {
        // Invalid JSON handled elsewhere.
      }
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const info = findings.filter((f) => f.severity === "info").length;

  return {
    ok: errors === 0,
    path: datasetDir,
    findings,
    fixed,
    summary: { errors, warnings, info, fixed: fixed.length },
  };
}
