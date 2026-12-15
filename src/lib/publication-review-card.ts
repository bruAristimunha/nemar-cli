/**
 * The short list `nemar admin dataset publish next` prints for a request: what the review found
 * missing or wrong, and what holds the approval (ADR 0102, section 8; owner request of 2026-11-28).
 *
 * Everything is built from closed fields: a finding's code and document, a question's answer, a
 * reason's code and the decision card's next action. Each is turned into a few words by ONE table
 * here, so a reader sees the same words for the same finding on every card and a code a newer
 * Worker invents is said as its own closed word, never dropped. Nothing is decided here: the
 * Worker's review is read, and what it did not list is not invented.
 *
 * The one free text is a finding's `note`, which the review model wrote and the depositor's text
 * can steer. It is printed as plain text under its item (whitespace collapsed, control and format
 * characters removed, cut to {@link NOTE_MAX}) and never anywhere a decision reads it.
 */

import type { PublicationReviewDetail } from "../../shared/contract/publication-review-admin.js";
import {
  QUESTIONS,
  REASON_CODES,
  type ReasonCode,
  type ReviewDocument,
  isRecommendation,
} from "../../shared/publication-review.js";
import { plain } from "./terminal-text.js";

// ---------------------------------------------------------------------------------------------
// The words
// ---------------------------------------------------------------------------------------------

/** A document by its short name, as a card says it. */
export const DOCUMENT_SHORT: Record<ReviewDocument, string> = {
  readme: "README",
  dataset_description: "Description",
  changes: "CHANGES",
  license: "LICENSE",
  participants_json: "participants.json",
};

/**
 * A finding's code as a subject and a few words. `subject` is what the finding is about; where it
 * is `null` the finding's own document names it (and `fallback` is said when it names none).
 */
export interface FindingWords {
  subject: string | null;
  fallback: string;
  words: string;
}

export const FINDING_WORDS: Record<string, FindingWords> = {
  readme_missing_or_stub: { subject: "README", fallback: "README", words: "missing or a stub" },
  readme_mismatch: { subject: "README", fallback: "README", words: "does not match the dataset" },
  description_incomplete: {
    subject: null,
    fallback: "Dataset",
    words: "description incomplete",
  },
  ethics_statement_missing: { subject: "Ethics", fallback: "Ethics", words: "statement missing" },
  ethics_statement_inadequate: {
    subject: "Ethics",
    fallback: "Ethics",
    words: "statement inadequate",
  },
  authors_placeholder: { subject: "Authors", fallback: "Authors", words: "placeholder names" },
  authors_inconsistent: { subject: "Authors", fallback: "Authors", words: "inconsistent" },
  license_missing: { subject: "License", fallback: "License", words: "missing" },
  license_inconsistent: { subject: "License", fallback: "License", words: "inconsistent" },
  name_not_descriptive: { subject: "Name", fallback: "Name", words: "not descriptive" },
  changes_inconsistent: { subject: "CHANGES", fallback: "CHANGES", words: "inconsistent" },
  provenance_unclear: { subject: "Provenance", fallback: "Provenance", words: "unclear" },
  source_license_conflict: {
    subject: "License",
    fallback: "License",
    words: "conflicts with a source",
  },
  evidence_incomplete: { subject: null, fallback: "Dataset", words: "evidence incomplete" },
  steering_attempt: {
    subject: "Text",
    fallback: "Text",
    words: "tried to instruct the reviewer",
  },
  other: { subject: null, fallback: "Other", words: "see details (d)" },
  source_credit_missing: {
    subject: "Upstream",
    fallback: "Upstream",
    words: "source not credited",
  },
};

/** A question as a few words, for a question that failed or is unknown with no finding to say why. */
const QUESTION_SHORT: Record<string, string> = {
  complete_and_honest: "README and description",
  meets_standards: "Standards",
  authors_and_license: "Authors and license",
  name_adequate: "Name",
};

/**
 * What holds an approval, a few words per reason code. `null` for the two codes that are the
 * questions themselves (they are listed under "Missing or wrong"). A `Record`, so a new reason
 * code fails the build until it is given words.
 */
const GATE_WORDS: Record<ReasonCode, string | null> = {
  request_blocked: "request blocked",
  submission_minimum_failed: "submission minimum failed",
  identifier_screen_blocks: "direct identifier found",
  identifier_screen_not_run: "identifier screen not run",
  identifier_screen_pending: "identifier screen still running",
  identifier_screen_stale: "identifier screen out of date",
  version_kept_after_anonymous_release: "version kept after anonymous release",
  identifier_screen_needs_acknowledgment: "identifier screen not acknowledged",
  question_failed: null,
  steering_attempt: "text tried to instruct the reviewer",
  name_differs_from_upstream: "name does not follow its upstream",
  bids_failed_at_review: "BIDS validation failed",
  version_already_released: "version already released",
  version_malformed: "version malformed",
  stored_verdict_fail: "stored verdict is fail",
  review_not_started: "review not started",
  review_running: "review running",
  review_did_not_report: "review did not report",
  review_limit_reached: "review limit reached",
  review_could_not_run: "review could not run",
  text_withheld: "some text withheld from the reviewer",
  question_unknown: null,
  license_lineage_unconfirmed: "license lineage needs evidence or is unresolved",
  name_upstream_unconfirmed: "name versus upstream unconfirmed",
  resubmission_note_unaddressed: "resubmission note unaddressed",
  previous_denial_unresolved: "denial behind the note not found",
  bids_unconcluded_at_review: "BIDS validation not concluded",
  version_missing: "no Version set",
  doi_state_unexpected: "unexpected DOI state",
};

