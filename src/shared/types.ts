export type Role = 'DRIVER' | 'SUPERVISOR' | 'FLEET_MANAGER' | 'ADMIN';

export const ROLES: readonly Role[] = [
  'DRIVER',
  'SUPERVISOR',
  'FLEET_MANAGER',
  'ADMIN',
] as const;

export const ROLE_LABELS: Record<Role, string> = {
  DRIVER: 'Driver',
  SUPERVISOR: 'Supervisor (Loss Control)',
  FLEET_MANAGER: 'Fleet Manager / Supervisor',
  ADMIN: 'Admin',
};

export const FUEL_LEVELS = [
  'Full',
  'Full-',
  '3/4+',
  '3/4',
  '3/4-',
  '1/2+',
  '1/2',
  '1/2-',
  '1/4+',
  '1/4',
  '1/4-',
  'Empty+',
  'Empty',
] as const;

export type FuelLevel = (typeof FUEL_LEVELS)[number];

export const FUEL_FRACTIONS: Record<FuelLevel, number> = {
  Full: 1.0,
  'Full-': 0.94,
  '3/4+': 0.83,
  '3/4': 0.75,
  '3/4-': 0.67,
  '1/2+': 0.58,
  '1/2': 0.5,
  '1/2-': 0.42,
  '1/4+': 0.33,
  '1/4': 0.25,
  '1/4-': 0.17,
  'Empty+': 0.08,
  Empty: 0.0,
};

export type VehicleClass = 'ECONOMY' | 'HEAVY';

export const VEHICLE_TYPE_TO_CLASS: Record<string, VehicleClass> = {
  Hatchback: 'ECONOMY',
  Sedan: 'ECONOMY',
  'Mini SUV': 'ECONOMY',
  SUV: 'HEAVY',
  'Single Cab': 'HEAVY',
  'Double Cab': 'HEAVY',
  Kombi: 'HEAVY',
  'Mini-Bus': 'HEAVY',
  Quantum: 'HEAVY',
  Van: 'HEAVY',
  Bus: 'HEAVY',
  Truck: 'HEAVY',
  'Executive Sedan': 'HEAVY',
};

export const VEHICLE_TYPES = Object.keys(VEHICLE_TYPE_TO_CLASS);

export const VEHICLE_TYPE_SORT_ORDER: Record<string, number> = {
  hatchback: 1,
  sedan: 2,
  'mini suv': 3,
  'mini-suv': 3,
  suv: 4,
  'single cab': 5,
  'double cab': 6,
  kombi: 7,
  'mini-bus': 7,
  'mini bus': 7,
  quantum: 7,
  van: 7,
  bus: 8,
  truck: 9,
  'executive sedan': 10,
};

export function getVehicleTypeSortRank(vehicleType: string | null | undefined): number {
  const norm = String(vehicleType ?? '').trim().toLowerCase();
  return VEHICLE_TYPE_SORT_ORDER[norm] ?? 99;
}

export function compareVehiclesByDefaultOrder(
  a: Pick<Vehicle, 'active' | 'vehicle_type' | 'reg_number'>,
  b: Pick<Vehicle, 'active' | 'vehicle_type' | 'reg_number'>
): number {
  if (a.active !== b.active) return a.active ? -1 : 1;
  const rankDiff =
    getVehicleTypeSortRank(a.vehicle_type) - getVehicleTypeSortRank(b.vehicle_type);
  if (rankDiff !== 0) return rankDiff;
  const typeDiff = a.vehicle_type.localeCompare(b.vehicle_type, undefined, { sensitivity: 'base' });
  if (typeDiff !== 0) return typeDiff;
  return a.reg_number.localeCompare(b.reg_number, undefined, { sensitivity: 'base' });
}

export const VEHICLE_CONDITIONS = [
  'Very Good',
  'Good',
  'Needs Little Attention',
  'Bad Condition',
  'Accident',
  'Grounded',
] as const;

export type VehicleCondition = (typeof VEHICLE_CONDITIONS)[number];

export interface UserPublic {
  id: number;
  tenant_id?: number;
  username: string;
  full_name: string;
  role: Role;
  branch?: string;
  active: boolean;
  must_change_pin: boolean;
  driver_id?: number | null;
  created_at: string;
}

export interface AuditLogEntry {
  id: number;
  ts: string;
  user_id: number | null;
  username: string;
  user_role: string;
  action: string;
  entity: string;
  entity_id: string;
  old_json: string | null;
  new_json: string | null;
  ip: string;
  user_agent: string;
  prev_hash: string;
  hash: string;
}

export interface AuditVerifyResult {
  ok: boolean;
  totalRows: number;
  checkedAt: string;
  brokenRowId?: number;
  reason?: string;
}

export interface AppSettings {
  company_name: string;
  company_logo: string;
  contact_numbers: string;
  company_address: string;
  economy_tank_litres: string;
  economy_km_per_litre: string;
  heavy_tank_litres: string;
  heavy_km_per_litre: string;
  fuel_mismatch_threshold_pct: string;
  overdue_hire_hours: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  company_name: 'Fleet Secure Rentals',
  company_logo: '',
  contact_numbers: '+263 242 000 000',
  company_address: 'Harare, Zimbabwe',
  economy_tank_litres: '60',
  economy_km_per_litre: '10',
  heavy_tank_litres: '80',
  heavy_km_per_litre: '8',
  fuel_mismatch_threshold_pct: '25',
  overdue_hire_hours: '24',
};

