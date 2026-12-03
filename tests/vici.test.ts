import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/adapters/octoparse.js";
import { ViciError, viciLeadList, viciLeadSearch, viciListInfo, viciNumber } from "../src/adapters/vicidial.js";
import { testConfig } from "../src/config.js";
import { one } from "../src/db/db.js";
import { decideLeads } from "../src/reviews.js";
import { loadSettings, saveSettings } from "../src/settings.js";
import { applyViciDncLists, getViciState, startViciCheck, viciChecksIdle } from "../src/viciCheck.js";
import { addUser, freshDb, importCsv, leadStatuses } from "./helpers.js";

const api = { url: "https://dialer.example.test/vicidial/non_agent_api.php", user: "leadengine", pass: "s3cret-pass" };
const config = testConfig({ viciApi: api });
const THREE = "Name,Phone\nAlpha Gym,937-555-0101\nBeta Spa,937-555-0102\nGamma Salon,937-555-0103\n";

const LIST_NAMES: Record<string, string> = { "400003": "Vets NJ", "999901": "Z-DNC", "999917": "JAZZERCISE DNC" };

// A stand-in for VICIdial that answers the way the real one did on 1 Dec 2026. inVici maps a
// phone number to its VICIdial lead ids; leadLists maps a lead id to the list it is in.
function fakeVici(inVici: Record<string, string>, calls: string[] = [], leadLists: Record<string, string> = {}): FetchLike {
  return async (url) => {
    const query = new URL(String(url)).searchParams;
    if (query.get("function") === "lead_field_info") {
      expect(query.get("field_name")).toBe("list_id");
      return new Response(leadLists[query.get("lead_id") ?? ""] ?? "400003", { status: 200 });
    }
    if (query.get("function") === "list_info") {
      const id = query.get("list_id") ?? "";
      return new Response(LIST_NAMES[id] ? `${id}|${LIST_NAMES[id]}|C005|N||2026-11-19 15:31:45|2099-12-31|0|` : `ERROR: list_info LIST DOES NOT EXIST: |leadengine|${id}`, { status: 200 });
    }
    const phone = query.get("phone_number") ?? "";
    calls.push(phone);
    expect(query.get("function")).toBe("lead_search");
    const body = inVici[phone]
      ? `search_key|records_found|lead_ids\n${phone}|1|${inVici[phone]}`
      : `ERROR: lead_search NO MATCHES FOUND IN THE SYSTEM: |leadengine|||${phone}`;
    return new Response(body, { status: 200 });
  };
}

describe("looking a number up in VICIdial", () => {
  it("sends ten digits and reads a hit, a miss and several lead ids", async () => {
    expect(viciNumber("+19375550101")).toBe("9375550101");
    expect(viciNumber("+442071234567")).toBeNull();
    expect(await viciLeadSearch(fakeVici({ "9375550101": "1291199" }), api, "9375550101")).toEqual({ found: true, leadIds: ["1291199"] });
    expect(await viciLeadSearch(fakeVici({}), api, "9375550101")).toEqual({ found: false, leadIds: [] });
    expect((await viciLeadSearch(fakeVici({ "9375550101": "12-13-14" }), api, "9375550101")).leadIds).toEqual(["12", "13", "14"]);
    expect(await viciLeadList(fakeVici({}, [], { "12": "999901" }), api, "12")).toBe("999901");
    expect(await viciListInfo(fakeVici({}), api, "999901")).toEqual({ name: "Z-DNC", campaignId: "C005" });
    expect(await viciListInfo(fakeVici({}), api, "123")).toBeNull();
  });

  it("treats a refusal as an error, never as 'not found', and keeps the password out of the message", async () => {
    const refused: FetchLike = async () =>
      new Response("ERROR: lead_search USER DOES NOT HAVE PERMISSION TO SEARCH FOR LEADS: |leadengine|0|s3cret-pass", { status: 200 });
    const error = await viciLeadSearch(refused, api, "9375550101").catch((caught) => caught);
    expect(error).toBeInstanceOf(ViciError);
    expect(error.message).toContain("USER DOES NOT HAVE PERMISSION");
    expect(error.message).not.toContain("s3cret-pass");
    await expect(viciLeadSearch(async () => new Response("<html>login</html>", { status: 200 }), api, "9375550101")).rejects.toBeInstanceOf(ViciError);
    await expect(
      viciLeadSearch(
        async () => {
          throw new Error(`connect failed ${api.pass}`);
        },
        api,
        "9375550101",
      ),
    ).rejects.toThrow("VICIdial could not be reached.");
  });
});

