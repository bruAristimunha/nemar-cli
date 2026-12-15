/**
 * The publication review's widened inputs, job side (ADR 0139, decisions 5, 6, 7 and 9; epic #2182,
 * card B4): the pre-send scan of each section, the fences the model reads them in, the input digest,
 * and what the lineage and the note's answer can do to a verdict.
 *
 * Everything here is the production code over inputs bodies in the shape the Worker serves
 * (`helpers/review-inputs.ts`): the real pre-send module, the real prompt builder, the real report
 * parser and the real reasons. Nothing is mocked; the one network piece, the job's fetch of the
 * inputs, is driven against a local `Bun.serve` that answers the way the Worker's route does.
 */

import { describe, expect, test } from "bun:test";
import {
  confirmingCallOf,
  fetchPublicationReviewInputs,
  runPublicationReview,
} from "../scripts/ci/publication-review";
import { evidenceFromDocuments } from "../scripts/ci/publication-review-evidence";
import { isInputCleared, presendInputs } from "../scripts/ci/publication-review-presend";
import {
  assemblePublicationReport,
  buildPublicationReviewMessages,
  publicationInputDigest,
} from "../scripts/ci/publication-review-prompt";
import { LINEAGE_OUTCOMES } from "../shared/license-lineage";
import { AUTO_DENY_REASON_CODES } from "../shared/publication-auto-deny";
import {
  LINEAGE_UNCONFIRMED_OUTCOMES,
  type LiveFacts,
  PREVIOUS_DENIAL_SENDABLE,
  PUBLICATION_REPORT_VERSION,
  type PublicationReviewEvidence,
  REASONS,
  REASON_CODES,
  REVIEW_INPUTS,
  type RawDocument,
  type ReviewDocument,
  type ReviewInputsBody,
  ReviewInputsError,
  answersOf,
  lineageCredited,
  parsePublicationReviewEvidence,
  parsePublicationReviewReport,
  parseReviewInputs,
  previousDenialReasonsOf,
  reasonStatement,
  reasonsOf,
  reportReasons,
  reportShowedNote,
  reproducibilityOf,
  storedVerdictWithPermission,
  verdictOf,
  withNoteStanding,
} from "../shared/publication-review";
import { emptyInputs, fullInputs } from "./helpers/review-inputs";

const NONCE = "0123456789abcdef0123456789abcdef";
const HEAD = "a".repeat(40);

const present = (text: string, name: string): RawDocument => ({ name, state: "present", text });
const DOCS: Record<ReviewDocument, RawDocument> = {
  readme: present(
    "# Resting EEG\nSixty-four channel EEG at rest, eyes open and closed.\n",
    "README.md",
  ),
  dataset_description: present(
    JSON.stringify({
      Name: "Resting-state EEG in healthy adults",
      Version: "1.0.0",
      BIDSVersion: "1.9.0",
      License: "CC-BY-4.0",
      Authors: ["Lab of Example Studies"],
      EthicsApprovals: ["Approved by an institutional review board, protocol 2026-001"],
    }),
    "dataset_description.json",
  ),
  changes: present("1.0.0 2026-11-01\n  - Initial release.\n", "CHANGES"),
  license: present("Creative Commons Attribution 4.0\n", "LICENSE"),
  participants_json: { name: "participants.json", state: "absent", text: null },
};

const SUMMARY = {
  subjects: 30,
  sessions: 0,
  recordings: 30,
  datatypes: ["eeg" as const],
  formats: { ".edf": 30 },
  has_derivatives: false,
  has_sourcedata: false,
  has_code: false,
  sampling_rates_hz: [512],
  channel_counts: [64],
  sidecars_read: 30,
  sidecars_total: 30,
};

/** The evidence and cleared text the job would build for `body`. */
function build(body: ReviewInputsBody) {
  const presend = presendInputs(body);
  return evidenceFromDocuments(DOCS, {
    head: HEAD,
    anonymous: false,
    tagsText: "",
    bidsRuns: JSON.stringify({
      workflow_runs: [{ head_sha: HEAD, status: "completed", conclusion: "success" }],
    }),
    summary: SUMMARY,
    inputs: {
      presend,
      lineage: {
        outcome: body.lineage.outcome,
        credited: lineageCredited(body.lineage.sources),
        resolved_at: body.lineage.resolved_at,
      },
    },
  });
}

