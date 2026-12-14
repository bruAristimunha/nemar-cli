/**
 * The recipe registry's tuple against the nemar-process sources it copies (#2329 review round 1).
 *
 * `shared/compute-recipes.ts` declares each recipe's `version` and `engine`, and a finished run whose record
 * names another tuple holds the claimed one (`tuple_mismatch`, then `registry_drift`). Those values are copies:
 * the recipe's `RECIPE_VERSION` in `recipes/nemar_process/<recipe>/steps.py`, and eegprep as the image reports
 * it, `eegprep@<version>+<commit>` from the eegprep block of `uv.lock`, which is what the image installs (bare
 * `eegprep@<version>` when eegprep comes from an index; nemar-process `common/versions.py`). This test reads a nemar-process checkout and compares.
 *
 * The checkout is named in `NEMAR_PROCESS_DIR`. Without it the comparison SKIPS VISIBLY on a developer
 * machine; `NEMAR_REQUIRE_PROCESS_RECIPES=1` (set by the CI workflow, which checks out nemar-process `dev`,
 * or a pinned nemar-process commit while the two repositories' recipes are mid-release out of step, with
 * these files in its sparse list) makes a missing checkout or file FAIL, so a broken checkout cannot quietly
 * disable the comparison.
 *
 * The same checkout holds each recipe's `STEP_ORDER`, `PRE_CHECKS` and `CHECKPOINTS`, which the registry's
 * step-to-checkpoint map copies (ADR 0134 decision 2). The map's steps are `STEP_ORDER` plus `PRE_CHECKS`:
 * without the pre-checks, every floor step for `nemar-floor`, and the floor's steps it re-runs then its own
 * for `nemar-ica`, in that order; each pre-check at `preprocess`. A `steps.py` that declares `CHECKPOINTS`
 * must declare `PRE_CHECKS` too, and its `CHECKPOINTS` must be the registry's map, step for step.
 *
 * The floor on the Zarr input has steps of its own after `STEP_ORDER`'s (`RECIPE_ZARR_STEPS`: `signal`, from
 * `1.0.0-b6`, ADR 0176), declared as `ZARR_STEPS` beside `STEP_ORDER`, which the archive input and nemar-ica share
 * and which does not list them: the floor's map is `STEP_ORDER` then its `ZARR_STEPS`, and a map that counts one
 * needs the `steps.py` to declare them, equal to the map's, so a Zarr-only step is never counted unseen.
 *
 * A recipe's quality plugins (ADR 0134 decisions 6 and 7) are steps of the map too, all at `quality` (ADR 0137
 * removed the `figures` checkpoint), declared in nemar-process as `PLUGINS = (("name", "version"), ...)` beside
 * `STEP_ORDER`, which does not list them. Until a `steps.py` declares `PLUGINS` (nemar-process
 * commits from before it added them), its `CHECKPOINTS` may hold all of the registry's plugin steps (nemar-process #78 lists `quality`) or
 * none, the comparison then leaving them out, and a checkpoint left empty by that; once it declares them, its
 * plugin names, in order, must be the map's plugin steps and its `CHECKPOINTS` the whole map.
 *
 * Each recipe's `terminalEntryExits` (#2065; ADR 0118, amendment of 2026-12-02) copies the "nothing to process"
 * exits of `recipes/nemar_process/cli.py`, which both recipes share: `EXIT_NO_RECORDINGS` and `EXIT_NO_COMPATIBLE`,
 * and never `EXIT_NONE_SUCCEEDED`, which stays a counted failure. `nemar-ica` adds its data gate's
 * (`EXIT_ICA_DATA_GATED`, cli.py's `GATED_EXITS`), whose word `NEMAR_ICA_GATED_EXITS` copies.
 *
 * A `nemar-floor` job on the Zarr input is granted memory sized from its dataset by nemar-process's own width rule
 * (ADR 0163; `backend/src/services/compute-floor-memory.ts`), so its constants, its formulas and the rule that picks
 * the stores it sizes are copies of `recipes/nemar_process/nemar_floor/parallel.py`, `common/width.py` and
 * `common/zarr_input.py`, compared here as text from the same checkout. The job's read bound is checked
 * against nemar-process's documentation only. Every EEG store with a known size contributes to the grant.
 *
 * The parsing helpers are pinned on literal text by the first cases below.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FLOOR_BASE_MIB,
  FLOOR_BYTES_PER_CHANNEL_SAMPLE,
  FLOOR_MARGIN,
  FLOOR_MAX_WIDTH,
  FLOOR_PARENT_MIB,
  FLOOR_ZARR_CPU_PERCENT,
} from "../backend/src/services/compute-floor-memory";
import {
  COMPUTE_RECIPES,
  NEMAR_ICA_GATED_EXITS,
  RECIPE_PLUGIN_STEPS,
  RECIPE_PRE_CHECKS,
  RECIPE_ZARR_STEPS,
  findRecipe,
} from "../shared/compute-recipes";

/**
 * The value of `RECIPE_VERSION` in a recipe's `steps.py`, or null: an assignment at the start of a line, with
 * or without a type annotation (`RECIPE_VERSION: str = ...`, `Final[str]`), in either quote style, and with or
 * without a trailing comment. A commented-out line is not an assignment.
 */
