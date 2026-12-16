import { addBrand, DECISIONS, heldCounts, KINDS, loadBrands, notThisBrand, saveBlockedWords, saveBrand, type FilterResult } from "../../filters.js";
import { loadSettings } from "../../settings.js";
import { can, idParam, need, ok, refererPath, str, type App, type Deps } from "../http.js";
import { count, Csrf, Page, render } from "../views.js";

// What saving a rule did to the leads, in words.
function moved(result: FilterResult): string {
  const parts = [
    ...(result.released > 0 ? [`${count(result.released)} lead(s) were released and go on as usual`] : []),
    ...(result.brand > 0 ? [`${count(result.brand)} lead(s) are now held for a brand`] : []),
    ...(result.word > 0 ? [`${count(result.word)} lead(s) are now held for a blocked word`] : []),
  ];
  return parts.length > 0 ? ` ${parts.join(", ")}.` : " No lead in the app was affected.";
}

// The rules that keep a lead from being worked (Alonso's review of EricahTestList2, 16 Dec 2026).
// Everyone can read them; only an admin changes them, because approving a brand sends its leads
// on to paid enrichment.
export function registerFilterRoutes(app: App, { db }: Deps): void {
  app.get("/filters", async (c) => {
    const session = c.get("session");
    const admin = can(session, "admin");
    const brands = await loadBrands(db);
    const held = await heldCounts(db);
    const words = (await loadSettings(db)).blockedWords;
    const n = (id: number) => held.brands.get(id) ?? 0;
    const heldForBrands = [...held.brands.values()].reduce((sum, value) => sum + value, 0);
    const waiting = brands.filter((brand) => brand.decision === "undecided").length;
    // The brands that hold leads come first: those are the decisions that matter now.
    const rows = [...brands].sort((a, b) => n(b.id) - n(a.id) || a.name.localeCompare(b.name));

    return render(
      c,
      <Page
        c={c}
        title="Lead filters"
        active="filters"
        crumb="Lead filters"
        sub="Which leads are not worked. The filters run right after an import, so a held lead is not looked up, not enriched and costs nothing. They run again when enrichment brings Google's own details."
      >
        <div class="tiles">
          <div>
            <span>Held for a brand</span>
            <strong>
              <a href="/not-eligible?why=brand">{count(heldForBrands)}</a>
            </strong>
          </div>
          <div>
            <span>Held for a blocked word</span>
            <strong>
              <a href="/not-eligible?why=word">{count(held.words)}</a>
            </strong>
          </div>
          <div>
            <span>Brands waiting for a decision</span>
            <strong>{count(waiting)}</strong>
          </div>
        </div>

        <form method="post" action="/filters/words" class="card" style="display:grid;gap:10px">
          <Csrf session={session} />
          <h2 style="margin:0">1. Blocked words</h2>
          <span class="muted small">
            A lead with one of these anywhere in its business name, its category or its website is never enriched or exported, even when
            its brand is approved. Part of a longer word counts too: holistic also finds Wholistic.
          </span>
          <textarea name="words" rows={3} aria-label="Blocked words, one per line" readonly={!admin} style="min-height:80px;max-width:420px">
            {words.join("\n")}
          </textarea>
          {admin ? (
            <div>
              <button class="sm" type="submit">
                Save words
              </button>
            </div>
          ) : null}
        </form>

        <div class="card flush">
          <div class="card-h">
            <div style="display:grid;gap:4px">
              <h2 style="margin:0">2. Franchise and corporate brands</h2>
              <span class="muted small">
                A lead is taken for one of these when its name holds the brand's name, or its website is the brand's own. Its leads are held
                until the brand is approved. Approving a brand sends its held leads on to the VICIdial check and paid enrichment, and they
                are exported in a batch of their own.
              </span>
            </div>
          </div>
          <div class="scroll">
            <table>
              <thead>
                <tr>
                  <th>Brand</th>
                  <th>Looks for</th>
                  <th>Leads held</th>
                  <th>Decision</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((brand) => {
                  const form = `brand-${brand.id}`;
                  const nothing = !brand.names && !brand.sites;
                  return (
                    <tr data-brand={brand.name}>
                      <td>
                        <strong>{brand.name}</strong>
                        <div class="tiny muted">{KINDS.find(([key]) => key === brand.kind)![1]}</div>
                      </td>
                      <td class="small" style="max-width:360px;white-space:normal">
                        {nothing ? (
                          <span class="chip warn">Catches nothing yet: needs names or websites</span>
                        ) : (
                          <span class="muted">
                            {[...brand.names.split("\n").filter(Boolean).map((line) => (line.startsWith("=") ? `exactly "${line.slice(1).trim()}"` : `"${line}"`)), ...brand.sites.split("\n").filter(Boolean)].join(", ")}
                          </span>
                        )}
                        {admin ? (
                          <details style="margin-top:4px">
                            <summary class="tiny" style="cursor:pointer">
                              Change
                            </summary>
                            <div style="display:grid;gap:8px;margin-top:8px">
                              <label>
                                Names, one per line. Start a line with = when it has to be the whole name.
                                <textarea form={form} name="names" rows={3} style="min-height:70px">
                                  {brand.names}
                                </textarea>
                              </label>
                              <label>
                                The brand's own websites, one per line
                                <textarea form={form} name="sites" rows={2} style="min-height:50px">
                                  {brand.sites}
                                </textarea>
                              </label>
                              <label>
                                Kind
                                <select form={form} name="kind">
                                  {KINDS.map(([key, text]) => (
                                    <option value={key} selected={key === brand.kind}>
                                      {text}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            </div>
                          </details>
                        ) : null}
                      </td>
                      <td>{n(brand.id) > 0 ? <a href={`/not-eligible?why=brand&brand=${brand.id}`}>{count(n(brand.id))}</a> : <span class="muted">0</span>}</td>
                      <td>
                        {admin ? (
                          <form id={form} method="post" action={`/filters/brands/${brand.id}`} style="display:flex;gap:8px;align-items:center">
                            <Csrf session={session} />
                            <select name="decision" aria-label={`Decision for ${brand.name}`} style="min-width:200px">
                              {DECISIONS.map(([key, text]) => (
                                <option value={key} selected={key === brand.decision}>
                                  {text}
                                </option>
                              ))}
                            </select>
                            <button class="sm" type="submit">
                              Save
                            </button>
                          </form>
                        ) : (
                          <span class={`chip${brand.decision === "approved" ? " ok" : brand.decision === "never" ? " bad" : ""}`}>{DECISIONS.find(([key]) => key === brand.decision)![1]}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {admin ? (
          <form method="post" action="/filters/brands" class="card" style="display:grid;gap:12px">
            <Csrf session={session} />
            <h2 style="margin:0">Add a brand</h2>
            <div class="row">
              <label>
                Brand
                <input type="text" name="name" required placeholder="The NOW Massage" />
              </label>
              <label>
                Kind
                <select name="kind">
                  {KINDS.map(([key, text]) => (
                    <option value={key}>{text}</option>
                  ))}
                </select>
              </label>
            </div>
            <div class="row">
              <label>
                Names to look for, one per line (empty: the brand's name)
                <textarea name="names" rows={2} style="min-height:60px"></textarea>
              </label>
              <label>
                The brand's own websites, one per line
                <textarea name="sites" rows={2} style="min-height:60px" placeholder="thenowmassage.com"></textarea>
              </label>
            </div>
            <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap">
              <button class="primary" type="submit">
                Add brand
              </button>
              <span class="muted small">Its leads already in the app that were not exported yet are held at once.</span>
            </div>
          </form>
        ) : null}
      </Page>,
    );
  });

  app.post("/filters/words", async (c) => {
    const session = need(c, "admin");
    const result = await saveBlockedWords(db, { user: session.user, words: str(c.get("form"), "words").split(/\r?\n/) });
    return ok(c, "/filters", `Blocked words saved.${moved(result)}`);
  });

  app.post("/filters/brands", async (c) => {
    const session = need(c, "admin");
    const form = c.get("form");
    const name = str(form, "name");
    const result = await addBrand(db, { user: session.user, name, kind: str(form, "kind"), names: str(form, "names"), sites: str(form, "sites") });
    return ok(c, "/filters", `${name} was added.${moved(result)}`);
  });

  app.post("/filters/brands/:id", async (c) => {
    const session = need(c, "admin");
    const form = c.get("form");
    const { name, result } = await saveBrand(db, { user: session.user, id: idParam(c), decision: str(form, "decision"), kind: str(form, "kind"), names: str(form, "names"), sites: str(form, "sites") });
    return ok(c, "/filters", `${name} saved.${moved(result)}`);
  });

  app.post("/filters/leads/:id/not-this-brand", async (c) => {
    const session = need(c, "admin");
    const name = await notThisBrand(db, { user: session.user, leadId: idParam(c) });
    return ok(c, refererPath(c, "/not-eligible?why=brand"), `${name} is no longer taken for a brand and goes on as a normal lead.`);
  });
}
