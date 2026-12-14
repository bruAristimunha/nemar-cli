-- Three tables in a 1:1 relation with the pipeline stamp merge into it (ADR 0177; nemar-cli #3038, plan
-- derivative-store-direct card SCHEMA).
--
-- WHAT THIS IS FOR. `compute_pipeline_progress_runs` (0156, 0160), `compute_quality_documents` (0157) and
-- `compute_derivative_skips` (0143, 0169) each hold at most one row per stamp, keyed by its id, and copy the
-- stamp's `job_id`, `dataset_id` or `recipe` (production showed no disagreement on any copied column). Their
-- columns move onto `compute_pipeline_stamps` under these names, and the copies are not carried:
--  - the run row: `checkpoint`, `write_id`, `reported_at`, `reports`, `reconciled_at`, `outcome`,
--    `disagreement`, `declared`, `link` (its `recipe_version`, written at reconciliation from the stamp's,
--    and its `created_at` are not carried);
--  - the skip log: `derivative_skip` (its word), `derivative_skip_at` (its `decided_at`), `derivative_held_by`;
--  - the quality summary: `quality_record_sha256`, and `quality_entry`, the stamp's last column (its
--    `written_at` is not carried).
-- `reports` and `disagreement` are NULL exactly when the stamp has no run (it never reported and was never
-- reconciled), as a stamp with no run row read before; a stamp with no row in a table keeps NULL in its columns.
-- Each column keeps the CHECK of the column it replaces, under the stamp's names, so a value the old table
-- refused the stamp refuses too.
--
-- THE THREE TABLES STAY until the next release (card SCHEMA2), so a Worker rolled back still finds them.
-- After this file no code of the new Worker reads or writes them.
--
-- THE DEPLOY WINDOW. This file is applied before the new Worker is deployed, and the old and the new Worker run
-- side by side for a while, with runners reporting progress every minute. The triggers below keep each old
-- table EQUAL to the stamp's columns, both ways, until SCHEMA2 drops them: the old Worker writes a run row, a
-- quality summary or a skip and its stamp takes the values in the same statement; the new Worker writes the
-- stamp and the old table takes them. So both Workers read one state, and the guards each one writes under
-- (the run's `write_id`, "not yet reconciled", a summary written once, a skip decided once) hold across
-- the two. Every trigger writes only where a value differs, so a write the other side made already is not
-- made again and no trigger feeds another forever. No trigger writes `updated_at` (the open-stamp and
-- reconcile queues are ordered by it). A stamp's deletion deletes its rows of the three tables, which also
-- ends the leak of skip rows a dataset's deletion left behind.
--
-- D1 counts the rows a trigger writes in a statement's changes, and the old Worker reads a gate as won only on
-- exactly one change: the old Worker reads its won gate as refused (`too_soon`) while these triggers run; nothing
-- it stores is lost. The new Worker reads a gate as won on any change.
--
-- SCHEMA2 drops the triggers on `compute_pipeline_stamps` (`compute_stamp_merge_*`) before or with the tables; a
-- table's own triggers go with it. Dropping the tables first would make every later write of the merged columns
-- fail, and every stamp deletion too (so every dataset deletion), because `compute_stamp_merge_stamp_ad` fires on
-- each stamp deletion and names the dropped tables.
--
-- Every CHECK is named, a numeric column is checked with `typeof(...) = 'integer'`, every term is TRUE or
-- FALSE and never NULL, and every GLOB is at most 50 characters (D1 refuses longer), as 0117 requires. No
-- column names a person, holds a credential or a path outside a run's product. No column on `compute_jobs`.

ALTER TABLE compute_pipeline_stamps ADD COLUMN checkpoint TEXT
  CONSTRAINT compute_pipeline_stamps_checkpoint CHECK (
    checkpoint IS NULL OR (length(checkpoint) BETWEEN 1 AND 32
      AND substr(checkpoint, 1, 1) GLOB '[a-z]' AND checkpoint NOT GLOB '*[^a-z0-9_]*'));

ALTER TABLE compute_pipeline_stamps ADD COLUMN write_id TEXT
  CONSTRAINT compute_pipeline_stamps_write CHECK (
    write_id IS NULL OR (length(write_id) = 32 AND write_id NOT GLOB '*[^0-9a-f]*'));

ALTER TABLE compute_pipeline_stamps ADD COLUMN reported_at TEXT
  CONSTRAINT compute_pipeline_stamps_reported CHECK (
    reported_at IS NULL OR length(reported_at) = 19);

ALTER TABLE compute_pipeline_stamps ADD COLUMN reports INTEGER
  CONSTRAINT compute_pipeline_stamps_reports CHECK (
    reports IS NULL OR (typeof(reports) = 'integer' AND reports >= 0));

ALTER TABLE compute_pipeline_stamps ADD COLUMN reconciled_at TEXT
  CONSTRAINT compute_pipeline_stamps_reconciled CHECK (
    reconciled_at IS NULL OR length(reconciled_at) = 19);

-- A run is reconciled exactly when it has an outcome.
ALTER TABLE compute_pipeline_stamps ADD COLUMN outcome TEXT
  CONSTRAINT compute_pipeline_stamps_outcome CHECK (
    (outcome IS NULL) = (reconciled_at IS NULL)
    AND (outcome IS NULL OR outcome IN ('reconciled', 'table_missing', 'table_unreadable',
      'no_checkpoint_map', 'recipe_unknown')));

-- A stamp has a run exactly when it has both counts.
ALTER TABLE compute_pipeline_stamps ADD COLUMN disagreement INTEGER
  CONSTRAINT compute_pipeline_stamps_disagreement CHECK (
    (disagreement IS NULL) = (reports IS NULL)
    AND (disagreement IS NULL OR (typeof(disagreement) = 'integer' AND disagreement IN (0, 1))));

ALTER TABLE compute_pipeline_stamps ADD COLUMN declared TEXT
  CONSTRAINT compute_pipeline_stamps_declared CHECK (
    declared IS NULL OR (length(declared) BETWEEN 2 AND 512 AND substr(declared, 1, 1) = '['));

ALTER TABLE compute_pipeline_stamps ADD COLUMN link TEXT
  CONSTRAINT compute_pipeline_stamps_link CHECK (
    link IS NULL
    OR (length(link) BETWEEN 2 AND 2048 AND json_valid(link) AND json_type(link) = 'object'));

ALTER TABLE compute_pipeline_stamps ADD COLUMN quality_record_sha256 TEXT
  CONSTRAINT compute_pipeline_stamps_quality_record CHECK (
    quality_record_sha256 IS NULL
    OR (length(quality_record_sha256) = 64 AND quality_record_sha256 NOT GLOB '*[^0-9a-f]*'));

ALTER TABLE compute_pipeline_stamps ADD COLUMN derivative_skip TEXT
  CONSTRAINT compute_pipeline_stamps_derivative_skip CHECK (
    derivative_skip IS NULL OR (length(derivative_skip) BETWEEN 1 AND 64
      AND derivative_skip NOT GLOB '*[^a-z0-9_]*'));

-- A decided skip has its time, and no other stamp has one.
ALTER TABLE compute_pipeline_stamps ADD COLUMN derivative_skip_at TEXT
  CONSTRAINT compute_pipeline_stamps_derivative_skip_at CHECK (
    (derivative_skip_at IS NULL) = (derivative_skip IS NULL)
    AND (derivative_skip_at IS NULL OR length(derivative_skip_at) = 19));

ALTER TABLE compute_pipeline_stamps ADD COLUMN derivative_held_by INTEGER
  CONSTRAINT compute_pipeline_stamps_derivative_held_by CHECK (
    derivative_held_by IS NULL OR (typeof(derivative_held_by) = 'integer' AND derivative_held_by >= 1
      AND derivative_skip IS NOT NULL AND derivative_skip = 'duplicate_key'));

-- The last column. A summary has the digest of its record, and a digest has its summary.
ALTER TABLE compute_pipeline_stamps ADD COLUMN quality_entry TEXT
  CONSTRAINT compute_pipeline_stamps_quality_entry CHECK (
    (quality_entry IS NULL) = (quality_record_sha256 IS NULL)
    AND (quality_entry IS NULL
      OR (length(quality_entry) BETWEEN 2 AND 65536 AND substr(quality_entry, 1, 1) = '{')));

-- THE BACKFILL, one statement per table, matched on the stamp id. A row whose stamp is gone (a skip of a deleted
-- dataset) stays where it is until SCHEMA2 drops its table. The triggers are made after it, so it fires none.
UPDATE compute_pipeline_stamps
   SET checkpoint = r.checkpoint, write_id = r.write_id, reported_at = r.reported_at, reports = r.reports,
       reconciled_at = r.reconciled_at, outcome = r.outcome, disagreement = r.disagreement,
       declared = r.declared, link = r.link
  FROM compute_pipeline_progress_runs r
 WHERE r.stamp_id = compute_pipeline_stamps.id;

UPDATE compute_pipeline_stamps
   SET quality_record_sha256 = q.record_sha256, quality_entry = q.entry
  FROM compute_quality_documents q
 WHERE q.stamp_id = compute_pipeline_stamps.id;

UPDATE compute_pipeline_stamps
   SET derivative_skip = k.word, derivative_skip_at = k.decided_at, derivative_held_by = k.held_by
  FROM compute_derivative_skips k
 WHERE k.stamp_id = compute_pipeline_stamps.id;

-- THE OLD WORKER'S WRITES REACH THE STAMP. A run row it inserts or updates (a report, a reconciliation, a claim of
-- a pending `stored` row) sets the stamp's run columns.
CREATE TRIGGER compute_stamp_merge_run_ai
AFTER INSERT ON compute_pipeline_progress_runs
BEGIN
  UPDATE compute_pipeline_stamps
     SET checkpoint = NEW.checkpoint, write_id = NEW.write_id, reported_at = NEW.reported_at,
         reports = NEW.reports, reconciled_at = NEW.reconciled_at, outcome = NEW.outcome,
         disagreement = NEW.disagreement, declared = NEW.declared, link = NEW.link
   WHERE id = NEW.stamp_id
     AND (checkpoint IS NOT NEW.checkpoint OR write_id IS NOT NEW.write_id
       OR reported_at IS NOT NEW.reported_at OR reports IS NOT NEW.reports
       OR reconciled_at IS NOT NEW.reconciled_at OR outcome IS NOT NEW.outcome
       OR disagreement IS NOT NEW.disagreement OR declared IS NOT NEW.declared OR link IS NOT NEW.link);
