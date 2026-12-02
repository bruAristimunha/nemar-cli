/**
 * The rules of `nemar admin dataset publish next` (ADR 0102, section 8), apart from the terminal, so they
 * are tested without one.
 *
 * `next` walks the publication requests that need an administrator, oldest first, one card each,
 * and waits for a single answer:
 *
 *   y   approve from this terminal (the loop `approve` runs)
 *   n   deny, with a reason you type, which the depositor is mailed
 *   c   mail the depositor a message you type, and leave the request open
 *   d   show the whole review      s   leave it for now      q   stop
 *
 * What `y` may do is what `approve` would do for the same review (`decideApproval`), with two
 * differences that are the point of a walk. The screen's acknowledgment is asked for on the spot
 * and not given as a flag, because there is no flag to give; and a review that is not a pass is
 * refused unless the walk was started with `--force`, and then every approval over reasons asks
 * one more question that names them. A hard reason, a blocked request and a run that has not been
 * told to resume are never offered. The override is built from the review the card SHOWED (its id
 * and exactly the override-class reasons shown), never from a second read, so an approval attaches
 * to what the administrator saw or to nothing (`decideApproval`'s rule, kept here).
 *
 * Nothing here decides a review. The words on a card are the Worker's (`describePublicationReview`
 * through the detail), every string that came from the network passes `plain()`, and the walk's
 * queue is `needsAdministrator`, which reads what the Worker already decided.
 */

import chalk from "chalk";
import type {
  PublicationReviewDetail,
  PublicationReviewOverride,
} from "../../shared/contract/publication-review-admin.js";
import {
  type PublicationReviewEvidence,
  RECOMMENDATION_TEXT,
  type ReasonCode,
  effectiveVersionOf,
  recommendationsOf,
} from "../../shared/publication-review.js";
import type { PublishRequestsResponse } from "./api/publish.js";
import { confirmingRunLines } from "./decision-card-display.js";
import { type ReviewRead, decideApproval, reasonViewLine } from "./publication-review-approve.js";
import {
  type MissingItem,
  holds,
  holdsOfCodes,
  missingItems,
  outcomeWord,
  suggestedWord,
} from "./publication-review-card.js";
import { toneColor } from "./publication-review-display.js";
import { byOldestFirst, needsAdministrator } from "./publication-review-queue.js";
import { ageOf, plain } from "./terminal-text.js";

/** One row of `GET /admin/publish/requests`. */
export type PublishRow = PublishRequestsResponse["requests"][number];

// ---------------------------------------------------------------------------------------------
// The answers
// ---------------------------------------------------------------------------------------------

export type NextChoice = "approve" | "deny" | "comment" | "details" | "skip" | "quit";

/** What was typed, as a choice; null for anything else, including an empty line. */
export function parseChoice(raw: string): NextChoice | null {
  switch (raw.trim().toLowerCase()) {
    case "y":
    case "yes":
      return "approve";
    case "n":
    case "no":
      return "deny";
    case "c":
    case "comment":
      return "comment";
    case "d":
    case "details":
      return "details";
    case "s":
    case "skip":
      return "skip";
    case "q":
    case "quit":
      return "quit";
    default:
      return null;
  }
}

/**
 * Whether `y` is offered for a card and what it will ask. `override` is what to send with the
 * approval, built from the review the card showed; `overrideReasons` is its reason codes (empty
 * when nothing is overridden, as for a pass or an override already on record). `notes` are what
 * `decideApproval` would say beside the question.
 */
export type YAnswer =
  | {
      offered: true;
      /** The screen needs an acknowledgment nobody has recorded: `y` asks for its reason. */
      askAcknowledgment: boolean;
      overrideReasons: ReasonCode[];
      override: PublicationReviewOverride | null;
      notes: string[];
    }
  | {
      offered: false;
      why: string;
      /** The review is not a pass and nothing else stands in the way: `--force` would offer `y`. */
      needsForce?: true;
    };

/**
 * A stand-in for the acknowledgment `y` will ask for. `decideApproval` treats an acknowledgment
 * that was given as the screen's reason cleared, and only whether one was given, so the word is
 * never sent anywhere: the real one is typed after the card and checked there.
 */
