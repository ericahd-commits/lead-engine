import { describe, expect, it } from "vitest";
import { CsvError, parseCsv } from "../src/pipeline/csv.js";
import { extractDncNumbers, uploadDncList } from "../src/pipeline/dnc.js";
import { autoMatch, guessMapping } from "../src/pipeline/mapping.js";
import { findSearches } from "../src/pipeline/importRun.js";
import { nameCityKey, normalizeDomain, normalizeEmail, normalizePhone, streetOnly, usStateCode, zipFromAddress } from "../src/pipeline/normalize.js";
import { DEFAULT_SETTINGS, saveSettings } from "../src/settings.js";
import { addUser, freshDb, importCsv, leadStatuses } from "./helpers.js";

describe("normalizing", () => {
  it("turns phone numbers into E.164 and refuses what is not a number", () => {
    expect(normalizePhone("(937) 729-3270", "US")).toBe("+19377293270");
    expect(normalizePhone("937.729.3270 ext 12", "US")).toBe("+19377293270");
    expect(normalizePhone("+44 20 7946 0958", "US")).toBe("+442079460958");
    expect(normalizePhone("call 937-729-3270 or 937-729-3271", "US")).toBe("+19377293270");
    expect(normalizePhone("555-1234", "US")).toBeNull();
    expect(normalizePhone("n/a", "US")).toBeNull();
    expect(normalizePhone("", "US")).toBeNull();
  });

  it("reduces a website to its host and keeps sub-domains", () => {
    expect(normalizeDomain("https://www.Example.com/contact?x=1")).toBe("example.com");
    expect(normalizeDomain("example.com")).toBe("example.com");
    expect(normalizeDomain("locations.brand.com/dayton")).toBe("locations.brand.com");
    expect(normalizeDomain("owner@example.com")).toBeNull();
    expect(normalizeDomain("none")).toBeNull();
  });

  it("builds a name-and-city key only when both are present", () => {
    expect(nameCityKey("Joe's Pizza, LLC", "Dayton", "OH")).toBe("joes pizza|dayton|oh");
    expect(nameCityKey("JOES PIZZA", "dayton", "oh")).toBe("joes pizza|dayton|oh");
    expect(nameCityKey("Joe's Pizza", null, "OH")).toBeNull();
  });

  it("writes a US state as its two-letter code and leaves other regions alone", () => {
    expect(usStateCode("California", "US")).toBe("CA");
    expect(usStateCode("new  jersey", "USA")).toBe("NJ");
    expect(usStateCode("ca", "US")).toBe("CA");
    expect(usStateCode("Ontario", "US")).toBe("Ontario");
    expect(usStateCode("Georgia", "GE")).toBe("Georgia");
    expect(usStateCode(null, "US")).toBeNull();
  });

  it("cuts a full address down to the street only when it ends with the lead's own city", () => {
    expect(streetOnly("907 Dell Ave, Campbell, CA 95008", "Campbell", ["California", "CA"], "95008")).toBe("907 Dell Ave");
    expect(streetOnly("1820 W Campbell Ave # A, Campbell, CA 95008", "Campbell", ["California", "CA"], "95008")).toBe("1820 W Campbell Ave # A");
    expect(streetOnly("12 Main St, Suite 4, Dayton, Ohio 45402-1234, United States", "Dayton", ["Ohio", "OH"], "45402")).toBe("12 Main St, Suite 4");
    expect(streetOnly("907 Dell Ave", "Campbell", ["CA"], "95008")).toBe("907 Dell Ave");
    expect(streetOnly("5 Campbell Rd, San Jose, CA 95128", "Campbell", ["CA"], "95008")).toBe("5 Campbell Rd, San Jose, CA 95128");
    expect(streetOnly("907 Dell Ave, Campbell, CA 95008", null, ["CA"], "95008")).toBe("907 Dell Ave, Campbell, CA 95008");
  });

  it("handles an address with no street, and a ZIP+4 written without the hyphen", () => {
    expect(streetOnly("Redwood City, CA 94063", "Redwood City", ["California", "CA"], "94063")).toBeNull();
    expect(streetOnly("3130 Summit Ave, Union City, NJ 070872425", "Union City", ["New Jersey", "NJ"], null)).toBe("3130 Summit Ave");
    expect(streetOnly("1676 1st Ave, New York, NY 101284854", "New York", ["NY"], null)).toBe("1676 1st Ave");
    expect(zipFromAddress("3130 Summit Ave, Union City, NJ 070872425")).toBe("07087-2425");
    expect(zipFromAddress("907 Dell Ave, Campbell, CA 95008, United States")).toBe("95008");
    expect(zipFromAddress("12345 Main St")).toBeNull();
    expect(zipFromAddress(null)).toBeNull();
  });

  it("reads the word null in a cell as an empty cell", async () => {
    const db = await freshDb();
    const user = await addUser(db, "nulls", "reviewer");
    await importCsv(
      db,
      user,
      "Title,Phone,Website,Address,City,State,Postal_Code,Country,Category,Place_id\n" +
        'Null Vet,(937) 555-0142,null,"3130 Summit Ave, Union City, NJ 070872425",Union City,New Jersey,null,US,null,null\n' +
        "No Phone Vet,null,novet.com,null,null,null,null,null,Vet,ChIJabc\n",
    );
    const leads = (
      await db.query<Record<string, string | null>>(
        "SELECT business_name, website, address, city, region, postal_code, category, place_id, status FROM leads ORDER BY id",
      )
    ).rows;
    expect(leads[0]).toMatchObject({ website: null, address: "3130 Summit Ave", city: "Union City", region: "NJ", postal_code: "07087-2425", category: null, place_id: null });
    expect(leads[1]).toMatchObject({ address: null, city: null, region: null, postal_code: null, status: "invalid" });
  });

  it("pulls an email out of surrounding text", () => {
    expect(normalizeEmail("Mail: Owner@Example.com")).toBe("owner@example.com");
    expect(normalizeEmail("none")).toBeNull();
  });
});

