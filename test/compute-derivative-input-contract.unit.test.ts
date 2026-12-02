/**
 * A recipe that starts from a stored derivative of the same dataset version (ADR 0148, nemar-cli #2584):
 * what a job's specification records of the parent (`derivative_inputs`), launch specification version 3
 * (version 2 and that one optional member), the route the launcher fetches a staged copy through, where the
 * launcher places it, and the word a launcher fails with when the copy is not the one named.
 *
 * The contract only: nothing writes or reads the member yet, so every job the Worker builds today is the
 * document it was, byte for byte. Real schemas, no mocks: zod and the shared JSON Schema judge one corpus.
 */

import { describe, expect, test } from "bun:test";
import { Ajv2020 } from "ajv/dist/2020";
import { RECIPE_FLOOR_DECISIONS_FLAG } from "../shared/compute-recipes";
import {
  LAUNCHER_DETAILS,
  PLATFORM_LAUNCHER_DETAILS,
  isPlatformFailure,
} from "../shared/compute-state";
import {
  COMPUTE_DATASET_ID_RE,
  COMPUTE_DERIVATIVE_INPUTS_MAX,
  COMPUTE_DERIVATIVE_INPUT_MAX_BYTES,
  COMPUTE_DERIVATIVE_INPUT_PATH_RE,
  COMPUTE_RECIPE_NAME_RE,
  DerivativeInputSchema,
  JobSpecSchema,
  canonicalJobSpec,
  repeatedDerivativeInput,
} from "../shared/contract/compute";
import {
  DERIVATIVE_INPUT_CONTAINER_DIR,
  DERIVATIVE_INPUT_MAX_BYTES,
  DerivativeInputRequestSchema,
  DerivativeInputResponseSchema,
  LAUNCH_SPEC_VERSION,
  LaunchSpecSchema,
  derivativeInputContainerPath,
  encodeLaunchSpec,
  launchSpecFits,
} from "../shared/contract/compute-launch";
import launchSchema from "../shared/contract/compute-launch.schema.json";

const HEX = "c".repeat(64);
const KEY = "a".repeat(64);
const IMAGE = `docker://ghcr.io/nemarorg/nemar-python@sha256:${"e".repeat(64)}`;
const DECISIONS = "desc-nemarfloor_decisions.json";

/** The one file the first consumer reads: the stored floor's decisions. */
const FLOOR = { recipe: "nemar-floor", key: KEY, path: DECISIONS, sha256: HEX, size: 8_000_000 };

/** A recipe job of nemar-ica on the serving copy, as the dispatcher would write it, plus `extra`. */
function icaJob(extra: Record<string, unknown> = {}) {
  return {
    name: "nemar-ica nm000104 v1.0.2",
    runtime: "image",
    image: IMAGE,
    recipe: "nemar-ica",
    command: ["nemar-recipe", "run", "nemar-ica", "--input", "zarr"],
    args: ["--dataset-id", "nm000104"],
    datasets: [{ id: "nm000104", version: "v1.0.2" }],
    partition: "gpu-shared",
    gpus: 1,
    minutes: 720,
    ...extra,
  };
}

// --- The job's specification ----------------------------------------------------------------------

