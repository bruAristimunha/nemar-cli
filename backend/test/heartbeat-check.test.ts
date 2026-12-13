/**
 * The daily check through its cron entry point, and freshness through the real Worker's scheduled
 * handler and public status route. The only external service is an HTTP stand-in on loopback.
 * CI TIER: unit-pure.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { Hono } from "hono";
import worker from "../src/index";
import { registerHeartbeatAdminRoutes } from "../src/routes/admin/heartbeats";
import type { AdminRouter } from "../src/routes/admin/shared";
import { UPSERT_CREDENTIAL_STATE_SQL } from "../src/routes/callbacks/heartbeat";
import { invalidateInstallationToken } from "../src/services/github-auth";
import {
  BEAT_SKIPPED,
  type JobHeartbeatRow,
  UPSERT_HEARTBEAT_SQL,
  ledgerTime,
} from "../src/services/heartbeat";
import { evaluateJob, runHeartbeatCheckCron } from "../src/services/heartbeat-check";
import {
  HEARTBEAT_REGISTRY,
  type HeartbeatEntry,
  credentialLabelsFor,
} from "../src/services/heartbeat-registry";
import type { Bindings } from "../src/types/bindings";
import { freshDb, interceptingD1, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";

const API_OVERRIDE = globalThis as { NEMAR_GITHUB_API_URL?: string };
const CRON = "*/30 * * * *";
const NOON = "2026-12-04T12:00:00Z";
const NEXT_NOON = "2026-12-05T12:00:00Z";
const THIRD_NOON = "2026-12-06T12:00:00Z";
const TRACKING_ISSUES = "/repos/nemarDatasets/.github/issues";
const NIGHTLY = "/repos/nemarOrg/nemar-cli/actions/workflows/nightly-tests.yml";
const RFC = "/repos/nemarOrg/rfcs/actions/workflows/rfc-clock.yml";
const DISCOVERY = "/repos/nemarOrg/nemar-cli/actions/runs";
const MONITOR_REPO = "nemarOrg/nemar-observability";
const MONITOR_RUNS = `/repos/${MONITOR_REPO}/actions/workflows/health-monitor.yml/runs`;
const MONITOR_ID = "observability-health-monitor";
const PAT = "loopback-fixture-token";
const INSTALLATION_TOKEN = "loopback-installation-token";
const BACKUP_REPO = "nemarOrg/nemar-db-backup";
const BACKUP_REPO_PATH = `/repos/${BACKUP_REPO}`;
const BACKUP_DISCOVERY = `${BACKUP_REPO_PATH}/actions/runs`;
const BACKUP_WORKFLOW = `${BACKUP_REPO_PATH}/actions/workflows/backup.yml`;
const BACKUP_RUNS = `${BACKUP_WORKFLOW}/runs`;
const INSTALLATION_ID = 8412854;
const MINT_PATH = `/app/installations/${INSTALLATION_ID}/access_tokens`;
const PUBLIC_REGISTRY = HEARTBEAT_REGISTRY.filter(({ id }) => id !== "db-backup");

type Tracker = { number: number; title: string; state: "open" | "closed"; body: string };
type RequestLog = {
  path: string;
  query: string;
  method: string;
  authorized: boolean;
  installationAuthorized: boolean;
};

let db: Database;
let server: ReturnType<typeof Bun.serve>;
let previousApi: string | undefined;
let previousFetch: typeof fetch;
let outside: string[];
let requests: RequestLog[];
let tracker: Tracker | null;
let comments: string[];
let overrides: Map<string, Response | ((authorized: boolean, req: Request) => Response)>;
let instant: string;

function workflowRun(repo: string, conclusion: string, time: string, id = 42) {
  return {
    conclusion,
    created_at: time,
    updated_at: time,
    html_url: `https://github.com/${repo}/actions/runs/${id}`,
  };
}

