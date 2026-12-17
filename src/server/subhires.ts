import type { Hono } from 'hono';
import {
  FUEL_LEVELS,
  VEHICLE_CONDITIONS,
  VEHICLE_TYPE_TO_CLASS,
  evaluateChecklistVehicleMatch,
  formatSubhiredMakeModel,
  normalizeMatchName,
  normalizeMatchReg,
  normalizeMatchVehicleType,
  toHarareYmd,
  type ChecklistStatus,
  type CreateSubhirePayload,
  type FuelLevel,
  type ReleaseSubhirePayload,
  type SubhireReceipt,
  type UserPublic,
  type Vehicle,
  type VehicleClass,
  type VehicleCondition,
  type VehicleFuelType,
} from '../shared/types';
import { recordAudit } from './audit';
import { mapVehicleRow, type RouteAuthDeps } from './directories';
import {
  checkAndNotifyPartsTrackingDues,
  checkAndNotifyVehicleServiceDues,
  notifyManagersInApp,
} from './notifications';
import type { AppEnv } from './types';

const VALID_FUEL_TYPES: readonly VehicleFuelType[] = ['diesel', 'petrol', 'ev'];
const DASHBOARD_PHOTO_RE = /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_DASHBOARD_PHOTO_LEN = 550_000;

function validateDashboardPhotoDataUrl(
  raw: unknown,
  label: string
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  const str = String(raw).trim();
  if (!str) return { ok: true, value: null };
  if (!DASHBOARD_PHOTO_RE.test(str)) {
    return { ok: false, error: `${label} must be a valid PNG, JPG, or WEBP image.` };
  }
  if (str.length > MAX_DASHBOARD_PHOTO_LEN) {
    return { ok: false, error: `${label} is too large after compression. Retake or choose a smaller image.` };
  }
  return { ok: true, value: str };
}

export function mapSubhireRow(row: Record<string, unknown>): SubhireReceipt {
  const photoIn = row.dashboard_photo_in ? String(row.dashboard_photo_in) : null;
  const photoOut = row.dashboard_photo_out ? String(row.dashboard_photo_out) : null;
  return {
    id: Number(row.id),
    vehicle_id: Number(row.vehicle_id),
    checklist_id:
      row.checklist_id !== null && row.checklist_id !== undefined ? Number(row.checklist_id) : null,
    subhirer_name: String(row.subhirer_name),
    representative: String(row.representative ?? ''),
    phone: String(row.phone),
    address: String(row.address ?? ''),
    received_mileage: Number(row.received_mileage),
    fuel_level: row.fuel_level as FuelLevel,
    opening_checklist_by: String(row.opening_checklist_by),
    notes: String(row.notes ?? ''),
    status: (row.status as 'ACTIVE' | 'RETURNED') || 'ACTIVE',
    received_at: String(row.received_at),
    device_time: row.device_time ? String(row.device_time) : null,
    release_mileage:
      row.release_mileage !== null && row.release_mileage !== undefined
        ? Number(row.release_mileage)
        : null,
    release_fuel_level: row.release_fuel_level ? (row.release_fuel_level as FuelLevel) : null,
    closing_checklist_by: row.closing_checklist_by ? String(row.closing_checklist_by) : null,
    release_notes: row.release_notes ? String(row.release_notes) : '',
    released_at: row.released_at ? String(row.released_at) : null,
    released_by:
      row.released_by !== null && row.released_by !== undefined ? Number(row.released_by) : null,
    released_by_name: row.released_by_name ? String(row.released_by_name) : undefined,
    release_device_time: row.release_device_time ? String(row.release_device_time) : null,
    created_by: Number(row.created_by),
    created_by_name: row.created_by_name ? String(row.created_by_name) : undefined,
    created_at: String(row.created_at),
    dashboard_photo_in: photoIn,
    dashboard_photo_in_at: row.dashboard_photo_in_at ? String(row.dashboard_photo_in_at) : null,
    has_dashboard_photo_in:
      row.has_dashboard_photo_in !== undefined
        ? Number(row.has_dashboard_photo_in) === 1
        : Boolean(photoIn),
    dashboard_photo_out: photoOut,
    dashboard_photo_out_at: row.dashboard_photo_out_at ? String(row.dashboard_photo_out_at) : null,
    has_dashboard_photo_out:
      row.has_dashboard_photo_out !== undefined
        ? Number(row.has_dashboard_photo_out) === 1
        : Boolean(photoOut),
    reg_number: String(row.reg_number),
    make_model: String(row.make_model),
    vehicle_type: String(row.vehicle_type),
    vehicle_class: row.vehicle_class as VehicleClass,
    checklist_hirer_name: row.checklist_hirer_name ? String(row.checklist_hirer_name) : null,
    checklist_hirer_type: row.checklist_hirer_type
      ? (row.checklist_hirer_type as 'renter' | 'owner')
      : null,
    checklist_status: row.checklist_status ? (String(row.checklist_status) as ChecklistStatus) : null,
    vehicle_current_mileage:
      row.vehicle_current_mileage !== null && row.vehicle_current_mileage !== undefined
        ? Number(row.vehicle_current_mileage)
        : undefined,
    vehicle_current_fuel: row.vehicle_current_fuel ? (row.vehicle_current_fuel as FuelLevel) : null,
    open_trip_id:
      row.open_trip_id !== null && row.open_trip_id !== undefined ? Number(row.open_trip_id) : null,
  };
}

