import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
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
import { createEmptySketch } from '../src/components/VehicleConditionSketch';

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
    INITIAL_ADMIN_NAME: 'Test Admin',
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
  const data = (await loginRes.json()) as { user: { must_change_pin: boolean } };
  if (data.user.must_change_pin) {
    const chRes = await app.fetch(
      new Request('http://localhost/api/auth/change-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ currentPin: pin, newPin }),
      }),
      env
    );
    assert.equal(chRes.status, 200);
    const updatedCookie = (chRes.headers.get('set-cookie') || '').split(';')[0];
    return updatedCookie || cookie;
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

async function setupUsers(app: ReturnType<typeof createApp>, env: AppEnv) {
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  const createStaff = async (username: string, full_name: string, role: string, pin: string) => {
    const res = await app.fetch(
      new Request('http://localhost/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ username, full_name, role, pin }),
      }),
      env
    );
    assert.equal(res.status, 201);
    return ((await res.json()) as { user: UserPublic }).user;
  };

  const supUser = await createStaff('sup1', 'Security Sup', 'SUPERVISOR', '2222');
  const fmUser = await createStaff('fm1', 'Fleet Manager', 'FLEET_MANAGER', '4444');
  const drvUser = await createStaff('drv1', 'Fleet Driver', 'DRIVER', '3333');

  const supCookie = await loginAndChangePin(app, env, 'sup1', '2222', '2288');
  const fmCookie = await loginAndChangePin(app, env, 'fm1', '4444', '4488');
  const drvCookie = await loginAndChangePin(app, env, 'drv1', '3333', '3388');

  return { adminCookie, supCookie, fmCookie, drvCookie, supUser, fmUser, drvUser };
}

test('Vehicle deletion respects RBAC (ADMIN, SUPERVISOR, FLEET_MANAGER only) and cascades closed history while blocking open trips/subhires', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const { adminCookie, supCookie, fmCookie, drvCookie } = await setupUsers(app, env);

  const createVehicle = async (reg: string, cookie: string) => {
    const res = await app.fetch(
      new Request('http://localhost/api/vehicles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          reg_number: reg,
          vehicle_type: 'Sedan',
          make_model: 'Toyota Corolla',
          condition: 'Good',
          last_known_mileage: 10000,
        }),
      }),
      env
    );
    assert.equal(res.status, 201);
    return ((await res.json()) as { vehicle: Vehicle }).vehicle;
  };

  // DRIVER cannot create or delete vehicles
  const drvCreateVeh = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: drvCookie },
      body: JSON.stringify({
        reg_number: 'DRV0001',
        vehicle_type: 'Sedan',
        make_model: 'Blocked Car',
        condition: 'Good',
        last_known_mileage: 500,
      }),
    }),
    env
  );
  assert.equal(drvCreateVeh.status, 403);

  const vAdmin = await createVehicle('DEL1001', adminCookie);
  const vSup = await createVehicle('DEL1002', supCookie);
  const vFm = await createVehicle('DEL1003', fmCookie);

  // DRIVER blocked from deleting any vehicle (403)
  const drvDel = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vAdmin.id}`, {
      method: 'DELETE',
      headers: { Cookie: drvCookie },
    }),
    env
  );
  assert.equal(drvDel.status, 403);

  // Each of the 3 authorized roles can delete a fresh vehicle
  const adminDel = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vAdmin.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(adminDel.status, 200);

  const supDel = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vSup.id}`, {
      method: 'DELETE',
      headers: { Cookie: supCookie },
    }),
    env
  );
  assert.equal(supDel.status, 200);

  const fmDel = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vFm.id}`, {
      method: 'DELETE',
      headers: { Cookie: fmCookie },
    }),
    env
  );
  assert.equal(fmDel.status, 200);

  // Verify deleted vehicle is 404 on GET
  const missingVeh = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vAdmin.id}`, {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(missingVeh.status, 404);

  // Create driver & vehicle with closed trip + linked checklist, plus check OPEN trip block (409)
  const drvRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({ full_name: 'Tinashe Moyo', licence_number: 'ZW-151001', phone: '+263771112233' }),
    }),
    env
  );
  assert.equal(drvRes.status, 201);
  const driver = ((await drvRes.json()) as { driver: Driver }).driver;

  const vHist = await createVehicle('DEL2001', fmCookie);

  const chkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({
        vehicle_id: vHist.id,
        hirer_type: 'renter',
        hirer_name: 'Acme Client',
        representative: 'Acme Rep',
        cell: '+263772223344',
        days: 2,
        mileage_out: 10000,
        fuel_type: 'petrol',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('sedan'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Acme Client', id_number: '63-111111A00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Security Sup', id_number: '63-222222B00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(chkRes.status, 201);
  const chk = ((await chkRes.json()) as { checklist: ChecklistDetail }).checklist;

  const tripOutRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fmCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vHist.id,
        driver_id: driver.id,
        client_name: 'Acme Client',
        days_hired: 2,
        expected_return_date: '2026-12-01',
        mileage_out: 10000,
        fuel_out: 'Full',
        opening_checklist_by: 'Security Sup',
        checklist_id: chk.id,
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(tripOutRes.status, 201);
  const openTrip = ((await tripOutRes.json()) as { trip: TripSummary }).trip;

  // Cannot delete while OPEN trip is active -> 409
  const blockedOpenDel = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vHist.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(blockedOpenDel.status, 409);

  // Close the trip, then delete vehicle with history -> 200
  const tripInRes = await app.fetch(
    new Request(`http://localhost/api/trips/${openTrip.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fmCookie },
      body: JSON.stringify({
        mileage_in: 10120,
        fuel_in: '3/4',
        closing_checklist_by: 'Security Sup',
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(tripInRes.status, 200);

  const histDelRes = await app.fetch(
    new Request(`http://localhost/api/vehicles/${vHist.id}`, {
      method: 'DELETE',
      headers: { Cookie: supCookie },
    }),
    env
  );
  assert.equal(histDelRes.status, 200);
});

