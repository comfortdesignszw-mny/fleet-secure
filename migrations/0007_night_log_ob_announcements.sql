-- Migration 0007: Daily Vehicle Night Log, Occurrence Book (OB), and Tenant-Global Announcements & Notices

CREATE TABLE IF NOT EXISTS vehicle_night_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  log_date TEXT NOT NULL,
  logged_at TEXT NOT NULL,
  submitted_by_user_id INTEGER NOT NULL REFERENCES users(id),
  submitted_by_name TEXT NOT NULL,
  vehicle_count INTEGER NOT NULL DEFAULT 0 CHECK (vehicle_count >= 0),
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_night_logs_tenant_date ON vehicle_night_logs(tenant_id, log_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_night_logs_tenant_user ON vehicle_night_logs(tenant_id, submitted_by_user_id);

CREATE TABLE IF NOT EXISTS vehicle_night_log_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  night_log_id INTEGER NOT NULL REFERENCES vehicle_night_logs(id) ON DELETE CASCADE,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  reg_number TEXT NOT NULL,
  make_model TEXT NOT NULL,
  doors_locked INTEGER NOT NULL CHECK (doors_locked IN (0, 1)),
  car_radio TEXT NOT NULL CHECK (car_radio IN ('Available', 'N/A')),
  spare_wheel TEXT NOT NULL CHECK (spare_wheel IN ('Available', 'N/A')),
  wheel_covers_all INTEGER NOT NULL CHECK (wheel_covers_all IN (0, 1)),
  wheel_covers_count INTEGER CHECK (wheel_covers_count IS NULL OR (wheel_covers_count >= 0 AND wheel_covers_count <= 20)),
  wheel_caps_all INTEGER NOT NULL CHECK (wheel_caps_all IN (0, 1)),
  wheel_caps_count INTEGER CHECK (wheel_caps_count IS NULL OR (wheel_caps_count >= 0 AND wheel_caps_count <= 20)),
  remarks TEXT NOT NULL DEFAULT '',
  UNIQUE (night_log_id, vehicle_id)
);

CREATE INDEX IF NOT EXISTS idx_night_log_entries_tenant ON vehicle_night_log_entries(tenant_id, night_log_id, id);
CREATE INDEX IF NOT EXISTS idx_night_log_entries_vehicle ON vehicle_night_log_entries(tenant_id, vehicle_id);

CREATE TRIGGER IF NOT EXISTS trg_night_logs_tenant_match_insert
BEFORE INSERT ON vehicle_night_logs
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.submitted_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on vehicle_night_logs')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_night_log_entries_tenant_match_insert
BEFORE INSERT ON vehicle_night_log_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM vehicle_night_logs WHERE id = NEW.night_log_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant night log reference forbidden on vehicle_night_log_entries')
    WHEN COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on vehicle_night_log_entries')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_night_log_entries_tenant_match_update
BEFORE UPDATE OF tenant_id, night_log_id, vehicle_id ON vehicle_night_log_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM vehicle_night_logs WHERE id = NEW.night_log_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant night log reference forbidden on vehicle_night_log_entries')
    WHEN COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on vehicle_night_log_entries')
  END;
END;

CREATE TABLE IF NOT EXISTS occurrence_book_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  entry_number INTEGER NOT NULL CHECK (entry_number >= 1),
  occurred_date TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  report_text TEXT NOT NULL,
  reported_by_user_id INTEGER NOT NULL REFERENCES users(id),
  reported_by_name TEXT NOT NULL,
  read_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (read_confirmed IN (0, 1)),
  read_confirmed_by_user_id INTEGER REFERENCES users(id),
  read_confirmed_by_name TEXT,
  read_confirmed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, entry_number)
);

CREATE INDEX IF NOT EXISTS idx_ob_tenant_entry ON occurrence_book_entries(tenant_id, entry_number DESC);
CREATE INDEX IF NOT EXISTS idx_ob_tenant_date ON occurrence_book_entries(tenant_id, occurred_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_ob_tenant_confirmed ON occurrence_book_entries(tenant_id, read_confirmed, id DESC);

CREATE TRIGGER IF NOT EXISTS trg_ob_entries_tenant_match_insert
BEFORE INSERT ON occurrence_book_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.reported_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant reporter reference forbidden on occurrence_book_entries')
    WHEN NEW.read_confirmed_by_user_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.read_confirmed_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant admin reference forbidden on occurrence_book_entries')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_ob_entries_tenant_match_update
BEFORE UPDATE OF tenant_id, reported_by_user_id, read_confirmed_by_user_id ON occurrence_book_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.reported_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant reporter reference forbidden on occurrence_book_entries')
    WHEN NEW.read_confirmed_by_user_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.read_confirmed_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant admin reference forbidden on occurrence_book_entries')
  END;
END;

CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('NORMAL', 'IMPORTANT', 'URGENT')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  share_count INTEGER NOT NULL DEFAULT 0 CHECK (share_count >= 0),
  created_by_user_id INTEGER NOT NULL REFERENCES users(id),
  created_by_name TEXT NOT NULL,
  created_by_role TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_announcements_tenant_feed ON announcements(tenant_id, pinned DESC, id DESC);

CREATE TRIGGER IF NOT EXISTS trg_announcements_tenant_match_insert
BEFORE INSERT ON announcements
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.created_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant author reference forbidden on announcements')
  END;
END;

CREATE TABLE IF NOT EXISTS announcement_replies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  author_name TEXT NOT NULL,
  author_role TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_announcement_replies_tenant_parent ON announcement_replies(tenant_id, announcement_id, id ASC);

CREATE TRIGGER IF NOT EXISTS trg_announcement_replies_tenant_match_insert
BEFORE INSERT ON announcement_replies
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM announcements WHERE id = NEW.announcement_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant announcement reference forbidden on announcement_replies')
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on announcement_replies')
  END;
END;

CREATE TABLE IF NOT EXISTS announcement_reactions (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  reaction TEXT NOT NULL CHECK (reaction IN ('LIKE', 'DISLIKE')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (announcement_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_announcement_reactions_tenant ON announcement_reactions(tenant_id, announcement_id, reaction);

CREATE TRIGGER IF NOT EXISTS trg_announcement_reactions_tenant_match_insert
BEFORE INSERT ON announcement_reactions
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM announcements WHERE id = NEW.announcement_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant announcement reference forbidden on announcement_reactions')
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on announcement_reactions')
  END;
END;
