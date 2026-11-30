-- Enrichment: a paid lookup of leads that passed the duplicate check, on Apify's Google Maps
-- Scraper. A run is a fixed set of leads with a spending limit; it starts only after an admin
-- approved it.
CREATE TABLE enrich_runs (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('awaiting_approval', 'approved', 'running', 'done', 'failed', 'cancelled')),
  lead_count INTEGER NOT NULL,
  -- The most this run may cost. Apify is told to stop the run at this amount.
  max_cost_usd DOUBLE PRECISION NOT NULL,
  actual_cost_usd DOUBLE PRECISION,
  external_run_id TEXT,
  dataset_id TEXT,
  summary_json JSONB,
  error TEXT,
  requested_by INTEGER NOT NULL REFERENCES users (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

CREATE TABLE enrich_run_leads (
  run_id INTEGER NOT NULL REFERENCES enrich_runs (id) ON DELETE CASCADE,
  lead_id INTEGER NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  PRIMARY KEY (run_id, lead_id)
);
CREATE INDEX enrich_run_leads_lead_idx ON enrich_run_leads (lead_id);

-- One row per lead that a finished run looked up. The scraped fields on the lead are never
-- changed; what enrichment found is kept here, next to them.
--   matched   the business returned is the lead's own business
--   mismatch  a different business came back, so everything it returned was thrown away
--   not_found nothing came back for the lead
CREATE TABLE lead_enrichment (
  lead_id INTEGER PRIMARY KEY REFERENCES leads (id) ON DELETE CASCADE,
  run_id INTEGER NOT NULL REFERENCES enrich_runs (id),
  outcome TEXT NOT NULL CHECK (outcome IN ('matched', 'mismatch', 'not_found')),
  outcome_reason TEXT,
  returned_name TEXT,
  returned_address TEXT,
  business_email TEXT,
  instagram TEXT,
  facebook TEXT,
  rating DOUBLE PRECISION,
  reviews_count INTEGER,
  permanently_closed BOOLEAN,
  contact_name TEXT,
  contact_title TEXT,
  contact_email TEXT,
  contact_linkedin TEXT,
  -- A named person who works for another company (a web agency, a booking tool) is not kept.
  contact_discarded TEXT,
  enriched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