END;

CREATE TRIGGER compute_stamp_merge_run_au
AFTER UPDATE ON compute_pipeline_progress_runs
BEGIN
  UPDATE compute_pipeline_stamps
     SET checkpoint = NEW.checkpoint, write_id = NEW.write_id, reported_at = NEW.reported_at,
         reports = NEW.reports, reconciled_at = NEW.reconciled_at, outcome = NEW.outcome,
         disagreement = NEW.disagreement, declared = NEW.declared, link = NEW.link
   WHERE id = NEW.stamp_id
     AND (checkpoint IS NOT NEW.checkpoint OR write_id IS NOT NEW.write_id
       OR reported_at IS NOT NEW.reported_at OR reports IS NOT NEW.reports
       OR reconciled_at IS NOT NEW.reconciled_at OR outcome IS NOT NEW.outcome
       OR disagreement IS NOT NEW.disagreement OR declared IS NOT NEW.declared OR link IS NOT NEW.link);
END;

-- A quality summary it writes (once per stamp) sets the stamp's summary, once.
CREATE TRIGGER compute_stamp_merge_quality_ai
AFTER INSERT ON compute_quality_documents
BEGIN
  UPDATE compute_pipeline_stamps
     SET quality_record_sha256 = NEW.record_sha256, quality_entry = NEW.entry
   WHERE id = NEW.stamp_id AND quality_entry IS NULL;
