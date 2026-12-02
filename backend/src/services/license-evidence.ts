/**
 * License evidence before the publication request (ADR 0139, decision 7, amendment of 2026-11-28).
 *
 * The owner's flow: a depositor sends license evidence BEFORE requesting publication, so a request
 * is never created and later closed for evidence that was missing all along.
 *
 *  - {@link currentDatasetLineage}: the dataset's lineage computed now, over the inputs the review's
 *    serve reads (`publication-review-inputs.ts`): `dataset_description.json` and the README at
 *    `main`, D1's copy of `.nemar/metadata.json` (`datasets.enrichment_json`) and the attestation's
 *    upstream source, by the one shared resolver with its timeouts, retries and fetch budget, under
 *    an overall deadline. So the basis a permission is recorded against without a request is the
 *    basis the next request's review is served.
 *  - {@link licenseEvidenceGate}: what the publication request route asks before it writes
 *    anything. An outcome that needs the depositor's evidence (`DEPOSITOR_NOTICE_OUTCOMES`) that no
 *    recorded permission covers refuses the request; everything else lets it through as before:
 *    a compatible lineage, `unresolved` (NEMAR's failure to read a registry; an administrator
 *    decides), and any lineage that could not be computed in time or at all. A failure never
 *    refuses.
 *
 * Read-only: nothing here writes to D1, GitHub or S3, and nothing here logs a byte of what it read.
 */

import type { LineageResult } from "../../../shared/license-lineage.js";
import {
  DATASET_OWN_FILE_IDS,
  type PermissionBasis,
  isDepositorNoticeOutcome,
  licenseEvidenceGateOn,
  licensePermissionRequest,
  permissionBasisOf,
} from "../../../shared/license-permission.js";
import { README_CANDIDATES } from "../../../shared/readme-candidates.js";
import type { Bindings } from "../types/bindings.js";
import { getDatasetsToken } from "./github-auth.js";
import { getFileContent } from "./github.js";
import { resolveWorkerLineage } from "./license-lineage-cache.js";
import { coveringPermission } from "./license-permission.js";
import { errorWords } from "./publication-review-log.js";
import { extractRepoName } from "./repo-metadata.js";

/**
 * How long the request route waits for the lineage (milliseconds), reads included. The resolver's
 * own fetches time out at 8 seconds each and its retries stop after 30 seconds; a request does not
 * wait that long. Past the deadline the request goes through as before, and its review resolves
 * the lineage again.
 */
export const REQUEST_LINEAGE_DEADLINE_MS = 20_000;

/**
 * The deadline as the Worker reads `LICENSE_GATE_DEADLINE_MS` now: digits from 1 to 60000, else
 * {@link REQUEST_LINEAGE_DEADLINE_MS}. Unset in every `wrangler-sccn.toml` block; the tests set it
 * to prove that a lineage that cannot be computed in time lets the request through.
 */
export function requestLineageDeadlineMs(env: Pick<Bindings, "LICENSE_GATE_DEADLINE_MS">): number {
  const raw = env.LICENSE_GATE_DEADLINE_MS;
  if (typeof raw !== "string" || !/^\d{1,5}$/.test(raw)) return REQUEST_LINEAGE_DEADLINE_MS;
  const n = Number(raw);
  return n >= 1 && n <= 60_000 ? n : REQUEST_LINEAGE_DEADLINE_MS;
}

/** Why a lineage was not computed. */
export type LineageUnavailable = "no_dataset" | "no_repository" | "read_failed" | "timeout";

export type CurrentLineage =
  | { kind: "ok"; result: LineageResult }
  | { kind: "unavailable"; why: LineageUnavailable };

function upstreamSourceOf(attestation: string | null): string | null {
  if (attestation === null) return null;
  try {
    const parsed: unknown = JSON.parse(attestation);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const v = (parsed as Record<string, unknown>).upstream_source;
      return typeof v === "string" && v.trim() ? v : null;
    }
  } catch {
    // An attestation that does not parse names no upstream source.
  }
  return null;
}

