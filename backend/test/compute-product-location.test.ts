/**
 * The location module (derivative-store-direct, card D1; `src/services/compute-product-location.ts`): where a job's
 * output and a derivative's file are, and the one read that reaches each of the four stores.
 *
 * Real stores, no mocks: the three R2 stores are Miniflare buckets, and the public bucket is the S3 stand-in
 * (`helpers/compute-s3-standin.ts`) over a fourth Miniflare bucket, reached by a request signed with
 * `s3OptionsFromEnv` through the test-only endpoint override, as the data plane's S3 tests reach theirs.
 *
 * What is pinned: a results job's output is today's `jobs/{id}/outputs/{path}` in `results`; a direct job's
 * `product/{p}` is `public` under its folder's public prefix, or `records` under the records prefix when the
 * predicate says so; a copied row is `legacy` at `d/{key}/{path}` and a row stored direct gives its derived refs;
 * `readStoreObject` and `headStoreObject` read an R2 object through its binding and a public object through the
 * stand-in, bound the bytes they read, and answer `later` when the binding or the S3 configuration is absent.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { resultsOutputKey } from "../../shared/contract/compute-launch.js";
import {
  type DerivativeLocationFields,
  derivativePublicPrefix,
  derivativeRecordsPrefix,
} from "../../shared/contract/derivatives.js";
import {
  type LocatedDerivative,
  NO_PRIVATE_FULL,
  type StoreEnv,
  StoreReadError,
  computeBucketOf,
  derivativeFileRef,
  effectiveDerivativeLocation,
  headStoreObject,
  jobOutputRef,
  legacyDerivativeLocation,
  legacyDerivativeLocationSql,
  readStoreObject,
  resultsKeyOf,
  resultsLauncherPrefix,
  resultsOutputsPrefix,
  storeBucket,
} from "../src/services/compute-product-location";
import { type ComputeS3Standin, startComputeS3Standin } from "./helpers/compute-s3-standin";
import { keepMiniflareForFile, startMiniflare } from "./helpers/miniflare-lifecycle";
import { retryInfrastructure } from "./helpers/neurobagel-harness";

const PUBLIC_BUCKET = "nemar-dev";
const JOB = "job_543ac4c8887db96b46e0f5e2";
const KEY = "ab".repeat(32);

const product: DerivativeLocationFields = {
  dataset: "nm000999",
  recipe: "nemar-floor",
  recipe_version: "1.0.0-b5",
  version: "1.0.3",
  input: "zarr",
  job_id: JOB,
};
const FOLDER = "nemar-floor_1.0.0-b5_v1.0.3_zarr_job_543ac4c8887db96b46e0f5e2";

const row = (location: string | null): LocatedDerivative => ({
  dataset_id: product.dataset,
  version: product.version,
  recipe: product.recipe,
  recipe_version: product.recipe_version,
  input: product.input,
  job_id: JOB,
  location,
});

/** The private full files, as a caller's predicate would name them: the record of the run's hardware. */
const privateRecord = (path: string): boolean => path.endsWith("_runner.json");

const host = keepMiniflareForFile({
  start: () =>
    retryInfrastructure("miniflare", () =>
      startMiniflare(
        () =>
          new Miniflare({
            modules: true,
            script: "export default { fetch() { return new Response('ok') } }",
            compatibilityDate: "2024-12-01",
            r2Buckets: ["COMPUTE_RESULTS", "COMPUTE_RECORDS", "COMPUTE_DERIVATIVES", "PUBLIC"],
          }),
        async (mf) => {
          const bucket = async (name: string) =>
            (await mf.getR2Bucket(name)) as unknown as R2Bucket;
          const buckets = {
            results: await bucket("COMPUTE_RESULTS"),
            records: await bucket("COMPUTE_RECORDS"),
            legacy: await bucket("COMPUTE_DERIVATIVES"),
            public: await bucket("PUBLIC"),
          };
          await buckets.results.list({ limit: 1 });
          return buckets;
        },
      ),
    ),
  probe: ({ results }) => results.list({ limit: 1 }),
});

/** The public bucket the stand-in serves, refreshed when the instance is replaced. */
const served: Record<string, R2Bucket> = {};
let standin: ComputeS3Standin;

beforeAll(() => {
  standin = startComputeS3Standin({ buckets: served });
});

beforeEach(async () => {
  served[PUBLIC_BUCKET] = host.current.public;
  standin.log.length = 0;
  standin.clearFailures();
  const { results, records, legacy, public: pub } = host.current;
  for (const bucket of [results, records, legacy, pub]) {
    const listed = await bucket.list();
    if (listed.objects.length > 0) await bucket.delete(listed.objects.map((o) => o.key));
  }
});

afterAll(() => {
  standin?.stop();
});

