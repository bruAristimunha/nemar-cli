/**
 * Time to publish and availability of the OpenNeuro mirrors (epic #2713, #2717): the shapes of
 * `GET /admin/imports/publish-metrics` and of the public `GET /stats/openneuro-mirror`, declared
 * once for the Worker (`backend/src/services/publish-metrics.ts`, `backend/src/routes/stats.ts`),
 * the CLI (`nemar admin import metrics`) and the website's status card; and the held-import queue,
 * `GET /admin/imports/held` (`nemar admin import held`, ADR 0157).
 *
 * Pure, with no imports. Every figure that can be unknown is `null`, never 0 (ADR 0054).
 */

/** Why a snapshot is still not public 24 hours after its clock started, in the order a person looks. */
export const MISS_CAUSES = [
  "held-for-screen",
  "upstream-inaccessible",
  "mirror-lag",
  "quarantined",
  "not-yet-dispatched",
  "unknown",
] as const;
export type MissCause = (typeof MISS_CAUSES)[number];

/**
 * Why a held OpenNeuro mirror's publication request is held: one named cause per request (ADR
 * 0157). A closed list, stored on the request (`publication_requests.held_cause`, migration 0182)
 * by the server's release and its automatic acknowledgment, and named for a request the release
 * never decides (a blocked or importer-held one) by `GET /admin/imports/held`.
 *
 * - `unread-format`: formats no reader parses, or recordings a date reader read only in part.
 * - `image-or-document`: image, document or tooling files.
 * - `dates`: recording dates the server cannot acknowledge (the dataset does not credit its
 *   upstream, the upstream is not known to be open, or a date slot holds text).
 * - `bids-pending`, `bids-failed`: BIDS validation is running, or failed. A mirror skips it
 *   (ADR 0179), so a mirror carries either only until the release sweep releases it.
 * - `scrub-needed`: a finding the import scrub fixes (an EDF/BDF person field, a value under an
 *   identifier key) on an import already pushed, or an import the importer held: the ADR 0085
 *   correction tooling, run by an administrator.
 * - `direct-identifier`: a direct identifier; never acknowledged.
 * - `photo-or-face`: a photo, face or questionnaire file or a BIDS photograph, or an image or
 *   document file in the history the server cannot name; held for a person.
 * - `no-rule`: a finding no rule covers, a screen that left more than recordings unread, or
 *   recordings a second screen could not read.
 * - `release-gate`: the screen allows it, and a release gate only a person clears holds it (data not
 *   verified or moved, the review, the account, a refused dispatch, no GitHub credential); the
 *   queue's `held_detail` names which.
 * - `screen-missing`: no verdict about the current content (none, failed, stale, unverifiable).
 * - `license-unknown`: the mirror's upstream license was not read from its own record.
 * - `pending`: nothing holds it yet: a clear or acknowledged screen the release has not run on.
 *
 * The first two (and `dates`, when the dataset credits its open upstream) are what the server
 * acknowledges on a mirror; the rest wait for an administrator, or for the release.
 */
export const HELD_CAUSES = [
  "unread-format",
  "image-or-document",
  "dates",
  "bids-pending",
  "bids-failed",
  "scrub-needed",
  "direct-identifier",
  "photo-or-face",
  "no-rule",
  "release-gate",
  "screen-missing",
  "license-unknown",
  "pending",
] as const;
export type HeldCause = (typeof HELD_CAUSES)[number];

/** Is this stored value a cause? The column is TEXT, so a read must not trust it. */
export function isHeldCause(x: unknown): x is HeldCause {
  return (HELD_CAUSES as readonly unknown[]).includes(x);
}

/** Ten counts: [0, 10%), [10%, 20%) ... [80%, 90%), [90%, 100%]. */
export type Deciles = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface PublishBuckets {
  under_6h: number;
  "6h_to_24h": number;
  over_24h: number;
  /** Published in the window, but when its clock started is not known. Never zero hours. */
  unknown: number;
}

export interface OpenMiss {
  source_id: string;
  /** The mirror's id, or null when NEMAR has no mirror yet. */
  dataset_id: string | null;
  tag: string;
  snapshot_created_at: string;
  /** When the clock started (see `services/publish-metrics.ts`, `clockStartMs`). */
  clock_started_at: string;
  hours_waiting: number;
  cause: MissCause;
  /** The mirror's open request's held cause (ADR 0157), or null when none is recorded. */
  held_cause: HeldCause | null;
  /** True when the snapshot predates the first scan that recorded snapshot times. */
  backlog: boolean;
}

