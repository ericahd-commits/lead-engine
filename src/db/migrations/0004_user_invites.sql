-- Accounts are created by invite: an admin makes the account and passes on a signup link, and
-- the person sets their own password. An account with no password yet is a pending invite.

ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users ADD COLUMN invited_by INTEGER REFERENCES users (id);
ALTER TABLE users ADD COLUMN last_active_at TIMESTAMPTZ;
-- A hash of the one-time signup or reset link. The link itself is shown once and never stored.
ALTER TABLE users ADD COLUMN setup_token_hash TEXT;
ALTER TABLE users ADD COLUMN setup_expires_at TIMESTAMPTZ;
CREATE INDEX users_setup_token_idx ON users (setup_token_hash);
