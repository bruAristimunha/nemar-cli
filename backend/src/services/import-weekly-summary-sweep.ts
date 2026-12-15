/**
 * Weekly import summary (epic #1306 phase 4, #1312).
 *
 * Files one issue per week on `nemarDatasets/.github`, mentioning `@nemarAdmin`,
 * whether or not anything is wrong. The decisions and the body are pure and live in
 * `import-weekly-summary.ts`; this module is the I/O around them.
 *
 * ## Why unconditional
 *
 * An alarm fires only when a threshold trips, and the seven-week outage produced no
 * alarm because no threshold existed. A report that appears only on breakage cannot
 * distinguish a healthy week from a broken reporter -- both are silence. Arriving
 * every week is what makes "no news" mean something.
 *
 * ## Every failure is a reported unknown, never a zero
 *
 * Each fact is gathered in its own try, and a failure sets that fact to `null` and
 * appends to `errors` rather than aborting the report. This is the opposite trade
 * from phase 3's sweep, and deliberately: there, a failed read must not produce a
 * verdict, because the verdict CLOSES an issue. Here nothing is closed on the
 * strength of a number, so a partial report is worth more than none -- as long as
 * the gaps say so. `null` renders as `unknown` (see `count`), and a report with an
 * unknown in it is flagged as needing attention.
 *
 * ## No new cron trigger
 *
 * `scheduled()` compares `event.cron === AUTO_IMPORT_CRON` by exact string, so a
 * new trigger would risk that branch. This rides the existing daily tick behind
 * `shouldRunWeeklySummary(now)`, and every decision lives in a pure exported
 * function because no test in this repo invokes `scheduled()` -- logic inline in a
 * `.then()` is untestable by construction.
 */

import {
  TICKET_ESCALATED_IDLE_DAYS,
  type VerdictDays,
  WEEKLY_NEUROBAGEL_CHECKS,
} from "../../../shared/contract/weekly-attention.js";
import { auditLogStatement } from "../db/audit-log.js";
import { SYSTEM_USER_ID } from "../lib/constants.js";
import type { Bindings } from "../types/bindings.js";
import { NEUROBAGEL_STORE_CHECK } from "./anonymity-sweep.js";
import { parseSqliteUtc } from "./auto-import.js";
import { isNonProductionEnv } from "./environment.js";
import { getDatasetsToken } from "./github-auth.js";
import {
  type GitHubIssue,
  addIssueComment,
  closeIssue,
  createIssue,
  listOpenIssuesByLabel,
} from "./github.js";
import { D1_TICK_STATEMENT_THRESHOLD, TICK_INDEX_PREFIX, evaluateJob } from "./heartbeat-check.js";
import { HEARTBEAT_REGISTRY, triggerEntryFor } from "./heartbeat-registry.js";
import type { CredentialState, JobHeartbeatRow, ScheduledTickRunRow } from "./heartbeat.js";
import { runImportCoverageSweep } from "./import-coverage-sweep.js";
import { dispatchPhrase, outstandingCount } from "./import-coverage.js";
import { IMPORT_FAILURE_CAUSE_LABELS, classifyImportFailure } from "./import-failure-cause.js";
import {
  IMPORT_FAILURE_ISSUES_REPO,
  IMPORT_WEEKLY_ISSUE_LABEL,
  importWeeklySummaryIssueTitle,
  parseWeeklySummaryIssueTitle,
} from "./import-issue-identity.js";
import {
  type NeurobagelWeekly,
  type ParkedDataset,
  type WeeklySummaryFacts,
  buildWeeklyRolloverComment,
  buildWeeklySummaryBody,
  daysSince,
  decideWeeklySummaryGate,
  isoWeekLabel,
  weeklySummaryLogLine,
} from "./import-weekly-summary.js";
import { readLedger } from "./neurobagel-plan.js";
import { VERIFY_ACTIONS, parseHeartbeat } from "./neurobagel-verify.js";
import { backfillSnapshotTimes, computePublishMetrics } from "./publish-metrics.js";
import { gatherRfcFacts } from "./rfc-weekly.js";
import { ticketVisibleToEveryAdmin } from "./ticket-assignment.js";
import { gatherRepullFacts } from "./upstream-repull-weekly.js";
import { runUpstreamFleetSummary } from "./upstream-status.js";

/** The audit action this job writes, and reads to gate itself. */
export const WEEKLY_SUMMARY_AUDIT_ACTION = "import_weekly_summary";

/** The last posted summary, for the once-per-week gate. `ORDER BY id DESC` rather
 *  than by timestamp, matching `AUTO_IMPORT_GATE_QUERY`: `id` is insertion order and
 *  is immune to a clock skew that `timestamp` is not. */
/**
 * Releases a reservation whose post then failed, BY ROW ID.
 *
 * Keyed on the week label it would also delete a reservation from an EARLIER,
 * successful post of the same week -- a manual re-file, say -- destroying the durable
 * record of that post, in a table the rest of the system treats as append-only. The
 * id comes from the insert's own `meta.last_row_id`, so exactly the row this run
 * wrote is removed, or nothing is.
 */
export const WEEKLY_SUMMARY_RELEASE_SQL = "DELETE FROM audit_log WHERE id = ?";

export const WEEKLY_SUMMARY_GATE_QUERY = `SELECT timestamp FROM audit_log WHERE action = '${WEEKLY_SUMMARY_AUDIT_ACTION}' ORDER BY id DESC LIMIT 1`;

/**
 * OpenNeuro mirrors created inside the window.
 *
 * Predicate matches `IMPORTED_SOURCE_IDS_QUERY`'s, including the
 * `owner_user_id != SYSTEM_USER_ID` clause that excludes the folded legacy shadow rows --
 * un-imported browse pointers whose inclusion caused the 2026-06-20 stall.
 *
 * Plain `created_at`, deliberately NOT `COALESCE(publish_date, created_at)` as
 * `dataset-filters.ts` uses: `publish_date` is NULL for imported mirrors, so the
 * coalesce would be a no-op today and would silently start dating mirrors by
 * OpenNeuro's publish date the moment that column gets populated. This report is
 * about when NEMAR imported something.
 */
export const IMPORTED_THIS_WEEK_QUERY = `SELECT COUNT(*) AS n FROM datasets
   WHERE source = 'openneuro' AND source_id IS NOT NULL AND owner_user_id != ${SYSTEM_USER_ID}
     AND created_at >= ?`;

/** Same predicate, no window: the `on*` total. */
export const IMPORTED_TOTAL_QUERY = `SELECT COUNT(*) AS n FROM datasets
   WHERE source = 'openneuro' AND source_id IS NOT NULL AND owner_user_id != ${SYSTEM_USER_ID}`;

/**
 * Open failures, with the `last_error` needed to classify each one.
 *
 * Unbounded on purpose. Every existing classifier call site is single-row keyed by
 * `dataset_id`; `BACKLOG_JOBS_QUERY` reads the fleet but omits `last_error`, so it
 * cannot classify, and `GET /admin/imports` selects `last_error` but does not group. `IMPORT_RETRY_CANDIDATES_QUERY` has the
 * column but is `LIMIT`-ed and excludes blocklisted rows, which is the wrong
 * population for a report: a report that silently stops at N is a report that
 * under-counts.
 *
 * Blocklisted rows are excluded here because they get their own section -- counting
 * them as open failures would double-report them.
 */