END;

-- A skip it writes, or repoints after a restore, sets the stamp's skip; a skip row deleted by hand clears it.
CREATE TRIGGER compute_stamp_merge_skip_ai
AFTER INSERT ON compute_derivative_skips
BEGIN
  UPDATE compute_pipeline_stamps
     SET derivative_skip = NEW.word, derivative_skip_at = NEW.decided_at, derivative_held_by = NEW.held_by
   WHERE id = NEW.stamp_id
     AND (derivative_skip IS NOT NEW.word OR derivative_skip_at IS NOT NEW.decided_at
       OR derivative_held_by IS NOT NEW.held_by);
END;

CREATE TRIGGER compute_stamp_merge_skip_au
AFTER UPDATE ON compute_derivative_skips
BEGIN
  UPDATE compute_pipeline_stamps
     SET derivative_skip = NEW.word, derivative_skip_at = NEW.decided_at, derivative_held_by = NEW.held_by
   WHERE id = NEW.stamp_id
     AND (derivative_skip IS NOT NEW.word OR derivative_skip_at IS NOT NEW.decided_at
       OR derivative_held_by IS NOT NEW.held_by);
END;

CREATE TRIGGER compute_stamp_merge_skip_ad
AFTER DELETE ON compute_derivative_skips
BEGIN
  UPDATE compute_pipeline_stamps
     SET derivative_skip = NULL, derivative_skip_at = NULL, derivative_held_by = NULL
   WHERE id = OLD.stamp_id AND derivative_skip IS NOT NULL;
END;

