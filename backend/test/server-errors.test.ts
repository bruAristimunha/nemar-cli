/**
 * Unsampled failure records (#2634, part of #2633; ADR 0151): `recordServerErrors`, the first middleware
 * on the entry point's `app`, writes one Analytics Engine point for every response at or above 500 on
 * every host, with the ray id and a bounded reason, and removes the internal reason header from every
 * response; `recordHandlerFailures` writes one for a throw from the queue, email or scheduled handler and
 * rethrows. Per-isolate caps per kind (120 points a minute for responses, 5 for maintenance, 20 for each
 * handler) count what they suppress on the next point of the same kind.
 *
 * The first describes drive the REAL entry point (`worker.fetch`, `worker.queue`, `worker.email`,
 * `worker.scheduled`) with a real D1 (every migration applied) and the local S3 stand-in
 * (`helpers/s3-manifest-standin.ts`, a real HTTP server reached through `S3_ENDPOINT_URL`). For the
 * chunked fallback, a small listing front (`startListingFront`) answers S3's ListObjectsV2 and passes
 * every other request to the stand-in, which has no listing. The `ANALYTICS_ERRORS` binding is one whose
 * `writeDataPoint` appends to an array, the accepted Analytics Engine test binding (`mcp-metrics.test.ts`).
 * The later describes mount `recordServerErrors` on a Hono app exactly as `index.ts` does, for the paths
 * no route of the entry point reaches on demand (a throw that escapes every error handler, a response
 * with immutable headers), and test the pure helpers. Noisy routes run inside `logged`, which only keeps
 * their log lines out of the test output.
 *
 * MUTATIONS (each fails a test below): delete `app.use("*", recordServerErrors)` in `index.ts` (case a);
 * change `>= 500` to `> 503` in the middleware (case a); stop removing the reason header (case a);
 * remove the cap (case f); record `url.pathname` instead of `c.req.path` (the escaped route name case).
 *
 * CI TIER: unit-pure. A D1 in memory and loopback HTTP stand-ins; no process is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Server } from "bun";
import { Hono } from "hono";
import worker from "../src/index";
import {
  ERROR_METHOD_MAX,
  ERROR_PATH_MAX,
  ERROR_POINTS_PER_MINUTE,
  ERROR_RAY_MAX,
  ERROR_REASON_HEADER,
  __resetServerErrorCapForTests,
  buildErrorDataPoint,
  capKindOf,
  datasetIdOfPath,
  exceptionReason,
  recordFailure,
  recordHandlerFailures,
  recordServerErrors,
} from "../src/middleware/server-errors";
import { createMcpRoutes } from "../src/routes/mcp";
import { createZarrDataRoutes } from "../src/routes/zarr-data";
import { __resetHeadRefusalDiagnosticCapForTests } from "../src/services/chunked-delivery";
import { resetManifestAnswerMemo } from "../src/services/manifest-source";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";
import { type S3ManifestStandin, startS3ManifestStandin } from "./helpers/s3-manifest-standin";

const ID = "nm000777";
const HASH = "ab".repeat(32);
const KEY = `SHA256E-s10--${HASH}.set`;
const FILE = "sub-01/eeg/sub-01_task-rest_eeg.set";
const OBJECT_PATH = `/${ID}/objects/${KEY}`;
const MANIFEST_PATH = `/${ID}/version/v1.0.0.json`;
const FILE_URL = `https://data.nemar.org/${ID}/v1.0.0/${FILE}`;
const RAY = "8f1e2d3c4b5a6978-ORD";
const MANIFEST = JSON.stringify({
  dataset_id: ID,
  version: "1.0.0",
  doi: null,
  concept_doi: null,
  created: "2026-11-01T00:00:00Z",
  files: { [FILE]: { key: KEY, size: 10, checksum: `sha256:${HASH}` } },
});

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

/** An Analytics Engine binding whose `writeDataPoint` appends to an array. */
function recorder(): { binding: AnalyticsEngineDataset; points: AnalyticsEngineDataPoint[] } {
  const points: AnalyticsEngineDataPoint[] = [];
  const binding = {
    writeDataPoint: (point?: AnalyticsEngineDataPoint) => {
      if (point) points.push(point);
    },
  } as AnalyticsEngineDataset;
  return { binding, points };
}

/** A binding whose every write fails, as an unavailable Analytics Engine would. */
const failingBinding = {
  writeDataPoint: () => {
    throw new Error("Analytics Engine unavailable");
  },
} as AnalyticsEngineDataset;

/** A thrown value (not an `Error`, so Hono rethrows it) whose `name` getter throws. */
function throwingName(): object {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (key === "name") throw new Error("the name getter threw");
        return undefined;
      },
    },
  );
}

/**
 * A loopback front for the S3 stand-in that answers ListObjectsV2 (`GET /?list-type=2`) from `listed`
 * (full object keys and sizes) and passes every other request through to the stand-in unchanged.
 */
