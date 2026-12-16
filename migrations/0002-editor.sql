CREATE TABLE IF NOT EXISTS editor_sessions (
  digest TEXT PRIMARY KEY, diagram_id TEXT NOT NULL, sub TEXT NOT NULL,
  grant_id TEXT NOT NULL, resource TEXT NOT NULL, expires INTEGER NOT NULL,
  ticket_until INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS editor_expiry ON editor_sessions(expires);
