/**
 * What each run of an automatic denial found, shown to the administrator (ADR 0139, decision 1;
 * ADR 0142, decision 4): the decision card's `auto_deny.confirm` and `first_*` fields, built by the
 * Worker's real builder from reports the production parser accepts, the two lines `nemar admin
 * dataset publish show` prints under the automatic-denial line, and the same two lines on a
 * `publish next` card for a `disagreed` request only.
 *
 * Both runs failed in production and still `disagreed`: the confirming run named no eligible code
 * in common with the first, and an administrator could not see why. The agreement rule is not
 * changed here: a test pins that `confirmationOf` still refuses these two runs, and that the
 * card's codes are the ones `eligibleCodesOf` finds.
 *
 * The first run's report is the production shadow run's nm001028 (`test/fixtures/auto-deny-shadow/`),
 * and the confirming run's is a Sonnet report of the same shape.
 *
 * Mutation checks (each applied alone, run, and restored from a copy; each turned a named test red):
 *  - `confirmingRunOf` reading the first run's report for the confirming run's codes ("the
 *    confirming run's codes are its own");
 *  - `findingCodesOf` keeping a note ("no note is on the card");
 *  - the name context hardcoded to `false` in `confirmingRunOf` ("the name context is the denial's");
 *  - `cardLines` printing the lines for every state ("any other state, even with a confirming run
 *    on the card, shows nothing": publish next shows the two lines for disagreed only).
 *
 * CI TIER: unit-pure. Pure: no database, no network, no spawn.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import {
  type ConfirmingFacts,
  buildDecisionCard,
  confirmingRunOf,
  findingCodesOf,
} from "../backend/src/services/decision-card";
import { evidenceFor, goodPublicationReport } from "../backend/test/helpers/publication-review";
import type { PublicationReviewDetail } from "../shared/contract/publication-review-admin";
import {
  CONFIRMING_EFFORT,
  CONFIRMING_MODEL,
  confirmationOf,
  eligibleCodesOf,
} from "../shared/publication-auto-deny";
import {
  PUBLICATION_PROMPT_VERSION,
  type PublicationReviewReport,
  REVIEW_INPUTS,
  parsePublicationReviewReport,
} from "../shared/publication-review";
import { confirmingRunLines, decisionCardLines } from "../src/lib/decision-card-display";
import { cardLines, yAnswer } from "../src/lib/publication-review-next";
import shadowRun from "./fixtures/auto-deny-shadow/shadow-2026-11-28.json";
import { GATE_CLEAR, SNAPSHOT, detailOf, reasonView } from "./helpers/decision-card-fixtures";
import { row } from "./helpers/review-fixtures";

let colors: typeof chalk.level;
beforeAll(() => {
  colors = chalk.level;
  chalk.level = 0;
});
afterAll(() => {
  chalk.level = colors;
});

const DIGEST = "ab".repeat(32);
const ABSENT_INPUTS = Object.fromEntries(REVIEW_INPUTS.map((i) => [i, "absent"]));
const NOTE_TEXT = "The model's own words about the README, which the card never carries.";

const PASSED = {
  complete_and_honest: "pass",
  meets_standards: "pass",
  authors_and_license: "pass",
  name_adequate: "pass",
} as const;

type Finding = { question: string; severity: string; code: string; document: string | null };

/** A version-2 report the production parser accepts, on the confirming model when asked. */
function report(
  questions: Record<string, string>,
  findings: Finding[],
  confirming = false,
): PublicationReviewReport {
  const model = confirming ? CONFIRMING_MODEL : "claude-haiku-5-5";
  const effort = confirming ? CONFIRMING_EFFORT : "high";
  const body = goodPublicationReport({
    v: 2,
    model,
    evidence: { ...evidenceFor(), inputs: ABSENT_INPUTS, lineage: null },
    note_answer: "not_asked",
    record: {
      prompt_version: PUBLICATION_PROMPT_VERSION,
      models: [{ model, effort }],
      input_digest: DIGEST,
      resolver_version: null,
      enrichment_source: null,
    },
    questions: { ...PASSED, ...questions },
    findings: findings.map((f) => ({ ...f, note: NOTE_TEXT })),
  });
  return parsePublicationReviewReport(body, confirming ? { models: [CONFIRMING_MODEL] } : {});
}

const blocker = (code: string, document: string | null, question = "complete_and_honest") => ({
  question,
  severity: "blocker",
  code,
  document,
});
const concern = (code: string, document: string | null, question = "complete_and_honest") => ({
  question,
  severity: "concern",
  code,
  document,
});

/** The first run: it fails on CHANGES alone (a blocker the denial may name). */
const FIRST = report({ complete_and_honest: "fail" }, [
  blocker("changes_inconsistent", "changes"),
  concern("provenance_unclear", "readme", "meets_standards"),
]);

