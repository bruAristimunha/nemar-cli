/**
 * The MEF3 reader (openneuro-24h plan, card R3). A MEF 3.0 session is a directory (`.mefd`) of
 * channel directories (`.timd` for time series), each holding segment directories (`.segd`) of
 * three files: `.tmet` (metadata), `.tidx` (indices) and `.tdat` (the signal). The reader reads
 * the `.tmet` files only, each at most {@link MEF3_METADATA_BYTES} bytes, and claims the `.tdat`
 * and `.tidx` beside it as that recording's companions, never opening them. Records (`.rdat`,
 * `.ridx`) and video channels (`.vidd`, `.vmet`, the video files) are not read and not claimed:
 * a session that has them is still counted as a directory format nobody read in full (`.mefd/`).
 *
 * A `.tmet` is a 1,024-byte universal header and three metadata sections, at fixed offsets (the
 * MEF 3.0 specification; `meflib.h` of the reference library, as pymef ships its constants):
 * section 1 says whether sections 2 and 3 are encrypted; section 2 holds the channel and session
 * descriptions; section 3 the recording time offset and the subject's names, ID and recording
 * location. Text is UTF-8 up to its first NUL (a byte that is not UTF-8 reads as U+FFFD). Times are microseconds since 1970 (UTC); a negative
 * time is MEF3's mark that the recording time offset was subtracted from it, and a MEF3 reader
 * shows `-time + offset` (meflib's `remove_recording_time_offset`).
 *
 * The rules (card R3; owner decision of 2026-12-03):
 *
 * - `subject_name_1` and `subject_name_2`: any value that is not a placeholder
 *   ({@link MEF3_PLACEHOLDERS}, or the BIDS subject label of the path) is `mef3-subject-name`
 *   (identifier).
 * - Bytes after the first NUL of `subject_name_1`, `subject_name_2`, `subject_ID` or
 *   `anonymized_name`: a field blanked by writing a NUL at its first byte still ships the name
 *   behind it, so any non-zero byte there is `mef3-subject-name` (identifier), whatever the
 *   visible text (lead ruling 2026-12-03).
 * - `subject_ID`: the one rule for a recording's own subject identifier (`readSubjectId`, as
 *   SNIRF's `SubjectID`). Nothing for a placeholder, the BIDS subject label or a short code; a
 *   name (a word of letters the name test flags, `Marlow`) is `mef3-subject-name` (identifier);
 *   any other text is `mef3-subject-id` (review). `anonymized_name` takes the same rule's name
 *   reading (lead ruling 2026-12-03): a name there is `mef3-subject-name`; it is meant to hold a
 *   code, so any other text (`MAYO_017`) is nothing.
 * - `session_name` ({@link sessionNameHit}; lead ruling on review round 2): split on `_`, `,`, `;`
 *   and whitespace. A `sub-<value>` part is read as a subject identifier: a value that reads as
 *   a name (`readSubjectId`) and is not the path's own BIDS subject label fires. A part keyed by
 *   any other BIDS entity (`ses-Longterm`, `task-...`, `run-12`) is skipped: those are study
 *   words. Any other part fires when it is a capitalized word (`Marlow`), or a word of a script
 *   without letter case (`王`), that the name test flags; a lowercase word (`ieeg`, `original`)
 *   does not, because the name test flags almost every word and sessions are named with them.
 *   A hit is `mef3-subject-name` (identifier); nothing else in a session name is a finding.
 * - `recording_location`, `session_description` and `channel_description`: the free-text rules
 *   (`freeTextFindings`: a home-directory path, an email address or a phone number), as
 *   `mef3-freetext` (review).
 * - The start time of the universal header, as a MEF3 reader shows it, at day precision:
 *   `mef3-start-date`, a date kind that never gates on its own. 1 January is suppressed in every
 *   year, as the EDF rule reads it as year-only (so 1970-01-01, where writers that shift times to
 *   the epoch put a recording, is not a finding, and neither is a real 1 January). A time the file marks as offset (negative) while the offset is not in it
 *   (section 3 encrypted, or no offset entered) is already offset: what the reader would show is
 *   not the acquisition date, so it is not a finding.
 * - Not scanned: `channel_name` (the electrode's label), `reference_description` and every
 *   number. An experimenter or operator names no participant, and MEF3 has no field for one.
 *
 * An encrypted section 2 or 3 (encryption level above 0; the screen has no password) is never
 * decrypted: the read is `partial` (`encrypted`), with the findings of the parts in the clear.
 * Every other read that leaves a field that can name a person unread (a subject name or ID, the
 * session name or description, the recording location or the channel description) is `partial`
 * (`person-field-unread`), never a reason an acknowledgment credits (ADR 0157, lead ruling
 * 2026-12-03): a file that stops inside one of those fields, with the findings of the fields it
 * holds (each field decides on its own); another MEF version or byte order, read not at all; and a
 * read refused past the byte limit. A file short only of what follows those fields, or too short to
 * hold its type string and version, is `partial` (`corrupt`); a `.tmet` whose type string is not
 * `tmet` is another format (`not-applicable`).
 */

