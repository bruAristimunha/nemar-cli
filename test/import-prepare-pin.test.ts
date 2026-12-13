/**
 * `prepareImport` itself, end to end, pinned to a tag and guarded against a moved upstream (epic
 * #1046 Phase 3, ADR 0111 decision 10): the wiring the unit tests of its pieces cannot see, the
 * tag, the release state and the source id handed to the guard, and when the entry is recorded.
 *
 * Each run is a child process, because prepare ends a refusal with `process.exit`. Nothing it
 * touches is remote:
 *   - the OpenNeuro mirror and the dataset's origin are local repositories, reached by git's own
 *     `url.<base>.insteadOf` rewrite of the two GitHub URLs prepare builds, so no production code
 *     path is replaced and nothing can reach GitHub (the dataset id, ds999990, names no real
 *     dataset, and the token is not one);
 *   - the backend is the REAL admin and datasets routers over bun:sqlite with every migration
 *     applied, behind their real auth, on a local port that the CLI's own API client reaches
 *     through a scratch config: the import create answers 409 because the database holds the
 *     dataset, and the version list reads its version rows (and the description through the
 *     GitHub stand-in, which answers 404);
 *   - OpenNeuro's GraphQL is a local server that names a newer latest tag than the one imported,
 *     the condition the warning is for.
 * `skipData` keeps S3 out: the guard, the clone and the entry are all before or beside the data.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hashApiKey } from "../backend/src/services/token";
import type { Bindings } from "../backend/src/types/bindings";
import { freshDb, realD1 } from "../backend/test/helpers/d1";
import { makeRepullFullApp } from "../backend/test/helpers/repull-full-app";
import { sourceSnapshotOf } from "../shared/source-snapshot";
import { pushToGitHub } from "../src/lib/git-annex/clone-push";
import { getAnnexWhereisAll } from "../src/lib/git-annex/transfer";
import {
  cloneOpenNeuroAtTag,
  hasSourceEntryFor,
  shouldRecordSourceEntry,
  sourceDatasetEntry,
} from "../src/lib/import-openneuro";
import { makeScratch, run } from "./helpers/annex-repo";
import { useTestGitIdentity } from "./helpers/git-identity";
import { type GitHubStandin, WORKER_TOKEN, startGitHubStandin } from "./helpers/github-standin";
import { buildTaggedUpstream } from "./helpers/tagged-upstream";
import { startS3Standin } from "./scrub/helpers/s3-standin";

const DS = "ds999990";
const NEMAR_ID = "on999990";
const ADMIN_KEY = "prepare-pin-admin-key-0123456789abcdef0123456789abcdef";
const scratch = makeScratch("import-prepare-pin");

let db: Database;
let gh: GitHubStandin;
let backend: ReturnType<typeof Bun.serve>;
let graphql: ReturnType<typeof Bun.serve>;
let restoreGitIdentity: () => void;
const handle = makeRepullFullApp();

/** The dataset's release state as the version list reads it: one version row, or none. */
function setReleased(released: boolean): void {
  db.run("DELETE FROM dataset_versions WHERE dataset_id = ?", [NEMAR_ID]);
  if (released) {
    db.run(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider)
       VALUES (?, '1.0.0', '10.5072/FK2X', 'ezid')`,
      [NEMAR_ID],
    );
  }
}

beforeAll(async () => {
  restoreGitIdentity = useTestGitIdentity();
  db = freshDb();
  db.run(
    `INSERT INTO users (id, username, email, password_hash, status, role, email_verified)
     VALUES (1, 'prepareadmin', 'prepareadmin@example.org', 'x', 'approved', 'admin', 1)`,
  );
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (1, ?, ?)").run(
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
  // The dataset the first import made, so the import create refuses it as one that exists.
  db.run(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, github_repo,
                           source, source_id)
     VALUES (?, 'A tagged upstream', 1, 'active', 'public', ?, 'openneuro', ?)`,
    [NEMAR_ID, `nemarDatasets/${NEMAR_ID}`, DS],
  );
  gh = startGitHubStandin();
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = gh.url;
  // Production: the import create refuses every other environment before it reads the row.
  const env = {
    DB: realD1(db),
    ENVIRONMENT: "production",
    GITHUB_ADMIN_PAT: WORKER_TOKEN,
  } as Bindings;
  backend = Bun.serve({ port: 0, fetch: (req) => handle(req, env) });
  graphql = Bun.serve({
    port: 0,
    fetch: () => Response.json({ data: { dataset: { latestSnapshot: { tag: "1.0.2" } } } }),
  });
}, 30_000);

