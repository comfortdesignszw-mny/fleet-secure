import type { UserPublic } from '../shared/types';
import { recordAudit } from './audit';
import { sendEmailNotification, sendWhatsApp } from './notifications';
import type { AppEnv, D1DatabaseLike } from './types';

export interface SecurityIncidentInput {
  category:
    | 'SQL_INJECTION'
    | 'XSS_INJECTION'
    | 'PHISHING_URL'
    | 'RATE_LIMIT_FLOOD'
    | 'CSRF_MISMATCH'
    | 'AUTH_BRUTE_FORCE'
    | 'AUDIT_TAMPER';
  title: string;
  body: string;
  ip?: string;
  userAgent?: string;
  actor?: UserPublic | null;
  tenantId?: number;
  path?: string;
  method?: string;
  details?: Record<string, unknown>;
}

export interface ThreatScanResult {
  safe: boolean;
  category?: 'SQL_INJECTION' | 'XSS_INJECTION' | 'PHISHING_URL';
  reason?: string;
  field?: string;
}

export interface RateLimitResult {
  limited: boolean;
  newlyBlocked: boolean;
  retryAfterSec: number;
}

const SAFE_MEDIA_DATA_URL_RE =
  /^data:(?:image\/(?:png|jpeg|jpg|webp|gif)|application\/pdf);base64,[A-Za-z0-9+/=]+$/i;

