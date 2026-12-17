import type { Hono } from 'hono';
import {
  VEHICLE_CONDITIONS,
  VEHICLE_TYPE_TO_CLASS,
  type ExternalGarage,
  type FleetMaintenanceOverview,
  type GarageApprovalStatus,
  type GarageVisit,
  type GarageVisitStatus,
  type GarageVisitWorkflowStage,
  type MaintenanceRecordType,
  type NextServiceStatus,
  type PartDueState,
  type PartTrackingStatus,
  type PartsInventoryCategory,
  type PartsInventoryItem,
  type PartsPurchaseRequest,
  type PartsPurchaseStatus,
  type UserPublic,
  type Vehicle,
  type VehicleCondition,
  type VehicleMaintenanceLog,
  type VehiclePartTrackingItem,
  type VehicleServiceDueSummary,
} from '../shared/types';
import { recordAudit } from './audit';
import {
  VEHICLE_SELECT_SQL,
  mapVehicleRow,
  validateDocumentDataUrl,
  type RouteAuthDeps,
} from './directories';
import {
  checkAndNotifyPartsTrackingDues,
  checkAndNotifyVehicleServiceDues,
  notifyManagersInApp,
} from './notifications';
import type { AppEnv } from './types';

function isValidIsoDate(val: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const parsed = new Date(`${val}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime());
}

function parseOptionalCost(raw: unknown, label: string): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: null };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${label} must be 0 or greater.` };
  }
  return { ok: true, value: Math.round(num * 100) / 100 };
}

function parseOptionalIntKm(raw: unknown, label: string): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: null };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    return { ok: false, error: `${label} must be a whole number 0 or greater.` };
  }
  return { ok: true, value: num };
}

function computeNextServiceStatus(
  lastKnownMileage: number,
  nextServiceDueKm: number | null
): { remaining_km: number | null; service_due_status: NextServiceStatus } {
  if (nextServiceDueKm === null || nextServiceDueKm === undefined) {
    return { remaining_km: null, service_due_status: 'UNSET' };
  }
  const remaining = nextServiceDueKm - lastKnownMileage;
  if (remaining <= 0) {
    return { remaining_km: remaining, service_due_status: 'OVERDUE' };
  }
  if (remaining <= 1000) {
    return { remaining_km: remaining, service_due_status: 'DUE_SOON' };
  }
  return { remaining_km: remaining, service_due_status: 'OK' };
}

function mapMaintenanceLogRow(row: Record<string, unknown>): VehicleMaintenanceLog {
  return {
    id: Number(row.id),
    vehicle_id: Number(row.vehicle_id),
    reg_number: String(row.reg_number),
    make_model: String(row.make_model),
    record_type: row.record_type as MaintenanceRecordType,
    service_date: String(row.service_date),
    odometer_km: Number(row.odometer_km),
    summary: String(row.summary),
    details: String(row.details ?? ''),
    workshop_name: String(row.workshop_name ?? ''),
    cost: row.cost !== null && row.cost !== undefined ? Number(row.cost) : null,
    next_service_due_km:
      row.next_service_due_km !== null && row.next_service_due_km !== undefined
        ? Number(row.next_service_due_km)
        : null,
    created_by: row.created_by ? Number(row.created_by) : null,
    created_by_name: row.created_by_name ? String(row.created_by_name) : undefined,
    created_at: String(row.created_at),
  };
}

function deriveGarageWorkflowStage(
  approvalStatus: GarageApprovalStatus,
  visitStatus: GarageVisitStatus
): GarageVisitWorkflowStage {
  if (approvalStatus === 'REJECTED') return 'REJECTED';
  if (visitStatus === 'CANCELLED') return 'CANCELLED';
  if (approvalStatus === 'PENDING_APPROVAL') return 'PENDING';
  if (visitStatus === 'IN_GARAGE') return 'GARAGE_SERVICE_IN_PROGRESS';
  if (visitStatus === 'COMPLETED') return 'DONE_AND_BACK_TO_OFFICE';
  return 'APPROVED_BY_ADMIN';
}

function mapExternalGarageRow(row: Record<string, unknown>): ExternalGarage {
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    name: String(row.name),
    address: String(row.address ?? ''),
    contact_number: String(row.contact_number ?? ''),
    contact_person: String(row.contact_person ?? ''),
    location: String(row.location ?? ''),
    specialty: String(row.specialty ?? ''),
    notes: String(row.notes ?? ''),
    active: Number(row.active ?? 1) === 1,
    created_by: row.created_by !== null && row.created_by !== undefined ? Number(row.created_by) : null,
    created_at: String(row.created_at),
  };
}

function mapGarageVisitRow(row: Record<string, unknown>): GarageVisit {
  const approvalStatus = row.approval_status as GarageApprovalStatus;
  const visitStatus = row.visit_status as GarageVisitStatus;
  return {
    id: Number(row.id),
    vehicle_id: Number(row.vehicle_id),
    reg_number: String(row.reg_number),
    make_model: String(row.make_model),
    garage_id: row.garage_id !== null && row.garage_id !== undefined ? Number(row.garage_id) : null,
    garage_name: row.garage_name ? String(row.garage_name) : null,
    garage_location: row.garage_location ? String(row.garage_location) : null,
    garage_contact_person: row.garage_contact_person ? String(row.garage_contact_person) : null,
    garage_contact_number: row.garage_contact_number ? String(row.garage_contact_number) : null,
    visit_date: String(row.visit_date),
    workshop_name: String(row.workshop_name),
    reason: String(row.reason),
    odometer_km: Number(row.odometer_km),
    estimated_cost:
      row.estimated_cost !== null && row.estimated_cost !== undefined
        ? Number(row.estimated_cost)
        : null,
    actual_cost:
      row.actual_cost !== null && row.actual_cost !== undefined ? Number(row.actual_cost) : null,
    approval_status: approvalStatus,
    visit_status: visitStatus,
    workflow_stage: deriveGarageWorkflowStage(approvalStatus, visitStatus),
    notes: String(row.notes ?? ''),
    requested_by: row.requested_by ? Number(row.requested_by) : null,
    requested_by_name: row.requested_by_name ? String(row.requested_by_name) : undefined,
    approved_by: row.approved_by ? Number(row.approved_by) : null,
    approved_by_name: row.approved_by_name ? String(row.approved_by_name) : undefined,
    approved_at: row.approved_at ? String(row.approved_at) : null,
    approval_notes: String(row.approval_notes ?? ''),
    created_at: String(row.created_at),
  };
}

function mapPartsRequestRow(row: Record<string, unknown>): PartsPurchaseRequest {
  return {
    id: Number(row.id),
    request_date: String(row.request_date),
    vehicle_id: Number(row.vehicle_id),
    reg_number: String(row.reg_number),
    make_model: String(row.make_model),
    parts_required: String(row.parts_required),
    is_full_service_kit: Number(row.is_full_service_kit) === 1,
    date_required: String(row.date_required),
    estimated_amount: Number(row.estimated_amount),
    quotation_filename: row.quotation_filename ? String(row.quotation_filename) : null,
    has_quotation_file: Number(row.has_quotation_file ?? 0) === 1,
    status: row.status as PartsPurchaseStatus,
    admin_notes: String(row.admin_notes ?? ''),
    requested_by: row.requested_by ? Number(row.requested_by) : null,
    requested_by_name: row.requested_by_name ? String(row.requested_by_name) : undefined,
    authorized_by: row.authorized_by ? Number(row.authorized_by) : null,
    authorized_by_name: row.authorized_by_name ? String(row.authorized_by_name) : undefined,
    authorized_at: row.authorized_at ? String(row.authorized_at) : null,
    created_at: String(row.created_at),
  };
}