describe("what a job's specification records of the derivative it starts from", () => {
  test("a recipe job records each staged file: recipe, key, path, digest and size", () => {
    expect(JobSpecSchema.safeParse(icaJob({ derivative_inputs: [FLOOR] })).success).toBe(true);
    const four = ["a", "b", "c", "d"].map((p) => ({ ...FLOOR, path: `${p}.json` }));
    expect(JobSpecSchema.safeParse(icaJob({ derivative_inputs: four })).success).toBe(true);
  });

  test("a job without the member keeps its bytes: the parsed document has no such key", () => {
    const parsed = canonicalJobSpec(JobSpecSchema.parse(icaJob()));
    expect("derivative_inputs" in parsed).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain("derivative_inputs");
  });

  test("the member follows serving_index in the recorded document, so earlier members keep their order", () => {
    const parsed = JobSpecSchema.parse(
      icaJob({ serving_index: { reason: "no_index" }, derivative_inputs: [FLOOR] }),
    );
    const keys = Object.keys(parsed);
    expect(keys.indexOf("derivative_inputs")).toBe(keys.indexOf("serving_index") + 1);
    expect(keys.indexOf("datasets")).toBe(keys.indexOf("derivative_inputs") + 1);
  });

  test("the bounds are four files of at most 256 MiB each", () => {
    expect(COMPUTE_DERIVATIVE_INPUTS_MAX).toBe(4);
    expect(COMPUTE_DERIVATIVE_INPUT_MAX_BYTES).toBe(256 * 1024 * 1024);
    expect(DERIVATIVE_INPUT_MAX_BYTES).toBe(COMPUTE_DERIVATIVE_INPUT_MAX_BYTES);
    const at = (size: number) =>
      JobSpecSchema.safeParse(icaJob({ derivative_inputs: [{ ...FLOOR, size }] })).success;
    expect(at(COMPUTE_DERIVATIVE_INPUT_MAX_BYTES)).toBe(true);
    expect(at(COMPUTE_DERIVATIVE_INPUT_MAX_BYTES + 1)).toBe(false);
    expect(at(1)).toBe(true);
    expect(at(0)).toBe(false);
  });

  test("a job that is not a recipe's is refused the member, naming the field", () => {
    const person = {
      name: "mine",
      runtime: "python",
      entry: "run.py",
      bundle: { size: 10, sha256: HEX },
      partition: "shared",
      minutes: 10,
    };
    expect(JobSpecSchema.safeParse(person).success).toBe(true);
    const refused = JobSpecSchema.safeParse({ ...person, derivative_inputs: [FLOOR] });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((i) => i.path.join("."))).toEqual(["derivative_inputs"]);
  });

  test("a recipe never starts from its own derivative, and no two entries name one file", () => {
    for (const inputs of [
      [{ ...FLOOR, recipe: "nemar-ica" }],
      [FLOOR, { ...FLOOR, sha256: "d".repeat(64) }],
    ]) {
      const refused = JobSpecSchema.safeParse(icaJob({ derivative_inputs: inputs }));
      expect(refused.success, JSON.stringify(inputs)).toBe(false);
      expect(refused.error?.issues.map((i) => i.path.join("."))).toEqual(["derivative_inputs"]);
    }
  });

  test("every entry names one parent recipe and one parent key; the launch specification stays general", () => {
    const two = { ...FLOOR, path: "other.json", sha256: "d".repeat(64) };
    expect(JobSpecSchema.safeParse(icaJob({ derivative_inputs: [FLOOR, two] })).success).toBe(true);
    for (const other of [
      { ...two, key: "b".repeat(64) },
      { ...two, recipe: "nemar-other" },
      { ...FLOOR, recipe: "nemar-other" },
    ]) {
      const refused = JobSpecSchema.safeParse(icaJob({ derivative_inputs: [FLOOR, other] }));
      expect(refused.success, JSON.stringify(other)).toBe(false);
      expect(refused.error?.issues.map((i) => i.path.join("."))).toEqual(["derivative_inputs"]);
    }
    // The launch specification takes files of two parents, and the same name from two recipes.
    expect(
      LaunchSpecSchema.safeParse(
        withInputs([FLOOR, { ...FLOOR, recipe: "nemar-other", key: "b".repeat(64) }]),
      ).success,
    ).toBe(true);
  });

  test("anything else under the field is refused", () => {
    const five = ["a", "b", "c", "d", "e"].map((p) => ({ ...FLOOR, path: `${p}.json` }));
    for (const value of [
      [],
      five,
      [{ ...FLOOR, path: "sub-01/x.json" }],
      [{ ...FLOOR, path: ".hidden" }],
      [{ ...FLOOR, path: ".." }],
      [{ ...FLOOR, path: `${"a".repeat(129)}` }],
      [{ ...FLOOR, path: "a b.json" }],
      [{ ...FLOOR, path: "café.json" }],
      [{ ...FLOOR, path: "a.json\n" }],
      [{ ...FLOOR, key: "A".repeat(64) }],
      [{ ...FLOOR, key: "a".repeat(63) }],
      [{ ...FLOOR, sha256: `sha256:${HEX}` }],
      [{ ...FLOOR, recipe: "Nemar-floor" }],
      [{ ...FLOOR, url: "https://x.test/d.json" }],
      [{ recipe: "nemar-floor", key: KEY, path: DECISIONS, sha256: HEX }],
      [{ reason: "parent_not_stored" }],
      FLOOR,
      null,
    ]) {
      expect(
        JobSpecSchema.safeParse(icaJob({ derivative_inputs: value })).success,
        JSON.stringify(value),
      ).toBe(false);
    }
  });

  test("the duplicate rule is one function, judged on its own", () => {
    expect(repeatedDerivativeInput([])).toBe(-1);
    expect(repeatedDerivativeInput([FLOOR, { ...FLOOR, recipe: "x" }])).toBe(-1);
    expect(repeatedDerivativeInput([FLOOR, { ...FLOOR, recipe: "x" }, FLOOR])).toBe(2);
    expect(DerivativeInputSchema.safeParse(FLOOR).success).toBe(true);
  });
});

