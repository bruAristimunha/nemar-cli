/**
 * validateGitHubUsername reaches GitHub through the shared retry transport and
 * tells a 404 from an outage (#1052).
 *
 * The three-way answer (found / not_found / unavailable) was already in place;
 * what #1052 still asked for was the transport. The lookup used a bare
 * `fetch()`, so one 502 or one 429 during a signup ended in "unavailable" with
 * no second attempt, and it bypassed the rate-limit snapshot every other
 * GitHub call feeds. These cases pin the behavior a caller depends on:
 *
 *  - 404 is the only not_found, and it is answered once (never retried);
 *  - a transient 5xx, 429 or secondary rate limit is retried and the retry's
 *    answer wins, so a blip does not reach the user;
 *  - what is still failing after the retries is `unavailable`, never
 *    `not_found`, and the route answers 503 rather than "does not exist";
 *  - a plain 403 or 401 (our own token, not a rate limit) is not retried;
 *  - a thrown network error and a 200 with an unreadable body are unavailable;
 *  - the wait is bounded, whatever Retry-After asks for;
 *  - a handle that is not a well-formed GitHub login is never sent anywhere.
 *
 * GitHub is a local `Bun.serve()` reached through the NEMAR_GITHUB_API_URL
 * override the other GitHub-facing suites use; nothing here reaches
 * api.github.com. The routes run on a real in-memory SQLite D1.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { authRoutes } from "../src/routes/auth";
import { validateGitHubUsername } from "../src/services/github";
import { __resetRateLimitStateForTests } from "../src/services/github/transport";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

/** One scripted GitHub answer. `retryAfter` is sent as a Retry-After header. */
interface Scripted {
  status: number;
  body?: unknown;
  /** Sent verbatim instead of JSON-encoding `body`. */
  raw?: string;
  retryAfter?: string;
}

let server: ReturnType<typeof Bun.serve>;
/** Answers handed out in order; the last one repeats once the script runs out. */
let script: Scripted[];
let requests: { path: string; authorization: string | null }[];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push({
        path: new URL(req.url).pathname,
        authorization: req.headers.get("Authorization"),
      });
      const next = script.length > 1 ? (script.shift() as Scripted) : script[0];
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (next.retryAfter !== undefined) headers["Retry-After"] = next.retryAfter;
      return new Response(next.raw ?? JSON.stringify(next.body ?? {}), {
        status: next.status,
        headers,
      });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://localhost:${server.port}`;
});

afterAll(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  server.stop(true);
});

beforeEach(() => {
  script = [{ status: 404, body: { message: "Not Found" } }];
  requests = [];
  __resetRateLimitStateForTests();
});

afterEach(() => {
  __resetRateLimitStateForTests();
});

const OCTOCAT = { login: "octocat", id: 583231, name: "The Octocat" };

