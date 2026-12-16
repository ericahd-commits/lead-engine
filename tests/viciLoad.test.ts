import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/adapters/octoparse.js";
import { decideApproval, requestApproval } from "../src/approvals.js";
import { testConfig } from "../src/config.js";
import { one, type Db } from "../src/db/db.js";
import { createBatch, downloadBatch } from "../src/exports.js";
import { decideLeads } from "../src/reviews.js";
import { loadTargets, missingFields, planViciLoad, releaseInterruptedViciLoads, refillCounts, movedCounts, refillLists, startViciLoad, startViciMoveList, startViciRefill, startViciRefillList, viciLoadsIdle } from "../src/viciLoad.js";
import { taskLoads } from "../src/scrapeDays.js";
import type { User } from "../src/auth.js";
import { addUser, freshDb, importCsv, leadStatuses, oneBatch } from "./helpers.js";

const api = { url: "https://dialer.example.test/vicidial/non_agent_api.php", user: "leadengine", pass: "s3cret-pass" };
const OFF = testConfig({ viciApi: api });
const ON = testConfig({ viciApi: api, externalWritesEnabled: true });
const CSV =
  "Name,Phone,Address,City,State,Zip,Website\n" +
  "Alpha Gym & Spa,937-555-0101,12 Main St,Dayton,OH,45402,https://alphagym.com\n" +
  "Beta Spa,937-555-0102,5 Oak Ave,Dayton,OH,45402,\n" +
  "Gamma Salon,937-555-0103,9 Elm Rd,Dayton,OH,45402,\n";