const ASKED_LATER = "(asked after the card)";

/**
 * Whether `y` is offered for this review, and what it will ask. Built on `decideApproval`, with
 * the acknowledgment treated as given because `y` asks for it: a refusal for a hard reason, a
 * blocked request or a run that was not told to resume is not offered, and a review that is not a
 * pass is offered only with `--force`, which then asks about each approval over reasons.
 *
 * `resume` is the walk's own: a stopped run continues (`resumeOf`). `caller` is the administrator
 * walking the queue; a recorded acknowledgment clears the screen's reason only when it is theirs.
 */
export function yAnswer(
  datasetId: string,
  read: ReviewRead,
  force: boolean,
  resume: boolean,
  caller: number | null = null,
): YAnswer {
  // Asked first without an acknowledgment: that is the rule's own way of saying the screen's
  // reason stands and nobody has cleared it, so there is one place that knows.
  const bare = decideApproval(datasetId, read, { force, acknowledge: undefined, resume, caller });
  const needsAck = bare.kind === "refuse" && bare.why === "needs_ack";
  const decision = needsAck
    ? decideApproval(datasetId, read, { force, acknowledge: ASKED_LATER, resume, caller })
    : bare;

  if (decision.kind === "proceed") {
    return {
      offered: true,
      askAcknowledgment: needsAck,
      overrideReasons: decision.override?.reasons ?? [],
      override: decision.override,
      // The note that an override is being given is the question's to say, not the card's.
      notes: decision.override === null ? decision.notes : [],
    };
  }
  if (decision.why === "needs_force") {
    const approve = `nemar admin dataset publish approve ${datasetId}${resume ? " --resume" : ""} --force`;
    return {
      offered: false,
      why: `this review is not a pass. Run 'nemar admin dataset publish next --force' to be asked about it, or approve it with '${approve}'.`,
      needsForce: true,
    };
  }
  return { offered: false, why: decision.lines.map(plain).join(" ") };
}

/** A stopped run continues: a request with steps done, or one that is already `approving`. */
export function resumeOf(row: Pick<PublishRow, "status" | "steps_completed">): boolean {
  return row.steps_completed.length > 0 || row.status === "approving";
}

// ---------------------------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------------------------

/**
 * The `next` walk: the requests that need an administrator (`needsAdministrator`), oldest
 * `requested_at` first, minus those already handled in this run. A copy; `rows` is not changed.
 */
export function nextQueue(rows: readonly PublishRow[], handled: ReadonlySet<string>): PublishRow[] {
  return byOldestFirst(rows.filter(needsAdministrator)).filter((r) => !handled.has(r.dataset_id));
}

// ---------------------------------------------------------------------------------------------
// The size line
// ---------------------------------------------------------------------------------------------

/** A dataset this big gets a size line: locking its objects is a long run, and a person should know. */
export const SIZE_LINE_THRESHOLD = 5_000;

/**
 * Objects the Worker locks in one call (the batch size of `applyObjectLockBatch` in the backend's
 * S3 service). A copy, because the CLI does not import the backend; the duration is said in calls
 * only, because no per-call time has been measured here.
 */
export const OBJECTS_PER_LOCK_CALL = 100;

/**
 * "about N files; locking them takes about M calls to the API", or null below the threshold or
 * when the count is not known. `datasets.total_files` is the count: the number of objects to lock
 * is known only once the first lock call has listed them, so this says "about".
 */
export function sizeLine(totalFiles: number | null): string | null {
  // The count crossed the network: an older Worker sends none, and a number is all that is believed.
  if (typeof totalFiles !== "number" || !Number.isFinite(totalFiles)) return null;
  if (totalFiles < SIZE_LINE_THRESHOLD) return null;
  const calls = Math.ceil(totalFiles / OBJECTS_PER_LOCK_CALL);
  return `about ${totalFiles.toLocaleString("en-US")} files; locking them takes about ${calls.toLocaleString("en-US")} calls to the API`;
}

// ---------------------------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------------------------

/**
 * How long ago a request was made. The database writes `YYYY-MM-DD HH:MM:SS` in UTC with no zone,
 * which `Date.parse` would read in the local one; the zone is added before it is read.
 */