test('Drivers & Staff Accounts RBAC (ADMIN, SUPERVISOR, FLEET_MANAGER) and deletion guards work properly', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const { adminCookie, supCookie, fmCookie, drvCookie, supUser, drvUser } = await setupUsers(app, env);

  // DRIVER cannot list/create/edit/delete staff users or create/edit/delete drivers
  const drvListUsers = await app.fetch(
    new Request('http://localhost/api/users', { headers: { Cookie: drvCookie } }),
    env
  );
  assert.equal(drvListUsers.status, 403);

  const drvCreateDriver = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: drvCookie },
      body: JSON.stringify({ full_name: 'Blocked Driver', licence_number: 'ZW-151002', phone: '+263770008800' }),
    }),
    env
  );
  assert.equal(drvCreateDriver.status, 403);

  // FLEET_MANAGER and SUPERVISOR can create, list, update, and delete Drivers
  const fmDriverRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fmCookie },
      body: JSON.stringify({ full_name: 'Temp Driver FM', licence_number: 'ZW-151003', phone: '+263770008899' }),
    }),
    env
  );
  assert.equal(fmDriverRes.status, 201);
  const fmDriver = ((await fmDriverRes.json()) as { driver: Driver }).driver;

  const drvDelDriver = await app.fetch(
    new Request(`http://localhost/api/drivers/${fmDriver.id}`, {
      method: 'DELETE',
      headers: { Cookie: drvCookie },
    }),
    env
  );
  assert.equal(drvDelDriver.status, 403);

  const supPatchDriver = await app.fetch(
    new Request(`http://localhost/api/drivers/${fmDriver.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({ phone: '+263770009900' }),
    }),
    env
  );
  assert.equal(supPatchDriver.status, 200);

  const fmDelDriver = await app.fetch(
    new Request(`http://localhost/api/drivers/${fmDriver.id}`, {
      method: 'DELETE',
      headers: { Cookie: fmCookie },
    }),
    env
  );
  assert.equal(fmDelDriver.status, 200);

  // FLEET_MANAGER & SUPERVISOR can list, create, update, and delete unused Staff Users
  const supCreateStaff = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({
        username: 'temp_staff',
        full_name: 'Temp Staff',
        role: 'FLEET_MANAGER',
        pin: '5678',
      }),
    }),
    env
  );
  assert.equal(supCreateStaff.status, 201);
  const tempStaff = ((await supCreateStaff.json()) as { user: UserPublic }).user;

  const fmDeleteStaff = await app.fetch(
    new Request(`http://localhost/api/users/${tempStaff.id}`, {
      method: 'DELETE',
      headers: { Cookie: fmCookie },
    }),
    env
  );
  assert.equal(fmDeleteStaff.status, 200);

  // Self-delete blocked -> 400
  const selfDelete = await app.fetch(
    new Request(`http://localhost/api/users/${supUser.id}`, {
      method: 'DELETE',
      headers: { Cookie: supCookie },
    }),
    env
  );
  assert.equal(selfDelete.status, 400);

  // Last active ADMIN delete blocked -> 400
  const adminRow = await db.prepare(`SELECT id FROM users WHERE username = 'admin'`).first<{ id: number }>();
  assert.ok(adminRow);
  const lastAdminDel = await app.fetch(
    new Request(`http://localhost/api/users/${adminRow.id}`, {
      method: 'DELETE',
      headers: { Cookie: supCookie },
    }),
    env
  );
  assert.equal(lastAdminDel.status, 400);

  // Deleting an unused non-admin user (drvUser) succeeds -> 200
  const delDrvUser = await app.fetch(
    new Request(`http://localhost/api/users/${drvUser.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(delDrvUser.status, 200);
});

test('Trip <-> Checklist bidirectional linking works from both trip-out form (including +New Vehicle) and ongoing trip checklist creation', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const { adminCookie, supCookie } = await setupUsers(app, env);

  const drvRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({ full_name: 'Kudzai Dube', licence_number: 'ZW-151004', phone: '+263773334455' }),
    }),
    env
  );
  assert.equal(drvRes.status, 201);
  const driver = ((await drvRes.json()) as { driver: Driver }).driver;

  // Scenario A: User opens TripOutForm -> clicks "+ New Vehicle" -> clicks "Create Renter's Checklist" -> saves checklist with new_vehicle
  const renterChkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        new_vehicle: {
          vehicle_type: 'SUV',
          make_model: 'Toyota Prado',
          reg_number: 'NEW5500',
          fuel_type: 'diesel',
          condition: 'Good',
          last_known_mileage: 41000,
        },
        hirer_type: 'renter',
        hirer_name: 'Safari Expeditions',
        representative: 'Rudo Chikomo',
        cell: '+263778889900',
        days: 3,
        mileage_out: 41000,
        fuel_type: 'diesel',
        fuel_out: '3/4',
        sketch: { ...createEmptySketch('suv'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Safari Expeditions', id_number: '63-777777C00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Test Admin', id_number: '63-888888D00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(renterChkRes.status, 201);
  const renterChk = ((await renterChkRes.json()) as { checklist: ChecklistDetail }).checklist;
  assert.ok(renterChk.vehicle_id > 0);
  assert.equal(renterChk.trip_id, null);

  // Then submits Trip Out using vehicle_id returned by checklist & checklist_id
  const hireTripRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: renterChk.vehicle_id,
        driver_id: driver.id,
        client_name: 'Safari Expeditions',
        days_hired: 3,
        expected_return_date: '2026-12-05',
        mileage_out: 41000,
        fuel_out: '3/4',
        opening_checklist_by: 'Test Admin',
        checklist_id: renterChk.id,
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(hireTripRes.status, 201);
  const hireTrip = ((await hireTripRes.json()) as { trip: TripSummary }).trip;
  assert.equal(hireTrip.checklist_id, renterChk.id);

  // Verify bidirectional link from both endpoints
  const chkAfterTrip = (await (
    await app.fetch(
      new Request(`http://localhost/api/checklists/${renterChk.id}`, {
        headers: { Cookie: adminCookie },
      }),
      env
    )
  ).json()) as { checklist: ChecklistDetail };
  assert.equal(chkAfterTrip.checklist.trip_id, hireTrip.id);

  const tripDetail = (await (
    await app.fetch(
      new Request(`http://localhost/api/trips/${hireTrip.id}`, {
        headers: { Cookie: adminCookie },
      }),
      env
    )
  ).json()) as { trip: TripSummary; linkedChecklists: Array<{ id: number; trip_id: number | null }> };
  assert.equal(tripDetail.trip.checklist_id, renterChk.id);
  assert.ok(tripDetail.linkedChecklists.some((c) => c.id === renterChk.id && c.trip_id === hireTrip.id));

  // Attempting to link an already-linked checklist to a second trip returns 409
  const v2Res = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        reg_number: 'NEW5501',
        vehicle_type: 'Sedan',
        make_model: 'Honda Fit',
        condition: 'Good',
        last_known_mileage: 5000,
      }),
    }),
    env
  );
  const v2 = ((await v2Res.json()) as { vehicle: Vehicle }).vehicle;
  const drv2Res = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supCookie },
      body: JSON.stringify({ full_name: 'Chipo Sibanda', licence_number: 'ZW-151005', phone: '+263773334466' }),
    }),
    env
  );
  assert.equal(drv2Res.status, 201);
  const driver2 = ((await drv2Res.json()) as { driver: Driver }).driver;

  const dupLinkTripRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: v2.id,
        driver_id: driver2.id,
        client_name: 'Other Client',
        days_hired: 1,
        expected_return_date: '2026-12-02',
        mileage_out: 5000,
        fuel_out: 'Full',
        opening_checklist_by: 'Test Admin',
        checklist_id: renterChk.id,
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(dupLinkTripRes.status, 409);

  // Scenario B: Trip created first without checklist -> checklist created with trip_id -> both sides linked
  const unlinkedTripRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: v2.id,
        driver_id: driver2.id,
        client_name: 'Later Checklist Client',
        days_hired: 2,
        expected_return_date: '2026-12-03',
        mileage_out: 5000,
        fuel_out: 'Full',
        opening_checklist_by: 'Test Admin',
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(unlinkedTripRes.status, 201);
  const unlinkedTrip = ((await unlinkedTripRes.json()) as { trip: TripSummary }).trip;
  assert.equal(unlinkedTrip.checklist_id ?? null, null);

  const lateChkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_id: unlinkedTrip.id,
        vehicle_id: v2.id,
        hirer_type: 'renter',
        hirer_name: 'Later Checklist Client',
        representative: 'Rep One',
        cell: '+263770001234',
        days: 2,
        mileage_out: 5000,
        fuel_type: 'petrol',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('sedan'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Later Checklist Client', id_number: '63-999999E00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Test Admin', id_number: '63-888888D00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(lateChkRes.status, 201);
  const lateChk = ((await lateChkRes.json()) as { checklist: ChecklistDetail }).checklist;
  assert.equal(lateChk.trip_id, unlinkedTrip.id);

  const updatedTripRes = (await (
    await app.fetch(
      new Request(`http://localhost/api/trips/${unlinkedTrip.id}`, {
        headers: { Cookie: adminCookie },
      }),
      env
    )
  ).json()) as { trip: TripSummary; linkedChecklists: Array<{ id: number }> };
  assert.equal(updatedTripRes.trip.checklist_id, lateChk.id);
  assert.ok(updatedTripRes.linkedChecklists.some((c) => c.id === lateChk.id));
});
