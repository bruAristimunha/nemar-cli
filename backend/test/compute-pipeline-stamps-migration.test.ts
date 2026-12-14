/**
 * Migrations 0117_compute_pipeline_stamps.sql (epic #2005 phase A6, #2011; ADR 0118) and
 * 0141_compute_pipeline_stamps_input.sql (portable compute, card Q0b; plan D12 and D14), on two engines:
 * bun:sqlite and Miniflare's D1, the implementation `wrangler --local` runs. bun:sqlite is more
 * permissive than the SQLite D1 ships, so a CHECK or an index proven only on the first is not proven.
 *
 * What is pinned: the states in the file are the shared words; every CHECK refuses its violating row by
 * name and accepts its valid one; the live index lets exactly one `dispatched` or `succeeded` row hold a
 * tuple (and input) while a `failed` or `refused` row never blocks a retry; attempt numbers of a tuple are
 * distinct; a failed or refused stamp always says why and the other two never carry a word; a success has
 * its job and a refusal has none; no column is named for a person; and the files' GLOB patterns are within
 * D1's 50 characters. The second migration: the input column and the three fields of what a run read, each
 * CHECK refusing its bad values; a `bids` and a `zarr` stamp of one dataset version coexist and two of the
 * same input do not; and a database that holds rows when the migration lands (a `nemar-floor-zarr` stamp, a
 * `nemar-floor` stamp of the same dataset version, a hold, a failed history) ends with them renamed and
 * their other columns untouched.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import {
  PIPELINE_LIVE_STAMP_STATES,
  PIPELINE_STAMP_STATES,
  RECIPE_INPUTS,
} from "../../shared/compute-recipes";
import {
  CLAIM_STAMP_SQL,
  HOLD_TUPLE_SQL,
  RERUN_CLAIM_STAMP_SQL,
  SUCCEED_STAMP_SQL,
  TUPLE_HELD_SQL,
} from "../src/services/compute-pipeline";
import { type Engine, enginesForFile } from "./helpers/compute-engines";
import {
  MIGRATIONS_DIR,
  applyMigrations,
  migrationCall,
  migrationFiles,
} from "./helpers/miniflare-d1";
import { keepMiniflareForFile, selectOne, startMiniflare } from "./helpers/miniflare-lifecycle";

const FILE = "0117_compute_pipeline_stamps.sql";
const SQL = readFileSync(join(MIGRATIONS_DIR, FILE), "utf-8");
const INPUT_FILE = "0141_compute_pipeline_stamps_input.sql";
const INPUT_SQL = readFileSync(join(MIGRATIONS_DIR, INPUT_FILE), "utf-8");
const RERUN_FILE = "0169_compute_pipeline_stamps_rerun.sql";
const RERUN_SQL = readFileSync(join(MIGRATIONS_DIR, RERUN_FILE), "utf-8");

type Row = Record<string, unknown>;

let seq = 100;
const next = () => ++seq;
const jobId = () => `job_${next().toString(16).padStart(24, "0")}`;

const ENGINES = enginesForFile();

function onEveryEngine(name: string, body: (e: Engine) => Promise<void>) {
  test(name, async () => {
    expect(ENGINES).toHaveLength(2);
    for (const e of ENGINES) {
      try {
        await body(e);
      } catch (err) {
        throw new Error(`${e.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
}

/** A valid `dispatched` row of a tuple of its own (each case makes its own dataset id). */
function stamp(over: Row = {}): Row {
  return {
    dataset_id: `nm${String(next()).padStart(6, "0")}`,
    version: "v1.0.0",
    recipe: "nemar-floor",
    recipe_version: "1.0.0",
    engine: "eegprep@0.5.0",
    attempt: 1,
    ...over,
  };
}

