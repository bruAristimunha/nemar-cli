/**
 * OpenNeuro discovery + NEMAR dedup (epic #775, Phase 1).
 *
 * The data layer for automatic OpenNeuro import: find NEW OpenNeuro datasets in
 * NEMAR's modality scope with ZERO GitHub calls (the per-repo GitHub dedup in
 * onboard-openneuro.yml's parse-ids is exactly what trips the secondary rate
 * limit on a real scan).
 *
 *   - DISCOVER via the OpenNeuro GraphQL API (openneuro.org/crn/graphql) — not GitHub.
 *   - DEDUP via the backend's own D1: `datasets.source_id` (already imported) and
 *     `import_jobs` (in-flight / terminally-failed) — not GitHub.
 *
 * This module exposes these primitives and the pure set-diff. The 30-minute tick that calls them,
 * its rate-signal back-off and its dispatches live in auto-import.ts (ADR 0158: no pace cap).
 */

import { auditLogStatement } from "../db/audit-log";
import { SYSTEM_USER_ID } from "../lib/constants";
import { OPENNEURO_GRAPHQL_URL } from "./openneuro-endpoint";

// Re-exported so this module's callers keep importing it from here.
export { OPENNEURO_GRAPHQL_URL };

/**
 * NEMAR's in-scope BIDS modalities (matched against OpenNeuro's `summary.modalities`,
 * which reliably tags these). EEG, MEG, iEEG, EMG are the core electromagnetic
 * signals; NEMAR is also the home for MoBI (Mobile Brain/Body Imaging), so `motion`
 * is in scope, and fNIRS (`nirs`) is included as a neighbouring biosignal. A dataset
 * is in scope if it has ANY of these (mixed datasets qualify). EMG isn't tagged on
 * OpenNeuro yet (kept here so it's caught the moment it is).
 */
export const NEMAR_MODALITIES = new Set(["eeg", "meg", "ieeg", "emg", "nirs", "motion"]);

/** Safety cap so a runaway pagination can't hammer the API; ~200 pages * 100 =
 *  20k, ample headroom over OpenNeuro's ~6k datasets. discoverOpenNeuroDatasets
 *  THROWS if the cap is actually hit, so it can never silently truncate. */
const DEFAULT_MAX_PAGES = 200;
const PAGE_SIZE = 100;

export interface DiscoveredDataset {
  /** OpenNeuro id, e.g. "ds007964". */
  id: string;
  /** Latest snapshot tag, e.g. "1.0.0", or null if none. */
  latestTag: string | null;
  /** OpenNeuro's `created` for the latest snapshot (ISO 8601), or null when it sent none. Read
   *  only to record when the snapshot appeared (`openneuro_snapshot_times`); the set-diff never
   *  looks at it, so discovery's dedup stays id-only (ADR 0111). */
  latestCreated: string | null;
  /** Lowercased modality list from the latest snapshot summary. */
  modalities: string[];
}

/**
 * True iff the dataset has at least one in-scope modality. Mixed datasets (e.g.
 * eeg + mri) qualify because eeg is present. Case-insensitive; empty/garbage
 * lists are out of scope.
 */
export function keepByModality(modalities: string[]): boolean {
  if (!Array.isArray(modalities)) return false;
  for (const m of modalities) {
    if (typeof m === "string" && NEMAR_MODALITIES.has(m.toLowerCase())) return true;
  }
  return false;
}

interface DatasetsPage {
  datasets: DiscoveredDataset[];
  /** Dataset ids by raw edge index, including holes for edges without a resolved id. */
  nodeIds: (string | undefined)[];
  unresolvedEdges: number;
  unsettledIds: string[];
  hasNextPage: boolean;
  endCursor: string | null;
  /** OpenNeuro's reported TOTAL dataset count (pageInfo.count), or null if absent. */
  count: number | null;
  /** Raw number of edges returned on THIS page (for the coverage cross-check). */
  edgeCount: number;
}

