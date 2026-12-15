/**
 * The daily check from the ADR "Every scheduled job reports to one heartbeat ledger".
 *
 * Per claimed run: at most eight D1 calls here (claim batch, seed batch, pull batch, credential
 * batch and CI read, ledger read, threshold read, prune), plus the caller's one beat write.
 * GitHub: one credential rate-limit read, two Actions reads per wired
 * workflow and one per eligible repository, with at most one anonymous retry per public read.
 * Token mints are separate. Issue maintenance uses at most three calls (one list, up to two
 * writes), with no pagination or retries. An incomplete issue list authorizes no write.
 */

import { z } from "zod";
import type { Bindings } from "../types/bindings";
import {
  CREDENTIAL_PROBLEM_STATES,
  type CredentialCounts,
  probeWorkerCredentials,
} from "./credential-probe";
import { getDatasetsToken, getInstallationToken, resolveInstallationId } from "./github-auth";
import { GITHUB_API } from "./github/shared";
import { BEAT_SKIPPED, type HeartbeatOutcome, type JobHeartbeatRow, ledgerTime } from "./heartbeat";
import {
  type GithubWorkflowEntry,
  HEARTBEAT_REGISTRY,
  type HeartbeatEntry,
} from "./heartbeat-registry";

export const D1_TICK_STATEMENT_THRESHOLD = 800;

const JOB_ID = "heartbeat-check";
const checkEntry = HEARTBEAT_REGISTRY.find(({ id }) => id === JOB_ID);
if (!checkEntry) throw new Error("Missing heartbeat-check registry entry");
const PULL_FRESHNESS_MS = (checkEntry.everyMinutes + checkEntry.graceMinutes) * 60_000;
const TRACKING_REPO = "nemarDatasets/.github";
const TRACKING_LABEL = "scheduled-late";
const TRACKING_TITLE = "Scheduled jobs late or failing";
const READ_TIMEOUT_MS = 15_000;
const DAY_MS = 86_400_000;

const SEED_JOB = `INSERT OR IGNORE INTO job_heartbeats (job_id, source, first_seen_at, updated_at)
  VALUES (?, ?, ?, ?)`;
const CLAIM_DAY = `UPDATE job_heartbeats SET last_started_at = ?1
  WHERE job_id = 'heartbeat-check' AND (last_started_at IS NULL OR last_started_at < ?2)`;
const UPDATE_WORKFLOW = `UPDATE job_heartbeats SET
  last_started_at = COALESCE(?2, last_started_at),
  last_finished_at = COALESCE(?3, last_finished_at),
  last_outcome = ?4,
  last_ok_at = COALESCE(?5, last_ok_at),
  last_failed_at = COALESCE(?6, last_failed_at),
  last_error = COALESCE(?7, last_error),
  consecutive_failures = ?8,
  last_run_url = COALESCE(?9, last_run_url),
  updated_at = ?10
  WHERE job_id = ?1`;
// A pull that finds no completed runs still records when it looked.
const STAMP_PULL = "UPDATE job_heartbeats SET updated_at = ?2 WHERE job_id = ?1";

// Include every stored trigger, including "unknown", while using the (cron, started_at) index.
export const TICK_INDEX_PREFIX = "cron IN (SELECT DISTINCT cron FROM scheduled_tick_runs)";

type EvaluationRow = Pick<
  JobHeartbeatRow,
  "first_seen_at" | "last_finished_at" | "last_ok_at" | "last_outcome" | "updated_at"
>;
type JobStatus = "on_time" | "late" | "failing" | "unreadable" | "not_wired";

/**
 * `clock: "current"` judges every row at `now` (the daily check, which decides the tracking issue).
 * `clock: "pull"` judges a GitHub row at its last pull while that pull is fresh (the admin list and
 * the weekly report). A row counts as pulled only once a pull recorded a finished run
 * (`last_finished_at`); after that every pull, including one that finds no runs, stamps
 * `updated_at`. A seed-only row's `updated_at` is its seeding time, not a pull, so it is judged at
 * `now`: a missing pull never makes a late job look on time.
 */
