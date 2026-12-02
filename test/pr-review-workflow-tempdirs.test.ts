/**
 * The workflow tests remove every temporary directory they make (issue #1876).
 *
 * `test/pr-review-workflow.test.ts`, `test/publication-review-workflow.test.ts` and
 * `backend/test/import-capture-workflow.test.ts` run workflow shell steps against stand-in
 * servers, shims and served git repositories, and each of those needs a directory. They used to
 * stay in $TMPDIR: about 49 `pr-review-*` directories per run of the first, about 75
 * `publication-review-*` for the second and 11 `reporter-*` for the third, which a long session
 * on one machine piled into the thousands. This file runs the three files together in child
 * processes whose $TMPDIR is a directory nothing else writes to, and requires it to be empty of
 * those three prefixes afterwards. A count taken in the shared $TMPDIR would race with every
 * other test running at the same time.
 *
 * CI TIER: process. It spawns `bun test` three times at once, which takes about thirty seconds.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "tempdir-audit-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The directory prefixes the three audited files create, as the issue lists them. */
const LEAKY = /^(pr-review|publication-review|reporter)-/;

/** The files audited: each creates directories under one of the prefixes above. */
const AUDITED = [
  "test/pr-review-workflow.test.ts",
  "test/publication-review-workflow.test.ts",
  "backend/test/import-capture-workflow.test.ts",
];

async function runInPrivateTmp(file: string, tmp: string) {
  // An environment built from nothing: the child needs a PATH to find bash and git, and a HOME.
  const proc = Bun.spawn(["bun", "test", file], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: scratch, TMPDIR: tmp },
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { file, output: stdout + stderr, status };
}

describe("the audited workflow tests leave $TMPDIR as they found it", () => {
  test("no pr-review, publication-review or reporter directory survives one run", async () => {
    const tmp = join(scratch, "tmp");
    mkdirSync(tmp);
    const runs = await Promise.all(AUDITED.map((file) => runInPrivateTmp(file, tmp)));
    for (const run of runs) {
      // Each run has to have happened and passed, or an empty directory proves nothing.
      expect(run.status, `${run.file}\n${run.output}`).toBe(0);
      expect(run.output, run.file).toMatch(/\b[1-9]\d* pass\b/);
    }
    expect(readdirSync(tmp).filter((name) => LEAKY.test(name))).toEqual([]);
  }, 120_000);
});
