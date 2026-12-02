/**
 * The derivative store (portable compute, card V1b; ADR 0123 as amended 2026-11-16; plan D14): a finished
 * pipeline job's product becomes a keyed, retained derivative in a private bucket of its own.
 *
 *   `syncDerivatives`        one bounded pass: free what is due, key the stamps that have no derivative, copy,
 *                            and resolve the decided runs' `stored` checkpoint (`resolveDecidedStored`)
 *   `runComputeDerivativesCron`  the daily call: production only, one `syncDerivatives`
 *   `runComputeDerivativesTickCron`  the storing tick: production only, a smaller keying-and-copy pass every 30 minutes
 *   `promoteDerivative`      `canary` to `catalog` (an administrator), `catalog` to `published` (the owner only),
 *                            and every ancestor its `parent_key` chain names to at least that class
 *   `listDerivatives`, `getDerivativeView`   what an administrator reads
 *
 * THE RULES, each one deliberate:
 *  - DARK UNTIL BOUND. With the derivatives binding or its bucket name absent (or the results or records
 *    binding, or the S3 signer, which a copy needs) every entry point answers `derivatives_unavailable` and
 *    writes nothing. No compute switch is read and none is added: the binding is the switch, and the owner
 *    adds it in a reviewed change.
 *  - THE KEY IS THE CONTRACT'S. `derivativeKey` of `shared/contract/derivatives.ts`, from the stamp's own
 *    columns; the input digest of a Zarr input is RECOMPUTED here with `inputDigestV2` and never the
 *    version 1 `inputDigest`, so nothing is ever keyed under version 1. A first derivative stands: a second
 *    job with the same key adds nothing (`ON CONFLICT(key) DO NOTHING`), while that derivative is copying, stored,
 *    `catalog` or `published`. A key whose `canary` row FAILED or EXPIRED is not held for ever (card C2b, ADR 0148
 *    decision 10): a later stamp of it starts the same row again (`RESTORE_KEY_SQL`) once every object of the
 *    old life is deleted, and the stamp that held it before is remembered as a duplicate held by the new one.
 *  - A STAMP IS KEYED ONLY WHEN EVERY CHECK OF THE ADR HOLDS (`keyStamp`, in the ADR's order). One that fails
 *    a check writes no derivative, is counted under its word and is remembered in `compute_derivative_skips`
 *    so it is not read again; one whose records could not be read is left to the next call. A throw from the
 *    shared contract module ends that one stamp as unkeyable and never the sync.
 *  - IMMUTABLE, AND NEVER DELETED BY CODE WHEN PUBLISHED. Objects are copied once under `d/<key>/`, each
 *    checked against its source by size and etag. Only a `canary` or `catalog` row that is due, or whose
 *    dataset was deleted, is expired: its row is marked `expired` first (one guarded statement that never
 *    selects a `published` row), then its objects are deleted in bounded batches, and the row stays. No
 *    code lowers a class, deletes a row or writes a DOI.
 *  - BOUNDED. A call copies at most `maxObjects` objects (each copy is four subrequests: the source's head,
 *    the copy, the target's head and the count in D1), deletes at most `maxDeletes` keys (a budget of its own,
 *    so a large expiry cannot starve copying, and one R2 delete call takes up to 1,000 keys), and examines at
 *    most `DERIVATIVE_STAMPS_PER_CALL` stamps, because an invocation has a fixed subrequest allowance and the
 *    daily tick shares it. The storing tick (`runComputeDerivativesTickCron`, every 30 minutes) takes a small,
 *    counted share of its own invocation (at most `DERIVATIVE_TICK_SUBREQUEST_CEILING`; the allowance and the
 *    whole tick are counted beside the bounds), so a large product is stored in hours (card C2).
 *    The progress is in D1: `copied` is the copy cursor of a row, a decided stamp leaves the candidate set,
 *    and the rows take turns (`last_attempt_at`).
 *  - ISOLATION. The bucket is reached by this binding and by a server-side copy only; no address is ever
 *    signed for it. `description` (`derivative.json`) is read back by an administrator through the admin
 *    route, and ONE route returns an object's bytes: the public quality route (`routes/quality.ts`, ADR
 *    0137 decision 7), which serves only a file a validated view of a current public derivative declares,
 *    after the dataset's gate and a fresh digest check.
 *  - NOTHING HERE TOUCHES A DOI, GITHUB OR MAIL. A log line carries ids and fixed words, never a path.
 */

import {
  COMPUTE_RECIPES,
  RECIPE_PRODUCT_OUTPUT_PREFIX,
  RECIPE_SERVING_INDEX_COMMIT_FLAG,
  RECIPE_SERVING_INDEX_DELTA_PATH_FLAG,
  RECIPE_SERVING_INDEX_FLAG,
  RECIPE_SOURCE_COMMIT_FLAG,
  type RecipeInput,
  findRecipe,
  recipeCheckpointMap,
  recipeImageDigestArg,
  recipeKeysServingIndex,
  recipeQualityPlugins,
  recipeRequiredOutputs,
} from "../../../shared/compute-recipes.js";
import {
  SERVING_INDEX_CONTAINER_PATH,
  resultsLauncherKey,
  resultsOutputKey,
} from "../../../shared/contract/compute-launch.js";
import { LAUNCHER_FILES, ResultManifestSchema } from "../../../shared/contract/compute.js";
import {
  CANARY_DAYS,
  DerivativeContractError,
  type DerivativeKeyFields,
  type RetentionClass,
  SERVING_INDEX_NONE,
  SERVING_PROFILE_SENTENCE,
  SUPERSEDED_GRACE_DAYS,
  type StoreRowV2,
  derivativeKey,
  derivativeKeyText,
  inputDigestV2,
  validateDerivativeKeyFields,
} from "../../../shared/contract/derivatives.js";
import { AUDIT_IF_PREVIOUS_CHANGED_SQL, auditLogParams } from "../db/audit-log.js";
import type { Bindings } from "../types/bindings.js";
import { VERSION_DOI_SQL } from "./anonymity.js";
import {
  DERIVATIVE_OBJECT_PREFIX,
  RECORD_READ_MAX_BYTES,
  TABLE_READ_MAX_BYTES,
} from "./compute-derivative-constants.js";
import {
  PIPELINE_ELIGIBLE_SQL,
  type PipelineEnv,
  VERSION_TAG_SQL,
  pipelineEligibleSql,
} from "./compute-pipeline-eligibility.js";
import { resolveDecidedStored } from "./compute-pipeline-progress.js";
import { OUTPUTS_BODY_CEILING_BYTES } from "./compute-records.js";
import {
  type ComputeS3,
  ComputeS3Error,
  computeS3,
  copyObject,
  objectKeyProblem,
} from "./compute-s3.js";
import { readDoc, readRecordedSpec } from "./compute-verify.js";
import { isExactProduction } from "./repull-switches.js";

// --- Words and bounds ---------------------------------------------------------------------------------------

/** What a call copies at most when it is not told: each object is one unit. */
export const DERIVATIVE_DEFAULT_MAX_OBJECTS = 100;

/**
 * The most an administrator may ask one call to copy. A copy makes four subrequests (the source's head, the
 * copy, the target's head and the advance of its count in D1) and a Worker invocation makes at most 1,000, so
 * 150 copies are 600 and leave room for the keying reads and the deletes.
 */
export const DERIVATIVE_MAX_OBJECTS = 150;

/** The keys one call deletes at most (one R2 delete call takes up to 1,000), whatever `maxObjects` is. */
export const DERIVATIVE_DELETE_KEYS_PER_CALL = 1000;

/** The turns in a row a copying row may make no progress before it ends `failed` with `copy_failed`. */
export const DERIVATIVE_MAX_ATTEMPTS = 5;

/** The succeeded stamps one call examines at most (about seven reads each, at the worst). */
export const DERIVATIVE_STAMPS_PER_CALL = 20;

/**
 * THE STORING TICK'S BOUNDS (card C2, ADR 0148 decision 9), and the subrequests of the tick it rides.
 *
 * The allowances. Cloudflare's limits page gives Workers Paid 10,000 subrequests an invocation by default
 * (configurable, up to ten million; Free has 50), and every call to D1, R2 or a fetch counts; and D1 takes
 * 1,000 queries an invocation on Workers Paid, a batch counting as one. This Worker sets no `[limits]`, so the
 * defaults apply; a scheduled event is one invocation, and every job the 30-minute tick hands `ctx.waitUntil`
 * shares both.
 *
 * The whole 30-minute tick at its worst, each figure the bound its module states, or its row cap times a few
 * statements and requests where it states none (an estimate, not a measurement):
 *   auto-import 30; identifier-screen watchdog 160 (two passes of 10 rows, mail per admin); pull-request review
 *   watchdog 100 (20 rows); publication-review watchdog 100 (20 rows); auto-deny resume 110 (a scan of 50, 10
 *   denials); identifier sweep 30 (3 dispatches); its weekly report 15; re-pull advance 90 (stated: 62
 *   statements and 25 GitHub requests, plus a token); compute advance 800 (stated, four Tapis lists of 10);
 *   cancellations 40; upload expiry 40 (10 rows); runner leases 600 (seven steps of 10 rows, verifies and
 *   copies the dearest); ACCESS reports 35 (10 rows); hold reaper 300 (25 rows a list, Tapis lookups); tenant
 *   sweep 165 (five pages, 25 jobs); logout retries 25 (20 deliveries); this pass at most
 *   `DERIVATIVE_TICK_SUBREQUEST_CEILING`. About 2,950 in all: inside 10,000, and over 1,000 even without this
 *   pass. While Tapis is parked (ADR 0118, amendment of 2026-11-14) the four Tapis jobs (advance,
 *   cancellations, reaper, tenant sweep) list nothing and cost a few statements, and the rest is about 1,650.
 *
 * So this pass takes a small, FIXED share: `derivativeTickWorstCase()` counts it from the bounds below, a test
 * pins it at or under 300 and measures real passes against it, about a tenth of the tick's worst. Of those, the
 * D1 queries (`derivativeTickWorstCaseD1()`) are at most 100, a tenth of D1's 1,000.
 * 48 ticks a day move 2,400 objects: a 1,500-file product is stored in 30 ticks, about 15 hours, where the
 * daily pass alone took about 15 days.
 */
export const DERIVATIVE_TICK_MAX_OBJECTS = 50;

/** The stamps the storing tick examines at most. */
export const DERIVATIVE_TICK_STAMPS = 2;

/** The copying rows the storing tick works on at most. */
export const DERIVATIVE_TICK_ROWS = 3;

/** What the storing tick may spend at most, in subrequests (`derivativeTickWorstCase`). */
export const DERIVATIVE_TICK_SUBREQUEST_CEILING = 300;

/**
 * The subrequests of one storing pass at its worst, from its bounds. Each D1 statement or batch, R2 call and
 * server-side copy is one:
 *   the candidate scan, the copying-row scan and the stored-checkpoint scan, 1 each;
 *   a stamp: its specification (1), recordings table (2), record (2) and manifest (2) read, then the insert and
 *     the read of the row that holds its key, and at the dearest (no holder) the dataset read and the skip: 11;
 *   a copying row: its turn and its manifest (3), and its end at the dearest, the description (the record 2, the
 *     version 1, the put 1), the store 1 and a late object dropped (2): 10 (a failure is 4: the statement, and a
 *     listing, a delete and a count of its own key);
 *   an object: the source's head, the copy, the target's head and the count, 4;
 *   a run's stored checkpoint resolved, up to the stamps and rows of the pass, 5 each.
 */
