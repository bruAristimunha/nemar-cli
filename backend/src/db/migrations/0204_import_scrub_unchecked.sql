-- The private attestation for the current OpenNeuro import attempt.
ALTER TABLE import_jobs ADD COLUMN scrub_unchecked TEXT;
ALTER TABLE import_jobs ADD COLUMN scrub_unchecked_total INTEGER;
