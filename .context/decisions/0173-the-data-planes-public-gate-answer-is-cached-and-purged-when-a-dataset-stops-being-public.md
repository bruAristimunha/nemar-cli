# ADR 0173: The data plane's public gate answer is cached, and purged when a dataset stops being public

**Status:** accepted
**Date:** 2026-12-10
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi
**Decided by:** the owner, 2026-12-10 (cache instead of throttling; a 7-day TTL; the operator re-purge command; the purge token's name)

Issue #2975.
Partially supersedes the ADR "The data plane streams a manifest, answers one question per read, and revalidates its edge copy" (0072) in one clause: "a dataset flipped private is refused on its very next request regardless of how fresh the window or the memo is".
The same claim in the ADR "The data plane brokers git-tracked files, and the manifest is the capability list" (0066), "the next request 404s without the cache or GitHub being consulted at all", is superseded with it.
The rest of both ADRs stands: the gate still runs first on every request, before any manifest, git-file or response cache is read.

## Context

Every data-plane request read the dataset's visibility from D1 before anything else, because ADR 0072 required a dataset made private to be refused on its very next request.
Parallel downloaders turned that one statement per file into D1 overload: about 750,000 `d1-overloaded` 503s on nemar-api from 2026-12-03 to 2026-12-09 (Analytics Engine `nemar_api_errors`, estimated by `_sample_interval`), nearly all in two bursts on nm000362 and on006110, and every other reader, `GET /datasets` included, saw the same 503s.
Release 0.10.74 (#3012) already removed the second statement, the version list the file path never used.
A dataset going from public to private is rare (an unpublish, a withdrawal, a deletion), and clients already hold access for minutes after one: a 302 carries a presigned S3 URL valid for minutes, and a brokered git-tracked file is served `max-age=300`.

## Decision

**Only a public gate answer is cached.**
`loadPublicGate` (`backend/src/services/public-gate.ts`) keeps a public answer in the Workers Cache API (`caches.default`, the seam the data plane's other edge caches use) under one synthetic key per dataset, `https://<DATA_HOSTNAME>/__nemar-internal/public-gate/v1/<dataset_id>`, for `PUBLIC_GATE_TTL_SECONDS` (7 days).
The origin is the data host from `DATA_HOSTNAME`, never the request's, so a request to data.nemar.org and one to the api host's `/data` mount share one entry and one URL purges it; `__nemar-internal` fails the data routes' dataset-id check, so no request is ever answered with the entry's body.
A Worker with no `DATA_HOSTNAME` caches nothing and reads D1 on every request, and its purge is a skip (`no-edge-cache`): it never falls back to the production host.
A private, missing or invalid answer is never cached and reads D1 on every request.
The entry holds only the dataset id and the word `public`.
The archive columns the dataset root shows can change without a visibility change, so they are not cached: the root keeps its own uncached read, and an archive write needs no purge.
Every other data.nemar.org route uses the cached gate, except the quality views (`routes/quality.ts`), whose queries gate on the row in the same SQL (`GATED_FROM`) and read no gate entry; the zarr host (`routes/zarr-data.ts`) keeps its own uncached read.

**Every transition away from public purges that dataset's key by URL**, through `purgeCacheUrls` (Cloudflare's purge by URL, global within seconds), after the D1 write.
The writes are pinned by `backend/test/public-gate-write-paths.test.ts`, which scans `backend/src` and fails on a new one until it is classified:

- `applyDatasetVisibility` (`services/visibility.ts`), which unpublish and withdraw run, purges for every private target, including a row already private, before the quality views' tag purge; a re-run of unpublish or withdraw usually stops before reaching it ("nothing to unpublish", `skip-done`), so the retry of a lost purge is `nemar admin dataset doctor purge-gate <id>`;
- `deleteDatasetCascade` (`services/deletion.ts`), used by the admin delete, bulk delete, draft delete, import rollback, import recovery and the cleanup cron, purges after its D1 batch unless the batch's `DELETE ... RETURNING visibility` removed a row that was not public, so a row made public between the cascade's first read and its delete is purged; a row already absent is purged too, because a retried rollback whose first purge failed finds no row (review of #3035);
- the E2E fixture reset (`POST /admin/datasets/:id/reset`, `routes/admin/datasets-lifecycle.ts`) purges after it sets the row private;
- the two deletes in `routes/datasets/upload.ts` are exempt: each rolls back a row the same request inserted as private;
- the delete in `routes/admin/imports.ts` is exempt: it removes a folded OpenNeuro shadow row, whose `ds` id the gate refuses before it reads D1 or the cache.

**A failed purge is never reported as success, and it never reverts the transition.**
`purgePublicGate` tries `GATE_PURGE_ATTEMPTS` (3) times with a doubling backoff; a purge that still fails is logged (`[gate] purge_failed`), written to the unsampled error record (`nemar_api_errors`, reason `gate-purge-failed`, path `gate-purge:<cause>`, the dataset id), and returned as `failed` with the key.
Unpublish and withdraw answer 207 with `gate_purge_error`, and the CLI prints it and exits 1; a deletion is not `deleted` (207, with a warning); a fixture reset is a partial reset.
The transition stands because the existing revert semantics put surfaces back only to keep GitHub, S3 and D1 in agreement: undoing a private flip to fix one cache entry would make the dataset public on every surface.
Where this Worker has a Cache API but `CLOUDFLARE_CACHE_PURGE_TOKEN` or `CLOUDFLARE_ZONE_ID` is unset, the purge is a failure, not a skip.

**The way out of a failed purge is `nemar admin dataset doctor purge-gate <id>`**, which every `gate_purge_error` names.
It calls `POST /admin/datasets/:id/purge-gate` (admin only), which runs the same `purgePublicGate` for any valid id, whatever its row says (purging a public dataset's key only costs its next request a D1 read), writes a `dataset_gate_purged` audit row, and answers 200 with the outcome, or 502 when the purge failed; that 502 carries `gate-purge-failed` and is the one record of it, because the route asks the helper not to record.
The command exits 1 on a failure.

**The purge token is `CLOUDFLARE_CACHE_PURGE_TOKEN`, a Worker secret with Zone > Cache Purge only**, renamed from `CLOUDFLARE_API_TOKEN`.
The old name matched the GitHub deploy token (`secrets.CLOUDFLARE_API_TOKEN` in `deploy-backend.yml`, which keeps its name) and wrangler's own authentication variable, which invited a deploy-scoped token into the runtime Worker.
The owner set it on the production and dev Workers on 2026-12-10.
`CLOUDFLARE_ZONE_ID` is the nemar.org zone (`e684135de46029c91fd6c93715ace4ce`, Free plan), a plain variable in production `[vars]` and `[env.dev.vars]`; data.nemar.org, data-test.nemar.org, zarr.nemar.org and zarr-test.nemar.org are all in it.
Setting it also turns on the purges that were inert until now: `/webhooks/zarr-ready`'s purge of a rebuilt dataset's zarr documents, and the quality views' purge by tag (ADR 0137 decision 7).

**`latest` on the file path is resolved through a 60-second alias** (`LATEST_ALIAS_TTL_SECONDS`, `.../latest-alias/v1/<dataset_id>`), so a new publication is visible there within a minute.
It removes the file path's last D1 statement for a `latest` request; a pinned version reads no D1 at all, so it needs no entry, and the per-path answer cache (ADR 0150) is unchanged.
A warm file request, pinned or `latest`, now reads no D1.

## Consequences

- The normal case after a flip is seconds: the purge takes the entry out of every data center.
  The 7-day TTL bounds exposure only when a purge is lost; a lost purge leaves the dataset's files downloadable for up to 7 days, which is why a failed purge is surfaced as a failure and recorded, never logged and dropped.
  The Cache API may evict a cold entry earlier, which only costs a D1 read.
- **The race, and the second purge.** A request that read `public` from D1 just before a flip can still write its entry after the purge landed, and that entry would serve for the full TTL with nothing recorded.
  Its write is started within the same request, so the window is short, but it is not zero; so every successful purge is repeated `GATE_REPURGE_DELAY_MS` (10 s) later through the request's `waitUntil`, and a failure of that second purge is logged (`[gate] second_purge_failed`) and recorded (`gate-purge-failed`, path `gate-purge:<cause>:second`).
  Cloudflare keeps `waitUntil` work alive for about 30 seconds after the response (`WAIT_UNTIL_CEILING_MS`), and work past that is cancelled before it can log or record anything, so the delay is chosen for the worst case to end inside it: 10 s, then up to 1 s for the local delete (`GATE_CACHE_STALL_MS`), then three attempts of 5 s each (`PURGE_TIMEOUT_MS`) and 0.75 s of backoff, 26.75 s in all; a test computes this from the exported constants.
  That bound holds only for a purge made before the response, while the ceiling's 30 seconds have not started to run.
  The one exception is the import-state callback (`routes/callbacks/import-state.ts`), which runs `runImportRecovery` inside a `waitUntil` it already opened, so a rollback's purge starts after the response and its second purge, or even its first, can be cut off at the ceiling without a log line or a record; a rollback whose purge is lost that way is left to the TTL and to `nemar admin dataset doctor purge-gate <id>`.
  The residual window is a request whose D1 read came before the flip and whose cache write came more than 10 seconds after the first purge, which needs a request stalled between the two for that long.
  Every caller that takes a dataset away from public hands the second purge to something that outlives it: the routes and the import-state callback's recovery pass their `waitUntil`, and the scheduled cleanup (its cascade deletes and its import rollbacks) collects them and awaits them before it returns, inside its own `beat`, because `scheduled()` allows no other `ctx.waitUntil`. Only a caller with no execution context at all skips the second purge, with a log line (`[gate] second_purge_skipped`), rather than holding itself for 10 seconds.
- **What the cached gate cannot serve.** The routes that read the row's own text after the gate (`metadata.json` and the page bundle) ask for a public row, so a stale public answer can serve files until the purge lands, but never a private dataset's name, description or authors (review of #3035).
- A write to `datasets.visibility` made outside the Worker (a hand-run `wrangler d1 execute`, a migration) purges nothing; whoever runs it purges the key by URL.
- The purge needs `CLOUDFLARE_CACHE_PURGE_TOKEN` and `CLOUDFLARE_ZONE_ID` in every environment with a cache; without them every transition away from public reports a failed purge.
- Cloudflare's Free plan allows 800 URLs a second for purge by URL (100 per request) and 5 requests a minute for purge by tag, per account (Cloudflare's purge documentation, read 2026-12-10). The gate and the zarr documents purge by URL; the quality views purge by tag, so more than five unpublishes, withdrawals or concealments in a minute leave some quality views to their TTL, logged as `[quality] cache_purge_failed`.
- Cloudflare's documentation says a purge by URL removes a `cache.put` entry stored under its own URL and cannot reach one stored under a custom cache key; the gate key is its own URL, but that a purge reaches it has not yet been seen on staging.
  That is a release gate: it is checked on staging (warm a dataset's gate, make it private, and see the next request in another data center refused) before dev is promoted to main, and if the purge does not reach the entry, `PUBLIC_GATE_TTL_SECONDS` drops to minutes until the purge is fixed.
  Meanwhile `purgePublicGate` also deletes the key from the cache of the data center running the purge (`caches.default.delete`) before each purge by URL, a belt for that one data center: a delete that fails is logged (`[gate] local_delete_failed`) and is never fatal, and it never makes a purge `purged` on its own, since only the purge by URL reaches the other data centers.
- A Cloudflare API that does not answer holds an unpublish or a withdrawal for up to about 17 seconds (up to 1 s for the local delete, three 5-second attempts and the backoff).
- `/webhooks/zarr-ready` hands its purge to `waitUntil` after the D1 update, so the callback answers within the driver's 30-second limit however many store documents a rebuild purges; it reports how many URLs it handed over (`cache_purge.targets`).
  Each batch of 30 URLs is logged as it is sent and as it ends (`[zarr-ready] cache purge batch i/n sent|done|failed`). A very large rebuild's sequential batches can outlast the 30-second `waitUntil` ceiling, and a purge cut off there leaves no error of its own: it is visible only as batches logged sent and never ended, or never sent, and the documents it missed refresh at their TTL.
- A purge by tag is zone-wide and dev shares the nemar.org zone, so an unpublish, withdrawal or concealment on dev also purges production's quality views for the same id; that only costs production a cache miss.
- `gate-purge-failed` counts under a cap of its own (5 points per isolate per minute), so a flood of 5xx responses cannot crowd out the record of a lost purge.
- A test that flips a row private directly in D1 now sees the dataset served until the key is purged; the route suites purge the key the way Cloudflare does before asserting a refusal.

## Alternatives considered

- **Throttle instead** (a Rate Limiting binding keyed on client IP and dataset answering 429, or a WAF rule): rejected by the owner on 2026-12-10; it caps the readers it protects and leaves D1 on the hot path.
- **Per-dataset visibility in a Durable Object:** keeps the next-request refusal, but adds a new binding and a cross-colo hop to every request to protect a guarantee no client could observe, given the presigned URLs and `max-age=300` it already hands out.
- **A short TTL with no purge (60 s, as #2975 first proposed):** removes far less load from the long-tail datasets and still needs D1 every minute per data center.
- **Cache private answers too:** a dataset made public would stay unreadable until the TTL, and a deleted id's absence would be cached; refusals stay on D1.

## Receipts

- `backend/src/routes/admin/purge-gate.ts`, `nemar admin dataset doctor purge-gate` in `src/commands/admin.ts`, `backend/wrangler-sccn.toml` (`CLOUDFLARE_ZONE_ID`, the `CLOUDFLARE_CACHE_PURGE_TOKEN` secret).
- `backend/src/services/public-gate.ts` (`loadPublicGate`, `resolveVersionCached`, `purgePublicGate`, `PUBLIC_GATE_TTL_SECONDS`, `LATEST_ALIAS_TTL_SECONDS`), `backend/src/routes/data.ts`, `backend/src/services/visibility.ts`, `backend/src/services/deletion.ts`, `backend/src/routes/admin/datasets-lifecycle.ts`, `backend/src/middleware/server-errors.ts` (`gate-purge-failed`, the amendment of 2026-12-10 to the ADR "Production logs are sampled at 0.2, and every server failure is recorded unsampled in Analytics Engine", 0151).
- Tests: `backend/test/purge-gate-route.test.ts`, `backend/test/public-gate-purge-paths.test.ts`, `test/admin-purge-gate-cli.test.ts`, `backend/test/public-gate-write-paths.test.ts`, `backend/test/data-route-d1-counts.test.ts`, `backend/test/unpublish.test.ts` ("the data plane's cached public answer is purged by the unpublish"), `backend/test/review-auto-require-paths.test.ts`, and the gate tests in `data-route-manifest-stream.test.ts`, `data-route-path-answer-cache.test.ts` and `git-file-broker.test.ts`.
- Issue #2975 (the production reading and the owner decisions of 2026-12-09 and 2026-12-10); PR #3012 (0.10.74, one statement per file request).
