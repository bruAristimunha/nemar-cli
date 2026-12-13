/**
 * `/webhooks/zarr-ready` answers before its cache purge runs (ADR 0173, review of #3035).
 *
 * Setting `CLOUDFLARE_ZONE_ID` made this purge live: a rebuilt dataset's documents and every converted
 * store's `zarr.json`, purged by URL in batches of 30. The conversion driver posts with a 30-second
 * limit, so the purge is handed to `waitUntil` after the D1 update instead of being awaited.
 *
 * Driven through the real handler against a real D1 (bun:sqlite plus the migrations). The Cloudflare
 * API is a stand-in reached over the wire (`NEMAR_CLOUDFLARE_API_URL`) that holds its answer until the
 * test releases it, which is what proves the callback did not wait.
 *
 * CI TIER: unit-pure. A D1 in memory and a loopback stand-in; no process is spawned.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { registerZarrReadyRoutes } from "../src/routes/callbacks/zarr-ready";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";
import { logged } from "./helpers/logs";
import { installWorkersTimingSafeEqual } from "./helpers/workers-crypto";

installWorkersTimingSafeEqual();

const TOKEN = "zarr-ready-purge-webhook-token";
const DATASET = "on007524";
const BASE = "https://zarr.nemar.org";

let db: Database;
let cloudflare: ReturnType<typeof Bun.serve>;
const purgeBodies: Array<{ files?: string[] }> = [];
let release: () => void = () => {};
let held: Promise<void> = Promise.resolve();

beforeAll(() => {
  cloudflare = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      purgeBodies.push((await req.json()) as { files?: string[] });
      await held;
      return Response.json({ success: true });
    },
  });
  (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL =
    `http://127.0.0.1:${cloudflare.port}`;
});

afterAll(() => {
  (globalThis as { NEMAR_CLOUDFLARE_API_URL?: string }).NEMAR_CLOUDFLARE_API_URL = undefined;
  cloudflare.stop(true);
});

beforeEach(() => {
  db = freshDb();
  db.query(
    `INSERT INTO users (username, email, password_hash, status, role, email_verified)
     VALUES ('zrpowner', 'zrpowner@example.org', 'x', 'approved', 'user', 1)`,
  ).run();
  const owner = db
    .query<{ id: number }, []>("SELECT id FROM users WHERE username='zrpowner'")
    .get();
  db.query(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility)
     VALUES (?, 'Zarr purge fixture', ?, 'active', 'public')`,
  ).run(DATASET, owner?.id ?? 0);
  purgeBodies.length = 0;
  held = new Promise<void>((resolve) => {
    release = resolve;
  });
});

describe("the zarr-ready purge", () => {
  test("is handed to waitUntil: the callback answers while the purge is still held (MUTATION: await it)", async () => {
    const app = new Hono<{ Bindings: Bindings }>();
    registerZarrReadyRoutes(app);
    const deferred: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(work: Promise<unknown>) {
        deferred.push(work);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const answered = app.request(
      "/zarr-ready",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webhook-Token": TOKEN },
        body: JSON.stringify({
          dataset_id: DATASET,
          status: "ready",
          store_count: 1,
          converted: ["sub-01/eeg/sub-01_task-rest_eeg.zarr"],
        }),
      },
      {
        DB: realD1(db),
        NEMAR_WEBHOOK_TOKEN: TOKEN,
        ENVIRONMENT: "test",
        ZARR_CACHE_BASE_URL: BASE,
        CLOUDFLARE_CACHE_PURGE_TOKEN: "test-purge-token",
        CLOUDFLARE_ZONE_ID: "zone123",
      } as Bindings,
      ctx,
    );
    // The stand-in never answers until released, so a callback that awaited the purge would hang here.
    const res = await Promise.race([
      answered,
      Bun.sleep(5_000).then(() => {
        throw new Error("the callback waited for the purge");
      }),
    ]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, cache_purge: { targets: 4 } });
    expect(
      (db.query("SELECT zarr_status FROM datasets").get() as { zarr_status: string }).zarr_status,
    ).toBe("ready");
    expect(deferred).toHaveLength(1);
    release();
    await Promise.all(deferred);
    expect(purgeBodies).toEqual([
      {
        files: [
          `${BASE}/${DATASET}/zarr/index.json`,
          `${BASE}/${DATASET}/zarr/manifest.json`,
          `${BASE}/${DATASET}/zarr/events.parquet`,
          `${BASE}/${DATASET}/zarr/sub-01/eeg/sub-01_task-rest_eeg.zarr/zarr.json`,
        ],
      },
    ]);
  });
  test("logs every batch as it is sent and as it ends, so a purge cut off at the waitUntil limit shows by its missing tail", async () => {
    release();
    const app = new Hono<{ Bindings: Bindings }>();
    registerZarrReadyRoutes(app);
    const deferred: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(work: Promise<unknown>) {
        deferred.push(work);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    // 3 documents + 40 stores: 43 URLs, two batches of at most 30.
    const converted = Array.from({ length: 40 }, (_, i) => `sub-${i}/eeg/sub-${i}_eeg.zarr`);
    const lines = await logged(async () => {
      const res = await app.request(
        "/zarr-ready",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Webhook-Token": TOKEN },
          body: JSON.stringify({
            dataset_id: DATASET,
            status: "ready",
            store_count: 40,
            converted,
          }),
        },
        {
          DB: realD1(db),
          NEMAR_WEBHOOK_TOKEN: TOKEN,
          ENVIRONMENT: "test",
          ZARR_CACHE_BASE_URL: BASE,
          CLOUDFLARE_CACHE_PURGE_TOKEN: "test-purge-token",
          CLOUDFLARE_ZONE_ID: "zone123",
        } as Bindings,
        ctx,
      );
      expect(res.status).toBe(200);
      await Promise.all(deferred);
    });
    expect(purgeBodies.map((b) => b.files?.length)).toEqual([30, 13]);
    expect(lines.filter((l) => l.startsWith("[zarr-ready] cache purge batch"))).toEqual([
      `[zarr-ready] cache purge batch 1/2 sent dataset=${DATASET} urls=30`,
      `[zarr-ready] cache purge batch 1/2 done dataset=${DATASET}`,
      `[zarr-ready] cache purge batch 2/2 sent dataset=${DATASET} urls=13`,
      `[zarr-ready] cache purge batch 2/2 done dataset=${DATASET}`,
    ]);
  });
});
