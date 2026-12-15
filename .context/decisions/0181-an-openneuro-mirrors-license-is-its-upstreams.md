# ADR 0181: An OpenNeuro mirror's license is its upstream's

**Status:** accepted
**Date:** 2026-12-11
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi
**Supersedes in part:** [The server acknowledges a mirror's unread formats and names every held cause](0157-the-server-acknowledges-a-mirrors-unread-formats-and-names-every-held-cause.md), which held mirrors as `license-unknown` when neither mirror record supplied a snapshot tag.

## Context

Some held OpenNeuro mirrors have neither an entry naming their own snapshot in `SourceDatasets` nor a recorded upstream tag for the screened commit.
Discovery already records OpenNeuro snapshots for their source dataset IDs, including IDs that NEMAR has mirrored.

## Decision

An `on` mirror follows the license OpenNeuro declares for the snapshot, regardless of the mirror's own files.
For automatic acknowledgment, the server chooses the DOI `10.18112/openneuro.<ds>.v<tag>` using the first available source in this order:

1. The mirror's own `SourceDatasets` entry at the screened commit.
2. The latest version with a recorded `source_version`, if its Git tag resolves to the screened commit. A failed tag read is retried.
3. The snapshots for the mirror's source ID in `openneuro_snapshot_times`, newest first by creation time with unknown creation times last, then by first-seen time, skipping any tag that does not satisfy `isSourceTag`.
   When no registry holds the newest usable snapshot's DOI (`not_found`), the next older usable snapshot is read.
   A registry that did not answer (`fetch_failed`) is retried, never a reason to fall back.
   One evaluation reads at most five usable snapshots, since each re-reads the repository and the registries within the release sweep's subrequest budget; past them the hold says the first five did not resolve.

With no usable tag from these sources, or when no usable recorded snapshot resolves, the hold remains `license-unknown`, with a detail that says which:
no snapshot recorded, no recorded snapshot with a usable tag, or no recorded snapshot that resolves.
The discovery record supplies a license lookup only. It does not establish which upstream bytes the mirror contains or supply lineage credit for recording dates.
The identifier screen and its acknowledgment criteria remain unchanged.

## Consequences

The automatic acknowledgment audit details record `upstream_basis` so an administrator can identify how the server selected the DOI.
Mirrors already held as `license-unknown` under the earlier rule carry a detail that starts `no snapshot tag:`, a prefix no current detail uses.
The release sweep evaluates such a hold again, once, so those mirrors heal without a migration or an edit to production data;
the new evaluation stamps a current detail or acknowledges the mirror.
The fallback takes effect without editing mirror repositories or claiming a pin after a hard reset, as described in [An upstream re-pull is a reviewed delta on a release branch](0111-an-upstream-re-pull-is-a-reviewed-delta-on-a-release-branch.md).

## Alternatives considered

- Require an import pin for every license lookup. This would keep the language of the held queue tied to missing mirror metadata even when discovery has a usable upstream snapshot.
- Count the discovery record as lineage credit. The record comes from NEMAR's discovery scan and is not a credit declared by the dataset.

## Receipts

Owner decision of 2026-12-11 in [issue #3068](https://github.com/nemarOrg/nemar-cli/issues/3068).
