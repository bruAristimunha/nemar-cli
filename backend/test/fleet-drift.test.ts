/**
 * Unit tests for the fleet drift classifier (epic #713, phase #719). Pure, no
 * mocks: assert `classifyDatasetDrift` over representative repo states.
 */

import { describe, expect, test } from "bun:test";
import {
  type RepoDriftState,
  classifyDatasetDrift,
  gatherRepoDriftState,
} from "../src/services/fleet-drift";

import { deriveContexts, ensureBranchRuleset } from "../src/services/github";
import { startRulesetStandIn } from "./helpers/github-rulesets";

const publicCompliant = (over: Partial<RepoDriftState> = {}): RepoDriftState => ({
  visibility: "public",
  defaultBranch: "main",
  hasBranchRuleset: true,
  rulesetContexts: ["Run BIDS Validation", "version-check"],
  expectedContexts: ["Run BIDS Validation", "version-check"],
  hasRequiredWorkflows: true,
  directReadGrants: 0,
  requiredCheckGreen: true,
  hasDeprecatedWorkflow: false,
  // A dataset the Worker reviews, with the review ruleset in force.
  reviewIntent: "require",
  reviewRuleset: { present: true, active: true },
  ...over,
});

const privateCompliant = (over: Partial<RepoDriftState> = {}): RepoDriftState => ({
  visibility: "private",
  defaultBranch: "main",
  hasBranchRuleset: false,
  rulesetContexts: [],
  expectedContexts: ["Run BIDS Validation", "version-check"],
  hasRequiredWorkflows: true,
  directReadGrants: 0,
  requiredCheckGreen: null,
  hasDeprecatedWorkflow: false,
  // A dataset the Worker does not review, with no review ruleset.
  reviewIntent: "remove",
  reviewRuleset: { present: false, active: false },
  ...over,
});

describe("classifyDatasetDrift", () => {
  test("compliant public and private repos -> COMPLIANT", () => {
    expect(classifyDatasetDrift(publicCompliant())).toEqual(["COMPLIANT"]);
    expect(classifyDatasetDrift(privateCompliant())).toEqual(["COMPLIANT"]);
  });

  test("public without the ruleset -> PUBLIC_UNPROTECTED", () => {
    expect(classifyDatasetDrift(publicCompliant({ hasBranchRuleset: false }))).toContain(
      "PUBLIC_UNPROTECTED",
    );
  });

  test("non-main default branch -> DEFAULT_BRANCH_OUTLIER", () => {
    expect(classifyDatasetDrift(privateCompliant({ defaultBranch: "master" }))).toContain(
      "DEFAULT_BRANCH_OUTLIER",
    );
  });

  test("missing workflows -> MISSING_REQUIRED_WORKFLOW", () => {
    expect(classifyDatasetDrift(publicCompliant({ hasRequiredWorkflows: false }))).toContain(
      "MISSING_REQUIRED_WORKFLOW",
    );
  });

  test("private with a stray read grant -> PRIVATE_WITH_STRAY_READ", () => {
    expect(classifyDatasetDrift(privateCompliant({ directReadGrants: 2 }))).toContain(
      "PRIVATE_WITH_STRAY_READ",
    );
  });

  test("public read grants are not flagged (reconcile strips them, harmless)", () => {
    expect(classifyDatasetDrift(publicCompliant({ directReadGrants: 5 }))).toEqual(["COMPLIANT"]);
  });

  test("protected public with mismatched contexts -> CONTEXT_NAME_MISMATCH", () => {
    expect(
      classifyDatasetDrift(publicCompliant({ rulesetContexts: ["bids-validation"] })),
    ).toContain("CONTEXT_NAME_MISMATCH");
  });

  test("context comparison is order- and dup-independent", () => {
    expect(
      classifyDatasetDrift(
        publicCompliant({
          rulesetContexts: ["version-check", "Run BIDS Validation", "version-check"],
        }),
      ),
    ).toEqual(["COMPLIANT"]);
  });

  test("protected public with a red required check -> RED_REQUIRED_CHECK", () => {
    expect(classifyDatasetDrift(publicCompliant({ requiredCheckGreen: false }))).toContain(
      "RED_REQUIRED_CHECK",
    );
  });

  test("an unprotected public repo is NOT flagged red even if the check is red", () => {
    const b = classifyDatasetDrift(
      publicCompliant({ hasBranchRuleset: false, requiredCheckGreen: false }),
    );
    expect(b).toContain("PUBLIC_UNPROTECTED");
    expect(b).not.toContain("RED_REQUIRED_CHECK");
  });

  test("deprecated workflow present -> DEPRECATED_WORKFLOW_PRESENT", () => {
    expect(classifyDatasetDrift(privateCompliant({ hasDeprecatedWorkflow: true }))).toContain(
      "DEPRECATED_WORKFLOW_PRESENT",
    );
  });

  describe("the required review (ADR 0107)", () => {
    test("a reviewed dataset without the ruleset -> REVIEW_RULESET_MISSING", () => {
      const b = classifyDatasetDrift(
        publicCompliant({ reviewRuleset: { present: false, active: false } }),
      );
      expect(b).toEqual(["REVIEW_RULESET_MISSING"]);
    });

    test("a ruleset that is present and switched off requires nothing, so it is missing too", () => {
      // The break-glass rollback sets enforcement to disabled and leaves the ruleset in place.
      const b = classifyDatasetDrift(
        publicCompliant({ reviewRuleset: { present: true, active: false } }),
      );
      expect(b).toEqual(["REVIEW_RULESET_MISSING"]);
    });

    test("a dataset the Worker does not review, with the ruleset on its repository -> REVIEW_RULESET_STRAY", () => {
      for (const active of [true, false]) {
        const b = classifyDatasetDrift(
          privateCompliant({ reviewRuleset: { present: true, active } }),
        );
        expect(b, String(active)).toEqual(["REVIEW_RULESET_STRAY"]);
      }
    });

    test("nothing is reported where the tooling has no say: the review is off, or a fixture", () => {
      // intent undefined is what reviewIntentOf answers for both; the ruleset is not even read.
      expect(
        classifyDatasetDrift(publicCompliant({ reviewIntent: undefined, reviewRuleset: null })),
      ).toEqual(["COMPLIANT"]);
      // And if one is there anyway, it is not this tooling's to call stray or missing.
      expect(
        classifyDatasetDrift(
          publicCompliant({
            reviewIntent: undefined,
            reviewRuleset: { present: false, active: false },
          }),
        ),
      ).toEqual(["COMPLIANT"]);
    });

    test("a repository GitHub could not be asked about is not reported either way", () => {
      expect(classifyDatasetDrift(publicCompliant({ reviewRuleset: null }))).toEqual(["COMPLIANT"]);
      expect(classifyDatasetDrift(privateCompliant({ reviewRuleset: null }))).toEqual([
        "COMPLIANT",
      ]);
    });

    test("a repository on another default branch is the outlier's finding, not a missing ruleset", () => {
      const b = classifyDatasetDrift(
        publicCompliant({
          defaultBranch: "git-annex",
          reviewRuleset: { present: false, active: false },
        }),
      );
      expect(b).toContain("DEFAULT_BRANCH_OUTLIER");
      expect(b).not.toContain("REVIEW_RULESET_MISSING");
    });

    test("a reviewed dataset with the ruleset in force, and an unreviewed one without, are compliant", () => {
      expect(classifyDatasetDrift(publicCompliant())).toEqual(["COMPLIANT"]);
      expect(classifyDatasetDrift(privateCompliant())).toEqual(["COMPLIANT"]);
    });

    test("it is reported next to the other findings, and not in place of them", () => {
      const b = classifyDatasetDrift(
        publicCompliant({
          hasBranchRuleset: false,
          reviewRuleset: { present: false, active: false },
        }),
      );
      expect(b).toEqual(expect.arrayContaining(["PUBLIC_UNPROTECTED", "REVIEW_RULESET_MISSING"]));
    });
  });

  test("multiple violations are all reported", () => {
    const b = classifyDatasetDrift(
      publicCompliant({
        hasBranchRuleset: false,
        hasRequiredWorkflows: false,
        defaultBranch: "master",
      }),
    );
    expect(b).toEqual(
      expect.arrayContaining([
        "PUBLIC_UNPROTECTED",
        "MISSING_REQUIRED_WORKFLOW",
        "DEFAULT_BRANCH_OUTLIER",
      ]),
    );
    expect(b).not.toContain("COMPLIANT");
  });
});