export type DerivedStatus = 'Available' | 'Out on Hire' | 'Out on Errand';

export type LicenceStatus = 'NONE' | 'OK' | 'EXPIRING_SOON' | 'EXPIRED';

export type VehicleFuelType = 'diesel' | 'petrol' | 'ev';

export const VEHICLE_FUEL_TYPES: readonly { value: VehicleFuelType; label: string }[] = [
  { value: 'petrol', label: 'Petrol' },
  { value: 'diesel', label: 'Diesel' },
  { value: 'ev', label: 'Electric (EV)' },
] as const;

export type VehicleOwnershipType = 'COMPANY' | 'SUBHIRED';

export interface Vehicle {
  id: number;
  reg_number: string;
  vehicle_type: string;
  vehicle_class: VehicleClass;
  make_model: string;
  colour?: string | null;
  fuel_type?: VehicleFuelType;
  condition: VehicleCondition;
  last_known_mileage: number;
  last_closing_mileage?: number | null;
  last_fuel_level?: FuelLevel | null;
  next_service_due_km?: number | null;
  next_service_mileage?: number | null;
  branch?: string;
  ownership_type?: VehicleOwnershipType;
  defleeted?: boolean;
  in_garage?: boolean;
  active: boolean;
  created_at: string;
  derived_status: DerivedStatus;
  open_trip_id: number | null;
  trip_count?: number;
  total_trip_mileage?: number;
}

export interface BranchVehicleStats {
  branch: string;
  total_vehicles: number;
  available_now: number;
  out_on_hire: number;
  out_on_errands: number;
  in_garages: number;
  accident_involved: number;
  defleeted: number;
  subhired_count: number;
  company_owned_count: number;
}

export interface GlobalVehicleStats {
  total_vehicles: number;
  available_now: number;
  out_on_hire: number;
  out_on_errands: number;
  in_garages: number;
  accident_involved: number;
  defleeted: number;
  subhired_count: number;
  company_owned_count: number;
  by_branch: BranchVehicleStats[];
}

export interface VehicleDirectoryStatsResponse {
  user_branch: string;
  selected_branch: string;
  branches: string[];
  branch_view: BranchVehicleStats;
  global_view: GlobalVehicleStats;
}

export const DRIVER_LICENCE_CODES = [
  'Code A, A1/Class 3',
  'Code B, BE/Class 4',
  'Code C,CE/Class 2',
  'Code D, DE/Class 1',
] as const;

export type DriverLicenceCode = (typeof DRIVER_LICENCE_CODES)[number];

export interface Driver {
  id: number;
  full_name: string;
  licence_number: string | null;
  licence_code?: string | null;
  phone: string;
  address: string;
  licence_expiry: string | null;
  licence_document?: string | null;
  has_licence_document?: boolean;
  ddc_number: string | null;
  ddc_document?: string | null;
  has_ddc_document?: boolean;
  retest_cert_number: string | null;
  retest_document?: string | null;
  has_retest_document?: boolean;
  medical_cert_number: string | null;
  medical_document?: string | null;
  has_medical_document?: boolean;
  missing_documents?: string[];
  active: boolean;
  created_at: string;
  created_by: number | null;
  linked_user_id?: number | null;
  linked_username?: string | null;
  has_pending_temp_credentials?: boolean;
  derived_status: DerivedStatus;
  open_trip_id: number | null;
  licence_status: LicenceStatus;
  days_to_expiry: number | null;
}

export interface DriverTempCredentials {
  driver_id: number;
  full_name: string;
  username: string;
  temp_pin: string;
}

export type TripType = 'HIRE' | 'ERRAND';
export type TripStatus = 'OPEN' | 'CLOSED';

export interface TripFlag {
  code: 'UNRECORDED_GAP' | 'FUEL_MISMATCH' | 'OVERDUE' | 'OFFLINE_DELAY' | 'LICENCE_EXPIRING';
  severity: 'WARN' | 'HIGH';
  message: string;
  meta?: Record<string, unknown>;
}

export interface TripOutRecord {
  trip_id: number;
  out_at: string;
  device_time: string | null;
  received_at: string;
  mileage_out: number;
  fuel_out: FuelLevel;
  opening_checklist_by: string;
  notes: string;
  dashboard_photo_out?: string | null;
  dashboard_photo_out_at?: string | null;
  flags: TripFlag[];
  recorded_by: number;
  recorded_by_name?: string;
}

export interface TripInRecord {
  trip_id: number;
  in_at: string;
  device_time: string | null;
  received_at: string;
  mileage_in: number;
  fuel_in: FuelLevel;
  closing_checklist_by: string;
  notes: string;
  dashboard_photo_in?: string | null;
  dashboard_photo_in_at?: string | null;
  recorded_by: number;
  recorded_by_name?: string;
  total_mileage: number;
  est_fuel_litres: number;
  gauge_fuel_litres: number;
  flags: TripFlag[];
}

export interface TripCorrection {
  id: number;
  target_table: 'trips' | 'trip_out' | 'trip_in';
  target_id: number;
  field_changes: Record<string, unknown>;
  reason: string;
  corrected_by: number;
  corrected_by_name?: string;
  created_at: string;
}

