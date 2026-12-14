/**
 * A pipeline stamp's run, as the tests read and seed it since migration 0197 merged the run row
 * (`compute_pipeline_progress_runs`) into `compute_pipeline_stamps` (ADR 0177). SQL fragments only: every value is
 * written and read through the real tables.
 */

/** A stamp has a run exactly when its `reports` is set (it reported, or it was reconciled). */
export const HAS_RUN = "reports IS NOT NULL";

/** The run's columns under the names the run row had, `stamp_id` included. */
export const RUN_COLUMNS =
  "id AS stamp_id, job_id, checkpoint, write_id, reported_at, reports, reconciled_at, outcome, disagreement, recipe_version, declared, link";

/** The SET list that takes a stamp's run away, as deleting its run row did. */
export const NO_RUN =
  "checkpoint = NULL, write_id = NULL, reported_at = NULL, reports = NULL, reconciled_at = NULL, outcome = NULL, disagreement = NULL, declared = NULL, link = NULL";
