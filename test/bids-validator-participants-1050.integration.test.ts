/**
 * Regression test for #2952: @bids/validator must not report false
 * PARTICIPANT_ID_MISMATCH when participants.tsv has more than 1,000 rows.
 *
 * Uses a real 1,050-subject minimal BIDS directory on disk and runs the real
 * @bids/validator via validateBidsDataset (NO MOCKS).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBidsValidatorDirect, validateBidsDataset } from "../src/lib/bids-validator";

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMinimalBidsTree(subjectCount: number): string {
  const root = mkdtempSync(join(tmpdir(), "bids-1050-"));
  tempDirs.push(root);

  writeFileSync(
    join(root, "dataset_description.json"),
    JSON.stringify({
      Name: "1050-subject BIDS fixture",
      BIDSVersion: "1.9.0",
      License: "CC0",
    }),
  );

  const rows = ["participant_id"];
  for (let i = 1; i <= subjectCount; i++) {
    const sub = `sub-${String(i).padStart(4, "0")}`;
    rows.push(sub);
    mkdirSync(join(root, sub));
  }
  writeFileSync(join(root, "participants.tsv"), `${rows.join("\n")}\n`);

  return root;
}

describe("bids-validator >1,000 participants.tsv rows (#2952)", () => {
  test("1,050-subject BIDS tree has no PARTICIPANT_ID_MISMATCH", async () => {
    const datasetDir = createMinimalBidsTree(1050);
    const result = await validateBidsDataset(datasetDir);
    const mismatchIssues = (result.issues ?? []).filter(
      (issue) => issue.code === "PARTICIPANT_ID_MISMATCH",
    );
    expect(mismatchIssues).toEqual([]);
  }, 120_000);
  for (const extraArgs of [["--max-rows", "0"], ["--max-rows=0"]]) {
    test(`explicit ${extraArgs.join(" ")} avoids duplicate flags`, async () => {
      const datasetDir = createMinimalBidsTree(1050);
      const result = await runBidsValidatorDirect(datasetDir, { json: true, extraArgs });
      expect(result.exitCode).not.toBe(2);
      expect(result.stdout).toContain("PARTICIPANT_ID_MISMATCH");
    }, 120_000);
  }
});
