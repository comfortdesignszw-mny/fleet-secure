-- Fleet Secure — D1 (SQLite) Complete Schema
PRAGMA foreign_keys = ON;

-- 0. Tenants Registry (Multi-tenant isolation foundation)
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

-- 1. System Users (Drivers, Supervisors, Fleet Managers, Admins)
CREATE TABLE IF NOT EXISTS users (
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
  branch TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (tenant_id, username)
);

CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_username ON users(tenant_id, LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_username ON users(username);
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_tenant_role_active ON users(tenant_id, role, active);
CREATE INDEX IF NOT EXISTS idx_users_tenant_branch ON users(tenant_id, branch);
CREATE INDEX IF NOT EXISTS idx_users_role_active ON users(role, active);
CREATE INDEX IF NOT EXISTS idx_users_driver_id ON users(driver_id);

-- 2. Drivers Directory
CREATE TABLE IF NOT EXISTS drivers (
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

CREATE INDEX IF NOT EXISTS idx_drivers_tenant ON drivers(tenant_id);
CREATE INDEX IF NOT EXISTS idx_drivers_tenant_active ON drivers(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_drivers_active ON drivers(active);
CREATE INDEX IF NOT EXISTS idx_drivers_licence_expiry ON drivers(licence_expiry);
CREATE INDEX IF NOT EXISTS idx_drivers_user_id ON drivers(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_tenant_licence_unique
  ON drivers(tenant_id, UPPER(licence_number))
  WHERE licence_number IS NOT NULL AND licence_number != '' AND licence_number NOT LIKE '__UNRECORDED__:%';

-- 3. Vehicles Directory
CREATE TABLE IF NOT EXISTS vehicles (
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
  branch TEXT NOT NULL DEFAULT '',
  ownership_type TEXT NOT NULL DEFAULT 'COMPANY' CHECK (ownership_type IN ('COMPANY', 'SUBHIRED')),
  defleeted INTEGER NOT NULL DEFAULT 0 CHECK (defleeted IN (0, 1)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_vehicles_tenant ON vehicles(tenant_id);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_active ON vehicles(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_branch ON vehicles(tenant_id, branch);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_ownership ON vehicles(tenant_id, ownership_type);
CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_defleeted ON vehicles(tenant_id, defleeted);
CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_tenant_reg ON vehicles(tenant_id, UPPER(reg_number));
CREATE INDEX IF NOT EXISTS idx_vehicles_active ON vehicles(active);
CREATE INDEX IF NOT EXISTS idx_vehicles_condition ON vehicles(condition);

-- 4. Trips (Immutable header created on OUT, status transitions OPEN -> CLOSED on IN)
CREATE TABLE IF NOT EXISTS trips (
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

-- 5. Trip Out Records (Append-only, immutable; dashboard_photo_out auto-purged after 90 days)
CREATE TABLE IF NOT EXISTS trip_out (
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

CREATE INDEX IF NOT EXISTS idx_trip_out_tenant ON trip_out(tenant_id);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_trip ON trip_out(tenant_id, trip_id);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_out_at ON trip_out(tenant_id, out_at DESC);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_recorded_by ON trip_out(tenant_id, recorded_by);
CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_photo_retention
  ON trip_out(tenant_id, dashboard_photo_out_at)
  WHERE dashboard_photo_out IS NOT NULL;

-- 6. Trip In Records (Append-only, immutable; dashboard_photo_in auto-purged after 90 days)
CREATE TABLE IF NOT EXISTS trip_in (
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

CREATE INDEX IF NOT EXISTS idx_trip_in_tenant ON trip_in(tenant_id);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_trip ON trip_in(tenant_id, trip_id);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_in_at ON trip_in(tenant_id, in_at DESC);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_recorded_by ON trip_in(tenant_id, recorded_by);
CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_photo_retention
  ON trip_in(tenant_id, dashboard_photo_in_at)
  WHERE dashboard_photo_in IS NOT NULL;

-- 7. Corrections (Append-only supervisor/admin adjustment records; originals stay intact)
CREATE TABLE IF NOT EXISTS corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  target_table TEXT NOT NULL CHECK (target_table IN ('trips', 'trip_out', 'trip_in')),
  target_id INTEGER NOT NULL,
  field_changes TEXT NOT NULL,
  reason TEXT NOT NULL,
  corrected_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_corrections_tenant ON corrections(tenant_id);
CREATE INDEX IF NOT EXISTS idx_corrections_tenant_target ON corrections(tenant_id, target_table, target_id);
CREATE INDEX IF NOT EXISTS idx_corrections_target ON corrections(target_table, target_id);

-- 8. Audit Log (Append-only tamper-evident SHA-256 hash chain)
CREATE TABLE IF NOT EXISTS audit_log (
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

CREATE INDEX IF NOT EXISTS idx_audit_log_tenant ON audit_log(tenant_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id);

-- 9. System Settings
CREATE TABLE IF NOT EXISTS settings (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);

-- 10. Notification Recipients
CREATE TABLE IF NOT EXISTS notification_recipients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  user_id INTEGER NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('IN_APP', 'EMAIL', 'WHATSAPP', 'PUSH')),
  destination TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_notification_recipients_tenant ON notification_recipients(tenant_id);
CREATE INDEX IF NOT EXISTS idx_notif_recipients_active ON notification_recipients(active, channel);

-- 11. Notifications Inbox
CREATE TABLE IF NOT EXISTS notifications (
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

CREATE INDEX IF NOT EXISTS idx_notifications_tenant ON notifications(tenant_id);
CREATE INDEX IF NOT EXISTS idx_notifications_tenant_inbox ON notifications(tenant_id, recipient_user_id, read_at, id DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_subhire ON notifications(tenant_id, event_type, subhire_id);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_user_id, read_at, created_at);

-- 12. Login & API Request Rate Limit Tracking (D1-backed across stateless workers)
CREATE TABLE IF NOT EXISTS login_attempts (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  first_attempt_at TEXT NOT NULL,
  locked_until TEXT
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  blocked_until TEXT
);

-- 13. Vehicle Mechanical & Service History Logs
CREATE TABLE IF NOT EXISTS vehicle_maintenance_logs (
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

CREATE INDEX IF NOT EXISTS idx_vehicle_maintenance_logs_tenant ON vehicle_maintenance_logs(tenant_id);
CREATE INDEX IF NOT EXISTS idx_maint_vehicle_date ON vehicle_maintenance_logs(vehicle_id, service_date);

-- 14. External Garages Directory & Garage Visits (Fleet Manager submits, Admin approves/rejects)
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

CREATE TABLE IF NOT EXISTS garage_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
  garage_id INTEGER REFERENCES external_garages(id),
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

CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant ON garage_visits(tenant_id);
CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant_garage ON garage_visits(tenant_id, garage_id);
CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant_status ON garage_visits(tenant_id, approval_status, visit_status);
CREATE INDEX IF NOT EXISTS idx_garage_vehicle ON garage_visits(vehicle_id, approval_status);

-- 15. Parts & Service Kits Purchase Requests (Fleet Manager submits, Admin authorizes)
CREATE TABLE IF NOT EXISTS parts_purchase_requests (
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

CREATE INDEX IF NOT EXISTS idx_parts_purchase_requests_tenant ON parts_purchase_requests(tenant_id);
CREATE INDEX IF NOT EXISTS idx_parts_vehicle_status ON parts_purchase_requests(vehicle_id, status);

-- 16. Checklist Item Templates (Seeded 25 paper slip rows + admin-customizable)
CREATE TABLE IF NOT EXISTS checklist_item_templates (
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

CREATE INDEX IF NOT EXISTS idx_checklist_item_templates_tenant ON checklist_item_templates(tenant_id);
CREATE INDEX IF NOT EXISTS idx_chk_tpl_active_order ON checklist_item_templates(active, sort_order);

-- 17. Digital Vehicle Checklists
CREATE TABLE IF NOT EXISTS checklists (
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

CREATE INDEX IF NOT EXISTS idx_checklists_tenant ON checklists(tenant_id);
CREATE INDEX IF NOT EXISTS idx_checklists_tenant_status ON checklists(tenant_id, status, deleted_at, id DESC);
CREATE INDEX IF NOT EXISTS idx_checklists_tenant_trip ON checklists(tenant_id, trip_id, deleted_at);
CREATE INDEX IF NOT EXISTS idx_checklists_status ON checklists(status, deleted_at);
CREATE INDEX IF NOT EXISTS idx_checklists_reg ON checklists(reg_number, hire_date);
CREATE INDEX IF NOT EXISTS idx_checklists_vehicle ON checklists(vehicle_id, created_at);
CREATE INDEX IF NOT EXISTS idx_checklists_trip ON checklists(trip_id);

-- 18. Checklist Inspection Items
CREATE TABLE IF NOT EXISTS checklist_items (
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

CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant ON checklist_items(tenant_id);
CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant_parent ON checklist_items(tenant_id, checklist_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items(checklist_id, sort_order);

-- 19. Subhired Vehicles Received From External Subhirers (dashboard_photo_* auto-purged after 90 days)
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

CREATE INDEX IF NOT EXISTS idx_subhires_tenant ON subhire_receipts(tenant_id);
CREATE INDEX IF NOT EXISTS idx_subhires_tenant_status ON subhire_receipts(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_subhires_vehicle ON subhire_receipts(vehicle_id, created_at);
CREATE INDEX IF NOT EXISTS idx_subhires_checklist ON subhire_receipts(checklist_id);
CREATE INDEX IF NOT EXISTS idx_subhires_status ON subhire_receipts(status, created_at);

-- Cross-table tenant consistency enforcement triggers (blocks cross-tenant links at the DB layer)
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

-- ==================== DAILY VEHICLE NIGHT LOG (ADMIN / SUPERVISOR) ====================

CREATE TABLE IF NOT EXISTS vehicle_night_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  log_date TEXT NOT NULL,
  logged_at TEXT NOT NULL,
  submitted_by_user_id INTEGER NOT NULL REFERENCES users(id),
  submitted_by_name TEXT NOT NULL,
  vehicle_count INTEGER NOT NULL DEFAULT 0 CHECK (vehicle_count >= 0),
  total_fleet INTEGER NOT NULL DEFAULT 0 CHECK (total_fleet >= 0),
  vehicles_in_yard INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_in_yard >= 0),
  vehicles_out_on_trip INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_out_on_trip >= 0),
  vehicles_unlocked INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_unlocked >= 0),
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

-- ==================== OCCURRENCE BOOK SHIFTS & HANDOVER ====================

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

-- ==================== OCCURRENCE BOOK (ADMIN / SUPERVISOR) ====================

CREATE TABLE IF NOT EXISTS occurrence_book_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  entry_number INTEGER NOT NULL CHECK (entry_number >= 1),
  shift_id INTEGER REFERENCES occurrence_book_shifts(id),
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
CREATE INDEX IF NOT EXISTS idx_ob_tenant_shift ON occurrence_book_entries(tenant_id, shift_id);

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


-- ==================== ANNOUNCEMENTS & NOTICES (TENANT-GLOBAL) ====================

CREATE TABLE IF NOT EXISTS announcements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  images_json TEXT NOT NULL DEFAULT '[]',
  tagged_user_ids_json TEXT NOT NULL DEFAULT '[]',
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
  tagged_user_ids_json TEXT NOT NULL DEFAULT '[]',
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

-- ==================== EXTERNAL GARAGES, PARTS INVENTORY & VEHICLE PARTS TRACKING ====================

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