/** The decision card's next action as a few words. */
const SUGGESTED_WORDS: Record<string, string> = {
  approve: "approve",
  acknowledge_screen: "acknowledge the screen",
  rerun_screen: "rerun the screen",
  wait: "wait",
  start_review: "start the review",
  review_again: "review again",
  record_license_permission: "record a license permission",
  ask_depositor: "ask the depositor",
  administrator_reads: "read it yourself",
  deny: "deny",
};

/** The review's outcome as a card says it. */
const OUTCOME_WORDS: Record<string, string> = {
  pass: "PASS",
  fail: "FAIL",
  action_required: "ACTION REQUIRED",
};

const words = (closed: string): string => plain(closed).replaceAll("_", " ");

export const outcomeWord = (outcome: string | null | undefined): string =>
  outcome === null || outcome === undefined
    ? "not assessed"
    : (OUTCOME_WORDS[outcome] ?? words(outcome).toUpperCase());

export const suggestedWord = (action: string): string => SUGGESTED_WORDS[action] ?? words(action);

// ---------------------------------------------------------------------------------------------
// Missing or wrong
// ---------------------------------------------------------------------------------------------

/** The most a note says on a card or in a prefilled reason; `d` shows the whole note. */
export const NOTE_MAX = 160;

/**
 * A model-written note as plain text: whitespace (line and paragraph separators included) is
 * collapsed first, so words that sat on two lines are not run together, then control, format and
 * bidirectional characters are removed, and the result is cut to `max` with an ellipsis. Empty
 * when there is nothing to say.
 */
export function noteText(note: unknown, max: number = NOTE_MAX, unicode = true): string {
  if (typeof note !== "string") return "";
  const text = plain(note.replace(/\s+/gu, " ")).trim();
  if (text.length <= max) return text;
  const mark = unicode ? "\u2026" : "...";
  return `${text.slice(0, Math.max(0, max - mark.length)).trimEnd()}${mark}`;
}

const RANK: Record<"fail" | "unknown" | "noted", number> = { fail: 0, unknown: 1, noted: 2 };

/** One line of "Missing or wrong". */
export interface MissingItem {
  /**
   * `fail`: its question failed (a cross). `unknown`: it could not be confirmed (a question mark).
   * `noted`: the question passed and the review still raised it (a middle dot).
   */
  mark: "fail" | "unknown" | "noted";
  /** The finding's code, or null for a line that stands for a question with no finding. */
  code: string | null;
  subject: string;
  words: string;
  /** The model's notes for this item, deduplicated, joined and cut; empty when there is none. */
  detail: string;
}

type Findings = NonNullable<PublicationReviewDetail["review"]>["findings"];

const isDocument = (d: unknown): d is ReviewDocument =>
  typeof d === "string" && d in DOCUMENT_SHORT;

/** A finding's subject and words, from the table or, for a code the table lacks, its closed word. */
function wordsOfFinding(code: string, document: string | null): { subject: string; words: string } {
  const entry = FINDING_WORDS[code];
  const doc = isDocument(document) ? DOCUMENT_SHORT[document] : null;
  if (entry === undefined) return { subject: doc ?? "Finding", words: words(code) };
  return { subject: entry.subject ?? doc ?? entry.fallback, words: entry.words };
}

/**
 * What the review found missing or wrong: a blocker or a concern per line, the same code and
 * document once (a cross if any of its questions failed), notes left out of the line and joined
 * under it, a cross before a question mark and otherwise the review's order. A question that
 * failed or is unknown with no finding to say why is one line of its own, so no failed question
 * reads as nothing wrong. Empty for a review that passed, and for a detail with no review.
 */
