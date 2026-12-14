/**
 * The license tiers split in two, exactly (plan derivative-store-direct, card D2 decision 1; ADR 0175 decision 8):
 * a dataset of an OPEN tier (`OPEN_LICENSE_TIERS`, the outputs route's) may have a public derivative with no
 * carve-out, and a dataset of a CARVE-OUT tier (`DERIVATIVE_CARVE_OUT_TIERS`, the bucket policy's) has its
 * derivative folder kept private. The two lists are declared in two modules, so this pins that they never
 * overlap and together name every tier of `LICENSE_TIERS`: a tier added to the catalog must be placed in one
 * of them, and until it is the outputs route treats it as a carve-out tier (it fails closed).
 */

import { describe, expect, test } from "bun:test";
import { LICENSE_TIERS } from "../../shared/license-tiers";
import { DERIVATIVE_CARVE_OUT_TIERS } from "../src/services/bucket-policy";
import { OPEN_LICENSE_TIERS } from "../src/services/compute-outputs";

describe("the open and the carve-out license tiers", () => {
  test("are disjoint", () => {
    expect(DERIVATIVE_CARVE_OUT_TIERS.filter((t) => OPEN_LICENSE_TIERS.has(t))).toEqual([]);
  });

  test("together are exactly LICENSE_TIERS", () => {
    const union = [...new Set([...OPEN_LICENSE_TIERS, ...DERIVATIVE_CARVE_OUT_TIERS])].sort();
    expect(union).toEqual([...LICENSE_TIERS].sort());
    expect(OPEN_LICENSE_TIERS.size + DERIVATIVE_CARVE_OUT_TIERS.length).toBe(LICENSE_TIERS.length);
  });
});