export function evaluateJob(
  entry: HeartbeatEntry,
  row: EvaluationRow | null,
  now: Date,
  { unreadable = false, clock }: { unreadable?: boolean; clock: "pull" | "current" },
): JobStatus {
  if (!entry.wired) return "not_wired";
  if (unreadable || row === null) return "unreadable";
  const anchor = Date.parse(`${(row.last_ok_at ?? row.first_seen_at).replace(" ", "T")}Z`);
  let evaluatedAt = now.getTime();
  if (clock === "pull" && entry.source === "github" && row.last_finished_at !== null) {
    const pulledAt = Date.parse(`${row.updated_at.replace(" ", "T")}Z`);
    if (evaluatedAt - pulledAt <= PULL_FRESHNESS_MS) evaluatedAt = pulledAt;
  }
  if (evaluatedAt - anchor > (entry.everyMinutes + entry.graceMinutes) * 60_000) {
    return "late";
  }
  return row.last_outcome && row.last_outcome !== "ok" ? "failing" : "on_time";
}

const workflowState = z.object({
  state: z.enum(["active", "disabled_inactivity", "disabled_manually", "disabled_fork", "deleted"]),
});

const runConclusion = z.enum([
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "startup_failure",
  "action_required",
  "neutral",
  "skipped",
  "stale",
]);

const outcomes = {
  success: "ok",
  failure: "failed",
  cancelled: "cancelled",
  timed_out: "timed_out",
  startup_failure: "failed",
  action_required: "failed",
  neutral: "failed",
  skipped: "failed",
  stale: "failed",
} satisfies Record<z.infer<typeof runConclusion>, HeartbeatOutcome>;

const runTime = z
  .string()
  .refine((value) => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false;
    const millis = Date.parse(value);
    return (
      Number.isFinite(millis) && new Date(millis).toISOString() === value.replace("Z", ".000Z")
    );
  })
  .transform((value) => ledgerTime(new Date(value)));

const workflowRuns = z.object({
  workflow_runs: z
    .array(
      z.object({
        conclusion: runConclusion,
        created_at: runTime,
        updated_at: runTime,
        html_url: z.string(),
      }),
    )
    .max(10),
});

const repositoryRuns = z.object({
  workflow_runs: z
    .array(
      z.object({
        path: z.string().regex(/^\.github\/workflows\/[A-Za-z0-9_.-]{1,200}\.ya?ml$/),
      }),
    )
    .max(30),
});

function runLink(repo: string, url: string | null): string | null {
  const prefix = `https://github.com/${repo}/actions/runs/`;
  return url &&
    url.length <= 512 &&
    url.startsWith(prefix) &&
    /^\d+$/.test(url.slice(prefix.length))
    ? url
    : null;
}

/**
 * Raw GitHub response text stays out of errors, logs and issue bodies.
 *
 * A redirect is never followed: `redirect: "manual"` hands back the 3xx, which every caller treats
 * as a failed read. NOT `redirect: "error"`: workerd refuses that value with a TypeError before any
 * request leaves, though Bun accepts it (the first production run failed on exactly that).
 */
