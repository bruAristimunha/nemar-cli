/**
 * Compressed BIDS tabular reader (`.tsv.gz`, e.g. `*_physio.tsv.gz`, `*_eyetrack.tsv.gz`,
 * `*_stim.tsv.gz`; issue #2951).
 *
 * BIDS requires continuous physiological and eye-tracking recordings to be stored as
 * gzip-compressed TSV files, which can be hundreds of megabytes of numeric time series.
 * This reader stream-decompresses only a bounded prefix (up to {@link TSV_GZ_MAX_INFLATED_BYTES}
 * and {@link TSV_GZ_MAX_ROWS} rows), plus the RFC 1952 gzip member header (`FNAME`, `FCOMMENT`),
 * and inspects:
 *
 * - gzip `FNAME` and `FCOMMENT` for local user paths (`local-user-path`) and contact details
 *   (`tsv-gz-freetext`);
 * - the first row as a potential TSV header for identifier columns (`tsv-gz-identifier-column`,
 *   direct identifier) via the scanner's `scanTableColumns` vocabulary;
 * - non-numeric cells in the first {@link TSV_GZ_MAX_ROWS} rows for local user paths
 *   (`local-user-path`), email/phone contact details (`tsv-gz-freetext`), calendar dates or
 *   timestamps finer than year (`tsv-gz-date`, a date kind), name-like values in a
 *   `participant_id`/`subject_id` column, and metadata preamble `Key: Value` lines naming a
 *   person or identifier.
 *
 * Purely numeric rows (the common case for continuous physio/eyetrack streams) are skipped
 * immediately. A valid gzip stream whose prefix is inspected cleanly returns `complete` even when
 * the underlying numeric time series extends beyond the prefix cap; a truncated or corrupt gzip
 * stream returns `partial` (`corrupt`).
 */

// Types only: the registry imports the readers, so a runtime import back would be a cycle.
import type { FormatReader, RangeSource, ReaderLimits, ReaderResult } from "../identifier-readers";
import {
  type Finding,
  canonical,
  hasDateFinerThanYear,
  identifierKeySeverity,
  isNameLike,
  scanTableColumns,
  scanTextForLocalPaths,
  shapeOf,
} from "../identifier-scan";
import { EMPTY_VALUES } from "./hdf5-generic";
import { isPersonField } from "./person-fields";
import { readSubjectId } from "./snirf";
import { capText, contactIn, decodeHeader, freeTextFindings } from "./text-header";

/** Maximum uncompressed prefix bytes inflated from a `.tsv.gz` file. */
export const TSV_GZ_MAX_INFLATED_BYTES = 256 * 1024;

/** Maximum non-empty rows inspected within the inflated prefix. */
export const TSV_GZ_MAX_ROWS = 200;

/** Longest RFC 1952 gzip member header (`FEXTRA`, `FNAME`, `FCOMMENT`) read. */
const GZIP_HEADER_MAX_BYTES = 64 * 1024;

/** Compressed bytes fed to the inflater per pull. */
const GZIP_STEP = 4 * 1024;

/** AppleDouble (`00 05 16 07`) and AppleSingle (`00 05 16 00`). */
const APPLE_MAGIC = [
  [0x00, 0x05, 0x16, 0x07],
  [0x00, 0x05, 0x16, 0x00],
] as const;

export const TSV_GZ_READER_LIMITS: ReaderLimits = {
  maxBytes: 2 * 1024 * 1024,
  maxReads: 64,
  maxInflatedBytes: 1024 * 1024,
  timeMs: 30_000,
};

/** A single numeric or BIDS missing-value (`n/a`) cell. */
const NUMERIC_CELL = /^(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|nan|[+-]?inf|n\/a|na)$/i;

/** Canonical header column names that identify a participant/subject label column. */
const SUBJECT_COLUMNS = new Set(["participantid", "subjectid", "subject", "participant"]);

/** A `Key: Value` or `Key=Value` metadata preamble line (e.g. `# Subject: ...` or `PatientName=`). */
const METADATA_LINE = /^[#;%\s]*([A-Za-z][A-Za-z0-9 _.-]{0,40})\s*[:=]\s*(.+)$/;

const startsWith = (bytes: Uint8Array, magic: readonly number[]) =>
  bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);

function zeroTerminated(bytes: Uint8Array, at: number): { text: Uint8Array; next: number } | null {
  const end = bytes.indexOf(0, at);
  if (end < 0) return null;
  return { text: bytes.subarray(at, end), next: end + 1 };
}

