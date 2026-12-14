import { fetchTaskRows, OctoparseError, rowsToCsv, type FetchLike } from "./adapters/octoparse.js";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";
import { CsvError } from "./pipeline/csv.js";
import { autoImport, createImport, ImportError } from "./pipeline/importRun.js";
import { startViciCheck } from "./viciCheck.js";

// Pulls from Octoparse run in the background, inside this same server process: the page that
// starts one answers at once and the Scrape page shows how far it is. There is no separate
// worker service, so a restart of the app (a deploy) stops a pull that is running; it is then
// marked as stopped and has to be started again.

type User = { id: number; email: string };

export type PullJob = {
  id: number;
  task_id: string;
  task_name: string;
  status: "running" | "done" | "failed";
  rows_fetched: number;
  rows_total: number | null;
  run_id: number | null;
  error: string | null;
  requested_by: number;
  requester?: string;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
};

// One at a time: a big task is held in memory while it is fetched.
const MAX_RUNNING = 1;
const inFlight = new Set<Promise<void>>();

/** For tests: resolves when no pull is running in this process. */
export async function pullsIdle(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

// Called once when the server starts: a pull that was running when the app stopped cannot
// continue, and must not look as if it still is.
export async function failInterruptedPulls(db: Db): Promise<number> {
  const rows = await many<{ id: number }>(
    db,
    `UPDATE pull_jobs SET status = 'failed', finished_at = now(), updated_at = now(),
            error = 'The app restarted while this pull was running, so it stopped. Nothing was imported. Start it again.'
     WHERE status = 'running' RETURNING id`,
  );
  return rows.length;
}

export async function startPull(
  db: Db,
  config: Pick<Config, "octoparseApiKey" | "maxImportRows" | "viciApi">,
  fetchImpl: FetchLike,
  input: { user: User; taskId: string; taskName: string },
  options: { retryDelayMs?: number } = {},
): Promise<{ jobId: number }> {
  const apiKey = config.octoparseApiKey;
  if (!apiKey) throw new OctoparseError("Octoparse is not connected (OCTOPARSE_API_KEY is not set). Nothing was imported.");
  const job = await db.tx(async (tx) => {
    const running = await many<{ task_id: string; task_name: string }>(tx, "SELECT task_id, task_name FROM pull_jobs WHERE status = 'running'");
    if (running.some((item) => item.task_id === input.taskId)) throw new OctoparseError("This task is already being pulled. Its progress is shown below.");
    if (running.length >= MAX_RUNNING) {
      throw new OctoparseError(`Another pull is still running ("${running[0]!.task_name}"). Start this one when it has finished. Nothing was imported.`);
    }
    return await one<{ id: number }>(
      tx,
      "INSERT INTO pull_jobs (task_id, task_name, status, requested_by) VALUES ($1, $2, 'running', $3) RETURNING id",
      [input.taskId, input.taskName, input.user.id],
    );
  });
  const jobId = job!.id;

  const work = (async () => {
    try {
      let rows: Record<string, unknown>[] | null = await fetchTaskRows(fetchImpl, apiKey, input.taskId, config.maxImportRows, {
        retryDelayMs: options.retryDelayMs,
        onProgress: async (fetched, total) => {
          await db.query("UPDATE pull_jobs SET rows_fetched = $2, rows_total = $3, updated_at = now() WHERE id = $1", [jobId, fetched, total]);
        },
      });
      const fetched = rows.length;
      if (fetched === 0) throw new OctoparseError(`Octoparse has no rows for "${input.taskName}". Run the task in Octoparse first. Nothing was imported.`);
      const text = rowsToCsv(rows);
      rows = null;
      const { runId } = await createImport(db, {
        user: input.user,
        sourceName: `Octoparse: ${input.taskName}`,
        fileName: `octoparse-${input.taskId}.csv`,
        text,
        maxRows: config.maxImportRows,
      });
      await logAudit(db, input.user, "octoparse.pulled", `run:${runId}`, { taskId: input.taskId, taskName: input.taskName, rows: fetched, pullJob: jobId });
      await db.query("UPDATE pull_jobs SET status = 'done', run_id = $2, rows_fetched = $3, finished_at = now(), updated_at = now() WHERE id = $1", [jobId, runId, fetched]);
      // The rows become leads straight away when their columns can be matched without a doubt.
      // The pull itself is done either way: when they cannot, the import waits for a person.
      try {
        if (await autoImport(db, { runId, user: input.user })) await startViciCheck(db, config, fetchImpl, { user: input.user });
      } catch (error) {
        if (!(error instanceof ImportError)) console.error(`[pull] job ${jobId}: matching the columns of import ${runId} failed`, error);
      }
    } catch (error) {
      const known = error instanceof OctoparseError || error instanceof ImportError || error instanceof CsvError;
      if (!known) console.error(`[pull] job ${jobId} failed`, error);
      const message = known ? (error as Error).message : "Something went wrong on our side while pulling, and it has been logged. Nothing was imported.";
      await db
        .query("UPDATE pull_jobs SET status = 'failed', error = $2, finished_at = now(), updated_at = now() WHERE id = $1", [jobId, message])
        .catch((failure) => console.error(`[pull] job ${jobId}: could not record the failure`, failure));
    }
  })();
  inFlight.add(work);
  void work.finally(() => inFlight.delete(work));
  return { jobId };
}

// The latest pull of each task, plus every pull that is running.
export async function latestPulls(db: Db): Promise<PullJob[]> {
  return await many<PullJob>(
    db,
    `SELECT DISTINCT ON (j.task_id) j.*, u.name AS requester
     FROM pull_jobs j JOIN users u ON u.id = j.requested_by ORDER BY j.task_id, j.id DESC`,
  );
}
