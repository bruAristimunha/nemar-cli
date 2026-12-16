/**
 * Upload pipeline: resume target resolution and self-match dedup exclusion (#2946).
 *
 * When an interrupted `nemar dataset upload` is re-run, the target private
 * `nm00XXXX` (or sandbox `xx00XXXX`) repository may already exist on NEMAR even
 * if `.nemar/config.json` is absent (e.g., fresh clone or cleared local state).
 * This module resolves the caller's unfinished private repository — from
 * `.nemar/config.json`, an explicit `--resume <id>` flag, or a git `origin`
 * remote pointing at `nemarDatasets/<id>` — verifies ownership and unpublished
 * status, and excludes the target dataset itself from duplicate blockers while
 * preserving real cross-dataset duplicate checks.
 */

import chalk from "chalk";
import ora from "ora";
import { type Dataset, getDataset } from "../api/datasets.js";
import { ApiError, errorDetail } from "../api/errors.js";
import { printStepFailure } from "../cli-output.js";
import type { Config } from "../config.js";
import { type LocalDatasetConfig, readLocalConfig, writeLocalConfig } from "../dataset-config.js";
import { runCommand } from "../git-annex/run-command.js";
import { FAIL, type Step, ok } from "./types.js";

/** Dataset IDs eligible for `nemar dataset upload --resume` (real `nm` or sandbox `xx`). */
export const RESUME_DATASET_ID_RE = /^(?:nm|xx)\d{6}$/;

const NEMAR_REMOTE_URL_RE = /github\.com[:/]nemarDatasets\/((?:nm|xx)\d{6})(?:\.git)?\/?$/i;

const DEFAULT_S3_CONFIG: LocalDatasetConfig["s3_config"] = {
  bucket: "nemar",
  region: "us-east-2",
  public_url: "https://nemar.s3.us-east-2.amazonaws.com",
};

export type ResumeTargetSource = "local-config" | "flag" | "git-remote" | "none";

export interface ResumeTargetResolution {
  config: LocalDatasetConfig | null;
  source: ResumeTargetSource;
}

export type ResumeEligibility =
  | { eligible: true }
  | {
      eligible: false;
      reason: "not-owner" | "already-published" | "not-active" | "withdrawn";
      message: string;
    };

/**
 * Extract a NEMAR dataset ID (`nm######` or `xx######`) from a git remote URL
 * pointing at `nemarDatasets/<id>`. Returns null for any non-NEMAR remote or
 * non-upload prefix (e.g. OpenNeuro imports `on######`).
 */
