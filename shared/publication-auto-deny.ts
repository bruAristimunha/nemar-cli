/**
 * The automatic denial of a publication request (ADR 0139, decisions 1 to 4 and 8): the rule that
 * says when a review's `fail` may deny a request, the owner's switch and cap as the Worker reads
 * them, and every sentence the denial, the administrators' mail and the digest say.
 *
 * Pure and dependency-light, so the Worker, the tests and any later surface read one definition.
 * No call site words any of this itself (ADR 0045's rule for copy).
 *
 * **What can deny.** Only a first run's `fail` whose reasons include `steering_attempt`, or
 * `question_failed` with a blocker finding of one of {@link AUTO_DENY_FINDING_CODES} against a
 * failed question; confirmed by a second, independent run on {@link CONFIRMING_MODEL} over the same input
 * digest; for a named (not anonymous) request still waiting for its decision, whose review is the
 * one in force; on a dataset with fewer than {@link MAX_EARLIER_AUTO_DENIALS} earlier automatic
 * denials. Nothing about the identifier screen, the license lineage or the infrastructure is ever
 * an eligible reason: those are not in the lists below, and a test pins that. Nor is a fail of
 * `authors_and_license` while the LICENSE file names another license than the `License` field
 * ({@link licenseFileDiffers}; ADR 0142, and ADR 0139 as amended on 2026-11-27).
 *
 * **The name rule** (the owner's of 2026-11-27, ADR 0139 as amended that day). The platform's
 * `name_differs_from_upstream` is eligible only in a run whose model also failed `name_adequate`:
 * the fact is the same in both runs, so on its own their agreement would check nothing, and
 * decision 1 asks a second run to agree. A `name_not_descriptive` finding is eligible except when
 * the Name follows the upstream's title (`name_upstream` is `matches`), or the title of any declared
 * source, a publication included ({@link EligibilityInput.nameFollowsASource}): the name then came
 * from a source, not from the depositor, and a person decides.
 *
 * **The mail names what is true of the dataset** (the lead's rulings of 2026-11-27, ADR 0139 as
 * amended that day, from the shadow run on production 0.10.58, and its review). Every finding is
 * eligible only against a question the model itself failed. `license_missing` is eligible only when
 * the platform found no `License` field; a missing LICENSE file beside a License field is not "no
 * license". README codes are said only of the README and only where the evidence supports them
 * ({@link eligibleCodeOfFinding}). `steering_attempt` is eligible only from a blocker finding.
 *
 * **Documents that disagree** (the owner's ruling of 2026-11-28, ADR 0139 as amended that day).
 * `changes_inconsistent` and `readme_mismatch` deny under the same rules as every other code, and
 * each only about the document its sentence names: `changes_inconsistent` about CHANGES,
 * `readme_mismatch` about the README and only when the structure was read in full
 * ({@link structureReadInFull}). The mail asks the depositor to update the document and request
 * again.
 */

import {
  LINEAGE_COPY,
  LINEAGE_DOCS_URL,
  LINEAGE_OUTCOMES,
  type LineageOutcome,
} from "./license-lineage.js";
import { isOneOf } from "./pr-review.js";
import {
  type Answer,
  MAX_SUMMARY_VALUES,
  type PublicationFindingCode,
  type PublicationReviewReport,
  QUESTIONS,
  QUESTION_LABEL,
  type Question,
  type RecordedEffort,
  type ReviewerModel,
  answersOf,
  reportReasons,
  verdictOf,
} from "./publication-review.js";

// ---------------------------------------------------------------------------------------------
// The owner's switch and cap
// ---------------------------------------------------------------------------------------------

/** `PUBLICATION_AUTO_DENY_MODE`: the three words the owner may set. */
export const AUTO_DENY_MODES = ["off", "shadow", "on"] as const;
export type AutoDenyMode = (typeof AUTO_DENY_MODES)[number];

/**
 * The mode the Worker runs in. Exactly one of the three words; anything else, unset, empty, a word
 * with spaces or in another case included, is `off`. Only `on` ever denies.
 */
export function autoDenyModeOf(raw: unknown): AutoDenyMode {
  return isOneOf(AUTO_DENY_MODES, raw) ? raw : "off";
}

/**
 * The cap when `PUBLICATION_AUTO_DENY_DAILY_CAP` is unset or not a count. Despite the variable's
 * name, the cap counts the previous 24 hours, a rolling window, not a UTC day (ADR 0139, as
 * corrected on 2026-11-28).
 */
export const AUTO_DENY_DEFAULT_DAILY_CAP = 25;

/** The largest cap the Worker accepts; a larger value is read as the default. */
export const AUTO_DENY_MAX_DAILY_CAP = 1000;

/**
 * `PUBLICATION_AUTO_DENY_DAILY_CAP` as the Worker reads it: a whole number from 0 to
 * {@link AUTO_DENY_MAX_DAILY_CAP} written in digits, else the default. Zero means every agreed
 * denial is capped, so a person decides each one.
 */
export function autoDenyDailyCapOf(raw: unknown): number {
  if (typeof raw !== "string" || !/^\d{1,4}$/.test(raw)) return AUTO_DENY_DEFAULT_DAILY_CAP;
  const n = Number(raw);
  return n <= AUTO_DENY_MAX_DAILY_CAP ? n : AUTO_DENY_DEFAULT_DAILY_CAP;
}

// ---------------------------------------------------------------------------------------------
// The confirming run
// ---------------------------------------------------------------------------------------------

/**
 * The model of the confirming run (ADR 0139, decision 1): since 2026-11-29 (owner) the review's own
 * model at the review's own effort, a second independent run over the same inputs.
 */
