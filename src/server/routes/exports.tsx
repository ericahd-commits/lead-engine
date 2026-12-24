import { ApprovalError, requestApproval } from "../../approvals.js";
import { many, one, type Db } from "../../db/db.js";
import { checkBatch, createBatch, type BatchTopic, ExportError, downloadBatch, type MadeBatch, getBatch, getBatchLeads, removeLeadsFromBatch, waitingByIndustry, waitingByScrape } from "../../exports.js";
import { GROUPS } from "../../topics.js";
import { can, confirmOrWait, idParam, list, need, ok, str, withMessage, type App, type Deps } from "../http.js";
import { loadSettings } from "../../settings.js";
import type { FetchLike } from "../../adapters/octoparse.js";
import { loadCounts, loadTargets, planViciLoad, refillCounts, movedCounts, refillLists, startViciLoad, startViciMoveList, startViciRefill, startViciRefillList, viciListRefillRunning, viciRefillRunning, ViciLoadError, type LoadPlan } from "../../viciLoad.js";
import { Chip, count, Csrf, Page, render, when } from "../views.js";

// Ticks or clears every box in the batch's lead table.
const SELECT_ALL_SCRIPT = "document.getElementById('all').addEventListener('change',function(e){[].forEach.call(document.querySelectorAll('input[name=lead]'),function(b){b.checked=e.target.checked;});});";

// The list picker shows only the lists of the chosen campaign, and choosing a list shows what
// would be sent to it. Without scripts every list is in the picker and the button does the same.
const PICK_SCRIPT =
  "(function(){var c=document.getElementById('vc'),l=document.getElementById('vl');if(!c||!l)return;var all=[].slice.call(l.options);" +
  "function f(){var keep=l.value;l.innerHTML='';all.forEach(function(o){if(!o.value||o.getAttribute('data-c')===c.value)l.appendChild(o)});" +
  "l.value=all.some(function(o){return o.value===keep&&o.getAttribute('data-c')===c.value})?keep:''}" +
  "c.addEventListener('change',f);f();l.addEventListener('change',function(){if(l.value)l.form.submit()})})();";

// A batch that is being loaded is checked again every 5 seconds while the page is open.
const REFRESH_SCRIPT = "setTimeout(function () { location.reload(); }, 5000);";

/**
 * Asks an admin to approve each batch that was just made, except the "Other" one, and says in
 * words what was made and what still needs a person.
 */
export async function sendForApproval(db: Db, user: { id: number; email: string; role: string }, batches: MadeBatch[], note: string): Promise<{ sent: number; text: string; approvalIds: number[] }> {
  const label = (batch: MadeBatch) => `#${batch.batchId}${batch.groupName ? ` ${batch.groupName}` : ""} (${count(batch.leadCount)})`;
  const sent: MadeBatch[] = [];
  const approvalIds: number[] = [];
  const left: string[] = [];
  for (const batch of batches) {
    if (batch.draft) {
      left.push(`${label(batch)} fits none of the industries. Look at it first, then ask for approval on its page`);
      continue;
    }
    try {
      approvalIds.push((await requestApproval(db, { user, subjectType: "export_batch", subjectId: batch.batchId, note })).approvalId);
      sent.push(batch);
    } catch (error) {
      if (!(error instanceof ApprovalError) && !(error instanceof ExportError)) throw error;
      left.push(`${label(batch)}: ${error.message.replace(/\.$/, "")}`);
    }
  }
  const made =
    batches.length === 1
      ? `Batch created with ${count(batches[0]!.leadCount)} lead(s)${batches[0]!.groupName ? `, ${batches[0]!.groupName}` : ""}.`
      : `${count(batches.length)} batches created, one per industry: ${batches.map(label).join(", ")}.`;
  return {
    sent: sent.length,
    approvalIds,
    text:
      made +
      (sent.length > 0 ? ` Approval requested${left.length > 0 ? ` for ${sent.map((batch) => `#${batch.batchId}`).join(", ")}` : ""}. An admin has to approve before anything leaves the app.` : "") +
      (left.length > 0 ? ` Approval was not requested: ${left.join("; ")}.` : ""),
  };
}

