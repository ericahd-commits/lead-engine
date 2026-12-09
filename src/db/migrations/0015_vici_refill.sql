-- Sending a loaded batch's details to VICIdial again (9 Dec 2026): the first list the app set up
-- got custom fields one character long, so every value was cut to its first letter. The leads
-- already in VICIdial are updated in place; these two columns record how that went per lead.
ALTER TABLE export_batch_leads ADD COLUMN vici_refilled_at TIMESTAMPTZ;
ALTER TABLE export_batch_leads ADD COLUMN vici_refill_note TEXT;
