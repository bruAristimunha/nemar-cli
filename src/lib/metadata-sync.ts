/**
 * Synchronize `.nemar/metadata.json` from `dataset_description.json`.
 *
 * Keeps `name`, `authors`, and `license` aligned while preserving all other
 * fields stored in `.nemar/metadata.json`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface MetadataSyncResult {
  changed: boolean;
  created: boolean;
  fields: string[];
  path: string;
}

function sameStringArray(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  return a.every((v, idx) => typeof v === "string" && v === b[idx]);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function authorsMatch(metaAuthors: unknown, descAuthors: unknown[]): boolean {
  if (Array.isArray(metaAuthors)) {
    return sameStringArray(metaAuthors, descAuthors);
  }
  if (isPlainObject(metaAuthors)) {
    return sameStringArray(Object.keys(metaAuthors), descAuthors);
  }
  return false;
}

function syncAuthorsPreservingEntries(
  metaAuthors: unknown,
  descAuthors: unknown[],
): unknown[] | Record<string, unknown> {
  if (isPlainObject(metaAuthors)) {
    const out: Record<string, unknown> = {};
    for (const entry of descAuthors) {
      if (typeof entry !== "string") continue;
      out[entry] = Object.prototype.hasOwnProperty.call(metaAuthors, entry)
        ? metaAuthors[entry]
        : {};
    }
    return out;
  }
  return descAuthors;
}

/**
 * Sync `name`, `authors`, and `license` from `dataset_description.json` into
 * `.nemar/metadata.json`. Returns `changed: false` when `dataset_description.json`
 * is absent, unreadable, or already in sync.
 */
export function syncNemarMetadata(datasetDir: string): MetadataSyncResult {
  const descPath = join(datasetDir, "dataset_description.json");
  const metaPath = join(datasetDir, ".nemar", "metadata.json");
  if (!existsSync(descPath)) {
    return { changed: false, created: false, fields: [], path: metaPath };
  }

  let desc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(descPath, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { changed: false, created: false, fields: [], path: metaPath };
    }
    desc = parsed as Record<string, unknown>;
  } catch {
    return { changed: false, created: false, fields: [], path: metaPath };
  }

  let existing: Record<string, unknown> = {};
  const metaExists = existsSync(metaPath);
  if (metaExists) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(metaPath, "utf-8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      return { changed: false, created: false, fields: [], path: metaPath };
    }
  }

  const next: Record<string, unknown> = { ...existing };
  const fields: string[] = [];

  if (typeof desc.Name === "string" && existing.name !== desc.Name) {
    next.name = desc.Name;
    fields.push("name");
  }
  if (Array.isArray(desc.Authors) && !authorsMatch(existing.authors, desc.Authors)) {
    next.authors = syncAuthorsPreservingEntries(existing.authors, desc.Authors);
    fields.push("authors");
  }
  if (typeof desc.License === "string" && existing.license !== desc.License) {
    next.license = desc.License;
    fields.push("license");
  }

  if (fields.length === 0) {
    return { changed: false, created: false, fields: [], path: metaPath };
  }

  mkdirSync(dirname(metaPath), { recursive: true });
  writeFileSync(metaPath, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
  return { changed: true, created: !metaExists, fields, path: metaPath };
}
