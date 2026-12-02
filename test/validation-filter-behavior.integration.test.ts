/**
 * scripts/validator/compare-gating.sh applies the classification of the central validation
 * workflow (#1866). The text of that filter is held to the workflow by
 * validation-filter-copy.unit.test.ts; this file runs it.
 *
 * It runs the real script with the real jq and git, over a dataset laid out the way the central
 * classification distinguishes, with a stand-in validator that prints a fixed report: the filter
 * is what is under test, and the validator's own output is the input to it. No network, so it
 * needs only GNU find (`gfind` on macOS). It skips without it on a developer machine and fails
 * when CI is set, so a runner that loses GNU find cannot turn the guard into a silent skip.
 *
 * CI TIER: integration. It spawns processes (bash, git, jq), which a unit-pure shard does not do.
 */

import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SCRIPT = join(ROOT, "scripts/validator/compare-gating.sh");

const created: string[] = [];
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});
function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** A report of the shape the validator prints. */
function report(
  issues: { code: string; location: string; severity?: string; subCode?: string }[],
): string {
  return JSON.stringify({
    issues: {
      issues: issues.map((issue) => ({ severity: "error", issueMessage: "stand-in", ...issue })),
    },
  });
}

function git(cwd: string, ...args: string[]): void {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: cwd,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
}

const hasGnuFind = ["gfind", "find"].some(
  (name) =>
    Bun.which(name) !== null &&
    Bun.spawnSync([name, ".", "-maxdepth", "0", "-printf", ""], { cwd: ROOT }).exitCode === 0,
);
// On a developer machine without GNU find the cases skip; in CI they run, and fail on the script's
// own "GNU find is required".
const skipWithoutFind = !hasGnuFind && !process.env.CI;

/**
 * A dataset repository with annexed symlinks, pointer files and tracked files, and a git-annex
 * branch that holds the content record (.log.rmet) of one of the symlinks.
 */
function buildDataset(): string {
  const dataset = join(freshDir("filter-behavior-"), "ds");
  const eeg = join(dataset, "sub-01/eeg");
  const tracked = join(dataset, "sub-02/eeg");
  mkdirSync(eeg, { recursive: true });
  mkdirSync(tracked, { recursive: true });
  git(dataset, "init", "--quiet", "-b", "trunk");

  // Annexed symlinks. The first has its content on a special remote (a .log.rmet entry on the
  // git-annex branch), so the validator reads it; the others have none, so it sees an empty file.
  const readableKey = "SHA256E-s9--aa.json";
  const unreadableKey = "SHA256E-s9--bb.edf";
  symlinkSync(
    `../../.git/annex/objects/aa/${readableKey}/${readableKey}`,
    join(dataset, "sub-01/readable.json"),
  );
  symlinkSync(
    `../../../.git/annex/objects/bb/${unreadableKey}/${unreadableKey}`,
    join(eeg, "sub-01_task-a_eeg.edf"),
  );
  symlinkSync(
    `../../../.git/annex/objects/bb/${unreadableKey}/${unreadableKey}`,
    join(eeg, "sub-01_task-c_eeg.edf"),
  );
  // A pointer file, which the validator never reads, and an annexed sidecar that is one.
  writeFileSync(join(dataset, "sub-01/pointer.json"), "/annex/objects/SHA256E-s9--cc.json\n");
  writeFileSync(join(eeg, "sub-01_task-a_eeg.json"), "/annex/objects/SHA256E-s9--dd.json\n");
  // Tracked, readable files, in a directory with no annexed sidecar.
  writeFileSync(join(tracked, "sub-02_task-b_eeg.edf"), "0".repeat(2000));
  writeFileSync(join(tracked, "sub-02_task-b_eeg.json"), "{}\n");
  git(dataset, "add", "-A");
  git(dataset, "commit", "--quiet", "-m", "dataset");
  git(dataset, "checkout", "--quiet", "--orphan", "git-annex");
  git(dataset, "rm", "-r", "-f", "--quiet", ".");
  mkdirSync(join(dataset, "aa/bb"), { recursive: true });
  writeFileSync(join(dataset, "aa/bb", `${readableKey}.log.rmet`), "0 remote\n");
  git(dataset, "add", "-A");
  git(dataset, "commit", "--quiet", "-m", "annex");
  git(dataset, "checkout", "--quiet", "-f", "trunk");
  return dataset;
}

