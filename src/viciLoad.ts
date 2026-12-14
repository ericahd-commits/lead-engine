import type { FetchLike } from "./adapters/octoparse.js";
import { ViciError, viciAddLead, viciAddListCustomField, viciLeadCalls, viciLeadField, viciUpdateLead, viciWidenListCustomField, viciAllLists, viciListCustomFields, viciListInfo, viciNumber, type ViciApi, type ViciList } from "./adapters/vicidial.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";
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

// The custom fields every list should have, named as the team's own lists name them (list
// 400003, read 2 Dec 2026). A list that lacks one gets it added, through the API, before the
// first lead is sent (asked for on 3 Dec 2026: no list set-up by hand). A list that already has
// a field for the same value under another label (googlerating for googlestars, say) is left as
// it is.
// size is the width of the box on the agent's screen; max is how many characters are kept.
export type WantedField = { label: string; name: string; source: string; size: number; max: number };
// The longest a TEXT custom field can be. Used for every field: a short max cuts values off.
export const FIELD_MAX = 255;
const WANTED: WantedField[] = [
  { label: "business", name: "Business", source: "GOOGLE_TITLE", size: 40 },
  { label: "website", name: "Website", source: "WEBSITE", size: 40 },
  { label: "googlestars", name: "Google stars", source: "GOOGLE_TOTALSCORE", size: 10 },
  { label: "googlereviewscount", name: "Google reviews count", source: "GOOGLE_REVIEWSCOUNT", size: 10 },
  { label: "Last30Days", name: "Reviews in the last 30 days", source: "NUMBER_OF_REVIEWS_IN_LAST_30_DAYS", size: 10 },
  { label: "1StarReviews", name: "1 star reviews", source: "NUMBER_OF_ONE_STAR_REVIEWS", size: 10 },
  { label: "category", name: "Google category", source: "GOOGLE_CATEGORYNAME", size: 40 },
  { label: "GmapLink", name: "Google Maps link", source: "GMAP_LINK", size: 60 },
]
  .map((field) => ({ ...field, max: FIELD_MAX }))
  .filter((field) => SOURCES.includes(field.source));

/** The wanted fields a list does not have, by value: a field under any label that gets the same value counts. */
export function missingFields(listFields: string[]): WantedField[] {
  const have = new Set(listFields.map(plain));
  const covered = new Set(listFields.map(sourceFor).filter(Boolean));
  return WANTED.filter((field) => !have.has(plain(field.label)) && !covered.has(field.source));
}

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
  // Fields the app wants that the list lacks; they are added before the first lead is sent.
  missing: WantedField[];
};

// The lists are read from VICIdial at most once every five minutes.
let listCache: { at: number; url: string; lists: ViciList[] } | null = null;

/**
 * The lists a batch can be loaded into, for the campaign and list pickers: every VICIdial list
 * except the ones kept as do-not-call lists. Null when VICIdial cannot give them, so the page
 * falls back to typing a list ID.
 */
