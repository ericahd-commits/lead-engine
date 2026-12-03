import type { Child, FC } from "hono/jsx";
import type { Session } from "../../auth.js";
import { many } from "../../db/db.js";
import { getDncState } from "../../pipeline/dnc.js";
import { getKnownState, KNOWN_KINDS, KNOWN_LABEL, type KnownKind } from "../../pipeline/known.js";
import type { FetchLike } from "../../adapters/octoparse.js";
import { countEligible, holdLowReviewLeads, reviewRuleState } from "../../enrich.js";
import { loadSettings } from "../../settings.js";
import { getViciState, startViciCheck } from "../../viciCheck.js";
import { can, need, ok, type App, type Deps } from "../http.js";
import { Chip, count, Csrf, Page, render, when } from "../views.js";

// While the live check is running the page looks again every 6 seconds.
const REFRESH_SCRIPT = "setTimeout(function () { location.reload(); }, 6000);";

type FileRow = {
  id: number;
  name: string;
  file_name: string | null;
  number_count: number;
  uploaded_at: Date;
  uploader: string | null;
  pending: boolean;
  phone_columns?: string | null;
};

const CheckCard: FC<{
  session: Session;
  title: string;
  loaded: boolean;
  missingTone: string;
  body: Child;
  files: FileRow[];
  fileMeta: (file: FileRow) => string;
  action: string;
  deleteAction: (file: FileRow) => string;
  recheckAction: string;
  cta: string;
  namePlaceholder: string;
  hidden?: [string, string];
}> = ({ session, title, loaded, missingTone, body, files, fileMeta, action, deleteAction, recheckAction, cta, namePlaceholder, hidden }) => {
  const reviewer = can(session, "reviewer");
  return (
    <div class="card" style="display:grid;gap:14px;align-content:start">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
        <h2 style="margin:0">{title}</h2>
        {loaded ? <Chip value="loaded" /> : <Chip value="missing" label="Not loaded" tone={missingTone} />}
      </div>
      <span class="muted small" style="text-wrap:pretty">
        {body}
      </span>
      {files.map((file) => (
        <div class="filerow">
          <strong class="clip">{file.name}</strong>
          {file.pending ? (
            <a class="tiny" href="/approvals" style="font-weight:600">
              Delete requested
            </a>
          ) : reviewer ? (
            <form method="post" action={deleteAction(file)} class="inline">
              <Csrf session={session} />
              <button class="link" type="submit">
                Request delete
              </button>
            </form>
          ) : (
            <span></span>
          )}
          <span class="muted tiny" style="grid-column:1 / -1">
            {fileMeta(file)}
          </span>
        </div>
      ))}
      {reviewer ? (
        <form method="post" action={action} enctype="multipart/form-data" style="display:grid;gap:10px">
          <Csrf session={session} />
          {hidden ? <input type="hidden" name={hidden[0]} value={hidden[1]} /> : null}
          <label>
            Name for this file
            <input type="text" name="name" required placeholder={namePlaceholder} />
          </label>
          <input type="file" name="file" accept=".csv,.txt,.tsv,text/csv,text/plain" required aria-label={`${title} file`} />
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class={loaded ? "sm" : "primary sm"} type="submit">
              {cta}
            </button>
            {loaded ? (
              <button class="sm" type="submit" formaction={recheckAction} formenctype="application/x-www-form-urlencoded" formnovalidate>
                Re-check all leads now
              </button>
            ) : null}
          </div>
        </form>
      ) : null}
    </div>
  );
};

