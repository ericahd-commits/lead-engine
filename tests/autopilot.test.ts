import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/adapters/octoparse.js";
import { decideApproval } from "../src/approvals.js";
import { pipelineTick } from "../src/autopilot.js";
import { testConfig } from "../src/config.js";
import { googleFacts } from "../src/enrich.js";
import { batchCsv, downloadBatch, getBatchLeads } from "../src/exports.js";
import { DEFAULT_SETTINGS, saveSettings } from "../src/settings.js";
import { viciChecksIdle } from "../src/viciCheck.js";
import { addUser, freshDb, importCsv, leadStatuses } from "./helpers.js";

const ID = (letter: string) => `ChIJ${letter.repeat(23)}`;
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

const CSV =
  "Title,Phone,Website,Address,City,State,Postal_Code,Place_id\n" +
  `Alpha Vet,(937) 555-0101,alphavet.com,"12 Main St, Dayton, OH 45402",Dayton,Ohio,45402,${ID("A")}\n` +
  `Beta Animal Hospital,(937) 555-0102,betavet.com,"40 Oak Ave, Dayton, OH 45402",Dayton,Ohio,45402,${ID("B")}\n` +
  `Alpha Vet Dr Smith,(937) 555-0101,alphavet.com,"12 Main St, Dayton, OH 45402",Dayton,Ohio,45402,${ID("C")}\n` +
  `Delta Pets,(937) 555-0104,,"9 Elm St, Dayton, OH 45402",Dayton,Ohio,45402,${ID("D")}\n` +
  `Gone Grooming,(937) 555-0106,,"3 Ash St, Dayton, OH 45402",Dayton,Ohio,45402,${ID("G")}\n`;

const ALPHA = {
  title: "Alpha Vet",
  address: "12 Main St, Dayton, OH 45402",
  street: "12 Main St",
  city: "Dayton",
  state: "Ohio",
  postalCode: "45402",
  placeId: ID("A"),
  website: "https://alphavet.com/",
  phone: "(937) 555-0101",
  phoneUnformatted: "+19375550101",
  categoryName: "Veterinarian",
  totalScore: 4.7,
  reviewsCount: 31,
  reviewsDistribution: { oneStar: 3, twoStar: 1, threeStar: 0, fourStar: 0, fiveStar: 27 },
  permanentlyClosed: false,
  emails: ["info@alphavet.com"],
  reviews: [
    { stars: 1, publishedAtDate: daysAgo(2), publishAt: "2 days ago", text: "Rude, slow<br>service", responseFromOwnerText: "We are sorry." },
    { stars: 5, publishedAtDate: daysAgo(20), publishAt: "2 weeks ago", text: "Great", responseFromOwnerText: null },
    { stars: 5, publishedAtDate: daysAgo(400), publishAt: "a year ago", text: null },
  ],
};
const ITEMS = [
  ALPHA,
  { title: "Beta Animal Hospital", address: "40 Oak Ave, Dayton, OH 45402", placeId: ID("B"), categoryName: "Animal hospital", totalScore: 5, reviewsCount: 12, reviews: [] },
  { title: "Gone Grooming", address: "3 Ash St, Dayton, OH 45402", placeId: ID("G"), categoryName: "Pet groomer", permanentlyClosed: true },
];

const ON = { ...DEFAULT_SETTINGS, handsFree: true, enrichReviewsPerLead: 100 };

const VICI = { url: "https://dialer.example.test/vicidial/non_agent_api.php", user: "leadengine", pass: "s3cret-pass" };

