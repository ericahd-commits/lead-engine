import { changeOwnPassword } from "../../auth.js";
import { logAudit } from "../../audit.js";
import { many, one } from "../../db/db.js";
import { DEDUPE_KEYS, loadSettings, REQUIRABLE_FIELDS, saveSettings, type Settings } from "../../settings.js";
import { list, need, ok, str, type App, type Deps } from "../http.js";
import { applyViciDncLists } from "../../viciCheck.js";
import { countForReset, ResetError, startOver } from "../../reset.js";
import { count, Csrf, Page, Pager, render, when } from "../views.js";

const KEY_HELP: Record<string, string> = {
  place_id: "Same Google place ID (the exact business on Google Maps)",
  phone: "Same phone number",
  domain: "Same website (shared sites like facebook.com are ignored)",
  name_city: "Same business name in the same city",
};

export function registerAdminRoutes(app: App, { db, config }: Deps): void {
  app.get("/audit-log", async (c) => {
    const page = Math.max(1, Number(c.req.query("page")) || 1);
    const size = 100;
    const total = (await one<{ count: number }>(db, "SELECT count(*)::int AS count FROM audit_log"))?.count ?? 0;
    const pages = Math.max(1, Math.ceil(total / size));
    const rows = await many<{ id: number; actor: string; action: string; subject: string | null; details_json: Record<string, unknown>; at: Date }>(
      db,
      `SELECT id, actor, action, subject, details_json, at FROM audit_log ORDER BY id DESC LIMIT ${size} OFFSET ${(Math.min(page, pages) - 1) * size}`,
    );
    const shownPage = Math.min(page, pages);
    return render(
      c,
      <Page c={c} title="Audit log" active="audit" sub="Everything anyone did in the app, newest first. Entries are never edited or removed.">
        <div class="card flush">
          {rows.length === 0 ? <div class="empty">Nothing has been recorded yet.</div> : null}
          {rows.map((row, index) => {
            const details = JSON.stringify(row.details_json);
            return (
              <div class="arow" style={index === 0 ? "border-top:none" : ""}>
                <span class="muted">{when(row.at)}</span>
                <strong>{row.actor.replace(/^user:\d+ /, "")}</strong>
                <span style="display:grid;gap:2px;min-width:0">
                  <span>
                    <span class="mono" style="color:var(--ink)">
                      {row.action}
                    </span>
                    {row.subject ? <span class="mono"> · {row.subject}</span> : null}
                  </span>
                  {details === "{}" ? null : <span class="mono">{details.length > 400 ? `${details.slice(0, 400)}…` : details}</span>}
                </span>
              </div>
            );
          })}
          <Pager
            page={shownPage}
            pages={pages}
            total={total}
            shown={rows.length}
            size={size}
            href={(target) => (target > 1 ? `/audit-log?page=${target}` : "/audit-log")}
            noun="entries"
          />
        </div>
      </Page>,
    );
  });

  app.get("/settings", async (c) => {
    const session = need(c, "admin");
    const settings = await loadSettings(db);
    const reset = await countForReset(db);
    return render(
      c,
      <Page c={c} title="Settings" active="settings" sub="The rules the import uses. They apply to files imported from now on, not to leads already in the app.">
        <div class="note warn">
          The duplicate rule (same Google place ID or same phone) was decided on 30 Nov 2026. The required fields below are
          still starting values, not a confirmed rule.
        </div>
        <form method="post" action="/settings" class="card flush">
          <Csrf session={session} />
          <div class="pad" style="display:grid;gap:20px">
            <div style="display:grid;gap:8px">
              <h2 style="margin:0">Two leads are the same when they share</h2>
              {DEDUPE_KEYS.map((key) => (
                <label class="check">
                  <input type="checkbox" name="dedupeKeys" value={key} checked={settings.dedupeKeys.includes(key)} /> {KEY_HELP[key]}
                </label>
              ))}
            </div>
            <div style="display:grid;gap:8px">
              <h2 style="margin:0">A row is a valid lead only if it has</h2>
              <div class="grid" style="gap:8px">
                {REQUIRABLE_FIELDS.map((field) => (
                  <label class="check" style="text-transform:capitalize">
                    <input type="checkbox" name="requiredFields" value={field} checked={settings.requiredFields.includes(field)} />{" "}
                    {field.replace("phone_e164", "valid phone").replace("website_domain", "website").replace(/_/g, " ")}
                  </label>
                ))}
              </div>
            </div>
            <label style="max-width:280px">
              Country for numbers with no country code
              <input id="country" type="text" name="defaultCountry" value={settings.defaultCountry} maxlength={2} required />
            </label>
            <div class="row">
              <label>
                Enrichment: most to spend per month (USD)
                <input id="cap" type="number" name="enrichMonthlyCapUsd" value={String(settings.enrichMonthlyCapUsd)} min="0" max="5000" step="1" required />
              </label>
              <label>
                Enrichment: most one lead can cost before reviews, with both add-ons below on (USD)
                <input id="perlead" type="number" name="enrichMaxPerLeadUsd" value={String(settings.enrichMaxPerLeadUsd)} min="0.001" max="1" step="0.001" required />
              </label>
              <label>
                Enrichment: Google reviews read per lead (0 for none, $0.0005 each)
                <input id="reviews" type="number" name="enrichReviewsPerLead" value={String(settings.enrichReviewsPerLead)} min="0" max="500" step="1" required />
              </label>
              <label>
                Enrichment: fewest Google reviews a lead needs (0 for no minimum)
                <input id="minreviews" type="number" name="enrichMinReviews" value={String(settings.enrichMinReviews)} min="0" max="10000" step="1" required />
              </label>
            </div>
            <label style="display:flex;gap:10px;align-items:flex-start">
              <input type="hidden" name="enrichContactsShown" value="1" />
              <input type="checkbox" name="enrichContacts" value="1" checked={settings.enrichContacts} style="margin-top:3px" />
              <span>
                <b>Enrichment: read the business email and social links.</b> Taken from the business's own website. Costs $0.002 a
                lead. Switched off, new runs bring back no business email, Facebook or Instagram.
              </span>
            </label>
            <label style="display:flex;gap:10px;align-items:flex-start">
              <input type="hidden" name="enrichPeopleShown" value="1" />
              <input type="checkbox" name="enrichPeople" value="1" checked={settings.enrichPeople} style="margin-top:3px" />
              <span>
                <b>Enrichment: look for an owner or executive.</b> One named person per business, with their email where one is
                found. Costs $0.005 for each person found. Switched off, new runs bring back no owner name, so the export's owner
                columns and the dialer's first and last name stay empty for those leads.
              </span>
            </label>
            <label style="display:flex;gap:10px;align-items:flex-start">
              <input type="hidden" name="handsFreeShown" value="1" />
              <input type="checkbox" name="handsFree" value="1" checked={settings.handsFree} style="margin-top:3px" />
              <span>
                <b>Hands-free.</b> After an import, the app checks VICIdial, enriches the leads that are left (never past the
                monthly limit above) and prepares the export batch. The one step left for a person is an admin approving
                the batch. Switched off, an admin approves each enrichment run and someone makes the batch.
              </span>
            </label>
            <label style="display:flex;gap:10px;align-items:flex-start">
              <input type="hidden" name="autoApproveShown" value="1" />
              <input type="checkbox" name="autoApprove" value="1" checked={settings.autoApprove} style="margin-top:3px" />
              <span>
                <b>Approve leads automatically.</b> A lead that was looked up in VICIdial and enriched is approved by itself,
                within a minute. A business Google lists as permanently closed is rejected. Review is then only for leads
                someone marked as needing info. Switched off, a reviewer approves every lead.
              </span>
            </label>
            <label style="display:flex;gap:10px;align-items:flex-start">
              <input type="hidden" name="categoryCheckShown" value="1" />
              <input type="checkbox" name="categoryCheck" value="1" checked={settings.categoryCheck} style="margin-top:3px" />
              <span>
                <b>Split each export by industry.</b> A scrape's approved leads are put into one batch per industry, so each can
                be loaded into its own VICIdial list: Fitness, Wellness, Beauty, Plumbing HVAC, Pet care, Medical imaging.
                Leads that fit none go into a batch named Other, which is not sent for approval by itself, and leads of an
                approved franchise or corporate brand get a batch of their own. Switched off, every approved lead of a
                scrape goes into the one batch. Brands and blocked words are on the <a href="/filters">Lead filters page</a>.
              </span>
            </label>
            <label>
              VICIdial lists kept as do-not-call lists (list IDs, one per line). A lead whose number is found in one of these is
              blocked as DNC. Saving re-sorts the leads already looked up.
              <textarea id="vicidnc" name="viciDncListIds" rows={5}>
                {settings.viciDncListIds.join("\n")}
              </textarea>
            </label>
            <label>
              Shared websites (one per line). A match on these never counts as a duplicate.
              <textarea id="shared" name="sharedDomains" rows={8}>
                {settings.sharedDomains.join("\n")}
              </textarea>
            </label>
          </div>
          <div class="card-f">
            <span class="fill muted small">Saved rules apply to the next import.</span>
            <button class="primary" type="submit">
              Save settings
            </button>
          </div>
        </form>
        <div class="card">
          <h2>Set on the server</h2>
          <p class="muted small">These come from environment variables and cannot be changed from this page.</p>
          <dl class="kv">
            <dt>External writes</dt>
            <dd>{config.externalWritesEnabled ? "ON" : "OFF"} (no outside system is connected in this build)</dd>
            <dt>Two-person approval</dt>
            <dd>{config.requireSecondApprover ? "ON: the requester cannot approve their own request" : "OFF: an admin may approve their own request"}</dd>
            <dt>Upload limit</dt>
            <dd>
              {Math.round(config.maxUploadBytes / 1024 / 1024)} MB, {count(config.maxImportRows)} rows per file
            </dd>
          </dl>
        </div>
        <div class="card" style="display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap">
          <div style="display:grid;gap:2px">
            <strong>Who can sign in</strong>
            <span class="muted small">Invites, roles and deactivating accounts are on the Users page.</span>
          </div>
          <a class="btn" href="/users">
            Open Users
          </a>
        </div>
        <form method="post" action="/settings/start-over" class="card" style="display:grid;gap:10px">
          <Csrf session={c.get("session")} />
          <strong>Start over</strong>
          <span class="small" style="text-wrap:pretty">
            Removes all {count(reset.imports)} import(s), {count(reset.leads)} lead(s), {count(reset.enrichRuns)} enrichment run(s) and{" "}
            {count(reset.batches)} export batch(es), with their approvals and job history, so the pipeline is empty again from step 1.
            Accounts, settings, the audit log and uploaded DNC and VICIdial / Close files are kept. Nothing is changed in
            Octoparse, Apify or VICIdial. <b>This cannot be undone</b>, and money already spent on enrichment is not returned.
          </span>
          <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
            <input type="text" name="confirm" placeholder="Type START OVER" autocomplete="off" required style="max-width:220px" aria-label="Type START OVER to confirm" />
            <button class="danger" type="submit">
              Clear everything and start over
            </button>
          </div>
        </form>
      </Page>,
    );
  });

  app.post("/settings/start-over", async (c) => {
    const session = need(c, "admin");
    if (str(c.get("form"), "confirm").trim().toUpperCase() !== "START OVER") {
      return c.redirect("/settings?err=Nothing+was+removed.+Type+START+OVER+in+the+box+to+confirm.", 303);
    }
    try {
      const gone = await startOver(db, session.user);
      return ok(c, "/imports", `Started over: ${count(gone.imports)} import(s) and ${count(gone.leads)} lead(s) were removed. Begin again at step 1, Scrape, or upload a file here.`);
    } catch (error) {
      if (!(error instanceof ResetError)) throw error;
      return c.redirect(`/settings?err=${encodeURIComponent(error.message)}`, 303);
    }
  });

  app.post("/settings", async (c) => {
    const session = need(c, "admin");
    const form = c.get("form");
    const current = await loadSettings(db);
    const next = {
      dedupeKeys: list(form, "dedupeKeys"),
      requiredFields: list(form, "requiredFields"),
      defaultCountry: str(form, "defaultCountry"),
      sharedDomains: str(form, "sharedDomains").split(/\r?\n/),
      // A form without these fields leaves the limits as they are.
      enrichMonthlyCapUsd: str(form, "enrichMonthlyCapUsd") ? Number(str(form, "enrichMonthlyCapUsd")) : current.enrichMonthlyCapUsd,
      enrichMaxPerLeadUsd: str(form, "enrichMaxPerLeadUsd") ? Number(str(form, "enrichMaxPerLeadUsd")) : current.enrichMaxPerLeadUsd,
      enrichReviewsPerLead: str(form, "enrichReviewsPerLead") !== "" ? Number(str(form, "enrichReviewsPerLead")) : current.enrichReviewsPerLead,
      enrichMinReviews: str(form, "enrichMinReviews") !== "" ? Number(str(form, "enrichMinReviews")) : current.enrichMinReviews,
      // An unticked box is not sent, so the hidden field says the box was on the form.
      enrichContacts: "enrichContactsShown" in form ? "enrichContacts" in form : current.enrichContacts,
      enrichPeople: "enrichPeopleShown" in form ? "enrichPeople" in form : current.enrichPeople,
      handsFree: "handsFreeShown" in form ? "handsFree" in form : current.handsFree,
      autoApprove: "autoApproveShown" in form ? "autoApprove" in form : current.autoApprove,
      categoryCheck: "categoryCheckShown" in form ? "categoryCheck" in form : current.categoryCheck,
      // Changed on the Lead filters page.
      blockedWords: current.blockedWords,
      viciDncListIds: "viciDncListIds" in form ? str(form, "viciDncListIds").split(/[\s,]+/) : current.viciDncListIds,
    } as unknown as Settings;
    let saved: Settings;
    try {
      saved = await saveSettings(db, next, session.user.id);
    } catch {
      return c.redirect("/settings?err=Those+settings+are+not+valid.+The+country+must+be+a+two-letter+code+such+as+US,+the+enrichment+limits+must+be+numbers,+and+VICIdial+list+IDs+are+digits+only.", 303);
    }
    await logAudit(db, session.user, "settings.changed", null, saved);
    const dnc = await applyViciDncLists(db);
    const moved = dnc.blocked + dnc.released;
    return ok(
      c,
      "/settings",
      `Settings saved. They apply to the next import.${moved > 0 ? ` ${count(dnc.blocked)} lead(s) newly blocked as DNC and ${count(dnc.released)} released, from the VICIdial list change.` : ""}`,
    );
  });

  app.get("/account", (c) => {
    const session = c.get("session");
    return render(
      c,
      <Page c={c} title="Your account" active="" sub={`${session.user.name} · ${session.user.email} · ${session.user.role}`}>
        <form method="post" action="/account/password" class="card" style="max-width:460px">
          <Csrf session={session} />
          <h2>Change password</h2>
          <p>
            <label for="current">Current password</label>
            <input id="current" type="password" name="current" required autocomplete="current-password" />
          </p>
          <p>
            <label for="next">New password (10+ characters)</label>
            <input id="next" type="password" name="next" required minlength={10} autocomplete="new-password" />
          </p>
          <button class="primary" type="submit">
            Change password
          </button>
        </form>
      </Page>,
    );
  });

  app.post("/account/password", async (c) => {
    const form = c.get("form");
    await changeOwnPassword(db, c.get("session"), str(form, "current"), str(form, "next"));
    return ok(c, "/account", "Password changed. Other browsers signed in to your account were signed out.");
  });
}
