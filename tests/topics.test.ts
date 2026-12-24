import { describe, expect, it } from "vitest";
import { createBatch, getBatch, getBatchLeads } from "../src/exports.js";
import { notEligible } from "../src/notFit.js";
import { decideLeads } from "../src/reviews.js";
import { DEFAULT_SETTINGS, saveSettings } from "../src/settings.js";
import { groupOf, industryOf, judgeTopic, notAFit, topicFor } from "../src/topics.js";
import { addUser, freshDb, importCsv } from "./helpers.js";

const CSV =
  "Name,Phone,Address,City,State,Zip,Category\n" +
  "Glow Lash Studio,416-555-0101,12 Main St,Toronto,ON,M5V 1A1,Eyelash salon\n" +
  "Iron Gym,416-555-0102,34 Oak Ave,Toronto,ON,M5V 1A2,Gym\n" +
  "Serenity Med Spa,416-555-0103,56 Elm St,Toronto,ON,M5V 1A3,Medical clinic\n" +
  "Grand Hotel,416-555-0104,78 Pine St,Toronto,ON,M5V 1A4,Hotel\n" +
  "Mystery Place,416-555-0105,90 Fir St,Toronto,ON,M5V 1A5,\n";

describe("the category check", () => {
  it("knows the industry of a scrape by its name, and leaves a mixed scrape alone", () => {
    for (const name of ["Octoparse: Beauty Salon – CA", "Octoparse: Lash / Brow – CA", "Octoparse: Hair Salon / Barber – CA", "Octoparse: Med Spa – CA"]) {
      expect(topicFor(name)?.key, name).toBe("beauty");
    }
    for (const [name, key] of [
      ["Octoparse: Plumbing – CA", "home"],
      ["Octoparse: Referrizer HVAC Verified Gaps 2026-10-27 Pacific", "home"],
      ["Octoparse: Referrizer Vet 2026-11-09 VET-P1-T05 Dallas-Fort Worth", "pets"],
      ["Octoparse: Pet Grooming – CA", "pets"],
      ["Octoparse: Fitness / Gym – CA", "fitness"],
      ["Octoparse: Personal Training – CA", "fitness"],
      ["Octoparse: Pilates / Barre – CA", "fitness"],
      ["Octoparse: Chiropractic – CA", "wellness"],
      ["Octoparse: Weight Loss – CA", "wellness"],
      ["Octoparse: Spa / Massage – CA", "wellness"],
      ["Octoparse: Referrizer Imaging 2026-11-09 IMG-P1-T15 Denver", "imaging"],
    ] as const) {
      expect(topicFor(name)?.key, name).toBe(key);
    }
    for (const name of ["Octoparse: Booking CRM Leads Pilot 2026-11-10", "Test source", null]) {
      expect(topicFor(name), String(name)).toBeNull();
    }
  });

  it("judges each industry by its own categories, and sorts a lead of a mixed file by industry", () => {
    const fits = (scrape: string, category: string, name = "Some Business") => judgeTopic(topicFor(scrape)!, { categories: [category], name });
    expect(fits("Referrizer Vet", "Veterinarian")).toBe("on");
    expect(fits("Referrizer Vet", "Pet groomer")).toBe("on");
    expect(fits("Referrizer Vet", "Pet supply store")).toBe("off");
    expect(fits("Referrizer Vet", "Veterans center")).toBe("off");
    expect(fits("Personal Training – CA", "Personal trainer")).toBe("on");
    expect(fits("Personal Training – CA", "Fitness equipment wholesaler")).toBe("off");
    expect(fits("Personal Training – CA", "Hotel")).toBe("off");
    expect(fits("HVAC – CA", "Air conditioning contractor")).toBe("on");
    expect(fits("HVAC – CA", "Heating equipment supplier")).toBe("off");
    expect(fits("Chiropractic – CA", "Chiropractor")).toBe("on");
    expect(fits("Referrizer Imaging", "X-ray lab")).toBe("on");
    expect(fits("Referrizer Imaging", "Medical clinic")).toBe("off");
    expect(fits("Referrizer Imaging", "Medical clinic", "Denver Imaging Center")).toBe("on");
    expect(industryOf({ categories: ["Gym"], name: "Iron Gym" })?.key).toBe("fitness");
    expect(industryOf({ categories: ["Plumber"], name: "X" })?.key).toBe("home");
    // Massage and spas are wellness, medical spas are beauty (Alonso's lists).
    expect(industryOf({ categories: ["Massage therapist"], name: "X" })?.key).toBe("wellness");
    expect(industryOf({ categories: ["Medical spa"], name: "X" })?.key).toBe("beauty");
    expect(industryOf({ categories: ["Hotel"], name: "Grand Hotel" })).toBeNull();
    expect(industryOf({ categories: [null], name: "Glow Lash Studio" })).toBeNull();
  });

  it("groups leads the way the VICIdial lists are split", () => {
    const group = (category: string | null, name = "Some Business", source = "Octoparse: Mixed cities") => groupOf({ categories: [category], name, source });
    for (const [key, categories] of Object.entries({
      fitness: ["Gym", "Fitness center", "Personal trainer", "Martial arts school", "Boxing gym", "Dance school", "Ballet school", "Yoga studio", "Pilates studio", "Gymnastics center", "Rock climbing gym", "Self defense school"],
      wellness: ["Acupuncture clinic", "Massage spa", "Thai massage therapist", "Chiropractor", "Spa", "Day spa", "Health spa", "Naturopathic practitioner", "Wellness center", "Nutritionist", "Foot massage parlor"],
      beauty: ["Barber shop", "Hair salon", "Beauty salon", "Medical spa", "Skin care clinic", "Laser hair removal service", "Eyebrow bar", "Eyelash salon"],
      home: ["Plumber", "HVAC contractor", "Air conditioning repair service"],
      pets: ["Veterinarian", "Pet groomer"],
      imaging: ["Medical diagnostic imaging center"],
      other: ["Amusement park", "Coaching center", "Amusement center", "Community center", "Store", "Cosmetic dentist", "Oral and maxillofacial surgeon", "Swimming pool repair service", "Guidance counselor"],
    })) {
      for (const category of categories) expect(group(category), category).toBe(key);
    }
    // Google's own category decides when there is one; the scraped one only stands in for it.
    expect(groupOf({ categories: ["Massage spa", "Medical spa"], name: "X", source: null })).toBe("wellness");
    expect(groupOf({ categories: ["Hotel", "Gym"], name: "X", source: "Octoparse: Fitness / Gym – AZ" })).toBe("other");
    expect(groupOf({ categories: [null, "Gym"], name: "X", source: null })).toBe("fitness");
    // Once a lead is enriched, no Google category means it is not a fit: the scraped category,
    // the name and the scrape no longer place it (24 Dec 2026).
    const noGoogle = { categories: [null, "Gym"], name: "Iron Gym", source: "Octoparse: Fitness / Gym – AZ" };
    expect(groupOf({ ...noGoogle, enriched: true })).toBe("other");
    expect(groupOf({ ...noGoogle, categories: ["n/a", "Gym"], enriched: true })).toBe("other");
    expect(industryOf({ ...noGoogle, enriched: true })).toBeNull();
    expect(notAFit({ ...noGoogle, enriched: true })).toBe("It was enriched and Google gave no category for it");
    expect(groupOf({ ...noGoogle, enriched: false })).toBe("fitness");
    expect(groupOf({ ...noGoogle, categories: ["Gym", null], enriched: true })).toBe("fitness");
    expect(group("Medical clinic", "Serenity Med Spa")).toBe("beauty");
    expect(group("Medical clinic", "Brown Family Clinic")).toBe("other");
    // No category at all: by the name, then by what the scrape was looking for.
    expect(group(null, "Iron Gym")).toBe("fitness");
    expect(group("null", "Mystery Place", "Octoparse: HVAC – CA")).toBe("home");
    expect(group(null, "Mystery Place")).toBe("other");
  });

  it("keeps the kinds of places the dialer team sent back out of every industry", () => {
    const fitness = "Octoparse: Fitness / Gym – AZ";
    const group = (category: string | null, name = "Some Fitness Gym") => groupOf({ categories: [category], name, source: fitness });
    // By the category, whatever the name says.
    for (const category of [
      "Recreation center", "Community center", "Senior citizen center", "Park", "City government office",
      "Amusement center", "Indoor playground", "Trampoline park", "Family entertainment center",
      "Sports complex", "Swimming pool", "Swim school", "Aquatic centre", "Ice skating rink", "Bowling alley", "Golf club", "Tennis club", "Pickleball court",
      "School", "High school", "University", "College", "Military base", "Youth organization", "Non-profit organization",
      "Gun shop", "Shooting range", "Firearms academy",
      "Bicycle store", "Sporting goods store", "Martial arts supply store", "Restaurant", "Hospital", "Medical clinic",
    ]) {
      expect(group(category), category).toBe("other");
    }
    // Therapy and chiropractic are wellness, not fitness, also with a name that says fitness.
    expect(group("Physical therapy clinic", "Peak Fitness Physical Therapy")).toBe("wellness");
    expect(group("Chiropractor", "Fitness Chiropractic")).toBe("wellness");
    // By the name, for an institution Google files under "Gym".
    for (const name of ["Mesa Family YMCA", "Tucson JCC", "Boys & Girls Clubs of the Valley", "Gilbert Parks and Recreation", "Eastside Recreation Center", "Sun City Senior Center", "University of Arizona Campus Recreation", "Luke Air Force Base Fitness Center"]) {
      expect(group("Gym", name), name).toBe("other");
      expect(notAFit({ categories: ["Gym"], name }), name).toMatch(/^Its name says/);
    }
    expect(group(null, "Valley YMCA")).toBe("other");
    expect(notAFit({ categories: ["Recreation center", "Gym"], name: "X" })).toBe("Not a kind of place the lists take: Recreation center");
    // Businesses stay, also where a word of theirs is close to one of those.
    for (const [category, name, key] of [
      ["Gym", "Orange County CrossFit", "fitness"],
      ["Yoga studio", "College Park Yoga", "fitness"],
      ["Martial arts school", "Tiger Dojo", "fitness"],
      ["Rock climbing gym", "Parkour Gym", "fitness"],
      ["Boot camp", "Burn", "fitness"],
      ["Sports club", "Iron Fitness", "fitness"],
      ["Sports club", "Phoenix Soccer Club", "other"],
      ["Barber shop", "University Barbers", "beauty"],
      ["Animal hospital", "Paws", "pets"],
      ["Plumber", "Navy Plumbing", "home"],
    ] as const) {
      expect(groupOf({ categories: [category], name, source: null }), name).toBe(key);
      expect(notAFit({ categories: [category], name }), name).toBeNull();
    }
  });

  it("judges a lead by its Google category, with the name as a second chance", () => {
    const beauty = topicFor("Beauty Salon – CA")!;
    const judge = (category: string | null, name = "Some Business") => judgeTopic(beauty, { categories: [category], name });
    for (const category of ["Beauty salon", "Medical spa", "Barber shop", "Laser hair removal service", "Permanent make-up clinic", "Facial spa", "Skin care clinic", "Eyebrow bar", "Waxing hair removal service", "Dermatologist"]) {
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

    // The "Not eligible" page sorts every lead that was set aside by the reason.
    await db.query("UPDATE leads SET status = 'in_vici', status_reason = 'Already in VICIdial list 500220' WHERE business_name = 'Iron Gym'");
    await db.query("UPDATE leads SET status = 'rejected', status_reason = 'Fewer than 9 Google reviews (it has 2).' WHERE business_name = 'Mystery Place'");
    const aside = await notEligible(db);
    expect(aside.leads.map((lead) => [lead.business_name, lead.reason, lead.detail]).sort()).toEqual([
      ["Grand Hotel", "category", "None of the industries the team works"],
      ["Iron Gym", "vici", "Already in VICIdial list 500220"],
      ["Mystery Place", "reviews", "Fewer than 9 Google reviews (it has 2)."],
    ]);
    expect(aside.counts).toMatchObject({ vici: 1, reviews: 1, category: 1, dnc: 0 });
    expect(aside.scrapes).toEqual([{ name: "Octoparse: Beauty Salon – CA", runId, leads: 3 }]);
    await db.query("UPDATE leads SET status = 'approved', status_reason = NULL WHERE business_name IN ('Mystery Place', 'Iron Gym')");
    await db.query("UPDATE leads SET status = 'approved' WHERE business_name = 'Iron Gym'");

    // One batch per industry. The lead with no category goes with what its scrape was looking for.
    const made = await createBatch(db, { user: rita, name: "Week 49", targetRef: null, runId: null });
    expect(made.batches.map((batch) => [batch.group, batch.leadCount, batch.draft])).toEqual([
      ["fitness", 1, false],
      ["beauty", 3, false],
      ["other", 1, true],
    ]);
    const [fitness, beauty, other] = made.batches;
    expect(made).toMatchObject({ batchId: fitness!.batchId, leadCount: 1 });
    const namesIn = async (batchId: number) => (await getBatchLeads(db, batchId)).map((lead) => lead.business_name);
    expect(await namesIn(fitness!.batchId)).toEqual(["Iron Gym"]);
    expect(await namesIn(beauty!.batchId)).toEqual(["Glow Lash Studio", "Serenity Med Spa", "Mystery Place"]);
    expect(await namesIn(other!.batchId)).toEqual(["Grand Hotel"]);
    expect(await getBatch(db, beauty!.batchId)).toMatchObject({
      name: "Week 49 · Beauty",
      status: "draft",
      topic_json: {
        group: "beauty",
        unknown: 1,
        siblings: [
          { batchId: fitness!.batchId, groupName: "Fitness", leads: 1 },
          { batchId: other!.batchId, groupName: "Other", leads: 1 },
        ],
      },
    });
    await db.close();
  });

  it("sorts a mixed scrape by category and name, and makes one batch when it is switched off", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    const ann = await addUser(db, "Ann", "admin");
    const approveAll = async (source: string) => {
      const { runId } = await importCsv(db, rita, CSV.replace(/416-555-01/g, source === "Octoparse: Booking CRM Leads Pilot" ? "416-555-02" : "416-555-01"), source);
      const ids = (await db.query<{ id: number }>("SELECT id FROM leads WHERE run_id = $1 ORDER BY id", [runId])).rows.map((row) => row.id);
      await decideLeads(db, { user: rita, leadIds: ids, decision: "approve", reason: null });
    };
    await approveAll("Octoparse: Booking CRM Leads Pilot");
    const mixed = await createBatch(db, { user: rita, name: "Mixed", targetRef: null, runId: null });
    expect(mixed.batches.map((batch) => [batch.group, batch.leadCount])).toEqual([["fitness", 1], ["beauty", 2], ["other", 2]]);

    await saveSettings(db, { ...DEFAULT_SETTINGS, categoryCheck: false }, ann.id);
    await approveAll("Octoparse: Beauty Salon – CA");
    const whole = await createBatch(db, { user: rita, name: "Beauty", targetRef: null, runId: null });
    expect(whole).toMatchObject({ leadCount: 5, batches: [{ group: null, draft: false }] });
    expect(await getBatch(db, whole.batchId)).toMatchObject({ name: "Beauty", topic_json: null });
    await db.close();
  });
});
