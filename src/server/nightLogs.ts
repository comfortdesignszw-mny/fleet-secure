import type { Hono } from 'hono';
import {
  toHarareYmd,
  type AvailableNaChoice,
  type CreateVehicleNightLogPayload,
  type DerivedStatus,
  type NightLogReminderStatus,
  type NightLogTripStatus,
  type TripType,
  type UserPublic,
  type VehicleNightLogEntry,
  type VehicleNightLogRecord,
  type VehicleNightLogTemplateRow,
} from '../shared/types';
import { recordAudit } from './audit';
import type { RouteAuthDeps } from './directories';
import type { AppEnv, D1DatabaseLike } from './types';

function getHarareClockParts(now: Date = new Date()): {
  todayHarare: string;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Harare',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const todayHarare = `${get('year')}-${get('month')}-${get('day')}`;
  const rawHour = Number(get('hour'));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(get('minute'));
  return { todayHarare, hour, minute };
}

export async function getNightLogReminderStatusForTenant(
  db: D1DatabaseLike,
  tenantId: number,
  userRole: string,
  now: Date = new Date()
): Promise<NightLogReminderStatus> {
  const { todayHarare, hour, minute } = getHarareClockParts(now);
  const inWindow = hour >= 18 && hour < 20;

  const existing = await db
    .prepare(
      `SELECT id FROM vehicle_night_logs WHERE tenant_id = ? AND log_date = ? LIMIT 1`
    )
    .bind(tenantId, todayHarare)
    .first<{ id: number }>();

  const hasTodayLog = Boolean(existing);
  return {
    todayHarare,
    currentHourHarare: hour,
    currentMinuteHarare: minute,
    inWindow,
    hasTodayLog,
    shouldRemindSupervisor: inWindow && !hasTodayLog && userRole === 'SUPERVISOR',
    windowLabel: '18:00 – 20:00',
  };
}

function normalizeTripStatus(raw: unknown, inYard: boolean): NightLogTripStatus {
  if (
    raw === 'IN_YARD' ||
    raw === 'OUT_ON_HIRE' ||
    raw === 'OUT_ON_ERRAND' ||
    raw === 'NOT_ON_YARD'
  ) {
    return raw;
  }
  return inYard ? 'IN_YARD' : 'NOT_ON_YARD';
}

function mapEntryRow(row: Record<string, unknown>): VehicleNightLogEntry {
  const inYard = row.in_yard === undefined || row.in_yard === null ? true : Number(row.in_yard) === 1;
  return {
    id: Number(row.id),
    night_log_id: Number(row.night_log_id),
    vehicle_id: Number(row.vehicle_id),
    reg_number: String(row.reg_number),
    make_model: String(row.make_model),
    in_yard: inYard,
    trip_status: normalizeTripStatus(row.trip_status, inYard),
    trip_id:
      row.trip_id !== null && row.trip_id !== undefined ? Number(row.trip_id) : null,
    doors_locked:
      row.doors_locked !== null && row.doors_locked !== undefined
        ? Number(row.doors_locked) === 1
        : null,
    car_radio:
      row.car_radio === 'Available' || row.car_radio === 'N/A'
        ? (row.car_radio as AvailableNaChoice)
        : null,
    spare_wheel:
      row.spare_wheel === 'Available' || row.spare_wheel === 'N/A'
        ? (row.spare_wheel as AvailableNaChoice)
        : null,
    wheel_covers_all:
      row.wheel_covers_all !== null && row.wheel_covers_all !== undefined
        ? Number(row.wheel_covers_all) === 1
        : null,
    wheel_covers_count:
      row.wheel_covers_count !== null && row.wheel_covers_count !== undefined
        ? Number(row.wheel_covers_count)
        : null,
    wheel_caps_all:
      row.wheel_caps_all !== null && row.wheel_caps_all !== undefined
        ? Number(row.wheel_caps_all) === 1
        : null,
    wheel_caps_count:
      row.wheel_caps_count !== null && row.wheel_caps_count !== undefined
        ? Number(row.wheel_caps_count)
        : null,
    remarks: String(row.remarks ?? ''),
  };
}

