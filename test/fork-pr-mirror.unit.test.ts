/**
 * Fork pull requests skip the secret jobs with a notice, and the mirror workflow runs nothing
 * from the pull request (ADR 0149, #2142).
 *
 * A fork pull request gets no repository secrets, so every job of test.yml that needs one
 * prints one notice and succeeds instead of failing at authentication. A maintainer then runs
 * `mirror-fork-pr.yml`, which copies the reviewed commit to a same-repository branch where the
 * jobs run with secrets. This file pins both halves by reading the parsed workflows;
 * `fork-pr-mirror-script.test.ts` runs the mirror script itself.
 *
 * CI TIER: unit-pure. Offline: it reads two workflow files and runs nothing.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const ROOT = new URL("..", import.meta.url).pathname;

type Step = {
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
};
type Job = {
  if?: string;
  environment?: unknown;
  env?: Record<string, string>;
  permissions?: unknown;
  steps: Step[];
};
type Workflow = { on: Record<string, unknown>; permissions?: unknown; jobs: Record<string, Job> };

const TEST_YML = readFileSync(join(ROOT, ".github/workflows/test.yml"), "utf8");
const MIRROR_YML = readFileSync(join(ROOT, ".github/workflows/mirror-fork-pr.yml"), "utf8");
const testWorkflow = parse(TEST_YML) as Workflow;
const mirrorWorkflow = parse(MIRROR_YML) as Workflow;

const NOTICE =
  "Fork pull request: this job needs repository secrets, so it does not run here. A maintainer runs it after review with the Mirror fork pull request workflow (ADR 0149).";
const FORK_EXPR =
  "${{ github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository }}";
const SAME_REPO = "github.event.pull_request.head.repo.full_name == github.repository";

/** The jobs whose checks need a secret, plus the aggregate that gates on the shards. */
const NOTICE_JOBS = [
  "api-test",
  "e2e-sandbox",
  "integration-dev",
  "integration-dev-shard",
  "zenodo-sandbox-test",
];

const usesSecrets = (value: unknown): boolean => JSON.stringify(value ?? null).includes("secrets.");

/** How a job keeps a fork pull request from failing on a missing secret, or null for none. */
function forkGuard(job: Job): "notice" | "job-skipped" | "step-skipped" | null {
  const [first, ...rest] = job.steps;
  if (
    job.env?.FORK_PR === FORK_EXPR &&
    first?.if === "env.FORK_PR == 'true'" &&
    first.run?.trim() === `echo "::notice::${NOTICE}"` &&
    rest.length > 0 &&
    rest.every((s) => s.if === "env.FORK_PR != 'true'")
  ) {
    return "notice";
  }
  // e2e-upload: the whole job is limited to pushes and same-repository pull requests.
  if (job.if?.includes(SAME_REPO)) return "job-skipped";
  // unit-pure-shard: only its docs checkout holds a secret, falls back to github.token, and is
  // skipped on a fork, while the job's real checks still run.
  if (
    !usesSecrets(job.env) &&
    job.steps.filter(usesSecrets).every((s) => s.if?.includes(SAME_REPO))
  ) {
    return "step-skipped";
  }
  return null;
}

describe("test.yml: fork pull requests skip the secret jobs with a notice", () => {
  const secretJobs = Object.entries(testWorkflow.jobs).filter(([, job]) => usesSecrets(job));

  test("the scan finds the secret-using jobs (a scan that matches nothing passes everything)", () => {
    const names = secretJobs.map(([name]) => name);
    for (const name of NOTICE_JOBS.filter((n) => n !== "integration-dev"))
      expect(names).toContain(name);
  });

  test("every job that uses a secret is fork-guarded", () => {
    const unguarded = secretJobs.filter(([, job]) => forkGuard(job) === null).map(([name]) => name);
    expect(unguarded).toEqual([]);
  });

  test.each(NOTICE_JOBS)("%s prints the notice on a fork and runs no other step there", (name) => {
    const job = testWorkflow.jobs[name];
    expect(job).toBeDefined();
    expect(forkGuard(job as Job)).toBe("notice");
  });

  test("the guard names the event, so a push (which has no pull request) is never a fork", () => {
    expect(FORK_EXPR).toContain("github.event_name == 'pull_request' &&");
    for (const name of NOTICE_JOBS) expect(testWorkflow.jobs[name]?.env?.FORK_PR).toBe(FORK_EXPR);
  });

  test("a secret is never read in the notice step", () => {
    for (const name of NOTICE_JOBS)
      expect(usesSecrets(testWorkflow.jobs[name]?.steps[0])).toBe(false);
  });

  test("the guard recognizes an unguarded secret job (control)", () => {
    const bare: Job = { steps: [{ name: "Run", run: "bun test", env: { K: "${{ secrets.K }}" } }] };
    expect(forkGuard(bare)).toBeNull();
    const wrongNotice: Job = {
      env: { FORK_PR: FORK_EXPR },
      steps: [
        { if: "env.FORK_PR == 'true'", run: 'echo "::notice::skipped"' },
        { if: "env.FORK_PR != 'true'", run: "bun test", env: { K: "${{ secrets.K }}" } },
      ],
    };
    expect(forkGuard(wrongNotice)).toBeNull();
    const oneStepUnguarded: Job = {
      env: { FORK_PR: FORK_EXPR },
      steps: [
        { if: "env.FORK_PR == 'true'", run: `echo "::notice::${NOTICE}"` },
        { run: "bun install" },
        { if: "env.FORK_PR != 'true'", run: "bun test", env: { K: "${{ secrets.K }}" } },
      ],
    };
    expect(forkGuard(oneStepUnguarded)).toBeNull();
  });
});