function recipeVersionOf(stepsPy: string): string | null {
  const m = /^RECIPE_VERSION\s*(?::[^=\n]+)?=\s*(?:"([^"\n]+)"|'([^'\n]+)')\s*(?:#.*)?$/m.exec(
    stepsPy,
  );
  return m === null ? null : (m[1] ?? m[2] ?? null);
}

/** The `[[package]]` block of `uv.lock` for one distribution, or null. */
function lockBlockOf(uvLock: string, name: string): string | null {
  for (const block of uvLock.split(/^\[\[package\]\]\s*$/m)) {
    if (new RegExp(`^name = "${name}"\\s*$`, "m").test(block)) return block;
  }
  return null;
}

/**
 * The engine text a record of an image built from this lock names, or null when the lock has no eegprep or
 * its source is neither git nor an index. Read from `uv.lock`, which is what the image installs: the
 * eegprep block's `version`, plus `+<commit>` when its `source` is git (the resolved commit, the fragment
 * after `#` in `source = { git = "...?rev=<sha>#<sha>" }`), as nemar-process `common/versions.py` appends
 * it; bare for an index (`source = { registry = ... }`). `pyproject.toml` is not read: a commented-out or
 * `[tool.uv.sources]` pin there is not what was installed, the lock is.
 */
function expectedEngine(uvLock: string): string | null {
  const block = lockBlockOf(uvLock, "eegprep");
  if (block === null) return null;
  const version = /^version = "([^"]+)"\s*$/m.exec(block)?.[1];
  if (version === undefined) return null;
  const git = /^source = \{ git = "[^"#]*#([0-9a-f]{40})" \}\s*$/m.exec(block);
  if (git !== null) return `eegprep@${version}+${git[1]}`;
  if (/^source = \{ registry = "[^"]+" \}\s*$/m.test(block)) return `eegprep@${version}`;
  return null;
}

/**
 * The names in a `STEP_ORDER = (...)` tuple of a `steps.py`, in order, or null: one assignment at the start
 * of a line, the tuple on one line or several, double or single quotes, comments ignored.
 */
function stepOrderOf(stepsPy: string, name = "STEP_ORDER"): string[] | null {
  const m = new RegExp(`^${name}\\s*(?::[^=\\n]+)?=\\s*\\(([^)]*)\\)`, "m").exec(stepsPy);
  if (m === null) return null;
  const body = (m[1] as string).replace(/#[^\n]*/g, "");
  return [...body.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)].map((x) => (x[1] ?? x[2]) as string);
}

/**
 * The `CHECKPOINTS = (("name", ("step", ...)), ...)` literal of a `steps.py`, as [name, steps] pairs, or
 * null when there is none: one assignment at the start of a line, comments ignored.
 */
function checkpointsOf(stepsPy: string): [string, string[]][] | null {
  const start = /^CHECKPOINTS\s*(?::[^=\n]+)?=\s*\(/m.exec(stepsPy);
  if (start === null) return null;
  const text = stepsPy.slice(start.index + start[0].length).replace(/#[^\n]*/g, "");
  let depth = 1;
  let end = 0;
  while (end < text.length && depth > 0) {
    if (text[end] === "(") depth++;
    else if (text[end] === ")") depth--;
    end++;
  }
  const body = text.slice(0, end - 1);
  const entry = /\(\s*["']([^"'\n]+)["']\s*,\s*\(([^()]*)\)\s*,?\s*\)/g;
  return [...body.matchAll(entry)].map((m) => [
    m[1] as string,
    [...(m[2] as string).matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)].map((x) => (x[1] ?? x[2]) as string),
  ]);
}

/**
 * The plugin names of a `PLUGINS = (("name", "version"), ...)` literal of a `steps.py`, in order, or null when
 * there is none: one assignment at the start of a line, on one line or several, comments ignored; `()` is an
 * empty list. Each entry is a pair, and only its first string is a name.
 */
function pluginsOf(stepsPy: string): string[] | null {
  const start = /^PLUGINS\s*(?::[^=\n]+)?=\s*\(/m.exec(stepsPy);
  if (start === null) return null;
  const text = stepsPy.slice(start.index + start[0].length).replace(/#[^\n]*/g, "");
  let depth = 1;
  let end = 0;
  while (end < text.length && depth > 0) {
    if (text[end] === "(") depth++;
    else if (text[end] === ")") depth--;
    end++;
  }
  const body = text.slice(0, end - 1);
  const pair = /\(\s*["']([^"'\n]+)["']\s*,\s*["'][^"'\n]+["']\s*,?\s*\)/g;
  return [...body.matchAll(pair)].map((m) => m[1] as string);
}

/** A checkpoint map with the given steps left out, and any checkpoint that leaves empty. */
function withoutSteps(
  map: readonly { checkpoint: string; steps: readonly string[] }[],
  leave: readonly string[],
): [string, string[]][] {
  return map
    .map((c): [string, string[]] => [c.checkpoint, c.steps.filter((s) => !leave.includes(s))])
    .filter(([, steps]) => steps.length > 0);
}

/**
 * The map a steps.py's `CHECKPOINTS` must equal. Once it declares `PLUGINS`, or its `CHECKPOINTS` name any of
 * the registry's plugin steps (nemar-process #78 lists `quality` ahead of `PLUGINS`), the whole map; else the
 * map without the plugin steps. Choosing on a mention, not on equality, keeps a partial or misplaced plugin
 * step failing against the whole map, so the diff shows what is missing.
 */
function expectedCheckpoints(
  map: readonly { checkpoint: string; steps: readonly string[] }[],
  declaredMap: readonly [string, readonly string[]][],
  declaredPlugins: readonly string[] | null,
  pluginSteps: readonly string[],
): [string, string[]][] {
  const mentionsPlugin = declaredMap.some(([, steps]) =>
    steps.some((s) => pluginSteps.includes(s)),
  );
  return withoutSteps(map, declaredPlugins !== null || mentionsPlugin ? [] : pluginSteps);
}

/**
 * The integer `EXIT_<NAME> = <n>` constants of a Python module, by name, or an empty map: an assignment at the
 * start of a line, with or without a type annotation and a trailing comment. A commented-out line is not one.
 */
function exitConstantsOf(py: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of py.matchAll(/^(EXIT_[A-Z0-9_]+)\s*(?::[^=\n]+)?=\s*(\d+)\s*(?:#.*)?$/gm)) {
    out.set(m[1] as string, Number(m[2]));
  }
  return out;
}

/**
 * The `"<word>": EXIT_<NAME>` entries of the `GATED_EXITS = {...}` literal of a Python module, as [word, name]
 * pairs in order, or null when there is none; comments ignored.
 */
function gatedExitsOf(py: string): [string, string][] | null {
  const m = /^GATED_EXITS\s*(?::[^=\n]+)?=\s*\{([^}]*)\}/m.exec(py);
  if (m === null) return null;
  const body = (m[1] as string).replace(/#[^\n]*/g, "");
  return [...body.matchAll(/["']([a-z0-9_]+)["']\s*:\s*(EXIT_[A-Z0-9_]+)/g)].map(
    (x) => [x[1] as string, x[2] as string] as [string, string],
  );
}

/**
 * The value of a plain `NAME = <number>` or `NAME = <expression>` assignment at the start of a line of a Python
 * module, as its text with the whitespace collapsed, or null; an annotation and a trailing comment are allowed.
 */
function assignmentOf(py: string, name: string): string | null {
  const m = new RegExp(`^${name}\\s*(?::[^=\\n]+)?=\\s*([^#\\n]+?)\\s*(?:#.*)?$`, "m").exec(py);
  return m === null ? null : (m[1] as string).replace(/\s+/g, " ");
}

/**
 * The body of a `def <name>(...)` of a Python module, at the top level or indented (a method), up to the next
 * non-blank line indented no deeper than the `def`, or null; the first such def wins. Whitespace is collapsed, and
 * none is kept just inside brackets, so a reformat that only moves line breaks reads the same.
 */
function functionBodyOf(py: string, name: string): string | null {
  const start = new RegExp(`^([ \\t]*)(?:async )?def ${name}\\(`, "m").exec(py);
  if (start === null) return null;
  const indent = (start[1] as string).length;
  const lines = py.slice(start.index).split("\n");
  let end = 1;
  for (; end < lines.length; end++) {
    const line = lines[end] as string;
    if (line.trim() === "") continue;
    const depth = line.length - line.trimStart().length;
    // A signature over several lines closes at the def's own depth (`) -> Plan:`): that is not the next statement.
    if (depth <= indent && !line.trimStart().startsWith(")")) break;
  }
  return lines
    .slice(0, end)
    .join("\n")
    .replace(/\s+/g, " ")
    .replace(/([([{]) /g, "$1")
    .replace(/ ([)\]}])/g, "$1")
    .trim();
}

/** The floor's width rule, the helpers it reads sizes through, the Zarr input whose constants it reads, and the docs. */
const FLOOR_PARALLEL = "recipes/nemar_process/nemar_floor/parallel.py";
const WIDTH_RULES = "recipes/nemar_process/common/width.py";
const ZARR_INPUT = "recipes/nemar_process/common/zarr_input.py";
const RECIPES_DOC = "docs/recipes.md";

/** The recipes' shared entry module, whose exit codes `terminalEntryExits` copies. */
const RECIPE_CLI = "recipes/nemar_process/cli.py";

const STEPS: Record<string, string> = {
  "nemar-floor": "recipes/nemar_process/nemar_floor/steps.py",
  "nemar-ica": "recipes/nemar_process/nemar_ica/steps.py",
};

describe("the parsing of the nemar-process sources", () => {
  test("RECIPE_VERSION is read with an annotation, either quote style and a trailing comment, never from a comment", () => {
    expect(recipeVersionOf('X = 1\nRECIPE_VERSION = "1.0.0-b1"\n')).toBe("1.0.0-b1");
    expect(recipeVersionOf("RECIPE_VERSION = '1.0.0-b2'\n")).toBe("1.0.0-b2");
    expect(recipeVersionOf('RECIPE_VERSION: str = "1.0.0-b3"\n')).toBe("1.0.0-b3");
    expect(recipeVersionOf('RECIPE_VERSION: Final[str] = "1.0.0"  # the floor\n')).toBe("1.0.0");
    expect(recipeVersionOf('# RECIPE_VERSION = "9"\n')).toBeNull();
    expect(recipeVersionOf('# RECIPE_VERSION = "9"\nRECIPE_VERSION = "1.0.0-b1"\n')).toBe(
      "1.0.0-b1",
    );
  });

  const REV = "edf694c8344b9c4c68672eac3acf9a819f1462a8";
  const OLD = "1".repeat(40);
  const lean = `[[package]]\nname = "eegprep-lean"\nversion = "0.3.1"\nsource = { git = "https://github.com/sccn/eegprep?subdirectory=packages%2Feegprep-lean&rev=${OLD}#${OLD}" }\n\n`;
  const gitLock = `${lean}[[package]]\nname = "eegprep"\nversion = "0.5.0"\nsource = { git = "https://github.com/sccn/eegprep?rev=${REV}#${REV}" }\n`;

  test("the engine is the lock's version and resolved commit for a git source, and bare for an index", () => {
    expect(expectedEngine(gitLock)).toBe(`eegprep@0.5.0+${REV}`);
    const indexLock = `${lean}[[package]]\nname = "eegprep"\nversion = "0.5.0"\nsource = { registry = "https://pypi.org/simple" }\n`;
    expect(expectedEngine(indexLock)).toBe("eegprep@0.5.0");
    expect(expectedEngine(lean)).toBeNull();
  });

  test("STEP_ORDER is read on one line or several, in either quote style, comments ignored", () => {
    expect(stepOrderOf('STEP_ORDER = ("asr", "reref", "ica", "iclabel")\n')).toEqual([
      "asr",
      "reref",
      "ica",
      "iclabel",
    ]);
    expect(stepOrderOf("STEP_ORDER = (\n    'load',  # first\n    \"qc\",\n)\n")).toEqual([
      "load",
      "qc",
    ]);
    expect(stepOrderOf('# STEP_ORDER = ("x",)\n')).toBeNull();
    expect(stepOrderOf('PRE_CHECKS = ("a", "b")\n', "PRE_CHECKS")).toEqual(["a", "b"]);
    expect(stepOrderOf('ZARR_STEPS = ("signal",)\n', "ZARR_STEPS")).toEqual(["signal"]);
    expect(stepOrderOf('# ZARR_STEPS = ("signal",)\n', "ZARR_STEPS")).toBeNull();
  });

  test("CHECKPOINTS is read as name and step pairs across lines, comments ignored, or null", () => {
    const py =
      'CHECKPOINTS = (\n    ("import", ("load", "signal_channels")),\n    (\n        "preprocess",\n' +
      "        (\n            \"flatline\",  # (first)\n            'qc_amplitude',\n        ),\n    ),\n" +
      '    ("quality", ("qc",)),\n)\nSTEP_ORDER = ("x",)\n';
    expect(checkpointsOf(py)).toEqual([
      ["import", ["load", "signal_channels"]],
      ["preprocess", ["flatline", "qc_amplitude"]],
      ["quality", ["qc"]],
    ]);
    expect(checkpointsOf('STEP_ORDER = ("x",)\n# CHECKPOINTS = ()\n')).toBeNull();
  });

  test("PLUGINS is read as the first string of each pair, across lines, comments ignored, or null", () => {
    expect(
      pluginsOf('PLUGINS = (("nemar-quality", "1.0.0-b1"), ("nemar-spectrum", "1.0.0-b1"))\n'),
    ).toEqual(["nemar-quality", "nemar-spectrum"]);
    expect(
      pluginsOf(
        "PLUGINS = (\n    ('nemar-quality', '1.0.0-b1'),  # metrics\n    (\"nemar-spectrum\", \"2\"),\n)\n",
      ),
    ).toEqual(["nemar-quality", "nemar-spectrum"]);
    expect(pluginsOf("PLUGINS = ()\n")).toEqual([]);
    expect(pluginsOf('# PLUGINS = (("x", "1"),)\nSTEP_ORDER = ("a",)\n')).toBeNull();
    // a list is not the declared form: unread here, and refused by the comparison below
    expect(pluginsOf('PLUGINS = [("nemar-quality", "1.0.0-b1")]\n')).toBeNull();
  });

  test("EXIT_ constants are read with an annotation and a trailing comment, never from a comment", () => {
    const py =
      "EXIT_OK = 0\nEXIT_NO_RECORDINGS: int = 3  # none\n# EXIT_NO_COMPATIBLE = 9\nEXIT_NO_COMPATIBLE: Final[int] = 7\nNOT_EXIT = 5\n";
    expect([...exitConstantsOf(py)]).toEqual([
      ["EXIT_OK", 0],
      ["EXIT_NO_RECORDINGS", 3],
      ["EXIT_NO_COMPATIBLE", 7],
    ]);
    expect(exitConstantsOf("x = 1\n").size).toBe(0);
  });

  test("GATED_EXITS is read as word and constant pairs, on one line or several, never from a comment", () => {
    expect(
      gatedExitsOf(
        'GATED_EXITS = {\n    "a_word": EXIT_A,  # one\n    # "b": EXIT_B,\n    \'c\': EXIT_C,\n}\n',
      ),
    ).toEqual([
      ["a_word", "EXIT_A"],
      ["c", "EXIT_C"],
    ]);
    expect(gatedExitsOf('# GATED_EXITS = {"a": EXIT_A}\n')).toBeNull();
  });

  test("an assignment is read as its collapsed text, with an annotation and a trailing comment, never from a comment", () => {
    expect(assignmentOf("BASE_MIB = 256\n", "BASE_MIB")).toBe("256");
    expect(assignmentOf("MARGIN: float = 1.25  # margin\n", "MARGIN")).toBe("1.25");
    expect(assignmentOf('CPU_PERCENT = {"zarr": 31,  "bids": 100}\n', "CPU_PERCENT")).toBe(
      '{"zarr": 31, "bids": 100}',
    );
    expect(assignmentOf("# BASE_MIB = 9\n", "BASE_MIB")).toBeNull();
    expect(assignmentOf("OTHER_BASE_MIB = 9\n", "BASE_MIB")).toBeNull();
  });

  test("a function's body is read up to the next top-level line, whitespace collapsed", () => {
    const py =
      'def a(x: int) -> int:\n    """Doc."""\n    return max(1,\n        x)\n\n\ndef b():\n    pass\n';
    expect(functionBodyOf(py, "a")).toBe('def a(x: int) -> int: """Doc.""" return max(1, x)');
    expect(functionBodyOf(py, "c")).toBeNull();
    const signature = "def p(\n    x: int,\n) -> int:\n    return x\n\n\nY = 1\n";
    expect(functionBodyOf(signature, "p")).toBe("def p(x: int,) -> int: return x");
    // A method: its body ends at the next line no deeper than its def.
    const method =
      "class C:\n    @staticmethod\n    def m(s):\n        return [\n            x for x in s\n        ]\n\n    def n(self):\n        pass\n";
    expect(functionBodyOf(method, "m")).toBe("def m(s): return [x for x in s]");
  });

  test("withoutSteps leaves the named steps out, and a checkpoint that ends empty", () => {
    const map = [
      { checkpoint: "iclabel", steps: ["iclabel"] },
      { checkpoint: "quality", steps: ["nemar-quality", "nemar-spectrum"] },
    ];
    expect(withoutSteps(map, ["nemar-quality", "nemar-spectrum"])).toEqual([
      ["iclabel", ["iclabel"]],
    ]);
    expect(withoutSteps(map, ["nemar-spectrum"])).toEqual([
      ["iclabel", ["iclabel"]],
      ["quality", ["nemar-quality"]],
    ]);
  });

  describe("expectedCheckpoints: none of the plugin steps or all of them before PLUGINS, all after", () => {
    const map = [
      { checkpoint: "ica", steps: ["ica"] },
      { checkpoint: "quality", steps: ["nemar-quality", "nemar-spectrum"] },
    ];
    const plugins = ["nemar-quality", "nemar-spectrum"];
    const whole: [string, string[]][] = [
      ["ica", ["ica"]],
      ["quality", ["nemar-quality", "nemar-spectrum"]],
    ];
    const bare: [string, string[]][] = [["ica", ["ica"]]];

    test("none: CHECKPOINTS without plugin steps and no PLUGINS are held to the map without them", () => {
      expect(expectedCheckpoints(map, bare, null, plugins)).toEqual(bare);
    });

    test("whole: CHECKPOINTS with every plugin step and no PLUGINS are held to the whole map", () => {
      expect(expectedCheckpoints(map, whole, null, plugins)).toEqual(whole);
    });

    test("partial: one of two plugin steps is held to the whole map, and fails", () => {
      const partial: [string, string[]][] = [
        ["ica", ["ica"]],
        ["quality", ["nemar-quality"]],
      ];
      const expected = expectedCheckpoints(map, partial, null, plugins);
      expect(expected).toEqual(whole);
      expect(partial).not.toEqual(expected);
    });

    test("wrong checkpoint: a plugin step under another checkpoint is held to the whole map, and fails", () => {
      const misplaced: [string, string[]][] = [
        ["ica", ["ica"]],
        ["iclabel", ["nemar-quality", "nemar-spectrum"]],
      ];
      const expected = expectedCheckpoints(map, misplaced, null, plugins);
      expect(expected).toEqual(whole);
      expect(misplaced).not.toEqual(expected);
    });

    test("PLUGINS declared without the steps in CHECKPOINTS is held to the whole map, and fails", () => {
      const expected = expectedCheckpoints(map, bare, plugins, plugins);
      expect(expected).toEqual(whole);
      expect(bare).not.toEqual(expected);
    });
  });

  test("a [tool.uv.sources] style pin resolves through the lock, which names the branch's resolved commit", () => {
    // `eegprep = { git = "...", branch = "develop" }` locks as `?branch=develop#<sha>`: the commit after `#`.
    const branchLock = `[[package]]\nname = "eegprep"\nversion = "0.5.0"\nsource = { git = "https://github.com/sccn/eegprep?branch=develop#${REV}" }\n`;
    expect(expectedEngine(branchLock)).toBe(`eegprep@0.5.0+${REV}`);
  });

  test("a commented-out old pin in pyproject.toml cannot decide the engine: only the lock is read, and only eegprep's block", () => {
    // The false pass of review round 2: the earlier parser took the first eegprep pin text in pyproject.toml,
    // commented or not. The engine now has no pyproject input; the lock's eegprep block names REV, and the
    // eegprep-lean block's commit (OLD) is another distribution's.
    expect(expectedEngine(gitLock)).toBe(`eegprep@0.5.0+${REV}`);
    expect(expectedEngine(gitLock)).not.toContain(OLD);
  });
});

describe("the registry matches the nemar-process sources", () => {
  const DIR = process.env.NEMAR_PROCESS_DIR;
  const required = process.env.NEMAR_REQUIRE_PROCESS_RECIPES === "1";
  const files = DIR
    ? [...Object.values(STEPS), "uv.lock", RECIPE_CLI].map((f) => join(DIR, f))
    : null;
  const present = files?.every((f) => existsSync(f)) ?? false;

  test.skipIf(!required && files === null)(
    "NEMAR_PROCESS_DIR names a checkout that holds the recipes and uv.lock",
    () => {
      expect(
        files,
        "NEMAR_REQUIRE_PROCESS_RECIPES=1 needs NEMAR_PROCESS_DIR to name a nemar-process checkout",
      ).not.toBeNull();
      for (const f of files ?? []) expect(existsSync(f), `${f} is not there`).toBe(true);
    },
  );

  test.skipIf(!required && !present)(
    "every recipe's version is its RECIPE_VERSION and its engine is the eegprep the image installs",
    () => {
      expect(DIR, "no checkout to compare with").toBeDefined();
      const dir = DIR as string;
      const read = (f: string) => readFileSync(join(dir, f), "utf8");
      const engine = expectedEngine(read("uv.lock"));
      expect(engine, "uv.lock names no eegprep from git or an index").not.toBeNull();
      expect(COMPUTE_RECIPES.length).toBeGreaterThan(0);
      for (const recipe of COMPUTE_RECIPES) {
        const steps = STEPS[recipe.name];
        expect(steps, `${recipe.name} has no steps.py named in this test`).toBeDefined();
        expect(recipe.version, `${recipe.name}.version`).toBe(
          recipeVersionOf(read(steps as string)) ?? "(no RECIPE_VERSION)",
        );
        expect(recipe.engine, `${recipe.name}.engine`).toBe(engine as string);
      }
    },
  );

  test.skipIf(!required && !present)(
    "every recipe's checkpoint map is its STEP_ORDER plus its ZARR_STEPS and PRE_CHECKS, and its CHECKPOINTS (ADR 0134)",
    () => {
      const dir = DIR as string;
      const read = (f: string) => readFileSync(join(dir, f), "utf8");
      const floorOrder = stepOrderOf(read(STEPS["nemar-floor"] as string));
      const icaOwn = stepOrderOf(read(STEPS["nemar-ica"] as string));
      expect(floorOrder, "nemar_floor/steps.py has no STEP_ORDER").not.toBeNull();
      expect(icaOwn, "nemar_ica/steps.py has no STEP_ORDER").not.toBeNull();
      // the floor's Zarr-only steps follow its STEP_ORDER; nemar-ica's map holds none (ADR 0176 decision 2)
      const floorZarr = stepOrderOf(read(STEPS["nemar-floor"] as string), "ZARR_STEPS") ?? [];
      const expected: Record<string, string[]> = {
        "nemar-floor": [...(floorOrder as string[]), ...floorZarr],
        "nemar-ica": [...(floorOrder as string[]), ...(icaOwn as string[])],
      };
      const pre: readonly string[] = RECIPE_PRE_CHECKS;
      const plugins: readonly string[] = RECIPE_PLUGIN_STEPS;
      const zarrOnly: readonly string[] = RECIPE_ZARR_STEPS;
      for (const recipe of COMPUTE_RECIPES) {
        const map = findRecipe(recipe.name)?.checkpoints ?? [];
        const mapped = map.flatMap((c) => [...c.steps]);
        // a map that counts a Zarr-only step: its steps.py declares ZARR_STEPS, the map's, in order, and the
        // registry's list holds every one it declares
        const declaredZarr = stepOrderOf(read(STEPS[recipe.name] as string), "ZARR_STEPS");
        const mappedZarr = mapped.filter((s) => zarrOnly.includes(s));
        if (mappedZarr.length > 0 || declaredZarr !== null) {
          expect(declaredZarr, `${recipe.name} ZARR_STEPS`).toEqual(mappedZarr);
        }
        // the pre-checks are step ids of the table, not of the record, and the plugins are listed apart:
        // STEP_ORDER lists neither
        expect(
          mapped.filter((s) => !pre.includes(s) && !plugins.includes(s)),
          `${recipe.name} checkpoint map`,
        ).toEqual(expected[recipe.name] ?? []);
        for (const step of mapped.filter((s) => pre.includes(s))) {
          expect(
            map.find((c) => c.steps.includes(step))?.checkpoint,
            `${recipe.name} ${step}`,
          ).toBe("preprocess");
        }
        // a steps.py that declares CHECKPOINTS (nemar-process #74 on) declares PRE_CHECKS beside it, equal
        // to the pre-checks this map holds, and its CHECKPOINTS are this map, step for step
        const stepsPy = read(STEPS[recipe.name] as string);
        const declaredMap = checkpointsOf(stepsPy);
        const declared = stepOrderOf(stepsPy, "PRE_CHECKS");
        const declaredPlugins = pluginsOf(stepsPy);
        // a PLUGINS assignment this test cannot read (a list, a name) must not pass as "not declared"
        expect(
          /^PLUGINS\b/m.test(stepsPy) && declaredPlugins === null,
          `${recipe.name}: steps.py assigns PLUGINS in a form this test does not read (a tuple of pairs)`,
        ).toBe(false);
        const mappedPlugins = mapped.filter((s) => plugins.includes(s));
        if (declaredPlugins !== null) {
          // a steps.py that declares PLUGINS (phase 5 P4 on): its names, in order, are the map's plugin steps
          expect(declaredPlugins, `${recipe.name} PLUGINS`).toEqual(mappedPlugins);
        }
        if (declaredMap !== null) {
          expect(
            declared,
            `${recipe.name}: steps.py declares CHECKPOINTS without PRE_CHECKS`,
          ).not.toBeNull();
          expect(declaredMap, `${recipe.name} CHECKPOINTS`).toEqual(
            expectedCheckpoints(map, declaredMap, declaredPlugins, mappedPlugins),
          );
        }
        if (declared !== null) {
          expect(declared, `${recipe.name} PRE_CHECKS`).toEqual(
            mapped.filter((s) => pre.includes(s)),
          );
        }
      }
    },
  );
  test.skipIf(!required && !present)(
    "every recipe's terminal entry exits are cli.py's EXIT_NO_RECORDINGS and EXIT_NO_COMPATIBLE (and nemar-ica's its GATED_EXITS), never EXIT_NONE_SUCCEEDED (#2065)",
    () => {
      const cli = readFileSync(join(DIR as string, RECIPE_CLI), "utf8");
      const exits = exitConstantsOf(cli);
      const gated = gatedExitsOf(cli);
      expect(gated, "cli.py's GATED_EXITS").not.toBeNull();
      const gatedNumbers = (gated ?? []).map(([, name]) => exits.get(name));
      expect(
        Object.fromEntries((gated ?? []).map(([word, name]) => [String(exits.get(name)), word])),
        "NEMAR_ICA_GATED_EXITS",
      ).toEqual(Object.fromEntries(Object.entries(NEMAR_ICA_GATED_EXITS)));
      const noRecordings = exits.get("EXIT_NO_RECORDINGS");
      const noCompatible = exits.get("EXIT_NO_COMPATIBLE");
      const noneSucceeded = exits.get("EXIT_NONE_SUCCEEDED");
      expect([noRecordings, noCompatible, noneSucceeded], "cli.py's exit codes").toEqual([3, 7, 4]);
      // only the recipes nemar-process's cli.py runs (the STEPS keys); another recipe declares its own
      const processRecipes = Object.keys(STEPS);
      expect(processRecipes.length).toBeGreaterThan(0);
      for (const name of processRecipes) {
        const recipe = findRecipe(name);
        if (recipe === null) throw new Error(`${name} is not in the registry`);
        const own = name === "nemar-ica" ? (gatedNumbers as number[]) : [];
        expect(
          [...recipe.terminalEntryExits].sort((a, b) => a - b),
          recipe.name,
        ).toEqual([noRecordings as number, noCompatible as number, ...own].sort((a, b) => a - b));
        expect(recipe.terminalEntryExits, recipe.name).not.toContain(noneSucceeded as number);
      }
    },
  );
});

describe("the floor's memory rule matches nemar-process's width rule (ADR 0163)", () => {
  const DIR = process.env.NEMAR_PROCESS_DIR;
  const required = process.env.NEMAR_REQUIRE_PROCESS_RECIPES === "1";
  const files = DIR
    ? [FLOOR_PARALLEL, WIDTH_RULES, ZARR_INPUT, RECIPES_DOC].map((f) => join(DIR, f))
    : null;
  const present = files?.every((f) => existsSync(f)) ?? false;

  test.skipIf(!required && !present)(
    "the constants and the three formulas of nemar_floor/parallel.py and common/zarr_input.py are the ones the grant mirrors",
    () => {
      expect(DIR, "no checkout to compare with").toBeDefined();
      for (const f of files ?? []) expect(existsSync(f), `${f} is not there`).toBe(true);
      const parallel = readFileSync(join(DIR as string, FLOOR_PARALLEL), "utf8");
      const zarr = readFileSync(join(DIR as string, ZARR_INPUT), "utf8");
      const width = readFileSync(join(DIR as string, WIDTH_RULES), "utf8");
      const doc = readFileSync(join(DIR as string, RECIPES_DOC), "utf8").replace(/\s+/g, " ");
      expect(assignmentOf(parallel, "BASE_MIB")).toBe(String(FLOOR_BASE_MIB));
      expect(assignmentOf(parallel, "BYTES_PER_CHANNEL_SAMPLE")).toBe(
        String(FLOOR_BYTES_PER_CHANNEL_SAMPLE),
      );
      expect(assignmentOf(parallel, "MARGIN")).toBe(String(FLOOR_MARGIN));
      expect(assignmentOf(parallel, "PARENT_MIB")).toBe("BASE_MIB");
      expect(FLOOR_PARENT_MIB).toBe(FLOOR_BASE_MIB);
      expect(assignmentOf(parallel, "CPU_PERCENT")).toContain(`"zarr": ${FLOOR_ZARR_CPU_PERCENT}`);
      expect(assignmentOf(parallel, "MAX_WIDTH")).toBe("zarr_input.MAX_CONCURRENT_READS");
      expect(assignmentOf(zarr, "MAX_CONCURRENT_READS")).toBe(String(FLOOR_MAX_WIDTH));
      // Document nemar-process's read bound, independent of grant sizing.
      expect(assignmentOf(zarr, "DEFAULT_MAX_BYTES")).toBe("2 * 1024**3");
      expect(doc).toContain(
        "`DEFAULT_MAX_BYTES / PEAK_BYTES_PER_SAMPLE`, 2 GiB at 24 bytes, 89,478,485 channel-samples",
      );
      // A mebibyte, which R divides by.
      expect(assignmentOf(width, "MIB")).toBe("1 << 20");
      // A store is sized by its one EEG group; none or several is an unknown size.
      // The stores the Zarr input runs: those with ANY EEG group, in index order.
      expect(functionBodyOf(zarr, "is_eeg")).toContain(
        "return any(group.modality.upper() == EEG for group in store.groups)",
      );
      expect(functionBodyOf(zarr, "eeg_stores")).toContain(
        "return [store for store in self.index.stores if self.is_eeg(store)]",
      );
      expect(assignmentOf(zarr, "EEG")).toBe('"EEG"');
      const dimensions = functionBodyOf(width, "store_dimensions");
      expect(dimensions).toContain(
        'groups = [group for group in store.groups if group.modality.upper() == "EEG"]',
      );
      expect(dimensions).toContain("if len(groups) != 1: return None");
      // The stores sized: an unknown size kept as None, a store over the bound dropped; R only when every one is known.
      const plan = functionBodyOf(parallel, "plan_for");
      expect(plan).toContain(
        "loaded = [None if found is None else found[0] * found[1] for found in sizes() if found is None or found[0] * found[1] <= limit]",
      );
      expect(plan).toContain(
        "if loaded and all(size is not None for size in loaded): r = worker_mib(max(size for size in loaded if size is not None))",
      );
      expect(functionBodyOf(parallel, "largest")).toContain(
        "return zarr_input.DEFAULT_MAX_BYTES // PEAK_BYTES_PER_SAMPLE",
      );
      // The formulas, as text: one worker's peak, the cores' width and the memory fit.
      expect(functionBodyOf(parallel, "worker_mib")).toContain(
        "return math.ceil(MARGIN * (BASE_MIB + BYTES_PER_CHANNEL_SAMPLE * channel_samples / width_rules.MIB))",
      );
      expect(functionBodyOf(parallel, "cpu_width")).toContain(
        "return max(1, cores * 100 // CPU_PERCENT[input_kind])",
      );
      expect(functionBodyOf(parallel, "memory_width")).toContain(
        "return max(1, (memory_mib - PARENT_MIB) // r_mib)",
      );
      // The width is the least of the read budget, the cores' width and the count, then the memory fit.
      expect(functionBodyOf(parallel, "plan_for")).toContain(
        "bound = min(MAX_WIDTH, cpu_width(cores, input_kind), most)",
      );
    },
  );
});
