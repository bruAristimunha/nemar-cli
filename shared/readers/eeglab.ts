/**
 * The EEGLAB `.set` reader. A `.set` file is a MAT-file:
 * classic (Level 5, `-v6` or `-v7`) or `-v7.3` (HDF5); the shared MATLAB layer
 * (`mat-generic.ts`) reads both into the same arrays, and the signal (`data`, `icaact`, `times`,
 * ...) is skipped by size, never read. EEGLAB writes the `EEG` structure either as one variable
 * or as one variable per field (`save -struct`); both read the same here.
 *
 * The rules, by EEGLAB field. A field is named
 * from the `EEG` variable, or from the top level when EEGLAB saved one variable per field;
 * other variables (`ALLEEG`, `CURRENTSET`, a pipeline's own) get the free-text rules by their
 * leaf names only, without the EEGLAB field rules below:
 *
 * - `subject`: SNIRF's `SubjectID` rule ({@link readSubjectId}): `eeglab-subject-name`
 *   (identifier) for a name-like word of letters only, `eeglab-subject-freetext` (review) for
 *   other text; nothing for a placeholder, the BIDS subject label or a short code.
 * - `filepath`, and every other location field (`isLocationField`, shared by every format:
 *   `chaninfo.filename`, `splinefile`, `dipfit.hdmfile`, `etc.original_mff`, ...): not scanned
 *   (the free-text rules, `scanMatText`, skip them). They record
 *   where the researcher kept the file and name no participant.
 * - `history` and `setname`: person names ({@link personNameIn}), never paths. On a line with no
 *   such name, lowercase the label and consider its leading letter run, joining two runs across
 *   `_` or `-`. After a leading code, take the first run of at least five letters. Candidates
 *   need at least five letters and exclude neutral words, EEGLAB processing labels, English
 *   calendar words and the file's BIDS entity values. Labels come from `setname`, `Parent dataset:`
 *   or `Parent dataset "<setname>":` lines in `comments`, and `EEG.setname` assignments or
 *   `pop_editset`'s `setname` arguments in `history`. The dataset fold discards labels shared by
 *   multiple BIDS subjects, drops a subject's labels if it has more than two distinct candidates,
 *   and keeps review findings only when at least three subjects still qualify. A `.set` inside a
 *   ZIP uses the archive's path in this fold. A root ZIP without a BIDS subject in its name
 *   loses its label candidates even when its member paths name subjects.
 * - The event tables (`event`, `urevent`, `epoch`): `type` gets the person-name rule only, as
 *   `eeglab-event-name` (review), and numeric and code-like types never fire; every other column
 *   is not scanned, as BIDS `events.tsv` is not (lead ruling P1').
 * - Channel labels never fire: `chanlocs.labels`, `urchanlocs.labels` and
 *   `chaninfo.nodatchans.labels` are not scanned.
 * - `datfile` (or `data` as text): following EEGLAB's `pop_loadset`, require the `.set`'s own
 *   basename with the named signal extension (`.fdt` or `.dat`) beside it. Discard the reference's
 *   directory and note a basename mismatch. A missing companion makes the read partial, retaining
 *   text findings. The signal file is never read.
 * - `BIDS` (the BIDS plugin's copy of the sidecars): the free-text rules without the
 *   person-field rule, since its keys are BIDS's own words (`LongName`).
 * - Everything else (`comments`, `etc`, `group`, `condition`, `session`, ...): the free-text
 *   rules (`scanMatText`).
 *
 * In a v7.3 file, cell members and struct-array fields (event types, channel labels) sit
 * behind object references, under `/#refs#`, without their field names: they get the
 * free-text rules (paths and contact details), not the person-name rule.
 */

import type { FormatReader, ReaderResult } from "../identifier-readers";
import { type Finding, isNameLike, nameFinding, shapeOf } from "../identifier-scan";
import type { MatEntry } from "../mat-meta";
import {
  MAT_READER_LIMITS,
  linesOf,
  matResult,
  scanMatText,
  textOf,
  walkMatForReader,
} from "./mat-generic";
import { BIDS_ENTITY_KEYS } from "./mef3";
import { readSubjectId } from "./snirf";
import { pairByName, splitPath, stem } from "./text-header";

const SET = ".set";
const FDT = ".fdt";
const DAT = ".dat";

