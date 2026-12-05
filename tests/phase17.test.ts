import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createEmptySketch } from '../src/components/VehicleConditionSketch';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { checkAndNotifyChecklistAlerts } from '../src/server/notifications';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import type {
  ChecklistDetail,
  Driver,
  NotificationRecord,
  SubhireReceipt,
  TripSummary,
  UserPublic,
  Vehicle,
} from '../src/shared/types';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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
    return (chRes.headers.get('set-cookie') || '').split(';')[0] || cookie;
  }
  return cookie;
}

const SAMPLE_ITEMS = [
  {
    custom_label: 'Spare Wheel',
    input_type: 'tick_cross' as const,
    options: [],
    sort_order: 1,
    value_out: { choice: 'tick' },
    note: '',
    photo_data_url: null,
  },
];

test('10-minute checklist alerts fire for unlinked/incomplete Hire & Subhire transactions and ignore Errands', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  // Create Supervisor & Driver to confirm notification recipients & exclusions
  await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ username: 'sup17', full_name: 'Sup 17', role: 'SUPERVISOR', pin: '2222' }),
    }),
    env
  );
  const supCookie = await loginAndChangePin(app, env, 'sup17', '2222', '2299');

  const createVehicle = async (reg: string) => {
    const res = await app.fetch(
      new Request('http://localhost/api/vehicles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          reg_number: reg,
          vehicle_type: 'SUV',
          make_model: 'Toyota Fortuner',
          condition: 'Good',
          last_known_mileage: 20000,
        }),
      }),
      env
    );
    assert.equal(res.status, 201);
    return ((await res.json()) as { vehicle: Vehicle }).vehicle;
  };

  const createDriver = async (name: string, lic: string) => {
    const res = await app.fetch(
      new Request('http://localhost/api/drivers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ full_name: name, licence_number: lic }),
      }),
      env
    );
    assert.equal(res.status, 201);
    return ((await res.json()) as { driver: Driver }).driver;
  };

  const [vHireOpen, vHireClosed, vErrand, d1, d2, d3] = await Promise.all([
    createVehicle('CHK 101'),
    createVehicle('CHK 102'),
    createVehicle('CHK 103'),
    createDriver('Driver A', 'ZW-CHK-1'),
    createDriver('Driver B', 'ZW-CHK-2'),
    createDriver('Driver C', 'ZW-CHK-3'),
  ]);

  const twelveMinsAgo = new Date(Date.now() - 12 * 60_000).toISOString();
  const twoMinsAgo = new Date(Date.now() - 2 * 60_000).toISOString();

  // 1. Open HIRE trip without checklist -> under 10 mins no alert, > 10 mins triggers HIRE_CHECKLIST_MISSING
  const hireOpenRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vHireOpen.id,
        driver_id: d1.id,
        client_name: 'Client Open',
        days_hired: 2,
        expected_return_date: '2026-12-20',
        mileage_out: 20000,
        fuel_out: 'Full',
        opening_checklist_by: 'Guard A',
      }),
    }),
    env
  );
  assert.equal(hireOpenRes.status, 201);
  const hireOpen = ((await hireOpenRes.json()) as { trip: TripSummary }).trip;

  // 2. Closed HIRE trip with an OPEN ('out') checklist (never closed)
  const openChkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        vehicle_id: vHireClosed.id,
        hirer_type: 'renter',
        hirer_name: 'Client Returned',
        representative: 'Rep',
        cell: '+263771000200',
        days: 1,
        mileage_out: 20000,
        fuel_type: 'petrol',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('suv'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Client Returned', id_number: '63-1', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Admin', id_number: '63-2', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(openChkRes.status, 201);
  const openChk = ((await openChkRes.json()) as { checklist: ChecklistDetail }).checklist;

  const hireClosedOut = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vHireClosed.id,
        driver_id: d2.id,
        client_name: 'Client Returned',
        days_hired: 1,
        expected_return_date: '2026-12-20',
        mileage_out: 20000,
        fuel_out: 'Full',
        opening_checklist_by: 'Guard A',
        checklist_id: openChk.id,
      }),
    }),
    env
  );
  assert.equal(hireClosedOut.status, 201);
  const hireClosed = ((await hireClosedOut.json()) as { trip: TripSummary }).trip;

  const hireClosedIn = await app.fetch(
    new Request(`http://localhost/api/trips/${hireClosed.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mileage_in: 20150,
        fuel_in: '3/4',
        closing_checklist_by: 'Guard A',
      }),
    }),
    env
  );
  assert.equal(hireClosedIn.status, 200);

  // 3. ERRAND trip without checklist -> must NEVER trigger checklist alert even after > 10 minutes
  const errandRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        vehicle_id: vErrand.id,
        driver_id: d3.id,
        destination: 'Post Office',
        reason: 'Mail drop',
        mileage_out: 20000,
        fuel_out: 'Full',
      }),
    }),
    env
  );
  assert.equal(errandRes.status, 201);
  const errandTrip = ((await errandRes.json()) as { trip: TripSummary }).trip;

  // 4. Active Subhire without checklist + Returned Subhire without checklist
  const subActiveRes = await app.fetch(
    new Request('http://localhost/api/subhires', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        subhirer_name: 'Owner Active Co',
        representative: 'Owner Rep',
        phone: '+263770001111',
        received_mileage: 5000,
        fuel_level: 'Full',
        opening_checklist_by: 'Guard A',
        new_vehicle: {
          vehicle_type: 'Sedan',
          make_model: 'Toyota Corolla',
          reg_number: 'SUB 701',
          fuel_type: 'petrol',
          condition: 'Good',
          last_known_mileage: 5000,
        },
      }),
    }),
    env
  );
  assert.equal(subActiveRes.status, 201);
  const subActive = ((await subActiveRes.json()) as { receipt: SubhireReceipt }).receipt;

  const subRetRes = await app.fetch(
    new Request('http://localhost/api/subhires', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        subhirer_name: 'Owner Returned Co',
        representative: 'Owner Rep',
        phone: '+263770002222',
        received_mileage: 8000,
        fuel_level: 'Full',
        opening_checklist_by: 'Guard A',
        new_vehicle: {
          vehicle_type: 'Sedan',
          make_model: 'Honda Fit',
          reg_number: 'SUB 702',
          fuel_type: 'petrol',
          condition: 'Good',
          last_known_mileage: 8000,
        },
      }),
    }),
    env
  );
  assert.equal(subRetRes.status, 201);
  const subRet = ((await subRetRes.json()) as { receipt: SubhireReceipt }).receipt;
  const subRelRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${subRet.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        release_mileage: 8120,
        fuel_out: '3/4',
        closing_checklist_by: 'Guard A',
      }),
    }),
    env
  );
  assert.equal(subRelRes.status, 200);

  // Immediately (under 10 mins) -> zero checklist alerts
  await db.prepare('UPDATE trip_out SET out_at = ? WHERE trip_id = ?').bind(twoMinsAgo, hireOpen.id).run();
  const earlyScan = await checkAndNotifyChecklistAlerts(db, { env, tenantId: 1 });
  assert.equal(earlyScan.newlyNotified, 0);

  // Backdate all 5 transactions past 10 minutes
  await db.prepare('UPDATE trip_out SET out_at = ? WHERE trip_id IN (?, ?)').bind(twelveMinsAgo, hireOpen.id, errandTrip.id).run();
  await db.prepare('UPDATE trip_in SET in_at = ? WHERE trip_id = ?').bind(twelveMinsAgo, hireClosed.id).run();
  await db.prepare('UPDATE subhire_receipts SET received_at = ? WHERE id = ?').bind(twelveMinsAgo, subActive.id).run();
  await db.prepare('UPDATE subhire_receipts SET released_at = ? WHERE id = ?').bind(twelveMinsAgo, subRet.id).run();

  const lateScan = await checkAndNotifyChecklistAlerts(db, { env, tenantId: 1 });
  assert.equal(lateScan.newlyNotified, 4);

  // Repeat scan deduplicates cleanly
  const repeatScan = await checkAndNotifyChecklistAlerts(db, { env, tenantId: 1 });
  assert.equal(repeatScan.newlyNotified, 0);

  const supInboxRes = await app.fetch(
    new Request('http://localhost/api/notifications', { headers: { Cookie: supCookie } }),
    env
  );
  assert.equal(supInboxRes.status, 200);
  const supNotifs = ((await supInboxRes.json()) as { items: NotificationRecord[] }).items;

  assert.ok(supNotifs.some((n) => n.event_type === 'HIRE_CHECKLIST_MISSING' && n.trip_id === hireOpen.id));
  assert.ok(supNotifs.some((n) => n.event_type === 'HIRE_RETURN_CHECKLIST_INCOMPLETE' && n.trip_id === hireClosed.id));
  assert.ok(supNotifs.some((n) => n.event_type === 'SUBHIRE_RECEIVE_CHECKLIST_MISSING' && n.subhire_id === subActive.id));
  assert.ok(supNotifs.some((n) => n.event_type === 'SUBHIRE_RELEASE_CHECKLIST_INCOMPLETE' && n.subhire_id === subRet.id));
  const checklistAlertTypes = new Set([
    'HIRE_CHECKLIST_MISSING',
    'HIRE_RETURN_CHECKLIST_INCOMPLETE',
    'SUBHIRE_RECEIVE_CHECKLIST_MISSING',
    'SUBHIRE_RELEASE_CHECKLIST_INCOMPLETE',
  ]);
  assert.equal(
    supNotifs.some((n) => checklistAlertTypes.has(n.event_type) && n.trip_id === errandTrip.id),
    false
  );
});

test('Driver role privacy redaction hides peer PII while Admin/Supervisor retain full access, and only licence_number is mandatory', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  await Promise.all([
    app.fetch(
      new Request('http://localhost/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username: 'sup_priv', full_name: 'Supervisor Priv', role: 'SUPERVISOR', pin: '2222' }),
      }),
      env
    ),
    app.fetch(
      new Request('http://localhost/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username: 'drv_priv', full_name: 'Driver Priv', role: 'DRIVER', pin: '3333' }),
      }),
      env
    ),
  ]);
  const supCookie = await loginAndChangePin(app, env, 'sup_priv', '2222', '2299');
  const drvCookie = await loginAndChangePin(app, env, 'drv_priv', '3333', '3399');

  // Missing licence_number rejected with 400
  const noLicRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ full_name: 'Missing Lic', phone: '+263770001111' }),
    }),
    env
  );
  assert.equal(noLicRes.status, 400);

  // Licence number provided; phone, address, and licence_document omitted -> 201
  const okLicRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        full_name: 'Tendai Confidential',
        licence_number: 'ZW-PRIV-901',
        phone: '+263779991234',
        address: '42 Secret Lane, Harare',
        licence_expiry: '2026-12-30',
        ddc_number: 'DDC-PRIV-1',
      }),
    }),
    env
  );
  assert.equal(okLicRes.status, 201);
  const createdDriver = ((await okLicRes.json()) as { driver: Driver }).driver;

  // DRIVER querying GET /api/drivers gets strictly redacted view (only full_name & derived_status)
  const drvListRes = await app.fetch(
    new Request('http://localhost/api/drivers', { headers: { Cookie: drvCookie } }),
    env
  );
  assert.equal(drvListRes.status, 200);
  const drvList = (await drvListRes.json()) as { items: Driver[] };
  assert.equal(drvList.items.length, 1);
  assert.equal(drvList.items[0].full_name, 'Tendai Confidential');
  assert.equal(drvList.items[0].derived_status, 'Available');
  assert.equal(drvList.items[0].phone, '');
  assert.equal(drvList.items[0].address, '');
  assert.equal(drvList.items[0].licence_number, null);
  assert.equal(drvList.items[0].licence_expiry, null);
  assert.equal(drvList.items[0].ddc_number, null);

  // DRIVER attempting to search by phone/licence returns 0 matches (prevents PII oracle)
  const drvSearchPhoneRes = await app.fetch(
    new Request('http://localhost/api/drivers?q=779991234', { headers: { Cookie: drvCookie } }),
    env
  );
  const drvSearchPhone = (await drvSearchPhoneRes.json()) as { items: Driver[] };
  assert.equal(drvSearchPhone.items.length, 0);

  // DRIVER cannot view another driver's detail modal (403)
  const drvDetailRes = await app.fetch(
    new Request(`http://localhost/api/drivers/${createdDriver.id}`, { headers: { Cookie: drvCookie } }),
    env
  );
  assert.equal(drvDetailRes.status, 403);

  // SUPERVISOR & ADMIN see all PII and documents
  const supDetailRes = await app.fetch(
    new Request(`http://localhost/api/drivers/${createdDriver.id}`, { headers: { Cookie: supCookie } }),
    env
  );
  assert.equal(supDetailRes.status, 200);
  const supDriver = ((await supDetailRes.json()) as { driver: Driver }).driver;
  assert.equal(supDriver.licence_number, 'ZW-PRIV-901');
  assert.equal(supDriver.phone, '+263779991234');
  assert.equal(supDriver.address, '42 Secret Lane, Harare');
});

