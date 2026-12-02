/**
 * POST /admin/notices year bound on `expires_at` (#1561).
 *
 * zod's `.datetime({ offset: true })` accepts any four-digit year, but
 * SQLite's `datetime()` reads only years 0000 through 9999 once the offset
 * has moved the time to UTC. `9999-12-31T23:59:59-12:00` is year 10000 in
 * UTC, so the value became NULL and `createNotice`'s round-trip guard
 * answered 500 for what is a validation problem. The route now answers 400
 * naming `expires_at`, with the same 2000 through 2100 window news posts use.
 *
 * Driven through the worker entry with the real admin router, auth and
 * migrated bun:sqlite behind realD1. No mocks.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import worker from "../src/index";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ADMIN_KEY = "notice-year-admin-key-0123456789abcdef0123456";
const API = "https://api.nemar.org";

const ctx = {
  waitUntil: (p: Promise<unknown>) => {
    p.catch(() => {});
  },
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let db: Database;

function postNotice(body: Record<string, unknown>): Promise<Response> {
  return worker.fetch(
    new Request(`${API}/admin/notices`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    // `development` takes the documented rate-limit bypass: `caches.default`
    // does not exist under bun:test.
    { DB: realD1(db), ENVIRONMENT: "development" } as unknown as Bindings,
    ctx,
  );
}

function noticeCount(): number {
  return (db.query("SELECT COUNT(*) AS n FROM notices").get() as { n: number }).n;
}

function expiresAtMessages(body: unknown): string[] {
  const { issues } = (body as { error: { issues: { path: string[]; message: string }[] } }).error;
  return issues.filter((i) => i.path[0] === "expires_at").map((i) => i.message);
}

beforeEach(async () => {
  db = freshDb();
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified, service_access)
     VALUES ('noticeadmin', 'noticeadmin@example.org', 'x', 'approved', 'admin', 1, 1)`,
  ).run();
  const row = db.query("SELECT id FROM users WHERE username = 'noticeadmin'").get() as {
    id: number;
  };
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    row.id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
});

describe("#1561: expires_at year bound", () => {
  const message = "expires_at must be in the years 2000 through 2100";

  // The first two pass zod's datetime check. The first is year 10000 in UTC,
  // which datetime() cannot read (a 500 before the fix); the second is stored
  // as year -0001. The last two sit just outside the 2000-2100 window.
  for (const expires_at of [
    "9999-12-31T23:59:59-12:00",
    "0000-01-01T00:00:00+14:00",
    "2101-01-01T00:00:00Z",
    "1999-12-31T23:59:59Z",
  ]) {
    test(`${expires_at} is refused with a 400 naming the field and stores nothing`, async () => {
      const res = await postNotice({ message: "Maintenance window.", expires_at });
      expect(res.status).toBe(400);
      expect(expiresAtMessages(await res.json())).toEqual([message]);
      expect(noticeCount()).toBe(0);
    });
  }

  test("the last day of 2100 is accepted and stored in UTC storage format", async () => {
    const res = await postNotice({
      message: "Far-future notice.",
      expires_at: "2100-12-31T23:59:59Z",
    });
    expect(res.status).toBe(201);
    expect(noticeCount()).toBe(1);
    expect(
      (db.query("SELECT expires_at FROM notices").get() as { expires_at: string }).expires_at,
    ).toBe("2100-12-31 23:59:59");
  });

  test("the first day of 2000 is accepted", async () => {
    const res = await postNotice({
      message: "Old notice.",
      expires_at: "2000-01-01T00:00:00Z",
    });
    expect(res.status).toBe(201);
  });

  // The window is checked on the year as written, before the offset moves
  // the time to UTC, so these stay accepted even though UTC lands just
  // outside it; SQLite reads both.
  for (const [expires_at, stored] of [
    ["2100-12-31T23:59:59-12:00", "2101-01-01 11:59:59"],
    ["2000-01-01T00:00:00+14:00", "1999-12-31 10:00:00"],
  ]) {
    test(`${expires_at} is accepted and stored as ${stored}`, async () => {
      const res = await postNotice({ message: "Edge of the window.", expires_at });
      expect(res.status).toBe(201);
      expect(
        (db.query("SELECT expires_at FROM notices").get() as { expires_at: string }).expires_at,
      ).toBe(stored);
    });
  }

  test("a notice with no expires_at is still created", async () => {
    const res = await postNotice({ message: "Never expires." });
    expect(res.status).toBe(201);
  });
});
