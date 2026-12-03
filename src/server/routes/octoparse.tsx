import { getTaskInputs, listTasks, OctoparseError, type FetchLike, type OctoparseTask } from "../../adapters/octoparse.js";
import { latestPulls, startPull, type PullJob } from "../../pulls.js";
import { forgetScrapeDays, refreshScrapeDays, scrapeDays } from "../../scrapeDays.js";
import { can, need, ok, str, type App, type Deps } from "../http.js";
import { count, Csrf, day, Page, render } from "../views.js";

// While a pull is running the page looks again every 6 seconds, so the progress moves by itself.
const REFRESH_SCRIPT = "setTimeout(function () { location.reload(); }, 6000);";

// The search box hides the task rows that do not hold every word typed (task name, group, dates).
// What was typed is kept in the browser tab, so it survives the page looking again by itself.
const SEARCH_SCRIPT =
  "(function(){var q=document.getElementById('tq'),n=document.getElementById('tqn');if(!q)return;" +
  "var rows=[].slice.call(document.querySelectorAll('#tasks tbody tr'));" +
  "function f(){var words=q.value.toLowerCase().split(/\\s+/).filter(Boolean),shown=0;" +
  "rows.forEach(function(r){var t=r.textContent.toLowerCase(),ok=words.every(function(w){return t.indexOf(w)>=0});r.style.display=ok?'':'none';if(ok)shown++});" +
  "n.textContent=words.length?(shown?shown+' of '+rows.length+' shown':'No task matches'):'';" +
  "try{sessionStorage.setItem('tq',q.value)}catch(e){}}" +
  "try{q.value=sessionStorage.getItem('tq')||''}catch(e){}" +
  "q.addEventListener('input',f);f()})();";

const progress = (job: PullJob) =>
  job.rows_total ? `${count(job.rows_fetched)} of ${count(job.rows_total)} rows` : job.rows_fetched ? `${count(job.rows_fetched)} rows so far` : "starting";

