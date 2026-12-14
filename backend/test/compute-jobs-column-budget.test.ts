/**
 * The `compute_jobs` column budget (ADR 0177; nemar-cli #3038, plan derivative-store-direct card SCHEMA).
 *
 * `compute_jobs` is the one job record for every source and executor (ADR 0118 decision 2, ADR 0121), and it holds
 * 83 of the 100 columns D1 allows a table; local SQLite allows 2000, so no local run reproduces the cap, which
 * fails a migration only when it is applied. The owner froze the table at its current count: a new executor- or
 * run-specific fact goes on a 1:1 side table keyed by `job_id`, or, for one of NEMAR's pipeline runs, on
 * `compute_pipeline_stamps`. The exact pin is the tripwire, as `datasets-column-budget.test.ts` is for `datasets`:
 * a migration that adds a column fails here, in CI, and only a change that edits this file (and says why in its
 * ADR) moves the pin.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { freshDb } from "./helpers/d1";

/** The frozen count: `compute_jobs` after every migration up to 0197. */
const FROZEN = 83;

let db: Database;

beforeAll(() => {
  db = freshDb();
});

const columns = () =>
  (db.query("SELECT COUNT(*) AS n FROM pragma_table_info('compute_jobs')").get() as { n: number })
    .n;

describe("compute_jobs column budget", () => {
  test(`exactly ${FROZEN} columns after all migrations: the table is frozen`, () => {
    const n = columns();
    if (n !== FROZEN) {
      throw new Error(
        `compute_jobs has ${n} columns; the owner froze it at ${FROZEN} (ADR 0177, nemar-cli #3038, card SCHEMA). Put a new executor- or run-specific fact on a 1:1 side table keyed by job_id, or on compute_pipeline_stamps for a pipeline run, not on compute_jobs.`,
      );
    }
    expect(n).toBe(FROZEN);
  });

  test("stays under the 97-column ceiling (D1 hard cap is 100)", () => {
    expect(columns()).toBeLessThanOrEqual(97);
  });
});
