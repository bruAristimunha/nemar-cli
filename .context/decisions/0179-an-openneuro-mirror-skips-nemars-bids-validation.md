# ADR 0179: An OpenNeuro mirror skips NEMAR's BIDS validation

**Status:** accepted
**Date:** 2026-12-11
**Accepted:** 2026-12-11
**Owner:** Seyed Yahya Shirazi
**Supersedes:** ADR 0156 in part (the release sweep's CI re-check, and `ci_check` applied to a mirror's approval); refines #431's finalize wait for mirrors
**Superseded in part by:** [ADR 0184](0184-a-published-openneuro-mirror-gets-the-full-branch-ruleset.md) (the BIDS exemption covers the import)

Epic #2713.
Supersedes the part of ADR 0156 in which the release sweep "re-checks a mirror request blocked while BIDS validation was pending (green releases it to the screen, red holds it as `bids_validation_failed`)", and its consequence "`--trust-upstream`'s skipped CI check no longer reaches an approval: the executor's run applies `ci_check` as any approval does".
The rest of ADR 0156 (finalize's recorded tree check, the release through the approve-dispatch path, the data gate, the one re-screen, recovery) stands.

## Context

Every gate between a mirror's import and its publication ran NEMAR's own `bids-validation.yml` in the mirror's repository: the publication request blocked on a run that failed, had not run or was running, and on a readiness check that could not run at all; the daily sweep and the release sweep re-blocked a red run as `bids_validation_failed`; the approval's `ci_check` refused a red run.
OpenNeuro validated the snapshot upstream before NEMAR mirrored it, so the run adds no evidence about a mirror's data, and its failures are NEMAR's own.
The GitHub Actions billing block observed on 2026-12-11 Pacific time (2026-12-12 UTC) stopped validation runs in the private dataset repositories, and four mirror requests (on004582, on004770, on009152, on006234) sat blocked on a BIDS reason with nothing a person could fix.

## Decision

**An OpenNeuro mirror passes or skips BIDS validation** (owner rule, 2026-12-11).
NEMAR's own validation result (failed, pending, in progress, never run) and a readiness check that could not run never block a mirror's publication request, never re-block it in a sweep, and are not applied as a gate when a mirror is approved.

- A mirror is the `on` band and `source = 'openneuro'`, as `isMirrorDataset` reads it (ADR 0164); a row whose source disagrees with its id keeps the gate.
  One predicate, `bidsValidationGatesPublication` (`backend/src/services/mirror-bids-validation.ts`), is asked by every place below.
- The request route reads no run and deploys no workflow for a mirror; it still resolves the GitHub token, best effort, for the gates that read the repository.
- The daily blocked-request sweep releases a mirror blocked on any BIDS reason, `bids_validation_failed` included, through the same submission gate and identifier screen as a green release, and never re-blocks one.
- The release sweep (`releaseBidsBlockedMirrors`, every 30 minutes, production only) releases every mirror request blocked on a BIDS reason to `requested` and starts its identifier screen, as an unblock always has, without reading a run; a missing token holds only an anonymous request, whose blind check reads the repository.
  So the requests already blocked heal on the first tick after the deploy, with no manual step.
- The approval's `ci_check` completes for a mirror without reading the run or deploying a workflow.
  It is the rule, not an administrator's skip: no `publication_ci_check_skipped` row is written.
- So the request route and `ci_check` no longer deploy a mirror's missing workflows, as they still do for every other dataset.
  Finalize is the only step whose deploy failure stops a mirror; the approval's published-repository step (`ensureRepoToSpec`, ADR 0001) still deploys missing workflows, non-fatally, and leaves the branch ruleset off when they are missing.
- Finalize does not wait on or poll a mirror's validation run (`finalizeWaitsForBidsValidation`, `decideFinalizeCiGate` in `src/lib/import-openneuro.ts`), and no poll outcome aborts a mirror import, with or without `--trust-upstream`.
  It still aborts when the CI workflows could not be deployed, because the dataset repository needs them whatever their validation result.
  `deployWorkflows` writes three shims: `bids-validation.yml` and `version-check.yml` dispatch the central checks that the NEMAR App posts as `Run BIDS Validation` and `version-check`, and `pr-merge.yml` dispatches the release when a pull request merges.
  Once a mirror is published, its branch ruleset requires those two checks and every change to `main` goes through a pull request (ADR 0001), so without the shims no pull request into it can merge; and an upstream re-pull's merge (ADR 0111) reads the same two checks at the pull request's head and holds as `bids-pending` until they report.
  Any other import id keeps the bounded wait and the `--trust-upstream` matrix of #431.

Unchanged: the identifier screen, the import job's data check (ADR 0156, ADR 0164), the submission gate an anonymous request meets, and every other gate.
Depositor (`nm`) datasets and exemplars are gated on BIDS validation as before.

## Consequences

- An infrastructure failure in GitHub Actions (billing, an outage, a token) cannot strand a mirror; a mirror's only BIDS evidence is OpenNeuro's.
- A mirror whose snapshot NEMAR's validator would reject is published all the same; the validator's version differing from OpenNeuro's is no longer a cause a person must clear.
- `bids-pending` and `bids-failed` stay in the held-cause vocabulary: a mirror carries one only until the next release-sweep tick.
- The release sweep's BIDS half is a release, named as one: `releaseBidsBlockedMirrors`, `BIDS_RELEASE_LIMIT`, the result's `bids` tally (no `failed`) and the log keys `bidsChecked=` and `bidsReleased=` (were `ciChecked=`, `ciUnblocked=` and `ciFailed=`); a mirror is never re-blocked.
- A mirror's finalize no longer spends up to 120 seconds waiting for a validation run to register; `decideSkipCiCheck` is renamed `decideFinalizeCiGate` and loses its unread `skipCiCheck` field.
- Not changed here: an upstream re-pull's pull request keeps its BIDS hold (ADR 0111), since it is not a publication request; that area is the owner's.

## Alternatives considered

- **Keep the gate and retry until the run is green.** A run that cannot start never turns green; the four requests would wait on GitHub's billing, not on their data.
- **Release only `pending` and `in_progress`, keep `failed`.** A red run in a mirror is NEMAR's validator disagreeing with OpenNeuro's, or a run that never started; neither is a fault in the mirror a person can fix.
- **Match mirrors by id alone.** The relaxation would then reach any row in the `on` band whatever its source; ADR 0164 asks both.

## Receipts

- `backend/src/services/mirror-bids-validation.ts`, `backend/src/routes/datasets/publication.ts`, `backend/src/services/publication-sweep.ts`, `backend/src/services/import-release.ts` (`releaseBidsBlockedMirrors`), `backend/src/services/publication-orchestrator.ts` (`stepCiCheck`), `src/lib/import-openneuro.ts` (`decideFinalizeCiGate`).
- Tests: `backend/test/publish-request-ci-pending.test.ts`, `backend/test/import-release.test.ts`, `backend/test/import-auto-ack.test.ts`, `test/import-openneuro.test.ts`, `test/import-finalize-release.test.ts`.
- ADR 0156 (superseded in part), ADR 0164 (what a mirror is), ADR 0157 (held causes).
