-- Loading a list's leads into another VICIdial list (10 Dec 2026: list 999928 kept one letter of
-- every custom field and writing onto the same leads did not repair it, so its leads are added
-- to a new list). vici_list_id: the list the lead was loaded into again; NULL means it is still
-- only in the list of its batch. vici_old_lead_id: the VICIdial lead ID it had in that first list.
ALTER TABLE export_batch_leads ADD COLUMN vici_list_id TEXT;
ALTER TABLE export_batch_leads ADD COLUMN vici_old_lead_id TEXT;
