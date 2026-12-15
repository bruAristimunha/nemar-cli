/**
 * Automatic OpenNeuro import (epic #775; no pace cap since epic #2713, ADR 0158).
 *
 * A prod-only cron (every 30 min) calls autoImportTick, which dispatches EVERY eligible new
 * in-scope OpenNeuro dataset, one id per `repository_dispatch` of onboard-openneuro, plus the
 * fast first retry of failed imports: the dispatch budget (GitHub's and OpenNeuro's rate signals,
 * queued runs plus in-flight imports, one dispatch until the org copy of the workflow is live) ->
 * discover + dedup -> recover quarantined imports by cause -> dispatch. Each dispatch leases its
 * dataset so a run still queued is never re-sent. The daily retry sweep spends the same budget.
 * Owner-locked: import AND publish (no review gate). Behind AUTO_IMPORT_ENABLED so it ships dark.
 */

import type { Bindings } from "../types/bindings";
import { triggerOpenNeuroOnboard } from "./github";
import { getDatasetsToken } from "./github-auth";
import { CENTRAL_WORKFLOW_REPO } from "./github/dispatch";
import { GITHUB_API, GITHUB_RAW_ORIGIN, ghHeaders, rawContentUrl } from "./github/shared";
import { ATTEMPT_START_SET_SQL } from "./import-recovery";
import {
  AUTO_IMPORT_DISPATCH_ACTION,
  AUTO_IMPORT_DISPATCH_REFUSED_ACTION,
  DISPATCH_LEASE_MS,
  LEASED_SOURCE_IDS_QUERY,
  recoverQuarantinedImports,
  runFastFirstRetries,
} from "./import-retry";
import {
  type DiscoveredDataset,
  type DiscoveryScan,
  diffNewDatasets,
  discoverOpenNeuroDatasets,
  getActiveImportSourceIds,
  getImportedSourceIds,
} from "./openneuro-discovery";

/** The cron schedule that drives the tick (must match wrangler-sccn.toml). */
export const AUTO_IMPORT_CRON = "*/30 * * * *";

/**
 * The emergency brake (ADR 0158): AUTO_IMPORT_MIN_INTERVAL_MIN, in minutes, is the least time
 * between two ticks that dispatch. Unset, `0`, or anything that is not a positive number means no
 * brake: the pace is set by the rate signals alone. Production sets none; an owner who needs to
 * slow the importer sets it in the toml and deploys (a dashboard value is dropped by the next
 * deploy). Exported for testing.
 */
export function resolveMinIntervalMs(env: Pick<Bindings, "AUTO_IMPORT_MIN_INTERVAL_MIN">): number {
  const raw = Number(env.AUTO_IMPORT_MIN_INTERVAL_MIN);
  return Number.isFinite(raw) && raw > 0 ? raw * 60 * 1000 : 0;
}
/** Bounded retries: after this many auto-dispatches a failed dataset is parked. */
const MAX_AUTO_ATTEMPTS = 3;
/** Backoff before re-picking a freshly-failed dataset. */
const RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000;

/** ds###### -> on###### (replicates src/lib/import-openneuro mapDatasetId; the CLI lib isn't importable from the Worker). */
export function mapToNemarId(openneuroId: string): string | null {
  const m = openneuroId.match(/^ds(\d{6})$/);
  return m ? `on${m[1]}` : null;
}

/**
 * Parse a SQLite `datetime('now')` value ("YYYY-MM-DD HH:MM:SS", UTC, no zone)
 * or an ISO string to epoch ms. Returns null if unparseable. SQLite's space-
 * separated, zone-less form is parsed as LOCAL time by Date.parse, so normalise
 * to ISO-UTC first.
 */
