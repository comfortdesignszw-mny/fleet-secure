import type { Hono } from 'hono';
import {
  toHarareYmd,
  type AvailableNaChoice,
  type CreateVehicleNightLogPayload,
  type DerivedStatus,
  type NightLogReminderStatus,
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

function mapEntryRow(row: Record<string, unknown>): VehicleNightLogEntry {
  return {
    id: Number(row.id),
    night_log_id: Number(row.night_log_id),
    vehicle_id: Number(row.vehicle_id),
    reg_number: String(row.reg_number),
    make_model: String(row.make_model),
    doors_locked: Number(row.doors_locked) === 1,
    car_radio: row.car_radio === 'N/A' ? 'N/A' : 'Available',
    spare_wheel: row.spare_wheel === 'N/A' ? 'N/A' : 'Available',
    wheel_covers_all: Number(row.wheel_covers_all) === 1,
    wheel_covers_count:
      row.wheel_covers_count !== null && row.wheel_covers_count !== undefined
        ? Number(row.wheel_covers_count)
        : null,
    wheel_caps_all: Number(row.wheel_caps_all) === 1,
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

  return headerRows.map((h) => ({
    id: Number(h.id),
    tenant_id: Number(h.tenant_id),
    log_date: String(h.log_date),
    logged_at: String(h.logged_at),
    submitted_by_user_id: Number(h.submitted_by_user_id),
    submitted_by_name: String(h.submitted_by_name),
    vehicle_count: Number(h.vehicle_count),
    notes: String(h.notes ?? ''),
    created_at: String(h.created_at),
    entries: entriesByLogId.get(Number(h.id)) ?? [],
  }));
}

export function registerNightLogRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, requireRole, getClientIp, getUserAgent } = deps;

  // Lookup all active vehicles in tenant's directory for the Daily Vehicle Night Log form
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
                ot.trip_type AS open_trip_type
         FROM vehicles v
         LEFT JOIN trips ot
           ON ot.vehicle_id = v.id AND ot.tenant_id = v.tenant_id AND ot.status = 'OPEN'
         WHERE v.tenant_id = ? AND v.active = 1
         ORDER BY v.reg_number ASC`
      )
        .bind(tenantId)
        .all<{
          id: number;
          reg_number: string;
          make_model: string;
          vehicle_type: string;
          open_trip_type: string | null;
        }>();

      const seenIds = new Set<number>();
      const vehicles: VehicleNightLogTemplateRow[] = [];
      for (const r of rows) {
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        const derived_status: DerivedStatus =
          r.open_trip_type === 'HIRE'
            ? 'Out on Hire'
            : r.open_trip_type === 'ERRAND'
              ? 'Out on Errand'
              : 'Available';
        vehicles.push({
          vehicle_id: r.id,
          reg_number: r.reg_number,
          make_model: r.make_model,
          vehicle_type: r.vehicle_type,
          derived_status,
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
          { error: 'At least one vehicle inspection row is required for the Night Log.' },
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

      const vehicleMap = new Map(tenantVehicles.map((v) => [Number(v.id), v]));
      const seenVehicleIds = new Set<number>();

      interface ValidatedRow {
        vehicle_id: number;
        reg_number: string;
        make_model: string;
        doors_locked: number;
        car_radio: AvailableNaChoice;
        spare_wheel: AvailableNaChoice;
        wheel_covers_all: number;
        wheel_covers_count: number | null;
        wheel_caps_all: number;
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

        if (typeof entry.doors_locked !== 'boolean') {
          return c.json(
            { error: `Select Yes or No for Doors Locked on ${vehicle.reg_number}.` },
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

        const coversAll = Boolean(entry.wheel_covers_all);
        let coversCount: number | null =
          entry.wheel_covers_count === null ||
          entry.wheel_covers_count === undefined ||
          String(entry.wheel_covers_count).trim() === ''
            ? null
            : Number(entry.wheel_covers_count);
        if (!coversAll && coversCount === null) {
          return c.json(
            {
              error: `Enter the number of Wheel Covers (or mark All Available) for ${vehicle.reg_number}.`,
            },
            400
          );
        }
        if (coversCount !== null && (!Number.isInteger(coversCount) || coversCount < 0 || coversCount > 20)) {
          return c.json(
            { error: `Wheel Covers count for ${vehicle.reg_number} must be between 0 and 20.` },
            400
          );
        }
        if (coversAll && coversCount === null) {
          coversCount = 4;
        }

        const capsAll = Boolean(entry.wheel_caps_all);
        let capsCount: number | null =
          entry.wheel_caps_count === null ||
          entry.wheel_caps_count === undefined ||
          String(entry.wheel_caps_count).trim() === ''
            ? null
            : Number(entry.wheel_caps_count);
        if (!capsAll && capsCount === null) {
          return c.json(
            {
              error: `Enter the number of Wheel Caps (or mark All Available) for ${vehicle.reg_number}.`,
            },
            400
          );
        }
        if (capsCount !== null && (!Number.isInteger(capsCount) || capsCount < 0 || capsCount > 20)) {
          return c.json(
            { error: `Wheel Caps count for ${vehicle.reg_number} must be between 0 and 20.` },
            400
          );
        }
        if (capsAll && capsCount === null) {
          capsCount = 4;
        }

        const remarks = String(entry.remarks ?? '').trim();
        if (remarks.length > 500) {
          return c.json(
            { error: `Remarks for ${vehicle.reg_number} must be 500 characters or fewer.` },
            400
          );
        }

        validatedRows.push({
          vehicle_id: vehicleId,
          reg_number: vehicle.reg_number,
          make_model: vehicle.make_model,
          doors_locked: entry.doors_locked ? 1 : 0,
          car_radio: entry.car_radio,
          spare_wheel: entry.spare_wheel,
          wheel_covers_all: coversAll ? 1 : 0,
          wheel_covers_count: coversCount,
          wheel_caps_all: capsAll ? 1 : 0,
          wheel_caps_count: capsCount,
          remarks,
        });
      }

      const now = new Date();
      const loggedAt = now.toISOString();
      const logDate = toHarareYmd(now);

      const headerRes = await c.env.DB.prepare(
        `INSERT INTO vehicle_night_logs (tenant_id, log_date, logged_at, submitted_by_user_id, submitted_by_name, vehicle_count, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(tenantId, logDate, loggedAt, actor.id, actor.full_name, validatedRows.length, notes)
        .run();

      const nightLogId = Number(headerRes.meta.last_row_id);

      for (const row of validatedRows) {
        await c.env.DB.prepare(
          `INSERT INTO vehicle_night_log_entries (
             tenant_id, night_log_id, vehicle_id, reg_number, make_model,
             doors_locked, car_radio, spare_wheel,
             wheel_covers_all, wheel_covers_count,
             wheel_caps_all, wheel_caps_count, remarks
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(
            tenantId,
            nightLogId,
            row.vehicle_id,
            row.reg_number,
            row.make_model,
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
          vehicle_count: validatedRows.length,
          submitted_by_name: actor.full_name,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const [createdLog] = await fetchNightLogsWithEntries(c.env.DB, tenantId, '', 10);
      const exactLog =
        (await fetchNightLogsWithEntries(c.env.DB, tenantId, logDate, 20)).find(
          (l) => l.id === nightLogId
        ) ?? createdLog;

      return c.json({ log: exactLog }, 201);
    }
  );
}
