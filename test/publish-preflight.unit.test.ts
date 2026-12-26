import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_DOC_CHARS, runPublishPreflight } from "../src/lib/publish-preflight.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nemar-preflight-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("runPublishPreflight", () => {
  test("passes a clean dataset with valid README, CHANGES, and participants", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "README.md"),
      "# Auditory Oddball Study\n\n## File Organization\n\nData are stored in standard BIDS layout with sub-XX/eeg folders containing raw recordings, events, and channels sidecars for every session and task collected under university IRB approval.\n",
      "utf-8",
    );
    writeFileSync(
      join(dir, "CHANGES"),
      "1.1.0 2026-12-01\n  - Added metadata.\n1.0.0 2026-11-01\n  - Initial release.\n",
      "utf-8",
    );
    writeFileSync(join(dir, "participants.tsv"), "participant_id\tage\tsex\nsub-01\t25\tF\n");
    writeFileSync(
      join(dir, "participants.json"),
      JSON.stringify({ age: { Description: "Age in years" }, sex: { Description: "Sex" } }),
    );

    const res = runPublishPreflight(dir);
    expect(res.ok).toBe(true);
    expect(res.findings).toEqual([]);
  });

  test("flags stub README, empty backticks, truncation, and missing File Organization", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "README"), `Short \`\` text ${"x".repeat(MAX_DOC_CHARS)}`, "utf-8");

    const res = runPublishPreflight(dir);
    const codes = res.findings.map((f) => f.code);
    expect(codes).toContain("readme_truncated");
    expect(codes).toContain("readme_empty_backticks");
    expect(codes).toContain("readme_missing_file_organization");
  });

  test("flags non-monotonic CHANGES versions", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "README"), `${"x".repeat(250)} File Organization`, "utf-8");
    writeFileSync(
      join(dir, "CHANGES"),
      "1.0.0 2026-11-01\n  - Initial.\n1.2.0 2026-12-01\n  - Out of order.\n",
      "utf-8",
    );

    const res = runPublishPreflight(dir);
    expect(res.ok).toBe(false);
    expect(res.findings.some((f) => f.code === "changes_non_monotonic")).toBe(true);
  });

  test("flags unreferenced participants.json columns", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "README"), `${"x".repeat(250)} File Organization`, "utf-8");
    writeFileSync(join(dir, "participants.tsv"), "participant_id\tage\nsub-01\t30\n");
    writeFileSync(
      join(dir, "participants.json"),
      JSON.stringify({
        age: { Description: "Age" },
        weight: { Description: "Not in TSV" },
      }),
    );

    const res = runPublishPreflight(dir);
    expect(res.ok).toBe(true);
    expect(res.findings.some((f) => f.code === "participants_json_unreferenced_column")).toBe(true);
  });
});