export const SUBHIRE_LIST_SELECT = `
  SELECT
    sr.id, sr.vehicle_id, sr.checklist_id, sr.subhirer_name, sr.representative, sr.phone, sr.address,
    sr.received_mileage, sr.fuel_level, sr.opening_checklist_by, sr.notes, sr.status, sr.received_at, sr.device_time,
    sr.release_mileage, sr.release_fuel_level, sr.closing_checklist_by, sr.release_notes, sr.released_at, sr.released_by, sr.release_device_time,
    sr.created_by, sr.created_at,
    sr.dashboard_photo_in_at, sr.dashboard_photo_out_at,
    CASE WHEN sr.dashboard_photo_in IS NOT NULL AND sr.dashboard_photo_in != '' THEN 1 ELSE 0 END AS has_dashboard_photo_in,
    CASE WHEN sr.dashboard_photo_out IS NOT NULL AND sr.dashboard_photo_out != '' THEN 1 ELSE 0 END AS has_dashboard_photo_out,
    v.reg_number, v.make_model, v.vehicle_type, v.vehicle_class,
    v.last_known_mileage AS vehicle_current_mileage,
    v.last_fuel_level AS vehicle_current_fuel,
    ot.id AS open_trip_id,
    u.full_name AS created_by_name,
    ru.full_name AS released_by_name,
    chk.hirer_name AS checklist_hirer_name,
    chk.hirer_type AS checklist_hirer_type,
    chk.status AS checklist_status
  FROM subhire_receipts sr
  JOIN vehicles v ON v.id = sr.vehicle_id AND v.tenant_id = sr.tenant_id
  JOIN users u ON u.id = sr.created_by AND u.tenant_id = sr.tenant_id
  LEFT JOIN users ru ON ru.id = sr.released_by AND ru.tenant_id = sr.tenant_id
  LEFT JOIN trips ot ON ot.vehicle_id = v.id AND ot.tenant_id = sr.tenant_id AND ot.status = 'OPEN'
  LEFT JOIN checklists chk ON chk.id = sr.checklist_id AND chk.tenant_id = sr.tenant_id AND chk.deleted_at IS NULL
`;

const SUBHIRE_SELECT = `
  SELECT
    sr.*,
    CASE WHEN sr.dashboard_photo_in IS NOT NULL AND sr.dashboard_photo_in != '' THEN 1 ELSE 0 END AS has_dashboard_photo_in,
    CASE WHEN sr.dashboard_photo_out IS NOT NULL AND sr.dashboard_photo_out != '' THEN 1 ELSE 0 END AS has_dashboard_photo_out,
    v.reg_number, v.make_model, v.vehicle_type, v.vehicle_class,
    v.last_known_mileage AS vehicle_current_mileage,
    v.last_fuel_level AS vehicle_current_fuel,
    ot.id AS open_trip_id,
    u.full_name AS created_by_name,
    ru.full_name AS released_by_name,
    chk.hirer_name AS checklist_hirer_name,
    chk.hirer_type AS checklist_hirer_type,
    chk.status AS checklist_status
  FROM subhire_receipts sr
  JOIN vehicles v ON v.id = sr.vehicle_id AND v.tenant_id = sr.tenant_id
  JOIN users u ON u.id = sr.created_by AND u.tenant_id = sr.tenant_id
  LEFT JOIN users ru ON ru.id = sr.released_by AND ru.tenant_id = sr.tenant_id
  LEFT JOIN trips ot ON ot.vehicle_id = v.id AND ot.tenant_id = sr.tenant_id AND ot.status = 'OPEN'
  LEFT JOIN checklists chk ON chk.id = sr.checklist_id AND chk.tenant_id = sr.tenant_id AND chk.deleted_at IS NULL
`;

