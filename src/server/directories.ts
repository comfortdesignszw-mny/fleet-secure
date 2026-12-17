import type { Context, Hono, MiddlewareHandler } from 'hono';
import {
  DRIVER_LICENCE_CODES,
  UNRECORDED_LICENCE_PREFIX,
  VEHICLE_CONDITIONS,
  VEHICLE_TYPE_TO_CLASS,
  getDriverMissingDocuments,
  normalizeDriverLicenceNumber,
  type AuditLogEntry,
  type BranchVehicleStats,
  type DerivedStatus,
  type Driver,
  type GlobalVehicleStats,
  type LicenceStatus,
  type Role,
  type UserPublic,
  type Vehicle,
  type VehicleCondition,
  type VehicleFuelType,
  type VehicleOwnershipType,
} from '../shared/types';
import { recordAudit } from './audit';
import { decryptTempSecret } from './crypto';
import {
  checkAndNotifyPartsTrackingDues,
  checkAndNotifyVehicleServiceDues,
  notifyManagersInApp,
} from './notifications';
import type { AppEnv } from './types';

export interface RouteAuthDeps {
  requireAuth: MiddlewareHandler;
  requirePinChanged: () => MiddlewareHandler;
  requireRole: (allowed: Role[]) => MiddlewareHandler;
  getClientIp: (c: Context<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>) => string;
  getUserAgent: (c: Context<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>) => string;
  getSessionSecret?: (env: AppEnv) => string;
}

function toDerivedStatus(openTripType: unknown): DerivedStatus {
  if (openTripType === 'HIRE') return 'Out on Hire';
  if (openTripType === 'ERRAND') return 'Out on Errand';
  return 'Available';
}