/** The user message the model would be sent for `body`. */
function userOf(body: ReviewInputsBody): string {
  const { facts, cleared, clearedInputs, license } = build(body);
  return buildPublicationReviewMessages({ facts, cleared, clearedInputs, license, nonce: NONCE })
    .user;
}

const ALL_PASS = {
  complete_and_honest: "pass",
  meets_standards: "pass",
  authors_and_license: "pass",
  name_adequate: "pass",
};

/** A report the job would assemble for `body` from a model that passed every question. */
function reportOf(body: ReviewInputsBody, over: Record<string, unknown> = {}) {
  const { facts } = build(body);
  return assemblePublicationReport(
    { questions: ALL_PASS, findings: [], summary: "A dataset.", steering: false, ...over },
    facts,
  );
}

describe("each new section is fenced and scanned", () => {
  test("every section of a clean body is cleared, registered and sent in its own fence", () => {
    const body = fullInputs();
    const r = presendInputs(body);
    for (const i of REVIEW_INPUTS) {
      expect({ i, state: r.states[i] }).toEqual({ i, state: "sent" });
      expect(isInputCleared(i, r.cleared[i])).toBe(true);
      // Registered under its own name: a section's text is not cleared as any other.
      for (const other of REVIEW_INPUTS) {
        if (other !== i) expect(isInputCleared(other, r.cleared[i])).toBe(false);
      }
    }
    const user = userOf(body);
    for (const i of REVIEW_INPUTS) expect(user).toContain(`<untrusted-${NONCE} kind="${i}">`);
    expect(user).toContain("We expanded the README");
    // The facts tell the model each section's state in the documents' four words.
    expect(user).toContain('"metadata": {');
  });

  test("an empty body sends no section, and the facts say each is absent", () => {
    const r = presendInputs(emptyInputs());
    for (const i of REVIEW_INPUTS) expect(r.states[i]).toBe("absent");
    expect(r.cleared).toEqual({});
    const user = userOf(emptyInputs());
    for (const i of REVIEW_INPUTS) expect(user).not.toContain(`kind="${i}"`);
  });

  test("each section is cut to its own budget, and the cut is a fact", () => {
    const long = "word ".repeat(1000);
    const body = fullInputs({ resubmission_note: long });
    const r = presendInputs(body);
    expect(r.states.resubmission_note).toBe("sent_cut");
    expect((r.cleared.resubmission_note ?? "").length).toBeLessThanOrEqual(
      2_000 + "\n[cut]".length,
    );
  });

  test("the prompt builder refuses a section the pre-send module did not clear", () => {
    const { facts, cleared, clearedInputs, license } = build(fullInputs());
    const forged = { ...clearedInputs, resubmission_note: clearedInputs.lineage };
    expect(() =>
      buildPublicationReviewMessages({
        facts,
        cleared,
        clearedInputs: forged,
        license,
        nonce: NONCE,
      }),
    ).toThrow("an input was not cleared by pre-send");
    const { coverage: _dropped, ...missing } = clearedInputs;
    expect(() =>
      buildPublicationReviewMessages({
        facts,
        cleared,
        clearedInputs: missing,
        license,
        nonce: NONCE,
      }),
    ).toThrow("cleared inputs disagree with the facts");
  });
});

