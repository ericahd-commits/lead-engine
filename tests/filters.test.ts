import { describe, expect, it } from "vitest";
import { pipelineTick } from "../src/autopilot.js";
import { testConfig } from "../src/config.js";
import { countEligible } from "../src/enrich.js";
import { checkBatch, createBatch, getBatchLeads } from "../src/exports.js";
import { addBrand, applyFilters, blockedWordIn, brandOf, loadBrands, notThisBrand, saveBlockedWords, saveBrand, type Brand } from "../src/filters.js";
import { notEligible } from "../src/notFit.js";
import { decideLeads } from "../src/reviews.js";
import { createApp } from "../src/server/app.js";
import type { Db } from "../src/db/db.js";
import { addUser, freshDb, importCsv, leadStatuses } from "./helpers.js";

const CSV =
  "Name,Phone,Website,Address,City,State,Zip,Category\n" +
  "Iron Temple Gym,937-555-0101,irontemple.com,1 Main St,Dayton,OH,45402,Gym\n" +
  "Planet Fitness,937-555-0102,https://www.planetfitness.com/gyms/dayton,2 Main St,Dayton,OH,45402,Gym\n" +
  "Cliffs of Id,937-555-0103,https://touchstoneclimbing.com/cliffs,3 Main St,Dayton,OH,45402,Rock climbing gym\n" +
  "Nova Wellness,937-555-0104,novawellness.com,4 Main St,Dayton,OH,45402,Holistic medicine practitioner\n" +
  "New Movement Barbershop,937-555-0105,newmovement.com,5 Main St,Dayton,OH,45402,Barber shop\n" +
  "Anytime Fitness Holistic Center,937-555-0106,,6 Main St,Dayton,OH,45402,Gym\n";

async function setup() {
  const db = await freshDb();
  const ann = await addUser(db, "Ann", "admin");
  const rita = await addUser(db, "Rita", "reviewer");
  return { db, ann, rita };
}
const byName = async (db: Db, runId: number) => Object.fromEntries((await leadStatuses(db, runId)).map((lead) => [lead.name, [lead.status, lead.reason]]));
const idOf = async (db: Db, name: string) => (await db.query<{ id: number }>("SELECT id FROM leads WHERE business_name = $1", [name])).rows[0]!.id;