const EEGLAB_LABEL_WORDS: ReadonlySet<string> = new Set([
  "continuous",
  "epochs",
  "epoched",
  "pruned",
  "ica",
  "filtered",
  "resampled",
  "rereferenced",
  "reref",
  "merged",
  "datasets",
  "imported",
  "data",
  "eeg",
  "file",
  "edf",
  "bdf",
  "neuroscan",
  "biosemi",
  "brainvision",
  "cleaned",
  "clean",
  "interp",
  "interpolated",
  "asr",
  "highpass",
  "lowpass",
  "bandpass",
  "notch",
  "average",
  "baseline",
  "channels",
  "rejected",
  "removed",
  "preproc",
  "preprocessed",
  "raw",
]);

// Dates in labels can vary by subject without naming a participant.
const ENGLISH_CALENDAR_WORDS: ReadonlySet<string> = new Set([
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "jan",
  "feb",
  "mar",
  "apr",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
]);

// Short words that open a processing label (`rest_eyesopen`, `task_oddball`, `eeg_filtered`).
// A letter run that is one of these, a BIDS entity key or an EEGLAB word is no half of a
// name, so the two runs are not joined. Keep this list small: each word here is one a
// participant's name can no longer start with.
const LABEL_PREFIXES: ReadonlySet<string> = new Set(["eeg", "meg", "ieeg", "rest", "task"]);

/** Candidate status stays in memory alongside the digest, outside the serialized finding. */
export const eeglabLabelCandidates = new WeakSet<Finding>();

/** EEGLAB's own top-level fields that the field word may name (a closed set). */
const NAMED_FIELDS: ReadonlySet<string> = new Set([
  "setname",
  "filename",
  "comments",
  "group",
  "condition",
  "session",
  "etc",
  "event",
  "urevent",
  "chanlocs",
  "chaninfo",
  "ref",
  "eventdescription",
  "epochdescription",
  "reject",
  "stats",
  "dipfit",
  "BIDS",
]);

/** The event tables: one struct element per event or epoch, one field per column. */
const EVENT_TABLES: ReadonlySet<string> = new Set(["event", "urevent", "epoch"]);

/** The EEGLAB fields an array sits under: the `EEG` variable's name dropped when it has one. */
export function eeglabFields(entry: MatEntry): string[] {
  const f = entry.fields;
  return f[0] === "EEG" && f.length > 1 ? f.slice(1) : f;
}

const startsWith = (fields: readonly string[], prefix: readonly string[]) =>
  prefix.every((p, i) => fields[i] === p);

/** A capitalized word of letters (and `' -`) that the scanner's word test calls name-like. */
const NAME_WORD = /^\p{Lu}[\p{Ll}'-]*\p{Ll}$/u;

/**
 * The person-name rule for free text that is not a person's field (event types, `history`):
 * two capitalized words in a row that the word test calls name-like, as a given name and a
 * family name are written, outside file paths ({@link withoutPaths}). A single word never fires: event types and commands are words
 * (`square`, `Target`, `pop_epoch`), and the word test calls almost all of them name-like.
 * Returns the matched words, or null. A caller can supply lowercase neutral words for its format.
 */
export function personNameIn(text: string, extraNeutral?: ReadonlySet<string>): string | null {
  const nameWord = (word: string) => NAME_WORD.test(word) && isNameLike(word, false, extraNeutral);
  const words = withoutPaths(text)
    .split(/[^\p{L}'-]+/u)
    .filter((w) => w !== "");
  for (let i = 0; i + 1 < words.length; i++) {
    const a = words[i] as string;
    const b = words[i + 1] as string;
    if (nameWord(a) && nameWord(b)) return `${a} ${b}`;
  }
  return null;
}

/**
 * Text with its file paths taken out: a quoted string holding a `/` or `\\`, and any other run
 * of non-blank characters that does. Folder names on the researcher's machine are not scanned
 * (the `filepath` ruling), so they cannot fire the person-name rule either.
 */
export function withoutPaths(text: string): string {
  return text.replace(/'[^']*[/\\][^']*'|"[^"]*[/\\][^"]*"/g, " ").replace(/\S*[/\\]\S*/g, " ");
}

/** The file a `.set` names for its signal, or null when its signal is in the file. */
export function fdtNamed(entries: readonly MatEntry[]): string | null {
  let datfile: string | null = null;
  let data: string | null = null;
  for (const e of entries) {
    if (e.class !== "char") continue;
    const f = eeglabFields(e);
    if (f.length !== 1) continue;
    if (f[0] === "datfile") datfile = textOf(e);
    // Older EEGLAB wrote the file name in `data` itself.
    if (f[0] === "data") data = textOf(e);
  }
  if (datfile) return datfile;
  if (data && /\.(fdt|dat)$/i.test(data)) return data;
  return null;
}

/** Subject and session directory labels, and entity values in the recording's own name. */
function bidsEntityValues(path: string): ReadonlySet<string> {
  const { dir, name } = splitPath(path);
  const directories = dir.matchAll(/(?:^|\/)(?:sub|ses)-([\p{L}\p{N}]+)(?=\/)/gu);
  const filename = stem(name, SET).matchAll(/(?:^|_)[a-z]+-([\p{L}\p{N}]+)(?=_|$)/gu);
  return new Set([...directories, ...filename].map((match) => (match[1] as string).toLowerCase()));
}

/** The quoted value of each `setname` key in one `pop_editset` argument list. */
function* editsetLabels(args: string): Iterable<string> {
  let depth = 0;
  let start = 0;
  let argument = 0;
  let setname = false;
  for (const { 0: token, index } of args.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[()[\]{},%]/g)) {
    if (token === "%") return;
    if (token === "," || (token === ")" && depth === 0)) {
      if (depth !== 0) continue;
      const value = args.slice(start, index).trim();
      if (argument % 2 === 1) setname = value === "'setname'";
      else if (setname && /^'(?:[^']|'')*'$/.test(value)) yield value.slice(1, -1);
      if (token === ")") return;
      start = index + 1;
      argument++;
    } else if (token === "(" || token === "[" || token === "{") depth++;
    else if (token === ")" || token === "]" || token === "}") depth--;
  }
}

function* historyLabels(line: string): Iterable<string> {
  // Skip quoted strings and comments when looking for commands.
  const commands =
    /\bEEG\.setname\s*=\s*('(?:[^']|'')*')|\bpop_editset\s*\(|'(?:[^']|'')*'|"(?:[^"]|"")*"|%/g;
  for (const { 0: command, 1: assignment, index } of line.matchAll(commands)) {
    if (command === "%") return;
    if (assignment !== undefined) yield assignment.slice(1, -1);
    else if (command.startsWith("pop_editset")) {
      yield* editsetLabels(line.slice(index + command.length));
    }
  }
}