const SQL_INJECTION_PATTERNS: readonly RegExp[] = [
  /\bUNION\s+(?:ALL\s+)?SELECT\b/i,
  /;\s*(?:DROP|ALTER|TRUNCATE|ATTACH|DETACH)\s+(?:TABLE|DATABASE|VIEW|INDEX|TRIGGER)\b/i,
  /(?:^|['"\s(;])OR\s+['"]?\d+['"]?\s*=\s*['"]?\d+['"]?/i,
  /'\s*OR\s*'[^']*'\s*=\s*'[^']*'/i,
  /\b(?:WAITFOR\s+DELAY|BENCHMARK\s*\(|SLEEP\s*\(\s*\d+\s*\)|pg_sleep\s*\()/i,
  /\b(?:PRAGMA\s+\w+|sqlite_master|sqlite_schema)\b/i,
];

const XSS_PATTERNS: readonly RegExp[] = [
  /<script\b[^>]*>/i,
  /<\/script>/i,
  /<(?:iframe|object|embed|svg|math|meta|link|base)\b[^>]*(?:\bon\w+\s*=|srcdoc\s*=|javascript:|vbscript:)/i,
  /\b(?:javascript|vbscript):/i,
  /\bon(?:error|load|click|mouseover|focus|blur|submit|input|change)\s*=\s*['"`]?[a-zA-Z$_]/i,
  /data:\s*text\/html/i,
];

const PHISHING_URL_PATTERNS: readonly RegExp[] = [
  /\bhttps?:\/\/[^\s"'<>]+/i,
  /\bwww\.[a-z0-9-]+\.[a-z]{2,}(?:\/[^\s"'<>]*)?/i,
  /\b(?:bit\.ly|tinyurl\.com|t\.co|rb\.gy|cutt\.ly|is\.gd|shorturl\.at)\/[A-Za-z0-9_-]+/i,
];

function scanSingleString(val: string, fieldPath: string): ThreatScanResult {
  const trimmed = val.trim();
  if (!trimmed) return { safe: true };
  if (SAFE_MEDIA_DATA_URL_RE.test(trimmed)) return { safe: true };

  for (const re of XSS_PATTERNS) {
    if (re.test(trimmed)) {
      return {
        safe: false,
        category: 'XSS_INJECTION',
        reason: 'Suspicious script or HTML markup was blocked for security.',
        field: fieldPath,
      };
    }
  }

  for (const re of SQL_INJECTION_PATTERNS) {
    if (re.test(trimmed)) {
      return {
        safe: false,
        category: 'SQL_INJECTION',
        reason: 'Suspicious SQL command syntax was blocked for security.',
        field: fieldPath,
      };
    }
  }

  for (const re of PHISHING_URL_PATTERNS) {
    if (re.test(trimmed)) {
      return {
        safe: false,
        category: 'PHISHING_URL',
        reason: 'External web links are not permitted in fleet operational text fields.',
        field: fieldPath,
      };
    }
  }

  return { safe: true };
}

export function inspectPayloadForThreats(
  value: unknown,
  fieldPath = 'body',
  depth = 0
): ThreatScanResult {
  if (depth > 12 || value === null || value === undefined) {
    return { safe: true };
  }
  if (typeof value === 'string') {
    return scanSingleString(value, fieldPath);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const res = inspectPayloadForThreats(value[i], `${fieldPath}[${i}]`, depth + 1);
      if (!res.safe) return res;
    }
    return { safe: true };
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const keyScan = scanSingleString(k, `${fieldPath}.${k}`);
      if (!keyScan.safe) return keyScan;
      const valScan = inspectPayloadForThreats(v, `${fieldPath}.${k}`, depth + 1);
      if (!valScan.safe) return valScan;
    }
  }
  return { safe: true };
}

export async function findInitialAdminRecipients(
  db: D1DatabaseLike,
  tenantId = 1
): Promise<Array<{ id: number; username: string; full_name: string; role: string }>> {
  const { results } = await db
    .prepare(
      `SELECT id, username, full_name, role
       FROM users
       WHERE tenant_id = ?
         AND active = 1
         AND (
           LOWER(username) = 'munyaradzimc'
           OR LOWER(full_name) LIKE '%munyaradzi muchineripi%'
           OR role = 'ADMIN'
         )
       ORDER BY
         CASE WHEN LOWER(username) = 'munyaradzimc' THEN 0 ELSE 1 END,
         CASE WHEN LOWER(full_name) LIKE '%munyaradzi muchineripi%' THEN 0 ELSE 1 END,
         id ASC`
    )
    .bind(tenantId)
    .all<{ id: number; username: string; full_name: string; role: string }>();

  const primary = results.filter(
    (u) =>
      u.username.toLowerCase() === 'munyaradzimc' ||
      u.full_name.toLowerCase().includes('munyaradzi muchineripi')
  );
  return primary.length > 0 ? primary : results.filter((u) => u.role === 'ADMIN');
}

export async function reportSecurityIncident(
  db: D1DatabaseLike,
  incident: SecurityIncidentInput,
  options?: { env?: AppEnv; waitUntil?: (p: Promise<unknown>) => void }
): Promise<void> {
  try {
    const tenantId = incident.tenantId ?? incident.actor?.tenant_id ?? 1;
    await recordAudit(db, {
      tenantId,
      userId: incident.actor?.id ?? null,
      username: incident.actor?.username ?? 'anonymous',
      userRole: incident.actor?.role ?? 'UNKNOWN',
      action: 'SECURITY_INCIDENT_DETECTED',
      entity: 'security',
      entityId: incident.category,
      newValue: {
        category: incident.category,
        title: incident.title,
        path: incident.path ?? '',
        method: incident.method ?? '',
        ...(incident.details ?? {}),
      },
      ip: incident.ip ?? '',
      userAgent: incident.userAgent ?? '',
    });

    // Deduplicate HIGH-priority inbox alerts within a 5-minute cooldown per title
    const recent = await db
      .prepare(
        `SELECT created_at FROM notifications
         WHERE tenant_id = ? AND event_type = 'SECURITY_ALERT' AND title = ?
         ORDER BY id DESC LIMIT 1`
      )
      .bind(tenantId, incident.title)
      .first<{ created_at: string }>();

    if (recent?.created_at) {
      const normalizedTs = recent.created_at.includes('T')
        ? recent.created_at
        : `${recent.created_at.replace(' ', 'T')}Z`;
      const prevMs = Date.parse(normalizedTs);
      if (!Number.isNaN(prevMs) && Date.now() - prevMs < 5 * 60_000) {
        return;
      }
    }

    const recipients = await findInitialAdminRecipients(db, tenantId);
    for (const r of recipients) {
      await db
        .prepare(
          `INSERT INTO notifications (tenant_id, recipient_user_id, event_type, priority, title, body, trip_id)
           VALUES (?, ?, 'SECURITY_ALERT', 'HIGH', ?, ?, NULL)`
        )
        .bind(tenantId, r.id, incident.title, incident.body)
        .run();
    }

    // Best-effort external dispatch to configured Email / WhatsApp channels for primary admins
    if (recipients.length > 0) {
      const ids = recipients.map((r) => r.id);
      const placeholders = ids.map(() => '?').join(', ');
      const work = (async () => {
        try {
          const { results: channels } = await db
            .prepare(
              `SELECT channel, destination FROM notification_recipients
               WHERE tenant_id = ?
                 AND user_id IN (${placeholders})
                 AND active = 1
                 AND channel IN ('EMAIL', 'WHATSAPP')
                 AND TRIM(destination) != ''`
            )
            .bind(tenantId, ...ids)
            .all<{ channel: 'EMAIL' | 'WHATSAPP'; destination: string }>();

          await Promise.allSettled(
            channels.map(async (ch) => {
              if (ch.channel === 'EMAIL') {
                await sendEmailNotification({
                  to: ch.destination,
                  subject: `[SECURITY ALERT] Fleet Secure — ${incident.title}`,
                  text: `${incident.title}\n\n${incident.body}`,
                  env: options?.env,
                });
              } else if (ch.channel === 'WHATSAPP') {
                await sendWhatsApp(ch.destination, `[SECURITY ALERT] ${incident.title}\n${incident.body}`);
              }
            })
          );
        } catch {
          // ignore external dispatch error
        }
      })();
      if (options?.waitUntil) {
        options.waitUntil(work);
      } else {
        void work;
      }
    }
  } catch (err) {
    console.error('Security incident logging failed:', err);
  }
}

export async function enforceRateLimit(
  db: D1DatabaseLike,
  key: string,
  maxRequests: number,
  windowMs: number,
  blockMs: number
): Promise<RateLimitResult> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  try {
    const existing = await db
      .prepare('SELECT count, window_start, blocked_until FROM rate_limits WHERE key = ?')
      .bind(key)
      .first<{ count: number; window_start: string; blocked_until: string | null }>();

    if (existing?.blocked_until) {
      const blockedUntilMs = Date.parse(existing.blocked_until);
      if (!Number.isNaN(blockedUntilMs) && blockedUntilMs > nowMs) {
        return {
          limited: true,
          newlyBlocked: false,
          retryAfterSec: Math.max(1, Math.ceil((blockedUntilMs - nowMs) / 1000)),
        };
      }
    }

    const windowStartMs = existing ? Date.parse(existing.window_start) : 0;
    const windowExpired = !existing || Number.isNaN(windowStartMs) || nowMs - windowStartMs >= windowMs;

    if (windowExpired) {
      await db
        .prepare(
          `INSERT INTO rate_limits (key, count, window_start, blocked_until)
           VALUES (?, 1, ?, NULL)
           ON CONFLICT(key) DO UPDATE SET
             count = 1,
             window_start = excluded.window_start,
             blocked_until = NULL`
        )
        .bind(key, nowIso)
        .run();
      return { limited: false, newlyBlocked: false, retryAfterSec: 0 };
    }

    const nextCount = Number(existing.count ?? 0) + 1;
    if (nextCount > maxRequests) {
      const blockedUntilIso = new Date(nowMs + blockMs).toISOString();
      await db
        .prepare('UPDATE rate_limits SET count = ?, blocked_until = ? WHERE key = ?')
        .bind(nextCount, blockedUntilIso, key)
        .run();
      return {
        limited: true,
        newlyBlocked: true,
        retryAfterSec: Math.max(1, Math.ceil(blockMs / 1000)),
      };
    }

    await db
      .prepare('UPDATE rate_limits SET count = ? WHERE key = ?')
      .bind(nextCount, key)
      .run();

    return { limited: false, newlyBlocked: false, retryAfterSec: 0 };
  } catch (err) {
    console.warn('Rate limit check fallback allow:', err);
    return { limited: false, newlyBlocked: false, retryAfterSec: 0 };
  }
}