/**
 * Defensively parse one GraphQL `datasets` page. Tolerates any missing/garbage
 * field (missing latestSnapshot/summary/modalities -> [] / null) and never
 * throws, so a single malformed node can't abort a scan. A non-object payload
 * (e.g. a GraphQL error response) yields an empty, terminal page.
 */
export function parseDatasetsPage(json: unknown): DatasetsPage {
  const root = isRecord(json) ? json : {};
  const datasetsNode = isRecord(root.data) ? root.data.datasets : undefined;
  const conn = isRecord(datasetsNode) ? datasetsNode : {};
  const edges = Array.isArray(conn.edges) ? conn.edges : [];
  const pageInfo = isRecord(conn.pageInfo) ? conn.pageInfo : {};

  const datasets: DiscoveredDataset[] = [];
  const nodeIds: (string | undefined)[] = [];
  const unsettledIds: string[] = [];
  let unresolvedEdges = 0;
  for (const [index, edge] of edges.entries()) {
    const node = isRecord(edge) ? edge.node : undefined;
    if (!isRecord(node) || typeof node.id !== "string") {
      unresolvedEdges++;
      continue;
    }
    nodeIds[index] = node.id;
    const snapshot = isRecord(node.latestSnapshot) ? node.latestSnapshot : undefined;
    const summary = snapshot && isRecord(snapshot.summary) ? snapshot.summary : undefined;
    const latestTag = snapshot && typeof snapshot.tag === "string" ? snapshot.tag : null;
    const rawModalities = summary && Array.isArray(summary.modalities) ? summary.modalities : null;
    if (!latestTag || !rawModalities) unsettledIds.push(node.id);
    datasets.push({
      id: node.id,
      latestTag,
      latestCreated: snapshot && typeof snapshot.created === "string" ? snapshot.created : null,
      modalities: (rawModalities ?? [])
        .filter((m): m is string => typeof m === "string")
        .map((m) => m.toLowerCase()),
    });
  }

  return {
    datasets,
    nodeIds,
    unresolvedEdges,
    unsettledIds,
    hasNextPage: pageInfo.hasNextPage === true,
    endCursor: typeof pageInfo.endCursor === "string" ? pageInfo.endCursor : null,
    count: typeof pageInfo.count === "number" ? pageInfo.count : null,
    edgeCount: edges.length,
  };
}

/**
 * Pure set difference: datasets present on OpenNeuro but NOT already imported,
 * in-flight, or terminally-failed. Compared by OpenNeuro id; discovered order is
 * preserved so callers can pick deterministically.
 */
export function diffNewDatasets(
  discovered: DiscoveredDataset[],
  imported: Set<string>,
  inFlight: Set<string>,
  terminal: Set<string>,
): DiscoveredDataset[] {
  return discovered.filter(
    (d) => !imported.has(d.id) && !inFlight.has(d.id) && !terminal.has(d.id),
  );
}

const DATASETS_QUERY = `query Datasets($after: String) {
  datasets(first: ${PAGE_SIZE}, after: $after) {
    pageInfo { count hasNextPage endCursor }
    edges { node { id latestSnapshot { tag created summary { modalities } } } }
  }
}`;

/**
 * Minimum fraction of OpenNeuro's reported total (`pageInfo.count`) the scan must
 * actually cover. If pagination silently ends early (a page wrongly reports
 * `hasNextPage:false`, or any truncation), the scan would import only the slice it
 * saw -- so we fail loud below this. 0.9 tolerates datasets added/removed mid-scan
 * while still catching any real truncation (which always drops coverage far lower).
 */
const MIN_COVERAGE = 0.9;

export interface DiscoveryScan {
  exact: boolean;
  expectedTotal: number | null;
  scannedTotal: number;
  errorPages: number;
  errorCount: number;
  unresolvedErrors: number;
  unsettledIds: string[];
}