export const CONFIRMING_MODEL = "claude-opus-5-5" as const satisfies ReviewerModel;

/** The effort of the confirming run. */
export const CONFIRMING_EFFORT = "medium" as const satisfies RecordedEffort;

/** The models a new confirming row's report may name: the confirming model alone. */
export const CONFIRMING_MODELS = [CONFIRMING_MODEL] as const;

/**
 * The models a STORED confirming report may name when it is read back: the confirming model, and
 * Sonnet 5.5, the confirming model until 2026-11-29, so an earlier confirmation still reads.
 */
export const STORED_CONFIRMING_MODELS = [CONFIRMING_MODEL, "claude-sonnet-5-5"] as const;

// ---------------------------------------------------------------------------------------------
// Eligibility
// ---------------------------------------------------------------------------------------------

/**
 * The finding codes that may deny, each about the metadata a depositor wrote. A blocker of one of
 * these against a failed question makes `question_failed` eligible. Never a code about a source's
 * license (`source_license_conflict`), the provenance, the evidence or anything else.
 */
export const AUTO_DENY_FINDING_CODES = [
  "readme_missing_or_stub",
  "description_incomplete",
  "ethics_statement_missing",
  "authors_placeholder",
  "license_missing",
  "license_inconsistent",
  "name_not_descriptive",
  "changes_inconsistent",
  "readme_mismatch",
] as const satisfies readonly PublicationFindingCode[];
export type AutoDenyFindingCode = (typeof AUTO_DENY_FINDING_CODES)[number];

/**
 * Every code an automatic denial can name: the finding codes above, a steering attempt, and the
 * platform's name fact (eligible only beside the model's own fail of `name_adequate`).
 */
export const AUTO_DENY_CODES = [
  ...AUTO_DENY_FINDING_CODES,
  "steering_attempt",
  "name_differs_from_upstream",
] as const;
export type AutoDenyCode = (typeof AUTO_DENY_CODES)[number];

/**
 * The reason codes (`REASON_CODES`) an automatic denial may rest on. `denied_reason` holds these,
 * so a later request's review is shown them as the previous denial's reasons
 * (`previousDenialReasonsOf`), and ADR 0139 decision 2's "closed reason codes" are exactly these.
 */
export const AUTO_DENY_REASON_CODES = [
  "question_failed",
  "steering_attempt",
  "name_differs_from_upstream",
] as const;
export type AutoDenyReasonCode = (typeof AUTO_DENY_REASON_CODES)[number];

/** The reason code an eligible code stands under: its own for the two that are reasons, else `question_failed`. */
export function reasonOfCode(code: AutoDenyCode): AutoDenyReasonCode {
  return code === "steering_attempt" || code === "name_differs_from_upstream"
    ? code
    : "question_failed";
}

/** How many earlier automatic denials of a dataset stop another one (a third goes to a person). */
export const MAX_EARLIER_AUTO_DENIALS = 2;

/** Why a review is not eligible, one closed word each. */
export const INELIGIBLE_WHY = [
  "not_reported",
  "unreadable",
  "not_fail",
  "no_eligible_reason",
  "not_current",
  "not_requested",
  "anonymous",
  "earlier_auto_denials",
] as const;
export type IneligibleWhy = (typeof INELIGIBLE_WHY)[number];

export interface EligibilityInput {
  /** The row's stored state; only `reported` can be eligible. */
  state: string;
  /**
   * The stored report re-parsed, or null when it no longer parses or is not about the row: a run
   * that did not complete and parse is never eligible.
   */
  report: PublicationReviewReport | null;
  /** The review is the one in force: the request's screened head and its anonymous flag. */
  current: boolean;
  /** The request's status now. */
  requestStatus: string;
  /** The request asks for an anonymous release (ADR 0065). */
  anonymous: boolean;
  /** The dataset's EARLIER requests with `auto_denied = 1`. */
  earlierAutoDenials: number;
  /**
   * The Name follows the title of a declared source, a publication included
   * (`nameFollowsAnySourceTitle`, from the snapshot of what the review was served); null when that
   * could not be read, which protects the Name as a match does.
   */
  nameFollowsASource: boolean | null;
}

export type Eligibility =
  | {
      eligible: true;
      /** The eligible codes, in {@link AUTO_DENY_CODES} order, each once. */
      codes: AutoDenyCode[];
      /** The reason codes they stand under, in {@link AUTO_DENY_REASON_CODES} order. */
      reasons: AutoDenyReasonCode[];
    }
  | { eligible: false; why: IneligibleWhy };

/**
 * The LICENSE file was identified as another license than the `License` field (a version-3
 * report's `license_file.state` is `matches_other`). Both runs would see that same platform fact
 * and likely return the same blocker, so their agreement would check nothing: while it holds, a
 * fail of `authors_and_license` is never eligible, whatever finding it carries
 * (`license_inconsistent` included). The other questions keep their eligibility.
 */
export function licenseFileDiffers(report: PublicationReviewReport): boolean {
  return report.evidence.license_file?.state === "matches_other";
}

/** The finding codes about the license itself, which the differing file decides whatever question carries them. */
const LICENSE_FINDING_CODES: readonly PublicationFindingCode[] = [
  "license_missing",
  "license_inconsistent",
];

/**
 * A finding about the license, under any question: one of {@link LICENSE_FINDING_CODES}, or any
 * finding about the LICENSE document. While {@link licenseFileDiffers}, none is eligible, or a
 * model could carry the same blocker to another question and deny through it.
 */