export interface TripSummary {
  id: number;
  trip_type: TripType;
  vehicle_id: number;
  driver_id: number;
  status: TripStatus;
  client_name: string | null;
  destination: string | null;
  reason: string | null;
  days_hired: number | null;
  expected_return_date: string | null;
  is_return_due?: boolean;
  is_return_overdue?: boolean;
  created_at: string;
  reg_number: string;
  make_model: string;
  vehicle_type: string;
  vehicle_class: VehicleClass;
  driver_name: string;
  driver_phone: string;
  out_at: string;
  mileage_out: number;
  fuel_out: FuelLevel;
  in_at: string | null;
  mileage_in: number | null;
  fuel_in: FuelLevel | null;
  total_mileage: number | null;
  est_fuel_litres: number | null;
  gauge_fuel_litres: number | null;
  flags: TripFlag[];
  correction_count: number;
  is_overdue: boolean;
  has_dashboard_photo_out?: boolean;
  has_dashboard_photo_in?: boolean;
  checklist_id?: number | null;
  checklist_status?: ChecklistStatus | null;
  checklist_hirer_type?: ChecklistHirerType | null;
  checklist_hirer_name?: string | null;
}

export interface NewDriverInput {
  full_name: string;
  licence_number: string;
  licence_code?: string | null;
  phone?: string;
  address?: string;
  licence_expiry?: string | null;
  licence_document?: string | null;
  ddc_number?: string | null;
  ddc_document?: string | null;
  retest_cert_number?: string | null;
  retest_document?: string | null;
  medical_cert_number?: string | null;
  medical_document?: string | null;
  save_to_directory: boolean;
}

export interface NewVehicleInput {
  reg_number: string;
  vehicle_type: string;
  make_model: string;
  condition?: VehicleCondition;
  last_known_mileage: number;
  save_to_directory: boolean;
}

export interface CreateTripOutPayload {
  trip_type: TripType;
  vehicle_id?: number;
  driver_id?: number;
  new_vehicle?: NewVehicleInput;
  new_driver?: NewDriverInput;
  client_name?: string;
  destination?: string;
  reason?: string;
  days_hired?: number | null;
  expected_return_date?: string | null;
  mileage_out: number;
  fuel_out: FuelLevel;
  opening_checklist_by?: string;
  checklist_id?: number | null;
  notes?: string;
  dashboard_photo_out?: string | null;
  device_time?: string;
}

export interface TripDetail {
  trip: TripSummary;
  out: TripOutRecord;
  inRecord: TripInRecord | null;
  corrections: TripCorrection[];
  linkedChecklists?: ChecklistSummary[];
}

export interface DashboardVehicleStat {
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  vehicle_type: string;
  vehicle_class: VehicleClass;
  trip_count: number;
  total_mileage: number;
  est_fuel_litres: number;
  gauge_fuel_litres: number;
  flagged_trips: number;
}

export interface DashboardDailyTrip {
  date: string;
  hire_count: number;
  errand_count: number;
  total: number;
}

export interface DashboardData {
  range: { from: string; to: string };
  cards: {
    out_on_hire: number;
    out_on_errand: number;
    available_vehicles: number;
    total_fleet: number;
    total_drivers: number;
    trips_today: number;
    mileage_this_month: number;
    est_fuel_this_month: number;
    flagged_trips: number;
    overdue_hires: number;
  };
  vehicle_stats: DashboardVehicleStat[];
  top_mileage_vehicles: DashboardVehicleStat[];
  longest_vehicles_out: TripSummary[];
  daily_trips: DashboardDailyTrip[];
}

export type NotificationChannel = 'IN_APP' | 'EMAIL' | 'WHATSAPP' | 'PUSH';
export type NotificationPriority = 'NORMAL' | 'HIGH';

export interface NotificationRecord {
  id: number;
  recipient_user_id: number;
  event_type: string;
  priority: NotificationPriority;
  title: string;
  body: string;
  trip_id: number | null;
  subhire_id?: number | null;
  created_at: string;
  read_at: string | null;
}

export interface NotificationRecipient {
  id: number;
  user_id: number;
  username: string;
  full_name: string;
  role: Role;
  channel: NotificationChannel;
  destination: string;
  active: boolean;
}

export type ReportType =
  | 'all_trips'
  | 'hires'
  | 'errands'
  | 'vehicles'
  | 'drivers'
  | 'flagged_trips'
  | 'checklists'
  | 'audit_log';

export type ExportFormat = 'csv' | 'pdf' | 'json' | 'md';

export interface ReportPreviewData {
  type: ReportType;
  title: string;
  company: {
    name: string;
    logo?: string;
    contact_numbers: string;
    address: string;
  };
  generated_at_harare: string;
  range: { from: string | null; to: string | null };
  summary: Record<string, string | number>;
  columns: string[];
  rows: Record<string, string | number | null>[];
  total_rows: number;
}

