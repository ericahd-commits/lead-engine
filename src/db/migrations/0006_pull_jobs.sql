-- A pull from Octoparse runs in the background, so a big task cannot time out the page that
-- started it. One row per pull; the rows themselves land in an import when it finishes.
CREATE TABLE pull_jobs (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'failed')),
  rows_fetched INTEGER NOT NULL DEFAULT 0,
  -- What Octoparse says the task holds. Unknown until the first page arrives.
  rows_total INTEGER,
  -- The import the rows became.
  run_id INTEGER REFERENCES runs (id) ON DELETE SET NULL,
  error TEXT,
  requested_by INTEGER NOT NULL REFERENCES users (id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX pull_jobs_task_idx ON pull_jobs (task_id, id DESC);
CREATE INDEX pull_jobs_status_idx ON pull_jobs (status);
