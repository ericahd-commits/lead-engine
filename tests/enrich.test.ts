import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/adapters/octoparse.js";
import { decideApproval, requestApproval } from "../src/approvals.js";
import { startEnrichment } from "../src/adapters/apify.js";
import { testConfig } from "../src/config.js";
import { collectEnrichRun, countEligible, createEnrichRun, getEnrichRun, holdLowReviewLeads, judge, reviewRuleState, monthSpend, sameName, startEnrichRun, describeEnrichRun, perLeadMaxUsd } from "../src/enrich.js";
import { batchCsv, createBatch, getBatchLeads, waitingByIndustry } from "../src/exports.js";
import { approveEnrichRun, decideLeads, runExportStates } from "../src/reviews.js";
import { createApp } from "../src/server/app.js";
import { DEFAULT_SETTINGS, saveSettings } from "../src/settings.js";
import { many } from "../src/db/db.js";
import { notEligible } from "../src/notFit.js";
import { addUser, freshDb, importCsv, leadStatuses, oneBatch } from "./helpers.js";

const ID = (letter: string) => `ChIJ${letter.repeat(23)}`;

type Call = { url: string; method: string; body: Record<string, unknown> | null; auth: string | undefined };

// A stand-in for Apify. No test reaches the real service or spends anything.
function fakeApify(items: Record<string, unknown>[], options: { status?: string; refuse?: boolean } = {}): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(init.body) : null, auth: init?.headers?.authorization });
    const answer = (data: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
    if (options.refuse) return { ok: false, status: 401, text: async () => "no" };
    const path = new URL(url).pathname;
    if (path.endsWith("/runs")) return answer({ data: { id: "R1", status: "READY", defaultDatasetId: "D1" } });
    if (path === "/v2/actor-runs/R1") return answer({ data: { status: options.status ?? "SUCCEEDED", usageTotalUsd: 0.03 } });
    if (path === "/v2/datasets/D1/items") return answer(items);
    return { ok: false, status: 404, text: async () => "" };
  };
  return { fetchImpl, calls };
}

const CSV =
  "Title,Phone,Website,Address,City,State,Postal_Code,Place_id\n" +
  `Alpha Vet,(937) 555-0101,alphavet.com,"12 Main St, Dayton, OH 45402",Dayton,Ohio,45402,${ID("A")}\n` +
  `Beta Animal Hospital,(937) 555-0102,betavet.com,"40 Oak Ave, Dayton, OH 45402",Dayton,Ohio,45402,${ID("B")}\n` +
  `Alpha Vet Dr Smith,(937) 555-0101,alphavet.com,"12 Main St, Dayton, OH 45402",Dayton,Ohio,45402,${ID("C")}\n` +
  `Delta Pets,(937) 555-0104,,"9 Elm St, Dayton, OH 45402",Dayton,Ohio,45402,${ID("D")}\n` +
  'Echo Clinic,(937) 555-0105,echoclinic.com,"7 Pine Rd, Dayton, OH 45402",Dayton,Ohio,45402,\n';

const ITEMS = [
  {
    title: "Alpha Vet",
    address: "12 Main St, Dayton, OH 45402",
    placeId: ID("A"),
    website: "https://alphavet.com/",
    categoryName: "Veterinarian",
    totalScore: 4.7,
    reviewsCount: 212,
    permanentlyClosed: false,
    emails: ["abc123@sentry.io", "Info@AlphaVet.com"],
    instagrams: ["https://instagram.com/alphavet"],
    facebooks: [],
    // The founder of the agency that built the website: not this business's person.
    leadsEnrichment: [{ fullName: "Ashish Verma", jobTitle: "Founder & CEO", email: "ashish@zoca.com", companyName: "Zoca", companyWebsite: "zoca.com" }],
  },
  {
    title: "Beta Animal Hospital",
    address: "40 Oak Ave, Dayton, OH 45402",
    placeId: ID("B"),
    website: "http://www.betavet.com",
    categoryName: "Animal hospital",
    emails: [],
    leadsEnrichment: [{ fullName: "Dana Reyes", jobTitle: "Owner", email: "dana@betavet.com", linkedinProfile: "http://linkedin.com/in/dana", companyWebsite: "betavet.com" }],
  },
  // Searched by name and address, and Google answered with some other business.
  { title: "Totally Other Place", address: "500 Far Rd, Columbus, OH 43004", street: "500 Far Rd", city: "Columbus", postalCode: "43004", placeId: ID("Z"), searchString: "Echo Clinic, 7 Pine Rd, Dayton, OH", emails: ["x@other.com"] },
];

// These tests cover the step-by-step way of working: hands-free off, no reviews read.
const MANUAL = { ...DEFAULT_SETTINGS, handsFree: false, enrichReviewsPerLead: 0, enrichMaxPerLeadUsd: 0.01 };

async function setup() {
  const db = await freshDb();
  const reviewer = await addUser(db, "Rita", "reviewer");
  const admin = await addUser(db, "Ann", "admin");
  await saveSettings(db, MANUAL, admin.id);
  await importCsv(db, reviewer, CSV);
  return { db, reviewer, admin };
}

async function approve(db: Awaited<ReturnType<typeof freshDb>>, reviewer: { id: number; email: string; role: string }, admin: { id: number; email: string; role: string }, runId: number) {
  const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "enrich_run", subjectId: runId });
  return await decideApproval(db, testConfig(), { user: admin, approvalId, approve: true });
}

describe("matching what came back to the lead", () => {
  it("treats a longer or shorter form of a name as the same business", () => {
    expect(sameName("Elm Vet", "Elm Vet Hospital - Main St")).toBe(true);
    expect(sameName("Salon Naava,LLC", "Salon Naava")).toBe(true);
    expect(sameName("The Farm Sports Performance & Fitness", "Farm Sports Performance and Fitness")).toBe(true);
    expect(sameName("Echo Clinic", "Totally Other Place")).toBe(false);
    expect(sameName(null, "Anything")).toBe(false);
  });

  it("keeps nothing from a different business, and no person from another company", () => {
    const lead = { id: 1, business_name: "Echo Clinic", phone_e164: "+19375550105", website_domain: "echoclinic.com", address: "7 Pine Rd", city: "Dayton", region: "OH", postal_code: "45402", place_id: null };
    const other = judge(lead, ITEMS[2]);
    expect(other).toMatchObject({ outcome: "mismatch", business_email: null, returned_name: "Totally Other Place" });
    // Same name and same phone is enough when the address is written differently.
    const moved = judge(lead, { title: "Echo Clinic", address: "Suite 2, Pine Plaza", phoneUnformatted: "+19375550105", emails: ["hi@echoclinic.com"] });
    expect(moved).toMatchObject({ outcome: "matched", business_email: "hi@echoclinic.com" });
    expect(judge(lead, undefined).outcome).toBe("not_found");
  });
});

