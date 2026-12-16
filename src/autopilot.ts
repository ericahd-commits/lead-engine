import { ApifyError } from "./adapters/apify.js";
import type { FetchLike } from "./adapters/octoparse.js";
import { ApprovalError, requestApproval } from "./approvals.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";
import { APIFY_MIN_RUN_LIMIT_USD, collectEnrichRun, countEligible, createEnrichRun, EnrichError, holdLowReviewLeads, monthSpend, perLeadMaxUsd, startEnrichRun } from "./enrich.js";
import { createBatch, ExportError, waitingByScrape } from "./exports.js";
import { applyFilters } from "./filters.js";
import { GateError } from "./gate.js";
import { CLOSED_REASON } from "./reviews.js";
import { loadSettings } from "./settings.js";
import { getViciState, startViciCheck } from "./viciCheck.js";

// Hands-free mode (decided by Ericah on 2 Dec 2026): after an import the app moves the leads
// along by itself. VICIdial is checked, the leads that are left are enriched within the monthly
// cap, and the export batch is prepared and put in front of an admin. Approving the leads that
// passed every check has its own switch (autoApprove) and works with hands-free on or off. That admin's approval of the batch is the one human step: nothing leaves the
// app without it. Switched off in Settings, every step waits for a person as before.

type Actor = { id: number; email: string; role: string };

export type TickResult = {
  collected: number;
  viciStarted: boolean;
  enrichStarted: number | null;
  approved: number;
  batchId: number | null;
  // Why the pipeline is standing still, in words for the pages. null when it is not.
  waitingOn: string | null;
};

// How long the app waits before trying again something that just failed, so a broken connection
// is not hammered every half minute.
const RETRY_AFTER_MIN = 30;

// Work the app does by itself is recorded under the first admin's account (tables need an
// owner) and marked as automatic in the audit log.
async function actor(db: Db): Promise<Actor | null> {
  return await one<Actor>(db, "SELECT id, email, role FROM users WHERE role = 'admin' AND active ORDER BY id LIMIT 1");
}

let busy = false;

/** One pass over the pipeline. Safe to call often; a second call while one runs does nothing. */
export async function pipelineTick(db: Db, config: Config, fetchImpl: FetchLike): Promise<TickResult> {
  const result: TickResult = { collected: 0, viciStarted: false, enrichStarted: null, approved: 0, batchId: null, waitingOn: null };
  if (busy) return result;
  busy = true;
  try {
    // Results of finished runs are stored whether or not hands-free is on. Reading costs nothing.
    for (const run of await many<{ id: number }>(db, "SELECT id FROM enrich_runs WHERE status = 'running' ORDER BY id")) {
      try {
        if ((await collectEnrichRun(db, config, fetchImpl, run.id)).status !== "running") result.collected += 1;
      } catch (error) {
        if (!(error instanceof ApifyError)) throw error;
      }
    }

    const settings = await loadSettings(db);
    // Blocked words and held brands come first: such a lead is not looked up, enriched or approved.
    await applyFilters(db);
    // The minimum-reviews rule keeps leads out of enrichment, whoever starts the run.
    await holdLowReviewLeads(db);
    // Review. It spends nothing and sends nothing out, so it has its own switch and runs whether
    // or not hands-free is on.
    if (settings.autoApprove) result.approved = await reviewByRule(db, settings.enrichMinReviews);
    if (!settings.handsFree) return result;
    const who = await actor(db);
    if (!who) return result;
    // Hands-free needs both services: without the VICIdial lookup a duplicate could get through.
    if (!config.viciApi || !config.apifyApiToken) {
      result.waitingOn = `${!config.viciApi ? "VICIdial" : "Apify"} is not connected, so leads wait for a person.`;
      return result;
    }

    // 1. VICIdial: every lead is looked up before a cent is spent on it.
    const vici = await getViciState(db, config);
    if (vici.waiting > 0) {
      const failedLately = vici.latest?.status === "failed" && vici.latest.finished_at !== null && Date.now() - new Date(vici.latest.finished_at).getTime() < RETRY_AFTER_MIN * 60_000;
      if (!vici.running && !failedLately) result.viciStarted = Boolean(await startViciCheck(db, config, fetchImpl, { user: who }));
      result.waitingOn = failedLately ? "The VICIdial check failed; it is tried again every half hour." : "VICIdial is being checked.";
      return result;
    }

    // 2. Enrichment, one run at a time, never past the monthly cap.
    const inFlight = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM enrich_runs WHERE status IN ('awaiting_approval', 'approved', 'running')");
    if ((inFlight?.n ?? 0) > 0) {
      result.waitingOn = "An enrichment run is in progress.";
      return result;
    }
    const eligible = await countEligible(db, null);
    if (eligible > 0) {
      const failedLately = await one(
        db,
        `SELECT 1 FROM enrich_runs WHERE auto AND status = 'failed' AND external_run_id IS NULL AND finished_at > now() - interval '${RETRY_AFTER_MIN} minutes' LIMIT 1`,
      );
      const left = settings.enrichMonthlyCapUsd - (await monthSpend(db));
      // Apify takes no run with a limit under $0.50, so less than that left is the same as nothing left.
      const room = left < APIFY_MIN_RUN_LIMIT_USD ? 0 : Math.floor((left - 0.02) / perLeadMaxUsd(settings));
      if (failedLately) {
        result.waitingOn = "Enrichment could not start; it is tried again every half hour.";
      } else if (room < 1) {
        result.waitingOn = `This month's enrichment limit is used up, so ${eligible} lead(s) wait. An admin can raise the limit in Settings.`;
      } else {
        try {
          const run = await createEnrichRun(db, { user: who, importId: null, limit: Math.min(eligible, room), auto: true });
          try {
            await startEnrichRun(db, config, fetchImpl, { user: who, runId: run.runId });
            result.enrichStarted = run.runId;
            await logAudit(db, "system", "autopilot.enrich_started", `enrich_run:${run.runId}`, { leads: run.leads, maxCostUsd: run.maxCostUsd });
            result.waitingOn = "An enrichment run is in progress.";
            return result;
          } catch (error) {
            if (!(error instanceof ApifyError) && !(error instanceof EnrichError) && !(error instanceof GateError)) throw error;
            // Nothing was spent. The run is closed so its leads are free for the next try.
            await db.query("UPDATE enrich_runs SET status = 'failed', finished_at = now(), error = $2 WHERE id = $1 AND status = 'approved'", [run.runId, (error as Error).message]);
            result.waitingOn = `Enrichment could not start: ${(error as Error).message}`;
          }
        } catch (error) {
          if (!(error instanceof EnrichError)) throw error;
          result.waitingOn = error.message;
        }
      }
    }

    // 3. Export: the approved leads go into batches that wait for an admin, one per scrape and
    // industry, so two scrapes never share a file and each batch suits one VICIdial list.
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    for (const scrape of await waitingByScrape(db)) {
      try {
        const made = await createBatch(db, { user: who, name: `${scrape.name} · automatic ${stamp}`, targetRef: null, runId: scrape.runId });
        result.batchId = made.batchId;
        for (const batch of made.batches) {
          await logAudit(db, "system", "autopilot.batch_prepared", `export_batch:${batch.batchId}`, { leads: batch.leadCount, scrape: scrape.name, group: batch.group });
          // With two-person approval on, the request has to come from a person, so the batch is
          // left as a draft for someone to send for approval.
          if (!config.requireSecondApprover && !batch.draft) {
            await requestApproval(db, { user: who, subjectType: "export_batch", subjectId: batch.batchId, note: "Prepared automatically (hands-free)." });
          }
        }
      } catch (error) {
        if (!(error instanceof ExportError) && !(error instanceof ApprovalError)) throw error;
      }
    }
    return result;
  } finally {
    busy = false;
  }
}

