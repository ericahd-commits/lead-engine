import type { FetchLike } from "./octoparse.js";

// VICIdial's Non-Agent API. Reading uses four functions, and one function writes (add_lead, below):
//   lead_search      is this phone number in VICIdial, and under which lead ids
//   lead_field_info  which list one of those leads is in
//   list_info        the name of a list
//   list_custom_fields  the custom fields a list has
// Checked against the live dialer on 1 Dec 2026 (VICIdial 2.14, API user needs "Modify Leads" to search):
//   GET non_agent_api.php?source=&user=&pass=&function=lead_search&phone_number=4088667387&header=YES&records=10
//     found     -> "search_key|records_found|lead_ids\n4088667387|1|1291199"
//     not found -> "ERROR: lead_search NO MATCHES FOUND IN THE SYSTEM: |user|||4088667387"
//     refused   -> "ERROR: lead_search USER DOES NOT HAVE PERMISSION TO SEARCH FOR LEADS: ..."
//   function=lead_field_info&lead_id=1291199&field_name=list_id -> "400003"
//   function=list_info&list_id=999901 -> "999901|Z-DNC|C005|N||2026-11-19 15:31:45|2099-12-31|0|"
// A lookup takes 0.3 to 0.9 seconds. The user and password travel in the address, as VICIdial
// requires, so the address is never logged or shown.
// viciAddLead is the only call that changes anything in VICIdial. It is used by src/viciLoad.ts
// alone, behind an admin's approval and EXTERNAL_WRITES_ENABLED.

export class ViciError extends Error {}

export type ViciApi = { url: string; user: string; pass: string };

const TIMEOUT_MS = 20_000;

// VICIdial stores US and Canadian numbers as ten digits with no country code.
export function viciNumber(e164: string | null): string | null {
  const match = e164?.match(/^\+1(\d{10})$/);
  return match ? match[1]! : null;
}

