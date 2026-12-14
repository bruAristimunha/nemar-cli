# ADR 0166: The release workflow signs the processing host's deploy tag

**Status:** accepted
**Date:** 2026-12-06
**Owner:** Seyed Yahya Shirazi
**Amends:** ADR 0154 (who signs `deploy/vX.Y.Z` for a release: a key held by CI, where 0154 had the owner sign each one by hand; what the host checks is unchanged)

The owner asked for CI signing on 2026-12-06 and accepted it on 2026-12-11: approving the merge of a release to `main` is the approval of its deploy, with no further step per release.
Until the owner has stored the key and listed its public half in the host's anchor, nothing here takes effect and every release is signed by hand, as before.

## Context

ADR 0154 made the processing host deploy only the commit of a `deploy/vX.Y.Z` tag signed by a key in an anchor outside the clone, and had the owner sign that tag by hand after every release.
Between the release and the signature the host runs the previous release and warns every hour, and a release a day (0.10.70 to 0.10.72 in three days) makes that a daily manual step whose only content is "the release happened".
ADR 0154 considered signing in CI and rejected it: "A key CI holds is usable by any change to a workflow on `main`, which is the path being closed."
That objection is true and this ADR does not answer it; the owner would accept it in exchange for a host that follows each release without a manual step.

Measured on 2026-12-06 with read-only API calls:

- No review is enforced on `main`. Its classic protection requires four status checks (`lint`, `unit-pure`, `integration-dev`, `process-tier`) with `enforce_admins` false, so they bind non-administrators only, and it has no pull-request rule; the rulesets `keep-main` and `keep-dev` block only deletion and force-push.
- Two administrators and one write collaborator can push to `main`, and so can anything that holds `AUTO_TAG_PAT`, which four workflows read (`auto-tag.yml`, `auto-bump-dev.yml`, `sync-dev.yml`, `credential-probe.yml`).
- Release tags `v*` and staging tags `deploy-dev/*` have no ruleset: any writer can create, delete or re-point one.
- Deploy tags have one, `keep-deploy-tags` (id 28862966, created the same day with the owner's approval): on `refs/tags/deploy/**` it blocks deletion, update and non-fast-forward, with no bypass actor. It has no creation rule, so any writer can still create a `deploy/vX.Y.Z` name, and once created nobody can move or delete it while the ruleset is active.
- `main` is the default branch.

## Decision

After auto-tag has created `vX.Y.Z`, a workflow signs `deploy/vX.Y.Z` on `vX.Y.Z^{commit}` with a dedicated SSH signing key and pushes it; the owner's own key stays in the anchor as a second signer.

1. The key is an unencrypted `ed25519` key used for nothing else.
   Its private half exists only as the secret `DEPLOY_SIGNING_KEY` of the GitHub environment `deploy-signing`, which the owner restricts to the branch `main` before storing it (`scripts/ci/check-deploy-signing-environment.sh` reads the restriction back and the setup stops without it); its public half is the repository variable `DEPLOY_SIGNING_PUBKEY` and one line of the host's anchor, under the principal `nemar-cli-ci`.
   The owner generates it and performs both steps; no agent creates, holds or uses it, and no key material is committed.
2. `.github/workflows/sign-deploy-tag.yml` starts from the completion of "Auto Tag and Release" (`workflow_run`), so it always runs the workflow file and the script of the default branch at ref `main`, takes no input, and is not a job of auto-tag (whose conclusion times the production deploy).
   Its one action, `actions/checkout`, is pinned by full commit sha.
3. `scripts/ci/sign-deploy-tag.sh` decides what is signed: the version in `package.json` at the pushed commit of `main` with its `-dev*` suffix stripped, a stable `X.Y.Z` only; the release tag must be on origin, its commit on `main` and carrying that version; and the version must be above every well-formed `deploy/vX.Y.Z` on origin, compared as numbers, with every version field at most nine digits (a longer one in the release or in a deploy name is a red run by name, since shell arithmetic wraps above 2^63).
   It creates the tag with the manual command's shape, checks it against `DEPLOY_SIGNING_PUBKEY` the way the host does (SSH signature with the other verifiers off, the signed `tag` header names the ref, `type` is `commit`, the object is the release's commit) and pushes `refs/tags/deploy/vX.Y.Z` alone, never forced.
   Those last checks are defense in depth: with an honest `git` the earlier checks leave them nothing to refuse, the tests reach the signature and commit checks only through a `git` that signs wrongly, and the header-name check has no test that can fail.