// Types only: the registry imports the readers, so a runtime import back would be a cycle.
import type { FormatReader, RangeSource, ReaderLimits, ReaderResult } from "../identifier-readers";
import {
  type Finding,
  isNameLike,
  mergeNameDigests,
  nameFinding,
  shapeOf,
} from "../identifier-scan";
import { EMPTY_VALUES } from "./hdf5-generic";
import { bidsSubjectLabel, readSubjectId } from "./snirf";
import { freeTextFindings, pairByName, stem } from "./text-header";

const TMET = ".tmet";

/** A `.tmet` file's size: the universal header and three metadata sections. */
export const MEF3_METADATA_BYTES = 16_384;
const UNIVERSAL_HEADER_BYTES = 1024;

/** Byte offsets and lengths of the fields read, from the MEF 3.0 layout. */
const AT = {
  fileType: [8, 5],
  versionMajor: 13,
  versionMinor: 14,
  byteOrder: 15,
  startTime: 16,
  endTime: 24,
  channelName: [52, 256],
  sessionName: [308, 256],
  anonymizedName: [564, 256],
  section2Encryption: 1024,
  section3Encryption: 1025,
  section2: [2560, 10_752],
  channelDescription: [2560, 2048],
  sessionDescription: [4608, 2048],
  referenceDescription: [6664, 2048],
  section3: [13_312, 3072],
  recordingTimeOffset: 13_312,
  gmtOffset: 13_336,
  subjectName1: [13_340, 128],
  subjectName2: [13_468, 128],
  subjectId: [13_596, 128],
  recordingLocation: [13_724, 512],
} as const;

/**
 * The fields that can name a person, each decided on its own: one the file stops inside is unread
 * (`person-field-unread`), whatever else the file holds.
 */
const PERSON_FIELDS: ReadonlyArray<readonly [number, number]> = [
  AT.sessionName,
  AT.anonymizedName,
  AT.channelDescription,
  AT.sessionDescription,
  AT.subjectName1,
  AT.subjectName2,
  AT.subjectId,
  AT.recordingLocation,
];
/** Where section 3's own fields start being read: the recording time offset and the GMT offset. */
const SECTION3_HEAD_BYTES = AT.gmtOffset + 4;

/** meflib's "no entry" for a time: the smallest 64-bit integer. */
const UUTC_NO_ENTRY = -(2n ** 63n);
/** The only byte order meflib writes and reads: little-endian. */
const LITTLE_ENDIAN = 1;

/** The limits: one read of the metadata file, which has a fixed size. */
export const MEF3_READER_LIMITS: ReaderLimits = {
  maxBytes: MEF3_METADATA_BYTES,
  maxReads: 1,
  maxInflatedBytes: 0,
  timeMs: 60_000,
};

/** What a subject name or ID holds when nothing was entered, lowercase. */
export const MEF3_PLACEHOLDERS: ReadonlySet<string> = new Set([
  ...EMPTY_VALUES,
  "not_entered",
  "not entered",
  "anonymous",
  "anonymized",
]);

/** A section's fields as far as the file holds them: a field it stops inside reads as "". */
export interface Mef3Section2 {
  channelDescription: string;
  sessionDescription: string;
  referenceDescription: string;
}