// Octoparse, read-only: pick a task, and the rows it has already collected come in as an import.
// Starting a run or changing a task's keywords writes to Octoparse and is not built.
export function registerOctoparseRoutes(app: App, { db, config, fetchImpl }: Deps): void {
  const http: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));

  app.get("/scrape", async (c) => {
    const session = c.get("session");
    let tasks: OctoparseTask[] = [];
    let failure: string | null = null;
    if (config.octoparseApiKey) {
      try {
        tasks = await listTasks(http, config.octoparseApiKey);
      } catch (error) {
        if (!(error instanceof OctoparseError)) throw error;
        failure = error.message;
      }
    }
    // The latest pull of each task, found by the file name a pull is saved under.
    const pulls = new Map<string, { id: number; status: string; row_count: number; created_at: string; times: number }>();
    const pulled = await db.query<{ file_name: string; id: number; status: string; row_count: number; created_at: string; times: number }>(
      `SELECT DISTINCT ON (file_name) file_name, id, status, row_count, created_at,
              (count(*) OVER (PARTITION BY file_name))::int AS times
         FROM runs WHERE file_name LIKE 'octoparse-%.csv' ORDER BY file_name, id DESC`,
    );
    for (const row of pulled.rows) pulls.set(row.file_name, row);
    const pullOf = (taskId: string) => pulls.get(`octoparse-${taskId}.csv`);
    const donePulls = tasks.filter((task) => pullOf(task.taskId)).length;
    const jobs = new Map((await latestPulls(db)).map((job) => [job.task_id, job]));
    const running = [...jobs.values()].filter((job) => job.status === "running");
    const busy = running.length > 0;
    // The day each task was scraped is read in the background (not while a pull is using
    // Octoparse); until a task has been looked at, its cell says so and the page looks again.
    const checking = config.octoparseApiKey && !failure && !busy ? await refreshScrapeDays(db, http, config.octoparseApiKey, tasks) : false;
    const days = await scrapeDays(db);
    // Sorted by the day of the scrape, newest first unless ?sort=oldest. Tasks without a day
    // come last either way, and tasks of the same day keep Octoparse's order.
    const oldestFirst = c.req.query("sort") === "oldest";
    tasks = tasks
      .map((task, at) => ({ task, at, on: days.get(task.taskId)?.scrapedOn ?? "" }))
      .sort((a, b) => {
        if (a.on === b.on) return a.at - b.at;
        if (!a.on) return 1;
        if (!b.on) return -1;
        return (a.on < b.on ? -1 : 1) * (oldestFirst ? 1 : -1);
      })
      .map((item) => item.task);

    return render(
      c,
      <Page
        c={c}
        title="Scrape"
        active="scrape"
        step="Step 1"
        crumb="Scrape"
        sub="Leads are scraped by your Octoparse tasks. Pick a task here to bring the rows it collected into the app."
      >
        <div class="note">
          Keywords, category and location are set inside each Octoparse task, not here. This page only reads rows a task has
          already collected. It does not start a run, change a task, or mark anything as exported in Octoparse. Typing
          keywords here and starting the scrape from this page is not built yet.
        </div>
        {!config.octoparseApiKey ? (
          <div class="card" style="display:grid;gap:6px">
            <strong>Octoparse is not connected</strong>
            <span class="small">
              An admin of the server has to add the variable <code>OCTOPARSE_API_KEY</code> (in Railway, or in the local .env file)
              and restart. The key is made in the Octoparse account center. Until then, export the task as CSV and upload it on the{" "}
              <a href="/imports">Import</a> screen.
            </span>
          </div>
        ) : failure ? (
          <div class="note err">{failure}</div>
        ) : (
          <div class="card flush">
            {running.map((job) => (
              <div class="note" style="margin:14px 14px 0">
                <b>Pulling "{job.task_name}": {progress(job)}.</b> It runs in the background at about 10 seconds per 1,000 rows.
                You can leave this page; the rows appear on Import when it is done.
                {job.rows_total ? (
                  <div style="margin-top:8px;height:6px;border-radius:999px;background:rgba(0,0,0,.08);overflow:hidden">
                    <div style={`height:100%;width:${Math.min(100, Math.round((job.rows_fetched / job.rows_total) * 100))}%;background:var(--primary)`}></div>
                  </div>
                ) : null}
              </div>
            ))}
            {busy || checking ? <script dangerouslySetInnerHTML={{ __html: REFRESH_SCRIPT }} /> : null}
            <div class="card-h">
              <h2>Tasks</h2>
              <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;justify-content:flex-end">
                <span class="muted small">
                  {count(tasks.length)} in the connected Octoparse account, {count(donePulls)} already pulled
                  {checking ? ". Reading the scrape dates…" : ""}
                </span>
                <form method="post" action="/scrape/refresh" class="inline">
                  <Csrf session={session} />
                  <button class="sm" type="submit" disabled={busy || checking} title="Reads the task list and every task's scrape date from Octoparse again.">
                    {checking ? "Refreshing…" : "Refresh"}
                  </button>
                </form>
              </div>
            </div>
            {tasks.length === 0 ? (
              <div class="empty">The connected Octoparse account has no tasks.</div>
            ) : (
              <div class="scroll">
                <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:12px 24px;border-bottom:1px solid var(--line)">
                  <input id="tq" type="search" placeholder="Search tasks by name, e.g. vet or Dallas" aria-label="Search tasks" autocomplete="off" style="flex:1;min-width:220px;max-width:420px" />
                  <span id="tqn" class="muted small" aria-live="polite"></span>
                </div>
                <table id="tasks">
                  <thead>
                    <tr>
                      <th>Task</th>
                      <th>Group</th>
                      <th title="The day Octoparse collected the rows, read from the rows themselves. A task that ran over several days shows the day it started.">
                        <a href={oldestFirst ? "/scrape" : "/scrape?sort=oldest"} style="color:inherit;white-space:nowrap" title={oldestFirst ? "Oldest first. Click for newest first." : "Newest first. Click for oldest first."}>
                          Scraped {oldestFirst ? "↑" : "↓"}
                        </a>
                      </th>
                      <th>Pulled</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {tasks.map((task) => (
                      <tr>
                        <td style="font-weight:600">{task.taskName}</td>
                        <td class="muted">{task.group || "—"}</td>
                        <td class="small" style="white-space:nowrap">
                          {days.get(task.taskId)?.scrapedOn ? (
                            day(`${days.get(task.taskId)!.scrapedOn}T00:00:00Z`)
                          ) : (
                            <span class="muted">
                              {!days.has(task.taskId)
                                ? checking
                                  ? "Checking…"
                                  : "—"
                                : days.get(task.taskId)!.rowsTotal === 0
                                  ? "No rows yet"
                                  : "Not in the rows"}
                            </span>
                          )}
                        </td>
                        <td class="small">
                          {jobs.get(task.taskId)?.status === "running" ? (
                            <b>Pulling: {progress(jobs.get(task.taskId)!)}</b>
                          ) : pullOf(task.taskId) ? (
                            <a href={`/imports/${pullOf(task.taskId)!.id}`}>
                              {pullOf(task.taskId)!.status === "needs_mapping" ? "Pulled, columns not matched yet" : "Pulled"}{" "}
                              {day(pullOf(task.taskId)!.created_at)}, {count(pullOf(task.taskId)!.row_count)} rows
                              {pullOf(task.taskId)!.times > 1 ? ` (${count(pullOf(task.taskId)!.times)} pulls)` : ""}
                            </a>
                          ) : (
                            <span class="muted">Not pulled</span>
                          )}
                          {jobs.get(task.taskId)?.status === "failed" ? (
                            <div class="tiny" style="color:var(--bad, #b42318);max-width:420px;white-space:normal">
                              Last pull failed: {jobs.get(task.taskId)!.error}
                            </div>
                          ) : null}
                        </td>
                        <td class="num">
                          {can(session, "admin") ? (
                            <a
                              class="small"
                              style="margin-right:12px"
                              href={`/scrape/inputs?task_id=${encodeURIComponent(task.taskId)}&task_name=${encodeURIComponent(task.taskName)}`}
                            >
                              See inputs
                            </a>
                          ) : null}
                          {can(session, "reviewer") ? (
                            <form class="pull" method="post" action="/scrape" style="display:inline">
                              <Csrf session={session} />
                              <input type="hidden" name="task_id" value={task.taskId} />
                              <input type="hidden" name="task_name" value={task.taskName} />
                              <button type="submit" disabled={busy}>
                                {jobs.get(task.taskId)?.status === "running" ? "Pulling\u2026" : pullOf(task.taskId) ? "Pull again" : "Pull rows into Import"}
                              </button>
                            </form>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <script dangerouslySetInnerHTML={{ __html: SEARCH_SCRIPT }} />
              </div>
            )}
          </div>
        )}
      </Page>,
    );
  });

  // What a task is set up to search for, as Octoparse stores it. Shown as received, because
  // Octoparse does not document the shape. Admins only: it is a diagnostic view.
  app.get("/scrape/inputs", async (c) => {
    need(c, "admin");
    const taskId = c.req.query("task_id")?.trim() ?? "";
    const taskName = c.req.query("task_name")?.trim() || taskId;
    let inputs: unknown = null;
    let failure: string | null = null;
    if (!config.octoparseApiKey) failure = "Octoparse is not connected (OCTOPARSE_API_KEY is not set).";
    else if (!taskId) failure = "Choose a task on the Octoparse screen first.";
    else {
      try {
        inputs = await getTaskInputs(http, config.octoparseApiKey, taskId);
      } catch (error) {
        if (!(error instanceof OctoparseError)) throw error;
        failure = `${error.message} Octoparse only allows reading a task's inputs on the Professional or Enterprise plan.`;
      }
    }
    return render(
      c,
      <Page
        c={c}
        title="Task inputs"
        active="scrape"
        step="Step 1"
        crumb="Scrape / Task inputs"
        sub={`${taskName}: what this Octoparse task is set up to search for.`}
      >
        <div class="note">
          This is read from Octoparse and shown exactly as it arrived. Nothing in the task is changed. The keyword or URL list
          should be somewhere in it.
        </div>
        {failure ? (
          <div class="note err">{failure}</div>
        ) : (
          <div class="card">
            <pre style="margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px">{JSON.stringify(inputs, null, 2)}</pre>
          </div>
        )}
        <div>
          <a class="btn" href="/scrape">
            Back to tasks
          </a>
        </div>
      </Page>,
    );
  });

  // The task list is read from Octoparse every time the page opens; this also makes the app read
  // every task's scrape date again, which it otherwise keeps for a few hours.
  app.post("/scrape/refresh", async (c) => {
    need(c, "viewer");
    await forgetScrapeDays(db);
    return ok(c, "/scrape", "Reading the tasks and their scrape dates from Octoparse again. It takes about half a minute; the page updates by itself.");
  });

  app.post("/scrape", async (c) => {
    const session = need(c, "reviewer");
    if (!config.octoparseApiKey) throw new OctoparseError("Octoparse is not connected (OCTOPARSE_API_KEY is not set). Nothing was imported.");
    const form = c.get("form");
    const taskId = str(form, "task_id");
    if (!taskId) throw new OctoparseError("Choose a task.");
    const taskName = str(form, "task_name") || taskId;

    // The pull itself runs in the background; this only starts it.
    await startPull(db, config, http, { user: session.user, taskId, taskName });
    return ok(c, "/scrape", `Pull started for "${taskName}". It runs in the background; this page shows how far it is, and the rows appear on Import when it is done.`);
  });
}