describe("the brand list", () => {
  it("knows a brand by whole words of the name or by its own website, and leaves local businesses alone", async () => {
    const db = await freshDb();
    const brands = await loadBrands(db);
    const brand = (name: string, site: string | null = null) => brandOf(brands, { names: [name], categories: [], sites: [site] })?.name ?? null;
    for (const [name, expected] of [
      ["Floyd’s 99 Barbershop", "Floyd's 99 Barbershop"],
      ["HOTWORX - Concord, CA - The Willows", "HOTWORX"],
      ["Mr. Rooter Plumbing of Solano County", "Mr. Rooter Plumbing"],
      ["Hand & Stone Massage and Facial Spa", "Hand & Stone"],
      ["1-Tom-Plumber Concord", "1-Tom-Plumber"],
      ["[solidcore] Dayton", "[solidcore]"],
      ["GOLD'S GYM", "Gold's Gym"],
      ["Pilates by LA Fitness", "LA Fitness / Esporta / Club Studio"],
      ["The Joint Chiropractic", "The Joint Chiropractic"],
      ["My Gym", "My Gym"],
    ] as const) {
      expect(brand(name), name).toBe(expected);
    }
    expect(brand("Hyperion Climbing", "http://www.touchstoneclimbing.com/hyperion/?x=1")).toBe("Touchstone Climbing");
    expect(brand("My Gym Torrance", "locations.mygym.com")).toBe("My Gym");
    for (const name of ["New Movement Barbershop", "Modesto Movement Jiu-jitsu", "Find My Gym Buddy", "Clear Path Medical Massage", "Lifetime Dental", "Fix The Joint Physical Therapy", "Crunch Time Cafe", "Planetary Fitness", "Ballast CrossFit"]) {
      expect(brand(name), name).toBeNull();
    }
    // A stylist renting a room in a salon suite may link to the suite: the website alone does not count.
    expect(brand("Hair by Jane", "solasalonstudios.com/jane")).toBeNull();
    expect(brand("Not Mygym", "notmygym.com")).toBeNull();
    // The chains the dialer team sent back on 24 Dec 2026. The play centres are not wanted at all.
    expect(brand("Burn Boot Camp - Mesa, AZ")).toBe("Burn Boot Camp");
    expect(brand("9Round Kickboxing Fitness")).toBe("9Round");
    expect(brand("Curves")).toBe("Curves");
    expect(brand("Dangerous Curves Pole Studio")).toBeNull();
    expect(brand("Sky Zone Trampoline Park")).toBe("Sky Zone");
    expect(brands.find((item) => item.name === "Sky Zone")?.decision).toBe("never");
    expect(brands.find((item) => item.name === "Retro Fitness")?.decision).toBe("undecided");
    // Every brand on Alonso's list is there with those 15, and the two that are no names catch nothing.
    expect(brands).toHaveLength(98);
    expect(brands.filter((item) => !item.names && !item.sites).map((item) => item.name)).toEqual(["Hospital or health-system owned locations", "Dermatology private-equity groups"]);
    expect(brandOf([{ id: 1, name: "Empty", kind: "corporate", names: "", sites: "", decision: "undecided" } as Brand], { names: [""], categories: [], sites: [""] })).toBeNull();
    await db.close();
  });

  it("finds a blocked word in the name, the category or the website", () => {
    const find = (name: string, category: string | null, site: string | null) => blockedWordIn(["holistic", "reiki"], { names: [name], categories: [category], sites: [site] });
    expect(find("Bloom Wholistic Health", "Spa", null)).toMatchObject({ word: "holistic", where: "name" });
    expect(find("Nova", "Holistic medicine practitioner", null)).toMatchObject({ word: "holistic", where: "category" });
    expect(find("Nova", "Spa", "https://novareiki.com")).toMatchObject({ word: "reiki", where: "website" });
    expect(find("Nova", "Spa", "nova.com")).toBeNull();
  });
});

