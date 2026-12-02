/**
 * Adjusted-branch push (#2140): a push from a git-annex adjusted branch that is
 * refused because the remote main moved is integrated with `git annex merge` and retried; a
 * conflict stops cleanly (paths named, no markers, no MERGE_HEAD, HEAD unchanged). Real git and
 * git-annex against a local bare remote; no network, no NEMAR.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  describeIntegrationFailure,
  integrateRemoteIntoAdjustedBranch,
  pushToGitHub,
} from "../src/lib/git-annex/clone-push";
import { integrateRemoteBeforeValidationStep } from "../src/lib/upload/integrate-remote";
import { makeScratch, run, writeFile } from "./helpers/annex-repo";
import { installGitShim } from "./helpers/git-shim";

const scratch = makeScratch("nemar-adjusted-push");
const ADJ = "adjusted/main(unlocked)";
// A local .nemar/config.json of the shape the upload writes; never sent anywhere.
const CONFIG_FIXTURE = JSON.stringify({
  dataset_id: "nm000000",
  github_url: "https://example.invalid/nm000000",
  ssh_url: "git@example.invalid:nm000000.git",
  s3_prefix: "nm000000",
  s3_config: { bucket: "b", region: "r", public_url: "https://example.invalid" },
  created_at: "2026-11-13T00:00:00.000Z",
});

async function ok(cmd: string[], cwd?: string): Promise<string> {
  const r = await run(cmd, cwd);
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

let counter = 0;
function fresh(name: string): string {
  counter++;
  const dir = join(scratch.root, `${name}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function bytes(n: number, seed: number): Buffer {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed * 7) % 251;
  return out;
}

/**
 * The upload's layout: a deposit repo on adjusted/main(unlocked) whose adjusted branch was
 * pushed to the bare remote's main (as `nemar dataset upload` does), plus a "bot" clone that
 * can commit to main the way NEMAR's pipeline does.
 */
async function depositWithRemote(name: string) {
  const root = fresh(name);
  const bare = join(root, "remote.git");
  mkdirSync(bare);
  await ok(["git", "init", "-q", "--bare", "-b", "main"], bare);
  const repo = join(root, "deposit");
  mkdirSync(repo);
  await ok(["git", "init", "-q", "-b", "main"], repo);
  await ok(["git", "config", "user.email", "t@example.invalid"], repo);
  await ok(["git", "config", "user.name", "Test"], repo);
  await ok(["git", "annex", "init", "-q", "nemar-deposit"], repo);
  writeFile(repo, "README.md", "readme\n");
  writeFile(repo, "participants.tsv", "participant_id\nsub-01\n");
  await ok(["git", "add", "."], repo);
  await ok(["git", "commit", "-qm", "init"], repo);
  await ok(["git", "annex", "adjust", "--unlock"], repo);
  writeFile(repo, "data1.edf", bytes(20000, 1));
  await ok(["git", "annex", "add", "data1.edf"], repo);
  await ok(["git", "commit", "-qm", "data1"], repo);
  await ok(["git", "remote", "add", "origin", bare], repo);
  const first = await pushToGitHub(repo, "origin");
  if (!first.success) throw new Error(`first push failed: ${first.error}`);

  const bot = join(root, "bot");
  await ok(["git", "clone", "-q", bare, bot]);
  await ok(["git", "config", "user.email", "bot@example.invalid"], bot);
  await ok(["git", "config", "user.name", "nemar-bot"], bot);
  return { root, bare, repo, bot };
}

async function botCommit(bot: string, files: Record<string, string>, message: string) {
  for (const [path, content] of Object.entries(files)) {
    writeFile(bot, path, content);
    await ok(["git", "add", path], bot);
  }
  await ok(["git", "commit", "-qm", message], bot);
  await ok(["git", "push", "-q", "origin", "main"], bot);
}

/** The local record of a dataset that already exists (.nemar/ kept out of git, as the upload does). */
function markExistingDataset(repo: string): void {
  writeFile(repo, ".git/info/exclude", ".nemar/\n");
  writeFile(repo, ".nemar/config.json", CONFIG_FIXTURE);
}