export function computeLicenceExpiryStatus(
  licenceExpiry: string | null | undefined,
  now = new Date()
): { licence_status: LicenceStatus; days_to_expiry: number | null } {
  if (!licenceExpiry) {
    return { licence_status: 'NONE', days_to_expiry: null };
  }
  const parsed = new Date(`${licenceExpiry}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    return { licence_status: 'NONE', days_to_expiry: null };
  }
  // Compare today's date in Africa/Harare (UTC+2)
  const harareTodayStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Harare',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const todayUtc = new Date(`${harareTodayStr}T00:00:00Z`);
  const days = Math.round((parsed.getTime() - todayUtc.getTime()) / 86_400_000);

  if (days < 0) return { licence_status: 'EXPIRED', days_to_expiry: days };
  if (days <= 30) return { licence_status: 'EXPIRING_SOON', days_to_expiry: days };
  return { licence_status: 'OK', days_to_expiry: days };
}

export function mapVehicleRow(row: Record<string, unknown>): Vehicle {
  const isSubhired =
    row.ownership_type === 'SUBHIRED' || Number(row.is_subhired ?? 0) === 1;
  return {
    id: Number(row.id),
    reg_number: String(row.reg_number),
    vehicle_type: String(row.vehicle_type),
    vehicle_class: row.vehicle_class as 'ECONOMY' | 'HEAVY',
    make_model: String(row.make_model),
    colour: row.colour ? String(row.colour) : null,
    fuel_type: (row.fuel_type as VehicleFuelType) || 'petrol',
    condition: row.condition as VehicleCondition,
    last_known_mileage: Number(row.last_known_mileage),
    last_closing_mileage:
      row.last_closing_mileage !== null && row.last_closing_mileage !== undefined
        ? Number(row.last_closing_mileage)
        : null,
    last_fuel_level: (row.last_fuel_level as Vehicle['last_fuel_level']) ?? null,
    next_service_due_km:
      row.next_service_due_km !== null && row.next_service_due_km !== undefined
        ? Number(row.next_service_due_km)
        : null,
    next_service_mileage:
      row.next_service_mileage !== null && row.next_service_mileage !== undefined
        ? Number(row.next_service_mileage)
        : row.next_service_due_km !== null && row.next_service_due_km !== undefined
          ? Number(row.next_service_due_km)
          : null,
    branch: row.branch !== undefined && row.branch !== null ? String(row.branch) : '',
    ownership_type: (isSubhired ? 'SUBHIRED' : 'COMPANY') as VehicleOwnershipType,
    defleeted: Number(row.defleeted ?? 0) === 1,
    in_garage: Number(row.in_garage ?? 0) === 1,
    active: Number(row.active) === 1,
    created_at: String(row.created_at),
    derived_status: toDerivedStatus(row.open_trip_type),
    open_trip_id: row.open_trip_id ? Number(row.open_trip_id) : null,
    trip_count: row.trip_count !== undefined ? Number(row.trip_count) : undefined,
    total_trip_mileage:
      row.total_trip_mileage !== undefined ? Number(row.total_trip_mileage) : undefined,
  };
}

const MAX_DOC_DATA_URL_CHARS = 1_000_000;

export function isNotNullLicenceError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /NOT NULL constraint failed:\s*drivers\.licence_number/i.test(msg);
}

export function makeUnrecordedLicenceSentinel(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${UNRECORDED_LICENCE_PREFIX}${rand}`;
}

export function validateDocumentDataUrl(
  raw: unknown,
  label: string
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be an image or PDF file.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  const validPrefix =
    /^data:image\/(?:jpeg|jpg|png|webp|gif|heic|heif)(?:;[^;,]+)*;base64,[A-Za-z0-9+/=]+$/i.test(
      trimmed
    ) || /^data:application\/pdf(?:;[^;,]+)*;base64,[A-Za-z0-9+/=]+$/i.test(trimmed);
  if (!validPrefix) {
    return {
      ok: false,
      error: `${label} must be a valid image (JPG, PNG, WEBP) or PDF document.`,
    };
  }
  if (trimmed.length > MAX_DOC_DATA_URL_CHARS) {
    return {
      ok: false,
      error: `${label} is too large. Please upload a smaller PDF (under 700 KB) or image.`,
    };
  }
  return { ok: true, value: trimmed };
}

export function validateDriverLicenceCode(
  raw: unknown
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  const trimmed = String(raw).trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (!(DRIVER_LICENCE_CODES as readonly string[]).includes(trimmed)) {
    return {
      ok: false,
      error: `Choose a valid Driver's Licence Code/Class (${DRIVER_LICENCE_CODES.join(', ')}).`,
    };
  }
  return { ok: true, value: trimmed };
}

function mapDriverRow(
  row: Record<string, unknown>,
  options: {
    includeDocuments?: boolean;
    includeMissingWarning?: boolean;
    includeCredentialFlag?: boolean;
  } = {}
): Driver {
  const licenceExpiry = row.licence_expiry ? String(row.licence_expiry) : null;
  const { licence_status, days_to_expiry } = computeLicenceExpiryStatus(licenceExpiry);
  const licenceNumber = normalizeDriverLicenceNumber(row.licence_number);
  const licenceCode = row.licence_code ? String(row.licence_code) : null;
  const ddcNumber = row.ddc_number ? String(row.ddc_number) : null;
  const retestCertNumber = row.retest_cert_number ? String(row.retest_cert_number) : null;
  const medicalCertNumber = row.medical_cert_number ? String(row.medical_cert_number) : null;

  const hasLicenceDoc =
    Number(row.has_licence_document ?? 0) === 1 || Boolean(row.licence_document);
  const hasDdcDoc = Number(row.has_ddc_document ?? 0) === 1 || Boolean(row.ddc_document);
  const hasRetestDoc =
    Number(row.has_retest_document ?? 0) === 1 || Boolean(row.retest_document);
  const hasMedicalDoc =
    Number(row.has_medical_document ?? 0) === 1 || Boolean(row.medical_document);

  const driver: Driver = {
    id: Number(row.id),
    full_name: String(row.full_name),
    licence_number: licenceNumber,
    licence_code: licenceCode,
    phone: String(row.phone),
    address: String(row.address ?? ''),
    licence_expiry: licenceExpiry,
    has_licence_document: hasLicenceDoc,
    ddc_number: ddcNumber,
    has_ddc_document: hasDdcDoc,
    retest_cert_number: retestCertNumber,
    has_retest_document: hasRetestDoc,
    medical_cert_number: medicalCertNumber,
    has_medical_document: hasMedicalDoc,
    active: Number(row.active) === 1,
    created_at: String(row.created_at),
    created_by: row.created_by ? Number(row.created_by) : null,
    linked_user_id:
      row.linked_user_id !== null && row.linked_user_id !== undefined
        ? Number(row.linked_user_id)
        : row.user_id !== null && row.user_id !== undefined
          ? Number(row.user_id)
          : null,
    linked_username: row.linked_username ? String(row.linked_username) : null,
    derived_status: toDerivedStatus(row.open_trip_type),
    open_trip_id: row.open_trip_id ? Number(row.open_trip_id) : null,
    licence_status,
    days_to_expiry,
  };

  if (options.includeCredentialFlag) {
    driver.has_pending_temp_credentials = Number(row.has_pending_temp_credentials ?? 0) === 1;
  }

  if (options.includeDocuments) {
    driver.licence_document = row.licence_document ? String(row.licence_document) : null;
    driver.ddc_document = row.ddc_document ? String(row.ddc_document) : null;
    driver.retest_document = row.retest_document ? String(row.retest_document) : null;
    driver.medical_document = row.medical_document ? String(row.medical_document) : null;
  }

  if (options.includeMissingWarning) {
    driver.missing_documents = getDriverMissingDocuments(driver);
  }

  return driver;
}

export const VEHICLE_SELECT_SQL = `
  SELECT
    v.*,
    ot.id AS open_trip_id,
    ot.trip_type AS open_trip_type,
    CASE WHEN v.ownership_type = 'SUBHIRED' OR EXISTS (
      SELECT 1 FROM subhire_receipts sr
      WHERE sr.vehicle_id = v.id AND sr.tenant_id = v.tenant_id AND sr.status = 'ACTIVE'
    ) THEN 1 ELSE 0 END AS is_subhired,
    CASE WHEN EXISTS (
      SELECT 1 FROM garage_visits gv
      WHERE gv.vehicle_id = v.id AND gv.tenant_id = v.tenant_id
        AND gv.approval_status = 'APPROVED' AND gv.visit_status = 'IN_GARAGE'
    ) THEN 1 ELSE 0 END AS in_garage,
    COALESCE((SELECT COUNT(*) FROM trips t WHERE t.vehicle_id = v.id AND t.tenant_id = v.tenant_id), 0) AS trip_count,
    COALESCE((
      SELECT SUM(ti.total_mileage)
      FROM trips t
      JOIN trip_in ti ON ti.trip_id = t.id AND ti.tenant_id = t.tenant_id
      WHERE t.vehicle_id = v.id AND t.tenant_id = v.tenant_id
    ), 0) AS total_trip_mileage
  FROM vehicles v
  LEFT JOIN trips ot ON ot.vehicle_id = v.id AND ot.tenant_id = v.tenant_id AND ot.status = 'OPEN'
`;

const VEHICLE_DEFAULT_ORDER_SQL = `
  ORDER BY v.active DESC,
    CASE LOWER(TRIM(v.vehicle_type))
      WHEN 'hatchback' THEN 1
      WHEN 'sedan' THEN 2
      WHEN 'mini suv' THEN 3
      WHEN 'mini-suv' THEN 3
      WHEN 'suv' THEN 4
      WHEN 'single cab' THEN 5
      WHEN 'double cab' THEN 6
      WHEN 'kombi' THEN 7
      WHEN 'mini-bus' THEN 7
      WHEN 'mini bus' THEN 7
      WHEN 'quantum' THEN 7
      WHEN 'van' THEN 7
      WHEN 'bus' THEN 8
      WHEN 'truck' THEN 9
      WHEN 'executive sedan' THEN 10
      ELSE 99
    END ASC,
    LOWER(v.vehicle_type) ASC,
    UPPER(v.reg_number) ASC
`;

const DRIVER_LINKED_SUBQUERIES_SQL = `
  COALESCE(d.user_id, (SELECT u.id FROM users u WHERE u.tenant_id = d.tenant_id AND u.driver_id = d.id ORDER BY u.id DESC LIMIT 1)) AS linked_user_id,
  (SELECT u.username FROM users u WHERE u.tenant_id = d.tenant_id AND (u.id = d.user_id OR u.driver_id = d.id) ORDER BY u.id DESC LIMIT 1) AS linked_username,
  CASE WHEN EXISTS (
    SELECT 1 FROM users u
    WHERE u.tenant_id = d.tenant_id
      AND (u.id = d.user_id OR u.driver_id = d.id)
      AND u.must_change_pin = 1
      AND u.temp_pin_enc IS NOT NULL
      AND u.temp_pin_enc != ''
  ) THEN 1 ELSE 0 END AS has_pending_temp_credentials
`;

const DRIVER_LIST_SELECT_SQL = `
  SELECT
    d.id, d.tenant_id, d.full_name, d.licence_number, d.licence_code, d.phone, d.address, d.licence_expiry,
    d.ddc_number, d.retest_cert_number, d.medical_cert_number,
    d.active, d.user_id, d.created_at, d.created_by,
    ${DRIVER_LINKED_SUBQUERIES_SQL},
    CASE WHEN d.licence_document IS NOT NULL AND d.licence_document != '' THEN 1 ELSE 0 END AS has_licence_document,
    CASE WHEN d.ddc_document IS NOT NULL AND d.ddc_document != '' THEN 1 ELSE 0 END AS has_ddc_document,
    CASE WHEN d.retest_document IS NOT NULL AND d.retest_document != '' THEN 1 ELSE 0 END AS has_retest_document,
    CASE WHEN d.medical_document IS NOT NULL AND d.medical_document != '' THEN 1 ELSE 0 END AS has_medical_document,
    ot.id AS open_trip_id,
    ot.trip_type AS open_trip_type
  FROM drivers d
  LEFT JOIN trips ot ON ot.driver_id = d.id AND ot.status = 'OPEN'
`;

const DRIVER_DETAIL_SELECT_SQL = `
  SELECT
    d.*,
    ${DRIVER_LINKED_SUBQUERIES_SQL},
    CASE WHEN d.licence_document IS NOT NULL AND d.licence_document != '' THEN 1 ELSE 0 END AS has_licence_document,
    CASE WHEN d.ddc_document IS NOT NULL AND d.ddc_document != '' THEN 1 ELSE 0 END AS has_ddc_document,
    CASE WHEN d.retest_document IS NOT NULL AND d.retest_document != '' THEN 1 ELSE 0 END AS has_retest_document,
    CASE WHEN d.medical_document IS NOT NULL AND d.medical_document != '' THEN 1 ELSE 0 END AS has_medical_document,
    ot.id AS open_trip_id,
    ot.trip_type AS open_trip_type
  FROM drivers d
  LEFT JOIN trips ot ON ot.driver_id = d.id AND ot.status = 'OPEN'
`;

export function registerDirectoryRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, requireRole, getClientIp, getUserAgent } = deps;

  // ---------------- VEHICLES DIRECTORY ----------------
  app.get('/vehicles', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const status = (c.req.query('status') || '').trim();
    const condition = (c.req.query('condition') || '').trim();
    const vehicleClass = (c.req.query('vehicle_class') || '').trim();
    const vehicleType = (c.req.query('vehicle_type') || '').trim();
    const branch = (c.req.query('branch') || '').trim();
    const ownershipType = (c.req.query('ownership_type') || '').trim().toUpperCase();
    const defleetedParam = (c.req.query('defleeted') || '').trim();
    const includeInactive = c.req.query('includeInactive') === '1';
    const page = Math.max(1, Number(c.req.query('page') || 1));
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') || 25)));
    const offset = (page - 1) * limit;

    const clauses: string[] = ['v.tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (!includeInactive && defleetedParam !== '1') {
      clauses.push('v.active = 1');
    }
    if (q) {
      clauses.push(
        "(LOWER(v.reg_number) LIKE ? OR LOWER(v.make_model) LIKE ? OR LOWER(v.vehicle_type) LIKE ? OR LOWER(COALESCE(v.branch, '')) LIKE ?)"
      );
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }
    if (condition) {
      clauses.push('v.condition = ?');
      params.push(condition);
    }
    if (vehicleClass === 'ECONOMY' || vehicleClass === 'HEAVY') {
      clauses.push('v.vehicle_class = ?');
      params.push(vehicleClass);
    }
    if (vehicleType) {
      if (vehicleType.toLowerCase() === 'kombi/mini buses') {
        clauses.push("LOWER(TRIM(v.vehicle_type)) IN ('kombi', 'mini-bus', 'mini bus', 'quantum', 'van')");
      } else {
        clauses.push('LOWER(TRIM(v.vehicle_type)) = LOWER(?)');
        params.push(vehicleType);
      }
    }
    if (branch) {
      if (branch === '__UNASSIGNED__') {
        clauses.push("TRIM(COALESCE(v.branch, '')) = ''");
      } else {
        clauses.push("LOWER(TRIM(COALESCE(v.branch, ''))) = LOWER(?)");
        params.push(branch);
      }
    }
    if (ownershipType === 'SUBHIRED') {
      clauses.push(
        "(v.ownership_type = 'SUBHIRED' OR EXISTS (SELECT 1 FROM subhire_receipts sr WHERE sr.vehicle_id = v.id AND sr.tenant_id = v.tenant_id AND sr.status = 'ACTIVE'))"
      );
    } else if (ownershipType === 'COMPANY') {
      clauses.push(
        "(COALESCE(v.ownership_type, 'COMPANY') != 'SUBHIRED' AND NOT EXISTS (SELECT 1 FROM subhire_receipts sr WHERE sr.vehicle_id = v.id AND sr.tenant_id = v.tenant_id AND sr.status = 'ACTIVE'))"
      );
    }
    if (defleetedParam === '1') {
      clauses.push('(COALESCE(v.defleeted, 0) = 1 OR v.active = 0)');
    } else if (defleetedParam === '0') {
      clauses.push('(COALESCE(v.defleeted, 0) = 0 AND v.active = 1)');
    }
    if (status === 'Available') {
      clauses.push('ot.id IS NULL');
    } else if (status === 'Out on Hire') {
      clauses.push("ot.trip_type = 'HIRE'");
    } else if (status === 'Out on Errand') {
      clauses.push("ot.trip_type = 'ERRAND'");
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;

    const countRow = await c.env.DB.prepare(
      `SELECT COUNT(*) as total
       FROM vehicles v
       LEFT JOIN trips ot ON ot.vehicle_id = v.id AND ot.tenant_id = v.tenant_id AND ot.status = 'OPEN'
       ${whereSql}`
    )
      .bind(...params)
      .first<{ total: number }>();

    const { results } = await c.env.DB.prepare(
      `${VEHICLE_SELECT_SQL}
       ${whereSql}
       ${VEHICLE_DEFAULT_ORDER_SQL}
       LIMIT ? OFFSET ?`
    )
      .bind(...params, limit, offset)
      .all<Record<string, unknown>>();

    return c.json({
      items: results.map(mapVehicleRow),
      total: countRow?.total ?? 0,
      page,
      limit,
    });
  });

  app.get('/vehicles/branches', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;

    const { results: vehBranches } = await c.env.DB.prepare(
      `SELECT DISTINCT TRIM(branch) AS branch
       FROM vehicles
       WHERE tenant_id = ? AND TRIM(COALESCE(branch, '')) != ''`
    )
      .bind(tenantId)
      .all<{ branch: string }>();

    const { results: userBranches } = await c.env.DB.prepare(
      `SELECT DISTINCT TRIM(branch) AS branch
       FROM users
       WHERE tenant_id = ? AND TRIM(COALESCE(branch, '')) != ''`
    )
      .bind(tenantId)
      .all<{ branch: string }>();

    const mapByLower = new Map<string, string>();
    for (const row of [...vehBranches, ...userBranches]) {
      const cleaned = row.branch.trim();
      if (cleaned && !mapByLower.has(cleaned.toLowerCase())) {
        mapByLower.set(cleaned.toLowerCase(), cleaned);
      }
    }
    if (actor.branch && actor.branch.trim() && !mapByLower.has(actor.branch.trim().toLowerCase())) {
      mapByLower.set(actor.branch.trim().toLowerCase(), actor.branch.trim());
    }

    const branches = Array.from(mapByLower.values()).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' })
    );

    return c.json({
      branches,
      user_branch: (actor.branch || '').trim(),
    });
  });

  app.get('/vehicles/stats', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const requestedBranch = (c.req.query('branch') || '').trim();
    const userBranch = (actor.branch || '').trim();

    const { results } = await c.env.DB.prepare(
      `SELECT
         v.id, v.branch, v.active, v.condition, v.ownership_type, v.defleeted,
         ot.trip_type AS open_trip_type,
         CASE WHEN v.ownership_type = 'SUBHIRED' OR EXISTS (
           SELECT 1 FROM subhire_receipts sr
           WHERE sr.vehicle_id = v.id AND sr.tenant_id = v.tenant_id AND sr.status = 'ACTIVE'
         ) THEN 1 ELSE 0 END AS is_subhired,
         CASE WHEN EXISTS (
           SELECT 1 FROM garage_visits gv
           WHERE gv.vehicle_id = v.id AND gv.tenant_id = v.tenant_id
             AND gv.approval_status = 'APPROVED' AND gv.visit_status = 'IN_GARAGE'
         ) THEN 1 ELSE 0 END AS in_garage
       FROM vehicles v
       LEFT JOIN trips ot ON ot.vehicle_id = v.id AND ot.tenant_id = v.tenant_id AND ot.status = 'OPEN'
       WHERE v.tenant_id = ?`
    )
      .bind(tenantId)
      .all<{
        id: number;
        branch: string | null;
        active: number;
        condition: string;
        ownership_type: string | null;
        defleeted: number | null;
        open_trip_type: string | null;
        is_subhired: number;
        in_garage: number;
      }>();

    const emptyBucket = (branchName: string): BranchVehicleStats => ({
      branch: branchName,
      total_vehicles: 0,
      available_now: 0,
      out_on_hire: 0,
      out_on_errands: 0,
      in_garages: 0,
      accident_involved: 0,
      defleeted: 0,
      subhired_count: 0,
      company_owned_count: 0,
    });

    const accumulate = (bucket: BranchVehicleStats, row: (typeof results)[number]) => {
      bucket.total_vehicles += 1;
      const isActive = Number(row.active) === 1;
      const isDefleeted = Number(row.defleeted ?? 0) === 1 || !isActive;
      const inGarage = isActive && Number(row.in_garage ?? 0) === 1;
      const isAccident = row.condition === 'Accident';
      const isGrounded = row.condition === 'Grounded';

      if (isDefleeted) {
        bucket.defleeted += 1;
      }
      if (isAccident) {
        bucket.accident_involved += 1;
      }
      if (isActive && row.open_trip_type === 'HIRE') {
        bucket.out_on_hire += 1;
      } else if (isActive && row.open_trip_type === 'ERRAND') {
        bucket.out_on_errands += 1;
      }
      if (inGarage) {
        bucket.in_garages += 1;
      }
      if (isActive && !isDefleeted && !row.open_trip_type && !inGarage && !isAccident && !isGrounded) {
        bucket.available_now += 1;
      }
      if (Number(row.is_subhired ?? 0) === 1) {
        bucket.subhired_count += 1;
      } else {
        bucket.company_owned_count += 1;
      }
    };

    const branchMap = new Map<string, BranchVehicleStats>();
    const branchLabelByLower = new Map<string, string>();
    const globalTotals = emptyBucket('ALL');

    for (const row of results) {
      accumulate(globalTotals, row);
      const rawBranch = (row.branch || '').trim();
      const label = rawBranch || 'Unassigned';
      const key = label.toLowerCase();
      if (!branchLabelByLower.has(key)) {
        branchLabelByLower.set(key, label);
      }
      const canonical = branchLabelByLower.get(key)!;
      if (!branchMap.has(canonical)) {
        branchMap.set(canonical, emptyBucket(canonical));
      }
      accumulate(branchMap.get(canonical)!, row);
    }

    const { results: userBranches } = await c.env.DB.prepare(
      `SELECT DISTINCT TRIM(branch) AS branch
       FROM users
       WHERE tenant_id = ? AND TRIM(COALESCE(branch, '')) != ''`
    )
      .bind(tenantId)
      .all<{ branch: string }>();

    for (const ub of userBranches) {
      const cleaned = ub.branch.trim();
      if (cleaned && !branchLabelByLower.has(cleaned.toLowerCase())) {
        branchLabelByLower.set(cleaned.toLowerCase(), cleaned);
        branchMap.set(cleaned, emptyBucket(cleaned));
      }
    }
    if (userBranch && !branchLabelByLower.has(userBranch.toLowerCase())) {
      branchLabelByLower.set(userBranch.toLowerCase(), userBranch);
      branchMap.set(userBranch, emptyBucket(userBranch));
    }

    const namedBranches = Array.from(branchMap.keys())
      .filter((b) => b !== 'Unassigned')
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    const effectiveBranchInput = userBranch && !requestedBranch ? userBranch : requestedBranch || userBranch || namedBranches[0] || 'Unassigned';
    const matchedKey =
      branchLabelByLower.get(effectiveBranchInput.toLowerCase()) ?? effectiveBranchInput;
    const branchView = branchMap.get(matchedKey) ?? emptyBucket(effectiveBranchInput);

    const byBranch = Array.from(branchMap.values()).sort((a, b) => {
      if (a.branch === 'Unassigned') return 1;
      if (b.branch === 'Unassigned') return -1;
      return b.total_vehicles - a.total_vehicles || a.branch.localeCompare(b.branch);
    });

    const globalView: GlobalVehicleStats = {
      ...globalTotals,
      by_branch: byBranch,
    };

    return c.json({
      user_branch: userBranch,
      selected_branch: branchView.branch,
      branches: namedBranches,
      branch_view: branchView,
      global_view: globalView,
    });
  });

  app.get('/vehicles/:id', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Invalid vehicle ID.' }, 400);
    }

    const row = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
      .bind(id, tenantId)
      .first<Record<string, unknown>>();

    if (!row) {
      return c.json({ error: 'Vehicle not found.' }, 404);
    }

    const { results: trips } = await c.env.DB.prepare(
      `SELECT
         t.id, t.trip_type, t.status, t.client_name, t.destination, t.days_hired, t.expected_return_date,
         COALESCE(t.checklist_id, (
           SELECT c2.id FROM checklists c2
           WHERE c2.trip_id = t.id AND c2.tenant_id = t.tenant_id AND c2.deleted_at IS NULL
           ORDER BY c2.id DESC LIMIT 1
         )) AS checklist_id,
         chk.status AS checklist_status,
         d.full_name AS driver_name,
         tout.out_at, tout.mileage_out,
         tin.in_at, tin.mileage_in, tin.total_mileage
       FROM trips t
       JOIN drivers d ON d.id = t.driver_id AND d.tenant_id = t.tenant_id
       LEFT JOIN trip_out tout ON tout.trip_id = t.id AND tout.tenant_id = t.tenant_id
       LEFT JOIN trip_in tin ON tin.trip_id = t.id AND tin.tenant_id = t.tenant_id
       LEFT JOIN checklists chk ON chk.id = COALESCE(t.checklist_id, (
         SELECT c2.id FROM checklists c2
         WHERE c2.trip_id = t.id AND c2.tenant_id = t.tenant_id AND c2.deleted_at IS NULL
         ORDER BY c2.id DESC LIMIT 1
       )) AND chk.tenant_id = t.tenant_id AND chk.deleted_at IS NULL
       WHERE t.vehicle_id = ? AND t.tenant_id = ?
       ORDER BY t.id DESC
       LIMIT 30`
    )
      .bind(id, tenantId)
      .all<Record<string, unknown>>();

    const { results: conditionHistory } = await c.env.DB.prepare(
      `SELECT id, ts, user_id, username, user_role, action, entity, entity_id, old_json, new_json, ip, user_agent, prev_hash, hash
       FROM audit_log
       WHERE tenant_id = ? AND entity = 'vehicles' AND entity_id = ?
       ORDER BY id DESC
       LIMIT 20`
    )
      .bind(tenantId, String(id))
      .all<AuditLogEntry>();

    const checklistScopeSql =
      actor.role === 'DRIVER'
        ? actor.driver_id !== null
          ? 'AND (created_by = ? OR trip_id IN (SELECT id FROM trips WHERE tenant_id = ? AND driver_id = ?))'
          : 'AND created_by = ?'
        : '';
    const checklistBindArgs: unknown[] =
      actor.role === 'DRIVER'
        ? actor.driver_id !== null
          ? [id, tenantId, actor.id, tenantId, actor.driver_id]
          : [id, tenantId, actor.id]
        : [id, tenantId];

    const { results: checklists } = await c.env.DB.prepare(
      `SELECT id, trip_id, status, hirer_type, hirer_name, hire_date, return_date, mileage_out, mileage_in, fuel_out, fuel_in, created_at
       FROM checklists
       WHERE vehicle_id = ? AND tenant_id = ? AND deleted_at IS NULL ${checklistScopeSql}
       ORDER BY id DESC
       LIMIT 20`
    )
      .bind(...checklistBindArgs)
      .all<Record<string, unknown>>();

    return c.json({
      vehicle: mapVehicleRow(row),
      trips,
      conditionHistory,
      checklists,
    });
  });

  app.post(
    '/vehicles',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const isFleetAuth = actor.role === 'ADMIN' || actor.role === 'FLEET_MANAGER';
      let body: {
        reg_number?: string;
        vehicle_type?: string;
        make_model?: string;
        colour?: string | null;
        fuel_type?: VehicleFuelType;
        condition?: VehicleCondition;
        last_known_mileage?: number;
        next_service_due_km?: number | null;
        branch?: string;
        ownership_type?: VehicleOwnershipType;
        defleeted?: boolean;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const regNumber = (body.reg_number || '').trim().toUpperCase().replace(/\s+/g, ' ');
      const vehicleType = (body.vehicle_type || '').trim();
      const makeModel = (body.make_model || '').trim();
      const colour = body.colour ? String(body.colour).trim() : null;
      const fuelType: VehicleFuelType =
        body.fuel_type === 'diesel' || body.fuel_type === 'ev' || body.fuel_type === 'petrol'
          ? body.fuel_type
          : 'petrol';
      const condition = body.condition || 'Good';
      const mileage = Number(body.last_known_mileage ?? 0);
      const branch = (body.branch || '').trim();
      const ownershipType: VehicleOwnershipType =
        body.ownership_type === 'SUBHIRED' ? 'SUBHIRED' : 'COMPANY';
      const defleeted = Boolean(body.defleeted);
      const nextServiceDueKm =
        body.next_service_due_km !== undefined &&
        body.next_service_due_km !== null &&
        String(body.next_service_due_km).trim() !== ''
          ? Number(body.next_service_due_km)
          : null;

      if (!regNumber || regNumber.length < 3) {
        return c.json({ error: 'Enter the vehicle registration number (at least 3 characters).' }, 400);
      }
      const vehicleClass = VEHICLE_TYPE_TO_CLASS[vehicleType];
      if (!vehicleClass) {
        return c.json({ error: 'Choose a valid vehicle type from the list.' }, 400);
      }
      if (!makeModel || makeModel.length < 2) {
        return c.json({ error: 'Enter the vehicle make and model (e.g. Toyota Hilux).' }, 400);
      }
      if (!VEHICLE_CONDITIONS.includes(condition)) {
        return c.json({ error: 'Choose a valid vehicle condition.' }, 400);
      }
      if (!isFleetAuth && condition === 'Grounded') {
        return c.json(
          {
            error:
              'Only the Fleet Manager / Supervisor or Administrator can mark a vehicle as Grounded.',
          },
          403
        );
      }
      if (!Number.isInteger(mileage) || mileage < 0) {
        return c.json({ error: 'Starting mileage must be a whole number 0 or greater.' }, 400);
      }
      if (nextServiceDueKm !== null) {
        if (!isFleetAuth) {
          return c.json(
            {
              error:
                'Only the Fleet Manager / Supervisor or Administrator can set Next Service Due mileage.',
            },
            403
          );
        }
        if (!Number.isInteger(nextServiceDueKm) || nextServiceDueKm < 0) {
          return c.json({ error: 'Next service due mileage must be a whole number 0 or greater.' }, 400);
        }
      }

      const tenantId = actor.tenant_id ?? 1;
      const existing = await c.env.DB.prepare(
        'SELECT id FROM vehicles WHERE UPPER(reg_number) = ? AND tenant_id = ?'
      )
        .bind(regNumber, tenantId)
        .first<{ id: number }>();
      if (existing) {
        return c.json({ error: `A vehicle with registration "${regNumber}" already exists.` }, 409);
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO vehicles (
           tenant_id, reg_number, vehicle_type, vehicle_class, make_model, colour, fuel_type,
           condition, last_known_mileage, next_service_due_km, next_service_mileage,
           branch, ownership_type, defleeted, active
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
      )
        .bind(
          tenantId,
          regNumber,
          vehicleType,
          vehicleClass,
          makeModel,
          colour,
          fuelType,
          condition,
          mileage,
          nextServiceDueKm,
          nextServiceDueKm,
          branch,
          ownershipType,
          defleeted ? 1 : 0
        )
        .run();

      const newId = res.meta.last_row_id;
      const createdRow = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const created = mapVehicleRow(createdRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'VEHICLE_CREATED',
        entity: 'vehicles',
        entityId: newId,
        newValue: {
          reg_number: created.reg_number,
          vehicle_type: created.vehicle_type,
          vehicle_class: created.vehicle_class,
          make_model: created.make_model,
          branch: created.branch ?? '',
          ownership_type: created.ownership_type ?? 'COMPANY',
          defleeted: Boolean(created.defleeted),
          condition: created.condition,
          last_known_mileage: created.last_known_mileage,
          next_service_due_km: created.next_service_due_km ?? null,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'VEHICLE_CREATED',
          priority: condition === 'Accident' || condition === 'Grounded' ? 'HIGH' : 'NORMAL',
          title: `Vehicle added: ${created.reg_number}`,
          body: `${actor.full_name} added ${created.make_model} (${created.vehicle_type} · ${created.vehicle_class}${created.branch ? ` · ${created.branch}` : ''}) with mileage ${created.last_known_mileage.toLocaleString()} km.`,
        },
        { env: c.env, tenantId, roles: ['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER'] }
      );

      if (created.next_service_due_km !== null && created.next_service_due_km !== undefined) {
        await checkAndNotifyVehicleServiceDues(c.env.DB, { env: c.env, tenantId });
      }

      return c.json({ vehicle: created }, 201);
    }
  );

  app.patch(
    '/vehicles/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const isFleetAuth = actor.role === 'ADMIN' || actor.role === 'FLEET_MANAGER';
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid vehicle ID.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Vehicle not found.' }, 404);
      }

      const oldVehicle = mapVehicleRow(existingRow);

      let body: {
        reg_number?: string;
        vehicle_type?: string;
        make_model?: string;
        colour?: string | null;
        fuel_type?: VehicleFuelType;
        condition?: VehicleCondition;
        last_known_mileage?: number;
        next_service_due_km?: number | null;
        branch?: string;
        ownership_type?: VehicleOwnershipType;
        defleeted?: boolean;
        active?: boolean;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const nextReg =
        body.reg_number !== undefined
          ? body.reg_number.trim().toUpperCase().replace(/\s+/g, ' ')
          : oldVehicle.reg_number;
      const nextType =
        body.vehicle_type !== undefined ? body.vehicle_type.trim() : oldVehicle.vehicle_type;
      const nextClass = VEHICLE_TYPE_TO_CLASS[nextType];
      const nextMakeModel =
        body.make_model !== undefined ? body.make_model.trim() : oldVehicle.make_model;
      const nextColour =
        body.colour !== undefined
          ? body.colour
            ? String(body.colour).trim()
            : null
          : (oldVehicle.colour ?? null);
      const nextFuelType: VehicleFuelType =
        body.fuel_type === 'diesel' || body.fuel_type === 'ev' || body.fuel_type === 'petrol'
          ? body.fuel_type
          : (oldVehicle.fuel_type ?? 'petrol');
      const nextCondition =
        body.condition !== undefined ? body.condition : oldVehicle.condition;
      const nextBranch =
        body.branch !== undefined ? String(body.branch).trim() : (oldVehicle.branch ?? '');
      const nextOwnershipType: VehicleOwnershipType =
        body.ownership_type === 'SUBHIRED' || body.ownership_type === 'COMPANY'
          ? body.ownership_type
          : (oldVehicle.ownership_type ?? 'COMPANY');
      const nextDefleeted =
        body.defleeted !== undefined ? Boolean(body.defleeted) : Boolean(oldVehicle.defleeted);
      const nextActive = body.active !== undefined ? Boolean(body.active) : oldVehicle.active;
      const nextMileage =
        body.last_known_mileage !== undefined
          ? Number(body.last_known_mileage)
          : oldVehicle.last_known_mileage;
      const nextServiceDueKm =
        body.next_service_due_km !== undefined
          ? body.next_service_due_km !== null && String(body.next_service_due_km).trim() !== ''
            ? Number(body.next_service_due_km)
            : null
          : (oldVehicle.next_service_due_km ?? null);

      if (!nextReg || nextReg.length < 3) {
        return c.json({ error: 'Registration number must be at least 3 characters.' }, 400);
      }
      if (!nextClass) {
        return c.json({ error: 'Choose a valid vehicle type.' }, 400);
      }
      if (!nextMakeModel || nextMakeModel.length < 2) {
        return c.json({ error: 'Enter the vehicle make and model.' }, 400);
      }
      if (!VEHICLE_CONDITIONS.includes(nextCondition)) {
        return c.json({ error: 'Choose a valid vehicle condition.' }, 400);
      }
      if (!Number.isInteger(nextMileage) || nextMileage < 0) {
        return c.json({ error: 'Mileage must be a whole number 0 or greater.' }, 400);
      }
      if (nextServiceDueKm !== null && (!Number.isInteger(nextServiceDueKm) || nextServiceDueKm < 0)) {
        return c.json({ error: 'Next service due mileage must be a whole number 0 or greater.' }, 400);
      }

      if (!isFleetAuth) {
        if (nextCondition === 'Grounded' && oldVehicle.condition !== 'Grounded') {
          return c.json(
            {
              error:
                'Only the Fleet Manager / Supervisor or Administrator can mark a vehicle as Grounded.',
            },
            403
          );
        }
        if (oldVehicle.condition === 'Grounded' && nextCondition !== 'Grounded') {
          return c.json(
            {
              error:
                'Only the Fleet Manager / Supervisor or Administrator can authorise returning a Grounded vehicle to active service.',
            },
            403
          );
        }
        if (!oldVehicle.active && nextActive) {
          return c.json(
            {
              error:
                'Only the Fleet Manager / Supervisor or Administrator can authorise returning an inactive vehicle to active service.',
            },
            403
          );
        }
        if (
          oldVehicle.condition !== nextCondition &&
          (nextCondition === 'Good' || nextCondition === 'Very Good') &&
          (oldVehicle.condition === 'Needs Little Attention' ||
            oldVehicle.condition === 'Bad Condition' ||
            oldVehicle.condition === 'Accident' ||
            oldVehicle.condition === 'Grounded')
        ) {
          return c.json(
            {
              error:
                'Only the Fleet Manager / Supervisor or Administrator can clear a vehicle back to Good or Very Good condition.',
            },
            403
          );
        }
        if (
          body.next_service_due_km !== undefined &&
          nextServiceDueKm !== (oldVehicle.next_service_due_km ?? null)
        ) {
          return c.json(
            {
              error:
                'Only the Fleet Manager / Supervisor or Administrator can update Next Service Due mileage.',
            },
            403
          );
        }
      }

      if ((!nextActive || nextDefleeted) && oldVehicle.open_trip_id) {
        return c.json(
          {
            error: `Cannot ${nextDefleeted ? 'defleet' : 'disable'} ${oldVehicle.reg_number} while it is currently ${oldVehicle.derived_status}. Close the trip first.`,
          },
          400
        );
      }

      if (nextReg !== oldVehicle.reg_number) {
        const dup = await c.env.DB.prepare(
          'SELECT id FROM vehicles WHERE UPPER(reg_number) = ? AND id != ? AND tenant_id = ?'
        )
          .bind(nextReg, id, tenantId)
          .first<{ id: number }>();
        if (dup) {
          return c.json({ error: `Registration "${nextReg}" is already in use.` }, 409);
        }
      }

      await c.env.DB.prepare(
        `UPDATE vehicles
         SET reg_number = ?, vehicle_type = ?, vehicle_class = ?, make_model = ?, colour = ?, fuel_type = ?,
             condition = ?, last_known_mileage = ?, next_service_due_km = ?, next_service_mileage = ?,
             branch = ?, ownership_type = ?, defleeted = ?, active = ?
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(
          nextReg,
          nextType,
          nextClass,
          nextMakeModel,
          nextColour,
          nextFuelType,
          nextCondition,
          nextMileage,
          nextServiceDueKm,
          nextServiceDueKm,
          nextBranch,
          nextOwnershipType,
          nextDefleeted ? 1 : 0,
          nextActive ? 1 : 0,
          id,
          tenantId
        )
        .run();

      const updatedRow = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const updated = mapVehicleRow(updatedRow!);

      const conditionChanged = oldVehicle.condition !== updated.condition;
      const action = conditionChanged ? 'VEHICLE_CONDITION_CHANGED' : 'VEHICLE_UPDATED';

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action,
        entity: 'vehicles',
        entityId: id,
        oldValue: {
          reg_number: oldVehicle.reg_number,
          vehicle_type: oldVehicle.vehicle_type,
          vehicle_class: oldVehicle.vehicle_class,
          make_model: oldVehicle.make_model,
          branch: oldVehicle.branch ?? '',
          ownership_type: oldVehicle.ownership_type ?? 'COMPANY',
          defleeted: Boolean(oldVehicle.defleeted),
          condition: oldVehicle.condition,
          last_known_mileage: oldVehicle.last_known_mileage,
          next_service_due_km: oldVehicle.next_service_due_km ?? null,
          active: oldVehicle.active,
        },
        newValue: {
          reg_number: updated.reg_number,
          vehicle_type: updated.vehicle_type,
          vehicle_class: updated.vehicle_class,
          make_model: updated.make_model,
          branch: updated.branch ?? '',
          ownership_type: updated.ownership_type ?? 'COMPANY',
          defleeted: Boolean(updated.defleeted),
          condition: updated.condition,
          last_known_mileage: updated.last_known_mileage,
          next_service_due_km: updated.next_service_due_km ?? null,
          active: updated.active,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const highPriority =
        conditionChanged &&
        (updated.condition === 'Accident' ||
          updated.condition === 'Grounded' ||
          oldVehicle.condition === 'Grounded');

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: action,
          priority: highPriority ? 'HIGH' : 'NORMAL',
          title: conditionChanged
            ? `${updated.reg_number} condition: ${updated.condition}`
            : `Vehicle updated: ${updated.reg_number}`,
          body: conditionChanged
            ? `${actor.full_name} changed ${updated.reg_number} (${updated.make_model}) from "${oldVehicle.condition}" to "${updated.condition}".`
            : `${actor.full_name} updated details for ${updated.reg_number} (${updated.make_model}).`,
        },
        { env: c.env, tenantId, roles: ['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER'] }
      );

      if (updated.next_service_due_km !== null && updated.next_service_due_km !== undefined) {
        await checkAndNotifyVehicleServiceDues(c.env.DB, { env: c.env, tenantId });
      }
      await checkAndNotifyPartsTrackingDues(c.env.DB, { env: c.env, tenantId });

      return c.json({ vehicle: updated });
    }
  );

  app.delete(
    '/vehicles/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid vehicle ID.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Vehicle not found.' }, 404);
      }

      const oldVehicle = mapVehicleRow(existingRow);

      const openTrip = await c.env.DB.prepare(
        "SELECT id, trip_type FROM trips WHERE vehicle_id = ? AND tenant_id = ? AND status = 'OPEN' LIMIT 1"
      )
        .bind(id, tenantId)
        .first<{ id: number; trip_type: string }>();
      if (openTrip) {
        return c.json(
          {
            error: `Cannot delete ${oldVehicle.reg_number} while it is currently on an open ${openTrip.trip_type.toLowerCase()} trip (#${openTrip.id}). Close the trip first.`,
          },
          409
        );
      }

      const activeSubhire = await c.env.DB.prepare(
        "SELECT id FROM subhire_receipts WHERE vehicle_id = ? AND tenant_id = ? AND status = 'ACTIVE' LIMIT 1"
      )
        .bind(id, tenantId)
        .first<{ id: number }>();
      if (activeSubhire) {
        return c.json(
          {
            error: `Cannot delete ${oldVehicle.reg_number} while it has an active subhire intake receipt (#${activeSubhire.id}). Release it back to the owner first.`,
          },
          409
        );
      }

      const { results: tripRows } = await c.env.DB.prepare(
        'SELECT id FROM trips WHERE vehicle_id = ? AND tenant_id = ?'
      )
        .bind(id, tenantId)
        .all<{ id: number }>();
      const tripIds = tripRows.map((r) => Number(r.id));

      if (tripIds.length > 0) {
        const placeholders = tripIds.map(() => '?').join(', ');
        await c.env.DB.prepare(
          `UPDATE notifications SET trip_id = NULL WHERE tenant_id = ? AND trip_id IN (${placeholders})`
        )
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare(
          `DELETE FROM corrections WHERE tenant_id = ? AND target_table IN ('trips', 'trip_out', 'trip_in') AND target_id IN (${placeholders})`
        )
          .bind(tenantId, ...tripIds)
          .run();
      }

      await c.env.DB.prepare('UPDATE trips SET checklist_id = NULL WHERE vehicle_id = ? AND tenant_id = ?')
        .bind(id, tenantId)
        .run();
      await c.env.DB.prepare('UPDATE subhire_receipts SET checklist_id = NULL WHERE vehicle_id = ? AND tenant_id = ?')
        .bind(id, tenantId)
        .run();
      await c.env.DB.prepare('DELETE FROM checklists WHERE vehicle_id = ? AND tenant_id = ?').bind(id, tenantId).run();
      await c.env.DB.prepare('DELETE FROM subhire_receipts WHERE vehicle_id = ? AND tenant_id = ?').bind(id, tenantId).run();

      if (tripIds.length > 0) {
        const placeholders = tripIds.map(() => '?').join(', ');
        await c.env.DB.prepare(`DELETE FROM trip_in WHERE tenant_id = ? AND trip_id IN (${placeholders})`)
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare(`DELETE FROM trip_out WHERE tenant_id = ? AND trip_id IN (${placeholders})`)
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare('DELETE FROM trips WHERE vehicle_id = ? AND tenant_id = ?').bind(id, tenantId).run();
      }

      await c.env.DB.prepare('DELETE FROM vehicle_parts_tracking WHERE vehicle_id = ? AND tenant_id = ?')
        .bind(id, tenantId)
        .run();
      await c.env.DB.prepare('UPDATE parts_inventory SET vehicle_id = NULL WHERE vehicle_id = ? AND tenant_id = ?')
        .bind(id, tenantId)
        .run();
      await c.env.DB.prepare('DELETE FROM vehicle_maintenance_logs WHERE vehicle_id = ? AND tenant_id = ?')
        .bind(id, tenantId)
        .run();
      await c.env.DB.prepare('DELETE FROM garage_visits WHERE vehicle_id = ? AND tenant_id = ?').bind(id, tenantId).run();
      await c.env.DB.prepare('DELETE FROM parts_purchase_requests WHERE vehicle_id = ? AND tenant_id = ?')
        .bind(id, tenantId)
        .run();
      await c.env.DB.prepare('DELETE FROM vehicles WHERE id = ? AND tenant_id = ?').bind(id, tenantId).run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'VEHICLE_DELETED',
        entity: 'vehicles',
        entityId: id,
        oldValue: {
          reg_number: oldVehicle.reg_number,
          vehicle_type: oldVehicle.vehicle_type,
          vehicle_class: oldVehicle.vehicle_class,
          make_model: oldVehicle.make_model,
          condition: oldVehicle.condition,
          last_known_mileage: oldVehicle.last_known_mileage,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'VEHICLE_DELETED',
          priority: 'HIGH',
          title: `Vehicle deleted: ${oldVehicle.reg_number}`,
          body: `${actor.full_name} permanently removed ${oldVehicle.make_model} (${oldVehicle.reg_number}) from the Vehicle Directory.`,
        },
        { env: c.env, tenantId, roles: ['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER'] }
      );

      return c.json({ ok: true, deleted_id: id, reg_number: oldVehicle.reg_number });
    }
  );

  // ---------------- DRIVERS DIRECTORY ----------------
  app.get('/drivers', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const isDriverRole = actor.role === 'DRIVER';
    const canSeeMissingWarnings =
      actor.role === 'ADMIN' || actor.role === 'SUPERVISOR' || actor.role === 'FLEET_MANAGER';

    const q = (c.req.query('q') || '').trim().toLowerCase();
    const status = (c.req.query('status') || '').trim();
    const expiringOnly = !isDriverRole && c.req.query('expiring') === '1';
    const includeInactive = !isDriverRole && c.req.query('includeInactive') === '1';
    const page = Math.max(1, Number(c.req.query('page') || 1));
    const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') || 25)));
    const offset = (page - 1) * limit;

    const clauses: string[] = ['d.tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (!includeInactive) {
      clauses.push('d.active = 1');
    }
    if (q) {
      if (isDriverRole) {
        // Signed-in Drivers may only search by driver full name (prevents PII search oracle)
        clauses.push('LOWER(d.full_name) LIKE ?');
        params.push(`%${q}%`);
      } else {
        clauses.push(
          "(LOWER(d.full_name) LIKE ? OR LOWER(COALESCE(d.licence_number, '')) LIKE ? OR LOWER(COALESCE(d.licence_code, '')) LIKE ? OR LOWER(d.phone) LIKE ? OR LOWER(COALESCE(d.ddc_number, '')) LIKE ? OR LOWER(COALESCE(d.retest_cert_number, '')) LIKE ? OR LOWER(COALESCE(d.medical_cert_number, '')) LIKE ?)"
        );
        const like = `%${q}%`;
        params.push(like, like, like, like, like, like, like);
      }
    }
    if (status === 'Available') {
      clauses.push('ot.id IS NULL');
    } else if (status === 'Out on Hire') {
      clauses.push("ot.trip_type = 'HIRE'");
    } else if (status === 'Out on Errand') {
      clauses.push("ot.trip_type = 'ERRAND'");
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;

    const { results } = await c.env.DB.prepare(
      `${DRIVER_LIST_SELECT_SQL}
       ${whereSql}
       ORDER BY d.active DESC, d.full_name ASC`
    )
      .bind(...params)
      .all<Record<string, unknown>>();

    if (isDriverRole) {
      const redactedDrivers: Driver[] = results.map((r) => ({
        id: Number(r.id),
        full_name: String(r.full_name),
        licence_number: null,
        licence_code: null,
        phone: '',
        address: '',
        licence_expiry: null,
        has_licence_document: false,
        ddc_number: null,
        has_ddc_document: false,
        retest_cert_number: null,
        has_retest_document: false,
        medical_cert_number: null,
        has_medical_document: false,
        active: Number(r.active) === 1,
        created_at: String(r.created_at),
        created_by: null,
        derived_status: toDerivedStatus(r.open_trip_type),
        open_trip_id: r.open_trip_id ? Number(r.open_trip_id) : null,
        licence_status: 'NONE',
        days_to_expiry: null,
      }));
      const paginated = redactedDrivers.slice(offset, offset + limit);
      return c.json({
        items: paginated,
        total: redactedDrivers.length,
        expiringCount: 0,
        missingDocsCount: 0,
        page,
        limit,
      });
    }

    const isAdmin = actor.role === 'ADMIN';
    const allMapped = results.map((r) =>
      mapDriverRow(r, {
        includeDocuments: false,
        includeMissingWarning: canSeeMissingWarnings,
        includeCredentialFlag: isAdmin,
      })
    );
    const expiringCount = allMapped.filter(
      (d) => d.active && (d.licence_status === 'EXPIRING_SOON' || d.licence_status === 'EXPIRED')
    ).length;
    const missingDocsCount = canSeeMissingWarnings
      ? allMapped.filter((d) => d.active && (d.missing_documents?.length ?? 0) > 0).length
      : undefined;

    const filtered = expiringOnly
      ? allMapped.filter(
          (d) => d.licence_status === 'EXPIRING_SOON' || d.licence_status === 'EXPIRED'
        )
      : allMapped;

    const paginated = filtered.slice(offset, offset + limit);

    return c.json({
      items: paginated,
      total: filtered.length,
      expiringCount,
      missingDocsCount,
      page,
      limit,
    });
  });

  app.get('/drivers/:id', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const canSeeMissingWarnings =
      actor.role === 'ADMIN' || actor.role === 'SUPERVISOR' || actor.role === 'FLEET_MANAGER';
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Invalid driver ID.' }, 400);
    }

    if (actor.role === 'DRIVER' && actor.driver_id !== id) {
      return c.json(
        { error: "Drivers cannot view another driver's personal details." },
        403
      );
    }

    const row = await c.env.DB.prepare(`${DRIVER_DETAIL_SELECT_SQL} WHERE d.id = ? AND d.tenant_id = ?`)
      .bind(id, tenantId)
      .first<Record<string, unknown>>();
    if (!row) {
      return c.json({ error: 'Driver not found.' }, 404);
    }

    const { results: trips } = await c.env.DB.prepare(
      `SELECT
         t.id, t.trip_type, t.status, t.client_name, t.destination, t.days_hired, t.expected_return_date,
         COALESCE(t.checklist_id, (
           SELECT c2.id FROM checklists c2
           WHERE c2.trip_id = t.id AND c2.tenant_id = t.tenant_id AND c2.deleted_at IS NULL
           ORDER BY c2.id DESC LIMIT 1
         )) AS checklist_id,
         chk.status AS checklist_status,
         v.reg_number, v.make_model,
         tout.out_at,
         tin.in_at, tin.total_mileage
       FROM trips t
       JOIN vehicles v ON v.id = t.vehicle_id AND v.tenant_id = t.tenant_id
       LEFT JOIN trip_out tout ON tout.trip_id = t.id AND tout.tenant_id = t.tenant_id
       LEFT JOIN trip_in tin ON tin.trip_id = t.id AND tin.tenant_id = t.tenant_id
       LEFT JOIN checklists chk ON chk.id = COALESCE(t.checklist_id, (
         SELECT c2.id FROM checklists c2
         WHERE c2.trip_id = t.id AND c2.tenant_id = t.tenant_id AND c2.deleted_at IS NULL
         ORDER BY c2.id DESC LIMIT 1
       )) AND chk.tenant_id = t.tenant_id AND chk.deleted_at IS NULL
       WHERE t.driver_id = ? AND t.tenant_id = ?
       ORDER BY t.id DESC
       LIMIT 30`
    )
      .bind(id, tenantId)
      .all<Record<string, unknown>>();

    return c.json({
      driver: mapDriverRow(row, {
        includeDocuments: true,
        includeMissingWarning: canSeeMissingWarnings,
        includeCredentialFlag: actor.role === 'ADMIN',
      }),
      trips,
    });
  });

  // ---------------- DRIVER TEMPORARY LOGIN CREDENTIALS HANDOFF (ADMIN ONLY) ----------------
  app.get(
    '/drivers/:id/credentials',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const driverId = Number(c.req.param('id'));
      if (!Number.isInteger(driverId) || driverId <= 0) {
        return c.json({ error: 'Invalid driver ID.' }, 400);
      }

      const driverRow = await c.env.DB.prepare(
        'SELECT id, full_name, user_id FROM drivers WHERE id = ? AND tenant_id = ?'
      )
        .bind(driverId, tenantId)
        .first<{ id: number; full_name: string; user_id: number | null }>();
      if (!driverRow) {
        return c.json({ error: 'Driver not found.' }, 404);
      }

      const userRow = await c.env.DB.prepare(
        `SELECT id, username, full_name, must_change_pin, temp_pin_enc
         FROM users
         WHERE tenant_id = ? AND (driver_id = ? OR id = ?)
         ORDER BY id DESC
         LIMIT 1`
      )
        .bind(tenantId, driverId, driverRow.user_id ?? -1)
        .first<{
          id: number;
          username: string;
          full_name: string;
          must_change_pin: number;
          temp_pin_enc: string | null;
        }>();

      if (!userRow) {
        return c.json({ error: 'No login credential has been created for this driver yet.' }, 404);
      }

      if (Number(userRow.must_change_pin) !== 1 || !userRow.temp_pin_enc) {
        return c.json(
          {
            error:
              'Temporary credentials are no longer visible because this driver has already logged in and changed their personal PIN/password.',
          },
          410
        );
      }

      const secret =
        deps.getSessionSecret?.(c.env) ??
        c.env.SESSION_SECRET ??
        'dev-only-fleet-secure-secret-change-in-prod';
      const tempPin = await decryptTempSecret(userRow.temp_pin_enc, secret);
      if (!tempPin) {
        return c.json(
          { error: 'Temporary PIN is unavailable. Reset the driver account PIN in Settings if needed.' },
          410
        );
      }

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'DRIVER_TEMP_CREDENTIALS_VIEWED',
        entity: 'drivers',
        entityId: driverId,
        newValue: { username: userRow.username, user_id: userRow.id },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({
        credentials: {
          driver_id: driverId,
          full_name: driverRow.full_name,
          username: userRow.username,
          temp_pin: tempPin,
        },
      });
    }
  );

  app.post(
    '/drivers',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      let body: {
        full_name?: string;
        licence_number?: string | null;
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
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const fullName = (body.full_name || '').trim();
      const rawLicence = normalizeDriverLicenceNumber(body.licence_number);
      const licenceNumber = rawLicence ? rawLicence.toUpperCase() : null;
      const licCodeCheck = validateDriverLicenceCode(body.licence_code);
      if (!licCodeCheck.ok) return c.json({ error: licCodeCheck.error }, 400);
      const licenceCode = licCodeCheck.value;
      const phone = (body.phone || '').trim();
      const address = (body.address || '').trim();
      const licenceExpiry = body.licence_expiry ? String(body.licence_expiry).trim() : null;
      const ddcNumber = body.ddc_number ? String(body.ddc_number).trim().toUpperCase() || null : null;
      const retestCertNumber = body.retest_cert_number
        ? String(body.retest_cert_number).trim().toUpperCase() || null
        : null;
      const medicalCertNumber = body.medical_cert_number
        ? String(body.medical_cert_number).trim().toUpperCase() || null
        : null;

      const tenantId = actor.tenant_id ?? 1;
      if (!fullName || fullName.length < 2) {
        return c.json({ error: 'Enter the driver’s full name.' }, 400);
      }
      if (!licenceNumber || licenceNumber.length < 2) {
        return c.json({ error: "Enter the driver's licence number (at least 2 characters)." }, 400);
      }
      if (phone && phone.length < 5) {
        return c.json({ error: 'Contact phone number must be at least 5 characters when provided.' }, 400);
      }
      if (licenceExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(licenceExpiry)) {
        return c.json({ error: 'Licence expiry date must be in YYYY-MM-DD format.' }, 400);
      }

      const licDoc = validateDocumentDataUrl(body.licence_document, "Driver's Licence document");
      if (!licDoc.ok) return c.json({ error: licDoc.error }, 400);
      const ddcDoc = validateDocumentDataUrl(body.ddc_document, 'Defensive Driving Certificate');
      if (!ddcDoc.ok) return c.json({ error: ddcDoc.error }, 400);
      const retestDoc = validateDocumentDataUrl(body.retest_document, 'Retest Certificate');
      if (!retestDoc.ok) return c.json({ error: retestDoc.error }, 400);
      const medDoc = validateDocumentDataUrl(body.medical_document, 'Medical Certificate');
      if (!medDoc.ok) return c.json({ error: medDoc.error }, 400);

      const existing = await c.env.DB.prepare(
        `SELECT id FROM drivers WHERE tenant_id = ? AND UPPER(licence_number) = ? AND licence_number NOT LIKE '${UNRECORDED_LICENCE_PREFIX}%'`
      )
        .bind(tenantId, licenceNumber)
        .first<{ id: number }>();
      if (existing) {
        return c.json(
          { error: `A driver with licence number "${licenceNumber}" is already registered.` },
          409
        );
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO drivers (
           tenant_id, full_name, licence_number, licence_code, phone, address, licence_expiry,
           licence_document, ddc_number, ddc_document,
           retest_cert_number, retest_document,
           medical_cert_number, medical_document,
           active, created_by
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
        .bind(
          tenantId,
          fullName,
          licenceNumber,
          licenceCode,
          phone,
          address,
          licenceExpiry,
          licDoc.value,
          ddcNumber,
          ddcDoc.value,
          retestCertNumber,
          retestDoc.value,
          medicalCertNumber,
          medDoc.value,
          actor.id
        )
        .run();

      const newId = res.meta.last_row_id;
      const createdRow = await c.env.DB.prepare(`${DRIVER_DETAIL_SELECT_SQL} WHERE d.id = ? AND d.tenant_id = ?`)
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const created = mapDriverRow(createdRow!, {
        includeDocuments: true,
        includeMissingWarning: true,
      });

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'DRIVER_CREATED',
        entity: 'drivers',
        entityId: newId,
        newValue: {
          full_name: created.full_name,
          licence_number: created.licence_number,
          licence_code: created.licence_code,
          phone: created.phone,
          address: created.address,
          licence_expiry: created.licence_expiry,
          ddc_number: created.ddc_number,
          retest_cert_number: created.retest_cert_number,
          medical_cert_number: created.medical_cert_number,
          has_licence_document: created.has_licence_document,
          has_ddc_document: created.has_ddc_document,
          has_retest_document: created.has_retest_document,
          has_medical_document: created.has_medical_document,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'DRIVER_CREATED',
          priority: created.licence_status === 'EXPIRED' ? 'HIGH' : 'NORMAL',
          title: `Driver added: ${created.full_name}`,
          body: `${actor.full_name} added driver ${created.full_name} (Licence ${created.licence_number}).`,
        },
        { env: c.env, tenantId }
      );

      return c.json({ driver: created }, 201);
    }
  );

  app.patch(
    '/drivers/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid driver ID.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(`${DRIVER_DETAIL_SELECT_SQL} WHERE d.id = ? AND d.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Driver not found.' }, 404);
      }

      const oldDriver = mapDriverRow(existingRow, {
        includeDocuments: true,
        includeMissingWarning: true,
      });

      let body: {
        full_name?: string;
        licence_number?: string | null;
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
        active?: boolean;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const nextName = body.full_name !== undefined ? body.full_name.trim() : oldDriver.full_name;
      const parsedPatchLicence =
        body.licence_number !== undefined
          ? normalizeDriverLicenceNumber(body.licence_number)
          : oldDriver.licence_number;
      const nextLicence = parsedPatchLicence ? parsedPatchLicence.toUpperCase() : null;
      let nextLicenceCode = oldDriver.licence_code ?? null;
      if (body.licence_code !== undefined) {
        const licCodeCheck = validateDriverLicenceCode(body.licence_code);
        if (!licCodeCheck.ok) return c.json({ error: licCodeCheck.error }, 400);
        nextLicenceCode = licCodeCheck.value;
      }
      const nextPhone = body.phone !== undefined ? body.phone.trim() : oldDriver.phone;
      const nextAddress = body.address !== undefined ? body.address.trim() : oldDriver.address;
      const nextExpiry =
        body.licence_expiry !== undefined
          ? body.licence_expiry
            ? String(body.licence_expiry).trim()
            : null
          : oldDriver.licence_expiry;
      const nextDdcNumber =
        body.ddc_number !== undefined
          ? body.ddc_number
            ? String(body.ddc_number).trim().toUpperCase() || null
            : null
          : oldDriver.ddc_number;
      const nextRetestNumber =
        body.retest_cert_number !== undefined
          ? body.retest_cert_number
            ? String(body.retest_cert_number).trim().toUpperCase() || null
            : null
          : oldDriver.retest_cert_number;
      const nextMedicalNumber =
        body.medical_cert_number !== undefined
          ? body.medical_cert_number
            ? String(body.medical_cert_number).trim().toUpperCase() || null
            : null
          : oldDriver.medical_cert_number;
      const nextActive = body.active !== undefined ? Boolean(body.active) : oldDriver.active;

      if (!nextName || nextName.length < 2) {
        return c.json({ error: 'Enter the driver’s full name.' }, 400);
      }
      if (body.licence_number !== undefined && (!nextLicence || nextLicence.length < 2)) {
        return c.json({ error: "Driving licence number is required (at least 2 characters)." }, 400);
      }
      if (nextLicence && nextLicence.length < 2) {
        return c.json({ error: 'Licence number must be at least 2 characters.' }, 400);
      }
      if (nextPhone && nextPhone.length < 5) {
        return c.json({ error: 'Contact phone number must be at least 5 characters when provided.' }, 400);
      }
      if (nextExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(nextExpiry)) {
        return c.json({ error: 'Licence expiry date must be in YYYY-MM-DD format.' }, 400);
      }
      if (!nextActive && oldDriver.open_trip_id) {
        return c.json(
          {
            error: `Cannot disable ${oldDriver.full_name} while they are currently ${oldDriver.derived_status}. Close the trip first.`,
          },
          400
        );
      }

      const docUpdates: Array<[string, string | null]> = [];
      if (body.licence_document !== undefined) {
        const res = validateDocumentDataUrl(body.licence_document, "Driver's Licence document");
        if (!res.ok) return c.json({ error: res.error }, 400);
        docUpdates.push(['licence_document', res.value]);
      }
      if (body.ddc_document !== undefined) {
        const res = validateDocumentDataUrl(body.ddc_document, 'Defensive Driving Certificate');
        if (!res.ok) return c.json({ error: res.error }, 400);
        docUpdates.push(['ddc_document', res.value]);
      }
      if (body.retest_document !== undefined) {
        const res = validateDocumentDataUrl(body.retest_document, 'Retest Certificate');
        if (!res.ok) return c.json({ error: res.error }, 400);
        docUpdates.push(['retest_document', res.value]);
      }
      if (body.medical_document !== undefined) {
        const res = validateDocumentDataUrl(body.medical_document, 'Medical Certificate');
        if (!res.ok) return c.json({ error: res.error }, 400);
        docUpdates.push(['medical_document', res.value]);
      }

      if (nextLicence && nextLicence !== oldDriver.licence_number) {
        const dup = await c.env.DB.prepare(
          `SELECT id FROM drivers WHERE tenant_id = ? AND UPPER(licence_number) = ? AND id != ? AND licence_number NOT LIKE '${UNRECORDED_LICENCE_PREFIX}%'`
        )
          .bind(tenantId, nextLicence, id)
          .first<{ id: number }>();
        if (dup) {
          return c.json(
            { error: `Licence number "${nextLicence}" belongs to another driver.` },
            409
          );
        }
      }

      const setFragments = [
        'full_name = ?',
        'licence_number = ?',
        'licence_code = ?',
        'phone = ?',
        'address = ?',
        'licence_expiry = ?',
        'ddc_number = ?',
        'retest_cert_number = ?',
        'medical_cert_number = ?',
        'active = ?',
        ...docUpdates.map(([col]) => `${col} = ?`),
      ];
      const updateSql = `UPDATE drivers SET ${setFragments.join(', ')} WHERE id = ? AND tenant_id = ?`;
      const runUpdate = async (licVal: string | null) =>
        c.env.DB.prepare(updateSql)
          .bind(
            nextName,
            licVal,
            nextLicenceCode,
            nextPhone,
            nextAddress,
            nextExpiry,
            nextDdcNumber,
            nextRetestNumber,
            nextMedicalNumber,
            nextActive ? 1 : 0,
            ...docUpdates.map(([, val]) => val),
            id,
            tenantId
          )
          .run();

      try {
        await runUpdate(nextLicence);
      } catch (err) {
        if (nextLicence === null && isNotNullLicenceError(err)) {
          await runUpdate(makeUnrecordedLicenceSentinel());
        } else {
          throw err;
        }
      }

      const updatedRow = await c.env.DB.prepare(`${DRIVER_DETAIL_SELECT_SQL} WHERE d.id = ? AND d.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const updated = mapDriverRow(updatedRow!, {
        includeDocuments: true,
        includeMissingWarning: true,
      });

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'DRIVER_UPDATED',
        entity: 'drivers',
        entityId: id,
        oldValue: {
          full_name: oldDriver.full_name,
          licence_number: oldDriver.licence_number,
          licence_code: oldDriver.licence_code,
          phone: oldDriver.phone,
          address: oldDriver.address,
          licence_expiry: oldDriver.licence_expiry,
          ddc_number: oldDriver.ddc_number,
          retest_cert_number: oldDriver.retest_cert_number,
          medical_cert_number: oldDriver.medical_cert_number,
          has_licence_document: oldDriver.has_licence_document,
          has_ddc_document: oldDriver.has_ddc_document,
          has_retest_document: oldDriver.has_retest_document,
          has_medical_document: oldDriver.has_medical_document,
          active: oldDriver.active,
        },
        newValue: {
          full_name: updated.full_name,
          licence_number: updated.licence_number,
          licence_code: updated.licence_code,
          phone: updated.phone,
          address: updated.address,
          licence_expiry: updated.licence_expiry,
          ddc_number: updated.ddc_number,
          retest_cert_number: updated.retest_cert_number,
          medical_cert_number: updated.medical_cert_number,
          has_licence_document: updated.has_licence_document,
          has_ddc_document: updated.has_ddc_document,
          has_retest_document: updated.has_retest_document,
          has_medical_document: updated.has_medical_document,
          active: updated.active,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'DRIVER_UPDATED',
          priority: 'NORMAL',
          title: `Driver updated: ${updated.full_name}`,
          body: `${actor.full_name} updated details for driver ${updated.full_name} (${
            updated.licence_number ?? 'No licence recorded'
          }).`,
        },
        { env: c.env, tenantId }
      );

      return c.json({ driver: updated });
    }
  );

  app.delete(
    '/drivers/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid driver ID.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(`${DRIVER_DETAIL_SELECT_SQL} WHERE d.id = ? AND d.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Driver not found.' }, 404);
      }

      const oldDriver = mapDriverRow(existingRow, {
        includeDocuments: false,
        includeMissingWarning: false,
      });

      const openTrip = await c.env.DB.prepare(
        "SELECT id, trip_type FROM trips WHERE driver_id = ? AND tenant_id = ? AND status = 'OPEN' LIMIT 1"
      )
        .bind(id, tenantId)
        .first<{ id: number; trip_type: string }>();
      if (openTrip) {
        return c.json(
          {
            error: `Cannot delete ${oldDriver.full_name} while they are currently on an open ${openTrip.trip_type.toLowerCase()} trip (#${openTrip.id}). Close the trip first.`,
          },
          409
        );
      }

      await c.env.DB.prepare('UPDATE users SET driver_id = NULL WHERE driver_id = ? AND tenant_id = ?')
        .bind(id, tenantId)
        .run();

      const { results: tripRows } = await c.env.DB.prepare(
        'SELECT id FROM trips WHERE driver_id = ? AND tenant_id = ?'
      )
        .bind(id, tenantId)
        .all<{ id: number }>();
      const tripIds = tripRows.map((r) => Number(r.id));

      if (tripIds.length > 0) {
        const placeholders = tripIds.map(() => '?').join(', ');
        await c.env.DB.prepare(
          `UPDATE notifications SET trip_id = NULL WHERE tenant_id = ? AND trip_id IN (${placeholders})`
        )
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare(
          `UPDATE checklists SET trip_id = NULL WHERE tenant_id = ? AND trip_id IN (${placeholders})`
        )
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare(
          `DELETE FROM corrections WHERE tenant_id = ? AND target_table IN ('trips', 'trip_out', 'trip_in') AND target_id IN (${placeholders})`
        )
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare(`DELETE FROM trip_in WHERE tenant_id = ? AND trip_id IN (${placeholders})`)
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare(`DELETE FROM trip_out WHERE tenant_id = ? AND trip_id IN (${placeholders})`)
          .bind(tenantId, ...tripIds)
          .run();
        await c.env.DB.prepare('DELETE FROM trips WHERE driver_id = ? AND tenant_id = ?').bind(id, tenantId).run();
      }

      await c.env.DB.prepare('DELETE FROM drivers WHERE id = ? AND tenant_id = ?').bind(id, tenantId).run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'DRIVER_DELETED',
        entity: 'drivers',
        entityId: id,
        oldValue: {
          full_name: oldDriver.full_name,
          licence_number: oldDriver.licence_number,
          phone: oldDriver.phone,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'DRIVER_DELETED',
          priority: 'HIGH',
          title: `Driver deleted: ${oldDriver.full_name}`,
          body: `${actor.full_name} permanently removed driver ${oldDriver.full_name} from the Drivers Directory.`,
        },
        { env: c.env, tenantId, roles: ['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER'] }
      );

      return c.json({ ok: true, deleted_id: id, full_name: oldDriver.full_name });
    }
  );
}
