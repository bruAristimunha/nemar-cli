/**
 * The zarr data route decodes the request path exactly once (#2150).
 *
 * Hono's `c.req.path` is `decodeURI` of the raw path with every `%25` kept
 * escaped (hono/utils/url `getPath` rewrites `%25` to `%2525` first), so a
 * single `decodeURIComponent` of it is the one and only further decode: a
 * literal `%` in an object name survives, and reserved escapes (`%2B`, `%2F`)
 * are decoded once. A stray `%` is not an escape at all; it answers 400
 * instead of throwing a URIError that surfaced as a 500.
 *
 * Driven through the real Hono app from `createZarrDataRoutes()` via
 * `app.request()`, the redirect branch (no Origin) so the decoded key is
 * visible in the 302 Location without any upstream or D1. The 400 cases
 * deliberately run with NO `DB` binding: they must answer before the
 * visibility gate, and a gate that ran would 500 on the missing binding.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createZarrDataRoutes, isRedirectCandidate } from "../src/routes/zarr-data";
import type { Bindings } from "../src/types/bindings";
import { InMemoryCache } from "./helpers/cache";

const ID = "on000001";
const BASE = "http://s3.invalid";
const ORIGIN = "https://nemar.org";

let app: Hono<{ Bindings: Bindings }>;

const env = {
  ENVIRONMENT: "development",
  AWS_REGION: "us-east-2",
  S3_BUCKET: "unused-in-tests",
} as unknown as Bindings;

beforeEach(() => {
  app = createZarrDataRoutes({
    cache: () => new InMemoryCache(),
    fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
    s3Base: BASE,
  });
});

/** The S3 object key the route derived, read back from the 302 Location. */
async function redirectKey(path: string): Promise<string> {
  const res = await app.request(path, {}, env);
  expect(res.status).toBe(302);
  const location = res.headers.get("location") ?? "";
  expect(location.startsWith(`${BASE}/`)).toBe(true);
  return location
    .slice(BASE.length + 1)
    .split("/")
    .map(decodeURIComponent)
    .join("/");
}

// Regression pins: these pass on origin/dev too, because Hono keeps %25 escaped
// in c.req.path. They guard the single-decode contract; they are not fix evidence.
describe("regression pins: the path is decoded once (#2150)", () => {
  test("%2525 is the two characters %25, not a bare %", async () => {
    expect(await redirectKey(`/${ID}/zarr/store.zarr/a%2525b`)).toBe(`${ID}/zarr/store.zarr/a%25b`);
  });

  test("%25 is one literal %", async () => {
    expect(await redirectKey(`/${ID}/zarr/store.zarr/a%25b`)).toBe(`${ID}/zarr/store.zarr/a%b`);
  });

  test("reserved escapes decode once: %2B is +, %23 is #", async () => {
    expect(await redirectKey(`/${ID}/zarr/store.zarr/a%2Bb%23c`)).toBe(
      `${ID}/zarr/store.zarr/a+b#c`,
    );
  });

  test("the /zarrproxy path mount decodes the same way", async () => {
    const mounted = new Hono<{ Bindings: Bindings }>();
    mounted.route("/zarrproxy", app);
    const res = await mounted.request(`/zarrproxy/${ID}/zarr/store.zarr/a%2525b`, {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${BASE}/${ID}/zarr/store.zarr/a%2525b`);
    const bad = await mounted.request(`/zarrproxy/${ID}/zarr/store.zarr/100%`, {}, env);
    expect(bad.status).toBe(400);
  });

  test("pin: an encoded slash is a separator, so traversal is still refused", async () => {
    const res = await app.request(`/${ID}/zarr/store.zarr/%2E%2E%2Fsecret`, {}, env);
    expect(res.status).toBe(404);
  });
});

describe("a stray % answers 400, not a thrown URIError (#2150)", () => {
  for (const tail of ["100%", "a%zzb", "a%2", "%E0%A4%A"]) {
    test(`GET ${tail} with no Origin`, async () => {
      const res = await app.request(`/${ID}/zarr/store.zarr/${tail}`, {}, env);
      expect(res.status).toBe(400);
    });

    test(`GET ${tail} with a browser Origin carries CORS and never reaches D1`, async () => {
      const res = await app.request(
        `/${ID}/zarr/store.zarr/${tail}`,
        { headers: { Origin: ORIGIN } },
        env,
      );
      expect(res.status).toBe(400);
      expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      expect(res.headers.get("cache-control")).toBe("no-store");
    });
  }

  test("HEAD answers 400 too", async () => {
    const res = await app.request(`/${ID}/zarr/store.zarr/100%`, { method: "HEAD" }, env);
    expect(res.status).toBe(400);
  });

  test("pin: the redirect predicate stays false for a stray %, so the limiter counts it", () => {
    expect(isRedirectCandidate("GET", `/${ID}/zarr/store.zarr/100%`, null)).toBe(false);
  });
});
