-- Deleting a raw row makes Postgres clear leads.source_record_id on every lead that points at it,
-- one lookup per deleted row. With no index on that column each lookup read the whole leads table,
-- so deleting an import took minutes (792 raw rows: 4.5 s on 60,000 leads, 17 s on 200,000, and
-- longer on the real, wider table). With the index the same delete takes milliseconds.
CREATE INDEX leads_source_record_idx ON leads (source_record_id);