export function derivativeTickWorstCase(
  bounds: { stamps: number; rows: number; objects: number } = {
    stamps: DERIVATIVE_TICK_STAMPS,
    rows: DERIVATIVE_TICK_ROWS,
    objects: DERIVATIVE_TICK_MAX_OBJECTS,
  },
): number {
  return (
    3 +
    11 * bounds.stamps +
    10 * bounds.rows +
    4 * bounds.objects +
    5 * (bounds.stamps + bounds.rows)
  );
}

/**
 * The D1 queries of one storing pass at its worst (a batch is one): the three scans; a stamp's insert, holder
 * read and dataset read and skip (4); a copying row's turn, version read, store and late-object read (4); an
 * object's count (1); a stored checkpoint resolved (5).
 */
export function derivativeTickWorstCaseD1(
  bounds: { stamps: number; rows: number; objects: number } = {
    stamps: DERIVATIVE_TICK_STAMPS,
    rows: DERIVATIVE_TICK_ROWS,
    objects: DERIVATIVE_TICK_MAX_OBJECTS,
  },
): number {
  return (
    3 + 4 * bounds.stamps + 4 * bounds.rows + bounds.objects + 5 * (bounds.stamps + bounds.rows)
  );
}

/** The failed or expired rows one call cleans at most. */
export const DERIVATIVE_ROWS_PER_CLEANUP = 10;

/** The description a stored derivative carries, beside its files. */
export const DERIVATIVE_DESCRIPTION_FILE = "derivative.json";

/** The first field of the description, so a reader knows which definition it is. */
export const DERIVATIVE_DESCRIPTION_FORMAT = "nemar.derivative.v1";

/** The audit actions of this store: shape and counts only, never a path. */
export const DERIVATIVE_PROMOTE_AUDIT_ACTION = "compute.derivative.promoted";
export const DERIVATIVE_SYNC_AUDIT_ACTION = "compute.derivatives.sync";

// Declared in the leaf module the progress and quality modules read them from (no import cycle), and
// re-exported here for the callers that always took them from the store.
export { DERIVATIVE_OBJECT_PREFIX, RECORD_READ_MAX_BYTES, TABLE_READ_MAX_BYTES };

/** The most JSON the record's `process` block may be for the description to carry it. */
const PROCESS_BLOCK_MAX_BYTES = 16 * 1024;

/**
 * The failure codes of a recording that a rerun under the same key could differ on (ADR 0123 decision 7): a
 * memory kill, a fault of the recipe's own, the disk, the time budget. A deterministic failure (`load_failed`,
 * `ica_degenerate`) is keyed.
 */
export const TRANSIENT_RECORDING_CODES: readonly string[] = Object.freeze([
  "out_of_memory",
  "internal_error",
  "disk_error",
  "time_budget",
]);

/**
 * Why a stamp is not keyed, one fixed word each. The first group is the ADR's (decision 7, as card V1b item 9
 * orders it); the second is what this store itself cannot read or write. `field` of a refusal is logged
 * beside the word, never in it.
 */
export const UNKEYABLE_WORDS = [
  "no_input_digest",
  "spec_unreadable",
  "recording_subset",
  "table_unreadable",
  "transient_failure",
  "record_unreadable",
  "stores_unread",
  "no_stores_content",
  "stores_differ",
  "undigestable",
  "digest_mismatch",
  "key_invalid",
  "manifest_unreadable",
  "derivative_name_taken",
  "recipe_unknown",
  "dataset_gone",
  "serving_index_unattested",
] as const;

export type UnkeyableWord = (typeof UNKEYABLE_WORDS)[number];

/** What a stamp is remembered as in the skip log: an unkeyable word, or a second stamp of one key. */
export type SkipWord = UnkeyableWord | "duplicate_key";

/** The words a derivative row says it failed with. */
export const DERIVATIVE_FAILURE_WORDS = ["copy_mismatch", "source_missing", "copy_failed"] as const;

export type DerivativeFailure = (typeof DERIVATIVE_FAILURE_WORDS)[number];

export type DerivativeState = "copying" | "stored" | "failed" | "expired";

export interface DerivativeRow {
  key: string;
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  engine: string;
  input: RecipeInput;
  profile: "serving" | "archive";
  input_digest: string;
  /**
   * The ninth field of a version 2 key (ADR 0140): `none` or `sha256:<64 hex>` for a recipe that keys the
   * serving index on the archive input, null for every other row (whose key is version 1).
   */
  serving_index: string | null;
  /**
   * The plugins the row's recipe version runs at its `quality` checkpoint, as a JSON array, recorded when
   * the row is made; null for a row made before the column existed (the quality route serves none of it).
   */
  quality_plugins: string | null;
  image_digest: string;
  job_id: string;
  stamp_id: number;
  state: DerivativeState;
  retention: RetentionClass;
  failure: string | null;
  copied: number;
  object_count: number;
  bytes: number;
  attempts: number;
  last_attempt_at: string | null;
  ended_at: string | null;
  created_at: string;
  stored_at: string | null;
  superseded_at: string | null;
  expires_at: string | null;
  doi: string | null;
  /**
   * The key of the derivative this one's run started from (ADR 0148 decision 5, migration 0171), from its
   * stamp; null for a run that started from no parent.
   */
  parent_key: string | null;
}

export const DERIVATIVE_COLUMNS = `key, dataset_id, version, recipe, recipe_version, engine, input, profile,
  input_digest, serving_index, quality_plugins, image_digest, job_id, stamp_id, state, retention, failure, copied, object_count, bytes,
  attempts, last_attempt_at, ended_at, created_at, stored_at, superseded_at, expires_at, doi, parent_key`;

// --- Availability -------------------------------------------------------------------------------------------

const present = (value: string | undefined): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * Whether the derivatives bucket is bound and named: what every read entry point needs. The name must not be
 * the records or the results bucket's own (the signer refuses it too): those are presignable, and the results
 * bucket expires its objects.
 */
export function derivativesBound(env: Bindings): boolean {
  const name = env.COMPUTE_DERIVATIVES_BUCKET_NAME;
  return (
    Boolean(env.COMPUTE_DERIVATIVES) &&
    present(name) &&
    name.trim() !== env.COMPUTE_RECORDS_BUCKET_NAME?.trim() &&
    name.trim() !== env.COMPUTE_RESULTS_BUCKET_NAME?.trim()
  );
}

/** What a sync reaches: the three buckets by binding and the signer for the server-side copy. */
interface Stores {
  results: R2Bucket;
  records: R2Bucket;
  derivatives: R2Bucket;
  s3: ComputeS3;
}

/** The stores a sync needs, or null when any is missing (the store is then dark and writes nothing). */
function storesOf(env: Bindings): Stores | null {
  const s3 = computeS3(env);
  if (
    !derivativesBound(env) ||
    !env.COMPUTE_DERIVATIVES ||
    !env.COMPUTE_RESULTS ||
    !env.COMPUTE_RECORDS ||
    !s3 ||
    s3.derivatives === null
  ) {
    return null;
  }
  return {
    results: env.COMPUTE_RESULTS,
    records: env.COMPUTE_RECORDS,
    derivatives: env.COMPUTE_DERIVATIVES,
    s3,
  };
}

// --- The product ----------------------------------------------------------------------------------------------

/** One file of a job's product: where it is in the results bucket, and where it goes under the key. */
export interface ProductFile {
  /** The manifest's path, `product/<relative path>`. */
  source: string;
  /** The path under `d/<key>/`. */
  path: string;
  size: number;
  sha256: string;
}

type ProductRead = { kind: "ok"; files: ProductFile[] } | { kind: "absent" } | { kind: "invalid" };

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The files of a job's product, from the launcher's manifest in the results bucket, sorted by path (the
 * order `copied` counts in). The product is what the manifest lists under `product/`; the manifest names
 * every output of the job and its own job id, which must be this job's. A throw of the bucket is the
 * caller's (a transient fault).
 */
export async function readProductFiles(results: R2Bucket, jobId: string): Promise<ProductRead> {
  const doc = await readDoc(
    results,
    resultsLauncherKey(jobId, LAUNCHER_FILES.manifest),
    ResultManifestSchema,
    OUTPUTS_BODY_CEILING_BYTES,
  );
  if (doc.kind !== "ok") return { kind: doc.kind };
  if (doc.value.job_id !== jobId) return { kind: "invalid" };
  const files: ProductFile[] = [];
  const seen = new Set<string>();
  for (const f of doc.value.files) {
    if (!f.path.startsWith(RECIPE_PRODUCT_OUTPUT_PREFIX)) continue;
    const path = f.path.slice(RECIPE_PRODUCT_OUTPUT_PREFIX.length);
    if (path.length === 0 || seen.has(path)) return { kind: "invalid" };
    seen.add(path);
    files.push({ source: f.path, path, size: f.size, sha256: f.sha256 });
  }
  if (files.length === 0) return { kind: "invalid" };
  files.sort((a, b) => compareCodeUnits(a.path, b.path));
  return { kind: "ok", files };
}

const objectKeyOf = (key: string, path: string): string =>
  `${DERIVATIVE_OBJECT_PREFIX}${key}/${path}`;

const prefixOf = (key: string): string => `${DERIVATIVE_OBJECT_PREFIX}${key}/`;

// --- Keying ----------------------------------------------------------------------------------------------------

/** A succeeded stamp that has a finished job and no derivative, as the scan reads it. */
interface CandidateStamp {
  id: number;
  dataset_id: string;
  version: string;
  recipe: string;
  recipe_version: string;
  engine: string;
  input: RecipeInput;
  job_id: string;
  input_digest: string | null;
  spec_digest: string;
  /** The parent's key the stamp records (migration 0171), null for a run with no parent. */
  parent_key: string | null;
}

type Keying =
  | {
      kind: "keyed";
      fields: DerivativeKeyFields;
      key: string;
      imageDigest: string;
      objectCount: number;
      bytes: number;
    }
  | { kind: "unkeyable"; word: UnkeyableWord; field?: string }
  | { kind: "later" };

const unkeyable = (word: UnkeyableWord, field?: string): Keying =>
  field === undefined ? { kind: "unkeyable", word } : { kind: "unkeyable", word, field };

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Accept any parsed JSON value: the checks below read only what they name. */
const anyJson = {
  safeParse: (value: unknown) => ({ success: true as const, data: value }),
};

/** The text of a bucket object, at most `maxBytes`: absent, too large, or the text. A bucket throw is the caller's. */
async function readText(
  bucket: R2Bucket,
  key: string,
  maxBytes: number,
): Promise<{ kind: "ok"; text: string } | { kind: "absent" } | { kind: "invalid" }> {
  const head = await bucket.head(key);
  if (!head) return { kind: "absent" };
  if (head.size > maxBytes) return { kind: "invalid" };
  const object = await bucket.get(key);
  if (!object) return { kind: "absent" };
  return { kind: "ok", text: await object.text() };
}

/** Whether the recordings table has a row with a code a rerun could differ on; null when it cannot be read. */
function tableHasTransientCode(text: string): boolean | null {
  const lines = text.split("\n");
  const header = (lines[0] ?? "").replace(/\r$/, "").split("\t");
  const at = header.indexOf("code");
  if (at < 0) return null;
  for (let i = 1; i < lines.length; i++) {
    const line = (lines[i] ?? "").replace(/\r$/, "");
    if (line === "") continue;
    const code = line.split("\t")[at];
    if (code !== undefined && TRANSIENT_RECORDING_CODES.includes(code)) return true;
  }
  return false;
}

/** Every value a specification's arguments hand with `flag` (the flag and its value, or `flag=value`). */
function flagValues(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === flag) out.push(args[i + 1] ?? "");
    else if (a.startsWith(`${flag}=`)) out.push(a.slice(flag.length + 1));
  }
  return out;
}

