/**
 * A direct derivative's folder and its two prefixes (derivative-store-direct, card D1), held to
 * `shared/contract/derivative-location-vectors.json`: every vector is built exactly, matches
 * `DERIVATIVE_FOLDER_RE` and fits `DERIVATIVE_FOLDER_MAX_BYTES`, and every refusal throws
 * `DerivativeContractError` naming its field. Never change a vector to make code pass.
 *
 * Real code, no mocks: the module is pure, so every test calls it.
 */

import { describe, expect, test } from "bun:test";
import vectors from "../shared/contract/derivative-location-vectors.json";
import {
  DERIVATIVE_FOLDER_MAX_BYTES,
  DERIVATIVE_FOLDER_RE,
  DERIVATIVE_PUBLIC_PREFIX,
  DERIVATIVE_RECORDS_PREFIX,
  DerivativeContractError,
  type DerivativeLocationFields,
  derivativeFolder,
  derivativePublicPrefix,
  derivativeRecordsPrefix,
} from "../shared/contract/derivatives.js";

const bytesOf = (text: string): number => new TextEncoder().encode(text).length;

/** The refusal a call throws: its class and field, or null when it did not throw. */
function refusalOf(call: () => unknown): { error: string; field?: string } | null {
  try {
    call();
    return null;
  } catch (err) {
    return {
      error: err instanceof Error ? err.name : typeof err,
      field: err instanceof DerivativeContractError ? err.field : undefined,
    };
  }
}

describe("the vectors file", () => {
  test("names its format, holds the three folders the card asks for and refusals of each kind", () => {
    expect(vectors.format).toBe("nemar.derivative-location-vectors.v1");
    expect(vectors.folders.map((v) => v.name)).toEqual([
      "the example of the grammar",
      "a bare version, the same folder as its tag",
      "a version and a recipe version with +",
      "the longest legal fields, 229 bytes",
    ]);
    expect(new Set(vectors.refused.map((v) => v.field))).toEqual(
      new Set(["recipe", "recipe_version", "version", "dataset", "input", "job_id"]),
    );
  });

  test("the example is the card's own folder", () => {
    expect(vectors.folders[0]?.folder).toBe(
      "nemar-floor_1.0.0-b5_v1.0.3_zarr_job_543ac4c8887db96b46e0f5e2",
    );
  });
});

describe("derivativeFolder, derivativePublicPrefix and derivativeRecordsPrefix", () => {
  for (const v of vectors.folders) {
    test(`builds ${v.name}`, () => {
      const fields = v.fields as DerivativeLocationFields;
      expect(derivativeFolder(fields)).toBe(v.folder);
      expect(derivativePublicPrefix(fields)).toBe(v.public_prefix);
      expect(derivativeRecordsPrefix(fields)).toBe(v.records_prefix);
      expect(DERIVATIVE_FOLDER_RE.test(v.folder)).toBe(true);
      expect(bytesOf(v.folder)).toBeLessThanOrEqual(DERIVATIVE_FOLDER_MAX_BYTES);
      expect(v.public_prefix).toBe(`${fields.dataset}/${DERIVATIVE_PUBLIC_PREFIX}/${v.folder}/`);
      expect(v.records_prefix).toBe(`${DERIVATIVE_RECORDS_PREFIX}/${fields.dataset}/${v.folder}/`);
    });
  }

  test("the longest legal fields make a folder of exactly the most bytes (MUTATION: a separator more or less)", () => {
    const longest = vectors.folders[3]?.folder as string;
    expect(bytesOf(longest)).toBe(DERIVATIVE_FOLDER_MAX_BYTES);
    expect(DERIVATIVE_FOLDER_MAX_BYTES).toBe(229);
  });

  for (const v of vectors.refused) {
    test(`refuses ${v.name}, naming ${v.field}`, () => {
      const fields = v.fields as DerivativeLocationFields;
      const expected = { error: "DerivativeContractError", field: v.field };
      expect(refusalOf(() => derivativePublicPrefix(fields))).toEqual(expected);
      expect(refusalOf(() => derivativeRecordsPrefix(fields))).toEqual(expected);
      // The folder alone never reads the dataset.
      if (v.field !== "dataset")
        expect(refusalOf(() => derivativeFolder(fields))).toEqual(expected);
      else expect(refusalOf(() => derivativeFolder(fields))).toBeNull();
    });
  }

  test("a value that is not text, or no object at all, is refused by field", () => {
    const base = vectors.folders[0]?.fields as DerivativeLocationFields;
    expect(
      refusalOf(() =>
        derivativeFolder({ ...base, recipe: 7 } as unknown as DerivativeLocationFields),
      ),
    ).toEqual({ error: "DerivativeContractError", field: "recipe" });
    expect(refusalOf(() => derivativeFolder(null as unknown as DerivativeLocationFields))).toEqual({
      error: "DerivativeContractError",
      field: "fields",
    });
    expect(
      refusalOf(() => derivativePublicPrefix(undefined as unknown as DerivativeLocationFields)),
    ).toEqual({ error: "DerivativeContractError", field: "fields" });
  });
});