afterAll(() => {
  backend.stop(true);
  graphql.stop(true);
  gh.stop();
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  scratch.cleanup();
  restoreGitIdentity();
});

async function git(dir: string, ...args: string[]): Promise<string> {
  const r = await run(["git", ...args], dir);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let n = 0;

/**
 * One world per scenario: OpenNeuro's mirror of DS (tags 1.0.0 and 1.0.1, HEAD past both) and the
 * dataset's bare origin after a first import at 1.0.0, whose description carries `sourceDatasets`.
 */
async function world(sourceDatasets: unknown[] | undefined): Promise<{
  root: string;
  bare: string;
  tip: string;
}> {
  n += 1;
  const root = join(scratch.root, `world-${n}`);
  mkdirSync(join(root, "openneuro"), { recursive: true });
  mkdirSync(join(root, "datasets"), { recursive: true });
  const upstream = join(root, "openneuro", `${DS}.git`);
  await buildTaggedUpstream(root, { id: DS, dir: upstream });

  const unavailable = {
    graphqlUrl: "http://127.0.0.1:9/crn/graphql",
    attempts: 1,
    retryDelayMs: 1,
  };
  const first = join(root, "first");
  await cloneOpenNeuroAtTag(DS, first, { tag: "1.0.0", repoUrl: upstream, lookup: unavailable });
  await git(first, "config", "user.email", "test@test.com");
  await git(first, "config", "user.name", "Test");
  const descPath = join(first, "dataset_description.json");
  const desc = JSON.parse(readFileSync(descPath, "utf8"));
  desc.Version = "1.0.0";
  if (sourceDatasets !== undefined) desc.SourceDatasets = sourceDatasets;
  writeFileSync(descPath, `${JSON.stringify(desc, null, 2)}\n`);
  mkdirSync(join(first, ".nemar"), { recursive: true });
  writeFileSync(join(first, ".nemar", "metadata.json"), '{"version":"2.0"}\n');
  await git(first, "add", "dataset_description.json", ".nemar/metadata.json");
  await git(first, "commit", "-q", "-m", `Add NEMAR metadata (imported from OpenNeuro ${DS})`);
  const bare = join(root, "datasets", `${NEMAR_ID}.git`);
  mkdirSync(bare, { recursive: true });
  await git(bare, "init", "-q", "--bare", "-b", "main");
  await git(first, "remote", "remove", "origin");
  await git(first, "remote", "add", "origin", bare);
  const pushed = await pushToGitHub(first, "origin");
  if (!pushed.success) throw new Error(`first push: ${pushed.error}`);
  return { root, bare, tip: await git(bare, "rev-parse", "main") };
}

/** Run `prepareImport(DS, { tag, ... })` in a child against `root`'s world; its exit and output. */
async function prepare(
  root: string,
  tag: string,
  options: { workDir?: boolean; skipData?: boolean; pathPrefix?: string } = {},
): Promise<{ code: number; log: string; lastFailure: string }> {
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      activeAccount: "prepare-pin",
      accounts: {
        "prepare-pin": { apiKey: ADMIN_KEY, apiUrl: `http://127.0.0.1:${backend.port}` },
      },
    }),
  );
  const workDir = options.workDir === false ? undefined : join(root, "work");
  const script = join(root, "prepare.ts");
  writeFileSync(
    script,
    [
      `import { prepareImport } from ${JSON.stringify(join(import.meta.dir, "..", "src/lib/import-openneuro.ts"))};`,
      `await prepareImport(${JSON.stringify(DS)}, ${JSON.stringify({
        tag,
        ...(workDir ? { workDir } : {}),
        skipData: options.skipData ?? true,
        persistStaging: false,
        openNeuroLookup: {
          graphqlUrl: `http://127.0.0.1:${graphql.port}/crn/graphql`,
          attempts: 1,
          retryDelayMs: 1,
        },
      })});`,
    ].join("\n"),
  );
  const child = Bun.spawn(["bun", script], {
    env: {
      PATH: [options.pathPrefix, process.env.PATH ?? ""].filter(Boolean).join(":"),
      HOME: home,
      NEMAR_CONFIG_DIR: home,
      // configureGitHubRemote takes the HTTPS form with a token; this one is not a token, and
      // the rewrite below means it is never sent anywhere.
      GH_TOKEN: "not-a-real-token",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@test.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@test.com",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.${join(root, "openneuro")}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/OpenNeuroDatasets/",
      GIT_CONFIG_KEY_1: `url.${join(root, "datasets")}/.insteadOf`,
      GIT_CONFIG_VALUE_1: "https://github.com/nemarDatasets/",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const log = out + err;
  const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
  const failures = log.split("\n").filter((l) => l.includes("✖"));
  const lastFailure = (failures.at(-1) ?? "").replace(ansi, "").replace("✖", "").trim();
  return { code: await child.exited, log, lastFailure };
}

const RECORDED_1_0_0 = [sourceDatasetEntry(DS, "1.0.0")];

describe("shouldRecordSourceEntry", () => {
  test("the entry is recorded when the tree is the pinned tag's, never after a hard reset", () => {
    expect(shouldRecordSourceEntry({ kind: "none" })).toBe(true);
    expect(shouldRecordSourceEntry({ kind: "retarget" })).toBe(true);
    expect(shouldRecordSourceEntry({ kind: "hard-reset" })).toBe(false);
  });
});

describe("prepareImport at a tag against a dataset that already exists", () => {
  test("released, recorded at 1.0.0, imported at 1.0.1: refused, nothing pushed, its work dir removed", async () => {
    setReleased(true);
    const { root, bare, tip } = await world(RECORDED_1_0_0);
    const r = await prepare(root, "1.0.1", { workDir: false });
    expect(r.code).toBe(1);
    expect(
      r.lastFailure.startsWith(`[openneuro-upstream-moved] ${DS}: ${NEMAR_ID} has released`),
    ).toBe(true);
    expect(r.lastFailure.endsWith(`nemar admin import openneuro ${DS} --tag 1.0.0`)).toBe(true);
    expect(await git(bare, "rev-parse", "main")).toBe(tip);
    // The work directory prepare made for itself does not outlive the refusal.
    const made = /Working directory: (\S+)/.exec(r.log)?.[1];
    expect(made).toBeTruthy();
    expect(existsSync(made as string)).toBe(false);
  }, 120_000);

  test("unreleased, recorded at 1.0.0, imported at 1.0.1: retargeted, and 1.0.1 recorded", async () => {
    setReleased(false);
    const { root, bare, tip } = await world(RECORDED_1_0_0);
    const r = await prepare(root, "1.0.1");
    expect({ code: r.code, lastFailure: r.lastFailure }).toEqual({ code: 0, lastFailure: "" });
    const newTip = await git(bare, "rev-parse", "main");
    expect(newTip).not.toBe(tip);
    expect((await run(["git", "merge-base", "--is-ancestor", tip, newTip], bare)).exitCode).toBe(0);
    const desc = JSON.parse(await git(bare, "show", "main:dataset_description.json"));
    expect(sourceSnapshotOf(desc, DS).source_version).toBe("1.0.1");
    // README renamed to README.md by Step 6, content untouched.
    expect(await git(bare, "show", "main:README.md")).toBe("README at 1.0.1");
    // The tag imported is not OpenNeuro's latest, and the run says so.
    expect(r.log).toContain("importing 1.0.1, but OpenNeuro's latest is 1.0.2");
    // And it says why the copy can differ: a re-pull's copy pins the object version; this import's does not.
    expect(r.log).toContain("a re-pull's copy pins the object version, ADR 0111 decision 8");
    expect(r.log).not.toContain("is not built");
    expect(r.log).not.toContain("only a re-pull");
  }, 120_000);

  test("released, recorded at the tag imported: the same-version reset, no refusal", async () => {
    setReleased(true);
    const { root, bare } = await world(RECORDED_1_0_0);
    const r = await prepare(root, "1.0.0");
    expect({ code: r.code, lastFailure: r.lastFailure }).toEqual({ code: 0, lastFailure: "" });
    const desc = JSON.parse(await git(bare, "show", "main:dataset_description.json"));
    expect(sourceSnapshotOf(desc, DS).source_version).toBe("1.0.0");
  }, 120_000);

  test("origin records no tag: the hard reset records none either, and says the guard is inert", async () => {
    setReleased(true);
    const { root, bare } = await world(undefined);
    const r = await prepare(root, "1.0.1");
    expect({ code: r.code, lastFailure: r.lastFailure }).toEqual({ code: 0, lastFailure: "" });
    const desc = JSON.parse(await git(bare, "show", "main:dataset_description.json"));
    expect(hasSourceEntryFor(desc, DS)).toBe(false);
    expect(r.log).toContain(`${NEMAR_ID}'s main records no upstream tag for ${DS}`);
  }, 120_000);
});