export function registerExportRoutes(app: App, { db, config, fetchImpl }: Deps): void {
  const http: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));
  app.get("/exports", async (c) => {
    const session = c.get("session");
    const every = await many<{ id: number; name: string; target_ref: string | null; status: string; created_at: Date; creator: string; leads: number; sent: number; result_json: Record<string, unknown> | null }>(
      db,
      `SELECT e.id, e.name, e.target_ref, e.status, e.created_at, u.name AS creator, e.result_json,
              (SELECT count(*)::int FROM export_batch_leads b WHERE b.batch_id = e.id) AS leads,
              (SELECT count(*)::int FROM export_batch_leads b WHERE b.batch_id = e.id AND b.vici_result IS NOT NULL) AS sent
       FROM export_batches e JOIN users u ON u.id = e.created_by ORDER BY e.id DESC LIMIT 200`,
    );
    // Where each batch stands with VICIdial (asked for on 7 Dec 2026), from what the load itself
    // wrote down: the list, its campaign, and how many leads VICIdial took. A batch that was only
    // downloaded as a file says so, since the app cannot know where a file went afterwards.
    const viciOf = (batch: (typeof every)[number]) => {
      const result = batch.result_json ?? {};
      const text = (key: string) => (typeof result[key] === "string" && result[key] !== "" ? String(result[key]) : null);
      const n = (key: string) => (typeof result[key] === "number" ? Number(result[key]) : 0);
      const listId = result.target === "vicidial" ? text("listId") : null;
      const state = text("loadedAt") ? "loaded" : batch.status === "running" ? "loading" : listId && batch.sent > 0 ? "partly" : "none";
      const where = listId ? `campaign ${text("campaignId") ?? "not known"} · list ${listId}${text("listName") ? ` ${text("listName")}` : ""}` : "";
      return { state, listId: state === "none" ? null : listId, campaignId: text("campaignId"), listName: text("listName"), where, loadedAt: text("loadedAt"), added: n("added"), duplicate: n("duplicate"), refused: n("refused"), downloaded: Boolean(text("exportedAt")) };
    };
    const rows = every.map((batch) => ({ batch, vici: viciOf(batch) }));
    const show = c.req.query("vici") === "in" ? "in" : c.req.query("vici") === "out" ? "out" : "all";
    const inVici = rows.filter((row) => row.vici.state !== "none");
    const places = [...new Map(inVici.map((row) => [row.vici.listId!, row.vici.where])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const listPick = places.some(([id]) => id === c.req.query("list")) ? c.req.query("list")! : "";
    const shown = rows.filter((row) => (listPick ? row.vici.listId === listPick : show === "in" ? row.vici.state !== "none" : show === "out" ? row.vici.state === "none" : true));
    const batches = shown.map((row) => row.batch);
    const waiting = await waitingByScrape(db);
    const byIndustry = (await loadSettings(db)).categoryCheck;
    const waitingTotal = waiting.reduce((sum, scrape) => sum + scrape.leads, 0);
    // With more than one scrape waiting, a whole industry can go into one batch (22 Dec 2026).
    // That is what the card opens on; one scrape at a time is the other tab.
    const sorted = byIndustry ? await waitingByIndustry(db) : [];
    const industries = waiting.length > 1 ? sorted : [];
    // The fold under the table: what is in each industry, to look over before a batch is made.
    const SHOWN = 15;
    const notFit = sorted.find((industry) => industry.group === "other")?.leads ?? 0;
    const combine = industries.length > 0 && c.req.query("by") !== "scrape";
    const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    const fromScrapes = (names: string[]) => (names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")} and ${count(names.length - 3)} more`);

    const stepOf = (status: string) => (status === "done" ? 3 : status === "approved" || status === "running" ? 2 : 1);
    const stepClass = (at: number, n: number) => (n <= at ? "done" : n === at + 1 ? "now" : "");

    return render(
      c,
      <Page
        c={c}
        title="Export"
        active="exports"
        step="Step 5"
        sub="Approved leads leave the app in batches. Each batch needs an admin's approval; then it is loaded into a VICIdial list or downloaded as a CSV file."
      >
        {can(session, "reviewer") ? (
          waiting.length === 0 ? (
            <div class="card muted">No approved leads are waiting to be exported.</div>
          ) : (
            <div class="card flush" data-waiting-by-scrape>
              <div class="card-h">
                <div style="display:grid;gap:2px">
                  <h2 style="margin:0">New batch</h2>
                  <span class="muted small">
                    {count(waitingTotal)} approved lead(s) are not in a batch yet.{" "}
                    {combine
                      ? "One batch takes an industry's leads from every scrape, so one approval and one VICIdial load cover them all. Industries are never mixed."
                      : byIndustry
                        ? `Each scrape is split into one batch per industry (Fitness, Wellness, Beauty, Plumbing HVAC and so on), so each can go into its own VICIdial list. ${industries.length > 0 ? "Here scrapes are not combined." : "Scrapes are never combined."}`
                        : "Each scrape gets a batch of its own; scrapes are never combined."}
                  </span>
                </div>
                {combine ? (
                  industries.length > 1 ? (
                    <form method="post" action="/exports">
                      <Csrf session={session} />
                      <input type="hidden" name="industry" value="all" />
                      <button class="sm" type="submit" title="Makes one batch for each industry below, each with that industry's leads from every scrape, and asks an admin to approve each.">
                        Make a batch for each of the {count(industries.length)} industries
                      </button>
                    </form>
                  ) : null
                ) : waiting.length > 1 ? (
                  <form method="post" action="/exports">
                    <Csrf session={session} />
                    <input type="hidden" name="each" value="1" />
                    <button class="sm" type="submit" title="Makes the batches of every scrape below, each named after its scrape, and asks an admin to approve each.">
                      Make batches for all {count(waiting.length)} scrapes
                    </button>
                  </form>
                ) : null}
              </div>
              {industries.length > 0 ? (
                <div class="tabs" style="padding:0 12px">
                  <a class={combine ? "on" : ""} href="/exports">
                    By industry, scrapes combined <span>{count(industries.length)}</span>
                  </a>
                  <a class={combine ? "" : "on"} href="/exports?by=scrape">
                    One scrape at a time <span>{count(waiting.length)}</span>
                  </a>
                </div>
              ) : null}
              <div class="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>{combine ? "Industry" : "Scrape"}</th>
                      <th>Approved, waiting</th>
                      <th>Batch name</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {combine
                      ? industries.map((industry) => (
                          <tr data-industry={industry.group}>
                            <td>
                              <strong>{industry.name}</strong>
                              <div class="tiny muted" title={industry.scrapes.join(", ")}>
                                from {count(industry.scrapes.length)} scrape(s): {fromScrapes(industry.scrapes)}
                              </div>
                            </td>
                            <td>{count(industry.leads)}</td>
                            <td>
                              <input form={`batch-${industry.group}`} type="text" name="name" required value={`${industry.name} – ${today}`} aria-label={`Batch name for ${industry.name}`} style="min-width:240px" />
                            </td>
                            <td class="num">
                              <form id={`batch-${industry.group}`} method="post" action="/exports" style="display:inline">
                                <Csrf session={session} />
                                <input type="hidden" name="industry" value={industry.group} />
                                {industry.group === "other" ? (
                                  <button class="sm" type="submit" title="These leads fit none of the industries. The batch is made for you to look at; approval is asked for on its page.">
                                    Create, to look at first
                                  </button>
                                ) : (
                                  <button class="primary sm" type="submit">
                                    Create and request approval
                                  </button>
                                )}
                              </form>
                            </td>
                          </tr>
                        ))
                      : null}
                    {(combine ? [] : waiting).map((scrape) => (
                      <tr>
                        <td>
                          <strong>{scrape.name}</strong>
                          <div class="tiny muted">import #{scrape.runId}</div>
                        </td>
                        <td>{count(scrape.leads)}</td>
                        <td>
                          <input form={`batch-${scrape.runId}`} type="text" name="name" required value={scrape.name} aria-label={`Batch name for ${scrape.name}`} style="min-width:240px" />
                        </td>
                        <td class="num">
                          <form id={`batch-${scrape.runId}`} method="post" action="/exports" style="display:inline">
                            <Csrf session={session} />
                            <input type="hidden" name="import_id" value={String(scrape.runId)} />
                            <button class="primary sm" type="submit">
                              Create and request approval
                            </button>
                          </form>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {sorted.length > 0 ? (
                <details class="raw" data-category-check>
                  <summary>
                    <span>
                      Check the categories first: {count(waitingTotal - notFit)} lead(s) in {count(sorted.length - (notFit > 0 ? 1 : 0))} industr{sorted.length - (notFit > 0 ? 1 : 0) === 1 ? "y" : "ies"}
                      {notFit > 0 ? `, and ${count(notFit)} that fit none and are kept out of them` : ""}
                    </span>
                    <span class="muted">Show</span>
                  </summary>
                  <div style="padding:0 24px 16px;display:grid;gap:10px">
                    <span class="muted small">
                      Each enriched lead is sorted by the category Google gave. An enriched lead Google gave no category for fits no industry; the category in
                      the scraped file is used only for a lead that was never enriched. Public and community places, schools, sports venues, pools, stores and
                      the like fit no industry either, whatever their name says. Those are under Other, and on the{" "}
                      <a href="/not-eligible?why=category">Not eligible page</a> with the reason.
                    </span>
                    <table data-category-table>
                      <thead>
                        <tr>
                          <th>Industry</th>
                          <th>Category it was sorted by</th>
                          <th>Leads</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sorted.flatMap((industry) => {
                          const rest = industry.categories.slice(SHOWN);
                          return [
                            ...industry.categories.slice(0, SHOWN).map((row, at) => (
                              <tr>
                                <td>{at === 0 ? <strong>{industry.name}</strong> : null}</td>
                                <td>{row.category || <span class="muted">No category; went by its name or its scrape</span>}</td>
                                <td>{count(row.leads)}</td>
                              </tr>
                            )),
                            ...(rest.length > 0
                              ? [
                                  <tr>
                                    <td></td>
                                    <td class="muted" title={rest.map((row) => `${row.category || "No category"} (${row.leads})`).join(", ")}>
                                      and {count(rest.length)} more categor{rest.length === 1 ? "y" : "ies"}
                                    </td>
                                    <td>{count(rest.reduce((sum, row) => sum + row.leads, 0))}</td>
                                  </tr>,
                                ]
                              : []),
                          ];
                        })}
                      </tbody>
                    </table>
                  </div>
                </details>
              ) : null}
              <div class="card-f">
                <span class="fill muted small">Nothing leaves the app until an admin approves the batch. After that an admin loads it into a VICIdial list, or the file is downloaded.</span>
              </div>
            </div>
          )
        ) : null}
        {every.length === 0 ? <div class="card muted">No batches yet.</div> : null}
        {every.length > 0 ? (
          <div class="card" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;justify-content:space-between">
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <a class={`chip${show === "all" && !listPick ? " ok" : ""}`} href="/exports">
                All {count(rows.length)}
              </a>
              <a class={`chip${show === "in" && !listPick ? " ok" : ""}`} href="/exports?vici=in">
                In VICIdial {count(inVici.length)}
              </a>
              <a class={`chip${show === "out" && !listPick ? " ok" : ""}`} href="/exports?vici=out">
                Not in VICIdial {count(rows.length - inVici.length)}
              </a>
            </div>
            {places.length > 0 ? (
              <form method="get" action="/exports" style="display:flex;gap:8px;align-items:center">
                <select name="list" aria-label="Campaign and list" onchange="this.form.submit()">
                  <option value="">Every campaign and list</option>
                  {places.map(([id, where]) => (
                    <option value={id} selected={id === listPick}>
                      {where}
                    </option>
                  ))}
                </select>
                <noscript>
                  <button class="btn sm" type="submit">
                    Show
                  </button>
                </noscript>
              </form>
            ) : null}
          </div>
        ) : null}
        {every.length > 0 && batches.length === 0 ? <div class="card muted">No batch matches this filter.</div> : null}
        {shown.map(({ batch, vici }) => {
          const at = stepOf(batch.status);
          return (
            <div class="card" style="display:grid;gap:14px">
              <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap">
                <div style="display:grid;gap:2px;min-width:0">
                  <a href={`/exports/${batch.id}`} style="font-weight:700;font-size:16px;color:var(--ink);overflow-wrap:anywhere">
                    #{batch.id} {batch.name}
                  </a>
                  <span class="muted small">
                    {count(batch.leads)} lead(s) · {batch.target_ref ? `going to ${batch.target_ref}` : "destination not stated"} · created{" "}
                    {when(batch.created_at)} by {batch.creator}
                  </span>
                  <span class="small" data-vici={vici.state}>
                    {vici.state === "loaded" ? (
                      <span>
                        <i aria-hidden="true" style="display:inline-block;width:9px;height:9px;border-radius:50%;background:#2FB380;margin-right:6px"></i>
                        <b>In VICIdial:</b> {vici.where} · {count(vici.added)} added
                        {vici.duplicate > 0 ? `, ${count(vici.duplicate)} already there` : ""}
                        {vici.refused > 0 ? `, ${count(vici.refused)} not taken` : ""} · loaded {when(vici.loadedAt!)}
                      </span>
                    ) : vici.state === "loading" ? (
                      <span>
                        <b>Loading into VICIdial now:</b> {vici.where} · {count(batch.sent)} of {count(batch.leads)} sent
                      </span>
                    ) : vici.state === "partly" ? (
                      <span>
                        <b>Partly in VICIdial:</b> {vici.where} · {count(batch.sent)} of {count(batch.leads)} sent, the load stopped. Open the batch to send the rest.
                      </span>
                    ) : (
                      <span style="color:var(--bad);font-weight:600">
                        <i aria-hidden="true" style="display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--bad);margin-right:6px"></i>
                        {vici.downloaded ? "Not loaded into VICIdial by this app. Its CSV file was downloaded." : "Not in VICIdial yet."}
                      </span>
                    )}
                  </span>
                </div>
                <Chip value={batch.status} />
              </div>
              <div style="display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap">
                <div class="steps">
                  <span class={stepClass(at, 1)}>{batch.status === "draft" ? "Created, approval not requested" : "Created"}</span>
                  <i></i>
                  <span class={stepClass(at, 2)}>Approved</span>
                  <i></i>
                  <span class={stepClass(at, 3)}>{vici.state === "loaded" ? "Loaded into VICIdial" : batch.status === "done" ? "Downloaded" : "Loaded or downloaded"}</span>
                </div>
                <div style="display:flex;gap:8px;align-items:center">
                  <a class="btn sm" href={`/exports/${batch.id}`}>
                    Open
                  </a>
                  {can(session, "reviewer") && (batch.status === "approved" || batch.status === "done") ? (
                    <form method="post" action={`/exports/${batch.id}/download`} class="inline">
                      <Csrf session={session} />
                      <button class="primary sm" type="submit">
                        {batch.status === "done" ? "Download again" : "Download CSV"}
                      </button>
                    </form>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </Page>,
    );
  });

  app.post("/exports", async (c) => {
    const session = need(c, "reviewer");
    const form = c.get("form");
    // The batches of every scrape that has approved leads waiting, each named after its scrape.
    if (str(form, "each") === "1") {
      const told: string[] = [];
      for (const scrape of await waitingByScrape(db)) {
        try {
          const made = await createBatch(db, { user: session.user, name: scrape.name, targetRef: null, runId: scrape.runId });
          told.push(`${scrape.name}: ${(await sendForApproval(db, session.user, made.batches, "")).text}`);
        } catch (error) {
          if (!(error instanceof ExportError)) throw error;
          told.push(`${scrape.name}: ${error.message}`);
        }
      }
      return ok(c, "/exports", told.length > 0 ? told.join(" ") : "There are no approved leads waiting to be exported.");
    }
    // One industry's leads of every scrape, as one batch. "all": such a batch for each industry.
    const industry = str(form, "industry");
    if (industry === "all") {
      const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short" });
      const told: string[] = [];
      for (const waiting of await waitingByIndustry(db)) {
        try {
          const made = await createBatch(db, { user: session.user, name: `${waiting.name} – ${today}`, targetRef: null, runId: null, group: waiting.group });
          told.push((await sendForApproval(db, session.user, made.batches, "")).text);
        } catch (error) {
          if (!(error instanceof ExportError)) throw error;
          told.push(`${waiting.name}: ${error.message}`);
        }
      }
      return ok(c, "/exports", told.length > 0 ? told.join(" ") : "There are no approved leads waiting to be exported.");
    }
    if (industry) {
      const group = GROUPS.find((item) => item.key === industry);
      if (!group) throw new ExportError("That industry does not exist.");
      const made = await createBatch(db, { user: session.user, name: str(form, "name"), targetRef: null, runId: null, group: group.key });
      const asked = await sendForApproval(db, session.user, made.batches, "");
      if (asked.sent === 0) return c.redirect(withMessage(`/exports/${made.batchId}`, "err", asked.text), 303);
      // Whoever can approve it is asked to, there and then; anyone else is told it waits.
      return confirmOrWait(c, { approvalId: asked.approvalIds[0]!, fallback: "/exports", waiting: asked.text });
    }
    const made = await createBatch(db, {
      user: session.user,
      name: str(form, "name"),
      targetRef: str(form, "target_ref") || null,
      // From the table of waiting scrapes: only that scrape's leads.
      runId: Number(str(form, "import_id")) || null,
    });
    const asked = await sendForApproval(db, session.user, made.batches, "");
    // The batches exist either way; when none could be sent, the message says so and why.
    return asked.sent > 0 ? ok(c, "/exports", asked.text) : c.redirect(withMessage(`/exports/${made.batchId}`, "err", asked.text), 303);
  });

  app.get("/exports/:id", async (c) => {
    const session = c.get("session");
    const batchId = idParam(c);
    const batch = await getBatch(db, batchId);
    const leads = await getBatchLeads(db, batchId);
    const check = await checkBatch(db, batchId);
    const people = await one<{ requester: string | null; approver: string | null }>(
      db,
      `SELECT (SELECT name FROM users WHERE id = $1) AS requester, (SELECT name FROM users WHERE id = $2) AS approver`,
      [batch.requested_by, batch.approved_by],
    );
    const reviewer = can(session, "reviewer");
    const editable = reviewer && batch.status !== "done" && batch.status !== "running";
    const bad = new Map(check.ineligible.map((item) => [item.leadId, item.reason]));
    const shown = leads.slice(0, 500);
    const neverChecked = leads.filter((lead) => lead.phone_e164 && !lead.dnc_checked_at).length;
    // The team's do-not-call numbers live in VICIdial lists; each lead is looked up there live.
    const viciDnc = Boolean(config.viciApi) && (await loadSettings(db)).viciDncListIds.length > 0;
    const viciLooked =
      (
        await one<{ count: number }>(
          db,
          "SELECT count(*)::int AS count FROM export_batch_leads b JOIN leads l ON l.id = b.lead_id WHERE b.batch_id = $1 AND l.vici_checked_at IS NOT NULL",
          [batchId],
        )
      )?.count ?? 0;
    const viciCovered = viciDnc && viciLooked === leads.length;
    // A batch takes approved leads whether or not they were enriched, so the page says how many were.
    const enriched =
      (
        await one<{ count: number }>(
          db,
          "SELECT count(*)::int AS count FROM export_batch_leads b JOIN lead_enrichment e ON e.lead_id = b.lead_id WHERE b.batch_id = $1 AND e.outcome = 'matched'",
          [batchId],
        )
      )?.count ?? 0;
    const approval =
      batch.status === "awaiting_approval"
        ? await one<{ id: number; requested_by: number }>(db, "SELECT id, requested_by FROM approvals WHERE subject_type = 'export_batch' AND subject_id = $1 AND status = 'pending'", [batchId])
        : null;
    // With two-person approval on, the person who asked cannot approve.
    const mayApprove = Boolean(approval) && can(session, "admin") && !(config.requireSecondApprover && approval!.requested_by === session.user.id);

    // Loading into VICIdial. The list is read from VICIdial (nothing is changed) once an admin names it.
    const result = (batch.result_json ?? {}) as Record<string, unknown>;
    const toVici = result.target === "vicidial";
    // How the leads were sorted when the batch was made. fit: batches from before 16 Dec 2026.
    const sorted = batch.topic_json && "group" in batch.topic_json ? batch.topic_json : null;
    const fit: BatchTopic | null = batch.topic_json && "label" in batch.topic_json ? batch.topic_json : null;
    // Loaded = the load into VICIdial finished. A batch can be loaded once, before or after its file is downloaded.
    const loaded = Boolean(result.loadedAt);
    const loadable = (batch.status === "approved" || (batch.status === "done" && !loaded)) && Boolean(config.viciApi) && can(session, "admin");
    const load = toVici || batch.status === "running" ? await loadCounts(db, batchId) : null;
    const sentSoFar = load ? load.added + load.duplicate + load.refused : 0;
    // Sending the details of a loaded batch again, onto the leads VICIdial already has.
    const refill = loaded ? await refillCounts(db, batchId) : null;
    const refillBusy = viciRefillRunning(batchId);
    const refillLast = (result.refill ?? null) as { finishedAt?: string; by?: string; error?: string | null } | null;
    const refillFailed = loaded
      ? await many<{ business_name: string | null; vici_lead_id: string; vici_refill_note: string }>(
          db,
          `SELECT l.business_name, b.vici_lead_id, b.vici_refill_note FROM export_batch_leads b JOIN leads l ON l.id = b.lead_id
            WHERE b.batch_id = $1 AND b.vici_refilled_at IS NULL AND b.vici_refill_note IS NOT NULL ORDER BY l.id LIMIT 20`,
          [batchId],
        )
      : [];
    const lastList = (await one<{ list: string | null }>(db, "SELECT result_json->>'listId' AS list FROM export_batches WHERE result_json->>'target' = 'vicidial' ORDER BY id DESC LIMIT 1"))?.list ?? "";
    const askedList = (c.req.query("list") ?? "").trim();
    let plan: LoadPlan | null = null;
    let planError = "";
    if (askedList && loadable && config.viciApi) {
      try {
        plan = await planViciLoad(db, http, config.viciApi, askedList);
      } catch (error) {
        if (!(error instanceof ViciLoadError)) throw error;
        planError = error.message;
      }
    }
    const targets = loadable && config.viciApi ? await loadTargets(db, http, config.viciApi, c.req.query("lists") === "refresh") : null;
    const chosenList = askedList || String(result.listId ?? "") || lastList;
    const campaigns = [...new Set((targets ?? []).map((list) => list.campaignId))];
    const chosenCampaign = (targets ?? []).find((list) => list.listId === chosenList)?.campaignId ?? "";
    const refused = load && load.refused > 0
      ? await many<{ business_name: string | null; vici_note: string | null }>(db, "SELECT l.business_name, b.vici_note FROM export_batch_leads b JOIN leads l ON l.id = b.lead_id WHERE b.batch_id = $1 AND b.vici_result = 'refused' ORDER BY l.id LIMIT 20", [batchId])
      : [];

    return render(
      c,
      <Page c={c} title={`Batch #${batch.id}: ${batch.name}`} active="exports" step="Step 5" crumb={`Export / #${batch.id}`} sub={`${count(leads.length)} lead(s) · created ${when(batch.created_at)}`}>
        {sorted ? (
          <div class={sorted.group === "other" ? "note warn" : "note ok"} data-group={sorted.group}>
            <b>{sorted.groupName}.</b>{" "}
            {sorted.group === "other"
              ? "The category of these leads belongs to none of the industries the team works. This batch is not sent for approval by itself: ask for approval here if you want it."
              : sorted.group === "brand"
                ? "Leads of franchise or corporate brands an admin approved on the Lead filters page."
                : `The ${sorted.groupName} leads of this export, for the VICIdial list you keep for them.`}
            {sorted.unknown > 0 ? ` ${count(sorted.unknown)} lead(s) have no category, so they were placed by their name or by what the scrape was looking for.` : ""}
            {sorted.siblings.length > 0 ? (
              <div class="small" style="margin-top:6px">
                Made with it:{" "}
                {sorted.siblings.map((other, index) => (
                  <>
                    {index > 0 ? ", " : ""}
                    <a href={`/exports/${other.batchId}`}>
                      #{other.batchId} {other.groupName}
                    </a>{" "}
                    ({count(other.leads)})
                  </>
                ))}
              </div>
            ) : null}
            <div class="small" style="margin-top:6px">
              Categories:{" "}
              {sorted.categories
                .slice(0, 12)
                .map((item) => `${item.category || "no category"} (${count(item.leads)})`)
                .join(", ")}
              {sorted.categories.length > 12 ? `, and ${count(sorted.categories.length - 12)} more` : ""}
            </div>
          </div>
        ) : null}
        {fit ? (
          <div class={fit.offTopic ? "note warn" : "note ok"}>
            <b>Category check.</b>{" "}
            {fit.offTopic ? (
              <>
                These {count(fit.moved)} lead(s) came from a {fit.label} scrape, but their Google category is not{" "}
                {fit.label} related, so they were kept out of the main file
                {fit.otherBatchId ? (
                  <>
                    {" "}
                    (<a href={`/exports/${fit.otherBatchId}`}>batch #{fit.otherBatchId}</a>)
                  </>
                ) : null}
                . This batch is not sent for approval by itself: ask for approval here if you want this file too.
              </>
            ) : fit.moved > 0 ? (
              <>
                All {count(fit.checked)} lead(s) checked here are {fit.label} related. {count(fit.moved)} that are not
                were put into <a href={`/exports/${fit.otherBatchId}`}>batch #{fit.otherBatchId}</a>.
              </>
            ) : (
              <>All {count(fit.checked)} lead(s) checked are {fit.label} related.</>
            )}
            {fit.unknown > 0 ? ` ${count(fit.unknown)} lead(s) have no category, so they could not be checked and were left in.` : ""}
            {fit.categories.length > 0 ? (
              <div class="small" style="margin-top:6px">
                Categories kept out:{" "}
                {fit.categories
                  .slice(0, 12)
                  .map((item) => `${item.category || "no category"} (${count(item.leads)})`)
                  .join(", ")}
                {fit.categories.length > 12 ? `, and ${count(fit.categories.length - 12)} more` : ""}
              </div>
            ) : null}
          </div>
        ) : null}
        <div class="card">
          <dl class="kv">
            <dt>Status</dt>
            <dd>
              <Chip value={batch.status} />
            </dd>
            <dt>Output</dt>
            <dd>
              {loaded
                ? `VICIdial list ${String(result.listId ?? "")} "${String(result.listName ?? "")}". The same leads can also be downloaded as a CSV file.`
                : "A VICIdial list, loaded by an admin after approval, or a CSV file download with the lead team's columns (searchString, GOOGLE_TITLE … PHONE_UNFORMATTED), then the email and owner that were found."}
            </dd>
            <dt>Going to</dt>
            <dd>{batch.target_ref ?? <span class="muted">not stated</span>}</dd>
            <dt>Approval</dt>
            <dd>
              {batch.status === "draft"
                ? "Not requested"
                : batch.status === "awaiting_approval"
                  ? `Requested by ${people?.requester ?? "someone"}, waiting for an admin`
                  : `Approved by ${people?.approver ?? "an admin"} on ${when(batch.approved_at)}`}
            </dd>
            <dt>Enrichment</dt>
            <dd>
              {enriched === leads.length && leads.length > 0
                ? `All ${count(leads.length)} lead(s) are enriched`
                : `${count(enriched)} of ${count(leads.length)} lead(s) are enriched. The rest go out with the scraped fields only.`}
            </dd>
            <dt>DNC scrub</dt>
            <dd>
              {check.dncNeverLoaded && viciDnc
                ? `${count(viciLooked)} of ${count(leads.length)} lead(s) were looked up live against the VICIdial do-not-call lists. No DNC file is loaded.`
                : check.dncNeverLoaded
                ? "NOT DONE. No DNC list is loaded."
                : batch.status === "done"
                  ? `Checked against ${count(Number(batch.result_json?.dncListsAtExport ?? 0))} list(s) when the file was first downloaded`
                  : `Checked just now against ${count(check.dncLists)} list(s)`}
            </dd>
          </dl>
        </div>

        {check.dncNeverLoaded && viciDnc && !viciCovered && batch.status !== "done" ? (
          <div class="note warn">
            <b>{count(leads.length - viciLooked)} lead(s) in this batch have not been looked up in VICIdial yet</b>, so they have not
            been checked against the do-not-call lists. Run the check on the <a href="/checks">Checks page</a> first.
          </div>
        ) : null}
        {check.dncNeverLoaded && !viciDnc && batch.status !== "done" ? (
          <div class="note warn">
            <b>This batch has not been scrubbed against any do-not-call list</b>
            {neverChecked > 0 ? ` (${count(neverChecked)} lead(s) with a phone number)` : ""}. <a href="/checks">Upload a DNC list</a>{" "}
            first unless that scrub is being done somewhere else.
          </div>
        ) : null}

        {check.ineligible.length > 0 ? (
          <div class="note err">
            <b>{count(check.ineligible.length)} lead(s) in this batch can no longer be exported.</b> The file cannot be
            downloaded until they are removed, and removing them means approval has to be asked for again.
            {editable ? (
              <form method="post" action={`/exports/${batch.id}/remove-ineligible`} style="margin-top:10px">
                <Csrf session={session} />
                <button class="danger" type="submit">
                  Remove these {count(check.ineligible.length)} lead(s)
                </button>
              </form>
            ) : null}
          </div>
        ) : null}

        {batch.status === "running" ? (
          <div class="card" style="display:grid;gap:8px">
            <strong>
              Loading into VICIdial list {String(result.listId ?? "")} "{String(result.listName ?? "")}"
            </strong>
            <span>
              <b>
                {count(sentSoFar)} of {count(leads.length)}
              </b>{" "}
              lead(s) sent · {count(load?.added ?? 0)} added · {count(load?.duplicate ?? 0)} already in VICIdial · {count(load?.refused ?? 0)} not taken
            </span>
            <div role="progressbar" aria-valuemin={0} aria-valuemax={leads.length} aria-valuenow={sentSoFar} style="height:8px;border-radius:999px;background:rgba(127,127,127,.2);overflow:hidden">
              <div style={`height:100%;border-radius:999px;background:var(--accent, #4F6BED);width:${Math.round((sentSoFar / Math.max(1, leads.length)) * 100)}%`} />
            </div>
            <span class="tiny muted">This page updates every 5 seconds. You can leave it; the load carries on.</span>
            <script dangerouslySetInnerHTML={{ __html: REFRESH_SCRIPT }} />
          </div>
        ) : null}
        {loaded && load ? (
          <div class="note">
            <b>
              Loaded into VICIdial list {String(result.listId ?? "")} "{String(result.listName ?? "")}"
            </b>{" "}
            on {when(String(result.loadedAt ?? ""))} by {String(result.loadedBy ?? "")}. {count(load.added)} lead(s) added
            {load.duplicate > 0 ? `, ${count(load.duplicate)} were already in VICIdial and were not added again (now marked "In VICIdial")` : ""}
            {load.refused > 0 ? `, ${count(load.refused)} were not taken by VICIdial (now marked rejected, with the reason)` : ""}.
            {refused.length > 0 ? (
              <ul style="margin:8px 0 0">
                {refused.map((row) => (
                  <li>
                    {row.business_name}: {row.vici_note}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
        {loaded && refill && refill.total > 0 && config.viciApi && can(session, "admin") ? (
          <div class="card" style="display:grid;gap:10px" data-vici-refill>
            <div style="display:grid;gap:2px">
              <h2 style="margin:0">Send the details to VICIdial again</h2>
              <span class="muted small" style="text-wrap:pretty">
                Writes the business name, website, category, rating, reviews and Google Maps link onto the {count(refill.total)} lead(s) this
                batch added to list {String(result.listId ?? "")}, found by their VICIdial lead ID. No lead is added or moved, so call
                history and dispositions stay. The list's custom fields are set to {"255"} characters first, so nothing is cut off.
              </span>
            </div>
            {refillBusy ? (
              <>
                <span>
                  <b>
                    {count(refill.updated + refill.failed)} of {count(refill.total)}
                  </b>{" "}
                  leads updated so far. This page updates every 5 seconds.
                </span>
                <script dangerouslySetInnerHTML={{ __html: REFRESH_SCRIPT }} />
              </>
            ) : (
              <>
                {refillLast?.finishedAt ? (
                  <span class="small">
                    Last sent {when(refillLast.finishedAt)} by {refillLast.by ?? ""}: {count(refill.updated)} of {count(refill.total)} lead(s) updated
                    {refill.failed > 0 ? `, ${count(refill.failed)} not updated` : ""}.
                    {refillLast.error ? <b> It stopped: {refillLast.error}</b> : null}
                  </span>
                ) : null}
                {refillFailed.length > 0 ? (
                  <ul class="small" style="margin:0">
                    {refillFailed.map((row) => (
                      <li>
                        {row.business_name} (VICIdial lead {row.vici_lead_id}): {row.vici_refill_note}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {refill.updated < refill.total ? (
                  <form method="post" action={`/exports/${batchId}/refill-vici`}>
                    <Csrf session={session} />
                    <button
                      class="primary"
                      type="submit"
                      onclick={`return confirm('Write the details onto ${count(refill.total - refill.updated)} lead(s) already in VICIdial list ${String(result.listId ?? "")}? No lead is added.')`}
                    >
                      Send the details again ({count(refill.total - refill.updated)})
                    </button>
                  </form>
                ) : null}
              </>
            )}
          </div>
        ) : null}
        {loadable && typeof result.lastError === "string" ? (
          <div class="note err">
            <b>The load into VICIdial stopped.</b> {result.lastError}
          </div>
        ) : null}
        {loadable ? (
          <div class="card" style="display:grid;gap:12px">
            <div style="display:grid;gap:2px">
              <h2 style="margin:0">Load into VICIdial</h2>
              <span class="muted small" style="text-wrap:pretty">
                Adds these {count(leads.length - sentSoFar)} lead(s) to a VICIdial list. VICIdial checks every number against the whole
                system first, so a number it already has is not added twice.
                {batch.status === "done"
                  ? " This batch's file was already downloaded. If someone also loaded that file into VICIdial by hand, those numbers show as already in VICIdial and are not added again."
                  : ""}
              </span>
            </div>
            {targets ? (
              <form method="get" action={`/exports/${batch.id}`} class="row">
                <label>
                  Campaign
                  <select id="vc">
                    <option value="">Choose a campaign</option>
                    {campaigns.map((id) => (
                      <option value={id} selected={id === chosenCampaign}>
                        {id} ({count(targets.filter((list) => list.campaignId === id).length)} lists)
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  List
                  <select id="vl" name="list" required>
                    <option value="">Choose a list</option>
                    {targets.map((list) => (
                      <option value={list.listId} data-c={list.campaignId} selected={list.listId === chosenList && Boolean(askedList)}>
                        {list.name} · {list.listId}
                        {list.active ? "" : " (inactive)"}
                      </option>
                    ))}
                  </select>
                </label>
                <div class="fit">
                  <button type="submit">Check this list</button>
                </div>
                <div class="fit">
                  <a class="btn" href={`/exports/${batch.id}?lists=refresh`} title="Reads the lists from VICIdial again, for a list made in the last few minutes.">
                    Refresh lists
                  </a>
                </div>
                <script dangerouslySetInnerHTML={{ __html: PICK_SCRIPT }} />
              </form>
            ) : null}
            <details open={!targets}>
              <summary class="muted small">{targets ? "List not shown? Type its ID" : "VICIdial did not give its lists just now. Type the list ID."}</summary>
              <form method="get" action={`/exports/${batch.id}`} class="row" style="margin-top:10px">
                <label>
                  VICIdial list ID
                  <input type="text" name="list" value={chosenList} inputmode="numeric" pattern="[0-9]{3,12}" required placeholder="e.g. 400003" />
                </label>
                <div class="fit">
                  <button type="submit">Check this list</button>
                </div>
              </form>
            </details>
            {planError ? <div class="note err">{planError}</div> : null}
            {plan ? (
              <div style="display:grid;gap:10px">
                <div class="note">
                  <b>
                    List {plan.listId} "{plan.listName}"
                  </b>
                  {plan.campaignId ? ` in campaign ${plan.campaignId}` : ", not in a campaign"}. Nothing has been sent yet.
                </div>
                <dl class="kv">
                  <dt>VICIdial's own fields</dt>
                  <dd>{plan.standard.map(([field, what]) => `${field} (${what})`).join(" · ")}</dd>
                  <dt>Custom fields filled</dt>
                  <dd>
                    {plan.filled.length > 0
                      ? plan.filled.map(([field, source]) => `${field} ← ${source}`).join(" · ")
                      : "None. This list has no custom field the app has a value for, so the business name and the Google details would not be stored."}
                  </dd>
                  <dt>Custom fields left empty</dt>
                  <dd>{plan.empty.length > 0 ? plan.empty.join(" · ") : "None"}</dd>
                  <dt>Custom fields added first</dt>
                  <dd>
                    {plan.missing.length > 0
                      ? `${plan.missing.map((field) => `${field.label} ← ${field.source}`).join(" · ")}. The list lacks these, so they are added to it before the first lead is sent. The API user needs VICIdial's "Custom Fields Modify" option for that.`
                      : "None needed: the list already has a field for every value the app sends."}
                  </dd>
                </dl>
                {config.externalWritesEnabled ? (
                  <form method="post" action={`/exports/${batch.id}/load-vici`} style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
                    <Csrf session={session} />
                    <input type="hidden" name="list" value={plan.listId} />
                    <button class="primary" type="submit" disabled={check.ineligible.length > 0}>
                      Load {count(leads.length - sentSoFar)} lead(s) into list {plan.listId}
                    </button>
                    <span class="muted small">This writes to the live dialer and cannot be undone from this app.</span>
                  </form>
                ) : (
                  <div class="note warn">
                    <b>Loading is switched off on the server.</b> Set EXTERNAL_WRITES_ENABLED=true in Railway to allow it. Until then,
                    download the CSV below.
                  </div>
                )}
              </div>
            ) : null}
          </div>
        ) : null}

        {reviewer && batch.status !== "running" ? (
          <div class="card">
            {batch.status === "draft" ? (
              <form method="post" action={`/exports/${batch.id}/request-approval`}>
                <Csrf session={session} />
                <div class="row">
                  <div>
                    <label for="note">Note for the approver</label>
                    <input id="note" type="text" name="note" />
                  </div>
                  <div class="fit">
                    <button class="primary" type="submit" disabled={check.ineligible.length > 0 || leads.length === 0}>
                      Ask for approval
                    </button>
                  </div>
                </div>
              </form>
            ) : batch.status === "awaiting_approval" ? (
              mayApprove ? (
                <form method="post" action={`/approvals/${approval!.id}/decide`} style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
                  <Csrf session={session} />
                  <input type="hidden" name="decision" value="approve" />
                  <button class="primary" type="submit" disabled={check.ineligible.length > 0}>
                    Approve this batch
                  </button>
                  <span class="muted small">
                    Approving lets the file with these {count(leads.length)} lead(s) be downloaded. To reject, <a href="/approvals">open Approvals</a>.
                  </span>
                </form>
              ) : (
                <p style="margin:0">
                  Waiting for an admin to decide. <a href="/approvals">Open approvals</a>
                </p>
              )
            ) : (
              <form method="post" action={`/exports/${batch.id}/download`}>
                <Csrf session={session} />
                <button class="primary" type="submit" disabled={check.ineligible.length > 0}>
                  {batch.status === "done" ? "Download the file again" : "Download CSV"}
                </button>
                <span class="muted small">
                  {" "}
                  {loaded && typeof result.exportedAt !== "string"
                    ? "A copy of what was sent to VICIdial."
                    : batch.status === "done"
                      ? `First downloaded ${when(String(batch.result_json?.exportedAt ?? ""))} by ${String(batch.result_json?.exportedBy ?? "")}.`
                      : "The first download marks every lead in the batch as exported."}
                </span>
              </form>
            )}
          </div>
        ) : null}

        <form method="post" action={`/exports/${batch.id}/remove`} class="card">
          <Csrf session={session} />
          <h2>Leads in this batch</h2>
          {editable && leads.length > 0 ? (
            <p class="muted small" style="margin-top:0">
              Every lead listed here is already in the file. The checkboxes are only for taking leads out of the batch.
            </p>
          ) : null}
          {leads.length > shown.length ? <p class="muted small">Showing the first {count(shown.length)}. The file holds all {count(leads.length)}.</p> : null}
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  {editable ? (
                    <th>
                      <input type="checkbox" id="all" aria-label="Select every lead, to remove from the batch" title="Select all" />
                    </th>
                  ) : null}
                  <th>Lead</th>
                  <th>Business</th>
                  <th>Phone</th>
                  <th>City</th>
                  <th>Source</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((lead) => (
                  <tr>
                    {editable ? (
                      <td>
                        <input type="checkbox" name="lead" value={String(lead.id)} aria-label={`Select lead ${lead.id}`} />
                      </td>
                    ) : null}
                    <td>
                      <a href={`/leads/${lead.id}`}>#{lead.id}</a>
                    </td>
                    <td>{lead.business_name}</td>
                    <td class="mono">{lead.phone_e164}</td>
                    <td>{[lead.city, lead.region].filter(Boolean).join(", ")}</td>
                    <td class="small">{lead.source_name}</td>
                    <td>{bad.has(lead.id) ? <span style="color:var(--bad)">{bad.get(lead.id)}</span> : <Chip value={lead.status} />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {editable && leads.length > 0 ? <script dangerouslySetInnerHTML={{ __html: SELECT_ALL_SCRIPT }} /> : null}
          {editable && leads.length > 0 ? (
            <p style="margin-bottom:0">
              <button class="danger" type="submit">
                Remove selected from batch
              </button>{" "}
              <span class="muted small">Removed leads stay approved and can go into a later batch. Any approval is reset.</span>
            </p>
          ) : null}
        </form>
      </Page>,
    );
  });

  app.post("/exports/:id/remove", async (c) => {
    const session = need(c, "reviewer");
    const batchId = idParam(c);
    const leadIds = list(c.get("form"), "lead").map(Number).filter((id) => Number.isInteger(id));
    const removed = await removeLeadsFromBatch(db, { user: session.user, batchId, leadIds });
    return ok(c, `/exports/${batchId}`, removed > 0 ? `${count(removed)} lead(s) removed. The batch is a draft again.` : "No leads were selected.");
  });

  app.post("/exports/:id/remove-ineligible", async (c) => {
    const session = need(c, "reviewer");
    const batchId = idParam(c);
    const removed = await removeLeadsFromBatch(db, { user: session.user, batchId, leadIds: "ineligible" });
    return ok(c, `/exports/${batchId}`, `${count(removed)} lead(s) removed. The batch is a draft again and needs approval.`);
  });

  app.post("/exports/:id/request-approval", async (c) => {
    const session = need(c, "reviewer");
    const batchId = idParam(c);
    const { approvalId } = await requestApproval(db, { user: session.user, subjectType: "export_batch", subjectId: batchId, note: str(c.get("form"), "note") });
    return confirmOrWait(c, { approvalId, fallback: `/exports/${batchId}`, waiting: "Approval requested. An admin has to approve before the file can be downloaded." });
  });

  app.post("/exports/:id/load-vici", async (c) => {
    const session = need(c, "admin");
    const batchId = idParam(c);
    const started = await startViciLoad(db, config, http, { user: session.user, batchId, listId: str(c.get("form"), "list") });
    return ok(
      c,
      `/exports/${batchId}`,
      `${started.fieldsAdded.length > 0 ? `Added ${started.fieldsAdded.length} custom field(s) to the list first (${started.fieldsAdded.join(", ")}). ` : ""}Loading ${count(started.leads)} lead(s) into VICIdial list ${started.plan.listId} "${started.plan.listName}" has started.`,
    );
  });

  // The repair tools for a VICIdial list, on a page of their own under More (asked for by Ericah
  // on 15 Dec 2026: the card sat on the Export page the whole time, for every list ever loaded).
  app.get("/vici-repair", async (c) => {
    const session = need(c, "admin");
    const refills = config.viciApi ? await refillLists(db) : [];
    const movedTo = new Map<string, { listId: string; n: number }[]>();
    for (const list of refills) movedTo.set(list.listId, await movedCounts(db, list.listId));
    return render(
      c,
      <Page
        c={c}
        title="VICIdial repair"
        active="vicirepair"
        crumb="VICIdial repair"
        sub="For a VICIdial list whose leads lost their details. Nothing here is part of a normal export; use it only when a list shows cut-off business names."
      >
        {!config.viciApi ? <div class="note warn">VICIdial is not connected, so nothing can be sent from here.</div> : null}
        {config.viciApi && refills.length === 0 ? <div class="card muted">This app has not loaded a batch into a VICIdial list yet.</div> : null}
        {refills.length > 0 ? (
          <div class="card flush" data-refill-lists>
            <div class="card-h">
              <div style="display:grid;gap:2px">
                <h2 style="margin:0">Send the details to VICIdial again, a whole list at once</h2>
                <span class="muted small" style="text-wrap:pretty">
                  For a list whose custom fields were cut to one letter. Every batch loaded into the list is done, one after the other: the
                  list's fields are set to 255 characters, then business name, website, category, rating, reviews and Google Maps link are
                  written onto the same leads. No lead is added or moved.
                </span>
                <span class="muted small" style="text-wrap:pretty" data-move-help>
                  When that does not repair a list: make a new, empty list in VICIdial, type its ID next to the old list and press Load into
                  that list. Every lead is added there as a new lead and read back, and the run stops at the first lead whose business name
                  is cut short. A lead already called stays in the old list with its history. The old list is not changed: turn it off or
                  delete it in VICIdial, so nobody is dialled twice.
                </span>
              </div>
            </div>
            <div class="scroll">
              <table>
                <thead>
                  <tr>
                    <th>VICIdial list</th>
                    <th>Leads this app added</th>
                    <th>Still to send</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {refills.map((list) => (
                    <tr>
                      <td style="white-space:normal;max-width:520px">
                        <strong>{list.listId}</strong> {list.listName}
                        {!viciListRefillRunning(list.listId) && list.stopped ? (
                          <div class="tiny" style="color:var(--bad, #b42318)" data-refill-stopped>
                            Stopped in <a href={`/exports/${list.stopped.batchId}`}>batch #{list.stopped.batchId}</a>: {list.stopped.error}
                          </div>
                        ) : null}
                        {!list.started && !viciListRefillRunning(list.listId) ? (
                          <div class="tiny muted" data-refill-not-asked>
                            Nothing has been sent again for this list, and nothing has to be: a list is repaired only when its leads show
                            one-letter business names in VICIdial.
                          </div>
                        ) : null}
                        {list.started && !viciListRefillRunning(list.listId) && !list.stopped && list.left > list.failed ? (
                          <div class="tiny muted" data-refill-cut>
                            {count(list.left - list.failed)} lead(s) were never reached. The run was cut off, most likely because the app restarted.
                            Press the button to carry on; leads already updated are skipped.
                          </div>
                        ) : null}
                        {list.started && list.left === 0 && !viciListRefillRunning(list.listId) ? (
                          <div class="tiny muted" data-refill-done>
                            Done: every lead this app added to this list has its details, or is in another list now.
                          </div>
                        ) : null}
                        {(movedTo.get(list.listId) ?? []).map((moved) => (
                          <div class="tiny muted" data-moved>
                            {count(moved.n)} lead(s) are in list {moved.listId} now, added there as new leads.
                          </div>
                        ))}
                        {list.failed > 0 ? (
                          <div class="tiny muted" data-refill-failed>
                            {count(list.failed)} lead(s) not done:{" "}
                            {list.reasons
                              .slice(0, 3)
                              .map((reason) => `${reason.note} (${count(reason.n)})`)
                              .join("; ")}
                          </div>
                        ) : null}
                      </td>
                      <td>{count(list.total)}</td>
                      <td>{list.started ? count(list.left) : <span class="muted">Not asked for</span>}</td>
                      <td class="num">
                        {viciListRefillRunning(list.listId) ? (
                          <span class="muted small">Sending now. Refresh to see how far it is.</span>
                        ) : (
                          <>
                          {list.left > 0 ? (
                          <form method="post" action="/exports/refill-list" style="display:inline">
                            <Csrf session={session} />
                            <input type="hidden" name="list" value={list.listId} />
                            <button
                              class="primary sm"
                              type="submit"
                              onclick={`return confirm('Write the details onto ${count(list.left)} lead(s) already in VICIdial list ${list.listId}, across ${count(list.batches.length)} batch(es)? No lead is added.')`}
                            >
                              Send again for all {count(list.batches.length)} batch(es)
                            </button>
                          </form>
                          ) : null}
                          <form method="post" action="/exports/move-list" style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px" data-move-list>
                            <Csrf session={session} />
                            <input type="hidden" name="list" value={list.listId} />
                            <input type="text" name="to" required pattern="[0-9]{3,12}" inputmode="numeric" placeholder="New list ID" aria-label={`New VICIdial list ID for the leads of list ${list.listId}`} style="width:110px" />
                            <button
                              class="sm"
                              type="submit"
                              onclick={`return confirm('Add the leads of list ${list.listId} to the list you typed, as new leads? A lead already called stays in list ${list.listId}. List ${list.listId} is not changed: turn it off or delete it in VICIdial so nobody is dialled twice.')`}
                            >
                              Load into that list
                            </button>
                          </form>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </Page>,
    );
  });

  // Updates the leads a loaded batch added to VICIdial, in place. An admin starts it; the batch
  // itself was approved before it was loaded, and nothing new leaves the app.
  app.post("/exports/refill-list", async (c) => {
    const session = need(c, "admin");
    const listId = str(c.get("form"), "list").trim();
    const started = await startViciRefillList(db, config, http, { user: session.user, listId });
    return ok(c, "/vici-repair", `Sending the details of ${count(started.leads)} lead(s) in ${count(started.batches)} batch(es) to VICIdial list ${listId} again, one batch after the other. No lead is added. Each batch's page shows how it went.`);
  });

  // Adds a list's leads to another list, as new leads. An admin starts it and names the list;
  // the batches were approved before they were loaded the first time.
  app.post("/exports/move-list", async (c) => {
    const session = need(c, "admin");
    const listId = str(c.get("form"), "list").trim();
    const started = await startViciMoveList(db, config, http, { user: session.user, fromListId: listId, toListId: str(c.get("form"), "to") });
    return ok(
      c,
      "/vici-repair",
      `Adding ${count(started.leads)} lead(s) from ${count(started.batches)} batch(es) to VICIdial list ${started.listId}, one after the other. Each is read back after it is added; it stops at the first one whose details are cut short. Leads already called stay in list ${listId}. Refresh to see how far it is.`,
    );
  });

  app.post("/exports/:id/refill-vici", async (c) => {
    const session = need(c, "admin");
    const batchId = idParam(c);
    const started = await startViciRefill(db, config, http, { user: session.user, batchId });
    return ok(c, `/exports/${batchId}`, `Sending the details of ${count(started.leads)} lead(s) to VICIdial list ${started.listId} again. ${count(started.widened.length)} custom field(s) were set to 255 characters first. No lead is added.`);
  });

  app.post("/exports/:id/download", async (c) => {
    const session = need(c, "reviewer");
    const { fileName, csv } = await downloadBatch(db, config, { user: session.user, batchId: idParam(c) });
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="${fileName}"`);
    c.header("Cache-Control", "no-store");
    // Plain UTF-8 with no byte-order mark: list loaders can trip over one in the first header.
    return c.body(csv);
  });
}
