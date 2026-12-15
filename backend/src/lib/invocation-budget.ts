/**
 * The allowances of ONE Worker invocation, declared once (#2591). A comment elsewhere that budgets against
 * an allowance names one of the two constants below and agrees with it; `invocation-budget.test.ts` scans
 * `backend/src` for a sentence that pairs the two numbers the wrong way round.
 *
 * What Cloudflare's pages say, read 2026-12-03:
 *  - Workers limits (https://developers.cloudflare.com/workers/platform/limits/): "Subrequests per
 *    invocation" is 50 on Workers Free and "10,000 (up to 10M)" on Workers Paid, and "You can change the
 *    subrequest limit per Worker using the `limits` configuration in your Wrangler configuration file". A
 *    subrequest is "any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or
 *    D1", so A D1 QUERY IS ALSO A SUBREQUEST and counts against both allowances.
 *  - D1 limits (https://developers.cloudflare.com/d1/platform/limits/): "Queries per Worker invocation" is
 *    "1000 (Workers Paid) / 50 (Free)", and "a `db.batch()` call counts as a single query against it, not one
 *    query per statement". That page does not itself say whether a batch is one subrequest or several: not
 *    stated by Cloudflare.
 *  - Where the old figure came from: the Workers page also has a row "Subrequests to internal services",
 *    1,000 on Free and "Matches configured limit (default 10,000)" on Paid. A comment that took 1,000 for
 *    this Worker's subrequest allowance read the Free column or the D1 query row; on Paid both subrequest
 *    rows are 10,000, and 1,000 is the D1 query allowance only.
 *
 * Both constants hold for Workers Paid, the plan this Worker runs on. `backend/wrangler-sccn.toml` sets no
 * `[limits]`, so the subrequest default applies.
 *
 * A scheduled event is one invocation, and every job it hands to `ctx.waitUntil` runs inside it: the
 * 30-minute tick and the daily tick EACH share one invocation's allowances among all their jobs, so a job's
 * own bound is only its share.
 *
 * THE 30-MINUTE TICK IN D1 STATEMENTS. `services/compute-derivatives.ts` (the comment on the storing tick's
 * bounds) counts this same tick in SUBREQUESTS, estimating a job's cost from its row cap where the job
 * states none, about 2,950 in all against 10,000. The table below counts the other allowance, D1, and only
 * what each job's own comment or code states about its D1 statements: "unstated" means the job gives no D1
 * figure of its own (the subrequest estimate there still covers it), not that it costs nothing. The jobs of
 * the `AUTO_IMPORT_CRON` branch of `scheduled()` in `index.ts`, in the order it starts them:
 *
 *   job                                    stated D1 bound, and where it comes from
 *   auto-import (`autoImportTick`)          unstated
 *   pending publication sweep              unstated (50 rows, at most 10 screens and 100 gate reads)
 *   identifier-screen watchdog              unstated ("a few D1 statements" a row, two passes of 10 rows)
 *   pull-request review watchdog            unstated
 *   publication-review watchdog             unstated
 *   auto-deny resume                        unstated
 *   identifier sweep tick                   20 (stated: "about twenty D1 statements")
 *   identifier sweep weekly report          unstated
 *   re-pull advance                         181: 62 for five rows at `pr_open` and 77 for five merges, both
 *                                           pinned by tests (`upstream-repull-advance.test.ts`,
 *                                           `upstream-repull-worker-merge.test.ts`); 8 for each stalled row's
 *                                           resume, at most `ADVANCE_ROWS_PER_TICK` = 5 (40), and 2 for the
 *                                           tick, both stated
 *   compute advance                         800 (stated estimate in subrequests, D1 included: "about 6"
 *                                           statements a row, "about 25" for a FINISHED one, 10 rows of each
 *                                           of 4 lists)
 *   compute cancellations                   unstated
 *   upload expiry                           unstated ("a few dozen database statements")
 *   runner leases                           unstated
 *   derivative storing tick                 100 (code: `derivativeTickWorstCaseD1()`)
 *   ACCESS reports                          unstated
 *   hold reaper                             unstated
 *   tenant sweep (live)                     unstated
 *   back-channel logout retry               unstated
 *
 * Sum of the stated bounds (computed, not measured): 20 + 181 + 800 + 100 = 1,101, against
 * D1_QUERIES_PER_INVOCATION (1,000), with 14 of the 18 jobs unstated. The 800 is a subrequest figure and so
 * an upper bound on that job's D1 share, not its D1 count, and statements sent in one batch count as one
 * query. So the sum says only that the stated bounds do not, on their own, show the tick inside the D1
 * allowance (#2776). The observer's settle pass runs in the observer POST and on the daily tick through the
 * tenant sweep's "week" mode. It counts D1 binding calls, includes earlier invocation work in its
 * admission check, and gets a 300-query share on the daily tick. The daily pipeline dispatch estimates
 * D1 queries and subrequests separately in `services/compute-pipeline-dispatch.ts`.
 *
 * THE RELEASE SWEEP'S OWN INVOCATION. The held-mirror release sweep (`sweepHeldImports` in
 * `services/import-release.ts`, ADR 0156) is not on the 30-minute tick: it runs on its own production-only
 * cron, `HELD_IMPORT_SWEEP_CRON` ("15,45 * * * *"), and its branch of `scheduled()` returns before any other
 * job starts, so it shares neither allowance with the jobs above. Its jobs, in the order it runs them:
 *
 *   job                                    stated D1 bound, and where it comes from
 *   BIDS release (`releaseBidsBlockedMirrors`) unstated (at most `BIDS_RELEASE_LIMIT` = 20 rows)
 *   held releases                          unstated (at most `RELEASE_SWEEP_LIMIT` = 20 rows: a stamp and a
 *                                          release each, with an automatic acknowledgment for a screen that
 *                                          awaits one)
 *   lapsed re-dispatches                   unstated (at most `REDISPATCH_SWEEP_LIMIT` = 10 rows)
 *
 * Estimated from those row caps (not measured): about 8 statements a BIDS release, 15 a release and 10 a
 * re-dispatch, plus its three selects, so about 600 D1 queries, inside D1_QUERIES_PER_INVOCATION. Its
 * subrequests are counted beside the tick's in `services/compute-derivatives.ts`.
 *
 * The table counts each statement once. The D1 guard (`lib/d1-guard.ts`) retries a read refused by a
 * transient condition, and every retry is one more D1 query against D1_QUERIES_PER_INVOCATION: a
 * handler's 10 s retry budget can spend dozens of them, so a tick that runs into a backup export uses
 * more of the allowance than its stated bounds (#2776).
 */

/** Subrequests one invocation may make on Workers Paid (the default; this Worker sets no `[limits]`). */
export const SUBREQUESTS_PER_INVOCATION = 10_000;

/** D1 queries one invocation may make on Workers Paid; a `batch` counts as one query. */
export const D1_QUERIES_PER_INVOCATION = 1_000;