function githubRequest(path: string, token: string | null, method = "GET", body?: object) {
  return fetch(`${GITHUB_API()}${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "nemar-worker",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
}

type GitHubRead = <T>(path: string, schema: z.ZodType<T>) => Promise<T | null>;

function actionReader(token: string | null, retryAnonymously: boolean): GitHubRead {
  return async (path, schema) => {
    try {
      let response = await githubRequest(path, token);
      if (retryAnonymously && token !== null && [401, 403, 404].includes(response.status)) {
        await response.body?.cancel();
        response = await githubRequest(path, null);
      }
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      return schema.parse(await response.json());
    } catch {
      return null;
    }
  };
}

async function privateReader(env: Bindings): Promise<GitHubRead | null> {
  const installationId = resolveInstallationId(env, "nemarOrg");
  if (installationId === undefined) return null;
  try {
    const token = await getInstallationToken(env, installationId, {
      baseUrl: GITHUB_API(),
      // Token minting only invokes fetch; Bun's test type also includes Bun-only methods.
      fetchFn: ((url, init) =>
        fetch(url, {
          ...init,
          redirect: "manual",
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        })) as typeof fetch,
    });
    return actionReader(token, false);
  } catch {
    return null;
  }
}

type WorkflowObservation =
  | { kind: "unavailable" }
  | { kind: "absent"; write: D1PreparedStatement }
  | { kind: "present"; write: D1PreparedStatement };

async function pullWorkflow(
  db: D1Database,
  entry: GithubWorkflowEntry,
  read: GitHubRead | null,
  now: string,
): Promise<WorkflowObservation> {
  if (!read) return { kind: "unavailable" };
  const path = `/repos/${entry.repo}/actions/workflows/${entry.workflow}`;
  const [workflow, page] = await Promise.all([
    read(path, workflowState),
    read(`${path}/runs?event=schedule&status=completed&per_page=10`, workflowRuns),
  ]);
  if (!workflow || !page) return { kind: "unavailable" };
  const runs = page.workflow_runs;
  if (runs.some((run) => !runLink(entry.repo, run.html_url))) return { kind: "unavailable" };
  // GitHub returns newest first. Preserve its order for runs created in the same second.
  runs.sort((a, b) => b.created_at.localeCompare(a.created_at));
  const newest = runs[0];
  const disabled = workflow.state !== "active";
  if (!newest && !disabled) {
    return { kind: "absent", write: db.prepare(STAMP_PULL).bind(entry.id, now) };
  }
  const outcome = disabled ? "disabled" : outcomes[newest.conclusion];
  const successIndex = runs.findIndex((run) => run.conclusion === "success");
  const success = runs[successIndex];
  const mostRecentFailure = runs.find((run) => run.conclusion !== "success");
  return {
    kind: "present",
    write: db
      .prepare(UPDATE_WORKFLOW)
      .bind(
        entry.id,
        newest?.created_at ?? null,
        newest?.updated_at ?? null,
        outcome,
        success?.updated_at ?? null,
        disabled ? now : (mostRecentFailure?.updated_at ?? null),
        disabled ? workflow.state : (mostRecentFailure?.conclusion ?? null),
        successIndex < 0 ? runs.length : successIndex,
        newest?.html_url ?? null,
        now,
      ),
  };
}

interface Problem {
  key: string;
  text: string;
}

interface TickOverThreshold {
  id: number;
  cron: string;
  started_at: string;
  d1_statements: number;
}

interface CheckedJob {
  entry: HeartbeatEntry;
  status: JobStatus;
  row: JobHeartbeatRow | null;
}

interface CheckReport {
  jobs: CheckedJob[];
  ticks: TickOverThreshold[];
  unregistered: Problem[];
  unreadableRepos: string[];
  credentials: CredentialCounts;
}

type IssueAction = "created" | "refreshed" | "commented" | "closed" | "none";

function credentialCountLine(state: keyof CredentialCounts, count: number): string {
  return `- ${state}: ${count}${state === "unknown" ? " (could not be checked)" : ""}`;
}

function renderBody(report: CheckReport, keys: string[], mention: boolean): string {
  const lines = [
    ...(mention ? ["@nemarAdmin", ""] : []),
    "Daily scheduled job check.",
    "",
    "| Job | Source | Status | Last success (UTC) | Last outcome | Run |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const { entry, status, row } of report.jobs) {
    if (status === "on_time") continue;
    const link =
      entry.source === "github" && !entry.private
        ? runLink(entry.repo, row?.last_run_url ?? null)
        : null;
    lines.push(
      `| ${entry.id} | ${entry.source} | ${status} | ${row?.last_ok_at ?? "-"} | ${row?.last_outcome ?? "-"} | ${link ? `[run](${link})` : "-"} |`,
    );
  }
  if (report.ticks.length) {
    lines.push("", "### Ticks over the D1 statement threshold", "");
    for (const tick of report.ticks) {
      lines.push(
        `- \`${tick.cron}\` used ${tick.d1_statements} statements at ${tick.started_at} UTC.`,
      );
    }
  }
  if (report.unregistered.length || report.unreadableRepos.length) {
    lines.push("", "### Scheduled workflow discovery", "");
    for (const problem of report.unregistered) lines.push(`- ${problem.text}`);
    for (const repo of report.unreadableRepos)
      lines.push(`- could not read scheduled workflows in \`${repo}\``);
  }
  lines.push("", "### Credentials", "");
  for (const state of ["ok", "no_expiry", ...CREDENTIAL_PROBLEM_STATES] as const) {
    lines.push(credentialCountLine(state, report.credentials[state]));
  }
  lines.push("", `<!-- heartbeat-problems: ${keys.join(" ")} -->`);
  return lines.join("\n");
}

