-- One relocation call at a time on a derivative (derivative-store-direct, card D3, review round 2; ADR 0175
-- decision 5).
--
-- `compute_derivatives.relocating_until`: the lease of the relocation call that holds the row, as SQLite's
-- `datetime('now', '+5 minutes')` wrote it when the call claimed it; NULL when no call holds it, every row that
-- exists when this lands included. A call claims the row in one guarded statement (only when the lease is NULL or
-- has passed, so a crashed call's lease is taken over), releases it on every way out, and switches the row or
-- deletes the folder it may have written only while the lease is still the value it wrote. Two calls on one row
-- never overlap, so a refusal read before another call's switch can never delete that call's live folder.
--
-- The CHECK keeps the value a full `YYYY-MM-DD HH:MM:SS` time, so a lease compares as SQLite's own clock does.
-- Nothing else reads the column; no index (one row is claimed by its key).
--
-- Numbered above 0201, the highest on dev when it landed (0198 and 0200 are left unused).

ALTER TABLE compute_derivatives ADD COLUMN relocating_until TEXT
  CONSTRAINT compute_derivatives_relocating_until CHECK (
    relocating_until IS NULL OR length(relocating_until) = 19);