export const OPEN_FAILURES_QUERY = `SELECT dataset_id, stage, last_error FROM import_jobs
   WHERE status IN ('failed', 'incomplete', 'quarantined') AND blocklisted = 0`;

/**
 * Blocklisted datasets and their parked anchor.
 *
 * `first_incomplete_at` is the anchor because it is WRITE-ONCE: set with
 * `COALESCE(first_incomplete_at, datetime('now'))` and cleared only on recovery, so it
 * dates from when the row first went bad and cannot creep forward.
 *
 * `updated_at` is the tempting alternative and it is the wrong shape rather than the
 * wrong value: it means "when this row was last written", which happens to coincide
 * with the blocklisting today but is not a promise about anything. (An earlier version
 * of this comment claimed the slow re-check bumps it; it does not -- the re-check
 * writes only `next_retry_at` and `integrity_checked_at`.) `next_retry_at` is
 * straightforwardly wrong: it is a future timestamp.
 *
 * Unbounded, and unlike `BLOCKLIST_RECHECK_QUERY` it does NOT filter on
 * `next_retry_at`, which would exclude every row currently in backoff, i.e. most of
 * them.
 *
 * `first_incomplete_at IS NULL` leads the ORDER BY because SQLite sorts NULL before
 * every value in ASC. Without it, rows whose duration is UNKNOWN sort ahead of the
 * genuinely oldest and can consume the whole truncation budget -- so the section
 * built to surface the longest-parked datasets would hide exactly those. Written as
 * an expression rather than `NULLS LAST`, which bun:sqlite accepts and D1 may not.
 */
export const PARKED_QUERY = `SELECT dataset_id, blocklist_reason, first_incomplete_at FROM import_jobs
   WHERE blocklisted = 1
   ORDER BY first_incomplete_at IS NULL, first_incomplete_at ASC`;

/**
 * What the daily TRIAGE cron did in the window.
 *
 * Rows are filtered to `source: "cron"` in JS, NOT with `json_extract` in the SQL.
 * The filter itself is required: the admin ROUTE has always written the same action
 * with the same `closed`/`relabelled` keys, so without it a manual
 * `nemar admin import triage --apply` is reported as something the daily sweep
 * did -- which makes the `source` key load-bearing in both writers. But doing it in
 * SQL meant one malformed `details` payload raised "malformed JSON" and aborted the
 * whole SELECT, blinding the entire section over a single bad row. In JS that row is
 * skipped AND reported, which is the behaviour this phase is about.
 *
 * Deliberately singular. `import_coverage_sweep` rows exist too, but coverage is
 * reported as CURRENT STATE by `gatherCoverage`, so summing its transitions here
 * would report the same thing twice in two tenses.
 */
/**
 * The window is bound EXPLICITLY, not `datetime('now', ?)`.
 *
 * SQL-side `now` is evaluated when the query runs, which here is minutes into the
 * tick -- after the gate, after `gatherImports`, and after `gatherCoverage`'s full
 * paginated OpenNeuro scan, whose duration varies a lot. So consecutive weekly
 * reports did not tile: when this week's query ran later than last week's, the rows
 * in between appeared in NEITHER report; when it ran earlier, they appeared in both.
 * Monday's own triage row sits exactly on that boundary, so it was the row most
 * likely to be dropped -- and dropping it under-reports recoveries, which reads as
 * good news.
 *
 * Bound from the same `now` the report already fixes for `facts.windowStart`, so the
 * window the numbers cover is the window the report claims.
 */
export const SWEEP_ACTIVITY_QUERY = `SELECT details FROM audit_log
   WHERE action = 'import_issue_triage' AND timestamp >= ? AND timestamp < ?`;

/**
 * The Neurobagel verification sweep's own heartbeat rows in the window (epic #1586, phase 6).
 * Filtered to the daily run (`trigger: "cron"`) in JS, not in SQL, for the reason the triage
 * query above gives: one malformed `details` payload must not blind the whole section, and an
 * on-demand run an admin made is not the daily job's evidence of being alive.
 */
export const NEUROBAGEL_VERIFICATION_QUERY = `SELECT details FROM audit_log
   WHERE action = '${VERIFY_ACTIONS.heartbeat}' AND timestamp >= ? AND timestamp < ?
   ORDER BY id`;

/**
 * The audit rows that carry a finding the feature must not publish the kind of: the anonymity
 * sweep's rows (some of which are about other checks, read apart in JS) and the verification
 * sweep's own. The writer's ledger rows are read through `readLedger`, for what STANDS.
 */
export const NEUROBAGEL_FINDINGS_QUERY = `SELECT action, resource_id, details FROM audit_log
   WHERE action IN ('anonymity_findings', '${VERIFY_ACTIONS.nodeAnonymity}')
     AND timestamp >= ? AND timestamp < ?`;

/**
 * The support tickets' week (#1967; ADR 0112, "Inbound mail becomes support tickets"), in ONE read.
 *
 * Counts only the tickets every administrator may see (`ticketVisibleToEveryAdmin`, spliced in, not
 * restated): unrestricted by flag and by tag, and with no excluded account, because an excluded
 * account never sees a ticket, not even as a count. A purged ticket is a summary, not work, and is
 * not counted. No query here touches `users`.
 *
 * "Untouched" means no STAFF action: a requester's reply and a system unassign (a revoked
 * assignee) bump `updated_at` but are not someone working the ticket. Every event an admin route
 * writes carries the acting admin in `actor_user_id`, and every event the ingest path, the purge
 * or a cascade writes carries NULL, so the latest event with an actor is the latest staff action.
 * A ticket with none counts from its creation.
 *
 * Binds, in order: the window start, the escalation idle cutoff and the report's instant (each
 * once, through `p`), then the visibility fragment's. Every stamp is in SQLite's `datetime()`
 * shape, from the report's own `now` (ADR 0054).
 */
export function ticketWeekQuery(stamps: {
  windowStart: string;
  idleCutoff: string;
  now: string;
}): { sql: string; binds: unknown[] } {
  const vis = ticketVisibleToEveryAdmin("t");
  const working = "t.status IN ('open', 'pending', 'escalated')";
  const recentNotSpam = "t.created_at >= p.win AND t.status <> 'spam'";
  const lastStaffAction = `COALESCE((SELECT MAX(e.created_at) FROM mail_ticket_events e
                                      WHERE e.ticket_id = t.id AND e.actor_user_id IS NOT NULL),
                                    t.created_at)`;
  return {
    sql: `WITH p(win, idle, now) AS (SELECT ?, ?, ?)
     SELECT
       COALESCE(SUM(t.status = 'open'), 0) AS open,
       COALESCE(SUM(t.status = 'pending'), 0) AS pending,
       COALESCE(SUM(t.status = 'escalated'), 0) AS escalated,
       COALESCE(SUM(${working} AND t.assignee_user_id IS NULL), 0) AS unassigned,
       MIN(CASE WHEN ${working} THEN t.created_at END) AS oldest_open_at,
       COALESCE(SUM(t.status = 'escalated' AND ${lastStaffAction} < p.idle), 0) AS escalated_idle,
       COALESCE(SUM(${recentNotSpam} AND t.filtered IS NULL), 0) AS arrived,
       COALESCE(SUM(${recentNotSpam} AND t.filtered = 'bulk'), 0) AS filtered_bulk,
       COALESCE(SUM(${recentNotSpam} AND t.filtered = 'auto_reply'), 0) AS filtered_auto_reply,
       COALESCE(SUM(${recentNotSpam} AND t.filtered = 'bounce'), 0) AS filtered_bounce,
       COALESCE(SUM(${recentNotSpam} AND t.filtered = 'rate_limited'), 0) AS filtered_rate_limited,
       COALESCE(SUM(t.created_at >= p.win AND t.status = 'spam'), 0) AS spam
     FROM mail_tickets t, p
     WHERE t.purged_at IS NULL
       AND t.created_at < p.now
       AND ${vis.sql}`,
    binds: [stamps.windowStart, stamps.idleCutoff, stamps.now, ...vis.binds],
  };
}

