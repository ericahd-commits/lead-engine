import { stringify } from "csv-stringify/sync";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";
import { assertApproved, snapshotHash } from "./gate.js";
import { getDncState, phonesOnDnc } from "./pipeline/dnc.js";
import type { GoogleFacts } from "./enrich.js";
import { splitPhone } from "./pipeline/normalize.js";
import { loadSettings } from "./settings.js";
import { applyFilters, brandOf, loadBrands } from "./filters.js";
import { groupOf, GROUPS, hasCategory, noGoogleCategory, type GroupKey } from "./topics.js";

export class ExportError extends Error {}

type User = { id: number; email: string };

export type BatchRow = {
  id: number;
  name: string;
  target: string;
  target_ref: string | null;
  status: "draft" | "awaiting_approval" | "approved" | "running" | "done" | "failed";
  created_by: number;
  requested_by: number | null;
  approved_by: number | null;
  approved_at: Date | null;
  result_json: Record<string, unknown> | null;
  topic_json: BatchTopic | BatchGroup | null;
  created_at: Date;
};

// How the batch was sorted when it was made (see groupOf in topics.ts).
export type BatchGroup = {
  group: GroupKey;
  groupName: string;
  // Leads with no category anywhere, which went with the industry their scrape was looking for.
  unknown: number;
  // The other batches made from the same leads.
  siblings: { batchId: number; groupName: string; leads: number }[];
  // The categories in this batch, most frequent first.
  categories: { category: string; leads: number }[];
};

// Batches from before 16 Dec 2026: one main batch, and one of the leads that did not fit the scrape.
export type BatchTopic = {
  label: string;
  // True for the batch that holds the leads that are NOT that kind of business.
  offTopic: boolean;
  // Leads of this batch that were judged, and the ones with no category that could not be.
  checked: number;
  unknown: number;
  // On the main batch: how many leads were moved out, and where to. On the other: where from.
  moved: number;
  otherBatchId: number | null;
  // The categories of the leads that were moved out, most frequent first.
  categories: { category: string; leads: number }[];
};

export type BatchLead = {
  id: number;
  business_name: string | null;
  phone_e164: string | null;
  place_id?: string | null;
  website: string | null;
  website_domain: string | null;
  email: string | null;
  owner_name: string | null;
  address: string | null;
  city: string | null;
  region: string | null;
  postal_code: string | null;
  country: string | null;
  category: string | null;
  status: string;
  status_reason?: string | null;
  dnc_checked_at: Date | null;
  source_name: string;
  // Filled when an enrichment run looked the lead up.
  enrich_outcome?: string | null;
  business_email?: string | null;
  instagram?: string | null;
  facebook?: string | null;
  rating?: number | null;
  reviews_count?: number | null;
  permanently_closed?: boolean | null;
  contact_name?: string | null;
  contact_title?: string | null;
  contact_email?: string | null;
  contact_linkedin?: string | null;
  google_json?: GoogleFacts | null;
};

export async function getBatch(db: Db, batchId: number): Promise<BatchRow> {
  const batch = await one<BatchRow>(db, "SELECT * FROM export_batches WHERE id = $1", [batchId]);
  if (!batch) throw new ExportError("That export batch does not exist.");
  return batch;
}

export async function getBatchLeads(db: Db, batchId: number): Promise<BatchLead[]> {
  return await many<BatchLead>(
    db,
    `SELECT l.id, l.business_name, l.phone_e164, l.place_id, l.website, l.website_domain, l.email, l.owner_name, l.address,
            l.city, l.region, l.postal_code, l.country, l.category, l.status, l.status_reason, l.dnc_checked_at, s.name AS source_name,
            e.outcome AS enrich_outcome, e.business_email, e.instagram, e.facebook, e.rating, e.reviews_count,
            e.permanently_closed, e.contact_name, e.contact_title, e.contact_email, e.contact_linkedin, e.google_json
     FROM export_batch_leads b
     JOIN leads l ON l.id = b.lead_id
     JOIN runs r ON r.id = l.run_id
     JOIN sources s ON s.id = r.source_id
     LEFT JOIN lead_enrichment e ON e.lead_id = l.id
     WHERE b.batch_id = $1 ORDER BY l.id`,
    [batchId],
  );
}

export type WaitingScrape = { runId: number; name: string; leads: number };

