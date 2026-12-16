/** CI TIER: process. Starts local workerd for the D1 binding. */
import { expect, test } from "bun:test";
import { DEFAULT_COMPUTE_POLICY } from "../../shared/contract/compute";
import { ComputePolicyUnreadable, getPolicy, putPolicy } from "../src/services/compute-policy";
import { COMPUTE_RELEASE_CANCEL_SQL } from "../src/services/compute-release";
import { hashApiKey } from "../src/services/token";
import type { Bindings } from "../src/types/bindings";
import { COMPUTE_KEYS, makeComputeApp } from "./helpers/compute-app";
import { jobId } from "./helpers/compute-ledger";
import { seedUser } from "./helpers/compute-seed";
import { miniflareD1ForFile } from "./helpers/miniflare-d1";

const database = miniflareD1ForFile();
const handle = makeComputeApp();
const policy = {
  ...DEFAULT_COMPUTE_POLICY,
  retention: { ...DEFAULT_COMPUTE_POLICY.retention, recordsYears: 12 },
};
const releaseKeys = { release: { future: "release" }, canary: { future: "canary" }, revoked: [] };
const forwardPolicy = { ...policy, pipelines: { ...policy.pipelines, ...releaseKeys } };

async function storePolicy(db: D1Database, owner: number, value: unknown): Promise<void> {
  await db
    .prepare("INSERT INTO compute_policy (policy_json, set_by) VALUES (?, ?)")
    .bind(JSON.stringify(value), owner)
    .run();
}

test("reads the stored policy and strips all three release keys", async () => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await storePolicy(db, owner, forwardPolicy);

  const result = await getPolicy(db);
  expect(result.policy).toEqual(policy);
});

test("the owner policy route returns 200 with release keys in storage", async () => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await db
    .prepare("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)")
    .bind(owner, await hashApiKey(COMPUTE_KEYS.owner), COMPUTE_KEYS.owner.slice(0, 8))
    .run();
  await storePolicy(db, owner, forwardPolicy);

  const response = await handle(
    new Request("http://api.test/admin/compute/policy", {
      headers: { Authorization: `Bearer ${COMPUTE_KEYS.owner}` },
    }),
    { DB: db, ENVIRONMENT: "test" } as Bindings,
  );
  expect(response.status).toBe(200);
  expect((await response.json()).policy).toEqual(policy);
});

test("account cancellation SQL still uses the stored record retention years", async () => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await storePolicy(db, owner, forwardPolicy);
  const job = jobId(1);
  await db
    .prepare(
      `INSERT INTO compute_jobs (id, account_id, source, kind, app_id, app_version, spec_digest,
                                partition, pool, nodes, cores_per_node, minutes)
       VALUES (?, ?, 'cli', 'batch', 'nemar-launch', '1.0.0', ?, 'shared', 'cpu', 1, 4, 60)`,
    )
    .bind(job, owner, "a".repeat(64))
    .run();
  await db.prepare(COMPUTE_RELEASE_CANCEL_SQL).bind(owner).run();

  const retainedForPolicyYears = await db
    .prepare(
      "SELECT retention_until = datetime(ended_at, ?) AS matches FROM compute_jobs WHERE id = ?",
    )
    .bind(`+${policy.retention.recordsYears} years`, job)
    .first<number>("matches");
  expect(retainedForPolicyYears).toBe(1);
});

test.each(Object.entries(releaseKeys))("putPolicy refuses pipelines.%s", async (key, value) => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  const input = { ...policy, pipelines: { ...policy.pipelines, [key]: value } };

  expect(await putPolicy(db, owner, input)).toEqual({
    ok: false,
    code: "invalid_policy",
    issues: [{ path: "pipelines", code: "unrecognized_keys" }],
  });
});

test.each([
  ["at the top level", { ...forwardPolicy, extra: true }],
  ["under pipelines", { ...forwardPolicy, pipelines: { ...forwardPolicy.pipelines, other: true } }],
])("rejects unknown stored keys %s", async (_where, input) => {
  const db: D1Database = database.d1;
  const owner = await seedUser(db, { role: "owner" });
  await storePolicy(db, owner, input);

  await expect(getPolicy(db)).rejects.toThrow(ComputePolicyUnreadable);
});