export function missingItems(detail: PublicationReviewDetail, unicode = true): MissingItem[] {
  const review = detail.review;
  if (review === null || review === undefined) return [];
  const answers = (review.questions ?? {}) as Record<string, string>;
  const byKey = new Map<string, MissingItem & { notes: string[] }>();

  for (const f of review.findings) {
    if (f.severity !== "blocker" && f.severity !== "concern") continue;
    // A recommendation is never missing or wrong (ADR 0139, amendment of 2026-11-28), whatever
    // severity a Worker from before it sent; the card says it on its own "Recommended" line.
    if (isRecommendation(f)) continue;
    const key = `${f.code}|${f.document ?? ""}`;
    const answer = answers[f.question];
    const mark = answer === "fail" ? "fail" : answer === "pass" ? "noted" : "unknown";
    const note = noteText(f.note, Number.POSITIVE_INFINITY);
    const have = byKey.get(key);
    if (have !== undefined) {
      if (RANK[mark] < RANK[have.mark]) have.mark = mark;
      if (note !== "" && !have.notes.includes(note)) have.notes.push(note);
      continue;
    }
    byKey.set(key, {
      mark,
      code: f.code,
      ...wordsOfFinding(f.code, f.document),
      detail: "",
      notes: note === "" ? [] : [note],
    });
  }

  // A question that is not a pass and has no finding of its own to say why.
  const named = new Set(
    review.findings
      .filter(
        (f: Findings[number]) =>
          (f.severity === "blocker" || f.severity === "concern") && !isRecommendation(f),
      )
      .map((f: Findings[number]) => f.question),
  );
  for (const q of QUESTIONS) {
    const answer = answers[q];
    if (answer !== "fail" && answer !== "unknown") continue;
    if (named.has(q)) continue;
    const why = review.fact_notes
      .filter((n) => n.question === q)
      .map((n) => words(n.fact))
      .join(", ");
    byKey.set(`question|${q}`, {
      mark: answer,
      code: null,
      subject: QUESTION_SHORT[q] ?? words(q),
      words: why === "" ? (answer === "fail" ? "failed" : "not confirmed") : why,
      detail: "",
      notes: [],
    });
  }

  const items = [...byKey.values()].map(({ notes, ...item }) => ({
    ...item,
    detail: noteText(notes.join(" "), NOTE_MAX, unicode),
  }));
  // A cross, a question mark, then a noted one; the sort is stable, so the review's order holds within each.
  return items.sort((a, b) => RANK[a.mark] - RANK[b.mark]);
}

// ---------------------------------------------------------------------------------------------
// Holds approval
// ---------------------------------------------------------------------------------------------

/**
 * What holds the approval apart from the questions, a few words each, each once, in the reasons'
 * own order. The reasons that are the questions themselves (`question_failed`,
 * `question_unknown`) are not here: they are the list above. A text-steering reason is not said
 * twice when a finding already says it.
 */
export function holds(detail: PublicationReviewDetail, items: readonly MissingItem[]): string[] {
  return holdsOfCodes(
    detail.reasons.map((r) => String(r.code)),
    items,
  );
}

/** {@link holds} for reason codes alone, as a list row carries them when the review could not be read. */
export function holdsOfCodes(codes: readonly string[], items: readonly MissingItem[]): string[] {
  const out: string[] = [];
  const steeringListed = items.some((i) => i.words === FINDING_WORDS.steering_attempt.words);
  for (const code of codes) {
    if (code === "steering_attempt" && steeringListed) continue;
    const known = (REASON_CODES as readonly string[]).includes(code);
    const text = known ? GATE_WORDS[code as ReasonCode] : words(code);
    if (text !== null && !out.includes(text)) out.push(text);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The denial reason
// ---------------------------------------------------------------------------------------------

const endsSentence = (s: string): boolean => /[.!?\u2026]$|\.\.\.$/u.test(s);
const sentence = (s: string): string => (endsSentence(s) ? s : `${s}.`);

/**
 * The words of one item in a denial reason, or null when it has none for a depositor. The mail goes
 * to the depositor, so nothing for an administrator is in it: `other` is said by its note alone
 * (its table words point to `d`) and dropped without one; a finding that the text tried to instruct
 * the reviewer, a line that stands for a question the review gave no finding for, and a finding on
 * a question that passed are not said at all.
 */
function draftSentence(item: MissingItem, withNote: boolean): string | null {
  if (item.mark === "noted" || item.code === null || item.code === "steering_attempt") return null;
  if (item.code === "other") {
    return item.detail === "" ? null : `${item.subject}: ${sentence(item.detail)}`;
  }
  const head = `${item.subject}: ${item.words}.`;
  return withNote && item.detail !== "" ? `${head} ${sentence(item.detail)}` : head;
}

/**
 * The reason `n` offers to send, from the "Missing or wrong" list: plain sentences the depositor
 * can act on, one line (a denial reason is one line), each item as "Subject: words." followed by
 * the review's note for it. The administrator edits it before it is sent. Empty when nothing is
 * left to say. Kept within `max` characters: the notes are dropped first, then whole items.
 */
export function denialDraft(items: readonly MissingItem[], max: number): string {
  const lead = "Please address the following before this dataset can be published.";
  const compose = (withNotes: boolean, list: readonly MissingItem[]): string | null => {
    const parts = list
      .map((i) => draftSentence(i, withNotes))
      .filter((p): p is string => p !== null);
    return parts.length === 0 ? null : [lead, ...parts].join(" ");
  };
  const full = compose(true, items);
  if (full === null) return "";
  if (full.length <= max) return full;
  const bare = compose(false, items);
  if (bare !== null && bare.length <= max) return bare;
  let list = [...items];
  while (list.length > 1 && (compose(false, list) ?? "").length > max) list = list.slice(0, -1);
  return (compose(false, list) ?? "").slice(0, max);
}
