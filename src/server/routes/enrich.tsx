import type { FetchLike } from "../../adapters/octoparse.js";
import { ApifyError, getEnrichmentRun, type EnrichRunState } from "../../adapters/apify.js";
import { ApprovalError, requestApproval } from "../../approvals.js";
import { createBatch, ExportError } from "../../exports.js";
import { approveEnrichRun, runExportStates } from "../../reviews.js";
import { sendForApproval } from "./exports.js";
import {
  cancelEnrichRun,
  collectEnrichRun,
  countEligible,
  createEnrichRun,
  EnrichError,
  eligibleByCategory,
  notPickedByScrape,
  setAsideRest,
  eligibleByImport,
  enrichRunSources,
  listEnrichRuns,
  monthSpend,
  perLeadMaxUsd,
  addOnsLine,
  startEnrichRun,
  usd,
} from "../../enrich.js";
import { many } from "../../db/db.js";
import { categoryState } from "../../pipeline/categoryColumn.js";
import { loadSettings } from "../../settings.js";
import { topicByKey, TOPICS } from "../../topics.js";
import { can, confirmOrWait, confirmPath, idParam, list, need, ok, str, withMessage, type App, type Deps } from "../http.js";
import { getViciState } from "../../viciCheck.js";
import { Chip, count, Csrf, Page, render, when } from "../views.js";

// A running run is checked again every 10 seconds while the page is open.
// While a run is going the page reloads itself to show its progress. Not while someone is
// working on it: a reload unticked every category box (15 Dec 2026: "whenever I tick they
// disappear"). So it waits while a category is ticked, or a field or a list is being used.
const REFRESH_SCRIPT = `(function(){
window.leRefreshing=true;
function busy(){var a=document.activeElement;
return !!document.querySelector('form[data-categories-of] input[name="category"]:checked')||!!(a&&/^(SELECT|TEXTAREA|INPUT)$/.test(a.tagName)&&a.type!=='checkbox');}
setInterval(function(){if(!busy())location.reload()},10000);
})();`;

// The box in the head of a scrape's category table ticks every category of that scrape, the small
// ones folded away under the table included (asked for by Ericah on 15 Dec 2026). The line under
// the table says what is ticked and what it can cost, so nothing is enriched unseen.
const TICK_ALL_SCRIPT = `(function(){
[].forEach.call(document.querySelectorAll('form[data-categories-of]'),function(form){
var all=form.querySelector('[data-all]');if(!all)return;
var small=form.querySelector('[data-small]'),out=form.querySelector('[data-ticked]'),per=Number(form.getAttribute('data-per-lead'))||0;
var away=form.querySelector('[data-aside-only]'),waiting=Number(form.getAttribute('data-waiting'))||0;
function list(q){return [].slice.call(form.querySelectorAll(q))}
function rows(){return list('input[name="category"]:not([data-small-item])')}
function smalls(){return list('input[data-small-item]')}
function show(){
var picked=rows().concat(smalls()).filter(function(b){return b.checked});
var leads=picked.reduce(function(s,b){return s+Number(b.getAttribute('data-n')||0)},0);
var total=rows().length+(small?1:0),on=rows().filter(function(b){return b.checked}).length+(small&&small.checked?1:0);
all.checked=total>0&&on===total;all.indeterminate=on>0&&on<total;
if(out)out.textContent=picked.length?'Ticked: '+picked.length+(picked.length===1?' category, ':' categories, ')+leads+' lead(s), at most $'+(leads*per).toFixed(2)+'.'+(window.leRefreshing?' A run is going: this page does not refresh itself while boxes are ticked, so the run\\'s progress above stands still until you press Enrich or untick them.':''):'Nothing is ticked yet.';
if(away){away.textContent=picked.length?'Send the '+(waiting-leads)+' unticked to Not eligible, enrich nothing':'Send all '+waiting+' to Not eligible, enrich nothing';away.disabled=waiting-leads<1}
}
all.addEventListener('change',function(){rows().forEach(function(b){b.checked=all.checked});if(small){small.checked=all.checked;smalls().forEach(function(b){b.checked=all.checked})}show()});
if(small)small.addEventListener('change',function(){smalls().forEach(function(b){b.checked=small.checked});show()});
form.addEventListener('change',show);show();
});
})();`;

// Each scrape's category table is folded to its heading, and the arrow in the heading opens it
// (asked for by Ericah on 22 Dec 2026: the tables took up the whole page). Which ones are open is
// kept for the browser tab, so the page's own reloads and a form sent from it do not fold them
// again. A link to #categories-<import> opens that one. With scripts off every table stays open:
// the folding style applies only once the first script has marked the page.
const FOLD_READY_SCRIPT = `document.documentElement.classList.add('le-js');`;
const FOLD_SCRIPT = `(function(){
var KEY='le.enrich.open',saved={};
try{saved=JSON.parse(sessionStorage.getItem(KEY)||'{}')||{}}catch(e){saved={}}
function keep(){try{sessionStorage.setItem(KEY,JSON.stringify(saved))}catch(e){}}
[].forEach.call(document.querySelectorAll('form[data-fold-of]'),function(form){
var id=form.getAttribute('data-fold-of'),btn=form.querySelector('[data-fold]');if(!btn)return;
function set(open){form.classList.toggle('open',open);btn.setAttribute('aria-expanded',open?'true':'false')}
var open=form.classList.contains('open');
if(location.hash==='#categories-'+id){open=true;saved[id]=1;keep()}
else if(Object.prototype.hasOwnProperty.call(saved,id))open=!!saved[id];
set(open);
btn.addEventListener('click',function(){var now=!form.classList.contains('open');set(now);saved[id]=now?1:0;keep()});
});
})();`;

