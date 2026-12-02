/**
 * Migration 0166 on Miniflare D1, the engine `wrangler --local` runs (ADR 0139, amendment of
 * 2026-11-28): the claim of an ethics recommendation is the insert of the dataset's row, so a
 * second insert changes nothing, and the CHECKs keep the mail state closed and the issue a URL.
 * bun:sqlite is more lenient than D1, so the statements the service runs are run here.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import {
  ETHICS_CLAIM_SQL,
  ETHICS_CLAIM_STALE_MINUTES,
} from "../src/services/ethics-recommendation";
import { applyMigrations, migrationFiles } from "./helpers/miniflare-d1";

let mf: Miniflare;
let d1: Awaited<ReturnType<Miniflare["getD1Database"]>>;

const CLAIM = ETHICS_CLAIM_SQL;

async function refusal(sql: string, ...binds: unknown[]): Promise<string | null> {
  try {
    await d1
      .prepare(sql)
      .bind(...binds)
      .run();
    return null;
  } catch (err) {
    return String(err);
  }
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response(null); } };",
    compatibilityDate: "2024-12-01",
    d1Databases: ["DB"],
  });
  d1 = await mf.getD1Database("DB");
  await applyMigrations(d1, migrationFiles());
});

afterAll(async () => {
  await mf.dispose();
});

describe("0166 on D1", () => {
  test("the claim is one row per dataset: a second insert changes nothing", async () => {
    const first = await d1.prepare(CLAIM).bind("nm000901", 1).run();
    const second = await d1.prepare(CLAIM).bind("nm000901", 2).run();
    expect(first.meta.changes).toBe(1);
    expect(second.meta.changes).toBe(0);
    const row = await d1
      .prepare("SELECT request_id, claimed_at, mail_state, issue_url FROM ethics_recommendations")
      .first<Record<string, unknown>>();
    expect(row).toMatchObject({ request_id: 1, mail_state: null, issue_url: null });
    expect(typeof row?.claimed_at).toBe("string");
  });

  test("a stale claim that recorded nothing is taken over once; one that recorded anything never is", async () => {
    const stale = `-${ETHICS_CLAIM_STALE_MINUTES + 1} minutes`;
    await d1
      .prepare(
        "INSERT INTO ethics_recommendations (dataset_id, request_id, claimed_at) VALUES ('nm000903', 1, datetime('now', ?))",
      )
      .bind(stale)
      .run();
    const first = await d1.prepare(CLAIM).bind("nm000903", 2).run();
    const second = await d1.prepare(CLAIM).bind("nm000903", 3).run();
    expect([first.meta.changes, second.meta.changes]).toEqual([1, 0]);
    const row = await d1
      .prepare("SELECT request_id FROM ethics_recommendations WHERE dataset_id = 'nm000903'")
      .first<{ request_id: number }>();
    expect(row?.request_id).toBe(2);
    await d1
      .prepare(
        "INSERT INTO ethics_recommendations (dataset_id, request_id, claimed_at, mail_state) VALUES ('nm000904', 1, datetime('now', ?), 'failed')",
      )
      .bind(stale)
      .run();
    expect((await d1.prepare(CLAIM).bind("nm000904", 2).run()).meta.changes).toBe(0);
  });

  test("the mail state is a closed word and the issue an https URL", async () => {
    await d1.prepare(CLAIM).bind("nm000902", 1).run();
    const set =
      "UPDATE ethics_recommendations SET mail_state = ?, issue_url = ? WHERE dataset_id = ?";
    for (const word of ["sent", "failed", "fenced"]) {
      expect(await refusal(set, word, null, "nm000902")).toBeNull();
    }
    expect(await refusal(set, "maybe", null, "nm000902")).toContain("CHECK");
    expect(
      await refusal(set, "sent", "https://github.com/nemarDatasets/nm000902/issues/1", "nm000902"),
    ).toBeNull();
    expect(await refusal(set, "sent", "javascript:alert(1)", "nm000902")).toContain("CHECK");
  });
});
