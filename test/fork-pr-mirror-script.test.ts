/**
 * The mirror workflow's script, run for real (ADR 0149).
 *
 * `.github/workflows/mirror-fork-pr.yml` holds one bash step that checks a fork pull request,
 * fetches its head into an empty bare repository and pushes the reviewed commit to a new branch.
 * This file takes that step's script out of the parsed workflow and runs it in bash against a
 * local bare repository (standing in for GitHub's git endpoint, through the step's own
 * `REMOTE_URL`) with a stand-in `gh` first on PATH that answers from files and logs every call.
 * The environment is built from nothing: only the step's declared variables, PATH and HOME.
 *
 * CI TIER: process. It spawns bash, git and jq, and reaches no network.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const ROOT = new URL("..", import.meta.url).pathname;
const REPO = "nemarOrg/nemar-cli";
const FORK = "contributor/nemar-cli";
const PR = "7";

type Step = { name?: string; run?: string; env?: Record<string, string> };
const workflow = parse(
  readFileSync(join(ROOT, ".github/workflows/mirror-fork-pr.yml"), "utf8"),
) as {
  jobs: { mirror: { steps: Step[] } };
};
const step = workflow.jobs.mirror.steps.find((s) => s.run?.includes("refs/pull/"));
if (!step?.run || !step.env)
  throw new Error("mirror-fork-pr.yml has no step that fetches refs/pull/");
const SCRIPT = step.run;

let dir: string;
let origin: string;
let shaA: string;
let shaB: string;

function sh(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Contributor",
      GIT_AUTHOR_EMAIL: "contributor@example.test",
      GIT_COMMITTER_NAME: "Contributor",
      GIT_COMMITTER_EMAIL: "contributor@example.test",
    },
  });
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** The pull request the stand-in `gh` returns. */
function prJson(over: { state?: string; headRepo?: string | null; headSha: string }): string {
  return JSON.stringify({
    state: over.state ?? "open",
    head: {
      sha: over.headSha,
      repo: over.headRepo === null ? null : { full_name: over.headRepo ?? FORK },
    },
    base: { ref: "dev" },
    title: "Add a local Zarr reader",
    user: { login: "contributor" },
    html_url: `https://github.com/${REPO}/pull/${PR}`,
  });
}

interface Run {
  code: number;
  out: string;
  calls: string[];
  branches: string[];
}

/** Runs the workflow's script for one case in its own stand-in directory. */
function runMirror(
  name: string,
  pr: string,
  headSha: string,
  openPulls: unknown[] = [],
  token = "stand-in-token",
): Run {
  const caseDir = join(dir, name);
  const bin = join(caseDir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(caseDir, "pr.json"), pr);
  writeFileSync(join(caseDir, "open.json"), JSON.stringify(openPulls));
  const log = join(caseDir, "gh.log");
  writeFileSync(log, "");
  // The stand-in gh: logs its arguments, answers the three reads from files, and returns a
  // created pull request for the POST to /pulls. Anything else it does not know fails.
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "${log}"
args=" $* "
case "$args" in
  *" -X POST repos/${REPO}/pulls "*) echo '{"html_url":"https://github.com/${REPO}/pull/900","number":900}';;
  *" -X POST repos/${REPO}/issues/"*"/comments "*) echo '{}';;
  *" -X PATCH repos/${REPO}/pulls/"*) echo '{}';;
  *" --paginate repos/${REPO}/pulls?state=open&per_page=100 "*) cat "${join(caseDir, "open.json")}";;
  *" api repos/${REPO}/pulls/${PR} "*) cat "${join(caseDir, "pr.json")}";;
  *) echo "stand-in gh: unexpected call: $*" >&2; exit 97;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const script = join(caseDir, "step.sh");
  writeFileSync(script, SCRIPT);

  const toolDirs = ["git", "jq", "bash"].map((t) => {
    const p = Bun.which(t);
    if (!p) throw new Error(`${t} is not on PATH`);
    return dirname(p);
  });
  const env: Record<string, string> = {
    PATH: [bin, ...new Set([...toolDirs, "/usr/bin", "/bin"])].join(":"),
    HOME: caseDir,
    RUNNER_TEMP: caseDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GH_TOKEN: token,
    GH_REPO: REPO,
    REPO,
    REMOTE_URL: origin,
    PR_NUMBER: PR,
    HEAD_SHA: headSha,
    ACTOR: "maintainer",
  };
  const r = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", script], {
    env,
    cwd: caseDir,
  });
  const branches = sh([
    "git",
    "--git-dir",
    origin,
    "for-each-ref",
    "--format=%(refname)",
    "refs/heads/",
  ])
    .split("\n")
    .filter(Boolean);
  return {
    code: r.exitCode ?? -1,
    out: r.stdout.toString() + r.stderr.toString(),
    calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
    branches,
  };
}

