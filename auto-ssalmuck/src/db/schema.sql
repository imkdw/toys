CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  organizer TEXT NOT NULL,
  canonical_url TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL UNIQUE,
  prize TEXT NOT NULL,
  winner_count INTEGER,
  deadline_at TEXT,
  required_info TEXT NOT NULL,
  login_provider TEXT,
  status TEXT NOT NULL,
  score INTEGER,
  decision_reason TEXT,
  official_source TEXT,
  entry_url TEXT,
  video_required INTEGER NOT NULL DEFAULT 0,
  attempt INTEGER NOT NULL DEFAULT 1,
  verify_attempts INTEGER NOT NULL DEFAULT 0,
  worker TEXT,
  queue_ts TEXT,
  human_ts TEXT,
  last_reply_ts TEXT,
  queued_at TEXT,
  applied_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS events_status ON events(status);

CREATE TABLE IF NOT EXISTS event_sources (
  event_id TEXT NOT NULL REFERENCES events(id),
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  found_at TEXT NOT NULL,
  PRIMARY KEY (event_id, source, source_url)
);

CREATE TABLE IF NOT EXISTS event_history (
  id INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  from_status TEXT,
  to_status TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  command TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  outcome TEXT,
  detail TEXT
);

CREATE TABLE IF NOT EXISTS feeds (
  url TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  include TEXT,
  origin TEXT NOT NULL,
  status TEXT NOT NULL,
  scans INTEGER NOT NULL DEFAULT 0,
  empty_scans INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  scanned_at TEXT
);

CREATE TABLE IF NOT EXISTS feed_items (
  url TEXT PRIMARY KEY,
  feed_url TEXT NOT NULL,
  seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS strategies (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  engine TEXT NOT NULL,
  scope TEXT NOT NULL,
  origin TEXT NOT NULL,
  status TEXT NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  run_at TEXT
);

CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY,
  author TEXT NOT NULL,
  text TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS survey_sites (
  event_id TEXT PRIMARY KEY REFERENCES events(id),
  host TEXT NOT NULL UNIQUE,
  worker TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idle INTEGER NOT NULL DEFAULT 0,
  requested_at TEXT,
  request_ts TEXT,
  answered_at TEXT,
  last_reply_ts TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS survey_answers (
  id INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  outcome TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