// Approved leads that are in no batch yet, by the scrape (import) they came from. A batch made
// from one scrape never shares a file with another (asked for on 8 Dec 2026, so that a wellness
// scrape and a fitness scrape stay apart). waitingByIndustry is the other way to make batches.
export async function waitingByScrape(db: Db): Promise<WaitingScrape[]> {
  return await many<WaitingScrape>(
    db,
    `SELECT l.run_id AS "runId", regexp_replace(s.name, '^Octoparse: ', '') AS name, count(*)::int AS leads
       FROM leads l JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
      WHERE l.status = 'approved'
        AND NOT EXISTS (SELECT 1 FROM export_batch_leads b JOIN export_batches e ON e.id = b.batch_id WHERE b.lead_id = l.id AND e.status <> 'failed')
      GROUP BY l.run_id, s.name ORDER BY l.run_id DESC`,
  );
}

export type MadeBatch = { batchId: number; group: GroupKey | null; groupName: string; leadCount: number; draft: boolean };

type WaitingLead = {
  id: number;
  run_id: number;
  business_name: string | null;
  category: string | null;
  website: string | null;
  website_domain: string | null;
  filter_ok: boolean;
  google_category: string | null;
  google_website: string | null;
  google_title: string | null;
  source_name: string;
  // An enrichment run looked the lead up (whatever it found).
  enriched: boolean;
};

// Approved leads in no batch yet (a failed batch does not count), sorted into the industry each
// would be exported in. With the industry split switched off in Settings there is one group, null.
async function waitingGroups(db: Db, only: { runId?: number | null; enrichRunId?: number | null } = {}): Promise<{ split: boolean; groups: Map<GroupKey | null, WaitingLead[]> }> {
  const leads = await many<WaitingLead>(
    db,
    `SELECT l.id, l.run_id, l.business_name, l.category, l.website, l.website_domain, l.filter_ok, s.name AS source_name,
            e.google_json->>'category' AS google_category, e.google_json->>'website' AS google_website, e.google_json->>'title' AS google_title,
            (e.lead_id IS NOT NULL) AS enriched
       FROM leads l JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
       LEFT JOIN lead_enrichment e ON e.lead_id = l.id
     WHERE l.status = 'approved'
       AND ($1::int IS NULL OR l.run_id = $1::int)
       AND ($2::int IS NULL OR EXISTS (SELECT 1 FROM enrich_run_leads x WHERE x.run_id = $2::int AND x.lead_id = l.id))
       AND NOT EXISTS (
         SELECT 1 FROM export_batch_leads b JOIN export_batches o ON o.id = b.batch_id
         WHERE b.lead_id = l.id AND o.status <> 'failed')
     ORDER BY l.id`,
    [only.runId ?? null, only.enrichRunId ?? null],
  );
  const split = (await loadSettings(db)).categoryCheck;
  const brands = split ? await loadBrands(db) : [];
  const groups = new Map<GroupKey | null, WaitingLead[]>();
  for (const lead of leads) {
    const brand = split && !lead.filter_ok && brandOf(brands, { names: [lead.business_name, lead.google_title], categories: [], sites: [lead.website, lead.website_domain, lead.google_website] });
    const key = !split ? null : brand ? "brand" : groupOf({ categories: [lead.google_category, lead.category], name: lead.business_name, source: lead.source_name, enriched: lead.enriched });
    groups.set(key, [...(groups.get(key) ?? []), lead]);
  }
  return { split, groups };
}

export type WaitingIndustry = {
  group: GroupKey;
  name: string;
  leads: number;
  scrapes: string[];
  // What is in it, by the category each lead was sorted by (Google's own when enrichment read
  // one), most frequent first, so it can be looked over before a batch is made (24 Dec 2026).
  categories: { category: string; leads: number }[];
};

// What the category list says for an enriched lead Google gave no category for.
export const NO_GOOGLE_CATEGORY_ROW = "No Google category after enrichment";

// The categories of some leads, most frequent first. "" is a lead that was never enriched and has
// no category anywhere. An enriched lead is listed by Google's category alone.
function categoryCounts(leads: { google_category: string | null; category: string | null; enriched: boolean }[]): { category: string; leads: number }[] {
  const counts = new Map<string, number>();
  for (const lead of leads) {
    const sorted = { categories: [lead.google_category, lead.category], name: null, enriched: lead.enriched };
    const category = noGoogleCategory(sorted) ? NO_GOOGLE_CATEGORY_ROW : (lead.google_category || lead.category || "").trim();
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  return [...counts].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([category, count]) => ({ category, leads: count }));
}