/** Every value a specification's arguments hand as `--source-commit`. */
const handedSourceCommits = (args: readonly string[]): string[] =>
  flagValues(args, RECIPE_SOURCE_COMMIT_FLAG);

/**
 * Decide one stamp, in the order of ADR 0123 decision 7 and card V1b item 9, the first check that fails
 * deciding the word: the stamp states a digest; the spec names no `--recording`; a BIDS stamp's digest is the
 * commit the spec hands as `--source-commit`, when it hands one; no row of the recordings
 * table has a transient code; for a Zarr input the record's `stores_unread` is an empty list, its
 * `stores_content` a non-empty list, the paths of its rows exactly its `stores` (each once), and the
 * RECOMPUTED `inputDigestV2` of those rows equals the record's `input_digest` and the stamp's; last, the eight
 * key fields are accepted by the contract's validator. Every function of the shared contract module may throw
 * `DerivativeContractError`, and here that is one stamp's `undigestable` or `key_invalid`, never the sync's.
 * A bucket that throws is `later`: nothing is decided from what could not be read.
 */
export async function keyStamp(stores: Stores, stamp: CandidateStamp): Promise<Keying> {
  if (stamp.input_digest === null) return unkeyable("no_input_digest");
  const recipe = findRecipe(stamp.recipe);
  if (recipe === null) return unkeyable("recipe_unknown");
  try {
    // 1. The spec: a subset run would take its full run's key, and the record cannot say it was one.
    const spec = await readRecordedSpec(stores.records, {
      id: stamp.job_id,
      spec_digest: stamp.spec_digest,
    });
    if (spec === null) return unkeyable("spec_unreadable");
    const argv = [...(spec.command ?? []), ...spec.args];
    if (argv.some((a) => a === "--recording" || a.startsWith("--recording="))) {
      return unkeyable("recording_subset");
    }
    const imageDigest = recipeImageDigestArg(spec.args);
    if (imageDigest === null) return unkeyable("spec_unreadable");
    // A recipe that keys the serving index on this input (ADR 0140, ADR 0141): the value is what the
    // dispatcher RECORDED in the specification, never what the record claims. A staged index is keyed by its
    // digest, and the arguments must hand the run that copy (the flag once, at the path the launcher places
    // it); a run with none staged is keyed `none`, and must name no index. Anything else names an index the
    // platform cannot attest (`serving_index_unattested`): it is not keyed, rather than keyed as if it had
    // none and colliding with one that had.
    let servingIndex: string | undefined;
    if (recipeKeysServingIndex(recipe, stamp.input)) {
      const flagged = argv.filter(
        (a) => a === RECIPE_SERVING_INDEX_FLAG || a.startsWith(`${RECIPE_SERVING_INDEX_FLAG}=`),
      ).length;
      const staged = spec.serving_index;
      if (staged !== undefined && "sha256" in staged) {
        const at = spec.args.indexOf(RECIPE_SERVING_INDEX_FLAG);
        if (flagged !== 1 || at < 0 || spec.args[at + 1] !== SERVING_INDEX_CONTAINER_PATH) {
          return unkeyable("serving_index_unattested");
        }
        // An index admitted ahead of its tag (ADR 0144) is handed with the TAG's commit, the one its admission
        // was compared with, and attested with the index's own commit and the recorded number of changed paths;
        // the index's commit is provenance and is not keyed. An index of the tag's own commit is attested by
        // nothing.
        const ahead = staged.ahead_of_tag;
        const attested = flagValues(spec.args, RECIPE_SERVING_INDEX_COMMIT_FLAG);
        const deltaPaths = flagValues(spec.args, RECIPE_SERVING_INDEX_DELTA_PATH_FLAG);
        if (ahead !== undefined) {
          const handed = handedSourceCommits(spec.args);
          if (
            handed.length !== 1 ||
            handed[0] !== ahead.tag_commit ||
            attested.length !== 1 ||
            attested[0] !== ahead.index_commit ||
            deltaPaths.length !== ahead.changed_path_count
          ) {
            return unkeyable("serving_index_unattested");
          }
        } else if (attested.length > 0 || deltaPaths.length > 0) {
          return unkeyable("serving_index_unattested");
        }
        servingIndex = `sha256:${staged.sha256}`;
      } else {
        // No index staged: nothing names one, and nothing attests one.
        if (
          flagged > 0 ||
          flagValues(spec.args, RECIPE_SERVING_INDEX_COMMIT_FLAG).length > 0 ||
          flagValues(spec.args, RECIPE_SERVING_INDEX_DELTA_PATH_FLAG).length > 0
        ) {
          return unkeyable("serving_index_unattested");
        }
        servingIndex = SERVING_INDEX_NONE;
      }
    }
    // A BIDS stamp's `git:` digest is the commit its record states. When the dispatcher handed the run a commit
    // (`--source-commit` in the RECORDED specification, ADR 0143), the digest must be exactly that commit: a
    // record that states another, or a specification that hands two, is `digest_mismatch`, never keyed as if
    // the run had read what it claims. A specification from before the dispatcher handed one is not checked.
    if (stamp.input === "bids") {
      const handed = handedSourceCommits(spec.args);
      if (handed.length > 1 || (handed.length === 1 && stamp.input_digest !== `git:${handed[0]}`)) {
        return unkeyable("digest_mismatch");
      }
    }

    // 2. The recordings table, every row: a rerun under the same key could differ on a transient code.
    const wanted = recipeRequiredOutputs(recipe);
    const table = await readText(
      stores.results,
      resultsOutputKey(stamp.job_id, wanted.table),
      TABLE_READ_MAX_BYTES,
    );
    if (table.kind !== "ok") return unkeyable("table_unreadable");
    const transient = tableHasTransientCode(table.text);
    if (transient === null) return unkeyable("table_unreadable");
    if (transient) return unkeyable("transient_failure");

    // 3. The recipe's own record.
    const recordDoc = await readDoc(
      stores.results,
      resultsOutputKey(stamp.job_id, wanted.record),
      anyJson,
      RECORD_READ_MAX_BYTES,
    );
    if (recordDoc.kind !== "ok") return unkeyable("record_unreadable");
    const nemar = asObject(asObject(asObject(recordDoc.value)?.extensions)?.nemar);

    // 4. A Zarr input: what the run read must be shown whole, and its digest recomputed, version 2 only.
    if (stamp.input === "zarr") {
      const block = asObject(nemar?.input);
      const unread = block?.stores_unread;
      if (!Array.isArray(unread) || unread.length !== 0) return unkeyable("stores_unread");
      const rows = block?.stores_content;
      if (!Array.isArray(rows) || rows.length === 0) return unkeyable("no_stores_content");
      const paths: string[] = [];
      for (const row of rows) {
        const path = asObject(row)?.path;
        if (typeof path !== "string") return unkeyable("stores_differ");
        paths.push(path);
      }
      const named = block?.stores;
      if (!Array.isArray(named) || named.some((p) => typeof p !== "string")) {
        return unkeyable("stores_differ");
      }
      const wantedPaths = [...(named as string[])].sort(compareCodeUnits);
      const gotPaths = [...paths].sort(compareCodeUnits);
      if (
        wantedPaths.length !== gotPaths.length ||
        wantedPaths.some((p, i) => p !== gotPaths[i]) ||
        new Set(gotPaths).size !== gotPaths.length
      ) {
        return unkeyable("stores_differ");
      }
      let digest: string;
      try {
        digest = await inputDigestV2(rows as StoreRowV2[]);
      } catch (err) {
        if (err instanceof DerivativeContractError) return unkeyable("undigestable", err.field);
        throw err;
      }
      if (block?.input_digest !== digest || stamp.input_digest !== digest) {
        return unkeyable("digest_mismatch");
      }
    }

    // 5. The eight fields, and the key. A BIDS stamp's `git:` digest is the stamp's own and is not recomputed.
    const fields = {
      dataset: stamp.dataset_id,
      version: stamp.version,
      recipe: stamp.recipe,
      recipe_version: stamp.recipe_version,
      engine: stamp.engine,
      input: stamp.input,
      profile: stamp.input === "zarr" ? "serving" : "archive",
      input_digest: stamp.input_digest,
      ...(servingIndex === undefined ? {} : { serving_index: servingIndex }),
    };
    const checked = validateDerivativeKeyFields(fields);
    if (!checked.ok) return unkeyable("key_invalid", checked.field);
    let key: string;
    try {
      key = await derivativeKey(checked.fields);
    } catch (err) {
      if (err instanceof DerivativeContractError) return unkeyable("key_invalid", err.field);
      throw err;
    }

    // 6. The product: what the manifest lists under `product/`, every name one the bucket can hold.
    const product = await readProductFiles(stores.results, stamp.job_id);
    if (product.kind !== "ok") return unkeyable("manifest_unreadable");
    let bytes = 0;
    for (const f of product.files) {
      if (f.path === DERIVATIVE_DESCRIPTION_FILE) return unkeyable("derivative_name_taken");
      if (objectKeyProblem(objectKeyOf(key, f.path)) !== null)
        return unkeyable("manifest_unreadable");
      bytes += f.size;
    }
    if (!Number.isSafeInteger(bytes)) return unkeyable("manifest_unreadable");
    return {
      kind: "keyed",
      fields: checked.fields,
      key,
      imageDigest,
      objectCount: product.files.length,
      bytes,
    };
  } catch (err) {
    if (err instanceof DerivativeContractError) return unkeyable("key_invalid", err.field);
    console.error(
      `[compute-derivatives] key_read_failed stamp=${stamp.id} error=${err instanceof Error ? err.name : typeof err}`,
    );
    return { kind: "later" };
  }
}

/**
 * The plugins a recipe version runs at its `quality` checkpoint, as the JSON the row keeps, or null when the
 * registry does not hold that version (the quality route then serves no view of the derivative).
 */
export function qualityPluginsOf(recipe: string, recipeVersion: string): string | null {
  const map = recipeCheckpointMap(recipe, recipeVersion);
  return map === null ? null : JSON.stringify(recipeQualityPlugins({ checkpoints: map }));
}

/**
 * A recipe version's checkpoint map, `[{checkpoint, steps}]` in the registry's order without `stored`, as
 * the JSON the row keeps (migration 0160), or null when the registry does not hold that version. A
 * recording's outcomes are read through it (`quality-processing.ts`), so a derivative made by a version the
 * registry has since moved past is still read with its own version's map.
 */
export function checkpointMapOf(recipe: string, recipeVersion: string): string | null {
  const map = recipeCheckpointMap(recipe, recipeVersion);
  return map === null
    ? null
    : JSON.stringify(map.map((c) => ({ checkpoint: c.checkpoint, steps: [...c.steps] })));
}

// --- Statements ---------------------------------------------------------------------------------------------------

/**
 * The stamps to decide: succeeded, with a finished job, no derivative of their own and no decision in the
 * skip log, not waiting on the cleanup of a failed or expired canary row of their tuple and input digest (whose
 * key a restore would take once its objects are gone, card C2b; such a stamp would only be read and left
 * `later`, and a few of them would fill the tick's window). The match is the key's fields the stamp carries:
 * the profile follows from the input, and the serving index of a recipe that keys it is in the specification,
 * not the stamp, so a stamp of the same tuple and digest with another serving index also waits, for the same
 * bound, which is accepted rather than a read of every candidate's specification. And whose dataset STILL passes the pipeline eligibility predicate (one that was unpublished, withdrawn,
 * made anonymous or tombstoned after its job finished is neither keyed nor copied), oldest first. `?1` the most
 * to read.
 */
