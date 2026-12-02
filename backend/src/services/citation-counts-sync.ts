/**
 * Citation Counts Sync Service (#804)
 *
 * Pulls per-dataset citation counts from the citations dashboard manifest and
 * UPDATEs them onto the `datasets` source of truth so the catalog can order by
 * citation count (GET /datasets?sort=citations). Counts only — the per-paper
 * detail stays in the dashboard API (…/citations/api/dataset/<id>.json), fetched
 * lazily by the nemar.org citation modal, so D1 isn't inflated. Best-effort and
 * idempotent: a transient dashboard outage must not break the scheduled run.
 * See dataset_citations#170.
 *
 * Manifest: GET https://dashboard.nemar.org/citations/api/index.json
 *   { schema, last_updated, datasets: [{ dataset_id, num_citations,
 *     num_dataset_citations, num_datapaper_citations }, ...] }
 */

import { readResponseTextCapped } from "./capped-body";

const MANIFEST_URL = "https://dashboard.nemar.org/citations/api/index.json";
const FETCH_TIMEOUT_MS = 30_000;
const BATCH_SIZE = 10; // D1 bound-parameter batch limit
// Same bounds as data-papers-sync (#1573). The live manifest is about 36 KB and
// lists about 900 datasets, so both caps leave a wide margin.
/** A manifest body over this many bytes is refused whole. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;
/** A manifest listing more datasets than this is refused whole, before any row is validated. */
export const MAX_MANIFEST_ROWS = 5000;

export interface CitationCountRow {
  dataset_id: string;
  num_citations: number;
  num_dataset_citations: number;
  num_datapaper_citations: number;
}

function isCitationCountRow(value: unknown): value is CitationCountRow {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.dataset_id === "string" &&
    r.dataset_id.length > 0 &&
    typeof r.num_citations === "number" &&
    typeof r.num_dataset_citations === "number" &&
    typeof r.num_datapaper_citations === "number"
  );
}

/**
 * Fetch + validate the citation counts manifest. Returns [] on any failure
 * (non-2xx, timeout, a body over MAX_MANIFEST_BYTES, a list over
 * MAX_MANIFEST_ROWS, bad shape) — the caller logs and proceeds; counts simply
 * are not refreshed this run.
 */
export async function fetchCitationManifest(
  url: string = MANIFEST_URL,
): Promise<CitationCountRow[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      console.warn(`[citation-sync] manifest fetch ${res.status} from ${url}`);
      return [];
    }
    const read = await readResponseTextCapped(res, MAX_MANIFEST_BYTES);
    if ("tooBig" in read) {
      console.error(
        `[citation-sync] manifest ${read.tooBig} (limit ${MAX_MANIFEST_BYTES} bytes); skipping the run`,
      );
      return [];
    }
    const body = JSON.parse(read.text) as { datasets?: unknown };
    if (!Array.isArray(body.datasets)) {
      console.warn("[citation-sync] manifest missing datasets array");
      return [];
    }
    if (body.datasets.length > MAX_MANIFEST_ROWS) {
      console.error(
        `[citation-sync] manifest lists ${body.datasets.length} datasets (limit ${MAX_MANIFEST_ROWS}); skipping the run`,
      );
      return [];
    }
    return body.datasets.filter(isCitationCountRow);
  } catch (err) {
    console.warn(
      `[citation-sync] manifest fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * UPDATE citation counts onto existing datasets, matched by `dataset_id` or by
 * `source_id` (so a manifest `ds-*` entry reaches an `on-*` catalog row via its
 * OpenNeuro alias). Rows whose id is not in the catalog are left untouched —
 * the catalog owns dataset existence; this never INSERTs. Returns rows updated.
 */
export async function syncCitationCounts(
  db: D1Database,
  rows: CitationCountRow[],
): Promise<{ updated: number; skipped: number }> {
  if (rows.length === 0) return { updated: 0, skipped: 0 };
  let updated = 0;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    // Only the two addends are stored (#1182): the datasets table no longer
    // carries a num_citations column, and every read serves the total as
    // (num_dataset_citations + num_datapaper_citations). The manifest's own
    // num_citations field is still validated (isCitationCountRow) but not
    // persisted.
    const statements = batch.map((r) =>
      db
        .prepare(
          `UPDATE datasets
             SET num_dataset_citations = ?,
                 num_datapaper_citations = ?,
                 sweep_stamps = json_set(COALESCE(sweep_stamps, '{}'), '$.citations_updated_at', datetime('now'))
           WHERE dataset_id = ? OR source_id = ?`,
        )
        .bind(r.num_dataset_citations, r.num_datapaper_citations, r.dataset_id, r.dataset_id),
    );
    const results = await db.batch(statements);
    for (const res of results) {
      updated += res.meta?.changes ?? 0;
    }
  }
  return { updated, skipped: rows.length - updated };
}

/** Fetch the manifest and sync it. For the scheduled handler. */
export async function fetchAndSyncCitationCounts(
  db: D1Database,
): Promise<{ fetched: number; updated: number; skipped: number }> {
  const rows = await fetchCitationManifest();
  const { updated, skipped } = await syncCitationCounts(db, rows);
  return { fetched: rows.length, updated, skipped };
}
