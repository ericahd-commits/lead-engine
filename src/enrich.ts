import { CONTACTS_PRICE_USD, getEnrichmentItems, getEnrichmentRun, PERSON_PRICE_USD, REVIEW_PRICE_USD, startEnrichment, type EnrichTarget } from "./adapters/apify.js";
import type { FetchLike } from "./adapters/octoparse.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";
import { applyFilters } from "./filters.js";
import { assertApproved, snapshotHash } from "./gate.js";
import { normalizeDomain, normalizeEmail, normalizePhone } from "./pipeline/normalize.js";
import { loadSettings, type Settings } from "./settings.js";
import { industryOf, judgeTopic, topicByKey, topicFor, TOPICS, type Topic, type TopicVerdict } from "./topics.js";

export class EnrichError extends Error {}

type User = { id: number; email: string };

export type EnrichRun = {
  id: number;
  status: "awaiting_approval" | "approved" | "running" | "done" | "failed" | "cancelled";
  lead_count: number;
  max_cost_usd: number;
  actual_cost_usd: number | null;
  external_run_id: string | null;
  dataset_id: string | null;
  summary_json: EnrichSummary | null;
  error: string | null;
  requested_by: number;
  // Started by the app itself in hands-free mode, with no per-run approval.
  auto: boolean;
  reviews_per_lead: number;
  // The contact add-ons this run pays for, as Settings had them when it was asked for.
  contacts: boolean;
  people: boolean;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
};

// The most one lead can cost: the place, its contacts and a named person, plus every review read.
export const APIFY_MIN_RUN_LIMIT_USD = 0.5;
// The per-lead amount in Settings is the price with both contact add-ons; one that is switched
// off is taken off it.
export const perLeadMaxUsd = (settings: Pick<Settings, "enrichMaxPerLeadUsd" | "enrichReviewsPerLead" | "enrichContacts" | "enrichPeople">) =>
  Math.max(0.001, settings.enrichMaxPerLeadUsd - (settings.enrichContacts ? 0 : CONTACTS_PRICE_USD) - (settings.enrichPeople ? 0 : PERSON_PRICE_USD)) +
  settings.enrichReviewsPerLead * REVIEW_PRICE_USD;

/** What a lookup reads besides the place itself, in words for the pages. */
export const addOnsLine = (on: { contacts: boolean; people: boolean }): string =>
  on.contacts && on.people
    ? "The business email and social links are read, and one owner or executive is looked for"
    : on.contacts
      ? "The business email and social links are read. No owner or executive is looked for (switched off in Settings)"
      : on.people
        ? "One owner or executive is looked for. The business email and social links are not read (switched off in Settings)"
        : "No business email, social links or owner are read (both switched off in Settings)";

export type EnrichSummary = {
  matched: number;
  mismatch: number;
  notFound: number;
  // Leads the run never reached (it was stopped early). They can go into another run.
  notReached: number;
  withEmail: number;
  withSocial: number;
  withContact: number;
  contactsDiscarded: number;
  closed: number;
  // Leads whose Google reviews were read (absent on runs from before reviews were read).
  withReviews?: number;
};

// Leads that passed the duplicate and DNC checks and were not held back. Duplicates, invalid
// rows and leads already in VICIdial or Close are never paid for.
const ELIGIBLE = `l.status IN ('in_review', 'approved')
  AND NOT EXISTS (SELECT 1 FROM lead_enrichment e WHERE e.lead_id = l.id)
  AND NOT EXISTS (SELECT 1 FROM enrich_run_leads x JOIN enrich_runs r ON r.id = x.run_id
                  WHERE x.lead_id = l.id AND r.status IN ('awaiting_approval', 'approved', 'running'))`;

// The number of Google reviews in the scraped row, read from the columns the scrapers use for it
// (Octoparse's Google Maps template calls it "Reviews"; seen on the live account on 3 Dec 2026).
// NULL when the file has no such column or the cell is not a whole number, so it cannot be told.
const SCRAPED_REVIEWS = `(SELECT CASE WHEN v.text ~ '^[[:space:]]*[0-9][0-9,]{0,8}[[:space:]]*$' THEN replace(btrim(v.text), ',', '')::int END
    FROM raw_records w,
         LATERAL (SELECT coalesce(w.payload_json->>'Reviews', w.payload_json->>'Review_count', w.payload_json->>'Reviews_count',
                                  w.payload_json->>'reviewsCount', w.payload_json->>'GOOGLE_REVIEWSCOUNT') AS text) v
   WHERE w.id = l.source_record_id)`;

export const fewReviewsReason = (min: number, has: number) => `Fewer than ${min} Google reviews (it has ${has}).`;

/**
 * The minimum-reviews rule, before any money is spent: a lead waiting for enrichment whose
 * scraped row says it has fewer Google reviews than the minimum is rejected with that reason
 * (a reviewer can still approve it from the Rejected tab). A lead whose row does not say is left
 * alone; it is judged after enrichment, by the count Google returns. Returns how many were rejected.
 */
export async function holdLowReviewLeads(db: Db): Promise<number> {
  const min = (await loadSettings(db)).enrichMinReviews;
  if (min <= 0) return 0;
  const held = await many<{ id: number }>(
    db,
    `UPDATE leads l SET status = 'rejected', status_reason = 'Fewer than ${min} Google reviews (it has ' || x.reviews || ').', updated_at = now()
       FROM (SELECT l.id, ${SCRAPED_REVIEWS} AS reviews FROM leads l WHERE l.status = 'in_review' AND ${ELIGIBLE}) x
      WHERE x.id = l.id AND x.reviews < ${min}
      RETURNING l.id`,
  );
  if (held.length > 0) await logAudit(db, "system", "enrich.few_reviews_rejected", null, { count: held.length, minReviews: min, leads: held.map((row) => row.id) });
  return held.length;
}

