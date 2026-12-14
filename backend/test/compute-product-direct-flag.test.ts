/**
 * The direct derivative store's switch, and where it is set (ADR 0175 decision 1; plan derivative-store-direct,
 * card D2 decision 14).
 *
 * `COMPUTE_PRODUCT_DIRECT` decides whether a pipeline job's product may be uploaded straight into the public S3
 * store: exactly "1" and a job whose recipe version, dataset and license allow it goes direct; anything else
 * and every product goes to the results bucket and is copied as before. ONLY THE OWNER TURNS IT ON, in a
 * reviewed pull request that edits this test: it appears in no table of `backend/wrangler-sccn.toml`, and a
 * line that adds it fails here.
 *
 * The test reads the real file, parses it with Bun's TOML parser and walks every table of the parsed
 * document, not only the vars blocks, so the name misplaced under another table fails too. It covers the
 * file and nothing else: a Worker secret or dashboard variable of the same name also takes effect and does
 * not show in the file, so a green run here is not proof the switch is off in an environment.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SWITCH = "COMPUTE_PRODUCT_DIRECT";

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

describe("backend/wrangler-sccn.toml and the direct derivative store switch", () => {
  test("the vars blocks the walk covers exist (the guard is not vacuous)", () => {
    expect(config.vars?.ENVIRONMENT).toBe("production");
    expect(config.env?.dev?.vars?.ENVIRONMENT).toBe("development");
  });

  test("the walk sees the name wherever it is (the walk is not vacuous)", () => {
    expect(
      pathsOf(SWITCH, {
        vars: { COMPUTE_PRODUCT_DIRECT: "1" },
        env: { dev: { vars: { COMPUTE_PRODUCT_DIRECT: "0" } } },
        triggers: [{ COMPUTE_PRODUCT_DIRECT: "1" }],
        COMPUTE_PRODUCT_DIRECT_NOTE: "not the switch",
      }),
    ).toEqual([
      "vars.COMPUTE_PRODUCT_DIRECT",
      "env.dev.vars.COMPUTE_PRODUCT_DIRECT",
      "triggers[0].COMPUTE_PRODUCT_DIRECT",
    ]);
  });

  test("COMPUTE_PRODUCT_DIRECT appears in no table of the file", () => {
    expect(pathsOf(SWITCH, config)).toEqual([]);
  });
});