export function registerCheckRoutes(app: App, { db, config, fetchImpl }: Deps): void {
  const http: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));

  // The one button on the page (asked for on 3 Dec 2026: one button, not one per check). Both
  // checks run by themselves, so this only runs them again at once: the minimum-reviews rule, then
  // the VICIdial lookup. An admin's press sends every lead in review or approved through VICIdial
  // again, which catches a lead added there since its lookup; a reviewer's press looks up only
  // the leads that have not been looked up yet.
  app.post("/checks/run", async (c) => {
    const session = need(c, "reviewer");
    const told: string[] = [];
    const held = await holdLowReviewLeads(db);
    told.push(held > 0 ? `${count(held)} lead(s) with too few Google reviews were rejected.` : "No waiting lead has too few Google reviews.");
    const before = config.viciApi ? await getViciState(db, config) : null;
    if (!before) {
      told.push("VICIdial is not connected, so nothing was looked up there.");
    } else if (before.running) {
      told.push("A VICIdial check is already running.");
    } else if (can(session, "admin")) {
      await db.query("UPDATE leads SET vici_checked_at = NULL WHERE vici_checked_at IS NOT NULL AND status IN ('in_review', 'approved')");
      const started = await startViciCheck(db, config, http, { user: session.user });
      const state = await getViciState(db, config);
      told.push(
        started
          ? `Looking up ${count(state.waiting)} lead(s) in VICIdial${before.checked > 0 ? " again" : ""}, in the background.`
          : "There is no lead to look up in VICIdial.",
      );
    } else {
      const started = await startViciCheck(db, config, http, { user: session.user });
      const state = await getViciState(db, config);
      told.push(
        started
          ? `The VICIdial check has started on ${count(state.waiting)} lead(s). It runs in the background.`
          : "Every lead that can be exported has already been looked up in VICIdial.",
      );
    }
    return ok(c, "/checks", told.join(" "));
  });

  app.get("/checks", async (c) => {
    const session = c.get("session");
    const dnc = await getDncState(db);
    const known = await getKnownState(db);
    const settings = await loadSettings(db);
    const vici = await getViciState(db, config);
    const toEnrich = await countEligible(db, null);
    const reviewRule = await reviewRuleState(db);
    const dncLists = await many<FileRow>(
      db,
      `SELECT d.id, d.name, d.file_name, d.number_count, d.uploaded_at, u.name AS uploader,
              EXISTS (SELECT 1 FROM approvals a WHERE a.subject_type = 'dnc_list' AND a.subject_id = d.id AND a.status = 'pending') AS pending
       FROM dnc_lists d LEFT JOIN users u ON u.id = d.uploaded_by ORDER BY d.id DESC`,
    );
    const knownLists = await many<FileRow & { kind: KnownKind }>(
      db,
      `SELECT k.id, k.kind, k.name, k.file_name, k.number_count, k.phone_columns, k.uploaded_at, u.name AS uploader,
              EXISTS (SELECT 1 FROM approvals a WHERE a.subject_type = 'known_list' AND a.subject_id = k.id AND a.status = 'pending') AS pending
       FROM known_lists k LEFT JOIN users u ON u.id = k.uploaded_by ORDER BY k.id DESC`,
    );
    const heldBy = await many<{ status: string; count: number }>(
      db,
      "SELECT status, count(*)::int AS count FROM leads WHERE status IN ('blocked_dnc', 'in_vici', 'in_close') GROUP BY status",
    );
    const held = (status: string) => heldBy.find((row) => row.status === status)?.count ?? 0;
    const meta = (file: FileRow) =>
      `${count(file.number_count)} number(s) · ${file.file_name ?? "file"} · uploaded ${when(file.uploaded_at)}${file.uploader ? ` by ${file.uploader}` : ""}`;

    return render(
      c,
      <Page
        c={c}
        title="Checks"
        active="checks"
        step="Step 3"
        sub="Leads are checked by phone number: looked up live in VICIdial, and matched against the files you upload here (each file is a snapshot as of the day it was exported). They are also checked for enough Google reviews."
      >
        {can(session, "reviewer") ? (
          <form method="post" action="/checks/run" class="card" style="display:flex;align-items:center;gap:14px;flex-wrap:wrap" data-run-checks>
            <Csrf session={session} />
            <button class="primary" type="submit" disabled={vici.running}>
              {vici.running ? "Checks are running" : "Run every check again"}
            </button>
            <span class="muted small fill" style="text-wrap:pretty;max-width:none">
              Nothing here needs a click: the VICIdial lookup starts by itself after every import, and the reviews rule runs about
              twice a minute. This runs both again at once: it rejects waiting leads with too few Google reviews, then{" "}
              {!vici.connected
                ? "would look leads up in VICIdial, once it is connected."
                : vici.running
                  ? "looks leads up in VICIdial, which is running now."
                  : can(session, "admin")
                    ? `looks up every lead in review or approved in VICIdial again (${count(vici.checked + vici.waiting)} lead(s), about ${Math.max(1, Math.ceil((vici.checked + vici.waiting) / 600))} minute(s)).`
                    : vici.waiting > 0
                      ? `looks up the ${count(vici.waiting)} lead(s) not yet looked up in VICIdial.`
                      : "looks up any lead not yet looked up in VICIdial (none right now; an admin can send every lead through again)."}
            </span>
          </form>
        ) : null}
        <div class="card" style="display:grid;gap:12px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
            <h2 style="margin:0">VICIdial, checked live</h2>
            {vici.connected ? <Chip value="loaded" label="Connected" /> : <Chip value="missing" label="Not connected" tone="warn" />}
          </div>
          {vici.connected ? (
            <>
              <span class="muted small" style="text-wrap:pretty;max-width:none">
                Each lead's phone number is looked up in VICIdial itself. A number found there, in any list, holds the lead back as
                "already in VICIdial". This starts by itself after every import, and only reads: nothing is added or changed in
                VICIdial. About 10 leads are looked up a second.
              </span>
              <div class="tiles">
                <div>
                  <span>Looked up</span>
                  <strong>{count(vici.checked)}</strong>
                </div>
                <div>
                  <span>Found in VICIdial, held back</span>
                  <strong>{count(vici.held)}</strong>
                </div>
                <div>
                  <span>On a VICIdial DNC list, blocked</span>
                  <strong>{count(vici.dncBlocked)}</strong>
                </div>
                <div>
                  <span>Still to look up</span>
                  <strong>{count(vici.waiting)}</strong>
                </div>
              </div>
              <span class="muted small" style="text-wrap:pretty;max-width:none">
                {vici.dncLists.length > 0 ? (
                  <>
                    <b>Kept as do-not-call lists:</b>{" "}
                    {vici.dncLists.map((list) => (list.name ? `${list.listId} ${list.name}` : list.listId)).join(" · ")}. A number found
                    in one of these is blocked as DNC and can never be approved or exported.
                  </>
                ) : (
                  <b>No VICIdial list is marked as a do-not-call list.</b>
                )}{" "}
                {can(session, "admin") ? <a href="/settings">Change the lists</a> : "An admin changes the lists in Settings."}
              </span>
              {vici.running && vici.latest ? (
                <div class="note">
                  <b>
                    Checking now: {count(vici.latest.checked)} looked up, {count(vici.latest.found)} found, {count(vici.waiting)} to go.
                  </b>{" "}
                  You can leave this page.
                  {vici.waitingFrom.length > 0 ? (
                    <div class="small" style="margin-top:6px">
                      Checking leads from{" "}
                      <a href={`/imports/${vici.waitingFrom[0]!.runId}`}>
                        <b>{vici.waitingFrom[0]!.name.replace(/^Octoparse: /, "")}</b>
                      </a>{" "}
                      ({count(vici.waitingFrom[0]!.waiting)} to go)
                      {vici.waitingFrom.length > 1 ? (
                        <>
                          . Next:{" "}
                          {vici.waitingFrom
                            .slice(1, 6)
                            .map((from) => `${from.name.replace(/^Octoparse: /, "")} (${count(from.waiting)})`)
                            .join(", ")}
                          {vici.waitingFrom.length > 6 ? `, and ${count(vici.waitingFrom.length - 6)} more` : ""}
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  <div style="margin-top:8px;height:6px;border-radius:999px;background:rgba(0,0,0,.08);overflow:hidden">
                    <div
                      style={`height:100%;width:${Math.round((vici.latest.checked / Math.max(1, vici.latest.checked + vici.waiting)) * 100)}%;background:var(--ok, #1A9E5C)`}
                    ></div>
                  </div>
                  <script dangerouslySetInnerHTML={{ __html: REFRESH_SCRIPT }} />
                </div>
              ) : vici.latest?.status === "failed" ? (
                <div class="note err">The last check stopped: {vici.latest.error}</div>
              ) : vici.latest ? (
                <span class="muted small">
                  Last check finished {when(vici.latest.finished_at ?? vici.latest.created_at)}: {count(vici.latest.checked)} looked up,{" "}
                  {count(vici.latest.found)} found. A lead added to VICIdial after its lookup is not known here until it is looked up again.
                </span>
              ) : (
                <span class="muted small">No check has run yet.</span>
              )}
            </>
          ) : (
            <span class="small" style="text-wrap:pretty;max-width:none">
              An admin of the server has to add the variables <code>VICI_API_URL</code>, <code>VICI_API_USER</code> and{" "}
              <code>VICI_API_PASS</code> (in Railway, or in the local .env file) and restart. Until then leads are compared with
              VICIdial only through an export file uploaded below.
            </span>
          )}
        </div>
        <div class="card" style="display:grid;gap:12px">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
            <h2 style="margin:0">Google reviews, {reviewRule.min > 0 ? `${count(reviewRule.min)} or more` : "no minimum"}</h2>
            {reviewRule.min > 0 ? <Chip value="loaded" label="On" /> : <Chip value="missing" label="Off" />}
          </div>
          {reviewRule.min > 0 ? (
            <>
              <span class="muted small" style="text-wrap:pretty;max-width:none">
                A lead needs at least {count(reviewRule.min)} Google reviews to be enriched. The number is read from the scraped row; a lead
                with fewer is rejected with that reason before any money is spent, and a reviewer can still approve it from the
                Rejected tab. This runs by itself about twice a minute.{" "}
                {can(session, "admin") ? <a href="/settings">Change the minimum</a> : "An admin changes the minimum in Settings."}
              </span>
              <div class="tiles">
                <div>
                  <span>Waiting, with {count(reviewRule.min)} or more</span>
                  <strong>{count(reviewRule.passed)}</strong>
                </div>
                <div>
                  <span>Fewer than {count(reviewRule.min)}, rejected</span>
                  <strong>
                    {reviewRule.rejected > 0 ? <a href="/leads?tab=rejected">{count(reviewRule.rejected)}</a> : count(reviewRule.rejected)}
                  </strong>
                </div>
                <div>
                  <span>No review count in the file</span>
                  <strong>{count(reviewRule.unknown)}</strong>
                </div>
              </div>
              {reviewRule.unknown > 0 ? (
                <span class="muted small">
                  {count(reviewRule.unknown)} waiting lead(s) came from a file without a review count. They are enriched, and then judged by the
                  count Google returns.
                </span>
              ) : null}
            </>
          ) : (
            <span class="small">
              No minimum is set, so leads are enriched whatever their number of reviews.{" "}
              {can(session, "admin") ? <a href="/settings">Set a minimum</a> : "An admin sets one in Settings."}
            </span>
          )}
        </div>
        <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;align-items:start">
          <CheckCard
            session={session}
            title="Do-not-call lists"
            loaded={dnc.listCount > 0}
            missingTone="warn"
            body={
              dnc.listCount > 0 ? (
                <>
                  {count(dnc.listCount)} list(s), {count(dnc.numberCount)} distinct number(s). Numbers on a loaded list are blocked at
                  import and checked again when a batch is downloaded. {count(held("blocked_dnc"))} lead(s) blocked now. Which lists
                  the law requires (federal, state, internal) has not been decided in this app; someone responsible for compliance
                  must confirm that before any dialing.
                </>
              ) : (
                <>
                  {vici.connected && vici.dncLists.length > 0 ? (
                    <>
                      <b>No DNC file is loaded.</b> Numbers on the VICIdial do-not-call lists above are blocked by the live check. A
                      list that is not in VICIdial (federal or state, for example) has to be uploaded here. Which lists the law
                    </>
                  ) : (
                    <>
                      <b>No DNC list is loaded.</b> Nothing in the app has been scrubbed, and exports say so. Which lists the law
                    </>
                  )}{" "}
                  requires (federal, state, internal) has not been decided in this app; someone responsible for compliance must
                  confirm that before any dialing.
                </>
              )
            }
            files={dncLists}
            fileMeta={meta}
            action="/dnc"
            deleteAction={(file) => `/dnc/${file.id}/request-delete`}
            recheckAction="/dnc/recheck"
            cta={dnc.listCount > 0 ? "Add another list" : "Upload a DNC list"}
            namePlaceholder="e.g. Internal DNC, Nov 2026"
          />
          {/* With the live lookup connected, a VICIdial export file is not needed; the card stays only while a file is loaded. */}
          {KNOWN_KINDS.filter((kind) => !(kind === "vici" && vici.connected && known.vici.lists === 0)).map((kind) => {
            const label = KNOWN_LABEL[kind];
            const state = known[kind];
            return (
              <CheckCard
                session={session}
                title={`${label} export`}
                loaded={state.lists > 0}
                missingTone=""
                body={
                  state.lists > 0
                    ? `${count(state.numbers)} number(s) from ${count(state.lists)} file(s), newest uploaded ${when(state.latest)}. Leads already in ${label} are held back: ${count(held(kind === "vici" ? "in_vici" : "in_close"))} now. A record added to ${label} after the export is not known here.`
                    : kind === "vici" && vici.connected
                      ? "Not needed while the live check above is connected. An export uploaded here is used as well, for example to cover numbers on a list that was removed from VICIdial."
                      : `Leads are not compared with what is already in ${label}. Upload an export from ${label} and matching leads are held back.`
                }
                files={knownLists.filter((file) => file.kind === kind)}
                fileMeta={(file) => `${meta(file)} · read from ${file.phone_columns ?? "every column (no phone header found)"}`}
                action="/existing"
                deleteAction={(file) => `/existing/${file.id}/request-delete`}
                recheckAction="/existing/recheck"
                cta={state.lists > 0 ? "Add a newer export" : `Upload ${label} export`}
                namePlaceholder={`e.g. ${label} all lists, 24 Nov 2026`}
                hidden={["kind", kind]}
              />
            );
          })}
        </div>
        <p class="muted tiny" style="max-width:none">
          Files: CSV or text, up to {Math.round(config.maxUploadBytes / 1024 / 1024)} MB. Numbers with no country code are read as{" "}
          {settings.defaultCountry}. A DNC file is scanned in every column. For a VICIdial or Close export with a header row, only
          columns whose name contains "phone", "mobile", "cell" or "tel" are read; with no header row every column is scanned, and
          each file above says which was done. The app does not connect to Close, and it only reads from VICIdial. Deleting a file needs an admin's
          approval, and the file stays in force until then.
        </p>
        {vici.connected && vici.checked > 0 && vici.waiting === 0 && !vici.running && toEnrich > 0 ? (
          <div class="card" style="display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap">
            <div style="display:grid;gap:2px">
              <strong>Next: step 4, Enrich</strong>
              <span class="muted small" style="text-wrap:pretty">
                The checks are done. {count(toEnrich)} lead(s) passed and are waiting to be enriched.
                {settings.handsFree ? " Hands-free is on, so enrichment starts by itself within a minute." : ""}
              </span>
            </div>
            <a class="btn primary" href="/enrich">
              Go to Enrich
            </a>
          </div>
        ) : null}
      </Page>,
    );
  });
}