// --- The launch specification, version 3 ----------------------------------------------------------

const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true });
ajv.addSchema(launchSchema);
const SCHEMA_ID = (launchSchema as { $id: string }).$id;
const validateRoot = ajv.getSchema(SCHEMA_ID);
const validateRequest = ajv.getSchema(`${SCHEMA_ID}#/$defs/derivative_input_request`);
const validateResponse = ajv.getSchema(`${SCHEMA_ID}#/$defs/derivative_input_response`);
if (!validateRoot || !validateRequest || !validateResponse) {
  throw new Error("the launch schema did not compile");
}

const LAUNCH = {
  job_id: "job_0123456789abcdef01234567",
  runtime: "image",
  command: ["nemar-recipe", "run", "nemar-ica"],
  args: [],
  datasets: [{ id: "nm000104", version: "v1.0.2" }],
  api_base: "https://api.example.test",
  image: { uri: IMAGE, digest: `sha256:${"e".repeat(64)}`, sif: `${"e".repeat(64)}.sif` },
  env: {},
  resources: { gpus: 1 },
  limits: { max_files: 38000, max_total_bytes: 1073741824 },
  job_token: "t".repeat(43),
};

/** One document with the verdict both engines must give it. */
type Case = readonly [label: string, doc: unknown, valid: boolean];

function agree(
  cases: readonly Case[],
  json: (d: unknown) => boolean,
  zod: (d: unknown) => boolean,
) {
  expect(cases.some(([, , v]) => v)).toBe(true);
  expect(cases.some(([, , v]) => !v)).toBe(true);
  for (const [label, doc, valid] of cases) {
    expect(json(doc), `JSON Schema: ${label}`).toBe(valid);
    expect(zod(doc), `zod: ${label}`).toBe(valid);
  }
}

const withInputs = (inputs: unknown) => ({ ...LAUNCH, derivative_inputs: inputs });

