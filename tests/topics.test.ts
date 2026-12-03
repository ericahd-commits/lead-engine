import { describe, expect, it } from "vitest";
import { createBatch, getBatch, getBatchLeads } from "../src/exports.js";
import { notEligible, notFit } from "../src/notFit.js";
import { decideLeads } from "../src/reviews.js";
import { DEFAULT_SETTINGS, saveSettings } from "../src/settings.js";
import { judgeTopic, topicFor } from "../src/topics.js";
import { addUser, freshDb, importCsv } from "./helpers.js";

const CSV =
  "Name,Phone,Address,City,State,Zip,Category\n" +
  "Glow Lash Studio,416-555-0101,12 Main St,Toronto,ON,M5V 1A1,Eyelash salon\n" +
  "Iron Gym,416-555-0102,34 Oak Ave,Toronto,ON,M5V 1A2,Gym\n" +
  "Serenity Med Spa,416-555-0103,56 Elm St,Toronto,ON,M5V 1A3,Medical clinic\n" +
  "Grand Hotel,416-555-0104,78 Pine St,Toronto,ON,M5V 1A4,Hotel\n" +
  "Mystery Place,416-555-0105,90 Fir St,Toronto,ON,M5V 1A5,\n";

describe("the category check", () => {
  it("knows a beauty scrape by its name, and leaves other scrapes alone", () => {
    for (const name of ["Octoparse: Beauty Salon – CA", "Octoparse: Lash / Brow – CA", "Octoparse: Hair Salon / Barber – CA", "Octoparse: Med Spa – CA", "Octoparse: Spa / Massage – CA"]) {
      expect(topicFor(name)?.key, name).toBe("beauty");
    }
    for (const name of ["Octoparse: Plumbing – CA", "Octoparse: Referrizer Vet 2026-11-09 VET-P1-T05 Dallas-Fort Worth", "Octoparse: Fitness / Gym – CA", "Test source", null]) {
      expect(topicFor(name), String(name)).toBeNull();
    }
  });

  it("judges a lead by its Google category, with the name as a second chance", () => {
    const beauty = topicFor("Beauty Salon – CA")!;
    const judge = (category: string | null, name = "Some Business") => judgeTopic(beauty, { categories: [category], name });
    for (const category of ["Beauty salon", "Medical spa", "Barber shop", "Massage therapist", "Permanent make-up clinic", "Day spa", "Skin care clinic", "Eyebrow bar", "Waxing hair removal service", "Dermatologist"]) {
      expect(judge(category), category).toBe("on");
    }
    for (const category of ["Gym", "Hotel", "Chiropractor", "Wellness center", "Dessert shop", "Tattoo shop", "IV therapy service"]) {
      expect(judge(category), category).toBe("off");
    }
    // Google files many med spas under a medical category; the name settles it.
    expect(judge("Medical clinic", "Serenity Med Spa")).toBe("on");
    // A shop or a school is not a service business, whatever it is called.
    expect(judge("Beauty supply store", "Sally Beauty Supply")).toBe("off");
    expect(judge(null)).toBe("unknown");
    expect(judge("null")).toBe("unknown");
    // What enrichment read from Google counts as much as the scraped category.
    expect(judgeTopic(beauty, { categories: ["Nail salon", "Gym"], name: "X" })).toBe("on");
  });

  it("puts the leads that are not beauty related into a batch of their own", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    const { runId } = await importCsv(db, rita, CSV, "Octoparse: Beauty Salon – CA");
    const ids = (await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [runId])).rows.map((row) => row.id);
    await decideLeads(db, { user: rita, leadIds: ids, decision: "approve", reason: null });

    // The "Not a fit" page lists the same leads, before any batch exists.
    const window = await notFit(db);
    expect(window).toMatchObject({ checked: 4, unknown: 1, categories: [{ category: "Gym", leads: 1 }, { category: "Hotel", leads: 1 }] });
    expect(window.leads.map((lead) => lead.business_name).sort()).toEqual(["Grand Hotel", "Iron Gym"]);
    expect(window.scrapes).toEqual([{ name: "Octoparse: Beauty Salon – CA", runId, leads: 2 }]);
    // A lead the checks held back goes nowhere, so it is left out unless asked for.
    await db.query("UPDATE leads SET status = 'in_vici' WHERE business_name = 'Iron Gym'");
    expect((await notFit(db)).leads.map((lead) => lead.business_name)).toEqual(["Grand Hotel"]);
    expect((await notFit(db, { includeHeld: true })).leads).toHaveLength(2);
    // The "Not eligible" page sorts every lead that was set aside by the reason.
    await db.query("UPDATE leads SET status = 'in_vici', status_reason = 'Already in VICIdial list 500220' WHERE business_name = 'Iron Gym'");
    await db.query("UPDATE leads SET status = 'rejected', status_reason = 'Fewer than 9 Google reviews (it has 2).' WHERE business_name = 'Mystery Place'");
    const aside = await notEligible(db);
    expect(aside.leads.map((lead) => [lead.business_name, lead.reason, lead.detail]).sort()).toEqual([
      ["Grand Hotel", "category", "Not beauty related"],
      ["Iron Gym", "vici", "Already in VICIdial list 500220"],
      ["Mystery Place", "reviews", "Fewer than 9 Google reviews (it has 2)."],
    ]);
    expect(aside.counts).toMatchObject({ vici: 1, reviews: 1, category: 1, dnc: 0 });
    expect(aside.scrapes).toEqual([{ name: "Octoparse: Beauty Salon – CA", runId, leads: 3 }]);
    await db.query("UPDATE leads SET status = 'approved', status_reason = NULL WHERE business_name IN ('Mystery Place', 'Iron Gym')");
    await db.query("UPDATE leads SET status = 'approved' WHERE business_name = 'Iron Gym'");

    const made = await createBatch(db, { user: rita, name: "Week 49", targetRef: null, runId: null });
    expect(made).toMatchObject({ leadCount: 3, offTopic: false, other: { leadCount: 2, label: "beauty" } });
    expect((await getBatchLeads(db, made.batchId)).map((lead) => lead.business_name)).toEqual(["Glow Lash Studio", "Serenity Med Spa", "Mystery Place"]);
    expect((await getBatchLeads(db, made.other!.batchId)).map((lead) => lead.business_name)).toEqual(["Iron Gym", "Grand Hotel"]);
    const main = await getBatch(db, made.batchId);
    expect(main.topic_json).toMatchObject({ label: "beauty", offTopic: false, checked: 2, unknown: 1, moved: 2, otherBatchId: made.other!.batchId });
    const other = await getBatch(db, made.other!.batchId);
    expect(other).toMatchObject({ name: "Week 49 (not beauty related)", status: "draft" });
    expect(other.topic_json?.categories).toEqual([
      { category: "Gym", leads: 1 },
      { category: "Hotel", leads: 1 },
    ]);
    await db.close();
  });

  it("does nothing when it is switched off, or when the scrape is not a beauty scrape", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    const ann = await addUser(db, "Ann", "admin");
    const approveAll = async (source: string) => {
      const { runId } = await importCsv(db, rita, CSV.replace(/416-555-01/g, source === "Octoparse: Plumbing – CA" ? "416-555-02" : "416-555-01"), source);
      const ids = (await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [runId])).rows.map((row) => row.id);
      await decideLeads(db, { user: rita, leadIds: ids, decision: "approve", reason: null });
    };
    await approveAll("Octoparse: Plumbing – CA");
    const plumbing = await createBatch(db, { user: rita, name: "Plumbing", targetRef: null, runId: null });
    expect(plumbing).toMatchObject({ leadCount: 5, other: null });
    expect((await getBatch(db, plumbing.batchId)).topic_json).toBeNull();

    await saveSettings(db, { ...DEFAULT_SETTINGS, categoryCheck: false }, ann.id);
    await approveAll("Octoparse: Beauty Salon – CA");
    expect(await createBatch(db, { user: rita, name: "Beauty", targetRef: null, runId: null })).toMatchObject({ leadCount: 5, other: null });
    await db.close();
  });
});
