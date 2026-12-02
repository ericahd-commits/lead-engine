import { ApifyError } from "./adapters/apify.js";
import type { FetchLike } from "./adapters/octoparse.js";
import { ApprovalError, requestApproval } from "./approvals.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";
import { collectEnrichRun, countEligible, createEnrichRun, EnrichError, monthSpend, perLeadMaxUsd, startEnrichRun } from "./enrich.js";
import { createBatch, ExportError } from "./exports.js";
import { GateError } from "./gate.js";
import { loadSettings } from "./settings.js";
import { getViciState, startViciCheck } from "./viciCheck.js";

// Hands-free mode (decided by Ericah on 2 Dec 2026): after an import the app moves the leads
// along by itself. VICIdial is checked, the leads that are left are enriched within the monthly
// cap, leads that passed every check are approved, and the export batch is prepared and put in
// front of an admin. That admin's approval of the batch is the one human step: nothing leaves the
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
      const room = Math.floor((settings.enrichMonthlyCapUsd - (await monthSpend(db)) - 0.02) / perLeadMaxUsd(settings));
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

    // 3. Review: a lead that was looked up in VICIdial and went through enrichment is approved.
    // Left for a person: leads a reviewer asked for more information on, and businesses Google
    // marks as permanently closed.
    const approved = await many<{ id: number }>(
      db,
      `UPDATE leads l SET status = 'approved', status_reason = NULL, updated_at = now()
       WHERE l.status = 'in_review' AND l.phone_e164 IS NOT NULL AND l.vici_checked_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM lead_enrichment e WHERE e.lead_id = l.id AND e.permanently_closed IS NOT TRUE)
         AND NOT EXISTS (SELECT 1 FROM audit_decisions d WHERE d.lead_id = l.id AND d.decision = 'needs_info')
       RETURNING l.id`,
    );
    result.approved = approved.length;
    if (approved.length > 0) {
      await logAudit(db, "system", "autopilot.leads_approved", null, { count: approved.length, leads: approved.map((row) => row.id) });
    }

    // 4. Export: the approved leads go into a batch that waits for an admin.
    const ready = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM leads l WHERE l.status = 'approved'
         AND NOT EXISTS (SELECT 1 FROM export_batch_leads b JOIN export_batches e ON e.id = b.batch_id WHERE b.lead_id = l.id AND e.status <> 'failed')`,
    );
    if ((ready?.n ?? 0) > 0) {
      try {
        const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
        const batch = await createBatch(db, { user: who, name: `Automatic batch ${stamp}`, targetRef: null, runId: null });
        result.batchId = batch.batchId;
        await logAudit(db, "system", "autopilot.batch_prepared", `export_batch:${batch.batchId}`, { leads: batch.leadCount });
        // With two-person approval on, the request has to come from a person, so the batch is
        // left as a draft for someone to send for approval.
        if (!config.requireSecondApprover) {
          await requestApproval(db, { user: who, subjectType: "export_batch", subjectId: batch.batchId, note: "Prepared automatically (hands-free)." });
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

/** Runs the pipeline every half minute for as long as the server is up. */
export function startAutopilot(db: Db, config: Config, fetchImpl: FetchLike, everyMs = 30_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    pipelineTick(db, config, fetchImpl).catch((error) => console.error("[autopilot] a pass failed", error));
  }, everyMs);
  timer.unref();
  return timer;
}