function startListingFront(listed: [string, number][]): { url: string; stop(): void } {
  const server: Server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const contents = listed
          .filter(([key]) => key.startsWith(prefix))
          .map(
            ([key, size]) =>
              `<Contents><Key>${encodeURIComponent(key)}</Key><Size>${size}</Size></Contents>`,
          )
          .join("");
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`,
          { headers: { "Content-Type": "application/xml" } },
        );
      }
      const upstream = await fetch(`${s3.url}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
      });
      return new Response(req.method === "HEAD" ? null : await upstream.arrayBuffer(), {
        status: upstream.status,
        headers: upstream.headers,
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

let s3: S3ManifestStandin;
let db: Database;
let rec: ReturnType<typeof recorder>;

beforeAll(() => {
  s3 = startS3ManifestStandin();
});

afterAll(() => {
  s3.stop();
});

beforeEach(() => {
  db = freshDb();
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
     VALUES (?, ?, 1, 'active', 'public', 0)`,
  ).run(ID, ID);
  db.prepare(
    `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
     VALUES (?, '1.0.0', ?, 'ezid', '2026-11-01 00:00:00')`,
  ).run(ID, `10.5072/FK2${ID}`);
  s3.put(MANIFEST_PATH, MANIFEST);
  s3.remove(OBJECT_PATH);
  s3.setFixedStatus(OBJECT_PATH, null);
  s3.log.length = 0;
  resetManifestAnswerMemo();
  __resetServerErrorCapForTests();
  // Case (a) expects the diagnostic GET (#2656), whatever another file spent of its cap.
  __resetHeadRefusalDiagnosticCapForTests();
  rec = recorder();
});

/** `development` takes the documented rate-limit bypass (`caches.default` does not exist under bun:test). */
function env(extra: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "development",
    DATA_BASE_URL: "https://data.nemar.org",
    S3_ENDPOINT_URL: s3.url,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
    ANALYTICS_ERRORS: rec.binding,
    ...extra,
  } as Bindings;
}

/** A request as the platform hands it over: the `cf-ray` header and `request.cf.colo`. */
function platformRequest(url: string, init: RequestInit = {}): Request {
  const request = new Request(url, {
    ...init,
    headers: { "cf-ray": RAY, ...(init.headers as Record<string, string> | undefined) },
  });
  Object.defineProperty(request, "cf", { value: { colo: "ORD" } });
  return request;
}

/** `worker.fetch` with its log lines kept out of the test output. */
async function quietFetch(request: Request, e: Bindings): Promise<Response> {
  let res: Response | undefined;
  await logged(async () => {
    res = await worker.fetch(request, e, ctx);
  });
  return res as Response;
}

describe("the entry point records every 5xx (#2634)", () => {
  test("(a) a data-host GET whose plain object answers the signed HEAD with 403: 503, no reason header, one point", async () => {
    s3.setFixedStatus(OBJECT_PATH, 403);
    const res = await quietFetch(platformRequest(`${FILE_URL}?token=not-recorded`), env());

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "Unable to check stored object availability",
      dataset_id: ID,
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    // The S3 HEAD really was signed and really was refused; the diagnostic GET (#2656) followed it.
    expect(s3.log.filter((r) => r.path === OBJECT_PATH)).toEqual([
      expect.objectContaining({ method: "HEAD", signed: true, status: 403 }),
      expect.objectContaining({ method: "GET", signed: true, status: 403 }),
    ]);
    expect(rec.points).toEqual([
      {
        indexes: [ID],
        blobs: ["data", "GET", `/${ID}/v1.0.0/${FILE}`, RAY, "ORD", ID, "annex-head-403"],
        doubles: [503, 0],
      },
    ]);
  });

  test("(b) the same request with the object present: a 302 and no point", async () => {
    s3.put(OBJECT_PATH, "0123456789");
    const res = await quietFetch(platformRequest(FILE_URL, { redirect: "manual" }), env());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain(`${ID}/objects/${KEY}`);
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points).toEqual([]);
  });

  test("(c) a request whose handler throws: one point with an `exception:` reason", async () => {
    // No D1 binding: the data route's dataset lookup throws, and `api.onError` answers 500.
    const res = await quietFetch(platformRequest(FILE_URL), env({ DB: undefined }));
    expect(res.status).toBe(500);
    expect((await res.json()) as { error: string }).toMatchObject({
      error: "Internal Server Error",
    });
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points).toHaveLength(1);
    expect(rec.points[0]?.indexes).toEqual([ID]);
    expect(rec.points[0]?.blobs?.[0]).toBe("data");
    expect(rec.points[0]?.blobs?.[6]).toBe("exception:TypeError");
    expect(rec.points[0]?.doubles).toEqual([500, 0]);
  });

  test("(d) the 503 with no ANALYTICS_ERRORS binding: the same response, nothing thrown", async () => {
    s3.setFixedStatus(OBJECT_PATH, 403);
    const recorded = await quietFetch(platformRequest(FILE_URL), env());
    resetManifestAnswerMemo();
    const unbound = await quietFetch(
      platformRequest(FILE_URL),
      env({ ANALYTICS_ERRORS: undefined }),
    );
    expect(unbound.status).toBe(recorded.status);
    expect(await unbound.text()).toBe(await recorded.text());
    expect([...unbound.headers.entries()]).toEqual([...recorded.headers.entries()]);
    expect(unbound.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points).toHaveLength(1);
  });

  test("(d') a throwing writeDataPoint changes nothing, and the lost failure is carried on the next point", async () => {
    const maintenance = { MAINTENANCE_MODE: "full" } as const;
    const res = await quietFetch(
      platformRequest("https://api.nemar.org/datasets"),
      env({ ...maintenance, ANALYTICS_ERRORS: failingBinding }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    await quietFetch(platformRequest("https://api.nemar.org/datasets"), env(maintenance));
    expect(rec.points.map((p) => p.doubles)).toEqual([[503, 1]]);
  });

  test("(e) maintenance mode `full`: the 503 is recorded with reason `maintenance`", async () => {
    const res = await quietFetch(
      platformRequest("https://api.nemar.org/datasets"),
      env({ MAINTENANCE_MODE: "full" }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points).toEqual([
      {
        indexes: ["api:503"],
        blobs: ["api", "GET", "/datasets", RAY, "ORD", "", "maintenance"],
        doubles: [503, 0],
      },
    ]);
  });

  test("(f) 130 failing responses in one minute write 120 points; the next minute's first carries the 10", async () => {
    // No D1 binding, so each request fails fast with a 500 and no upstream call.
    const failing = env({ DB: undefined });
    try {
      setSystemTime(new Date("2026-12-02T12:00:05Z"));
      const statuses: number[] = [];
      await logged(async () => {
        for (let i = 0; i < 130; i++) {
          statuses.push((await worker.fetch(platformRequest(FILE_URL), failing, ctx)).status);
        }
      });
      expect(statuses).toEqual(Array(130).fill(500));
      expect(ERROR_POINTS_PER_MINUTE.response).toBe(120);
      expect(rec.points).toHaveLength(120);
      expect(rec.points.every((p) => p.doubles?.[1] === 0)).toBe(true);

      setSystemTime(new Date("2026-12-02T12:01:00Z"));
      await quietFetch(platformRequest(FILE_URL), failing);
      expect(rec.points).toHaveLength(121);
      expect(rec.points.at(-1)?.doubles).toEqual([500, 10]);

      // The count was handed over once: the next point carries none.
      await quietFetch(platformRequest(FILE_URL), failing);
      expect(rec.points.at(-1)?.doubles).toEqual([500, 0]);
    } finally {
      setSystemTime();
    }
  });

  test("(f) maintenance refusals have their own cap of 5 and do not use up the responses' cap", async () => {
    try {
      setSystemTime(new Date("2026-12-02T12:00:05Z"));
      const maintenance = env({ MAINTENANCE_MODE: "full" });
      for (let i = 0; i < 8; i++) {
        await quietFetch(platformRequest("https://api.nemar.org/datasets"), maintenance);
      }
      expect(ERROR_POINTS_PER_MINUTE.maintenance).toBe(5);
      expect(rec.points.map((p) => p.blobs?.[6])).toEqual(Array(5).fill("maintenance"));

      // Same minute: a response failure still writes, because it counts against its own cap.
      await quietFetch(platformRequest(FILE_URL), env({ DB: undefined }));
      expect(rec.points.at(-1)?.blobs?.[6]).toBe("exception:TypeError");
      expect(rec.points.at(-1)?.doubles).toEqual([500, 0]);

      setSystemTime(new Date("2026-12-02T12:01:00Z"));
      await quietFetch(platformRequest("https://api.nemar.org/datasets"), maintenance);
      expect(rec.points.at(-1)?.doubles).toEqual([503, 3]);
    } finally {
      setSystemTime();
    }
  });

  test("(f) each handler kind has its own cap of 20, so a flood of responses cannot starve it", async () => {
    const brokenBatch = {
      queue: "nemar-email-events",
      messages: undefined,
    } as unknown as MessageBatch<unknown>;
    try {
      setSystemTime(new Date("2026-12-02T12:00:05Z"));
      const failing = env({ DB: undefined });
      await logged(async () => {
        for (let i = 0; i < 125; i++) await worker.fetch(platformRequest(FILE_URL), failing, ctx);
      });
      expect(rec.points).toHaveLength(120);

      for (let i = 0; i < 25; i++) {
        await worker.queue(brokenBatch, env(), ctx).catch(() => {});
      }
      expect(ERROR_POINTS_PER_MINUTE.queue).toBe(20);
      expect(rec.points.filter((p) => p.blobs?.[0] === "queue")).toHaveLength(20);

      // Another handler kind still writes in the same minute.
      await logged(async () => {
        await worker
          .scheduled({ cron: "*/30 * * * *" } as ScheduledEvent, env(), {
            waitUntil() {
              throw new RangeError("ctx");
            },
          } as unknown as ExecutionContext)
          .catch(() => {});
      });
      expect(rec.points.at(-1)?.blobs?.[0]).toBe("scheduled");

      setSystemTime(new Date("2026-12-02T12:01:00Z"));
      await worker.queue(brokenBatch, env(), ctx).catch(() => {});
      expect(rec.points.at(-1)?.blobs?.[0]).toBe("queue");
      expect(rec.points.at(-1)?.doubles).toEqual([500, 5]);
    } finally {
      setSystemTime();
    }
  });

  test("(g) an email invocation whose work throws: one `email` point, and the error still propagates", async () => {
    const failure = new RangeError("raw message stream reset");
    const message = {
      from: "sender@example.org",
      to: "support@nemar.org",
      headers: new Headers(),
      rawSize: 10,
      raw: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(failure);
        },
      }),
      setReject: () => {
        throw new Error("a stored message is never rejected");
      },
    } as unknown as ForwardableEmailMessage;
    // The raw stream fails before the bucket is reached: any use of it would throw a different error.
    const unreachable = new Proxy(
      {},
      {
        get: () => {
          throw new Error("MAIL_INBOUND must not be reached");
        },
      },
    ) as R2Bucket;

    let thrown: unknown;
    try {
      await worker.email(message, env({ DB: undefined, MAIL_INBOUND: unreachable }));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe("raw message stream reset");
    expect(rec.points).toEqual([
      {
        indexes: ["email:500"],
        blobs: ["email", "", "email", "", "", "", "exception:RangeError"],
        doubles: [500, 0],
      },
    ]);
  });

  test("(g) a queue batch the dispatcher cannot read: one `queue` point, and the error still propagates", async () => {
    const batch = {
      queue: "nemar-email-events",
      messages: undefined,
    } as unknown as MessageBatch<unknown>;
    await expect(worker.queue(batch, env(), ctx)).rejects.toBeInstanceOf(TypeError);
    expect(rec.points).toEqual([
      {
        indexes: ["queue:500"],
        blobs: ["queue", "", "nemar-email-events", "", "", "", "exception:TypeError"],
        doubles: [500, 0],
      },
    ]);
  });

  test("(g) a scheduled tick whose execution context refuses work: one `scheduled` point, and the error propagates", async () => {
    // `*/30 * * * *` is the auto-import tick; with AUTO_IMPORT_ENABLED unset the tick itself only logs.
    const refusing = {
      waitUntil() {
        throw new RangeError("ctx");
      },
    } as unknown as ExecutionContext;
    let thrown: unknown;
    await logged(async () => {
      try {
        await worker.scheduled({ cron: "*/30 * * * *" } as ScheduledEvent, env(), refusing);
      } catch (err) {
        thrown = err;
      }
    });
    expect(thrown).toBeInstanceOf(RangeError);
    expect(rec.points).toEqual([
      {
        indexes: ["scheduled:500"],
        blobs: ["scheduled", "", "*/30 * * * *", "", "", "", "exception:RangeError"],
        doubles: [500, 0],
      },
    ]);
  });

  test("a zarr-host 5xx is seen too, with the zarr sub-app's own exception reason", async () => {
    // `zarr.nemar.org/catalog.json` reads the edge cache first; with no Cache API that read throws and
    // the zarr sub-app's own `onError` answers 500, before any upstream request.
    const saved = (globalThis as { caches?: unknown }).caches;
    (globalThis as { caches?: unknown }).caches = undefined;
    let res: Response;
    try {
      res = await quietFetch(platformRequest("https://zarr.nemar.org/catalog.json"), env());
    } finally {
      (globalThis as { caches?: unknown }).caches = saved;
    }
    expect(res.status).toBe(500);
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points).toEqual([
      {
        indexes: ["zarr:500"],
        blobs: ["zarr", "GET", "/catalog.json", RAY, "ORD", "", "exception:TypeError"],
        doubles: [500, 0],
      },
    ]);
  });

  test("a 4xx is not recorded", async () => {
    const res = await quietFetch(
      platformRequest(`https://data.nemar.org/${ID}/v1.0.0/no/such/file.set`),
      env(),
    );
    expect(res.status).toBe(404);
    expect(rec.points).toEqual([]);
  });

  test("an oversized git file answers 410 without a server-failure point", async () => {
    const gitKey = `git:${"ab".repeat(20)}`;
    s3.put(
      MANIFEST_PATH,
      JSON.stringify({
        ...JSON.parse(MANIFEST),
        files: { [FILE]: { key: gitKey, size: 32 * 1024 * 1024 + 1, checksum: gitKey } },
      }),
    );

    const res = await quietFetch(
      platformRequest(FILE_URL),
      env({ GITHUB_ADMIN_PAT: "test-pat", GITHUB_RAW_BASE: s3.url }),
    );
    expect({
      status: res.status,
      points: rec.points.map((point) => ({ status: point.doubles?.[0], reason: point.blobs?.[6] })),
    }).toEqual({ status: 410, points: [] });
    expect(await res.json()).toMatchObject({ reason: "too_large_in_git" });
  });
});

