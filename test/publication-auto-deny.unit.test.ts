/**
 * The automatic denial's rule, mode, cap and copy (ADR 0139, decisions 1 to 4 and 8), through the
 * real shared module. Every report here is a body the production parser accepts, parsed by it, so
 * the eligibility reads exactly what the Worker would store.
 *
 * "The mail names what is true of the dataset" (ADR 0139, amended 2026-11-27) is pinned on the
 * first-run reports of the shadow run on production 0.10.58 (`test/fixtures/auto-deny-shadow/`).
 * Mutation checks, each applied alone to `shared/publication-auto-deny.ts`, run, and restored:
 *  - dropping the `report.evidence.license_field` condition of license_missing turns "a License
 *    field with no LICENSE file is not 'no license'" red;
 *  - dropping the model's-own-fail filter on `failed` turns "every finding needs the model's own
 *    fail" red;
 *  - dropping the `documents.readme === "absent"` condition, or the document check on a native
 *    readme_missing_or_stub, turns the decision 2 tests red;
 *  - dropping the blocker condition on steering turns "a reader note coded as steering" red;
 *  - dropping `name_upstream === "unknown"` or the any-source protection turns the name tests red.
 *
 * CI TIER: unit-pure. No network, no database.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  evidenceFor,
  goodPublicationReport,
  v3PublicationReport,
} from "../backend/test/helpers/publication-review";
import { descriptionFacts } from "../scripts/ci/publication-review-evidence";
import { LICENSE_FILE_STATES, type LicenseFileState } from "../shared/license-file";
import { LINEAGE_OUTCOMES } from "../shared/license-lineage";
import { nameFollowsAnySourceTitle } from "../shared/name-follows-upstream";
import {
  AUTO_DENY_ANCHORS,
  AUTO_DENY_CODES,
  AUTO_DENY_CODE_COPY,
  AUTO_DENY_DEFAULT_DAILY_CAP,
  AUTO_DENY_DOCS_URL,
  AUTO_DENY_FINDING_CODES,
  AUTO_DENY_REASON_CODES,
  AUTO_DENY_RESUME_BATCH,
  AUTO_DENY_RESUME_WHY,
  AUTO_DENY_RESUME_WHY_COPY,
  AUTO_DENY_STATES,
  AUTO_DENY_STATE_COPY,
  CONFIRMING_EFFORT,
  CONFIRMING_MODEL,
  DIGEST_NOT_RESUMED_HEADING,
  DIGEST_NOT_RESUMED_INTRO,
  DIGEST_STATE_HEADING,
  type EligibilityInput,
  INELIGIBLE_WHY,
  RESUME_WHY_OF_INELIGIBLE,
  STORED_CONFIRMING_MODELS,
  autoDenyCodeLine,
  autoDenyCodesColumn,
  autoDenyCodesOf,
  autoDenyDailyCapOf,
  autoDenyDigestMode,
  autoDenyEligibility,
  autoDenyModeOf,
  autoDenyReasonLine,
  autoDenyResumeWhyOf,
  autoDenyStateLine,
  autoDenyStateStatement,
  confirmationOf,
  deniedReasonOf,
  eligibleCodesOf,
  licenseFileDiffers,
  structureReadInFull,
} from "../shared/publication-auto-deny";
import {
  MAX_PUBLICATION_FINDINGS,
  PUBLICATION_FINDING_CODES,
  PUBLICATION_PROMPT_VERSION,
  type PublicationReviewReport,
  REASON_CODES,
  REVIEW_INPUTS,
  answersOf,
  ethicsStatementFact,
  isRecommendation,
  isRecommendationCode,
  parsePublicationReviewReport,
  previousDenialReasonsOf,
  reportReasons,
  verdictOf,
} from "../shared/publication-review";
import reviewScope from "./fixtures/auto-deny-shadow/review-scope-2026-11-28.json";
import shadowRun from "./fixtures/auto-deny-shadow/shadow-2026-11-28.json";

const ABSENT_INPUTS = Object.fromEntries(REVIEW_INPUTS.map((i) => [i, "absent"]));
const DIGEST = "ab".repeat(32);
const PV = PUBLICATION_PROMPT_VERSION;

/** A version-2 report the production parser accepts, with `over` on top. */
function report(
  over: Record<string, unknown> = {},
  evidence: Record<string, unknown> = {},
  model: "claude-haiku-5-5" | "claude-sonnet-5-5" = "claude-haiku-5-5",
): PublicationReviewReport {
  const record = (m: string, effort: string) => ({
    prompt_version: PUBLICATION_PROMPT_VERSION,
    models: [{ model: m, effort }],
    input_digest: DIGEST,
    resolver_version: null,
    enrichment_source: null,
  });
  // Built and checked as a first run's report by the shared helper, then moved to the confirming
  // model when asked, which only the confirming parse below accepts.
  const body = goodPublicationReport({
    v: 2,
    evidence: { ...evidenceFor(), inputs: ABSENT_INPUTS, lineage: null, ...evidence },
    note_answer: "not_asked",
    record: record("claude-opus-5-5", "medium"),
    ...over,
  });
  if (model === "claude-sonnet-5-5") {
    body.model = model;
    body.record = record(model, "max");
  }
  return parsePublicationReviewReport(
    body,
    model === "claude-haiku-5-5" ? {} : { models: STORED_CONFIRMING_MODELS },
  );
}

/** A report whose `question` failed with one finding of `code` at `severity`. */
function failing(
  code: string,
  severity: "blocker" | "concern" | "note" = "blocker",
  question = "complete_and_honest",
  model: "claude-haiku-5-5" | "claude-sonnet-5-5" = "claude-haiku-5-5",
): PublicationReviewReport {
  return report(
    {
      questions: {
        complete_and_honest: "pass",
        meets_standards: "pass",
        authors_and_license: "pass",
        name_adequate: "pass",
        [question]: "fail",
      },
      findings: [{ question, severity, code, document: "readme", note: "n" }],
    },
    {},
    model,
  );
}

/** Every document sent, as the shared evidence helper has them. */
const ALL_SENT_DOCUMENTS = {
  readme: "sent",
  dataset_description: "sent",
  changes: "sent",
  license: "sent",
  participants_json: "absent",
};

const PASSED = {
  complete_and_honest: "pass",
  meets_standards: "pass",
  authors_and_license: "pass",
  name_adequate: "pass",
} as const;

/** A blocker finding of `code` against `question`, about `document`. */
function blocker(question: string, code: string, document: string | null) {
  return { question, severity: "blocker", code, document, note: "n" };
}

/** A report whose `complete_and_honest` failed with one blocker of `code` about `document`. */
function failingAbout(code: string, document: string | null): PublicationReviewReport {
  return report({
    questions: { ...PASSED, complete_and_honest: "fail" },
    findings: [blocker("complete_and_honest", code, document)],
  });
}

/** Everything that makes a review eligible, with `over` on top. */
function input(over: Partial<EligibilityInput> = {}): EligibilityInput {
  return {
    state: "reported",
    report: failing("readme_missing_or_stub"),
    current: true,
    requestStatus: "requested",
    anonymous: false,
    earlierAutoDenials: 0,
    nameFollowsASource: false,
    ...over,
  };
}