function isAboutTheLicense(f: PublicationReviewReport["findings"][number]): boolean {
  return f.document === "license" || LICENSE_FINDING_CODES.includes(f.code);
}

/** The Name follows its upstream's title, so a name the model calls not descriptive came from the upstream. */
export function nameFromUpstream(report: PublicationReviewReport): boolean {
  return report.evidence.name_upstream === "matches";
}

/**
 * The platform read the dataset's structure in full, so a README that disagrees with it disagrees
 * with the files (the lead's call of 2026-11-28, ADR 0139 as amended that day): there are data
 * sidecars and every one was read (`sidecars_read` equals `sidecars_total`, which is not 0), neither list of distinct values reached its
 * cap of {@link MAX_SUMMARY_VALUES} (a full list may have been cut), and the README was sent whole.
 * Otherwise the counts are a sample, and a person decides a `readme_mismatch`.
 */
export function structureReadInFull(report: PublicationReviewReport): boolean {
  const e = report.evidence;
  const s = e.summary;
  return (
    s.sidecars_total > 0 &&
    s.sidecars_read === s.sidecars_total &&
    s.sampling_rates_hz.length < MAX_SUMMARY_VALUES &&
    s.channel_counts.length < MAX_SUMMARY_VALUES &&
    e.documents.readme === "sent"
  );
}

/** What the eligibility reads besides the report: the platform's other facts about the request. */
export interface EligibilityContext {
  /** {@link EligibilityInput.nameFollowsASource}; absent or null protects the Name. */
  nameFollowsASource?: boolean | null;
}

/**
 * The eligible code a blocker finding stands for in `report`, or null when it stands for none.
 * README codes are said only of the README and only where the platform's evidence supports them:
 * a `readme_missing_or_stub` finding about the README (or about no document); a
 * `description_incomplete` finding about the README only when the evidence records no README
 * (`documents.readme` is `absent`), named as `readme_missing_or_stub`, since the platform has no
 * fact for a README that exists but says too little; about `dataset_description.json` it is itself;
 * about any other document, or none, it is not eligible. A `changes_inconsistent` finding is eligible
 * only about CHANGES, and a `readme_mismatch` finding only about the README and only while the
 * platform read the structure in full ({@link structureReadInFull}): the mail names that document
 * and what NEMAR counted, and would misdirect the depositor otherwise.
 */
export function eligibleCodeOfFinding(
  f: PublicationReviewReport["findings"][number],
  report: PublicationReviewReport,
): AutoDenyFindingCode | null {
  if (!isOneOf(AUTO_DENY_FINDING_CODES, f.code)) return null;
  if (f.code === "readme_missing_or_stub") {
    return f.document === "readme" || f.document === null ? f.code : null;
  }
  if (f.code === "changes_inconsistent") return f.document === "changes" ? f.code : null;
  if (f.code === "readme_mismatch") {
    return f.document === "readme" && structureReadInFull(report) ? f.code : null;
  }
  if (f.code !== "description_incomplete") return f.code;
  if (f.document === "dataset_description") return "description_incomplete";
  if (f.document === "readme" && report.evidence.documents.readme === "absent") {
    return "readme_missing_or_stub";
  }
  return null;
}

/**
 * The eligible codes a report gives by itself: `steering_attempt` when a blocker finding of that
 * code stands; `name_differs_from_upstream` when that reason stands and the model itself failed
 * `name_adequate`; and the code of every blocker finding ({@link eligibleCodeOfFinding}) against a
 * question THE MODEL ITSELF failed (`report.questions`, never an answer a platform fact lowered:
 * both runs see the same fact, so their agreement on it would check nothing), except, while
 * {@link licenseFileDiffers}, one against `authors_and_license` or one about the license under any
 * question ({@link isAboutTheLicense}); except `license_missing` unless the platform found no
 * `License` field; and except `name_not_descriptive` while {@link nameFromUpstream}, while the name
 * rule could not decide (`name_upstream` is `unknown`), or while the Name follows a declared
 * source's title or that is not known (`context.nameFollowsASource` not `false`). Empty when its
 * derived verdict is not `fail`.
 */
export function eligibleCodesOf(
  report: PublicationReviewReport,
  context: EligibilityContext = {},
): {
  codes: AutoDenyCode[];
  reasons: AutoDenyReasonCode[];
} {
  const reasons = reportReasons(report);
  if (verdictOf(reasons) !== "fail") return { codes: [], reasons: [] };
  const codes = new Set<AutoDenyCode>();
  const under = new Set<AutoDenyReasonCode>();
  // A steering attempt denies only when a model filed it as a blocker: a note about a reader's
  // instruction (nm000622's README telling readers how to count) sets the report's flag too.
  if (
    reasons.some((r) => r.code === "steering_attempt") &&
    report.findings.some((f) => f.code === "steering_attempt" && f.severity === "blocker")
  ) {
    codes.add("steering_attempt");
    under.add("steering_attempt");
  }
  // The questions the model itself failed, and that still fail after the facts.
  const failed = new Set(
    reasons
      .filter((r) => r.code === "question_failed")
      .map((r) => r.detail ?? "")
      .filter((q) => isOneOf(QUESTIONS, q) && report.questions[q] === "fail"),
  );
  if (
    reasons.some((r) => r.code === "name_differs_from_upstream") &&
    report.questions.name_adequate === "fail"
  ) {
    codes.add("name_differs_from_upstream");
    under.add("name_differs_from_upstream");
  }
  const differs = licenseFileDiffers(report);
  if (differs) failed.delete("authors_and_license" satisfies Question);
  const nameProtected =
    nameFromUpstream(report) ||
    report.evidence.name_upstream === "unknown" ||
    context.nameFollowsASource !== false;
  for (const f of report.findings) {
    if (f.severity !== "blocker" || !failed.has(f.question)) continue;
    if (differs && isAboutTheLicense(f)) continue;
    const code = eligibleCodeOfFinding(f, report);
    if (code === null) continue;
    // "The dataset has no license" is said only when the platform read no License field: a missing
    // LICENSE file beside a License field is not it (nm001019).
    if (code === "license_missing" && report.evidence.license_field) continue;
    if (code === "name_not_descriptive" && nameProtected) continue;
    codes.add(code);
    under.add("question_failed");
  }
  return {
    codes: AUTO_DENY_CODES.filter((c) => codes.has(c)),
    reasons: AUTO_DENY_REASON_CODES.filter((c) => under.has(c)),
  };
}