async function call(fetchImpl: FetchLike, api: ViciApi, params: Record<string, string>): Promise<string> {
  const query = new URLSearchParams({ source: "leadengine", user: api.user, pass: api.pass, ...params });
  try {
    const response = await fetchImpl(`${api.url}?${query}`, { method: "GET", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = (await response.text()).trim();
    if (!response.ok) throw new ViciError(`VICIdial answered with an error (HTTP ${response.status}) to ${params.function ?? "the request"}.`);
    return text;
  } catch (error) {
    if (error instanceof ViciError) throw error;
    throw new ViciError("VICIdial could not be reached.");
  }
}

// The answer can echo the user name but never the password; cut it short all the same.
function refusal(text: string): ViciError {
  const reason = text.split("|")[0]!.replace(/^ERROR:\s*/i, "").replace(/:\s*$/, "").slice(0, 160);
  return new ViciError(`VICIdial refused the lookup: ${reason}.`);
}

const REFUSED = /PERMISSION|NOT ALLOWED|\bauth\b|LOGIN/i;

// Seen on the live dialer on 2 Dec 2026 (header=YES):
//   list_id|list_name|campaign_id|active|list_changedate|list_lastcalldate|custom_fields_list_space_delimited
//   400003|MULTILOC-COMPANIES|C005|N||2026-12-01 10:34:05|business website siccode ... GmapLink
// A list with no custom fields, or a dialer with custom fields off, gives an empty list.
export async function viciListCustomFields(fetchImpl: FetchLike, api: ViciApi, listId: string): Promise<string[]> {
  const text = await call(fetchImpl, api, { function: "list_custom_fields", list_id: listId, header: "NO" });
  if (/^ERROR/i.test(text) && REFUSED.test(text)) throw refusal(text);
  if (/^ERROR/i.test(text)) return [];
  const cells = text.split(/\r?\n/)[0]!.split("|");
  if (cells[0] !== listId) throw new ViciError("VICIdial sent an answer this app does not know.");
  return (cells[6] ?? "").split(/\s+/).filter(Boolean);
}

export type ViciList = { listId: string; name: string; campaignId: string; active: boolean; fields: string[] };

// Every list with its campaign, in one call (list_id=---ALL---). Seen on the live dialer on
// 2 Dec 2026: 194 lists in under a second, same columns as for one list. The campaigns' names
// cannot be read (campaigns_list is refused for the API user), so a campaign is known by its ID.
export async function viciAllLists(fetchImpl: FetchLike, api: ViciApi): Promise<ViciList[]> {
  const text = await call(fetchImpl, api, { function: "list_custom_fields", list_id: "---ALL---", header: "NO" });
  if (/^ERROR/i.test(text)) throw refusal(text);
  const lists: ViciList[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split("|");
    if (!/^\d+$/.test(cells[0] ?? "")) continue;
    lists.push({ listId: cells[0]!, name: (cells[1] ?? "").trim(), campaignId: (cells[2] ?? "").trim(), active: cells[3] === "Y", fields: (cells[6] ?? "").split(/\s+/).filter(Boolean) });
  }
  if (lists.length === 0) throw new ViciError("VICIdial sent an answer this app does not know.");
  return lists;
}

export type ViciAdded = { result: "added" | "duplicate" | "refused"; leadId: string | null; note: string | null };

// Adds one lead. From VICIdial's NON-AGENT_API document (read 2 Dec 2026; the user needs
// modify_leads and user level 8):
//   SUCCESS: add_lead LEAD HAS BEEN ADDED - 7275551111|6666|999|193715|-4      (phone|user|list|lead id|gmt)
//   NOTICE: add_lead CUSTOM FIELDS VALUES ADDED - 7275551111|1234|101
//   NOTICE: add_lead CUSTOM FIELDS NOT ADDED, NO CUSTOM FIELDS DEFINED FOR THIS LIST - ...
//   ERROR: add_lead DUPLICATE PHONE NUMBER IN SYSTEM - 7275551111|101|8765444|101   (phone|list|lead id|...)
//   ERROR: add_lead INVALID PHONE NUMBER LENGTH - 72755|6666
//   ERROR: add_lead USER DOES NOT HAVE PERMISSION TO ADD LEADS TO THE SYSTEM - 6666|0
//   ERROR: add_lead NOT AN ALLOWED LIST ID - 7275551212|98762
// duplicate_check=DUPSYS makes VICIdial refuse a number it already has in any list. A custom field
// is sent under its own label. A problem with the user or the list stops the whole load (thrown);
// a problem with one lead is returned so the next lead can go on.
// duplicates "DUPLIST": only the list the lead goes into is checked (used when a list's leads are
// loaded into another list, where every number is in VICIdial already, in the old list):
//   ERROR: add_lead DUPLICATE PHONE NUMBER IN LIST - 7275551111|101|8765444
export async function viciAddLead(fetchImpl: FetchLike, api: ViciApi, fields: Record<string, string>, duplicates: "DUPSYS" | "DUPLIST" = "DUPSYS"): Promise<ViciAdded> {
  const text = await call(fetchImpl, api, { ...fields, function: "add_lead", duplicate_check: duplicates, custom_fields: "Y", list_exists_check: "Y" });
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const added = lines.find((line) => /^SUCCESS: add_lead LEAD HAS BEEN ADDED/i.test(line));
  if (added) {
    // The live dialer does not always answer as the document says: on 10 Dec 2026 the fourth
    // cell was the time zone (-8), not the lead ID. So the ID is taken from wherever it is: the
    // custom fields line (phone|lead id|list), else the fourth cell when it is a number, else the
    // one whole number in the line that is neither the phone nor the list.
    const cells = added.slice(added.indexOf(" - ") + 3).split("|").map((cell) => cell.trim());
    const whole = (cell: string | undefined) => (cell && /^\d+$/.test(cell) ? cell : null);
    const custom = lines.find((line) => /CUSTOM FIELDS VALUES ADDED/i.test(line));
    const fromCustom = custom ? custom.slice(custom.indexOf(" - ") + 3).split("|").map((cell) => cell.trim()) : [];
    const others = cells.slice(1).filter((cell) => whole(cell) && cell !== fields.list_id && cell !== fields.phone_number);
    const leadId = (fromCustom[2] === fields.list_id ? whole(fromCustom[1]) : null) ?? whole(cells[3]) ?? (others.length > 0 ? others[others.length - 1]! : null);
    const missed = lines.find((line) => /CUSTOM FIELDS NOT ADDED/i.test(line));
    if (!leadId) return { result: "added", leadId: null, note: `Added, but its lead ID could not be read from VICIdial's answer: "${added.slice(0, 200)}"` };
    return { result: "added", leadId, note: missed ? "Added, but VICIdial did not store the custom fields." : null };
  }
  const error = lines.find((line) => /^ERROR/i.test(line));
  if (!error) throw new ViciError("VICIdial sent an answer this app does not know.");
  const reason = error.split(" - ")[0]!.replace(/^ERROR:\s*(add_lead)?\s*/i, "").slice(0, 160);
  if (/DUPLICATE/i.test(error)) {
    const cells = (error.split(" - ")[1] ?? "").split("|");
    return { result: "duplicate", leadId: cells[2]?.trim() || null, note: cells[1] ? `Already in VICIdial list ${cells[1].trim()}` : "Already in VICIdial" };
  }
  if (REFUSED.test(error) || /LIST ID|NO FUNCTION/i.test(error)) throw new ViciError(`VICIdial refused to add leads: ${reason}.`);
  return { result: "refused", leadId: null, note: reason };
}

// size: how wide the box is on the agent's screen. max: how many characters the field keeps.
export type ViciNewField = { listId: string; label: string; name: string; size: number; max: number; rank: number };

// Adds one custom field to a list, through update_list (NON-AGENT_API document updated
// 2026-11-02; custom_fields_add exists since 2021). The user needs user level 8, "modify lists"
// and the "Custom Fields Modify" option. Answers seen in the document:
//   NOTICE: update_list ADD CUSTOM FIELD COMMAND SENT - 6666|1101|new_field|TEXT|SUCCESS: Field added|
//   NOTICE: update_list ADD CUSTOM FIELD COMMAND SENT - 6666|1101|new_field|TEXT|ERROR: Field not added|
//   NOTICE: update_list USER DOES NOT HAVE PERMISSION TO MODIFY CUSTOM FIELDS, THIS IS AN OPTIONAL FIELD - ...
//   NOTICE: update_list REQUIRED CUSTOM FIELDS VARIABLES ARE MISSING, FIELD NOT ADDED, ...
//   ERROR: update_list USER DOES NOT HAVE PERMISSION TO UPDATE LISTS - 6666
//   ERROR: update_list NOT AN ALLOWED LIST ID - 98762
// Anything but a clear "Field added" is thrown, so no lead is sent to a list that cannot hold
// its values.
export async function viciAddListCustomField(fetchImpl: FetchLike, api: ViciApi, field: ViciNewField): Promise<void> {
  const text = await call(fetchImpl, api, {
    function: "update_list",
    list_id: field.listId,
    custom_fields_add: "Y",
    field_label: field.label,
    field_name: field.name,
    field_size: String(field.size),
    // Without this VICIdial makes the field one character long and keeps only the first letter of
    // every value (found on 9 Dec 2026, on the first list the app set up).
    field_max: String(field.max),
    field_type: "TEXT",
    field_rank: String(field.rank),
  });
  if (/SUCCESS: Field added/i.test(text)) return;
  const what = `the custom field "${field.label}" to list ${field.listId}`;
  if (/PERMISSION TO MODIFY CUSTOM FIELDS/i.test(text)) {
    throw new ViciError(`VICIdial would not add ${what}: the API user does not have the "Custom Fields Modify" option. Turn it on for that user in VICIdial (Users > Modify User), or add the field to the list by hand, then load again.`);
  }
  if (/PERMISSION TO UPDATE LISTS/i.test(text)) {
    throw new ViciError(`VICIdial would not add ${what}: the API user does not have "modify lists" enabled. Turn it on for that user in VICIdial, or add the field to the list by hand, then load again.`);
  }
  const line = text.split(/\r?\n/).find((entry) => /ERROR|NOTICE/i.test(entry)) ?? text;
  throw new ViciError(`VICIdial did not add ${what}: ${line.split(" - ")[0]!.replace(/^(ERROR|NOTICE):\s*(update_list)?\s*/i, "").slice(0, 160)}. Add it by hand in VICIdial, then load again.`);
}

export async function viciLeadSearch(fetchImpl: FetchLike, api: ViciApi, phone: string): Promise<{ found: boolean; leadIds: string[] }> {
  const text = await call(fetchImpl, api, { function: "lead_search", phone_number: phone, header: "YES", records: "10" });
  if (/^ERROR: lead_search NO MATCHES FOUND/i.test(text)) return { found: false, leadIds: [] };
  if (/^ERROR/i.test(text)) throw refusal(text);
  const lines = text.split(/\r?\n/).filter((line) => line && !/^search_key\|/i.test(line));
  const cells = (lines[0] ?? "").split("|");
  const count = Number(cells[1]);
  if (lines.length === 0 || !Number.isFinite(count)) throw new ViciError("VICIdial sent an answer this app does not know.");
  const leadIds = (cells[2] ?? "").split(/[^0-9]+/).filter(Boolean);
  return { found: count > 0, leadIds };
}

// The list a VICIdial lead is in. Null when VICIdial no longer has that lead.
export async function viciLeadList(fetchImpl: FetchLike, api: ViciApi, leadId: string): Promise<string | null> {
  const text = await call(fetchImpl, api, { function: "lead_field_info", lead_id: leadId, field_name: "list_id" });
  if (/^\d+$/.test(text)) return text;
  if (/^ERROR/i.test(text) && REFUSED.test(text)) throw refusal(text);
  if (/^ERROR/i.test(text)) return null;
  throw new ViciError("VICIdial sent an answer this app does not know.");
}

// A list's name and campaign. Null when the list does not exist.
export async function viciListInfo(fetchImpl: FetchLike, api: ViciApi, listId: string): Promise<{ name: string; campaignId: string | null } | null> {
  const text = await call(fetchImpl, api, { function: "list_info", list_id: listId, header: "NO" });
  if (/^ERROR/i.test(text) && REFUSED.test(text)) throw refusal(text);
  if (/^ERROR/i.test(text)) return null;
  const cells = text.split(/\r?\n/)[0]!.split("|");
  if (cells[0] !== listId || !cells[1]) throw new ViciError("VICIdial sent an answer this app does not know.");
  return { name: cells[1].trim(), campaignId: cells[2]?.trim() || null };
}

// Sets how many characters a custom field of a list keeps, through update_list with
// custom_fields_update (only field_label is required; what is not named is left as it is).
//   NOTICE: update_list UPDATE CUSTOM FIELD COMMAND SENT - 6666|1101|new_field|TEXT|SUCCESS: Field updated|
//   NOTICE: update_list UPDATE CUSTOM FIELD COMMAND SENT - 6666|1101|new_field|TEXT|ERROR: Field not updated|
export async function viciWidenListCustomField(fetchImpl: FetchLike, api: ViciApi, field: { listId: string; label: string; max: number }): Promise<void> {
  const text = await call(fetchImpl, api, { function: "update_list", list_id: field.listId, custom_fields_update: "Y", field_label: field.label, field_max: String(field.max) });
  if (/SUCCESS: Field updated/i.test(text)) return;
  const what = `the custom field "${field.label}" of list ${field.listId}`;
  if (/PERMISSION TO MODIFY CUSTOM FIELDS/i.test(text)) {
    throw new ViciError(`VICIdial would not widen ${what}: the API user does not have the "Custom Fields Modify" option. Turn it on for that user in VICIdial (Users > Modify User), or set the field's max length by hand.`);
  }
  if (/PERMISSION TO UPDATE LISTS/i.test(text)) throw new ViciError(`VICIdial would not widen ${what}: the API user does not have "modify lists" enabled.`);
  const line = text.split(/\r?\n/).find((entry) => /ERROR|NOTICE/i.test(entry)) ?? text;
  throw new ViciError(`VICIdial did not widen ${what}: ${line.split(" - ")[0]!.replace(/^(ERROR|NOTICE):\s*(update_list)?\s*/i, "").slice(0, 160)}. Set its max length by hand in VICIdial, then try again.`);
}

// Changes fields of a lead VICIdial already has, found by its VICIdial lead ID. Never adds a
// How many times a lead was called. Null when VICIdial no longer has that lead.
export async function viciLeadCalls(fetchImpl: FetchLike, api: ViciApi, leadId: string): Promise<number | null> {
  if (!/^\d+$/.test(leadId)) return null;
  const text = (await call(fetchImpl, api, { function: "lead_field_info", lead_id: leadId, field_name: "called_count" })).trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (/^ERROR/i.test(text) && REFUSED.test(text)) throw refusal(text);
  if (/^ERROR/i.test(text)) return null;
  throw new ViciError("VICIdial sent an answer this app does not know.");
}

// lead, so call history and dispositions stay with the lead. Answers seen in the document:
//   SUCCESS: update_lead LEAD HAS BEEN UPDATED - 6666|193716
//   NOTICE: update_lead CUSTOM FIELDS VALUES UPDATED - 7275551111|1234|101
//   NOTICE: update_lead CUSTOM FIELDS NOT UPDATED, NO CUSTOM FIELDS DEFINED FOR THIS LIST - ...
//   ERROR: update_lead NO MATCHES FOUND IN THE SYSTEM - 6666|||
//   ERROR: update_lead USER DOES NOT HAVE PERMISSION TO UPDATE LEADS IN THE SYSTEM - 6666|0
// byPhone: when VICIdial has no lead with that ID any more (the list was emptied and loaded again,
// say, which gives every lead a new ID), the lead is looked for by its phone number, in that list
// only. Still never adds a lead.
export async function viciUpdateLead(
  fetchImpl: FetchLike,
  api: ViciApi,
  leadId: string,
  fields: Record<string, string>,
  byPhone?: { phone: string; listId: string },
): Promise<{ updated: boolean; note: string | null; leadId: string }> {
  // Only a whole number is a lead ID. Until 10 Dec 2026 the app kept the time zone ("-8") as the
  // ID of every lead it added; VICIdial reads that as lead 8 and writes onto that lead. Such an
  // ID is never sent: the lead is looked for by its phone number.
  const first = /^\d+$/.test(leadId)
    ? await viciUpdateOnce(fetchImpl, api, fields, { lead_id: leadId, search_method: "LEAD_ID" })
    : { updated: false, missing: true, note: "The lead ID this app kept is not a VICIdial lead ID." };
  if (first.updated || !first.missing || !byPhone) return { updated: first.updated, note: first.note, leadId };
  const second = await viciUpdateOnce(fetchImpl, api, fields, { phone_number: byPhone.phone, search_method: "PHONE_NUMBER", search_location: "LIST", list_id: byPhone.listId });
  // The lead it found by phone has another ID; the caller reads the lead back under that one.
  if (second.updated) return { updated: true, note: null, leadId: second.leadId ?? leadId };
  return { leadId, updated: false, note: second.missing ? `Not in VICIdial list ${byPhone.listId} any more: no lead with this ID, and none with this phone number.` : second.note };
}

async function viciUpdateOnce(fetchImpl: FetchLike, api: ViciApi, fields: Record<string, string>, find: Record<string, string>): Promise<{ updated: boolean; missing: boolean; note: string | null; leadId?: string | null }> {
  const text = await call(fetchImpl, api, { ...fields, ...find, function: "update_lead", insert_if_not_found: "N", custom_fields: "Y" });
  const lines = text.split(/\r?\n/);
  if (lines.some((line) => /CUSTOM FIELDS VALUES UPDATED/i.test(line))) {
    const done = lines.find((line) => /LEAD HAS BEEN UPDATED/i.test(line));
    const id = (done?.split(" - ")[1] ?? "").split("|")[1]?.trim();
    return { updated: true, missing: false, note: null, leadId: id && /^\d+$/.test(id) ? id : null };
  }
  const said = (line: string) => line.split(" - ")[0]!.replace(/^(ERROR|NOTICE|SUCCESS):\s*(update_lead)?\s*/i, "").slice(0, 160);
  const error = lines.find((line) => /^ERROR/i.test(line));
  if (lines.some((line) => /NO MATCHES FOUND/i.test(line))) return { updated: false, missing: true, note: "VICIdial no longer has a lead with this ID." };
  if (error && (REFUSED.test(error) || /NO FUNCTION/i.test(error))) {
    throw new ViciError(`VICIdial refused to update leads: ${said(error)}. The API user needs "modify leads" turned on in VICIdial (Users > Modify User).`);
  }
  const notice = lines.find((line) => /CUSTOM FIELDS NOT UPDATED/i.test(line)) ?? error ?? lines[0] ?? "";
  return { updated: false, missing: false, note: said(notice) || "VICIdial gave no answer." };
}

// Reads one custom field of a lead back, through lead_field_info, which prints only the value.
// "VALUES UPDATED" from update_lead does not prove the value was kept whole: on 9 Dec 2026 it was
// said for 5,616 leads whose fields still held one letter. Null: VICIdial has no such lead or field.
//   ERROR: lead_field_info LEAD NOT FOUND - 6666||
//   ERROR: lead_field_info LEAD FIELD NOT FOUND - 6666||
//   ERROR: lead_field_info USER DOES NOT HAVE PERMISSION TO GET LEAD INFO - 6666|0
export async function viciLeadField(fetchImpl: FetchLike, api: ViciApi, leadId: string, field: string): Promise<string | null> {
  if (!/^\d+$/.test(leadId)) return null;
  const text = await call(fetchImpl, api, { function: "lead_field_info", lead_id: leadId, field_name: field, custom_fields: "Y" });
  if (!/^ERROR: lead_field_info/i.test(text)) return text;
  if (/NOT FOUND/i.test(text)) return null;
  const reason = text.split(" - ")[0]!.replace(/^ERROR:\s*(lead_field_info)?\s*/i, "").slice(0, 160);
  throw new ViciError(`VICIdial would not let the app read a lead back to check it: ${reason}. The API user needs "modify leads" and user level 7 or higher.`);
}
