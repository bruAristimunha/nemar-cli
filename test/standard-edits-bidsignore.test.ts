/**
 * The `.bidsignore` edit (`shared/standard-edits/bidsignore.ts`) and the two places that make it
 * (#1918).
 *
 * The rule used to exist in three copies: the shared function, the backend's enrichment commit and
 * the upload's metadata step. Both callers now call the shared function and keep no copy, and this
 * file drives each of them for real, from a starting `.bidsignore` to what they write, against an
 * EXPECTED text written out here. The expected text is not computed with the shared function: if it
 * were, a change to the rule would change the oracle with it and no caller test could fail. So a
 * one-line change to `withBidsignoreEntry` fails the table below for the direct call, for the
 * upload's step and for the backend's commit.
 *
 * - the upload's: the real `writeNemarMetadata` runs on a directory;
 * - the backend's: the real `commitEnrichmentWithBidsignore` runs against a local `Bun.serve` fake
 *   GitHub (through `NEMAR_GITHUB_API_URL`), and the `.bidsignore` it commits is read off the tree
 *   it posts. When it has nothing to change it posts no `.bidsignore` at all.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { commitEnrichmentWithBidsignore } from "../backend/src/services/github";
import { NEMAR_BIDSIGNORE_ENTRY, withBidsignoreEntry } from "../shared/standard-edits/bidsignore";
import { initUploadProgress } from "../src/lib/upload-progress";
import { writeNemarMetadata } from "../src/lib/upload/finalize";
import { type FakeGithubServer, json, startFakeGithub } from "./helpers/fetch-counter";

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const ENRICHMENT = { version: "2.0" as const, authors: { "A. Author": {} } };

/** A starting `.bidsignore` (null: the file is absent) and what the `.nemar/` edit leaves in it. */
const CASES: Record<string, { before: string | null; after: string }> = {
  absent: { before: null, after: ".nemar/\n" },
  empty: { before: "", after: ".nemar/\n" },
  "whitespace only": { before: "  \n\t", after: "\n.nemar/\n" },
  "one line, no newline": { before: "derivatives/", after: "derivatives/\n.nemar/\n" },
  "one line, newline": { before: "derivatives/\n", after: "derivatives/\n.nemar/\n" },
  "trailing blank lines": { before: "derivatives/\n\n\n", after: "derivatives/\n.nemar/\n" },
  "CRLF endings": {
    before: "derivatives/\r\nsourcedata/\r\n",
    after: "derivatives/\r\nsourcedata/\n.nemar/\n",
  },
  "already there": { before: "derivatives/\n.nemar/\n", after: "derivatives/\n.nemar/\n" },
  "already there inside another line": {
    before: "# keep .nemar/ out\n",
    after: "# keep .nemar/ out\n",
  },
  "a similar entry only": {
    before: "nemar_metadata.json\n.nemar\n",
    after: "nemar_metadata.json\n.nemar\n.nemar/\n",
  },
  "non-ASCII": { before: "données/\n", after: "données/\n.nemar/\n" },
};

/** What the upload's metadata step leaves in `.bidsignore`, starting from `before` (null: absent). */
function viaUpload(before: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "standard-edits-bidsignore-"));
  scratch.push(dir);
  if (before !== null) writeFileSync(join(dir, ".bidsignore"), before);
  const progress = initUploadProgress(dir, "nm000001", [{ path: "sub-01/x.edf", size: 1 }]);
  writeNemarMetadata(dir, ENRICHMENT, progress);
  const path = join(dir, ".bidsignore");
  if (!existsSync(path)) throw new Error("the upload step left no .bidsignore");
  return readFileSync(path, "utf8");
}

const REPO = "nm099999";
const BRANCH = "main";
const PAT = "fake-pat-for-tests";
const BASE_COMMIT = "base000000000000000000000000000000000001";
const BASE_TREE = "base000000000000000000000000000000000002";
const NEW_COMMIT = "new0000000000000000000000000000000000001";
const NEW_TREE = "new0000000000000000000000000000000000002";

let fake: FakeGithubServer;
/** The `.bidsignore` the fake repository holds; null when it has none. */
let repoBidsignore: string | null = null;

