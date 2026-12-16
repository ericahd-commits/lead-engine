import { logAudit, type Actor } from "./audit.js";
import { many, one, type Db } from "./db/db.js";
import { snapshotHash } from "./gate.js";
import { loadSettings, saveSettings } from "./settings.js";

// The lead filters, from Alonso's review of EricahTestList2 (confirmed by Ericah on 16 Dec 2026).
// In this order:
//   1. A lead that mentions holistic or Reiki, in its name, its category or its website, is never
//      worked. That comes first, even for a brand that was approved.
//   2. A lead of a known franchise or corporate brand is held until an admin approves the brand.
// A held lead has the status "rejected" with filter_hold saying which rule holds it, so it is not
// looked up in VICIdial, not enriched and not exported. It is listed on the Not eligible page.
// The rules run right after an import, before anything is paid for, and again once enrichment has
// brought Google's own category and website. Changing a rule re-sorts every lead, both ways.

export class FilterError extends Error {}

type User = { id: number; email: string };

export const KINDS = [
  ["franchise", "Franchise"],
  ["corporate", "Corporate"],
  ["review", "Review brand, treated as corporate"],
] as const;
export type Kind = (typeof KINDS)[number][0];

export const DECISIONS = [
  ["undecided", "Waiting for a decision"],
  ["approved", "Approved, work its leads"],
  ["never", "Not wanted"],
] as const;
export type BrandDecision = (typeof DECISIONS)[number][0];

export type Brand = { id: number; name: string; kind: Kind; names: string; sites: string; decision: BrandDecision };

export type FilterLead = {
  names: (string | null | undefined)[];
  categories: (string | null | undefined)[];
  // Website addresses or hosts.
  sites: (string | null | undefined)[];
};

const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

