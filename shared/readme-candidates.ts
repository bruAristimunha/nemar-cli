/**
 * The README of a dataset, as BIDS allows it to be named: one list, for every place that has to
 * pick which file is the README (ADR 0102, section 3).
 *
 * The submission gate reads the first present one for its ethics rule, the anonymity sweep puts
 * all four among the files it reads first, the publication review shows the first present one to
 * its model, and the enrichment pipeline reads the first present one for its model and its
 * catalog `readme` field. They used different orders and lists before this list existed, so a
 * dataset with two README forms could have one README for the gate and another for the review, and
 * a dataset whose only README is `.rst` or `.txt` was never enriched.
 *
 * The format makes no difference to any of them: a `.rst` or `.txt` README is read as text like
 * the others. The reindex and the webhook's trigger list use it too (#1754), and the
 * orchestrator's `update_readme` step picks a badge source by its own rule
 * (`PUBLISH_README_ORDER` in `shared/standard-edits/readme.ts`).
 *
 * Two lookups, for two kinds of caller. Those that READ a file by a name they choose (the gate,
 * the sweep, the review and license inputs, the CLI) loop over {@link README_CANDIDATES} and ask
 * for each exact path, so they only ever find the exact case; {@link firstReadme} is that rule
 * over a listing. Those that are handed a LISTING or a pushed path (enrichment, the reindex, the
 * webhook) use {@link findReadmePath} and {@link isReadmePath}: the same exact names plus ONE
 * exception, the lowercase `readme.md` ({@link LEGACY_README_NAME}), which enrichment accepted
 * before this list existed and still must, so no dataset it enriched stops being enriched. It is
 * the only exception because the gate, the sweep, the review and the orchestrator's
 * `update_readme` do not read any other casing: accepting one here would let a README exist for
 * enrichment that none of them see (and let `update_readme` write a second `README.md` beside it).
 */

/** The README forms BIDS allows, in the order the first present one is chosen. */
export const README_CANDIDATES = ["README.md", "README", "README.rst", "README.txt"] as const;
export type ReadmeName = (typeof README_CANDIDATES)[number];

/**
 * The first of {@link README_CANDIDATES} present in `paths`, or null. `paths` are root paths
 * compared with their exact case, as git stores them: `readme.md` is not a README here.
 */
export function firstReadme(paths: Iterable<string>): ReadmeName | null {
  const present = new Set(paths);
  for (const name of README_CANDIDATES) if (present.has(name)) return name;
  return null;
}

/**
 * The one README name accepted with a casing {@link README_CANDIDATES} does not have: what
 * enrichment accepted before the shared list. See the file's docblock for why it is the only one.
 */
export const LEGACY_README_NAME = "readme.md";

/**
 * The README among `paths` (root paths, as git stores them), with its path as stored: the first of
 * {@link README_CANDIDATES} present with its exact case, otherwise {@link LEGACY_README_NAME} when
 * present. Null when there is none. For callers that hold a listing; a caller that reads by name
 * needs the exact case, and uses {@link firstReadme}.
 */
export function findReadmePath(paths: Iterable<string>): string | null {
  const all = [...paths];
  return firstReadme(all) ?? (all.includes(LEGACY_README_NAME) ? LEGACY_README_NAME : null);
}

/**
 * Whether `path` names a README at the repository root: one of {@link README_CANDIDATES} with its
 * exact case, or {@link LEGACY_README_NAME}.
 */
export function isReadmePath(path: string): boolean {
  return path === LEGACY_README_NAME || (README_CANDIDATES as readonly string[]).includes(path);
}