/** A partial field error is attributable only if the original edge still names its node. */
function datasetIdForError(error: unknown, nodeIds: DatasetsPage["nodeIds"]): string | undefined {
  if (!isRecord(error) || !Array.isArray(error.path)) return undefined;
  const [connection, edges, index, node] = error.path;
  if (connection !== "datasets" || edges !== "edges" || node !== "node") return undefined;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
  return nodeIds[index];
}

const DISCOVERY_INEXACT_ACTION = "openneuro_discovery_inexact";

async function recordInexactScan(db: D1Database, scan: DiscoveryScan): Promise<void> {
  await db.batch([
    auditLogStatement(db, {
      userId: null,
      action: DISCOVERY_INEXACT_ACTION,
      resourceId: "auto-import",
      details: JSON.stringify({
        expected_total: scan.expectedTotal,
        scanned_total: scan.scannedTotal,
        error_pages: scan.errorPages,
        error_count: scan.errorCount,
        unresolved_errors: scan.unresolvedErrors,
        unsettled_ids: [...scan.unsettledIds].sort().slice(0, 20),
      }),
    }),
    db
      .prepare("DELETE FROM audit_log WHERE action = ? AND timestamp < datetime('now', '-30 days')")
      .bind(DISCOVERY_INEXACT_ACTION),
  ]);
}

/**
 * Discover every in-scope OpenNeuro dataset via the GraphQL API (no GitHub).
 * Paginates by `endCursor` until exhausted or `maxPages`, keeping only datasets
 * whose modalities intersect NEMAR's scope. `fetchImpl` defaults to the Workers
 * global `fetch`; it is injectable to vary the endpoint, not to mock.
 */
