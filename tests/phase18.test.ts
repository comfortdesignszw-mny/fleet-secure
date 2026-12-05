import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createEmptySketch } from '../src/components/VehicleConditionSketch';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import type {
  ChecklistDetail,
  Driver,
  TripSummary,
  UserPublic,
  Vehicle,
} from '../src/shared/types';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const TENANT_SCOPED_TABLES = [
  'users',
  'drivers',
  'vehicles',
  'trips',
  'trip_out',
  'trip_in',
  'corrections',
  'audit_log',
  'settings',
  'notification_recipients',
  'notifications',
  'vehicle_maintenance_logs',
  'garage_visits',
  'parts_purchase_requests',
  'checklist_item_templates',
  'checklists',
  'checklist_items',
  'subhire_receipts',
] as const;

function createTestEnv(): { db: LocalD1Adapter; env: AppEnv } {
  resetSeedCacheForTests();
  const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'schema.sql'), 'utf-8');
  const db = new LocalD1Adapter(':memory:', schemaSql);
  const env: AppEnv = {
    DB: db,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    INITIAL_ADMIN_USERNAME: 'admin',
    INITIAL_ADMIN_PIN: '1234',
    INITIAL_ADMIN_NAME: 'Default Admin',
  };
  return { db, env };
}

function wrapStrictD1(inner: LocalD1Adapter) {
  const assertNoForbiddenPragma = (sql: string) => {
    if (/pragma\s+foreign_keys\s*=\s*off/i.test(sql)) {
      throw new Error('D1_ERROR: not authorized: PRAGMA foreign_keys = OFF');
    }
  };
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return async (sql: string) => {
          assertNoForbiddenPragma(sql);
          return target.exec(sql);
        };
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          assertNoForbiddenPragma(sql);
          return target.prepare(sql);
        };
      }
      if (prop === 'batch') {
        return async (statements: Array<{ _sql?: string }>) => {
          for (const st of statements) {
            if (typeof st?._sql === 'string') {
              assertNoForbiddenPragma(st._sql);
            }
          }
          return target.batch(statements as Parameters<LocalD1Adapter['batch']>[0]);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

async function loginAndChangePin(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  username: string,
  pin: string,
  newPin: string,
  company?: string
): Promise<string> {
  const loginRes = await app.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, pin, ...(company ? { company } : {}) }),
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
    return (chRes.headers.get('set-cookie') || '').split(';')[0] || cookie;
  }
  return cookie;
}