// The same waiting leads by industry, whatever scrape they came from, and the scrapes each
// industry's leads are from (newest first). One batch can then take a whole industry (asked on
// 22 Dec 2026: seven scrapes of gyms were seven batches, approvals and VICIdial loads). Industries
// still never share a file. Empty when the industry split is switched off.
export async function waitingByIndustry(db: Db): Promise<WaitingIndustry[]> {
  const { split, groups } = await waitingGroups(db);
  if (!split) return [];
  return GROUPS.flatMap((group) => {
    const members = groups.get(group.key);
    if (!members) return [];
    const scrapes = new Map<number, string>();
    for (const lead of members) scrapes.set(lead.run_id, lead.source_name.replace(/^Octoparse: /, ""));
    return [{ group: group.key, name: group.name, leads: members.length, scrapes: [...scrapes].sort((a, b) => b[0] - a[0]).map(([, name]) => name), categories: categoryCounts(members) }];
  });
}

// Puts every approved lead that is not already in another batch into new draft batches, one for
// each industry found (Alonso's VICIdial lists, 16 Dec 2026), so each can be loaded into its own
// list. With runId, only the leads of that scrape; with enrichRunId, only the leads of that
// enrichment run. Switched off in Settings (categoryCheck), everything goes into one batch.
// With group, one batch of that industry alone, named exactly as given: with no runId that is
// the industry's leads of every scrape together.
// draft: leads that fit no industry. Their batch is not sent for approval by itself.
export async function createBatch(
  db: Db,
  input: { user: User; name: string; targetRef: string | null; runId: number | null; enrichRunId?: number | null; group?: GroupKey | null },
): Promise<{ batchId: number; leadCount: number; batches: MadeBatch[] }> {
  const name = input.name.replace(/\s+/g, " ").trim();
  if (!name) throw new ExportError("Give the batch a name.");

  return await db.tx(async (tx) => {
    // A lead approved before a rule was made or changed does not get through.
    await applyFilters(tx);
    const { split, groups } = await waitingGroups(tx, { runId: input.runId, enrichRunId: input.enrichRunId });
    if (groups.size === 0) throw new ExportError("There are no approved leads waiting to be exported.");
    if (input.group && !split) throw new ExportError("Batches are not split by industry (see Settings), so there is no batch of one industry to make.");
    if (input.group && !groups.has(input.group)) throw new ExportError("No approved leads of that industry are waiting to be exported.");

    const batches: MadeBatch[] = [];
    const every: { key: GroupKey | null; name: string }[] = split ? GROUPS : [{ key: null, name: "" }];
    const order = input.group ? every.filter((group) => group.key === input.group) : every;
    for (const group of order) {
      const members = groups.get(group.key);
      if (!members) continue;
      const batch = await one<{ id: number }>(
        tx,
        `INSERT INTO export_batches (name, target, target_ref, status, created_by)
         VALUES ($1, 'csv', $2, 'draft', $3) RETURNING id`,
        [group.key && !input.group ? `${name} · ${group.name}` : name, input.targetRef?.trim() || null, input.user.id],
      );
      await tx.query("INSERT INTO export_batch_leads (batch_id, lead_id) SELECT $1, x::int FROM jsonb_array_elements_text($2::jsonb) AS x", [batch!.id, JSON.stringify(members.map((lead) => lead.id))]);
      batches.push({ batchId: batch!.id, group: group.key, groupName: group.name, leadCount: members.length, draft: group.key === "other" });
      await logAudit(tx, input.user, "export.batch_created", `export_batch:${batch!.id}`, { name, leads: members.length, group: group.key });
    }
    for (const batch of batches) {
      if (!batch.group) continue;
      const members = groups.get(batch.group)!;
      const note: BatchGroup = {
        group: batch.group,
        groupName: batch.groupName,
        unknown: members.filter((lead) => !lead.enriched && !hasCategory([lead.google_category, lead.category])).length,
        siblings: batches.filter((other) => other !== batch).map((other) => ({ batchId: other.batchId, groupName: other.groupName, leads: other.leadCount })),
        categories: categoryCounts(members),
      };
      await tx.query("UPDATE export_batches SET topic_json = $2::jsonb WHERE id = $1", [batch.batchId, JSON.stringify(note)]);
    }
    return { batchId: batches[0]!.batchId, leadCount: batches[0]!.leadCount, batches };
  });
}

