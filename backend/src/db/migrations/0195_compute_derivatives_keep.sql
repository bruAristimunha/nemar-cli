-- Clear the retention dates of live derivatives (ADR 0174: in production a stored derivative is kept).
--
-- WHAT THIS IS FOR. ADR 0123 decision 5 dated a `canary` row 30 days after it was stored, and a superseded
-- `catalog` row 30 days after the next promotion; the daily pass then marks a due row `expired` and deletes its
-- objects. From ADR 0174 on, production stores and supersedes without a date, so a derivative ends only when its
-- dataset is deleted or by an owner-only takedown. This clears the dates rows already carry, so none of them
-- expires by the old rule once a release with automatic expiry reaches production.
--
-- WHICH ROWS. A live row (`copying` or `stored`) that is not `published` (which never had a date) and whose
-- dataset still exists. A deleted dataset's rows have no `datasets` row; the deletion dated them to its own
-- time, and they keep that date, so the daily pass still expires them and deletes their objects. `superseded_at`
-- is untouched: a superseded row stays marked. Ended rows (`failed`, `expired`) are untouched.
--
-- BOTH ENVIRONMENTS. A migration cannot tell production from staging, so staging's existing rows are kept too;
-- staging dates its new rows again, as ADR 0123 decision 5 says.

UPDATE compute_derivatives SET expires_at = NULL
 WHERE state IN ('copying', 'stored') AND retention <> 'published' AND expires_at IS NOT NULL
   AND EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = compute_derivatives.dataset_id);
