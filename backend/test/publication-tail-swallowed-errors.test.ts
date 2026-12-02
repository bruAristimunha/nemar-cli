/**
 * The two swallowed errors in the publication tail jobs leave a trace (#1472).
 *
 * Both paths stay non-fatal and neither changes who is treated as anonymous:
 * a failed `hadAnonymousRequest` lookup still answers "no prior request", and a
 * failed audit-log write still returns the admin warning. What was missing was
 * any record that they happened, so these tests assert on the structured log
 * line (dataset id and error) and, for the lookup, that the line distinguishes
 * a failed lookup from a dataset that never asked for the blind.
 *
 * Real engine: `bun:sqlite` with every migration behind `realD1`, the real
 * `stampZarrRequeue` and `completeConcealedEraVersionDois`. The fault is injected
 * by a D1 wrapper that throws ahead of one statement; nothing else is replaced.
 * No EZID, GitHub or mail call is reachable on these paths.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PRIOR_ANONYMOUS_REQUEST_SQL } from "../src/services/anonymity";
import {
  completeConcealedEraVersionDois,
  stampZarrRequeue,
} from "../src/services/publication-orchestrator";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1, wrapD1 } from "./helpers/d1";

const DATASET_ID = "nm099812";
const LOOKUP_EVENT = "prior_anonymous_request_lookup_failed";
const AUDIT_EVENT = "concealed_era_version_doi_audit_write_failed";
const ZARR_AUDIT_EVENT = "zarr_requeue_audit_write_failed";

let db: Database;
const realConsole = { warn: console.warn, error: console.error };
let warned: string[];
let errored: string[];

beforeEach(() => {
  db = freshDb();
  warned = [];
  errored = [];
  console.warn = (...args: unknown[]) => {
    warned.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errored.push(args.map(String).join(" "));
  };
  db.prepare(
    `INSERT INTO users (id, username, email, github_username, status)
     VALUES (1, 'alice', 'alice@nemar.org', 'alice', 'approved')`,
  ).run();
});

afterEach(() => {
  console.warn = realConsole.warn;
  console.error = realConsole.error;
  db.close();
});

function seedPublished(opts: { anonymousRequest: boolean; conceptDoi?: string | null }): void {
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, owner_user_id, status, visibility, is_sandbox,
                           github_repo, anonymous, concept_doi, first_published_at)
     VALUES (?, 'A sufficiently descriptive dataset title', 1, 'active', 'public', 0, ?, 0, ?, datetime('now'))`,
  ).run(DATASET_ID, `nemarDatasets/${DATASET_ID}`, opts.conceptDoi ?? null);
  db.prepare(
    `INSERT INTO publication_requests (dataset_id, status, requested_by, anonymous)
     VALUES (?, 'published', 1, ?)`,
  ).run(DATASET_ID, opts.anonymousRequest ? 1 : 0);
  // A concealed-era version, so the completion path has work that would be reported.
  db.prepare(
    `INSERT INTO dataset_versions (dataset_id, version, doi, provider, created_at)
     VALUES (?, '1.0.0', '10.5072/fk2nm099812.v1.0.0', 'ezid', '2026-01-01 00:00:00')`,
  ).run(DATASET_ID);
}

/** Throws ahead of every statement `fails(sql)` selects, as a transient D1 error would. */
function failing(fails: (sql: string) => boolean, message: string): D1Database {
  return wrapD1(realD1(db), (sql) => {
    if (fails(sql)) throw new Error(message);
  });
}

function lines(all: string[], event: string): Record<string, unknown>[] {
  return all
    .filter((l) => l.includes(`"event":"${event}"`))
    .map((l) => JSON.parse(l.slice(l.indexOf("{"))) as Record<string, unknown>);
}

function bindings(d1: D1Database): Bindings {
  return { DB: d1, ENVIRONMENT: "test" } as unknown as Bindings;
}

const isLookup = (sql: string) => sql === PRIOR_ANONYMOUS_REQUEST_SQL;
const isAuditWrite = (sql: string) => sql.includes("INSERT INTO audit_log");