describe("validateGitHubUsername", () => {
  test("a 200 is found, with the token as the bearer", async () => {
    script = [{ status: 200, body: OCTOCAT }];
    const out = await validateGitHubUsername("octocat", "tok-1");
    expect(out).toEqual({ status: "found", user: OCTOCAT });
    expect(requests).toEqual([{ path: "/users/octocat", authorization: "Bearer tok-1" }]);
  });

  test("a 404 is not_found, and is asked exactly once", async () => {
    const out = await validateGitHubUsername("no-such-handle", "tok");
    expect(out).toEqual({ status: "not_found" });
    expect(requests).toHaveLength(1);
  });

  test("a 502 followed by a 200 is found: the transport retried", async () => {
    script = [{ status: 502 }, { status: 200, body: OCTOCAT }];
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out).toEqual({ status: "found", user: OCTOCAT });
    expect(requests).toHaveLength(2);
  });

  test("a 429 with Retry-After 0 is retried at once, and the retry's 404 is not_found", async () => {
    script = [{ status: 429, retryAfter: "0" }, { status: 404 }];
    const out = await validateGitHubUsername("ghost", "tok");
    expect(out).toEqual({ status: "not_found" });
    expect(requests).toHaveLength(2);
  });

  test("a secondary rate limit (403) is retried", async () => {
    script = [
      {
        status: 403,
        body: { message: "You have exceeded a secondary rate limit." },
        retryAfter: "0",
      },
      { status: 200, body: OCTOCAT },
    ];
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out).toEqual({ status: "found", user: OCTOCAT });
    expect(requests).toHaveLength(2);
  });

  test("a 5xx that outlasts the retries is unavailable, never not_found", async () => {
    script = [{ status: 503 }];
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out).toEqual({ status: "unavailable", detail: "HTTP 503" });
    expect(requests).toHaveLength(2);
  });

  test("a 429 that outlasts the retries is unavailable", async () => {
    script = [{ status: 429, retryAfter: "0" }];
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out).toEqual({ status: "unavailable", detail: "HTTP 429" });
    expect(requests).toHaveLength(2);
  });

  test("a huge Retry-After does not hold the lookup open", async () => {
    script = [{ status: 429, retryAfter: "3600" }];
    const started = Date.now();
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out).toEqual({ status: "unavailable", detail: "HTTP 429" });
    expect(requests).toHaveLength(2);
    // One sleep, capped at 2 s; an hour would be 3,600,000 ms.
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  test("a 401 is unavailable and not retried", async () => {
    script = [{ status: 401, body: { message: "Bad credentials" } }];
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out).toEqual({ status: "unavailable", detail: "HTTP 401" });
    expect(requests).toHaveLength(1);
  });

  test("a 200 whose body is not JSON is unavailable, not found", async () => {
    script = [{ status: 200, raw: "<html>upstream error</html>" }];
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out.status).toBe("unavailable");
  });

  test("a thrown network error is unavailable", async () => {
    const dead = Bun.serve({ port: 0, fetch: () => new Response("") });
    const closedPort = dead.port;
    dead.stop(true);
    const g = globalThis as { NEMAR_GITHUB_API_URL?: string };
    const saved = g.NEMAR_GITHUB_API_URL;
    g.NEMAR_GITHUB_API_URL = `http://localhost:${closedPort}`;
    try {
      const out = await validateGitHubUsername("octocat", "tok");
      expect(out.status).toBe("unavailable");
    } finally {
      g.NEMAR_GITHUB_API_URL = saved;
    }
    expect(requests).toHaveLength(0);
  });

  test("a plain 403 (our token, not a rate limit) is unavailable and not retried", async () => {
    script = [{ status: 403, body: { message: "Resource not accessible by integration" } }];
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out).toEqual({ status: "unavailable", detail: "HTTP 403" });
    expect(requests).toHaveLength(1);
  });

  test("a rate-limit snapshot from an earlier response is honored: unavailable, no request", async () => {
    // The transport's shared bucket knows the budget is spent. An interactive
    // lookup must not sleep through the reset inside a signup request; it
    // reports the outage and sends nothing.
    script = [
      {
        status: 200,
        body: OCTOCAT,
      },
    ];
    const { __seedRateLimitStateForTests } = await import("../src/services/github/transport");
    __seedRateLimitStateForTests({
      resource: "core",
      remaining: 0,
      resetEpoch: Math.floor(Date.now() / 1000) + 600,
    });
    const out = await validateGitHubUsername("octocat", "tok");
    expect(out.status).toBe("unavailable");
    expect(requests).toHaveLength(0);
  });
});

/** Values that are not GitHub logins. None may reach the network. */
const MALFORMED_HANDLES = [
  "../user",
  "a/b",
  "x?y",
  "%2e%2e",
  "..%2fuser",
  "o".repeat(40),
  "-lead",
  "double--hyphen",
  "with space",
];

/** What the helper's own guard refuses: characters that cannot be in a login. A
 *  stored handle with a stray hyphen is still looked up (legacy rows), so those
 *  are not in this list; the route, which takes new input, refuses them. */