/**
 * What happened to this week's issue.
 *
 * `already-filed` is its own value rather than a reused `would-create` because the
 * two mean different things to a reader: a dry run declined to write, whereas
 * already-filed means the title dedup caught a week the audit gate had APPROVED --
 * i.e. a lost gate row or a race, which is worth noticing.
 */
export type WeeklyIssueAction = "created" | "would-create" | "already-filed";

export interface WeeklySummaryResult {
  /** False on a dry run: nothing was written to GitHub. */
  applied: boolean;
  /** False when the gate refused, when this is a dry run, or when the week's issue
   *  already exists. */
  posted: boolean;
  gateReason: string;
  /**
   * NULL when the gate refused, because nothing was gathered -- the gate is read
   * before any query so a refusal costs nothing.
   *
   * Deliberately not an all-null `facts`: that is indistinguishable from a report
   * where every section failed to read, and "we did not look" is a different answer
   * from "we looked and could not tell". An earlier version returned the
   * initialiser here, so a Tuesday `?apply=1` rendered a full page of `unknown`
   * with exit code 0.
   */
  facts: WeeklySummaryFacts | null;
  issue: { number: number | null; action: WeeklyIssueAction } | null;
  /** The previous week's issue, closed as this one is filed. */
  closedPrevious: number | null;
  /**
   * The body exactly as it would be, or was, posted.
   *
   * Returned so a dry run can show an operator what they are about to file rather
   * than a summary of it -- the difference matters for a report whose whole contract
   * is about how unknowns are rendered, and which is otherwise unreviewable until it
   * is already on the tracker.
   */
  renderedBody: string | null;
}

/**
 * Injection seams for tests. Every real caller omits them.
 *
 * TRANSPORT only -- the GitHub client calls, the token fetch, and phase 3's sweep
 * (itself already a transport-seamed unit). Every query, every classification and
 * the whole body run for real.
 */
export interface WeeklySummaryDeps {
  listOpenIssues?: typeof listOpenIssuesByLabel;
  create?: typeof createIssue;
  comment?: typeof addIssueComment;
  close?: typeof closeIssue;
  token?: (env: Bindings) => Promise<string>;
  coverage?: typeof runImportCoverageSweep;
}

/**
 * The window, in the two forms the two consumers need: a SQLite modifier for the
 * queries and milliseconds for the label and the reported bounds.
 *
 * They are derived from one number so they cannot disagree about the length. They can
 * still disagree about the INSTANT, because each `datetime('now', ?)` is evaluated when
 * its query runs while the reported bounds are fixed at the start -- minutes apart,
 * across an OpenNeuro scan. The body states the bounds it was given, so treat those as
 * the authority to within a few minutes rather than to the second.
 */
/**
 * A JS instant in SQLite's `datetime()` shape: "YYYY-MM-DD HH:MM:SS", UTC, no zone.
 *
 * Required because `audit_log.timestamp` is written by `datetime('now')` and string
 * comparison is what the index uses. An ISO string with the `T` and the `Z` sorts
 * differently from SQLite's own format on the same instant, which is the mistake
 * ADR 0047 records for the device flow -- the same trap, one table over.
 */
function toSqliteUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

const WINDOW_DAYS = 7;
const WINDOW_MS = WINDOW_DAYS * 86_400_000;

export async function runWeeklyImportSummary(
  env: Bindings,
  opts: { apply?: boolean; now?: Date; force?: boolean } = {},
  deps: WeeklySummaryDeps = {},
): Promise<WeeklySummaryResult> {
  const apply = opts.apply === true;
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  // The week the data COVERS, not the week the run happens in. The cron fires Monday
  // 03:00 UTC and the window is the preceding seven days, so `isoWeekLabel(now)`
  // named the week that had just started: an issue titled 2026-W37 carried W36's
  // numbers, and the headline, the heading and the rollover comment all inherited the
  // lie. Deriving it from the window start makes the title mean what it says.
  //
  // The gate is unaffected: it compares labels of RUN instants, and both this and
  // that are stable within a calendar week, so they cannot disagree about which week
  // has been posted.
  const week = isoWeekLabel(new Date(now.getTime() - WINDOW_MS));

  const facts: WeeklySummaryFacts = {
    week,
    windowStart: new Date(now.getTime() - WINDOW_MS).toISOString(),
    windowEnd: nowIso,
    importedThisWeek: null,
    importedTotal: null,
    coverageStatus: null,
    coverageReason: null,
    outstanding: null,
    discovered: null,
    importedNotInScan: null,
    autoImportEnabled: null,
    dispatchPhrase: null,
    dispatchLost: null,
    failuresByCause: null,
    openFailureTotal: null,
    parked: null,
    issuesClosed: null,
    issuesRelabelled: null,
    neurobagel: null,
    neurobagelFindings: null,
    upstream: null,
    repulls: null,
    rfcs: null,
    tickets: null,
    heartbeats: null,
    d1Ticks: null,
    credentials: null,
    publishMetrics: null,
    errors: [],
  };

  const result: WeeklySummaryResult = {
    applied: apply,
    posted: false,
    gateReason: "",
    facts: null,
    issue: null,
    closedPrevious: null,
    renderedBody: null,
  };

  // ---- The gate. Read before any work: if this week is already posted there is
  // nothing to compute. `force` is for the admin route's dry run, which an operator
  // runs precisely to see the report they would otherwise have to wait for.
  let gate = { proceed: true, reason: "forced" };
  if (!opts.force) {
    try {
      const last = await env.DB.prepare(WEEKLY_SUMMARY_GATE_QUERY).first<{ timestamp: string }>();
      const lastRunAt = last?.timestamp ?? null;
      gate = decideWeeklySummaryGate({
        lastRunAt,
        lastRunMs: lastRunAt === null ? null : parseSqliteUtc(lastRunAt),
        now,
      });
    } catch (err) {
      // Fails CLOSED, like the gate decision itself: a gate that cannot be read
      // must not authorise a post, or a broken read becomes one issue per day.
      gate = { proceed: false, reason: `gate query failed: ${errText(err)}` };
    }
  }
  result.gateReason = gate.reason;
  // `facts` stays null: nothing has been gathered, and saying "unknown" for
  // everything would claim we looked.
  if (!gate.proceed) return result;
  result.facts = facts;

  // ---- Gather. Each fact independently; a failure is a reported unknown. ----
  await gatherImports(env, facts);
  await gatherCoverage(env, facts, deps);
  await gatherFailures(env, facts);
  await gatherParked(env, facts, now);
  await gatherSweepActivity(env, facts, now);
  await gatherNeurobagel(env, facts, now);
  await gatherUpstream(env, facts);
  await gatherRepulls(env, facts, now);
  await gatherRfcs(env, facts, now, deps);
  await gatherTickets(env, facts, now);
  await gatherHeartbeats(env, facts, now);
  await gatherD1Ticks(env, facts, now);
  await gatherCredentials(env, facts, now);
  await gatherPublishMetrics(env, facts, now, apply);

  // Rendered before posting, and returned whether or not the post happens: a dry
  // run's whole value is seeing this.
  result.renderedBody = buildWeeklySummaryBody(facts, nowIso);

  // ---- Post. ----
  try {
    const outcome = await postWeeklySummary(
      env,
      facts,
      { apply, now, body: result.renderedBody },
      deps,
    );
    result.issue = outcome.issue;
    result.closedPrevious = outcome.closedPrevious;
    result.posted = outcome.posted;
  } catch (err) {
    facts.errors.push({ stage: "post", error: errText(err) });
  }

  return result;
}

