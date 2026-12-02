-- Trim the stored dataset names (#1479).
--
-- `on004256` is stored as " Encoding of Sound Source Elevation in Human Cortex", with a leading space, so
-- `GET /datasets?sort=name` puts it ahead of "142 by Biosemi" and every other title. The code that writes
-- `datasets.name` now trims it (the upload, import and exemplar schemas, and `writeDatasetCatalogFields`);
-- this backfills the rows written before that.
--
-- SQLite's one-argument trim() strips spaces only, so the character set is spelled out. It strips exactly
-- these characters from both ends: space (32), tab (9), line feed (10), vertical tab (11), form feed (12),
-- carriage return (13), no-break space U+00A0 (160) and the byte order mark U+FEFF (65279), that is
-- `' ' || char(9, 10, 11, 12, 13, 160, 65279)`. That is the whitespace a title copied from a document or a
-- web page realistically carries; JavaScript's String.prototype.trim() also strips the Unicode space
-- separators U+1680, U+2000 to U+200A, U+202F, U+205F and U+3000 and the line and paragraph separators
-- U+2028 and U+2029, which this does not, so a stored name edged with one of those is left as it is.
-- The WHERE keeps the statement from touching a row that is
-- already clean, so a row it does not change keeps its `updated_at` and does not fire the FTS and
-- embedding-dirty triggers (`datasets_fts_au`, `datasets_embed_dirty_au`) for a row that needs nothing.
-- A row it does change is re-indexed and re-embedded under its trimmed name, which is the point.
-- A name of whitespace alone would trim to the empty string, which the NOT NULL column accepts; the
-- schemas that wrote names required a character, so none is expected, and an empty name is not worse than a
-- blank one.
--
-- Applying this migration UPDATEs production rows when the owner releases it. It is idempotent.

UPDATE datasets
SET name = trim(name, ' ' || char(9, 10, 11, 12, 13, 160, 65279))
WHERE name != trim(name, ' ' || char(9, 10, 11, 12, 13, 160, 65279));
