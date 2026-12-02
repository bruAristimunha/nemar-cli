/**
 * The dirty-data fixture for `scripts/d1-migration-check.ts` (#1275).
 *
 * WHY. Replaying every migration on an EMPTY database proves ordering and D1's
 * syntax limits, but not the data-repair steps: migration 0075's grant and
 * demotion predicates and migration 0077's duplicate flagging were verified by
 * hand against production rows during epic #1250, so a later edit to those
 * predicates would regress silently. This module seeds a small dirty catalog
 * at the pre-repair schema, lets the repair migrations run over it, and
 * asserts the repaired state.
 *
 * The runner is engine-agnostic (`Engine`): the check script drives it through
 * real D1 (`wrangler d1 execute --local`), and `test/d1-migration-fixture.unit.test.ts`
 * drives it through bun:sqlite, including on deliberately broken copies of the
 * migrations, which is what proves the assertions can fail.
 *
 * Row ids start at 9001 so they cannot collide with rows a migration seeds
 * itself (0026 and 0029 insert users).
 */

export type Row = Record<string, unknown>;

/** The two operations the fixture needs from a SQLite engine. */
export interface Engine {
  /** Run statements; throws (with the engine's message) when one fails. */
  exec(sql: string): Promise<void>;
  /** Run SELECTs and return one row array per statement, in order. */
  query(sqls: string[]): Promise<Row[][]>;
}

interface Check {
  name: string;
  sql: string;
  expected: Row[];
}

interface Refusal {
  name: string;
  sql: string;
  /** Substring the engine's error must contain. */
  message: string;
}

interface Stage {
  /** Migration file after which this stage runs. */
  after: string;
  checks: Check[];
  refusals?: Refusal[];
  /**
   * Run `setup`, apply the same migration file a SECOND time, then assert
   * `checks`. Proves the file is idempotent over data it has already repaired.
   */
  reapply?: { setup: string; checks: Check[] };
}

/** The seed lands just before the first repair migration. */
export const SEED_BEFORE = "0075_approval_grants_upload_access.sql";

/**
 * ORCID iD with its ISO 7064 mod 11-2 check digit, computed here so every iD in
 * the fixture is well formed. `base` is the first 15 digits. For each digit,
 * total = (total + digit) * 2; the check is (12 - total mod 11) mod 11, written
 * `X` for 10. Every iD below is synthetic with a valid check digit; SHARED_ORCID
 * is ORCID's own documentation sample, 0000-0002-1825-0097.
 */
function orcidId(base: string): string {
  let total = 0;
  for (const digit of base) total = (total + Number(digit)) * 2;
  const remainder = (12 - (total % 11)) % 11;
  const id = `${base}${remainder === 10 ? "X" : remainder}`;
  return `${id.slice(0, 4)}-${id.slice(4, 8)}-${id.slice(8, 12)}-${id.slice(12)}`;
}

const SHARED_ORCID = orcidId("000000021825009");
// A base whose check digit is `X`; asserted so a typo cannot silently drop the X.
const UPPERCASE_X_ORCID = orcidId("000000029900900");
if (!UPPERCASE_X_ORCID.endsWith("X")) throw new Error("fixture base no longer yields an X check");
const LOWERCASE_X_ORCID = UPPERCASE_X_ORCID.toLowerCase();
const CLEAN_ORCID = orcidId("000000020000001");
const BOTH_ORCID = orcidId("000000020000002");
/** A full URI ending in a lowercase `x`: 0077 (2) matches only a bare iD and must skip it. */
const URI_ORCID = `https://orcid.org/${LOWERCASE_X_ORCID}`;
const SENTINEL_GRANT = "2001-02-03 04:05:06";
const EARLIER_GRANT = "2026-01-02 03:04:05";

/**
 * Dirty rows, seeded at the 0074 schema. Every address is on example.org (or the
 * reserved .invalid tombstone domain) and every iD is synthetic.
 *
 * 0075 population (ids 9001-9008): an approved CLI row with no upload access,
 * one already granted, two auto-approved web rows (email unverified and
 * verified), a CLI tombstone, and three rows the repair must NOT touch: a CLI
 * row below `approved`, a web row that already holds upload access, and a web
 * tombstone.
 *
 * 0077 population (ids 9010-9031): an ORCID pair with the identity-backed row on
 * the HIGHER id (the shape of production rows 42/43), a three-row case-variant
 * email group, a lowercase-`x` check digit next to its canonical spelling, a
 * clean row with a tombstone sharing its iD, a pair colliding on both
 * identifiers at once, two blank-iD rows, a full-URI iD, and a tombstone that
 * shares an email with a live row and has the LOWER id.
 */
