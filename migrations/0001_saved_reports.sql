CREATE TABLE IF NOT EXISTS saved_reports (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  grade TEXT NOT NULL,
  category TEXT NOT NULL,
  summary TEXT NOT NULL,
  recommendations TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS saved_reports_user_created
  ON saved_reports (user_id, created_at DESC);