async function insertStamp(e: Engine, row: Row): Promise<string | null> {
  const cols = Object.keys(row);
  return e.run(
    `INSERT INTO compute_pipeline_stamps (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    ...cols.map((c) => row[c]),
  );
}

const NAMED = (name: string) => new RegExp(`CHECK constraint failed: ${name}\\b`);
const UNIQUE = /UNIQUE constraint failed/;

describe("the file says the shared words", () => {
  test("the states are PIPELINE_STAMP_STATES, in its order", () => {
    const m = /CONSTRAINT compute_pipeline_stamps_state CHECK \(\s*state IN\s*\(([^)]*)\)/.exec(
      SQL,
    );
    expect([...(m?.[1] ?? "").matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])).toEqual([
      ...PIPELINE_STAMP_STATES,
    ]);
  });

  test("the live index holds exactly the live states", () => {
    const m = /compute_pipeline_stamps_live[\s\S]*?WHERE state IN \(([^)]*)\)/.exec(SQL);
    expect([...(m?.[1] ?? "").matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])).toEqual([
      ...PIPELINE_LIVE_STAMP_STATES,
    ]);
  });

  test("no GLOB pattern is longer than D1 takes (50 characters)", () => {
    for (const text of [SQL, INPUT_SQL]) {
      const patterns = [...text.matchAll(/GLOB\s+'([^']*)'/g)].map((m) => m[1] as string);
      expect(patterns.length).toBeGreaterThan(3);
      for (const p of patterns) expect([p, p.length <= 50]).toEqual([p, true]);
    }
  });

  test("the table has no foreign key and nothing cascades into it", () => {
    for (const text of [SQL, INPUT_SQL]) {
      expect(text).not.toMatch(/REFERENCES/i);
      expect(text).not.toMatch(/ON DELETE/i);
    }
  });

  test("the inputs in the file are RECIPE_INPUTS, in its order", () => {
    const m = /CONSTRAINT compute_pipeline_stamps_input CHECK \(input IN \(([^)]*)\)\)/.exec(
      INPUT_SQL,
    );
    expect([...(m?.[1] ?? "").matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])).toEqual([
      ...RECIPE_INPUTS,
    ]);
  });

  test("the recreated live index holds exactly the live states and names the input after the engine", () => {
    const m =
      /CREATE UNIQUE INDEX compute_pipeline_stamps_live\s+ON compute_pipeline_stamps \(([^)]*)\)\s+WHERE state IN \(([^)]*)\)/.exec(
        INPUT_SQL,
      );
    expect([...(m?.[2] ?? "").matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])).toEqual([
      ...PIPELINE_LIVE_STAMP_STATES,
    ]);
    expect((m?.[1] ?? "").split(",").map((c) => c.trim())).toEqual([
      "dataset_id",
      "version",
      "recipe",
      "recipe_version",
      "engine",
      "input",
    ]);
    const a =
      /CREATE UNIQUE INDEX compute_pipeline_stamps_attempt\s+ON compute_pipeline_stamps \(([^)]*)\)/.exec(
        INPUT_SQL,
      );
    expect((a?.[1] ?? "").split(",").map((c) => c.trim())).toEqual([
      "dataset_id",
      "version",
      "recipe",
      "recipe_version",
      "engine",
      "input",
      "attempt",
    ]);
  });

  test("the old name keeps its rows: the migration sets input on them and never renames a stamp (MUTATION: rename them to nemar-floor)", () => {
    const updates = [...INPUT_SQL.matchAll(/^UPDATE compute_pipeline_stamps[^;]*;/gm)].map(
      (m) => m[0],
    );
    expect(updates).toEqual([
      "UPDATE compute_pipeline_stamps SET input = 'zarr' WHERE recipe = 'nemar-floor-zarr';",
    ]);
    expect(INPUT_SQL).not.toMatch(/SET\s+recipe\s*=/);
  });

  test("the old indexes are dropped and the new ones created after the update", () => {
    const at = (needle: string) => INPUT_SQL.indexOf(needle);
    expect(at("DROP INDEX compute_pipeline_stamps_live")).toBeGreaterThan(-1);
    expect(at("DROP INDEX compute_pipeline_stamps_attempt")).toBeGreaterThan(-1);
    const update = at("UPDATE compute_pipeline_stamps SET input = 'zarr'");
    expect(update).toBeGreaterThan(at("DROP INDEX compute_pipeline_stamps_live"));
    expect(update).toBeGreaterThan(at("DROP INDEX compute_pipeline_stamps_attempt"));
    expect(at("CREATE UNIQUE INDEX compute_pipeline_stamps_live")).toBeGreaterThan(update);
    expect(at("CREATE UNIQUE INDEX compute_pipeline_stamps_attempt")).toBeGreaterThan(update);
  });
});

describe("the table", () => {
  onEveryEngine("the tuple alone is a valid row, with the defaults the design names", async (e) => {
    const row = stamp();
    expect(await insertStamp(e, row)).toBeNull();
    const [got] = await e.all<Row>(
      "SELECT * FROM compute_pipeline_stamps WHERE dataset_id = ?",
      row.dataset_id,
    );
    expect(got).toMatchObject({
      state: "dispatched",
      job_id: null,
      refusal_code: null,
      attempt: 1,
      input: "bids",
      reader: null,
      input_engine: null,
      input_digest: null,
    });
    expect(String(got?.created_at)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(String(got?.updated_at)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  onEveryEngine("each tuple column is checked by shape and refuses what it is not", async (e) => {
    const cases: Array<[string, string, unknown[]]> = [
      [
        "compute_pipeline_stamps_dataset",
        "dataset_id",
        ["", "nm00001", "NM000001", "nm00000a", "nm0000011"],
      ],
      ["compute_pipeline_stamps_version", "version", ["", "v 1", "v1/0", "x".repeat(65)]],
      [
        "compute_pipeline_stamps_recipe",
        "recipe",
        ["", "Nemar-Floor", "nemar_floor", "x".repeat(65)],
      ],
      ["compute_pipeline_stamps_recipe_version", "recipe_version", ["", "1 0", "1/0"]],
      ["compute_pipeline_stamps_engine", "engine", ["", "eegprep 0.5", "eeg/prep", "x".repeat(65)]],
    ];
    for (const [name, column, values] of cases) {
      for (const value of values) {
        expect([column, value, await insertStamp(e, stamp({ [column]: value }))]).toEqual([
          column,
          value,
          expect.stringMatching(NAMED(name)),
        ]);
      }
    }
    // The engine takes an `@`, the version does not.
    expect(await insertStamp(e, stamp({ engine: "eegprep@0.5.0" }))).toBeNull();
    expect(await insertStamp(e, stamp({ version: "v1@0" }))).toMatch(
      NAMED("compute_pipeline_stamps_version"),
    );
  });

  onEveryEngine("the input is bids or zarr, and nothing else", async (e) => {
    for (const input of ["", "BIDS", "parquet", "bids ", "zarr1", 1]) {
      expect([input, await insertStamp(e, stamp({ input }))]).toEqual([
        input,
        expect.stringMatching(NAMED("compute_pipeline_stamps_input")),
      ]);
    }
    for (const input of RECIPE_INPUTS) {
      expect([input, await insertStamp(e, stamp({ input }))]).toEqual([input, null]);
    }
    // NOT NULL, with the default the existing rows took.
    expect(await insertStamp(e, stamp({ input: null }))).toMatch(/NOT NULL constraint failed/);
  });

  onEveryEngine(
    "what a run read is checked by shape: the reader and the engine, and the input digest",
    async (e) => {
      const sha = `sha256:${"0123456789abcdef".repeat(4)}`;
      const git = `git:${"0123456789abcdef0123456789abcdef01234567"}`;
      const words: Array<[string, string, unknown[], unknown[]]> = [
        [
          "compute_pipeline_stamps_reader",
          "reader",
          ["", "x".repeat(129), "eegprep lean", "a/b", "é", "a\nb"],
          ["eegprep-lean@0.3.1+0123456789abcdef0123456789abcdef01234567", "x".repeat(128), "a"],
        ],
        [
          "compute_pipeline_stamps_input_engine",
          "input_engine",
          ["", "x".repeat(129), "0.4 2", "0/4", "é"],
          ["0.4.2", "zarr-python@3.1.0", "x".repeat(128)],
        ],
        [
          "compute_pipeline_stamps_input_digest",
          "input_digest",
          [
            "",
            sha.toUpperCase(),
            sha.slice(1),
            `${sha}0`,
            `sha256:${"g".repeat(64)}`,
            `sha256:${"A".repeat(64)}`,
            `sha512:${"a".repeat(64)}`,
            git.slice(1),
            `${git}0`,
            `git:${"G".repeat(40)}`,
            `git:${"A".repeat(40)}`,
            `GIT:${"a".repeat(40)}`,
            `sha256:${"a".repeat(40)}`,
            `git:${"a".repeat(64)}`,
            "0123456789abcdef".repeat(4),
          ],
          [sha, git],
        ],
      ];
      for (const [name, column, bad, good] of words) {
        for (const value of bad) {
          expect([column, value, await insertStamp(e, stamp({ [column]: value }))]).toEqual([
            column,
            value,
            expect.stringMatching(NAMED(name)),
          ]);
        }
        for (const value of good) {
          expect([column, value, await insertStamp(e, stamp({ [column]: value }))]).toEqual([
            column,
            value,
            null,
          ]);
        }
        // Absent is allowed: a stamp that has not succeeded, or whose record did not say.
        expect(await insertStamp(e, stamp({ [column]: null }))).toBeNull();
      }
    },
  );

  onEveryEngine("the attempt is a whole number from 1", async (e) => {
    for (const attempt of [0, -1, 1.5, "x", 1_000_001]) {
      expect([attempt, await insertStamp(e, stamp({ attempt }))]).toEqual([
        attempt,
        expect.stringMatching(NAMED("compute_pipeline_stamps_attempt")),
      ]);
    }
  });

  onEveryEngine("the state is one of the four words", async (e) => {
    for (const state of ["done", "SUCCEEDED", "", "queued"]) {
      expect([state, await insertStamp(e, stamp({ state }))]).toEqual([
        state,
        expect.stringMatching(NAMED("compute_pipeline_stamps_state")),
      ]);
    }
  });

  onEveryEngine("the job id is job_ and 24 lowercase hex digits, or none", async (e) => {
    for (const job_id of [
      "",
      "job_",
      `job_${"a".repeat(23)}`,
      `JOB_${"a".repeat(24)}`,
      `job_${"g".repeat(24)}`,
    ]) {
      expect([job_id, await insertStamp(e, stamp({ job_id }))]).toEqual([
        job_id,
        expect.stringMatching(NAMED("compute_pipeline_stamps_job")),
      ]);
    }
    expect(await insertStamp(e, stamp({ job_id: jobId() }))).toBeNull();
  });

  onEveryEngine("the word is a fixed word: lowercase, digits and underscore", async (e) => {
    for (const refusal_code of ["", "Bad Word", "a-b", "a.b", "x".repeat(65), "é"]) {
      expect([
        refusal_code,
        await insertStamp(e, stamp({ state: "failed", refusal_code })),
      ]).toEqual([refusal_code, expect.stringMatching(NAMED("compute_pipeline_stamps_word"))]);
    }
  });

  onEveryEngine("a failed or refused stamp says why, and no other carries a word", async (e) => {
    const named = expect.stringMatching(NAMED("compute_pipeline_stamps_word_iff"));
    expect(await insertStamp(e, stamp({ state: "failed" }))).toEqual(named);
    expect(await insertStamp(e, stamp({ state: "refused" }))).toEqual(named);
    expect(await insertStamp(e, stamp({ state: "dispatched", refusal_code: "oops" }))).toEqual(
      named,
    );
    expect(
      await insertStamp(e, stamp({ state: "succeeded", job_id: jobId(), refusal_code: "oops" })),
    ).toEqual(named);
    expect(await insertStamp(e, stamp({ state: "failed", refusal_code: "no_job" }))).toBeNull();
    expect(
      await insertStamp(e, stamp({ state: "refused", refusal_code: "insufficient_balance" })),
    ).toBeNull();
  });

  onEveryEngine("a success has its job, and a refusal has none", async (e) => {
    expect(await insertStamp(e, stamp({ state: "succeeded" }))).toMatch(
      NAMED("compute_pipeline_stamps_succeeded_has_job"),
    );
    expect(await insertStamp(e, stamp({ state: "succeeded", job_id: jobId() }))).toBeNull();
    expect(
      await insertStamp(e, stamp({ state: "refused", refusal_code: "suspended", job_id: jobId() })),
    ).toMatch(NAMED("compute_pipeline_stamps_refused_has_no_job"));
    // A failed stamp may have a job (the job failed) or none (the claim was never followed).
    expect(
      await insertStamp(
        e,
        stamp({ state: "failed", refusal_code: "tapis_error", job_id: jobId() }),
      ),
    ).toBeNull();
  });
});

describe("the rule: one live or succeeded stamp per tuple", () => {
  onEveryEngine("a second dispatched or succeeded row for a tuple is refused", async (e) => {
    const t = stamp();
    expect(await insertStamp(e, t)).toBeNull();
    expect(await insertStamp(e, { ...t, attempt: 2 })).toMatch(UNIQUE);
    expect(await insertStamp(e, { ...t, attempt: 3, state: "succeeded", job_id: jobId() })).toMatch(
      UNIQUE,
    );
  });

  onEveryEngine(
    "a failed or refused attempt never blocks a retry, and history stays",
    async (e) => {
      const t = stamp();
      expect(await insertStamp(e, { ...t, state: "failed", refusal_code: "no_job" })).toBeNull();
      expect(
        await insertStamp(e, { ...t, attempt: 2, state: "refused", refusal_code: "suspended" }),
      ).toBeNull();
      expect(await insertStamp(e, { ...t, attempt: 3 })).toBeNull();
      expect(
        (await e.all("SELECT 1 FROM compute_pipeline_stamps WHERE dataset_id = ?", t.dataset_id))
          .length,
      ).toBe(3);
      // Succeeded holds the tuple as well.
      const u = stamp();
      expect(await insertStamp(e, { ...u, state: "succeeded", job_id: jobId() })).toBeNull();
      expect(await insertStamp(e, { ...u, attempt: 2 })).toMatch(UNIQUE);
    },
  );

  onEveryEngine("the rule is per tuple: any one column differing is another tuple", async (e) => {
    const t = stamp();
    expect(await insertStamp(e, t)).toBeNull();
    for (const over of [
      { version: "v1.0.1" },
      { recipe: "nemar-ica" },
      { recipe_version: "1.0.1" },
      { engine: "eegprep@0.6.0" },
      { input: "zarr" },
    ]) {
      expect([over, await insertStamp(e, { ...t, ...over })]).toEqual([over, null]);
    }
  });

  onEveryEngine(
    "a bids and a zarr stamp of one dataset version coexist, and two of one input do not (MUTATION: leave input out of the live index)",
    async (e) => {
      const t = stamp();
      expect(await insertStamp(e, { ...t, input: "bids" })).toBeNull();
      expect(await insertStamp(e, { ...t, input: "zarr" })).toBeNull();
      expect(await insertStamp(e, { ...t, input: "zarr", attempt: 2 })).toMatch(UNIQUE);
      expect(await insertStamp(e, { ...t, input: "bids", attempt: 2 })).toMatch(UNIQUE);
      expect(
        await insertStamp(e, {
          ...t,
          input: "zarr",
          attempt: 3,
          state: "succeeded",
          job_id: jobId(),
        }),
      ).toMatch(UNIQUE);
      // A failed attempt of either never blocks it, and a succeeded one blocks only its own input.
      expect(
        await insertStamp(e, {
          ...t,
          input: "zarr",
          attempt: 2,
          state: "failed",
          refusal_code: "x",
        }),
      ).toBeNull();
      const u = stamp();
      expect(
        await insertStamp(e, { ...u, input: "bids", state: "succeeded", job_id: jobId() }),
      ).toBeNull();
      expect(await insertStamp(e, { ...u, input: "zarr" })).toBeNull();
      expect(await insertStamp(e, { ...u, input: "bids", attempt: 2 })).toMatch(UNIQUE);
    },
  );

  onEveryEngine("an attempt number is used once per tuple and input", async (e) => {
    const t = stamp();
    expect(
      await insertStamp(e, { ...t, input: "bids", state: "failed", refusal_code: "no_job" }),
    ).toBeNull();
    // The other input starts at 1 too: its attempts are its own.
    expect(
      await insertStamp(e, { ...t, input: "zarr", state: "failed", refusal_code: "no_job" }),
    ).toBeNull();
    expect(
      await insertStamp(e, { ...t, input: "zarr", state: "failed", refusal_code: "no_job" }),
    ).toMatch(UNIQUE);
  });

  onEveryEngine("an attempt number of a tuple is used once, whatever became of it", async (e) => {
    const t = stamp();
    expect(await insertStamp(e, { ...t, state: "failed", refusal_code: "no_job" })).toBeNull();
    expect(await insertStamp(e, { ...t, state: "failed", refusal_code: "no_job" })).toMatch(UNIQUE);
  });

  onEveryEngine(
    "a stamp moving to succeeded meets the live index like an insert does",
    async (e) => {
      const t = stamp();
      expect(await insertStamp(e, { ...t, state: "succeeded", job_id: jobId() })).toBeNull();
      expect(
        await insertStamp(e, { ...t, attempt: 2, state: "failed", refusal_code: "x" }),
      ).toBeNull();
      expect(
        await e.run(
          "UPDATE compute_pipeline_stamps SET state = 'dispatched', refusal_code = NULL WHERE dataset_id = ? AND attempt = 2",
          t.dataset_id,
        ),
      ).toMatch(UNIQUE);
    },
  );

  onEveryEngine("the open stamps are served by a partial index", async (e) => {
    const plan = await e.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT id FROM compute_pipeline_stamps WHERE state = 'dispatched' ORDER BY updated_at LIMIT 10",
    );
    expect(plan.map((p) => p.detail).join("\n")).toContain("compute_pipeline_stamps_open");
    const partial = await e.all<{ name: string; partial: number }>(
      "SELECT name, partial FROM pragma_index_list('compute_pipeline_stamps') WHERE name IN ('compute_pipeline_stamps_open', 'compute_pipeline_stamps_live', 'compute_pipeline_stamps_job')",
    );
    expect(partial.map((p) => p.partial)).toEqual([1, 1, 1]);
  });

  onEveryEngine("no column is named for a person", async (e) => {
    const cols = (
      await e.all<{ name: string }>("SELECT name FROM pragma_table_info('compute_pipeline_stamps')")
    ).map((c) => c.name);
    expect(cols.sort()).toEqual(
      [
        "attempt",
        "created_at",
        "dataset_id",
        "engine",
        "id",
        "input",
        "input_digest",
        "input_engine",
        "job_id",
        "parent_key",
        "product_signed_until",
        "product_swept_at",
        "reader",
        "recipe",
        "recipe_version",
        "refusal_code",
        "rerun_of",
        "state",
        "updated_at",
        "version",
        // Migration 0197 (ADR 0177): the run, the derivative skip and the quality summary of the stamp.
        "checkpoint",
        "write_id",
        "reported_at",
        "reports",
        "reconciled_at",
        "outcome",
        "disagreement",
        "declared",
        "link",
        "quality_record_sha256",
        "derivative_skip",
        "derivative_skip_at",
        "derivative_held_by",
        "quality_entry",
        // Migration 0201 (card SIG1c): a signal recipe's job keeps its dataset's EEG stores as int16 bytes.
        "signal_bytes",
      ].sort(),
    );
    for (const c of cols) expect(c).not.toMatch(/name|email|orcid|country|affiliation|user/i);
  });
});

// --- A database that holds rows when the migration lands -------------------------------------------------

/**
 * Both engines with every migration BEFORE 0141 applied, so a case can write rows the way the Worker wrote them
 * before inputs existed and then run the migration file as D1 would: bun:sqlite from the file's text,
 * Miniflare's D1 through the same call the other migrations reach it by.
 */
interface Pre extends Engine {
  /** Apply the migration under test (0141 by default) to this engine; the error text when it was refused. */
  migrate(): Promise<string | null>;
}

/**
 * One instance for the file, with a database per call of `preMigrationEngines`: each call migrates
 * the next database, so no call sees another call's rows, and a replacement is still one per file.
 */
const DB_COUNT = 8;
let nextDatabase = 0;
const kept = keepMiniflareForFile({
  start: () =>
    startMiniflare(
      () =>
        new Miniflare({
          modules: true,
          script: "export default { fetch() { return new Response(null, { status: 204 }); } };",
          compatibilityDate: "2024-12-01",
          d1Databases: Array.from({ length: DB_COUNT }, (_, i) => `DB${i + 1}`),
        }),
    ),
  probe: async ({ mf }) => selectOne(await mf.getD1Database("DB1")),
});

async function preMigrationEngines(
  file = INPUT_FILE,
  migration = INPUT_SQL,
): Promise<{ engines: Pre[]; dispose(): Promise<void> }> {
  const before = migrationFiles().filter((f) => f < file);
  const db = new Database(":memory:");
  for (const f of before) db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf-8"));
  nextDatabase += 1;
  if (nextDatabase > DB_COUNT) throw new Error("raise DB_COUNT");
  const d1 = await kept.current.mf.getD1Database(`DB${nextDatabase}`);
  await applyMigrations(d1, before);
  const engines: Pre[] = [
    {
      name: "bun:sqlite",
      d1: undefined as never,
      async run(sql, ...binds) {
        try {
          db.prepare(sql).run(...(binds as never[]));
          return null;
        } catch (err) {
          return String(err);
        }
      },
      async all<T>(sql: string, ...binds: unknown[]) {
        return db.prepare(sql).all(...(binds as never[])) as T[];
      },
      async migrate() {
        try {
          db.exec(migration);
          return null;
        } catch (err) {
          return String(err);
        }
      },
    },
    {
      name: "Miniflare D1",
      d1,
      async run(sql, ...binds) {
        try {
          await d1
            .prepare(sql)
            .bind(...binds)
            .run();
          return null;
        } catch (err) {
          return String(err);
        }
      },
      async all<T>(sql: string, ...binds: unknown[]) {
        return (
          await d1
            .prepare(sql)
            .bind(...binds)
            .all<T>()
        ).results;
      },
      async migrate() {
        try {
          await d1.prepare(migrationCall(migration)).run();
          return null;
        } catch (err) {
          return String(err);
        }
      },
    },
  ];
  return {
    engines,
    async dispose() {
      db.close();
    },
  };
}

describe("migration 0141 over rows that exist", () => {
  const ROW_JOB = (n: number) => `job_${n.toString(16).padStart(24, "0")}`;
  const D = "nm000104";
  const base = (over: Row) => ({
    dataset_id: D,
    version: "v1.0.0",
    recipe: "nemar-floor",
    recipe_version: "1.0.0",
    engine: "eegprep@0.5.0",
    attempt: 1,
    ...over,
  });
  /** What the Worker wrote before inputs: no input, reader, engine or digest column. */
  const before: Row[] = [
    // The Zarr transition name, live: a runner job in flight.
    base({ recipe: "nemar-floor-zarr", state: "dispatched", job_id: ROW_JOB(1) }),
    // The same dataset version, recipe version and engine under the BIDS recipe, succeeded.
    base({ recipe: "nemar-floor", state: "succeeded", job_id: ROW_JOB(2) }),
    // Failed history of the Zarr name: attempt numbers 2 and 3 of its tuple.
    base({ recipe: "nemar-floor-zarr", attempt: 2, state: "failed", refusal_code: "no_job" }),
    base({ recipe: "nemar-floor-zarr", attempt: 3, state: "refused", refusal_code: "suspended" }),
    // A hold the Zarr name had (a result named another tuple): it holds the old name and nothing else.
    base({
      dataset_id: "nm000105",
      recipe: "nemar-floor-zarr",
      state: "failed",
      job_id: ROW_JOB(3),
      refusal_code: "tuple_mismatch",
    }),
    // A recipe the migration does not touch.
    base({ dataset_id: "nm000106", recipe: "nemar-ica", state: "dispatched", job_id: ROW_JOB(4) }),
    // A demo-era success under the Zarr name: it must not occupy the live slot of a nemar-floor Zarr run.
    base({
      dataset_id: "nm000108",
      recipe: "nemar-floor-zarr",
      state: "succeeded",
      job_id: ROW_JOB(6),
    }),
  ];

  let started: Awaited<ReturnType<typeof preMigrationEngines>>;
  beforeEach(async () => {
    started = await preMigrationEngines();
  }, 60_000);
  afterEach(async () => {
    await started?.dispose();
  }, 30_000);

  const insert = (e: Engine, row: Row) => {
    const cols = Object.keys(row);
    return e.run(
      `INSERT INTO compute_pipeline_stamps (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      ...cols.map((c) => row[c]),
    );
  };

  async function seed(e: Engine) {
    for (const row of before) expect(await insert(e, row)).toBeNull();
  }

  test("a pre-migration nemar-floor-zarr row keeps its name and gets input zarr, every other column untouched (MUTATION: drop the UPDATE, or rename the rows)", async () => {
    expect(started.engines).toHaveLength(2);
    for (const e of started.engines) {
      try {
        await seed(e);
        const readAll = () => e.all<Row>("SELECT * FROM compute_pipeline_stamps ORDER BY id");
        const was = await readAll();
        expect(was).toHaveLength(before.length);
        expect(was.every((r) => !("input" in r))).toBe(true);

        // The migration lands over those rows.
        expect(await e.migrate()).toBeNull();

        const now = await readAll();
        expect(now).toHaveLength(was.length);
        expect(now.map((r) => [r.recipe, r.input])).toEqual([
          ["nemar-floor-zarr", "zarr"],
          ["nemar-floor", "bids"],
          ["nemar-floor-zarr", "zarr"],
          ["nemar-floor-zarr", "zarr"],
          ["nemar-floor-zarr", "zarr"],
          ["nemar-ica", "bids"],
          ["nemar-floor-zarr", "zarr"],
        ]);
        // Nothing else moved, the recipe name included: ids, tuples, attempts, states, jobs, words and both
        // timestamps are as they were, and the new columns are empty (nothing had said what it read).
        for (const [i, row] of now.entries()) {
          const old = was[i] as Row;
          for (const c of Object.keys(old)) expect([i, c, row[c]]).toEqual([i, c, old[c]]);
          expect([row.reader, row.input_engine, row.input_digest]).toEqual([null, null, null]);
        }

        // The recreated indexes hold the rule: the succeeded BIDS stamp of nm000104 refuses a second BIDS
        // stamp of its tuple, and attempt numbers of one tuple and input are distinct.
        const t = base({});
        expect(await insert(e, { ...t, input: "bids", attempt: 9 })).toMatch(UNIQUE);
        expect(
          await insert(e, { ...t, input: "bids", attempt: 1, state: "failed", refusal_code: "x" }),
        ).toMatch(UNIQUE);
        // The old name's own tuple is held by its own live stamp, per input.
        const old = { ...t, recipe: "nemar-floor-zarr", input: "zarr" };
        expect(await insert(e, { ...old, attempt: 9 })).toMatch(UNIQUE);
        expect(await insert(e, { ...old, attempt: 3, state: "failed", refusal_code: "x" })).toMatch(
          UNIQUE,
        );
        expect(
          await insert(e, { ...old, attempt: 4, state: "failed", refusal_code: "x" }),
        ).toBeNull();
      } catch (err) {
        throw new Error(`${e.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });

  test("an old nemar-floor-zarr stamp, live or succeeded, does not block a nemar-floor zarr claim (MUTATION: rename the rows)", async () => {
    for (const e of started.engines) {
      await seed(e);
      expect(await e.migrate()).toBeNull();
      // nm000104 holds a LIVE old-name stamp and a succeeded BIDS stamp; nm000108 a succeeded old-name one.
      for (const [dataset, attempt] of [
        [D, 1],
        ["nm000108", 1],
      ] as const) {
        const claim = base({ dataset_id: dataset, input: "zarr", attempt, state: "dispatched" });
        expect([e.name, dataset, await insert(e, claim)]).toEqual([e.name, dataset, null]);
        // ... and now the live slot of that nemar-floor zarr tuple is taken, as it must be.
        expect(await insert(e, { ...claim, attempt: 2 })).toMatch(UNIQUE);
      }
    }
  });

  test("a hold under the old name holds the old name only: nemar-floor is not held on either input, through the Worker's own statements", async () => {
    for (const e of started.engines) {
      await seed(e);
      expect(await e.migrate()).toBeNull();
      const asked = async (recipe: string, input: string) =>
        (await e.all(TUPLE_HELD_SQL, recipe, "1.0.0", "eegprep@0.5.0", input)).length;
      // The row is still there, under the name it was written with, and the registry cannot ask for that name.
      expect([e.name, await asked("nemar-floor-zarr", "zarr")]).toEqual([e.name, 1]);
      expect([
        e.name,
        await asked("nemar-floor", "zarr"),
        await asked("nemar-floor", "bids"),
      ]).toEqual([e.name, 0, 0]);
      // A new hold is written for the claimed input, with the input's own next attempt number.
      const none = await e.run(
        HOLD_TUPLE_SQL,
        "nm000107",
        "v1.0.0",
        "nemar-floor",
        "1.0.0",
        "eegprep@0.5.0",
        ROW_JOB(5),
        "bids",
      );
      expect([e.name, none]).toEqual([e.name, null]);
      expect([
        e.name,
        await asked("nemar-floor", "bids"),
        await asked("nemar-floor", "zarr"),
      ]).toEqual([e.name, 1, 0]);
    }
  });
});

describe("migration 0169: an administrator's rerun (ADR 0118, amendment of 2026-11-30)", () => {
  test("the live index keeps the live states and puts rerun_of last in its key", () => {
    const m =
      /CREATE UNIQUE INDEX compute_pipeline_stamps_live\s+ON compute_pipeline_stamps \(([^)]*)\)\s+WHERE state IN \(([^)]*)\)/.exec(
        RERUN_SQL,
      );
    expect([...(m?.[2] ?? "").matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1])).toEqual([
      ...PIPELINE_LIVE_STAMP_STATES,
    ]);
    expect((m?.[1] ?? "").split(",").map((c) => c.trim())).toEqual([
      "dataset_id",
      "version",
      "recipe",
      "recipe_version",
      "engine",
      "input",
      "rerun_of",
    ]);
    expect(RERUN_SQL).not.toMatch(/REFERENCES/i);
  });

  onEveryEngine("rerun_of is a whole number from 0, and 0 by default", async (e) => {
    const row = stamp();
    expect(await insertStamp(e, row)).toBeNull();
    const [got] = await e.all<Row>(
      "SELECT rerun_of FROM compute_pipeline_stamps WHERE dataset_id = ?",
      row.dataset_id,
    );
    expect(got?.rerun_of).toBe(0);
    // A text "1" is stored as the integer 1 (the column's affinity), so it is not a case here.
    for (const bad of [-1, 1.5, "x"]) {
      expect([bad, await insertStamp(e, stamp({ rerun_of: bad }))]).toEqual([
        bad,
        expect.stringMatching(NAMED("compute_pipeline_stamps_rerun_of")),
      ]);
    }
  });

  onEveryEngine(
    "through the Worker's statements: a rerun passes a success and meets a live stamp, and an ordinary claim meets both (MUTATION: leave rerun_of out of the live index)",
    async (e) => {
      const dataset = `nm${String(next()).padStart(6, "0")}`;
      const tuple = [dataset, "v1.0.0", "nemar-floor", "1.0.0", "eegprep@0.5.0", "bids"] as const;
      const rows = () =>
        e.all<{ id: number; attempt: number; state: string; rerun_of: number }>(
          "SELECT id, attempt, state, rerun_of FROM compute_pipeline_stamps WHERE dataset_id = ? ORDER BY id",
          dataset,
        );
      const succeed = async (id: number) => {
        expect(
          await e.run("UPDATE compute_pipeline_stamps SET job_id = ? WHERE id = ?", jobId(), id),
        ).toBeNull();
        expect(
          await e.run(SUCCEED_STAMP_SQL, id, "1.0.0", "eegprep@0.5.0", null, null, null),
        ).toBeNull();
      };

      // A rerun of a tuple that never succeeded is an ordinary claim.
      expect(await e.run(RERUN_CLAIM_STAMP_SQL, ...tuple)).toBeNull();
      const first = (await rows())[0]?.id as number;
      expect(await e.run(CLAIM_STAMP_SQL, ...tuple)).toMatch(UNIQUE);
      await succeed(first);

      expect(await e.run(CLAIM_STAMP_SQL, ...tuple)).toMatch(UNIQUE);
      expect(await e.run(RERUN_CLAIM_STAMP_SQL, ...tuple)).toBeNull();
      // The rerun is live: another rerun and an ordinary claim both meet it.
      expect(await e.run(RERUN_CLAIM_STAMP_SQL, ...tuple)).toMatch(UNIQUE);
      expect(await e.run(CLAIM_STAMP_SQL, ...tuple)).toMatch(UNIQUE);
      const second = (await rows())[1]?.id as number;
      await succeed(second);
      expect(await e.run(CLAIM_STAMP_SQL, ...tuple)).toMatch(UNIQUE);
      expect(await e.run(RERUN_CLAIM_STAMP_SQL, ...tuple)).toBeNull();

      expect((await rows()).map((r) => [r.attempt, r.state, r.rerun_of])).toEqual([
        [1, "succeeded", 0],
        [2, "succeeded", first],
        [3, "dispatched", second],
      ]);
    },
  );
});

describe("migration 0169 over rows that exist", () => {
  const ROW_JOB = (n: number) => `job_${(0x900 + n).toString(16).padStart(24, "0")}`;
  const tuple = (dataset: string) => ({
    dataset_id: dataset,
    version: "v1.0.0",
    recipe: "nemar-floor",
    recipe_version: "1.0.0",
    engine: "eegprep@0.5.0",
    input: "bids",
  });
  /** What the Worker wrote under 0168: a live run, a success, failed history and a hold. */
  const before: Row[] = [
    { ...tuple("nm000201"), attempt: 1, state: "dispatched", job_id: ROW_JOB(1) },
    { ...tuple("nm000202"), attempt: 1, state: "failed", refusal_code: "launch_failed" },
    { ...tuple("nm000202"), attempt: 2, state: "succeeded", job_id: ROW_JOB(2) },
    {
      ...tuple("nm000203"),
      attempt: 1,
      state: "failed",
      job_id: ROW_JOB(3),
      refusal_code: "tuple_mismatch",
    },
    { ...tuple("nm000203"), attempt: 2, state: "refused", refusal_code: "source_commit_deferred" },
  ];

  let started: Awaited<ReturnType<typeof preMigrationEngines>>;
  // Per test, like the block above: a describe's beforeAll runs before the file's beforeEach, so it
  // would read the instance before the helper's probe has replaced a dead one.
  beforeEach(async () => {
    started = await preMigrationEngines(RERUN_FILE, RERUN_SQL);
  }, 60_000);
  afterEach(async () => {
    await started?.dispose();
  }, 30_000);

  test("every row gets rerun_of 0 and keeps its columns, every skip gets no holder, the live index is rebuilt with rerun_of, and an ordinary claim is still refused on the succeeded and the live tuple (MUTATION: leave the old index in place)", async () => {
    expect(started.engines).toHaveLength(2);
    for (const e of started.engines) {
      try {
        for (const row of before) {
          const cols = Object.keys(row);
          expect(
            await e.run(
              `INSERT INTO compute_pipeline_stamps (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
              ...cols.map((c) => row[c]),
            ),
          ).toBeNull();
        }
        // A skip the derivative store wrote under 0168: a stamp and its word, no holder.
        expect(
          await e.run(
            "INSERT INTO compute_derivative_skips (stamp_id, word) VALUES (?, 'duplicate_key'), (?, 'key_invalid')",
            9001,
            9002,
          ),
        ).toBeNull();
        const readAll = () => e.all<Row>("SELECT * FROM compute_pipeline_stamps ORDER BY id");
        const was = await readAll();
        expect(was.every((r) => !("rerun_of" in r))).toBe(true);

        expect(await e.migrate()).toBeNull();

        // The skips keep their words and get no holder: theirs cannot be derived, so they read as not keyed.
        expect(
          await e.all(
            "SELECT stamp_id, word, held_by FROM compute_derivative_skips WHERE stamp_id IN (9001, 9002) ORDER BY stamp_id",
          ),
        ).toEqual([
          { stamp_id: 9001, word: "duplicate_key", held_by: null },
          { stamp_id: 9002, word: "key_invalid", held_by: null },
        ]);
        // A holder is a stamp id, and only a duplicate has one.
        const skip = (id: number, word: string, heldBy: unknown) =>
          e.run(
            "INSERT INTO compute_derivative_skips (stamp_id, word, held_by) VALUES (?, ?, ?)",
            id,
            word,
            heldBy,
          );
        expect(await skip(9003, "duplicate_key", 7)).toBeNull();
        for (const [id, word, heldBy] of [
          [9004, "key_invalid", 7],
          [9005, "duplicate_key", 0],
          [9006, "duplicate_key", 1.5],
        ] as const) {
          expect([word, heldBy, await skip(id, word, heldBy)]).toEqual([
            word,
            heldBy,
            expect.stringMatching(NAMED("compute_derivative_skips_held_by")),
          ]);
        }

        const now = await readAll();
        expect(now.map((r) => r.rerun_of)).toEqual(before.map(() => 0));
        expect(now.map(({ rerun_of: _, ...rest }) => rest)).toEqual(was);
        const cols = await e.all<{ name: string }>(
          "SELECT name FROM pragma_index_info('compute_pipeline_stamps_live') ORDER BY seqno",
        );
        expect(cols.map((c) => c.name)).toEqual([
          "dataset_id",
          "version",
          "recipe",
          "recipe_version",
          "engine",
          "input",
          "rerun_of",
        ]);

        const bind = (d: string) => Object.values(tuple(d));
        // The live run and the success still refuse an ordinary claim; a rerun passes only the success.
        expect(await e.run(CLAIM_STAMP_SQL, ...bind("nm000201"))).toMatch(UNIQUE);
        expect(await e.run(CLAIM_STAMP_SQL, ...bind("nm000202"))).toMatch(UNIQUE);
        expect(await e.run(RERUN_CLAIM_STAMP_SQL, ...bind("nm000201"))).toMatch(UNIQUE);
        expect(await e.run(RERUN_CLAIM_STAMP_SQL, ...bind("nm000202"))).toBeNull();
        // The held tuple's failed and refused rows block nothing, as before.
        expect(await e.run(CLAIM_STAMP_SQL, ...bind("nm000203"))).toBeNull();
        const succeeded = now.find((r) => r.state === "succeeded")?.id;
        expect(
          await e.all(
            "SELECT attempt, rerun_of FROM compute_pipeline_stamps WHERE dataset_id = 'nm000202' AND state = 'dispatched'",
          ),
        ).toEqual([{ attempt: 3, rerun_of: succeeded }]);
      } catch (err) {
        throw new Error(`${e.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
});
