/**
 * An OpenNeuro mirror passes the import tree gate after content recovery (ADR 0164, #2868), driven
 * through `finalizeImport`, the gate's caller, and through the Worker's own routes.
 *
 * Real throughout, in a child process because a failing finalize ends with `process.exit(1)`:
 *  - each dataset is a real git-annex repository with two annexed keys, pushed to a local bare
 *    origin (the child's git config rewrites `https://github.com/nemarDatasets/` to it), with
 *    `nemar-s3` recorded at the S3 stand-in, as in `import-finalize-gate.test.ts`;
 *  - the bucket is the S3 stand-in, read by the real `aws` and by git-annex;
 *  - the recovery report is recorded by the Worker's real `POST /admin/imports/:id/recovery-report`
 *    from the body the CLI builds (`recoveryReportBody`), read back by finalize through the real
 *    GET, and finalize's data check lands in the real import-state callback, all over bun:sqlite
 *    with every migration applied. The approval's data gate (`importDataUnverified`) then reads
 *    the row finalize left.
 * The rest of the API finalize calls (dataset status, CI deploy, reindex, publication request) is
 * a loopback stand-in that answers as the Worker does. Nothing reaches GitHub, AWS or a NEMAR API.
 *
 * What is NOT run here: the recovery itself. `recoverDatasetContent` strips an S3 endpoint
 * override by design, so it cannot be pointed at a stand-in; the outcome a run returns is written
 * out below in its own type, with the keys of the real tree.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { which } from "bun";
import { Hono } from "hono";
import { adminRoutes } from "../backend/src/routes/admin";
import webhooks from "../backend/src/routes/webhooks";
import { importDataUnverified } from "../backend/src/services/import-release";
import { hashApiKey } from "../backend/src/services/token";
import { freshDb, realD1 } from "../backend/test/helpers/d1";
import { keySetDigest, recoveryReportBody } from "../src/lib/content-recovery-report";
import type { DatasetRecoveryOutcome } from "../src/lib/fleet-content-recovery";
import { listAnnexedKeys } from "../src/lib/git-annex/transfer";
import { DATA_AVAILABILITY_MARKER } from "../src/lib/import-finalize-gate";
import type { ImportManifest, ImportManifestItem } from "../src/lib/s3-server-copy";
import { makeScratch, run } from "./helpers/annex-repo";
import { TEST_GIT_IDENTITY, useTestGitIdentity } from "./helpers/git-identity";
import { toolOrFail } from "./scrub/helpers/require-tools";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const REGION = "us-east-2";
const WEBHOOK_TOKEN = "mirror-recovery-webhook-token";
const ADMIN_KEY = "mirror-recovery-importer-key-0123456789abcdef0123456789";

const awsInstalled = toolOrFail("aws", which("aws") !== null);

async function ok(cmd: string[], cwd: string, stdin?: string): Promise<string> {
  const r = await run(cmd, cwd, stdin === undefined ? {} : { stdin });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

interface Fixture {
  id: string;
  source: string;
  origin: string;
  prefix: string;
  remoteUuid: string;
  /** The two annexed keys of the tree: `first` is 150 bytes, `second` 250. */
  first: string;
  second: string;
}

