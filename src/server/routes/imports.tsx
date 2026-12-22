import { HTTPException } from "hono/http-exception";
import { requestApproval } from "../../approvals.js";
import { many, one } from "../../db/db.js";
import { startViciCheck } from "../../viciCheck.js";
import { describeRunDelete, nothingToDelete } from "../../deletes.js";
import { autoImport, createImport, getSuggestedMapping, ImportError, KEY_LABEL, processImport, rematchImport, type AutoNote, type RunSummary, type Searches } from "../../pipeline/importRun.js";
import { setCategoryColumn } from "../../pipeline/categoryColumn.js";
import { getKnownState } from "../../pipeline/known.js";
import { FIELD_LABELS, HOW_LABEL, LEAD_FIELDS, type ColumnMapping } from "../../pipeline/mapping.js";
import { loadSettings } from "../../settings.js";
import { can, confirmOrWait, confirmPath, file, idParam, need, ok, readUpload, str, type App, type Ctx, type Deps } from "../http.js";
import { Chip, count, Csrf, Page, render, when } from "../views.js";

type RunRow = {
  id: number;
  source: string;
  file_name: string | null;
  status: string;
  row_count: number;
  searches: Searches | null;
  summary_json: RunSummary | null;
  error: string | null;
  created_at: Date;
  uploader: string | null;
  // Only read on an import's own page.
  mapping?: Partial<ColumnMapping> | null;
  auto?: AutoNote | null;
};

// Settings name the stored columns; the matching form names the lead fields.
const REQUIRED_AS: Record<string, string> = { phone_e164: "phone", website_domain: "website" };

const UPLOAD_SCRIPT = `(function(){
var s=document.getElementById('source'),f=document.getElementById('file'),t=document.getElementById('drop-text');
[].forEach.call(document.querySelectorAll('[data-source]'),function(b){b.addEventListener('click',function(){s.value=b.getAttribute('data-source');s.focus()})});
if(f&&t){f.addEventListener('change',function(){if(f.files&&f.files[0]){t.textContent=f.files[0].name+' is ready. Press Upload.'}})}
})();`;

