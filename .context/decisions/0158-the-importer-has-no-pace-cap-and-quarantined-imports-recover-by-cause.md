# ADR 0158: The importer has no pace cap, and quarantined imports recover by cause

**Status:** proposed
**Date:** 2026-12-03
**Owner:** Seyed Yahya Shirazi
**Supersedes:** nothing; changes the dispatch-lost mechanism ADR 0053 describes

Partially superseded by [ADR 0180](0180-a-quarantined-import-that-discovery-lists-is-retried-whatever-the-scans-exactness.md):
decision 6 now uses evidence about the individual dataset to settle `not_found_dataset`.

Epic #2713, issue #2716.
The owner's decision of 2026-12-03: no pace cap; back off only on upstream or GitHub rate signals.

## Context

The auto-import tick dispatched one dataset per tick behind a 25-minute gate (`AUTO_IMPORT_MIN_INTERVAL_MIN`), and `onboard-openneuro.yml` ran every import in one concurrency group, `onboard-openneuro-${{ github.ref }}`.
GitHub keeps one pending run per group, so with more than one dispatch waiting, each new one cancelled the pending one before it started.
On 2026-12-03, 77 import jobs were quarantined and nothing retried most of them: the retry engine admits a quarantine only with the upstream or mirror-lag marker.
By cause: 15 `not_found_dataset`, 12 `reached_complete`, 23 `unambiguous_orphan` (13 at finalize, which ADR 0156 resolves), about 12 copies refused with S3 403 at HeadObject, 4 upstream inaccessible or mirror lag, 7 with no failure line.

## Decision

1. **No pace, one dataset per run.**
   Each 30-minute tick dispatches every eligible dataset, one id per `repository_dispatch`.
   The workflow's group is `onboard-openneuro-${{ github.event.client_payload.openneuro_ids || inputs.openneuro_ids }}`.
   Every dispatcher sends one id per run: the server, and the CLI (`admin import openneuro`, `rework recover --apply`), which fans a list out into one `gh workflow run` per id once the org copy is live.
   The CLI sends at most the queue's headroom (40 minus queued runs) and lists the rest; more than 40 ids need `--force`, which also sends past the headroom.
   It leases what it sends through `POST /admin/imports/dispatch-lease` (`manual_import_dispatch`), so the server never sends one of those ids meanwhile.
   Under the old org copy, or one it cannot read, the CLI keeps the old comma-joined runs in chunks of 30.
   So two runs of one dataset share a group and wait for each other, and different datasets run at once.
   `AUTO_IMPORT_MIN_INTERVAL_MIN` stays as an emergency brake: unset or `0` means none, and neither production nor staging sets it.
2. **Release order, enforced.**
   Once per tick the Worker reads the org copy of the workflow (an authenticated raw read of nemarDatasets/.github `main`).
   Until that copy carries the per-dataset group, the budget is one dispatch only when no run is queued and no import is in flight, else none.
   The one dispatch goes through a slot the tick and the daily sweep share (`auto_import_single_dispatch_slot`, one conditional INSERT, 25 minutes), so the two firing at 03:00 cannot both send one.
   A failed read counts as not carrying the group.
3. **The lease.**
   A dispatch writes a reservation keyed by source id before it sends: `auto_import_dispatch` for a new import, `import_retry_dispatch` for a retry, `manual_import_dispatch` for the CLI, each with `dispatched_until`, 3 hours on.
   The job's `workflow_run_url` is cleared at the same time.
   Until then the dataset is no candidate of the tick, the fast first retry or the daily engine.
   The lease ends at the run's first import-state callback, since each one carries its run URL.
   It also ends when GitHub refuses the dispatch with a 4xx (`auto_import_dispatch_refused`).
   A dispatch with a 5xx or no answer keeps it, since GitHub may have queued the run.
   No migration.
4. **Back-off, not a cap.**
   A back-off is recorded (`auto_import_backoff`: 15 minutes, doubling to 2 hours) on any of these:
   - a GitHub 429;
   - a GitHub 403 with rate evidence (`retry-after`, `x-ratelimit-remaining: 0`, or "secondary rate limit");
   - an OpenNeuro 429 or 5xx;
   - more than 40 queued runs in `nemarDatasets/.github` (one `GET .../actions/runs?status=queued&per_page=1` per tick).

   While it runs, nothing is dispatched.
   A 403 without rate evidence, or a queue read that fails without a rate signal, is logged as an error and stops the tick, with no back-off.
   The budget is 40 minus (queued runs plus import jobs `preparing`, `copying` or `finalizing`).
   Runs queued past what can start within the stuck sweep's six hours would be marked failed and quarantined.
   A tick stops at its first failed dispatch.
   A tick that had headroom and ran to its end clears an expired back-off (`auto_import_backoff_cleared`); a tick with no headroom clears nothing.
   The daily retry sweep reads the same back-off and budget and stops at its first failed dispatch.