/** Parse the RFC 1952 gzip member header for `FNAME` and `FCOMMENT`. */
async function readGzipHeader(
  src: RangeSource,
): Promise<{ fname?: Uint8Array; fcomment?: Uint8Array } | "corrupt" | "limit"> {
  const head = await src.read(0, GZIP_HEADER_MAX_BYTES);
  if (head.length < 10 || head[0] !== 0x1f || head[1] !== 0x8b || head[2] !== 8) return "corrupt";
  const flags = head[3] as number;
  let at = 10;
  if (flags & 0x04) {
    if (at + 2 > head.length) return "corrupt";
    at += 2 + ((head[at] as number) | ((head[at + 1] as number) << 8));
  }
  const out: { fname?: Uint8Array; fcomment?: Uint8Array } = {};
  for (const [flag, key] of [
    [0x08, "fname"],
    [0x10, "fcomment"],
  ] as const) {
    if (!(flags & flag)) continue;
    const field = zeroTerminated(head, at);
    if (!field) {
      return head.length >= GZIP_HEADER_MAX_BYTES ? "limit" : "corrupt";
    }
    out[key] = field.text;
    at = field.next;
  }
  if (at > head.length) return "corrupt";
  return out;
}

/**
 * Stream-inflate up to `maxPrefix` bytes from a gzip {@link RangeSource}. Stops pulling as soon
 * as `maxPrefix` uncompressed bytes are collected and cancels the stream cleanly. Source errors
 * (such as `LimitExceeded` or `ReadFailure`) are rethrown.
 */
async function inflatePrefix(
  src: RangeSource,
  maxPrefix: number,
  maxInflated: number,
): Promise<{ bytes: Uint8Array; truncated: boolean; corrupt: boolean }> {
  let at = 0;
  let sourceError: { error: unknown } | undefined;
  let stopPulling = false;
  const compressed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (stopPulling) {
        controller.close();
        return;
      }
      let got: Uint8Array;
      try {
        got = await src.read(at, GZIP_STEP);
      } catch (error) {
        sourceError ??= { error };
        throw error;
      }
      at += got.length;
      if (got.length > 0) controller.enqueue(got);
      if (got.length < GZIP_STEP) controller.close();
    },
  });
  const reader = compressed
    .pipeThrough(
      new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>,
    )
    .getReader();

  const chunks: Uint8Array[] = [];
  let have = 0;
  let truncated = false;
  let corrupt = false;
  try {
    while (have < maxPrefix) {
      let chunk: { done: boolean; value?: Uint8Array };
      try {
        chunk = await reader.read();
      } catch {
        if (sourceError !== undefined) throw sourceError.error;
        corrupt = true;
        break;
      }
      if (chunk.done || chunk.value === undefined) break;
      if (have + chunk.value.length > maxInflated) {
        const take = Math.max(0, maxPrefix - have);
        if (take > 0) {
          chunks.push(chunk.value.subarray(0, take));
          have += take;
        }
        truncated = true;
        stopPulling = true;
        break;
      }
      if (have + chunk.value.length >= maxPrefix) {
        const take = maxPrefix - have;
        chunks.push(chunk.value.subarray(0, take));
        have += take;
        truncated = true;
        stopPulling = true;
        break;
      }
      chunks.push(chunk.value);
      have += chunk.value.length;
    }
  } finally {
    stopPulling = true;
    await reader.cancel().catch(() => {});
  }

  const out = new Uint8Array(have);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return { bytes: out, truncated, corrupt };
}

/** True when a trimmed cell holds a calendar date/timestamp finer than year (ignoring bare 8-digit integers). */
function cellHasDate(cell: string): boolean {
  const trimmed = cell.trim();
  if (trimmed === "" || /^\d+$/.test(trimmed)) return false;
  return hasDateFinerThanYear(trimmed);
}

