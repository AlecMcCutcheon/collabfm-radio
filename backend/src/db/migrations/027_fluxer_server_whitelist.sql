CREATE TABLE IF NOT EXISTS fluxer_server_whitelist (
  guild_id TEXT PRIMARY KEY,
  label TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
