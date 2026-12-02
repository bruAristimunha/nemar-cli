/**
 * The owner's switch for license evidence before the request, and where it is NOT set (ADR 0139,
 * decision 7, amendment of 2026-11-28).
 *
 * `LICENSE_EVIDENCE_GATE` is `on` in production `[vars]` and in staging `[env.dev.vars]` and appears in
 * no other table (staging mail is fenced by `DEV_EMAIL_ALLOWLIST`). It turns on
 * both the request-time refusal and the review's close; the owner pauses both by removing the line
 * or changing its value, in a reviewed change that edits this test. A line added anywhere else would
 * refuse or close depositors' requests somewhere nobody decided it should.
 *
 * The test reads the real file with Bun's TOML parser and walks every table, so a name misplaced
 * under another table fails too. A Worker secret of the same name also takes effect and does not
 * show in the file. It also pins the switch rule through the real functions: only the exact word
 * `on`, and the gate and the close both read it.
 *
 * CI TIER: unit-pure. Reads one file of the checkout.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { licenseEvidenceGateOn } from "../../shared/license-permission";
import { licenseEvidenceGate } from "../src/services/license-evidence";
import type { Bindings } from "../src/types/bindings";

const config = Bun.TOML.parse(
  readFileSync(join(import.meta.dir, "../wrangler-sccn.toml"), "utf-8"),
) as { vars?: Record<string, unknown>; env?: Record<string, { vars?: Record<string, unknown> }> };

const NAME = "LICENSE_EVIDENCE_GATE";

function pathsOf(node: unknown, path = ""): string[] {
  if (typeof node !== "object" || node === null) return [];
  const found: string[] = [];
  const entries: Array<[string, unknown]> = Array.isArray(node)
    ? node.map((v, i) => [`[${i}]`, v])
    : Object.entries(node);
  for (const [key, value] of entries) {
    const here = path === "" ? key : Array.isArray(node) ? `${path}${key}` : `${path}.${key}`;
    if (key === NAME) found.push(here);
    found.push(...pathsOf(value, here));
  }
  return found;
}

describe("backend/wrangler-sccn.toml and the license evidence switch", () => {
  test("the vars blocks it checks exist, and the walk sees a name wherever it is", () => {
    expect(config.vars?.ENVIRONMENT).toBe("production");
    expect(config.env?.dev?.vars?.ENVIRONMENT).toBe("development");
    expect(pathsOf({ vars: { [NAME]: "on" }, env: { dev: { vars: { [NAME]: "on" } } } })).toEqual([
      `vars.${NAME}`,
      `env.dev.vars.${NAME}`,
    ]);
  });

  test("it is on, set only in production [vars] and staging [env.dev.vars] (owner, 2026-11-28)", () => {
    expect(pathsOf(config)).toEqual([`vars.${NAME}`, `env.dev.vars.${NAME}`]);
    expect(config.vars?.[NAME]).toBe("on");
    expect(config.env?.dev?.vars?.[NAME]).toBe("on");
    expect(licenseEvidenceGateOn(config.vars?.[NAME])).toBe(true);
    expect(licenseEvidenceGateOn(config.env?.dev?.vars?.[NAME])).toBe(true);
  });
});

describe("the switch as the Worker reads it", () => {
  test("only the exact word on", () => {
    expect(licenseEvidenceGateOn(undefined)).toBe(false);
    expect(licenseEvidenceGateOn("on")).toBe(true);
    for (const v of ["1", "true", "ON", " on", "on ", "off", "", 1, true, ["on"]]) {
      expect(licenseEvidenceGateOn(v)).toBe(false);
    }
  });

  test("off, the request gate reads nothing and refuses nothing", async () => {
    // No DB binding at all: off must return before any read. (The review's side, off, is the
    // notice as before; backend/test/license-permission.test.ts drives it.)
    const env = { ENVIRONMENT: "production" } as unknown as Bindings;
    expect(await licenseEvidenceGate(env, "nm000480")).toEqual({ kind: "pass", why: "off" });
  });
});
