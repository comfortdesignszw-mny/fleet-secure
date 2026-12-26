import { DEFAULT_SETTINGS, VEHICLE_TYPE_TO_CLASS } from '../shared/types';
import { recordAudit } from './audit';
import { hashPin } from './crypto';
import type { AppEnv, D1DatabaseLike } from './types';

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS tenants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    logo_data_url TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `INSERT OR IGNORE INTO tenants (id, slug, name, logo_data_url, active)
   VALUES (1, 'default', 'Fleet Secure Rentals', '', 1)`,
  `CREATE TABLE IF NOT EXISTS users (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)`,
  `CREATE INDEX IF NOT EXISTS idx_users_role_active ON users(role, active)`,
  `CREATE TABLE IF NOT EXISTS drivers (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_drivers_active ON drivers(active)`,
  `CREATE INDEX IF NOT EXISTS idx_drivers_licence_expiry ON drivers(licence_expiry)`,
  `CREATE TABLE IF NOT EXISTS vehicles (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_vehicles_active ON vehicles(active)`,
  `CREATE INDEX IF NOT EXISTS idx_vehicles_condition ON vehicles(condition)`,
  `CREATE TABLE IF NOT EXISTS trips (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_trips_status ON trips(status)`,
  `CREATE INDEX IF NOT EXISTS idx_trips_vehicle_status ON trips(vehicle_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_trips_driver_status ON trips(driver_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_trips_created_at ON trips(created_at)`,
  `CREATE TABLE IF NOT EXISTS trip_out (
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
  )`,
  `CREATE TABLE IF NOT EXISTS trip_in (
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
  )`,
  `CREATE TABLE IF NOT EXISTS corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
    target_table TEXT NOT NULL CHECK (target_table IN ('trips', 'trip_out', 'trip_in')),
    target_id INTEGER NOT NULL,
    field_changes TEXT NOT NULL,
    reason TEXT NOT NULL,
    corrected_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_corrections_target ON corrections(target_table, target_id)`,
  `CREATE TABLE IF NOT EXISTS audit_log (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity, entity_id)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id)`,
  `CREATE TABLE IF NOT EXISTS settings (
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (tenant_id, key)
  )`,
  `CREATE TABLE IF NOT EXISTS notification_recipients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
    user_id INTEGER NOT NULL REFERENCES users(id),
    channel TEXT NOT NULL CHECK (channel IN ('IN_APP', 'EMAIL', 'WHATSAPP', 'PUSH')),
    destination TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notif_recipients_active ON notification_recipients(active, channel)`,
  `CREATE TABLE IF NOT EXISTS notifications (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_user_id, read_at, created_at)`,
  `CREATE TABLE IF NOT EXISTS login_attempts (
    key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    first_attempt_at TEXT NOT NULL,
    locked_until TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    window_start TEXT NOT NULL,
    blocked_until TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS vehicle_maintenance_logs (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_maint_vehicle_date ON vehicle_maintenance_logs(vehicle_id, service_date)`,
  `CREATE TABLE IF NOT EXISTS external_garages (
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
  )`,
  `CREATE TABLE IF NOT EXISTS garage_visits (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_garage_vehicle ON garage_visits(vehicle_id, approval_status)`,
  `CREATE TABLE IF NOT EXISTS parts_purchase_requests (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_parts_vehicle_status ON parts_purchase_requests(vehicle_id, status)`,
  `CREATE TABLE IF NOT EXISTS checklist_item_templates (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_chk_tpl_active_order ON checklist_item_templates(active, sort_order)`,
  `CREATE TABLE IF NOT EXISTS checklists (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_checklists_status ON checklists(status, deleted_at)`,
  `CREATE INDEX IF NOT EXISTS idx_checklists_reg ON checklists(reg_number, hire_date)`,
  `CREATE INDEX IF NOT EXISTS idx_checklists_vehicle ON checklists(vehicle_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_checklists_trip ON checklists(trip_id)`,
  `CREATE TABLE IF NOT EXISTS checklist_items (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items(checklist_id, sort_order)`,
  `CREATE TABLE IF NOT EXISTS subhire_receipts (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_subhires_vehicle ON subhire_receipts(vehicle_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_subhires_checklist ON subhire_receipts(checklist_id)`,
  `CREATE INDEX IF NOT EXISTS idx_subhires_status ON subhire_receipts(status, created_at)`,
  `CREATE TABLE IF NOT EXISTS vehicle_night_logs (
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
  )`,
  `CREATE TABLE IF NOT EXISTS vehicle_night_log_entries (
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
  )`,
  `CREATE TABLE IF NOT EXISTS occurrence_book_shifts (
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
  )`,
  `CREATE TABLE IF NOT EXISTS occurrence_book_entries (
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
  )`,
  `CREATE TABLE IF NOT EXISTS announcements (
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
  )`,
  `CREATE TABLE IF NOT EXISTS announcement_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
    announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    author_name TEXT NOT NULL,
    author_role TEXT NOT NULL,
    body TEXT NOT NULL,
    tagged_user_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS announcement_reactions (
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
    announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    reaction TEXT NOT NULL CHECK (reaction IN ('LIKE', 'DISLIKE')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (announcement_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS parts_inventory (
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
  )`,
  `CREATE TABLE IF NOT EXISTS vehicle_parts_tracking (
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
  )`,
];

const CURRENT_SCHEMA_VERSION = 'v10_ob_shifts';