// fresh: read the lists from VICIdial now (the "Refresh lists" button), not from the 5-minute memory.
export async function loadTargets(db: Db, fetchImpl: FetchLike, api: ViciApi, fresh = false): Promise<ViciList[] | null> {
  try {
    if (fresh || !listCache || listCache.url !== api.url || Date.now() - listCache.at > 5 * 60_000) {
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
    return { listId, listName: info.name, campaignId: info.campaignId, standard: STANDARD, filled, empty, missing: missingFields(fields) };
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
  for (const [field, source] of plan.filled) fields[field] = clean(value.get(source), FIELD_MAX);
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
): Promise<{ leads: number; plan: LoadPlan; fieldsAdded: string[] }> {
  assertExternalWritesEnabled(config);
  const api = config.viciApi;
  if (!api) throw new ViciLoadError("VICIdial is not connected.");
  let plan = await planViciLoad(db, fetchImpl, api, input.listId);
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

  // The list gets the custom fields it lacks before the first lead is sent, so every value has
  // somewhere to go. This is the first write to VICIdial, so it comes after every check on the
  // batch above. A refusal puts the batch back as it was and says what to turn on.
  const fieldsAdded: string[] = [];
  if (plan.missing.length > 0) {
    const have = plan.filled.length + plan.empty.length;
    try {
      for (const [at, field] of plan.missing.entries()) {
        await viciAddListCustomField(fetchImpl, api, { listId: plan.listId, label: field.label, name: field.name, size: field.size, max: field.max, rank: have + at + 1 });
        fieldsAdded.push(field.label);
      }
      await logAudit(db, input.user, "export.vici_fields_added", `export_batch:${batchId}`, { listId: plan.listId, fields: fieldsAdded });
      // Read the list again, so the new fields are filled from the first lead on.
      plan = await planViciLoad(db, fetchImpl, api, input.listId);
      const still = plan.missing.map((field) => field.label);
      if (still.length > 0) throw new ViciError(`VICIdial said it added ${still.join(", ")} to list ${plan.listId}, but the list still does not show them. Check the list in VICIdial, then load again.`);
    } catch (error) {
      const message = error instanceof ViciError || error instanceof ViciLoadError
        ? `${error.message}${fieldsAdded.length > 0 && !(error instanceof ViciLoadError) ? ` (${fieldsAdded.join(", ")} were added before it stopped.)` : ""} No lead was sent.`
        : "Something went wrong on our side, and it has been logged.";
      if (fieldsAdded.length > 0 && !(error instanceof ViciLoadError)) {
        await logAudit(db, input.user, "export.vici_fields_added", `export_batch:${batchId}`, { listId: plan.listId, fields: fieldsAdded, stoppedAt: message });
      }
      await db.query("UPDATE export_batches SET status = $2, result_json = (result_json - 'backTo') || $3::jsonb WHERE id = $1 AND status = 'running'", [
        batchId,
        backTo,
        JSON.stringify({ lastError: message }),
      ]);
      if (error instanceof ViciError) throw new ViciLoadError(message);
      throw error;
    }
  }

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
  return { leads: leads.length - done.size, plan, fieldsAdded };
}

// ---- Sending a loaded batch's details again -------------------------------------------------

// Before anything is written: the lead already holds the value, or the long start of it.
const alreadyThere = (kept: string, sent: string): boolean => kept.length > 0 && sent.startsWith(kept) && wholeEnough(kept, sent);
const refilling = new Set<number>();
// A field cut to its first letter is the fault being repaired. A field that keeps a long start of
// the value (a website address with tracking words after 100 characters, say) is how that list
// was set up, and is good enough: the lead counts as done.
const KEPT_ENOUGH = 30;
function wholeEnough(kept: string, sent: string): boolean {
  if (kept === sent) return true;
  if (kept.length === 0) return false;
  // Not the start of what was sent: VICIdial changed a character on the way in, not the length.
  if (!sent.startsWith(kept)) return true;
  return kept.length >= KEPT_ENOUGH;
}
// How long to wait before asking VICIdial again after it could not be reached.
const RETRY_WAIT_MS = process.env.VITEST ? 1 : 3000;
/** True while this process is sending a batch's details to VICIdial again. */
export const viciRefillRunning = (batchId: number): boolean => refilling.has(batchId);

export type RefillCounts = { total: number; updated: number; failed: number };

export async function refillCounts(db: Db, batchId: number): Promise<RefillCounts> {
  const row = await one<RefillCounts>(
    db,
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE vici_refilled_at IS NOT NULL))::int AS updated,
            (count(*) FILTER (WHERE vici_refilled_at IS NULL AND vici_refill_note IS NOT NULL))::int AS failed
       FROM export_batch_leads WHERE batch_id = $1 AND vici_result = 'added' AND vici_lead_id IS NOT NULL`,
    [batchId],
  );
  return row ?? { total: 0, updated: 0, failed: 0 };
}

/**
 * Sends the custom field values of a batch that was already loaded to VICIdial again, onto the
 * same leads (found by the VICIdial lead ID kept at the load). No lead is added and none is
 * moved, so call history and dispositions stay. Made on 9 Dec 2026 for the first list the app
 * set up: its custom fields were one character long, so every value was cut to its first letter.
 * The list's fields are widened first, so the values fit this time. Starting it again continues
 * with the leads not yet updated.
 */
export async function startViciRefill(
  db: Db,
  config: Pick<Config, "viciApi" | "externalWritesEnabled">,
  fetchImpl: FetchLike,
  input: { user: User; batchId: number },
): Promise<{ leads: number; listId: string; widened: string[] }> {
  assertExternalWritesEnabled(config);
  const api = config.viciApi;
  if (!api) throw new ViciLoadError("VICIdial is not connected.");
  const batchId = input.batchId;
  const batch = await getBatch(db, batchId);
  const before = (batch.result_json ?? {}) as { listId?: string; loadedAt?: string };
  if (batch.status !== "done" || !before.loadedAt || !before.listId) throw new ViciLoadError("Only a batch that was loaded into VICIdial can have its details sent again.");
  if (refilling.has(batchId)) throw new ViciLoadError("The details of this batch are being sent right now.");
  refilling.add(batchId);
  try {
    const plan = await planViciLoad(db, fetchImpl, api, before.listId);
    // Every field the app fills is given the full length before a value is sent.
    const widened: string[] = [];
    try {
      for (const [label] of plan.filled) {
        await viciWidenListCustomField(fetchImpl, api, { listId: plan.listId, label, max: FIELD_MAX });
        widened.push(label);
      }
    } catch (error) {
      if (!(error instanceof ViciError)) throw error;
      throw new ViciLoadError(`${error.message} No lead was changed.`);
    }
    const leads = await getBatchLeads(db, batchId);
    const rows = batchRows(leads, await getBatchOriginals(db, batchId));
    const todo = new Map(
      (await many<{ lead_id: number; vici_lead_id: string }>(
        db,
        "SELECT lead_id, vici_lead_id FROM export_batch_leads WHERE batch_id = $1 AND vici_result = 'added' AND vici_lead_id IS NOT NULL AND vici_refilled_at IS NULL",
        [batchId],
      )).map((row) => [row.lead_id, row.vici_lead_id]),
    );
    await db.query("UPDATE export_batches SET result_json = result_json || $2::jsonb WHERE id = $1", [
      batchId,
      JSON.stringify({ refill: { startedAt: new Date().toISOString(), by: input.user.email } }),
    ]);
    await logAudit(db, input.user, "export.vici_refill_started", `export_batch:${batchId}`, { listId: plan.listId, leads: todo.size, widened });
    const custom = new Set(plan.filled.map(([label]) => label));

    // The custom fields VICIdial was seen to keep in this run.
    const proven = new Set<string>();
    // Leads in a row that VICIdial answered with an error for, three times each.
    let troubled = 0;
    const work = (async () => {
      let error: string | null = null;
      try {
        for (const [at, lead] of leads.entries()) {
          const viciLeadId = todo.get(lead.id);
          if (!viciLeadId) continue;
          const all = viciFields(lead, rows[at]!, plan) ?? {};
          const fields = Object.fromEntries(Object.entries(all).filter(([label]) => custom.has(label)));
          // The app's own lead number is sent along unchanged, so there is always a standard field too.
          // VICIdial saying "updated" is not proof: the fields are read back, before (a lead that
          // already holds its values is left alone) and after (a value cut short is not done).
          // One field is read for every lead, the one with the longest value. Each other field is
          // read once per run, on the first lead that has a value for it: how many characters a
          // field keeps is set per list, so one good answer covers the rest of the batch.
          const values = Object.entries(fields).map(([label, text]) => [label, text.trim()] as const).filter(([, text]) => text.length >= 2);
          const [checkLabel, checkValue] = values.reduce<readonly [string, string]>((best, entry) => (entry[1].length > best[1].length ? entry : best), ["", ""]);
          const unproven = values.filter(([label]) => label !== checkLabel && !proven.has(label));
          let outcome: { updated: boolean; note: string | null } | null = null;
          for (let attempt = 1; !outcome; attempt += 1) {
            try {
              let there = checkLabel !== "";
              for (const [label, value] of checkLabel ? [[checkLabel, checkValue] as const, ...unproven] : []) {
                if (!(there = alreadyThere((await viciLeadField(fetchImpl, api, viciLeadId, label))?.trim() ?? "", value))) break;
              }
              if (there) {
                for (const [label] of unproven) proven.add(label);
                outcome = { updated: true, note: null };
                break;
              }
              const phone = viciNumber(lead.phone_e164);
              const sent = await viciUpdateLead(fetchImpl, api, viciLeadId, { ...fields, vendor_lead_code: `LE${lead.id}` }, phone ? { phone, listId: plan.listId } : undefined);
              outcome = sent;
              if (!sent.updated) continue;
              for (const [label, value] of checkLabel ? [[checkLabel, checkValue] as const, ...unproven] : []) {
                const kept = (await viciLeadField(fetchImpl, api, sent.leadId, label))?.trim() ?? "";
                if (wholeEnough(kept, value)) {
                  proven.add(label);
                  continue;
                }
                if (kept.length === 0) {
                  outcome = { updated: false, note: `VICIdial said it updated the lead, but its "${label}" is still empty.` };
                  break;
                }
                throw new ViciError(
                  `VICIdial still keeps only ${kept.length} character(s) of the custom field "${label}" in list ${plan.listId}: it said the lead was updated, but the field reads "${kept}". Widening the field from here did not take. Ask the VICIdial admin to set the max length of this list's custom fields to ${FIELD_MAX} (Admin > Custom Fields), then press again.`,
                );
              }
            } catch (failure) {
              // A refusal (no permission) is final. Not reaching VICIdial is tried again, twice.
              if (!(failure instanceof ViciError) || !/could not be reached|HTTP 5/i.test(failure.message)) throw failure;
              if (attempt >= 3) {
                // Three errors for one lead. When the leads before it went through, it is this
                // lead VICIdial chokes on (10 Dec 2026: an HTTP 500 in batch #5 ended the whole
                // run), so it is noted and the run goes on. Five such leads in a row: VICIdial
                // itself is down, and the run stops.
                troubled += 1;
                if (troubled >= 5) throw new ViciError(`${failure.message.replace(/\.$/, "")}, for ${troubled} leads in a row. VICIdial looks to be down or overloaded; press again later.`);
                outcome = { updated: false, note: `${failure.message.replace(/\.$/, "")}, three times, for this lead only. The others went on.` };
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS * attempt));
            }
          }
          if (outcome.updated || !/three times, for this lead only/.test(outcome.note ?? "")) troubled = 0;
          await db.query(
            "UPDATE export_batch_leads SET vici_refilled_at = CASE WHEN $3::boolean THEN now() ELSE NULL END, vici_refill_note = $4 WHERE batch_id = $1 AND lead_id = $2",
            [batchId, lead.id, outcome.updated, outcome.note],
          );
        }
      } catch (failure) {
        if (!(failure instanceof ViciError)) console.error(`[vici] sending the details of batch ${batchId} again failed`, failure);
        error = failure instanceof ViciError ? failure.message : "Something went wrong on our side, and it has been logged.";
      }
      const counts = await refillCounts(db, batchId).catch(() => null);
      await db
        .query("UPDATE export_batches SET result_json = result_json || $2::jsonb WHERE id = $1", [
          batchId,
          JSON.stringify({ refill: { finishedAt: new Date().toISOString(), by: input.user.email, error, ...(counts ?? {}) } }),
        ])
        .catch((failure) => console.error(`[vici] batch ${batchId}: could not record the result`, failure));
      await logAudit(db, input.user, error ? "export.vici_refill_stopped" : "export.vici_refilled", `export_batch:${batchId}`, { listId: plan.listId, error, ...(counts ?? {}) }).catch(() => undefined);
    })();
    inFlight.add(work);
    void work.finally(() => {
      inFlight.delete(work);
      refilling.delete(batchId);
    });
    return { leads: todo.size, listId: plan.listId, widened };
  } catch (error) {
    refilling.delete(batchId);
    throw error;
  }
}

