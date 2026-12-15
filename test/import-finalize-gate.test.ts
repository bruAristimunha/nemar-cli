/**
 * The finalize publish gate (`src/lib/import-finalize-gate.ts`), extracted from `finalizeImport` so
 * an upstream re-pull's register step (ADR 0111) runs the same three steps.
 *
 * Real throughout: the tree is a real git-annex repository (three sized keys and one `URL--` key
 * that declares no size), the remote is git-annex's `directory` remote, and the listing the gate
 * compares the tree with is read from the S3 stand-in by the real `aws` through
 * `listExistingObjects`, the call finalize makes. The texts are pinned word for word, because the
 * Worker classifies them and files the import-failure tracker from them.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { which } from "bun";
import {
  IMPORT_DATA_UNAVAILABLE_MARKER_FOR_CLASSIFY,
  classifyImportFailure,
} from "../backend/src/services/import-failure-cause";
import type { ContentRecoveryReport } from "../shared/content-recovery-report";
import { keySetDigest } from "../src/lib/content-recovery-report";
import { listAnnexedKeys } from "../src/lib/git-annex/transfer";
import {
  DATA_AVAILABILITY_MARKER,
  manifestGapCovered,
  missingKeySetOf,
  registerTreeKeys,
  treeGate,
  verifyManifestObjects,
} from "../src/lib/import-finalize-gate";
import { DATA_AVAILABILITY_MARKER as REEXPORTED } from "../src/lib/import-openneuro";
import {
  type ImportManifest,
  type ImportManifestItem,
  listExistingObjects,
} from "../src/lib/s3-server-copy";
import { initDirectoryRemote, makeScratch, run } from "./helpers/annex-repo";
import { useTestGitIdentity } from "./helpers/git-identity";
import { toolOrFail } from "./scrub/helpers/require-tools";
import { type S3Standin, startS3Standin } from "./scrub/helpers/s3-standin";

const ID = "on099999";
const BUCKET = "nemar";
const REGION = "us-east-2";
const PREFIX = `${ID}/objects/`;
const URL_KEY = "URL--https&c%%example.com%x.bin";

const awsInstalled = toolOrFail("aws", which("aws") !== null);

const scratch = makeScratch("finalize-gate");
let restoreIdentity: () => void;
let standin: S3Standin;
let awsEnv: Record<string, string>;
let repo: string;
let uuid: string;
let keys: { a: string; b: string; c: string };
let treeKeys: Set<string>;

async function ok(cmd: string[], cwd: string, stdin?: string): Promise<string> {
  const r = await run(cmd, cwd, stdin === undefined ? {} : { stdin });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** The listing finalize reads, with the stand-in as the endpoint and nothing of the host's AWS setup. */
async function listing(): Promise<Map<string, number>> {
  const saved = Object.keys(awsEnv).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, awsEnv);
  try {
    return await listExistingObjects(BUCKET, PREFIX, REGION);
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  }
}

function put(key: string, bytes: number): void {
  standin.putObject(BUCKET, `${PREFIX}${key}`, new Uint8Array(bytes));
}

const item = (key: string, origin?: "local"): ImportManifestItem => ({
  key,
  sourceUrl: null,
  source: null,
  destUri: `s3://${BUCKET}/${PREFIX}${key}`,
  ...(origin ? { origin } : {}),
});

