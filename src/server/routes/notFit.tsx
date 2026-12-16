import { notEligible, REASONS, shownCategory, type Reason } from "../../notFit.js";
import { putBackNotPicked } from "../../enrich.js";
import { loadBrands } from "../../filters.js";
import { can, need, ok, str, type App, type Deps } from "../http.js";
import { count, Csrf, Page, render } from "../views.js";

const PAGE_SIZE = 100;

// What each group means, in a sentence, and whether its leads could be of use later.
const ABOUT: Record<Reason, string> = {
  brand: "The business is a location of a brand on the Lead filters page, so it was held before any money was spent on it. Approve the brand there and its leads go on as usual.",
  word: "The business mentions holistic or Reiki (or another word on the Lead filters page) in its name, category or website. These are never enriched or exported.",
  vici: "The phone number is already in a VICIdial list, so the lead was not added again. Nothing to do: your dialer already has it.",
  dnc: "The number is on one of the lists kept as do-not-call lists. These can never be approved or exported.",
  duplicate: "The same business (same Google place or phone number) came in before, in this file or an earlier one.",
  close: "The number is in an uploaded Close export, so the lead is already known to sales.",
  invalid: "A required detail is missing or not usable, most often the phone number.",
  reviews: "Fewer Google reviews than the minimum in Settings. They may qualify later as they collect reviews; a reviewer can approve one from the Rejected tab.",
  closed: "Google lists the business as permanently closed.",
  rejected: "A reviewer rejected the lead, with the reason shown.",
  unpicked: "Left unticked on the Enrich page when the rest of their scrape was enriched (beauty salons in a massage scrape). \"Put them back\" returns them to the Enrich page, where they wait for enrichment again.",
  category: "The category belongs to none of the industries the team works (a hotel, a store). These are still on their way: at export they go into a batch of their own named Other, which is not sent for approval by itself.",
};