export function requestedAge(requestedAt: string, now: number = Date.now()): string {
  const stamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(requestedAt)
    ? `${requestedAt.replace(" ", "T")}Z`
    : requestedAt;
  return ageOf(stamp, now);
}

/** Reasons a card lists before saying how many more `d` shows. */
const CARD_REASONS = 6;

/** `Version:` for the card: the one an approval would publish, or why none is known. */
function versionWord(read: ReviewRead): string {
  if (read.kind !== "detail") return "not read (the review could not be read)";
  const evidence: PublicationReviewEvidence | null = read.detail.review?.evidence ?? null;
  if (evidence === null) return "not read (no report)";
  const version = effectiveVersionOf(evidence);
  return version === null ? "malformed (X.Y.Z expected)" : plain(version);
}

export interface CardInput {
  /** This card's place in the run, and how many the walk has shown and has waiting. */
  position: number;
  total: number;
  row: PublishRow;
  read: ReviewRead;
  answer: YAnswer;
  /** The walk was started with `--force`. */
  force: boolean;
  /** The clock for "requested 2d ago", so a test can fix it. */
  now?: number;
  /** The cross and the middle dot (true) or their ASCII stand-ins; default {@link glyphsAllowed}. */
  unicode?: boolean;
}

/**
 * The whole of the card as it was before the short one (`cardLines`): every reason in the Worker's
 * words with its cure and command, the screen, the version, the size and what `y` will ask. `d`
 * prints it, so nothing the card used to say is lost. The detail it was built from is the one the
 * card and an override are built from: a card never reads twice.
 */