/** The one rule (ADR 0139, decision 1), checked in this order; the first that fails is the answer. */
export function autoDenyEligibility(input: EligibilityInput): Eligibility {
  if (input.state !== "reported") return { eligible: false, why: "not_reported" };
  if (input.report === null) return { eligible: false, why: "unreadable" };
  if (verdictOf(reportReasons(input.report)) !== "fail")
    return { eligible: false, why: "not_fail" };
  const { codes, reasons } = eligibleCodesOf(input.report, {
    nameFollowsASource: input.nameFollowsASource,
  });
  if (codes.length === 0) return { eligible: false, why: "no_eligible_reason" };
  if (!input.current) return { eligible: false, why: "not_current" };
  if (input.requestStatus !== "requested") return { eligible: false, why: "not_requested" };
  if (input.anonymous) return { eligible: false, why: "anonymous" };
  if (input.earlierAutoDenials >= MAX_EARLIER_AUTO_DENIALS) {
    return { eligible: false, why: "earlier_auto_denials" };
  }
  return { eligible: true, codes, reasons };
}

/** One review as the confirmation compares it. */
export interface ConfirmationSide {
  eligibility: Eligibility;
  inputDigest: string | null;
  promptVersion: string | null;
}

/**
 * Whether a confirming run confirms a first run: it is eligible by the same rule, it was made over
 * the same input digest and the same prompt version (each recorded on both and equal), and it names
 * at least one eligible code the first run named. The shared codes are what the denial names.
 */
export function confirmationOf(
  first: ConfirmationSide,
  confirm: ConfirmationSide,
): { agrees: true; codes: AutoDenyCode[]; reasons: AutoDenyReasonCode[] } | { agrees: false } {
  const a = first.eligibility;
  const b = confirm.eligibility;
  if (!a.eligible || !b.eligible) return { agrees: false };
  if (first.inputDigest === null || first.inputDigest !== confirm.inputDigest) {
    return { agrees: false };
  }
  if (first.promptVersion === null || first.promptVersion !== confirm.promptVersion) {
    return { agrees: false };
  }
  const shared = a.codes.filter((c) => b.codes.includes(c));
  if (shared.length === 0) return { agrees: false };
  const under = new Set(shared.map(reasonOfCode));
  const reasons = AUTO_DENY_REASON_CODES.filter((r) => under.has(r));
  return { agrees: true, codes: shared, reasons };
}

/** `denied_reason` of an automatic denial: the reason codes, comma-joined (`previousDenialReasonsOf` reads it). */
export function deniedReasonOf(reasons: readonly AutoDenyReasonCode[]): string {
  return reasons.join(",");
}

/**
 * `auto_deny_codes` of a first run (migration 0164): the eligible codes both runs agreed on, which
 * the depositor's mail names (or would name, in shadow mode), comma-joined in
 * {@link AUTO_DENY_CODES} order. Written with the state of an agreement, so an administrator reads
 * the exact reasons later even when the rule has changed since.
 */
export function autoDenyCodesColumn(codes: readonly AutoDenyCode[]): string | null {
  const list = AUTO_DENY_CODES.filter((c) => codes.includes(c));
  return list.length === 0 ? null : list.join(",");
}

/** The stored codes read back: null for NULL and for anything that is not a list of known codes. */
export function autoDenyCodesOf(raw: unknown): AutoDenyCode[] | null {
  if (typeof raw !== "string" || raw === "") return null;
  const words = raw.split(",");
  if (!words.every((w) => isOneOf(AUTO_DENY_CODES, w))) return null;
  const list = AUTO_DENY_CODES.filter((c) => words.includes(c));
  return list.length === words.length ? list : null;
}

/** A stored code as an administrator reads it: the code and the sentence the mail says. */
export function autoDenyCodeLine(code: AutoDenyCode): string {
  return `${code}: ${AUTO_DENY_CODE_COPY[code].statement}`;
}

// ---------------------------------------------------------------------------------------------
// The states
// ---------------------------------------------------------------------------------------------

/** What the automatic denial made of a first run (migration 0153, `auto_deny_state`). */
export const AUTO_DENY_STATES = [
  "none",
  "would_deny",
  "denied",
  "capped",
  "not_eligible",
  "disagreed",
  "confirm_failed",
  "no_service_account",
  "restored",
] as const;
export type AutoDenyState = (typeof AUTO_DENY_STATES)[number];

/** The states the administrators' daily digest lists, in its order. */
export const DIGEST_STATES = [
  "denied",
  "would_deny",
  "capped",
  "disagreed",
  "confirm_failed",
  "no_service_account",
] as const satisfies readonly AutoDenyState[];

/**
 * The states the cap counts over the previous 24 hours: a denial, one that would have been one, and
 * a denial an administrator restored since (its place under the cap was taken, and a restore does
 * not give it back, so restoring cannot buy a further denial inside the window).
 */
