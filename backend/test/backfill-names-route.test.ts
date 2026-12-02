/**
 * POST /admin/users/backfill-names (#1255, epic #1250).
 *
 * Most accounts predate the signup-time ORCID name lookup, so they carry an
 * ORCID and no researcher name -- which now blocks publishing, because DOIs
 * cite the uploader by name. This route closes that gap from each account's
 * own public ORCID record.
 *
 * Real engine: bun:sqlite behind realD1 with every migration applied, the
 * real admin router (authMiddleware + adminMiddleware, real hashed tokens),
 * real zod validation. ORCID's public API is orcid-mock, reached through the
 * ORCID_PUB_API_BASE binding and serving the records each case mints -- so
 * `fetchOrcidName`'s own parse runs on ORCID's response shapes, and a per-iD
 * failure is ORCID's own HTTP error rather than a thrown stub.
 *
 * The load-bearing assertions are the ones about what is NOT written: a dry
 * run must write nothing, and a record publishing only half a name must not
 * leave a half-filled row that looks done but still blocks publishing.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { useOrcidMock } from "./helpers/orcid-mock";

const ADMIN_KEY = "backfill-admin-key-0123456789abcdef0123456789ab";

/** A checksum-valid iD with no record on the mock, which ORCID answers 404 (error 9016). */
const UNKNOWN_ORCID = "0000-0002-1825-0097";

const orcid = useOrcidMock({
  clientId: "APP-TEST",
  clientSecret: "test-secret",
  redirectUri: "https://app.nemar.org/auth/orcid/callback",
});
/** Two public records, minted once and only read. */
let adaOrcid: string;
let graceOrcid: string;

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

beforeAll(async () => {
  adaOrcid = await orcid.mintUser({ given: "Ada", family: "Lovelace" });
  graceOrcid = await orcid.mintUser({ given: "Grace", family: "Hopper" });
});

async function seedAdmin() {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        given_name, family_name)
     VALUES ('backfilladmin', 'backfilladmin@example.org', 'x', 'approved', 'admin', 1,
             'Root', 'Admin')`,
  ).run();
  const u = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username='backfilladmin'")
    .get();
  if (!u) throw new Error("seed: admin insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
}

interface UserSeed {
  orcid?: string | null;
  given?: string | null;
  family?: string | null;
  deleted?: boolean;
}

function seedUser(
  username: string,
  { orcid = null, given = null, family = null, deleted = false }: UserSeed,
) {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        orcid, given_name, family_name, deleted_at)
     VALUES (?, ?, 'x', 'approved', 'member', 1, ?, ?, ?, ?)`,
  ).run(
    username,
    `${username}@example.org`,
    orcid,
    given,
    family,
    deleted ? "2026-01-01T00:00:00Z" : null,
  );
  const u = db
    .query<{ id: number }, [string]>("SELECT id FROM users WHERE username = ?")
    .get(username);
  if (!u) throw new Error(`seed failed for ${username}`);
  return u.id;
}

function nameOf(username: string) {
  return db
    .query<{ given_name: string | null; family_name: string | null }, [string]>(
      "SELECT given_name, family_name FROM users WHERE username = ?",
    )
    .get(username);
}

function env(): Bindings {
  return { DB: realD1(db), ENVIRONMENT: "test", ORCID_PUB_API_BASE: orcid.url } as Bindings;
}

function backfill(body: Record<string, unknown> = {}): Promise<Response> {
  return app.request(
    "/admin/users/backfill-names",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env(),
  );
}

beforeEach(async () => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  await seedAdmin();
});

