# ADR 0151: Production logs are sampled at 0.2, and every server failure is recorded unsampled in Analytics Engine

**Status:** accepted
**Date:** 2026-12-02
**Accepted:** 2026-12-03
**Owner:** Seyed Yahya Shirazi

Epic #2633, issue #2634.
Records two decisions the owner made on 2026-12-02, built by #2639, #2640 and #2668, which no ADR recorded: code comments, pull requests and a plan that is not on `dev` stated them.

## Context

The November cycle billed 155.6M Workers Logs events ($81.60) for `nemar-api`, because every request wrote the platform invocation log plus two lines from Hono's logger, and `data.nemar.org` serves 1M to 9M requests a day (53.5M on 2026-11-24).
From 2026-12-01 logs bill by volume: 50 GB a cycle included, then $0.25 per GB, plus storage.
Head sampling keeps or drops a whole invocation, so sampling the logs also drops most failures from them, and a failure still has to be findable.

## Decision

**1. Production samples Workers Logs at 0.2; staging keeps 1; the Worker prints no line per request.**

- The owner set 0.2 in the dashboard on 2026-12-02.
  `wrangler deploy` writes the file's value over the dashboard's, so the rate is pinned in `backend/wrangler-sccn.toml` (`[observability]` 0.2, `[env.dev.observability]` 1, #2639).
- `backend/test/observability-sampling.test.ts` pins both rates, keeps `enabled`, `logs.enabled` and `logs.invocation_logs` on in both environments, and refuses a rate of its own under `logs` or `traces`.
  Either rate changes only in a reviewed change that edits that test, and only the owner decides it.
- The per-request Hono logger (`accessLogger()`, the `<--` and `-->` lines) and the three per-request `[data] reject:` lines in `loadPublishedDataset` are removed (#2640): the invocation log already records each kept request's method, URL, status, wall and CPU time.
  `backend/test/access-log.test.ts` pins that no per-request logger is mounted.
  `redactSecretPaths` stays for every line or record that still prints a path (ADR 0118, decision 12).

**2. Every server failure writes one point to the `nemar_api_errors` Analytics Engine dataset, unsampled by the logs (#2668).**

This ADR records the decision; the module comment of `backend/src/middleware/server-errors.ts` is the contract, in full.

- **Binding and datasets.** `ANALYTICS_ERRORS`, bound to `nemar_api_errors` in production and `nemar_api_errors_dev` on staging, so staging failures never count as production's.
  The binding is optional: without it nothing is written.
- **What writes a point.** Every response with a status at or above 500 on every host (`api`, `data`, `zarr`, `mcp`), recorded by `recordServerErrors`, the first middleware on the entry point's `app`; a throw that escapes every error handler (status 500, then rethrown); and a throw from the `queue`, `email` or `scheduled` handler (`recordHandlerFailures`; status 500, then rethrown).
- **Layout.**
  The dataset id, when there is one, is the first path segment on the data host, or the segment after `/data/` or `/datasets/` on the api host (with or without `/nemar`), when `isValidDatasetId` accepts it; the zarr and mcp hosts and the handlers carry none.
  `index1` is that dataset id, else `<host kind>:<status>` (`api:503`, `queue:500`), because Analytics Engine samples per index value under load and a low-cardinality index would be sampled hardest.
  `blob1` host kind (or `queue`, `email`, `scheduled`); `blob2` method, cut to 16, empty for a handler; `blob3` `redactSecretPaths(c.req.path)` cut to 512, never the query string (for a handler: the queue name, `email` or the cron expression), where `c.req.path` is the path Hono routes on, so an escaped letter in a route name (`/webhooks/%74apis/...`) is redacted as the route it reached; `blob4` the `cf-ray` header cut to 64, or empty; `blob5` the colo, or empty; `blob6` the dataset id, or empty; `blob7` the reason.
  `double1` the status; `double2` how many failures of the same cap kind were suppressed before this point.
- **Reasons**, a bounded vocabulary carried in the internal header `x-nemar-error-reason`, which is always removed before a response leaves:
  `annex-head-403`, `annex-head-status`, `annex-get-status`, `annex-fetch-error`, `annex-mismatch`, `annex-chunks`, `annex-missing`, `maintenance`, `exception:<name>` (the error's `name` when it matches `^[A-Za-z][A-Za-z0-9]{0,39}$`, else `exception:Error`), and `unclassified` for a 5xx nothing labeled or a header value outside the list.
- **Caps**, per isolate, per clock minute and per kind, so a flood of one kind cannot starve the others: 120 points for request responses, 5 for `maintenance` refusals, 20 each for `queue`, `email` and `scheduled`.
  Past a cap a failure is counted, not written, and the next point of that kind carries the count in `double2`.
  One isolate held at every cap writes 185 points a minute, about 8.0M in a 30-day month (5.2M at the response cap alone), against the 10M points a month the account includes across every dataset.
- **Counting.** The number of failures is `SUM(_sample_interval * (1 + double2))`: exact while Analytics Engine keeps every point, approximate when it samples.
  A reader never uses `COUNT(*)`.
- **Privacy.** The dataset holds private dataset ids (`index1`, `blob6`) and paths that can name private files (`blob3`).
  A public page, nemar-observability's included, may show only aggregate counts from it, never a dataset id or a path; ids and paths are for admin-only views.
- **Not recorded.** No IP address, no query string, no other header, no body.
  Nor: a job handed to `waitUntil` with its own `.catch` (most scheduled jobs), a queue message retried, given up on, or logged and acknowledged without a throw (`handleOutboxBatch`) (closed by the 2026-12-03 amendment, #2672), an invocation killed for CPU or memory (errors 1101 and 1102, which only Workers Metrics counts), a stream that fails after its status was sent, a suppressed count still held when its isolate is evicted, and a failure inside the module itself, which is swallowed so recording never changes a response or masks an error.
- The layout, the reasons and the counting formula are a contract with whoever reads the dataset and change only together with them.

## Consequences

- Log volume is expected to fall to about a fifth at comparable traffic (computed from the rate, not yet measured in Billing; #2634 asks for at least two thirds less).
  A kept invocation still has all its lines and a dropped one has none, so a failure whose invocation was dropped is found in `nemar_api_errors`, with its ray id, and not in the logs.
- A deliberate test on staging is always logged.
- A dashboard edit to the rate lasts only until the next deploy; changing the rate is a code change.
- nemar-observability does not read `nemar_api_errors` yet; when it does, its public tiles carry counts only.
- The account includes 10M Analytics Engine points a month across every dataset, and a failure storm across many isolates can approach that: the caps bound each isolate, not the fleet.

## Alternatives considered

- **Keep sampling at 1 and only drop the logger lines:** removes two of three events per request, but under volume billing the invocation log (about 4.3 KB each) is most of the bytes.
- **Sample, and rely on the logs for failures:** four failures in five would leave no trace.
- **Record failures in `nemar_access_metrics`:** its blob layout is a contract with its own reader; a dataset of its own leaves that layout untouched.

## Receipts

- #2633 (billing evidence, read 2026-12-02), #2634 (the three log events per request).
- #2639 (`head_sampling_rate = 0.2` and its test; merged 2026-12-02 UTC), #2640 (logger removed; merged 2026-12-03 UTC), #2668 (`server-errors.ts`, the binding, `backend/test/server-errors.test.ts`; merged 2026-12-03 UTC).
- ADR 0118, decision 12, and its amendments of 2026-12-02: what the Worker prints of a secret path.

## Amendment 2026-12-03 (#1508, #2672, epic #2757): six reasons, three D1 reasons with their own cap and three per-message queue reasons

The ADR "A transient backend condition answers 503 with Retry-After" turns a request that D1 refused for a transient condition into a 503 with `Retry-After`, and the error record names the cause (#1508).
Per-message queue failures, which only the sampled logs saw, are recorded too (#2672).

- **Reasons.** Three join the vocabulary: `d1-export` (D1 refused a statement while a long-running export held it), `d1-reset` (the database object was reset or its connection lost) and `d1-overloaded` (D1 refused a statement as overloaded).
  Each is written only for a request's response; a queue, email or scheduled handler that fails on a transient D1 condition keeps its `exception:<name>` reason.
- **Cap.** The three count under a cap kind of their own, `d1`, of 20 points per isolate per clock minute, so an export, which refuses every statement while it runs, cannot starve the 120-point response cap (as `maintenance` has its own).
- **The new worst case.** One isolate held at every cap writes 185 + 20 = 205 points a minute, about 8.9M in a 30-day month (computed), against the 10M points a month the account includes across every dataset; the fleet bound is still per isolate times the isolates failing at once.
- **Per-message queue failures (#2672).**
  A queue message that the announcement outbox (`handleOutboxBatch`) or the delivery-event consumer (`handleEmailEventBatch`) retries, gives up on, or acknowledges after an error now writes one point, closing the residual that left a failed broadcast send only in the sampled logs and its outcome row.
  Three more reasons join the vocabulary:
  `queue-retry` (handed back with `message.retry(...)` because of a failure: an unreadable row, an unavailable check, a failed outcome or give-up record, a failed event store),
  `queue-give-up` (given up on and recorded `failed`)
  and `queue-acked-after-error` (acknowledged after an error that is not a give-up: a send that threw and was recorded `failed` or `unknown`, a missing broadcast row, an outcome record that could not be written).
  Each point has kind `queue`, the batch's `batch.queue` as its path (the name differs by environment, so it comes from the batch, not a constant), status 500, and counts under the existing `queue` cap of 20 points per isolate per minute, so the worst case above is unchanged.
  That cap is shared with handler throws, so a per-message storm (the events consumer takes batches of 25) can push a handler throw past the cap: its reason is then lost, though not its count, which `double2` carries.
  No new cap is added.
  It is written after the message's ack or retry is decided and never changes it.
  Not recorded, because nothing failed: a limit refusal that is retried (pacing; its final give-up is `queue-give-up`), a skip for a stated reason (unsubscribed and the like), a message that already has an outcome, a delivered send, and a malformed or ignored event acknowledged by design.
- The layout and the counting formula are unchanged; readers of the dataset learn the six reasons from this amendment and from the module comment of `backend/src/middleware/server-errors.ts`.

## Amendment 2026-12-07 (#1507, #1506, epic #2977): four reasons for the data plane's manifest and full file list, one with its own cap

The data plane used to answer "Version not published" (404) when S3 could not read a version manifest; it now answers 503 with `Retry-After`, as the amendment of the same date to the ADR "A transient backend condition answers 503 with Retry-After" sets out (#1507).
The new full file list route, `GET /<id>/<version>/files.json.gz` (#1506, ADR 0172, "A version's full file list is built on first request and stored beside its manifest"), adds three reasons of its own.

- **Reason.** `s3-manifest-unavailable` joins the vocabulary: the data plane could not read a version manifest from S3 (a 5xx, a network error, or a signed retry after a 403 that could not be made) and answered 503 for `manifest.json`, a file, a directory listing or a HEAD (`manifestUnavailable` in `backend/src/routes/data.ts`); the API host's `GET /datasets/<id>/manifest/<version>` answers the same 503 with the same reason.
  On `files.json.gz` it also records two more transient conditions answered with the same 503: a HEAD of the stored list that failed (a network error, or a status outside 2xx other than 403 and 404), and a build of the list that had not finished 30 seconds after it started; a manifest that broke off while the list was being built is recorded the same way. **Superseded by the amendment of 2026-12-07 below: a stored-list HEAD 403 now answers 503.**
  A 403 that survives the signed retry is not this reason: it still answers 404, because the Worker's credentials lack `s3:ListBucket` and S3 answers a missing key with 403. **Superseded by the amendment of 2026-12-07 below: a surviving 403 now answers 503.**
- **Full file list reasons.** Three join the vocabulary, each written only for a `files.json.gz` response and each counted under the 120-point response cap, not a cap of its own:
  `full-list-store-failed` (503 with `Retry-After: 30`: the list was built but S3 could not store it for now, a 5xx or a network error on the PUT),
  `full-list-store-refused` (500: S3 refused to store it with another status, or its key is not one S3 can be asked for)
  and `full-list-refused` (500: the list cannot be built from the manifest, because its keys do not strictly ascend, an entry is unusable, the document is not valid JSON, or it has no usable file list).
- **Cap.** `s3-manifest-unavailable` counts under a cap kind of its own, `manifest`, of 10 points per isolate per clock minute, so an S3 outage, which makes every manifest read fail, cannot starve the 120-point response cap (as `maintenance` and `d1` have their own).
  Ten points a minute (one every six seconds) is enough to see an outage and its extent; the rest are counted in `double2`.
- **The new worst case.** One isolate held at every cap writes 205 + 10 = 215 points a minute, about 9.3M in a 30-day month (computed), against the 10M points a month the account includes across every dataset; the fleet bound is still per isolate times the isolates failing at once.

## Amendment 2026-12-07 (#2993): a signed S3 refusal is recorded as a failure

Read-only IAM checks confirmed `s3:ListBucket` on the production and dev Worker buckets.
A signed 404 is absence.
A 403 that survives the signed manifest retry or refuses the stored file list HEAD answers 503 and records `s3-manifest-unavailable` under the existing manifest cap.
The summary, records, page bundle and archive read refusals answer 503 under the ordinary response cap.

## Amendment 2026-12-10 (#2975, ADR 0173): a failed purge of the data plane's gate is recorded

The ADR "The data plane's public gate answer is cached, and purged when a dataset stops being public" (0173) keeps a public gate answer for 7 days, so a purge that fails after a dataset went private has to be findable.

- **Reason.** `gate-purge-failed` joins the vocabulary: every attempt of `purgePublicGate` (`backend/src/services/public-gate.ts`) failed, or the purge is not configured where a Cache API exists.
- **Not from a response.** It is the first reason written by the operation itself rather than by `recordServerErrors`: one point with kind `api`, an empty method, ray and colo, blob3 `gate-purge:<cause>` (`private`, `delete`, `e2e-reset` or `operator`, with `:second` appended for the purge repeated `GATE_REPURGE_DELAY_MS`, 10 s, later), the dataset id in the index and blob6, and status 500, whatever status the operation's own response carries (207 for unpublish, withdraw and delete).
- **The operator's retry.** `POST /admin/datasets/:id/purge-gate` (`nemar admin dataset doctor purge-gate`) answers a failed purge with a 502 carrying this reason, recorded by `recordServerErrors` like any other 5xx; the route asks `purgePublicGate` not to write its own point, so the failure is recorded once.
- **Cap.** `gate-purge-failed` counts under a cap kind of its own, `gate`, of 5 points per isolate per clock minute, so a flood of 5xx responses cannot crowd out the record of a lost purge (review of #3035).
- **The new worst case.** One isolate held at every cap writes 215 + 5 = 220 points a minute, about 9.5M in a 30-day month (computed).