describe("reading CSV files", () => {
  it("keeps every column, naming blank and repeated headers", () => {
    const parsed = parseCsv("Name,Phone,,Phone\nA,1,x,2\n", 100);
    expect(parsed.headers).toEqual(["Name", "Phone", "column_3", "Phone (2)"]);
    expect(parsed.rows[0]).toEqual({ Name: "A", Phone: "1", column_3: "x", "Phone (2)": "2" });
  });

  it("reads semicolon files and skips blank lines", () => {
    const parsed = parseCsv("﻿Name;City\nA;Dayton\n;\n\nB;Troy\n", 100);
    expect(parsed.rows.map((row) => row.Name)).toEqual(["A", "B"]);
  });

  it("explains itself on Excel files, empty files and files that are too long", () => {
    expect(() => parseCsv("PK\u0003\u0004binary", 100)).toThrow(/Excel/);
    expect(() => parseCsv("  \n", 100)).toThrow(CsvError);
    expect(() => parseCsv("Name\n", 100)).toThrow(/no data rows/);
    expect(() => parseCsv("Name\nA\nB\nC\n", 2)).toThrow(/limit is 2/);
  });

  it("guesses a mapping from common header names and prefers a saved one", () => {
    const headers = ["Title", "Phone Number", "Web", "State", "Zip Code", "Biz"];
    expect(guessMapping(headers)).toMatchObject({
      business_name: "Title",
      phone: "Phone Number",
      website: "Web",
      region: "State",
      postal_code: "Zip Code",
      city: "",
    });
    expect(guessMapping(headers, { business_name: "Biz" }).business_name).toBe("Biz");
  });

  it("recognises a column by what it holds, and says when it is not sure", () => {
    const rows = [
      { Title: "Alpha Gym", A: "(937) 555-0101", B: "https://alphagym.com", C: "info@alphagym.com", D: "907 Dell Ave", E: "OH", F: "45402", G: "ChIJN1t_tDeuEmsRUsoyG83frY4", Map: "https://www.google.com/maps/place/?q=1" },
      { Title: "Beta Spa", A: "937-555-0102", B: "betaspa.com", C: "null", D: "12 Main St", E: "Ohio", F: "45373", G: "ChIJN1t_tDeuEmsRUsoyG83frY5", Map: "https://www.google.com/maps/place/?q=2" },
      { Title: "Gamma Salon", A: "937.555.0103", B: "www.gamma.com", C: "hi@gamma.com", D: "4B Oak Road", E: "KY", F: "41011-1234", G: "ChIJN1t_tDeuEmsRUsoyG83frY6", Map: "https://www.google.com/maps/place/?q=3" },
      { Title: "Delta Yoga", A: "9375550104", B: "", C: "yo@delta.org", D: "77 Pine Blvd", E: "IN", F: "46201", G: "ChIJN1t_tDeuEmsRUsoyG83frY7", Map: "https://www.google.com/maps/place/?q=4" },
    ];
    const sure = autoMatch(Object.keys(rows[0]!), rows, { required: ["business_name", "phone_e164"] });
    // The Google Maps link is a web address, but it is not the business's website.
    expect(sure.mapping).toMatchObject({ business_name: "Title", phone: "A", website: "B", email: "C", address: "D", region: "E", postal_code: "F", place_id: "G", city: "" });
    expect(sure.how).toMatchObject({ business_name: "name", phone: "values", website: "values", place_id: "values" });
    expect(sure.doubts).toEqual([]);

    // Two columns of phone numbers and none called phone: a person decides.
    const two = rows.map((row) => ({ Title: row.Title, Office: row.A, Cell: row.A }));
    expect(autoMatch(["Title", "Office", "Cell"], two, { required: ["business_name", "phone_e164"] }).doubts).toEqual([
      'Two columns both look like the phone: "Office" and "Cell". "Office" is picked below; check it.',
    ]);
    // A field a lead must have with no column, and a column this source had last time that is gone.
    const bare = autoMatch(["Title", "Notes"], rows.map((row) => ({ Title: row.Title, Notes: "call back" })), { required: ["business_name", "phone_e164"], saved: { category: "Kind" } });
    expect(bare.doubts).toEqual([
      "No column was found for the phone, which a lead must have.",
      'Last time this source\'s "Kind" column gave the category. This file has no such column, and no other was found for it.',
    ]);
    // Too few filled cells to tell what a column holds: it is not guessed.
    expect(autoMatch(["Title", "A"], rows.slice(0, 2), {}).mapping.phone).toBe("");
  });

  it("matches the columns of an Apify Google Maps enrichment file", () => {
    const apify = ["searchString", "GOOGLE_TITLE", "GOOGLE_PLACE_ID", "GOOGLE_TOTALSCORE", "GOOGLE_CATEGORYNAME", "STREET", "CITY", "STATE", "POSTAL_CODE", "WEBSITE", "PHONE", "PHONE_UNFORMATTED"];
    expect(guessMapping(apify)).toMatchObject({
      business_name: "GOOGLE_TITLE",
      phone: "PHONE",
      website: "WEBSITE",
      address: "STREET",
      city: "CITY",
      region: "STATE",
      postal_code: "POSTAL_CODE",
      category: "GOOGLE_CATEGORYNAME",
      place_id: "GOOGLE_PLACE_ID",
    });
  });
});