describe.skipIf(!awsInstalled)("the finalize publish gate", () => {
  beforeAll(async () => {
    restoreIdentity = useTestGitIdentity();
    standin = startS3Standin({ region: REGION });
    const home = join(scratch.root, "aws-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config"), "[profile finalize-gate-test]\nregion = us-east-2\n");
    writeFileSync(join(home, "credentials"), "");
    awsEnv = {
      HOME: home,
      AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000001",
      AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForFinalizeGateTest",
      AWS_CONFIG_FILE: join(home, "config"),
      AWS_SHARED_CREDENTIALS_FILE: join(home, "credentials"),
      AWS_EC2_METADATA_DISABLED: "true",
      AWS_MAX_ATTEMPTS: "1",
      AWS_ENDPOINT_URL_S3: standin.url,
      AWS_PROFILE: "finalize-gate-test",
    };

    repo = join(scratch.root, ID);
    mkdirSync(repo, { recursive: true });
    await ok(["git", "init", "-q", "-b", "main"], repo);
    await ok(["git", "annex", "init", "-q", "finalize-gate"], repo);
    for (const [path, size] of [
      ["sub-01/eeg/a.edf", 100],
      ["sub-01/eeg/b.edf", 200],
      ["sub-01/eeg/c.set", 300],
    ] as const) {
      mkdirSync(join(repo, "sub-01/eeg"), { recursive: true });
      writeFileSync(join(repo, path), Buffer.alloc(size, path.length + size));
    }
    await ok(["git", "-c", "annex.largefiles=anything", "annex", "add", "-q", "."], repo);
    await ok(["git", "annex", "fromkey", "--force", URL_KEY, "web/x.bin"], repo);
    await ok(["git", "commit", "-qm", "tree"], repo);
    await initDirectoryRemote(scratch.root, repo, "nemar-s3");
    uuid = (await ok(["git", "config", "remote.nemar-s3.annex-uuid"], repo)).trim();
    const byPath = await listAnnexedKeys(repo);
    keys = {
      a: byPath.get("sub-01/eeg/a.edf") as string,
      b: byPath.get("sub-01/eeg/b.edf") as string,
      c: byPath.get("sub-01/eeg/c.set") as string,
    };
    treeKeys = new Set(byPath.values());
  }, 120_000);

  afterAll(() => {
    standin?.stop();
    restoreIdentity?.();
    scratch.cleanup();
  });

  test("the marker finalize prints is the gate's, and the Worker's copy agrees", () => {
    expect(REEXPORTED).toBe(DATA_AVAILABILITY_MARKER);
    expect(IMPORT_DATA_UNAVAILABLE_MARKER_FOR_CLASSIFY).toBe(DATA_AVAILABILITY_MARKER);
  });

  test("a missing object and one of the wrong size are both missing, with the remedy split by origin", async () => {
    put(keys.a, 100);
    put(keys.b, 10);
    const existing = await listing();
    const verified = verifyManifestObjects(
      [item(keys.a), item(keys.b), item(keys.c, "local")],
      existing,
    );
    expect(verified.missing.map((m) => m.key)).toEqual([keys.b, keys.c]);
    expect(verified.missingUpstream).toBe(1);
    expect(verified.missingLocal).toBe(1);
    expect(verified.message).toBe(
      "2 of 3 objects missing or wrong size at the destination. 1 copied from upstream: re-run the copy phase (a shard likely failed or was cancelled); 1 uploaded by prepare from the clone: re-run PREPARE, not copy -- the copy phase skips these keys by design and their content exists only in a clone.",
    );
    expect(verifyManifestObjects([item(keys.a)], existing).message).toBeNull();
  }, 60_000);

  test("the location log splits missing local items without changing the refusal count", () => {
    const items = [item(keys.a, "local"), item(keys.b, "local")];
    const verified = verifyManifestObjects(items, new Map(), new Set([keys.a]));
    expect(verified.missingLocal).toBe(2);
    expect(verified.message).toContain(
      "1 recorded at nemar-s3: NEMAR uploaded or copied it and the bucket no longer holds it: re-run PREPARE, not copy",
    );
    expect(verified.message).toContain(
      "1 carried into the manifest by an earlier prepare, but neither NEMAR nor any upstream URL ever held it: no source ever served it",
    );

    const neverHeld = verifyManifestObjects(items.slice(1), new Map(), new Set());
    expect(neverHeld.message).toContain("no source ever served it");
    expect(neverHeld.message).not.toContain("re-run PREPARE");
  });

  test("a tree key with no object refuses with the availability figure the Worker classifies", async () => {
    put(keys.a, 100);
    put(keys.b, 10);
    put(URL_KEY, 7);
    const existing = await listing();
    const gate = treeGate(treeKeys, existing, { bucket: BUCKET, datasetId: ID, manifestItems: 2 });
    if (gate.ok) throw new Error("the gate passed a tree with keys the bucket cannot back");
    expect([...gate.unbacked].sort()).toEqual([keys.b, keys.c].sort());
    expect(gate.available).toBe(0.5);
    expect(gate.message).toBe(
      [
        "[nemar-data-unavailable] 50.0% of data keys available.",
        `2 of 4 annexed key(s) in the tree have no object in s3://nemar/${ID}/objects/`,
        `(e.g. ${gate.unbacked.slice(0, 3).join(", ")}).`,
        "The manifest accounted for 2.",
        "Refusing to register: those keys would be advertised as NEMAR content that no clone can fetch.",
        "No content recovery is recorded for it: an OpenNeuro mirror registers with missing keys only after an applied recovery run has reported them unrecoverable (ADR 0164).",
        "Re-run the copy phase, or prepare if the content exists only in a clone.",
        "If the copy phase cannot get them, check whether OpenNeuro still serves them before assuming a NEMAR bug:",
        `\`nemar admin rework annex content-recovery ${ID} --apply\` copies what any recorded source still serves, and records, per key, what none does.`,
      ].join(" "),
    );
    // The line names no percentage as a bar: the gate's bar is every key, not ADR 0064's 90% (#2868).
    expect(gate.message).not.toContain("90%");
    expect(classifyImportFailure({ stage: "finalize", lastError: gate.message }).cause).toBe(
      "data_unavailable",
    );
  }, 60_000);

  test("a backed tree passes, and a key that declares no size is said, not folded in", async () => {
    put(keys.a, 100);
    put(keys.b, 200);
    put(keys.c, 300);
    put(URL_KEY, 7);
    const gate = treeGate(treeKeys, await listing(), {
      bucket: BUCKET,
      datasetId: ID,
      manifestItems: 3,
    });
    expect(gate).toEqual({
      ok: true,
      unbacked: [],
      available: 1,
      unsized: [URL_KEY],
      message:
        "Every one of 4 annexed key(s) has an object; 1 declare no size and were checked by name only",
    });
  }, 60_000);

  describe("a mirror's gap after content recovery (ADR 0164)", () => {
    const NOT_A_MIRROR = "nm099999";
    /** The bucket as a copy left it: `a` and the URL key present, `b` truncated, `c` absent. */
    async function gapped(): Promise<Map<string, number>> {
      put(keys.a, 100);
      put(keys.b, 10);
      put(URL_KEY, 7);
      // An earlier test backed `c`; here it is gone, as a current listing shows it.
      standin.putDeleteMarker(BUCKET, `${PREFIX}${keys.c}`);
      return await listing();
    }
    /** The record an applied recovery run leaves when it reports `unrecoverable` exactly. */
    const reportOf = (datasetId: string, unrecoverable: string[]): ContentRecoveryReport => ({
      dataset_id: datasetId,
      reported_at: "2026-12-05 10:00:00",
      missing: unrecoverable.length,
      recovered: 0,
      unrecoverable: unrecoverable.length,
      failed: 0,
      unrecoverable_bytes: 500,
      unrecoverable_digest: keySetDigest(unrecoverable),
      // The tree the run measured: this one, unless a case says otherwise.
      tree_keys: treeKeys.size,
      tree_digest: keySetDigest(treeKeys),
    });
    const at = (datasetId: string) => ({ bucket: BUCKET, datasetId, manifestItems: 3 });

    test("a mirror whose missing keys are exactly the reported ones passes, and they are returned unregistered", async () => {
      const existing = await gapped();
      const gate = treeGate(treeKeys, existing, at(ID), reportOf(ID, [keys.c, keys.b]));
      if (!gate.ok) throw new Error(gate.message);
      expect([...gate.unbacked].sort()).toEqual([keys.b, keys.c].sort());
      expect(gate.available).toBe(0.5);
      expect(gate.unsized).toEqual([URL_KEY]);
      expect(gate.message).toBe(
        `50.0% of data keys available: 2 of 4 annexed key(s) have no object in s3://nemar/${ID}/objects/, and the content recovery recorded on 2026-12-05 10:00:00 UTC reported exactly those unrecoverable from the source (ADR 0164). Registering the 2 key(s) that have an object; the missing ones are not registered. 1 declare no size and were checked by name only.`,
      );
      expect(missingKeySetOf(gate.unbacked)).toEqual({
        count: 2,
        digest: keySetDigest([keys.b, keys.c]),
      });
    }, 60_000);

    test("a dataset that is not a mirror is refused with the same gap and the same report", async () => {
      const existing = await gapped();
      const gate = treeGate(
        treeKeys,
        existing,
        at(NOT_A_MIRROR),
        reportOf(NOT_A_MIRROR, [keys.b, keys.c]),
      );
      expect(gate.ok).toBe(false);
      expect(gate.message).toStartWith(`${DATA_AVAILABILITY_MARKER} 50.0% of data keys available.`);
      expect(gate.message).toContain(
        "Every annexed key must have an object before a dataset registers.",
      );
    }, 60_000);

    test("a mirror whose recovery has not run is refused: no report, null and undefined alike", async () => {
      const existing = await gapped();
      for (const none of [undefined, null]) {
        const gate = treeGate(treeKeys, existing, at(ID), none);
        expect(gate.ok).toBe(false);
        expect(gate.message).toContain("No content recovery is recorded for it");
      }
    }, 60_000);

    test("a report of another set is refused: a key recovery never reached, a failed one, a longer list", async () => {
      const existing = await gapped();
      for (const reported of [
        // `c` was not reached (--limit), or its copy failed: it is not in the unrecoverable set.
        [keys.b],
        // Another key in its place: the same count, another set.
        [keys.b, keys.a],
        // More than is missing now: something came back, and the report is of another state.
        [keys.a, keys.b, keys.c],
        [],
      ]) {
        const gate = treeGate(treeKeys, existing, at(ID), reportOf(ID, reported));
        expect(gate.ok, JSON.stringify(reported)).toBe(false);
        expect(gate.message).toContain(
          `reported ${reported.length} key(s) unrecoverable in a tree of 4, which is not this set of 2 in this tree of 4`,
        );
        expect(gate.message).toStartWith(DATA_AVAILABILITY_MARKER);
      }
    }, 60_000);

    test("a report of another tree is refused: an earlier snapshot's recovery does not cover this one", async () => {
      const existing = await gapped();
      const covering = reportOf(ID, [keys.b, keys.c]);
      // The same missing keys, reported when the tree named one key fewer, or another key.
      const earlier = [...treeKeys].filter((k) => k !== URL_KEY);
      for (const tree of [earlier, [...earlier, "SHA256E-s9--replaced.edf"]]) {
        const gate = treeGate(treeKeys, existing, at(ID), {
          ...covering,
          tree_keys: tree.length,
          tree_digest: keySetDigest(tree),
        });
        expect(gate.ok, String(tree.length)).toBe(false);
        expect(gate.message).toContain(`in a tree of ${tree.length}, which is not this set of 2`);
      }
      // The control: the same report with this tree passes.
      expect(treeGate(treeKeys, existing, at(ID), covering).ok).toBe(true);
    }, 60_000);

    test("a mirror with no key present passes at 0% and says no data is available from the source", async () => {
      const empty = new Map<string, number>();
      const all = [...treeKeys];
      const gate = treeGate(treeKeys, empty, at(ID), reportOf(ID, all));
      if (!gate.ok) throw new Error(gate.message);
      expect(gate.available).toBe(0);
      expect(gate.unbacked).toHaveLength(4);
      expect(gate.message).toContain("0.0% of data keys available: 4 of 4 annexed key(s)");
      expect(gate.message).toContain("No data is available from the source: no key is registered");
    });

    test("a missing manifest item is covered only by the gate's own gap, and never one prepare uploaded", async () => {
      const existing = await gapped();
      const passed = treeGate(treeKeys, existing, at(ID), reportOf(ID, [keys.b, keys.c]));
      const refused = treeGate(treeKeys, existing, at(ID), null);
      const upstream = verifyManifestObjects([item(keys.a), item(keys.b), item(keys.c)], existing);
      expect(manifestGapCovered(upstream, passed)).toBe(true);
      expect(manifestGapCovered(upstream, refused)).toBe(false);
      // An item prepare uploaded from its clone was never upstream's to refuse (#1159).
      const local = verifyManifestObjects([item(keys.b), item(keys.c, "local")], existing);
      expect(manifestGapCovered(local, passed)).toBe(false);
      // A missing item that is no key of the gap: the copy's own shortfall.
      const stray = verifyManifestObjects([item(keys.b), item("MD5E-s9--strayitem.edf")], existing);
      expect(manifestGapCovered(stray, passed)).toBe(false);
      // Nothing missing is covered whatever the gate said.
      expect(manifestGapCovered(verifyManifestObjects([item(keys.a)], existing), refused)).toBe(
        true,
      );
    }, 60_000);
  });

  test("registration is proven from the location log, and a key it will not record refuses", async () => {
    const registered = await registerTreeKeys(repo, [...treeKeys], uuid);
    expect(registered).toEqual({
      ok: true,
      registered: 4,
      message: "Registered 4 files in git-annex",
    });
    for (const key of treeKeys) {
      expect(await ok(["git", "annex", "whereis", "--key", key], repo)).toContain(uuid);
    }
    const refused = await registerTreeKeys(repo, [keys.a, "not-a-valid-key"], uuid);
    expect(refused).toEqual({
      ok: false,
      message:
        "1 of 2 git-annex key registrations are not in the location log (e.g. not-a-valid-key). Aborting before publish — those blobs would be unfindable for clones. Re-run finalize to retry.",
    });
  }, 120_000);
});

