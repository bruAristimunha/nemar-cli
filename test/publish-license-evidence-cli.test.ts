/**
 * `nemar dataset publish request` refused for license evidence (ADR 0139, decision 7, amendment of
 * 2026-11-28), driven through the real CLI entry point.
 *
 * The Worker refuses a request whose license lineage needs evidence that no recorded permission
 * covers, writes nothing, and answers 422 `license_evidence_needed` with the outcome's message.
 * The CLI prints that message under "License evidence:" and exits with its own documented code
 * (`LICENSE_EVIDENCE_EXIT_CODE`, 2), so a script tells it from a request recorded (0) and from any
 * other refusal (1). The body is the Worker's shape (backend/test/license-evidence-before-request
 * .test.ts drives the route itself), built from the same shared words.
 *
 * test.yml sorts a test file into the integration-dev tier when its TEXT matches a grep for the
 * live-backend environment variable, the request helper or the CLI-runner helper, and that grep
 * reads comments too, so none of those three names appears anywhere in this file: it stays in the
 * offline unit-pure tier. The harness is test/helpers/pending-cli.ts.
 */

import { describe, expect, test } from "bun:test";
import {
  LICENSE_EVIDENCE_EXIT_CODE,
  LICENSE_EVIDENCE_NEEDED,
  licenseEvidenceRefusalHeadline,
  licensePermissionRequest,
} from "../shared/license-permission";
import { RESUBMISSION_NOTE_OFFER } from "../shared/resubmission-note";
import {
  DATASET_ID,
  MINIMUMS_BODY,
  all,
  statusBody,
  usePendingCliHarness,
} from "./helpers/pending-cli";

const { standIn, run } = usePendingCliHarness();

const SOURCE = "10.5281/zenodo.22967622";
const MESSAGE = licensePermissionRequest(DATASET_ID, "needs_permission", {
  outcome: "needs_permission",
  target_license: "cc-by",
  target_license_declared: "CC-BY-4.0",
  sources: [
    { id: SOURCE, license: "cc-by-nc", license_version: "4.0", outcome: "needs_permission" },
  ],
});
const REFUSED_BODY = {
  error: LICENSE_EVIDENCE_NEEDED,
  code: LICENSE_EVIDENCE_NEEDED,
  message: `${licenseEvidenceRefusalHeadline(DATASET_ID)} ${MESSAGE}`,
  evidence_request: MESSAGE,
  lineage_outcome: "needs_permission",
  dataset_id: DATASET_ID,
  anonymous: false,
};

describe("a request refused for license evidence", () => {
  test("prints what to send, from whom, where, and to request again; exits 2", async () => {
    standIn.reply = { status: 422, body: REFUSED_BODY };
    const r = await run(["dataset", "publish", "request", DATASET_ID]);
    expect(LICENSE_EVIDENCE_EXIT_CODE).toBe(2);
    expect(r.exitCode).toBe(LICENSE_EVIDENCE_EXIT_CODE);
    expect(all(r)).toContain(
      `${DATASET_ID} needs license evidence before publication can be requested. Nothing was recorded.`,
    );
    expect(r.stdout).toContain("License evidence:");
    expect(r.stdout).toContain(MESSAGE);
    expect(r.stdout).toContain("from the original authors");
    expect(r.stdout).toContain("support@nemar.org");
    expect(r.stdout).toContain("request publication again");
    // Not the minimums' or the CI's words: nothing was recorded, and nothing is pending.
    expect(all(r)).not.toContain("Request recorded");
    expect(all(r)).not.toContain("Not accepted for publication:");
  });

  test("any other 422 keeps exit 1", async () => {
    standIn.reply = { status: 422, body: MINIMUMS_BODY };
    const r = await run(["dataset", "publish", "request", DATASET_ID]);
    expect(r.exitCode).toBe(1);
  });

  test("the help documents the exit code", async () => {
    const r = await run(["dataset", "publish", "request", "--help-all"]);
    expect(r.stdout).toContain(
      `${LICENSE_EVIDENCE_EXIT_CODE}  refused: license evidence is needed first (nothing was recorded)`,
    );
  });
});

describe("a request closed for license evidence is not a denial to answer", () => {
  const denied = {
    status: "denied",
    denied_at: "2026-11-28 10:00:00",
    denied_reason: "x",
    denied_by_kind: "agent",
  };

  test("the next request offers no resubmission note", async () => {
    standIn.statusReply = {
      status: 200,
      body: statusBody({
        ...denied,
        denied_by_kind: null,
        closed_outcome: LICENSE_EVIDENCE_NEEDED,
      }),
    };
    const r = await run(["dataset", "publish", "request", DATASET_ID]);
    expect(r.exitCode).toBe(0);
    expect(all(r)).not.toContain(RESUBMISSION_NOTE_OFFER);
  });

  test("control: after a denial the note is offered", async () => {
    standIn.statusReply = { status: 200, body: statusBody(denied) };
    const r = await run(["dataset", "publish", "request", DATASET_ID]);
    expect(r.exitCode).toBe(0);
    expect(all(r)).toContain(RESUBMISSION_NOTE_OFFER);
  });
});
