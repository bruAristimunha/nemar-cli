# ADR 0164: An OpenNeuro mirror stays listed and shows what is missing

**Status:** proposed
**Date:** 2026-12-04
**Owner:** Seyed Yahya Shirazi

Partially supersedes [ADR 0064](0064-a-dataset-missing-more-than-a-tenth-of-its-data-is-withdrawn.md) for OpenNeuro mirrors.
ADR 0064 still governs every other dataset.
Proposed until the import gate change (#2868) and the up-front display (nemarOrg/website#646) are merged; accepted then.

## Context

ADR 0064 withdraws a dataset when more than a tenth of its distinct annexed data keys cannot be served, after recovery has been tried and a notice period has passed.
NEMAR now mirrors every OpenNeuro dataset (epic #2713), and a reader expects to find on NEMAR every dataset OpenNeuro lists.
Some of those datasets are incomplete upstream, not on our side.
For ds006159 1.0.0 (on006159), the snapshot's annex keys describe about 122.9 GB, `s3://openneuro.org/ds006159/` holds 37.0 GB, and the read-only content-recovery report of 2026-12-04 found 0 of its 222 missing keys (86.9 GB) recoverable (#1396).
Withdrawing such a mirror hides a dataset that still has usable content and tells the reader nothing about why.
The import tree gate is stricter still: it refuses any import with a single missing key (#2868), so an incomplete mirror is never listed in the first place.

## Decision

**An OpenNeuro mirror stays listed whatever share of its data keys is available, 0% included, and its availability is shown up front.**
A mirror is a dataset imported from OpenNeuro: `source = 'openneuro'`, which is the same set as the `on` id band (ADR 0156, ADR 0157).
Availability is the share of distinct annexed data keys present in `s3://nemar` at their declared size, computed exactly as ADR 0064 defines it, and it is NEMAR's first data-quality metric.

- **Import.** Once content recovery has been attempted and has reported what it cannot get, a mirror passes the import tree gate and is registered and published with its availability recorded (#2868). A mirror whose recovery has not run is still refused, and every non-mirror deposit keeps the full gate.
- **Display.** The dataset page, the API record and the catalog show a dataset's availability whenever it is below 100%, before the reader reaches the file list: the share of data keys present, what is missing, and when it was measured (nemarOrg/website#646). A mirror with no data present says that no data is available from the source.
- **Missing files** are listed as missing, never hidden and never faked (ADR 0005).
- **Recovery comes first** (ADR 0064, ADR 0063), and the upstream source is told what is missing; restored content is re-copied.
- **Withdrawal** of a mirror is reserved for reasons that are not availability: a legal, privacy or identifier problem.
- **Restore.** Mirrors withdrawn or made private under ADR 0064 for availability are restored with their availability shown once the gate change and the display are live; a dataset withdrawn for an identifier, privacy or legal reason stays withdrawn (#2869).
- **DOI.** A mirror's DOI is minted and kept as for any listed dataset; for a mirror with no data present, the record it resolves to states that no data is available from the source.

ADR 0064's 90% threshold, its notice period and its withdrawal remain the rule for every dataset that is not an OpenNeuro mirror.

## Consequences

- on006159 stays public: 258 of its 480 data keys are present (53.8%), and by bytes 36.0 of 122.9 GB. #1396 closes on this ADR.
- The import gate changes (#2868) and the cohort of availability withdrawals is restored (#2869).
- The website and API gain the up-front availability statement (nemarOrg/website#646), which does not exist yet.
- A reader can find a mirror that is mostly or entirely missing; the up-front availability figure is what keeps that honest, and a DOI may resolve to a record that holds no data.
- The fleet availability sweep and the publish metrics (epic #2713) become the source of the shown figure; a stale figure says when it was measured.

## Note of 2026-12-05: a key above 5 GB is recovered, by the owner's ruling (nemarOrg/nemar-cli#2900)

This note records a ruling and what was built for it; this ADR stays proposed.

**The limit this replaces.**
The #2868 implementation never copied a missing annexed key above 5 GB whose only upstream candidate was unpinned:
a copy above 5 GB is a multipart copy, which carries no SHA-256 of the whole object, and recovery took one only from a version that git-annex itself pinned.
It reported such a key `unrecoverable`, marked it as held by the source (`sourceHoldsUnproven`) and left it out of the report's set, so a mirror with one could never pass the import tree gate.

**The ruling (owner, 2026-12-05).**
Fix the copy, so the data becomes available.
A mirror is not listed with such an object shown as missing, and the limit is not accepted as permanent.
A Digital Object Identifier (DOI) is never minted over recoverable content.

**What was built.**

- A key above 5 GB follows the rule of every other key: it is copied when a source serves it, and it is `unrecoverable` only when the signed and the anonymous HEAD of every candidate are refused (403 or 404). A 5xx, a timeout or a failed copy is `failed`.
- **Nothing is an object under the real key before its content is proven.** A multipart copy becomes the current object the moment it is completed, so the proof comes first. The source version is read by ranged, signed GETs (the version id and the ETag on every range, the bytes counted, a failed range asked for again), and hashed with the key's own SHA-256 or MD5 and with CRC-64/NVME in one pass. A source of another size or hash is refused and nothing is copied.
- The copy stays inside S3, by parts. It starts only from a version this run's own signed HEAD answered for, every part names that version id and carries the version's ETag as a condition, and the completion carries the key's size and the CRC-64/NVME of the bytes that were hashed. S3 refuses to complete any other assembly, the upload is aborted, and the recovery compares the checksum the completion reports as well.
- A pinned source that carries a full-object CRC64 of its own gives that as the completion's condition, without being downloaded; a pinned source without one is hashed like any other.
- A failed copy aborts its multipart upload, an interrupt (SIGINT, SIGTERM) aborts it and removes the temporary file, and a rerun aborts any upload an earlier run left open for the key and starts from the first part. A bad object, wherever one could still be written, is deleted by its version id, and a delete the bucket refuses is reported as an object left in the bucket.
- Two recoveries of one dataset cannot abort each other's uploads: an applied run with a multipart copy to make takes `s3://nemar/staging/content-recovery-locks/<id>.lock` (written only if absent), and a second run refuses, naming the holder and how to tell a stale lock. The lock is outside the dataset's prefix because the bucket is public by default: everything under a public dataset's prefix is anonymously readable, top-level `staging/` never is, nothing that reads a dataset enumerates it, and no cleanup removes it.
- No download-and-upload path was added. Recovery already copies its pinned keys above 5 GB from the source by parts with the operator's own credentials, so the source does not refuse that copy to this identity. A source that answers the signed HEAD and refuses the signed read of its bytes, or the reverse, leaves the key `failed`, never present.

**What is left.**
One case keeps `sourceHoldsUnproven`: an unpinned object above 5 GB whose key carries no SHA-256 or MD5 (another git-annex backend).
Its copy could only be taken on its size, so it is not copied and not counted as absent at the source.
No such key is known in the fleet, which has not been measured for it.
A pinned source above 5 GB with neither a CRC64 of its own nor a hashable key is still completed on its size and reported `size-and-pin`; such keys are counted apart in the run's tally, its printed summary and the recovery report's body (`recovered_size_only`), and a CRC64 question that merely failed is `failed`, not this.

**Before the first production use.**
The stand-in answers for S3 in the tests, so one multipart object is assembled under object lock on the real bucket by the owner, on a scratch prefix of `nm099999`, with the calls this path makes, including a completion with a deliberately wrong CRC-64/NVME that S3 must refuse; the command is in nemarOrg/nemar-cli#2900's pull request.

## Note of 2026-12-05: finalize's `complete` lifts an upstream-refusal quarantine (release 0.10.72 seam)

This note records a seam fix of release 0.10.72; this ADR stays proposed.

**The gap.**
A copy that OpenNeuro refuses quarantines the job as `upstream_inaccessible` (ADR 0158, amendment of 2026-12-05).
After an applied content recovery, the same run's finalize passes the import tree gate with its gap covered and records its data check, but the workflow's `complete` post was refused: the import-state callback never wrote over a quarantine (ADR 0158, decision 5).
The server's release then answered `job-not-complete`, and the retry engine re-dispatched the import for its whole window.

**The rule.**
The import-state callback accepts `complete` over `quarantined` in exactly one case, all of:

- the dataset is an OpenNeuro mirror (`isMirrorDataset`);
- the job's quarantine is the upstream refusal: its `last_error` carries the upstream marker, which is what `classifyRecovery` reads to quarantine it as `upstream_inaccessible`;
- finalize's data check of this attempt stands: it found nothing missing, or the recovery report covers its gap by `recoveryCovers`, read when the `complete` post arrives.

The check is the one the post carries, or else the one the job recorded.
Finalize posts its check as `finalizing`, which is recorded over a quarantine, and the workflow's `complete` post that follows carries none; every statement that starts an attempt clears the recorded check, so a recorded check is this attempt's.
Every other `complete` over a quarantine is refused as before, and so is any status over `rolled_back` or `complete`.
The transition is recorded as an `import_refusal_quarantine_lifted` audit row, written in one batch with the status so a lift never exists without it, and `last_error` is kept (ADR 0051).

**What is left.**
A finalize run by hand posts its check and no `complete`, so the job stays quarantined until the workflow's next run of the import completes it; an administrator's approval is not blocked meanwhile.
The retry engine still clears the recorded check when it dispatches, because the run it dispatches records its own.
One run does not: a finalize that answers `already-published` (the dataset is public) posts no data check.
After a retry dispatch has cleared the recorded check, that mirror's `complete` finds no check and its quarantine is not lifted; this is fail-closed, and a person decides it.

## Note of 2026-12-12: prepare carries over keys recorded at NEMAR

When a re-import merges the existing `git-annex` branch, prepare carries a key without an upstream copy URL into the manifest as NEMAR's only when the location log records it at `nemar-s3`.
Keys without either source go to finalize's tree check, where a recorded content recovery must cover any missing key.
If the branch could not be merged, prepare warns and conservatively carries all unaccounted keys over.
Finalize still refuses a missing key that the manifest names as local, even when a recovery report covers it.
An earlier manifest that claimed a key without a source must be rebuilt by re-running prepare.

## Alternatives considered

- **Keep ADR 0064 for mirrors:** withdraw below 90% after the notice period. It lost because it hides usable content and breaks the expectation that NEMAR lists every OpenNeuro dataset.
- **List mirrors but hide the gap:** show only what is present. It lost because it misstates the dataset; ADR 0005 already forbids faking content.
- **Require some data:** list a mirror only when at least one data key is present. It lost because a reader looking for an OpenNeuro dataset should find it on NEMAR and learn there that the source holds no data.

## Receipts

- #1396, the read-only `nemar admin rework annex content-recovery` report of 2026-12-04 posted there: on006159 222 data keys missing (86.9 GB), on008465 24 (4.1 GB), none recoverable.
- The owner's decisions of 2026-12-04: every OpenNeuro entry stays listed, 0% included, with what is not available made obvious up front; availability is the first data-quality metric; incomplete mirrors pass the import gate after recovery; mirrors withdrawn for availability are restored.
- The note to OpenNeuro about ds006159 of 2026-12-04, copied to support@nemar.org (a support desk ticket).
