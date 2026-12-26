import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncNemarMetadata } from "../src/lib/metadata-sync.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "nemar-attest-sync-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("syncNemarMetadata", () => {
  test("returns changed=false when dataset_description.json is missing", () => {
    const dir = makeTempDir();
    const res = syncNemarMetadata(dir);
    expect(res.changed).toBe(false);
    expect(res.created).toBe(false);
    expect(res.fields).toEqual([]);
  });

  test("creates .nemar/metadata.json from dataset_description.json", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({
        Name: "Visual Working Memory EEG Dataset",
        Authors: ["Ada Lovelace", "Grace Hopper"],
        License: "CC-BY-4.0",
      }),
      "utf-8",
    );

    const res = syncNemarMetadata(dir);
    expect(res.changed).toBe(true);
    expect(res.created).toBe(true);
    expect(res.fields).toEqual(["name", "authors", "license"]);

    const written = JSON.parse(readFileSync(res.path, "utf-8")) as Record<string, unknown>;
    expect(written.name).toBe("Visual Working Memory EEG Dataset");
    expect(written.authors).toEqual(["Ada Lovelace", "Grace Hopper"]);
    expect(written.license).toBe("CC-BY-4.0");
  });

  test("updates drifted fields while preserving extra keys", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, ".nemar"), { recursive: true });
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({
        Name: "Updated EEG Dataset Name",
        Authors: ["Ada Lovelace"],
        License: "CC0-1.0",
      }),
      "utf-8",
    );
    writeFileSync(
      join(dir, ".nemar", "metadata.json"),
      JSON.stringify({
        name: "Old Name",
        authors: ["Ada Lovelace"],
        license: "CC-BY-4.0",
        dataset_id: "nm000104",
      }),
      "utf-8",
    );

    const res = syncNemarMetadata(dir);
    expect(res.changed).toBe(true);
    expect(res.created).toBe(false);
    expect(res.fields).toEqual(["name", "license"]);

    const written = JSON.parse(readFileSync(res.path, "utf-8")) as Record<string, unknown>;
    expect(written.name).toBe("Updated EEG Dataset Name");
    expect(written.license).toBe("CC0-1.0");
    expect(written.dataset_id).toBe("nm000104");
  });

  test("is idempotent when already in sync", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({
        Name: "Synced Dataset Name",
        Authors: ["Grace Hopper"],
        License: "CC-BY-4.0",
      }),
      "utf-8",
    );

    expect(syncNemarMetadata(dir).changed).toBe(true);
    const second = syncNemarMetadata(dir);
    expect(second.changed).toBe(false);
    expect(second.fields).toEqual([]);
  });

  test("preserves object-form authors entries when syncing or reordering", () => {
    const dir = makeTempDir();
    mkdirSync(join(dir, ".nemar"), { recursive: true });
    writeFileSync(
      join(dir, "dataset_description.json"),
      JSON.stringify({
        Name: "Object Authors Dataset",
        Authors: ["Ada Lovelace", "Grace Hopper", "Alan Turing"],
        License: "CC-BY-4.0",
      }),
      "utf-8",
    );
    writeFileSync(
      join(dir, ".nemar", "metadata.json"),
      JSON.stringify({
        name: "Object Authors Dataset",
        authors: {
          "Grace Hopper": { orcid: "0000-0001-2345-6789", affiliations: ["USN"] },
          "Ada Lovelace": { orcid: "0000-0002-3456-7890", affiliations: ["Analytical Lab"] },
        },
        license: "CC-BY-4.0",
      }),
      "utf-8",
    );

    const res = syncNemarMetadata(dir);
    expect(res.changed).toBe(true);
    expect(res.fields).toEqual(["authors"]);

    const written = JSON.parse(readFileSync(res.path, "utf-8")) as {
      authors: Record<string, { orcid?: string; affiliations?: string[] }>;
    };
    expect(Object.keys(written.authors)).toEqual(["Ada Lovelace", "Grace Hopper", "Alan Turing"]);
    expect(written.authors["Ada Lovelace"]?.orcid).toBe("0000-0002-3456-7890");
    expect(written.authors["Grace Hopper"]?.affiliations).toEqual(["USN"]);
    expect(written.authors["Alan Turing"]).toEqual({});
  });
});