const candidateStampsSql = (
  eligible: string,
): string => `SELECT s.id, s.dataset_id, s.version, s.recipe, s.recipe_version, s.engine,
       s.input, s.job_id, s.input_digest, j.spec_digest, s.parent_key
  FROM compute_pipeline_stamps s JOIN compute_jobs j ON j.id = s.job_id
 WHERE s.state = 'succeeded' AND j.state = 'finished'
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives d WHERE d.stamp_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM compute_derivative_skips k WHERE k.stamp_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives w
     WHERE w.dataset_id = s.dataset_id AND w.version = s.version AND w.recipe = s.recipe
       AND w.input = s.input AND w.state IN ('failed', 'expired')
       AND w.recipe_version = s.recipe_version AND w.engine = s.engine AND w.input_digest = s.input_digest
       AND w.retention = 'canary' AND w.copied > 0)
   AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = s.dataset_id AND ${eligible})
 ORDER BY s.id ASC LIMIT ?1`;

/** The production text of the scan; an environment gets its own through {@link derivativeSql}. */
export const CANDIDATE_STAMPS_SQL = candidateStampsSql(PIPELINE_ELIGIBLE_SQL);

/**
 * Make a derivative's row: `?1` key, `?2` dataset, `?3` version, `?4` recipe, `?5` recipe version, `?6` engine,
 * `?7` input, `?8` profile, `?9` input digest, `?10` image digest, `?11` job, `?12` stamp, `?13` file count,
 * `?14` bytes, `?15` the serving index of a version 2 key (null for a version 1 key), `?16` the recipe version's
 * quality plugins as a JSON array, `?17` its checkpoint map (each null when the registry does not hold that
 * version) and `?18` the parent's key the stamp records (null for none). A second job with the same key adds
 * nothing: the first derivative stands (unless that row has failed or expired, `RESTORE_KEY_SQL`). And nothing is made
 * for a dataset that is gone or no longer eligible (a deletion or an unpublish between the scan and the insert): a derivative of a deleted dataset
 * must not outlive the deletion's dating of its rows.
 */
const insertDerivativeSql = (eligible: string): string => `INSERT INTO compute_derivatives
  (key, dataset_id, version, recipe, recipe_version, engine, input, profile, input_digest, image_digest,
   job_id, stamp_id, object_count, bytes, serving_index, quality_plugins, checkpoint_map, parent_key)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18
   WHERE EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = ?2 AND ${eligible})
  ON CONFLICT(key) DO NOTHING`;

export const INSERT_DERIVATIVE_SQL = insertDerivativeSql(PIPELINE_ELIGIBLE_SQL);

/**
 * A later run stores again a key whose row has FAILED or EXPIRED (card C2b, ADR 0148 decision 10): the row takes
 * the new stamp's job, stamp and product and starts a new life, `copying` from 0 with no date, no failure and no
 * turns. Only a `canary` row is taken (a `failed` row is always one; an `expired` `catalog` row, superseded or
 * dated by its dataset's deletion, keeps its key held), never a `copying` or `stored` row and never a `catalog`
 * or `published` one, and only once the row's count is 0 (`copied = 0`), so no old object and no late copy can
 * stand under the new life's prefix. The count reaches 0 when the daily pass's cleanup (at most 1,000 keys and
 * 10 rows a pass, oldest row first) lists the prefix empty at a pass a day or more after the row ended: a day at
 * the least, and longer while the cleanup has a backlog or its deletes fail (`RESTORE_WAITING_SQL` says so). `?10` is the stamp the row held when it was read, so two calls cannot both take it. The
 * key, its eight or nine fields and the retention class are unchanged. `?1` key, `?2` job, `?3` stamp, `?4`
 * image digest, `?5` file count, `?6` bytes, `?7` quality plugins, `?8` checkpoint map, `?9` parent key.
 */
/** How long a stamp may wait on a cleanup before the daily pass says so at warning level. */
export const RESTORE_WAIT_WARN_DAYS = 3;

/**
 * The stamps the scan passes over because a canary row of their tuple and input digest is still being cleaned,
 * whose row ended more than `RESTORE_WAIT_WARN_DAYS` days ago (its deletes keep failing, or the cleanup has a
 * backlog): how many, and the oldest wait in days. The daily pass logs it, so a held key is seen, not silent.
 */
export const RESTORE_WAITING_SQL = `SELECT COUNT(*) AS stamps,
       CAST(MAX(julianday('now') - julianday(w.ended_at)) AS INTEGER) AS days
  FROM compute_pipeline_stamps s JOIN compute_derivatives w
    ON w.dataset_id = s.dataset_id AND w.version = s.version AND w.recipe = s.recipe AND w.input = s.input
   AND w.recipe_version = s.recipe_version AND w.engine = s.engine AND w.input_digest = s.input_digest
 WHERE s.state = 'succeeded'
   AND NOT EXISTS (SELECT 1 FROM compute_derivatives d WHERE d.stamp_id = s.id)
   AND NOT EXISTS (SELECT 1 FROM compute_derivative_skips k WHERE k.stamp_id = s.id)
   AND w.state IN ('failed', 'expired') AND w.retention = 'canary' AND w.copied > 0
   AND w.ended_at <= datetime('now', '-${RESTORE_WAIT_WARN_DAYS} days')`;

const restoreKeySql = (eligible: string): string => `UPDATE compute_derivatives
   SET job_id = ?2, stamp_id = ?3, image_digest = ?4, object_count = ?5, bytes = ?6, quality_plugins = ?7,
       checkpoint_map = ?8, parent_key = ?9, state = 'copying', failure = NULL, copied = 0, attempts = 0,
       last_attempt_at = NULL, ended_at = NULL, created_at = datetime('now'), stored_at = NULL,
       superseded_at = NULL, expires_at = NULL
 WHERE key = ?1 AND stamp_id = ?10 AND state IN ('failed', 'expired') AND retention = 'canary'
   AND copied = 0 AND doi IS NULL
   AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id AND ${eligible})`;

export const RESTORE_KEY_SQL = restoreKeySql(PIPELINE_ELIGIBLE_SQL);

/**
 * After a restore, the stamp that held the row before is remembered as a second stamp of the key, held by the new
 * one, so its run's views read the derivative that now holds the key (`DERIVATIVE_STAMP_OF_SQL`) and the scan
 * never meets it again. Only when the row is now the new stamp's. `?1` key, `?2` new stamp, `?3` old stamp.
 */
export const RESTORE_SKIP_OLD_SQL = `INSERT OR IGNORE INTO compute_derivative_skips (stamp_id, word, held_by)
  SELECT ?3, 'duplicate_key', ?2
   WHERE EXISTS (SELECT 1 FROM compute_derivatives WHERE key = ?1 AND stamp_id = ?2)
     AND NOT EXISTS (SELECT 1 FROM compute_derivatives WHERE stamp_id = ?3)`;

/**
 * After a restore, every earlier duplicate of the key that the old stamp held is held by the new one. `?1` key,
 * `?2` new stamp, `?3` old stamp.
 */
export const RESTORE_REPOINT_SQL = `UPDATE compute_derivative_skips SET held_by = ?2
 WHERE word = 'duplicate_key' AND held_by = ?3
   AND EXISTS (SELECT 1 FROM compute_derivatives WHERE key = ?1 AND stamp_id = ?2)`;

/**
 * Give the rows of one recipe version that have no checkpoint map (made before migration 0160) that
 * version's map: `?1` the map as JSON, `?2` the recipe, `?3` its version. Only a NULL map is written; a
 * recorded one is never replaced.
 */
export const FILL_CHECKPOINT_MAP_SQL = `UPDATE compute_derivatives SET checkpoint_map = ?1
  WHERE checkpoint_map IS NULL AND recipe = ?2 AND recipe_version = ?3`;

/**
 * The stamp whose derivative a run of stamp alias `s` reads (ADR 0118, amendment of 2026-11-30): the run's own, or,
 * for any stamp the store skipped as `duplicate_key` (an administrator's rerun that read what an earlier run read,
 * or any other second stamp of a key), the stamp of the derivative that held its key when the skip was written
 * (`compute_derivative_skips.held_by`, migration 0169). The holder is recorded, not matched: two derivatives of one
 * tuple and input digest can differ in a key field the stamp does not carry (the serving index a run of the archive
 * was handed), so matching the tuple could name either. NULL when there is neither, and for a skip written before
 * 0169 (its holder was not recorded).
 */
export const DERIVATIVE_STAMP_OF_SQL = (s: string): string => `COALESCE(
    (SELECT o.stamp_id FROM compute_derivatives o WHERE o.stamp_id = ${s}.id),
    (SELECT k.held_by FROM compute_derivative_skips k
      WHERE k.stamp_id = ${s}.id AND k.word = 'duplicate_key'))`;

/**
 * Remember a stamp decided without a derivative. `?1` the stamp, `?2` the word, `?3` for `duplicate_key` the stamp
 * of the derivative that holds the key (NULL for every other word). Not for a stamp that has a derivative of its
 * own (a second call made it between the read and here): its row says what became of it.
 */
export const SKIP_STAMP_SQL = `INSERT OR IGNORE INTO compute_derivative_skips (stamp_id, word, held_by)
  SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM compute_derivatives WHERE stamp_id = ?1)`;

/**
 * Mark every row that is due `expired`, in one statement: not a `published` row, ever, and only a row with a
 * date that has passed. The row's objects are deleted afterwards (`CLEAN_ROWS_SQL`); `copied` becomes the
 * number of objects that may stand, an upper bound, and `ended_at` says when.
 */
export const EXPIRE_DUE_SQL = `UPDATE compute_derivatives
   SET state = 'expired', copied = object_count, ended_at = datetime('now')
 WHERE retention <> 'published' AND state IN ('copying', 'stored')
   AND expires_at IS NOT NULL AND expires_at <= datetime('now')`;

/**
 * Rows that are failed or expired and may still have objects under their prefix, oldest first. `?1` the most.
 * `settled` is 1 once a day has passed since the row ended: only then may an empty listing set `copied` to 0,
 * because a copy that was in flight when the row ended (a copy times out after 30 seconds) can land an object
 * after the first empty listing.
 */
export const CLEAN_ROWS_SQL = `SELECT key, copied,
       (ended_at IS NULL OR ended_at <= datetime('now', '-1 days')) AS settled
  FROM compute_derivatives
 WHERE state IN ('failed', 'expired') AND copied > 0 ORDER BY created_at ASC, key ASC LIMIT ?1`;

/**
 * Rows still copying that nothing has dated (a dated row is expiring, not copying), the row that was worked
 * on longest ago first (a row never worked on first), so rows take turns. `?1` the most.
 */
export const COPYING_ROWS_SQL = `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives
 WHERE state = 'copying' AND expires_at IS NULL
 ORDER BY last_attempt_at IS NOT NULL, last_attempt_at ASC, created_at ASC, key ASC LIMIT ?1`;

/** A row's turn: when the sync last worked on it. `?1` key. */
export const TOUCH_ROW_SQL = `UPDATE compute_derivatives SET last_attempt_at = datetime('now')
 WHERE key = ?1 AND state = 'copying'`;

/** A turn that made no progress for a reason that may pass (a read or a copy that could not be done). `?1` key. */
export const NOTE_FAILED_TURN_SQL = `UPDATE compute_derivatives SET attempts = attempts + 1
 WHERE key = ?1 AND state = 'copying'`;

/**
 * Count one more file copied: only the caller that holds the count, so two syncs cannot both advance it, and
 * never on a row that has been dated (a deletion's dating, or an expiry, ends the copy). Progress sets the
 * failed turns back to 0.
 */
export const ADVANCE_COPIED_SQL = `UPDATE compute_derivatives SET copied = copied + 1, attempts = 0
 WHERE key = ?1 AND state = 'copying' AND copied = ?2 AND expires_at IS NULL`;

