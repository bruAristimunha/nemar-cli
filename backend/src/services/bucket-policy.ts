/**
 * Pure bucket-policy algebra for the public-by-default (deny-list) access model.
 *
 * History: the bucket used an *allow-list* policy that appended one
 * `Allow Principal:* s3:GetObject arn:.../<id>/*` statement per *published*
 * dataset. That hit AWS's hard 20,480-byte bucket-policy cap once ~149
 * datasets were public, blocking all further publishing (see #673).
 *
 * New model: the bucket is public-by-default via a single statement that
 * grants anonymous `s3:GetObject` on everything EXCEPT a small, explicitly
 * listed set of *private* prefixes (and the `staging/` upload area):
 *
 *   { "Sid": "PublicReadExceptPrivate", "Effect": "Allow", "Principal": "*",
 *     "Action": "s3:GetObject",
 *     "NotResource": ["arn:aws:s3:::<bucket>/staging/*",
 *                     "arn:aws:s3:::<bucket>/<privateId>/*", ...] }
 *
 * Why NotResource and not an explicit per-private `Deny`: an explicit `Deny`
 * with `Principal:*` overrides IAM identity-based Allows, which would break
 * the backend's and each user's *own* signed reads of private objects. With
 * NotResource, private prefixes simply receive no anonymous grant and remain
 * governed by the existing per-user / admin IAM identity policies — exactly
 * as before. Only the anonymous default flips from deny to allow. This policy
 * scales with the (small, short-lived) private set instead of the unbounded
 * public set.
 *
 * Compaction (#2497): the private set did not stay small. On 2026-11-27 the
 * live statement carried 628 entries and the policy was 20,431 of 20,480
 * bytes, so every new dataset's carve-out was refused. The carve-out list is
 * therefore written in a canonical compacted form computed from the set of
 * private ids:
 *
 *  - when all ten ids of a decade are private (`nm000540`..`nm000549`), one
 *    entry `arn:aws:s3:::<bucket>/nm00054?/*` replaces them (an S3 ARN `?`
 *    matches exactly one character);
 *  - when all ten decades of a hundred are private, one entry
 *    `.../nm0005??/*` replaces them;
 *  - when all ten hundreds of a thousand are private, one entry
 *    `.../nm001???/*` replaces them (#3209).
 *
 * A wildcard is only ever written over ids that are themselves all private,
 * and never with `*` inside the id. Reading expands all three forms back into the
 * id set, so every reader (`listPrivateDatasets`, `isDatasetPrivate`,
 * `derivePublicPrefixes`) sees a covered id as private. Every write goes
 * through `buildPublicAccessStatement`, so the first write after deploy
 * compacts the whole list. ADR 0145 records the numbers and the capacity.
 *
 * Derivative carve-outs (ADR 0145, amendment of 2026-12-10): a public
 * dataset whose `license_tier` is `noderiv` or `unknown` keeps its derivative
 * folder private with one more entry,
 * `arn:aws:s3:::<bucket>/<id>/nemar-derivatives/*`. The entries are rebuilt
 * on every write from the set of such datasets the caller read from D1, are
 * never compacted (they are few), and are never written for a private
 * dataset (its whole prefix is already carved out). They do not make a
 * dataset private: `listPrivateDatasets` and `isDatasetPrivate` ignore them,
 * and `isDerivativesPrivate` answers for the derivative folder.
 *
 * The dataset carve-outs come first; the derivative entries take what the cap
 * leaves. When the exact entries do not fit, a write replaces all of them with
 * ONE closed entry (`closedDerivativesArn`: any id, then `/nemar-derivatives/`, then any key), which keeps
 * every derivative folder private (it never widens public access); the next
 * write that fits restores the exact entries. A write is refused only when
 * the dataset carve-outs and the closed entry together pass the cap.
 *
 * These functions are pure transforms over the policy document (no network),
 * so they are unit-testable. The S3 get/put wrappers live in s3.ts.
 */

import type { Bindings } from "../types/bindings.js";

type PolicyPrincipal = "*" | { [key: string]: string | string[] };
type PolicyCondition = Record<string, Record<string, string | string[]>>;

interface BasePolicyStatement {
  Sid?: string;
  Effect: "Allow" | "Deny";
  Principal?: PolicyPrincipal;
  Action: string | string[];
  Condition?: PolicyCondition;
}

