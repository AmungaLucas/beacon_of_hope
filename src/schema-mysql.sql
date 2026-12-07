-- Beacon of Hope API schema (MySQL)
CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  email VARCHAR(254) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'user',
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at VARCHAR(40) NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  INDEX idx_session_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS devotionals (
  id VARCHAR(64) PRIMARY KEY,
  category VARCHAR(60) NOT NULL DEFAULT '',
  book_id INT NOT NULL DEFAULT 19,
  chapter INT NOT NULL DEFAULT 23,
  verse_start INT NOT NULL DEFAULT 1,
  verse_end INT NOT NULL DEFAULT 6,
  minutes INT NOT NULL DEFAULT 5,
  title_en VARCHAR(200) NOT NULL DEFAULT '',
  subtitle_en VARCHAR(300) NOT NULL DEFAULT '',
  reflection_en TEXT NULL,
  application_en TEXT NULL,
  prayer_en TEXT NULL,
  question_en TEXT NULL,
  title_sw VARCHAR(200) NOT NULL DEFAULT '',
  subtitle_sw VARCHAR(300) NOT NULL DEFAULT '',
  reflection_sw TEXT NULL,
  application_sw TEXT NULL,
  prayer_sw TEXT NULL,
  question_sw TEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  publish_at VARCHAR(40) NULL,
  created_by VARCHAR(64) NULL,
  reviewed_by VARCHAR(64) NULL,
  published_by VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  INDEX idx_devotional_status_pub (status, publish_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS inspirations (
  id VARCHAR(64) PRIMARY KEY,
  title VARCHAR(200) NOT NULL DEFAULT '',
  title_sw VARCHAR(200) NOT NULL DEFAULT '',
  description TEXT NULL,
  description_sw TEXT NULL,
  url VARCHAR(500) NOT NULL,
  category VARCHAR(60) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  publish_at VARCHAR(40) NULL,
  created_by VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  INDEX idx_inspiration_status_pub (status, publish_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notes (
  user_id VARCHAR(64) NOT NULL,
  id VARCHAR(80) NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  title VARCHAR(200) NOT NULL DEFAULT '',
  body MEDIUMTEXT NULL,
  html MEDIUMTEXT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'reflection',
  preacher VARCHAR(120) NOT NULL DEFAULT '',
  church VARCHAR(120) NOT NULL DEFAULT '',
  sermon_date VARCHAR(10) NOT NULL DEFAULT '',
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (user_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS donations (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NULL,
  amount_cents INT NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'KES',
  method VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  reference VARCHAR(100) NULL,
  idempotency_key VARCHAR(80) NULL,
  client_token_hash CHAR(64) NULL,
  receipt_token_hash CHAR(64) NULL,
  provider VARCHAR(16) NULL,
  provider_ref VARCHAR(200) NULL,
  checkout_url VARCHAR(1000) NULL,
  failure_reason VARCHAR(300) NULL,
  ip VARCHAR(64) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  INDEX idx_donation_user (user_id),
  INDEX idx_donation_idem (idempotency_key),
  INDEX idx_donation_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_free_uses (
  user_id VARCHAR(64) PRIMARY KEY,
  used INT NOT NULL DEFAULT 0,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_usage (
  user_id VARCHAR(64) NOT NULL,
  day CHAR(10) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_entitlements (
  user_id VARCHAR(64) PRIMARY KEY,
  paid_until VARCHAR(40) NULL,
  note VARCHAR(300) NULL,
  updated_by VARCHAR(64) NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_log (
  id VARCHAR(64) PRIMARY KEY,
  actor_id VARCHAR(64) NULL,
  action VARCHAR(80) NOT NULL,
  target VARCHAR(120) NULL,
  details TEXT NULL,
  created_at VARCHAR(40) NOT NULL,
  INDEX idx_audit_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS whatsapp_queue (
  id VARCHAR(64) PRIMARY KEY,
  kind VARCHAR(40) NOT NULL,
  target VARCHAR(200) NOT NULL,
  text TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'queued',
  attempts INT NOT NULL DEFAULT 0,
  error TEXT NULL,
  dedupe_key VARCHAR(120) UNIQUE NULL,
  created_at VARCHAR(40) NOT NULL,
  sent_at VARCHAR(40) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS whatsapp_groups (
  id VARCHAR(64) PRIMARY KEY,
  jid VARCHAR(200) NOT NULL UNIQUE,
  name VARCHAR(150) NOT NULL DEFAULT '',
  category VARCHAR(60) NOT NULL DEFAULT '',
  send_time VARCHAR(5) NULL,
  schedule_json TEXT NULL,
  active TINYINT NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Unified category store: one shared list behind the devotional editor, the
-- WhatsApp group selector and the schedule dialog. The utf8mb4_unicode_ci
-- collation makes the unique key case-insensitive ("Grace" = "grace").
CREATE TABLE IF NOT EXISTS categories (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(60) NOT NULL,
  description VARCHAR(200) NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  UNIQUE KEY uniq_categories_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Journey v1: mood check-ins, journal reflections, completions, grace, bible cache.
-- All additive, never altering existing tables.
CREATE TABLE IF NOT EXISTS mood_entries (
  user_id VARCHAR(64) NOT NULL,
  local_date CHAR(10) NOT NULL,
  mood VARCHAR(20) NOT NULL,
  note VARCHAR(300) NULL,
  tz_offset VARCHAR(8) NOT NULL DEFAULT '',
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (user_id, local_date),
  INDEX idx_mood_date (local_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journal_entries (
  user_id VARCHAR(64) NOT NULL,
  journey_date CHAR(10) NOT NULL,
  id VARCHAR(64) NOT NULL,
  devotional_id VARCHAR(64) NULL,
  prompt TEXT NULL,
  body TEXT NULL,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (user_id, journey_date),
  INDEX idx_journal_id (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journey_completions (
  user_id VARCHAR(64) NOT NULL,
  local_date CHAR(10) NOT NULL,
  completed_at_utc VARCHAR(40) NOT NULL,
  tz_offset_at_completion VARCHAR(8) NOT NULL DEFAULT '',
  source VARCHAR(16) NOT NULL DEFAULT 'live',
  synced TINYINT NOT NULL DEFAULT 1,
  created_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (user_id, local_date),
  INDEX idx_completion_date (local_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS grace_uses (
  user_id VARCHAR(64) NOT NULL,
  local_date_missed CHAR(10) NOT NULL,
  used_at_utc VARCHAR(40) NOT NULL,
  PRIMARY KEY (user_id, local_date_missed)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bible_cache (
  ref_key CHAR(90) PRIMARY KEY,
  translation CHAR(16) NOT NULL,
  content MEDIUMTEXT NULL,
  fetched_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Community verse thoughts: a public, verse-keyed conversation shared by
-- every translation (the reference, not the bible version, is the key).
-- Only live rows are counted anywhere. Staff moderation hides, never edits.
CREATE TABLE IF NOT EXISTS verse_thoughts (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  book_id INT NOT NULL,
  chapter INT NOT NULL,
  verse INT NOT NULL,
  body TEXT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'live',
  parent_id VARCHAR(64) NULL,
  client_uuid VARCHAR(64) NULL,
  report_count INT NOT NULL DEFAULT 0,
  created_at VARCHAR(40) NOT NULL,
  updated_at VARCHAR(40) NOT NULL,
  KEY idx_verse_thoughts_ref (book_id, chapter, verse),
  KEY idx_verse_thoughts_user (user_id, created_at),
  KEY idx_verse_thoughts_parent (parent_id),
  UNIQUE KEY idx_verse_thoughts_client (user_id, client_uuid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Upgrades for installs created before replies and likes existed.
ALTER TABLE verse_thoughts ADD COLUMN IF NOT EXISTS parent_id VARCHAR(64) NULL;
ALTER TABLE verse_thoughts ADD INDEX IF NOT EXISTS idx_verse_thoughts_parent (parent_id);

CREATE TABLE IF NOT EXISTS verse_thought_likes (
  thought_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  created_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (thought_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS verse_thought_reports (
  thought_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  reason VARCHAR(200) NULL,
  created_at VARCHAR(40) NOT NULL,
  PRIMARY KEY (thought_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