const V3_CASES: readonly Case[] = [
  ["a version 2 document with no member", LAUNCH, true],
  [
    "a version 2 document with a staged serving index",
    { ...LAUNCH, serving_index: { sha256: HEX, size: 812 } },
    true,
  ],
  ["one staged file", withInputs([FLOOR]), true],
  [
    "four staged files",
    withInputs(["a", "b", "c", "d"].map((p) => ({ ...FLOOR, path: `${p}.json` }))),
    true,
  ],
  ["a file of 256 MiB", withInputs([{ ...FLOOR, size: 256 * 1024 * 1024 }]), true],
  ["a file name of 128 characters", withInputs([{ ...FLOOR, path: `a${"b".repeat(127)}` }]), true],
  [
    "a serving index and a staged file",
    { ...withInputs([FLOOR]), serving_index: { sha256: HEX, size: 812 } },
    true,
  ],

  ["an empty list", withInputs([]), false],
  [
    "five staged files",
    withInputs(["a", "b", "c", "d", "e"].map((p) => ({ ...FLOOR, path: `${p}.json` }))),
    false,
  ],
  ["a file over 256 MiB", withInputs([{ ...FLOOR, size: 256 * 1024 * 1024 + 1 }]), false],
  ["an empty file", withInputs([{ ...FLOOR, size: 0 }]), false],
  ["a nested path", withInputs([{ ...FLOOR, path: "sub-01/x.json" }]), false],
  ["a dot path", withInputs([{ ...FLOOR, path: ".." }]), false],
  ["a file name of 129 characters", withInputs([{ ...FLOOR, path: "a".repeat(129) }]), false],
  ["a path with a trailing newline", withInputs([{ ...FLOOR, path: `${DECISIONS}\n` }]), false],
  ["a key in capitals", withInputs([{ ...FLOOR, key: "A".repeat(64) }]), false],
  ["a key with a trailing newline", withInputs([{ ...FLOOR, key: `${KEY}\n` }]), false],
  ["a recipe in capitals", withInputs([{ ...FLOOR, recipe: "NEMAR-floor" }]), false],
  ["a digest with a prefix", withInputs([{ ...FLOOR, sha256: `sha256:${HEX}` }]), false],
  ["a url", withInputs([{ ...FLOOR, url: "https://x.test/d.json" }]), false],
  [
    "no size",
    withInputs([{ recipe: "nemar-floor", key: KEY, path: DECISIONS, sha256: HEX }]),
    false,
  ],
  ["an object, not a list", withInputs(FLOOR), false],
  ["a refusal word", withInputs([{ reason: "parent_not_stored" }]), false],
];

describe("launch specification version 3 is version 2 and one optional member", () => {
  test("the version is nemar.launch-spec.v3, named in the schema's title", () => {
    expect(LAUNCH_SPEC_VERSION).toBe("nemar.launch-spec.v3");
    expect(launchSchema.title).toBe(LAUNCH_SPEC_VERSION);
  });

  test("zod and the JSON Schema give every document the same, expected, verdict", () => {
    agree(
      V3_CASES,
      (d) => validateRoot(d) as boolean,
      (d) => LaunchSpecSchema.safeParse(d).success,
    );
  });

  test("two entries that name one file are refused by zod, a rule the JSON Schema cannot state", () => {
    const doc = withInputs([FLOOR, { ...FLOOR, key: "b".repeat(64), sha256: "d".repeat(64) }]);
    expect(validateRoot(doc)).toBe(true);
    const refused = LaunchSpecSchema.safeParse(doc);
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((i) => i.path.join("."))).toEqual(["derivative_inputs.1"]);
    expect(launchSchema.properties.derivative_inputs.description).toContain("same recipe and path");
  });

  test("a version 2 document encodes to the same bytes it always did", () => {
    // The text the serving index test pins (ADR 0141), byte for byte: version 3 moves nothing.
    const v2 = encodeLaunchSpec({ ...LAUNCH, serving_index: { sha256: HEX, size: 812 } });
    expect(v2).toContain(`"args":[],"serving_index":{"sha256":"${HEX}","size":812},"datasets"`);
    expect(v2).not.toContain("derivative_inputs");
    expect(encodeLaunchSpec(JSON.parse(v2))).toBe(v2);
  });

  test("the member is written after serving_index and before datasets", () => {
    const text = encodeLaunchSpec({
      ...withInputs([FLOOR]),
      serving_index: { sha256: HEX, size: 812 },
    });
    expect(text).toContain(
      `"serving_index":{"sha256":"${HEX}","size":812},"derivative_inputs":[{"recipe":"nemar-floor","key":"${KEY}","path":"${DECISIONS}","sha256":"${HEX}","size":8000000}],"datasets"`,
    );
  });

  test("the root description names every open response, before nemar-process copies the bytes", () => {
    for (const name of [
      "bundle_response",
      "outputs_response",
      "serving_index_response",
      "derivative_input_response",
    ]) {
      expect(launchSchema.description).toContain(name);
    }
    expect(launchSchema.description).toContain("the four responses");
  });

  test("the schema's bounds and patterns are the contract's", () => {
    const member = launchSchema.properties.derivative_inputs;
    expect(member.type).toBe("array");
    expect(member.minItems).toBe(1);
    expect(member.maxItems).toBe(COMPUTE_DERIVATIVE_INPUTS_MAX);
    expect(member.items.additionalProperties).toBe(false);
    expect(member.items.required).toEqual(["recipe", "key", "path", "sha256", "size"]);
    expect(member.items.properties.size.maximum).toBe(DERIVATIVE_INPUT_MAX_BYTES);
    // A pattern is the regex's source with its `$` written as the engine-neutral end.
    const neutral = (re: RegExp) => re.source.replace(/\$$/, "(?![\\s\\S])");
    expect(member.items.properties.path.pattern).toBe(neutral(COMPUTE_DERIVATIVE_INPUT_PATH_RE));
    expect(member.items.properties.recipe.pattern).toBe(neutral(COMPUTE_RECIPE_NAME_RE));
    expect(launchSchema.required).not.toContain("derivative_inputs");
  });

  test("a recipe job with four staged files fits, its worst case counted", () => {
    const four = ["a", "b", "c", "d"].map((p) => ({ ...FLOOR, path: `${p}${"x".repeat(120)}` }));
    const job = JobSpecSchema.parse(
      icaJob({ derivative_inputs: four, serving_index: { sha256: HEX, size: 812 } }),
    );
    expect(launchSpecFits(job)).toBe(true);
  });
});