describe("each annex reason, through the entry point", () => {
  async function reasonFor(
    request: Request,
    e: Bindings = env(),
  ): Promise<[number, string | undefined]> {
    const res = await quietFetch(request, e);
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points).toHaveLength(1);
    return [res.status, rec.points[0]?.blobs?.[6]];
  }

  test("a HEAD that answers 500 is `annex-head-status`", async () => {
    s3.setFixedStatus(OBJECT_PATH, 500);
    expect(await reasonFor(platformRequest(FILE_URL))).toEqual([503, "annex-head-status"]);
  });

  test("an object one byte longer than the manifest says is `annex-mismatch`", async () => {
    s3.put(OBJECT_PATH, "0123456789A");
    expect(await reasonFor(platformRequest(FILE_URL))).toEqual([502, "annex-mismatch"]);
  });

  test("an absent object whose chunk listing fails is `annex-fetch-error`", async () => {
    // The stand-in answers the listing request (`GET /?list-type=2`) with 404, which the listing throws on.
    expect(await reasonFor(platformRequest(FILE_URL))).toEqual([503, "annex-fetch-error"]);
  });

  test("a streamed GET that answers 403 is `annex-get-status`", async () => {
    // A Range the route will not pass to S3 (If-Range does not match) sends it down the streamed path:
    // the HEAD succeeds, then the plain object's GET is refused.
    s3.put(OBJECT_PATH, "0123456789");
    s3.setFixedStatus(OBJECT_PATH, 403, "GET");
    const request = platformRequest(FILE_URL, {
      headers: { Range: "bytes=0-1", "If-Range": '"another-etag"' },
    });
    expect(await reasonFor(request)).toEqual([503, "annex-get-status"]);
    expect(s3.log.filter((r) => r.path === OBJECT_PATH).map((r) => [r.method, r.status])).toEqual([
      ["HEAD", 200],
      ["GET", 403],
    ]);
  });

  test("no plain object and no chunk is `annex-missing`", async () => {
    const front = startListingFront([]);
    try {
      expect(
        await reasonFor(platformRequest(FILE_URL), env({ S3_ENDPOINT_URL: front.url })),
      ).toEqual([502, "annex-missing"]);
    } finally {
      front.stop();
    }
  });

  test("an incomplete chunk set is `annex-chunks`", async () => {
    // Chunk 1 of 3 (4-byte chunks of a 10-byte file) is all there is.
    const front = startListingFront([[`${ID}/objects/SHA256E-s10-S4-C1--${HASH}.set`, 4]]);
    try {
      expect(
        await reasonFor(platformRequest(FILE_URL), env({ S3_ENDPOINT_URL: front.url })),
      ).toEqual([502, "annex-chunks"]);
    } finally {
      front.stop();
    }
  });
});