const ISSUES = [
  // Skipped: the validator could not read these files.
  { code: "FILE_READ", location: "/sub-01/eeg/sub-01_task-c_eeg.edf" },
  { code: "JSON_INVALID", location: "/sub-01/pointer.json" },
  // Skipped: a key a sidecar that cannot be read would supply (rule d), even on a tracked file.
  {
    code: "SIDECAR_KEY_REQUIRED",
    subCode: "TaskName",
    location: "/sub-01/eeg/sub-01_task-a_eeg.edf",
  },
  // Counted: a path-only code on an annex file; the same code for a sidecar nothing hides;
  // an error on a file whose content was readable; an error on a tracked file; a plain error.
  { code: "EMPTY_FILE", location: "/sub-01/eeg/sub-01_task-c_eeg.edf" },
  {
    code: "SIDECAR_KEY_REQUIRED",
    subCode: "TaskName",
    location: "/sub-02/eeg/sub-02_task-b_eeg.edf",
  },
  { code: "JSON_INVALID", location: "/sub-01/readable.json" },
  { code: "TSV_EQUAL_ROWS", location: "/participants.tsv" },
  // Not an error at all.
  { code: "EMPTY_FILE", location: "/README", severity: "warning" },
];

/** Run the script over a dataset, with a stand-in validator first on PATH, and extra scripts beside it. */
function compare(
  dataset: string,
  extraBin: Record<string, string> = {},
): { out: string; exitCode: number; stdout: string; stderr: string } {
  const bin = freshDir("filter-behavior-bin-");
  const reportFile = join(bin, "report.json");
  writeFileSync(reportFile, report(ISSUES));
  // The stand-in validator: prints the fixed report and exits 16, which is "errors found".
  writeFileSync(join(bin, "deno"), `#!/bin/sh\ncat "${reportFile}"\nexit 16\n`);
  chmodSync(join(bin, "deno"), 0o755);
  for (const [name, body] of Object.entries(extraBin)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const out = freshDir("filter-behavior-out-");
  const proc = Bun.spawnSync(
    [
      "bash",
      SCRIPT,
      "--old",
      "1.0.0",
      "--new",
      "1.0.1",
      "--ids",
      "",
      "--local",
      dataset,
      "--out",
      out,
    ],
    {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TMPDIR: freshDir("filter-behavior-tmp-"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    out,
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("compare-gating.sh applies the central classification", () => {
  test.skipIf(!process.env.CI)("GNU find is present on a CI runner", () => {
    expect(hasGnuFind).toBe(true);
  });

  test.skipIf(skipWithoutFind)(
    "counts what the central workflow counts, not every error away from an annex pointer",
    () => {
      const run = compare(buildDataset());
      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stdout).toContain("compared 1 of 1 datasets; 0 changed");

      const gating = readFileSync(join(run.out, "run/ds.1.0.1.gating"), "utf-8").trim().split("\n");
      expect(gating, run.stderr).toEqual(
        [
          "EMPTY_FILE\t-\t/sub-01/eeg/sub-01_task-c_eeg.edf",
          "JSON_INVALID\t-\t/sub-01/readable.json",
          "SIDECAR_KEY_REQUIRED\tTaskName\t/sub-02/eeg/sub-02_task-b_eeg.edf",
          "TSV_EQUAL_ROWS\t-\t/participants.tsv",
        ].sort(),
      );
      expect(readFileSync(join(run.out, "results.tsv"), "utf-8")).toContain(
        "ds\tcompared\t4\t4\tno\t-",
      );
    },
    60_000,
  );

  // The pointer step reads the content records off the git-annex branch. If listing them fails,
  // the unreadable-content list comes out empty and symlinks would count as readable, so the
  // dataset must not be reported as compared. The stand-in git fails only that one command.
  test.skipIf(skipWithoutFind)(
    "a dataset whose git-annex branch cannot be listed is not compared",
    () => {
      const realGit = Bun.which("git");
      expect(realGit).not.toBeNull();
      const run = compare(buildDataset(), {
        git: `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = ls-tree ]; then echo "fatal: stand-in ls-tree failure" >&2; exit 128; fi\ndone\nexec "${realGit}" "$@"\n`,
      });
      expect(run.exitCode, run.stderr).toBe(1);
      const row = readFileSync(join(run.out, "results.tsv"), "utf-8").trim().split("\n")[1];
      expect(row).toContain("ds\tnot_compared\t-\t-\t-\tcould not list the annex pointers");
      expect(row).toContain("stand-in ls-tree failure");
      expect(run.stderr).toContain(
        "compare-gating.sh: ds not compared: could not list the annex pointers",
      );
    },
    60_000,
  );
});
