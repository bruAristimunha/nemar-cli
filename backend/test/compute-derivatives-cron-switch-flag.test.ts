/**
 * The derivative store's keying-and-copying switch, and where it is set (ADR 0123, amendment 2026-12-10;
 * ADR 0148 decisions 9 and 10 as amended the same day).
 *
 * `COMPUTE_DERIVATIVES_CRON` gates the automatic keying and copying of the two derivative crons: exactly
 * "1" and the 30-minute tick and the daily pass key finished stamps and copy their objects; anything else and
 * storing is done by hand with `POST /admin/compute/derivatives/sync`, while expiry and deletion cleanup stay
 * automatic in the daily pass. ONLY THE OWNER TURNS IT ON, in a reviewed pull request that edits this test:
 * it appears in no table of `backend/wrangler-sccn.toml`, and a line that adds it fails here.
 *
 * The test reads the real file, parses it with Bun's TOML parser and walks every table of the parsed
 * document, not only the vars blocks, so the name misplaced under another table fails too. It covers the
 * file and nothing else: a Worker secret or dashboard variable of the same name also takes effect and does
 * not show in the file, so a green run here is not proof the switch is off in an environment.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SWITCH = "COMPUTE_DERIVATIVES_CRON";

const config = Bun.TOML.parse(
  readFileSync(join(import.meta.dir, "../wrangler-sccn.toml"), "utf-8"),
) as { vars?: Record<string, unknown>; env?: Record<string, { vars?: Record<string, unknown> }> };

/** The dotted path of every key named `name`, anywhere in the parsed document. */
function pathsOf(name: string, node: unknown, path = ""): string[] {
  if (typeof node !== "object" || node === null) return [];
  const found: string[] = [];
  const entries: Array<[string, unknown]> = Array.isArray(node)
    ? node.map((v, i) => [`[${i}]`, v])
    : Object.entries(node);
  for (const [key, value] of entries) {
    const here = path === "" ? key : Array.isArray(node) ? `${path}${key}` : `${path}.${key}`;
    if (key === name) found.push(here);
    found.push(...pathsOf(name, value, here));
  }
  return found;
}

describe("backend/wrangler-sccn.toml and the derivative cron switch", () => {
  test("the vars blocks the walk covers exist (the guard is not vacuous)", () => {
    expect(config.vars?.ENVIRONMENT).toBe("production");
    expect(config.env?.dev?.vars?.ENVIRONMENT).toBe("development");
  });

  test("the walk sees the name wherever it is (the walk is not vacuous)", () => {
    expect(
      pathsOf(SWITCH, {
        vars: { COMPUTE_DERIVATIVES_CRON: "1" },
        env: { dev: { vars: { COMPUTE_DERIVATIVES_CRON: "0" } } },
        triggers: [{ COMPUTE_DERIVATIVES_CRON: "1" }],
        COMPUTE_DERIVATIVES_BUCKET_NAME: "not the switch",
      }),
    ).toEqual([
      "vars.COMPUTE_DERIVATIVES_CRON",
      "env.dev.vars.COMPUTE_DERIVATIVES_CRON",
      "triggers[0].COMPUTE_DERIVATIVES_CRON",
    ]);
  });

  test("COMPUTE_DERIVATIVES_CRON appears in no table of the file", () => {
    expect(pathsOf(SWITCH, config)).toEqual([]);
  });
});
