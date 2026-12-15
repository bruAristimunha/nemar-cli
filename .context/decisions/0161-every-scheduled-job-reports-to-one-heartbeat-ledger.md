# ADR 0161: Every scheduled job reports to one heartbeat ledger

**Status:** proposed
**Date:** 2026-12-04
**Owner:** Seyed Yahya Shirazi

Epic #2804 (milestone 0.10.74); issues #2776, #2160, #1967, #632.
Program plan section 1, problem P2 (owner-approved): every scheduled job that stops is reported within a day.

## Context

NEMAR runs 44 jobs on the Worker's two cron triggers (17 on the 30-minute trigger, 27 on the daily one),
scheduled workflows in this repository and in four others,
and crontab lines on our hosts.
Each job logs its own outcome, and a few write a heartbeat of their own (ADR 0054: "a daily cron writes its heartbeat even when it throws"),
but nothing records them all in one place,
so a job that stops running, or that fails every night, is noticed only when someone happens to read its log.
The import pipeline did nothing for seven weeks from 2026-07-20 with nothing able to say so.
Separately, Cloudflare caps the queries one invocation may make (#2776),
and nobody knows how close a tick comes to it, because nothing counts.

## Decision

One D1 ledger records that every scheduled job ran, failed or was cancelled, and when;
a registry in code lists every job and when it is due;
a daily check reports any job that is late or failing within a day.

- **Liveness, not health.**
  A row says a run reached its end, and how it ended.
  A job's own verdicts (a coverage alarm, a sweep's error count) stay in its own section.
  A job that never settles (an evicted `waitUntil`, a hung fetch) writes nothing and becomes late.
- **The tables** (migration `0184_job_heartbeats.sql`, which documents each column):
  `job_heartbeats`, one row per job: last start and finish, last outcome (`ok`, `failed`, `cancelled`, `timed_out`, `disabled`), last success, last failure, consecutive failures, the last failure's error class name or a fixed word (never a message), a run link, and the D1 calls and statements of the last Worker run;
  `scheduled_tick_runs`, one row per Worker tick, with the D1 totals of the invocation, pruned after 14 days;
  `credential_states`, one row per credential label with its probed state and expiry, never the secret.
  Times are in the form `datetime()` writes.
- **`cancelled` and `timed_out` are failures.**
  Every outcome but `ok` increments the consecutive failures and makes the job failing.
  The daily check returns `BEAT_SKIPPED` before noon UTC or when it has already claimed the day.
  A skip writes nothing to `job_heartbeats`.
  The daily claim is the only early write to `last_started_at`.
- **The registry** (`backend/src/services/heartbeat-registry.ts`) is code, not data:
  one frozen entry per job, with its source, its trigger or its repository, workflow and cron, or its host push source;
  its cadence and grace; whether it runs on production only or everywhere; and whether it is wired.
  Grace is 90 minutes for a 30-minute job, 6 hours for a daily one, a day for a weekly one, two days for a monthly one;
  a GitHub workflow or a host line gets the larger of 2 hours and a quarter of its cadence.
- **Three sources.**
  *Worker:* `heartbeatHandlers` wraps the scheduled handler inside the D1 guard;
  each tick writes its row and its trigger's heartbeat (`tick-30m`, `tick-daily`, `tick-mesh`, `tick-import-release`) at its start, without waiting for that write before the jobs run,
  each job's call is `beat("<id>", () => job(env))`, which returns the job's own promise unchanged and upserts the job's row in one statement when it settles,
  and the tick's row is completed once every job has settled.
  A failed ledger write is logged and changes no job's outcome.
  *GitHub, pulled:* the daily check reads each registered workflow's state and its recent scheduled runs.
  Pulling needs no credential in the workflow and no change to another repository, and a workflow that GitHub disabled for inactivity cannot push anything;
  a read that fails is reported as "could not read" and writes nothing.
  *Hosts, pushed:* a host cannot be read from the Worker,
  so a wrapper on the crontab line posts its outcome with a token that can report only its own source's jobs.
  A host entry is `wired: false`, listed and raising nothing, until the owner wraps the line.
- **Late and "within a day."**
  A job is late when `now - (last_ok_at ?? first_seen_at) > everyMinutes + graceMinutes`;
  it is failing when its last outcome is not `ok`, even inside the grace.
  "Reported within a day" means within 24 hours after a job's grace runs out, or after its first failed run.
