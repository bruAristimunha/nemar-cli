/**
 * Unit tests for the blocked-publication-request re-evaluation decision (#428).
 *
 * evaluateBlockedBidsValidation is the pure core of the daily cron sweep that
 * un-sticks publication requests whose BIDS validation CI resolved after the
 * request was blocked. Pinning the decision matrix here guards against a
 * future refactor silently re-opening the "blocked forever" bug (13 of
 * bruaristimunha's requests sat blocked for weeks). The D1/GitHub wiring in
 * sweepBlockedBidsValidationRequests is integration territory; this file owns
 * the transition logic.
 */

import { describe, expect, test } from "bun:test";
import {
  BIDS_VALIDATION_BLOCK_REASONS,
  CENTRAL_BIDS_STUCK_AFTER_MS,
  MAX_BIDS_REDISPATCHES_PER_HEAD,
  MAX_BIDS_REDISPATCHES_PER_SWEEP,
  centralBidsRedispatchReason,
  evaluateBlockedBidsValidation,
} from "../backend/src/services/publication-sweep";

describe("evaluateBlockedBidsValidation (#428)", () => {
  test("no runs yet -> keep blocked (still pending)", () => {
    expect(evaluateBlockedBidsValidation({ hasRuns: false, latestConclusion: null })).toEqual({
      kind: "keep",
    });
  });

  test("latest run success -> unblock", () => {
    expect(evaluateBlockedBidsValidation({ hasRuns: true, latestConclusion: "success" })).toEqual({
      kind: "unblock",
    });
  });

  test("latest run failure -> reblock as bids_validation_failed", () => {
    expect(evaluateBlockedBidsValidation({ hasRuns: true, latestConclusion: "failure" })).toEqual({
      kind: "reblock",
      blockReason: "bids_validation_failed",
    });
  });

  test("latest run in progress (conclusion null) -> keep blocked", () => {
    expect(evaluateBlockedBidsValidation({ hasRuns: true, latestConclusion: null })).toEqual({
      kind: "keep",
    });
  });

  test("inconclusive terminal states (cancelled/skipped/timed_out) -> keep blocked", () => {
    for (const c of ["cancelled", "skipped", "timed_out", "action_required", "neutral"]) {
      expect(evaluateBlockedBidsValidation({ hasRuns: true, latestConclusion: c })).toEqual({
        kind: "keep",
      });
    }
  });

  test("block-reason set matches the readiness check's reasons", () => {
    // The sweep must scan exactly the block_reasons the publish-request path can
    // set, or it would leave some requests stuck. Pin the contract.
    expect([...BIDS_VALIDATION_BLOCK_REASONS].sort()).toEqual([
      "bids_validation_failed",
      "bids_validation_in_progress",
      "bids_validation_pending",
    ]);
  });
});

describe("centralBidsRedispatchReason", () => {
  const now = Date.parse("2026-12-13T12:00:00Z");
  const sixHours = 6 * 60 * 60 * 1000;
  const started = (age: number) => new Date(now - age).toISOString();
  const running = {
    status: "in_progress",
    conclusion: null,
    html_url: null,
    check_run_id: 41,
    started_at: null,
  } as const;
  const seen = { check_id: running.check_run_id, at: started(sixHours) };

  test("an absent check is eligible", () => {
    expect(centralBidsRedispatchReason(undefined, null, now)).toBe("absent");
  });

  test.each([
    ["cancelled", "cancelled"],
    ["timed_out", "timed_out"],
    ["stale", "stale"],
    ["success", null],
    ["failure", null],
    ["neutral", null],
    ["skipped", null],
  ] as const)("a completed %s check gives reason %s", (conclusion, reason) => {
    const completed = { ...running, status: "completed", check_run_id: null, conclusion } as const;
    expect(centralBidsRedispatchReason(completed, null, now)).toBe(reason);
  });

  test.each([
    [sixHours - 1, null],
    [sixHours, "stuck"],
    [sixHours + 1, "stuck"],
    [-1, null],
  ] as const)("an unfinished check started %i ms ago gives reason %s", (age, reason) => {
    const check = { ...running, started_at: started(age) };
    expect(centralBidsRedispatchReason(check, seen, now)).toBe(reason);
  });

  test.each([
    ["matching first sighting", null, seen, "stuck"],
    ["sighting of another check", null, { ...seen, check_id: 42 }, null],
    ["no sighting", null, null, null],
    ["unparsable start", "invalid", seen, "stuck"],
    ["unparsable sighting", null, { ...seen, at: "invalid" }, null],
  ] as const)("an unfinished check with %s", (_, started_at, sighting, reason) => {
    expect(centralBidsRedispatchReason({ ...running, started_at }, sighting, now)).toBe(reason);
  });

  test("the stuck threshold and retry caps match policy", () => {
    expect(CENTRAL_BIDS_STUCK_AFTER_MS).toBe(sixHours);
    expect(MAX_BIDS_REDISPATCHES_PER_HEAD).toBe(3);
    expect(MAX_BIDS_REDISPATCHES_PER_SWEEP).toBe(10);
  });
});