/**
 * A bucket-policy statement. AWS rejects a statement that sets both `Resource`
 * and `NotResource` (MalformedPolicy), so the type makes them mutually
 * exclusive: every statement carries exactly one of them.
 */
export type PolicyStatement =
  | (BasePolicyStatement & { Resource: string | string[]; NotResource?: never })
  | (BasePolicyStatement & { NotResource: string | string[]; Resource?: never });

export interface BucketPolicy {
  Version: string;
  Statement: PolicyStatement[];
}

/** Sid of the single public-read statement. */
export const PUBLIC_ACCESS_SID = "PublicReadExceptPrivate";

/** Top-level prefix used for in-flight PR upload staging (never public). */
export const STAGING_PREFIX = "staging";

/** The folder under a dataset's prefix that holds NEMAR's derivatives. */
export const DERIVATIVES_FOLDER = "nemar-derivatives";

/**
 * The license tiers whose datasets' derivative folders stay private: a
 * NoDerivatives license forbids publishing a derivative, and an unknown one
 * cannot be shown to permit it.
 */
export const DERIVATIVE_CARVE_OUT_TIERS = ["noderiv", "unknown"] as const;

/** True when a dataset of this license tier keeps its derivative folder private. */
export function isDerivativeCarveOutTier(tier: string | null | undefined): boolean {
  return (DERIVATIVE_CARVE_OUT_TIERS as readonly string[]).includes(tier ?? "");
}

/**
 * Stable log tag for a policy written with the closed derivative entry because
 * the exact derivative entries did not fit beside the dataset carve-outs.
 */
export const POLICY_DERIVATIVES_CLOSED_TAG = "[bucket-policy:derivatives-closed]";

/** AWS hard limit on a bucket policy document, in bytes. */
export const MAX_BUCKET_POLICY_BYTES = 20480;

const POLICY_VERSION = "2012-10-17";

function bucketArn(bucket: string, suffix: string): string {
  return `arn:aws:s3:::${bucket}/${suffix}`;
}

/** ARN pattern matching every object under a dataset (or staging) prefix. */
export function prefixArn(bucket: string, prefix: string): string {
  return bucketArn(bucket, `${prefix}/*`);
}

/** Parse a prefix id back out of a `arn:aws:s3:::<bucket>/<id>/*` resource. */
export function prefixIdFromArn(bucket: string, arn: string): string | null {
  const head = `arn:aws:s3:::${bucket}/`;
  if (!arn.startsWith(head) || !arn.endsWith("/*")) return null;
  const id = arn.slice(head.length, -"/*".length);
  if (id === "" || id.includes("/")) return null;
  return id;
}

/** ARN pattern matching every object in a dataset's derivative folder. */
export function derivativesArn(bucket: string, datasetId: string): string {
  return bucketArn(bucket, `${datasetId}/${DERIVATIVES_FOLDER}/*`);
}

/**
 * The closed derivative entry: every object of every dataset's derivative
 * folder (`*` in an S3 ARN matches any run of characters, `/` included, so it
 * also matches a deeper `nemar-derivatives/` folder, which only adds privacy).
 */
export function closedDerivativesArn(bucket: string): string {
  return bucketArn(bucket, `*/${DERIVATIVES_FOLDER}/*`);
}

/** Parse a dataset id back out of a `arn:aws:s3:::<bucket>/<id>/nemar-derivatives/*` resource. */
function derivativeIdFromArn(bucket: string, arn: string): string | null {
  const head = `arn:aws:s3:::${bucket}/`;
  const tail = `/${DERIVATIVES_FOLDER}/*`;
  if (!arn.startsWith(head) || !arn.endsWith(tail)) return null;
  const id = arn.slice(head.length, -tail.length);
  return COMPACTABLE_ID.test(id) ? id : null;
}

function toArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? [...value] : [value];
}

/**
 * Shape of a dataset id the compaction may group: two lowercase letters and
 * six digits (`nm000540`, `on004350`, `xx090001`). An id of any other shape is
 * still carved out, but only ever as an explicit entry.
 */
