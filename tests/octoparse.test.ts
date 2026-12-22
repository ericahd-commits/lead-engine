import { describe, expect, it } from "vitest";
import { fetchTaskRows, listTasks, rowsToCsv, taskScrapeDay, type FetchLike } from "../src/adapters/octoparse.js";
import { testConfig } from "../src/config.js";
import { parseCsv } from "../src/pipeline/csv.js";
import { failInterruptedPulls, pullsIdle, startPull } from "../src/pulls.js";
import { scrapeDaysIdle } from "../src/scrapeDays.js";
import { createApp } from "../src/server/app.js";
import { addUser, freshDb } from "./helpers.js";

type Call = { url: string; method: string; key: string | undefined };

// A stand-in for Octoparse. No test reaches the real service.
function fakeOctoparse(rows: Record<string, unknown>[], options: { status?: number; tasks?: { taskId: string; taskName: string }[] } = {}): { fetchImpl: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", key: init?.headers?.["x-api-key"] });
    const answer = (data: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify({ data, requestId: "r" }) });
    if (options.status) return { ok: false, status: options.status, text: async () => "denied" };
    const path = new URL(url);
    if (path.pathname === "/taskGroup") return answer([{ taskGroupId: "g1", taskGroupName: "Gyms" }]);
    if (path.pathname === "/task/search") return answer(options.tasks ?? [{ taskId: "t1", taskName: "Google Maps gyms Dayton" }]);
    if (path.pathname === "/task/getActions") return answer([{ taskId: "t1", actions: [{ actionType: "LoopAction", loopItems: ["gyms in Dayton OH"] }] }]);
    if (path.pathname === "/data/all") {
      const offset = Number(path.searchParams.get("offset"));
      const size = Number(path.searchParams.get("size"));
      return answer({ data: rows.slice(offset, offset + size), total: rows.length, restTotal: 0, offset: 0 });
    }
    return { ok: false, status: 404, text: async () => "" };
  };
  return { fetchImpl, calls };
}

const ROWS = [
  { Title: "Alpha, Gym", Phone: "937-555-0101", Category: "Gym" },
  { Title: "Beta Spa", Phone: "937-555-0102", Website: "beta.com" },
];

describe("the Octoparse client", () => {
  it("lists tasks and reads every page of a task's rows, only ever with GET", async () => {
    const many = Array.from({ length: 1201 }, (_, index) => ({ Title: `Gym ${index}`, Phone: "937-555-0101" }));
    const { fetchImpl, calls } = fakeOctoparse(many);
    expect(await listTasks(fetchImpl, "op_sk_test")).toEqual([{ taskId: "t1", taskName: "Google Maps gyms Dayton", group: "Gyms" }]);
    expect(await fetchTaskRows(fetchImpl, "op_sk_test", "t1", 5000)).toHaveLength(1201);
    expect(calls.every((call) => call.method === "GET" && call.key === "op_sk_test")).toBe(true);
    expect(calls.filter((call) => call.url.includes("/data/all")).map((call) => new URL(call.url).searchParams.get("offset"))).toEqual(["0", "500", "1000"]);
  });

  it("refuses a task that is over the row limit instead of cutting it short", async () => {
    const { fetchImpl } = fakeOctoparse(Array.from({ length: 30 }, () => ({ Title: "x" })));
    await expect(fetchTaskRows(fetchImpl, "k", "t1", 10)).rejects.toThrow("the import limit is 10");
  });

  it("reads the day a task was scraped from its first rows", async () => {
    const day = async (rows: Record<string, unknown>[]) => taskScrapeDay(fakeOctoparse(rows).fetchImpl, "k", "t1");
    // The Google Maps template: opening hours for seven days, starting on the day of the scrape.
    expect(await day([{ Title: "No hours", Open_Time: "" }, { Title: "Gym", Open_Time: "Wednesday 3 6am–8pm 2026-12-2\nThursday 4 6am–8pm 2026-12-3" }])).toEqual({ day: "2026-12-02", total: 2 });
    expect(await day([{ Name: "Bloc Fitness", Scraped_at: "2026-10-31 17:05:46" }])).toEqual({ day: "2026-10-31", total: 1 });
    expect(await day(ROWS)).toEqual({ day: null, total: 2 });
    expect(await day([])).toEqual({ day: null, total: 0 });
    // A task that never collected anything answers with null instead of an empty list.
    const never: FetchLike = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: { offset: 0, total: 0, restTotal: 0, data: null } }) });
    expect(await taskScrapeDay(never, "k", "t1")).toEqual({ day: null, total: 0 });
    expect(await fetchTaskRows(never, "k", "t1", 100)).toEqual([]);
  });

  it("says so when the key is refused", async () => {
    const { fetchImpl } = fakeOctoparse([], { status: 401 });
    await expect(listTasks(fetchImpl, "bad")).rejects.toThrow("refused the API key");
  });

  it("keeps every column, including ones only some rows have", () => {
    const parsed = parseCsv(rowsToCsv(ROWS), 100);
    expect(parsed.headers).toEqual(["Title", "Phone", "Category", "Website"]);
    expect(parsed.rows[0]).toMatchObject({ Title: "Alpha, Gym", Website: "" });
  });
});

