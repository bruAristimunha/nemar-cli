/**
 * Does NEMAR's own BIDS validation gate a dataset's publication (ADR 0179)?
 *
 * The owner's rule of 2026-12-11: an OpenNeuro mirror passes or skips BIDS validation. OpenNeuro
 * validated the snapshot upstream, so the result of the mirror repository's own
 * `bids-validation.yml` run (failed, pending, in progress, never run) and a readiness check that
 * could not run at all never block a mirror's publication request, never re-block it in a sweep,
 * and are not applied as the approval's `ci_check`. An infrastructure failure (the GitHub Actions
 * billing block observed on 2026-12-11 Pacific time, 2026-12-12 UTC, stopped every run in the
 * private dataset repositories) must not strand a mirror.
 *
 * Only that gate. The identifier screen, the import job's data check (ADR 0156, ADR 0164), the
 * submission gate an anonymous request still meets, and every other gate stand. Depositor (`nm`)
 * datasets and exemplars are gated as before.
 *
 * The one predicate the request route, the daily blocked-request sweep, the release sweep and the
 * approval's `ci_check` ask, so they cannot disagree. Pure: the caller hands it the row it read.
 */

import { OPENNEURO_MIRROR_ID_RE } from "../../../shared/content-recovery-report.js";

/**
 * True when the dataset's BIDS validation run gates its publication: every dataset but an
 * OpenNeuro mirror. A mirror is the `on` band AND `source = 'openneuro'`, as `isMirrorDataset`
 * reads it (ADR 0164): the two name the same set, and a row that disagrees with its id keeps the
 * gate, so the relaxation can never reach a depositor's dataset by its id alone.
 */
export function bidsValidationGatesPublication(dataset: {
  dataset_id: string;
  source: string | null;
}): boolean {
  return !(OPENNEURO_MIRROR_ID_RE.test(dataset.dataset_id) && dataset.source === "openneuro");
}
