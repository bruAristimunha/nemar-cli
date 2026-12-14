/** CI TIER: process. Runs jq on the read printed in ADR 0182. */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ADR = "0182-dataset-repositories-run-no-actions-jobs.md";
const adr = readFileSync(join(import.meta.dir, "../.context/decisions", ADR), "utf8");
const sections = adr.split(`jq -c --argjson row "$row" '`);
const programEnd = `' <<<"$runs"`;
const end = sections[1]?.indexOf(programEnd) ?? -1;
if (sections.length !== 2 || end < 0) {
  throw new Error(`${ADR} must contain exactly one pre-flip jq program`);
}
const program = sections[1].slice(0, end);

const row = {
  dataset_id: "nm099900",
  github_repo: "nemarDatasets/nm099900",
  request_id: 7,
  request_status: "blocked",
};
const ROW = JSON.stringify(row);
const OLDER = "2026-12-12T00:00:00Z";
const NEWER = "2026-12-13T00:00:00Z";

function checkRun(id: number, overrides: Partial<CheckRun> = {}): CheckRun {
  return {
    id,
    app: { id: 3679074 },
    name: "Run BIDS Validation",
    started_at: OLDER,
    status: "completed",
    conclusion: "success",
    html_url: `https://example.invalid/checks/${id}`,
    ...overrides,
  };
}

interface CheckRun {
  id: number;
  app: { id: number };
  name: string;
  started_at: string | null;
  status: string;
  conclusion: string | null;
  html_url: string;
}

function runRead(...pages: CheckRun[][]): string {
  const env = { PATH: process.env.PATH ?? "" };
  if (!Bun.which("jq", { PATH: env.PATH })) {
    throw new Error(`${ADR} pre-flip read test requires jq on PATH`);
  }
  const total_count = pages.reduce((count, runs) => count + runs.length, 0);
  const result = Bun.spawnSync(["jq", "-c", "--argjson", "row", ROW, program], {
    env,
    stdin: Buffer.from(JSON.stringify(pages.map((check_runs) => ({ total_count, check_runs })))),
  });
  if (!result.success) {
    throw new Error(`${ADR} jq exited ${result.exitCode}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

function line(state: string, check_url: string | null): string {
  return `${JSON.stringify({ ...row, state, check_url })}\n`;
}

describe("pre-flip read", () => {
  test("absent when there are no runs", () => {
    expect(runRead([])).toBe(line("absent", null));
  });

  test("absent when only another App posted a run", () => {
    expect(runRead([checkRun(1, { app: { id: 1 } })])).toBe(line("absent", null));
  });

  test("absent when the App posted a check with a different name", () => {
    expect(runRead([checkRun(1, { name: "Version Check" })])).toBe(line("absent", null));
  });

  test("queued before the run starts", () => {
    const run = checkRun(1, { status: "queued", started_at: null, conclusion: null });
    expect(runRead([run])).toBe(line("queued", run.html_url));
  });

  test("in_progress after the run starts", () => {
    const run = checkRun(1, { status: "in_progress", conclusion: null });
    expect(runRead([run])).toBe(line("in_progress", run.html_url));
  });

  for (const conclusion of [
    "failure",
    "cancelled",
    "timed_out",
    "neutral",
    "skipped",
    "stale",
    "action_required",
  ]) {
    test(`completed ${conclusion}`, () => {
      const run = checkRun(1, { conclusion });
      expect(runRead([run])).toBe(line(conclusion, run.html_url));
    });
  }

  test("unknown when a completed run has no conclusion", () => {
    const run = checkRun(1, { conclusion: null });
    expect(runRead([run])).toBe(line("unknown", run.html_url));
  });

  test("completed success emits no line", () => {
    expect(runRead([checkRun(1)])).toBe("");
  });

  test("newer failure takes precedence over an older success", () => {
    const failure = checkRun(1, { started_at: NEWER, conclusion: "failure" });
    expect(runRead([failure, checkRun(2)])).toBe(line("failure", failure.html_url));
  });

  test("queued re-validation takes precedence over an older failure", () => {
    const queued = checkRun(2, { status: "queued", conclusion: null, started_at: null });
    expect(runRead([queued, checkRun(1, { conclusion: "failure" })])).toBe(
      line("queued", queued.html_url),
    );
  });

  test("equal starts go to the higher run id", () => {
    expect(runRead([checkRun(2), checkRun(1, { conclusion: "failure" })])).toBe("");
  });

  test("newest run on the second page decides", () => {
    const cancelled = checkRun(2, { started_at: NEWER, conclusion: "cancelled" });
    expect(runRead([checkRun(1)], [cancelled])).toBe(line("cancelled", cancelled.html_url));
  });
});
