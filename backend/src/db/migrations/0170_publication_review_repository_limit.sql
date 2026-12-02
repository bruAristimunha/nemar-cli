-- The automatic publication review's allowance moves from the depositor to the dataset (#2574;
-- ADR 0102, amendment of 2026-12-01).
--
-- Until now a screen-started review was declined `depositor_limit` once the depositor's requests
-- had cost 5 model calls in 24 hours. It is now declined `repository_limit` once the dataset's
-- automatic reviews have cost 5 calls in any 7 days, counted by `dataset_id` (the dataset's one
-- repository) whoever requested. The platform's allowance (`platform_limit`) is unchanged.
--
-- `detail` gains the word `repository_limit`. Its CHECKs (the column's list and the two table
-- CHECKs that pair a declined row with a decline word) cannot be changed in place, and a table
-- CHECK names the column, so it cannot be dropped and re-added either: the table is rebuilt, as
-- migration 0153 did, with every column, default, CHECK and index it has now (0153, 0154, 0161,
-- 0162, 0163, 0164, 0167, 0168), and only those three lists widened.
--
-- `depositor_limit` stays a valid stored word. Every row is copied verbatim, ids included: a row
-- declined under the old rule keeps its word and its state, is read and worded as it was declined,
-- and is not started again by this migration or by the code that ships with it (a screen result
-- never restarts a declined row; an administrator's `start` still may).
--
-- Nothing references this table (no foreign key, trigger or view), so the drop cascades nothing.
-- The AUTOINCREMENT counter dies with the dropped table and the new one would restart at the
-- highest copied id; it is restored below so an id is never reused (as migration 0109 does).
-- There is no BEGIN/COMMIT: D1 refuses them.
--
-- `idx_publication_reviews_dataset` serves the repository's tally (`REPOSITORY_RANK_SQL`:
-- `dataset_id = ? AND created_at >= ...`). The depositor index is kept: it is cheap, and other
-- per-account reads of the table may use it.

CREATE TABLE publication_reviews_bak_seq AS
  SELECT seq FROM sqlite_sequence WHERE name = 'publication_reviews';

CREATE TABLE publication_reviews_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  dataset_id TEXT NOT NULL,
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
  anonymous INTEGER NOT NULL CHECK (anonymous IN (0, 1)),
  requested_by INTEGER NOT NULL,
  started_by INTEGER,
  state TEXT NOT NULL
    CHECK (state IN ('dispatched', 'reported', 'declined', 'errored', 'unreported')),
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('pass', 'fail', 'action_required')),
  detail TEXT CHECK (detail IS NULL OR detail IN (
    'depositor_limit', 'platform_limit', 'repository_limit',
    'evidence_unavailable', 'stale_head', 'auth_failed', 'model_unavailable', 'model_refused',
    'model_truncated', 'model_invalid', 'report_invalid', 'dispatch_failed',
    'dispatch_unconfigured', 'review_disabled', 'workflow_failed', 'inputs_unavailable'
  )),
  report TEXT,
  nonce TEXT,
  claimed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  override_by INTEGER,
  override_at TEXT,
  override_reasons TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT,
  scanner_id TEXT,
  reader_versions TEXT,
  resolver_version TEXT,
  models TEXT,
  prompt_version TEXT,
  input_digest TEXT CHECK (input_digest IS NULL OR length(input_digest) = 64),
  enrichment_source TEXT,
  inputs_served_at TEXT,
  confirm_of INTEGER,
  auto_deny_state TEXT NOT NULL DEFAULT 'none' CHECK (auto_deny_state IN (
    'none', 'would_deny', 'denied', 'capped', 'not_eligible', 'disagreed', 'confirm_failed',
    'no_service_account', 'restored'
  )),
  auto_deny_at TEXT,
  denial_mail_state TEXT CHECK (denial_mail_state IS NULL
    OR denial_mail_state IN ('sent', 'failed', 'fenced')),
  denial_mail_attempts INTEGER NOT NULL DEFAULT 0 CHECK (denial_mail_attempts >= 0),
  denial_mail_listed_at TEXT,
  lineage_basis TEXT CHECK (lineage_basis IS NULL OR json_valid(lineage_basis)),
  superseded_at TEXT,
  superseded_by INTEGER CHECK (superseded_by IS NULL OR superseded_at IS NOT NULL),
  license_matcher TEXT CHECK (license_matcher IS NULL
    OR (state = 'reported' AND length(license_matcher) BETWEEN 1 AND 64)),
  served_metadata TEXT CHECK (served_metadata IS NULL OR (
    inputs_served_at IS NOT NULL
    AND json_valid(served_metadata)
    AND length(served_metadata) <= 65536
  )),
  auto_deny_codes TEXT CHECK (auto_deny_codes IS NULL
    OR (confirm_of IS NULL AND length(auto_deny_codes) BETWEEN 1 AND 512)),
  auto_deny_capped_mode TEXT CHECK (auto_deny_capped_mode IS NULL
    OR (confirm_of IS NULL AND auto_deny_capped_mode IN ('shadow', 'on'))),
  auto_deny_resume_why TEXT CHECK (auto_deny_resume_why IS NULL
    OR (confirm_of IS NULL AND auto_deny_resume_why IN (
      'administrator_decided', 'not_requested', 'not_current', 'anonymous', 'earlier_auto_denials',
      'review_changed', 'rules_changed', 'decided', 'head_moved', 'expired'
    ))),
  CHECK ((state = 'reported') = (verdict IS NOT NULL)),
  CHECK ((state = 'reported') = (report IS NOT NULL)),
  CHECK ((state IN ('declined', 'errored')) = (detail IS NOT NULL)),
  CHECK (state <> 'declined' OR detail IN ('depositor_limit', 'platform_limit', 'repository_limit')),
  CHECK (state <> 'errored' OR detail NOT IN ('depositor_limit', 'platform_limit', 'repository_limit')),
  CHECK (state IN ('dispatched', 'unreported') OR nonce IS NULL),
  CHECK (state <> 'dispatched' OR nonce IS NOT NULL),
  CHECK ((state = 'dispatched') = (decided_at IS NULL)),
  CHECK ((override_by IS NULL) = (override_at IS NULL)),
  CHECK ((override_by IS NULL) = (override_reasons IS NULL)),
  CHECK (state = 'reported' OR (scanner_id IS NULL AND reader_versions IS NULL
    AND resolver_version IS NULL AND models IS NULL AND prompt_version IS NULL
    AND input_digest IS NULL AND enrichment_source IS NULL)),
  CHECK ((models IS NULL) = (prompt_version IS NULL)),
  CHECK ((models IS NULL) = (input_digest IS NULL)),
  CHECK (confirm_of IS NULL OR auto_deny_state = 'none'),
  CHECK ((auto_deny_state = 'none') = (auto_deny_at IS NULL))
);

