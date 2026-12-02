/**
 * Connection-reset retry in the live-tier request helper (issue #1798).
 *
 * The stand-in is a real TCP listener that resets the first connection it accepts
 * (`resetAndDestroy` sends an RST, which `fetch` surfaces as `ECONNRESET`, the
 * error seen on the dev push run) and answers the rest. Nothing is mocked: the
 * helpers under test make real requests over loopback.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

type SetupModule = typeof import("./setup");

const FAST = { backoffMs: 5 };

interface Stand {
  url: string;
  /** Connections that sent a request, in order. */
  requests: string[];
  close(): Promise<void>;
}

/** Reset the first `resets` connections, then answer 200 `{"ok":true}` (or `status`). */
async function standIn(resets: number, status = 200): Promise<Stand> {
  const requests: string[] = [];
  let seen = 0;
  const server = net.createServer((sock) => {
    sock.once("data", (buf) => {
      requests.push(buf.toString().split("\r\n")[0] ?? "");
      seen++;
      if (seen <= resets) {
        sock.resetAndDestroy();
        return;
      }
      const body = '{"ok":true}';
      sock.end(
        `HTTP/1.1 ${status} X\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n${body}`,
      );
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const stands: Stand[] = [];
async function make(resets: number, status?: number): Promise<Stand> {
  const s = await standIn(resets, status);
  stands.push(s);
  return s;
}
afterEach(async () => {
  while (stands.length) await stands.pop()?.close();
});

describe("fetchRetryingReset", () => {
  test("retries a GET once after a connection reset", async () => {
    const { fetchRetryingReset } = await import("./setup");
    const s = await make(1);
    const res = await fetchRetryingReset(`${s.url}/x`, {}, FAST);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(s.requests).toEqual(["GET /x HTTP/1.1", "GET /x HTTP/1.1"]);
  });

  test("retries a HEAD", async () => {
    const { fetchRetryingReset } = await import("./setup");
    const s = await make(1);
    const res = await fetchRetryingReset(`${s.url}/x`, { method: "HEAD" }, FAST);
    expect(res.status).toBe(200);
    expect(s.requests).toHaveLength(2);
  });

  test("does NOT retry a POST: the reset surfaces after one request", async () => {
    const { fetchRetryingReset } = await import("./setup");
    const s = await make(1);
    await expect(
      fetchRetryingReset(`${s.url}/x`, { method: "POST", body: "{}" }, FAST),
    ).rejects.toThrow(/ECONNRESET/);
    expect(s.requests).toHaveLength(1);
  });

  test("gives up after 3 attempts and rethrows the reset", async () => {
    const { fetchRetryingReset } = await import("./setup");
    const s = await make(99);
    await expect(fetchRetryingReset(`${s.url}/x`, {}, FAST)).rejects.toThrow(/ECONNRESET/);
    expect(s.requests).toHaveLength(3);
  });

  test("never retries an HTTP status", async () => {
    const { fetchRetryingReset } = await import("./setup");
    const s = await make(0, 503);
    const res = await fetchRetryingReset(`${s.url}/x`, {}, FAST);
    expect(res.status).toBe(503);
    expect(s.requests).toHaveLength(1);
  });

  test("never retries ECONNREFUSED", async () => {
    const { fetchRetryingReset } = await import("./setup");
    const s = await make(0);
    const url = s.url;
    await s.close();
    stands.pop();
    const started = Date.now();
    await expect(fetchRetryingReset(`${url}/x`, {}, { backoffMs: 400 })).rejects.toThrow(
      /ECONNREFUSED|Unable to connect|refused/i,
    );
    // A retry would have slept at least one 400 ms backoff.
    expect(Date.now() - started).toBeLessThan(400);
  });
});

// setup.ts lets test/.env.test overwrite TEST_API_URL at import, so on a machine that
// has one this test would aim at the real dev Worker instead of the stand-in. Skip
// there rather than send it a POST; CI and fresh worktrees have no such file.
const HAS_ENV_FILE = existsSync(join(import.meta.dir, ".env.test"));

describe.skipIf(HAS_ENV_FILE)("testRequest", () => {
  test("a GET survives a reset, a POST does not (through the real entry point)", async () => {
    const saved = {
      url: process.env.TEST_API_URL,
      allow: process.env.TEST_ALLOW_PROD,
    };
    const s = await make(1);
    process.env.TEST_API_URL = s.url;
    try {
      // A cache-busting query gives a fresh instance, so the target read at import
      // time is this stand-in even when another suite loaded setup.ts first.
      const { testRequest } = (await import(`./setup.ts?retry=${Date.now()}`)) as SetupModule;
      const got = await testRequest<{ ok: boolean }>("/x");
      expect(got).toEqual({ status: 200, data: { ok: true } });
      expect(s.requests).toHaveLength(2);

      const p = await make(1);
      process.env.TEST_API_URL = p.url;
      const post = (await import(`./setup.ts?retry-post=${Date.now()}`)) as SetupModule;
      await expect(post.testRequest("/x", { method: "POST", body: "{}" })).rejects.toThrow(
        /ECONNRESET/,
      );
      expect(p.requests).toHaveLength(1);
    } finally {
      // Reflect.deleteProperty, never `= undefined`: that stores the string "undefined".
      for (const [key, value] of [
        ["TEST_API_URL", saved.url],
        ["TEST_ALLOW_PROD", saved.allow],
      ] as const) {
        if (value === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = value;
      }
    }
  });
});
