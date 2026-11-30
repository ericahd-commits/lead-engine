-- Which VICIdial lists a lead's phone number was found in, as a comma-separated list of list ids.
-- NULL means the lists were never read; an empty string means the number was in no list.
ALTER TABLE leads ADD COLUMN vici_lists TEXT;

-- Names of VICIdial lists, as last read from VICIdial. Used to say which list a number is on.
CREATE TABLE vici_list_names (
  list_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  campaign_id TEXT,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