beforeAll(() => {
  fake = startFakeGithub({
    [`GET /repos/nemarDatasets/${REPO}/commits/${BRANCH}`]: () =>
      json(200, { sha: BASE_COMMIT, commit: { tree: { sha: BASE_TREE } } }),
    [`GET /repos/nemarDatasets/${REPO}/git/trees/${BASE_TREE}`]: () =>
      json(200, {
        sha: BASE_TREE,
        truncated: false,
        tree:
          repoBidsignore === null
            ? []
            : [{ path: ".bidsignore", mode: "100644", type: "blob", sha: "bidsblob01", size: 1 }],
      }),
    [`GET /repos/nemarDatasets/${REPO}/git/blobs/bidsblob01`]: () =>
      json(200, {
        sha: "bidsblob01",
        encoding: "base64",
        content: Buffer.from(repoBidsignore ?? "", "utf8").toString("base64"),
      }),
    // The batched path (commitFilesAsTree).
    [`GET /repos/nemarDatasets/${REPO}/branches/${BRANCH}`]: () =>
      json(200, {
        name: BRANCH,
        commit: { sha: BASE_COMMIT, commit: { tree: { sha: BASE_TREE } } },
      }),
    [`POST /repos/nemarDatasets/${REPO}/git/trees`]: () => json(201, { sha: NEW_TREE }),
    [`POST /repos/nemarDatasets/${REPO}/git/commits`]: () => json(201, { sha: NEW_COMMIT }),
    [`PATCH /repos/nemarDatasets/${REPO}/git/refs/heads/${BRANCH}`]: () =>
      json(200, { ref: `refs/heads/${BRANCH}`, object: { sha: NEW_COMMIT } }),
    // The single-file path, taken when .bidsignore needs no change.
    [`GET /repos/nemarDatasets/${REPO}/contents/.nemar/metadata.json`]: () =>
      json(404, { message: "Not Found" }),
    [`PUT /repos/nemarDatasets/${REPO}/contents/.nemar/metadata.json`]: () =>
      json(201, { content: { sha: "blob0002" }, commit: { sha: NEW_COMMIT } }),
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = fake.url;
});

afterAll(() => {
  fake.stop();
  Reflect.deleteProperty(globalThis, "NEMAR_GITHUB_API_URL");
});

beforeEach(() => {
  fake.reset();
  repoBidsignore = null;
});

/**
 * What the backend's enrichment commit leaves in `.bidsignore`, starting from `before` (null:
 * absent) with `entries` to ignore: the text it committed, or `before` itself when it committed
 * none. `updated` is its own report.
 */
async function viaBackend(
  before: string | null,
  entries: string[],
): Promise<{ content: string | null; updated: boolean }> {
  repoBidsignore = before;
  const result = await commitEnrichmentWithBidsignore(
    REPO,
    BRANCH,
    ".nemar/metadata.json",
    JSON.stringify({ enriched: true }),
    entries,
    "Update NEMAR metadata enrichment",
    PAT,
  );
  expect(result.bidsignoreReadError).toBeUndefined();
  const posted = fake.calls.filter(
    (c) => c.method === "POST" && c.path === `/repos/nemarDatasets/${REPO}/git/trees`,
  );
  if (posted.length === 0) {
    expect(result.commitMode).toBe("single");
    return { content: before, updated: result.bidsignoreUpdated };
  }
  expect(posted).toHaveLength(1);
  const tree = (
    JSON.parse(posted[0]?.body ?? "{}") as { tree: { path: string; content: string }[] }
  ).tree;
  const written = tree.find((t) => t.path === ".bidsignore");
  return { content: written ? written.content : before, updated: result.bidsignoreUpdated };
}

describe("withBidsignoreEntry", () => {
  test("the entry is .nemar/", () => {
    expect(NEMAR_BIDSIGNORE_ENTRY).toBe(".nemar/");
  });

  for (const [name, { before, after }] of Object.entries(CASES)) {
    test(`directly: ${name}`, () => {
      expect(withBidsignoreEntry(before ?? "", NEMAR_BIDSIGNORE_ENTRY)).toEqual({
        content: after,
        changed: after !== (before ?? ""),
      });
    });
  }

  test("an entry already present changes nothing and returns the same text", () => {
    const before = "derivatives/\n.nemar/\n";
    expect(withBidsignoreEntry(before, NEMAR_BIDSIGNORE_ENTRY)).toEqual({
      content: before,
      changed: false,
    });
  });

  test("applying it twice is applying it once", () => {
    const once = withBidsignoreEntry("derivatives/  \n\n", NEMAR_BIDSIGNORE_ENTRY);
    expect(once).toEqual({ content: "derivatives/\n.nemar/\n", changed: true });
    expect(withBidsignoreEntry(once.content, NEMAR_BIDSIGNORE_ENTRY)).toEqual({
      content: once.content,
      changed: false,
    });
  });
});

describe("the upload's metadata step makes the edit through the shared function", () => {
  for (const [name, { before, after }] of Object.entries(CASES)) {
    test(name, () => {
      expect(viaUpload(before)).toBe(after);
    });
  }
});

describe("the backend's enrichment commit makes the edit through the shared function", () => {
  for (const [name, { before, after }] of Object.entries(CASES)) {
    test(`one entry (.nemar/): ${name}`, async () => {
      const out = await viaBackend(before, [NEMAR_BIDSIGNORE_ENTRY]);
      expect(out.content).toBe(after);
      expect(out.updated).toBe(after !== (before ?? ""));
    });
  }

  // The admin DOI route passes a list for a v1 record: each entry is the shared function applied
  // in turn, and the commit's report is true when any entry changed the file.
  const LISTS: Record<
    string,
    { before: string | null; after: string; updated: boolean; entries: string[] }
  > = {
    "both entries are new": {
      before: "derivatives/\n",
      entries: ["nemar_metadata.json", ".nemar/"],
      after: "derivatives/\nnemar_metadata.json\n.nemar/\n",
      updated: true,
    },
    "into an absent file": {
      before: null,
      entries: ["nemar_metadata.json", ".nemar/"],
      after: "nemar_metadata.json\n.nemar/\n",
      updated: true,
    },
    "the first is there, the second is new": {
      before: "nemar_metadata.json\n",
      entries: ["nemar_metadata.json", ".nemar/"],
      after: "nemar_metadata.json\n.nemar/\n",
      updated: true,
    },
    "the first is new, the second is there": {
      before: ".nemar/\n",
      entries: ["nemar_metadata.json", ".nemar/"],
      after: ".nemar/\nnemar_metadata.json\n",
      updated: true,
    },
    "both are there": {
      before: "nemar_metadata.json\n.nemar/\n",
      entries: ["nemar_metadata.json", ".nemar/"],
      after: "nemar_metadata.json\n.nemar/\n",
      updated: false,
    },
  };
  for (const [name, { before, entries, after, updated }] of Object.entries(LISTS)) {
    test(`a list of entries: ${name}`, async () => {
      expect(await viaBackend(before, entries)).toEqual({ content: after, updated });
    });
  }
});

/** The calls made inside the named top-level function of a source file, as `callee` text. */
function calleesIn(file: string, functionName: string): string[] {
  const path = join(import.meta.dir, "..", file);
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const fn = source.statements.find(
    (n): n is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(n) && n.name?.text === functionName,
  );
  if (!fn) throw new Error(`${functionName} is not in ${file}`);
  const callees: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) callees.push(n.expression.getText(source));
    ts.forEachChild(n, visit);
  };
  visit(fn);
  return callees;
}

describe("neither caller keeps a copy of the rule", () => {
  // The behavior tests above are written against literal expected text, so a copy that behaves the
  // same would pass them; this is the check that the shared function is the one that runs.
  for (const [file, fn] of [
    ["backend/src/services/github/contents.ts", "commitEnrichmentWithBidsignore"],
    ["src/lib/upload/finalize.ts", "writeNemarMetadata"],
  ] as const) {
    test(`${fn} calls withBidsignoreEntry and does not trim and append itself`, () => {
      const callees = calleesIn(file, fn);
      expect(callees).toContain("withBidsignoreEntry");
      expect(callees.filter((c) => c.endsWith(".trimEnd"))).toEqual([]);
    });
  }
});