/**
 * Upstream freshness (epic #1046 phase 4b; ADR 0111): the staleness report over the whole fleet,
 * read-only, as counts. Stale mirrors are REPORTED and never make the week ask for attention
 * (they are the expected backlog until the scheduled re-pull exists, and an alarm that never
 * clears gets muted: ADR 0053). Not seeing is: a mirror OpenNeuro could not be asked about
 * (`unchecked`), a problem OpenNeuro reported, a pass that did not reach every mirror, and a pass
 * that threw each push an `errors` entry, which the headline counts. The first two are an
 * if/else-if: a pass with unchecked mirrors adds ONE entry for them (naming the first problem),
 * and the "problems reported" entry is added only when nothing is unchecked.
 * A truncated pass adds its own entry as well.
 *
 * A thrown error leaves `upstream` null (unknown, not zero) and every other section intact. There
 * is no dependency seam: the real pass runs in every weekly test, against stand-ins.
 */
async function gatherUpstream(env: Bindings, facts: WeeklySummaryFacts): Promise<void> {
  try {
    const upstream = await runUpstreamFleetSummary(env);
    facts.upstream = upstream;
    const unchecked = upstream.counts.states.unchecked;
    if (unchecked > 0) {
      facts.errors.push({
        stage: "upstream",
        error: `${unchecked} mirror(s) could not be compared with OpenNeuro${
          upstream.errors[0] ? `: ${upstream.errors[0]}` : ""
        }`,
      });
    } else if (upstream.errors.length > 0) {
      // A per-mirror failure on an unknown-tag row leaves `unchecked` at 0; a batch-level one is
      // here either way, and an unknown-tag mirror is by definition not compared.
      facts.errors.push({
        stage: "upstream",
        error: `OpenNeuro reported ${upstream.errors.length} problem(s): ${upstream.errors[0]}`,
      });
    }
    if (upstream.truncated) {
      facts.errors.push({
        stage: "upstream",
        error: `the pass did not reach every mirror: ${upstream.examined} of ${upstream.population} were examined`,
      });
    }
  } catch (err) {
    facts.upstream = null;
    facts.errors.push({ stage: "upstream", error: errText(err) });
  }
}

/**
 * The upstream re-pulls' week (epic #1046 phase 7, #1913; ADR 0111): dispatches and merges counted
 * over the window, the switches the Worker reads, the scheduler's last tick, and the reasons a
 * person should look (`upstream-repull-weekly.ts` decides them, and the shared attention rule adds
 * them to the headline). Counts and fixed words, no dataset: the report is filed on a public-facing
 * repository.
 *
 * A read that throws leaves `repulls` null (unknown, never zero) and lists a failed part, which the
 * headline counts; every other section is intact. There is no dependency seam: the real reads run in
 * every weekly test, on a real database. It sends nothing and mails no one.
 */
async function gatherRepulls(env: Bindings, facts: WeeklySummaryFacts, now: Date): Promise<void> {
  try {
    facts.repulls = await gatherRepullFacts(env, {
      from: new Date(now.getTime() - WINDOW_MS),
      to: now,
    });
  } catch (err) {
    facts.repulls = null;
    facts.errors.push({ stage: "repulls", error: errText(err) });
  }
}

/**
 * The RFC clock (RFC program card R3, risk K1): three reads of the public repository
 * `nemarOrg/rfcs` (`rfc-weekly.ts`), so that a clock GitHub switched off after 60 days without
 * repository activity shows within a week. The token is obtained HERE, with `deps.token ?? getDatasetsToken`,
 * because the run holds none while facts are gathered (`postWeeklySummary` obtains one in the post
 * phase, after this); a token that cannot be obtained sends the reads without one.
 *
 * Each read is its own try inside the gather: a failed read leaves its part null (unknown, never
 * zero) and lists a failed part with stage `rfcs`. If the gather itself throws, `rfcs` is null.
 * No new cron, no switch, no mail: it rides the weekly report behind its once-per-week gate.
 */
async function gatherRfcs(
  env: Bindings,
  facts: WeeklySummaryFacts,
  now: Date,
  deps: WeeklySummaryDeps,
): Promise<void> {
  try {
    const { facts: rfcs, errors } = await gatherRfcFacts(env, now, {
      token: deps.token ?? getDatasetsToken,
    });
    facts.rfcs = rfcs;
    for (const error of errors) facts.errors.push({ stage: "rfcs", error });
  } catch (err) {
    facts.rfcs = null;
    facts.errors.push({ stage: "rfcs", error: errText(err) });
  }
}

/**
 * The support tickets' week (#1967): one SELECT ({@link ticketWeekQuery}). A failed read leaves
 * `tickets` null (unknown, never zero) and lists a failed part with stage `tickets`; every other
 * section is untouched.
 */
async function gatherTickets(env: Bindings, facts: WeeklySummaryFacts, now: Date): Promise<void> {
  try {
    const q = ticketWeekQuery({
      windowStart: toSqliteUtc(new Date(now.getTime() - WINDOW_MS)),
      idleCutoff: toSqliteUtc(new Date(now.getTime() - TICKET_ESCALATED_IDLE_DAYS * 86_400_000)),
      now: toSqliteUtc(now),
    });
    const row = await env.DB.prepare(q.sql)
      .bind(...q.binds)
      .first<{
        open: number;
        pending: number;
        escalated: number;
        unassigned: number;
        oldest_open_at: string | null;
        escalated_idle: number;
        arrived: number;
        filtered_bulk: number;
        filtered_auto_reply: number;
        filtered_bounce: number;
        filtered_rate_limited: number;
        spam: number;
      }>();
    if (row === null) throw new Error("D1 returned no row for the ticket counts");
    let oldestOpenDays: number | null = null;
    if (row.oldest_open_at !== null) {
      const at = parseSqliteUtc(row.oldest_open_at);
      // An unreadable stamp is not "none": the whole read is unknown.
      if (at === null) throw new Error("the oldest open ticket's created_at could not be read");
      oldestOpenDays = daysSince(at, now.getTime());
    }
    facts.tickets = {
      open: row.open,
      pending: row.pending,
      escalated: row.escalated,
      unassigned: row.unassigned,
      arrived: row.arrived,
      oldestOpenDays,
      escalatedIdle: row.escalated_idle,
      filtered: {
        bulk: row.filtered_bulk,
        auto_reply: row.filtered_auto_reply,
        bounce: row.filtered_bounce,
        rate_limited: row.filtered_rate_limited,
      },
      spam: row.spam,
    };
  } catch (err) {
    facts.tickets = null;
    facts.errors.push({ stage: "tickets", error: errText(err) });
  }
}

