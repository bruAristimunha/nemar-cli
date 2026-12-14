-- A signal recipe's job bound is sized from its dataset (derivative-store-direct, card SIG1c; ADR 0176 decision 11;
-- ADR 0175, amendment of 2026-12-10).
--
-- `compute_pipeline_stamps.signal_bytes`: for a job of a recipe that writes derivative signals, on the Zarr input,
-- the `int16` level-0 bytes of its dataset's EEG stores, before compression (the sum of `n_channels * n_samples * 2`
-- over the serving index's EEG stores), read at dispatch from the same index the job's memory is sized from
-- (ADR 0163). The job's byte bound is the policy's `resultLimits.maxJobBytes` plus this: the outputs route refuses
-- a job over it `results_too_large`, and a runner that states its free disk is handed only a job within it.
-- NULL for every other stamp: a recipe that writes no signals, the archive input, an index that does not state
-- every store's size, and every stamp that exists when this lands.
--
-- On the stamp, never on `compute_jobs`, whose columns are frozen. The dataset's part is kept and the policy's is
-- read when the bound is used, so an owner's change of the policy reaches every job alike.
--
-- Not 0200: that number is left to card D3, which runs in parallel, so the two files do not collide.
--
-- ADDITIVE AND NULLABLE. One column with a named CHECK (a whole number of bytes, zero or more), no index, no
-- trigger, no table. No trigger of the table names it.

ALTER TABLE compute_pipeline_stamps ADD COLUMN signal_bytes INTEGER
  CONSTRAINT compute_pipeline_stamps_signal_bytes CHECK (
    signal_bytes IS NULL OR (typeof(signal_bytes) = 'integer' AND signal_bytes >= 0));