/** The leading letter run, joined with a second one (`anna_kowalski`) when both may be name parts. */
function joinedRuns(text: string, entities: ReadonlySet<string>): string | undefined {
  const runs = /^(\p{L}+)(?:[_-](\p{L}+))?/u.exec(text);
  if (!runs) return undefined;
  const first = runs[1] as string;
  const second = runs[2];
  const nameRun = (run: string) =>
    !EEGLAB_LABEL_WORDS.has(run) &&
    !BIDS_ENTITY_KEYS.has(run) &&
    !LABEL_PREFIXES.has(run) &&
    !entities.has(run);
  return second !== undefined && nameRun(first) && nameRun(second) ? first + second : first;
}

function labelCandidate(
  label: string,
  field: "setname" | "comments" | "history",
  entities: ReadonlySet<string>,
): Finding | null {
  const text = label.trim().toLowerCase();
  const code = /^(?:\p{L}+[-_]?)?\p{N}+\p{L}*[\s_-]+/u.exec(text);
  const token = code
    ? /\p{L}{5,}/u.exec(text.slice(code[0].length))?.[0]
    : joinedRuns(text, entities);
  if (
    !token ||
    !/^\p{Ll}{5,}$/u.test(token) ||
    !isNameLike(token) ||
    EEGLAB_LABEL_WORDS.has(token) ||
    ENGLISH_CALENDAR_WORDS.has(token) ||
    entities.has(token)
  ) {
    return null;
  }
  const kind = field === "history" ? "eeglab-history-name" : "eeglab-setname-name";
  const finding = nameFinding(kind, "review", `eeglab.${field}`, token);
  eeglabLabelCandidates.add(finding);
  return finding;
}

/** Add the labels and the ordinary name finding for a top-level text field. */
function scanLabelField(
  entry: MatEntry,
  field: "setname" | "comments" | "history",
  entities: ReadonlySet<string>,
  out: Finding[],
): void {
  let firstName: string | null = null;
  let firstSetnameLine = true;
  for (const line of linesOf(entry)) {
    if (line.trim() === "") continue;
    // `pop_epoch` also wraps the parent name in quotes before the colon.
    const parent =
      field === "comments" ? /^\s*Parent dataset(?:\s+"([^"]*)":|:\s*(.*)$)/i.exec(line) : null;
    const parentLabel = parent?.[1] ?? parent?.[2];
    if (field === "comments" && parentLabel === undefined) continue;
    const hit = personNameIn(line);
    firstName ??= hit;
    const skip = hit !== null || (field === "setname" && !firstSetnameLine);
    firstSetnameLine = false;
    if (skip) continue;
    const labels = field === "history" ? historyLabels(line) : [parentLabel ?? line];
    for (const label of labels) {
      const finding = labelCandidate(label, field, entities);
      if (finding) out.push(finding);
    }
  }
  // `history` and `setname` keep the ordinary name rule, without the path rule.
  if (field !== "comments" && firstName !== null) {
    out.push({
      kind: field === "history" ? "eeglab-history-name" : "eeglab-setname-name",
      severity: "review",
      field: `eeglab.${field}`,
      shape: shapeOf(firstName),
    });
  }
}

