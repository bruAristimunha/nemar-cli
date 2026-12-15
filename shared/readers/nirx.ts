/**
 * The NIRx reader: the text of NIRx `.hdr` headers (NIRStar, and NIRSport2's `*_config.hdr`) and
 * `.inf` subject files, each read whole up to 1 MiB. The signal files (`.wl1`, `.wl2`), the `.dat`
 * and the `.evt` are never read; they are the header's companions.
 *
 * What it reports:
 *
 * - `nirx-subject-name` (identifier): a person field (the subject's `Name=` in an `.inf`,
 *   NIRSport2's `experiment_subject=`, an operator or experimenter) that is not empty, reads as a
 *   name, and is not the BIDS subject label of the file's path. The subject's `Name=` in
 *   `[Subject Demographics]` is read by the one subject-identifier rule (`readSubjectId`, shared
 *   with SNIRF's `SubjectID` and EEGLAB's `subject`): a name-like word of letters only is
 *   `nirx-subject-name`; other text with a name-like word in it (letters fused with digits, an
 *   underscore-joined code) is `nirx-subject-freetext` (review); the BIDS label and short codes
 *   are nothing.
 * - `nirx-demographics`: a birth date, by A4's rule: to the day it is an identifier; a year or a
 *   year and month is review; empty or a placeholder is nothing. An age alone is nothing (ages are
 *   routinely public in participants.tsv).
 * - `nirx-freetext` (review) and `local-user-path`: an email address, a phone number or a
 *   home-directory path in a contact or notes field (`Contact Information`, `Notes`, and
 *   NIRSport2's `experiment_subject_contact_info` and `experiment_remarks`).
 *   Unknown header keys, values and free-text lines can also report a name as `nirx-freetext`.
 * - `nirx-header-date` (a date kind, ADR 0090): the header's acquisition `Date=`, unless it is
 *   empty or a year-only date. A date in a layout the scanner cannot parse is reported too: the
 *   field holds nothing but the acquisition date.
 *
 * **Companions are paired by name** (lead ruling, phase A2): an `.hdr` needs `<base>.wl1` and
 * `<base>.wl2` beside it and claims `<base>.dat`, `.evt` and `.inf` when they are there (NIRSport2's
 * base drops `_config`); an `.inf` needs `<base>.hdr`. A NIRStar header whose `FileName=` is not its
 * own base name carries the note `companion-name-mismatch` (never a gap).
 *
 * A file with the extension that does not start like a NIRx text header (an Analyze `.hdr` of an
 * MRI, a Windows driver `.inf`) is `not-applicable`: counted as unscreened, never `unchecked`.
 *
 * Coverage: a file past 1 MiB, or unknown header metadata or a subject-block value (a
 * name, a birth date, contact or notes text) past the free-text rules' 4,096 characters is
 * `partial` (`person-field-unread`), which no acknowledgment credits (ADR 0157); a date or file
 * name past that bound is `partial` (`limit`). A file without its own section is `partial`
 * (`person-field-unread`): its lines go through the free-text rules, never a name rule. A quoted
 * subject-block value left open (`Additional Notes="...` running on to later lines) is
 * `person-field-unread` too: its continuation lines are read by no rule.
 */

import type { FormatReader, RangeSource, ReaderResult } from "../identifier-readers";
import {
  type Finding,
  datePrecision,
  hasDateFinerThanYear,
  isNameLike,
  mergeNameDigests,
  nameFinding,
  shapeOf,
} from "../identifier-scan";
import { isPersonField } from "./person-fields";
import { readSubjectId } from "./snirf";
import {
  type IniSection,
  TEXT_HEADER_LIMITS,
  capText,
  checkReference,
  decodeHeader,
  entryValue,
  freeTextFindings,
  isAnotherFormat,
  pairByName,
  parseIni,
  readHeader,
  splitPath,
  startsBinary,
  stem,
  unknownIniNames,
  unplacedTextFindings,
} from "./text-header";

/** The NIRx section names (NIRStar, NIRSport2 and `.inf`): any of them anywhere means screen it. */
export const NIRX_SECTIONS = [
  "GeneralInfo",
  "Subject Demographics",
  "ExperimentNotes",
  "ImagingParameters",
  "Paradigm",
  "DataStructure",
  "GainSettings",
  "Markers",
  "DarkNoise",
  "ChannelsDistance",
] as const;
const KNOWN_SECTIONS = new Set(NIRX_SECTIONS.map((name) => name.toLowerCase()));