describe("an answer from Apify that refuses the run", () => {
  it("passes on the reason Apify gave", async () => {
    const refuse: FetchLike = async () => new Response(JSON.stringify({ error: { type: "invalid-input", message: "Field input.placeIds must have at most 1000 items" } }), { status: 400 });
    await expect(startEnrichment(refuse, "token", { placeIds: ["a"], searches: [] }, 1)).rejects.toThrow(
      "Apify answered with an error (HTTP 400). Apify said: invalid-input: Field input.placeIds must have at most 1000 items",
    );
    const bare: FetchLike = async () => new Response("oops", { status: 500 });
    await expect(startEnrichment(bare, "token", { placeIds: ["a"], searches: [] }, 1)).rejects.toThrow(/\(HTTP 500\)\.$/);
  });
});

describe("an enrichment run", () => {
  it("takes only leads that passed the duplicate check, and starts only with an admin's approval", async () => {
    const { db, reviewer, admin } = await setup();
    const { fetchImpl, calls } = fakeApify(ITEMS);
    const config = testConfig({ apifyApiToken: "apify_test" });

    expect(await countEligible(db, null)).toBe(4);
    const { runId, leads, maxCostUsd } = await createEnrichRun(db, { user: reviewer, importId: null, limit: null });
    expect(leads).toBe(4);
    // Apify takes no run with a limit under $0.50.
    expect(maxCostUsd).toBe(0.5);
    // In a run already, so not offered to a second one.
    expect(await countEligible(db, null)).toBe(0);

    await expect(startEnrichRun(db, config, fetchImpl, { user: admin, runId })).rejects.toThrow("not waiting to be started");
    expect(calls).toHaveLength(0);

    expect((await approve(db, reviewer, admin, runId)).outcome).toBe("approved");
    await expect(startEnrichRun(db, testConfig(), fetchImpl, { user: admin, runId })).rejects.toThrow("Apify is not connected");
    expect(calls).toHaveLength(0);

    await startEnrichRun(db, config, fetchImpl, { user: admin, runId });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: "POST", auth: "Bearer apify_test" });
    expect(calls[0]!.url).toContain("/acts/compass~crawler-google-places/runs?maxTotalChargeUsd=0.50&memory=8192");
    // The duplicate (place C) is not sent. The lead with no place ID is searched by name and address.
    expect(calls[0]!.body).toMatchObject({
      placeIds: [ID("A"), ID("B"), ID("D")],
      searchStringsArray: ["Echo Clinic, 7 Pine Rd, Dayton, OH"],
      maxCrawledPlacesPerSearch: 1,
      scrapeContacts: true,
      maximumLeadsEnrichmentRecords: 1,
      maxReviews: 0,
    });
    // A run is paid for once.
    await expect(startEnrichRun(db, config, fetchImpl, { user: admin, runId })).rejects.toThrow("not waiting to be started");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);

    const done = await collectEnrichRun(db, config, fetchImpl, runId);
    expect(done).toMatchObject({ status: "done", actual_cost_usd: 0.03 });
    expect(done.summary_json).toMatchObject({ matched: 2, mismatch: 1, notFound: 1, withEmail: 1, withSocial: 1, withContact: 1, contactsDiscarded: 1 });

    const rows = (await db.query<Record<string, unknown>>("SELECT l.business_name AS name, e.* FROM lead_enrichment e JOIN leads l ON l.id = e.lead_id ORDER BY l.id")).rows;
    expect(rows.map((row) => [row.name, row.outcome])).toEqual([
      ["Alpha Vet", "matched"],
      ["Beta Animal Hospital", "matched"],
      ["Delta Pets", "not_found"],
      ["Echo Clinic", "mismatch"],
    ]);
    expect(rows[0]).toMatchObject({ business_email: "info@alphavet.com", instagram: "https://instagram.com/alphavet", rating: 4.7, reviews_count: 212, contact_name: null });
    expect(String(rows[0]!.contact_discarded)).toContain("works for Zoca");
    expect(rows[1]).toMatchObject({ contact_name: "Dana Reyes", contact_title: "Owner", contact_email: "dana@betavet.com" });
    expect(rows[3]).toMatchObject({ business_email: null, returned_name: "Totally Other Place" });

    // The scraped fields are untouched, and the lead is not enriched twice.
    expect((await db.query<{ email: string | null }>("SELECT email FROM leads WHERE business_name = 'Alpha Vet'")).rows[0]!.email).toBeNull();
    expect(await countEligible(db, null)).toBe(0);
    expect(await monthSpend(db)).toBeCloseTo(0.03);

    // The export carries what was found.
    const ids = (await db.query<{ id: number }>("SELECT id FROM leads WHERE status = 'in_review'")).rows.map((row) => row.id);
    await decideLeads(db, { user: reviewer, leadIds: ids, decision: "approve", reason: null });
    await oneBatch(db);
    const { batchId } = await createBatch(db, { user: reviewer, name: "Enriched", targetRef: null, runId: null });
    const csv = batchCsv(await getBatchLeads(db, batchId));
    expect(csv.split("\n")[0]).toMatch(/^searchString,GOOGLE_TITLE,.*,PHONE_UNFORMATTED,EMAIL,OWNER_NAME,OWNER_TITLE,OWNER_EMAIL$/);
    expect(csv).toContain(`Alpha Vet,${ID("A")},4.7,212,`);
    expect(csv).toMatch(/,19375550101,info@alphavet\.com,,,\n/);
    expect(csv).toMatch(/,Dana Reyes,Owner,dana@betavet\.com\n/);
    // A lead whose lookup returned another business is exported with its own details only.
    expect(csv).toContain("Echo Clinic,,,,");
    expect(csv).not.toContain("Totally Other Place");
    await db.close();
  });

  it("leaves out the contact add-ons that are switched off in Settings, and counts a lead cheaper", async () => {
    const { db, reviewer, admin } = await setup();
    const full = { ...MANUAL, enrichMaxPerLeadUsd: 0.012 };
    expect(perLeadMaxUsd(full)).toBeCloseTo(0.012);
    expect(perLeadMaxUsd({ ...full, enrichPeople: false })).toBeCloseTo(0.007);
    expect(perLeadMaxUsd({ ...full, enrichContacts: false, enrichPeople: false })).toBeCloseTo(0.005);
    // Reviews are counted on top, whatever is switched off.
    expect(perLeadMaxUsd({ ...full, enrichContacts: false, enrichPeople: false, enrichReviewsPerLead: 10 })).toBeCloseTo(0.01);

    await saveSettings(db, { ...full, enrichContacts: false, enrichPeople: false }, admin.id);
    const { runId } = await createEnrichRun(db, { user: reviewer, importId: null, limit: null });
    // The admin sees what the run leaves out before approving it.
    expect((await describeEnrichRun(db, runId)).estimate.contacts).toBe("No business email, social links or owner are read (both switched off in Settings)");
    await approve(db, reviewer, admin, runId);
    // Switched back on after the run was asked for: the run that was approved is the run that starts.
    await saveSettings(db, full, admin.id);
    const { fetchImpl, calls } = fakeApify(ITEMS);
    await startEnrichRun(db, testConfig({ apifyApiToken: "apify_test" }), fetchImpl, { user: admin, runId });
    expect(calls[0]!.body).toMatchObject({ scrapeContacts: false, maximumLeadsEnrichmentRecords: 0 });
    expect(calls[0]!.body).not.toHaveProperty("leadsEnrichmentDepartments");
    await db.close();
  });

  it("refuses a run that would go over the monthly limit, and frees the leads when a request is rejected", async () => {
    const { db, reviewer, admin } = await setup();
    await saveSettings(db, { ...MANUAL, enrichMonthlyCapUsd: 0.04 }, admin.id);
    await expect(createEnrichRun(db, { user: reviewer, importId: null, limit: null })).rejects.toThrow("this month's $0.04 limit");

    await saveSettings(db, { ...MANUAL, enrichMonthlyCapUsd: 25 }, admin.id);
    const { runId, leads } = await createEnrichRun(db, { user: reviewer, importId: null, limit: 2 });
    expect(leads).toBe(2);
    expect(await countEligible(db, null)).toBe(2);
    const { approvalId } = await requestApproval(db, { user: reviewer, subjectType: "enrich_run", subjectId: runId });
    await decideApproval(db, testConfig(), { user: admin, approvalId, approve: false, note: "not now" });
    expect((await getEnrichRun(db, runId)).status).toBe("cancelled");
    expect(await countEligible(db, null)).toBe(4);
    expect(await monthSpend(db)).toBe(0);
    await db.close();
  });

  it("leaves leads a stopped run never reached free for another run, and survives Apify refusing the token", async () => {
    const { db, reviewer, admin } = await setup();
    const config = testConfig({ apifyApiToken: "apify_test" });
    const first = await createEnrichRun(db, { user: reviewer, importId: null, limit: null });
    await approve(db, reviewer, admin, first.runId);

    const refused = fakeApify([], { refuse: true });
    await expect(startEnrichRun(db, config, refused.fetchImpl, { user: admin, runId: first.runId })).rejects.toThrow("refused the API token");
    // Still approved, with the reason kept, so it can be started again without a new approval.
    expect(await getEnrichRun(db, first.runId)).toMatchObject({ status: "approved", error: "Apify refused the API token (APIFY_API_TOKEN)." });

    const stopped = fakeApify([ITEMS[0]!], { status: "ABORTED" });
    await startEnrichRun(db, config, stopped.fetchImpl, { user: admin, runId: first.runId });
    const done = await collectEnrichRun(db, config, stopped.fetchImpl, first.runId);
    expect(done.status).toBe("done");
    expect(done.summary_json).toMatchObject({ matched: 1, notFound: 0, notReached: 3 });
    expect(done.error).toContain("3 lead(s) were not reached");
    expect(await countEligible(db, null)).toBe(3);
    await db.close();
  });
});