INSERT INTO publication_reviews_new (
  id, request_id, dataset_id, head_sha, anonymous, requested_by, started_by, state, verdict,
  detail, report, nonce, claimed_at, attempts, override_by, override_at, override_reasons,
  created_at, decided_at, scanner_id, reader_versions, resolver_version, models, prompt_version,
  input_digest, enrichment_source, inputs_served_at, confirm_of, auto_deny_state, auto_deny_at,
  denial_mail_state, denial_mail_attempts, denial_mail_listed_at, lineage_basis, superseded_at,
  superseded_by, license_matcher, served_metadata, auto_deny_codes, auto_deny_capped_mode,
  auto_deny_resume_why
)
SELECT
  id, request_id, dataset_id, head_sha, anonymous, requested_by, started_by, state, verdict,
  detail, report, nonce, claimed_at, attempts, override_by, override_at, override_reasons,
  created_at, decided_at, scanner_id, reader_versions, resolver_version, models, prompt_version,
  input_digest, enrichment_source, inputs_served_at, confirm_of, auto_deny_state, auto_deny_at,
  denial_mail_state, denial_mail_attempts, denial_mail_listed_at, lineage_basis, superseded_at,
  superseded_by, license_matcher, served_metadata, auto_deny_codes, auto_deny_capped_mode,
  auto_deny_resume_why
FROM publication_reviews;

DROP TABLE publication_reviews;
ALTER TABLE publication_reviews_new RENAME TO publication_reviews;

CREATE INDEX idx_publication_reviews_depositor ON publication_reviews (requested_by, created_at);
CREATE INDEX idx_publication_reviews_state ON publication_reviews (state, created_at);
CREATE UNIQUE INDEX idx_publication_reviews_confirm ON publication_reviews (confirm_of)
  WHERE confirm_of IS NOT NULL;
CREATE INDEX idx_publication_reviews_auto_deny ON publication_reviews (auto_deny_state, auto_deny_at);
CREATE UNIQUE INDEX idx_publication_reviews_key ON publication_reviews (request_id, head_sha, anonymous)
  WHERE confirm_of IS NULL AND superseded_at IS NULL;
CREATE INDEX idx_publication_reviews_dataset ON publication_reviews (dataset_id, created_at);

UPDATE sqlite_sequence SET seq = (SELECT seq FROM publication_reviews_bak_seq)
  WHERE name = 'publication_reviews' AND seq < (SELECT seq FROM publication_reviews_bak_seq);
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'publication_reviews', seq FROM publication_reviews_bak_seq
  WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'publication_reviews');

DROP TABLE publication_reviews_bak_seq;
