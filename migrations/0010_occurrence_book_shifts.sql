-- Migration 0010: Occurrence Book Shifts, Digital Signatures, and Handover Linking

CREATE TABLE IF NOT EXISTS occurrence_book_shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  shift_type TEXT NOT NULL CHECK (shift_type IN ('DAY', 'NIGHT', 'CUSTOM')),
  start_at TEXT NOT NULL,
  end_at TEXT NOT NULL,
  officer_user_id INTEGER NOT NULL REFERENCES users(id),
  officer_name TEXT NOT NULL,
  signature TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ENDED', 'COMPILED')),
  closing_notes TEXT NOT NULL DEFAULT '',
  closed_at TEXT,
  closed_by_user_id INTEGER REFERENCES users(id),
  closed_by_name TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_ob_shifts_tenant ON occurrence_book_shifts(tenant_id, status, id DESC);

CREATE TRIGGER IF NOT EXISTS trg_ob_shifts_tenant_match_insert
BEFORE INSERT ON occurrence_book_shifts
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.officer_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant officer reference forbidden on occurrence_book_shifts')
    WHEN NEW.closed_by_user_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.closed_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant closer reference forbidden on occurrence_book_shifts')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_ob_shifts_tenant_match_update
BEFORE UPDATE OF tenant_id, officer_user_id, closed_by_user_id ON occurrence_book_shifts
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.officer_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant officer reference forbidden on occurrence_book_shifts')
    WHEN NEW.closed_by_user_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.closed_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant closer reference forbidden on occurrence_book_shifts')
  END;
END;

ALTER TABLE occurrence_book_entries ADD COLUMN shift_id INTEGER REFERENCES occurrence_book_shifts(id);

CREATE INDEX IF NOT EXISTS idx_ob_tenant_shift ON occurrence_book_entries(tenant_id, shift_id);

DROP TRIGGER IF EXISTS trg_ob_entries_tenant_match_insert;
CREATE TRIGGER IF NOT EXISTS trg_ob_entries_tenant_match_insert
BEFORE INSERT ON occurrence_book_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.reported_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant reporter reference forbidden on occurrence_book_entries')
    WHEN NEW.shift_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM occurrence_book_shifts WHERE id = NEW.shift_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant shift reference forbidden on occurrence_book_entries')
    WHEN NEW.read_confirmed_by_user_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.read_confirmed_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant admin reference forbidden on occurrence_book_entries')
  END;
END;

DROP TRIGGER IF EXISTS trg_ob_entries_tenant_match_update;
CREATE TRIGGER IF NOT EXISTS trg_ob_entries_tenant_match_update
BEFORE UPDATE OF tenant_id, reported_by_user_id, shift_id, read_confirmed_by_user_id ON occurrence_book_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.reported_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant reporter reference forbidden on occurrence_book_entries')
    WHEN NEW.shift_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM occurrence_book_shifts WHERE id = NEW.shift_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant shift reference forbidden on occurrence_book_entries')
    WHEN NEW.read_confirmed_by_user_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.read_confirmed_by_user_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant admin reference forbidden on occurrence_book_entries')
  END;
END;