describe.skipIf(!awsInstalled)("finalizeImport and a mirror's gap after content recovery", () => {
  let root: { root: string; cleanup: () => void };
  let restore: () => void;
  let stand: S3Standin;
  let api: ReturnType<typeof Bun.serve>;
  let db: Database;
  let worker: Hono;
  let childEnv: Record<string, string>;
  let origins: string;
  /** Tests only: the status the report's GET answers with, to stand for a failed read. */
  let reportReadStatus = 200;

  const workerEnv = () =>
    ({ DB: realD1(db), NEMAR_WEBHOOK_TOKEN: WEBHOOK_TOKEN, ENVIRONMENT: "test" }) as never;
  const workerCtx = { waitUntil() {}, passThroughOnException() {} } as never;

  beforeAll(async () => {
    restore = useTestGitIdentity();
    root = makeScratch("finalize-mirror-recovery");
    stand = startS3Standin({ region: REGION });
    db = freshDb();
    db.run(
      `INSERT INTO users (username, email, password_hash, status, role, email_verified)
       VALUES ('nemaradmin', 'nemaradmin@example.org', 'x', 'approved', 'admin', 1)`,
    );
    db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (1, ?, ?)").run(
      await hashApiKey(ADMIN_KEY),
      ADMIN_KEY.slice(0, 8),
    );
    worker = new Hono();
    worker.route("/admin", adminRoutes);
    worker.route("/webhooks", webhooks);

    api = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const route = `${req.method} ${path}`;
        // The Worker's own routes, for real.
        if (/^\/admin\/imports\/[^/]+\/recovery-report$/.test(path)) {
          if (req.method === "GET" && reportReadStatus !== 200) {
            return Response.json({ error: "Internal Server Error" }, { status: reportReadStatus });
          }
          return worker.fetch(req, workerEnv(), workerCtx);
        }
        if (route === "POST /webhooks/import-state") {
          return worker.fetch(req, workerEnv(), workerCtx);
        }
        const id = /\/(on\d{6})(\/|$)/.exec(path)?.[1] ?? "";
        switch (route) {
          case `GET /datasets/${id}`:
            return Response.json({
              dataset: { dataset_id: id, status: "active", visibility: "private" },
            });
          case `POST /admin/datasets/${id}/ci`:
            return Response.json({ message: "deployed", dataset_id: id });
          case `GET /datasets/${id}/ci/status`:
            return Response.json({ bids_validation: { present: true, status: "success" } });
          case `POST /datasets/${id}/publish/request`:
            return Response.json({
              message: "Publication request submitted",
              dataset_id: id,
              status: "requested",
            });
          case `POST /admin/datasets/${id}/reindex`:
            return Response.json({
              enrichment: { status: "ok" },
              sync: { metadata_columns_written: true },
            });
          default:
            return Response.json(
              { error: "Not Found", message: `Route ${route} not found` },
              { status: 404 },
            );
        }
      },
    });

    const home = join(root.root, "aws-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config"), "[profile finalize-mirror]\nregion = us-east-2\n");
    writeFileSync(join(home, "credentials"), "");
    origins = join(root.root, "origins");
    mkdirSync(origins, { recursive: true });
    const gitconfig = join(root.root, "gitconfig");
    writeFileSync(
      gitconfig,
      // git-annex refuses a loopback address for a special remote unless it is allowed. No guessed
      // identity, as on a CI runner: the child gets TEST_GIT_IDENTITY or git-annex init fails.
      `[url "file://${origins}/"]\n\tinsteadOf = https://github.com/nemarDatasets/\n[init]\n\tdefaultBranch = main\n[annex "security"]\n\tallowed-ip-addresses = 127.0.0.1\n[user]\n\tuseConfigOnly = true\n`,
    );
    const configDir = join(root.root, "nemar-config");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        activeAccount: "importer",
        accounts: { importer: { apiKey: ADMIN_KEY, apiUrl: `http://127.0.0.1:${api.port}` } },
      }),
    );
    childEnv = {
      ...TEST_GIT_IDENTITY,
      HOME: home,
      AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000001",
      AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForFinalizeMirror",
      AWS_CONFIG_FILE: join(home, "config"),
      AWS_SHARED_CREDENTIALS_FILE: join(home, "credentials"),
      AWS_EC2_METADATA_DISABLED: "true",
      AWS_MAX_ATTEMPTS: "1",
      AWS_ENDPOINT_URL_S3: stand.url,
      NEMAR_TEST_S3_ENDPOINT: stand.url,
      AWS_PROFILE: "finalize-mirror",
      GH_TOKEN: "dummy-token-for-a-local-origin",
      GIT_ALLOW_PROTOCOL: "file",
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: "1",
      NEMAR_CONFIG_DIR: configDir,
      TEST_API_URL: `http://127.0.0.1:${api.port}`,
      NEMAR_WEBHOOK_TOKEN: WEBHOOK_TOKEN,
    };
  }, 120_000);

  afterAll(() => {
    api?.stop(true);
    stand?.stop();
    restore?.();
    root?.cleanup();
  });

  /**
   * A mirror as prepare and a copy left it: two annexed keys in the tree, `nemar-s3` recorded in
   * the branch, the dataset and its import job in D1, and in the bucket only the keys of `present`.
   */
  async function mirror(
    id: string,
    present: Array<"first" | "second">,
    secondWasUploaded = false,
  ): Promise<Fixture> {
    const prefix = `${id}/objects/`;
    const work = join(root.root, `work-${id}`);
    mkdirSync(join(work, "sub-01", "eeg"), { recursive: true });
    await ok(["git", "init", "-q", "-b", "main"], work);
    await ok(["git", "annex", "init", "-q", "prepare"], work);
    writeFileSync(join(work, "dataset_description.json"), `{"Name": "${id}"}\n`);
    // The id is in the bytes, so every fixture has its own keys.
    writeFileSync(join(work, "sub-01/eeg/first.edf"), Buffer.alloc(150, id));
    writeFileSync(join(work, "sub-01/eeg/second.edf"), Buffer.alloc(250, `${id}-second`));
    await ok(["git", "-c", "annex.largefiles=include=*.edf", "annex", "add", "-q", "."], work);
    await ok(["git", "commit", "-qm", "prepared"], work);
    const keys = await listAnnexedKeys(work);
    const first = keys.get("sub-01/eeg/first.edf") as string;
    const second = keys.get("sub-01/eeg/second.edf") as string;
    const remoteUuid = crypto.randomUUID();
    const blob = (
      await ok(
        ["git", "hash-object", "-w", "--stdin"],
        work,
        `${remoteUuid} bucket=nemar datacenter=us-east-2 encryption=none fileprefix=${prefix} host=127.0.0.1 name=nemar-s3 port=${new URL(stand.url).port} protocol=http requeststyle=path signature=v4 type=S3 timestamp=1790000000s\n`,
      )
    ).trim();
    const env = { GIT_INDEX_FILE: join(root.root, `annex-index-${id}`) };
    const inIndex = async (cmd: string[]) => {
      const r = await run(cmd, work, { env });
      if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
      return r.stdout.trim();
    };
    await inIndex(["git", "read-tree", "refs/heads/git-annex"]);
    await inIndex(["git", "update-index", "--add", "--cacheinfo", `100644,${blob},remote.log`]);
    const tree = await inIndex(["git", "write-tree"]);
    const commit = await inIndex([
      "git",
      "commit-tree",
      tree,
      "-p",
      "refs/heads/git-annex",
      "-m",
      "nemar-s3",
    ]);
    await ok(["git", "update-ref", "refs/heads/git-annex", commit], work);
    if (secondWasUploaded) {
      await ok(["git", "annex", "setpresentkey", second, remoteUuid, "1"], work);
      await ok(["git", "annex", "merge"], work);
    }
    const origin = join(origins, `${id}.git`);
    await ok(["git", "init", "-q", "--bare", "-b", "main", origin], root.root);
    await ok(["git", "push", "-q", origin, "main", "git-annex"], work);
    await ok(["git", "annex", "init", "-q", "origin"], origin);

    if (present.includes("first"))
      stand.putObject("nemar", `${prefix}${first}`, new Uint8Array(150));
    if (present.includes("second")) {
      stand.putObject("nemar", `${prefix}${second}`, new Uint8Array(250));
    }
    stand.putObject("nemar", `${prefix}annex-uuid`, new TextEncoder().encode(`${remoteUuid}\n`));

    const source = `ds${id.slice(2)}`;
    db.run(
      `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox,
                             github_repo, source)
       VALUES (?, 'A mirrored dataset', 1, 'active', 'private', 0, ?, 'openneuro')`,
      [id, `nemarDatasets/${id}`],
    );
    db.run(
      `INSERT INTO import_jobs (dataset_id, source, source_id, stage, status, attempt_started_at)
       VALUES (?, 'openneuro', ?, 'finalize', 'finalizing', datetime('now', '-1 hour'))`,
      [id, source],
    );
    return { id, source, origin, prefix, remoteUuid, first, second };
  }

  /** What an applied recovery run returns for the dataset: each missing key and its verdict. */
  function outcomeOf(
    fx: Fixture,
    keys: Array<{ key: string; size: number; action: "unrecoverable" | "failed" | "recovered" }>,
    /** The tree the run measured, when it is not this fixture's. */
    tree?: { count: number; digest: string },
  ): DatasetRecoveryOutcome {
    const count = (action: string) => keys.filter((k) => k.action === action).length;
    const bytes = (action: string) =>
      keys.filter((k) => k.action === action).reduce((n, k) => n + k.size, 0);
    return {
      datasetId: fx.id,
      action: count("failed") > 0 ? "failed" : "unrecoverable",
      measured: true,
      missing: keys.length,
      missingBytes: keys.reduce((n, k) => n + k.size, 0),
      recovered: count("recovered"),
      recoveredBytes: bytes("recovered"),
      unrecoverable: count("unrecoverable"),
      unrecoverableBytes: bytes("unrecoverable"),
      failed: count("failed"),
      tree: tree ?? { count: 2, digest: keySetDigest([fx.first, fx.second]) },
      keys: keys.map((k) => ({
        ...k,
        ...(k.action === "failed" ? { detail: "the source could not be probed (timed out)" } : {}),
      })),
    };
  }

  /** Record a recovery run's report through the Worker's route, as the command does. */
  async function recordReport(outcome: DatasetRecoveryOutcome, applied = true): Promise<number> {
    const body = recoveryReportBody(outcome, applied);
    if (body === null) return 0;
    const res = await worker.request(
      `/admin/imports/${outcome.datasetId}/recovery-report`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      workerEnv(),
      workerCtx,
    );
    return res.status;
  }

  const item = (fx: Fixture, key: string, origin?: "local"): ImportManifestItem => ({
    key,
    sourceUrl: null,
    source: null,
    destUri: `s3://nemar/${fx.prefix}${key}`,
    ...(origin ? { origin } : {}),
  });

  async function finalize(fx: Fixture, items: ImportManifestItem[], path = process.env.PATH ?? "") {
    const manifest: ImportManifest = {
      openneuroId: fx.source,
      nemarId: fx.id,
      nemarUuid: fx.remoteUuid,
      items,
      // A scrub record, so the importer files no hold of its own on the request (ADR 0089).
      privacy: { version: 1, historyHoldsOriginals: false },
    };
    const script = join(root.root, `finalize-${fx.id}.ts`);
    writeFileSync(
      script,
      [
        `import { finalizeImport } from ${JSON.stringify(join(import.meta.dir, "../src/lib/import-openneuro.ts"))};`,
        `const d = await finalizeImport(${JSON.stringify(fx.source)}, { workDir: process.env.FINALIZE_WORKDIR, trustUpstream: true, s3TestEndpoint: process.env.NEMAR_TEST_S3_ENDPOINT }, JSON.parse(process.env.FINALIZE_MANIFEST));`,
        "console.log(`FINALIZE-RETURNED ${JSON.stringify(d)}`);",
        "",
      ].join("\n"),
    );
    const child = Bun.spawn(["bun", "run", script], {
      env: {
        PATH: path,
        TMPDIR: root.root,
        ...childEnv,
        FINALIZE_WORKDIR: mkdtempSync(join(root.root, "finalize-work-")),
        FINALIZE_MANIFEST: JSON.stringify(manifest),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, all: `${out}\n${err}` };
  }

  const job = (id: string) =>
    db
      .query(
        "SELECT data_verified_commit, data_verified_keys, data_keys_missing, data_missing_digest, data_tree_digest FROM import_jobs WHERE dataset_id = ?",
      )
      .get(id) as {
      data_verified_commit: string | null;
      data_verified_keys: number | null;
      data_keys_missing: number | null;
      data_missing_digest: string | null;
      data_tree_digest: string | null;
    };

  /** The keys origin's git-annex branch records present at `nemar-s3`. */
  async function registeredAtOrigin(fx: Fixture): Promise<string[]> {
    const out: string[] = [];
    for (const key of [fx.first, fx.second]) {
      const paths = (
        await ok(["git", "ls-tree", "-r", "--name-only", "refs/heads/git-annex"], fx.origin)
      )
        .split("\n")
        .filter((p) => p.endsWith(`/${key}.log`));
      for (const p of paths) {
        const log = await ok(["git", "show", `refs/heads/git-annex:${p}`], fx.origin);
        if (new RegExp(` 1 ${fx.remoteUuid}$`, "m").test(log)) out.push(key);
      }
    }
    return out;
  }

  /** Nothing of the run reached the origin's git-annex branch or the job's data check. */
  async function expectRefused(
    fx: Fixture,
    run: { code: number; all: string },
    before: string,
    words: string,
  ) {
    expect(run.code, run.all).toBe(1);
    expect(run.all).toContain(words);
    expect(run.all).not.toContain("Registered");
    expect(run.all).not.toContain("FINALIZE-RETURNED");
    expect((await ok(["git", "rev-parse", "refs/heads/git-annex"], fx.origin)).trim()).toBe(before);
    expect(job(fx.id).data_verified_commit).toBeNull();
  }
  const annexHead = async (fx: Fixture) =>
    (await ok(["git", "rev-parse", "refs/heads/git-annex"], fx.origin)).trim();

  test("a mirror's unsourced key is recorded as a gap after removing the stale local claim", async () => {
    const fx = await mirror("on099981", ["first"]);
    expect(
      await recordReport(outcomeOf(fx, [{ key: fx.second, size: 250, action: "unrecoverable" }])),
    ).toBe(200);
    const before = await annexHead(fx);
    const legacy = await finalize(fx, [item(fx, fx.first), item(fx, fx.second, "local")]);
    await expectRefused(fx, legacy, before, "no source ever served it");
    expect(legacy.all).not.toContain("re-run PREPARE");

    // A fresh prepare leaves the unsourced key to the tree check.
    const run = await finalize(fx, [item(fx, fx.first)]);
    expect(run.code, run.all).toBe(0);
    expect(run.all).toContain(
      'FINALIZE-RETURNED {"outcome":"requested","requestStatus":"requested"}',
    );
    expect(run.all).toContain(
      `50.0% of data keys available: 1 of 2 annexed key(s) have no object in s3://nemar/${fx.prefix},`,
    );
    expect(run.all).toContain("Registering the 1 key(s) that have an object");
    expect(run.all).toContain(
      "Availability: 50.0% of data keys (1 of 2 present; 1 reported unrecoverable from the source by content recovery, ADR 0164).",
    );
    // Only the key the bucket backs is advertised; the missing one is not.
    expect(await registeredAtOrigin(fx)).toEqual([fx.first]);
    // The Worker's callback recorded the check and the availability it found.
    const row = job(fx.id);
    expect(row.data_verified_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(row.data_verified_keys).toBe(1);
    expect(row.data_keys_missing).toBe(1);
    expect(row.data_missing_digest).toBe(keySetDigest([fx.second]));
    expect(row.data_tree_digest).toBe(keySetDigest([fx.first, fx.second]));
    // And the approval's data gate, reading that row, does not refuse the mirror.
    expect(await importDataUnverified(realD1(db), fx.id)).toBe(false);
  }, 240_000);

  test("a mirror whose recovery has not run is refused, and so is one with only a read-only run", async () => {
    const fx = await mirror("on099982", ["first"]);
    const before = await annexHead(fx);
    const items = [item(fx, fx.first), item(fx, fx.second)];
    const MANIFEST_LINE =
      "1 of 2 objects missing or wrong size at the destination. 1 copied from upstream: re-run the copy phase";
    await expectRefused(fx, await finalize(fx, items), before, MANIFEST_LINE);

    // A read-only run records nothing, whatever it found: the gate still sees no recovery.
    const dryRun = outcomeOf(fx, [{ key: fx.second, size: 250, action: "unrecoverable" }]);
    expect(recoveryReportBody(dryRun, false)).toBeNull();
    expect(await recordReport(dryRun, false)).toBe(0);
    await expectRefused(fx, await finalize(fx, items), before, MANIFEST_LINE);

    // With the manifest whole (a copy phase that never knew the key), the tree gate is what refuses.
    const treeOnly = await finalize(fx, [item(fx, fx.first)]);
    await expectRefused(
      fx,
      treeOnly,
      before,
      `${DATA_AVAILABILITY_MARKER} 50.0% of data keys available.`,
    );
    expect(treeOnly.all).toContain("No content recovery is recorded for it");
  }, 480_000);

  test("a key whose recovery failed is not a key the source lacks: the mirror is refused", async () => {
    const fx = await mirror("on099983", []);
    const before = await annexHead(fx);
    // Recovery ran with --apply: one key refused by the source, the other a failed read.
    expect(
      await recordReport(
        outcomeOf(fx, [
          { key: fx.first, size: 150, action: "unrecoverable" },
          { key: fx.second, size: 250, action: "failed" },
        ]),
      ),
    ).toBe(200);
    const run = await finalize(fx, [item(fx, fx.first), item(fx, fx.second)]);
    expect(run.code, run.all).toBe(1);
    expect(run.all).toContain(`${DATA_AVAILABILITY_MARKER} 0.0% of data keys available.`);
    expect(run.all).toContain(
      "reported 1 key(s) unrecoverable in a tree of 2, which is not this set of 2 in this tree of 2",
    );
    expect(await annexHead(fx)).toBe(before);
    expect(job(fx.id).data_verified_commit).toBeNull();
  }, 240_000);

  test("a recovery of an earlier snapshot's tree does not cover this one", async () => {
    const fx = await mirror("on099987", ["first"]);
    const before = await annexHead(fx);
    // The same key reported unrecoverable, when the tree named another key beside it.
    const earlier = [
      fx.second,
      "SHA256E-s150--0000000000000000000000000000000000000000000000000000000000000000.edf",
    ];
    expect(
      await recordReport(
        outcomeOf(fx, [{ key: fx.second, size: 250, action: "unrecoverable" }], {
          count: 2,
          digest: keySetDigest(earlier),
        }),
      ),
    ).toBe(200);
    const run = await finalize(fx, [item(fx, fx.first)]);
    await expectRefused(
      fx,
      run,
      before,
      `${DATA_AVAILABILITY_MARKER} 50.0% of data keys available.`,
    );
    expect(run.all).toContain("in a tree of 2, which is not this set of 1 in this tree of 2");
  }, 240_000);

  test("a report that cannot be read lets nothing through, and the refusal keeps the gate's line", async () => {
    const fx = await mirror("on099984", ["first"]);
    const before = await annexHead(fx);
    expect(
      await recordReport(outcomeOf(fx, [{ key: fx.second, size: 250, action: "unrecoverable" }])),
    ).toBe(200);
    reportReadStatus = 500;
    try {
      const run = await finalize(fx, [item(fx, fx.first)]);
      await expectRefused(
        fx,
        run,
        before,
        `${DATA_AVAILABILITY_MARKER} 50.0% of data keys available.`,
      );
      expect(run.all).toContain(`The content-recovery report of ${fx.id} could not be read`);
    } finally {
      reportReadStatus = 200;
    }
  }, 240_000);

  test("a missing object prepare uploaded from its clone is refused even with a covering report", async () => {
    const fx = await mirror("on099985", ["first"], true);
    const before = await annexHead(fx);
    expect(await registeredAtOrigin(fx)).toEqual([fx.second]);
    expect(
      await recordReport(outcomeOf(fx, [{ key: fx.second, size: 250, action: "unrecoverable" }])),
    ).toBe(200);
    const run = await finalize(fx, [item(fx, fx.first), item(fx, fx.second, "local")]);
    expect(run.code, run.all).toBe(1);
    expect(run.all).toContain(
      "1 recorded at nemar-s3: NEMAR uploaded or copied it and the bucket no longer holds it: re-run PREPARE, not copy",
    );
    expect(await annexHead(fx)).toBe(before);
    expect(job(fx.id).data_verified_commit).toBeNull();
  }, 240_000);

  test("a location log finalize cannot read refuses before anything is verified or registered", async () => {
    const fx = await mirror("on099988", ["first"], true);
    const before = await annexHead(fx);
    // git-annex itself, except that the location-log read fails as a broken git-annex branch would.
    const realAnnex = which("git-annex");
    if (!realAnnex) throw new Error("git-annex is not on PATH");
    const bin = join(root.root, "failing-location-log-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "git-annex"),
      `#!/bin/sh\nif [ "$1" = find ]; then for a in "$@"; do if [ "$a" = --in ]; then echo "git-annex: location log unreadable" >&2; exit 1; fi; done; fi\nexec ${JSON.stringify(realAnnex)} "$@"\n`,
      { mode: 0o755 },
    );
    const run = await finalize(
      fx,
      [item(fx, fx.first), item(fx, fx.second, "local")],
      `${bin}:${process.env.PATH ?? ""}`,
    );
    await expectRefused(
      fx,
      run,
      before,
      "Could not read the NEMAR location log of the finalize clone: refusing to verify the items the manifest claims as NEMAR's without it",
    );
    expect(run.all).not.toContain("location log unreadable");
    expect(run.all).not.toContain("objects missing or wrong size");
  }, 240_000);

  test("a mirror with no data present registers at 0% and is marked as holding no data", async () => {
    const fx = await mirror("on099986", []);
    expect(
      await recordReport(
        outcomeOf(fx, [
          { key: fx.first, size: 150, action: "unrecoverable" },
          { key: fx.second, size: 250, action: "unrecoverable" },
        ]),
      ),
    ).toBe(200);
    const run = await finalize(fx, [item(fx, fx.first), item(fx, fx.second)]);
    expect(run.code, run.all).toBe(0);
    expect(run.all).toContain("0.0% of data keys available: 2 of 2 annexed key(s) have no object");
    expect(run.all).toContain(
      "Availability: 0.0% of data keys (0 of 2 present; 2 reported unrecoverable from the source by content recovery, ADR 0164). No data is available from the source.",
    );
    expect(run.all).toContain(
      'FINALIZE-RETURNED {"outcome":"requested","requestStatus":"requested"}',
    );
    // No key is advertised.
    expect(await registeredAtOrigin(fx)).toEqual([]);
    const row = job(fx.id);
    expect(row.data_verified_keys).toBe(0);
    expect(row.data_keys_missing).toBe(2);
    expect(row.data_missing_digest).toBe(keySetDigest([fx.first, fx.second]));
    expect(await importDataUnverified(realD1(db), fx.id)).toBe(false);
  }, 240_000);
});
