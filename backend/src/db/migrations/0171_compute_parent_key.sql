-- The parent a derivative was made from (ADR 0148 decision 5; nemar-cli #2584, card C2).
--
-- WHAT THIS IS FOR. A recipe may start from a stored derivative of the same dataset version (ADR 0148):
-- `nemar-ica` reads the stored `nemar-floor` product's decisions file. The dispatcher records the parent's
-- derivative key in the job's specification, and the stamp and the derivative row keep it here, so a reader
-- can follow a child to the exact parent it read. `parent_key` is that key, 64 lowercase hexadecimal digits
-- (the shape of `compute_derivatives.key`), or NULL for every run that started from no parent: every row that
-- exists when this lands, and every run until the registry names a parent (`requires`, card C5).
--
-- ADDITIVE AND NULLABLE. No row is rewritten, no index is replaced and no key changes. Rolling back the
-- registry leaves the columns in place and NULL in every new row (ADR 0148 decision 8).
--
-- THE PARENT LOOKUP. At dispatch the parent is the newest `stored` derivative of the parent recipe for the
-- same dataset, version and input (ADR 0148 decision 1); `compute_derivatives_parent` serves that read and the
-- refusal reasons that read the same tuple's other states (`parent_storing`, `parent_failed`,
-- `parent_expired`).
--
-- Every CHECK is named, every term is TRUE or FALSE and never NULL, and every GLOB is at most 50 characters
-- (D1 refuses longer), as 0117 requires. No foreign key: a parent row is never deleted by code, and an
-- expired parent keeps its row (ADR 0148 decision 7).

ALTER TABLE compute_pipeline_stamps ADD COLUMN parent_key TEXT
  CONSTRAINT compute_pipeline_stamps_parent_key CHECK (
    parent_key IS NULL OR (length(parent_key) = 64 AND parent_key NOT GLOB '*[^0-9a-f]*'));

ALTER TABLE compute_derivatives ADD COLUMN parent_key TEXT
  CONSTRAINT compute_derivatives_parent_key CHECK (
    parent_key IS NULL OR (length(parent_key) = 64 AND parent_key NOT GLOB '*[^0-9a-f]*'));

CREATE INDEX compute_derivatives_parent
  ON compute_derivatives (dataset_id, version, recipe, input, state);