export type RefillList = {
  listId: string;
  listName: string;
  batches: number[];
  // False while nobody has asked for this list's details to be sent again: a list loaded the
  // normal way needs no repair, and must not read as a run that was cut off.
  started: boolean;
  total: number;
  left: number;
  // Leads VICIdial answered for but did not update, with what it said, most common first.
  failed: number;
  reasons: { note: string; n: number }[];
  // Why the last run stopped before the end, and in which batch. Null when it did not.
  stopped: { batchId: number; error: string } | null;
};

/** The VICIdial lists batches were loaded into, with how many of their leads have not had their details sent again. */
export async function refillLists(db: Db): Promise<RefillList[]> {
  const rows = await many<{ list_id: string; list_name: string | null; batch_id: number; started: boolean; total: number; left: number }>(
    db,
    `SELECT e.result_json->>'listId' AS list_id, e.result_json->>'listName' AS list_name, e.id AS batch_id,
            (e.result_json->'refill' IS NOT NULL) AS started,
            count(*)::int AS total, (count(*) FILTER (WHERE b.vici_refilled_at IS NULL))::int AS left
       FROM export_batches e JOIN export_batch_leads b ON b.batch_id = e.id
      WHERE e.status = 'done' AND e.result_json->>'loadedAt' IS NOT NULL AND e.result_json->>'listId' IS NOT NULL
        AND b.vici_result = 'added' AND b.vici_lead_id IS NOT NULL
      GROUP BY e.id ORDER BY e.id`,
  );
  const lists = new Map<string, RefillList>();
  for (const row of rows) {
    const list: RefillList = lists.get(row.list_id) ?? { listId: row.list_id, listName: row.list_name ?? "", batches: [], started: false, total: 0, left: 0, failed: 0, reasons: [], stopped: null };
    if (row.left > 0) list.batches.push(row.batch_id);
    if (row.started) list.started = true;
    list.total += row.total;
    list.left += row.left;
    lists.set(row.list_id, list);
  }
  const notes = await many<{ list_id: string; note: string; n: number }>(
    db,
    `SELECT e.result_json->>'listId' AS list_id, b.vici_refill_note AS note, count(*)::int AS n
       FROM export_batches e JOIN export_batch_leads b ON b.batch_id = e.id
      WHERE e.status = 'done' AND e.result_json->>'loadedAt' IS NOT NULL AND b.vici_refilled_at IS NULL AND b.vici_refill_note IS NOT NULL
      GROUP BY 1, 2 ORDER BY count(*) DESC`,
  );
  for (const row of notes) {
    const list = lists.get(row.list_id);
    if (!list) continue;
    list.failed += row.n;
    list.reasons.push({ note: row.note, n: row.n });
  }
  const errors = await many<{ list_id: string; batch_id: number; error: string }>(
    db,
    `SELECT result_json->>'listId' AS list_id, id AS batch_id, result_json->'refill'->>'error' AS error
       FROM export_batches WHERE status = 'done' AND result_json->'refill'->>'error' IS NOT NULL ORDER BY id`,
  );
  for (const row of errors) {
    const list = lists.get(row.list_id);
    if (list && list.batches.includes(row.batch_id)) list.stopped = { batchId: row.batch_id, error: row.error };
  }
  return [...lists.values()];
}

