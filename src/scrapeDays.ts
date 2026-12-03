import { OctoparseError, taskScrapeDay, type FetchLike, type OctoparseTask } from "./adapters/octoparse.js";
import { logAudit } from "./audit.js";
import { many, type Db } from "./db/db.js";

// When each Octoparse task was scraped, for the Scrape page (asked for by Ericah on 2 Dec 2026).
// Octoparse refuses the API user its run history, so the day is read from the task's own rows,
// one small request per task, in the background, and kept for six hours. A task that had no
// rows or no day is looked at again after ten minutes, because it is probably about to run, and
// the Refresh button on the page (forgetScrapeDays) makes every task due at once.

// "Completed" is a tick a person sets on the Scrape page so the others can see a task has been
// dealt with (asked for by Ericah on 3 Dec 2026). It is a note between people: nothing in the
// app or in Octoparse reads it or changes because of it.
export type ScrapeDay = { scrapedOn: string | null; rowsTotal: number | null; checked: boolean; doneAt: Date | null; doneBy: string | null };

const FRESH_HOURS = 6;
const FRESH_MINUTES_WITHOUT_DAY = 10;
// After Octoparse refuses or cannot be reached, it is left alone for a while.
const PAUSE_MS = 5 * 60_000;

let work: Promise<void> | null = null;
let pausedUntil = 0;

/** For tests: resolves when no check is running in this process. */
export async function scrapeDaysIdle(): Promise<void> {
  while (work) await work;
}

/** The Refresh button: every task is due again. The days already known stay on the page meanwhile. */
export async function forgetScrapeDays(db: Db): Promise<void> {
  pausedUntil = 0;
  await db.query("UPDATE octoparse_tasks SET checked_at = 'epoch'");
}

export async function scrapeDays(db: Db): Promise<Map<string, ScrapeDay>> {
  const rows = await many<{ task_id: string; scraped_on: string | null; rows_total: number | null; checked: boolean; done_at: Date | null; done_by: string | null }>(
    db,
    `SELECT t.task_id, t.scraped_on, t.rows_total, t.checked_at > 'epoch' OR t.scraped_on IS NOT NULL AS checked, t.done_at, u.name AS done_by
       FROM octoparse_tasks t LEFT JOIN users u ON u.id = t.done_by`,
  );
  return new Map(rows.map((row) => [row.task_id, { scrapedOn: row.scraped_on, rowsTotal: row.rows_total, checked: row.checked, doneAt: row.done_at, doneBy: row.done_by }]));
}

// How far a task's leads have come, worked out from the leads themselves each time the page
// opens (nothing is stored). A task ticks itself as completed when its leads have been loaded
// into VICIdial (asked for by Ericah on 3 Dec 2026), which here means all three of:
//   - at least one of its leads was sent to VICIdial by a batch load (added, or already there);
//   - none of its leads is still on the way (being enriched, in review, or approved but not loaded);
//   - none of its pulls is still waiting to have its columns matched or to be processed.
// A batch that was only downloaded as a file does not count: the app cannot see it reach VICIdial.
export type TaskLoad = { leads: number; waiting: number; sent: number; done: boolean };

export async function taskLoads(db: Db): Promise<Map<string, TaskLoad>> {
  const rows = await many<{ file_name: string; leads: number; waiting: number; sent: number; unfinished: number }>(
    db,
    `SELECT r.file_name,
            count(l.id)::int AS leads,
            (count(l.id) FILTER (WHERE l.status IN ('enriching', 'in_review', 'approved')))::int AS waiting,
            (count(l.id) FILTER (WHERE EXISTS (
               SELECT 1 FROM export_batch_leads b WHERE b.lead_id = l.id AND b.vici_result IN ('added', 'duplicate'))))::int AS sent,
            (count(DISTINCT r.id) FILTER (WHERE r.status <> 'done'))::int AS unfinished
       FROM runs r LEFT JOIN leads l ON l.run_id = r.id
      WHERE r.file_name LIKE 'octoparse-%.csv' AND r.status <> 'failed'
      GROUP BY r.file_name`,
  );
  return new Map(
    rows.map((row) => [
      row.file_name.slice("octoparse-".length, -".csv".length),
      { leads: row.leads, waiting: row.waiting, sent: row.sent, done: row.sent > 0 && row.waiting === 0 && row.unfinished === 0 },
    ]),
  );
}

/** Ticks or unticks a task as completed. */
export async function markTaskDone(db: Db, input: { user: { id: number; email: string }; taskId: string; taskName: string; done: boolean }): Promise<void> {
  // A task the date check has not reached yet gets its row here, still due for that check.
  await db.query(
    `INSERT INTO octoparse_tasks (task_id, checked_at, done_at, done_by) VALUES ($1, 'epoch', CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN $3::int END)
     ON CONFLICT (task_id) DO UPDATE SET done_at = EXCLUDED.done_at, done_by = EXCLUDED.done_by`,
    [input.taskId, input.done, input.user.id],
  );
  await logAudit(db, input.user, input.done ? "octoparse.task_completed" : "octoparse.task_reopened", `task:${input.taskId}`, { taskName: input.taskName });
}

/**
 * Starts reading the day for tasks that have none on record, or whose record is old. Answers at
 * once; true when a check is running, so the page knows to look again.
 */
export async function refreshScrapeDays(db: Db, fetchImpl: FetchLike, apiKey: string, tasks: OctoparseTask[]): Promise<boolean> {
  if (work) return true;
  if (Date.now() < pausedUntil) return false;
  const fresh = new Set(
    (
      await many<{ task_id: string }>(
        db,
        `SELECT task_id FROM octoparse_tasks
          WHERE checked_at > now() - (CASE WHEN scraped_on IS NULL THEN interval '${FRESH_MINUTES_WITHOUT_DAY} minutes' ELSE interval '${FRESH_HOURS} hours' END)`,
      )
    ).map((row) => row.task_id),
  );
  const due = tasks.filter((task) => !fresh.has(task.taskId));
  if (due.length === 0) return false;
  const run = (async () => {
    // One task that cannot be read must not leave the tasks after it without a day (on 3 Dec
    // 2026 one odd answer stopped the check for the 29 tasks behind it). It is skipped; only
    // three failures in a row, which means Octoparse itself is refusing, end the check.
    let failures = 0;
    try {
      for (const task of due) {
        let found: Awaited<ReturnType<typeof taskScrapeDay>>;
        try {
          found = await taskScrapeDay(fetchImpl, apiKey, task.taskId);
          failures = 0;
        } catch (error) {
          if (!(error instanceof OctoparseError)) throw error;
          failures += 1;
          if (failures >= 3) throw error;
          continue;
        }
        await db.query(
          `INSERT INTO octoparse_tasks (task_id, scraped_on, rows_total) VALUES ($1, $2, $3)
           ON CONFLICT (task_id) DO UPDATE SET scraped_on = EXCLUDED.scraped_on, rows_total = EXCLUDED.rows_total, checked_at = now()`,
          [task.taskId, found.day, found.total],
        );
      }
    } catch (error) {
      // The page simply shows no day for the tasks that are left. A closed database (a test
      // that has finished) ends the check the same way.
      if (error instanceof OctoparseError) pausedUntil = Date.now() + PAUSE_MS;
    }
  })();
  work = run;
  void run.finally(() => {
    if (work === run) work = null;
  });
  return true;
}