/**
 * OpenNeuro's mirror of DS at tag 1.0.0, whose git-annex branch records `s3-PUBLIC` (autoenable, as
 * OpenNeuro's does) but that annexes nothing, so prepare's data path runs (`skipData` off:
 * s3-PUBLIC enabled, whereis) and then has no key to copy and no `nemar-s3` to configure, and
 * reaches no bucket. The remote is an `rsync` one on a local path, which git-annex enables without
 * a network.
 */
async function s3PublicUpstream(root: string): Promise<string> {
  const upstream = join(root, "openneuro", `${DS}.git`);
  mkdirSync(upstream, { recursive: true });
  await git(upstream, "init", "-q", "-b", "main");
  await git(upstream, "annex", "init", "-q", "upstream");
  await git(
    upstream,
    "annex",
    "initremote",
    "s3-PUBLIC",
    "type=rsync",
    `rsyncurl=${join(root, "rsync-store")}`,
    "encryption=none",
    "autoenable=true",
  );
  writeFileSync(
    join(upstream, "dataset_description.json"),
    `${JSON.stringify({ Name: "A tagged upstream", BIDSVersion: "1.8.0", License: "CC0", Authors: ["Ada Lovelace"] })}\n`,
  );
  writeFileSync(join(upstream, "README"), "README at 1.0.0\n");
  await git(upstream, "add", "dataset_description.json", "README");
  await git(upstream, "commit", "-q", "-m", "snapshot 1.0.0");
  await git(upstream, "tag", "1.0.0");
  return upstream;
}

