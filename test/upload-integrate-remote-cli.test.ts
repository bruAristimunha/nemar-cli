/**
 * Where `nemar dataset upload` integrates a moved remote main (#2140): through the real entry
 * point, before the identifier preflight and the BIDS validation, and never for a new dataset or
 * a dry run.
 *
 * CI TIER: unit-pure. Hermetic: the CLI is spawned with an environment built from nothing.
 *
 * A real subprocess (`bun run src/index.ts dataset upload <dir>`) with an environment built from
 * nothing, an isolated NEMAR_CONFIG_DIR, and an account pointed at a local stand-in API that
 * records every request. Its PATH holds only git and git-annex, so a run that gets past the
 * preflight stops at the required-tools check, before any step that could reach GitHub, S3 or
 * NEMAR. The dataset is a real git-annex repository on its adjusted branch; `origin` is a local
 * bare repository that a "bot" clone commits to, as NEMAR's pipeline commits to main.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "bun";
import { pushToGitHub } from "../src/lib/git-annex/clone-push";
import { makeScratch, run, writeFile } from "./helpers/annex-repo";
import { stripAnsi } from "./helpers/isolated-cli";

setDefaultTimeout(180_000);
const CLI_ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const scratch = makeScratch("nemar-upload-integrate-cli");
const PREFLIGHT = "Screening for identifiers on this machine";
/** A line the preflight prints on stdout, the stream the integration step prints on. */
const PREFLIGHT_STDOUT = "Recordings read:";
const INTEGRATED = "origin/main integrated (git annex merge); validating that tree";

interface Recorded {
  method: string;
  pathname: string;
}
const requests: Recorded[] = [];
let server: ReturnType<typeof Bun.serve>;
let configDir: string;
let toolsPath: string;

beforeAll(async () => {
  if ((await run(["git", "annex", "version"])).exitCode !== 0) {
    throw new Error("git-annex is required for this test file");
  }
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/notices") return Response.json({ notices: [] });
      requests.push({ method: req.method, pathname: url.pathname });
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  configDir = join(scratch.root, "config");
  mkdirSync(configDir);
  writeFileSync(
    join(configDir, "config.json"),
    JSON.stringify({
      activeAccount: "uploader",
      // The sandbox flag is a cache the upload reads before asking the backend.
      accounts: {
        uploader: {
          apiKey: "standin-key",
          apiUrl: `http://localhost:${server.port}`,
          sandboxCompleted: true,
        },
      },
    }),
  );
  // Outside the scratch tree: its cleanup makes every entry writable with chmod, which follows
  // a symlink and would change the real binaries' modes. rmSync below removes only the links.
  toolsPath = mkdtempSync(join(tmpdir(), "nemar-upload-integrate-tools-"));
  for (const tool of ["git", "git-annex"]) {
    const found = Bun.which(tool);
    if (!found) throw new Error(`${tool} not found`);
    symlinkSync(found, join(toolsPath, tool));
  }
});

afterAll(() => {
  server?.stop(true);
  if (toolsPath) rmSync(toolsPath, { recursive: true, force: true });
  scratch.cleanup();
});

