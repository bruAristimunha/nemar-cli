/**
 * Migration 0171_compute_parent_key.sql (ADR 0148 decision 5; nemar-cli #2584, card C2), on two engines: bun:sqlite
 * and Miniflare's D1, the implementation `wrangler --local` runs. bun:sqlite is more permissive than the SQLite D1
 * ships, so a CHECK or an index proven only on the first is not proven.
 *
 * What is pinned: `parent_key` on the pipeline stamps and on the derivatives takes NULL or exactly 64 lowercase
 * hexadecimal digits, and each named CHECK refuses everything else by name; the parent lookup's index has the
 * columns the dispatcher reads, in order; the file's GLOB patterns are within D1's 50 characters and it declares no
 * foreign key; and a database that holds stamps and derivatives when the migration lands ends with every row
 * unchanged and `parent_key` NULL.
 */

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import {
  MIGRATIONS_DIR,
  applyMigrations,
  migrationCall,
  migrationFiles,
} from "./helpers/miniflare-d1";

const FILE = "0171_compute_parent_key.sql";
const SQL = readFileSync(join(MIGRATIONS_DIR, FILE), "utf-8");

type Row = Record<string, unknown>;

interface Engine {
  name: string;
  /** Run a statement; the error text when the engine refused it, else null. */
  run(sql: string, ...binds: unknown[]): Promise<string | null>;
  all<T>(sql: string, ...binds: unknown[]): Promise<T[]>;
  /** Apply 0171; the error text when the engine refused it, else null. */
  migrate(): Promise<string | null>;
}

/** Both engines, migrated up to (not including) 0171. */
async function engines(): Promise<{ engines: Engine[]; dispose(): Promise<void> }> {
  const before = migrationFiles().filter((f) => f < FILE);
  const db = new Database(":memory:");
  for (const f of before) db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf-8"));
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
    compatibilityDate: "2024-12-01",
    d1Databases: ["DB"],
  });
  const d1 = await mf.getD1Database("DB");
  await applyMigrations(d1, before);
  const guarded = async (body: () => unknown): Promise<string | null> => {
    try {
      await body();
      return null;
    } catch (err) {
      return String(err);
    }
  };
  return {
    engines: [
      {
        name: "bun:sqlite",
        run: (sql, ...binds) => guarded(() => db.prepare(sql).run(...(binds as never[]))),
        all: async <T>(sql: string, ...binds: unknown[]) =>
          db.prepare(sql).all(...(binds as never[])) as T[],
        migrate: () => guarded(() => db.exec(SQL)),
      },
      {
        name: "Miniflare D1",
        run: (sql, ...binds) =>
          guarded(() =>
            d1
              .prepare(sql)
              .bind(...binds)
              .run(),
          ),
        all: async <T>(sql: string, ...binds: unknown[]) =>
          (
            await d1
              .prepare(sql)
              .bind(...binds)
              .all<T>()
          ).results,
        migrate: () => guarded(() => d1.prepare(migrationCall(SQL)).run()),
      },
    ],
    dispose: () => mf.dispose(),
  };
}

const NAMED = (name: string) => new RegExp(`CHECK constraint failed: ${name}\\b`);
const HEX = "0123456789abcdef".repeat(4);

const insert = (e: Engine, table: string, row: Row) => {
  const cols = Object.keys(row);
  return e.run(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    ...cols.map((c) => row[c]),
  );
};

const stamp = (n: number, over: Row = {}): Row => ({
  dataset_id: `nm${String(400 + n).padStart(6, "0")}`,
  version: "v1.0.0",
  recipe: "nemar-floor",
  recipe_version: "1.0.0-b2",
  engine: "eegprep@0.5.0",
  attempt: 1,
  state: "succeeded",
  job_id: `job_${(0xa00 + n).toString(16).padStart(24, "0")}`,
  ...over,
});

const derivative = (n: number, over: Row = {}): Row => ({
  key: n.toString(16).padStart(64, "0"),
  dataset_id: `nm${String(400 + n).padStart(6, "0")}`,
  version: "v1.0.0",
  recipe: "nemar-floor",
  recipe_version: "1.0.0-b2",
  engine: "eegprep@0.5.0",
  input: "zarr",
  profile: "serving",
  input_digest: `sha256:${HEX}`,
  image_digest: `sha256:${HEX}`,
  job_id: `job_${(0xa00 + n).toString(16).padStart(24, "0")}`,
  stamp_id: n,
  object_count: 5,
  bytes: 100,
  ...over,
});

let started: Awaited<ReturnType<typeof engines>>;
beforeAll(async () => {
  started = await engines();
}, 60_000);
afterAll(async () => {
  await started?.dispose();
}, 30_000);