/** End a copying row `failed` with a word; its objects are cleaned afterwards. `?1` key, `?2` word. */
export const FAIL_ROW_SQL = `UPDATE compute_derivatives
   SET state = 'failed', failure = ?2, copied = object_count, ended_at = datetime('now')
 WHERE key = ?1 AND state = 'copying'`;

/**
 * Store a row whose files are all copied and whose description is written, and date its life: `canary`
 * expires `CANARY_DAYS` after it is stored. Both times are one `datetime('now')`.
 */
export const STORE_ROW_SQL = `UPDATE compute_derivatives
   SET state = 'stored', stored_at = datetime('now'),
       expires_at = datetime('now', '+${CANARY_DAYS} days')
 WHERE key = ?1 AND state = 'copying' AND copied = object_count AND expires_at IS NULL`;

/**
 * A promotion needs a derivative that is still LIVE: a row whose date has passed (a canary past its 30 days
 * that the sync has not swept yet, or one a dataset's deletion dated to now) is already going and is never
 * kept by a promotion, and neither is a row whose dataset is gone or no longer passes the pipeline eligibility
 * predicate (unpublished, withdrawn, anonymous, tombstoned). A canary always has a date, so for
 * `catalog` the date must be in the future; `published` is raised from a catalog row, which has none or a
 * future one (a superseded row).
 */
const liveSql = (eligible: string): string =>
  `AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id AND ${eligible})`;

/** `canary` to `catalog`, only a stored canary row that is not yet due. `?1` key. */
const promoteCatalogSql = (
  eligible: string,
): string => `UPDATE compute_derivatives SET retention = 'catalog', expires_at = NULL
 WHERE key = ?1 AND retention = 'canary' AND state = 'stored'
   AND expires_at > datetime('now') ${liveSql(eligible)}`;

export const PROMOTE_CATALOG_SQL = promoteCatalogSql(PIPELINE_ELIGIBLE_SQL);

/**
 * A `catalog` row that a kept row names as its parent is never dated by a supersede (ADR 0148 decision 11): a
 * `published` row, or a `catalog` row not itself superseded, keeps its parents. A parent is let go only once
 * every child that names it is superseded or gone.
 */
const NOT_A_KEPT_PARENT_SQL = `NOT EXISTS (SELECT 1 FROM compute_derivatives k
     WHERE k.parent_key = compute_derivatives.key AND k.state = 'stored'
       AND (k.retention = 'published' OR (k.retention = 'catalog' AND k.superseded_at IS NULL)))`;

/**
 * A later `catalog` row supersedes every other one of its dataset, recipe, input and profile: it is dated
 * `SUPERSEDED_GRACE_DAYS` ahead, once, unless a kept row names it as its parent. It runs right after the
 * promotion's audit row and only if that inserted one, which it does only if the promotion changed a row
 * (`changes()`), so a promotion that matched nothing supersedes nothing. `?1` dataset, `?2` recipe, `?3` input,
 * `?4` profile, `?5` the promoted key.
 */
export const SUPERSEDE_CATALOG_SQL = `UPDATE compute_derivatives
   SET superseded_at = datetime('now'), expires_at = datetime('now', '+${SUPERSEDED_GRACE_DAYS} days')
 WHERE dataset_id = ?1 AND recipe = ?2 AND input = ?3 AND profile = ?4
   AND retention = 'catalog' AND superseded_at IS NULL AND key <> ?5
   AND ${NOT_A_KEPT_PARENT_SQL} AND changes() > 0`;

/**
 * The supersede of an ancestor a promotion raised to `catalog`: the same rule, run at the end of the batch (after
 * the child's own supersede, so an earlier child the promotion dated no longer keeps its parent) and only if the
 * child now stands at `catalog`, which it can only have reached in this batch. `?1` to `?5` as above, `?6` the
 * child's key.
 */
export const SUPERSEDE_ANCESTOR_SQL = `UPDATE compute_derivatives
   SET superseded_at = datetime('now'), expires_at = datetime('now', '+${SUPERSEDED_GRACE_DAYS} days')
 WHERE dataset_id = ?1 AND recipe = ?2 AND input = ?3 AND profile = ?4
   AND retention = 'catalog' AND superseded_at IS NULL AND key <> ?5
   AND ${NOT_A_KEPT_PARENT_SQL}
   AND EXISTS (SELECT 1 FROM compute_derivatives c WHERE c.key = ?6 AND c.retention = 'catalog')`;

/** `catalog` to `published`, only a stored catalog row that is not due; it never expires after this. `?1` key. */
const promotePublishedSql = (
  eligible: string,
): string => `UPDATE compute_derivatives SET retention = 'published', expires_at = NULL
 WHERE key = ?1 AND retention = 'catalog' AND state = 'stored'
   AND (expires_at IS NULL OR expires_at > datetime('now')) ${liveSql(eligible)}`;

export const PROMOTE_PUBLISHED_SQL = promotePublishedSql(PIPELINE_ELIGIBLE_SQL);

/**
 * The four eligibility-bound statements of an environment: production's text, or, in a recognized
 * non-production environment, the one over the widened predicate that lets the compute fixture through.
 * Built per call from the (precomputed) predicate text; the exported constants are production's.
 */
export function derivativeSql(env: PipelineEnv) {
  const eligible = pipelineEligibleSql(env);
  return {
    candidates: candidateStampsSql(eligible),
    insert: insertDerivativeSql(eligible),
    restore: restoreKeySql(eligible),
    promoteCatalog: promoteCatalogSql(eligible),
    promotePublished: promotePublishedSql(eligible),
  };
}

const BY_KEY_SQL = `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives WHERE key = ?1`;

const looksUnique = (err: unknown, column: string): boolean =>
  new RegExp(`UNIQUE constraint failed: compute_derivatives\\.${column}\\b`, "i").test(String(err));

// --- The sync ------------------------------------------------------------------------------------------------------

export interface DerivativeSyncCounts {
  /** Stamps read for keying. */
  examined: number;
  /** Derivative rows made. */
  created: number;
  /** Failed or expired rows a later stamp of their key started again (card C2b). */
  restored: number;
  /** Stamps whose key a first derivative already holds: nothing was added. */
  duplicate: number;
  /** Stamps skipped, by fixed word (`UnkeyableWord`). */
  derivative_unkeyable: Partial<Record<UnkeyableWord, number>>;
  /** Objects copied this call. */
  copied: number;
  /** Rows that became `stored`. */
  stored: number;
  /** Rows that ended `failed`. */
  failed: number;
  /** Rows marked `expired`. */
  expired: number;
  /** Objects deleted this call, expiry and failure together. */
  deleted: number;
  /** Stamps or rows left to the next call because a read or a copy could not be done. */
  later: number;
  /** Stamps or rows whose handling threw (a database fault, say): left as they were. */
  errored: number;
}

export type DerivativeSyncResult =
  | ({ available: true } & DerivativeSyncCounts)
  | { available: false };

const emptyCounts = (): DerivativeSyncCounts => ({
  examined: 0,
  created: 0,
  restored: 0,
  duplicate: 0,
  derivative_unkeyable: {},
  copied: 0,
  stored: 0,
  failed: 0,
  expired: 0,
  deleted: 0,
  later: 0,
  errored: 0,
});

interface Budget {
  left: number;
}

/** The two budgets of a call: objects copied, and keys deleted (a budget of its own, see the header). */
interface Budgets {
  copies: Budget;
  deletes: Budget;
  /**
   * What a row that fails during the pass cleans: every failed or expired row with objects left (`all`, the
   * daily pass), or only its own key (`own`, the storing tick, whose subrequests are counted per row).
   */
  cleanup: "all" | "own";
}

const errorName = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/**
 * Delete up to the budget's worth of keys under a prefix, in one batch of at most 1,000, and say whether
 * none can be left. A throw is the caller's.
 */
async function deleteSome(
  bucket: R2Bucket,
  prefix: string,
  budget: Budget,
): Promise<{ deleted: number; done: boolean }> {
  const limit = Math.min(1000, budget.left);
  if (limit < 1) return { deleted: 0, done: false };
  const listed = await bucket.list({ prefix, limit });
  const keys = listed.objects.map((o) => o.key);
  if (keys.length === 0) return { deleted: 0, done: true };
  await bucket.delete(keys);
  budget.left -= keys.length;
  return { deleted: keys.length, done: !listed.truncated };
}

/**
 * Delete the objects of failed and expired rows, a bounded number a call, and count each row down. An empty
 * listing sets `copied` to 0 only once a day has passed since the row ended (`settled`): before that the row
 * is listed again by a later sync, because a copy that was in flight when it ended can land after this one.
 */
async function cleanRows(
  stores: Stores,
  db: D1Database,
  budget: Budget,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const rows = (
    await db
      .prepare(CLEAN_ROWS_SQL)
      .bind(DERIVATIVE_ROWS_PER_CLEANUP)
      .all<{ key: string; copied: number; settled: number }>()
  ).results;
  for (const row of rows) {
    if (budget.left < 1) return;
    await cleanRow(stores, db, row, budget, counts);
  }
}

/**
 * Delete one batch of a failed or expired row's objects and count the row down (at most three subrequests: the
 * listing, the delete and the count). `settled` as in {@link cleanRows}.
 */
async function cleanRow(
  stores: Stores,
  db: D1Database,
  row: { key: string; settled: number },
  budget: Budget,
  counts: DerivativeSyncCounts,
): Promise<void> {
  try {
    const { deleted, done } = await deleteSome(stores.derivatives, prefixOf(row.key), budget);
    counts.deleted += deleted;
    if (!done) {
      await db
        .prepare(
          "UPDATE compute_derivatives SET copied = MAX(copied - ?2, 1) WHERE key = ?1 AND state IN ('failed', 'expired')",
        )
        .bind(row.key, deleted)
        .run();
    } else if (row.settled === 1) {
      await db
        .prepare(
          "UPDATE compute_derivatives SET copied = 0 WHERE key = ?1 AND state IN ('failed', 'expired')",
        )
        .bind(row.key)
        .run();
    }
  } catch (err) {
    console.error(
      `[compute-derivatives] clean_failed key=${row.key.slice(0, 12)} error=${errorName(err)}`,
    );
    counts.errored++;
  }
}

/** Remember a stamp decided without a derivative, and count it under its word. */
async function skipStamp(
  db: D1Database,
  stamp: CandidateStamp,
  word: SkipWord,
  counts: DerivativeSyncCounts,
  field?: string,
  heldBy: number | null = null,
): Promise<void> {
  await db.prepare(SKIP_STAMP_SQL).bind(stamp.id, word, heldBy).run();
  if (word === "duplicate_key") {
    counts.duplicate++;
    return;
  }
  counts.derivative_unkeyable[word] = (counts.derivative_unkeyable[word] ?? 0) + 1;
  // The field of the refusal is logged BESIDE the word, never in it, and never a value.
  console.warn(
    `[compute-derivatives] derivative_unkeyable stamp=${stamp.id} dataset=${stamp.dataset_id} word=${word}${
      field === undefined ? "" : ` field=${field}`
    }`,
  );
}

/** The row that holds a key, as the scan reads it after an insert that added nothing. */
interface HeldRow {
  stamp_id: number;
  state: DerivativeState;
  retention: RetentionClass;
  copied: number;
}

/** Whether a row that holds a key may be started again by a later stamp of it (`RESTORE_KEY_SQL`). */
const restorable = (row: HeldRow): boolean =>
  (row.state === "failed" || row.state === "expired") && row.retention === "canary";

/**
 * Decide up to `limit` stamps (at most `DERIVATIVE_STAMPS_PER_CALL`), each in its own try so one bad one cannot
 * hold the rest.
 */
