-- 9 Dec 2026: VICIdial answered "custom fields values updated" for 5,616 leads of list 999928
-- whose fields still held one letter, and the app marked them done on that answer alone. From
-- now on a lead counts as done only after its field is read back whole, so every earlier mark
-- is cleared and those leads are checked again (a lead that is already right is not rewritten).
UPDATE export_batch_leads SET vici_refilled_at = NULL, vici_refill_note = NULL WHERE vici_refilled_at IS NOT NULL OR vici_refill_note IS NOT NULL;
