/**
 * NEMAR's standard edit at publication: the LICENSE file it adds when a dataset has none (ADR 0142,
 * owner amendment of 2026-11-28).
 *
 * The dataset's license is the `License` field of `dataset_description.json`; a LICENSE file is
 * optional. When a dataset is published without one, and its field names exactly one license whose
 * official text NEMAR vendors (`scripts/ci/license-texts/`, the Creative Commons 4.0 family and
 * CC0 1.0), the publication adds LICENSE: one header line, a blank line, then the official text byte
 * for byte. A LICENSE the depositor wrote is never replaced, and a license without vendored text
 * gets nothing.
 *
 * Three places read this one definition: the publication step that writes the file
 * (`backend/src/services/publication-license.ts`), the publication review's matcher, which knows it
 * as NEMAR's own file (`scripts/ci/license-file-fact.ts`), and the upstream re-pull's planner, which
 * recognizes it as a standard edit (`src/lib/repull/edits.ts`, ADR 0111).
 *
 * Pure: no I/O, and no import from Node or the Worker runtime. The texts are text-module imports,
 * which Bun and the Worker's bundler (wrangler's default Text rule for `.txt` files) both resolve to the
 * file's text; `backend/test/publication-license.test.ts` holds each one to `manifest.json`'s SHA-256.
 */

import ccBy from "../../scripts/ci/license-texts/cc-by-4.0.txt";
import ccByNc from "../../scripts/ci/license-texts/cc-by-nc-4.0.txt";
import ccByNcNd from "../../scripts/ci/license-texts/cc-by-nc-nd-4.0.txt";
import ccByNcSa from "../../scripts/ci/license-texts/cc-by-nc-sa-4.0.txt";
import ccByNd from "../../scripts/ci/license-texts/cc-by-nd-4.0.txt";
import ccBySa from "../../scripts/ci/license-texts/cc-by-sa-4.0.txt";
import cc0 from "../../scripts/ci/license-texts/cc0-1.0.txt";

/** Where the publication writes the file: the root, in this exact spelling. */
export const PUBLICATION_LICENSE_PATH = "LICENSE";

/**
 * The official texts NEMAR holds, by SPDX identifier. The same files the review's matcher diffs
 * against; no Open Data Commons text is vendored, so PDDL, ODC-By and ODbL get no file.
 */
export const PUBLICATION_LICENSE_TEXTS: Readonly<Record<string, string>> = {
  "CC-BY-4.0": ccBy,
  "CC-BY-SA-4.0": ccBySa,
  "CC-BY-NC-4.0": ccByNc,
  "CC-BY-NC-SA-4.0": ccByNcSa,
  "CC-BY-ND-4.0": ccByNd,
  "CC-BY-NC-ND-4.0": ccByNcNd,
  "CC0-1.0": cc0,
};

/** An SPDX operator in the field: the field is an expression, not one license. */
export const FIELD_EXPRESSION = /\s(AND|OR|WITH)\s/i;

/** The Creative Commons families a field may name with no version, as SPDX spells them. */
export const CC_FAMILIES = [
  "CC-BY",
  "CC-BY-SA",
  "CC-BY-NC",
  "CC-BY-NC-SA",
  "CC-BY-ND",
  "CC-BY-NC-ND",
  "CC0",
];

/** An exact Creative Commons URL, `legalcode` optional: the license's code and version. */
const CC_URL =
  /^https?:\/\/(?:www\.)?creativecommons\.org\/licenses\/(by(?:-nc)?(?:-nd|-sa)?)\/(\d\.\d)\/?(?:legalcode(?:\.txt)?\/?)?$/i;
const CC0_URL =
  /^https?:\/\/(?:www\.)?creativecommons\.org\/publicdomain\/zero\/1\.0\/?(?:legalcode(?:\.txt)?\/?)?$/i;

/**
 * The one SPDX identifier or bare family a field's spelling stands for, from a closed list of
 * spellings, or null. The identifier itself (case aside); for a Creative Commons license, spaces
 * or underscores for its hyphens and an optional trailing `International` (`CC BY 4.0`,
 * `CC_BY_4.0`, `CC BY 4.0 International`), or its exact URL; a bare family in the same spellings
 * (`CC-BY`, `CC BY-NC`, `CC0`). Any other word makes it null: the field says something more.
 *
 * Moved here from `scripts/ci/license-file-fact.ts` (which imports it) so the publication and the
 * review read one list of spellings.
 */
export function canonicalLicenseSpelling(field: string, spdx: string): string | null {
  const t = field.trim().replace(/\s+/g, " ");
  if (t.toLowerCase() === spdx.toLowerCase()) return spdx;
  const url = CC_URL.exec(t);
  if (url) return `CC-${(url[1] as string).toUpperCase()}-${url[2]}`;
  if (CC0_URL.test(t)) return "CC0-1.0";
  const token = t
    .toUpperCase()
    .replace(/[ _]+/g, "-")
    .replace(/-INTERNATIONAL$/, "");
  if (/^CC-BY(?:-NC)?(?:-ND|-SA)?-\d\.\d$/.test(token) || token === "CC0-1.0") return token;
  if (CC_FAMILIES.includes(token)) return token;
  return null;
}

/**
 * The SPDX identifier whose official text the publication adds for this `License` field, or null.
 * The field must name exactly that license and version in one of the closed spellings; a bare
 * family is not a version (`CC-BY` could be 3.0), except `CC0`, which has one. An expression, free
 * text, or a field with words beyond a spelling gets null, and so does a license without vendored
 * text.
 */
export function publicationLicenseIdOf(field: unknown): string | null {
  if (typeof field !== "string" || field.trim() === "" || FIELD_EXPRESSION.test(field.trim())) {
    return null;
  }
  for (const spdx of Object.keys(PUBLICATION_LICENSE_TEXTS)) {
    const canonical = canonicalLicenseSpelling(field, spdx);
    if (canonical === null) continue;
    if (canonical.toUpperCase() === spdx.toUpperCase()) return spdx;
    if (canonical === "CC0" && spdx === "CC0-1.0") return spdx;
  }
  return null;
}

/** The header line of the file the publication adds. */
export function publicationLicenseHeader(spdx: string): string {
  return `License: ${spdx}, as declared in dataset_description.json; text added by NEMAR at publication.`;
}

/**
 * The LICENSE the publication adds for `spdx`: the header line, a blank line and the official text
 * byte for byte. Null for an identifier without vendored text.
 */
export function publicationLicenseFile(spdx: string): string | null {
  const text = PUBLICATION_LICENSE_TEXTS[spdx];
  return text === undefined ? null : `${publicationLicenseHeader(spdx)}\n\n${text}`;
}

/** The LICENSE the publication adds for a `License` field, or null when it adds none. */
export function publicationLicenseFileFor(field: unknown): string | null {
  const spdx = publicationLicenseIdOf(field);
  return spdx === null ? null : publicationLicenseFile(spdx);
}

/**
 * A root file name that is already a license file of the depositor's: one that starts with
 * `licence`, `license` or `copying`, in any case, followed by its end, an extension or a separator
 * (`-`, `_` or `.`): `LICENSE`, `license.md`, `LICENSE-CC0.txt`, `LICENSE_data`,
 * `Licence_agreement.pdf`, `COPYING.LESSER`. The publication adds nothing beside one, so a dataset
 * never holds two license files that could disagree. `LICENSES` or `licensed.txt` is not one.
 */
export function isRootLicenseFile(path: string): boolean {
  return !path.includes("/") && /^(?:licen[cs]e|copying)(?:$|[-_.])/i.test(path);
}