const FILE = [
  "Name,Phone,Website,City,State",
  "Alpha Gym,(937) 555-0101,alphagym.com,Dayton,OH",
  "Alpha Gym Dayton,937-555-0101,,Dayton,OH", // same phone as row 1
  "Beta Spa,937-555-0102,https://www.betaspa.com/book,Troy,OH",
  "Beta Spa West,937-555-0103,betaspa.com,Troy,OH", // same website as row 3
  "Gamma Salon,937-555-0104,facebook.com/gammasalon,Dayton,OH",
  "Delta Salon,937-555-0105,facebook.com/deltasalon,Dayton,OH", // shared host, not a duplicate
  "No Phone Co,call us,nophone.com,Dayton,OH",
  ",937-555-0106,noname.com,Dayton,OH",
].join("\n");

describe("importing a file", () => {
  it("sorts rows into review, duplicate and invalid, and says why", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    await saveSettings(db, { ...DEFAULT_SETTINGS, dedupeKeys: ["phone", "domain"] }, user.id);
    const { runId, summary } = await importCsv(db, user, FILE);

    expect(summary).toMatchObject({ total: 8, in_review: 4, duplicate: 2, invalid: 2, blocked_dnc: 0, dncChecked: false });
    const leads = await leadStatuses(db, runId);
    expect(leads.map((lead) => lead.status)).toEqual([
      "in_review",
      "duplicate",
      "in_review",
      "duplicate",
      "in_review",
      "in_review",
      "invalid",
      "invalid",
    ]);
    expect(leads[1]!.reason).toMatch(/^Same phone as lead #\d+$/);
    expect(leads[3]!.reason).toMatch(/^Same website as lead #\d+$/);
    expect(leads[6]!.reason).toBe('Missing required: phone ("call us" is not a valid number)');
    expect(leads[7]!.reason).toBe("Missing required: business name");

    // No DNC list was loaded, so no lead may claim to have been checked.
    const checked = await db.query("SELECT 1 FROM leads WHERE dnc_checked_at IS NOT NULL");
    expect(checked.rows).toHaveLength(0);
    const raw = await db.query("SELECT 1 FROM raw_records WHERE run_id = $1", [runId]);
    expect(raw.rows).toHaveLength(8);
    await db.close();
  });

  it("marks a lead that is already in the database as a duplicate of it", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    await importCsv(db, user, "Name,Phone\nAlpha Gym,937-555-0101\n");
    const second = await importCsv(db, user, "Name,Phone\nAlpha Fitness,(937) 555 0101\nNew Place,937-555-0199\n");
    expect(second.summary).toMatchObject({ in_review: 1, duplicate: 1 });
    const match = await db.query<{ rule_used: string; match_type: string }>(
      "SELECT rule_used, match_type FROM dedupe_matches",
    );
    expect(match.rows).toEqual([{ rule_used: "phone", match_type: "internal" }]);
    await db.close();
  });

  it("reads an Octoparse Google Maps scrape: place ID and phone decide duplicates", async () => {
    const maps = [
      "Input_Item,keyword,Title,Address,Postal_Code,Country,City,State,Website,Phone,Google_id,Place_id,Category",
      '"veterinarian in 95008 Campbell, California, USA","veterinarian in 95008 Campbell, California, USA",MedVet Campbell,"905 Dell Ave, Campbell, CA 95008",95008,US,Campbell,California,https://www.medvet.com/location/campbell/,(408) 371-6252,0x1:0x2,ChIJ-campbell,Animal hospital',
      // The same business found again by the neighbouring ZIP search, with another number listed.
      '"veterinarian in 95128 San Jose, California, USA","veterinarian in 95128 San Jose, California, USA",MedVet Campbell,"905 Dell Ave, Campbell, CA 95008",95008,US,Campbell,California,https://www.medvet.com/location/campbell/,(408) 371-6299,0x1:0x2,ChIJ-campbell,Animal hospital',
      // Another location of the chain: same website, its own place and phone. A separate lead.
      '"veterinarian in 95128 San Jose, California, USA","veterinarian in 95128 San Jose, California, USA",MedVet San Jose,"10 Park Ave, San Jose, CA 95128",95128,US,San Jose,California,https://www.medvet.com/location/san-jose/,(408) 371-6300,0x3:0x4,ChIJ-sanjose,Animal hospital',
      // A different place that lists the first lead's phone.
      '"veterinarian in 95128 San Jose, California, USA","veterinarian in 95128 San Jose, California, USA",MedVet Imaging,"907 Dell Ave, Campbell, CA 95008",95008,US,Campbell,California,,(408) 371-6252,0x5:0x6,ChIJ-imaging,Animal hospital',
      // The scraper writes "null" where it found nothing; that is not an ID two leads can share.
      '"veterinarian in 95128 San Jose, California, USA","veterinarian in 95128 San Jose, California, USA",Vet A,"1 A St, San Jose, CA 95128",95128,US,San Jose,California,,(408) 371-6301,,null,Veterinarian',
      '"veterinarian in 95128 San Jose, California, USA","veterinarian in 95128 San Jose, California, USA",Vet B,"2 B St, San Jose, CA 95128",95128,US,San Jose,California,,(408) 371-6302,,null,Veterinarian',
    ].join("\n");
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    const { runId, summary } = await importCsv(db, user, maps);

    expect(summary).toMatchObject({ total: 6, in_review: 4, duplicate: 2, invalid: 0, dedupeKeys: ["place_id", "phone"] });
    const leads = await leadStatuses(db, runId);
    expect(leads.map((lead) => lead.status)).toEqual(["in_review", "duplicate", "in_review", "duplicate", "in_review", "in_review"]);
    expect(leads[1]!.reason).toMatch(/^Same Google place ID as lead #\d+$/);
    expect(leads[3]!.reason).toMatch(/^Same phone as lead #\d+$/);

    const stored = await db.query<{ address: string; region: string; place_id: string | null }>(
      "SELECT address, region, place_id FROM leads WHERE run_id = $1 ORDER BY id",
      [runId],
    );
    expect(stored.rows[0]).toEqual({ address: "905 Dell Ave", region: "CA", place_id: "ChIJ-campbell" });
    expect(stored.rows[5]!.place_id).toBeNull();

    // The whole scraped row is still stored as it came.
    const raw = await db.query<{ payload_json: Record<string, string> }>("SELECT payload_json FROM raw_records WHERE run_id = $1 ORDER BY row_number LIMIT 1", [runId]);
    expect(raw.rows[0]!.payload_json).toMatchObject({ Address: "905 Dell Ave, Campbell, CA 95008", State: "California" });

    const run = await db.query<{ searches: unknown }>("SELECT params_json->'searches' AS searches FROM runs WHERE id = $1", [runId]);
    expect(run.rows[0]!.searches).toEqual({
      column: "keyword",
      distinct: 2,
      values: [
        { text: "veterinarian in 95008 Campbell, California, USA", rows: 1 },
        { text: "veterinarian in 95128 San Jose, California, USA", rows: 5 },
      ],
    });
    await db.close();
  });

  it("records no searches for a file that has no search column", () => {
    expect(findSearches(["Name", "Phone"], [{ Name: "A", Phone: "1" }])).toBeNull();
    expect(findSearches(["Name", "Keyword"], [{ Name: "A", Keyword: " " }])).toBeNull();
  });

  it("uses only the dedupe keys that are switched on", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Ann", "admin");
    await saveSettings(db, { ...DEFAULT_SETTINGS, dedupeKeys: ["name_city"], requiredFields: ["business_name"] }, user.id);
    const { summary } = await importCsv(
      db,
      user,
      "Name,Phone,City,State\nJoe's Pizza LLC,937-555-0101,Dayton,OH\nJoes Pizza,937-555-0101,Dayton,OH\nJoes Pizza,937-555-0101,Troy,OH\n",
    );
    expect(summary).toMatchObject({ in_review: 2, duplicate: 1 });
    await db.close();
  });

  it("blocks numbers on a DNC list at import and when a list arrives later", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    const first = await importCsv(db, user, "Name,Phone\nAlpha Gym,937-555-0101\nBeta Spa,937-555-0102\n");
    expect(first.summary.dncChecked).toBe(false);

    const upload = await uploadDncList(db, {
      user,
      name: "Internal DNC",
      fileName: "dnc.csv",
      text: "phone\n(937) 555-0102\n937-555-0150\nnot a number\n",
      defaultCountry: "US",
    });
    expect(upload).toMatchObject({ numbers: 2, unreadable: ["not a number"], recheck: { newlyBlocked: 1 } });
    expect((await leadStatuses(db, first.runId)).map((lead) => lead.status)).toEqual(["in_review", "blocked_dnc"]);

    const second = await importCsv(db, user, "Name,Phone\nGamma Salon,937-555-0150\nDelta Salon,937-555-0151\n");
    expect(second.summary).toMatchObject({ blocked_dnc: 1, in_review: 1, dncChecked: true });
    const leads = await leadStatuses(db, second.runId);
    expect(leads[0]!.reason).toBe('Phone is on the DNC list "Internal DNC"');
    await db.close();
  });

  it("finds numbers in any column of a DNC file and skips a header", () => {
    const found = extractDncNumbers("Name,Number\nJo,937-555-0101\n,9375550102\nbad,12\n", "US");
    expect(found.numbers.sort()).toEqual(["+19375550101", "+19375550102"]);
    expect(found.unreadable).toEqual(["bad, 12"]);
  });
});