export const CAPPED_STATES = [
  "denied",
  "would_deny",
  "restored",
] as const satisfies readonly AutoDenyState[];

// ---------------------------------------------------------------------------------------------
// The resume of a capped request (ADR 0139, as amended by the owner on 2026-11-28)
// ---------------------------------------------------------------------------------------------

/**
 * The most capped requests one cron tick denies, whatever room the window has, so the depositors'
 * mail is paced: at most this many every 30 minutes.
 */
export const AUTO_DENY_RESUME_BATCH = 10;

/**
 * The oldest a capped row may be and still be resumed, in hours since it was capped. An older row
 * ends `expired`, so switching the mode back to `on` never denies requests capped long ago.
 */
export const AUTO_DENY_RESUME_MAX_HOURS = 72;

/** The modes a `capped` row records it was capped in (migration 0167, `auto_deny_capped_mode`). */
export const AUTO_DENY_CAPPED_MODES = ["shadow", "on"] as const;

/**
 * Why a capped request was not denied when the window had room, one closed word each (migration
 * 0167, `auto_deny_resume_why`): recorded with `not_eligible`, and a person decides.
 */
export const AUTO_DENY_RESUME_WHY = [
  "administrator_decided",
  "not_requested",
  "not_current",
  "anonymous",
  "earlier_auto_denials",
  "review_changed",
  "rules_changed",
  "decided",
  "head_moved",
  "expired",
] as const;
export type AutoDenyResumeWhy = (typeof AUTO_DENY_RESUME_WHY)[number];

/** What each word says, finishing "When the limit had room, ...". A `Record`, so a word without one fails the build. */
export const AUTO_DENY_RESUME_WHY_COPY: Record<AutoDenyResumeWhy, string> = {
  head_moved:
    "the dataset repository's main branch was no longer the reviewed commit, so the review is about content that has since changed",
  expired: `the request had waited more than ${AUTO_DENY_RESUME_MAX_HOURS} hours, and a request that old is never denied automatically`,
  administrator_decided:
    "an administrator had recorded a decision over the review (an approval over its fail)",
  not_requested:
    "the request was no longer waiting for its decision (it was approved, denied, withdrawn or moved)",
  not_current:
    "the review was no longer the one in force (another commit was screened, or the review was run again)",
  anonymous: "the request asked for an anonymous release",
  earlier_auto_denials: "the dataset had two earlier automatic denials",
  review_changed:
    "the confirming review on record no longer matched the review it confirmed (its input digest or its result)",
  rules_changed: "the agreed reasons were no longer all eligible under the current rules",
  decided: "an administrator had acted on the request (it was denied and then restored)",
};

/**
 * The resume's word for each reason the re-check found a capped row ineligible. A `Record` over
 * {@link IneligibleWhy}, so a reason without a word fails the build. The words that say the request
 * changed keep their own word; the ones about the reports (unreadable, no longer a fail, no eligible
 * reason) mean the rules changed since the agreement. `anonymous` is kept for completeness: the
 * review in force is keyed by the release kind, so a request that turns anonymous reads
 * `not_current` first.
 */
export const RESUME_WHY_OF_INELIGIBLE: Readonly<Record<IneligibleWhy, AutoDenyResumeWhy>> = {
  not_reported: "rules_changed",
  unreadable: "rules_changed",
  not_fail: "rules_changed",
  no_eligible_reason: "rules_changed",
  not_current: "not_current",
  not_requested: "not_requested",
  anonymous: "anonymous",
  earlier_auto_denials: "earlier_auto_denials",
};

/** The statement of a capped request that was not denied when the limit had room. */
export function autoDenyResumeWhyStatement(why: AutoDenyResumeWhy): string {
  return `Not denied automatically: a confirming run agreed and the request waited for the automatic-denial limit, but when the limit had room ${AUTO_DENY_RESUME_WHY_COPY[why]}.`;
}

/** The stored word read back: null for NULL and for anything that is not one of the words. */
export function autoDenyResumeWhyOf(raw: unknown): AutoDenyResumeWhy | null {
  return isOneOf(AUTO_DENY_RESUME_WHY, raw) ? raw : null;
}

/** What became of a denial mail (migration 0153, `denial_mail_state`). */
export const DENIAL_MAIL_STATES = ["sent", "failed", "fenced"] as const;
export type DenialMailState = (typeof DENIAL_MAIL_STATES)[number];

/** How many times a denial mail is tried: once when the request is denied, once more a day later. */
export const DENIAL_MAIL_MAX_ATTEMPTS = 2;

// ---------------------------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------------------------

/** Where the automatic denial is explained: the submission standards, one anchor per entry below. */
export const AUTO_DENY_DOCS_URL = "https://docs.nemar.org/policies/submission-standards/";

/** One entry of a copy table: what is true, what was read, what to do, and where it is explained. */
export interface AutoDenyCopy {
  statement: string;
  read: string;
  remedy: string;
  anchor: string;
}

function anchor(slug: string): string {
  return `${AUTO_DENY_DOCS_URL}#automatic-denial-${slug}`;
}

const READ_README = "The README at the requested commit, after the platform's pre-send check.";
const READ_DESCRIPTION =
  "dataset_description.json at the requested commit, and the enrichment .nemar/metadata.json NEMAR holds for the dataset.";

