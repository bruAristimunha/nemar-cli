/**
 * Stateless local pre-send document & evidence audit for `nemar dataset publish preflight`.
 *
 * Checks README/CHANGES truncation caps, stripped-backtick holes, File Organization
 * section presence, CHANGES version monotonicity, and unreferenced `participants.json`
 * columns without opening a server publication request.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PreflightSeverity = "error" | "warning" | "info";

export interface PreflightFinding {
  code: string;
  severity: PreflightSeverity;
  path: string;
  message: string;
}

export interface PublishPreflightResult {
  ok: boolean;
  path: string;
  findings: PreflightFinding[];
  summary: {
    errors: number;
    warnings: number;
    info: number;
  };
}

export const MAX_DOC_CHARS = 32_000;
export const MIN_README_CHARS = 200;

const SEMVER_HEADER = /^(\d+)\.(\d+)(?:\.(\d+))?\b/;
const FILE_ORG_PATTERN =
  /\b(file\s+organization|directory\s+(structure|layout)|dataset\s+structure)\b/i;

function compareVersionsDesc(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

/**
 * Run stateless local pre-send evidence and document checks on a dataset directory.
 */
export function runPublishPreflight(datasetDir: string): PublishPreflightResult {
  const findings: PreflightFinding[] = [];

  // 1. README / README.md checks
  const readmeFile = existsSync(join(datasetDir, "README.md"))
    ? "README.md"
    : existsSync(join(datasetDir, "README"))
      ? "README"
      : null;

  if (readmeFile === null) {
    findings.push({
      code: "readme_missing",
      severity: "error",
      path: "README",
      message: "Neither README nor README.md was found at the dataset root.",
    });
  } else {
    const text = readFileSync(join(datasetDir, readmeFile), "utf-8");
    const trimmed = text.trim();
    if (trimmed.length < MIN_README_CHARS) {
      findings.push({
        code: "readme_stub",
        severity: "warning",
        path: readmeFile,
        message: `${readmeFile} is only ${trimmed.length} characters (recommended >= ${MIN_README_CHARS}).`,
      });
    }
    if (text.length > MAX_DOC_CHARS) {
      findings.push({
        code: "readme_truncated",
        severity: "warning",
        path: readmeFile,
        message: `${readmeFile} is ${text.length} characters, exceeding the ${MAX_DOC_CHARS}-character review cap.`,
      });
    }
    if (/(?<!`)``(?!`)/.test(text)) {
      findings.push({
        code: "readme_empty_backticks",
        severity: "warning",
        path: readmeFile,
        message: `${readmeFile} contains empty inline backtick pairs (possible stripped-backtick hole).`,
      });
    }
    if (!FILE_ORG_PATTERN.test(text)) {
      findings.push({
        code: "readme_missing_file_organization",
        severity: "info",
        path: readmeFile,
        message: `${readmeFile} does not mention a File Organization / directory layout section.`,
      });
    }
  }

  // 2. CHANGES checks
  const changesPath = join(datasetDir, "CHANGES");
  if (existsSync(changesPath)) {
    const text = readFileSync(changesPath, "utf-8");
    if (text.length > MAX_DOC_CHARS) {
      findings.push({
        code: "changes_truncated",
        severity: "warning",
        path: "CHANGES",
        message: `CHANGES is ${text.length} characters, exceeding the ${MAX_DOC_CHARS}-character review cap.`,
      });
    }
    const versions: Array<[number, number, number]> = [];
    for (const line of text.split(/\r?\n/)) {
      const m = SEMVER_HEADER.exec(line.trim());
      if (m) {
        versions.push([
          Number.parseInt(m[1] ?? "0", 10),
          Number.parseInt(m[2] ?? "0", 10),
          Number.parseInt(m[3] ?? "0", 10),
        ]);
      }
    }
    for (let i = 1; i < versions.length; i += 1) {
      const prev = versions[i - 1] as [number, number, number];
      const curr = versions[i] as [number, number, number];
      if (compareVersionsDesc(curr, prev) > 0) {
        findings.push({
          code: "changes_non_monotonic",
          severity: "error",
          path: "CHANGES",
          message: `CHANGES versions are not descending (${prev.join(".")} precedes ${curr.join(".")}).`,
        });
        break;
      }
    }
  }

  // 3. participants.json unreferenced columns
  const participantsJsonPath = join(datasetDir, "participants.json");
  const participantsTsvPath = join(datasetDir, "participants.tsv");
  if (existsSync(participantsJsonPath) && existsSync(participantsTsvPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(participantsJsonPath, "utf-8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const jsonKeys = Object.keys(parsed as Record<string, unknown>);
        const firstLine =
          readFileSync(participantsTsvPath, "utf-8")
            .split(/\r?\n/)
            .find((l) => l.trim().length > 0) ?? "";
        const tsvCols = new Set(firstLine.split("\t").map((c) => c.trim()));
        for (const key of jsonKeys) {
          if (!tsvCols.has(key)) {
            findings.push({
              code: "participants_json_unreferenced_column",
              severity: "warning",
              path: "participants.json",
              message: `participants.json defines "${key}", which is not a column in participants.tsv.`,
            });
          }
        }
      }
    } catch {
      findings.push({
        code: "participants_json_invalid",
        severity: "error",
        path: "participants.json",
        message: "participants.json is not valid JSON.",
      });
    }
  }

  const errors = findings.filter((f) => f.severity === "error").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const info = findings.filter((f) => f.severity === "info").length;

  return {
    ok: errors === 0,
    path: datasetDir,
    findings,
    summary: { errors, warnings, info },
  };
}