async function fetchNightLogsWithEntries(
  db: D1DatabaseLike,
  tenantId: number,
  dateFilter: string,
  limit: number
): Promise<VehicleNightLogRecord[]> {
  const clauses: string[] = ['tenant_id = ?'];
  const params: unknown[] = [tenantId];

  if (dateFilter) {
    clauses.push('log_date = ?');
    params.push(dateFilter);
  }

  const { results: headerRows } = await db
    .prepare(
      `SELECT * FROM vehicle_night_logs
       WHERE ${clauses.join(' AND ')}
       ORDER BY log_date DESC, id DESC
       LIMIT ?`
    )
    .bind(...params, limit)
    .all<Record<string, unknown>>();

  if (headerRows.length === 0) return [];

  const logIds = headerRows.map((r) => Number(r.id));
  const placeholders = logIds.map(() => '?').join(', ');

  const { results: entryRows } = await db
    .prepare(
      `SELECT * FROM vehicle_night_log_entries
       WHERE tenant_id = ? AND night_log_id IN (${placeholders})
       ORDER BY id ASC`
    )
    .bind(tenantId, ...logIds)
    .all<Record<string, unknown>>();

  const entriesByLogId = new Map<number, VehicleNightLogEntry[]>();
  for (const er of entryRows) {
    const mapped = mapEntryRow(er);
    const list = entriesByLogId.get(mapped.night_log_id) ?? [];
    list.push(mapped);
    entriesByLogId.set(mapped.night_log_id, list);
  }

  return headerRows.map((h) => {
    const entries = entriesByLogId.get(Number(h.id)) ?? [];
    const fallbackInYard = entries.filter((e) => e.in_yard).length;
    const fallbackOut = entries.filter(
      (e) => e.trip_status === 'OUT_ON_HIRE' || e.trip_status === 'OUT_ON_ERRAND'
    ).length;
    const fallbackUnlocked = entries.filter(
      (e) => e.in_yard && e.doors_locked === false
    ).length;

    return {
      id: Number(h.id),
      tenant_id: Number(h.tenant_id),
      log_date: String(h.log_date),
      logged_at: String(h.logged_at),
      submitted_by_user_id: Number(h.submitted_by_user_id),
      submitted_by_name: String(h.submitted_by_name),
      vehicle_count: Number(h.vehicle_count ?? fallbackInYard),
      total_fleet:
        h.total_fleet !== undefined && h.total_fleet !== null && Number(h.total_fleet) > 0
          ? Number(h.total_fleet)
          : Math.max(entries.length, Number(h.vehicle_count ?? 0)),
      vehicles_in_yard:
        h.vehicles_in_yard !== undefined && h.vehicles_in_yard !== null
          ? Number(h.vehicles_in_yard)
          : fallbackInYard,
      vehicles_out_on_trip:
        h.vehicles_out_on_trip !== undefined && h.vehicles_out_on_trip !== null
          ? Number(h.vehicles_out_on_trip)
          : fallbackOut,
      vehicles_unlocked:
        h.vehicles_unlocked !== undefined && h.vehicles_unlocked !== null
          ? Number(h.vehicles_unlocked)
          : fallbackUnlocked,
      notes: String(h.notes ?? ''),
      created_at: String(h.created_at),
      entries,
    };
  });
}

