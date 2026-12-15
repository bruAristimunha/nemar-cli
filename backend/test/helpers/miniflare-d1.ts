// Apply migration files to a Miniflare D1 database: the D1 implementation
// `wrangler dev` and `wrangler d1 ... --local` run, in real workerd, rather
// than bun:sqlite.
//
// Each file is sent in ONE call, the way a migration reaches D1, with two
// changes to its text, neither of which touches a statement:
//   * full-line `--` comments are dropped, exactly as
//     `scripts/d1-migration-check.ts` drops them;
//   * `SELECT 1;` is appended, because a trailing inline comment after a
//     file's last statement otherwise reads as an empty statement and the
//     local runtime refuses the whole call.
// Miniflare runs the call as one transaction, so a failing file leaves
// nothing behind.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { keepMiniflareForFile, selectOne, startMiniflare } from "./miniflare-lifecycle";

/**
 * The D1 binding Miniflare hands out. Named from Miniflare rather than the Workers global, so a
 * test is type-checked under the root configuration (Bun types) as well as the backend's.
 */
export type MiniflareD1 = Awaited<ReturnType<Miniflare["getD1Database"]>>;

export const MIGRATIONS_DIR = join(import.meta.dir, "../../src/db/migrations");

/** Every migration file name, in apply order. */
export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

/** One migration's text as a single call Miniflare's D1 will take. */
export function migrationCall(sql: string): string {
  const body = sql
    .split("\n")
    .filter((line) => !/^\s*--/.test(line))
    .join("\n");
  return `${body}\nSELECT 1;`;
}

/** Apply the named files, in order, failing loudly on the first that D1 refuses. */
export async function applyMigrations(d1: MiniflareD1, files: string[]): Promise<void> {
  for (const file of files) {
    try {
      await d1.prepare(migrationCall(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"))).run();
    } catch (err) {
      throw new Error(`migration ${file} failed on Miniflare D1: ${err}`);
    }
  }
}

/**
 * The file's Miniflare D1: one `DB` with the selected migrations applied and then `seed` run on it, kept by
 * `keepMiniflareForFile`, so a test abandoned at its timeout takes workerd with it and the next test
 * gets a new instance with the same database built again. Read `d1` in each test (or in a `beforeEach`
 * registered after this call), never once in `beforeAll`.
 */
export interface MiniflareD1Options {
  /** Migration files in apply order. Defaults to every migration. */
  files?: string[];
  /** Runs after the migrations on every start, so a replacement instance is seeded again. */
  seed?: (d1: MiniflareD1) => Promise<void>;
}

export function miniflareD1ForFile(options: MiniflareD1Options = {}): { readonly d1: MiniflareD1 } {
  const kept = keepMiniflareForFile({
    start: () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
            compatibilityDate: "2024-12-01",
            d1Databases: ["DB"],
          }),
        async (mf) => {
          const d1 = await mf.getD1Database("DB");
          await applyMigrations(d1, options.files ?? migrationFiles());
          await options.seed?.(d1);
          return { d1 };
        },
      ),
    probe: ({ d1 }) => selectOne(d1),
  });
  return {
    get d1() {
      return kept.current.d1;
    },
  };
}

/**
 * `count` databases on one kept instance, one per test: each `next()` takes the next name, so a test
 * never sees another test's rows. A replacement instance has every database untouched, so its start
 * resets the count with it. `count` may be a function, for a file that learns how many tests it has
 * only as they are declared.
 */
export function d1PoolForFile(count: number | (() => number)): { next(): Promise<MiniflareD1> } {
  const size = (): number => (typeof count === "number" ? count : count());
  let taken = 0;
  const kept = keepMiniflareForFile({
    start: () => {
      taken = 0;
      return startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
            compatibilityDate: "2024-12-01",
            d1Databases: Array.from({ length: size() }, (_, i) => `DB${i + 1}`),
          }),
      );
    },
    probe: async ({ mf }) => selectOne(await mf.getD1Database("DB1")),
  });
  return {
    async next() {
      taken += 1;
      if (taken > size())
        throw new Error(`raise the database count: test ${taken} has no database`);
      return kept.current.mf.getD1Database(`DB${taken}`);
    },
  };
}