const SEED_SQL = `
INSERT INTO users (id, email, status, signup_source, service_access, service_access_granted_at, email_verified, approved_at, deleted_at)
VALUES
  (9001, 'cli-approved@example.org', 'approved', 'cli', 0, NULL, 1, '2026-01-01 00:00:00', NULL),
  (9002, 'cli-granted@example.org', 'approved', 'cli', 1, '${EARLIER_GRANT}', 1, '2026-01-01 00:00:00', NULL),
  (9003, 'web-unverified@example.org', 'approved', 'web', 0, NULL, 0, '2026-01-01 00:00:00', NULL),
  (9004, 'web-verified@example.org', 'approved', 'web', 0, NULL, 1, '2026-01-01 00:00:00', NULL),
  (9005, 'deleted-cli@example.org', 'approved', 'cli', 0, NULL, 1, '2026-01-01 00:00:00', '2026-01-02 00:00:00'),
  (9006, 'cli-verified@example.org', 'verified', 'cli', 0, NULL, 1, NULL, NULL),
  (9007, 'web-granted@example.org', 'approved', 'web', 1, '${EARLIER_GRANT}', 1, '2026-01-01 00:00:00', NULL),
  (9008, 'deleted-web@example.org', 'approved', 'web', 0, NULL, 1, '2026-01-01 00:00:00', '2026-01-02 00:00:00');

INSERT INTO users (id, email, status, signup_source, orcid, orcid_verified, deleted_at)
VALUES
  (9010, 'orphan@example.org', 'verified', 'web', '${SHARED_ORCID}', 1, NULL),
  (9011, 'backed@example.org', 'verified', 'web', '${SHARED_ORCID}', 1, NULL),
  (9012, 'Ada@Lab.example.org', 'verified', 'web', NULL, 0, NULL),
  (9013, 'ada@lab.example.org', 'verified', 'web', NULL, 0, NULL),
  (9014, 'ADA@LAB.EXAMPLE.ORG', 'verified', 'web', NULL, 0, NULL),
  (9015, 'x-lower@example.org', 'verified', 'web', '${LOWERCASE_X_ORCID}', 1, NULL),
  (9016, 'x-upper@example.org', 'verified', 'web', '${UPPERCASE_X_ORCID}', 1, NULL),
  (9017, 'clean@example.org', 'verified', 'web', '${CLEAN_ORCID}', 1, NULL),
  (9018, 'deleted+99@deleted.invalid', 'verified', 'web', '${CLEAN_ORCID}', 1, '2026-01-01 00:00:00'),
  (9019, 'Both@Example.org', 'verified', 'web', '${BOTH_ORCID}', 1, NULL),
  (9020, 'both@example.org', 'verified', 'web', '${BOTH_ORCID}', 1, NULL),
  (9021, 'blank-one@example.org', 'verified', 'web', '', 0, NULL),
  (9022, 'blank-two@example.org', 'verified', 'web', '', 0, NULL),
  (9023, 'uri@example.org', 'verified', 'web', '${URI_ORCID}', 1, NULL),
  (9030, 'shared@example.org', 'verified', 'web', NULL, 0, '2026-01-01 00:00:00'),
  (9031, 'Shared@Example.org', 'verified', 'web', NULL, 0, NULL);

INSERT INTO oauth_identities (user_id, provider, provider_subject)
VALUES
  (9011, 'orcid', '${SHARED_ORCID}'),
  (9020, 'orcid', '${BOTH_ORCID}');
`;

const GRANT_COLUMNS =
  "id, status, service_access, service_access_granted_at IS NOT NULL AS has_grant_stamp, service_access_granted_by IS NULL AS granted_by_null, approved_at IS NOT NULL AS has_approved_at";

