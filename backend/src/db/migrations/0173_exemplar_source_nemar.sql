-- Move the exemplar rows' source into the declared enum (#1441).
--
-- `POST /admin/datasets/exemplar` wrote `source = 'nemar-exemplar'`, which is not a member of
-- `datasetSourceSchema` (openneuro, nemar, gin, other). The `source` facet's vocabulary is generated from
-- that schema, so no declared value matched an exemplar row, and on staging, where every public row is an
-- exemplar, the facet matched nothing. The route now writes `nemar` (owner decision, 2026-12-02);
-- `is_exemplar = 1` is what marks a row as a copy. This rewrites the rows written before that.
--
-- `source` is in no trigger's UPDATE OF list, so this fires no FTS, embedding or quality-epoch trigger, and
-- it changes nothing else about a row, its visibility and publication state included. The one trigger that
-- runs on every UPDATE, 0085's anonymous guard, refuses only a row that is already anonymous and published,
-- which that guard keeps from existing. Production holds no
-- `nemar-exemplar` row (exemplar creation is refused there), so there it updates nothing. It is idempotent.

UPDATE datasets
SET source = 'nemar'
WHERE source = 'nemar-exemplar';