test('Blocker 1: All 18 tenant tables forbid NULL/default tenant_id and enforce cross-tenant DB triggers', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();

  // Verify every tenant-scoped table declares tenant_id NOT NULL with NO DEFAULT (dflt_value === null)
  for (const table of TENANT_SCOPED_TABLES) {
    const info = await db
      .prepare(`PRAGMA table_info(${table})`)
      .all<{ name: string; notnull: number; dflt_value: string | null }>();
    const col = info.results.find((c) => c.name === 'tenant_id');
    assert.ok(col, `${table} must have tenant_id column`);
    assert.equal(col.notnull, 1, `${table}.tenant_id must be NOT NULL`);
    assert.equal(col.dflt_value, null, `${table}.tenant_id must NOT have DEFAULT value`);
  }

  // Attempting to INSERT omitting tenant_id fails on users, drivers, vehicles, trips, trip_out, trip_in, checklist_items
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO users (username, full_name, role, pin_hash) VALUES ('leak.user', 'Leak User', 'DRIVER', 'hash')`
        )
        .run(),
    /NOT NULL constraint failed/i
  );
  await assert.rejects(
    () =>
      db
        .prepare(`INSERT INTO drivers (full_name, licence_number) VALUES ('Leak Driver', 'ZW-LEAK')`)
        .run(),
    /NOT NULL constraint failed/i
  );
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO vehicles (reg_number, vehicle_type, make_model) VALUES ('LEAK 1', 'Sedan', 'Toyota')`
        )
        .run(),
    /NOT NULL constraint failed/i
  );
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO trips (trip_type, vehicle_id, driver_id, status) VALUES ('ERRAND', 1, 1, 'OPEN')`
        )
        .run(),
    /NOT NULL constraint failed/i
  );
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO trip_out (trip_id, mileage_out, fuel_out, opening_checklist_by, recorded_by) VALUES (1, 100, 'Full', 'Guard', 1)`
        )
        .run(),
    /NOT NULL constraint failed/i
  );
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO trip_in (trip_id, mileage_in, fuel_in, closing_checklist_by, recorded_by) VALUES (1, 120, 'Full', 'Guard', 1)`
        )
        .run(),
    /NOT NULL constraint failed/i
  );
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO checklist_items (checklist_id, custom_label, input_type) VALUES (1, 'Item', 'tick_cross')`
        )
        .run(),
    /NOT NULL constraint failed/i
  );

  // CHECK (tenant_id >= 1) and FOREIGN KEY constraint checks
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO drivers (tenant_id, full_name, licence_number, phone) VALUES (0, 'Zero Tenant', 'ZW-0', '+263000')`
        )
        .run(),
    /CHECK constraint failed/i
  );
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO drivers (tenant_id, full_name, licence_number, phone) VALUES (99999, 'Ghost Tenant', 'ZW-9', '+263999')`
        )
        .run(),
    /FOREIGN KEY constraint failed/i
  );

  // Create Tenant 2 via signup and confirm DB triggers block cross-tenant joins/inserts
  const signupB = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Trigger Beta Fleet',
        full_name: 'Beta Owner',
        username: 'beta.trigger',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(signupB.status, 201);
  const bodyB = (await signupB.json()) as { user: UserPublic; tenant: { id: number } };
  const cookieB = (signupB.headers.get('set-cookie') || '').split(';')[0];
  const cookieA = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  const [vARes, dARes, vBRes, dBRes] = await Promise.all([
    app.fetch(
      new Request('http://localhost/api/vehicles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({
          reg_number: 'TRG A1',
          vehicle_type: 'Sedan',
          make_model: 'Corolla',
          condition: 'Good',
          last_known_mileage: 1000,
        }),
      }),
      env
    ),
    app.fetch(
      new Request('http://localhost/api/drivers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieA },
        body: JSON.stringify({ full_name: 'Driver A', licence_number: 'LIC-A1' }),
      }),
      env
    ),
    app.fetch(
      new Request('http://localhost/api/vehicles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({
          reg_number: 'TRG B1',
          vehicle_type: 'SUV',
          make_model: 'Fortuner',
          condition: 'Good',
          last_known_mileage: 2000,
        }),
      }),
      env
    ),
    app.fetch(
      new Request('http://localhost/api/drivers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({ full_name: 'Driver B', licence_number: 'LIC-B1' }),
      }),
      env
    ),
  ]);
  const [vA, dA, vB, dB] = (await Promise.all([
    vARes.json(),
    dARes.json(),
    vBRes.json(),
    dBRes.json(),
  ])) as [
    { vehicle: Vehicle },
    { driver: Driver },
    { vehicle: Vehicle },
    { driver: Driver },
  ];

  // Trigger rejects inserting a trip in Tenant 1 referencing Tenant 2 vehicle
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO trips (tenant_id, trip_type, vehicle_id, driver_id, status) VALUES (1, 'ERRAND', ?, ?, 'OPEN')`
        )
        .bind(vB.vehicle.id, dA.driver.id)
        .run(),
    /Cross-tenant vehicle reference forbidden/i
  );

  // Trigger rejects inserting a trip in Tenant 1 referencing Tenant 2 driver
  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO trips (tenant_id, trip_type, vehicle_id, driver_id, status) VALUES (1, 'ERRAND', ?, ?, 'OPEN')`
        )
        .bind(vA.vehicle.id, dB.driver.id)
        .run(),
    /Cross-tenant driver reference forbidden/i
  );

  // Create valid trip in Tenant 1, then verify trip_out/trip_in triggers reject mismatched tenant_id
  const tripARes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        vehicle_id: vA.vehicle.id,
        driver_id: dA.driver.id,
        destination: 'Bank',
        reason: 'Deposit',
        mileage_out: 1000,
        fuel_out: 'Full',
      }),
    }),
    env
  );
  assert.equal(tripARes.status, 201);
  const tripA = ((await tripARes.json()) as { trip: TripSummary }).trip;

  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO trip_in (tenant_id, trip_id, mileage_in, fuel_in, closing_checklist_by, recorded_by)
           VALUES (?, ?, 1020, 'Full', 'Guard', ?)`
        )
        .bind(bodyB.tenant.id, tripA.id, bodyB.user.id)
        .run(),
    /Cross-tenant trip reference forbidden on trip_in/i
  );

  // Create valid checklist in Tenant 1, then verify checklist_items trigger rejects mismatched tenant_id
  const chkARes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        vehicle_id: vA.vehicle.id,
        hirer_type: 'renter',
        hirer_name: 'Client A',
        cell: '+263771111111',
        days: 1,
        mileage_out: 1000,
        fuel_type: 'petrol',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('sedan'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Client A', id_number: '63-1', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Admin', id_number: '63-2', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: [
          {
            custom_label: 'Jack',
            input_type: 'tick_cross',
            options: [],
            sort_order: 1,
            value_out: { choice: 'tick' },
          },
        ],
      }),
    }),
    env
  );
  assert.equal(chkARes.status, 201);
  const chkA = ((await chkARes.json()) as { checklist: ChecklistDetail }).checklist;

  await assert.rejects(
    () =>
      db
        .prepare(
          `INSERT INTO checklist_items (tenant_id, checklist_id, custom_label, input_type)
           VALUES (?, ?, 'Cross Tenant Item', 'tick_cross')`
        )
        .bind(bodyB.tenant.id, chkA.id)
        .run(),
    /Cross-tenant checklist reference forbidden on checklist_items/i
  );
});

test('Blocker 2: Per-tenant UNIQUE(tenant_id, username) allows shared usernames across companies with safe login disambiguation', async () => {
  const { env } = createTestEnv();
  const app = createApp();

  // Both Tenant Alpha and Tenant Beta sign up with username "j.smith" (different PINs)
  const signupA = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Alpha Fleet Co',
        full_name: 'John Smith Alpha',
        username: 'j.smith',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(signupA.status, 201);
  const alphaData = (await signupA.json()) as {
    user: UserPublic;
    tenant: { id: number; slug: string; name: string };
  };
  const cookieA = (signupA.headers.get('set-cookie') || '').split(';')[0];

  const signupB = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Beta Logistics Ltd',
        full_name: 'Jane Smith Beta',
        username: 'j.smith',
        pin: '8765',
      }),
    }),
    env
  );
  assert.equal(signupB.status, 201);
  const betaData = (await signupB.json()) as {
    user: UserPublic;
    tenant: { id: number; slug: string; name: string };
  };
  const cookieB = (signupB.headers.get('set-cookie') || '').split(';')[0];
  assert.notEqual(alphaData.tenant.id, betaData.tenant.id);

  // Logging in as j.smith with PIN 4321 -> automatically enters Alpha Fleet Co; PIN 8765 -> Beta Logistics Ltd
  const loginA = await app.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'j.smith', pin: '4321' }),
    }),
    env
  );
  assert.equal(loginA.status, 200);
  const loginAData = (await loginA.json()) as { user: UserPublic };
  assert.equal(loginAData.user.tenant_id, alphaData.tenant.id);

  const loginB = await app.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'j.smith', pin: '8765' }),
    }),
    env
  );
  assert.equal(loginB.status, 200);
  const loginBData = (await loginB.json()) as { user: UserPublic };
  assert.equal(loginBData.user.tenant_id, betaData.tenant.id);

  // Within the SAME tenant, duplicate username still fails with 409 (case-insensitive)
  const dupInsideA = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        username: 'J.Smith',
        full_name: 'Duplicate In Alpha',
        role: 'SUPERVISOR',
        pin: '1111',
      }),
    }),
    env
  );
  assert.equal(dupInsideA.status, 409);

  // Create shared staff username "ops.clerk" with identical PIN "5555" in BOTH tenants
  const staffA = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        username: 'ops.clerk',
        full_name: 'Alpha Ops Clerk',
        role: 'SUPERVISOR',
        pin: '5555',
      }),
    }),
    env
  );
  assert.equal(staffA.status, 201);

  const staffB = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        username: 'ops.clerk',
        full_name: 'Beta Ops Clerk',
        role: 'SUPERVISOR',
        pin: '5555',
      }),
    }),
    env
  );
  assert.equal(staffB.status, 201);

  // Same username + same PIN without company -> returns 409 requiresCompany and does NOT leak tenant names
  const ambiguousLogin = await app.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ops.clerk', pin: '5555' }),
    }),
    env
  );
  assert.equal(ambiguousLogin.status, 409);
  const ambigBody = (await ambiguousLogin.json()) as {
    error: string;
    requiresCompany?: boolean;
  };
  assert.equal(ambigBody.requiresCompany, true);
  assert.equal(ambigBody.error.includes('Alpha Fleet Co'), false);
  assert.equal(ambigBody.error.includes('Beta Logistics Ltd'), false);

  // Supplying company name or slug resolves directly to the chosen company
  const disambigA = await app.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'ops.clerk',
        pin: '5555',
        company: 'Alpha Fleet Co',
      }),
    }),
    env
  );
  assert.equal(disambigA.status, 200);
  const disambigAData = (await disambigA.json()) as { user: UserPublic };
  assert.equal(disambigAData.user.tenant_id, alphaData.tenant.id);

  const disambigB = await app.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'ops.clerk',
        pin: '5555',
        company: betaData.tenant.slug,
      }),
    }),
    env
  );
  assert.equal(disambigB.status, 200);
  const disambigBData = (await disambigB.json()) as { user: UserPublic };
  assert.equal(disambigBData.user.tenant_id, betaData.tenant.id);
});

test('Blocker 3: trip_out, trip_in, and checklist_items are tenant-scoped, indexed (no full table scan), and legacy upgrades backfill cleanly', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();

  const cookieA = await loginAndChangePin(app, env, 'admin', '1234', '9999');
  const signupB = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Index Check Co',
        full_name: 'Index Admin',
        username: 'idx.admin',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(signupB.status, 201);
  const bData = (await signupB.json()) as { tenant: { id: number } };
  const cookieB = (signupB.headers.get('set-cookie') || '').split(';')[0];

  // Create vehicle, driver, checklist + item, trip_out, trip_in in Tenant B
  const vB = (await (
    await app.fetch(
      new Request('http://localhost/api/vehicles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({
          reg_number: 'IDX 202',
          vehicle_type: 'Sedan',
          make_model: 'Mazda 3',
          condition: 'Good',
          last_known_mileage: 5000,
        }),
      }),
      env
    )
  ).json()) as { vehicle: Vehicle };

  const dB = (await (
    await app.fetch(
      new Request('http://localhost/api/drivers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieB },
        body: JSON.stringify({ full_name: 'Idx Driver', licence_number: 'IDX-LIC-2' }),
      }),
      env
    )
  ).json()) as { driver: Driver };

  const chkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        vehicle_id: vB.vehicle.id,
        hirer_type: 'renter',
        hirer_name: 'Idx Client',
        cell: '+263771234567',
        days: 2,
        mileage_out: 5000,
        fuel_type: 'petrol',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('sedan'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Idx Client', id_number: '63-9', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Idx Admin', id_number: '63-8', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: [
          {
            custom_label: 'Spare Tyre',
            input_type: 'tick_cross',
            options: [],
            sort_order: 1,
            value_out: { choice: 'tick' },
          },
        ],
      }),
    }),
    env
  );
  assert.equal(chkRes.status, 201);
  const chkB = ((await chkRes.json()) as { checklist: ChecklistDetail }).checklist;

  // Add another checklist item and ensure tenant_id is stamped accurately
  const addItemRes = await app.fetch(
    new Request(`http://localhost/api/checklists/${chkB.id}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        custom_label: 'Fire Extinguisher',
        input_type: 'tick_cross',
        value_out: { choice: 'tick' },
      }),
    }),
    env
  );
  assert.equal(addItemRes.status, 201);

  const tripOutRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vB.vehicle.id,
        driver_id: dB.driver.id,
        client_name: 'Idx Client',
        days_hired: 2,
        expected_return_date: '2026-12-20',
        mileage_out: 5000,
        fuel_out: 'Full',
        opening_checklist_by: 'Guard B',
        checklist_id: chkB.id,
      }),
    }),
    env
  );
  assert.equal(tripOutRes.status, 201);
  const tripB = ((await tripOutRes.json()) as { trip: TripSummary }).trip;

  const tripInRes = await app.fetch(
    new Request(`http://localhost/api/trips/${tripB.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        mileage_in: 5250,
        fuel_in: '3/4',
        closing_checklist_by: 'Guard B',
      }),
    }),
    env
  );
  assert.equal(tripInRes.status, 200);

  // Confirm rows carry Tenant B's tenant_id directly
  const toutRow = await db
    .prepare('SELECT tenant_id FROM trip_out WHERE trip_id = ?')
    .bind(tripB.id)
    .first<{ tenant_id: number }>();
  const tinRow = await db
    .prepare('SELECT tenant_id FROM trip_in WHERE trip_id = ?')
    .bind(tripB.id)
    .first<{ tenant_id: number }>();
  const itemRows = await db
    .prepare('SELECT tenant_id FROM checklist_items WHERE checklist_id = ?')
    .bind(chkB.id)
    .all<{ tenant_id: number }>();

  assert.equal(toutRow?.tenant_id, bData.tenant.id);
  assert.equal(tinRow?.tenant_id, bData.tenant.id);
  assert.equal(itemRows.results.length, 2);
  assert.ok(itemRows.results.every((r) => r.tenant_id === bData.tenant.id));

  // Tenant A cannot fetch Tenant B trip even with Tenant A cookie
  const crossTripGet = await app.fetch(
    new Request(`http://localhost/api/trips/${tripB.id}`, { headers: { Cookie: cookieA } }),
    env
  );
  assert.equal(crossTripGet.status, 404);

  // EXPLAIN QUERY PLAN checks: tenant-scoped trip_out, trip_in, trips, checklist_items MUST use indexes or rowid lookup (never SCAN)
  const planChecks: Array<{ sql: string; params: unknown[]; expectedDetail: string }> = [
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM trip_out WHERE tenant_id = ? AND trip_id = ?',
      params: [bData.tenant.id, tripB.id],
      expectedDetail: 'INTEGER PRIMARY KEY',
    },
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM trip_out WHERE tenant_id = ? AND recorded_by = ?',
      params: [bData.tenant.id, 1],
      expectedDetail: 'idx_trip_out_tenant_recorded_by',
    },
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM trip_out WHERE tenant_id = ? AND out_at >= ?',
      params: [bData.tenant.id, '2026-01-01'],
      expectedDetail: 'idx_trip_out_tenant_out_at',
    },
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM trip_in WHERE tenant_id = ? AND trip_id = ?',
      params: [bData.tenant.id, tripB.id],
      expectedDetail: 'INTEGER PRIMARY KEY',
    },
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM trip_in WHERE tenant_id = ? AND recorded_by = ?',
      params: [bData.tenant.id, 1],
      expectedDetail: 'idx_trip_in_tenant_recorded_by',
    },
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM trip_in WHERE tenant_id = ? AND in_at >= ?',
      params: [bData.tenant.id, '2026-01-01'],
      expectedDetail: 'idx_trip_in_tenant_in_at',
    },
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM checklist_items WHERE tenant_id = ? AND checklist_id = ?',
      params: [bData.tenant.id, chkB.id],
      expectedDetail: 'idx_checklist_items_tenant_parent',
    },
    {
      sql: 'EXPLAIN QUERY PLAN SELECT * FROM trips WHERE tenant_id = ? AND status = ?',
      params: [bData.tenant.id, 'CLOSED'],
      expectedDetail: 'idx_trips_tenant_status',
    },
  ];

  for (const check of planChecks) {
    const plan = await db
      .prepare(check.sql)
      .bind(...check.params)
      .all<{ detail: string }>();
    const combined = plan.results.map((r) => r.detail).join(' | ');
    assert.ok(
      combined.includes(check.expectedDetail) && !/\bSCAN\b/i.test(combined),
      `Expected ${check.expectedDetail} without SCAN for "${check.sql}", got: ${combined}`
    );
  }

  // Verify upgrading a 0001..0005 DB containing multi-tenant rows via migrations/0006_strict_tenant_scoping.sql
  // AND via ensureInitialSeed both backfill tenant_id accurately under strict D1 rules
  for (const mode of ['sql-migration', 'runtime-seed'] as const) {
    resetSeedCacheForTests();
    const rawUpgradeDb = new LocalD1Adapter(':memory:');
    for (const relPath of [
      'migrations/0001_init.sql',
      'migrations/0002_driver_docs_optional_licence.sql',
      'migrations/0003_fleet_manager_and_maintenance.sql',
      'migrations/0004_driver_credentials_and_checklists.sql',
      'migrations/0005_multi_tenant.sql',
    ]) {
      const sql = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');
      await rawUpgradeDb.exec(sql);
    }

    // Populate a second tenant with a vehicle, driver, trip, trip_out, trip_in, checklist, and checklist_item BEFORE 0006
    await rawUpgradeDb
      .prepare(`INSERT INTO tenants (id, slug, name, logo_data_url, active) VALUES (2, 'legacy-co-2', 'Legacy Co 2', '', 1)`)
      .run();
    await rawUpgradeDb
      .prepare(`INSERT INTO users (id, tenant_id, username, full_name, role, pin_hash) VALUES (20, 2, 'leg2', 'Legacy Two', 'ADMIN', 'hash2')`)
      .run();
    await rawUpgradeDb
      .prepare(
        `INSERT INTO drivers (id, tenant_id, full_name, licence_number, phone) VALUES (20, 2, 'Leg Driver 2', 'LEG-LIC-2', '+263770000020')`
      )
      .run();
    await rawUpgradeDb
      .prepare(
        `INSERT INTO vehicles (id, tenant_id, reg_number, vehicle_type, vehicle_class, make_model) VALUES (20, 2, 'LEG 202', 'Sedan', 'ECONOMY', 'Corolla')`
      )
      .run();
    await rawUpgradeDb
      .prepare(`INSERT INTO trips (id, tenant_id, trip_type, vehicle_id, driver_id, status) VALUES (20, 2, 'HIRE', 20, 20, 'CLOSED')`)
      .run();
    await rawUpgradeDb
      .prepare(
        `INSERT INTO trip_out (trip_id, out_at, received_at, mileage_out, fuel_out, opening_checklist_by, recorded_by)
         VALUES (20, '2026-12-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z', 100, 'Full', 'G2', 20)`
      )
      .run();
    await rawUpgradeDb
      .prepare(
        `INSERT INTO trip_in (trip_id, in_at, received_at, mileage_in, fuel_in, closing_checklist_by, recorded_by, total_mileage, est_fuel_litres, gauge_fuel_litres)
         VALUES (20, '2026-12-01T12:00:00.000Z', '2026-12-01T12:00:00.000Z', 150, '3/4', 'G2', 20, 50, 5.0, 12.5)`
      )
      .run();
    await rawUpgradeDb
      .prepare(
        `INSERT INTO checklists (id, tenant_id, vehicle_id, status, hirer_type, hirer_name, cell, car_model, vehicle_type, reg_number, hire_date, days, return_date, mileage_out, created_by)
         VALUES (20, 2, 20, 'out', 'renter', 'Leg Client 2', '+263770', 'Corolla', 'Sedan', 'LEG 202', '2026-12-01', 2, '2026-12-03', 100, 20)`
      )
      .run();
    await rawUpgradeDb
      .prepare(
        `INSERT INTO checklist_items (checklist_id, custom_label, input_type) VALUES (20, 'Legacy Wheel', 'tick_cross')`
      )
      .run();

    const strictUpgradeDb = wrapStrictD1(rawUpgradeDb);
    if (mode === 'sql-migration') {
      const sql0006 = fs.readFileSync(
        path.resolve(process.cwd(), 'migrations/0006_strict_tenant_scoping.sql'),
        'utf-8'
      );
      assert.equal(/pragma\s+foreign_keys\s*=\s*off/i.test(sql0006), false);
      await strictUpgradeDb.exec(`BEGIN IMMEDIATE;\n${sql0006}\nCOMMIT;`);
    }

    await ensureInitialSeed(strictUpgradeDb, { ...env, DB: strictUpgradeDb });

    // Confirm Tenant 2 rows were backfilled accurately (NOT defaulted to 1!)
    const upOut = await strictUpgradeDb
      .prepare('SELECT tenant_id FROM trip_out WHERE trip_id = 20')
      .first<{ tenant_id: number }>();
    const upIn = await strictUpgradeDb
      .prepare('SELECT tenant_id FROM trip_in WHERE trip_id = 20')
      .first<{ tenant_id: number }>();
    const upItem = await strictUpgradeDb
      .prepare('SELECT tenant_id FROM checklist_items WHERE checklist_id = 20')
      .first<{ tenant_id: number }>();

    assert.equal(upOut?.tenant_id, 2, `${mode}: trip_out backfill must preserve tenant 2`);
    assert.equal(upIn?.tenant_id, 2, `${mode}: trip_in backfill must preserve tenant 2`);
    assert.equal(upItem?.tenant_id, 2, `${mode}: checklist_items backfill must preserve tenant 2`);

    // Confirm DEFAULT 1 is completely removed after upgrade too
    const usersInfo = await strictUpgradeDb
      .prepare('PRAGMA table_info(users)')
      .all<{ name: string; dflt_value: string | null }>();
    assert.equal(usersInfo.results.find((c) => c.name === 'tenant_id')?.dflt_value, null);

    // Confirm upgraded users table allows duplicate usernames across tenants
    await strictUpgradeDb
      .prepare(`INSERT INTO users (tenant_id, username, full_name, role, pin_hash) VALUES (1, 'leg2', 'Tenant 1 User', 'DRIVER', 'hash1')`)
      .run();
  }
});
