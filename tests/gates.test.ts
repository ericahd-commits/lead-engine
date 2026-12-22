import { describe, expect, it } from "vitest";
import { decideApproval, requestApproval } from "../src/approvals.js";
import { testConfig } from "../src/config.js";
import { one, type Db } from "../src/db/db.js";
import { describeRunDelete } from "../src/deletes.js";
import { countEligible, createEnrichRun } from "../src/enrich.js";
import { batchCsv, checkBatch, createBatch, downloadBatch, removeLeadsFromBatch, type BatchLead } from "../src/exports.js";
import { assertExternalWritesEnabled, GateError } from "../src/gate.js";
import { uploadDncList } from "../src/pipeline/dnc.js";
import { decideLeads, markNotDuplicate } from "../src/reviews.js";
import type { User } from "../src/auth.js";
import { addUser, freshDb, importCsv, leadStatuses, oneBatch } from "./helpers.js";

const config = testConfig();
const THREE = "Name,Phone\nAlpha Gym,937-555-0101\nBeta Spa,937-555-0102\nGamma Salon,937-555-0103\n";

async function approvedBatch(db: Db, reviewer: User): Promise<{ batchId: number; runId: number; leadIds: number[] }> {
  const { runId } = await importCsv(db, reviewer, THREE);
  const leads = await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [runId]);
  const leadIds = leads.rows.map((row) => row.id);
  await decideLeads(db, { user: reviewer, leadIds, decision: "approve", reason: null });
  await oneBatch(db);
  const { batchId } = await createBatch(db, { user: reviewer, name: "Week 48", targetRef: null, runId: null });
  return { batchId, runId, leadIds };
}

const batchStatus = async (db: Db, id: number) =>
  (await one<{ status: string }>(db, "SELECT status FROM export_batches WHERE id = $1", [id]))!.status;