/**
 * `finalizeImport` itself, so the gate is proven wired in, not only correct on its own. It runs in
 * a child process because finalize ends a failure with `process.exit(1)`.
 *
 * Nothing leaves loopback: the child's git config rewrites `https://github.com/nemarDatasets/` to a
 * local bare origin (GIT_CONFIG_GLOBAL, no system config), its GitHub token is a dummy, its API URL
 * is a closed port, and every S3 request goes to the stand-in. The `aws` listing finds it through
 * `AWS_ENDPOINT_URL_S3`, which git-annex ignores; so the `nemar-s3` record in the origin's
 * git-annex branch names the stand-in itself (`host=127.0.0.1`, its port, `protocol=http`,
 * `requeststyle=path`), and finalize's `enableremote` keeps it there through the test-only
 * `s3TestEndpoint`; `NEMAR_TEST_S3_ENDPOINT` sends NEMAR's own read of the bucket's annex-uuid
 * marker, made to vouch for the enabled remote, to the stand-in too. Without them, both a
 * git-annex that checks the bucket at `enableremote` and that read went to AWS (#2724).
 * Which S3 requests a run makes depends on the git-annex version (10.20251029, the CI runner's,
 * makes NEMAR read no marker; 10.20261113 does), so the test pins no count: it asserts every
 * request the stand-in saw carried the dummy key and got the expected status, that NEMAR's
 * listing reached it, and that the enabled remote names the stand-in.
 */
