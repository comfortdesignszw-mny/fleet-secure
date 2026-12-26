import type { Hono } from 'hono';
import {
  DEFAULT_SETTINGS,
  type NotificationChannel,
  type NotificationPriority,
  type NotificationRecipient,
  type NotificationRecord,
  type Role,
  type UserPublic,
} from '../shared/types';
import { recordAudit } from './audit';
import type { RouteAuthDeps } from './directories';
import type { AppEnv, D1DatabaseLike } from './types';

export interface ManagerNotificationInput {
  eventType: string;
  priority?: NotificationPriority;
  title: string;
  body: string;
  tripId?: number | null;
  subhireId?: number | null;
}

export interface DispatchOptions {
  env?: AppEnv;
  waitUntil?: (promise: Promise<unknown>) => void;
  roles?: Role[];
  tenantId?: number;
  excludeUserIds?: number[];
}

const VALID_CHANNELS: readonly NotificationChannel[] = ['IN_APP', 'EMAIL', 'WHATSAPP', 'PUSH'];
export const CHECKLIST_ALERT_DELAY_MS = 10 * 60_000;

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) return NaN;
  const trimmed = String(raw).trim();
  if (!trimmed) return NaN;
  const normalized =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed) && !trimmed.endsWith('Z')
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
  return new Date(normalized).getTime();
}

async function resolveTargetTenantIds(db: D1DatabaseLike, tenantId?: number): Promise<number[]> {
  if (tenantId && Number.isInteger(tenantId) && tenantId > 0) {
    return [tenantId];
  }
  try {
    const { results } = await db
      .prepare('SELECT id FROM tenants WHERE active = 1 ORDER BY id ASC')
      .all<{ id: number }>();
    if (results.length > 0) {
      return results.map((r) => Number(r.id));
    }
  } catch {
    // Fallback for any pre-migration state
  }
  return [1];
}

/**
 * Clean stub for future WhatsApp Business Cloud API or Twilio integration.
 */
export async function sendWhatsApp(
  destination: string,
  message: string
): Promise<{ ok: boolean; stubbed: boolean }> {
  // TODO: Replace stub with WhatsApp Business Cloud API or Twilio API call once credentials are provisioned.
  if (!destination.trim() || !message.trim()) {
    return { ok: false, stubbed: true };
  }
  return { ok: true, stubbed: true };
}

/**
 * Non-blocking email dispatch via Resend REST API (compatible with Cloudflare Workers & Node fetch).
 */
export async function sendEmailNotification(params: {
  to: string;
  subject: string;
  text: string;
  env?: AppEnv;
}): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const apiKey = params.env?.RESEND_API_KEY?.trim();
  const from = params.env?.EMAIL_FROM?.trim();
  if (!apiKey || !from || !params.to.trim()) {
    return { ok: false, skipped: true };
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [params.to.trim()],
        subject: params.subject,
        text: params.text,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, error: `HTTP ${res.status}: ${detail.slice(0, 160)}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Email request failed' };
  }
}

async function dispatchExternalChannels(
  db: D1DatabaseLike,
  input: ManagerNotificationInput,
  env?: AppEnv,
  roles: Role[] = ['ADMIN', 'SUPERVISOR'],
  tenantId = 1
): Promise<void> {
  try {
    const targetRoles = roles.length > 0 ? roles : (['ADMIN', 'SUPERVISOR'] as Role[]);
    const rolePlaceholders = targetRoles.map(() => '?').join(', ');
    const { results: recipients } = await db
      .prepare(
        `SELECT nr.channel, nr.destination
         FROM notification_recipients nr
         JOIN users u ON u.id = nr.user_id
         WHERE nr.tenant_id = ?
           AND u.tenant_id = ?
           AND nr.active = 1
           AND u.active = 1
           AND u.role IN (${rolePlaceholders})
           AND nr.channel IN ('EMAIL', 'WHATSAPP')
           AND TRIM(nr.destination) != ''`
      )
      .bind(tenantId, tenantId, ...targetRoles)
      .all<{ channel: NotificationChannel; destination: string }>();

    const prefix = input.priority === 'HIGH' ? '[HIGH PRIORITY] ' : '';
    const subject = `${prefix}Fleet Secure — ${input.title}`;
    const text = `${input.title}\n\n${input.body}`;

    await Promise.allSettled(
      recipients.map(async (r) => {
        if (r.channel === 'EMAIL') {
          await sendEmailNotification({
            to: r.destination,
            subject,
            text,
            env,
          });
        } else if (r.channel === 'WHATSAPP') {
          await sendWhatsApp(r.destination, `${subject}\n${input.body}`);
        }
      })
    );
  } catch (err) {
    console.error('External notification dispatch error:', err);
  }
}

/**
 * Queues in-app notifications for every active recipient in target roles within the tenant,
 * and fires configured external Email/WhatsApp channels non-blockingly.
 * Never throws so directory/trip transactions cannot be blocked by delivery failures.
 */
export async function notifyManagersInApp(
  db: D1DatabaseLike,
  input: ManagerNotificationInput,
  options?: DispatchOptions
): Promise<void> {
  try {
    const tenantId = options?.tenantId ?? 1;
    const targetRoles: Role[] =
      options?.roles && options.roles.length > 0 ? options.roles : ['ADMIN', 'SUPERVISOR'];
    const rolePlaceholders = targetRoles.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT DISTINCT u.id
         FROM users u
         LEFT JOIN notification_recipients nr
           ON nr.user_id = u.id AND nr.tenant_id = u.tenant_id AND nr.channel = 'IN_APP'
         WHERE u.tenant_id = ?
           AND u.active = 1
           AND u.role IN (${rolePlaceholders})
           AND (nr.id IS NULL OR nr.active = 1)`
      )
      .bind(tenantId, ...targetRoles)
      .all<{ id: number }>();

    const excluded = new Set(
      (options?.excludeUserIds ?? []).filter((id) => Number.isInteger(id) && id > 0)
    );
    for (const row of results) {
      if (excluded.has(Number(row.id))) continue;
      await db
        .prepare(
          `INSERT INTO notifications (tenant_id, recipient_user_id, event_type, priority, title, body, trip_id, subhire_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          tenantId,
          row.id,
          input.eventType,
          input.priority ?? 'NORMAL',
          input.title,
          input.body,
          input.tripId ?? null,
          input.subhireId ?? null
        )
        .run();
    }

    const externalWork = dispatchExternalChannels(db, input, options?.env, targetRoles, tenantId);
    if (options?.waitUntil) {
      options.waitUntil(externalWork);
    } else {
      void externalWork;
    }
  } catch (err) {
    console.error('Failed to queue manager notification:', err);
  }
}

/**
 * Queues an in-app notification strictly for specific active user IDs belonging to `tenantId`.
 * Guarantees zero cross-tenant or untagged recipient leakage.
 */
export async function notifySpecificUsersInApp(
  db: D1DatabaseLike,
  recipientUserIds: number[],
  input: ManagerNotificationInput,
  options?: {
    env?: AppEnv;
    waitUntil?: (promise: Promise<unknown>) => void;
    tenantId?: number;
  }
): Promise<number[]> {
  try {
    const tenantId = options?.tenantId ?? 1;
    const uniqueIds = Array.from(
      new Set(recipientUserIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))
    );
    if (uniqueIds.length === 0) return [];

    const placeholders = uniqueIds.map(() => '?').join(', ');
    const { results: validRecipients } = await db
      .prepare(
        `SELECT DISTINCT u.id
         FROM users u
         LEFT JOIN notification_recipients nr
           ON nr.user_id = u.id AND nr.tenant_id = u.tenant_id AND nr.channel = 'IN_APP'
         WHERE u.tenant_id = ?
           AND u.active = 1
           AND u.id IN (${placeholders})
           AND (nr.id IS NULL OR nr.active = 1)`
      )
      .bind(tenantId, ...uniqueIds)
      .all<{ id: number }>();

    if (validRecipients.length === 0) return [];

    const deliveredIds: number[] = [];
    for (const row of validRecipients) {
      const uid = Number(row.id);
      await db
        .prepare(
          `INSERT INTO notifications (tenant_id, recipient_user_id, event_type, priority, title, body, trip_id, subhire_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          tenantId,
          uid,
          input.eventType,
          input.priority ?? 'NORMAL',
          input.title,
          input.body,
          input.tripId ?? null,
          input.subhireId ?? null
        )
        .run();
      deliveredIds.push(uid);
    }

    const validPlaceholders = deliveredIds.map(() => '?').join(', ');
    const externalWork = (async () => {
      try {
        const { results: extRecipients } = await db
          .prepare(
            `SELECT nr.channel, nr.destination
             FROM notification_recipients nr
             JOIN users u ON u.id = nr.user_id
             WHERE nr.tenant_id = ?
               AND u.tenant_id = ?
               AND nr.active = 1
               AND u.active = 1
               AND u.id IN (${validPlaceholders})
               AND nr.channel IN ('EMAIL', 'WHATSAPP')
               AND TRIM(nr.destination) != ''`
          )
          .bind(tenantId, tenantId, ...deliveredIds)
          .all<{ channel: NotificationChannel; destination: string }>();

        const prefix = input.priority === 'HIGH' ? '[HIGH PRIORITY] ' : '';
        const subject = `${prefix}Fleet Secure — ${input.title}`;
        const text = `${input.title}\n\n${input.body}`;

        await Promise.allSettled(
          extRecipients.map(async (r) => {
            if (r.channel === 'EMAIL') {
              await sendEmailNotification({ to: r.destination, subject, text, env: options?.env });
            } else if (r.channel === 'WHATSAPP') {
              await sendWhatsApp(r.destination, `${subject}\n${input.body}`);
            }
          })
        );
      } catch (err) {
        console.error('Specific user external dispatch error:', err);
      }
    })();

    if (options?.waitUntil) {
      options.waitUntil(externalWork);
    } else {
      void externalWork;
    }

    return deliveredIds;
  } catch (err) {
    console.error('Failed to queue specific-user notification:', err);
    return [];
  }
}

