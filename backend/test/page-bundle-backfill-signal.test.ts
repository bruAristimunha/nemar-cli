/**
 * Entry-point coverage for the page bundle's "backfill-needed" log line (#627): a bundle that ships
 * `complete: false` because its summary.json could not be read, or was never written, logs one
 * structured line a log filter can match to trigger a same-day backfill.
 *
 * Real `dataRoutes` app, real D1 (every migration applied), and a local Bun.serve stand-in for S3
 * (`S3_ENDPOINT_URL`) that answers each version's summary key with a chosen status, so no request
 * leaves the machine. The public page-bundle.json body is asserted unchanged in shape.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { dataRoutes } from "../src/routes/data";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const DATASET = "nm000133";

/** version -> what the stand-in answers for that version's summary.json. */
const SUMMARY_ANSWERS: Record<string, { status: number; body?: string }> = {
  "1.0.0": { status: 404 }, // never written
  "1.0.1": { status: 500 }, // read fails
  "1.0.2": { status: 200, body: "<html>half-written" }, // unparseable
  "1.0.4": { status: 200, body: "null" }, // valid JSON, not an object
  "1.0.5": { status: 200, body: "\u001b[31mred" }, // control byte in the bytes V8 quotes
  "1.0.3": { status: 200, body: JSON.stringify({ schema_version: "1.1", paths: [] }) }, // fine
};

let s3: ReturnType<typeof Bun.serve>;
let db: Database;
let logged: string[];
let originalError: typeof console.error;

beforeAll(() => {
  s3 = Bun.serve({
    port: 0,
    fetch(req) {
      const key = decodeURIComponent(new URL(req.url).pathname.slice(1));
      const match = /^nm000133\/version\/v([^/]+)-summary\.json$/.exec(key);
      const answer = match ? SUMMARY_ANSWERS[match[1]] : undefined;
      if (!answer) return new Response(null, { status: 404 });
      return new Response(answer.body ?? null, { status: answer.status });
    },
  });
});
afterAll(() => s3.stop(true));

beforeEach(() => {
  db = freshDb();
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox)
     VALUES (?, ?, 1, 'active', 'public', 0)`,
  ).run(DATASET, DATASET);
  for (const [i, version] of Object.keys(SUMMARY_ANSWERS).entries()) {
    db.prepare(
      `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
       VALUES (?, ?, ?, 'ezid', ?)`,
    ).run(DATASET, version, `10.5072/FK2${DATASET}${version}`, `2026-03-0${i + 1} 12:00:00`);
  }
  logged = [];
  originalError = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
});

afterEach(() => {
  console.error = originalError;
});

function env(): Bindings {
  return {
    DB: realD1(db),
    ENVIRONMENT: "test",
    DATA_BASE_URL: "https://data.nemar.org",
    S3_ENDPOINT_URL: `http://localhost:${s3.port}`,
    S3_BUCKET: "nemar",
    AWS_REGION: "us-east-2",
    AWS_ACCESS_KEY_ID: "AKIATEST",
    AWS_SECRET_ACCESS_KEY: "secret",
  } as Bindings;
}

async function getBundle(version: string): Promise<{
  res: Response;
  body: { complete: boolean; summary: { ok: boolean; data?: unknown; error?: string } };
}> {
  const hono = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  hono.route("/", dataRoutes);
  const res = await hono.request(
    `https://data.nemar.org/${DATASET}/page-bundle.json?v=${version}`,
    {},
    env(),
  );
  expect(res.status).toBe(200);
  return { res, body: await res.json() };
}

const backfillLines = () => logged.filter((l) => l.includes("backfill-needed"));

describe("#627: page-bundle.json backfill-needed signal", () => {
  test("a 404 for a published version's summary logs reason=summary_missing", async () => {
    const { body } = await getBundle("1.0.0");
    expect(body.complete).toBe(false);
    expect(backfillLines()).toEqual([
      `[page-bundle] backfill-needed dataset=${DATASET} version=1.0.0 reason=summary_missing`,
    ]);
  });

  test("a failed summary read logs reason=summary_unreadable, and the bundle stays uncached", async () => {
    const { res, body } = await getBundle("1.0.1");
    expect(body.complete).toBe(false);
    expect(body.summary.ok).toBe(false);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(backfillLines()).toEqual([
      `[page-bundle] backfill-needed dataset=${DATASET} version=1.0.1 reason=summary_unreadable`,
    ]);
  });

  test("an unparseable summary keeps only its own log line, no backfill signal", async () => {
    const { body } = await getBundle("1.0.2");
    expect(body.complete).toBe(false);
    expect(body.summary.ok).toBe(false);
    expect(backfillLines()).toEqual([]);
    expect(logged.some((l) => l.includes("summary.json is not valid JSON"))).toBe(true);
  });

  test("a readable summary logs no backfill signal and the bundle keeps its public shape", async () => {
    const { body } = await getBundle("1.0.3");
    expect(backfillLines()).toEqual([]);
    expect(body.summary.ok).toBe(true);
    expect(Object.keys(body).sort()).toEqual(
      [
        "catalog_row",
        "complete",
        "dataset_id",
        "enrichment_degraded",
        "landing",
        "metadata",
        "pipeline_degraded",
        "served_at",
        "summary",
        "version",
      ].sort(),
    );
  });

  test("a summary that parses to null is corrupt, never summary_missing", async () => {
    const { body } = await getBundle("1.0.4");
    expect(body.complete).toBe(false);
    expect(body.summary.ok).toBe(false);
    expect(body.summary.error).toContain("not a JSON object");
    expect(backfillLines()).toEqual([]);
  });

  test("a control byte in the unparseable bytes reaches neither the log nor the served error", async () => {
    const { body } = await getBundle("1.0.5");
    expect(body.summary.ok).toBe(false);
    expect(body.summary.error).toContain("not valid JSON");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
    const hasControl = /[\u0000-\u001f\u007f-\u009f]/;
    expect(body.summary.error).not.toMatch(hasControl);
    expect(logged.filter((l) => l.includes("not valid JSON")).some((l) => hasControl.test(l))).toBe(
      false,
    );
  });
});