/** Whether this git-annex has the unverified-remote gate (#2675): it knows `verifyremote`. */
const GATED = Bun.spawnSync(["git", "annex", "verifyremote", "--help"], {
  stdout: "ignore",
  stderr: "ignore",
}).success;

describe("prepareImport's data path and OpenNeuro's s3-PUBLIC (#2675)", () => {
  /** {@link s3PublicUpstream}, and an empty origin: a first import. */
  async function worldWithS3Public(): Promise<{ root: string; bare: string }> {
    n += 1;
    const root = join(scratch.root, `world-${n}`);
    await s3PublicUpstream(root);
    const bare = join(root, "datasets", `${NEMAR_ID}.git`);
    mkdirSync(bare, { recursive: true });
    await git(bare, "init", "-q", "--bare", "-b", "main");
    return { root, bare };
  }

  test("s3-PUBLIC is read and disabled, never vouched for, and the push goes through", async () => {
    setReleased(false);
    const { root, bare } = await worldWithS3Public();
    const r = await prepare(root, "1.0.0", { skipData: false });
    expect({ code: r.code, lastFailure: r.lastFailure }, r.log).toEqual({
      code: 0,
      lastFailure: "",
    });
    // The data path ran: s3-PUBLIC was enabled and mapped, and had nothing annexed.
    expect(r.log).toContain("No annexed files found, skipping data copy");
    expect(await git(bare, "show", "main:README.md")).toBe("README at 1.0.0");
    // The clone prepare pushed from has no s3-PUBLIC enabled: on a git-annex with the gate, an
    // enabled one would have been unverified and the push refused.
    const clone = join(root, "work", NEMAR_ID);
    const enabled = await run(["git", "config", "--get-regexp", "^remote\\.s3-PUBLIC\\."], clone);
    expect(enabled.stdout.trim()).toBe("");
    if (GATED) {
      const states = await run(["git", "config", "--get-regexp", "annex-verified$"], clone);
      expect(states.stdout).not.toContain("manual");
    }
    // Its record stays in the git-annex branch the dataset carries.
    expect(await git(bare, "cat-file", "blob", "git-annex:remote.log")).toContain("name=s3-PUBLIC");
  }, 120_000);
});