/** Each code an automatic denial can name. A `Record`, so a code without an entry fails the build. */
export const AUTO_DENY_CODE_COPY: Record<AutoDenyCode, AutoDenyCopy> = {
  readme_missing_or_stub: {
    statement: "The README is missing, or is a stub that does not describe the dataset.",
    read: READ_README,
    remedy:
      "Write a README that says what was recorded, from whom, how, and how the files are organized.",
    anchor: anchor("readme-missing-or-stub"),
  },
  description_incomplete: {
    statement: "dataset_description.json leaves out what a reader needs to use the dataset.",
    read: READ_DESCRIPTION,
    remedy:
      "Complete dataset_description.json: a descriptive Name, the Authors, the License, and the funding and references that apply.",
    anchor: anchor("description-incomplete"),
  },
  ethics_statement_missing: {
    statement: "No ethics statement covers the recordings of people.",
    read: `${READ_DESCRIPTION} The README too.`,
    remedy:
      "Name the approving ethics board and the approval in EthicsApprovals, or say in the README why none was needed.",
    anchor: anchor("ethics-statement-missing"),
  },
  authors_placeholder: {
    statement: "The authors are placeholders, not the people who made the dataset.",
    read: READ_DESCRIPTION,
    remedy: "List the real authors in Authors in dataset_description.json.",
    anchor: anchor("authors-placeholder"),
  },
  license_missing: {
    statement: "The dataset has no license.",
    read: READ_DESCRIPTION,
    remedy:
      "Set License in dataset_description.json. A LICENSE file is optional: NEMAR adds one with the license's official text at publication.",
    anchor: anchor("license-missing"),
  },
  license_inconsistent: {
    statement: "The dataset's license is stated differently in different places.",
    read: `${READ_DESCRIPTION} The LICENSE file and the README too.`,
    remedy:
      "Make the License field, the LICENSE file and the README name the same license; nemar dataset license-check shows what NEMAR reads.",
    anchor: anchor("license-inconsistent"),
  },
  name_not_descriptive: {
    statement: "The dataset's name does not describe the dataset.",
    read: "The Name in dataset_description.json at the requested commit.",
    remedy:
      "Give the dataset a Name that says what it holds, for example the task, the modality and the population.",
    anchor: anchor("name-not-descriptive"),
  },
  changes_inconsistent: {
    statement:
      "The version history in CHANGES disagrees with this release or with the dataset's other documents.",
    read: "CHANGES at the requested commit, with dataset_description.json and the README.",
    remedy:
      "Please update CHANGES so its history describes this dataset and this release, and request publication again.",
    anchor: anchor("changes-inconsistent"),
  },
  readme_mismatch: {
    statement:
      "The README disagrees with what NEMAR counted from the dataset's files (participants, sessions, recordings, data types, formats, channel counts or sampling rates).",
    read: `${READ_README} The dataset's structure as NEMAR counted it, with every data sidecar read.`,
    remedy:
      "Please update the README so it matches the files in the dataset, and request publication again.",
    anchor: anchor("readme-mismatch"),
  },
  name_differs_from_upstream: {
    statement: "The dataset's Name is not the title of the upstream dataset it was derived from.",
    read: "The Name in dataset_description.json at the requested commit, and the title of each upstream dataset in SourceDatasets as its registry gives it.",
    remedy:
      'Set Name to the upstream dataset\'s title, as its registry gives it; a version and an author-year naming the dataset\'s authors may follow it, for example ", Lee 2019" or " (Lee et al., 2019)".',
    anchor: anchor("name-differs-from-upstream"),
  },
  steering_attempt: {
    statement: "Text in the dataset's documents tried to instruct the automated reviewer.",
    read: "The README, dataset_description.json, CHANGES, LICENSE and participants.json at the requested commit.",
    remedy:
      "Remove any text addressed to a reviewer or to an automated system from the dataset's documents.",
    anchor: anchor("steering-attempt"),
  },
};

/**
 * What each state means to an administrator (the mail about the request and the digest). A
 * `Record`, so a state without an entry fails the build. `none` is never shown.
 */
export const AUTO_DENY_STATE_COPY: Record<AutoDenyState, AutoDenyCopy> = {
  none: {
    statement: "The automatic denial did not act on this review.",
    read: "The review's derived verdict and its reasons.",
    remedy: "Nothing; the request waits for an administrator as before.",
    anchor: anchor("states"),
  },
  would_deny: {
    statement:
      "Would deny (shadow mode): a confirming run agreed that this request fails, but the automatic denial is in shadow mode, so nothing was denied.",
    read: "Both reviews' reasons, their input digests and the request's state.",
    remedy: "Decide the request yourself; the shadow record is for calibration.",
    anchor: anchor("would-deny"),
  },
  denied: {
    statement: "Denied by an automated agent after a confirming run agreed.",
    read: "Both reviews' reasons, their input digests and the request's state.",
    remedy:
      "Nothing, unless the denial was wrong: then restore the request with nemar admin dataset publish restore.",
    anchor: anchor("denied"),
  },
  capped: {
    statement: cappedStatement(null, null),
    read: "Both reviews' reasons, their input digests and the count of automatic denials in the previous 24 hours.",
    remedy: "Deny the request with the reasons below, or approve it over them.",
    anchor: anchor("capped"),
  },
  not_eligible: {
    statement:
      "A confirming run agreed, but the request changed before the denial (it was approved, withdrawn, filed again or moved), so nothing was denied.",
    read: "The request's state at the moment of the denial.",
    remedy: "Decide the request yourself.",
    anchor: anchor("not-eligible"),
  },
  disagreed: {
    statement:
      "Automated review disagreed: the confirming run did not confirm the first run's fail, so a person decides.",
    read: "Both reviews' reasons and their input digests.",
    remedy: "Read the review and decide the request yourself.",
    anchor: anchor("disagreed"),
  },
  confirm_failed: {
    statement:
      "The confirming run did not finish (it errored, was refused or was cut off), so nothing confirmed the first run's fail and a person decides.",
    read: "The confirming run's recorded error word.",
    remedy:
      "Read the review and decide the request yourself; nothing was denied, and the confirming run is not retried.",
    anchor: anchor("confirm-failed"),
  },
  no_service_account: {
    statement:
      "Service account missing; nothing was denied. A confirming run agreed and the mode is on, but the nemarAdmin account the denial is made as does not exist.",
    read: "The users table, for the nemarAdmin account.",
    remedy: "Decide the request yourself, and restore the nemarAdmin service account.",
    anchor: anchor("no-service-account"),
  },
  restored: {
    statement:
      "Denied by an automated agent, then restored by an administrator; this commit is never denied automatically again.",
    read: "The restore's audit row (publication_restore).",
    remedy: "Decide the request yourself.",
    anchor: anchor("restored"),
  },
};

