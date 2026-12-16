import { logAudit, type Actor } from "../audit.js";
import { many, one, type Db } from "../db/db.js";
import { applyFilters } from "../filters.js";
import { loadSettings, type DedupeKey, type Settings } from "../settings.js";
import { categoryColumnsOf } from "./categoryColumn.js";
import { parseCsv } from "./csv.js";
import { ImportError } from "./errors.js";
import { getKnownState, KNOWN_STATUS, knownReason, phonesKnown, type KnownHit } from "./known.js";
import { autoMatch, cleanMapping, type AutoMatch, type ColumnMapping, type LeadField, type MatchHow } from "./mapping.js";
import { cleanText, nameCityKey, normalizeDomain, normalizeEmail, normalizePhone, streetOnly, usStateCode, zipFromAddress } from "./normalize.js";

export { ImportError };

export type RunSummary = {
  total: number;
  in_review: number;
  duplicate: number;
  blocked_dnc: number;
  invalid: number;
  // Missing on imports made before the VICIdial / Close files existed.
  in_vici?: number;
  in_close?: number;
  // Held by the lead filters (filters.ts). Missing on imports made before 16 Dec 2026.
  heldWord?: number;
  heldBrand?: number;
  // False when no DNC list was loaded at import time: nothing was scrubbed, which is not "clear".
  dncChecked: boolean;
  // Whether a VICIdial / Close file was loaded at import time. Not loaded means not compared.
  viciChecked?: boolean;
  closeChecked?: boolean;
  dedupeKeys: DedupeKey[];
  requiredFields: string[];
};

const CHUNK = 500;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

// What the scraper was told to look for, read from the rows themselves. A Google Maps scrape
// repeats its search on every row ("veterinarian in 95008 Campbell, California, USA").
export type Searches = { column: string; distinct: number; values: { text: string; rows: number }[] };

const SEARCH_COLUMNS = ["keyword", "keywords", "search keyword", "input item", "search term", "search query", "query", "searchstring", "search string"];
const SEARCHES_KEPT = 500;