const COMPACTABLE_ID = /^[a-z]{2}\d{6}$/;
/** `nm00054?`: the ten ids `nm000540`..`nm000549`. */
const DECADE_WILDCARD = /^([a-z]{2}\d{5})\?$/;
/** `nm0005??`: the hundred ids `nm000500`..`nm000599`. */
const HUNDRED_WILDCARD = /^([a-z]{2}\d{4})\?\?$/;
/** `nm001???`: the thousand ids `nm001000`..`nm001999`. */
const THOUSAND_WILDCARD = /^([a-z]{2}\d{3})\?\?\?$/;

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];

/** The carve-out of a public-read statement, read back into an id set. */
interface CarveOut {
  /** Every private dataset id, with wildcard entries expanded. */
  ids: Set<string>;
  /** Every dataset id whose derivative folder has an entry of its own. */
  derivativeIds: Set<string>;
  /** Whether the closed derivative entry is present (every derivative folder private). */
  derivativesClosed: boolean;
  /**
   * Entries kept verbatim because they are neither `staging` nor a dataset
   * id nor a wildcard this module writes (a hand-added ARN, another bucket's
   * ARN, a `*` pattern). Kept so a rewrite never widens public access.
   */
  opaque: string[];
}

function readCarveOut(policy: BucketPolicy | null, bucket: string): CarveOut {
  const ids = new Set<string>();
  const derivativeIds = new Set<string>();
  const opaque: string[] = [];
  let derivativesClosed = false;
  if (!policy) return { ids, derivativeIds, derivativesClosed, opaque };
  const stmt = policy.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID);
  if (!stmt) return { ids, derivativeIds, derivativesClosed, opaque };
  const closedArn = closedDerivativesArn(bucket);
  for (const arn of toArray(stmt.NotResource)) {
    if (arn === closedArn) {
      derivativesClosed = true;
      continue;
    }
    const derivativeId = derivativeIdFromArn(bucket, arn);
    if (derivativeId !== null) {
      derivativeIds.add(derivativeId);
      continue;
    }
    const id = prefixIdFromArn(bucket, arn);
    if (id === STAGING_PREFIX) continue; // always re-added by the builder
    if (id === null) {
      opaque.push(arn);
      continue;
    }
    const decade = DECADE_WILDCARD.exec(id);
    if (decade) {
      for (const d of DIGITS) ids.add(`${decade[1]}${d}`);
      continue;
    }
    const hundred = HUNDRED_WILDCARD.exec(id);
    if (hundred) {
      for (const d1 of DIGITS) for (const d2 of DIGITS) ids.add(`${hundred[1]}${d1}${d2}`);
      continue;
    }
    const thousand = THOUSAND_WILDCARD.exec(id);
    if (thousand) {
      for (const d1 of DIGITS)
        for (const d2 of DIGITS) for (const d3 of DIGITS) ids.add(`${thousand[1]}${d1}${d2}${d3}`);
      continue;
    }
    if (id.includes("?") || id.includes("*")) {
      opaque.push(arn);
      continue;
    }
    ids.add(id);
  }
  return { ids, derivativeIds, derivativesClosed, opaque };
}

/**
 * Compact a set of private ids into carve-out prefixes: a full decade becomes
 * `<id minus last digit>?`, ten full decades of a hundred become
 * `<id minus last two digits>??`, ten full hundreds of a thousand become
 * `<id minus last three digits>???`, every other id stays explicit. Output is
 * sorted. A wildcard is emitted only when every id it matches is in `ids`.
 */