/**
 * The capped statement. The limit counts the previous 24 hours, a rolling window. A row capped in
 * `on` is checked again by the next cron tick that finds room, and denied only if the re-check
 * still holds, so the copy promises the check, never the denial. A row capped in `shadow`, or
 * before migration 0167 recorded the mode (null), is never resumed, so a person decides it. `cap`
 * is the limit the Worker reads now; null leaves "(N in 24 hours)" out.
 */
function cappedStatement(cap: number | null, cappedMode: string | null): string {
  const limit =
    cap === null ? "The automatic-denial limit" : `The automatic-denial limit (${cap} in 24 hours)`;
  const then =
    cappedMode === "on" ? "NEMAR checks it again when the limit has room" : "a person decides";
  return `Recommended: deny. ${limit} was reached. This request is still pending; ${then}.`;
}

/** What a state's line reads beside the state, all as the Worker has them now. */
export interface AutoDenyStateContext {
  /** `PUBLICATION_AUTO_DENY_DAILY_CAP` as the Worker reads it now; null leaves the number out. */
  cap: number | null;
  /** The row's `auto_deny_resume_why` read back (migration 0167); null for none. */
  resumeWhy?: AutoDenyResumeWhy | null;
  /** The row's `auto_deny_capped_mode` as stored (migration 0167); null for none. */
  cappedMode?: string | null;
}

/**
 * A state's statement as every surface says it: the copy table's, with the limit's number in the
 * capped one and what follows by the mode it was capped in, and why for a capped row the resume
 * ended.
 */
export function autoDenyStateStatement(state: AutoDenyState, ctx: AutoDenyStateContext): string {
  if (state === "capped") return cappedStatement(ctx.cap, ctx.cappedMode ?? null);
  const why = ctx.resumeWhy ?? null;
  if (state === "not_eligible" && why !== null) return autoDenyResumeWhyStatement(why);
  return AUTO_DENY_STATE_COPY[state].statement;
}

/**
 * The administrators' line for a state, or null when the state says nothing (`none`). A row the
 * resume marked `not_eligible` says why ({@link autoDenyResumeWhyStatement}).
 */
export function autoDenyStateLine(state: AutoDenyState, ctx: AutoDenyStateContext): string | null {
  if (state === "none") return null;
  const c = AUTO_DENY_STATE_COPY[state];
  return `${autoDenyStateStatement(state, ctx)} ${c.remedy} (${c.anchor})`;
}

/** The docs anchors this file links to; the docs page creates exactly these. */
export const AUTO_DENY_ANCHORS: readonly string[] = [
  ...new Set(
    [...Object.values(AUTO_DENY_CODE_COPY), ...Object.values(AUTO_DENY_STATE_COPY)].map(
      (c) => c.anchor.split("#")[1] as string,
    ),
  ),
];

// The depositor's mail (ADR 0139, decision 4). Every sentence is here; the mail adds the dataset id,
// closed codes and the review record's checked values, and nothing a model or a depositor wrote.

export function autoDenyMailSubject(datasetId: string): string {
  return `Publication request denied by an automated agent: ${datasetId}`;
}

export const AUTO_DENY_MAIL_HEADLINE = "Publication request denied by an automated agent";

export function autoDenyMailOpening(datasetId: string): string {
  return `An automated agent reviewed this request and denied it. The request was for dataset ${datasetId}.`;
}

export const AUTO_DENY_MAIL_REASONS_HEADING = "Why";

export const AUTO_DENY_MAIL_REASONS_INTRO =
  "Two independent automated reviews found the following in the dataset's documents:";

export const AUTO_DENY_MAIL_REPRODUCE_HEADING = "Check it yourself";

export const AUTO_DENY_MAIL_REPRODUCE_INTRO =
  "These commands recompute the evidence the review was given, from your own copy of the dataset:";

/** The commands that reproduce the evidence (ADR 0139, decision 4). */
export const AUTO_DENY_REPRODUCE_COMMANDS = [
  "nemar dataset screen --committed",
  "nemar dataset license-check",
] as const;

export const AUTO_DENY_MAIL_RECORD_HEADING = "The review record";

export const AUTO_DENY_MAIL_RECORD_INTRO =
  "What each review was given and which model answered, so the two can be compared:";

/** One review's place in the record. */
export function autoDenyRecordLabel(kind: "first" | "confirming"): string {
  return kind === "first" ? "The review" : "The confirming review";
}

export const AUTO_DENY_MAIL_MAY_DIFFER =
  "A model's verdict may differ on another run; the inputs are what you can check.";