describe("pulling from Octoparse through the pages", () => {
  const HOST = "leads.test";
  async function signIn(app: ReturnType<typeof createApp>, name: string): Promise<{ cookie: string; csrf: string }> {
    const body = new FormData();
    body.set("email", `${name}@example.test`);
    body.set("password", "correct horse battery");
    const response = await app.request(`http://${HOST}/login`, { method: "POST", body, headers: { host: HOST, origin: `https://${HOST}` } });
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const page = await (await app.request(`http://${HOST}/imports`, { headers: { host: HOST, cookie } })).text();
    return { cookie, csrf: page.match(/name="_csrf" value="([^"]+)"/)?.[1] ?? "" };
  }
  const pull = (app: ReturnType<typeof createApp>, who: { cookie: string; csrf: string }) => {
    const body = new FormData();
    body.set("_csrf", who.csrf);
    body.set("task_id", "t1");
    body.set("task_name", "Google Maps gyms Dayton");
    return app.request(`http://${HOST}/scrape`, {
      method: "POST",
      body,
      headers: { host: HOST, cookie: who.cookie, origin: `https://${HOST}`, referer: `https://${HOST}/scrape` },
    });
  };

  it("says it is not connected when there is no key, and calls nothing", async () => {
    const db = await freshDb();
    await addUser(db, "Rita", "reviewer");
    const { fetchImpl, calls } = fakeOctoparse(ROWS);
    const app = createApp({ db, config: testConfig(), fetchImpl });
    const rita = await signIn(app, "rita");
    const page = await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: rita.cookie } })).text();
    expect(page).toContain("Octoparse is not connected");
    const refused = await pull(app, rita);
    expect(decodeURIComponent(refused.headers.get("location")!.replace(/\+/g, " "))).toContain("Octoparse is not connected");
    expect(calls).toHaveLength(0);
    await db.close();
  });

  it("brings a task's rows in and makes them leads when their columns are sure", async () => {
    const db = await freshDb();
    await addUser(db, "Rita", "reviewer");
    await addUser(db, "Vic", "viewer");
    await addUser(db, "Ann", "admin");
    const { fetchImpl } = fakeOctoparse(ROWS);
    const app = createApp({ db, config: testConfig({ octoparseApiKey: "op_sk_test" }), fetchImpl });
    const rita = await signIn(app, "rita");
    const vic = await signIn(app, "vic");

    const page = await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: rita.cookie } })).text();
    expect(page).toContain("Google Maps gyms Dayton");
    expect(page).toContain("Not pulled");
    expect(page).not.toContain("op_sk_test");
    // The day of the scrape is looked up in the background; these rows do not carry one.
    expect(page).toContain("Checking");
    await scrapeDaysIdle();
    expect(await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: rita.cookie } })).text()).toContain("Not in the rows");
    // A reviewer ticks the task as completed; everyone sees who did it. Unticking clears it.
    const tick = (who: { cookie: string; csrf: string }, done: boolean) => {
      const body = new FormData();
      body.set("_csrf", who.csrf);
      body.set("task_id", "t1");
      body.set("task_name", "Google Maps gyms Dayton");
      if (done) body.set("done", "1");
      return app.request(`http://${HOST}/scrape/done`, { method: "POST", body, headers: { host: HOST, cookie: who.cookie, origin: `https://${HOST}`, referer: `https://${HOST}/scrape` } });
    };
    expect((await tick(vic, true)).status).toBe(403);
    expect((await tick(rita, true)).status).toBe(303);
    const ticked = await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: vic.cookie } })).text();
    expect(ticked).toContain("by Rita");
    expect(ticked).toContain("Not in the rows");
    expect((await tick(rita, false)).status).toBe(303);
    expect(await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: vic.cookie } })).text()).not.toContain("by Rita");
    expect((await db.query<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'octoparse.task_%' ORDER BY id")).rows.map((row) => row.action)).toEqual(["octoparse.task_completed", "octoparse.task_reopened"]);
    // Refresh makes the app read the scrape dates again.
    const refreshForm = new FormData();
    refreshForm.set("_csrf", rita.csrf);
    const refreshed = await app.request(`http://${HOST}/scrape/refresh`, {
      method: "POST",
      body: refreshForm,
      headers: { host: HOST, cookie: rita.cookie, origin: `https://${HOST}`, referer: `https://${HOST}/scrape` },
    });
    expect(refreshed.status).toBe(303);
    expect(await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: rita.cookie } })).text()).toContain("Refreshing");
    await scrapeDaysIdle();
    expect((await pull(app, vic)).status).toBe(403);

    // A task's inputs are shown as received, to admins only.
    const inputsUrl = `http://${HOST}/scrape/inputs?task_id=t1&task_name=Gyms`;
    expect((await app.request(inputsUrl, { headers: { host: HOST, cookie: rita.cookie } })).status).toBe(403);
    const ann = await signIn(app, "ann");
    expect(await (await app.request(inputsUrl, { headers: { host: HOST, cookie: ann.cookie } })).text()).toContain("gyms in Dayton OH");

    const pulled = await pull(app, rita);
    expect(decodeURIComponent(pulled.headers.get("location")!.replace(/\+/g, " "))).toContain("/scrape?ok=Pull started");
    await pullsIdle();
    const run = await db.query<{ status: string; row_count: number; name: string }>(
      "SELECT r.status, r.row_count, s.name FROM runs r JOIN sources s ON s.id = r.source_id",
    );
    // Title and Phone are names the app knows, so nobody has to match the columns.
    expect(run.rows).toEqual([{ status: "done", row_count: 2, name: "Octoparse: Google Maps gyms Dayton" }]);
    expect((await db.query("SELECT 1 FROM leads")).rows).toHaveLength(2);
    const log = await db.query<{ action: string }>("SELECT action FROM audit_log WHERE action = 'octoparse.pulled'");
    expect(log.rows).toHaveLength(1);
    // The task list now says it was pulled, and links to that import.
    const after = await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: rita.cookie } })).text();
    expect(after).not.toContain("Pulled, columns not matched yet");
    expect(after).toContain("Pulled");
    expect(after).toContain('href="/imports/1"');
    expect(after).toContain("Pull again");
    expect(after).toContain("1 already pulled");
    await db.close();
  });

  it("shows the tasks 25 to a page, and can show only the pulled or the not yet pulled ones", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    const tasks = Array.from({ length: 30 }, (_, index) => ({ taskId: `t${index + 1}`, taskName: `Fitness ${String(index + 1).padStart(2, "0")}` }));
    const { fetchImpl } = fakeOctoparse(ROWS, { tasks });
    const config = testConfig({ octoparseApiKey: "op_sk_test" });
    const app = createApp({ db, config, fetchImpl });
    const who = await signIn(app, "rita");
    await startPull(db, config, fetchImpl, { user: rita, taskId: "t28", taskName: "Fitness 28" });
    await pullsIdle();
    const get = async (path: string) => (await (await app.request(`http://${HOST}${path}`, { headers: { host: HOST, cookie: who.cookie } })).text()).replace(/\s+/g, " ");
    const listed = (page: string) => [...page.matchAll(/<td style="font-weight:600">\s*(Fitness \d+)/g)].map((found) => found[1]!);
    await get("/scrape");
    await scrapeDaysIdle();

    const first = await get("/scrape");
    expect(listed(first)).toHaveLength(25);
    expect(first).toContain("Showing 25 of 30 tasks · page 1 of 2");
    expect(first).toContain("25 per page");
    expect(first).toContain('href="/scrape?page=2"');
    expect(first).toContain("30 in the connected Octoparse account, 1 already pulled");
    expect(first).toMatch(/All <span>30<\/span>/);
    expect(first).toMatch(/Not pulled <span>29<\/span>/);
    expect(first).toMatch(/Pulled <span>1<\/span>/);
    const second = await get("/scrape?page=2");
    expect(listed(second)).toEqual(["Fitness 26", "Fitness 27", "Fitness 28", "Fitness 29", "Fitness 30"]);
    expect(second).toContain("Showing 5 of 30 tasks · page 2 of 2");
    // A page past the end shows the last one.
    expect(listed(await get("/scrape?page=9"))).toHaveLength(5);

    // The filter: only the pulled task, or only the 29 not pulled yet, still 25 to a page.
    const pulled = await get("/scrape?pulled=yes");
    expect(listed(pulled)).toEqual(["Fitness 28"]);
    expect(pulled).toContain("Showing 1 of 1 tasks");
    const notPulled = await get("/scrape?pulled=no");
    expect(listed(notPulled)).toHaveLength(25);
    expect(listed(notPulled)).not.toContain("Fitness 28");
    expect(notPulled).toContain("Showing 25 of 29 tasks · page 1 of 2");
    expect(notPulled).toContain('href="/scrape?pulled=no&amp;page=2"');
    expect(listed(await get("/scrape?pulled=no&page=2"))).toEqual(["Fitness 26", "Fitness 27", "Fitness 29", "Fitness 30"]);

    // The search looks through every task, not only the page shown, and works with the filter.
    const search = await get("/scrape?q=fitness+28");
    expect(listed(search)).toEqual(["Fitness 28"]);
    expect(search).toContain("1 of 30 tasks match");
    expect(await get("/scrape?q=fitness+28&pulled=no")).toContain("Every one of these tasks has been pulled.");
    expect(await get("/scrape?q=nothing")).toContain("No task matches the search.");

    // A tick sent from page 2 comes back to page 2; a return address that is not this page is not followed.
    const tick = (back: string) => {
      const body = new FormData();
      body.set("_csrf", who.csrf);
      body.set("task_id", "t30");
      body.set("task_name", "Fitness 30");
      body.set("done", "1");
      body.set("back", back);
      return app.request(`http://${HOST}/scrape/done`, { method: "POST", body, headers: { host: HOST, cookie: who.cookie, origin: `https://${HOST}`, referer: `https://${HOST}/scrape` } });
    };
    expect((await tick("/scrape?pulled=no&page=2")).headers.get("location")).toMatch(/^\/scrape\?pulled=no&page=2&ok=/);
    expect((await tick("//evil.test/scrape")).headers.get("location")).toMatch(/^\/scrape\?ok=/);
    await db.close();
  });

  it("pulls in the background, shows progress, and refuses a second pull while one runs", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    const many = Array.from({ length: 1201 }, (_, index) => ({ Title: `Gym ${index}`, Phone: "937-555-0101" }));
    const { fetchImpl } = fakeOctoparse(many);
    // The second page waits until the test lets it through, so the pull can be seen half way.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: FetchLike = async (url, init) => {
      if (url.includes("offset=500")) await gate;
      return fetchImpl(url, init);
    };
    const config = testConfig({ octoparseApiKey: "op_sk_test" });
    const app = createApp({ db, config, fetchImpl: slow });
    const who = await signIn(app, "rita");

    const { jobId } = await startPull(db, config, slow, { user: rita, taskId: "t1", taskName: "Google Maps gyms Dayton" });
    await expect.poll(async () => (await db.query<{ rows_fetched: number }>("SELECT rows_fetched FROM pull_jobs WHERE id = $1", [jobId])).rows[0]!.rows_fetched).toBe(500);
    const during = await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: who.cookie } })).text();
    expect(during).toContain("500 of 1,201 rows");
    expect(during).toContain("location.reload");
    await expect(startPull(db, config, slow, { user: rita, taskId: "t1", taskName: "x" })).rejects.toThrow("already being pulled");
    await expect(startPull(db, config, slow, { user: rita, taskId: "t2", taskName: "y" })).rejects.toThrow("Another pull is still running");
    expect((await db.query("SELECT 1 FROM runs")).rows).toHaveLength(0);

    release();
    await pullsIdle();
    const job = (await db.query<{ status: string; rows_fetched: number; run_id: number }>("SELECT status, rows_fetched, run_id FROM pull_jobs WHERE id = $1", [jobId])).rows[0];
    expect(job).toEqual({ status: "done", rows_fetched: 1201, run_id: 1 });
    // The first look after the pull starts the check of the scrape day; once that is done the page rests.
    await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: who.cookie } });
    await scrapeDaysIdle();
    const after = await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: who.cookie } })).text();
    expect(after).toContain("1,201 rows");
    expect(after).not.toContain("location.reload");
    await db.close();
  });

  it("tries a failed page again, records a pull that fails, and marks a pull the restart cut off", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    const config = testConfig({ octoparseApiKey: "op_sk_test" });
    const { fetchImpl } = fakeOctoparse(ROWS);
    let failures = 2;
    const flaky: FetchLike = async (url, init) => {
      if (url.includes("/data/all") && failures-- > 0) return { ok: false, status: 502, text: async () => "bad gateway" };
      return fetchImpl(url, init);
    };
    await startPull(db, config, flaky, { user: rita, taskId: "t1", taskName: "Flaky" }, { retryDelayMs: 0 });
    await pullsIdle();
    expect((await db.query<{ status: string }>("SELECT status FROM pull_jobs WHERE task_id = 't1'")).rows[0]!.status).toBe("done");

    const down: FetchLike = async () => ({ ok: false, status: 502, text: async () => "bad gateway" });
    await startPull(db, config, down, { user: rita, taskId: "t2", taskName: "Down" }, { retryDelayMs: 0 });
    await pullsIdle();
    const failed = (await db.query<{ status: string; error: string }>("SELECT status, error FROM pull_jobs WHERE task_id = 't2'")).rows[0]!;
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("HTTP 502");
    const app = createApp({ db, config, fetchImpl });
    const who = await signIn(app, "rita");
    // The fake account only lists task t1, so the failure is checked on a pull of that task.
    await db.query("UPDATE pull_jobs SET task_id = 't1' WHERE task_id = 't2'");
    expect(await (await app.request(`http://${HOST}/scrape`, { headers: { host: HOST, cookie: who.cookie } })).text()).toContain("Last pull failed");

    await db.query("INSERT INTO pull_jobs (task_id, task_name, status, requested_by) VALUES ('t9', 'Cut off', 'running', $1)", [rita.id]);
    expect(await failInterruptedPulls(db)).toBe(1);
    expect((await db.query<{ error: string }>("SELECT error FROM pull_jobs WHERE task_id = 't9'")).rows[0]!.error).toContain("The app restarted");
    await db.close();
  });
});

describe("a pull whose columns are not sure", () => {
  it("is left for a person to match, with the reason kept on the import", async () => {
    const db = await freshDb();
    const rita = await addUser(db, "Rita", "reviewer");
    // No column says which one is the business name.
    const { fetchImpl } = fakeOctoparse([
      { Field1: "Alpha Gym", Phone: "937-555-0101" },
      { Field1: "Beta Spa", Phone: "937-555-0102" },
    ]);
    await startPull(db, testConfig({ octoparseApiKey: "op_sk_test" }), fetchImpl, { user: rita, taskId: "t9", taskName: "Unnamed columns" });
    await pullsIdle();
    const run = await db.query<{ status: string; stopped: string[] }>("SELECT status, params_json->'auto'->'stopped' AS stopped FROM runs");
    expect(run.rows[0]!.status).toBe("needs_mapping");
    expect(run.rows[0]!.stopped).toEqual(["No column was found for the business name, which a lead must have."]);
    expect((await db.query("SELECT 1 FROM leads")).rows).toHaveLength(0);
    expect((await db.query<{ status: string }>("SELECT status FROM pull_jobs")).rows).toEqual([{ status: "done" }]);
    await db.close();
  });
});