// Stand-ins for VICIdial and Apify in one. Delta Pets' number is already in VICIdial.
function fakeServices(): { fetchImpl: FetchLike; started: { url: string; body: Record<string, unknown> }[] } {
  const started: { url: string; body: Record<string, unknown> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const target = new URL(String(url));
    if (target.host === "dialer.example.test") {
      const query = target.searchParams;
      if (query.get("function") === "lead_field_info") return new Response("400003", { status: 200 });
      if (query.get("function") === "list_info") return new Response(`ERROR: list_info LIST DOES NOT EXIST: |leadengine|${query.get("list_id")}`, { status: 200 });
      const phone = query.get("phone_number") ?? "";
      return new Response(phone === "9375550104" ? `search_key|records_found|lead_ids\n${phone}|1|77` : `ERROR: lead_search NO MATCHES FOUND IN THE SYSTEM: |leadengine|||${phone}`, { status: 200 });
    }
    const answer = (data: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
    if (target.pathname.endsWith("/runs")) {
      started.push({ url: String(url), body: JSON.parse(init!.body!) });
      return answer({ data: { id: "R1", status: "READY", defaultDatasetId: "D1" } });
    }
    if (target.pathname === "/v2/actor-runs/R1") return answer({ data: { status: "SUCCEEDED", usageTotalUsd: 0.04 } });
    if (target.pathname === "/v2/datasets/D1/items") return answer(ITEMS);
    return { ok: false, status: 404, text: async () => "" };
  };
  return { fetchImpl, started };
}

describe("the Google review details", () => {
  it("counts owner responses, recent and bad reviews, and keeps Google's star totals", () => {
    const facts = googleFacts(ALPHA, { now: new Date(), reviewsCap: 100 });
    expect(facts).toMatchObject({
      title: "Alpha Vet",
      totalScore: 4.7,
      reviewsCount: 31,
      reviewsScraped: 3,
      responsesFromOwner: 1,
      responsePercentage: 33,
      firstReview: "a year ago",
      lastReview: "2 days ago",
      reviews30: 2,
      bad30: 1,
      reviews7: 1,
      bad7: 1,
      lastBadRating: 1,
      lastBadText: "Rude; slow service",
      stars: [3, 1, 0, 0, 27],
      state: "Ohio",
      phoneUnformatted: "19375550101",
    });
  });

  it("does not call the oldest review read the first review when the place has more, and leaves review fields empty when none were asked for", () => {
    // Three came back and three were asked for, so older reviews may exist.
    expect(googleFacts(ALPHA, { now: new Date(), reviewsCap: 3 })).toMatchObject({ firstReview: null, lastReview: "2 days ago" });
    expect(googleFacts(ALPHA, { now: new Date(), reviewsCap: 0 })).toMatchObject({ reviewsScraped: null, responsesFromOwner: null, reviews30: null, stars: [3, 1, 0, 0, 27] });
  });
});

describe("hands-free", () => {
  async function setup() {
    const db = await freshDb();
    const admin = await addUser(db, "Ann", "admin");
    await saveSettings(db, ON, admin.id);
    const { runId } = await importCsv(db, admin, CSV);
    return { db, admin, runId, config: testConfig({ viciApi: VICI, apifyApiToken: "apify_test" }) };
  }

  it("checks VICIdial, enriches, approves the leads and prepares a batch, with the batch approval as the only human step", async () => {
    const { db, admin, runId, config } = await setup();
    const { fetchImpl, started } = fakeServices();

    // Pass 1: nothing is spent before VICIdial has been checked.
    expect(await pipelineTick(db, config, fetchImpl)).toMatchObject({ viciStarted: true, enrichStarted: null });
    await viciChecksIdle();
    expect(started).toHaveLength(0);

    // Pass 2: the leads that are left go to Apify with no approval, reviews included.
    const second = await pipelineTick(db, config, fetchImpl);
    expect(second.enrichStarted).toBe(1);
    expect(started).toHaveLength(1);
    // Three leads at up to $0.062 each is $0.20, under the $0.50 Apify takes as the least limit of a run.
    expect(started[0]!.url).toContain("maxTotalChargeUsd=0.50");
    expect(started[0]!.body).toMatchObject({ placeIds: [ID("A"), ID("B"), ID("G")], maxReviews: 100, reviewsSort: "newest", scrapeReviewsPersonalData: false });
    expect((await db.query("SELECT 1 FROM approvals")).rows).toHaveLength(0);
    expect((await db.query<{ auto: boolean }>("SELECT auto FROM enrich_runs")).rows).toEqual([{ auto: true }]);

    // Pass 3: results are stored, leads approved, and the batch waits for an admin.
    const third = await pipelineTick(db, config, fetchImpl);
    expect(third).toMatchObject({ collected: 1, approved: 2, batchId: 1 });
    expect((await leadStatuses(db, runId)).map((lead) => [lead.name, lead.status])).toEqual([
      ["Alpha Vet", "approved"],
      ["Beta Animal Hospital", "approved"],
      ["Alpha Vet Dr Smith", "duplicate"],
      ["Delta Pets", "in_vici"],
      // Google says it is permanently closed, so it is rejected, with the reason kept.
      ["Gone Grooming", "rejected"],
    ]);
    expect((await db.query("SELECT status_reason FROM leads WHERE business_name = 'Gone Grooming'")).rows).toEqual([{ status_reason: "Google lists this business as permanently closed." }]);
    // The minimum-reviews rule after enrichment: a lead back in review whose Google count is under 9 is rejected, not approved.
    await db.query("UPDATE lead_enrichment SET reviews_count = 3 WHERE lead_id = (SELECT id FROM leads WHERE business_name = 'Gone Grooming')");
    await db.query("UPDATE lead_enrichment SET permanently_closed = false WHERE lead_id = (SELECT id FROM leads WHERE business_name = 'Gone Grooming')");
    await db.query("UPDATE leads SET status = 'in_review', status_reason = NULL WHERE business_name = 'Gone Grooming'");
    expect((await pipelineTick(db, config, fetchImpl)).approved).toBe(0);
    expect((await db.query("SELECT status, status_reason FROM leads WHERE business_name = 'Gone Grooming'")).rows).toEqual([{ status: "rejected", status_reason: "Fewer than 9 Google reviews (it has 3)." }]);
    expect((await db.query<{ status: string }>("SELECT status FROM export_batches")).rows).toEqual([{ status: "awaiting_approval" }]);
    await expect(downloadBatch(db, config, { user: admin, batchId: 1 })).rejects.toThrow("not been approved");

    // A pass with nothing new does nothing, and never starts a second paid run.
    expect(await pipelineTick(db, config, fetchImpl)).toMatchObject({ enrichStarted: null, approved: 0, batchId: null });
    expect(started).toHaveLength(1);

    const csv = batchCsv(await getBatchLeads(db, 1));
    expect(csv.split("\n")[0]).toMatch(/^searchString,GOOGLE_TITLE,GOOGLE_PLACE_ID,GOOGLE_TOTALSCORE,GOOGLE_REVIEWSCOUNT,RESPONSES_FROM_OWNER,RESPONSE_PERCENTAGE,FIRST_REVIEW_PUBLISHED/);
    expect(csv.split("\n")[0]).toMatch(/NUMBER_OF_FIVE_STAR_REVIEWS,GOOGLE_CATEGORYNAME,STREET,CITY,STATE,POSTAL_CODE,WEBSITE,PHONE,PHONE_UNFORMATTED,EMAIL,OWNER_NAME,OWNER_TITLE,OWNER_EMAIL$/);
    expect(csv).toContain(`"Alpha Vet | 12 Main St, Dayton, OH 45402",Alpha Vet,${ID("A")},4.7,31,1,33,a year ago,2 days ago,2,1,1,1,1,Rude; slow service,3,1,0,0,27,Veterinarian,12 Main St,Dayton,Ohio,45402,https://alphavet.com/,(937) 555-0101,19375550101`);

    // The one human step.
    const approval = (await db.query<{ id: number }>("SELECT id FROM approvals WHERE subject_type = 'export_batch' AND status = 'pending'")).rows[0]!;
    expect((await decideApproval(db, config, { user: { ...admin, role: "admin" }, approvalId: approval.id, approve: true })).outcome).toBe("approved");
    expect((await downloadBatch(db, config, { user: admin, batchId: 1 })).csv).toContain("Alpha Vet");
    const audit = (await db.query<{ action: string }>("SELECT action FROM audit_log WHERE actor = 'system'")).rows.map((row) => row.action);
    expect(audit).toEqual(expect.arrayContaining(["autopilot.enrich_started", "autopilot.leads_approved", "autopilot.batch_prepared"]));
    await db.close();
  });

  it("stops at the monthly limit, and does nothing by itself when switched off", async () => {
    const { db, admin, config } = await setup();
    const { fetchImpl, started } = fakeServices();
    await saveSettings(db, { ...ON, handsFree: false }, admin.id);
    expect(await pipelineTick(db, config, fetchImpl)).toMatchObject({ viciStarted: false, enrichStarted: null, approved: 0, batchId: null });

    await saveSettings(db, { ...ON, enrichMonthlyCapUsd: 0.05 }, admin.id);
    await pipelineTick(db, config, fetchImpl);
    await viciChecksIdle();
    const capped = await pipelineTick(db, config, fetchImpl);
    expect(capped.enrichStarted).toBeNull();
    expect(capped.waitingOn).toContain("enrichment limit is used up");
    expect(started).toHaveLength(0);
    // Nothing is approved without enrichment.
    expect((await db.query("SELECT 1 FROM leads WHERE status = 'approved'")).rows).toHaveLength(0);

    // Room for two leads only (500 reviews make a lead cost up to $0.262): the run is cut to what the limit allows.
    await saveSettings(db, { ...ON, enrichReviewsPerLead: 500, enrichMonthlyCapUsd: 0.6 }, admin.id);
    expect((await pipelineTick(db, config, fetchImpl)).enrichStarted).toBe(1);
    expect((await db.query<{ lead_count: number }>("SELECT lead_count FROM enrich_runs")).rows).toEqual([{ lead_count: 2 }]);

    // Approval has its own switch. Both off: the results are stored and the lead waits for a reviewer.
    await saveSettings(db, { ...ON, handsFree: false, autoApprove: false }, admin.id);
    expect(await pipelineTick(db, config, fetchImpl)).toMatchObject({ collected: 1, approved: 0 });
    expect((await db.query("SELECT 1 FROM leads WHERE status = 'approved'")).rows).toHaveLength(0);
    // Hands-free off, automatic approval on: the two enriched leads are approved, and no batch is made.
    await saveSettings(db, { ...ON, handsFree: false, autoApprove: true }, admin.id);
    expect(await pipelineTick(db, config, fetchImpl)).toMatchObject({ approved: 2, batchId: null, enrichStarted: null });
    expect((await db.query("SELECT 1 FROM export_batches")).rows).toHaveLength(0);
    await db.close();
  });
});