export function compactPrivateIds(ids: Iterable<string>): string[] {
  const unique = [...new Set(ids)];
  const explicit: string[] = [];
  const byDecade = new Map<string, number>();
  for (const id of unique) {
    if (COMPACTABLE_ID.test(id)) {
      const key = id.slice(0, -1);
      byDecade.set(key, (byDecade.get(key) ?? 0) + 1);
    }
  }
  const fullDecades = new Set([...byDecade].filter(([, n]) => n === 10).map(([k]) => k));
  const byHundred = new Map<string, number>();
  for (const decade of fullDecades) {
    const key = decade.slice(0, -1);
    byHundred.set(key, (byHundred.get(key) ?? 0) + 1);
  }
  const fullHundreds = new Set([...byHundred].filter(([, n]) => n === 10).map(([k]) => k));
  const byThousand = new Map<string, number>();
  for (const hundred of fullHundreds) {
    const key = hundred.slice(0, -1);
    byThousand.set(key, (byThousand.get(key) ?? 0) + 1);
  }
  const fullThousands = new Set([...byThousand].filter(([, n]) => n === 10).map(([k]) => k));

  const out = new Set<string>();
  for (const id of unique) {
    if (!COMPACTABLE_ID.test(id)) {
      explicit.push(id);
      continue;
    }
    const decade = id.slice(0, -1);
    const hundred = id.slice(0, -2);
    const thousand = id.slice(0, -3);
    if (fullThousands.has(thousand)) out.add(`${thousand}???`);
    else if (fullHundreds.has(hundred)) out.add(`${hundred}??`);
    else if (fullDecades.has(decade)) out.add(`${decade}?`);
    else out.add(id);
  }
  for (const id of explicit) out.add(id);
  return [...out].sort();
}

/**
 * The derivative entries a policy carries for `privateIds`: every id of
 * `derivativeIds` that is not itself private (a private dataset's whole prefix
 * is already carved out), sorted and de-duplicated. Ids that are not of the
 * allocator's shape are dropped, so nothing but a dataset id reaches an ARN.
 */
export function derivativeCarveOutIds(
  privateIds: Iterable<string>,
  derivativeIds: Iterable<string>,
): string[] {
  const priv = new Set(privateIds);
  return [...new Set(derivativeIds)]
    .filter((id) => COMPACTABLE_ID.test(id) && !priv.has(id))
    .sort();
}

/**
 * The derivative entries of a statement: one per id (`derivativeCarveOutIds`
 * of these), or the closed entry in place of all of them.
 */
export type DerivativeEntries = Iterable<string> | "closed";

/**
 * Build the single public-read statement for a given set of private dataset
 * ids, in the canonical compacted form (see the file header). The `staging/`
 * prefix is always excluded first; the derivative entries (see
 * `derivativeCarveOutIds`, or the closed entry) follow the private ones,
 * never compacted; `opaque` entries (unrecognized ARNs read from a live
 * policy) are appended verbatim.
 */
export function buildPublicAccessStatement(
  bucket: string,
  privateDatasetIds: Iterable<string>,
  opaque: Iterable<string> = [],
  derivatives: DerivativeEntries = [],
): PolicyStatement {
  const priv = [...privateDatasetIds];
  const derivativeArns =
    derivatives === "closed"
      ? [closedDerivativesArn(bucket)]
      : derivativeCarveOutIds(priv, derivatives).map((id) => derivativesArn(bucket, id));
  const notResource = [
    prefixArn(bucket, STAGING_PREFIX),
    ...compactPrivateIds(priv).map((id) => prefixArn(bucket, id)),
    ...derivativeArns,
    ...[...new Set(opaque)].sort(),
  ];
  return {
    Sid: PUBLIC_ACCESS_SID,
    Effect: "Allow",
    Principal: "*",
    Action: "s3:GetObject",
    NotResource: notResource,
  };
}

/** Build a complete public-access policy from a set of private dataset ids. */
export function buildPublicAccessPolicy(
  bucket: string,
  privateDatasetIds: Iterable<string>,
): BucketPolicy {
  return {
    Version: POLICY_VERSION,
    Statement: [buildPublicAccessStatement(bucket, privateDatasetIds)],
  };
}

/**
 * Read the set of private dataset ids out of an existing policy's public-read
 * statement, sorted, with wildcard entries (`nm00054?`, `nm0005??`, `nm001???`) expanded
 * into the ids they cover. Returns an empty array if the statement is absent.
 *
 * Reads only the `NotResource` list of the `PUBLIC_ACCESS_SID` statement and
 * ignores its `Effect`/`Principal`. This is intentional and self-healing:
 * `addPrivateDataset` / `removePrivateDataset` always rewrite the statement to
 * the canonical `Allow Principal:* GetObject` form via
 * `buildPublicAccessStatement`, so a hand-edited live policy is corrected on
 * the next transition.
 */
export function listPrivateDatasets(policy: BucketPolicy | null, bucket: string): string[] {
  return [...readCarveOut(policy, bucket).ids].sort();
}

