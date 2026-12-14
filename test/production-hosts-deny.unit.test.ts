/**
 * The CI fence that keeps a test key away from production (#2822).
 *
 * Two rules, both read from files on disk:
 *
 *   - `scripts/ci/deny-production-hosts.sh` denies exactly the hosts in
 *     `src/lib/production-hosts.ts`. The script carries its own copy (it runs before the
 *     dependencies are installed), so the two lists are compared here.
 *   - Every workflow job that holds a test key (`secrets.TEST_*` or `secrets['TEST_*']` in the
 *     job or in the workflow's env, or `toJSON(secrets)`) runs that script before anything that
 *     could use the key: after its checkout and Setup Bun, before any step that sees the secret,
 *     under the same `if` as Setup Bun, with no `continue-on-error` on the step or the job. A
 *     later step that sees the key runs under the deny step's own condition (or that and more)
 *     and under no status function, so it never runs where the deny step failed or was skipped.
 *     The API URL override is a literal that is not a production host, and the job holds no
 *     `secrets.PROD_*` value. A job that calls a
 *     workflow of this repository and passes it a TEST_* secret by name makes every job of the
 *     callee subject to the same rule; a callee given `secrets: inherit` is checked as the
 *     workflow file it is, like every other.
 *
 * The rule is a function, tried first on small workflows written here (so a fence that stopped
 * seeing a violation fails), then on every file under .github/workflows.
 *
 * CI TIER: unit-pure. Offline: it reads files and parses YAML.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { PRODUCTION_HOSTS, isProductionHostname } from "../src/lib/production-hosts";

const ROOT = join(import.meta.dir, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const DENY_SCRIPT = "scripts/ci/deny-production-hosts.sh";
// The API URL override's name, assembled: scripts/ci/unit-pure-files.sh routes a file that
// spells it out to the live tier, and this file makes no request.
const API_URL_OVERRIDE = ["TEST", "API", "URL"].join("_");

/**
 * Workflow files whose deny step lands later. Each entry must still hold a violation (checked
 * below), so an entry cannot outlive its reason. Empty: every workflow is checked.
 */
const PENDING: ReadonlySet<string> = new Set<string>();