describe.skipIf(!awsInstalled)("finalizeImport stops at the gate", () => {
  const FINAL_ID = "on099998";
  const S3_PREFIX = `${FINAL_ID}/objects/`;
  let root: { root: string; cleanup: () => void };
  let restore: () => void;
  let stand: S3Standin;
  let childEnv: Record<string, string>;
  let origin: string;
  let backed: string;
  let unbacked: string;
  let remoteUuid: string;

  beforeAll(async () => {
    restore = useTestGitIdentity();
    root = makeScratch("finalize-wiring");
    stand = startS3Standin({ region: REGION });
    const home = join(root.root, "aws-home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config"), "[profile finalize-wiring]\nregion = us-east-2\n");
    writeFileSync(join(home, "credentials"), "");
    const origins = join(root.root, "origins");
    mkdirSync(origins, { recursive: true });
    const gitconfig = join(root.root, "gitconfig");
    writeFileSync(
      gitconfig,
      // git-annex refuses a loopback address for a special remote unless it is allowed.
      `[url "file://${origins}/"]\n\tinsteadOf = https://github.com/nemarDatasets/\n[init]\n\tdefaultBranch = main\n[annex "security"]\n\tallowed-ip-addresses = 127.0.0.1\n`,
    );

    // The dataset as prepare and copy left it: two annexed keys, nemar-s3 recorded in the branch.
    const work = join(root.root, "work");
    mkdirSync(join(work, "sub-01", "eeg"), { recursive: true });
    await ok(["git", "init", "-q", "-b", "main"], work);
    await ok(["git", "annex", "init", "-q", "prepare"], work);
    writeFileSync(join(work, "dataset_description.json"), '{"Name": "gate wiring"}\n');
    writeFileSync(join(work, "sub-01/eeg/backed.edf"), Buffer.alloc(150, 1));
    writeFileSync(join(work, "sub-01/eeg/unbacked.edf"), Buffer.alloc(250, 2));
    await ok(["git", "-c", "annex.largefiles=include=*.edf", "annex", "add", "-q", "."], work);
    await ok(["git", "commit", "-qm", "prepared"], work);
    const keys = await listAnnexedKeys(work);
    backed = keys.get("sub-01/eeg/backed.edf") as string;
    unbacked = keys.get("sub-01/eeg/unbacked.edf") as string;
    remoteUuid = crypto.randomUUID();
    const blob = (
      await ok(
        ["git", "hash-object", "-w", "--stdin"],
        work,
        `${remoteUuid} bucket=nemar datacenter=us-east-2 encryption=none fileprefix=${S3_PREFIX} host=127.0.0.1 name=nemar-s3 port=${new URL(stand.url).port} protocol=http requeststyle=path signature=v4 type=S3 timestamp=1790000000s\n`,
      )
    ).trim();
    const index = join(root.root, "annex-index");
    const env = { GIT_INDEX_FILE: index };
    const inIndex = async (cmd: string[], stdin?: string) => {
      const r = await run(cmd, work, stdin === undefined ? { env } : { env, stdin });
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
    origin = join(origins, `${FINAL_ID}.git`);
    await ok(["git", "init", "-q", "--bare", "-b", "main", origin], root.root);
    await ok(["git", "push", "-q", origin, "main", "git-annex"], work);
    // Annex-initialize the origin up front. A clone's `git annex init` probes a local origin, and
    // older git-annex (10.20240129, the CI runner's) initializes one that has no annex.uuid by
    // committing to ITS git-annex branch. GitHub is never such an origin, so that commit is the
    // fixture's artifact; doing it here keeps it out of the before/after comparison below.
    await ok(["git", "annex", "init", "-q", "origin"], origin);

    // The copy landed one key; the other never reached the bucket. The annex-uuid marker is the one
    // prepare's initremote wrote, which finalize reads to vouch for the enabled remote.
    stand.putObject("nemar", `${S3_PREFIX}${backed}`, new Uint8Array(150));
    stand.putObject("nemar", `${S3_PREFIX}annex-uuid`, new TextEncoder().encode(`${remoteUuid}\n`));

    childEnv = {
      HOME: home,
      AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000001",
      AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForFinalizeWiring",
      AWS_CONFIG_FILE: join(home, "config"),
      AWS_SHARED_CREDENTIALS_FILE: join(home, "credentials"),
      AWS_EC2_METADATA_DISABLED: "true",
      AWS_MAX_ATTEMPTS: "1",
      AWS_ENDPOINT_URL_S3: stand.url,
      NEMAR_TEST_S3_ENDPOINT: stand.url,
      AWS_PROFILE: "finalize-wiring",
      GH_TOKEN: "dummy-token-for-a-local-origin",
      GIT_CONFIG_GLOBAL: gitconfig,
      GIT_CONFIG_NOSYSTEM: "1",
      NEMAR_CONFIG_DIR: join(root.root, "nemar-config"),
      TEST_API_URL: "http://127.0.0.1:9",
    };
  }, 120_000);

  afterAll(() => {
    stand?.stop();
    restore?.();
    root?.cleanup();
  });

  test("a tree key with no object exits 1 with the availability line, and nothing is registered", async () => {
    const before = await ok(["git", "rev-parse", "refs/heads/git-annex"], origin);
    const manifest: ImportManifest = {
      openneuroId: "ds099998",
      nemarId: FINAL_ID,
      nemarUuid: remoteUuid,
      items: [item(backed)].map((it) => ({ ...it, destUri: `s3://nemar/${S3_PREFIX}${backed}` })),
    };
    const script = join(root.root, "finalize.ts");
    writeFileSync(
      script,
      [
        `import { finalizeImport } from ${JSON.stringify(join(import.meta.dir, "../src/lib/import-openneuro.ts"))};`,
        'await finalizeImport("ds099998", { workDir: process.env.FINALIZE_WORKDIR, s3TestEndpoint: process.env.NEMAR_TEST_S3_ENDPOINT }, JSON.parse(process.env.FINALIZE_MANIFEST));',
        'console.log("FINALIZE-RETURNED");',
        "",
      ].join("\n"),
    );
    // A fresh directory per attempt: a retry must not meet the clone a failed attempt left behind.
    const workDir = mkdtempSync(join(root.root, "finalize-work-"));
    const child = Bun.spawn(["bun", "run", script], {
      env: {
        ...process.env,
        ...childEnv,
        FINALIZE_WORKDIR: workDir,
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
    const all = `${out}\n${err}`;
    expect(code, all).toBe(1);
    expect(all).toContain(
      `${DATA_AVAILABILITY_MARKER} 50.0% of data keys available. 1 of 2 annexed key(s) in the tree have no object in s3://nemar/${S3_PREFIX} (e.g. ${unbacked}).`,
    );
    expect(all).not.toContain("Registered");
    expect(all).not.toContain("FINALIZE-RETURNED");
    // The origin's git-annex branch was not pushed: no key was advertised.
    expect(await ok(["git", "rev-parse", "refs/heads/git-annex"], origin)).toBe(before);
    // Every request the stand-in saw was signed with the dummy key and answered as this fixture
    // expects: the backed key and the annex-uuid marker exist, the unbacked key does not. How many
    // requests git-annex and NEMAR's vouching make, and which, varies by git-annex version
    // (measured: 10.20251029 reads no marker, 10.20261113 lists and reads it once), so no count is
    // pinned; the remote-config check below is what keeps a remote pointed elsewhere from passing.
    const annexVersion = (await ok(["git", "annex", "version", "--raw"], root.root)).trim();
    const seen = stand.log.map((e) => `${e.op} ${e.key} ${e.status} ${e.keyId}`);
    const context = `git-annex ${annexVersion}; stand-in saw:\n${seen.join("\n")}`;
    const expectedStatus = (key: string) => (key === `${S3_PREFIX}${unbacked}` ? 404 : 200);
    // The bucket listing behind the availability line is NEMAR's own `aws` call, not git-annex's,
    // so it reaches the stand-in on every git-annex version.
    expect(seen, context).toContain(`ListObjectsV2 ${S3_PREFIX} 200 ASIATESTDUMMY000001`);
    for (const e of stand.log) {
      expect([e.keyId, e.status], context).toEqual(["ASIATESTDUMMY000001", expectedStatus(e.key)]);
    }
    // The clone's enabled nemar-s3 names the stand-in, so a remote pointed back at AWS fails here
    // even without a network sandbox.
    const remoteLog = await ok(
      ["git", "show", "refs/heads/git-annex:remote.log"],
      join(workDir, `${FINAL_ID}-finalize`),
    );
    const enabled = remoteLog.split("\n").find((l) => l.startsWith(`${remoteUuid} `)) ?? "";
    const fields = new Map(
      enabled.split(" ").map((f) => f.split("=", 2) as [string, string | undefined]),
    );
    expect([fields.get("host"), fields.get("port"), fields.get("protocol")], context).toEqual([
      "127.0.0.1",
      new URL(stand.url).port,
      "http",
    ]);
  }, 180_000);
});
