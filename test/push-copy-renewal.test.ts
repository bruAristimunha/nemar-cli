/**
 * The renewing push copy (#2141): `nemar dataset push` copies through the upload's
 * renewing, location-log-driven path (copyAnnexedForPush -> copyAnnexedToRemote); the order of
 * copy and git push is covered at the entry point in dataset-push-cli.test.ts. Real git-annex and a real `directory` special remote named nemar-s3; the
 * credential lease is a local value (a directory remote reads no credentials), so no S3, no NEMAR
 * API and no secret is involved.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitAnnexAdd } from "../src/lib/git-annex/init";
import { type CredentialLease, DEFAULT_REFRESH_MARGIN_MS } from "../src/lib/upload/s3-copy-session";
import { S3_REMOTE_NAME, annexKeySize, copyAnnexedForPush } from "../src/lib/upload/transfer";
import {
  initDirectoryRemote,
  makeScratch,
  newDatasetRepo,
  run,
  writeFile,
} from "./helpers/annex-repo";

setDefaultTimeout(120_000);
const scratch = makeScratch("nemar-2141-push");
beforeAll(async () => {
  if ((await run(["git", "annex", "version"])).exitCode !== 0) {
    throw new Error("git-annex is required for this test file");
  }
});
afterAll(() => scratch.cleanup());

const CREDS = { accessKeyId: "local-test-not-a-key", secretAccessKey: "local-test-not-a-secret" };

const stores = new Map<string, string>();

async function repoWithData(name: string, files: string[]): Promise<string> {
  const dir = await newDatasetRepo(scratch.root, name);
  for (const p of files) writeFile(dir, p, `${p}:`.padEnd(4000, "z"));
  const added = await gitAnnexAdd(dir, files);
  if (!added.success) throw new Error(added.error);
  await run(["git", "commit", "-qm", "data"], dir);
  stores.set(dir, await initDirectoryRemote(scratch.root, dir, S3_REMOTE_NAME));
  return dir;
}

/** Object files in a directory remote's store, counted on disk (not from the location log). */
function storedObjects(dir: string): number {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) n++;
  }
  return n;
}

/** A credential file as an earlier run would have cached it. */
function seedCachedCreds(dir: string): string {
  const credsDir = join(dir, ".git", "annex", "creds");
  mkdirSync(credsDir, { recursive: true });
  writeFileSync(join(credsDir, "cached-by-an-earlier-run"), "stale-key\nstale-secret\n");
  return credsDir;
}

async function pendingAtRemote(dir: string): Promise<string[]> {
  const r = await run(
    ["git", "annex", "find", "--include", "*", "--not", "--in", S3_REMOTE_NAME],
    dir,
  );
  return r.stdout.split("\n").filter(Boolean);
}

describe("dataset push copy path (#2141)", () => {
  test("copies only what the location log lacks, renewing a lease that is about to expire", async () => {
    const files = ["sub-01/a.edf", "sub-01/b.edf", "sub-02/c.edf", "sub-02/d.edf", "sub-03/e.edf"];
    const dir = await repoWithData("renew", files);
    // Two files are already at the remote, as after an interrupted earlier copy.
    expect(
      (await run(["git", "annex", "copy", "--to", S3_REMOTE_NAME, "--", files[0], files[1]], dir))
        .exitCode,
    ).toBe(0);
    expect((await pendingAtRemote(dir)).sort()).toEqual(files.slice(2).sort());

    const credsDir = seedCachedCreds(dir);
    let renewCalls = 0;
    const lease: CredentialLease = { credentials: CREDS, expiresAtMs: Date.now() + 1_000 };
    const result = await copyAnnexedForPush({
      absolutePath: dir,
      remote: S3_REMOTE_NAME,
      jobs: 2,
      lease,
      renewLease: async () => {
        renewCalls++;
        return { credentials: CREDS, expiresAtMs: Date.now() + 2 * 60 * 60 * 1000 };
      },
    });
    expect(result).toMatchObject({ success: true, total: 5, attempted: 3 });
    expect(renewCalls).toBeGreaterThanOrEqual(1);
    if (result.success) expect(result.renewals).toBe(renewCalls);
    expect(await pendingAtRemote(dir)).toEqual([]);
    // The cached credential is gone, and nothing new is left in .git/annex/creds.
    expect(existsSync(credsDir) ? readdirSync(credsDir) : []).toEqual([]);
  });

  test("a lease that runs short between batches is renewed before the next batch", async () => {
    const files = ["a.edf", "b.edf", "c.edf", "d.edf"];
    const dir = await repoWithData("two-batches", files);
    const store = stores.get(dir) as string;
    // What the remote held at each renewal, read from its directory.
    const storedAtRenewal: number[] = [];
    const result = await copyAnnexedForPush({
      absolutePath: dir,
      remote: S3_REMOTE_NAME,
      jobs: 1,
      batchMaxFiles: 2,
      lease: { credentials: CREDS, expiresAtMs: Date.now() + 1_000 },
      renewLease: async () => {
        storedAtRenewal.push(storedObjects(store));
        // The first renewal is good for less than the refresh margin, so the next batch needs
        // another; the second is good for two hours.
        const ttl =
          storedAtRenewal.length === 1 ? DEFAULT_REFRESH_MARGIN_MS - 60_000 : 2 * 60 * 60 * 1000;
        return { credentials: CREDS, expiresAtMs: Date.now() + ttl };
      },
    });
    expect(result).toMatchObject({ success: true, total: 4, attempted: 4, renewals: 2 });
    // Renewed before the first batch (nothing stored) and after it (its two files stored).
    expect(storedAtRenewal).toEqual([0, 2]);
    expect(await pendingAtRemote(dir)).toEqual([]);
  });

  test("a file with no content here and none at the remote fails with the fetch hint", async () => {
    const dir = await repoWithData("missing", ["a.edf", "b.edf"]);
    expect((await run(["git", "annex", "drop", "--force", "--", "b.edf"], dir)).exitCode).toBe(0);
    const result = await copyAnnexedForPush({
      absolutePath: dir,
      remote: S3_REMOTE_NAME,
      jobs: 2,
      lease: { credentials: CREDS, expiresAtMs: Date.now() + 2 * 60 * 60 * 1000 },
      renewLease: async () => ({ credentials: CREDS, expiresAtMs: Date.now() + 7_200_000 }),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain("b.edf");
      expect(result.hint).toContain("git annex get");
    }
    expect(await pendingAtRemote(dir)).toEqual(["b.edf"]);
  });

  test("annexKeySize reads the size field of a key", () => {
    expect(annexKeySize("SHA256E-s20480--abcdef.edf")).toBe(20480);
    expect(annexKeySize("MD5E-s0--d41d8cd98f00b204e9800998ecf8427e")).toBe(0);
    expect(annexKeySize("WORM-s12-m1700000000--name")).toBe(12);
    expect(annexKeySize("URL--https&c%%example.org%x")).toBeUndefined();
  });
});