beforeEach(() => {
  db = freshDb();
  const insert = db.query(UPSERT_CREDENTIAL_STATE_SQL);
  for (const label of credentialLabelsFor("ci:nemar-cli")) {
    insert.run(label, "ci", "ok", null, ledgerTime(new Date(NOON)));
  }
  previousApi = API_OVERRIDE.NEMAR_GITHUB_API_URL;
  previousFetch = globalThis.fetch;
  outside = [];
  requests = [];
  tracker = null;
  comments = [];
  overrides = new Map();
  instant = NOON;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname: path, search: query } = new URL(req.url);
      const authorization = req.headers.get("Authorization");
      const authorized = authorization === `Bearer ${PAT}`;
      const installationAuthorized = authorization === `Bearer ${INSTALLATION_TOKEN}`;
      requests.push({ path, query, method: req.method, authorized, installationAuthorized });
      const override = overrides.get(path);
      if (override)
        return typeof override === "function" ? override(authorized, req) : override.clone();

      if (path === TRACKING_ISSUES && req.method === "GET") {
        return Response.json(tracker?.state === "open" ? [tracker] : []);
      }
      if (path === TRACKING_ISSUES && req.method === "POST") {
        const body = (await req.json()) as { title: string; body: string; labels: string[] };
        if (!authorized || !body.labels.includes("scheduled-late"))
          return new Response(null, { status: 403 });
        tracker = { number: 12, title: body.title, body: body.body, state: "open" };
        return Response.json(tracker, { status: 201 });
      }
      if (path === `${TRACKING_ISSUES}/12` && req.method === "PATCH" && tracker) {
        const fields = (await req.json()) as Partial<Tracker>;
        tracker = { ...tracker, ...fields };
        return Response.json(tracker);
      }
      if (path === `${TRACKING_ISSUES}/12/comments` && req.method === "POST" && tracker) {
        comments.push(((await req.json()) as { body: string }).body);
        return Response.json({ id: comments.length }, { status: 201 });
      }
      const runs = /^\/repos\/(.+)\/actions\/workflows\/[^/]+\/runs$/.exec(path);
      if (runs) {
        return Response.json({ workflow_runs: [workflowRun(runs[1], "success", instant)] });
      }
      if (/\/actions\/workflows\/[^/]+$/.test(path)) return Response.json({ state: "active" });
      if (path.endsWith("/actions/runs")) return Response.json({ workflow_runs: [] });
      if (path === "/rate_limit") return Response.json({});
      return new Response(null, { status: 404 });
    },
  });
  API_OVERRIDE.NEMAR_GITHUB_API_URL = server.url.origin;
  // Guard the other jobs on the real Worker tick as well. All allowed requests use the real fetch.
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin === server.url.origin) return previousFetch(input, init);
      outside.push(url.origin);
      return Promise.reject(new Error("Test network is restricted to its loopback server"));
    },
    { preconnect: previousFetch.preconnect },
  ) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = previousFetch;
  if (previousApi === undefined) delete API_OVERRIDE.NEMAR_GITHUB_API_URL;
  else API_OVERRIDE.NEMAR_GITHUB_API_URL = previousApi;
  setSystemTime();
  server.stop(true);
  invalidateInstallationToken(INSTALLATION_ID);
  db.close();
  expect(outside).toEqual([]);
});

function env(overrides: Partial<Bindings> = {}): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "production",
    GITHUB_ADMIN_PAT: PAT,
    ...overrides,
  } as Bindings;
}

