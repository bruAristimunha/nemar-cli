/**
 * Migration 0173 moves the exemplar rows' source into the declared enum (#1441).
 *
 * The exemplar route wrote `source = 'nemar-exemplar'`, outside `datasetSourceSchema`, so the `source`
 * facet matched no exemplar row and, on staging, nothing at all. The route now writes `nemar`; this
 * migration rewrites the rows written before that. Real engine: bun:sqlite with every production
 * migration before the target applied, then the target file itself.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { datasetSourceSchema } from "../../shared/contract/dataset.js";

const MIGRATIONS_DIR = join(import.meta.dir, "../src/db/migrations");
const TARGET = "0173_exemplar_source_nemar.sql";

function dbBeforeTarget(): Database {
  const d = new Database(":memory:");
  for (const file of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql") && f < TARGET)
    .sort()) {
    d.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
  }
  return d;
}

const applyTarget = (d: Database) => d.exec(readFileSync(join(MIGRATIONS_DIR, TARGET), "utf-8"));

type Row = {
  dataset_id: string;
  source: string | null;
  source_id: string | null;
  visibility: string;
  is_exemplar: number;
  first_published_at: string | null;
  updated_at: string;
};

const rows = (d: Database) =>
  d
    .query<Row, []>(
      `SELECT dataset_id, source, source_id, visibility, is_exemplar, first_published_at, updated_at
       FROM datasets ORDER BY dataset_id`,
    )
    .all();

/** One row as the exemplar route and the other writers leave it. */
function seed(
  d: Database,
  id: string,
  source: string | null,
  sourceId: string | null,
  exemplar: 0 | 1,
  published: boolean,
): void {
  d.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, source, source_id, is_exemplar, visibility,
                           first_published_at, updated_at)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, '2020-01-01 00:00:00')`,
  ).run(
    id,
    `name ${id}`,
    source,
    sourceId,
    exemplar,
    published ? "public" : "private",
    published ? "2020-01-01 00:00:00" : null,
  );
}

describe("migration 0173 rewrites nemar-exemplar to nemar", () => {
  test("only the nemar-exemplar rows change, and only their source", () => {
    const d = dbBeforeTarget();
    seed(d, "xx099900", "nemar-exemplar", "on003805", 1, true);
    seed(d, "xx099901", "nemar-exemplar", "nm000132", 1, false);
    seed(d, "xx099909", "openneuro", "ds004362", 1, true); // a mirror rehearsal fixture
    seed(d, "on004362", "openneuro", "ds004362", 0, true);
    seed(d, "nm000200", null, null, 0, true);
    seed(d, "nm000201", "gin", null, 0, false);
    const before = rows(d);
    applyTarget(d);
    const after = rows(d);

    const changed = (id: string) => ({
      ...before.find((r) => r.dataset_id === id),
      source: "nemar",
    });
    const unchanged = (id: string) => before.find((r) => r.dataset_id === id);
    expect(after).toEqual([
      unchanged("nm000200"),
      unchanged("nm000201"),
      unchanged("on004362"),
      changed("xx099900"),
      changed("xx099901"),
      unchanged("xx099909"),
    ] as Row[]);
    d.close();
  });

  test("afterwards every non-NULL stored source is a declared one, so the facet can match it", () => {
    const d = dbBeforeTarget();
    seed(d, "xx099900", "nemar-exemplar", "on003805", 1, true);
    seed(d, "xx099909", "openneuro", "ds004362", 1, true);
    seed(d, "nm000200", null, null, 0, true);
    applyTarget(d);
    const stored = d
      .query<{ source: string }, []>(
        "SELECT DISTINCT source FROM datasets WHERE source IS NOT NULL ORDER BY source",
      )
      .all()
      .map((r) => r.source);
    expect(stored).toEqual(["nemar", "openneuro"]);
    for (const source of stored) expect(datasetSourceSchema.safeParse(source).success).toBe(true);
    d.close();
  });

  test("is idempotent", () => {
    const d = dbBeforeTarget();
    seed(d, "xx099900", "nemar-exemplar", "on003805", 1, true);
    applyTarget(d);
    const once = rows(d);
    expect(once.map((r) => r.source)).toEqual(["nemar"]);
    applyTarget(d);
    expect(rows(d)).toEqual(once);
    d.close();
  });
});