async function repoState(repo: string) {
  const head = (await ok(["git", "rev-parse", "HEAD"], repo)).trim();
  const branch = (await ok(["git", "symbolic-ref", "--short", "HEAD"], repo)).trim();
  const mergeHead =
    (await run(["git", "rev-parse", "-q", "--verify", "MERGE_HEAD"], repo)).exitCode === 0;
  const unmerged = (await ok(["git", "ls-files", "-u"], repo)).trim();
  // Read twice: an unlocked annexed file left as a pointer is filled in by the first git
  // command's filter process, which then cannot update the index; only a later status shows
  // that as " M" (git-annex 10.20251029 on Linux), so the first read alone can miss it.
  await ok(["git", "status", "--porcelain"], repo);
  const status = (await ok(["git", "status", "--porcelain"], repo)).trim();
  const markers = await run(["git", "grep", "-n", "-I", "-E", "^(<<<<<<<|>>>>>>>) "], repo);
  const files = (await ok(["git", "ls-tree", "-r", "--name-only", "HEAD"], repo))
    .trim()
    .split("\n");
  return { head, branch, mergeHead, unmerged, status, markers: markers.exitCode === 0, files };
}

/**
 * Annexed data changed on both sides, integrated with a git that has no
 * `merge-tree --write-tree`, so git-annex's .variant- resolution happens and is rolled back.
 * The shim answers that one call with exit 129 (git's usage error), runs `extraShim` (shell
 * lines that may answer other calls), and hands every other call to the real git.
 */