export { CLOSED_REASON };

/**
 * Review without a reviewer. A lead that was looked up in VICIdial and went through enrichment is
 * approved; one Google marks as permanently closed is rejected (a reviewer can still approve it
 * from the Rejected tab). Left for a person: leads someone asked for more information on.
 * Returns how many were approved.
 */
async function reviewByRule(db: Db, minReviews: number): Promise<number> {
  const READY = `l.status = 'in_review' AND l.phone_e164 IS NOT NULL AND l.vici_checked_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM audit_decisions d WHERE d.lead_id = l.id AND d.decision = 'needs_info')`;
  const closed = await many<{ id: number }>(
    db,
    `UPDATE leads l SET status = 'rejected', status_reason = $1, updated_at = now()
     WHERE ${READY} AND EXISTS (SELECT 1 FROM lead_enrichment e WHERE e.lead_id = l.id AND e.permanently_closed IS TRUE)
     RETURNING l.id`,
    [CLOSED_REASON],
  );
  if (closed.length > 0) {
    await logAudit(db, "system", "autopilot.leads_rejected", null, { count: closed.length, reason: CLOSED_REASON, leads: closed.map((row) => row.id) });
  }
  // The minimum-reviews rule again, now with the count Google itself returned (the scraped row
  // may not have had one, or it changed).
  if (minReviews > 0) {
    const few = await many<{ id: number }>(
      db,
      `UPDATE leads l SET status = 'rejected', status_reason = 'Fewer than ${minReviews} Google reviews (it has ' || e.reviews_count || ').', updated_at = now()
         FROM lead_enrichment e
        WHERE e.lead_id = l.id AND ${READY} AND e.outcome = 'matched' AND e.reviews_count < ${minReviews}
        RETURNING l.id`,
    );
    if (few.length > 0) await logAudit(db, "system", "autopilot.leads_rejected", null, { count: few.length, reason: `Fewer than ${minReviews} Google reviews.`, leads: few.map((row) => row.id) });
  }
  const approved = await many<{ id: number }>(
    db,
    `UPDATE leads l SET status = 'approved', status_reason = NULL, updated_at = now()
     WHERE ${READY} AND EXISTS (SELECT 1 FROM lead_enrichment e WHERE e.lead_id = l.id AND e.permanently_closed IS NOT TRUE)
     RETURNING l.id`,
  );
  if (approved.length > 0) {
    await logAudit(db, "system", "autopilot.leads_approved", null, { count: approved.length, leads: approved.map((row) => row.id) });
  }
  return approved.length;
}

/** Runs the pipeline every half minute for as long as the server is up. */
export function startAutopilot(db: Db, config: Config, fetchImpl: FetchLike, everyMs = 30_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    pipelineTick(db, config, fetchImpl).catch((error) => console.error("[autopilot] a pass failed", error));
  }, everyMs);
  timer.unref();
  return timer;
}