describe("the live VICIdial check", () => {
  it("holds back leads whose number is in VICIdial and records that the rest were looked up", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    const { runId } = await importCsv(db, user, THREE);
    await decideLeads(db, { user, leadIds: [3], decision: "approve", reason: null });
    expect(await getViciState(db, config)).toMatchObject({ connected: true, waiting: 3, checked: 0, held: 0, running: false });
    expect((await getViciState(db, config)).waitingFrom).toMatchObject([{ waiting: 3 }]);
    expect((await getViciState(db, config)).waitingFrom[0]!.name).toBeTruthy();

    const calls: string[] = [];
    const started = await startViciCheck(db, config, fakeVici({ "9375550102": "1291199", "9375550103": "77" }, calls), { user });
    expect(started).not.toBeNull();
    await viciChecksIdle();

    expect(calls.sort()).toEqual(["9375550101", "9375550102", "9375550103"]);
    expect(await leadStatuses(db, runId)).toEqual([
      { name: "Alpha Gym", status: "in_review", reason: null },
      { name: "Beta Spa", status: "in_vici", reason: 'Phone is already in VICIdial (list 400003 "Vets NJ"), checked live' },
      { name: "Gamma Salon", status: "in_vici", reason: 'Phone is already in VICIdial (list 400003 "Vets NJ"), checked live' },
    ]);
    const state = await getViciState(db, config);
    expect(state).toMatchObject({ waiting: 0, checked: 3, held: 2, running: false });
    expect(state.latest).toMatchObject({ status: "done", checked: 3, found: 2 });
    expect(await one(db, "SELECT matched_ref, rule_used FROM dedupe_matches WHERE match_type = 'vici' AND lead_id = 2")).toEqual({
      matched_ref: "vici_lead:1291199",
      rule_used: "phone",
    });

    // Nothing is waiting, so a second start does nothing and asks VICIdial nothing.
    expect(await startViciCheck(db, config, fakeVici({}, calls), { user })).toBeNull();
    expect(calls).toHaveLength(3);
    await db.close();
  });

  it("does nothing when VICIdial is not connected", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    await importCsv(db, user, THREE);
    const never: FetchLike = async () => {
      throw new Error("must not be called");
    };
    expect(await startViciCheck(db, testConfig(), never, { user })).toBeNull();
    expect(await getViciState(db, testConfig())).toMatchObject({ connected: false, waiting: 3, checked: 0 });
    await db.close();
  });

  it("stops when VICIdial refuses, leaves unreached leads waiting and never calls them clear", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    const { runId } = await importCsv(db, user, THREE);
    const refused: FetchLike = async () => new Response("ERROR: lead_search USER DOES NOT HAVE PERMISSION TO SEARCH FOR LEADS: |leadengine|0|", { status: 200 });
    await startViciCheck(db, config, refused, { user });
    await viciChecksIdle();

    const state = await getViciState(db, config);
    expect(state).toMatchObject({ waiting: 3, checked: 0, held: 0, running: false });
    expect(state.latest?.status).toBe("failed");
    expect(state.latest?.error).toContain("USER DOES NOT HAVE PERMISSION");
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["in_review", "in_review", "in_review"]);

    // After the fix, a new check picks up where it stopped.
    await startViciCheck(db, config, fakeVici({ "9375550101": "5" }), { user });
    await viciChecksIdle();
    expect(await getViciState(db, config)).toMatchObject({ waiting: 0, checked: 3, held: 1 });
    await db.close();
  });

  it("tries a lookup once more when VICIdial cannot be reached for a moment", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    await importCsv(db, user, "Name,Phone\nAlpha Gym,937-555-0101\n");
    let attempts = 0;
    const flaky: FetchLike = async (url, init) => {
      if (!String(url).includes("function=lead_search")) return await fakeVici({})(url, init);
      attempts += 1;
      if (attempts === 1) throw new Error("socket hang up");
      return await fakeVici({ "9375550101": "9" })(url, init);
    };
    await startViciCheck(db, config, flaky, { user });
    await viciChecksIdle();
    expect(attempts).toBe(2);
    expect(await getViciState(db, config)).toMatchObject({ checked: 1, held: 1 });
    await db.close();
  });
});

