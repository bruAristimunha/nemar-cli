/**
 * The ethics statement as a recommendation (the owner's ruling of 2026-11-28, ADR 0139 as amended
 * that day): every sentence of the mail and the GitHub issue NEMAR sends when it approves a request
 * whose review found an ethics statement that exists but is incomplete.
 *
 * The owner calls this a shortcoming the community shares, so the words encourage and never deny:
 * the dataset is published, and the depositor is asked to complete the statement. Nothing here is a
 * model's or a depositor's text; the mail and the issue add the dataset id and nothing else.
 *
 * Pure, so the Worker and the tests read one definition (ADR 0045's rule for copy).
 */

import { RECOMMENDATION_TEXT } from "./publication-review.js";

/** Where the recommendation is explained: the submission standards page. */
export const ETHICS_RECOMMENDATION_DOCS_URL =
  "https://docs.nemar.org/policies/submission-standards/#recommendation-ethics-statement";

/** The label the issue carries, so a retry finds an issue it already opened. */
export const ETHICS_ISSUE_LABEL = "ethics-statement";

/** The title of the one issue opened on the dataset's repository. */
export const ETHICS_ISSUE_TITLE = "Complete the ethics statement";

export function ethicsRecommendationSubject(datasetId: string): string {
  return `A recommendation for ${datasetId}: complete the ethics statement`;
}

export const ETHICS_RECOMMENDATION_HEADLINE = "Complete the ethics statement";

export function ethicsRecommendationOpening(datasetId: string): string {
  return `Thank you for publishing ${datasetId} on NEMAR. Its review found an ethics statement that is not yet complete. This did not hold the publication back: many datasets share this gap, and closing it helps everyone who reuses the data.`;
}

/** What is missing, in the words the card and `publish next` use. */
export const ETHICS_WHAT_IS_MISSING = RECOMMENDATION_TEXT.ethics_statement_inadequate;

export const ETHICS_HOW =
  'Add them to EthicsApprovals in dataset_description.json (for example "Institutional Review Board of the University, approval 2019-123"), or to the README, and push the change to the dataset\'s repository. The next version you publish carries it.';

export const ETHICS_REPLY = "Reply to this mail if you have a question.";

/**
 * The issue's body, in GitHub Markdown, one line per paragraph (GitHub renders every newline).
 * The same text as the mail, with what is missing.
 */
export function ethicsIssueBody(datasetId: string): string {
  return [
    ethicsRecommendationOpening(datasetId),
    "",
    `**What is missing.** ${ETHICS_WHAT_IS_MISSING}`,
    "",
    `**How to complete it.** ${ETHICS_HOW}`,
    "",
    `More: ${ETHICS_RECOMMENDATION_DOCS_URL}`,
    "",
    "*NEMAR opened this issue when the dataset was published. Close it once the statement is complete.*",
  ].join("\n");
}