export interface Mef3Section3 {
  /** Null when no offset was entered. */
  recordingTimeOffset: number | null;
  gmtOffset: number;
  subjectName1: string;
  subjectName2: string;
  subjectId: string;
  recordingLocation: string;
  /**
   * The subject fields that hold a non-zero byte after their first NUL, by field word
   * (`subject_name_1`, `subject_name_2`, `subject_ID`), each with that text (NULs as spaces).
   */
  hiddenAfterNul: Array<[field: string, text: string]>;
}

/** A `.tmet` file's fields, as far as they could be read. Values, never put in a report. */
export interface Mef3Metadata {
  fileType: string;
  versionMajor: number;
  versionMinor: number;
  byteOrder: number;
  /** The times as stored: null when no entry, negative when the offset was subtracted. */
  storedStartTime: number | null;
  storedEndTime: number | null;
  /**
   * The times a MEF3 reader shows (the offset added back), or null when there is none or the
   * offset is not in the file.
   */
  startTime: number | null;
  endTime: number | null;
  channelName: string;
  sessionName: string;
  anonymizedName: string;
  /** The text after `anonymized_name`'s first NUL when any byte there is not zero, or null. */
  anonymizedNameAfterNul: string | null;
  /** Section 1, or null when the file stops before it. Above 0: encrypted at that level. */
  section2Encryption: number | null;
  section3Encryption: number | null;
  /** Null when encrypted or past the end of the file. */
  section2: Mef3Section2 | null;
  section3: Mef3Section3 | null;
  /**
   * Why a part was not read: encrypted; a field that can name a person past the end of the file;
   * or only what follows those fields past it (`corrupt`).
   */
  unread?: "encrypted" | "person-field-unread" | "corrupt";
}

export type Mef3Reading =
  | { kind: "metadata"; metadata: Mef3Metadata }
  | { kind: "not-mef3" }
  /** Too short to say what it is: the type string and version are not all there. */
  | { kind: "corrupt" }
  | { kind: "unsupported-version" };

const UTF8 = new TextDecoder("utf-8");

/** Text up to its first NUL, decoded as UTF-8. */
function textAt(bytes: Uint8Array, [offset, length]: readonly [number, number]): string {
  const field = bytes.subarray(offset, offset + length);
  const nul = field.indexOf(0);
  return UTF8.decode(nul < 0 ? field : field.subarray(0, nul));
}

/** The text after a field's first NUL when any byte there is not zero (NULs as spaces), or null. */
function textAfterNul(
  bytes: Uint8Array,
  [offset, length]: readonly [number, number],
): string | null {
  const field = bytes.subarray(offset, offset + length);
  const nul = field.indexOf(0);
  if (nul < 0) return null;
  const rest = field.subarray(nul + 1);
  if (rest.every((b) => b === 0)) return null;
  return UTF8.decode(rest.map((b) => (b === 0 ? 0x20 : b))).trim();
}

/** A stored time, or null for meflib's no-entry value or a time past a safe integer. */
function timeAt(view: DataView, offset: number): number | null {
  const big = view.getBigInt64(offset, true);
  if (big === UUTC_NO_ENTRY) return null;
  const n = Number(big);
  return Number.isSafeInteger(n) ? n : null;
}

/** meflib's `remove_recording_time_offset`: a negative time was offset, so add the offset back. */
function shownTime(stored: number | null, section3: Mef3Section3 | null): number | null {
  if (stored === null || stored >= 0) return stored;
  // The offset is not in the file (section 3 encrypted or past its end, or no offset entered):
  // the time cannot be put back, and what is stored is not the acquisition time.
  if (section3?.recordingTimeOffset == null) return null;
  return -stored + section3.recordingTimeOffset;
}

