-- The automatic denial resumes a capped request (ADR 0139, as amended by the owner on 2026-11-28).
--
-- A first run is `capped` when its confirming run agreed but the automatic-denial limit (the
-- denials and shadow agreements of the previous 24 hours, a rolling window) had no room. Until now
-- a capped request waited for a person. Now the publication cron tick takes capped rows, oldest
-- first, while the window has room, re-checks each without a new model call, and denies it as a
-- confirmed agreement does, or marks it `not_eligible` with the reason a person decides.
--
-- `publication_reviews` gains two columns, both a first run's alone:
--
--   * `auto_deny_capped_mode`: the mode (`shadow` or `on`) the agreement was capped in, written in
--     the statement that records `capped`. Only a row capped in `on` is resumed: a shadow agreement
--     is calibration, and the owner never asked for it to deny. NULL on every other row and on every
--     row capped before this migration, which therefore stays with a person, as its mail said.
--   * `auto_deny_resume_why`: why a resumed row was not denied, one closed word
--     (`AUTO_DENY_RESUME_WHY`), written with `not_eligible` by the resume or by an administrator's
--     restore of the request; NULL otherwise.
ALTER TABLE publication_reviews ADD COLUMN auto_deny_capped_mode TEXT
  CHECK (auto_deny_capped_mode IS NULL
    OR (confirm_of IS NULL AND auto_deny_capped_mode IN ('shadow', 'on')));
ALTER TABLE publication_reviews ADD COLUMN auto_deny_resume_why TEXT
  CHECK (auto_deny_resume_why IS NULL OR (confirm_of IS NULL AND auto_deny_resume_why IN (
    'administrator_decided', 'not_requested', 'not_current', 'anonymous', 'earlier_auto_denials',
    'review_changed',
    'rules_changed', 'decided'
  )));