// "Waiting, by scrape" shows its newest scrapes and keeps the rest behind a button (22 Dec 2026:
// with dozens of scrapes waiting the table ran down the whole page). The choice is kept for the
// browser tab, like the folded tables. With scripts off every row shows.
const SCRAPES_SHOWN = 10;
const CAP_SCRIPT = `(function(){
var t=document.querySelector('table[data-cap]'),b=document.querySelector('[data-cap-toggle]'),s=document.querySelector('[data-cap-says]');if(!t||!b)return;
var KEY='le.enrich.scrapes',n=t.getAttribute('data-cap'),total=t.getAttribute('data-total');
function set(all){t.classList.toggle('all',all);b.setAttribute('aria-expanded',all?'true':'false');
b.textContent=all?'Show only the newest '+n:'Show all '+total+' scrapes';
if(s)s.textContent=all?'All '+total+' scrapes with waiting leads':'The '+n+' newest of '+total+' scrapes with waiting leads'}
var all=t.classList.contains('all');try{if(sessionStorage.getItem(KEY)==='1')all=true}catch(e){}
set(all);
b.addEventListener('click',function(){var now=!t.classList.contains('all');set(now);try{sessionStorage.setItem(KEY,now?'1':'0')}catch(e){}});
})();`;

type Discarded = { lead_id: number; business_name: string | null; outcome: string; outcome_reason: string | null; returned_name: string | null; returned_address: string | null };

// Enrichment: a paid lookup on Apify of leads that passed the duplicate check. Asking is free;
// the run starts, and money is spent, only when an admin approves it.
// What the "No category in the file" box sends: an empty value would be dropped from the form.
const NO_CATEGORY = "__none__";

// Shown on a scrape whose leads have no category: which column of its file says what each is.
function CategoryPick({ state, runId, canChange }: { state: (NonNullable<Awaited<ReturnType<typeof categoryState>>> & { mostlyEmpty: boolean }) | undefined; runId: number; canChange: boolean }) {
  if (!state) return null;
  const other = state.choices.filter((item) => item.header !== state.current);
  const picker =
    canChange && other.length > 0 ? (
      <div class="row" style="align-items:flex-end">
        <label>
          Column that says what each business is
          <select name="category_column">
            <option value="">Pick a column</option>
            {other.map((item) => (
              <option value={item.header} selected={state.mostlyEmpty && item.header === state.suggested}>
                {item.header}: {item.samples.join(", ")}
              </option>
            ))}
          </select>
        </label>
        <div class="fit">
          <button class="btn" type="submit" formaction={`/imports/${runId}/category-column`} formnovalidate>
            Use this column
          </button>
        </div>
      </div>
    ) : null;
  if (!state.mostlyEmpty) {
    return (
      <details class="small" data-category-pick={String(runId)}>
        <summary style="cursor:pointer">The category is read from the "{state.current}" column, picked by hand.{picker ? " Wrong column?" : ""}</summary>
        {picker}
      </details>
    );
  }
  return (
    <div class="note warn" style="display:grid;gap:8px;margin:6px 0 0" data-category-pick={String(runId)}>
      <span>
        <b>The app does not know what kind of business these leads are.</b>{" "}
        {state.current ? `The column it reads the category from, "${state.current}", is empty for most of them.` : "No column of this file was read as the category."}{" "}
        {other.length === 0
          ? "The file has no other column to read it from."
          : state.suggested && state.suggested !== state.current
            ? `The "${state.suggested}" column looks like it. Use it and the categories are listed here to tick; nothing is spent.`
            : "None of its other columns looks like one. If you know which it is, pick it here. Otherwise Google's own category comes with enrichment, and the export is sorted by that."}
      </span>
      {picker}
    </div>
  );
}