/** Every store bound and the public bucket configured, as a deployed Worker is. */
const envOf = (over: Partial<StoreEnv> = {}): StoreEnv => ({
  COMPUTE_RESULTS: host.current.results,
  COMPUTE_RECORDS: host.current.records,
  COMPUTE_DERIVATIVES: host.current.legacy,
  S3_BUCKET: PUBLIC_BUCKET,
  AWS_REGION: "auto",
  AWS_ACCESS_KEY_ID: standin.accessKeyId,
  AWS_SECRET_ACCESS_KEY: standin.secretAccessKey,
  S3_ENDPOINT_URL: `${standin.url}/${PUBLIC_BUCKET}`,
  ENVIRONMENT: "development",
  ...over,
});

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe("jobOutputRef", () => {
  test("a results job's output is today's jobs/{id}/outputs/{path} in results (MUTATION: another key)", () => {
    const ref = jobOutputRef(
      { id: JOB },
      null,
      "product/desc-floor_recordings.tsv",
      NO_PRIVATE_FULL,
    );
    expect(ref).toEqual({
      store: "results",
      key: `jobs/${JOB}/outputs/product/desc-floor_recordings.tsv`,
    });
    expect(ref.key).toBe(resultsOutputKey(JOB, "product/desc-floor_recordings.tsv"));
    // The predicate is never asked for a job that uploaded to the results bucket.
    expect(jobOutputRef({ id: JOB }, null, "product/x_runner.json", privateRecord).store).toBe(
      "results",
    );
  });

  test("a direct job's product/{p} is public under its folder, or records when the predicate says so", () => {
    expect(jobOutputRef({ id: JOB }, product, "product/sub-01/a.json", privateRecord)).toEqual({
      store: "public",
      key: `nm000999/nemar-derivatives/${FOLDER}/sub-01/a.json`,
    });
    expect(
      jobOutputRef({ id: JOB }, product, "product/sub-01/a_runner.json", privateRecord),
    ).toEqual({
      store: "records",
      key: `derivative-records/nm000999/${FOLDER}/sub-01/a_runner.json`,
    });
    expect(derivativePublicPrefix(product)).toBe(`nm000999/nemar-derivatives/${FOLDER}/`);
    expect(derivativeRecordsPrefix(product)).toBe(`derivative-records/nm000999/${FOLDER}/`);
  });

  test("a direct job's output outside product/ stays in results", () => {
    expect(jobOutputRef({ id: JOB }, product, "logs/run.txt", privateRecord)).toEqual({
      store: "results",
      key: `jobs/${JOB}/outputs/logs/run.txt`,
    });
  });

  test("another job's product location, an unsafe path, or a field outside its rule throws", () => {
    const other = "job_000000000000000000000001";
    expect(() => jobOutputRef({ id: other }, product, "product/a.json", NO_PRIVATE_FULL)).toThrow(
      RangeError,
    );
    expect(() => jobOutputRef({ id: JOB }, null, "../a.json", NO_PRIVATE_FULL)).toThrow(RangeError);
    expect(() =>
      jobOutputRef({ id: JOB }, { ...product, input: "edf" }, "product/a.json", NO_PRIVATE_FULL),
    ).toThrow("input is outside its rule");
  });
});

describe("derivativeFileRef", () => {
  test("a copied row is legacy at d/{key}/{path}; the empty path is its prefix (MUTATION: drop the location)", () => {
    const copied = row(legacyDerivativeLocation(KEY));
    expect(legacyDerivativeLocation(KEY)).toBe(`d/${KEY}/`);
    expect(derivativeFileRef(copied, "desc-floor_recordings.tsv", privateRecord)).toEqual({
      store: "legacy",
      key: `d/${KEY}/desc-floor_recordings.tsv`,
    });
    // A copied row's files are all in the derivatives bucket, whatever the predicate says.
    expect(derivativeFileRef(copied, "a_runner.json", privateRecord).store).toBe("legacy");
    expect(derivativeFileRef(copied, "", NO_PRIVATE_FULL)).toEqual({
      store: "legacy",
      key: `d/${KEY}/`,
    });
    expect(effectiveDerivativeLocation(copied)).toBe(`d/${KEY}/`);
  });

  test("a row stored direct gives the refs its own columns derive", () => {
    const direct = row(null);
    expect(derivativeFileRef(direct, "sub-01/a.json", privateRecord)).toEqual(
      jobOutputRef({ id: JOB }, product, "product/sub-01/a.json", privateRecord),
    );
    expect(derivativeFileRef(direct, "sub-01/a_runner.json", privateRecord)).toEqual(
      jobOutputRef({ id: JOB }, product, "product/sub-01/a_runner.json", privateRecord),
    );
    expect(effectiveDerivativeLocation(direct)).toBe(`nm000999/nemar-derivatives/${FOLDER}/`);
  });

  test("the SQL of a copied row's location is the same text as the function's", () => {
    expect(legacyDerivativeLocationSql("?1")).toBe("'d/' || ?1 || '/'");
  });
});