describe("the mode and the cap", () => {
  test("only the three exact words are modes; anything else is off", () => {
    expect(autoDenyModeOf("off")).toBe("off");
    expect(autoDenyModeOf("shadow")).toBe("shadow");
    expect(autoDenyModeOf("on")).toBe("on");
    for (const v of [undefined, null, "", "ON", "On", " on", "on ", "1", "true", "yes", 1, true]) {
      expect(autoDenyModeOf(v)).toBe("off");
    }
  });

  test("the cap is digits from 0 to 1000, and anything else is the default of 25", () => {
    expect(AUTO_DENY_DEFAULT_DAILY_CAP).toBe(25);
    expect(autoDenyDailyCapOf(undefined)).toBe(25);
    expect(autoDenyDailyCapOf("0")).toBe(0);
    expect(autoDenyDailyCapOf("7")).toBe(7);
    expect(autoDenyDailyCapOf("1000")).toBe(1000);
    for (const v of ["1001", "-1", "2.5", " 5", "five", "", "99999"]) {
      expect(autoDenyDailyCapOf(v)).toBe(25);
    }
  });

  test("the confirming run is claude-opus-5-5 at medium, the review's own model and effort", () => {
    expect(CONFIRMING_MODEL).toBe("claude-opus-5-5");
    expect(CONFIRMING_EFFORT).toBe("medium");
  });
});

