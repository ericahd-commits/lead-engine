import { stringify } from "csv-stringify/sync";

// Read-only client for the Octoparse OpenAPI (https://openapi.octoparse.com). It lists tasks,
// reads the rows a task has already collected, and reads a task's inputs. It never starts a run,
// changes a task or marks data as exported: those write to Octoparse and are not built.
//
// Shapes are the ones in Octoparse's published spec (read 25 Nov 2026):
//   GET /taskGroup                      -> { data: [{ taskGroupId, taskGroupName }] }
//   GET /task/search?taskGroupId=       -> { data: [{ taskId, taskName }] }
//   GET /data/all?taskId=&offset=&size= -> { data: { data: [row], total, restTotal, offset } }
//   POST /task/getActions { taskIds, actionTypes } -> { data: [{ taskId, actions: [...] }] }
//     ("Get Action Parameters": a read sent as POST. Professional or Enterprise plan only.
//      TODO: the spec does not describe the items of "actions", so they are shown as received.)
// Checked against the live service on 30 Nov 2026: a page holds at most 1,000 rows (a larger
// size is refused with HTTP 400 "InvalidSize"), and the returned "offset" is where the next page
// starts. 500 rows took about 5 seconds and 1,000 about 16, so PAGE_SIZE stays at 500. The next
// offset is still only trusted when it moves forward; otherwise the rows received are counted.

export class OctoparseError extends Error {}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export type OctoparseTask = { taskId: string; taskName: string; group: string };

const BASE = "https://openapi.octoparse.com";
const PAGE_SIZE = 500;
const TIMEOUT_MS = 30_000;