// The minimum-reviews rule as the Checks page shows it.
export type ReviewRuleState = { min: number; passed: number; unknown: number; rejected: number };

export async function reviewRuleState(db: Db, runId: number | null = null): Promise<ReviewRuleState> {
  const min = (await loadSettings(db)).enrichMinReviews;
  const row = await one<{ passed: number; unknown: number; rejected: number }>(
    db,
    `SELECT (count(*) FILTER (WHERE x.waiting AND x.reviews >= ${min}))::int AS passed,
            (count(*) FILTER (WHERE x.waiting AND x.reviews IS NULL))::int AS unknown,
            (count(*) FILTER (WHERE x.few))::int AS rejected
       FROM (SELECT l.status = 'in_review' AND ${ELIGIBLE} AS waiting,
                    l.status = 'rejected' AND l.status_reason LIKE 'Fewer than % Google reviews%' AS few,
                    ${SCRAPED_REVIEWS} AS reviews
               FROM leads l WHERE l.status IN ('in_review', 'rejected') AND ($1::int IS NULL OR l.run_id = $1::int)) x`,
    [runId],
  );
  return { min, passed: row?.passed ?? 0, unknown: row?.unknown ?? 0, rejected: row?.rejected ?? 0 };
}

export async function countEligible(db: Db, importId: number | null): Promise<number> {
  const row = await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM leads l WHERE ${ELIGIBLE} AND ($1::int IS NULL OR l.run_id = $1::int)`, [importId]);
  return row?.n ?? 0;
}

export type WaitingScrape = {
  id: number;
  name: string;
  n: number;
  // The industry the scrape was looking for, read from its name (topics.ts). Null: a mixed file.
  topic: Topic | null;
  // What the scraped Google category says each waiting lead is: on = it fits the scrape's
  // industry (for a mixed file: it fits one of the industries), off = it is something else,
  // unknown = the file gave it no category.
  kinds: Record<TopicVerdict, number>;
  // The fitting leads by industry, largest first. One entry for a scrape with an industry;
  // for a mixed file, one for each industry found in it.
  mix: { key: string; label: string; name: string; n: number }[];
};

// The waiting leads by the scrape they came from, each lead judged by its scraped category
// against the industry its own scrape was looking for (4 Dec 2026: every industry, not only
// beauty). A mixed file (an upload of several cities, say) has no industry of its own, so its
// leads are sorted by the industry each one belongs to. Enrichment has not run yet, so only the
// scraped category and the name can be used here.
export async function eligibleByImport(db: Db): Promise<WaitingScrape[]> {
  const rows = await many<{ id: number; name: string; business_name: string | null; category: string | null }>(
    db,
    `SELECT r.id, s.name, l.business_name, l.category FROM leads l JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
     WHERE ${ELIGIBLE} ORDER BY r.id DESC, l.id`,
  );
  const scrapes = new Map<number, WaitingScrape>();
  for (const row of rows) {
    let scrape = scrapes.get(row.id);
    if (!scrape) {
      if (scrapes.size >= 100) continue;
      scrape = { id: row.id, name: row.name, n: 0, topic: topicFor(row.name), kinds: { on: 0, off: 0, unknown: 0 }, mix: [] };
      scrapes.set(row.id, scrape);
    }
    scrape.n += 1;
    const lead = { categories: [row.category], name: row.business_name };
    const industry = scrape.topic ?? industryOf(lead);
    // With no industry found, any topic tells whether the lead has a category at all.
    const verdict = scrape.topic ? judgeTopic(scrape.topic, lead) : industry ? "on" : judgeTopic(TOPICS[0]!, lead) === "unknown" ? "unknown" : "off";
    scrape.kinds[verdict] += 1;
    if (verdict !== "on" || !industry) continue;
    const entry = scrape.mix.find((item) => item.key === industry.key);
    if (entry) entry.n += 1;
    else scrape.mix.push({ key: industry.key, label: industry.label, name: industry.name, n: 1 });
  }
  for (const scrape of scrapes.values()) scrape.mix.sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  return [...scrapes.values()];
}

// The category as the waiting table and a run key it: trimmed, lower case, "" for none.
export function categoryKey(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}
const CATEGORY_KEY_SQL = "lower(btrim(coalesce(l.category, '')))";

// The reason on a lead whose category was not ticked when the rest of its scrape was enriched.
export const NOT_PICKED = "Category not picked for this scrape: ";

const NOT_PICKED_LABEL_SQL = "coalesce(nullif(btrim(l.category), ''), 'no category in the file')";

// Sends every lead of a scrape that is still waiting to Not eligible, with the same reason as an
// unticked category (asked for on 7 Dec 2026: a leftover lead or two kept the scrape's table on
// the Enrich page after its chosen categories were enriched). "Put them back" undoes it.
// keep: category keys whose leads stay waiting (asked for on 22 Dec 2026: sending a scrape's
// unwanted categories away took enriching something first). Nothing is enriched here.
export async function setAsideRest(db: Db, input: { user: User; runId: number; keep?: string[] | null }): Promise<number> {
  const keep = input.keep && input.keep.length > 0 ? [...new Set(input.keep.map(categoryKey))] : null;
  return await db.tx(async (tx) => {
    const aside = await many<{ id: number }>(
      tx,
      `UPDATE leads l SET status = 'rejected', status_reason = '${NOT_PICKED}' || ${NOT_PICKED_LABEL_SQL}, updated_at = now()
        WHERE l.status = 'in_review' AND ${ELIGIBLE} AND l.run_id = $1
          AND ($2::text[] IS NULL OR NOT (${CATEGORY_KEY_SQL} = ANY($2::text[]))) RETURNING l.id`,
      [input.runId, keep],
    );
    if (aside.length > 0) await logAudit(tx, input.user, "enrich.rest_set_aside", `run:${input.runId}`, { count: aside.length, kept: keep, leads: aside.map((row) => row.id) });
    return aside.length;
  });
}

// Undoes "send the unticked categories to Not eligible" (asked for on 7 Dec 2026, after a scrape
// was emptied that way by accident): the leads set aside with that reason, of one scrape or of
// every scrape, wait for enrichment again. Leads rejected for any other reason are not touched.
export async function putBackNotPicked(db: Db, input: { user: User; runId: number | null }): Promise<number> {
  return await db.tx(async (tx) => {
    const back = await many<{ id: number }>(
      tx,
      `UPDATE leads SET status = 'in_review', status_reason = NULL, updated_at = now()
        WHERE status = 'rejected' AND left(status_reason, ${NOT_PICKED.length}) = '${NOT_PICKED}' AND ($1::int IS NULL OR run_id = $1::int)
        RETURNING id`,
      [input.runId],
    );
    if (back.length > 0) await logAudit(tx, input.user, "enrich.categories_put_back", input.runId ? `run:${input.runId}` : "run:all", { count: back.length, leads: back.map((row) => row.id) });
    return back.length;
  });
}

// How many leads of each scrape are set aside as "category not picked".
export async function notPickedByScrape(db: Db): Promise<Map<number, number>> {
  const rows = await many<{ run_id: number; n: number }>(
    db,
    `SELECT run_id, count(*)::int AS n FROM leads WHERE status = 'rejected' AND left(status_reason, ${NOT_PICKED.length}) = '${NOT_PICKED}' GROUP BY run_id`,
  );
  return new Map(rows.map((row) => [row.run_id, row.n]));
}

export type WaitingCategory = {
  // The key a run is asked for; label is the category as written in the file.
  key: string;
  label: string;
  n: number;
  // The scrape (import) these leads came from.
  runId: number;
  // on = the category belongs to one of the industries (named in industry), off = to none of
  // them, unknown = the leads have no category.
  kind: TopicVerdict;
  industry: string | null;
};

// The waiting leads of each scrape sorted by the category in its scraped file, largest first.
// Asked for on 3 Dec 2026 as one table across every scrape; since 7 Dec 2026 each scrape has its
// own table, because the combined one was confusing next to the list of scrapes.
export async function eligibleByCategory(db: Db): Promise<WaitingCategory[]> {
  const rows = await many<{ run_id: number; key: string; label: string | null; n: number }>(
    db,
    `SELECT l.run_id, ${CATEGORY_KEY_SQL} AS key, min(btrim(l.category)) AS label, count(*)::int AS n
       FROM leads l WHERE ${ELIGIBLE} GROUP BY 1, 2 ORDER BY 1 DESC, 4 DESC, 2`,
  );
  return rows.map((row) => {
    const industry = industryOf({ categories: [row.label], name: null });
    return {
      key: row.key,
      label: row.label ?? "",
      n: row.n,
      runId: row.run_id,
      kind: industry ? "on" : row.key ? "off" : "unknown",
      industry: industry?.name ?? null,
    };
  });
}

// Which scrapes the leads of each run came from, so a run says what it enriched.
export async function enrichRunSources(db: Db): Promise<Map<number, { name: string; leads: number }[]>> {
  const rows = await many<{ run_id: number; name: string; leads: number }>(
    db,
    `SELECT x.run_id, s.name, count(*)::int AS leads
       FROM enrich_run_leads x JOIN leads l ON l.id = x.lead_id JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
      WHERE x.run_id IN (SELECT id FROM enrich_runs ORDER BY id DESC LIMIT 50)
      GROUP BY x.run_id, s.name ORDER BY x.run_id, count(*) DESC`,
  );
  const by = new Map<number, { name: string; leads: number }[]>();
  for (const row of rows) by.set(row.run_id, [...(by.get(row.run_id) ?? []), { name: row.name, leads: row.leads }]);
  return by;
}

// What this month's runs cost, counting a run that has not finished at its full limit.
export async function monthSpend(db: Db): Promise<number> {
  const row = await one<{ usd: number | null }>(
    db,
    `SELECT sum(CASE WHEN status IN ('done', 'failed') THEN coalesce(actual_cost_usd, max_cost_usd) ELSE max_cost_usd END)::float8 AS usd
     FROM enrich_runs
     WHERE status <> 'cancelled' AND NOT (status = 'failed' AND external_run_id IS NULL)
       AND created_at >= date_trunc('month', now())`,
  );
  return row?.usd ?? 0;
}

export const usd = (value: number) => `$${value.toFixed(2)}`;

export async function getEnrichRun(db: Db, runId: number): Promise<EnrichRun> {
  const run = await one<EnrichRun>(db, "SELECT * FROM enrich_runs WHERE id = $1", [runId]);
  if (!run) throw new EnrichError("That enrichment run does not exist.");
  return run;
}

async function runLeadIds(db: Db, runId: number): Promise<number[]> {
  return (await many<{ lead_id: number }>(db, "SELECT lead_id FROM enrich_run_leads WHERE run_id = $1 ORDER BY lead_id", [runId])).map((row) => row.lead_id);
}

// What an approval of a run covers: these leads, and no more than this much money.
export async function describeEnrichRun(db: Db, runId: number): Promise<{ hash: string; estimate: Record<string, unknown> }> {
  const run = await getEnrichRun(db, runId);
  const ids = await runLeadIds(db, runId);
  const settings = await loadSettings(db);
  return {
    hash: snapshotHash({ run: runId, leads: ids, max: run.max_cost_usd }),
    estimate: {
      leads: ids.length,
      service: "Apify, Google Maps Scraper",
      cost: `Up to ${usd(run.max_cost_usd)}. Apify is told to stop the run at that amount; most runs cost well under the limit.`,
      reviews: run.reviews_per_lead > 0 ? `Up to ${run.reviews_per_lead} newest Google reviews are read per lead` : "No reviews are read",
      contacts: addOnsLine(run),
      monthlyCap: `${usd(await monthSpend(db))} of ${usd(settings.enrichMonthlyCapUsd)} set aside this month, this run included`,
    },
  };
}

// Puts eligible leads into a run that waits for an admin. Nothing is sent or spent here.
export async function createEnrichRun(
  db: Db,
  // kind: a topic key (topics.ts) to enrich only the leads whose scraped category, or failing
  // that their name, says they are that kind of business. categories: category keys
  // (categoryKey) to enrich only the leads filed under those in their scraped file. Null: every
  // waiting lead of the choice.
  // setAsideOthers (with categories; asked for on 4 Dec 2026: a massage scrape also holds beauty
  // salons): the waiting leads of the same scrape(s) filed under a category that was not ticked
  // are rejected with that reason, so they leave the queue and are listed on the Not eligible
  // page. Since 7 Dec 2026 that includes the leads with no category, unless "No category in the
  // file" was ticked too: left waiting, one of them kept a scrape's whole table on the page.
  input: { user: User; importId: number | null; limit: number | null; kind?: string | null; categories?: string[] | null; setAsideOthers?: boolean; auto?: boolean },
): Promise<{ runId: number; leads: number; maxCostUsd: number; setAside: number }> {
  const settings = await loadSettings(db);
  // Held brands, blocked words and leads with too few reviews leave the queue first, so the run
  // is not made of them.
  await applyFilters(db);
  await holdLowReviewLeads(db);
  const limit = input.limit && input.limit > 0 ? Math.min(input.limit, 5000) : 5000;
  const topic = input.kind ? topicByKey(input.kind) : null;
  if (input.kind && !topic) throw new EnrichError(`"${input.kind}" is not a kind of business this app knows.`);
  const categories = input.categories && input.categories.length > 0 ? [...new Set(input.categories.map(categoryKey))] : null;
  return await db.tx(async (tx) => {
    const candidates = await many<{ id: number; business_name: string | null; category: string | null }>(
      tx,
      `SELECT l.id, l.business_name, l.category FROM leads l
        WHERE ${ELIGIBLE} AND ($1::int IS NULL OR l.run_id = $1::int) AND ($2::text[] IS NULL OR ${CATEGORY_KEY_SQL} = ANY($2::text[]))
        ORDER BY l.id${topic ? "" : ` LIMIT ${limit}`}`,
      [input.importId, categories],
    );
    const leads = topic
      ? candidates.filter((lead) => judgeTopic(topic, { categories: [lead.category], name: lead.business_name }) === "on").slice(0, limit)
      : candidates;
    if (leads.length === 0) {
      throw new EnrichError(
        topic && candidates.length > 0
          ? `None of the ${candidates.length} waiting lead(s) here has a scraped category that says ${topic.label}.`
          : categories
            ? "No waiting lead is filed under the ticked categories any more."
            : "There are no leads waiting to be enriched.",
      );
    }
    // Apify refuses a run whose spending limit is under $0.50 (seen live on 7 Dec 2026, a 37-lead
    // run: "max-total-charge-usd-below-minimum"), so a small run carries that limit. What it
    // actually costs is still per lead.
    const maxCostUsd = Math.max(APIFY_MIN_RUN_LIMIT_USD, Math.ceil(leads.length * perLeadMaxUsd(settings) * 100) / 100 + 0.01);
    const spent = await monthSpend(tx);
    if (spent + maxCostUsd > settings.enrichMonthlyCapUsd + 1e-9) {
      throw new EnrichError(
        `This run could cost up to ${usd(maxCostUsd)}, and ${usd(spent)} of this month's ${usd(settings.enrichMonthlyCapUsd)} limit is already set aside. Enrich fewer leads, or have an admin raise the limit in Settings.`,
      );
    }
    const run = await one<{ id: number }>(
      tx,
      "INSERT INTO enrich_runs (status, lead_count, max_cost_usd, requested_by, auto, reviews_per_lead, contacts, people) VALUES ($4, $1, $2, $3, $5, $6, $7, $8) RETURNING id",
      // A hands-free run needs no per-run approval: it is made ready to start.
      [leads.length, maxCostUsd, input.user.id, input.auto ? "approved" : "awaiting_approval", Boolean(input.auto), settings.enrichReviewsPerLead, settings.enrichContacts, settings.enrichPeople],
    );
    await tx.query("INSERT INTO enrich_run_leads (run_id, lead_id) SELECT $1, x::int FROM jsonb_array_elements_text($2::jsonb) AS x", [
      run!.id,
      JSON.stringify(leads.map((lead) => lead.id)),
    ]);
    await logAudit(tx, input.user, "enrich.requested", `enrich_run:${run!.id}`, { leads: leads.length, maxCostUsd, auto: Boolean(input.auto), reviewsPerLead: settings.enrichReviewsPerLead, importId: input.importId, kind: topic?.key ?? null, categories });
    let setAside = 0;
    if (categories && input.setAsideOthers) {
      const aside = await many<{ id: number }>(
        tx,
        `UPDATE leads l SET status = 'rejected', status_reason = '${NOT_PICKED}' || ${NOT_PICKED_LABEL_SQL}, updated_at = now()
          WHERE l.status = 'in_review' AND ${ELIGIBLE}
            AND l.run_id IN (SELECT DISTINCT p.run_id FROM enrich_run_leads x JOIN leads p ON p.id = x.lead_id WHERE x.run_id = $1)
            AND NOT (${CATEGORY_KEY_SQL} = ANY($2::text[]))
          RETURNING l.id`,
        [run!.id, categories],
      );
      setAside = aside.length;
      if (setAside > 0) await logAudit(tx, input.user, "enrich.categories_set_aside", `enrich_run:${run!.id}`, { count: setAside, kept: categories, leads: aside.map((row) => row.id) });
    }
    return { runId: run!.id, leads: leads.length, maxCostUsd, setAside };
  });
}

