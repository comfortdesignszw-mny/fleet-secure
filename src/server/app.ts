import { Hono } from 'hono';
import type { Context, Next } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  DEFAULT_SETTINGS,
  ROLES,
  type AppSettings,
  type AuditLogEntry,
  type Role,
  type UserPublic,
} from '../shared/types';
import { recordAudit, verifyAuditChain } from './audit';
import { encryptTempSecret, hashPin, signSession, verifyPin, verifySession } from './crypto';
import { registerChecklistRoutes } from './checklists';
import { registerDashboardRoutes } from './dashboard';
import { registerDirectoryRoutes } from './directories';
import {
  ensureInitialSeed,
  ensureSettingsCompositePrimaryKey,
  ensureUsersRoleConstraintAllowsFleetManager,
  seedDefaultChecklistTemplates,
  seedPreviewDemoData,
  seedTenantDefaultSettings,
  type DemoSeedCounts,
} from './seed';
import { notifyManagersInApp, registerNotificationRoutes } from './notifications';
import { registerAnnouncementRoutes } from './announcements';
import { registerMaintenanceRoutes } from './maintenance';
import { registerNightLogRoutes } from './nightLogs';
import { registerOccurrenceBookRoutes } from './occurrenceBook';
import { registerReportRoutes } from './reports';
import {
  enforceRateLimit,
  inspectPayloadForThreats,
  reportSecurityIncident,
} from './security';
import { registerSubhireRoutes } from './subhires';
import { registerTripRoutes } from './trips';
import type { AppEnv, D1DatabaseLike } from './types';

const SESSION_COOKIE = 'fleet_session';
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

interface Variables {
  user?: UserPublic;
}

type AppContext = Context<{ Bindings: AppEnv; Variables: Variables }>;

function getSessionSecret(env: AppEnv): string {
  return env.SESSION_SECRET || 'dev-only-fleet-secure-secret-change-in-prod';
}

function getClientIp(c: AppContext): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

function getUserAgent(c: AppContext): string {
  return c.req.header('user-agent') || '';
}