4. No secret means a green run with a notice and nothing signed.
   A deploy tag of that name already on origin is never replaced: an SSH-signed tag object naming the release's commit (header `type` `commit`, `object` the commit, `tag` the name) is a green notice that says whether the CI key or another key signed it; one on another commit is a red run that names both commits, and a lightweight, unsigned, nested or renamed one is a red run too, because the host will never get this release from it.
   CI cannot check another key's signature against the host's anchor, so a tag signed by a key the anchor does not list is still green in CI; the host's hourly `ERROR` (unknown signer) and `WARN` (released, no signed deploy tag) are what catch it.
   The secret without the variable, a variable that is not the secret's public half, a key `ssh-keygen` cannot read, a version not above the deploy tags on origin, or a tag that does not verify is a red run and nothing pushed.
5. The secret is handed to one step, which writes it to a `0600` file under `RUNNER_TEMP`; a final `always()` step removes the file; the job's only permission is `contents: write`.
6. The owner's key remains a signer: for a rollback (a higher tag on an older commit), for staging's `deploy-dev/vN.0.0` tags, which CI never signs, and for any release the workflow did not sign.
7. The host's verification is unchanged: the anchor, the downgrade refusal, immutable held tags and exit 77 are ADR 0154's.

## Consequences

- A release reaches the host on its next hourly run with no manual step, and the hourly `WARN` between release and signature shrinks to the minutes the workflow takes.
- **What the CI signature says.** Exactly what the script checked: at signing time origin's `vX.Y.Z` named a commit reachable from `main` whose `package.json` says `X.Y.Z`, some commit of `main` strips to that version, and no well-formed `deploy/vX.Y.Z` at or above it was on origin.
  It does not say that auto-tag created that release tag, that it is the newest release, or that anyone reviewed the commit.
  Given the measurements above, in practice it means "someone who can push to `main` and push tags did this": two administrators, one write collaborator, and any holder of `AUTO_TAG_PAT`.
- **What this gives up.** ADR 0154's first consequence, "a merged commit, a compromised writer account, an administrator bypass or a CI workflow no longer reaches the host; only the owner's signing key does", no longer holds for the CI key.
  Any push to `main` that changes the version in `package.json` is a release: auto-tag tags it and this workflow signs it, with no review in between, so a change to `scripts/zarr/` carried by such a push runs on the host within the hour with the production credential.
  Whoever can change `sign-deploy-tag.yml` or `scripts/ci/sign-deploy-tag.sh` on `main` can make the workflow sign any commit or print the key, and a repository administrator can lift the environment's branch restriction and then use the secret from any branch.
- **The forged higher version.** A push to `main` that sets `package.json` to `9.9.9` is tagged `v9.9.9` by auto-tag itself and signed here.
  The host deploys it and its floor becomes 9.9.9, so every real release is refused as a downgrade, and this script refuses to sign them because they are not above `deploy/v9.9.9`.
  Signing above it by hand only moves the floor higher; the owner has to clear the tag on origin (the ruleset off, the tag deleted, the ruleset on) and on the host (the held tag in the clone and the record in `$STATE_DIR/.zarr-deployed`). That recovery has not been rehearsed.
- **Mitigations built here.** The key is used for nothing else and lives only in an environment secret, so the environment's branch restriction (and a required reviewer, if the owner adds one) gates every use, and the setup cannot store it in an unrestricted environment without ignoring a refusal; the trigger runs only the default branch's file and takes no input; one step is handed the secret; the checkout action is pinned by commit; `test/sign-deploy-tag.test.ts` fails a change that hands the secret to another step, moves it to a job or workflow `env`, changes the trigger, the environment, the permissions or the pin; the script signs only a release tag's commit that is on `main` with a matching version and above the existing deploy tags, checks before it pushes, and never replaces a tag.
  The `keep-deploy-tags` ruleset means a pushed deploy tag cannot be moved or deleted by a writer; it has no creation rule, so CI's push, which only ever creates, is unaffected (read from the ruleset's rule types, not shown by a run).
