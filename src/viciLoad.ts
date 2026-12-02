import type { FetchLike } from "./adapters/octoparse.js";
import { ViciError, viciAddLead, viciAllLists, viciListCustomFields, viciListInfo, viciNumber, type ViciApi, type ViciList } from "./adapters/vicidial.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, type Db } from "./db/db.js";
import { batchRows, batchSnapshot, checkBatch, EXPORT_HEADERS, ExportError, getBatch, getBatchLeads, getBatchOriginals, type BatchLead } from "./exports.js";
import { assertApproved, assertExternalWritesEnabled } from "./gate.js";
import { usStateCode } from "./pipeline/normalize.js";
import { loadSettings } from "./settings.js";

// Loading an approved batch into a VICIdial list (asked for by Ericah on 2 Dec 2026). This is the
// one place the app writes to an outside system. It runs only when
//   - the server allows outside writes (EXTERNAL_WRITES_ENABLED=true),
//   - an admin approved exactly this batch (the same approval a download needs), and
//   - an admin starts it and names the list.
// A batch whose file was already downloaded can still be loaded, once (asked for by Ericah on
// 2 Dec 2026: download to look at the file, then let the app insert it).
// Every lead is added with VICIdial's own duplicate check on (the whole system), so a number that
// got into VICIdial after the app looked it up is not added twice. What happened to each lead is
// kept on the batch.
//
// Where the fields go was read from the team's own leads on 2 Dec 2026 (list 400003): the standard
// fields hold the phone, street, city, state and ZIP; the business name and the Google details are
// custom fields of the list (business, website, googlestars, googlereviewscount, Last30Days,
// 1StarReviews, GmapLink, ...). A list's custom fields are read first and only those are sent.

export class ViciLoadError extends ExportError {}

type User = { id: number; email: string };

// A custom field's label with case, spaces and punctuation taken out, and the export column whose
// value it gets. Every export column also matches a field with its own name (GOOGLE_TITLE, ...).
const ALIASES: Record<string, string> = {
  business: "GOOGLE_TITLE",
  businessname: "GOOGLE_TITLE",
  company: "GOOGLE_TITLE",
  companyname: "GOOGLE_TITLE",
  url: "WEBSITE",
  googlestars: "GOOGLE_TOTALSCORE",
  googlerating: "GOOGLE_TOTALSCORE",
  rating: "GOOGLE_TOTALSCORE",
  reviewscount: "GOOGLE_REVIEWSCOUNT",
  googlereviews: "GOOGLE_REVIEWSCOUNT",
  last30days: "NUMBER_OF_REVIEWS_IN_LAST_30_DAYS",
  reviewslast30days: "NUMBER_OF_REVIEWS_IN_LAST_30_DAYS",
  last7days: "NUMBER_OF_REVIEWS_IN_LAST_7_DAYS",
  "1starreviews": "NUMBER_OF_ONE_STAR_REVIEWS",
  "2starreviews": "NUMBER_OF_TWO_STAR_REVIEWS",
  "3starreviews": "NUMBER_OF_THREE_STAR_REVIEWS",
  "4starreviews": "NUMBER_OF_FOUR_STAR_REVIEWS",
  "5starreviews": "NUMBER_OF_FIVE_STAR_REVIEWS",
  category: "GOOGLE_CATEGORYNAME",
  googlecategory: "GOOGLE_CATEGORYNAME",
  placeid: "GOOGLE_PLACE_ID",
  gmaplink: "GMAP_LINK",
  googlemapslink: "GMAP_LINK",
  maplink: "GMAP_LINK",
  country: "COUNTRY",
  owner: "OWNER_NAME",
};
const SOURCES = [...EXPORT_HEADERS, "GMAP_LINK", "COUNTRY"];
const plain = (label: string) => label.toLowerCase().replace(/[^a-z0-9]/g, "");
const BY_NAME = new Map(SOURCES.map((header) => [plain(header), header]));

const sourceFor = (label: string): string | null => ALIASES[plain(label)] ?? BY_NAME.get(plain(label)) ?? null;

// VICIdial's own fields that are filled, with what goes in them. Shown to the admin before a load.
const STANDARD: [string, string][] = [
  ["phone_number", "phone, ten digits"],
  ["address1", "street"],
  ["city", "city"],
  ["state", "state, two letters"],
  ["postal_code", "ZIP"],
  ["email", "email, when one was found"],
  ["first_name / last_name", "owner's name, when one was found"],
  ["vendor_lead_code", "this app's lead number (LE123)"],
];