describe("index.ts wires both recorders", () => {
  const source = readFileSync(join(import.meta.dir, "../src/index.ts"), "utf8");

  test("`recordServerErrors` is the first middleware on `app`, before the host fork", () => {
    const appStart = source.indexOf("const app = new Hono");
    const firstUse = source.indexOf("app.use(", appStart);
    expect(appStart).toBeGreaterThan(-1);
    expect(source.startsWith('app.use("*", recordServerErrors);', firstUse)).toBe(true);
    expect(source.indexOf("resolveHostRoute(", appStart)).toBeGreaterThan(firstUse);
  });

  test("the default export's queue, email and scheduled handlers all go through `recordHandlerFailures`", () => {
    // The default export is `guardD1Handlers` around this object ("A transient backend condition answers
    // 503 with Retry-After"), so the handlers' throws are still recorded exactly as before.
    const start = source.indexOf("const workerHandlers = recordHandlerFailures({");
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start);
    expect(body.trimEnd()).toEndWith(
      "});\n\nexport default guardD1Handlers(heartbeatHandlers(workerHandlers));",
    );
    for (const handler of ["async queue(", "async email(", "async scheduled("]) {
      expect(body).toContain(handler);
      expect(source.indexOf(handler)).toBeGreaterThan(start);
    }
    expect(source.match(/^export default /gm)).toHaveLength(1);
  });
});

