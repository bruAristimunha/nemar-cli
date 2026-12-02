/**
 * The live passwordless suite (test/auth-passwordless.test.ts) cannot run here, so this file pins,
 * offline, the three things #1427 and #1318 changed about it:
 *
 * - a 429 from `/auth/code/request` fails with a message that names the 5-an-hour code budget,
 *   not a bare `Expected: 200 / Received: 429` that reads like an auth regression (#1427);
 * - every sign-in in the suite uses a `freshEmail()` address except the GitHub-handle test, which
 *   needs a stable row (#1427);
 * - the CI job runs when Auto Bump Dev has deployed a push to the dev Worker, and not on pull
 *   requests, whose code is not on the dev Worker yet (#1318).
 *
 * CI TIER: unit-pure. It reads files from disk and serves a loopback stand-in in-process.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { parse } from "yaml";
import { codeBudgetMessage, signInWithCode } from "./helpers/passwordless-sign-in";

const ROOT = new URL("../", import.meta.url).pathname;

describe("signInWithCode against a loopback stand-in", () => {
  let server: ReturnType<typeof Bun.serve>;
  let api: string;
  const seen: string[] = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const body = (await req.json()) as { email: string; code?: string };
        seen.push(`${path} ${body.email} ${req.headers.get("Origin") ?? "-"}`);
        if (path === "/auth/code/request") {
          if (body.email.startsWith("spent")) {
            return Response.json({ error: "Too many requests. Try again later." }, { status: 429 });
          }
          return Response.json({ ok: true, masked_email: "x", dev_code: "123456" });
        }
        if (path === "/auth/code/verify" && body.code === "123456") {
          return Response.json(
            { user: { id: 1 } },
            { headers: { "Set-Cookie": "__Host-nemar_session=abc; Path=/; Secure; HttpOnly" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    api = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => server.stop(true));

  test("a 429 fails with the code budget named, not a bare status", async () => {
    const email = "spent@nemar.test";
    const err = await signInWithCode(email, { api, origin: "https://app.nemar.org" }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(codeBudgetMessage(email));
    expect((err as Error).message).toContain("5 codes an hour");
    expect((err as Error).message).toContain("not an auth regression");
  });

  test("a 200 code request and verify hand back the session cookie pair", async () => {
    const cookie = await signInWithCode("ok@nemar.test", {
      api,
      origin: "https://app.nemar.org",
      headers: { "X-Test-Bypass": "t" },
    });
    expect(cookie).toBe("__Host-nemar_session=abc");
    expect(seen).toContain("/auth/code/verify ok@nemar.test https://app.nemar.org");
  });
});

describe("the live suite signs in as a fresh address, except the handle test", () => {
  const source = readFileSync(`${ROOT}test/auth-passwordless.test.ts`, "utf8");
  const freshNames = new Set(
    [...source.matchAll(/const (\w+) = freshEmail\(/g)].map((m) => m[1] as string),
  );
  // Every call site of the suite's sign-in helper, the definition excluded.
  const signInArgs = [...source.matchAll(/(?<!function )\bsignIn\((\w+)\)/g)].map(
    (m) => m[1] as string,
  );

  test("there are sign-ins to check", () => {
    expect(signInArgs.length).toBeGreaterThan(3);
  });

  test("only HANDLE_EMAIL is not a freshEmail() address, and it signs in once", () => {
    const fixed = signInArgs.filter((name) => !freshNames.has(name));
    expect(fixed).toEqual(["HANDLE_EMAIL"]);
  });

  test("HANDLE_EMAIL lives in a block that holds the GitHub-handle test alone", () => {
    const start = source.indexOf('const HANDLE_EMAIL = "');
    expect(start).toBeGreaterThan(-1);
    const blockStart = source.lastIndexOf("describe.skipIf(", start);
    const blockEnd = source.indexOf("\ndescribe", start);
    const block = source.slice(blockStart, blockEnd === -1 ? undefined : blockEnd);
    const tests = [...block.matchAll(/\n {2}test\("([^"]+)"/g)].map((m) => m[1]);
    expect(tests).toEqual([
      "github handle: clear, then set a real handle via the live GitHub check",
    ]);
  });

  test("no code request goes to a literal address", () => {
    expect(source).not.toMatch(/requestCode\(\s*["'`]/);
    expect(source).not.toMatch(/signIn\(\s*["'`]/);
  });
});

interface Step {
  name?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Workflow {
  name?: string;
  on: Record<string, unknown>;
  jobs: Record<
    string,
    { if?: string; "timeout-minutes"?: number; steps?: Step[]; uses?: string; needs?: unknown }
  >;
}
const workflowAt = (file: string) =>
  parse(readFileSync(`${ROOT}.github/workflows/${file}`, "utf8")) as Workflow;

describe("the passwordless suite runs after a successful dev deploy, nowhere else", () => {
  const workflow = workflowAt("passwordless-auth.yml");
  const job = workflow.jobs["passwordless-auth-test"];
  const steps = job?.steps ?? [];
  const condition = (job?.if ?? "").replace(/\s+/g, " ").trim();

  test("its only trigger is a completed Auto Bump Dev run on dev", () => {
    expect(workflow.on).toEqual({
      workflow_run: { workflows: ["Auto Bump Dev"], types: ["completed"], branches: ["dev"] },
    });
  });

  test("the run it follows is the workflow that owns the dev deploy", () => {
    const bump = workflowAt("auto-bump-dev.yml");
    expect(bump.name).toBe("Auto Bump Dev");
    expect(bump.on).toEqual({ push: { branches: ["dev"] } });
    expect(bump.jobs.deploy?.uses).toBe("./.github/workflows/deploy-backend.yml");
    expect(Object.keys(workflowAt("deploy-backend.yml").jobs)).toContain("deploy-dev");
  });

  test("it needs a successful push run on dev and a successful deploy-dev job in it", () => {
    expect(condition).toBe(
      "github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_branch == 'dev' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_repository.full_name == github.repository",
    );
    const deployed = steps.find((s) => s.name === "Did this run deploy the dev Worker?");
    expect(deployed?.run).toContain('endswith("deploy-dev")');
  });

  test("it tests the deployed commit, gated on the email paths, within 10 minutes", () => {
    expect(steps[0]?.with?.ref).toBe("${{ github.event.workflow_run.head_sha }}");
    expect(job?.["timeout-minutes"]).toBe(10);
    const paths = steps.find((s) => s.name === "Did the push touch the email surface?");
    expect(paths?.if).toBe("steps.deployed.outputs.due == 'true'");
    const listed = (paths?.env?.EMAIL_PATHS ?? "").split("\n").filter(Boolean);
    expect(listed).toContain("test/auth-passwordless.test.ts");
    expect(listed).toContain(".github/workflows/passwordless-auth.yml");
    for (const path of listed) expect(existsSync(`${ROOT}${path}`)).toBe(true);
    const run = steps.find((s) => s.name === "Run passwordless auth tests");
    expect(run?.if).toBe("steps.paths.outputs.due == 'true'");
  });

  test("it diffs from the commit its last successful run covered, else the first parent", () => {
    // The run title carries the deployed commit; the lookup reads it back.
    expect((workflow as Workflow & { "run-name"?: string })["run-name"]).toBe(
      "Passwordless Auth (dev) at ${{ github.event.workflow_run.head_sha }}",
    );
    expect(steps[0]?.with?.["fetch-depth"]).toBe(0);
    expect(steps[0]?.with?.["persist-credentials"]).toBe(false);
    const script = steps.find((s) => s.name === "Did the push touch the email surface?")?.run ?? "";
    expect(script).toContain(
      "repos/$GH_REPO/actions/workflows/passwordless-auth.yml/runs?status=success&per_page=20",
    );
    expect(script).toContain('capture("at (?<sha>[0-9a-f]{40})$")');
    expect(script).toContain('select(.name == "Did the push touch the email surface?")');
    expect(script).toContain('git merge-base --is-ancestor "$base" "$HEAD_SHA"');
    expect(script).toContain('base="$HEAD_SHA^1"');
    expect(script).toContain('git diff --name-only "$base" "$HEAD_SHA"');
    // The lookup is assigned, not iterated in place, so its failure fails the step.
    expect(script).toMatch(/runs="\$\(gh api /);
  });

  test("test.yml no longer runs it, on pull requests or pushes", () => {
    expect(workflowAt("test.yml").jobs["passwordless-auth-test"]).toBeUndefined();
  });
});