describe("POST /admin/users/backfill-names", () => {
  test("dry run by default: reports the fill and writes nothing", async () => {
    seedUser("nameless", { orcid: adaOrcid });

    const res = await backfill();
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.apply).toBe(false);
    expect(body.would_fill).toBe(1);
    expect(body.filled).toBe(0);
    expect(body.results[0]).toMatchObject({
      username: "nameless",
      outcome: "would_fill",
      given_name: "Ada",
      family_name: "Lovelace",
    });
    // The whole point of a dry run.
    expect(nameOf("nameless")).toEqual({ given_name: null, family_name: null });
  });

  test("apply: true writes the name and logs an audit row", async () => {
    seedUser("nameless", { orcid: adaOrcid });

    const res = await backfill({ apply: true });
    const body = await res.json();

    expect(body.filled).toBe(1);
    expect(nameOf("nameless")).toEqual({ given_name: "Ada", family_name: "Lovelace" });

    const audit = db
      .query<{ action: string; details: string | null }, []>(
        "SELECT action, details FROM audit_log WHERE action = 'user_names_backfilled'",
      )
      .get();
    expect(audit).not.toBeNull();
    expect(JSON.parse(audit?.details ?? "{}").filled).toBe(1);
  });

  test("fills a HALF-filled row too", async () => {
    // family_name set, given_name NULL: still not citable, still a candidate.
    seedUser("halfnamed", { orcid: adaOrcid, family: "Lovelace" });

    const res = await backfill({ apply: true });
    expect((await res.json()).filled).toBe(1);
    expect(nameOf("halfnamed")).toEqual({ given_name: "Ada", family_name: "Lovelace" });
  });

  test("writes NOTHING when the record publishes only half a name", async () => {
    const halfNamed = await orcid.mintUser({ given: "Ada", family: null });
    seedUser("nameless", { orcid: halfNamed });

    const res = await backfill({ apply: true });
    const body = await res.json();

    expect(body.no_public_name).toBe(1);
    expect(body.filled).toBe(0);
    // A row with given_name set and family_name NULL would still block
    // publishing, while looking filled to the next operator reading the table.
    expect(nameOf("nameless")).toEqual({ given_name: null, family_name: null });
  });

  test("a failing ORCID read is reported and leaves the row a candidate", async () => {
    // The read fails with ORCID's own 404 for an iD it has no record of.
    seedUser("unreadable", { orcid: UNKNOWN_ORCID });
    seedUser("readable", { orcid: graceOrcid });

    const res = await backfill({ apply: true });
    const body = await res.json();

    expect(body.lookup_failed).toBe(1);
    // The batch continued: one bad record does not strand the rest.
    expect(body.filled).toBe(1);
    expect(nameOf("readable")).toEqual({ given_name: "Grace", family_name: "Hopper" });
    expect(nameOf("unreadable")).toEqual({ given_name: null, family_name: null });
    expect(body.remaining).toBe(1);
  });

  test("skips accounts that already have a full name", async () => {
    seedUser("named", {
      orcid: adaOrcid,
      given: "Existing",
      family: "Name",
    });

    const res = await backfill({ apply: true });
    const body = await res.json();

    expect(body.scanned).toBe(0);
    expect(nameOf("named")).toEqual({ given_name: "Existing", family_name: "Name" });
  });

  test("skips accounts with no ORCID (nothing to read a name from)", async () => {
    seedUser("noorcid", {});

    const res = await backfill({ apply: true });
    expect((await res.json()).scanned).toBe(0);
  });

  test("skips deleted accounts", async () => {
    seedUser("tombstoned", { orcid: adaOrcid, deleted: true });

    const res = await backfill({ apply: true });
    expect((await res.json()).scanned).toBe(0);
  });

  test("limit bounds the batch and remaining reports the rest", async () => {
    seedUser("first", { orcid: adaOrcid });
    seedUser("second", { orcid: graceOrcid });

    const res = await backfill({ apply: true, limit: 1 });
    const body = await res.json();

    expect(body.scanned).toBe(1);
    expect(body.filled).toBe(1);
    expect(body.remaining).toBe(1);
  });

  test("is idempotent: a second run has nothing left to do", async () => {
    seedUser("nameless", { orcid: adaOrcid });

    await backfill({ apply: true });
    const second = await backfill({ apply: true });
    const body = await second.json();

    expect(body.scanned).toBe(0);
    expect(body.remaining).toBe(0);
  });

  test("one failed write is one row's outcome, not the batch's (#1274)", async () => {
    // The ORCID read was already wrapped per row, so one unreadable record
    // could not stop the other 600. The UPDATE that follows it was not: a
    // transient write failure threw out of the loop, answered a bare 500, and
    // took the report of every row already filled with it -- including the
    // fact that they HAD been filled, which is what tells an operator whether
    // to re-run.
    const blocked = seedUser("blocked", { orcid: adaOrcid });
    seedUser("survivor", { orcid: graceOrcid });
    // A row-scoped fault: only this account's UPDATE fails, so the assertion
    // below is that the OTHER row still landed. Real engine -- the statement
    // genuinely aborts.
    db.run(
      `CREATE TRIGGER refuse_one_name_write BEFORE UPDATE ON users
       WHEN NEW.id = ${blocked}
       BEGIN SELECT RAISE(ABORT, 'write blocked for this row'); END`,
    );

    const res = await backfill({ apply: true });
    // NOT a 500: the batch completed, one row did not.
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.filled).toBe(1);
    expect(body.write_failed).toBe(1);
    expect(body.scanned).toBe(2);
    const failed = body.results.find((r: { username: string }) => r.username === "blocked");
    expect(failed.outcome).toBe("write_failed");
    expect(failed.error).toContain("write blocked for this row");

    // The other row really was written, and the blocked one really was not.
    expect(nameOf("survivor")).toEqual({ given_name: "Grace", family_name: "Hopper" });
    expect(nameOf("blocked")).toEqual({ given_name: null, family_name: null });
    // Still a candidate, so the next run retries it -- the same contract
    // `lookup_failed` carries.
    expect(body.remaining).toBe(1);
  });

  test("requires an admin token", async () => {
    seedUser("nameless", { orcid: adaOrcid });
    const res = await app.request(
      "/admin/users/backfill-names",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      env(),
    );
    expect(res.status).toBe(401);
    expect(nameOf("nameless")).toEqual({ given_name: null, family_name: null });
  });
});