/**
 * Derive the set of prefixes that are publicly readable under a given policy,
 * used by the one-time migration to preserve equal access.
 *
 * Handles both shapes so the migration is idempotent:
 *  - an already-migrated policy (has the `PUBLIC_ACCESS_SID` NotResource
 *    statement): public = every prefix not carved out as private,
 *  - a legacy allow-list policy (per-dataset `Allow Principal:* GetObject`
 *    statements): public = the datasets named by those statements' resources.
 *
 * `null` policy means nothing is public.
 */
export function derivePublicPrefixes(
  policy: BucketPolicy | null,
  bucket: string,
  allPrefixes: string[],
): Set<string> {
  const pub = new Set<string>();
  if (!policy) return pub;

  for (const s of policy.Statement) {
    if (s.Sid === PUBLIC_ACCESS_SID) {
      // Already migrated: public = everything not carved out as private.
      const priv = new Set(listPrivateDatasets(policy, bucket));
      for (const p of allPrefixes) {
        if (p !== STAGING_PREFIX && !priv.has(p)) pub.add(p);
      }
      continue;
    }

    const principalIsPublic =
      s.Principal === "*" ||
      (typeof s.Principal === "object" &&
        s.Principal !== null &&
        Object.values(s.Principal).some((v) => v === "*" || (Array.isArray(v) && v.includes("*"))));
    const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
    if (s.Effect === "Allow" && principalIsPublic && actions.includes("s3:GetObject")) {
      for (const r of toArray(s.Resource)) {
        const id = prefixIdFromArn(bucket, r);
        if (id !== null && id !== STAGING_PREFIX) pub.add(id);
      }
    }
  }
  return pub;
}

/** True if the dataset's prefix is carved out (private) in the policy. */
export function isDatasetPrivate(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
): boolean {
  return readCarveOut(policy, bucket).ids.has(datasetId);
}

/**
 * True if the dataset's derivative folder is carved out of public access:
 * its whole prefix is private, the folder has an entry of its own, or the
 * closed entry keeps every derivative folder private.
 */
export function isDerivativesPrivate(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
): boolean {
  const { ids, derivativeIds, derivativesClosed } = readCarveOut(policy, bucket);
  return derivativesClosed || ids.has(datasetId) || derivativeIds.has(datasetId);
}

/** The ids whose derivative folder has an entry of its own in the policy, sorted. */
export function listDerivativeCarveOuts(policy: BucketPolicy | null, bucket: string): string[] {
  return [...readCarveOut(policy, bucket).derivativeIds].sort();
}

/** True when the policy carries the closed derivative entry. */
export function areDerivativesClosed(policy: BucketPolicy | null, bucket: string): boolean {
  return readCarveOut(policy, bucket).derivativesClosed;
}

/**
 * The derivative state of a policy as one comparable value: `closed`, or its
 * exact entries. Two policies with equal keys keep the same folders private.
 */
export function derivativeStateKey(policy: BucketPolicy | null, bucket: string): string {
  const { derivativeIds, derivativesClosed } = readCarveOut(policy, bucket);
  return derivativesClosed ? "closed" : [...derivativeIds].sort().join(",");
}

/**
 * Return a policy whose public-read statement reflects the given private set,
 * compacted. Preserves every other statement (operates only on
 * PUBLIC_ACCESS_SID), the statement's opaque entries, and always keeps
 * `staging/` excluded. The derivative entries are rebuilt from
 * `derivativeIds` (the ids of every dataset whose tier keeps its derivatives
 * private, read from D1 by the caller). When it is omitted, the policy keeps
 * its existing derivative entries (less those of ids now private) and a closed
 * entry stays closed; a dataset made public without the set gets no entry.
 *
 * The dataset carve-outs come first: when the exact derivative entries would
 * take the policy past the cap, the closed entry replaces them (the caller
 * still prices the result, and refuses it when even that does not fit).
 */