const HDR = ".hdr";
const INF = ".inf";
const CONFIG = "_config";

/** The base name of a NIRx file: its path without the extension, and without NIRSport2's `_config`. */
function nirxBase(path: string): string {
  const lower = path.toLowerCase();
  const withoutExt = lower.endsWith(HDR) ? stem(path, HDR) : stem(path, INF);
  return withoutExt.toLowerCase().endsWith(CONFIG)
    ? withoutExt.slice(0, -CONFIG.length)
    : withoutExt;
}

/** Values that mean nothing was entered. */
const PLACEHOLDER = /^(|0+(\.0+)?|-+|n\/?a|none|unknown|x+|\?+|00[./-]00[./-]0{2,4})$/i;

/** A birth-date field. */
const BIRTH_FIELD = /birth|\bdob\b/i;
/** A free-text field that may hold contact details. */
const FREE_TEXT_FIELD = /contact|notes|remarks/i;

// Technical section/key pairs documented by NIRStar or written by Aurora.
const HEADER_KEYS = new Map<string, ReadonlySet<string>>([
  [
    "generalinfo",
    new Set([
      "filename",
      "date",
      "time",
      "device",
      "source",
      "mod",
      "apd",
      "nirstar",
      "subject",
      "version",
      "device id",
      "sources",
      "detectors",
      "sampling rate",
      "amplitude details",
      "triggers",
    ]),
  ],
  [
    "imagingparameters",
    new Set([
      "sources",
      "detectors",
      "shortbundles",
      "shortdetindex",
      "steps",
      "wavelengths",
      "trigins",
      "trigouts",
      "anins",
      "samplingrate",
      "mod amp",
      "threshold",
    ]),
  ],
  ["paradigm", new Set(["stimulustype"])],
  [
    "experimentnotes",
    new Set(["experiment_name", "experiment_subject_age", "experiment_subject_gender"]),
  ],
  ["gainsettings", new Set(["gains"])],
  ["markers", new Set(["events"])],
  ["datastructure", new Set(["s-d-key", "s-d-mask", "channel mask", "channel indices"])],
  ["darknoise", new Set(["wavelength1", "wavelength2"])],
  ["channelsdistance", new Set(["chandis"])],
]);

function isSubjectBlockKey(key: string): boolean {
  return (
    BIRTH_FIELD.test(key) || FREE_TEXT_FIELD.test(key) || isPersonField(key, { bareName: "person" })
  );
}

/** The BIDS subject label of a path (`sub-<label>`), lowercased, or null. */
function subjectLabel(path: string): string | null {
  return /(?:^|\/)sub-([\p{L}\p{N}]+)/u.exec(path)?.[1]?.toLowerCase() ?? null;
}

/**
 * Words a NIRx subject field holds that name the device, the software or the recording rather
 * than a person. Compared lowercase; the scanner's own neutral words are added by `isNameLike`.
 */
const NIRX_WORDS = new Set([
  "nirx",
  "nirs",
  "fnirs",
  "nirscout",
  "nirsport",
  "nirsport2",
  "nirstar",
  "aurora",
  "mne",
  "montage",
  "probe",
  "optode",
  "optodes",
  "task",
  "tasks",
  "all",
  "no",
  "saturation",
  "short",
  "long",
  "test",
  "testing",
  "demo",
  "sample",
  "example",
]);

// Unknown fields also hold metadata about companion BrainVision equipment and software.
const NIRX_HEADER_WORDS = new Set([...NIRX_WORDS, "brain", "brainvision", "recorder"]);

/**
 * A subject name that reads as a person's name. camelCase seams and `_`/`-` split it into words
 * (`TestRecording` is two), words that name the device or the recording are dropped, and the
 * scanner's own name test decides each word left.
 */
function nameIsNameLike(name: string): boolean {
  return name
    .replace(/([\p{Ll}])([\p{Lu}])/gu, "$1 $2")
    .split(/[\s_-]+/)
    .filter((word) => word !== "" && !NIRX_WORDS.has(word.toLowerCase()))
    .some((word) => isNameLike(word));
}

/** True when a name is the path's subject label, with or without `sub-`, in any letter case. */
function isSubjectLabel(name: string, path: string): boolean {
  const label = subjectLabel(path);
  if (label === null) return false;
  const bare = name.trim().toLowerCase().replace(/^sub-/, "");
  return bare === label;
}