export async function cancelEnrichRun(db: Db, input: { user: User; runId: number }): Promise<void> {
  await db.tx(async (tx) => {
    const run = await getEnrichRun(tx, input.runId);
    if (run.status !== "awaiting_approval" && run.status !== "approved") throw new EnrichError("Only a run that has not started can be cancelled.");
    await tx.query("UPDATE enrich_runs SET status = 'cancelled', finished_at = now() WHERE id = $1", [run.id]);
    await tx.query(
      "UPDATE approvals SET status = 'void', decision_note = 'The run was cancelled.' WHERE subject_type = 'enrich_run' AND subject_id = $1 AND status IN ('pending', 'approved')",
      [run.id],
    );
    await logAudit(tx, input.user, "enrich.cancelled", `enrich_run:${run.id}`, {});
  });
}

type RunLead = {
  id: number;
  business_name: string | null;
  phone_e164: string | null;
  website_domain: string | null;
  address: string | null;
  city: string | null;
  region: string | null;
  postal_code: string | null;
  place_id: string | null;
};

async function runLeads(db: Db, runId: number): Promise<RunLead[]> {
  return await many<RunLead>(
    db,
    `SELECT l.id, l.business_name, l.phone_e164, l.website_domain, l.address, l.city, l.region, l.postal_code, l.place_id
     FROM enrich_run_leads x JOIN leads l ON l.id = x.lead_id WHERE x.run_id = $1 ORDER BY l.id`,
    [runId],
  );
}