const refillingLists = new Set<string>();
export const viciListRefillRunning = (listId: string): boolean => refillingLists.has(listId);

/**
 * Sends the details again for every batch that was loaded into one VICIdial list, one batch
 * after the other, so a whole list is repaired with one press. Stops at the first batch that
 * VICIdial refuses; what was done stays done, and pressing again continues.
 */
export async function startViciRefillList(
  db: Db,
  config: Pick<Config, "viciApi" | "externalWritesEnabled">,
  fetchImpl: FetchLike,
  input: { user: User; listId: string },
): Promise<{ batches: number; leads: number }> {
  assertExternalWritesEnabled(config);
  if (!config.viciApi) throw new ViciLoadError("VICIdial is not connected.");
  const list = (await refillLists(db)).find((item) => item.listId === input.listId);
  if (!list || list.batches.length === 0) throw new ViciLoadError("No batch loaded into that list has details left to send.");
  if (refillingLists.has(list.listId)) throw new ViciLoadError("The details of this list are being sent right now.");
  refillingLists.add(list.listId);
  const work = (async () => {
    try {
      for (const batchId of list.batches) {
        await startViciRefill(db, config, fetchImpl, { user: input.user, batchId });
        while (refilling.has(batchId)) await new Promise((resolve) => setTimeout(resolve, 50));
        const stopped = await one<{ error: string | null }>(db, "SELECT result_json->'refill'->>'error' AS error FROM export_batches WHERE id = $1", [batchId]);
        if (stopped?.error) break;
      }
    } catch (error) {
      if (!(error instanceof ExportError)) console.error(`[vici] sending the details of list ${list.listId} again failed`, error);
    } finally {
      refillingLists.delete(list.listId);
    }
  })();
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
  return { batches: list.batches.length, leads: list.left };
}
// ---- Loading a list's leads into another list -----------------------------------------------