export function registerSubhireRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, getClientIp, getUserAgent } = deps;

  app.get('/subhires', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') || 50)));
    const statusFilter = String(c.req.query('status') || '').trim().toUpperCase();
    const clauses: string[] = ['sr.tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (actor.role === 'DRIVER') {
      clauses.push('sr.created_by = ?');
      params.push(actor.id);
    }
    if (statusFilter === 'ACTIVE' || statusFilter === 'RETURNED') {
      clauses.push('sr.status = ?');
      params.push(statusFilter);
    }
    const whereSql = `WHERE ${clauses.join(' AND ')}`;
    params.push(limit);

    const { results } = await c.env.DB.prepare(
      `${SUBHIRE_LIST_SELECT}
       ${whereSql}
       ORDER BY sr.id DESC
       LIMIT ?`
    )
      .bind(...params)
      .all<Record<string, unknown>>();

    return c.json({ items: results.map(mapSubhireRow) });
  });

  app.get('/subhires/:id', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Invalid subhire receipt ID.' }, 400);
    }
    const row = await c.env.DB.prepare(`${SUBHIRE_SELECT} WHERE sr.id = ? AND sr.tenant_id = ?`)
      .bind(id, tenantId)
      .first<Record<string, unknown>>();
    if (!row) {
      return c.json({ error: 'Subhire receipt not found.' }, 404);
    }
    if (actor.role === 'DRIVER' && Number(row.created_by) !== actor.id) {
      return c.json({ error: 'You do not have permission to view this subhire receipt.' }, 403);
    }
    return c.json({ receipt: mapSubhireRow(row) });
  });

  app.post('/subhires', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    let body: CreateSubhirePayload;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request payload.' }, 400);
    }

    const subhirerName = String(body.subhirer_name || '').trim();
    const representative = String(body.representative || '').trim();
    const phone = String(body.phone || '').trim();
    const address = String(body.address || '').trim();
    const receivedMileage = Number(body.received_mileage);
    const fuelLevel = body.fuel_level;
    const checklistBy = String(body.opening_checklist_by || '').trim();
    const notes = String(body.notes || '').trim();
    const deviceTime = body.device_time ? String(body.device_time).trim() : null;
    const photoInCheck = validateDashboardPhotoDataUrl(body.dashboard_photo_in, 'Receiving dashboard photo');
    if (!photoInCheck.ok) {
      return c.json({ error: photoInCheck.error }, 400);
    }
    const dashboardPhotoIn = photoInCheck.value;

    if (subhirerName.length < 2) {
      return c.json({ error: 'Enter the Subhirer Name.' }, 400);
    }
    if (phone.length < 5) {
      return c.json({ error: 'Enter a valid Subhirer phone number.' }, 400);
    }
    if (!Number.isInteger(receivedMileage) || receivedMileage < 0) {
      return c.json({ error: 'Mileage when received must be a whole number 0 or greater.' }, 400);
    }
    if (!fuelLevel || !(FUEL_LEVELS as readonly string[]).includes(fuelLevel)) {
      return c.json({ error: 'Select the fuel level when received.' }, 400);
    }
    if (!checklistBy) {
      return c.json({ error: 'Enter the name of the person who did the checklist.' }, 400);
    }

    let parsedChecklistId: number | null = null;
    if (body.checklist_id !== undefined && body.checklist_id !== null && Number(body.checklist_id) !== 0) {
      const candidateId = Number(body.checklist_id);
      if (!Number.isInteger(candidateId) || candidateId <= 0) {
        return c.json({ error: 'Invalid linked checklist ID.' }, 400);
      }
      parsedChecklistId = candidateId;
    }

    let existingVehicleRow: Record<string, unknown> | null = null;
    let newSubhireVehicleSpec: {
      regNumber: string;
      vehicleType: string;
      vehicleClass: VehicleClass;
      formattedMakeModel: string;
      colour: string | null;
      fuelType: VehicleFuelType;
      condition: VehicleCondition;
      effectiveMileage: number;
      nextServiceDueKm: number | null;
      saveToDirectory: boolean;
    } | null = null;

    if (body.new_vehicle) {
      const nv = body.new_vehicle;
      const regNumber = String(nv.reg_number || '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, ' ');
      const vehicleType = String(nv.vehicle_type || '').trim();
      const formattedMakeModel = formatSubhiredMakeModel(String(nv.make_model || ''));
      const colour = nv.colour ? String(nv.colour).trim() : null;
      const fuelType: VehicleFuelType = VALID_FUEL_TYPES.includes(nv.fuel_type as VehicleFuelType)
        ? (nv.fuel_type as VehicleFuelType)
        : 'petrol';
      const condition = (nv.condition || 'Good') as VehicleCondition;
      const startMileage =
        nv.last_known_mileage !== undefined && nv.last_known_mileage !== null
          ? Number(nv.last_known_mileage)
          : receivedMileage;
      const saveToDirectory = nv.save_to_directory !== false;
      const nextServiceDueKm =
        nv.next_service_due_km !== undefined &&
        nv.next_service_due_km !== null &&
        String(nv.next_service_due_km).trim() !== ''
          ? Number(nv.next_service_due_km)
          : null;

      if (regNumber.length < 3) {
        return c.json({ error: 'Registration number must be at least 3 characters.' }, 400);
      }
      const vehicleClass = VEHICLE_TYPE_TO_CLASS[vehicleType];
      if (!vehicleClass) {
        return c.json({ error: 'Choose a valid Vehicle Type.' }, 400);
      }
      if (String(nv.make_model || '').trim().length < 2) {
        return c.json({ error: 'Enter the vehicle Make & Model.' }, 400);
      }
      if (!(VEHICLE_CONDITIONS as readonly string[]).includes(condition)) {
        return c.json({ error: 'Choose a valid Vehicle Condition.' }, 400);
      }
      if (condition === 'Accident' || condition === 'Grounded') {
        return c.json(
          { error: `A subhired vehicle marked "${condition}" cannot be received into active fleet.` },
          400
        );
      }
      if (!Number.isInteger(startMileage) || startMileage < 0) {
        return c.json({ error: 'Current odometer must be a whole number 0 or greater.' }, 400);
      }
      if (
        nextServiceDueKm !== null &&
        (!Number.isInteger(nextServiceDueKm) || nextServiceDueKm < 0)
      ) {
        return c.json(
          { error: 'Next service due mileage must be a whole number 0 or greater.' },
          400
        );
      }

      const existingVehicle = await c.env.DB.prepare(
        'SELECT id, active FROM vehicles WHERE UPPER(reg_number) = ? AND tenant_id = ?'
      )
        .bind(regNumber, tenantId)
        .first<{ id: number; active: number }>();

      if (existingVehicle) {
        return c.json(
          {
            error:
              existingVehicle.active === 1
                ? `Vehicle "${regNumber}" is already in the Vehicles Directory. Pick it from the existing vehicle selector instead.`
                : `Vehicle "${regNumber}" already exists in past records. Use a different registration or ask a Supervisor to re-enable it.`,
          },
          409
        );
      }

      newSubhireVehicleSpec = {
        regNumber,
        vehicleType,
        vehicleClass,
        formattedMakeModel,
        colour,
        fuelType,
        condition,
        effectiveMileage: Math.max(startMileage, receivedMileage),
        nextServiceDueKm,
        saveToDirectory,
      };
    } else if (body.vehicle_id && Number.isInteger(Number(body.vehicle_id)) && Number(body.vehicle_id) > 0) {
      existingVehicleRow = await c.env.DB.prepare('SELECT * FROM vehicles WHERE id = ? AND tenant_id = ?')
        .bind(Number(body.vehicle_id), tenantId)
        .first<Record<string, unknown>>();
      if (!existingVehicleRow || Number(existingVehicleRow.active) !== 1) {
        return c.json({ error: 'The selected vehicle is inactive or does not exist.' }, 404);
      }
      if (existingVehicleRow.condition === 'Accident' || existingVehicleRow.condition === 'Grounded') {
        return c.json(
          { error: `${existingVehicleRow.reg_number} is marked "${existingVehicleRow.condition}" and cannot be received into active fleet.` },
          400
        );
      }
    } else {
      return c.json({ error: 'Enter the subhired vehicle details or select an existing vehicle.' }, 400);
    }

    let linkedChecklistId: number | null = null;
    if (parsedChecklistId !== null) {
      const chkRow = await c.env.DB.prepare(
        `SELECT id, hirer_type, hirer_name, vehicle_id, reg_number, vehicle_type, hire_date, created_at, created_by, deleted_at
         FROM checklists WHERE id = ? AND tenant_id = ?`
      )
        .bind(parsedChecklistId, tenantId)
        .first<{
          id: number;
          hirer_type: string;
          hirer_name: string;
          vehicle_id: number;
          reg_number: string;
          vehicle_type: string;
          hire_date: string;
          created_at: string;
          created_by: number;
          deleted_at: string | null;
        }>();
      if (!chkRow || chkRow.deleted_at) {
        return c.json({ error: 'Selected checklist was not found.' }, 404);
      }
      if (actor.role === 'DRIVER' && Number(chkRow.created_by) !== actor.id) {
        return c.json({ error: 'You can only link checklists that you created.' }, 403);
      }

      const targetRegNumber = newSubhireVehicleSpec
        ? newSubhireVehicleSpec.regNumber
        : String(existingVehicleRow!.reg_number);
      const targetVehicleType = newSubhireVehicleSpec
        ? newSubhireVehicleSpec.vehicleType
        : String(existingVehicleRow!.vehicle_type);
      const logDateYmd = toHarareYmd(
        deviceTime && !Number.isNaN(new Date(deviceTime).getTime())
          ? new Date(deviceTime)
          : new Date()
      );

      const matchResult = evaluateChecklistVehicleMatch(
        {
          hirer_type: chkRow.hirer_type as 'renter' | 'owner',
          hirer_name: chkRow.hirer_name,
          reg_number: chkRow.reg_number,
          vehicle_type: chkRow.vehicle_type,
          created_at: chkRow.created_at,
        },
        {
          expectedHirerType: 'owner',
          partyName: subhirerName,
          regNumber: targetRegNumber,
          vehicleType: targetVehicleType,
          logDateYmd,
        }
      );
      if (!matchResult.matched) {
        return c.json({ error: matchResult.reasons[0] }, 400);
      }
      linkedChecklistId = parsedChecklistId;
    }

    let vehicleRow: Record<string, unknown> | null = null;
    let vehicleCreatedInline = false;

    if (newSubhireVehicleSpec) {
      const vIns = await c.env.DB.prepare(
        `INSERT INTO vehicles (
           tenant_id, reg_number, vehicle_type, vehicle_class, make_model, colour, fuel_type,
           condition, last_known_mileage, last_fuel_level, next_service_due_km, next_service_mileage,
           ownership_type, active
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SUBHIRED', ?)`
      )
        .bind(
          tenantId,
          newSubhireVehicleSpec.regNumber,
          newSubhireVehicleSpec.vehicleType,
          newSubhireVehicleSpec.vehicleClass,
          newSubhireVehicleSpec.formattedMakeModel,
          newSubhireVehicleSpec.colour,
          newSubhireVehicleSpec.fuelType,
          newSubhireVehicleSpec.condition,
          newSubhireVehicleSpec.effectiveMileage,
          fuelLevel,
          newSubhireVehicleSpec.nextServiceDueKm,
          newSubhireVehicleSpec.nextServiceDueKm,
          newSubhireVehicleSpec.saveToDirectory ? 1 : 0
        )
        .run();

      const newVehicleId = Number(vIns.meta.last_row_id);
      vehicleRow = await c.env.DB.prepare('SELECT * FROM vehicles WHERE id = ? AND tenant_id = ?')
        .bind(newVehicleId, tenantId)
        .first<Record<string, unknown>>();
      vehicleCreatedInline = true;

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: newSubhireVehicleSpec.saveToDirectory ? 'VEHICLE_CREATED' : 'VEHICLE_ONE_TIME_SUBHIRE',
        entity: 'vehicles',
        entityId: newVehicleId,
        newValue: {
          reg_number: newSubhireVehicleSpec.regNumber,
          vehicle_type: newSubhireVehicleSpec.vehicleType,
          vehicle_class: newSubhireVehicleSpec.vehicleClass,
          make_model: newSubhireVehicleSpec.formattedMakeModel,
          colour: newSubhireVehicleSpec.colour,
          fuel_type: newSubhireVehicleSpec.fuelType,
          condition: newSubhireVehicleSpec.condition,
          last_known_mileage: newSubhireVehicleSpec.effectiveMileage,
          next_service_due_km: newSubhireVehicleSpec.nextServiceDueKm,
          saved_to_directory: newSubhireVehicleSpec.saveToDirectory,
          subhired: true,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });
    } else {
      const nextMileage = Math.max(Number(existingVehicleRow!.last_known_mileage ?? 0), receivedMileage);
      await c.env.DB.prepare(
        `UPDATE vehicles SET last_known_mileage = ?, last_fuel_level = ? WHERE id = ? AND tenant_id = ?`
      )
        .bind(nextMileage, fuelLevel, Number(existingVehicleRow!.id), tenantId)
        .run();
      vehicleRow = await c.env.DB.prepare('SELECT * FROM vehicles WHERE id = ? AND tenant_id = ?')
        .bind(Number(existingVehicleRow!.id), tenantId)
        .first<Record<string, unknown>>();
    }

    const vehicleId = Number(vehicleRow!.id);
    const nowIso = new Date().toISOString();

    const ins = await c.env.DB.prepare(
      `INSERT INTO subhire_receipts (
         tenant_id, vehicle_id, checklist_id, subhirer_name, representative, phone, address,
         received_mileage, fuel_level, opening_checklist_by, notes, status, received_at, device_time, created_by,
         dashboard_photo_in, dashboard_photo_in_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`
    )
      .bind(
        tenantId,
        vehicleId,
        linkedChecklistId,
        subhirerName,
        representative,
        phone,
        address,
        receivedMileage,
        fuelLevel,
        checklistBy,
        notes,
        nowIso,
        deviceTime,
        actor.id,
        dashboardPhotoIn,
        dashboardPhotoIn ? nowIso : null
      )
      .run();

    const receiptId = Number(ins.meta.last_row_id);
    const createdRow = await c.env.DB.prepare(`${SUBHIRE_SELECT} WHERE sr.id = ? AND sr.tenant_id = ?`)
      .bind(receiptId, tenantId)
      .first<Record<string, unknown>>();
    const receipt = mapSubhireRow(createdRow!);
    const mappedVehicle: Vehicle = mapVehicleRow({
      ...vehicleRow!,
      open_trip_id: null,
      open_trip_type: null,
    });

    await recordAudit(c.env.DB, {
      tenantId,
      userId: actor.id,
      username: actor.username,
      userRole: actor.role,
      action: 'SUBHIRE_VEHICLE_RECEIVED',
      entity: 'subhire_receipts',
      entityId: receiptId,
      newValue: {
        vehicle_id: vehicleId,
        reg_number: receipt.reg_number,
        make_model: receipt.make_model,
        subhirer_name: subhirerName,
        representative,
        phone,
        address,
        received_mileage: receivedMileage,
        fuel_level: fuelLevel,
        opening_checklist_by: checklistBy,
        checklist_id: linkedChecklistId,
        vehicle_created_inline: vehicleCreatedInline,
      },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    await notifyManagersInApp(
      c.env.DB,
      {
        eventType: 'SUBHIRE_VEHICLE_RECEIVED',
        priority: 'NORMAL',
        title: `Subhired Vehicle Received: ${receipt.reg_number}`,
        body: `${actor.full_name} received ${receipt.reg_number} (${receipt.make_model}) from subhirer ${subhirerName}${
          representative ? ` (Rep: ${representative})` : ''
        } at ${receivedMileage.toLocaleString()} km (Fuel ${fuelLevel}).`,
      },
      { env: c.env, tenantId }
    );

    if (
      mappedVehicle.next_service_due_km !== null &&
      mappedVehicle.next_service_due_km !== undefined
    ) {
      await checkAndNotifyVehicleServiceDues(c.env.DB, { env: c.env, tenantId });
    }
    await checkAndNotifyPartsTrackingDues(c.env.DB, { env: c.env, tenantId });

    return c.json({ receipt, vehicle: mappedVehicle }, 201);
  });

  app.post('/subhires/:id/release', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const receiptId = Number(c.req.param('id'));
    if (!Number.isInteger(receiptId) || receiptId <= 0) {
      return c.json({ error: 'Invalid subhire receipt ID.' }, 400);
    }

    const existingRow = await c.env.DB.prepare(`${SUBHIRE_SELECT} WHERE sr.id = ? AND sr.tenant_id = ?`)
      .bind(receiptId, tenantId)
      .first<Record<string, unknown>>();
    if (!existingRow) {
      return c.json({ error: 'Subhire receipt record not found.' }, 404);
    }
    if (actor.role === 'DRIVER' && Number(existingRow.created_by) !== actor.id) {
      return c.json({ error: 'You can only release subhired vehicles that you logged.' }, 403);
    }
    if (String(existingRow.status) !== 'ACTIVE') {
      return c.json({ error: 'This subhired vehicle has already been released to the owner.' }, 409);
    }

    const existingReceipt = mapSubhireRow(existingRow);

    if (existingReceipt.open_trip_id) {
      return c.json(
        {
          error: `${existingReceipt.reg_number} is currently out on active Trip #${existingReceipt.open_trip_id}. Record that trip return first before releasing to the owner.`,
        },
        400
      );
    }

    let body: ReleaseSubhirePayload;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid release request payload.' }, 400);
    }

    const releaseMileage = Number(body.release_mileage);
    const fuelOut = body.fuel_out;
    const closingChecklistBy = String(body.closing_checklist_by || '').trim();
    const releaseNotes = String(body.notes || '').trim();
    const deviceTime = body.device_time ? String(body.device_time).trim() : null;
    const photoOutCheck = validateDashboardPhotoDataUrl(body.dashboard_photo_out, 'Release dashboard photo');
    if (!photoOutCheck.ok) {
      return c.json({ error: photoOutCheck.error }, 400);
    }
    const dashboardPhotoOut = photoOutCheck.value;

    if (!Number.isInteger(releaseMileage) || releaseMileage < 0) {
      return c.json({ error: 'Mileage out when releasing must be a whole number 0 or greater.' }, 400);
    }
    if (releaseMileage < existingReceipt.received_mileage) {
      return c.json(
        {
          error: `Mileage out (${releaseMileage.toLocaleString()} km) cannot be less than mileage when received (${existingReceipt.received_mileage.toLocaleString()} km).`,
        },
        400
      );
    }
    if (!fuelOut || !(FUEL_LEVELS as readonly string[]).includes(fuelOut)) {
      return c.json({ error: 'Select the fuel level out when releasing to the owner.' }, 400);
    }
    if (!closingChecklistBy) {
      return c.json({ error: 'Enter the name of the person who completed the release checklist.' }, 400);
    }

    let nextChecklistId = existingReceipt.checklist_id;
    if (body.checklist_id !== undefined && body.checklist_id !== null && Number(body.checklist_id) !== 0) {
      const candidateId = Number(body.checklist_id);
      if (!Number.isInteger(candidateId) || candidateId <= 0) {
        return c.json({ error: 'Invalid linked checklist ID.' }, 400);
      }
      const chkRow = await c.env.DB.prepare(
        `SELECT id, hirer_type, hirer_name, vehicle_id, reg_number, vehicle_type, created_by, deleted_at
         FROM checklists WHERE id = ? AND tenant_id = ?`
      )
        .bind(candidateId, tenantId)
        .first<{
          id: number;
          hirer_type: string;
          hirer_name: string;
          vehicle_id: number;
          reg_number: string;
          vehicle_type: string;
          created_by: number;
          deleted_at: string | null;
        }>();
      if (!chkRow || chkRow.deleted_at) {
        return c.json({ error: 'Selected checklist was not found.' }, 404);
      }
      if (actor.role === 'DRIVER' && Number(chkRow.created_by) !== actor.id) {
        return c.json({ error: 'You can only link checklists that you created.' }, 403);
      }
      if (chkRow.hirer_type !== 'owner') {
        return c.json({ error: "Only checklists with Owner's Name in Section A can be linked to Subhirer releases." }, 400);
      }
      if (normalizeMatchReg(chkRow.reg_number) !== normalizeMatchReg(existingReceipt.reg_number)) {
        return c.json(
          { error: `Checklist registration (${chkRow.reg_number}) must match vehicle registration (${existingReceipt.reg_number}).` },
          400
        );
      }
      if (normalizeMatchVehicleType(chkRow.vehicle_type) !== normalizeMatchVehicleType(existingReceipt.vehicle_type)) {
        return c.json(
          { error: `Checklist vehicle type (${chkRow.vehicle_type}) must match vehicle type (${existingReceipt.vehicle_type}).` },
          400
        );
      }
      if (normalizeMatchName(chkRow.hirer_name) !== normalizeMatchName(existingReceipt.subhirer_name)) {
        return c.json(
          { error: `Checklist Owner's Name (${chkRow.hirer_name}) must match Subhirer Name (${existingReceipt.subhirer_name}).` },
          400
        );
      }
      nextChecklistId = candidateId;
    }

    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `UPDATE subhire_receipts
       SET status = 'RETURNED',
           checklist_id = COALESCE(?, checklist_id),
           release_mileage = ?,
           release_fuel_level = ?,
           closing_checklist_by = ?,
           release_notes = ?,
           released_at = ?,
           released_by = ?,
           release_device_time = ?,
           dashboard_photo_out = ?,
           dashboard_photo_out_at = ?
       WHERE id = ? AND tenant_id = ?`
    )
      .bind(
        nextChecklistId,
        releaseMileage,
        fuelOut,
        closingChecklistBy,
        releaseNotes,
        nowIso,
        actor.id,
        deviceTime,
        dashboardPhotoOut,
        dashboardPhotoOut ? nowIso : null,
        receiptId,
        tenantId
      )
      .run();

    // Update vehicle odometer & fuel; archive subhired vehicle from active dispatch if no other active receipt remains
    const otherActive = await c.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM subhire_receipts WHERE vehicle_id = ? AND tenant_id = ? AND status = 'ACTIVE' AND id != ?`
    )
      .bind(existingReceipt.vehicle_id, tenantId, receiptId)
      .first<{ cnt: number }>();
    const isSubhiredVehicle = /\(subhired\)$/i.test(existingReceipt.make_model.trim());
    const shouldArchive = isSubhiredVehicle && Number(otherActive?.cnt ?? 0) === 0;

    await c.env.DB.prepare(
      `UPDATE vehicles
       SET last_known_mileage = CASE WHEN ? > last_known_mileage THEN ? ELSE last_known_mileage END,
           last_closing_mileage = ?,
           last_fuel_level = ?,
           active = CASE WHEN ? = 1 THEN 0 ELSE active END
       WHERE id = ? AND tenant_id = ?`
    )
      .bind(
        releaseMileage,
        releaseMileage,
        releaseMileage,
        fuelOut,
        shouldArchive ? 1 : 0,
        existingReceipt.vehicle_id,
        tenantId
      )
      .run();

    const updatedRow = await c.env.DB.prepare(`${SUBHIRE_SELECT} WHERE sr.id = ? AND sr.tenant_id = ?`)
      .bind(receiptId, tenantId)
      .first<Record<string, unknown>>();
    const vehicleRow = await c.env.DB.prepare('SELECT * FROM vehicles WHERE id = ? AND tenant_id = ?')
      .bind(existingReceipt.vehicle_id, tenantId)
      .first<Record<string, unknown>>();

    const receipt = mapSubhireRow(updatedRow!);
    const mappedVehicle: Vehicle = mapVehicleRow({
      ...vehicleRow!,
      open_trip_id: null,
      open_trip_type: null,
    });

    await recordAudit(c.env.DB, {
      tenantId,
      userId: actor.id,
      username: actor.username,
      userRole: actor.role,
      action: 'SUBHIRE_VEHICLE_RELEASED',
      entity: 'subhire_receipts',
      entityId: receiptId,
      oldValue: {
        status: existingReceipt.status,
        received_mileage: existingReceipt.received_mileage,
        fuel_level: existingReceipt.fuel_level,
        checklist_id: existingReceipt.checklist_id,
      },
      newValue: {
        status: 'RETURNED',
        vehicle_id: receipt.vehicle_id,
        reg_number: receipt.reg_number,
        make_model: receipt.make_model,
        subhirer_name: receipt.subhirer_name,
        release_mileage: releaseMileage,
        release_fuel_level: fuelOut,
        closing_checklist_by: closingChecklistBy,
        checklist_id: receipt.checklist_id,
        released_at: nowIso,
        archived_vehicle: shouldArchive,
      },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    await notifyManagersInApp(
      c.env.DB,
      {
        eventType: 'SUBHIRE_VEHICLE_RELEASED',
        priority: 'NORMAL',
        title: `Subhired Vehicle Released: ${receipt.reg_number}`,
        body: `${actor.full_name} released ${receipt.reg_number} (${receipt.make_model}) back to owner ${receipt.subhirer_name} at ${releaseMileage.toLocaleString()} km (Fuel ${fuelOut}).`,
      },
      { env: c.env, tenantId }
    );

    return c.json({ receipt, vehicle: mappedVehicle });
  });
}