function withPrivateSet(
  policy: BucketPolicy | null,
  bucket: string,
  privateIds: Iterable<string>,
  derivativeIds?: Iterable<string>,
): BucketPolicy {
  const carveOut = readCarveOut(policy, bucket);
  const priv = [...privateIds];
  const assemble = (derivatives: DerivativeEntries): BucketPolicy => {
    const statement = buildPublicAccessStatement(bucket, priv, carveOut.opaque, derivatives);
    if (!policy) return { Version: POLICY_VERSION, Statement: [statement] };
    const others = policy.Statement.filter((s) => s.Sid !== PUBLIC_ACCESS_SID);
    return { Version: policy.Version || POLICY_VERSION, Statement: [statement, ...others] };
  };
  if (derivativeIds === undefined && carveOut.derivativesClosed) return assemble("closed");
  const wanted = derivativeIds ?? carveOut.derivativeIds;
  const exact = assemble(wanted);
  if (
    derivativeCarveOutIds(priv, wanted).length === 0 ||
    policyByteSize(exact) <= MAX_BUCKET_POLICY_BYTES
  ) {
    return exact;
  }
  return assemble("closed");
}

/**
 * Ensure the public-read statement exists (creating it with `staging/`
 * excluded if missing), without changing the private set otherwise.
 */
export function ensurePublicAccessStatement(
  policy: BucketPolicy | null,
  bucket: string,
): BucketPolicy {
  return withPrivateSet(policy, bucket, listPrivateDatasets(policy, bucket));
}

/**
 * The policy the one-time migration (`scripts/migrate-s3-public-policy.ts`)
 * writes: the public-read statement for `privateIds`, keeping the live
 * statement's opaque carve-out entries (a rewrite never widens public access),
 * followed by the `preserved` statements.
 */
export function buildMigratedPolicy(
  current: BucketPolicy | null,
  bucket: string,
  privateIds: Iterable<string>,
  preserved: PolicyStatement[],
): BucketPolicy {
  return {
    Version: current?.Version ?? POLICY_VERSION,
    Statement: [
      buildPublicAccessStatement(
        bucket,
        privateIds,
        readCarveOut(current, bucket).opaque,
        readCarveOut(current, bucket).derivativesClosed
          ? "closed"
          : readCarveOut(current, bucket).derivativeIds,
      ),
      ...preserved,
    ],
  };
}

/**
 * Add a dataset to the private carve-out (make its objects non-public).
 * Idempotent. `derivativeIds` rebuilds the derivative entries (see
 * `withPrivateSet`); omitted, the policy's own are kept.
 */
export function addPrivateDataset(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  derivativeIds?: Iterable<string>,
): BucketPolicy {
  const { ids } = readCarveOut(policy, bucket);
  ids.add(datasetId);
  return withPrivateSet(policy, bucket, ids, derivativeIds);
}

/**
 * Remove a dataset from the private carve-out (make its objects public).
 * Idempotent. When the id is covered by a wildcard, the wildcard is expanded
 * into its ids, this one is dropped, and the rest are recompacted, so the
 * other ids of the decade stay private. `derivativeIds` rebuilds the
 * derivative entries (see `withPrivateSet`); omitted, the policy's own are
 * kept, so a dataset made public without it gets no derivative entry.
 */
export function removePrivateDataset(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  derivativeIds?: Iterable<string>,
): BucketPolicy {
  const { ids } = readCarveOut(policy, bucket);
  ids.delete(datasetId);
  return withPrivateSet(policy, bucket, ids, derivativeIds);
}

/**
 * The policy with the exact derivative entries of `derivativeIds`, whatever
 * their size: what a write would hold if the cap were no object. Used to say
 * how far over the cap the exact entries are when the closed one is written.
 */
export function withExactDerivativeCarveOuts(
  policy: BucketPolicy,
  bucket: string,
  derivativeIds: Iterable<string>,
): BucketPolicy {
  const carveOut = readCarveOut(policy, bucket);
  const statement = buildPublicAccessStatement(
    bucket,
    carveOut.ids,
    carveOut.opaque,
    derivativeIds,
  );
  const others = policy.Statement.filter((s) => s.Sid !== PUBLIC_ACCESS_SID);
  return { Version: policy.Version || POLICY_VERSION, Statement: [statement, ...others] };
}

/**
 * Rebuild only the derivative entries from `derivativeIds`, keeping the
 * private set as it is (compacted canonically, like every write).
 */
export function withDerivativeCarveOuts(
  policy: BucketPolicy | null,
  bucket: string,
  derivativeIds: Iterable<string>,
): BucketPolicy {
  return withPrivateSet(policy, bucket, readCarveOut(policy, bucket).ids, derivativeIds);
}