// The exact content an approval covers: which leads, their dial number and name, and where the
// batch is going. Any change to these gives a different hash and the approval stops applying.
export async function batchSnapshot(db: Db, batchId: number): Promise<string> {
  const batch = await getBatch(db, batchId);
  const leads = await getBatchLeads(db, batchId);
  return snapshotHash({
    batch: batchId,
    target: batch.target,
    targetRef: batch.target_ref,
    leads: leads.map((lead) => [lead.id, lead.phone_e164, lead.business_name]),
  });
}

export type BatchCheck = {
  leadCount: number;
  ineligible: { leadId: number; name: string | null; reason: string }[];
  // True when no DNC list is loaded. The batch has then not been scrubbed at all.
  dncNeverLoaded: boolean;
  dncLists: number;
};

// Looks at the batch as it is this minute: a lead must still be approved and its number must not
// be on any DNC list loaded now, whatever was true when it was reviewed.
// A finished batch is not looked at again unless recheck is asked for (loading a downloaded
// batch into VICIdial); its leads are then "exported", which is as good as approved.
export async function checkBatch(db: Db, batchId: number, options: { recheck?: boolean } = {}): Promise<BatchCheck> {
  const batch = await getBatch(db, batchId);
  const leads = await getBatchLeads(db, batchId);
  const dnc = await getDncState(db);
  const ineligible: BatchCheck["ineligible"] = [];

  if (batch.status !== "done" || options.recheck) {
    const onDnc = await phonesOnDnc(db, leads.map((lead) => lead.phone_e164 ?? ""));
    for (const lead of leads) {
      const list = lead.phone_e164 ? onDnc.get(lead.phone_e164) : undefined;
      if (list) {
        ineligible.push({ leadId: lead.id, name: lead.business_name, reason: `Phone is on the DNC list "${list}"` });
      } else if (lead.status !== "approved" && !(batch.status === "done" && lead.status === "exported")) {
        ineligible.push({ leadId: lead.id, name: lead.business_name, reason: `Lead is now "${lead.status}", not approved${lead.status_reason ? `. ${lead.status_reason}` : ""}` });
      }
    }
  }

  return { leadCount: leads.length, ineligible, dncNeverLoaded: dnc.listCount === 0, dncLists: dnc.listCount };
}

// Any change to a batch cancels approvals that were given for its earlier content.
async function resetApproval(db: Db, batchId: number): Promise<void> {
  await db.query(
    `UPDATE approvals SET status = 'void', decision_note = 'The batch changed after this was requested.'
     WHERE subject_type = 'export_batch' AND subject_id = $1 AND status IN ('pending', 'approved')`,
    [batchId],
  );
  await db.query(
    `UPDATE export_batches SET status = 'draft', requested_by = NULL, approved_by = NULL, approved_at = NULL
     WHERE id = $1`,
    [batchId],
  );
}

export async function removeLeadsFromBatch(
  db: Db,
  input: { user: User; batchId: number; leadIds: number[] | "ineligible" },
): Promise<number> {
  return await db.tx(async (tx) => {
    const batch = await getBatch(tx, input.batchId);
    if (batch.status === "done" || batch.status === "running") {
      throw new ExportError("This batch has already been exported and can no longer be changed.");
    }
    const leadIds =
      input.leadIds === "ineligible"
        ? (await checkBatch(tx, input.batchId)).ineligible.map((item) => item.leadId)
        : input.leadIds;
    if (leadIds.length === 0) return 0;

    const removed = await many<{ lead_id: number }>(
      tx,
      `DELETE FROM export_batch_leads WHERE batch_id = $1
         AND lead_id IN (SELECT (jsonb_array_elements_text($2::jsonb))::int) RETURNING lead_id`,
      [input.batchId, JSON.stringify(leadIds)],
    );
    if (removed.length > 0) {
      await resetApproval(tx, input.batchId);
      await logAudit(tx, input.user, "export.leads_removed", `export_batch:${input.batchId}`, {
        removed: removed.map((row) => row.lead_id),
        approvalReset: batch.status !== "draft",
      });
    }
    return removed.length;
  });
}

