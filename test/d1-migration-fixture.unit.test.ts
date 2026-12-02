/**
 * The seeded dirty-data fixture behind `bun run migrations:d1-check` (#1275).
 *
 * The check itself runs through real D1 and takes about a minute, so it is a
 * hand-run gate (about 104 s measured). This file drives the SAME fixture (`scripts/d1-migration-fixture.ts`)
 * through bun:sqlite, which is fast, and proves the two properties that matter:
 * the assertions hold on the real migrations, and each one FAILS when the
 * repair it guards is broken. Every broken copy is built in a temporary
 * directory by editing the real migration text, and the edit is asserted to
 * have applied (a no-op mutation would make a failing-assertion test pass for
 * the wrong reason).
 *
 * Real engine, real migration files, no mocks.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Engine,
  type Row,
  SEED_BEFORE,
  replayWithFixture,
} from "../scripts/d1-migration-fixture";

const MIGRATIONS_DIR = join(import.meta.dir, "../backend/src/db/migrations");
const M0075 = "0075_approval_grants_upload_access.sql";
const M0077 = "0077_identity_uniqueness.sql";

function bunEngine(db: Database): Engine {
  return {
    async exec(sql) {
      db.exec(sql);
    },
    async query(sqls) {
      return sqls.map((sql) => db.query(sql).all() as Row[]);
    },
  };
}

/** Replay `dir` through the fixture on bun:sqlite; a throw is returned as a failure. */
async function replay(dir: string): Promise<string> {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const db = new Database(":memory:");
  try {
    const failures = await replayWithFixture(
      files,
      async (file) => {
        db.exec(readFileSync(join(dir, file), "utf-8"));
      },
      bunEngine(db),
    );
    return failures.join("\n");
  } catch (error) {
    return `threw: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    db.close();
  }
}

/**
 * A unique index that cannot be built over the seeded duplicates shows up two
 * ways, depending on the SQLite build behind bun:sqlite: macOS throws
 * "UNIQUE constraint failed" out of the migration, while the Linux CI runner's
 * `exec` carries on past the failed CREATE INDEX, so the fixture's own
 * "created both partial unique indexes" check reports the missing index
 * instead. Either one is the replay failing; an empty result is the only wrong one.
 */
const INDEX_BUILD_BROKEN = /UNIQUE constraint failed|0077 created both partial unique indexes/;

describe("d1-migration-fixture on the real migrations", () => {
  test("seeds the dirty rows, and every repair assertion holds", async () => {
    expect(await replay(MIGRATIONS_DIR)).toBe("");
  });
});

describe("d1-migration-fixture on broken copies of the migrations", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nemar-d1-fixture-"));
    for (const f of readdirSync(MIGRATIONS_DIR)) {
      if (f.endsWith(".sql")) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Replace `from` with `to` in one copied migration; fails the test if `from` is absent. */
  function mutate(file: string, from: string, to: string): void {
    const path = join(dir, file);
    const text = readFileSync(path, "utf-8");
    expect(text.includes(from), `${file} no longer contains the text this test mutates`).toBe(true);
    writeFileSync(path, text.replace(from, to));
  }

  test("0075 (a): a grant that does not set service_access is caught", async () => {
    mutate(M0075, "SET service_access = 1,", "SET service_access = 0,");
    expect(await replay(dir)).toContain("0075: 0075 repair of the seeded rows");
  });

  test("0075 (b): a demotion that keeps approved_at is caught", async () => {
    mutate(M0075, "       approved_at = NULL,\n", "");
    expect(await replay(dir)).toContain("0075: 0075 repair of the seeded rows");
  });

  test("0075 (a): a grant that ignores status reaches a CLI row below approved", async () => {
    mutate(
      M0075,
      "WHERE status = 'approved'\n   AND service_access = 0\n   AND signup_source = 'cli'",
      "WHERE 1\n   AND service_access = 0\n   AND signup_source = 'cli'",
    );
    expect(await replay(dir)).toContain("0075: 0075 repair of the seeded rows");
  });

  test("0075 (a): a grant that ignores deleted_at reaches a CLI tombstone", async () => {
    mutate(
      M0075,
      "AND signup_source = 'cli'\n   AND deleted_at IS NULL;",
      "AND signup_source = 'cli';",
    );
    expect(await replay(dir)).toContain("0075: 0075 repair of the seeded rows");
  });

  test("0075 (b): a demotion that ignores service_access hits a granted web row", async () => {
    mutate(
      M0075,
      "AND service_access = 0\n   AND signup_source = 'web'",
      "AND signup_source = 'web'",
    );
    expect(await replay(dir)).toContain("0075: 0075 repair of the seeded rows");
  });

  test("0075 (b): a demotion that ignores deleted_at resurrects a web tombstone", async () => {
    mutate(
      M0075,
      "AND signup_source = 'web'\n   AND deleted_at IS NULL;",
      "AND signup_source = 'web';",
    );
    expect(await replay(dir)).toContain("0075: 0075 repair of the seeded rows");
  });

  test("0075: a grant that re-stamps rows already granted is caught", async () => {
    // Dropping the `service_access = 0` guard from (a) makes the statement
    // re-stamp every approved CLI row each time the file runs.
    mutate(
      M0075,
      "WHERE status = 'approved'\n   AND service_access = 0\n   AND signup_source = 'cli'",
      "WHERE status = 'approved'\n   AND signup_source = 'cli'",
    );
    const failures = await replay(dir);
    expect(failures).toContain("0075 leaves an earlier grant stamp alone");
    expect(failures).toContain("0075 applied twice grants exactly once");
  });

  test("0077 (3a): flagging the lowest id instead of the orphan is caught", async () => {
    // Ignore the identity-backed row: the 42/43 shape then flags the wrong row.
    mutate(
      M0077,
      "         (SELECT c.id\n            FROM users c\n            JOIN oauth_identities oi",
      "         (SELECT NULL\n            FROM users c\n            JOIN oauth_identities oi",
    );
    expect(await replay(dir)).toContain("0077 flags the non-canonical holder of each identifier");
  });

  test("0077 (3b): keeping the highest id of an email group is caught", async () => {
    mutate(M0077, "AND id <> (SELECT MIN(m.id)", "AND id <> (SELECT MAX(m.id)");
    expect(await replay(dir)).toContain("0077 flags the non-canonical holder of each identifier");
  });

  test("0077 (2): dropping the check-digit canonicalization is caught", async () => {
    mutate(M0077, "SET orcid = UPPER(orcid)", "SET orcid = orcid");
    expect(await replay(dir)).toContain("0077 canonicalizes a lowercase check digit");
  });

  test("0077 (2): widening the check-digit rewrite to a full URI is caught", async () => {
    mutate(
      M0077,
      " WHERE LENGTH(orcid) = 19\n   AND SUBSTR(orcid, 19, 1) = 'x'\n   AND SUBSTR(orcid, 5, 1) = '-'\n   AND SUBSTR(orcid, 10, 1) = '-'\n   AND SUBSTR(orcid, 15, 1) = '-'\n   AND REPLACE(SUBSTR(orcid, 1, 18), '-', '') NOT GLOB '*[^0-9]*';",
      " WHERE SUBSTR(orcid, -1, 1) = 'x';",
    );
    expect(await replay(dir)).toContain("0077 leaves a full ORCID URI alone");
  });

  test("0077 (3a): dropping the blank-iD guard flags a blank pair", async () => {
    mutate(M0077, "   AND TRIM(orcid) <> ''\n   AND id <> COALESCE(", "   AND id <> COALESCE(");
    expect(await replay(dir)).toContain("0077 flags the non-canonical holder of each identifier");
  });

  test("0077 (3b): counting a tombstone as the canonical holder is caught", async () => {
    mutate(
      M0077,
      "WHERE m.deleted_at IS NULL\n                 AND m.identity_conflict = 0",
      "WHERE m.identity_conflict = 0",
    );
    expect(await replay(dir)).toContain("0077 flags the non-canonical holder of each identifier");
  });

  test("0077 (3b): flagging a tombstone that shares a live row's email is caught", async () => {
    mutate(
      M0077,
      "WHERE deleted_at IS NULL\n   AND identity_conflict = 0\n   AND id <> (SELECT MIN(m.id)",
      "WHERE identity_conflict = 0\n   AND id <> (SELECT MIN(m.id)",
    );
    expect(await replay(dir)).toContain("0077 flags the non-canonical holder of each identifier");
  });

  test("0077 (3a): disabling the ORCID flagging statement fails the replay", async () => {
    // With no flagging, the unique index cannot be built over the seeded
    // duplicates, so the migration itself throws: the deploy-aborting shape.
    mutate(
      M0077,
      "   AND orcid IS NOT NULL\n   AND TRIM(orcid) <> ''\n   AND id <> COALESCE(",
      "   AND 0\n   AND id <> COALESCE(",
    );
    expect(await replay(dir)).toMatch(INDEX_BUILD_BROKEN);
  });

  test("0077 (4): an ORCID index that loses its flag predicate cannot be built", async () => {
    mutate(
      M0077,
      "    AND deleted_at IS NULL\n    AND identity_conflict = 0;\n\n-- (5)",
      "    AND deleted_at IS NULL;\n\n-- (5)",
    );
    expect(await replay(dir)).toMatch(INDEX_BUILD_BROKEN);
  });

  test("0077 (5): a non-unique email index lets a case-variant duplicate in", async () => {
    mutate(
      M0077,
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_live_unique\n  ON users(email COLLATE NOCASE)",
      "CREATE INDEX IF NOT EXISTS idx_users_email_live_unique\n  ON users(email COLLATE NOCASE)",
    );
    expect(await replay(dir)).toContain("0077 refuses a later case-variant email");
  });

  test("a renamed migration is a failure, not a silent skip", async () => {
    rmSync(join(dir, M0075));
    expect(await replay(dir)).toContain(`fixture names ${SEED_BEFORE}, which is not a migration`);
  });
});
