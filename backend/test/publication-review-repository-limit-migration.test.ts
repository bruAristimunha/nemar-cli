/**
 * Migration 0170: `publication_reviews` is rebuilt so a review may be declined `repository_limit`
 * (#2574; ADR 0102, amendment of 2026-12-01).
 *
 * What it must not do is as important as what it does: every row is copied verbatim (a row
 * declined `depositor_limit` keeps its word, its state and its id, and nothing is started again),
 * the AUTOINCREMENT counter never goes backwards, and every column, index and CHECK the table had
 * survives. Run on bun:sqlite and again on Miniflare's D1, the implementation `wrangler --local`
 * runs, because a table rebuild is exactly where the two engines have disagreed before.
 */

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { REPOSITORY_REVIEW_CAP } from "../../shared/publication-review";
import { REPOSITORY_RANK_SQL } from "../src/services/publication-review";
import {
  MIGRATIONS_DIR,
  applyMigrations,
  migrationCall,
  migrationFiles,
} from "./helpers/miniflare-d1";

const MIGRATION = "0170_publication_review_repository_limit.sql";
const SQL = readFileSync(join(MIGRATIONS_DIR, MIGRATION), "utf8");
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

const before = () => migrationFiles().filter((f) => f < MIGRATION);

function dbBefore(): Database {
  const db = new Database(":memory:");
  for (const f of before()) db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  return db;
}

/**
 * Rows of every shape a production table holds that the rebuild must carry: a legacy
 * `depositor_limit` decline, a platform decline, a reported first run with its record, an
 * override, a superseded run and its successor, a confirming run, an automatic-denial word with
 * its codes, and a served row with its snapshot. Inserted with explicit ids, the newest then
 * deleted, so the counter is ahead of the highest surviving id.
 */
const SEED = [
  `INSERT INTO publication_reviews (id, request_id, dataset_id, head_sha, anonymous, requested_by,
     state, detail, decided_at, created_at)
   VALUES (1, 10, 'nm000500', '${HEAD}', 0, 7, 'declined', 'depositor_limit',
           '2026-11-30 10:00:00', '2026-11-30 10:00:00')`,
  `INSERT INTO publication_reviews (id, request_id, dataset_id, head_sha, anonymous, requested_by,
     state, detail, decided_at)
   VALUES (2, 11, 'nm000501', '${HEAD}', 1, 8, 'declined', 'platform_limit', datetime('now'))`,
  `INSERT INTO publication_reviews (id, request_id, dataset_id, head_sha, anonymous, requested_by,
     started_by, state, verdict, report, claimed_at, inputs_served_at, attempts, decided_at,
     scanner_id, models, prompt_version, input_digest, override_by, override_at, override_reasons,
     lineage_basis, superseded_at, superseded_by, license_matcher, served_metadata)
   VALUES (3, 12, 'nm000502', '${HEAD}', 0, 9, 2, 'reported', 'fail', '{"r":1}', datetime('now'),
           datetime('now'), 2, datetime('now'), 'scanner', 'claude-opus-5-5', 'p1',
           '${"c".repeat(64)}', 2, datetime('now'), '["x"]', '{"l":1}', datetime('now'), 4,
           'scancode-1+spdx-2', '{"m":1}')`,
  `INSERT INTO publication_reviews (id, request_id, dataset_id, head_sha, anonymous, requested_by,
     state, verdict, report, decided_at, auto_deny_state, auto_deny_at, auto_deny_codes,
     auto_deny_capped_mode, denial_mail_state, denial_mail_attempts)
   VALUES (4, 12, 'nm000502', '${HEAD}', 0, 9, 'reported', 'fail', '{"r":2}', datetime('now'),
           'capped', datetime('now'), 'name_differs_from_upstream', 'on', NULL, 0)`,
  `INSERT INTO publication_reviews (id, request_id, dataset_id, head_sha, anonymous, requested_by,
     state, verdict, report, decided_at, confirm_of)
   VALUES (5, 12, 'nm000502', '${HEAD}', 0, 9, 'reported', 'fail', '{"r":3}', datetime('now'), 4)`,
  `INSERT INTO publication_reviews (id, request_id, dataset_id, head_sha, anonymous, requested_by,
     state, nonce)
   VALUES (6, 13, 'nm000503', '${OTHER}', 0, 9, 'dispatched', 'nonce-6')`,
  `INSERT INTO publication_reviews (id, request_id, dataset_id, head_sha, anonymous, requested_by,
     state, detail, decided_at)
   VALUES (9, 14, 'nm000504', '${HEAD}', 0, 9, 'errored', 'stale_head', datetime('now'))`,
  "DELETE FROM publication_reviews WHERE id = 9",
];

const ALL = "SELECT * FROM publication_reviews ORDER BY id";
const SEQ = "SELECT seq FROM sqlite_sequence WHERE name = 'publication_reviews'";
const INDEXES =
  "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'publication_reviews' AND sql IS NOT NULL ORDER BY name";