describe("mirror-fork-pr.yml runs nothing from the pull request", () => {
  const jobs = Object.entries(mirrorWorkflow.jobs);
  const steps = jobs.flatMap(([, job]) => job.steps);
  const scripts = steps.flatMap((s) => (s.run ? [s.run] : []));
  const script = scripts.join("\n");

  test("it is started by hand only, with both inputs required", () => {
    expect(Object.keys(mirrorWorkflow.on)).toEqual(["workflow_dispatch"]);
    const inputs = (
      mirrorWorkflow.on.workflow_dispatch as { inputs: Record<string, { required?: boolean }> }
    ).inputs;
    expect(Object.keys(inputs).sort()).toEqual(["head_sha", "pr_number"]);
    expect(inputs.pr_number?.required).toBe(true);
    expect(inputs.head_sha?.required).toBe(true);
  });

  test("its own token has no permissions; the writes use the environment's secret", () => {
    expect(mirrorWorkflow.permissions).toEqual({});
    for (const [, job] of jobs) expect(job.permissions).toEqual({});
    expect(jobs.length).toBe(1);
  });

  test("it runs only from the default branch, in the fork-mirror environment", () => {
    for (const [, job] of jobs) {
      expect(job.if).toBe(
        "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
      );
      expect(job.environment).toBe("fork-mirror");
    }
  });

  test("it checks out nothing, and any checkout would not persist credentials", () => {
    const checkouts = steps.filter((s) => s.uses?.startsWith("actions/checkout"));
    for (const s of checkouts) expect(s.with?.["persist-credentials"]).toBe(false);
    expect(steps.filter((s) => s.uses)).toEqual([]);
    expect(script).not.toMatch(
      /\bgit\s+(?:[^\n]*\s)?(checkout|switch|worktree|restore|reset|submodule|clone)\b/,
    );
    expect(script).toContain("git init --quiet --bare");
    expect(script).toMatch(/g fetch [^\n]*--no-recurse-submodules/);
  });

  test("it runs no package manager, build tool, interpreter or script from the fetched tree", () => {
    const forbidden =
      /(^|[\s;&|(`])(bun|bunx|npm|npx|pnpm|yarn|uv|uvx|pip|make|node|deno|python3?|sh|source|eval|exec)(\s|$)/m;
    expect(script).not.toMatch(forbidden);
    // No path into a tree is executed: nothing like ./scripts/x.sh or bash some-file.
    expect(script).not.toMatch(/(^|[\s;&|(`])\.{0,2}\/[\w.-]+\/[\w./-]+\.(sh|ts|js|mjs|py)\b/m);
    expect(script).not.toMatch(/\bbash\s+[^-\s]/);
    // Event values reach the script only through env, never spliced into its text.
    expect(script).not.toContain("${{");
  });

  test("the forbidden-command check recognizes a violation (control)", () => {
    const forbidden =
      /(^|[\s;&|(`])(bun|bunx|npm|npx|pnpm|yarn|uv|uvx|pip|make|node|deno|python3?|sh|source|eval|exec)(\s|$)/m;
    expect("cd x && bun install").toMatch(forbidden);
    expect("make test").toMatch(forbidden);
  });

  test("it compares the pull request's current head and the fetched commit with the input", () => {
    expect(script).toContain('[ "$current_sha" = "$HEAD_SHA" ]');
    expect(script).toContain('[ "$fetched" = "$HEAD_SHA" ]');
    expect(script).toContain('[ "$state" = "open" ]');
    expect(script).toContain('[ "$head_repo" != "$REPO" ]');
  });

  test("the branch is new per reviewed commit, named with the SHA prefix", () => {
    expect(script).toContain('branch="contrib/pr-$PR_NUMBER-${HEAD_SHA:0:12}"');
    expect(script).toMatch(/push --quiet "\$REMOTE_URL" "\$HEAD_SHA:refs\/heads\/\$branch"/);
  });

  test("one named step acquires the token; it is the only step that reads a secret", () => {
    const acquire = steps.find((s) => s.name === "Acquire the mirror token") as Step & {
      id?: string;
    };
    expect(acquire?.id).toBe("token");
    expect(acquire?.env).toEqual({ MIRROR_PR_TOKEN: "${{ secrets.MIRROR_PR_TOKEN }}" });
    expect(acquire?.run).toContain(
      'echo "::add-mask::$MIRROR_PR_TOKEN"\necho "token=$MIRROR_PR_TOKEN" >> "$GITHUB_OUTPUT"',
    );
    expect(acquire?.run).toMatch(
      /if \[ -z "\$\{MIRROR_PR_TOKEN:-\}" \]; then\n\s*echo "::error::MIRROR_PR_TOKEN is empty[^\n]*fork-mirror environment[^\n]*"\n\s*exit 1/,
    );
    expect(steps.indexOf(acquire)).toBe(0);
    expect(steps.filter(usesSecrets)).toEqual([acquire]);
    const mirror = steps.find((s) => s.run?.includes("refs/pull/"));
    expect(mirror?.env?.GH_TOKEN).toBe("${{ steps.token.outputs.token }}");
    expect(mirror?.run).toMatch(/\[ -n "\$\{GH_TOKEN:-\}" \] \|\| die "the mirror token is empty/);
  });
});

describe("npm-publish.yml waits for a mirror's pull request", () => {
  const npm = parse(
    readFileSync(join(ROOT, ".github/workflows/npm-publish.yml"), "utf8"),
  ) as Workflow;
  const version =
    npm.jobs.publish?.steps.find((s) => s.name === "Determine version and tag")?.run ?? "";

  test("a contrib branch asks again for its pull request, for at most 60 s", () => {
    expect(version).toContain('[ -z "$PR_NUMBER" ] && [[ "$BRANCH" == contrib/* ]]');
    const loop = version.match(
      /for attempt in ((?:\d+ ?)+); do\n\s*sleep (\d+)\n([\s\S]*?)\n\s*done/,
    );
    expect(loop).not.toBeNull();
    const tries = (loop?.[1] ?? "").trim().split(/\s+/).length;
    const pause = Number(loop?.[2]);
    expect(tries * pause).toBeGreaterThanOrEqual(30);
    expect(tries * pause).toBeLessThanOrEqual(60);
    expect(loop?.[3]).toContain('gh pr list --head "$BRANCH" --state open');
    expect(loop?.[3]).toContain('if [ -n "$PR_NUMBER" ]; then break; fi');
  });

  test("every pull request lookup ignores a fork's pull request with the same head name", () => {
    const lookups = version.match(/PR_NUMBER=\$\(gh pr list [^\n]*\)/g) ?? [];
    expect(lookups.length).toBe(2);
    for (const lookup of lookups) {
      expect(lookup).toContain(
        "--json number,isCrossRepository --jq '[.[] | select(.isCrossRepository | not)][0].number // empty'",
      );
    }
  });

  test("the retry runs only after the first lookup found nothing, so other branches never wait", () => {
    const first = version.indexOf("PR_NUMBER=$(gh pr list");
    const retry = version.indexOf('[[ "$BRANCH" == contrib/* ]]');
    const decide = version.indexOf('if [ -n "$PR_NUMBER" ]; then\n');
    expect(first).toBeGreaterThan(-1);
    expect(retry).toBeGreaterThan(first);
    expect(decide).toBeGreaterThan(retry);
  });
});

describe("neither workflow forces a push or traces its shell", () => {
  test.each([
    ["test.yml", TEST_YML],
    ["mirror-fork-pr.yml", MIRROR_YML],
  ])("%s has no --force and no set -x", (_name, text) => {
    expect(text).not.toContain("--force");
    expect(text).not.toMatch(/set\s+-[a-wyz]*x/);
    expect(text).not.toMatch(/"\+\$HEAD_SHA|\s\+refs\//);
  });
});
