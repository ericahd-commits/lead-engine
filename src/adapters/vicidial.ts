import type { FetchLike } from "./octoparse.js";

// VICIdial's Non-Agent API, read-only. Three functions are used:
//   lead_search      is this phone number in VICIdial, and under which lead ids
//   lead_field_info  which list one of those leads is in
//   list_info        the name of a list
// Checked against the live dialer on 1 Dec 2026 (VICIdial 2.14, API user needs "Modify Leads" to search):
//   GET non_agent_api.php?source=&user=&pass=&function=lead_search&phone_number=4088667387&header=YES&records=10
//     found     -> "search_key|records_found|lead_ids\n4088667387|1|1291199"
//     not found -> "ERROR: lead_search NO MATCHES FOUND IN THE SYSTEM: |user|||4088667387"
//     refused   -> "ERROR: lead_search USER DOES NOT HAVE PERMISSION TO SEARCH FOR LEADS: ..."
//   function=lead_field_info&lead_id=1291199&field_name=list_id -> "400003"
//   function=list_info&list_id=999901 -> "999901|Z-DNC|C005|N||2026-11-19 15:31:45|2099-12-31|0|"
// A lookup takes 0.3 to 0.9 seconds. The user and password travel in the address, as VICIdial
// requires, so the address is never logged or shown.
// Nothing here adds or changes a lead. Loading leads into VICIdial is not built.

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
    if (!response.ok) throw new ViciError(`VICIdial answered with an error (HTTP ${response.status}).`);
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