describe("VICIdial lists kept as do-not-call lists", () => {
  it("blocks a number found on one of them as DNC, names the list, and follows the setting", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    const { runId } = await importCsv(db, user, THREE);
    // Beta is in an ordinary list; Gamma is in an ordinary list and on JAZZERCISE DNC.
    const vici = fakeVici({ "9375550102": "50", "9375550103": "60-61" }, [], { "50": "400003", "60": "400003", "61": "999917" });
    await startViciCheck(db, config, vici, { user });
    await viciChecksIdle();

    expect(await leadStatuses(db, runId)).toEqual([
      { name: "Alpha Gym", status: "in_review", reason: null },
      { name: "Beta Spa", status: "in_vici", reason: 'Phone is already in VICIdial (list 400003 "Vets NJ"), checked live' },
      { name: "Gamma Salon", status: "blocked_dnc", reason: 'Phone is on the VICIdial do-not-call list "JAZZERCISE DNC" (999917), checked live' },
    ]);
    const state = await getViciState(db, config);
    expect(state).toMatchObject({ waiting: 0, held: 1, dncBlocked: 1 });
    expect(state.dncLists).toContainEqual({ listId: "999901", name: "Z-DNC" });
    // A blocked lead cannot be approved.
    await decideLeads(db, { user, leadIds: [3], decision: "approve", reason: null }).catch(() => undefined);
    expect((await leadStatuses(db, runId))[2]!.status).toBe("blocked_dnc");

    // Taking the list out of the setting moves the lead back to "already in VICIdial", never to review.
    const settings = await loadSettings(db);
    await saveSettings(db, { ...settings, viciDncListIds: ["999901"] }, user.id);
    expect(await applyViciDncLists(db)).toEqual({ blocked: 0, released: 1 });
    expect((await leadStatuses(db, runId))[2]).toMatchObject({ status: "in_vici", reason: "Phone is already in VICIdial (list 400003, 999917), checked live" });

    // Marking the ordinary list as a DNC list blocks both leads found in it, without asking VICIdial again.
    await saveSettings(db, { ...settings, viciDncListIds: ["400003"] }, user.id);
    expect(await applyViciDncLists(db)).toEqual({ blocked: 2, released: 0 });
    expect((await leadStatuses(db, runId)).map((lead) => lead.status)).toEqual(["in_review", "blocked_dnc", "blocked_dnc"]);
    await db.close();
  });

  it("reads the list for leads that were found before the lists were known", async () => {
    const db = await freshDb();
    const user = await addUser(db, "Rita", "reviewer");
    const { runId } = await importCsv(db, user, THREE);
    // As the first version of the check left it: held back, with no list recorded.
    await db.query("UPDATE leads SET status = 'in_vici', vici_checked_at = now(), status_reason = 'Phone is already in VICIdial (VICIdial lead 61), checked live' WHERE id = 3");
    await db.query("INSERT INTO dedupe_matches (lead_id, match_type, matched_ref, rule_used) VALUES (3, 'vici', 'vici_lead:61', 'phone')");
    await db.query("UPDATE leads SET vici_checked_at = now() WHERE id IN (1, 2)");
    expect((await getViciState(db, config)).waiting).toBe(1);

    const calls: string[] = [];
    await startViciCheck(db, config, fakeVici({ "9375550103": "61" }, calls, { "61": "999901" }), { user });
    await viciChecksIdle();
    expect(calls).toEqual(["9375550103"]);
    expect((await leadStatuses(db, runId))[2]).toEqual({ name: "Gamma Salon", status: "blocked_dnc", reason: 'Phone is on the VICIdial do-not-call list "Z-DNC" (999901), checked live' });
    expect((await getViciState(db, config)).waiting).toBe(0);
    expect((await db.query("SELECT 1 FROM dedupe_matches WHERE lead_id = 3 AND matched_ref LIKE 'vici_lead:%'")).rows).toHaveLength(1);
    await db.close();
  });
});
