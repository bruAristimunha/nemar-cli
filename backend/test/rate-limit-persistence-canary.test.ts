/**
 * The persistence canary (#1716): once per isolate per window, after a counted
 * `put` for a caller that arrived over the website's service binding, the limiter
 * reads the record back and says so if nothing is there.
 *
 * Why it exists: the Workers Cache API's `put` resolves whether or not it stored
 * anything, and nothing documents what it does for a call that arrived over a
 * binding. If the counter never persists, every answer reads `site-ip` with one
 * request spent, for ever, with no other log line and no failure.
 *
 * What this suite can prove: the limiter's own logic. That a site-sourced counted
 * request reads its record back at most once per window per isolate, that a
 * missing record logs one line, that a present one logs nothing, that a failing
 * read-back is logged as a fault without costing the request its answer, and that
 * public callers pay nothing. It runs on Bun against the in-memory Cache double,
 * which drops a write here only because the test tells it to.
 *
 * What it cannot prove: whether the real Cache API stores a binding caller's
 * record, or what `match` returns right after `put` at the edge (local workerd is
 * not the edge, and Bun's cache is a double; see .memory/bun-test-lenient-vs-workerd.md).
 * Those are read from production, where this line is the detector.
 */

import { describe, expect, test } from "bun:test";
import type { InMemoryCache } from "./helpers/cache";
import {
  ControllableCache,
  T0,
  buildApp,
  edge,
  hit,
  useRateLimitHarness,
  viaBinding,
} from "./helpers/rate-limit-harness";

const h = useRateLimitHarness();

const VISITOR = "203.0.113.41";
const LINE = "[rate-limit] counter did not persist";

/** The platform behavior #1716 is about: `put` resolves and stores nothing. */
class DroppingCache extends ControllableCache {
  async put(): Promise<void> {
    this.calls++;
  }
}

/** Writes work; every `match` after the first `limit` throws. */
class ReadBackFailingCache extends ControllableCache {
  matches = 0;
  constructor(private readonly limit: number) {
    super();
  }
  match(request: RequestInfo | URL): Promise<Response | undefined> {
    this.matches++;
    if (this.matches > this.limit) {
      this.calls++;
      return Promise.reject(new TypeError("read-back refused"));
    }
    return super.match(request);
  }
}

/** Counts `match` calls so the canary's cost is pinned. */
class CountingCache extends ControllableCache {
  matches = 0;
  match(request: RequestInfo | URL): Promise<Response | undefined> {
    this.matches++;
    return super.match(request);
  }
}

function install(cache: InMemoryCache): void {
  (globalThis as { caches?: unknown }).caches = { default: cache };
}

const canaryLines = () => h.error.mock.calls.filter((c) => c[0] === LINE);

describe("a site caller's counter that did not persist is logged", () => {
  test("one line per isolate per window, and every request is still answered", async () => {
    install(new DroppingCache());
    const app = buildApp();
    for (let i = 0; i < 50; i++) {
      const res = await hit(app, viaBinding(VISITOR));
      expect(res.status).toBe(200);
      // The symptom the issue names: the count never moves.
      expect(res.headers.get("X-RateLimit-Bucket")).toBe("site-ip");
      expect(res.headers.get("X-RateLimit-Remaining")).toBe("1999");
    }
    expect(canaryLines()).toHaveLength(1);
    expect(canaryLines()[0]?.[1]).toMatchObject({ keyKind: "site-ip", caller: "site" });
    // Never the address, which the cache key carries.
    expect(JSON.stringify(canaryLines()[0])).not.toContain(VISITOR);

    // The next window reads back again and says so again.
    h.clock = T0 + 60_000;
    await hit(app, viaBinding(VISITOR));
    expect(canaryLines()).toHaveLength(2);
  });

  test("a record that persisted logs nothing", async () => {
    const app = buildApp();
    for (let i = 0; i < 5; i++) await hit(app, viaBinding(VISITOR));
    expect(canaryLines()).toHaveLength(0);
    expect(await h.stored(`site-ip:site:${VISITOR}`)).toMatchObject({ count: 5 });
  });
});

describe("what the canary costs", () => {
  test("one extra read per isolate per window, not one per request", async () => {
    const cache = new CountingCache();
    install(cache);
    const app = buildApp();
    for (let i = 0; i < 20; i++) await hit(app, viaBinding(VISITOR));
    // Twenty lookups the limiter always makes, plus one read-back.
    expect(cache.matches).toBe(21);
    // A second visitor in the same window costs nothing more.
    await hit(app, viaBinding("198.51.100.9"));
    expect(cache.matches).toBe(22);
    // The next window pays for one read-back again.
    h.clock = T0 + 60_000;
    await hit(app, viaBinding(VISITOR));
    expect(cache.matches).toBe(24);
  });

  test("a public caller never reads back, even when its write is dropped", async () => {
    const cache = new DroppingCache();
    install(cache);
    const app = buildApp();
    for (let i = 0; i < 5; i++) await hit(app, edge(VISITOR));
    expect(canaryLines()).toHaveLength(0);
    // One lookup and one put per request; no read-back.
    expect(cache.calls).toBe(10);
  });
});

describe("a failing read-back", () => {
  test("is logged as a fault and the request keeps its answer and headers", async () => {
    // The limiter's own lookup succeeds; the read-back after the put throws.
    install(new ReadBackFailingCache(1));
    const app = buildApp();
    const res = await hit(app, viaBinding(VISITOR));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Remaining")).toBe("1999");
    expect(res.headers.get("X-RateLimit-Caller")).toBe("site");
    expect(canaryLines()).toHaveLength(0);
    const faults = h.error.mock.calls.filter((c) => c[0] === "[rate-limit] cache failure");
    expect(faults).toHaveLength(1);
    expect(faults[0]?.[1]).toMatchObject({
      keyKind: "site-ip",
      phase: "verify",
      error: "TypeError",
    });
  });
});
