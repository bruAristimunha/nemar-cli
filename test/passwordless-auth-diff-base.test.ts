/**
 * The email-path step of `.github/workflows/passwordless-auth.yml` decides whether the live
 * passwordless suite runs after a dev deploy. It diffs the deployed head against the commit the
 * workflow's last successful run covered, so a push whose deploy was cancelled is covered by the
 * next run, and falls back to the first parent when there is no usable earlier run (#1427).
 *
 * These tests execute the step's own `run:` script, read out of the workflow, with `bash` against
 * a real temporary git repository and a stand-in `gh` first on PATH. The stand-in prints what the
 * real `gh api ... --jq` would print (the run list as `id:sha` lines, then the path step's
 * conclusion), so the jq filters themselves are not exercised here; what is exercised is the
 * script's choice of base, its fallback, and its failure on a failed lookup.
 *
 * CI TIER: process. It spawns git and bash against temporary repositories, and a file that spawns
 * processes does not belong in a `unit-pure` shard. It holds none of the markers that route a file
 * to the integration tier.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const WORKFLOW = new URL("../.github/workflows/passwordless-auth.yml", import.meta.url).pathname;
const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];

interface Step {
  id?: string;
  run?: string;
  env?: Record<string, string>;
}
const job = (
  parse(readFileSync(WORKFLOW, "utf8")) as {
    jobs: Record<string, { steps: Step[] }>;
  }
).jobs["passwordless-auth-test"];
const step = job?.steps.find((s) => s.id === "paths");
const SCRIPT = step?.run ?? "";
const EMAIL_PATHS = step?.env?.EMAIL_PATHS ?? "";

let root: string;
let repo: string;
let bin: string;
let shas: { a: string; b: string; c: string; orphan: string };

function git(...args: string[]): string {
  const r = Bun.spawnSync(["git", ...IDENTITY, ...args], { cwd: repo, env: baseEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function baseEnv(): Record<string, string> {
  return {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  };
}

function commitFile(rel: string, text: string, message: string): string {
  const p = join(repo, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

interface Outcome {
  exitCode: number;
  stdout: string;
  outputs: string;
}

/** Run the step with the stand-in gh answering `runs` (the `id:sha` lines) and `covered`. */
function runStep(stand: { runs?: string; covered?: string; fail?: boolean }): Outcome {
  const out = join(root, `out-${Math.random().toString(36).slice(2)}`);
  writeFileSync(out, "");
  const r = Bun.spawnSync(["bash", "-c", SCRIPT], {
    cwd: repo,
    env: {
      ...baseEnv(),
      HEAD_SHA: shas.c,
      EMAIL_PATHS,
      GITHUB_OUTPUT: out,
      GH_REPO: "example/repo",
      GH_TOKEN: "unused",
      FAKE_RUNS: stand.runs ?? "",
      FAKE_COVERED: stand.covered ?? "",
      FAKE_FAIL: stand.fail ? "1" : "",
    },
  });
  return {
    exitCode: r.exitCode ?? -1,
    stdout: r.stdout.toString() + r.stderr.toString(),
    outputs: readFileSync(out, "utf8"),
  };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "pl-diff-base-"));
  repo = join(root, "repo");
  bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  writeFileSync(join(root, "gitconfig"), "");
  // The stand-in gh: the run list, then the covered-step conclusion, or a failed lookup.
  writeFileSync(
    join(bin, "gh"),
    [
      "#!/bin/bash",
      'case "$*" in',
      '  *"/actions/workflows/passwordless-auth.yml/runs"*)',
      '    [ -n "$FAKE_FAIL" ] && { echo "HTTP 502" >&2; exit 1; }',
      '    [ -n "$FAKE_RUNS" ] && printf "%s\\n" "$FAKE_RUNS"; exit 0 ;;',
      '  *"/actions/runs/"*"/jobs"*) printf "%s\\n" "$FAKE_COVERED"; exit 0 ;;',
      '  *) echo "unexpected gh call: $*" >&2; exit 2 ;;',
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "gh"), 0o755);

  git("init", "-q", "-b", "dev");
  const a = commitFile("README", "root\n", "a");
  // B touches the email surface; C, the deployed head, does not.
  const b = commitFile("test/auth-passwordless.test.ts", "x\n", "b");
  const c = commitFile("other.ts", "y\n", "c");
  const tree = git("rev-parse", "HEAD^{tree}");
  const orphan = git("commit-tree", tree, "-m", "unrelated");
  shas = { a, b, c, orphan };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("the passwordless email-path step picks its diff base", () => {
  test("the script and the path list were found in the workflow", () => {
    expect(SCRIPT).toContain('git diff --name-only "$base" "$HEAD_SHA"');
    expect(EMAIL_PATHS).toContain("test/auth-passwordless.test.ts");
  });

  test("a covered earlier run that is an ancestor: diffs from its commit", () => {
    const r = runStep({ runs: `9:${shas.a}`, covered: "success" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(`Diffing against ${shas.a}`);
    // A..C includes B's change to the suite, which the first parent alone would miss.
    expect(r.outputs).toBe("due=true\n");
  });

  test("a covered earlier run that is not an ancestor: the first parent", () => {
    const r = runStep({ runs: `9:${shas.orphan}`, covered: "success" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("diffing against the first parent");
    expect(r.outputs).toBe("due=false\n");
  });

  test("no earlier run: the first parent", () => {
    const r = runStep({});
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("No usable last successful run (none)");
    expect(r.outputs).toBe("due=false\n");
  });

  test("an earlier run whose path step did not run covered nothing: the first parent", () => {
    const r = runStep({ runs: `9:${shas.a}`, covered: "skipped" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("diffing against the first parent");
    expect(r.outputs).toBe("due=false\n");
  });

  test("a failed run lookup fails the step and decides nothing", () => {
    const r = runStep({ fail: true });
    expect(r.exitCode).not.toBe(0);
    expect(r.outputs).toBe("");
  });

  test("the first-parent control: B itself is caught against its parent", () => {
    const saved = shas.c;
    shas.c = shas.b;
    try {
      const r = runStep({});
      expect(r.outputs).toBe("due=true\n");
    } finally {
      shas.c = saved;
    }
  });
});
