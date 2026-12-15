import { describe, expect, test } from "bun:test";
import validatorPin from "../../validator-version.json" with { type: "json" };
import { centralChecksFor } from "../src/services/central-check-dispatch";

const SHA = "7".repeat(40);
const repository = { name: "nm001442", owner: { login: "nemarDatasets" } };
const head = { ref: "contributor/update", sha: SHA };
const pr = { base: { ref: "main" }, head };

describe("centralChecksFor", () => {
  test("a push to main sends the exact BIDS payload", () => {
    expect(
      centralChecksFor("push", { repository, ref: "refs/heads/main", after: SHA }).dispatches,
    ).toEqual([
      {
        event_type: "run-bids-validation",
        client_payload: {
          dataset_id: repository.name,
          ref: "main",
          head_sha: SHA,
          pr_number: "",
          validator_version: validatorPin.version,
        },
      },
    ]);
  });

  test.each([
    { ref: "refs/heads/topic" },
    { ref: "refs/tags/v1.0.0" },
    { deleted: true },
    { after: "malformed" },
    { repository: { ...repository, name: "nm900001" } },
    { repository: { ...repository, owner: { login: "another-org" } } },
  ])("ignores a push with %j", (patch) => {
    expect(
      centralChecksFor("push", { repository, ref: "refs/heads/main", after: SHA, ...patch }),
    ).toMatchObject({ dispatches: [], reason: expect.any(String) });
  });

  test.each(["opened", "synchronize", "reopened"])("%s queues both PR checks", (action) => {
    const common = { dataset_id: repository.name, ref: head.ref, head_sha: SHA, pr_number: "7" };
    expect(
      centralChecksFor("pull_request", { repository, action, number: 7, pull_request: pr })
        .dispatches,
    ).toEqual([
      {
        event_type: "run-bids-validation",
        client_payload: { ...common, validator_version: validatorPin.version },
      },
      { event_type: "run-version-check", client_payload: common },
    ]);
  });

  test.each([
    { action: "edited" },
    { action: "labeled" },
    { number: 0 },
    { number: 7.5 },
    { number: Number.MAX_SAFE_INTEGER + 1 },
    { number: "7" },
    { pull_request: { ...pr, base: { ref: "release" } } },
    { pull_request: { ...pr, head: { ...head, sha: "z".repeat(40) } } },
  ])("ignores a pull request with %j", (patch) => {
    expect(
      centralChecksFor("pull_request", {
        repository,
        action: "opened",
        number: 7,
        pull_request: pr,
        ...patch,
      }),
    ).toMatchObject({ dispatches: [], reason: expect.any(String) });
  });

  test("only a merged close dispatches the exact release payload", () => {
    const closed = { repository, action: "closed", number: 7 };
    expect(
      centralChecksFor("pull_request", { ...closed, pull_request: { ...pr, merged: true } })
        .dispatches,
    ).toEqual([
      {
        event_type: "run-pr-merge",
        client_payload: { dataset_id: repository.name, pr_number: "7" },
      },
    ]);
    expect(
      centralChecksFor("pull_request", { ...closed, pull_request: { ...pr, merged: false } })
        .dispatches,
    ).toEqual([]);
  });

  test("repositories with old protection names get both central checks", () => {
    const result = centralChecksFor("pull_request", {
      repository: { ...repository, name: "nm000103" },
      action: "opened",
      number: 7,
      pull_request: pr,
    });
    expect(result.dispatches.map((dispatch) => dispatch.event_type)).toEqual([
      "run-bids-validation",
      "run-version-check",
    ]);
  });
});