- **What remains.**
  - The paths above: a push to `main` that changes the version, a change to the workflow or script on `main`, an administrator editing the environment or disabling a ruleset.
  - Release tags `v*` have no ruleset. A writer can re-point `vX.Y.Z` before the workflow reads it; the script then signs only if the new commit is on `main` and carries that version.
  - A writer can create a `deploy/vX.Y.Z` name before a release exists. The host refuses it unless a listed key signed it, but the name is spent: the release's run is red, and only an administrator who first disables the ruleset can remove the tag.
  - One well-formed higher deploy tag pushed by any writer, even lightweight and unsigned, makes every later run red until the owner clears it with the ruleset commands; malformed names are ignored, and signing by hand still works meanwhile. That fail-closed behavior is kept on purpose.
  - The host's own `version_lt` has the same arithmetic wrap for a field above 2^63 (#2925); this script's nine-digit cap does not cover the host.
  - Old releases cannot be signed late: a re-run of an old auto-tag run, or a push to `main` that touches `package.json` without changing the version, reaches the script, which signs nothing below or at an existing deploy tag except to report a matching one.
  - The trigger depends on `main` being the default branch. If an administrator changes the default branch, the workflow file of the new one runs; the environment's restriction to `main` then refuses it the secret.
  - GitHub itself now holds a signing key and not only transports tags; and a stolen key signs offline until its line leaves the anchor.
  - The host's downgrade refusal and immutable tags do not help against a forged higher tag; they are what makes it expensive.
- **Revocation** is three steps, in this order when there is no hurry: the owner signs a higher bridge tag with their own key, deletes the CI line from the anchor on the host, and deletes the secret (`gh secret delete DEPLOY_SIGNING_KEY --env deploy-signing --repo nemarOrg/nemar-cli`), which returns CI to the green notice.
  Without the bridge tag a host whose deployed tag the removed key signed refuses to run (exit 77), because the recorded tag is judged again on every run; without the secret's deletion CI keeps pushing tags the host refuses and that take each release's name.
  For a suspected theft the anchor line goes first and the halt is accepted.
  Rotating the key keeps the old line until a tag signed by the new key is deployed.
- A CI tag the host never held (pushed before the anchor listed the key, for example) is cleared by deleting it on origin and signing the name by hand: the host holds and records only tags that verified, so this is a first sight of the name, not a `rewritten` tag.
- A rollback or bridge tag spends its version number: when the release train reaches that number, the deploy name is taken on another commit, the run is red, and the host skips that release unless the owner signs the next number on its commit by hand.
- Merging this before the owner's steps changes nothing: the run is green with a notice, and a tag signed by a key the anchor does not list is refused as an unknown signer.
- The first run creates the `deploy-signing` environment if it does not exist, with no restriction; the owner's setup restricts it, reads the restriction back, and only then stores the secret.

## Alternatives considered

- **Keep signing by hand (ADR 0154 as written).** Keeps "the owner looked"; costs a manual step per release and a stale host until it is done.
- **Require a reviewer on the environment from the start.** Restores an owner action per release (a click instead of a command) and puts a person between a push to `main` and the signature, while the key still sits where a workflow change can reach it. Left as the owner's option; the workflow needs no change for it.
- **A job inside auto-tag.yml.** `scripts/ci/release-deploy-plan.sh` reads that workflow's conclusion to time the production deploy, so a refused signature or a run waiting for a reviewer would slow or reroute every release deploy.
- **Start from the tag push.** A tag-triggered run uses the workflow file at the tagged commit and a tag ref, so the environment could be restricted only by a tag pattern any writer can push, on a branch with its own copy of the workflow.
- **Sigstore keyless signing (`gitsign`, the workflow's OIDC identity).** No stored key, but the host would verify with different tools and trust roots than ADR 0154 built and tested; the same "a push to `main` can sign" remains.
- **Commit the public key to the repository.** The pre-push check would then trust whatever the branch says the key is; a variable is set by the owner beside the secret, and the anchor on the host is the only trust decision either way.

## Receipts

- ADR 0154, which this amends, and its "Alternatives considered" entry on signing in CI.
- `.github/workflows/sign-deploy-tag.yml`, `scripts/ci/sign-deploy-tag.sh`, `scripts/ci/check-deploy-signing-environment.sh`, `test/sign-deploy-tag.test.ts` (real `git`, real `ssh-keygen` keys, a local origin; a stand-in `gh` for the setup check).
- `scripts/zarr/test_hallu_zarr_config.py`: a tag signed by a second key listed in the anchor (with `namespaces="git"`) deploys and one signed by an unlisted key is refused; removing a signer from the anchor stops a host deployed on its tag until a higher tag from a listed key exists; a refused tag the host never held can be replaced on origin under the same name.
- `.rules/release-and-repull.md`, "Sign the processing host's deploy tag for every release": the owner's one-time setup, revocation and the manual fallback.
- The 2026-12-06 measurements: `GET repos/nemarOrg/nemar-cli/branches/main/protection`, `/rulesets` and each ruleset, `/collaborators`.