// --- The route the launcher fetches a staged copy through ------------------------------------------

describe("POST /compute/jobs/:id/derivative-input", () => {
  test("the request names one staged copy by its digest and nothing else (closed)", () => {
    agree(
      [
        ["a digest", { sha256: HEX }, true],
        ["a digest in capitals", { sha256: "C".repeat(64) }, false],
        ["a digest with a trailing newline", { sha256: `${HEX}\n` }, false],
        ["no digest", {}, false],
        ["a key as well", { sha256: HEX, key: KEY }, false],
        ["a path instead", { path: DECISIONS }, false],
      ],
      (d) => validateRequest(d) as boolean,
      (d) => DerivativeInputRequestSchema.safeParse(d).success,
    );
  });

  test("the answer is a presigned GET and its expiry, open as the bundle's is", () => {
    const answer = { url: "https://r2.example.test/d", expires_at: "2026-12-01T12:00:00Z" };
    agree(
      [
        ["the answer", answer, true],
        ["the answer with a key the launcher does not know", { ...answer, extra: 1 }, true],
        ["a url that is not http", { ...answer, url: "ftp://x" }, false],
        ["no expiry", { url: answer.url }, false],
      ],
      (d) => validateResponse(d) as boolean,
      (d) => DerivativeInputResponseSchema.safeParse(d).success,
    );
    expect(launchSchema.$defs.derivative_input_response.description).toContain(
      "never in the derivatives bucket",
    );
  });
});

// --- Where the launcher places it, and what the recipe is handed --------------------------------------

describe("where a staged derivative file lives in the container", () => {
  test("/data/derived/<recipe>/<path>, a directory no dataset id can name", () => {
    expect(DERIVATIVE_INPUT_CONTAINER_DIR).toBe("/data/derived");
    expect(COMPUTE_DATASET_ID_RE.test("derived")).toBe(false);
    expect(derivativeInputContainerPath(FLOOR)).toBe(
      "/data/derived/nemar-floor/desc-nemarfloor_decisions.json",
    );
    for (const bad of [
      { recipe: "nemar-floor", path: "../x" },
      { recipe: "nemar-floor", path: "a/b" },
      { recipe: "..", path: "x" },
      { recipe: "nemar-floor", path: "" },
    ]) {
      expect(() => derivativeInputContainerPath(bad), JSON.stringify(bad)).toThrow(RangeError);
    }
  });

  test("the stored floor's decisions are handed with --floor-decisions", () => {
    expect(RECIPE_FLOOR_DECISIONS_FLAG).toBe("--floor-decisions");
  });

  test("a staged copy that is not the one named fails the job with one word, the platform's", () => {
    expect(LAUNCHER_DETAILS.dataset_fetch_failed).toContain("derivative_input_mismatch");
    expect(PLATFORM_LAUNCHER_DETAILS).toContain("derivative_input_mismatch");
    expect(isPlatformFailure("dataset_fetch_failed", "derivative_input_mismatch")).toBe(true);
  });
});
