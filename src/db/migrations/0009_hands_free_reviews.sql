-- Review-based enrichment and the hands-free pipeline (2 Dec 2026).

-- What Google Maps said about a matched business, in the shape of the lead team's enriched files:
-- rating, review counts, owner responses, recent and bad reviews, star counts, address and phone.
-- NULL for leads enriched before this existed.
ALTER TABLE lead_enrichment ADD COLUMN google_json JSONB;

-- A run the app started by itself in hands-free mode, with no per-run approval. The monthly cap
-- is its limit.
ALTER TABLE enrich_runs ADD COLUMN auto BOOLEAN NOT NULL DEFAULT false;
-- How many of a place's newest reviews the run reads. Fixed when the run is made, because it
-- decides what the run can cost.
ALTER TABLE enrich_runs ADD COLUMN reviews_per_lead INTEGER NOT NULL DEFAULT 0;