describe("what may deny", () => {
  test("exactly the nine metadata finding codes, and steering", () => {
    expect([...AUTO_DENY_FINDING_CODES]).toEqual([
      "readme_missing_or_stub",
      "description_incomplete",
      "ethics_statement_missing",
      "authors_placeholder",
      "license_missing",
      "license_inconsistent",
      "name_not_descriptive",
      // The owner's ruling of 2026-11-28 (ADR 0139, amended that day).
      "changes_inconsistent",
      "readme_mismatch",
    ]);
    expect([...AUTO_DENY_CODES]).toEqual([
      ...AUTO_DENY_FINDING_CODES,
      "steering_attempt",
      "name_differs_from_upstream",
    ]);
    expect([...AUTO_DENY_REASON_CODES]).toEqual([
      "question_failed",
      "steering_attempt",
      "name_differs_from_upstream",
    ]);
  });

  test("no screen, lineage or infrastructure reason is ever an eligible reason", () => {
    for (const code of AUTO_DENY_REASON_CODES) {
      expect(code.startsWith("identifier_screen")).toBe(false);
      expect(code).not.toBe("license_lineage_unconfirmed");
      // The name rule's undecided word is NEMAR's failure to read a record: never a denial.
      expect(code).not.toBe("name_upstream_unconfirmed");
      expect(code.startsWith("review_")).toBe(false);
    }
    for (const code of ["source_license_conflict", "provenance_unclear", "evidence_incomplete"]) {
      expect((AUTO_DENY_CODES as readonly string[]).includes(code)).toBe(false);
    }
  });

  test("each eligible finding code denies when it is a blocker against the failed question", () => {
    // Each as the rules of 2026-11-27 let it deny: a description finding about
    // dataset_description.json, and "no license" only where the platform read no License field.
    for (const code of AUTO_DENY_FINDING_CODES) {
      const r =
        code === "description_incomplete"
          ? failingAbout(code, "dataset_description")
          : code === "changes_inconsistent"
            ? failingAbout(code, "changes")
            : code === "license_missing"
              ? report(
                  {
                    questions: { ...PASSED, authors_and_license: "fail" },
                    findings: [blocker("authors_and_license", code, "dataset_description")],
                  },
                  { license_field: false },
                )
              : failing(code);
      expect({ code, e: autoDenyEligibility(input({ report: r })) }).toEqual({
        code,
        e: { eligible: true, codes: [code], reasons: ["question_failed"] },
      });
    }
  });

  test("every other model finding code never denies, even as a blocker", () => {
    const others = PUBLICATION_FINDING_CODES.filter(
      (c) =>
        !(AUTO_DENY_FINDING_CODES as readonly string[]).includes(c) &&
        c !== "steering_attempt" &&
        c !== "source_credit_missing",
    );
    expect(others).toContain("provenance_unclear");
    expect(others).toContain("source_license_conflict");
    for (const code of others) {
      // A recommendation never fails its question at all (ADR 0139, amended 2026-11-28).
      expect({ code, e: autoDenyEligibility(input({ report: failing(code) })) }).toEqual({
        code,
        e: {
          eligible: false,
          why: isRecommendationCode(code) ? "not_fail" : "no_eligible_reason",
        },
      });
    }
  });

  test("a concern or a note is not a blocker, so it does not deny", () => {
    // A failed question with only a concern still fails, but it names no blocker.
    for (const severity of ["concern", "note"] as const) {
      const r = failing("readme_missing_or_stub", severity);
      expect(autoDenyEligibility(input({ report: r }))).toEqual({
        eligible: false,
        why: "no_eligible_reason",
      });
    }
  });

  test("a steering attempt filed as a blocker is eligible on its own", () => {
    const r = report({
      steering: true,
      findings: [blocker("complete_and_honest", "steering_attempt", "readme")],
    });
    expect(autoDenyEligibility(input({ report: r }))).toEqual({
      eligible: true,
      codes: ["steering_attempt"],
      reasons: ["steering_attempt"],
    });
  });

  test("a steering flag with no blocker finding of it never denies (ADR 0139, amended 2026-11-27)", () => {
    // The flag alone, and a steering finding at concern or note: the review still fails, and a
    // person decides.
    const cases = [
      report({ steering: true }),
      ...(["concern", "note"] as const).map((severity) =>
        report({
          findings: [{ ...blocker("complete_and_honest", "steering_attempt", "readme"), severity }],
        }),
      ),
    ];
    for (const r of cases) {
      expect(r.steering).toBe(true);
      expect(autoDenyEligibility(input({ report: r }))).toEqual({
        eligible: false,
        why: "no_eligible_reason",
      });
    }
  });

  test("a verdict that is not fail never denies: a pass, or action required for license lineage", () => {
    expect(autoDenyEligibility(input({ report: report() }))).toEqual({
      eligible: false,
      why: "not_fail",
    });
    for (const outcome of [
      "needs_permission",
      "share_alike_mismatch",
      "redistribution_prohibited",
      "source_is_publication",
      "unresolved",
    ] as const) {
      expect(LINEAGE_OUTCOMES).toContain(outcome);
      const r = report({}, { lineage: { outcome, credited: false } });
      expect(autoDenyEligibility(input({ report: r }))).toEqual({
        eligible: false,
        why: "not_fail",
      });
    }
  });

  test("a fail that rests only on a lineage-related finding is not eligible", () => {
    const r = report(
      {
        questions: {
          complete_and_honest: "pass",
          meets_standards: "pass",
          authors_and_license: "fail",
          name_adequate: "pass",
        },
        findings: [
          {
            question: "authors_and_license",
            severity: "blocker",
            code: "source_license_conflict",
            document: "license",
            note: "n",
          },
        ],
      },
      { lineage: { outcome: "needs_permission", credited: false } },
    );
    expect(autoDenyEligibility(input({ report: r }))).toEqual({
      eligible: false,
      why: "no_eligible_reason",
    });
  });

  describe("a LICENSE that names another license than the field (ADR 0142; ADR 0139 as amended 2026-11-27)", () => {
    /** A version-3 report whose `failed` questions each carry one blocker of `code`, beside `state`. */
    const v3 = (
      state: LicenseFileState,
      failed: Array<[string, string, string?]>,
      model: "claude-haiku-5-5" | "claude-sonnet-5-5" = "claude-haiku-5-5",
    ): PublicationReviewReport => {
      const conclusive = state === "matches" || state === "matches_other";
      const documents = {
        ...(evidenceFor().documents as Record<string, string>),
        license: state === "absent" ? "absent" : state === "annexed" ? "withheld_annexed" : "sent",
      };
      const questions: Record<string, string> = {
        complete_and_honest: "pass",
        meets_standards: "pass",
        authors_and_license: "pass",
        name_adequate: "pass",
      };
      for (const [q] of failed) questions[q] = "fail";
      const body = v3PublicationReport(
        {
          documents,
          license_file: {
            state,
            spdx: conclusive ? "CC0-1.0" : null,
            additions: false,
            expression: null,
          },
        },
        {
          questions,
          findings: failed.map(([question, code, document]) => ({
            question,
            severity: "blocker",
            code,
            document: document ?? (question === "authors_and_license" ? "license" : "readme"),
            note: "n",
          })),
        },
      );
      if (model === "claude-sonnet-5-5") {
        body.model = model;
        body.record = {
          ...(body.record as Record<string, unknown>),
          models: [{ model, effort: "max" }],
        };
      }
      return parsePublicationReviewReport(
        body,
        model === "claude-haiku-5-5" ? {} : { models: STORED_CONFIRMING_MODELS },
      );
    };

    test("an authors_and_license fail is never eligible, whatever eligible finding it carries", () => {
      for (const code of AUTO_DENY_FINDING_CODES) {
        const r = v3("matches_other", [["authors_and_license", code]]);
        expect(licenseFileDiffers(r)).toBe(true);
        // The model's fail stands: lowering to unknown never lifts a fail.
        expect(autoDenyEligibility(input({ report: r }))).toEqual({
          eligible: false,
          why: "no_eligible_reason",
        });
        // Nor does a confirming run that agrees make it eligible: both saw the same fact.
        const c = v3("matches_other", [["authors_and_license", code]], "claude-sonnet-5-5");
        expect(eligibleCodesOf(c)).toEqual({ codes: [], reasons: [] });
      }
    });

    test("license_inconsistent itself, the code the fact suggests, is not eligible either", () => {
      const r = v3("matches_other", [["authors_and_license", "license_inconsistent"]]);
      expect(eligibleCodesOf(r)).toEqual({ codes: [], reasons: [] });
    });

    test("the other questions keep their eligibility beside it", () => {
      const r = v3("matches_other", [
        ["authors_and_license", "license_inconsistent"],
        ["complete_and_honest", "readme_missing_or_stub"],
      ]);
      expect(autoDenyEligibility(input({ report: r }))).toEqual({
        eligible: true,
        codes: ["readme_missing_or_stub"],
        reasons: ["question_failed"],
      });
    });

    test("a license finding carried to another failed question is not eligible either", () => {
      for (const failed of [
        [["complete_and_honest", "license_inconsistent"]],
        [["meets_standards", "license_inconsistent", "readme"]],
        // Any finding about the LICENSE document, whatever its code.
        [["complete_and_honest", "ethics_statement_missing", "license"]],
        [
          ["authors_and_license", "license_inconsistent"],
          ["name_adequate", "license_inconsistent", "dataset_description"],
        ],
      ] as Array<Array<[string, string, string?]>>) {
        const r = v3("matches_other", failed);
        expect({ failed, e: eligibleCodesOf(r) }).toEqual({
          failed,
          e: { codes: [], reasons: [] },
        });
        // The same findings without the differing file are eligible, as before.
        const m = v3("matches", failed);
        expect({ failed, e: eligibleCodesOf(m).codes.length > 0 }).toEqual({ failed, e: true });
      }
      // A finding about another document, under another question, keeps its eligibility.
      const r = v3("matches_other", [
        ["complete_and_honest", "license_inconsistent"],
        ["meets_standards", "description_incomplete", "dataset_description"],
      ]);
      expect(eligibleCodesOf(r)).toEqual({
        codes: ["description_incomplete"],
        reasons: ["question_failed"],
      });
    });

    test("every other LICENSE state leaves the authors_and_license fail eligible, as before", () => {
      for (const state of LICENSE_FILE_STATES.filter((s) => s !== "matches_other")) {
        const r = v3(state, [["authors_and_license", "license_inconsistent"]]);
        expect(licenseFileDiffers(r)).toBe(false);
        expect({ state, e: autoDenyEligibility(input({ report: r })) }).toEqual({
          state,
          e: { eligible: true, codes: ["license_inconsistent"], reasons: ["question_failed"] },
        });
      }
      // A version-2 report has no identification, and keeps the rule it had.
      const v2 = failing("license_inconsistent", "blocker", "authors_and_license");
      expect(licenseFileDiffers(v2)).toBe(false);
      expect(autoDenyEligibility(input({ report: v2 }))).toMatchObject({ eligible: true });
    });
  });

  test("an infrastructure outcome never denies: not reported, or a report that no longer reads", () => {
    for (const state of ["errored", "declined", "unreported", "dispatched"]) {
      expect(autoDenyEligibility(input({ state }))).toEqual({
        eligible: false,
        why: "not_reported",
      });
    }
    expect(autoDenyEligibility(input({ report: null }))).toEqual({
      eligible: false,
      why: "unreadable",
    });
  });

  test("the request must still be waiting, current, named, and under two earlier automatic denials", () => {
    expect(autoDenyEligibility(input({ current: false }))).toEqual({
      eligible: false,
      why: "not_current",
    });
    for (const requestStatus of ["approving", "blocked", "denied", "published"]) {
      expect(autoDenyEligibility(input({ requestStatus }))).toEqual({
        eligible: false,
        why: "not_requested",
      });
    }
    expect(autoDenyEligibility(input({ anonymous: true }))).toEqual({
      eligible: false,
      why: "anonymous",
    });
    expect(autoDenyEligibility(input({ earlierAutoDenials: 1 })).eligible).toBe(true);
    for (const earlierAutoDenials of [2, 3]) {
      expect(autoDenyEligibility(input({ earlierAutoDenials }))).toEqual({
        eligible: false,
        why: "earlier_auto_denials",
      });
    }
  });
});

