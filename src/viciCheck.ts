import type { FetchLike } from "./adapters/octoparse.js";
import { ViciError, viciLeadList, viciLeadSearch, viciListInfo, viciNumber, type ViciApi } from "./adapters/vicidial.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";
import { loadSettings } from "./settings.js";

// The live VICIdial check: every lead that could still reach an export has its phone number
// looked up in VICIdial. A number found there, in any list, holds the lead back as "already in
// VICIdial"; a number found in one of the lists the team keeps as do-not-call lists (Settings)
// blocks the lead as DNC. It runs in the background like an Octoparse pull, and only reads.
// Measured on 1 Dec 2026 against the live dialer: 169 leads in 16 seconds, 7 found.

type User = { id: number; email: string };

export type ViciCheck = {
  id: number;
  status: "running" | "done" | "failed";
  checked: number;
  found: number;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
};

const LIVE_HIT = "EXISTS (SELECT 1 FROM dedupe_matches m WHERE m.lead_id = l.id AND m.matched_ref LIKE 'vici_lead:%')";
// Leads that have not been looked up yet and still matter, and leads found in VICIdial before the
// app read which list they are in.
const WAITING = `l.phone_e164 IS NOT NULL AND (
  (l.vici_checked_at IS NULL AND l.status IN ('in_review', 'approved'))
  OR (l.status = 'in_vici' AND l.vici_lists IS NULL AND ${LIVE_HIT}))`;
// Gentle on the dialer: a few lookups at a time.
const AT_ONCE = 3;
const BATCH = 150;

const inFlight = new Set<Promise<void>>();