function backupAppBindings(): Bindings {
  const appId = "2854";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  overrides.set(MINT_PATH, (_authorized, req) => {
    const jwt = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(
      req.headers.get("Authorization") ?? "",
    );
    if (req.method !== "POST" || !jwt) return new Response(null, { status: 401 });
    const [, header, payload, signature] = jwt;
    const valid = verify(
      "RSA-SHA256",
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, "base64url"),
    );
    if (!valid || JSON.parse(Buffer.from(payload, "base64url").toString()).iss !== appId) {
      return new Response(null, { status: 401 });
    }
    return Response.json({
      token: INSTALLATION_TOKEN,
      expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
  });
  return env({
    GITHUB_APP_ID: appId,
    GITHUB_APP_PRIVATE_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    GITHUB_APP_INSTALLATION_ID_NEMAR_ORG: String(INSTALLATION_ID),
  });
}

function heartbeat(id: string) {
  return db
    .query<JobHeartbeatRow, [string]>("SELECT * FROM job_heartbeats WHERE job_id = ?")
    .get(id);
}

function seedOutcome(id: string, iso: string, outcome: "ok" | "failed" = "ok") {
  const at = ledgerTime(new Date(iso));
  db.query(UPSERT_HEARTBEAT_SQL).run(
    id,
    "worker",
    at,
    at,
    outcome,
    outcome === "failed" ? "Error" : null,
    null,
    null,
  );
}

function seedWorkers(iso: string) {
  for (const entry of HEARTBEAT_REGISTRY) {
    if (entry.source === "worker" && entry.id !== "heartbeat-check") seedOutcome(entry.id, iso);
  }
}

function trackingIssue(body = "<!-- heartbeat-problems: job:nightly-tests -->"): Tracker {
  return { number: 12, title: "Scheduled jobs late or failing", state: "open", body };
}

async function check(iso = NOON, bindings = env(), registry?: readonly HeartbeatEntry[]) {
  instant = iso;
  const result = await runHeartbeatCheckCron(bindings, new Date(iso), registry);
  if (!result || result === BEAT_SKIPPED) throw new Error("Expected a claimed check");
  return result;
}

function checkPublic(iso = NOON) {
  return check(iso, env(), PUBLIC_REGISTRY);
}

function makeContext() {
  const pending: Promise<unknown>[] = [];
  const context = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as ExecutionContext;
  return { context, pending };
}

async function fireWorker(iso: string, bindings = env()): Promise<string[]> {
  instant = iso;
  setSystemTime(new Date(iso));
  const { context, pending } = makeContext();
  try {
    return await logged(async () => {
      await worker.scheduled(
        { cron: CRON, scheduledTime: Date.parse(iso) } as ScheduledEvent,
        bindings,
        context,
      );
      for (let done = 0; done < pending.length; ) {
        const batch = pending.slice(done);
        done = pending.length;
        await Promise.all(batch);
      }
    });
  } finally {
    setSystemTime();
  }
}

async function publicLastCheck(bindings = env()) {
  const { context, pending } = makeContext();
  const response = await worker.fetch(
    new Request(`${server.url.origin}/webhooks/heartbeat`, {
      headers: { "CF-Connecting-IP": "127.0.0.1" },
    }),
    bindings,
    context,
  );
  await Promise.all(pending);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json();
}

const betweenPulls = new Date("2026-12-04T22:00:00Z");
const pulledRow = {
  first_seen_at: "2026-12-04 12:00:00",
  last_finished_at: "2026-12-04 11:50:00",
  last_ok_at: "2026-12-04 11:50:00",
  last_outcome: "ok",
  updated_at: "2026-12-04 12:00:00",
} as const;
const PULL = { clock: "pull" } as const;
const CURRENT = { clock: "current" } as const;

async function listStatus(id: string, at: Date) {
  setSystemTime(at);
  const router: AdminRouter = new Hono();
  registerHeartbeatAdminRoutes(router);
  const response = await router.request("/heartbeats", {}, env());
  expect(response.status).toBe(200);
  const { jobs } = (await response.json()) as { jobs: { id: string; status: string }[] };
  return jobs.find((job) => job.id === id)?.status;
}

describe("heartbeat reads", () => {
  const monitor = HEARTBEAT_REGISTRY.find(({ id }) => id === MONITOR_ID);
  const workerTick = HEARTBEAT_REGISTRY.find(({ id }) => id === "tick-30m");
  if (!monitor || !workerTick) throw new Error("Missing heartbeat registry fixtures");

  test("a fresh GitHub row uses pull time while a Worker row uses read time", () => {
    expect(evaluateJob(monitor, pulledRow, betweenPulls, PULL)).toBe("on_time");
    expect(evaluateJob(monitor, pulledRow, betweenPulls, CURRENT)).toBe("late");
    expect(
      evaluateJob(
        workerTick,
        { ...pulledRow, last_ok_at: pulledRow.updated_at },
        betweenPulls,
        PULL,
      ),
    ).toBe("late");
  });

  test("a stale GitHub pull uses read time", () => {
    const readAt = new Date("2026-12-05T19:00:00Z");
    expect(evaluateJob(monitor, pulledRow, readAt, PULL)).toBe("late");
  });

  test("a GitHub run that was late at a fresh pull stays late", () => {
    expect(
      evaluateJob(monitor, { ...pulledRow, last_ok_at: "2026-12-04 09:44:00" }, betweenPulls, PULL),
    ).toBe("late");
  });

  test("a seed-only GitHub row is judged at read time, not at its seeding", async () => {
    const seeded = {
      first_seen_at: "2026-12-04 12:00:00",
      last_finished_at: null,
      last_ok_at: null,
      last_outcome: null,
      updated_at: "2026-12-04 12:00:00",
    };
    expect(evaluateJob(monitor, seeded, betweenPulls, PULL)).toBe("late");
    db.run(
      `INSERT INTO job_heartbeats (job_id, source, first_seen_at, updated_at)
        VALUES (?, 'github', ?, ?)`,
      [MONITOR_ID, seeded.first_seen_at, seeded.updated_at],
    );
    expect(await listStatus(MONITOR_ID, betweenPulls)).toBe("late");
  });

  test("a pull that finds no runs after one that did is judged at its own time", async () => {
    overrides.set(
      MONITOR_RUNS,
      Response.json({
        workflow_runs: [workflowRun(MONITOR_REPO, "success", "2026-12-04T11:50:00Z")],
      }),
    );
    await checkPublic();
    seedWorkers(NEXT_NOON);
    overrides.set(MONITOR_RUNS, Response.json({ workflow_runs: [] }));
    await checkPublic(NEXT_NOON);
    expect(heartbeat(MONITOR_ID)).toMatchObject({
      last_ok_at: "2026-12-04 11:50:00",
      updated_at: "2026-12-05 12:00:00",
    });
    expect(await listStatus(MONITOR_ID, new Date("2026-12-05T13:00:00Z"))).toBe("late");
  });

  test("the admin list shows the GitHub job on time between pulls", async () => {
    overrides.set(
      MONITOR_RUNS,
      Response.json({
        workflow_runs: [workflowRun(MONITOR_REPO, "success", "2026-12-04T11:50:00Z")],
      }),
    );
    await checkPublic();
    seedOutcome("tick-30m", NOON);
    setSystemTime(betweenPulls);
    const router: AdminRouter = new Hono();
    registerHeartbeatAdminRoutes(router);

    const response = await router.request("/heartbeats", {}, env());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      jobs: expect.arrayContaining([
        expect.objectContaining({
          id: MONITOR_ID,
          row: expect.objectContaining(pulledRow),
          status: "on_time",
        }),
        expect.objectContaining({ id: "tick-30m", status: "late" }),
      ]),
    });
  });
});