describe("the results prefixes", () => {
  test("a job's outputs and launcher files are listed under jobs/{id}/outputs/ and jobs/{id}/launcher/", () => {
    expect(resultsOutputsPrefix(JOB)).toBe(`jobs/${JOB}/outputs/`);
    expect(resultsLauncherPrefix(JOB)).toBe(`jobs/${JOB}/launcher/`);
    expect(() => resultsOutputsPrefix("job_x")).toThrow(RangeError);
    expect(() => resultsLauncherPrefix("job_x")).toThrow(RangeError);
  });
});

describe("no reader builds a location by hand", () => {
  /**
   * The card's gate, widened to the job prefixes built in a template: only the location module and the constants
   * it reads may name a results output key, a d/ prefix or a job's outputs or launcher prefix.
   */
  const GATE =
    /resultsOutputKey\(|DERIVATIVE_OBJECT_PREFIX\}|[`'"]d\/|jobs\/\$\{[^}]*\}\/(outputs|launcher)\//;
  const src = join(import.meta.dir, "..", "src");

  test("the gate's pattern catches each way a location was built (MUTATION: narrow it)", () => {
    for (const line of [
      "resultsOutputKey(job.id, path)",
      "`${DERIVATIVE_OBJECT_PREFIX}${key}/`",
      "`d/${key}/`",
      "listObjects(results, `jobs/${job.id}/outputs/`)",
      "listObjects(results, `jobs/${declared.job_id}/launcher/`)",
    ]) {
      expect([line, GATE.test(line)]).toEqual([line, true]);
    }
    expect(GATE.test('router.post("/jobs/:id/outputs/complete")')).toBe(false);
  });

  test("only the location module and its constants match it (MUTATION: build a prefix in a reader)", () => {
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts") && GATE.test(readFileSync(path, "utf8"))) {
          found.push(relative(src, path));
        }
      }
    };
    walk(src);
    expect(found.sort()).toEqual([
      "services/compute-derivative-constants.ts",
      "services/compute-product-location.ts",
    ]);
  });
});

describe("which binding and which name a store has", () => {
  test("the three R2 stores have their bindings and interface names; the public bucket has neither", () => {
    const env = envOf();
    expect(storeBucket(env, "results")).toBe(host.current.results);
    expect(storeBucket(env, "records")).toBe(host.current.records);
    expect(storeBucket(env, "legacy")).toBe(host.current.legacy);
    expect(storeBucket(env, "public")).toBeNull();
    expect(storeBucket({}, "results")).toBeNull();
    expect(computeBucketOf("results")).toBe("results");
    expect(computeBucketOf("records")).toBe("records");
    expect(computeBucketOf("legacy")).toBe("derivatives");
    expect(computeBucketOf("public")).toBeNull();
  });

  test("an address is signed only for a results ref", () => {
    expect(resultsKeyOf({ store: "results", key: "jobs/x" })).toBe("jobs/x");
    for (const store of ["records", "legacy", "public"] as const) {
      expect(() => resultsKeyOf({ store, key: "k" })).toThrow(RangeError);
    }
  });
});

describe("readStoreObject and headStoreObject", () => {
  test("an R2 object is read through its store's own binding, bounded (MUTATION: read another binding)", async () => {
    const env = envOf();
    const ref = jobOutputRef({ id: JOB }, null, "product/a.json", NO_PRIVATE_FULL);
    // The same key in another R2 store is not this object.
    await host.current.records.put(ref.key, "the records bucket's");
    await host.current.results.put(ref.key, '{"a":1}');
    const read = await readStoreObject(env, ref, 1024);
    expect(read.kind).toBe("ok");
    if (read.kind !== "ok") return;
    expect(text(read.bytes)).toBe('{"a":1}');
    expect(read.size).toBe(7);
    const head = await headStoreObject(env, ref);
    expect(head).toEqual({ kind: "ok", size: 7, etag: read.etag });

    expect(await readStoreObject(env, ref, 6)).toEqual({ kind: "too_large", size: 7 });
    const legacy = derivativeFileRef(row(legacyDerivativeLocation(KEY)), "t.tsv", NO_PRIVATE_FULL);
    expect(await readStoreObject(env, legacy, 1024)).toEqual({ kind: "absent" });
    expect(await headStoreObject(env, legacy)).toEqual({ kind: "absent" });
    await host.current.legacy.put(legacy.key, "path\tstatus\n");
    const there = await readStoreObject(env, legacy, 1024);
    expect(there.kind === "ok" && text(there.bytes)).toBe("path\tstatus\n");
  });

  test("a range of an R2 object reads only those bytes, bounded by the range and not the object", async () => {
    const env = envOf();
    const ref = { store: "legacy" as const, key: `d/${KEY}/t.tsv` };
    await host.current.legacy.put(ref.key, "0123456789");
    const part = await readStoreObject(env, ref, 4, { offset: 3, length: 4 });
    expect(part.kind === "ok" && [text(part.bytes), part.size]).toEqual(["3456", 10]);
  });

  test("a range longer than the bound is too_large before anything is read (MUTATION: read it first)", async () => {
    const env = envOf();
    const pub = jobOutputRef({ id: JOB }, product, "product/t.tsv", NO_PRIVATE_FULL);
    const legacy = { store: "legacy" as const, key: `d/${KEY}/t.tsv` };
    // Neither object exists: an answer of too_large, not absent, says nothing was asked of the store.
    expect(await readStoreObject(env, pub, 3, { offset: 0, length: 4 })).toEqual({
      kind: "too_large",
      size: 4,
    });
    expect(await readStoreObject(env, legacy, 3, { offset: 0, length: 4 })).toEqual({
      kind: "too_large",
      size: 4,
    });
    expect(standin.log).toEqual([]);
  });

  test("a public object is read with a signed GET and a signed HEAD through the stand-in", async () => {
    const env = envOf();
    const ref = jobOutputRef({ id: JOB }, product, "product/sub-01/a.json", NO_PRIVATE_FULL);
    expect(ref.store).toBe("public");
    await host.current.public.put(ref.key, "public bytes");
    // The same key in an R2 binding is never read for a public ref.
    await host.current.results.put(ref.key, "not these");
    const read = await readStoreObject(env, ref, 1024);
    expect(read.kind === "ok" && [text(read.bytes), read.size]).toEqual(["public bytes", 12]);
    const head = await headStoreObject(env, ref);
    expect(head.kind === "ok" && head.size).toBe(12);
    expect(head.kind === "ok" && read.kind === "ok" && head.etag === read.etag).toBe(true);
    expect(standin.log.map((r) => [r.op, r.bucket, r.key, r.status, r.presigned])).toEqual([
      ["GetObject", PUBLIC_BUCKET, ref.key, 200, false],
      ["HeadObject", PUBLIC_BUCKET, ref.key, 200, false],
    ]);
  });

  test("a public object over the bound is too_large, an absent one absent, and an error throws", async () => {
    const env = envOf();
    const ref = jobOutputRef({ id: JOB }, product, "product/big.bin", NO_PRIVATE_FULL);
    expect(await readStoreObject(env, ref, 1024)).toEqual({ kind: "absent" });
    expect(await headStoreObject(env, ref)).toEqual({ kind: "absent" });
    await host.current.public.put(ref.key, "x".repeat(2048));
    expect(await readStoreObject(env, ref, 1024)).toEqual({ kind: "too_large", size: 2048 });
    standin.failWith({ op: "GetObject", status: 500, code: "InternalError" });
    const err = await readStoreObject(env, ref, 4096).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreReadError);
    expect((err as StoreReadError).status).toBe(500);
  });

  test("an absent binding or an incomplete S3 configuration reads as later, never absent (MUTATION: answer absent)", async () => {
    const results = jobOutputRef({ id: JOB }, null, "product/a.json", NO_PRIVATE_FULL);
    const records = jobOutputRef({ id: JOB }, product, "product/a_runner.json", privateRecord);
    const legacy = derivativeFileRef(row(legacyDerivativeLocation(KEY)), "a.json", NO_PRIVATE_FULL);
    const pub = jobOutputRef({ id: JOB }, product, "product/a.json", NO_PRIVATE_FULL);
    await host.current.results.put(results.key, "x");
    const unbound = envOf({
      COMPUTE_RESULTS: undefined,
      COMPUTE_RECORDS: undefined,
      COMPUTE_DERIVATIVES: undefined,
    });
    for (const ref of [results, records, legacy]) {
      expect(await readStoreObject(unbound, ref, 1024)).toEqual({ kind: "later" });
      expect(await headStoreObject(unbound, ref)).toEqual({ kind: "later" });
    }
    for (const missing of [
      "S3_BUCKET",
      "AWS_REGION",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ] as const) {
      const env = envOf({ [missing]: "" });
      expect([missing, await readStoreObject(env, pub, 1024)]).toEqual([
        missing,
        { kind: "later" },
      ]);
      expect([missing, await headStoreObject(env, pub)]).toEqual([missing, { kind: "later" }]);
    }
    expect(standin.log).toEqual([]);
  });
});
