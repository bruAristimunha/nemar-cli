/**
 * The weekly drift workflow counts a corrupt summary.json as drift and reports it in its own
 * section (#631). The two Python blocks are extracted from the workflow with the repo's `yaml`
 * dependency and run for real against fixture coverage reports, with `/tmp/coverage.json`
 * redirected to a temporary directory; nothing else of the workflow (curl, gh) runs.
 *
 * CI TIER: unit-pure.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

const WORKFLOW = join(import.meta.dir, "..", ".github", "workflows", "check-summary-drift.yml");
const work = mkdtempSync(join(tmpdir(), "drift-corrupt-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

interface Step {
  id?: string;
  run?: string;
}

/** The python3 heredoc of the step with this id, with the coverage path redirected. */
function pythonOf(stepId: string, coveragePath: string): string {
  const doc = parse(readFileSync(WORKFLOW, "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  const step = Object.values(doc.jobs)
    .flatMap((j) => j.steps)
    .find((s) => s.id === stepId);
  const match = /python3 << 'PYEOF'\n([\s\S]*?)\n\s*PYEOF/.exec(step?.run ?? "");
  expect(match, `no python3 heredoc in step ${stepId}`).not.toBeNull();
  const text = (match?.[1] ?? "")
    .split("\n")
    // The heredoc sits inside a YAML block, indented by the step's own margin.
    .map((l) => l.replace(/^ {10}/, ""))
    .join("\n");
  expect(text).toContain("/tmp/coverage.json");
  return text.replaceAll("/tmp/coverage.json", coveragePath);
}

async function runPython(script: string, outputPath: string, name: string) {
  writeFileSync(join(work, `${name}.py`), script);
  const proc = Bun.spawn(["python3", "-I", join(work, `${name}.py`)], {
    env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: outputPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  expect(exitCode, await new Response(proc.stderr).text()).toBe(0);
}

/** Parse a GITHUB_OUTPUT file: `k=v` lines and `k<<DELIM` blocks. */
function parseOutputs(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^(\w+)<<(\w+)$/.exec(lines[i]);
    if (heredoc) {
      const end = lines.indexOf(heredoc[2], i + 1);
      out[heredoc[1]] = lines.slice(i + 1, end).join("\n");
      i = end;
      continue;
    }
    const kv = /^(\w+)=(.*)$/.exec(lines[i]);
    if (kv) out[kv[1]] = kv[2];
  }
  return out;
}

const row = (id: string, state: Record<string, unknown>) => ({
  dataset_id: id,
  version: "1.0.0",
  doi: `10.82901/nemar.${id}.v1.0.0`,
  concept_doi: null,
  state,
});

const CORRUPT_ROW = row("nm000902", {
  kind: "corrupt",
  reason: "invalid JSON: Unexpected token '<'",
  preview: "<html>|@everyone `x`\nsecond line",
});

async function runBoth(name: string, report: Record<string, unknown>) {
  const coverage = join(work, `${name}.json`);
  const output = join(work, `${name}.out`);
  writeFileSync(coverage, JSON.stringify(report));
  writeFileSync(output, "");
  await runPython(pythonOf("fetch", coverage), output, `${name}-fetch`);
  await runPython(pythonOf("body", coverage), output, `${name}-body`);
  return parseOutputs(readFileSync(output, "utf8"));
}

describe("check-summary-drift: corrupt summaries (#631)", () => {
  test("a report whose only drift is corrupt still counts as drift, with its own section", async () => {
    const outputs = await runBoth("only-corrupt", {
      generated_at: "2026-12-02T00:00:00Z",
      target_schema: "1.1",
      totals: { versions: 2, ok: 1, stale: 0, missing: 0, corrupt: 1, error: 0 },
      versions: [row("nm000901", { kind: "ok", schema_version: "1.1" }), CORRUPT_ROW],
    });
    expect(outputs.drift).toBe("1");
    expect(outputs.corrupt).toBe("1");
    expect(outputs.majority_errored).toBe("false");
    expect(outputs.body).toContain("- corrupt: **1**");
    const [, corruptSection] = outputs.body.split("### Corrupt summary.json");
    expect(corruptSection).toContain("nm000902");
    expect(corruptSection).toContain("invalid JSON: Unexpected token");
    // The preview is neutralized: no raw tag, pipe, backtick or mention, and one line.
    expect(corruptSection).toContain("&lt;html&gt;&#124;&#64;everyone &#96;x&#96; second line");
    // A corrupt row is not in the table of backfillable versions.
    const [drifted] = outputs.body.split("### Corrupt summary.json");
    expect(drifted).not.toContain("nm000902");
    // Nothing backfillable, so no fix block pointing at a command that dispatches nothing.
    expect(outputs.body).not.toContain("### Fix");
    expect(outputs.body).not.toContain("--apply --yes");
  });

  test("an older backend's totals, with no corrupt key, still work", async () => {
    const outputs = await runBoth("older-backend", {
      generated_at: "2026-12-02T00:00:00Z",
      target_schema: "1.1",
      totals: { versions: 3, ok: 1, stale: 1, missing: 0, error: 1 },
      versions: [
        row("nm000901", { kind: "ok", schema_version: "1.1" }),
        row("nm000902", { kind: "stale", schema_version: "1.0" }),
        row("nm000903", { kind: "error", status: 0, message: "S3 503" }),
      ],
    });
    expect(outputs.drift).toBe("2");
    expect(outputs.corrupt).toBe("0");
    expect(outputs.body).toContain("- corrupt: **0**");
    expect(outputs.body).not.toContain("### Corrupt summary.json");
    expect(outputs.body).toContain("### Fix");
    expect(outputs.body).toContain("nemar admin fleet summary check --apply --yes");
  });

  test("a clean report has no drift", async () => {
    const outputs = await runBoth("clean", {
      generated_at: "2026-12-02T00:00:00Z",
      target_schema: "1.1",
      totals: { versions: 1, ok: 1, stale: 0, missing: 0, corrupt: 0, error: 0 },
      versions: [row("nm000901", { kind: "ok", schema_version: "1.1" })],
    });
    expect(outputs.drift).toBe("0");
  });
});
