import { logAudit } from "./audit.js";
import { many, one, type Db } from "./db/db.js";
import { applyFilters } from "./filters.js";
import { phonesOnDnc } from "./pipeline/dnc.js";

export class ReviewError extends Error {}

export type Decision = "approve" | "reject" | "needs_info";
type User = { id: number; email: string };

// Which statuses a decision may be applied from, and where it leaves the lead.
const RULES: Record<Decision, { from: string[]; to: string | null }> = {
  approve: { from: ["in_review", "rejected"], to: "approved" },
  reject: { from: ["in_review", "approved"], to: "rejected" },
  needs_info: { from: ["in_review"], to: null },
};

export async function decideLeads(
  db: Db,
  input: { user: User; leadIds: number[]; decision: Decision; reason: string | null },
): Promise<{ changed: number; skipped: number }> {
  const reason = input.reason?.replace(/\s+/g, " ").trim() || null;
  if (input.decision !== "approve" && !reason) {
    throw new ReviewError(input.decision === "reject" ? "Give a reason for rejecting." : "Say what information is missing.");
  }
  const leadIds = [...new Set(input.leadIds)].filter((id) => Number.isInteger(id));
  if (leadIds.length === 0) throw new ReviewError("Select at least one lead.");
  const rule = RULES[input.decision];

  return await db.tx(async (tx) => {
    const eligible = await many<{ id: number }>(
      tx,
      `SELECT id FROM leads
       WHERE id IN (SELECT (jsonb_array_elements_text($1::jsonb))::int)
         AND status IN (SELECT jsonb_array_elements_text($2::jsonb))
         -- A lead a filter holds is let through by changing the rule (the Filters page), not here.
         AND NOT (status = 'rejected' AND filter_hold IS NOT NULL)
       ORDER BY id FOR UPDATE`,
      [JSON.stringify(leadIds), JSON.stringify(rule.from)],
    );
    const ids = eligible.map((row) => row.id);
    if (ids.length > 0) {
      const payload = JSON.stringify(ids);
      if (rule.to) {
        await tx.query(
          `UPDATE leads SET status = $2, status_reason = $3, updated_at = now()
           WHERE id IN (SELECT (jsonb_array_elements_text($1::jsonb))::int)`,
          [payload, rule.to, input.decision === "reject" ? reason : null],
        );
      }
      await tx.query(
        `INSERT INTO audit_decisions (lead_id, reviewer_user_id, decision, reason)
         SELECT value::int, $2, $3, $4 FROM jsonb_array_elements_text($1::jsonb)`,
        [payload, input.user.id, input.decision, reason],
      );
      await logAudit(tx, input.user, `review.${input.decision}`, null, { leads: ids, reason });
    }
    return { changed: ids.length, skipped: leadIds.length - ids.length };
  });
}

// A reviewer overruling the duplicate check for one lead. The lead goes to review, unless its
// number is on a DNC list right now, in which case it is blocked instead.
export async function markNotDuplicate(
  db: Db,
  input: { user: User; leadId: number; reason: string | null },
): Promise<"in_review" | "blocked_dnc"> {
  const reason = input.reason?.replace(/\s+/g, " ").trim() || null;
  if (!reason) throw new ReviewError("Say why this is not a duplicate.");

  return await db.tx(async (tx) => {
    const lead = await one<{ id: number; status: string; phone_e164: string | null }>(
      tx,
      "SELECT id, status, phone_e164 FROM leads WHERE id = $1 FOR UPDATE",
      [input.leadId],
    );
    if (!lead) throw new ReviewError("That lead does not exist.");
    if (lead.status !== "duplicate") throw new ReviewError("This lead is not marked as a duplicate.");

    const list = lead.phone_e164 ? (await phonesOnDnc(tx, [lead.phone_e164])).get(lead.phone_e164) : undefined;
    const status = list ? "blocked_dnc" : "in_review";
    await tx.query("UPDATE leads SET status = $2, status_reason = $3, updated_at = now() WHERE id = $1", [
      lead.id,
      status,
      list ? `Phone is on the DNC list "${list}"` : null,
    ]);
    await tx.query(
      "INSERT INTO audit_decisions (lead_id, reviewer_user_id, decision, reason) VALUES ($1, $2, 'not_duplicate', $3)",
      [lead.id, input.user.id, reason],
    );
    await logAudit(tx, input.user, "review.not_duplicate", `lead:${lead.id}`, { reason, status });
    return status;
  });
}

export const CLOSED_REASON = "Google lists this business as permanently closed.";

export type RunExportState = {
  // Enriched leads of the run a person has not decided on yet.
  toApprove: number;
  // Approved leads of the run that are in no batch yet.
  ready: number;
  // Leads of the run still in review that VICIdial has not been asked about.
  unchecked: number;
  batches: number[];
};

const NOT_IN_BATCH = `NOT EXISTS (SELECT 1 FROM export_batch_leads b JOIN export_batches x ON x.id = b.batch_id WHERE b.lead_id = l.id AND x.status <> 'failed')`;

/**
 * Where the leads of each enrichment run stand on the way to Export, for the Runs table.
 * needVici: VICIdial is connected, so a lead it was not asked about waits for that lookup.
 */