/** The confirming run: it fails too, on the README, and files a mismatch only as a concern. */
const CONFIRM = report(
  { complete_and_honest: "fail" },
  [blocker("readme_missing_or_stub", "readme"), concern("readme_mismatch", "readme")],
  true,
);

const FACTS: ConfirmingFacts = {
  firstVerdict: "fail",
  firstReport: FIRST,
  confirm: { id: 12, state: "reported", verdict: "fail", report: CONFIRM },
  nameFollowsASource: false,
};

/** A detail with a decision card of `state`, over `facts`. */
function detail(
  state: string,
  facts: ConfirmingFacts | null,
  codes: string | null = null,
): PublicationReviewDetail {
  const base = detailOf(
    { reasons: [reasonView("question_failed")], outcome: "fail" },
    { version: "1.0.2" },
    {
      stored_verdict: "fail",
      questions: { ...PASSED, complete_and_honest: "fail" },
      findings: [
        {
          question: "complete_and_honest",
          severity: "blocker",
          code: "changes_inconsistent",
          label: "changes_inconsistent",
          document: "changes",
          document_label: "CHANGES",
          note: NOTE_TEXT,
        },
      ],
    },
  );
  return {
    ...base,
    decision_card: buildDecisionCard({
      detail: base,
      freshCovered: false,
      gate: GATE_CLEAR,
      autoDenyState: state,
      autoDenyCodes: codes,
      confirming: facts,
      snapshot: SNAPSHOT,
      current: null,
      freshLineage: null,
    }),
  };
}

