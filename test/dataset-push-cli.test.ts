/**
 * `nemar dataset push` end to end, and the `pushToGitHub` contract it relies on (#2141).
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
 *
 * Real git and git-annex: the dataset is an unlocked adjusted-branch repository built by the
 * production init path, `origin` is a local bare repository, and the data remote is git-annex's
 * own `directory` special remote named nemar-s3. The CLI runs as a subprocess
 * (`bun run src/index.ts dataset push`) with an environment built from nothing and an isolated
 * NEMAR_CONFIG_DIR whose account points at a local stand-in API (test/helpers/isolated-cli.ts);
 * nothing reaches NEMAR, S3 or GitHub.
 *
 * The bare remote is named `standin-push-<n>.git`, so the dataset id the command reads from the
 * origin URL is a name no real dataset has, and the stand-in is the one backend it can ask.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "bun";
import { pushToGitHub } from "../src/lib/git-annex/clone-push";
import { gitAnnexAdd } from "../src/lib/git-annex/init";
import { S3_REMOTE_NAME } from "../src/lib/upload/transfer";
import {
  initDirectoryRemote,
  makeScratch,
  newDatasetRepo,
  run,
  writeFile,
} from "./helpers/annex-repo";
import {
  type IsolatedCli,
  type RecordedRequest,
  startIsolatedCli,
  stripAnsi,
} from "./helpers/isolated-cli";

setDefaultTimeout(180_000);
const scratch = makeScratch("nemar-push-cli");
let bareCounter = 0;

/** The stand-in API: upload credentials for any dataset; everything else is a 500. */
function answer(req: RecordedRequest): Response {
  if (req.method === "POST" && /^\/datasets\/[^/]+\/upload-credentials$/.test(req.path)) {
    return Response.json({
      credentials: {
        access_key_id: "standin-not-a-key",
        secret_access_key: "standin-not-a-secret",
        session_token: "standin-not-a-token",
        expiration: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      },
      s3: { bucket: "standin", region: "us-east-1", prefix: "standin" },
    });
  }
  return Response.json({ error: "not stood in" }, { status: 500 });
}

let cli: IsolatedCli;
beforeAll(async () => {
  if ((await run(["git", "annex", "version"])).exitCode !== 0) {
    throw new Error("git-annex is required for this test file");
  }
  cli = startIsolatedCli(answer);
});
afterAll(() => {
  cli?.stop();
  scratch.cleanup();
});