const openIssues = z
  .array(
    z.object({
      number: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      title: z.string(),
      state: z.literal("open"),
      body: z.string().nullable(),
      pull_request: z.unknown().optional(),
    }),
  )
  .max(100);

async function issueRequest(path: string, token: string, method?: string, body?: object) {
  const response = await githubRequest(
    `/repos/${TRACKING_REPO}/issues${path}`,
    token,
    method,
    body,
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Heartbeat tracking issue request failed (HTTP ${response.status})`);
  }
  return response;
}

async function writeIssue(
  path: string,
  token: string,
  method: string,
  body: object,
): Promise<void> {
  const response = await issueRequest(path, token, method, body);
  await response.body?.cancel();
}

async function reconcileIssue(report: CheckReport, token: string): Promise<IssueAction> {
  const listed = await issueRequest(`?state=open&labels=${TRACKING_LABEL}&per_page=100`, token);
  const issues = openIssues.parse(await listed.json());
  if (listed.headers.has("link") || issues.length === 100) {
    throw new Error("Heartbeat tracking issue list may be incomplete");
  }
  const matches = issues.filter((issue) => issue.title === TRACKING_TITLE && !issue.pull_request);
  if (matches.length > 1) throw new Error("Multiple open heartbeat tracking issues");
  const issue = matches[0];

  const problems: Problem[] = [...report.unregistered];
  const credentialProblems = CREDENTIAL_PROBLEM_STATES.map((state) => {
    const count = report.credentials[state];
    const prefix = `credential:${state}:`;
    return { state, count, prefix, key: `${prefix}${count}` };
  });
  const activeCredentials = credentialProblems.filter(({ count }) => count > 0);
  for (const tick of report.ticks) {
    problems.push({
      key: `tick:${tick.id}`,
      text: `tick \`${tick.cron}\` used ${tick.d1_statements} statements at ${tick.started_at} UTC`,
    });
  }
  for (const { entry, status } of report.jobs) {
    if (status === "late" || status === "failing") {
      problems.push({ key: `job:${entry.id}`, text: `\`${entry.id}\` is ${status}` });
    }
  }
  const unreadable = report.jobs.filter((job) => job.status === "unreadable");
  if (
    problems.length === 0 &&
    activeCredentials.length === 0 &&
    unreadable.length === 0 &&
    report.unreadableRepos.length === 0
  ) {
    if (!issue) return "none";
    await writeIssue(`/${issue.number}/comments`, token, "POST", {
      body: "All monitored jobs are on time and all reads succeeded. Closing this issue.",
    });
    await writeIssue(`/${issue.number}`, token, "PATCH", { state: "closed" });
    return "closed";
  }

  for (const { entry } of unreadable) {
    problems.push({ key: `job:${entry.id}`, text: `could not read \`${entry.id}\`` });
  }
  for (const repo of report.unreadableRepos) {
    problems.push({
      key: `repo:${repo}`,
      text: `could not read scheduled workflows in \`${repo}\``,
    });
  }
  const keys = [...problems, ...activeCredentials].map(({ key }) => key).sort();
  const body = renderBody(report, keys, issue === undefined);
  if (!issue) {
    await writeIssue("", token, "POST", { title: TRACKING_TITLE, labels: [TRACKING_LABEL], body });
    return "created";
  }

  const previousKeys = new Set(
    (
      /^<!-- heartbeat-problems: ([A-Za-z0-9_./: -]*) -->$/m.exec(issue.body ?? "")?.[1] ?? ""
    ).split(" "),
  );
  const added = problems.filter((problem) => !previousKeys.has(problem.key));
  // A missing count in the marker represents zero. Report decreases as well as increases.
  const changedCredentials = credentialProblems.filter(({ count, prefix, key }) =>
    count > 0
      ? !previousKeys.has(key)
      : [...previousKeys].some((previous) => previous.startsWith(prefix)),
  );
  await writeIssue(`/${issue.number}`, token, "PATCH", { body });
  if (added.length === 0 && changedCredentials.length === 0) return "refreshed";
  await writeIssue(`/${issue.number}/comments`, token, "POST", {
    body: [
      "@nemarAdmin",
      "",
      ...added.map((problem) => `- ${problem.text}`),
      ...changedCredentials.map(({ state, count }) => credentialCountLine(state, count)),
    ].join("\n"),
  });
  return "commented";
}