describe("the file", () => {
  test("no GLOB pattern is longer than D1 takes (50 characters), and nothing is a foreign key", () => {
    const patterns = [...SQL.matchAll(/GLOB\s+'([^']*)'/g)].map((m) => m[1] as string);
    expect(patterns).toHaveLength(2);
    for (const p of patterns) expect(p.length).toBeLessThanOrEqual(50);
    expect(SQL).not.toMatch(/REFERENCES|ON DELETE/i);
  });

  test("it only adds: no table is dropped or rebuilt, no index replaced, no row rewritten", () => {
    const code = SQL.split("\n")
      .filter((l) => !/^\s*--/.test(l))
      .join("\n");
    expect(code).not.toMatch(/\b(DROP|UPDATE|DELETE|RENAME|INSERT)\b/i);
  });
});

describe("migration 0171 over rows that exist, then its rules", () => {
  test("every stamp and derivative keeps its columns and gets parent_key NULL; each CHECK refuses by name what is not 64 lowercase hexadecimal digits; the parent lookup has its index (MUTATION: drop a CHECK, or the index)", async () => {
    expect(started.engines).toHaveLength(2);
    for (const e of started.engines) {
      try {
        // What the Worker wrote under 0170.
        expect(await insert(e, "compute_pipeline_stamps", stamp(1))).toBeNull();
        expect(await insert(e, "compute_derivatives", derivative(1))).toBeNull();
        expect(
          await insert(
            e,
            "compute_derivatives",
            derivative(2, { state: "failed", failure: "copy_mismatch" }),
          ),
        ).toBeNull();
        const stampsWere = await e.all<Row>("SELECT * FROM compute_pipeline_stamps ORDER BY id");
        const rowsWere = await e.all<Row>("SELECT * FROM compute_derivatives ORDER BY key");
        expect(stampsWere.every((r) => !("parent_key" in r))).toBe(true);

        expect(await e.migrate()).toBeNull();

        const stampsNow = await e.all<Row>("SELECT * FROM compute_pipeline_stamps ORDER BY id");
        const rowsNow = await e.all<Row>("SELECT * FROM compute_derivatives ORDER BY key");
        expect(stampsNow.map((r) => r.parent_key)).toEqual([null]);
        expect(rowsNow.map((r) => r.parent_key)).toEqual([null, null]);
        expect(stampsNow.map(({ parent_key: _, ...rest }) => rest)).toEqual(stampsWere);
        expect(rowsNow.map(({ parent_key: _, ...rest }) => rest)).toEqual(rowsWere);

        // Accepted: NULL and 64 lowercase hexadecimal digits.
        expect(
          await insert(e, "compute_pipeline_stamps", stamp(3, { parent_key: HEX })),
        ).toBeNull();
        expect(
          await insert(e, "compute_pipeline_stamps", stamp(4, { parent_key: null })),
        ).toBeNull();
        expect(
          await insert(e, "compute_derivatives", derivative(3, { parent_key: HEX })),
        ).toBeNull();

        // Refused by name: a digit short or over, an uppercase digit, a letter past f, a prefix, empty.
        const bad = [
          HEX.slice(1),
          `${HEX}0`,
          `${HEX.slice(1)}A`,
          `${HEX.slice(1)}g`,
          `sha256:${HEX.slice(7)}`,
          "",
        ];
        let n = 10;
        for (const value of bad) {
          n++;
          expect([
            value,
            await insert(e, "compute_pipeline_stamps", stamp(n, { parent_key: value })),
          ]).toEqual([value, expect.stringMatching(NAMED("compute_pipeline_stamps_parent_key"))]);
          expect([
            value,
            await insert(e, "compute_derivatives", derivative(n, { parent_key: value })),
          ]).toEqual([value, expect.stringMatching(NAMED("compute_derivatives_parent_key"))]);
        }
        // An update is held to the same rule.
        expect(
          await e.run(
            "UPDATE compute_derivatives SET parent_key = ?1 WHERE stamp_id = 1",
            HEX.toUpperCase(),
          ),
        ).toMatch(NAMED("compute_derivatives_parent_key"));

        const cols = await e.all<{ name: string }>(
          "SELECT name FROM pragma_index_info('compute_derivatives_parent') ORDER BY seqno",
        );
        expect(cols.map((c) => c.name)).toEqual([
          "dataset_id",
          "version",
          "recipe",
          "input",
          "state",
        ]);
        // The dispatcher's read uses it.
        const plan = await e.all<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT key FROM compute_derivatives
            WHERE dataset_id = ?1 AND version = ?2 AND recipe = ?3 AND input = ?4 AND state = 'stored'`,
          "nm000401",
          "v1.0.0",
          "nemar-floor",
          "zarr",
        );
        expect(plan.map((p) => p.detail).join(" ")).toContain("compute_derivatives_parent");
      } catch (err) {
        throw new Error(`${e.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
});