export async function discoverOpenNeuroDatasets(opts?: {
  fetchImpl?: typeof fetch;
  maxPages?: number;
  signal?: AbortSignal;
  /** A completed scan records snapshot times and either exact coverage or an inexact audit row.
   *  A truncated or failed scan throws before recording anything. */
  db?: D1Database;
  /** The instant written as `first_seen_at`; defaults to now. */
  now?: Date;
  /** Filled on completion. `exact` requires matching counts and no GraphQL error pages.
   *  Quarantine recovery can use any in-scope listing. A note about an unlisted id needs matching
   *  counts, zero unresolved errors, and a source id outside `unsettledIds`. */
  scan?: DiscoveryScan;
}): Promise<DiscoveredDataset[]> {
  const doFetch = opts?.fetchImpl ?? fetch;
  const maxPages = opts?.maxPages ?? DEFAULT_MAX_PAGES;
  const out: DiscoveredDataset[] = [];
  let after: string | null = null;
  let hasMore = false;
  // Coverage tracking: OpenNeuro reports the total dataset count in pageInfo.count;
  // we sum the edges we actually see and cross-check at the end (see MIN_COVERAGE).
  let expectedTotal: number | null = null;
  let scannedTotal = 0;
  let errorPages = 0;
  let errorCount = 0;
  let unresolvedErrors = 0;
  const unsettled = new Set<string>();

  let page = 0;
  for (; page < maxPages; page++) {
    const res = await doFetch(OPENNEURO_GRAPHQL_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: DATASETS_QUERY, variables: { after } }),
      signal: opts?.signal,
    });
    if (!res.ok) {
      throw new Error(`OpenNeuro GraphQL returned HTTP ${res.status} on page ${page}`);
    }
    const json: unknown = await res.json();
    // GraphQL can return HTTP 200 with an `errors` array. Two very different cases:
    //   (a) FATAL: `data.datasets` is null/missing -> no usable page, surface it so
    //       the scan fails loud instead of silently truncating (#779/#784).
    //   (b) PARTIAL: `data.datasets` is present but some per-dataset field errored
    //       (OpenNeuro returns `{message:"Not Found", path:[...,"latestSnapshot"]}`
    //       for a dataset whose snapshot is gone). That dataset's node still comes
    //       back with the field nulled, so it has no in-scope modalities. Throwing
    //       here would abort the whole scan on one broken dataset and import nothing
    //       (the bug that left auto-import dead despite real candidates). Log + go on.
    const errors = isRecord(json) && Array.isArray(json.errors) ? json.errors : null;
    const data = isRecord(json) ? json.data : undefined;
    const hasUsableConnection = isRecord(data) && isRecord(data.datasets);
    if (!hasUsableConnection) {
      const detail = errors
        ? errors
            .map((e) => (isRecord(e) && typeof e.message === "string" ? e.message : "unknown"))
            .join("; ")
        : JSON.stringify(json).slice(0, 200);
      throw new Error(
        `OpenNeuro GraphQL returned no usable data.datasets on page ${page}: ${detail}`,
      );
    }
    const {
      datasets,
      nodeIds,
      unresolvedEdges,
      unsettledIds,
      hasNextPage,
      endCursor,
      count,
      edgeCount,
    } = parseDatasetsPage(json);
    unresolvedErrors += unresolvedEdges;
    for (const id of unsettledIds) unsettled.add(id);
    if (errors) {
      errorPages++;
      errorCount += errors.length;
      for (const error of errors) {
        const id = datasetIdForError(error, nodeIds);
        if (id) unsettled.add(id);
        else unresolvedErrors++;
      }
      const msg = errors
        .map((e) => (isRecord(e) && typeof e.message === "string" ? e.message : "unknown"))
        .join("; ");
      console.warn(
        `[openneuro-discovery] page ${page} has ${errors.length} partial field error(s) (proceeding with valid data): ${msg.slice(0, 300)}`,
      );
    }
    if (expectedTotal === null && count !== null) expectedTotal = count;
    scannedTotal += edgeCount;
    for (const d of datasets) {
      if (keepByModality(d.modalities)) out.push(d);
    }
    hasMore = hasNextPage && endCursor !== null;
    if (!hasMore) break;
    after = endCursor;
  }
  // `hasMore` is still true only if the cap stopped us (a clean end breaks with
  // hasMore=false). A truncated scan silently misses datasets -- fail loud so the
  // cap (or the query) gets fixed rather than under-importing (#779 review).
  if (hasMore) {
    throw new Error(
      `discoverOpenNeuroDatasets hit the maxPages cap (${maxPages}) with more pages available; raise DEFAULT_MAX_PAGES`,
    );
  }
  // Completeness guard: cross-check the datasets we actually scanned against
  // OpenNeuro's reported total (pageInfo.count). If a page wrongly reported
  // hasNextPage:false (or any silent truncation), we'd return only the slice we
  // saw and dedup would think "few new datasets" -- so fail loud instead of
  // importing a partial view. (Skipped when count is absent, e.g. older API.)
  if (expectedTotal !== null && scannedTotal < Math.floor(expectedTotal * MIN_COVERAGE)) {
    throw new Error(
      `discoverOpenNeuroDatasets truncated: scanned ${scannedTotal} of ~${expectedTotal} OpenNeuro datasets across ${page + 1} page(s); refusing to import a partial slice (pagination ended early)`,
    );
  }
  console.log(
    `[openneuro-discovery] scan complete: ${page + 1} page(s), scanned ${scannedTotal}/${expectedTotal ?? "?"} datasets, ${out.length} in-scope`,
  );
  // Publish metrics uses only exact scans as evidence of past coverage.
  const exact = expectedTotal !== null && scannedTotal === expectedTotal && errorPages === 0;
  const scan: DiscoveryScan = {
    exact,
    expectedTotal,
    scannedTotal,
    errorPages,
    errorCount,
    unresolvedErrors,
    unsettledIds: [...unsettled],
  };
  if (opts?.scan) Object.assign(opts.scan, scan);
  if (opts?.db) {
    // The time to publish is measured from these rows, but the scan is the importer's: a failed
    // write is logged loudly and the scan's answer still stands. A failed write records no scan
    // row, so the metrics see a gap with no recorded scan and start such a snapshot's clock at its
    // `created`, not at the late `first_seen_at` a later scan writes.
    try {
      await recordSnapshotTimes(opts.db, out, (opts.now ?? new Date()).toISOString(), { exact });
    } catch (err) {
      console.error("[openneuro-discovery] recording snapshot times failed:", err);
    }
    if (!exact) {
      try {
        await recordInexactScan(opts.db, scan);
      } catch (err) {
        console.error("[openneuro-discovery] recording inexact scan failed:", err);
      }
    }
  }
  return out;
}

