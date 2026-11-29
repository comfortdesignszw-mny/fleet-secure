import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import {
  toHarareYmd,
  type AuditLogEntry,
  type ChecklistDetail,
  type Driver,
  type SubhireReceipt,
  type TripSummary,
  type Vehicle,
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

test('Release Subhirer Vehicle to the Owner validates open trips, mileage, checklist rules, archives (Subhired) vehicle, and completes Owner checklist', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  // 1. Create Owner's Checklist for incoming subhired vehicle
  const ownerChkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        new_vehicle: {
          vehicle_type: 'Double Cab',
          make_model: 'Toyota Hilux (Subhired)',
          reg_number: 'SUB8080',
          fuel_type: 'diesel',
          condition: 'Good',
          last_known_mileage: 52000,
        },
        hirer_type: 'owner',
        hirer_name: 'Kuda Fleet Partners',
        representative: 'Tendai Ncube',
        cell: '+263775551122',
        mileage_out: 52000,
        fuel_type: 'diesel',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('doublecab'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Tendai Ncube', id_number: '63-101010K00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Test Admin', id_number: '63-202020K00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(ownerChkRes.status, 201);
  const { checklist: ownerChecklist } = (await ownerChkRes.json()) as { checklist: ChecklistDetail };

  // Also create a Renter's checklist (must NOT be allowed to link to subhire release)
  const renterChkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        vehicle_id: ownerChecklist.vehicle_id,
        hirer_type: 'renter',
        hirer_name: 'Kuda Fleet Partners',
        cell: '+263775551122',
        days: 2,
        mileage_out: 52000,
        fuel_type: 'diesel',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('doublecab'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Renter', id_number: '63-303030K00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Test Admin', id_number: '63-202020K00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(renterChkRes.status, 201);
  const { checklist: renterChecklist } = (await renterChkRes.json()) as { checklist: ChecklistDetail };

  // 2. Receive vehicle from Subhirer referencing the vehicle created above
  const subInRes = await app.fetch(
    new Request('http://localhost/api/subhires', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        subhirer_name: 'Kuda Fleet Partners',
        representative: 'Tendai Ncube',
        phone: '+263775551122',
        address: '12 Samora Machel Ave, Harare',
        vehicle_id: ownerChecklist.vehicle_id,
        received_mileage: 52000,
        fuel_level: 'Full',
        opening_checklist_by: 'Test Admin',
        checklist_id: ownerChecklist.id,
        notes: 'Clean condition on intake',
      }),
    }),
    env
  );
  assert.equal(subInRes.status, 201);
  const { receipt: activeReceipt } = (await subInRes.json()) as { receipt: SubhireReceipt };
  assert.equal(activeReceipt.status, 'ACTIVE');
  assert.equal(activeReceipt.checklist_id, ownerChecklist.id);

  // 3. List active subhires & detail endpoint
  const listActiveRes = await app.fetch(
    new Request('http://localhost/api/subhires?status=ACTIVE', { headers: { Cookie: adminCookie } }),
    env
  );
  assert.equal(listActiveRes.status, 200);
  const { items: activeList } = (await listActiveRes.json()) as { items: SubhireReceipt[] };
  assert.equal(activeList.length, 1);
  assert.equal(activeList[0].id, activeReceipt.id);

  const detailRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${activeReceipt.id}`, { headers: { Cookie: adminCookie } }),
    env
  );
  assert.equal(detailRes.status, 200);
  const { receipt: loadedDetail } = (await detailRes.json()) as { receipt: SubhireReceipt };
  assert.equal(loadedDetail.received_mileage, 52000);
  assert.equal(loadedDetail.fuel_level, 'Full');
  assert.equal(loadedDetail.checklist_status, 'out');

  // 4. Send subhired vehicle on a client HIRE trip -> Release MUST be blocked while trip is OPEN
  const dRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ full_name: 'Simba Dube', phone: '+263771002003', licence_number: 'ZW8080' }),
    }),
    env
  );
  const { driver } = (await dRes.json()) as { driver: Driver };

  const hireOutRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: activeReceipt.vehicle_id,
        driver_id: driver.id,
        client_name: 'Delta Corp',
        days_hired: 2,
        expected_return_date: toHarareYmd(new Date(Date.now() + 2 * 86400_000)),
        mileage_out: 52000,
        fuel_out: 'Full',
        opening_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(hireOutRes.status, 201);
  const { trip: hireTrip } = (await hireOutRes.json()) as { trip: TripSummary };

  const blockedReleaseRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${activeReceipt.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        release_mileage: 52400,
        fuel_out: '3/4',
        closing_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(blockedReleaseRes.status, 400);

  // Return trip first
  const hireInRes = await app.fetch(
    new Request(`http://localhost/api/trips/${hireTrip.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mileage_in: 52400,
        fuel_in: '3/4',
        closing_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(hireInRes.status, 200);

  // 5. Validation checks on release endpoint
  const lowMileageRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${activeReceipt.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        release_mileage: 51900,
        fuel_out: '3/4',
        closing_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(lowMileageRes.status, 400);

  const wrongChkRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${activeReceipt.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        release_mileage: 52420,
        fuel_out: '3/4',
        closing_checklist_by: 'Test Admin',
        checklist_id: renterChecklist.id,
      }),
    }),
    env
  );
  assert.equal(wrongChkRes.status, 400);

  // 6. Release Subhirer Vehicle to Owner
  const releaseRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${activeReceipt.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        release_mileage: 52420,
        fuel_out: '3/4',
        closing_checklist_by: 'Test Admin',
        checklist_id: ownerChecklist.id,
        notes: 'Handed back to owner with full keys',
      }),
    }),
    env
  );
  assert.equal(releaseRes.status, 200);
  const { receipt: releasedReceipt, vehicle: releasedVehicle } = (await releaseRes.json()) as {
    receipt: SubhireReceipt;
    vehicle: Vehicle;
  };
  assert.equal(releasedReceipt.status, 'RETURNED');
  assert.equal(releasedReceipt.release_mileage, 52420);
  assert.equal(releasedReceipt.release_fuel_level, '3/4');
  assert.equal(releasedReceipt.closing_checklist_by, 'Test Admin');
  assert.ok(releasedReceipt.released_at);
  assert.equal(releasedVehicle.last_known_mileage, 52420);
  assert.equal(releasedVehicle.last_fuel_level, '3/4');
  assert.equal(releasedVehicle.active, false); // (Subhired) vehicle retired from dispatch pool after owner release

  // Double release rejected (409)
  const doubleRelRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${activeReceipt.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        release_mileage: 52420,
        fuel_out: '3/4',
        closing_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(doubleRelRes.status, 409);

  // Active subhires is now empty; RETURNED list shows receipt
  const activeAfterRes = await app.fetch(
    new Request('http://localhost/api/subhires?status=ACTIVE', { headers: { Cookie: adminCookie } }),
    env
  );
  const { items: activeAfter } = (await activeAfterRes.json()) as { items: SubhireReceipt[] };
  assert.equal(activeAfter.length, 0);

  // 7. Complete linked Owner's Checklist AFTER release (works cleanly even though (Subhired) vehicle active=0)
  const completeOwnerChkRes = await app.fetch(
    new Request(`http://localhost/api/checklists/${ownerChecklist.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mileage_in: 52420,
        fuel_in: '3/4',
        sketch: { ...createEmptySketch('doublecab'), no_damage_out: true, no_damage_in: true },
        signatures: {
          inRenter: { name: 'Tendai Ncube', id_number: '63-101010K00', signature_data_url: TINY_PNG_DATA_URL },
          inCompany: { name: 'Test Admin', id_number: '63-202020K00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: [
          {
            id: ownerChecklist.items[0].id,
            value_in: { choice: 'tick' },
            note: 'Verified upon release to owner',
          },
        ],
      }),
    }),
    env
  );
  assert.equal(completeOwnerChkRes.status, 200);
  const { checklist: closedOwnerChk } = (await completeOwnerChkRes.json()) as {
    checklist: ChecklistDetail;
  };
  assert.equal(closedOwnerChk.status, 'completed');
  assert.equal(closedOwnerChk.mileage_in, 52420);

  // Subhire detail reflects completed Owner checklist
  const finalSubDetailRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${activeReceipt.id}`, { headers: { Cookie: adminCookie } }),
    env
  );
  const { receipt: finalSubDetail } = (await finalSubDetailRes.json()) as { receipt: SubhireReceipt };
  assert.equal(finalSubDetail.checklist_status, 'completed');

  // Audit log recorded SUBHIRE_VEHICLE_RELEASED
  const auditRes = await app.fetch(
    new Request('http://localhost/api/audit-log?action=SUBHIRE_VEHICLE_RELEASED', {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(auditRes.status, 200);
  const auditData = (await auditRes.json()) as { items: AuditLogEntry[] };
  assert.equal(auditData.items.length, 1);
  assert.ok(String(auditData.items[0].new_json ?? '').includes('"release_mileage":52420'));
});

test('Creating an Owner checklist with subhire_id binds subhire_receipts.checklist_id and enforces DRIVER RBAC on subhire release', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  // Create driver login
  const createDrvUserRes = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        username: 'driver1',
        full_name: 'Driver One',
        role: 'DRIVER',
        pin: '1111',
      }),
    }),
    env
  );
  assert.equal(createDrvUserRes.status, 201);
  const driverCookie = await loginAndChangePin(app, env, 'driver1', '1111', '2222');

  // Admin receives a subhire without a checklist
  const subRes = await app.fetch(
    new Request('http://localhost/api/subhires', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        subhirer_name: 'Harare Car Rentals',
        phone: '+263772223344',
        new_vehicle: {
          reg_number: 'SUB9090',
          vehicle_type: 'SUV',
          make_model: 'Toyota Fortuner',
          fuel_type: 'diesel',
          condition: 'Good',
          last_known_mileage: 30000,
          save_to_directory: true,
        },
        received_mileage: 30000,
        fuel_level: 'Full',
        opening_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(subRes.status, 201);
  const { receipt } = (await subRes.json()) as { receipt: SubhireReceipt };
  assert.equal(receipt.checklist_id, null);

  // Driver cannot view or release admin's subhire receipt (403)
  const drvGetRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${receipt.id}`, { headers: { Cookie: driverCookie } }),
    env
  );
  assert.equal(drvGetRes.status, 403);

  const drvRelRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${receipt.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
      body: JSON.stringify({
        release_mileage: 30100,
        fuel_out: '3/4',
        closing_checklist_by: 'Driver One',
      }),
    }),
    env
  );
  assert.equal(drvRelRes.status, 403);

  // Admin creates Owner checklist passing subhire_id (omitting vehicle_id) -> auto-binds receipt.checklist_id
  const chkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        subhire_id: receipt.id,
        hirer_type: 'owner',
        hirer_name: 'Harare Car Rentals',
        cell: '+263772223344',
        mileage_out: 30000,
        fuel_type: 'diesel',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('suv'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Harare Rep', id_number: '63-555555A00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Test Admin', id_number: '63-666666B00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(chkRes.status, 201);
  const { checklist } = (await chkRes.json()) as { checklist: ChecklistDetail };
  assert.equal(checklist.vehicle_id, receipt.vehicle_id);

  const updatedSubRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${receipt.id}`, { headers: { Cookie: adminCookie } }),
    env
  );
  assert.equal(updatedSubRes.status, 200);
  const { receipt: boundReceipt } = (await updatedSubRes.json()) as { receipt: SubhireReceipt };
  assert.equal(boundReceipt.checklist_id, checklist.id);
});