5. **The retry lanes.**
   The first retry of a failure (`recovery_attempts = 0`, not `incomplete`, not a copy OpenNeuro refused) is dispatched by the tick 30 to 60 minutes after the failure, without reading the bucket first.
   Later retries keep the daily engine, which reads it; `MAX_RECOVERY_DISPATCHES_PER_TICK` is 25.
   Before every retry dispatch a lane claims the job with one conditional UPDATE: on the `recovery_attempts` it read, only while the job is still `failed`, `incomplete` or `quarantined`, and only if the dataset is unleased.
   It dispatches only when exactly one row changed.
   The claim also moves a quarantined job to `failed`, so the retried run's own failure is recorded (the callback never writes over a quarantine) and recovery, the parks and the failure issue see it (#2161).
   A retry that fails upstream again, when the error before it carried the upstream marker (`prior_upstream` on its lease row), sends no second mail.
   A job whose attempt started after its failure is in neither lane for six hours: another dispatch went for it.
6. **Quarantines recover by cause, once each.**
   The tick runs `recoverQuarantinedImports` after discovery, at most 25 jobs a tick, and records each decision as `import_quarantine_recovered`:
   - `reached_complete` becomes `incomplete` with `integrity_checked_at` cleared, so the daily engine reads the bucket and recovers or re-sends it; never straight to `complete`;
   - `not_found_dataset` is decided only from an exact discovery scan: listed, it becomes `failed`; not listed, " (not listed by OpenNeuro's in-scope discovery on YYYY-MM-DD)" is appended to `last_error` (ADR 0051), since the in-scope scan cannot tell a deletion from a change of modality;
   - a copy whose every failed object is refused (HeadObject 403, then `curl exit 22` on the versioned URL) gets the upstream marker appended and waits the engine's base back-off of 6 hours;
   - a prepare or copy failure with no failure line, or recovery's generic `unambiguous_orphan` before finalize, becomes `failed`;
   - upstream and mirror-lag quarantines stay in their lane; anything else is listed for a person.

   The read selects only texts a cause acts on, so the jobs it leaves alone never fill its bound.
7. `recoverRow` sets `stage` to `finalize` and appends "recovered" to `last_error` once.

## Consequences

The importer runs at the rate GitHub and OpenNeuro allow; a backlog drains as fast as runs start.
Every quarantine is retried, reclassified as reached, or listed with a cause; a recovered job that fails the same way is not recovered again.
Until the owner merges the org copy of the workflow, the importer sends at most one dataset at a time, and only when nothing is queued or importing: slower than before this ADR, never faster. The live parity test fails until then.
ADR 0053's dispatch-lost alarm now has these causes: GitHub refuses the dispatch (403 or 422), the workflow was renamed or removed, or the job write after an accepted dispatch keeps failing.
Its old first cause, one never-attempted dataset re-picked every tick, is gone: the lease holds such a dataset for 3 hours.
The prepare side of #2161 (a marker written before the remote is recorded) is the CLI's and stays open.

## Alternatives considered

- **A lease column on `import_jobs`:** needs a migration, and a dispatch whose job write fails would have no lease.
- **Per-job concurrency on `matrix.dataset_id`:** locks each job, not the run, so a second run's prepare could overlap the first run's copy.
- **Retrying the S3 403 copies in the general lane:** both reads fail at OpenNeuro on every attempt (diagnosed from run 45103382851, ds009133, and run 36108057214, ds008861); only OpenNeuro can change that, which the upstream lane and its maintainer report cover.

## Receipts

- Production import status, 2026-12-03 (77 quarantined).
- `src/lib/s3-server-copy.ts` (`batchServerSideCopy`, `isAccessDeniedError`), `src/lib/import-openneuro.ts` (`ensureRootMetadataUnannexed`: an anonymous reader cannot fetch a versioned URL).
- nemarDatasets/.github runs 45103382851 and 36108057214.

## Amendment 2026-12-05 (nemar-cli #2641): the copy phase names a refused copy itself, and one rule says what a refusal is

Decisions 5 and 6 stay as written.
They were decided when the CLI reported a refused copy only through its per-object texts, which the quarantine-recovery pass then read.
From nemar-cli #2641 on, the copy phase also prints the upstream marker itself, so a refused copy is quarantined as `upstream_inaccessible` on its first failure instead of reaching recovery's roll-back decision.
This amendment makes that marker line and decision 6's text rule one lane with one definition of a refusal, declared in `shared/upstream-refusal.ts` and imported by the CLI and the Worker.

**Why.**
Without it the two paths disagreed in four places.
The CLI's line did not carry the refusal phrase, so decision 5's fast first retry took a copy that only OpenNeuro can change.
The CLI began to run `curl -sfS`, which names the status of the anonymous read, so decision 6's text (`curl exit 22`) no longer matched what a new CLI writes.
One refused object marked a whole shard, so a fault of our own destination credentials beside it was classified, mailed and parked as OpenNeuro's.
And a marker of an earlier attempt outlived a later attempt's real finalize finding, because nothing clears `last_error` when a retry is dispatched.

