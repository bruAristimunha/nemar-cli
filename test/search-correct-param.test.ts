/**
 * `GET /datasets/search?correct=0` (issue #2132): search the words as typed.
 *
 * Driven through the real registered route over the 160-dataset real-catalog sample, so a
 * handler that never read the parameter, or an analysis that corrected anyway, fails here.
 * The bindings for the semantic tier are absent: the lexical leg answers.
 */

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { registerCatalogRoutes } from "../backend/src/routes/datasets/catalog";
import { analyzeQuery } from "../backend/src/services/search-query";
import type { Bindings, Variables } from "../backend/src/types/bindings";
import { freshDb, realD1 } from "../backend/test/helpers/d1";
import { seedCatalogSample } from "../backend/test/helpers/search-catalog";

function sample() {
  const db = freshDb();
  seedCatalogSample(db);
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  registerCatalogRoutes(app);
  const d1 = realD1(db);
  const get = async (qs: string) => {
    const res = await app.request(`/search?${qs}`, {}, {
      DB: d1,
      ENVIRONMENT: "development",
    } as Bindings);
    expect(res.status).toBe(200);
    return (await res.json()) as {
      corrected_query?: string;
      results: { id: string }[];
      count: number;
    };
  };
  return { d1, get };
}

describe("correct=0 on GET /datasets/search", () => {
  test("without it a typo is corrected and reported", async () => {
    const { get } = sample();
    const body = await get("q=bilinugual%20performance%20study");
    expect(body.corrected_query).toBe("bilingual performance study");
    expect(body.results.map((r) => r.id)).toContain("nm000241");
  });

  test("with it the words are searched as typed and nothing is reported", async () => {
    const { get } = sample();
    const typed = await get("q=bilinugual%20performance%20study&correct=0");
    expect(typed.corrected_query).toBeUndefined();
    expect("corrected_query" in typed).toBe(false);
    // The typo word matches nothing, so nm000241 (the bilingual dataset) is not reached through it.
    expect(typed.results.map((r) => r.id)).not.toContain("nm000241");
  });

  test("a single misspelled word is not replaced either", async () => {
    const { get } = sample();
    expect((await get("q=sleeep")).corrected_query).toBe("sleep");
    const typed = await get("q=sleeep&correct=0");
    expect(typed.corrected_query).toBeUndefined();
  });

  test("any other value keeps today's behavior", async () => {
    const { get } = sample();
    for (const v of ["1", "", "false", "yes"]) {
      expect((await get(`q=sleeep&correct=${v}`)).corrected_query).toBe("sleep");
    }
  });

  test("a correctly spelled query is the same with and without it", async () => {
    const { get } = sample();
    const a = await get("q=bilingual%20performance%20study");
    const b = await get("q=bilingual%20performance%20study&correct=0");
    expect(b.results.map((r) => r.id)).toEqual(a.results.map((r) => r.id));
    expect(b.count).toBe(a.count);
  });
});

describe("analyzeQuery with correct: false", () => {
  test("keeps the typed words and leaves the rest of the analysis alone", async () => {
    const { d1 } = sample();
    const on = await analyzeQuery(d1, "the bilinugual sleep");
    const off = await analyzeQuery(d1, "the bilinugual sleep", { correct: false });
    expect(on.correctedQuery).toBe("the bilingual sleep");
    expect(off.correctedQuery).toBeUndefined();
    expect(off.content).toEqual(["bilinugual", "sleep"]);
    expect(off.semanticQuery).toBe("the bilinugual sleep");
    expect(off.isPhrase).toBe(true);
  });
});