test('Multi-tenant Admin Sign Up creates isolated companies with strict server-side cross-tenant isolation', async () => {
  const { env } = createTestEnv();
  const app = createApp();

  // Requires company_name (>= 2 chars)
  const missingCo = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full_name: 'No Co', username: 'noco.admin', pin: '1234' }),
    }),
    env
  );
  assert.equal(missingCo.status, 400);

  // Sign up Tenant Alpha
  const signupA = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Alpha Car Rentals',
        full_name: 'Alice Alpha',
        username: 'alice.alpha',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(signupA.status, 201);
  const bodyA = (await signupA.json()) as { user: UserPublic; tenant: { id: number; name: string } };
  const cookieA = (signupA.headers.get('set-cookie') || '').split(';')[0];
  assert.equal(bodyA.user.role, 'ADMIN');
  assert.equal(bodyA.user.tenant_id, bodyA.tenant.id);

  // Sign up Tenant Beta
  const signupB = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Beta Fleet Services',
        full_name: 'Bob Beta',
        username: 'bob.beta',
        pin: '8765',
      }),
    }),
    env
  );
  assert.equal(signupB.status, 201);
  const bodyB = (await signupB.json()) as { user: UserPublic; tenant: { id: number; name: string } };
  const cookieB = (signupB.headers.get('set-cookie') || '').split(';')[0];
  assert.notEqual(bodyA.tenant.id, bodyB.tenant.id);

  // Tenant A creates a vehicle with reg 'SHARED 100', a driver, and updates company settings
  const vehARes = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        reg_number: 'SHARED 100',
        vehicle_type: 'Sedan',
        make_model: 'Toyota Corolla',
        condition: 'Good',
        last_known_mileage: 15000,
      }),
    }),
    env
  );
  assert.equal(vehARes.status, 201);
  const vehA = ((await vehARes.json()) as { vehicle: Vehicle }).vehicle;

  const drvARes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({
        full_name: 'Alpha Only Driver',
        licence_number: 'ZW-SHARED-LIC',
        phone: '+263771111111',
      }),
    }),
    env
  );
  assert.equal(drvARes.status, 201);
  const drvA = ((await drvARes.json()) as { driver: Driver }).driver;

  // Tenant B can create its OWN vehicle with the SAME reg_number and its OWN driver with the SAME licence_number
  const vehBRes = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        reg_number: 'SHARED 100',
        vehicle_type: 'SUV',
        make_model: 'Toyota Prado',
        condition: 'Very Good',
        last_known_mileage: 9000,
      }),
    }),
    env
  );
  assert.equal(vehBRes.status, 201);
  const vehB = ((await vehBRes.json()) as { vehicle: Vehicle }).vehicle;

  const drvBRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        full_name: 'Beta Only Driver',
        licence_number: 'ZW-SHARED-LIC',
      }),
    }),
    env
  );
  assert.equal(drvBRes.status, 201);

  // Tenant B creates an employee with Admin-provided credentials
  const staffBRes = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        username: 'beta.sup',
        full_name: 'Beta Supervisor',
        role: 'SUPERVISOR',
        pin: '2468',
      }),
    }),
    env
  );
  assert.equal(staffBRes.status, 201);
  const betaSupCookie = await loginAndChangePin(app, env, 'beta.sup', '2468', '9753');

  // Strict cross-tenant isolation checks: Tenant B / Beta Supervisor NEVER sees or modifies Tenant A data
  const listVehB = (await (
    await app.fetch(new Request('http://localhost/api/vehicles', { headers: { Cookie: betaSupCookie } }), env)
  ).json()) as { items: Vehicle[] };
  assert.equal(listVehB.items.length, 1);
  assert.equal(listVehB.items[0].id, vehB.id);
  assert.equal(listVehB.items.some((v) => v.id === vehA.id), false);

  const listDrvB = (await (
    await app.fetch(new Request('http://localhost/api/drivers', { headers: { Cookie: cookieB } }), env)
  ).json()) as { items: Driver[] };
  assert.equal(listDrvB.items.length, 1);
  assert.equal(listDrvB.items[0].full_name, 'Beta Only Driver');

  const crossVehGet = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vehA.id}`, { headers: { Cookie: cookieB } }),
    env
  );
  assert.equal(crossVehGet.status, 404);

  const crossVehDel = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vehA.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookieB },
    }),
    env
  );
  assert.equal(crossVehDel.status, 404);

  const crossDrvGet = await app.fetch(
    new Request(`http://localhost/api/drivers/${drvA.id}`, { headers: { Cookie: cookieB } }),
    env
  );
  assert.equal(crossDrvGet.status, 404);

  // Settings & Branding are isolated per tenant
  const settingsA = (await (
    await app.fetch(new Request('http://localhost/api/settings', { headers: { Cookie: cookieA } }), env)
  ).json()) as { settings: { company_name: string } };
  const settingsB = (await (
    await app.fetch(new Request('http://localhost/api/settings', { headers: { Cookie: cookieB } }), env)
  ).json()) as { settings: { company_name: string } };
  assert.equal(settingsA.settings.company_name, 'Alpha Car Rentals');
  assert.equal(settingsB.settings.company_name, 'Beta Fleet Services');

  // Staff list is strictly isolated per tenant
  const usersB = (await (
    await app.fetch(new Request('http://localhost/api/users', { headers: { Cookie: cookieB } }), env)
  ).json()) as { items: UserPublic[] };
  assert.equal(usersB.items.some((u) => u.username === 'alice.alpha'), false);
  assert.equal(usersB.items.some((u) => u.username === 'bob.beta'), true);
  assert.equal(usersB.items.some((u) => u.username === 'beta.sup'), true);

  // Cross-tenant trip dispatch attempt rejected (vehicle/driver do not exist in Tenant B)
  const crossTrip = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        vehicle_id: vehA.id,
        driver_id: drvA.id,
        destination: 'Hijack Attempt',
        reason: 'Test',
        mileage_out: 15000,
        fuel_out: 'Full',
      }),
    }),
    env
  );
  assert.equal(crossTrip.status, 400);
});