// A stand-in for the dialer. Beta's number is already there; Gamma's is one VICIdial will not take.
// keepNew: how many characters the second list (400004) keeps on an add; everything when left out.
// old: what the dialer already holds, by lead ID. inNew: the number is in the second list already.
function fakeVici(options: { failAt?: number; refuseFields?: boolean; noUpdate?: boolean; newIds?: boolean; keep?: number; keepNew?: number; gone?: boolean; old?: Record<string, Record<string, string>>; inNew?: boolean } = {}): { read: string[]; fetchImpl: FetchLike; added: Record<string, string>[]; fields: Record<string, string>[]; updated: Record<string, string>[]; widened: string[] } {
  const added: Record<string, string>[] = [];
  const fields: Record<string, string>[] = [];
  const updated: Record<string, string>[] = [];
  const widened: string[] = [];
  const read: string[] = [];
  // What the dialer holds per lead ID. A load keeps one letter, as the first real list did; an
  // update keeps everything unless `keep` says the fields are still that short.
  const stored = new Map<string, Record<string, string>>(Object.entries(options.old ?? {}));
  const cut = (values: Record<string, string>, keep: number | undefined) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, keep === undefined ? value : value.slice(0, keep)]));
  // The list's custom fields, which grow as the app adds the ones it wants.
  const listFields = ["business", "website", "googlestars", "fbadlink", "GmapLink"];
  let adds = 0;
  const fetchImpl: FetchLike = async (url) => {
    const query = new URL(String(url)).searchParams;
    const fn = query.get("function");
    if (fn === "list_info") {
      if (query.get("list_id") === "400004") return new Response("400004|Gyms Ohio 2|C005|N||2026-12-10 09:00:00|2099-12-31|0|", { status: 200 });
      return new Response(query.get("list_id") === "400003" && !options.gone ? "400003|Gyms Ohio|C005|N||2026-12-01 10:34:05|2099-12-31|0|" : `ERROR: list_info LIST DOES NOT EXIST: |leadengine|${query.get("list_id")}`, { status: 200 });
    }
    if (fn === "list_custom_fields") return new Response(`${query.get("list_id")}|Gyms Ohio|C005|N|||${listFields.join(" ")}`, { status: 200 });
    if (fn === "lead_field_info") {
      read.push(query.get("lead_id")!);
      const lead = stored.get(query.get("lead_id")!);
      if (!lead) return new Response("ERROR: lead_field_info LEAD NOT FOUND - leadengine||", { status: 200 });
      return new Response(lead[query.get("field_name")!] ?? "", { status: 200 });
    }
    if (fn === "update_lead") {
      updated.push(Object.fromEntries(query));
      // newIds: the list was emptied and loaded again, so the old lead IDs are gone.
      if (options.newIds && query.get("lead_id")) return new Response(`ERROR: update_lead NO MATCHES FOUND IN THE SYSTEM - leadengine|${query.get("lead_id")}||`, { status: 200 });
      if (options.noUpdate) return new Response("ERROR: update_lead USER DOES NOT HAVE PERMISSION TO UPDATE LEADS IN THE SYSTEM - leadengine|0", { status: 200 });
      // A lead found by its phone number has the ID the second load gave it.
      const id = query.get("lead_id") ?? "200001";
      stored.set(id, { ...stored.get(id), ...cut(Object.fromEntries(query), options.keep) });
      return new Response(`SUCCESS: update_lead LEAD HAS BEEN UPDATED - leadengine|${id}\nNOTICE: update_lead CUSTOM FIELDS VALUES UPDATED - 9375550101|${id}|400003`, { status: 200 });
    }
    if (fn === "update_list" && query.get("custom_fields_update") === "Y") {
      widened.push(`${query.get("field_label")}=${query.get("field_max")}`);
      return new Response(`NOTICE: update_list UPDATE CUSTOM FIELD COMMAND SENT - leadengine|400003|${query.get("field_label")}|TEXT|SUCCESS: Field updated|`, { status: 200 });
    }
    if (fn === "update_list") {
      fields.push(Object.fromEntries(query));
      if (options.refuseFields) {
        return new Response("NOTICE: update_list USER DOES NOT HAVE PERMISSION TO MODIFY CUSTOM FIELDS, THIS IS AN OPTIONAL FIELD - leadengine|400003||0", { status: 200 });
      }
      listFields.push(query.get("field_label")!);
      return new Response(`NOTICE: update_list ADD CUSTOM FIELD COMMAND SENT - leadengine|400003|${query.get("field_label")}|TEXT|SUCCESS: Field added|`, { status: 200 });
    }
    expect(fn).toBe("add_lead");
    adds += 1;
    if (options.failAt === adds) return new Response("down", { status: 502 });
    const phone = query.get("phone_number")!;
    added.push(Object.fromEntries(query));
    if (phone === "9375550102") return new Response(`ERROR: add_lead DUPLICATE PHONE NUMBER IN SYSTEM - ${phone}|999901|8765444|999901`, { status: 200 });
    if (phone === "9375550103") return new Response(`ERROR: add_lead INVALID PHONE NUMBER PREFIX - ${phone}|leadengine`, { status: 200 });
    if (query.get("list_id") === "400004") {
      if (options.inNew) {
        stored.set("300001", { business: "A" });
        return new Response(`ERROR: add_lead DUPLICATE PHONE NUMBER IN LIST - ${phone}|400004|300001`, { status: 200 });
      }
      stored.set("300001", cut(Object.fromEntries(query), options.keepNew));
      // As the live dialer answers: phone|list|lead ID|time zone, with no user in it.
      return new Response(`SUCCESS: add_lead LEAD HAS BEEN ADDED - ${phone}|400004|300001|-5\nNOTICE: add_lead CUSTOM FIELDS VALUES ADDED - ${phone}|300001|400004`, { status: 200 });
    }
    stored.set("193715", cut(Object.fromEntries(query), 1));
    return new Response(`SUCCESS: add_lead LEAD HAS BEEN ADDED - ${phone}|leadengine|400003|193715|-5\nNOTICE: add_lead CUSTOM FIELDS VALUES ADDED - ${phone}|193715|400003`, { status: 200 });
  };
  return { fetchImpl, added, fields, updated, widened, read };
}

async function batch(db: Db, reviewer: User): Promise<{ batchId: number; runId: number }> {
  const { runId } = await importCsv(db, reviewer, CSV);
  const leadIds = (await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [runId])).rows.map((row) => row.id);
  await decideLeads(db, { user: reviewer, leadIds, decision: "approve", reason: null });
  await oneBatch(db);
  const { batchId } = await createBatch(db, { user: reviewer, name: "Week 49", targetRef: null, runId: null });
  return { batchId, runId };
}