/** How many leads this app loaded into one list are now in another list, by that other list. */
export async function movedCounts(db: Db, fromListId: string): Promise<{ listId: string; n: number }[]> {
  return many<{ listId: string; n: number }>(
    db,
    `SELECT b.vici_list_id AS "listId", count(*)::int AS n
       FROM export_batches e JOIN export_batch_leads b ON b.batch_id = e.id
      WHERE e.result_json->>'listId' = $1 AND b.vici_list_id IS NOT NULL
      GROUP BY 1 ORDER BY 1`,
    [fromListId],
  );
}

/**
 * Adds every lead the app loaded into one VICIdial list to another list, as new leads, batch
 * after batch (asked for by Ericah on 10 Dec 2026: list 999928 kept one letter of every custom
 * field for 5,617 leads, and writing onto the same leads did not repair it). An admin starts it
 * and names the list.
 *   - A lead that was already called in the old list stays there, with its history, and is not
 *     added again (the dialer team asked on 9 Dec 2026 that history and dispositions stay).
 *     When the old list no longer exists in VICIdial, every lead is added.
 *   - VICIdial's duplicate check looks at the new list only: every number is in the old list.
 *     So pressing again after a stop is safe; a lead already in the new list is found there.
 *   - Every lead is read back after it is added. A field cut short is written once more; if it is
 *     still cut short the run stops at that one lead, before the rest of the list goes the same way.
 * The old list is not touched. Nothing is deleted.
 */