async function gatherHeartbeats(
  env: Bindings,
  facts: WeeklySummaryFacts,
  now: Date,
): Promise<void> {
  try {
    const { results } = await env.DB.prepare("SELECT * FROM job_heartbeats").all<JobHeartbeatRow>();
    const byId = new Map(results.map((row) => [row.job_id, row]));
    const rows = HEARTBEAT_REGISTRY.map((entry) => {
      const row = byId.get(entry.id) ?? null;
      return {
        id: entry.id,
        source: entry.source,
        status: evaluateJob(entry, row, now, { clock: "pull" }),
        lastOkAt: row?.last_ok_at ?? null,
        lastOutcome: row?.last_outcome ?? null,
      };
    });
    facts.heartbeats = {
      rows,
      late: rows.filter((row) => row.status === "late").length,
      failing: rows.filter((row) => row.status === "failing").length,
      notWired: rows.filter((row) => row.status === "not_wired").length,
    };
  } catch {
    facts.errors.push({ stage: "heartbeats", error: "Could not read the scheduled job ledger." });
  }
}

type TickMeasurement = Pick<
  ScheduledTickRunRow,
  "cron" | "started_at" | "d1_calls" | "d1_statements"
>;

function numericSummary(values: (number | null)[]): { median: number | null; max: number | null } {
  const sorted = values.filter((n) => n !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return { median: null, max: null };
  const middle = Math.floor(sorted.length / 2);
  return {
    median: (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[middle]) / 2,
    max: sorted[sorted.length - 1],
  };
}

async function gatherD1Ticks(env: Bindings, facts: WeeklySummaryFacts, now: Date): Promise<void> {
  // The first expression in each trigger entry is the production schedule.
  const expected = isNonProductionEnv(env)
    ? []
    : HEARTBEAT_REGISTRY.flatMap((entry) =>
        entry.wired && entry.crons ? entry.crons.slice(0, 1) : [],
      );
  facts.expectedD1Triggers = expected;
  // Allow the current invocation and other recent ticks time to finish recording.
  const measurementCutoff = toSqliteUtc(new Date(now.getTime() - 3_600_000));
  try {
    const { results } = await env.DB.prepare(
      `SELECT cron, started_at, d1_calls, d1_statements FROM scheduled_tick_runs
       WHERE ${TICK_INDEX_PREFIX}
       AND started_at >= ? AND started_at < ?`,
    )
      .bind(toSqliteUtc(new Date(now.getTime() - WINDOW_MS)), toSqliteUtc(now))
      .all<TickMeasurement>();
    const byCron = new Map<string, TickMeasurement[]>();
    if (results.length > 0) {
      for (const cron of expected) byCron.set(cron, []);
    }
    for (const row of results) {
      const cron = triggerEntryFor(row.cron) ? row.cron : "unknown";
      const ticks = byCron.get(cron) ?? [];
      ticks.push(row);
      byCron.set(cron, ticks);
    }
    facts.d1Ticks = [...byCron]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([cron, ticks]) => {
        const calls = numericSummary(ticks.map((row) => row.d1_calls));
        const statements = numericSummary(ticks.map((row) => row.d1_statements));
        return {
          cron,
          ticks: ticks.length,
          medianCalls: calls.median,
          maxCalls: calls.max,
          medianStatements: statements.median,
          maxStatements: statements.max,
          overThreshold: ticks.filter(
            (row) => row.d1_statements !== null && row.d1_statements > D1_TICK_STATEMENT_THRESHOLD,
          ).length,
          unmeasured: ticks.filter(
            (row) =>
              row.started_at < measurementCutoff &&
              (row.d1_calls === null || row.d1_statements === null),
          ).length,
        };
      });
  } catch {
    facts.errors.push({ stage: "d1Ticks", error: "Could not read the D1 tick ledger." });
  }
}

async function gatherCredentials(
  env: Bindings,
  facts: WeeklySummaryFacts,
  now: Date,
): Promise<void> {
  try {
    const { results } = await env.DB.prepare(
      `SELECT state, COUNT(*) AS n, SUM(CASE WHEN checked_at < ? THEN 1 ELSE 0 END) AS stale
       FROM credential_states GROUP BY state`,
    )
      .bind(toSqliteUtc(new Date(now.getTime() - 3 * 86_400_000)))
      .all<{ state: CredentialState; n: number; stale: number }>();
    const byState = new Map(results.map((row) => [row.state, row.n]));
    facts.credentials = {
      ok: byState.get("ok") ?? 0,
      expiring: byState.get("expiring") ?? 0,
      expired: byState.get("expired") ?? 0,
      rejected: byState.get("rejected") ?? 0,
      noExpiry: byState.get("no_expiry") ?? 0,
      stale: results.reduce((total, row) => total + row.stale, 0),
    };
  } catch {
    // The public report prints errors. Keep credential-derived read details out of it.
    facts.errors.push({ stage: "credentials", error: "Could not read credential state counts." });
  }
}

/**
 * Time to publish and availability (epic #2713, #2717), from the one service the admin route and
 * the public stats route read. On an applied run, first a bounded backfill of older mirrors' snapshot
 * times (at most 50, one OpenNeuro request); it fails open: a backfill that throws is logged and the figures are
 * computed anyway, with what it did not reach still unknown. A failure of the figures leaves
 * `publishMetrics` null (unknown, never zero) and lists a failed part.
 */
