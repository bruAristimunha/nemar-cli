-- The ethics statement as a recommendation (ADR 0139, amendment of 2026-11-28).
--
-- An ethics statement that exists but does not name the approving board or committee or give the
-- approval number no longer fails a publication review: it is a recommendation. When a request
-- whose review in force carries it is approved, NEMAR mails the dataset's owner and opens one issue,
-- "Complete the ethics statement", on the dataset's repository. Once per dataset, so a dataset
-- published again with the statement still incomplete is not told twice.
--
-- One row per dataset that was told. The claim is the insert itself (`ON CONFLICT DO NOTHING`), so
-- two approvals at once send one mail and open one issue. The row is deleted again when neither the
-- mail nor the issue went out, so the next approval tries again. A table of its own, not columns on
-- `datasets`, so no `SELECT d.*` of a dataset carries it.
--
--   * `mail_state`: what became of the mail: `sent`, `failed` or `fenced` (the dev Worker's
--     delivery fence held it back).
--   * `issue_url`: the issue's URL once it was opened, else NULL.

CREATE TABLE ethics_recommendations (
  dataset_id TEXT PRIMARY KEY,
  claimed_at TEXT NOT NULL DEFAULT (datetime('now')),
  request_id INTEGER NOT NULL,
  mail_state TEXT CHECK (mail_state IS NULL OR mail_state IN ('sent', 'failed', 'fenced')),
  issue_url TEXT CHECK (issue_url IS NULL OR issue_url LIKE 'https://%')
);