describe("0170 on bun:sqlite", () => {
  const db = dbBefore();
  for (const s of SEED) db.run(s);
  const rows = db.query(ALL).all();
  const columns = db.query("PRAGMA table_xinfo(publication_reviews)").all();
  const indexes = db.query(INDEXES).all() as { name: string; sql: string }[];
  expect((db.query(SEQ).get() as { seq: number }).seq).toBe(9);
  db.exec(SQL);

  test("every row is copied verbatim, the legacy decline included", () => {
    expect(db.query(ALL).all()).toEqual(rows);
    expect(db.query("SELECT state, detail FROM publication_reviews WHERE id = 1").get()).toEqual({
      state: "declined",
      detail: "depositor_limit",
    });
  });

  test("the columns are the same, in the same order", () => {
    expect(db.query("PRAGMA table_xinfo(publication_reviews)").all()).toEqual(columns);
  });

  test("every index survives with its definition, and the dataset's is added", () => {
    const after = db.query(INDEXES).all() as { name: string; sql: string }[];
    const squash = (s: string) => s.replace(/\s+/g, " ");
    expect(
      after
        .filter((i) => i.name !== "idx_publication_reviews_dataset")
        .map((i) => [i.name, squash(i.sql)]),
    ).toEqual(indexes.map((i) => [i.name, squash(i.sql)]));
    expect(after.map((i) => i.name)).toContain("idx_publication_reviews_dataset");
    const cols = (
      db.query("PRAGMA index_info(idx_publication_reviews_dataset)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(cols).toEqual(["dataset_id", "created_at"]);
  });

  test("the repository's tally reads the dataset's index", () => {
    const plan = db
      .query(`EXPLAIN QUERY PLAN ${REPOSITORY_RANK_SQL}`)
      .all("nm000500", Number.MAX_SAFE_INTEGER) as { detail: string }[];
    expect(plan.map((p) => p.detail).join("\n")).toContain("idx_publication_reviews_dataset");
  });

  test("the counter never goes backwards: the next id follows the deleted newest one", () => {
    expect((db.query(SEQ).get() as { seq: number }).seq).toBe(9);
    db.run(
      `INSERT INTO publication_reviews (request_id, dataset_id, head_sha, anonymous, requested_by,
         state, detail, decided_at)
       VALUES (15, 'nm000505', '${HEAD}', 0, 9, 'declined', 'repository_limit', datetime('now'))`,
    );
    expect(db.query("SELECT MAX(id) AS id FROM publication_reviews").get()).toEqual({ id: 10 });
  });

  test("a declined row takes repository_limit; an errored one never does; an unknown word is refused", () => {
    expect(() =>
      db.run(
        `INSERT INTO publication_reviews (request_id, dataset_id, head_sha, anonymous, requested_by,
           state, detail, decided_at)
         VALUES (16, 'nm000506', '${HEAD}', 0, 9, 'errored', 'repository_limit', datetime('now'))`,
      ),
    ).toThrow(/CHECK/);
    expect(() =>
      db.run(
        `INSERT INTO publication_reviews (request_id, dataset_id, head_sha, anonymous, requested_by,
           state, detail, decided_at)
         VALUES (17, 'nm000507', '${HEAD}', 0, 9, 'declined', 'account_limit', datetime('now'))`,
      ),
    ).toThrow(/CHECK/);
    // The retired word is still a valid stored word, so the legacy rows above stay writable.
    db.run(
      `INSERT INTO publication_reviews (request_id, dataset_id, head_sha, anonymous, requested_by,
         state, detail, decided_at)
       VALUES (18, 'nm000508', '${HEAD}', 0, 9, 'declined', 'depositor_limit', datetime('now'))`,
    );
  });

  test("no helper table is left behind, and the full schema matches the migrated template", () => {
    const names = (d: Database) =>
      (
        d.query("SELECT type, name FROM sqlite_master ORDER BY type, name").all() as {
          name: string;
        }[]
      ).map((o) => o.name);
    expect(names(db).filter((n) => n.includes("bak") || n.endsWith("_new"))).toEqual([]);
    // Against a template migrated through 0170 only, as the other migration suites do: a later migration
    // (0171 adds an index) adds objects of its own, which are its own suite's to pin.
    const through = new Database(":memory:");
    for (const f of migrationFiles().filter((f) => f <= MIGRATION)) {
      through.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
    }
    expect(names(db)).toEqual(names(through));
  });
});

describe("0170 on Miniflare D1", () => {
  let mf: Miniflare;
  beforeAll(() => {
    mf = new Miniflare({
      modules: true,
      script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
      compatibilityDate: "2024-12-01",
      d1Databases: { DB: "DB" },
    });
  });
  afterAll(async () => {
    await mf?.dispose();
  });

  test("the rebuild applies, copies rows verbatim and keeps the counter", async () => {
    const d1 = await mf.getD1Database("DB");
    await applyMigrations(d1, before());
    for (const s of SEED) await d1.prepare(s).run();
    const rows = (await d1.prepare(ALL).all()).results;
    await d1.prepare(migrationCall(SQL)).run();
    expect((await d1.prepare(ALL).all()).results).toEqual(rows);
    expect(await d1.prepare(SEQ).first()).toEqual({ seq: 9 });
    await d1
      .prepare(
        `INSERT INTO publication_reviews (request_id, dataset_id, head_sha, anonymous, requested_by,
           state, detail, decided_at)
         VALUES (15, 'nm000500', '${HEAD}', 0, 9, 'declined', 'repository_limit', datetime('now'))`,
      )
      .run();
    expect(await d1.prepare("SELECT MAX(id) AS id FROM publication_reviews").first()).toEqual({
      id: 10,
    });
    // The tally runs on D1 against the rebuilt table: the legacy decline costs nothing.
    const tally = await d1
      .prepare(REPOSITORY_RANK_SQL)
      .bind("nm000500", Number.MAX_SAFE_INTEGER)
      .first<{ n: number }>();
    expect(tally?.n).toBe(0);
    expect(REPOSITORY_REVIEW_CAP).toBe(5);
  });
});
