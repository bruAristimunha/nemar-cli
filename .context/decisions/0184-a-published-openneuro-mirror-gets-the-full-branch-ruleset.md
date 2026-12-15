# ADR 0184: A published OpenNeuro mirror gets the full branch ruleset: the import is exempt from BIDS validation, later changes are not

**Status:** accepted
**Date:** 2026-12-12
**Accepted:** 2026-12-14
**Owner:** Seyed Yahya Shirazi
**Supersedes in part:** [ADR 0179](0179-an-openneuro-mirror-skips-nemars-bids-validation.md)

## Context

A mirror can pass publication with a red or missing BIDS check under ADR 0179.
Repository enforcement was still waiting for a green check before installing the branch and tag rulesets.
That left some published mirrors without required pull requests or status checks.

The owner decided on 2026-12-12: “We onboard the mirror, but the next iterations should pass BIDS; that exception for importing non-compliant BIDS is only for the mirror.”

## Decision

The BIDS exemption covers the import.
A published OpenNeuro mirror requires pull requests, `Run BIDS Validation` and `version-check` under the full branch ruleset described in ADR 0001, with a tag ruleset alongside it.
Enforcement installs both even when the import's check failed or never ran.
A failed GitHub check read still defers the branch and tag rulesets.
When central dispatch is active, the App supplies the checks under ADR 0182. Otherwise, the shims must deploy first.

An upstream re-pull is an import for this decision. It still lands through its release pull request, and the NEMAR App retains its ruleset bypass for that merge.
The re-pull's own BIDS hold from ADR 0111 continues to apply.

## Consequences

The fleet lists published mirrors that lack the branch ruleset in pages and distinguishes an unread ruleset list from a missing ruleset.
An administrator can backfill the missing repositories through the existing enforcement route.
A published mirror with the ruleset and a red default-head check is reported as having a red check.

## Alternatives considered

- **Wait for a green import check.** Publication can finish with the repository unprotected.
- **Require only the version check.** Later pull requests could merge without passing BIDS.

## Receipts

- [Issue #3098](https://github.com/nemarOrg/nemar-cli/issues/3098).
- `backend/src/services/github/branch-protection.ts` and `backend/src/routes/admin/fleet.ts`.
- `nemar admin fleet mirror-rulesets`.