async function call(fetchImpl: FetchLike, apiKey: string, path: string, post?: unknown): Promise<unknown> {
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchImpl(`${BASE}${path}`, {
      method: post === undefined ? "GET" : "POST",
      headers: { "x-api-key": apiKey, accept: "application/json", ...(post === undefined ? {} : { "content-type": "application/json" }) },
      ...(post === undefined ? {} : { body: JSON.stringify(post) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new OctoparseError(`Octoparse could not be reached: ${(error as Error).message}. Nothing was imported.`);
  }
  const body = await response.text();
  if (response.status === 401 || response.status === 403) {
    throw new OctoparseError(
      `Octoparse refused the API key (HTTP ${response.status}). Check OCTOPARSE_API_KEY, and that the plan includes API access. Nothing was imported.`,
    );
  }
  if (response.status === 429) throw new OctoparseError("Octoparse says too many requests. Wait a minute and try again. Nothing was imported.");
  if (!response.ok) {
    throw new OctoparseError(`Octoparse answered HTTP ${response.status}: ${body.slice(0, 200) || "no details"}. Nothing was imported.`);
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new OctoparseError("Octoparse sent an answer that is not JSON. Nothing was imported.");
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// The rows of a /data/all answer. A task that has never collected anything answers with
// "data": null and "total": 0 instead of an empty list (seen on the live account on 3 Dec 2026,
// task "Recovery - CA"); that is no rows, not an unknown answer.
function pageRows(data: unknown): unknown[] | null {
  if (!isRecord(data)) return null;
  if (Array.isArray(data.data)) return data.data;
  return data.data === null || data.data === undefined ? [] : null;
}

export async function listTasks(fetchImpl: FetchLike, apiKey: string): Promise<OctoparseTask[]> {
  const groups = await call(fetchImpl, apiKey, "/taskGroup");
  if (!isRecord(groups) || !Array.isArray(groups.data)) throw new OctoparseError("Octoparse sent a task group list in a shape this app does not know.");
  const tasks: OctoparseTask[] = [];
  for (const group of groups.data) {
    if (!isRecord(group) || group.taskGroupId === undefined) continue;
    const found = await call(fetchImpl, apiKey, `/task/search?taskGroupId=${encodeURIComponent(String(group.taskGroupId))}`);
    if (!isRecord(found) || !Array.isArray(found.data)) throw new OctoparseError("Octoparse sent a task list in a shape this app does not know.");
    for (const task of found.data) {
      if (!isRecord(task) || typeof task.taskId !== "string") continue;
      tasks.push({ taskId: task.taskId, taskName: String(task.taskName ?? task.taskId), group: String(group.taskGroupName ?? "") });
    }
  }
  return tasks;
}

// Every row the task currently holds. Refuses, rather than cuts short, when there are more rows
// than the import limit: a silently shortened import would look complete.
export async function fetchTaskRows(
  fetchImpl: FetchLike,
  apiKey: string,
  taskId: string,
  maxRows: number,
  options: { onProgress?: (fetched: number, total: number | null) => Promise<void> | void; retryDelayMs?: number } = {},
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  // A big task is dozens of pages. One page that fails for a moment should not lose the rest,
  // so a page is tried three times. A refused key is not tried again.
  const page_ = async (path: string): Promise<unknown> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await call(fetchImpl, apiKey, path);
      } catch (error) {
        if (attempt >= 3 || !(error instanceof OctoparseError) || /refused the API key/.test(error.message)) throw error;
        await new Promise((resolve) => setTimeout(resolve, (options.retryDelayMs ?? 3000) * attempt));
      }
    }
  };
  let offset = 0;
  const tooMany = (n: number) =>
    new OctoparseError(
      `This task holds ${n.toLocaleString("en-US")} rows or more; the import limit is ${maxRows.toLocaleString("en-US")}. Export it from Octoparse in parts and upload the files. Nothing was imported.`,
    );
  for (let page = 0; page < Math.ceil(maxRows / PAGE_SIZE) + 2; page += 1) {
    const answer = await page_(`/data/all?taskId=${encodeURIComponent(taskId)}&offset=${offset}&size=${PAGE_SIZE}`);
    const data = isRecord(answer) ? answer.data : null;
    const listed = pageRows(data);
    if (!isRecord(data) || !listed) throw new OctoparseError("Octoparse sent task data in a shape this app does not know. Nothing was imported.");
    if (typeof data.total === "number" && data.total > maxRows) throw tooMany(data.total);
    const batch = listed.filter(isRecord);
    if (batch.length === 0) return rows;
    rows.push(...batch);
    if (rows.length > maxRows) throw tooMany(rows.length);
    await options.onProgress?.(rows.length, typeof data.total === "number" ? data.total : null);
    if (typeof data.total === "number" && rows.length >= data.total) return rows;
    offset = typeof data.offset === "number" && data.offset > offset ? data.offset : offset + batch.length;
  }
  throw new OctoparseError("Octoparse kept sending rows past the import limit. Nothing was imported.");
}

// The day a task collected its rows, read from the rows themselves, because Octoparse refuses the
// API user its run history (POST /cloudextraction/statuses answers 403 PermissionDenied, seen on
// 2 Dec 2026). Seen on the live account the same day, in all 43 tasks that hold rows:
//   - the Google Maps template has no time column, but "Open_Time" lists the opening hours for
//     seven days starting on the day of the scrape, each with its date:
//     "Wednesday 3 6am-8pm 2026-12-2\nThursday 4 ..." (tasks run that day said Wednesday 2 Dec);
//   - one older task has "Scraped_at": "2026-10-31 17:05:46".
// Only the first rows are read, so a task that ran over several days shows the day it started.
export async function taskScrapeDay(fetchImpl: FetchLike, apiKey: string, taskId: string): Promise<{ day: string | null; total: number | null }> {
  const answer = await call(fetchImpl, apiKey, `/data/all?taskId=${encodeURIComponent(taskId)}&offset=0&size=20`);
  const data = isRecord(answer) ? answer.data : null;
  const listed = pageRows(data);
  if (!isRecord(data) || !listed) throw new OctoparseError("Octoparse sent task data in a shape this app does not know.");
  const total = typeof data.total === "number" ? data.total : null;
  const iso = (text: string): string | null => {
    const found = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(text);
    if (!found) return null;
    const day = `${found[1]}-${found[2]!.padStart(2, "0")}-${found[3]!.padStart(2, "0")}`;
    return Number.isNaN(new Date(`${day}T00:00:00Z`).getTime()) ? null : day;
  };
  for (const row of listed.filter(isRecord)) {
    for (const [name, value] of Object.entries(row)) {
      if (typeof value !== "string" || !/^(scraped?|crawled|collected|extracted)[_ ]?(at|on|time|date)$/i.test(name)) continue;
      const day = iso(value);
      if (day) return { day, total };
    }
    const hours = typeof row.Open_Time === "string" ? iso(row.Open_Time.split(/\r?\n/)[0] ?? "") : null;
    if (hours) return { day: hours, total };
  }
  return { day: null, total };
}

// What a task is set up to search for (its URL list, text list, typed text), exactly as Octoparse
// returns it. Reading only: nothing in the task is changed.
export async function getTaskInputs(fetchImpl: FetchLike, apiKey: string, taskId: string): Promise<unknown> {
  const answer = await call(fetchImpl, apiKey, "/task/getActions", {
    taskIds: [taskId],
    actionTypes: ["LoopAction", "NavigateAction", "EnterTextAction"],
  });
  return isRecord(answer) ? answer.data : answer;
}

// The rows as a CSV, so they enter through exactly the same door as an uploaded file.
export function rowsToCsv(rows: Record<string, unknown>[]): string {
  const headers: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(key);
      }
    }
  }
  const cell = (value: unknown): string =>
    value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
  return stringify([headers, ...rows.map((row) => headers.map((header) => cell(row[header])))]);
}