/**
 * Whether a raw `key=value` line opens a quoted value it does not close, read from the line as
 * written (the parser strips a value's outer quotes before any rule sees it, so `"He said "fine"`
 * would look closed). A quoted value is closed when its quotes are even in number: a doubled `""`
 * is an escaped quote and keeps the count even, so `"""quoted"" text"` is closed and
 * `"He said "fine"` is open.
 */
function opensQuote(rawLine: string): boolean {
  const eq = rawLine.indexOf("=");
  const value = rawLine.slice(eq + 1).trim();
  if (!value.startsWith('"')) return false;
  return (value.match(/"/g)?.length ?? 0) % 2 === 1;
}

/**
 * Whether a subject block holds a line no rule reads: a quoted value left open (its rest is on
 * later lines), or a non-blank, non-comment line that is no `key=value` entry (such a rest, or
 * text the format does not place).
 */
function hasUnreadLine(section: IniSection | undefined): boolean {
  for (const raw of section?.lines ?? []) {
    if (raw.trim() === "" || /^\s*;/.test(raw)) continue;
    if (raw.indexOf("=") <= 0 || opensQuote(raw)) return true;
  }
  return false;
}

/**
 * Findings from a subject block (an `.inf`'s demographics, or NIRSport2's or NIRStar's experiment
 * notes): person fields, birth dates, and contact or notes text. `cut` says a value was read only
 * in part: past the free-text cap, a quoted value left open, or a line that is no entry.
 */
function screenSubjectBlock(
  section: IniSection | undefined,
  path: string,
  findings: Finding[],
  demographics = false,
): { cut: boolean } {
  // Every rule below reads one entry's value, on its own line: a line that is no entry is unread.
  let cut = hasUnreadLine(section);
  const seen = new Map<string, Finding>();
  const once = (finding: Finding) => {
    const held = seen.get(finding.kind);
    if (held) {
      mergeNameDigests(held, finding);
      return;
    }
    seen.set(finding.kind, finding);
    findings.push(finding);
  };
  for (const { key, value } of section?.entries ?? []) {
    // Every rule below reads at most the cap of one value.
    const capped = capText(value.trim());
    cut ||= capped.cut;
    const v = capped.text;
    if (v === "") continue;
    if (BIRTH_FIELD.test(key)) {
      if (PLACEHOLDER.test(v)) continue;
      const precision = datePrecision(v);
      once({
        kind: "nirx-demographics",
        severity: precision === "day" ? "identifier" : "review",
        field: "birth date",
        shape: shapeOf(v),
      });
    } else if (FREE_TEXT_FIELD.test(key)) {
      for (const f of freeTextFindings(v, "nirx-freetext", key).findings) once(f);
    } else if (demographics && key.toLowerCase() === "name") {
      // The subject's own identifier: the shared rule, with the NIRx device words dropped.
      if (PLACEHOLDER.test(v) || !nameIsNameLike(v)) continue;
      const reading = readSubjectId(v, path);
      if (reading === "none") continue;
      once(
        reading === "name"
          ? nameFinding("nirx-subject-name", "identifier", key, v)
          : {
              kind: "nirx-subject-freetext",
              severity: "review",
              field: key,
              shape: shapeOf(v),
            },
      );
    } else if (isPersonField(key, { bareName: "person" })) {
      if (PLACEHOLDER.test(v) || !nameIsNameLike(v) || isSubjectLabel(v, path)) continue;
      once({ kind: "nirx-subject-name", severity: "identifier", field: key, shape: shapeOf(v) });
    }
  }
  return { cut };
}

/**
 * Screen one NIRx file's text. `path` decides whether it is a header or an `.inf`; `whole` says
 * whether the text is the whole file.
 */
export function scanNirxText(
  text: string,
  path: string,
  whole: boolean,
  binaryStart = false,
): ReaderResult {
  const findings: Finding[] = [];
  const isHeader = path.toLowerCase().endsWith(HDR);
  const sections = parseIni(text);
  const section = sections.get(isHeader ? "generalinfo" : "subject demographics");
  if (!section) {
    // The file's own section is missing. Only content that shows another format
    // (`isAnotherFormat`: binary, no NIRx section name, no screened key anywhere; an Analyze image
    // header) is not this reader's. Anything else (a Windows driver `.inf`, an `.hdr` with only
    // `[ExperimentNotes]`) gets the person, birth-date and contact rules on every section and the
    // free-text rules on every line, and is a partial read.
    if (isAnotherFormat(binaryStart, text, NIRX_SECTIONS)) {
      return { findings, coverage: "not-applicable" };
    }
    for (const block of sections.values()) screenSubjectBlock(block, path, findings);
    const seen = new Set(findings.map((f) => f.kind));
    for (const f of unplacedTextFindings(text, "nirx-freetext")) {
      if (!seen.has(f.kind)) {
        seen.add(f.kind);
        findings.push(f);
      }
    }
    // A line outside the sections this reader places goes through no name rule, and any line
    // may hold a name: a person field unread (ADR 0157), never the credited `unsupported-version`.
    return { findings, coverage: "partial", incomplete: "person-field-unread" };
  }
  let unmatched = false;
  // A value cut that names no person (the date, the file name), and a subject block's value cut.
  let cut = false;
  let personCut = false;

  if (isHeader) {
    const general = section;
    const dateValue = entryValue(general, "Date");
    const dateCapped = dateValue === undefined ? undefined : capText(dateValue);
    cut ||= dateCapped?.cut ?? false;
    const date = dateCapped?.text;
    if (date !== undefined && date !== "" && !isYearOnlyDate(date)) {
      findings.push({
        kind: "nirx-header-date",
        severity: "review",
        field: "Date",
        shape: shapeOf(date),
      });
    }
    // NIRStar names the recording's base name; NIRSport2 writes no FileName.
    const fileName = entryValue(general, "FileName");
    if (fileName !== undefined && fileName !== "") {
      const { name } = splitPath(nirxBase(path));
      const capped = capText(fileName);
      cut ||= capped.cut;
      if (checkReference(capped.text, name, name) !== "match") unmatched = true;
    }
    // NIRSport2 keeps the subject in the header's experiment notes; NIRStar keeps notes there.
    personCut ||= screenSubjectBlock(sections.get("experimentnotes"), path, findings).cut;
    const { finding, cut: unknownCut } = unknownIniNames(
      sections,
      (section, key) =>
        key === undefined
          ? KNOWN_SECTIONS.has(section)
          : (HEADER_KEYS.get(section)?.has(key.toLowerCase()) ?? false) ||
            (section === "experimentnotes" && isSubjectBlockKey(key)),
      NIRX_HEADER_WORDS,
      "nirx-freetext",
    );
    personCut ||= unknownCut;
    if (finding && !findings.some(({ kind }) => kind === finding.kind)) findings.push(finding);
  } else {
    personCut ||= screenSubjectBlock(section, path, findings, true).cut;
  }

  const notes = unmatched ? { notes: ["companion-name-mismatch" as const] } : {};
  // A subject block's value past the free-text cap, or a file past the byte limit (whose rest can
  // hold a subject block), leaves a person field unread, which no acknowledgment credits
  // (ADR 0157). A date or file name past the cap is `limit`.
  if (!whole || personCut) {
    return { findings, coverage: "partial", incomplete: "person-field-unread", ...notes };
  }
  if (cut) return { findings, coverage: "partial", incomplete: "limit", ...notes };
  return { findings, coverage: "complete", ...notes };
}

/**
 * A NIRx `Date=` that is only a year: `2019`, or 1 January in a layout the scanner reads. A value
 * the scanner reads no date in at all is not year-only (it is reported, see the module comment).
 */
function isYearOnlyDate(value: string): boolean {
  if (/^\s*\d{4}\s*$/.test(value)) return true;
  // NIRStar writes `Wed, Oct 2, 2019`; the scanner reads the day first, so turn `Oct 2, 2019`
  // into `2 Oct 2019` before asking it.
  const normalized = value.replace(/([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})/, "$2 $1 $3");
  return (
    !hasDateFinerThanYear(normalized) && /\b1\s*(jan|january|\.0?1\.)|-01-01\b/i.test(normalized)
  );
}

export const NIRX_READER: FormatReader = {
  id: "nirx",
  extensions: [HDR, INF],
  limits: TEXT_HEADER_LIMITS,
  version: "2",
  companions(path, siblings) {
    const base = nirxBase(path);
    if (path.toLowerCase().endsWith(HDR)) {
      return pairByName(base, [".wl1", ".wl2"], [".dat", ".evt", INF], siblings);
    }
    // An `.inf` belongs to the NIRStar header of the same base name.
    return pairByName(base, [HDR], [], siblings);
  },
  async scan(src: RangeSource, path: string, limits) {
    const { bytes, whole } = await readHeader(src, limits.maxBytes);
    return scanNirxText(decodeHeader(bytes), path, whole, startsBinary(bytes));
  },
};
