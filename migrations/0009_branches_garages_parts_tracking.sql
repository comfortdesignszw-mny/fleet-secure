-- Migration 0009: Vehicle Branches, Ownership (Subhired vs Company Owned), Defleeted Flag,
-- External Garages Directory, Parts Inventory, and Vehicle Parts Mileage Tracking

ALTER TABLE users ADD COLUMN branch TEXT NOT NULL DEFAULT '';

ALTER TABLE vehicles ADD COLUMN branch TEXT NOT NULL DEFAULT '';
ALTER TABLE vehicles ADD COLUMN ownership_type TEXT NOT NULL DEFAULT 'COMPANY' CHECK (ownership_type IN ('COMPANY', 'SUBHIRED'));
ALTER TABLE vehicles ADD COLUMN defleeted INTEGER NOT NULL DEFAULT 0 CHECK (defleeted IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_branch ON vehicles(tenant_id, branch);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_ownership ON vehicles(tenant_id, ownership_type);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_defleeted ON vehicles(tenant_id, defleeted);
CREATE INDEX IF NOT EXISTS idx_users_tenant_branch ON users(tenant_id, branch);

-- External Garages Directory (tenant-scoped)
CREATE TABLE IF NOT EXISTS external_garages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  contact_number TEXT NOT NULL DEFAULT '',
  contact_person TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  specialty TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_external_garages_tenant ON external_garages(tenant_id, active, name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_external_garages_tenant_name ON external_garages(tenant_id, LOWER(name));

CREATE TRIGGER IF NOT EXISTS trg_external_garages_tenant_match_insert
BEFORE INSERT ON external_garages
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN NEW.created_by IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.created_by), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant creator reference forbidden on external_garages')
  END;
END;

ALTER TABLE garage_visits ADD COLUMN garage_id INTEGER REFERENCES external_garages(id);
CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant_garage ON garage_visits(tenant_id, garage_id);
CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant_status ON garage_visits(tenant_id, approval_status, visit_status);

-- Parts Inventory (both requested per vehicle and ordinary stock inventory)
CREATE TABLE IF NOT EXISTS parts_inventory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  part_name TEXT NOT NULL,
  part_number TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'ORDINARY_STOCK' CHECK (category IN ('VEHICLE_SPECIFIC', 'ORDINARY_STOCK')),
  vehicle_id INTEGER REFERENCES vehicles(id),
  quantity_on_hand INTEGER NOT NULL DEFAULT 1 CHECK (quantity_on_hand >= 0),
  unit TEXT NOT NULL DEFAULT 'pcs',
  unit_cost REAL,
  supplier TEXT NOT NULL DEFAULT '',
  source_request_id INTEGER REFERENCES parts_purchase_requests(id),
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_parts_inventory_tenant ON parts_inventory(tenant_id, category, id DESC);
CREATE INDEX IF NOT EXISTS idx_parts_inventory_vehicle ON parts_inventory(tenant_id, vehicle_id);

CREATE TRIGGER IF NOT EXISTS trg_parts_inventory_tenant_match_insert
BEFORE INSERT ON parts_inventory
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN NEW.vehicle_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on parts_inventory')
    WHEN NEW.source_request_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM parts_purchase_requests WHERE id = NEW.source_request_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant purchase request reference forbidden on parts_inventory')
    WHEN NEW.created_by IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.created_by), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant creator reference forbidden on parts_inventory')
  END;
END;

-- Vehicle Parts Tracking (mileage lifespan countdown & automatic admin due alerts)
CREATE TABLE IF NOT EXISTS vehicle_parts_tracking (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  part_id INTEGER REFERENCES parts_inventory(id),
  part_name TEXT NOT NULL,
  installed_date TEXT NOT NULL,
  installed_odometer_km INTEGER NOT NULL CHECK (installed_odometer_km >= 0),
  service_interval_km INTEGER NOT NULL CHECK (service_interval_km >= 1),
  due_odometer_km INTEGER NOT NULL CHECK (due_odometer_km >= 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REPLACED')),
  replaced_at TEXT,
  replaced_odometer_km INTEGER,
  notified_due_at TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_vpt_tenant_status ON vehicle_parts_tracking(tenant_id, status, due_odometer_km);
CREATE INDEX IF NOT EXISTS idx_vpt_tenant_vehicle ON vehicle_parts_tracking(tenant_id, vehicle_id, status);

CREATE TRIGGER IF NOT EXISTS trg_vpt_tenant_match_insert
BEFORE INSERT ON vehicle_parts_tracking
FOR EACH ROW
BEGIN
  SELECT CASE
    WHEN COALESCE((SELECT tenant_id FROM vehicles WHERE id = NEW.vehicle_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant vehicle reference forbidden on vehicle_parts_tracking')
    WHEN NEW.part_id IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM parts_inventory WHERE id = NEW.part_id), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant part reference forbidden on vehicle_parts_tracking')
    WHEN NEW.created_by IS NOT NULL
      AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.created_by), -1) != NEW.tenant_id
      THEN RAISE(ABORT, 'Cross-tenant creator reference forbidden on vehicle_parts_tracking')
  END;
END;