/** The EEGLAB rules over a walk's arrays, for the file at `path`. */
export function scanEeglabEntries(entries: readonly MatEntry[], path: string): Finding[] {
  const out: Finding[] = [];
  const entities = bidsEntityValues(path);
  for (const entry of entries) {
    const f = eeglabFields(entry);
    const top = f[0] ?? "";
    if (f.length === 1 && (top === "datfile" || top === "data")) continue;
    if ((top === "chanlocs" || top === "urchanlocs") && f[1] === "labels") continue;
    if (startsWith(f, ["chaninfo", "nodatchans", "labels"])) continue;
    if (top === "subject" && f.length === 1) {
      if (entry.class !== "char") continue;
      const value = textOf(entry);
      const reading = readSubjectId(value, path);
      if (reading === "none") continue;
      out.push(
        reading === "name"
          ? {
              kind: "eeglab-subject-name",
              severity: "identifier",
              field: "eeglab.subject",
              shape: shapeOf(value),
            }
          : {
              kind: "eeglab-subject-freetext",
              severity: "review",
              field: "eeglab.subject",
              shape: shapeOf(value),
            },
      );
      continue;
    }
    if ((top === "history" || top === "setname" || top === "comments") && f.length === 1) {
      scanLabelField(entry, top, entities, out);
      if (top !== "comments") continue;
    }
    // The event tables (lead ruling P1'): `type` gets the person-name rule only; every other
    // column is not scanned, as BIDS events.tsv is not.
    if (EVENT_TABLES.has(top) && f.length >= 2) {
      if (f.length !== 2 || f[1] !== "type" || entry.class !== "char") continue;
      const hit = personNameIn(textOf(entry));
      if (hit) {
        out.push({
          kind: "eeglab-event-name",
          severity: "review",
          field: "eeglab.event.type",
          shape: shapeOf(hit),
        });
      }
      continue;
    }
    const operator = top === "operator" && f.length === 1;
    const word =
      top === "#refs#"
        ? "eeglab.cell"
        : operator || NAMED_FIELDS.has(top)
          ? `eeglab.${top}`
          : "eeglab.field";
    // EEG.BIDS mirrors the dataset's BIDS sidecars and tables, whose keys are BIDS's own words:
    // the identifier-key, path and contact rules, not the person-field rule (lead ruling 5).
    out.push(...scanMatText(entry, word, { personFields: top !== "BIDS", nameField: operator }));
  }
  return out;
}

export const EEGLAB_READER: FormatReader = {
  id: "eeglab",
  extensions: [SET],
  limits: MAT_READER_LIMITS,
  version: "2",
  companions(path, siblings) {
    // The signal file beside a `.set` under its base name is the set's; whether one is needed is
    // the content's to say (`needs`), so a set with its signal inside needs none.
    return pairByName(stem(path, SET), [], [FDT, DAT], siblings);
  },
  async scan(src, path, limits): Promise<ReaderResult> {
    const walk = await walkMatForReader(src, limits);
    // The generic MAT fold merges findings by field. Keep label candidates distinct until the
    // dataset can compare their digests across fields and files.
    const candidates: Finding[] = [];
    const findings: Finding[] = [];
    for (const f of scanEeglabEntries(walk.entries, path)) {
      (eeglabLabelCandidates.has(f) ? candidates : findings).push(f);
    }
    const result = matResult(findings, walk);
    if (result.coverage === "not-applicable") return result;
    result.findings = result.findings.concat(candidates);
    const fdt = fdtNamed(walk.entries);
    if (fdt === null) return result;
    const named = splitPath(fdt.replaceAll("\\", "/")).name;
    const extension = /\.(?:fdt|dat)$/i.exec(named)?.[0];
    // An unrecognized reference is still missing. It can never claim a different file type.
    if (extension === undefined) return { ...result, needs: [""] };
    const ownBase = stem(splitPath(path).name, SET);
    return {
      ...result,
      needs: [ownBase + extension],
      ...(named.slice(0, -extension.length) === ownBase
        ? {}
        : { notes: ["companion-name-mismatch"] }),
    };
  },
};
