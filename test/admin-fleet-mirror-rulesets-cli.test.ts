/**
 * Run the real CLI against the admin router, migrated SQLite and the GitHub ruleset stand-in.
 * CI TIER: integration.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRANCH_RULESET_NAME } from "../backend/src/services/github";
import type { Bindings } from "../backend/src/types/bindings";
import { freshDb, realD1 } from "../backend/test/helpers/d1";
import { startRulesetStandIn } from "../backend/test/helpers/github-rulesets";
import { makePrQueueApp } from "../backend/test/helpers/pr-queue-app";
import { seedUser } from "../backend/test/helpers/publication-review";

const ROOT = join(import.meta.dir, "..");
const ADMIN_KEY = "cli-mirror-rulesets-admin-key-0123456789abcdef";
const MISSING = "on000201";
const UNKNOWN = "on000202";

test("--apply enforces missing mirrors only and exits 1 for an unknown read", async () => {
  const db = freshDb();
  const configDir = mkdtempSync(join(tmpdir(), "mirror-rulesets-cli-"));
  const github = startRulesetStandIn();
  const githubConfig = globalThis as { NEMAR_GITHUB_API_URL?: string };
  githubConfig.NEMAR_GITHUB_API_URL = github.url;
  const requests: Array<{ id: string; body: unknown }> = [];
  const handle = makePrQueueApp();
  const env = {
    DB: realD1(db),
    GITHUB_ADMIN_PAT: "test-local-github-token",
    CENTRAL_CHECK_DISPATCH: "1",
  } as Bindings;
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/notices") return Response.json({ notices: [] });
      if (path === "/datasets/facets") return Response.json({});
      const enforce = /^\/admin\/datasets\/([^/]+)\/enforce$/.exec(path);
      if (enforce && req.method === "POST") {
        requests.push({ id: enforce[1], body: await req.clone().json() });
      }
      return handle(req, env);
    },
  });

  async function cli(...args: string[]) {
    const proc = Bun.spawn({
      cmd: [
        process.execPath,
        "--no-env-file",
        "run",
        "src/index.ts",
        "admin",
        "fleet",
        "mirror-rulesets",
        ...args,
      ],
      cwd: ROOT,
      env: {
        NEMAR_CONFIG_DIR: configDir,
        TEST_API_URL: api.url.origin,
        NEMAR_NO_UPDATE_CHECK: "1",
        NEMAR_NO_BROWSER: "1",
        NO_COLOR: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  try {
    const ownerId = await seedUser(db, "mirror-admin", "admin", ADMIN_KEY);
    for (const id of [MISSING, UNKNOWN]) {
      db.run(
        `INSERT INTO datasets (dataset_id, name, owner_user_id, github_repo, status, visibility, source)
         VALUES (?, ?, ?, ?, 'active', 'public', 'openneuro')`,
        [id, id, ownerId, `nemarDatasets/${id}`],
      );
    }
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        activeAccount: "mirror-admin",
        accounts: { "mirror-admin": { apiKey: ADMIN_KEY } },
      }),
    );
    github.bidsConclusion.set(MISSING, "failure");

    const list = await cli("--limit", "1");
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toContain(`Missing: ${MISSING}`);
    expect(list.stdout).toContain(`--after ${MISSING}`);
    expect(requests).toEqual([]);

    github.failNext("GET", new RegExp(`${UNKNOWN}/rulesets$`), 500, 3);
    const apply = await cli("--apply", "--json");
    expect(apply.code, apply.stderr).toBe(1);
    expect(JSON.parse(apply.stdout)).toMatchObject({
      missing: [MISSING],
      unknown: [UNKNOWN],
      applied: [
        { dataset_id: MISSING, branch_ruleset: { status: "ok" }, tag_ruleset: { status: "ok" } },
      ],
    });
    expect(requests).toEqual([{ id: MISSING, body: { dry_run: false } }]);
    expect(github.rulesets.get(MISSING)?.map((r) => r.name)).toContain(BRANCH_RULESET_NAME);

    github.failNext("GET", new RegExp(`${UNKNOWN}/commits/main/check-runs$`), 403);
    const skipped = await cli("--after", MISSING, "--apply");
    expect(skipped.code, skipped.stderr).toBe(1);
    expect(skipped.stdout).toContain(`${UNKNOWN} branch_ruleset: skipped (FETCH_ERROR)`);
    expect(skipped.stdout).toContain(`${UNKNOWN} tag_ruleset: not attempted`);
    expect(requests).toEqual([
      { id: MISSING, body: { dry_run: false } },
      { id: UNKNOWN, body: { dry_run: false } },
    ]);

    // The branch ruleset POST succeeds. Refuse the next POST, which installs tag protection.
    const rulesetsPath = new RegExp(`${UNKNOWN}/rulesets$`);
    github.beforeNext("POST", rulesetsPath, () => {
      github.beforeNext("POST", rulesetsPath, () => {
        github.failNext("POST", rulesetsPath, 403);
      });
    });
    const tagFailed = await cli("--after", MISSING, "--apply");
    expect(tagFailed.stdout).toContain(`${UNKNOWN} branch_ruleset: ok`);
    expect(tagFailed.stdout).toContain(`${UNKNOWN} tag_ruleset: failed`);
    expect(tagFailed.code, tagFailed.stderr).toBe(1);
  } finally {
    githubConfig.NEMAR_GITHUB_API_URL = undefined;
    api.stop(true);
    github.stop();
    db.close();
    rmSync(configDir, { recursive: true, force: true });
  }
}, 20_000);