function toHarareDateStr(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Harare',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function getHarareHourMinute(date: Date): { dateStr: string; hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Harare',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  const rawHour = Number(get('hour'));
  return {
    dateStr: `${get('year')}-${get('month')}-${get('day')}`,
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(get('minute')),
  };
}

/**
 * Alerts Security Supervisors ONLY (`roles: ['SUPERVISOR']`) between 18:00 and 20:00 Africa/Harare
 * if today's Daily Vehicle Night Log ('vehicle night log entries') has not yet been submitted.
 */
export async function checkAndNotifyNightLogReminder(
  db: D1DatabaseLike,
  options?: DispatchOptions & { now?: Date }
): Promise<{ checked: number; newlyNotified: number }> {
  try {
    const now = options?.now ?? new Date();
    const { dateStr: todayHarare, hour, minute } = getHarareHourMinute(now);

    // Reminder only fires during the evening 1800hrs to 2000hrs window
    if (hour < 18 || hour >= 20) {
      return { checked: 0, newlyNotified: 0 };
    }

    const tenantIds = await resolveTargetTenantIds(db, options?.tenantId);
    let totalChecked = 0;
    let totalNotified = 0;

    for (const tenantId of tenantIds) {
      totalChecked++;

      const existingLog = await db
        .prepare(`SELECT id FROM vehicle_night_logs WHERE tenant_id = ? AND log_date = ? LIMIT 1`)
        .bind(tenantId, todayHarare)
        .first<{ id: number }>();
      if (existingLog) continue;

      const { results: prevAudits } = await db
        .prepare(
          `SELECT new_json FROM audit_log
           WHERE tenant_id = ?
             AND action = 'NIGHT_LOG_REMINDER_SENT'
             AND entity = 'vehicle_night_logs'
           ORDER BY id DESC
           LIMIT 10`
        )
        .bind(tenantId)
        .all<{ new_json: string | null }>();

      const alreadySentToday = prevAudits.some((row) => {
        if (!row.new_json) return false;
        try {
          const parsed = JSON.parse(row.new_json) as { log_date?: string };
          return parsed.log_date === todayHarare;
        } catch {
          return false;
        }
      });
      if (alreadySentToday) continue;

      const hh = String(hour).padStart(2, '0');
      const mm = String(minute).padStart(2, '0');

      await notifyManagersInApp(
        db,
        {
          eventType: 'NIGHT_LOG_REMINDER',
          priority: 'HIGH',
          title: `Daily Vehicle Night Log Due (${todayHarare} · ${hh}:${mm})`,
          body: `It is ${hh}:${mm} (18:00–20:00 window) and today's Daily Vehicle Night Log entries for ${todayHarare} have not yet been submitted. Please inspect all fleet vehicles (doors locked, car radio, spare wheel, wheel covers & caps) and submit the Night Log now.`,
        },
        {
          ...options,
          tenantId,
          roles: ['SUPERVISOR'], // Strictly Security Supervisors ONLY
        }
      );

      await recordAudit(db, {
        tenantId,
        userId: null,
        username: 'system',
        userRole: 'SYSTEM',
        action: 'NIGHT_LOG_REMINDER_SENT',
        entity: 'vehicle_night_logs',
        entityId: todayHarare,
        newValue: {
          log_date: todayHarare,
          harare_time: `${hh}:${mm}`,
          target_roles: ['SUPERVISOR'],
        },
      });

      totalNotified++;
    }

    return { checked: totalChecked, newlyNotified: totalNotified };
  } catch (err) {
    console.error('Night log reminder check error:', err);
    return { checked: 0, newlyNotified: 0 };
  }
}

/**
 * Alerts security detail / supervisors around shift start/end times (06:00 and 18:00 Africa/Harare)
 * to log in and start or end their shift in writing.
 */
export async function checkAndNotifyShiftReminders(
  db: D1DatabaseLike,
  options?: DispatchOptions & { now?: Date }
): Promise<{ checked: number; newlyNotified: number }> {
  try {
    const now = options?.now ?? new Date();
    const { hour, minute } = getHarareHourMinute(now);

    const isDayChangeover = hour === 6 && minute >= 0 && minute <= 30;
    const isNightChangeover = hour === 18 && minute >= 0 && minute <= 30;

    if (!isDayChangeover && !isNightChangeover) {
      return { checked: 0, newlyNotified: 0 };
    }

    const shiftLabel = isDayChangeover ? 'Day Shift (06:00 – 18:00)' : 'Night Shift (18:00 – 06:00)';
    const tenantIds = await resolveTargetTenantIds(db, options?.tenantId);
    let totalChecked = 0;
    let totalNotified = 0;

    for (const tenantId of tenantIds) {
      totalChecked++;
      const hh = String(hour).padStart(2, '0');
      const mm = String(minute).padStart(2, '0');

      await notifyManagersInApp(
        db,
        {
          eventType: 'OB_SHIFT_REMINDER',
          priority: 'HIGH',
          title: `Shift Changeover Alert — ${shiftLabel} Starting (${hh}:${mm})`,
          body: `Reminder: ${shiftLabel} is commencing at ${hh}:${mm}. All designated security detail and supervisors must log in to the Occurrence Book (OB) section, start their shift with their signature, and record all incidents and occurrences throughout the shift.`,
        },
        {
          ...options,
          tenantId,
          roles: ['SUPERVISOR', 'ADMIN'],
        }
      );
      totalNotified++;
    }

    return { checked: totalChecked, newlyNotified: totalNotified };
  } catch (err) {
    console.error('Shift reminder check error:', err);
    return { checked: 0, newlyNotified: 0 };
  }
}

/**
 * Scans open HIRE trips against `overdue_hire_hours` and `expected_return_date` per tenant,
 * creating HIGH-priority alerts once per overdue / due-return trip.
 */
