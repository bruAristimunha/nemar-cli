/**
 * Migration 0165_license_evidence_before_request.sql (ADR 0139, decision 7, amendment of
 * 2026-11-28) on Miniflare's D1, the implementation `wrangler --local` runs: bun:sqlite is more
 * permissive than the SQLite D1 ships, so a CHECK or an index proven only there is not proven.
 *
 * What is pinned: `publication_requests.closed_outcome` holds NULL or `license_evidence_needed`
 * and nothing else, and reads NULL on a request that existed before; `license_permissions` takes a
 * permission recorded with no request (request 0) for two datasets, and two with different sources
 * for one request, and still refuses the same permission twice.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Miniflare } from "miniflare";
import { applyMigrations, migrationFiles } from "./helpers/miniflare-d1";

const FILE = "0165_license_evidence_before_request.sql";

let mf: Miniflare;
let d1: Awaited<ReturnType<Miniflare["getD1Database"]>>;

/** Null when the statement ran, else the error's text. */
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
  await applyMigrations(
    d1,
    migrationFiles().filter((f) => f < FILE),
  );
  // A request on record before the migration, and the account that made it.
  await d1
    .prepare(
      "INSERT INTO users (id, username, email, password_hash, status, role) VALUES (1, 'u', 'u@example.org', 'x', 'approved', 'member')",
    )
    .run();
  await d1
    .prepare(
      "INSERT INTO publication_requests (id, dataset_id, requested_by, status) VALUES (1, 'nm000901', 1, 'denied')",
    )
    .run();
  await applyMigrations(
    d1,
    migrationFiles().filter((f) => f >= FILE),
  );
});

afterAll(async () => {
  await mf.dispose();
});

const permission = (dataset: string, request: number, sources: string) =>
  refusal(
    `INSERT INTO license_permissions
       (dataset_id, request_id, outcome, target_license, source_ids, ticket_id, evidence, recorded_by)
     VALUES (?, ?, 'needs_permission', 'cc-by', ?, 1, 'x', 1)`,
    dataset,
    request,
    sources,
  );

describe("0165 on D1", () => {
  test("closed_outcome reads NULL on an earlier request and holds only its one word", async () => {
    const row = await d1
      .prepare("SELECT closed_outcome FROM publication_requests WHERE id = 1")
      .first<{ closed_outcome: string | null }>();
    expect(row?.closed_outcome).toBeNull();
    expect(
      await refusal(
        "UPDATE publication_requests SET closed_outcome = 'license_evidence_needed' WHERE id = 1",
      ),
    ).toBeNull();
    expect(
      await refusal("UPDATE publication_requests SET closed_outcome = 'denied' WHERE id = 1"),
    ).toContain("CHECK");
    expect(
      await refusal("UPDATE publication_requests SET closed_outcome = NULL WHERE id = 1"),
    ).toBeNull();
  });

  test("permissions with no request for two datasets, and other sources for one, are taken; a repeat is not", async () => {
    expect(await permission("nm000901", 0, '["10.5281/zenodo.1"]')).toBeNull();
    expect(await permission("nm000902", 0, '["10.5281/zenodo.1"]')).toBeNull();
    expect(await permission("nm000901", 0, '["10.5281/zenodo.2"]')).toBeNull();
    expect(await permission("nm000901", 0, '["10.5281/zenodo.1"]')).toContain("UNIQUE");
  });
});