export function fullCardLines(input: CardInput): string[] {
  const { row, read, answer } = input;
  const detail: PublicationReviewDetail | null = read.kind === "detail" ? read.detail : null;
  const anonymous = detail === null ? row.anonymous === 1 : detail.anonymous;
  const kind = anonymous ? chalk.yellow("ANONYMOUS RELEASE") : "named publication";
  const out: string[] = [
    `${chalk.bold(`[${input.position} of ${input.total}] ${plain(row.dataset_id)}`)}  ${plain(row.requested_by_username)}  ${kind}  requested ${requestedAge(row.requested_at, input.now)} ago`,
    `  Version:  ${versionWord(read)}`,
  ];

  const screen = detail?.identifier_screen ?? row.identifier_screen;
  out.push(
    `  Screen:   ${screen ? toneColor(screen.tone)(plain(screen.headline)) : "not reported"}`,
  );

  const review = detail?.description ?? row.publication_review;
  out.push(
    `  Review:   ${review ? toneColor(review.tone)(plain(review.headline)) : "not reported"}`,
  );
  const indent = " ".repeat(12);
  if (detail !== null) {
    for (const r of detail.reasons.slice(0, CARD_REASONS)) {
      out.push(`${indent}${plain(reasonViewLine(r))}`);
    }
    if (detail.reasons.length > CARD_REASONS) {
      out.push(`${indent}+${detail.reasons.length - CARD_REASONS} more (d shows them)`);
    }
  } else if (Array.isArray(row.publication_review?.reasons)) {
    const codes = row.publication_review.reasons.map(plain).join(", ");
    if (codes !== "") out.push(`${indent}${chalk.dim(codes)}`);
  }

  out.push(...recommendedLines(detail));

  const size = detail === null ? null : sizeLine(detail.total_files);
  if (size !== null) out.push(`  Size:     ${size}`);

  if (answer.offered) {
    for (const note of answer.notes) out.push(chalk.yellow(`  ${plain(note)}`));
    if (answer.askAcknowledgment) {
      out.push(
        chalk.yellow("  y will ask for your reason for approving over the identifier screen."),
      );
    }
    if (input.force && answer.overrideReasons.length > 0) {
      out.push(chalk.red("  --force: y will ask you to confirm each reason"));
    }
  } else {
    out.push(chalk.yellow(`  y is not offered: ${answer.why}`));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The short card
// ---------------------------------------------------------------------------------------------

/**
 * Whether the card may use the cross and the middle dot: a terminal that shows color. A pipe, a
 * `NO_COLOR` run and `--no-color` get plain ASCII (`x`, `?`, `;`), so a log or a script's capture
 * is readable anywhere.
 */
export function glyphsAllowed(): boolean {
  return process.stdout.isTTY === true && !process.env.NO_COLOR && chalk.level > 0;
}

/** `v1.0.2`, or why no version is known; null when the review could not be read at all. */
function versionTag(read: ReviewRead): string | null {
  if (read.kind !== "detail") return null;
  const evidence = read.detail.review?.evidence ?? null;
  if (evidence === null) return null;
  const version = effectiveVersionOf(evidence);
  return version === null ? "version malformed" : `v${plain(version)}`;
}

/**
 * What the rule for `y` says beside the card when it has something to say: a recorded override or
 * an unreadable review (the rule's own notes), and what `y` will ask before it approves.
 */
function answerNotes(answer: YAnswer, force: boolean): string[] {
  if (!answer.offered) return [];
  const out = answer.notes.map((n) => chalk.yellow(`  ${plain(n)}`));
  if (answer.askAcknowledgment) {
    out.push(chalk.yellow("  y asks for your reason over the identifier screen"));
  }
  if (force && answer.overrideReasons.length > 0) {
    out.push(chalk.red("  --force: y asks you to confirm each reason"));
  }
  return out;
}

/** What a list row's question code says when the review itself could not be read. */
const QUESTION_CODE_WORDS: Record<string, string> = {
  question_failed: "a question of the review failed",
  question_unknown: "a question of the review could not be answered",
};

const MARK_WIDTH = 10;

/**
 * The review's recommendations, one "Recommended" line each (ADR 0139, amendment of 2026-11-28):
 * apart from what is missing or wrong, so none reads as grounds for a denial.
 */
function recommendedLines(detail: PublicationReviewDetail | null): string[] {
  const findings = detail?.review?.findings;
  if (!Array.isArray(findings)) return [];
  return recommendationsOf(findings).map(
    (code) => `  Recommended: ${chalk.cyan(RECOMMENDATION_TEXT[code])}`,
  );
}

/** The lines of "Missing or wrong": one per item, the model's note under it when there is one. */
function missingLines(items: readonly MissingItem[], unicode: boolean): string[] {
  if (items.length === 0) return ["  Missing or wrong: nothing"];
  const width = Math.max(MARK_WIDTH, ...items.map((i) => i.subject.length));
  const out = ["  Missing or wrong:"];
  for (const i of items) {
    const mark =
      i.mark === "fail"
        ? chalk.red(unicode ? "\u2717" : "x")
        : i.mark === "noted"
          ? chalk.dim(unicode ? "\u00b7" : "-")
          : chalk.yellow("?");
    out.push(`    ${mark} ${i.subject.padEnd(width)}  ${i.words}`);
    if (i.detail !== "") out.push(chalk.dim(`        ${i.detail}`));
  }
  return out;
}

/**
 * One card, short (owner request of 2026-11-28): who and what, the review's outcome and the
 * suggested next action, what is missing or wrong (one line each, with the model's note under it),
 * and what holds the approval apart from that. Built from closed fields; `d` has the rest
 * ({@link fullCardLines}). The keys to press are the prompt's ({@link answerPrompt}).
 */
export function cardLines(input: CardInput): string[] {
  const { row, read, answer } = input;
  const unicode = input.unicode ?? glyphsAllowed();
  const detail: PublicationReviewDetail | null = read.kind === "detail" ? read.detail : null;
  const anonymous = detail === null ? row.anonymous === 1 : detail.anonymous;
  const version = versionTag(read);
  const who = [
    chalk.bold(`[${input.position} of ${input.total}] ${plain(row.dataset_id)}`),
    plain(row.requested_by_username),
    ...(version === null ? [] : [version]),
    ...(anonymous ? [chalk.yellow("ANONYMOUS RELEASE")] : []),
    `requested ${requestedAge(row.requested_at, input.now)} ago`,
  ];
  const out: string[] = [who.join("  ")];

  if (detail === null) {
    const summary = row.publication_review;
    const headline = summary ? toneColor(summary.tone)(plain(summary.headline)) : "not reported";
    const why = read.kind === "unreadable" ? ` (could not be read: ${plain(read.why)})` : "";
    out.push(`  Review: ${headline}${chalk.dim(why)}`);
    const codes = Array.isArray(summary?.reasons) ? summary.reasons.map(String) : [];
    const asked = codes.filter((c) => c in QUESTION_CODE_WORDS).map((c) => QUESTION_CODE_WORDS[c]);
    if (asked.length > 0) out.push(`  Missing or wrong: ${asked.join("; ")}`);
    const gates = holdsOfCodes(codes, []);
    if (gates.length > 0) out.push(`  Holds approval:  ${gates.join(unicode ? " \u00b7 " : "; ")}`);
    out.push(...answerNotes(answer, input.force));
    return out;
  }

  const outcome = outcomeWord(detail.enabled ? detail.outcome : null);
  const shown = detail.enabled ? outcome : "off (advice only)";
  const next = detail.decision_card?.next_action?.action;
  const suggested = typeof next === "string" ? `Suggested: ${suggestedWord(next)}` : "";
  out.push(
    `  Review: ${toneColor(detail.description.tone)(shown.padEnd(14))}${suggested === "" ? "" : `  ${suggested}`}`.trimEnd(),
  );

  const items = missingItems(detail, unicode);
  out.push(...missingLines(items, unicode));
  out.push(...recommendedLines(detail));
  const gates = holds(detail, items);
  if (gates.length > 0) out.push(`  Holds approval:  ${gates.join(unicode ? " \u00b7 " : "; ")}`);

  // Two failing runs that did not confirm each other: a person decides, so what each found is shown.
  const auto = detail.decision_card?.auto_deny;
  if (auto?.state === "disagreed") {
    const runs = confirmingRunLines(auto, unicode);
    if (runs.length > 0)
      out.push("  Automatic denial: the two runs disagreed", ...runs.map((l) => `    ${l}`));
  }

  const size = sizeLine(detail.total_files);
  if (size !== null) out.push(`  Size: ${size}`);
  out.push(...answerNotes(answer, input.force));
  return out;
}

/** The prompt under a card: the keys, and why `y` is missing when it is. */
export function answerPrompt(answer: YAnswer): string {
  const keys = ["n deny", "d details", "c comment", "s skip", "q quit"];
  if (answer.offered) keys.unshift("y approve");
  const tail = answer.offered
    ? ""
    : answer.needsForce
      ? "   (y needs --force)"
      : "   (y not offered)";
  return `\n  ${keys.join(", ")}${tail} > `;
}

// ---------------------------------------------------------------------------------------------
// The tally and the exit code
// ---------------------------------------------------------------------------------------------

/** What one walk did, request by request. */
export interface NextTally {
  approved: number;
  denied: number;
  commented: number;
  skipped: number;
  /** A write that was refused or could not be made: an approval, a denial or a comment. */
  failed: number;
}

export const emptyTally = (): NextTally => ({
  approved: 0,
  denied: 0,
  commented: 0,
  skipped: 0,
  failed: 0,
});

/** `Done: 1 approved, 1 skipped.`, or that nothing was changed. */
export function tallyLine(t: NextTally): string {
  const parts = [
    t.approved && `${t.approved} approved`,
    t.denied && `${t.denied} denied`,
    t.commented && `${t.commented} commented`,
    t.skipped && `${t.skipped} skipped`,
    t.failed && `${t.failed} failed`,
  ].filter(Boolean);
  return parts.length === 0 ? "Nothing was changed." : `Done: ${parts.join(", ")}.`;
}

/** Requests the walk leaves for the administrator: the ones skipped and the ones that failed. */
export function stillNeedYou(t: NextTally): number {
  return t.skipped + t.failed;
}

/**
 * The walk's exit code: 130 when it was interrupted (the shell's code for Ctrl+C), else 1 when
 * anything failed, else 0. A request that was skipped or left open is not a failure; a script that
 * asked for an approval and was refused has to be able to tell.
 */
export function exitCodeOf(t: NextTally, interrupted: boolean): 0 | 1 | 130 {
  if (interrupted) return 130;
  return t.failed > 0 ? 1 : 0;
}
