/**
 * Workers Logs sampling, and where it is set (#2634, part of #2633).
 *
 * Production samples its Workers Logs at 0.2 and staging keeps 1. The 0.2 is the owner's: chosen on
 * 2026-12-02 (#2633, #2634) after data.nemar.org grew to 1M to 9M requests a day and logs began
 * to bill by volume on 2026-12-01. `wrangler deploy` writes the value in `backend/wrangler-sccn.toml`
 * over whatever the dashboard holds, so a value here that differs from the dashboard resets it on the
 * next release; this test is what keeps the file at the owner's setting. A change to either rate edits
 * this test in a reviewed change, and only the owner decides it.
 *
 * What is pinned: the top-level `[observability]` block (production) has `head_sampling_rate = 0.2`,
 * `[env.dev.observability]` (staging) has `head_sampling_rate = 1`, and both environments keep
 * `enabled`, `logs.enabled` and `logs.invocation_logs` on, because the invocation log is what records a
 * request's method, URL, status and duration. Wrangler also accepts a rate of its own under
 * `[observability.logs]` and `[observability.traces]`; a `head_sampling_rate = 1` there would restore full
 * logging while the top-level rate still read 0.2, so neither block may set one. The test reads the real file and parses it with Bun's
 * TOML parser; it covers the committed file and nothing else, so a dashboard edit made after the last
 * deploy does not show here.
 *
 * CI TIER: unit-pure. Reads one file of the checkout.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface Observability {
  enabled?: unknown;
  head_sampling_rate?: unknown;
  logs?: { enabled?: unknown; invocation_logs?: unknown; head_sampling_rate?: unknown };
  traces?: { head_sampling_rate?: unknown };
}

const config = Bun.TOML.parse(
  readFileSync(join(import.meta.dir, "../wrangler-sccn.toml"), "utf-8"),
) as {
  observability?: Observability;
  env?: { dev?: { observability?: Observability } };
};

const production = config.observability;
const staging = config.env?.dev?.observability;

describe("Workers Logs sampling (#2634)", () => {
  test("both environments declare an observability block", () => {
    expect(production).toBeDefined();
    expect(staging).toBeDefined();
  });

  test("production samples at 0.2, the owner's setting of 2026-12-02", () => {
    expect(production?.head_sampling_rate).toBe(0.2);
  });

  test("staging samples at 1, so a deliberate test there is always logged", () => {
    expect(staging?.head_sampling_rate).toBe(1);
  });

  test.each([
    ["production", () => production],
    ["staging", () => staging],
  ])("%s keeps observability and its invocation logs on", (_name, block) => {
    const observability = block();
    expect(observability?.enabled).toBe(true);
    expect(observability?.logs?.enabled).toBe(true);
    expect(observability?.logs?.invocation_logs).toBe(true);
  });

  test.each([
    ["production", () => production],
    ["staging", () => staging],
  ])("%s sets no rate of its own under logs or traces", (_name, block) => {
    const observability = block();
    expect(observability?.logs?.head_sampling_rate).toBeUndefined();
    expect(observability?.traces?.head_sampling_rate).toBeUndefined();
  });
});
