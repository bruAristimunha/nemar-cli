/**
 * The publication's LICENSE (ADR 0142, owner amendment of 2026-11-28): when a dataset is published
 * without a license file and its `License` field names a license whose official text NEMAR holds,
 * the publication adds LICENSE to `main` before the version tag, so the published version, and the
 * version DOI's manifest made from that tag, contain it.
 *
 * The rule of what is written is `shared/standard-edits/license.ts`; this module only reads the
 * repository and writes the file. It never replaces a file: a root license file of any spelling
 * means nothing is added, and the write itself is create-only (`createFileIfAbsent`), so a file
 * pushed between the read and the write is kept too.
 */

import {
  PUBLICATION_LICENSE_PATH,
  isRootLicenseFile,
  publicationLicenseFile,
  publicationLicenseIdOf,
} from "../../../shared/standard-edits/license.js";
import { createFileIfAbsent, getBlobContent, getRootEntries } from "./github";

/** What the step did, in closed words; the audit row and the log line carry it. */
export type PublicationLicenseOutcome =
  /** LICENSE was added with the official text of `spdx`. */
  | { outcome: "added"; spdx: string }
  /**
   * LICENSE is already there and is byte for byte the file this step writes for `spdx`: an earlier
   * attempt's write landed and its answer was lost, so the step records it now.
   */
  | { outcome: "added_earlier"; spdx: string }
  /** The depositor's license file is kept as it is (`path`, the root file found). */
  | { outcome: "present"; path: string }
  /** The License field names no license NEMAR holds the official text for: nothing is added. */
  | { outcome: "no_text" }
  /** `dataset_description.json` is missing, not JSON, or has no License: nothing is added. */
  | { outcome: "no_field"; reason: "description_missing" | "description_invalid" | "no_license" }
  /**
   * GitHub marked the root listing itself truncated, so a root license file could be unseen:
   * nothing is written (the safe direction; the file is optional) and the step completes.
   */
  | { outcome: "root_unlisted" };

/** The commit subject of the added file. */
export function publicationLicenseCommitMessage(spdx: string): string {
  return `Add LICENSE (${spdx}) as declared in dataset_description.json`;
}

/** Text without a leading byte-order mark, which `JSON.parse` refuses. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Add the publication's LICENSE to `repo`'s `main` when the rule says to, and say what happened.
 * Reads the root listing only (never the recursive tree, whose truncation could hide a root file).
 * Throws when GitHub cannot be read or written (a 5xx, 403 or 429 the transport did not outlast, or
 * a refusal that is not "a file is there"); the caller fails the step then, before the tag, so a
 * resumed run tries again.
 */
export async function addPublicationLicense(
  repo: string,
  pat: string,
): Promise<PublicationLicenseOutcome> {
  const root = await getRootEntries(repo, "main", pat);
  if (root.truncated) return { outcome: "root_unlisted" };
  const desc = root.entries.find((e) => e.path === "dataset_description.json");
  /** The License field, or a reason there is none. Throws when GitHub cannot be read. */
  const readField = async (): Promise<
    { field: unknown } | { reason: "description_missing" | "description_invalid" }
  > => {
    if (!desc) return { reason: "description_missing" };
    try {
      const parsed = JSON.parse(stripBom(await getBlobContent(repo, desc.sha, pat))) as unknown;
      return {
        field:
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>).License
            : undefined,
      };
    } catch (err) {
      if (err instanceof SyntaxError) return { reason: "description_invalid" };
      throw err;
    }
  };

  // A license file is there: kept, and the description is not needed for that. Only a LICENSE
  // that may be this step's own earlier write is compared, and any failure to read for that
  // comparison leaves it the depositor's.
  const existing = root.entries.find((e) => isRootLicenseFile(e.path));
  if (existing) {
    if (existing.path === PUBLICATION_LICENSE_PATH && existing.mode !== "120000") {
      try {
        const read = await readField();
        const spdx = "field" in read ? publicationLicenseIdOf(read.field) : null;
        const content = spdx === null ? null : publicationLicenseFile(spdx);
        if (
          spdx !== null &&
          content !== null &&
          (await getBlobContent(repo, existing.sha, pat)) === content
        ) {
          return { outcome: "added_earlier", spdx };
        }
      } catch {
        // Not readable now: the file stands as found.
      }
    }
    return { outcome: "present", path: existing.path };
  }

  const read = await readField();
  if (!("field" in read)) return { outcome: "no_field", reason: read.reason };
  const field = read.field;
  if (typeof field !== "string" || field.trim() === "") {
    return { outcome: "no_field", reason: "no_license" };
  }
  const spdx = publicationLicenseIdOf(field);
  const content = spdx === null ? null : publicationLicenseFile(spdx);
  if (spdx === null || content === null) return { outcome: "no_text" };

  const written = await createFileIfAbsent(
    repo,
    PUBLICATION_LICENSE_PATH,
    content,
    publicationLicenseCommitMessage(spdx),
    pat,
    "main",
  );
  return written === "created"
    ? { outcome: "added", spdx }
    : { outcome: "present", path: PUBLICATION_LICENSE_PATH };
}