const HELPER_REFUSED_HANDLES = MALFORMED_HANDLES.filter(
  (h) => h !== "double--hyphen" && h !== "-lead",
);

describe("a malformed handle is never sent", () => {
  for (const handle of HELPER_REFUSED_HANDLES) {
    test(`validateGitHubUsername(${JSON.stringify(handle)}) is not_found with no request`, async () => {
      script = [{ status: 200, body: OCTOCAT }];
      expect(await validateGitHubUsername(handle, "tok")).toEqual({ status: "not_found" });
      expect(requests).toHaveLength(0);
    });
  }

  test("a stored handle with a doubled hyphen is still looked up, at /users/<handle> only", async () => {
    script = [{ status: 200, body: { ...OCTOCAT, login: "double--hyphen" } }];
    const out = await validateGitHubUsername("double--hyphen", "tok");
    expect(out.status).toBe("found");
    expect(requests.map((r) => r.path)).toEqual(["/users/double--hyphen"]);
  });

  test("a 39-character handle is still looked up, at /users/<handle> only", async () => {
    const handle = "o".repeat(39);
    script = [{ status: 200, body: { ...OCTOCAT, login: handle } }];
    const out = await validateGitHubUsername(handle, "tok");
    expect(out.status).toBe("found");
    expect(requests.map((r) => r.path)).toEqual([`/users/${handle}`]);
  });
});

describe("GET /auth/check-github", () => {
  function app() {
    const a = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    a.route("/auth", authRoutes);
    return a;
  }
  const env = () =>
    ({
      DB: realD1(freshDb()),
      ENVIRONMENT: "test",
      GITHUB_ADMIN_PAT: "test-pat-never-used-against-a-real-host",
    }) as unknown as Bindings;

  test("a handle GitHub does not have is valid:false with a 200", async () => {
    const res = await app().request("/auth/check-github?username=ghost", {}, env());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ valid: false, registered: false });
  });

  test("a blip the transport absorbs is invisible to the caller", async () => {
    script = [{ status: 500 }, { status: 200, body: OCTOCAT }];
    const res = await app().request("/auth/check-github?username=octocat", {}, env());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ valid: true, username: "octocat" });
  });

  test("an outage is a 503, not valid:false", async () => {
    script = [{ status: 503 }];
    const res = await app().request("/auth/check-github?username=octocat", {}, env());
    expect(res.status).toBe(503);
    expect((await res.json()) as { error: string }).toMatchObject({
      error: "Unable to verify GitHub username",
    });
  });

  for (const handle of MALFORMED_HANDLES) {
    test(`a malformed handle ${JSON.stringify(handle)} is a 400 and sends nothing`, async () => {
      script = [{ status: 200, body: OCTOCAT }];
      const res = await app().request(
        `/auth/check-github?username=${encodeURIComponent(handle)}`,
        {},
        env(),
      );
      expect(res.status).toBe(400);
      expect(requests).toHaveLength(0);
    });
  }

  test("an unencoded path-like value is a 400 and sends nothing", async () => {
    script = [{ status: 200, body: OCTOCAT }];
    const res = await app().request("/auth/check-github?username=../user", {}, env());
    expect(res.status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  test("a missing or blank handle is a 400 and sends nothing", async () => {
    for (const q of ["", "?username=", "?username=%20%20", "?username=@"]) {
      const res = await app().request(`/auth/check-github${q}`, {}, env());
      expect(res.status).toBe(400);
    }
    expect(requests).toHaveLength(0);
  });

  test("a pasted @handle is normalized and looked up at /users/<handle>", async () => {
    script = [{ status: 200, body: OCTOCAT }];
    const res = await app().request("/auth/check-github?username=%40octocat", {}, env());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ valid: true, username: "octocat" });
    expect(requests.map((r) => r.path)).toEqual(["/users/octocat"]);
  });
});