describe("whereis reads OpenNeuro's URLs from an unverified s3-PUBLIC (#2675)", () => {
  test("the import's enableremote leaves s3-PUBLIC unverified on a gated git-annex, and whereis still maps every key", async () => {
    const standin = startS3Standin({ region: "us-east-1" });
    const port = new URL(standin.url).port;
    const extra: Record<string, string> = {
      AWS_ACCESS_KEY_ID: "ASIATESTDUMMY000001",
      AWS_SECRET_ACCESS_KEY: "dummySecretAccessKeyForWhereis",
      AWS_EC2_METADATA_DISABLED: "true",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "annex.security.allowed-ip-addresses",
      GIT_CONFIG_VALUE_0: "127.0.0.1",
    };
    const saved = Object.fromEntries(Object.keys(extra).map((k) => [k, process.env[k]]));
    Object.assign(process.env, extra);
    try {
      n += 1;
      const root = join(scratch.root, `whereis-${n}`);
      const upstream = join(root, `${DS}.git`);
      mkdirSync(upstream, { recursive: true });
      await git(upstream, "init", "-q", "-b", "main");
      await git(upstream, "annex", "init", "-q", "upstream");
      // OpenNeuro's s3-PUBLIC, as the fleet records it, at the stand-in.
      await git(
        upstream,
        "annex",
        "initremote",
        "s3-PUBLIC",
        "type=S3",
        "bucket=openneuro.org",
        `fileprefix=${DS}/`,
        "exporttree=yes",
        "versioning=yes",
        "encryption=none",
        "autoenable=true",
        "datacenter=US",
        "public=no",
        `publicurl=${standin.url}/openneuro.org`,
        "host=127.0.0.1",
        `port=${port}`,
        "protocol=http",
        "requeststyle=path",
      );
      writeFileSync(
        join(upstream, "dataset_description.json"),
        '{"Name":"x","BIDSVersion":"1.9.0"}\n',
      );
      mkdirSync(join(upstream, "sub-01"), { recursive: true });
      writeFileSync(join(upstream, "sub-01", "rec.edf"), "recording bytes\n");
      await git(upstream, "add", "dataset_description.json");
      await git(upstream, "annex", "add", "sub-01/rec.edf");
      await git(upstream, "commit", "-q", "-m", "snapshot 1.0.0");
      await git(upstream, "tag", "1.0.0");
      await git(upstream, "annex", "export", "main", "--to", "s3-PUBLIC");

      // The import's own clone, then Step 3's enableremote and whereis, as prepare runs them.
      const clone = join(root, "clone");
      await cloneOpenNeuroAtTag(DS, clone, {
        tag: "1.0.0",
        repoUrl: upstream,
        lookup: { graphqlUrl: "http://127.0.0.1:9/crn/graphql", attempts: 1, retryDelayMs: 1 },
      });
      await git(clone, "annex", "enableremote", "s3-PUBLIC");
      if (GATED) {
        expect(await git(clone, "config", "remote.s3-PUBLIC.annex-verified")).toBe("manual");
      }
      const { urlMap, fileCount } = await getAnnexWhereisAll(clone);
      expect(fileCount).toBe(1);
      expect([...urlMap.values()]).toHaveLength(1);
      expect([...urlMap.values()][0]).toStartWith(
        `${standin.url}/openneuro.org/${DS}/sub-01/rec.edf`,
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) Reflect.deleteProperty(process.env, k);
        else process.env[k] = v;
      }
      standin.stop();
    }
  }, 120_000);
});