/** Serialized byte size of a policy document (UTF-8), for the 20KB cap check. */
export function policyByteSize(policy: BucketPolicy): number {
  return new TextEncoder().encode(JSON.stringify(policy)).length;
}

/** Fraction of the cap above which a write logs `POLICY_NEAR_CAP_TAG`. */
export const POLICY_WARN_FRACTION = 0.8;

/** Stable log tag for a bucket policy written above `POLICY_WARN_FRACTION` of the cap. */
export const POLICY_NEAR_CAP_TAG = "[bucket-policy:near-cap]";

/** Stable log tag for a dataset creation refused because the policy is full. */
export const POLICY_FULL_TAG = "[bucket-policy:full]";

/**
 * Length of the id used to price one more carve-out: the allocator's ids are
 * two letters and six digits.
 */
const NEW_ID_LENGTH = 8;

/**
 * Whether one more private dataset fits under the cap, checked before a new
 * dataset is created (#2497). Prices the worst case, one more explicit entry
 * on top of the canonical compacted policy: a real id can only cost that much
 * or less (completing a decade makes the policy smaller). The placeholder
 * never matches the compactable id shape, so it is always explicit.
 *
 * Derivative entries are priced at their smallest form: `addPrivateDataset`
 * keeps the policy's own derivative entries and, through `withPrivateSet`,
 * replaces them with the closed entry when they do not fit. So the check
 * prices the dataset carve-outs, one more entry and at most the closed entry,
 * and a create is refused only when the dataset carve-outs themselves are
 * full, never because of derivative entries (ADR 0145, amendment of
 * 2026-12-10).
 */
export function hasHeadroomForNewDataset(
  policy: BucketPolicy | null,
  bucket: string,
): { ok: boolean; bytes: number } {
  const next = addPrivateDataset(policy, bucket, "~".repeat(NEW_ID_LENGTH));
  const bytes = policyByteSize(next);
  return { ok: bytes <= MAX_BUCKET_POLICY_BYTES, bytes };
}

/**
 * Planned outcome of a single dataset visibility transition (`makePrivate`:
 * true to carve out as private, false to make public). Shared by the read-only
 * publication preflight (#3187) and `transitionDatasetVisibility` in s3.ts so
 * the candidate policy, no-op fast path, byte count, and wildcard-expansion
 * diagnosis can never drift.
 */
export interface VisibilityTransitionPlan {
  /** Candidate policy document that would be written. */
  next: BucketPolicy;
  /** True when the live policy already matches the target dataset + derivative state, so no PUT is needed. */
  noWriteNeeded: boolean;
  /** Projected UTF-8 byte size of `next` (or `currentBytes` when `noWriteNeeded` is true). */
  bytes: number;
  /** Current UTF-8 byte size of the live policy (0 when null). */
  currentBytes: number;
  /** True when `next` fell back to `closedDerivativesArn` to stay under the cap (ADR 0145). */
  derivativesClosed: boolean;
  /** True when making `datasetId` public expands a wildcard carve-out (`?`, `??`, `???`). */
  expandedWildcard: boolean;
}

/**
 * Compute the exact candidate policy and size for a dataset visibility
 * transition without performing any I/O.
 */
export function planVisibilityTransition(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  makePrivate: boolean,
  derivativeIds?: Iterable<string>,
): VisibilityTransitionPlan {
  const currentBytes = policy ? policyByteSize(policy) : 0;
  const currentlyPrivate = isDatasetPrivate(policy, bucket, datasetId);
  const next = makePrivate
    ? addPrivateDataset(policy, bucket, datasetId, derivativeIds)
    : removePrivateDataset(policy, bucket, datasetId, derivativeIds);
  const noWriteNeeded =
    currentlyPrivate === makePrivate &&
    derivativeStateKey(policy, bucket) === derivativeStateKey(next, bucket);
  const bytes = noWriteNeeded ? currentBytes : policyByteSize(next);
  const stmt = policy?.Statement.find((s) => s.Sid === PUBLIC_ACCESS_SID);
  const hasExplicitArn = stmt
    ? toArray(stmt.NotResource).includes(prefixArn(bucket, datasetId))
    : false;
  return {
    next,
    noWriteNeeded,
    bytes,
    currentBytes,
    derivativesClosed: areDerivativesClosed(next, bucket),
    expandedWildcard: !makePrivate && currentlyPrivate && !hasExplicitArn,
  };
}

