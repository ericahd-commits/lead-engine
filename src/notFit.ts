import { many, type Db } from "./db/db.js";
import { NOT_PICKED } from "./enrich.js";
import { judgeTopic, topicFor } from "./topics.js";

// The leads that do not fit what their scrape was looking for (a gym in a beauty scrape), for the
// "Not a fit" page (asked for by Ericah on 4 Dec 2026: one place to see them). It is the same
// judgement the export makes when it puts such leads into a batch of their own (see topics.ts):
// only scrapes whose name says what they were looking for are judged, by the Google category
// enrichment read, the scraped category, and the business name as a second chance.

export type NotFitLead = {
  id: number;
  business_name: string | null;
  category: string | null;
  google_category: string | null;
  city: string | null;
  region: string | null;
  status: string;
  source_name: string;
  run_id: number;
  // What the scrape was looking for: "beauty".
  label: string;
};

export type NotFit = {
  // Leads of checked scrapes that could be judged, the ones with no category, and the ones that do not fit.
  checked: number;
  unknown: number;
  leads: NotFitLead[];
  categories: { category: string; leads: number }[];
  scrapes: { name: string; runId: number; leads: number }[];
};

// Statuses the automatic checks put a lead in (a duplicate, already in VICIdial, on a DNC list).
// Such a lead goes nowhere anyway, so it is left out unless asked for.
const HELD = ["duplicate", "in_vici", "in_close", "blocked_dnc", "invalid"];

/** The category a lead is listed under here: Google's own when enrichment read one, else the scraped one. */
export const shownCategory = (lead: { category: string | null; google_category: string | null }) => (lead.google_category || lead.category || "").trim();

export async function notFit(db: Db, options: { includeHeld?: boolean } = {}): Promise<NotFit> {
  const rows = await many<Omit<NotFitLead, "label">>(
    db,
    `SELECT l.id, l.business_name, l.category, e.google_json->>'category' AS google_category, l.city, l.region, l.status,
            s.name AS source_name, l.run_id
       FROM leads l JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
       LEFT JOIN lead_enrichment e ON e.lead_id = l.id
      WHERE ($1::boolean OR NOT (l.status = ANY($2::text[])))
      ORDER BY l.id DESC`,
    [Boolean(options.includeHeld), HELD],
  );
  const result: NotFit = { checked: 0, unknown: 0, leads: [], categories: [], scrapes: [] };
  const categories = new Map<string, number>();
  const scrapes = new Map<number, { name: string; runId: number; leads: number }>();
  for (const row of rows) {
    const topic = topicFor(row.source_name);
    if (!topic) continue;
    const verdict = judgeTopic(topic, { categories: [row.google_category, row.category], name: row.business_name });
    if (verdict === "unknown") {
      result.unknown += 1;
      continue;
    }
    result.checked += 1;
    if (verdict !== "off") continue;
    result.leads.push({ ...row, label: topic.label });
    const category = shownCategory(row);
    categories.set(category, (categories.get(category) ?? 0) + 1);
    const scrape = scrapes.get(row.run_id) ?? { name: row.source_name, runId: row.run_id, leads: 0 };
    scrape.leads += 1;
    scrapes.set(row.run_id, scrape);
  }
  result.categories = [...categories].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([category, leads]) => ({ category, leads }));
  result.scrapes = [...scrapes.values()].sort((a, b) => b.leads - a.leads);
  return result;
}

// ---- Not eligible: every lead that was set aside, by the reason (asked for by Ericah on
// 4 Dec 2026, after the first real load sent 83 of a scrape's 1,000 leads: keep the rest
// organized, they may be useful later). Nothing here changes a lead.

export const REASONS = [
  ["vici", "Already in VICIdial"],
  ["dnc", "On a do-not-call list"],
  ["duplicate", "Duplicate"],
  ["close", "Already in Close"],
  ["invalid", "Missing or invalid details"],
  ["reviews", "Too few Google reviews"],
  ["closed", "Permanently closed"],
  ["rejected", "Rejected by a reviewer"],
  ["category", "Category not a fit"],
  ["unpicked", "Category not picked"],
] as const;
export type Reason = (typeof REASONS)[number][0];

export type SetAsideLead = NotFitLead & { reason: Reason; detail: string | null; phone: string | null };

export type NotEligible = {
  leads: SetAsideLead[];
  counts: Record<Reason, number>;
  scrapes: { name: string; runId: number; leads: number }[];
};

function reasonOf(status: string, why: string | null): Reason | null {
  if (status === "in_vici") return "vici";
  if (status === "blocked_dnc") return "dnc";
  if (status === "duplicate") return "duplicate";
  if (status === "in_close") return "close";
  if (status === "invalid") return "invalid";
  if (status !== "rejected") return null;
  if (/^Fewer than \d+ Google reviews/.test(why ?? "")) return "reviews";
  if (/permanently closed/i.test(why ?? "")) return "closed";
  if ((why ?? "").startsWith(NOT_PICKED)) return "unpicked";
  return "rejected";
}

export async function notEligible(db: Db): Promise<NotEligible> {
  const rows = await many<Omit<SetAsideLead, "label" | "reason" | "detail"> & { status_reason: string | null }>(
    db,
    `SELECT l.id, l.business_name, l.category, e.google_json->>'category' AS google_category, l.city, l.region, l.status,
            l.status_reason, l.phone_e164 AS phone, s.name AS source_name, l.run_id
       FROM leads l JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
       LEFT JOIN lead_enrichment e ON e.lead_id = l.id
      WHERE l.status IN ('in_vici', 'blocked_dnc', 'duplicate', 'in_close', 'invalid', 'rejected', 'in_review', 'approved')
      ORDER BY l.id DESC`,
  );
  const result: NotEligible = { leads: [], counts: Object.fromEntries(REASONS.map(([key]) => [key, 0])) as Record<Reason, number>, scrapes: [] };
  const scrapes = new Map<number, { name: string; runId: number; leads: number }>();
  for (const row of rows) {
    const topic = topicFor(row.source_name);
    let reason = reasonOf(row.status, row.status_reason);
    let detail = row.status_reason;
    // A lead still on its way that is not what its scrape looked for: it will be kept out of the main file.
    if (!reason) {
      if (!topic || judgeTopic(topic, { categories: [row.google_category, row.category], name: row.business_name }) !== "off") continue;
      reason = "category";
      detail = `Not ${topic.label} related`;
    }
    result.leads.push({ ...row, label: topic?.label ?? "", reason, detail });
    result.counts[reason] += 1;
    const scrape = scrapes.get(row.run_id) ?? { name: row.source_name, runId: row.run_id, leads: 0 };
    scrape.leads += 1;
    scrapes.set(row.run_id, scrape);
  }
  result.scrapes = [...scrapes.values()].sort((a, b) => b.runId - a.runId);
  return result;
}
