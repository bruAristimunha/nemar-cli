/**
 * Secret-path redaction and the removed per-request logger (epic #2005 phase A5, #2010; ADR 0118, round 1
 * review; #2634): the Tapis webhook address carries a bearer token in its path, and the unsubscribe
 * address carries a signed token. `redactSecretPaths` takes the token out of any line that still prints a
 * path. Hono's per-request `logger()` lines were removed by #2634 (the invocation log records the same
 * request), and the entry point must not mount one again.
 *
 * Real Hono, the real middleware, the real console capture. MUTATIONS (each makes a test below fail):
 * return the line unchanged from `redactSecretPaths`; mount `accessLogger()` or Hono's own `logger()` in
 * `index.ts` again; stop redacting the path in the maintenance middleware's refusal line.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { redactSecretPaths } from "../src/middleware/access-log";
import { maintenanceMode } from "../src/middleware/maintenance";
import type { Bindings, Variables } from "../src/types/bindings";
import { logged } from "./helpers/logs";

const JOB = `job_${"a1".repeat(12)}`;
const TOKEN = "0123456789abcdef".repeat(4);

describe("redactSecretPaths", () => {
  test("keeps the job id and replaces the token, whether or not a status and a time follow the path", () => {
    expect(redactSecretPaths(`<-- POST /webhooks/tapis/${JOB}/${TOKEN}`)).toBe(
      `<-- POST /webhooks/tapis/${JOB}/[redacted]`,
    );
    expect(redactSecretPaths(`--> POST /webhooks/tapis/${JOB}/${TOKEN} 200 5ms`)).toBe(
      `--> POST /webhooks/tapis/${JOB}/[redacted] 200 5ms`,
    );
  });

  test("a first segment that is not a job id is replaced too, and a prefix before the route is kept", () => {
    expect(redactSecretPaths(`<-- POST /webhooks/tapis/${TOKEN}`)).toBe(
      "<-- POST /webhooks/tapis/[redacted]/[redacted]",
    );
    expect(redactSecretPaths(`<-- POST /nemar/webhooks/tapis/${JOB}/${TOKEN}/extra`)).toBe(
      `<-- POST /nemar/webhooks/tapis/${JOB}/[redacted]`,
    );
  });

  test("the unsubscribe token is replaced, the route and its /info twin kept, at both mounts", () => {
    const token = `v1.7.news.42.${"A".repeat(43)}`;
    expect(redactSecretPaths(`<-- POST /mail/unsubscribe/${token}`)).toBe(
      "<-- POST /mail/unsubscribe/[redacted]",
    );
    expect(redactSecretPaths(`--> GET /nemar/mail/unsubscribe/${token}/info 200 4ms`)).toBe(
      "--> GET /nemar/mail/unsubscribe/[redacted]/info 200 4ms",
    );
    expect(redactSecretPaths(`<-- GET /mail/unsubscribe/${token}?x=1`)).toBe(
      "<-- GET /mail/unsubscribe/[redacted]?x=1",
    );
  });

  test("every other line is returned exactly as it came", () => {
    for (const line of [
      "<-- GET /datasets",
      "--> POST /webhooks/github 200 3ms",
      `<-- POST /compute/jobs/${JOB}/outputs`,
      "",
    ]) {
      expect(redactSecretPaths(line)).toBe(line);
    }
  });
});

describe("the maintenance refusal line", () => {
  function app() {
    const a = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    a.use("*", maintenanceMode);
    a.post("/webhooks/tapis/:jobId/:token", (c) => c.json({ ok: true }));
    a.get("/datasets", (c) => c.json({ datasets: [] }));
    return a;
  }
  const call = (a: ReturnType<typeof app>, path: string, method: string, mode?: string) =>
    a.fetch(
      new Request(`http://localhost${path}`, { method }),
      (mode === undefined ? {} : { MAINTENANCE_MODE: mode }) as unknown as Bindings,
    );

  test("the maintenance middleware prints nothing for a request it passes through", async () => {
    const a = app();
    const lines = await logged(async () => {
      expect((await call(a, `/webhooks/tapis/${JOB}/${TOKEN}`, "POST")).status).toBe(200);
      expect((await call(a, "/datasets", "GET")).status).toBe(200);
    });
    expect(lines).toEqual([]);
  });

  test("the maintenance middleware's refusal line does not hold the token (full mode refuses the route)", async () => {
    const a = app();
    const lines = await logged(async () => {
      expect((await call(a, `/webhooks/tapis/${JOB}/${TOKEN}`, "POST", "full")).status).toBe(503);
    });
    expect(lines.join("\n")).not.toContain(TOKEN);
    expect(lines.some((l) => l.startsWith("[maintenance] blocked POST /webhooks/tapis/"))).toBe(
      true,
    );
  });
});

describe("the Worker mounts no per-request logger (#2634)", () => {
  const backend = join(import.meta.dir, "..");
  /** Every TypeScript source of the Worker and of the route helpers the suites mount from. */
  const sources = [
    ...new Bun.Glob("src/**/*.{ts,tsx}").scanSync({ cwd: backend }),
    ...new Bun.Glob("test/helpers/**/*.{ts,tsx}").scanSync({ cwd: backend }),
  ].sort();

  test("the scan sees the entry point and the access-log module, so an empty result is a real one", () => {
    expect(sources).toContain("src/index.ts");
    expect(sources).toContain("src/middleware/access-log.ts");
    expect(sources.some((f) => f.startsWith("test/helpers/"))).toBe(true);
  });

  test("no source names `hono/logger` (static, dynamic or required) or `accessLogger`", () => {
    const offenders = sources.filter((file) => {
      const text = readFileSync(join(backend, file), "utf8");
      return /hono\/logger/.test(text) || /\baccessLogger\b/.test(text);
    });
    expect(offenders).toEqual([]);
  });

  test("`index.ts` calls no `logger(`", () => {
    const source = readFileSync(join(backend, "src/index.ts"), "utf8");
    expect(source).not.toMatch(/(^|[^A-Za-z])logger\(/m);
  });
});
