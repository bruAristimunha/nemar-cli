/**
 * `GET /users/me` echoes `city`, `country` and `upload_access_requested_at` exactly as
 * `GET /auth/me` does (#1303, ADR 0045): the two endpoints describe one account shape.
 *
 * Real engine: bun:sqlite behind realD1 with every migration applied, real Hono dispatch through
 * `authMiddleware` and `webSessionMiddleware`, real hashed API keys and sessions. No mocks.
 *
 * These are personal fields. They are returned to the account itself and to nobody else, so the
 * second half of this file asks the route as one account about another and reads the whole body.
 */

import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { userMeResponseSchema, webUserSchema } from "../../shared/contract/user.js";
import { authWebRoutes } from "../src/routes/auth-web";
import { userRoutes } from "../src/routes/users";
import { hashApiKey } from "../src/services/token";
import { issueSession } from "../src/services/web-session";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ENCRYPTION_KEY = "users-me-account-fields-test-key-0123456789";
const KEY_A = "acct-fields-key-a-0123456789abcdef0123456789";
const KEY_B = "acct-fields-key-b-0123456789abcdef0123456789";
const REQUESTED_AT = "2026-03-04 05:06:07";

let db: Database;
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    ENCRYPTION_KEY,
    WEB_SESSION_COOKIE_DOMAIN: "",
  } as unknown as Bindings;
}

interface Seed {
  username: string;
  email: string;
  key: string;
  city: string | null;
  country: string | null;
  requestedAt: string | null;
}

async function seed(s: Seed): Promise<number> {
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified,
                        given_name, family_name, github_username, city, country, affiliation,
                        orcid, orcid_verified, signup_source, service_access,
                        upload_access_requested_at, account_kind)
     VALUES (?, ?, 'x', 'verified', 'member', 1, 'Ada', 'Rivers', ?, ?, ?, 'Swartz Center',
             ?, 1, 'web', 0, ?, 'person')`,
  ).run(
    s.username,
    s.email,
    `${s.username}-gh`,
    s.city,
    s.country,
    s.username === "arivers" ? "0000-0002-1825-0097" : "0000-0001-5109-3700",
    s.requestedAt,
  );
  const u = db.query<{ id: number }, [string]>("SELECT id FROM users WHERE email = ?").get(s.email);
  if (!u) throw new Error("seed failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(s.key),
    s.key.slice(0, 8),
  );
  return u.id;
}

const ADA: Seed = {
  username: "arivers",
  email: "ada@nemar.test",
  key: KEY_A,
  city: "San Diego",
  country: "USA",
  requestedAt: REQUESTED_AT,
};
const BOB: Seed = {
  username: "bokafor",
  email: "bob@nemar.test",
  key: KEY_B,
  city: "Lagos",
  country: "Nigeria",
  requestedAt: "2026-05-06 07:08:09",
};

async function usersMeAs(key: string): Promise<Response> {
  return app.request("/users/me", { headers: { Authorization: `Bearer ${key}` } }, env());
}

async function authMeAs(userId: number): Promise<Response> {
  const { cookieIdRaw } = await issueSession(env(), userId, false, null, null, "orcid");
  return app.request("/auth/me", { headers: { Cookie: `nemar_session=${cookieIdRaw}` } }, env());
}

beforeEach(() => {
  db = freshDb();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/users", userRoutes);
  app.route("/auth", authWebRoutes);
});

describe("GET /users/me carries the three account fields", () => {
  test("the live response keys include city, country and upload_access_requested_at", async () => {
    await seed(ADA);
    const body = (await (await usersMeAs(KEY_A)).json()) as { user: Record<string, unknown> };
    // The key set of the wire body, not a parse of it: `userSchema` is `.passthrough()`, so a
    // parse-and-read-back cannot tell a sent key from an absent one.
    expect(Object.keys(body.user)).toEqual(
      expect.arrayContaining(["city", "country", "upload_access_requested_at"]),
    );
    expect(body.user.city).toBe("San Diego");
    expect(body.user.country).toBe("USA");
    expect(body.user.upload_access_requested_at).toBe(REQUESTED_AT);
  });

  test("the typed contract reads the same three values", async () => {
    await seed(ADA);
    const parsed = userMeResponseSchema.parse(await (await usersMeAs(KEY_A)).json());
    expect(parsed.user.city).toBe("San Diego");
    expect(parsed.user.country).toBe("USA");
    expect(parsed.user.upload_access_requested_at).toBe(REQUESTED_AT);
  });

  test("a blank profile and no request are null, not absent", async () => {
    await seed({ ...ADA, city: null, country: null, requestedAt: null });
    const body = (await (await usersMeAs(KEY_A)).json()) as { user: Record<string, unknown> };
    // Absent would mean "this API cannot say"; the row was read and holds NULL.
    expect(body.user).toHaveProperty("city", null);
    expect(body.user).toHaveProperty("country", null);
    expect(body.user).toHaveProperty("upload_access_requested_at", null);
  });

  test("GET /auth/me and GET /users/me agree on all three for one row", async () => {
    const id = await seed(ADA);
    const cli = userMeResponseSchema.parse(await (await usersMeAs(KEY_A)).json()).user;
    const web = webUserSchema.parse((await (await authMeAs(id)).json()).user);
    expect(cli.city).toBe(web.city);
    expect(cli.country).toBe(web.country);
    expect(cli.upload_access_requested_at).toBe(web.upload_access_requested_at);
  });
});

describe("the three fields are returned to the account itself, never to another", () => {
  test("each key sees its own values and none of the other account's", async () => {
    await seed(ADA);
    await seed(BOB);
    const asAda = JSON.stringify(await (await usersMeAs(KEY_A)).json());
    const asBob = JSON.stringify(await (await usersMeAs(KEY_B)).json());
    expect(asAda).toContain("San Diego");
    expect(asAda).not.toContain("Lagos");
    expect(asAda).not.toContain("Nigeria");
    expect(asAda).not.toContain("2026-05-06 07:08:09");
    expect(asBob).toContain("Lagos");
    expect(asBob).toContain("2026-05-06 07:08:09");
    expect(asBob).not.toContain("San Diego");
    expect(asBob).not.toContain("USA");
    expect(asBob).not.toContain(REQUESTED_AT);
  });

  test("an unauthenticated request gets none of them", async () => {
    await seed(ADA);
    const res = await app.request("/users/me", {}, env());
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain("San Diego");
    expect(text).not.toContain(REQUESTED_AT);
  });

  test("another account's listing route does not carry them either", async () => {
    await seed(ADA);
    await seed(BOB);
    const res = await app.request(
      "/users/me/datasets",
      { headers: { Authorization: `Bearer ${KEY_B}` } },
      env(),
    );
    const text = await res.text();
    expect(text).not.toContain("San Diego");
    expect(text).not.toContain(REQUESTED_AT);
  });
});