export async function checkAndNotifyOverdueHires(
  db: D1DatabaseLike,
  options?: DispatchOptions
): Promise<{ checked: number; newlyNotified: number }> {
  try {
    const tenantIds = await resolveTargetTenantIds(db, options?.tenantId);
    let totalChecked = 0;
    let totalNotified = 0;

    for (const tenantId of tenantIds) {
      const settingRow = await db
        .prepare("SELECT value FROM settings WHERE tenant_id = ? AND key = 'overdue_hire_hours'")
        .bind(tenantId)
        .first<{ value: string }>();
      const overdueHours = Number(settingRow?.value ?? DEFAULT_SETTINGS.overdue_hire_hours);
      const limitHours = Number.isFinite(overdueHours) && overdueHours > 0 ? overdueHours : 24;

      const { results: openHires } = await db
        .prepare(
          `SELECT t.id, t.client_name, t.days_hired, t.expected_return_date,
                  v.reg_number, v.make_model, d.full_name AS driver_name, tout.out_at
           FROM trips t
           JOIN trip_out tout ON tout.trip_id = t.id AND tout.tenant_id = t.tenant_id
           JOIN vehicles v ON v.id = t.vehicle_id AND v.tenant_id = t.tenant_id
           JOIN drivers d ON d.id = t.driver_id AND d.tenant_id = t.tenant_id
           WHERE t.tenant_id = ? AND t.status = 'OPEN' AND t.trip_type = 'HIRE'`
        )
        .bind(tenantId)
        .all<{
          id: number;
          client_name: string | null;
          days_hired: number | null;
          expected_return_date: string | null;
          reg_number: string;
          make_model: string;
          driver_name: string;
          out_at: string;
        }>();

      totalChecked += openHires.length;
      const nowMs = Date.now();
      const todayHarare = toHarareDateStr(new Date(nowMs));
      const tenantOpts: DispatchOptions = { ...options, tenantId };

      for (const hire of openHires) {
        const outMs = parseTimestampMs(hire.out_at);
        const elapsedHours = Number.isFinite(outMs) ? (nowMs - outMs) / 3_600_000 : 0;
        if (elapsedHours > limitHours) {
          const existingOverdue = await db
            .prepare(
              `SELECT id FROM notifications WHERE tenant_id = ? AND event_type = 'HIRE_OVERDUE' AND trip_id = ? LIMIT 1`
            )
            .bind(tenantId, hire.id)
            .first<{ id: number }>();

          if (!existingOverdue) {
            const hoursText = Math.floor(elapsedHours);
            await notifyManagersInApp(
              db,
              {
                eventType: 'HIRE_OVERDUE',
                priority: 'HIGH',
                title: `Overdue Hire: ${hire.reg_number} (${hoursText}h out)`,
                body: `${hire.reg_number} (${hire.make_model}) hired to ${hire.client_name || 'client'} with driver ${hire.driver_name} has been out for ${hoursText} hours (limit: ${limitHours}h).`,
                tripId: hire.id,
              },
              tenantOpts
            );

            await recordAudit(db, {
              tenantId,
              userId: null,
              username: 'system',
              userRole: 'SYSTEM',
              action: 'OVERDUE_HIRE_DETECTED',
              entity: 'trips',
              entityId: hire.id,
              newValue: {
                reg_number: hire.reg_number,
                elapsed_hours: hoursText,
                limit_hours: limitHours,
              },
            });

            totalNotified++;
          }
        }

        if (hire.expected_return_date && hire.expected_return_date <= todayHarare) {
          const existingDue = await db
            .prepare(
              `SELECT id FROM notifications WHERE tenant_id = ? AND event_type = 'HIRE_RETURN_DUE' AND trip_id = ? LIMIT 1`
            )
            .bind(tenantId, hire.id)
            .first<{ id: number }>();

          if (!existingDue) {
            await notifyManagersInApp(
              db,
              {
                eventType: 'HIRE_RETURN_DUE',
                priority: 'HIGH',
                title: `Vehicle Return Due: ${hire.reg_number} (Due ${hire.expected_return_date})`,
                body: `Reminder: ${hire.reg_number} (${hire.make_model}) hired to ${hire.client_name || 'client'} with driver ${hire.driver_name} is due to return on ${hire.expected_return_date}.`,
                tripId: hire.id,
              },
              tenantOpts
            );

            await recordAudit(db, {
              tenantId,
              userId: null,
              username: 'system',
              userRole: 'SYSTEM',
              action: 'HIRE_RETURN_DUE_DETECTED',
              entity: 'trips',
              entityId: hire.id,
              newValue: {
                reg_number: hire.reg_number,
                days_hired: hire.days_hired,
                expected_return_date: hire.expected_return_date,
              },
            });

            totalNotified++;
          }
        }

        if (hire.expected_return_date && hire.expected_return_date < todayHarare) {
          const existingReturnOverdue = await db
            .prepare(
              `SELECT id FROM notifications WHERE tenant_id = ? AND event_type = 'HIRE_RETURN_OVERDUE' AND trip_id = ? LIMIT 1`
            )
            .bind(tenantId, hire.id)
            .first<{ id: number }>();

          if (!existingReturnOverdue) {
            const daysOverdue = Math.max(
              1,
              Math.round(
                (new Date(`${todayHarare}T00:00:00Z`).getTime() -
                  new Date(`${hire.expected_return_date}T00:00:00Z`).getTime()) /
                  86_400_000
              )
            );
            await notifyManagersInApp(
              db,
              {
                eventType: 'HIRE_RETURN_OVERDUE',
                priority: 'HIGH',
                title: `Overdue Vehicle Return: ${hire.reg_number} (${daysOverdue}d past ${hire.expected_return_date})`,
                body: `Overdue Return: ${hire.reg_number} (${hire.make_model}) hired to ${hire.client_name || 'client'} with driver ${hire.driver_name} was due back on ${hire.expected_return_date} (${daysOverdue} day${daysOverdue === 1 ? '' : 's'} overdue) and has not been closed.`,
                tripId: hire.id,
              },
              tenantOpts
            );

            await recordAudit(db, {
              tenantId,
              userId: null,
              username: 'system',
              userRole: 'SYSTEM',
              action: 'HIRE_RETURN_OVERDUE_DETECTED',
              entity: 'trips',
              entityId: hire.id,
              newValue: {
                reg_number: hire.reg_number,
                days_hired: hire.days_hired,
                expected_return_date: hire.expected_return_date,
                days_overdue: daysOverdue,
              },
            });

            totalNotified++;
          }
        }
      }
    }

    return { checked: totalChecked, newlyNotified: totalNotified };
  } catch (err) {
    console.error('Overdue hire check error:', err);
    return { checked: 0, newlyNotified: 0 };
  }
}

/**
 * Alerts Supervisors & Admins after 10 minutes if:
 * 1. An open HIRE trip has no linked opening checklist (`HIRE_CHECKLIST_MISSING`)
 * 2. A returned/closed HIRE trip has no linked checklist or its checklist is still open (`HIRE_RETURN_CHECKLIST_INCOMPLETE`)
 * 3. An active Subhire receipt has no linked opening checklist (`SUBHIRE_RECEIVE_CHECKLIST_MISSING`)
 * 4. A released/returned Subhire receipt has no linked checklist or its checklist is still open (`SUBHIRE_RELEASE_CHECKLIST_INCOMPLETE`)
 *
 * Errand trips (`trip_type = 'ERRAND'`) are explicitly excluded — checklists are optional for errands.
 */
