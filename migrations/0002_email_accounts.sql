CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT UNIQUE,
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0, 1)),
  password_salt TEXT,
  password_hash TEXT,
  google_sub TEXT UNIQUE,
  session_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK (
    (password_salt IS NULL AND password_hash IS NULL) OR
    (password_salt IS NOT NULL AND password_hash IS NOT NULL)
  )
);

INSERT OR IGNORE INTO users (id, google_sub, created_at)
SELECT user_id, user_id, MIN(created_at)
FROM saved_reports
GROUP BY user_id;

CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('verify', 'reset')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS email_tokens_user_purpose
  ON email_tokens (user_id, purpose, created_at DESC);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
  key_hash TEXT PRIMARY KEY NOT NULL,
  attempts INTEGER NOT NULL,
  window_started_at INTEGER NOT NULL
);