test("central repositories without shims have no missing workflow drift", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith("/nm000201")) return Response.json({ default_branch: "main" });
      if (path.endsWith("/contents/.github/workflows")) return Response.json([]);
      if (path.endsWith("/rulesets") || path.endsWith("/collaborators")) return Response.json([]);
      return new Response(null, { status: 404 });
    },
  });
  const github = globalThis as { NEMAR_GITHUB_API_URL?: string };
  github.NEMAR_GITHUB_API_URL = server.url.origin;
  try {
    const central = await gatherRepoDriftState("nm000201", "private", "test-token", true, true);
    expect(classifyDatasetDrift(central)).toEqual(["COMPLIANT"]);
    const shimmed = await gatherRepoDriftState("nm000201", "private", "test-token", false, true);
    expect(classifyDatasetDrift(shimmed)).toContain("MISSING_REQUIRED_WORKFLOW");
  } finally {
    github.NEMAR_GITHUB_API_URL = undefined;
    server.stop(true);
  }
});

test("fleet drift distinguishes a protected red mirror from a missing ruleset", async () => {
  const standIn = startRulesetStandIn();
  const github = globalThis as { NEMAR_GITHUB_API_URL?: string };
  github.NEMAR_GITHUB_API_URL = standIn.url;
  const pat = "test-token";
  try {
    const repo = "on000201";
    await ensureBranchRuleset(repo, pat, { checks: deriveContexts(repo) });
    standIn.bidsConclusion.set(repo, "failure");
    const protectedMirror = await gatherRepoDriftState(repo, "public", pat, true, false);
    expect(classifyDatasetDrift(protectedMirror)).toEqual(["RED_REQUIRED_CHECK"]);
    expect(protectedMirror.redRequiredCheckNote).toBe("mirror: later changes must pass BIDS");

    const depositor = "nm000201";
    await ensureBranchRuleset(depositor, pat, { checks: deriveContexts(depositor) });
    standIn.bidsConclusion.set(depositor, "failure");
    const protectedDepositor = await gatherRepoDriftState(depositor, "public", pat, true, true);
    expect(classifyDatasetDrift(protectedDepositor)).toEqual(["RED_REQUIRED_CHECK"]);
    expect(protectedDepositor.redRequiredCheckNote).toBeUndefined();

    const unprotectedMirror = await gatherRepoDriftState("on000202", "public", pat, true, false);
    expect(classifyDatasetDrift(unprotectedMirror)).toEqual(["PUBLIC_UNPROTECTED"]);
    expect(unprotectedMirror.redRequiredCheckNote).toBeUndefined();
  } finally {
    github.NEMAR_GITHUB_API_URL = undefined;
    standIn.stop();
  }
});
