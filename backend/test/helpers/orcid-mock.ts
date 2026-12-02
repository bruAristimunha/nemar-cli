// The Open Researcher and Contributor ID (ORCID) service for backend tests: one in-process
// `orcid-mock` server per test file (nemarOrg/orcid-mock, pinned exactly in the root
// package.json; nemarOrg/orcid-mock#17).
//
// Not a stand-in written here: the backend's real token exchange and its real public-record read
// reach a real server that answers what ORCID answers, ORCID's errors included (an unknown code is
// `400 invalid_grant`, an unknown iD a 404 with error 9016). A test points both ORCID bases at
// it through the bindings, `ORCID_API_BASE` and `ORCID_PUB_API_BASE`, mints the users its cases
// need through the mock's admin API, and signs one in with a real authorization code.
//
// The mock binds 127.0.0.1 on a free port and runs without an admin token, which is what
// orcid-mock's README ("The admin API") describes for an in-process test.

import { afterAll, beforeAll } from "bun:test";
import { type RunningServer, startServer } from "orcid-mock/server";

/** The ORCID client the backend's bindings name, which the mock must know to issue it a code. */
export interface OrcidMockClient {
  clientId: string;
  clientSecret: string;
  /** Where ORCID sends the browser back: the backend's `${APP_BASE_URL}/auth/orcid/callback`. */
  redirectUri: string;
}

/** Who may read a record's name, in ORCID's terms. */
export type OrcidVisibility = "public" | "limited" | "private";

/** The record a case needs. Only the iD and the name matter to the backend. */
export interface OrcidUserSpec {
  /** A checksum-valid iD the case needs by its spelling; default, one the mock mints. */
  orcid?: string;
  /** Default "Test". ORCID requires given names, so a record with no name is a private one. */
  given?: string;
  /** Default "Researcher"; null for a record with given names only. */
  family?: string | null;
  /** The published name, which ORCID's token reply prefers to given and family names. */
  credit?: string;
  /**
   * Default "public"; "private" or "limited" withholds the name from the token reply and the
   * record.
   */
  visibility?: OrcidVisibility;
}

export interface OrcidMock {
  /** The mock's base URL, for both `ORCID_API_BASE` and `ORCID_PUB_API_BASE`. */
  readonly url: string;
  /**
   * Creates a record (`POST /__admin/users`) and returns its iD, minted unless `spec.orcid` names
   * one.
   */
  mintUser(spec?: OrcidUserSpec): Promise<string>;
  /** A one-use authorization code for `orcid`, as ORCID's sign-in would issue it. */
  code(orcid: string): Promise<string>;
}

async function admin(base: string, method: string, path: string, body: unknown): Promise<unknown> {
  const res = await fetch(`${base}/__admin${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`orcid-mock ${method} /__admin${path} -> ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

/**
 * Starts the mock before the file's tests and stops it after them, registering `client` with
 * `PUT /__admin/clients/{client_id}`. Call it at the top level of a test file.
 */
export function useOrcidMock(client: OrcidMockClient): OrcidMock {
  let server: RunningServer | null = null;

  const base = (): string => {
    if (!server) throw new Error("orcid-mock is not running: call useOrcidMock at the top level");
    return server.url;
  };

  beforeAll(async () => {
    server = await startServer({ port: 0, quiet: true });
    await admin(server.url, "PUT", `/clients/${encodeURIComponent(client.clientId)}`, {
      client_secret: client.clientSecret,
      redirect_uris: [client.redirectUri],
    });
  });

  afterAll(async () => {
    await server?.stop();
    server = null;
  });

  return {
    get url() {
      return base();
    },

    async mintUser(spec: OrcidUserSpec = {}): Promise<string> {
      const name: Record<string, string> = {
        given_names: spec.given ?? "Test",
        visibility: spec.visibility ?? "public",
      };
      const family = spec.family === undefined ? "Researcher" : spec.family;
      if (family !== null) name.family_name = family;
      if (spec.credit !== undefined) name.credit_name = spec.credit;
      const body = spec.orcid === undefined ? { name } : { orcid: spec.orcid, name };
      const user = (await admin(base(), "POST", "/users", body)) as { orcid: string };
      return user.orcid;
    },

    async code(orcid: string): Promise<string> {
      // orcid-mock's README, "A headless round trip": `login_as` skips the sign-in page, and the
      // 302's Location carries the code.
      const url = new URL(`${base()}/oauth/authorize`);
      url.searchParams.set("client_id", client.clientId);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", "/authenticate");
      url.searchParams.set("redirect_uri", client.redirectUri);
      url.searchParams.set("state", "orcid-mock-helper");
      url.searchParams.set("login_as", orcid);
      const res = await fetch(url, { redirect: "manual" });
      const location = res.headers.get("location");
      const code = location ? new URL(location).searchParams.get("code") : null;
      if (res.status !== 302 || !code) {
        throw new Error(`orcid-mock authorize for ${orcid} -> ${res.status}, Location ${location}`);
      }
      return code;
    },
  };
}

/** ORCID during an outage, for the cases orcid-mock cannot serve. */
export interface OrcidOutage {
  /** The stand-in's base URL, for `ORCID_PUB_API_BASE`. */
  readonly url: string;
  /** How many requests reached it since the last `resetCalls()`. */
  readonly calls: number;
  resetCalls(): void;
}

/**
 * A fault-only stand-in for ORCID, started before the file's tests and stopped after them.
 *
 * orcid-mock has no fault mode: it answers no 5xx and does not count the requests it receives. So
 * the outage cases, and the cases that prove a request never reaches ORCID, read from this server
 * instead (the lead's ruling lead-a6-1 on nemarOrg/orcid-mock#17). It answers every request with
 * `status` and an empty body, never a 2xx and never an ORCID-shaped body, and counts what it gets.
 */
export function useOrcidOutage(status: 500 | 502 | 503 | 504): OrcidOutage {
  let server: ReturnType<typeof Bun.serve> | null = null;
  let calls = 0;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        calls += 1;
        return new Response(null, { status });
      },
    });
  });

  afterAll(() => {
    server?.stop(true);
    server = null;
  });

  return {
    get url() {
      if (!server) throw new Error("the ORCID outage stand-in is not running");
      return `http://127.0.0.1:${server.port}`;
    },
    get calls() {
      return calls;
    },
    resetCalls() {
      calls = 0;
    },
  };
}
