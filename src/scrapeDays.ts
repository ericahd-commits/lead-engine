import { OctoparseError, taskScrapeDay, type FetchLike, type OctoparseTask } from "./adapters/octoparse.js";
import { many, type Db } from "./db/db.js";

// When each Octoparse task was scraped, for the Scrape page (asked for by Ericah on 2 Dec 2026).
// Octoparse refuses the API user its run history, so the day is read from the task's own rows,
// one small request per task, in the background, and kept for six hours.

export type ScrapeDay = { scrapedOn: string | null; rowsTotal: number | null };

const FRESH_HOURS = 6;
// After Octoparse refuses or cannot be reached, it is left alone for a while.
const PAUSE_MS = 5 * 60_000;

let work: Promise<void> | null = null;
let pausedUntil = 0;

/** For tests: resolves when no check is running in this process. */
export async function scrapeDaysIdle(): Promise<void> {
  while (work) await work;
}

export async function scrapeDays(db: Db): Promise<Map<string, ScrapeDay>> {
  const rows = await many<{ task_id: string; scraped_on: string | null; rows_total: number | null }>(db, "SELECT task_id, scraped_on, rows_total FROM octoparse_tasks");
  return new Map(rows.map((row) => [row.task_id, { scrapedOn: row.scraped_on, rowsTotal: row.rows_total }]));
}

/**
 * Starts reading the day for tasks that have none on record, or whose record is old. Answers at
 * once; true when a check is running, so the page knows to look again.
 */
export async function refreshScrapeDays(db: Db, fetchImpl: FetchLike, apiKey: string, tasks: OctoparseTask[]): Promise<boolean> {
  if (work) return true;
  if (Date.now() < pausedUntil) return false;
  const fresh = new Set(
    (await many<{ task_id: string }>(db, `SELECT task_id FROM octoparse_tasks WHERE checked_at > now() - interval '${FRESH_HOURS} hours'`)).map((row) => row.task_id),
  );
  const due = tasks.filter((task) => !fresh.has(task.taskId));
  if (due.length === 0) return false;
  const run = (async () => {
    try {
      for (const task of due) {
        const found = await taskScrapeDay(fetchImpl, apiKey, task.taskId);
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
