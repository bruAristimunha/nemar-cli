# ADR 0188: The server acknowledges a mirror's unchecked FIF recordings only by their attested annex keys

**Status:** accepted
**Date:** 2026-12-14
**Owner:** Seyed Yahya Shirazi
**Supersedes in part:** [A mirror's FIF recording the scrub cannot read is imported unchecked, with an attestation](0183-a-mirrors-unreadable-fif-recording-is-imported-with-an-attestation.md) (the server hold and the deferral), [The server acknowledges a mirror's unread formats and names every held cause](0157-the-server-acknowledges-a-mirrors-unread-formats-and-names-every-held-cause.md) (unread person fields and corrupt recordings in this case), and [An upstream re-pull is a reviewed delta on a release branch](0111-an-upstream-re-pull-is-a-reviewed-delta-on-a-release-branch.md) (decision 7's clear-only rule in this case).

## Context

On 2026-12-12 (#3071) the owner decided that a mirror may publish FIF recordings the scrub could not read with an attestation that they were neither checked nor scrubbed, while NEMAR still checks almost every file.
On 2026-12-13 (0.10.75 Q12) the owner chose a count and a SHA-256 digest of sorted annex keys so the report would carry no values.
On 2026-12-14 (0.10.76 Q4) the owner required an exact key-set match for FIFs with an unread person field or corrupt bytes, with unchanged keys carrying forward to a re-pull.
On 2026-12-14 (0.10.76 OQ1) the owner allowed the Worker's automatic re-pull merge when the identifier screen's only gap is exactly that attested set, amending decision 7 of [An upstream re-pull is a reviewed delta on a release branch](0111-an-upstream-re-pull-is-a-reviewed-delta-on-a-release-branch.md) for that case.

## Decision

The import job records the count and digest of the full set of unchecked annex keys when each attested recording has a key.
As in [An OpenNeuro mirror stays listed and shows what is missing](0164-an-openneuro-mirror-stays-listed-and-shows-what-is-missing.md), the digest is SHA-256 over distinct keys sorted by code unit, each followed by a newline.
This covers attestations larger than the 200-entry administrative list.
For an older complete job, the server derives the pair from the stored list only if it is whole and every entry has an annex key.
A new attempt clears the record.

The publication screen reports `fif_short_keys` for the tree and any readable history it screens, with the same count and digest plus counts of unkeyed and total short entries.
The report carries no annex key or path.
The server's mirror acknowledgment accepts `person-field-unread` and `corrupt` when the complete import job's nonempty set exactly matches the screen's set, each short FIF is partial and has a distinct annex key, every tally accounts for its files, and every other reader completed its reads.
The other eligibility checks still apply.
The reason gives the count of unchecked FIFs and the audit gives the count and digest.
Only the server's mirror path uses this attestation for acknowledgment.

A re-pull's identifier screen is covered by the same rule; see the re-pull paragraph.
A re-pull starts no import attempt, so the original record remains.
An annex key names the recording's bytes, and only keys unchanged from the import can match.
A re-pull that adds or changes an unreadable FIF continues to refuse during the scrub.

## Consequences

A person still reviews a short recording with no annex key, including an upstream Git blob from history, another reader's shortfall, a failed FIF read, or a retry whose attestation undercounts.
An old partial list, a list with a null key, and any unequal count or digest also leave the mirror held.

The publication and re-pull screen runs from nemar-cli `main`.
Deploy the 0.10.76 Worker before any run emits `fif_short_keys`.
Between the merge to `main` and Worker deployment, the old parser rejects the entire report as an unknown scan key, and a mirror can spend its automatic re-screen on that rejection.
A Worker rollback past 0.10.76 must immediately revert the `fifShortKeys: true` line in `scripts/identifier-screen-ci-lib.ts` on `main`.
Until that line is reverted, the old Worker refuses identifier screen reports for publication requests, mirror imports, and re-pulls.

## Alternatives considered

A count alone can credit an unattested recording, including one the screen reads from history.
Sending the keys would make the report carry values and could exceed the size of the import row for a large mirror.
Set equality uses a bounded, value-free report and also holds an attestation if any of its keys no longer reads short.
