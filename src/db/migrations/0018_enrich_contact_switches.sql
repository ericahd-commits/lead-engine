-- The two paid contact add-ons of an enrichment run can be switched off in Settings (asked for by
-- Ericah on 15 Dec 2026). A run keeps what was switched on when it was asked for, so the run an
-- admin approved is the run that starts. Runs made before this had both.
ALTER TABLE enrich_runs ADD COLUMN contacts BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE enrich_runs ADD COLUMN people BOOLEAN NOT NULL DEFAULT true;