async function runStatementsChunked(
  db: D1DatabaseLike,
  statements: string[],
  chunkSize = 25
): Promise<void> {
  if (typeof db.batch === 'function') {
    for (let i = 0; i < statements.length; i += chunkSize) {
      const slice = statements.slice(i, i + chunkSize).map((sql) => db.prepare(sql));
      await db.batch(slice);
    }
    return;
  }
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

async function ensureSchemaTables(db: D1DatabaseLike): Promise<void> {
  await runStatementsChunked(db, SCHEMA_STATEMENTS, 25);
}

let seedChecked = false;
let seedInFlight: Promise<void> | null = null;

interface TableColumnMeta {
  name: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

async function getTableMeta(db: D1DatabaseLike, tableName: string) {
  const cols = await db.prepare(`PRAGMA table_info(${tableName})`).all<TableColumnMeta>();
  const schemaRow = await db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .bind(tableName)
    .first<{ sql: string }>();
  const colMap = new Map(cols.results.map((c) => [c.name, c]));
  return {
    cols: cols.results,
    colMap,
    sql: schemaRow?.sql ?? '',
  };
}

function hasStrictTenantColumn(
  meta: { colMap: Map<string, TableColumnMeta>; sql: string }
): boolean {
  const tenantCol = meta.colMap.get('tenant_id');
  if (!tenantCol) return false;
  if (Number(tenantCol.notnull) !== 1) return false;
  if (tenantCol.dflt_value !== null && tenantCol.dflt_value !== undefined) return false;
  if (!/CHECK\s*\(\s*tenant_id\s*>=\s*1\s*\)/i.test(meta.sql)) return false;
  if (!/REFERENCES\s+tenants\s*\(\s*id\s*\)/i.test(meta.sql)) return false;
  return true;
}

async function executeD1SafeRebuild(
  db: D1DatabaseLike,
  opts: {
    backupName: string;
    tableName: string;
    createSql: string;
    insertSql: string;
    postSqlStatements?: string[];
  }
): Promise<boolean> {
  const { backupName, tableName, createSql, insertSql, postSqlStatements = [] } = opts;
  try {
    const statements = [
      db.prepare('PRAGMA defer_foreign_keys = ON'),
      db.prepare(`DROP TABLE IF EXISTS ${backupName}`),
      db.prepare(`CREATE TABLE ${backupName} AS SELECT * FROM ${tableName}`),
      db.prepare(`DROP TABLE ${tableName}`),
      db.prepare(createSql),
      db.prepare(insertSql),
      db.prepare(`DROP TABLE ${backupName}`),
      ...postSqlStatements.map((s) => db.prepare(s)),
      db.prepare('PRAGMA defer_foreign_keys = OFF'),
    ];
    if (typeof db.batch === 'function') {
      await db.batch(statements);
    } else {
      await db.exec(
        [
          'BEGIN IMMEDIATE;',
          'PRAGMA defer_foreign_keys = ON;',
          `DROP TABLE IF EXISTS ${backupName};`,
          `CREATE TABLE ${backupName} AS SELECT * FROM ${tableName};`,
          `DROP TABLE ${tableName};`,
          `${createSql};`,
          `${insertSql};`,
          `DROP TABLE ${backupName};`,
          ...postSqlStatements.map((s) => `${s};`),
          'COMMIT;',
        ].join('\n')
      );
    }
    return true;
  } catch (err) {
    try {
      await db.prepare(`DROP TABLE IF EXISTS ${backupName}`).run();
    } catch {
      // Ignore cleanup failure
    }
    console.warn(`Strict rebuild skipped/failed for ${tableName}:`, err);
    return false;
  }
}

export async function ensureUsersRoleConstraintAllowsFleetManager(
  db: D1DatabaseLike
): Promise<boolean> {
  try {
    const meta = await getTableMeta(db, 'users');
    if (!meta.sql) return false;
    const hasFleetManager = meta.sql.includes('FLEET_MANAGER');
    const hasGlobalUsernameUnique = /username\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(meta.sql);
    const hasCompositeUsernameUnique = /UNIQUE\s*\(\s*tenant_id\s*,\s*username\s*\)/i.test(meta.sql);
    const strictTenant = hasStrictTenantColumn(meta);

    if (hasFleetManager && !hasGlobalUsernameUnique && hasCompositeUsernameUnique && strictTenant) {
      return true;
    }

    const tenantExpr = meta.colMap.has('tenant_id') ? 'COALESCE(tenant_id, 1)' : '1';
    const driverExpr = meta.colMap.has('driver_id') ? 'driver_id' : 'NULL';
    const tempPinExpr = meta.colMap.has('temp_pin_enc') ? 'temp_pin_enc' : 'NULL';
    const branchExpr = meta.colMap.has('branch') ? "COALESCE(branch, '')" : "''";

    const createUsersSql = `CREATE TABLE users (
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
    )`;

    await executeD1SafeRebuild(db, {
      backupName: 'users_v6_backup',
      tableName: 'users',
      createSql: createUsersSql,
      insertSql: `INSERT INTO users (id, tenant_id, username, full_name, role, pin_hash, active, must_change_pin, driver_id, temp_pin_enc, branch, created_at)
                  SELECT id, ${tenantExpr}, username, full_name, role, pin_hash, active, must_change_pin, ${driverExpr}, ${tempPinExpr}, ${branchExpr}, created_at FROM users_v6_backup`,
      postSqlStatements: [
        'CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id)',
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_username ON users(tenant_id, LOWER(username))',
        'CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)',
        'CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username))',
        'CREATE INDEX IF NOT EXISTS idx_users_tenant_role_active ON users(tenant_id, role, active)',
        'CREATE INDEX IF NOT EXISTS idx_users_role_active ON users(role, active)',
        'CREATE INDEX IF NOT EXISTS idx_users_driver_id ON users(driver_id)',
      ],
    });

    const verified = await getTableMeta(db, 'users');
    return Boolean(
      verified.sql.includes('FLEET_MANAGER') &&
        !/username\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(verified.sql) &&
        /UNIQUE\s*\(\s*tenant_id\s*,\s*username\s*\)/i.test(verified.sql) &&
        hasStrictTenantColumn(verified)
    );
  } catch {
    return false;
  }
}

export async function ensureInitialSeed(db: D1DatabaseLike, env: Partial<AppEnv>): Promise<void> {
  if (seedChecked) return;
  if (seedInFlight) {
    await seedInFlight;
    return;
  }

  seedInFlight = (async () => {
    try {
      // Fast-path check for already-migrated databases (cuts cold-start D1 queries from ~280 to 2)
      try {
        const verRow = await db
          .prepare("SELECT value FROM settings WHERE tenant_id = 1 AND key = '__schema_version' LIMIT 1")
          .first<{ value: string }>();
        if (verRow?.value === CURRENT_SCHEMA_VERSION) {
          const [userRow, shiftsRow] = await Promise.all([
            db.prepare('SELECT 1 AS ok FROM users LIMIT 1').first<{ ok: number }>(),
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'occurrence_book_shifts' LIMIT 1").first<{ ok: number }>(),
          ]);
          if (userRow?.ok === 1 && shiftsRow?.ok === 1) {
            seedChecked = true;
            return;
          }
        }
      } catch {
        // Fresh or legacy DB — proceed with full bootstrap/migration
      }

      await ensureSchemaTables(db);

  // Ensure default tenant row exists on pre-existing DBs
  try {
    await db
      .prepare(
        `INSERT OR IGNORE INTO tenants (id, slug, name, logo_data_url, active)
         VALUES (1, 'default', ?, '', 1)`
      )
      .bind(DEFAULT_SETTINGS.company_name)
      .run();
  } catch {
    // Ignore if already seeded
  }

  // Ensure dashboard photo columns exist on trip_out, trip_in, and subhire_receipts
  const photoColumnMigrations: Array<[string, string, string]> = [
    ['trip_out', 'dashboard_photo_out', 'TEXT'],
    ['trip_out', 'dashboard_photo_out_at', 'TEXT'],
    ['trip_in', 'dashboard_photo_in', 'TEXT'],
    ['trip_in', 'dashboard_photo_in_at', 'TEXT'],
    ['subhire_receipts', 'dashboard_photo_in', 'TEXT'],
    ['subhire_receipts', 'dashboard_photo_in_at', 'TEXT'],
    ['subhire_receipts', 'dashboard_photo_out', 'TEXT'],
    ['subhire_receipts', 'dashboard_photo_out_at', 'TEXT'],
  ];
  for (const [tbl, col, colType] of photoColumnMigrations) {
    try {
      const cols = await db.prepare(`PRAGMA table_info(${tbl})`).all<{ name: string }>();
      const names = new Set(cols.results.map((c) => c.name));
      if (!names.has(col)) {
        await db.prepare(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${colType}`).run();
      }
    } catch {
      // Ignore if already exists
    }
  }

  // Ensure newer trip & vehicle columns exist on pre-existing databases
  try {
    const tripCols = await db.prepare('PRAGMA table_info(trips)').all<{ name: string }>();
    const colNames = new Set(tripCols.results.map((c) => c.name));
    if (!colNames.has('days_hired')) {
      await db.exec('ALTER TABLE trips ADD COLUMN days_hired INTEGER');
    }
    if (!colNames.has('expected_return_date')) {
      await db.exec('ALTER TABLE trips ADD COLUMN expected_return_date TEXT');
    }
    if (!colNames.has('checklist_id')) {
      await db.exec('ALTER TABLE trips ADD COLUMN checklist_id INTEGER');
    }
  } catch {
    // Ignore if already present
  }

  try {
    const vehicleCols = await db.prepare('PRAGMA table_info(vehicles)').all<{ name: string }>();
    const vColNames = new Set(vehicleCols.results.map((c) => c.name));
    if (!vColNames.has('next_service_due_km')) {
      await db.exec('ALTER TABLE vehicles ADD COLUMN next_service_due_km INTEGER');
    }
    if (!vColNames.has('colour')) {
      await db.exec('ALTER TABLE vehicles ADD COLUMN colour TEXT');
    }
    if (!vColNames.has('fuel_type')) {
      await db.exec("ALTER TABLE vehicles ADD COLUMN fuel_type TEXT NOT NULL DEFAULT 'petrol'");
    }
    if (!vColNames.has('next_service_mileage')) {
      await db.exec('ALTER TABLE vehicles ADD COLUMN next_service_mileage INTEGER');
    }
    if (!vColNames.has('last_closing_mileage')) {
      await db.exec('ALTER TABLE vehicles ADD COLUMN last_closing_mileage INTEGER');
    }
    if (!vColNames.has('last_fuel_level')) {
      await db.exec('ALTER TABLE vehicles ADD COLUMN last_fuel_level TEXT');
    }
    if (!vColNames.has('branch')) {
      await db.exec("ALTER TABLE vehicles ADD COLUMN branch TEXT NOT NULL DEFAULT ''");
    }
    if (!vColNames.has('ownership_type')) {
      await db.exec(
        "ALTER TABLE vehicles ADD COLUMN ownership_type TEXT NOT NULL DEFAULT 'COMPANY' CHECK (ownership_type IN ('COMPANY', 'SUBHIRED'))"
      );
    }
    if (!vColNames.has('defleeted')) {
      await db.exec('ALTER TABLE vehicles ADD COLUMN defleeted INTEGER NOT NULL DEFAULT 0 CHECK (defleeted IN (0, 1))');
    }
  } catch {
    // Ignore if already exists
  }

  // Ensure subhire_id column exists on notifications
  try {
    const notifCols = await db.prepare('PRAGMA table_info(notifications)').all<{ name: string }>();
    const notifColNames = new Set(notifCols.results.map((c) => c.name));
    if (!notifColNames.has('subhire_id')) {
      await db
        .prepare('ALTER TABLE notifications ADD COLUMN subhire_id INTEGER REFERENCES subhire_receipts(id)')
        .run();
    }
  } catch {
    // Ignore
  }

  // Ensure occurrence_book_shifts and shift_id column exist
  try {
    await db.prepare(`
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
      )
    `).run();

    const obCols = await db.prepare('PRAGMA table_info(occurrence_book_entries)').all<{ name: string }>();
    const obColNames = new Set(obCols.results.map((c) => c.name));
    if (!obColNames.has('shift_id')) {
      await db.prepare('ALTER TABLE occurrence_book_entries ADD COLUMN shift_id INTEGER').run();
      await db.prepare('DROP TRIGGER IF EXISTS trg_ob_entries_tenant_match_insert').run();
      await db.prepare('DROP TRIGGER IF EXISTS trg_ob_entries_tenant_match_update').run();
    }
    await db
      .prepare('CREATE INDEX IF NOT EXISTS idx_ob_shifts_tenant ON occurrence_book_shifts(tenant_id, status, id DESC)')
      .run();
    await db
      .prepare('CREATE INDEX IF NOT EXISTS idx_ob_tenant_shift ON occurrence_book_entries(tenant_id, shift_id)')
      .run();
  } catch {
    // Ignore if already present
  }


  // Ensure additive credential-handoff & branch columns exist on users before rebuilding
  try {
    const userCols = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
    const uColNames = new Set(userCols.results.map((c) => c.name));
    if (!uColNames.has('driver_id')) {
      await db.prepare('ALTER TABLE users ADD COLUMN driver_id INTEGER').run();
    }
    if (!uColNames.has('temp_pin_enc')) {
      await db.prepare('ALTER TABLE users ADD COLUMN temp_pin_enc TEXT').run();
    }
    if (!uColNames.has('branch')) {
      await db.prepare("ALTER TABLE users ADD COLUMN branch TEXT NOT NULL DEFAULT ''").run();
    }
  } catch {
    // Ignore
  }

  // Ensure drivers extra columns exist before strict rebuild
  try {
    const driverCols = await db.prepare('PRAGMA table_info(drivers)').all<{ name: string }>();
    const driverColNames = new Set(driverCols.results.map((c) => c.name));
    const extraCols: Array<[string, string]> = [
      ['licence_code', 'TEXT'],
      ['licence_document', 'TEXT'],
      ['ddc_number', 'TEXT'],
      ['ddc_document', 'TEXT'],
      ['retest_cert_number', 'TEXT'],
      ['retest_document', 'TEXT'],
      ['medical_cert_number', 'TEXT'],
      ['medical_document', 'TEXT'],
      ['user_id', 'INTEGER REFERENCES users(id)'],
    ];
    for (const [col, colType] of extraCols) {
      if (!driverColNames.has(col)) {
        try {
          await db.prepare(`ALTER TABLE drivers ADD COLUMN ${col} ${colType}`).run();
        } catch {
          // Ignore
        }
      }
    }
  } catch {
    // Ignore
  }

  // Additive migration for subhire_receipts release columns before strict rebuild
  try {
    const subCols = await db.prepare('PRAGMA table_info(subhire_receipts)').all<{ name: string }>();
    const existingSubCols = new Set(subCols.results.map((r) => r.name));
    const subMigrations: Array<[string, string]> = [
      ['release_mileage', 'ALTER TABLE subhire_receipts ADD COLUMN release_mileage INTEGER'],
      ['release_fuel_level', 'ALTER TABLE subhire_receipts ADD COLUMN release_fuel_level TEXT'],
      ['closing_checklist_by', 'ALTER TABLE subhire_receipts ADD COLUMN closing_checklist_by TEXT'],
      ['release_notes', "ALTER TABLE subhire_receipts ADD COLUMN release_notes TEXT NOT NULL DEFAULT ''"],
      ['released_at', 'ALTER TABLE subhire_receipts ADD COLUMN released_at TEXT'],
      ['released_by', 'ALTER TABLE subhire_receipts ADD COLUMN released_by INTEGER REFERENCES users(id)'],
      ['release_device_time', 'ALTER TABLE subhire_receipts ADD COLUMN release_device_time TEXT'],
    ];
    for (const [col, sql] of subMigrations) {
      if (!existingSubCols.has(col)) {
        try {
          await db.prepare(sql).run();
        } catch {
          // Ignore
        }
      }
    }
  } catch {
    // Ignore
  }

  // Drop triggers temporarily if present before rebuilding parent/child tables cleanly
  const triggerNames = [
    'trg_trips_tenant_match_insert',
    'trg_trips_tenant_match_update',
    'trg_trip_out_tenant_match_insert',
    'trg_trip_out_tenant_match_update',
    'trg_trip_in_tenant_match_insert',
    'trg_trip_in_tenant_match_update',
    'trg_checklist_items_tenant_match_insert',
    'trg_checklist_items_tenant_match_update',
  ];
  for (const trg of triggerNames) {
    try {
      await db.prepare(`DROP TRIGGER IF EXISTS ${trg}`).run();
    } catch {
      // Ignore
    }
  }

  // 1. Rebuild users: FLEET_MANAGER CHECK + strict tenant_id (NO DEFAULT) + per-tenant UNIQUE(tenant_id, username)
  const usersStrictOk = await ensureUsersRoleConstraintAllowsFleetManager(db);

  // 2. Rebuild drivers: nullable licence_number + strict tenant_id (NO DEFAULT)
  try {
    const drvMeta = await getTableMeta(db, 'drivers');
    const licenceCol = drvMeta.colMap.get('licence_number');
    const needsDriversRebuild =
      !hasStrictTenantColumn(drvMeta) || (licenceCol && Number(licenceCol.notnull) === 1);
    if (needsDriversRebuild) {
      const tenantExpr = drvMeta.colMap.has('tenant_id') ? 'COALESCE(tenant_id, 1)' : '1';
      const createDriversSql = `CREATE TABLE drivers (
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
      )`;
      const drvCol = (colName: string, fallback: string) =>
        drvMeta.colMap.has(colName) ? colName : fallback;
      const drvLicenceExpr = drvMeta.colMap.has('licence_number')
        ? "NULLIF(TRIM(licence_number), '')"
        : 'NULL';
      const drvAddressExpr = drvMeta.colMap.has('address') ? "COALESCE(address, '')" : "''";
      const drvActiveExpr = drvMeta.colMap.has('active') ? 'COALESCE(active, 1)' : '1';
      const drvCreatedExpr = drvMeta.colMap.has('created_at')
        ? "COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        : "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

      await executeD1SafeRebuild(db, {
        backupName: 'drivers_v6_backup',
        tableName: 'drivers',
        createSql: createDriversSql,
        insertSql: `INSERT INTO drivers (
            id, tenant_id, full_name, licence_number, licence_code, phone, address, licence_expiry,
            licence_document, ddc_number, ddc_document,
            retest_cert_number, retest_document,
            medical_cert_number, medical_document,
            active, user_id, created_at, created_by
          )
          SELECT
            id, ${tenantExpr}, full_name, ${drvLicenceExpr}, ${drvCol('licence_code', 'NULL')}, phone, ${drvAddressExpr}, ${drvCol('licence_expiry', 'NULL')},
            ${drvCol('licence_document', 'NULL')}, ${drvCol('ddc_number', 'NULL')}, ${drvCol('ddc_document', 'NULL')},
            ${drvCol('retest_cert_number', 'NULL')}, ${drvCol('retest_document', 'NULL')},
            ${drvCol('medical_cert_number', 'NULL')}, ${drvCol('medical_document', 'NULL')},
            ${drvActiveExpr}, ${drvCol('user_id', 'NULL')}, ${drvCreatedExpr}, ${drvCol('created_by', 'NULL')}
          FROM drivers_v6_backup`,
        postSqlStatements: [
          'CREATE INDEX IF NOT EXISTS idx_drivers_tenant ON drivers(tenant_id)',
          'CREATE INDEX IF NOT EXISTS idx_drivers_tenant_active ON drivers(tenant_id, active)',
          'CREATE INDEX IF NOT EXISTS idx_drivers_active ON drivers(active)',
          'CREATE INDEX IF NOT EXISTS idx_drivers_licence_expiry ON drivers(licence_expiry)',
          'CREATE INDEX IF NOT EXISTS idx_drivers_user_id ON drivers(user_id)',
        ],
      });
    }
    try {
      await db.prepare('DROP INDEX IF EXISTS idx_drivers_licence_unique').run();
    } catch {
      // Ignore
    }
    // If drivers rebuild was skipped by a D1 mock block (e.g. phase8), ensure tenant_id column exists as fallback
    const drvAfter = await getTableMeta(db, 'drivers');
    if (!drvAfter.colMap.has('tenant_id')) {
      try {
        await db.prepare('ALTER TABLE drivers ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1').run();
      } catch {
        // Ignore
      }
    }
  } catch (err) {
    console.warn('Drivers schema migration check warning:', err);
  }

  // 3. Rebuild vehicles: strict tenant_id (NO DEFAULT) + composite UNIQUE reg_number index
  let vehiclesStrictOk = false;
  try {
    const vehMeta = await getTableMeta(db, 'vehicles');
    const needsVehRebuild =
      !hasStrictTenantColumn(vehMeta) || /reg_number\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(vehMeta.sql);
    if (needsVehRebuild) {
      const tenantExpr = vehMeta.colMap.has('tenant_id') ? 'COALESCE(tenant_id, 1)' : '1';
      const createVehiclesSql = `CREATE TABLE vehicles (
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
      )`;
      const vehCol = (colName: string, fallback: string) =>
        vehMeta.colMap.has(colName) ? colName : fallback;
      const vehFuelExpr = vehMeta.colMap.has('fuel_type') ? "COALESCE(fuel_type, 'petrol')" : "'petrol'";
      const vehCondExpr = vehMeta.colMap.has('condition') ? "COALESCE(condition, 'Good')" : "'Good'";
      const vehKmExpr = vehMeta.colMap.has('last_known_mileage') ? 'COALESCE(last_known_mileage, 0)' : '0';
      const vehBranchExpr = vehMeta.colMap.has('branch') ? "COALESCE(branch, '')" : "''";
      const vehOwnerExpr = vehMeta.colMap.has('ownership_type')
        ? "COALESCE(ownership_type, 'COMPANY')"
        : "'COMPANY'";
      const vehDefleetedExpr = vehMeta.colMap.has('defleeted') ? 'COALESCE(defleeted, 0)' : '0';
      const vehActiveExpr = vehMeta.colMap.has('active') ? 'COALESCE(active, 1)' : '1';
      const vehCreatedExpr = vehMeta.colMap.has('created_at')
        ? "COALESCE(created_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        : "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

      await executeD1SafeRebuild(db, {
        backupName: 'vehicles_v6_backup',
        tableName: 'vehicles',
        createSql: createVehiclesSql,
        insertSql: `INSERT INTO vehicles (
            id, tenant_id, reg_number, vehicle_type, vehicle_class, make_model, colour, fuel_type,
            condition, last_known_mileage, last_closing_mileage, last_fuel_level,
            next_service_due_km, next_service_mileage, branch, ownership_type, defleeted, active, created_at
          )
          SELECT
            id, ${tenantExpr}, reg_number, vehicle_type, vehicle_class, make_model, ${vehCol('colour', 'NULL')}, ${vehFuelExpr},
            ${vehCondExpr}, ${vehKmExpr}, ${vehCol('last_closing_mileage', 'NULL')}, ${vehCol('last_fuel_level', 'NULL')},
            ${vehCol('next_service_due_km', 'NULL')}, ${vehCol('next_service_mileage', 'NULL')}, ${vehBranchExpr}, ${vehOwnerExpr}, ${vehDefleetedExpr}, ${vehActiveExpr}, ${vehCreatedExpr}
          FROM vehicles_v6_backup`,
        postSqlStatements: [
          'CREATE INDEX IF NOT EXISTS idx_vehicles_tenant ON vehicles(tenant_id)',
          'CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_active ON vehicles(tenant_id, active)',
          'CREATE INDEX IF NOT EXISTS idx_vehicles_active ON vehicles(active)',
          'CREATE INDEX IF NOT EXISTS idx_vehicles_condition ON vehicles(condition)',
        ],
      });
    }
    const vVerified = await getTableMeta(db, 'vehicles');
    vehiclesStrictOk =
      hasStrictTenantColumn(vVerified) && !/reg_number\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(vVerified.sql);
  } catch (err) {
    console.warn('Vehicles strict tenant migration warning:', err);
  }

  // 4. Rebuild checklists + checklist_items atomically so ON DELETE CASCADE never triggers during checklists rebuild
  let checklistsStrictOk = false;
  let checklistItemsStrictOk = false;
  try {
    const chkMeta = await getTableMeta(db, 'checklists');
    const itemsMeta = await getTableMeta(db, 'checklist_items');
    const needsChkRebuild =
      !hasStrictTenantColumn(chkMeta) ||
      chkMeta.cols.some((col) => (col.name === 'days' || col.name === 'return_date') && Number(col.notnull) === 1);
    const needsItemsRebuild = !hasStrictTenantColumn(itemsMeta);

    if (needsChkRebuild || needsItemsRebuild) {
      const chkTenantExpr = chkMeta.colMap.has('tenant_id') ? 'COALESCE(tenant_id, 1)' : '1';
      const itemTenantExpr = itemsMeta.colMap.has('tenant_id')
        ? 'COALESCE(ci.tenant_id, (SELECT c.tenant_id FROM checklists c WHERE c.id = ci.checklist_id), 1)'
        : 'COALESCE((SELECT c.tenant_id FROM checklists c WHERE c.id = ci.checklist_id), 1)';

      const createChecklistsSql = `CREATE TABLE checklists (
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
      )`;
      const createItemsSql = `CREATE TABLE checklist_items (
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
      )`;

      if (needsChkRebuild) {
        const statements = [
          db.prepare('PRAGMA defer_foreign_keys = ON'),
          db.prepare('DROP TABLE IF EXISTS checklist_items_v6_backup'),
          db.prepare('DROP TABLE IF EXISTS checklists_v6_backup'),
          db.prepare('CREATE TABLE checklists_v6_backup AS SELECT * FROM checklists'),
          db.prepare('CREATE TABLE checklist_items_v6_backup AS SELECT * FROM checklist_items'),
          db.prepare('DROP TABLE checklist_items'),
          db.prepare('DROP TABLE checklists'),
          db.prepare(createChecklistsSql),
          db.prepare(createItemsSql),
          db.prepare(
            `INSERT INTO checklists (
              id, tenant_id, trip_id, vehicle_id, status, hirer_type, hirer_name, representative, cell,
              car_model, vehicle_type, colour, reg_number, hire_date, days, return_date,
              mileage_out, mileage_out_diff_warning, previous_closing_mileage, mileage_in,
              next_service_mileage, datetime_in, fuel_type, fuel_out, fuel_in,
              sketch_json, sketch_png_data_url, signatures_json, declaration_text, differences_json,
              notes, created_by, returned_by, deleted_at, deleted_by, created_at, updated_at
            )
            SELECT
              id, ${chkTenantExpr}, trip_id, vehicle_id, status, hirer_type, hirer_name, representative, cell,
              car_model, vehicle_type, colour, reg_number, hire_date, days, return_date,
              mileage_out, mileage_out_diff_warning, previous_closing_mileage, mileage_in,
              next_service_mileage, datetime_in, fuel_type, fuel_out, fuel_in,
              sketch_json, sketch_png_data_url, signatures_json, declaration_text, differences_json,
              notes, created_by, returned_by, deleted_at, deleted_by, created_at, updated_at
            FROM checklists_v6_backup`
          ),
          db.prepare(
            `INSERT INTO checklist_items (
              id, tenant_id, checklist_id, template_id, custom_label, input_type, options_json,
              sort_order, value_out_json, value_in_json, note, photo_data_url
            )
            SELECT
              ci.id, ${itemTenantExpr}, ci.checklist_id, ci.template_id, ci.custom_label, ci.input_type, ci.options_json,
              ci.sort_order, ci.value_out_json, ci.value_in_json, ci.note, ci.photo_data_url
            FROM checklist_items_v6_backup ci`
          ),
          db.prepare('DROP TABLE checklist_items_v6_backup'),
          db.prepare('DROP TABLE checklists_v6_backup'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklists_tenant ON checklists(tenant_id)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklists_tenant_status ON checklists(tenant_id, status, deleted_at, id DESC)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklists_tenant_trip ON checklists(tenant_id, trip_id, deleted_at)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklists_status ON checklists(status, deleted_at)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklists_reg ON checklists(reg_number, hire_date)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklists_vehicle ON checklists(vehicle_id, created_at)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklists_trip ON checklists(trip_id)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant ON checklist_items(tenant_id)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant_parent ON checklist_items(tenant_id, checklist_id, sort_order, id)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items(checklist_id, sort_order)'),
          db.prepare('PRAGMA defer_foreign_keys = OFF'),
        ];

        if (typeof db.batch === 'function') {
          await db.batch(statements);
        } else {
          await db.exec(
            [
              'BEGIN IMMEDIATE;',
              'PRAGMA defer_foreign_keys = ON;',
              'DROP TABLE IF EXISTS checklist_items_v6_backup;',
              'DROP TABLE IF EXISTS checklists_v6_backup;',
              'CREATE TABLE checklists_v6_backup AS SELECT * FROM checklists;',
              'CREATE TABLE checklist_items_v6_backup AS SELECT * FROM checklist_items;',
              'DROP TABLE checklist_items;',
              'DROP TABLE checklists;',
              `${createChecklistsSql};`,
              `${createItemsSql};`,
              `INSERT INTO checklists (
                id, tenant_id, trip_id, vehicle_id, status, hirer_type, hirer_name, representative, cell,
                car_model, vehicle_type, colour, reg_number, hire_date, days, return_date,
                mileage_out, mileage_out_diff_warning, previous_closing_mileage, mileage_in,
                next_service_mileage, datetime_in, fuel_type, fuel_out, fuel_in,
                sketch_json, sketch_png_data_url, signatures_json, declaration_text, differences_json,
                notes, created_by, returned_by, deleted_at, deleted_by, created_at, updated_at
              )
              SELECT
                id, ${chkTenantExpr}, trip_id, vehicle_id, status, hirer_type, hirer_name, representative, cell,
                car_model, vehicle_type, colour, reg_number, hire_date, days, return_date,
                mileage_out, mileage_out_diff_warning, previous_closing_mileage, mileage_in,
                next_service_mileage, datetime_in, fuel_type, fuel_out, fuel_in,
                sketch_json, sketch_png_data_url, signatures_json, declaration_text, differences_json,
                notes, created_by, returned_by, deleted_at, deleted_by, created_at, updated_at
              FROM checklists_v6_backup;`,
              `INSERT INTO checklist_items (
                id, tenant_id, checklist_id, template_id, custom_label, input_type, options_json,
                sort_order, value_out_json, value_in_json, note, photo_data_url
              )
              SELECT
                ci.id, ${itemTenantExpr}, ci.checklist_id, ci.template_id, ci.custom_label, ci.input_type, ci.options_json,
                ci.sort_order, ci.value_out_json, ci.value_in_json, ci.note, ci.photo_data_url
              FROM checklist_items_v6_backup ci;`,
              'DROP TABLE checklist_items_v6_backup;',
              'DROP TABLE checklists_v6_backup;',
              'CREATE INDEX IF NOT EXISTS idx_checklists_tenant ON checklists(tenant_id);',
              'CREATE INDEX IF NOT EXISTS idx_checklists_tenant_status ON checklists(tenant_id, status, deleted_at, id DESC);',
              'CREATE INDEX IF NOT EXISTS idx_checklists_tenant_trip ON checklists(tenant_id, trip_id, deleted_at);',
              'CREATE INDEX IF NOT EXISTS idx_checklists_status ON checklists(status, deleted_at);',
              'CREATE INDEX IF NOT EXISTS idx_checklists_reg ON checklists(reg_number, hire_date);',
              'CREATE INDEX IF NOT EXISTS idx_checklists_vehicle ON checklists(vehicle_id, created_at);',
              'CREATE INDEX IF NOT EXISTS idx_checklists_trip ON checklists(trip_id);',
              'CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant ON checklist_items(tenant_id);',
              'CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant_parent ON checklist_items(tenant_id, checklist_id, sort_order, id);',
              'CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items(checklist_id, sort_order);',
              'COMMIT;',
            ].join('\n')
          );
        }
      } else if (needsItemsRebuild) {
        await executeD1SafeRebuild(db, {
          backupName: 'checklist_items_v6_backup',
          tableName: 'checklist_items',
          createSql: createItemsSql,
          insertSql: `INSERT INTO checklist_items (
              id, tenant_id, checklist_id, template_id, custom_label, input_type, options_json,
              sort_order, value_out_json, value_in_json, note, photo_data_url
            )
            SELECT
              ci.id, ${itemTenantExpr}, ci.checklist_id, ci.template_id, ci.custom_label, ci.input_type, ci.options_json,
              ci.sort_order, ci.value_out_json, ci.value_in_json, ci.note, ci.photo_data_url
            FROM checklist_items_v6_backup ci`,
          postSqlStatements: [
            'CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant ON checklist_items(tenant_id)',
            'CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant_parent ON checklist_items(tenant_id, checklist_id, sort_order, id)',
            'CREATE INDEX IF NOT EXISTS idx_checklist_items_parent ON checklist_items(checklist_id, sort_order)',
          ],
        });
      }
    }

    checklistsStrictOk = hasStrictTenantColumn(await getTableMeta(db, 'checklists'));
    checklistItemsStrictOk = hasStrictTenantColumn(await getTableMeta(db, 'checklist_items'));
  } catch (chkMigErr) {
    try {
      await db.prepare('DROP TABLE IF EXISTS checklist_items_v6_backup').run();
      await db.prepare('DROP TABLE IF EXISTS checklists_v6_backup').run();
    } catch {
      // Ignore cleanup
    }
    console.warn('Checklists strict tenant migration warning:', chkMigErr);
  }

  // 5. Rebuild trips: strict tenant_id (NO DEFAULT)
  let tripsStrictOk = false;
  try {
    const tripsMeta = await getTableMeta(db, 'trips');
    if (!hasStrictTenantColumn(tripsMeta)) {
      const tenantExpr = tripsMeta.colMap.has('tenant_id') ? 'COALESCE(tenant_id, 1)' : '1';
      await executeD1SafeRebuild(db, {
        backupName: 'trips_v6_backup',
        tableName: 'trips',
        createSql: `CREATE TABLE trips (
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
        )`,
        insertSql: `INSERT INTO trips (
            id, tenant_id, trip_type, vehicle_id, driver_id, status, client_name,
            destination, reason, days_hired, expected_return_date, checklist_id, created_at
          )
          SELECT
            id, ${tenantExpr}, trip_type, vehicle_id, driver_id, status, client_name,
            destination, reason, days_hired, expected_return_date, checklist_id, created_at
          FROM trips_v6_backup`,
        postSqlStatements: [
          'CREATE INDEX IF NOT EXISTS idx_trips_status ON trips(status)',
          'CREATE INDEX IF NOT EXISTS idx_trips_vehicle_status ON trips(vehicle_id, status)',
          'CREATE INDEX IF NOT EXISTS idx_trips_driver_status ON trips(driver_id, status)',
          'CREATE INDEX IF NOT EXISTS idx_trips_created_at ON trips(created_at)',
        ],
      });
    }
    tripsStrictOk = hasStrictTenantColumn(await getTableMeta(db, 'trips'));
  } catch (err) {
    console.warn('Trips strict tenant migration warning:', err);
  }

  // 6. Rebuild trip_out: add strict tenant_id (backfilled from parent trips) + indexes
  let tripOutStrictOk = false;
  try {
    const outMeta = await getTableMeta(db, 'trip_out');
    if (!hasStrictTenantColumn(outMeta)) {
      const tenantExpr = outMeta.colMap.has('tenant_id')
        ? 'COALESCE(o.tenant_id, (SELECT t.tenant_id FROM trips t WHERE t.id = o.trip_id), 1)'
        : 'COALESCE((SELECT t.tenant_id FROM trips t WHERE t.id = o.trip_id), 1)';
      await executeD1SafeRebuild(db, {
        backupName: 'trip_out_v6_backup',
        tableName: 'trip_out',
        createSql: `CREATE TABLE trip_out (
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
        )`,
        insertSql: `INSERT INTO trip_out (
            trip_id, tenant_id, out_at, device_time, received_at, mileage_out, fuel_out,
            opening_checklist_by, notes, dashboard_photo_out, dashboard_photo_out_at, flags, recorded_by
          )
          SELECT
            o.trip_id, ${tenantExpr}, o.out_at, o.device_time, o.received_at, o.mileage_out, o.fuel_out,
            o.opening_checklist_by, o.notes, o.dashboard_photo_out, o.dashboard_photo_out_at, o.flags, o.recorded_by
          FROM trip_out_v6_backup o`,
      });
    }
    tripOutStrictOk = hasStrictTenantColumn(await getTableMeta(db, 'trip_out'));
  } catch (err) {
    console.warn('trip_out strict tenant migration warning:', err);
  }

  // 7. Rebuild trip_in: add strict tenant_id (backfilled from parent trips) + indexes
  let tripInStrictOk = false;
  try {
    const inMeta = await getTableMeta(db, 'trip_in');
    if (!hasStrictTenantColumn(inMeta)) {
      const tenantExpr = inMeta.colMap.has('tenant_id')
        ? 'COALESCE(i.tenant_id, (SELECT t.tenant_id FROM trips t WHERE t.id = i.trip_id), 1)'
        : 'COALESCE((SELECT t.tenant_id FROM trips t WHERE t.id = i.trip_id), 1)';
      await executeD1SafeRebuild(db, {
        backupName: 'trip_in_v6_backup',
        tableName: 'trip_in',
        createSql: `CREATE TABLE trip_in (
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
        )`,
        insertSql: `INSERT INTO trip_in (
            trip_id, tenant_id, in_at, device_time, received_at, mileage_in, fuel_in,
            closing_checklist_by, notes, dashboard_photo_in, dashboard_photo_in_at,
            recorded_by, total_mileage, est_fuel_litres, gauge_fuel_litres, flags
          )
          SELECT
            i.trip_id, ${tenantExpr}, i.in_at, i.device_time, i.received_at, i.mileage_in, i.fuel_in,
            i.closing_checklist_by, i.notes, i.dashboard_photo_in, i.dashboard_photo_in_at,
            i.recorded_by, i.total_mileage, i.est_fuel_litres, i.gauge_fuel_litres, i.flags
          FROM trip_in_v6_backup i`,
      });
    }
    tripInStrictOk = hasStrictTenantColumn(await getTableMeta(db, 'trip_in'));
  } catch (err) {
    console.warn('trip_in strict tenant migration warning:', err);
  }

  // 8. Rebuild settings -> composite PK(tenant_id, key) with NO DEFAULT on tenant_id
  const settingsCompositeMigrated = await ensureSettingsCompositePrimaryKey(db);

  // 9. Rebuild checklist_item_templates -> UNIQUE(tenant_id, code) with NO DEFAULT on tenant_id
  let templatesTenantMigrated = false;
  try {
    const tplMeta = await getTableMeta(db, 'checklist_item_templates');
    const needsTplRebuild =
      !hasStrictTenantColumn(tplMeta) || /code\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tplMeta.sql);
    if (needsTplRebuild) {
      const tenantExpr = tplMeta.colMap.has('tenant_id') ? 'COALESCE(tenant_id, 1)' : '1';
      await executeD1SafeRebuild(db, {
        backupName: 'checklist_item_templates_v6_backup',
        tableName: 'checklist_item_templates',
        createSql: `CREATE TABLE checklist_item_templates (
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
        )`,
        insertSql: `INSERT INTO checklist_item_templates (
            id, tenant_id, code, label, category, input_type, options_json, sort_order, is_default, active, created_at
          )
          SELECT
            id, ${tenantExpr}, code, label, category, input_type, options_json, sort_order, is_default, active, created_at
          FROM checklist_item_templates_v6_backup`,
        postSqlStatements: [
          'CREATE INDEX IF NOT EXISTS idx_chk_tpl_active_order ON checklist_item_templates(active, sort_order)',
          'CREATE INDEX IF NOT EXISTS idx_checklist_item_templates_tenant ON checklist_item_templates(tenant_id)',
        ],
      });
    }
    const verifiedTpl = await getTableMeta(db, 'checklist_item_templates');
    templatesTenantMigrated =
      hasStrictTenantColumn(verifiedTpl) &&
      !/code\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(verifiedTpl.sql);
  } catch (err) {
    console.warn('Checklist templates strict migration warning:', err);
  }

  // 10. Rebuild remaining tenant-scoped operational tables to remove DEFAULT 1 and enforce CHECK(tenant_id >= 1)
  const remainingTableSpecs: Array<{
    name: string;
    cols: string[];
    createSql: string;
    postSql?: string[];
  }> = [
    {
      name: 'corrections',
      cols: ['id', 'tenant_id', 'target_table', 'target_id', 'field_changes', 'reason', 'corrected_by', 'created_at'],
      createSql: `CREATE TABLE corrections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
        target_table TEXT NOT NULL CHECK (target_table IN ('trips', 'trip_out', 'trip_in')),
        target_id INTEGER NOT NULL,
        field_changes TEXT NOT NULL,
        reason TEXT NOT NULL,
        corrected_by INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
      postSql: [
        'CREATE INDEX IF NOT EXISTS idx_corrections_target ON corrections(target_table, target_id)',
        'CREATE INDEX IF NOT EXISTS idx_corrections_tenant_target ON corrections(tenant_id, target_table, target_id)',
      ],
    },
    {
      name: 'audit_log',
      cols: ['id', 'tenant_id', 'ts', 'user_id', 'username', 'user_role', 'action', 'entity', 'entity_id', 'old_json', 'new_json', 'ip', 'user_agent', 'prev_hash', 'hash'],
      createSql: `CREATE TABLE audit_log (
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
      )`,
      postSql: [
        'CREATE INDEX IF NOT EXISTS idx_audit_log_ts ON audit_log(ts)',
        'CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(entity, entity_id)',
        'CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id)',
      ],
    },
    {
      name: 'notification_recipients',
      cols: ['id', 'tenant_id', 'user_id', 'channel', 'destination', 'active'],
      createSql: `CREATE TABLE notification_recipients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
        user_id INTEGER NOT NULL REFERENCES users(id),
        channel TEXT NOT NULL CHECK (channel IN ('IN_APP', 'EMAIL', 'WHATSAPP', 'PUSH')),
        destination TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
      )`,
      postSql: ['CREATE INDEX IF NOT EXISTS idx_notif_recipients_active ON notification_recipients(active, channel)'],
    },
    {
      name: 'notifications',
      cols: ['id', 'tenant_id', 'recipient_user_id', 'event_type', 'priority', 'title', 'body', 'trip_id', 'subhire_id', 'created_at', 'read_at'],
      createSql: `CREATE TABLE notifications (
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
      )`,
      postSql: ['CREATE INDEX IF NOT EXISTS idx_notifications_recipient ON notifications(recipient_user_id, read_at, created_at)'],
    },
    {
      name: 'vehicle_maintenance_logs',
      cols: ['id', 'tenant_id', 'vehicle_id', 'record_type', 'service_date', 'odometer_km', 'summary', 'details', 'workshop_name', 'cost', 'next_service_due_km', 'created_by', 'created_at'],
      createSql: `CREATE TABLE vehicle_maintenance_logs (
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
      )`,
      postSql: ['CREATE INDEX IF NOT EXISTS idx_maint_vehicle_date ON vehicle_maintenance_logs(vehicle_id, service_date)'],
    },
    {
      name: 'garage_visits',
      cols: ['id', 'tenant_id', 'vehicle_id', 'garage_id', 'visit_date', 'workshop_name', 'reason', 'odometer_km', 'estimated_cost', 'actual_cost', 'approval_status', 'visit_status', 'notes', 'requested_by', 'approved_by', 'approved_at', 'approval_notes', 'created_at'],
      createSql: `CREATE TABLE garage_visits (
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
      )`,
      postSql: ['CREATE INDEX IF NOT EXISTS idx_garage_vehicle ON garage_visits(vehicle_id, approval_status)'],
    },
    {
      name: 'parts_purchase_requests',
      cols: ['id', 'tenant_id', 'request_date', 'vehicle_id', 'parts_required', 'is_full_service_kit', 'date_required', 'estimated_amount', 'quotation_file', 'quotation_filename', 'status', 'admin_notes', 'requested_by', 'authorized_by', 'authorized_at', 'created_at'],
      createSql: `CREATE TABLE parts_purchase_requests (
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
      )`,
      postSql: ['CREATE INDEX IF NOT EXISTS idx_parts_vehicle_status ON parts_purchase_requests(vehicle_id, status)'],
    },
    {
      name: 'subhire_receipts',
      cols: ['id', 'tenant_id', 'vehicle_id', 'checklist_id', 'subhirer_name', 'representative', 'phone', 'address', 'received_mileage', 'fuel_level', 'opening_checklist_by', 'notes', 'dashboard_photo_in', 'dashboard_photo_in_at', 'status', 'received_at', 'device_time', 'release_mileage', 'release_fuel_level', 'closing_checklist_by', 'release_notes', 'dashboard_photo_out', 'dashboard_photo_out_at', 'released_at', 'released_by', 'release_device_time', 'created_by', 'created_at'],
      createSql: `CREATE TABLE subhire_receipts (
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
      )`,
      postSql: [
        'CREATE INDEX IF NOT EXISTS idx_subhires_vehicle ON subhire_receipts(vehicle_id, created_at)',
        'CREATE INDEX IF NOT EXISTS idx_subhires_checklist ON subhire_receipts(checklist_id)',
        'CREATE INDEX IF NOT EXISTS idx_subhires_status ON subhire_receipts(status, created_at)',
      ],
    },
  ];

  for (const spec of remainingTableSpecs) {
    try {
      const meta = await getTableMeta(db, spec.name);
      if (!hasStrictTenantColumn(meta)) {
        const selectExprs = spec.cols.map((col) => {
          if (col === 'tenant_id') {
            return meta.colMap.has('tenant_id') ? 'COALESCE(tenant_id, 1)' : '1';
          }
          return meta.colMap.has(col) ? col : 'NULL';
        });
        await executeD1SafeRebuild(db, {
          backupName: `${spec.name}_v6_backup`,
          tableName: spec.name,
          createSql: spec.createSql,
          insertSql: `INSERT INTO ${spec.name} (${spec.cols.join(', ')}) SELECT ${selectExprs.join(', ')} FROM ${spec.name}_v6_backup`,
          postSqlStatements: spec.postSql ?? [],
        });
      }
    } catch (err) {
      console.warn(`Strict rebuild check warning for ${spec.name}:`, err);
    }
  }

  // Upgrade existing Night Log & Announcements tables cleanly if running against a pre-Phase 21 database
  try {
    const nlMeta = await getTableMeta(db, 'vehicle_night_logs');
    const addedNightCols: Array<[string, string]> = [
      ['total_fleet', 'ALTER TABLE vehicle_night_logs ADD COLUMN total_fleet INTEGER NOT NULL DEFAULT 0 CHECK (total_fleet >= 0)'],
      ['vehicles_in_yard', 'ALTER TABLE vehicle_night_logs ADD COLUMN vehicles_in_yard INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_in_yard >= 0)'],
      ['vehicles_out_on_trip', 'ALTER TABLE vehicle_night_logs ADD COLUMN vehicles_out_on_trip INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_out_on_trip >= 0)'],
      ['vehicles_unlocked', 'ALTER TABLE vehicle_night_logs ADD COLUMN vehicles_unlocked INTEGER NOT NULL DEFAULT 0 CHECK (vehicles_unlocked >= 0)'],
    ];
    let backfilledNl = false;
    for (const [col, sql] of addedNightCols) {
      if (!nlMeta.colMap.has(col)) {
        await db.prepare(sql).run();
        backfilledNl = true;
      }
    }
    if (backfilledNl) {
      await db
        .prepare(
          `UPDATE vehicle_night_logs
           SET total_fleet = vehicle_count,
               vehicles_in_yard = vehicle_count
           WHERE total_fleet = 0 AND vehicles_in_yard = 0 AND vehicle_count > 0`
        )
        .run();
    }

    const annMeta = await getTableMeta(db, 'announcements');
    if (!annMeta.colMap.has('images_json')) {
      await db.prepare("ALTER TABLE announcements ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'").run();
    }
    if (!annMeta.colMap.has('tagged_user_ids_json')) {
      await db.prepare("ALTER TABLE announcements ADD COLUMN tagged_user_ids_json TEXT NOT NULL DEFAULT '[]'").run();
    }

    const repMeta = await getTableMeta(db, 'announcement_replies');
    if (!repMeta.colMap.has('tagged_user_ids_json')) {
      await db.prepare("ALTER TABLE announcement_replies ADD COLUMN tagged_user_ids_json TEXT NOT NULL DEFAULT '[]'").run();
    }

    const nleMeta = await getTableMeta(db, 'vehicle_night_log_entries');
    const doorsCol = nleMeta.colMap.get('doors_locked');
    const needsNleRebuild =
      !nleMeta.colMap.has('in_yard') ||
      !nleMeta.colMap.has('trip_status') ||
      !nleMeta.colMap.has('trip_id') ||
      Number(doorsCol?.notnull ?? 0) === 1;

    if (needsNleRebuild) {
      await db.prepare('DROP TRIGGER IF EXISTS trg_night_log_entries_tenant_match_insert').run();
      await db.prepare('DROP TRIGGER IF EXISTS trg_night_log_entries_tenant_match_update').run();

      const inYardExpr = nleMeta.colMap.has('in_yard') ? 'in_yard' : '1';
      const tripStatusExpr = nleMeta.colMap.has('trip_status') ? 'trip_status' : "'IN_YARD'";
      const tripIdExpr = nleMeta.colMap.has('trip_id') ? 'trip_id' : 'NULL';

      await executeD1SafeRebuild(db, {
        backupName: 'vehicle_night_log_entries_v8_backup',
        tableName: 'vehicle_night_log_entries',
        createSql: `CREATE TABLE vehicle_night_log_entries (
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
        )`,
        insertSql: `INSERT INTO vehicle_night_log_entries (
          id, tenant_id, night_log_id, vehicle_id, reg_number, make_model,
          in_yard, trip_status, trip_id,
          doors_locked, car_radio, spare_wheel,
          wheel_covers_all, wheel_covers_count,
          wheel_caps_all, wheel_caps_count, remarks
        ) SELECT
          id, tenant_id, night_log_id, vehicle_id, reg_number, make_model,
          ${inYardExpr}, ${tripStatusExpr}, ${tripIdExpr},
          doors_locked, car_radio, spare_wheel,
          wheel_covers_all, wheel_covers_count,
          wheel_caps_all, wheel_caps_count, remarks
        FROM vehicle_night_log_entries_v8_backup`,
        postSqlStatements: [
          'CREATE INDEX IF NOT EXISTS idx_night_log_entries_tenant ON vehicle_night_log_entries(tenant_id, night_log_id, id)',
          'CREATE INDEX IF NOT EXISTS idx_night_log_entries_vehicle ON vehicle_night_log_entries(tenant_id, vehicle_id)',
        ],
      });
    }

    const gvMeta = await getTableMeta(db, 'garage_visits');
    if (!gvMeta.colMap.has('garage_id')) {
      await db.prepare('ALTER TABLE garage_visits ADD COLUMN garage_id INTEGER REFERENCES external_garages(id)').run();
    }
  } catch (err) {
    console.warn('Phase 21/22 schema upgrade warning:', err);
  }

  // Ensure all single-column & composite tenant indexes exist across ALL tables
  const allTenantIndexes = [
    'CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_username ON users(tenant_id, LOWER(username))',
    'CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)',
    'CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(LOWER(username))',
    'CREATE INDEX IF NOT EXISTS idx_users_tenant_role_active ON users(tenant_id, role, active)',
    'CREATE INDEX IF NOT EXISTS idx_users_tenant_branch ON users(tenant_id, branch)',
    'CREATE INDEX IF NOT EXISTS idx_users_driver_id ON users(driver_id)',

    'CREATE INDEX IF NOT EXISTS idx_drivers_tenant ON drivers(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_drivers_tenant_active ON drivers(tenant_id, active)',
    'CREATE INDEX IF NOT EXISTS idx_drivers_active ON drivers(active)',
    'CREATE INDEX IF NOT EXISTS idx_drivers_licence_expiry ON drivers(licence_expiry)',
    'CREATE INDEX IF NOT EXISTS idx_drivers_user_id ON drivers(user_id)',
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_drivers_tenant_licence_unique ON drivers(tenant_id, UPPER(licence_number)) WHERE licence_number IS NOT NULL AND licence_number != '' AND licence_number NOT LIKE '__UNRECORDED__:%'",

    'CREATE INDEX IF NOT EXISTS idx_vehicles_tenant ON vehicles(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_active ON vehicles(tenant_id, active)',
    'CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_branch ON vehicles(tenant_id, branch)',
    'CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_ownership ON vehicles(tenant_id, ownership_type)',
    'CREATE INDEX IF NOT EXISTS idx_vehicles_tenant_defleeted ON vehicles(tenant_id, defleeted)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_vehicles_tenant_reg ON vehicles(tenant_id, UPPER(reg_number))',

    'CREATE INDEX IF NOT EXISTS idx_trips_tenant ON trips(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_trips_tenant_status ON trips(tenant_id, status, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_trips_tenant_type_status ON trips(tenant_id, trip_type, status)',
    'CREATE INDEX IF NOT EXISTS idx_trips_tenant_vehicle_status ON trips(tenant_id, vehicle_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_trips_tenant_driver_status ON trips(tenant_id, driver_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_trips_tenant_created_at ON trips(tenant_id, created_at)',
    'CREATE INDEX IF NOT EXISTS idx_trips_tenant_checklist ON trips(tenant_id, checklist_id)',

    'CREATE INDEX IF NOT EXISTS idx_trip_out_tenant ON trip_out(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_trip ON trip_out(tenant_id, trip_id)',
    'CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_out_at ON trip_out(tenant_id, out_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_recorded_by ON trip_out(tenant_id, recorded_by)',
    'CREATE INDEX IF NOT EXISTS idx_trip_out_tenant_photo_retention ON trip_out(tenant_id, dashboard_photo_out_at) WHERE dashboard_photo_out IS NOT NULL',

    'CREATE INDEX IF NOT EXISTS idx_trip_in_tenant ON trip_in(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_trip ON trip_in(tenant_id, trip_id)',
    'CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_in_at ON trip_in(tenant_id, in_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_recorded_by ON trip_in(tenant_id, recorded_by)',
    'CREATE INDEX IF NOT EXISTS idx_trip_in_tenant_photo_retention ON trip_in(tenant_id, dashboard_photo_in_at) WHERE dashboard_photo_in IS NOT NULL',

    'CREATE INDEX IF NOT EXISTS idx_corrections_tenant ON corrections(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_corrections_tenant_target ON corrections(tenant_id, target_table, target_id)',
    'CREATE INDEX IF NOT EXISTS idx_audit_log_tenant ON audit_log(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_notification_recipients_tenant ON notification_recipients(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_notifications_tenant ON notifications(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_notifications_tenant_inbox ON notifications(tenant_id, recipient_user_id, read_at, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_notifications_subhire ON notifications(tenant_id, event_type, subhire_id)',
    'CREATE INDEX IF NOT EXISTS idx_vehicle_maintenance_logs_tenant ON vehicle_maintenance_logs(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_external_garages_tenant ON external_garages(tenant_id, active, name)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_external_garages_tenant_name ON external_garages(tenant_id, LOWER(name))',
    'CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant ON garage_visits(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant_garage ON garage_visits(tenant_id, garage_id)',
    'CREATE INDEX IF NOT EXISTS idx_garage_visits_tenant_status ON garage_visits(tenant_id, approval_status, visit_status)',
    'CREATE INDEX IF NOT EXISTS idx_parts_purchase_requests_tenant ON parts_purchase_requests(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_parts_inventory_tenant ON parts_inventory(tenant_id, category, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_parts_inventory_vehicle ON parts_inventory(tenant_id, vehicle_id)',
    'CREATE INDEX IF NOT EXISTS idx_vpt_tenant_status ON vehicle_parts_tracking(tenant_id, status, due_odometer_km)',
    'CREATE INDEX IF NOT EXISTS idx_vpt_tenant_vehicle ON vehicle_parts_tracking(tenant_id, vehicle_id, status)',
    'CREATE INDEX IF NOT EXISTS idx_checklist_item_templates_tenant ON checklist_item_templates(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_checklists_tenant ON checklists(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_checklists_tenant_status ON checklists(tenant_id, status, deleted_at, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_checklists_tenant_trip ON checklists(tenant_id, trip_id, deleted_at)',
    'CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant ON checklist_items(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_checklist_items_tenant_parent ON checklist_items(tenant_id, checklist_id, sort_order, id)',
    'CREATE INDEX IF NOT EXISTS idx_subhires_tenant ON subhire_receipts(tenant_id)',
    'CREATE INDEX IF NOT EXISTS idx_subhires_tenant_status ON subhire_receipts(tenant_id, status, created_at)',
    'CREATE INDEX IF NOT EXISTS idx_night_logs_tenant_date ON vehicle_night_logs(tenant_id, log_date DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_night_logs_tenant_user ON vehicle_night_logs(tenant_id, submitted_by_user_id)',
    'CREATE INDEX IF NOT EXISTS idx_night_log_entries_tenant ON vehicle_night_log_entries(tenant_id, night_log_id, id)',
    'CREATE INDEX IF NOT EXISTS idx_night_log_entries_vehicle ON vehicle_night_log_entries(tenant_id, vehicle_id)',
    'CREATE INDEX IF NOT EXISTS idx_ob_shifts_tenant ON occurrence_book_shifts(tenant_id, status, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_ob_tenant_entry ON occurrence_book_entries(tenant_id, entry_number DESC)',
    'CREATE INDEX IF NOT EXISTS idx_ob_tenant_date ON occurrence_book_entries(tenant_id, occurred_date DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_ob_tenant_confirmed ON occurrence_book_entries(tenant_id, read_confirmed, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_ob_tenant_shift ON occurrence_book_entries(tenant_id, shift_id)',
    'CREATE INDEX IF NOT EXISTS idx_announcements_tenant_feed ON announcements(tenant_id, pinned DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS idx_announcement_replies_tenant_parent ON announcement_replies(tenant_id, announcement_id, id ASC)',
    'CREATE INDEX IF NOT EXISTS idx_announcement_reactions_tenant ON announcement_reactions(tenant_id, announcement_id, reaction)',
  ];
  try {
    await runStatementsChunked(db, allTenantIndexes, 25);
  } catch {
    for (const idxSql of allTenantIndexes) {
      try {
        await db.prepare(idxSql).run();
      } catch {
        // Ignore if table/column unavailable under legacy mock
      }
    }
  }

  // Ensure cross-table tenant consistency triggers are installed
  const consistencyTriggers = [
    `CREATE TRIGGER IF NOT EXISTS trg_trips_tenant_match_insert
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_trips_tenant_match_update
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_trip_out_tenant_match_insert
     BEFORE INSERT ON trip_out
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_out')
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_out')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_trip_out_tenant_match_update
     BEFORE UPDATE OF tenant_id, trip_id, recorded_by ON trip_out
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_out')
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_out')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_trip_in_tenant_match_insert
     BEFORE INSERT ON trip_in
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_in')
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_in')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_trip_in_tenant_match_update
     BEFORE UPDATE OF tenant_id, trip_id, recorded_by ON trip_in
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM trips WHERE id = NEW.trip_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant trip reference forbidden on trip_in')
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.recorded_by), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on trip_in')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_checklist_items_tenant_match_insert
     BEFORE INSERT ON checklist_items
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM checklists WHERE id = NEW.checklist_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant checklist reference forbidden on checklist_items')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_checklist_items_tenant_match_update
     BEFORE UPDATE OF tenant_id, checklist_id ON checklist_items
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM checklists WHERE id = NEW.checklist_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant checklist reference forbidden on checklist_items')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_night_logs_tenant_match_insert
     BEFORE INSERT ON vehicle_night_logs
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.submitted_by_user_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on vehicle_night_logs')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_night_log_entries_tenant_match_insert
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_night_log_entries_tenant_match_update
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_ob_shifts_tenant_match_insert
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_ob_shifts_tenant_match_update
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_ob_entries_tenant_match_insert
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_ob_entries_tenant_match_update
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_announcements_tenant_match_insert
     BEFORE INSERT ON announcements
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.created_by_user_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant author reference forbidden on announcements')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_announcement_replies_tenant_match_insert
     BEFORE INSERT ON announcement_replies
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM announcements WHERE id = NEW.announcement_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant announcement reference forbidden on announcement_replies')
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.user_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on announcement_replies')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_announcement_reactions_tenant_match_insert
     BEFORE INSERT ON announcement_reactions
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN COALESCE((SELECT tenant_id FROM announcements WHERE id = NEW.announcement_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant announcement reference forbidden on announcement_reactions')
         WHEN COALESCE((SELECT tenant_id FROM users WHERE id = NEW.user_id), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant user reference forbidden on announcement_reactions')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_external_garages_tenant_match_insert
     BEFORE INSERT ON external_garages
     FOR EACH ROW
     BEGIN
       SELECT CASE
         WHEN NEW.created_by IS NOT NULL
           AND COALESCE((SELECT tenant_id FROM users WHERE id = NEW.created_by), -1) != NEW.tenant_id
           THEN RAISE(ABORT, 'Cross-tenant creator reference forbidden on external_garages')
       END;
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_parts_inventory_tenant_match_insert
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
     END`,
    `CREATE TRIGGER IF NOT EXISTS trg_vpt_tenant_match_insert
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
     END`,
  ];
  for (const trgSql of consistencyTriggers) {
    try {
      await db.prepare(trgSql).run();
    } catch {
      // Ignore if target table unavailable under partial legacy mock
    }
  }

  // Ensure all default settings keys exist for tenant 1
  await seedTenantDefaultSettings(db, 1);

  // Seed default 25 paper slip checklist item templates for tenant 1
  await seedDefaultChecklistTemplates(db, 1);

  // Ensure at least one user exists; seed initial Admin from env on tenant 1
  const countRow = await db.prepare('SELECT COUNT(*) as cnt FROM users').first<{ cnt: number }>();
  if ((countRow?.cnt ?? 0) === 0) {
    const username = (env.INITIAL_ADMIN_USERNAME || 'admin').trim().toLowerCase();
    const initialPin = env.INITIAL_ADMIN_PIN || '1234';
    const fullName = env.INITIAL_ADMIN_NAME || 'Fleet Administrator';
    const pinHash = await hashPin(initialPin);

    const res = await db
      .prepare(
        `INSERT INTO users (tenant_id, username, full_name, role, pin_hash, active, must_change_pin)
         VALUES (1, ?, ?, 'ADMIN', ?, 1, 1)`
      )
      .bind(username, fullName, pinHash)
      .run();

    await db
      .prepare(
        `INSERT INTO notification_recipients (tenant_id, user_id, channel, destination, active)
         VALUES (1, ?, 'IN_APP', '', 1)`
      )
      .bind(res.meta.last_row_id)
      .run();

    await recordAudit(db, {
      tenantId: 1,
      userId: res.meta.last_row_id,
      username,
      userRole: 'SYSTEM',
      action: 'SYSTEM_SEED_ADMIN',
      entity: 'users',
      entityId: res.meta.last_row_id,
      newValue: { username, full_name: fullName, role: 'ADMIN', must_change_pin: true },
    });
  }

      if (
        usersStrictOk &&
        settingsCompositeMigrated &&
        vehiclesStrictOk &&
        templatesTenantMigrated &&
        tripsStrictOk &&
        tripOutStrictOk &&
        tripInStrictOk &&
        checklistsStrictOk &&
        checklistItemsStrictOk
      ) {
        try {
          await db
            .prepare(
              `INSERT INTO settings (tenant_id, key, value) VALUES (1, '__schema_version', ?)
               ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value`
            )
            .bind(CURRENT_SCHEMA_VERSION)
            .run();
        } catch {
          // Non-fatal
        }
        seedChecked = true;
      }
    } finally {
      seedInFlight = null;
    }
  })();

  await seedInFlight;
}

export async function ensureSettingsCompositePrimaryKey(db: D1DatabaseLike): Promise<boolean> {
  try {
    const meta = await getTableMeta(db, 'settings');
    const keyCol = meta.colMap.get('key');
    const tenantCol = meta.colMap.get('tenant_id');
    const alreadyComposite = Boolean(
      keyCol &&
        Number(keyCol.pk) > 0 &&
        tenantCol &&
        Number(tenantCol.pk) > 0 &&
        hasStrictTenantColumn(meta)
    );
    if (alreadyComposite) return true;

    const tenantExpr = tenantCol ? 'COALESCE(tenant_id, 1)' : '1';
    await executeD1SafeRebuild(db, {
      backupName: 'settings_v6_backup',
      tableName: 'settings',
      createSql: `CREATE TABLE settings (
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (tenant_id, key)
      )`,
      insertSql: `INSERT OR IGNORE INTO settings (tenant_id, key, value)
                  SELECT ${tenantExpr}, key, value FROM settings_v6_backup`,
    });

    const verified = await getTableMeta(db, 'settings');
    const vKey = verified.colMap.get('key');
    const vTenant = verified.colMap.get('tenant_id');
    return Boolean(
      vKey && Number(vKey.pk) > 0 && vTenant && Number(vTenant.pk) > 0 && hasStrictTenantColumn(verified)
    );
  } catch (err) {
    console.warn('Settings composite PK migration warning:', err);
    return false;
  }
}

export async function seedTenantDefaultSettings(
  db: D1DatabaseLike,
  tenantId: number,
  companyNameOverride?: string
): Promise<void> {
  await ensureSettingsCompositePrimaryKey(db);
  for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
    const val = key === 'company_name' && companyNameOverride ? companyNameOverride : defaultValue;
    await db
      .prepare('INSERT OR IGNORE INTO settings (tenant_id, key, value) VALUES (?, ?, ?)')
      .bind(tenantId, key, val)
      .run();
  }
}

export interface DemoSeedCounts {
  vehiclesAdded: number;
  driversAdded: number;
  tripsAdded: number;
}

export async function seedPreviewDemoData(
  db: D1DatabaseLike,
  actorId: number | null = null,
  tenantId = 1
): Promise<DemoSeedCounts> {
  const vehicles = [
    { reg: 'AFX 1024', type: 'Sedan', make: 'Toyota Corolla Quest', cond: 'Very Good', km: 42310 },
    { reg: 'AFX 1025', type: 'Hatchback', make: 'Honda Fit Hybrid', cond: 'Good', km: 68190 },
    { reg: 'AFY 2210', type: 'Mini SUV', make: 'Suzuki Vitara Brezza', cond: 'Very Good', km: 28400 },
    { reg: 'AFZ 3340', type: 'Double Cab', make: 'Toyota Hilux GD-6 4x4', cond: 'Good', km: 94120 },
    { reg: 'AGA 4102', type: 'Double Cab', make: 'Ford Ranger Wildtrak', cond: 'Needs Little Attention', km: 112500 },
    { reg: 'AGB 5518', type: 'SUV', make: 'Toyota Fortuner 2.8', cond: 'Very Good', km: 51200 },
    { reg: 'AGC 6091', type: 'Executive Sedan', make: 'Mercedes-Benz C200', cond: 'Good', km: 63900 },
    { reg: 'AGD 7712', type: 'Quantum', make: 'Toyota Quantum 14-Seater', cond: 'Good', km: 148300 },
    { reg: 'AGE 8804', type: 'Truck', make: 'Isuzu NPR 4-Ton', cond: 'Bad Condition', km: 210450 },
    { reg: 'AGF 9001', type: 'Sedan', make: 'Nissan Almera', cond: 'Grounded', km: 135800 },
  ];

  let vehiclesAdded = 0;
  for (const v of vehicles) {
    const vClass = VEHICLE_TYPE_TO_CLASS[v.type];
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO vehicles (tenant_id, reg_number, vehicle_type, vehicle_class, make_model, condition, last_known_mileage, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
      )
      .bind(tenantId, v.reg, v.type, vClass, v.make, v.cond, v.km)
      .run();
    vehiclesAdded += res.meta.changes ?? 0;
  }

  const now = new Date();
  const plusDays = (days: number) =>
    new Date(now.getTime() + days * 86_400_000).toISOString().slice(0, 10);

  const drivers = [
    { name: 'Tendai Moyo', lic: 'ZW-884120', phone: '+263 77 234 5510', addr: '12 Fife Ave, Harare', exp: plusDays(320) },
    { name: 'Tatenda Ncube', lic: 'ZW-773190', phone: '+263 71 845 9012', addr: '45 Lobengula St, Bulawayo', exp: plusDays(18) },
    { name: 'Farai Chikwanda', lic: 'ZW-662019', phone: '+263 77 901 3344', addr: '8 Borrowdale Rd, Harare', exp: plusDays(540) },
    { name: 'Rumbidzai Gumbo', lic: 'ZW-559812', phone: '+263 78 412 8821', addr: '29 Josiah Tongogara, Harare', exp: plusDays(-5) },
    { name: 'Kudakwashe Sibanda', lic: 'ZW-441209', phone: '+263 77 512 1190', addr: '101 Churchill Ave, Harare', exp: plusDays(190) },
    { name: 'Blessing Ndlovu', lic: 'ZW-330918', phone: '+263 71 399 4401', addr: '19 Leopold Takawira, Harare', exp: plusDays(25) },
    { name: 'Nyasha Mutasa', lic: 'ZW-229104', phone: '+263 77 620 7788', addr: '53 Samora Machel Ave, Harare', exp: plusDays(410) },
    { name: 'Tafadzwa Dube', lic: 'ZW-118403', phone: '+263 78 730 9955', addr: '7 Enterprise Rd, Harare', exp: null },
  ];

  let driversAdded = 0;
  for (const d of drivers) {
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO drivers (tenant_id, full_name, licence_number, phone, address, licence_expiry, active, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .bind(tenantId, d.name, d.lic, d.phone, d.addr, d.exp, actorId)
      .run();
    driversAdded += res.meta.changes ?? 0;
  }

  // Seed 2 realistic sample trips only if there are no trips yet in this tenant
  let tripsAdded = 0;
  const tripCountRow = await db
    .prepare('SELECT COUNT(*) as cnt FROM trips WHERE tenant_id = ?')
    .bind(tenantId)
    .first<{ cnt: number }>();
  if ((tripCountRow?.cnt ?? 0) === 0) {
    let recorderId = actorId;
    if (!recorderId) {
      const adminRow = await db
        .prepare('SELECT id FROM users WHERE tenant_id = ? AND active = 1 ORDER BY id ASC LIMIT 1')
        .bind(tenantId)
        .first<{ id: number }>();
      recorderId = adminRow?.id ?? null;
    }

    const sedan = await db
      .prepare("SELECT id, last_known_mileage FROM vehicles WHERE tenant_id = ? AND reg_number = 'AFX 1024'")
      .bind(tenantId)
      .first<{ id: number; last_known_mileage: number }>();
    const hilux = await db
      .prepare("SELECT id, last_known_mileage FROM vehicles WHERE tenant_id = ? AND reg_number = 'AFZ 3340'")
      .bind(tenantId)
      .first<{ id: number; last_known_mileage: number }>();
    const driver1 = await db
      .prepare("SELECT id FROM drivers WHERE tenant_id = ? AND licence_number = 'ZW-884120'")
      .bind(tenantId)
      .first<{ id: number }>();
    const driver2 = await db
      .prepare("SELECT id FROM drivers WHERE tenant_id = ? AND licence_number = 'ZW-662019'")
      .bind(tenantId)
      .first<{ id: number }>();

    if (recorderId && sedan && driver1) {
      const outTime = new Date(now.getTime() - 26 * 3_600_000).toISOString();
      const inTime = new Date(now.getTime() - 4 * 3_600_000).toISOString();
      const startKm = Math.max(0, Number(sedan.last_known_mileage) - 180);
      const endKm = Number(sedan.last_known_mileage);

      const t1 = await db
        .prepare(
          `INSERT INTO trips (tenant_id, trip_type, vehicle_id, driver_id, status, client_name, created_at)
           VALUES (?, 'HIRE', ?, ?, 'CLOSED', 'Harare Logistics Pvt', ?)`
        )
        .bind(tenantId, sedan.id, driver1.id, outTime)
        .run();

      await db
        .prepare(
          `INSERT INTO trip_out (trip_id, tenant_id, out_at, device_time, received_at, mileage_out, fuel_out, opening_checklist_by, notes, flags, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, '3/4', 'Yard Supervisor', 'Client corporate day hire — spare wheel & jack verified', '[]', ?)`
        )
        .bind(t1.meta.last_row_id, tenantId, outTime, outTime, outTime, startKm, recorderId)
        .run();

      await db
        .prepare(
          `INSERT INTO trip_in (trip_id, tenant_id, in_at, device_time, received_at, mileage_in, fuel_in, closing_checklist_by, notes, recorded_by, total_mileage, est_fuel_litres, gauge_fuel_litres, flags)
           VALUES (?, ?, ?, ?, ?, ?, '1/2', 'Yard Supervisor', 'Returned clean with no body damage', ?, 180, 18.0, 15.0, '[]')`
        )
        .bind(t1.meta.last_row_id, tenantId, inTime, inTime, inTime, endKm, recorderId)
        .run();

      tripsAdded += 1;
    }

    if (recorderId && hilux && driver2) {
      const outTime = new Date(now.getTime() - 2 * 3_600_000).toISOString();
      const t2 = await db
        .prepare(
          `INSERT INTO trips (tenant_id, trip_type, vehicle_id, driver_id, status, destination, reason, created_at)
           VALUES (?, 'ERRAND', ?, ?, 'OPEN', 'CBD Licensing Office', 'ZINARA & vehicle fitness disc renewal', ?)`
        )
        .bind(tenantId, hilux.id, driver2.id, outTime)
        .run();

      await db
        .prepare(
          `INSERT INTO trip_out (trip_id, tenant_id, out_at, device_time, received_at, mileage_out, fuel_out, opening_checklist_by, notes, flags, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, '1/2+', 'Yard Supervisor', 'Sample open trip ready for testing Return Errand flow', '[]', ?)`
        )
        .bind(t2.meta.last_row_id, tenantId, outTime, outTime, outTime, Number(hilux.last_known_mileage), recorderId)
        .run();

      tripsAdded += 1;
    }
  }

  return { vehiclesAdded, driversAdded, tripsAdded };
}

const DEFAULT_CHECKLIST_TEMPLATES: ReadonlyArray<{
  code: string;
  label: string;
  category: string;
  input_type: string;
  options: string[];
  sort_order: number;
}> = [
  { code: 'spare_wheel', label: 'Spare Wheel', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 1 },
  { code: 'jack', label: 'Jack', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 2 },
  { code: 'wheel_spanner', label: 'Wheel Spanner', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 3 },
  { code: 'lock_nut', label: 'Lock Nut / Wheel Key', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 4 },
  { code: 'emergency_triangle', label: 'Emergency Triangle', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 5 },
  { code: 'fire_extinguisher', label: 'Fire Extinguisher', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 6 },
  { code: 'reflector_vest', label: 'Reflector Vest', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 7 },
  { code: 'first_aid_kit', label: 'First Aid Kit', category: 'Tools & Safety', input_type: 'tick_cross', options: [], sort_order: 8 },
  { code: 'headlights', label: 'Headlights', category: 'Lights & Electrical', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 9 },
  { code: 'indicators_hazards', label: 'Indicators & Hazard Lights', category: 'Lights & Electrical', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 10 },
  { code: 'brake_reverse_lights', label: 'Brake & Reverse Lights', category: 'Lights & Electrical', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 11 },
  { code: 'air_conditioning', label: 'Air Conditioning', category: 'Cabin & Controls', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 12 },
  { code: 'radio_bluetooth', label: 'Radio / Bluetooth', category: 'Cabin & Controls', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 13 },
  { code: 'wipers_washer', label: 'Wipers & Washer', category: 'Cabin & Controls', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 14 },
  { code: 'horn', label: 'Horn', category: 'Cabin & Controls', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 15 },
  { code: 'seatbelts', label: 'Seatbelts', category: 'Cabin & Controls', input_type: 'status_pair', options: ['Working', 'Faulty'], sort_order: 16 },
  { code: 'spare_key', label: 'Spare Key Provided', category: 'Keys & Docs', input_type: 'yes_no', options: ['Yes', 'No'], sort_order: 17 },
  { code: 'body_interior_condition', label: 'Vehicle Condition Inside & Outside', category: 'General Condition', input_type: 'text', options: [], sort_order: 18 },
  { code: 'fuel_tank_cap', label: 'Fuel Tank Cap', category: 'Exterior', input_type: 'available_na', options: ['Available', 'N/A'], sort_order: 19 },
  { code: 'floor_mats', label: 'Floor Mats', category: 'Interior', input_type: 'numbers', options: ['Rubber Mats', 'Carpet Mats'], sort_order: 20 },
  { code: 'wheel_caps_rims', label: 'Wheel Caps / Alloy Rims', category: 'Wheels & Tyres', input_type: 'text_checkbox', options: ['All 4 Intact', 'Scuffed', 'Missing Cap'], sort_order: 21 },
  { code: 'tyres_condition', label: 'Tyres Condition', category: 'Wheels & Tyres', input_type: 'multi_check', options: ['Good Tread', 'Worn', 'Spare Good', 'Pressure OK'], sort_order: 22 },
  { code: 'windscreen_mirrors', label: 'Windscreen & Mirrors', category: 'Exterior', input_type: 'multi_check', options: ['Clean / No Cracks', 'Chipped', 'Cracked', 'Mirrors OK'], sort_order: 23 },
  { code: 'licences_discs', label: 'Vehicle Licences & Discs', category: 'Keys & Docs', input_type: 'expiry_checks', options: ['ZINARA Disc', 'ZBC Radio Licence', 'Insurance Disc'], sort_order: 24 },
  { code: 'service_book_manual', label: 'Service Book & Owner Manual', category: 'Keys & Docs', input_type: 'available_na', options: ['Available', 'N/A'], sort_order: 25 },
];

export async function seedDefaultChecklistTemplates(
  db: D1DatabaseLike,
  tenantId = 1
): Promise<void> {
  if (typeof db.batch === 'function') {
    const stmts = DEFAULT_CHECKLIST_TEMPLATES.map((tpl) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO checklist_item_templates (tenant_id, code, label, category, input_type, options_json, sort_order, is_default, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`
        )
        .bind(
          tenantId,
          tpl.code,
          tpl.label,
          tpl.category,
          tpl.input_type,
          JSON.stringify(tpl.options),
          tpl.sort_order
        )
    );
    await db.batch(stmts);
    return;
  }
  for (const tpl of DEFAULT_CHECKLIST_TEMPLATES) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO checklist_item_templates (tenant_id, code, label, category, input_type, options_json, sort_order, is_default, active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`
      )
      .bind(
        tenantId,
        tpl.code,
        tpl.label,
        tpl.category,
        tpl.input_type,
        JSON.stringify(tpl.options),
        tpl.sort_order
      )
      .run();
  }
}

export function resetSeedCacheForTests(): void {
  seedChecked = false;
  seedInFlight = null;
}
