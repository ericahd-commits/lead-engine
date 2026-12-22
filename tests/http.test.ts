import { describe, expect, it } from "vitest";
import { testConfig } from "../src/config.js";
import type { Db } from "../src/db/db.js";
import { createApp } from "../src/server/app.js";
import { viciChecksIdle } from "../src/viciCheck.js";
import { addUser, freshDb, importCsv, oneBatch } from "./helpers.js";

const HOST = "leads.test";

// A stand-in for one person's browser: keeps the session cookie and the form token.
class Browser {
  cookie = "";
  csrf = "";
  constructor(private readonly app: ReturnType<typeof createApp>) {}

  async get(path: string): Promise<{ status: number; text: string; location: string | null }> {
    const response = await this.app.request(`http://${HOST}${path}`, { headers: { cookie: this.cookie, host: HOST } });
    const text = await response.text();
    const token = text.match(/name="_csrf" value="([^"]+)"/);
    if (token) this.csrf = token[1]!;
    return { status: response.status, text, location: response.headers.get("location") };
  }

  async post(
    path: string,
    fields: Record<string, string | string[] | File>,
    options: { origin?: string; csrf?: string; referer?: string } = {},
  ): Promise<{ status: number; text: string; location: string | null; headers: Headers }> {
    const body = new FormData();
    body.set("_csrf", options.csrf ?? this.csrf);
    for (const [key, value] of Object.entries(fields)) {
      if (Array.isArray(value)) for (const item of value) body.append(key, item);
      else body.set(key, value);
    }
    const response = await this.app.request(`http://${HOST}${path}`, {
      method: "POST",
      body,
      headers: {
        cookie: this.cookie,
        host: HOST,
        origin: options.origin ?? `https://${HOST}`,
        referer: `https://${HOST}${options.referer ?? path}`,
      },
    });
    const set = response.headers.get("set-cookie");
    if (set?.startsWith("le_session=")) this.cookie = set.split(";")[0]!;
    return { status: response.status, text: await response.text(), location: response.headers.get("location"), headers: response.headers };
  }

  async login(name: string): Promise<void> {
    const result = await this.post("/login", { email: `${name}@example.test`, password: "correct horse battery" });
    expect(result.location).toBe("/");
    await this.get("/");
  }
}

async function setup(): Promise<{ db: Db; app: ReturnType<typeof createApp> }> {
  const db = await freshDb();
  await addUser(db, "Ann", "admin");
  await addUser(db, "Rita", "reviewer");
  await addUser(db, "Vic", "viewer");
  return { db, app: createApp({ db, config: testConfig() }) };
}

const message = (location: string | null, kind: "ok" | "err") =>
  new URL(location ?? "/", "http://x").searchParams.get(kind) ?? "";

