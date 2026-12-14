-- The deletions made before the deleted-dataset purge existed owe it too (plan derivative-store-direct, card D8;
-- ADR 0175 decision 8 and its amendment of 2026-12-11).
--
-- From card D8 on, a dataset's deletion writes, in the D1 batch that removes its stamps, one audit row
-- `compute.derivative.purge_owed` (resource_type 'dataset', resource_id the dataset id), and the derivative store's
-- daily pass deletes every version and delete marker under `{id}/nemar-derivatives/` and every object under
-- `derivative-records/{id}/` in the records bucket, except the public folder and the records folder of each
-- `published` row. A deletion made before that wrote no such row, and its stamps are gone.
--
-- This statement writes that row, once, for every dataset id that a derivative row or a deletion's audit row names
-- (`dataset_deleted`, whose id is its resource_id or its details' dataset_id, or `bulk_delete`, whose details' ids list
-- them), that no dataset row holds and that has no open record. It is `PURGE_BACKFILL_SQL` of backend/src/services/compute-derivatives.ts, character for
-- character (a test holds the two equal); the daily pass drains what it writes, five datasets a pass.
--
-- WHAT IT MISSES:
--  - a deletion whose only trace was a signed stamp (no derivative row) and that wrote no such audit row: the
--    scheduled cleanup, the import rollback and the import recovery write none (nor a bulk delete whose audit write
--    failed);
--  - an id a live dataset holds again: it is skipped, and its earlier incarnation's derivatives are left until that
--    dataset is deleted.
--
-- No table, no column, no trigger: rows of `audit_log` only. Run again, it writes nothing more.

INSERT INTO audit_log (user_id, action, resource_type, resource_id, details)
SELECT NULL, 'compute.derivative.purge_owed', 'dataset', g.id, '{"source":"backfill"}'
  FROM (SELECT dataset_id AS id FROM compute_derivatives
        UNION
        SELECT COALESCE(a.resource_id,
                        CASE WHEN json_valid(a.details) THEN json_extract(a.details, '$.dataset_id') END) AS id
          FROM audit_log a WHERE a.action = 'dataset_deleted'
        UNION
        SELECT j.value AS id
          FROM audit_log b,
               json_each(CASE WHEN json_valid(b.details) THEN b.details ELSE '{}' END, '$.ids') j
         WHERE b.action = 'bulk_delete') g
 WHERE g.id IS NOT NULL AND typeof(g.id) = 'text' AND length(g.id) = 8 AND substr(g.id, 1, 2) NOT GLOB '*[^a-z]*' AND substr(g.id, 3) NOT GLOB '*[^0-9]*'
   AND NOT EXISTS (SELECT 1 FROM datasets d WHERE d.dataset_id = g.id)
   AND NOT EXISTS (SELECT 1 FROM audit_log o
     WHERE o.action = 'compute.derivative.purge_owed' AND o.resource_type = 'dataset' AND o.resource_id = g.id);