describe("the lead filters", () => {
  it("hold leads as they are imported, words first, so nothing is spent on them", async () => {
    const { db, rita } = await setup();
    const { runId, summary } = await importCsv(db, rita, CSV);
    expect(summary).toMatchObject({ total: 6, in_review: 2, heldBrand: 2, heldWord: 2 });
    expect(await byName(db, runId)).toEqual({
      "Iron Temple Gym": ["in_review", null],
      "Planet Fitness": ["rejected", "Franchise or corporate brand: Planet Fitness. Held until an admin approves the brand."],
      "Cliffs of Id": ["rejected", "Franchise or corporate brand: Touchstone Climbing. Held until an admin approves the brand."],
      "Nova Wellness": ["rejected", 'Mentions "holistic" in its category (Holistic medicine practitioner).'],
      "New Movement Barbershop": ["in_review", null],
      "Anytime Fitness Holistic Center": ["rejected", 'Mentions "holistic" in its name.'],
    });
    expect(await countEligible(db, null)).toBe(2);
    expect((await notEligible(db)).counts).toMatchObject({ brand: 2, word: 2, rejected: 0 });
    // Approving held leads by hand does not get round the filter.
    const ids = (await db.query<{ id: number }>("SELECT id FROM leads ORDER BY id")).rows.map((row) => row.id);
    expect(await decideLeads(db, { user: rita, leadIds: ids, decision: "approve", reason: null })).toEqual({ changed: 2, skipped: 4 });
    // Nothing changed, so another pass finds nothing to do.
    expect(await applyFilters(db)).toEqual({ word: 0, brand: 0, released: 0 });
    await db.close();
  });

  it("release a brand's leads when it is approved, hold them again when it is not, and keep blocked words held", async () => {
    const { db, ann, rita } = await setup();
    const { runId } = await importCsv(db, rita, CSV);
    const brands = await loadBrands(db);
    const decide = async (name: string, decision: string) => {
      const brand = brands.find((item) => item.name === name)!;
      return (await saveBrand(db, { user: ann, id: brand.id, decision, kind: brand.kind, names: brand.names, sites: brand.sites })).result;
    };
    expect(await decide("Planet Fitness", "approved")).toEqual({ word: 0, brand: 0, released: 1 });
    expect((await byName(db, runId))["Planet Fitness"]).toEqual(["in_review", null]);
    // Its brand being approved does not let a holistic business through.
    expect(await decide("Anytime Fitness", "approved")).toEqual({ word: 0, brand: 0, released: 0 });
    expect((await byName(db, runId))["Anytime Fitness Holistic Center"]![0]).toBe("rejected");

    // Leads of an approved brand are exported in a batch of their own.
    await db.query("UPDATE leads SET status = 'approved' WHERE status = 'in_review'");
    const made = await createBatch(db, { user: rita, name: "Week 51", targetRef: null, runId: null });
    expect(made.batches.map((batch) => [batch.group, batch.leadCount])).toEqual([["brand", 1], ["fitness", 1], ["beauty", 1]]);

    // Turned down later: the lead in the draft batch is out, and the batch says why.
    expect(await decide("Planet Fitness", "never")).toMatchObject({ brand: 1 });
    expect((await byName(db, runId))["Planet Fitness"]).toEqual(["rejected", "Brand that is not wanted: Planet Fitness."]);
    expect((await checkBatch(db, made.batches[0]!.batchId)).ineligible[0]!.reason).toContain("Brand that is not wanted: Planet Fitness.");
    await db.close();
  });

  it("take new brands and words at once, refuse ones that would catch everyone, and let one lead through", async () => {
    const { db, ann, rita } = await setup();
    const { runId } = await importCsv(db, rita, CSV);
    expect(await addBrand(db, { user: ann, name: "Iron Temple", kind: "corporate", names: "", sites: "" })).toEqual({ word: 0, brand: 1, released: 0 });
    await expect(addBrand(db, { user: ann, name: "iron temple", kind: "corporate", names: "", sites: "" })).rejects.toThrow("already on the list");
    await expect(addBrand(db, { user: ann, name: "Any", kind: "corporate", names: "", sites: "facebook.com" })).rejects.toThrow("many unrelated businesses");
    await expect(addBrand(db, { user: ann, name: "Any", kind: "corporate", names: "a", sites: "" })).rejects.toThrow("too short");
    await expect(saveBlockedWords(db, { user: ann, words: ["holistic", "spa"] })).rejects.toThrow("too short");

    await notThisBrand(db, { user: ann, leadId: await idOf(db, "Iron Temple Gym") });
    expect((await byName(db, runId))["Iron Temple Gym"]).toEqual(["in_review", null]);
    await expect(notThisBrand(db, { user: ann, leadId: await idOf(db, "Nova Wellness") })).rejects.toThrow("not held for a brand");

    // A word taken off the list lets its leads go; the brand under it still holds.
    expect(await saveBlockedWords(db, { user: ann, words: ["Reiki"] })).toEqual({ word: 0, brand: 1, released: 1 });
    expect((await byName(db, runId))["Nova Wellness"]).toEqual(["in_review", null]);
    expect((await byName(db, runId))["Anytime Fitness Holistic Center"]![1]).toContain("Anytime Fitness");
    await db.close();
  });

  it("look again at what enrichment found, before the lead is approved", async () => {
    const { db, rita } = await setup();
    const { runId } = await importCsv(db, rita, CSV);
    const id = await idOf(db, "Iron Temple Gym");
    await db.query("UPDATE leads SET vici_checked_at = now() WHERE id = $1", [id]);
    const run = (await db.query<{ id: number }>("INSERT INTO enrich_runs (status, lead_count, max_cost_usd, requested_by) VALUES ('done', 1, 1, $1) RETURNING id", [rita.id])).rows[0]!;
    await db.query("INSERT INTO lead_enrichment (lead_id, run_id, outcome, google_json) VALUES ($1, $2, 'matched', $3::jsonb)", [id, run.id, JSON.stringify({ title: "Iron Temple Gym", category: "Reiki therapist", website: null })]);
    await pipelineTick(db, testConfig({}), async () => {
      throw new Error("nothing outside is asked");
    });
    expect((await byName(db, runId))["Iron Temple Gym"]).toEqual(["rejected", 'Mentions "reiki" in its category (Reiki therapist).']);
    await db.close();
  });
});