export function parseSqliteUtc(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const iso = ts.includes("T") ? ts : `${ts.replace(" ", "T")}Z`;
  const ms = Date.parse(iso.endsWith("Z") || /[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`);
  return Number.isNaN(ms) ? null : ms;
}

/** The emergency brake's decision (see {@link resolveMinIntervalMs}). Pure so it is unit-testable. */
export function decideAutoImportGate(args: {
  lastDispatchAt: string | null;
  now: number;
  minIntervalMs: number;
}): { proceed: boolean; reason: string } {
  if (!args.lastDispatchAt) return { proceed: true, reason: "never dispatched" };
  const last = parseSqliteUtc(args.lastDispatchAt);
  if (last === null) return { proceed: true, reason: "unparseable last-dispatch timestamp" };
  const elapsedMin = Math.round((args.now - last) / 60000);
  if (args.now - last >= args.minIntervalMs) {
    return { proceed: true, reason: `${elapsedMin} min since last dispatch` };
  }
  return {
    proceed: false,
    reason: `only ${elapsedMin} min since last dispatch (< ${Math.round(args.minIntervalMs / 60000)})`,
  };
}

/** Prior-failed-import info for a candidate, keyed by OpenNeuro id (ds######). */
export type FailedJobInfo = Map<string, { autoAttempts: number; updatedAt: string }>;

/**
 * Order the datasets to import this tick. `candidates` is the discovery diff (already minus
 * imported / in-flight / quarantined / rolled_back / leased); some carry a prior `failed`
 * import_jobs row in `jobInfo`. Resilience (#775): exclude a failed candidate that has exhausted
 * retries or is still in backoff; order fresh-first then oldest-failed, so failures go to the back.
 * Every eligible dataset is returned: the tick dispatches all of them (ADR 0158), bounded only by
 * the queue's headroom. Pure -> exhaustively unit-tested.
 */
export function pickEligibleDatasets(
  candidates: DiscoveredDataset[],
  jobInfo: FailedJobInfo,
  opts: { maxAttempts: number; backoffMs: number; now: number },
): DiscoveredDataset[] {
  const eligible = candidates
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => {
      const j = jobInfo.get(c.id);
      if (!j) return true; // fresh
      if (j.autoAttempts >= opts.maxAttempts) return false; // bounded retries -> park
      const failedAt = parseSqliteUtc(j.updatedAt);
      if (failedAt !== null && failedAt + opts.backoffMs > opts.now) return false; // backoff
      return true;
    });
  eligible.sort((a, b) => {
    const ja = jobInfo.get(a.c.id);
    const jb = jobInfo.get(b.c.id);
    if (!ja && jb) return -1; // fresh before failed
    if (ja && !jb) return 1;
    if (ja && jb) {
      const cmp = (parseSqliteUtc(ja.updatedAt) ?? 0) - (parseSqliteUtc(jb.updatedAt) ?? 0);
      if (cmp !== 0) return cmp; // oldest failure first
    }
    return a.i - b.i; // stable: discovered order
  });
  return eligible.map(({ c }) => c);
}

async function loadFailedJobInfo(db: D1Database): Promise<FailedJobInfo> {
  const rows = await db
    .prepare(
      "SELECT source_id, auto_attempts, updated_at FROM import_jobs WHERE status = 'failed' AND source_id IS NOT NULL",
    )
    .all<{ source_id: string; auto_attempts: number | null; updated_at: string }>();
  if (!rows.results) {
    // A null results set (D1 anomaly) would make every retry-capped dataset look
    // fresh and bypass the bounded-retry cap -- abort the tick instead (#780 review).
    throw new Error("[auto-import] loadFailedJobInfo: D1 returned null results");
  }
  const map: FailedJobInfo = new Map();
  for (const r of rows.results) {
    map.set(r.source_id, { autoAttempts: r.auto_attempts ?? 0, updatedAt: r.updated_at });
  }
  return map;
}

/** Gate-source query: the last auto-import dispatch time (audit_log.timestamp,
 *  NOT created_at -- the column is `timestamp` since migration 0001). Exported
 *  so a test runs the real SQL and locks the column name. Read by the emergency
 *  brake and by the import-coverage sweep. */
export const AUTO_IMPORT_GATE_QUERY =
  "SELECT timestamp FROM audit_log WHERE action = 'auto_import_dispatch' ORDER BY id DESC LIMIT 1";

/** More queued runs than this in nemarDatasets/.github is a rate signal (ADR 0158); below it, a
 *  tick dispatches at most the difference, so one tick never queues past it. */
export const QUEUED_RUNS_LIMIT = 40;

/** The back-off a rate signal starts, and its ceiling: 15 minutes, doubling to 2 hours. */
export const BACKOFF_BASE_MIN = 15;
export const BACKOFF_CAP_MIN = 120;

/** Audit actions holding the back-off: the latest of the two is the state. */
export const AUTO_IMPORT_BACKOFF_ACTION = "auto_import_backoff";
export const AUTO_IMPORT_BACKOFF_CLEARED_ACTION = "auto_import_backoff_cleared";
export const AUTO_IMPORT_BACKOFF_STATE_QUERY = `SELECT action, details FROM audit_log
  WHERE action IN ('${AUTO_IMPORT_BACKOFF_ACTION}', '${AUTO_IMPORT_BACKOFF_CLEARED_ACTION}')
  ORDER BY id DESC LIMIT 1`;

/** The back-off in force, read from its latest audit row. */
export interface BackoffState {
  /** Epoch ms until which the tick dispatches nothing, or null when none is recorded. */
  untilMs: number | null;
  /** The length of the last uncleared back-off, which the next signal doubles; null after a
   *  clear (or none ever). */
  lastMinutes: number | null;
}

/** Read {@link BackoffState} from the latest back-off row. A row it cannot read counts as none. */
export function readBackoffState(
  row: { action: string; details: string | null } | null | undefined,
): BackoffState {
  if (!row || row.action !== AUTO_IMPORT_BACKOFF_ACTION)
    return { untilMs: null, lastMinutes: null };
  try {
    const d = JSON.parse(row.details ?? "") as { until?: unknown; minutes?: unknown };
    const untilMs = typeof d.until === "string" ? Date.parse(d.until) : Number.NaN;
    const minutes = typeof d.minutes === "number" ? d.minutes : Number.NaN;
    return {
      untilMs: Number.isFinite(untilMs) ? untilMs : null,
      lastMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : null,
    };
  } catch {
    return { untilMs: null, lastMinutes: null };
  }
}

/** The next back-off's length: 15 minutes, or double the last uncleared one, capped at 2 hours. */
export function nextBackoffMinutes(lastMinutes: number | null): number {
  return lastMinutes === null ? BACKOFF_BASE_MIN : Math.min(lastMinutes * 2, BACKOFF_CAP_MIN);
}

/**
 * The OpenNeuro rate signal an error carries, or null (ADR 0158): a 429 or any 5xx, read from the
 * status `discoverOpenNeuroDatasets` puts in its message ("returned HTTP 503 on page 0"); a test
 * drives the real scan against a stand-in, so a reworded message fails it.
 */
export function openNeuroRateSignal(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err);
  const m = /\bHTTP (\d{3})\b/.exec(message);
  if (!m) return null;
  const status = Number(m[1]);
  return status === 429 || status >= 500 ? `openneuro ${status}` : null;
}

/**
 * GitHub's rate signal on an answered request, or null (ADR 0158). A 429 always is one. A 403 is
 * one only with rate evidence: a `retry-after` header, `x-ratelimit-remaining: 0`, or GitHub's
 * "secondary rate limit" wording. Any other 403 (a token that may not dispatch, say) is no reason
 * to back off; it is logged as an error and the tick stops.
 */
export function githubRateSignal(status: number, headers: Headers, body: string): string | null {
  if (status === 429) return "github 429";
  if (status !== 403) return null;
  if (headers.get("retry-after") !== null) return "github 403 (retry-after)";
  if (headers.get("x-ratelimit-remaining") === "0") return "github 403 (x-ratelimit-remaining: 0)";
  if (/secondary rate limit/i.test(body)) return "github 403 (secondary rate limit)";
  return null;
}

/** A GitHub request that was answered with an error status. */
export class GitHubRefusal extends Error {
  constructor(
    readonly what: string,
    readonly status: number,
    readonly rateSignal: string | null,
    detail: string,
  ) {
    super(`${what} refused: HTTP ${status}${detail ? ` - ${detail.slice(0, 300)}` : ""}`);
    this.name = "GitHubRefusal";
  }
}

/** True for an answered 4xx: GitHub refused the request, so it queued nothing. */
export function isClientRefusal(err: unknown): boolean {
  return err instanceof GitHubRefusal && err.status >= 400 && err.status < 500;
}

/**
 * One `onboard-openneuro` dispatch of one id, as {@link triggerOpenNeuroOnboard} sends it, with the
 * answer kept: a refusal throws {@link GitHubRefusal} carrying its status and its rate evidence. A
 * failure with no answer (the network) rethrows as it came: GitHub may have queued the run.
 */
export async function dispatchOnboard(
  sourceId: string,
  token: string,
  tag?: string | null,
): Promise<void> {
  const seen: { status?: number; headers?: Headers; body?: string } = {};
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await fetch(input, init);
    if (!res.ok) {
      seen.status = res.status;
      seen.headers = res.headers;
      seen.body = await res.clone().text();
    }
    return res;
  }) as typeof fetch;
  try {
    await triggerOpenNeuroOnboard(sourceId, token, { tag, fetchImpl });
  } catch (err) {
    if (seen.status !== undefined && seen.headers !== undefined) {
      throw new GitHubRefusal(
        `dispatch of ${sourceId}`,
        seen.status,
        githubRateSignal(seen.status, seen.headers, seen.body ?? ""),
        seen.body ?? "",
      );
    }
    throw err;
  }
}

/**
 * The number of queued workflow runs in nemarDatasets/.github: one GET per tick (`per_page=1`,
 * `total_count`). A non-2xx throws {@link GitHubRefusal}.
 */
export async function countQueuedRuns(token: string): Promise<number> {
  const res = await fetch(
    `${GITHUB_API()}/repos/${CENTRAL_WORKFLOW_REPO}/actions/runs?status=queued&per_page=1`,
    { headers: ghHeaders(token) },
  );
  if (!res.ok) {
    const body = await res.text();
    throw new GitHubRefusal(
      "queued-runs read",
      res.status,
      githubRateSignal(res.status, res.headers, body),
      body,
    );
  }
  const body = (await res.json()) as { total_count?: unknown };
  if (typeof body.total_count !== "number" || !Number.isFinite(body.total_count)) {
    throw new Error("queued-runs read failed: no total_count in the answer");
  }
  return body.total_count;
}

/** Import jobs a run is working on now; each holds a runner the queue does not show. */
export const IN_FLIGHT_IMPORTS_QUERY =
  "SELECT COUNT(*) AS n FROM import_jobs WHERE status IN ('preparing', 'copying', 'finalizing')";

/**
 * The concurrency group the org copy of `onboard-openneuro.yml` must carry before a tick may send
 * more than one dispatch (ADR 0158, release order): one group per id list. With the old group, one
 * for every run, GitHub keeps one pending run and cancels the rest before they start.
 */
export const PER_DATASET_CONCURRENCY_GROUP =
  "onboard-openneuro-${{ github.event.client_payload.openneuro_ids || inputs.openneuro_ids }}";

/** Where the org copy of the workflow lives: nemarDatasets/.github, branch `main`. */
export const ORG_WORKFLOW_PATH = ".github/workflows/onboard-openneuro.yml";

/**
 * Read the org copy of `onboard-openneuro.yml` (an authenticated raw read of nemarDatasets/.github
 * `main`, which spends no REST quota) and say whether it carries
 * {@link PER_DATASET_CONCURRENCY_GROUP} as its `group:`. Read once per tick. Any failure to read
 * answers false, so the tick stays at one dispatch: the safe side.
 */
export async function orgWorkflowHasPerDatasetGroup(
  env: Pick<Bindings, "GITHUB_RAW_BASE">,
  token: string,
): Promise<boolean> {
  const url = rawContentUrl(
    env.GITHUB_RAW_BASE ?? GITHUB_RAW_ORIGIN,
    ".github",
    "main",
    ORG_WORKFLOW_PATH,
  );
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, "User-Agent": "NEMAR-API" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`[auto-import] org workflow read answered HTTP ${res.status}; one dispatch`);
      return false;
    }
    const text = await res.text();
    return text
      .split("\n")
      .some((line) => line.trim() === `group: ${PER_DATASET_CONCURRENCY_GROUP}`);
  } catch (err) {
    console.warn(
      `[auto-import] org workflow read failed; one dispatch: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/** What one tick did, for its log line and the tests. */
export interface AutoImportTickResult {
  /** Why the tick stopped before dispatching, when it did. */
  skipped?: string;
  /** The OpenNeuro ids dispatched as new imports, in order. */
  dispatched: string[];
  /** Fast first retries dispatched. */
  retried: number;
  /** The rate signal that recorded a back-off this tick, if one did. */
  backoff?: { signal: string; minutes: number };
}

/** The tick's seams: where OpenNeuro is reached and what "now" is. Neither replaces logic. */
export interface AutoImportTickOptions {
  /** The fetch discovery uses; injectable to vary the endpoint, as discovery's own option is. */
  openNeuroFetch?: typeof fetch;
  /** Epoch ms of the tick; defaults to the clock. */
  now?: number;
}

function sqliteUtc(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, "");
}

/** Record a back-off for `signal`: 15 minutes, or double the last uncleared one. */
export async function recordBackoff(
  db: D1Database,
  now: number,
  state: BackoffState,
  signal: string,
): Promise<{ signal: string; minutes: number }> {
  const minutes = nextBackoffMinutes(state.lastMinutes);
  const until = new Date(now + minutes * 60 * 1000).toISOString();
  await db
    .prepare("INSERT INTO audit_log (action, resource_id, details) VALUES (?, 'auto-import', ?)")
    .bind(AUTO_IMPORT_BACKOFF_ACTION, JSON.stringify({ signal, minutes, until }))
    .run();
  console.warn(`[auto-import] ${signal}: backing off ${minutes} min, until ${until}`);
  return { signal, minutes };
}

/** How many dispatches may go now, shared by the tick and the daily retry sweep (ADR 0158). */
export type DispatchBudget =
  | { ok: false; skipped: string; backoff?: { signal: string; minutes: number } }
  | {
      ok: true;
      /** 40 minus (queued runs plus in-flight jobs); under the old org copy, 1 only for an empty
       *  queue with nothing importing and the shared slot claimed, else 0. */
      budget: number;
      queued: number;
      inFlight: number;
      orgGroupLive: boolean;
      backoffState: BackoffState;
    };

/**
 * The dispatch budget (ADR 0158): a running back-off -> none; the queue read: more than
 * {@link QUEUED_RUNS_LIMIT} queued runs or a GitHub rate signal records a back-off, any other
 * failed read sends nothing; then the headroom, 40 minus (queued runs plus import jobs in flight).
 * Until the org copy of the workflow carries the per-dataset group, the budget is one dispatch
 * only when nothing is queued or importing, through {@link claimSingleDispatchSlot}, else none.
 */
export async function readDispatchBudget(
  env: Bindings,
  token: string,
  now: number,
): Promise<DispatchBudget> {
  const backoffState = readBackoffState(
    await env.DB.prepare(AUTO_IMPORT_BACKOFF_STATE_QUERY).first<{
      action: string;
      details: string | null;
    }>(),
  );
  if (backoffState.untilMs !== null && backoffState.untilMs > now) {
    console.log(`[auto-import] backing off until ${new Date(backoffState.untilMs).toISOString()}`);
    return { ok: false, skipped: "backoff" };
  }
  let queued: number;
  try {
    queued = await countQueuedRuns(token);
  } catch (err) {
    const signal = err instanceof GitHubRefusal ? err.rateSignal : null;
    if (signal) {
      return {
        ok: false,
        skipped: "backoff",
        backoff: await recordBackoff(env.DB, now, backoffState, signal),
      };
    }
    // Not a rate signal, and the queue's depth is unknown: dispatching blind could queue more runs
    // than start within the stuck sweep's six hours. Nothing is sent; the next tick reads again.
    console.error(
      `[auto-import] could not read the queue; dispatching nothing: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false, skipped: "queue unread" };
  }
  if (queued > QUEUED_RUNS_LIMIT) {
    return {
      ok: false,
      skipped: "backoff",
      backoff: await recordBackoff(
        env.DB,
        now,
        backoffState,
        `${queued} queued runs (> ${QUEUED_RUNS_LIMIT})`,
      ),
    };
  }
  const row = await env.DB.prepare(IN_FLIGHT_IMPORTS_QUERY).first<{ n: number }>();
  if (!row) throw new Error("[auto-import] in-flight count: D1 returned no row");
  const inFlight = row.n;
  const orgGroupLive = await orgWorkflowHasPerDatasetGroup(env, token);
  // Under the old org copy every run shares one group, and GitHub cancels a pending run when a newer
  // one queues: one dispatch, and only into an empty queue with nothing importing, through a slot the
  // tick and the daily sweep share, so the two firing in the same minute cannot both send one.
  const budget = orgGroupLive
    ? Math.max(0, QUEUED_RUNS_LIMIT - queued - inFlight)
    : queued + inFlight === 0
      ? await claimSingleDispatchSlot(env.DB, now)
      : 0;
  return { ok: true, budget, queued, inFlight, orgGroupLive, backoffState };
}

/** The audit action of the one dispatch slot the old org copy allows (ADR 0158). */
export const SINGLE_DISPATCH_SLOT_ACTION = "auto_import_single_dispatch_slot";

/** How long a claimed slot stands: under the 30-minute tick, so each tick may claim one. */
export const SINGLE_DISPATCH_SLOT_MS = 25 * 60 * 1000;

/**
 * Claim the single dispatch slot with one conditional INSERT, which D1 runs atomically: it lands
 * only when no slot was claimed in the last {@link SINGLE_DISPATCH_SLOT_MS}. 1 when it landed, else
 * 0. Times are the caller's `now`, written and compared as SQLite text.
 */
export async function claimSingleDispatchSlot(db: D1Database, now: number): Promise<number> {
  const res = await db
    .prepare(
      `INSERT INTO audit_log (timestamp, action, resource_id, details)
       SELECT ?1, ?2, 'auto-import', '{}'
        WHERE NOT EXISTS (SELECT 1 FROM audit_log WHERE action = ?2 AND timestamp > ?3)`,
    )
    .bind(sqliteUtc(now), SINGLE_DISPATCH_SLOT_ACTION, sqliteUtc(now - SINGLE_DISPATCH_SLOT_MS))
    .run();
  return (res.meta.changes ?? 0) === 1 ? 1 : 0;
}

/**
 * One auto-import tick (ADR 0158). A no-op unless AUTO_IMPORT_ENABLED='true'. In order:
 *   1. the emergency brake (AUTO_IMPORT_MIN_INTERVAL_MIN; none by default);
 *   2. the dispatch budget ({@link readDispatchBudget}): back-off, queue, in-flight jobs, org copy;
 *   3. discovery (an OpenNeuro 429/5xx records a back-off), then the quarantine-recovery pass, with
 *      the discovered ids only when the scan was exact;
 *   4. every eligible new dataset, leased ones left out, one id per dispatch, within the budget:
 *      each reserves its slot and lease first, then dispatches, then stamps the attempt;
 *   5. the fast first retries, in what budget is left.
 * The tick stops at the first failed dispatch; a GitHub rate signal there records a back-off. A tick
 * that had headroom and ran to its end clears an expired back-off, so the next signal starts at 15
 * minutes again; a tick with no headroom proves nothing and clears nothing.
 */
export async function autoImportTick(
  env: Bindings,
  opts: AutoImportTickOptions = {},
): Promise<AutoImportTickResult> {
  const result: AutoImportTickResult = { dispatched: [], retried: 0 };
  if (env.AUTO_IMPORT_ENABLED !== "true") {
    console.log("[auto-import] disabled (AUTO_IMPORT_ENABLED != 'true'); skipping");
    return { ...result, skipped: "disabled" };
  }
  const now = opts.now ?? Date.now();

  const minIntervalMs = resolveMinIntervalMs(env);
  if (minIntervalMs > 0) {
    const last = await env.DB.prepare(AUTO_IMPORT_GATE_QUERY).first<{ timestamp: string }>();
    const gate = decideAutoImportGate({
      lastDispatchAt: last?.timestamp ?? null,
      now,
      minIntervalMs,
    });
    if (!gate.proceed) {
      console.log(`[auto-import] braked: ${gate.reason}`);
      return { ...result, skipped: `brake: ${gate.reason}` };
    }
  }

  const token = await getDatasetsToken(env);
  const budget = await readDispatchBudget(env, token, now);
  if (!budget.ok) {
    return budget.backoff
      ? { ...result, skipped: budget.skipped, backoff: budget.backoff }
      : { ...result, skipped: budget.skipped };
  }
  const backoff = budget.backoffState;
  let headroom = budget.budget;
  if (!budget.orgGroupLive) {
    console.warn(
      "[auto-import] the org copy of onboard-openneuro.yml lacks the per-dataset group; one dispatch this tick",
    );
  }

  const scan: DiscoveryScan = {
    exact: false,
    expectedTotal: null,
    scannedTotal: 0,
    errorPages: 0,
    errorCount: 0,
    unresolvedErrors: 0,
    unsettledIds: [],
  };
  let discovered: DiscoveredDataset[];
  try {
    discovered = await discoverOpenNeuroDatasets({
      db: env.DB,
      fetchImpl: opts.openNeuroFetch,
      scan,
    });
  } catch (err) {
    const signal = openNeuroRateSignal(err);
    if (!signal) throw err;
    result.backoff = await recordBackoff(env.DB, now, backoff, signal);
    return { ...result, skipped: "backoff" };
  }

  // "A quarantined import that discovery lists is retried whatever the scan's exactness":
  // any in-scope listing re-admits a `not_found_dataset` import before candidate selection.
  // An unlisted id can be noted only when the count matches and uncertainties exclude that id.
  try {
    const recovered = await recoverQuarantinedImports(env.DB, {
      now,
      discovered: {
        listed: new Set(discovered.map((d) => d.id)),
        unsettled: new Set(scan.unsettledIds),
        countsExact: scan.expectedTotal !== null && scan.scannedTotal === scan.expectedTotal,
        unresolvedErrors: scan.unresolvedErrors,
      },
    });
    if (Object.values(recovered).some((n) => n > 0)) {
      console.log(`[auto-import] quarantine recovery: ${JSON.stringify(recovered)}`);
    }
  } catch (err) {
    console.error(
      `[auto-import] quarantine recovery failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const imported = await getImportedSourceIds(env.DB);
  const { inFlight, terminal } = await getActiveImportSourceIds(env.DB);
  const leased = await loadLeasedSourceIds(env.DB, now);
  const candidates = diffNewDatasets(discovered, imported, inFlight, terminal).filter(
    (d) => !leased.has(d.id),
  );
  const jobInfo = await loadFailedJobInfo(env.DB);
  const eligible = pickEligibleDatasets(candidates, jobInfo, {
    maxAttempts: MAX_AUTO_ATTEMPTS,
    backoffMs: RETRY_BACKOFF_MS,
    now,
  });

  let stopped = false;
  for (const picked of eligible) {
    if (headroom <= 0) break;
    const datasetId = mapToNemarId(picked.id);
    if (!datasetId) {
      console.error(`[auto-import] unexpected OpenNeuro id shape: ${picked.id}; skipping`);
      continue;
    }
    const retry = jobInfo.has(picked.id);
    const priorAttempts = jobInfo.get(picked.id)?.autoAttempts ?? 0;

    // RESERVE THE SLOT AND THE LEASE BEFORE DISPATCHING (#780 review, ADR 0158). The row is the
    // lease: until `dispatched_until`, or the run's first callback, the dataset is no candidate of
    // either engine, so a run still queued is never re-sent. If this write throws, nothing is sent
    // and the tick aborts loudly. A dispatch GitHub refuses with a 4xx ends the lease (below).
    await env.DB.prepare("INSERT INTO audit_log (action, resource_id, details) VALUES (?, ?, ?)")
      .bind(
        AUTO_IMPORT_DISPATCH_ACTION,
        picked.id,
        JSON.stringify({
          dataset_id: datasetId,
          // The upstream tag discovery saw, which the import is pinned to (ADR 0111 decision 10).
          tag: picked.latestTag,
          modalities: picked.modalities,
          attempt: priorAttempts + 1,
          candidates: candidates.length,
          dispatched_until: sqliteUtc(now + DISPATCH_LEASE_MS),
        }),
      )
      .run();

    try {
      // Pinned to the tag discovery found, never the mirror's default HEAD (ADR 0111 decision 10).
      await dispatchOnboard(picked.id, token, picked.latestTag);
    } catch (err) {
      stopped = true;
      result.backoff = await afterFailedDispatch(env.DB, now, backoff, picked.id, err);
      break;
    }
    headroom--;
    result.dispatched.push(picked.id);

    // The dispatch starts an attempt (ADR 0156), the first one included: the job row is upserted
    // with the attempt stamped, any earlier attempt's data check cleared, and the run URL cleared
    // (the run's first callback sets it, which is what ends the lease early). After the dispatch,
    // so a dispatch GitHub refused leaves no row behind for the stuck sweep to quarantine; a new
    // row is `preparing` at `prepare`, which the workflow's own callbacks move on. An existing row
    // keeps its status, and a re-dispatched failed one counts the attempt against its bound.
    // A failed write is logged, not thrown: the dispatch has already gone, and the lease holds.
    try {
      await env.DB.prepare(
        `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, created_at, updated_at,
                                  attempt_started_at)
         VALUES (?1, 'openneuro', ?2, 'prepare', 'preparing', datetime('now'), datetime('now'),
                 datetime('now'))
         ON CONFLICT(dataset_id) DO UPDATE SET
           auto_attempts = auto_attempts + ?3, workflow_run_url = NULL,
           updated_at = datetime('now'), ${ATTEMPT_START_SET_SQL}`,
      )
        .bind(datasetId, picked.id, retry ? 1 : 0)
        .run();
    } catch (err) {
      console.error(
        `[auto-import] could not stamp the attempt of ${datasetId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    console.log(
      `[auto-import] dispatched ${picked.id} -> ${datasetId} at ${picked.latestTag ?? "the latest tag"} (attempt ${priorAttempts + 1}, ${candidates.length} candidates)`,
    );
  }

  if (!stopped && headroom > 0) {
    const retries = await runFastFirstRetries(env, { now, budget: headroom });
    result.retried = retries.dispatched;
    if (retries.dispatchError !== undefined) {
      stopped = true;
      const signal =
        retries.dispatchError instanceof GitHubRefusal ? retries.dispatchError.rateSignal : null;
      if (signal) result.backoff = await recordBackoff(env.DB, now, backoff, signal);
    }
  }

  if (!stopped && !result.backoff && budget.budget > 0 && backoff.lastMinutes !== null) {
    await env.DB.prepare(
      "INSERT INTO audit_log (action, resource_id, details) VALUES (?, 'auto-import', ?)",
    )
      .bind(AUTO_IMPORT_BACKOFF_CLEARED_ACTION, JSON.stringify({ after: backoff.lastMinutes }))
      .run();
  }
  console.log(
    `[auto-import] dispatched ${result.dispatched.length} new and ${result.retried} first retries (${candidates.length} candidates, ${budget.queued} queued and ${budget.inFlight} in flight before)`,
  );
  return result;
}

/**
 * After a dispatch the tick sent failed: an answered 4xx queued no run, so its lease ends
 * (`auto_import_dispatch_refused`); a GitHub rate signal records a back-off, which is returned; any
 * other failure is an error in the log, and the tick stops either way.
 */
async function afterFailedDispatch(
  db: D1Database,
  now: number,
  backoff: BackoffState,
  sourceId: string,
  err: unknown,
): Promise<{ signal: string; minutes: number } | undefined> {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[auto-import] dispatch of ${sourceId} failed; stopping the tick: ${message}`);
  if (isClientRefusal(err)) {
    await db
      .prepare("INSERT INTO audit_log (action, resource_id, details) VALUES (?, ?, ?)")
      .bind(
        AUTO_IMPORT_DISPATCH_REFUSED_ACTION,
        sourceId,
        JSON.stringify({ error: message.slice(0, 300) }),
      )
      .run();
  }
  const signal = err instanceof GitHubRefusal ? err.rateSignal : null;
  return signal ? recordBackoff(db, now, backoff, signal) : undefined;
}

/** The source ids leased at `now` (`LEASED_SOURCE_IDS_QUERY`). A null result throws, as the
 *  other dedup reads do: an empty set would re-send every queued run. */
async function loadLeasedSourceIds(db: D1Database, now: number): Promise<Set<string>> {
  const rows = await db
    .prepare(LEASED_SOURCE_IDS_QUERY)
    .bind(sqliteUtc(now))
    .all<{ resource_id: string }>();
  if (!rows.results) throw new Error("[auto-import] loadLeasedSourceIds: D1 returned null results");
  return new Set(rows.results.map((r) => r.resource_id));
}