async function variantRollback(name: string, extraShim: string) {
  const { root, repo, bot } = await depositWithRemote(name);
  await botCommit(
    bot,
    {
      "data1.edf":
        "/annex/objects/SHA256E-s5--0000000000000000000000000000000000000000000000000000000000000000.edf\n",
    },
    "remote data edit",
  );
  await ok(["git", "rm", "-q", "--cached", "data1.edf"], repo);
  writeFile(repo, "data1.edf", bytes(21000, 4));
  await ok(["git", "annex", "add", "data1.edf"], repo);
  await ok(["git", "commit", "-qm", "local data edit"], repo);
  const before = await repoState(repo);
  const mainBefore = (await ok(["git", "rev-parse", "refs/heads/main"], repo)).trim();
  const realGit = (await ok(["bash", "-c", "command -v git"])).trim();
  const shimDir = join(root, "shim");
  mkdirSync(shimDir);
  writeFile(
    shimDir,
    "git",
    `#!/usr/bin/env bash\nif [ "$1" = merge-tree ]; then echo "usage: shim" >&2; exit 129; fi\n${extraShim}exec ${realGit} "$@"\n`,
  );
  chmodSync(join(shimDir, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${savedPath}`;
  let r: Awaited<ReturnType<typeof integrateRemoteIntoAdjustedBranch>>;
  try {
    r = await integrateRemoteIntoAdjustedBranch(repo, "origin", ADJ, "main");
  } finally {
    if (savedPath === undefined) Reflect.deleteProperty(process.env, "PATH");
    else process.env.PATH = savedPath;
  }
  return { repo, r, before, mainBefore };
}

beforeAll(async () => {
  if ((await run(["git", "annex", "version"])).exitCode !== 0) {
    throw new Error("git-annex is required for this test file");
  }
});

afterAll(() => scratch.cleanup());

describe("#2140 adjusted-branch push integrates a moved main", () => {
  test("(A) bot commit on main: push integrates with git annex merge and succeeds", async () => {
    const { repo, bare, bot } = await depositWithRemote("bot-moved");
    await botCommit(
      bot,
      { ".nemar/metadata.json": '{"v":1}\n' },
      "Update NEMAR metadata (pipeline: validated) [skip ci]",
    );
    writeFile(repo, "data2.edf", bytes(20000, 2));
    await ok(["git", "annex", "add", "data2.edf"], repo);
    await ok(["git", "commit", "-qm", "data2"], repo);

    const result = await pushToGitHub(repo, "origin");
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);

    const state = await repoState(repo);
    expect(state.branch).toBe(ADJ);
    const remoteMain = (await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim();
    expect(remoteMain).toBe(state.head);
    expect(state.files).toContain(".nemar/metadata.json");
    expect(state.files).toContain("data2.edf");
    expect(state.files.some((f) => f.includes(".variant-"))).toBe(false);
    // Unlocked pointer files stay files (mode 100644), not symlinks, on main.
    const modes = await ok(["git", "--git-dir", bare, "ls-tree", "main", "data1.edf", "data2.edf"]);
    expect(
      modes
        .split("\n")
        .filter(Boolean)
        .every((l) => l.startsWith("100644")),
    ).toBe(true);
    // The bot's commit is in the pushed history: nothing was overwritten.
    const botTip = (await ok(["git", "rev-parse", "HEAD"], bot)).trim();
    expect(
      (await run(["git", "--git-dir", bare, "merge-base", "--is-ancestor", botTip, "main"]))
        .exitCode,
    ).toBe(0);
  }, 120_000);

  test("(B) conflicting README: clean stop naming the path, nothing changed or pushed", async () => {
    const { repo, bare, bot } = await depositWithRemote("readme-conflict");
    await botCommit(bot, { "README.md": "readme from remote\n" }, "remote edit");
    writeFile(repo, "README.md", "readme from deposit\n");
    await ok(["git", "add", "README.md"], repo);
    await ok(["git", "commit", "-qm", "local edit"], repo);
    const before = await repoState(repo);
    const remoteBefore = (await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim();

    const result = await pushToGitHub(repo, "origin");
    expect(result.success).toBe(false);
    expect(result.error).toContain("README.md");
    expect(result.error).toContain("could not be integrated");

    const after = await repoState(repo);
    expect(after.head).toBe(before.head);
    expect(after.branch).toBe(ADJ);
    expect(after.mergeHead).toBe(false);
    expect(after.unmerged).toBe("");
    expect(after.status).toBe("");
    expect(after.markers).toBe(false);
    expect((await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim()).toBe(remoteBefore);
  }, 120_000);

  test("(B2) annexed data changed on both sides: stop, no .variant- files", async () => {
    const { repo, bot } = await depositWithRemote("data-conflict");
    // The bot clone has no annex content; replacing the pointer file in git is a change to
    // the same path on the remote side.
    await botCommit(
      bot,
      {
        "data1.edf":
          "/annex/objects/SHA256E-s5--0000000000000000000000000000000000000000000000000000000000000000.edf\n",
      },
      "remote data edit",
    );
    await ok(["git", "rm", "-q", "--cached", "data1.edf"], repo);
    writeFile(repo, "data1.edf", bytes(21000, 3));
    await ok(["git", "annex", "add", "data1.edf"], repo);
    await ok(["git", "commit", "-qm", "local data edit"], repo);
    const before = await repoState(repo);

    const direct = await integrateRemoteIntoAdjustedBranch(repo, "origin", ADJ, "main");
    expect(direct.success).toBe(false);
    if (!direct.success) {
      expect(direct.kind).toBe("conflict");
      expect(direct.conflicts.some((p) => p.startsWith("data1.edf"))).toBe(true);
      expect(describeIntegrationFailure(direct)).toContain("data1.edf");
    }
    const after = await repoState(repo);
    expect(after.head).toBe(before.head);
    expect(after.files.some((f) => f.includes(".variant-"))).toBe(false);
    expect(after.mergeHead).toBe(false);
    expect(after.status).toBe("");
  }, 120_000);

  test("(B3) without the merge-tree pre-check (git < 2.38): git-annex's .variant- resolution is undone", async () => {
    const { repo, r, before, mainBefore } = await variantRollback("variant-rollback", "");
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.kind).toBe("conflict");
      expect(r.error).toContain(".variant-");
      expect(r.error).toContain("unchanged");
    }
    const after = await repoState(repo);
    expect(after.head).toBe(before.head);
    expect(after.branch).toBe(ADJ);
    expect(after.files.some((f) => f.includes(".variant-"))).toBe(false);
    expect(readdirSync(repo).some((f) => f.includes(".variant-"))).toBe(false);
    expect(after.mergeHead).toBe(false);
    expect(after.status).toBe("");
    expect((await ok(["git", "rev-parse", "refs/heads/main"], repo)).trim()).toBe(mainBefore);
  }, 120_000);

  test("(B4) a rollback whose git-annex steps silently do nothing is not reported as unchanged", async () => {
    // `git annex smudge --update` and `git annex restage` exit 0 and do nothing: only the
    // work-tree check can tell that the annexed file was not put back cleanly.
    const { r } = await variantRollback(
      "variant-silent",
      'if [ "$1" = annex ] && { [ "$2" = smudge ] || [ "$2" = restage ]; }; then exit 0; fi\n',
    );
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error).toContain("NOT back in its previous state");
      expect(r.error).not.toContain("the branch and work tree are unchanged");
    }
  }, 120_000);

  test("(B5) a git-annex without restage: the step is skipped and the message says why", async () => {
    const { r } = await variantRollback(
      "variant-no-restage",
      'if [ "$1" = annex ] && [ "$2" = restage ]; then echo "Invalid argument restage" >&2; exit 1; fi\n',
    );
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error).toContain("git annex restage was skipped: this git-annex predates it");
      expect(r.error).not.toContain("the branch and work tree are unchanged");
    }
  }, 120_000);

  test("remote tip already in HEAD: up-to-date, nothing changes", async () => {
    const { repo } = await depositWithRemote("up-to-date");
    const before = await repoState(repo);
    const r = await integrateRemoteIntoAdjustedBranch(repo, "origin", ADJ, "main");
    expect(r).toEqual({ success: true, outcome: "up-to-date" });
    expect((await repoState(repo)).head).toBe(before.head);
  }, 120_000);
});

describe("#2140 upload integrates origin/main before validation", () => {
  test("existing dataset (.nemar/config.json): integrated before the gates run", async () => {
    const { repo, bot } = await depositWithRemote("prevalidation");
    markExistingDataset(repo);
    await botCommit(bot, { CHANGES: "1.0.0 bot\n" }, "bot");
    const step = await integrateRemoteBeforeValidationStep(repo, {});
    expect(step.status).toBe("ok");
    if (step.status === "ok") expect(step.value).toBe("integrated");
    expect((await repoState(repo)).files).toContain("CHANGES");
    expect(existsSync(join(repo, "CHANGES"))).toBe(true);
  }, 120_000);

  test("new dataset (no config) and dry run: nothing fetched or merged", async () => {
    const { repo, bot } = await depositWithRemote("prevalidation-skip");
    await botCommit(bot, { CHANGES: "1.0.0 bot\n" }, "bot");
    const before = (await repoState(repo)).head;
    const fresh = await integrateRemoteBeforeValidationStep(repo, {});
    expect(fresh).toEqual({ status: "ok", value: "skipped-new-dataset" });
    markExistingDataset(repo);
    const dry = await integrateRemoteBeforeValidationStep(repo, { dryRun: true });
    expect(dry).toEqual({ status: "ok", value: "skipped-dry-run" });
    expect((await repoState(repo)).head).toBe(before);
  }, 120_000);

  test("conflict before validation: the upload stops (FAIL), tree unchanged", async () => {
    const { repo, bot } = await depositWithRemote("prevalidation-conflict");
    markExistingDataset(repo);
    await botCommit(bot, { "participants.tsv": "participant_id\nsub-02\n" }, "bot");
    writeFile(repo, "participants.tsv", "participant_id\nsub-03\n");
    await ok(["git", "add", "participants.tsv"], repo);
    await ok(["git", "commit", "-qm", "local"], repo);
    const before = await repoState(repo);
    const step = await integrateRemoteBeforeValidationStep(repo, {});
    expect(step.status).toBe("fail");
    const after = await repoState(repo);
    expect(after.head).toBe(before.head);
    expect(after.markers).toBe(false);
    expect(after.mergeHead).toBe(false);
    expect(after.status).toBe("");
  }, 120_000);
});

/**
 * A server that refuses every push of main with git's "fetch first" wording, as when main moves
 * again during the push. With `advance`, the hook also moves main itself (a new commit on the same
 * tree, outside the receive quarantine), so each integration has something new to merge; `accept`
 * lets the push through from that refusal on.
 */
function refuseMain(bare: string, options: { advance: boolean; acceptFrom?: number }): void {
  const counter = join(bare, "refusals");
  const lines = [
    "#!/bin/sh",
    `n=$(( $(cat '${counter}' 2>/dev/null || echo 0) + 1 )); echo "$n" > '${counter}'`,
  ];
  if (options.acceptFrom !== undefined) lines.push(`[ "$n" -ge ${options.acceptFrom} ] && exit 0`);
  lines.push('echo "test hook: main moved again (fetch first)" >&2');
  if (options.advance) {
    lines.push(
      "unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "export GIT_AUTHOR_NAME=bot GIT_AUTHOR_EMAIL=bot@example.invalid GIT_COMMITTER_NAME=bot GIT_COMMITTER_EMAIL=bot@example.invalid",
      "tip=$(git rev-parse refs/heads/main)",
      'next=$(git commit-tree "$tip^{tree}" -p "$tip" -m "bot $n")',
      'git update-ref refs/heads/main "$next" "$tip"',
    );
  }
  lines.push("exit 1", "");
  writeFile(bare, "hooks/pre-receive", lines.join("\n"));
  chmodSync(join(bare, "hooks", "pre-receive"), 0o755);
}

async function localCommit(repo: string, name: string): Promise<void> {
  writeFile(repo, name, `${name}\n`);
  await ok(["git", "add", name], repo);
  await ok(["git", "commit", "-qm", name], repo);
}

describe("#2140 adjusted-branch push: the retry loop", () => {
  test("a rejection integrating cannot cure (remote tip already in HEAD) is reported as it is", async () => {
    const { repo, bare } = await depositWithRemote("loop-uncurable");
    await localCommit(repo, "CHANGES");
    refuseMain(bare, { advance: false });
    const remoteBefore = (await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim();
    const before = (await repoState(repo)).head;

    const result = await pushToGitHub(repo, "origin");
    expect(result.success).toBe(false);
    expect(result.error).toContain("test hook: main moved again");
    expect(result.error).not.toContain("retry cycle");
    expect((await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim()).toBe(remoteBefore);
    expect((await repoState(repo)).head).toBe(before);
  }, 120_000);

  test("rejected again after each integration: bounded, and the error names the retries", async () => {
    const { repo, bare } = await depositWithRemote("loop-bounded");
    await localCommit(repo, "CHANGES");
    refuseMain(bare, { advance: true });

    const result = await pushToGitHub(repo, "origin");
    expect(result.success).toBe(false);
    expect(result.error).toContain("still rejected after 3 fetch+git annex merge retry cycle(s)");
    // Four pushes were refused (the first and one per retry), and nothing was forced.
    expect((await ok(["cat", join(bare, "refusals")])).trim()).toBe("4");
    const state = await repoState(repo);
    expect(state.branch).toBe(ADJ);
    expect(state.mergeHead).toBe(false);
    expect(state.status).toBe("");
  }, 180_000);

  test("rejected a second time after one integration, then accepted: main carries both sides", async () => {
    const { repo, bare } = await depositWithRemote("loop-second");
    await localCommit(repo, "CHANGES");
    refuseMain(bare, { advance: true, acceptFrom: 3 });

    const result = await pushToGitHub(repo, "origin");
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect((await ok(["cat", join(bare, "refusals")])).trim()).toBe("3");
    const head = (await repoState(repo)).head;
    expect((await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim()).toBe(head);
    expect((await repoState(repo)).files).toContain("CHANGES");
  }, 180_000);

  test("the git-annex check after an integration fails: stop before main is updated", async () => {
    const { root, repo, bare, bot } = await depositWithRemote("loop-refreshed");
    await botCommit(bot, { ".nemar/metadata.json": '{"v":1}\n' }, "bot");
    await localCommit(repo, "CHANGES");
    const remoteBefore = (await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim();
    // The second look at the remote git-annex branch (the one after the integration) runs where
    // git may not use the local transport, so it fails as an unreachable remote would.
    const restore = installGitShim(root, [
      { match: "ls-remote --heads", fromCall: 2, env: { GIT_ALLOW_PROTOCOL: "https" } },
    ]);
    let result: Awaited<ReturnType<typeof pushToGitHub>>;
    try {
      result = await pushToGitHub(repo, "origin");
    } finally {
      restore();
    }
    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "Push stopped before the main branch was updated because the remote git-annex branch could not be checked.",
    );
    expect((await ok(["git", "--git-dir", bare, "rev-parse", "main"])).trim()).toBe(remoteBefore);
    // The integration itself happened: the bot's commit is in the local branch.
    expect((await repoState(repo)).files).toContain(".nemar/metadata.json");
  }, 120_000);
});

describe("#2140 integrateRemoteIntoAdjustedBranch: the other outcomes", () => {
  test("fetch failure: kind fetch, nothing changed", async () => {
    const { root, repo } = await depositWithRemote("direct-fetch");
    await ok(["git", "remote", "set-url", "origin", join(root, "no-such-remote.git")], repo);
    const before = (await repoState(repo)).head;
    const r = await integrateRemoteIntoAdjustedBranch(repo, "origin", ADJ, "main");
    expect(r.success).toBe(false);
    if (!r.success) expect(r.kind).toBe("fetch");
    expect((await repoState(repo)).head).toBe(before);
  }, 120_000);

  test("the remote has no main: no-remote-branch", async () => {
    const { root, repo } = await depositWithRemote("direct-empty");
    const empty = join(root, "empty.git");
    mkdirSync(empty);
    await ok(["git", "init", "-q", "--bare", "-b", "main"], empty);
    await ok(["git", "remote", "set-url", "origin", empty], repo);
    await ok(["git", "update-ref", "-d", "refs/remotes/origin/main"], repo);
    const r = await integrateRemoteIntoAdjustedBranch(repo, "origin", ADJ, "main");
    expect(r).toEqual({ success: true, outcome: "no-remote-branch" });
  }, 120_000);

  test("HEAD is not on the named adjusted branch: kind state, nothing fetched or merged", async () => {
    const { repo, bot } = await depositWithRemote("direct-state");
    await botCommit(bot, { CHANGES: "bot\n" }, "bot");
    const before = (await repoState(repo)).head;
    const r = await integrateRemoteIntoAdjustedBranch(
      repo,
      "origin",
      "adjusted/other(unlocked)",
      "main",
    );
    expect(r.success).toBe(false);
    if (!r.success) expect(r.kind).toBe("state");
    expect((await repoState(repo)).head).toBe(before);
    expect((await repoState(repo)).files).not.toContain("CHANGES");
  }, 120_000);
});

describe("#2140 integrateRemoteBeforeValidationStep: the skips", () => {
  test("fetch failure only warns: skipped-fetch-failed, the upload continues", async () => {
    const { root, repo } = await depositWithRemote("step-fetch");
    markExistingDataset(repo);
    await ok(["git", "remote", "set-url", "origin", join(root, "no-such-remote.git")], repo);
    expect(await integrateRemoteBeforeValidationStep(repo, {})).toEqual({
      status: "ok",
      value: "skipped-fetch-failed",
    });
  }, 120_000);

  test("no origin remote: skipped-no-remote", async () => {
    const { repo } = await depositWithRemote("step-no-remote");
    markExistingDataset(repo);
    await ok(["git", "remote", "remove", "origin"], repo);
    expect(await integrateRemoteBeforeValidationStep(repo, {})).toEqual({
      status: "ok",
      value: "skipped-no-remote",
    });
  }, 120_000);

  test("not on an adjusted branch: skipped-not-adjusted", async () => {
    const repo = fresh("step-plain");
    await ok(["git", "init", "-q", "-b", "main"], repo);
    await ok(["git", "config", "user.email", "t@example.invalid"], repo);
    await ok(["git", "config", "user.name", "Test"], repo);
    await localCommit(repo, "README.md");
    markExistingDataset(repo);
    expect(await integrateRemoteBeforeValidationStep(repo, {})).toEqual({
      status: "ok",
      value: "skipped-not-adjusted",
    });
  }, 120_000);
});