export function formatHarareTime(isoString: string | null | undefined): string {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return new Intl.DateTimeFormat('en-ZW', {
    timeZone: 'Africa/Harare',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

export const UNRECORDED_LICENCE_PREFIX = '__UNRECORDED__:';

export function normalizeDriverLicenceNumber(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.startsWith(UNRECORDED_LICENCE_PREFIX)) {
    return null;
  }
  return trimmed;
}

export type MaintenanceRecordType = 'MECHANICAL' | 'SERVICE';

export interface VehicleMaintenanceLog {
  id: number;
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  record_type: MaintenanceRecordType;
  service_date: string;
  odometer_km: number;
  summary: string;
  details: string;
  workshop_name: string;
  cost: number | null;
  next_service_due_km: number | null;
  created_by: number | null;
  created_by_name?: string;
  created_at: string;
}

export type GarageApprovalStatus = 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
export type GarageVisitStatus = 'SCHEDULED' | 'IN_GARAGE' | 'COMPLETED' | 'CANCELLED';

export type GarageVisitWorkflowStage =
  | 'PENDING'
  | 'APPROVED_BY_ADMIN'
  | 'GARAGE_SERVICE_IN_PROGRESS'
  | 'DONE_AND_BACK_TO_OFFICE'
  | 'REJECTED'
  | 'CANCELLED';

export interface ExternalGarage {
  id: number;
  tenant_id: number;
  name: string;
  address: string;
  contact_number: string;
  contact_person: string;
  location: string;
  specialty: string;
  notes: string;
  active: boolean;
  created_by: number | null;
  created_at: string;
}

export interface GarageVisit {
  id: number;
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  garage_id?: number | null;
  garage_name?: string | null;
  garage_location?: string | null;
  garage_contact_person?: string | null;
  garage_contact_number?: string | null;
  visit_date: string;
  workshop_name: string;
  reason: string;
  odometer_km: number;
  estimated_cost: number | null;
  actual_cost: number | null;
  approval_status: GarageApprovalStatus;
  visit_status: GarageVisitStatus;
  workflow_stage?: GarageVisitWorkflowStage;
  notes: string;
  requested_by: number | null;
  requested_by_name?: string;
  approved_by: number | null;
  approved_by_name?: string;
  approved_at: string | null;
  approval_notes: string;
  created_at: string;
}

export type PartsPurchaseStatus =
  | 'PENDING_ADMIN_AUTHORIZATION'
  | 'APPROVED'
  | 'REJECTED'
  | 'PURCHASED';

export interface PartsPurchaseRequest {
  id: number;
  request_date: string;
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  parts_required: string;
  is_full_service_kit: boolean;
  date_required: string;
  estimated_amount: number;
  quotation_file?: string | null;
  quotation_filename: string | null;
  has_quotation_file: boolean;
  status: PartsPurchaseStatus;
  admin_notes: string;
  requested_by: number | null;
  requested_by_name?: string;
  authorized_by: number | null;
  authorized_by_name?: string;
  authorized_at: string | null;
  created_at: string;
}

export type PartsInventoryCategory = 'VEHICLE_SPECIFIC' | 'ORDINARY_STOCK';

export interface PartsInventoryItem {
  id: number;
  tenant_id: number;
  part_name: string;
  part_number: string;
  category: PartsInventoryCategory;
  vehicle_id: number | null;
  reg_number: string | null;
  make_model: string | null;
  quantity_on_hand: number;
  unit: string;
  unit_cost: number | null;
  supplier: string;
  source_request_id: number | null;
  notes: string;
  created_by: number | null;
  created_by_name?: string;
  created_at: string;
  updated_at: string;
}

export type PartTrackingStatus = 'ACTIVE' | 'REPLACED';
export type PartDueState = 'OK' | 'DUE_SOON' | 'OVERDUE' | 'REPLACED';

export interface VehiclePartTrackingItem {
  id: number;
  tenant_id: number;
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  vehicle_type: string;
  current_mileage_km: number;
  part_id: number | null;
  part_name: string;
  installed_date: string;
  installed_odometer_km: number;
  service_interval_km: number;
  due_odometer_km: number;
  km_travelled: number;
  remaining_km: number;
  due_state: PartDueState;
  status: PartTrackingStatus;
  replaced_at: string | null;
  replaced_odometer_km: number | null;
  notified_due_at: string | null;
  notes: string;
  created_by: number | null;
  created_by_name?: string;
  created_at: string;
}

export type NextServiceStatus = 'UNSET' | 'OK' | 'DUE_SOON' | 'OVERDUE';

export interface VehicleServiceDueSummary {
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  vehicle_type: string;
  condition: VehicleCondition;
  last_known_mileage: number;
  next_service_due_km: number | null;
  remaining_km: number | null;
  service_due_status: NextServiceStatus;
  active: boolean;
}

export interface FleetMaintenanceOverview {
  maintenanceLogs: VehicleMaintenanceLog[];
  garageVisits: GarageVisit[];
  vehiclesInGarages: GarageVisit[];
  externalGarages: ExternalGarage[];
  partsRequests: PartsPurchaseRequest[];
  partsInventory: PartsInventoryItem[];
  partsTracking: VehiclePartTrackingItem[];
  serviceDues: VehicleServiceDueSummary[];
  summary: {
    totalLogs: number;
    serviceLogsCount?: number;
    mechanicalLogsCount?: number;
    pendingGarageApprovals: number;
    inGarageCount: number;
    approvedGarageCount?: number;
    completedGarageCount?: number;
    totalGarageVisits?: number;
    externalGaragesCount?: number;
    pendingPartsAuthorizations: number;
    approvedPartsCount?: number;
    purchasedPartsCount?: number;
    ordinaryPartsStockCount?: number;
    partsTrackingDueCount?: number;
    partsTrackingOverdueCount?: number;
    serviceDueSoonOrOverdueCount: number;
    serviceOverdueCount?: number;
    serviceDueSoonCount?: number;
    groundedVehiclesCount: number;
  };
}

export function getDriverMissingDocuments(driver: {
  licence_number?: string | null;
  licence_document?: string | null;
  has_licence_document?: boolean;
  ddc_number?: string | null;
  ddc_document?: string | null;
  has_ddc_document?: boolean;
  retest_cert_number?: string | null;
  retest_document?: string | null;
  has_retest_document?: boolean;
  medical_cert_number?: string | null;
  medical_document?: string | null;
  has_medical_document?: boolean;
}): string[] {
  const missing: string[] = [];

  // Only Driving Licence Number is mandatory; licence copy and other certificates are optional.
  const normalizedLicence = normalizeDriverLicenceNumber(driver.licence_number);
  if (!normalizedLicence) {
    missing.push("Driver's Licence Number");
  }

  return missing;
}

export function formatDriverMissingDocsWarning(
  driverName: string,
  missingDocuments: string[]
): string {
  return `Driver ${driverName} is missing required information: ${missingDocuments.join(', ')}.`;
}

// ==================== DIGITAL VEHICLE CHECKLISTS MODULE ====================

export type ChecklistStatus = 'out' | 'completed';
export type ChecklistHirerType = 'renter' | 'owner';
export type ChecklistInputType =
  | 'tick_cross'
  | 'status_pair'
  | 'yes_no'
  | 'text'
  | 'text_checkbox'
  | 'multi_check'
  | 'expiry_checks'
  | 'numbers'
  | 'available_na';

export type SketchVehicleKind = 'sedan' | 'suv' | 'doublecab' | 'singlecab' | 'kombi' | 'hatchback';
export type SketchPanelView = 'left' | 'right' | 'top';
export type DamagePinType = 'S' | 'D' | 'C' | 'M' | 'O';

export interface SketchVehicleMedia {
  left: string;
  right: string;
  flipRight?: boolean;
}

export const SKETCH_3D_MEDIA_BY_KIND: Record<SketchVehicleKind, SketchVehicleMedia> = {
  sedan: {
    left: '/src/assets/images/sedan_left_3d_1795723683091.jpg',
    right: '/src/assets/images/sedan_right_3d_1795723683783.jpg',
    flipRight: false,
  },
  suv: {
    left: '/src/assets/images/vehicle_left_3d_1795721974462.jpg',
    right: '/src/assets/images/vehicle_right_3d_1795721974156.jpg',
    flipRight: true,
  },
  doublecab: {
    left: '/src/assets/images/doublecab_left_3d_1795723685048.jpg',
    right: '/src/assets/images/doublecab_right_3d_1795723685317.jpg',
    flipRight: false,
  },
  singlecab: {
    left: '/src/assets/images/singlecab_left_3d_1795766653871.jpg',
    right: '/src/assets/images/singlecab_right_3d_1795766654083.jpg',
    flipRight: false,
  },
  kombi: {
    left: '/src/assets/images/kombi_left_3d_1795723686440.jpg',
    right: '/src/assets/images/kombi_right_3d_1795723686552.jpg',
    flipRight: false,
  },
  hatchback: {
    left: '/src/assets/images/hatchback_left_3d_1795766654853.jpg',
    right: '/src/assets/images/hatchback_right_3d_1795766655296.jpg',
    flipRight: false,
  },
};

export const ALL_SKETCH_3D_IMAGE_URLS: readonly string[] = Object.values(SKETCH_3D_MEDIA_BY_KIND).flatMap(
  (m) => [m.left, m.right]
);

export interface SketchStroke {
  id: string;
  view?: SketchPanelView;
  points: { x: number; y: number }[];
  width: number;
}

export interface SketchDamagePin {
  id: string;
  view?: SketchPanelView;
  number: number;
  x: number;
  y: number;
  type: DamagePinType;
  note?: string;
}

export interface ChecklistSketchData {
  vehicle_kind: SketchVehicleKind;
  strokes_out: SketchStroke[];
  pins_out: SketchDamagePin[];
  no_damage_out: boolean;
  strokes_in: SketchStroke[];
  pins_in: SketchDamagePin[];
  no_damage_in: boolean;
}

export interface ChecklistSignatureEntry {
  name: string;
  id_number: string;
  signature_data_url: string;
  signed_at?: string;
}

export interface ChecklistSignatures {
  outRenter: ChecklistSignatureEntry | null;
  outCompany: ChecklistSignatureEntry | null;
  inRenter: ChecklistSignatureEntry | null;
  inCompany: ChecklistSignatureEntry | null;
}

export interface ChecklistItemTemplate {
  id: number;
  code: string;
  label: string;
  category: string;
  input_type: ChecklistInputType;
  options: string[];
  sort_order: number;
  is_default: boolean;
  active: boolean;
  created_at: string;
}

export interface ChecklistItemValue {
  choice?: string; // e.g. 'tick' | 'cross' | 'Working' | 'Faulty' | 'Yes' | 'No' | 'Available' | 'N/A'
  text?: string;
  checked?: string[];
  counts?: Record<string, number>;
  expiries?: Record<string, { checked: boolean; expiry_date: string }>;
}

export interface ChecklistItem {
  id: number;
  checklist_id: number;
  template_id: number | null;
  custom_label: string;
  input_type: ChecklistInputType;
  options: string[];
  sort_order: number;
  value_out: ChecklistItemValue;
  value_in: ChecklistItemValue | null;
  note: string;
  photo_data_url: string | null;
}

export interface ChecklistDiffEntry {
  item_id: number | null;
  label: string;
  out_summary: string;
  in_summary: string;
  kind: 'item' | 'sketch' | 'mileage' | 'fuel';
}

export interface ChecklistSummary {
  id: number;
  trip_id: number | null;
  vehicle_id: number;
  status: ChecklistStatus;
  hirer_type: ChecklistHirerType;
  hirer_name: string;
  representative: string;
  cell: string;
  car_model: string;
  vehicle_type: string;
  colour: string | null;
  reg_number: string;
  hire_date: string;
  days: number | null;
  return_date: string | null;
  mileage_out: number;
  mileage_out_diff_warning: boolean;
  previous_closing_mileage: number | null;
  mileage_in: number | null;
  next_service_mileage: number | null;
  datetime_in: string | null;
  fuel_type: VehicleFuelType;
  fuel_out: FuelLevel | null;
  fuel_in: FuelLevel | null;
  differences: ChecklistDiffEntry[];
  notes: string;
  created_by: number;
  created_by_name?: string;
  returned_by: number | null;
  returned_by_name?: string;
  created_at: string;
  updated_at: string;
}

export interface ChecklistDetail extends ChecklistSummary {
  sketch: ChecklistSketchData;
  sketch_png_data_url: string | null;
  signatures: ChecklistSignatures;
  declaration_text: string;
  items: ChecklistItem[];
}

export interface CreateChecklistNewVehicleInput {
  vehicle_type: string;
  make_model: string;
  reg_number: string;
  colour?: string | null;
  fuel_type?: VehicleFuelType;
  condition?: VehicleCondition;
  last_known_mileage?: number;
  next_service_due_km?: number | null;
}

export interface CreateChecklistPayload {
  trip_id?: number | null;
  subhire_id?: number | null;
  vehicle_id?: number;
  new_vehicle?: CreateChecklistNewVehicleInput;
  hirer_type: ChecklistHirerType;
  hirer_name: string;
  representative: string;
  cell: string;
  colour?: string | null;
  hire_date?: string; // server forces today unless ADMIN
  days?: number | null;
  return_date?: string | null;
  mileage_out: number;
  next_service_mileage?: number | null;
  fuel_type: VehicleFuelType;
  fuel_out?: FuelLevel | null;
  notes?: string;
  sketch: ChecklistSketchData;
  sketch_png_data_url?: string | null;
  signatures: {
    outRenter: ChecklistSignatureEntry;
    outCompany: ChecklistSignatureEntry;
  };
  items: Array<{
    template_id?: number | null;
    custom_label: string;
    input_type: ChecklistInputType;
    options?: string[];
    sort_order: number;
    value_out: ChecklistItemValue;
    note?: string;
    photo_data_url?: string | null;
  }>;
}

export interface CompleteChecklistPayload {
  mileage_in: number;
  fuel_in?: FuelLevel | null;
  next_service_mileage?: number | null;
  colour?: string | null;
  notes?: string;
  sketch: ChecklistSketchData;
  sketch_png_data_url?: string | null;
  signatures: {
    inRenter: ChecklistSignatureEntry;
    inCompany: ChecklistSignatureEntry;
  };
  items: Array<{
    id: number;
    value_in: ChecklistItemValue;
    note?: string;
    photo_data_url?: string | null;
  }>;
}

// ==================== SUBHIRED VEHICLES RECEIVED INTO FLEET ====================

export function formatSubhiredMakeModel(makeModel: string): string {
  const trimmed = makeModel.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  if (/\(subhired\)$/i.test(trimmed)) {
    return trimmed.replace(/\(subhired\)$/i, '(Subhired)');
  }
  return `${trimmed} (Subhired)`;
}

export interface SubhireVehicleInput {
  reg_number: string;
  vehicle_type: string;
  make_model: string;
  colour?: string | null;
  fuel_type?: VehicleFuelType;
  condition?: VehicleCondition;
  last_known_mileage: number;
  next_service_due_km?: number | null;
  save_to_directory?: boolean;
}

export interface SubhireReceipt {
  id: number;
  vehicle_id: number;
  checklist_id: number | null;
  subhirer_name: string;
  representative: string;
  phone: string;
  address: string;
  received_mileage: number;
  fuel_level: FuelLevel;
  opening_checklist_by: string;
  notes: string;
  dashboard_photo_in?: string | null;
  dashboard_photo_in_at?: string | null;
  has_dashboard_photo_in?: boolean;
  status: 'ACTIVE' | 'RETURNED';
  received_at: string;
  device_time: string | null;
  release_mileage?: number | null;
  release_fuel_level?: FuelLevel | null;
  closing_checklist_by?: string | null;
  release_notes?: string;
  dashboard_photo_out?: string | null;
  dashboard_photo_out_at?: string | null;
  has_dashboard_photo_out?: boolean;
  released_at?: string | null;
  released_by?: number | null;
  released_by_name?: string;
  release_device_time?: string | null;
  created_by: number;
  created_by_name?: string;
  created_at: string;
  reg_number: string;
  make_model: string;
  vehicle_type: string;
  vehicle_class: VehicleClass;
  checklist_hirer_name?: string | null;
  checklist_hirer_type?: ChecklistHirerType | null;
  checklist_status?: ChecklistStatus | null;
  vehicle_current_mileage?: number;
  vehicle_current_fuel?: FuelLevel | null;
  open_trip_id?: number | null;
}

export interface CreateSubhirePayload {
  vehicle_id?: number;
  new_vehicle?: SubhireVehicleInput;
  checklist_id?: number | null;
  subhirer_name: string;
  representative?: string;
  phone: string;
  address?: string;
  received_mileage: number;
  fuel_level: FuelLevel;
  opening_checklist_by: string;
  notes?: string;
  dashboard_photo_in?: string | null;
  device_time?: string;
}

export interface ReleaseSubhirePayload {
  release_mileage: number;
  fuel_out: FuelLevel;
  closing_checklist_by: string;
  checklist_id?: number | null;
  notes?: string;
  dashboard_photo_out?: string | null;
  device_time?: string;
}

// ==================== CHECKLIST & VEHICLE MATCHING RULES ====================

export function normalizeMatchReg(val: string | null | undefined): string {
  return (val ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function normalizeMatchName(val: string | null | undefined): string {
  return (val ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizeMatchVehicleType(val: string | null | undefined): string {
  return (val ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

export function toHarareYmd(isoOrDate: string | Date | null | undefined): string {
  if (!isoOrDate) return '';
  if (typeof isoOrDate === 'string') {
    const trimmed = isoOrDate.trim();
    if (!trimmed) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const normalized =
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed) && !trimmed.endsWith('Z')
        ? `${trimmed.replace(' ', 'T')}Z`
        : trimmed;
    const dt = new Date(normalized);
    if (Number.isNaN(dt.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Harare',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(dt);
  }
  if (Number.isNaN(isoOrDate.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Harare',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(isoOrDate);
}

export interface ChecklistMatchCandidate {
  hirer_type: ChecklistHirerType;
  hirer_name: string;
  reg_number: string;
  vehicle_type: string;
  created_at: string;
}

export interface ChecklistMatchTarget {
  expectedHirerType: ChecklistHirerType;
  partyName: string;
  regNumber: string;
  vehicleType: string;
  logDateYmd: string;
}

export interface ChecklistMatchResult {
  matched: boolean;
  reasons: string[];
  checks: {
    hirerTypeOk: boolean;
    dateOk: boolean;
    regOk: boolean;
    vehicleTypeOk: boolean;
    nameOk: boolean;
  };
}

export function evaluateChecklistVehicleMatch(
  candidate: ChecklistMatchCandidate,
  target: ChecklistMatchTarget
): ChecklistMatchResult {
  const reasons: string[] = [];

  const hirerTypeOk = candidate.hirer_type === target.expectedHirerType;
  if (!hirerTypeOk) {
    reasons.push(
      target.expectedHirerType === 'renter'
        ? "Only checklists with Renter's Name in Section A can be matched to Hired Out vehicles."
        : "Only checklists with Owner's Name in Section A can be matched to Received Subhired vehicles."
    );
  }

  const chkDateYmd = toHarareYmd(candidate.created_at);
  const targetDateYmd = toHarareYmd(target.logDateYmd);
  const dateOk = Boolean(chkDateYmd && targetDateYmd && chkDateYmd === targetDateYmd);
  if (!dateOk) {
    reasons.push(
      `Checklist creation date (${chkDateYmd || 'unknown'}) must match the ${
        target.expectedHirerType === 'renter' ? 'hire out' : 'subhire receipt'
      } date (${targetDateYmd || 'today'}).`
    );
  }

  const candReg = normalizeMatchReg(candidate.reg_number);
  const targReg = normalizeMatchReg(target.regNumber);
  const regOk = Boolean(candReg && targReg && candReg === targReg);
  if (!regOk) {
    reasons.push(
      targReg
        ? `Checklist registration (${candidate.reg_number}) must match vehicle registration (${target.regNumber}).`
        : 'Select or enter the vehicle registration number to match the checklist.'
    );
  }

  const candType = normalizeMatchVehicleType(candidate.vehicle_type);
  const targType = normalizeMatchVehicleType(target.vehicleType);
  const vehicleTypeOk = Boolean(candType && targType && candType === targType);
  if (!vehicleTypeOk) {
    reasons.push(
      targType
        ? `Checklist vehicle type (${candidate.vehicle_type}) must match vehicle type (${target.vehicleType}).`
        : 'Select the vehicle type to match the checklist.'
    );
  }

  const candName = normalizeMatchName(candidate.hirer_name);
  const targName = normalizeMatchName(target.partyName);
  const nameOk = Boolean(candName && targName && candName === targName);
  if (!nameOk) {
    reasons.push(
      targName
        ? target.expectedHirerType === 'renter'
          ? `Checklist Renter's Name (${candidate.hirer_name}) must match Client Name (${target.partyName}).`
          : `Checklist Owner's Name (${candidate.hirer_name}) must match Subhirer Name (${target.partyName}).`
        : target.expectedHirerType === 'renter'
          ? 'Enter the Client / Renter Name to match the checklist.'
          : 'Enter the Subhirer / Owner Name to match the checklist.'
    );
  }

  return {
    matched: hirerTypeOk && dateOk && regOk && vehicleTypeOk && nameOk,
    reasons,
    checks: {
      hirerTypeOk,
      dateOk,
      regOk,
      vehicleTypeOk,
      nameOk,
    },
  };
}

// ==================== DAILY VEHICLE NIGHT LOG ====================

export type AvailableNaChoice = 'Available' | 'N/A';

export type NightLogTripStatus =
  | 'IN_YARD'
  | 'OUT_ON_HIRE'
  | 'OUT_ON_ERRAND'
  | 'NOT_ON_YARD';

export interface VehicleNightLogTemplateRow {
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  vehicle_type: string;
  derived_status: DerivedStatus;
  open_trip_id: number | null;
  open_trip_type: TripType | null;
  open_trip_label: string | null;
}

export interface VehicleNightLogEntry {
  id: number;
  night_log_id: number;
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  in_yard: boolean;
  trip_status: NightLogTripStatus;
  trip_id: number | null;
  doors_locked: boolean | null;
  car_radio: AvailableNaChoice | null;
  spare_wheel: AvailableNaChoice | null;
  wheel_covers_all: boolean | null;
  wheel_covers_count: number | null;
  wheel_caps_all: boolean | null;
  wheel_caps_count: number | null;
  remarks: string;
}

export interface VehicleNightLogRecord {
  id: number;
  tenant_id: number;
  log_date: string;
  logged_at: string;
  submitted_by_user_id: number;
  submitted_by_name: string;
  vehicle_count: number;
  total_fleet: number;
  vehicles_in_yard: number;
  vehicles_out_on_trip: number;
  vehicles_unlocked: number;
  notes: string;
  created_at: string;
  entries: VehicleNightLogEntry[];
}

export interface CreateVehicleNightLogEntryInput {
  vehicle_id: number;
  in_yard?: boolean;
  trip_status?: NightLogTripStatus;
  trip_id?: number | null;
  doors_locked: boolean | null;
  car_radio: AvailableNaChoice | null;
  spare_wheel: AvailableNaChoice | null;
  wheel_covers_all: boolean | null;
  wheel_covers_count: number | null;
  wheel_caps_all: boolean | null;
  wheel_caps_count: number | null;
  remarks?: string;
}

export interface CreateVehicleNightLogPayload {
  notes?: string;
  entries: CreateVehicleNightLogEntryInput[];
}

export interface NightLogReminderStatus {
  todayHarare: string;
  currentHourHarare: number;
  currentMinuteHarare: number;
  inWindow: boolean;
  hasTodayLog: boolean;
  shouldRemindSupervisor: boolean;
  windowLabel: string;
}

// ==================== OCCURRENCE BOOK (OB) ====================

export type ShiftType = 'DAY' | 'NIGHT' | 'CUSTOM';
export type ShiftStatus = 'ACTIVE' | 'ENDED' | 'COMPILED';

export interface OccurrenceBookShift {
  id: number;
  tenant_id: number;
  shift_type: ShiftType;
  start_at: string;
  end_at: string;
  officer_user_id: number;
  officer_name: string;
  signature: string;
  status: ShiftStatus;
  closing_notes: string;
  closed_at: string | null;
  closed_by_user_id: number | null;
  closed_by_name: string | null;
  created_at: string;
  entries_count?: number;
}

export interface StartShiftPayload {
  shift_type: ShiftType;
  start_at?: string;
  end_at?: string;
  signature: string;
}

export interface EndShiftPayload {
  closing_notes?: string;
  signature: string;
}

export interface OccurrenceBookEntry {
  id: number;
  tenant_id: number;
  entry_number: number;
  shift_id?: number | null;
  occurred_date: string;
  occurred_at: string;
  report_text: string;
  reported_by_user_id: number;
  reported_by_name: string;
  read_confirmed: boolean;
  read_confirmed_by_user_id: number | null;
  read_confirmed_by_name: string | null;
  read_confirmed_at: string | null;
  created_at: string;
}

export interface CreateOccurrenceBookPayload {
  report_text: string;
  shift_id?: number | null;
}

export interface OccurrenceBookBatchConfirmResult {
  updatedCount: number;
  entries: OccurrenceBookEntry[];
}

// ==================== ANNOUNCEMENTS & NOTICES ====================

export type AnnouncementPriority = 'NORMAL' | 'IMPORTANT' | 'URGENT';
export type AnnouncementReactionType = 'LIKE' | 'DISLIKE';

export interface MentionableUser {
  id: number;
  username: string;
  full_name: string;
  role: Role;
}

export interface AnnouncementReply {
  id: number;
  announcement_id: number;
  user_id: number;
  author_name: string;
  author_role: Role;
  body: string;
  tagged_user_ids: number[];
  created_at: string;
}

export interface AnnouncementItem {
  id: number;
  tenant_id: number;
  title: string;
  body: string;
  images: string[];
  tagged_user_ids: number[];
  priority: AnnouncementPriority;
  pinned: boolean;
  share_count: number;
  created_by_user_id: number;
  created_by_name: string;
  created_by_role: Role;
  created_at: string;
  updated_at: string;
  like_count: number;
  dislike_count: number;
  my_reaction: AnnouncementReactionType | null;
  reply_count: number;
  replies: AnnouncementReply[];
}

export interface CreateAnnouncementPayload {
  title: string;
  body: string;
  priority?: AnnouncementPriority;
  pinned?: boolean;
  images?: string[];
  tagged_user_ids?: number[];
}

export interface ReplyAnnouncementPayload {
  body: string;
  tagged_user_ids?: number[];
}