/** Rows per statement: each row is one element of a single JSON parameter, so D1's limit of 100
 *  bound parameters is never near; the chunk only keeps one statement's parameter small. */
export const SNAPSHOT_TIMES_CHUNK = 200;

/**
 * Record each dataset's latest snapshot: one row per (source id, tag), the snapshot's `created`,
 * and `first_seen_at`, the instant of the first scan that returned the tag. A row that exists keeps
 * its `first_seen_at` (the first scan is the only one that knows it) and gains a `created_at` only
 * if it had none. Datasets with no tag are skipped: there is no snapshot to time.
 *
 * The rows travel as ONE JSON parameter per statement and are expanded with `json_each`, so the
 * statement binds two parameters however many rows it carries. `WHERE true` is SQLite's required
 * disambiguation for an upsert whose source is a SELECT.
 */
export const RECORD_SNAPSHOT_TIMES_SQL = `INSERT INTO openneuro_snapshot_times (source_id, tag, created_at, first_seen_at)
  SELECT json_extract(value, '$.id'), json_extract(value, '$.tag'), json_extract(value, '$.created'), ?2
    FROM json_each(?1)
   WHERE true
  ON CONFLICT (source_id, tag) DO UPDATE
    SET created_at = COALESCE(openneuro_snapshot_times.created_at, excluded.created_at)`;

/** The scan's own row, written after every snapshot row of the scan was. */
export const RECORD_DISCOVERY_SCAN_SQL =
  "INSERT INTO openneuro_discovery_scans (scanned_at, in_scope) VALUES (?, ?) ON CONFLICT (scanned_at) DO NOTHING";

/**
 * Write the snapshot rows, then, for an `exact` scan only, the scan's row
 * (`openneuro_discovery_scans`). The scan row is proof that a dataset absent from the snapshot rows
 * at that instant was not in scope then, so it is written only when that is true: the scan saw
 * exactly as many datasets as OpenNeuro counted, no page carried a per-dataset field error, and
 * every snapshot row was written (the scan row comes last). A scan within the truncation guard's
 * tolerance but short of exact records its snapshot rows and no scan row.
 */
export async function recordSnapshotTimes(
  db: D1Database,
  datasets: readonly DiscoveredDataset[],
  firstSeenAt: string,
  opts: { exact: boolean } = { exact: false },
): Promise<number> {
  const rows = datasets
    .filter((d) => d.latestTag !== null)
    .map((d) => ({ id: d.id, tag: d.latestTag, created: d.latestCreated }));
  for (let at = 0; at < rows.length; at += SNAPSHOT_TIMES_CHUNK) {
    await db
      .prepare(RECORD_SNAPSHOT_TIMES_SQL)
      .bind(JSON.stringify(rows.slice(at, at + SNAPSHOT_TIMES_CHUNK)), firstSeenAt)
      .run();
  }
  if (opts.exact) {
    await db.prepare(RECORD_DISCOVERY_SCAN_SQL).bind(firstSeenAt, datasets.length).run();
  }
  return rows.length;
}

/**
 * Imported-source-id dedup query (exported so the test runs the real SQL).
 *
 * MUST exclude the folded legacy OpenNeuro CATALOG SHADOW rows (migration 0028,
 * #646): those are `owner_user_id = SYSTEM_USER_ID (-1)`, `source = 'openneuro'`,
 * `dataset_id = source_id = ds######` browse-only pointers to OpenNeuro datasets
 * NEMAR has NOT imported. Counting them as "imported" makes discovery dedup the
 * entire un-imported backlog away (candidates -> 0, engine idle) -- the 2026-06-20
 * stall. Only a REAL managed `on######` mirror (owner != SYSTEM_USER_ID) means a
 * dataset is actually imported; the import bootstrap (POST /admin/datasets/import
 * in routes/admin/imports.ts) deletes the ds shadow when it creates the managed on###### row, so
 * this never excludes a genuinely-imported dataset. Here every managed mirror
 * blocks re-import regardless of status, which is what we want.
 */