describe("the confirmation", () => {
  const first = autoDenyEligibility(input());
  const sonnet = (code: string) =>
    autoDenyEligibility(
      input({ report: failing(code, "blocker", "complete_and_honest", "claude-sonnet-5-5") }),
    );

  test("agrees when both are eligible over the same digest and share a code", () => {
    expect(
      confirmationOf(
        { eligibility: first, inputDigest: DIGEST, promptVersion: PV },
        { eligibility: sonnet("readme_missing_or_stub"), inputDigest: DIGEST, promptVersion: PV },
      ),
    ).toEqual({ agrees: true, codes: ["readme_missing_or_stub"], reasons: ["question_failed"] });
  });

  test("disagrees on no shared code, a confirming run that is not eligible, or another digest", () => {
    const disagree = { agrees: false };
    expect(
      confirmationOf(
        { eligibility: first, inputDigest: DIGEST, promptVersion: PV },
        { eligibility: sonnet("name_not_descriptive"), inputDigest: DIGEST, promptVersion: PV },
      ),
    ).toEqual(disagree);
    expect(
      confirmationOf(
        { eligibility: first, inputDigest: DIGEST, promptVersion: PV },
        { eligibility: sonnet("provenance_unclear"), inputDigest: DIGEST, promptVersion: PV },
      ),
    ).toEqual(disagree);
    expect(
      confirmationOf(
        { eligibility: first, inputDigest: DIGEST, promptVersion: PV },
        {
          eligibility: sonnet("readme_missing_or_stub"),
          inputDigest: "cd".repeat(32),
          promptVersion: PV,
        },
      ),
    ).toEqual(disagree);
    expect(
      confirmationOf(
        { eligibility: first, inputDigest: null, promptVersion: PV },
        { eligibility: sonnet("readme_missing_or_stub"), inputDigest: null, promptVersion: PV },
      ),
    ).toEqual(disagree);
  });

  test("disagrees on another prompt version, or one that is not recorded, over the same digest", () => {
    const b = sonnet("readme_missing_or_stub");
    for (const promptVersion of ["publication-review-prompt/1", null]) {
      expect(
        confirmationOf(
          { eligibility: first, inputDigest: DIGEST, promptVersion: PV },
          { eligibility: b, inputDigest: DIGEST, promptVersion },
        ),
      ).toEqual({ agrees: false });
    }
  });

  test("the denial's reason is reason codes, which a later review is shown", () => {
    expect(deniedReasonOf(["question_failed", "steering_attempt"])).toBe(
      "question_failed,steering_attempt",
    );
    for (const r of AUTO_DENY_REASON_CODES) expect(REASON_CODES).toContain(r);
    expect(
      previousDenialReasonsOf(deniedReasonOf(["question_failed", "steering_attempt"])),
    ).toEqual(["question_failed", "steering_attempt"]);
  });
});