export async function runExportStates(db: Db, needVici: boolean): Promise<Map<number, RunExportState>> {
  const rows = await many<{ run_id: number; to_approve: number; ready: number; unchecked: number }>(
    db,
    `SELECT r.run_id,
            (count(*) FILTER (WHERE l.status = 'in_review' AND l.phone_e164 IS NOT NULL AND e.lead_id IS NOT NULL AND ($1::boolean IS FALSE OR l.vici_checked_at IS NOT NULL)))::int AS to_approve,
            (count(*) FILTER (WHERE l.status = 'approved' AND ${NOT_IN_BATCH}))::int AS ready,
            (count(*) FILTER (WHERE l.status = 'in_review' AND l.phone_e164 IS NOT NULL AND e.lead_id IS NOT NULL AND $1::boolean AND l.vici_checked_at IS NULL))::int AS unchecked
       FROM enrich_run_leads r JOIN leads l ON l.id = r.lead_id
       LEFT JOIN lead_enrichment e ON e.lead_id = l.id
      GROUP BY r.run_id`,
    [needVici],
  );
  const states = new Map<number, RunExportState>();
  for (const row of rows) states.set(row.run_id, { toApprove: row.to_approve, ready: row.ready, unchecked: row.unchecked, batches: [] });
  const batches = await many<{ run_id: number; batch_id: number }>(
    db,
    `SELECT DISTINCT r.run_id, b.batch_id
       FROM enrich_run_leads r JOIN export_batch_leads b ON b.lead_id = r.lead_id
       JOIN export_batches x ON x.id = b.batch_id
      WHERE x.status <> 'failed' ORDER BY b.batch_id`,
  );
  for (const row of batches) states.get(row.run_id)?.batches.push(row.batch_id);
  return states;
}

/**
 * A person approving a finished enrichment run from the Enrich page, without going through
 * Review (asked for on 8 Dec 2026). Every enriched lead of the run that is still in review is
 * approved, by the same rule the automatic review uses: a business Google lists as permanently
 * closed is rejected, and so is one with fewer Google reviews than the minimum. Leads someone
 * asked for more information on are approved too: this is a person's decision.
 */
export async function approveEnrichRun(
  db: Db,
  input: { user: User; runId: number; minReviews: number; needVici: boolean },
): Promise<{ approved: number; closed: number; few: number }> {
  const min = Math.max(0, Math.floor(input.minReviews));
  return await db.tx(async (tx) => {
    const run = await one<{ status: string }>(tx, "SELECT status FROM enrich_runs WHERE id = $1", [input.runId]);
    if (!run) throw new ReviewError("That enrichment run does not exist.");
    if (run.status !== "done") throw new ReviewError("This run has not finished, so there is nothing to approve yet.");
    // Google's own category or website can show what the scraped row did not.
    await applyFilters(tx);
    const leads = await many<{ id: number; closed: boolean | null; outcome: string; reviews: number | null }>(
      tx,
      `SELECT l.id, e.permanently_closed AS closed, e.outcome, e.reviews_count AS reviews
         FROM enrich_run_leads r JOIN leads l ON l.id = r.lead_id
         JOIN lead_enrichment e ON e.lead_id = l.id
        WHERE r.run_id = $1 AND l.status = 'in_review' AND l.phone_e164 IS NOT NULL
          AND ($2::boolean IS FALSE OR l.vici_checked_at IS NOT NULL)
        ORDER BY l.id FOR UPDATE OF l`,
      [input.runId, input.needVici],
    );
    const closed = leads.filter((lead) => lead.closed === true);
    const few = leads.filter((lead) => lead.closed !== true && min > 0 && lead.outcome === "matched" && lead.reviews !== null && lead.reviews < min);
    const gone = new Set([...closed, ...few].map((lead) => lead.id));
    const approved = leads.filter((lead) => !gone.has(lead.id));
    const set = async (ids: number[], status: string, decision: Decision, reasonSql: string, reason: string | null) => {
      if (ids.length === 0) return;
      const payload = JSON.stringify(ids);
      await tx.query(
        `UPDATE leads l SET status = $2, status_reason = ${reasonSql}, updated_at = now()
           FROM lead_enrichment e
          WHERE e.lead_id = l.id AND l.id IN (SELECT (jsonb_array_elements_text($1::jsonb))::int)`,
        [payload, status],
      );
      await tx.query(
        `INSERT INTO audit_decisions (lead_id, reviewer_user_id, decision, reason)
         SELECT value::int, $2, $3, $4 FROM jsonb_array_elements_text($1::jsonb)`,
        [payload, input.user.id, decision, reason],
      );
    };
    await set(closed.map((lead) => lead.id), "rejected", "reject", `'${CLOSED_REASON}'`, CLOSED_REASON);
    await set(few.map((lead) => lead.id), "rejected", "reject", `'Fewer than ${min} Google reviews (it has ' || e.reviews_count || ').'`, `Fewer than ${min} Google reviews.`);
    await set(approved.map((lead) => lead.id), "approved", "approve", "NULL", null);
    if (leads.length > 0) {
      await logAudit(tx, input.user, "review.enrich_run_approved", `enrich_run:${input.runId}`, {
        approved: approved.length,
        closed: closed.length,
        fewReviews: few.length,
      });
    }
    return { approved: approved.length, closed: closed.length, few: few.length };
  });
}
