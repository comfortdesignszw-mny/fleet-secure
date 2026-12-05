-- Migration 0006: Strict Multi-Tenant Constraints, Per-Tenant Usernames & Child Table Scoping
-- Resolves:
--   1. Removes DEFAULT 1 from tenant_id across all tenant-scoped tables (enforces explicit tenant_id NOT NULL + CHECK(tenant_id >= 1) + FK + triggers)
--   2. Replaces global UNIQUE username on users with per-tenant UNIQUE(tenant_id, username)
--   3. Adds tenant_id, composite indexes, and tenant-match triggers to trip_out, trip_in, trips, and checklist_items
PRAGMA defer_foreign_keys = ON;

-- Ensure subhire_receipts exists before rebuilding notifications (in case only 0001..0005 SQL files were applied)
CREATE TABLE IF NOT EXISTS subhire_receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  checklist_id INTEGER REFERENCES checklists(id),
  subhirer_name TEXT NOT NULL,
  representative TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  received_mileage INTEGER NOT NULL CHECK (received_mileage >= 0),
  fuel_level TEXT NOT NULL CHECK (
    fuel_level IN ('Full', 'Full-', '3/4+', '3/4', '3/4-', '1/2+', '1/2', '1/2-', '1/4+', '1/4', '1/4-', 'Empty+', 'Empty')
  ),
  opening_checklist_by TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  dashboard_photo_in TEXT,
  dashboard_photo_in_at TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETURNED')),
  received_at TEXT NOT NULL,
  device_time TEXT,
  release_mileage INTEGER CHECK (release_mileage IS NULL OR release_mileage >= 0),
  release_fuel_level TEXT CHECK (
    release_fuel_level IS NULL OR release_fuel_level IN ('Full', 'Full-', '3/4+', '3/4', '3/4-', '1/2+', '1/2', '1/2-', '1/4+', '1/4', '1/4-', 'Empty+', 'Empty')
  ),
  closing_checklist_by TEXT,
  release_notes TEXT NOT NULL DEFAULT '',
  dashboard_photo_out TEXT,
  dashboard_photo_out_at TEXT,
  released_at TEXT,
  released_by INTEGER REFERENCES users(id),
  release_device_time TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 1. Rebuild users: remove DEFAULT 1 on tenant_id, replace global username UNIQUE with UNIQUE(tenant_id, username)
DROP TABLE IF EXISTS users_v6_backup;
CREATE TABLE users_v6_backup AS SELECT * FROM users;
DROP TABLE users;

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  username TEXT NOT NULL COLLATE NOCASE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('DRIVER', 'SUPERVISOR', 'FLEET_MANAGER', 'ADMIN')),
  pin_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  must_change_pin INTEGER NOT NULL DEFAULT 1 CHECK (must_change_pin IN (0, 1)),
  driver_id INTEGER,
  temp_pin_enc TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, username)
);

INSERT INTO users (id, tenant_id, username, full_name, role, pin_hash, active, must_change_pin, driver_id, temp_pin_enc, created_at)
SELECT id, COALESCE(tenant_id, 1), username, full_name, role, pin_hash, active, must_change_pin, driver_id, temp_pin_enc, created_at
FROM users_v6_backup;
DROP TABLE users_v6_backup;

CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_username ON users(tenant_id, LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_tenant_role_active ON users(tenant_id, role, active);
CREATE INDEX IF NOT EXISTS idx_users_role_active ON users(role, active);
CREATE INDEX IF NOT EXISTS idx_users_driver_id ON users(driver_id);

-- 2. Rebuild drivers: remove DEFAULT 1 on tenant_id
DROP TABLE IF EXISTS drivers_v6_backup;
CREATE TABLE drivers_v6_backup AS SELECT * FROM drivers;
DROP TABLE drivers;

CREATE TABLE drivers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  full_name TEXT NOT NULL,
  licence_number TEXT,
  licence_code TEXT,
  phone TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  licence_expiry TEXT,
  licence_document TEXT,
  ddc_number TEXT,
  ddc_document TEXT,
  retest_cert_number TEXT,
  retest_document TEXT,
  medical_cert_number TEXT,
  medical_document TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_by INTEGER REFERENCES users(id)
);