export function registerNightLogRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, requireRole, getClientIp, getUserAgent } = deps;

  // Lookup all active vehicles in tenant's directory with active open Hire / Errand detection
  app.get(
    '/night-logs/template',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const now = new Date();
      const serverTimestampIso = now.toISOString();
      const serverDateHarare = toHarareYmd(now);

      const { results: rows } = await c.env.DB.prepare(
        `SELECT v.id, v.reg_number, v.make_model, v.vehicle_type,
                ot.id AS open_trip_id,
                ot.trip_type AS open_trip_type
         FROM vehicles v
         LEFT JOIN trips ot
           ON ot.vehicle_id = v.id AND ot.tenant_id = v.tenant_id AND ot.status = 'OPEN'
         WHERE v.tenant_id = ? AND v.active = 1
         ORDER BY v.reg_number ASC, ot.id DESC`
      )
        .bind(tenantId)
        .all<{
          id: number;
          reg_number: string;
          make_model: string;
          vehicle_type: string;
          open_trip_id: number | null;
          open_trip_type: string | null;
        }>();

      const seenIds = new Set<number>();
      const vehicles: VehicleNightLogTemplateRow[] = [];
      for (const r of rows) {
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        const openTripType: TripType | null =
          r.open_trip_type === 'HIRE' || r.open_trip_type === 'ERRAND'
            ? r.open_trip_type
            : null;
        const derived_status: DerivedStatus =
          openTripType === 'HIRE'
            ? 'Out on Hire'
            : openTripType === 'ERRAND'
              ? 'Out on Errand'
              : 'Available';
        const open_trip_label =
          openTripType === 'HIRE'
            ? `${r.reg_number} out on Hire`
            : openTripType === 'ERRAND'
              ? `${r.reg_number} out on Errands`
              : null;

        vehicles.push({
          vehicle_id: r.id,
          reg_number: r.reg_number,
          make_model: r.make_model,
          vehicle_type: r.vehicle_type,
          derived_status,
          open_trip_id: r.open_trip_id !== null && r.open_trip_id !== undefined ? Number(r.open_trip_id) : null,
          open_trip_type: openTripType,
          open_trip_label,
        });
      }

      const reminderStatus = await getNightLogReminderStatusForTenant(
        c.env.DB,
        tenantId,
        actor.role,
        now
      );

      return c.json({
        vehicles,
        serverDateHarare,
        serverTimestampIso,
        reminderStatus,
      });
    }
  );

  // Reminder status for Supervisors/Admins
  app.get(
    '/night-logs/reminder-status',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const reminderStatus = await getNightLogReminderStatusForTenant(
        c.env.DB,
        tenantId,
        actor.role
      );
      return c.json({ reminderStatus });
    }
  );

  // List entry history (ADMIN & SUPERVISOR only)
  app.get(
    '/night-logs',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const dateFilter = (c.req.query('date') || '').trim();
      const limit = Math.min(90, Math.max(1, Number(c.req.query('limit') || 30)));

      if (dateFilter && !/^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
        return c.json({ error: 'Date filter must use YYYY-MM-DD format.' }, 400);
      }

      const [items, reminderStatus] = await Promise.all([
        fetchNightLogsWithEntries(c.env.DB, tenantId, dateFilter, limit),
        getNightLogReminderStatusForTenant(c.env.DB, tenantId, actor.role),
      ]);

      return c.json({ items, reminderStatus });
    }
  );

  // Create Daily Vehicle Night Log submission (ADMIN & SUPERVISOR only)
  app.post(
    '/night-logs',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;

      let body: CreateVehicleNightLogPayload;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      if (!Array.isArray(body.entries) || body.entries.length === 0) {
        return c.json(
          { error: 'At least one vehicle row is required for the Night Log.' },
          400
        );
      }

      const notes = String(body.notes ?? '').trim();
      if (notes.length > 1000) {
        return c.json({ error: 'Night log summary notes must be 1000 characters or fewer.' }, 400);
      }

      const { results: tenantVehicles } = await c.env.DB.prepare(
        `SELECT id, reg_number, make_model FROM vehicles WHERE tenant_id = ? AND active = 1`
      )
        .bind(tenantId)
        .all<{ id: number; reg_number: string; make_model: string }>();

      const { results: openTrips } = await c.env.DB.prepare(
        `SELECT id, vehicle_id, trip_type FROM trips WHERE tenant_id = ? AND status = 'OPEN' ORDER BY id DESC`
      )
        .bind(tenantId)
        .all<{ id: number; vehicle_id: number; trip_type: TripType }>();

      const openTripByVehicle = new Map<number, { id: number; trip_type: TripType }>();
      for (const t of openTrips) {
        const vid = Number(t.vehicle_id);
        if (!openTripByVehicle.has(vid)) {
          openTripByVehicle.set(vid, { id: Number(t.id), trip_type: t.trip_type });
        }
      }

      const vehicleMap = new Map(tenantVehicles.map((v) => [Number(v.id), v]));
      const seenVehicleIds = new Set<number>();

      interface ValidatedRow {
        vehicle_id: number;
        reg_number: string;
        make_model: string;
        in_yard: number;
        trip_status: NightLogTripStatus;
        trip_id: number | null;
        doors_locked: number | null;
        car_radio: AvailableNaChoice | null;
        spare_wheel: AvailableNaChoice | null;
        wheel_covers_all: number | null;
        wheel_covers_count: number | null;
        wheel_caps_all: number | null;
        wheel_caps_count: number | null;
        remarks: string;
      }

      const validatedRows: ValidatedRow[] = [];

      for (const entry of body.entries) {
        const vehicleId = Number(entry.vehicle_id);
        if (!Number.isInteger(vehicleId) || vehicleId <= 0) {
          return c.json({ error: 'Invalid vehicle ID in night log entries.' }, 400);
        }
        if (seenVehicleIds.has(vehicleId)) {
          return c.json({ error: 'Duplicate vehicle entry in night log submission.' }, 400);
        }
        seenVehicleIds.add(vehicleId);

        const vehicle = vehicleMap.get(vehicleId);
        if (!vehicle) {
          return c.json(
            { error: `Vehicle #${vehicleId} does not belong to your organization's active directory.` },
            404
          );
        }

        const remarks = String(entry.remarks ?? '').trim();
        if (remarks.length > 500) {
          return c.json(
            { error: `Remarks for ${vehicle.reg_number} must be 500 characters or fewer.` },
            400
          );
        }

        const activeTrip = openTripByVehicle.get(vehicleId);
        const inYard = entry.in_yard !== undefined ? Boolean(entry.in_yard) : true;

        if (!inYard) {
          const tripStatus: NightLogTripStatus =
            activeTrip?.trip_type === 'HIRE' || entry.trip_status === 'OUT_ON_HIRE'
              ? 'OUT_ON_HIRE'
              : activeTrip?.trip_type === 'ERRAND' || entry.trip_status === 'OUT_ON_ERRAND'
                ? 'OUT_ON_ERRAND'
                : 'NOT_ON_YARD';

          validatedRows.push({
            vehicle_id: vehicleId,
            reg_number: vehicle.reg_number,
            make_model: vehicle.make_model,
            in_yard: 0,
            trip_status: tripStatus,
            trip_id: activeTrip?.id ?? null,
            doors_locked: null,
            car_radio: null,
            spare_wheel: null,
            wheel_covers_all: null,
            wheel_covers_count: null,
            wheel_caps_all: null,
            wheel_caps_count: null,
            remarks,
          });
          continue;
        }

        if (typeof entry.doors_locked !== 'boolean') {
          return c.json(
            { error: `Select Yes or No for Doors Locked on ${vehicle.reg_number} (or remove from yard check).` },
            400
          );
        }

        if (entry.car_radio !== 'Available' && entry.car_radio !== 'N/A') {
          return c.json(
            { error: `Select Available or N/A for Car Radio on ${vehicle.reg_number}.` },
            400
          );
        }

        if (entry.spare_wheel !== 'Available' && entry.spare_wheel !== 'N/A') {
          return c.json(
            { error: `Select Available or N/A for Spare Wheel on ${vehicle.reg_number}.` },
            400
          );
        }

        const hasCoversAll = entry.wheel_covers_all === true;
        let coversCount: number | null =
          entry.wheel_covers_count === null ||
          entry.wheel_covers_count === undefined ||
          String(entry.wheel_covers_count).trim() === ''
            ? null
            : Number(entry.wheel_covers_count);
        if (coversCount !== null && (!Number.isInteger(coversCount) || coversCount < 0 || coversCount > 20)) {
          return c.json(
            { error: `Wheel Covers count for ${vehicle.reg_number} must be between 0 and 20.` },
            400
          );
        }
        if (hasCoversAll && coversCount === null) {
          coversCount = 4;
        }
        const coversProvided = entry.wheel_covers_all !== undefined && entry.wheel_covers_all !== null
          ? (hasCoversAll || coversCount !== null)
          : coversCount !== null;
        const hasWheelCovers = hasCoversAll || (coversCount !== null && coversCount > 0);

        const hasCapsAll = entry.wheel_caps_all === true;
        let capsCount: number | null =
          entry.wheel_caps_count === null ||
          entry.wheel_caps_count === undefined ||
          String(entry.wheel_caps_count).trim() === ''
            ? null
            : Number(entry.wheel_caps_count);
        if (capsCount !== null && (!Number.isInteger(capsCount) || capsCount < 0 || capsCount > 20)) {
          return c.json(
            { error: `Wheel Caps count for ${vehicle.reg_number} must be between 0 and 20.` },
            400
          );
        }
        if (hasCapsAll && capsCount === null) {
          capsCount = 4;
        }
        const capsProvided = entry.wheel_caps_all !== undefined && entry.wheel_caps_all !== null
          ? (hasCapsAll || capsCount !== null)
          : capsCount !== null;
        const hasWheelCaps = hasCapsAll || (capsCount !== null && capsCount > 0);

        if (hasWheelCovers && hasWheelCaps) {
          return c.json(
            {
              error: `${vehicle.reg_number} cannot have both Wheel Covers and Wheel Caps at the same time. Mark only one.`,
            },
            400
          );
        }

        if (!coversProvided && !capsProvided) {
          return c.json(
            {
              error: `Mark either Wheel Covers or Wheel Caps (or enter 0 if none) for ${vehicle.reg_number}.`,
            },
            400
          );
        }

        const storedCoversAll = hasWheelCaps ? null : coversProvided ? (hasCoversAll ? 1 : 0) : null;
        const storedCoversCount = hasWheelCaps ? null : coversProvided ? coversCount : null;
        const storedCapsAll = hasWheelCovers ? null : capsProvided ? (hasCapsAll ? 1 : 0) : null;
        const storedCapsCount = hasWheelCovers ? null : capsProvided ? capsCount : null;

        validatedRows.push({
          vehicle_id: vehicleId,
          reg_number: vehicle.reg_number,
          make_model: vehicle.make_model,
          in_yard: 1,
          trip_status: 'IN_YARD',
          trip_id: null,
          doors_locked: entry.doors_locked ? 1 : 0,
          car_radio: entry.car_radio,
          spare_wheel: entry.spare_wheel,
          wheel_covers_all: storedCoversAll,
          wheel_covers_count: storedCoversCount,
          wheel_caps_all: storedCapsAll,
          wheel_caps_count: storedCapsCount,
          remarks,
        });
      }

      const totalFleet = tenantVehicles.length;
      const vehiclesInYard = validatedRows.filter((r) => r.in_yard === 1).length;
      const vehiclesOutOnTrip = Math.max(
        openTripByVehicle.size,
        validatedRows.filter(
          (r) => r.in_yard === 0 && (r.trip_status === 'OUT_ON_HIRE' || r.trip_status === 'OUT_ON_ERRAND')
        ).length
      );
      const vehiclesUnlocked = validatedRows.filter(
        (r) => r.in_yard === 1 && r.doors_locked === 0
      ).length;

      const now = new Date();
      const loggedAt = now.toISOString();
      const logDate = toHarareYmd(now);

      const headerRes = await c.env.DB.prepare(
        `INSERT INTO vehicle_night_logs (
           tenant_id, log_date, logged_at, submitted_by_user_id, submitted_by_name,
           vehicle_count, total_fleet, vehicles_in_yard, vehicles_out_on_trip, vehicles_unlocked, notes
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          tenantId,
          logDate,
          loggedAt,
          actor.id,
          actor.full_name,
          vehiclesInYard,
          totalFleet,
          vehiclesInYard,
          vehiclesOutOnTrip,
          vehiclesUnlocked,
          notes
        )
        .run();

      const nightLogId = Number(headerRes.meta.last_row_id);

      for (const row of validatedRows) {
        await c.env.DB.prepare(
          `INSERT INTO vehicle_night_log_entries (
             tenant_id, night_log_id, vehicle_id, reg_number, make_model,
             in_yard, trip_status, trip_id,
             doors_locked, car_radio, spare_wheel,
             wheel_covers_all, wheel_covers_count,
             wheel_caps_all, wheel_caps_count, remarks
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            tenantId,
            nightLogId,
            row.vehicle_id,
            row.reg_number,
            row.make_model,
            row.in_yard,
            row.trip_status,
            row.trip_id,
            row.doors_locked,
            row.car_radio,
            row.spare_wheel,
            row.wheel_covers_all,
            row.wheel_covers_count,
            row.wheel_caps_all,
            row.wheel_caps_count,
            row.remarks
          )
          .run();
      }

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'VEHICLE_NIGHT_LOG_CREATED',
        entity: 'vehicle_night_logs',
        entityId: nightLogId,
        newValue: {
          log_date: logDate,
          logged_at: loggedAt,
          total_fleet: totalFleet,
          vehicles_in_yard: vehiclesInYard,
          vehicles_out_on_trip: vehiclesOutOnTrip,
          vehicles_unlocked: vehiclesUnlocked,
          submitted_by_name: actor.full_name,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const exactLog =
        (await fetchNightLogsWithEntries(c.env.DB, tenantId, logDate, 20)).find(
          (l) => l.id === nightLogId
        ) ?? (await fetchNightLogsWithEntries(c.env.DB, tenantId, '', 10))[0];

      return c.json({ log: exactLog }, 201);
    }
  );
}