describe("the export gate", () => {
  it("gives no file until an admin has approved the batch", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId, runId } = await approvedBatch(db, reviewer);

    await expect(downloadBatch(db, config, { user: reviewer, batchId })).rejects.toThrow(/not been approved/);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await expect(downloadBatch(db, config, { user: reviewer, batchId })).rejects.toThrow(/not been approved/);

    await expect(decideApproval(db, config, { user: reviewer, approvalId, approve: true })).rejects.toThrow(/Only an admin/);
    const decided = await decideApproval(db, config, { user: admin, approvalId, approve: true });
    expect(decided.outcome).toBe("approved");

    const file = await downloadBatch(db, config, { user: reviewer, batchId });
    expect(file.csv.split("\n")[0]).toMatch(/^searchString,GOOGLE_TITLE,GOOGLE_PLACE_ID,.*,PHONE,PHONE_UNFORMATTED,EMAIL,OWNER_NAME,OWNER_TITLE,OWNER_EMAIL$/);
    expect(file.csv).toContain("Alpha Gym,Alpha Gym,");
    expect(file.csv).toContain(",19375550101,");
    expect((await leadStatuses(db, runId)).every((lead) => lead.status === "exported")).toBe(true);
    expect(await batchStatus(db, batchId)).toBe("done");

    // The same file can be fetched again; the leads cannot be put in a second batch.
    await expect(downloadBatch(db, config, { user: reviewer, batchId })).resolves.toBeTruthy();
    await expect(createBatch(db, { user: reviewer, name: "Again", targetRef: null, runId: null })).rejects.toThrow(/no approved leads/);
    await db.close();
  });

  it("keeps the values of a file the lead team enriched earlier, and leaves the scraper's other columns out", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const enriched =
      "searchString,GOOGLE_TITLE,GOOGLE_TOTALSCORE,LAST_BAD_REVIEW_TEXT,city,PHONE,PHONE_UNFORMATTED,Main_image\n" +
      'x,STRIDE Fitness,3.7,"-rude; and ""shady""",Tustin,(714) 951-0945,17149510945,https://img.example/1.png\n';
    const { runId } = await importCsv(db, reviewer, enriched);
    const leads = await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1", [runId]);
    await decideLeads(db, { user: reviewer, leadIds: leads.rows.map((row) => row.id), decision: "approve", reason: null });
    const { batchId } = await createBatch(db, { user: reviewer, name: "Enriched", targetRef: null, runId: null });
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, config, { user: admin, approvalId, approve: true });

    const [header, row] = (await downloadBatch(db, config, { user: reviewer, batchId })).csv.split("\n");
    expect(header).not.toContain("Main_image");
    expect(header).not.toContain("lead_id");
    expect(row).toMatch(/^x,STRIDE Fitness,,3\.7,/);
    expect(row).toContain(`,"'-rude; and ""shady""",`);
    expect(row).toMatch(/,Tustin,,,,\(714\) 951-0945,17149510945,,,,$/);
    expect(row).not.toContain("img.example");
    await db.close();
  });

  it("drops the approval when the batch changes afterwards", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId, leadIds } = await approvedBatch(db, reviewer);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, config, { user: admin, approvalId, approve: true });

    await removeLeadsFromBatch(db, { user: reviewer, batchId, leadIds: [leadIds[0]!] });
    expect(await batchStatus(db, batchId)).toBe("draft");
    await expect(downloadBatch(db, config, { user: reviewer, batchId })).rejects.toThrow(/not been approved/);

    // Even with the batch forced back to "approved" behind the app's back, the old approval
    // does not cover the new content.
    await db.query("UPDATE export_batches SET status = 'approved' WHERE id = $1", [batchId]);
    await expect(downloadBatch(db, config, { user: reviewer, batchId })).rejects.toThrow(GateError);
    await db.close();
  });

  it("does not accept an approval row that no person stands behind", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const { batchId } = await approvedBatch(db, reviewer);
    await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });

    // A row cannot even be marked approved without an approver.
    await expect(db.query("UPDATE approvals SET status = 'approved' WHERE subject_id = $1", [batchId])).rejects.toThrow();
    await db.query("UPDATE export_batches SET status = 'approved' WHERE id = $1", [batchId]);
    await expect(downloadBatch(db, config, { user: reviewer, batchId })).rejects.toThrow(/not been approved by a person/);
    await db.close();
  });

  it("can require a second person", async () => {
    const db = await freshDb();
    const ann = await addUser(db, "Ann", "admin");
    const bob = await addUser(db, "Bob", "admin");
    const strict = testConfig({ requireSecondApprover: true });
    const { batchId } = await approvedBatch(db, ann);
    const { approvalId } = await requestApproval(db, { user: ann, subjectType: "export_batch", subjectId: batchId });

    await expect(decideApproval(db, strict, { user: ann, approvalId, approve: true })).rejects.toThrow(/someone else/);
    expect((await decideApproval(db, strict, { user: bob, approvalId, approve: true })).outcome).toBe("approved");
    await expect(downloadBatch(db, strict, { user: ann, batchId })).resolves.toBeTruthy();
    await db.close();
  });

  it("stops a lead whose number reached a DNC list after approval", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId } = await approvedBatch(db, reviewer);

    const before = await checkBatch(db, batchId);
    expect(before).toMatchObject({ leadCount: 3, ineligible: [], dncNeverLoaded: true });

    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, config, { user: admin, approvalId, approve: true });
    await uploadDncList(db, { user: admin, name: "Late list", fileName: "d.csv", text: "937-555-0102\n", defaultCountry: "US" });

    await expect(downloadBatch(db, config, { user: reviewer, batchId })).rejects.toThrow(/1 lead\(s\) in this batch can no longer be exported/);
    const check = await checkBatch(db, batchId);
    expect(check.ineligible).toEqual([expect.objectContaining({ name: "Beta Spa", reason: 'Phone is on the DNC list "Late list"' })]);
    expect(check.dncNeverLoaded).toBe(false);

    expect(await removeLeadsFromBatch(db, { user: reviewer, batchId, leadIds: "ineligible" })).toBe(1);
    const again = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    await decideApproval(db, config, { user: admin, approvalId: again.approvalId, approve: true });
    const file = await downloadBatch(db, config, { user: reviewer, batchId });
    expect(file.csv).not.toContain("Beta Spa");
    await db.close();
  });

  it("refuses requests from viewers, and rejecting returns the batch to draft", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const viewer = await addUser(db, "Vic", "viewer");
    const admin = await addUser(db, "Ann", "admin");
    const { batchId } = await approvedBatch(db, reviewer);

    await expect(requestApproval(db, { user: viewer, subjectType: "export_batch", subjectId: batchId })).rejects.toThrow(/view/);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "export_batch", subjectId: batchId });
    expect((await decideApproval(db, config, { user: admin, approvalId, approve: false, note: "Wrong week" })).outcome).toBe("rejected");
    expect(await batchStatus(db, batchId)).toBe("draft");
    await expect(decideApproval(db, config, { user: admin, approvalId, approve: true })).rejects.toThrow(/already been decided/);
    await db.close();
  });

  it("keeps formulas in scraped text from running in a spreadsheet", () => {
    const lead = {
      id: 1,
      business_name: "=HYPERLINK(\"http://evil\")",
      phone_e164: "+19375550101",
      owner_name: "@owner",
      source_name: "s",
      status: "approved",
    } as BatchLead;
    const csv = batchCsv([lead]);
    expect(csv).toContain("\"'=HYPERLINK(\"\"http://evil\"\")\"");
    expect(csv).toContain("'@owner");
    expect(csv).toContain(",(937) 555-0101,19375550101,");
  });

  it("keeps external writes off unless switched on", () => {
    expect(() => assertExternalWritesEnabled(testConfig())).toThrow(GateError);
    expect(() => assertExternalWritesEnabled(testConfig({ externalWritesEnabled: true }))).not.toThrow();
  });
});