export type LoadPlan = {
  listId: string;
  listName: string;
  campaignId: string | null;
  standard: [string, string][];
  // [the list's custom field, the export column that fills it]
  filled: [string, string][];
  // Custom fields of the list this app has nothing for.
  empty: string[];
};

// The lists are read from VICIdial at most once every five minutes.
let listCache: { at: number; url: string; lists: ViciList[] } | null = null;

/**
 * The lists a batch can be loaded into, for the campaign and list pickers: every VICIdial list
 * except the ones kept as do-not-call lists. Null when VICIdial cannot give them, so the page
 * falls back to typing a list ID.
 */
export async function loadTargets(db: Db, fetchImpl: FetchLike, api: ViciApi): Promise<ViciList[] | null> {
  try {
    if (!listCache || listCache.url !== api.url || Date.now() - listCache.at > 5 * 60_000) {
      listCache = { at: Date.now(), url: api.url, lists: await viciAllLists(fetchImpl, api) };
    }
  } catch (error) {
    if (!(error instanceof ViciError)) throw error;
    return null;
  }
  const dnc = new Set((await loadSettings(db)).viciDncListIds);
  return listCache.lists
    .filter((list) => !dnc.has(list.listId) && list.campaignId)
    .sort((a, b) => a.campaignId.localeCompare(b.campaignId) || a.name.localeCompare(b.name));
}

/** Reads the list from VICIdial and works out which of its fields the app can fill. Read-only. */
export async function planViciLoad(db: Db, fetchImpl: FetchLike, api: ViciApi, listIdRaw: string): Promise<LoadPlan> {
  const listId = listIdRaw.trim();
  if (!/^\d{3,12}$/.test(listId)) throw new ViciLoadError("A VICIdial list ID is 3 to 12 digits.");
  if ((await loadSettings(db)).viciDncListIds.includes(listId)) {
    throw new ViciLoadError(`List ${listId} is kept as a do-not-call list (Settings), so leads are not loaded into it.`);
  }
  try {
    const info = await viciListInfo(fetchImpl, api, listId);
    if (!info) throw new ViciLoadError(`VICIdial has no list ${listId}. Create the list in VICIdial first.`);
    const fields = await viciListCustomFields(fetchImpl, api, listId);
    const filled: [string, string][] = [];
    const empty: string[] = [];
    for (const field of fields) {
      const source = sourceFor(field);
      if (source) filled.push([field, source]);
      else empty.push(field);
    }
    return { listId, listName: info.name, campaignId: info.campaignId, standard: STANDARD, filled, empty };
  } catch (error) {
    if (error instanceof ViciError) throw new ViciLoadError(error.message);
    throw error;
  }
}