export interface AvailabilityFigures {
  /** Mirrors the figures are over. */
  mirrors: number;
  complete: number;
  /** Not complete and under 90 percent of bytes present. */
  under_90_pct: number;
  /** Not complete, at or over 90 percent of bytes present. */
  incomplete_90_pct_or_more: number;
  /** No summary yet, or a summary that could not measure bytes. Never zero bytes. */
  unknown: number;
  /** Counts of `pct_bytes` by decile, measured summaries only. */
  pct_bytes_deciles: Deciles;
  /** How old the summaries are, in hours; null when there are none. */
  generated_at_age_hours: { median: number | null; oldest: number | null };
}

export interface PublishMetrics {
  generated_at: string;
  window_days: number;
  target_hours: number;
  /** The first discovery scan that recorded snapshot times; null before any. */
  measured_since: string | null;
  first_imports: {
    buckets: PublishBuckets;
    /** Over the known, non-backlog first imports in the window; null when there are none. */
    median_hours: number | null;
    p90_hours: number | null;
    /** Backlog first imports published in the window: counted, never timed. */
    backlog_published: number;
  };
  /** Mirror versions in the window that are re-pulls: counted, not timed. */
  repull_versions: number;
  /** Admin view only (null in the public view). */
  open: {
    misses: OpenMiss[];
    misses_by_cause: Record<MissCause, number>;
    /** Not public yet, inside the 24 hours. */
    within_target: number;
    /** Not public, and when the clock started is not known. */
    unknown_start: number;
  } | null;
  availability: AvailabilityFigures;
}

export interface SnapshotBackfillResult {
  /** Mirrors asked about this run. */
  examined: number;
  /** Rows written with OpenNeuro's `created`. */
  recorded: number;
  /** Rows written with no `created`: the dataset or its tag is gone upstream. Unknown, final. */
  unknown: number;
  /** Mirrors with no answer (OpenNeuro unreachable, or the write failed); asked again later. */
  errors: number;
}

/** `GET /admin/imports/publish-metrics[?backfill=1]`. */
export interface PublishMetricsResponse extends PublishMetrics {
  /** Null unless `?backfill=1` was asked and the backfill ran. */
  backfill: SnapshotBackfillResult | null;
  backfill_error: string | null;
}

/** `GET /stats/openneuro-mirror`: aggregates only, over the mirrors that are public now. */
export interface OpenNeuroMirrorStats {
  generated_at: string;
  window_days: number;
  target_hours: number;
  measured_since: string | null;
  time_to_publish: {
    buckets: PublishBuckets;
    median_hours: number | null;
    p90_hours: number | null;
  };
  availability: {
    mirrors: number;
    complete: number;
    under_90_pct: number;
    incomplete_90_pct_or_more: number;
    unknown: number;
    pct_bytes_deciles: Deciles;
    generated_at_age_hours: { median: number | null; oldest: number | null };
  };
}

/** One held mirror request, as `GET /admin/imports/held` lists it (ADR 0157). */
export interface HeldImport {
  dataset_id: string;
  request_id: number;
  /** The OpenNeuro dataset it mirrors, or null when the dataset row names none. */
  source_id: string | null;
  /** `requested`, `blocked`, or `denied` for an import the importer held. */
  status: "requested" | "blocked" | "denied";
  cause: HeldCause;
  /**
   * The word behind the cause, as the server last stamped it: the refusal (`photo_file`,
   * `not_own_upstream`), the release outcome (`data-moved`, `dispatch-...`), or a read to try again
   * (`retry: ...`). Null when none was stamped.
   */
  held_detail: string | null;
  /** When the server first held it, else when it was requested (ISO 8601). */
  held_since: string;
  hours_held: number;
  /** The earliest OpenNeuro snapshot NEMAR has seen for the source; null when unknown. */
  snapshot_created_at: string | null;
  hours_since_snapshot: number | null;
  /** The stored screen state, or null when none. */
  screen_state: string | null;
  acknowledged: boolean;
  /** The acknowledgment was the server's own (ADR 0157). */
  acknowledged_automatically: boolean;
  /** The import job's status, or null when there is no job row. */
  job_status: string | null;
  /** Finalize recorded its data check for this attempt. */
  data_verified: boolean;
}

/** `GET /admin/imports/held`: every held mirror request, longest held first. */
export interface HeldImportsResponse {
  generated_at: string;
  held: HeldImport[];
}
