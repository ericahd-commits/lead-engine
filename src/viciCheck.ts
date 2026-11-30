import type { FetchLike } from "./adapters/octoparse.js";
import { ViciError, viciLeadSearch, viciNumber, type ViciApi } from "./adapters/vicidial.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";

// The live VICIdial check: every lead that could still reach an export has its phone number
// looked up in VICIdial. A number found there, in any list, holds the lead back as "already in
// VICIdial". It runs in the background like an Octoparse pull, and only reads.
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

// Leads that have not been looked up yet and still matter.
const WAITING = "l.vici_checked_at IS NULL AND l.phone_e164 IS NOT NULL AND l.status IN ('in_review', 'approved')";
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
  checked: number;
  held: number;
  latest: ViciCheck | null;
  running: boolean;
};

export async function getViciState(db: Db, config: Pick<Config, "viciApi">): Promise<ViciState> {
  const counts = await one<{ waiting: number; checked: number; held: number }>(
    db,
    `SELECT (count(*) FILTER (WHERE ${WAITING}))::int AS waiting,
            (count(*) FILTER (WHERE l.vici_checked_at IS NOT NULL))::int AS checked,
            (count(*) FILTER (WHERE l.vici_checked_at IS NOT NULL AND l.status = 'in_vici'))::int AS held
     FROM leads l`,
  );
  const latest = await one<ViciCheck>(db, "SELECT * FROM vici_checks ORDER BY id DESC LIMIT 1");
  return { connected: Boolean(config.viciApi), waiting: counts?.waiting ?? 0, checked: counts?.checked ?? 0, held: counts?.held ?? 0, latest, running: latest?.status === "running" };
}

type Waiting = { id: number; phone_e164: string };

async function lookUp(db: Db, fetchImpl: FetchLike, api: ViciApi, lead: Waiting): Promise<boolean> {
  const number = viciNumber(lead.phone_e164);
  // A number outside the US and Canada cannot be compared the way VICIdial stores numbers.
  if (!number) {
    await db.query("UPDATE leads SET vici_checked_at = now() WHERE id = $1", [lead.id]);
    return false;
  }
  let result: Awaited<ReturnType<typeof viciLeadSearch>>;
  try {
    result = await viciLeadSearch(fetchImpl, api, number);
  } catch (error) {
    if (!(error instanceof ViciError) || /refused the lookup/.test(error.message)) throw error;
    // One more try for a lookup that failed for a moment.
    result = await viciLeadSearch(fetchImpl, api, number);
  }
  if (!result.found) {
    await db.query("UPDATE leads SET vici_checked_at = now() WHERE id = $1", [lead.id]);
    return false;
  }
  const ids = result.leadIds.slice(0, 5).join(", ");
  await db.tx(async (tx) => {
    // Only a lead that is still on its way to an export is held back.
    await tx.query(
      `UPDATE leads SET vici_checked_at = now(), updated_at = now(),
              status = CASE WHEN status IN ('in_review', 'approved') THEN 'in_vici' ELSE status END,
              status_reason = CASE WHEN status IN ('in_review', 'approved') THEN $2 ELSE status_reason END
       WHERE id = $1`,
      [lead.id, `Phone is already in VICIdial${ids ? ` (VICIdial lead ${ids})` : ""}, checked live`],
    );
    await tx.query("INSERT INTO dedupe_matches (lead_id, match_type, matched_ref, rule_used) VALUES ($1, 'vici', $2, 'phone')", [
      lead.id,
      `vici_lead:${result.leadIds[0] ?? "unknown"}`,
    ]);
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
      // Keeps going until nothing is waiting, so leads imported while it runs are covered too.
      for (;;) {
        const leads = await many<Waiting>(db, `SELECT l.id, l.phone_e164 FROM leads l WHERE ${WAITING} ORDER BY l.id LIMIT ${BATCH}`);
        if (leads.length === 0) break;
        for (let start = 0; start < leads.length; start += AT_ONCE) {
          const results = await Promise.all(leads.slice(start, start + AT_ONCE).map((lead) => lookUp(db, fetchImpl, api, lead)));
          checked += results.length;
          found += results.filter(Boolean).length;
          await db.query("UPDATE vici_checks SET checked = $2, found = $3, updated_at = now() WHERE id = $1", [checkId, checked, found]);
        }
      }
      await db.query("UPDATE vici_checks SET status = 'done', checked = $2, found = $3, finished_at = now(), updated_at = now() WHERE id = $1", [checkId, checked, found]);
      await logAudit(db, input.user, "vici.checked", null, { checkId, checked, found });
    } catch (error) {
      if (!(error instanceof ViciError)) console.error(`[vici] check ${checkId} failed`, error);
      const message = error instanceof ViciError ? error.message : "Something went wrong on our side, and it has been logged.";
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