export async function checkAndNotifyChecklistAlerts(
  db: D1DatabaseLike,
  options?: DispatchOptions
): Promise<{ checked: number; newlyNotified: number }> {
  try {
    const tenantIds = await resolveTargetTenantIds(db, options?.tenantId);
    const nowMs = Date.now();
    let totalChecked = 0;
    let totalNotified = 0;

    for (const tenantId of tenantIds) {
      const tenantOpts: DispatchOptions = { ...options, tenantId, roles: ['ADMIN', 'SUPERVISOR'] };

      // 1. Open HIRE trips (out >= 10 minutes with no active linked checklist)
      const { results: openHires } = await db
        .prepare(
          `SELECT t.id, t.client_name, v.reg_number, v.make_model, d.full_name AS driver_name,
                  tout.out_at,
                  chk.id AS active_checklist_id
           FROM trips t
           JOIN trip_out tout ON tout.trip_id = t.id AND tout.tenant_id = t.tenant_id
           JOIN vehicles v ON v.id = t.vehicle_id AND v.tenant_id = t.tenant_id
           JOIN drivers d ON d.id = t.driver_id AND d.tenant_id = t.tenant_id
           LEFT JOIN checklists chk ON chk.id = COALESCE(t.checklist_id, (
             SELECT c2.id FROM checklists c2
             WHERE c2.trip_id = t.id AND c2.tenant_id = t.tenant_id AND c2.deleted_at IS NULL
             ORDER BY c2.id DESC LIMIT 1
           )) AND chk.deleted_at IS NULL
           WHERE t.tenant_id = ? AND t.trip_type = 'HIRE' AND t.status = 'OPEN'`
        )
        .bind(tenantId)
        .all<{
          id: number;
          client_name: string | null;
          reg_number: string;
          make_model: string;
          driver_name: string;
          out_at: string;
          active_checklist_id: number | null;
        }>();

      totalChecked += openHires.length;
      for (const hire of openHires) {
        if (hire.active_checklist_id) continue;
        const outMs = parseTimestampMs(hire.out_at);
        if (!Number.isFinite(outMs) || nowMs - outMs < CHECKLIST_ALERT_DELAY_MS) continue;

        const existing = await db
          .prepare(
            `SELECT id FROM notifications WHERE tenant_id = ? AND event_type = 'HIRE_CHECKLIST_MISSING' AND trip_id = ? LIMIT 1`
          )
          .bind(tenantId, hire.id)
          .first<{ id: number }>();

        if (!existing) {
          const minsOut = Math.floor((nowMs - outMs) / 60_000);
          await notifyManagersInApp(
            db,
            {
              eventType: 'HIRE_CHECKLIST_MISSING',
              priority: 'HIGH',
              title: `Checklist Required (${minsOut}m): ${hire.reg_number} Hired Out`,
              body: `Hire Trip #${hire.id} for ${hire.reg_number} (${hire.make_model}) to ${hire.client_name || 'client'} with driver ${hire.driver_name} was logged ${minsOut} minutes ago without a linked vehicle checklist. Open/initiate a Renter's checklist now.`,
              tripId: hire.id,
            },
            tenantOpts
          );

          await recordAudit(db, {
            tenantId,
            userId: null,
            username: 'system',
            userRole: 'SYSTEM',
            action: 'HIRE_CHECKLIST_MISSING_DETECTED',
            entity: 'trips',
            entityId: hire.id,
            newValue: {
              reg_number: hire.reg_number,
              elapsed_minutes: minsOut,
            },
          });

          totalNotified++;
        }
      }

      // 2. Returned/Closed HIRE trips (>= 10 minutes since return with no checklist or incomplete checklist)
      const { results: closedHires } = await db
        .prepare(
          `SELECT t.id, t.client_name, v.reg_number, v.make_model, d.full_name AS driver_name,
                  tin.in_at,
                  chk.id AS active_checklist_id,
                  chk.status AS checklist_status
           FROM trips t
           JOIN trip_in tin ON tin.trip_id = t.id AND tin.tenant_id = t.tenant_id
           JOIN vehicles v ON v.id = t.vehicle_id AND v.tenant_id = t.tenant_id
           JOIN drivers d ON d.id = t.driver_id AND d.tenant_id = t.tenant_id
           LEFT JOIN checklists chk ON chk.id = COALESCE(t.checklist_id, (
             SELECT c2.id FROM checklists c2
             WHERE c2.trip_id = t.id AND c2.tenant_id = t.tenant_id AND c2.deleted_at IS NULL
             ORDER BY c2.id DESC LIMIT 1
           )) AND chk.deleted_at IS NULL
           WHERE t.tenant_id = ? AND t.trip_type = 'HIRE' AND t.status = 'CLOSED'`
        )
        .bind(tenantId)
        .all<{
          id: number;
          client_name: string | null;
          reg_number: string;
          make_model: string;
          driver_name: string;
          in_at: string;
          active_checklist_id: number | null;
          checklist_status: string | null;
        }>();

      totalChecked += closedHires.length;
      for (const hire of closedHires) {
        if (hire.active_checklist_id && hire.checklist_status === 'completed') continue;
        const inMs = parseTimestampMs(hire.in_at);
        if (!Number.isFinite(inMs) || nowMs - inMs < CHECKLIST_ALERT_DELAY_MS) continue;

        const existing = await db
          .prepare(
            `SELECT id FROM notifications WHERE tenant_id = ? AND event_type = 'HIRE_RETURN_CHECKLIST_INCOMPLETE' AND trip_id = ? LIMIT 1`
          )
          .bind(tenantId, hire.id)
          .first<{ id: number }>();

        if (!existing) {
          const minsSinceReturn = Math.floor((nowMs - inMs) / 60_000);
          const hasOpenChecklist = Boolean(hire.active_checklist_id);
          await notifyManagersInApp(
            db,
            {
              eventType: 'HIRE_RETURN_CHECKLIST_INCOMPLETE',
              priority: 'HIGH',
              title: hasOpenChecklist
                ? `Return Checklist Not Closed (${minsSinceReturn}m): ${hire.reg_number}`
                : `Return Checklist Missing (${minsSinceReturn}m): ${hire.reg_number}`,
              body: hasOpenChecklist
                ? `Hire Trip #${hire.id} for ${hire.reg_number} (${hire.make_model}) returned ${minsSinceReturn} minutes ago, but linked Checklist #${hire.active_checklist_id} is still open. Complete and sign off the return inspection.`
                : `Hire Trip #${hire.id} for ${hire.reg_number} (${hire.make_model}) was closed ${minsSinceReturn} minutes ago without any linked opening or return checklist. Open/initiate and close the checklist now.`,
              tripId: hire.id,
            },
            tenantOpts
          );

          await recordAudit(db, {
            tenantId,
            userId: null,
            username: 'system',
            userRole: 'SYSTEM',
            action: 'HIRE_RETURN_CHECKLIST_INCOMPLETE_DETECTED',
            entity: 'trips',
            entityId: hire.id,
            newValue: {
              reg_number: hire.reg_number,
              checklist_id: hire.active_checklist_id,
              checklist_status: hire.checklist_status,
              elapsed_minutes: minsSinceReturn,
            },
          });

          totalNotified++;
        }
      }

      // 3. Active Subhire Receipts (>= 10 minutes since received with no active linked checklist)
      const { results: activeSubhires } = await db
        .prepare(
          `SELECT sr.id, sr.subhirer_name, sr.received_at, v.reg_number, v.make_model,
                  chk.id AS active_checklist_id
           FROM subhire_receipts sr
           JOIN vehicles v ON v.id = sr.vehicle_id
           LEFT JOIN checklists chk ON chk.id = sr.checklist_id AND chk.deleted_at IS NULL
           WHERE sr.tenant_id = ? AND sr.status = 'ACTIVE'`
        )
        .bind(tenantId)
        .all<{
          id: number;
          subhirer_name: string;
          received_at: string;
          reg_number: string;
          make_model: string;
          active_checklist_id: number | null;
        }>();

      totalChecked += activeSubhires.length;
      for (const sr of activeSubhires) {
        if (sr.active_checklist_id) continue;
        const recMs = parseTimestampMs(sr.received_at);
        if (!Number.isFinite(recMs) || nowMs - recMs < CHECKLIST_ALERT_DELAY_MS) continue;

        const existing = await db
          .prepare(
            `SELECT id FROM notifications WHERE tenant_id = ? AND event_type = 'SUBHIRE_RECEIVE_CHECKLIST_MISSING' AND subhire_id = ? LIMIT 1`
          )
          .bind(tenantId, sr.id)
          .first<{ id: number }>();

        if (!existing) {
          const minsOut = Math.floor((nowMs - recMs) / 60_000);
          await notifyManagersInApp(
            db,
            {
              eventType: 'SUBHIRE_RECEIVE_CHECKLIST_MISSING',
              priority: 'HIGH',
              title: `Subhire Checklist Missing (${minsOut}m): ${sr.reg_number}`,
              body: `Subhired vehicle ${sr.reg_number} (${sr.make_model}) received from owner ${sr.subhirer_name} (Receipt #${sr.id}) ${minsOut} minutes ago has no linked checklist. Open/initiate an Owner's Name checklist now.`,
              subhireId: sr.id,
            },
            tenantOpts
          );

          await recordAudit(db, {
            tenantId,
            userId: null,
            username: 'system',
            userRole: 'SYSTEM',
            action: 'SUBHIRE_RECEIVE_CHECKLIST_MISSING_DETECTED',
            entity: 'subhire_receipts',
            entityId: sr.id,
            newValue: {
              reg_number: sr.reg_number,
              subhirer_name: sr.subhirer_name,
              elapsed_minutes: minsOut,
            },
          });

          totalNotified++;
        }
      }

      // 4. Released/Returned Subhire Receipts (>= 10 minutes since release with no checklist or incomplete checklist)
      const { results: returnedSubhires } = await db
        .prepare(
          `SELECT sr.id, sr.subhirer_name, sr.released_at, v.reg_number, v.make_model,
                  chk.id AS active_checklist_id,
                  chk.status AS checklist_status
           FROM subhire_receipts sr
           JOIN vehicles v ON v.id = sr.vehicle_id
           LEFT JOIN checklists chk ON chk.id = sr.checklist_id AND chk.deleted_at IS NULL
           WHERE sr.tenant_id = ? AND sr.status = 'RETURNED'`
        )
        .bind(tenantId)
        .all<{
          id: number;
          subhirer_name: string;
          released_at: string | null;
          reg_number: string;
          make_model: string;
          active_checklist_id: number | null;
          checklist_status: string | null;
        }>();

      totalChecked += returnedSubhires.length;
      for (const sr of returnedSubhires) {
        if (sr.active_checklist_id && sr.checklist_status === 'completed') continue;
        const relMs = parseTimestampMs(sr.released_at);
        if (!Number.isFinite(relMs) || nowMs - relMs < CHECKLIST_ALERT_DELAY_MS) continue;

        const existing = await db
          .prepare(
            `SELECT id FROM notifications WHERE tenant_id = ? AND event_type = 'SUBHIRE_RELEASE_CHECKLIST_INCOMPLETE' AND subhire_id = ? LIMIT 1`
          )
          .bind(tenantId, sr.id)
          .first<{ id: number }>();

        if (!existing) {
          const minsSinceRel = Math.floor((nowMs - relMs) / 60_000);
          const hasOpenChecklist = Boolean(sr.active_checklist_id);
          await notifyManagersInApp(
            db,
            {
              eventType: 'SUBHIRE_RELEASE_CHECKLIST_INCOMPLETE',
              priority: 'HIGH',
              title: hasOpenChecklist
                ? `Subhire Release Checklist Not Closed (${minsSinceRel}m): ${sr.reg_number}`
                : `Subhire Release Checklist Missing (${minsSinceRel}m): ${sr.reg_number}`,
              body: hasOpenChecklist
                ? `Subhire #${sr.id} for ${sr.reg_number} (${sr.make_model}) was released to owner ${sr.subhirer_name} ${minsSinceRel} minutes ago, but linked Checklist #${sr.active_checklist_id} is still open. Close the checklist now.`
                : `Subhire #${sr.id} for ${sr.reg_number} (${sr.make_model}) was released to owner ${sr.subhirer_name} ${minsSinceRel} minutes ago without a linked/completed Owner checklist.`,
              subhireId: sr.id,
            },
            tenantOpts
          );

          await recordAudit(db, {
            tenantId,
            userId: null,
            username: 'system',
            userRole: 'SYSTEM',
            action: 'SUBHIRE_RELEASE_CHECKLIST_INCOMPLETE_DETECTED',
            entity: 'subhire_receipts',
            entityId: sr.id,
            newValue: {
              reg_number: sr.reg_number,
              subhirer_name: sr.subhirer_name,
              checklist_id: sr.active_checklist_id,
              checklist_status: sr.checklist_status,
              elapsed_minutes: minsSinceRel,
            },
          });

          totalNotified++;
        }
      }
    }

    return { checked: totalChecked, newlyNotified: totalNotified };
  } catch (err) {
    console.error('Checklist alert scan error:', err);
    return { checked: 0, newlyNotified: 0 };
  }
}