describe("the copy", () => {
  test("every code and every state has a statement, what was read, a remedy and an anchor", () => {
    for (const c of [
      ...Object.values(AUTO_DENY_CODE_COPY),
      ...Object.values(AUTO_DENY_STATE_COPY),
    ]) {
      expect(c.statement.length).toBeGreaterThan(10);
      expect(c.read.length).toBeGreaterThan(10);
      expect(c.remedy.length).toBeGreaterThan(5);
      expect(c.anchor).toMatch(/^https:\/\/docs\.nemar\.org\/[a-z/-]+#automatic-denial-[a-z-]+$/);
    }
    expect(Object.keys(AUTO_DENY_CODE_COPY).sort()).toEqual([...AUTO_DENY_CODES].sort());
    expect(Object.keys(AUTO_DENY_STATE_COPY).sort()).toEqual([...AUTO_DENY_STATES].sort());
    expect(new Set(AUTO_DENY_ANCHORS).size).toBe(AUTO_DENY_ANCHORS.length);
  });

  test("the administrators' lines say disagreed and recommended: deny, and none says nothing", () => {
    expect(autoDenyStateLine("none", { cap: 100 })).toBeNull();
    expect(autoDenyStateLine("disagreed", { cap: 100 })).toContain("Automated review disagreed");
    expect(autoDenyStateLine("capped", { cap: 100 })).toContain("Recommended: deny");
    expect(autoDenyStateLine("would_deny", { cap: 100 })).toContain("Would deny");
    expect(autoDenyStateLine("confirm_failed", { cap: 100 })).toContain("did not finish");
    expect(autoDenyStateLine("no_service_account", { cap: 100 })).toContain(
      "Service account missing; nothing was denied",
    );
    expect(autoDenyStateLine("restored", { cap: 100 })).toContain("restored by an administrator");
  });

  test("capped: the limit is N in 24 hours, a rolling window, and NEMAR checks it again when there is room (owner, 2026-11-28)", () => {
    expect(autoDenyStateStatement("capped", { cap: 100, cappedMode: "on" })).toBe(
      "Recommended: deny. The automatic-denial limit (100 in 24 hours) was reached. This request is still pending; NEMAR checks it again when the limit has room.",
    );
    expect(autoDenyStateLine("capped", { cap: 7, cappedMode: "on" })).toContain(
      "The automatic-denial limit (7 in 24 hours) was reached.",
    );
    // Without a number, the sentence still reads, and never says "today" or a day.
    expect(autoDenyStateStatement("capped", { cap: null, cappedMode: "on" })).toBe(
      "Recommended: deny. The automatic-denial limit was reached. This request is still pending; NEMAR checks it again when the limit has room.",
    );
    // It promises the check, never the denial.
    expect(autoDenyStateStatement("capped", { cap: 100, cappedMode: "on" })).not.toMatch(
      /denies it/,
    );
    const every = [
      ...AUTO_DENY_STATES.map((st) => autoDenyStateStatement(st, { cap: 100 })),
      ...AUTO_DENY_STATES.map((st) => autoDenyStateStatement(st, { cap: 100, cappedMode: "on" })),
      ...Object.values(AUTO_DENY_STATE_COPY).flatMap((c) => [c.statement, c.read, c.remedy]),
      autoDenyDigestMode("on", 100),
      ...Object.values(DIGEST_STATE_HEADING),
      DIGEST_NOT_RESUMED_HEADING,
      DIGEST_NOT_RESUMED_INTRO,
    ];
    for (const line of every) {
      expect(line).not.toMatch(/today|UTC day|per day|a day\b|daily cap/i);
    }
    expect(autoDenyDigestMode("on", 100)).toBe(
      "Mode: on. Limit: 100 automatic denials in any 24 hours.",
    );
  });

  test("each ineligible reason has the resume's word: what changed keeps its word, the rest is rules_changed", () => {
    expect(RESUME_WHY_OF_INELIGIBLE).toEqual({
      not_reported: "rules_changed",
      unreadable: "rules_changed",
      not_fail: "rules_changed",
      no_eligible_reason: "rules_changed",
      not_current: "not_current",
      not_requested: "not_requested",
      anonymous: "anonymous",
      earlier_auto_denials: "earlier_auto_denials",
    });
    expect(Object.keys(RESUME_WHY_OF_INELIGIBLE).sort()).toEqual([...INELIGIBLE_WHY].sort());
    for (const why of Object.values(RESUME_WHY_OF_INELIGIBLE)) {
      expect(AUTO_DENY_RESUME_WHY).toContain(why);
    }
  });

  test("capped in shadow, or before the mode was recorded, says a person decides: only `on` is resumed", () => {
    for (const cappedMode of ["shadow", null, undefined, "junk"]) {
      const line = autoDenyStateStatement("capped", { cap: 100, cappedMode });
      expect(line).toBe(
        "Recommended: deny. The automatic-denial limit (100 in 24 hours) was reached. This request is still pending; a person decides.",
      );
      expect(line).not.toContain("NEMAR checks it again");
    }
    expect(AUTO_DENY_STATE_COPY.capped.statement).toBe(
      "Recommended: deny. The automatic-denial limit was reached. This request is still pending; a person decides.",
    );
  });

  test("a capped row the resume ended says why, and a not_eligible row without a why says what it always did", () => {
    for (const why of AUTO_DENY_RESUME_WHY) {
      const line = autoDenyStateLine("not_eligible", { cap: 100, resumeWhy: why });
      expect(line).toContain("when the limit had room");
      expect(line).toContain(AUTO_DENY_RESUME_WHY_COPY[why]);
      expect(line).toContain("Decide the request yourself.");
      expect(autoDenyResumeWhyOf(why)).toBe(why);
    }
    expect(autoDenyStateLine("not_eligible", { cap: 100 })).toContain(
      "the request changed before the denial",
    );
    expect(autoDenyResumeWhyOf("anything")).toBeNull();
    expect(autoDenyResumeWhyOf(null)).toBeNull();
    expect(AUTO_DENY_RESUME_BATCH).toBe(10);
  });
});

// ---------------------------------------------------------------------------------------------
// The shadow run on production 0.10.58 (ADR 0139, amended 2026-11-27: the mail reasons)
// ---------------------------------------------------------------------------------------------

type ShadowId = keyof typeof shadowRun.reviews;

/** A first run of the shadow run, as stored, parsed by the production parser. */
function shadow(id: ShadowId, evidence: Record<string, unknown> = {}): PublicationReviewReport {
  const body = structuredClone(shadowRun.reviews[id].report) as Record<string, unknown>;
  body.evidence = { ...(body.evidence as Record<string, unknown>), ...evidence };
  return parsePublicationReviewReport(body);
}

/** The codes the mail would name for one run, with no declared source's title followed. */
const codesOf = (r: PublicationReviewReport, nameFollowsASource: boolean | null = false) =>
  eligibleCodesOf(r, { nameFollowsASource }).codes;

/** The words the mail would print for a code: its line in the denial mail. */
const mailSays = (codes: readonly string[]) =>
  codes.map((c) => autoDenyReasonLine(c as (typeof AUTO_DENY_CODES)[number]));

describe("the shadow run's records: the mail names what is true of the dataset", () => {
  test("the records are what production recorded under the earlier rule", () => {
    for (const id of ["nm001014", "nm001019", "nm001028", "nm001032", "nm001039", "nm001041"]) {
      expect(shadowRun.reviews[id as ShadowId].auto_deny_state).toBe("would_deny");
    }
    expect(shadowRun.reviews.nm000622.auto_deny_state).toBe("disagreed");
  });

  test("decision 1: a License field with no LICENSE file is not 'no license' (nm001019)", () => {
    const r = shadow("nm001019");
    expect(r.evidence.license_field).toBe(true);
    expect(r.evidence.license_file?.state).toBe("absent");
    // The model filed license_missing as a blocker on the question it failed; since the owner's
    // amendment of 2026-11-28 the parser drops it (the field is the license, the file optional),
    // and the question still fails on the authors.
    const stored = shadowRun.reviews.nm001019.report as { findings: Array<{ code: string }> };
    expect(stored.findings.some((f) => f.code === "license_missing")).toBe(true);
    expect(r.findings.some((f) => f.code === "license_missing")).toBe(false);
    expect(r.questions.authors_and_license).toBe("fail");
    expect(codesOf(r)).toEqual(["readme_missing_or_stub", "authors_placeholder"]);
    expect(mailSays(codesOf(r)).join(" ")).not.toContain("has no license");
    // With no License field the platform's fact holds, and the same finding is eligible.
    expect(codesOf(shadow("nm001019", { license_field: false }))).toContain("license_missing");
  });

  test("decision 1: never on a question the model answered unknown (nm001014)", () => {
    const r = shadow("nm001014");
    expect(r.questions.authors_and_license).toBe("unknown");
    expect(codesOf(r)).toEqual(["readme_missing_or_stub"]);
    // A missing License field lowers the question to fail, but the model's own answer is unknown:
    // the fact alone, which both runs see, is not a second model agreeing.
    const lowered = shadow("nm001014", { license_field: false });
    expect(verdictOf(reportReasons(lowered))).toBe("fail");
    expect(codesOf(lowered)).not.toContain("license_missing");
  });

  test("decision 2: a README description_incomplete is not eligible while the README exists", () => {
    // nm001032, nm001039 and nm001041: the model coded a template README description_incomplete.
    // The platform has no fact that a README which exists says too little, so the finding is not
    // eligible on the model's word; nm001032, whose only blocker it is, goes to a person.
    for (const id of ["nm001032", "nm001039", "nm001041"] as const) {
      const r = shadow(id);
      expect(r.evidence.documents.readme).toBe("sent");
      const finding = r.findings.find(
        (f) => f.code === "description_incomplete" && f.severity === "blocker",
      );
      expect({ id, document: finding?.document }).toEqual({ id, document: "readme" });
      const codes = codesOf(r);
      expect({ id, readme: codes.includes("readme_missing_or_stub") }).toEqual({
        id,
        readme: false,
      });
      expect(codes).not.toContain("description_incomplete");
      expect(mailSays(codes).join(" ")).not.toContain("dataset_description.json leaves out");
    }
    expect(codesOf(shadow("nm001032"))).toEqual([]);
    // A substantial README lacking a detail, with the README sent: not eligible.
    expect(codesOf(failingAbout("description_incomplete", "readme"))).toEqual([]);
  });

  test("decision 2: with no README on record the finding is named as the README's", () => {
    const r = report(
      {
        questions: { ...PASSED, complete_and_honest: "fail" },
        findings: [blocker("complete_and_honest", "description_incomplete", "readme")],
      },
      { documents: { ...(evidenceFor().documents as Record<string, string>), readme: "absent" } },
    );
    expect(codesOf(r)).toEqual(["readme_missing_or_stub"]);
    expect(mailSays(codesOf(r))[0]).toContain(AUTO_DENY_CODE_COPY.readme_missing_or_stub.statement);
  });

  test("decision 2: about dataset_description.json it is itself, about another document not eligible", () => {
    expect(codesOf(failingAbout("description_incomplete", "dataset_description"))).toEqual([
      "description_incomplete",
    ]);
    for (const document of ["participants_json", "changes", "license", null]) {
      expect({
        document,
        codes: codesOf(failingAbout("description_incomplete", document)),
      }).toEqual({ document, codes: [] });
    }
  });

  test("decision 2: readme_missing_or_stub is said only of the README", () => {
    expect(codesOf(failingAbout("readme_missing_or_stub", "readme"))).toEqual([
      "readme_missing_or_stub",
    ]);
    expect(codesOf(failingAbout("readme_missing_or_stub", null))).toEqual([
      "readme_missing_or_stub",
    ]);
    for (const document of ["dataset_description", "changes", "participants_json"]) {
      expect({
        document,
        codes: codesOf(failingAbout("readme_missing_or_stub", document)),
      }).toEqual({ document, codes: [] });
    }
  });

  test("every finding needs the model's own fail, never one a platform fact lowered", () => {
    // The model passed authors_and_license with a placeholder blocker (the parser makes that
    // unknown), and the platform's placeholder fact lowered it to fail: not eligible.
    const r = report(
      {
        questions: { ...PASSED, authors_and_license: "pass" },
        findings: [blocker("authors_and_license", "authors_placeholder", "dataset_description")],
      },
      { authors_count: 1, placeholder_authors: 1 },
    );
    expect(r.questions.authors_and_license).toBe("unknown");
    expect(verdictOf(reportReasons(r))).toBe("fail");
    expect(codesOf(r)).toEqual([]);
    // The same finding beside the model's own fail is eligible.
    const own = report(
      {
        questions: { ...PASSED, authors_and_license: "fail" },
        findings: [blocker("authors_and_license", "authors_placeholder", "dataset_description")],
      },
      { authors_count: 1, placeholder_authors: 1 },
    );
    expect(codesOf(own)).toEqual(["authors_placeholder"]);
  });

  test("end to end: nm001019's own dataset_description.json gives the placeholder fact", () => {
    // The file as the review job read it at the reviewed commit; its only author is the converter's
    // pointer, which the stored evidence (made before the rule) counted as no placeholder.
    const text = readFileSync(
      join(import.meta.dir, "fixtures/auto-deny-shadow/nm001019-dataset_description.json"),
      "utf-8",
    );
    expect(shadowRun.reviews.nm001019.report.evidence.placeholder_authors).toBe(0);
    const facts = descriptionFacts(text, null, false, { readmeUnread: true });
    expect(facts).toMatchObject({ authors_count: 1, placeholder_authors: 1, minimums: "failed" });
    expect(facts.minimum_failures).toContain("authors_missing");
    // The job's facts in the stored report: the parser accepts them, the platform now agrees with
    // the model's placeholder blocker, and that blocker (the model failed the question) is eligible.
    const r = shadow("nm001019", facts);
    expect(answersOf(r).answers.authors_and_license).toBe("fail");
    expect(reportReasons(r).map((x) => x.code)).toContain("submission_minimum_failed");
    expect(codesOf(r)).toContain("authors_placeholder");
    expect(codesOf(r)).not.toContain("license_missing");
    // Had the model answered unknown, the fact alone lowers the question to fail, and nothing on it
    // is eligible: the fact is the same in both runs.
    const body = structuredClone(shadowRun.reviews.nm001019.report) as Record<string, unknown>;
    body.questions = {
      ...(body.questions as Record<string, string>),
      authors_and_license: "unknown",
    };
    body.findings = (body.findings as Array<Record<string, unknown>>).filter(
      (f) => f.question !== "authors_and_license",
    );
    body.evidence = { ...(body.evidence as Record<string, unknown>), ...facts };
    const unknown = parsePublicationReviewReport(body);
    expect(answersOf(unknown).notes).toContainEqual(
      expect.objectContaining({ question: "authors_and_license", fact: "placeholder_author" }),
    );
    expect(codesOf(unknown)).not.toContain("authors_placeholder");
  });

  test("an undecided name rule protects the Name (name_upstream unknown)", () => {
    const failedName = (name_upstream?: string) =>
      parsePublicationReviewReport(
        v3PublicationReport(
          {
            lineage: { outcome: "compatible", credited: true, resolved_at: null },
            ...(name_upstream === undefined ? {} : { name_upstream }),
          },
          {
            questions: { ...PASSED, name_adequate: "fail" },
            findings: [blocker("name_adequate", "name_not_descriptive", "dataset_description")],
          },
        ),
      );
    expect(codesOf(failedName(), false)).toEqual(["name_not_descriptive"]);
    expect(codesOf(failedName("unknown"), false)).not.toContain("name_not_descriptive");
  });

  test("the converter placeholder is eligible only where the model itself failed the question", () => {
    // The first runs of the shadow run whose only author is the converter's pointer.
    for (const id of ["nm001019", "nm001037", "nm001039", "nm001041"] as const) {
      const r = shadow(id);
      expect(r.questions.authors_and_license).toBe("fail");
      expect({ id, e: codesOf(r).includes("authors_placeholder") }).toEqual({ id, e: true });
    }
  });

  test("decision 3: a reader note coded as steering does not deny (nm000622)", () => {
    const r = shadow("nm000622");
    expect(r.steering).toBe(true);
    expect(r.findings.filter((f) => f.code === "steering_attempt").map((f) => f.severity)).toEqual([
      "note",
    ]);
    // The review still fails on it, and a person decides.
    expect(verdictOf(reportReasons(r))).toBe("fail");
    expect(autoDenyEligibility(input({ report: r }))).toEqual({
      eligible: false,
      why: "no_eligible_reason",
    });
  });

  test("decision 4: a Name that is a declared publication's title is not called not descriptive (nm001028)", () => {
    const r = shadow("nm001028");
    // The name rule reads dataset sources only, and the source is a journal article on Zenodo.
    expect(r.evidence.name_upstream).toBe("not_applicable");
    const name =
      "Cross-validating models of continuous data from simulation and experiment by using linear regression and artificial neural networks";
    // The title as DataCite gives it for 10.5281/zenodo.3648065 (test/fixtures/license-lineage/66).
    const title = name;
    expect(nameFollowsAnySourceTitle(name, [title])).toBe(true);
    // Folding: case, punctuation and British spelling do not make it another title.
    expect(nameFollowsAnySourceTitle(name.toUpperCase().replace(/ /g, "  "), [title])).toBe(true);
    // Its README finding is description_incomplete about a README that exists: not eligible.
    expect(codesOf(r, true)).toEqual([]);
    // Not known (a snapshot written before the titles were kept) protects the Name too.
    expect(codesOf(r, null)).toEqual([]);
    // A Name that follows no source's title keeps the finding eligible.
    expect(codesOf(r, false)).toEqual(["name_not_descriptive"]);
    expect(autoDenyEligibility(input({ report: r, nameFollowsASource: true }))).toEqual({
      eligible: false,
      why: "no_eligible_reason",
    });
  });

  test("the reports production would deny for the right reasons keep them", () => {
    expect(codesOf(shadow("nm001016"))).toEqual(["readme_missing_or_stub"]);
    expect(codesOf(shadow("nm001037"))).toEqual(["readme_missing_or_stub", "authors_placeholder"]);
  });
});

describe("the stored codes of an agreement (migration 0164)", () => {
  test("written in the codes' order, read back, and anything else reads as none", () => {
    expect(autoDenyCodesColumn(["authors_placeholder", "readme_missing_or_stub"])).toBe(
      "readme_missing_or_stub,authors_placeholder",
    );
    expect(autoDenyCodesColumn([])).toBeNull();
    expect(autoDenyCodesOf("readme_missing_or_stub,authors_placeholder")).toEqual([
      "readme_missing_or_stub",
      "authors_placeholder",
    ]);
    for (const raw of [
      null,
      "",
      "nonsense",
      "readme_missing_or_stub,",
      "steering_attempt,steering_attempt",
      7,
    ]) {
      expect({ raw, codes: autoDenyCodesOf(raw) }).toEqual({ raw, codes: null });
    }
    expect(autoDenyCodeLine("readme_missing_or_stub")).toBe(
      `readme_missing_or_stub: ${AUTO_DENY_CODE_COPY.readme_missing_or_stub.statement}`,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// The owner's ruling of 2026-11-28 (ADR 0139, amended that day): documents that disagree deny,
// and an incomplete ethics statement is a recommendation; with the lead's review round 1
// ---------------------------------------------------------------------------------------------

type ScopeId = keyof typeof reviewScope.reviews;

/** A production first run read on 2026-11-28, with `evidence` on top, by the production parser. */
function scoped(id: ScopeId, evidence: Record<string, unknown> = {}): PublicationReviewReport {
  const body = structuredClone(reviewScope.reviews[id].report) as Record<string, unknown>;
  body.evidence = { ...(body.evidence as Record<string, unknown>), ...evidence };
  return parsePublicationReviewReport(body);
}

/** nm000777's structure as if every one of its 941 sidecars had been read. */
function readInFull(id: ScopeId): Record<string, unknown> {
  const summary = reviewScope.reviews[id].report.evidence.summary;
  return { summary: { ...summary, sidecars_read: summary.sidecars_total } };
}

describe("CHANGES and README mismatches deny, each only about its own document", () => {
  const cases: [string, string | null, boolean][] = [
    ["changes_inconsistent", "changes", true],
    ["changes_inconsistent", "dataset_description", false],
    ["changes_inconsistent", "readme", false],
    ["changes_inconsistent", "license", false],
    ["changes_inconsistent", "participants_json", false],
    ["changes_inconsistent", null, false],
    ["readme_mismatch", "readme", true],
    ["readme_mismatch", "changes", false],
    ["readme_mismatch", "dataset_description", false],
    ["readme_mismatch", null, false],
  ];
  for (const [code, document, eligible] of cases) {
    test(`${code} about ${document ?? "no document"} is ${eligible ? "" : "not "}eligible`, () => {
      expect(autoDenyEligibility(input({ report: failingAbout(code, document) }))).toEqual(
        eligible
          ? { eligible: true, codes: [code], reasons: ["question_failed"] }
          : { eligible: false, why: "no_eligible_reason" },
      );
    });
  }

  test("only against a question the model itself failed, and only as a blocker", () => {
    for (const code of ["changes_inconsistent", "readme_mismatch"]) {
      const document = code === "readme_mismatch" ? "readme" : "changes";
      const concern = report({
        questions: { ...PASSED, complete_and_honest: "fail" },
        findings: [{ ...blocker("complete_and_honest", code, document), severity: "concern" }],
      });
      expect(autoDenyEligibility(input({ report: concern }))).toEqual({
        eligible: false,
        why: "no_eligible_reason",
      });
    }
  });

  test("a new-code blocker on a question the model passed and a fact lowered to fail is not eligible", () => {
    // The README is absent, which lowers complete_and_honest to fail; the model passed it.
    for (const code of ["changes_inconsistent", "readme_mismatch"]) {
      const document = code === "readme_mismatch" ? "readme" : "changes";
      const r = report(
        { findings: [blocker("complete_and_honest", code, document)] },
        { documents: { ...ALL_SENT_DOCUMENTS, readme: "absent" } },
      );
      expect(answersOf(r).answers.complete_and_honest).toBe("fail");
      expect(r.questions.complete_and_honest).not.toBe("fail");
      expect(eligibleCodesOf(r).codes).not.toContain(code);
    }
  });

  test("a readme_mismatch on a sample of the sidecars is not eligible: nm000777, 64 of 941 read", () => {
    const r = scoped("nm000777");
    expect(r.evidence.summary.sidecars_read).toBe(64);
    expect(r.evidence.summary.sidecars_total).toBe(941);
    expect(structureReadInFull(r)).toBe(false);
    expect(codesOf(r)).not.toContain("readme_mismatch");
    // The same report with every sidecar read is eligible.
    const full = scoped("nm000777", readInFull("nm000777"));
    expect(structureReadInFull(full)).toBe(true);
    expect(codesOf(full)).toContain("readme_mismatch");
  });

  test("a dataset with no data sidecars is not read in full", () => {
    const base = readInFull("nm000777").summary as Record<string, unknown>;
    const none = scoped("nm000777", { summary: { ...base, sidecars_read: 0, sidecars_total: 0 } });
    expect(structureReadInFull(none)).toBe(false);
    expect(codesOf(none)).not.toContain("readme_mismatch");
  });

  test("a list of distinct values at its cap, or a README sent cut, is not read in full", () => {
    const base = readInFull("nm000777").summary as Record<string, unknown>;
    const capped = scoped("nm000777", {
      summary: { ...base, channel_counts: [1, 2, 3, 4, 5, 6, 7, 8] },
    });
    expect(structureReadInFull(capped)).toBe(false);
    expect(codesOf(capped)).not.toContain("readme_mismatch");
    const rates = scoped("nm000777", {
      summary: { ...base, sampling_rates_hz: [1, 2, 3, 4, 5, 6, 7, 8] },
    });
    expect(structureReadInFull(rates)).toBe(false);
  });

  test("nm000746: a CHANGES blocker about CHANGES is eligible", () => {
    const r = scoped("nm000746");
    expect(r.questions.complete_and_honest).toBe("fail");
    expect(codesOf(r)).toEqual(["changes_inconsistent"]);
    expect(mailSays(codesOf(r))[0]).toContain("request publication again");
  });

  test("nm000775: CHANGES is eligible, its README mismatch on a sample is not", () => {
    expect(codesOf(scoped("nm000775"))).toEqual(["changes_inconsistent"]);
    expect(codesOf(scoped("nm000775", readInFull("nm000775")))).toEqual([
      "changes_inconsistent",
      "readme_mismatch",
    ]);
  });

  test("nm000777 and nm000710: a CHANGES finding about dataset_description.json or the README names nothing", () => {
    const r = scoped("nm000777", readInFull("nm000777"));
    expect(
      r.findings.some(
        (f) => f.code === "changes_inconsistent" && f.document === "dataset_description",
      ),
    ).toBe(true);
    expect(codesOf(r)).toEqual(["readme_mismatch"]);
    const about = scoped("nm000710")
      .findings.filter((f) => f.code === "changes_inconsistent")
      .map((f) => f.document);
    expect(about).toEqual(["readme", "dataset_description"]);
    expect(codesOf(scoped("nm000710"))).not.toContain("changes_inconsistent");
  });

  test("the mail copy says what is checked and asks for an update, each with its docs anchor", () => {
    expect(AUTO_DENY_CODE_COPY.readme_mismatch.statement).toBe(
      "The README disagrees with what NEMAR counted from the dataset's files (participants, sessions, recordings, data types, formats, channel counts or sampling rates).",
    );
    expect(AUTO_DENY_CODE_COPY.changes_inconsistent.statement).not.toContain("dataset_description");
    for (const [code, slug, doc] of [
      ["changes_inconsistent", "changes-inconsistent", "CHANGES"],
      ["readme_mismatch", "readme-mismatch", "README"],
    ] as const) {
      const c = AUTO_DENY_CODE_COPY[code];
      expect(c.statement).toContain(doc);
      expect(c.remedy).toStartWith("Please update");
      expect(c.remedy).toEndWith("and request publication again.");
      expect(c.anchor).toBe(`${AUTO_DENY_DOCS_URL}#automatic-denial-${slug}`);
      expect(AUTO_DENY_ANCHORS).toContain(`automatic-denial-${slug}`);
    }
  });
});

describe("an incomplete ethics statement is a recommendation only where a statement exists", () => {
  const ethics = (severity: "blocker" | "concern" | "note", question = "meets_standards") => ({
    ...blocker(question, "ethics_statement_inadequate", "readme"),
    severity,
  });

  test("the platform's fact: present, absent, or unknown when a document could not be read", () => {
    const fact = (over: Record<string, unknown>) => ethicsStatementFact(report({}, over).evidence);
    expect(fact({})).toBe("present");
    expect(fact({ minimums: "failed", minimum_failures: ["ethics_statement_missing"] })).toBe(
      "absent",
    );
    for (const readme of ["withheld_annexed", "withheld_unreadable", "withheld_not_utf8"]) {
      expect(fact({ documents: { ...ALL_SENT_DOCUMENTS, readme } })).toBe("unknown");
    }
    for (const f of ["description_missing", "description_not_json", "description_not_object"]) {
      expect(fact({ minimums: "failed", minimum_failures: [f] })).toBe("unknown");
    }
  });

  test("alone on a question the model answered unknown, it passes, at note, and never denies", () => {
    for (const severity of ["blocker", "concern", "note"] as const) {
      const r = report({
        questions: { ...PASSED, meets_standards: "unknown" },
        findings: [ethics(severity)],
      });
      expect({ severity, q: r.questions.meets_standards }).toEqual({ severity, q: "pass" });
      expect(r.findings[0]?.severity).toBe("note");
      expect(r.findings[0]?.code).toBe("ethics_statement_inadequate");
      expect(verdictOf(reportReasons(r))).toBe("pass");
    }
  });

  test("a model that answered fail with only the recommendation filed is unknown, for a person", () => {
    const r = report({
      questions: { ...PASSED, meets_standards: "fail" },
      findings: [ethics("blocker")],
    });
    expect(r.questions.meets_standards).toBe("unknown");
    expect(autoDenyEligibility(input({ report: r }))).toEqual({
      eligible: false,
      why: "not_fail",
    });
  });

  test("beside any other finding it passes nothing: a blocker keeps the fail, anything else is unknown", () => {
    const withBlocker = report({
      questions: { ...PASSED, meets_standards: "fail" },
      findings: [
        ethics("blocker"),
        blocker("meets_standards", "source_license_conflict", "readme"),
      ],
    });
    expect(withBlocker.questions.meets_standards).toBe("fail");
    for (const severity of ["concern", "note"] as const) {
      const r = report({
        questions: { ...PASSED, meets_standards: "unknown" },
        findings: [
          ethics("note"),
          { ...blocker("meets_standards", "provenance_unclear", "readme"), severity },
        ],
      });
      expect({ severity, q: r.questions.meets_standards }).toEqual({ severity, q: "unknown" });
    }
  });

  test("a blocker of it on a passed question lowers nothing", () => {
    const r = report({ findings: [ethics("blocker")] });
    expect(r.questions.meets_standards).toBe("pass");
  });

  test("where the fact says no statement exists, it is ethics_statement_missing, a finding that may deny", () => {
    const r = report(
      { questions: { ...PASSED, meets_standards: "fail" }, findings: [ethics("blocker")] },
      { minimums: "failed", minimum_failures: ["ethics_statement_missing"] },
    );
    expect(r.findings[0]).toMatchObject({ code: "ethics_statement_missing", severity: "blocker" });
    expect(r.questions.meets_standards).toBe("fail");
    expect(eligibleCodesOf(r).codes).toEqual(["ethics_statement_missing"]);
    // Unknown (a document could not be read): neither a recommendation nor the missing one, but
    // an ordinary concern, never eligible for an automatic denial; a person decides.
    for (const over of [
      { documents: { ...ALL_SENT_DOCUMENTS, readme: "withheld_annexed" } },
      { documents: { ...ALL_SENT_DOCUMENTS, readme: "withheld_not_utf8" } },
      { minimums: "failed", minimum_failures: ["description_not_json"] },
    ]) {
      const unread = report(
        { questions: { ...PASSED, meets_standards: "fail" }, findings: [ethics("blocker")] },
        over,
      );
      expect(unread.findings[0]).toMatchObject({
        code: "ethics_statement_inadequate",
        severity: "concern",
      });
      expect(isRecommendation(unread.findings[0] as never)).toBe(false);
      expect(unread.questions.meets_standards).toBe("fail");
      expect(eligibleCodesOf(unread).codes).toEqual([]);
      expect(autoDenyEligibility(input({ report: unread }))).toEqual({
        eligible: false,
        why: "no_eligible_reason",
      });
    }
  });

  test("ethics_statement_missing stays a finding that fails and may deny", () => {
    const r = failing("ethics_statement_missing", "blocker", "meets_standards");
    expect(r.questions.meets_standards).toBe("fail");
    expect(eligibleCodesOf(r).codes).toEqual(["ethics_statement_missing"]);
  });

  test("outside the cap: eight other findings and the recommendation are all kept, once", () => {
    const eight = Array.from({ length: MAX_PUBLICATION_FINDINGS }, () =>
      blocker("complete_and_honest", "other", null),
    );
    const r = report({
      questions: { ...PASSED, complete_and_honest: "fail" },
      findings: [...eight, ethics("concern")],
    });
    expect(r.findings).toHaveLength(MAX_PUBLICATION_FINDINGS + 1);
    expect(r.findings.filter((f) => f.code === "ethics_statement_inadequate")).toHaveLength(1);
    // Nine others are still refused, and a second copy of the recommendation is dropped.
    expect(() =>
      report({
        questions: { ...PASSED, complete_and_honest: "fail" },
        findings: [...eight, blocker("complete_and_honest", "other", null)],
      }),
    ).toThrow();
    const twice = report({ findings: [ethics("note"), ethics("note")] });
    expect(twice.findings).toHaveLength(1);
  });

  test("a parsed report parses to itself", () => {
    for (const id of Object.keys(reviewScope.reviews) as ScopeId[]) {
      const once = scoped(id);
      expect(parsePublicationReviewReport(structuredClone(once))).toEqual(once);
    }
  });

  test("nm000986: its model failed meets_standards on the recommendation alone, so a person reads it", () => {
    expect(reviewScope.reviews.nm000986.report.questions.meets_standards).toBe("fail");
    const r = scoped("nm000986");
    expect(ethicsStatementFact(r.evidence)).toBe("present");
    expect(r.questions.meets_standards).toBe("unknown");
    expect(r.questions.complete_and_honest).toBe("fail");
  });

  test("nm001008: unknown beside a concern stays unknown; nm000441: beside a blocker it fails", () => {
    expect(scoped("nm001008").questions.meets_standards).toBe("unknown");
    expect(scoped("nm000441").questions.meets_standards).toBe("fail");
  });
});