async function keyNewStamps(
  env: Bindings,
  stores: Stores,
  db: D1Database,
  counts: DerivativeSyncCounts,
  limit: number,
): Promise<void> {
  const sql = derivativeSql(env);
  const candidates = (await db.prepare(sql.candidates).bind(limit).all<CandidateStamp>()).results;
  for (const stamp of candidates) {
    counts.examined++;
    try {
      const decision = await keyStamp(stores, stamp);
      if (decision.kind === "later") {
        counts.later++;
        continue;
      }
      if (decision.kind === "unkeyable") {
        await skipStamp(db, stamp, decision.word, counts, decision.field);
        continue;
      }
      const f = decision.fields;
      let inserted: D1Result;
      try {
        inserted = await db
          .prepare(sql.insert)
          .bind(
            decision.key,
            f.dataset,
            f.version,
            f.recipe,
            f.recipe_version,
            f.engine,
            f.input,
            f.profile,
            f.input_digest,
            decision.imageDigest,
            stamp.job_id,
            stamp.id,
            decision.objectCount,
            decision.bytes,
            f.serving_index ?? null,
            qualityPluginsOf(f.recipe, f.recipe_version),
            checkpointMapOf(f.recipe, f.recipe_version),
            stamp.parent_key,
          )
          .run();
      } catch (err) {
        // Another call made this stamp's own row between the read and the insert: it is made, not an error.
        if (!looksUnique(err, "stamp_id")) throw err;
        counts.duplicate++;
        continue;
      }
      if ((inserted.meta?.changes ?? 0) > 0) {
        counts.created++;
        continue;
      }
      // Nothing was added: the key is held by a first derivative, the dataset is gone, or the dataset became
      // ineligible (unpublished or withdrawn) between the scan and this insert. Only the first two are final: an
      // ineligible dataset can become eligible again, so its stamp is left undecided for a later scan, which
      // applies the same eligibility rule and keys it once the dataset qualifies.
      // The holder's stamp is recorded with the skip, so a run's views read the derivative that holds its key.
      const held = await db
        .prepare(
          "SELECT stamp_id, state, retention, copied FROM compute_derivatives WHERE key = ?1",
        )
        .bind(decision.key)
        .first<HeldRow>();
      // A key whose row failed or expired is not held for ever (card C2b): a later stamp of it starts the row
      // again, once its old objects are gone. Until then the stamp is left undecided and met again.
      if (held && restorable(held)) {
        if (held.copied > 0) {
          counts.later++;
          continue;
        }
        const restored = await db.batch([
          db
            .prepare(sql.restore)
            .bind(
              decision.key,
              stamp.job_id,
              stamp.id,
              decision.imageDigest,
              decision.objectCount,
              decision.bytes,
              qualityPluginsOf(f.recipe, f.recipe_version),
              checkpointMapOf(f.recipe, f.recipe_version),
              stamp.parent_key,
              held.stamp_id,
            ),
          db.prepare(RESTORE_SKIP_OLD_SQL).bind(decision.key, stamp.id, held.stamp_id),
          db.prepare(RESTORE_REPOINT_SQL).bind(decision.key, stamp.id, held.stamp_id),
        ]);
        if ((restored[0]?.meta?.changes ?? 0) > 0) {
          counts.restored++;
          console.log(
            `[compute-derivatives] derivative_restored key=${decision.key.slice(0, 12)} dataset=${stamp.dataset_id} was=${held.state}`,
          );
        } else {
          // Another call took the row first, or the dataset became ineligible: decided by a later scan.
          counts.later++;
        }
        continue;
      }
      if (!held) {
        const exists = await db
          .prepare("SELECT 1 AS present FROM datasets WHERE dataset_id = ?1")
          .bind(stamp.dataset_id)
          .first<{ present: number }>();
        if (exists) continue;
      }
      if (held) await skipStamp(db, stamp, "duplicate_key", counts, undefined, held.stamp_id);
      else await skipStamp(db, stamp, "dataset_gone", counts);
    } catch (err) {
      console.error(`[compute-derivatives] stamp_failed stamp=${stamp.id} error=${errorName(err)}`);
      counts.errored++;
    }
  }
}

/** End a copying row `failed` with a word and clean what it had copied, within what is left of the budget. */
async function failRow(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  word: DerivativeFailure,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
): Promise<void> {
  const ended = await db.prepare(FAIL_ROW_SQL).bind(row.key, word).run();
  if ((ended.meta?.changes ?? 0) > 0) {
    counts.failed++;
    console.warn(
      `[compute-derivatives] derivative_failed key=${row.key.slice(0, 12)} dataset=${row.dataset_id} word=${word}`,
    );
  }
  // The tick cleans only the row it just ended (one listing and delete, no scan of the other ended rows); the
  // daily pass cleans whatever is left, this row included, on its own budget.
  if (budgets.cleanup === "own") {
    if (budgets.deletes.left > 0) {
      await cleanRow(stores, db, { key: row.key, settled: 0 }, budgets.deletes, counts);
    }
    return;
  }
  await cleanRows(stores, db, budgets.deletes, counts);
}

/**
 * A turn that made no progress for a reason that may pass (a copy the interface refused, a target the binding
 * does not see): counted `later`, and the row stays `copying` to be tried again, until it has failed
 * `DERIVATIVE_MAX_ATTEMPTS` turns in a row, when it ends `failed` with `copy_failed` and is no longer a copying
 * row for good. `attempts` is the count as it stands after this call's own progress.
 */
async function failedTurn(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  attempts: number,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
): Promise<void> {
  counts.later++;
  if (attempts + 1 >= DERIVATIVE_MAX_ATTEMPTS) {
    await failRow(stores, db, row, "copy_failed", budgets, counts);
    return;
  }
  await db.prepare(NOTE_FAILED_TURN_SQL).bind(row.key).run();
}

/**
 * A copy that landed after its row ended must not be forgotten: when the count could not be advanced (or the
 * row could not be stored) and the row has meanwhile ended `failed` or `expired`, the object just written is
 * deleted, because the cleanup of that row may already have listed its prefix for the last time.
 */
async function dropLateObject(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  objectKey: string,
): Promise<void> {
  const now = await getDerivative(db, row.key);
  if (now !== null && (now.state === "failed" || now.state === "expired")) {
    await stores.derivatives.delete(objectKey);
  }
}

/** `derivative.json`: what the derivative is, so it never stands without saying what it was made from. */
async function describe(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  files: ProductFile[],
): Promise<string | null> {
  const recipe = findRecipe(row.recipe);
  if (recipe === null) return null;
  const wanted = recipeRequiredOutputs(recipe);
  const recordDoc = await readDoc(
    stores.results,
    resultsOutputKey(row.job_id, wanted.record),
    anyJson,
    RECORD_READ_MAX_BYTES,
  );
  if (recordDoc.kind !== "ok") return null;
  const stated = asObject(asObject(asObject(recordDoc.value)?.extensions)?.nemar)?.process;
  const processBlock =
    asObject(stated) !== null && JSON.stringify(stated).length <= PROCESS_BLOCK_MAX_BYTES
      ? stated
      : null;
  // The version DOI is read through the repository's one rule (`VERSION_DOI_SQL`, which withholds it from an
  // anonymous dataset: its identifier is reserved and does not resolve), never by hand. The description is
  // an administrator's, but a citation that names an unresolvable identifier would be wrong all the same.
  const versionRow = await db
    .prepare(
      `SELECT ${VERSION_DOI_SQL} FROM dataset_versions dv JOIN datasets d ON d.dataset_id = dv.dataset_id
        WHERE dv.dataset_id = ?1 AND ${VERSION_TAG_SQL("dv.version")} = ?2
        ORDER BY dv.id ASC LIMIT 1`,
    )
    .bind(row.dataset_id, row.version)
    .first<{ doi: string | null }>();
  const doi =
    typeof versionRow?.doi === "string" && /^10\.[0-9]{4,9}\/[!-~]{1,200}$/.test(versionRow.doi)
      ? versionRow.doi
      : null;
  const fields: DerivativeKeyFields = {
    dataset: row.dataset_id,
    version: row.version,
    recipe: row.recipe,
    recipe_version: row.recipe_version,
    engine: row.engine,
    input: row.input,
    profile: row.profile,
    input_digest: row.input_digest,
    ...(row.serving_index === null ? {} : { serving_index: row.serving_index }),
  };
  const citation = `Derived from ${row.dataset_id} version ${row.version}${
    doi === null ? "" : ` (DOI ${doi})`
  } by NEMAR's ${row.recipe} ${row.recipe_version}.`;
  const description: Record<string, unknown> = {
    format: DERIVATIVE_DESCRIPTION_FORMAT,
    key_text: derivativeKeyText(fields),
    key: row.key,
    GeneratedBy: {
      recipe: row.recipe,
      recipe_version: row.recipe_version,
      engine: row.engine,
      image_digest: row.image_digest,
      job_id: row.job_id,
      process: processBlock,
    },
    SourceDatasets: [{ id: row.dataset_id, version: row.version, doi }],
    Profile: row.profile,
    ...(row.profile === "serving" ? { Description: SERVING_PROFILE_SENTENCE } : {}),
    Citation: citation,
    files: files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })),
  };
  return `${JSON.stringify(description, null, 2)}\n`;
}

/** Copy a copying row's files within the budget, each checked, and store it when all are in and described. */
async function copyRow(
  stores: Stores,
  db: D1Database,
  row: DerivativeRow,
  budgets: Budgets,
  counts: DerivativeSyncCounts,
): Promise<void> {
  // The row's turn: rows are worked on by the longest wait, so ten that cannot be copied starve nothing.
  await db.prepare(TOUCH_ROW_SQL).bind(row.key).run();
  const product = await readProductFiles(stores.results, row.job_id);
  if (product.kind !== "ok") return failRow(stores, db, row, "source_missing", budgets, counts);
  const files = product.files;
  if (files.length !== row.object_count) {
    return failRow(stores, db, row, "copy_mismatch", budgets, counts);
  }
  let copied = row.copied;
  let attempts = row.attempts;
  while (copied < files.length && budgets.copies.left > 0) {
    const file = files[copied] as ProductFile;
    const sourceKey = resultsOutputKey(row.job_id, file.source);
    const targetKey = objectKeyOf(row.key, file.path);
    const source = await stores.results.head(sourceKey);
    if (!source) return failRow(stores, db, row, "source_missing", budgets, counts);
    // The platform verified the declared sizes when the job ended; a source that no longer says so is not copied.
    if (source.size !== file.size) {
      return failRow(stores, db, row, "copy_mismatch", budgets, counts);
    }
    try {
      await copyObject(
        stores.s3,
        { bucket: "results", key: sourceKey },
        { bucket: "derivatives", key: targetKey },
      );
    } catch (err) {
      if (!(err instanceof ComputeS3Error)) throw err;
      // The code and the HTTP status of the refusal: the message holds no key and no secret.
      console.error(
        `[compute-derivatives] copy_failed key=${row.key.slice(0, 12)} code=${err.code}${
          err.status === undefined ? "" : ` status=${err.status}`
        }`,
      );
      return failedTurn(stores, db, row, attempts, budgets, counts);
    }
    budgets.copies.left--;
    const target = await stores.derivatives.head(targetKey);
    if (!target) {
      // A copy the interface accepted that the binding cannot see: the binding and the bucket name do not
      // name one bucket, or the store is slow to show it. That is not a bad copy, so the row is not failed
      // for it (a failed row is final for its key): it waits and is tried again.
      console.error(`[compute-derivatives] target_missing key=${row.key.slice(0, 12)}`);
      return failedTurn(stores, db, row, attempts, budgets, counts);
    }
    if (target.size !== source.size || target.etag !== source.etag) {
      return failRow(stores, db, row, "copy_mismatch", budgets, counts);
    }
    const advanced = await db.prepare(ADVANCE_COPIED_SQL).bind(row.key, copied).run();
    if ((advanced.meta?.changes ?? 0) === 0) {
      // Another call, or an expiry, or a dataset's deletion, took the row: this call stops on it, and an object
      // it just wrote under a row that has ended is not left behind.
      await dropLateObject(stores, db, row, targetKey);
      return;
    }
    copied++;
    attempts = 0;
    counts.copied++;
  }
  if (copied < files.length) return;
  const text = await describe(stores, db, row, files);
  if (text === null) return failRow(stores, db, row, "source_missing", budgets, counts);
  const descriptionKey = objectKeyOf(row.key, DERIVATIVE_DESCRIPTION_FILE);
  await stores.derivatives.put(descriptionKey, text, {
    httpMetadata: { contentType: "application/json" },
  });
  const stored = await db.prepare(STORE_ROW_SQL).bind(row.key).run();
  if ((stored.meta?.changes ?? 0) > 0) counts.stored++;
  else await dropLateObject(stores, db, row, descriptionKey);
}