describe("the confirming run on the decision card", () => {
  test("a disagreed first run carries both runs' verdicts, codes, answers and findings", () => {
    const auto = detail("disagreed", FACTS).decision_card?.auto_deny;
    expect(auto?.state).toBe("disagreed");
    expect(auto?.first_verdict).toBe("fail");
    expect(auto?.first_eligible_codes).toEqual(["changes_inconsistent"]);
    expect(auto?.first_finding_codes).toEqual([
      { code: "changes_inconsistent", question: "complete_and_honest", document: "changes" },
      { code: "provenance_unclear", question: "meets_standards", document: "readme" },
    ]);
    expect(auto?.confirm).toEqual({
      review_id: 12,
      state: "reported",
      verdict: "fail",
      questions: { ...PASSED, complete_and_honest: "fail" },
      eligible_codes: ["readme_missing_or_stub"],
      finding_codes: [
        { code: "readme_missing_or_stub", question: "complete_and_honest", document: "readme" },
        { code: "readme_mismatch", question: "complete_and_honest", document: "readme" },
      ],
    });
  });

  test("the card's codes are the ones eligibleCodesOf finds, and the agreement rule still refuses these runs", () => {
    const context = { nameFollowsASource: false };
    const first = eligibleCodesOf(FIRST, context);
    const confirm = eligibleCodesOf(CONFIRM, context);
    const card = detail("disagreed", FACTS).decision_card?.auto_deny;
    expect(card?.first_eligible_codes).toEqual(first.codes);
    expect(card?.confirm?.eligible_codes).toEqual(confirm.codes);
    const side = (eligibility: ReturnType<typeof eligibleCodesOf>) => ({
      eligibility: { eligible: true as const, ...eligibility },
      inputDigest: DIGEST,
      promptVersion: PUBLICATION_PROMPT_VERSION,
    });
    expect(confirmationOf(side(first), side(confirm))).toEqual({ agrees: false });
  });

  test("the confirming run's codes are its own, never the first run's", () => {
    const swapped = confirmingRunOf({
      ...FACTS,
      firstReport: CONFIRM,
      confirm: { ...FACTS.confirm, report: FIRST },
    });
    expect(swapped.confirm.eligible_codes).toEqual(["changes_inconsistent"]);
    expect(swapped.first_eligible_codes).toEqual(["readme_missing_or_stub"]);
  });

  test("no note is in the automatic denial, in either run's findings or anywhere else", () => {
    // The question list keeps its own labeled note, as before; the automatic denial has none.
    const text = JSON.stringify(detail("disagreed", FACTS).decision_card?.auto_deny);
    expect(text).not.toContain(NOTE_TEXT);
    for (const f of findingCodesOf(CONFIRM)) {
      expect(Object.keys(f).sort()).toEqual(["code", "document", "question"]);
    }
  });

  test("a recommendation is not a finding code, and a repeated finding is listed once", () => {
    const r = report({ meets_standards: "fail" }, [
      blocker("readme_missing_or_stub", "readme", "meets_standards"),
      blocker("readme_missing_or_stub", "readme", "meets_standards"),
      {
        question: "meets_standards",
        severity: "note",
        code: "ethics_statement_inadequate",
        document: "readme",
      },
      { question: "meets_standards", severity: "note", code: "other", document: null },
    ]);
    expect(findingCodesOf(r)).toEqual([
      { code: "readme_missing_or_stub", question: "meets_standards", document: "readme" },
    ]);
    expect(findingCodesOf(null)).toEqual([]);
  });

  test("a confirming run that did not report has a state and no codes", () => {
    const pending = detail("disagreed", {
      ...FACTS,
      confirm: { id: 12, state: "errored", verdict: null, report: null },
    }).decision_card?.auto_deny;
    expect(pending?.confirm).toEqual({
      review_id: 12,
      state: "errored",
      verdict: null,
      questions: {},
      eligible_codes: [],
      finding_codes: [],
    });
  });

  test("the model's own answers are shown, not the platform's lowered ones", () => {
    const unknown = report({ complete_and_honest: "unknown", meets_standards: "fail" }, [], true);
    const run = confirmingRunOf({
      ...FACTS,
      confirm: { id: 12, state: "reported", verdict: "fail", report: unknown },
    });
    expect(run.confirm.questions).toEqual({
      ...PASSED,
      complete_and_honest: "unknown",
      meets_standards: "fail",
    });
  });

  test("the name context is the denial's: name_not_descriptive is eligible only while nameFollowsASource is false", () => {
    const naming = report(
      { name_adequate: "fail" },
      [blocker("name_not_descriptive", "dataset_description", "name_adequate")],
      true,
    );
    expect(naming.evidence.name_upstream).not.toBe("unknown");
    const codesFor = (nameFollowsASource: boolean | null) => {
      const run = confirmingRunOf({
        ...FACTS,
        firstReport: naming,
        confirm: { id: 12, state: "reported", verdict: "fail", report: naming },
        nameFollowsASource,
      });
      expect(run.confirm.eligible_codes).toEqual(run.first_eligible_codes);
      return run.first_eligible_codes;
    };
    expect(codesFor(false)).toEqual(["name_not_descriptive"]);
    // Not knowing, and a Name that follows a source's title, both protect the Name.
    expect(codesFor(null)).toEqual([]);
    expect(codesFor(true)).toEqual([]);
    // The finding itself stays listed whatever the context says.
    expect(findingCodesOf(naming).map((f) => f.code)).toEqual(["name_not_descriptive"]);
  });

  test("only a card with a confirming run has the fields; no automatic denial has none", () => {
    expect(detail("disagreed", null).decision_card?.auto_deny).not.toHaveProperty("confirm");
    expect(detail("disagreed", null).decision_card?.auto_deny).not.toHaveProperty(
      "first_eligible_codes",
    );
    expect(detail("none", FACTS).decision_card?.auto_deny).toBeNull();
  });

  test("the agreed codes and the mail's sentences are unchanged beside the new fields", () => {
    const auto = detail("would_deny", FACTS, "readme_missing_or_stub").decision_card?.auto_deny;
    expect(auto?.codes).toEqual(["readme_missing_or_stub"]);
    expect(auto?.reasons).toHaveLength(1);
  });

  test("the first run's real shadow report reads the same through the card (nm001028)", () => {
    const body = structuredClone(shadowRun.reviews.nm001028.report) as Record<string, unknown>;
    const first = parsePublicationReviewReport(body);
    const run = confirmingRunOf({ ...FACTS, firstReport: first });
    expect(run.first_eligible_codes).toEqual(
      eligibleCodesOf(first, { nameFollowsASource: false }).codes,
    );
    expect(run.first_finding_codes.map((f) => f.code)).toContain("description_incomplete");
    expect(run.first_finding_codes.map((f) => f.code)).not.toContain("other");
    expect(run.first_finding_codes.map((f) => f.code)).not.toContain("evidence_incomplete");
  });
});

