/**
 * `nemar admin compute derivatives list|show|promote|sync|takedown|relocate` (portable compute, card V1b; ADR 0123), driven
 * through the real entry point against the REAL routes: the Worker's admin router behind its real
 * authentication and admin middleware, over real SQLite carrying every migration, served on a loopback port
 * and reached through TEST_API_URL. The derivatives bucket is Miniflare's R2 through the Worker's own
 * binding. What the command prints is what the route answers.
 *
 * The properties, each with a test of its own: a Worker whose store is not bound exits 1 with
 * `derivatives_unavailable` for every command; `list` prints, filters and prints pure JSON under `--json`;
 * `show` prints a row and says when it has no description yet; `promote` raises one step, an administrator is
 * refused `published` with `owner_only` and the owner is not, an unknown key and a class that is not one exit 1
 * with the word; `sync` prints its counts; `takedown` dates a row for the owner with a category and a reference,
 * refuses an administrator with `owner_only` and a published row with `not_removable`, and asks first; `promote` refuses
 * a row still under `d/<key>/` with `legacy_location`, and `relocate --until-done` moves one into its folder of the
 * public bucket (Miniflare's R2 behind the one S3 stand-in, `nemar-dev`) and stops at `done`; wrong arguments are
 * refused before anything is sent; a member's key and no key exit 1.
 *
 * CI TIER: integration, like the other CLI suites that start the binary against a local server.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "bun";
import { Miniflare } from "miniflare";
import {
  buildPublicAccessPolicy,
  withExactDerivativeCarveOuts,
} from "../backend/src/services/bucket-policy";
import { PURGE_OWED_AUDIT_ACTION } from "../backend/src/services/compute-derivatives";
import type { Bindings } from "../backend/src/types/bindings";
import {
  COMPUTE_KEYS,
  type ComputeWho,
  makeComputeApp,
  seedComputeUsers,
} from "../backend/test/helpers/compute-app";
import { COMPUTE_RESET_BUDGET_MS, HARNESS_BUCKETS } from "../backend/test/helpers/compute-harness";
import {
  type LifecycleFixture,
  startLifecycleFixture,
} from "../backend/test/helpers/compute-lifecycle-fixture";
import { seedEegDataset } from "../backend/test/helpers/compute-pipeline-fixture";
import {
  type ComputeS3Standin,
  startComputeS3Standin,
} from "../backend/test/helpers/compute-s3-standin";
import { keepMiniflareForFile } from "../backend/test/helpers/miniflare-lifecycle";
import { retryInfrastructure } from "../backend/test/helpers/neurobagel-harness";

const CLI_ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const REPO_ROOT = join(import.meta.dir, "..");
const handle = makeComputeApp();

let fx: LifecycleFixture;
let configDir: string;
/** Requests the server saw (the `/notices` call of the CLI is not counted). */
let seen: string[] = [];
/** The body of the last sync the server saw. */
let lastSyncBody: unknown = null;
/** What the Worker's environment is for a request: the store bound, unless a test says. */
let workerEnv: Partial<Bindings> = {};
/**
 * A Worker from before card D4: its sync answer carries no orphan count. The real answer with those keys taken out,
 * as that Worker sent it.
 */
let workerBeforeOrphans = false;
/** A Worker from before card D8: its sync answer carries neither purge count. */
let workerBeforePurge = false;

const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/notices") return Response.json({ notices: [] });
    seen.push(`${req.method} ${url.pathname}${url.search}`);
    if (url.pathname.endsWith("/derivatives/sync")) {
      lastSyncBody = JSON.parse((await req.clone().text()) || "{}");
    }
    const res = await handle(
      req,
      fx.env({
        ENVIRONMENT: "development",
        COMPUTE_DERIVATIVES: derivativesHost.current.bucket,
        COMPUTE_DERIVATIVES_BUCKET_NAME: "nemar-compute-derivatives",
        ...workerEnv,
      }),
    );
    if (
      !(workerBeforeOrphans || workerBeforePurge) ||
      !url.pathname.endsWith("/derivatives/sync")
    ) {
      return res;
    }
    const body = (await res.json()) as Record<string, unknown>;
    for (const key of Object.keys(body)) {
      if (workerBeforeOrphans && key.startsWith("orphans_")) delete body[key];
      if (workerBeforePurge && (key === "datasets_purging" || key === "objects_purged")) {
        delete body[key];
      }
    }
    return Response.json(body, { status: res.status });
  },
});
const API = `http://127.0.0.1:${server.port}`;

