-- Loading a batch into a VICIdial list: what happened to each lead.
-- vici_result: 'added', 'duplicate' (VICIdial already had the number) or 'refused'. NULL = not sent yet.
ALTER TABLE export_batch_leads ADD COLUMN vici_result TEXT CHECK (vici_result IN ('added', 'duplicate', 'refused'));
ALTER TABLE export_batch_leads ADD COLUMN vici_lead_id TEXT;
ALTER TABLE export_batch_leads ADD COLUMN vici_note TEXT;