test('Company logo immediate partial PUT persists to DB across app restarts and isolates per tenant', async () => {
  const { db, env } = createTestEnv();
  const app1 = createApp();

  const TINY_PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const TINY_WEBP =
    'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';

  const signupA = await app1.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Logo Alpha Corp',
        full_name: 'Logo Admin A',
        username: 'logo.alpha',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(signupA.status, 201);
  const resA = (await signupA.json()) as { tenant: { id: number } };
  const cookieA = (signupA.headers.get('set-cookie') || '').split(';')[0];

  const signupB = await app1.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Logo Beta Ltd',
        full_name: 'Logo Admin B',
        username: 'logo.beta',
        pin: '8765',
      }),
    }),
    env
  );
  assert.equal(signupB.status, 201);
  const resB = (await signupB.json()) as { tenant: { id: number } };
  const cookieB = (signupB.headers.get('set-cookie') || '').split(';')[0];

  // Oversized logo rejected cleanly with 400
  const oversized = `data:image/png;base64,${'A'.repeat(600_050)}`;
  const oversizedRes = await app1.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ company_logo: oversized }),
    }),
    env
  );
  assert.equal(oversizedRes.status, 400);

  // Partial logo-only update for Tenant A (as triggered immediately on upload)
  const uploadA = await app1.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieA },
      body: JSON.stringify({ company_logo: TINY_PNG }),
    }),
    env
  );
  assert.equal(uploadA.status, 200);
  const uploadABody = (await uploadA.json()) as {
    settings: { company_name: string; company_logo: string };
    syncedAt?: string;
  };
  assert.equal(uploadABody.settings.company_name, 'Logo Alpha Corp');
  assert.equal(uploadABody.settings.company_logo, TINY_PNG);
  assert.ok(uploadABody.syncedAt);

  // Upload distinct WEBP logo for Tenant B
  const uploadB = await app1.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({ company_logo: TINY_WEBP }),
    }),
    env
  );
  assert.equal(uploadB.status, 200);

  // Simulate server restart / fresh app instance reading the same DB
  const app2 = createApp();
  const reloadARes = await app2.fetch(
    new Request('http://localhost/api/settings', { headers: { Cookie: cookieA } }),
    env
  );
  assert.equal(reloadARes.status, 200);
  const reloadA = (await reloadARes.json()) as {
    settings: { company_name: string; company_logo: string };
  };
  assert.equal(reloadA.settings.company_name, 'Logo Alpha Corp');
  assert.equal(reloadA.settings.company_logo, TINY_PNG);

  const reloadBRes = await app2.fetch(
    new Request('http://localhost/api/settings', { headers: { Cookie: cookieB } }),
    env
  );
  assert.equal(reloadBRes.status, 200);
  const reloadB = (await reloadBRes.json()) as {
    settings: { company_name: string; company_logo: string };
  };
  assert.equal(reloadB.settings.company_name, 'Logo Beta Ltd');
  assert.equal(reloadB.settings.company_logo, TINY_WEBP);

  // If settings.company_logo row is absent for a tenant, tenants.logo_data_url backfills cleanly
  await db
    .prepare("DELETE FROM settings WHERE tenant_id = ? AND key = 'company_logo'")
    .bind(resA.tenant.id)
    .run();
  const backfillRes = await app2.fetch(
    new Request('http://localhost/api/settings', { headers: { Cookie: cookieA } }),
    env
  );
  assert.equal(backfillRes.status, 200);
  const backfillData = (await backfillRes.json()) as { settings: { company_logo: string } };
  assert.equal(backfillData.settings.company_logo, TINY_PNG);

  // Clearing logo for Tenant B clears DB + tenants row without touching Tenant A
  const removeB = await app2.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieB },
      body: JSON.stringify({ company_logo: '' }),
    }),
    env
  );
  assert.equal(removeB.status, 200);
  const tenantBRow = await db
    .prepare('SELECT logo_data_url FROM tenants WHERE id = ?')
    .bind(resB.tenant.id)
    .first<{ logo_data_url: string }>();
  assert.equal(tenantBRow?.logo_data_url, '');

  const checkAStillIntact = (await (
    await app2.fetch(new Request('http://localhost/api/public/branding', { headers: { Cookie: cookieA } }), env)
  ).json()) as { company_logo: string };
  assert.equal(checkAStillIntact.company_logo, TINY_PNG);
});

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

