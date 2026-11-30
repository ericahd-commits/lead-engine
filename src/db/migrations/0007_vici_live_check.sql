-- A live, read-only check against VICIdial: each lead's phone number is looked up through
-- VICIdial's API. NULL vici_checked_at means the lead has never been looked up there; it is not
-- the same as "not in VICIdial".
ALTER TABLE leads ADD COLUMN vici_checked_at TIMESTAMPTZ;
CREATE INDEX leads_vici_unchecked_idx ON leads (id) WHERE vici_checked_at IS NULL;

-- One row per run of the check. It works through the leads in the background.
CREATE TABLE vici_checks (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  checked INTEGER NOT NULL DEFAULT 0,
  found INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  requested_by INTEGER NOT NULL REFERENCES users (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
