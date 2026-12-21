import { logAudit } from "./audit.js";
import { many, one, type Db } from "./db/db.js";
import { KNOWN_LABEL, recheckKnown, type KnownKind } from "./pipeline/known.js";

export class DeleteError extends Error {}

type User = { id: number; email: string };

export type RunDeleteInfo = {
  kind: "run";
  runId: number;
  source: string;
  fileName: string | null;
  // The leads and raw rows the delete removes. All of them, unless some leads are in an export batch.
  leads: number;
  rawRecords: number;
  // Leads of this run that sit in an export batch. They stay, with their raw rows and the import
  // itself, so what was exported keeps its record; everything else of the import is removed
  // (asked on 22 Dec 2026: a partly exported scrape could not be deleted at all).
  inExportBatches: number;
  // Leads from other imports marked as duplicates of leads this removes. They go back to review.
  duplicatesPointingHere: number;
  canBeUndone: false;
};

// True for a lead (by its alias in the query) that is in any export batch.
const batched = (lead: string) => `EXISTS (SELECT 1 FROM export_batch_leads b WHERE b.lead_id = ${lead}.id)`;

// An import with nothing but batched leads left has nothing a delete could take away.
export const nothingToDelete = (info: RunDeleteInfo) => info.inExportBatches > 0 && info.leads === 0 && info.rawRecords === 0;

export const NOTHING_TO_DELETE = "Every lead left in this import is in an export batch, so there is nothing to delete.";

export async function describeRunDelete(db: Db, runId: number): Promise<RunDeleteInfo> {
  const row = await one<{
    source: string;
    file_name: string | null;
    leads: number;
    raws: number;
    in_batches: number;
    dependents: number;
  }>(
    db,
    `SELECT s.name AS source, r.file_name,
       (SELECT count(*)::int FROM leads l WHERE l.run_id = $1 AND NOT ${batched("l")}) AS leads,
       (SELECT count(*)::int FROM raw_records w WHERE w.run_id = $1 AND w.id NOT IN (
          SELECT l.source_record_id FROM leads l WHERE l.run_id = $1 AND l.source_record_id IS NOT NULL AND ${batched("l")})) AS raws,
       (SELECT count(*)::int FROM leads l WHERE l.run_id = $1 AND ${batched("l")}) AS in_batches,
       (SELECT count(DISTINCT d.id)::int FROM dedupe_matches m
          JOIN leads o ON o.id = m.matched_lead_id AND o.run_id = $1 AND NOT ${batched("o")}
          JOIN leads d ON d.id = m.lead_id AND d.run_id <> $1 AND d.status = 'duplicate') AS dependents
     FROM runs r JOIN sources s ON s.id = r.source_id WHERE r.id = $1`,
    [runId],
  );
  if (!row) throw new DeleteError("That import does not exist.");
  return {
    kind: "run",
    runId,
    source: row.source,
    fileName: row.file_name,
    leads: row.leads,
    rawRecords: row.raws,
    inExportBatches: row.in_batches,
    duplicatesPointingHere: row.dependents,
    canBeUndone: false,
  };
}