1. **What a refusal is.**
   An object is refused when the anonymous read of its versioned URL answers Hypertext Transfer Protocol (HTTP) status 403, or answers 404 after the signed server-side read was refused with 403 at HeadObject.
   Either way the object cannot be had from OpenNeuro, and only OpenNeuro can change that.
   The 404 case is kept deliberately: before this amendment any HTTP error of the anonymous read after a signed 403 counted, and a missing versioned object behind a refused current key is the same outcome for the import.
   A 5xx, a timeout or a connection error on the anonymous read is not a refusal, whatever the signed read answered: it may clear on its own, so the object gets no marker, is not matched by the text rule, and takes the ordinary retry path.
   An object that was never asked (one over the runner's buffer limit, refused before curl runs) is not a refusal either.
2. **The marker line, all or nothing.**
   The copy phase prints `[openneuro-upstream-inaccessible] [copy i/n] k of m files failed (OpenNeuro refuses these objects: ...)` only when every failed object of the shard is a refusal, and at least one object failed.
   The line carries the refusal phrase "OpenNeuro refuses these objects", the same words the quarantine-recovery pass appends, so the fast first retry of decision 5 leaves the job to the daily engine.
   A shard with any other failure prints the plain line `[copy i/n] k of m files failed`, with the count of refused objects as information only and the words "the others failed for another reason" in the same summary, ahead of the per-object lines; that summary never contains the refusal phrase or the marker.
3. **The two texts.**
   Decision 6's text, a HeadObject 403 followed by `fallback failed (curl exit 22)`, is the legacy text: CLIs before nemar-cli #2641 wrote it for any HTTP error of the anonymous read, and rows that carry it stay recoverable as decision 6 says.
   From nemar-cli #2641 on the object text names the status: `fallback failed (curl: (22) The requested URL returned error: 403)`, or the same with 404.
   The text rule (`isUpstreamObjectRefusal`) accepts the legacy text and these two, and no other status.
   The quarantine-recovery pass selects a refused copy by the signed half of the text, which all three share, and the text rule then decides it.
   The rule still requires every failed object in the line to be a refusal and at least one whole one; a last object cut by the reporter's 600-character limit counts when it is a prefix of an accepted text.
   A line that carries the mixed-shard words of item 2, "the others failed for another reason", is never a refusal: the CLI prints only the first five failed objects and the reporter cuts the rest, so the object texts left visible can all be refusals while the shard is not.
4. **The cascade rule applies within one attempt.**
   The import-state callback holds back finalize's "N of M objects missing or wrong size at the destination" line when a specific error is already stored, because within one run that line is a symptom of the copy failure before it.
   It does so only when the stored error belongs to the current attempt: the job's `completed_at` (or `updated_at` when it has none) is not older than its `attempt_started_at`, the comparison decision 5's retry lanes use to see that another dispatch went for a job, kept as one SQL fragment (`attemptStartedAfterFailureSql`).
   A job with no attempt stamp counts as the current attempt.
   When the attempt started after the stored failure, finalize's line is that attempt's own finding and replaces the earlier error, the upstream marker included, so a destination-side fault of a retry is not retried and parked as an OpenNeuro verdict.
   The rule of ADR 0051 for a generic message (a roll-up, a bookkeeping note, an empty message) is unchanged and does not read the attempt.

**Consequences.**
A refused copy from a new CLI is in the upstream lane from its first failure: quarantined, retried by the daily engine within the window, then parked with the maintainer report.
The quarantine-recovery pass still handles rows from older CLIs, and any refused copy whose line arrived without the marker.
The marker line is a little wider than the text rule: an anonymous 403 marks an object even when the signed read failed another way or there was no S3 source, where the text rule requires the signed 403.
Both agree on what is never a refusal, for one object and for a shard: an object that got a 5xx, a timeout or a connection error is not one, and a shard with any failure of another kind gets no marker from the CLI and, through its mixed-shard words, no refusal note from the text rule.
One gap is known and accepted: a generic failure post of the later attempt that lands before its finalize line moves `completed_at` past the attempt stamp, and the earlier error then reads as current; the workflow posts its roll-up after finalize, so this needs a generic failure report to arrive between the retry's dispatch and its finalize line.

**Receipts.**
`test/curl-stream-copy.unit.test.ts` (403, 404 and 503 from a loopback server through the real curl, with the CLI's verdict and the text rule asserted on the same object; the mixed shard), `backend/test/import-capture-workflow.test.ts` (the real copy phase through the workflow's reporter into the retry lanes' SQL), `backend/test/import-recovery-decision.test.ts` and `backend/test/import-retry.test.ts` (both texts), `backend/test/import-error.test.ts` (two attempts through the import-state route).
