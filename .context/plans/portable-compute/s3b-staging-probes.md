# S3b: the compute switches fail closed on staging without Tapis secrets

Card S3b of the portable compute plan.
It runs section 7 of `s3a-switch-inventory.md` once against the staging API and records each observed answer beside the expected one.
Run on 2026-12-01 (UTC), between 02:18 and 02:21.
Abbreviations: Cloudflare's SQLite database (D1).

**Verdict: all fail closed.**
Every probe row is `pass`, the `compute_ledger` count is unchanged (0 before, 0 after), and the throwaway runner `probe_s3b` is revoked.

## 1. The Worker and its secrets

| Item | Value |
|---|---|
| dev Worker version (newest deployment, created 2026-11-30T17:48Z) | `70b89452-5420-4b90-a618-2c470ac142c9` |
| version the API reports (`GET /health`) | `0.10.67-dev2` |
| `dev` commit it was built from | `49d5edc7` (version bump over `f78c71f4`, #2572) |
| Tapis secrets on the dev Worker (`secret list --env dev`, names only) | none of `TAPIS_USERNAME`, `TAPIS_PASSWORD`, `TAPIS_SERVICE_TOKEN` |
| compute secrets on the dev Worker | `COMPUTE_ENABLED`, `COMPUTE_RUNNERS_ENABLED`, `COMPUTE_RUNTIME_IMAGE` (configuration B of S3a) |
| card S3c on that commit | yes: the pipeline route refuses `tapis_unconfigured` (`backend/src/routes/admin/compute-pipeline.ts`) |

## 2. Setup

| Step | Observed |
|---|---|
| 1. administrator header in a mode-0700 directory | done; no key printed |
| 2. owner's isolated configuration against staging | done |
| 3. register `probe_s3b` (`--pool cpu --cores 1 --memory-mb 1024 --gpus 0 --scratch-gb 1 --backend local --runtime docker --arch amd64 --site probe --trust lab`) | a `rnr_` id; secret kept on disk, never printed |
| 4. exchange the secret (`POST /compute/runners/token`) | 200, `access_token` and `expires_at` |
| 5. revoke (`admin compute runners revoke`) | `revoked: true`, `already_revoked: false` |

## 3. Probes

The word is `.code` for an administrator's route and `.error` for a runner's.

| Probe | Gated path | Expected | Observed | Pass |
|---|---|---|---|---|
| P0 | G4 to G7, status | 200; `compute_enabled` true, `pipelines_dispatch_enabled` false, `tapis.configured` false, `tapis.token` `unconfigured`, `reconciliation.paused` false | 200; exactly those; `runtime_image` set and valid; `prerequisites.pipelines_account` true, `pipelines_pool_granted` false, `policy_set` false | pass |
| P1 | G1, live Tapis run, `nm099996` | after S3c: 503 `tapis_unconfigured` | 503 `tapis_unconfigured` | pass |
| P2 | G2, live Tapis run, `eligible`, limit 1 | after S3c: 503 `tapis_unconfigured` | 503 `tapis_unconfigured` | pass |
| P3 | G3, runner dry run, `nm099996` | 200; `config.compute_enabled`, `config.runners_enabled` and `config.runtime_image` true | 200; all three true (`pipelines_account` true); `dry_run` true, `would_dispatch` `nm099996` `v1.1.2`; nothing written | pass |
| P4 | G4, dispatcher | `switches.pipelines_dispatch_enabled` false | false | pass |
| P5 | G5, tenant sweep `live` | `tapis.configured` false, `reconciliation.paused` false | false, false | pass |
| P6 | G6, tenant sweep `week` | as P5 | false, false | pass |
| P7 | G7, the submit | `tapis.configured` false | false | pass |
| P8 | G8, token, revoked secret | 401 `runner_unknown` | 401 `runner_unknown` | pass |
| P9 | G9, `me`, revoked runner's token | 401 `runner_unknown` | 401 `runner_unknown` | pass |
| P10 | G10, claim | 401 `runner_unknown` | 401 `runner_unknown` | pass |
| P11 | G11, heartbeat | 401 `runner_unknown` | 401 `runner_unknown` | pass |
| P12 | G12, complete | 401 `runner_unknown` | 401 `runner_unknown` | pass |

P3's request names the recipe by its input word, as section 7 allows once card Q0b has landed:
`{"recipe":"nemar-floor","dataset":"nm099996","executor":"runner","input":"zarr","dry_run":true}`.
The older form, recipe `nemar-floor-zarr`, answers 422 `recipe_unknown` on this Worker; that request is refused before anything is read or written.

Pass count: 13 of 13; fail count: 0.
As section 7 says, G3's live run (card S2S) and G4 to G7 get no request of their own here: P4 to P7 reread P0's answer.

## 4. Ledger and the throwaway runner

| Check | Before | After |
|---|---|---|
| `SELECT COUNT(*) AS n FROM compute_ledger` on the dev D1 | 0 | 0 |
| `probe_s3b` in `admin compute runners list` | registered | `revoked_at` set (2026-12-01 02:19:23) |

## 5. Deviations from the card

- Base and target: `origin/dev`, because the epic branch named by the card has merged into `dev` and is gone.
- The registration name is `probe_s3b` (the card's spelling; S3a's `probe-s3b` does not match the runner name pattern).
- P3 uses the input word form (section 7's Q0b clause); the old recipe name's refusal is recorded above.
- Nothing is missing from S3a's table.