// Deletes an import with its raw rows and leads. Leads in an export batch are the exception:
// they stay, with their raw rows and the import, and the rest goes. Callers must have passed
// the delete gate.
export async function executeRunDelete(db: Db, runId: number, user: User): Promise<RunDeleteInfo> {
  return await db.tx(async (tx) => {
    const info = await describeRunDelete(tx, runId);
    if (nothingToDelete(info)) throw new DeleteError(NOTHING_TO_DELETE);

    // Leads elsewhere that were only duplicates because of the leads removed here must not be
    // left pointing at nothing. Per original, the earliest of them returns to review and the rest
    // point at it. A duplicate of a lead that stays is left as it is.
    const dependents = await many<{ lead_id: number; matched_lead_id: number; rule_used: string }>(
      tx,
      `SELECT m.lead_id, m.matched_lead_id, m.rule_used FROM dedupe_matches m
       JOIN leads o ON o.id = m.matched_lead_id AND o.run_id = $1 AND NOT ${batched("o")}
       JOIN leads d ON d.id = m.lead_id AND d.run_id <> $1 AND d.status = 'duplicate'
       WHERE m.match_type = 'internal' ORDER BY m.lead_id`,
      [runId],
    );

    if (info.inExportBatches === 0) {
      await tx.query("DELETE FROM runs WHERE id = $1", [runId]);
    } else {
      await tx.query(`DELETE FROM leads l WHERE l.run_id = $1 AND NOT ${batched("l")}`, [runId]);
      // Only batched leads are left now; their raw rows are the ones that stay.
      await tx.query(
        `DELETE FROM raw_records w WHERE w.run_id = $1 AND w.id NOT IN (
           SELECT l.source_record_id FROM leads l WHERE l.run_id = $1 AND l.source_record_id IS NOT NULL)`,
        [runId],
      );
    }

    const heirs = new Map<string, number>();
    for (const dependent of dependents) {
      const group = `${dependent.matched_lead_id}:${dependent.rule_used}`;
      const heir = heirs.get(group);
      const other = await one<{ id: number }>(
        tx,
        "SELECT id FROM dedupe_matches WHERE lead_id = $1 AND match_type = 'internal' LIMIT 1",
        [dependent.lead_id],
      );
      if (other) continue; // still a duplicate of some other lead
      if (heir === undefined) {
        heirs.set(group, dependent.lead_id);
        await tx.query(
          "UPDATE leads SET status = 'in_review', status_reason = NULL, updated_at = now() WHERE id = $1",
          [dependent.lead_id],
        );
      } else {
        await tx.query(
          `INSERT INTO dedupe_matches (lead_id, match_type, matched_ref, matched_lead_id, rule_used)
           VALUES ($1, 'internal', $2, $3, $4)`,
          [dependent.lead_id, `lead:${heir}`, heir, dependent.rule_used],
        );
        await tx.query("UPDATE leads SET status_reason = $2, updated_at = now() WHERE id = $1", [
          dependent.lead_id,
          `Duplicate of lead #${heir}`,
        ]);
      }
    }

    await logAudit(tx, user, info.inExportBatches > 0 ? "delete.run_leftovers_deleted" : "delete.run_deleted", `run:${runId}`, {
      ...info,
      returnedToReview: heirs.size,
    });
    return info;
  });
}

export type DncListDeleteInfo = {
  kind: "dnc_list";
  listId: number;
  name: string;
  numbers: number;
  // Leads blocked only because of this list. They stop being blocked when it is deleted.
  leadsUnblocked: number;
  canBeUndone: false;
};

export async function describeDncListDelete(db: Db, listId: number): Promise<DncListDeleteInfo> {
  const row = await one<{ name: string; numbers: number; unblocked: number }>(
    db,
    `SELECT d.name,
       (SELECT count(*)::int FROM dnc_numbers n WHERE n.list_id = d.id) AS numbers,
       (SELECT count(*)::int FROM leads l
          WHERE l.status = 'blocked_dnc'
            AND EXISTS (SELECT 1 FROM dnc_numbers n WHERE n.phone_e164 = l.phone_e164 AND n.list_id = d.id)
            AND NOT EXISTS (SELECT 1 FROM dnc_numbers n WHERE n.phone_e164 = l.phone_e164 AND n.list_id <> d.id)) AS unblocked
     FROM dnc_lists d WHERE d.id = $1`,
    [listId],
  );
  if (!row) throw new DeleteError("That DNC list does not exist.");
  return { kind: "dnc_list", listId, name: row.name, numbers: row.numbers, leadsUnblocked: row.unblocked, canBeUndone: false };
}