export async function startViciMoveList(
  db: Db,
  config: Pick<Config, "viciApi" | "externalWritesEnabled">,
  fetchImpl: FetchLike,
  input: { user: User; fromListId: string; toListId: string },
): Promise<{ batches: number; leads: number; listId: string; fieldsAdded: string[] }> {
  assertExternalWritesEnabled(config);
  const api = config.viciApi;
  if (!api) throw new ViciLoadError("VICIdial is not connected.");
  const from = input.fromListId.trim();
  if (refillingLists.has(from)) throw new ViciLoadError("This list is being worked on right now.");
  let plan = await planViciLoad(db, fetchImpl, api, input.toListId);
  if (plan.listId === from) throw new ViciLoadError(`The leads are in list ${from} now. Name another list.`);
  // The old list was deleted in VICIdial (999928 was, on 10 Dec 2026): a called lead has nowhere
  // to stay, so every lead is added to the new list.
  let oldListThere = true;
  try {
    oldListThere = (await viciListInfo(fetchImpl, api, from)) !== null;
  } catch (error) {
    if (error instanceof ViciError) throw new ViciLoadError(error.message);
    throw error;
  }
  const WHERE = "b.vici_result = 'added' AND b.vici_lead_id IS NOT NULL AND b.vici_list_id IS DISTINCT FROM $2";
  const batchIds = (
    await many<{ id: number }>(
      db,
      `SELECT DISTINCT e.id FROM export_batches e JOIN export_batch_leads b ON b.batch_id = e.id
        WHERE e.status = 'done' AND e.result_json->>'loadedAt' IS NOT NULL AND e.result_json->>'listId' = $1 AND ${WHERE} ORDER BY e.id`,
      [from, plan.listId],
    )
  ).map((row) => row.id);
  if (batchIds.length === 0) throw new ViciLoadError(`No lead this app loaded into list ${from} is left to load into list ${plan.listId}.`);
  if (batchIds.some((id) => refilling.has(id))) throw new ViciLoadError("The details of a batch in this list are being sent right now.");
  refillingLists.add(from);
  const fieldsAdded: string[] = [];
  let total = 0;
  try {
    // The new list gets the custom fields it lacks, 255 characters long, before the first lead.
    try {
      const have = plan.filled.length + plan.empty.length;
      for (const [at, field] of plan.missing.entries()) {
        await viciAddListCustomField(fetchImpl, api, { listId: plan.listId, label: field.label, name: field.name, size: field.size, max: field.max, rank: have + at + 1 });
        fieldsAdded.push(field.label);
      }
      if (fieldsAdded.length > 0) {
        await logAudit(db, input.user, "export.vici_fields_added", `vici_list:${plan.listId}`, { listId: plan.listId, fields: fieldsAdded });
        plan = await planViciLoad(db, fetchImpl, api, input.toListId);
        const still = plan.missing.map((field) => field.label);
        if (still.length > 0) throw new ViciError(`VICIdial said it added ${still.join(", ")} to list ${plan.listId}, but the list still does not show them. Check the list in VICIdial, then press again.`);
      }
    } catch (error) {
      if (error instanceof ViciError) throw new ViciLoadError(`${error.message} No lead was sent.`);
      throw error;
    }
    // Every lead not yet in the new list is done again, whatever an earlier run said about it.
    for (const id of batchIds) {
      await db.query(`UPDATE export_batch_leads b SET vici_refilled_at = NULL, vici_refill_note = NULL WHERE b.batch_id = $1 AND ${WHERE}`, [id, plan.listId]);
      total += (await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM export_batch_leads b WHERE b.batch_id = $1 AND ${WHERE}`, [id, plan.listId]))?.n ?? 0;
    }
    await logAudit(db, input.user, "export.vici_move_started", `vici_list:${from}`, { fromListId: from, toListId: plan.listId, batches: batchIds, leads: total, fieldsAdded });
  } catch (error) {
    refillingLists.delete(from);
    throw error;
  }

  const to = plan;
  const custom = new Set(to.filled.map(([label]) => label));
  const proven = new Set<string>();
  let troubled = 0;
  type Moved = { leadId: string | null; note: string | null };

  // One lead: left where it is when it was called, else added to the new list and read back.
  const moveOne = async (lead: BatchLead, row: string[], oldId: string): Promise<Moved> => {
    const calls = oldListThere ? await viciLeadCalls(fetchImpl, api, oldId) : null;
    if (calls !== null && calls > 0) return { leadId: null, note: `Called ${calls} time(s) in list ${from}, so it stays there with its call history.` };
    const all = viciFields(lead, row, to);
    if (!all) return { leadId: null, note: "Not a US or Canadian ten-digit number." };
    const added = await viciAddLead(fetchImpl, api, all, "DUPLIST");
    // Added, but under an ID the app cannot read: it could not be checked, so the run stops here.
    if (added.result === "added" && !added.leadId) throw new ViciError(`${added.note} Stopped at this one lead, because it cannot be read back. Send this line to whoever looks after the app.`);
    if (added.result === "refused" || !added.leadId) return { leadId: null, note: added.note ?? "VICIdial did not add it and gave no reason." };
    const newId = added.leadId;
    const values = Object.entries(all).filter(([label]) => custom.has(label)).map(([label, text]) => [label, text.trim()] as const).filter(([, text]) => text.length >= 2);
    const [checkLabel, checkValue] = values.reduce<readonly [string, string]>((best, entry) => (entry[1].length > best[1].length ? entry : best), ["", ""]);
    const toRead = checkLabel ? [[checkLabel, checkValue] as const, ...values.filter(([label]) => label !== checkLabel && !proven.has(label))] : [];
    for (let round = 1; round <= 2; round += 1) {
      let short: { label: string; kept: string } | null = null;
      for (const [label, value] of toRead) {
        const kept = (await viciLeadField(fetchImpl, api, newId, label))?.trim() ?? "";
        if (wholeEnough(kept, value)) proven.add(label);
        else if (!short) short = { label, kept };
      }
      if (!short) return { leadId: newId, note: null };
      if (round === 1) {
        // Written once more onto the new lead, in case only the add cuts values short.
        await viciUpdateLead(fetchImpl, api, newId, { ...Object.fromEntries(values), vendor_lead_code: `LE${lead.id}` });
        continue;
      }
      throw new ViciError(
        short.kept.length === 0
          ? `List ${to.listId} keeps nothing in the custom field "${short.label}": lead ${newId} was added and written once more, and the field is still empty. Stopped at this one lead. Check that list's custom fields in VICIdial (Admin > Custom Fields), then press again.`
          : `List ${to.listId} keeps only ${short.kept.length} character(s) of the custom field "${short.label}": lead ${newId} was added and written once more, and the field reads "${short.kept}". Stopped at this one lead. Set the max length of that list's custom fields to ${FIELD_MAX} in VICIdial (Admin > Custom Fields), then press again.`,
      );
    }
    return { leadId: newId, note: null };
  };

  const work = (async () => {
    let current = batchIds[0]!;
    let error: string | null = null;
    let moved = 0;
    try {
      for (const batchId of batchIds) {
        current = batchId;
        refilling.add(batchId);
        try {
          await db.query("UPDATE export_batches SET result_json = result_json || $2::jsonb WHERE id = $1", [
            batchId,
            JSON.stringify({ refill: { startedAt: new Date().toISOString(), by: input.user.email, toListId: to.listId } }),
          ]);
          const leads = await getBatchLeads(db, batchId);
          const rows = batchRows(leads, await getBatchOriginals(db, batchId));
          const todo = new Map(
            (await many<{ lead_id: number; vici_lead_id: string }>(db, `SELECT b.lead_id, b.vici_lead_id FROM export_batch_leads b WHERE b.batch_id = $1 AND ${WHERE}`, [batchId, to.listId])).map((row) => [row.lead_id, row.vici_lead_id]),
          );
          for (const [at, lead] of leads.entries()) {
            const oldId = todo.get(lead.id);
            if (!oldId) continue;
            let outcome: Moved | null = null;
            for (let attempt = 1; !outcome; attempt += 1) {
              try {
                outcome = await moveOne(lead, rows[at]!, oldId);
                troubled = 0;
              } catch (failure) {
                if (!(failure instanceof ViciError) || !/could not be reached|HTTP 5/i.test(failure.message)) throw failure;
                if (attempt >= 3) {
                  troubled += 1;
                  if (troubled >= 5) throw new ViciError(`${failure.message.replace(/\.$/, "")}, for ${troubled} leads in a row. VICIdial looks to be down or overloaded; press again later.`);
                  outcome = { leadId: null, note: `${failure.message.replace(/\.$/, "")}, three times, for this lead only. The others went on.` };
                  break;
                }
                await new Promise((resolve) => setTimeout(resolve, RETRY_WAIT_MS * attempt));
              }
            }
            if (outcome.leadId) {
              moved += 1;
              await db.query(
                "UPDATE export_batch_leads SET vici_old_lead_id = coalesce(vici_old_lead_id, vici_lead_id), vici_lead_id = $3, vici_list_id = $4, vici_refilled_at = now(), vici_refill_note = NULL WHERE batch_id = $1 AND lead_id = $2",
                [batchId, lead.id, outcome.leadId, to.listId],
              );
            } else {
              await db.query("UPDATE export_batch_leads SET vici_refilled_at = NULL, vici_refill_note = $3 WHERE batch_id = $1 AND lead_id = $2", [batchId, lead.id, outcome.note]);
            }
          }
          await db.query("UPDATE export_batches SET result_json = result_json || $2::jsonb WHERE id = $1", [
            batchId,
            JSON.stringify({ refill: { finishedAt: new Date().toISOString(), by: input.user.email, toListId: to.listId, error: null } }),
          ]);
        } finally {
          refilling.delete(batchId);
        }
      }
    } catch (failure) {
      if (!(failure instanceof ViciError)) console.error(`[vici] loading list ${from} into list ${to.listId} failed`, failure);
      error = failure instanceof ViciError ? failure.message : "Something went wrong on our side, and it has been logged.";
      await db
        .query("UPDATE export_batches SET result_json = result_json || $2::jsonb WHERE id = $1", [
          current,
          JSON.stringify({ refill: { finishedAt: new Date().toISOString(), by: input.user.email, toListId: to.listId, error } }),
        ])
        .catch((failed) => console.error(`[vici] batch ${current}: could not record the result`, failed));
    } finally {
      refillingLists.delete(from);
    }
    await logAudit(db, input.user, error ? "export.vici_move_stopped" : "export.vici_moved", `vici_list:${from}`, { fromListId: from, toListId: to.listId, moved, error }).catch(() => undefined);
  })();
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
  return { batches: batchIds.length, leads: total, listId: to.listId, fieldsAdded };
}