INSERT INTO drivers (
  id, tenant_id, full_name, licence_number, licence_code, phone, address, licence_expiry,
  licence_document, ddc_number, ddc_document, retest_cert_number, retest_document,
  medical_cert_number, medical_document, active, user_id, created_at, created_by
)
SELECT
  id, COALESCE(tenant_id, 1), full_name, licence_number, NULL, phone, address, licence_expiry,
  licence_document, ddc_number, ddc_document, retest_cert_number, retest_document,
  medical_cert_number, medical_document, active, user_id, created_at, created_by
FROM drivers_v6_backup;
DROP TABLE drivers_v6_backup;

CREATE INDEX IF NOT EXISTS idx_drivers_tenant ON drivers(tenant_id);
CREATE INDEX IF NOT EXISTS idx_drivers_tenant_active ON drivers(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_drivers_active ON drivers(active);
CREATE INDEX IF NOT EXISTS idx_drivers_licence_expiry ON drivers(licence_expiry);
CREATE INDEX IF NOT EXISTS idx_drivers_user_id ON drivers(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_tenant_licence_unique
  ON drivers(tenant_id, UPPER(licence_number))
  WHERE licence_number IS NOT NULL AND licence_number != '' AND licence_number NOT LIKE '__UNRECORDED__:%';

-- 3. Rebuild vehicles: remove DEFAULT 1 on tenant_id
DROP TABLE IF EXISTS vehicles_v6_backup;
CREATE TABLE vehicles_v6_backup AS SELECT * FROM vehicles;
DROP TABLE vehicles;

CREATE TABLE vehicles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  reg_number TEXT NOT NULL COLLATE NOCASE,
  vehicle_type TEXT NOT NULL,
  vehicle_class TEXT NOT NULL CHECK (vehicle_class IN ('ECONOMY', 'HEAVY')),
  make_model TEXT NOT NULL,
  colour TEXT,
  fuel_type TEXT NOT NULL DEFAULT 'petrol' CHECK (fuel_type IN ('diesel', 'petrol', 'ev')),
  condition TEXT NOT NULL DEFAULT 'Good' CHECK (
    condition IN ('Very Good', 'Good', 'Needs Little Attention', 'Bad Condition', 'Accident', 'Grounded')
  ),
  last_known_mileage INTEGER NOT NULL DEFAULT 0 CHECK (last_known_mileage >= 0),
  last_closing_mileage INTEGER,
  last_fuel_level TEXT,
  next_service_due_km INTEGER,
  next_service_mileage INTEGER,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO vehicles (
  id, tenant_id, reg_number, vehicle_type, vehicle_class, make_model, colour, fuel_type,
  condition, last_known_mileage, last_closing_mileage, last_fuel_level,
  next_service_due_km, next_service_mileage, active, created_at
)
SELECT
  id, COALESCE(tenant_id, 1), reg_number, vehicle_type, vehicle_class, make_model, colour, fuel_type,
  condition, last_known_mileage, last_closing_mileage, last_fuel_level,
  next_service_due_km, next_service_mileage, active, created_at
FROM vehicles_v6_backup;
DROP TABLE vehicles_v6_backup;

CREATE INDEX IF NOT EXISTS idx_vehicles_tenant ON vehicles(tenant_id);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_active ON vehicles(tenant_id, active);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_tenant_reg ON vehicles(tenant_id, UPPER(reg_number));
CREATE INDEX IF NOT EXISTS idx_vehicles_active ON vehicles(active);
CREATE INDEX IF NOT EXISTS idx_vehicles_condition ON vehicles(condition);

-- 4. Rebuild trips: remove DEFAULT 1 on tenant_id and add composite tenant indexes
DROP TABLE IF EXISTS trips_v6_backup;
CREATE TABLE trips_v6_backup AS SELECT * FROM trips;
DROP TABLE trips;

CREATE TABLE trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  trip_type TEXT NOT NULL CHECK (trip_type IN ('HIRE', 'ERRAND')),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  client_name TEXT,
  destination TEXT,
  reason TEXT,
  days_hired INTEGER,
  expected_return_date TEXT,
  checklist_id INTEGER REFERENCES checklists(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO trips (
  id, tenant_id, trip_type, vehicle_id, driver_id, status, client_name,
  destination, reason, days_hired, expected_return_date, checklist_id, created_at
)
SELECT
  id, COALESCE(tenant_id, 1), trip_type, vehicle_id, driver_id, status, client_name,
  destination, reason, days_hired, expected_return_date, checklist_id, created_at
FROM trips_v6_backup;
DROP TABLE trips_v6_backup;

CREATE INDEX IF NOT EXISTS idx_trips_tenant ON trips(tenant_id);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_status ON trips(tenant_id, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_type_status ON trips(tenant_id, trip_type, status);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_vehicle_status ON trips(tenant_id, vehicle_id, status);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_driver_status ON trips(tenant_id, driver_id, status);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_created_at ON trips(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_trips_tenant_checklist ON trips(tenant_id, checklist_id);
CREATE INDEX IF NOT EXISTS idx_trips_status ON trips(status);
CREATE INDEX IF NOT EXISTS idx_trips_vehicle_status ON trips(vehicle_id, status);
CREATE INDEX IF NOT EXISTS idx_trips_driver_status ON trips(driver_id, status);
CREATE INDEX IF NOT EXISTS idx_trips_created_at ON trips(created_at);

-- 5. Rebuild trip_out: add tenant_id (backfilled from parent trips) + tenant composite & photo retention indexes
DROP TABLE IF EXISTS trip_out_v6_backup;
CREATE TABLE trip_out_v6_backup AS SELECT * FROM trip_out;
DROP TABLE trip_out;

CREATE TABLE trip_out (
  trip_id INTEGER PRIMARY KEY REFERENCES trips(id),
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  out_at TEXT NOT NULL,
  device_time TEXT,
  received_at TEXT NOT NULL,
  mileage_out INTEGER NOT NULL CHECK (mileage_out >= 0),
  fuel_out TEXT NOT NULL CHECK (
    fuel_out IN ('Full', 'Full-', '3/4+', '3/4', '3/4-', '1/2+', '1/2', '1/2-', '1/4+', '1/4', '1/4-', 'Empty+', 'Empty')
  ),
  opening_checklist_by TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  dashboard_photo_out TEXT,
  dashboard_photo_out_at TEXT,
  flags TEXT NOT NULL DEFAULT '[]',
  recorded_by INTEGER NOT NULL REFERENCES users(id)
);

INSERT INTO trip_out (
  trip_id, tenant_id, out_at, device_time, received_at, mileage_out, fuel_out,
  opening_checklist_by, notes, dashboard_photo_out, dashboard_photo_out_at, flags, recorded_by
)
SELECT
  o.trip_id,
  COALESCE((SELECT t.tenant_id FROM trips t WHERE t.id = o.trip_id), 1),
  o.out_at, o.device_time, o.received_at, o.mileage_out, o.fuel_out,
  o.opening_checklist_by, o.notes, NULL, NULL, o.flags, o.recorded_by
FROM trip_out_v6_backup o;
DROP TABLE trip_out_v6_backup;

CREATE INDEX IF NOT EXISTS idx_trip_out_tenant ON trip_out(tenant_id);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_trip ON trip_out(tenant_id, trip_id);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_out_at ON trip_out(tenant_id, out_at DESC);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_recorded_by ON trip_out(tenant_id, recorded_by);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_photo_retention
  ON trip_out(tenant_id, dashboard_photo_out_at)
  WHERE dashboard_photo_out IS NOT NULL;

-- 6. Rebuild trip_in: add tenant_id (backfilled from parent trips) + tenant composite & photo retention indexes
DROP TABLE IF EXISTS trip_in_v6_backup;
CREATE TABLE trip_in_v6_backup AS SELECT * FROM trip_in;
DROP TABLE trip_in;

CREATE TABLE trip_in (
  trip_id INTEGER PRIMARY KEY REFERENCES trips(id),
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  in_at TEXT NOT NULL,
  device_time TEXT,
  received_at TEXT NOT NULL,
  mileage_in INTEGER NOT NULL CHECK (mileage_in >= 0),
  fuel_in TEXT NOT NULL CHECK (
    fuel_in IN ('Full', 'Full-', '3/4+', '3/4', '3/4-', '1/2+', '1/2', '1/2-', '1/4+', '1/4', '1/4-', 'Empty+', 'Empty')
  ),
  closing_checklist_by TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  dashboard_photo_in TEXT,
  dashboard_photo_in_at TEXT,
  recorded_by INTEGER NOT NULL REFERENCES users(id),
  total_mileage INTEGER NOT NULL CHECK (total_mileage >= 0),
  est_fuel_litres REAL NOT NULL,
  gauge_fuel_litres REAL NOT NULL,
  flags TEXT NOT NULL DEFAULT '[]'
);

INSERT INTO trip_in (
  trip_id, tenant_id, in_at, device_time, received_at, mileage_in, fuel_in,
  closing_checklist_by, notes, dashboard_photo_in, dashboard_photo_in_at,
  recorded_by, total_mileage, est_fuel_litres, gauge_fuel_litres, flags
)
SELECT
  i.trip_id,
  COALESCE((SELECT t.tenant_id FROM trips t WHERE t.id = i.trip_id), 1),
  i.in_at, i.device_time, i.received_at, i.mileage_in, i.fuel_in,
  i.closing_checklist_by, i.notes, NULL, NULL,
  i.recorded_by, i.total_mileage, i.est_fuel_litres, i.gauge_fuel_litres, i.flags
FROM trip_in_v6_backup i;
DROP TABLE trip_in_v6_backup;

CREATE INDEX IF NOT EXISTS idx_trip_in_tenant ON trip_in(tenant_id);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_trip ON trip_in(tenant_id, trip_id);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_in_at ON trip_in(tenant_id, in_at DESC);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_recorded_by ON trip_in(tenant_id, recorded_by);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_photo_retention
  ON trip_in(tenant_id, dashboard_photo_in_at)
  WHERE dashboard_photo_in IS NOT NULL;

-- 7. Rebuild checklists & checklist_items: remove DEFAULT 1 on checklists, add tenant_id + index on checklist_items
DROP TABLE IF EXISTS checklist_items_v6_backup;
CREATE TABLE checklist_items_v6_backup AS SELECT * FROM checklist_items;
DROP TABLE checklist_items;

DROP TABLE IF EXISTS checklists_v6_backup;
CREATE TABLE checklists_v6_backup AS SELECT * FROM checklists;
DROP TABLE checklists;

CREATE TABLE checklists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  trip_id INTEGER REFERENCES trips(id),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  status TEXT NOT NULL DEFAULT 'out' CHECK (status IN ('out', 'completed')),
  hirer_type TEXT NOT NULL CHECK (hirer_type IN ('renter', 'owner')),
  hirer_name TEXT NOT NULL,
  representative TEXT NOT NULL DEFAULT '',
  cell TEXT NOT NULL DEFAULT '',
  car_model TEXT NOT NULL,
  vehicle_type TEXT NOT NULL,
  colour TEXT,
  reg_number TEXT NOT NULL,
  hire_date TEXT NOT NULL,
  days INTEGER CHECK (days IS NULL OR days >= 1),
  return_date TEXT,
  mileage_out INTEGER NOT NULL CHECK (mileage_out >= 0),
  mileage_out_diff_warning INTEGER NOT NULL DEFAULT 0 CHECK (mileage_out_diff_warning IN (0, 1)),
  previous_closing_mileage INTEGER,
  mileage_in INTEGER CHECK (mileage_in IS NULL OR mileage_in >= 0),
  next_service_mileage INTEGER,
  datetime_in TEXT,
  fuel_type TEXT NOT NULL DEFAULT 'petrol' CHECK (fuel_type IN ('diesel', 'petrol', 'ev')),
  fuel_out TEXT,
  fuel_in TEXT,
  sketch_json TEXT NOT NULL DEFAULT '{}',
  sketch_png_data_url TEXT,
  signatures_json TEXT NOT NULL DEFAULT '{}',
  declaration_text TEXT NOT NULL DEFAULT '',
  differences_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL REFERENCES users(id),
  returned_by INTEGER REFERENCES users(id),
  deleted_at TEXT,
  deleted_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO checklists (
  id, tenant_id, trip_id, vehicle_id, status, hirer_type, hirer_name, representative, cell,
  car_model, vehicle_type, colour, reg_number, hire_date, days, return_date,
  mileage_out, mileage_out_diff_warning, previous_closing_mileage, mileage_in,
  next_service_mileage, datetime_in, fuel_type, fuel_out, fuel_in,
  sketch_json, sketch_png_data_url, signatures_json, declaration_text, differences_json,
  notes, created_by, returned_by, deleted_at, deleted_by, created_at, updated_at
)
SELECT
  id, COALESCE(tenant_id, 1), trip_id, vehicle_id, status, hirer_type, hirer_name, representative, cell,
  car_model, vehicle_type, colour, reg_number, hire_date, days, return_date,
  mileage_out, mileage_out_diff_warning, previous_closing_mileage, mileage_in,
  next_service_mileage, datetime_in, fuel_type, fuel_out, fuel_in,
  sketch_json, sketch_png_data_url, signatures_json, declaration_text, differences_json,
  notes, created_by, returned_by, deleted_at, deleted_by, created_at, updated_at
FROM checklists_v6_backup;
DROP TABLE checklists_v6_backup;

CREATE INDEX IF NOT EXISTS idx_checklists_tenant ON checklists(tenant_id);
CREATE INDEX IF NOT EXISTS idx_checklists_tenant_status ON checklists(tenant_id, status, deleted_at, id DESC);
CREATE INDEX IF NOT EXISTS idx_checklists_tenant_trip ON checklists(tenant_id, trip_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_checklists_status ON checklists(status, deleted_at);
CREATE INDEX IF NOT EXISTS idx_checklists_reg ON checklists(reg_number, hire_date);
CREATE INDEX IF NOT EXISTS idx_checklists_vehicle ON checklists(vehicle_id, created_at);
CREATE INDEX IF NOT EXISTS idx_checklists_trip ON checklists(trip_id);

CREATE TABLE checklist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
  template_id INTEGER REFERENCES checklist_item_templates(id),
  custom_label TEXT NOT NULL,
  input_type TEXT NOT NULL CHECK (
    input_type IN (
      'tick_cross',
      'status_pair',
      'yes_no',
      'text',
      'text_checkbox',
      'multi_check',
      'expiry_checks',
      'numbers',
      'available_na'
    )
  ),
  options_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  value_out_json TEXT NOT NULL DEFAULT '{}',
  value_in_json TEXT,
  note TEXT NOT NULL DEFAULT '',
  photo_data_url TEXT
);

INSERT INTO checklist_items (
  id, tenant_id, checklist_id, template_id, custom_label, input_type, options_json,
  sort_order, value_out_json, value_in_json, note, photo_data_url
)
SELECT
  ci.id,
  COALESCE((SELECT c.tenant_id FROM checklists c WHERE c.id = ci.checklist_id), 1),
  ci.checklist_id, ci.template_id, ci.custom_label, ci.input_type, ci.options_json,
  ci.sort_order, ci.value_out_json, ci.value_in_json, ci.note, ci.photo_data_url
FROM checklist_items_v6_backup ci;
DROP TABLE checklist_items_v6_backup;

CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant ON checklist_items(tenant_id);
CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant_parent ON checklist_items(tenant_id, checklist_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items(checklist_id, sort_order);

-- 8. Rebuild remaining tenant-scoped tables to remove DEFAULT 1 and enforce CHECK(tenant_id >= 1)
DROP TABLE IF EXISTS corrections_v6_backup;
CREATE TABLE corrections_v6_backup AS SELECT * FROM corrections;
DROP TABLE corrections;
CREATE TABLE corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  target_table TEXT NOT NULL CHECK (target_table IN ('trips', 'trip_out', 'trip_in')),
  target_id INTEGER NOT NULL,
  field_changes TEXT NOT NULL,
  reason TEXT NOT NULL,
  corrected_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO corrections (id, tenant_id, target_table, target_id, field_changes, reason, corrected_by, created_at)
SELECT id, COALESCE(tenant_id, 1), target_table, target_id, field_changes, reason, corrected_by, created_at FROM corrections_v6_backup;
DROP TABLE corrections_v6_backup;
CREATE INDEX IF NOT EXISTS idx_corrections_tenant ON corrections(tenant_id);
CREATE INDEX IF NOT EXISTS idx_corrections_tenant_target ON corrections(tenant_id, target_table, target_id);
CREATE INDEX IF NOT EXISTS idx_corrections_target ON corrections(target_table, target_id);

DROP TABLE IF EXISTS audit_log_v6_backup;
CREATE TABLE audit_log_v6_backup AS SELECT * FROM audit_log;
DROP TABLE audit_log;
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  ts TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  username TEXT NOT NULL DEFAULT 'system',
  user_role TEXT NOT NULL DEFAULT 'SYSTEM',
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  old_json TEXT,
  new_json TEXT,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
INSERT INTO audit_log (id, tenant_id, ts, user_id, username, user_role, action, entity, entity_id, old_json, new_json, ip, user_agent, prev_hash, hash)
SELECT id, COALESCE(tenant_id, 1), ts, user_id, username, user_role, action, entity, entity_id, old_json, new_json, ip, user_agent, prev_hash, hash FROM audit_log_v6_backup;
DROP TABLE audit_log_v6_backup;
CREATE INDEX IF NOT EXISTS idx_audit_log_tenant ON audit_log(tenant_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id);

DROP TABLE IF EXISTS settings_v6_backup;
CREATE TABLE settings_v6_backup AS SELECT * FROM settings;
DROP TABLE settings;
CREATE TABLE settings (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);
INSERT OR IGNORE INTO settings (tenant_id, key, value)
SELECT COALESCE(tenant_id, 1), key, value FROM settings_v6_backup;
DROP TABLE settings_v6_backup;

DROP TABLE IF EXISTS notification_recipients_v6_backup;
CREATE TABLE notification_recipients_v6_backup AS SELECT * FROM notification_recipients;
DROP TABLE notification_recipients;
CREATE TABLE notification_recipients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  user_id INTEGER NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('IN_APP', 'EMAIL', 'WHATSAPP', 'PUSH')),
  destination TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);
INSERT INTO notification_recipients (id, tenant_id, user_id, channel, destination, active)
SELECT id, COALESCE(tenant_id, 1), user_id, channel, destination, active FROM notification_recipients_v6_backup;
DROP TABLE notification_recipients_v6_backup;
CREATE INDEX IF NOT EXISTS idx_notification_recipients_tenant ON notification_recipients(tenant_id);
CREATE INDEX IF NOT EXISTS idx_notif_recipients_active ON notification_recipients(active, channel);

DROP TABLE IF EXISTS notifications_v6_backup;
CREATE TABLE notifications_v6_backup AS SELECT * FROM notifications;
DROP TABLE notifications;
CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  recipient_user_id INTEGER NOT NULL REFERENCES users(id),
  event_type TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('NORMAL', 'HIGH')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  trip_id INTEGER REFERENCES trips(id),
  subhire_id INTEGER REFERENCES subhire_receipts(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  read_at TEXT
);
INSERT INTO notifications (id, tenant_id, recipient_user_id, event_type, priority, title, body, trip_id, subhire_id, created_at, read_at)
SELECT id, COALESCE(tenant_id, 1), recipient_user_id, event_type, priority, title, body, trip_id, NULL, created_at, read_at FROM notifications_v6_backup;
DROP TABLE notifications_v6_backup;
CREATE INDEX IF NOT EXISTS idx_notifications_tenant ON notifications(tenant_id);
CREATE INDEX IF NOT EXISTS idx_notifications_tenant_inbox ON notifications(tenant_id, recipient_user_id, read_at, id DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_subhire ON notifications(tenant_id, event_type, subhire_id);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_user_id, read_at, created_at);

DROP TABLE IF EXISTS vehicle_maintenance_logs_v6_backup;
CREATE TABLE vehicle_maintenance_logs_v6_backup AS SELECT * FROM vehicle_maintenance_logs;
DROP TABLE vehicle_maintenance_logs;
CREATE TABLE vehicle_maintenance_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  record_type TEXT NOT NULL CHECK (record_type IN ('MECHANICAL', 'SERVICE')),
  service_date TEXT NOT NULL,
  odometer_km INTEGER NOT NULL CHECK (odometer_km >= 0),
  summary TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  workshop_name TEXT NOT NULL DEFAULT '',
  cost REAL,
  next_service_due_km INTEGER,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO vehicle_maintenance_logs (id, tenant_id, vehicle_id, record_type, service_date, odometer_km, summary, details, workshop_name, cost, next_service_due_km, created_by, created_at)
SELECT id, COALESCE(tenant_id, 1), vehicle_id, record_type, service_date, odometer_km, summary, details, workshop_name, cost, next_service_due_km, created_by, created_at FROM vehicle_maintenance_logs_v6_backup;
DROP TABLE vehicle_maintenance_logs_v6_backup;
CREATE INDEX IF NOT EXISTS idx_vehicle_maintenance_logs_tenant ON vehicle_maintenance_logs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_maint_vehicle_date ON vehicle_maintenance_logs(vehicle_id, service_date);

DROP TABLE IF EXISTS garage_visits_v6_backup;
CREATE TABLE garage_visits_v6_backup AS SELECT * FROM garage_visits;
DROP TABLE garage_visits;
CREATE TABLE garage_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  visit_date TEXT NOT NULL,
  workshop_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  odometer_km INTEGER NOT NULL CHECK (odometer_km >= 0),
  estimated_cost REAL,
  actual_cost REAL,
  approval_status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (
    approval_status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')
  ),
  visit_status TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (
    visit_status IN ('SCHEDULED', 'IN_GARAGE', 'COMPLETED', 'CANCELLED')
  ),
  notes TEXT NOT NULL DEFAULT '',
  requested_by INTEGER REFERENCES users(id),
  approved_by INTEGER REFERENCES users(id),
  approved_at TEXT,
  approval_notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO garage_visits (id, tenant_id, vehicle_id, visit_date, workshop_name, reason, odometer_km, estimated_cost, actual_cost, approval_status, visit_status, notes, requested_by, approved_by, approved_at, approval_notes, created_at)
SELECT id, COALESCE(tenant_id, 1), vehicle_id, visit_date, workshop_name, reason, odometer_km, estimated_cost, actual_cost, approval_status, visit_status, notes, requested_by, approved_by, approved_at, approval_notes, created_at FROM garage_visits_v6_backup;
DROP TABLE garage_visits_v6_backup;
CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant ON garage_visits(tenant_id);
CREATE INDEX IF NOT EXISTS idx_garage_vehicle ON garage_visits(vehicle_id, approval_status);

DROP TABLE IF EXISTS parts_purchase_requests_v6_backup;
CREATE TABLE parts_purchase_requests_v6_backup AS SELECT * FROM parts_purchase_requests;
DROP TABLE parts_purchase_requests;
CREATE TABLE parts_purchase_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  request_date TEXT NOT NULL,
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  parts_required TEXT NOT NULL,
  is_full_service_kit INTEGER NOT NULL DEFAULT 0 CHECK (is_full_service_kit IN (0, 1)),
  date_required TEXT NOT NULL,
  estimated_amount REAL NOT NULL CHECK (estimated_amount >= 0),
  quotation_file TEXT,
  quotation_filename TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING_ADMIN_AUTHORIZATION' CHECK (
    status IN ('PENDING_ADMIN_AUTHORIZATION', 'APPROVED', 'REJECTED', 'PURCHASED')
  ),
  admin_notes TEXT NOT NULL DEFAULT '',
  requested_by INTEGER REFERENCES users(id),
  authorized_by INTEGER REFERENCES users(id),
  authorized_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO parts_purchase_requests (id, tenant_id, request_date, vehicle_id, parts_required, is_full_service_kit, date_required, estimated_amount, quotation_file, quotation_filename, status, admin_notes, requested_by, authorized_by, authorized_at, created_at)
SELECT id, COALESCE(tenant_id, 1), request_date, vehicle_id, parts_required, is_full_service_kit, date_required, estimated_amount, quotation_file, quotation_filename, status, admin_notes, requested_by, authorized_by, authorized_at, created_at FROM parts_purchase_requests_v6_backup;
DROP TABLE parts_purchase_requests_v6_backup;
CREATE INDEX IF NOT EXISTS idx_parts_purchase_requests_tenant ON parts_purchase_requests(tenant_id);
CREATE INDEX IF NOT EXISTS idx_parts_vehicle_status ON parts_purchase_requests(vehicle_id, status);

DROP TABLE IF EXISTS checklist_item_templates_v6_backup;
CREATE TABLE checklist_item_templates_v6_backup AS SELECT * FROM checklist_item_templates;
DROP TABLE checklist_item_templates;
CREATE TABLE checklist_item_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Inspection',
  input_type TEXT NOT NULL CHECK (
    input_type IN (
      'tick_cross',
      'status_pair',
      'yes_no',
      'text',
      'text_checkbox',
      'multi_check',
      'expiry_checks',
      'numbers',
      'available_na'
    )
  ),
  options_json TEXT NOT NULL DEFAULT '[]',
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 1 CHECK (is_default IN (0, 1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, code)
);
INSERT INTO checklist_item_templates (id, tenant_id, code, label, category, input_type, options_json, sort_order, is_default, active, created_at)
SELECT id, COALESCE(tenant_id, 1), code, label, category, input_type, options_json, sort_order, is_default, active, created_at FROM checklist_item_templates_v6_backup;
DROP TABLE checklist_item_templates_v6_backup;
CREATE INDEX IF NOT EXISTS idx_checklist_item_templates_tenant ON checklist_item_templates(tenant_id);
CREATE INDEX IF NOT EXISTS idx_chk_tpl_active_order ON checklist_item_templates(active, sort_order);

CREATE INDEX IF NOT EXISTS idx_subhires_tenant ON subhire_receipts(tenant_id);
CREATE INDEX IF NOT EXISTS idx_subhires_tenant_status ON subhire_receipts(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_subhires_vehicle ON subhire_receipts(vehicle_id, created_at);
CREATE INDEX IF NOT EXISTS idx_subhires_checklist ON subhire_receipts(checklist_id);
CREATE INDEX IF NOT EXISTS idx_subhires_status ON subhire_receipts(status, created_at);

-- 9. Cross-table tenant consistency enforcement triggers
CREATE TRIGGER IF NOT EXISTS trg_trips_tenant_match_insert
BEFORE INSERT ON trips
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on trips')
    WHEN COALESCE((SELECT tenant_id FROM drivers WHERE id = NEW.driver_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant driver reference forbidden on trips')
    WHEN NEW.checklist_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM checklists WHERE id = NEW.checklist_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant checklist reference forbidden on trips')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_trips_tenant_match_update
BEFORE UPDATE OF tenant_id, vehicle_id, driver_id, checklist_id ON trips
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on trips')
    WHEN COALESCE((SELECT tenant_id FROM drivers WHERE id = NEW.driver_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant driver reference forbidden on trips')
    WHEN NEW.checklist_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM checklists WHERE id = NEW.checklist_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant checklist reference forbidden on trips')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_trip_out_tenant_match_insert
BEFORE INSERT ON trip_out
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_out')
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_out')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_trip_out_tenant_match_update
BEFORE UPDATE OF tenant_id, trip_id, recorded_by ON trip_out
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_out')
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_out')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_trip_in_tenant_match_insert
BEFORE INSERT ON trip_in
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_in')
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_in')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_trip_in_tenant_match_update
BEFORE UPDATE OF tenant_id, trip_id, recorded_by ON trip_in
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_in')
    WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_in')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_checklist_items_tenant_match_insert
BEFORE INSERT ON checklist_items
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM checklists WHERE id = NEW.checklist_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant checklist reference forbidden on checklist_items')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_checklist_items_tenant_match_update
BEFORE UPDATE OF tenant_id, checklist_id ON checklist_items
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM checklists WHERE id = NEW.checklist_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant checklist reference forbidden on checklist_items')
  END;
END;

PRAGMA defer_foreign_keys = OFF;
