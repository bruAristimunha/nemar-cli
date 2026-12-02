/**
 * No `.rules/` file may tell a contributor to branch from or rebase onto
 * `main` (issue #1756).
 * `main` is production; the integration branch is `dev`, and AGENTS.md says to
 * cut worktrees from `origin/dev`.
 * A branch cut from `main` misses the unreleased work on `dev` and conflicts
 * with it at the first rebase.
 *
 * Real filesystem, no mocks.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const rulesDir = join(import.meta.dir, "..", ".rules");
const rules = readdirSync(rulesDir)
  .filter((f) => f.endsWith(".md"))
  .map((f) => ({ name: f, text: readFileSync(join(rulesDir, f), "utf8") }));

describe(".rules branch base", () => {
  test("there are rules files to check", () => {
    expect(rules.length).toBeGreaterThan(0);
  });

  test("no rules file branches from or rebases onto main", () => {
    const offenders = rules
      .filter(
        (r) => r.text.includes("git rebase origin/main") || r.text.includes("Branch from main"),
      )
      .map((r) => r.name);
    expect(offenders).toEqual([]);
  });

  test("a rules file names origin/dev as the branch base", () => {
    expect(rules.some((r) => r.text.includes("origin/dev"))).toBe(true);
  });
});