describe("the zarr and mcp sub-apps label their own 500s", () => {
  test.each([
    ["zarr", () => createZarrDataRoutes()],
    ["mcp", () => createMcpRoutes()],
  ])(
    "%s: a throw answered by the sub-app's onError carries `exception:<name>`",
    async (_name, make) => {
      // A test-only route on the real sub-app, so its real `onError` answers. Called directly, without
      // the entry point, so the header the entry point would remove is still visible here.
      const subApp = make();
      subApp.get("/boom", () => {
        throw new SyntaxError("boom");
      });
      let res: Response | undefined;
      await logged(async () => {
        res = await subApp.fetch(new Request("https://sub.example/boom"), env(), ctx);
      });
      expect(res?.status).toBe(500);
      expect(res?.headers.get(ERROR_REASON_HEADER)).toBe("exception:SyntaxError");
    },
  );
});

describe("recordHandlerFailures", () => {
  const event = { cron: "0 3 * * *", scheduledTime: 0 } as unknown as ScheduledEvent;
  const batch = { queue: "nemar-email-events", messages: [] } as unknown as MessageBatch<unknown>;

  test("a throw from queue or scheduled writes one point of that kind and is rethrown", async () => {
    const handlers = recordHandlerFailures({
      fetch: () => new Response(null),
      queue: async () => {
        throw new SyntaxError("bad body");
      },
      email: async () => {},
      scheduled: async () => {
        throw new TypeError("job failed");
      },
    });
    const e = env();
    await expect(handlers.queue(batch, e, ctx)).rejects.toThrow("bad body");
    await expect(handlers.scheduled(event, e, ctx)).rejects.toThrow("job failed");
    expect(rec.points).toEqual([
      {
        indexes: ["queue:500"],
        blobs: ["queue", "", "nemar-email-events", "", "", "", "exception:SyntaxError"],
        doubles: [500, 0],
      },
      {
        indexes: ["scheduled:500"],
        blobs: ["scheduled", "", "0 3 * * *", "", "", "", "exception:TypeError"],
        doubles: [500, 0],
      },
    ]);
  });

  test("recording never masks the handler's error: no env, no cron, no batch", async () => {
    const original = new URIError("the handler's own error");
    const handlers = recordHandlerFailures({
      fetch: () => new Response(null),
      queue: async () => {
        throw original;
      },
      email: async () => {},
      scheduled: async () => {
        throw original;
      },
    });
    const noEnv = undefined as unknown as Bindings;
    await expect(
      handlers.queue(undefined as unknown as MessageBatch<unknown>, noEnv, ctx),
    ).rejects.toBe(original);
    await expect(handlers.scheduled({} as ScheduledEvent, noEnv, ctx)).rejects.toBe(original);
    await expect(handlers.scheduled({} as ScheduledEvent, env(), ctx)).rejects.toBe(original);
    expect(rec.points.map((p) => p.blobs?.[2])).toEqual([""]);
    // A failing Analytics Engine write does not replace the handler's error either.
    const failing = env({ ANALYTICS_ERRORS: failingBinding });
    await expect(handlers.queue(batch, failing, ctx)).rejects.toBe(original);
  });

  test("handlers that succeed write nothing, and fetch passes through untouched", async () => {
    const fetch = () => new Response("ok");
    const seen: string[] = [];
    const handlers = recordHandlerFailures({
      fetch,
      queue: async (b) => {
        seen.push(b.queue);
      },
      email: async () => {
        seen.push("email");
      },
      scheduled: async (ev) => {
        seen.push(ev.cron);
      },
    });
    const e = env();
    await handlers.queue(batch, e, ctx);
    await handlers.email({} as ForwardableEmailMessage, e);
    await handlers.scheduled(event, e, ctx);
    expect(seen).toEqual(["nemar-email-events", "email", "0 3 * * *"]);
    expect(handlers.fetch).toBe(fetch);
    expect(rec.points).toEqual([]);
  });
});

