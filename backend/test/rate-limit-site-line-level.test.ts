/**
 * The healthy site-caller identity line is a debug line (#1712). Production keying
 * was confirmed (#1709: `site-ip` bucket, the count falling per visitor, no
 * warnings), so the line that waited for that confirmation no longer belongs in the
 * default view. The broken-forward warning keeps its level: it is a symptom.
 */

import { describe, expect, test } from "bun:test";
import { buildApp, edge, hit, useRateLimitHarness, viaBinding } from "./helpers/rate-limit-harness";

const h = useRateLimitHarness();

const SITE_LINE =
  "[rate-limit] counting a request without CF-Connecting-IP by its forwarded visitor";
const UNATTRIBUTED_LINE =
  "[rate-limit] request with neither CF-Connecting-IP nor a usable X-Forwarded-For; counted in a shared bucket";

describe("the site-caller identity line level", () => {
  test("a forwarded visitor is counted, and the line is debug only", async () => {
    const app = buildApp();
    const res = await hit(app, viaBinding("203.0.113.161"));
    expect(res.headers.get("X-RateLimit-Caller")).toBe("site");
    expect(res.headers.get("X-RateLimit-Bucket")).toBe("site-ip");
    expect(h.debug.mock.calls.map((c: unknown[]) => c[0])).toEqual([SITE_LINE]);
    expect(h.log.mock.calls).toEqual([]);
    expect(h.warn.mock.calls).toEqual([]);
    expect(h.error.mock.calls).toEqual([]);
  });

  test("it is still once per window, whatever the level", async () => {
    const app = buildApp();
    for (const visitor of ["203.0.113.162", "203.0.113.163", "203.0.113.164"]) {
      await hit(app, viaBinding(visitor));
    }
    expect(h.debug.mock.calls.length).toBe(1);
  });

  test("a caller that names nobody still warns, and says so at warn level", async () => {
    const app = buildApp();
    const res = await hit(app, {});
    expect(res.headers.get("X-RateLimit-Caller")).toBe("unattributed");
    expect(h.warn.mock.calls.map((c: unknown[]) => c[0])).toEqual([UNATTRIBUTED_LINE]);
    expect(h.debug.mock.calls).toEqual([]);
  });

  test("a public request logs at no level", async () => {
    const app = buildApp();
    await hit(app, edge("203.0.113.165"));
    expect(h.debug.mock.calls).toEqual([]);
    expect(h.log.mock.calls).toEqual([]);
    expect(h.warn.mock.calls).toEqual([]);
  });
});