describe("loading a batch into VICIdial", () => {
  it("offers every list by campaign, except the do-not-call lists", async () => {
    const db = await freshDb();
    const all: FetchLike = async (url) => {
      expect(new URL(String(url)).searchParams.get("list_id")).toBe("---ALL---");
      return new Response(
        "999901|Z-DNC|C005|N|||business\n400003|Vets NJ|C005|Y|2026-12-01 10:34:05||business website\n1048|Gyms Ohio|C007|N|||\n400001|Dentists TX|C005|Y|||business",
        { status: 200 },
      );
    };
    expect(await loadTargets(db, all, { ...api, url: "https://other.example.test/non_agent_api.php" })).toEqual([
      { listId: "400001", name: "Dentists TX", campaignId: "C005", active: true, fields: ["business"] },
      { listId: "400003", name: "Vets NJ", campaignId: "C005", active: true, fields: ["business", "website"] },
      { listId: "1048", name: "Gyms Ohio", campaignId: "C007", active: false, fields: [] },
    ]);
    // VICIdial refusing means the page asks for a list ID instead.
    const refused: FetchLike = async () => new Response("ERROR: list_custom_fields USER DOES NOT HAVE PERMISSION TO MODIFY LISTS - leadengine", { status: 200 });
    expect(await loadTargets(db, refused, { ...api, url: "https://refused.example.test/non_agent_api.php" })).toBeNull();
    await db.close();
  });

  it("needs the server switch and an admin's approval, then adds each lead and records what happened to it", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId, runId } = await batch(db, reviewer);
    const { fetchImpl, added, fields } = fakeVici();

    // Reading the list changes nothing and shows where the fields go, and which fields the list
    // still lacks for the values the app sends.
    const plan = await planViciLoad(db, fetchImpl, api, "400003");
    expect(plan).toMatchObject({ listId: "400003", listName: "Gyms Ohio", campaignId: "C005", empty: ["fbadlink"] });
    expect(plan.filled).toEqual([
      ["business", "GOOGLE_TITLE"],
      ["website", "WEBSITE"],
      ["googlestars", "GOOGLE_TOTALSCORE"],
      ["GmapLink", "GMAP_LINK"],
    ]);
    expect(plan.missing.map((field) => field.label)).toEqual(["googlereviewscount", "Last30Days", "1StarReviews", "category"]);
    expect(fields).toHaveLength(0);
    // A list that holds the same value under another label is not given a second field for it.
    expect(missingFields(["Business_Name", "googlerating", "reviewscount", "GoogleCategory"]).map((field) => field.label)).toEqual(["website", "Last30Days", "1StarReviews", "GmapLink"]);
    expect(missingFields(["business", "website", "googlestars", "googlereviewscount", "Last30Days", "1StarReviews", "category", "GmapLink"])).toEqual([]);
    await expect(planViciLoad(db, fetchImpl, api, "123")).rejects.toThrow("VICIdial has no list 123");
    // 999901 is one of the lists kept as do-not-call lists.
    await expect(planViciLoad(db, fetchImpl, api, "999901")).rejects.toThrow("do-not-call list");

    await expect(startViciLoad(db, OFF, fetchImpl, { user: admin, batchId, listId: "400003" })).rejects.toThrow("External writes are switched off");
    await expect(startViciLoad(db, ON, fetchImpl, { user: admin, batchId, listId: "400003" })).rejects.toThrow("not been approved");
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await expect(startViciLoad(db, ON, fetchImpl, { user: admin, batchId, listId: "400003" })).rejects.toThrow("not been approved");
    expect(added).toHaveLength(0);

    await decideApproval(db, ON, { user: admin, approvalId, approve: true });
    // An API user without "Custom Fields Modify" is told so before any lead goes; the batch is untouched.
    const refusing = fakeVici({ refuseFields: true });
    await expect(startViciLoad(db, ON, refusing.fetchImpl, { user: admin, batchId, listId: "400003" })).rejects.toThrow(
      'the API user does not have the "Custom Fields Modify" option',
    );
    expect(refusing.added).toHaveLength(0);
    expect(refusing.fields).toHaveLength(1);

    // The missing fields are added to the list first, one call each, ranked after the fields it has.
    const started = await startViciLoad(db, ON, fetchImpl, { user: admin, batchId, listId: "400003" });
    expect(started.leads).toBe(3);
    expect(started.fieldsAdded).toEqual(["googlereviewscount", "Last30Days", "1StarReviews", "category"]);
    expect(fields.map((call) => [call.function, call.custom_fields_add, call.list_id, call.field_label, call.field_type, call.field_rank])).toEqual([
      ["update_list", "Y", "400003", "googlereviewscount", "TEXT", "6"],
      ["update_list", "Y", "400003", "Last30Days", "TEXT", "7"],
      ["update_list", "Y", "400003", "1StarReviews", "TEXT", "8"],
      ["update_list", "Y", "400003", "category", "TEXT", "9"],
    ]);
    expect(started.plan.missing).toEqual([]);
    expect(started.plan.filled.map(([field]) => field)).toContain("category");
    await viciLoadsIdle();

    expect(added).toHaveLength(3);
    expect(added[0]).toMatchObject({
      function: "add_lead",
      duplicate_check: "DUPSYS",
      custom_fields: "Y",
      list_id: "400003",
      phone_number: "9375550101",
      phone_code: "1",
      address1: "12 Main St",
      city: "Dayton",
      state: "OH",
      postal_code: "45402",
      vendor_lead_code: "LE1",
      // No ampersand reaches VICIdial.
      business: "Alpha Gym and Spa",
    });
    expect(added[0]!.website).toContain("alphagym.com");
    // Nothing is known for these, so they are not sent at all.
    expect(added[0]).not.toHaveProperty("googlestars");
    expect(added[0]).not.toHaveProperty("fbadlink");

    expect(await leadStatuses(db, runId)).toEqual([
      { name: "Alpha Gym & Spa", status: "exported", reason: null },
      { name: "Beta Spa", status: "in_vici", reason: "Already in VICIdial when the batch was loaded (VICIdial lead 8765444)" },
      { name: "Gamma Salon", status: "rejected", reason: "VICIdial did not take this lead: INVALID PHONE NUMBER PREFIX" },
    ]);
    const done = (await one<{ status: string; result_json: Record<string, unknown> }>(db, "SELECT status, result_json FROM export_batches WHERE id = $1", [batchId]))!;
    expect(done.status).toBe("done");
    expect(done.result_json).toMatchObject({ target: "vicidial", listId: "400003", listName: "Gyms Ohio", added: 1, duplicate: 1, refused: 1, loadedBy: admin.email });
    expect((await db.query("SELECT vici_result, vici_lead_id FROM export_batch_leads WHERE batch_id = $1 ORDER BY lead_id", [batchId])).rows).toEqual([
      { vici_result: "added", vici_lead_id: "193715" },
      { vici_result: "duplicate", vici_lead_id: "8765444" },
      { vici_result: "refused", vici_lead_id: null },
    ]);
    expect((await one<{ status: string }>(db, "SELECT status FROM approvals WHERE id = $1", [approvalId]))!.status).toBe("used");
    const audit = (await db.query<{ action: string }>("SELECT action FROM audit_log")).rows.map((row) => row.action);
    expect(audit).toEqual(expect.arrayContaining(["export.vici_load_started", "export.vici_loaded"]));

    // It is not loaded a second time, and the file is still there as a record.
    await expect(startViciLoad(db, ON, fetchImpl, { user: admin, batchId, listId: "400003" })).rejects.toThrow("already been loaded into VICIdial list 400003");
    expect((await downloadBatch(db, ON, { user: admin, batchId })).csv).toContain("Alpha Gym");
    expect(added).toHaveLength(3);
    await db.close();
  });

  it("can still be loaded after its file was downloaded, once, leaving out a lead that has been held back since", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId, runId } = await batch(db, reviewer);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, ON, { user: admin, approvalId, approve: true });
    expect((await downloadBatch(db, ON, { user: admin, batchId })).csv).toContain("Alpha Gym");
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["exported", "exported", "exported"]);
    // The leads came from an Octoparse task. A downloaded file alone does not tick the task as completed.
    await db.query("UPDATE runs SET file_name = 'octoparse-t9.csv' WHERE id = $1", [runId]);
    expect((await taskLoads(db)).get("t9")).toEqual({ leads: 3, waiting: 0, sent: 0, done: false });
    // Gamma was found on a do-not-call list after the download.
    await db.query("UPDATE leads SET status = 'blocked_dnc', status_reason = 'On a DNC list' WHERE business_name = 'Gamma Salon'");

    const { fetchImpl, added } = fakeVici();
    expect((await startViciLoad(db, ON, fetchImpl, { user: admin, batchId, listId: "400003" })).leads).toBe(3);
    await viciLoadsIdle();
    expect(added.map((lead) => lead.phone_number)).toEqual(["9375550101", "9375550102"]);
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["exported", "in_vici", "blocked_dnc"]);
    const done = (await one<{ status: string; result_json: Record<string, unknown> }>(db, "SELECT status, result_json FROM export_batches WHERE id = $1", [batchId]))!;
    expect(done.status).toBe("done");
    // The record of the download is kept next to the record of the load.
    expect(done.result_json).toMatchObject({ exportedBy: admin.email, loadedBy: admin.email, listId: "400003", added: 1, duplicate: 1, refused: 1 });
    await expect(startViciLoad(db, ON, fetchImpl, { user: admin, batchId, listId: "400003" })).rejects.toThrow("already been loaded");
    expect((await downloadBatch(db, ON, { user: admin, batchId })).csv).toContain("Alpha Gym");
    // Loaded into VICIdial with nothing left on the way: the task ticks itself. A newer pull that
    // still needs its columns matched, or a lead back in review, unticks it.
    expect((await taskLoads(db)).get("t9")).toEqual({ leads: 3, waiting: 0, sent: 2, done: true });
    await db.query("UPDATE leads SET status = 'in_review' WHERE business_name = 'Gamma Salon'");
    expect((await taskLoads(db)).get("t9")).toEqual({ leads: 3, waiting: 1, sent: 2, done: false });
    await db.close();
  });

  it("stops when VICIdial fails, and continues with only the leads not yet sent", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId, runId } = await batch(db, reviewer);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, ON, { user: admin, approvalId, approve: true });

    const broken = fakeVici({ failAt: 2 });
    await startViciLoad(db, ON, broken.fetchImpl, { user: admin, batchId, listId: "400003" });
    await viciLoadsIdle();
    const stopped = (await one<{ status: string; result_json: { lastError: string } }>(db, "SELECT status, result_json FROM export_batches WHERE id = $1", [batchId]))!;
    expect(stopped.status).toBe("approved");
    expect(stopped.result_json.lastError).toContain("1 of 3 lead(s) were sent before it stopped");
    // No lead changes status until the whole batch is through.
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["approved", "approved", "approved"]);

    // A restart in the middle of a load leaves the batch ready to continue.
    await db.query("UPDATE export_batches SET status = 'running' WHERE id = $1", [batchId]);
    await releaseInterruptedViciLoads(db);

    const working = fakeVici();
    await expect(startViciLoad(db, ON, working.fetchImpl, { user: admin, batchId, listId: "400009" })).rejects.toThrow("VICIdial has no list 400009");
    expect((await startViciLoad(db, ON, working.fetchImpl, { user: admin, batchId, listId: "400003" })).leads).toBe(2);
    await viciLoadsIdle();
    expect(working.added.map((lead) => lead.phone_number)).toEqual(["9375550102", "9375550103"]);
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["exported", "in_vici", "rejected"]);
    await db.close();
  });

  it("makes custom fields 255 characters long, and can write a loaded batch's details onto the same leads again", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId } = await batch(db, reviewer);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, ON, { user: admin, approvalId, approve: true });
    const vici = fakeVici();
    // Not possible before the batch is in VICIdial.
    await expect(startViciRefill(db, ON, vici.fetchImpl, { user: admin, batchId })).rejects.toThrow("Only a batch that was loaded");
    await startViciLoad(db, ON, vici.fetchImpl, { user: admin, batchId, listId: "400003" });
    await viciLoadsIdle();
    // A list that was only loaded is listed, but not as a repair that was started and cut off.
    expect(await refillLists(db)).toMatchObject([{ listId: "400003", started: false, total: 1, left: 1, stopped: null }]);
    // Every field the app adds says how many characters it keeps. Left out, VICIdial keeps one.
    expect(vici.fields.length).toBeGreaterThan(0);
    expect(vici.fields.every((field) => field.field_max === "255")).toBe(true);

    await expect(startViciRefill(db, OFF, vici.fetchImpl, { user: admin, batchId })).rejects.toThrow();
    const started = await startViciRefill(db, ON, vici.fetchImpl, { user: admin, batchId });
    await viciLoadsIdle();
    // Only Alpha was added by the load, so only Alpha is updated, by its VICIdial lead ID.
    expect(started.leads).toBe(1);
    expect(vici.widened).toContain("business=255");
    expect(vici.widened).toContain("GmapLink=255");
    expect(vici.updated).toHaveLength(1);
    expect(vici.updated[0]).toMatchObject({ lead_id: "193715", search_method: "LEAD_ID", insert_if_not_found: "N", custom_fields: "Y", business: "Alpha Gym and Spa", website: "https://alphagym.com" });
    // Nothing but the custom fields and the app's own lead number: no phone, no list, no status.
    expect(vici.updated[0]!.phone_number).toBeUndefined();
    expect(vici.updated[0]!.list_id).toBeUndefined();
    expect(vici.added).toHaveLength(3);
    expect(await refillCounts(db, batchId)).toEqual({ total: 1, updated: 1, failed: 0 });
    // The whole list at once: nothing is left for it now, and after a reset it does every batch.
    expect(await refillLists(db)).toEqual([{ listId: "400003", listName: "Gyms Ohio", batches: [], started: true, total: 1, left: 0, failed: 0, reasons: [], stopped: null }]);
    await expect(startViciRefillList(db, ON, vici.fetchImpl, { user: admin, listId: "400003" })).rejects.toThrow("No batch loaded into that list");
    await db.query("UPDATE export_batch_leads SET vici_refilled_at = NULL WHERE batch_id = $1", [batchId]);
    // The lead was read back before and after the update. It holds the whole value now.
    // Every field the lead has a value for was read back after the update.
    const firstReads = vici.read.length;
    expect(firstReads).toBeGreaterThan(1);
    expect(await startViciRefillList(db, ON, vici.fetchImpl, { user: admin, listId: "400003" })).toEqual({ batches: 1, leads: 1 });
    await viciLoadsIdle();
    // A lead that already holds the whole value is counted as done without being written again.
    expect(vici.updated).toHaveLength(1);
    expect(vici.read.length).toBeGreaterThan(firstReads);
    expect(await refillCounts(db, batchId)).toEqual({ total: 1, updated: 1, failed: 0 });
    // A second press has nothing left to send.
    expect((await startViciRefill(db, ON, vici.fetchImpl, { user: admin, batchId })).leads).toBe(0);
    await viciLoadsIdle();
    expect(vici.updated).toHaveLength(1);

    // A lead whose VICIdial ID is gone is found by its phone number, in the same list only.
    await db.query("UPDATE export_batch_leads SET vici_refilled_at = NULL WHERE batch_id = $1", [batchId]);
    const reloaded = fakeVici({ newIds: true });
    await startViciRefill(db, ON, reloaded.fetchImpl, { user: admin, batchId });
    await viciLoadsIdle();
    expect(reloaded.updated).toHaveLength(2);
    expect(reloaded.updated[1]).toMatchObject({ phone_number: "9375550101", search_method: "PHONE_NUMBER", search_location: "LIST", list_id: "400003", insert_if_not_found: "N", business: "Alpha Gym and Spa" });
    expect(reloaded.updated[1]!.lead_id).toBeUndefined();
    // Read back under the ID the lead has now.
    expect(new Set(reloaded.read)).toEqual(new Set(["193715", "200001"]));
    expect(reloaded.read.at(-1)).toBe("200001");
    expect(await refillCounts(db, batchId)).toEqual({ total: 1, updated: 1, failed: 0 });

    // VICIdial says "updated" but still keeps one letter: the lead is not counted as done, and
    // the run stops and says so. This is what happened to 5,616 leads on 9 Dec 2026.
    await db.query("UPDATE export_batch_leads SET vici_refilled_at = NULL WHERE batch_id = $1", [batchId]);
    const narrow = fakeVici({ keep: 1 });
    await startViciRefill(db, ON, narrow.fetchImpl, { user: admin, batchId });
    await viciLoadsIdle();
    expect(narrow.updated).toHaveLength(1);
    expect(await refillCounts(db, batchId)).toEqual({ total: 1, updated: 0, failed: 0 });
    const cutShort = (await one<{ result_json: { refill: { error: string } } }>(db, "SELECT result_json FROM export_batches WHERE id = $1", [batchId]))!.result_json;
    expect(cutShort.refill.error).toContain("still keeps only 1 character(s)");
    expect(cutShort.refill.error).toContain('reads "h"');

    // A field the list keeps a long start of (a website cut at 100 characters, say) is how the
    // list was set up, not the fault: the lead counts as done and the run goes on.
    await db.query("UPDATE export_batch_leads SET vici_refilled_at = NULL WHERE batch_id = $1", [batchId]);
    const capped = fakeVici({ keep: 30 });
    await startViciRefill(db, ON, capped.fetchImpl, { user: admin, batchId });
    await viciLoadsIdle();
    expect(await refillCounts(db, batchId)).toEqual({ total: 1, updated: 1, failed: 0 });
    expect((await one<{ error: string | null }>(db, "SELECT result_json->'refill'->>'error' AS error FROM export_batches WHERE id = $1", [batchId]))!.error).toBeNull();

    // An API user that may not change leads: it stops and says what to turn on.
    await db.query("UPDATE export_batch_leads SET vici_refilled_at = NULL WHERE batch_id = $1", [batchId]);
    const closed = fakeVici({ noUpdate: true });
    await startViciRefill(db, ON, closed.fetchImpl, { user: admin, batchId });
    await viciLoadsIdle();
    const result = (await one<{ result_json: { refill: { error: string } } }>(db, "SELECT result_json FROM export_batches WHERE id = $1", [batchId]))!.result_json;
    expect(result.refill.error).toContain("modify leads");
    // The Export page's list row says where it stopped and why.
    expect((await refillLists(db))[0]!.stopped).toMatchObject({ batchId });
    // VICIdial not answering once does not end the run: the lead is tried again.
    let tries = 0;
    const flaky = fakeVici();
    const shaky: FetchLike = async (url, init) => {
      if (new URL(String(url)).searchParams.get("function") === "update_lead" && (tries += 1) === 1) return new Response("down", { status: 502 });
      return flaky.fetchImpl(url, init);
    };
    await startViciRefill(db, ON, shaky, { user: admin, batchId });
    await viciLoadsIdle();
    expect(tries).toBe(2);
    expect(await refillCounts(db, batchId)).toEqual({ total: 1, updated: 1, failed: 0 });
    // VICIdial answering with an error every time for one lead does not end the run: the lead
    // is noted with what VICIdial said and which call it was, and the next lead goes on.
    await db.query("UPDATE export_batch_leads SET vici_refilled_at = NULL WHERE batch_id = $1", [batchId]);
    const broken: FetchLike = async (url, init) => (new URL(String(url)).searchParams.get("function") === "update_lead" ? new Response("oops", { status: 500 }) : fakeVici().fetchImpl(url, init));
    await startViciRefill(db, ON, broken, { user: admin, batchId });
    await viciLoadsIdle();
    expect(await refillCounts(db, batchId)).toEqual({ total: 1, updated: 0, failed: 1 });
    expect((await one<{ error: string | null }>(db, "SELECT result_json->'refill'->>'error' AS error FROM export_batches WHERE id = $1", [batchId]))!.error).toBeNull();
    expect((await refillLists(db))[0]!.reasons[0]!.note).toContain("HTTP 500) to update_lead, three times, for this lead only");
    await db.close();
  });
});
describe("loading a list's leads into another list", () => {
  async function loaded(): Promise<{ db: Db; admin: User; batchId: number }> {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId } = await batch(db, reviewer);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, ON, { user: admin, approvalId, approve: true });
    await startViciLoad(db, ON, fakeVici().fetchImpl, { user: admin, batchId, listId: "400003" });
    await viciLoadsIdle();
    return { db, admin, batchId };
  }
  const row = async (db: Db, batchId: number) =>
    (await db.query<{ vici_lead_id: string; vici_list_id: string | null; vici_old_lead_id: string | null; vici_refill_note: string | null; done: boolean }>(
      "SELECT vici_lead_id, vici_list_id, vici_old_lead_id, vici_refill_note, vici_refilled_at IS NOT NULL AS done FROM export_batch_leads WHERE batch_id = $1 AND vici_result = 'added'",
      [batchId],
    )).rows[0]!;

  it("adds each lead to the new list, checks it only against that list, and reads it back", async () => {
    const { db, admin, batchId } = await loaded();
    const vici = fakeVici({ old: { "193715": { called_count: "0" } } });
    await expect(startViciMoveList(db, OFF, vici.fetchImpl, { user: admin, fromListId: "400003", toListId: "400004" })).rejects.toThrow();
    await expect(startViciMoveList(db, ON, vici.fetchImpl, { user: admin, fromListId: "400003", toListId: "400003" })).rejects.toThrow("Name another list");
    await expect(startViciMoveList(db, ON, vici.fetchImpl, { user: admin, fromListId: "400003", toListId: "777777" })).rejects.toThrow("VICIdial has no list 777777");
    expect(await startViciMoveList(db, ON, vici.fetchImpl, { user: admin, fromListId: "400003", toListId: "400004" })).toMatchObject({ batches: 1, leads: 1, listId: "400004" });
    await viciLoadsIdle();
    // Only Alpha was added by the first load, so only Alpha goes into the new list.
    expect(vici.added).toHaveLength(1);
    expect(vici.added[0]).toMatchObject({ list_id: "400004", duplicate_check: "DUPLIST", custom_fields: "Y", business: "Alpha Gym and Spa", vendor_lead_code: expect.stringMatching(/^LE\d+$/) });
    expect(vici.read).toContain("300001");
    expect(vici.updated).toHaveLength(0);
    expect(await row(db, batchId)).toEqual({ vici_lead_id: "300001", vici_list_id: "400004", vici_old_lead_id: "193715", vici_refill_note: null, done: true });
    expect(await movedCounts(db, "400003")).toEqual([{ listId: "400004", n: 1 }]);
    // Nothing is left for that list, so a second press adds nothing.
    await expect(startViciMoveList(db, ON, vici.fetchImpl, { user: admin, fromListId: "400003", toListId: "400004" })).rejects.toThrow("No lead this app loaded into list 400003 is left");
    expect(vici.added).toHaveLength(1);
  });

  it("leaves a lead that was already called in the old list", async () => {
    const { db, admin, batchId } = await loaded();
    const vici = fakeVici({ old: { "193715": { called_count: "2" } } });
    await startViciMoveList(db, ON, vici.fetchImpl, { user: admin, fromListId: "400003", toListId: "400004" });
    await viciLoadsIdle();
    expect(vici.added).toHaveLength(0);
    expect(await row(db, batchId)).toMatchObject({ vici_lead_id: "193715", vici_list_id: null, done: false, vici_refill_note: "Called 2 time(s) in list 400003, so it stays there with its call history." });

    // The old list was deleted in VICIdial: there is nowhere to stay, so the lead is added.
    const gone = fakeVici({ gone: true, old: { "193715": { called_count: "2" } } });
    await startViciMoveList(db, ON, gone.fetchImpl, { user: admin, fromListId: "400003", toListId: "400004" });
    await viciLoadsIdle();
    expect(gone.added).toHaveLength(1);
    expect(await row(db, batchId)).toMatchObject({ vici_lead_id: "300001", vici_list_id: "400004", done: true, vici_refill_note: null });
  });

  it("stops at the first lead when the new list cuts values short, and finds that lead again on the next press", async () => {
    const { db, admin, batchId } = await loaded();
    const short = fakeVici({ keep: 1, keepNew: 1 });
    await startViciMoveList(db, ON, short.fetchImpl, { user: admin, fromListId: "400003", toListId: "400004" });
    await viciLoadsIdle();
    // Added, read back, written once more, read back again, then stopped.
    expect(short.added).toHaveLength(1);
    expect(short.updated).toHaveLength(1);
    expect(short.updated[0]).toMatchObject({ lead_id: "300001", business: "Alpha Gym and Spa" });
    expect(await row(db, batchId)).toMatchObject({ vici_lead_id: "193715", vici_list_id: null, done: false });
    const [list] = await refillLists(db);
    expect(list!.stopped?.error).toContain("List 400004 keeps only 1 character(s) of the custom field");
    expect(list!.stopped?.error).toContain("Stopped at this one lead");

    // The list was set right in VICIdial. The lead is in the new list already: it is not added
    // twice, its details are written onto it and it counts as done.
    const fixed = fakeVici({ inNew: true });
    await startViciMoveList(db, ON, fixed.fetchImpl, { user: admin, fromListId: "400003", toListId: "400004" });
    await viciLoadsIdle();
    expect(fixed.added).toHaveLength(1);
    expect(fixed.updated).toHaveLength(1);
    expect(await row(db, batchId)).toMatchObject({ vici_lead_id: "300001", vici_list_id: "400004", done: true });
    expect((await refillLists(db))[0]!.stopped).toBeNull();
  });
});
