-- The day each Octoparse task collected its rows, for the Scrape page. Octoparse does not tell
-- the API user when a task ran, so the day is read from the task's first rows and kept here.
CREATE TABLE octoparse_tasks (
  task_id TEXT PRIMARY KEY,
  -- 'YYYY-MM-DD'. NULL when the rows do not carry a day, or the task holds no rows.
  scraped_on TEXT,
  rows_total INTEGER,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