export async function executeDncListDelete(db: Db, listId: number, user: User): Promise<DncListDeleteInfo> {
  return await db.tx(async (tx) => {
    const info = await describeDncListDelete(tx, listId);
    await tx.query("DELETE FROM dnc_lists WHERE id = $1", [listId]);
    await tx.query("DELETE FROM dedupe_matches WHERE match_type = 'dnc' AND matched_ref = $1", [`dnc_list:${listId}`]);

    // Leads no longer on any list go back to where they would have been without the block.
    await tx.query(
      `UPDATE leads l SET updated_at = now(),
         status = CASE WHEN EXISTS (SELECT 1 FROM dedupe_matches m WHERE m.lead_id = l.id AND m.match_type = 'internal')
                       THEN 'duplicate' ELSE 'in_review' END,
         status_reason = (SELECT 'Duplicate of lead #' || m.matched_lead_id FROM dedupe_matches m
                          WHERE m.lead_id = l.id AND m.match_type = 'internal' ORDER BY m.id LIMIT 1)
       WHERE l.status = 'blocked_dnc'
         AND NOT EXISTS (SELECT 1 FROM dnc_numbers n WHERE n.phone_e164 = l.phone_e164)
         AND NOT EXISTS (SELECT 1 FROM dedupe_matches m WHERE m.lead_id = l.id AND m.match_type = 'dnc' AND m.matched_ref LIKE 'vici_list:%')`,
    );
    // With no list left, nothing counts as scrubbed any more.
    await tx.query(
      `UPDATE leads SET dnc_checked_at = NULL
       WHERE dnc_checked_at IS NOT NULL AND status <> 'exported' AND NOT EXISTS (SELECT 1 FROM dnc_lists)`,
    );
    // An unblocked lead may still be a record that already exists in VICIdial or Close.
    await recheckKnown(tx, user);

    await logAudit(tx, user, "delete.dnc_list_deleted", `dnc_list:${listId}`, info);
    return info;
  });
}

export type KnownListDeleteInfo = {
  kind: "known_list";
  listId: number;
  system: string;
  name: string;
  numbers: number;
  // Leads marked as already in that system only because of this file. They go back to review.
  leadsReleased: number;
  canBeUndone: false;
};

export async function describeKnownListDelete(db: Db, listId: number): Promise<KnownListDeleteInfo> {
  const row = await one<{ kind: KnownKind; name: string; numbers: number; released: number }>(
    db,
    `SELECT k.kind, k.name,
       (SELECT count(*)::int FROM known_numbers n WHERE n.list_id = k.id) AS numbers,
       (SELECT count(*)::int FROM leads l
          WHERE l.status IN ('in_vici', 'in_close')
            AND EXISTS (SELECT 1 FROM known_numbers n WHERE n.phone_e164 = l.phone_e164 AND n.list_id = k.id)
            AND NOT EXISTS (SELECT 1 FROM known_numbers n WHERE n.phone_e164 = l.phone_e164 AND n.list_id <> k.id)) AS released
     FROM known_lists k WHERE k.id = $1`,
    [listId],
  );
  if (!row) throw new DeleteError("That file does not exist.");
  return {
    kind: "known_list",
    listId,
    system: KNOWN_LABEL[row.kind],
    name: row.name,
    numbers: row.numbers,
    leadsReleased: row.released,
    canBeUndone: false,
  };
}

export async function executeKnownListDelete(db: Db, listId: number, user: User): Promise<KnownListDeleteInfo> {
  return await db.tx(async (tx) => {
    const info = await describeKnownListDelete(tx, listId);
    await tx.query("DELETE FROM known_lists WHERE id = $1", [listId]);
    await tx.query("DELETE FROM dedupe_matches WHERE match_type IN ('vici', 'close') AND matched_ref = $1", [
      `known_list:${listId}`,
    ]);

    // Every lead this file was the stated reason for goes back to where it would have been
    // without it. The re-check below then marks again any that another file still covers.
    await tx.query(
      `UPDATE leads l SET updated_at = now(),
         status = CASE WHEN EXISTS (SELECT 1 FROM dedupe_matches m WHERE m.lead_id = l.id AND m.match_type = 'internal')
                       THEN 'duplicate' ELSE 'in_review' END,
         status_reason = (SELECT 'Duplicate of lead #' || m.matched_lead_id FROM dedupe_matches m
                          WHERE m.lead_id = l.id AND m.match_type = 'internal' ORDER BY m.id LIMIT 1)
       WHERE l.status IN ('in_vici', 'in_close')
         AND NOT EXISTS (SELECT 1 FROM dedupe_matches m WHERE m.lead_id = l.id AND m.match_type IN ('vici', 'close'))`,
    );
    await recheckKnown(tx, user);

    await logAudit(tx, user, "delete.known_list_deleted", `known_list:${listId}`, info);
    return info;
  });
}