export function registerEnrichRoutes(app: App, { db, config, fetchImpl }: Deps): void {
  const http: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));

  app.get("/enrich", async (c) => {
    const session = c.get("session");
    let failure: string | null = null;
    // Results are collected here, when someone looks: reading them costs nothing.
    for (const run of (await listEnrichRuns(db)).filter((item) => item.status === "running")) {
      try {
        await collectEnrichRun(db, config, http, run.id);
      } catch (error) {
        if (!(error instanceof ApifyError)) throw error;
        failure = error.message;
      }
    }
    const runs = await listEnrichRuns(db);
    // How far each running run is, asked from Apify now. Asking costs nothing.
    const progress = new Map<number, EnrichRunState>();
    for (const run of runs) {
      if (run.status !== "running" || !run.external_run_id || !config.apifyApiToken) continue;
      try {
        progress.set(run.id, await getEnrichmentRun(http, config.apifyApiToken, run.external_run_id));
      } catch (error) {
        if (!(error instanceof ApifyError)) throw error;
      }
    }
    const settings = await loadSettings(db);
    const spent = await monthSpend(db);
    const eligible = await countEligible(db, null);
    const imports = await eligibleByImport(db);
    // Each scrape's leads sorted by their scraped category, one table per scrape. A long table is
    // folded to the categories with a handful of leads or more; ?categories=<import> opens it.
    const categories = await eligibleByCategory(db);
    const FEW = 5;
    const openCategories = c.req.query("categories") ?? "";
    const categoryTables = imports
      .map((scrape) => {
        const all = categories.filter((item) => item.runId === scrape.id);
        const fold = all.length > 12 && openCategories !== "all" && openCategories !== String(scrape.id);
        const rows = fold ? all.filter((item) => item.n >= FEW) : all;
        // small: the categories folded away. They are on the page as hidden boxes, so "tick all" can tick them.
        return { scrape, rows, folded: all.length - rows.length, small: fold ? all.filter((item) => item.n < FEW) : [] };
      })
      .filter((table) => table.rows.length + table.folded > 0);
    // A scrape whose waiting leads mostly have no category cannot be picked from by category. Its
    // file may still hold one under another name, so a person can point at the column.
    // After that the choice stays changeable here, in case it was the wrong one.
    const categoryPicks = new Map<number, NonNullable<Awaited<ReturnType<typeof categoryState>>> & { mostlyEmpty: boolean }>();
    const pickedRuns = new Set((await many<{ id: number }>(db, "SELECT id FROM runs WHERE params_json->>'categoryPicked' = 'true'")).map((row) => row.id));
    for (const { scrape } of categoryTables) {
      const without = categories.find((item) => item.runId === scrape.id && !item.key)?.n ?? 0;
      const mostlyEmpty = without * 2 >= scrape.n;
      const state = mostlyEmpty || pickedRuns.has(scrape.id) ? await categoryState(db, scrape.id) : null;
      if (state) categoryPicks.set(scrape.id, { ...state, mostlyEmpty });
    }
    // For each scrape: how many of its rows were taken out when it was imported because an
    // earlier file already had the same business (asked on 7 Dec 2026: how to know two files
    // were checked against each other), and whether a delete of it is waiting for an admin.
    const dupes = new Map(
      (await many<{ run_id: number; n: number }>(db, "SELECT run_id, count(*)::int AS n FROM leads WHERE status = 'duplicate' GROUP BY run_id")).map((row) => [row.run_id, row.n]),
    );
    const setAside = await notPickedByScrape(db);
    const deleteAsked = new Map(
      (await many<{ subject_id: number; id: number }>(db, "SELECT subject_id, id FROM approvals WHERE subject_type = 'run' AND status = 'pending'")).map((row) => [row.subject_id, row.id]),
    );
    // Someone who confirms a request in the popup is not also asked by the browser first.
    const confirmHere = c.get("nav").confirmHere;
    // How many leads of each scrape are in an export batch. A delete leaves those where they are.
    const batchedOf = new Map(
      (
        await many<{ run_id: number; n: number }>(
          db,
          "SELECT l.run_id, count(*)::int AS n FROM leads l WHERE EXISTS (SELECT 1 FROM export_batch_leads b WHERE b.lead_id = l.id) GROUP BY l.run_id",
        )
      ).map((row) => [row.run_id, row.n]),
    );
    const running = runs.some((run) => run.status === "running");
    const vici = await getViciState(db, config);
    // The pending approval for each run, so an admin can approve right here.
    const pendingApprovals = await many<{ id: number; subject_id: number; requested_by: number }>(
      db,
      "SELECT id, subject_id, requested_by FROM approvals WHERE subject_type = 'enrich_run' AND status = 'pending'",
    );
    const perLead = perLeadMaxUsd(settings);
    // Which scrape each waiting lead and each run belongs to, so it is clear what is being paid for.
    const runSources = await enrichRunSources(db);
    // Where each finished run's leads stand on the way to Export.
    const toExport = await runExportStates(db, Boolean(config.viciApi));
    const chosenImport = Number(c.req.query("import")) || null;
    // "Only its fitness leads": an industry chosen from the table, carried into the form below.
    const chosenKind = topicByKey(c.req.query("kind"))?.key ?? null;
    const scrapeName = (name: string) => name.replace(/^Octoparse: /, "");
    const handsFree = settings.handsFree;
    const discarded = await many<Discarded>(
      db,
      `SELECT e.lead_id, l.business_name, e.outcome, e.outcome_reason, e.returned_name, e.returned_address
       FROM lead_enrichment e JOIN leads l ON l.id = e.lead_id WHERE e.outcome <> 'matched' ORDER BY e.enriched_at DESC, e.lead_id LIMIT 100`,
    );

    return render(
      c,
      <Page
        c={c}
        title="Enrich"
        active="enrich"
        step="Step 4"
        crumb="Enrich"
        sub={`Adds Google rating and review details${settings.enrichContacts ? ", a business email, Instagram and Facebook" : ""}${settings.enrichPeople ? ", and an owner or executive where one is found" : ""}. Only leads that passed the duplicate check are looked up.`}
      >
        <div class="note">
          Each lead is looked up on Google Maps by its place ID, through Apify
          {settings.enrichReviewsPerLead > 0 ? `, and its ${settings.enrichReviewsPerLead} newest reviews are read` : ""}. This costs
          money: up to {usd(perLead)} a lead, usually less. <span data-addons>{addOnsLine({ contacts: settings.enrichContacts, people: settings.enrichPeople })}.</span>{" "}
          {handsFree
            ? "Hands-free is on: runs start by themselves once VICIdial has been checked, and never go past the monthly limit."
            : "A run starts only after an admin approves it."}{" "}
          If the business that comes back is not the lead's own, by name and address, everything it returned is thrown away. A
          named person is kept only when they belong to the business's own website.
        </div>
        {failure ? <div class="note err">{failure}</div> : null}
        {vici.connected && vici.waiting > 0 ? (
          <div class="note warn">
            <b>{count(vici.waiting)} lead(s) have not been looked up in VICIdial yet.</b> Wait for that check to finish before
            starting a run, so no money is spent on a lead that is already in VICIdial. Progress is on the{" "}
            <a href="/checks">Checks page</a>.
          </div>
        ) : null}
        {!config.apifyApiToken ? (
          <div class="card" style="display:grid;gap:6px">
            <strong>Apify is not connected</strong>
            <span class="small">
              An admin of the server has to add the variable <code>APIFY_API_TOKEN</code> (in Railway, or in the local .env file) and
              restart. Until then no run can start and nothing is spent.
            </span>
          </div>
        ) : null}

        <div class="tiles">
          <div>
            <span>Waiting to be enriched</span>
            <strong>{count(eligible)}</strong>
          </div>
          <div>
            <span>Set aside this month</span>
            <strong>
              {usd(spent)} of {usd(settings.enrichMonthlyCapUsd)}
            </strong>
          </div>
          <div>
            <span>All of them would cost at most</span>
            <strong>{usd(eligible * perLead)}</strong>
          </div>
        </div>

        {imports.length > 0 ? <script dangerouslySetInnerHTML={{ __html: FOLD_READY_SCRIPT }} /> : null}
        {imports.length > 0 ? (
          <div class="card flush">
            <div class="card-h">
              <h2>Waiting, by scrape</h2>
              <span class="muted small">
                Which scrapes the {count(eligible)} waiting lead(s) came from, and what the category in the scraped file says each lead is.
                Each scrape is checked against its own industry. Pick a scrape to enrich all of it, or only the leads that fit.
              </span>
            </div>
            <div class="scroll">
              <table
                class={`tight capped${imports.findIndex((item) => item.id === chosenImport) >= SCRAPES_SHOWN ? " all" : ""}`}
                data-cap={String(SCRAPES_SHOWN)}
                data-total={String(imports.length)}
              >
                <thead>
                  <tr>
                    <th>Scrape</th>
                    <th title="The industry the scrape was looking for, read from its name. Mixed: the name says no single industry, so its leads are sorted by the industry each one belongs to.">Industry</th>
                    <th>Waiting</th>
                    <th title="Leads whose category in the scraped file (or, failing that, their name) says the scrape's industry. For a mixed scrape: leads that belong to any of the industries.">Fits</th>
                    <th title="Leads whose scraped category says something else: a hotel in a beauty scrape, a pet store in a vet scrape.">Does not fit</th>
                    <th title="The file gave these leads no category, so it cannot be told until enrichment reads one from Google.">No category</th>
                    <th>Would cost at most</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {imports.map((item, at) => (
                    <tr class={at >= SCRAPES_SHOWN ? "more" : ""} style={item.id === chosenImport ? "background:var(--primary-100)" : ""}>
                      <td>
                        <strong>{scrapeName(item.name)}</strong>{" "}
                        <a class="tiny" href={`/imports/${item.id}`} title={`Open import #${item.id}`} style="white-space:nowrap">
                          #{item.id}
                        </a>
                      </td>
                      <td>
                        {item.topic ? <span class="chip ok">{item.topic.name}</span> : <span class="chip">Mixed</span>}
                        {/* A mixed file's industries. A reviewer reads them from the "Only:" links of the row instead. */}
                        {!item.topic && item.mix.length > 0 && !(can(session, "reviewer") && item.mix.some((part) => part.n < item.n)) ? (
                          <div class="tiny muted">{item.mix.map((part) => `${count(part.n)} ${part.label}`).join(", ")}</div>
                        ) : null}
                      </td>
                      <td>{count(item.n)}</td>
                      <td data-kind="on">{count(item.kinds.on)}</td>
                      <td data-kind="off">{item.kinds.off > 0 ? <strong>{count(item.kinds.off)}</strong> : "0"}</td>
                      <td data-kind="unknown">{count(item.kinds.unknown)}</td>
                      <td style="white-space:nowrap">
                        {usd(item.n * perLead)}
                        {item.kinds.on > 0 && item.kinds.on < item.n ? (
                          <span class="tiny muted" title="What enriching only the leads that fit would cost at most">
                            {" "}
                            · {usd(item.kinds.on * perLead)} that fit
                          </span>
                        ) : null}
                      </td>
                      <td class="num">
                        {can(session, "reviewer") ? (
                          <div class={`acts${item.mix.filter((part) => part.n < item.n).length > 1 ? " many" : ""}`}>
                            <a href={`/enrich?import=${item.id}#new-run`} title="Enrich every waiting lead of this scrape">
                              {item.id === chosenImport && !chosenKind ? "Chosen below" : "Enrich all"}
                            </a>
                            {item.mix.some((part) => part.n < item.n) ? <span class="muted">Only:</span> : null}
                            {item.mix
                              .filter((part) => part.n < item.n)
                              .map((part) => (
                                <a href={`/enrich?import=${item.id}&kind=${part.key}#new-run`} title={`Enrich only this scrape's ${count(part.n)} ${part.label} leads`}>
                                  {item.id === chosenImport && chosenKind === part.key ? "Chosen below" : `${count(part.n)} ${part.label}`}
                                </a>
                              ))}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {imports.length > SCRAPES_SHOWN ? (
              <div class="pager cap-foot">
                <span data-cap-says>
                  The {SCRAPES_SHOWN} newest of {count(imports.length)} scrapes with waiting leads
                </span>
                <button class="sm" type="button" data-cap-toggle aria-expanded="false">
                  Show all {count(imports.length)} scrapes
                </button>
              </div>
            ) : null}
            {imports.length > SCRAPES_SHOWN ? <script dangerouslySetInnerHTML={{ __html: CAP_SCRIPT }} /> : null}
          </div>
        ) : null}

        {categoryTables.map(({ scrape, rows: shownCategories, folded: foldedCategories, small: smallCategories }) => {
          // Folded to its heading unless it is the only table, or the one "Show them all" asked for.
          const open = categoryTables.length === 1 || openCategories === "all" || openCategories === String(scrape.id);
          return (
          <form
            id={`categories-${scrape.id}`}
            method="post"
            action="/enrich"
            class={`card flush fold${open ? " open" : ""}`}
            data-categories-of={String(scrape.id)}
            data-fold-of={String(scrape.id)}
            data-per-lead={String(perLead)}
            data-waiting={String(scrape.n)}
          >
            <Csrf session={session} />
            <input type="hidden" name="from" value="categories" />
            <input type="hidden" name="import_id" value={String(scrape.id)} />
            <div class="card-h fold-h">
                <h2 style="margin:0">
                  <button
                    class="fold-toggle"
                    type="button"
                    data-fold
                    aria-expanded={open ? "true" : "false"}
                    aria-controls={`categories-body-${scrape.id}`}
                    title="Show or hide the categories of this scrape"
                  >
                    <span class="chev-box" aria-hidden="true">
                      <span class="chev"></span>
                    </span>
                    Categories in {scrapeName(scrape.name)}
                  </button>
                </h2>
                {deleteAsked.has(scrape.id) ? (
                  <a class="small" href={confirmHere ? confirmPath("/enrich", deleteAsked.get(scrape.id)!) : "/approvals"} style="font-weight:600">
                    {confirmHere ? "Delete requested: decide it now" : "Delete requested"}
                  </a>
                ) : can(session, "reviewer") ? (
                  <button
                    class="danger sm"
                    type="submit"
                    formaction={`/imports/${scrape.id}/request-delete`}
                    formnovalidate
                    onclick={
                      confirmHere
                        ? undefined
                        : (batchedOf.get(scrape.id) ?? 0) > 0
                        ? `return confirm('Ask to delete what is left of this scrape? Its ${count(batchedOf.get(scrape.id)!)} lead(s) already in an export batch stay; every other lead of it is deleted. An admin has to approve it, and it cannot be undone.')`
                        : "return confirm('Ask to delete this whole scrape and all of its leads? An admin has to approve it, and it cannot be undone.')"
                    }
                  >
                    Delete this scrape
                  </button>
                ) : null}
                <span class="muted small fold-sum">
                  {count(scrape.n)} waiting · at most {usd(scrape.n * perLead)}
                </span>
            </div>
            <div class="fold-body" id={`categories-body-${scrape.id}`}>
            <div class="card-h" style="padding-top:0">
              <span class="muted small">
                The {count(scrape.n)} waiting lead(s) of this scrape only (import #{scrape.id}), by the category in its file. Tick the
                categories to enrich; the run is made of this scrape's leads and no other's.{" "}
                {(dupes.get(scrape.id) ?? 0) > 0
                  ? `${count(dupes.get(scrape.id)!)} row(s) of this file were duplicates, of an earlier file or within this one, and were taken out when it was imported, so they are not here.`
                  : "None of this file's rows was a duplicate of an earlier file when it was imported."}
              </span>
              {(setAside.get(scrape.id) ?? 0) > 0 ? (
                <div class="small" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap" data-set-aside={String(scrape.id)}>
                  <span>
                    <b>{count(setAside.get(scrape.id)!)} lead(s) of this scrape are in Not eligible</b> because their category was left unticked.
                  </span>
                  {can(session, "reviewer") ? (
                    <button class="sm" type="submit" formaction="/not-eligible/put-back" formnovalidate>
                      Put them back
                    </button>
                  ) : null}
                  <a href={`/not-eligible?why=unpicked&run=${scrape.id}`}>See them</a>
                  {can(session, "reviewer") ? (
                    <button
                      class="sm"
                      type="submit"
                      formaction="/enrich/set-aside-rest"
                      formnovalidate
                      title="Sends the leads still waiting in this scrape to Not eligible too, so this table leaves the page. Put them back undoes it."
                    >
                      Send the {count(scrape.n)} still waiting there too
                    </button>
                  ) : null}
                </div>
              ) : null}
              <CategoryPick state={categoryPicks.get(scrape.id)} runId={scrape.id} canChange={can(session, "reviewer")} />
            </div>
            <div class="scroll">
              <table>
                <thead>
                  <tr>
                    {can(session, "reviewer") ? (
                      <th>
                        <input type="checkbox" data-all title="Tick every category of this scrape" aria-label={`Tick every category of ${scrapeName(scrape.name)}`} />
                      </th>
                    ) : null}
                    <th>Category in the file</th>
                    <th title="The industry this category belongs to. Other: none of the industries the app knows. A lead's name can still rescue it in a one-industry run.">Industry</th>
                    <th>Waiting</th>
                    <th>Would cost at most</th>
                  </tr>
                </thead>
                <tbody>
                  {shownCategories.map((item) => (
                    <tr data-category={item.key}>
                      {can(session, "reviewer") ? (
                        <td>
                          <input type="checkbox" name="category" value={item.key || NO_CATEGORY} data-n={String(item.n)} aria-label={`Enrich ${item.label || "the leads with no category"}`} />
                        </td>
                      ) : null}
                      <td>{item.key ? <strong>{item.label}</strong> : <span class="muted">No category in the file</span>}</td>
                      <td>{item.industry ? <span class="chip ok">{item.industry}</span> : item.kind === "off" ? <span class="chip">Other</span> : <span class="chip">Unknown</span>}</td>
                      <td>{count(item.n)}</td>
                      <td>{usd(item.n * perLead)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {foldedCategories > 0 ? (
              <div class="pad small muted" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                {can(session, "reviewer") ? (
                  <>
                    <input
                      type="checkbox"
                      data-small
                      id={`small-${scrape.id}`}
                      aria-label={`Tick the ${foldedCategories} categories with fewer than ${FEW} leads each`}
                    />
                    {smallCategories.map((item) => (
                      <input type="checkbox" name="category" value={item.key || NO_CATEGORY} data-small-item data-n={String(item.n)} hidden tabindex={-1} aria-hidden="true" />
                    ))}
                  </>
                ) : null}
                <label for={`small-${scrape.id}`}>
                  {count(foldedCategories)} more categor{foldedCategories === 1 ? "y" : "ies"} with fewer than {FEW} leads each (
                  {count(smallCategories.reduce((sum, item) => sum + item.n, 0))} leads).
                </label>
                <a href={`/enrich?categories=${scrape.id}#categories-${scrape.id}`}>Show them all</a>
              </div>
            ) : null}
            {can(session, "reviewer") ? <div class="pad small" data-ticked aria-live="polite" style="padding-top:0"></div> : null}
            {can(session, "reviewer") ? (
              <div class="card-f">
                <label class="fill small" style="display:flex;gap:8px;align-items:center">
                  <input type="checkbox" name="aside" value="1" checked />
                  <span>Send the unticked categories of this scrape to Not eligible</span>
                </label>
                <button
                  type="submit"
                  formaction="/enrich/set-aside-unticked"
                  formnovalidate
                  data-aside-only
                  title="Sends this scrape's waiting leads in the unticked categories to Not eligible and enriches nothing, so nothing is spent. The ticked categories stay waiting. With nothing ticked, every waiting lead of this scrape goes. Put them back undoes it."
                >
                  Send the unticked to Not eligible, enrich nothing
                </button>
                <button class="primary lift" type="submit">
                  Enrich the ticked categories
                </button>
              </div>
            ) : null}
            </div>
          </form>
          );
        })}

        {can(session, "reviewer") && eligible > 0 ? (
          <form id="new-run" method="post" action="/enrich" class="card flush">
            <Csrf session={session} />
            <div class="pad" style="display:grid;gap:14px">
              <div style="display:grid;gap:2px">
                <h2 style="margin:0">New enrichment run</h2>
                <span class="muted small">
                  Duplicates, invalid rows, DNC numbers and leads already in VICIdial or Close are never included. A lead is enriched once.
                </span>
              </div>
              <div class="row">
                <label>
                  Which leads
                  <select id="import" name="import_id">
                    <option value="">All {count(eligible)} waiting leads</option>
                    {imports.map((item) => (
                      <option value={String(item.id)} selected={item.id === chosenImport}>
                        {scrapeName(item.name)}
                        {item.topic ? ` · ${item.topic.label}` : ""} · import #{item.id} ({count(item.n)}
                        {item.kinds.on < item.n && item.mix.length > 0 ? `, ${item.mix.map((part) => `${count(part.n)} ${part.label}`).join(", ")} by category` : ""})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Which of them
                  <select id="kind" name="kind">
                    <option value="">All of them</option>
                    {TOPICS.map((topic) => (
                      <option value={topic.key} selected={chosenKind === topic.key}>
                        Only the {topic.label} leads, by the category in the scraped file
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Only the first (leave empty for all)
                  <input id="limit" type="number" name="limit" min="1" max="5000" step="1" placeholder="e.g. 20 for a test" />
                </label>
              </div>
            </div>
            <div class="card-f">
              <span class="fill muted small">
                {handsFree ? "Hands-free is on, so the run starts right away, within the monthly limit." : "Asking costs nothing. The cost limit is shown to the admin who approves."}
              </span>
              <button class="primary lift" type="submit">
                {handsFree ? "Start the run" : "Ask for approval"}
              </button>
            </div>
          </form>
        ) : null}

        <div class="card flush">
          <div class="card-h">
            <h2>Runs</h2>
            {running ? <span class="muted small">A run is in progress. This page updates every 10 seconds.</span> : null}
          </div>
          {running ? <script dangerouslySetInnerHTML={{ __html: REFRESH_SCRIPT }} /> : null}
          {categoryTables.length > 0 && can(session, "reviewer") ? <script dangerouslySetInnerHTML={{ __html: TICK_ALL_SCRIPT }} /> : null}
          {categoryTables.length > 0 ? <script dangerouslySetInnerHTML={{ __html: FOLD_SCRIPT }} /> : null}
          {runs.length === 0 ? (
            <div class="empty">No enrichment runs yet.</div>
          ) : (
            <div class="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Run</th>
                    <th>Status</th>
                    <th>Leads</th>
                    <th>Cost</th>
                    <th>Result</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((run) => {
                    const sum = run.summary_json;
                    const live = progress.get(run.id);
                    const approval = run.status === "awaiting_approval" ? pendingApprovals.find((item) => item.subject_id === run.id) : undefined;
                    // With two-person approval on, the person who asked cannot approve.
                    const out = run.status === "done" ? toExport.get(run.id) : undefined;
                    const sendable = out ? out.toApprove + out.ready : 0;
                    const mayApprove = Boolean(approval) && can(session, "admin") && !(config.requireSecondApprover && approval!.requested_by === session.user.id);
                    return (
                      <tr>
                        <td>
                          <strong>#{run.id}</strong>
                          <div class="tiny muted">
                            {when(run.created_at)} {run.auto ? "· started automatically" : `by ${run.requester}`}
                          </div>
                          {runSources.get(run.id) ? (
                            <div
                              class="tiny clip"
                              style="max-width:260px"
                              title={runSources
                                .get(run.id)!
                                .map((from) => `${scrapeName(from.name)} (${count(from.leads)})`)
                                .join(", ")}
                            >
                              {scrapeName(runSources.get(run.id)![0]!.name)}
                              {runSources.get(run.id)!.length > 1 ? `, and ${count(runSources.get(run.id)!.length - 1)} more` : ""}
                            </div>
                          ) : null}
                        </td>
                        <td>
                          <Chip value={run.status} label={run.status === "approved" ? "Approved, not started" : run.status === "done" ? "Done" : undefined} />
                        </td>
                        <td>{count(run.lead_count)}</td>
                        <td>
                          {run.actual_cost_usd !== null ? usd(run.actual_cost_usd) : live && live.costUsd !== null ? `${usd(live.costUsd)} so far` : <span class="muted">—</span>}
                          <div class="tiny muted">limit {usd(run.max_cost_usd)}</div>
                        </td>
                        <td class="small">
                          {sum ? (
                            <>
                              {/* Short on purpose (asked for on 7 Dec 2026): zero counts are left out, and the longer wording is in the tooltips. */}
                              <span title="Enriched: Google returned the lead's own business. Wrong business: a different one came back, so nothing from it was kept. Not found: Google returned nothing.">
                                {[
                                  `${count(sum.matched)} enriched`,
                                  sum.mismatch ? `${count(sum.mismatch)} wrong business` : "",
                                  sum.notFound ? `${count(sum.notFound)} not found` : "",
                                  sum.notReached ? `${count(sum.notReached)} not reached` : "",
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </span>
                              <div
                                class="tiny muted"
                                title={`Leads with a business email, with Instagram or Facebook links, and with a named owner or executive.${sum.contactsDiscarded ? ` ${count(sum.contactsDiscarded)} contact(s) from another company were not kept.` : ""}`}
                              >
                                {[
                                  `Email ${count(sum.withEmail)}`,
                                  `Social ${count(sum.withSocial)}`,
                                  `Contact ${count(sum.withContact)}`,
                                  sum.closed ? `Closed ${count(sum.closed)}` : "",
                                  sum.withReviews ? `Reviews read ${count(sum.withReviews)}` : "",
                                ]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                            </>
                          ) : run.status === "running" && live && live.places !== null ? (
                            <div style="display:grid;gap:6px;min-width:240px">
                              <span>
                                <b>
                                  {count(Math.min(live.places, run.lead_count))} of {count(run.lead_count)}
                                </b>{" "}
                                businesses looked up
                                {run.reviews_per_lead > 0 && live.reviews !== null ? ` · ${count(live.reviews)} reviews read` : ""}
                              </span>
                              <div
                                role="progressbar"
                                aria-valuemin={0}
                                aria-valuemax={run.lead_count}
                                aria-valuenow={Math.min(live.places, run.lead_count)}
                                style="height:8px;border-radius:999px;background:rgba(127,127,127,.2);overflow:hidden"
                              >
                                <div style={`height:100%;border-radius:999px;background:var(--primary);width:${Math.round((Math.min(live.places, run.lead_count) / Math.max(1, run.lead_count)) * 100)}%`} />
                              </div>
                              <span class="tiny muted">Started {run.started_at ? when(run.started_at) : ""}. Results are saved when the run ends.</span>
                            </div>
                          ) : run.status === "running" ? (
                            "Apify is working on it"
                          ) : run.status === "awaiting_approval" ? (
                            mayApprove ? (
                              `Approving starts the run and can spend up to ${usd(run.max_cost_usd)}`
                            ) : (
                              <a href="/approvals">Waiting for an admin</a>
                            )
                          ) : (
                            <span class="muted">—</span>
                          )}
                          {run.error ? (
                            <div class="tiny" style="color:var(--bad, #b42318);max-width:420px;white-space:normal" title={run.error}>
                              {run.error.length > 110 ? `${run.error.slice(0, 110)}…` : run.error}
                            </div>
                          ) : null}
                        </td>
                        <td class="num">
                          {mayApprove ? (
                            <form method="post" action={`/approvals/${approval!.id}/decide`} style="display:inline">
                              <Csrf session={session} />
                              <input type="hidden" name="decision" value="approve" />
                              <button class="primary sm" type="submit">
                                Approve and start
                              </button>
                            </form>
                          ) : null}
                          {can(session, "admin") && run.status === "approved" ? (
                            <form method="post" action={`/enrich/${run.id}/start`} style="display:inline">
                              <Csrf session={session} />
                              <button class="primary sm" type="submit">
                                Start the run
                              </button>
                            </form>
                          ) : null}
                          {out && sendable > 0 && can(session, "reviewer") ? (
                            <form method="post" action={`/enrich/${run.id}/to-export`} style="display:inline" data-to-export={run.id}>
                              <Csrf session={session} />
                              <button
                                class="primary sm"
                                type="submit"
                                title={`Approves the ${count(sendable)} enriched lead(s) of this run and puts them into an export batch. A business Google lists as permanently closed is rejected instead. Nothing goes to VICIdial until an admin approves the batch on the Export page.`}
                                onclick={`return confirm('Approve ${count(sendable)} lead(s) of run #${run.id} and put them into an export batch? The batch still waits for an admin on the Export page.')`}
                              >
                                {out.toApprove > 0 ? `Approve ${count(sendable)} for export` : `Send ${count(sendable)} to export`}
                              </button>
                            </form>
                          ) : null}
                          {out && out.batches.length > 0 ? (
                            <div class="tiny" style="white-space:nowrap">
                              In export{" "}
                              {out.batches.map((id, index) => (
                                <>
                                  {index > 0 ? ", " : ""}
                                  <a href={`/exports/${id}`}>batch #{id}</a>
                                </>
                              ))}
                            </div>
                          ) : null}
                          {out && out.unchecked > 0 ? (
                            <div class="tiny muted" style="white-space:nowrap" title="VICIdial has not been asked about these leads yet, so they are not approved: one of them could already be in the dialer. Look them up on the Checks page; they can be approved here afterwards.">
                              <a href="/checks">{count(out.unchecked)} wait for the VICIdial lookup</a>
                            </div>
                          ) : null}
                          {can(session, "reviewer") && (run.status === "approved" || run.status === "awaiting_approval") ? (
                            <form method="post" action={`/enrich/${run.id}/cancel`} style="display:inline;margin-left:8px">
                              <Csrf session={session} />
                              <button class="sm" type="submit">
                                Cancel
                              </button>
                            </form>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {runs.some((run) => run.status === "done") ? (
          <div class="card" style="display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap">
            <div style="display:grid;gap:2px">
              <strong>Next: step 5, Export</strong>
              <span class="muted small" style="text-wrap:pretty">
                {handsFree
                  ? "Enriched leads are approved and put into a batch automatically, within a minute. An admin approves the batch on the Export page and downloads the file."
                  : settings.autoApprove
                    ? "Enriched leads are approved automatically, within a minute; there is no review step. Make the batch on the Export page; once an admin approves it, the file can be downloaded."
                    : "Approve a finished run with its button in the Runs table above: its leads go into an export batch of their own. An admin approves the batch on the Export page."}
              </span>
            </div>
            <a class="btn primary" href="/exports">
              Go to Export
            </a>
          </div>
        ) : null}
        {discarded.length > 0 ? (
          <div class="card flush">
            <div class="card-h">
              <h2>Not enriched</h2>
              <span class="muted small">The latest {count(discarded.length)} leads where nothing was kept. The leads themselves stay as they were.</span>
            </div>
            <div class="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Lead</th>
                    <th>What came back</th>
                    <th>Why</th>
                  </tr>
                </thead>
                <tbody>
                  {discarded.map((row) => (
                    <tr>
                      <td>
                        <a href={`/leads/${row.lead_id}`}>{row.business_name ?? `Lead #${row.lead_id}`}</a>
                      </td>
                      <td class="small">{row.returned_name ? `${row.returned_name}${row.returned_address ? `, ${row.returned_address}` : ""}` : "—"}</td>
                      <td class="small">{row.outcome_reason}</td>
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

  app.post("/enrich", async (c) => {
    const session = need(c, "reviewer");
    const form = c.get("form");
    const importId = Number(str(form, "import_id")) || null;
    const limit = Number(str(form, "limit")) || null;
    const kind = str(form, "kind").trim() || null;
    // From a scrape's "Categories in ..." table: the ticked categories of that scrape (import_id). An
    // unticked table sends no category at all, so the table names itself and is never read as
    // "every waiting lead".
    const fromCategories = str(form, "from") === "categories";
    const categories = fromCategories ? list(form, "category").map((key) => (key === NO_CATEGORY ? "" : key)) : null;
    if (categories && categories.length === 0) return ok(c, "/enrich", "Tick at least one category to enrich.");
    const setAsideOthers = fromCategories && str(form, "aside") === "1";
    const aside = (n: number) => (n > 0 ? ` ${count(n)} lead(s) in the unticked categories of the same scrape went to Not eligible.` : "");
    // Hands-free: no per-run approval. The run is made within the monthly limit and started now.
    if ((await loadSettings(db)).handsFree) {
      const run = await createEnrichRun(db, { user: session.user, importId, limit, kind, categories, setAsideOthers, auto: true });
      try {
        await startEnrichRun(db, config, http, { user: session.user, runId: run.runId });
      } catch (error) {
        if (!(error instanceof ApifyError) && !(error instanceof EnrichError)) throw error;
        return ok(c, "/enrich", `The run for ${count(run.leads)} lead(s) was made but did not start: ${error.message} Nothing was spent. Use "Start the run" to try again.${aside(run.setAside)}`);
      }
      return ok(c, "/enrich", `Enrichment of ${count(run.leads)} lead(s) has started. It can cost up to ${usd(run.maxCostUsd)}.${aside(run.setAside)}`);
    }
    const made = await db.tx(async (tx) => {
      const run = await createEnrichRun(tx, { user: session.user, importId, limit, kind, categories, setAsideOthers });
      const { approvalId } = await requestApproval(tx, { user: session.user, subjectType: "enrich_run", subjectId: run.runId });
      return { ...run, approvalId };
    });
    return confirmOrWait(c, {
      approvalId: made.approvalId,
      fallback: "/enrich",
      waiting: `Asked for approval to enrich ${count(made.leads)} lead(s), up to ${usd(made.maxCostUsd)}. Nothing is spent until an admin approves it.`,
      also: aside(made.setAside),
    });
  });

  // The other button under a scrape's category table: the unticked categories go to Not eligible
  // and nothing is enriched. With nothing ticked that is every waiting lead of the scrape.
  app.post("/enrich/set-aside-unticked", async (c) => {
    const session = need(c, "reviewer");
    const form = c.get("form");
    const runId = Number(str(form, "import_id")) || 0;
    const keep = list(form, "category").map((key) => (key === NO_CATEGORY ? "" : key));
    const n = runId ? await setAsideRest(db, { user: session.user, runId, keep }) : 0;
    const undo = `"Put them back" on the Not eligible page undoes it.`;
    return ok(
      c,
      "/enrich",
      n === 0
        ? keep.length > 0
          ? "Every lead still waiting in that scrape is in a ticked category, so nothing changed."
          : "No lead of that scrape was still waiting, so nothing changed."
        : keep.length > 0
          ? `${count(n)} lead(s) in the unticked categories of that scrape went to Not eligible. Nothing was enriched; the ticked categories still wait. ${undo}`
          : `All ${count(n)} waiting lead(s) of that scrape went to Not eligible. Nothing was enriched. ${undo}`,
    );
  });

  app.post("/enrich/set-aside-rest", async (c) => {
    const session = need(c, "reviewer");
    const runId = Number(str(c.get("form"), "import_id")) || 0;
    const n = runId ? await setAsideRest(db, { user: session.user, runId }) : 0;
    return ok(c, "/enrich", n > 0 ? `${count(n)} lead(s) still waiting in that scrape went to Not eligible. "Put them back" on the Not eligible page undoes it.` : "No lead of that scrape was still waiting, so nothing changed.");
  });

  // Approving a finished run from this page, with no stop at Review (asked for on 8 Dec 2026): its
  // enriched leads are approved and put into a batch, which is sent to an admin as usual.
  app.post("/enrich/:id/to-export", async (c) => {
    const session = need(c, "reviewer");
    const runId = idParam(c);
    const settings = await loadSettings(db);
    const done = await approveEnrichRun(db, { user: session.user, runId, minReviews: settings.enrichMinReviews, needVici: Boolean(config.viciApi) });
    const left =
      (done.closed > 0 ? ` ${count(done.closed)} permanently closed business(es) were rejected.` : "") +
      (done.few > 0 ? ` ${count(done.few)} with fewer than ${settings.enrichMinReviews} Google reviews were rejected.` : "");
    const from = (await enrichRunSources(db)).get(runId) ?? [];
    const scrape = from[0] ? from[0].name.replace(/^Octoparse: /, "") + (from.length > 1 ? ` and ${count(from.length - 1)} more` : "") : "Enrichment";
    let batch: Awaited<ReturnType<typeof createBatch>>;
    try {
      batch = await createBatch(db, { user: session.user, name: `${scrape} (enrichment #${runId})`, targetRef: null, runId: null, enrichRunId: runId });
    } catch (error) {
      if (!(error instanceof ExportError)) throw error;
      return ok(c, "/enrich", `No lead of run #${runId} was left to put into a batch.${left}`);
    }
    const asked = await sendForApproval(db, session.user, batch.batches, `Approved from the Enrich page (run #${runId}).`);
    const text = `${count(done.approved)} lead(s) approved. ${asked.text}${left}`;
    return asked.sent > 0 ? ok(c, batch.batches.length > 1 ? "/exports" : `/exports/${batch.batchId}`, text) : c.redirect(withMessage(`/exports/${batch.batchId}`, "err", text), 303);
  });

  // For a run that was approved but could not be started (Apify was unreachable, for example).
  app.post("/enrich/:id/start", async (c) => {
    const session = need(c, "admin");
    await startEnrichRun(db, config, http, { user: session.user, runId: idParam(c) });
    return ok(c, "/enrich", "The enrichment run has started.");
  });

  app.post("/enrich/:id/cancel", async (c) => {
    const session = need(c, "reviewer");
    await cancelEnrichRun(db, { user: session.user, runId: idParam(c) });
    return ok(c, "/enrich", "Run cancelled. Nothing was spent, and its leads can go into another run.");
  });
}