const derivativesHost = keepMiniflareForFile({
  start: () =>
    retryInfrastructure("miniflare", async () => {
      const mf = new Miniflare({
        modules: true,
        script: "export default { fetch() { return new Response('ok') } }",
        compatibilityDate: "2024-12-01",
        r2Buckets: ["COMPUTE_DERIVATIVES", "PUBLIC"],
      });
      try {
        const bucket = (await mf.getR2Bucket("COMPUTE_DERIVATIVES")) as unknown as R2Bucket;
        const pub = (await mf.getR2Bucket("PUBLIC")) as unknown as R2Bucket;
        await bucket.list({ limit: 1 });
        await pub.list({ limit: 1 });
        return { mf, bucket, pub };
      } catch (err) {
        await mf.dispose().catch(() => {});
        throw err;
      }
    }),
  probe: ({ bucket }) => bucket.list({ limit: 1 }),
});

/** The public bucket a relocation writes into, and the S3 stand-in that serves it (versioned, as `nemar` is). */
const PUBLIC_BUCKET = "nemar-dev";
const publicServed: Record<string, R2Bucket> = {};
let publicStandin: ComputeS3Standin;

beforeAll(async () => {
  fx = await startLifecycleFixture();
  publicServed[PUBLIC_BUCKET] = derivativesHost.current.pub;
  publicStandin = startComputeS3Standin({
    accessKeyId: fx.harness.standin.accessKeyId,
    secretAccessKey: fx.harness.standin.secretAccessKey,
    buckets: publicServed,
    versioned: [PUBLIC_BUCKET],
  });
}, 120_000);

afterAll(async () => {
  server.stop(true);
  publicStandin?.stop();
  await fx?.dispose();
}, 30_000);

/** Every object of a bucket deleted, so a case starts from empty stores. */
async function emptyBucket(bucket: R2Bucket): Promise<void> {
  for (;;) {
    const listed = await bucket.list({ limit: 1000 });
    if (listed.objects.length === 0) return;
    await bucket.delete(listed.objects.map((o) => o.key));
  }
}

beforeEach(async () => {
  await fx.reset();
  publicServed[PUBLIC_BUCKET] = derivativesHost.current.pub;
  await emptyBucket(derivativesHost.current.bucket);
  await emptyBucket(derivativesHost.current.pub);
  publicStandin.resetVersions();
  await seedComputeUsers(fx.harness.db);
  seen = [];
  workerEnv = {};
  workerBeforeOrphans = false;
  workerBeforePurge = false;
  configDir = mkdtempSync(join(tmpdir(), "nemar-compute-derivatives-cli-"));
}, COMPUTE_RESET_BUDGET_MS);

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

