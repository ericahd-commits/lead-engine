import { logAudit } from "./audit.js";
import { one, type Db } from "./db/db.js";

export class ResetError extends Error {}

export type ResetCounts = { imports: number; leads: number; enrichRuns: number; batches: number };

export async function countForReset(db: Db): Promise<ResetCounts> {
  const row = await one<ResetCounts>(
    db,
    `SELECT (SELECT count(*)::int FROM runs) AS imports, (SELECT count(*)::int FROM leads) AS leads,
            (SELECT count(*)::int FROM enrich_runs) AS "enrichRuns", (SELECT count(*)::int FROM export_batches) AS batches`,
  );
  return row ?? { imports: 0, leads: 0, enrichRuns: 0, batches: 0 };
}

// "Start over": removes every import, lead, enrichment result, export batch and the requests and
// job history that belong to them, so the pipeline can be walked through again from step 1.
// Kept: accounts, settings, the audit log, uploaded DNC and VICIdial / Close files, and the names
// of the VICIdial lists. It cannot be undone, and it is refused while something is running.
export async function startOver(db: Db, user: { id: number; email: string }): Promise<ResetCounts> {
  return await db.tx(async (tx) => {
    const busy = await one<{ what: string }>(
      tx,
      `SELECT 'An enrichment run' AS what FROM enrich_runs WHERE status = 'running'
       UNION ALL SELECT 'A VICIdial check' FROM vici_checks WHERE status = 'running'
       UNION ALL SELECT 'An Octoparse pull' FROM pull_jobs WHERE status = 'running' LIMIT 1`,
    );
    if (busy) throw new ResetError(`${busy.what} is running. Wait for it to finish, then start over.`);

    const counts = await countForReset(tx);
    await tx.query("DELETE FROM approvals");
    await tx.query("DELETE FROM export_batches");
    await tx.query("DELETE FROM lead_enrichment");
    await tx.query("DELETE FROM enrich_runs");
    await tx.query("DELETE FROM pull_jobs");
    await tx.query("DELETE FROM vici_checks");
    // Takes the raw rows, the leads and everything recorded about them with it.
    await tx.query("DELETE FROM runs");
    await logAudit(tx, user, "reset.started_over", null, counts);
    return counts;
  });
}