// The export file has the columns of the lead team's enriched files (the "Real Hot Yoga" sample
// of Dec 2025), in that order, then the email and owner the app found. Nothing else: no app ids
// and none of the scraper's own columns (decided by Ericah on 2 Dec 2026).
const SAMPLE_HEADERS = [
  "searchString",
  "GOOGLE_TITLE",
  "GOOGLE_PLACE_ID",
  "GOOGLE_TOTALSCORE",
  "GOOGLE_REVIEWSCOUNT",
  "RESPONSES_FROM_OWNER",
  "RESPONSE_PERCENTAGE",
  "FIRST_REVIEW_PUBLISHED",
  "LAST_REVIEW_PUBLISHED",
  "NUMBER_OF_REVIEWS_IN_LAST_30_DAYS",
  "NUMBER_OF_BAD_REVIEWS_IN_LAST_30_DAYS",
  "NUMBER_OF_REVIEWS_IN_LAST_7_DAYS",
  "NUMBER_OF_BAD_REVIEWS_IN_LAST_7_DAYS",
  "LAST_BAD_REVIEW_RATING",
  "LAST_BAD_REVIEW_TEXT",
  "NUMBER_OF_ONE_STAR_REVIEWS",
  "NUMBER_OF_TWO_STAR_REVIEWS",
  "NUMBER_OF_THREE_STAR_REVIEWS",
  "NUMBER_OF_FOUR_STAR_REVIEWS",
  "NUMBER_OF_FIVE_STAR_REVIEWS",
  "GOOGLE_CATEGORYNAME",
  "STREET",
  "CITY",
  "STATE",
  "POSTAL_CODE",
  "WEBSITE",
  "PHONE",
  "PHONE_UNFORMATTED",
];
const EXTRA_HEADERS = ["EMAIL", "OWNER_NAME", "OWNER_TITLE", "OWNER_EMAIL"];