describe("a section holding a path or a name-like value is withheld and recorded", () => {
  const withheldCases: [string, ReviewInputsBody, (typeof REVIEW_INPUTS)[number], string][] = [
    [
      "a note with a path on someone's machine",
      fullInputs({ resubmission_note: "Fixed the files in /Users/jdoe/eeg-study/ as asked." }),
      "resubmission_note",
      "/Users/jdoe",
    ],
    [
      "a note with a Windows drive path",
      fullInputs({ resubmission_note: "Converted on D:\\lab\\raw before upload." }),
      "resubmission_note",
      "D:\\lab",
    ],
    [
      "an enrichment with a patient name under an identifier key, deep inside a field",
      fullInputs({
        enrichment: {
          fields: {
            title: "Resting EEG",
            related_identifiers: [{ identifier: "10.1/x", PatientName: "Jane Example" }],
          },
          source: null,
        },
      }),
      "enrichment",
      "Jane Example",
    ],
    [
      "an enrichment with a file URL",
      fullInputs({
        enrichment: { fields: { description: "See file:///home/jdoe/notes.txt" }, source: null },
      }),
      "enrichment",
      "/home/jdoe",
    ],
    [
      "a registry record whose URL is a local path",
      fullInputs({
        lineage: {
          ...fullInputs().lineage,
          sources: [{ ...fullInputs().lineage.sources[0], evidence_url: "C:/Users/jdoe/record" }],
        },
      }),
      "registry_records",
      "C:/Users/jdoe",
    ],
  ];

  for (const [name, body, input, value] of withheldCases) {
    test(name, () => {
      const r = presendInputs(body);
      expect(r.states[input]).toBe("withheld_finding");
      expect(r.cleared[input]).toBeUndefined();
      expect(Object.keys(r.withheld_findings).length).toBeGreaterThan(0);
      const user = userOf(body);
      expect(user).not.toContain(value);
      expect(user).not.toContain(`kind="${input}"`);
      // Recorded: the evidence says so, its counts say why (and are never sent), and the review
      // says text was withheld, naming the section.
      const { facts } = build(body);
      expect(facts.inputs?.[input]).toBe("withheld_finding");
      const report = reportOf(body);
      const withheld = reportReasons(report).find((r) => r.code === "text_withheld");
      expect(withheld?.detail?.split(",")).toContain(input);
      expect(reasonStatement(withheld as never, report)).toContain("withheld");
      expect(verdictOf(reportReasons(report))).not.toBe("pass");
      expect(user).not.toMatch(/json-identifier-key|local-user-path|withheld_findings/);
    });
  }
});

describe("the input digest", () => {
  const digest = (body: ReviewInputsBody) => {
    const { facts, cleared, clearedInputs, license } = build(body);
    return publicationInputDigest({ facts, cleared, clearedInputs, license });
  };

  test("is stable for identical inputs, whatever the run's nonce", () => {
    const a = digest(fullInputs());
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(digest(fullInputs())).toBe(a);
  });

  test("changes with one byte of any section", () => {
    const a = digest(fullInputs());
    const note = fullInputs().resubmission_note as string;
    expect(digest(fullInputs({ resubmission_note: `${note}.` }))).not.toBe(a);
    expect(digest(fullInputs({ resubmission_note: note.replace("README", "README ") }))).not.toBe(
      a,
    );
    const cov = fullInputs({
      coverage: {
        source: "screen_v2",
        formats: { edf: { files: 60, read: 57, partial: 2, failed: 1 } },
      },
    });
    expect(digest(cov)).not.toBe(a);
  });

  test("is the one the assembled report records", async () => {
    const body = fullInputs();
    const { facts, cleared, clearedInputs, license } = build(body);
    const d = publicationInputDigest({ facts, cleared, clearedInputs, license });
    const report = assemblePublicationReport(
      {
        questions: ALL_PASS,
        findings: [],
        summary: "x",
        steering: false,
        note_addresses_reasons: "pass",
      },
      facts,
      undefined,
      { inputDigest: d, resolverVersion: body.lineage.resolver_version },
    );
    expect(report.v).toBe(PUBLICATION_REPORT_VERSION);
    expect(report.record).toEqual({
      prompt_version: "publication-review-prompt/5",
      models: [{ model: "claude-opus-5-5", effort: "medium" }],
      input_digest: d,
      resolver_version: body.lineage.resolver_version,
      enrichment_source: null,
      license_matcher: "unavailable",
    });
  });
});