/**
 * Scans active vehicles whose odometer (`last_known_mileage`) has reached or exceeded
 * `next_service_due_km` per tenant, sending a HIGH-priority alert once per
 * `(vehicle_id, next_service_due_km)` milestone to `FLEET_MANAGER` and `ADMIN`.
 */
export async function checkAndNotifyVehicleServiceDues(
  db: D1DatabaseLike,
  options?: DispatchOptions
): Promise<{ checked: number; newlyNotified: number }> {
  try {
    const tenantIds = await resolveTargetTenantIds(db, options?.tenantId);
    let totalChecked = 0;
    let totalNotified = 0;

    for (const tenantId of tenantIds) {
      const { results: dueVehicles } = await db
        .prepare(
          `SELECT id, reg_number, make_model, condition, last_known_mileage, next_service_due_km
           FROM vehicles
           WHERE tenant_id = ?
             AND active = 1
             AND next_service_due_km IS NOT NULL
             AND last_known_mileage >= next_service_due_km
           ORDER BY id ASC`
        )
        .bind(tenantId)
        .all<{
          id: number;
          reg_number: string;
          make_model: string;
          condition: string;
          last_known_mileage: number;
          next_service_due_km: number;
        }>();

      totalChecked += dueVehicles.length;

      for (const v of dueVehicles) {
        const dueKm = Number(v.next_service_due_km);
        const mileage = Number(v.last_known_mileage);
        if (!Number.isFinite(dueKm) || !Number.isFinite(mileage) || mileage < dueKm) continue;

        const { results: prevAudits } = await db
          .prepare(
            `SELECT new_json FROM audit_log
             WHERE tenant_id = ?
               AND action = 'VEHICLE_SERVICE_DUE_DETECTED'
               AND entity = 'vehicles'
               AND entity_id = ?
             ORDER BY id DESC
             LIMIT 25`
          )
          .bind(tenantId, String(v.id))
          .all<{ new_json: string | null }>();

        const alreadyAlertedForTarget = prevAudits.some((row) => {
          if (!row.new_json) return false;
          try {
            const parsed = JSON.parse(row.new_json) as { next_service_due_km?: unknown };
            return Number(parsed.next_service_due_km) === dueKm;
          } catch {
            return false;
          }
        });

        if (alreadyAlertedForTarget) continue;

        const overdueKm = Math.max(0, mileage - dueKm);
        const statusDetail =
          overdueKm > 0
            ? `${overdueKm.toLocaleString()} km past service due target`
            : 'exactly at service due target';

        await notifyManagersInApp(
          db,
          {
            eventType: 'VEHICLE_SERVICE_DUE',
            priority: 'HIGH',
            title: `Service Due: ${v.reg_number} (${dueKm.toLocaleString()} km)`,
            body: `${v.reg_number} (${v.make_model}) has reached ${mileage.toLocaleString()} km (next service due: ${dueKm.toLocaleString()} km — ${statusDetail}). Please schedule service.`,
          },
          {
            ...options,
            tenantId,
            roles: ['FLEET_MANAGER', 'ADMIN'],
          }
        );

        await recordAudit(db, {
          tenantId,
          userId: null,
          username: 'system',
          userRole: 'SYSTEM',
          action: 'VEHICLE_SERVICE_DUE_DETECTED',
          entity: 'vehicles',
          entityId: v.id,
          newValue: {
            reg_number: v.reg_number,
            make_model: v.make_model,
            last_known_mileage: mileage,
            next_service_due_km: dueKm,
            overdue_km: overdueKm,
          },
        });

        totalNotified++;
      }
    }

    return { checked: totalChecked, newlyNotified: totalNotified };
  } catch (err) {
    console.error('Vehicle service due check error:', err);
    return { checked: 0, newlyNotified: 0 };
  }
}

