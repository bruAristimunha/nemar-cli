/**
 * GET /auth/orcid-name (#1255, epic #1250).
 *
 * Reads the given and family name on a public ORCID record. It was written for
 * the CLI's old signup form, which asked for a name only when the record hid
 * one. The form went with the password routes (ADR 0097) but the route stays,
 * and these six cases lived in `signup-real-name.test.ts`, which was deleted
 * with `POST /auth/signup`, so they are kept here.
 *
 * The three outcomes are reported separately because the caller's wording
 * differs: an ORCID outage must never be reported as "your record hides your
 * name".
 *
 * Real engine end to end: the real Hono route and real zod validation. ORCID's
 * public record API is orcid-mock, reached through the ORCID_PUB_API_BASE
 * binding (the same override an ORCID mirror would use), so the production
 * fetch and parse path in `fetchOrcidName` runs on ORCID's response shapes,
 * for records each case mints with the name and visibility it needs. No mocks.
 *
 * Two kinds of case need what orcid-mock cannot give, an outage (a 5xx) and a
 * count of the calls that reach ORCID, so they read from the fault-only
 * stand-in in helpers/orcid-mock.ts, which answers every request 500 with an
 * empty body and counts it.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { authRoutes } from "../src/routes/auth";
import type { Bindings, Variables } from "../src/types/bindings";
import { useOrcidMock, useOrcidOutage } from "./helpers/orcid-mock";

const orcid = useOrcidMock({
  clientId: "APP-TEST",
  clientSecret: "test-secret",
  redirectUri: "https://app.nemar.org/auth/orcid/callback",
});
/** ORCID down; its request count proves a 400 never calls ORCID. */
const outage = useOrcidOutage(500);
let app: Hono<{ Bindings: Bindings; Variables: Variables }>;

beforeEach(() => {
  outage.resetCalls();
  app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/auth", authRoutes);
});

function env(pubBase: string): Bindings {
  return { ENVIRONMENT: "test", ORCID_PUB_API_BASE: pubBase } as unknown as Bindings;
}

/** The route, reading ORCID's public API from the mock. */
function lookup(query: string): Promise<Response> {
  return app.request(`/auth/orcid-name${query}`, {}, env(orcid.url));
}

/** The route, reading ORCID's public API from the fault-only stand-in. */
async function lookupDuringOutage(query: string): Promise<Response> {
  return app.request(`/auth/orcid-name${query}`, {}, env(outage.url));
}

describe("GET /auth/orcid-name", () => {
  test("status 'found' with the record's name", async () => {
    const id = await orcid.mintUser({ given: "Ada", family: "Lovelace" });
    const res = await lookup(`?orcid=${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "found",
      given_name: "Ada",
      family_name: "Lovelace",
    });
  });

  test("status 'no_public_name' when the record hides its name", async () => {
    const id = await orcid.mintUser({ given: "Ada", family: "Lovelace", visibility: "private" });
    const res = await lookup(`?orcid=${id}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "no_public_name",
      given_name: null,
      family_name: null,
    });
  });

  test("status 'lookup_failed' (not an error, and NOT no_public_name) when ORCID is down", async () => {
    // The distinction the caller's wording depends on: an outage must not be
    // reported to the user as "your record hides your name".
    const res = await lookupDuringOutage("?orcid=0000-0002-1825-0097");
    expect(outage.calls).toBe(1);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("lookup_failed");
  });

  test("400 on a malformed iD, without calling ORCID", async () => {
    const res = await lookupDuringOutage("?orcid=not-an-orcid");
    expect(res.status).toBe(400);
    expect(outage.calls).toBe(0);
  });

  test("400 when the iD is missing", async () => {
    const res = await lookupDuringOutage("");
    expect(res.status).toBe(400);
    expect(outage.calls).toBe(0);
  });

  test("status 'no_public_name' when only one name part is published", async () => {
    // Half a name is not citable, so it is not a name the caller can accept,
    // but the half that IS public is still reported.
    const id = await orcid.mintUser({ given: "Ada", family: null });
    const res = await lookup(`?orcid=${id}`);
    expect(await res.json()).toEqual({
      status: "no_public_name",
      given_name: "Ada",
      family_name: null,
    });
  });
});
