/**
 * `locationLogs` for a key whose log git-annex stores under an ESCAPED file name (#1919).
 *
 * A URL key holding `&`, `%`, `:` and `/` has its log at `<hashdir>URL--http&c%%example.org%a&ab&sc.log`,
 * while `git annex examinekey` prints the key as written. A read under the written name finds
 * no object and answers "" ("no log"), which `isDead` reads as not dead: the importer's purge
 * list (ADR 0089) would then copy a key that is dead on NEMAR's git-annex branch.
 *
 * The repository is built by real `git annex` commands (registerurl, then dead); the expectation
 * is git-annex's own `whereis` and the committed log text, never a value computed here.
 *
 * Skipped when git-annex is unavailable, and failed then in CI (`NEMAR_REQUIRE_SCRUB_TOOLS=1`).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isDead, locationLogs, presentIn } from "../../../scripts/scrub/git/git-lib";
import { HAVE_ANNEX, cleanupRoots, git, makeRoot, sh } from "./fixture";

afterAll(cleanupRoots);

const SUITE = HAVE_ANNEX ? describe : describe.skip;

/** A key git-annex accepts and whose log file name needs every escape it has. */
const URL_KEY = "URL--http://example.org/a&b%c";
const WEB_UUID = "00000000-0000-0000-0000-000000000001";

SUITE("locationLogs, a key whose log name is escaped", () => {
  test("a URL key is read as present, then as dead, never as no log", async () => {
    const root = makeRoot();
    const repo = join(root, "repo");
    sh(root, ["mkdir", "-p", repo]);
    git(repo, "init", "-q", "-b", "main");
    sh(repo, ["git", "annex", "init", "--quiet", "escaped"]);
    sh(repo, ["git", "annex", "registerurl", URL_KEY, "http://example.org/a&b%c"]);
    sh(repo, ["git", "annex", "merge"]);

    const [live] = await locationLogs(repo, [URL_KEY]);
    expect(live).not.toBe("");
    expect([...presentIn(live as string)]).toEqual([WEB_UUID]);
    expect(isDead(live as string)).toBe(false);

    // Retract the web's claim, then mark the key dead: the state a dead upstream URL key is in.
    sh(repo, ["git", "annex", "setpresentkey", URL_KEY, WEB_UUID, "0"]);
    sh(repo, ["git", "annex", "dead", "--quiet", "--key", URL_KEY]);
    sh(repo, ["git", "annex", "merge"]);

    const [dead] = await locationLogs(repo, [URL_KEY]);
    expect(dead).not.toBe("");
    expect(presentIn(dead as string).size).toBe(0);
    expect(isDead(dead as string)).toBe(true);
  }, 60_000);
});
