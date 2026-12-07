-- Beacon of Hope API schema (SQLite, local development and tests)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_user ON sessions (user_id);

CREATE TABLE IF NOT EXISTS devotionals (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL DEFAULT '',
  book_id INTEGER NOT NULL DEFAULT 19,
  chapter INTEGER NOT NULL DEFAULT 23,
  verse_start INTEGER NOT NULL DEFAULT 1,
  verse_end INTEGER NOT NULL DEFAULT 6,
  minutes INTEGER NOT NULL DEFAULT 5,
  title_en TEXT NOT NULL DEFAULT '',
  subtitle_en TEXT NOT NULL DEFAULT '',
  reflection_en TEXT,
  application_en TEXT,
  prayer_en TEXT,
  question_en TEXT,
  title_sw TEXT NOT NULL DEFAULT '',
  subtitle_sw TEXT NOT NULL DEFAULT '',
  reflection_sw TEXT,
  application_sw TEXT,
  prayer_sw TEXT,
  question_sw TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  publish_at TEXT,
  created_by TEXT,
  reviewed_by TEXT,
  published_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devotional_status_pub ON devotionals (status, publish_at);

CREATE TABLE IF NOT EXISTS inspirations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  title_sw TEXT NOT NULL DEFAULT '',
  description TEXT,
  description_sw TEXT,
  url TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  publish_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inspiration_status_pub ON inspirations (status, publish_at);

CREATE TABLE IF NOT EXISTS notes (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL DEFAULT '',
  body TEXT,
  html TEXT,
  kind TEXT NOT NULL DEFAULT 'reflection',
  preacher TEXT NOT NULL DEFAULT '',
  church TEXT NOT NULL DEFAULT '',
  sermon_date TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS donations (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  amount_cents INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'KES',
  method TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reference TEXT,
  idempotency_key TEXT,
  client_token_hash TEXT,
  receipt_token_hash TEXT,
  provider TEXT,
  provider_ref TEXT,
  checkout_url TEXT,
  failure_reason TEXT,
  ip TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_donation_user ON donations (user_id);
CREATE INDEX IF NOT EXISTS idx_donation_idem ON donations (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_donation_status ON donations (status);

CREATE TABLE IF NOT EXISTS ai_free_uses (
  user_id TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS ai_entitlements (
  user_id TEXT PRIMARY KEY,
  paid_until TEXT,
  note TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  action TEXT NOT NULL,
  target TEXT,
  details TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log (created_at);

CREATE TABLE IF NOT EXISTS whatsapp_queue (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INT NOT NULL DEFAULT 0,
  error TEXT,
  dedupe_key TEXT UNIQUE,
  created_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE TABLE IF NOT EXISTS whatsapp_groups (
  id TEXT PRIMARY KEY,
  jid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  send_time TEXT,
  schedule_json TEXT NULL,
  active INT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Unified category store (shared by the devotional editor, the WhatsApp group
-- selector and the schedule dialog). SQLite's UNIQUE is case-sensitive, so
-- case-insensitive duplicate checks happen in code (ensureCategory).
CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Journey v1: mood check-ins, journal reflections, completions, grace, bible cache.
CREATE TABLE IF NOT EXISTS mood_entries (
  user_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  mood TEXT NOT NULL,
  note TEXT NULL,
  tz_offset TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, local_date)
);
CREATE INDEX IF NOT EXISTS idx_mood_date ON mood_entries (local_date);

CREATE TABLE IF NOT EXISTS journal_entries (
  user_id TEXT NOT NULL,
  journey_date TEXT NOT NULL,
  id TEXT NOT NULL,
  devotional_id TEXT NULL,
  prompt TEXT NULL,
  body TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, journey_date)
);
CREATE INDEX IF NOT EXISTS idx_journal_id ON journal_entries (id);

CREATE TABLE IF NOT EXISTS journey_completions (
  user_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  completed_at_utc TEXT NOT NULL,
  tz_offset_at_completion TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'live',
  synced INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, local_date)
);
CREATE INDEX IF NOT EXISTS idx_completion_date ON journey_completions (local_date);

CREATE TABLE IF NOT EXISTS grace_uses (
  user_id TEXT NOT NULL,
  local_date_missed TEXT NOT NULL,
  used_at_utc TEXT NOT NULL,
  PRIMARY KEY (user_id, local_date_missed)
);

CREATE TABLE IF NOT EXISTS bible_cache (
  ref_key TEXT PRIMARY KEY,
  translation TEXT NOT NULL,
  content TEXT NULL,
  fetched_at TEXT NOT NULL
);

-- Community verse thoughts: a public, verse-keyed conversation shared by
-- every translation (the reference, not the bible version, is the key).
-- Only live rows are counted anywhere. Staff moderation hides, never edits.
CREATE TABLE IF NOT EXISTS verse_thoughts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  book_id INTEGER NOT NULL,
  chapter INTEGER NOT NULL,
  verse INTEGER NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live',
  parent_id TEXT NULL,
  client_uuid VARCHAR(64) NULL,
  report_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verse_thoughts_ref ON verse_thoughts (book_id, chapter, verse);
CREATE INDEX IF NOT EXISTS idx_verse_thoughts_parent ON verse_thoughts (parent_id);

CREATE TABLE IF NOT EXISTS verse_thought_likes (
  thought_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (thought_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_verse_thoughts_user ON verse_thoughts (user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_verse_thoughts_client ON verse_thoughts (user_id, client_uuid);

CREATE TABLE IF NOT EXISTS verse_thought_reports (
  thought_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  reason VARCHAR(200) NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (thought_id, user_id)
);