export const IMPORTED_SOURCE_IDS_QUERY = `SELECT source_id FROM datasets WHERE source = 'openneuro' AND source_id IS NOT NULL AND owner_user_id != ${SYSTEM_USER_ID}`;

/** Active-import scan query (status bucketed by bucketActiveImports). import_jobs.source_id is NOT NULL. */
export const ACTIVE_IMPORTS_QUERY = "SELECT source_id, status FROM import_jobs";

/**
 * OpenNeuro source ids already imported into NEMAR as a REAL managed `on######`
 * mirror (the ds###### behind it). The primary dedup set. Excludes the folded
 * legacy catalog shadow rows (owner = SYSTEM_USER_ID) -- see
 * IMPORTED_SOURCE_IDS_QUERY: they are un-imported browse pointers, not imports.
 * A D1 error re-throws (an empty set would silently defeat the dedup and
 * re-import everything) with the source named so it isn't lost in the Hono
 * dispatch stack (#779 review).
 */
export async function getImportedSourceIds(db: D1Database): Promise<Set<string>> {
  try {
    const rows = await db.prepare(IMPORTED_SOURCE_IDS_QUERY).all<{ source_id: string }>();
    // D1 can return success with a null `results` (not an exception); treating it
    // as [] would empty the dedup set and re-import every existing mirror, so
    // throw instead -- same guard as loadFailedJobInfo (#784 review).
    if (!rows.results) {
      throw new Error("getImportedSourceIds: D1 returned null results");
    }
    return new Set(rows.results.map((r) => r.source_id));
  } catch (err) {
    console.error("[openneuro-discovery] getImportedSourceIds D1 query failed:", err);
    throw err;
  }
}

/**
 * Pure bucketing of `import_jobs` rows into the dedup sets, so the auto-import
 * loop never re-dispatches a dataset that is mid-import or terminally parked:
 *   - inFlight  = preparing | copying | finalizing (running now)
 *   - terminal  = quarantined | rolled_back (a tracked failure to leave alone)
 * `complete` is already covered by `datasets.source_id`; plain `failed` is left
 * out because Phase 2 owns the transient-failure retry decision.
 */
export function bucketActiveImports(rows: Array<{ source_id: string; status: string }>): {
  inFlight: Set<string>;
  terminal: Set<string>;
} {
  const inFlight = new Set<string>();
  const terminal = new Set<string>();
  for (const r of rows) {
    if (r.status === "preparing" || r.status === "copying" || r.status === "finalizing") {
      inFlight.add(r.source_id);
    } else if (r.status === "quarantined" || r.status === "rolled_back") {
      terminal.add(r.source_id);
    }
  }
  return { inFlight, terminal };
}

/** Source ids that are mid-import or terminally parked (see bucketActiveImports). */
export async function getActiveImportSourceIds(
  db: D1Database,
): Promise<{ inFlight: Set<string>; terminal: Set<string> }> {
  try {
    const rows = await db
      .prepare(ACTIVE_IMPORTS_QUERY)
      .all<{ source_id: string; status: string }>();
    // Null results would empty the in-flight/terminal sets and let a mid-import
    // dataset be re-dispatched -- throw rather than treat it as [] (#784 review).
    if (!rows.results) {
      throw new Error("getActiveImportSourceIds: D1 returned null results");
    }
    return bucketActiveImports(rows.results);
  } catch (err) {
    console.error("[openneuro-discovery] getActiveImportSourceIds D1 query failed:", err);
    throw err;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