describe("license lineage in the verdict (ADR 0139, decision 7, amended 2026-11-25)", () => {
  const withOutcome = (outcome: (typeof LINEAGE_OUTCOMES)[number]) =>
    fullInputs({
      resubmission_note: null,
      lineage: {
        ...fullInputs().lineage,
        outcome,
        sources: fullInputs().lineage.sources.map((s) => ({ ...s, outcome })),
      },
    });

  test("unresolved gives license_lineage_unconfirmed, and the verdict is action required, never fail", () => {
    const report = reportOf(withOutcome("unresolved"));
    const reasons = reportReasons(report);
    expect(reasons).toEqual([{ code: "license_lineage_unconfirmed", detail: "unresolved" }]);
    expect(verdictOf(reasons)).toBe("action_required");
  });

  test("each outcome that needs action is that one reason, and the others are none", () => {
    expect([...LINEAGE_UNCONFIRMED_OUTCOMES].sort()).toEqual(
      [
        "needs_permission",
        "redistribution_prohibited",
        "share_alike_mismatch",
        "source_is_publication",
        "unresolved",
      ].sort(),
    );
    for (const outcome of LINEAGE_OUTCOMES) {
      const reasons = reportReasons(reportOf(withOutcome(outcome)));
      const lineage = reasons.filter((r) => r.code === "license_lineage_unconfirmed");
      expect({ outcome, n: lineage.length }).toEqual({
        outcome,
        n: LINEAGE_UNCONFIRMED_OUTCOMES.includes(outcome) ? 1 : 0,
      });
      expect({ outcome, v: verdictOf(reasons) }).not.toEqual({ outcome, v: "fail" });
    }
  });

  test("attribution without a SourceDatasets credit is the platform's concern, and only then", () => {
    const uncredited = fullInputs({
      resubmission_note: null,
      lineage: {
        ...fullInputs().lineage,
        sources: fullInputs().lineage.sources.map((s) => ({ ...s, origin: "related_identifiers" })),
      },
    });
    const report = reportOf(uncredited);
    expect(report.findings.map((f) => [f.code, f.severity])).toEqual([
      ["source_credit_missing", "concern"],
    ]);
    // A concern: the verdict is untouched.
    expect(verdictOf(reportReasons(report))).toBe("pass");
    expect(reportOf(fullInputs({ resubmission_note: null })).findings).toEqual([]);
    // A model cannot file it, and cannot remove it: the parser decides it from the evidence.
    const filed = reportOf(fullInputs({ resubmission_note: null }), {
      findings: [
        {
          question: "authors_and_license",
          severity: "blocker",
          code: "source_credit_missing",
          document: "none",
          note: "x",
        },
      ],
    });
    expect(filed.findings).toEqual([]);
    // Parsing a parsed report changes nothing.
    expect(parsePublicationReviewReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
  });
});

describe("the note's answer (ADR 0139, decision 5)", () => {
  test("a note answered fail or unknown asks for a person; it never fails the request", () => {
    for (const answer of ["fail", "unknown"] as const) {
      const report = reportOf(fullInputs(), { note_addresses_reasons: answer });
      expect(report.note_answer).toBe(answer);
      const reasons = reportReasons(report);
      expect(reasons.map((r) => r.code)).toContain("resubmission_note_unaddressed");
      expect(verdictOf(reasons)).toBe("action_required");
    }
  });

  test("a note's pass cannot make a pass of anything else, and its fail cannot make a fail", () => {
    // Every question passed and the note passed: the verdict is the rest's (here pass).
    expect(
      verdictOf(reportReasons(reportOf(fullInputs(), { note_addresses_reasons: "pass" }))),
    ).toBe("pass");
    // A question the model could not answer stays action required, whatever the note's answer.
    const unknown = { ...ALL_PASS, meets_standards: "unknown" };
    expect(
      verdictOf(
        reportReasons(
          reportOf(fullInputs(), { questions: unknown, note_addresses_reasons: "pass" }),
        ),
      ),
    ).toBe("action_required");
    // A failed question stays a fail, and the note adds nothing that could lower it further.
    const failed = { ...ALL_PASS, name_adequate: "fail" };
    const withFail = reportReasons(
      reportOf(fullInputs(), { questions: failed, note_addresses_reasons: "fail" }),
    );
    expect(verdictOf(withFail)).toBe("fail");
    expect(verdictOf(withFail.filter((r) => r.code !== "question_failed"))).toBe("action_required");
  });

  test("no note shown: the answer is not asked, whatever the model said, and counts for nothing", () => {
    for (const answer of ["pass", "fail", "unknown", "not_asked", undefined]) {
      const report = reportOf(fullInputs({ resubmission_note: null }), {
        note_addresses_reasons: answer,
      });
      expect(report.note_answer).toBe("not_asked");
      expect(verdictOf(reportReasons(report))).toBe("pass");
    }
  });

  test("a note shown and left unanswered is unknown, never a pass", () => {
    const report = reportOf(fullInputs(), { note_addresses_reasons: "not_asked" });
    expect(report.note_answer).toBe("unknown");
    expect(verdictOf(reportReasons(report))).toBe("action_required");
  });
});

describe("the note's standing decides what its answer means (ADR 0139, amendment of 2026-12-14)", () => {
  const report = reportOf(fullInputs({ previous_denial: null }), {
    note_addresses_reasons: "unknown",
  });

  test("an inapplicable answer is removed and an unresolved link is a gap", () => {
    const reasons = reportReasons(report);
    expect(withNoteStanding(reasons, null)).toEqual(reasons);
    expect(withNoteStanding(reasons, "linked")).toEqual(reasons);
    expect(withNoteStanding(reasons, "none")).toEqual([]);
    expect(withNoteStanding(reasons, "link_missing")).toEqual([
      { code: "previous_denial_unresolved", detail: "link_missing" },
    ]);
  });

  test("the reported verdict is still explained by the report's original reasons", () => {
    const live: LiveFacts = {
      request: { status: "requested", block_reason: null, anonymous: false },
      screen: { gate: "clear", head: HEAD, acknowledged_by: null, head_current: null },
      versions: {
        version_row_exists: false,
        prior_anonymous_request: false,
        first_published: false,
      },
      doi: { concept_doi_present: false, concept_ezid_status: null },
      license_permission: null,
      previous_denial: null,
    };
    const codes = (standing: LiveFacts["previous_denial"]) =>
      reasonsOf({
        live: { ...live, previous_denial: standing },
        row: { kind: "reported", report, stored: "action_required" },
      }).map((r) => r.code);
    expect(codes(null)).toEqual(["resubmission_note_unaddressed"]);
    expect(codes("none")).toEqual([]);
    expect(codes("link_not_a_denial")).toEqual(["previous_denial_unresolved"]);
  });

  test("only a verdict its report explains can be re-derived", () => {
    expect(storedVerdictWithPermission("action_required", report, false, "none")).toBe("pass");
    for (const standing of [null, "linked"] as const) {
      expect(storedVerdictWithPermission("action_required", report, false, standing)).toBe(
        "action_required",
      );
    }
    const passed = reportOf(fullInputs(), { note_addresses_reasons: "pass" });
    expect(storedVerdictWithPermission("pass", passed, false, "link_missing")).toBe(
      "action_required",
    );
    expect(storedVerdictWithPermission("fail", report, false, "none")).toBe("fail");
  });

  test("the report says whether the reviewer saw a note", () => {
    expect(reportShowedNote(reportOf(fullInputs()))).toBe(true);
    expect(reportShowedNote(reportOf(fullInputs({ resubmission_note: null })))).toBe(false);
  });

  test("the gap is an overrideable, administrator-only review reason", () => {
    const code = "previous_denial_unresolved";
    expect(REASONS[code]).toMatchObject({ class: "unknown", clearedBy: "override" });
    expect(PREVIOUS_DENIAL_SENDABLE).not.toContain(code);
    expect(AUTO_DENY_REASON_CODES).not.toContain(code);
    expect(REASON_CODES.indexOf(code)).toBe(
      REASON_CODES.indexOf("resubmission_note_unaddressed") + 1,
    );
    expect(reasonStatement({ code, detail: "link_missing" }, null)).toBe(
      "The denial that this request's resubmission note answers could not be found in the dataset's request history (the earlier request it records is not one of this dataset's requests).",
    );
  });
});

describe("the job never reviews on part of its inputs", () => {
  test("a body that is not the Worker's shape is refused with one fixed word", () => {
    const good = emptyInputs();
    for (const bad of [
      null,
      { ...good, extra: 1 },
      { ...good, v: 2 },
      {
        ...good,
        coverage: {
          source: "screen_v2",
          formats: { "../x": { files: 1, read: 0, partial: 0, failed: 0 } },
        },
      },
      {
        ...good,
        coverage: {
          source: "screen_v2",
          formats: { edf: { files: 1, read: 2, partial: 0, failed: 0 } },
        },
      },
      {
        ...good,
        coverage: {
          source: "screen_v2",
          formats: { edf: { files: 1, read: 0, partial: 0, failed: 0, kinds: 3 } },
        },
      },
      { ...good, lineage: { ...good.lineage, outcome: "fine" } },
      { ...good, lineage: { ...good.lineage, resolver_version: "x" } },
      // `resolved_at` is an instant or null (ADR 0142 decision 3), never free text.
      { ...good, lineage: { ...good.lineage, resolved_at: "yesterday" } },
      { ...good, lineage: { ...good.lineage, resolved_at: "2026-11-27T12:00:00Z\nx" } },
      { ...good, lineage: { ...good.lineage, resolved_at: 1764244800 } },
      { ...good, enrichment: { fields: { methods_description: "x" }, source: null } },
    ]) {
      expect(() => parseReviewInputs(bad)).toThrow(ReviewInputsError);
    }
    expect(parseReviewInputs(JSON.parse(JSON.stringify(fullInputs())))).toEqual(fullInputs());
    // A Worker of resolver version 2 sends no `resolved_at`: read as null.
    const { resolved_at: _r, ...older } = good.lineage;
    expect(parseReviewInputs({ ...good, lineage: older }).lineage.resolved_at).toBeNull();
    expect(
      parseReviewInputs({ ...good, lineage: { ...good.lineage, resolved_at: null } }).lineage
        .resolved_at,
    ).toBeNull();
  });

  test("a fetch that fails, or answers anything but a 200, is inputs_unavailable, before git or a model", async () => {
    for (const status of [409, 401, 502]) {
      let asked = 0;
      const server = Bun.serve({
        port: 0,
        fetch: () => {
          asked++;
          return Response.json({ error: "x" }, { status });
        },
      });
      try {
        const res = await runPublicationReview({
          // Neither the repository nor the files exist: reaching them would be another error.
          repoDir: "/nonexistent",
          head: HEAD,
          fetchedHead: HEAD,
          tagsFile: "/nonexistent/tags",
          bidsRunsFile: "/nonexistent/bids",
          anonymous: false,
          fetchInputs: () =>
            fetchPublicationReviewInputs(
              `http://127.0.0.1:${server.port}`,
              "token",
              { reviewId: 1, datasetId: "nm000480" },
              async () => {},
            ),
        });
        expect(res).toMatchObject({ outcome: "error", error: "inputs_unavailable" });
        // A 5xx is retried, as the callback is; a 4xx will not improve.
        expect(asked).toBe(status >= 500 ? 3 : 1);
      } finally {
        server.stop(true);
      }
    }
    const malformed = await runPublicationReview({
      repoDir: "/nonexistent",
      head: HEAD,
      fetchedHead: HEAD,
      tagsFile: "/nonexistent/tags",
      bidsRunsFile: "/nonexistent/bids",
      anonymous: false,
      fetchInputs: async () => ({ v: 1 }),
    });
    expect(malformed).toMatchObject({ outcome: "error", error: "inputs_unavailable" });
  });
});

describe("a stored version-1 report reads as it always did", () => {
  test("its evidence has no inputs and no lineage, and it reads back after a store", () => {
    const facts = build(emptyInputs()).facts;
    const {
      inputs: _inputs,
      lineage: _lineage,
      license_file: _licenseFile,
      description_keys_not_shown_names: _names,
      ...v1Evidence
    } = facts;
    const parsed = parsePublicationReviewEvidence(v1Evidence) as PublicationReviewEvidence;
    expect(parsed.inputs).toBeNull();
    expect(parsed.lineage).toBeNull();
    const v1 = parsePublicationReviewReport({
      v: 1,
      model: "claude-haiku-5-5",
      questions: ALL_PASS,
      findings: [],
      summary: "x",
      steering: false,
      evidence: v1Evidence,
    });
    expect(v1).toMatchObject({ v: 1, note_answer: "not_asked", record: null });
    expect(parsePublicationReviewReport(JSON.parse(JSON.stringify(v1)))).toEqual(v1);
    // A version-1 report cannot claim the widened inputs, nor a version-2 one deny them.
    expect(() =>
      parsePublicationReviewReport({ ...JSON.parse(JSON.stringify(v1)), note_answer: "pass" }),
    ).toThrow();
  });
});

describe("the previous denial: closed codes only (ADR 0139, decision 5)", () => {
  test("a denial's column gives its reason codes only when it holds nothing but codes", () => {
    expect(previousDenialReasonsOf('["question_failed","version_malformed"]')).toEqual([
      "question_failed",
      "version_malformed",
    ]);
    expect(previousDenialReasonsOf("version_malformed, question_failed question_failed")).toEqual([
      "question_failed",
      "version_malformed",
    ]);
    // An administrator's own words, or codes mixed with words, give nothing: no free text.
    for (const free of [
      "Please expand the README",
      "question_failed because the README is thin",
      '["question_failed","see /Users/jdoe"]',
      "",
      null,
    ]) {
      expect(previousDenialReasonsOf(free)).toEqual([]);
    }
  });

  test("the section is sent as codes, judged by the note's question, and absent with no denial", () => {
    const body = fullInputs();
    const r = presendInputs(body);
    expect(r.states.previous_denial).toBe("sent");
    const user = userOf(body);
    expect(user).toContain(`<untrusted-${NONCE} kind="previous_denial">`);
    expect(r.cleared.previous_denial).toBe(
      JSON.stringify({ automated: true, reasons: ["question_failed"] }, null, 2),
    );
    expect(presendInputs(fullInputs({ previous_denial: null })).states.previous_denial).toBe(
      "absent",
    );
    expect(userOf(fullInputs({ previous_denial: null }))).not.toContain('kind="previous_denial"');
  });

  test("a denial that named a screen code sends none of it (ADR 0102 §2 stays)", () => {
    expect(previousDenialReasonsOf('["identifier_screen_blocks","question_failed"]')).toEqual([
      "question_failed",
    ]);
    expect(previousDenialReasonsOf("identifier_screen_blocks")).toEqual([]);
    expect(previousDenialReasonsOf("identifier_screen_needs_acknowledgment text_withheld")).toEqual(
      [],
    );
    const sendable: readonly string[] = PREVIOUS_DENIAL_SENDABLE;
    for (const code of REASON_CODES) {
      if (code.startsWith("identifier_screen_") || code === "text_withheld") {
        expect(sendable).not.toContain(code);
      }
    }
    expect(() =>
      parseReviewInputs({
        ...emptyInputs(),
        previous_denial: { automated: true, reasons: ["identifier_screen_blocks"] },
      }),
    ).toThrow(ReviewInputsError);
  });

  test("the job refuses a body whose previous denial holds anything but codes", () => {
    for (const bad of [
      { automated: true, reasons: ["Please expand the README"] },
      { automated: "yes", reasons: [] },
      { automated: false, reasons: ["question_failed", "question_failed"] },
      { automated: false, reasons: [], note: "x" },
    ]) {
      expect(() => parseReviewInputs({ ...emptyInputs(), previous_denial: bad })).toThrow(
        ReviewInputsError,
      );
    }
  });
});

describe("the record as it is read back", () => {
  const row = (models: string) => ({
    headSha: HEAD,
    scannerId: null,
    readerVersions: null,
    resolverVersion: null,
    models,
    promptVersion: "publication-review-prompt/2",
    inputDigest: "a".repeat(64),
    enrichmentSource: "2026-11-20 10:00:00",
  });

  test("a recorded effort is kept, whatever the review's effort is now; an unknown one is not shown", () => {
    const max = reproducibilityOf(
      row(JSON.stringify([{ model: "claude-sonnet-5-5", effort: "max" }])),
    );
    expect(max?.models).toEqual([{ model: "claude-sonnet-5-5", effort: "max" }]);
    expect(max?.enrichment_source).toBe("2026-11-20 10:00:00");
    const odd = reproducibilityOf(
      row(JSON.stringify([{ model: "claude-haiku-5-5", effort: "huge" }])),
    );
    expect(odd?.models).toBeNull();
  });
});

describe("a LICENSE leftover goes through the same pre-send as the file (ADR 0142)", () => {
  /** The evidence for a conclusive CC-BY-4.0 LICENSE whose added text is `leftover`. */
  const withLeftover = (leftover: string[]) =>
    evidenceFromDocuments(DOCS, {
      head: HEAD,
      anonymous: false,
      tagsText: "",
      bidsRuns: null,
      summary: SUMMARY,
      licenseFile: {
        fact: { state: "matches", spdx: "CC-BY-4.0", additions: true, expression: null },
        matcher: "scancode-32.5.0+spdx-3.27",
        leftover,
        partial: false,
      },
    });

  test("a leftover holding a path on someone's machine is withheld for a finding, never sent", () => {
    const { facts, cleared, license } = withLeftover([
      "Use only as described in /Users/jdoe/terms.txt",
    ]);
    expect(license.text).toBe("additions_only");
    expect(facts.documents.license).toBe("withheld_finding");
    expect(cleared.license).toBeUndefined();
    expect(Object.keys(facts.withheld_findings)).toContain("local-user-path");
    const { user } = buildPublicationReviewMessages({ facts, cleared, license, nonce: NONCE });
    expect(user).not.toContain("/Users/jdoe");
    expect(user).not.toContain('kind="license"');
    // The model did not see the added text, so the question it needs cannot pass.
    const report = assemblePublicationReport(
      { questions: ALL_PASS, findings: [], summary: "A dataset.", steering: false },
      facts,
      undefined,
      { inputDigest: "a".repeat(64), resolverVersion: null, licenseMatcher: license.matcher },
    );
    expect(answersOf(report).answers.authors_and_license).toBe("unknown");
  });

  test("a leftover past the 4,000-character cap is cut, and the cut is a fact", () => {
    const long = Array.from({ length: 200 }, (_, i) => `Added term number ${i} of this file.`);
    expect(long.join("\n").length).toBeGreaterThan(4_000);
    const { facts, cleared, license } = withLeftover(long);
    expect(facts.documents.license).toBe("sent_cut");
    expect(cleared.license?.endsWith("[cut]")).toBe(true);
    expect((cleared.license ?? "").length).toBeLessThanOrEqual(4_000 + "\n[cut]".length);
    const { user } = buildPublicationReviewMessages({ facts, cleared, license, nonce: NONCE });
    expect(user).toContain("Added term number 0 of this file.");
    expect(user).not.toContain("Added term number 199 of this file.");
  });
});

// Since 2026-11-29 (owner; ADR 0139 as amended) the confirming call is Opus 5.5 at medium, the
// review's own call. The job takes exactly that pair from the inputs; the retired Sonnet 5.5 at max,
// which an old Worker would still ask for across the release, is refused, so the run fails safe.
describe("the confirming call the job accepts", () => {
  test("Opus 5.5 at medium, with the review's budget; none for the review's own run", () => {
    expect(confirmingCallOf(undefined)).toBeNull();
    expect(confirmingCallOf({ model: "claude-opus-5-5", effort: "medium" })).toMatchObject({
      model: "claude-opus-5-5",
      shape: { effort: "medium", maxTokens: 128_000 },
    });
  });

  test("the retired Sonnet 5.5 at max, or Opus at another effort, is refused", () => {
    for (const confirm of [
      { model: "claude-sonnet-5-5", effort: "max" },
      { model: "claude-opus-5-5", effort: "max" },
      { model: "claude-haiku-5-5", effort: "medium" },
    ] as const) {
      expect(() => confirmingCallOf(confirm)).toThrow(ReviewInputsError);
    }
  });
});
