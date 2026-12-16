import { logAudit } from "../audit.js";
import { many, one, type Db } from "../db/db.js";
import { applyFilters } from "../filters.js";
import { industryOf } from "../topics.js";
import { ImportError } from "./errors.js";
import type { ColumnMapping } from "./mapping.js";
import { cleanText } from "./normalize.js";

// Which column of a file says what kind of business each row is. Files call it all sorts of
// things (a VICIdial export keeps Google's category in "siccode"), so it is recognised by what
// it holds: the same few words over and over, most of them an industry the app knows.

export type CategoryChoice = { header: string; samples: string[] };
export type CategoryColumns = {
  // The column that looks like the category. Null: none of them does.
  suggested: string | null;
  // Every column of the file that holds something and is not used for another field.
  choices: CategoryChoice[];
};

const EMPTY = /^(null|undefined|none|n\/a|nan)$/i;
const SAMPLE_ROWS = 1000;
const CELLS_NEEDED = 3;
const SHARE_NEEDED = 0.5;

/** Reads the columns of some rows. "used" are the columns that already feed another field. */
export function categoryColumns(headers: string[], rows: Record<string, string>[], used: string[]): CategoryColumns {
  const choices: CategoryChoice[] = [];
  let best: { header: string; share: number; distinct: number } | null = null;
  for (const header of headers) {
    if (used.includes(header)) continue;
    const counts = new Map<string, number>();
    let cells = 0;
    for (const row of rows) {
      const text = cleanText(row[header]);
      if (!text || EMPTY.test(text)) continue;
      cells += 1;
      counts.set(text, (counts.get(text) ?? 0) + 1);
    }
    if (cells === 0) continue;
    const common = [...counts].sort((a, b) => b[1] - a[1]);
    choices.push({ header, samples: common.slice(0, 3).map(([text]) => (text.length > 30 ? `${text.slice(0, 29)}…` : text)) });

    // A name or a comment can hold "gym" too, but it is long or different on nearly every row.
    const short = common.filter(([text]) => text.length <= 60 && !/\d{3}|https?:|www\.|@/.test(text));
    const known = short.reduce((sum, [text, n]) => sum + (industryOf({ categories: [text], name: null }) ? n : 0), 0);
    const share = known / cells;
    const distinct = counts.size / cells;
    if (cells < CELLS_NEEDED || share < SHARE_NEEDED || (cells >= 50 && distinct > 0.5)) continue;
    if (!best || share > best.share || (share === best.share && distinct < best.distinct)) best = { header, share, distinct };
  }
  return { suggested: best?.header ?? null, choices };
}

/** The same for a stored file, from rows spread over all of it: its start may be one list or city. */
export async function categoryColumnsOf(db: Db, runId: number, headers: string[], used: string[]): Promise<CategoryColumns> {
  const rows = await many<{ payload_json: Record<string, string> }>(
    db,
    `SELECT payload_json FROM raw_records
      WHERE run_id = $1 AND row_number % (SELECT greatest(1, count(*)::int / ${SAMPLE_ROWS}) FROM raw_records WHERE run_id = $1) = 0
      ORDER BY row_number LIMIT ${SAMPLE_ROWS}`,
    [runId],
  );
  return categoryColumns(headers, rows.map((row) => row.payload_json), used);
}

type Run = { status: string; source_id: number; params_json: { headers?: string[]; mapping?: Partial<ColumnMapping>; categoryPicked?: boolean } };

// The rows of a file never change, so what its columns hold is read once while the server is up.
const seen = new WeakMap<Db, Map<string, CategoryColumns>>();

/** For a finished import: its category column now, whether a person picked it, and the choices. */
export async function categoryState(db: Db, runId: number): Promise<({ current: string | null; picked: boolean } & CategoryColumns) | null> {
  const run = await one<Run>(db, "SELECT status, source_id, params_json FROM runs WHERE id = $1", [runId]);
  if (!run) return null;
  const { category, ...others } = run.params_json.mapping ?? {};
  const used = Object.values(others).filter((column): column is string => Boolean(column));
  const cache = seen.get(db) ?? new Map<string, CategoryColumns>();
  seen.set(db, cache);
  const key = JSON.stringify([runId, used]);
  let columns = cache.get(key);
  if (!columns) {
    columns = await categoryColumnsOf(db, runId, run.params_json.headers ?? [], used);
    cache.set(key, columns);
  }
  return { current: category || null, picked: run.params_json.categoryPicked === true, ...columns };
}

/**
 * Reads the category of an import's leads from the column a person picked, out of the rows kept
 * from the file. Nothing else about the leads changes, so it also works once they were looked up
 * or enriched. The lead filters then judge them again, as the category can say holistic or Reiki.
 */
export async function setCategoryColumn(db: Db, input: { runId: number; column: string; user: { id: number; email: string } }): Promise<{ filled: number; held: number }> {
  return await db.tx(async (tx) => {
    const run = await one<Run>(tx, "SELECT status, source_id, params_json FROM runs WHERE id = $1 FOR UPDATE", [input.runId]);
    if (!run) throw new ImportError("That import does not exist.");
    if (run.status !== "done") throw new ImportError("This file has not been imported yet. Match its columns on its page first.");
    if (!input.column) throw new ImportError("Pick the column that says what each business is.");
    if (!(run.params_json.headers ?? []).includes(input.column)) throw new ImportError(`This file has no column "${input.column}".`);
    const changed = await many<{ id: number; category: string | null }>(
      tx,
      `UPDATE leads l SET category = x.category, filter_key = NULL, updated_at = now()
         FROM (SELECT id, CASE WHEN text ~* '^(null|undefined|none|n/a|nan)$' OR text = '' THEN NULL ELSE text END AS category
                 FROM (SELECT id, btrim(regexp_replace(coalesce(payload_json->>$2::text, ''), '\\s+', ' ', 'g')) AS text FROM raw_records WHERE run_id = $1) c) x
        WHERE l.run_id = $1 AND l.source_record_id = x.id AND l.category IS DISTINCT FROM x.category
        RETURNING l.id, l.category`,
      [input.runId, input.column],
    );
    const mapping = JSON.stringify({ category: input.column });
    await tx.query(
      `UPDATE runs SET params_json = params_json || jsonb_build_object('categoryPicked', true, 'mapping', coalesce(params_json->'mapping', '{}'::jsonb) || $2::jsonb) WHERE id = $1`,
      [input.runId, mapping],
    );
    // The next file of this source is read the same way.
    await tx.query("UPDATE sources SET config_json = config_json || jsonb_build_object('mapping', coalesce(config_json->'mapping', '{}'::jsonb) || $2::jsonb) WHERE id = $1", [run.source_id, mapping]);
    const filtered = await applyFilters(tx, { runId: input.runId, by: input.user });
    const result = { filled: changed.filter((lead) => lead.category !== null).length, held: filtered.word + filtered.brand };
    await logAudit(tx, input.user, "import.category_column", `run:${input.runId}`, { column: input.column, ...result });
    return result;
  });
}