/**
 * Result of a read-only bucket-policy size preflight for making a dataset
 * public (#3187).
 */
export interface PublicPolicyPreflight {
  /** True when the candidate policy fits within `MAX_BUCKET_POLICY_BYTES` (or no write is needed). */
  ok: boolean;
  /** Projected UTF-8 byte size of the policy that `markDatasetPublic` would write (or current size if no write is needed). */
  bytes: number;
  /** Current UTF-8 byte size of the live policy (0 when null). */
  currentBytes: number;
  /** Hard AWS bucket-policy cap (`MAX_BUCKET_POLICY_BYTES`). */
  capBytes: number;
  /** True when the dataset and derivative state already match the candidate policy, so no PUT is needed. */
  noWriteNeeded: boolean;
  /** True when the candidate policy fell back to `closedDerivativesArn` to stay under the cap (ADR 0145). */
  derivativesClosed: boolean;
  /** True when making `datasetId` public expands a wildcard carve-out (`?`, `??`, `???`). */
  expandedWildcard: boolean;
}

/**
 * Read-only size preflight for making `datasetId` public (#3187).
 *
 * Delegates to `planVisibilityTransition` — the exact same planner used by
 * `transitionDatasetVisibility` (including derivative carve-out fallback to
 * `closedDerivativesArn` per ADR 0145) — so the projected byte count matches
 * the actual write byte-for-byte.
 */
export function preflightPublicPolicySize(
  policy: BucketPolicy | null,
  bucket: string,
  datasetId: string,
  derivativeIds?: Iterable<string>,
): PublicPolicyPreflight {
  const plan = planVisibilityTransition(policy, bucket, datasetId, false, derivativeIds);
  return {
    ok: plan.noWriteNeeded || plan.bytes <= MAX_BUCKET_POLICY_BYTES,
    bytes: plan.bytes,
    currentBytes: plan.currentBytes,
    capBytes: MAX_BUCKET_POLICY_BYTES,
    noWriteNeeded: plan.noWriteNeeded,
    derivativesClosed: plan.derivativesClosed,
    expandedWildcard: plan.expandedWildcard,
  };
}

/**
 * What every policy writer of s3.ts is given: the Worker's environment (its
 * D1, from which the derivative carve-outs are rebuilt at every write) and the
 * sink a write tells when it put the closed derivative entry. The sink is a
 * callback so s3.ts loads no mail module: `policyWriteContext(env)` in
 * storage-policy-alert.ts builds the one that mails the admins.
 */
export interface PolicyWriteContext {
  env: Bindings;
  /** Told after a write that put the closed entry; `exactBytes` is what the exact entries would have cost. */
  onDerivativesClosed(written: { bytes: number; exactBytes: number }): Promise<void>;
}

/**
 * What a refused write was doing: a dataset creation/revert (`dataset`), a
 * publication approval (`publication`), or a rewrite of the derivative
 * carve-outs alone (`derivatives`: a license-tier change, the administrator's
 * rewrite). The alert says which.
 */
export type PolicyWriteSource = "dataset" | "publication" | "derivatives";

/**
 * A policy write refused because the policy it would write is over AWS's cap
 * (#2497, ADR 0145): the dataset carve-outs (with the closed derivative entry,
 * when there are derivative entries) do not fit. Callers with an env pass it
 * to `alertIfPolicyFull` (storage-policy-alert.ts), which mails the condition
 * of its `source`. Re-exported by s3.ts, where the writers throw it.
 */
export class BucketPolicyFullError extends Error {
  constructor(
    message: string,
    readonly bytes: number,
    readonly source: PolicyWriteSource = "dataset",
  ) {
    super(message);
    this.name = "BucketPolicyFullError";
  }
}

/** True when a policy of `bytes` bytes is above `POLICY_WARN_FRACTION` of the cap. */
export function isPolicyNearCap(bytes: number): boolean {
  return bytes > MAX_BUCKET_POLICY_BYTES * POLICY_WARN_FRACTION;
}
