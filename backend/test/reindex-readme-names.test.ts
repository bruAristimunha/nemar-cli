/**
 * The reindex finds the README by the one shared name list (#1754).
 *
 * `refreshDatasetMetadata` copies the README into the catalog's `datasets.readme` column. It used
 * to look for `README` and `README.md` only, so a dataset whose README is `README.rst` or
 * `README.txt` kept an empty catalog README after a reindex. It now finds the file the way
 * enrichment does (`findReadmePath`), so the two write the same README.
 *
 * The real `refreshDatasetMetadata` runs against a real in-memory SQLite database and a local
 * `Bun.serve` fake GitHub (through `NEMAR_GITHUB_API_URL`). The result is read back from
 * `datasets.readme`. No S3, model or Vectorize binding is configured: each of those sub-steps
 * fails or is skipped on its own, as it does when it is unavailable, and the README still lands.
 *
 * CI TIER: unit-pure. Offline: the only network is the loopback fake.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type FakeGithubServer, json, startFakeGithub } from "../../test/helpers/fetch-counter";
import { refreshDatasetMetadata } from "../src/services/dataset-reindex";
import type { Bindings } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const REPO = "nm099992";
const COMMIT_SHA = "c1".repeat(20);
const TREE_SHA = "e1".repeat(20);
const NAMES = [
  "README.md",
  "README",
  "README.rst",
  "README.txt",
  "readme.md",
  "Readme.RST",
  "Other.txt",
];

/** Root files of the fake repository (path to text); the blob sha is `blob-<path>`. */
let rootFiles: Record<string, string> = {};
let fake: FakeGithubServer;
let db: Database;

beforeAll(() => {
  fake = startFakeGithub({
    [`GET /repos/nemarDatasets/${REPO}/commits/main`]: () =>
      json(200, { sha: COMMIT_SHA, commit: { tree: { sha: TREE_SHA } } }),
    [`GET /repos/nemarDatasets/${REPO}/git/trees/${TREE_SHA}`]: () =>
      json(200, {
        sha: TREE_SHA,
        truncated: false,
        tree: Object.keys(rootFiles).map((path) => ({
          path,
          mode: "100644",
          type: "blob",
          sha: `blob-${path}`,
          size: 10,
        })),
      }),
    ...Object.fromEntries(
      [...NAMES, "dataset_description.json", "participants.tsv"].map((path) => [
        `GET /repos/nemarDatasets/${REPO}/git/blobs/blob-${path}`,
        () =>
          json(200, {
            sha: `blob-${path}`,
            encoding: "base64",
            content: Buffer.from(rootFiles[path] ?? "", "utf8").toString("base64"),
          }),
      ]),
    ),
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = fake.url;
});

afterAll(() => {
  fake.stop();
  Reflect.deleteProperty(globalThis, "NEMAR_GITHUB_API_URL");
});

beforeEach(() => {
  fake.reset();
  rootFiles = {};
  db = freshDb();
  db.prepare(
    `INSERT INTO users (id, username, email, github_username, status, role)
     VALUES (7, 'owner', 'owner@example.org', 'owner-gh', 'approved', 'user')`,
  ).run();
  db.prepare(
    `INSERT INTO datasets (dataset_id, name, description, owner_user_id, status, visibility,
                           is_sandbox, github_repo)
     VALUES (?, 'A study', 'description', 7, 'active', 'public', 0, ?)`,
  ).run(REPO, `nemarDatasets/${REPO}`);
});

function envFor(): Bindings {
  return { DB: realD1(db), GITHUB_ADMIN_PAT: "fake-pat" } as unknown as Bindings;
}

function catalogReadme(): string | null {
  const row = db.query("SELECT readme FROM datasets WHERE dataset_id = ?").get(REPO) as {
    readme: string | null;
  };
  return row.readme;
}

describe("the reindex writes the catalog README from the shared name list", () => {
  for (const name of ["README.md", "README", "README.rst", "README.txt", "readme.md"]) {
    test(`a dataset whose only README is ${name}`, async () => {
      rootFiles = { [name]: `Text of ${name}`, "dataset_description.json": '{"Name":"A"}' };
      const out = await refreshDatasetMetadata(envFor(), REPO);
      expect(out.metadata_columns_error).toBeUndefined();
      expect(catalogReadme()).toBe(`Text of ${name}`);
    });
  }

  test("with several README forms it writes the first in list order", async () => {
    rootFiles = {
      "README.txt": "the txt",
      "README.rst": "the rst",
      "dataset_description.json": '{"Name":"A"}',
    };
    await refreshDatasetMetadata(envFor(), REPO);
    expect(catalogReadme()).toBe("the rst");
  });

  test("another casing is not a README: the catalog README is kept", async () => {
    db.prepare("UPDATE datasets SET readme = 'kept' WHERE dataset_id = ?").run(REPO);
    rootFiles = { "Readme.RST": "not read", "dataset_description.json": '{"Name":"A"}' };
    await refreshDatasetMetadata(envFor(), REPO);
    expect(catalogReadme()).toBe("kept");
  });

  test("a dataset with no README form keeps the catalog README it had", async () => {
    db.prepare("UPDATE datasets SET readme = 'kept' WHERE dataset_id = ?").run(REPO);
    rootFiles = { "Other.txt": "not a readme", "dataset_description.json": '{"Name":"A"}' };
    await refreshDatasetMetadata(envFor(), REPO);
    expect(catalogReadme()).toBe("kept");
  });
});