const AFTER_0075_SQL = `SELECT ${GRANT_COLUMNS} FROM users WHERE id BETWEEN 9001 AND 9008 ORDER BY id`;
const AFTER_0075_EXPECTED: Row[] = [
  // (a) the approved CLI row is granted upload access by the system, once.
  {
    id: 9001,
    status: "approved",
    service_access: 1,
    has_grant_stamp: 1,
    granted_by_null: 1,
    has_approved_at: 1,
  },
  // Already granted: left exactly as it was (the stamp itself is asserted below).
  {
    id: 9002,
    status: "approved",
    service_access: 1,
    has_grant_stamp: 1,
    granted_by_null: 1,
    has_approved_at: 1,
  },
  // (b) auto-approved web rows drop to the tier they hold, approved_at cleared.
  {
    id: 9003,
    status: "pending",
    service_access: 0,
    has_grant_stamp: 0,
    granted_by_null: 1,
    has_approved_at: 0,
  },
  {
    id: 9004,
    status: "verified",
    service_access: 0,
    has_grant_stamp: 0,
    granted_by_null: 1,
    has_approved_at: 0,
  },
  // (a) skips a CLI tombstone: it must not be granted upload access.
  {
    id: 9005,
    status: "approved",
    service_access: 0,
    has_grant_stamp: 0,
    granted_by_null: 1,
    has_approved_at: 1,
  },
  // (a) needs status = 'approved': a CLI row below it must not be granted access.
  {
    id: 9006,
    status: "verified",
    service_access: 0,
    has_grant_stamp: 0,
    granted_by_null: 1,
    has_approved_at: 0,
  },
  // (b) needs service_access = 0: a web row that already holds upload access
  // keeps its status, its access and its approved_at.
  {
    id: 9007,
    status: "approved",
    service_access: 1,
    has_grant_stamp: 1,
    granted_by_null: 1,
    has_approved_at: 1,
  },
  // (b) skips a web tombstone: it is not demoted into a live tier.
  {
    id: 9008,
    status: "approved",
    service_access: 0,
    has_grant_stamp: 0,
    granted_by_null: 1,
    has_approved_at: 1,
  },
];

const STAGES: Stage[] = [
  {
    after: "0075_approval_grants_upload_access.sql",
    checks: [
      {
        name: "0075 repair of the seeded rows",
        sql: AFTER_0075_SQL,
        expected: AFTER_0075_EXPECTED,
      },
      {
        name: "0075 leaves an earlier grant stamp alone",
        sql: "SELECT id, service_access_granted_at AS stamp FROM users WHERE id IN (9002, 9007) ORDER BY id",
        expected: [
          { id: 9002, stamp: EARLIER_GRANT },
          { id: 9007, stamp: EARLIER_GRANT },
        ],
      },
    ],
    reapply: {
      // Overwrite 9001's stamp with a sentinel, then run the file again: a
      // second pass must neither re-grant nor re-demote anything.
      setup: `UPDATE users SET service_access_granted_at = '${SENTINEL_GRANT}' WHERE id = 9001;`,
      checks: [
        {
          name: "0075 applied twice grants exactly once",
          sql: "SELECT id, service_access_granted_at AS stamp FROM users WHERE id IN (9001, 9002) ORDER BY id",
          expected: [
            { id: 9001, stamp: SENTINEL_GRANT },
            { id: 9002, stamp: EARLIER_GRANT },
          ],
        },
        {
          name: "0075 applied twice leaves the repaired rows repaired",
          sql: AFTER_0075_SQL,
          expected: AFTER_0075_EXPECTED,
        },
      ],
    },
  },
  {
    after: "0077_identity_uniqueness.sql",
    checks: [
      {
        name: "0077 flags the non-canonical holder of each identifier",
        sql: "SELECT id, identity_conflict FROM users WHERE id BETWEEN 9010 AND 9031 ORDER BY id",
        expected: [
          { id: 9010, identity_conflict: 1 }, // the orphan: the identity row is on 9011
          { id: 9011, identity_conflict: 0 },
          { id: 9012, identity_conflict: 0 }, // lowest id of the case-variant group
          { id: 9013, identity_conflict: 1 },
          { id: 9014, identity_conflict: 1 },
          { id: 9015, identity_conflict: 0 }, // canonicalized, then the lower id keeps the iD
          { id: 9016, identity_conflict: 1 },
          { id: 9017, identity_conflict: 0 }, // a tombstone sharing its iD does not flag it
          { id: 9018, identity_conflict: 0 }, // and is not flagged itself
          { id: 9019, identity_conflict: 1 }, // both identifiers collide: the iD rule wins
          { id: 9020, identity_conflict: 0 },
          { id: 9021, identity_conflict: 0 }, // blank iDs are not an identity
          { id: 9022, identity_conflict: 0 },
          { id: 9023, identity_conflict: 0 },
          { id: 9030, identity_conflict: 0 }, // a tombstone neither flags nor is flagged
          { id: 9031, identity_conflict: 0 },
        ],
      },
      {
        name: "0077 canonicalizes a lowercase check digit",
        sql: "SELECT orcid FROM users WHERE id = 9015",
        expected: [{ orcid: UPPERCASE_X_ORCID }],
      },
      {
        name: "0077 leaves a full ORCID URI alone",
        sql: "SELECT orcid FROM users WHERE id = 9023",
        expected: [{ orcid: URI_ORCID }],
      },
      {
        name: "0077 leaves no live duplicate group unflagged",
        sql: `SELECT
                (SELECT COUNT(*) FROM (SELECT orcid FROM users
                   WHERE deleted_at IS NULL AND orcid IS NOT NULL AND TRIM(orcid) <> '' AND identity_conflict = 0
                   GROUP BY orcid HAVING COUNT(*) > 1)) AS orcid_groups,
                (SELECT COUNT(*) FROM (SELECT email FROM users
                   WHERE deleted_at IS NULL AND identity_conflict = 0
                   GROUP BY email COLLATE NOCASE HAVING COUNT(*) > 1)) AS email_groups`,
        expected: [{ orcid_groups: 0, email_groups: 0 }],
      },
      {
        name: "0077 created both partial unique indexes",
        sql: `SELECT name FROM sqlite_master
               WHERE type = 'index'
                 AND name IN ('idx_users_orcid_live_unique', 'idx_users_email_live_unique')
               ORDER BY name`,
        expected: [
          { name: "idx_users_email_live_unique" },
          { name: "idx_users_orcid_live_unique" },
        ],
      },
    ],
    refusals: [
      {
        name: "0077 refuses a later duplicate ORCID iD",
        sql: `INSERT INTO users (email, status, signup_source, orcid)
              VALUES ('someone-else@example.org', 'verified', 'web', '${CLEAN_ORCID}')`,
        message: "UNIQUE constraint failed: users.orcid",
      },
      {
        name: "0077 refuses a later case-variant email",
        sql: `INSERT INTO users (email, status, signup_source)
              VALUES ('CLEAN@Example.ORG', 'verified', 'web')`,
        message: "UNIQUE constraint failed: users.email",
      },
    ],
  },
];