async function computeLineage(env: Bindings, datasetId: string): Promise<CurrentLineage> {
  const dataset = await env.DB.prepare(
    "SELECT github_repo, attestation, enrichment_json FROM datasets WHERE dataset_id = ?",
  )
    .bind(datasetId)
    .first<{
      github_repo: string | null;
      attestation: string | null;
      enrichment_json: string | null;
    }>();
  if (!dataset) return { kind: "unavailable", why: "no_dataset" };
  const repo = dataset.github_repo ? extractRepoName(dataset.github_repo) : null;
  if (!repo) return { kind: "unavailable", why: "no_repository" };
  let description: string | null;
  let readme: string | null = null;
  try {
    const token = await getDatasetsToken(env);
    description = await getFileContent(repo, "dataset_description.json", token, "main");
    for (const name of README_CANDIDATES) {
      readme = await getFileContent(repo, name, token, "main");
      if (readme !== null) break;
    }
  } catch (err) {
    console.error(`[license-evidence] ${datasetId}: repository read failed (${errorWords(err)})`);
    return { kind: "unavailable", why: "read_failed" };
  }
  const result = await resolveWorkerLineage({
    datasetDescription: description,
    nemarMetadata: dataset.enrichment_json,
    attestationUpstreamSource: upstreamSourceOf(dataset.attestation),
    readme,
  });
  return { kind: "ok", result };
}

/**
 * The dataset's lineage computed now, or why not, within `deadlineMs`. Never rejects: a fault of
 * any read is `read_failed`, and the deadline is `timeout` (the resolver, which never rejects,
 * finishes in the background and its answer is dropped).
 */
export async function currentDatasetLineage(
  env: Bindings,
  datasetId: string,
  deadlineMs: number = requestLineageDeadlineMs(env),
): Promise<CurrentLineage> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<CurrentLineage>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "unavailable", why: "timeout" }), deadlineMs);
  });
  const work = computeLineage(env, datasetId).catch((err): CurrentLineage => {
    console.error(`[license-evidence] ${datasetId}: lineage not computed (${errorWords(err)})`);
    return { kind: "unavailable", why: "read_failed" };
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** What the request route does with the lineage. */
export type LicenseGate =
  | {
      kind: "refuse";
      outcome:
        | "needs_permission"
        | "share_alike_mismatch"
        | "redistribution_prohibited"
        | "source_is_publication";
      basis: PermissionBasis;
      /** The outcome's message (`LINEAGE_PERMISSION_REQUEST`, filled from closed words). */
      message: string;
    }
  | {
      kind: "pass";
      why:
        | "off"
        | "no_evidence_needed"
        | "unresolved"
        | "covered"
        | "own_files"
        | LineageUnavailable
        | "failed";
    };

/**
 * Whether a publication request may be written, as far as license evidence goes. Refuses only on
 * the deterministic lineage fact: an outcome that needs the depositor's evidence, with sources a
 * permission could name, that no permission recorded for the dataset covers. Never throws.
 */
export async function licenseEvidenceGate(env: Bindings, datasetId: string): Promise<LicenseGate> {
  // The owner's switch (`LICENSE_EVIDENCE_GATE`): off, the request goes through as before and
  // nothing is read.
  if (!licenseEvidenceGateOn(env.LICENSE_EVIDENCE_GATE)) return { kind: "pass", why: "off" };
  try {
    const lineage = await currentDatasetLineage(env, datasetId);
    if (lineage.kind !== "ok") {
      console.warn(`[license-evidence] ${datasetId}: lineage ${lineage.why}; request let through`);
      return { kind: "pass", why: lineage.why };
    }
    const basis = permissionBasisOf(lineage.result);
    if (basis.outcome === "unresolved") return { kind: "pass", why: "unresolved" };
    if (!isDepositorNoticeOutcome(basis.outcome))
      return { kind: "pass", why: "no_evidence_needed" };
    // The dataset's own files are the depositor's to fix and no permission clears them; the
    // resolver lists them only with `unresolved`, so this is a guard, never a refusal.
    if (
      basis.sources.length === 0 ||
      basis.sources.some((s) => DATASET_OWN_FILE_IDS.includes(s.id))
    ) {
      return { kind: "pass", why: "own_files" };
    }
    // Any permission recorded for the dataset counts: the request about to be written is later
    // than every one of them.
    if ((await coveringPermission(env.DB, datasetId, Number.MAX_SAFE_INTEGER, basis)) !== null) {
      return { kind: "pass", why: "covered" };
    }
    return {
      kind: "refuse",
      outcome: basis.outcome,
      basis,
      message: licensePermissionRequest(datasetId, basis.outcome, basis),
    };
  } catch (err) {
    console.error(
      `[license-evidence] ${datasetId}: gate failed (${errorWords(err)}); request let through`,
    );
    return { kind: "pass", why: "failed" };
  }
}