/** For tests: resolves when no check is running in this process. */
export async function viciChecksIdle(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

export async function failInterruptedViciChecks(db: Db): Promise<void> {
  await db.query(
    `UPDATE vici_checks SET status = 'failed', finished_at = now(), updated_at = now(),
            error = 'The app restarted while this check was running. Leads it had not reached are still waiting; start it again.'
     WHERE status = 'running'`,
  );
}

export type ViciState = {
  connected: boolean;
  waiting: number;
  // Where the leads still to look up came from (the Octoparse task or the uploaded file), in the
  // order they are looked up: the first one is the one being checked now.
  waitingFrom: { name: string; runId: number; waiting: number }[];
  checked: number;
  held: number;
  // Leads blocked because their number is on one of the VICIdial lists kept as do-not-call lists.
  dncBlocked: number;
  dncLists: { listId: string; name: string | null }[];
  latest: ViciCheck | null;
  running: boolean;
};

export type ViciCounts = { waiting: number; checked: number; held: number; dncBlocked: number };

/** What the live check found, for every lead or (runId) for the leads of one imported file. */
export async function viciCounts(db: Db, runId: number | null = null): Promise<ViciCounts> {
  const counts = await one<{ waiting: number; checked: number; held: number; dnc: number }>(
    db,
    `SELECT (count(*) FILTER (WHERE ${WAITING}))::int AS waiting,
            (count(*) FILTER (WHERE l.vici_checked_at IS NOT NULL))::int AS checked,
            (count(*) FILTER (WHERE l.vici_checked_at IS NOT NULL AND l.status = 'in_vici'))::int AS held,
            (count(*) FILTER (WHERE l.status = 'blocked_dnc' AND EXISTS (
               SELECT 1 FROM dedupe_matches m WHERE m.lead_id = l.id AND m.match_type = 'dnc' AND m.matched_ref LIKE 'vici_list:%')))::int AS dnc
     FROM leads l WHERE ($1::int IS NULL OR l.run_id = $1::int)`,
    [runId],
  );
  return { waiting: counts?.waiting ?? 0, checked: counts?.checked ?? 0, held: counts?.held ?? 0, dncBlocked: counts?.dnc ?? 0 };
}

export async function getViciState(db: Db, config: Pick<Config, "viciApi">): Promise<ViciState> {
  const counts = await viciCounts(db);
  const latest = await one<ViciCheck>(db, "SELECT * FROM vici_checks ORDER BY id DESC LIMIT 1");
  const waitingFrom = await many<{ name: string; runId: number; waiting: number }>(
    db,
    `SELECT s.name, r.id AS "runId", count(*)::int AS waiting
       FROM leads l JOIN runs r ON r.id = l.run_id JOIN sources s ON s.id = r.source_id
      WHERE ${WAITING}
      GROUP BY s.name, r.id ORDER BY min(l.id)`,
  );
  const ids = (await loadSettings(db)).viciDncListIds;
  const names = await many<{ list_id: string; name: string }>(db, "SELECT list_id, name FROM vici_list_names");
  return {
    connected: Boolean(config.viciApi),
    waiting: counts.waiting,
    waitingFrom,
    checked: counts.checked,
    held: counts.held,
    dncBlocked: counts.dncBlocked,
    dncLists: ids.map((listId) => ({ listId, name: names.find((row) => row.list_id === listId)?.name ?? null })),
    latest,
    running: latest?.status === "running",
  };
}

// Applies the "these VICIdial lists are do-not-call lists" setting to what the lookups found. It
// reads only what is stored, so it is also run when the setting changes.
export async function applyViciDncLists(db: Db): Promise<{ blocked: number; released: number }> {
  const ids = (await loadSettings(db)).viciDncListIds;
  return await db.tx(async (tx) => {
    // A lead blocked only because of a list that is no longer kept as a DNC list goes back to
    // "already in VICIdial": its number is still there.
    await tx.query("DELETE FROM dedupe_matches WHERE match_type = 'dnc' AND matched_ref LIKE 'vici_list:%' AND NOT (substr(matched_ref, 11) = ANY($1::text[]))", [ids]);
    const released = await many<{ id: number }>(
      tx,
      `UPDATE leads l SET status = 'in_vici', updated_at = now(),
              status_reason = 'Phone is already in VICIdial (list ' || replace(l.vici_lists, ',', ', ') || '), checked live'
       WHERE l.status = 'blocked_dnc' AND l.vici_lists IS NOT NULL AND l.vici_lists <> ''
         AND NOT EXISTS (SELECT 1 FROM dedupe_matches m WHERE m.lead_id = l.id AND m.match_type = 'dnc')
         AND NOT EXISTS (SELECT 1 FROM dnc_numbers n WHERE n.phone_e164 = l.phone_e164)
       RETURNING l.id`,
    );
    const hits = await many<{ id: number; list_id: string; name: string | null }>(
      tx,
      `SELECT DISTINCT ON (l.id) l.id, x.list_id, v.name
       FROM leads l
       CROSS JOIN LATERAL unnest(string_to_array(l.vici_lists, ',')) AS x(list_id)
       LEFT JOIN vici_list_names v ON v.list_id = x.list_id
       WHERE l.status IN ('in_vici', 'in_review', 'approved') AND l.vici_lists IS NOT NULL AND x.list_id = ANY($1::text[])
       ORDER BY l.id, x.list_id`,
      [ids],
    );
    if (hits.length > 0) {
      const payload = JSON.stringify(
        hits.map((hit) => ({
          id: hit.id,
          ref: `vici_list:${hit.list_id}`,
          reason: `Phone is on the VICIdial do-not-call list ${hit.name ? `"${hit.name}" (${hit.list_id})` : hit.list_id}, checked live`,
        })),
      );
      await tx.query(
        `UPDATE leads SET status = 'blocked_dnc', status_reason = x.reason, updated_at = now()
         FROM jsonb_to_recordset($1::jsonb) AS x(id int, reason text) WHERE leads.id = x.id`,
        [payload],
      );
      await tx.query(
        `INSERT INTO dedupe_matches (lead_id, match_type, matched_ref, rule_used)
         SELECT x.id, 'dnc', x.ref, 'phone' FROM jsonb_to_recordset($1::jsonb) AS x(id int, ref text)`,
        [payload],
      );
    }
    return { blocked: hits.length, released: released.length };
  });
}

type Waiting = { id: number; phone_e164: string };
type Names = Map<string, string | null>;

// Reads a list's name from VICIdial once per check and keeps it for the pages.
async function listName(db: Db, fetchImpl: FetchLike, api: ViciApi, names: Names, listId: string): Promise<string | null> {
  if (names.has(listId)) return names.get(listId) ?? null;
  const info = await viciListInfo(fetchImpl, api, listId);
  names.set(listId, info?.name ?? null);
  if (info) {
    await db.query(
      `INSERT INTO vici_list_names (list_id, name, campaign_id) VALUES ($1, $2, $3)
       ON CONFLICT (list_id) DO UPDATE SET name = EXCLUDED.name, campaign_id = EXCLUDED.campaign_id, fetched_at = now()`,
      [listId, info.name, info.campaignId],
    );
  }
  return info?.name ?? null;
}

async function lookUp(db: Db, fetchImpl: FetchLike, api: ViciApi, names: Names, lead: Waiting): Promise<boolean> {
  const number = viciNumber(lead.phone_e164);
  // A number outside the US and Canada cannot be compared the way VICIdial stores numbers.
  if (!number) {
    await db.query("UPDATE leads SET vici_checked_at = now(), vici_lists = '' WHERE id = $1", [lead.id]);
    return false;
  }
  const once = async () => {
    const result = await viciLeadSearch(fetchImpl, api, number);
    const lists: string[] = [];
    for (const leadId of result.leadIds.slice(0, 10)) {
      const listId = await viciLeadList(fetchImpl, api, leadId);
      if (listId && !lists.includes(listId)) lists.push(listId);
    }
    const labels: string[] = [];
    for (const listId of lists) {
      const name = await listName(db, fetchImpl, api, names, listId);
      labels.push(name ? `${listId} "${name}"` : listId);
    }
    return { ...result, lists, labels };
  };
  let result: Awaited<ReturnType<typeof once>>;
  try {
    result = await once();
  } catch (error) {
    if (!(error instanceof ViciError) || /refused the lookup/.test(error.message)) throw error;
    // One more try for a lookup that failed for a moment.
    result = await once();
  }
  if (!result.found) {
    await db.query("UPDATE leads SET vici_checked_at = now(), vici_lists = '' WHERE id = $1", [lead.id]);
    return false;
  }
  const where = result.labels.length > 0 ? `list ${result.labels.join(", ")}` : `VICIdial lead ${result.leadIds.slice(0, 5).join(", ")}`;
  await db.tx(async (tx) => {
    // Only a lead that is still on its way to an export is held back.
    await tx.query(
      `UPDATE leads SET vici_checked_at = now(), updated_at = now(), vici_lists = $3,
              status = CASE WHEN status IN ('in_review', 'approved') THEN 'in_vici' ELSE status END,
              status_reason = CASE WHEN status IN ('in_review', 'approved', 'in_vici') THEN $2 ELSE status_reason END
       WHERE id = $1`,
      [lead.id, `Phone is already in VICIdial (${where}), checked live`, result.lists.join(",")],
    );
    await tx.query(
      `INSERT INTO dedupe_matches (lead_id, match_type, matched_ref, rule_used)
       SELECT $1, 'vici', $2, 'phone'
       WHERE NOT EXISTS (SELECT 1 FROM dedupe_matches m WHERE m.lead_id = $1 AND m.matched_ref LIKE 'vici_lead:%')`,
      [lead.id, `vici_lead:${result.leadIds[0] ?? "unknown"}`],
    );
  });
  return true;
}

// Starts the check unless one is running. Returns null when there is nothing to do or it cannot
// start, so callers that start it automatically (after an import) never fail because of it.
export async function startViciCheck(db: Db, config: Pick<Config, "viciApi">, fetchImpl: FetchLike, input: { user: User }): Promise<{ checkId: number } | null> {
  const api = config.viciApi;
  if (!api) return null;
  const job = await db.tx(async (tx) => {
    if (await one(tx, "SELECT 1 FROM vici_checks WHERE status = 'running'")) return null;
    if (!(await one(tx, `SELECT 1 FROM leads l WHERE ${WAITING} LIMIT 1`))) return null;
    return await one<{ id: number }>(tx, "INSERT INTO vici_checks (status, requested_by) VALUES ('running', $1) RETURNING id", [input.user.id]);
  });
  if (!job) return null;
  const checkId = job.id;

  const work = (async () => {
    let checked = 0;
    let found = 0;
    try {
      const names: Names = new Map();
      // The names of the do-not-call lists, so a blocked lead says which list it is on.
      // A name that cannot be read for a moment is read again when a lead is found in that list.
      for (const listId of (await loadSettings(db)).viciDncListIds) {
        await listName(db, fetchImpl, api, names, listId).catch((error) => {
          if (!(error instanceof ViciError) || /refused the lookup/.test(error.message)) throw error;
        });
      }
      // Keeps going until nothing is waiting, so leads imported while it runs are covered too.
      for (;;) {
        const leads = await many<Waiting>(db, `SELECT l.id, l.phone_e164 FROM leads l WHERE ${WAITING} ORDER BY l.id LIMIT ${BATCH}`);
        if (leads.length === 0) break;
        for (let start = 0; start < leads.length; start += AT_ONCE) {
          const results = await Promise.all(leads.slice(start, start + AT_ONCE).map((lead) => lookUp(db, fetchImpl, api, names, lead)));
          checked += results.length;
          found += results.filter(Boolean).length;
          await db.query("UPDATE vici_checks SET checked = $2, found = $3, updated_at = now() WHERE id = $1", [checkId, checked, found]);
        }
        await applyViciDncLists(db);
      }
      const dnc = await applyViciDncLists(db);
      await db.query("UPDATE vici_checks SET status = 'done', checked = $2, found = $3, finished_at = now(), updated_at = now() WHERE id = $1", [checkId, checked, found]);
      await logAudit(db, input.user, "vici.checked", null, { checkId, checked, found, dncBlockedAtEnd: dnc.blocked });
    } catch (error) {
      if (!(error instanceof ViciError)) console.error(`[vici] check ${checkId} failed`, error);
      const message = error instanceof ViciError ? error.message : "Something went wrong on our side, and it has been logged.";
      // What was found before it stopped is still sorted into "already there" and "do not call".
      await applyViciDncLists(db).catch((failure) => console.error(`[vici] check ${checkId}: could not apply the DNC lists`, failure));
      await db
        .query("UPDATE vici_checks SET status = 'failed', checked = $2, found = $3, error = $4, finished_at = now(), updated_at = now() WHERE id = $1", [
          checkId,
          checked,
          found,
          `${message} ${checked} lead(s) were checked before it stopped; the rest are still waiting.`,
        ])
        .catch((failure) => console.error(`[vici] check ${checkId}: could not record the failure`, failure));
    }
  })();
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
  return { checkId };
}
