-- Accounts (login identities, OIDC or the legacy password) own profiles (table
-- `users`, the people a scale knows). Account 1 is the legacy household admin:
-- every existing profile, session and API token is moved to it, so upgraded
-- installations keep working unchanged until OIDC is configured.
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  oidc_issuer TEXT,
  oidc_sub TEXT,
  email TEXT,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  prefs_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  disabled_at INTEGER,
  UNIQUE(oidc_issuer, oidc_sub)
);
INSERT OR IGNORE INTO accounts(id,display_name,is_admin,created_at)
  VALUES(1,'Legacy admin',1,CAST(strftime('%s','now') AS INTEGER));

ALTER TABLE users ADD COLUMN account_id INTEGER REFERENCES accounts(id);
UPDATE users SET account_id=1 WHERE account_id IS NULL;
CREATE INDEX IF NOT EXISTS users_account ON users(account_id);

-- Read-only shares of a profile with another account (UI follows later).
CREATE TABLE IF NOT EXISTS profile_shares (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  grantee_account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, grantee_account_id)
);
CREATE INDEX IF NOT EXISTS profile_shares_grantee ON profile_shares(grantee_account_id);

ALTER TABLE api_tokens ADD COLUMN account_id INTEGER REFERENCES accounts(id);
UPDATE api_tokens SET account_id=1 WHERE account_id IS NULL;

ALTER TABLE admin_sessions ADD COLUMN account_id INTEGER REFERENCES accounts(id);
UPDATE admin_sessions SET account_id=1 WHERE is_admin=1 AND account_id IS NULL;
-- How the session signed in ('password' or 'oidc'); NULL means password.
ALTER TABLE admin_sessions ADD COLUMN auth_method TEXT;

-- An admin's first OIDC sign-in on an installation whose account 1 is not
-- linked yet waits here for the "take over existing data" choice.
CREATE TABLE IF NOT EXISTS oidc_pending (
  token_hash TEXT PRIMARY KEY,
  oidc_issuer TEXT NOT NULL,
  oidc_sub TEXT NOT NULL,
  email TEXT,
  display_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