describe("reviewing", () => {
  it("needs a reason to reject and only moves leads that are in the right state", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const { runId } = await importCsv(db, reviewer, `${THREE}Alpha Again,937-555-0101\n`);
    const ids = (await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [runId])).rows.map((row) => row.id);

    await expect(decideLeads(db, { user: reviewer, leadIds: ids, decision: "reject", reason: " " })).rejects.toThrow(/reason/);
    // The fourth lead is a duplicate and cannot be approved by a bulk action.
    expect(await decideLeads(db, { user: reviewer, leadIds: ids, decision: "approve", reason: null })).toEqual({ changed: 3, skipped: 1 });
    expect(await decideLeads(db, { user: reviewer, leadIds: [ids[0]!], decision: "reject", reason: "Closed down" })).toEqual({ changed: 1, skipped: 0 });
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["rejected", "approved", "approved", "duplicate"]);

    await expect(markNotDuplicate(db, { user: reviewer, leadId: ids[3]!, reason: "" })).rejects.toThrow(/why/);
    expect(await markNotDuplicate(db, { user: reviewer, leadId: ids[3]!, reason: "Second location" })).toBe("in_review");
    const decisions = await db.query("SELECT 1 FROM audit_decisions");
    expect(decisions.rows).toHaveLength(5);
    await db.close();
  });
});