-- THE NEW WORKER'S WRITES REACH THE OLD TABLES. A stamp that has a run (its counts are set) has its run row; the
-- run row's `recipe_version` is the stamp's once the run is reconciled, as the old reconciliation wrote it.
CREATE TRIGGER compute_stamp_merge_run_au_stamp
AFTER UPDATE OF checkpoint, write_id, reported_at, reports, reconciled_at, outcome, disagreement, declared, link
  ON compute_pipeline_stamps
WHEN NEW.reports IS NOT NULL AND NEW.job_id IS NOT NULL
BEGIN
  INSERT INTO compute_pipeline_progress_runs
      (stamp_id, job_id, checkpoint, write_id, reported_at, reports, reconciled_at, outcome, disagreement,
       recipe_version, declared, link)
    VALUES (NEW.id, NEW.job_id, NEW.checkpoint, NEW.write_id, NEW.reported_at, NEW.reports,
      NEW.reconciled_at, NEW.outcome, NEW.disagreement,
      CASE WHEN NEW.reconciled_at IS NULL THEN NULL ELSE NEW.recipe_version END, NEW.declared, NEW.link)
    ON CONFLICT(stamp_id) DO UPDATE SET
      checkpoint = excluded.checkpoint, write_id = excluded.write_id, reported_at = excluded.reported_at,
      reports = excluded.reports, reconciled_at = excluded.reconciled_at, outcome = excluded.outcome,
      disagreement = excluded.disagreement,
      recipe_version = COALESCE(compute_pipeline_progress_runs.recipe_version, excluded.recipe_version),
      declared = excluded.declared, link = excluded.link
     WHERE compute_pipeline_progress_runs.checkpoint IS NOT excluded.checkpoint
       OR compute_pipeline_progress_runs.write_id IS NOT excluded.write_id
       OR compute_pipeline_progress_runs.reported_at IS NOT excluded.reported_at
       OR compute_pipeline_progress_runs.reports IS NOT excluded.reports
       OR compute_pipeline_progress_runs.reconciled_at IS NOT excluded.reconciled_at
       OR compute_pipeline_progress_runs.outcome IS NOT excluded.outcome
       OR compute_pipeline_progress_runs.disagreement IS NOT excluded.disagreement
       OR compute_pipeline_progress_runs.declared IS NOT excluded.declared
       OR compute_pipeline_progress_runs.link IS NOT excluded.link;
END;

-- A summary written on the stamp is written, once, to the old table, with the stamp's dataset and recipe.
CREATE TRIGGER compute_stamp_merge_quality_au_stamp
AFTER UPDATE OF quality_entry, quality_record_sha256 ON compute_pipeline_stamps
WHEN NEW.quality_entry IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO compute_quality_documents (stamp_id, dataset_id, recipe, entry, record_sha256)
    VALUES (NEW.id, NEW.dataset_id, NEW.recipe, NEW.quality_entry, NEW.quality_record_sha256);
END;

-- A skip set or repointed on the stamp is the old table's row; a skip cleared on the stamp deletes it.
CREATE TRIGGER compute_stamp_merge_skip_au_stamp
AFTER UPDATE OF derivative_skip, derivative_skip_at, derivative_held_by ON compute_pipeline_stamps
BEGIN
  INSERT INTO compute_derivative_skips (stamp_id, word, decided_at, held_by)
    SELECT NEW.id, NEW.derivative_skip, NEW.derivative_skip_at, NEW.derivative_held_by
     WHERE NEW.derivative_skip IS NOT NULL
    ON CONFLICT(stamp_id) DO UPDATE SET
      word = excluded.word, decided_at = excluded.decided_at, held_by = excluded.held_by
     WHERE compute_derivative_skips.word IS NOT excluded.word
       OR compute_derivative_skips.decided_at IS NOT excluded.decided_at
       OR compute_derivative_skips.held_by IS NOT excluded.held_by;
  DELETE FROM compute_derivative_skips WHERE stamp_id = NEW.id AND NEW.derivative_skip IS NULL;
END;

-- A stamp deleted (a dataset's deletion, by either Worker) takes its rows of the three tables with it.
CREATE TRIGGER compute_stamp_merge_stamp_ad
AFTER DELETE ON compute_pipeline_stamps
BEGIN
  DELETE FROM compute_pipeline_progress_runs WHERE stamp_id = OLD.id;
  DELETE FROM compute_quality_documents WHERE stamp_id = OLD.id;
  DELETE FROM compute_derivative_skips WHERE stamp_id = OLD.id;
END;