async function must(cmd: string[], cwd?: string): Promise<string> {
  const r = await run(cmd, cwd);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A bare origin whose name gives the command a dataset id no real dataset has. */
async function bareOrigin(): Promise<string> {
  bareCounter += 1;
  const bare = join(scratch.root, `standin-push-${bareCounter}.git`);
  mkdirSync(bare);
  await must(["git", "init", "-q", "--bare", "-b", "main"], bare);
  return bare;
}

/** The server refuses refs/heads/git-annex, and only that ref, as a hook or a rule would. */
function refuseAnnexBranch(bare: string): void {
  const hook = join(bare, "hooks", "update");
  writeFileSync(
    hook,
    '#!/bin/sh\nif [ "$1" = refs/heads/git-annex ]; then echo "test hook: git-annex refused" >&2; exit 1; fi\nexit 0\n',
  );
  chmodSync(hook, 0o755);
}

async function refOid(bare: string, ref: string): Promise<string | null> {
  const r = await run(["git", "--git-dir", bare, "rev-parse", "--verify", "--quiet", ref]);
  return r.exitCode === 0 ? r.stdout.trim() : null;
}

/** A dataset with annexed data on its adjusted branch and `origin` set to a fresh bare repo. */
async function dataset(name: string, files: string[]): Promise<{ repo: string; bare: string }> {
  const repo = await newDatasetRepo(scratch.root, name);
  writeFile(repo, "README.md", "readme\n");
  for (const p of files) writeFile(repo, p, `${p}:`.padEnd(4000, "z"));
  const added = await gitAnnexAdd(repo, files);
  if (!added.success) throw new Error(added.error);
  await must(["git", "add", "README.md"], repo);
  await must(["git", "commit", "-qm", "data"], repo);
  const bare = await bareOrigin();
  await must(["git", "remote", "add", "origin", bare], repo);
  return { repo, bare };
}

/**
 * Register the data remote. The marker key is what makes the command's S3-remote lookup
 * (`git config --get-regexp ^remote\..*\.annex-s3`) select this remote; git-annex reads only its
 * exact keys, so the remote stays a `directory` remote (an `annex-s3` key would make it S3).
 */
async function dataRemote(repo: string): Promise<string> {
  const store = await initDirectoryRemote(scratch.root, repo, S3_REMOTE_NAME);
  await must(["git", "config", `remote.${S3_REMOTE_NAME}.annex-s3-standin`, "true"], repo);
  return store;
}

async function push(repo: string, args: string[] = []) {
  const proc = spawn({
    cmd: [process.execPath, "run", cli.entry, "dataset", "push", ...args],
    cwd: repo,
    env: cli.env(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { output: stripAnsi(`${stdout}\n${stderr}`), exitCode };
}

/** The annexed paths a fresh clone of `bare` sees recorded at the remote with `uuid`. */
async function recordedOnOrigin(bare: string, uuid: string): Promise<string[]> {
  bareCounter += 1;
  const clone = join(scratch.root, `clone-${bareCounter}`);
  await must(["git", "clone", "-q", bare, clone]);
  await must(["git", "config", "user.email", "test@test.com"], clone);
  await must(["git", "config", "user.name", "Test"], clone);
  await must(["git", "annex", "init", "-q", "reader"], clone);
  const found = await must(["git", "annex", "find", "--include", "*", "--in", uuid], clone);
  return found.split("\n").filter(Boolean).sort();
}

describe("pushToGitHub when only the git-annex branch is refused", () => {
  test("(A) success with a warning: main advanced, git-annex unchanged", async () => {
    const { repo, bare } = await dataset("contract", ["sub-01/a.edf"]);
    const first = await pushToGitHub(repo, "origin");
    expect(first).toEqual({ success: true });
    const annexBefore = await refOid(bare, "refs/heads/git-annex");
    expect(annexBefore).not.toBeNull();

    writeFile(repo, "sub-02/b.edf", "b:".padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "more data"], repo);
    refuseAnnexBranch(bare);

    const result = await pushToGitHub(repo, "origin");
    expect(result.success).toBe(true);
    expect(result.warning).toContain("git-annex branch failed");
    expect(await refOid(bare, "refs/heads/main")).toBe(
      await must(["git", "rev-parse", "HEAD"], repo),
    );
    expect(await refOid(bare, "refs/heads/git-annex")).toBe(annexBefore);
  });
});

describe("nemar dataset push (entry point)", () => {
  test("(B) git-annex branch refused: exit 1, the re-run message, no remote git-annex ref", async () => {
    const { repo, bare } = await dataset("annex-refused", ["sub-01/a.edf"]);
    refuseAnnexBranch(bare);

    const r = await push(repo, ["--no-s3"]);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("Main branch pushed, but the git-annex branch was not");
    expect(r.output).toContain(
      "The S3 copies are not recorded on GitHub yet, so clones cannot get this data. Re-run 'nemar dataset push'",
    );
    expect(r.output).not.toContain("Pushed to GitHub");
    expect(await refOid(bare, "refs/heads/main")).not.toBeNull();
    expect(await refOid(bare, "refs/heads/git-annex")).toBeNull();
  });

  test("copies data first: the pushed git-annex branch records every copy", async () => {
    const files = ["sub-01/a.edf", "sub-01/b.edf", "sub-02/c.edf"];
    const { repo, bare } = await dataset("copy-then-git", files);
    await dataRemote(repo);
    const uuid = await must(["git", "config", `remote.${S3_REMOTE_NAME}.annex-uuid`], repo);

    // A credential cached by an earlier run: the copy must not leave it (or its own) behind.
    const credsDir = join(repo, ".git", "annex", "creds");
    mkdirSync(credsDir, { recursive: true });
    writeFileSync(join(credsDir, uuid), "stale-key\nstale-secret\n");

    cli.reset();
    const r = await push(repo);
    expect(r.output).toContain("Pushed to GitHub");
    expect(r.exitCode).toBe(0);
    // The renewing copy path ran with the stand-in's credentials.
    expect(cli.requests.some((q) => q.path.endsWith("/upload-credentials"))).toBe(true);
    expect(r.output).toContain(`all ${files.length} annexed file(s) recorded at ${S3_REMOTE_NAME}`);
    expect(await recordedOnOrigin(bare, uuid)).toEqual([...files].sort());
    expect(existsSync(credsDir) ? readdirSync(credsDir) : []).toEqual([]);
  });

  test("a failed copy exits 1 and pushes no git: remote main unchanged", async () => {
    const { repo, bare } = await dataset("copy-fails", ["sub-01/a.edf"]);
    const store = await dataRemote(repo);
    // A first push that succeeds, so the remote has a main to keep.
    expect((await push(repo)).exitCode).toBe(0);
    const mainBefore = await refOid(bare, "refs/heads/main");
    const annexBefore = await refOid(bare, "refs/heads/git-annex");
    expect(mainBefore).not.toBeNull();

    writeFile(repo, "sub-02/b.edf", "b:".padEnd(4000, "z"));
    const added = await gitAnnexAdd(repo, ["sub-02/b.edf"]);
    if (!added.success) throw new Error(added.error);
    await must(["git", "commit", "-qm", "more data"], repo);
    // The data remote refuses writes: the copy of the new file fails.
    chmodSync(store, 0o555);
    let r: Awaited<ReturnType<typeof push>>;
    try {
      r = await push(repo);
    } finally {
      chmodSync(store, 0o755);
    }
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("S3 push failed");
    expect(r.output).toContain("Nothing was pushed to GitHub");
    expect(await refOid(bare, "refs/heads/main")).toBe(mainBefore);
    expect(await refOid(bare, "refs/heads/git-annex")).toBe(annexBefore);
  });
});
