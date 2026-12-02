/**
 * The `modality` filter's contract in words and in numbers (#1711), declared
 * once so the backend that enforces it and the three places that describe it
 * (the CLI help, the OpenAPI document, the MCP tool schema) cannot disagree.
 *
 * The matching itself is SQL and lives in
 * `backend/src/services/dataset-filters.ts`; ADR 0032 (amendment 2026-10-12)
 * records why it is a whole-token match.
 *
 * Zero dependencies, so `src/`, `scripts/` and `backend/` all import it.
 */

/**
 * The most distinct modality tokens one request may name. A request with more
 * is REFUSED, not truncated: a filter that quietly dropped its tail would
 * return a confident-looking list for a question nobody asked.
 *
 * Why a number at all: an input contract, NOT a cost guard. The clause's cost
 * is flat in the number of wanted tokens (the wanted set is probed through an
 * index; on bun:sqlite over 1,000 synthetic rows, about 1.3 ms for 1 to 100
 * distinct tokens and 3.4 ms for 8,000, D1 not measured), so the limit does not
 * protect the database. It keeps a request, which is an anonymous caller's URL,
 * small and predictable, and gives clients one documented bound. BIDS defines 14
 * datatypes and the production vocabulary holds 12, so 32 is wider than any real
 * request. Raising it means changing this constant and regenerating
 * `shared/openapi.json`.
 */
export const MAX_MODALITY_FILTER_TOKENS = 32;

/**
 * Example modality values, declared once. The filter is a whole-token match, so
 * a partial name (`ee`, `mot`) matches nothing, and a caller who has never seen
 * the vocabulary cannot guess it: these are the values the OpenAPI document, the
 * MCP tool schema, the CLI help and the zero-result notes all name, so none of
 * them can list a different set (#1744). They are examples, not the whole
 * vocabulary (a test ties each to the BIDS datatype list, so a typo fails).
 */
export const MODALITY_FILTER_EXAMPLES = [
  "eeg",
  "ieeg",
  "meg",
  "emg",
  "nirs",
  "motion",
  "beh",
  "anat",
] as const;

const MODALITY_EXAMPLES_TEXT = MODALITY_FILTER_EXAMPLES.join(", ");

/** What the filter does, in one sentence, for the OpenAPI document and the MCP
 *  tool schema. */
export const MODALITY_FILTER_DESCRIPTION = [
  "Filter by modality: a whole-token, case-insensitive match against the dataset's modality",
  "list, so `eeg` does not match `ieeg`. A comma-separated list matches a dataset holding any",
  `of its modalities, at most ${MAX_MODALITY_FILTER_TOKENS} distinct values; more is refused.`,
  `Values are whole tokens such as ${MODALITY_EXAMPLES_TEXT};`,
  "a partial name (`ee`, `mot`) matches nothing.",
].join(" ");

/** The `--modality` option's help text on the CLI's `list` and `search`. */
export const MODALITY_FILTER_CLI_HELP = [
  `Filter by modality (${MODALITY_EXAMPLES_TEXT}), matched as a whole token;`,
  `a comma list matches any of up to ${MAX_MODALITY_FILTER_TOKENS}`,
].join(" ");

/**
 * The one sentence the CLI and the MCP `search_datasets` tool print when a
 * request carried a modality filter and nothing matched, so a caller who typed
 * a partial or misspelled name learns what the values are. Both surfaces print
 * this exact text (a test compares them).
 */
export const MODALITY_VOCABULARY_NOTE = [
  "A modality filter matches whole tokens only, so a partial or misspelled name matches nothing.",
  `Values look like ${MODALITY_EXAMPLES_TEXT}.`,
].join(" ");