function mapPartsInventoryRow(row: Record<string, unknown>): PartsInventoryItem {
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    part_name: String(row.part_name),
    part_number: String(row.part_number ?? ''),
    category: (row.category === 'VEHICLE_SPECIFIC'
      ? 'VEHICLE_SPECIFIC'
      : 'ORDINARY_STOCK') as PartsInventoryCategory,
    vehicle_id: row.vehicle_id !== null && row.vehicle_id !== undefined ? Number(row.vehicle_id) : null,
    reg_number: row.reg_number ? String(row.reg_number) : null,
    make_model: row.make_model ? String(row.make_model) : null,
    quantity_on_hand: Number(row.quantity_on_hand ?? 0),
    unit: String(row.unit ?? 'pcs'),
    unit_cost:
      row.unit_cost !== null && row.unit_cost !== undefined ? Number(row.unit_cost) : null,
    supplier: String(row.supplier ?? ''),
    source_request_id:
      row.source_request_id !== null && row.source_request_id !== undefined
        ? Number(row.source_request_id)
        : null,
    notes: String(row.notes ?? ''),
    created_by: row.created_by !== null && row.created_by !== undefined ? Number(row.created_by) : null,
    created_by_name: row.created_by_name ? String(row.created_by_name) : undefined,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function mapPartTrackingRow(row: Record<string, unknown>): VehiclePartTrackingItem {
  const installedOdo = Number(row.installed_odometer_km);
  const serviceInterval = Number(row.service_interval_km);
  const dueOdo = Number(row.due_odometer_km);
  const currentMileage = Number(row.current_mileage_km ?? installedOdo);
  const status = (row.status === 'REPLACED' ? 'REPLACED' : 'ACTIVE') as PartTrackingStatus;
  const kmTravelled = Math.max(0, currentMileage - installedOdo);
  const remainingKm = dueOdo - currentMileage;
  let dueState: PartDueState = 'OK';
  if (status === 'REPLACED') {
    dueState = 'REPLACED';
  } else if (remainingKm <= 0) {
    dueState = 'OVERDUE';
  } else if (remainingKm <= 1000) {
    dueState = 'DUE_SOON';
  }

  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    vehicle_id: Number(row.vehicle_id),
    reg_number: String(row.reg_number),
    make_model: String(row.make_model),
    vehicle_type: String(row.vehicle_type ?? ''),
    current_mileage_km: currentMileage,
    part_id: row.part_id !== null && row.part_id !== undefined ? Number(row.part_id) : null,
    part_name: String(row.part_name),
    installed_date: String(row.installed_date),
    installed_odometer_km: installedOdo,
    service_interval_km: serviceInterval,
    due_odometer_km: dueOdo,
    km_travelled: kmTravelled,
    remaining_km: remainingKm,
    due_state: dueState,
    status,
    replaced_at: row.replaced_at ? String(row.replaced_at) : null,
    replaced_odometer_km:
      row.replaced_odometer_km !== null && row.replaced_odometer_km !== undefined
        ? Number(row.replaced_odometer_km)
        : null,
    notified_due_at: row.notified_due_at ? String(row.notified_due_at) : null,
    notes: String(row.notes ?? ''),
    created_by: row.created_by !== null && row.created_by !== undefined ? Number(row.created_by) : null,
    created_by_name: row.created_by_name ? String(row.created_by_name) : undefined,
    created_at: String(row.created_at),
  };
}

const LOG_SELECT_SQL = `
  SELECT
    l.*,
    v.reg_number,
    v.make_model,
    u.full_name AS created_by_name
  FROM vehicle_maintenance_logs l
  JOIN vehicles v ON v.id = l.vehicle_id AND v.tenant_id = l.tenant_id
  LEFT JOIN users u ON u.id = l.created_by AND u.tenant_id = l.tenant_id
`;

const GARAGE_SELECT_SQL = `
  SELECT
    g.*,
    v.reg_number,
    v.make_model,
    eg.name AS garage_name,
    eg.location AS garage_location,
    eg.contact_person AS garage_contact_person,
    eg.contact_number AS garage_contact_number,
    ru.full_name AS requested_by_name,
    au.full_name AS approved_by_name
  FROM garage_visits g
  JOIN vehicles v ON v.id = g.vehicle_id AND v.tenant_id = g.tenant_id
  LEFT JOIN external_garages eg ON eg.id = g.garage_id AND eg.tenant_id = g.tenant_id
  LEFT JOIN users ru ON ru.id = g.requested_by AND ru.tenant_id = g.tenant_id
  LEFT JOIN users au ON au.id = g.approved_by AND au.tenant_id = g.tenant_id
`;

const PARTS_LIST_SELECT_SQL = `
  SELECT
    p.id, p.request_date, p.vehicle_id, p.parts_required, p.is_full_service_kit,
    p.date_required, p.estimated_amount, p.quotation_filename, p.status, p.admin_notes,
    p.requested_by, p.authorized_by, p.authorized_at, p.created_at,
    CASE WHEN p.quotation_file IS NOT NULL AND p.quotation_file != '' THEN 1 ELSE 0 END AS has_quotation_file,
    v.reg_number,
    v.make_model,
    ru.full_name AS requested_by_name,
    au.full_name AS authorized_by_name
  FROM parts_purchase_requests p
  JOIN vehicles v ON v.id = p.vehicle_id AND v.tenant_id = p.tenant_id
  LEFT JOIN users ru ON ru.id = p.requested_by AND ru.tenant_id = p.tenant_id
  LEFT JOIN users au ON au.id = p.authorized_by AND au.tenant_id = p.tenant_id
`;

const PARTS_INVENTORY_SELECT_SQL = `
  SELECT
    pi.*,
    v.reg_number,
    v.make_model,
    u.full_name AS created_by_name
  FROM parts_inventory pi
  LEFT JOIN vehicles v ON v.id = pi.vehicle_id AND v.tenant_id = pi.tenant_id
  LEFT JOIN users u ON u.id = pi.created_by AND u.tenant_id = pi.tenant_id
`;

const PARTS_TRACKING_SELECT_SQL = `
  SELECT
    pt.*,
    v.reg_number,
    v.make_model,
    v.vehicle_type,
    v.last_known_mileage AS current_mileage_km,
    u.full_name AS created_by_name
  FROM vehicle_parts_tracking pt
  JOIN vehicles v ON v.id = pt.vehicle_id AND v.tenant_id = pt.tenant_id
  LEFT JOIN users u ON u.id = pt.created_by AND u.tenant_id = pt.tenant_id
`;