function deleteBranches(): void {
  for (const ref of sh([
    "git",
    "--git-dir",
    origin,
    "for-each-ref",
    "--format=%(refname)",
    "refs/heads/contrib/",
  ])
    .split("\n")
    .filter(Boolean)) {
    sh(["git", "--git-dir", origin, "update-ref", "-d", ref]);
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fork-pr-mirror-"));
  origin = join(dir, "origin.git");
  const work = join(dir, "work");
  sh(["git", "init", "--quiet", "--bare", origin]);
  sh(["git", "init", "--quiet", "-b", "main", work]);
  writeFileSync(join(work, "a.txt"), "reviewed\n");
  sh(["git", "add", "a.txt"], work);
  sh(["git", "commit", "--quiet", "-m", "reviewed commit"], work);
  shaA = sh(["git", "rev-parse", "HEAD"], work);
  writeFileSync(join(work, "a.txt"), "pushed after the review\n");
  sh(["git", "commit", "--quiet", "-am", "newer commit"], work);
  shaB = sh(["git", "rev-parse", "HEAD"], work);
  // GitHub's pull ref for #7 points at the reviewed commit unless a case moves it.
  sh(
    ["git", "push", "--quiet", origin, `${shaA}:refs/pull/${PR}/head`, `${shaB}:refs/keep/newer`],
    work,
  );
});

afterAll(() => {
  if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
});