/**
 * Checks active Vehicle Parts Tracking records and sends an automatic HIGH-priority
 * warning alert strictly to Admins (`roles: ['ADMIN']`) once the vehicle reaches or exceeds
 * the tracked part's replacement odometer (`due_odometer_km`).
 */
export async function checkAndNotifyPartsTrackingDues(
  db: D1DatabaseLike,
  options?: DispatchOptions
): Promise<{ checked: number; newlyNotified: number }> {
  try {
    const tenantIds = await resolveTargetTenantIds(db, options?.tenantId);
    let totalChecked = 0;
    let totalNotified = 0;

    for (const tenantId of tenantIds) {
      const { results: dueParts } = await db
        .prepare(
          `SELECT
             pt.id, pt.vehicle_id, pt.part_name, pt.installed_date,
             pt.installed_odometer_km, pt.service_interval_km, pt.due_odometer_km,
             v.reg_number, v.make_model, v.last_known_mileage
           FROM vehicle_parts_tracking pt
           JOIN vehicles v ON v.id = pt.vehicle_id AND v.tenant_id = pt.tenant_id
           WHERE pt.tenant_id = ?
             AND pt.status = 'ACTIVE'
             AND pt.notified_due_at IS NULL
             AND v.active = 1
             AND v.defleeted = 0`
        )
        .bind(tenantId)
        .all<{
          id: number;
          vehicle_id: number;
          part_name: string;
          installed_date: string;
          installed_odometer_km: number;
          service_interval_km: number;
          due_odometer_km: number;
          reg_number: string;
          make_model: string;
          last_known_mileage: number;
        }>();

      totalChecked += dueParts.length;
      const nowIso = new Date().toISOString();

      for (const item of dueParts) {
        const currentKm = Number(item.last_known_mileage ?? 0);
        const dueKm = Number(item.due_odometer_km ?? 0);
        if (currentKm < dueKm) continue;

        const travelledKm = Math.max(0, currentKm - Number(item.installed_odometer_km ?? 0));
        const overdueKm = Math.max(0, currentKm - dueKm);

        const updateRes = await db
          .prepare(
            `UPDATE vehicle_parts_tracking
             SET notified_due_at = ?
             WHERE id = ? AND tenant_id = ? AND notified_due_at IS NULL`
          )
          .bind(nowIso, item.id, tenantId)
          .run();

        if ((updateRes.meta?.changes ?? 0) === 0) continue;

        const overdueDetail =
          overdueKm > 0
            ? `${overdueKm.toLocaleString()} km past target`
            : 'target mileage reached';

        await notifyManagersInApp(
          db,
          {
            eventType: 'PART_REPLACEMENT_DUE',
            priority: 'HIGH',
            title: `Part Change Required: ${item.part_name} (${item.reg_number})`,
            body: `${item.reg_number} (${item.make_model}) has travelled ${travelledKm.toLocaleString()} km on "${item.part_name}" (interval ${Number(item.service_interval_km).toLocaleString()} km, fitted at ${Number(item.installed_odometer_km).toLocaleString()} km, current ${currentKm.toLocaleString()} km — ${overdueDetail}). Part change required now.`,
          },
          {
            ...options,
            tenantId,
            roles: ['ADMIN'],
          }
        );

        await recordAudit(db, {
          tenantId,
          userId: null,
          username: 'system',
          userRole: 'SYSTEM',
          action: 'PART_REPLACEMENT_DUE_DETECTED',
          entity: 'vehicle_parts_tracking',
          entityId: item.id,
          newValue: {
            vehicle_id: item.vehicle_id,
            reg_number: item.reg_number,
            part_name: item.part_name,
            installed_odometer_km: item.installed_odometer_km,
            service_interval_km: item.service_interval_km,
            due_odometer_km: dueKm,
            current_mileage_km: currentKm,
            travelled_km: travelledKm,
          },
        });

        totalNotified++;
      }
    }

    return { checked: totalChecked, newlyNotified: totalNotified };
  } catch (err) {
    console.error('Parts tracking due check error:', err);
    return { checked: 0, newlyNotified: 0 };
  }
}

/**
 * Automatically deletes stored dashboard odometer/fuel photos older than `retentionDays` (default 90 days)
 * to free database storage while preserving all numeric odometer/fuel readings and trip/subhire records.
 */
export async function purgeExpiredDashboardPhotos(
  db: D1DatabaseLike,
  retentionDays = 90,
  cutoffOverrideIso?: string
): Promise<{ purgedOut: number; purgedIn: number; purgedSubhireIn: number; purgedSubhireOut: number; totalPurged: number }> {
  const cutoffIso =
    cutoffOverrideIso ?? new Date(Date.now() - retentionDays * 86_400_000).toISOString();

  try {
    const resOut = await db
      .prepare(
        `UPDATE trip_out
         SET dashboard_photo_out = NULL, dashboard_photo_out_at = NULL
         WHERE dashboard_photo_out IS NOT NULL
           AND COALESCE(dashboard_photo_out_at, out_at) < ?`
      )
      .bind(cutoffIso)
      .run();

    const resIn = await db
      .prepare(
        `UPDATE trip_in
         SET dashboard_photo_in = NULL, dashboard_photo_in_at = NULL
         WHERE dashboard_photo_in IS NOT NULL
           AND COALESCE(dashboard_photo_in_at, in_at) < ?`
      )
      .bind(cutoffIso)
      .run();

    const resSubIn = await db
      .prepare(
        `UPDATE subhire_receipts
         SET dashboard_photo_in = NULL, dashboard_photo_in_at = NULL
         WHERE dashboard_photo_in IS NOT NULL
           AND COALESCE(dashboard_photo_in_at, received_at) < ?`
      )
      .bind(cutoffIso)
      .run();

    const resSubOut = await db
      .prepare(
        `UPDATE subhire_receipts
         SET dashboard_photo_out = NULL, dashboard_photo_out_at = NULL
         WHERE dashboard_photo_out IS NOT NULL
           AND COALESCE(dashboard_photo_out_at, released_at) < ?`
      )
      .bind(cutoffIso)
      .run();

    const purgedOut = Number(resOut.meta?.changes ?? 0);
    const purgedIn = Number(resIn.meta?.changes ?? 0);
    const purgedSubhireIn = Number(resSubIn.meta?.changes ?? 0);
    const purgedSubhireOut = Number(resSubOut.meta?.changes ?? 0);
    const totalPurged = purgedOut + purgedIn + purgedSubhireIn + purgedSubhireOut;

    if (totalPurged > 0) {
      await recordAudit(db, {
        tenantId: 1,
        userId: null,
        username: 'system',
        userRole: 'SYSTEM',
        action: 'DASHBOARD_PHOTOS_RETENTION_PURGE',
        entity: 'system',
        entityId: 'retention',
        newValue: {
          retention_days: retentionDays,
          cutoff_iso: cutoffIso,
          purged_trip_out: purgedOut,
          purged_trip_in: purgedIn,
          purged_subhire_in: purgedSubhireIn,
          purged_subhire_out: purgedSubhireOut,
          total_purged: totalPurged,
        },
      });
    }

    return { purgedOut, purgedIn, purgedSubhireIn, purgedSubhireOut, totalPurged };
  } catch (err) {
    console.error('Dashboard photo retention purge failed:', err);
    return { purgedOut: 0, purgedIn: 0, purgedSubhireIn: 0, purgedSubhireOut: 0, totalPurged: 0 };
  }
}

function mapNotificationRow(row: Record<string, unknown>): NotificationRecord {
  return {
    id: Number(row.id),
    recipient_user_id: Number(row.recipient_user_id),
    event_type: String(row.event_type),
    priority: (row.priority === 'HIGH' ? 'HIGH' : 'NORMAL') as NotificationPriority,
    title: String(row.title),
    body: String(row.body),
    trip_id: row.trip_id !== null && row.trip_id !== undefined ? Number(row.trip_id) : null,
    subhire_id: row.subhire_id !== null && row.subhire_id !== undefined ? Number(row.subhire_id) : null,
    created_at: String(row.created_at),
    read_at: row.read_at ? String(row.read_at) : null,
  };
}