export function parseNemarDatasetIdFromRemoteUrl(url: string): string | null {
  const match = url.trim().match(NEMAR_REMOTE_URL_RE);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Read `git remote get-url <remoteName>` in `datasetPath` and return its
 * `nemarDatasets/<id>` dataset ID, or null if not a NEMAR dataset remote.
 */
export async function detectNemarDatasetIdFromRemote(
  datasetPath: string,
  remoteName = "origin",
): Promise<string | null> {
  try {
    const { stdout, exitCode } = await runCommand(["git", "remote", "get-url", remoteName], {
      cwd: datasetPath,
      sensitiveOutput: true,
    });
    if (exitCode !== 0 || !stdout.trim()) return null;
    return parseNemarDatasetIdFromRemoteUrl(stdout);
  } catch {
    return null;
  }
}

/**
 * Filter duplicate-check candidates by excluding the active resume target
 * repository itself (case-insensitive dataset ID comparison). Matches against
 * any other repository remain blockers so real cross-dataset duplicates are
 * still rejected.
 */
export function filterBlockingDuplicateMatches<T extends { dataset_id: string }>(
  matches: readonly T[],
  resumeTargetId: string | null | undefined,
): T[] {
  const normalizedTarget = resumeTargetId?.trim().toLowerCase();
  if (!normalizedTarget) return [...matches];
  return matches.filter((m) => m.dataset_id.trim().toLowerCase() !== normalizedTarget);
}

/**
 * Decide whether a fetched NEMAR dataset is an unfinished private repository
 * owned by the authenticated user and therefore eligible as an upload resume
 * target.
 */
export function checkResumeTargetEligibility(
  dataset: Pick<
    Dataset,
    | "dataset_id"
    | "owner_username"
    | "visibility"
    | "concept_doi"
    | "latest_version"
    | "status"
    | "withdrawn_at"
  >,
  authenticatedUsername: string | undefined,
): ResumeEligibility {
  if (dataset.status !== "active") {
    return {
      eligible: false,
      reason: "not-active",
      message: `Dataset ${dataset.dataset_id} has status '${dataset.status}' and cannot be resumed.`,
    };
  }
  if (dataset.withdrawn_at != null) {
    return {
      eligible: false,
      reason: "withdrawn",
      message: `Dataset ${dataset.dataset_id} has been withdrawn and cannot be resumed.`,
    };
  }
  if (
    authenticatedUsername &&
    dataset.owner_username.toLowerCase() !== authenticatedUsername.toLowerCase()
  ) {
    return {
      eligible: false,
      reason: "not-owner",
      message: `Dataset ${dataset.dataset_id} is owned by ${dataset.owner_username}, not ${authenticatedUsername}; cannot resume another user's repository.`,
    };
  }
  if (
    dataset.visibility !== "private" ||
    dataset.concept_doi !== null ||
    (dataset.latest_version != null && dataset.latest_version !== "")
  ) {
    return {
      eligible: false,
      reason: "already-published",
      message: `Dataset ${dataset.dataset_id} is already published; use 'nemar dataset update' instead of 'nemar dataset upload'.`,
    };
  }
  return { eligible: true };
}

/**
 * Construct a `LocalDatasetConfig` from a verified backend `Dataset` record so
 * downstream upload steps (remote integration, upload plan, S3 transfer) can
 * resume seamlessly even when `.nemar/config.json` was missing.
 */
export function buildLocalConfigFromDataset(
  dataset: Pick<Dataset, "dataset_id" | "github_repo" | "created_at">,
  s3Config: LocalDatasetConfig["s3_config"] = DEFAULT_S3_CONFIG,
): LocalDatasetConfig {
  const githubRepo = dataset.github_repo || `nemarDatasets/${dataset.dataset_id}`;
  return {
    dataset_id: dataset.dataset_id,
    github_url: `https://github.com/${githubRepo}`,
    ssh_url: `git@github.com:${githubRepo}.git`,
    s3_prefix: dataset.dataset_id,
    s3_config: { ...s3Config },
    created_at: dataset.created_at || new Date().toISOString(),
  };
}

/**
 * Resolve the upload resume target before remote integration and validation:
 * 1. Honor `.nemar/config.json` if present (rejecting a conflicting `--resume`).
 * 2. Otherwise honor explicit `--resume <id>`, or automatically detect an
 *    existing `origin` remote pointing at `nemarDatasets/<id>`.
 * 3. Verify via the backend that the target is an unfinished private dataset
 *    owned by the authenticated user, and persist `.nemar/config.json` (unless
 *    `--dry-run`) so all subsequent upload steps resume into it cleanly.
 */
export async function resolveResumeTargetStep(
  absolutePath: string,
  options: { resume?: string; datasetId?: string; dryRun?: boolean },
  config: Pick<Config, "username">,
  remoteName = "origin",
): Promise<Step<ResumeTargetResolution>> {
  const rawResume = options.resume?.trim();
  const normalizedResume = rawResume ? rawResume.toLowerCase() : undefined;

  if (normalizedResume && options.datasetId) {
    console.log(chalk.red("Error: Cannot combine --resume with --dataset-id."));
    return FAIL;
  }

  if (normalizedResume && !RESUME_DATASET_ID_RE.test(normalizedResume)) {
    console.log(
      chalk.red(
        `Error: Invalid --resume dataset id "${rawResume}". Expected an nm or xx dataset id (e.g. nm001314).`,
      ),
    );
    return FAIL;
  }

  const localConfig = readLocalConfig(absolutePath);
  if (localConfig) {
    if (normalizedResume && localConfig.dataset_id.toLowerCase() !== normalizedResume) {
      console.log(
        chalk.red(
          `Error: Directory is already configured for ${localConfig.dataset_id}, which conflicts with --resume ${normalizedResume}.`,
        ),
      );
      console.log(
        chalk.dim(
          `  Remove ${absolutePath}/.nemar to switch targets, or omit --resume to continue ${localConfig.dataset_id}.`,
        ),
      );
      return FAIL;
    }
    return ok({ config: localConfig, source: "local-config" });
  }

  let candidateId: string | null = normalizedResume ?? null;
  let source: ResumeTargetSource = normalizedResume ? "flag" : "none";

  if (!candidateId && !options.datasetId) {
    const remoteId = await detectNemarDatasetIdFromRemote(absolutePath, remoteName);
    if (remoteId) {
      candidateId = remoteId;
      source = "git-remote";
    }
  }

  if (!candidateId) {
    return ok({ config: null, source: "none" });
  }

  const sourceLabel = source === "flag" ? "--resume" : "git remote";
  const spinner = ora(`Checking resume target ${candidateId} (${sourceLabel})...`).start();

  let dataset: Dataset;
  try {
    dataset = await getDataset(candidateId);
  } catch (error) {
    printStepFailure(spinner, `Could not resolve resume target ${candidateId}`, error);
    if (error instanceof ApiError && error.statusCode === 404) {
      console.log(
        chalk.yellow(`  Dataset ${candidateId} was not found or you do not have access to it.`),
      );
    } else {
      console.log(chalk.dim(`  ${errorDetail(error)}`));
    }
    return FAIL;
  }

  const eligibility = checkResumeTargetEligibility(dataset, config.username);
  if (!eligibility.eligible) {
    spinner.fail(`Cannot resume upload into ${dataset.dataset_id}`);
    console.log(chalk.red(`  ${eligibility.message}`));
    return FAIL;
  }

  const resumedConfig = buildLocalConfigFromDataset(dataset);
  if (!options.dryRun) {
    writeLocalConfig(absolutePath, resumedConfig);
  }

  spinner.succeed(`Resuming unfinished private dataset ${dataset.dataset_id} (${sourceLabel})`);
  return ok({ config: resumedConfig, source });
}
