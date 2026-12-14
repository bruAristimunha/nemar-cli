-- The owner's takedown of one derivative is final (derivative-store-direct, card K2; ADR 0174, amendment of
-- 2026-12-10).
--
-- `compute_derivatives.taken_down_at`: when the owner took the row down; NULL for every other row, every row that
-- exists when this lands included. A takedown dates the row now (`expires_at`) and sets this in the same
-- statement; the next daily pass expires the row and deletes its objects. A `failed` or `expired` canary is
-- otherwise started again by a later stamp of the same key once its objects are gone (ADR 0148 decision 10); a
-- row with this set is never started again, so a taken-down derivative does not come back.
--
-- The CHECK holds what a takedown means whatever runs against the table: a taken-down row has a full
-- `YYYY-MM-DD HH:MM:SS` time, no DOI, and stays `canary` or `catalog`, so it can never be raised to `published`.
-- It is not tied to `state`: the row is still `copying` or `stored` until the daily pass marks it `expired`.
--
-- Not 0198: that number is left to card D2, which is in progress, so the two files do not collide.

ALTER TABLE compute_derivatives ADD COLUMN taken_down_at TEXT
  CONSTRAINT compute_derivatives_taken_down_at CHECK (
    taken_down_at IS NULL
    OR (length(taken_down_at) = 19 AND doi IS NULL AND retention IN ('canary', 'catalog')));