describe("hadAnonymousRequest records a failed lookup", () => {
  test("stampZarrRequeue: a failed lookup is logged with the dataset id and error, and stays non-fatal", async () => {
    seedPublished({ anonymousRequest: true });
    const d1 = failing(isLookup, "D1_ERROR: network connection lost");

    const warning = await stampZarrRequeue(d1, DATASET_ID, false);

    // Non-fatal, and unchanged: no stamp is written, no warning is returned.
    expect(warning).toBeUndefined();
    const stamp = db
      .query<{ v: string | null }, [string]>(
        "SELECT json_extract(sweep_stamps, '$.zarr_requeue_at') AS v FROM datasets WHERE dataset_id = ?",
      )
      .get(DATASET_ID);
    expect(stamp?.v ?? null).toBeNull();
    // And it left a trace.
    const logged = lines(warned, LOOKUP_EVENT);
    expect(logged).toHaveLength(1);
    expect(logged[0].dataset_id).toBe(DATASET_ID);
    expect(String(logged[0].error)).toContain("network connection lost");
  });

  test("completeConcealedEraVersionDois: a failed lookup is logged and the job stays non-fatal", async () => {
    seedPublished({ anonymousRequest: true });
    const d1 = failing(isLookup, "D1_ERROR: network connection lost");

    const warning = await completeConcealedEraVersionDois(bindings(d1), d1, DATASET_ID, false);

    expect(warning).toBeUndefined();
    const logged = lines(warned, LOOKUP_EVENT);
    expect(logged).toHaveLength(1);
    expect(logged[0].dataset_id).toBe(DATASET_ID);
    expect(String(logged[0].error)).toContain("network connection lost");
  });

  test("a dataset that never asked for the blind is NOT logged as a failed lookup", async () => {
    // The distinction the issue asks for: "no request" and "lookup failed" must
    // not look alike in the log.
    seedPublished({ anonymousRequest: false });
    const d1 = realD1(db);

    await stampZarrRequeue(d1, DATASET_ID, false);
    await completeConcealedEraVersionDois(bindings(d1), d1, DATASET_ID, false);

    expect(lines(warned, LOOKUP_EVENT)).toHaveLength(0);
    expect(warned.filter((l) => l.includes(LOOKUP_EVENT))).toHaveLength(0);
  });
});

describe("concealedEraVersionWarning records a failed audit-log write", () => {
  test("the warning is still returned, and the lost audit row is logged", async () => {
    // No concept DOI: the job reports and returns before any registrar call.
    seedPublished({ anonymousRequest: true, conceptDoi: null });
    const d1 = failing(isAuditWrite, "D1_ERROR: audit_log unavailable");

    const warning = await completeConcealedEraVersionDois(bindings(d1), d1, DATASET_ID, false);

    // Non-fatal: the admin still gets the warning.
    expect(warning).toMatch(/no concept DOI/);
    expect(warning).toMatch(/RESERVED/);
    // The audit row did not land, which is the outage being simulated.
    const rows = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log").get();
    expect(rows?.n).toBe(0);
    // But the incident is recorded in the Worker log.
    const logged = lines(errored, AUDIT_EVENT);
    expect(logged).toHaveLength(1);
    expect(logged[0].dataset_id).toBe(DATASET_ID);
    expect(String(logged[0].error)).toContain("audit_log unavailable");
    expect(JSON.stringify(logged[0].problems)).toMatch(/no concept DOI/);
  });

  test("a working audit log writes its row and logs no loss", async () => {
    seedPublished({ anonymousRequest: true, conceptDoi: null });
    const d1 = realD1(db);

    const warning = await completeConcealedEraVersionDois(bindings(d1), d1, DATASET_ID, false);

    expect(warning).toMatch(/no concept DOI/);
    const rows = db.query<{ action: string }, []>("SELECT action FROM audit_log").all();
    expect(rows.map((r) => r.action)).toEqual(["concealed_era_version_doi_incomplete"]);
    expect(lines(errored, AUDIT_EVENT)).toHaveLength(0);
  });
});

describe("stampZarrRequeue records a failed audit-log write", () => {
  const isStamp = (sql: string) => sql.includes("zarr_requeue_at");

  test("the warning is still returned, and the lost audit row is logged", async () => {
    seedPublished({ anonymousRequest: true });
    const d1 = failing((sql) => isStamp(sql) || isAuditWrite(sql), "D1_ERROR: database is locked");

    const warning = await stampZarrRequeue(d1, DATASET_ID, false);

    // Non-fatal: the admin still gets the warning.
    expect(warning).toContain(DATASET_ID);
    expect(warning).toContain("database is locked");
    const rows = db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM audit_log").get();
    expect(rows?.n).toBe(0);
    // The lost audit row is recorded in the Worker log.
    const logged = lines(errored, ZARR_AUDIT_EVENT);
    expect(logged).toHaveLength(1);
    expect(logged[0].dataset_id).toBe(DATASET_ID);
    expect(String(logged[0].error)).toContain("database is locked");
  });

  test("a working audit log writes its row and logs no loss", async () => {
    seedPublished({ anonymousRequest: true });
    const d1 = failing(isStamp, "D1_ERROR: database is locked");

    const warning = await stampZarrRequeue(d1, DATASET_ID, false);

    expect(warning).toContain("database is locked");
    const rows = db.query<{ action: string }, []>("SELECT action FROM audit_log").all();
    expect(rows.map((r) => r.action)).toEqual(["zarr_requeue_request_failed"]);
    expect(lines(errored, ZARR_AUDIT_EVENT)).toHaveLength(0);
  });
});