interface HeartbeatCheckResult extends CheckReport {
  issue: IssueAction;
  line: string;
  error: boolean;
}

/** Both the cron entry point and its beat require an explicitly production Worker. */
export function canRunHeartbeatCheck(env: Pick<Bindings, "ENVIRONMENT">): boolean {
  return env.ENVIRONMENT === "production";
}

/** Report once per UTC day. Tests supply a registry fixture to exercise unwired sources. */
export async function runHeartbeatCheckCron(
  env: Bindings,
  now = new Date(),
  registry: readonly HeartbeatEntry[] = HEARTBEAT_REGISTRY,
): Promise<HeartbeatCheckResult | typeof BEAT_SKIPPED | null> {
  if (!canRunHeartbeatCheck(env)) return null;
  if (now.getUTCHours() < 12) return BEAT_SKIPPED;

  const { DB: db } = env;
  const time = ledgerTime(now);
  const noon = `${time.slice(0, 10)} 12:00:00`;
  const [, claim] = await db.batch([
    db.prepare(SEED_JOB).bind(JOB_ID, "worker", time, time),
    db.prepare(CLAIM_DAY).bind(time, noon),
  ]);
  if (claim?.meta.changes !== 1) return BEAT_SKIPPED;

  await db.batch(
    registry
      .filter((entry) => entry.id !== JOB_ID)
      .map((entry) => db.prepare(SEED_JOB).bind(entry.id, entry.source, time, time)),
  );

  const githubEntries = registry.filter((entry) => entry.source === "github");
  const wired = githubEntries.filter((entry) => entry.wired);
  const discoverable = githubEntries.filter((entry) => entry.wired || !entry.private);
  const repos = [...new Set([TRACKING_REPO, ...discoverable.map((entry) => entry.repo)])];
  // Discovery names workflows without registry entries. Redact their paths in any repository
  // with a private entry, since those workflows have no flag of their own.
  const privateRepos = new Set(
    githubEntries.filter((entry) => entry.private).map((entry) => entry.repo),
  );
  const token = await getDatasetsToken(env).catch(() => null);
  const publicRead = actionReader(token, true);
  const privateRead = repos.some((repo) => privateRepos.has(repo))
    ? await privateReader(env)
    : null;
  const [pulls, discovery] = await Promise.all([
    Promise.all(
      wired.map((entry) => pullWorkflow(db, entry, entry.private ? privateRead : publicRead, time)),
    ),
    Promise.all(
      repos.map((repo) =>
        (privateRepos.has(repo) ? privateRead : publicRead)?.(
          `/repos/${repo}/actions/runs?event=schedule&per_page=30`,
          repositoryRuns,
        ),
      ),
    ),
  ]);
  const unreadableIds = new Set<string>();
  const writes: D1PreparedStatement[] = [];
  for (const [i, pull] of pulls.entries()) {
    if (pull.kind !== "unavailable") writes.push(pull.write);
    if (pull.kind === "unavailable") unreadableIds.add(wired[i].id);
  }
  if (writes.length) await db.batch(writes);
  const credentials = await probeWorkerCredentials(env, { now });

  const registeredPaths = new Set(
    githubEntries.map((entry) => `${entry.repo}/.github/workflows/${entry.workflow}`),
  );
  const unregistered = new Map<string, Problem>();
  const unreadableRepos: string[] = [];
  for (const [i, repo] of repos.entries()) {
    const page = discovery[i];
    if (!page) {
      unreadableRepos.push(repo);
      continue;
    }
    const isPrivate = privateRepos.has(repo);
    for (const { path } of page.workflow_runs) {
      const workflow = `${repo}/${path}`;
      if (!registeredPaths.has(workflow)) {
        // Both the text and the deduplication marker appear in a public issue.
        const key = `workflow:${isPrivate ? repo : workflow}`;
        unregistered.set(key, {
          key,
          text: isPrivate
            ? `an unregistered scheduled workflow in \`${repo}\``
            : `unregistered scheduled workflow \`${repo}\` \`${path}\``,
        });
      }
    }
  }

  const { results: rows } = await db.prepare("SELECT * FROM job_heartbeats").all<JobHeartbeatRow>();
  const byId = new Map(rows.map((row) => [row.job_id, row]));
  const jobs = registry.map((entry) => {
    const row = byId.get(entry.id) ?? null;
    return {
      entry,
      row,
      status: evaluateJob(entry, row, now, {
        unreadable: unreadableIds.has(entry.id),
        clock: "current",
      }),
    };
  });
  const { results: ticks } = await db
    .prepare(
      `SELECT id, cron, started_at, d1_statements FROM scheduled_tick_runs
     WHERE ${TICK_INDEX_PREFIX} AND started_at BETWEEN ?1 AND ?2 AND d1_statements > ?3
     ORDER BY started_at, id`,
    )
    .bind(ledgerTime(new Date(now.getTime() - DAY_MS)), time, D1_TICK_STATEMENT_THRESHOLD)
    .all<TickOverThreshold>();
  await db
    .prepare(`DELETE FROM scheduled_tick_runs WHERE ${TICK_INDEX_PREFIX} AND started_at < ?`)
    .bind(ledgerTime(new Date(now.getTime() - 14 * DAY_MS)))
    .run();

  if (!token) throw new Error("Heartbeat tracking issue credential unavailable");
  const report = {
    jobs,
    ticks,
    unregistered: [...unregistered.values()],
    unreadableRepos,
    credentials,
  };
  const issue = await reconcileIssue(report, token);
  const late = jobs.filter((job) => job.status === "late").length;
  const failing = jobs.filter((job) => job.status === "failing").length;
  const unreadable =
    jobs.filter((job) => job.status === "unreadable").length + unreadableRepos.length;
  const credentialProblems = CREDENTIAL_PROBLEM_STATES.reduce(
    (total, state) => total + credentials[state],
    0,
  );
  return {
    ...report,
    issue,
    line: `[heartbeat-check] late=${late} failing=${failing} unreadable=${unreadable} over_threshold=${ticks.length} credential_problems=${credentialProblems} issue=${issue}`,
    error: late + failing + unreadable + ticks.length + unregistered.size + credentialProblems > 0,
  };
}