describe("recordServerErrors on an app mounted as index.ts mounts it", () => {
  function app(route: (a: Hono<{ Bindings: Bindings; Variables: Variables }>) => void) {
    const a = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    a.use("*", recordServerErrors);
    route(a);
    return a;
  }

  test("a throw that escapes every error handler is recorded as a 500 and rethrown", async () => {
    // Hono hands only an `Error` to an error handler; anything else is rethrown through `next()`.
    const a = app((h) =>
      h.get("/datasets/:id", () => {
        throw "not an Error";
      }),
    );
    let thrown: unknown;
    try {
      await a.fetch(platformRequest(`https://api.nemar.org/datasets/${ID}`), env(), ctx);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBe("not an Error");
    expect(rec.points).toEqual([
      {
        indexes: [ID],
        blobs: ["api", "GET", `/datasets/${ID}`, RAY, "ORD", ID, "exception:Error"],
        doubles: [500, 0],
      },
    ]);
  });

  test("a throw Hono's own handler answers is recorded with the error's name", async () => {
    const a = app((h) =>
      h.get("/x", () => {
        throw new RangeError("out of range");
      }),
    );
    let res: Response | undefined;
    await logged(async () => {
      res = await a.fetch(platformRequest("https://api.nemar.org/x"), env(), ctx);
    });
    expect(res?.status).toBe(500);
    expect(rec.points[0]?.blobs?.[6]).toBe("exception:RangeError");
    expect(rec.points[0]?.indexes).toEqual(["api:500"]);
  });

  test("a response with immutable headers is rebuilt without the reason header, all else kept", async () => {
    class ImmutableHeaders extends Headers {
      override delete(): void {
        throw new TypeError("Can't modify immutable headers.");
      }
      override set(): void {
        throw new TypeError("Can't modify immutable headers.");
      }
    }
    const a = app((h) =>
      h.get("/x", () => {
        const res = new Response("upstream body", {
          status: 502,
          statusText: "Bad Gateway",
          headers: { "x-kept": "1", [ERROR_REASON_HEADER]: "annex-fetch-error" },
        });
        Object.defineProperty(res, "headers", { value: new ImmutableHeaders(res.headers) });
        return res;
      }),
    );
    const res = await a.fetch(platformRequest("https://api.nemar.org/x"), env(), ctx);
    expect(res.status).toBe(502);
    expect(res.statusText).toBe("Bad Gateway");
    expect(await res.text()).toBe("upstream body");
    expect(res.headers.get("x-kept")).toBe("1");
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points[0]?.blobs?.[6]).toBe("annex-fetch-error");
  });

  test("the reason header is removed from a response below 500 too, and nothing is recorded", async () => {
    const a = app((h) =>
      h.get("/x", (c) => {
        c.header(ERROR_REASON_HEADER, "maintenance");
        return c.text("fine");
      }),
    );
    const res = await a.fetch(platformRequest("https://api.nemar.org/x"), env(), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get(ERROR_REASON_HEADER)).toBeNull();
    expect(rec.points).toEqual([]);
  });

  test("a reason outside the vocabulary, or none, is recorded as `unclassified`", async () => {
    const a = app((h) => {
      h.get("/odd", (c) => {
        c.header(ERROR_REASON_HEADER, "anything a response might carry");
        return c.text("x", 500);
      });
      h.get("/none", (c) => c.text("x", 504));
    });
    await a.fetch(platformRequest("https://api.nemar.org/odd"), env(), ctx);
    await a.fetch(platformRequest("https://api.nemar.org/none"), env(), ctx);
    expect(rec.points.map((p) => [p.blobs?.[6], p.doubles?.[0]])).toEqual([
      ["unclassified", 500],
      ["unclassified", 504],
    ]);
  });

  test("the path is redacted, cut to 512 characters, and never carries the query string; the ray is cut to 64", async () => {
    const job = `job_${"a1".repeat(12)}`;
    const token = "0123456789abcdef".repeat(4);
    const a = app((h) => {
      h.post("/webhooks/tapis/:job/:token", (c) => c.text("x", 500));
      h.get("/long/*", (c) => c.text("x", 500));
    });
    await a.fetch(
      platformRequest(`https://api.nemar.org/webhooks/tapis/${job}/${token}?secret=1`, {
        method: "POST",
      }),
      env(),
      ctx,
    );
    await a.fetch(
      platformRequest(`https://api.nemar.org/long/${"a".repeat(600)}`, {
        headers: { "cf-ray": "r".repeat(100) },
      }),
      env(),
      ctx,
    );
    expect(rec.points[0]?.blobs?.slice(1, 3)).toEqual([
      "POST",
      `/webhooks/tapis/${job}/[redacted]`,
    ]);
    expect(JSON.stringify(rec.points[0])).not.toContain(token);
    expect(JSON.stringify(rec.points[0])).not.toContain("secret");
    expect(rec.points[1]?.blobs?.[2]).toHaveLength(ERROR_PATH_MAX);
    expect(rec.points[1]?.blobs?.[3]).toBe("r".repeat(ERROR_RAY_MAX));
  });

  test("a route name with an escaped letter is redacted as the route Hono served, a malformed escape too", async () => {
    // Hono routes on `c.req.path`, decoded by `decodeURI` (run by run when the whole path will not decode),
    // so these three requests reach the Tapis and unsubscribe handlers; the raw `url.pathname` keeps `%74`
    // and `%75`, which `redactSecretPaths` does not match. The `%E0%A4%A` tail makes the whole-path
    // `decodeURI` throw, so a `try { decodeURI }` fallback to the raw path would keep the token there.
    const job = `job_${"a1".repeat(12)}`;
    const token = "0123456789abcdef".repeat(4);
    const mailToken = `v1.7.news.42.${"A".repeat(43)}`;
    const a = app((h) => {
      h.post("/webhooks/tapis/:job/:token", (c) => c.text("x", 500));
      h.get("/mail/unsubscribe/:token", (c) => c.text("x", 500));
    });
    const requested = [
      [`https://api.nemar.org/webhooks/%74apis/${job}/${token}`, "POST"],
      [`https://api.nemar.org/webhooks/%74apis/${job}/${token}%E0%A4%A`, "POST"],
      [`https://api.nemar.org/mail/%75nsubscribe/${mailToken}`, "GET"],
    ] as const;
    for (const [url, method] of requested) {
      const res = await a.fetch(platformRequest(url, { method }), env(), ctx);
      expect(res.status).toBe(500);
    }
    expect(rec.points.map((p) => [p.blobs?.[1], p.blobs?.[2], p.doubles?.[0]])).toEqual([
      ["POST", `/webhooks/tapis/${job}/[redacted]`, 500],
      ["POST", `/webhooks/tapis/${job}/[redacted]`, 500],
      ["GET", "/mail/unsubscribe/[redacted]", 500],
    ]);
    const recorded = JSON.stringify(rec.points);
    expect(recorded).not.toContain(token);
    expect(recorded).not.toContain(mailToken);
  });
});

