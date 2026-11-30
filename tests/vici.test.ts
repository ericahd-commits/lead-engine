import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/adapters/octoparse.js";
import { ViciError, viciLeadSearch, viciNumber } from "../src/adapters/vicidial.js";
import { testConfig } from "../src/config.js";
import { one } from "../src/db/db.js";
import { decideLeads } from "../src/reviews.js";
import { getViciState, startViciCheck, viciChecksIdle } from "../src/viciCheck.js";
import { addUser, freshDb, importCsv, leadStatuses } from "./helpers.js";

const api = { url: "https://dialer.example.test/vicidial/non_agent_api.php", user: "leadengine", pass: "s3cret-pass" };
const config = testConfig({ viciApi: api });
const THREE = "Name,Phone\nAlpha Gym,937-555-0101\nBeta Spa,937-555-0102\nGamma Salon,937-555-0103\n";

// A stand-in for VICIdial that answers the way the real one did on 30 Nov 2026.
function fakeVici(inVici: Record<string, string>, calls: string[] = []): FetchLike {
  return async (url) => {
    const query = new URL(String(url)).searchParams;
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

    const calls: string[] = [];
    const started = await startViciCheck(db, config, fakeVici({ "9375550102": "1291199", "9375550103": "77" }, calls), { user });
    expect(started).not.toBeNull();
    await viciChecksIdle();

    expect(calls.sort()).toEqual(["9375550101", "9375550102", "9375550103"]);
    expect(await leadStatuses(db, runId)).toEqual([
      { name: "Alpha Gym", status: "in_review", reason: null },
      { name: "Beta Spa", status: "in_vici", reason: "Phone is already in VICIdial (VICIdial lead 1291199), checked live" },
      { name: "Gamma Salon", status: "in_vici", reason: "Phone is already in VICIdial (VICIdial lead 77), checked live" },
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