async function gatherPublishMetrics(
  env: Bindings,
  facts: WeeklySummaryFacts,
  now: Date,
  apply: boolean,
): Promise<void> {
  // The backfill asks OpenNeuro and writes rows, so only an applied run does it: a dry run (the
  // admin route's default) reads.
  if (apply) {
    try {
      await backfillSnapshotTimes(env, { now });
    } catch (err) {
      console.error("[import-weekly] snapshot backfill failed; computing without it:", err);
    }
  }
  try {
    facts.publishMetrics = await computePublishMetrics(env.DB, { now });
  } catch (err) {
    facts.publishMetrics = null;
    facts.errors.push({ stage: "publish-metrics", error: errText(err) });
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function gatherImports(env: Bindings, facts: WeeklySummaryFacts): Promise<void> {
  try {
    const week = await env.DB.prepare(IMPORTED_THIS_WEEK_QUERY)
      .bind(toSqliteUtc(new Date(facts.windowStart)))
      .first<{ n: number }>();
    facts.importedThisWeek = week?.n ?? null;
    const total = await env.DB.prepare(IMPORTED_TOTAL_QUERY).first<{ n: number }>();
    facts.importedTotal = total?.n ?? null;
  } catch (err) {
    facts.errors.push({ stage: "imports", error: errText(err) });
  }
}

/**
 * Coverage, from phase 3's sweep run READ-ONLY.
 *
 * `apply: false` deliberately, and never `runImportCoverageSweepCron`, which forces
 * `apply: true` -- calling that here would make the weekly job file and close the
 * coverage issue as a side effect of writing a report.
 *
 * This is a second OpenNeuro scan on the weekly day (the daily tick already ran
 * one), which is ~52 extra scans a year. Taken over threading the daily result
 * through so the two jobs stay independent: a coverage failure must not stop the
 * weekly report, and vice versa.
 *
 * An `unknown` coverage verdict leaves every DERIVED coverage field null, so the
 * report says unknown rather than zero -- the whole point of the phase. Only
 * `enabled` survives, because it is read from the binding rather than derived.
 */
async function gatherCoverage(
  env: Bindings,
  facts: WeeklySummaryFacts,
  deps: WeeklySummaryDeps,
): Promise<void> {
  const coverage = deps.coverage ?? runImportCoverageSweep;
  try {
    const c = await coverage(env, { apply: false });
    facts.coverageStatus = c.status;
    facts.coverageReason = c.reason;
    // `enabled` is the ONE field safe to publish on any verdict: it is
    // `env.AUTO_IMPORT_ENABLED === "true"`, a synchronous binding read taken before
    // the sweep does any I/O, so it cannot be an unmeasured initialiser.
    facts.autoImportEnabled = c.enabled;
    if (c.status === "unknown") {
      // The sweep could not see, so NOTHING it derived may be published -- and that
      // includes the dispatch fields, which is where an earlier version of this
      // function got it wrong. On the discovery-failure path the sweep returns
      // before `COVERAGE_LAST_DISPATCH_QUERY` runs at all, so `dispatchAgeHours` is
      // still the initialiser `null` and `dispatchLost` still `false`. Assigning
      // them above this guard published "Last dispatch: never recorded" and
      // "Dispatches landing: yes" as measured fact on a week when the dispatch row
      // was never read -- a reassuring invention in the one artifact this phase
      // exists to keep from inventing reassurance.
      facts.errors.push({ stage: "coverage", error: c.reason });
      return;
    }
    facts.dispatchPhrase = dispatchPhrase(c.dispatchAgeHours);
    facts.dispatchLost = c.dispatchLost;
    facts.outstanding = outstandingCount(c.backlog);
    facts.discovered = c.discovered;
    facts.importedNotInScan = c.importedNotInScan;
  } catch (err) {
    facts.errors.push({ stage: "coverage", error: errText(err) });
  }
}

async function gatherFailures(env: Bindings, facts: WeeklySummaryFacts): Promise<void> {
  try {
    const rows = await env.DB.prepare(OPEN_FAILURES_QUERY).all<{
      dataset_id: string;
      stage: string;
      last_error: string | null;
    }>();
    if (!rows.results) throw new Error("D1 returned null results");
    // Zero-filled from the label list so every cause appears, the same discipline
    // `GET /admin/imports` uses for `by_status`. A cause missing from the table is
    // indistinguishable from a cause at zero otherwise.
    const byCause: Record<string, number> = {};
    for (const label of IMPORT_FAILURE_CAUSE_LABELS) byCause[label] = 0;
    for (const r of rows.results) {
      const { label } = classifyImportFailure({ stage: r.stage, lastError: r.last_error });
      byCause[label] = (byCause[label] ?? 0) + 1;
    }
    facts.failuresByCause = byCause;
    facts.openFailureTotal = rows.results.length;
  } catch (err) {
    facts.errors.push({ stage: "failures", error: errText(err) });
  }
}

async function gatherParked(env: Bindings, facts: WeeklySummaryFacts, now: Date): Promise<void> {
  try {
    const rows = await env.DB.prepare(PARKED_QUERY).all<{
      dataset_id: string;
      blocklist_reason: string | null;
      first_incomplete_at: string | null;
    }>();
    if (!rows.results) throw new Error("D1 returned null results");
    const parked: ParkedDataset[] = rows.results.map((r) => ({
      datasetId: r.dataset_id,
      reason: r.blocklist_reason,
      // NULL is possible on rows predating the retry engine, and then the duration
      // is genuinely unknown. Reporting 0 would say "parked today".
      parkedDays: daysSince(
        r.first_incomplete_at === null ? null : parseSqliteUtc(r.first_incomplete_at),
        now.getTime(),
      ),
    }));
    facts.parked = parked;
  } catch (err) {
    facts.errors.push({ stage: "parked", error: errText(err) });
  }
}

/**
 * What the daily triage sweep did in the window.
 *
 * Reads the audit rows the cron wrappers write as of phase 4. Before that only the
 * admin routes wrote them, so this is `unknown` for the first week -- which is the
 * honest answer, not a bug.
 */
async function gatherSweepActivity(
  env: Bindings,
  facts: WeeklySummaryFacts,
  now: Date,
): Promise<void> {
  try {
    // The same instant `facts.windowStart` was derived from, so consecutive reports
    // tile exactly instead of drifting by however long the OpenNeuro scan took.
    const rows = await env.DB.prepare(SWEEP_ACTIVITY_QUERY)
      .bind(toSqliteUtc(new Date(now.getTime() - WINDOW_MS)), toSqliteUtc(now))
      .all<{ details: string | null }>();
    if (!rows.results) throw new Error("D1 returned null results");
    let closed = 0;
    let relabelled = 0;
    let cronRows = 0;
    let failedRuns = 0;
    for (const r of rows.results) {
      if (!r.details) {
        // Cannot be attributed to the cron or counted. Reported rather than skipped,
        // because treating it as a zero is the mistake this phase is about.
        facts.errors.push({
          stage: "sweep-activity",
          error: "an import_issue_triage audit row had no details payload",
        });
        continue;
      }
      let d: {
        source?: string;
        closed?: number | null;
        relabelled?: number | null;
        failed?: boolean;
        error?: string;
      };
      try {
        d = JSON.parse(r.details);
      } catch {
        facts.errors.push({
          stage: "sweep-activity",
          error: "an import_issue_triage audit row's details was not JSON",
        });
        continue;
      }
      // The cron's own rows only: see the note on SWEEP_ACTIVITY_QUERY.
      if (d.source !== "cron") continue;
      cronRows++;
      // A row from a run that THREW proves the cron ran -- which is why it counts
      // toward `cronRows` -- but measured nothing, so it contributes no counts and is
      // surfaced instead. Without this the week would read as quiet when in fact
      // every run failed, and "the token expired" is the likeliest cause.
      if (d.failed === true) {
        failedRuns++;
        facts.errors.push({
          stage: "sweep-activity",
          error: `a daily triage run failed: ${d.error ?? "no reason recorded"}`,
        });
        continue;
      }
      closed += typeof d.closed === "number" ? d.closed : 0;
      relabelled += typeof d.relabelled === "number" ? d.relabelled : 0;
    }
    // No CRON rows at all leaves both null. The crons write one per run, so an absence
    // means they did not run -- unknown, not zero.
    if (cronRows === 0) return;
    // Every row we found was a failure: the cron ran and never once completed, so
    // there is no measurement to report. Null, not zero, and the per-run errors above
    // say why.
    if (failedRuns === cronRows) return;
    facts.issuesClosed = closed;
    facts.issuesRelabelled = relabelled;
  } catch (err) {
    facts.errors.push({ stage: "sweep-activity", error: errText(err) });
  }
}

/**
 * The Neurobagel week: the daily runs and their verdicts, and a COUNT of findings that need a
 * person. Counts only, because a dataset behind a finding may be an anonymous deposit and the
 * report is filed on a public-facing repository: nothing here carries a kind or an identifier.
 *
 * FINDINGS are counted, not rows, and from every place the feature records one, so the number
 * agrees with `nemar admin neurobagel status`: the writer's standing refusals (its ledger, as
 * `status` reads it), the anonymity sweep's findings and the verification sweep's, each dataset
 * once however many daily runs repeated it. They do not depend on whether a daily row exists:
 * a week in which the verification sweep never ran still has its findings.
 *
 * No daily row at all leaves `neurobagel` null: the sweep writes one on every run, so none means
 * it did not run, which is unknown and not zero.
 */
async function gatherNeurobagel(
  env: Bindings,
  facts: WeeklySummaryFacts,
  now: Date,
): Promise<void> {
  const from = toSqliteUtc(new Date(now.getTime() - WINDOW_MS));
  const to = toSqliteUtc(now);

  // ---- Findings: distinct datasets, from the three places. ----
  try {
    const datasets = new Set<string>();
    const ledger = await readLedger(env.DB);
    for (const entry of ledger.values()) {
      if (entry.label.state === "anonymity") datasets.add(entry.dataset_id);
    }
    const rows = await env.DB.prepare(NEUROBAGEL_FINDINGS_QUERY)
      .bind(from, to)
      .all<{ action: string; resource_id: string | null; details: string | null }>();
    if (!rows.results) throw new Error("D1 returned null results");
    let unreadable = 0;
    rows.results.forEach((r, i) => {
      // A row without a dataset still counts, once, under a key no dataset can have.
      const key = r.resource_id ?? `row-${i}`;
      if (r.action === VERIFY_ACTIONS.nodeAnonymity) {
        datasets.add(key);
        return;
      }
      try {
        const parsed = JSON.parse(r.details ?? "") as { findings?: { check?: unknown }[] };
        if (parsed.findings?.some((f) => f.check === NEUROBAGEL_STORE_CHECK)) datasets.add(key);
      } catch {
        unreadable++;
      }
    });
    // An unreadable row might have been one of ours: the count is then unknown, not low.
    if (unreadable > 0) {
      facts.errors.push({
        stage: "neurobagel",
        error: `${unreadable} audit row(s) could not be read, so the count of findings is unknown`,
      });
    } else facts.neurobagelFindings = datasets.size;
  } catch (err) {
    facts.errors.push({ stage: "neurobagel", error: errText(err) });
  }

  // ---- The daily runs. ----
  try {
    const rows = await env.DB.prepare(NEUROBAGEL_VERIFICATION_QUERY)
      .bind(from, to)
      .all<{ details: string | null }>();
    if (!rows.results) throw new Error("D1 returned null results");
    const zero = (): VerdictDays => ({ healthy: 0, alarm: 0, unknown: 0, unchecked: 0 });
    const days = zero();
    const checkDays = {
      store: zero(),
      node: zero(),
      registration: zero(),
      drift: zero(),
    };
    let runs = 0;
    let failedRuns = 0;
    let latest: NeurobagelWeekly["latest"] | null = null;
    for (const r of rows.results) {
      const parsed = parseHeartbeat(r.details);
      if (parsed === null) {
        facts.errors.push({
          stage: "neurobagel",
          error: "a verification heartbeat row could not be read",
        });
        continue;
      }
      const v = parsed.verification;
      if (v.trigger !== "cron") continue;
      runs++;
      if (v.failed) failedRuns++;
      days[v.overall]++;
      for (const name of WEEKLY_NEUROBAGEL_CHECKS) checkDays[name][v.checks[name].verdict]++;
      latest = {
        at: v.at,
        overall: v.overall,
        checks: {
          store: { verdict: v.checks.store.verdict, reason: v.checks.store.reason },
          node: { verdict: v.checks.node.verdict, reason: v.checks.node.reason },
          registration: {
            verdict: v.checks.registration.verdict,
            reason: v.checks.registration.reason,
          },
          drift: { verdict: v.checks.drift.verdict, reason: v.checks.drift.reason },
        },
      };
    }
    if (latest === null) return;
    facts.neurobagel = { runs, failedRuns, days, checkDays, latest };
  } catch (err) {
    facts.errors.push({ stage: "neurobagel", error: errText(err) });
  }
}

/**
 * File this week's issue and close last week's.
 *
 * The body is written ONCE and never rewritten: this is a historical record of a
 * closed window (phase 2's rollup shape), not a current-state document (phase 3's
 * shape). A rewrite would restate the window's numbers from a different instant
 * than the window it claims to describe.
 *
 * Dedup is the week-labelled title; the audit row is the record and next week's input
 * for "what the daily sweeps did". NEITHER is atomic -- the title check is itself a
 * read-then-write and GitHub permits duplicate titles -- so they are defence in depth
 * against ordinary repetition, not a lock. What actually caps repetition is the
 * Monday-only day guard in `scheduled()`. The title's real advantage over the audit row
 * is durability: it survives a lost or purged row.
 *
 * The audit row is reserved BEFORE the GitHub write, per `autoImportTick`'s rule: if
 * the reservation fails we never post, and if the post fails after it we simply miss
 * a week -- far better than a duplicate every day.
 */
async function postWeeklySummary(
  env: Bindings,
  facts: WeeklySummaryFacts,
  ctx: { apply: boolean; now: Date; body: string },
  deps: WeeklySummaryDeps,
): Promise<{
  issue: WeeklySummaryResult["issue"];
  closedPrevious: number | null;
  posted: boolean;
}> {
  const listOpenIssues = deps.listOpenIssues ?? listOpenIssuesByLabel;
  const create = deps.create ?? createIssue;
  const comment = deps.comment ?? addIssueComment;
  const close = deps.close ?? closeIssue;
  const token = deps.token ?? getDatasetsToken;

  const title = importWeeklySummaryIssueTitle(facts.week);
  const nowIso = ctx.now.toISOString();
  const pat = await token(env);
  const open = await listOpenIssues(IMPORT_FAILURE_ISSUES_REPO, IMPORT_WEEKLY_ISSUE_LABEL, pat);

  const existing = open.find((i) => i.title === title);
  if (existing) {
    // The title dedup caught what the audit gate did not -- a D1 gate row lost, or
    // two invocations racing. Not an error: the week is already reported.
    //
    // `already-filed`, NOT `would-create`. The type declared this value and the log
    // formatter branched on it, but nothing ever returned it, so an APPLIED run that
    // landed here logged "not posted (dry run)" -- and `index.ts` escalates that line
    // to console.error, making the loudest line of the week a false one. The issue
    // number is carried too: an operator asking why nothing was posted wants the
    // thing that already exists.
    return {
      issue: { number: existing.number, action: "already-filed" },
      closedPrevious: null,
      posted: false,
    };
  }

  if (!ctx.apply) {
    return { issue: { number: null, action: "would-create" }, closedPrevious: null, posted: false };
  }

  const body = ctx.body;

  // Reserve first. A failure here means no post, which is the safe direction.
  let reservationId: number | null = null;
  try {
    const written = await auditLogStatement(env.DB, {
      userId: null,
      action: WEEKLY_SUMMARY_AUDIT_ACTION,
      resourceType: "issue",
      resourceId: facts.week,
      details: JSON.stringify({
        week: facts.week,
        imported_this_week: facts.importedThisWeek,
        imported_total: facts.importedTotal,
        outstanding: facts.outstanding,
        open_failures: facts.openFailureTotal,
        parked: facts.parked?.length ?? null,
        errors: facts.errors.length,
      }),
    }).run();
    // D1 reports the inserted rowid here. If a future driver stops doing so this
    // stays null and the release below simply does not fire, which fails in the
    // burn-the-week direction rather than deleting the wrong row.
    const rowId = (written as { meta?: { last_row_id?: number } }).meta?.last_row_id;
    reservationId = typeof rowId === "number" ? rowId : null;
  } catch (err) {
    // Refuse to post without the reservation: posting anyway risks one issue per
    // day for as long as the write keeps failing.
    throw new Error(`weekly summary gate reservation failed, not posting: ${errText(err)}`);
  }

  let created: GitHubIssue;
  try {
    created = await create(
      IMPORT_FAILURE_ISSUES_REPO,
      title,
      body,
      [IMPORT_WEEKLY_ISSUE_LABEL],
      pat,
    );
  } catch (err) {
    // RELEASE the reservation. Reserve-before-acting is autoImportTick's rule, but
    // that rule assumes a caller retrying every 30 minutes; here the Monday-only day
    // guard already prevents repetition, so an un-released row would burn the whole
    // week -- and there is no operator override, because the route forces past the
    // gate only on a DRY run. Releasing keeps the anti-duplicate property without
    // the trap.
    try {
      if (reservationId === null) {
        throw new Error("the reservation row id was not reported, so it cannot be released");
      }
      await env.DB.prepare(WEEKLY_SUMMARY_RELEASE_SQL).bind(reservationId).run();
    } catch (releaseErr) {
      // Now the week really is burnt, so say so loudly: this is the one state an
      // operator must know about, since the next attempt is seven days away.
      console.error(
        `[import-weekly] post failed AND the reservation for ${facts.week} could not be released; this week will not be re-attempted:`,
        releaseErr,
      );
    }
    throw err;
  }
  console.log(
    `[import-weekly] filed ${IMPORT_FAILURE_ISSUES_REPO}#${created.number} for ${facts.week}`,
  );

  // Close last week's. Best-effort: this week's report is the deliverable, and a
  // failure to tidy must not undo it.
  let closedPrevious: number | null = null;
  const previous = findPreviousWeekly(open, facts.week);
  if (previous) {
    try {
      await close(IMPORT_FAILURE_ISSUES_REPO, previous.number, pat);
      closedPrevious = previous.number;
      // Mutate first, then comment (ADR 0052): a comment ahead of a failed close is
      // a claim that repeats.
      await comment(
        IMPORT_FAILURE_ISSUES_REPO,
        previous.number,
        buildWeeklyRolloverComment(facts.week, created.number, nowIso),
        pat,
      );
    } catch (err) {
      facts.errors.push({ stage: "rollover", error: errText(err) });
    }
  }

  return { issue: { number: created.number, action: "created" }, closedPrevious, posted: true };
}

/**
 * The most recent OTHER weekly issue, to close as this week's is filed.
 *
 * Chosen by sorting parsed week labels rather than by issue number, because the
 * numbers are shared with every other issue on the repo and a manual re-file would
 * break the ordering. `2026-W37` sorts lexicographically in chronological order
 * within a year, which is why the label is zero-padded.
 */
function findPreviousWeekly(open: readonly GitHubIssue[], thisWeek: string): GitHubIssue | null {
  const candidates = open
    .map((i) => ({ issue: i, week: parseWeeklySummaryIssueTitle(i.title) }))
    // Strictly EARLIER, not merely different. Filtering on `!== thisWeek` let a
    // future-labelled issue win the sort -- clock-skewed or hand-filed -- so the
    // rollover closed it, commented a false supersession, and left the real previous
    // week open forever: the accumulating tracker this epic is about.
    .filter((c): c is { issue: GitHubIssue; week: string } => c.week !== null && c.week < thisWeek)
    // Consistent comparator: returning -1 for equal weeks is not a valid ordering.
    .sort((a, b) => (a.week < b.week ? 1 : a.week > b.week ? -1 : 0));
  return candidates[0]?.issue ?? null;
}

/**
 * The cron's entry point: post for real, and refuse outside production.
 *
 * Same split as `runImportIssueSweepCron` and `runImportCoverageSweepCron`. The raw
 * function stays unguarded so the admin route can dry-run it anywhere; this wrapper
 * carries the `apply` and the environment guard, because
 * `IMPORT_FAILURE_ISSUES_REPO` is hardcoded and `nemarDatasets` is shared with
 * production. `deps` is threaded so a test can assert the guard in both directions.
 *
 * The day-of-week check is the CALLER's, in `scheduled()`, so this stays callable
 * on demand -- but it is a pure exported function, because nothing in this repo can
 * test a decision made inline in a `.then()`.
 */
export async function runWeeklyImportSummaryCron(
  env: Bindings,
  deps: WeeklySummaryDeps = {},
): Promise<WeeklySummaryResult | null> {
  if (isNonProductionEnv(env)) {
    console.log("[import-weekly] skipped (non-production)");
    return null;
  }
  return runWeeklyImportSummary(env, { apply: true }, deps);
}

/** One-line cron summary. */
export function weeklySummaryCronLine(result: WeeklySummaryResult): string {
  // Three different non-posts, and an earlier version reported all of them as a gate
  // refusal by printing `gateReason` unconditionally -- so a failed post logged "no
  // weekly summary has ever been posted", and a title-dedup hit logged the gate's
  // APPROVAL string as its reason for refusing. Each now says what actually happened.
  if (result.facts === null) return `[import-weekly] not posted: ${result.gateReason}`;
  const failed = result.facts.errors.find((e) => e.stage === "post");
  if (failed) return `[import-weekly] POST FAILED for ${result.facts.week}: ${failed.error}`;
  if (result.issue?.action === "already-filed") {
    return `[import-weekly] ${result.facts.week} was already filed as #${result.issue.number}; the gate had approved it, so a run was lost or raced`;
  }
  if (!result.posted) {
    return `[import-weekly] not posted (dry run) for ${result.facts.week}`;
  }
  return `[import-weekly] ${weeklySummaryLogLine(result.facts, result.issue?.number ?? null)}${
    result.closedPrevious === null ? "" : ` closed_previous=#${result.closedPrevious}`
  }`;
}