/** Screen the decoded text prefix of a compressed TSV table. */
export function scanTsvPrefix(text: string, path: string, truncated: boolean): Finding[] {
  const rawLines = text.split(/\r\n|\r|\n/);
  // Drop a potentially cut-off trailing line when the inflated prefix hit the byte cap.
  if (truncated && rawLines.length > 1) rawLines.pop();

  const findings: Finding[] = [];
  const seen = new Set<string>();
  const add = (finding: Finding) => {
    const key = `${finding.kind}\0${finding.field}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  let rowCount = 0;
  let subjectColIndices: number[] = [];

  for (const rawLine of rawLines) {
    if (rawLine.trim() === "") continue;
    if (rowCount >= TSV_GZ_MAX_ROWS) break;

    const { text: line } = capText(rawLine);
    const cells = line.split("\t");

    if (rowCount === 0) {
      for (const hit of scanTableColumns(line)) {
        add({
          kind: "tsv-gz-identifier-column",
          severity: "identifier",
          field: hit.field,
          shape: hit.shape,
        });
      }
      subjectColIndices = [];
      cells.forEach((cell, idx) => {
        if (SUBJECT_COLUMNS.has(canonical(cell))) subjectColIndices.push(idx);
      });
    }

    const allNumeric = cells.every((c) => {
      const t = c.trim();
      return t === "" || NUMERIC_CELL.test(t);
    });

    if (!allNumeric) {
      // Local user paths and contact details on the row.
      for (const hit of scanTextForLocalPaths(line)) {
        add({ ...hit, field: "tsv.gz.row" });
      }
      if (contactIn(line) !== null) {
        add({
          kind: "tsv-gz-freetext",
          severity: "review",
          field: "tsv.gz.row",
          shape: shapeOf(line),
        });
      }

      // Per-cell timestamp and subject-ID checks.
      for (let i = 0; i < cells.length; i++) {
        const cell = (cells[i] as string).trim();
        if (cell === "" || NUMERIC_CELL.test(cell)) continue;
        if (cellHasDate(cell)) {
          add({
            kind: "tsv-gz-date",
            severity: "review",
            field: "tsv.gz.timestamp",
            shape: shapeOf(cell),
          });
        }
        if (rowCount > 0 && subjectColIndices.includes(i)) {
          const reading = readSubjectId(cell, path);
          if (reading === "name") {
            add({
              kind: "tsv-gz-identifier-column",
              severity: "identifier",
              field: "participantid",
              shape: shapeOf(cell),
            });
          }
        }
      }

      // Single-column metadata preamble lines (e.g. `# PatientName: Jane Doe`).
      if (cells.length === 1) {
        const match = METADATA_LINE.exec(line);
        if (match) {
          const key = (match[1] as string).trim();
          const value = (match[2] as string).trim();
          const canon = canonical(key);
          if (value !== "" && !EMPTY_VALUES.has(value.toLowerCase())) {
            const keySev = identifierKeySeverity(canon);
            if (keySev === "identifier") {
              add({
                kind: "tsv-gz-identifier-column",
                severity: "identifier",
                field: canon,
                shape: shapeOf(value),
              });
            } else if (isPersonField(key) && isNameLike(value, true)) {
              add({
                kind: "tsv-gz-freetext",
                severity: "review",
                field: "tsv.gz.metadata",
                shape: shapeOf(value),
              });
            }
          }
        }
      }
    }

    rowCount++;
  }

  return findings;
}

export const TSV_GZ_READER: FormatReader = {
  id: "tsv-gz",
  extensions: [".tsv.gz"],
  limits: TSV_GZ_READER_LIMITS,
  version: "1",
  async scan(src, path, limits): Promise<ReaderResult> {
    const magic = await src.read(0, 4);
    if (magic.length < 2) return { findings: [], coverage: "partial", incomplete: "corrupt" };
    if (APPLE_MAGIC.some((m) => startsWith(magic, m))) {
      return { findings: [], coverage: "not-applicable" };
    }
    if (magic[0] !== 0x1f || magic[1] !== 0x8b) {
      return { findings: [], coverage: "partial", incomplete: "corrupt" };
    }

    const header = await readGzipHeader(src);
    if (typeof header === "string") {
      return { findings: [], coverage: "partial", incomplete: header };
    }

    const findings: Finding[] = [];
    for (const [raw, field] of [
      [header.fname, "tsv.gz.fname"],
      [header.fcomment, "tsv.gz.fcomment"],
    ] as const) {
      if (!raw || raw.length === 0) continue;
      const decoded = decodeHeader(raw);
      findings.push(...freeTextFindings(decoded, "tsv-gz-freetext", field).findings);
    }

    const maxPrefix = Math.min(TSV_GZ_MAX_INFLATED_BYTES, Math.max(1, limits.maxInflatedBytes));
    const inflated = await inflatePrefix(src, maxPrefix, limits.maxInflatedBytes);
    if (inflated.bytes.length > 0) {
      const text = decodeHeader(inflated.bytes);
      findings.push(...scanTsvPrefix(text, path, inflated.truncated));
    }

    if (inflated.corrupt) {
      return { findings, coverage: "partial", incomplete: "corrupt" };
    }
    return { findings, coverage: "complete" };
  },
};