test('Upgrading legacy single-tenant DB under strict D1 PRAGMA rules succeeds and fixes settings/tenant creation 500 errors', async () => {
  resetSeedCacheForTests();
  const migrationFiles = [
    'migrations/0001_init.sql',
    'migrations/0002_driver_docs_optional_licence.sql',
    'migrations/0003_fleet_manager_and_maintenance.sql',
    'migrations/0004_driver_credentials_and_checklists.sql',
  ];
  const rawLegacyDb = new LocalD1Adapter(':memory:');
  for (const relPath of migrationFiles) {
    const sql = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');
    await rawLegacyDb.exec(sql);
  }
  const strictDb = wrapStrictD1(rawLegacyDb);
  const env: AppEnv = {
    DB: strictDb,
    SESSION_SECRET: 'strict-d1-test-secret-0123456789abc',
    INITIAL_ADMIN_USERNAME: 'admin',
    INITIAL_ADMIN_PIN: '1234',
    INITIAL_ADMIN_NAME: 'Initial Admin',
    ALLOW_PREVIEW_SIGNUP: 'true',
  };

  await ensureInitialSeed(strictDb, env);
  const app = createApp();

  // Tenant 1 logs in and saves company details & logo (would previously 500 due to PK(key) instead of PK(tenant_id, key))
  const admin1Cookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');
  const save1Res = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        company_name: 'Legacy Upgraded Motors',
        contact_numbers: '+263 77 100 0001',
        company_address: '10 Samora Machel Ave, Harare',
        company_logo: TINY_PNG_DATA_URL,
      }),
    }),
    env
  );
  assert.equal(save1Res.status, 200);
  const save1Data = (await save1Res.json()) as {
    settings: { company_name: string; company_logo: string };
  };
  assert.equal(save1Data.settings.company_name, 'Legacy Upgraded Motors');
  assert.equal(save1Data.settings.company_logo, TINY_PNG_DATA_URL);

  // Tenant 2 & Tenant 3 sign up cleanly via Admin Signup (including starter demo data)
  const signup2 = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'New Horizon Car Hire',
        full_name: 'Rudo Horizon',
        username: 'rudo.horizon',
        pin: '4321',
        load_demo_data: true,
      }),
    }),
    env
  );
  assert.equal(signup2.status, 201);
  const cookie2 = (signup2.headers.get('set-cookie') || '').split(';')[0];

  const signup3 = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Summit Logistics Ltd',
        full_name: 'Tinashe Summit',
        username: 'tinashe.summit',
        pin: '5678',
      }),
    }),
    env
  );
  assert.equal(signup3.status, 201);
  const cookie3 = (signup3.headers.get('set-cookie') || '').split(';')[0];

  // Tenant 2 saves its own company details + logo without hitting 500 or colliding with Tenant 1
  const TINY_JPG_DATA_URL = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
  const save2Res = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookie2 },
      body: JSON.stringify({
        company_name: 'New Horizon Fleet Group',
        company_address: '88 Enterprise Rd, Harare',
        company_logo: TINY_JPG_DATA_URL,
      }),
    }),
    env
  );
  assert.equal(save2Res.status, 200);

  // Unauthenticated sign-in / sign-up screen NEVER leaks any tenant name or logo
  const anonBranding = (await (
    await app.fetch(new Request('http://localhost/api/public/branding'), env)
  ).json()) as { company_name: string; company_logo: string };
  assert.equal(anonBranding.company_name, 'Fleet Secure');
  assert.equal(anonBranding.company_logo, '');

  // Authenticated sessions receive ONLY their own tenant branding
  const [b1Res, b2Res, b3Res] = await Promise.all([
    app.fetch(new Request('http://localhost/api/public/branding', { headers: { Cookie: admin1Cookie } }), env),
    app.fetch(new Request('http://localhost/api/public/branding', { headers: { Cookie: cookie2 } }), env),
    app.fetch(new Request('http://localhost/api/public/branding', { headers: { Cookie: cookie3 } }), env),
  ]);
  const [b1, b2, b3] = (await Promise.all([b1Res.json(), b2Res.json(), b3Res.json()])) as Array<{
    company_name: string;
    company_logo: string;
  }>;
  assert.equal(b1.company_name, 'Legacy Upgraded Motors');
  assert.equal(b1.company_logo, TINY_PNG_DATA_URL);
  assert.equal(b2.company_name, 'New Horizon Fleet Group');
  assert.equal(b2.company_logo, TINY_JPG_DATA_URL);
  assert.equal(b3.company_name, 'Summit Logistics Ltd');
  assert.equal(b3.company_logo, '');

  // Tenant 3 (no demo data) sees zero vehicles/checklists/reports from Tenant 1 or Tenant 2
  const [v3Res, c3Res, rep3Res] = await Promise.all([
    app.fetch(new Request('http://localhost/api/vehicles', { headers: { Cookie: cookie3 } }), env),
    app.fetch(new Request('http://localhost/api/checklists', { headers: { Cookie: cookie3 } }), env),
    app.fetch(
      new Request('http://localhost/api/reports/preview?type=vehicles', { headers: { Cookie: cookie3 } }),
      env
    ),
  ]);
  assert.equal(v3Res.status, 200);
  assert.equal(c3Res.status, 200);
  assert.equal(rep3Res.status, 200);
  assert.equal(((await v3Res.json()) as { items: Vehicle[] }).items.length, 0);
  assert.equal(((await c3Res.json()) as { items: ChecklistDetail[] }).items.length, 0);
  assert.equal(((await rep3Res.json()) as { rows: unknown[] }).rows.length, 0);

  // Also verify migrations/0005_multi_tenant.sql applies cleanly on top of 0001..0004 under strict D1 rules
  const rawSqlMigrationDb = new LocalD1Adapter(':memory:');
  for (const relPath of migrationFiles) {
    const sql = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf-8');
    await rawSqlMigrationDb.exec(sql);
  }
  const strictSqlDb = wrapStrictD1(rawSqlMigrationDb);
  const sql0005 = fs.readFileSync(path.resolve(process.cwd(), 'migrations/0005_multi_tenant.sql'), 'utf-8');
  assert.equal(
    /pragma\s+foreign_keys\s*=\s*off/i.test(sql0005),
    false,
    'migrations/0005_multi_tenant.sql must not use PRAGMA foreign_keys = OFF'
  );
  await strictSqlDb.exec(sql0005);
  resetSeedCacheForTests();
  await ensureInitialSeed(strictSqlDb, { ...env, DB: strictSqlDb });
});


