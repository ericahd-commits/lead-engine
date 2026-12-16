import { describe, expect, it } from "vitest";
import { testConfig } from "../src/config.js";
import { eligibleByCategory } from "../src/enrich.js";
import { categoryColumns, setCategoryColumn } from "../src/pipeline/categoryColumn.js";
import { createImport, getSuggestedMapping, processImport } from "../src/pipeline/importRun.js";
import { createApp } from "../src/server/app.js";
import { addUser, freshDb, leadStatuses } from "./helpers.js";

// The shape of a VICIdial export: Google's category is in a column called "siccode".
const CSV =
  "business,phone_number,website,status,siccode,comments\n" +
  "Iron Temple,937-555-0101,irontemple.com,NEW,Gym,asked for the gym owner\n" +
  "Glow Room,937-555-0102,glowroom.com,NEW,Medical spa,\n" +
  "Nova Center,937-555-0103,novacenter.com,A,Holistic medicine practitioner,\n" +
  "Ace Air,937-555-0104,aceair.com,NEW,HVAC contractor,\n" +
  "Plain Co,937-555-0105,plainco.com,A,null,\n";

describe("the category column of a file", () => {
  it("is recognised by what it holds, not by numbers, names or comments", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ code: String(7991 + (i % 3)), note: `Gym number ${i}`, siccode: ["Gym", "Hair salon", "", "HVAC contractor"][i % 4]!, blank: "" }));
    const found = categoryColumns(["code", "note", "siccode", "blank"], rows, []);
    expect(found.suggested).toBe("siccode");
    expect(found.choices.map((item) => item.header)).toEqual(["code", "note", "siccode"]);
    expect(categoryColumns(["code", "note", "siccode"], rows, ["siccode"]).suggested).toBeNull();
  });

  it("is matched by itself on a new import", async () => {
    const db = await freshDb();
    const ann = await addUser(db, "Ann", "admin");
    const { runId } = await createImport(db, { user: ann, sourceName: "Compiled", fileName: "a.csv", text: CSV, maxRows: 100 });
    const match = await getSuggestedMapping(db, runId);
    expect(match.mapping.category).toBe("siccode");
    expect(match.how.category).toBe("values");
    expect(match.doubts).toEqual([]);
    await db.close();
  });

  it("can be picked for leads that are already in, from the Enrich page", async () => {
    const db = await freshDb();
    const ann = await addUser(db, "Ann", "admin");
    await addUser(db, "Vic", "viewer");
    const { runId } = await createImport(db, { user: ann, sourceName: "Compiled", fileName: "a.csv", text: CSV, maxRows: 100 });
    // As the app matched it before this column was recognised.
    await processImport(db, { runId, mapping: { business_name: "business", phone: "phone_number", website: "website" }, user: ann });
    expect(await eligibleByCategory(db)).toMatchObject([{ key: "", n: 5 }]);

    const app = createApp({ db, config: testConfig() });
    const login = async (email: string) => {
      const page = await app.request("/login");
      const token = /name="_csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? "";
      const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0]!;
      const answer = await app.request("/login", { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: token, email, password: "correct horse battery" }) });
      return (answer.headers.get("set-cookie") ?? "").split(";")[0]! || cookie;
    };
    const cookie = await login(ann.email);
    const read = async () => await (await app.request("/enrich", { headers: { cookie } })).text();
    const before = await read();
    expect(before).toContain("does not know what kind of business these leads are");
    expect(before).toMatch(/<option value="siccode" selected[^>]*>siccode: /);
    const token = /name="_csrf" value="([^"]+)"/.exec(before)![1]!;
    const send = async (as: string, column: string) =>
      await app.request(`/imports/${runId}/category-column`, { method: "POST", headers: { cookie: as, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: token, category_column: column }) });
    expect((await send(await login("vic@example.test"), "siccode")).status).toBe(403);
    expect((await send(cookie, "siccode")).status).toBeLessThan(400);

    const rows = await eligibleByCategory(db);
    expect(Object.fromEntries(rows.map((row) => [row.label, row.industry]))).toEqual({ Gym: "Fitness", "Medical spa": "Beauty", "HVAC contractor": "Plumbing HVAC", "": null });
    // The category now says holistic, so the filters hold that lead before it is paid for.
    expect((await leadStatuses(db, runId)).find((lead) => lead.name === "Nova Center")!.status).toBe("rejected");
    const after = await read();
    expect(after).not.toContain("does not know what kind of business");
    expect(after).toContain("picked by hand");

    await expect(setCategoryColumn(db, { runId, column: "nope", user: ann })).rejects.toThrow("no column");
    await expect(setCategoryColumn(db, { runId, column: "", user: ann })).rejects.toThrow("Pick the column");
    await db.close();
  });
});
