import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import {
  evaluateChecklistVehicleMatch,
  toHarareYmd,
  type AuditLogEntry,
  type ChecklistDetail,
  type ChecklistSummary,
  type Driver,
  type ReportPreviewData,
  type TripDetail,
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

test('Checklist initiated from ongoing HIRE or ERRAND trip saves, binds trip & vehicle, and propagates to logs, directory, reports, and audit', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  const dRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        full_name: 'Tatenda Moyo',
        phone: '+263771234567',
        licence_number: 'ZW551100',
      }),
    }),
    env
  );
  assert.equal(dRes.status, 201);
  const { driver } = (await dRes.json()) as { driver: Driver };

  // Errand using a one-time (active = 0) vehicle without pre-saving in Vehicles directory
  const errandTripRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        new_vehicle: {
          reg_number: 'OT9988',
          vehicle_type: 'Sedan',
          vehicle_class: 'ECONOMY',
          make_model: 'Honda Fit',
          fuel_type: 'petrol',
          save_to_directory: false,
        },
        driver_id: driver.id,
        reason: 'Parts collection',
        destination: 'Msasa',
        mileage_out: 14000,
        fuel_out: '3/4',
        opening_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(errandTripRes.status, 201);
  const { trip: errandTrip } = (await errandTripRes.json()) as { trip: TripSummary };
  assert.equal(errandTrip.checklist_id, null);

  // Create checklist directly from the ongoing ERRAND trip, omitting body.vehicle_id so backend derives from trip_id
  const errandChkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_id: errandTrip.id,
        hirer_type: 'renter',
        hirer_name: 'Internal Errand - Parts collection',
        cell: '+263771234567',
        days: 1,
        mileage_out: 14000,
        fuel_type: 'petrol',
        fuel_out: '3/4',
        sketch: { ...createEmptySketch('sedan'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Tatenda Moyo', id_number: '63-112233A00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Test Admin', id_number: '63-445566B00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(errandChkRes.status, 201);
  const { checklist: errandChk } = (await errandChkRes.json()) as { checklist: ChecklistDetail };
  assert.equal(errandChk.trip_id, errandTrip.id);
  assert.equal(errandChk.vehicle_id, errandTrip.vehicle_id);

  // Checklists list immediately shows the saved & linked checklist
  const listRes = await app.fetch(
    new Request('http://localhost/api/checklists', { headers: { Cookie: adminCookie } }),
    env
  );
  assert.equal(listRes.status, 200);
  const { items: checklistItems } = (await listRes.json()) as { items: ChecklistSummary[] };
  const foundErrandChk = checklistItems.find((c) => c.id === errandChk.id);
  assert.ok(foundErrandChk);
  assert.equal(foundErrandChk.trip_id, errandTrip.id);

  // Trips list & trip detail reflect the bound checklist_id and linkedChecklists
  const tripsListRes = await app.fetch(
    new Request('http://localhost/api/trips', { headers: { Cookie: adminCookie } }),
    env
  );
  assert.equal(tripsListRes.status, 200);
  const { items: tripsList } = (await tripsListRes.json()) as { items: TripSummary[] };
  const listedErrand = tripsList.find((t) => t.id === errandTrip.id);
  assert.equal(listedErrand?.checklist_id, errandChk.id);
  assert.equal(listedErrand?.checklist_status, 'out');

  const tripDetailRes = await app.fetch(
    new Request(`http://localhost/api/trips/${errandTrip.id}`, { headers: { Cookie: adminCookie } }),
    env
  );
  assert.equal(tripDetailRes.status, 200);
  const tripDetail = (await tripDetailRes.json()) as TripDetail;
  assert.equal(tripDetail.trip.checklist_id, errandChk.id);
  assert.equal(tripDetail.linkedChecklists?.length, 1);
  assert.equal(tripDetail.linkedChecklists?.[0].id, errandChk.id);

  // Vehicle & Driver directory detail endpoints include checklist_id / trip_id links
  const vehDetailRes = await app.fetch(
    new Request(`http://localhost/api/vehicles/${errandTrip.vehicle_id}`, {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(vehDetailRes.status, 200);
  const vehDetail = (await vehDetailRes.json()) as {
    trips: Array<{ id: number; checklist_id: number | null; checklist_status: string | null }>;
    checklists: Array<{ id: number; trip_id: number | null }>;
  };
  assert.equal(vehDetail.trips[0]?.checklist_id, errandChk.id);
  assert.equal(vehDetail.trips[0]?.checklist_status, 'out');
  assert.equal(vehDetail.checklists[0]?.trip_id, errandTrip.id);

  const drvDetailRes = await app.fetch(
    new Request(`http://localhost/api/drivers/${driver.id}`, {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(drvDetailRes.status, 200);
  const drvDetail = (await drvDetailRes.json()) as {
    trips: Array<{ id: number; checklist_id: number | null; checklist_status: string | null }>;
  };
  assert.equal(drvDetail.trips[0]?.checklist_id, errandChk.id);

  // Reports preview includes linked checklist & linked trip columns
  const today = errandChk.hire_date;
  const tripsRepRes = await app.fetch(
    new Request(`http://localhost/api/reports/preview?from=${today}&to=${today}&type=all_trips`, {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(tripsRepRes.status, 200);
  const tripsRep = (await tripsRepRes.json()) as ReportPreviewData;
  assert.ok(String(tripsRep.rows[0]?.checklist ?? '').includes(`#${errandChk.id}`));

  const chkRepRes = await app.fetch(
    new Request(`http://localhost/api/reports/preview?from=${today}&to=${today}&type=checklists`, {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(chkRepRes.status, 200);
  const chkRep = (await chkRepRes.json()) as ReportPreviewData;
  assert.ok(String(chkRep.rows[0]?.linked_trip ?? '').includes(`Trip #${errandTrip.id}`));

  // Audit log stores trip_id + vehicle_id on CHECKLIST_CREATED
  const auditRes = await app.fetch(
    new Request('http://localhost/api/audit-log?action=CHECKLIST_CREATED', {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(auditRes.status, 200);
  const auditData = (await auditRes.json()) as { items: AuditLogEntry[] };
  assert.ok(auditData.items.some((a) => String(a.new_json ?? '').includes(`"trip_id":${errandTrip.id}`)));
});

test('Returning a hired vehicle saves the return trip first, matches the open renter checklist, and closes both cleanly', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');

  const dRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        full_name: 'Nyasha Dube',
        phone: '+263774440000',
        licence_number: 'ZW774400',
      }),
    }),
    env
  );
  const { driver } = (await dRes.json()) as { driver: Driver };

  const vRes = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        reg_number: 'RET1001',
        vehicle_type: 'Double Cab',
        make_model: 'Toyota Hilux',
        last_known_mileage: 41000,
      }),
    }),
    env
  );
  const { vehicle } = (await vRes.json()) as { vehicle: Vehicle };

  // Step 1: Create HIRE trip OUT first (no checklist yet)
  const outRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vehicle.id,
        driver_id: driver.id,
        client_name: 'Zimplats Holdings',
        days_hired: 4,
        expected_return_date: toHarareYmd(new Date(Date.now() + 4 * 86400_000)),
        mileage_out: 41000,
        fuel_out: 'Full',
        opening_checklist_by: 'Test Admin',
      }),
    }),
    env
  );
  assert.equal(outRes.status, 201);
  const { trip: hireTrip } = (await outRes.json()) as { trip: TripSummary };

  // Step 2: Create matching open renter checklist (simulating initiating checklist from ongoing hire trip)
  const chkRes = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_id: hireTrip.id,
        vehicle_id: vehicle.id,
        hirer_type: 'renter',
        hirer_name: 'Zimplats Holdings',
        cell: '+263778889900',
        days: 4,
        mileage_out: 41000,
        fuel_type: 'diesel',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('doublecab'), no_damage_out: true },
        signatures: {
          outRenter: { name: 'Zimplats Rep', id_number: '63-998877Z00', signature_data_url: TINY_PNG_DATA_URL },
          outCompany: { name: 'Test Admin', id_number: '63-112233A00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: SAMPLE_ITEMS,
      }),
    }),
    env
  );
  assert.equal(chkRes.status, 201);
  const { checklist } = (await chkRes.json()) as { checklist: ChecklistDetail };

  // Verify strict 5-rule matcher matches this renter checklist for the open HIRE trip
  const matchCheck = evaluateChecklistVehicleMatch(checklist, {
    expectedHirerType: 'renter',
    partyName: hireTrip.client_name ?? '',
    regNumber: hireTrip.reg_number,
    vehicleType: hireTrip.vehicle_type,
    logDateYmd: toHarareYmd(hireTrip.out_at),
  });
  assert.equal(matchCheck.matched, true);

  // Step 3: Save Return Trip FIRST (simulating clicking Return Checklist on TripInForm)
  const inRes = await app.fetch(
    new Request(`http://localhost/api/trips/${hireTrip.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mileage_in: 41450,
        fuel_in: '3/4',
        closing_checklist_by: 'Test Admin',
        notes: 'Returned in good order',
      }),
    }),
    env
  );
  assert.equal(inRes.status, 200);
  const { trip: closedTrip } = (await inRes.json()) as { trip: TripSummary };
  assert.equal(closedTrip.status, 'CLOSED');
  assert.equal(closedTrip.mileage_in, 41450);
  assert.equal(closedTrip.checklist_id, checklist.id);

  // Step 4: Immediately close matching checklist pre-populated from return values
  const completeRes = await app.fetch(
    new Request(`http://localhost/api/checklists/${checklist.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mileage_in: 41450,
        fuel_in: '3/4',
        sketch: { ...createEmptySketch('doublecab'), no_damage_out: true, no_damage_in: true },
        signatures: {
          inRenter: { name: 'Zimplats Rep', id_number: '63-998877Z00', signature_data_url: TINY_PNG_DATA_URL },
          inCompany: { name: 'Test Admin', id_number: '63-112233A00', signature_data_url: TINY_PNG_DATA_URL },
        },
        items: [
          {
            id: checklist.items[0].id,
            value_in: { choice: 'tick' },
            note: 'Checked on return',
          },
        ],
      }),
    }),
    env
  );
  assert.equal(completeRes.status, 200);
  const { checklist: completedChk } = (await completeRes.json()) as { checklist: ChecklistDetail };
  assert.equal(completedChk.status, 'completed');
  assert.equal(completedChk.trip_id, hireTrip.id);
  assert.equal(completedChk.mileage_in, 41450);

  // Verify TripDetail now reflects CLOSED trip + completed checklist status
  const finalTripDetailRes = await app.fetch(
    new Request(`http://localhost/api/trips/${hireTrip.id}`, { headers: { Cookie: adminCookie } }),
    env
  );
  const finalTripDetail = (await finalTripDetailRes.json()) as TripDetail;
  assert.equal(finalTripDetail.trip.status, 'CLOSED');
  assert.equal(finalTripDetail.trip.checklist_status, 'completed');
  assert.equal(finalTripDetail.linkedChecklists?.[0]?.status, 'completed');
});
