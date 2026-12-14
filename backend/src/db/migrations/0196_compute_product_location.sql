-- Where a pipeline job's product and a derivative's files live (derivative-store-direct, card D1).
--
-- WHAT THIS IS FOR. A pipeline job's product is to go straight into the public bucket under
-- `{dataset}/nemar-derivatives/{folder}/`, with its full private files in the records bucket under
-- `derivative-records/{dataset}/{folder}/`, instead of being copied into the R2 derivative bucket under `d/<key>/`.
-- Every reader asks one module where an object is (`services/compute-product-location.ts`); these three columns are
-- what it reads. Nothing here goes direct yet: no code sets the two stamp columns, and every derivative row keeps
-- its `d/<key>/` location.
--
-- `compute_pipeline_stamps.product_signed_until`: set means the stamp's job had its product signed straight into
-- the public and records buckets, and until when the addresses it was handed live. NULL is a job that uploaded to
-- the results bucket, every stamp that exists when this lands included. On the stamp, not on `compute_jobs`, whose
-- columns are frozen.
--
-- `compute_pipeline_stamps.product_swept_at`: when a direct product that never became a derivative was swept from
-- the buckets. NULL until a sweep marks it.
--
-- `compute_derivatives.location`: set means a row whose files were copied into the R2 derivative bucket, under
-- exactly this prefix (`d/<key>/`); NULL means a row stored direct, whose files are under its folder's prefixes.
-- Every row that exists when this lands is a copied row, so each gets `'d/' || key || '/'`, and the store's insert
-- writes the same. The column can be dropped once no copied row is left.
--
-- THE DEPLOY WINDOW. This file is applied before the new Worker is deployed, and an old and a new Worker can run side
-- by side for a while. The old Worker's insert names no `location`, so a row it makes after this file would read as
-- stored direct. `compute_derivatives_legacy_location` closes that: a row inserted with no location, whose stamp did
-- NOT have its product signed direct (`product_signed_until` NULL, or no such stamp), gets `d/<key>/`. A row stored
-- direct is inserted with NULL only for a stamp whose `product_signed_until` is set, and the trigger leaves it NULL:
-- the direct store's insert relies on exactly that stamp condition. An explicit location is never touched.
--
-- ONCE. D1 records this file in its migrations table and never applies it again, so the bare UPDATE below needs no
-- guard against running twice.
--
-- ADDITIVE AND NULLABLE. No CHECK, no index, no table; no column on `compute_jobs`. The UPDATE and the trigger write
-- only the new column, which no trigger of the table guards (a published row keeps its class, its state and its
-- doi).

ALTER TABLE compute_pipeline_stamps ADD COLUMN product_signed_until TEXT;

ALTER TABLE compute_pipeline_stamps ADD COLUMN product_swept_at TEXT;

ALTER TABLE compute_derivatives ADD COLUMN location TEXT;

UPDATE compute_derivatives SET location = 'd/' || key || '/';

CREATE TRIGGER compute_derivatives_legacy_location
AFTER INSERT ON compute_derivatives
WHEN NEW.location IS NULL
 AND NOT EXISTS (SELECT 1 FROM compute_pipeline_stamps s
                  WHERE s.id = NEW.stamp_id AND s.product_signed_until IS NOT NULL)
BEGIN
  UPDATE compute_derivatives SET location = 'd/' || NEW.key || '/' WHERE key = NEW.key;
END;
