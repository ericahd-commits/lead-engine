import type { FetchLike } from "./octoparse.js";

// Apify, for enrichment only. One actor is used: the Google Maps Scraper (compass/crawler-google-places),
// the same one the lead team ran by hand. Checked against the live account on 30 Nov 2026 (reads only):
//   POST /v2/acts/{actor}/runs?maxTotalChargeUsd=&memory=  body = actor input -> { data: { id, status, defaultDatasetId } }
//   GET  /v2/actor-runs/{id}                        -> { data: { status, usageTotalUsd, defaultDatasetId } }
//   GET  /v2/datasets/{id}/items?clean=1&offset=&limit=&fields= -> [item]
// The actor is paid per event. On this account's plan a place costs $0.003, website contacts
// $0.002, place details $0.002 and each named person found $0.005, so one lead costs at most $0.012
// before reviews. Each review read costs $0.0005 (price list read on 2 Dec 2026).
// TODO: looking places up by "placeIds" is in the actor's input schema but has not been run from
// this app yet; the first real run should be a small one.

export class ApifyError extends Error {}

export const ENRICH_ACTOR = "compass~crawler-google-places";
const BASE = "https://api.apify.com/v2";
// The most this actor takes per run (its build says 1024 to 8192; read on 16 Dec 2026). Its own
// guide names more memory as the way to a faster run; left out, a run gets 4096.
export const RUN_MEMORY_MB = 8192;
const TIMEOUT_MS = 60_000;
// A place can come back with a hundred reviews, so pages are small.
const PAGE = 100;
export const REVIEW_PRICE_USD = 0.0005;
// The two contact add-ons, which Settings can switch off (price list read on 2 Dec 2026).
export const CONTACTS_PRICE_USD = 0.002;
export const PERSON_PRICE_USD = 0.005;
const FIELDS = [
  "title", "address", "street", "city", "state", "postalCode", "phone", "phoneUnformatted", "website", "domain", "placeId",
  "totalScore", "reviewsCount", "reviewsDistribution", "categoryName", "permanentlyClosed", "searchString", "emails", "instagrams",
  "facebooks", "leadsEnrichment", "reviews",
].join(",");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function call(fetchImpl: FetchLike, token: string, path: string, post?: unknown): Promise<unknown> {
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(`${BASE}${path}`, {
      method: post === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(post === undefined ? {} : { "content-type": "application/json" }) },
      ...(post === undefined ? {} : { body: JSON.stringify(post) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ApifyError("Apify could not be reached. Nothing was changed; try again in a minute.");
  }
  const text = await response.text();
  if (response.status === 401 || response.status === 403) throw new ApifyError("Apify refused the API token (APIFY_API_TOKEN).");
  // 402 also covers the account's memory, shared by all runs going at once.
  if (response.status === 402 && text.includes("actor-memory-limit-exceeded")) {
    throw new ApifyError("Apify has no memory left for another run right now. Wait for a run that is going to finish, then start this one again.");
  }
  if (response.status === 402) throw new ApifyError("Apify refused the run: the account's spending limit or balance does not cover it.");
  if (!response.ok) {
    // Apify says why in { error: { type, message } }; without it a refused run cannot be fixed
    // (seen on 7 Dec 2026: a bare "HTTP 400"). The token travels in a header and is not echoed.
    let why = "";
    try {
      const body: unknown = JSON.parse(text);
      const error = isRecord(body) && isRecord(body.error) ? body.error : null;
      const said = [error?.type, error?.message].filter((part): part is string => typeof part === "string" && part !== "").join(": ");
      if (said) why = ` Apify said: ${said.replace(/\s+/g, " ").slice(0, 400)}`;
    } catch {
      // Not JSON; the status is all there is.
    }
    throw new ApifyError(`Apify answered with an error (HTTP ${response.status}).${why}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApifyError("Apify sent an answer this app could not read.");
  }
}

export type EnrichTarget = { placeIds: string[]; searches: string[] };

// The only call in this app that spends money. Callers must have checked the approval first.
export async function startEnrichment(
  fetchImpl: FetchLike,
  token: string,
  target: EnrichTarget,
  maxChargeUsd: number,
  reviewsPerPlace = 0,
  // contacts: the business email and social links. people: one named owner or executive.
  addOns: { contacts: boolean; people: boolean } = { contacts: true, people: true },
): Promise<{ runId: string; datasetId: string }> {
  const input = {
    ...(target.placeIds.length ? { placeIds: target.placeIds } : {}),
    ...(target.searches.length ? { searchStringsArray: target.searches } : {}),
    maxCrawledPlacesPerSearch: 1,
    language: "en",
    // Business email and social links, read from the business's own website.
    scrapeContacts: addOns.contacts,
    // One named person per business, owners and executives only. Switched off, none is asked for.
    maximumLeadsEnrichmentRecords: addOns.people ? 1 : 0,
    ...(addOns.people ? { leadsEnrichmentDepartments: ["c_suite"], verifyLeadsEnrichmentEmails: false } : {}),
    skipClosedPlaces: false,
    scrapePlaceDetailPage: false,
    includeWebResults: false,
    scrapeDirectories: false,
    // The newest reviews of each place, without the reviewers' names.
    maxReviews: reviewsPerPlace,
    reviewsSort: "newest",
    scrapeReviewsPersonalData: false,
    maxImages: 0,
    maxQuestions: 0,
  };
  const answer = await call(fetchImpl, token, `/acts/${ENRICH_ACTOR}/runs?maxTotalChargeUsd=${maxChargeUsd.toFixed(2)}&memory=${RUN_MEMORY_MB}`, input);
  const data = isRecord(answer) && isRecord(answer.data) ? answer.data : null;
  if (!data || typeof data.id !== "string" || typeof data.defaultDatasetId !== "string") {
    throw new ApifyError("Apify did not confirm that the run started.");
  }
  return { runId: data.id, datasetId: data.defaultDatasetId };
}

export type EnrichRunState = {
  status: string;
  finished: boolean;
  succeeded: boolean;
  costUsd: number | null;
  // How far the run is, from what Apify has charged for so far (seen live on 2 Dec 2026:
  // chargedEventCounts { "place-scraped": 19, "review-scraped": 1573, ... }).
  places: number | null;
  reviews: number | null;
};

export async function getEnrichmentRun(fetchImpl: FetchLike, token: string, runId: string): Promise<EnrichRunState> {
  const answer = await call(fetchImpl, token, `/actor-runs/${encodeURIComponent(runId)}`);
  const data = isRecord(answer) && isRecord(answer.data) ? answer.data : null;
  if (!data || typeof data.status !== "string") throw new ApifyError("Apify sent a run status this app does not know.");
  const status = data.status;
  const charged = isRecord(data.chargedEventCounts) ? data.chargedEventCounts : null;
  return {
    status,
    finished: ["SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"].includes(status),
    succeeded: status === "SUCCEEDED",
    costUsd: typeof data.usageTotalUsd === "number" ? data.usageTotalUsd : null,
    places: charged && typeof charged["place-scraped"] === "number" ? charged["place-scraped"] : null,
    reviews: charged && typeof charged["review-scraped"] === "number" ? charged["review-scraped"] : null,
  };
}

export async function getEnrichmentItems(fetchImpl: FetchLike, token: string, datasetId: string, max: number): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (let offset = 0; offset < max + PAGE; offset += PAGE) {
    const page = await call(fetchImpl, token, `/datasets/${encodeURIComponent(datasetId)}/items?clean=1&offset=${offset}&limit=${PAGE}&fields=${FIELDS}`);
    if (!Array.isArray(page)) throw new ApifyError("Apify sent results in a shape this app does not know.");
    items.push(...page.filter(isRecord));
    if (page.length < PAGE) break;
  }
  return items;
}
