/**
 * The Worker entry module exports only its default handler (issue #1324).
 *
 * `wrangler dev --local` runs workerd, which treats every named export of the entry module as a
 * potential entrypoint and refuses one that is not a function, class or `ExportedHandler`
 * ("Incorrect type for map entry 'NON_PROD_SANDBOX_CLEANUP_QUERY'"). The deployed Worker reads only
 * the default export, so the failure shows nowhere but a local run. Anything a test needs from the
 * entry module (the sandbox-cleanup SQL, the dev cron allowlist, the queue dispatcher, the route
 * table) lives in a `services/` module instead.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as entry from "../src/index";
import { DEV_CRON_ALLOWLIST, PROD_SANDBOX_CLEANUP_QUERY } from "../src/services/cron-safety";
import { __workerRouteTable } from "../src/services/worker-route-table";

describe("backend/src/index.ts exports only the default handler", () => {
  test("the loaded module has the single key `default`", () => {
    expect(Object.keys(entry)).toEqual(["default"]);
  });

  test("the default export is the handler object with fetch and scheduled", () => {
    expect(typeof entry.default.fetch).toBe("function");
    expect(typeof entry.default.scheduled).toBe("function");
  });

  test("the source has exactly one export statement", () => {
    const src = readFileSync(join(import.meta.dir, "../src/index.ts"), "utf-8");
    const exports = src.split("\n").filter((line) => /^export\b/.test(line));
    expect(exports).toEqual(["export default {"]);
  });
});

describe("the moved declarations still resolve", () => {
  test("the production sandbox query and the allowlist are real values", () => {
    expect(PROD_SANDBOX_CLEANUP_QUERY).toContain("LIKE 'xx%'");
    expect(DEV_CRON_ALLOWLIST.length).toBeGreaterThan(0);
  });

  test("the route table is registered by loading the entry module", () => {
    expect(__workerRouteTable().length).toBeGreaterThan(0);
  });
});
