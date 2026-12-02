-- An administrator's rerun of a pipeline tuple (ADR 0118, amendment of 2026-11-30).
--
-- THE DEFAULT IS UNCHANGED. Every ordinary claim (the daily dispatcher, a run over the eligible datasets, an
-- administrator's run of one dataset without `rerun`) writes `rerun_of = 0`, and the live index refuses it while
-- the tuple holds a `dispatched` or `succeeded` stamp with `rerun_of = 0`: one live or succeeded stamp per tuple,
-- as 0117 and 0141 said.
--
-- WHAT A RERUN IS. An administrator's run of one named dataset with `rerun` claims the tuple with `rerun_of` set
-- to the id of the tuple's NEWEST `succeeded` stamp (0 when it has none, which makes it an ordinary claim). So
-- the rerun's key in the live index differs from the succeeded stamp it follows, and the claim is not refused by
-- a finished run. It IS refused by a live one: a `dispatched` stamp of the tuple was claimed when the same stamp
-- was the newest success (nothing else of the tuple can succeed while it is live), so it holds the same key, and
-- two jobs never race on one tuple's derivatives.
--
-- WHY THE DEFAULT STILL HOLDS AFTER A RERUN. A rerun stamp names a succeeded stamp of its tuple, which names
-- another or is itself `rerun_of = 0`; stamps never leave `succeeded`, and only the dataset cascade deletes
-- them (all of the dataset's at once). So a tuple that holds any live or succeeded stamp holds one with
-- `rerun_of = 0`, and an ordinary claim is still refused. A rerun stamp whose success is rewritten into
-- another tuple (its record names another version or engine) has its `rerun_of` set to 0 by the success
-- statement, so it meets that tuple as a rewritten ordinary stamp does: it becomes the tuple's success, or ends
-- `tuple_already_stamped` when the tuple already holds a live or succeeded stamp.
--
-- Every CHECK is named and every term is TRUE or FALSE, never NULL (as 0117 requires). No foreign key: the
-- column is a stamp id of the same table, kept as a plain integer like `stamp_id` elsewhere.

ALTER TABLE compute_pipeline_stamps ADD COLUMN rerun_of INTEGER NOT NULL DEFAULT 0
  CONSTRAINT compute_pipeline_stamps_rerun_of CHECK (typeof(rerun_of) = 'integer' AND rerun_of >= 0);

DROP INDEX compute_pipeline_stamps_live;

-- THE RULE: one live or succeeded stamp per tuple, input and rerun key. A query that relies on it states the
-- same predicate.
CREATE UNIQUE INDEX compute_pipeline_stamps_live
  ON compute_pipeline_stamps (dataset_id, version, recipe, recipe_version, engine, input, rerun_of)
  WHERE state IN ('dispatched', 'succeeded');

-- WHICH DERIVATIVE A DUPLICATE READS. A stamp the derivative store skips as `duplicate_key` (a rerun that read what
-- an earlier run read, or any second stamp of a key) has no derivative of its own; its run's quality page and views
-- read the derivative that holds its key. The skip now records that derivative's stamp, `held_by`, when it is
-- written, because the key cannot be rebuilt from the stamp: two derivatives of one tuple and input digest can
-- differ in the serving index a run of the archive was handed. A skip written before this migration keeps
-- `held_by` NULL (its key was not recorded, so its holder cannot be derived exactly) and reads as not keyed.
ALTER TABLE compute_derivative_skips ADD COLUMN held_by INTEGER
  CONSTRAINT compute_derivative_skips_held_by CHECK (
    held_by IS NULL OR (typeof(held_by) = 'integer' AND held_by >= 1 AND word = 'duplicate_key'));