/** The hosts the deny script lists, in its order. */
function scriptHosts(): string[] {
  const text = readFileSync(join(ROOT, DENY_SCRIPT), "utf8");
  const block = text.match(/^PRODUCTION_HOSTS=\(\n([\s\S]*?)\n\)$/m);
  if (!block) throw new Error(`${DENY_SCRIPT} has no PRODUCTION_HOSTS=( ... ) block`);
  return block[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

type Step = {
  name?: string;
  uses?: string;
  run?: string;
  if?: string | boolean;
  env?: Record<string, unknown>;
  with?: Record<string, unknown>;
  "continue-on-error"?: unknown;
};
type Job = {
  uses?: string;
  secrets?: "inherit" | Record<string, unknown>;
  env?: Record<string, unknown>;
  steps?: Step[];
  "continue-on-error"?: unknown;
};
type Workflow = { env?: Record<string, unknown>; jobs?: Record<string, Job> };

/** A TEST_* or PROD_* secret in either expression form: `secrets.X` or `secrets['X']`. */
// Matched against JSON text, where a double quote arrives escaped (`\"`).
const TEST_SECRET = /secrets\s*(\.|\[\s*\\?['"])TEST_/;
const PROD_SECRET = /secrets\s*(\.|\[\s*\\?['"])PROD_/;
/** Every secret at once, TEST_* and PROD_* among them. */
const ALL_SECRETS = /toJSON\(\s*secrets\s*\)/;
/** A status function: a step under one runs after an earlier step failed, the deny step too. */
const STATUS_FUNCTION = /\b(always|failure|cancelled)\s*\(/;

function mentions(value: unknown, pattern: RegExp): boolean {
  return value !== undefined && pattern.test(JSON.stringify(value));
}

/** Does `value` hold a test key, by name or through `toJSON(secrets)`? */
function holdsKey(value: unknown): boolean {
  return mentions(value, TEST_SECRET) || mentions(value, ALL_SECRETS);
}

const isCheckout = (step: Step) => (step.uses ?? "").startsWith("actions/checkout@");
const isSetupBun = (step: Step) => (step.uses ?? "").startsWith("oven-sh/setup-bun@");
const isDeny = (step: Step) => (step.run ?? "").trim() === DENY_SCRIPT;
const isForkNotice = (step: Step) =>
  step.if === "env.FORK_PR == 'true'" && step.uses === undefined && !mentions(step, /secrets\./);

/** The API URL override values a job sets, with where each is set. */
function apiUrlOverrides(
  job: Job,
  workflowEnv?: Record<string, unknown>,
): { where: string; value: unknown }[] {
  const found: { where: string; value: unknown }[] = [];
  if (workflowEnv && API_URL_OVERRIDE in workflowEnv) {
    found.push({ where: "workflow env", value: workflowEnv[API_URL_OVERRIDE] });
  }
  if (job.env && API_URL_OVERRIDE in job.env) {
    found.push({ where: "job env", value: job.env[API_URL_OVERRIDE] });
  }
  for (const step of job.steps ?? []) {
    if (step.env && API_URL_OVERRIDE in step.env) {
      found.push({
        where: `step "${step.name ?? step.run ?? step.uses}"`,
        value: step.env[API_URL_OVERRIDE],
      });
    }
  }
  return found;
}

const truthy = (value: unknown) => value !== undefined && value !== false && value !== "false";

/**
 * Why a job's steps break the rule; empty when they keep it. `envHoldsKey`: the job's own env or
 * its workflow's holds a key, so every step sees it.
 */
function stepViolations(job: Job, envHoldsKey: boolean): string[] {
  const steps = job.steps ?? [];
  const at = steps.findIndex(isDeny);
  if (at === -1) return [`does not run ${DENY_SCRIPT}`];
  const deny = steps[at];
  const problems: string[] = [];
  // A failed proof must stop the job: continue-on-error would carry on with the key.
  if (truthy(deny["continue-on-error"])) problems.push("the deny step has continue-on-error");
  if (truthy(job["continue-on-error"])) problems.push("the job has continue-on-error");
  const before = steps.slice(0, at);
  const checkout = before.find(isCheckout);
  const setupBun = before.find(isSetupBun);
  if (!checkout) problems.push("runs the deny step before checking out the repository");
  if (!setupBun) problems.push("runs the deny step before Setup Bun, which its proof needs");
  for (const step of before) {
    const label = step.name ?? step.uses ?? step.run;
    if (holdsKey(step)) {
      problems.push(`step "${label}" sees a TEST_* secret before the deny step`);
    } else if (envHoldsKey && !isCheckout(step) && !isSetupBun(step) && !isForkNotice(step)) {
      problems.push(`step "${label}" runs before the deny step while the job env holds a key`);
    }
  }
  // A later step that sees the key runs only where the deny step ran and succeeded: no status
  // function (which would run it after a failed deny), and the deny step's own condition.
  for (const step of steps.slice(at + 1)) {
    if (!envHoldsKey && !holdsKey(step)) continue;
    const label = step.name ?? step.uses ?? step.run;
    const cond = step.if === undefined ? undefined : String(step.if);
    if (cond !== undefined && STATUS_FUNCTION.test(cond)) {
      problems.push(`step "${label}" sees a key under a status function (${cond})`);
    } else if (
      deny.if !== undefined &&
      cond !== String(deny.if) &&
      !(cond ?? "").startsWith(`${String(deny.if)} && `)
    ) {
      problems.push(
        `step "${label}" sees a key under ${String(cond)}, not the deny step's ${String(deny.if)}`,
      );
    }
  }
  if (setupBun && steps[at].if !== setupBun.if) {
    problems.push(
      `the deny step's if (${String(steps[at].if)}) is not Setup Bun's (${String(setupBun.if)})`,
    );
  }
  return problems;
}

/**
 * Every violation in one workflow file, as `<file>#<job>: <reason>`. `load` reads another
 * workflow of the repository by its file name, for a job that calls one.
 */
function fenceViolations(
  file: string,
  workflow: Workflow,
  load: (name: string) => Workflow,
): string[] {
  const out: string[] = [];
  // A key in the workflow's env reaches every job and every step.
  const workflowHoldsKey = holdsKey(workflow.env);
  for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
    const where = `${file}#${name}`;
    if (!workflowHoldsKey && !holdsKey(job)) continue;
    const scope = { env: workflow.env, job };
    if (mentions(scope, ALL_SECRETS)) {
      out.push(`${where}: holds every secret through toJSON(secrets)`);
    } else if (mentions(scope, PROD_SECRET)) {
      out.push(`${where}: holds both a TEST_* and a PROD_* secret`);
    }
    for (const { where: place, value } of apiUrlOverrides(job, workflow.env)) {
      if (typeof value !== "string" || value.includes("${{")) {
        out.push(`${where}: ${API_URL_OVERRIDE} in ${place} is not a literal`);
        continue;
      }
      let host: string | null = null;
      try {
        host = new URL(value).hostname;
      } catch {
        // reported below
      }
      if (host === null || host === "" || isProductionHostname(host)) {
        out.push(
          `${where}: ${API_URL_OVERRIDE} in ${place} is ${value}, not a non-production host`,
        );
      }
    }
    if (job.uses !== undefined) {
      // A call: the key goes to the callee's jobs.
      const local = job.uses.match(/^\.\/\.github\/workflows\/([^/@]+\.ya?ml)$/);
      if (!local) {
        out.push(`${where}: passes a TEST_* secret to ${job.uses}, outside this repository`);
        continue;
      }
      const calleeWorkflow = load(local[1]);
      for (const [calleeJob, callee] of Object.entries(calleeWorkflow.jobs ?? {})) {
        const calleeEnvHoldsKey = holdsKey(calleeWorkflow.env) || holdsKey(callee.env);
        for (const problem of stepViolations(callee, calleeEnvHoldsKey)) {
          out.push(`${where} -> ${local[1]}#${calleeJob}: ${problem}`);
        }
      }
      continue;
    }
    const envHoldsKey = workflowHoldsKey || holdsKey(job.env);
    for (const problem of stepViolations(job, envHoldsKey)) out.push(`${where}: ${problem}`);
  }
  return out;
}

function workflowFiles(): string[] {
  return readdirSync(WORKFLOWS)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
}

function loadWorkflow(name: string): Workflow {
  return parse(readFileSync(join(WORKFLOWS, name), "utf8")) as Workflow;
}

describe("the deny script's list is the production list", () => {
  test("same hosts, same order", () => {
    expect(scriptHosts()).toEqual([...PRODUCTION_HOSTS]);
  });

  test("it holds the production Worker's own name and every nemar.org production host", () => {
    for (const host of [
      "api.nemar.org",
      "private.nemar.org",
      "data.nemar.org",
      "zarr.nemar.org",
      "mcp.nemar.org",
      "derivatives.nemar.org",
      "nemar-api.sccn-org.workers.dev",
      "api.osc.earth",
    ]) {
      expect([host, isProductionHostname(host)]).toEqual([host, true]);
    }
    // The staging API and its data host are what CI talks to: never on the list.
    for (const host of [
      "nemar-api-dev.sccn-org.workers.dev",
      "api-test.nemar.org",
      "private-test.nemar.org",
      "derivatives-test.nemar.org",
    ]) {
      expect([host, isProductionHostname(host)]).toEqual([host, false]);
    }
  });
});

describe("the fence rule, on workflows written here", () => {
  const none = (): Workflow => ({});
  const steps = (...extra: Step[]): Step[] => [
    { name: "Checkout code", uses: "actions/checkout@v4", if: "env.FORK_PR != 'true'" },
    { name: "Setup Bun", uses: "oven-sh/setup-bun@v2", if: "env.FORK_PR != 'true'" },
    ...extra,
  ];
  const deny: Step = {
    name: "Deny production hosts",
    run: DENY_SCRIPT,
    if: "env.FORK_PR != 'true'",
  };
  const tests: Step = { name: "Run tests", run: "bun test", if: "env.FORK_PR != 'true'" };
  const keyEnv = { TEST_ADMIN_API_KEY: "${{ secrets.TEST_ADMIN_API_KEY }}" };

  test("a job that runs the step right after Setup Bun passes", () => {
    const wf: Workflow = { jobs: { live: { env: keyEnv, steps: steps(deny, tests) } } };
    expect(fenceViolations("w.yml", wf, none)).toEqual([]);
  });

  test("a job without the step is named", () => {
    const wf: Workflow = { jobs: { live: { env: keyEnv, steps: steps(tests) } } };
    expect(fenceViolations("w.yml", wf, none)).toEqual([`w.yml#live: does not run ${DENY_SCRIPT}`]);
  });

  test("a step before it that sees the key, or runs code while the job env holds one, is named", () => {
    const install: Step = { name: "Install", run: "bun install", if: "env.FORK_PR != 'true'" };
    const wf: Workflow = { jobs: { live: { env: keyEnv, steps: steps(install, deny, tests) } } };
    expect(fenceViolations("w.yml", wf, none)).toEqual([
      'w.yml#live: step "Install" runs before the deny step while the job env holds a key',
    ]);
    const early: Step = { ...tests, env: keyEnv };
    const stepOnly: Workflow = { jobs: { live: { steps: steps(early, deny) } } };
    expect(fenceViolations("w.yml", stepOnly, none)).toEqual([
      'w.yml#live: step "Run tests" sees a TEST_* secret before the deny step',
    ]);
  });

  test("a deny step under another if than Setup Bun's is named", () => {
    const wf: Workflow = {
      jobs: { live: { env: keyEnv, steps: steps({ ...deny, if: "false" }, tests) } },
    };
    expect(fenceViolations("w.yml", wf, none)).toEqual([
      `w.yml#live: step "Run tests" sees a key under env.FORK_PR != 'true', not the deny step's false`,
      "w.yml#live: the deny step's if (false) is not Setup Bun's (env.FORK_PR != 'true')",
    ]);
  });

  test("continue-on-error on the deny step or its job is named", () => {
    const onStep: Workflow = {
      jobs: { live: { env: keyEnv, steps: steps({ ...deny, "continue-on-error": true }, tests) } },
    };
    expect(fenceViolations("w.yml", onStep, none)).toEqual([
      "w.yml#live: the deny step has continue-on-error",
    ]);
    const onJob: Workflow = {
      jobs: {
        live: {
          env: keyEnv,
          "continue-on-error": "${{ matrix.experimental }}",
          steps: steps(deny, tests),
        },
      },
    };
    expect(fenceViolations("w.yml", onJob, none)).toEqual([
      "w.yml#live: the job has continue-on-error",
    ]);
  });

  test("a later step that sees the key under a status function or another condition is named", () => {
    for (const cond of ["always()", "failure() && env.FORK_PR != 'true'", "!cancelled()"]) {
      const late: Step = { name: "Upload", run: "bun run x", if: cond, env: keyEnv };
      const wf: Workflow = { jobs: { live: { steps: steps(deny, late) } } };
      expect([cond, fenceViolations("w.yml", wf, none)]).toEqual([
        cond,
        [`w.yml#live: step "Upload" sees a key under a status function (${cond})`],
      ]);
    }
    const other: Step = { name: "Run tests", run: "bun test", if: "github.event_name == 'push'" };
    const wf: Workflow = { jobs: { live: { env: keyEnv, steps: steps(deny, other) } } };
    expect(fenceViolations("w.yml", wf, none)).toEqual([
      `w.yml#live: step "Run tests" sees a key under github.event_name == 'push', not the deny step's env.FORK_PR != 'true'`,
    ]);
    // The deny step's condition and more is fine: the step runs only where the deny ran.
    const narrower: Step = { ...tests, if: "env.FORK_PR != 'true' && matrix.shard == 1" };
    const ok: Workflow = { jobs: { live: { env: keyEnv, steps: steps(deny, narrower) } } };
    expect(fenceViolations("w.yml", ok, none)).toEqual([]);
  });

  test("a key held by the workflow's env, by bracket name or through toJSON(secrets) makes a holder", () => {
    const workflowEnv: Workflow = { env: keyEnv, jobs: { plain: { steps: steps(tests) } } };
    expect(fenceViolations("w.yml", workflowEnv, none)).toEqual([
      `w.yml#plain: does not run ${DENY_SCRIPT}`,
    ]);
    for (const expression of [
      "${{ secrets['TEST_ADMIN_API_KEY'] }}",
      '${{ secrets[ "TEST_USER_API_KEY" ] }}',
    ]) {
      const wf: Workflow = { jobs: { plain: { env: { K: expression }, steps: steps(tests) } } };
      expect([expression, fenceViolations("w.yml", wf, none)]).toEqual([
        expression,
        [`w.yml#plain: does not run ${DENY_SCRIPT}`],
      ]);
    }
    const all: Workflow = {
      jobs: { plain: { env: { ALL: "${{ toJSON(secrets) }}" }, steps: steps(deny, tests) } },
    };
    expect(fenceViolations("w.yml", all, none)).toEqual([
      "w.yml#plain: holds every secret through toJSON(secrets)",
    ]);
  });

  test("a production or computed API URL, and a PROD_* secret beside a TEST_* one, are named", () => {
    for (const [value, expected] of [
      ["https://api.nemar.org", "is https://api.nemar.org, not a non-production host"],
      ["https://NEMAR-API.sccn-org.workers.dev.", "not a non-production host"],
      ["${{ vars.API }}", "is not a literal"],
      ["not a url", "not a non-production host"],
    ]) {
      const wf: Workflow = {
        jobs: { live: { env: { ...keyEnv, [API_URL_OVERRIDE]: value }, steps: steps(deny) } },
      };
      const found = fenceViolations("w.yml", wf, none);
      expect([value, found.length, found[0] ?? ""]).toEqual([
        value,
        1,
        expect.stringContaining(expected),
      ]);
    }
    const both: Workflow = {
      jobs: {
        live: {
          env: { ...keyEnv, PROD: "${{ secrets.PROD_ADMIN_API_KEY }}" },
          steps: steps(deny),
        },
      },
    };
    expect(fenceViolations("w.yml", both, none)).toEqual([
      "w.yml#live: holds both a TEST_* and a PROD_* secret",
    ]);
  });

  test("a TEST_* secret passed by name to a local workflow subjects the callee's jobs", () => {
    const caller: Workflow = {
      jobs: {
        call: {
          uses: "./.github/workflows/callee.yml",
          secrets: { KEY: "${{ secrets.TEST_ADMIN_API_KEY }}" },
        },
      },
    };
    const callee: Workflow = { jobs: { run: { steps: steps(tests) } } };
    expect(fenceViolations("w.yml", caller, () => callee)).toEqual([
      `w.yml#call -> callee.yml#run: does not run ${DENY_SCRIPT}`,
    ]);
    const remote: Workflow = {
      jobs: {
        call: { uses: "other/repo/.github/workflows/x.yml@v1", secrets: caller.jobs?.call.secrets },
      },
    };
    expect(fenceViolations("w.yml", remote, none)).toEqual([
      "w.yml#call: passes a TEST_* secret to other/repo/.github/workflows/x.yml@v1, outside this repository",
    ]);
  });
});

describe("every workflow of this repository keeps the rule", () => {
  const files = workflowFiles();

  test("the workflows directory is read (a fence over nothing proves nothing)", () => {
    expect(files).toContain("test.yml");
    expect(files).toContain("passwordless-auth.yml");
  });

  test("every job that holds a TEST_* secret runs the deny step first", () => {
    const violations = files
      .filter((file) => !PENDING.has(file))
      .flatMap((file) => fenceViolations(file, loadWorkflow(file), loadWorkflow));
    expect(violations).toEqual([]);
  });

  test("the jobs known to hold a key are among those checked", () => {
    const holders = files.flatMap((file) =>
      Object.entries(loadWorkflow(file).jobs ?? {})
        .filter(([, job]) => mentions(job, TEST_SECRET))
        .map(([name]) => `${file}#${name}`),
    );
    for (const job of [
      "test.yml#integration-dev-shard",
      "test.yml#api-test",
      "test.yml#e2e-sandbox",
      "test.yml#e2e-upload",
      "test.yml#zenodo-sandbox-test",
      "passwordless-auth.yml#passwordless-auth-test",
      "nightly-tests.yml#nightly-shard",
    ]) {
      expect(holders).toContain(job);
    }
  });

  test("each pending file still breaks the rule, so its exemption cannot outlive its reason", () => {
    for (const file of PENDING) {
      expect([file, fenceViolations(file, loadWorkflow(file), loadWorkflow).length > 0]).toEqual([
        file,
        true,
      ]);
    }
  });
});