export function findSearches(headers: string[], rows: Record<string, string>[]): Searches | null {
  const simple = (value: string) => value.toLowerCase().replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();
  let column: string | undefined;
  for (const name of SEARCH_COLUMNS) {
    column = headers.find((header) => simple(header) === name);
    if (column) break;
  }
  if (!column) return null;
  const counts = new Map<string, number>();
  for (const row of rows) {
    const text = cleanText(row[column]);
    if (text) counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  const values = [...counts].map(([text, n]) => ({ text, rows: n }));
  return { column, distinct: values.length, values: values.slice(0, SEARCHES_KEPT) };
}

export async function createImport(
  db: Db,
  input: { user: { id: number; email: string }; sourceName: string; fileName: string; text: string; maxRows: number },
): Promise<{ runId: number }> {
  const sourceName = input.sourceName.replace(/\s+/g, " ").trim();
  if (!sourceName) throw new ImportError("Give the source a name, for example the Octoparse task it came from.");
  const parsed = parseCsv(input.text, input.maxRows);
  const searches = findSearches(parsed.headers, parsed.rows);

  return await db.tx(async (tx) => {
    let source = await one<{ id: number }>(tx, "SELECT id FROM sources WHERE lower(name) = lower($1)", [sourceName]);
    source ??= await one<{ id: number }>(
      tx,
      "INSERT INTO sources (kind, name) VALUES ('csv', $1) RETURNING id",
      [sourceName],
    );

    const run = await one<{ id: number }>(
      tx,
      `INSERT INTO runs (source_id, status, file_name, params_json, row_count, created_by)
       VALUES ($1, 'needs_mapping', $2, $3::jsonb, $4, $5) RETURNING id`,
      [source!.id, input.fileName, JSON.stringify({ headers: parsed.headers, ...(searches ? { searches } : {}) }), parsed.rows.length, input.user.id],
    );
    const runId = run!.id;

    const numbered = parsed.rows.map((payload, index) => ({ n: index + 1, p: payload }));
    for (const part of chunks(numbered, 1000)) {
      await tx.query(
        `INSERT INTO raw_records (run_id, row_number, payload_json)
         SELECT $1, x.n, x.p FROM jsonb_to_recordset($2::jsonb) AS x(n int, p jsonb)`,
        [runId, JSON.stringify(part)],
      );
    }

    await logAudit(tx, input.user, "import.uploaded", `run:${runId}`, {
      source: sourceName,
      file: input.fileName,
      rows: parsed.rows.length,
    });
    return { runId };
  });
}

// How many of the file's first rows are read to recognise a column by what it holds.
const ROWS_LOOKED_AT = 200;

export async function getSuggestedMapping(db: Db, runId: number): Promise<{ headers: string[] } & AutoMatch> {
  const run = await one<{ params_json: { headers?: string[] }; config_json: { mapping?: Partial<ColumnMapping> } }>(
    db,
    `SELECT r.params_json, s.config_json FROM runs r JOIN sources s ON s.id = r.source_id WHERE r.id = $1`,
    [runId],
  );
  if (!run) throw new ImportError("That import does not exist.");
  const headers = run.params_json.headers ?? [];
  const rows = (await many<{ payload_json: Record<string, string> }>(db, "SELECT payload_json FROM raw_records WHERE run_id = $1 ORDER BY row_number LIMIT $2", [runId, ROWS_LOOKED_AT])).map((row) => row.payload_json);
  const settings = await loadSettings(db);
  const match = autoMatch(headers, rows, { saved: run.config_json.mapping, required: settings.requiredFields, country: settings.defaultCountry });
  // No column is called a category: one that holds categories is taken, whatever its name.
  if (!match.mapping.category) {
    const { suggested } = await categoryColumnsOf(db, runId, headers, Object.values(match.mapping).filter(Boolean));
    if (suggested) {
      match.mapping.category = suggested;
      match.how.category = "values";
      // "Last time's category column is not in this file" is no longer a question.
      const missing = run.config_json.mapping?.category;
      if (missing) match.doubts = match.doubts.filter((doubt) => !doubt.startsWith(`Last time this source's "${missing}" column gave the category.`));
    }
  }
  return { headers, ...match };
}

type Candidate = {
  rawId: number;
  business_name: string | null;
  phone_raw: string | null;
  phone_e164: string | null;
  website: string | null;
  website_domain: string | null;
  email: string | null;
  owner_name: string | null;
  address: string | null;
  city: string | null;
  region: string | null;
  postal_code: string | null;
  country: string | null;
  category: string | null;
  place_id: string | null;
  name_key: string | null;
  status: "in_review" | "duplicate" | "blocked_dnc" | "invalid" | "in_vici" | "in_close";
  status_reason: string | null;
  dncListId: number | null;
  known: KnownHit | null;
  // An earlier lead this one repeats: one already in the database, or an earlier row of this file.
  duplicateOf: { rule: DedupeKey; existingId?: number; rawId?: number } | null;
};

const FIELD_NAMES: Record<string, string> = {
  business_name: "business name",
  phone_e164: "phone",
  website_domain: "website",
  email: "email",
  address: "address",
  city: "city",
  region: "state / region",
  postal_code: "ZIP / postal code",
  category: "category",
};

const EMPTY_MARKER = /^(null|undefined|none|n\/a|nan)$/i;

function buildCandidate(rawId: number, payload: Record<string, string>, mapping: ColumnMapping, settings: Settings): Candidate {
  // Octoparse writes the word "null" where Google Maps had nothing. That is an empty cell, not a value.
  const cell = (field: keyof ColumnMapping) => {
    const text = mapping[field] ? cleanText(payload[mapping[field]]) : null;
    return text && !EMPTY_MARKER.test(text) ? text : null;
  };

  const country = cell("country");
  const phoneCountry = country && /^[A-Za-z]{2}$/.test(country) ? country : settings.defaultCountry;
  const phoneRaw = cell("phone");
  const website = cell("website");
  const businessName = cell("business_name");
  const city = cell("city");
  const rawRegion = cell("region");
  // "California" becomes "CA": a dialer's state field holds two letters.
  const region = usStateCode(rawRegion, country ?? settings.defaultCountry);
  const fullAddress = cell("address");
  const isUs = (country ?? settings.defaultCountry).toUpperCase() === "US";
  const postalCode = cell("postal_code") ?? (isUs ? zipFromAddress(fullAddress) : null);

  return {
    rawId,
    business_name: businessName,
    phone_raw: phoneRaw,
    phone_e164: normalizePhone(phoneRaw, phoneCountry),
    website,
    website_domain: normalizeDomain(website),
    email: normalizeEmail(cell("email")),
    owner_name: cell("owner_name"),
    // Google Maps gives "907 Dell Ave, Campbell, CA 95008"; the city, state and ZIP have their own fields.
    address: streetOnly(fullAddress, city, [rawRegion, region], postalCode),
    city,
    region,
    postal_code: postalCode,
    country,
    category: cell("category"),
    place_id: cell("place_id"),
    name_key: nameCityKey(businessName, city, region),
    status: "in_review",
    status_reason: null,
    dncListId: null,
    known: null,
    duplicateOf: null,
  };
}

function missingRequired(candidate: Candidate, settings: Settings): string | null {
  const missing: string[] = [];
  for (const field of settings.requiredFields) {
    if (candidate[field]) continue;
    if (field === "phone_e164" && candidate.phone_raw) {
      missing.push(`phone ("${candidate.phone_raw}" is not a valid number)`);
    } else if (field === "website_domain" && candidate.website) {
      missing.push(`website ("${candidate.website}" is not a valid address)`);
    } else {
      missing.push(FIELD_NAMES[field] ?? field);
    }
  }
  return missing.length ? `Missing required: ${missing.join(", ")}` : null;
}

function dedupeValue(candidate: Candidate, key: DedupeKey, shared: Set<string>): string | null {
  if (key === "place_id") return candidate.place_id;
  if (key === "phone") return candidate.phone_e164;
  if (key === "domain") return candidate.website_domain && !shared.has(candidate.website_domain) ? candidate.website_domain : null;
  return candidate.name_key;
}

const KEY_COLUMN: Record<DedupeKey, string> = { place_id: "place_id", phone: "phone_e164", domain: "website_domain", name_city: "name_key" };
export const KEY_LABEL: Record<DedupeKey, string> = { place_id: "Google place ID", phone: "phone", domain: "website", name_city: "name and city" };

export async function processImport(
  db: Db,
  // auto: set when the columns were matched without a person, with how each one was found.
  input: { runId: number; mapping: Record<string, unknown>; user: { id: number; email: string }; auto?: Partial<Record<LeadField, MatchHow>> },
): Promise<RunSummary> {
  const run = await one<{ id: number; status: string; source_id: number; params_json: { headers?: string[] } }>(
    db,
    "SELECT id, status, source_id, params_json FROM runs WHERE id = $1",
    [input.runId],
  );
  if (!run) throw new ImportError("That import does not exist.");
  if (run.status !== "needs_mapping" && run.status !== "failed") {
    throw new ImportError("This import has already been processed.");
  }

  const mapping = cleanMapping(input.mapping, run.params_json.headers ?? []);
  if (!Object.values(mapping).some(Boolean)) {
    throw new ImportError("Match at least one column to a lead field before importing.");
  }

  try {
    return await db.tx(async (tx) => {
      const settings = await loadSettings(tx);
      const shared = new Set(settings.sharedDomains);
      await tx.query("UPDATE runs SET status = 'running', started_at = now(), error = NULL WHERE id = $1", [run.id]);
      await tx.query("DELETE FROM leads WHERE run_id = $1", [run.id]);

      const raws = await many<{ id: number; payload_json: Record<string, string> }>(
        tx,
        "SELECT id, payload_json FROM raw_records WHERE run_id = $1 ORDER BY row_number",
        [run.id],
      );
      const candidates = raws.map((raw) => buildCandidate(raw.id, raw.payload_json, mapping, settings));

      // Leads already in the database that share a key with this file.
      const existing = new Map<string, number>();
      for (const key of settings.dedupeKeys) {
        const values = [...new Set(candidates.map((candidate) => dedupeValue(candidate, key, shared)).filter(Boolean))];
        if (values.length === 0) continue;
        const column = KEY_COLUMN[key];
        const rows = await many<{ value: string; id: number }>(
          tx,
          `SELECT ${column} AS value, min(id)::int AS id FROM leads
           WHERE status NOT IN ('duplicate', 'invalid')
             AND ${column} IN (SELECT jsonb_array_elements_text($1::jsonb))
           GROUP BY ${column}`,
          [JSON.stringify(values)],
        );
        for (const row of rows) existing.set(`${key}:${row.value}`, row.id);
      }

      const phones = [...new Set(candidates.map((candidate) => candidate.phone_e164).filter(Boolean))];
      const dncHits = new Map<string, { listId: number; listName: string }>();
      const dncLists = await one<{ count: number }>(tx, "SELECT count(*)::int AS count FROM dnc_lists");
      const dncChecked = (dncLists?.count ?? 0) > 0;
      if (dncChecked && phones.length > 0) {
        const rows = await many<{ phone_e164: string; list_id: number; name: string }>(
          tx,
          `SELECT DISTINCT ON (n.phone_e164) n.phone_e164, n.list_id, l.name
           FROM dnc_numbers n JOIN dnc_lists l ON l.id = n.list_id
           WHERE n.phone_e164 IN (SELECT jsonb_array_elements_text($1::jsonb))
           ORDER BY n.phone_e164, n.list_id`,
          [JSON.stringify(phones)],
        );
        for (const row of rows) dncHits.set(row.phone_e164, { listId: row.list_id, listName: row.name });
      }

      const knownState = await getKnownState(tx);
      const knownHits = await phonesKnown(tx, phones as string[]);

      const firstInFile = new Map<string, number>();
      for (const candidate of candidates) {
        const missing = missingRequired(candidate, settings);
        if (missing) {
          candidate.status = "invalid";
          candidate.status_reason = missing;
          continue;
        }

        for (const key of settings.dedupeKeys) {
          const value = dedupeValue(candidate, key, shared);
          if (!value) continue;
          const existingId = existing.get(`${key}:${value}`);
          const earlierRaw = firstInFile.get(`${key}:${value}`);
          if (existingId !== undefined) {
            candidate.duplicateOf = { rule: key, existingId };
            break;
          }
          if (earlierRaw !== undefined) {
            candidate.duplicateOf = { rule: key, rawId: earlierRaw };
            break;
          }
        }

        if (!candidate.duplicateOf) {
          for (const key of settings.dedupeKeys) {
            const value = dedupeValue(candidate, key, shared);
            if (value && !firstInFile.has(`${key}:${value}`)) firstInFile.set(`${key}:${value}`, candidate.rawId);
          }
        }

        // Strongest reason wins: a DNC number, then a record that already exists outside the app,
        // then a repeat of a lead inside it.
        const dnc = candidate.phone_e164 ? dncHits.get(candidate.phone_e164) : undefined;
        const known = candidate.phone_e164 ? knownHits.get(candidate.phone_e164) : undefined;
        if (dnc) {
          candidate.status = "blocked_dnc";
          candidate.status_reason = `Phone is on the DNC list "${dnc.listName}"`;
          candidate.dncListId = dnc.listId;
        } else if (known) {
          candidate.known = known;
          candidate.status = KNOWN_STATUS[candidate.known.kind];
          candidate.status_reason = knownReason(candidate.known.kind, candidate.known.listName);
        } else if (candidate.duplicateOf) {
          candidate.status = "duplicate";
        }
      }

      const leadIdByRaw = new Map<number, number>();
      for (const part of chunks(candidates, CHUNK)) {
        const rows = await many<{ id: number; source_record_id: number }>(
          tx,
          `INSERT INTO leads (run_id, source_record_id, business_name, phone_raw, phone_e164, website, website_domain,
                              email, owner_name, address, city, region, postal_code, country, category, place_id, name_key,
                              status, status_reason, dnc_checked_at)
           SELECT $1, x."rawId", x.business_name, x.phone_raw, x.phone_e164, x.website, x.website_domain,
                  x.email, x.owner_name, x.address, x.city, x.region, x.postal_code, x.country, x.category, x.place_id, x.name_key,
                  x.status, x.status_reason, CASE WHEN $3::boolean AND x.phone_e164 IS NOT NULL THEN now() END
           FROM jsonb_to_recordset($2::jsonb) AS x(
             "rawId" int, business_name text, phone_raw text, phone_e164 text, website text, website_domain text,
             email text, owner_name text, address text, city text, region text, postal_code text, country text,
             category text, place_id text, name_key text, status text, status_reason text)
           RETURNING id, source_record_id`,
          [run.id, JSON.stringify(part), dncChecked],
        );
        for (const row of rows) leadIdByRaw.set(row.source_record_id, row.id);
      }

      const matches: { lead_id: number; match_type: string; matched_ref: string; matched_lead_id: number | null; rule_used: string }[] = [];
      const reasons: { id: number; reason: string }[] = [];
      for (const candidate of candidates) {
        const leadId = leadIdByRaw.get(candidate.rawId);
        if (leadId === undefined) continue;
        if (candidate.duplicateOf) {
          const matchedId = candidate.duplicateOf.existingId ?? leadIdByRaw.get(candidate.duplicateOf.rawId!) ?? null;
          if (matchedId !== null) {
            matches.push({
              lead_id: leadId,
              match_type: "internal",
              matched_ref: `lead:${matchedId}`,
              matched_lead_id: matchedId,
              rule_used: candidate.duplicateOf.rule,
            });
            if (candidate.status === "duplicate") {
              reasons.push({ id: leadId, reason: `Same ${KEY_LABEL[candidate.duplicateOf.rule]} as lead #${matchedId}` });
            }
          }
        }
        if (candidate.dncListId !== null) {
          matches.push({
            lead_id: leadId,
            match_type: "dnc",
            matched_ref: `dnc_list:${candidate.dncListId}`,
            matched_lead_id: null,
            rule_used: "phone",
          });
        }
        if (candidate.known) {
          matches.push({
            lead_id: leadId,
            match_type: candidate.known.kind,
            matched_ref: `known_list:${candidate.known.listId}`,
            matched_lead_id: null,
            rule_used: "phone",
          });
        }
      }
      for (const part of chunks(matches, 1000)) {
        await tx.query(
          `INSERT INTO dedupe_matches (lead_id, match_type, matched_ref, matched_lead_id, rule_used)
           SELECT x.lead_id, x.match_type, x.matched_ref, x.matched_lead_id, x.rule_used
           FROM jsonb_to_recordset($1::jsonb) AS x(lead_id int, match_type text, matched_ref text, matched_lead_id int, rule_used text)`,
          [JSON.stringify(part)],
        );
      }
      for (const part of chunks(reasons, 1000)) {
        await tx.query(
          `UPDATE leads SET status_reason = x.reason
           FROM jsonb_to_recordset($1::jsonb) AS x(id int, reason text) WHERE leads.id = x.id`,
          [JSON.stringify(part)],
        );
      }

      const summary: RunSummary = {
        total: candidates.length,
        in_review: 0,
        duplicate: 0,
        blocked_dnc: 0,
        invalid: 0,
        in_vici: 0,
        in_close: 0,
        dncChecked,
        viciChecked: knownState.vici.lists > 0,
        closeChecked: knownState.close.lists > 0,
        dedupeKeys: settings.dedupeKeys,
        requiredFields: settings.requiredFields,
      };
      for (const candidate of candidates) summary[candidate.status] = (summary[candidate.status] ?? 0) + 1;
      // Holistic and Reiki businesses and franchise or corporate brands stop here (filters.ts).
      const filtered = await applyFilters(tx, { runId: run.id, by: input.user });
      summary.in_review -= filtered.word + filtered.brand;
      summary.heldWord = filtered.word;
      summary.heldBrand = filtered.brand;

      await tx.query(
        `UPDATE runs SET status = 'done', finished_at = now(), summary_json = $2::jsonb,
                         params_json = (params_json - 'auto') || $3::jsonb WHERE id = $1`,
        [run.id, JSON.stringify(summary), JSON.stringify({ mapping, ...(input.auto ? { auto: { how: input.auto } } : {}) })],
      );
      await tx.query("UPDATE sources SET config_json = config_json || $2::jsonb WHERE id = $1", [
        run.source_id,
        JSON.stringify({ mapping }),
      ]);
      await logAudit(tx, input.user, "import.processed", `run:${run.id}`, { ...summary, mapping, matchedAutomatically: Boolean(input.auto) });
      return summary;
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.query("UPDATE runs SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1", [run.id, message]);
    await logAudit(db, "system" as Actor, "import.failed", `run:${run.id}`, { error: message });
    throw new ImportError(`The import failed and nothing was saved: ${message}`);
  }
}
// ---- Importing without a person ---------------------------------------------------------------

// What automatic matching did with an import, kept on the run (params_json.auto).
//   how      the import went through by itself, and how each field's column was found
//   stopped  it did not, and why; a person matches the columns
export type AutoNote = { how?: Partial<Record<LeadField, MatchHow>>; stopped?: string[] };

// Fewer than this share of rows giving a valid lead means the columns are probably matched wrong.
const VALID_SHARE_NEEDED = 0.5;

/**
 * Matches the columns of a new import and, when nothing is in doubt, turns its rows into leads
 * straight away. Returns null when a person has to match the columns; the import then waits as
 * it always did, with the reasons shown on its page.
 */
export async function autoImport(db: Db, input: { runId: number; user: { id: number; email: string } }): Promise<RunSummary | null> {
  const { mapping, how, doubts } = await getSuggestedMapping(db, input.runId);
  const stop = async (reasons: string[]) => {
    await db.query("UPDATE runs SET params_json = params_json || $2::jsonb WHERE id = $1 AND status = 'needs_mapping'", [input.runId, JSON.stringify({ auto: { stopped: reasons } })]);
    await logAudit(db, "system" as Actor, "import.auto_stopped", `run:${input.runId}`, { reasons });
    return null;
  };
  if (doubts.length > 0) return await stop(doubts);

  // The match looks sure. Before anything is saved, it is tried on the rows: a wrong match shows
  // as rows with no valid phone or name.
  const settings = await loadSettings(db);
  const raws = await many<{ id: number; payload_json: Record<string, string> }>(db, "SELECT id, payload_json FROM raw_records WHERE run_id = $1 ORDER BY row_number", [input.runId]);
  const valid = raws.filter((raw) => !missingRequired(buildCandidate(raw.id, raw.payload_json, mapping, settings), settings)).length;
  if (raws.length > 0 && valid < raws.length * VALID_SHARE_NEEDED) {
    const needs = settings.requiredFields.map((field) => FIELD_NAMES[field] ?? field).join(" and ");
    return await stop([`With the columns matched automatically, only ${valid} of ${raws.length} rows had a valid ${needs}. That usually means a column is matched wrong, so nothing was imported. Check the match below.`]);
  }
  return await processImport(db, { runId: input.runId, mapping, user: input.user, auto: how });
}

const UNTOUCHED = ["invalid", "duplicate", "blocked_dnc", "in_close", "in_vici", "in_review"];

/**
 * Puts an imported file back to "match the columns": its leads are removed and the file's rows
 * stay, so a wrong match can be put right. Only while nobody has worked on its leads.
 */
export async function rematchImport(db: Db, input: { runId: number; user: { id: number; email: string } }): Promise<void> {
  await db.tx(async (tx) => {
    const run = await one<{ status: string; source_id: number }>(tx, "SELECT status, source_id FROM runs WHERE id = $1", [input.runId]);
    if (!run) throw new ImportError("That import does not exist.");
    if (run.status !== "done") throw new ImportError("Only a finished import can have its columns matched again.");
    const used = await one<{ worked: number; batched: number; enriched: number; decided: number; dependents: number }>(
      tx,
      `SELECT (SELECT count(*)::int FROM leads l WHERE l.run_id = $1 AND NOT (l.status = ANY($2::text[])) AND NOT (l.status = 'rejected' AND l.filter_hold IS NOT NULL)) AS worked,
              (SELECT count(*)::int FROM export_batch_leads b JOIN leads l ON l.id = b.lead_id WHERE l.run_id = $1) AS batched,
              (SELECT count(*)::int FROM leads l WHERE l.run_id = $1 AND (EXISTS (SELECT 1 FROM lead_enrichment e WHERE e.lead_id = l.id) OR EXISTS (SELECT 1 FROM enrich_run_leads e WHERE e.lead_id = l.id))) AS enriched,
              (SELECT count(*)::int FROM audit_decisions d JOIN leads l ON l.id = d.lead_id WHERE l.run_id = $1) AS decided,
              (SELECT count(*)::int FROM dedupe_matches m JOIN leads o ON o.id = m.matched_lead_id AND o.run_id = $1 JOIN leads d ON d.id = m.lead_id AND d.run_id <> $1) AS dependents`,
      [input.runId, UNTOUCHED],
    );
    const why = [
      used!.worked + used!.decided > 0 ? "some were approved, rejected or exported" : "",
      used!.batched > 0 ? "some are in an export batch" : "",
      used!.enriched > 0 ? "some were sent to enrichment" : "",
      used!.dependents > 0 ? "leads of a later import are marked as duplicates of them" : "",
    ].filter(Boolean);
    if (why.length > 0) {
      throw new ImportError(`This import's leads have been worked on since (${why.join("; ")}), so its columns cannot be matched again here. To redo it, ask an admin to delete the import, then bring the file in again.`);
    }
    const removed = await many<{ id: number }>(tx, "DELETE FROM leads WHERE run_id = $1 RETURNING id", [input.runId]);
    await tx.query("UPDATE runs SET status = 'needs_mapping', summary_json = NULL, started_at = NULL, finished_at = NULL, error = NULL, params_json = params_json - 'auto' - 'mapping' WHERE id = $1", [input.runId]);
    // The match that was just undone is not offered again as "what this source used last time".
    await tx.query("UPDATE sources SET config_json = config_json - 'mapping' WHERE id = $1", [run.source_id]);
    await logAudit(tx, input.user, "import.rematch", `run:${input.runId}`, { leadsRemoved: removed.length });
  });
}
