import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { ExecutionContext } from 'hono';
import worker from '../src/index';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { checkAndNotifyShiftReminders } from '../src/server/notifications';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv, D1DatabaseLike } from '../src/server/types';
import type { NotificationRecord, OccurrenceBookEntry, OccurrenceBookShift } from '../src/shared/types';

const dummyCtx: ExecutionContext = {
  waitUntil(_promise: Promise<unknown>) {},
  passThroughOnException() {},
  props: {},
};

function createTestEnv(): { db: LocalD1Adapter; env: AppEnv } {
  resetSeedCacheForTests();
  const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'schema.sql'), 'utf-8');
  const db = new LocalD1Adapter(':memory:', schemaSql);
  const env: AppEnv = {
    DB: db,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    INITIAL_ADMIN_USERNAME: 'admin',
    INITIAL_ADMIN_PIN: '1234',
    INITIAL_ADMIN_NAME: 'Tenant One Admin',
    ALLOW_PREVIEW_SIGNUP: 'true',
  };
  return { db, env };
}

async function loginAndChangePin(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  username: string,
  pin: string,
  newPin: string
): Promise<string> {
  const loginRes = await app.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, pin }),
    }),
    env
  );
  assert.equal(loginRes.status, 200);
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  const body = (await loginRes.json()) as { user: { must_change_pin: boolean } };
  if (body.user.must_change_pin) {
    const chRes = await app.fetch(
      new Request('http://localhost/api/auth/change-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ currentPin: pin, newPin }),
      }),
      env
    );
    assert.equal(chRes.status, 200);
  }
  return cookie;
}

async function signupTenant(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  payload: { company_name: string; full_name: string; username: string; pin: string }
): Promise<{ cookie: string; tenantId: number; userId: number }> {
  const res = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    env
  );
  assert.equal(res.status, 201);
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  const data = (await res.json()) as { user: { id: number; tenant_id: number } };
  return { cookie, tenantId: data.user.tenant_id, userId: data.user.id };
}

test('Concurrent cold-start requests share seed lock and stamp fast-path schema version', async () => {
  resetSeedCacheForTests();
  const db = new LocalD1Adapter(':memory:');
  const env: AppEnv = {
    DB: db,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    ALLOW_PREVIEW_SIGNUP: 'true',
  };

  // Simulate concurrent initial page-load API calls arriving simultaneously before cold seed finishes
  const [healthRes, brandingRes, sessionRes, previewRes] = await Promise.all([
    worker.fetch(new Request('https://fleet-secure.workers.dev/api/health'), env, dummyCtx),
    worker.fetch(new Request('https://fleet-secure.workers.dev/api/public/branding'), env, dummyCtx),
    worker.fetch(new Request('https://fleet-secure.workers.dev/api/auth/session'), env, dummyCtx),
    worker.fetch(new Request('https://fleet-secure.workers.dev/api/auth/preview-status'), env, dummyCtx),
  ]);

  assert.equal(healthRes.status, 200);
  assert.equal(brandingRes.status, 200);
  assert.equal(sessionRes.status, 200);
  assert.equal(previewRes.status, 200);

  const verRow = await db
    .prepare("SELECT value FROM settings WHERE tenant_id = 1 AND key = '__schema_version'")
    .first<{ value: string }>();
  assert.equal(verRow?.value, 'v10_ob_shifts');

  // Verify fast-path on a fresh worker isolate reset
  resetSeedCacheForTests();
  let queryCount = 0;
  const wrappedDb: D1DatabaseLike = {
    prepare(sql: string) {
      queryCount++;
      return db.prepare(sql);
    },
    exec(sql: string) {
      queryCount++;
      return db.exec(sql);
    },
    batch: db.batch ? (stmts) => {
      queryCount += stmts.length;
      return db.batch!(stmts);
    } : undefined,
  };

  await Promise.all([
    ensureInitialSeed(wrappedDb, env),
    ensureInitialSeed(wrappedDb, env),
    ensureInitialSeed(wrappedDb, env),
  ]);

  // Fast-path should only need 3 queries total (1 version check + 2 existence checks) across all 3 concurrent callers
  assert.ok(queryCount <= 4, `Expected fast-path <= 4 queries, got ${queryCount}`);
});

test('Worker fetch returns structured JSON 500 rather than crashing if D1 throws unexpectedly', async () => {
  resetSeedCacheForTests();
  const brokenDb: D1DatabaseLike = {
    prepare() {
      throw new Error('Simulated D1 temporary RPC outage');
    },
    async exec() {
      throw new Error('Simulated D1 temporary RPC outage');
    },
  };
  const env: AppEnv = {
    DB: brokenDb,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
  };

  const res = await worker.fetch(new Request('https://fleet-secure.workers.dev/api/health'), env, dummyCtx);
  assert.equal(res.status, 500);
  const body = (await res.json()) as { error: string };
  assert.ok(body.error.includes('Server error'));
});