describe("the pure helpers", () => {
  test("exceptionReason keeps a plain identifier and falls back to `exception:Error`", () => {
    expect(exceptionReason(new TypeError("x"))).toBe("exception:TypeError");
    expect(exceptionReason({ name: "D1Error" })).toBe("exception:D1Error");
    expect(exceptionReason("a string")).toBe("exception:Error");
    expect(exceptionReason(null)).toBe("exception:Error");
    expect(exceptionReason({ name: "Bad Name!" })).toBe("exception:Error");
    expect(exceptionReason({ name: "1Leading" })).toBe("exception:Error");
    expect(exceptionReason({ name: `A${"b".repeat(39)}` })).toBe(`exception:A${"b".repeat(39)}`);
    expect(exceptionReason({ name: `A${"b".repeat(40)}` })).toBe("exception:Error");
    expect(exceptionReason(throwingName())).toBe("exception:Error");
  });

  test("a thrown value whose `name` getter throws is rethrown itself, through the middleware and the handler wrapper", async () => {
    const thrown = throwingName();
    const a = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    a.use("*", recordServerErrors);
    a.get("/x", () => {
      throw thrown;
    });
    await expect(a.fetch(platformRequest("https://api.nemar.org/x"), env(), ctx)).rejects.toBe(
      thrown,
    );
    const handlers = recordHandlerFailures({
      fetch: () => new Response(null),
      queue: async () => {
        throw thrown;
      },
      email: async () => {},
      scheduled: async () => {},
    });
    const batch = { queue: "q", messages: [] } as unknown as MessageBatch<unknown>;
    await expect(handlers.queue(batch, env(), ctx)).rejects.toBe(thrown);
    expect(rec.points.map((p) => p.blobs?.[6])).toEqual(["exception:Error", "exception:Error"]);
  });

  test("datasetIdOfPath reads the data host's first segment and the api host's data and datasets routes", () => {
    expect(datasetIdOfPath("data", `/${ID}/v1.0.0/x.set`)).toBe(ID);
    expect(datasetIdOfPath("data", "/")).toBe("");
    expect(datasetIdOfPath("data", "/nm9999999/v1")).toBe("");
    expect(datasetIdOfPath("api", `/data/${ID}/v1.0.0/x`)).toBe(ID);
    expect(datasetIdOfPath("api", `/nemar/data/${ID}`)).toBe(ID);
    expect(datasetIdOfPath("api", `/datasets/${ID}/files`)).toBe(ID);
    expect(datasetIdOfPath("api", `/nemar/datasets/${ID}`)).toBe(ID);
    expect(datasetIdOfPath("api", `/admin/datasets/${ID}`)).toBe("");
    expect(datasetIdOfPath("api", "/datasets/not-an-id")).toBe("");
    expect(datasetIdOfPath("zarr", `/${ID}/zarr/index.json`)).toBe("");
    expect(datasetIdOfPath("mcp", `/${ID}`)).toBe("");
  });

  test("buildErrorDataPoint: the index falls back to host kind and status; method and ray are cut", () => {
    expect(
      buildErrorDataPoint(
        {
          kind: "mcp",
          method: "M".repeat(40),
          path: "/",
          ray: "r".repeat(80),
          colo: "",
          datasetId: "",
          reason: "unclassified",
          status: 502,
        },
        3,
      ),
    ).toEqual({
      indexes: ["mcp:502"],
      blobs: [
        "mcp",
        "M".repeat(ERROR_METHOD_MAX),
        "/",
        "r".repeat(ERROR_RAY_MAX),
        "",
        "",
        "unclassified",
      ],
      doubles: [502, 3],
    });
  });

  test("capKindOf: handler kinds are their own caps, maintenance is its own, every other 5xx shares one", () => {
    expect(capKindOf({ kind: "queue", reason: "exception:Error" })).toBe("queue");
    expect(capKindOf({ kind: "email", reason: "exception:Error" })).toBe("email");
    expect(capKindOf({ kind: "scheduled", reason: "exception:Error" })).toBe("scheduled");
    expect(capKindOf({ kind: "api", reason: "maintenance" })).toBe("maintenance");
    expect(capKindOf({ kind: "data", reason: "annex-head-403" })).toBe("response");
    expect(capKindOf({ kind: "zarr", reason: "unclassified" })).toBe("response");
  });

  test("recordFailure never throws, even without an env", () => {
    expect(() =>
      recordFailure(undefined, {
        kind: "queue",
        method: "",
        path: "",
        ray: "",
        colo: "",
        datasetId: "",
        reason: "exception:Error",
        status: 500,
      }),
    ).not.toThrow();
  });
});