// VICIdial asks for no apostrophes, double quotes or ampersands in values. A pipe would break its
// own answer lines.
const clean = (value: string | null | undefined, max: number) =>
  (value ?? "")
    .replace(/&/g, " and ")
    .replace(/['"|\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** The fields sent to VICIdial for one lead. Null when its number is not one VICIdial can hold. */
export function viciFields(lead: BatchLead, row: string[], plan: Pick<LoadPlan, "listId" | "filled">): Record<string, string> | null {
  const phone = viciNumber(lead.phone_e164);
  if (!phone) return null;
  const value = new Map(EXPORT_HEADERS.map((header, at) => [header, row[at] ?? ""]));
  value.set("GMAP_LINK", lead.place_id ? `https://www.google.com/maps/place/?q=place_id:${lead.place_id}` : "");
  value.set("COUNTRY", lead.country ?? "US");
  const state = usStateCode(value.get("STATE") || lead.region, "US") ?? "";
  const owner = clean(value.get("OWNER_NAME"), 60).split(" ");
  const fields: Record<string, string> = {
    phone_number: phone,
    phone_code: "1",
    list_id: plan.listId,
    vendor_lead_code: `LE${lead.id}`,
    address1: clean(value.get("STREET"), 100),
    city: clean(value.get("CITY"), 50),
    state: /^[A-Z]{2}$/.test(state) ? state : "",
    postal_code: clean(value.get("POSTAL_CODE"), 10),
    email: clean(value.get("OWNER_EMAIL") || value.get("EMAIL"), 70),
    first_name: (owner[0] ?? "").slice(0, 30),
    last_name: owner.slice(1).join(" ").slice(0, 30),
  };
  for (const [field, source] of plan.filled) fields[field] = clean(value.get(source), 300);
  // An empty value is not sent at all.
  return Object.fromEntries(Object.entries(fields).filter(([, text]) => text !== ""));
}

type Outcome = { result: "added" | "duplicate" | "refused"; leadId: string | null; note: string | null };

const inFlight = new Set<Promise<void>>();

/** For tests: resolves when no load is running in this process. */
export async function viciLoadsIdle(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

/** A load that was cut off by a restart goes back to where it was so an admin can continue it. */
export async function releaseInterruptedViciLoads(db: Db): Promise<void> {
  await db.query(
    `UPDATE export_batches
     SET status = coalesce(result_json->>'backTo', 'approved'),
         result_json = coalesce(result_json, '{}'::jsonb) || jsonb_build_object('lastError', 'The app restarted while this batch was being loaded. Start the load again; leads already added are skipped.')
     WHERE status = 'running'`,
  );
}

export type LoadCounts = { total: number; added: number; duplicate: number; refused: number };

export async function loadCounts(db: Db, batchId: number): Promise<LoadCounts> {
  const rows = await many<{ vici_result: string | null; n: number }>(db, "SELECT vici_result, count(*)::int AS n FROM export_batch_leads WHERE batch_id = $1 GROUP BY vici_result", [batchId]);
  const of = (result: string) => rows.find((row) => row.vici_result === result)?.n ?? 0;
  return { total: rows.reduce((sum, row) => sum + row.n, 0), added: of("added"), duplicate: of("duplicate"), refused: of("refused") };
}

/**
 * Starts loading an approved batch into a VICIdial list, in the background. Every check is made
 * before the first lead is sent. A load that stops half way (VICIdial unreachable, a permission
 * taken away) leaves the batch approved; starting it again continues with the leads not yet sent.
 */
export async function startViciLoad(
  db: Db,
  config: Pick<Config, "viciApi" | "externalWritesEnabled" | "requireSecondApprover">,
  fetchImpl: FetchLike,
  input: { user: User; batchId: number; listId: string },
): Promise<{ leads: number; plan: LoadPlan }> {
  assertExternalWritesEnabled(config);
  const api = config.viciApi;
  if (!api) throw new ViciLoadError("VICIdial is not connected.");
  const plan = await planViciLoad(db, fetchImpl, api, input.listId);
  const batchId = input.batchId;

  const { approvalId, backTo, skip } = await db.tx(async (tx) => {
    const batch = await getBatch(tx, batchId);
    const before = (batch.result_json ?? {}) as { listId?: string; loadedAt?: string };
    if (batch.status === "running") throw new ViciLoadError("This batch is being loaded right now.");
    if (before.loadedAt) throw new ViciLoadError(`This batch has already been loaded into VICIdial list ${before.listId ?? ""}, so it is not loaded again.`);
    // "done" here means its file was downloaded. It can still be loaded.
    const downloaded = batch.status === "done";
    if (!downloaded && batch.status !== "approved") throw new ViciLoadError("This batch has not been approved yet.");
    const approval = await assertApproved(tx, config, {
      actionType: "import",
      subjectType: "export_batch",
      subjectId: batchId,
      snapshotHash: await batchSnapshot(tx, batchId),
      allowUsed: downloaded,
    });
    const check = await checkBatch(tx, batchId, { recheck: true });
    if (check.ineligible.length > 0 && !downloaded) {
      throw new ViciLoadError(`${check.ineligible.length} lead(s) in this batch can no longer be exported. Remove them and ask for approval again.`);
    }
    // A downloaded batch can no longer be changed, so a lead that stopped being eligible since
    // (now on a DNC list, or held back) is left out of the load and says why.
    const skip = new Map(check.ineligible.map((item) => [item.leadId, item.reason]));
    // A batch that was partly loaded into one list is finished in that list.
    const sent = await many(tx, "SELECT 1 FROM export_batch_leads WHERE batch_id = $1 AND vici_result IS NOT NULL LIMIT 1", [batchId]);
    if (sent.length > 0 && before.listId && before.listId !== plan.listId) {
      throw new ViciLoadError(`Part of this batch is already in list ${before.listId}. Finish it there.`);
    }
    await tx.query("UPDATE export_batches SET status = 'running', result_json = coalesce(result_json, '{}'::jsonb) - 'lastError' || $2::jsonb WHERE id = $1", [
      batchId,
      JSON.stringify({ target: "vicidial", listId: plan.listId, listName: plan.listName, campaignId: plan.campaignId, startedAt: new Date().toISOString(), startedBy: input.user.email, backTo: batch.status }),
    ]);
    await logAudit(tx, input.user, "export.vici_load_started", `export_batch:${batchId}`, { listId: plan.listId, listName: plan.listName, approvalId: approval.id, leads: check.leadCount });
    return { approvalId: approval.id, backTo: batch.status, skip };
  });

  const leads = await getBatchLeads(db, batchId);
  const rows = batchRows(leads, await getBatchOriginals(db, batchId));
  const done = new Set((await many<{ lead_id: number }>(db, "SELECT lead_id FROM export_batch_leads WHERE batch_id = $1 AND vici_result IS NOT NULL", [batchId])).map((row) => row.lead_id));

  const work = (async () => {
    try {
      for (const [at, lead] of leads.entries()) {
        if (done.has(lead.id)) continue;
        const fields = viciFields(lead, rows[at]!, plan);
        const outcome: Outcome = skip.has(lead.id)
          ? { result: "refused", leadId: null, note: `Not sent. ${skip.get(lead.id)}` }
          : fields
            ? await viciAddLead(fetchImpl, api, fields)
            : { result: "refused", leadId: null, note: "Not a US or Canadian ten-digit number." };
        await db.query("UPDATE export_batch_leads SET vici_result = $3, vici_lead_id = $4, vici_note = $5 WHERE batch_id = $1 AND lead_id = $2", [
          batchId,
          lead.id,
          outcome.result,
          outcome.leadId,
          outcome.note,
        ]);
      }
      const counts = await loadCounts(db, batchId);
      await db.tx(async (tx) => {
        await tx.query(
          `UPDATE leads l SET updated_at = now(),
                  status = CASE b.vici_result WHEN 'added' THEN 'exported' WHEN 'duplicate' THEN 'in_vici' ELSE 'rejected' END,
                  status_reason = CASE b.vici_result
                    WHEN 'added' THEN NULL
                    WHEN 'duplicate' THEN 'Already in VICIdial when the batch was loaded' || coalesce(' (VICIdial lead ' || b.vici_lead_id || ')', '')
                    ELSE 'VICIdial did not take this lead: ' || coalesce(b.vici_note, 'no reason given') END
           FROM export_batch_leads b WHERE b.batch_id = $1 AND b.lead_id = l.id AND l.status IN ('approved', 'exported')`,
          [batchId],
        );
        await tx.query("UPDATE approvals SET status = 'used' WHERE id = $1", [approvalId]);
        await tx.query(
          `UPDATE export_batches SET status = 'done', result_json = result_json - 'lastError' - 'backTo' || $2::jsonb WHERE id = $1`,
          [batchId, JSON.stringify({ leads: counts.total, ...counts, loadedAt: new Date().toISOString(), loadedBy: input.user.email })],
        );
        await logAudit(tx, input.user, "export.vici_loaded", `export_batch:${batchId}`, { listId: plan.listId, listName: plan.listName, approvalId, ...counts });
      });
    } catch (error) {
      if (!(error instanceof ViciError)) console.error(`[vici] loading batch ${batchId} failed`, error);
      const message = error instanceof ViciError ? error.message : "Something went wrong on our side, and it has been logged.";
      const counts = await loadCounts(db, batchId).catch(() => null);
      await db
        .query("UPDATE export_batches SET status = $3, result_json = result_json || $2::jsonb WHERE id = $1 AND status = 'running'", [
          batchId,
          JSON.stringify({ lastError: `${message} ${counts ? counts.added + counts.duplicate + counts.refused : 0} of ${leads.length} lead(s) were sent before it stopped. Start the load again to send the rest.` }),
          backTo,
        ])
        .catch((failure) => console.error(`[vici] batch ${batchId}: could not record the failure`, failure));
      await logAudit(db, input.user, "export.vici_load_stopped", `export_batch:${batchId}`, { listId: plan.listId, error: message, ...(counts ?? {}) }).catch(() => undefined);
    }
  })();
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
  return { leads: leads.length - done.size, plan };
}