export function registerImportRoutes(app: App, { db, config, fetchImpl }: Deps): void {
  app.get("/imports", async (c) => {
    const session = c.get("session");
    const runs = await many<RunRow>(
      db,
      `SELECT r.id, s.name AS source, r.file_name, r.status, r.row_count, r.params_json->'searches' AS searches, r.summary_json, r.error, r.created_at, u.name AS uploader
       FROM runs r JOIN sources s ON s.id = r.source_id LEFT JOIN users u ON u.id = r.created_by
       ORDER BY r.id DESC LIMIT 200`,
    );
    const sources = await many<{ name: string }>(
      db,
      "SELECT s.name FROM sources s ORDER BY (SELECT max(r.id) FROM runs r WHERE r.source_id = s.id) DESC NULLS LAST, s.name LIMIT 6",
    );
    const num = (run: RunRow, value: number | undefined) => (run.summary_json ? count(value ?? 0) : "—");
    // Pulled or uploaded, but not leads yet: a person still has to confirm the columns.
    const waiting = runs.filter((run) => run.status === "needs_mapping");

    return render(
      c,
      <Page c={c} title="Import" active="imports" step="Step 2" sub="Rows pulled from Octoparse or uploaded as a CSV land here. Match their columns and they become leads.">
        {waiting.length > 0 ? (
          <div class="card flush">
            <div class="card-h">
              <h2>Waiting for you: match the columns</h2>
              <span class="muted small">{count(waiting.length)} import(s) are in the app but are not leads yet. No file needs to be uploaded for these.</span>
            </div>
            <div class="scroll">
              <table>
                <tbody>
                  {waiting.slice(0, 20).map((run) => (
                    <tr>
                      <td>
                        <strong>{run.source}</strong>
                        <div class="muted tiny">
                          Import #{run.id} · {count(run.row_count)} rows · {when(run.created_at)}
                          {run.uploader ? ` · ${run.uploader}` : ""}
                        </div>
                      </td>
                      <td class="num">
                        <a class="btn primary" href={`/imports/${run.id}`}>
                          Match columns
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
        {can(session, "reviewer") ? (
          <form method="post" action="/imports" enctype="multipart/form-data" class="card upload">
            <Csrf session={session} />
            <div style="display:grid;gap:12px;align-content:start">
              <h2 style="margin:0">Upload a file</h2>
              <span class="muted small">Only for a CSV you have on your computer. Rows pulled on the Scrape page are already here.</span>
              <label>
                Source
                <input id="source" type="text" name="source" required placeholder="e.g. Octoparse: Google Maps gyms" />
              </label>
              {sources.length > 0 ? (
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  {sources.map((source) => (
                    <button type="button" class="pick" data-source={source.name}>
                      {source.name}
                    </button>
                  ))}
                </div>
              ) : null}
              <span class="muted tiny">
                Use the same source name for files from the same scraper and the column matching is remembered.
              </span>
              <div>
                <button class="primary" type="submit">
                  Upload
                </button>
              </div>
            </div>
            <label class="drop">
              <input id="file" type="file" name="file" accept=".csv,.txt,text/csv" required aria-label="CSV file" />
              <span class="ic">CSV</span>
              <strong id="drop-text">Drop a CSV here, or click to choose</strong>
              <span class="muted tiny">
                CSV only · up to {Math.round(config.maxUploadBytes / 1024 / 1024)} MB and {count(config.maxImportRows)} rows · save
                .xlsx as CSV first
              </span>
            </label>
          </form>
        ) : null}
        <div class="card" style="display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap">
          <div style="display:grid;gap:2px">
            <strong>Or pull straight from Octoparse (Step 1, Scrape)</strong>
            <span class="muted small">
              {config.octoparseApiKey
                ? "Pick a task and bring in the rows it has already collected. Keywords and category stay in the Octoparse task."
                : "Not connected yet. Once the Octoparse API key is added to the server, tasks can be pulled in without a file."}
            </span>
          </div>
          <a class="btn" href="/scrape">
            {config.octoparseApiKey ? "Choose a task" : "How to connect"}
          </a>
        </div>
        <div class="card flush">
          <div class="card-h" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
            <h2 style="margin:0">Imports</h2>
            <a class="btn sm" href="/imports" title="Loads this list again, to show a file that is still being brought in and the latest counts.">
              Refresh
            </a>
          </div>
          {runs.length === 0 ? (
            <div class="empty">No files have been uploaded yet.</div>
          ) : (
            <div class="scroll">
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>File</th>
                    <th>Status</th>
                    <th class="num">Rows</th>
                    <th class="num">Review</th>
                    <th class="num">Dupes</th>
                    <th class="num">DNC</th>
                    <th class="num">Invalid</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((run) => (
                    <tr>
                      <td class="muted">{run.id}</td>
                      <td>
                        <a href={`/imports/${run.id}`} style="font-weight:600;color:var(--ink)">
                          {run.source}
                        </a>
                        <div class="muted tiny">
                          {run.file_name ?? "file"} · {when(run.created_at)}
                          {run.uploader ? ` · ${run.uploader}` : ""}
                        </div>
                      </td>
                      <td>
                        <Chip value={run.status} href={`/imports/${run.id}`} />
                      </td>
                      <td class="num">{count(run.row_count)}</td>
                      <td class="num">{num(run, run.summary_json?.in_review)}</td>
                      <td class="num muted">{num(run, run.summary_json?.duplicate)}</td>
                      <td class="num muted">
                        {run.summary_json ? (run.summary_json.dncChecked ? count(run.summary_json.blocked_dnc) : "not checked") : "—"}
                      </td>
                      <td class="num muted">{num(run, run.summary_json?.invalid)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <script dangerouslySetInnerHTML={{ __html: UPLOAD_SCRIPT }} />
      </Page>,
    );
  });

  app.post("/imports", async (c) => {
    const session = need(c, "reviewer");
    const form = c.get("form");
    const upload = file(form, "file");
    if (!upload) throw new ImportError("Choose a CSV file to upload.");
    const text = await readUpload(upload, config.maxUploadBytes);
    const { runId } = await createImport(db, {
      user: session.user,
      sourceName: str(form, "source"),
      fileName: upload.name,
      text,
      maxRows: config.maxImportRows,
    });
    // The rows become leads straight away when the columns can be matched without a doubt.
    const summary = await autoImport(db, { runId, user: session.user });
    if (!summary) return ok(c, `/imports/${runId}`, "File uploaded. Its columns could not all be matched automatically. Match them below to finish the import.");
    const viciStarted = await startViciCheck(db, config, fetchImpl ?? ((url, init) => fetch(url, init)), { user: session.user }).catch((error) => {
      console.error("[vici] could not start the check after an import", error);
      return null;
    });
    return ok(
      c,
      `/imports/${runId}`,
      `${importedLine(summary)} The columns were matched automatically; the match is shown below.${viciStarted ? " The leads sent to review are now being looked up in VICIdial." : ""}`,
    );
  });

  app.get("/imports/:id", async (c) => {
    const session = c.get("session");
    const runId = idParam(c);
    const run = await one<RunRow>(
      db,
      `SELECT r.id, s.name AS source, r.file_name, r.status, r.row_count, r.params_json->'searches' AS searches, r.summary_json, r.error, r.created_at, u.name AS uploader,
              r.params_json->'mapping' AS mapping, r.params_json->'auto' AS auto
       FROM runs r JOIN sources s ON s.id = r.source_id LEFT JOIN users u ON u.id = r.created_by WHERE r.id = $1`,
      [runId],
    );
    if (!run) throw new HTTPException(404, { message: "That import does not exist (it may have been deleted)." });
    const title = `Import #${run.id}`;
    const sub = `${run.source} · ${run.file_name ?? "file"} · ${count(run.row_count)} rows · uploaded ${when(run.created_at)}${run.uploader ? ` by ${run.uploader}` : ""}`;

    if (run.status === "needs_mapping" || run.status === "failed") {
      const { headers, mapping, doubts } = await getSuggestedMapping(db, runId);
      // Why the app did not import this by itself: what it noted then, or what is in doubt now.
      const whyHere = run.auto?.stopped?.length ? run.auto.stopped : doubts;
      const settings = await loadSettings(db);
      const required = new Set(settings.requiredFields.map((field) => REQUIRED_AS[field] ?? field));
      const matched = LEAD_FIELDS.filter((field) => mapping[field]).length;
      const sample = await many<{ payload_json: Record<string, string> }>(
        db,
        "SELECT payload_json FROM raw_records WHERE run_id = $1 ORDER BY row_number LIMIT 5",
        [runId],
      );
      return render(
        c,
        <Page c={c} title={title} active="imports" step="Step 2" crumb={`Import / #${run.id}`} sub={sub}>
          {run.status === "failed" ? <div class="note err">The last attempt failed: {run.error}. No leads were saved. You can try again.</div> : null}
          {whyHere.length > 0 ? (
            <div class="note warn" data-auto-stopped>
              <b>This import was not finished automatically.</b> {whyHere.join(" ")}
            </div>
          ) : null}
          <SearchesCard searches={run.searches} />
          <form method="post" action={`/imports/${run.id}/process`} class="card flush" style="animation:rzFade 180ms ease">
            <Csrf session={session} />
            <div class="card-h" style="align-items:flex-start;padding-bottom:16px">
              <div style="display:grid;gap:2px">
                <h2>Match the columns</h2>
                <span class="muted small">Pick which column of the file holds each field. Fields left as "Not in this file" stay empty.</span>
              </div>
              <span class="muted tiny" style="max-width:360px;text-wrap:pretty">
                {count(matched)} of {LEAD_FIELDS.length} fields were matched from the column names and from what the columns hold. Check them. Required for a valid
                lead right now: {settings.requiredFields.map((field) => field.replace("phone_e164", "valid phone").replace("website_domain", "website").replace(/_/g, " ")).join(", ") || "nothing"}.
                Numbers with no country code are read as {settings.defaultCountry}.
              </span>
            </div>
            <div class="mapgrid">
              {LEAD_FIELDS.map((field) => (
                <label>
                  <span>
                    {FIELD_LABELS[field]}
                    {required.has(field) ? <span style="color:var(--bad)"> *</span> : null}
                  </span>
                  <select id={`map-${field}`} name={field} disabled={!can(session, "reviewer")} style={required.has(field) && !mapping[field] ? "border-color:#F13C47" : ""}>
                    <option value="">Not in this file</option>
                    {headers.map((header) => (
                      <option value={header} selected={mapping[field] === header}>
                        {header}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            <div style="padding:0 24px 20px;display:grid;gap:8px">
              <span class="eyebrow soft">First rows of the file</span>
              <div class="scroll" style="border:1px solid var(--line);border-radius:12px">
                <table class="tiny">
                  <thead>
                    <tr>
                      {headers.map((header) => (
                        <th style="border-top:none">{header}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sample.map((row) => (
                      <tr>
                        {headers.map((header) => (
                          <td style="white-space:nowrap;max-width:240px;overflow:hidden;text-overflow:ellipsis">
                            {row.payload_json[header] || <span class="muted">(empty)</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <div class="card-f">
              <span class="fill muted small">
                {can(session, "reviewer") ? `Matching is remembered for "${run.source}".` : "A reviewer or admin has to finish this import."}
              </span>
              <a class="btn" href="/imports">
                Later
              </a>
              {can(session, "reviewer") ? (
                <button class="primary lift" type="submit">
                  Import {count(run.row_count)} rows
                </button>
              ) : null}
            </div>
          </form>
          <DeleteCard c={c} runId={run.id} db={db} />
        </Page>,
      );
    }

    const summary = run.summary_json;
    // A file uploaded after this import re-checked its leads, so "not compared" only holds while none is loaded.
    const known = await getKnownState(db);
    const viciLive = config.viciApi
      ? await one<{ waiting: number; held: number; dnc: number }>(
          db,
          `SELECT (count(*) FILTER (WHERE vici_checked_at IS NULL AND phone_e164 IS NOT NULL AND status IN ('in_review', 'approved')))::int AS waiting,
                  (count(*) FILTER (WHERE status = 'in_vici'))::int AS held,
                  (count(*) FILTER (WHERE status = 'blocked_dnc'))::int AS dnc
           FROM leads WHERE run_id = $1`,
          [run.id],
        )
      : null;
    const viciCompared = Boolean(summary?.viciChecked) || known.vici.lists > 0 || Boolean(viciLive);
    const closeCompared = Boolean(summary?.closeChecked) || known.close.lists > 0;
    return render(
      c,
      <Page c={c} title={title} active="imports" step="Step 2" crumb={`Import / #${run.id}`} sub={sub} aside={<Chip value={run.status} />}>
        {summary ? (
          <>
            {!summary.dncChecked && !viciLive ? (
              <div class="note warn">
                <b>These leads were not checked against a DNC list</b>, because none was loaded when the file was imported.
                Upload one on the <a href="/checks">Checks page</a> and every lead that can still be exported is checked.
              </div>
            ) : null}
            {!viciCompared || !closeCompared ? (
              <div class="note warn">
                <b>
                  These leads were not compared with{" "}
                  {[!viciCompared ? "VICIdial" : "", !closeCompared ? "Close" : ""].filter(Boolean).join(" or ")}
                </b>
                , because no export from there has been loaded. Upload one on the <a href="/checks">Checks page</a> and the leads
                are compared.
              </div>
            ) : null}
            {viciLive && viciLive.waiting > 0 ? (
              <div class="note">
                <b>{count(viciLive.waiting)} of these leads are still being looked up in VICIdial.</b> Any that are found there
                leave the review list. Progress is on the <a href="/checks">Checks page</a>.
              </div>
            ) : null}
            <div class="grid">
              {(
                [
                  ["in_review", "Sent to review", ""],
                  ["duplicate", "Duplicates", ""],
                  ...(summary.heldBrand === undefined ? [] : ([["heldBrand", "Franchise or corporate", ""], ["heldWord", "Holistic or Reiki", ""]] as const)),
                  ["in_vici", "Already in VICIdial", viciCompared ? "" : "Not compared"],
                  ["in_close", "Already in Close", closeCompared ? "" : "Not compared"],
                  ["blocked_dnc", "Blocked by DNC", summary.dncChecked ? "" : "Not checked"],
                  ["invalid", "Invalid rows", ""],
                ] as const
              ).map(([status, label, caveat]) => (
                <a class="stat" href={status === "heldBrand" || status === "heldWord" ? `/not-eligible?why=${status === "heldBrand" ? "brand" : "word"}&run=${run.id}` : `/leads?run=${run.id}&status=${status}`}>
                  <b>{count(viciLive && status === "in_vici" ? viciLive.held : viciLive && status === "blocked_dnc" ? viciLive.dnc : (summary[status] ?? 0))}</b>
                  <strong>{label}</strong>
                  <span>
                    {status === "blocked_dnc" && viciLive
                      ? viciLive.waiting > 0
                        ? "So far; the live lookup is still running"
                        : "VICIdial do-not-call lists, looked up live" + (summary.dncChecked ? ", and the loaded files" : "")
                      : status === "in_vici" && viciLive
                      ? viciLive.waiting > 0
                        ? "So far; the live lookup is still running"
                        : "Looked up live in VICIdial"
                      : caveat || "As counted when the file was imported"}
                  </span>
                </a>
              ))}
            </div>
            <p class="muted small">
              Rules used: duplicates matched on {summary.dedupeKeys.map((key) => KEY_LABEL[key] ?? key).join(", ") || "nothing"}; required fields:{" "}
              {summary.requiredFields.join(", ") || "none"}. <a href={`/leads?run=${run.id}`}>See all leads from this import</a>
            </p>
          </>
        ) : null}
        <MatchCard run={run} canChange={run.status === "done" && can(session, "reviewer")} csrf={<Csrf session={session} />} />
        <SearchesCard searches={run.searches} />
        <DeleteCard c={c} runId={run.id} db={db} />
      </Page>,
    );
  });

  // Back to "match the columns", for an import whose columns were matched wrong.
  app.post("/imports/:id/rematch", async (c) => {
    const session = need(c, "reviewer");
    const runId = idParam(c);
    await rematchImport(db, { runId, user: session.user });
    return ok(c, `/imports/${runId}`, "The leads of this import were removed. Match its columns below and import it again.");
  });

  // The category of leads that are already in, read again from another column of their file.
  app.post("/imports/:id/category-column", async (c) => {
    const session = need(c, "reviewer");
    const runId = idParam(c);
    const column = str(c.get("form"), "category_column");
    const { filled, held } = await setCategoryColumn(db, { runId, column, user: session.user });
    return ok(
      c,
      `/enrich?categories=${runId}#categories-${runId}`,
      `The category is now read from the "${column}" column: ${count(filled)} lead(s) of import #${runId} got one.${held > 0 ? ` ${count(held)} were then held by the lead filters.` : ""}`,
    );
  });

  app.post("/imports/:id/process", async (c) => {
    const session = need(c, "reviewer");
    const runId = idParam(c);
    const form = c.get("form");
    const mapping: Record<string, unknown> = {};
    for (const field of LEAD_FIELDS) mapping[field] = str(form, field);
    const summary = await processImport(db, { runId, mapping, user: session.user });
    // The new leads are looked up in VICIdial straight away, in the background. A failure to start
    // must not fail the import; the Checks page shows what is still waiting.
    const viciStarted = await startViciCheck(db, config, fetchImpl ?? ((url, init) => fetch(url, init)), { user: session.user }).catch((error) => {
      console.error("[vici] could not start the check after an import", error);
      return null;
    });
    return ok(
      c,
      `/imports/${runId}`,
      `${importedLine(summary)}${viciStarted ? " The leads sent to review are now being looked up in VICIdial." : ""}`,
    );
  });

  app.post("/imports/:id/request-delete", async (c) => {
    const session = need(c, "reviewer");
    const runId = idParam(c);
    const { approvalId } = await requestApproval(db, { user: session.user, subjectType: "run", subjectId: runId, note: str(c.get("form"), "note") });
    return confirmOrWait(c, { approvalId, fallback: `/imports/${runId}`, waiting: "Delete requested. Nothing is deleted until an admin approves it." });
  });
}

// What the scraper searched for, as the file's own rows say. Shown only when the file has a
// search column; a file without one says nothing here rather than "no searches".
function SearchesCard({ searches }: { searches: Searches | null }) {
  if (!searches || searches.values.length === 0) return null;
  const first = searches.values.slice(0, 8);
  const rest = searches.values.slice(8);
  const notKept = searches.distinct - searches.values.length;
  const line = (item: { text: string; rows: number }) => (
    <div style="display:flex;justify-content:space-between;gap:16px">
      <span>{item.text}</span>
      <span class="muted">{count(item.rows)} rows</span>
    </div>
  );
  return (
    <div class="card" style="display:grid;gap:10px">
      <div style="display:grid;gap:2px">
        <h2 style="margin:0">What was searched</h2>
        <span class="muted small">
          {count(searches.distinct)} {searches.distinct === 1 ? "search" : "searches"}, read from the file's "{searches.column}" column.
        </span>
      </div>
      <div class="small" style="display:grid;gap:4px">{first.map(line)}</div>
      {rest.length > 0 ? (
        <details class="small">
          <summary style="cursor:pointer;font-weight:600">Show {count(rest.length)} more</summary>
          <div style="display:grid;gap:4px;margin-top:8px">{rest.map(line)}</div>
        </details>
      ) : null}
      {notKept > 0 ? <span class="muted tiny">{count(notKept)} more are not listed here; every row still holds its own search.</span> : null}
    </div>
  );
}

async function DeleteCard({ c, runId, db }: { c: Ctx; runId: number; db: Deps["db"] }) {
  const session = c.get("session");
  if (!can(session, "reviewer")) return null;
  const info = await describeRunDelete(db, runId);
  const pending = await one<{ id: number }>(db, "SELECT id FROM approvals WHERE subject_type = 'run' AND subject_id = $1 AND status = 'pending'", [runId]);
  return (
    <div class="card">
      <h2>Delete this import</h2>
      {nothingToDelete(info) ? (
        <p class="muted small">
          The {count(info.inExportBatches)} lead(s) left in this import are in an export batch and stay, so there is nothing to delete.
        </p>
      ) : pending ? (
        <p class="muted small">
          A delete request is waiting for an admin.{" "}
          {c.get("nav").confirmHere ? <a href={confirmPath(`/imports/${runId}`, pending.id)}>Decide it now</a> : <a href="/approvals">Open approvals</a>}
        </p>
      ) : (
        <form method="post" action={`/imports/${runId}/request-delete`} style="display:grid;gap:12px">
          <Csrf session={session} />
          <p class="muted small">
            This would remove {count(info.leads)} lead(s) and {count(info.rawRecords)} raw row(s) for good. It cannot be undone.
            {info.inExportBatches > 0
              ? ` The ${count(info.inExportBatches)} lead(s) of this import that are in an export batch stay, so what was exported keeps its record.`
              : ""}
            {info.duplicatesPointingHere > 0
              ? ` ${count(info.duplicatesPointingHere)} lead(s) from other imports that were marked as duplicates of these would go back to review.`
              : ""}
            {info.duplicatesStayingOut > 0
              ? ` ${count(info.duplicatesStayingOut)} other duplicate(s) of these stay duplicates, because the lead they copy was already enriched, rejected or held back.`
              : ""}{" "}
            Nothing is deleted until an admin approves the request.
          </p>
          <div class="row">
            <label>
              Why (shown to the approver)
              <input id="note" type="text" name="note" placeholder="e.g. wrong column matching" />
            </label>
            <div class="fit">
              <button class="danger" type="submit">
                Request delete
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
// "Imported 3 rows: 2 to review, 1 duplicate, ..." for the message after an import.
function importedLine(summary: RunSummary): string {
  return `Imported ${count(summary.total)} rows: ${[
    `${count(summary.in_review)} to review`,
    `${count(summary.duplicate)} duplicate`,
    ...(summary.heldBrand ? [`${count(summary.heldBrand)} held as a franchise or corporate brand`] : []),
    ...(summary.heldWord ? [`${count(summary.heldWord)} held for mentioning holistic or Reiki`] : []),
    ...(summary.in_vici ? [`${count(summary.in_vici)} already in VICIdial`] : []),
    ...(summary.in_close ? [`${count(summary.in_close)} already in Close`] : []),
    `${count(summary.blocked_dnc)} blocked by DNC`,
    `${count(summary.invalid)} invalid`,
  ].join(", ")}.`;
}

// Which column of the file gave each field, on a finished import. When the app matched them
// itself it says so and how, so a wrong match is seen and can be put right.
function MatchCard({ run, canChange, csrf }: { run: RunRow; canChange: boolean; csrf: unknown }) {
  const mapping = run.mapping;
  if (!mapping) return null;
  const how = run.auto?.how ?? null;
  const fields = LEAD_FIELDS.filter((field) => mapping[field]);
  return (
    <div class="card flush" data-match-card>
      <div class="card-h" style="align-items:flex-start">
        <div style="display:grid;gap:2px">
          <h2>{how ? "The columns were matched automatically" : "How the columns were matched"}</h2>
          <span class="muted small" style="text-wrap:pretty">
            {how
              ? "Nobody had to confirm this import: every field a lead must have found its column, and most rows gave a valid lead. Check the list once. "
              : ""}
            Fields not listed were not in the file.
          </span>
        </div>
      </div>
      <div class="scroll">
        <table class="tiny">
          <thead>
            <tr>
              <th>Lead field</th>
              <th>Column of the file</th>
              {how ? <th>How it was found</th> : null}
            </tr>
          </thead>
          <tbody>
            {fields.map((field) => (
              <tr>
                <td>{FIELD_LABELS[field]}</td>
                <td>{mapping[field]}</td>
                {how ? <td class="muted">{how[field] ? HOW_LABEL[how[field]!] : ""}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canChange ? (
        <form method="post" action={`/imports/${run.id}/rematch`} class="card-f">
          {csrf}
          <span class="fill muted small" style="text-wrap:pretty">
            A column is wrong? Match them again: this import's leads are removed, the file's rows stay, and you pick the columns
            yourself. Possible only while nobody has worked on these leads.
          </span>
          <button class="btn" type="submit" onclick="return confirm('Remove the leads of this import and match its columns again? The rows of the file are kept.')">
            Match the columns again
          </button>
        </form>
      ) : null}
    </div>
  );
}