describe("daily heartbeat check", () => {
  test("lateness is strictly past cadence plus grace, including a first observation", () => {
    const entry: HeartbeatEntry = {
      id: "test-job",
      source: "worker",
      tick: "30m",
      wired: true,
      environments: "production",
      everyMinutes: 30,
      graceMinutes: 90,
    };
    const first = {
      first_seen_at: "2026-12-04 10:00:00",
      last_finished_at: null,
      last_ok_at: null,
      last_outcome: null,
      updated_at: "2026-12-04 10:00:00",
    };
    const seen = {
      ...first,
      first_seen_at: "2026-12-03 10:00:00",
      last_ok_at: first.first_seen_at,
      last_outcome: "ok",
    } as const;
    const atBoundary = new Date(NOON);
    const afterBoundary = new Date("2026-12-04T12:01:00Z");
    for (const row of [first, seen]) {
      expect(evaluateJob(entry, row, atBoundary, PULL)).toBe("on_time");
      expect(evaluateJob(entry, row, afterBoundary, PULL)).toBe("late");
    }
    expect(evaluateJob(entry, { ...first, last_outcome: "failed" }, atBoundary, PULL)).toBe(
      "failing",
    );
    expect(evaluateJob({ ...entry, wired: false }, first, afterBoundary, PULL)).toBe("not_wired");
  });

  test("keeps the issue open when a pull finds no completed runs and the last run is late", async () => {
    await checkPublic();
    seedWorkers(NEXT_NOON);
    tracker = trackingIssue(`<!-- heartbeat-problems: job:${MONITOR_ID} -->`);
    overrides.set(MONITOR_RUNS, Response.json({ workflow_runs: [] }));

    const result = await checkPublic(NEXT_NOON);
    expect(heartbeat(MONITOR_ID)).toMatchObject({
      last_ok_at: "2026-12-04 12:00:00",
      updated_at: "2026-12-05 12:00:00",
    });
    expect(result.issue).toBe("refreshed");
    expect(tracker?.state).toBe("open");
    expect(tracker?.body).toContain(`| ${MONITOR_ID} | github | late |`);
    expect(comments).toEqual([]);
  });

  test("pulls cancelled and timed out runs, keeps the newest success, and detects disabled workflows", async () => {
    overrides.set(
      `${NIGHTLY}/runs`,
      Response.json({
        workflow_runs: [
          workflowRun("nemarOrg/nemar-cli", "cancelled", "2026-12-04T10:00:00Z", 4),
          workflowRun("nemarOrg/nemar-cli", "timed_out", "2026-12-03T10:00:00Z", 3),
          workflowRun("nemarOrg/nemar-cli", "success", "2026-12-03T08:00:00Z", 2),
        ],
      }),
    );
    overrides.set(RFC, Response.json({ state: "disabled_inactivity" }));
    const result = await check();
    expect(heartbeat("nightly-tests")).toMatchObject({
      last_outcome: "cancelled",
      consecutive_failures: 2,
      last_ok_at: "2026-12-03 08:00:00",
      last_run_url: "https://github.com/nemarOrg/nemar-cli/actions/runs/4",
    });
    expect(heartbeat("rfcs-rfc-clock")?.last_outcome).toBe("disabled");
    expect(result.jobs.find(({ entry }) => entry.id === "db-backup")?.status).toBe("unreadable");
    expect(requests.some(({ path }) => path.startsWith(BACKUP_REPO_PATH))).toBe(false);
    expect(requests.find(({ path }) => path === `${NIGHTLY}/runs`)?.query).toBe(
      "?event=schedule&status=completed&per_page=10",
    );
    expect(requests.find(({ path }) => path === DISCOVERY)?.query).toBe(
      "?event=schedule&per_page=30",
    );

    overrides.set(
      `${NIGHTLY}/runs`,
      Response.json({
        workflow_runs: [workflowRun("nemarOrg/nemar-cli", "timed_out", NEXT_NOON, 5)],
      }),
    );
    await check(NEXT_NOON);
    expect(heartbeat("nightly-tests")).toMatchObject({
      last_outcome: "timed_out",
      last_ok_at: "2026-12-03 08:00:00",
    });
  });

  test("a failed runs read preserves the row byte-for-byte and keeps an otherwise closable issue open", async () => {
    await checkPublic();
    seedWorkers(NEXT_NOON);
    tracker = trackingIssue();
    const before = JSON.stringify(heartbeat("nightly-tests"));
    overrides.set(`${NIGHTLY}/runs`, new Response(null, { status: 500 }));

    const result = await checkPublic(NEXT_NOON);
    expect(JSON.stringify(heartbeat("nightly-tests"))).toBe(before);
    expect(result.jobs.find(({ entry }) => entry.id === "nightly-tests")?.status).toBe(
      "unreadable",
    );
    expect(result.issue).toBe("refreshed");
    expect(tracker?.state).toBe("open");
    expect(tracker?.body).toContain("| nightly-tests | github | unreadable |");
    expect(comments).toEqual([]);
  });

  test.each(["accepted", "rejected"] as const)(
    "tracks new problems and closes after recovery only if the comment succeeds (comment %s)",
    async (commentResult) => {
      seedOutcome("auto-import", NOON, "failed");
      expect((await checkPublic()).issue).toBe("created");
      expect(tracker?.body.split("\n")[0]).toBe("@nemarAdmin");
      expect(tracker?.body).toContain("<!-- heartbeat-problems: job:auto-import -->");

      seedWorkers(NEXT_NOON);
      seedOutcome("auto-import", NEXT_NOON, "failed");
      seedOutcome("repull-advance", NEXT_NOON, "failed");
      expect((await checkPublic(NEXT_NOON)).issue).toBe("commented");
      expect(tracker?.body).toContain(
        "<!-- heartbeat-problems: job:auto-import job:repull-advance -->",
      );
      expect(comments).toEqual(["@nemarAdmin\n\n- `repull-advance` is failing"]);

      seedWorkers(THIRD_NOON);
      // The direct cron calls in this test do not run inside beat; carry forward its last success.
      db.query("UPDATE job_heartbeats SET last_ok_at = ? WHERE job_id = 'heartbeat-check'").run(
        ledgerTime(new Date(NEXT_NOON)),
      );
      const issuePath = `${TRACKING_ISSUES}/12`;
      const commentsPath = `${issuePath}/comments`;
      const recoveryStart = requests.length;
      const commentAccepted = commentResult === "accepted";
      if (commentAccepted) {
        expect((await checkPublic(THIRD_NOON)).issue).toBe("closed");
        expect(comments).toHaveLength(2);
        expect(comments[1]).toBe(
          "All monitored jobs are on time and all reads succeeded. Closing this issue.",
        );
      } else {
        overrides.set(commentsPath, new Response(null, { status: 403 }));
        await expect(checkPublic(THIRD_NOON)).rejects.toThrow(
          "Heartbeat tracking issue request failed (HTTP 403)",
        );
        expect(comments).toHaveLength(1);
      }
      expect(
        requests
          .slice(recoveryStart)
          .filter(({ path }) => path === issuePath || path === commentsPath)
          .map(({ method, path }) => `${method} ${path}`),
      ).toEqual(
        commentAccepted ? [`POST ${commentsPath}`, `PATCH ${issuePath}`] : [`POST ${commentsPath}`],
      );
      expect(tracker?.state).toBe(commentAccepted ? "closed" : "open");
      expect(
        requests.filter(({ method, path }) => method === "POST" && path === TRACKING_ISSUES),
      ).toHaveLength(1);
    },
  );

  test("claims one tick at noon, including concurrent callers, and skips other same-day ticks", async () => {
    expect(await runHeartbeatCheckCron(env(), new Date("2026-12-04T11:30:00Z"))).toBe(BEAT_SKIPPED);
    expect(heartbeat("heartbeat-check")).toBeNull();
    expect(requests).toEqual([]);
    const at = new Date(NOON);
    const claims = await Promise.all([
      runHeartbeatCheckCron(env(), at),
      runHeartbeatCheckCron(env(), at),
    ]);
    expect(claims.filter((result) => result === BEAT_SKIPPED)).toHaveLength(1);
    expect(heartbeat("heartbeat-check")?.last_started_at).toBe("2026-12-04 12:00:00");
    const count = requests.length;
    expect(await runHeartbeatCheckCron(env(), new Date("2026-12-04T12:30:00Z"))).toBe(BEAT_SKIPPED);
    expect(requests).toHaveLength(count);
    expect(requests.filter(({ path }) => path === NIGHTLY)).toHaveLength(1);
  });

  test("a failed claim rejects before any GitHub request", async () => {
    const dbWithFault = interceptingD1(
      realD1(db),
      () => {},
      (statements) => {
        if (statements.some(({ sql }) => /^UPDATE job_heartbeats SET last_started_at/.test(sql))) {
          throw new Error("D1_ERROR: no such column: last_started_at: SQLITE_ERROR");
        }
      },
    );
    await expect(runHeartbeatCheckCron(env({ DB: dbWithFault }), new Date(NOON))).rejects.toThrow(
      "no such column",
    );
    expect(requests).toEqual([]);
  });

  test("reports 801 D1 statements, excludes 800 and older ticks, and prunes past 14 days", async () => {
    const insert = db.query(
      "INSERT INTO scheduled_tick_runs (cron, started_at, d1_statements) VALUES (?, ?, ?)",
    );
    insert.run(CRON, "2026-12-04 11:00:00", 801);
    insert.run(CRON, "2026-12-04 11:30:00", 800);
    insert.run("unknown", "2026-12-03 11:59:59", 990);
    insert.run("unknown", "2026-11-20 12:00:00", 991);
    insert.run("unknown", "2026-11-20 11:59:59", 992);
    const result = await check();
    expect(result.ticks.map(({ d1_statements }) => d1_statements)).toEqual([801]);
    expect(tracker?.body).toContain("used 801 statements at 2026-12-04 11:00:00 UTC");
    expect(
      db.query("SELECT d1_statements FROM scheduled_tick_runs ORDER BY id").values().flat(),
    ).toEqual([801, 800, 990, 991]);
  });

  test("reports unregistered scheduled workflows once, even when several runs appear", async () => {
    overrides.set(
      DISCOVERY,
      Response.json({
        workflow_runs: [
          { path: ".github/workflows/nightly-tests.yml" },
          { path: ".github/workflows/extra.yml" },
          { path: ".github/workflows/extra.yml" },
        ],
      }),
    );
    const result = await check();
    expect(result.unregistered).toHaveLength(1);
    expect(result.error).toBe(true);
    expect(tracker?.body).toContain(
      "unregistered scheduled workflow `nemarOrg/nemar-cli` `.github/workflows/extra.yml`",
    );
    expect(tracker?.body).not.toContain(
      "unregistered scheduled workflow `nemarOrg/nemar-cli` `.github/workflows/nightly-tests.yml`",
    );
  });

  test("reports private workflow discovery without exposing paths in the issue or comment", async () => {
    const bindings = backupAppBindings();
    const privatePaths = [
      ".github/workflows/private-extra.yml",
      ".github/workflows/private-other.yml",
    ];
    const genericLine = `an unregistered scheduled workflow in \`${BACKUP_REPO}\``;
    tracker = trackingIssue();
    overrides.set(
      BACKUP_DISCOVERY,
      Response.json({
        workflow_runs: [
          { path: ".github/workflows/backup.yml" },
          ...privatePaths.map((path) => ({ path })),
        ],
      }),
    );

    const result = await check(NOON, bindings);

    expect(result.issue).toBe("commented");
    for (const path of privatePaths) {
      expect(comments[0]).not.toContain(path);
      expect(tracker?.body).not.toContain(path);
    }
    expect(tracker?.body).toContain(`- ${genericLine}`);
    expect(comments[0]).toContain(`- ${genericLine}`);
    expect(result.unregistered).toEqual([{ key: `workflow:${BACKUP_REPO}`, text: genericLine }]);
  });

  test("unknown state, conclusion, discovery path and run link remain unreadable", async () => {
    overrides.set(NIGHTLY, Response.json({ state: "unexpected" }));
    overrides.set(
      `${RFC}/runs`,
      Response.json({ workflow_runs: [workflowRun("nemarOrg/rfcs", "unknown", NOON)] }),
    );
    overrides.set(
      "/repos/nemarOrg/nemar-cli/actions/workflows/credential-probe.yml/runs",
      Response.json({
        workflow_runs: [
          {
            ...workflowRun("nemarOrg/nemar-cli", "success", NOON),
            html_url: "https://github.com/other/repo/actions/runs/42",
          },
        ],
      }),
    );
    overrides.set(
      DISCOVERY,
      Response.json({ workflow_runs: [{ path: ".github/workflows/x.yml\n@someone" }] }),
    );
    tracker = trackingIssue();
    const report = await check();
    expect(report.unreadableRepos).toEqual(["nemarOrg/nemar-cli", BACKUP_REPO]);
    expect(
      report.jobs.filter(({ status }) => status === "unreadable").map(({ entry }) => entry.id),
    ).toEqual(["nightly-tests", "credential-probe", "rfcs-rfc-clock", "db-backup"]);
    expect(heartbeat("nightly-tests")?.last_outcome).toBeNull();
    expect(heartbeat("credential-probe")?.last_outcome).toBeNull();
    expect(heartbeat("rfcs-rfc-clock")?.last_outcome).toBeNull();
    expect(tracker?.body).not.toContain("@someone");
    expect(tracker?.state).toBe("open");
  });

  test("a repository discovery outage alone keeps the issue open", async () => {
    overrides.set(DISCOVERY, new Response(null, { status: 500 }));
    tracker = trackingIssue("<!-- heartbeat-problems: repo:nemarOrg/nemar-cli -->");
    const report = await checkPublic();
    expect(report.unreadableRepos).toEqual(["nemarOrg/nemar-cli"]);
    expect(report.issue).toBe("refreshed");
    expect(tracker?.state).toBe("open");
  });

  test("an active workflow with no completed scheduled runs is absent, then becomes late", async () => {
    overrides.set(`${NIGHTLY}/runs`, Response.json({ workflow_runs: [] }));
    const first = await check();
    expect(first.jobs.find(({ entry }) => entry.id === "nightly-tests")?.status).toBe("on_time");
    expect(heartbeat("nightly-tests")).toMatchObject({
      first_seen_at: "2026-12-04 12:00:00",
      last_outcome: null,
    });
    const later = await check(THIRD_NOON);
    expect(later.jobs.find(({ entry }) => entry.id === "nightly-tests")?.status).toBe("late");
  });

  test("a redirect is not followed: a redirected read is unreadable and a redirected issue list fails the check", async () => {
    const elsewhere = `${server.url.origin}/elsewhere`;
    const redirect = () => new Response(null, { status: 302, headers: { Location: elsewhere } });
    overrides.set("/elsewhere", Response.json({ state: "active" }));
    overrides.set(NIGHTLY, redirect());
    const result = await check();
    expect(result.jobs.find(({ entry }) => entry.id === "nightly-tests")?.status).toBe(
      "unreadable",
    );

    overrides.set("/elsewhere", Response.json([]));
    overrides.set(TRACKING_ISSUES, redirect());
    await expect(check(NEXT_NOON)).rejects.toThrow(
      "Heartbeat tracking issue request failed (HTTP 302)",
    );
    expect(requests.some(({ path }) => path === "/elsewhere")).toBe(false);
  });

  test("retries public reads once without courtesy auth", async () => {
    overrides.set(NIGHTLY, (authorized) =>
      authorized ? new Response(null, { status: 404 }) : Response.json({ state: "active" }),
    );
    expect((await checkPublic()).issue).toBe("none");
    expect(
      requests.filter(({ path }) => path === NIGHTLY).map(({ authorized }) => authorized),
    ).toEqual([true, false]);
    expect(requests.filter(({ path }) => path.startsWith(TRACKING_ISSUES))).toHaveLength(1);
  });

  test("records db-backup via the nemarOrg installation and preserves the row on failure", async () => {
    const bindings = backupAppBindings();
    const privateRequests = () =>
      requests.filter(({ path }) => path.startsWith(`${BACKUP_REPO_PATH}/`));
    const privateStatus = (result: Awaited<ReturnType<typeof check>>) =>
      result.jobs.find(({ entry }) => entry.id === "db-backup")?.status;

    overrides.set(
      BACKUP_RUNS,
      Response.json({
        workflow_runs: [
          {
            ...workflowRun(BACKUP_REPO, "success", "2026-12-04T04:40:00Z"),
            updated_at: "2026-12-04T04:48:00Z",
          },
        ],
      }),
    );
    setSystemTime(new Date(NOON));
    const first = await check(NOON, bindings);
    expect(privateStatus(first)).toBe("on_time");
    expect(requests.filter(({ path }) => path === MINT_PATH).map(({ method }) => method)).toEqual([
      "POST",
    ]);
    expect(
      privateRequests()
        .map(({ path }) => path)
        .sort(),
    ).toEqual([`${BACKUP_REPO_PATH}/actions/runs`, BACKUP_WORKFLOW, BACKUP_RUNS]);
    expect(privateRequests().every(({ installationAuthorized }) => installationAuthorized)).toBe(
      true,
    );
    expect(requests.find(({ path }) => path === BACKUP_RUNS)?.query).toBe(
      "?event=schedule&status=completed&per_page=10",
    );
    expect(heartbeat("db-backup")).toMatchObject({
      last_outcome: "ok",
      last_ok_at: "2026-12-04 04:48:00",
    });
    const before = JSON.stringify(heartbeat("db-backup"));

    requests.length = 0;
    seedWorkers(NEXT_NOON);
    tracker = trackingIssue("<!-- heartbeat-problems: credential:unknown:1 job:db-backup -->");
    // A successful anonymous response must never override a failed authenticated private read.
    overrides.set(BACKUP_RUNS, (_authorized, req) =>
      req.headers.get("Authorization") === `Bearer ${INSTALLATION_TOKEN}`
        ? new Response(null, { status: 404 })
        : Response.json({
            workflow_runs: [workflowRun(BACKUP_REPO, "success", NEXT_NOON)],
          }),
    );
    setSystemTime(new Date(NEXT_NOON));
    const rejectedRead = await check(NEXT_NOON, bindings);
    expect(
      privateRequests()
        .filter(({ path }) => path === BACKUP_RUNS)
        .map(({ installationAuthorized }) => installationAuthorized),
    ).toEqual([true]);
    expect(privateStatus(rejectedRead)).toBe("unreadable");
    expect(JSON.stringify(heartbeat("db-backup"))).toBe(before);
    expect(rejectedRead.issue).toBe("refreshed");
    expect(tracker?.state).toBe("open");

    requests.length = 0;
    seedWorkers(THIRD_NOON);
    seedOutcome("heartbeat-check", NEXT_NOON);
    overrides.set(MINT_PATH, new Response(null, { status: 403 }));
    setSystemTime(new Date(THIRD_NOON));
    const rejectedMint = await check(THIRD_NOON, bindings);
    expect(requests.filter(({ path }) => path === MINT_PATH).map(({ method }) => method)).toEqual([
      "POST",
    ]);
    expect(privateRequests().map(({ path }) => path)).toEqual([]);
    expect(privateStatus(rejectedMint)).toBe("unreadable");
    expect(rejectedMint.unreadableRepos).toEqual([BACKUP_REPO]);
    expect(JSON.stringify(heartbeat("db-backup"))).toBe(before);
    expect(tracker?.state).toBe("open");
  });

  test("reports a failing db-backup run without linking to it in the issue", async () => {
    const bindings = backupAppBindings();
    const failedRun = workflowRun(BACKUP_REPO, "failure", NOON);
    overrides.set(
      BACKUP_RUNS,
      Response.json({
        workflow_runs: [failedRun, workflowRun(BACKUP_REPO, "success", "2026-12-03T12:00:00Z", 41)],
      }),
    );

    await check(NOON, bindings);

    expect(heartbeat("db-backup")?.last_run_url).toBe(failedRun.html_url);
    expect(tracker?.body).toContain("| db-backup | github | failing |");
    expect(tracker?.body).not.toContain("nemar-db-backup/actions/runs");
  });

  test("a second private registry entry hides run links and discovered paths", async () => {
    const bindings = backupAppBindings();
    const repo = "nemarOrg/another-private-repo";
    const workflow = "private-check.yml";
    const discovery = `/repos/${repo}/actions/runs`;
    const runs = `/repos/${repo}/actions/workflows/${workflow}/runs`;
    const extra = ".github/workflows/private-extra.yml";
    const failed = workflowRun(repo, "failure", NOON);
    overrides.set(
      runs,
      Response.json({
        workflow_runs: [failed, workflowRun(repo, "success", "2026-12-03T12:00:00Z", 41)],
      }),
    );
    overrides.set(discovery, Response.json({ workflow_runs: [{ path: extra }] }));
    tracker = trackingIssue();

    await check(NOON, bindings, [
      ...HEARTBEAT_REGISTRY,
      {
        id: "another-private-job",
        source: "github",
        repo,
        workflow,
        cron: "0 12 * * *",
        everyMinutes: 1440,
        graceMinutes: 360,
        environments: "production",
        wired: true,
        private: true,
      },
    ]);

    expect(heartbeat("another-private-job")?.last_run_url).toBe(failed.html_url);
    expect(tracker?.body).toContain("| another-private-job | github | failing |");
    for (const publicText of [tracker?.body, comments[0]]) {
      expect(publicText).toContain(`an unregistered scheduled workflow in \`${repo}\``);
      expect(publicText).not.toContain(failed.html_url);
      expect(publicText).not.toContain(extra);
      expect(publicText).not.toContain(workflow);
    }
    for (const path of [runs, discovery]) {
      expect(
        requests.filter((req) => req.path === path).map((req) => req.installationAuthorized),
      ).toEqual([true]);
    }
  });

  test.each([
    ["HTTP 403", 403],
    ["HTTP 404", 404],
    ["HTTP 500", 500],
    ["network failure", null],
  ] as const)(
    "reports the db-backup run list as unreadable and preserves its row on %s",
    async (_failure, status) => {
      const bindings = backupAppBindings();
      await check(NOON, bindings);
      const before = heartbeat("db-backup");
      expect(before?.last_outcome).toBe("ok");
      requests.length = 0;
      overrides.set(BACKUP_RUNS, () => {
        if (status !== null) return new Response(null, { status });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"workflow_runs":['));
            },
            pull(controller) {
              // Drop the loopback connection while the successful response is in flight.
              controller.error();
            },
          }),
        );
      });

      const result = await check(NEXT_NOON, bindings);

      expect(result.jobs.find(({ entry }) => entry.id === "db-backup")?.status).toBe("unreadable");
      expect(heartbeat("db-backup")).toEqual(before);
      const reads = requests.filter(({ path }) => path === BACKUP_RUNS);
      // The HTTP client can retry a dropped connection with the original headers.
      if (status !== null) expect(reads).toHaveLength(1);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every(({ installationAuthorized }) => installationAuthorized)).toBe(true);
      expect(tracker?.body).toContain("| db-backup | github | unreadable |");
    },
  );

  test("refuses every non-production environment before reads", async () => {
    const refuseAccess = () => {
      throw new Error("non-production touched D1");
    };
    const noReads = interceptingD1(realD1(db), refuseAccess, refuseAccess);
    for (const environment of ["development", "staging", "test", "Production", undefined]) {
      await expect(
        runHeartbeatCheckCron(
          env({ DB: noReads, ENVIRONMENT: environment as Bindings["ENVIRONMENT"] }),
          new Date(NOON),
        ),
      ).resolves.toBeNull();
    }
    expect(requests).toEqual([]);
  });

  test("Worker does not record success for an unrecognized environment", async () => {
    seedOutcome("heartbeat-check", "2026-12-03T12:00:00Z", "failed");
    const before = heartbeat("heartbeat-check");
    const bindings = env({ ENVIRONMENT: undefined });
    await fireWorker(NOON, bindings);
    expect(heartbeat("heartbeat-check")).toEqual(before);
    expect(requests).toEqual([]);
  });

  test("Worker pre-noon skip preserves the preceding outcome and public freshness", async () => {
    seedOutcome("heartbeat-check", "2026-12-03T12:00:00Z");
    seedOutcome("heartbeat-check", "2026-12-03T12:00:05Z", "failed");
    const before = heartbeat("heartbeat-check");
    const freshness = await publicLastCheck();
    const lines = await fireWorker("2026-12-04T11:30:00Z");
    expect(await publicLastCheck()).toEqual(freshness);
    expect(heartbeat("heartbeat-check")).toEqual(before);
    expect(heartbeat("heartbeat-check")?.last_outcome).toBe("failed");
    expect(lines.filter((line) => line.startsWith("[heartbeat-check]"))).toEqual([]);
    expect(requests).toEqual([]);
  });

  test("Worker failed check claims the day, repeat preserves failure, next successful run advances public freshness", async () => {
    seedOutcome("heartbeat-check", "2026-12-03T12:00:00Z");
    overrides.set(TRACKING_ISSUES, new Response(null, { status: 500 }));
    const failedLines = await fireWorker(NOON);
    const failed = heartbeat("heartbeat-check");
    expect(failed).toMatchObject({
      last_outcome: "failed",
      last_started_at: "2026-12-04 12:00:00",
    });
    expect(failedLines.filter((line) => line.startsWith("[heartbeat-check]"))).toEqual([
      "[heartbeat-check] tick failed: Error: Heartbeat tracking issue request failed (HTTP 500)",
    ]);
    expect(await publicLastCheck()).toEqual({ last_check_at: "2026-12-03T12:00:00Z" });

    overrides.delete(TRACKING_ISSUES);
    const count = requests.length;
    await fireWorker("2026-12-04T12:30:00Z");
    expect(requests).toHaveLength(count);
    expect(heartbeat("heartbeat-check")).toEqual(failed);
    expect(await publicLastCheck()).toEqual({ last_check_at: "2026-12-03T12:00:00Z" });

    const successLines = await fireWorker(NEXT_NOON);
    expect(await publicLastCheck()).toEqual({ last_check_at: NEXT_NOON });
    expect(heartbeat("heartbeat-check")).toMatchObject({
      last_outcome: "ok",
      last_d1_calls: 8,
    });
    expect(successLines.filter((line) => line.startsWith("[heartbeat-check]"))).toHaveLength(1);
  });
});