describe("signing in", () => {
  it("sends anyone without a session to the sign-in page", async () => {
    const { db, app } = await setup();
    const browser = new Browser(app);
    for (const path of ["/", "/leads", "/exports/1", "/audit-log"]) {
      const page = await browser.get(path);
      expect([page.status, page.location]).toEqual([303, "/login"]);
    }
    expect((await browser.post("/leads/decide", { lead: "1", decision: "approve" })).location).toBe("/login");
    expect((await browser.get("/health")).text).toBe('{"ok":true}');

    // A stricter policy makes real browsers post the sign-in form with "Origin: null".
    const page = await app.request(`http://${HOST}/login`, { headers: { host: HOST } });
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect((await browser.post("/login", { email: "x@example.test", password: "x" }, { origin: "null" })).status).toBe(403);
    await db.close();
  });

  it("rejects a wrong password and a deactivated account with the same message", async () => {
    const { db, app } = await setup();
    const browser = new Browser(app);
    const wrong = await browser.post("/login", { email: "rita@example.test", password: "not the password" });
    expect(message(wrong.location, "err")).toBe("That email and password do not match an active account.");

    await db.query("UPDATE users SET active = false WHERE email = 'rita@example.test'");
    const inactive = await browser.post("/login", { email: "rita@example.test", password: "correct horse battery" });
    expect(message(inactive.location, "err")).toBe("That email and password do not match an active account.");
    expect(browser.cookie).toBe("");
    await db.close();
  });

  it("refuses forms from another site and forms without the session token", async () => {
    const { db, app } = await setup();
    const browser = new Browser(app);
    await browser.login("rita");
    expect((await browser.post("/exports", { name: "x" }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await browser.post("/exports", { name: "x" }, { csrf: "wrong" })).status).toBe(403);
    await db.close();
  });
});

describe("the whole path through the pages", () => {
  it("takes a file from upload to an approved download, with each role held to its limits", async () => {
    const { db, app } = await setup();
    const rita = new Browser(app);
    const ann = new Browser(app);
    const vic = new Browser(app);
    await rita.login("rita");
    await ann.login("ann");
    await vic.login("vic");

    // Viewer: can look, cannot act. Reviewer: cannot reach admin pages.
    expect((await vic.get("/imports")).text).not.toContain("Upload a file");
    // "Biz" is not a name the app knows for the business name, so a person matches the columns.
    const csv = "Biz,Phone Number,Website,City,State\n<b>Alpha</b> Gym,937-555-0101,alpha.com,Dayton,OH\nBeta Spa,937-555-0102,beta.com,Troy,OH\nBeta Again,937-555-0102,,Troy,OH\n";
    const upload = () => new File([csv], "octoparse.csv", { type: "text/csv" });
    expect((await vic.post("/imports", { source: "Octoparse gyms", file: upload() })).status).toBe(403);
    expect((await rita.get("/settings")).status).toBe(403);
    expect((await rita.get("/users")).status).toBe(403);

    // Upload, then confirm the guessed column matching.
    const uploaded = await rita.post("/imports", { source: "Octoparse gyms", file: upload() });
    expect(uploaded.location).toMatch(/^\/imports\/1\?ok=/);
    const mapping = await rita.get("/imports/1");
    expect(mapping.text).toContain("Match the columns");
    expect(mapping.text).toContain("This import was not finished automatically.");
    expect(mapping.text).toContain("No column was found for the business name, which a lead must have.");
    expect((await db.query("SELECT 1 FROM leads")).rows).toHaveLength(0);
    expect(mapping.text).toMatch(/<option value="Phone Number" selected(="")?>/);
    const processed = await rita.post("/imports/1/process", {
      business_name: "Biz",
      phone: "Phone Number",
      website: "Website",
      city: "City",
      region: "State",
    });
    expect(message(processed.location, "ok")).toBe("Imported 3 rows: 2 to review, 1 duplicate, 0 blocked by DNC, 0 invalid.");

    // Scraped text is shown as text, never as markup, and the missing DNC scrub is said out loud.
    const queue = await rita.get("/leads?status=in_review");
    expect(queue.text).toContain("&lt;b&gt;Alpha&lt;/b&gt; Gym");
    expect(queue.text).not.toContain("<b>Alpha</b>");
    expect(queue.text).toContain("No DNC list is loaded");

    expect((await vic.post("/leads/decide", { lead: ["1", "2"], decision: "approve" })).status).toBe(403);
    const decided = await rita.post("/leads/decide", { lead: ["1", "2", "3"], decision: "approve" }, { referer: "/leads?status=in_review" });
    expect(message(decided.location, "ok")).toBe("2 lead(s) approved. 1 skipped because their current status, or a lead filter, does not allow it.");

    await oneBatch(db);
    const created = await rita.post("/exports", { name: "Week 48", target_ref: "VICIdial list 1048" });
    // Creating a batch also asks for approval, and says so. It is still not downloadable.
    expect(message(created.location, "ok")).toBe(
      "Batch created with 2 lead(s). Approval requested. An admin has to approve before anything leaves the app.",
    );
    expect(created.location).toMatch(/^\/exports\?ok=/);
    const early = await rita.post("/exports/1/download", {}, { referer: "/exports/1" });
    expect(message(early.location, "err")).toBe("This batch has not been approved yet.");
    expect((await rita.get("/exports")).text).not.toContain("Download CSV");

    // A reviewer cannot approve, not even their own request.
    expect((await rita.post("/approvals/1/decide", { decision: "approve" })).status).toBe(403);
    expect((await rita.post("/exports/1/download", {}, { referer: "/exports/1" })).status).toBe(303);

    const approvals = await ann.get("/approvals");
    expect(approvals.text).toContain("VICIdial list 1048");
    expect(approvals.text).toContain("Approving this exports leads that have not been scrubbed");
    const approved = await ann.post("/approvals/1/decide", { decision: "approve" });
    expect(message(approved.location, "ok")).toBe("Batch approved. The file can now be downloaded.");

    expect((await rita.get("/exports")).text).toContain("Download CSV");
    const download = await rita.post("/exports/1/download", {}, { referer: "/exports/1" });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toBe('attachment; filename="lead-engine-1-week-48.csv"');
    expect(download.text.trim().split("\n")).toHaveLength(3);
    expect(download.text).toContain(",19375550102,");

    // The Export list says where each batch stands with VICIdial, and can be filtered by it.
    const flat = (text: string) => text.replace(/\s+/g, " ");
    expect(flat((await rita.get("/exports")).text)).toContain("Not loaded into VICIdial by this app. Its CSV file was downloaded.");
    expect(flat((await rita.get("/exports?vici=in")).text)).toContain("No batch matches this filter.");
    await db.query(`UPDATE export_batches SET result_json = result_json || '{"target":"vicidial","listId":"400003","listName":"Gyms Ohio","campaignId":"C005","added":1,"duplicate":1,"refused":0,"loadedAt":"2026-12-04T15:40:00.000Z"}'::jsonb WHERE id = 1`);
    const loadedList = flat((await rita.get("/exports?vici=in")).text);
    expect(loadedList).toContain("<b>In VICIdial:</b> campaign C005 · list 400003 Gyms Ohio · 1 added, 1 already there · loaded");
    expect(loadedList).toContain("Loaded into VICIdial");
    expect(loadedList).toContain("In VICIdial 1");
    expect(flat((await rita.get("/exports?vici=out")).text)).toContain("No batch matches this filter.");
    expect(flat((await rita.get("/exports?list=400003")).text)).toContain("#1 Week 48");

    const log = await ann.get("/audit-log");
    for (const action of ["import.uploaded", "import.processed", "review.approve", "approval.requested", "approval.approved", "export.downloaded"]) {
      expect(log.text).toContain(action);
    }
    await db.close();
  });

  it("starts over only for an admin who typed the confirmation, and keeps accounts and the audit log", async () => {
    const { db, app } = await setup();
    const rita = await addUser(db, "Rita2", "reviewer");
    await importCsv(db, rita, "Name,Phone\nAlpha Gym,937-555-0101\nBeta Spa,937-555-0102\n");
    const reviewer = new Browser(app);
    await reviewer.login("rita");
    expect((await reviewer.post("/settings/start-over", { confirm: "START OVER" })).status).toBe(403);
    const ann = new Browser(app);
    await ann.login("ann");
    expect((await ann.get("/settings")).text).toContain("Removes all 1 import(s), 2 lead(s)");
    expect(message((await ann.post("/settings/start-over", { confirm: "yes" })).location, "err")).toContain("Nothing was removed");
    expect((await db.query("SELECT 1 FROM leads")).rows).toHaveLength(2);
    expect(message((await ann.post("/settings/start-over", { confirm: "start over" })).location, "ok")).toContain("1 import(s) and 2 lead(s) were removed");
    for (const table of ["leads", "runs", "raw_records", "export_batches", "enrich_runs", "approvals"]) {
      expect((await db.query(`SELECT 1 FROM ${table}`)).rows).toHaveLength(0);
    }
    expect((await db.query("SELECT 1 FROM users")).rows.length).toBeGreaterThan(2);
    expect((await db.query("SELECT 1 FROM audit_log WHERE action = 'reset.started_over'")).rows).toHaveLength(1);
    await db.close();
  });

  it("lets an admin change the rules and manage accounts, but not remove the last admin", async () => {
    const { db, app } = await setup();
    const ann = new Browser(app);
    await ann.login("ann");

    // The VICIdial repair tools have a page of their own under More, for admins. The Export page
    // no longer carries them.
    const rita = new Browser(app);
    await rita.login("rita");
    const exportsPage = await ann.get("/exports");
    expect(exportsPage.text).toContain('href="/vici-repair"');
    expect(exportsPage.text).not.toContain("Send the details to VICIdial again");
    expect((await rita.get("/exports")).text).not.toContain('href="/vici-repair"');
    expect((await rita.get("/vici-repair")).status).toBe(403);
    const repair = await ann.get("/vici-repair");
    expect(repair.status).toBe(200);
    expect(repair.text).toContain("VICIdial is not connected");

    const saved = await ann.post("/settings", { dedupeKeys: "phone", requiredFields: ["business_name", "phone_e164", "city"], defaultCountry: "us", sharedDomains: "Facebook.com\n\nyelp.com" });
    expect(message(saved.location, "ok")).toContain("Settings saved");
    const stored = await db.query<{ key: string; value: unknown }>("SELECT key, value FROM settings ORDER BY key");
    expect(Object.fromEntries(stored.rows.map((row) => [row.key, row.value]))).toEqual({
      dedupeKeys: ["phone"],
      defaultCountry: "US",
      enrichMaxPerLeadUsd: 0.012,
      enrichMonthlyCapUsd: 25,
      enrichReviewsPerLead: 0,
      enrichContacts: true,
      enrichPeople: true,
      enrichMinReviews: 9,
      autoApprove: true,
      blockedWords: ["holistic", "reiki"],
      categoryCheck: true,
      handsFree: false,
      requiredFields: ["business_name", "phone_e164", "city"],
      sharedDomains: ["facebook.com", "yelp.com"],
      viciDncListIds: ["999901", "999905", "999912", "999913", "999914", "999915", "999916", "999917", "999920", "999921", "999922", "999923"],
    });
    const lists = await ann.post("/settings", { defaultCountry: "US", viciDncListIds: "999901\n 999917, 999901" });
    expect(message(lists.location, "ok")).toContain("Settings saved");
    expect((await db.query("SELECT value FROM settings WHERE key = 'viciDncListIds'")).rows[0]).toEqual({ value: ["999901", "999917"] });
    expect(message((await ann.post("/settings", { defaultCountry: "US", viciDncListIds: "Z-DNC" })).location, "err")).toContain("digits only");
    expect(message((await ann.post("/settings", { defaultCountry: "USA" })).location, "err")).toContain("not valid");

    const demote = await ann.post("/users/1/role", { role: "reviewer" }, { referer: "/users" });
    expect(message(demote.location, "err")).toBe("This is the only active admin. Make someone else an admin first.");
    const off = await ann.post("/users/1/deactivate", {}, { referer: "/users" });
    expect(message(off.location, "err")).toBe("This is the only active admin. Make someone else an admin first.");
    await db.close();
  });

  it("invites a person by signup link, and lets an admin change roles, reset and deactivate", async () => {
    const { db, app } = await setup();
    const ann = new Browser(app);
    const rita = new Browser(app);
    await ann.login("ann");
    await rita.login("rita");
    const link = (text: string) => text.match(/setup-password\?token=([a-f0-9]{64})/)?.[1] ?? "";

    // Only admins reach the page or its actions.
    expect((await rita.get("/users")).status).toBe(403);
    expect((await rita.post("/users/invites", { name: "X", email: "x@example.test", role: "admin" })).status).toBe(403);

    const page = await ann.get("/users");
    expect(page.text).toContain("Team members");
    expect(page.text).toContain("ann@example.test");

    const dupe = await ann.post("/users/invites", { name: "Rita Two", email: "RITA@example.test", role: "viewer" }, { referer: "/users" });
    expect(message(dupe.location, "err")).toBe("That email already has an account.");

    // The invite answers with the signup link, on the page itself and not in an address.
    const invited = await ann.post("/users/invites", { name: "New Person", email: "New@Example.test", role: "reviewer" });
    expect(invited.status).toBe(200);
    expect(invited.text).toContain("Invite created for New Person.");
    expect(invited.text).toContain("http://leads.test/setup-password?token=");
    const token = link(invited.text);
    expect(token).toHaveLength(64);
    const stored = await db.query<{ password_hash: string | null; setup_token_hash: string; invited_by: number }>(
      "SELECT password_hash, setup_token_hash, invited_by FROM users WHERE email = 'new@example.test'",
    );
    expect(stored.rows[0]).toMatchObject({ password_hash: null, invited_by: 1 });
    expect(stored.rows[0]!.setup_token_hash).not.toBe(token);
    expect((await ann.get("/users?status=pending")).text).toContain("Pending invite");

    // Until the link is used, the account cannot sign in with any password.
    const fresh = new Browser(app);
    const early = await fresh.post("/login", { email: "new@example.test", password: "" });
    expect(message(early.location, "err")).toBe("That email and password do not match an active account.");

    // A second link replaces the first.
    const again = await ann.post("/users/4/password-link", {});
    const token2 = link(again.text);
    expect(token2).not.toBe(token);
    expect((await fresh.get(`/setup-password?token=${token}`)).text).toContain("This link is no longer valid");
    const form = await fresh.get(`/setup-password?token=${token2}`);
    expect(form.text).toContain("Welcome, New Person");

    const mismatch = await fresh.post("/setup-password", { token: token2, password: "a long password", confirm: "another password" }, { referer: `/setup-password?token=${token2}` });
    expect(message(mismatch.location, "err")).toBe("The two passwords do not match.");
    const short = await fresh.post("/setup-password", { token: token2, password: "short", confirm: "short" }, { referer: `/setup-password?token=${token2}` });
    expect(message(short.location, "err")).toBe("Passwords need at least 10 characters.");
    const saved = await fresh.post("/setup-password", { token: token2, password: "a long password", confirm: "a long password" });
    expect(message(saved.location, "ok")).toBe("Password saved. You can sign in now.");

    // The link works once.
    expect((await fresh.get(`/setup-password?token=${token2}`)).text).toContain("This link is no longer valid");
    const reuse = await fresh.post("/setup-password", { token: token2, password: "yet another one", confirm: "yet another one" });
    expect(message(reuse.location, "err")).toBe("This link is no longer valid. Ask an admin for a new one.");
    expect((await fresh.post("/login", { email: "new@example.test", password: "a long password" })).location).toBe("/");

    // Role change, then a reset link that leaves the current password working until it is used.
    expect(message((await ann.post("/users/4/role", { role: "viewer" })).location, "ok")).toBe("Role changed to Viewer.");
    const reset = await ann.post("/users/4/password-link", {});
    expect(reset.text).toContain("Password reset link created for New Person.");
    expect((await new Browser(app).post("/login", { email: "new@example.test", password: "a long password" })).location).toBe("/");

    // Deactivating signs the person out, blocks sign-in and kills the unused link.
    expect(message((await ann.post("/users/4/deactivate", {})).location, "ok")).toContain("Account deactivated");
    expect((await fresh.get("/")).location).toBe("/login");
    expect((await fresh.get(`/setup-password?token=${link(reset.text)}`)).text).toContain("This link is no longer valid");
    expect(message((await ann.post("/users/4/password-link", {}, { referer: "/users" })).location, "err")).toBe("That account is inactive. Reactivate it first.");
    expect(message((await ann.post("/users/4/reactivate", {})).location, "ok")).toBe("Account reactivated.");

    const log = await db.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'user.%' ORDER BY id");
    expect(log.rows.map((row) => row.action)).toEqual([
      "user.invited",
      "user.password_link_created",
      "user.password_set",
      "user.updated",
      "user.password_link_created",
      "user.updated",
      "user.updated",
    ]);
    await db.close();
  });
});

describe("the live VICIdial check on the pages", () => {
  it("starts from the Checks page, holds back what VICIdial has, and says so on each page", async () => {
    const db = await freshDb();
    await addUser(db, "Ann", "admin");
    const rita = await addUser(db, "Rita", "reviewer");
    const asked: string[] = [];
    const app = createApp({
      db,
      config: testConfig({ viciApi: { url: "https://dialer.example.test/vicidial/non_agent_api.php", user: "leadengine", pass: "s3cret-pass" } }),
      fetchImpl: async (url) => {
        const query = new URL(String(url)).searchParams;
        if (query.get("function") === "lead_field_info") return new Response("400003", { status: 200 });
        if (query.get("function") === "list_info") return new Response(`${query.get("list_id")}|List ${query.get("list_id")}|C005|N||||0|`, { status: 200 });
        const phone = query.get("phone_number") ?? "";
        asked.push(phone);
        return new Response(
          phone === "9375550102" ? `search_key|records_found|lead_ids\n${phone}|1|1291199` : `ERROR: lead_search NO MATCHES FOUND IN THE SYSTEM: |leadengine|||${phone}`,
          { status: 200 },
        );
      },
    });
    const { runId } = await importCsv(db, rita, "Name,Phone\nAlpha Gym,937-555-0101\nBeta Spa,937-555-0102\n");
    const browser = new Browser(app);
    await browser.login("rita");

    const before = await browser.get("/checks");
    expect(before.text).toContain("VICIdial, checked live");
    // One button for every check on the page, which says what it will do for this person.
    expect(before.text).toContain("Run every check again");
    expect(before.text).toContain("looks up the 2 lead(s) not yet looked up in VICIdial.");
    expect(before.text).not.toContain("Check now");
    expect(before.text).not.toContain("Look up every lead again");
    expect(before.text).not.toContain("Upload VICIdial export");
    expect(before.text).not.toContain("Upload Close export");
    expect(before.text).not.toContain("s3cret-pass");
    expect((await browser.get("/enrich")).text).toContain("have not been looked up in VICIdial yet");
    expect((await browser.get("/")).text).not.toContain("not compared with VICIdial");

    const started = await browser.post("/checks/run", {});
    expect(message(started.location, "ok")).toBe("No waiting lead has too few Google reviews. The VICIdial check has started on 2 lead(s). It runs in the background.");
    await viciChecksIdle();
    expect(asked.sort()).toEqual(["9375550101", "9375550102"]);

    const after = await browser.get("/checks");
    expect(after.text).toContain("Last check finished");
    expect(after.text).not.toContain("not yet looked up in VICIdial.");
    expect((await browser.get(`/imports/${runId}`)).text).toContain("Looked up live in VICIdial");
    expect((await browser.get("/leads?tab=all&lead=1")).text).toContain("Not in VICIdial when looked up live");
    expect((await browser.get("/leads?tab=all&lead=2")).text).toContain("list 400003");
    expect(after.text).toContain("999901 List 999901");
    expect((await browser.get("/enrich")).text).not.toContain("have not been looked up in VICIdial yet");

    // A reviewer's press does not send looked-up leads through again; nothing new is asked of VICIdial.
    expect(message((await browser.post("/checks/run", {})).location, "ok")).toContain("Every lead that can be exported has already been looked up in VICIdial.");
    await viciChecksIdle();
    expect(asked).toHaveLength(2);

    // The numbers are those of one file: the one waiting to be checked, else the newest; another
    // file, or all of them together, can be chosen.
    const tiles = (text: string) => [...text.matchAll(/<span[^>]*>(Looked up|Still to look up)<\/span><strong>(\d+)<\/strong>/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(tiles(after.text)).toEqual(["Looked up 2", "Still to look up 0"]);
    expect(after.text).toMatch(new RegExp(`<option value="${runId}" selected(="")?>`));
    const second = await importCsv(db, rita, "Name,Phone\nGamma Salon,937-555-0103\n", "Second file");
    await db.query("UPDATE leads SET vici_checked_at = NULL WHERE run_id = $1", [second.runId]);
    expect(tiles((await browser.get("/checks")).text)).toEqual(["Looked up 0", "Still to look up 1"]);
    expect(tiles((await browser.get(`/checks?run=${runId}`)).text)).toEqual(["Looked up 2", "Still to look up 0"]);
    expect(tiles((await browser.get("/checks?run=all")).text)).toEqual(["Looked up 2", "Still to look up 1"]);
    // A file brought in a second time has nothing to look up, and the page says why and where its leads already are.
    const copy = await importCsv(db, rita, "Name,Phone\nGamma Salon,937-555-0103\n", "Second file");
    const idle = (await browser.get(`/checks?run=${copy.runId}`)).text.replace(/\s+/g, " ");
    expect(idle).toContain("data-nothing-to-check");
    expect(idle).toContain("its 1 lead(s) are: 1 duplicate.");
    expect(idle).toContain(`import #${second.runId} Second file`);
    expect(idle).toContain("This file is a second copy of that one");
    expect((await browser.get(`/checks?run=${runId}`)).text).not.toContain("data-nothing-to-check");
    await db.close();
  });

  it("says VICIdial is not connected when the variables are missing", async () => {
    const { db, app } = await setup();
    const browser = new Browser(app);
    await browser.login("rita");
    const page = await browser.get("/checks");
    expect(page.text).toContain("Not connected");
    expect(page.text).toContain("VICI_API_URL");
    expect(page.text).toContain("Upload VICIdial export");
    expect(message((await browser.post("/checks/run", {})).location, "ok")).toBe("No waiting lead has too few Google reviews. VICIdial is not connected, so nothing was looked up there.");
    await db.close();
  });
});

describe("matching the columns without a person", () => {
  it("imports a file whose columns are sure straight away, shows the match, and lets it be matched again", async () => {
    const { db, app } = await setup();
    const rita = new Browser(app);
    const vic = new Browser(app);
    await rita.login("rita");
    await vic.login("vic");
    // "Contact #" and "Link" are no names the app knows; what they hold says what they are.
    const csv = [
      "Business,Contact #,Link,City,State",
      "Alpha Gym,937-555-0101,https://alphagym.com,Dayton,OH",
      "Beta Spa,937-555-0102,betaspa.com,Troy,OH",
      "Gamma Salon,(937) 555-0103,www.gammasalon.com,Dayton,OH",
      "Delta Yoga,937-555-0104,,Dayton,OH",
    ].join("\n");
    const upload = (text = csv) => new File([text], "gyms.csv", { type: "text/csv" });
    const uploaded = await rita.post("/imports", { source: "Gyms Ohio", file: upload() });
    expect(message(uploaded.location, "ok")).toBe("Imported 4 rows: 4 to review, 0 duplicate, 0 blocked by DNC, 0 invalid. The columns were matched automatically; the match is shown below.");
    const leads = await db.query<{ business_name: string; phone_e164: string; website_domain: string | null }>("SELECT business_name, phone_e164, website_domain FROM leads ORDER BY id");
    expect(leads.rows[0]).toEqual({ business_name: "Alpha Gym", phone_e164: "+19375550101", website_domain: "alphagym.com" });
    expect(leads.rows).toHaveLength(4);

    const page = await rita.get("/imports/1");
    expect(page.text).toContain("The columns were matched automatically");
    expect(page.text).toContain("by what the column holds");
    expect(page.text).toContain("by the column&#39;s name");
    expect(page.text).toContain("Match the columns again");
    expect((await vic.get("/imports/1")).text).not.toContain("Match the columns again");
    expect((await vic.post("/imports/1/rematch", {})).status).toBe(403);

    // The same source again: the match is remembered, and said so.
    const again = await rita.post("/imports", { source: "Gyms Ohio", file: upload("Business,Contact #,Link,City,State\nEpsilon Gym,937-555-0105,epsilon.com,Dayton,OH\n") });
    expect(message(again.location, "ok")).toContain("Imported 1 rows: 1 to review");
    expect((await rita.get("/imports/2")).text).toContain("as in this source&#39;s last import");

    // Matched again: the leads go, the rows stay, and a person picks the columns.
    const back = await rita.post("/imports/2/rematch", {});
    expect(message(back.location, "ok")).toContain("The leads of this import were removed");
    expect((await db.query("SELECT 1 FROM leads WHERE run_id = 2")).rows).toHaveLength(0);
    expect((await db.query("SELECT 1 FROM raw_records WHERE run_id = 2")).rows).toHaveLength(1);
    expect((await rita.get("/imports/2")).text).toContain("Match the columns");
    const redone = await rita.post("/imports/2/process", { business_name: "Business", phone: "Contact #", website: "", city: "City", region: "State" });
    expect(message(redone.location, "ok")).toContain("Imported 1 rows: 1 to review");
    expect((await rita.get("/imports/2")).text).toContain("How the columns were matched");

    // Once a lead of the import has been decided on, its columns cannot be matched again here.
    await rita.post("/leads/decide", { lead: ["1"], decision: "approve" }, { referer: "/leads?status=in_review" });
    const refused = await rita.post("/imports/1/rematch", {});
    expect(message(refused.location, "err")).toContain("have been worked on since");
    expect((await db.query("SELECT 1 FROM leads WHERE run_id = 1")).rows).toHaveLength(4);
    await db.close();
  });

  it("waits for a person when the match gives too few valid leads", async () => {
    const { db, app } = await setup();
    const rita = new Browser(app);
    await rita.login("rita");
    // The column called Phone holds something else in most rows.
    const csv = ["Name,Phone", "Alpha Gym,see website", "Beta Spa,ask at the desk", "Gamma Salon,937-555-0103", "Delta Yoga,none given"].join("\n");
    const uploaded = await rita.post("/imports", { source: "Odd file", file: new File([csv], "odd.csv", { type: "text/csv" }) });
    expect(message(uploaded.location, "ok")).toContain("could not all be matched automatically");
    expect((await db.query("SELECT 1 FROM leads")).rows).toHaveLength(0);
    expect((await db.query<{ status: string }>("SELECT status FROM runs")).rows).toEqual([{ status: "needs_mapping" }]);
    expect((await rita.get("/imports/1")).text).toContain("only 1 of 4 rows had a valid business name and phone");
    await db.close();
  });
});

describe("confirming a request on the page it was made from", () => {
  it("asks an admin in a popup there and comes back there, and leaves a reviewer's request waiting", async () => {
    const { db, app } = await setup();
    const reviewer = { id: 2, email: "rita@example.test", name: "Rita", role: "reviewer" as const, active: true };
    const first = await importCsv(db, reviewer, "Name,Phone,Category\nAlpha Gym,937-555-0101,Gym\n", "Octoparse: Fitness – OH");
    const second = await importCsv(db, reviewer, "Name,Phone,Category\nBeta Spa,937-555-0102,Massage spa\n", "Octoparse: Spa – OH");
    const ann = new Browser(app);
    await ann.login("ann");
    const rita = new Browser(app);
    await rita.login("rita");

    // A reviewer cannot approve, so the request waits and they stay on the page they asked from.
    const asked = await rita.post(`/imports/${first.runId}/request-delete`, {}, { referer: "/enrich?categories=all" });
    expect(asked.location).toMatch(/^\/enrich\?categories=all&ok=Delete\+requested/);
    expect((await rita.get("/enrich?confirm=1")).text).not.toContain('class="modal-back"');

    // An admin is taken to the popup for it from the page, without a stop at Approvals.
    const enrich = (await ann.get("/enrich")).text;
    expect(enrich).toContain('href="/enrich?confirm=1"');
    expect(enrich).not.toContain("return confirm('Ask to delete");
    const popup = (await ann.get("/enrich?categories=all&confirm=1")).text.replace(/\s+/g, " ");
    expect(popup).toContain('class="modal-back"');
    expect(popup).toContain(`Delete an import and its leads #${first.runId}`);
    expect(popup).toContain("Rita asked for this");
    expect(popup).toContain("Approve and delete now");
    expect(popup).toContain('name="back" value="/enrich?categories=all"');
    const done = await ann.post("/approvals/1/decide", { decision: "approve", back: "/enrich?categories=all" });
    expect(done.location).toMatch(/^\/enrich\?categories=all&ok=Import\+deleted/);
    expect((await db.query("SELECT 1 FROM runs WHERE id = $1", [first.runId])).rows).toHaveLength(0);
    // Once decided, the popup is gone even if the address still names it.
    expect((await ann.get("/enrich?confirm=1")).text).not.toContain('class="modal-back"');

    // The admin's own request: straight to the popup on the page it was asked from.
    const own = await ann.post(`/imports/${second.runId}/request-delete`, { note: "wrong file" }, { referer: `/imports/${second.runId}` });
    expect(own.location).toBe(`/imports/${second.runId}?confirm=2`);
    const ownPopup = (await ann.get(own.location!)).text.replace(/\s+/g, " ");
    expect(ownPopup).toContain("You asked for this");
    expect(ownPopup).toContain("&quot;wrong file&quot;");
    // Cancelling changes nothing and stays on the page.
    const cancelled = await ann.post("/approvals/2/decide", { decision: "reject", back: `/imports/${second.runId}` });
    expect(cancelled.location).toMatch(new RegExp(`^/imports/${second.runId}\\?ok=Request\\+rejected`));
    expect((await db.query("SELECT 1 FROM runs WHERE id = $1", [second.runId])).rows).toHaveLength(1);
    // Approving from the import's own page leaves that page, which no longer exists.
    const again = await ann.post(`/imports/${second.runId}/request-delete`, {}, { referer: `/imports/${second.runId}` });
    expect(again.location).toBe(`/imports/${second.runId}?confirm=3`);
    const gone = await ann.post("/approvals/3/decide", { decision: "approve", back: `/imports/${second.runId}` });
    expect(gone.location).toMatch(/^\/imports\?ok=Import\+deleted/);
    // A return address outside the app is not followed.
    const third = await importCsv(db, reviewer, "Name,Phone\nGamma Salon,937-555-0103\n", "Third file");
    await ann.post(`/imports/${third.runId}/request-delete`, {}, { referer: "/imports" });
    expect((await ann.post("/approvals/4/decide", { decision: "reject", back: "//evil.test/x" })).location).toMatch(/^\/approvals\?ok=/);
    await db.close();
  });

  it("does not offer the popup to the person who asked when a second person has to approve", async () => {
    const db = await freshDb();
    const admin = await addUser(db, "Ann", "admin");
    await addUser(db, "Bea", "admin");
    const app = createApp({ db, config: testConfig({ requireSecondApprover: true }) });
    const { runId } = await importCsv(db, admin, "Name,Phone\nAlpha Gym,937-555-0101\n");
    const ann = new Browser(app);
    await ann.login("ann");
    const bea = new Browser(app);
    await bea.login("bea");
    const asked = await ann.post(`/imports/${runId}/request-delete`, {}, { referer: `/imports/${runId}` });
    expect(asked.location).toMatch(new RegExp(`^/imports/${runId}\\?ok=Delete\\+requested`));
    expect((await ann.get(`/imports/${runId}?confirm=1`)).text).not.toContain('class="modal-back"');
    // The other admin can confirm it in the popup.
    expect((await bea.get(`/imports/${runId}?confirm=1`)).text).toContain('class="modal-back"');
    await db.close();
  });
});