describe("the delete gate", () => {
  it("deletes an import only after approval and hands its duplicates back to review", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const first = await importCsv(db, reviewer, "Name,Phone\nAlpha Gym,937-555-0101\n");
    const second = await importCsv(db, reviewer, "Name,Phone\nAlpha Two,937-555-0101\nAlpha Three,937-555-0101\n");
    expect((await leadStatuses(db, second.runId)).map((lead) => lead.status)).toEqual(["duplicate", "duplicate"]);

    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "run", subjectId: first.runId });
    expect(await one(db, "SELECT 1 FROM runs WHERE id = $1", [first.runId])).not.toBeNull();

    const result = await decideApproval(db, config, { user: admin, approvalId, approve: true });
    expect(result.message).toBe("Import deleted: 1 lead(s) and 1 raw row(s) removed.");
    expect(await one(db, "SELECT 1 FROM runs WHERE id = $1", [first.runId])).toBeNull();

    const after = await leadStatuses(db, second.runId);
    expect(after.map((lead) => lead.status)).toEqual(["in_review", "duplicate"]);
    expect(after[1]!.reason).toMatch(/^Duplicate of lead #\d+$/);
    await db.close();
  });

  it("deletes what is left of a partly exported import and keeps the leads in an export batch", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    // Alpha and Beta go into a batch; Gamma and the in-file duplicate of Alpha are left over.
    const { runId } = await importCsv(db, reviewer, `${THREE}Alpha Again,937-555-0101\n`);
    const ids = (await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [runId])).rows.map((row) => row.id);
    await decideLeads(db, { user: reviewer, leadIds: ids.slice(0, 2), decision: "approve", reason: null });
    await oneBatch(db);
    const { batchId } = await createBatch(db, { user: reviewer, name: "Week 48", targetRef: null, runId: null });
    // A later file: one row repeats a lead that stays, one repeats a lead that goes.
    const later = await importCsv(db, reviewer, "Name,Phone\nBeta Two,937-555-0102\nGamma Two,937-555-0103\n");
    expect((await leadStatuses(db, later.runId)).map((lead) => lead.status)).toEqual(["duplicate", "duplicate"]);

    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "run", subjectId: runId });
    const result = await decideApproval(db, config, { user: admin, approvalId, approve: true });
    expect(result.message).toBe("Import cleared: 2 lead(s) and 2 raw row(s) removed. The 2 lead(s) in an export batch were kept.");

    expect((await leadStatuses(db, runId)).map((lead) => lead.name)).toEqual(["Alpha Gym", "Beta Spa"]);
    expect((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM raw_records WHERE run_id = $1", [runId]))!.n).toBe(2);
    expect((await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM leads WHERE run_id = $1 AND source_record_id IS NULL", [runId]))!.n).toBe(0);
    expect((await checkBatch(db, batchId)).leadCount).toBe(2);
    // The duplicate of the lead that stayed is still one; the duplicate of the removed lead is back in review.
    expect((await leadStatuses(db, later.runId)).map((lead) => lead.status)).toEqual(["duplicate", "in_review"]);

    // Nothing but batched leads is left, so a second delete has nothing to take.
    await expect(requestApproval(db, { user: reviewer, subjectType: "run", subjectId: runId })).rejects.toThrow(/nothing to delete/);
    await db.close();
  });

  it("does not put a duplicate back in the queue when the deleted lead it copies was already enriched or rejected", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    // Alpha was enriched, Beta was rejected, Gamma was never worked.
    const first = await importCsv(db, reviewer, THREE);
    const [alpha, beta] = (await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [first.runId])).rows.map((row) => row.id);
    const enrich = await createEnrichRun(db, { user: reviewer, importId: first.runId, limit: 1 });
    await db.query("INSERT INTO lead_enrichment (lead_id, run_id, outcome) VALUES ($1, $2, 'matched')", [alpha, enrich.runId]);
    await db.query("UPDATE enrich_runs SET status = 'done' WHERE id = $1", [enrich.runId]);
    await decideLeads(db, { user: reviewer, leadIds: [beta!], decision: "reject", reason: "Closed down." });
    // A later scrape found the same three businesses, one of them twice.
    const later = await importCsv(db, reviewer, "Name,Phone\nAlpha Two,937-555-0101\nBeta Two,937-555-0102\nBeta Three,937-555-0102\nGamma Two,937-555-0103\n");
    expect(await countEligible(db, later.runId)).toBe(0);
    expect(await describeRunDelete(db, first.runId)).toMatchObject({ duplicatesPointingHere: 1, duplicatesStayingOut: 3 });

    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "run", subjectId: first.runId });
    await decideApproval(db, config, { user: admin, approvalId, approve: true });

    // Only the copy of the lead nobody had worked takes its place. The others had their turn.
    expect((await leadStatuses(db, later.runId)).map((lead) => [lead.name, lead.status, lead.reason])).toEqual([
      ["Alpha Two", "duplicate", "Duplicate of a lead that was already enriched and was later deleted with its import."],
      ["Beta Two", "duplicate", "Duplicate of a lead that was rejected (Closed down) and was later deleted with its import."],
      ["Beta Three", "duplicate", "Duplicate of a lead that was rejected (Closed down) and was later deleted with its import."],
      ["Gamma Two", "in_review", null],
    ]);
    expect(await countEligible(db, later.runId)).toBe(1);
    // A reviewer can still bring one back by hand.
    const alphaTwo = (await one<{ id: number }>(db, "SELECT id FROM leads WHERE run_id = $1 AND business_name = 'Alpha Two'", [later.runId]))!.id;
    expect(await markNotDuplicate(db, { user: reviewer, leadId: alphaTwo, reason: "Wanted after all" })).toBe("in_review");
    await db.close();
  });

  it("can find the rows that point at a deleted lead or raw row without reading the whole table", async () => {
    // Deleting a row makes Postgres look up every row that points at it, once per deleted row.
    // With no index on the pointing column that is a read of the whole table each time: a delete
    // of 792 raw rows took minutes because leads.source_record_id had none.
    const db = await freshDb();
    const unindexed = await db.query<{ col: string }>(
      `SELECT c.conrelid::regclass::text || '.' || a.attname AS col
       FROM pg_constraint c
       JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
       WHERE c.contype = 'f' AND c.confrelid IN ('leads'::regclass, 'raw_records'::regclass)
         AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])`,
    );
    expect(unindexed.rows.map((row) => row.col)).toEqual([]);
    await db.close();
  });

  it("cancels a delete request when the import changed before it was approved", async () => {
    const db = await freshDb();
    const reviewer = await addUser(db, "Rita", "reviewer");
    const admin = await addUser(db, "Ann", "admin");
    const first = await importCsv(db, reviewer, "Name,Phone\nAlpha Gym,937-555-0101\n");
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "run", subjectId: first.runId });
    await importCsv(db, reviewer, "Name,Phone\nAlpha Two,937-555-0101\n"); // now something depends on it

    const result = await decideApproval(db, config, { user: admin, approvalId, approve: true });
    expect(result.outcome).toBe("void");
    expect(await one(db, "SELECT 1 FROM runs WHERE id = $1", [first.runId])).not.toBeNull();
    await db.close();
  });

  it("deleting a DNC list unblocks only the leads no other list covers", async () => {
    const db = await freshDb();
    const admin = await addUser(db, "Ann", "admin");
    const { runId } = await importCsv(db, admin, THREE);
    const a = await uploadDncList(db, { user: admin, name: "A", fileName: "a.csv", text: "937-555-0101\n937-555-0102\n", defaultCountry: "US" });
    await uploadDncList(db, { user: admin, name: "B", fileName: "b.csv", text: "937-555-0102\n", defaultCountry: "US" });
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["blocked_dnc", "blocked_dnc", "in_review"]);

    const { approvalId } = await requestApproval(db, { user: admin, subjectType: "dnc_list", subjectId: a.listId });
    const result = await decideApproval(db, config, { user: admin, approvalId, approve: true });
    expect(result.message).toBe('DNC list "A" deleted: 2 number(s) removed.');
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["in_review", "blocked_dnc", "in_review"]);
    await db.close();
  });
});