describe("mirror-fork-pr.yml script", () => {
  test("the test sets exactly the variables the step declares", () => {
    const declared = Object.keys(step.env ?? {}).sort();
    expect(declared).toEqual([
      "ACTOR",
      "GH_REPO",
      "GH_TOKEN",
      "HEAD_SHA",
      "PR_NUMBER",
      "REMOTE_URL",
      "REPO",
    ]);
  });

  test("a matching head pushes the reviewed commit to its own branch and opens the mirror", () => {
    deleteBranches();
    const r = runMirror("match", prJson({ headSha: shaA }), shaA);
    expect(r.out).toContain("opened https://github.com/nemarOrg/nemar-cli/pull/900");
    expect(r.code).toBe(0);
    const branch = `refs/heads/contrib/pr-${PR}-${shaA.slice(0, 12)}`;
    expect(r.branches).toEqual([branch]);
    expect(sh(["git", "--git-dir", origin, "rev-parse", branch])).toBe(shaA);
    const create = r.calls.find((c) => c.startsWith(`api -X POST repos/${REPO}/pulls `));
    expect(create).toContain(`title=Mirror of #${PR}: Add a local Zarr reader`);
    expect(create).toContain(`head=contrib/pr-${PR}-${shaA.slice(0, 12)}`);
    expect(create).toContain("base=dev");
    expect(
      r.calls.some((c) => c.startsWith(`api -X POST repos/${REPO}/issues/${PR}/comments `)),
    ).toBe(true);
    // The script's work directory sits under RUNNER_TEMP, which is this case's directory.
    const bodyPath = sh(["find", join(dir, "match"), "-name", "mirror-body.md"]);
    const body = readFileSync(bodyPath, "utf8");
    expect(body).toContain(`https://github.com/${REPO}/pull/${PR} by @contributor`);
    expect(body).toContain(`Reviewed commit: ${shaA}`);
    expect(body).toContain("Mirrored by: @maintainer");
    expect(body).toContain("co-author");
    expect(body).toContain(`the original pull request #${PR} is closed`);
  });

  test("a head pushed after the review refuses before fetching or pushing", () => {
    deleteBranches();
    const r = runMirror("newer", prJson({ headSha: shaB }), shaA);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`the head of #${PR} is now ${shaB}, not the reviewed ${shaA}`);
    expect(r.branches).toEqual([]);
    expect(r.calls).toEqual([`api repos/${REPO}/pulls/${PR}`]);
  });

  test("a pull ref that disagrees with the reviewed commit refuses before pushing", () => {
    deleteBranches();
    // The API still reports the reviewed head, but the pull ref has moved on.
    sh(["git", "--git-dir", origin, "update-ref", `refs/pull/${PR}/head`, shaB]);
    try {
      const r = runMirror("moved-ref", prJson({ headSha: shaA }), shaA);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(`refs/pull/${PR}/head is ${shaB}, not the reviewed ${shaA}`);
      expect(r.branches).toEqual([]);
    } finally {
      sh(["git", "--git-dir", origin, "update-ref", `refs/pull/${PR}/head`, shaA]);
    }
  });

  test("a same-repository pull request refuses", () => {
    deleteBranches();
    const r = runMirror("same-repo", prJson({ headSha: shaA, headRepo: REPO }), shaA);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`comes from a branch of ${REPO}`);
    expect(r.branches).toEqual([]);
  });

  test("a closed pull request refuses", () => {
    deleteBranches();
    const r = runMirror("closed", prJson({ headSha: shaA, state: "closed" }), shaA);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`#${PR} is closed, not open`);
    expect(r.branches).toEqual([]);
  });

  test("an empty token refuses before any call", () => {
    deleteBranches();
    const r = runMirror("no-token", prJson({ headSha: shaA }), shaA, [], "");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("the mirror token is empty");
    expect(r.calls).toEqual([]);
    expect(r.branches).toEqual([]);
  });

  test("the token step fails by name on an empty secret and outputs a present one", () => {
    const acquire = workflow.jobs.mirror.steps.find((s) => s.name === "Acquire the mirror token");
    if (!acquire?.run) throw new Error("mirror-fork-pr.yml has no Acquire the mirror token step");
    const caseDir = join(dir, "acquire");
    mkdirSync(caseDir, { recursive: true });
    const script = join(caseDir, "acquire.sh");
    writeFileSync(script, acquire.run);
    const run = (token: string) => {
      const output = join(caseDir, `output-${token.length}`);
      writeFileSync(output, "");
      const r = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", script], {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: caseDir,
          MIRROR_PR_TOKEN: token,
          GITHUB_OUTPUT: output,
        },
      });
      return { code: r.exitCode, out: r.stdout.toString(), output: readFileSync(output, "utf8") };
    };
    const empty = run("");
    expect(empty.code).not.toBe(0);
    expect(empty.out).toContain("MIRROR_PR_TOKEN is empty");
    expect(empty.out).toContain("fork-mirror environment");
    expect(empty.output).toBe("");
    const present = run("stand-in-token");
    expect(present.code).toBe(0);
    expect(present.output).toBe("token=stand-in-token\n");
    // Masked before it is written, so a replacement token that is not a secret stays out of logs.
    expect(present.out).toBe("::add-mask::stand-in-token\n");
  });

  test("npm-publish's pull request lookup ignores a fork's pull request with the same head name", () => {
    const npm = parse(readFileSync(join(ROOT, ".github/workflows/npm-publish.yml"), "utf8")) as {
      jobs: { publish: { steps: { name?: string; run?: string }[] } };
    };
    const run =
      npm.jobs.publish.steps.find((s) => s.name === "Determine version and tag")?.run ?? "";
    const filters = [...run.matchAll(/PR_NUMBER=\$\(gh pr list [^\n]*--jq '([^']+)'/g)].map(
      (m) => m[1],
    );
    expect(filters.length).toBe(2);
    // What `gh pr list --json number,isCrossRepository` returns for a branch name that a fork
    // pull request (number 5) shares with this repository's mirror (number 9).
    const lookup = (filter: string, pulls: unknown[]) => {
      const r = Bun.spawnSync(["jq", "-r", filter], {
        stdin: new TextEncoder().encode(JSON.stringify(pulls)),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString().trim();
    };
    for (const filter of filters as string[]) {
      const fork = { number: 5, isCrossRepository: true };
      const mirror = { number: 9, isCrossRepository: false };
      expect(lookup(filter, [fork, mirror])).toBe("9");
      expect(lookup(filter, [fork])).toBe("");
      expect(lookup(filter, [mirror])).toBe("9");
      expect(lookup(filter, [])).toBe("");
    }
  });

  test("a SHA that is not a full commit SHA refuses before any call", () => {
    deleteBranches();
    const r = runMirror("short-sha", prJson({ headSha: shaA }), shaA.slice(0, 12));
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("head_sha must be the full 40-character SHA");
    expect(r.calls).toEqual([]);
  });

  test("a newer reviewed commit supersedes and closes the older mirror, never touching its branch", () => {
    deleteBranches();
    const olderBranch = `contrib/pr-${PR}-${shaB.slice(0, 12)}`;
    sh(["git", "--git-dir", origin, "update-ref", `refs/heads/${olderBranch}`, shaB]);
    const open = [
      {
        number: 880,
        html_url: "https://github.com/x/880",
        head: { ref: olderBranch, repo: { full_name: REPO } },
      },
      // Another pull request's mirror whose number shares a prefix with 7: left alone.
      {
        number: 881,
        html_url: "https://github.com/x/881",
        head: { ref: "contrib/pr-77-abc", repo: { full_name: REPO } },
      },
    ];
    const r = runMirror("supersede", prJson({ headSha: shaA }), shaA, open);
    expect(r.code).toBe(0);
    expect(r.calls).toContain(`api -X PATCH repos/${REPO}/pulls/880 -f state=closed`);
    expect(r.calls.some((c) => c.includes("pulls/881") || c.includes("issues/881"))).toBe(false);
    expect(
      r.calls.some((c) => c.startsWith(`api -X POST repos/${REPO}/issues/880/comments `)),
    ).toBe(true);
    expect(sh(["git", "--git-dir", origin, "rev-parse", `refs/heads/${olderBranch}`])).toBe(shaB);
  });

  test("an open mirror of the same commit is reported and nothing new is opened", () => {
    deleteBranches();
    const branch = `contrib/pr-${PR}-${shaA.slice(0, 12)}`;
    const open = [
      {
        number: 890,
        html_url: "https://github.com/x/890",
        head: { ref: branch, repo: { full_name: REPO } },
      },
    ];
    const r = runMirror("existing", prJson({ headSha: shaA }), shaA, open);
    expect(r.code).toBe(0);
    expect(r.out).toContain("https://github.com/x/890 already mirrors");
    expect(r.calls.some((c) => c.includes("-X POST"))).toBe(false);
    expect(r.branches).toEqual([]);
  });
});
