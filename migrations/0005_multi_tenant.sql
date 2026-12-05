-- Migration 0005: Strict Multi-Tenant Isolation Schema (D1-safe defer_foreign_keys pattern)
PRAGMA defer_foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  logo_data_url TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT OR IGNORE INTO tenants (id, slug, name, logo_data_url, active)
VALUES (1, 'default', 'Fleet Secure Rentals', '', 1);

-- 1. Users tenant scoping
ALTER TABLE users ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);

-- 2. Drivers tenant scoping + per-tenant licence uniqueness
ALTER TABLE drivers ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
DROP INDEX IF EXISTS idx_drivers_licence_unique;
CREATE INDEX IF NOT EXISTS idx_drivers_tenant ON drivers(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_tenant_licence_unique
  ON drivers(tenant_id, UPPER(licence_number))
  WHERE licence_number IS NOT NULL AND licence_number != '' AND licence_number NOT LIKE '__UNRECORDED__:%';

-- 3. Vehicles tenant scoping + per-tenant registration uniqueness
DROP TABLE IF EXISTS vehicles_mt_backup;
CREATE TABLE vehicles_mt_backup AS SELECT * FROM vehicles;
DROP TABLE vehicles;

CREATE TABLE vehicles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id),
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
  id, 1, reg_number, vehicle_type, vehicle_class, make_model, colour, fuel_type,
  condition, last_known_mileage, last_closing_mileage, last_fuel_level,
  NULL, next_service_mileage, active, created_at
FROM vehicles_mt_backup;

DROP TABLE vehicles_mt_backup;

CREATE INDEX IF NOT EXISTS idx_vehicles_active ON vehicles(active);
CREATE INDEX IF NOT EXISTS idx_vehicles_condition ON vehicles(condition);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant ON vehicles(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_tenant_reg ON vehicles(tenant_id, UPPER(reg_number));

-- 4. Settings composite primary key (tenant_id, key)
DROP TABLE IF EXISTS settings_mt_backup;
CREATE TABLE settings_mt_backup AS SELECT * FROM settings;
DROP TABLE settings;

CREATE TABLE settings (
  tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);

INSERT OR IGNORE INTO settings (tenant_id, key, value)
SELECT 1, key, value FROM settings_mt_backup;

DROP TABLE settings_mt_backup;

-- 5. Checklist item templates per-tenant UNIQUE(tenant_id, code)
DROP TABLE IF EXISTS checklist_item_templates_mt_backup;
CREATE TABLE checklist_item_templates_mt_backup AS SELECT * FROM checklist_item_templates;
DROP TABLE checklist_item_templates;

CREATE TABLE checklist_item_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id),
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

INSERT INTO checklist_item_templates (
  id, tenant_id, code, label, category, input_type, options_json, sort_order, is_default, active, created_at
)
SELECT
  id, 1, code, label, category, input_type, options_json, sort_order, is_default, active, created_at
FROM checklist_item_templates_mt_backup;

DROP TABLE checklist_item_templates_mt_backup;

CREATE INDEX IF NOT EXISTS idx_chk_tpl_active_order ON checklist_item_templates(active, sort_order);
CREATE INDEX IF NOT EXISTS idx_checklist_item_templates_tenant ON checklist_item_templates(tenant_id);

-- 6. Remaining tenant-scoped operational tables
ALTER TABLE trips ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
ALTER TABLE trips ADD COLUMN checklist_id INTEGER REFERENCES checklists(id);
CREATE INDEX IF NOT EXISTS idx_trips_tenant ON trips(tenant_id);

ALTER TABLE corrections ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_corrections_tenant ON corrections(tenant_id);

ALTER TABLE audit_log ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_audit_log_tenant ON audit_log(tenant_id);

ALTER TABLE checklists ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_checklists_tenant ON checklists(tenant_id);

ALTER TABLE notification_recipients ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_notification_recipients_tenant ON notification_recipients(tenant_id);

ALTER TABLE notifications ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_notifications_tenant ON notifications(tenant_id);

ALTER TABLE vehicle_maintenance_logs ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_vehicle_maintenance_logs_tenant ON vehicle_maintenance_logs(tenant_id);

ALTER TABLE garage_visits ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant ON garage_visits(tenant_id);

ALTER TABLE parts_purchase_requests ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id);
CREATE INDEX IF NOT EXISTS idx_parts_purchase_requests_tenant ON parts_purchase_requests(tenant_id);

PRAGMA defer_foreign_keys = OFF;
