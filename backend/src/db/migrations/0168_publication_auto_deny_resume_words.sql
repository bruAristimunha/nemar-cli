-- Two more words for the resume of a capped request (ADR 0139, as amended on 2026-11-29, the
-- 0.10.63 seam review).
--
-- Migration 0167 shipped `auto_deny_resume_why` with a CHECK over its closed words, and a shipped
-- migration is never edited. SQLite cannot change a column's CHECK in place, so the column is
-- replaced: a new column with the wider CHECK, every value copied, the old column dropped (its
-- CHECK is a column constraint, dropped with it; no index, view or trigger reads it), and the new
-- one renamed to the old name. The words it adds:
--
--   * `head_moved`: the dataset repository's `main` is no longer the reviewed commit, so the review
--     is about content that has since changed; a person decides.
--   * `expired`: the row was capped more than 72 hours ago; it is never resumed, so switching the
--     mode back to `on` cannot deny old requests.
ALTER TABLE publication_reviews ADD COLUMN auto_deny_resume_why_next TEXT
  CHECK (auto_deny_resume_why_next IS NULL OR (confirm_of IS NULL AND auto_deny_resume_why_next IN (
    'administrator_decided', 'not_requested', 'not_current', 'anonymous', 'earlier_auto_denials',
    'review_changed', 'rules_changed', 'decided', 'head_moved', 'expired'
  )));
UPDATE publication_reviews SET auto_deny_resume_why_next = auto_deny_resume_why
  WHERE auto_deny_resume_why IS NOT NULL;
ALTER TABLE publication_reviews DROP COLUMN auto_deny_resume_why;
ALTER TABLE publication_reviews RENAME COLUMN auto_deny_resume_why_next TO auto_deny_resume_why;