function describeRows(rows: Row[]): string {
  return JSON.stringify(rows);
}

async function runChecks(engine: Engine, label: string, checks: Check[]): Promise<string[]> {
  const results = await engine.query(checks.map((c) => c.sql));
  const failures: string[] = [];
  if (results.length !== checks.length) {
    failures.push(`${label}: expected ${checks.length} result sets, got ${results.length}`);
    return failures;
  }
  checks.forEach((check, i) => {
    if (describeRows(results[i]) !== describeRows(check.expected)) {
      failures.push(
        `${label}: ${check.name}\n    expected ${describeRows(check.expected)}\n    got      ${describeRows(results[i])}`,
      );
    }
  });
  return failures;
}

/**
 * Replay `files` in order, seeding the dirty catalog before `SEED_BEFORE` and
 * asserting each stage after its migration. Returns the failed assertions
 * (empty means the repairs behaved); a migration that fails to apply throws
 * from `apply`, which is itself the loudest failure.
 *
 * A fixture file name that is not in `files` is a failure, not a skip: a
 * renamed migration must not silently turn the checks off.
 */
export async function replayWithFixture(
  files: string[],
  apply: (file: string) => Promise<void>,
  engine: Engine,
  onProgress: (file: string) => void = () => {},
): Promise<string[]> {
  const failures: string[] = [];
  for (const needed of [SEED_BEFORE, ...STAGES.map((s) => s.after)]) {
    if (!files.includes(needed)) failures.push(`fixture names ${needed}, which is not a migration`);
  }
  if (failures.length > 0) return failures;

  for (const file of files) {
    if (file === SEED_BEFORE) await engine.exec(SEED_SQL);
    await apply(file);
    onProgress(file);
    for (const stage of STAGES.filter((s) => s.after === file)) {
      const label = file.slice(0, 4);
      failures.push(...(await runChecks(engine, label, stage.checks)));
      for (const refusal of stage.refusals ?? []) {
        try {
          await engine.exec(refusal.sql);
          failures.push(`${label}: ${refusal.name}: the statement was accepted`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes(refusal.message)) {
            failures.push(
              `${label}: ${refusal.name}: refused, but not with "${refusal.message}": ${message.slice(0, 300)}`,
            );
          }
        }
      }
      if (stage.reapply) {
        await engine.exec(stage.reapply.setup);
        await apply(file);
        failures.push(...(await runChecks(engine, `${label} (second pass)`, stage.reapply.checks)));
      }
    }
  }
  return failures;
}
