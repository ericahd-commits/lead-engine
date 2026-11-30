-- Google's own ID for a business (ChIJ...). The same business scraped under two neighbouring
-- ZIP searches has the same place ID, so it is the exact duplicate key for Google Maps scrapes.

ALTER TABLE leads ADD COLUMN place_id TEXT;
CREATE INDEX leads_place_id_idx ON leads (place_id);

-- Leads imported before this column existed: read the ID from the stored raw row, under the
-- column names the known scrapers use.
UPDATE leads l
SET place_id = x.place_id
FROM (
  SELECT w.id,
         nullif(btrim(coalesce(
           w.payload_json->>'Place_id', w.payload_json->>'place_id', w.payload_json->>'placeId',
           w.payload_json->>'GOOGLE_PLACE_ID', w.payload_json->>'Place ID'
         )), '') AS place_id
  FROM raw_records w
) x
WHERE x.id = l.source_record_id
  AND x.place_id IS NOT NULL
  AND lower(x.place_id) NOT IN ('null', 'none', 'n/a');

-- Decided 30 Nov 2026: two leads are the same when they share a Google place ID or a phone
-- number. A rule saved earlier in Settings is replaced; a fresh database gets it as the default.
UPDATE settings SET value = '["place_id", "phone"]'::jsonb, updated_at = now() WHERE key = 'dedupeKeys';
