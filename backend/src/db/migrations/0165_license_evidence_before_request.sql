-- License evidence before the publication request (ADR 0139, decision 7, amendment of 2026-11-28).
--
-- `publication_requests.closed_outcome`: why a request was closed by NEMAR rather than decided,
-- one closed word or NULL. The one word is `license_evidence_needed`: the request's review found
-- a license lineage that needs evidence (needs_permission, share_alike_mismatch,
-- redistribution_prohibited or source_is_publication, from the lineage the Worker served the
-- review, never from a model) and no recorded license permission covered it, so the request was
-- closed (`status = 'denied'`, `auto_denied` left 0) and the depositor told what to send. It is not
-- a quality denial: it never counts toward the automatic denial's daily cap or the dataset's two
-- automatic denials. A restore sets it back to NULL with the denial. A plain added column: no
-- CHECK of the table reads it, so the table is not rebuilt.
--
-- `license_permissions` may now be recorded with no open request (against the dataset, with the
-- basis computed then), when `request_id` is the dataset's latest request id or 0 when it has
-- none; it then covers the dataset's next request, whose id is larger. The unique index of
-- migration 0154, (request_id, outcome, target_license), named no dataset, so two datasets with no
-- request would collide on request_id 0; and it named no sources, so a second permission for the
-- same request and outcome with different sources was refused as already covered. It is replaced
-- by one over the dataset, the request, the outcome, the target license and the sources: two
-- applies of the same permission at once still write one row.

ALTER TABLE publication_requests ADD COLUMN closed_outcome TEXT
  CHECK (closed_outcome IS NULL OR closed_outcome = 'license_evidence_needed');

DROP INDEX idx_license_permissions_once;
CREATE UNIQUE INDEX idx_license_permissions_once ON license_permissions
  (dataset_id, request_id, outcome, COALESCE(target_license, ''), source_ids);
