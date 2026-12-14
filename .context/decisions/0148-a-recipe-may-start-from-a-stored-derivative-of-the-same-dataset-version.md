# ADR 0148: A recipe may start from a stored derivative of the same dataset version; the dispatcher orders it, stages the declared file, and records the parent

**Status:** proposed
**Date:** 2026-12-01
**Owner:** Seyed Yahya Shirazi

nemarOrg/nemar-cli#2584 and nemarOrg/nemar-process#137.
Refines [ADR 0123](0123-derivatives-live-in-a-keyed-store-named-by-what-they-read.md) (the dispatcher becomes a second reader of the derivatives bucket, through the Worker's binding), [ADR 0141](0141-the-dispatcher-stages-the-serving-index-and-the-launch-specification-is-version-2.md) (launch specification version 3), [ADR 0134](0134-pipelines-report-checkpoints-live-and-quality-metrics-are-reviewed-plugins.md) (a grid row may wait on a parent) and [ADR 0147](0147-nemar-ica-fits-up-to-k-recordings-at-once-inside-one-runner-job.md) (a nemar-ica job no longer runs the floor's searches).
Supersedes nothing; every key, every launch specification of version 2 and every job without the new member keeps its bytes.

## Context

`nemar-ica` 1.0.0-b2 runs a floor inside its job with three values that differ from the stored `nemar-floor` 1.0.0-b2 (a FIR high-pass instead of `clean_drifts`, RANSAC `corr_threshold` 0.85 instead of 0.8, `max_broken_time` 0.5 instead of 0.4), so the bad channels and windows an ICA product rests on can differ from the floor NEMAR stores for the same recordings.
The decision is to adopt the stored floor as it is: `nemar-floor` 1.0.0-b3 writes one dataset-level file at the root of its product, `desc-nemarfloor_decisions.json` (format `nemar.floor-decisions-dataset.v1`: every recording's decision files, record and table row, each with its SHA-256), and `nemar-ica` 1.0.0-b3 takes it with `--floor-decisions <file>`, replays the decisions, and refuses a recording whose decisions do not verify (`floor_refused`).
The platform has no rule for running one recipe after another, a job's network is fenced, and ADR 0123 never signs an address into the derivatives bucket.
A floor product also takes many passes to become `stored` (the store copies at most 100 objects a call), and an `expired` or `failed` row still holds its key.

## Decision

1. **A recipe declares the derivative it starts from, and the dispatcher orders it.**
   A registry entry may carry `requires`: the parent recipe at the parent's registry version, and the file of its product the child reads (`nemar-ica` requires `nemar-floor` and `desc-nemarfloor_decisions.json`).
   A test fails a parent version bump that does not bump every child that requires it, so one child version pins one parent version.
   At dispatch the parent is the newest `stored`, unexpired derivative of that recipe and version for the same dataset, dataset version, input and profile, whose input digest is the one the child will read.
   Dispatching a child never dispatches its parent; an automatic chain is a later decision.
2. **A child with no usable parent is refused, and nothing is written.**
   The answer is `parent_not_stored` with one reason: `parent_not_run` (no run of the parent for the tuple), `parent_running` (a parent run in flight), `parent_storing` (keyed and still copying, with the copied and total counts), `parent_failed` (the newest parent run failed, or its row is `failed`), `parent_unkeyable` (the parent run succeeded and its keying check refused it), `parent_expired` (the newest parent row expired), `parent_stale` (the serving copy moved since the parent read it, so the parent's input digest is not the current one) or `parent_file_unusable` (a stored product without the declared file, or with one that is empty or over 256 MiB).
   No stamp, hold or job is written for a refusal.
   A fault reading D1, the parent's file or writing the staged copy is a deferral, not a refusal: a `refused` stamp with the word `derivative_input_deferred`, which holds no slot and never counts toward the cooldown or the cap (as `serving_index_deferred` in ADR 0141 decision 3), and which defers without end, because a child run without its parent would lose its lineage.
   A deferral that has stood for more than a day is logged at every pass, and its age (from the oldest deferred stamp newer than the tuple's newest stamp of any other kind) is shown in the dry run and on the grid, so a stuck child is seen, not silent.
   The daily candidates and the dry run skip such a dataset and count it `waiting_on_parent`; the grid shows `waiting_on` for its row, derived on read; a rerun takes the newest stored parent.
3. **The Worker stages one copy of the declared file; nothing signs an address into the derivatives bucket (delivery W).**
   At dispatch, before the job exists, the Worker reads the file from the derivatives bucket through its own binding, refuses it over `COMPUTE_DERIVATIVE_INPUT_MAX_BYTES` (256 MiB), and writes the bytes to the records bucket under `derivative-input/<sha256>`, content-addressed and create-only, with R2's `sha256` put option so the store itself refuses bytes that are not the named digest.
   An object already there is kept when its `head()` size and stored SHA-256 checksum agree with its name; one whose size or checksum disagrees is corrupt and is replaced, which is safe because no job can use it (the launcher checks the SHA-256).
   The job's specification records each staged file as `derivative_inputs: [{recipe, key, path, sha256, size}]` (at most four, recipe jobs only, never the job's own recipe, all entries of one parent recipe and key, no two with one path).
   `POST /compute/jobs/<id>/derivative-input`, with the job token (and a runner job's lease) and the body `{sha256}`, answers a ten-minute presigned GET of exactly the copy that entry of the job's RECORDED specification names; any other request gets the door's one refusal.
   The launcher fetches each copy before the network fence, checks size and SHA-256 (`dataset_fetch_failed` with the platform's detail `derivative_input_mismatch` otherwise), and binds `/data/derived` read-only, the file at `/data/derived/<recipe>/<path>`, the path the Worker hands the recipe (`--floor-decisions` for nemar-ica).
   For a parent stored under [ADR 0175](0175-a-pipeline-product-is-uploaded-once-into-a-public-store-beside-its-datasets-zarr-copy.md), the Worker reads the declared file from that store (`{dataset}/nemar-derivatives/` in the public S3 bucket, or `derivative-records/` in the records bucket) and stages it under `derivative-input/` as above; the only addresses signed into those two prefixes are a job's own product PUTs, and no read address into them is signed.
4. **The launch specification is `nemar.launch-spec.v3`.**
   Version 3 is version 2 and one optional member, `derivative_inputs`, with the same five members per entry, and the route's request and answer in `$defs`; every version 2 document is a version 3 document with the same bytes.
   A launcher that reads version 2 refuses the member, so the Worker writes it only where a version 3 launcher is guaranteed: a job carrying `derivative_inputs` is offered only to a runner whose claim states a `runner_version` at or above the release whose launcher reads version 3 (the claim's `runner_version` and the answer's `min_runner_version`, `shared/contract/compute-runner.ts`), and an older runner's claim is not offered it; Tapis is parked, and the Worker writes no `derivative_inputs` for a Tapis job until a launcher bundle that reads version 3 is pinned for Tapis.
   The schema stays one file shared byte for byte, copied to nemar-process as `launcher/schema/launch-spec.v3.json`.
5. **The parent is recorded where the key is decided.**
   The pipeline stamp and the derivative row gain a nullable `parent_key` (64 lowercase hexadecimal digits), read from the job's recorded specification, never from the run's record; `derivative.json` gains `DerivedFrom`, the parent's recipe, key, path and file digest.
   Every entry of one job names one parent recipe and one parent key (the job's specification refuses anything else; the launch specification stays general), and `parent_key` is that key.
6. **A child is keyed only when its parent is attested.**
   Beyond ADR 0123's checks, a run whose recipe requires a parent takes its key only when its recorded specification named the parent, its record states the digest of the file it read and that digest is the staged one, and no row of its recordings table ended `floor_refused`; otherwise it is not keyed (`parent_unattested`).
   The child's key lines do not change: while one child version pins one parent version, the dataset, version, input, profile and input digest already fix which parent it read.
7. **Staleness.**
   A parent rerun on the same input adds nothing (it takes the same key); a reconverted serving copy gives the next parent a new key and refuses the child `parent_stale` until it is stored; a parent version bump forces a child version bump (decision 1); an expired parent leaves the child's `parent_key` naming an `expired` row, whose decisions are also inside the child's own product, and a later run of the parent on the same input may store that key again (decision 10), after which the child's `parent_key` names a row made by another job of the same key; a child kept as `catalog` or `published` keeps its parents with it (decision 11); a newer stored parent marks the child derivative `parent_superseded` on read, never by a write.
8. **Rollback.**
   Removing `requires` from the registry entry and reverting the image pin returns the dispatcher to staging nothing and writing no member; `nemar-ica` 1.0.0-b3 handed no floor runs the floor in the job with the floor's own values, which its tests prove equal to the replay, and is keyed with no `parent_key`.
   The columns are additive and stay.
9. **A large product is stored in hours (card C2).**
   Beside the daily pass, the derivative store runs a storing pass on the 30-minute tick, production only and self-fenced like the daily one.
   It keys at most 2 stamps, works on at most 3 copying rows and copies at most 50 objects, so it makes at most 280 subrequests by its own count, under a ceiling of 300 (`derivativeTickWorstCase`, held by a test and checked against a measured pass).
   It runs no expiry, no cleanup of other ended rows and no checkpoint-map fill, which stay the daily pass's; a row it ends `failed` has one batch of its own objects deleted.
   A 1,500-file product is stored in 30 ticks, about 15 hours, where the daily pass alone took about 15 days.
   The allowances are Workers Paid's defaults (Cloudflare's limits page; this Worker sets no `[limits]`), shared by every job of the tick: 10,000 subrequests an invocation, and 1,000 D1 queries an invocation, a batch counting as one; this pass makes at most 100 D1 queries (`derivativeTickWorstCaseD1`).
   The tick's worst, from each job's stated bound or its row cap times a few calls: auto-import 30, identifier-screen watchdog 160, pull-request review watchdog 100, publication-review watchdog 100, auto-deny resume 110, identifier sweep 30 and its weekly report 15, re-pull advance 90, compute advance 800, cancellations 40, upload expiry 40, runner leases 600, ACCESS reports 35, hold reaper 300, tenant sweep 165, logout retries 25, and this pass 300: about 2,950, inside 10,000.
   It is over the 1,000 that older comments here cite even without this pass; while Tapis is parked the four Tapis jobs list nothing and the rest is about 1,650.
   Amended 2026-12-10: the tick runs only when `COMPUTE_DERIVATIVES_CRON` is exactly "1", the owner's switch, which is off; until then storing is manual through `POST /admin/compute/derivatives/sync` (ADR 0123, amendment 2026-12-10).
   A row stored under [ADR 0175](0175-a-pipeline-product-is-uploaded-once-into-a-public-store-beside-its-datasets-zarr-copy.md) is not copied but read back and hashed file by file, and that work is counted under the same ceilings (`derivativeTickWorstCase`, `derivativeTickWorstCaseD1`).
10. **A key whose `canary` row failed or expired is stored again by a later run (card C2b).**
    A later stamp whose key equals a `failed` or `expired` `canary` row's key starts that row again: it takes the new stamp's job, stamp, image digest, product counts and `parent_key`, and goes back to `copying` from 0 with no date, failure or turns, so it is copied whole and stored afresh under the same key.
    It does so only once the old life's count is 0 (`copied = 0`), and only while the dataset is eligible: the count reaches 0 when the daily pass's cleanup (at most 1,000 keys and 10 rows a pass, oldest first) lists the row's prefix empty a day or more after the row ended, so the wait is a day at the least and longer while the cleanup has a backlog.
    Until then the stamp is not read (the scan passes over a stamp of a tuple and input digest whose canary row is still being cleaned), so waiting stamps cannot fill the tick's window; a stamp of the same tuple and digest with another serving index waits too, which is accepted, and the daily pass warns of any stamp that has waited more than three days.
    The stamp that held the row before is remembered as a `duplicate_key` skip held by the new stamp, and every earlier duplicate held by the old stamp is held by the new one, so their runs read the derivative that holds the key now.
    A `copying` or `stored` row, and any `catalog` or `published` row (an expired `catalog` row included, and any row with a DOI), keeps its key held as before: a second stamp of it is a `duplicate_key` skip.
    A duplicate skipped before this rule stands; a new run is the way to store the key again.
    Amended 2026-12-10: the restore is keying, so a cron restores a key only when `COMPUTE_DERIVATIVES_CRON` is exactly "1"; while it is off a restore happens on a manual sync (`POST /admin/compute/derivatives/sync`). The daily pass's cleanup that brings the count to 0, and its warning of a stamp waiting more than three days, stay automatic (ADR 0123, amendment 2026-12-10).
11. **Promoting a child promotes its parents.**
    A child is kept only with what it was made from, so promoting a derivative raises every ancestor its `parent_key` chain names (at most 8) to at least the child's new class, with no date: a `canary` or `catalog` ancestor becomes `catalog` or `published` as the child does, a superseded `catalog` ancestor loses its date, and an ancestor already at that class or above keeps its class (none is lowered).
    Each raised ancestor is audited, and an ancestor raised to `catalog` supersedes the other `catalog` rows of its own dataset, recipe, input and profile; a supersede never dates a `catalog` row that a kept row (a `published` row, or a `catalog` row not itself superseded) names as its parent.
    The owner rule for `published` is unchanged: only the owner publishes a child, and so its parents.
    A child past its date or of a dataset no longer eligible is refused `not_promotable`; a child whose ancestor is missing, expired or past its date, failed or still copying, of a dataset no longer eligible, or in a loop or a chain past 8 is refused `parent_not_promotable`, with the word (`parent_missing`, `parent_expired`, `parent_not_stored`, `parent_ineligible`, `parent_chain_invalid`) and the ancestor's key in the answer.
    The promotion is all or nothing: every statement of its one batch carries the condition that the child and every ancestor still stand as they were read, so a refused promotion, or one whose rows moved between the reads and the batch, writes nothing.
    Until the dispatcher records parents (card C3) every row's `parent_key` is NULL and this changes nothing.

## Consequences

- The ICA product and the stored floor agree by construction, and one set of floor decisions is computed once per dataset version, with lineage a reader can check.
- A child now waits for its parent to be `stored`; the storing tick (decision 9) makes that hours for a large floor, and a parent key whose canary row failed or expired can be stored again by rerunning the parent (decision 10).
  Amended 2026-12-10: while `COMPUTE_DERIVATIVES_CRON` is not "1" (ADR 0123, amendment 2026-12-10), automatic keying and copying are off in both crons, so a child waits for its parent's manual sync through `POST /admin/compute/derivatives/sync`, until a no-copy replacement of the store has its own ADR; retention stays automatic in the daily pass.
- Promoting a derivative can now change rows other than the one named (its parents); the answer lists them and each is audited.
- The storing tick and the daily pass can meet at 03:00 UTC; the store's guarded statements (one advance of a row's count per copy, a restore held by the stamp it read) keep that safe, at the price of a copy made twice at worst.
- The staged copies, like ADR 0141's, sit outside a job's records prefix and its retention, and none is swept; a future sweep must never remove a copy a live job's recorded specification names.
- Under rollback a child run with no parent and one with a parent take one key, so whichever is stored first stands; their products are equal by the recipe's own gate, and `parent_key` says which one it was.
- The signal is still read again by the child; a shared input cache between runners is a separate decision.
- Release order matters: the contract first (inert), then the recipes and the launcher that read version 3, the runners upgraded, then the dispatcher's staging, then the registry pin.

## Alternatives considered

- **Signed reads of the parent's objects in the derivatives bucket (S):** reverses ADR 0123's rule that no address into that bucket is ever signed.
- **Placement affinity (L):** a child on the runner that ran its parent reads the parent's local copy; it needs runners to keep products and the claim to prefer them, and still needs W when another runner claims.
- **A shared network cache (C):** helps the large cost, re-reading the signal, for every recipe, and is orthogonal to the decisions file.
- **Hand the child the parent's cleaned signal:** no recipe writes samples, and the decisions are about 8 MB for 240 recordings.
- **Keep the floor inside the ICA job:** two floors for one dataset version, which is the finding this decision removes.

## Receipts

- nemarOrg/nemar-cli#2584, nemarOrg/nemar-process#137 (cards P0 to P3), nemarOrg/nemar-process#136.
- `shared/contract/compute.ts` (`DerivativeInputSchema`, `COMPUTE_DERIVATIVE_INPUT_MAX_BYTES`), `shared/contract/compute-launch.ts` and `compute-launch.schema.json` (version 3, `derivative_input_request`, `derivative_input_response`, `/data/derived`), `shared/compute-recipes.ts` (`RECIPE_FLOOR_DECISIONS_FLAG`), `shared/compute-state.ts` (`derivative_input_mismatch`), `test/compute-derivative-input-contract.unit.test.ts`.
- Decisions 9 to 11: migration `0171_compute_parent_key.sql`, `backend/src/services/compute-derivatives.ts` (`runComputeDerivativesTickCron`, `RESTORE_KEY_SQL`), `backend/test/compute-derivatives.test.ts`, `backend/test/compute-parent-key-migration.test.ts`.
