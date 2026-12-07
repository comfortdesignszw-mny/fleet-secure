-- Migration 0008: Phase 21 enhancements
-- 1) Announcements photo attachments & @mention user tags (posts + replies)
-- 2) Daily Vehicle Night Log key stats, trip detection, and nullable checkmarks for out-of-yard/removed vehicles

ALTER TABLE announcements ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE announcements ADD COLUMN tagged_user_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE announcement_replies ADD COLUMN tagged_user_ids_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE vehicle_night_logs ADD COLUMN total_fleet INTEGER NOT NULL DEFAULT 0 CHECK (total_fleet >= 0);
ALTER TABLE vehicle_night_logs ADD COLUMN vehicles_in_yard INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_in_yard >= 0);
ALTER TABLE vehicle_night_logs ADD COLUMN vehicles_out_on_trip INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_out_on_trip >= 0);
ALTER TABLE vehicle_night_logs ADD COLUMN vehicles_unlocked INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_unlocked >= 0);

UPDATE vehicle_night_logs
SET total_fleet = vehicle_count,
    vehicles_in_yard = vehicle_count
WHERE total_fleet = 0 AND vehicles_in_yard = 0 AND vehicle_count > 0;

PRAGMA defer_foreign_keys = ON;
DROP TRIGGER IF EXISTS trg_night_log_entries_tenant_match_insert;
DROP TRIGGER IF EXISTS trg_night_log_entries_tenant_match_update;
CREATE TABLE vehicle_night_log_entries_v8_backup AS SELECT * FROM vehicle_night_log_entries;
DROP TABLE vehicle_night_log_entries;

CREATE TABLE vehicle_night_log_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  night_log_id INTEGER NOT NULL REFERENCES vehicle_night_logs(id) ON DELETE CASCADE,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  reg_number TEXT NOT NULL,
  make_model TEXT NOT NULL,
  in_yard INTEGER NOT NULL DEFAULT 1 CHECK (in_yard IN (0, 1)),
  trip_status TEXT NOT NULL DEFAULT 'IN_YARD' CHECK (trip_status IN ('IN_YARD', 'OUT_ON_HIRE', 'OUT_ON_ERRAND', 'NOT_ON_YARD')),
  trip_id INTEGER REFERENCES trips(id),
  doors_locked INTEGER CHECK (doors_locked IS NULL OR doors_locked IN (0, 1)),
  car_radio TEXT CHECK (car_radio IS NULL OR car_radio IN ('Available', 'N/A')),
  spare_wheel TEXT CHECK (spare_wheel IS NULL OR spare_wheel IN ('Available', 'N/A')),
  wheel_covers_all INTEGER CHECK (wheel_covers_all IS NULL OR wheel_covers_all IN (0, 1)),
  wheel_covers_count INTEGER CHECK (wheel_covers_count IS NULL OR (wheel_covers_count >= 0 AND wheel_covers_count <= 20)),
  wheel_caps_all INTEGER CHECK (wheel_caps_all IS NULL OR wheel_caps_all IN (0, 1)),
  wheel_caps_count INTEGER CHECK (wheel_caps_count IS NULL OR (wheel_caps_count >= 0 AND wheel_caps_count <= 20)),
  remarks TEXT NOT NULL DEFAULT '',
  UNIQUE (night_log_id, vehicle_id)
);

INSERT INTO vehicle_night_log_entries (
  id, tenant_id, night_log_id, vehicle_id, reg_number, make_model,
  in_yard, trip_status, trip_id,
  doors_locked, car_radio, spare_wheel,
  wheel_covers_all, wheel_covers_count,
  wheel_caps_all, wheel_caps_count, remarks
)
SELECT
  id, tenant_id, night_log_id, vehicle_id, reg_number, make_model,
  1, 'IN_YARD', NULL,
  doors_locked, car_radio, spare_wheel,
  wheel_covers_all, wheel_covers_count,
  wheel_caps_all, wheel_caps_count, remarks
FROM vehicle_night_log_entries_v8_backup;

DROP TABLE vehicle_night_log_entries_v8_backup;

CREATE INDEX IF NOT EXISTS idx_night_log_entries_tenant ON vehicle_night_log_entries(tenant_id, night_log_id, id);
CREATE INDEX IF NOT EXISTS idx_night_log_entries_vehicle ON vehicle_night_log_entries(tenant_id, vehicle_id);

CREATE TRIGGER IF NOT EXISTS trg_night_log_entries_tenant_match_insert
BEFORE INSERT ON vehicle_night_log_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM vehicle_night_logs WHERE id = NEW.night_log_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant night log reference forbidden on vehicle_night_log_entries')
    WHEN COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on vehicle_night_log_entries')
    WHEN NEW.trip_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on vehicle_night_log_entries')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_night_log_entries_tenant_match_update
BEFORE UPDATE OF tenant_id, night_log_id, vehicle_id, trip_id ON vehicle_night_log_entries
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM vehicle_night_logs WHERE id = NEW.night_log_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant night log reference forbidden on vehicle_night_log_entries')
    WHEN COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on vehicle_night_log_entries')
    WHEN NEW.trip_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on vehicle_night_log_entries')
  END;
END;

PRAGMA defer_foreign_keys = OFF;