interface Ran {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runCli(
  who: ComputeWho | null,
  args: string[],
  group: string[] = ["compute", "derivatives"],
): Promise<Ran> {
  if (who === null) {
    rmSync(join(configDir, "config.json"), { force: true });
  } else {
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        activeAccount: "computecli",
        accounts: { computecli: { apiKey: COMPUTE_KEYS[who] } },
      }),
    );
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({
    ...process.env,
    NEMAR_CONFIG_DIR: configDir,
    TEST_API_URL: API,
    NEMAR_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    FORCE_COLOR: undefined,
    CLICOLOR_FORCE: undefined,
  })) {
    if (v !== undefined) env[k] = v;
  }
  const proc = spawn({
    cmd: ["bun", "run", CLI_ENTRY, "admin", ...group, ...args],
    cwd: REPO_ROOT,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return { stdout, stderr, exitCode: await proc.exited };
}

const KEY = "a1".repeat(32);

/**
 * A stored `canary` derivative of `nm000104`, written with SQL the table accepts: under `d/<key>/` (a copied row),
 * or with `folder` in its folder of the public store (a relocated or direct row, which alone may be promoted).
 */
async function seedStored(key = KEY, dataset = "nm000104", folder = false): Promise<void> {
  // A derivative is kept only while its dataset is there: the promotions check it.
  await seedEegDataset(fx.env(), dataset);
  await fx
    .env()
    .DB.prepare(
      `INSERT INTO compute_derivatives
         (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest,
          image_digest, job_id, stamp_id, state, copied, object_count, bytes, stored_at, expires_at,
          location)
       VALUES (?1, ?2, 'v1.0.0', 'nemar-floor', '1.0.0', 'eegprep@0.5.0', 'zarr', 'serving', ?3, ?4,
               ?5, ?6, 'stored', 2, 2, 100, datetime('now'), datetime('now', '+30 days'),
               'd/' || ?1 || '/')`,
    )
    .bind(
      key,
      dataset,
      `sha256:${"b2".repeat(32)}`,
      `sha256:${"c3".repeat(32)}`,
      `job_${key.slice(0, 24)}`,
      Math.floor(Math.random() * 1_000_000) + 1,
    )
    .run();
  if (folder) {
    await fx
      .env()
      .DB.prepare("UPDATE compute_derivatives SET location = NULL WHERE key = ?1")
      .bind(key)
      .run();
  }
}

describe("a Worker whose store is not bound", () => {
  test("every command exits 1 with derivatives_unavailable", async () => {
    workerEnv = { COMPUTE_DERIVATIVES: undefined };
    for (const args of [
      ["list"],
      ["show", KEY],
      ["promote", KEY],
      ["sync"],
      ["takedown", KEY, "--category", "superseded", "--yes"],
      ["relocate", KEY],
    ]) {
      const r = await runCli("admin", args);
      expect(r.exitCode).toBe(1);
      expect(r.stdout + r.stderr).toContain("derivatives_unavailable");
    }
  });
});

describe("list and show", () => {
  test("list prints the derivative, filters by dataset, and prints pure JSON under --json", async () => {
    await seedStored();
    await seedStored("b7".repeat(32), "nm000105");
    const all = await runCli("admin", ["list"]);
    expect(all.exitCode).toBe(0);
    expect(all.stdout).toContain(KEY);
    expect(all.stdout).toContain("nm000105");
    const one = await runCli("admin", ["list", "--dataset", "nm000105"]);
    expect(one.stdout).toContain("b7".repeat(32));
    expect(one.stdout).not.toContain(KEY);
    const json = await runCli("owner", ["list", "--json", "--limit", "1"]);
    expect(json.exitCode).toBe(0);
    expect((JSON.parse(json.stdout) as { derivatives: unknown[] }).derivatives).toHaveLength(1);
    expect((await runCli("admin", ["list", "--dataset", "nm099998"])).stdout).toContain(
      "No derivatives.",
    );
  });

  test("show prints a row, and says a stored one has no description until it is written", async () => {
    await seedStored();
    const r = await runCli("admin", ["show", KEY]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain(KEY);
    expect(r.stdout).toContain("canary");
    expect(r.stdout).toContain("no description yet");
    await derivativesHost.current.bucket.put(
      `d/${KEY}/derivative.json`,
      JSON.stringify({
        Citation: "Derived from nm000104 version v1.0.0 by NEMAR's nemar-floor 1.0.0.",
      }),
    );
    const again = await runCli("admin", ["show", KEY]);
    expect(again.stdout).toContain("Derived from nm000104 version v1.0.0");
    const json = await runCli("admin", ["show", KEY, "--json"]);
    expect(
      (JSON.parse(json.stdout) as { description: { Citation: string } }).description.Citation,
    ).toContain("nemar-floor");
    const missing = await runCli("admin", ["show", "f".repeat(64)]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout + missing.stderr).toContain("derivative_not_found");
  });

  test("show and list carry where a derivative's files are: d/<key>/ for a copied row (MUTATION: drop the location line or field)", async () => {
    await seedStored();
    const shown = await runCli("admin", ["show", KEY]);
    expect(shown.exitCode).toBe(0);
    expect(shown.stdout).toContain(`  location d/${KEY}/\n`);
    const list = await runCli("admin", ["list", "--json"]);
    expect(list.exitCode).toBe(0);
    const rows = (JSON.parse(list.stdout) as { derivatives: { key: string; location: string }[] })
      .derivatives;
    expect(rows.find((r) => r.key === KEY)?.location).toBe(`d/${KEY}/`);
  });

  test("a row stored direct (location NULL) answers its folder's public prefix (MUTATION: answer the raw column)", async () => {
    await seedStored();
    await fx
      .env()
      .DB.prepare("UPDATE compute_derivatives SET location = NULL WHERE key = ?1")
      .bind(KEY)
      .run();
    const prefix = `nm000104/nemar-derivatives/nemar-floor_1.0.0_v1.0.0_zarr_job_${KEY.slice(0, 24)}/`;
    const list = await runCli("admin", ["list", "--json"]);
    const rows = (JSON.parse(list.stdout) as { derivatives: { key: string; location: string }[] })
      .derivatives;
    expect(rows.find((r) => r.key === KEY)?.location).toBe(prefix);
    const shown = await runCli("admin", ["show", KEY, "--json"]);
    expect(
      (JSON.parse(shown.stdout) as { derivative: { location: string } }).derivative.location,
    ).toBe(prefix);
  });
});

describe("a partial derivative (ADR 0123, amendment 2026-12-04)", () => {
  test("list and show say it is partial and how many stores it lacks; a whole one says nothing", async () => {
    await seedStored();
    await seedStored("b7".repeat(32), "nm000105");
    await fx
      .env()
      .DB.prepare("UPDATE compute_derivatives SET unread_stores = 2 WHERE key = ?1")
      .bind(KEY)
      .run();
    const list = await runCli("admin", ["list"]);
    expect(list.exitCode).toBe(0);
    const lines = list.stdout.split("\n");
    expect(lines.find((l) => l.startsWith(KEY))).toContain("partial: 2 stores in scope not read");
    expect(lines.find((l) => l.startsWith("b7".repeat(32)))).not.toContain("partial");
    const shown = await runCli("admin", ["show", KEY]);
    expect(shown.stdout).toContain("partial: 2 stores in scope not read");
    const json = await runCli("admin", ["show", KEY, "--json"]);
    expect(
      (JSON.parse(json.stdout) as { derivative: { unread_stores: number } }).derivative
        .unread_stores,
    ).toBe(2);
  });
});

describe("promote", () => {
  test("a partial derivative is refused over a whole catalog one, and --allow-partial raises it", async () => {
    const WHOLE = "c4".repeat(32);
    await seedStored(KEY, "nm000104", true);
    const db = fx.env().DB;
    // A second derivative of the same dataset, recipe and input, made by another run.
    await db
      .prepare(
        `INSERT INTO compute_derivatives
           (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest,
            image_digest, job_id, stamp_id, state, copied, object_count, bytes, stored_at, expires_at,
            location)
         SELECT ?1, dataset_id, version, recipe, recipe_version, engine, input, profile, ?2, image_digest,
                ?3, stamp_id + 1, state, copied, object_count, bytes, stored_at, expires_at, NULL
           FROM compute_derivatives WHERE key = ?4`,
      )
      .bind(WHOLE, `sha256:${"d5".repeat(32)}`, `job_${WHOLE.slice(0, 24)}`, KEY)
      .run();
    // The insert's trigger gives a row with no signed product the legacy location: it is in its folder.
    await db
      .prepare("UPDATE compute_derivatives SET location = NULL WHERE key = ?1")
      .bind(WHOLE)
      .run();
    await db
      .prepare("UPDATE compute_derivatives SET unread_stores = 1 WHERE key = ?1")
      .bind(KEY)
      .run();
    expect((await runCli("admin", ["promote", WHOLE])).exitCode).toBe(0);
    const refused = await runCli("admin", ["promote", KEY]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("partial_supersedes_whole");
    const allowed = await runCli("admin", ["promote", KEY, "--allow-partial"]);
    expect(allowed.exitCode).toBe(0);
    expect(allowed.stdout).toContain("raised to catalog");
  });

  test("an administrator raises to catalog, is refused published, and the owner is not", async () => {
    await seedStored(KEY, "nm000104", true);
    const catalog = await runCli("admin", ["promote", KEY]);
    expect(catalog.exitCode).toBe(0);
    expect(catalog.stdout).toContain("raised to catalog");
    const refused = await runCli("admin", ["promote", KEY, "--to", "published", "--yes"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("owner_only");
    const owner = await runCli("owner", ["promote", KEY, "--to", "published", "--yes", "--json"]);
    expect(owner.exitCode).toBe(0);
    expect(
      (JSON.parse(owner.stdout) as { derivative: { retention: string; doi: null } }).derivative,
    ).toMatchObject({ retention: "published", doi: null });
    // No step back: the same request again is refused with its word.
    const again = await runCli("owner", ["promote", KEY, "--to", "published", "--yes"]);
    expect(again.exitCode).toBe(1);
    expect(again.stdout + again.stderr).toContain("not_promotable");
  });

  test("raising to published asks first, and without a yes sends nothing (MUTATION: skip the question)", async () => {
    await seedStored(KEY, "nm000104", true);
    expect((await runCli("admin", ["promote", KEY])).exitCode).toBe(0);
    seen = [];
    // Standard input is not a terminal here, so the question cannot be answered: nothing is changed.
    const asked = await runCli("owner", ["promote", KEY, "--to", "published"]);
    expect(asked.exitCode).toBe(1);
    expect(asked.stdout + asked.stderr).toContain("not answered yes");
    expect(seen).toEqual([]);
    const row = await fx
      .env()
      .DB.prepare("SELECT retention FROM compute_derivatives WHERE key = ?1")
      .bind(KEY)
      .first<{ retention: string }>();
    expect(row?.retention).toBe("catalog");
    // A catalog promotion needs no question.
    expect((await runCli("admin", ["promote", "--help"])).stdout).toContain("--yes");
  });

  test("a child is raised with its parents, which are printed, and a parent that cannot be raised refuses it with its reason and key (ADR 0148 decision 11)", async () => {
    const PARENT = "b2".repeat(32);
    await seedStored(PARENT, "nm000105", true);
    await seedStored(KEY, "nm000104", true);
    const db = fx.env().DB;
    await db
      .prepare("UPDATE compute_derivatives SET parent_key = ?1 WHERE key = ?2")
      .bind(PARENT, KEY)
      .run();
    // The parent has expired: the child is refused, and nothing changes.
    await db
      .prepare(
        "UPDATE compute_derivatives SET state = 'expired', ended_at = datetime('now') WHERE key = ?1",
      )
      .bind(PARENT)
      .run();
    const refused = await runCli("admin", ["promote", KEY]);
    expect(refused.exitCode).toBe(1);
    const said = refused.stdout + refused.stderr;
    expect(said).toContain("parent_not_promotable");
    expect(said).toContain("parent_expired");
    expect(said).toContain(PARENT);
    await db
      .prepare("UPDATE compute_derivatives SET state = 'stored', ended_at = NULL WHERE key = ?1")
      .bind(PARENT)
      .run();
    const raised = await runCli("admin", ["promote", KEY]);
    expect(raised.exitCode).toBe(0);
    expect(raised.stdout).toContain(`parent raised with it: ${PARENT}`);
    const help = await runCli("admin", ["promote", "--help-all"]);
    expect(help.stdout).toContain("parent_not_promotable");
    // The help says publishing a child publishes its parents, before anyone is asked.
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "publishing a child publishes its parents too",
    );
  });

  test("the compute help names the derivative store and the sync help says what it bounds", async () => {
    const compute = await runCli("admin", ["--help"], ["compute"]);
    expect(compute.exitCode).toBe(0);
    expect(compute.stdout.replace(/\s+/g, " ")).toContain("derivative store");
    expect(compute.stdout).toContain("derivatives");
    const sync = await runCli("admin", ["sync", "--help"]);
    expect(sync.stdout.replace(/\s+/g, " ")).toContain("at most 150");
  });

  test("a derivative still under d/<key>/ is refused legacy_location, and show says its layout (MUTATION: drop the guard)", async () => {
    await seedStored();
    const refused = await runCli("admin", ["promote", KEY]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("legacy_location");
    expect((await runCli("admin", ["show", KEY])).stdout).toContain("  layout legacy\n");
    const help = await runCli("admin", ["promote", "--help-all"]);
    expect(help.stdout.replace(/\s+/g, " ")).toContain("legacy_location");
  });

  test("an unknown key exits 1 with its word", async () => {
    const r = await runCli("admin", ["promote", "e5".repeat(32)]);
    expect(r.exitCode).toBe(1);
    expect(r.stdout + r.stderr).toContain("derivative_not_found");
  });
});

describe("sync", () => {
  test("it prints the counts of one pass, and its JSON is the Worker's answer", async () => {
    const r = await runCli("admin", ["sync", "--max-objects", "5"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("examined 0: created 0");
    const json = await runCli("owner", ["sync", "--json"]);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, examined: 0, copied: 0 });
    // The direct store's counts (card D2) are printed too, and the orphan sweep's (card D4).
    expect(r.stdout).toContain("direct: verified 0, awaiting addresses 0");
    expect(r.stdout).toContain("orphans: deleted 0, waiting 0, overdue 0, undecided 0");
    // And the deleted-dataset purge's (card D8).
    expect(r.stdout).toContain("purge: datasets owing 0, objects purged 0");
  });

  test("it prints how many deleted datasets owe a purge (card D8; MUTATION: drop the purge line)", async () => {
    // A deleted dataset (no dataset row) whose record waits for an address that is still live: owed, not purged yet.
    await fx
      .env()
      .DB.prepare(
        `INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
         VALUES (NULL, ?1, 'dataset', 'nm099995', json_object('signed_until', datetime('now', '+1 hour')))`,
      )
      .bind(PURGE_OWED_AUDIT_ACTION)
      .run();
    const r = await runCli("admin", ["sync"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("purge: datasets owing 1, objects purged 0");
    const json = await runCli("admin", ["sync", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ datasets_purging: 1, objects_purged: 0 });
  });

  test("a Worker from before the purge sends neither count, and no purge line is printed (MUTATION: print the line whatever the answer)", async () => {
    workerBeforePurge = true;
    const r = await runCli("admin", ["sync"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("examined 0: created 0");
    expect(r.stdout).not.toContain("purge:");
    const json = await runCli("admin", ["sync", "--json"]);
    const keys = Object.keys(JSON.parse(json.stdout));
    expect(keys.includes("datasets_purging") || keys.includes("objects_purged")).toBe(false);
  });

  test("it prints how many orphaned folders wait and how many products are undecided (card D4; MUTATION: drop the orphans line)", async () => {
    // Two direct jobs that ended 60 days ago, written with SQL the tables accept: one failed (its fate is decided,
    // and its folder waits for a sweep this Worker cannot reach: no public store is configured here), one finished
    // whose stamp succeeded and that no sync has examined (undecided, never deleted).
    const db = fx.env().DB;
    for (const [n, jobState, stampState, failure] of [
      [1, "failed", "failed", "container_failed"],
      [2, "finished", "succeeded", null],
    ] as const) {
      const jobId = `job_${String(n).padStart(24, "0")}`;
      await db
        .prepare(
          `INSERT INTO compute_jobs (id, account_id, source, kind, app_id, app_version, spec_digest, partition,
                                     pool, nodes, cores_per_node, minutes, state, failure_code, held_milli, ended_at)
           VALUES (?1, 1, 'pipeline', 'batch', 'nemar-launch', '1.0.0', ?2, 'shared', 'cpu', 1, 4, 60, ?3, ?4, 0,
                   datetime('now', '-60 days'))`,
        )
        .bind(jobId, "d".repeat(64), jobState, failure)
        .run();
      await db
        .prepare(
          `INSERT INTO compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, attempt, state,
                                                job_id, input, refusal_code, product_signed_until)
           VALUES ('nm000104', 'v1.0.0', 'nemar-floor', '1.0.0-b5', 'eegprep@0.5.0', ?1, ?2, ?3, 'zarr', ?4,
                   datetime('now', '-60 days'))`,
        )
        .bind(n, stampState, jobId, stampState === "failed" ? "job_failed" : null)
        .run();
    }
    const r = await runCli("admin", ["sync"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("orphans: deleted 0, waiting 1, overdue 1, undecided 1");
    const json = await runCli("admin", ["sync", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({
      orphans_deleted: 0,
      orphans_waiting: 1,
      orphans_overdue: 1,
      orphans_undecided: 1,
    });
    const help = await runCli("admin", ["sync", "--help-all"]);
    expect(help.stdout.replace(/\s+/g, " ")).toContain("the whole backlog of decided folders");
    expect(help.stdout.replace(/\s+/g, " ")).toContain(
      "Expiry, cleanup, the orphan sweep and the deleted-dataset purge stay global.",
    );
  });

  test("a Worker from before the orphan sweep sends no orphan count, and no orphans line is printed (MUTATION: print the line whatever the answer)", async () => {
    workerBeforeOrphans = true;
    const r = await runCli("admin", ["sync"]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("examined 0: created 0");
    expect(r.stdout).not.toContain("orphans:");
    const json = await runCli("admin", ["sync", "--json"]);
    expect(Object.keys(JSON.parse(json.stdout)).some((k) => k.startsWith("orphans_"))).toBe(false);
  });

  test("--dataset is repeatable and is sent as the body's datasets, each once (card D2 decision 12)", async () => {
    seen = [];
    const r = await runCli("admin", [
      "sync",
      "--dataset",
      "nm000104",
      "--dataset",
      "nm000105",
      "--dataset",
      "nm000104",
    ]);
    expect(r.exitCode).toBe(0);
    expect(seen).toEqual(["POST /admin/compute/derivatives/sync"]);
    expect(lastSyncBody).toEqual({ datasets: ["nm000104", "nm000105"] });
    const help = await runCli("admin", ["sync", "--help"]);
    expect(help.stdout).toContain("--dataset <id>");
  });
});

describe("takedown", () => {
  const row = () =>
    fx
      .env()
      .DB.prepare("SELECT state, retention, expires_at FROM compute_derivatives WHERE key = ?1")
      .bind(KEY)
      .first<{ state: string; retention: string; expires_at: string | null }>();

  test("the owner dates the row with a category and a reference, and an administrator is refused owner_only (MUTATION: send no category)", async () => {
    await seedStored();
    await fx
      .env()
      .DB.prepare("UPDATE compute_derivatives SET expires_at = NULL WHERE key = ?1")
      .bind(KEY)
      .run();
    const refused = await runCli("admin", ["takedown", KEY, "--category", "superseded", "--yes"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("owner_only");
    expect((await row())?.expires_at).toBeNull();
    const done = await runCli("owner", [
      "takedown",
      KEY,
      "--category",
      "license",
      "--reference",
      "nemar-cli#3046",
      "--yes",
      "--json",
    ]);
    expect(done.exitCode).toBe(0);
    const answered = JSON.parse(done.stdout) as {
      derivative: { taken_down_at: string | null; expires_at: string | null };
    };
    expect(answered).toMatchObject({
      ok: true,
      derivative: { key: KEY, state: "stored", location: `d/${KEY}/` },
    });
    expect(answered.derivative.taken_down_at).not.toBeNull();
    expect((await row())?.expires_at).not.toBeNull();
    const audit = await fx
      .env()
      .DB.prepare(
        "SELECT resource_id, details FROM audit_log WHERE action = 'compute.derivative.takedown'",
      )
      .first<{ resource_id: string; details: string }>();
    expect(audit?.resource_id).toBe(KEY);
    expect(JSON.parse(audit?.details ?? "{}")).toEqual({
      category: "license",
      reference: "nemar-cli#3046",
    });
    // Without --json it says what it did.
    const OTHER = "b7".repeat(32);
    await seedStored(OTHER, "nm000105");
    const said = await runCli("owner", ["takedown", OTHER, "--category", "superseded", "--yes"]);
    expect(said.exitCode).toBe(0);
    expect(said.stdout).toContain(`taken down: ${OTHER}`);
    expect(said.stdout).toContain("the next daily pass ends it");
    // Taken down already: a second takedown is refused.
    const again = await runCli("owner", ["takedown", KEY, "--category", "other", "--yes"]);
    expect(again.exitCode).toBe(1);
    expect(again.stdout + again.stderr).toContain("not_removable");
  });

  test("a published row is refused not_removable, and without a yes nothing is sent (MUTATION: skip the question)", async () => {
    await seedStored();
    seen = [];
    const asked = await runCli("owner", ["takedown", KEY, "--category", "defect"]);
    expect(asked.exitCode).toBe(1);
    expect(asked.stdout + asked.stderr).toContain("not answered yes");
    expect(seen).toEqual([]);
    await fx
      .env()
      .DB.prepare(
        "UPDATE compute_derivatives SET retention = 'published', expires_at = NULL WHERE key = ?1",
      )
      .bind(KEY)
      .run();
    const refused = await runCli("owner", ["takedown", KEY, "--category", "defect", "--yes"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("not_removable");
    expect(await row()).toMatchObject({
      state: "stored",
      retention: "published",
      expires_at: null,
    });
    const help = await runCli("owner", ["takedown", "--help-all"]);
    expect(help.stdout.replace(/\s+/g, " ")).toContain("the OWNER's alone");
  });
});

describe("relocate", () => {
  /** The Worker's view of the public bucket: configured through the stand-in's test endpoint. */
  const publicStore = (): Partial<Bindings> => ({
    S3_BUCKET: PUBLIC_BUCKET,
    AWS_REGION: "auto",
    AWS_ACCESS_KEY_ID: publicStandin.accessKeyId,
    AWS_SECRET_ACCESS_KEY: publicStandin.secretAccessKey,
    S3_ENDPOINT_URL: `${publicStandin.url}/${PUBLIC_BUCKET}`,
  });
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  /**
   * A stored nemar-floor `1.0.0-b5` derivative under `d/<key>/`, as the copy path leaves one: its row, its three
   * files and its description, its dataset of an open license.
   */
  async function seedLegacy(): Promise<string> {
    await seedStored();
    const db = fx.env().DB;
    await db
      .prepare(
        "UPDATE compute_derivatives SET recipe_version = '1.0.0-b5', object_count = 3, copied = 3 WHERE key = ?1",
      )
      .bind(KEY)
      .run();
    await db
      .prepare("UPDATE datasets SET license_tier = 'attribution' WHERE dataset_id = 'nm000104'")
      .run();
    const files: Array<[string, string]> = [
      [
        "desc-nemarfloor_recordings.tsv",
        "path\tdatatype\tstatus\nsub-01/eeg/sub-01_eeg.edf\teeg\tsucceeded\n",
      ],
      [
        "desc-nemarfloor_signalJourney.json",
        JSON.stringify({ extensions: { nemar: { recipe: { id: "nemar-floor" } } } }),
      ],
      ["sub-01/eeg/sub-01_desc-nemarfloor_qc.json", JSON.stringify({ threads: 4 })],
    ];
    const bucket = derivativesHost.current.bucket;
    for (const [path, text] of files) await bucket.put(`d/${KEY}/${path}`, text);
    await bucket.put(
      `d/${KEY}/derivative.json`,
      JSON.stringify({
        format: "nemar.derivative.v1",
        key: KEY,
        files: files.map(([path, text]) => ({
          path,
          size: new TextEncoder().encode(text).byteLength,
          sha256: sha(text),
        })),
      }),
    );
    return `nm000104/nemar-derivatives/nemar-floor_1.0.0-b5_v1.0.0_zarr_job_${KEY.slice(0, 24)}/`;
  }

  const location = () =>
    fx
      .env()
      .DB.prepare("SELECT location FROM compute_derivatives WHERE key = ?1")
      .bind(KEY)
      .first<{ location: string | null }>();

  test("--until-done calls until done: it copies and switches, then deletes, and the row is in its folder (MUTATION: stop after one call)", async () => {
    workerEnv = publicStore();
    const prefix = await seedLegacy();
    seen = [];
    const r = await runCli("admin", ["relocate", KEY, "--until-done"]);
    expect(r.exitCode).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(lines).toEqual([
      "switched: copied 3, skipped 0, at target 3/3, deleted 0",
      "done: copied 0, skipped 0, at target 3/3, deleted 4",
    ]);
    expect(seen).toEqual([
      `POST /admin/compute/derivatives/${KEY}/relocate`,
      `POST /admin/compute/derivatives/${KEY}/relocate`,
    ]);
    expect((await location())?.location).toBeNull();
    const listed = await derivativesHost.current.pub.list({ prefix });
    expect(listed.objects.map((o) => o.key).sort()).toEqual([
      `${prefix}derivative.json`,
      `${prefix}desc-nemarfloor_recordings.tsv`,
      `${prefix}desc-nemarfloor_signalJourney.json`,
      `${prefix}sub-01/eeg/sub-01_desc-nemarfloor_qc.json`,
    ]);
    expect((await derivativesHost.current.bucket.list({ prefix: `d/${KEY}/` })).objects).toEqual(
      [],
    );
    // Shown in its folder now, and promotable.
    const shown = await runCli("admin", ["show", KEY]);
    expect(shown.stdout).toContain("  layout folder\n");
    expect(shown.stdout).toContain(`  location ${prefix}\n`);
    expect((await runCli("admin", ["promote", KEY])).exitCode).toBe(0);
  });

  test("without --until-done one step is taken, and --json prints the Worker's answer; with it, every answer in order", async () => {
    workerEnv = publicStore();
    await seedLegacy();
    const one = await runCli("admin", ["relocate", KEY, "--json"]);
    expect(one.exitCode).toBe(0);
    expect(JSON.parse(one.stdout)).toMatchObject({
      ok: true,
      step: "switched",
      copied: 3,
      derivative: { key: KEY, layout: "folder" },
    });
    const rest = await runCli("admin", ["relocate", KEY, "--until-done", "--json"]);
    expect(rest.exitCode).toBe(0);
    expect((JSON.parse(rest.stdout) as Array<{ step: string }>).map((a) => a.step)).toEqual([
      "done",
    ]);
  });

  test("--until-done asks once more after a 503, and goes on (MUTATION: fail on the first 503)", async () => {
    workerEnv = publicStore();
    const prefix = await seedLegacy();
    // An unknown license needs the carve-out, so every call reads the bucket policy; the first read fails.
    await fx
      .env()
      .DB.prepare("UPDATE datasets SET license_tier = 'unknown' WHERE dataset_id = 'nm000104'")
      .run();
    publicStandin.setBucketPolicy(
      PUBLIC_BUCKET,
      withExactDerivativeCarveOuts(buildPublicAccessPolicy(PUBLIC_BUCKET, []), PUBLIC_BUCKET, [
        "nm000104",
      ]),
    );
    publicStandin.failWith({ op: "GetBucketPolicy", status: 500, code: "InternalError" });
    seen = [];
    const r = await runCli("admin", ["relocate", KEY, "--until-done"]);
    publicStandin.setBucketPolicy(PUBLIC_BUCKET, null);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual([
      "switched: copied 3, skipped 0, at target 3/3, deleted 0",
      "done: copied 0, skipped 0, at target 3/3, deleted 4",
    ]);
    expect(seen).toHaveLength(3);
    expect((await derivativesHost.current.pub.list({ prefix })).objects).toHaveLength(4);
  });

  test("a refusal exits 1 with its word and changes nothing", async () => {
    workerEnv = publicStore();
    // Its recipe version (1.0.0) is not listed for the public store.
    await seedStored();
    const unlisted = await runCli("admin", ["relocate", KEY, "--until-done"]);
    expect(unlisted.exitCode).toBe(1);
    expect(unlisted.stdout + unlisted.stderr).toContain("runner_facts_unseparated");
    expect((await location())?.location).toBe(`d/${KEY}/`);
    seen = [];
    const short = await runCli("admin", ["relocate", "short"]);
    expect(short.exitCode).toBe(1);
    expect(seen).toEqual([]);
    const unknown = await runCli("admin", ["relocate", "e5".repeat(32)]);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stdout + unknown.stderr).toContain("derivative_not_found");
    // Without the public store configured the Worker takes no step.
    workerEnv = {};
    const dark = await runCli("admin", ["relocate", KEY]);
    expect(dark.exitCode).toBe(1);
    expect(dark.stdout + dark.stderr).toContain("derivatives_unavailable");
    const help = await runCli("admin", ["relocate", "--help-all"]);
    expect(help.stdout).toContain("--until-done");
    expect(help.stdout).toContain("at most 200 calls");
  });
});

describe("arguments and keys", () => {
  test("wrong arguments are refused before anything is sent", async () => {
    for (const args of [
      ["list", "--dataset", "nope"],
      ["list", "--limit", "0"],
      ["list", "--limit", "201"],
      ["show", "short"],
      ["promote", "short"],
      ["promote", KEY, "--to", "forever"],
      ["promote", KEY, "--to", "canary"],
      ["sync", "--max-objects", "0"],
      ["sync", "--max-objects", "151"],
      ["sync", "--max-objects", "201"],
      ["sync", "--dataset", "nope"],
      [
        "sync",
        ...Array.from({ length: 51 }, (_, i) => [
          "--dataset",
          `nm0${String(i).padStart(5, "0")}`,
        ]).flat(),
      ],
      ["takedown", "short", "--category", "superseded", "--yes"],
      ["takedown", KEY, "--yes"],
      ["takedown", KEY, "--category", "spam", "--yes"],
      ["takedown", KEY, "--category", "gdpr", "--reference", "ticket 4711", "--yes"],
      ["takedown", KEY, "--category", "gdpr", "--reason", "free text", "--yes"],
    ]) {
      const r = await runCli("admin", args);
      expect(r.exitCode, args.join(" ")).toBe(1);
    }
    expect(seen).toEqual([]);
  });

  test("a member's key and no key exit 1", async () => {
    await seedStored();
    const member = await runCli("member", ["list"]);
    expect(member.exitCode).toBe(1);
    const none = await runCli(null, ["list"]);
    expect(none.exitCode).toBe(1);
    expect(seen.filter((s) => s.includes("derivatives")).length).toBeLessThanOrEqual(1);
  });
});