describe("enrichment through the pages", () => {
  const HOST = "leads.test";
  type App = ReturnType<typeof createApp>;
  async function signIn(app: App, name: string): Promise<{ cookie: string; csrf: string }> {
    const body = new FormData();
    body.set("email", `${name}@example.test`);
    body.set("password", "correct horse battery");
    const response = await app.request(`http://${HOST}/login`, { method: "POST", body, headers: { host: HOST, origin: `https://${HOST}` } });
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const page = await (await app.request(`http://${HOST}/imports`, { headers: { host: HOST, cookie } })).text();
    return { cookie, csrf: page.match(/name="_csrf" value="([^"]+)"/)?.[1] ?? "" };
  }
  const post = (app: App, who: { cookie: string; csrf: string }, path: string, fields: Record<string, string | string[]> = {}) => {
    const body = new FormData();
    body.set("_csrf", who.csrf);
    for (const [key, value] of Object.entries(fields)) for (const one of Array.isArray(value) ? value : [value]) body.append(key, one);
    return app.request(`http://${HOST}${path}`, { method: "POST", body, headers: { host: HOST, cookie: who.cookie, origin: `https://${HOST}`, referer: `https://${HOST}/enrich` } });
  };
  const get = async (app: App, who: { cookie: string }, path: string) => await (await app.request(`http://${HOST}${path}`, { headers: { host: HOST, cookie: who.cookie } })).text();
  const message = (response: Response) => decodeURIComponent((response.headers.get("location") ?? "").replace(/\+/g, " "));

  it("keeps a lead with fewer than 9 Google reviews out of enrichment, and says why", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    const ann = await addUser(db, "Ann", "admin");
    const { runId } = await importCsv(
      db,
      rita,
      "Name,Phone,City,State,Reviews\n" +
        "Busy Salon,937-555-0201,Dayton,OH,\"1,492\"\n" +
        "Nine Salon,937-555-0202,Dayton,OH,9\n" +
        "Quiet Salon,937-555-0203,Dayton,OH,8\n" +
        "New Salon,937-555-0204,Dayton,OH,0\n" +
        "Unknown Salon,937-555-0205,Dayton,OH,null\n",
    );
    expect(await countEligible(db, null)).toBe(5);
    expect(await holdLowReviewLeads(db)).toBe(2);
    expect(await leadStatuses(db, runId)).toEqual([
      { name: "Busy Salon", status: "in_review", reason: null },
      { name: "Nine Salon", status: "in_review", reason: null },
      { name: "Quiet Salon", status: "rejected", reason: "Fewer than 9 Google reviews (it has 8)." },
      { name: "New Salon", status: "rejected", reason: "Fewer than 9 Google reviews (it has 0)." },
      // The row does not say, so it cannot be told before enrichment.
      { name: "Unknown Salon", status: "in_review", reason: null },
    ]);
    expect(await countEligible(db, null)).toBe(3);
    // The Checks page shows the same three numbers.
    expect(await reviewRuleState(db)).toEqual({ min: 9, passed: 2, unknown: 1, rejected: 2 });
    // A lead a reviewer approves anyway is not rejected again, and 0 switches the rule off.
    await db.query("UPDATE leads SET status = 'approved', status_reason = NULL WHERE business_name = 'Quiet Salon'");
    await db.query("UPDATE leads SET status = 'in_review', status_reason = NULL WHERE business_name = 'New Salon'");
    await saveSettings(db, { ...DEFAULT_SETTINGS, enrichMinReviews: 0 }, ann.id);
    expect(await holdLowReviewLeads(db)).toBe(0);
    await saveSettings(db, DEFAULT_SETTINGS, ann.id);
    expect(await holdLowReviewLeads(db)).toBe(1);
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["in_review", "in_review", "approved", "rejected", "in_review"]);
    await db.close();
  });

  it("asks, shows the cost to the admin, starts on approval and shows the results", async () => {
    const { db } = await setup();
    await addUser(db, "Vic", "viewer");
    const { fetchImpl, calls } = fakeApify(ITEMS);
    const app = createApp({ db, config: testConfig({ apifyApiToken: "apify_test" }), fetchImpl });
    const rita = await signIn(app, "rita");
    const ann = await signIn(app, "ann");
    const vic = await signIn(app, "vic");

    const before = await get(app, rita, "/enrich");
    expect(before).toContain("New enrichment run");
    expect(before).toContain("All 4 waiting leads");
    // The waiting leads are listed by the scrape they came from, and one scrape can be chosen.
    expect(before).toContain("Waiting, by scrape");
    expect(await get(app, rita, "/enrich?import=1")).toContain("Chosen below");
    expect(before).not.toContain("apify_test");
    expect((await post(app, vic, "/enrich")).status).toBe(403);

    expect(message(await post(app, rita, "/enrich", { limit: "" }))).toContain("Asked for approval to enrich 4 lead(s), up to $0.50");
    expect(calls).toHaveLength(0);
    // The admin gets the button on the Enrich page itself; a reviewer only sees that it is waiting.
    const annEnrich = await get(app, ann, "/enrich");
    expect(annEnrich).toContain("Approve and start");
    expect(annEnrich).toContain('action="/approvals/1/decide"');
    const ritaEnrich = await get(app, rita, "/enrich");
    expect(ritaEnrich).toContain("Waiting for an admin");
    expect(ritaEnrich).not.toContain("Approve and start");
    const approvals = await get(app, ann, "/approvals");
    expect(approvals).toContain("Enrich leads on Apify (costs money) #1");
    expect(approvals).toContain("Up to $0.50");
    expect(approvals).toContain("Approve and start the run");
    // A reviewer cannot approve the spend.
    expect((await post(app, rita, "/approvals/1/decide", { decision: "approve" })).status).toBe(403);
    expect(calls).toHaveLength(0);

    expect(message(await post(app, ann, "/approvals/1/decide", { decision: "approve" }))).toContain("The enrichment run has started");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);

    // Opening the page collects the finished run.
    const after = await get(app, rita, "/enrich");
    expect(after).toContain("2 enriched");
    expect(after).toContain("1 wrong business");
    expect(after).toContain("Totally Other Place");
    expect(after).toContain("$0.03");
    const lead = await get(app, rita, "/leads?tab=all&lead=1");
    expect(lead).toContain("info@alphavet.com");
    expect(lead).toContain("works for Zoca");
    // The Review list can be narrowed to the leads enrichment kept details for.
    const all = await get(app, rita, "/leads");
    expect(all).toContain("Show only enriched leads (2)");
    expect(all).toContain("Delta Pets");
    const only = await get(app, rita, "/leads?enriched=1");
    expect(only).toContain("Alpha Vet");
    expect(only).toContain("Beta Animal Hospital");
    expect(only).not.toContain("Delta Pets");
    expect(only).not.toContain("Echo Clinic");
    expect(await get(app, ann, "/settings")).toContain("enrichMonthlyCapUsd");

    // The finished run is approved from this page, with no stop at Review: its enriched leads
    // go into a batch of their own, which still waits for an admin.
    expect(after).toContain('action="/enrich/1/to-export"');
    expect(after).toContain("Approve 4 for export");
    expect(await get(app, vic, "/enrich")).not.toContain("for export");
    expect((await post(app, vic, "/enrich/1/to-export")).status).toBe(403);
    const sent = await post(app, rita, "/enrich/1/to-export");
    expect(message(sent)).toContain("4 lead(s) approved");
    // Split by industry. Google gave a category for two of them. The lead Google did not find and
    // the one it returned another business for have no Google category, so they fit none (even
    // "Delta Pets" in a pet scrape), and their batch waits as a draft.
    expect(message(sent)).toContain("2 batches created, one per industry: #1 Pet care (2), #2 Other (2).");
    expect((await notEligible(db)).leads.filter((lead) => lead.reason === "category").map((lead) => [lead.business_name, lead.detail]).sort()).toEqual([
      ["Delta Pets", "Google did not find this business, so it has no Google category"],
      ["Echo Clinic", "Google returned a different business, so it has no Google category"],
    ]);
    expect(message(sent)).toContain("Approval requested for #1.");
    expect((await leadStatuses(db, 1)).filter((lead) => lead.status === "approved")).toHaveLength(4);
    expect(await many(db, "SELECT decision, count(*)::int AS n FROM audit_decisions GROUP BY decision")).toEqual([{ decision: "approve", n: 4 }]);
    expect(await many(db, "SELECT status FROM export_batches ORDER BY id")).toEqual([{ status: "awaiting_approval" }, { status: "draft" }]);
    const later = await get(app, rita, "/enrich");
    expect(later).not.toContain('action="/enrich/1/to-export"');
    expect(later).toContain('href="/exports/1"');
    // Pressing again changes nothing.
    expect(message(await post(app, rita, "/enrich/1/to-export"))).toContain("No lead of run #1 was left");
    await db.close();
  });

  it("rejects a permanently closed business when a run is approved from the page, and waits for VICIdial when it is connected", async () => {
    const { db, reviewer, admin } = await setup();
    const { fetchImpl } = fakeApify([{ ...ITEMS[0]!, permanentlyClosed: true }, ITEMS[1]!]);
    const config = testConfig({ apifyApiToken: "apify_test" });
    const run = await createEnrichRun(db, { user: reviewer, importId: null, limit: null });
    await approve(db, reviewer, admin, run.runId);
    await startEnrichRun(db, config, fetchImpl, { user: admin, runId: run.runId });
    await collectEnrichRun(db, config, fetchImpl, run.runId);
    // VICIdial connected and not asked yet: nothing is approvable, and the row says why.
    expect(await runExportStates(db, true)).toEqual(new Map([[run.runId, { toApprove: 0, ready: 0, unchecked: 4, batches: [] }]]));
    expect(await approveEnrichRun(db, { user: reviewer, runId: run.runId, minReviews: 9, needVici: true })).toEqual({ approved: 0, closed: 0, few: 0 });
    expect(await approveEnrichRun(db, { user: reviewer, runId: run.runId, minReviews: 9, needVici: false })).toEqual({ approved: 3, closed: 1, few: 0 });
    expect((await leadStatuses(db, 1)).find((lead) => lead.name === "Alpha Vet")).toEqual({ name: "Alpha Vet", status: "rejected", reason: "Google lists this business as permanently closed." });
    expect(await runExportStates(db, false)).toEqual(new Map([[run.runId, { toApprove: 0, ready: 3, unchecked: 0, batches: [] }]]));
    await db.close();
  });

  it("makes a batch per scrape on the Export page, never one batch of two scrapes", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    await addUser(db, "Ann", "admin");
    await saveSettings(db, { ...MANUAL, categoryCheck: false }, 2);
    await importCsv(db, rita, "Name,Phone,City,State\nCalm Spa,937-555-0301,Dayton,OH\nStill Spa,937-555-0302,Dayton,OH\n", "Octoparse: Wellness - CA");
    await importCsv(db, rita, "Name,Phone,City,State\nIron Gym,937-555-0311,Dayton,OH\n", "Octoparse: Fitness - CA");
    await db.query("UPDATE leads SET status = 'approved' WHERE status = 'in_review'");
    const app = createApp({ db, config: testConfig(), fetchImpl: fakeApify([]).fetchImpl });
    const who = await signIn(app, "rita");
    const page = await get(app, who, "/exports");
    expect(page).toContain("Each scrape gets a batch of its own");
    expect(page).toContain("Wellness - CA");
    expect(page).toContain("Fitness - CA");
    expect(page).toContain("Make batches for all 2 scrapes");
    // One scrape by its own button: the other scrape's lead stays out of it.
    expect(message(await post(app, who, "/exports", { import_id: "2", name: "Fitness - CA" }))).toContain("Batch created with 1 lead(s)");
    expect(await get(app, who, "/exports")).not.toContain("Make batches for all");
    expect(message(await post(app, who, "/exports", { each: "1" }))).toContain("Wellness - CA: Batch created with 2 lead(s). Approval requested.");
    expect(await many(db, "SELECT e.name, count(*)::int AS n FROM export_batches e JOIN export_batch_leads b ON b.batch_id = e.id GROUP BY e.id, e.name ORDER BY e.id")).toEqual([
      { name: "Fitness - CA", n: 1 },
      { name: "Wellness - CA", n: 2 },
    ]);
    expect(await get(app, who, "/exports")).toContain("No approved leads are waiting to be exported.");
    await db.close();
  });

  it("puts one industry's leads from every scrape into a single batch with a single approval", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    await addUser(db, "Ann", "admin");
    await saveSettings(db, MANUAL, 2);
    await importCsv(db, rita, "Name,Phone,City,State\nIron Gym,937-555-0311,Austin,TX\nSteel Gym,937-555-0312,Austin,TX\n", "Octoparse: Fitness / Gym - TX");
    await importCsv(db, rita, "Name,Phone,City,State\nCoast Gym,937-555-0313,Fresno,CA\n", "Octoparse: Fitness / Gym - CA");
    await importCsv(db, rita, "Name,Phone,City,State\nCalm Spa,937-555-0301,Fresno,CA\nStill Spa,937-555-0302,Fresno,CA\n", "Octoparse: Wellness - CA");
    await db.query("UPDATE leads SET status = 'approved' WHERE status = 'in_review'");
    const app = createApp({ db, config: testConfig(), fetchImpl: fakeApify([]).fetchImpl });
    const who = await signIn(app, "rita");

    // The card opens on the industries: one row each, with the scrapes its leads are from.
    const page = (await get(app, who, "/exports")).replace(/<!-- -->/g, "");
    expect(page).toContain("By industry, scrapes combined");
    expect(page).toMatch(/<tr data-industry="fitness">.*?from 2 scrape\(s\): Fitness \/ Gym - CA, Fitness \/ Gym - TX.*?<td>3<\/td>/s);
    expect(page).toMatch(/<tr data-industry="wellness">.*?from 1 scrape\(s\): Wellness - CA.*?<td>2<\/td>/s);
    expect(page).toContain("Make a batch for each of the 2 industries");
    expect(page).not.toContain('name="import_id"');
    // One scrape at a time is still there, on the other tab.
    const perScrape = await get(app, who, "/exports?by=scrape");
    expect(perScrape).toContain('name="import_id"');
    expect(perScrape).toContain("Make batches for all 3 scrapes");
    expect(perScrape).not.toContain("data-industry=");

    // Both gym scrapes in one batch, named as typed, with one approval asked for. The spas stay out.
    const asked = message(await post(app, who, "/exports", { industry: "fitness", name: "Gyms, every state" }));
    expect(asked).toContain("Batch created with 3 lead(s), Fitness. Approval requested.");
    expect(await many(db, "SELECT e.name, e.status, count(*)::int AS n, count(DISTINCT l.run_id)::int AS scrapes FROM export_batches e JOIN export_batch_leads b ON b.batch_id = e.id JOIN leads l ON l.id = b.lead_id GROUP BY e.id ORDER BY e.id")).toEqual([
      { name: "Gyms, every state", status: "awaiting_approval", n: 3, scrapes: 2 },
    ]);
    expect(await many(db, "SELECT subject_type, status FROM approvals")).toEqual([{ subject_type: "export_batch", status: "pending" }]);
    expect(message(await post(app, who, "/exports", { industry: "fitness", name: "Again" }))).toContain("No approved leads of that industry are waiting");
    expect(message(await post(app, who, "/exports", { industry: "nothing", name: "x" }))).toContain("That industry does not exist.");

    // Every industry at once: here only the spas are left.
    expect(message(await post(app, who, "/exports", { industry: "all" }))).toContain("Batch created with 2 lead(s), Wellness. Approval requested.");
    expect(await get(app, who, "/exports")).toContain("No approved leads are waiting to be exported.");

    // An admin who makes such a batch is asked to approve it there and then.
    await importCsv(db, rita, "Name,Phone,City,State\nPeak Gym,937-555-0314,Reno,NV\n", "Octoparse: Fitness / Gym - NV");
    await db.query("UPDATE leads SET status = 'approved' WHERE status = 'in_review'");
    const ann = await signIn(app, "ann");
    const made = await post(app, ann, "/exports", { industry: "fitness", name: "Gyms, Nevada" });
    expect(made.headers.get("location")).toMatch(/\?confirm=3$/);
    await db.close();
  });

  it("says Apify is not connected when there is no token, and an approved run then does not start", async () => {
    const { db } = await setup();
    const { fetchImpl, calls } = fakeApify(ITEMS);
    const app = createApp({ db, config: testConfig(), fetchImpl });
    const ann = await signIn(app, "ann");
    expect(await get(app, ann, "/enrich")).toContain("Apify is not connected");
    await post(app, ann, "/enrich", { limit: "2" });
    expect(message(await post(app, ann, "/approvals/1/decide", { decision: "approve" }))).toContain("Approved, but the run did not start: Apify is not connected");
    expect(calls).toHaveLength(0);
    expect(await get(app, ann, "/enrich")).toContain("Approved, not started");
    expect(message(await post(app, ann, "/enrich/1/cancel"))).toContain("Run cancelled");
    await db.close();
  });

    // A mixed upload (several cities in one file) is "Other" by its name, so nothing told a
    // reviewer which of its leads were beauty businesses before paying to enrich them all.
    const MIXED =
      "Name,Phone,Address,City,State,Zip,Category\n" +
      "Glow Lash Studio,314-555-0101,12 Main St,St. Louis,MO,63101,Eyelash salon\n" +
      "Iron Gym,314-555-0102,34 Oak Ave,St. Louis,MO,63102,Gym\n" +
      "Serenity Med Spa,516-555-0103,56 Elm St,Hempstead,NY,11550,Medical clinic\n" +
      "Grand Hotel,410-555-0104,78 Pine St,Baltimore,MD,21201,Hotel\n" +
      "Mystery Place,951-555-0105,90 Fir St,Riverside,CA,92501,\n";

    it("offers a box that ticks every category of a scrape, the small ones folded away included", async () => {
      const db = await freshDb();
      const reviewer = await addUser(db, "Rita", "reviewer");
      const admin = await addUser(db, "Ann", "admin");
      await saveSettings(db, MANUAL, admin.id);
      // Five gyms, and thirteen categories with one lead each: more than twelve categories, so the
      // small ones are folded away under the table.
      const kinds = ["Yoga studio", "Pilates studio", "Hotel", "Bakery", "Florist", "Dentist", "Lawyer", "Bank", "Cafe", "Bar", "Museum", "Library", "Pharmacy"];
      const csv =
        "Name,Phone,Address,City,State,Zip,Category\n" +
        [1, 2, 3, 4, 5].map((n) => `Iron Gym ${n},314-555-010${n},${n} Oak Ave,St. Louis,MO,63102,Gym\n`).join("") +
        kinds.map((kind, at) => `Place ${at},314-555-02${String(at).padStart(2, "0")},${at + 10} Elm St,St. Louis,MO,63103,${kind}\n`).join("");
      await importCsv(db, reviewer, csv, "Octoparse: Mixed St. Louis");
      const app = createApp({ db, config: testConfig(), fetchImpl: fakeApify([]).fetchImpl });
      const rita = await signIn(app, "rita");

      const page = await get(app, rita, "/enrich");
      expect(page).toContain("data-all");
      expect(page).toMatch(/<tr data-category="gym">[\s\S]*?name="category" value="gym" data-n="5"/);
      expect(page).not.toMatch(/<tr data-category="hotel">/);
      expect(page).toContain("13 more categories with fewer than 5 leads each");
      expect(page).toContain("data-small");
      // The folded categories are on the page as hidden boxes, so ticking all can tick them.
      const small = [...page.matchAll(/<input type="checkbox" name="category" value="([^"]+)" data-small-item="true" data-n="1" hidden/g)].map((found) => found[1]!);
      expect(small).toHaveLength(13);
      expect(small).toContain("hotel");
      // The script that does the ticking is on the page, and is valid JavaScript.
      const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((found) => found[1]!).find((code) => code.includes("data-categories-of"));
      expect(script).toBeDefined();
      expect(() => new Function(script!)).not.toThrow();

      // What the browser sends with everything ticked: the gyms and every small category.
      expect(message(await post(app, rita, "/enrich", { from: "categories", category: ["gym", ...small] }))).toContain("Asked for approval to enrich 18 lead(s)");
      await db.close();
    });

    it("counts a mixed scrape's leads by industry, and can enrich only the ones of one industry", async () => {
      const db = await freshDb();
      const reviewer = await addUser(db, "Rita", "reviewer");
      const admin = await addUser(db, "Ann", "admin");
      await saveSettings(db, MANUAL, admin.id);
      const { runId } = await importCsv(db, reviewer, MIXED, "Referrizer Vol 2026-11-20 St. Louis + Long Island + Baltimore + Riverside");
      const app = createApp({ db, config: testConfig(), fetchImpl: fakeApify([]).fetchImpl });
      const rita = await signIn(app, "rita");

      const page = await get(app, rita, "/enrich");
      // The name of the scrape says no industry, so its leads are sorted by their own: the lash
      // studio and the med spa (by name) are beauty, the gym is fitness, the hotel is none of the
      // industries, and the one with no category cannot be told.
      expect(page).toContain('<span class="chip">Mixed</span>');
      // A reviewer reads the industries from the row's "Only:" links, so they are not said twice.
      expect(page).not.toContain('<div class="tiny muted">2 beauty, 1 fitness</div>');
      expect(page).toContain('<td data-kind="on">3</td>');
      expect(page).toContain('<td data-kind="off"><strong>1</strong></td>');
      expect(page).toContain('<td data-kind="unknown">1</td>');
      expect(page).toMatch(/title="Enrich only this scrape&#39;s 2 beauty leads">\s*2 beauty\s*<\/a>/);
      expect(page).toContain(`/enrich?import=${runId}&amp;kind=beauty#new-run`);
      expect(page).toMatch(/title="Enrich only this scrape&#39;s 1 fitness leads">\s*1 fitness\s*<\/a>/);
      expect(page).toContain(`/enrich?import=${runId}&amp;kind=fitness#new-run`);
      expect(page).toContain("2 beauty, 1 fitness by category)");
      expect(page).toContain("Only the pet care leads, by the category in the scraped file");
      expect(await get(app, rita, `/enrich?import=${runId}&kind=beauty`)).toMatch(/<option value="beauty" selected(="")?>/);

      // The run holds only the two beauty leads; the others stay waiting.
      expect(message(await post(app, rita, "/enrich", { import_id: String(runId), kind: "beauty", limit: "" }))).toContain("Asked for approval to enrich 2 lead(s)");
      const picked = await many<{ business_name: string }>(
        db,
        "SELECT l.business_name FROM enrich_run_leads x JOIN leads l ON l.id = x.lead_id WHERE x.run_id = 1 ORDER BY l.business_name",
      );
      expect(picked.map((lead) => lead.business_name)).toEqual(["Glow Lash Studio", "Serenity Med Spa"]);
      expect(await countEligible(db, runId)).toBe(3);

      // The leads left behind are sorted by their scraped category in a table of their own scrape,
      // and a run can be made of the ticked categories together.
      const left = await get(app, rita, "/enrich");
      expect(left).not.toContain("Waiting, by category");
      expect(left).toContain(`data-categories-of="${runId}"`);
      expect(left).toContain(`<input type="hidden" name="import_id" value="${runId}"/>`);
      expect(left).toMatch(/<tr data-category="gym">[\s\S]*?<strong>Gym<\/strong>[\s\S]*?<span class="chip ok">Fitness<\/span><\/td><td>1<\/td><td>\$/);
      expect(left).toMatch(/<tr data-category="hotel">[\s\S]*?<span class="chip">Other<\/span>/);
      expect(left).toMatch(/<tr data-category="hotel">/);
      expect(left).toMatch(/<tr data-category="">[\s\S]*?No category in the file/);
      expect(left).not.toMatch(/<tr data-category="eyelash salon">/);
      expect(left).toContain("Enrich the ticked categories");
      // Nothing ticked makes no run: the table is never read as "every waiting lead".
      expect(message(await post(app, rita, "/enrich", { from: "categories" }))).toContain("Tick at least one category to enrich.");
      expect(message(await post(app, rita, "/enrich", { from: "categories", category: ["gym", "hotel"] }))).toContain("Asked for approval to enrich 2 lead(s)");
      const ticked = await many<{ business_name: string }>(
        db,
        "SELECT l.business_name FROM enrich_run_leads x JOIN leads l ON l.id = x.lead_id WHERE x.run_id = 2 ORDER BY l.business_name",
      );
      expect(ticked.map((lead) => lead.business_name)).toEqual(["Grand Hotel", "Iron Gym"]);
      expect(await countEligible(db, runId)).toBe(1);
      expect(message(await post(app, rita, "/enrich", { from: "categories", category: ["gym"] }))).toContain("No waiting lead is filed under the ticked categories any more.");

      // Asking again for the beauty leads finds none left, and says so without making a run.
      expect(message(await post(app, rita, "/enrich", { import_id: String(runId), kind: "beauty", limit: "" }))).toContain("None of the 1 waiting lead(s) here has a scraped category that says beauty.");
      // Ticked with "send the unticked ones to Not eligible": the other categories of the same
      // scrape leave the queue with that reason; a lead with no category and other scrapes stay.
      const spa = await importCsv(
        db,
        reviewer,
        "Name,Phone,Address,City,State,Zip,Category\n" +
          "Calm Hands,213-555-0101,1 A St,Los Angeles,CA,90001,Massage spa\n" +
          "Cut Above,213-555-0102,2 B St,Los Angeles,CA,90002,Beauty salon\n" +
          "Polish Bar,213-555-0103,3 C St,Los Angeles,CA,90003,Nail salon\n" +
          "No Label,213-555-0104,4 D St,Los Angeles,CA,90004,\n",
        "Octoparse: Spa / Massage – CA",
      );
      const vet = await importCsv(db, reviewer, "Name,Phone,Address,City,State,Zip,Category\nPaws Clinic,213-555-0105,5 E St,Los Angeles,CA,90005,Veterinarian\n", "Octoparse: Referrizer Vet");
      // Each scrape has its own table of categories, and a run from one takes only that scrape's leads.
      const twoTables = (await get(app, rita, "/enrich")).replace(/\s+/g, " ");
      expect(twoTables).toContain("Send the unticked categories of this scrape to Not eligible");
      expect(twoTables).toContain("Categories in Spa / Massage – CA");
      expect(twoTables).toContain("Categories in Referrizer Vet");
      expect(twoTables).toContain(`data-categories-of="${spa.runId}"`);
      expect(twoTables).toContain(`data-categories-of="${vet.runId}"`);
      // Each table says what the import's duplicate check found, and can ask to delete its scrape.
      expect(twoTables).toContain("rows was a duplicate of an earlier file when it was imported.");
      expect(twoTables).toContain(`formaction="/imports/${vet.runId}/request-delete"`);
      // With more than one table each is folded to its heading, with an arrow that opens it and a
      // line saying what is inside. "Show them all" for one scrape brings that one open.
      const tableOf = (page: string, runId: number) => page.match(new RegExp(`<form id="categories-${runId}"[^>]*>`))![0];
      expect(tableOf(twoTables, spa.runId)).toContain('class="card flush fold"');
      expect(tableOf(twoTables, vet.runId)).toContain('class="card flush fold"');
      expect(twoTables).toContain(`aria-expanded="false" aria-controls="categories-body-${spa.runId}"`);
      expect(twoTables).toContain("4 waiting · at most $");
      const oneOpen = (await get(app, rita, `/enrich?categories=${spa.runId}`)).replace(/\s+/g, " ");
      expect(tableOf(oneOpen, spa.runId)).toContain('class="card flush fold open"');
      expect(tableOf(oneOpen, vet.runId)).toContain('class="card flush fold"');
      const foldScripts = [...twoTables.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((found) => found[1]!).filter((code) => code.includes("le-js") || code.includes("data-fold-of"));
      expect(foldScripts).toHaveLength(2);
      for (const code of foldScripts) expect(() => new Function(code)).not.toThrow();
      expect(message(await post(app, rita, "/enrich", { from: "categories", import_id: String(vet.runId), category: ["massage spa"] }))).toContain(
        "No waiting lead is filed under the ticked categories any more.",
      );
      expect(message(await post(app, rita, "/enrich", { from: "categories", import_id: String(spa.runId), category: ["massage spa"], aside: "1" }))).toContain(
        "Nothing is spent until an admin approves it. 3 lead(s) in the unticked categories of the same scrape went to Not eligible.",
      );
      // The lead with no category goes too, so nothing of the scrape is left waiting.
      expect((await leadStatuses(db, spa.runId)).map((lead) => [lead.name, lead.status, lead.reason])).toEqual([
        ["Calm Hands", "in_review", null],
        ["Cut Above", "rejected", "Category not picked for this scrape: Beauty salon"],
        ["Polish Bar", "rejected", "Category not picked for this scrape: Nail salon"],
        ["No Label", "rejected", "Category not picked for this scrape: no category in the file"],
      ]);
      expect(await countEligible(db, vet.runId)).toBe(1);
      const aside = await notEligible(db);
      expect(aside.counts.unpicked).toBe(3);
      expect(await get(app, rita, "/not-eligible?why=unpicked")).toContain("Cut Above");
      // With nothing of it waiting, the scrape's table has left the Enrich page.
      expect(await get(app, rita, "/enrich")).not.toContain(`data-categories-of="${spa.runId}"`);
      // The set-aside leads can be put back from Not eligible, and then from the scrape's own table.
      expect(await get(app, rita, "/not-eligible?why=unpicked")).toContain("Put these 3 leads back");
      expect(message(await post(app, rita, "/not-eligible/put-back", { import_id: String(vet.runId) }))).toContain("nothing changed");
      expect(message(await post(app, rita, "/not-eligible/put-back", { import_id: String(spa.runId) }))).toContain("3 lead(s) were put back and wait for enrichment again.");
      expect((await leadStatuses(db, spa.runId)).map((lead) => [lead.name, lead.status, lead.reason]).slice(1)).toEqual([
        ["Cut Above", "in_review", null],
        ["Polish Bar", "in_review", null],
        ["No Label", "in_review", null],
      ]);
      expect((await notEligible(db)).counts.unpicked).toBe(0);
      // Ticking "No category in the file" keeps those leads; the rest can be sent off afterwards in one press.
      expect(message(await post(app, rita, "/enrich", { from: "categories", import_id: String(spa.runId), category: ["__none__"], aside: "1" }))).toContain(
        "enrich 1 lead(s)",
      );
      expect((await notEligible(db)).counts.unpicked).toBe(2);
      await post(app, rita, "/not-eligible/put-back", { import_id: String(spa.runId) });
      const withAside = (await get(app, rita, "/enrich")).replace(/\s+/g, " ");
      expect(withAside).not.toContain(`data-set-aside="${spa.runId}"`);
      await post(app, rita, "/enrich", { from: "categories", import_id: String(spa.runId), category: ["nail salon"] });
      expect(message(await post(app, rita, "/enrich/set-aside-rest", { import_id: String(spa.runId) }))).toContain("1 lead(s) still waiting in that scrape went to Not eligible.");
      expect(await get(app, rita, "/enrich")).not.toContain(`data-categories-of="${spa.runId}"`);
      // A kind the app does not know is refused, not treated as "all".
      expect(message(await post(app, rita, "/enrich", { import_id: String(runId), kind: "plumbing", limit: "" }))).toContain('"plumbing" is not a kind of business this app knows.');
      await db.close();
    });

    it("sends a scrape's unticked categories to Not eligible without enriching anything", async () => {
      const db = await freshDb();
      const rita = await addUser(db, "Rita", "reviewer");
      await addUser(db, "Ann", "admin");
      await saveSettings(db, MANUAL, 2);
      const app = createApp({ db, config: testConfig(), fetchImpl: fakeApify([]).fetchImpl });
      const who = await signIn(app, "rita");
      const gyms = await importCsv(
        db,
        rita,
        "Name,Phone,Address,City,State,Zip,Category\n" +
          "Iron Gym,480-555-0101,1 A St,Mesa,AZ,85201,Gym\n" +
          "Fun Park,480-555-0102,2 B St,Mesa,AZ,85202,Amusement park\n" +
          "Play Place,480-555-0103,3 C St,Mesa,AZ,85203,Indoor playground\n" +
          "No Label,480-555-0104,4 D St,Mesa,AZ,85204,\n",
        "Octoparse: Fitness / Gym – AZ",
      );
      const spa = await importCsv(db, rita, "Name,Phone,Address,City,State,Zip,Category\nCalm Hands,480-555-0105,5 E St,Mesa,AZ,85205,Massage spa\n", "Octoparse: Spa – AZ");
      const page = (await get(app, who, "/enrich")).replace(/\s+/g, " ");
      expect(page).toMatch(new RegExp(`data-categories-of="${gyms.runId}"[^>]*data-waiting="4".*?formaction="/enrich/set-aside-unticked"`));

      // Gym is ticked, so it stays waiting; the other three go. No run is made and nothing is asked of an admin.
      expect(message(await post(app, who, "/enrich/set-aside-unticked", { import_id: String(gyms.runId), category: ["gym"] }))).toContain(
        "3 lead(s) in the unticked categories of that scrape went to Not eligible. Nothing was enriched; the ticked categories still wait.",
      );
      expect((await leadStatuses(db, gyms.runId)).map((lead) => [lead.name, lead.status, lead.reason])).toEqual([
        ["Iron Gym", "in_review", null],
        ["Fun Park", "rejected", "Category not picked for this scrape: Amusement park"],
        ["Play Place", "rejected", "Category not picked for this scrape: Indoor playground"],
        ["No Label", "rejected", "Category not picked for this scrape: no category in the file"],
      ]);
      expect(message(await post(app, who, "/enrich/set-aside-unticked", { import_id: String(gyms.runId), category: ["gym"] }))).toContain("is in a ticked category, so nothing changed");
      // With nothing ticked every lead still waiting in the scrape goes, and its table leaves the page.
      expect(message(await post(app, who, "/enrich/set-aside-unticked", { import_id: String(gyms.runId) }))).toContain("All 1 waiting lead(s) of that scrape went to Not eligible. Nothing was enriched.");
      expect(await get(app, who, "/enrich")).not.toContain(`data-categories-of="${gyms.runId}"`);
      expect(await many(db, "SELECT id FROM enrich_runs")).toEqual([]);
      expect(await many(db, "SELECT id FROM approvals")).toEqual([]);
      // The other scrape is not touched, and Put them back undoes all of it.
      expect(await countEligible(db, spa.runId)).toBe(1);
      expect(message(await post(app, who, "/not-eligible/put-back", { import_id: String(gyms.runId) }))).toContain("4 lead(s) were put back and wait for enrichment again.");
      await db.close();
    });

    it("sorts an enriched lead by the category Google gave, and keeps places the lists do not take out of every industry", async () => {
      const db = await freshDb();
      const rita = await addUser(db, "Rita", "reviewer");
      const ann = await addUser(db, "Ann", "admin");
      await saveSettings(db, { ...MANUAL, enrichMinReviews: 0 }, ann.id);
      const config = testConfig({ apifyApiToken: "apify_test" });
      // Every row was scraped as "Gym". Google says what each one is.
      const apify = fakeApify([
        { title: "Iron Gym", placeId: ID("A"), categoryName: "Gym" },
        { title: "Mesa Fitness Center", placeId: ID("B"), categoryName: "Recreation center" },
        { title: "Peak Fitness Therapy", placeId: ID("C"), categoryName: "Physical therapist" },
        { title: "Tucson JCC Fitness", placeId: ID("D"), categoryName: "Gym" },
        // Google's listing has no category at all.
        { title: "Summit Gym", placeId: ID("E") },
      ]);
      const gyms = await importCsv(
        db,
        rita,
        "Name,Phone,City,State,Place_id,Category\n" +
          `Iron Gym,480-555-0201,Mesa,AZ,${ID("A")},Gym\nMesa Fitness Center,480-555-0202,Mesa,AZ,${ID("B")},Gym\n` +
          `Peak Fitness Therapy,480-555-0203,Mesa,AZ,${ID("C")},Gym\nTucson JCC Fitness,480-555-0204,Tucson,AZ,${ID("D")},Gym\n` +
          `Summit Gym,480-555-0205,Mesa,AZ,${ID("E")},Gym\n`,
        "Octoparse: Fitness / Gym – AZ",
      );
      const run = await createEnrichRun(db, { user: rita, importId: gyms.runId, limit: null });
      await approve(db, rita, ann, run.runId);
      await startEnrichRun(db, config, apify.fetchImpl, { user: ann, runId: run.runId });
      await collectEnrichRun(db, config, apify.fetchImpl, run.runId);
      expect(await approveEnrichRun(db, { user: rita, runId: run.runId, minReviews: 0, needVici: false })).toMatchObject({ approved: 5 });

      // Only the gym is fitness now. The therapist is wellness; the recreation centre and the JCC fit
      // nothing, and neither does the gym Google gave no category for, whatever its scraped row says.
      expect((await waitingByIndustry(db)).map((industry) => [industry.group, industry.leads, industry.categories])).toEqual([
        ["fitness", 1, [{ category: "Gym", leads: 1 }]],
        ["wellness", 1, [{ category: "Physical therapist", leads: 1 }]],
        ["other", 3, [{ category: "Gym", leads: 1 }, { category: "No Google category after enrichment", leads: 1 }, { category: "Recreation center", leads: 1 }]],
      ]);
      expect((await notEligible(db)).leads.map((lead) => [lead.business_name, lead.reason, lead.detail]).sort()).toEqual([
        ["Mesa Fitness Center", "category", "Not a kind of place the lists take: Recreation center"],
        ["Summit Gym", "category", "Google lists it with no category"],
        ["Tucson JCC Fitness", "category", 'Its name says it is not a business for the lists ("JCC")'],
      ]);
      // The Export page lists what each industry holds before a batch is made, also for one scrape.
      const app = createApp({ db, config, fetchImpl: apify.fetchImpl });
      const page = (await get(app, await signIn(app, "rita"), "/exports")).replace(/<!-- -->/g, "").replace(/\s+/g, " ");
      expect(page).toContain("Check the categories first: 2 lead(s) in 2 industries, and 3 that fit none and are kept out of them");
      expect(page).toContain("<td>No Google category after enrichment</td>");
      expect(page).toMatch(/data-category-table.*?<strong>Fitness<\/strong><\/td> ?<td>Gym<\/td> ?<td>1<\/td>.*?<strong>Other<\/strong><\/td> ?<td>Gym<\/td> ?<td>1<\/td>.*?<td>Recreation center<\/td> ?<td>1<\/td>/);
      // The fitness batch takes the one gym.
      const made = await createBatch(db, { user: rita, name: "Gyms", targetRef: null, runId: null, group: "fitness" });
      expect((await getBatchLeads(db, made.batchId)).map((lead) => lead.business_name)).toEqual(["Iron Gym"]);
      await db.close();
    });

});