// Scraped text that starts with = + - @ would run as a formula when the file is opened in a
// spreadsheet. A leading apostrophe makes it plain text. Phone columns are digits we produced.
function safeCell(value: string | null | undefined): string {
  if (!value) return "";
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

// The row each lead came from, as it was in the imported file, with that file's column order.
export type Originals = Map<number, { headers: string[]; row: Record<string, string> }>;

export async function getBatchOriginals(db: Db, batchId: number): Promise<Originals> {
  const rows = await many<{ id: number; headers: string[] | null; row: Record<string, string> }>(
    db,
    `SELECT l.id, r.params_json->'headers' AS headers, w.payload_json AS row
     FROM export_batch_leads b
     JOIN leads l ON l.id = b.lead_id
     JOIN runs r ON r.id = l.run_id
     JOIN raw_records w ON w.id = l.source_record_id
     WHERE b.batch_id = $1`,
    [batchId],
  );
  return new Map(rows.map((item) => [item.id, { headers: item.headers ?? Object.keys(item.row), row: item.row }]));
}

// Original values are scraped text too, so they get the same formula guard. A value made only
// of phone characters (such as +1 714 951 0945) is left alone.
function safeOriginal(value: string | undefined): string {
  // Octoparse writes the word "null" for an empty cell.
  if (!value || /^(null|undefined)$/i.test(value.trim())) return "";
  return /^[+\-]?[\d\s().\-]+$/.test(value) ? value : safeCell(value);
}

const num = (value: number | null | undefined) => (value === null || value === undefined ? "" : String(value));
// Review text as one line with no commas, the way the lead team's files have it.
const oneLine = (value: string | null | undefined) => (value ? value.replace(/<br\s*\/?>/gi, " ").replace(/\s+/g, " ").replace(/,/g, ";").trim() : "");

// For each column: what enrichment found on Google; failing that, the same-named column of the
// imported file (a file the lead team enriched earlier keeps its values); failing that, the
// lead's own cleaned field. The review columns have no third source and stay blank.
export function batchRows(leads: BatchLead[], originals: Originals = new Map()): string[][] {
  return leads.map((lead) => {
    const g = lead.google_json ?? null;
    const phone = splitPhone(lead.phone_e164);
    const national = phone?.national ?? "";
    const pretty = /^\d{10}$/.test(national) ? `(${national.slice(0, 3)}) ${national.slice(3, 6)}-${national.slice(6)}` : national;
    const place = [lead.address, lead.city, [lead.region, lead.postal_code].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const stars = g?.stars ?? null;
    // [from Google, from the lead itself]
    const cells: [string, string][] = [
      // "Name | street, city, state zip", the way the lead team wrote its searches.
      [g ? safeCell([lead.business_name, place].filter(Boolean).join(" | ")) : "", safeCell([lead.business_name, place].filter(Boolean).join(" | "))],
      [safeCell(g?.title), safeCell(lead.business_name)],
      [safeCell(g?.placeId), safeCell(lead.place_id)],
      [num(g?.totalScore), ""],
      [num(g?.reviewsCount), ""],
      [num(g?.responsesFromOwner), ""],
      [num(g?.responsePercentage), ""],
      [safeCell(g?.firstReview), ""],
      [safeCell(g?.lastReview), ""],
      [num(g?.reviews30), ""],
      [num(g?.bad30), ""],
      [num(g?.reviews7), ""],
      [num(g?.bad7), ""],
      [num(g?.lastBadRating), ""],
      [safeCell(oneLine(g?.lastBadText)), ""],
      ...[0, 1, 2, 3, 4].map((at): [string, string] => [stars ? String(stars[at]) : "", ""]),
      [safeCell(g?.category), safeCell(lead.category)],
      [safeCell(g?.street), safeCell(lead.address)],
      [safeCell(g?.city), safeCell(lead.city)],
      [safeCell(g?.state), safeCell(lead.region)],
      [safeCell(g?.postalCode), safeCell(lead.postal_code)],
      [safeCell(g?.website), safeCell(lead.website)],
      [g?.phone ?? "", pretty],
      [g?.phoneUnformatted ?? "", (lead.phone_e164 ?? "").replace(/^\+/, "")],
    ];
    const original = originals.get(lead.id)?.row ?? {};
    const byName = new Map(Object.entries(original).map(([key, value]) => [key.trim().toLowerCase(), value]));
    return [
      ...cells.map(([found, own], at) => found || safeOriginal(byName.get(SAMPLE_HEADERS[at]!.toLowerCase())) || own),
      safeCell(lead.business_email ?? lead.email),
      safeCell(lead.contact_name ?? lead.owner_name),
      safeCell(lead.contact_title ?? null),
      safeCell(lead.contact_email ?? null),
    ];
  });
}

export const EXPORT_HEADERS = [...SAMPLE_HEADERS, ...EXTRA_HEADERS];

export function batchCsv(leads: BatchLead[], originals: Originals = new Map()): string {
  return stringify([EXPORT_HEADERS, ...batchRows(leads, originals)]);
}

// Produces the export file. This is the gated action: it runs only with a human approval that
// still matches the batch, and only if every lead passes the live check.
export async function downloadBatch(
  db: Db,
  config: Pick<Config, "requireSecondApprover">,
  input: { user: User; batchId: number },
): Promise<{ fileName: string; csv: string }> {
  return await db.tx(async (tx) => {
    const batch = await getBatch(tx, input.batchId);
    if (batch.status !== "approved" && batch.status !== "done") {
      throw new ExportError("This batch has not been approved yet.");
    }
    const approval = await assertApproved(tx, config, {
      actionType: "import",
      subjectType: "export_batch",
      subjectId: batch.id,
      snapshotHash: await batchSnapshot(tx, batch.id),
      allowUsed: batch.status === "done",
    });

    const check = await checkBatch(tx, batch.id);
    if (check.ineligible.length > 0) {
      throw new ExportError(
        `${check.ineligible.length} lead(s) in this batch can no longer be exported. Remove them and ask for approval again.`,
      );
    }

    const leads = await getBatchLeads(tx, batch.id);
    const csv = batchCsv(leads, await getBatchOriginals(tx, batch.id));
    const firstDownload = batch.status === "approved";

    if (firstDownload) {
      await tx.query(
        `UPDATE leads SET status = 'exported', updated_at = now()
         WHERE id IN (SELECT lead_id FROM export_batch_leads WHERE batch_id = $1)`,
        [batch.id],
      );
      await tx.query("UPDATE approvals SET status = 'used' WHERE id = $1", [approval.id]);
      await tx.query("UPDATE export_batches SET status = 'done', result_json = $2::jsonb WHERE id = $1", [
        batch.id,
        JSON.stringify({
          leads: leads.length,
          exportedAt: new Date().toISOString(),
          exportedBy: input.user.email,
          dncListsAtExport: check.dncLists,
        }),
      ]);
    }
    await logAudit(tx, input.user, firstDownload ? "export.downloaded" : "export.downloaded_again", `export_batch:${batch.id}`, {
      leads: leads.length,
      approvalId: approval.id,
      dncListsAtExport: check.dncLists,
    });

    const slug = batch.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "batch";
    return { fileName: `lead-engine-${batch.id}-${slug}.csv`, csv };
  });
}