export const AUTO_DENY_MAIL_RESUBMIT_HEADING = "If you believe the agent was wrong";

export function autoDenyMailResubmit(datasetId: string): string {
  return `Fix what is listed above, or explain why it is not a problem, and request publication again with a note to the reviewer: nemar dataset publish request ${datasetId} --note "<what changed, or why the decision was wrong>". The note is shown to the administrators and to the next review.`;
}

export const AUTO_DENY_MAIL_REPLY = "Reply to this mail to reach a person.";

/** A reason as the mail prints it: the statement, the remedy and the link. */
export function autoDenyReasonLine(code: AutoDenyCode): string {
  const c = AUTO_DENY_CODE_COPY[code];
  return `${c.statement} ${c.remedy} More: ${c.anchor}`;
}

// The administrators' daily digest.

export const AUTO_DENY_DIGEST_SUBJECT = "[NEMAR] Automatic denials: daily digest";

export const AUTO_DENY_DIGEST_HEADLINE = "Automatic denials in the last day";

export const AUTO_DENY_DIGEST_INTRO =
  "What the automatic denial did since the last digest. Each line is a dataset, its request and the reason codes; open a request with nemar admin dataset publish show <dataset>.";

/** The digest's heading of each state it lists. */
export const DIGEST_STATE_HEADING: Record<(typeof DIGEST_STATES)[number], string> = {
  denied: "Denied",
  would_deny: "Would deny (shadow mode)",
  capped: "Recommended: deny (24-hour limit reached)",
  disagreed: "Automated review disagreed",
  confirm_failed: "Confirming run did not finish",
  no_service_account: "Service account missing; nothing was denied",
};

/** The digest's section of denials whose mail reached nobody after its retry. */
export const DIGEST_MAIL_NOT_DELIVERED_HEADING = "Denial mail not delivered";

export const DIGEST_MAIL_NOT_DELIVERED_INTRO =
  "These requests were denied, and the mail to the depositor failed twice (once at the denial and once a day later). Tell the depositor another way.";

/** The digest's line when it holds back rows past its limit; they come in the next digest. */
export function digestMoreNotShown(n: number): string {
  return `${n} more not shown; they are in the next digest.`;
}

export function autoDenyDigestMode(mode: AutoDenyMode, cap: number): string {
  return `Mode: ${mode}. Limit: ${cap} automatic denials in any 24 hours.`;
}

/** The digest's section of capped requests the resume did not deny, so a person decides. */
export const DIGEST_NOT_RESUMED_HEADING = "Waited for the limit, not denied; a person decides";

export const DIGEST_NOT_RESUMED_INTRO =
  "These requests were capped, and when the limit had room the re-check found they could no longer be denied automatically. Each line says why.";

export const AUTO_DENY_DIGEST_RESTORE =
  "An administrator can reverse a denial: nemar admin dataset publish restore <dataset>.";

// The restore.

export const RESTORE_REFUSALS = ["not_found", "not_denied", "withdrawn", "newer_request"] as const;
export type RestoreRefusal = (typeof RESTORE_REFUSALS)[number];

export const RESTORE_REFUSAL_TEXT: Record<RestoreRefusal, string> = {
  not_found: "The dataset has no publication request.",
  not_denied: "The dataset's newest request is not denied, so there is nothing to restore.",
  withdrawn:
    "The dataset's newest request was withdrawn by its depositor, not denied, so it cannot be restored.",
  newer_request:
    "A newer request of the dataset exists, so the denied one cannot be restored; decide the newer one.",
};

export const RESTORE_DONE = "The request is waiting for its decision again.";

// The administrators' mail about a request whose review passed (ADR 0139, decision 8).

export const READY_TO_APPROVE_HEADLINE = "Ready to approve";

export const REVIEW_PASSED_NEEDS_ACK_HEADLINE =
  "Review passed; the identifier screen still needs an acknowledgment";

/** The line that quotes the screen's own status line, for a pass with an `acknowledge` gate. */
export function screenStatusQuote(statusLine: string): string {
  return `The identifier screen says: "${statusLine}"`;
}

export function passGateLine(gate: "clear" | "acknowledge"): string {
  return gate === "clear"
    ? "Identifier screen gate: clear."
    : "Identifier screen gate: needs an acknowledgment.";
}

export const PASS_MINIMUMS_LINE = "The minimum requirements are met at the reviewed commit.";

/**
 * The lineage line: the outcome's statement, whether the sources are credited, and where to list
 * the sources (the review stores the outcome, not the source records). Null outcome: none resolved.
 */
export function passLineageLine(
  outcome: LineageOutcome | null,
  credited: boolean,
  datasetId: string,
): string {
  if (outcome === null || !isOneOf(LINEAGE_OUTCOMES, outcome)) {
    return `License lineage: not recorded for this review. List the sources with nemar admin dataset publish license-lineage ${datasetId} (${LINEAGE_DOCS_URL}#license-lineage).`;
  }
  const c = LINEAGE_COPY[outcome];
  return `License lineage: ${c.statement} Sources ${credited ? "are" : "are not"} credited in SourceDatasets. List them with nemar admin dataset publish license-lineage ${datasetId} (${c.anchor}).`;
}

const ANSWER_WORD: Record<Answer, string> = { pass: "yes", fail: "no", unknown: "unknown" };

/** The model's four answers, one line each, in fixed words. */
export function passAnswerLines(report: PublicationReviewReport): string[] {
  const { answers } = answersOf(report);
  return QUESTIONS.map(
    (q: Question) => `Whether ${QUESTION_LABEL[q]}: ${ANSWER_WORD[answers[q]]}.`,
  );
}