const PLACE_ID = /^(ChIJ|GhIJ)[\w-]{23}$/;
const searchFor = (lead: RunLead) => [lead.business_name, lead.address, lead.city, lead.region].filter(Boolean).join(", ");

function targetOf(leads: RunLead[]): EnrichTarget {
  return {
    placeIds: leads.filter((lead) => lead.place_id && PLACE_ID.test(lead.place_id)).map((lead) => lead.place_id!),
    searches: leads.filter((lead) => !(lead.place_id && PLACE_ID.test(lead.place_id))).map(searchFor),
  };
}

// Starts the paid run, once. It passes with an admin's approval of exactly these leads and this
// limit, or, for a run the app made in hands-free mode, while that mode is still switched on in
// Settings (the monthly cap was checked when the run was made).
export async function startEnrichRun(
  db: Db,
  config: Pick<Config, "requireSecondApprover" | "apifyApiToken">,
  fetchImpl: FetchLike,
  input: { user: User; runId: number },
): Promise<void> {
  if (!config.apifyApiToken) throw new EnrichError("Apify is not connected (APIFY_API_TOKEN is not set). Nothing was started.");
  const run = await getEnrichRun(db, input.runId);
  if (run.status !== "approved") throw new EnrichError("This run is not waiting to be started.");
  const handsFree = run.auto && (await loadSettings(db)).handsFree;
  const described = await describeEnrichRun(db, run.id);
  const approval = handsFree ? null : await assertApproved(db, config, { actionType: "spend", subjectType: "enrich_run", subjectId: run.id, snapshotHash: described.hash });

  // Claimed first, so a second click cannot start a second paid run.
  const claimed = await one<{ id: number }>(
    db,
    "UPDATE enrich_runs SET status = 'running', started_at = now(), error = NULL WHERE id = $1 AND status = 'approved' RETURNING id",
    [run.id],
  );
  if (!claimed) throw new EnrichError("This run has already been started.");
  try {
    const started = await startEnrichment(fetchImpl, config.apifyApiToken, targetOf(await runLeads(db, run.id)), run.max_cost_usd, run.reviews_per_lead, { contacts: run.contacts, people: run.people });
    await db.query("UPDATE enrich_runs SET external_run_id = $2, dataset_id = $3 WHERE id = $1", [run.id, started.runId, started.datasetId]);
    if (approval) await db.query("UPDATE approvals SET status = 'used' WHERE id = $1", [approval.id]);
    await logAudit(db, input.user, "enrich.started", `enrich_run:${run.id}`, {
      apifyRun: started.runId,
      leads: run.lead_count,
      maxCostUsd: run.max_cost_usd,
      ...(approval ? { approvalId: approval.id } : { handsFree: true, approvalId: null }),
    });
  } catch (error) {
    await db.query("UPDATE enrich_runs SET status = 'approved', started_at = NULL, error = $2 WHERE id = $1", [run.id, (error as Error).message]);
    throw error;
  }
}

