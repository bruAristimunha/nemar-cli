/**
 * The data.nemar.org QA route when a mirrored object's real S3 key cannot be
 * presigned (#1530): a literal `#`, `?` or bare `%` in the name used to leave
 * `generatePresignedGetUrl` throwing out of the handler (a 500). The route now
 * answers the same 404 as an unresolvable QA path.
 *
 * Real `dataRoutes` app, real D1, and a tiny local HTTP server standing in for
 * the bucket's ListObjectsV2 through `S3_ENDPOINT_URL`.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { dataRoutes } from "../src/routes/data";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const ID = "nm000132";
const KEYS = [`${ID}/qa/clean.svg`, `${ID}/qa/a#b.svg`, `${ID}/qa/a?b.svg`, `${ID}/qa/100%.svg`];

let server: ReturnType<typeof Bun.serve>;
let db: Database;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const prefix = new URL(req.url).searchParams.get("prefix") ?? "";
      const contents = KEYS.filter((k) => k.startsWith(prefix))
        .map(
          (k) =>
            `<Contents><Key>${k}</Key><LastModified>2026-05-14T00:00:00.000Z</LastModified><Size>5</Size></Contents>`,
        )
        .join("");
      return new Response(
        `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
        { headers: { "Content-Type": "application/xml" } },
      );
    },
  });
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  db = freshDb();
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
     VALUES (?, ?, 1, 'active', 'public', 0)`,
  ).run(ID, ID);
});

async function get(path: string): Promise<Response> {
  const hono = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  hono.route("/", dataRoutes);
  const env = {
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_BASE_URL: "https://data.nemar.org",
    S3_ENDPOINT_URL: `http://127.0.0.1:${server.port}`,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
  } as Bindings;
  return hono.request(`https://data.nemar.org${path}`, { redirect: "manual" }, env);
}

describe("QA route over a key that cannot be presigned", () => {
  test("control: a clean mirrored key still 302s to a presigned URL", async () => {
    const res = await get(`/${ID}/qa/clean.svg`);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toContain(`${ID}/qa/clean.svg`);
  });

  for (const [name, path] of [
    ["#", "a%23b.svg"],
    ["?", "a%3Fb.svg"],
    ["bare %", "100%25.svg"],
  ] as const) {
    test(`a literal ${name} in the key answers 404, not 500`, async () => {
      const res = await get(`/${ID}/qa/${path}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toContain("QA path not found");
    });
  }
});