function getWaitUntil(c: unknown): ((p: Promise<unknown>) => void) | undefined {
  try {
    const ctx = (c as { executionCtx?: { waitUntil?: (p: Promise<unknown>) => void } }).executionCtx;
    if (ctx && typeof ctx.waitUntil === 'function') {
      return (p: Promise<unknown>) => ctx.waitUntil!(p);
    }
  } catch {
    // Ignore when running outside Cloudflare Workers (Node/Express)
  }
  return undefined;
}

export function registerNotificationRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, requireRole, getClientIp, getUserAgent } = deps;

  // ---------------- INBOX (ALL SIGNED-IN ROLES SCOPED STRICTLY TO OWN USER ID & TENANT) ----------------
  app.get(
    '/notifications/unread-count',
    requireAuth,
    requirePinChanged(),
    async (c) => {
      const user = c.get('user')!;
      const tenantId = user.tenant_id ?? 1;
      const waitUntil = getWaitUntil(c);
      if (user.role === 'ADMIN' || user.role === 'SUPERVISOR') {
        await checkAndNotifyOverdueHires(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
        await checkAndNotifyChecklistAlerts(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
        await checkAndNotifyNightLogReminder(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
      }
      if (user.role === 'ADMIN' || user.role === 'FLEET_MANAGER') {
        await checkAndNotifyVehicleServiceDues(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
      }
      if (user.role === 'ADMIN') {
        await checkAndNotifyPartsTrackingDues(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
      }

      const counts = await c.env.DB.prepare(
        `SELECT
           COUNT(*) as unread_count,
           SUM(CASE WHEN priority = 'HIGH' THEN 1 ELSE 0 END) as high_unread_count
         FROM notifications
         WHERE tenant_id = ? AND recipient_user_id = ? AND read_at IS NULL`
      )
        .bind(tenantId, user.id)
        .first<{ unread_count: number; high_unread_count: number | null }>();

      const { results: latestRows } = await c.env.DB.prepare(
        `SELECT * FROM notifications
         WHERE tenant_id = ? AND recipient_user_id = ? AND read_at IS NULL
         ORDER BY id DESC
         LIMIT 10`
      )
        .bind(tenantId, user.id)
        .all<Record<string, unknown>>();

      return c.json({
        unreadCount: Number(counts?.unread_count ?? 0),
        highUnreadCount: Number(counts?.high_unread_count ?? 0),
        latestUnread: latestRows.map(mapNotificationRow),
      });
    }
  );

  app.get(
    '/notifications',
    requireAuth,
    requirePinChanged(),
    async (c) => {
      const user = c.get('user')!;
      const tenantId = user.tenant_id ?? 1;
      const waitUntil = getWaitUntil(c);
      if (user.role === 'ADMIN' || user.role === 'SUPERVISOR') {
        await checkAndNotifyOverdueHires(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
        await checkAndNotifyChecklistAlerts(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
        await checkAndNotifyNightLogReminder(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
      }
      if (user.role === 'ADMIN' || user.role === 'FLEET_MANAGER') {
        await checkAndNotifyVehicleServiceDues(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
      }
      if (user.role === 'ADMIN') {
        await checkAndNotifyPartsTrackingDues(c.env.DB, {
          env: c.env,
          waitUntil,
          tenantId,
        });
      }

      const unreadOnly = c.req.query('unreadOnly') === '1';
      const priority = (c.req.query('priority') || '').trim();
      const page = Math.max(1, Number(c.req.query('page') || 1));
      const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') || 30)));
      const offset = (page - 1) * limit;

      const clauses: string[] = ['tenant_id = ?', 'recipient_user_id = ?'];
      const params: unknown[] = [tenantId, user.id];

      if (unreadOnly) {
        clauses.push('read_at IS NULL');
      }
      if (priority === 'HIGH' || priority === 'NORMAL') {
        clauses.push('priority = ?');
        params.push(priority);
      }

      const whereSql = `WHERE ${clauses.join(' AND ')}`;

      const countRow = await c.env.DB.prepare(
        `SELECT COUNT(*) as total FROM notifications ${whereSql}`
      )
        .bind(...params)
        .first<{ total: number }>();

      const unreadRow = await c.env.DB.prepare(
        `SELECT COUNT(*) as unread FROM notifications WHERE tenant_id = ? AND recipient_user_id = ? AND read_at IS NULL`
      )
        .bind(tenantId, user.id)
        .first<{ unread: number }>();

      const { results } = await c.env.DB.prepare(
        `SELECT * FROM notifications ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`
      )
        .bind(...params, limit, offset)
        .all<Record<string, unknown>>();

      return c.json({
        items: results.map(mapNotificationRow),
        total: Number(countRow?.total ?? 0),
        unreadCount: Number(unreadRow?.unread ?? 0),
        page,
        limit,
      });
    }
  );

  app.post(
    '/notifications/read-all',
    requireAuth,
    requirePinChanged(),
    async (c) => {
      const user = c.get('user')!;
      const tenantId = user.tenant_id ?? 1;
      const nowIso = new Date().toISOString();
      const res = await c.env.DB.prepare(
        `UPDATE notifications SET read_at = ? WHERE tenant_id = ? AND recipient_user_id = ? AND read_at IS NULL`
      )
        .bind(nowIso, tenantId, user.id)
        .run();

      return c.json({ ok: true, updated: res.meta.changes });
    }
  );

  app.post(
    '/notifications/:id/read',
    requireAuth,
    requirePinChanged(),
    async (c) => {
      const user = c.get('user')!;
      const tenantId = user.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid notification ID.' }, 400);
      }

      const existing = await c.env.DB.prepare(
        `SELECT * FROM notifications WHERE id = ? AND tenant_id = ? AND recipient_user_id = ?`
      )
        .bind(id, tenantId, user.id)
        .first<Record<string, unknown>>();

      if (!existing) {
        return c.json({ error: 'Notification not found.' }, 404);
      }

      if (!existing.read_at) {
        await c.env.DB.prepare(`UPDATE notifications SET read_at = ? WHERE id = ? AND tenant_id = ?`)
          .bind(new Date().toISOString(), id, tenantId)
          .run();
      }

      const updated = await c.env.DB.prepare(`SELECT * FROM notifications WHERE id = ? AND tenant_id = ?`)
        .bind(id, tenantId)
        .first<Record<string, unknown>>();

      return c.json({ notification: mapNotificationRow(updated!) });
    }
  );

  app.post(
    '/notifications/check-overdue',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'FLEET_MANAGER', 'ADMIN']),
    async (c) => {
      const user = c.get('user')!;
      const tenantId = user.tenant_id ?? 1;
      const waitUntil = getWaitUntil(c);
      const hireResult =
        user.role === 'SUPERVISOR' || user.role === 'ADMIN'
          ? await checkAndNotifyOverdueHires(c.env.DB, {
              env: c.env,
              waitUntil,
              tenantId,
            })
          : { checked: 0, newlyNotified: 0 };
      const checklistResult =
        user.role === 'SUPERVISOR' || user.role === 'ADMIN'
          ? await checkAndNotifyChecklistAlerts(c.env.DB, {
              env: c.env,
              waitUntil,
              tenantId,
            })
          : { checked: 0, newlyNotified: 0 };
      const nightLogResult =
        user.role === 'SUPERVISOR' || user.role === 'ADMIN'
          ? await checkAndNotifyNightLogReminder(c.env.DB, {
              env: c.env,
              waitUntil,
              tenantId,
            })
          : { checked: 0, newlyNotified: 0 };
      const serviceResult =
        user.role === 'FLEET_MANAGER' || user.role === 'ADMIN'
          ? await checkAndNotifyVehicleServiceDues(c.env.DB, {
              env: c.env,
              waitUntil,
              tenantId,
            })
          : { checked: 0, newlyNotified: 0 };
      const partsTrackingResult =
        user.role === 'ADMIN'
          ? await checkAndNotifyPartsTrackingDues(c.env.DB, {
              env: c.env,
              waitUntil,
              tenantId,
            })
          : { checked: 0, newlyNotified: 0 };

      return c.json({
        checked:
          hireResult.checked +
          checklistResult.checked +
          nightLogResult.checked +
          serviceResult.checked,
        newlyNotified:
          hireResult.newlyNotified +
          checklistResult.newlyNotified +
          nightLogResult.newlyNotified +
          serviceResult.newlyNotified,
        overdueHires: hireResult,
        checklistAlerts: checklistResult,
        nightLogReminders: nightLogResult,
        serviceDues: serviceResult,
      });
    }
  );

  // ---------------- RECIPIENTS MANAGEMENT (ADMIN ONLY) ----------------
  app.get(
    '/notification-recipients',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const { results } = await c.env.DB.prepare(
        `SELECT nr.id, nr.user_id, u.username, u.full_name, u.role, nr.channel, nr.destination, nr.active
         FROM notification_recipients nr
         JOIN users u ON u.id = nr.user_id
         WHERE nr.tenant_id = ? AND u.tenant_id = ?
         ORDER BY u.full_name ASC, nr.channel ASC`
      )
        .bind(tenantId, tenantId)
        .all<Record<string, unknown>>();

      const { results: managerRows } = await c.env.DB.prepare(
        `SELECT id, username, full_name, role
         FROM users
         WHERE tenant_id = ? AND active = 1 AND role IN ('SUPERVISOR', 'FLEET_MANAGER', 'ADMIN')
         ORDER BY full_name ASC`
      )
        .bind(tenantId)
        .all<{ id: number; username: string; full_name: string; role: Role }>();

      const items: NotificationRecipient[] = results.map((r) => ({
        id: Number(r.id),
        user_id: Number(r.user_id),
        username: String(r.username),
        full_name: String(r.full_name),
        role: r.role as Role,
        channel: r.channel as NotificationChannel,
        destination: String(r.destination ?? ''),
        active: Number(r.active) === 1,
      }));

      return c.json({
        items,
        managers: managerRows,
        emailConfigured: Boolean(c.env.RESEND_API_KEY && c.env.EMAIL_FROM),
      });
    }
  );

  app.post(
    '/notification-recipients',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      let body: {
        user_id?: number;
        channel?: NotificationChannel;
        destination?: string;
        active?: boolean;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const userId = Number(body.user_id);
      const channel = body.channel;
      const destination = (body.destination || '').trim();
      const active = body.active !== undefined ? Boolean(body.active) : true;

      if (!Number.isInteger(userId) || userId <= 0) {
        return c.json({ error: 'Select a Supervisor or Admin user.' }, 400);
      }
      if (!channel || !VALID_CHANNELS.includes(channel)) {
        return c.json({ error: 'Choose a valid notification channel.' }, 400);
      }
      if (channel === 'EMAIL' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destination)) {
        return c.json({ error: 'Enter a valid email address for Email alerts.' }, 400);
      }
      if (channel === 'WHATSAPP' && destination.length < 7) {
        return c.json({ error: 'Enter a phone number with country code for WhatsApp alerts.' }, 400);
      }

      const targetUser = await c.env.DB.prepare(
        `SELECT id, username, full_name, role, active FROM users WHERE id = ? AND tenant_id = ?`
      )
        .bind(userId, tenantId)
        .first<{ id: number; username: string; full_name: string; role: Role; active: number }>();

      if (!targetUser || targetUser.active !== 1) {
        return c.json({ error: 'Selected user account is inactive or missing.' }, 404);
      }
      if (
        targetUser.role !== 'SUPERVISOR' &&
        targetUser.role !== 'FLEET_MANAGER' &&
        targetUser.role !== 'ADMIN'
      ) {
        return c.json(
          {
            error:
              'Only Supervisors, Fleet Managers, and Administrators can receive management alerts.',
          },
          400
        );
      }

      const existing = await c.env.DB.prepare(
        `SELECT id FROM notification_recipients WHERE tenant_id = ? AND user_id = ? AND channel = ?`
      )
        .bind(tenantId, userId, channel)
        .first<{ id: number }>();

      let recipientId: number;
      if (existing) {
        recipientId = existing.id;
        await c.env.DB.prepare(
          `UPDATE notification_recipients SET destination = ?, active = ? WHERE id = ? AND tenant_id = ?`
        )
          .bind(destination, active ? 1 : 0, recipientId, tenantId)
          .run();
      } else {
        const res = await c.env.DB.prepare(
          `INSERT INTO notification_recipients (tenant_id, user_id, channel, destination, active)
           VALUES (?, ?, ?, ?, ?)`
        )
          .bind(tenantId, userId, channel, destination, active ? 1 : 0)
          .run();
        recipientId = res.meta.last_row_id;
      }

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: existing ? 'NOTIFICATION_RECIPIENT_UPDATED' : 'NOTIFICATION_RECIPIENT_CREATED',
        entity: 'notification_recipients',
        entityId: recipientId,
        newValue: {
          user_id: userId,
          username: targetUser.username,
          channel,
          destination,
          active,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json(
        {
          recipient: {
            id: recipientId,
            user_id: targetUser.id,
            username: targetUser.username,
            full_name: targetUser.full_name,
            role: targetUser.role,
            channel,
            destination,
            active,
          } satisfies NotificationRecipient,
        },
        existing ? 200 : 201
      );
    }
  );

  app.patch(
    '/notification-recipients/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid recipient ID.' }, 400);
      }

      const existing = await c.env.DB.prepare(
        `SELECT nr.*, u.username, u.full_name, u.role
         FROM notification_recipients nr
         JOIN users u ON u.id = nr.user_id
         WHERE nr.id = ? AND nr.tenant_id = ? AND u.tenant_id = ?`
      )
        .bind(id, tenantId, tenantId)
        .first<Record<string, unknown>>();

      if (!existing) {
        return c.json({ error: 'Recipient not found.' }, 404);
      }

      let body: { destination?: string; active?: boolean };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const channel = existing.channel as NotificationChannel;
      const nextDestination =
        body.destination !== undefined ? body.destination.trim() : String(existing.destination ?? '');
      const nextActive =
        body.active !== undefined ? Boolean(body.active) : Number(existing.active) === 1;

      if (channel === 'EMAIL' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextDestination)) {
        return c.json({ error: 'Enter a valid email address for Email alerts.' }, 400);
      }

      await c.env.DB.prepare(
        `UPDATE notification_recipients SET destination = ?, active = ? WHERE id = ? AND tenant_id = ?`
      )
        .bind(nextDestination, nextActive ? 1 : 0, id, tenantId)
        .run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'NOTIFICATION_RECIPIENT_UPDATED',
        entity: 'notification_recipients',
        entityId: id,
        oldValue: {
          destination: String(existing.destination ?? ''),
          active: Number(existing.active) === 1,
        },
        newValue: {
          destination: nextDestination,
          active: nextActive,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({
        recipient: {
          id,
          user_id: Number(existing.user_id),
          username: String(existing.username),
          full_name: String(existing.full_name),
          role: existing.role as Role,
          channel,
          destination: nextDestination,
          active: nextActive,
        } satisfies NotificationRecipient,
      });
    }
  );

  app.delete(
    '/notification-recipients/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid recipient ID.' }, 400);
      }

      const existing = await c.env.DB.prepare(
        `SELECT * FROM notification_recipients WHERE id = ? AND tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();

      if (!existing) {
        return c.json({ error: 'Recipient not found.' }, 404);
      }

      await c.env.DB.prepare(`DELETE FROM notification_recipients WHERE id = ? AND tenant_id = ?`)
        .bind(id, tenantId)
        .run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'NOTIFICATION_RECIPIENT_DELETED',
        entity: 'notification_recipients',
        entityId: id,
        oldValue: {
          user_id: Number(existing.user_id),
          channel: String(existing.channel),
          destination: String(existing.destination ?? ''),
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ ok: true });
    }
  );
}