describe("the Lead filters page", () => {
  it("shows the rules to everyone, and lets only an admin change them", async () => {
    const { db } = await setup();
    const ann = (await db.query<{ id: number }>("SELECT id FROM users WHERE name = 'Ann'")).rows[0]!;
    await importCsv(db, { id: ann.id, email: "ann@example.test", name: "Ann", role: "admin", active: true }, CSV);
    const app = createApp({ db, config: testConfig({}) });
    const signIn = async (name: string) => {
      const login = await app.request("/login", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: `${name}@example.test`, password: "correct horse battery" }) });
      const cookie = login.headers.getSetCookie().map((item) => item.split(";")[0]).join("; ");
      const get = async (path: string) => await app.request(path, { headers: { cookie } });
      const csrf = /name="_csrf" value="([^"]+)"/.exec(await (await get("/account")).text())![1]!;
      const post = async (path: string, form: Record<string, string>) => await app.request(path, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...form, _csrf: csrf }) });
      return { get, post };
    };
    const admin = await signIn("ann");
    const page = await (await admin.get("/filters")).text();
    expect(page).toContain("Catches nothing yet");
    expect(page).toContain('href="/not-eligible?why=brand&amp;brand=1"');
    expect(page.indexOf('data-brand="Planet Fitness"')).toBeLessThan(page.indexOf('data-brand="24 Hour Fitness"'));
    const onlyOne = await (await admin.get("/not-eligible?why=brand&brand=1")).text();
    expect(onlyOne).toContain("Planet Fitness");
    expect(onlyOne).not.toContain("Cliffs of Id");
    expect(onlyOne).toContain("Not this brand, let it through");

    // The Checks page counts them for the file shown, with links to the held leads.
    const checks = (await (await admin.get("/checks")).text()).replace(/\s+/g, " ");
    const tile = (label: string) => new RegExp(`<span[^>]*>${label}</span> ?<strong>(.*?)</strong>`).exec(checks)?.[1];
    expect(tile("Passed the filters")).toBe("2");
    expect(tile("Franchise or corporate, held")).toBe('<a href="/not-eligible?why=brand&amp;run=1">2</a>');
    expect(tile("Mentions holistic or reiki, held")).toBe('<a href="/not-eligible?why=word&amp;run=1">2</a>');
    expect(tile("Still to filter")).toBe("0");

    const brand = (await loadBrands(db))[0]!;
    const saved = await admin.post(`/filters/brands/${brand.id}`, { decision: "approved", kind: brand.kind, names: brand.names, sites: brand.sites });
    expect(decodeURIComponent(saved.headers.get("location")!.replace(/\+/g, " "))).toContain("Planet Fitness saved. 1 lead(s) were released and go on as usual.");
    const held = await idOf(db, "Cliffs of Id");
    expect(await (await admin.get(`/leads?tab=all&lead=${held}`)).text()).toContain("data-filter-held");

    const reviewer = await signIn("rita");
    const reading = await (await reviewer.get("/filters")).text();
    expect(reading).toContain("Planet Fitness");
    expect(reading).not.toContain("Add brand");
    expect((await reviewer.post(`/filters/brands/${brand.id}`, { decision: "never", kind: brand.kind, names: brand.names, sites: brand.sites })).status).toBe(403);
    expect((await reviewer.post("/filters/words", { words: "" })).status).toBe(403);
    expect((await loadBrands(db))[0]!.decision).toBe("approved");
    expect(await getBatchLeads(db, 999)).toEqual([]);
    await db.close();
  });
});