export function registerMaintenanceRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, requireRole, getClientIp, getUserAgent } = deps;

  // ---------------- OVERVIEW (ALL AUTHENTICATED ROLES; READ-ONLY FOR DRIVER/SUPERVISOR) ----------------
  app.get('/fleet-maintenance/overview', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const vehicleIdParam = c.req.query('vehicle_id');
    const filterVehicleId = vehicleIdParam ? Number(vehicleIdParam) : null;
    if (vehicleIdParam && (!Number.isInteger(filterVehicleId) || (filterVehicleId ?? 0) <= 0)) {
      return c.json({ error: 'Invalid vehicle filter.' }, 400);
    }

    if (actor.role === 'FLEET_MANAGER' || actor.role === 'ADMIN') {
      await checkAndNotifyVehicleServiceDues(c.env.DB, { env: c.env, tenantId });
      await checkAndNotifyPartsTrackingDues(c.env.DB, { env: c.env, tenantId });
    }

    const whereClause = filterVehicleId ? 'WHERE v.tenant_id = ? AND v.id = ?' : 'WHERE v.tenant_id = ?';
    const filterBind = filterVehicleId ? [tenantId, filterVehicleId] : [tenantId];

    const invWhere = filterVehicleId
      ? "WHERE pi.tenant_id = ? AND (pi.vehicle_id = ? OR pi.category = 'ORDINARY_STOCK')"
      : 'WHERE pi.tenant_id = ?';
    const invBind = filterVehicleId ? [tenantId, filterVehicleId] : [tenantId];

    const trackWhere = filterVehicleId
      ? 'WHERE pt.tenant_id = ? AND pt.vehicle_id = ? AND v.tenant_id = ?'
      : 'WHERE pt.tenant_id = ? AND v.tenant_id = ?';
    const trackBind = filterVehicleId ? [tenantId, filterVehicleId, tenantId] : [tenantId, tenantId];

    const [logsRes, garageRes, externalGaragesRes, partsRes, invRes, trackRes, vehiclesRes] =
      await Promise.all([
        c.env.DB.prepare(
          `${LOG_SELECT_SQL} ${whereClause} AND l.tenant_id = ? ORDER BY l.service_date DESC, l.id DESC LIMIT 200`
        )
          .bind(...filterBind, tenantId)
          .all<Record<string, unknown>>(),
        c.env.DB.prepare(
          `${GARAGE_SELECT_SQL} ${whereClause} AND g.tenant_id = ? ORDER BY g.visit_date DESC, g.id DESC LIMIT 200`
        )
          .bind(...filterBind, tenantId)
          .all<Record<string, unknown>>(),
        c.env.DB.prepare(
          `SELECT * FROM external_garages WHERE tenant_id = ? ORDER BY active DESC, LOWER(name) ASC`
        )
          .bind(tenantId)
          .all<Record<string, unknown>>(),
        c.env.DB.prepare(
          `${PARTS_LIST_SELECT_SQL} ${whereClause} AND p.tenant_id = ? ORDER BY p.request_date DESC, p.id DESC LIMIT 200`
        )
          .bind(...filterBind, tenantId)
          .all<Record<string, unknown>>(),
        c.env.DB.prepare(
          `${PARTS_INVENTORY_SELECT_SQL} ${invWhere} ORDER BY pi.updated_at DESC, pi.id DESC LIMIT 300`
        )
          .bind(...invBind)
          .all<Record<string, unknown>>(),
        c.env.DB.prepare(
          `${PARTS_TRACKING_SELECT_SQL} ${trackWhere} ORDER BY CASE WHEN pt.status = 'ACTIVE' THEN 0 ELSE 1 END ASC, (pt.due_odometer_km - v.last_known_mileage) ASC, pt.id DESC LIMIT 300`
        )
          .bind(...trackBind)
          .all<Record<string, unknown>>(),
        c.env.DB.prepare(
          `SELECT id, reg_number, make_model, vehicle_type, condition, last_known_mileage, next_service_due_km, active
           FROM vehicles
           WHERE tenant_id = ?
           ORDER BY active DESC, reg_number ASC`
        )
          .bind(tenantId)
          .all<Record<string, unknown>>(),
      ]);

    const maintenanceLogs = logsRes.results.map(mapMaintenanceLogRow);
    const garageVisits = garageRes.results.map(mapGarageVisitRow);
    const vehiclesInGarages = garageVisits.filter(
      (g) => g.approval_status === 'APPROVED' && g.visit_status === 'IN_GARAGE'
    );
    const externalGarages = externalGaragesRes.results.map(mapExternalGarageRow);
    const partsRequests = partsRes.results.map(mapPartsRequestRow);
    const partsInventory = invRes.results.map(mapPartsInventoryRow);
    const partsTracking = trackRes.results.map(mapPartTrackingRow);

    const serviceDues: VehicleServiceDueSummary[] = vehiclesRes.results.map((v) => {
      const mileage = Number(v.last_known_mileage);
      const nextDue =
        v.next_service_due_km !== null && v.next_service_due_km !== undefined
          ? Number(v.next_service_due_km)
          : null;
      const { remaining_km, service_due_status } = computeNextServiceStatus(mileage, nextDue);
      return {
        vehicle_id: Number(v.id),
        reg_number: String(v.reg_number),
        make_model: String(v.make_model),
        vehicle_type: String(v.vehicle_type),
        condition: v.condition as VehicleCondition,
        last_known_mileage: mileage,
        next_service_due_km: nextDue,
        remaining_km,
        service_due_status,
        active: Number(v.active) === 1,
      };
    });

    const filteredServiceDues = filterVehicleId
      ? serviceDues.filter((s) => s.vehicle_id === filterVehicleId)
      : serviceDues;

    const serviceOverdueCount = filteredServiceDues.filter(
      (s) => s.active && s.service_due_status === 'OVERDUE'
    ).length;
    const serviceDueSoonCount = filteredServiceDues.filter(
      (s) => s.active && s.service_due_status === 'DUE_SOON'
    ).length;
    const partsTrackingOverdueCount = partsTracking.filter(
      (t) => t.status === 'ACTIVE' && t.due_state === 'OVERDUE'
    ).length;
    const partsTrackingDueCount = partsTracking.filter(
      (t) => t.status === 'ACTIVE' && (t.due_state === 'OVERDUE' || t.due_state === 'DUE_SOON')
    ).length;

    const summary: FleetMaintenanceOverview['summary'] = {
      totalLogs: maintenanceLogs.length,
      serviceLogsCount: maintenanceLogs.filter((l) => l.record_type === 'SERVICE').length,
      mechanicalLogsCount: maintenanceLogs.filter((l) => l.record_type === 'MECHANICAL').length,
      pendingGarageApprovals: garageVisits.filter((g) => g.approval_status === 'PENDING_APPROVAL')
        .length,
      inGarageCount: vehiclesInGarages.length,
      approvedGarageCount: garageVisits.filter((g) => g.approval_status === 'APPROVED').length,
      completedGarageCount: garageVisits.filter((g) => g.visit_status === 'COMPLETED').length,
      totalGarageVisits: garageVisits.length,
      externalGaragesCount: externalGarages.filter((eg) => eg.active).length,
      pendingPartsAuthorizations: partsRequests.filter(
        (p) => p.status === 'PENDING_ADMIN_AUTHORIZATION'
      ).length,
      approvedPartsCount: partsRequests.filter((p) => p.status === 'APPROVED').length,
      purchasedPartsCount: partsRequests.filter((p) => p.status === 'PURCHASED').length,
      ordinaryPartsStockCount: partsInventory.filter((i) => i.category === 'ORDINARY_STOCK').length,
      partsTrackingDueCount,
      partsTrackingOverdueCount,
      serviceDueSoonOrOverdueCount: serviceOverdueCount + serviceDueSoonCount,
      serviceOverdueCount,
      serviceDueSoonCount,
      groundedVehiclesCount: filteredServiceDues.filter(
        (s) => s.active && s.condition === 'Grounded'
      ).length,
    };

    const payload: FleetMaintenanceOverview = {
      maintenanceLogs,
      garageVisits,
      vehiclesInGarages,
      externalGarages,
      partsRequests,
      partsInventory,
      partsTracking,
      serviceDues: filteredServiceDues,
      summary,
    };

    return c.json(payload);
  });

  // ---------------- MECHANICAL & SERVICE HISTORY LOGS ----------------
  app.post(
    '/fleet-maintenance/logs',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      let body: {
        vehicle_id?: number;
        record_type?: MaintenanceRecordType;
        service_date?: string;
        odometer_km?: number;
        summary?: string;
        details?: string;
        workshop_name?: string;
        cost?: number | null;
        next_service_due_km?: number | null;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const vehicleId = Number(body.vehicle_id);
      if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
        return c.json({ error: 'Choose a valid vehicle.' }, 400);
      }
      const recordType = body.record_type;
      if (recordType !== 'MECHANICAL' && recordType !== 'SERVICE') {
        return c.json({ error: 'Choose a valid record type (MECHANICAL or SERVICE).' }, 400);
      }
      const serviceDate = (body.service_date || '').trim();
      if (!isValidIsoDate(serviceDate)) {
        return c.json({ error: 'Enter a valid service date (YYYY-MM-DD).' }, 400);
      }
      const odometerKm = Number(body.odometer_km);
      if (!Number.isInteger(odometerKm) || odometerKm < 0) {
        return c.json({ error: 'Odometer reading (km) must be a whole number 0 or greater.' }, 400);
      }
      const summary = (body.summary || '').trim();
      if (!summary || summary.length < 3) {
        return c.json({ error: 'Enter a work summary (at least 3 characters).' }, 400);
      }
      const details = (body.details || '').trim();
      const workshopName = (body.workshop_name || '').trim();
      const costCheck = parseOptionalCost(body.cost, 'Cost');
      if (!costCheck.ok) return c.json({ error: costCheck.error }, 400);
      const nextDueCheck = parseOptionalIntKm(body.next_service_due_km, 'Next service due (km)');
      if (!nextDueCheck.ok) return c.json({ error: nextDueCheck.error }, 400);

      const vehicleRow = await c.env.DB.prepare(
        'SELECT id, reg_number, make_model, last_known_mileage, next_service_due_km FROM vehicles WHERE id = ? AND tenant_id = ?'
      )
        .bind(vehicleId, tenantId)
        .first<Record<string, unknown>>();
      if (!vehicleRow) {
        return c.json({ error: 'Vehicle not found.' }, 404);
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO vehicle_maintenance_logs
           (tenant_id, vehicle_id, record_type, service_date, odometer_km, summary, details, workshop_name, cost, next_service_due_km, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          tenantId,
          vehicleId,
          recordType,
          serviceDate,
          odometerKm,
          summary,
          details,
          workshopName,
          costCheck.value,
          nextDueCheck.value,
          actor.id
        )
        .run();

      if (nextDueCheck.value !== null) {
        await c.env.DB.prepare('UPDATE vehicles SET next_service_due_km = ? WHERE id = ? AND tenant_id = ?')
          .bind(nextDueCheck.value, vehicleId, tenantId)
          .run();
      }

      const newId = res.meta.last_row_id;
      const createdRow = await c.env.DB.prepare(`${LOG_SELECT_SQL} WHERE l.id = ? AND l.tenant_id = ?`)
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const log = mapMaintenanceLogRow(createdRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'MAINTENANCE_LOG_CREATED',
        entity: 'vehicle_maintenance_logs',
        entityId: newId,
        newValue: {
          vehicle_id: vehicleId,
          reg_number: log.reg_number,
          record_type: log.record_type,
          service_date: log.service_date,
          odometer_km: log.odometer_km,
          summary: log.summary,
          workshop_name: log.workshop_name,
          cost: log.cost,
          next_service_due_km: log.next_service_due_km,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'MAINTENANCE_LOG_CREATED',
          priority: 'NORMAL',
          title: `${log.record_type === 'SERVICE' ? 'Service' : 'Mechanical'} logged: ${log.reg_number}`,
          body: `${actor.full_name} recorded ${log.record_type.toLowerCase()} entry for ${log.reg_number} (${log.make_model}) at ${log.odometer_km.toLocaleString()} km: ${log.summary}.`,
        },
        { env: c.env, roles: ['ADMIN', 'FLEET_MANAGER'], tenantId }
      );

      await checkAndNotifyVehicleServiceDues(c.env.DB, { env: c.env, tenantId });

      return c.json({ log }, 201);
    }
  );

  // ---------------- NEXT SERVICE DUE (KM) ----------------
  app.patch(
    '/fleet-maintenance/next-service/:vehicleId',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const vehicleId = Number(c.req.param('vehicleId'));
      if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
        return c.json({ error: 'Invalid vehicle ID.' }, 400);
      }

      let body: { next_service_due_km?: number | null };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const nextDueCheck = parseOptionalIntKm(body.next_service_due_km, 'Next service due (km)');
      if (!nextDueCheck.ok) return c.json({ error: nextDueCheck.error }, 400);

      const existingRow = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
        .bind(vehicleId, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Vehicle not found.' }, 404);
      }
      const oldVehicle = mapVehicleRow(existingRow);

      await c.env.DB.prepare('UPDATE vehicles SET next_service_due_km = ? WHERE id = ? AND tenant_id = ?')
        .bind(nextDueCheck.value, vehicleId, tenantId)
        .run();

      const updatedRow = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
        .bind(vehicleId, tenantId)
        .first<Record<string, unknown>>();
      const updated = mapVehicleRow(updatedRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'VEHICLE_NEXT_SERVICE_UPDATED',
        entity: 'vehicles',
        entityId: vehicleId,
        oldValue: { next_service_due_km: oldVehicle.next_service_due_km ?? null },
        newValue: { next_service_due_km: updated.next_service_due_km ?? null },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const { remaining_km, service_due_status } = computeNextServiceStatus(
        updated.last_known_mileage,
        updated.next_service_due_km ?? null
      );

      await checkAndNotifyVehicleServiceDues(c.env.DB, { env: c.env, tenantId });

      return c.json({
        vehicle: updated,
        serviceDue: {
          vehicle_id: updated.id,
          reg_number: updated.reg_number,
          make_model: updated.make_model,
          vehicle_type: updated.vehicle_type,
          condition: updated.condition,
          last_known_mileage: updated.last_known_mileage,
          next_service_due_km: updated.next_service_due_km ?? null,
          remaining_km,
          service_due_status,
          active: updated.active,
        } satisfies VehicleServiceDueSummary,
      });
    }
  );

  // ---------------- EXTERNAL GARAGES DIRECTORY ----------------
  app.get('/fleet-maintenance/garages', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const activeOnly = c.req.query('activeOnly') === '1';
    const sql = activeOnly
      ? 'SELECT * FROM external_garages WHERE tenant_id = ? AND active = 1 ORDER BY LOWER(name) ASC'
      : 'SELECT * FROM external_garages WHERE tenant_id = ? ORDER BY active DESC, LOWER(name) ASC';
    const rows = await c.env.DB.prepare(sql).bind(tenantId).all<Record<string, unknown>>();
    return c.json({ items: rows.results.map(mapExternalGarageRow) });
  });

  app.post(
    '/fleet-maintenance/garages',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      let body: {
        name?: string;
        address?: string;
        contact_number?: string;
        contact_person?: string;
        location?: string;
        specialty?: string;
        notes?: string;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const name = (body.name || '').trim().replace(/\s+/g, ' ');
      if (!name || name.length < 2) {
        return c.json({ error: 'Garage name must be at least 2 characters.' }, 400);
      }
      const address = (body.address || '').trim();
      const contactNumber = (body.contact_number || '').trim();
      const contactPerson = (body.contact_person || '').trim();
      const location = (body.location || '').trim();
      const specialty = (body.specialty || '').trim();
      const notes = (body.notes || '').trim();

      const dup = await c.env.DB.prepare(
        'SELECT id FROM external_garages WHERE tenant_id = ? AND LOWER(name) = LOWER(?)'
      )
        .bind(tenantId, name)
        .first<{ id: number }>();
      if (dup) {
        return c.json({ error: `A garage named "${name}" is already in your directory.` }, 409);
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO external_garages
           (tenant_id, name, address, contact_number, contact_person, location, specialty, notes, active, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
        .bind(tenantId, name, address, contactNumber, contactPerson, location, specialty, notes, actor.id)
        .run();

      const newId = res.meta.last_row_id;
      const row = await c.env.DB.prepare('SELECT * FROM external_garages WHERE id = ? AND tenant_id = ?')
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const garage = mapExternalGarageRow(row!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'EXTERNAL_GARAGE_CREATED',
        entity: 'external_garages',
        entityId: newId,
        newValue: {
          name: garage.name,
          location: garage.location,
          contact_person: garage.contact_person,
          contact_number: garage.contact_number,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ garage }, 201);
    }
  );

  app.patch(
    '/fleet-maintenance/garages/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid garage ID.' }, 400);
      }

      let body: {
        name?: string;
        address?: string;
        contact_number?: string;
        contact_person?: string;
        location?: string;
        specialty?: string;
        notes?: string;
        active?: boolean;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(
        'SELECT * FROM external_garages WHERE id = ? AND tenant_id = ?'
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'External garage not found.' }, 404);
      }
      const oldGarage = mapExternalGarageRow(existingRow);

      const nextName = body.name !== undefined ? body.name.trim().replace(/\s+/g, ' ') : oldGarage.name;
      if (!nextName || nextName.length < 2) {
        return c.json({ error: 'Garage name must be at least 2 characters.' }, 400);
      }
      if (nextName.toLowerCase() !== oldGarage.name.toLowerCase()) {
        const dup = await c.env.DB.prepare(
          'SELECT id FROM external_garages WHERE tenant_id = ? AND LOWER(name) = LOWER(?) AND id != ?'
        )
          .bind(tenantId, nextName, id)
          .first<{ id: number }>();
        if (dup) {
          return c.json({ error: `Another garage named "${nextName}" already exists.` }, 409);
        }
      }

      const nextAddress = body.address !== undefined ? body.address.trim() : oldGarage.address;
      const nextContactNumber =
        body.contact_number !== undefined ? body.contact_number.trim() : oldGarage.contact_number;
      const nextContactPerson =
        body.contact_person !== undefined ? body.contact_person.trim() : oldGarage.contact_person;
      const nextLocation = body.location !== undefined ? body.location.trim() : oldGarage.location;
      const nextSpecialty = body.specialty !== undefined ? body.specialty.trim() : oldGarage.specialty;
      const nextNotes = body.notes !== undefined ? body.notes.trim() : oldGarage.notes;
      const nextActive = body.active !== undefined ? (body.active ? 1 : 0) : oldGarage.active ? 1 : 0;

      await c.env.DB.prepare(
        `UPDATE external_garages
         SET name = ?, address = ?, contact_number = ?, contact_person = ?, location = ?, specialty = ?, notes = ?, active = ?
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(
          nextName,
          nextAddress,
          nextContactNumber,
          nextContactPerson,
          nextLocation,
          nextSpecialty,
          nextNotes,
          nextActive,
          id,
          tenantId
        )
        .run();

      const updatedRow = await c.env.DB.prepare(
        'SELECT * FROM external_garages WHERE id = ? AND tenant_id = ?'
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const garage = mapExternalGarageRow(updatedRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'EXTERNAL_GARAGE_UPDATED',
        entity: 'external_garages',
        entityId: id,
        oldValue: { name: oldGarage.name, active: oldGarage.active },
        newValue: { name: garage.name, active: garage.active, location: garage.location },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ garage });
    }
  );

  // ---------------- GARAGE VISITS ----------------
  app.post(
    '/fleet-maintenance/garage-visits',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      let body: {
        vehicle_id?: number;
        garage_id?: number | null;
        new_garage?: {
          name?: string;
          address?: string;
          contact_number?: string;
          contact_person?: string;
          location?: string;
          specialty?: string;
          notes?: string;
        };
        visit_date?: string;
        workshop_name?: string;
        reason?: string;
        odometer_km?: number;
        estimated_cost?: number | null;
        notes?: string;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const vehicleId = Number(body.vehicle_id);
      if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
        return c.json({ error: 'Choose a valid vehicle.' }, 400);
      }
      const visitDate = (body.visit_date || '').trim();
      if (!isValidIsoDate(visitDate)) {
        return c.json({ error: 'Enter a valid garage visit date (YYYY-MM-DD).' }, 400);
      }

      let resolvedGarageId: number | null = null;
      let workshopName = (body.workshop_name || '').trim();
      let createdGarage: ExternalGarage | undefined;

      if (body.new_garage && (body.new_garage.name || '').trim()) {
        const ngName = body.new_garage.name!.trim().replace(/\s+/g, ' ');
        if (ngName.length < 2) {
          return c.json({ error: 'New garage name must be at least 2 characters.' }, 400);
        }
        const existingByName = await c.env.DB.prepare(
          'SELECT * FROM external_garages WHERE tenant_id = ? AND LOWER(name) = LOWER(?)'
        )
          .bind(tenantId, ngName)
          .first<Record<string, unknown>>();
        if (existingByName) {
          resolvedGarageId = Number(existingByName.id);
          workshopName = String(existingByName.name);
        } else {
          const gRes = await c.env.DB.prepare(
            `INSERT INTO external_garages
               (tenant_id, name, address, contact_number, contact_person, location, specialty, notes, active, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
          )
            .bind(
              tenantId,
              ngName,
              (body.new_garage.address || '').trim(),
              (body.new_garage.contact_number || '').trim(),
              (body.new_garage.contact_person || '').trim(),
              (body.new_garage.location || '').trim(),
              (body.new_garage.specialty || '').trim(),
              (body.new_garage.notes || '').trim(),
              actor.id
            )
            .run();
          resolvedGarageId = gRes.meta.last_row_id;
          const gRow = await c.env.DB.prepare(
            'SELECT * FROM external_garages WHERE id = ? AND tenant_id = ?'
          )
            .bind(resolvedGarageId, tenantId)
            .first<Record<string, unknown>>();
          createdGarage = mapExternalGarageRow(gRow!);
          workshopName = createdGarage.name;
          await recordAudit(c.env.DB, {
            tenantId,
            userId: actor.id,
            username: actor.username,
            userRole: actor.role,
            action: 'EXTERNAL_GARAGE_CREATED',
            entity: 'external_garages',
            entityId: resolvedGarageId,
            newValue: {
              name: createdGarage.name,
              location: createdGarage.location,
              source: 'GARAGE_VISIT_REQUEST',
            },
            ip: getClientIp(c),
            userAgent: getUserAgent(c),
          });
        }
      } else if (body.garage_id !== undefined && body.garage_id !== null) {
        const gId = Number(body.garage_id);
        if (!Number.isInteger(gId) || gId <= 0) {
          return c.json({ error: 'Selected garage is invalid.' }, 400);
        }
        const gRow = await c.env.DB.prepare(
          'SELECT id, name FROM external_garages WHERE id = ? AND tenant_id = ?'
        )
          .bind(gId, tenantId)
          .first<{ id: number; name: string }>();
        if (!gRow) {
          return c.json({ error: 'Selected external garage not found.' }, 404);
        }
        resolvedGarageId = gRow.id;
        workshopName = gRow.name;
      }

      if (!workshopName || workshopName.length < 2) {
        return c.json({ error: 'Select a garage from the directory or enter a workshop name.' }, 400);
      }

      const reason = (body.reason || '').trim();
      if (!reason || reason.length < 3) {
        return c.json({ error: 'Enter the reason or maintenance type for the garage visit.' }, 400);
      }
      const odometerKm = Number(body.odometer_km);
      if (!Number.isInteger(odometerKm) || odometerKm < 0) {
        return c.json({ error: 'Odometer reading (km) must be a whole number 0 or greater.' }, 400);
      }
      const estCheck = parseOptionalCost(body.estimated_cost, 'Estimated cost');
      if (!estCheck.ok) return c.json({ error: estCheck.error }, 400);
      const notes = (body.notes || '').trim();

      const vehicleRow = await c.env.DB.prepare('SELECT id FROM vehicles WHERE id = ? AND tenant_id = ?')
        .bind(vehicleId, tenantId)
        .first<{ id: number }>();
      if (!vehicleRow) {
        return c.json({ error: 'Vehicle not found.' }, 404);
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO garage_visits
           (tenant_id, vehicle_id, garage_id, visit_date, workshop_name, reason, odometer_km, estimated_cost, approval_status, visit_status, notes, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', 'SCHEDULED', ?, ?)`
      )
        .bind(
          tenantId,
          vehicleId,
          resolvedGarageId,
          visitDate,
          workshopName,
          reason,
          odometerKm,
          estCheck.value,
          notes,
          actor.id
        )
        .run();

      const newId = res.meta.last_row_id;
      const createdRow = await c.env.DB.prepare(`${GARAGE_SELECT_SQL} WHERE g.id = ? AND g.tenant_id = ?`)
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const visit = mapGarageVisitRow(createdRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'GARAGE_VISIT_REQUESTED',
        entity: 'garage_visits',
        entityId: newId,
        newValue: {
          vehicle_id: visit.vehicle_id,
          reg_number: visit.reg_number,
          garage_id: visit.garage_id ?? null,
          visit_date: visit.visit_date,
          workshop_name: visit.workshop_name,
          reason: visit.reason,
          estimated_cost: visit.estimated_cost,
          approval_status: visit.approval_status,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'GARAGE_VISIT_REQUESTED',
          priority: 'HIGH',
          title: `Garage visit awaiting Admin approval: ${visit.reg_number}`,
          body: `${actor.full_name} requested garage visit for ${visit.reg_number} at ${visit.workshop_name} on ${visit.visit_date}: ${visit.reason}.`,
        },
        { env: c.env, roles: ['ADMIN'], tenantId }
      );

      return c.json(createdGarage ? { visit, createdGarage } : { visit }, 201);
    }
  );

  app.post(
    '/fleet-maintenance/garage-visits/:id/decision',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid garage visit ID.' }, 400);
      }

      let body: { decision?: 'APPROVED' | 'REJECTED'; approval_notes?: string };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const decision = body.decision;
      if (decision !== 'APPROVED' && decision !== 'REJECTED') {
        return c.json({ error: 'Decision must be APPROVED or REJECTED.' }, 400);
      }
      const approvalNotes = (body.approval_notes || '').trim();

      const existingRow = await c.env.DB.prepare(`${GARAGE_SELECT_SQL} WHERE g.id = ? AND g.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Garage visit record not found.' }, 404);
      }
      const oldVisit = mapGarageVisitRow(existingRow);

      const nextVisitStatus: GarageVisitStatus =
        decision === 'REJECTED' && oldVisit.visit_status === 'SCHEDULED'
          ? 'CANCELLED'
          : oldVisit.visit_status;
      const nowIso = new Date().toISOString();

      await c.env.DB.prepare(
        `UPDATE garage_visits
         SET approval_status = ?, visit_status = ?, approved_by = ?, approved_at = ?, approval_notes = ?
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(decision, nextVisitStatus, actor.id, nowIso, approvalNotes, id, tenantId)
        .run();

      const updatedRow = await c.env.DB.prepare(`${GARAGE_SELECT_SQL} WHERE g.id = ? AND g.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const visit = mapGarageVisitRow(updatedRow!);

      const action = decision === 'APPROVED' ? 'GARAGE_VISIT_APPROVED' : 'GARAGE_VISIT_REJECTED';

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action,
        entity: 'garage_visits',
        entityId: id,
        oldValue: {
          approval_status: oldVisit.approval_status,
          visit_status: oldVisit.visit_status,
        },
        newValue: {
          approval_status: visit.approval_status,
          visit_status: visit.visit_status,
          approval_notes: visit.approval_notes,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: action,
          priority: decision === 'REJECTED' ? 'HIGH' : 'NORMAL',
          title: `Garage visit ${decision.toLowerCase()}: ${visit.reg_number}`,
          body: `Admin ${actor.full_name} ${decision.toLowerCase()} the garage visit for ${visit.reg_number} at ${visit.workshop_name}.${
            visit.approval_notes ? ` Notes: ${visit.approval_notes}` : ''
          }`,
        },
        { env: c.env, roles: ['FLEET_MANAGER', 'ADMIN'], tenantId }
      );

      return c.json({ visit });
    }
  );

  app.patch(
    '/fleet-maintenance/garage-visits/:id/status',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid garage visit ID.' }, 400);
      }

      let body: {
        visit_status?: GarageVisitStatus;
        actual_cost?: number | null;
        notes?: string;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(`${GARAGE_SELECT_SQL} WHERE g.id = ? AND g.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Garage visit record not found.' }, 404);
      }
      const oldVisit = mapGarageVisitRow(existingRow);

      const nextStatus = body.visit_status ?? oldVisit.visit_status;
      if (
        nextStatus !== 'SCHEDULED' &&
        nextStatus !== 'IN_GARAGE' &&
        nextStatus !== 'COMPLETED' &&
        nextStatus !== 'CANCELLED'
      ) {
        return c.json({ error: 'Choose a valid visit status.' }, 400);
      }

      if (
        (nextStatus === 'IN_GARAGE' || nextStatus === 'COMPLETED') &&
        oldVisit.approval_status !== 'APPROVED'
      ) {
        return c.json(
          { error: 'Admin approval is required before marking a garage visit In Garage or Completed.' },
          400
        );
      }

      const actualCostCheck =
        body.actual_cost !== undefined
          ? parseOptionalCost(body.actual_cost, 'Actual cost')
          : { ok: true as const, value: oldVisit.actual_cost };
      if (!actualCostCheck.ok) return c.json({ error: actualCostCheck.error }, 400);
      const nextNotes = body.notes !== undefined ? body.notes.trim() : oldVisit.notes;

      await c.env.DB.prepare(
        'UPDATE garage_visits SET visit_status = ?, actual_cost = ?, notes = ? WHERE id = ? AND tenant_id = ?'
      )
        .bind(nextStatus, actualCostCheck.value, nextNotes, id, tenantId)
        .run();

      const updatedRow = await c.env.DB.prepare(`${GARAGE_SELECT_SQL} WHERE g.id = ? AND g.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const visit = mapGarageVisitRow(updatedRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'GARAGE_VISIT_STATUS_UPDATED',
        entity: 'garage_visits',
        entityId: id,
        oldValue: {
          visit_status: oldVisit.visit_status,
          actual_cost: oldVisit.actual_cost,
        },
        newValue: {
          visit_status: visit.visit_status,
          actual_cost: visit.actual_cost,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'GARAGE_VISIT_STATUS_UPDATED',
          priority: visit.visit_status === 'IN_GARAGE' ? 'HIGH' : 'NORMAL',
          title: `Garage status (${visit.visit_status.replace('_', ' ')}): ${visit.reg_number}`,
          body: `${actor.full_name} updated garage visit for ${visit.reg_number} at ${visit.workshop_name} to ${visit.visit_status.replace('_', ' ')}.${
            visit.actual_cost !== null ? ` Actual cost: $${visit.actual_cost.toFixed(2)}.` : ''
          }`,
        },
        { env: c.env, roles: ['FLEET_MANAGER', 'ADMIN'], tenantId }
      );

      return c.json({ visit });
    }
  );

  // ---------------- PARTS & SERVICE KITS PURCHASE REQUESTS ----------------
  app.post(
    '/fleet-maintenance/parts-requests',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      let body: {
        request_date?: string;
        vehicle_id?: number;
        new_vehicle?: {
          reg_number?: string;
          vehicle_type?: string;
          make_model?: string;
          condition?: VehicleCondition;
          last_known_mileage?: number;
        };
        parts_required?: string;
        is_full_service_kit?: boolean;
        date_required?: string;
        estimated_amount?: number;
        quotation_file?: string | null;
        quotation_filename?: string | null;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const requestDate = (body.request_date || '').trim();
      if (!isValidIsoDate(requestDate)) {
        return c.json({ error: 'Enter a valid request date (YYYY-MM-DD).' }, 400);
      }
      const dateRequired = (body.date_required || '').trim();
      if (!isValidIsoDate(dateRequired)) {
        return c.json({ error: 'Enter a valid Date Required (YYYY-MM-DD).' }, 400);
      }

      const isFullServiceKit = Boolean(body.is_full_service_kit);
      let partsRequired = (body.parts_required || '').trim();
      if (!partsRequired && isFullServiceKit) {
        partsRequired = 'Full Service Kit';
      }
      if (!partsRequired || partsRequired.length < 2) {
        return c.json({ error: 'Specify the parts required or select Full Service Kit.' }, 400);
      }

      const estAmount = Number(body.estimated_amount);
      if (!Number.isFinite(estAmount) || estAmount < 0) {
        return c.json({ error: 'Amount (EST) must be 0 or greater.' }, 400);
      }
      const roundedAmount = Math.round(estAmount * 100) / 100;

      const quotationCheck = validateDocumentDataUrl(body.quotation_file, 'Quotation file');
      if (!quotationCheck.ok) {
        return c.json({ error: quotationCheck.error }, 400);
      }
      const quotationFilename =
        quotationCheck.value && body.quotation_filename
          ? String(body.quotation_filename).trim().slice(0, 160) || 'quotation'
          : quotationCheck.value
            ? 'quotation'
            : null;

      let targetVehicleId: number | null = body.vehicle_id ? Number(body.vehicle_id) : null;
      let createdVehicle: Vehicle | undefined;

      if (body.new_vehicle) {
        const nv = body.new_vehicle;
        const regNumber = (nv.reg_number || '').trim().toUpperCase().replace(/\s+/g, ' ');
        const vehicleType = (nv.vehicle_type || '').trim();
        const makeModel = (nv.make_model || '').trim();
        const condition = nv.condition || 'Needs Little Attention';
        const mileage = Number(nv.last_known_mileage ?? 0);

        if (!regNumber || regNumber.length < 3) {
          return c.json(
            { error: 'Enter the new vehicle registration number (at least 3 characters).' },
            400
          );
        }
        const vehicleClass = VEHICLE_TYPE_TO_CLASS[vehicleType];
        if (!vehicleClass) {
          return c.json({ error: 'Choose a valid vehicle type for the new vehicle.' }, 400);
        }
        if (!makeModel || makeModel.length < 2) {
          return c.json({ error: 'Enter the new vehicle make and model.' }, 400);
        }
        if (!VEHICLE_CONDITIONS.includes(condition)) {
          return c.json({ error: 'Choose a valid vehicle condition.' }, 400);
        }
        if (!Number.isInteger(mileage) || mileage < 0) {
          return c.json({ error: 'Mileage must be a whole number 0 or greater.' }, 400);
        }

        const dup = await c.env.DB.prepare('SELECT id FROM vehicles WHERE UPPER(reg_number) = ? AND tenant_id = ?')
          .bind(regNumber, tenantId)
          .first<{ id: number }>();
        if (dup) {
          return c.json(
            {
              error: `A vehicle with registration "${regNumber}" already exists in the Fleet Database. Select it instead.`,
            },
            409
          );
        }

        const vehRes = await c.env.DB.prepare(
          `INSERT INTO vehicles (tenant_id, reg_number, vehicle_type, vehicle_class, make_model, condition, last_known_mileage, next_service_due_km, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1)`
        )
          .bind(tenantId, regNumber, vehicleType, vehicleClass, makeModel, condition, mileage)
          .run();

        targetVehicleId = vehRes.meta.last_row_id;
        const vehRow = await c.env.DB.prepare(`${VEHICLE_SELECT_SQL} WHERE v.id = ? AND v.tenant_id = ?`)
          .bind(targetVehicleId, tenantId)
          .first<Record<string, unknown>>();
        createdVehicle = mapVehicleRow(vehRow!);

        await recordAudit(c.env.DB, {
          tenantId,
          userId: actor.id,
          username: actor.username,
          userRole: actor.role,
          action: 'VEHICLE_CREATED',
          entity: 'vehicles',
          entityId: targetVehicleId,
          newValue: {
            reg_number: createdVehicle.reg_number,
            vehicle_type: createdVehicle.vehicle_type,
            vehicle_class: createdVehicle.vehicle_class,
            make_model: createdVehicle.make_model,
            condition: createdVehicle.condition,
            last_known_mileage: createdVehicle.last_known_mileage,
            source: 'PARTS_PURCHASE_REQUEST',
          },
          ip: getClientIp(c),
          userAgent: getUserAgent(c),
        });
      } else {
        if (!targetVehicleId || !Number.isInteger(targetVehicleId) || targetVehicleId <= 0) {
          return c.json({ error: 'Select a vehicle from the Fleet Database or add a new vehicle.' }, 400);
        }
        const existingVeh = await c.env.DB.prepare('SELECT id FROM vehicles WHERE id = ? AND tenant_id = ?')
          .bind(targetVehicleId, tenantId)
          .first<{ id: number }>();
        if (!existingVeh) {
          return c.json({ error: 'Selected vehicle not found.' }, 404);
        }
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO parts_purchase_requests
           (tenant_id, request_date, vehicle_id, parts_required, is_full_service_kit, date_required, estimated_amount, quotation_file, quotation_filename, status, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_ADMIN_AUTHORIZATION', ?)`
      )
        .bind(
          tenantId,
          requestDate,
          targetVehicleId,
          partsRequired,
          isFullServiceKit ? 1 : 0,
          dateRequired,
          roundedAmount,
          quotationCheck.value,
          quotationFilename,
          actor.id
        )
        .run();

      const newId = res.meta.last_row_id;
      const createdRow = await c.env.DB.prepare(`${PARTS_LIST_SELECT_SQL} WHERE p.id = ? AND p.tenant_id = ?`)
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const requestRecord = mapPartsRequestRow(createdRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'PARTS_PURCHASE_REQUESTED',
        entity: 'parts_purchase_requests',
        entityId: newId,
        newValue: {
          request_date: requestRecord.request_date,
          vehicle_id: requestRecord.vehicle_id,
          reg_number: requestRecord.reg_number,
          parts_required: requestRecord.parts_required,
          is_full_service_kit: requestRecord.is_full_service_kit,
          date_required: requestRecord.date_required,
          estimated_amount: requestRecord.estimated_amount,
          has_quotation_file: requestRecord.has_quotation_file,
          quotation_filename: requestRecord.quotation_filename,
          status: requestRecord.status,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'PARTS_PURCHASE_REQUESTED',
          priority: 'HIGH',
          title: `Parts purchase authorization required: ${requestRecord.reg_number}`,
          body: `${actor.full_name} requested $${requestRecord.estimated_amount.toFixed(2)} for ${requestRecord.parts_required} (${requestRecord.reg_number}), required by ${requestRecord.date_required}. Waiting for Admin authorization.`,
        },
        { env: c.env, roles: ['ADMIN'], tenantId }
      );

      return c.json(
        createdVehicle ? { request: requestRecord, createdVehicle } : { request: requestRecord },
        201
      );
    }
  );

  app.get('/fleet-maintenance/parts-requests/:id/quotation', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Invalid request ID.' }, 400);
    }

    const row = await c.env.DB.prepare(
      'SELECT quotation_file, quotation_filename FROM parts_purchase_requests WHERE id = ? AND tenant_id = ?'
    )
      .bind(id, tenantId)
      .first<{ quotation_file: string | null; quotation_filename: string | null }>();

    if (!row) {
      return c.json({ error: 'Parts purchase request not found.' }, 404);
    }
    if (!row.quotation_file) {
      return c.json({ error: 'No quotation file attached to this request.' }, 404);
    }

    return c.json({
      quotation_file: row.quotation_file,
      quotation_filename: row.quotation_filename || 'quotation',
    });
  });

  app.post(
    '/fleet-maintenance/parts-requests/:id/decision',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid request ID.' }, 400);
      }

      let body: { decision?: 'APPROVED' | 'REJECTED' | 'PURCHASED'; admin_notes?: string };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const decision = body.decision;
      if (decision !== 'APPROVED' && decision !== 'REJECTED' && decision !== 'PURCHASED') {
        return c.json({ error: 'Decision must be APPROVED, REJECTED, or PURCHASED.' }, 400);
      }
      const adminNotes = (body.admin_notes || '').trim();

      const existingRow = await c.env.DB.prepare(`${PARTS_LIST_SELECT_SQL} WHERE p.id = ? AND p.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Parts purchase request not found.' }, 404);
      }
      const oldReq = mapPartsRequestRow(existingRow);

      const nowIso = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE parts_purchase_requests
         SET status = ?, admin_notes = ?, authorized_by = ?, authorized_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(decision, adminNotes, actor.id, nowIso, id, tenantId)
        .run();

      const updatedRow = await c.env.DB.prepare(`${PARTS_LIST_SELECT_SQL} WHERE p.id = ? AND p.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const updated = mapPartsRequestRow(updatedRow!);

      const action =
        decision === 'REJECTED' ? 'PARTS_PURCHASE_REJECTED' : 'PARTS_PURCHASE_AUTHORIZED';

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action,
        entity: 'parts_purchase_requests',
        entityId: id,
        oldValue: { status: oldReq.status },
        newValue: { status: updated.status, admin_notes: updated.admin_notes },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: action,
          priority: decision === 'REJECTED' ? 'HIGH' : 'NORMAL',
          title: `Parts purchase ${decision.toLowerCase()}: ${updated.reg_number}`,
          body: `Admin ${actor.full_name} marked parts request for ${updated.reg_number} (${updated.parts_required}) as ${decision}.${
            updated.admin_notes ? ` Notes: ${updated.admin_notes}` : ''
          }`,
        },
        { env: c.env, roles: ['FLEET_MANAGER', 'ADMIN'], tenantId }
      );

      return c.json({ request: updated });
    }
  );

  app.patch(
    '/fleet-maintenance/parts-requests/:id/status',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid request ID.' }, 400);
      }

      let body: { status?: PartsPurchaseStatus };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      if (body.status !== 'PURCHASED') {
        return c.json({ error: 'Only marking an approved request as PURCHASED is supported here.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(`${PARTS_LIST_SELECT_SQL} WHERE p.id = ? AND p.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Parts purchase request not found.' }, 404);
      }
      const oldReq = mapPartsRequestRow(existingRow);

      if (oldReq.status !== 'APPROVED') {
        return c.json(
          { error: 'Only Admin-approved parts requests can be marked as Purchased.' },
          400
        );
      }

      await c.env.DB.prepare("UPDATE parts_purchase_requests SET status = 'PURCHASED' WHERE id = ? AND tenant_id = ?")
        .bind(id, tenantId)
        .run();

      const updatedRow = await c.env.DB.prepare(`${PARTS_LIST_SELECT_SQL} WHERE p.id = ? AND p.tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const updated = mapPartsRequestRow(updatedRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'PARTS_PURCHASE_COMPLETED',
        entity: 'parts_purchase_requests',
        entityId: id,
        oldValue: { status: oldReq.status },
        newValue: { status: updated.status },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'PARTS_PURCHASE_COMPLETED',
          priority: 'NORMAL',
          title: `Parts purchased: ${updated.reg_number}`,
          body: `${actor.full_name} marked approved parts request for ${updated.reg_number} (${updated.parts_required}) as Purchased.`,
        },
        { env: c.env, roles: ['FLEET_MANAGER', 'ADMIN'], tenantId }
      );

      return c.json({ request: updated });
    }
  );

  // ---------------- PARTS INVENTORY (ORDINARY STOCK + VEHICLE-SPECIFIC PARTS) ----------------
  app.get('/fleet-maintenance/parts-inventory', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const rows = await c.env.DB.prepare(
      `${PARTS_INVENTORY_SELECT_SQL} WHERE pi.tenant_id = ? ORDER BY pi.updated_at DESC, pi.id DESC`
    )
      .bind(tenantId)
      .all<Record<string, unknown>>();
    return c.json({ items: rows.results.map(mapPartsInventoryRow) });
  });

  app.post(
    '/fleet-maintenance/parts-inventory',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      let body: {
        part_name?: string;
        part_number?: string;
        category?: PartsInventoryCategory;
        vehicle_id?: number | null;
        quantity_on_hand?: number;
        unit?: string;
        unit_cost?: number | null;
        supplier?: string;
        source_request_id?: number | null;
        notes?: string;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const partName = (body.part_name || '').trim();
      if (!partName || partName.length < 2) {
        return c.json({ error: 'Part name must be at least 2 characters.' }, 400);
      }
      const partNumber = (body.part_number || '').trim();
      const category: PartsInventoryCategory =
        body.category === 'VEHICLE_SPECIFIC' ? 'VEHICLE_SPECIFIC' : 'ORDINARY_STOCK';

      let vehicleId: number | null =
        body.vehicle_id !== undefined && body.vehicle_id !== null && String(body.vehicle_id) !== ''
          ? Number(body.vehicle_id)
          : null;
      if (category === 'VEHICLE_SPECIFIC' && (!vehicleId || !Number.isInteger(vehicleId) || vehicleId <= 0)) {
        return c.json({ error: 'Choose a valid vehicle for a vehicle-specific inventory item.' }, 400);
      }
      if (vehicleId !== null) {
        if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
          return c.json({ error: 'Invalid vehicle ID.' }, 400);
        }
        const veh = await c.env.DB.prepare('SELECT id FROM vehicles WHERE id = ? AND tenant_id = ?')
          .bind(vehicleId, tenantId)
          .first<{ id: number }>();
        if (!veh) {
          return c.json({ error: 'Selected vehicle not found.' }, 404);
        }
      }

      const qty = body.quantity_on_hand !== undefined ? Number(body.quantity_on_hand) : 1;
      if (!Number.isInteger(qty) || qty < 0) {
        return c.json({ error: 'Quantity on hand must be a whole number 0 or greater.' }, 400);
      }

      const unit = (body.unit || '').trim() || 'pcs';
      const costCheck = parseOptionalCost(body.unit_cost, 'Unit cost');
      if (!costCheck.ok) return c.json({ error: costCheck.error }, 400);
      const supplier = (body.supplier || '').trim();
      const notes = (body.notes || '').trim();

      let sourceRequestId: number | null = null;
      if (body.source_request_id !== undefined && body.source_request_id !== null) {
        const srId = Number(body.source_request_id);
        if (!Number.isInteger(srId) || srId <= 0) {
          return c.json({ error: 'Invalid source parts request ID.' }, 400);
        }
        const reqRow = await c.env.DB.prepare(
          'SELECT id FROM parts_purchase_requests WHERE id = ? AND tenant_id = ?'
        )
          .bind(srId, tenantId)
          .first<{ id: number }>();
        if (!reqRow) {
          return c.json({ error: 'Referenced parts purchase request not found.' }, 404);
        }
        sourceRequestId = srId;
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO parts_inventory
           (tenant_id, part_name, part_number, category, vehicle_id, quantity_on_hand, unit, unit_cost, supplier, source_request_id, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          tenantId,
          partName,
          partNumber,
          category,
          vehicleId,
          qty,
          unit,
          costCheck.value,
          supplier,
          sourceRequestId,
          notes,
          actor.id
        )
        .run();

      const newId = res.meta.last_row_id;
      const createdRow = await c.env.DB.prepare(
        `${PARTS_INVENTORY_SELECT_SQL} WHERE pi.id = ? AND pi.tenant_id = ?`
      )
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const item = mapPartsInventoryRow(createdRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'PARTS_INVENTORY_ADDED',
        entity: 'parts_inventory',
        entityId: newId,
        newValue: {
          part_name: item.part_name,
          category: item.category,
          quantity_on_hand: item.quantity_on_hand,
          vehicle_id: item.vehicle_id,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ item }, 201);
    }
  );

  app.patch(
    '/fleet-maintenance/parts-inventory/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid inventory item ID.' }, 400);
      }

      let body: {
        part_name?: string;
        part_number?: string;
        category?: PartsInventoryCategory;
        vehicle_id?: number | null;
        quantity_on_hand?: number;
        unit?: string;
        unit_cost?: number | null;
        supplier?: string;
        notes?: string;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(
        `${PARTS_INVENTORY_SELECT_SQL} WHERE pi.id = ? AND pi.tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Inventory item not found.' }, 404);
      }
      const oldItem = mapPartsInventoryRow(existingRow);

      const nextName = body.part_name !== undefined ? body.part_name.trim() : oldItem.part_name;
      if (!nextName || nextName.length < 2) {
        return c.json({ error: 'Part name must be at least 2 characters.' }, 400);
      }
      const nextPartNumber =
        body.part_number !== undefined ? body.part_number.trim() : oldItem.part_number;
      const nextCategory: PartsInventoryCategory =
        body.category !== undefined
          ? body.category === 'VEHICLE_SPECIFIC'
            ? 'VEHICLE_SPECIFIC'
            : 'ORDINARY_STOCK'
          : oldItem.category;
      const nextVehicleId =
        body.vehicle_id !== undefined ? (body.vehicle_id ? Number(body.vehicle_id) : null) : oldItem.vehicle_id;
      if (nextVehicleId !== null) {
        const veh = await c.env.DB.prepare('SELECT id FROM vehicles WHERE id = ? AND tenant_id = ?')
          .bind(nextVehicleId, tenantId)
          .first<{ id: number }>();
        if (!veh) return c.json({ error: 'Selected vehicle not found.' }, 404);
      }

      const nextQty =
        body.quantity_on_hand !== undefined ? Number(body.quantity_on_hand) : oldItem.quantity_on_hand;
      if (!Number.isInteger(nextQty) || nextQty < 0) {
        return c.json({ error: 'Quantity on hand must be a whole number 0 or greater.' }, 400);
      }
      const nextUnit = body.unit !== undefined ? body.unit.trim() || 'pcs' : oldItem.unit;
      const costCheck =
        body.unit_cost !== undefined
          ? parseOptionalCost(body.unit_cost, 'Unit cost')
          : { ok: true as const, value: oldItem.unit_cost };
      if (!costCheck.ok) return c.json({ error: costCheck.error }, 400);
      const nextSupplier = body.supplier !== undefined ? body.supplier.trim() : oldItem.supplier;
      const nextNotes = body.notes !== undefined ? body.notes.trim() : oldItem.notes;

      await c.env.DB.prepare(
        `UPDATE parts_inventory
         SET part_name = ?, part_number = ?, category = ?, vehicle_id = ?, quantity_on_hand = ?,
             unit = ?, unit_cost = ?, supplier = ?, notes = ?, updated_at = datetime('now')
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(
          nextName,
          nextPartNumber,
          nextCategory,
          nextVehicleId,
          nextQty,
          nextUnit,
          costCheck.value,
          nextSupplier,
          nextNotes,
          id,
          tenantId
        )
        .run();

      const updatedRow = await c.env.DB.prepare(
        `${PARTS_INVENTORY_SELECT_SQL} WHERE pi.id = ? AND pi.tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const item = mapPartsInventoryRow(updatedRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'PARTS_INVENTORY_UPDATED',
        entity: 'parts_inventory',
        entityId: id,
        oldValue: { quantity_on_hand: oldItem.quantity_on_hand, part_name: oldItem.part_name },
        newValue: { quantity_on_hand: item.quantity_on_hand, part_name: item.part_name },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ item });
    }
  );

  // ---------------- VEHICLE PARTS TRACKING (MILEAGE COUNTDOWN & ADMIN ALERTS) ----------------
  app.get('/fleet-maintenance/parts-tracking', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const vehicleIdParam = c.req.query('vehicle_id');
    const filterVehicleId = vehicleIdParam ? Number(vehicleIdParam) : null;
    if (vehicleIdParam && (!Number.isInteger(filterVehicleId) || (filterVehicleId ?? 0) <= 0)) {
      return c.json({ error: 'Invalid vehicle filter.' }, 400);
    }

    if (actor.role === 'ADMIN' || actor.role === 'FLEET_MANAGER') {
      await checkAndNotifyPartsTrackingDues(c.env.DB, { env: c.env, tenantId });
    }

    const sql = filterVehicleId
      ? `${PARTS_TRACKING_SELECT_SQL} WHERE pt.tenant_id = ? AND pt.vehicle_id = ? AND v.tenant_id = ? ORDER BY CASE WHEN pt.status = 'ACTIVE' THEN 0 ELSE 1 END ASC, (pt.due_odometer_km - v.last_known_mileage) ASC, pt.id DESC`
      : `${PARTS_TRACKING_SELECT_SQL} WHERE pt.tenant_id = ? AND v.tenant_id = ? ORDER BY CASE WHEN pt.status = 'ACTIVE' THEN 0 ELSE 1 END ASC, (pt.due_odometer_km - v.last_known_mileage) ASC, pt.id DESC`;
    const binds = filterVehicleId ? [tenantId, filterVehicleId, tenantId] : [tenantId, tenantId];

    const rows = await c.env.DB.prepare(sql).bind(...binds).all<Record<string, unknown>>();
    return c.json({ items: rows.results.map(mapPartTrackingRow) });
  });

  app.post(
    '/fleet-maintenance/parts-tracking',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      let body: {
        vehicle_id?: number;
        part_id?: number | null;
        part_name?: string;
        installed_date?: string;
        installed_odometer_km?: number;
        service_interval_km?: number;
        notes?: string;
        deduct_stock?: boolean;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const vehicleId = Number(body.vehicle_id);
      if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
        return c.json({ error: 'Choose a valid vehicle.' }, 400);
      }
      const veh = await c.env.DB.prepare(
        'SELECT id, reg_number, last_known_mileage FROM vehicles WHERE id = ? AND tenant_id = ?'
      )
        .bind(vehicleId, tenantId)
        .first<{ id: number; reg_number: string; last_known_mileage: number }>();
      if (!veh) {
        return c.json({ error: 'Selected vehicle not found.' }, 404);
      }

      let partId: number | null =
        body.part_id !== undefined && body.part_id !== null && String(body.part_id) !== ''
          ? Number(body.part_id)
          : null;
      let partName = (body.part_name || '').trim();

      if (partId !== null) {
        if (!Number.isInteger(partId) || partId <= 0) {
          return c.json({ error: 'Invalid inventory part ID.' }, 400);
        }
        const invRow = await c.env.DB.prepare(
          'SELECT id, part_name, quantity_on_hand FROM parts_inventory WHERE id = ? AND tenant_id = ?'
        )
          .bind(partId, tenantId)
          .first<{ id: number; part_name: string; quantity_on_hand: number }>();
        if (!invRow) {
          return c.json({ error: 'Referenced inventory part not found.' }, 404);
        }
        if (!partName) {
          partName = invRow.part_name;
        }
        if (body.deduct_stock && invRow.quantity_on_hand > 0) {
          await c.env.DB.prepare(
            "UPDATE parts_inventory SET quantity_on_hand = quantity_on_hand - 1, updated_at = datetime('now') WHERE id = ? AND tenant_id = ? AND quantity_on_hand > 0"
          )
            .bind(partId, tenantId)
            .run();
        }
      }

      if (!partName || partName.length < 2) {
        return c.json({ error: 'Enter the part name (at least 2 characters).' }, 400);
      }

      const installedDate = (body.installed_date || '').trim();
      if (!isValidIsoDate(installedDate)) {
        return c.json({ error: 'Enter a valid installation date (YYYY-MM-DD).' }, 400);
      }
      const installedOdometer = Number(body.installed_odometer_km);
      if (!Number.isInteger(installedOdometer) || installedOdometer < 0) {
        return c.json({ error: 'Installed odometer (km) must be a whole number 0 or greater.' }, 400);
      }
      const intervalKm = Number(body.service_interval_km);
      if (!Number.isInteger(intervalKm) || intervalKm <= 0) {
        return c.json({ error: 'Service interval (km) must be a whole number greater than 0.' }, 400);
      }
      const dueOdometerKm = installedOdometer + intervalKm;
      const notes = (body.notes || '').trim();

      const res = await c.env.DB.prepare(
        `INSERT INTO vehicle_parts_tracking
           (tenant_id, vehicle_id, part_id, part_name, installed_date, installed_odometer_km, service_interval_km, due_odometer_km, status, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
      )
        .bind(
          tenantId,
          vehicleId,
          partId,
          partName,
          installedDate,
          installedOdometer,
          intervalKm,
          dueOdometerKm,
          notes,
          actor.id
        )
        .run();

      const newId = res.meta.last_row_id;
      const createdRow = await c.env.DB.prepare(
        `${PARTS_TRACKING_SELECT_SQL} WHERE pt.id = ? AND pt.tenant_id = ?`
      )
        .bind(newId, tenantId)
        .first<Record<string, unknown>>();
      const tracking = mapPartTrackingRow(createdRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'VEHICLE_PART_TRACKING_CREATED',
        entity: 'vehicle_parts_tracking',
        entityId: newId,
        newValue: {
          vehicle_id: tracking.vehicle_id,
          reg_number: tracking.reg_number,
          part_name: tracking.part_name,
          installed_odometer_km: tracking.installed_odometer_km,
          service_interval_km: tracking.service_interval_km,
          due_odometer_km: tracking.due_odometer_km,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      await checkAndNotifyPartsTrackingDues(c.env.DB, { env: c.env, tenantId });

      return c.json({ tracking }, 201);
    }
  );

  app.post(
    '/fleet-maintenance/parts-tracking/:id/replace',
    requireAuth,
    requirePinChanged(),
    requireRole(['FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid part tracking ID.' }, 400);
      }

      let body: { replaced_odometer_km?: number; notes?: string } = {};
      try {
        body = await c.req.json();
      } catch {
        // Optional body
      }

      const existingRow = await c.env.DB.prepare(
        `${PARTS_TRACKING_SELECT_SQL} WHERE pt.id = ? AND pt.tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'Part tracking record not found.' }, 404);
      }
      const oldTracking = mapPartTrackingRow(existingRow);

      const replacedOdo =
        body.replaced_odometer_km !== undefined
          ? Number(body.replaced_odometer_km)
          : oldTracking.current_mileage_km;
      if (!Number.isInteger(replacedOdo) || replacedOdo < 0) {
        return c.json({ error: 'Replaced odometer must be a whole number 0 or greater.' }, 400);
      }

      const nowIso = new Date().toISOString();
      const nextNotes = body.notes !== undefined ? body.notes.trim() : oldTracking.notes;

      await c.env.DB.prepare(
        `UPDATE vehicle_parts_tracking
         SET status = 'REPLACED', replaced_at = ?, replaced_odometer_km = ?, notes = ?
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(nowIso, replacedOdo, nextNotes, id, tenantId)
        .run();

      const updatedRow = await c.env.DB.prepare(
        `${PARTS_TRACKING_SELECT_SQL} WHERE pt.id = ? AND pt.tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();
      const tracking = mapPartTrackingRow(updatedRow!);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'VEHICLE_PART_REPLACED',
        entity: 'vehicle_parts_tracking',
        entityId: id,
        oldValue: { status: oldTracking.status },
        newValue: {
          status: tracking.status,
          replaced_odometer_km: tracking.replaced_odometer_km,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ tracking });
    }
  );
}