describe("one leading v of the version", () => {
  const base = vectors.folders[0]?.fields as DerivativeLocationFields;

  test("the tag and the bare version give one folder with a single _v (MUTATION: keep the tag's v)", () => {
    expect(base.version).toBe("v1.0.3");
    expect(derivativeFolder(base)).toBe(derivativeFolder({ ...base, version: "1.0.3" }));
    expect(derivativeFolder(base)).toContain("_v1.0.3_");
    for (const v of vectors.folders)
      expect([v.name, v.folder.includes("_vv")]).toEqual([v.name, false]);
  });

  test("a bare version is kept whole (MUTATION: drop the first character of every version)", () => {
    expect(derivativeFolder({ ...base, version: "1.0.3" })).toContain("_v1.0.3_");
    expect(derivativeFolder({ ...base, version: "10.0" })).toContain("_v10.0_");
  });

  test("only one v is dropped, and a version that is v alone is refused (MUTATION: drop the empty check)", () => {
    expect(derivativeFolder({ ...base, version: "V1" })).toContain("_vV1_");
    expect(refusalOf(() => derivativeFolder({ ...base, version: "v" }))).toEqual({
      error: "DerivativeContractError",
      field: "version",
    });
  });

  test("a version that still starts with v after the one is dropped is refused (MUTATION: drop the vv check)", () => {
    for (const version of ["vv1", "vv", "vvv1.0"]) {
      expect([version, refusalOf(() => derivativeFolder({ ...base, version }))]).toEqual([
        version,
        { error: "DerivativeContractError", field: "version" },
      ]);
    }
  });

  test("the folder rule never matches a version part that starts with vv (MUTATION: drop the (?!v))", () => {
    const folder = vectors.folders[0]?.folder as string;
    const doubled = folder.replace("_v1.0.3_", "_vv1.0.3_");
    expect(doubled).toContain("_vv1.0.3_");
    expect(DERIVATIVE_FOLDER_RE.test(doubled)).toBe(false);
    expect(DERIVATIVE_FOLDER_RE.test(folder.replace("_v1.0.3_", "_vv1_"))).toBe(false);
    expect(DERIVATIVE_FOLDER_RE.test(folder)).toBe(true);
  });
});

describe("DERIVATIVE_FOLDER_RE", () => {
  test("matches only what derivativeFolder builds (MUTATION: unanchor it, or loosen a field)", () => {
    const folder = vectors.folders[0]?.folder as string;
    const refused = [
      "",
      `${folder}/`,
      `/${folder}`,
      `${folder}\n`,
      folder.replace("_v1.0.3", "_1.0.3"),
      folder.replace("_zarr_", "_edf_"),
      folder.replace("job_", "job-"),
      folder.slice(0, -1),
      `${folder}0`,
      folder.replace("nemar-floor", "Nemar-floor"),
      folder.replace("nemar-floor", "nemar.floor"),
      folder.replace("1.0.0-b5", "1.0.0/b5"),
    ];
    for (const text of refused)
      expect([text, DERIVATIVE_FOLDER_RE.test(text)]).toEqual([text, false]);
    for (const v of vectors.refused) {
      const fields = v.fields as DerivativeLocationFields;
      const joined = `${fields.recipe}_${fields.recipe_version}_v${fields.version.replace(/^v/, "")}_${fields.input}_${fields.job_id}`;
      if (v.field !== "dataset")
        expect([v.name, DERIVATIVE_FOLDER_RE.test(joined)]).toEqual([v.name, false]);
    }
  });
});