/** Parse a `.tmet` file's bytes (the first {@link MEF3_METADATA_BYTES}, or fewer). */
export function readMef3Metadata(bytes: Uint8Array): Mef3Reading {
  if (bytes.length < AT.byteOrder + 1) return { kind: "corrupt" };
  if (textAt(bytes, AT.fileType) !== "tmet") return { kind: "not-mef3" };
  const versionMajor = bytes[AT.versionMajor] as number;
  const byteOrder = bytes[AT.byteOrder] as number;
  if (versionMajor !== 3 || byteOrder !== LITTLE_ENDIAN) return { kind: "unsupported-version" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const has = (range: readonly [number, number]) => bytes.length >= range[0] + range[1];
  let unread: Mef3Metadata["unread"];
  const header = has([0, UNIVERSAL_HEADER_BYTES]);
  const section1 = bytes.length > AT.section3Encryption;
  const section2Encryption = section1 ? view.getInt8(AT.section2Encryption) : null;
  const section3Encryption = section1 ? view.getInt8(AT.section3Encryption) : null;
  // Below 0 is "decrypted" (meflib's in-memory mark, which some writers leave on disk) or "no
  // entry": the section is in the clear.
  const encrypted2 = (section2Encryption ?? 0) > 0;
  const encrypted3 = (section3Encryption ?? 0) > 0;
  if (encrypted2 || encrypted3) unread = "encrypted";
  // A file cut short: each field that can name a person decides on its own. One the file stops
  // inside is unread; a file short only of what follows them is `corrupt`, its fields all read.
  if (PERSON_FIELDS.some((range) => !has(range))) unread ??= "person-field-unread";
  if (!has(AT.section2) || !has(AT.section3)) unread ??= "corrupt";
  /** A field's text, or "" when the file stops inside it (counted above). */
  const text = (range: readonly [number, number]) => (has(range) ? textAt(bytes, range) : "");

  const section2: Mef3Section2 | null =
    encrypted2 || bytes.length <= AT.section2[0]
      ? null
      : {
          channelDescription: text(AT.channelDescription),
          sessionDescription: text(AT.sessionDescription),
          referenceDescription: text(AT.referenceDescription),
        };
  const section3: Mef3Section3 | null =
    encrypted3 || bytes.length < SECTION3_HEAD_BYTES
      ? null
      : {
          recordingTimeOffset: timeAt(view, AT.recordingTimeOffset),
          gmtOffset: view.getInt32(AT.gmtOffset, true),
          subjectName1: text(AT.subjectName1),
          subjectName2: text(AT.subjectName2),
          subjectId: text(AT.subjectId),
          recordingLocation: text(AT.recordingLocation),
          hiddenAfterNul: (
            [
              ["subject_name_1", AT.subjectName1],
              ["subject_name_2", AT.subjectName2],
              ["subject_ID", AT.subjectId],
            ] as const
          ).flatMap(([field, range]): Array<[string, string]> => {
            const hidden = has(range) ? textAfterNul(bytes, range) : null;
            return hidden === null ? [] : [[field, hidden]];
          }),
        };
  const storedStartTime = bytes.length >= AT.startTime + 8 ? timeAt(view, AT.startTime) : null;
  const storedEndTime = bytes.length >= AT.endTime + 8 ? timeAt(view, AT.endTime) : null;
  const metadata: Mef3Metadata = {
    fileType: "tmet",
    versionMajor,
    versionMinor: bytes[AT.versionMinor] as number,
    byteOrder,
    storedStartTime,
    storedEndTime,
    startTime: shownTime(storedStartTime, section3),
    endTime: shownTime(storedEndTime, section3),
    channelName: text(AT.channelName),
    sessionName: text(AT.sessionName),
    anonymizedName: text(AT.anonymizedName),
    anonymizedNameAfterNul: has(AT.anonymizedName) ? textAfterNul(bytes, AT.anonymizedName) : null,
    section2Encryption,
    section3Encryption,
    section2,
    section3,
  };
  if (!header) unread ??= "corrupt";
  if (unread !== undefined) metadata.unread = unread;
  return { kind: "metadata", metadata };
}

/** A subject name or ID that holds nothing: a placeholder, or the path's BIDS subject label. */
export function isMef3Placeholder(value: string, path: string): boolean {
  const v = value.trim().toLowerCase();
  if (MEF3_PLACEHOLDERS.has(v)) return true;
  const label = bidsSubjectLabel(path)?.toLowerCase();
  return label !== undefined && (v === label || v === `sub-${label}`);
}

/**
 * The start date a MEF3 reader shows (`YYYY-MM-DD`, UTC), when it is finer than the year: null
 * for no time, a time already offset whose offset is not in the file, or 1 January of any year.
 */
export function mef3StartDate(metadata: Mef3Metadata): string | null {
  const time = metadata.startTime;
  if (time === null) return null;
  const date = new Date(time / 1000);
  if (Number.isNaN(date.getTime())) return null;
  if (date.getUTCMonth() === 0 && date.getUTCDate() === 1) return null;
  return date.toISOString().slice(0, 10);
}

/** The BIDS entity keys (BIDS 1.10, Appendix "Entities"): a `key-value` part with one is no name. */
export const BIDS_ENTITY_KEYS: ReadonlySet<string> = new Set([
  "sub",
  "ses",
  "sample",
  "task",
  "tracksys",
  "acq",
  "nuc",
  "voi",
  "ce",
  "trc",
  "stain",
  "rec",
  "dir",
  "run",
  "mod",
  "echo",
  "flip",
  "inv",
  "mt",
  "part",
  "proc",
  "hemi",
  "space",
  "split",
  "recording",
  "chunk",
  "seg",
  "res",
  "den",
  "label",
  "desc",
]);

/** A capitalized word of letters (and `'`), as a given or family name is written. */
const CAPITALIZED_WORD = /^\p{Lu}[\p{Ll}']*\p{Ll}$/u;
/** A word of a script without letter case (Han, Kana, Hangul, Arabic, ...). */
const CASELESS_WORD = /^\p{Lo}+$/u;

/**
 * The part of a session name that reads as a person's name (see the module's rules), or null.
 * Returns the part itself, for its shape only.
 */
export function sessionNameHit(value: string, path: string): string | null {
  for (const part of value.split(/[_,;\s]+/u)) {
    if (part === "" || isMef3Placeholder(part, path)) continue;
    const keyed = /^([A-Za-z]+)-(.+)$/.exec(part);
    if (keyed && BIDS_ENTITY_KEYS.has((keyed[1] as string).toLowerCase())) {
      if ((keyed[1] as string).toLowerCase() !== "sub") continue;
      // `readSubjectId` reads the path's own BIDS subject label, and a code, as nothing.
      const subject = keyed[2] as string;
      if (readSubjectId(subject, path) === "name") return subject;
      continue;
    }
    // Not a BIDS entity: each hyphenated piece (`Marie-Claire`, `Marlow-sub`) on its own.
    const hit = part
      .split("-")
      .find((w) => (CAPITALIZED_WORD.test(w) || CASELESS_WORD.test(w)) && isNameLike(w, true));
    if (hit !== undefined) return hit;
  }
  return null;
}

/**
 * The subject-identifier rule over one field: nothing for a placeholder, the BIDS subject label or
 * a short code; `mef3-subject-name` (identifier) for a name; `mef3-subject-id` (review) for other
 * text.
 */
function subjectIdFindings(value: string, field: string, path: string): Finding[] {
  if (isMef3Placeholder(value, path)) return [];
  const reading = readSubjectId(value, path);
  if (reading === "none") return [];
  const text = value.trim();
  if (reading === "name") {
    return [{ kind: "mef3-subject-name", severity: "identifier", field, shape: shapeOf(text) }];
  }
  return [
    {
      kind: "mef3-subject-id",
      severity: "review",
      field,
      shape: shapeOf(text),
    },
  ];
}

/** The MEF3 rules over one `.tmet` file's fields, for the file at `path`. */
export function scanMef3Metadata(metadata: Mef3Metadata, path: string): Finding[] {
  const out: Finding[] = [];
  const addHiddenName = (field: string, hidden: string) => {
    const finding: Finding =
      field === "mef3.subject_ID"
        ? { kind: "mef3-subject-name", severity: "identifier", field, shape: shapeOf(hidden) }
        : nameFinding("mef3-subject-name", "identifier", field, hidden);
    const visible = out.find((f) => f.kind === finding.kind && f.field === field);
    if (visible) mergeNameDigests(visible, finding);
    else out.push(finding);
  };
  const s3 = metadata.section3;
  if (s3) {
    for (const [field, value] of [
      ["mef3.subject_name_1", s3.subjectName1],
      ["mef3.subject_name_2", s3.subjectName2],
    ] as const) {
      if (isMef3Placeholder(value, path)) continue;
      out.push(nameFinding("mef3-subject-name", "identifier", field, value.trim()));
    }
    out.push(...subjectIdFindings(s3.subjectId, "mef3.subject_ID", path));
    // A field blanked at its first byte still holds what came after: never read as empty.
    for (const [word, hidden] of s3.hiddenAfterNul) {
      addHiddenName(`mef3.${word}`, hidden);
    }
  }
  // The anonymized label is a code by design (`MAYO_017`): only the rule's name reading fires.
  if (
    !isMef3Placeholder(metadata.anonymizedName, path) &&
    readSubjectId(metadata.anonymizedName, path) === "name"
  ) {
    out.push(
      nameFinding(
        "mef3-subject-name",
        "identifier",
        "mef3.anonymized_name",
        metadata.anonymizedName.trim(),
      ),
    );
  }
  if (metadata.anonymizedNameAfterNul !== null) {
    addHiddenName("mef3.anonymized_name", metadata.anonymizedNameAfterNul);
  }
  const sessionHit = sessionNameHit(metadata.sessionName, path);
  if (sessionHit !== null) {
    out.push({
      kind: "mef3-subject-name",
      severity: "identifier",
      field: "mef3.session_name",
      shape: shapeOf(sessionHit),
    });
  }
  const text: [string, string][] = [];
  if (s3) text.push(["mef3.recording_location", s3.recordingLocation]);
  const s2 = metadata.section2;
  if (s2) {
    text.push(["mef3.session_description", s2.sessionDescription]);
    text.push(["mef3.channel_description", s2.channelDescription]);
  }
  for (const [field, value] of text) {
    // A path and contact details in one field are one finding: the field needs a look.
    const hit = freeTextFindings(value, "mef3-freetext", field).findings[0];
    if (hit) out.push({ ...hit, kind: "mef3-freetext", severity: "review" });
  }
  const date = mef3StartDate(metadata);
  if (date !== null) {
    out.push({
      kind: "mef3-start-date",
      severity: "review",
      field: "mef3.start_time",
      shape: shapeOf(date),
    });
  }
  return out;
}

/** A read that left every field that can name a person unread, with no finding. */
const personFieldUnread = (): ReaderResult => ({
  findings: [],
  coverage: "partial",
  incomplete: "person-field-unread",
});

/** The registry's `LimitExceeded`, by name: this module imports the registry only as types. */
const isLimitError = (e: unknown) => e instanceof Error && e.name === "LimitExceeded";

export const MEF3_READER: FormatReader = {
  id: "mef3",
  extensions: [TMET],
  limits: MEF3_READER_LIMITS,
  version: "1",
  companions(path, siblings) {
    // The signal and its index beside the metadata, under its base name: the recording's, and
    // never opened. Neither is required: a segment without them holds nothing more to screen.
    return pairByName(stem(path, TMET), [], [".tdat", ".tidx"], siblings);
  },
  async scan(src: RangeSource & { readonly limited?: boolean }, path): Promise<ReaderResult> {
    // One read of the whole layout. A source past its limits refuses it, and nothing is read:
    // the subject's fields among it, so the file is a person field unread, never `limit`.
    let bytes: Uint8Array;
    try {
      bytes = await src.read(0, MEF3_METADATA_BYTES);
    } catch (e) {
      if (isLimitError(e) && src.limited === true) return personFieldUnread();
      throw e;
    }
    const reading = readMef3Metadata(bytes);
    if (reading.kind === "not-mef3") return { findings: [], coverage: "not-applicable" };
    // Another version or byte order: none of its fields were read, the subject's included.
    if (reading.kind === "unsupported-version") return personFieldUnread();
    if (reading.kind !== "metadata") {
      return { findings: [], coverage: "partial", incomplete: reading.kind };
    }
    const findings = scanMef3Metadata(reading.metadata, path);
    const unread = reading.metadata.unread;
    return unread === undefined
      ? { findings, coverage: "complete" }
      : { findings, coverage: "partial", incomplete: unread };
  },
};