test('Pre-v10 DB without occurrence_book_shifts upgrades cleanly and enforces cross-tenant trigger on shift_id', async () => {
  resetSeedCacheForTests();
  const db = new LocalD1Adapter(':memory:');
  const env: AppEnv = {
    DB: db,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
  };

  // Bootstrap first, then simulate pre-v10 state (drop shift table & column & triggers)
  await ensureInitialSeed(db, env);
  await db.exec('DROP TABLE IF EXISTS occurrence_book_entries');
  await db.exec('DROP TABLE IF EXISTS occurrence_book_shifts');
  await db.exec("DELETE FROM settings WHERE key = '__schema_version'");
  await db.exec(`
    CREATE TABLE occurrence_book_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id) CHECK (tenant_id >= 1),
      entry_number INTEGER NOT NULL CHECK (entry_number >= 1),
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
      UNIQUE(tenant_id, entry_number)
    )
  `);

  resetSeedCacheForTests();
  await ensureInitialSeed(db, env);

  const obCols = await db.prepare('PRAGMA table_info(occurrence_book_entries)').all<{ name: string }>();
  assert.ok(obCols.results.some((c) => c.name === 'shift_id'));

  const shiftTable = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'occurrence_book_shifts'")
    .first<{ name: string }>();
  assert.equal(shiftTable?.name, 'occurrence_book_shifts');

  // Seed tenant 2 & try cross-tenant OB entry -> shift link; trigger must abort
  await db
    .prepare("INSERT INTO tenants (id, slug, name, logo_data_url, active) VALUES (2, 'other-co', 'Other Co', '', 1)")
    .run();
  const s1 = await db
    .prepare(
      `INSERT INTO occurrence_book_shifts (tenant_id, shift_type, start_at, end_at, officer_user_id, officer_name, signature, status)
       VALUES (1, 'DAY', '2026-12-25T06:00:00Z', '2026-12-25T18:00:00Z', 1, 'Admin', 'Admin Sig', 'ACTIVE')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO users (id, tenant_id, username, full_name, role, pin_hash, active, must_change_pin)
       VALUES (99, 2, 't2admin', 'T2 Admin', 'ADMIN', 'x', 1, 0)`
    )
    .run();

  await assert.rejects(
    db
      .prepare(
        `INSERT INTO occurrence_book_entries (
           tenant_id, entry_number, shift_id, occurred_date, occurred_at, report_text, reported_by_user_id, reported_by_name
         ) VALUES (2, 1, ?, '2026-12-25', '2026-12-25T08:00:00Z', 'Cross tenant test', 99, 'T2 Admin')`
      )
      .bind(s1.meta.last_row_id)
      .run(),
    /Cross-tenant shift reference forbidden/
  );
});