// "Not eligible": every lead that was set aside, organized by the reason, in one place. Reading
// only, with one exception: the leads left unticked on the Enrich page can be put back.
export function registerNotFitRoutes(app: App, { db }: Deps): void {
  // The first version of this page listed only the category group.
  app.get("/not-a-fit", (c) => c.redirect("/not-eligible?why=category", 303));

  app.post("/not-eligible/put-back", async (c) => {
    const session = need(c, "reviewer");
    const form = c.get("form");
    const runId = Number(str(form, "run") || str(form, "import_id")) || null;
    const n = await putBackNotPicked(db, { user: session.user, runId });
    return ok(c, "/enrich", n > 0 ? `${count(n)} lead(s) were put back and wait for enrichment again.` : "No lead was set aside for an unticked category, so nothing changed.");
  });

  app.get("/not-eligible", async (c) => {
    const session = c.get("session");
    const found = await notEligible(db);
    const asked = c.req.query("why") ?? "";
    const why: Reason | null = REASONS.some(([key]) => key === asked) ? (asked as Reason) : null;
    const run = Number(c.req.query("run")) || 0;
    const page = Math.max(1, Number(c.req.query("page")) || 1);
    const inScrape = found.leads.filter((lead) => !run || lead.run_id === run);
    // The leads of one brand, from the Lead filters page.
    const brand = why === "brand" ? (await loadBrands(db)).find((item) => item.id === Number(c.req.query("brand"))) ?? null : null;
    const shown = inScrape.filter((lead) => (!why || lead.reason === why) && (!brand || lead.filter_brand === brand.id));
    const counts = new Map<Reason, number>(REASONS.map(([key]) => [key, 0]));
    for (const lead of inScrape) counts.set(lead.reason, (counts.get(lead.reason) ?? 0) + 1);
    const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
    const current = Math.min(page, pages);
    const rows = shown.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
    const scrapeName = (name: string) => name.replace(/^Octoparse: /, "");
    const label = (reason: Reason) => REASONS.find(([key]) => key === reason)![1];
    const link = (change: Record<string, string | null>) => {
      const params = new URLSearchParams();
      const next: Record<string, string | null> = { why, run: run ? String(run) : null, ...change };
      if (brand && next.why === "brand" && !("why" in change)) next.brand = String(brand.id);
      for (const [key, value] of Object.entries(next)) if (value) params.set(key, value);
      const text = params.toString();
      return text ? `/not-eligible?${text}` : "/not-eligible";
    };

    return render(
      c,
      <Page
        c={c}
        title="Not eligible"
        active="noteligible"
        crumb="Not eligible"
        sub="Every scraped lead that was not sent on, organized by the reason. Nothing is deleted: they stay here in case they are useful later."
      >
        <div class="tiles">
          <div>
            <span>{run ? "Not eligible in this scrape" : "Not eligible, all scrapes"}</span>
            <strong>{count(inScrape.length)}</strong>
          </div>
          {REASONS.filter(([key]) => (counts.get(key) ?? 0) > 0)
            .sort((a, b) => (counts.get(b[0]) ?? 0) - (counts.get(a[0]) ?? 0))
            .slice(0, 3)
            .map(([key, text]) => (
              <div>
                <span>{text}</span>
                <strong>
                  <a href={link({ why: key, page: null })}>{count(counts.get(key) ?? 0)}</a>
                </strong>
              </div>
            ))}
        </div>

        {found.leads.length === 0 ? (
          <div class="card">
            <div class="empty">No lead has been set aside yet.</div>
          </div>
        ) : (
          <>
            <form method="get" action="/not-eligible" class="card" style="display:flex;gap:12px;align-items:flex-end;flex-wrap:wrap">
              {why ? <input type="hidden" name="why" value={why} /> : null}
              <label style="flex:1;min-width:260px">
                Scrape
                <select name="run" onchange="this.form.submit()">
                  <option value="">All scrapes ({count(found.leads.length)})</option>
                  {found.scrapes.map((item) => (
                    <option value={String(item.runId)} selected={item.runId === run}>
                      {scrapeName(item.name)} · import #{item.runId} ({count(item.leads)})
                    </option>
                  ))}
                </select>
              </label>
              <noscript>
                <button type="submit">Show</button>
              </noscript>
            </form>

            <div class="card flush">
              <div class="card-h" style="flex-wrap:wrap;gap:8px">
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <a class={`chip${why ? "" : " ok"}`} href={link({ why: null, page: null })}>
                    All {count(inScrape.length)}
                  </a>
                  {REASONS.filter(([key]) => (counts.get(key) ?? 0) > 0 || key === why).map(([key, text]) => (
                    <a class={`chip${why === key ? " ok" : ""}`} href={link({ why: key, page: null })}>
                      {text} {count(counts.get(key) ?? 0)}
                    </a>
                  ))}
                </div>
              </div>
              {why ? (
                <div class="pad small muted" style="padding-top:12px;padding-bottom:12px;border-bottom:1px solid var(--line)">
                  {ABOUT[why]}
                  {why === "brand" || why === "word" ? (
                    <div style="margin-top:6px">
                      {brand ? (
                        <>
                          Showing <b>{brand.name}</b> only. <a href={link({ why: "brand", page: null })}>Show every brand</a> ·{" "}
                        </>
                      ) : null}
                      <a href="/filters">Open Lead filters</a>
                    </div>
                  ) : null}
                  {why === "unpicked" && shown.length > 0 && can(session, "reviewer") ? (
                    <form method="post" action="/not-eligible/put-back" style="margin-top:10px">
                      <Csrf session={session} />
                      {run ? <input type="hidden" name="run" value={String(run)} /> : null}
                      <button class="primary sm" type="submit">
                        Put {shown.length === 1 ? "this lead" : `these ${count(shown.length)} leads`} back
                      </button>
                    </form>
                  ) : null}
                </div>
              ) : null}
              {rows.length === 0 ? (
                <div class="empty">No lead in this group.</div>
              ) : (
                <div class="scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Business</th>
                        <th>Category</th>
                        <th>Where</th>
                        <th>Scrape</th>
                        <th>Why it was set aside</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((lead) => (
                        <tr>
                          <td>
                            <a href={`/leads/${lead.id}`} style="font-weight:600">
                              {lead.business_name || "No name"}
                            </a>
                            {lead.phone ? <div class="tiny muted">{lead.phone}</div> : null}
                          </td>
                          <td>{shownCategory(lead) || <span class="muted">—</span>}</td>
                          <td class="muted">{[lead.city, lead.region].filter(Boolean).join(", ") || "—"}</td>
                          <td class="small">{scrapeName(lead.source_name)}</td>
                          <td class="small" style="max-width:340px;white-space:normal">
                            <b>{label(lead.reason)}</b>
                            {lead.detail ? <div class="tiny muted">{lead.detail}</div> : null}
                            {lead.reason === "brand" && can(session, "admin") ? (
                              <form method="post" action={`/filters/leads/${lead.id}/not-this-brand`} class="inline">
                                <Csrf session={session} />
                                <button class="link" type="submit" title="For a local business that only shares the name. It goes on as a normal lead.">
                                  Not this brand, let it through
                                </button>
                              </form>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {pages > 1 ? (
                <div class="card-f">
                  <span class="fill muted small">
                    Page {count(current)} of {count(pages)} · {count(shown.length)} lead(s)
                  </span>
                  {current > 1 ? (
                    <a class="small" href={link({ page: String(current - 1) })}>
                      Previous
                    </a>
                  ) : null}
                  {current < pages ? (
                    <a class="small" href={link({ page: String(current + 1) })}>
                      Next
                    </a>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        )}
      </Page>,
    );
  });
}