export interface DerivativeSyncOptions {
  /** Objects copied at most this call. Default 100, at most `DERIVATIVE_MAX_OBJECTS`. */
  maxObjects?: number;
  /** Keys deleted at most this call, a budget of its own. Default and most `DERIVATIVE_DELETE_KEYS_PER_CALL`. */
  maxDeletes?: number;
  /** Stamps examined at most this call. Default and most `DERIVATIVE_STAMPS_PER_CALL`. */
  maxStamps?: number;
  /** Copying rows worked on at most this call. Default and most `DERIVATIVE_ROWS_PER_CLEANUP`. */
  maxRows?: number;
  /**
   * False for the storing tick (`runComputeDerivativesTickCron`): no expiry, no cleanup of failed or expired rows
   * and no checkpoint-map fill, which stay the daily pass's; a row that fails during the pass has one batch of its
   * own objects deleted and nothing else. Default true.
   */
  retention?: boolean;
}

/** A requested bound as a whole number from 1 to `most`, the default when none was asked for. */
const bounded = (requested: number | undefined, fallback: number, most: number): number => {
  const value = requested ?? fallback;
  return Math.max(1, Math.min(most, Number.isFinite(value) ? Math.floor(value) : 1));
};

/**
 * One bounded pass over the store: mark what is due `expired` and delete the objects of failed and expired rows,
 * decide the stamps that have no derivative (a row for each keyable one), copy, and resolve the `stored`
 * checkpoint of the runs whose derivative is decided. Nothing here throws for a stamp or a row: each is handled
 * in its own try and counted. With the store dark it answers
 * `{ available: false }` and writes nothing.
 */
export async function syncDerivatives(
  env: Bindings,
  options: DerivativeSyncOptions = {},
): Promise<DerivativeSyncResult> {
  const stores = storesOf(env);
  if (stores === null) return { available: false };
  const budgets: Budgets = {
    copies: {
      left: bounded(options.maxObjects, DERIVATIVE_DEFAULT_MAX_OBJECTS, DERIVATIVE_MAX_OBJECTS),
    },
    deletes: {
      left: bounded(
        options.maxDeletes,
        DERIVATIVE_DELETE_KEYS_PER_CALL,
        DERIVATIVE_DELETE_KEYS_PER_CALL,
      ),
    },
    cleanup: options.retention === false ? "own" : "all",
  };
  const db = env.DB;
  const counts = emptyCounts();
  const maxStamps = bounded(
    options.maxStamps,
    DERIVATIVE_STAMPS_PER_CALL,
    DERIVATIVE_STAMPS_PER_CALL,
  );
  const retention = options.retention !== false;
  const maxRows = bounded(
    options.maxRows,
    DERIVATIVE_ROWS_PER_CLEANUP,
    DERIVATIVE_ROWS_PER_CLEANUP,
  );

  // 1. What is due goes: the date passes (or the dataset was deleted), the row stays. Deleting has a budget
  //    of its own, so a large expiry cannot take the copies' turn.
  if (retention) {
    try {
      const due = await db.prepare(EXPIRE_DUE_SQL).run();
      counts.expired = due.meta?.changes ?? 0;
      await cleanRows(stores, db, budgets.deletes, counts);
    } catch (err) {
      console.error(`[compute-derivatives] expire_failed error=${errorName(err)}`);
      counts.errored++;
    }

    // 1a. Stamps held back by a cleanup that has taken too long are said, at warning level.
    try {
      const waiting = await db
        .prepare(RESTORE_WAITING_SQL)
        .first<{ stamps: number; days: number | null }>();
      if (waiting !== null && waiting.stamps > 0) {
        console.warn(
          `[compute-derivatives] restore_waiting stamps=${waiting.stamps} oldest_days=${waiting.days ?? 0}`,
        );
      }
    } catch (err) {
      console.error(`[compute-derivatives] restore_waiting_failed error=${errorName(err)}`);
      counts.errored++;
    }

    // 1b. A row made before migration 0160 has no checkpoint map: one whose recipe version the registry still
    //     holds gets that version's map, so its recordings' outcomes are read after the registry moves on.
    try {
      let filled = 0;
      for (const recipe of COMPUTE_RECIPES) {
        const map = checkpointMapOf(recipe.name, recipe.version);
        if (map === null) continue;
        const done = await db
          .prepare(FILL_CHECKPOINT_MAP_SQL)
          .bind(map, recipe.name, recipe.version)
          .run();
        filled += done.meta?.changes ?? 0;
      }
      if (filled > 0) console.log(`[compute-derivatives] checkpoint_maps_filled rows=${filled}`);
    } catch (err) {
      console.error(`[compute-derivatives] checkpoint_map_fill_failed error=${errorName(err)}`);
      counts.errored++;
    }
  }

  // 2. The stamps that have no derivative are decided, and a keyable one gets its row.
  try {
    await keyNewStamps(env, stores, db, counts, maxStamps);
  } catch (err) {
    console.error(`[compute-derivatives] scan_failed error=${errorName(err)}`);
    counts.errored++;
  }

  // 3. Rows copy, the row that waited longest first, with what is left of the copy budget.
  try {
    const rows = (await db.prepare(COPYING_ROWS_SQL).bind(maxRows).all<DerivativeRow>()).results;
    for (const row of rows) {
      if (budgets.copies.left < 1) break;
      try {
        await copyRow(stores, db, row, budgets, counts);
      } catch (err) {
        console.error(
          `[compute-derivatives] row_failed key=${row.key.slice(0, 12)} error=${errorName(err)}`,
        );
        counts.errored++;
        // A turn that threw is a turn without progress: it counts toward the row's tries.
        await db
          .prepare(NOTE_FAILED_TURN_SQL)
          .bind(row.key)
          .run()
          .catch(() => undefined);
      }
    }
  } catch (err) {
    console.error(`[compute-derivatives] copy_scan_failed error=${errorName(err)}`);
    counts.errored++;
  }

  // 4. Each run whose derivative is now decided (a skip logged, a row stored, failed or expired) has its `stored`
  //    checkpoint resolved now, as many as this pass can have decided, so the grid, the coverage and a run's
  //    detail (which never sync) read the decision at once; the stamp sync resolves any left over. It never
  //    throws: a row that cannot be resolved is logged and counted by it.
  const stored = await resolveDecidedStored(db, maxStamps + maxRows);
  counts.errored += stored.errored;
  return { available: true, ...counts };
}

/**
 * The daily call: production only (it refuses anywhere else by itself, and the cron places it in the
 * production block too), one `syncDerivatives` with the default budget. Null when it did not run.
 */
export async function runComputeDerivativesCron(
  env: Bindings,
): Promise<DerivativeSyncResult | null> {
  if (!isExactProduction(env)) return null;
  const result = await syncDerivatives(env, { maxObjects: DERIVATIVE_DEFAULT_MAX_OBJECTS });
  return result.available ? result : null;
}

/**
 * The storing tick (card C2, plan finding F3, ADR 0148 decision 9): a pass on the 30-minute tick, so a large
 * product reaches `stored` in hours and not in weeks of daily passes. It keys at most `DERIVATIVE_TICK_STAMPS`
 * stamps, works on at most `DERIVATIVE_TICK_ROWS` copying rows and copies at most `DERIVATIVE_TICK_MAX_OBJECTS`
 * objects (at most `DERIVATIVE_TICK_SUBREQUEST_CEILING` subrequests, see the bounds). It runs no expiry, no
 * cleanup of ended rows and no checkpoint-map fill, which stay the daily pass's; a row it ends `failed` has one
 * batch of its own objects deleted and nothing else. Production only, like the daily pass: it refuses anywhere
 * else by itself, and the tick places it in the production block. Null when it did not run.
 */
export async function runComputeDerivativesTickCron(
  env: Bindings,
): Promise<DerivativeSyncResult | null> {
  if (!isExactProduction(env)) return null;
  const result = await syncDerivatives(env, {
    maxObjects: DERIVATIVE_TICK_MAX_OBJECTS,
    maxStamps: DERIVATIVE_TICK_STAMPS,
    maxRows: DERIVATIVE_TICK_ROWS,
    retention: false,
  });
  return result.available ? result : null;
}

/**
 * The one log line of a pass, only when something happened: which pass (`tick` or `daily`) and counts, never a
 * key or a path.
 */
export function derivativesLogLine(
  result: DerivativeSyncResult,
  pass: "tick" | "daily",
): { level: "error" | "log"; line: string } | null {
  if (!result.available) return null;
  const unkeyable = Object.values(result.derivative_unkeyable).reduce((a, b) => a + (b ?? 0), 0);
  const active =
    result.created +
    result.restored +
    result.duplicate +
    unkeyable +
    result.copied +
    result.stored +
    result.failed +
    result.expired +
    result.deleted +
    result.later +
    result.errored;
  if (active === 0) return null;
  return {
    level: result.errored > 0 ? "error" : "log",
    line:
      `[compute-derivatives] pass=${pass} examined=${result.examined} created=${result.created} restored=${result.restored} duplicate=${result.duplicate} ` +
      `unkeyable=${unkeyable} copied=${result.copied} stored=${result.stored} failed=${result.failed} ` +
      `expired=${result.expired} deleted=${result.deleted} later=${result.later} errored=${result.errored}`,
  };
}

// --- Reading -------------------------------------------------------------------------------------------------------

/** The most rows a listing returns. */
export const DERIVATIVE_LIST_MAX = 200;

/** A dataset's derivatives (or every one), newest first. */
export async function listDerivatives(
  db: D1Database,
  filter: { dataset?: string; limit?: number },
): Promise<DerivativeRow[]> {
  const limit = Math.min(DERIVATIVE_LIST_MAX, Math.max(1, filter.limit ?? 50));
  const statement =
    filter.dataset === undefined
      ? db
          .prepare(
            `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives ORDER BY created_at DESC, key ASC LIMIT ?1`,
          )
          .bind(limit)
      : db
          .prepare(
            `SELECT ${DERIVATIVE_COLUMNS} FROM compute_derivatives WHERE dataset_id = ?1
              ORDER BY created_at DESC, key ASC LIMIT ?2`,
          )
          .bind(filter.dataset, limit);
  return (await statement.all<DerivativeRow>()).results;
}

export async function getDerivative(db: D1Database, key: string): Promise<DerivativeRow | null> {
  return db.prepare(BY_KEY_SQL).bind(key).first<DerivativeRow>();
}

/**
 * One derivative as an administrator reads it: its row and, when it is stored, its description (`derivative.json`
 * parsed). A description that cannot be read is `null`, and nothing else of the bucket is ever returned.
 */
