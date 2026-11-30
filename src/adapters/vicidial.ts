import type { FetchLike } from "./octoparse.js";

// VICIdial's Non-Agent API, read-only. One function is used: lead_search, by phone number.
// Checked against the live dialer on 1 Dec 2026 (VICIdial 2.14, API user needs "Modify Leads" to search):
//   GET non_agent_api.php?source=&user=&pass=&function=lead_search&phone_number=4088667387&header=YES&records=10
//     found     -> "search_key|records_found|lead_ids\n4088667387|1|1291199"
//     not found -> "ERROR: lead_search NO MATCHES FOUND IN THE SYSTEM: |user|||4088667387"
//     refused   -> "ERROR: lead_search USER DOES NOT HAVE PERMISSION TO SEARCH FOR LEADS: ..."
// A lookup takes about 0.3 seconds. The user and password travel in the address, as VICIdial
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

export async function viciLeadSearch(fetchImpl: FetchLike, api: ViciApi, phone: string): Promise<{ found: boolean; leadIds: string[] }> {
  const query = new URLSearchParams({ source: "leadengine", user: api.user, pass: api.pass, function: "lead_search", phone_number: phone, header: "YES", records: "10" });
  let text: string;
  try {
    const response = await fetchImpl(`${api.url}?${query}`, { method: "GET", signal: AbortSignal.timeout(TIMEOUT_MS) });
    text = (await response.text()).trim();
    if (!response.ok) throw new ViciError(`VICIdial answered with an error (HTTP ${response.status}).`);
  } catch (error) {
    if (error instanceof ViciError) throw error;
    throw new ViciError("VICIdial could not be reached.");
  }
  if (/^ERROR: lead_search NO MATCHES FOUND/i.test(text)) return { found: false, leadIds: [] };
  if (/^ERROR/i.test(text)) {
    // The answer can echo the user name but never the password; cut it short all the same.
    const reason = text.split("|")[0]!.replace(/^ERROR:\s*/i, "").replace(/:\s*$/, "").slice(0, 160);
    throw new ViciError(`VICIdial refused the lookup: ${reason}.`);
  }
  const lines = text.split(/\r?\n/).filter((line) => line && !/^search_key\|/i.test(line));
  const cells = (lines[0] ?? "").split("|");
  const count = Number(cells[1]);
  if (lines.length === 0 || !Number.isFinite(count)) throw new ViciError("VICIdial sent an answer this app does not know.");
  const leadIds = (cells[2] ?? "").split(/[^0-9]+/).filter(Boolean);
  return { found: count > 0, leadIds };
}