- **Where it is reported.**
  The daily check (production only, once a UTC day at the first 30-minute tick at or after 12:00 UTC) keeps one tracking issue, "Scheduled jobs late or failing", on `nemarDatasets/.github`, the repository and credential of the weekly report:
  opened with a mention of the administrators, its body rewritten to the current state each day (ADR 0053's shape), a comment when a problem is added, and closed only when every read succeeded and nothing is late, failing or over the threshold (ADR 0052).
  A workflow in nemar-cli watches the check in turn, through a public read of its last run time.
- **The weekly report** (ADR 0054) gains four sections, each unknown, and so attention, when its read fails:
  scheduled jobs by status; D1 statements per tick; credentials by state; support-ticket counts.
  Counts and fixed words only.
- **D1 per tick (#2776).**
  The D1 guard counts, per invocation and per `beat`, the calls handed to D1 (a batch is one) and the statements in them (a batch counts its length), a retried attempt counted again.
  Cloudflare states its limit in queries without saying how a batch counts, so the threshold uses statements, the larger number:
  a tick above 800 statements (80% of 1,000) is reported.
- **The class guard.**
  A unit test refuses a trigger in `backend/wrangler-sccn.toml` (every environment) or a scheduled workflow in `.github/workflows/` with no registry entry, or an entry whose cron no longer matches;
  a second refuses a `ctx.waitUntil` job in `scheduled()` that does not pass through `beat` with a registered id of its trigger.
  Workflows in other repositories cannot be scanned from a test: the daily check's read of each repository's scheduled runs finds one with no entry.
  A new cron stays production-only by default and registers a heartbeat.

## Consequences

- A job that stops, or fails, reaches the administrators within a day, from one place, whatever runs it.
- Every scheduled Worker invocation spends a few more D1 statements: two at the start, one per job and one at the end.
- Adding a scheduled job now means adding a registry entry; the tests make forgetting it fail.
- The weekly report shows, for the first time, how many D1 statements each tick spends.
- Residuals, stated so nobody assumes more:
  a job that catches its own failure and resolves is recorded `ok`, because only a rejection reaches the ledger as `failed`,
  so a call site wraps the raw job call in `beat` and chains its own `.catch` after it, never inside;
  wrapping a job in `beat` marks its promise handled, so a job with no `.catch` of its own no longer raises an unhandled rejection and its failure shows only in the ledger;
  #2776 is measured, not answered (whether a tick fits is known after the first production week, and cutting one is other work);
  a job that settles but keeps D1 work running after it reports has that work counted in the tick, not the job;
  a stolen push token can report a false `ok` for its own source's jobs;
  nemar-observability's own Worker cron is seen only through its `health-monitor` workflow;
  host lines report nothing until the owner wraps them;
  the private `nemar-db-backup` workflow is read only once the owner settles how;
  per-recipient support digests (#1967) and the credential register, re-enabling idle schedules and other repositories' probes (#2160) are not built here;
  the coverage probe's error kinds (#632) are in its JSON, not in the CLI's table.

## Alternatives considered

- **Each job writes its own heartbeat, as some do (ADR 0054).**
  Lost: 44 jobs means 44 hand-written writes, and nothing notices a job that never got one.
- **Read Cloudflare's cron logs.**
  Lost: they show that a trigger fired, not which sub-job finished, and their retention is short.
- **GitHub workflows push their outcome.**
  Lost: it puts a credential in every workflow and an edit in every repository, and a disabled workflow pushes nothing.
- **Count only D1 calls.**
  Lost: Cloudflare does not say how a batch counts against its limit, so counting statements as well avoids under-reporting.
- **Report only in the weekly report.**
  Lost: a week is not "within a day."

## Receipts

- `.context/plans/reliability-floor/plan-g2b.md` (the design and its owner questions).
- ADR 0052, ADR 0053, ADR 0054; the ADR "A transient backend condition answers 503 with Retry-After" (the D1 guard the counts live in).
- Migration `0184_job_heartbeats.sql`; `backend/src/services/heartbeat.ts`; `backend/src/services/heartbeat-registry.ts`.

## Amendment, 2026-12-09

This settles the **Consequences** residual that the private `nemar-db-backup` workflow "is read only once the owner settles how".
The owner confirmed on 2026-12-07 that the daily check reads the `nemar-db-backup` workflow through the nemarOrg GitHub App installation's Actions read permission.
The workflow's registry entry sets `private: true` to hide its run links and workflow paths from the public tracking issue.

Amendment 2026-12-12: The admin heartbeat list and the weekly report judge a GitHub row at its stored pull time while the pull is within the daily check's cadence plus grace.
They use read time after that window expires.
The daily check always uses its current time to decide whether to open or close the tracking issue, including when a pull returns no completed runs.
Worker and host rows use current time in every view.
