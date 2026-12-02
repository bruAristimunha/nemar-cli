# S3: the production runbook for the runner canary on `nm000132`

Card S3 of the portable compute plan.
It proves each item of the bar with links to its evidence,
then lists, in order, the exact commands and the exact diff with which the owner alone turns on runner jobs in production and runs the canary:
one `nemar-floor` job and then one `nemar-ica` job on `nm000132` `v1.1.1`,
on four production registrations (one per pool on each workstation),
until both jobs are `finished` with zero `runner_lost` and both derivatives are `stored`.
Prepared 2026-11-30 (Pacific time) against `dev` at `b1622db8` (`0.10.67-dev4`).

No agent flips a switch, writes a production secret, stores a policy, registers a production runner or dispatches a production job.
Every step from section 2 on is the owner's.

Names used here: "workstation A" and "workstation B";
`$SCRATCH_A` and `$SCRATCH_B` (each workstation's runner cache directory, card H0),
written `$SCRATCH_X` where a step runs on both;
`$S_A` and `$S_B`, the scratch sizes in GB that card H0's rule gives on the day;
`$PROD_API`, the production API's base address, which the owner fills in;
and `$IMAGE_HEX`, `c20cecd68abdb7d5b76790575188e7424bab431302c2f0284966f7daa36b3f73`,
the 64 hexadecimal digits of the CUDA runtime image digest.
Abbreviations: Graphics Processing Unit (GPU), Central Processing Unit (CPU), Singularity Image Format (SIF), Cloudflare's SQLite database (D1), Architecture Decision Record (ADR).

The raw evidence of cards H0, S2S, S2I, S2K, S2G and S2D (operator logs, journals, job records) is held privately by the owner and the operator;
this document cites it by card, job id, board row and merged pull request only.

## 1. The bar, item by item

**How this table reads "met".**
The items that ARE the owner's step 1 are marked **pending owner step 1**, not "not met", and the document continues:
the `nemar-cli` release on `main` carrying Q1z, SZ, the derivative binding and the rerun change (#2575), its green production deploy, and the two newest production deployments reading that release.
Every other item is met with the evidence named; any other item not met would end this document here (card S3, Stop conditions).
This reading is the manager's, recorded on 2026-11-30.

| # | Item | State | Evidence |
|---|---|---|---|
| 1 | H0: both workstations ready for rootless Apptainer runners | met | Card H0, board row done 2026-11-27 (gates rerun by the manager); refreshed 2026-11-29 to the image `sha256:$IMAGE_HEX` (its SIF verified on both workstations). Apptainer 1.5.5, rootless, `cpu` and `memory` delegated; `$S_A` 22 (last refresh), `$S_B` 200. |
| 2 | S2G: AMICA profiled on the GPU | met | Card S2G, board row done 2026-11-28: block 131072, K = 5 fits at once, 646 s for five fits against 942 s run one after another (1.46x), summed resident peak 8240 MiB. |
| 3 | BS1: block-size rule | met | Closed without a pull request as "block 131072 kept" (the lead's board record: block 4096 ran at 71.7% of block 131072's speed at best). |
| 4 | GC1: one job fits K recordings at once on its GPU | met | [nemar-process#121](https://github.com/nemarOrg/nemar-process/pull/121), merged (`34289362`); ADR 0147. |
| 5 | The `nemar-process` releases carrying them | met | The image `sha256:$IMAGE_HEX` was built by `nemar-process` `v0.1.4`, which carries GC1 (#121), FX3 (#123), LN1 (#119), FX2 (#118) and BS1's "131072 kept". `v0.1.5` = `3d6783bd` (release pull request [nemar-process#131](https://github.com/nemarOrg/nemar-process/pull/131)) is the runner release: runner 0.1.2, tag `nemar-runner-v0.1.2` on the same commit, signed by its release run, carrying #128 and #130; it builds no new image, and the canary keeps `$IMAGE_HEX`. That image is the dev Worker's `COMPUTE_RUNTIME_IMAGE`, and its SIF is on both workstations. |
| 6 | RG1: registry copies the new `nemar-ica` version | met | [nemar-cli#2564](https://github.com/nemarOrg/nemar-cli/pull/2564), merged (`66a6a7fe`); already on `main` (`0.10.66`). |
| 7 | S2K: staging `nemar-ica` at the new configuration | met | By the owner's ruling of 2026-11-30, S2K's run is S2I part 1 (same release, image, workstation B, width 5); S2K's install checks passed on both workstations. |
| 8 | S2S: staging `nemar-floor` on workstation A's CPU runner | met | Job `e2c99f93` (the short id of the manager's record): `finished`, 6 of 6 recordings, derivative `stored` (board row done 2026-11-29). |
| 9 | S2I part 1: staging `nemar-ica` on workstation B's GPU runner | met | Job `job_c3ae8825a0ab0557c29427c3`: `finished`, CUDA, `gpu_idle`, 6 of 6, 4000 iterations each; sampled `memory.current` 7680 MiB, `memory.peak` 7782 MiB (about 7.6 GiB); derivative `stored`. |
| 10 | S2I part 2: staging `nemar-ica` on workstation A's GPU runner | met | Job `job_3252862e6656cd465707cd09` (fixture `1.1.2`): `finished`, CUDA, 6 of 6, derivative `stored`. |
| 11 | S2D: drills with the signed runner as per-role services | met, with two lead notes | See the S2D rows below. |
| 12 | S3b: every switch path fails closed on staging without Tapis | met | [nemar-cli#2573](https://github.com/nemarOrg/nemar-cli/pull/2573), `s3b-staging-probes.md`: 13 of 13 probes fail closed, ledger unchanged. |
| 13 | SZ: both recipes sized for `nm000132` | met (on `dev`) | [nemar-cli#2572](https://github.com/nemarOrg/nemar-cli/pull/2572), merged (`f78c71f4`): `nemar-ica` `minutes` 840 and `memoryMb` 13312; `nemar-floor` `minutes` 360 and `memoryMb` 16384. |
| 14 | Q1z: `nemar-ica` registered for Zarr on a runner | met | [nemar-cli#2502](https://github.com/nemarOrg/nemar-cli/pull/2502), merged; already on `main` (`0.10.66`). |
| 15 | The `nemar-cli` release on `main` carrying Q1z, SZ, the derivative binding and #2575 (and TQ), with its green production deploy | **pending owner step 1** | `main` is `0.10.66` (`7803e4d6`). It already carries Q1z (#2502), TQ (#2501), RG1 (#2564), the S3c refusal (#2168) and the derivative binding (V1c, #2194). It does not yet carry SZ (#2572), the launcher provenance device key (#2571, without which the Worker fails a GPU job's result verification, as S2I part 1's first attempt showed), the S3b record (#2573) or the rerun change (#2575, migration 0169). |
| 16 | The production derivative token probe | met | Card V1c's owner steps, production, 2026-11-30: the owner extended the production compute token to `nemar-compute-derivatives`; the production copy probe answered ok (nothing left behind); both cross checks answered `cross_refused`. No value was printed or recorded. |
| 17 | The two newest production deployments read the release | **pending owner step 1** | Read after step 1 with `bunx cfman wrangler --account sccn deployments list -c backend/wrangler-sccn.toml`. |

S2D in detail (item 11), with runner 0.1.2 installed from its signed release on both workstations (the release run's two verify steps green; `cosign verify-blob` by hand: Verified OK), one systemd user unit per role, `doctor` yes on every required line and `limits: yes` for all four configurations:

| Drill | Job | End | Detail |
|---|---|---|---|
| 1, cancel | `job_4d3931675fa0daf381f2bf61` | `cancelled` | Dispatched with `--rerun` (#2575) on staging `0.10.67-dev4`; cancel sent 1 s after `running`, reached the runner at its next heartbeat; launcher exit 13 `stopped_for cancelled`, `scratch_discarded`, the job directory gone. |
| 2, kill | `job_de4f381de9e9e547868c616f` | `failed` `runner_lost` `lease_expired` | The runner's main process killed; no saved process alive within 60 s; record `unreported`, then failed by the sweep. |
| 3, revoke | `job_e235fc7cdd83a29d0c8f6eea` | `failed` `runner_lost` `runner_revoked` | The runner logged `runner_unknown`, stopped the job, discarded its scratch and exited 3; a new registration replaced it. |
| 4, unstarted lease, busy, paused, success | `job_66055775677d904c8705bb2b` | `finished`, `claim_attempts` 2 | See the windows below. |

- Limits and priority (drills 1 and 3, the saved process tree): the container's `memory.max` 17179869184 (16384 MiB) and `cpu.max` `400000 100000` (4 cores), the job's own numbers;
  the launcher and the recipe at nice 19 with idle input and output class; journals show `limits_probed enforced=true` and `job_started ... enforce_limits=true`;
  `systemctl --user show` prints `Nice=19` and `IOSchedulingClass=3` for every role unit.
- Drill 4's windows (2026-12-01, UTC): a hand claim at 03:45:13 left the lease to expire at 03:55:13;
  busy by memory from 03:56:32 to 03:59:35 (one `claim_skipped reason=memory` line, no claim, `claim_attempts` 1);
  paused by a `pause` entry in the reservation directory from 03:59:47 to 04:01:50 (`claim_skipped reason=paused`, `claim_attempts` 1);
  the entry removed at 04:02:08, claimed at 04:02:09, `finished` at 04:03:21 with `claim_attempts` 2.
  Deviation: the paused window was shown for workstation B's CPU service only, since its GPU service is stopped and disabled by the owner's ruling; the GPU configuration's `availability` command printed `busy reason=paused`.
- All four drill jobs: zero ledger rows, `tapis_uuid` NULL, `accounting` `none`, `executor` `runner`.
- **Lead note 1** (not a blocker): the card's check "`examined_at` NULL" reads non-NULL for drills 2 to 4, because the runner sweep writes `examined_at` when it rotates over runner rows; it is not a Tapis mechanic (`tapis_uuid` NULL, ledger 0).
- **Lead note 2** (not a blocker): drill 2's parent-death chain was masked by systemd's own kill of the unit's control group when the main process died, so that run does not prove the launcher's parent-death signal alone; no leftover process remained either way.

Also satisfied (card S3, Depends): S3a and the ADR 0118 amendment of 2026-11-14 (#2176); production without Tapis (Q6); the runner cap's rollback rule (Q27 B; production has deployed many releases that read `policy.runners`); rootless Apptainer (Q30 A); the gated runner runbook (W2, docs#139, merged 2026-11-23); L2, C2, L1 and S4 in the signed runner release.

**ADR 0118, amendment of 2026-11-14, item 4 (`--no-mount hostfs`): NOT met as written.**
The item says the first production Apptainer runner waits for the launcher to pass `--no-mount hostfs`, and the launcher at `v0.1.5` does not pass it.
On record instead: the manager read, 2026-11-30, `mount hostfs = no` in the Apptainer configuration of both workstations (Apptainer 1.5.5), so on these two hosts the flag would remove nothing.
Proceeding on that configuration is an **owner decision**, recorded before step 4 (the box at the top of section 5); an ADR 0118 amendment saying so is its clean form.
It is not one of card S3's bar items, so it does not end this document.

**TQ has landed** (#2501, already on `main`): with `COMPUTE_ENABLED` on and no Tapis credential, the production tenant sweep is quiet (no `errors=unconfigured` line every 30 minutes) while no Tapis job is live.

## 2. Owner step 1: the release and the runtime image

1. Open the release pull request from `dev` to `main` that carries #2571, #2572, #2573 and #2575 (and everything on `dev` before them).
   Merge it normally, never with an administrator's merge; do not hand-bump the version (ADR 0016).
2. Wait for its production deploy to go green.
   Migration 0169 (#2575) must be applied to the production D1 by that deploy.
3. Read the deployment list:

   ```bash
   bunx cfman wrangler --account sccn deployments list -c backend/wrangler-sccn.toml
   ```

   The two newest deployments both read `policy.runners` (every release since the epic does).
   Mark bar items 15 and 17 met with the release's version and the deploy run.
4. Set the production runtime image as a Worker secret: a digest-pinned reference of the same form as the dev Worker's, naming `sha256:$IMAGE_HEX`, typed at the prompt:

   ```bash
   bunx cfman wrangler --account sccn secret put COMPUTE_RUNTIME_IMAGE -c backend/wrangler-sccn.toml
   ```

   It is never a line of the file (`compute-switches-flag.test.ts` pins that).
   If it is ever changed, both workstations first place the new image's verified SIF in `$SCRATCH_X/sif` (card H0, step 6), because the runners never pull.

## 3. Owner step 2: the switch pull request

On a branch of the owner's own, from `dev`, open a pull request with exactly this diff, have it reviewed, merge it into `dev`, and carry it to production with the next release (merged normally).
It turns on exactly `COMPUTE_ENABLED` and `COMPUTE_RUNNERS_ENABLED` in the production `[vars]` table and nothing else:
`COMPUTE_PIPELINES_DISPATCH_ENABLED` (the daily dispatcher) and every Tapis or ACCESS secret stay absent, so runner jobs are dispatched by hand.
Staging's switches stay as dev Worker secrets (configuration B of S3a), so no `[env.dev.vars]` line is added.

Card S3 also offers Worker secrets for the production switches.
That conflicts with ADR 0118, amendment of 2026-11-14, item 6 (a production switch is set in a reviewed pull request that edits the dark-switch test, and nothing else sets one) and with `AGENTS.md`; the ADR wins, so this runbook gives the pull request only.

`backend/wrangler-sccn.toml`, in the production `[vars]` table, after `COMPUTE_DERIVATIVES_BUCKET_NAME`:

```diff
 COMPUTE_DERIVATIVES_BUCKET_NAME = "nemar-compute-derivatives"
+# Runner compute in production (ADR 0121; ADR 0118, amendment of 2026-11-14, item 2): runner jobs
+# only, with no Tapis credential in this Worker, turned on by the owner on <release date> in release
+# <version>. COMPUTE_PIPELINES_DISPATCH_ENABLED (the daily dispatcher) stays absent: runner jobs are
+# dispatched by hand. backend/test/compute-switches-flag.test.ts pins exactly these two lines.
+COMPUTE_ENABLED = "1"
+COMPUTE_RUNNERS_ENABLED = "1"
```

and the switch sentence of the secrets comment:

```diff
-# The compute switches COMPUTE_ENABLED and COMPUTE_PIPELINES_DISPATCH_ENABLED are dark: exactly "1" and
-# absent from every table of this file until the owner adds them in a reviewed change that edits
-# backend/test/compute-switches-flag.test.ts. Compute runs only in `production` and `development`.
+# The compute switches read as on only as exactly "1", and only in `production` and `development`.
+# COMPUTE_ENABLED and COMPUTE_RUNNERS_ENABLED are set in the production [vars] table above, by the
+# owner; staging's are dev Worker secrets. COMPUTE_PIPELINES_DISPATCH_ENABLED is absent from every
+# table. Any change to them edits backend/test/compute-switches-flag.test.ts in a reviewed change.
```

`backend/test/compute-switches-flag.test.ts`, the header:

```diff
- * The compute gateway's two dark switches, and where they are NOT set (epic #2005 phase A4, #2009;
- * ADR 0118 decision 8).
+ * The compute gateway's switches, and where they are set (epic #2005 phase A4, #2009;
+ * ADR 0118 decision 8 and the amendment of 2026-11-14).
  *
  * `COMPUTE_ENABLED`, `COMPUTE_PIPELINES_DISPATCH_ENABLED` and (portable compute, card DM-05)
- * `COMPUTE_RUNNERS_ENABLED` appear in no table of
- * `backend/wrangler-sccn.toml`, so the file turns compute on nowhere. The owner adds them in a
- * reviewed change after the first real job has run by hand; a line added by any other change would
- * turn compute on somewhere nobody decided it should be, and that is what this test refuses. It is
- * pinned until that change, which edits this test.
+ * `COMPUTE_RUNNERS_ENABLED`: the owner set `COMPUTE_ENABLED` and `COMPUTE_RUNNERS_ENABLED` to "1" in
+ * the production `[vars]` table of `backend/wrangler-sccn.toml` on <release date> (runner jobs only,
+ * no Tapis credential), and `COMPUTE_PIPELINES_DISPATCH_ENABLED` appears in no table. Any other line
+ * would turn compute on somewhere nobody decided it should be, and that is what this test refuses;
+ * a change to the switches edits this test in a reviewed change.
```

and the test "no switch is set in any table of the file" replaced by:

```ts
  test("only the production runner switches are set, each exactly '1'", () => {
    expect(pathsOfNames(SWITCH_NAMES, config)).toEqual([
      "vars.COMPUTE_ENABLED",
      "vars.COMPUTE_RUNNERS_ENABLED",
    ]);
    expect(config.vars?.COMPUTE_ENABLED).toBe("1");
    expect(config.vars?.COMPUTE_RUNNERS_ENABLED).toBe("1");
  });

  test("the daily dispatcher's switch is set nowhere", () => {
    expect(pathsOfNames(["COMPUTE_PIPELINES_DISPATCH_ENABLED"], config)).toEqual([]);
  });
```

`AGENTS.md`, the rule "The compute switches are the owner's" (its opening clause rewritten, the rest unchanged):

```diff
-`COMPUTE_ENABLED`, `COMPUTE_PIPELINES_DISPATCH_ENABLED` and `COMPUTE_RUNNERS_ENABLED` (registered runners; it also needs `COMPUTE_ENABLED`) are dark switches: they stay out of `backend/wrangler-sccn.toml` (`backend/test/compute-switches-flag.test.ts` fails a change that adds one),
-and only the owner adds one, in a reviewed pull request that edits that test.
+`COMPUTE_ENABLED`, `COMPUTE_PIPELINES_DISPATCH_ENABLED` and `COMPUTE_RUNNERS_ENABLED` (registered runners; it also needs `COMPUTE_ENABLED`) are the owner's switches:
+`COMPUTE_ENABLED` and `COMPUTE_RUNNERS_ENABLED` are on in production's `[vars]` from release <version> (runner jobs only, no Tapis credential), `COMPUTE_PIPELINES_DISPATCH_ENABLED` stays out of `backend/wrangler-sccn.toml`, and `backend/test/compute-switches-flag.test.ts` fails any other change;
+only the owner changes one, in a reviewed pull request that edits that test.
 Compute crons are production-only (ADR 0118).
```

**Gate before step 4**, after the switch release's deploy, with the released command-line tool, `TEST_API_URL` unset and the owner's production configuration:

```bash
env -u TEST_API_URL nemar admin compute status --json
```

shows `switches.compute_enabled` true, `switches.pipelines_dispatch_enabled` false, `tapis.configured` false,
and `runtime_image.set` true, `runtime_image.valid` true and `runtime_image.digest` `sha256:$IMAGE_HEX`.
`prerequisites.pipelines_account` must be true; if it is false, the owner creates the production pipelines service account before step 5.
`runners_enabled` is not in this answer: section 6 step 1's dry run shows it (`config.runners_enabled` true).

## 4. Owner step 3: the cap (optional)

Only after step 1's deployment list shows two releases that read `policy.runners` (ADR 0118, amendment of 2026-11-14, item 7).
Without this step the code default `RUNNERS_POLICY_DEFAULT` applies: `maxLiveJobs` `cpu` 64 and `gpu` 8.

```bash
env -u TEST_API_URL nemar admin compute policy show --json > policy-current.json
```

Write `policy-next.json` as the `.policy` object of `policy-current.json` plus `"runners": {"maxLiveJobs": {"cpu": 2, "gpu": 2}}`, nothing else changed, then:

```bash
env -u TEST_API_URL nemar admin compute policy set --file policy-next.json --note "Runner canary cap: 2 live jobs per pool"
env -u TEST_API_URL nemar admin compute policy show --json
```

## 5. Owner step 4: the production runners

> **Owner decision, recorded before this step:** proceed with the launcher at `v0.1.5`, which does not pass `--no-mount hostfs` (ADR 0118, amendment of 2026-11-14, item 4, not met as written),
> on the strength of `mount hostfs = no` in both workstations' Apptainer configuration (manager read, 2026-11-30).
> The owner records the decision (an ADR 0118 amendment is its clean form) and confirms the reading in item 3 below.

Run every workstation command under `umask 077`, as the runner's account, on A and then on B.

1. Stop staging, so the workstations' room goes to production (workstation B's staging GPU service is already stopped and disabled):

   ```bash
   systemctl --user stop nemar-runner-stg-cpu.service nemar-runner-stg-gpu.service
   ```

2. On workstation B only, hold its GPU runner off the GPU for the canary (owner, 2026-11-30: GPU work on workstation A, CPU work on workstation B):

   ```bash
   touch "$SCRATCH_B/reservations/gpu0"
   ```

3. Confirm the `hostfs` reading on both workstations: the command prints `mount hostfs = no`, or nothing (Apptainer's default is `no`); any `yes` stops the sequence.

   ```bash
   C=$(apptainer buildcfg | sed -n 's/^SYSCONFDIR=//p')
   grep -iE '^[[:space:]]*mount hostfs[[:space:]]*=' "$C/apptainer/apptainer.conf"
   ```

4. The two production roots:

   ```bash
   mkdir -p -m 0700 "$SCRATCH_X/prod-cpu" "$SCRATCH_X/prod-gpu"
   ```

5. The four registrations, with the owner's production key, from the owner's machine (card H0's table with SZ's memory and R0's cores for the GPU pool: claims are bound by capacity and every registration is one job's size):

   | Name | Workstation | Pool | Cores | Memory MB | GPUs | Scratch GB | Site |
   |---|---|---|---|---|---|---|---|
   | `prod_a_cpu` | A | cpu | 4 | 16384 | 0 | `$S_A` | `lab_a` |
   | `prod_a_gpu` | A | gpu | 6 | 13312 | 1 | `$S_A` | `lab_a` |
   | `prod_b_cpu` | B | cpu | 4 | 16384 | 0 | `$S_B` | `lab_b` |
   | `prod_b_gpu` | B | gpu | 6 | 13312 | 1 | `$S_B` | `lab_b` |

   The four were registered on 2026-12-01 with the GPU pair at 10 cores; `prod_a_gpu` and `prod_b_gpu` are registered again at 6 after the release that carries R0's cores (meanwhile a 10-core registration still claims the 6-core job).
   `register --json` answers `{ runner_id, secret }`.
   Each secret is shown once, and goes straight from the answer to its file on the workstation over standard input: never echoed, never on a command line, never saved elsewhere.
   The target directory must exist first (item 4 created it).
   For `prod_a_cpu`, on the owner's machine with `$SCRATCH_A` set locally:

   ```bash
   R=$(env -u TEST_API_URL nemar admin compute runners register prod_a_cpu --pool cpu --cores 4 --memory-mb 16384 --gpus 0 --scratch-gb "$S_A" --backend local --runtime apptainer --arch amd64 --site lab_a --trust lab --json)
   printf '%s' "$R" | jq -r .runner_id
   printf '%s' "$R" | jq -r .secret | <a shell on workstation A> "umask 077; cat > '$SCRATCH_A/prod-cpu/secret'"
   unset R
   ```

   where `<a shell on workstation A>` is however the owner reaches that workstation, running the quoted command there with the secret on its standard input.
   The outer double quotes expand `$SCRATCH_A` locally, so the workstation receives the literal path in single quotes.
   The other three are the same with the table's numbers, `prod-gpu` for a GPU registration, and `$SCRATCH_B` for workstation B; record each `runner_id`.
6. Each production configuration, copied from its staging role with only `api_base`, `root` and `secret_file` changed (everything else kept: `sif_root`, `sif_pull` false, `cosign_path`, `install_prefix`, `self_update`, `availability` with the shared reservation directory, `gpu` on the GPU role):

   ```bash
   for role in cpu gpu; do
     python3 -I -c 'import json, os, sys
   src, dst, api = sys.argv[1:4]
   c = json.load(open(src))
   root = os.path.dirname(dst)
   c.update(api_base=api, root=root, secret_file=os.path.join(root, "secret"))
   fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
   os.write(fd, (json.dumps(c, indent=2) + "\n").encode())' \
       "$SCRATCH_X/stg-$role/config.json" "$SCRATCH_X/prod-$role/config.json" "$PROD_API"
   done
   ```

7. The two role units, copied from the staging role units with only `Description=` and `--config` changed:

   ```bash
   U="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
   for role in cpu gpu; do
     sed -e "s/^Description=.*/Description=NEMAR runner (production, $role)/" \
         -e "s|--config .*\$|--config $SCRATCH_X/prod-$role/config.json|" \
         "$U/nemar-runner-stg-$role.service" > "$U/nemar-runner-prod-$role.service"
     diff "$U/nemar-runner.service" "$U/nemar-runner-prod-$role.service"
   done
   systemctl --user daemon-reload
   ```

   Each `diff` shows only the `Description=` and `ExecStart=` (`--config`) lines.
8. `doctor` for each production configuration prints yes on every required line and `limits: yes`:

   ```bash
   /usr/bin/python3 -I -S "$SCRATCH_X/install/bin/boot.py" doctor --config "$SCRATCH_X/prod-cpu/config.json"
   /usr/bin/python3 -I -S "$SCRATCH_X/install/bin/boot.py" doctor --config "$SCRATCH_X/prod-gpu/config.json"
   ```

9. Start them.
   On workstation A, only the GPU role for now (its CPU role starts in section 6, after the floor job is claimed on B):

   ```bash
   systemctl --user enable --now nemar-runner-prod-gpu.service
   ```

   On workstation B, both roles, with `gpu0` present:

   ```bash
   systemctl --user enable --now nemar-runner-prod-cpu.service nemar-runner-prod-gpu.service
   ```

   For each started unit, `systemctl --user show <unit> -p Nice -p IOSchedulingClass -p ActiveState` prints `ActiveState=active`, `Nice=19` and `IOSchedulingClass=3`.
   Workstation B's GPU runner logs `claim_skipped` for the `gpu0` reservation and claims nothing.

## 6. Owner step 5: the canary

All commands with the released command-line tool, `TEST_API_URL` unset and the owner's production configuration.
The options used here were checked against `bun run src/index.ts admin compute pipeline run --help` (and the help of `jobs record`, `derivatives sync`, `derivatives list` and `derivatives promote`) on `dev` at `b1622db8`; re-check them on the released head.

1. Dry run, no refusal, and `config.runners_enabled` true (a `zarr_source_mismatch`, `zarr_source_unverifiable` or other refusal is reported with its word and stops the sequence):

   ```bash
   env -u TEST_API_URL nemar admin compute pipeline run nemar-floor --dataset nm000132@1.1.1 --executor runner --input zarr --dry-run --json
   ```

2. Dispatch, and record the job id:

   ```bash
   env -u TEST_API_URL nemar admin compute pipeline run nemar-floor --dataset nm000132@1.1.1 --executor runner --input zarr --json
   ```

3. Poll until `finished` (the deadline is 360 minutes; SZ's measurement puts the job near two hours):

   ```bash
   env -u TEST_API_URL nemar admin compute jobs record <job> --json
   ```

   Then the record shows `executor` `runner`, `accounting` `none`, `charged_milli` 0, `image_digest` `sha256:$IMAGE_HEX`, and `ledger` empty.
4. Once the record's `runner_id` equals the `runner_id` recorded for `prod_b_cpu` in section 5 (the record shows ids, not names), start workstation A's CPU role, on workstation A:

   ```bash
   systemctl --user enable --now nemar-runner-prod-cpu.service
   ```

5. The same dry run, dispatch and record checks for `nemar-ica` (deadline 840 minutes; SZ's measurement puts it near nine hours on workstation A's GPU):

   ```bash
   env -u TEST_API_URL nemar admin compute pipeline run nemar-ica --dataset nm000132@1.1.1 --executor runner --input zarr --dry-run --json
   env -u TEST_API_URL nemar admin compute pipeline run nemar-ica --dataset nm000132@1.1.1 --executor runner --input zarr --json
   env -u TEST_API_URL nemar admin compute jobs record <job> --json
   ```

6. The derivative store: a 240-recording product is thousands of objects and one pass copies at most 150, so repeat the pass until both rows are `stored`:

   ```bash
   env -u TEST_API_URL nemar admin compute derivatives sync --max-objects 150 --json
   env -u TEST_API_URL nemar admin compute derivatives list --dataset nm000132 --json
   ```

   A row ends `failed` after five failed passes in a row (a copy the token cannot make); it is not retried, and it stops the sequence.
7. Optional: `env -u TEST_API_URL nemar admin compute derivatives promote <key>` raises a row to `catalog`.
   `published` is the owner's alone and mints nothing by itself.

A job dispatched while the workstations are busy waits `created` until one is idle: that is expected, not a stop.

## 7. Acceptance and stop

The canary passes when both jobs are `finished`, no job ended `runner_lost`, the ledger holds zero rows for either job, and both derivatives are `stored`.

Stop the sequence on any `runner_lost`, any ledger row for a runner job, or any refusal the dataset does not explain.
Recovery, in order:

1. On both workstations:

   ```bash
   systemctl --user disable --now nemar-runner-prod-cpu.service nemar-runner-prod-gpu.service
   rm -f "$SCRATCH_X/prod-cpu/secret" "$SCRATCH_X/prod-gpu/secret"
   ```

2. Revoke the four production registrations: `env -u TEST_API_URL nemar admin compute runners revoke <runner_id>` for each recorded `runner_id`.
3. Revert the switch change through a release: a reviewed pull request that edits the test again, merged normally.
4. Only when the Worker is rolled back below a release that reads the `runners` policy key while a cap from step 3 is stored:
   the recovery of ADR 0118's P2 amendment (2026-11-10, #2121, item 7), a policy version written without the key by that Worker's own `policy set`.
   Any other rollback needs no policy change.

After the canary, in either case: remove `gpu0` from workstation B's reservation directory, and start the staging role units again if wanted (workstation B's staging GPU unit stays stopped and disabled by the owner's ruling).

## 8. The shared machines

For the people who share the two workstations, in plain words:

- Each workstation runs two NEMAR runners, one for CPU work and one for GPU work.
  A CPU job takes at most 4 cores and 16 GiB of memory; a GPU job takes at most 6 cores, 13 GiB of memory and the one GPU.
  Each runner runs one job at a time.
- They run at the lowest CPU and disk priority, and they start a job only when the machine is idle:
  enough free memory, and on workstation A a low load.
  They never stop or slow a job someone has already started; a running NEMAR job finishes or is cancelled.
- To stop both runners on a workstation from taking new work, create a file named `pause` in that workstation's runner reservation directory (`touch`); to keep the GPU runner off the GPU only, create `gpu0`.
  Remove the file when done.
  During the canary, workstation B's GPU stays reserved this way, for the people who use it.
- Workstation A also runs NEMAR's Zarr conversion; the runners there keep 16 GiB of memory and half the CPUs free for it and for people.
- Questions go to the owner.
  The gated runner runbook's etiquette section (W2) has the longer version.
