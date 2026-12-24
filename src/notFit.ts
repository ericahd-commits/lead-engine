import { many, type Db } from "./db/db.js";
import { NOT_PICKED } from "./enrich.js";
import { groupOf, noGoogleCategory, notAFit } from "./topics.js";

export type ListedLead = {
  id: number;
  business_name: string | null;
  category: string | null;
  google_category: string | null;
  city: string | null;
  region: string | null;
  status: string;
  source_name: string;
  run_id: number;
};

/** The category a lead is listed under here: Google's own when enrichment read one, else the scraped one. */
export const shownCategory = (lead: { category: string | null; google_category: string | null }) => (lead.google_category || lead.category || "").trim();

// ---- Not eligible: every lead that was set aside, by the reason (asked for by Ericah on
// 4 Dec 2026, after the first real load sent 83 of a scrape's 1,000 leads: keep the rest
// organized, they may be useful later). Nothing here changes a lead.

export const REASONS = [
  ["brand", "Franchise or corporate brand"],
  ["word", "Holistic or Reiki"],
  ["vici", "Already in VICIdial"],
  ["dnc", "On a do-not-call list"],
  ["duplicate", "Duplicate"],
  ["close", "Already in Close"],
  ["invalid", "Missing or invalid details"],
  ["reviews", "Too few Google reviews"],
  ["closed", "Permanently closed"],
  ["rejected", "Rejected by a reviewer"],
  ["category", "Fits no industry"],
  ["unpicked", "Category not picked"],
] as const;
export type Reason = (typeof REASONS)[number][0];

export type SetAsideLead = ListedLead & { reason: Reason; detail: string | null; phone: string | null; filter_brand: number | null };

export type NotEligible = {
  leads: SetAsideLead[];
  counts: Record<Reason, number>;
  scrapes: { name: string; runId: number; leads: number }[];
};

function reasonOf(status: string, why: string | null, hold: "brand" | "word" | null): Reason | null {
  if (status === "in_vici") return "vici";
  if (status === "blocked_dnc") return "dnc";
  if (status === "duplicate") return "duplicate";
  if (status === "in_close") return "close";
  if (status === "invalid") return "invalid";
  if (status !== "rejected") return null;
  if (hold) return hold;
  if (/^Fewer than \d+ Google reviews/.test(why ?? "")) return "reviews";
  if (/permanently closed/i.test(why ?? "")) return "closed";
  if ((why ?? "").startsWith(NOT_PICKED)) return "unpicked";
  return "rejected";
}

export async function notEligible(db: Db): Promise<NotEligible> {
  const rows = await many<Omit<SetAsideLead, "reason" | "detail"> & { status_reason: string | null; filter_hold: "brand" | "word" | null; enriched: boolean; outcome: string | null }>(
    db,
    `SELECT l.id, l.business_name, l.category, e.google_json->>'category' AS google_category, l.city, l.region, l.status,
            l.status_reason, l.filter_hold, l.filter_brand, l.phone_e164 AS phone, s.name AS source_name, l.run_id,
            (e.lead_id IS NOT NULL) AS enriched, e.outcome
       FROM leads l JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
       LEFT JOIN lead_enrichment e ON e.lead_id = l.id
      WHERE l.status IN ('in_vici', 'blocked_dnc', 'duplicate', 'in_close', 'invalid', 'rejected', 'in_review', 'approved')
      ORDER BY l.id DESC`,
  );
  const result: NotEligible = { leads: [], counts: Object.fromEntries(REASONS.map(([key]) => [key, 0])) as Record<Reason, number>, scrapes: [] };
  const scrapes = new Map<number, { name: string; runId: number; leads: number }>();
  for (const row of rows) {
    let reason = reasonOf(row.status, row.status_reason, row.filter_hold);
    let detail = row.status_reason;
    // A lead still on its way that fits none of the industries: it is exported in the "Other" batch.
    if (!reason) {
      const lead = { categories: [row.google_category, row.category], name: row.business_name, enriched: row.enriched };
      if (groupOf({ ...lead, source: row.source_name }) !== "other") continue;
      reason = "category";
      // An enriched lead with no Google category is not a fit (24 Dec 2026): say why it has none.
      detail = noGoogleCategory(lead)
        ? row.outcome === "not_found"
          ? "Google did not find this business, so it has no Google category"
          : row.outcome === "mismatch"
            ? "Google returned a different business, so it has no Google category"
            : "Google lists it with no category"
        : (notAFit(lead) ?? "None of the industries the team works");
    }
    result.leads.push({ ...row, reason, detail });
    result.counts[reason] += 1;
    const scrape = scrapes.get(row.run_id) ?? { name: row.source_name, runId: row.run_id, leads: 0 };
    scrape.leads += 1;
    scrapes.set(row.run_id, scrape);
  }
  result.scrapes = [...scrapes.values()].sort((a, b) => b.runId - a.runId);
  return result;
}