export async function getDerivativeView(
  env: Bindings,
  key: string,
): Promise<{ row: DerivativeRow; description: unknown } | null> {
  const row = await getDerivative(env.DB, key);
  if (row === null) return null;
  let description: unknown = null;
  if (row.state === "stored" && env.COMPUTE_DERIVATIVES) {
    try {
      const object = await env.COMPUTE_DERIVATIVES.get(
        objectKeyOf(row.key, DERIVATIVE_DESCRIPTION_FILE),
      );
      if (object) description = JSON.parse(await object.text());
    } catch (err) {
      // The row is still answered; the description is null, and why is logged (the error's name, never a key).
      console.error(
        `[compute-derivatives] description_unreadable key=${row.key.slice(0, 12)} error=${errorName(err)}`,
      );
      description = null;
    }
  }
  return { row, description };
}

// --- Promotion -----------------------------------------------------------------------------------------------------

/** The most ancestors a promotion follows through `parent_key` (a chain longer than this, or a loop, is refused). */
export const DERIVATIVE_PARENT_CHAIN_MAX = 8;

/** Why a child's promotion is refused for its parent, one fixed word each (ADR 0148 decision 11). */
export const PARENT_PROMOTION_REFUSALS = [
  "parent_missing",
  "parent_not_stored",
  "parent_expired",
  "parent_ineligible",
  "parent_chain_invalid",
] as const;

export type ParentPromotionRefusal = (typeof PARENT_PROMOTION_REFUSALS)[number];

export type PromoteResult =
  | { ok: true; row: DerivativeRow; parents: string[] }
  | {
      ok: false;
      code: "derivatives_unavailable" | "owner_only" | "derivative_not_found" | "not_promotable";
    }
  | {
      ok: false;
      code: "parent_not_promotable";
      reason: ParentPromotionRefusal;
      parent_key: string;
    };

/** A row as the promotion reads it: its row, whether its date has passed, and whether its dataset is live. */
type Ancestor = DerivativeRow & { due: number; live: number };

const ancestorSql = (eligible: string): string => `SELECT ${DERIVATIVE_COLUMNS},
    (expires_at IS NOT NULL AND expires_at <= datetime('now')) AS due,
    EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id AND ${eligible}) AS live
  FROM compute_derivatives WHERE key = ?1`;

/** Whether row `alias`'s dataset passes the eligibility predicate. */
const liveOf = (alias: string, eligible: string): string =>
  `EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = ${alias}.dataset_id AND ${eligible})`;

/**
 * THE WHOLE PROMOTION HOLDS, as a condition every ancestor's statement carries, so the batch is all or nothing:
 * the child (`?2`) still stands where it was read (the class it is raised from, stored, not due, its dataset
 * live), and every ancestor (from `?3`) is stored, not due and live. Evaluated inside the batch's one
 * transaction: a row that moved after the read leaves every statement of the batch matching nothing.
 */
const promotionHoldsSql = (
  count: number,
  to: "catalog" | "published",
  eligible: string,
): string => {
  const childDate =
    to === "catalog"
      ? "c.expires_at > datetime('now')"
      : "(c.expires_at IS NULL OR c.expires_at > datetime('now'))";
  const child = `EXISTS (SELECT 1 FROM compute_derivatives c WHERE c.key = ?2
       AND c.retention = '${to === "catalog" ? "canary" : "catalog"}' AND c.state = 'stored'
       AND ${childDate} AND ${liveOf("c", eligible)})`;
  const ancestors = Array.from(
    { length: count },
    (_, i) => `EXISTS (SELECT 1 FROM compute_derivatives a WHERE a.key = ?${i + 3}
       AND a.state = 'stored' AND (a.expires_at IS NULL OR a.expires_at > datetime('now'))
       AND ${liveOf("a", eligible)})`,
  );
  return [child, ...ancestors].map((t) => `AND ${t}`).join("\n   ");
};

/**
 * Raise an ancestor to `catalog` (from `canary`, or a `catalog` row's date cleared, so it is kept as long as
 * the child) or to `published` (from `canary` or `catalog`), only while the whole promotion holds. `?1` the
 * ancestor, `?2` the child, `?3` on every ancestor.
 */
const raiseAncestorSql = (
  count: number,
  to: "catalog" | "published",
  eligible: string,
): string => `UPDATE compute_derivatives SET retention = '${to}', expires_at = NULL
 WHERE key = ?1 AND retention IN ('canary', 'catalog') AND state = 'stored'
   ${promotionHoldsSql(count, to, eligible)}`;

/**
 * The child's promotion holds only if every ancestor now stands at the target class or above, stored and with no
 * date, after the ancestors' statements in the same batch. Ancestor keys from `?2`.
 */
const ancestorsRaisedSql = (count: number, to: "catalog" | "published"): string =>
  Array.from(
    { length: count },
    (_, i) => `AND EXISTS (SELECT 1 FROM compute_derivatives p WHERE p.key = ?${i + 2}
       AND p.state = 'stored' AND p.expires_at IS NULL
       AND p.retention IN (${to === "catalog" ? "'catalog', 'published'" : "'published'"}))`,
  ).join("\n   ");

/**
 * The ancestors of a row through `parent_key`, nearest first, or the refusal of the first that cannot be raised:
 * missing (`parent_missing`), expired or due (`parent_expired`), failed or still copying (`parent_not_stored`),
 * its dataset gone or no longer eligible (`parent_ineligible`), or a loop or a chain past
 * {@link DERIVATIVE_PARENT_CHAIN_MAX} (`parent_chain_invalid`).
 */
async function ancestorsOf(
  db: D1Database,
  eligible: string,
  child: DerivativeRow,
): Promise<
  { ok: true; ancestors: Ancestor[] } | { ok: false; reason: ParentPromotionRefusal; key: string }
> {
  const ancestors: Ancestor[] = [];
  const seen = new Set<string>([child.key]);
  let next = child.parent_key;
  while (next !== null) {
    if (seen.has(next) || ancestors.length >= DERIVATIVE_PARENT_CHAIN_MAX) {
      return { ok: false, reason: "parent_chain_invalid", key: next };
    }
    seen.add(next);
    const row = await db.prepare(ancestorSql(eligible)).bind(next).first<Ancestor>();
    if (row === null) return { ok: false, reason: "parent_missing", key: next };
    if (row.state === "expired" || (row.state === "stored" && row.due === 1)) {
      return { ok: false, reason: "parent_expired", key: next };
    }
    if (row.state !== "stored") return { ok: false, reason: "parent_not_stored", key: next };
    if (row.live !== 1) return { ok: false, reason: "parent_ineligible", key: next };
    ancestors.push(row);
    next = row.parent_key;
  }
  return { ok: true, ancestors };
}

/** Whether an ancestor must be written for a child raised to `to`: below `to`, or at `catalog` with a date. */
const ancestorNeedsRaise = (row: Ancestor, to: "catalog" | "published"): boolean =>
  row.retention !== "published" &&
  (to === "published" || row.retention === "canary" || row.expires_at !== null);

/**
 * Raise a derivative's class, one step, and its ancestors with it (ADR 0148 decision 11).
 *
 * The step: `catalog` (any administrator, only a stored `canary` row not yet due whose dataset is live; every
 * other `catalog` row of its dataset, recipe, input and profile is superseded in the same batch, unless a kept
 * row names it as its parent) or `published` (the OWNER only, only such a `catalog` row). No path lowers a class.
 * THE OWNER RULE IS HERE and nowhere else, before any row is read, so no route can forget it; the audit rows are
 * written in the same batch and only for a row the promotion changed.
 *
 * The parents: a child (an ICA derivative) is kept only with what it was made from, so promoting it raises every
 * ancestor its `parent_key` chain names to at least the child's new class, with no date (an ancestor already at
 * that class or above keeps its class; none is ever lowered), each audited, and an ancestor raised to `catalog`
 * supersedes the other `catalog` rows of its own dataset, recipe, input and profile. ALL OR NOTHING: the child is
 * read first (a child past its date or of a dataset no longer eligible is refused `not_promotable`), then every
 * ancestor (one that cannot be raised refuses the child `parent_not_promotable`, with the word and the ancestor's
 * key), and every statement of the one batch carries the condition that the whole promotion still holds, so a
 * row that moves between the reads and the batch leaves the batch writing nothing. Until the dispatcher records
 * parents (card C3) every row's `parent_key` is NULL and the promotion is the child's alone.
 */
export async function promoteDerivative(
  env: Bindings,
  input: { key: string; to: "catalog" | "published"; userId: number; role: string },
): Promise<PromoteResult> {
  if (!derivativesBound(env)) return { ok: false, code: "derivatives_unavailable" };
  if (input.to === "published" && input.role !== "owner") return { ok: false, code: "owner_only" };
  const db = env.DB;
  const eligible = pipelineEligibleSql(env);
  const row = await db.prepare(ancestorSql(eligible)).bind(input.key).first<Ancestor>();
  if (row === null) return { ok: false, code: "derivative_not_found" };
  const from = input.to === "catalog" ? "canary" : "catalog";
  if (row.retention !== from || row.state !== "stored" || row.due === 1 || row.live !== 1) {
    return { ok: false, code: "not_promotable" };
  }
  const chain = await ancestorsOf(db, eligible, row);
  if (!chain.ok) {
    return {
      ok: false,
      code: "parent_not_promotable",
      reason: chain.reason,
      parent_key: chain.key,
    };
  }
  const sql = derivativeSql(env);
  const audit = (key: string, details: Record<string, unknown>) =>
    db.prepare(AUDIT_IF_PREVIOUS_CHANGED_SQL).bind(
      ...auditLogParams({
        userId: input.userId,
        action: DERIVATIVE_PROMOTE_AUDIT_ACTION,
        resourceType: "compute_derivative",
        resourceId: key,
        details: JSON.stringify(details),
      }),
    );
  const keys = chain.ancestors.map((a) => a.key);
  const statements: D1PreparedStatement[] = [];
  const raised: Ancestor[] = [];
  for (const a of chain.ancestors) {
    if (!ancestorNeedsRaise(a, input.to)) continue;
    raised.push(a);
    statements.push(
      db.prepare(raiseAncestorSql(keys.length, input.to, eligible)).bind(a.key, input.key, ...keys),
      audit(a.key, { from: a.retention, to: input.to, with_child: row.key }),
    );
  }
  const childAt = statements.length;
  statements.push(
    db
      .prepare(
        `${input.to === "catalog" ? sql.promoteCatalog : sql.promotePublished} ${ancestorsRaisedSql(keys.length, input.to)}`,
      )
      .bind(input.key, ...keys),
    audit(input.key, { from, to: input.to }),
  );
  if (input.to === "catalog") {
    statements.push(
      db
        .prepare(SUPERSEDE_CATALOG_SQL)
        .bind(row.dataset_id, row.recipe, row.input, row.profile, row.key),
    );
    for (const a of raised) {
      if (a.retention !== "canary") continue;
      statements.push(
        db
          .prepare(SUPERSEDE_ANCESTOR_SQL)
          .bind(a.dataset_id, a.recipe, a.input, a.profile, a.key, row.key),
      );
    }
  }
  const results = await db.batch(statements);
  const now = await getDerivative(db, input.key);
  if ((results[childAt]?.meta?.changes ?? 0) === 0 || now === null) {
    const wrote = results.slice(0, childAt).some((r) => (r.meta?.changes ?? 0) > 0);
    if (wrote) {
      // Cannot happen while every ancestor statement carries the promotion's condition; said if it ever does.
      console.error(
        `[compute-derivatives] parents_raised_without_child key=${input.key.slice(0, 12)}`,
      );
    }
    return { ok: false, code: now === null ? "derivative_not_found" : "not_promotable" };
  }
  return { ok: true, row: now, parents: raised.map((a) => a.key) };
}