const WORDS_TO_SKIP = new Set(["the", "and", "of", "at", "llc", "inc", "co", "corp", "ltd", "pllc", "pc", "pa"]);
const words = (value: string | null | undefined) =>
  (value ?? "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !WORDS_TO_SKIP.has(word));

// Two names are the same business when one holds the other ("Elm Vet" / "Elm Vet Hospital - Main St")
// or most of the shorter name's words are in the longer one.
export function sameName(a: string | null, b: string | null): boolean {
  const first = words(a);
  const second = words(b);
  if (first.length === 0 || second.length === 0) return false;
  const [short, long] = first.length <= second.length ? [first, second] : [second, first];
  if (long.join("").includes(short.join(""))) return true;
  const shared = short.filter((word) => long.includes(word)).length;
  return shared / short.length >= 0.6 && shared >= Math.min(2, short.length);
}

const streetNumber = (value: string | null | undefined) => (value ?? "").match(/\b(\d{1,6})\b/)?.[1] ?? null;
const zip5 = (value: string | null | undefined) => (value ?? "").match(/\b(\d{5})\b/)?.[1] ?? null;
const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
const texts = (value: unknown) => (Array.isArray(value) ? value.map(text).filter((item): item is string => item !== null) : []);

export function sameAddress(lead: Pick<RunLead, "address" | "city" | "postal_code">, item: Record<string, unknown>): boolean {
  const street = text(item.street) ?? text(item.address);
  const sameCity = Boolean(lead.city && text(item.city) && lead.city.toLowerCase() === text(item.city)!.toLowerCase());
  const sameZip = Boolean(lead.postal_code && zip5(lead.postal_code) === zip5(text(item.postalCode)));
  if (!lead.address) return sameCity || sameZip;
  const number = streetNumber(lead.address);
  if (number && number !== streetNumber(street)) return false;
  return sameCity || sameZip;
}

export type Enrichment = {
  outcome: "matched" | "mismatch" | "not_found";
  outcome_reason: string | null;
  returned_name: string | null;
  returned_address: string | null;
  business_email: string | null;
  instagram: string | null;
  facebook: string | null;
  rating: number | null;
  reviews_count: number | null;
  permanently_closed: boolean | null;
  contact_name: string | null;
  contact_title: string | null;
  contact_email: string | null;
  contact_linkedin: string | null;
  contact_discarded: string | null;
  google_json: GoogleFacts | null;
};

// What Google Maps says about the business, named after the columns of the lead team's files.
export type GoogleFacts = {
  title: string | null;
  placeId: string | null;
  totalScore: number | null;
  reviewsCount: number | null;
  // null when the run read no reviews; the review fields below are then null too.
  reviewsScraped: number | null;
  responsesFromOwner: number | null;
  responsePercentage: number | null;
  firstReview: string | null;
  lastReview: string | null;
  reviews30: number | null;
  bad30: number | null;
  reviews7: number | null;
  bad7: number | null;
  lastBadRating: number | null;
  lastBadText: string | null;
  // One to five stars, from Google's own totals.
  stars: [number, number, number, number, number] | null;
  category: string | null;
  street: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  website: string | null;
  phone: string | null;
  phoneUnformatted: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
// A review of three stars or fewer is a bad one, as in the lead team's files.
const BAD_STARS = 3;
const whole = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

type Review = { stars: number | null; at: number | null; ago: string | null; text: string | null; answered: boolean };

function readReviews(value: unknown): Review[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
    .map((entry) => {
      const at = text(entry.publishedAtDate) ? Date.parse(text(entry.publishedAtDate)!) : NaN;
      return {
        stars: whole(entry.stars) ?? whole(entry.rating),
        at: Number.isNaN(at) ? null : at,
        ago: text(entry.publishAt),
        text: text(entry.text),
        answered: Boolean(text(entry.responseFromOwnerText)),
      };
    });
}

// `reviewsCap` is how many reviews the run asked for per place (0 = none). When fewer came back
// than were asked for, they are all of the place's reviews, and only then is the oldest one the
// business's first review.
export function googleFacts(item: Record<string, unknown>, options: { now: Date; reviewsCap: number }): GoogleFacts {
  const spread = typeof item.reviewsDistribution === "object" && item.reviewsDistribution !== null ? (item.reviewsDistribution as Record<string, unknown>) : null;
  const stars = spread ? (["oneStar", "twoStar", "threeStar", "fourStar", "fiveStar"].map((key) => whole(spread[key]) ?? 0) as GoogleFacts["stars"]) : null;
  const facts: GoogleFacts = {
    title: text(item.title),
    placeId: text(item.placeId),
    totalScore: whole(item.totalScore),
    reviewsCount: whole(item.reviewsCount),
    reviewsScraped: null,
    responsesFromOwner: null,
    responsePercentage: null,
    firstReview: null,
    lastReview: null,
    reviews30: null,
    bad30: null,
    reviews7: null,
    bad7: null,
    lastBadRating: null,
    lastBadText: null,
    stars,
    category: text(item.categoryName),
    street: text(item.street),
    city: text(item.city),
    state: text(item.state),
    postalCode: text(item.postalCode),
    website: text(item.website),
    phone: text(item.phone),
    phoneUnformatted: text(item.phoneUnformatted)?.replace(/^\+/, "") ?? null,
  };
  if (options.reviewsCap <= 0) return facts;

  const reviews = readReviews(item.reviews);
  const dated = reviews.filter((review) => review.at !== null).sort((a, b) => b.at! - a.at!);
  const within = (days: number) => dated.filter((review) => options.now.getTime() - review.at! <= days * DAY_MS);
  const bad = (list: Review[]) => list.filter((review) => review.stars !== null && review.stars <= BAD_STARS);
  const answered = reviews.filter((review) => review.answered).length;
  const lastBad = bad(dated)[0] ?? bad(reviews)[0];
  const newest = dated[0] ?? reviews[0];
  const oldest = dated[dated.length - 1] ?? reviews[reviews.length - 1];
  return {
    ...facts,
    reviewsScraped: reviews.length,
    responsesFromOwner: answered,
    // Out of the reviews that were read.
    responsePercentage: reviews.length > 0 ? Math.round((answered / reviews.length) * 100) : null,
    firstReview: reviews.length < options.reviewsCap ? (oldest?.ago ?? null) : null,
    lastReview: newest?.ago ?? null,
    reviews30: within(30).length,
    bad30: bad(within(30)).length,
    reviews7: within(7).length,
    bad7: bad(within(7)).length,
    lastBadRating: lastBad?.stars ?? null,
    // Commas and line breaks are taken out, as in the lead team's files.
    lastBadText: lastBad?.text ? lastBad.text.replace(/<br\s*\/?>/gi, " ").replace(/\s+/g, " ").replace(/,/g, ";").trim() : null,
  };
}

const EMPTY: Enrichment = {
  outcome: "not_found",
  outcome_reason: null,
  returned_name: null,
  returned_address: null,
  business_email: null,
  instagram: null,
  facebook: null,
  rating: null,
  reviews_count: null,
  permanently_closed: null,
  contact_name: null,
  contact_title: null,
  contact_email: null,
  contact_linkedin: null,
  contact_discarded: null,
  google_json: null,
};

// Addresses that web pages carry but nobody reads: error trackers, site builders, image names.
const JUNK_EMAIL = /(sentry|wixpress|example|domain)\.|\.(png|jpe?g|gif|webp|svg)$|^(noreply|no-reply|donotreply)@/i;
const emailDomain = (email: string | null) => (email ? (email.split("@")[1] ?? null) : null);

// Turns what Apify returned for a lead into what is kept. The rule from the lead team: when the
// business that came back is not the lead's own (by name and address), nothing it returned is kept.
export function judge(lead: RunLead, item: Record<string, unknown> | undefined, options: { now: Date; reviewsCap: number } = { now: new Date(), reviewsCap: 0 }): Enrichment {
  if (!item) return { ...EMPTY, outcome_reason: "Google Maps returned nothing for this lead." };
  const name = text(item.title);
  const address = text(item.address);
  const samePlace = Boolean(lead.place_id && text(item.placeId) === lead.place_id);
  const samePhone = Boolean(lead.phone_e164 && normalizePhone(text(item.phoneUnformatted), "US") === lead.phone_e164);
  const nameOk = sameName(lead.business_name, name);
  const addressOk = sameAddress(lead, item);
  if (!samePlace && !(nameOk && (addressOk || samePhone))) {
    const why = !nameOk ? "the name is different" : "the address and phone are different";
    return { ...EMPTY, outcome: "mismatch", outcome_reason: `A different business came back (${why}), so nothing from it was kept.`, returned_name: name, returned_address: address };
  }

  const site = normalizeDomain(text(item.website)) ?? text(item.domain) ?? lead.website_domain;
  const emails = texts(item.emails).map((email) => normalizeEmail(email)).filter((email): email is string => Boolean(email) && !JUNK_EMAIL.test(email!));
  const person = Array.isArray(item.leadsEnrichment) ? (item.leadsEnrichment.find((entry) => typeof entry === "object" && entry !== null) as Record<string, unknown> | undefined) : undefined;
  const contact = { name: null as string | null, title: null as string | null, email: null as string | null, linkedin: null as string | null, discarded: null as string | null };
  if (person && text(person.fullName)) {
    const personEmail = normalizeEmail(text(person.email));
    const company = normalizeDomain(text(person.companyWebsite));
    // The person must belong to this business's own website. A web agency's founder is not the owner.
    const theirs = Boolean(site && (company === site || emailDomain(personEmail) === site));
    if (theirs) Object.assign(contact, { name: text(person.fullName), title: text(person.jobTitle), email: personEmail, linkedin: text(person.linkedinProfile) });
    else contact.discarded = `${text(person.fullName)}${text(person.jobTitle) ? `, ${text(person.jobTitle)}` : ""} works for ${text(person.companyName) ?? company ?? "another company"}, not this business.`;
  }
  return {
    outcome: "matched",
    outcome_reason: samePlace ? "Same Google place ID." : `Same name and ${addressOk ? "address" : "phone"}.`,
    returned_name: name,
    returned_address: address,
    business_email: emails.find((email) => emailDomain(email) === site) ?? emails[0] ?? null,
    instagram: texts(item.instagrams)[0] ?? null,
    facebook: texts(item.facebooks)[0] ?? null,
    rating: typeof item.totalScore === "number" ? item.totalScore : null,
    reviews_count: typeof item.reviewsCount === "number" ? item.reviewsCount : null,
    permanently_closed: typeof item.permanentlyClosed === "boolean" ? item.permanentlyClosed : null,
    contact_name: contact.name,
    contact_title: contact.title,
    contact_email: contact.email,
    contact_linkedin: contact.linkedin,
    contact_discarded: contact.discarded,
    google_json: googleFacts(item, options),
  };
}

const COLUMNS = Object.keys(EMPTY) as (keyof Enrichment)[];

// Asks Apify how a running run is doing and, once it has ended, stores what came back. Reading
// results costs nothing. Safe to call on every page view.
export async function collectEnrichRun(db: Db, config: Pick<Config, "apifyApiToken">, fetchImpl: FetchLike, runId: number): Promise<EnrichRun> {
  const run = await getEnrichRun(db, runId);
  if (run.status !== "running" || !run.external_run_id || !run.dataset_id || !config.apifyApiToken) return run;
  const state = await getEnrichmentRun(fetchImpl, config.apifyApiToken, run.external_run_id);
  if (!state.finished) return run;

  const items = await getEnrichmentItems(fetchImpl, config.apifyApiToken, run.dataset_id, run.lead_count);
  const byPlace = new Map<string, Record<string, unknown>>();
  const bySearch = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    if (text(item.placeId) && !byPlace.has(text(item.placeId)!)) byPlace.set(text(item.placeId)!, item);
    if (text(item.searchString) && !bySearch.has(text(item.searchString)!)) bySearch.set(text(item.searchString)!, item);
  }
  const leads = await runLeads(db, run.id);
  const summary: EnrichSummary = { matched: 0, mismatch: 0, notFound: 0, notReached: 0, withEmail: 0, withSocial: 0, withContact: 0, contactsDiscarded: 0, closed: 0, withReviews: 0 };
  const options = { now: new Date(), reviewsCap: run.reviews_per_lead };
  const rows: (Enrichment & { lead_id: number })[] = [];
  for (const lead of leads) {
    const item = (lead.place_id ? byPlace.get(lead.place_id) : undefined) ?? bySearch.get(searchFor(lead));
    // A run that was stopped early says nothing about the leads it never got to.
    if (!item && !state.succeeded) {
      summary.notReached += 1;
      continue;
    }
    const result = judge(lead, item, options);
    rows.push({ ...result, lead_id: lead.id });
    if (result.outcome === "matched") summary.matched += 1;
    else if (result.outcome === "mismatch") summary.mismatch += 1;
    else summary.notFound += 1;
    if (result.business_email) summary.withEmail += 1;
    if (result.instagram || result.facebook) summary.withSocial += 1;
    if (result.contact_name) summary.withContact += 1;
    if (result.contact_discarded) summary.contactsDiscarded += 1;
    if (result.permanently_closed) summary.closed += 1;
    if ((result.google_json?.reviewsScraped ?? 0) > 0) summary.withReviews! += 1;
  }

  const failed = !state.succeeded && rows.length === 0;
  return await db.tx(async (tx) => {
    const still = await one<{ id: number }>(tx, "SELECT id FROM enrich_runs WHERE id = $1 AND status = 'running' FOR UPDATE", [run.id]);
    if (!still) return await getEnrichRun(tx, run.id);
    for (let start = 0; start < rows.length; start += 500) {
      await tx.query(
        `INSERT INTO lead_enrichment (lead_id, run_id, ${COLUMNS.join(", ")})
         SELECT x.lead_id, $1, ${COLUMNS.map((column) => `x.${column}`).join(", ")}
         FROM jsonb_to_recordset($2::jsonb) AS x(lead_id int, outcome text, outcome_reason text, returned_name text, returned_address text,
              business_email text, instagram text, facebook text, rating float8, reviews_count int, permanently_closed boolean,
              contact_name text, contact_title text, contact_email text, contact_linkedin text, contact_discarded text, google_json jsonb)
         ON CONFLICT (lead_id) DO NOTHING`,
        [run.id, JSON.stringify(rows.slice(start, start + 500))],
      );
    }
    await tx.query(
      "UPDATE enrich_runs SET status = $2, finished_at = now(), actual_cost_usd = $3, summary_json = $4::jsonb, error = $5 WHERE id = $1",
      [
        run.id,
        failed ? "failed" : "done",
        state.costUsd,
        JSON.stringify(summary),
        state.succeeded ? null : `Apify ended the run early (${state.status}). ${summary.notReached} lead(s) were not reached and can go into another run.`,
      ],
    );
    await logAudit(tx, "system", "enrich.finished", `enrich_run:${run.id}`, { apifyStatus: state.status, costUsd: state.costUsd, ...summary });
    return await getEnrichRun(tx, run.id);
  });
}

export async function listEnrichRuns(db: Db): Promise<(EnrichRun & { requester: string })[]> {
  return await many(db, "SELECT r.*, u.name AS requester FROM enrich_runs r JOIN users u ON u.id = r.requested_by ORDER BY r.id DESC LIMIT 50");
}