describe("publish show prints one line per run under the automatic-denial line", () => {
  test("the owner's layout, to the character", () => {
    const lines = decisionCardLines(detail("disagreed", FACTS).decision_card);
    const at = lines.findIndex((l) => l.startsWith("  Automatic denial:"));
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1)).toEqual([
      "    first: fail · eligible changes_inconsistent(CHANGES) · also provenance_unclear(README)",
      "    confirming: fail · eligible readme_missing_or_stub(README) · also readme_mismatch(README)",
    ]);
  });

  test("a run with nothing eligible says so, and one that did not report says no report", () => {
    const none = report({ complete_and_honest: "pass" }, [], true);
    const lines = confirmingRunLines(
      detail("disagreed", {
        ...FACTS,
        confirm: { id: 12, state: "reported", verdict: "pass", report: none },
      }).decision_card?.auto_deny,
    );
    expect(lines[1]).toBe("confirming: pass · eligible none");
    const errored = confirmingRunLines(
      detail("disagreed", {
        ...FACTS,
        confirm: { id: 12, state: "errored", verdict: null, report: null },
      }).decision_card?.auto_deny,
    );
    expect(errored[1]).toBe("confirming: errored, no report");
  });

  test("a card without a confirming run prints no run lines", () => {
    expect(confirmingRunLines(detail("disagreed", null).decision_card?.auto_deny)).toEqual([]);
    expect(confirmingRunLines(null)).toEqual([]);
    expect(confirmingRunLines("x")).toEqual([]);
    expect(confirmingRunLines({ state: "disagreed", confirm: "x" })).toEqual([]);
  });

  test("a pipe gets semicolons, and hostile text is reduced to plain text", () => {
    const auto = detail("disagreed", FACTS).decision_card?.auto_deny;
    expect(confirmingRunLines(auto, false)[0]).toBe(
      "first: fail; eligible changes_inconsistent(CHANGES); also provenance_unclear(README)",
    );
    const ESC = String.fromCharCode(0x1b);
    const hostile = confirmingRunLines({
      confirm: {
        state: "reported",
        verdict: `fail${ESC}[31m`,
        eligible_codes: [`x${ESC}[2J`],
        finding_codes: [{ code: `y${ESC}[2J`, document: "readme" }],
      },
    });
    expect(hostile[1]).not.toContain(ESC);
  });
});

describe("publish next shows the two lines for a disagreed request only", () => {
  const rowOf = () =>
    row({
      dataset_id: "nm000460",
      requested_by_username: "alice",
      requested_at: "2026-10-12 09:14:03",
    });
  const render = (d: PublicationReviewDetail, unicode = true) => {
    const read = { kind: "detail" as const, detail: d };
    return cardLines({
      position: 1,
      total: 1,
      row: rowOf(),
      read,
      answer: yAnswer("nm000460", read, false, false),
      force: false,
      now: Date.parse("2026-10-14T09:14:03Z"),
      unicode,
    });
  };

  test("disagreed: the header and the two lines", () => {
    const lines = render(detail("disagreed", FACTS));
    const at = lines.indexOf("  Automatic denial: the two runs disagreed");
    expect(at).toBeGreaterThan(-1);
    expect(lines.slice(at + 1, at + 3)).toEqual([
      "    first: fail · eligible changes_inconsistent(CHANGES) · also provenance_unclear(README)",
      "    confirming: fail · eligible readme_missing_or_stub(README) · also readme_mismatch(README)",
    ]);
  });

  test("any other state, even with a confirming run on the card, shows nothing", () => {
    for (const state of ["would_deny", "denied", "capped", "not_eligible", "confirm_failed"]) {
      const text = render(detail(state, FACTS)).join("\n");
      expect(text, state).not.toContain("first:");
      expect(text, state).not.toContain("confirming:");
    }
    expect(render(detail("disagreed", null)).join("\n")).not.toContain("confirming:");
  });

  test("without a terminal the lines are ASCII", () => {
    const text = render(detail("disagreed", FACTS), false).join("\n");
    expect(text).toContain("first: fail; eligible changes_inconsistent(CHANGES)");
    expect(text).not.toMatch(/[^\n\x20-\x7e]/);
  });
});

describe("the confirming run is the administrator's alone", () => {
  /** Every source file under `dir`, as text. */
  function sources(dir: string): Array<{ path: string; text: string }> {
    const out: Array<{ path: string; text: string }> = [];
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) out.push(...sources(path));
      else if (name.endsWith(".ts")) out.push({ path, text: readFileSync(path, "utf8") });
    }
    return out;
  }

  test("only the admin review route builds a card, so no mail or public route can carry it", () => {
    const callers = sources(join(import.meta.dir, "..", "backend", "src"))
      .filter(
        (f) =>
          /\b(decisionCardFor|buildDecisionCard|confirmingRunOf)\b/.test(f.text) &&
          !/services\/decision-card(-inputs)?\.ts$/.test(f.path),
      )
      .map((f) => f.path.split("backend/src/")[1]);
    expect(callers).toEqual(["routes/admin/publication-review.ts"]);
  });

  test("the depositor's mail is built from the agreed codes, not from either run's findings", () => {
    const mail = readFileSync(
      join(import.meta.dir, "..", "backend", "src", "services", "email.ts"),
      "utf8",
    );
    expect(mail).not.toMatch(/first_eligible_codes|first_finding_codes|finding_codes|\.confirm\b/);
  });
});