async function ok(cmd: string[], cwd?: string): Promise<string> {
  const r = await run(cmd, cwd);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

let counter = 0;

/** A deposit on adjusted/main(unlocked) already pushed to a bare origin, and a bot clone. */
async function deposit(name: string, options: { existing: boolean }) {
  counter += 1;
  const root = join(scratch.root, `${name}-${counter}`);
  const bare = join(root, "remote.git");
  mkdirSync(bare, { recursive: true });
  await ok(["git", "init", "-q", "--bare", "-b", "main"], bare);
  const repo = join(root, "deposit");
  mkdirSync(repo);
  await ok(["git", "init", "-q", "-b", "main"], repo);
  await ok(["git", "config", "user.email", "t@example.invalid"], repo);
  await ok(["git", "config", "user.name", "Test"], repo);
  await ok(["git", "annex", "init", "-q", "deposit"], repo);
  writeFile(repo, "dataset_description.json", '{"Name":"t","BIDSVersion":"1.9.0"}\n');
  writeFile(repo, "README.md", "readme\n");
  writeFile(repo, "participants.tsv", "participant_id\nsub-01\n");
  await ok(["git", "add", "."], repo);
  await ok(["git", "commit", "-qm", "init"], repo);
  await ok(["git", "annex", "adjust", "--unlock"], repo);
  await ok(["git", "remote", "add", "origin", bare], repo);
  const first = await pushToGitHub(repo, "origin");
  if (!first.success) throw new Error(`first push failed: ${first.error}`);
  // .nemar/ is local state, kept out of git as the upload does; config.json is what marks a
  // dataset that already exists.
  writeFile(repo, ".git/info/exclude", ".nemar/\n");
  if (options.existing) {
    writeFile(
      repo,
      ".nemar/config.json",
      JSON.stringify({
        dataset_id: "nm000000",
        github_url: "https://example.invalid/nm000000",
        ssh_url: "git@example.invalid:nm000000.git",
        s3_prefix: "nm000000",
        s3_config: { bucket: "b", region: "r", public_url: "https://example.invalid" },
        created_at: "2026-11-13T00:00:00.000Z",
      }),
    );
  }
  const bot = join(root, "bot");
  await ok(["git", "clone", "-q", bare, bot]);
  await ok(["git", "config", "user.email", "bot@example.invalid"], bot);
  await ok(["git", "config", "user.name", "nemar-bot"], bot);
  return { repo, bot };
}

async function botCommit(bot: string, path: string, content: string): Promise<string> {
  writeFile(bot, path, content);
  await ok(["git", "add", path], bot);
  await ok(["git", "commit", "-qm", "Update NEMAR metadata (pipeline: validated) [skip ci]"], bot);
  await ok(["git", "push", "-q", "origin", "main"], bot);
  return ok(["git", "rev-parse", "HEAD"], bot);
}

async function upload(repo: string, args: string[] = []) {
  requests.length = 0;
  const proc = spawn({
    cmd: [process.execPath, "run", CLI_ENTRY, "dataset", "upload", repo, "--yes", ...args],
    cwd: scratch.root,
    env: {
      PATH: toolsPath,
      HOME: scratch.root,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      NEMAR_CONFIG_DIR: configDir,
      NEMAR_NO_UPDATE_CHECK: "1",
      NEMAR_NO_BROWSER: "1",
      NO_COLOR: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { output: stripAnsi(`${stdout}\n${stderr}`), stdout: stripAnsi(stdout), exitCode };
}

/** Whether `commit` is in the deposit's current branch. */
async function contains(repo: string, commit: string): Promise<boolean> {
  return (await run(["git", "merge-base", "--is-ancestor", commit, "HEAD"], repo)).exitCode === 0;
}

/** Requests other than reading the signed-in user: anything that would start an upload. */
function uploadRequests(): Recorded[] {
  return requests.filter((r) => !(r.method === "GET" && r.pathname.startsWith("/users/")));
}

describe("dataset upload integrates a moved main before the gates (#2140)", () => {
  test("existing dataset: integrated before the identifier preflight, then the run goes on", async () => {
    const { repo, bot } = await deposit("existing", { existing: true });
    const botTip = await botCommit(bot, ".nemar-metadata.json", '{"v":1}\n');

    const r = await upload(repo);
    expect(r.output).toContain(INTEGRATED);
    expect(r.output).toContain(PREFLIGHT);
    // Order within one stream (stdout and stderr are read separately).
    expect(r.stdout).toContain(PREFLIGHT_STDOUT);
    expect(r.stdout.indexOf(INTEGRATED)).toBeLessThan(r.stdout.indexOf(PREFLIGHT_STDOUT));
    // It stops later, at the required-tools check (PATH has only git and git-annex), which
    // comes after the preflight and before the BIDS validation; nothing was uploaded.
    expect(r.output).toContain("Missing required tools");
    expect(r.exitCode).toBe(1);
    expect(await contains(repo, botTip)).toBe(true);
    expect(uploadRequests()).toEqual([]);
  });

  test("a conflict stops the upload with exit 1, before the preflight and before any upload", async () => {
    const { repo, bot } = await deposit("conflict", { existing: true });
    await botCommit(bot, "participants.tsv", "participant_id\nsub-02\n");
    writeFile(repo, "participants.tsv", "participant_id\nsub-03\n");
    await ok(["git", "add", "participants.tsv"], repo);
    await ok(["git", "commit", "-qm", "local"], repo);
    const head = await ok(["git", "rev-parse", "HEAD"], repo);

    const r = await upload(repo);
    expect(r.exitCode).toBe(1);
    expect(r.output).toContain("origin/main could not be integrated before validation");
    expect(r.output).toContain("participants.tsv");
    expect(r.output).toContain("Nothing was uploaded or pushed");
    expect(r.output).not.toContain(PREFLIGHT);
    expect(r.output).not.toContain("Validating BIDS");
    expect(await ok(["git", "rev-parse", "HEAD"], repo)).toBe(head);
    expect(uploadRequests()).toEqual([]);
  });

  test("new dataset (no .nemar/config.json): nothing fetched or merged", async () => {
    const { repo, bot } = await deposit("new", { existing: false });
    const botTip = await botCommit(bot, ".nemar-metadata.json", '{"v":1}\n');
    const head = await ok(["git", "rev-parse", "HEAD"], repo);

    const r = await upload(repo);
    expect(r.output).not.toContain("Integrating origin/main");
    expect(r.output).toContain(PREFLIGHT);
    expect(await ok(["git", "rev-parse", "HEAD"], repo)).toBe(head);
    expect(await contains(repo, botTip)).toBe(false);
    expect(uploadRequests()).toEqual([]);
  });

  test("--dry-run: nothing fetched or merged", async () => {
    const { repo, bot } = await deposit("dry-run", { existing: true });
    const botTip = await botCommit(bot, ".nemar-metadata.json", '{"v":1}\n');
    const head = await ok(["git", "rev-parse", "HEAD"], repo);

    const r = await upload(repo, ["--dry-run"]);
    expect(r.output).toContain("Dry run: origin is not fetched or merged");
    expect(r.output).not.toContain("Integrating origin/main");
    expect(await ok(["git", "rev-parse", "HEAD"], repo)).toBe(head);
    expect(await contains(repo, botTip)).toBe(false);
    // The remote-tracking ref did not move either: there was no fetch.
    expect(
      (await run(["git", "merge-base", "--is-ancestor", botTip, "origin/main"], repo)).exitCode,
    ).not.toBe(0);
    expect(uploadRequests()).toEqual([]);
  });
});
