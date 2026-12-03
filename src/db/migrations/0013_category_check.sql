-- The category check on an export batch: what was checked when the batch was made, how many
-- leads were not the kind of business their scrape was looking for, and the batch they were put
-- in. NULL: no lead of the batch came from a scrape that is checked.
ALTER TABLE export_batches ADD COLUMN topic_json JSONB;
