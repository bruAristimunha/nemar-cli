# ADR 0183: A mirror's FIF recording the scrub cannot read is imported unchecked, with an attestation

**Status:** accepted
**Date:** 2026-12-12
**Owner:** Seyed Yahya Shirazi
**Supersedes in part:** [ADR 0089, An import scrubs before it copies and waits for the identifier screen](0089-an-import-scrubs-before-it-copies-and-waits-for-the-identifier-screen.md) and [ADR 0159, A FIF recording's identifying subject values are replaced in place, size for size, by the import and by every correction](0159-a-fif-recordings-identifying-subject-values-are-replaced-in-place-size-for-size.md), for eligible unchecked FIFs on first imports and their unreleased retries.

## Context

The FIF scrub held two OpenNeuro mirrors for unreadable person fields and a corrupt recording (#3071).
On 2026-12-12 the owner decided to publish with an attestation that the recordings were unchecked and unscrubbed, and to aim to check almost every file.
Measuring that coverage is tracked in #3104.

## Decision

A first OpenNeuro import can retain the upstream bytes of a FIF recording that the reader judged `fif-corrupt` or `fif-person-field-unread` with no identifying tags found.
The exception applies throughout preparation of that first import, including retries before release.
An incomplete read that found a tag, an identifier the scrub cannot replace, a reader exception, or conflicting judgments for the same annex key still refuses the import as `scrub-unverified`.
A reader timeout still refuses as `header-unreadable` and can clear on retry.
A re-pull, a correction, and a depositor dataset have no unchecked exception.
This supersedes the fail-closed rule in ADR 0089 and the FIF refusal rule in ADR 0159 for this first-import case.

The dataset README records that these recordings were copied as held upstream and could not be checked or scrubbed.
The tracked provenance file carries the same sentence, and the `import-scrubbed` ledger entry counts unchecked paths by reason without claiming verification.
The public attestation and Prepare diagnostics carry counts and fixed words only.
The workflow reporter in [A specific import error is never overwritten by a generic one](0051-a-specific-import-error-is-never-overwritten-by-a-generic-one.md) sends a fixed Prepare failure class as `last_error` without forwarding raw output.
Operators running with `--local` also see the detailed diagnostics on standard error.

The import's annex policy moves a Git-held unchecked FIF into the annex with its bytes intact.
Before Prepare pushes the tree or stages the copy manifest, it records the total and the first 200 paths, resulting annex keys, and reason words in the running OpenNeuro attempt.
The callback writes only that record, which is visible in `nemar admin import status` and cleared when a new attempt starts.
An invalid record refuses as `scrub-unverified` and is parked.
A missing token or a Worker that cannot confirm the write refuses as `scrub-unrecorded`, which is retryable under the normal backoff.

## Consequences

The subsequent identifier screen still runs.
Until the server acknowledgment decision in ADR 0157 is amended to accept the recorded FIF attestation, the mirror's publication can remain held for a person as `person_field_unread`.
After a successful Prepare push, a retry sees a formerly Git-held unchecked FIF as NEMAR-held and skips its FIF judgment.
The retry's administrator record and README note can therefore undercount unchecked recordings.
The identifier screen still holds the recording.

## Alternatives considered

Every unread recording could be held until an operator inspects it, which leaves the mirror blocked when no available reader can inspect the file.
The owner chose to retain the bytes with the explicit attestation.

## Receipts

[Issue #3071](https://github.com/nemarOrg/nemar-cli/issues/3071) records the original refusals.
