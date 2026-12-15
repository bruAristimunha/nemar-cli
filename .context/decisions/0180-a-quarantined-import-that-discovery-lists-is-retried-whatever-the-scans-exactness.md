# ADR 0180: A quarantined import that discovery lists is retried whatever the scan's exactness

**Status:** accepted
**Date:** 2026-12-12
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi

## Context

Decision 6 of [The importer has no pace cap, and quarantined imports recover by cause](0158-the-importer-has-no-pace-cap-and-quarantined-imports-recover-by-cause.md)
required an exact discovery scan to settle a `not_found_dataset` quarantine.
An error on one node or a count mismatch could keep every such import parked across successive ticks.

## Decision

This decision supersedes only the `not_found_dataset` bullet of decision 6.

1. When a completed scan lists the source id with an in-scope snapshot, the tick moves the quarantined import to `failed` and audits the recovery.
   A scan that throws runs no recovery.
2. For an unlisted id, the tick appends “ (not listed by OpenNeuro's in-scope discovery on YYYY-MM-DD)” to the existing error only when OpenNeuro reported a total, the number of edges matches that total, and every GraphQL error resolves through its page's `["datasets", "edges", i, "node", ...]` path to a node with a source id.
   An error on the job's own id or a returned node for that id without a usable snapshot leaves the job unchanged.
   When the tick cannot decide, it writes no recovery audit and reconsiders the job on a later scan.
3. Each completed inexact scan with a database writes one `openneuro_discovery_inexact` audit row for `auto-import`.
   The details carry the expected total (null if unknown), scanned total, error page count, error count, unresolved error count, and up to 20 sorted unsettled ids.
   A single batch inserts the row and prunes diagnostics older than 30 days.
   A failed write is logged and the scan result still stands.
   Publish metrics continues to use `openneuro_discovery_scans` as evidence of exact coverage.

## Consequences

An unrelated field error can leave the weekly coverage figures uncertain while providing enough evidence to recover an individual import.
The audit details let operators distinguish missing counts, count mismatches, and field failures.

## Alternatives considered

- Wait for an exact scan for every decision. Persistent, unrelated failures keep listed imports parked.
- Append the note whenever an id is missing. Partial pages and errors about that id can hide an in-scope snapshot.

## Receipts

- [Issue #3067](https://github.com/nemarOrg/nemar-cli/issues/3067)
- [A specific import error is never overwritten by a generic one](0051-a-specific-import-error-is-never-overwritten-by-a-generic-one.md)
- [Silence is only evidence of a problem when there was work to do](0053-silence-is-only-evidence-of-a-problem-when-there-was-work-to-do.md)
- [The weekly report arrives whether or not anything is wrong, and unknown is not zero](0054-the-weekly-report-arrives-whether-or-not-anything-is-wrong.md)