/** A name as the brands are compared: lower case, no accents or punctuation, "&" and "+" as "and". */
export function plainName(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'’‘`´]/g, "")
    .toLowerCase()
    .replace(/[&+]/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** The host of a website address: "https://www.mygym.com/torrance" is "mygym.com". */
export function hostOf(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "").replace(/[/?#:\s].*$/, "").replace(/\.$/, "");
}

/** The brand a lead belongs to, by its name or by the brand's own website. Null: none of them. */
export function brandOf(brands: Brand[], lead: FilterLead): Brand | null {
  const names = lead.names.map(plainName).filter(Boolean);
  const hosts = lead.sites.map(hostOf).filter(Boolean);
  for (const brand of brands) {
    for (const line of lines(brand.names)) {
      const wanted = plainName(line);
      if (!wanted) continue;
      if (names.some((name) => (line.startsWith("=") ? name === wanted : ` ${name} `.includes(` ${wanted} `)))) return brand;
    }
    if (lines(brand.sites).map(hostOf).some((site) => site && hosts.some((host) => host === site || host.endsWith(`.${site}`)))) return brand;
  }
  return null;
}

/** Where a lead mentions one of the blocked words. Null: nowhere. */
export function blockedWordIn(words: string[], lead: FilterLead): { word: string; where: "name" | "category" | "website"; text: string } | null {
  const places = [
    ["name", lead.names],
    ["category", lead.categories],
    ["website", lead.sites],
  ] as const;
  for (const [where, texts] of places) {
    for (const text of texts) {
      const word = text ? words.find((item) => text.toLowerCase().includes(item.toLowerCase())) : undefined;
      if (word) return { word, where, text: text!.trim() };
    }
  }
  return null;
}

export async function loadBrands(db: Db): Promise<Brand[]> {
  return await many<Brand>(db, "SELECT id, name, kind, names, sites, decision FROM brands ORDER BY id");
}

export type FilterResult = { word: number; brand: number; released: number };

type Row = {
  id: number;
  status: string;
  filter_hold: string | null;
  filter_brand: number | null;
  filter_ok: boolean;
  status_reason: string | null;
  business_name: string | null;
  category: string | null;
  website: string | null;
  website_domain: string | null;
  g_title: string | null;
  g_category: string | null;
  g_website: string | null;
  key: string;
};

/**
 * Judges every lead that can still move by the rules as they are now, and holds or releases it.
 * Cheap to call often: a lead already judged by these rules is skipped, until enrichment adds to
 * what is known of it. Left alone: a lead in an enrichment run that has not finished (judged when
 * it has), and one that VICIdial already has or that is being loaded at this moment.
 */
export async function applyFilters(db: Db, options: { runId?: number; by?: Actor } = {}): Promise<FilterResult> {
  const brands = await loadBrands(db);
  const words = (await loadSettings(db)).blockedWords;
  const rules = snapshotHash({ words, brands }).slice(0, 16);
  const rows = await many<Row>(
    db,
    `SELECT x.* FROM (
       SELECT l.id, l.run_id, l.status, l.filter_hold, l.filter_brand, l.filter_ok, l.filter_key, l.status_reason, l.business_name, l.category, l.website, l.website_domain,
              e.google_json->>'title' AS g_title, e.google_json->>'category' AS g_category, e.google_json->>'website' AS g_website,
              $1::text || CASE WHEN e.lead_id IS NULL THEN '' ELSE ':enriched' END AS key
         FROM leads l LEFT JOIN lead_enrichment e ON e.lead_id = l.id
        WHERE l.status IN ('in_review', 'approved') OR (l.status = 'rejected' AND l.filter_hold IS NOT NULL)) x
      WHERE ($2::int IS NULL OR x.run_id = $2::int)
        AND (x.filter_key IS DISTINCT FROM x.key OR (x.status <> 'rejected' AND x.filter_hold IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM enrich_run_leads p JOIN enrich_runs r ON r.id = p.run_id WHERE p.lead_id = x.id AND r.status IN ('awaiting_approval', 'approved', 'running'))
        AND NOT EXISTS (SELECT 1 FROM export_batch_leads b JOIN export_batches o ON o.id = b.batch_id WHERE b.lead_id = x.id AND (o.status = 'running' OR b.vici_result IS NOT NULL))
      ORDER BY x.id`,
    [rules, options.runId ?? null],
  );
  const result: FilterResult = { word: 0, brand: 0, released: 0 };
  if (rows.length === 0) return result;

  const held: number[] = [];
  const released: number[] = [];
  const changes = rows.map((row) => {
    const lead: FilterLead = { names: [row.business_name, row.g_title], categories: [row.category, row.g_category], sites: [row.website, row.website_domain, row.g_website] };
    const word = blockedWordIn(words, lead);
    const brand = word || row.filter_ok ? null : brandOf(brands, lead);
    const hold = word ? "word" : brand && brand.decision !== "approved" ? "brand" : null;
    const was = row.status === "rejected" ? row.filter_hold : null;
    if (hold && hold !== was) {
      result[hold] += 1;
      held.push(row.id);
    }
    if (!hold && was) {
      result.released += 1;
      released.push(row.id);
    }
    return {
      id: row.id,
      was: row.status,
      status: hold ? "rejected" : was ? "in_review" : row.status,
      hold,
      brand: hold === "brand" ? brand!.id : null,
      reason: word
        ? `Mentions "${word.word}" in its ${word.where}${word.where === "name" ? "" : ` (${word.text.slice(0, 120)})`}.`
        : hold
          ? brand!.decision === "never"
            ? `Brand that is not wanted: ${brand!.name}.`
            : `Franchise or corporate brand: ${brand!.name}. Held until an admin approves the brand.`
          : was
            ? null
            : row.status_reason,
      key: row.key,
    };
  });
  for (let at = 0; at < changes.length; at += 1000) {
    // "was" guards against a lead that moved on (found in VICIdial, exported) since it was read.
    await db.query(
      `UPDATE leads l SET status = x.status, status_reason = x.reason, filter_hold = x.hold, filter_brand = x.brand, filter_key = x.key,
              updated_at = CASE WHEN l.status = x.status AND l.filter_hold IS NOT DISTINCT FROM x.hold THEN l.updated_at ELSE now() END
         FROM jsonb_to_recordset($1::jsonb) AS x(id int, was text, status text, reason text, hold text, brand int, key text)
        WHERE l.id = x.id AND l.status = x.was`,
      [JSON.stringify(changes.slice(at, at + 1000))],
    );
  }
  if (held.length + released.length > 0) await logAudit(db, options.by ?? ("system" as Actor), "filters.applied", options.runId ? `run:${options.runId}` : null, { ...result, held, releasedLeads: released });
  return result;
}

/** How many leads each brand holds now, by brand id, and how many a blocked word holds. */
export async function heldCounts(db: Db): Promise<{ brands: Map<number, number>; words: number }> {
  const rows = await many<{ hold: string; brand: number | null; n: number }>(
    db,
    "SELECT filter_hold AS hold, filter_brand AS brand, count(*)::int AS n FROM leads WHERE status = 'rejected' AND filter_hold IS NOT NULL GROUP BY 1, 2",
  );
  return {
    brands: new Map(rows.filter((row) => row.hold === "brand" && row.brand !== null).map((row) => [row.brand!, row.n])),
    words: rows.filter((row) => row.hold === "word").reduce((sum, row) => sum + row.n, 0),
  };
}

export type FilterState = { passed: number; brand: number; word: number; waiting: number };

/**
 * The filters as the Checks page shows them, for one import or for all. passed: judged and not
 * held. waiting: can still move but was not judged yet. Duplicates and invalid rows are in
 * neither, because the filters never look at them.
 */
export async function filterState(db: Db, runId: number | null = null): Promise<FilterState> {
  const row = await one<FilterState>(
    db,
    `SELECT (count(*) FILTER (WHERE x.filter_key IS NOT NULL AND NOT x.held))::int AS passed,
            (count(*) FILTER (WHERE x.held AND x.filter_hold = 'brand'))::int AS brand,
            (count(*) FILTER (WHERE x.held AND x.filter_hold = 'word'))::int AS word,
            (count(*) FILTER (WHERE x.filter_key IS NULL AND x.status IN ('in_review', 'approved')))::int AS waiting
       FROM (SELECT l.status, l.filter_key, l.filter_hold, (l.status = 'rejected' AND l.filter_hold IS NOT NULL) AS held
               FROM leads l WHERE $1::int IS NULL OR l.run_id = $1::int) x`,
    [runId],
  );
  return row ?? { passed: 0, brand: 0, word: 0, waiting: 0 };
}

const isKind = (value: string): value is Kind => KINDS.some(([key]) => key === value);
const isDecision = (value: string): value is BrandDecision => DECISIONS.some(([key]) => key === value);

function cleanBrand(input: { name: string; kind: string; names: string; sites: string }) {
  const name = input.name.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!name) throw new FilterError("Give the brand a name.");
  if (!isKind(input.kind)) throw new FilterError("Choose what kind of brand it is.");
  const names = lines(input.names).map((line) => line.slice(0, 120));
  const short = names.find((line) => plainName(line).length < 3);
  if (short !== undefined) throw new FilterError(`"${short}" is too short to look for: it would catch businesses that are not this brand.`);
  const sites = lines(input.sites).map(hostOf);
  if (sites.some((site) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site))) throw new FilterError("A website has to look like planetfitness.com, one per line.");
  return { name, kind: input.kind, names: names.join("\n"), sites: [...new Set(sites)].join("\n") };
}

/** A site many unrelated businesses share would hold all of them, so it cannot be a brand's. */
async function refuseSharedSite(db: Db, sites: string): Promise<void> {
  const shared = new Set((await loadSettings(db)).sharedDomains);
  const bad = lines(sites).find((site) => shared.has(site));
  if (bad) throw new FilterError(`${bad} is used by many unrelated businesses, so it cannot stand for one brand.`);
}

export async function addBrand(db: Db, input: { user: User; name: string; kind: string; names: string; sites: string }): Promise<FilterResult> {
  // With nothing else given, the brand's own name is what is looked for.
  const brand = cleanBrand({ ...input, names: input.names.trim() || (input.sites.trim() ? "" : input.name) });
  await refuseSharedSite(db, brand.sites);
  return await db.tx(async (tx) => {
    if (await one(tx, "SELECT 1 FROM brands WHERE lower(name) = lower($1)", [brand.name])) throw new FilterError(`${brand.name} is already on the list.`);
    const row = await one<{ id: number }>(tx, "INSERT INTO brands (name, kind, names, sites, updated_by) VALUES ($1, $2, $3, $4, $5) RETURNING id", [brand.name, brand.kind, brand.names, brand.sites, input.user.id]);
    await logAudit(tx, input.user, "filters.brand_added", `brand:${row!.id}`, brand);
    return await applyFilters(tx, { by: input.user });
  });
}

export async function saveBrand(db: Db, input: { user: User; id: number; decision: string; kind: string; names: string; sites: string }): Promise<{ name: string; result: FilterResult }> {
  if (!isDecision(input.decision)) throw new FilterError("Choose a decision for the brand.");
  return await db.tx(async (tx) => {
    const now = await one<Brand>(tx, "SELECT id, name, kind, names, sites, decision FROM brands WHERE id = $1 FOR UPDATE", [input.id]);
    if (!now) throw new FilterError("That brand is not on the list any more.");
    const next = cleanBrand({ name: now.name, kind: input.kind, names: input.names, sites: input.sites });
    await refuseSharedSite(tx, next.sites);
    await tx.query("UPDATE brands SET kind = $2, names = $3, sites = $4, decision = $5, updated_by = $6, updated_at = now() WHERE id = $1", [input.id, next.kind, next.names, next.sites, input.decision, input.user.id]);
    await logAudit(tx, input.user, "filters.brand_changed", `brand:${input.id}`, { name: now.name, from: { decision: now.decision, kind: now.kind, names: now.names, sites: now.sites }, to: { decision: input.decision, kind: next.kind, names: next.names, sites: next.sites } });
    return { name: now.name, result: await applyFilters(tx, { by: input.user }) };
  });
}

export async function saveBlockedWords(db: Db, input: { user: User; words: string[] }): Promise<FilterResult> {
  const words = [...new Set(input.words.map((word) => word.trim().toLowerCase()).filter(Boolean))];
  const short = words.find((word) => word.length < 4);
  if (short) throw new FilterError(`"${short}" is too short: it would be found inside other words.`);
  return await db.tx(async (tx) => {
    const settings = await loadSettings(tx);
    await saveSettings(tx, { ...settings, blockedWords: words }, input.user.id);
    await logAudit(tx, input.user, "filters.words_changed", null, { from: settings.blockedWords, to: words });
    return await applyFilters(tx, { by: input.user });
  });
}

/** An admin says one held lead is not the brand it was taken for. A blocked word still holds. */
export async function notThisBrand(db: Db, input: { user: User; leadId: number }): Promise<string> {
  return await db.tx(async (tx) => {
    const lead = await one<{ business_name: string | null }>(tx, "UPDATE leads SET filter_ok = true, filter_key = NULL WHERE id = $1 AND status = 'rejected' AND filter_hold = 'brand' RETURNING business_name", [input.leadId]);
    if (!lead) throw new FilterError("That lead is not held for a brand.");
    await logAudit(tx, input.user, "filters.not_this_brand", `lead:${input.leadId}`, {});
    await applyFilters(tx, { by: input.user });
    return lead.business_name ?? `Lead #${input.leadId}`;
  });
}
