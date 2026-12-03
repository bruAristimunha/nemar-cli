/**
 * #1220: a subcommand's own `-v, --verbose` reaches the subcommand, and the root's `-v` is still
 * the version.
 *
 * Before the fix the root claimed its flags anywhere on the line: `nemar sandbox -v` printed the
 * version and exited, and `nemar dataset validate --verbose` never passed `--verbose` to the
 * validator. The root now reads its options only before the subcommand name, and a root flag typed
 * after a subcommand that does not declare it is moved in front of it (src/index.ts,
 * hoistRootOptions in src/lib/argv-shadowing.ts), so `nemar dataset list -v` still prints the
 * version. The table of argv rewrites is in test/hoist-root-options.unit.test.ts.
 *
 * Every case runs the real entry point (`bun run src/index.ts`) with an environment built from
 * nothing: an empty config directory, no account, the API override pointed at a local stand-in,
 * and for `dataset validate` a stand-in `deno` on PATH that records its arguments and fetches
 * nothing. What is asserted is what the user sees and what the validator was asked to do.
 *
 * CI TIER: process. It spawns the CLI and listens on a loopback port.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_URL_OVERRIDE_ENV } from "../src/lib/api/client";
import { version } from "../src/lib/version";
import { type SearchStub, startSearchStub } from "./helpers/search-stub";

const REPO_ROOT = join(import.meta.dir, "..");
const CLI_ENTRY = join(REPO_ROOT, "src", "index.ts");
const SPAWN_TIMEOUT_MS = 20_000;

let scratch: string;
let configDir: string;
let shimDir: string;
let denoLog: string;
let denoDir: string;
let dataset: string;
let stub: SearchStub;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "nemar-subcommand-verbose-"));
  configDir = join(scratch, "config");
  shimDir = join(scratch, "bin");
  denoDir = join(scratch, "deno");
  dataset = join(scratch, "ds");
  denoLog = join(scratch, "deno-calls.log");
  for (const dir of [configDir, shimDir, join(denoDir, "deps"), dataset]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(dataset, "dataset_description.json"), '{"Name":"x","BIDSVersion":"1.9.0"}');
  // A fresh deps directory keeps the validator cache from reading as stale, so the CLI does not
  // ask deno to refresh it; the shim would answer that too, and records every call either way.
  writeFileSync(
    join(shimDir, "deno"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${denoLog}"
if [ "$1" = "--version" ]; then echo "deno 2.0.0"; exit 0; fi
echo "stand-in validator report"
exit 0
`,
  );
  chmodSync(join(shimDir, "deno"), 0o755);
  stub = startSearchStub();
});

afterAll(() => {
  stub.stop();
  rmSync(scratch, { recursive: true, force: true });
});

async function nemar(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  rmSync(denoLog, { force: true });
  const proc = Bun.spawn([process.execPath, "run", CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    env: {
      PATH: `${shimDir}:/usr/bin:/bin`,
      HOME: scratch,
      TMPDIR: process.env.TMPDIR,
      NEMAR_CONFIG_DIR: configDir,
      NEMAR_NO_UPDATE_CHECK: "1",
      NEMAR_NO_BROWSER: "1",
      NO_COLOR: "1",
      DENO_DIR: denoDir,
      [API_URL_OVERRIDE_ENV]: stub.url,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: SPAWN_TIMEOUT_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

/** The validator runs the shim was asked for: the calls that name the dataset. */
function validatorRuns(): string[] {
  let calls: string[];
  try {
    calls = readFileSync(denoLog, "utf8").trim().split("\n");
  } catch {
    return [];
  }
  return calls.filter((line) => line.startsWith("run ") && line.includes(dataset));
}

describe("the root -v is the version", () => {
  for (const args of [["-v"], ["--version"]]) {
    test(`nemar ${args.join(" ")} prints the version`, async () => {
      const { stdout, code } = await nemar(args);
      expect(code).toBe(0);
      expect(stdout.trim()).toBe(version);
    });
  }

  // A root flag typed after a subcommand that does not declare it is still the root's.
  for (const args of [
    ["dataset", "list", "-v"],
    ["sandbox", "--version"],
  ]) {
    test(`nemar ${args.join(" ")} prints the version`, async () => {
      const { stdout, code } = await nemar(args);
      expect(code).toBe(0);
      expect(stdout.trim()).toBe(version);
    });
  }
});

describe("a subcommand's own -v, --verbose reaches it", () => {
  for (const flag of ["-v", "--verbose"]) {
    test(`nemar sandbox ${flag} runs sandbox in verbose mode`, async () => {
      const { stdout, code } = await nemar(["sandbox", flag]);
      expect(code).toBe(0);
      expect(stdout).toContain("NEMAR Sandbox Training");
      expect(stdout).toContain("Verbose mode: subprocess invocations will be printed");
      expect(stdout).not.toContain(version);
    });

    test(`nemar dataset validate ${flag} passes --verbose to the validator`, async () => {
      const { stdout, code } = await nemar(["dataset", "validate", flag, dataset]);
      expect(stdout).not.toBe(`${version}\n`);
      expect(stdout).toContain("stand-in validator report");
      expect(code).toBe(0);
      const runs = validatorRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0].split(" ")).toContain("--verbose");
    });
  }

  test("nemar dataset validate without the flag does not pass --verbose (control)", async () => {
    const { code } = await nemar(["dataset", "validate", dataset]);
    expect(code).toBe(0);
    const runs = validatorRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].split(" ")).not.toContain("--verbose");
  });

  // sandbox and validate read --verbose through optsWithGlobals, so the root's flag typed before
  // the subcommand turns their verbose mode on too.
  test("nemar --verbose sandbox runs sandbox in verbose mode", async () => {
    const { stdout, code } = await nemar(["--verbose", "sandbox"]);
    expect(code).toBe(0);
    expect(stdout).toContain("Verbose mode: subprocess invocations will be printed");
  });

  test("nemar --verbose dataset validate passes --verbose to the validator", async () => {
    const { code } = await nemar(["--verbose", "dataset", "validate", dataset]);
    expect(code).toBe(0);
    const runs = validatorRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].split(" ")).toContain("--verbose");
  });
});

describe("root flags typed after a subcommand that does not declare them still work", () => {
  test("nemar completion bash --verbose --no-color is not an unknown option", async () => {
    const { stdout, stderr, code } = await nemar(["completion", "bash", "--verbose", "--no-color"]);
    expect(stderr).not.toContain("unknown option");
    expect(code).toBe(0);
    expect(stdout).toContain("_nemar_complete");
  });

  // `search` reads `--verbose` through optsWithGlobals, so the form typed before the subcommand
  // (the root's flag) turns the snippet line on too; the form after it is in
  // test/search-verbose.unit.test.ts.
  test("nemar --verbose dataset search prints the README snippet", async () => {
    const { stdout, code } = await nemar([
      "--verbose",
      "dataset",
      "search",
      "P300",
      "--limit",
      "5",
    ]);
    expect(code).toBe(0);
    expect(stdout).toContain("Search results for");
    expect(stdout).toContain("expected");
  });
});
