-- A person can tick an Octoparse task as completed on the Scrape page, so the others using the
-- app can see it has been dealt with. Who ticked it and when is kept; unticking clears both.
ALTER TABLE octoparse_tasks ADD COLUMN done_at TIMESTAMPTZ;
ALTER TABLE octoparse_tasks ADD COLUMN done_by INTEGER REFERENCES users (id) ON DELETE SET NULL;