describe("prepareImport's re-import when origin's git-annex branch will not merge (#3094)", () => {
  /**
   * The wiring from step 4b's merge to step 5b's carry-over: a failed merge must never be read as a
   * read location log, or a key NEMAR uploaded would be cut from the manifest as unsourced.
   *
   * Origin is a first import at 1.0.0 that annexed `extra.bin` (upstream has no such key) and
   * registered a `nemar-s3` (a directory remote here, so nothing reaches a bucket) without ever
   * recording the key there: read, the log would call it unsourced. Released at the tag imported,
   * so step 4c hard-resets onto origin/main and the key is in the re-import's tree. The only
   * failure injected is the first `git annex merge`, which a PATH wrapper makes exit non-zero
   * before the real git-annex runs; every later git-annex call is the real one.
   */
  test("the merge fails: the unsourced key is carried into the manifest, with the warning", async () => {
    setReleased(true);
    n += 1;
    const root = join(scratch.root, `world-${n}`);
    const upstream = await s3PublicUpstream(root);
    const first = join(root, "first");
    await cloneOpenNeuroAtTag(DS, first, {
      tag: "1.0.0",
      repoUrl: upstream,
      lookup: { graphqlUrl: "http://127.0.0.1:9/crn/graphql", attempts: 1, retryDelayMs: 1 },
    });
    await git(first, "config", "user.email", "test@test.com");
    await git(first, "config", "user.name", "Test");
    await git(first, "annex", "init", "-q", "first");
    const store = join(root, "nemar-s3-store");
    mkdirSync(store, { recursive: true });
    await git(
      first,
      "annex",
      "initremote",
      "nemar-s3",
      "type=directory",
      `directory=${store}`,
      "encryption=none",
    );
    writeFileSync(join(first, "extra.bin"), "bytes NEMAR holds and upstream never had\n");
    await git(first, "annex", "add", "extra.bin");
    const descPath = join(first, "dataset_description.json");
    const desc = JSON.parse(readFileSync(descPath, "utf8"));
    desc.Version = "1.0.0";
    desc.SourceDatasets = RECORDED_1_0_0;
    writeFileSync(descPath, `${JSON.stringify(desc, null, 2)}\n`);
    mkdirSync(join(first, ".nemar"), { recursive: true });
    writeFileSync(join(first, ".nemar", "metadata.json"), '{"version":"2.0"}\n');
    await git(first, "add", "dataset_description.json", ".nemar/metadata.json");
    await git(first, "commit", "-q", "-m", `Add NEMAR metadata (imported from OpenNeuro ${DS})`);
    // The location log names nemar-s3 and does not place the key there.
    expect(await git(first, "annex", "find", "--in", "nemar-s3")).toBe("");
    const bare = join(root, "datasets", `${NEMAR_ID}.git`);
    mkdirSync(bare, { recursive: true });
    await git(bare, "init", "-q", "--bare", "-b", "main");
    await git(first, "remote", "remove", "origin");
    await git(first, "remote", "add", "origin", bare);
    await git(first, "push", "-q", "origin", "main", "git-annex");

    const bin = join(root, "bin");
    const tripped = join(root, "merge-tripped");
    mkdirSync(bin, { recursive: true });
    const realAnnex = Bun.which("git-annex");
    if (!realAnnex) throw new Error("git-annex is not on PATH");
    writeFileSync(
      join(bin, "git-annex"),
      [
        "#!/bin/sh",
        `if [ "$1" = merge ] && [ ! -e ${JSON.stringify(tripped)} ]; then`,
        `  : > ${JSON.stringify(tripped)}`,
        '  echo "injected merge failure" >&2',
        "  exit 1",
        "fi",
        `exec ${JSON.stringify(realAnnex)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );

    const r = await prepare(root, "1.0.0", { skipData: false, pathPrefix: bin });
    expect({ code: r.code, lastFailure: r.lastFailure }, r.log).toEqual({
      code: 0,
      lastFailure: "",
    });
    expect(existsSync(tripped)).toBe(true);
    expect(r.log).toContain("could not fetch or merge");
    expect(r.log).toContain("injected merge failure");
    expect(r.log).toContain("Re-import: based main on origin/main");
    // Carried, not cut: the key is in the manifest as one NEMAR already uploaded, and said so.
    expect(r.log).toContain("Warning: the NEMAR location log was not read.");
    expect(r.log).toContain("Carried 1 key(s) already in this tree into the manifest");
    expect(r.log).not.toContain("no upstream URL and no NEMAR copy");
    expect(r.log).toContain(`[prepare] done: ${NEMAR_ID} (0 files to copy, 1 already uploaded)`);
    expect(await git(bare, "ls-tree", "--name-only", "main", "extra.bin")).toBe("extra.bin");
  }, 180_000);
});