function isHttpsRequest(c: AppContext): boolean {
  const proto = (c.req.header('x-forwarded-proto') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (proto === 'https') return true;

  const cfVisitor = c.req.header('cf-visitor') || '';
  if (cfVisitor.includes('"https"')) return true;

  const origin = (c.req.header('origin') || '').trim().toLowerCase();
  if (origin.startsWith('https://')) return true;

  const referer = (c.req.header('referer') || '').trim().toLowerCase();
  if (referer.startsWith('https://')) return true;

  const effectiveHost = (c.req.header('x-forwarded-host') || c.req.header('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (
    effectiveHost.endsWith('.run.app') ||
    effectiveHost.endsWith('.pages.dev') ||
    effectiveHost.endsWith('.workers.dev')
  ) {
    return true;
  }

  try {
    return new URL(c.req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

function getRequestSessionToken(c: AppContext): string | undefined {
  const cookieToken = getCookie(c, SESSION_COOKIE);
  if (cookieToken) return cookieToken;
  const authHeader = c.req.header('authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : undefined;
}

function getSessionCookieOptions(c: AppContext) {
  const https = isHttpsRequest(c);
  return {
    httpOnly: true,
    secure: https,
    sameSite: (https ? 'None' : 'Lax') as 'None' | 'Lax',
    ...(https ? { partitioned: true as const } : {}),
    path: '/',
  };
}

function mapUserRow(row: Record<string, unknown>): UserPublic {
  return {
    id: Number(row.id),
    tenant_id: row.tenant_id !== undefined && row.tenant_id !== null ? Number(row.tenant_id) : 1,
    username: String(row.username),
    full_name: String(row.full_name),
    role: row.role as Role,
    branch: row.branch !== undefined && row.branch !== null ? String(row.branch) : '',
    active: Number(row.active) === 1,
    must_change_pin: Number(row.must_change_pin) === 1,
    driver_id: row.driver_id !== null && row.driver_id !== undefined ? Number(row.driver_id) : null,
    created_at: String(row.created_at),
  };
}

async function getAllSettings(db: D1DatabaseLike, tenantId = 1): Promise<AppSettings> {
  const { results } = await db
    .prepare('SELECT key, value FROM settings WHERE tenant_id = ?')
    .bind(tenantId)
    .all<{ key: string; value: string }>();
  const merged: Record<string, string> = { ...DEFAULT_SETTINGS };
  let hasLogoRow = false;
  let hasNameRow = false;
  for (const row of results) {
    merged[row.key] = row.value;
    if (row.key === 'company_logo') hasLogoRow = true;
    if (row.key === 'company_name') hasNameRow = true;
  }
  if (!hasLogoRow || !hasNameRow) {
    const tRow = await db
      .prepare('SELECT name, logo_data_url FROM tenants WHERE id = ?')
      .bind(tenantId)
      .first<{ name: string; logo_data_url: string }>();
    if (tRow) {
      if (!hasNameRow && tRow.name) merged.company_name = tRow.name;
      if (!hasLogoRow && tRow.logo_data_url) merged.company_logo = tRow.logo_data_url;
    }
  }
  return merged as unknown as AppSettings;
}

function makeTenantSlugBase(companyName: string): string {
  const clean = companyName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  return clean || 'company';
}

export function createApp() {
  const app = new Hono<{ Bindings: AppEnv; Variables: Variables }>().basePath('/api');

  app.onError((err, c) => {
    const msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
    console.error('Unhandled API error:', msg, err);
    if (/too big|too large|SQLITE_TOOBIG|body limit/i.test(msg)) {
      return c.json(
        { error: 'Uploaded document is too large for the database. Please use a smaller image or PDF (under 700 KB).' },
        400
      );
    }
    return c.json(
      { error: 'Server error while processing this request. Please try again.' },
      500
    );
  });

  // Security headers & strict origin/CSRF checks
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('Permissions-Policy', 'geolocation=(), microphone=()');
    c.header('Cache-Control', 'no-store');
  });

  // Ensure initial DB seed on first request
  app.use('*', async (c, next) => {
    await ensureInitialSeed(c.env.DB, c.env);
    await next();
  });

  // D1-backed sliding-window rate limiting to prevent flooding and brute-force bursts
  app.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    const path = c.req.path;
    const ip = getClientIp(c);
    const ua = getUserAgent(c);

    const isAuthMut =
      method === 'POST' && (path === '/api/auth/login' || path === '/api/auth/signup-admin');
    const isMutation =
      method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

    if (isAuthMut || isMutation) {
      const rl = isAuthMut
        ? await enforceRateLimit(c.env.DB, `auth:${ip}`, 25, 60_000, 5 * 60_000)
        : await enforceRateLimit(c.env.DB, `mut:${ip}`, 120, 60_000, 2 * 60_000);

      if (rl.limited) {
        if (rl.newlyBlocked) {
          await reportSecurityIncident(
            c.env.DB,
            {
              category: 'RATE_LIMIT_FLOOD',
              title: `Traffic flood blocked from ${ip}`,
              body: `Excessive ${isAuthMut ? 'authentication' : 'write'} requests detected from ${ip} on ${method} ${path}. Temporary block applied for ${rl.retryAfterSec}s.`,
              ip,
              userAgent: ua,
              path,
              method,
              details: { retry_after_sec: rl.retryAfterSec },
            },
            { env: c.env }
          );
        }
        c.header('Retry-After', String(rl.retryAfterSec));
        return c.json(
          {
            error: `Too many requests from your connection. Please wait ${rl.retryAfterSec} seconds and try again.`,
          },
          429
        );
      }
    }

    await next();
  });

  // CSRF check for state-changing requests
  app.use('*', async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
      const origin = c.req.header('origin');
      if (origin) {
        const allowedHosts = new Set<string>();
        const host = c.req.header('host')?.trim().toLowerCase();
        if (host) allowedHosts.add(host);
        const forwardedHost = c.req
          .header('x-forwarded-host')
          ?.split(',')[0]
          ?.trim()
          .toLowerCase();
        if (forwardedHost) allowedHosts.add(forwardedHost);
        try {
          allowedHosts.add(new URL(c.req.url).host.toLowerCase());
        } catch {
          // ignore invalid request URL
        }
        if (c.env.APP_URL) {
          try {
            allowedHosts.add(new URL(c.env.APP_URL).host.toLowerCase());
          } catch {
            // ignore invalid APP_URL
          }
        }
        if (allowedHosts.size > 0) {
          try {
            const originHost = new URL(origin).host.toLowerCase();
            if (!allowedHosts.has(originHost)) {
              await reportSecurityIncident(
                c.env.DB,
                {
                  category: 'CSRF_MISMATCH',
                  title: `Cross-origin request blocked (${originHost})`,
                  body: `A ${method} request to ${c.req.path} from external origin "${originHost}" was rejected from ${getClientIp(c)}.`,
                  ip: getClientIp(c),
                  userAgent: getUserAgent(c),
                  path: c.req.path,
                  method,
                  details: { origin_host: originHost },
                },
                { env: c.env }
              );
              return c.json(
                { error: 'Request origin mismatch. Please reload the page and try again.' },
                403
              );
            }
          } catch {
            return c.json({ error: 'Invalid request origin.' }, 403);
          }
        }
      }
    }
    await next();
  });

  // Query & JSON payload threat inspection (blocks SQLi, XSS/script injection, phishing links)
  app.use('*', async (c, next) => {
    const queryCheck = inspectPayloadForThreats(c.req.query(), 'query');
    if (!queryCheck.safe) {
      await reportSecurityIncident(
        c.env.DB,
        {
          category: queryCheck.category ?? 'SQL_INJECTION',
          title: `Suspicious query blocked (${queryCheck.category})`,
          body: `Blocked suspicious query input on ${c.req.method} ${c.req.path} (${queryCheck.field}) from ${getClientIp(c)}.`,
          ip: getClientIp(c),
          userAgent: getUserAgent(c),
          path: c.req.path,
          method: c.req.method,
          details: { field: queryCheck.field },
        },
        { env: c.env }
      );
      return c.json({ error: queryCheck.reason || 'Suspicious request blocked.' }, 403);
    }

    const method = c.req.method.toUpperCase();
    const ct = (c.req.header('content-type') || '').toLowerCase();
    if (
      (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
      ct.includes('application/json')
    ) {
      try {
        const clonedText = await c.req.raw.clone().text();
        if (clonedText) {
          const parsedBody = JSON.parse(clonedText) as unknown;
          const bodyCheck = inspectPayloadForThreats(parsedBody, 'body');
          if (!bodyCheck.safe) {
            await reportSecurityIncident(
              c.env.DB,
              {
                category: bodyCheck.category ?? 'XSS_INJECTION',
                title: `Blocked ${bodyCheck.category === 'PHISHING_URL' ? 'phishing link' : bodyCheck.category === 'SQL_INJECTION' ? 'SQL injection' : 'script injection'} attempt`,
                body: `Blocked suspicious payload on ${method} ${c.req.path} (field: ${bodyCheck.field}) from ${getClientIp(c)}.`,
                ip: getClientIp(c),
                userAgent: getUserAgent(c),
                path: c.req.path,
                method,
                details: { field: bodyCheck.field, category: bodyCheck.category },
              },
              { env: c.env }
            );
            return c.json({ error: bodyCheck.reason || 'Suspicious request blocked.' }, 403);
          }
        }
      } catch {
        // Invalid JSON will be rejected cleanly with 400 by the route handler
      }
    }

    await next();
  });

  // Auth middleware helpers
  async function requireAuth(c: AppContext, next: Next) {
    const token = getRequestSessionToken(c);
    const payload = await verifySession(token, getSessionSecret(c.env));
    if (!payload) {
      return c.json({ error: 'Your session has expired. Please sign in again.' }, 401);
    }
    const row = await c.env.DB.prepare(
      `SELECT u.id, u.tenant_id, u.username, u.full_name, u.role, u.branch, u.active, u.must_change_pin, u.driver_id, u.created_at,
              t.active AS tenant_active
       FROM users u
       JOIN tenants t ON t.id = u.tenant_id
       WHERE u.id = ?`
    )
      .bind(payload.uid)
      .first<Record<string, unknown>>();

    if (
      !row ||
      Number(row.active) !== 1 ||
      Number(row.tenant_active) !== 1 ||
      (payload.tid !== undefined && Number(row.tenant_id) !== payload.tid)
    ) {
      deleteCookie(c, SESSION_COOKIE, getSessionCookieOptions(c));
      return c.json({ error: 'Your account is inactive. Contact an Administrator.' }, 401);
    }

    c.set('user', mapUserRow(row));
    await next();
  }

  function requireRole(allowed: Role[]) {
    return async (c: AppContext, next: Next) => {
      const user = c.get('user');
      if (!user) {
        return c.json({ error: 'Authentication required.' }, 401);
      }
      if (!allowed.includes(user.role)) {
        return c.json(
          { error: 'You do not have permission for this action. Ask a Supervisor or Administrator.' },
          403
        );
      }
      await next();
    };
  }

  function requirePinChanged() {
    return async (c: AppContext, next: Next) => {
      const user = c.get('user');
      if (user?.must_change_pin) {
        return c.json({ error: 'Please change your initial PIN before continuing.' }, 403);
      }
      await next();
    };
  }

  // Health & public branding endpoints
  app.get('/health', (c) => {
    return c.json({ ok: true, service: 'fleet-secure', time: new Date().toISOString() });
  });

  app.get('/public/branding', async (c) => {
    const token = getRequestSessionToken(c);
    if (token) {
      const payload = await verifySession(token, getSessionSecret(c.env));
      if (payload?.uid) {
        const uRow = await c.env.DB.prepare(
          `SELECT u.tenant_id FROM users u JOIN tenants t ON t.id = u.tenant_id
           WHERE u.id = ? AND u.active = 1 AND t.active = 1`
        )
          .bind(payload.uid)
          .first<{ tenant_id: number }>();
        if (uRow?.tenant_id && (payload.tid === undefined || Number(uRow.tenant_id) === payload.tid)) {
          const settings = await getAllSettings(c.env.DB, Number(uRow.tenant_id));
          return c.json({
            company_name: settings.company_name,
            company_logo: settings.company_logo || '',
          });
        }
      }
    }
    return c.json({
      company_name: 'Fleet Secure',
      company_logo: '',
    });
  });

  // ---------------- MULTI-TENANT ADMIN SIGNUP & PREVIEW SANDBOX ----------------
  app.get('/auth/preview-status', async (c) => {
    const previewSignupEnabled = c.env.ALLOW_PREVIEW_SIGNUP === 'true';
    const token = getRequestSessionToken(c);
    let tenantId: number | null = null;
    if (token) {
      const payload = await verifySession(token, getSessionSecret(c.env));
      if (payload?.uid) {
        const uRow = await c.env.DB.prepare(
          `SELECT u.tenant_id FROM users u JOIN tenants t ON t.id = u.tenant_id
           WHERE u.id = ? AND u.active = 1 AND t.active = 1`
        )
          .bind(payload.uid)
          .first<{ tenant_id: number }>();
        if (uRow?.tenant_id && (payload.tid === undefined || Number(uRow.tenant_id) === payload.tid)) {
          tenantId = Number(uRow.tenant_id);
        }
      }
    }
    if (!tenantId) {
      return c.json({
        previewSignupEnabled,
        vehicleCount: 0,
        driverCount: 0,
        tripCount: 0,
      });
    }
    const [vRow, dRow, tRow] = await Promise.all([
      c.env.DB.prepare('SELECT COUNT(*) as cnt FROM vehicles WHERE tenant_id = ?')
        .bind(tenantId)
        .first<{ cnt: number }>(),
      c.env.DB.prepare('SELECT COUNT(*) as cnt FROM drivers WHERE tenant_id = ?')
        .bind(tenantId)
        .first<{ cnt: number }>(),
      c.env.DB.prepare('SELECT COUNT(*) as cnt FROM trips WHERE tenant_id = ?')
        .bind(tenantId)
        .first<{ cnt: number }>(),
    ]);
    return c.json({
      previewSignupEnabled,
      vehicleCount: vRow?.cnt ?? 0,
      driverCount: dRow?.cnt ?? 0,
      tripCount: tRow?.cnt ?? 0,
    });
  });

  app.post('/auth/signup-admin', async (c) => {
    let body: {
      company_name?: string;
      full_name?: string;
      username?: string;
      pin?: string;
      load_demo_data?: boolean;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request format.' }, 400);
    }

    const companyName = (body.company_name ?? '').trim();
    const fullName = (body.full_name ?? '').trim();
    const username = (body.username ?? '').trim().toLowerCase();
    const pin = String(body.pin ?? '').trim();
    const previewEnabled = c.env.ALLOW_PREVIEW_SIGNUP === 'true';
    const loadDemoData = previewEnabled && body.load_demo_data === true;

    if (!companyName || companyName.length < 2) {
      return c.json({ error: 'Enter your company or business name (at least 2 characters).' }, 400);
    }
    if (!fullName || fullName.length < 2) {
      return c.json({ error: 'Enter your full name (at least 2 characters).' }, 400);
    }
    if (!username || !/^[a-z0-9._-]{3,32}$/.test(username)) {
      return c.json(
        {
          error:
            'Username must be 3–32 characters using only letters, numbers, dots, underscores, or hyphens.',
        },
        400
      );
    }
    if (!pin || pin.length < 4 || pin.length > 64) {
      return c.json(
        { error: 'Choose a PIN or password between 4 and 64 characters.' },
        400
      );
    }

    const slugBase = makeTenantSlugBase(companyName);
    let tenantSlug = slugBase;
    const existingSlug = await c.env.DB.prepare('SELECT id FROM tenants WHERE slug = ?')
      .bind(tenantSlug)
      .first<{ id: number }>();
    if (existingSlug) {
      tenantSlug = `${slugBase}-${crypto.randomUUID().slice(0, 6)}`;
    }

    const tenantRes = await c.env.DB.prepare(
      `INSERT INTO tenants (slug, name, logo_data_url, active)
       VALUES (?, ?, '', 1)`
    )
      .bind(tenantSlug, companyName)
      .run();
    const newTenantId = Number(tenantRes.meta.last_row_id);

    try {
      await seedTenantDefaultSettings(c.env.DB, newTenantId, companyName);
      await seedDefaultChecklistTemplates(c.env.DB, newTenantId);

      const pinHash = await hashPin(pin);
      const res = await c.env.DB.prepare(
        `INSERT INTO users (tenant_id, username, full_name, role, pin_hash, active, must_change_pin)
         VALUES (?, ?, ?, 'ADMIN', ?, 1, 0)`
      )
        .bind(newTenantId, username, fullName, pinHash)
        .run();

      const newId = res.meta.last_row_id;

      await c.env.DB.prepare(
        `INSERT INTO notification_recipients (tenant_id, user_id, channel, destination, active)
         VALUES (?, ?, 'IN_APP', '', 1)`
      )
        .bind(newTenantId, newId)
        .run();

      const createdRow = await c.env.DB.prepare(
        'SELECT id, tenant_id, username, full_name, role, branch, active, must_change_pin, driver_id, created_at FROM users WHERE id = ?'
      )
        .bind(newId)
        .first<Record<string, unknown>>();
      const user = mapUserRow(createdRow!);

      const ip = getClientIp(c);
      const ua = getUserAgent(c);

      await recordAudit(c.env.DB, {
        tenantId: newTenantId,
        userId: user.id,
        username: user.username,
        userRole: user.role,
        action: 'AUTH_TENANT_ADMIN_SIGNUP',
        entity: 'tenants',
        entityId: newTenantId,
        newValue: {
          tenant_id: newTenantId,
          company_name: companyName,
          slug: tenantSlug,
          username: user.username,
          full_name: user.full_name,
          role: 'ADMIN',
        },
        ip,
        userAgent: ua,
      });

      let demoSeeded: DemoSeedCounts | null = null;
      if (loadDemoData) {
        demoSeeded = await seedPreviewDemoData(c.env.DB, user.id, newTenantId);
        if (
          demoSeeded.vehiclesAdded > 0 ||
          demoSeeded.driversAdded > 0 ||
          demoSeeded.tripsAdded > 0
        ) {
          await recordAudit(c.env.DB, {
            tenantId: newTenantId,
            userId: user.id,
            username: user.username,
            userRole: user.role,
            action: 'PREVIEW_DEMO_SEEDED',
            entity: 'system',
            entityId: 'demo',
            newValue: demoSeeded,
            ip,
            userAgent: ua,
          });
        }
      }

      const token = await signSession(
        { id: user.id, tenant_id: user.tenant_id, username: user.username, role: user.role },
        getSessionSecret(c.env)
      );

      setCookie(c, SESSION_COOKIE, token, {
        ...getSessionCookieOptions(c),
        maxAge: 60 * 60 * 12,
      });

      return c.json(
        {
          user,
          tenant: { id: newTenantId, slug: tenantSlug, name: companyName },
          demoSeeded,
          sessionToken: token,
        },
        201
      );
    } catch (signupErr) {
      try {
        await c.env.DB.prepare('DELETE FROM notification_recipients WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM trip_in WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM trip_out WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM trips WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM drivers WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM vehicles WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM audit_log WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM users WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM checklist_item_templates WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM settings WHERE tenant_id = ?').bind(newTenantId).run();
        await c.env.DB.prepare('DELETE FROM tenants WHERE id = ?').bind(newTenantId).run();
      } catch (cleanupErr) {
        console.error('Failed to roll back partial tenant signup:', cleanupErr);
      }
      throw signupErr;
    }
  });

  app.post('/demo/seed', requireAuth, requirePinChanged(), requireRole(['ADMIN']), async (c) => {
    if (c.env.ALLOW_PREVIEW_SIGNUP !== 'true') {
      return c.json({ error: 'Preview demo seeding is disabled in this environment.' }, 403);
    }
    const actor = c.get('user')!;
    const counts = await seedPreviewDemoData(c.env.DB, actor.id, actor.tenant_id);

    if (counts.vehiclesAdded > 0 || counts.driversAdded > 0 || counts.tripsAdded > 0) {
      await recordAudit(c.env.DB, {
        tenantId: actor.tenant_id,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'PREVIEW_DEMO_SEEDED',
        entity: 'system',
        entityId: 'demo',
        newValue: counts,
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });
    }

    return c.json({ ok: true, ...counts });
  });

  // ---------------- AUTH ----------------
  app.post('/auth/login', async (c) => {
    let body: { username?: string; pin?: string; company?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request format.' }, 400);
    }

    const username = (body.username ?? '').trim().toLowerCase();
    const pin = String(body.pin ?? '');
    const company = (body.company ?? '').trim();

    if (!username || !pin) {
      return c.json({ error: 'Enter both your username and your PIN or password.' }, 400);
    }

    const ip = getClientIp(c);
    const ua = getUserAgent(c);
    const rateKey = `${ip}:${username}`;
    const now = new Date();

    const attemptRow = await c.env.DB.prepare(
      'SELECT attempts, first_attempt_at, locked_until FROM login_attempts WHERE key = ?'
    )
      .bind(rateKey)
      .first<{ attempts: number; first_attempt_at: string; locked_until: string | null }>();

    if (attemptRow?.locked_until && new Date(attemptRow.locked_until) > now) {
      const minsLeft = Math.max(
        1,
        Math.ceil((new Date(attemptRow.locked_until).getTime() - now.getTime()) / 60_000)
      );
      return c.json(
        {
          error: `Too many wrong PIN attempts. Please wait ${minsLeft} minute${minsLeft === 1 ? '' : 's'} and try again.`,
        },
        429
      );
    }

    const lookupParams: unknown[] = [username];
    let companyClause = '';
    if (company) {
      const numericTenantId = /^\d+$/.test(company) ? Number(company) : -1;
      companyClause = ' AND (LOWER(t.slug) = LOWER(?) OR LOWER(t.name) = LOWER(?) OR t.id = ?)';
      lookupParams.push(company, company, numericTenantId);
    }

    const candidatesRes = await c.env.DB.prepare(
      `SELECT u.id, u.tenant_id, u.username, u.full_name, u.role, u.branch, u.pin_hash, u.active, u.must_change_pin, u.driver_id, u.created_at,
              t.active AS tenant_active
       FROM users u
       JOIN tenants t ON t.id = u.tenant_id
       WHERE LOWER(u.username) = LOWER(?)${companyClause}
       ORDER BY u.id ASC`
    )
      .bind(...lookupParams)
      .all<Record<string, unknown>>();

    const candidates = candidatesRes.results ?? [];
    const pinMatchedRows: Array<Record<string, unknown>> = [];
    for (const candidate of candidates) {
      if (await verifyPin(pin, String(candidate.pin_hash))) {
        pinMatchedRows.push(candidate);
      }
    }

    if (pinMatchedRows.length === 0) {
      const singleCandidate = candidates.length === 1 ? candidates[0] : null;
      const rowTenantId =
        singleCandidate?.tenant_id !== undefined && singleCandidate?.tenant_id !== null
          ? Number(singleCandidate.tenant_id)
          : 1;

      const windowExpired =
        attemptRow &&
        now.getTime() - new Date(attemptRow.first_attempt_at).getTime() > LOCKOUT_MINUTES * 60_000;

      const nextAttempts = windowExpired || !attemptRow ? 1 : attemptRow.attempts + 1;
      const lockedUntil =
        nextAttempts >= MAX_LOGIN_ATTEMPTS
          ? new Date(now.getTime() + LOCKOUT_MINUTES * 60_000).toISOString()
          : null;

      await c.env.DB.prepare(
        `INSERT INTO login_attempts (key, attempts, first_attempt_at, locked_until)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           attempts = excluded.attempts,
           first_attempt_at = CASE WHEN ? THEN excluded.first_attempt_at ELSE login_attempts.first_attempt_at END,
           locked_until = excluded.locked_until`
      )
        .bind(rateKey, nextAttempts, now.toISOString(), lockedUntil, windowExpired ? 1 : 0)
        .run();

      await recordAudit(c.env.DB, {
        tenantId: rowTenantId,
        userId: singleCandidate ? Number(singleCandidate.id) : null,
        username,
        userRole: singleCandidate ? String(singleCandidate.role) : 'UNKNOWN',
        action: lockedUntil ? 'AUTH_LOGIN_LOCKOUT' : 'AUTH_LOGIN_FAILED',
        entity: 'auth',
        entityId: username,
        newValue: { attempts: nextAttempts, locked: Boolean(lockedUntil) },
        ip,
        userAgent: ua,
      });

      if (lockedUntil) {
        await notifyManagersInApp(
          c.env.DB,
          {
            eventType: 'AUTH_LOCKOUT',
            priority: 'HIGH',
            title: `Login locked for "${username}"`,
            body: `Account "${username}" was temporarily locked after ${MAX_LOGIN_ATTEMPTS} failed sign-in attempts from ${ip}.`,
          },
          { env: c.env, tenantId: rowTenantId }
        );
        await reportSecurityIncident(
          c.env.DB,
          {
            tenantId: rowTenantId,
            category: 'AUTH_BRUTE_FORCE',
            title: `Repeated failed logins on "${username}"`,
            body: `Account "${username}" hit ${MAX_LOGIN_ATTEMPTS} failed login attempts from ${ip} and is locked for ${LOCKOUT_MINUTES} minutes.`,
            ip,
            userAgent: ua,
            path: c.req.path,
            method: 'POST',
            details: { username, attempts: nextAttempts },
          },
          { env: c.env }
        );

        return c.json(
          {
            error: `Too many wrong PIN attempts. Sign-in is locked for ${LOCKOUT_MINUTES} minutes. Ask an Administrator if you forgot your PIN.`,
          },
          429
        );
      }

      return c.json(
        { error: 'Username or PIN is incorrect. Check your spelling and try again.' },
        401
      );
    }

    const activeMatches = pinMatchedRows.filter(
      (r) => Number(r.active) === 1 && Number(r.tenant_active) === 1
    );

    if (activeMatches.length === 0) {
      return c.json(
        { error: 'This account has been disabled. Contact your Administrator.' },
        403
      );
    }

    if (activeMatches.length > 1) {
      return c.json(
        {
          error:
            'Multiple company accounts match this username and PIN. Enter your Company Name or Company Code to continue.',
          requiresCompany: true,
        },
        409
      );
    }

    const userRow = activeMatches[0];

    // Clear failed attempts on success
    await c.env.DB.prepare('DELETE FROM login_attempts WHERE key = ?').bind(rateKey).run();

    const user = mapUserRow(userRow);
    const token = await signSession(
      { id: user.id, tenant_id: user.tenant_id, username: user.username, role: user.role },
      getSessionSecret(c.env)
    );

    setCookie(c, SESSION_COOKIE, token, {
      ...getSessionCookieOptions(c),
      maxAge: 60 * 60 * 12,
    });

    await recordAudit(c.env.DB, {
      tenantId: user.tenant_id,
      userId: user.id,
      username: user.username,
      userRole: user.role,
      action: 'AUTH_LOGIN_SUCCESS',
      entity: 'users',
      entityId: user.id,
      ip,
      userAgent: ua,
    });

    return c.json({ user, sessionToken: token });
  });

  app.post('/auth/logout', async (c) => {
    const token = getRequestSessionToken(c);
    const payload = await verifySession(token, getSessionSecret(c.env));
    deleteCookie(c, SESSION_COOKIE, getSessionCookieOptions(c));

    if (payload) {
      await recordAudit(c.env.DB, {
        tenantId: payload.tid ?? 1,
        userId: payload.uid,
        username: payload.username,
        userRole: payload.role,
        action: 'AUTH_LOGOUT',
        entity: 'users',
        entityId: payload.uid,
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });
    }

    return c.json({ ok: true });
  });

  app.get('/auth/session', async (c) => {
    const token = getRequestSessionToken(c);
    const payload = await verifySession(token, getSessionSecret(c.env));
    if (!payload) {
      return c.json({ authenticated: false, user: null });
    }
    const row = await c.env.DB.prepare(
      `SELECT u.id, u.tenant_id, u.username, u.full_name, u.role, u.branch, u.active, u.must_change_pin, u.driver_id, u.created_at,
              t.active AS tenant_active
       FROM users u
       JOIN tenants t ON t.id = u.tenant_id
       WHERE u.id = ?`
    )
      .bind(payload.uid)
      .first<Record<string, unknown>>();

    if (
      !row ||
      Number(row.active) !== 1 ||
      Number(row.tenant_active) !== 1 ||
      (payload.tid !== undefined && Number(row.tenant_id) !== payload.tid)
    ) {
      deleteCookie(c, SESSION_COOKIE, getSessionCookieOptions(c));
      return c.json({ authenticated: false, user: null });
    }

    return c.json({ authenticated: true, user: mapUserRow(row) });
  });

  app.get('/auth/me', requireAuth, async (c) => {
    const user = c.get('user')!;
    return c.json({ user });
  });

  app.post('/auth/change-pin', requireAuth, async (c) => {
    const user = c.get('user')!;
    let body: { currentPin?: string; newPin?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request format.' }, 400);
    }

    const currentPin = String(body.currentPin ?? '');
    const newPin = String(body.newPin ?? '').trim();

    if (!currentPin || !newPin) {
      return c.json({ error: 'Enter both your current PIN and your new PIN.' }, 400);
    }
    if (newPin.length < 4 || newPin.length > 64) {
      return c.json({ error: 'Your new PIN or password must be at least 4 characters long.' }, 400);
    }
    if (newPin === currentPin) {
      return c.json({ error: 'Choose a new PIN that is different from your current one.' }, 400);
    }

    const row = await c.env.DB.prepare('SELECT pin_hash FROM users WHERE id = ? AND tenant_id = ?')
      .bind(user.id, user.tenant_id)
      .first<{ pin_hash: string }>();

    if (!row || !(await verifyPin(currentPin, row.pin_hash))) {
      return c.json({ error: 'Your current PIN is not correct.' }, 400);
    }

    const nextHash = await hashPin(newPin);
    await c.env.DB.prepare(
      'UPDATE users SET pin_hash = ?, must_change_pin = 0, temp_pin_enc = NULL WHERE id = ? AND tenant_id = ?'
    )
      .bind(nextHash, user.id, user.tenant_id)
      .run();

    await recordAudit(c.env.DB, {
      tenantId: user.tenant_id,
      userId: user.id,
      username: user.username,
      userRole: user.role,
      action: 'AUTH_CHANGE_PIN',
      entity: 'users',
      entityId: user.id,
      newValue: { must_change_pin: false, temp_pin_cleared: true },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    const updatedRow = await c.env.DB.prepare(
      'SELECT id, tenant_id, username, full_name, role, branch, active, must_change_pin, driver_id, created_at FROM users WHERE id = ? AND tenant_id = ?'
    )
      .bind(user.id, user.tenant_id)
      .first<Record<string, unknown>>();

    const updatedUser = mapUserRow(updatedRow!);
    const refreshedToken = await signSession(
      { id: updatedUser.id, tenant_id: updatedUser.tenant_id, username: updatedUser.username, role: updatedUser.role },
      getSessionSecret(c.env)
    );
    setCookie(c, SESSION_COOKIE, refreshedToken, {
      ...getSessionCookieOptions(c),
      maxAge: 60 * 60 * 12,
    });

    return c.json({ user: updatedUser, sessionToken: refreshedToken });
  });

  // ---------------- SETTINGS ----------------
  app.get('/settings', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const settings = await getAllSettings(c.env.DB, actor.tenant_id);
    return c.json({ settings });
  });

  app.put('/settings', requireAuth, requirePinChanged(), requireRole(['ADMIN']), async (c) => {
    const user = c.get('user')!;
    let body: Partial<AppSettings>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid settings payload.' }, 400);
    }

    const oldSettings = await getAllSettings(c.env.DB, user.tenant_id);
    const allowedKeys = Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[];
    const numericPositiveKeys: (keyof AppSettings)[] = [
      'economy_tank_litres',
      'economy_km_per_litre',
      'heavy_tank_litres',
      'heavy_km_per_litre',
      'fuel_mismatch_threshold_pct',
      'overdue_hire_hours',
    ];

    const updates: Partial<AppSettings> = {};
    for (const key of allowedKeys) {
      if (body[key] === undefined) continue;
      const val = String(body[key]).trim();
      if (key === 'company_logo') {
        if (val !== '') {
          if (!/^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(val)) {
            return c.json({ error: 'Company logo must be a valid PNG, JPG, or WEBP image.' }, 400);
          }
          if (val.length > 600_000) {
            return c.json({ error: 'Company logo is too large. Upload an image under 450 KB.' }, 400);
          }
        }
        updates[key] = val;
        continue;
      }
      if (!val) {
        return c.json({ error: `Setting "${key}" cannot be empty.` }, 400);
      }
      if (numericPositiveKeys.includes(key)) {
        const num = Number(val);
        if (!Number.isFinite(num) || num <= 0) {
          return c.json({ error: `Setting "${key}" must be a positive number.` }, 400);
        }
        if (key === 'fuel_mismatch_threshold_pct' && num > 100) {
          return c.json({ error: 'Fuel mismatch threshold cannot exceed 100%.' }, 400);
        }
      }
      updates[key] = val;
    }

    await ensureSettingsCompositePrimaryKey(c.env.DB);

    for (const [key, value] of Object.entries(updates)) {
      await c.env.DB.prepare(
        `INSERT INTO settings (tenant_id, key, value) VALUES (?, ?, ?)
         ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value`
      )
        .bind(user.tenant_id, key, value)
        .run();
    }

    if (updates.company_name !== undefined || updates.company_logo !== undefined) {
      const nextName = updates.company_name ?? oldSettings.company_name;
      const nextLogo = updates.company_logo ?? oldSettings.company_logo ?? '';
      await c.env.DB.prepare(
        `UPDATE tenants SET name = ?, logo_data_url = ? WHERE id = ?`
      )
        .bind(nextName, nextLogo, user.tenant_id)
        .run();
    }

    const newSettings = await getAllSettings(c.env.DB, user.tenant_id);

    await recordAudit(c.env.DB, {
      tenantId: user.tenant_id,
      userId: user.id,
      username: user.username,
      userRole: user.role,
      action: 'SETTINGS_UPDATED',
      entity: 'settings',
      entityId: `tenant:${user.tenant_id}`,
      oldValue: {
        ...oldSettings,
        company_logo: oldSettings.company_logo ? '[image]' : '',
      },
      newValue: {
        ...newSettings,
        company_logo: newSettings.company_logo ? '[image]' : '',
      },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    return c.json({ settings: newSettings, syncedAt: new Date().toISOString() });
  });

  // ---------------- USERS (ADMIN, SUPERVISOR, FLEET MANAGER) ----------------
  app.get('/users', requireAuth, requirePinChanged(), requireRole(['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER']), async (c) => {
    const actor = c.get('user')!;
    const q = (c.req.query('q') || '').trim().toLowerCase();
    const page = Math.max(1, Number(c.req.query('page') || 1));
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') || 25)));
    const offset = (page - 1) * limit;

    const clauses = ['tenant_id = ?'];
    const params: unknown[] = [actor.tenant_id];
    if (q) {
      clauses.push('(LOWER(username) LIKE ? OR LOWER(full_name) LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
    const whereSql = `WHERE ${clauses.join(' AND ')}`;

    const countRow = await c.env.DB.prepare(`SELECT COUNT(*) as total FROM users ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>();

    const { results } = await c.env.DB.prepare(
      `SELECT id, tenant_id, username, full_name, role, branch, active, must_change_pin, driver_id, created_at
       FROM users ${whereSql}
       ORDER BY active DESC, full_name ASC
       LIMIT ? OFFSET ?`
    )
      .bind(...params, limit, offset)
      .all<Record<string, unknown>>();

    return c.json({
      items: results.map(mapUserRow),
      total: countRow?.total ?? 0,
      page,
      limit,
    });
  });

  app.post('/users', requireAuth, requirePinChanged(), requireRole(['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER']), async (c) => {
    const actor = c.get('user')!;
    let body: { username?: string; full_name?: string; role?: Role; branch?: string; pin?: string; driver_id?: number | null };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request body.' }, 400);
    }

    const username = (body.username || '').trim().toLowerCase();
    const fullName = (body.full_name || '').trim();
    const role = body.role;
    const branch = (body.branch || '').trim();
    const pin = String(body.pin || '').trim();
    const driverId =
      body.driver_id !== undefined && body.driver_id !== null && Number(body.driver_id) > 0
        ? Number(body.driver_id)
        : null;

    if (!username || !/^[a-z0-9._-]{3,32}$/.test(username)) {
      return c.json(
        { error: 'Username must be 3–32 characters using only letters, numbers, dots, underscores, or hyphens.' },
        400
      );
    }
    if (!fullName || fullName.length < 2) {
      return c.json({ error: 'Enter the staff member’s full name.' }, 400);
    }
    if (!role || !ROLES.includes(role)) {
      return c.json(
        { error: 'Choose a valid role: Driver, Supervisor, Fleet Manager / Supervisor, or Admin.' },
        400
      );
    }
    if (!pin || pin.length < 4) {
      return c.json({ error: 'Set an initial PIN or password of at least 4 characters.' }, 400);
    }

    if (driverId !== null) {
      const driverRow = await c.env.DB.prepare(
        'SELECT id, user_id, full_name FROM drivers WHERE id = ? AND tenant_id = ?'
      )
        .bind(driverId, actor.tenant_id)
        .first<{ id: number; user_id: number | null; full_name: string }>();
      if (!driverRow) {
        return c.json({ error: 'Linked driver record not found in directory.' }, 404);
      }
      if (driverRow.user_id) {
        return c.json({ error: `Driver "${driverRow.full_name}" already has a login account.` }, 409);
      }
    }

    const existing = await c.env.DB.prepare(
      'SELECT id FROM users WHERE tenant_id = ? AND LOWER(username) = LOWER(?)'
    )
      .bind(actor.tenant_id, username)
      .first<{ id: number }>();
    if (existing) {
      return c.json({ error: `Username "${username}" is already taken in your company.` }, 409);
    }

    const pinHash = await hashPin(pin);
    const tempPinEnc = await encryptTempSecret(pin, getSessionSecret(c.env));
    const insertUser = async () =>
      c.env.DB.prepare(
        `INSERT INTO users (tenant_id, username, full_name, role, branch, pin_hash, active, must_change_pin, driver_id, temp_pin_enc)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
      )
        .bind(actor.tenant_id, username, fullName, role, branch, pinHash, driverId, tempPinEnc)
        .run();

    let res;
    try {
      res = await insertUser();
    } catch (insertErr) {
      const msg = insertErr instanceof Error ? insertErr.message : String(insertErr);
      if (/unique constraint failed/i.test(msg)) {
        return c.json({ error: `Username "${username}" is already taken in your company.` }, 409);
      }
      if (/check constraint/i.test(msg)) {
        const migrated = await ensureUsersRoleConstraintAllowsFleetManager(c.env.DB);
        if (migrated) {
          res = await insertUser();
        } else {
          throw insertErr;
        }
      } else {
        throw insertErr;
      }
    }

    const newId = res.meta.last_row_id;

    if (driverId !== null) {
      await c.env.DB.prepare('UPDATE drivers SET user_id = ? WHERE id = ? AND tenant_id = ?')
        .bind(newId, driverId, actor.tenant_id)
        .run();
    }

    // Auto-create default IN_APP notification recipient for Supervisors, Fleet Managers, and Admins
    if (role === 'SUPERVISOR' || role === 'FLEET_MANAGER' || role === 'ADMIN') {
      try {
        const hasInApp = await c.env.DB.prepare(
          `SELECT id FROM notification_recipients WHERE tenant_id = ? AND user_id = ? AND channel = 'IN_APP'`
        )
          .bind(actor.tenant_id, newId)
          .first<{ id: number }>();
        if (!hasInApp) {
          await c.env.DB.prepare(
            `INSERT INTO notification_recipients (tenant_id, user_id, channel, destination, active)
             VALUES (?, ?, 'IN_APP', '', 1)`
          )
            .bind(actor.tenant_id, newId)
            .run();
        }
      } catch (recErr) {
        console.warn('Could not auto-create IN_APP notification recipient:', recErr);
      }
    }

    const createdRow = await c.env.DB.prepare(
      'SELECT id, tenant_id, username, full_name, role, branch, active, must_change_pin, driver_id, created_at FROM users WHERE id = ? AND tenant_id = ?'
    )
      .bind(newId, actor.tenant_id)
      .first<Record<string, unknown>>();

    const created = mapUserRow(createdRow!);

    await recordAudit(c.env.DB, {
      tenantId: actor.tenant_id,
      userId: actor.id,
      username: actor.username,
      userRole: actor.role,
      action: 'USER_CREATED',
      entity: 'users',
      entityId: newId,
      newValue: {
        username: created.username,
        full_name: created.full_name,
        role: created.role,
        branch: created.branch ?? '',
        driver_id: driverId,
      },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    return c.json({ user: created }, 201);
  });

  app.patch('/users/:id', requireAuth, requirePinChanged(), requireRole(['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER']), async (c) => {
    const actor = c.get('user')!;
    const targetId = Number(c.req.param('id'));
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return c.json({ error: 'Invalid user ID.' }, 400);
    }

    const existingRow = await c.env.DB.prepare(
      'SELECT id, tenant_id, username, full_name, role, branch, active, must_change_pin, driver_id, created_at FROM users WHERE id = ? AND tenant_id = ?'
    )
      .bind(targetId, actor.tenant_id)
      .first<Record<string, unknown>>();

    if (!existingRow) {
      return c.json({ error: 'User account not found.' }, 404);
    }

    const oldUser = mapUserRow(existingRow);

    let body: { full_name?: string; role?: Role; branch?: string; active?: boolean; resetPin?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request body.' }, 400);
    }

    const nextFullName = body.full_name !== undefined ? body.full_name.trim() : oldUser.full_name;
    const nextRole = body.role !== undefined ? body.role : oldUser.role;
    const nextBranch = body.branch !== undefined ? body.branch.trim() : (oldUser.branch ?? '');
    const nextActive = body.active !== undefined ? Boolean(body.active) : oldUser.active;

    if (!nextFullName || nextFullName.length < 2) {
      return c.json({ error: 'Full name must be at least 2 characters.' }, 400);
    }
    if (!ROLES.includes(nextRole)) {
      return c.json({ error: 'Invalid role selected.' }, 400);
    }

    // Prevent removing the last active Admin in this tenant
    if (oldUser.role === 'ADMIN' && (nextRole !== 'ADMIN' || !nextActive)) {
      const adminCountRow = await c.env.DB.prepare(
        `SELECT COUNT(*) as cnt FROM users WHERE tenant_id = ? AND role = 'ADMIN' AND active = 1 AND id != ?`
      )
        .bind(actor.tenant_id, targetId)
        .first<{ cnt: number }>();

      if ((adminCountRow?.cnt ?? 0) === 0) {
        return c.json(
          { error: 'You cannot disable or demote the last active Administrator.' },
          400
        );
      }
    }

    const runUpdate = async () => {
      if (body.resetPin !== undefined) {
        const resetPin = String(body.resetPin).trim();
        if (resetPin.length < 4) {
          return { invalidPin: true as const };
        }
        const newHash = await hashPin(resetPin);
        const tempPinEnc = await encryptTempSecret(resetPin, getSessionSecret(c.env));
        await c.env.DB.prepare(
          `UPDATE users SET full_name = ?, role = ?, branch = ?, active = ?, pin_hash = ?, must_change_pin = 1, temp_pin_enc = ? WHERE id = ? AND tenant_id = ?`
        )
          .bind(nextFullName, nextRole, nextBranch, nextActive ? 1 : 0, newHash, tempPinEnc, targetId, actor.tenant_id)
          .run();
      } else {
        await c.env.DB.prepare(`UPDATE users SET full_name = ?, role = ?, branch = ?, active = ? WHERE id = ? AND tenant_id = ?`)
          .bind(nextFullName, nextRole, nextBranch, nextActive ? 1 : 0, targetId, actor.tenant_id)
          .run();
      }
      return { invalidPin: false as const };
    };

    try {
      const updateOutcome = await runUpdate();
      if (updateOutcome.invalidPin) {
        return c.json({ error: 'Reset PIN must be at least 4 characters.' }, 400);
      }
    } catch (updateErr) {
      const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
      if (/check constraint/i.test(msg)) {
        const migrated = await ensureUsersRoleConstraintAllowsFleetManager(c.env.DB);
        if (migrated) {
          const retryOutcome = await runUpdate();
          if (retryOutcome.invalidPin) {
            return c.json({ error: 'Reset PIN must be at least 4 characters.' }, 400);
          }
        } else {
          throw updateErr;
        }
      } else {
        throw updateErr;
      }
    }

    if (
      nextActive &&
      (nextRole === 'SUPERVISOR' || nextRole === 'FLEET_MANAGER' || nextRole === 'ADMIN')
    ) {
      try {
        const hasInApp = await c.env.DB.prepare(
          `SELECT id FROM notification_recipients WHERE tenant_id = ? AND user_id = ? AND channel = 'IN_APP'`
        )
          .bind(actor.tenant_id, targetId)
          .first<{ id: number }>();
        if (!hasInApp) {
          await c.env.DB.prepare(
            `INSERT INTO notification_recipients (tenant_id, user_id, channel, destination, active)
             VALUES (?, ?, 'IN_APP', '', 1)`
          )
            .bind(actor.tenant_id, targetId)
            .run();
        }
      } catch (recErr) {
        console.warn('Could not ensure IN_APP notification recipient:', recErr);
      }
    }

    const updatedRow = await c.env.DB.prepare(
      'SELECT id, tenant_id, username, full_name, role, branch, active, must_change_pin, driver_id, created_at FROM users WHERE id = ? AND tenant_id = ?'
    )
      .bind(targetId, actor.tenant_id)
      .first<Record<string, unknown>>();
    const updatedUser = mapUserRow(updatedRow!);

    await recordAudit(c.env.DB, {
      tenantId: actor.tenant_id,
      userId: actor.id,
      username: actor.username,
      userRole: actor.role,
      action: body.resetPin ? 'USER_PIN_RESET' : 'USER_UPDATED',
      entity: 'users',
      entityId: targetId,
      oldValue: { full_name: oldUser.full_name, role: oldUser.role, branch: oldUser.branch ?? '', active: oldUser.active },
      newValue: {
        full_name: updatedUser.full_name,
        role: updatedUser.role,
        branch: updatedUser.branch ?? '',
        active: updatedUser.active,
        pin_reset: Boolean(body.resetPin),
      },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    return c.json({ user: updatedUser });
  });

  app.delete(
    '/users/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN', 'SUPERVISOR', 'FLEET_MANAGER']),
    async (c) => {
      const actor = c.get('user')!;
      const targetId = Number(c.req.param('id'));
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return c.json({ error: 'Invalid user ID.' }, 400);
      }
      if (actor.id === targetId) {
        return c.json({ error: 'You cannot delete your own signed-in account.' }, 400);
      }

      const existingRow = await c.env.DB.prepare(
        'SELECT id, tenant_id, username, full_name, role, branch, active, must_change_pin, driver_id, created_at FROM users WHERE id = ? AND tenant_id = ?'
      )
        .bind(targetId, actor.tenant_id)
        .first<Record<string, unknown>>();
      if (!existingRow) {
        return c.json({ error: 'User account not found.' }, 404);
      }
      const oldUser = mapUserRow(existingRow);

      if (oldUser.role === 'ADMIN' && oldUser.active) {
        const adminCountRow = await c.env.DB.prepare(
          `SELECT COUNT(*) as cnt FROM users WHERE tenant_id = ? AND role = 'ADMIN' AND active = 1 AND id != ?`
        )
          .bind(actor.tenant_id, targetId)
          .first<{ cnt: number }>();
        if ((adminCountRow?.cnt ?? 0) === 0) {
          return c.json({ error: 'You cannot delete the last active Administrator.' }, 400);
        }
      }

      const historyCounts = await Promise.all([
        c.env.DB.prepare(
          `SELECT COUNT(*) as cnt FROM trip_out WHERE recorded_by = ? AND tenant_id = ?`
        )
          .bind(targetId, actor.tenant_id)
          .first<{ cnt: number }>(),
        c.env.DB.prepare(
          `SELECT COUNT(*) as cnt FROM trip_in WHERE recorded_by = ? AND tenant_id = ?`
        )
          .bind(targetId, actor.tenant_id)
          .first<{ cnt: number }>(),
        c.env.DB.prepare('SELECT COUNT(*) as cnt FROM corrections WHERE corrected_by = ? AND tenant_id = ?')
          .bind(targetId, actor.tenant_id)
          .first<{ cnt: number }>(),
        c.env.DB.prepare('SELECT COUNT(*) as cnt FROM checklists WHERE created_by = ? AND tenant_id = ?')
          .bind(targetId, actor.tenant_id)
          .first<{ cnt: number }>(),
        c.env.DB.prepare('SELECT COUNT(*) as cnt FROM subhire_receipts WHERE created_by = ? AND tenant_id = ?')
          .bind(targetId, actor.tenant_id)
          .first<{ cnt: number }>(),
      ]);

      const totalImmutableRefs = historyCounts.reduce((acc, r) => acc + Number(r?.cnt ?? 0), 0);
      if (totalImmutableRefs > 0) {
        return c.json(
          {
            error: `Cannot permanently delete ${oldUser.full_name} (${oldUser.username}) because they have recorded trips, checklists, subhires, or corrections. Disable their account instead.`,
          },
          409
        );
      }

      await c.env.DB.prepare('UPDATE audit_log SET user_id = NULL WHERE user_id = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE drivers SET user_id = NULL WHERE user_id = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE drivers SET created_by = NULL WHERE created_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE checklists SET returned_by = NULL WHERE returned_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE checklists SET deleted_by = NULL WHERE deleted_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare(
        'UPDATE vehicle_maintenance_logs SET created_by = NULL WHERE created_by = ? AND tenant_id = ?'
      )
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE garage_visits SET requested_by = NULL WHERE requested_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE garage_visits SET approved_by = NULL WHERE approved_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare(
        'UPDATE parts_purchase_requests SET requested_by = NULL WHERE requested_by = ? AND tenant_id = ?'
      )
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare(
        'UPDATE parts_purchase_requests SET authorized_by = NULL WHERE authorized_by = ? AND tenant_id = ?'
      )
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE external_garages SET created_by = NULL WHERE created_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE parts_inventory SET created_by = NULL WHERE created_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE vehicle_parts_tracking SET created_by = NULL WHERE created_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('UPDATE subhire_receipts SET released_by = NULL WHERE released_by = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('DELETE FROM notification_recipients WHERE user_id = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('DELETE FROM notifications WHERE recipient_user_id = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();
      await c.env.DB.prepare('DELETE FROM users WHERE id = ? AND tenant_id = ?')
        .bind(targetId, actor.tenant_id)
        .run();

      await recordAudit(c.env.DB, {
        tenantId: actor.tenant_id,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'USER_DELETED',
        entity: 'users',
        entityId: targetId,
        oldValue: {
          username: oldUser.username,
          full_name: oldUser.full_name,
          role: oldUser.role,
          active: oldUser.active,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ ok: true, deleted_id: targetId, username: oldUser.username });
    }
  );

  // ---------------- AUDIT LOG (SUPERVISOR / ADMIN, READ-ONLY) ----------------
  app.get(
    '/audit-log',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const q = (c.req.query('q') || '').trim().toLowerCase();
      const action = (c.req.query('action') || '').trim();
      const entity = (c.req.query('entity') || '').trim();
      const page = Math.max(1, Number(c.req.query('page') || 1));
      const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') || 25)));
      const offset = (page - 1) * limit;

      const clauses: string[] = ['tenant_id = ?'];
      const params: unknown[] = [actor.tenant_id];

      if (q) {
        clauses.push(
          '(LOWER(username) LIKE ? OR LOWER(action) LIKE ? OR LOWER(entity) LIKE ? OR LOWER(entity_id) LIKE ? OR LOWER(COALESCE(new_json, "")) LIKE ?)'
        );
        const like = `%${q}%`;
        params.push(like, like, like, like, like);
      }
      if (action) {
        clauses.push('action = ?');
        params.push(action);
      }
      if (entity) {
        clauses.push('entity = ?');
        params.push(entity);
      }

      const whereSql = `WHERE ${clauses.join(' AND ')}`;

      const countRow = await c.env.DB.prepare(`SELECT COUNT(*) as total FROM audit_log ${whereSql}`)
        .bind(...params)
        .first<{ total: number }>();

      const { results } = await c.env.DB.prepare(
        `SELECT id, ts, user_id, username, user_role, action, entity, entity_id, old_json, new_json, ip, user_agent, prev_hash, hash
         FROM audit_log ${whereSql}
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      )
        .bind(...params, limit, offset)
        .all<AuditLogEntry>();

      return c.json({
        items: results,
        total: countRow?.total ?? 0,
        page,
        limit,
      });
    }
  );

  app.post(
    '/audit-log/verify',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const result = await verifyAuditChain(c.env.DB, actor.tenant_id);

      await recordAudit(c.env.DB, {
        tenantId: actor.tenant_id,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'AUDIT_CHAIN_VERIFIED',
        entity: 'audit_log',
        entityId: 'chain',
        newValue: result,
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      if (!result.ok) {
        await reportSecurityIncident(
          c.env.DB,
          {
            tenantId: actor.tenant_id,
            category: 'AUDIT_TAMPER',
            title: 'Audit trail integrity warning',
            body: result.reason || 'Audit chain verification failed.',
            actor,
            ip: getClientIp(c),
            userAgent: getUserAgent(c),
            path: c.req.path,
            method: 'POST',
            details: { brokenRowId: result.brokenRowId ?? null },
          },
          { env: c.env }
        );
      }

      return c.json({ result });
    }
  );

  registerDirectoryRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
    getSessionSecret,
  });

  registerTripRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerDashboardRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerNotificationRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerReportRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerMaintenanceRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerChecklistRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerSubhireRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerNightLogRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerOccurrenceBookRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  registerAnnouncementRoutes(app, {
    requireAuth,
    requirePinChanged,
    requireRole,
    getClientIp,
    getUserAgent,
  });

  return app;
}