test('Occurrence Book Shifts: start/end shift, link entries, letterhead export, and strict tenant isolation', async () => {
  const { env } = createTestEnv();
  const app = createApp();
  const t1AdminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  // Brand Tenant 1 for letterhead export verification
  const brandRes = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: t1AdminCookie },
      body: JSON.stringify({
        company_name: 'Kudu Executive Security',
        company_address: '42 Samora Machel Ave, Harare',
        contact_numbers: '+263 242 555 010',
      }),
    }),
    env
  );
  assert.equal(brandRes.status, 200);

  // Create a Security Supervisor in Tenant 1
  const supCreate = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t1AdminCookie },
      body: JSON.stringify({
        username: 'sec.officer',
        full_name: 'Tinashe Moyo',
        role: 'SUPERVISOR',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(supCreate.status, 201);
  const supCookie = await loginAndChangePin(app, env, 'sec.officer', '4321', '8888');

  // Driver role must be forbidden from OB shifts
  const drvCreate = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t1AdminCookie },
      body: JSON.stringify({
        username: 'drv.one',
        full_name: 'Driver One',
        role: 'DRIVER',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(drvCreate.status, 201);
  const drvCookie = await loginAndChangePin(app, env, 'drv.one', '4321', '7777');

  const drvForbidden = await app.fetch(
    new Request('http://localhost/api/occurrence-book/shifts', {
      headers: { Cookie: drvCookie },
    }),
    env
  );
  assert.equal(drvForbidden.status, 403);

  // 1. Start Day shift as Supervisor
  const startRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book/shifts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({
        shift_type: 'DAY',
        signature: 'T. Moyo (Badge #14)',
      }),
    }),
    env
  );
  assert.equal(startRes.status, 201);
  const startData = (await startRes.json()) as { shift: OccurrenceBookShift };
  assert.equal(startData.shift.shift_type, 'DAY');
  assert.equal(startData.shift.status, 'ACTIVE');
  assert.equal(startData.shift.officer_name, 'Tinashe Moyo');
  const shiftId = startData.shift.id;

  // Starting a second active shift in the same tenant must fail with 400
  const dupStartRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book/shifts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t1AdminCookie },
      body: JSON.stringify({
        shift_type: 'NIGHT',
        signature: 'Admin Sign',
      }),
    }),
    env
  );
  assert.equal(dupStartRes.status, 400);

  // 2. Log OB entries during the active shift; they auto-link to active shiftId
  const obRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({
        report_text: 'Main gate perimeter checked, all floodlights operational and yard secure.',
      }),
    }),
    env
  );
  assert.equal(obRes.status, 201);
  const obData = (await obRes.json()) as { entry: OccurrenceBookEntry };
  assert.equal(obData.entry.entry_number, 1);
  assert.equal(obData.entry.shift_id, shiftId);

  // 3. End shift with closing signature & handover notes
  const endRes = await app.fetch(
    new Request(`http://localhost/api/occurrence-book/shifts/${shiftId}/end`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({
        signature: 'T. Moyo Handover Sign',
        closing_notes: 'Keys handed over to Night Shift team with zero exceptions.',
      }),
    }),
    env
  );
  assert.equal(endRes.status, 200);
  const endData = (await endRes.json()) as { shift: OccurrenceBookShift };
  assert.equal(endData.shift.status, 'ENDED');
  assert.equal(endData.shift.entries_count, 1);
  assert.equal(endData.shift.signature, 'T. Moyo Handover Sign');

  // 4. Export shift file carries company letterhead branding, signature, and entries
  const exportRes = await app.fetch(
    new Request(`http://localhost/api/occurrence-book/shifts/${shiftId}/export`, {
      headers: { Cookie: supCookie },
    }),
    env
  );
  assert.equal(exportRes.status, 200);
  const exportData = (await exportRes.json()) as {
    company: { name: string; address: string; contact_numbers: string };
    shift: OccurrenceBookShift;
    entries: OccurrenceBookEntry[];
    compiled_by: string;
  };
  assert.equal(exportData.company.name, 'Kudu Executive Security');
  assert.equal(exportData.company.address, '42 Samora Machel Ave, Harare');
  assert.equal(exportData.shift.id, shiftId);
  assert.equal(exportData.entries.length, 1);
  assert.equal(exportData.entries[0].entry_number, 1);

  // 5. Tenant 2 cannot see or export Tenant 1's shift
  const t2 = await signupTenant(app, env, {
    company_name: 'Tenant Two Motors',
    full_name: 'Tenant Two Admin',
    username: 't2admin',
    pin: '5678',
  });
  const t2List = await app.fetch(
    new Request('http://localhost/api/occurrence-book/shifts', {
      headers: { Cookie: t2.cookie },
    }),
    env
  );
  assert.equal(t2List.status, 200);
  const t2Shifts = (await t2List.json()) as { shifts: OccurrenceBookShift[] };
  assert.equal(t2Shifts.shifts.length, 0);

  const t2Export = await app.fetch(
    new Request(`http://localhost/api/occurrence-book/shifts/${shiftId}/export`, {
      headers: { Cookie: t2.cookie },
    }),
    env
  );
  assert.equal(t2Export.status, 404);
});

test('checkAndNotifyShiftReminders dispatches changeover push alerts around 06:00 and 18:00 Harare time', async () => {
  const { db, env } = createTestEnv();
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'night.sup',
        full_name: 'Night Supervisor',
        role: 'SUPERVISOR',
        pin: '4321',
      }),
    }),
    env
  );

  // 11:00 Africa/Harare = 09:00 UTC -> outside shift changeover windows
  const midday = new Date('2026-12-25T09:00:00.000Z');
  const offWindow = await checkAndNotifyShiftReminders(db, { env, tenantId: 1, now: midday });
  assert.equal(offWindow.newlyNotified, 0);

  // 06:10 Africa/Harare = 04:10 UTC -> Day Shift changeover alert
  const dayChange = new Date('2026-12-25T04:10:00.000Z');
  const dayRes = await checkAndNotifyShiftReminders(db, { env, tenantId: 1, now: dayChange });
  assert.equal(dayRes.newlyNotified, 1);

  // 18:15 Africa/Harare = 16:15 UTC -> Night Shift changeover alert
  const nightChange = new Date('2026-12-25T16:15:00.000Z');
  const nightRes = await checkAndNotifyShiftReminders(db, { env, tenantId: 1, now: nightChange });
  assert.equal(nightRes.newlyNotified, 1);

  const supCookie = await loginAndChangePin(app, env, 'night.sup', '4321', '8888');
  const notifRes = await app.fetch(
    new Request('http://localhost/api/notifications', {
      headers: { Cookie: supCookie },
    }),
    env
  );
  assert.equal(notifRes.status, 200);
  const notifBody = (await notifRes.json()) as { items: NotificationRecord[] };
  const shiftNotifs = notifBody.items.filter((n) => n.event_type === 'OB_SHIFT_REMINDER');
  assert.equal(shiftNotifs.length, 2);
  assert.ok(shiftNotifs.some((n) => n.title.includes('Day Shift (06:00 – 18:00)')));
  assert.ok(shiftNotifs.some((n) => n.title.includes('Night Shift (18:00 – 06:00)')));
});
