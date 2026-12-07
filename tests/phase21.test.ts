import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import type {
  AnnouncementItem,
  MentionableUser,
  NotificationRecord,
  OccurrenceBookBatchConfirmResult,
  OccurrenceBookEntry,
  VehicleNightLogRecord,
  VehicleNightLogTemplateRow,
} from '../src/shared/types';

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

async function createStaffUser(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  adminCookie: string,
  payload: {
    username: string;
    full_name: string;
    role: 'DRIVER' | 'SUPERVISOR' | 'FLEET_MANAGER';
    pin: string;
  }
): Promise<{ cookie: string; userId: number }> {
  const createRes = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify(payload),
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const data = (await createRes.json()) as { user: { id: number } };
  const cookie = await loginAndChangePin(app, env, payload.username, payload.pin, `${payload.pin}99`);
  return { cookie, userId: data.user.id };
}

async function createVehicle(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  cookie: string,
  reg: string,
  makeModel: string
): Promise<number> {
  const res = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        reg_number: reg,
        vehicle_type: 'Sedan',
        make_model: makeModel,
        condition: 'Good',
        last_known_mileage: 25000,
      }),
    }),
    env
  );
  assert.equal(res.status, 201);
  const data = (await res.json()) as { vehicle: { id: number } };
  return data.vehicle.id;
}

async function createDriverRecord(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  cookie: string,
  fullName: string,
  licenceNumber: string
): Promise<number> {
  const res = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        full_name: fullName,
        phone: '+263771000111',
        licence_number: licenceNumber,
        licence_expiry: '2029-12-31',
      }),
    }),
    env
  );
  assert.equal(res.status, 201);
  const data = (await res.json()) as { driver: { id: number } };
  return data.driver.id;
}

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('Phase 21A: Announcements photo upload validation, @user tag alerts, broadcast alerts, and strict tenant isolation', async () => {
  const { env } = createTestEnv();
  const app = createApp();
  const admin1Cookie = await loginAndChangePin(app, env, 'admin', '1234', '5678');

  const sup1 = await createStaffUser(app, env, admin1Cookie, {
    username: 'sup_one',
    full_name: 'Rudo Supervisor',
    role: 'SUPERVISOR',
    pin: '2222',
  });
  const fm1 = await createStaffUser(app, env, admin1Cookie, {
    username: 'fm_one',
    full_name: 'Tinashe Manager',
    role: 'FLEET_MANAGER',
    pin: '3333',
  });
  const drvTagged = await createStaffUser(app, env, admin1Cookie, {
    username: 'drv_tag',
    full_name: 'Chipo Driver',
    role: 'DRIVER',
    pin: '4444',
  });
  const drvUntagged = await createStaffUser(app, env, admin1Cookie, {
    username: 'drv_other',
    full_name: 'Farai Driver',
    role: 'DRIVER',
    pin: '5555',
  });

  // Separate tenant 2 admin who must never be tagged or notified
  const t2 = await signupTenant(app, env, {
    company_name: 'ZimFleet Rentals',
    full_name: 'Tenant Two Admin',
    username: 't2_admin',
    pin: '7777',
  });

  // Mentionable users list strictly stays in Tenant 1
  const mentionRes = await app.fetch(
    new Request('http://localhost/api/announcements/mentionable-users', {
      headers: { Cookie: drvUntagged.cookie },
    }),
    env
  );
  assert.equal(mentionRes.status, 200);
  const mentionData = (await mentionRes.json()) as { items: MentionableUser[] };
  assert.equal(
    mentionData.items.some((u) => u.id === t2.userId || u.username === 't2_admin'),
    false
  );
  assert.equal(
    mentionData.items.some((u) => u.id === drvTagged.userId),
    true
  );

  // Reject unsafe SVG attachment
  const svgRejectRes = await app.fetch(
    new Request('http://localhost/api/announcements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        title: 'Bad image',
        body: 'Testing image validation',
        images: ['data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='],
      }),
    }),
    env
  );
  assert.equal(svgRejectRes.status, 400);

  // Reject more than 4 photos
  const tooManyRes = await app.fetch(
    new Request('http://localhost/api/announcements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        title: 'Too many photos',
        body: 'Testing 5 photos limit',
        images: [TINY_PNG, TINY_PNG, TINY_PNG, TINY_PNG, TINY_PNG],
      }),
    }),
    env
  );
  assert.equal(tooManyRes.status, 400);

  // Create announcement with photo + @drv_tag mention + spoofed cross-tenant ID in tagged_user_ids
  const createRes = await app.fetch(
    new Request('http://localhost/api/announcements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        title: 'Bay 2 Fuel Inspection',
        body: 'Please review @drv_tag and also ignore @t2_admin immediately.',
        priority: 'IMPORTANT',
        pinned: true,
        images: [TINY_PNG],
        tagged_user_ids: [drvTagged.userId, t2.userId],
      }),
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const createdData = (await createRes.json()) as { announcement: AnnouncementItem };
  assert.equal(createdData.announcement.images.length, 1);
  assert.equal(createdData.announcement.images[0], TINY_PNG);
  assert.deepEqual(createdData.announcement.tagged_user_ids, [drvTagged.userId]);

  // Tagged driver received HIGH-priority ANNOUNCEMENT_TAG notification (and no duplicate ANNOUNCEMENT_PUBLISHED)
  const taggedNotifRes = await app.fetch(
    new Request('http://localhost/api/notifications', {
      headers: { Cookie: drvTagged.cookie },
    }),
    env
  );
  assert.equal(taggedNotifRes.status, 200);
  const taggedNotifs = (await taggedNotifRes.json()) as { items: NotificationRecord[] };
  assert.equal(taggedNotifs.items.filter((n) => n.event_type === 'ANNOUNCEMENT_TAG').length, 1);
  assert.equal(
    taggedNotifs.items.find((n) => n.event_type === 'ANNOUNCEMENT_TAG')?.priority,
    'HIGH'
  );
  assert.equal(
    taggedNotifs.items.filter((n) => n.event_type === 'ANNOUNCEMENT_PUBLISHED').length,
    0
  );

  // Untagged driver, supervisor, and fleet manager all received ANNOUNCEMENT_PUBLISHED broadcast, NOT ANNOUNCEMENT_TAG
  for (const cookie of [drvUntagged.cookie, sup1.cookie, fm1.cookie]) {
    const res = await app.fetch(
      new Request('http://localhost/api/notifications', { headers: { Cookie: cookie } }),
      env
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as { items: NotificationRecord[] };
    assert.equal(data.items.filter((n) => n.event_type === 'ANNOUNCEMENT_TAG').length, 0);
    assert.equal(data.items.filter((n) => n.event_type === 'ANNOUNCEMENT_PUBLISHED').length, 1);
  }

  // Publisher (admin1) did not spam self
  const admin1NotifRes = await app.fetch(
    new Request('http://localhost/api/notifications', { headers: { Cookie: admin1Cookie } }),
    env
  );
  const admin1Notifs = (await admin1NotifRes.json()) as { items: NotificationRecord[] };
  assert.equal(
    admin1Notifs.items.filter(
      (n) => n.event_type === 'ANNOUNCEMENT_PUBLISHED' || n.event_type === 'ANNOUNCEMENT_TAG'
    ).length,
    0
  );

  // Tenant 2 admin received ZERO notifications from Tenant 1
  const t2NotifRes = await app.fetch(
    new Request('http://localhost/api/notifications', { headers: { Cookie: t2.cookie } }),
    env
  );
  const t2Notifs = (await t2NotifRes.json()) as { items: NotificationRecord[] };
  assert.equal(t2Notifs.items.length, 0);

  // Driver replies tagging @fm_one by username; ONLY fm1 receives the reply tag alert
  const replyRes = await app.fetch(
    new Request(`http://localhost/api/announcements/${createdData.announcement.id}/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: drvUntagged.cookie },
      body: JSON.stringify({
        body: 'Confirming receipt @fm_one, please check pump #2.',
      }),
    }),
    env
  );
  assert.equal(replyRes.status, 201);
  const replyData = (await replyRes.json()) as { reply: { tagged_user_ids: number[] } };
  assert.deepEqual(replyData.reply.tagged_user_ids, [fm1.userId]);

  const fmAfterReplyRes = await app.fetch(
    new Request('http://localhost/api/notifications', { headers: { Cookie: fm1.cookie } }),
    env
  );
  const fmAfterReply = (await fmAfterReplyRes.json()) as { items: NotificationRecord[] };
  assert.equal(fmAfterReply.items.filter((n) => n.event_type === 'ANNOUNCEMENT_TAG').length, 1);

  const supAfterReplyRes = await app.fetch(
    new Request('http://localhost/api/notifications', { headers: { Cookie: sup1.cookie } }),
    env
  );
  const supAfterReply = (await supAfterReplyRes.json()) as { items: NotificationRecord[] };
  assert.equal(supAfterReply.items.filter((n) => n.event_type === 'ANNOUNCEMENT_TAG').length, 0);

  // Drivers remain forbidden from triggering management overdue checks
  const drvOverdueRes = await app.fetch(
    new Request('http://localhost/api/notifications/check-overdue', {
      method: 'POST',
      headers: { Cookie: drvTagged.cookie },
    }),
    env
  );
  assert.equal(drvOverdueRes.status, 403);
});

test('Phase 21B: Occurrence Book batch confirmation and Mark All Read & Checked with tenant/role enforcement', async () => {
  const { env } = createTestEnv();
  const app = createApp();
  const admin1Cookie = await loginAndChangePin(app, env, 'admin', '1234', '5678');

  const sup1 = await createStaffUser(app, env, admin1Cookie, {
    username: 'sup_ob',
    full_name: 'OB Supervisor',
    role: 'SUPERVISOR',
    pin: '2222',
  });

  const t2 = await signupTenant(app, env, {
    company_name: 'Harare Motors',
    full_name: 'Harare Admin',
    username: 'harare_admin',
    pin: '7777',
  });

  // Create 3 OB entries in Tenant 1 and 1 in Tenant 2
  const t1Entries: OccurrenceBookEntry[] = [];
  for (let i = 1; i <= 3; i++) {
    const res = await app.fetch(
      new Request('http://localhost/api/occurrence-book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sup1.cookie },
        body: JSON.stringify({ report_text: `Gate security shift log #${i}` }),
      }),
      env
    );
    assert.equal(res.status, 201);
    const data = (await res.json()) as { entry: OccurrenceBookEntry };
    t1Entries.push(data.entry);
  }

  const t2Create = await app.fetch(
    new Request('http://localhost/api/occurrence-book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t2.cookie },
      body: JSON.stringify({ report_text: 'Tenant 2 gate handover report' }),
    }),
    env
  );
  assert.equal(t2Create.status, 201);

  // Supervisor cannot batch-confirm (ADMIN only)
  const supBatchRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book/confirm-read-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup1.cookie },
      body: JSON.stringify({ entry_ids: [t1Entries[0].id] }),
    }),
    env
  );
  assert.equal(supBatchRes.status, 403);

  // Tenant 2 admin cannot confirm Tenant 1 entry IDs
  const crossTenantRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book/confirm-read-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t2.cookie },
      body: JSON.stringify({ entry_ids: [t1Entries[0].id] }),
    }),
    env
  );
  assert.equal(crossTenantRes.status, 404);

  // Admin 1 confirms selected batch (entries 1 and 2)
  const selectedRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book/confirm-read-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({ entry_ids: [t1Entries[0].id, t1Entries[1].id] }),
    }),
    env
  );
  assert.equal(selectedRes.status, 200);
  const selectedData = (await selectedRes.json()) as OccurrenceBookBatchConfirmResult;
  assert.equal(selectedData.updatedCount, 2);
  assert.equal(selectedData.entries.every((e) => e.read_confirmed === true), true);

  // Pending count in Tenant 1 should now be 1
  const listMidRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book', { headers: { Cookie: admin1Cookie } }),
    env
  );
  const listMidData = (await listMidRes.json()) as {
    items: OccurrenceBookEntry[];
    pendingCount: number;
  };
  assert.equal(listMidData.pendingCount, 1);

  // Admin 1 runs "Mark All Read & Checked" (empty body) -> confirms entry #3 only, does NOT touch Tenant 2
  const markAllRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book/confirm-read-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({}),
    }),
    env
  );
  assert.equal(markAllRes.status, 200);
  const markAllData = (await markAllRes.json()) as OccurrenceBookBatchConfirmResult;
  assert.equal(markAllData.updatedCount, 1);
  assert.equal(markAllData.entries[0].id, t1Entries[2].id);

  const listAfterT1 = await app.fetch(
    new Request('http://localhost/api/occurrence-book', { headers: { Cookie: admin1Cookie } }),
    env
  );
  const listAfterT1Data = (await listAfterT1.json()) as { pendingCount: number };
  assert.equal(listAfterT1Data.pendingCount, 0);

  // Tenant 2 OB entry remains unconfirmed
  const listT2 = await app.fetch(
    new Request('http://localhost/api/occurrence-book', { headers: { Cookie: t2.cookie } }),
    env
  );
  const listT2Data = (await listT2.json()) as {
    items: OccurrenceBookEntry[];
    pendingCount: number;
  };
  assert.equal(listT2Data.pendingCount, 1);
  assert.equal(listT2Data.items[0].read_confirmed, false);
});

test('Phase 21C: Night Log trip detection, yard selection without Yes/No marks, and key fleet stats', async () => {
  const { env } = createTestEnv();
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '5678');

  const sup = await createStaffUser(app, env, adminCookie, {
    username: 'sup_yard',
    full_name: 'Yard Supervisor',
    role: 'SUPERVISOR',
    pin: '2222',
  });

  // Create 4 vehicles and 2 drivers
  const vHireId = await createVehicle(app, env, adminCookie, 'AEW 5565', 'Toyota Hilux');
  const vErrandId = await createVehicle(app, env, adminCookie, 'AGB 2044', 'Nissan NP200');
  const vYardLockedId = await createVehicle(app, env, adminCookie, 'AFK 9012', 'Toyota Corolla');
  const vYardUnlockedId = await createVehicle(app, env, adminCookie, 'AFK 9013', 'Honda Fit');
  const vRemovedId = await createVehicle(app, env, adminCookie, 'AFK 9014', 'Mazda Demio');

  const driver1Id = await createDriverRecord(app, env, adminCookie, 'John Moyo', 'DL-1001');
  const driver2Id = await createDriverRecord(app, env, adminCookie, 'Grace Sibanda', 'DL-1002');

  // Record OPEN Hire on AEW 5565
  const hireTripRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vHireId,
        driver_id: driver1Id,
        client_name: 'Acme Mining',
        expected_return_date: '2026-12-30',
        mileage_out: 25100,
        fuel_out: '3/4',
        opening_checklist_by: 'Admin Tester',
      }),
    }),
    env
  );
  assert.equal(hireTripRes.status, 201);
  const hireTripId = ((await hireTripRes.json()) as { trip: { id: number } }).trip.id;

  // Record OPEN Errand on AGB 2044
  const errandTripRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        vehicle_id: vErrandId,
        driver_id: driver2Id,
        destination: 'Airport Cargo',
        reason: 'Parts collection',
        mileage_out: 25200,
        fuel_out: '1/2',
      }),
    }),
    env
  );
  assert.equal(errandTripRes.status, 201);
  const errandTripId = ((await errandTripRes.json()) as { trip: { id: number } }).trip.id;

  // Fetch template -> verify AEW 5565 & AGB 2044 carry open trip labels
  const tplRes = await app.fetch(
    new Request('http://localhost/api/night-logs/template', {
      headers: { Cookie: sup.cookie },
    }),
    env
  );
  assert.equal(tplRes.status, 200);
  const tplData = (await tplRes.json()) as { vehicles: VehicleNightLogTemplateRow[] };
  assert.equal(tplData.vehicles.length, 5);

  const hireTpl = tplData.vehicles.find((v) => v.vehicle_id === vHireId);
  const errandTpl = tplData.vehicles.find((v) => v.vehicle_id === vErrandId);
  const yardTpl = tplData.vehicles.find((v) => v.vehicle_id === vYardLockedId);

  assert.equal(hireTpl?.open_trip_type, 'HIRE');
  assert.equal(hireTpl?.open_trip_id, hireTripId);
  assert.equal(hireTpl?.open_trip_label, 'AEW 5565 out on Hire');

  assert.equal(errandTpl?.open_trip_type, 'ERRAND');
  assert.equal(errandTpl?.open_trip_id, errandTripId);
  assert.equal(errandTpl?.open_trip_label, 'AGB 2044 out on Errands');

  assert.equal(yardTpl?.open_trip_type, null);
  assert.equal(yardTpl?.open_trip_label, null);

  // Attempting to mark BOTH Wheel Covers and Wheel Caps on any vehicle must be rejected (400)
  const bothWheelRes = await app.fetch(
    new Request('http://localhost/api/night-logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie },
      body: JSON.stringify({
        entries: [
          {
            vehicle_id: vYardLockedId,
            in_yard: true,
            doors_locked: true,
            car_radio: 'Available',
            spare_wheel: 'Available',
            wheel_covers_all: true,
            wheel_covers_count: 4,
            wheel_caps_all: false,
            wheel_caps_count: 2,
          },
        ],
      }),
    }),
    env
  );
  assert.equal(bothWheelRes.status, 400);

  // Submit night log:
  // - Hire & Errand vehicles marked in_yard: false (even if a client erroneously sends doors_locked: true, server strips to null)
  // - vRemovedId explicitly removed from yard (in_yard: false, NOT_ON_YARD) -> no Yes/No or Available/N/A marks!
  // - vYardLockedId uses Wheel Covers only (no Wheel Caps); vYardUnlockedId uses Wheel Caps only (no Wheel Covers)
  const submitRes = await app.fetch(
    new Request('http://localhost/api/night-logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie },
      body: JSON.stringify({
        notes: 'Evening security lockup complete',
        entries: [
          {
            vehicle_id: vHireId,
            in_yard: false,
            trip_status: 'OUT_ON_HIRE',
            trip_id: hireTripId,
            doors_locked: true, // Should be sanitized to null server-side
            car_radio: 'Available',
            spare_wheel: 'Available',
            wheel_covers_all: true,
            wheel_caps_all: true,
            remarks: 'AEW 5565 out on Hire',
          },
          {
            vehicle_id: vErrandId,
            in_yard: false,
            trip_status: 'OUT_ON_ERRAND',
            trip_id: errandTripId,
            remarks: 'AGB 2044 out on Errands',
          },
          {
            vehicle_id: vRemovedId,
            in_yard: false,
            trip_status: 'NOT_ON_YARD',
            doors_locked: false, // Should be sanitized to null server-side
            remarks: 'At workshop for body polish',
          },
          {
            vehicle_id: vYardLockedId,
            in_yard: true,
            doors_locked: true,
            car_radio: 'Available',
            spare_wheel: 'Available',
            wheel_covers_all: true,
            wheel_covers_count: 4,
            remarks: 'Bay 1',
          },
          {
            vehicle_id: vYardUnlockedId,
            in_yard: true,
            doors_locked: false,
            car_radio: 'Available',
            spare_wheel: 'N/A',
            wheel_caps_all: false,
            wheel_caps_count: 2,
            remarks: 'Driver side lock stiff',
          },
        ],
      }),
    }),
    env
  );
  assert.equal(submitRes.status, 201);
  const submitData = (await submitRes.json()) as { log: VehicleNightLogRecord };
  const log = submitData.log;

  assert.equal(log.submitted_by_name, 'Yard Supervisor');
  assert.equal(log.total_fleet, 5);
  assert.equal(log.vehicles_in_yard, 2);
  assert.equal(log.vehicles_out_on_trip, 2);
  assert.equal(log.vehicles_unlocked, 1);

  const hireEntry = log.entries.find((e) => e.vehicle_id === vHireId)!;
  const errandEntry = log.entries.find((e) => e.vehicle_id === vErrandId)!;
  const removedEntry = log.entries.find((e) => e.vehicle_id === vRemovedId)!;
  const lockedEntry = log.entries.find((e) => e.vehicle_id === vYardLockedId)!;
  const unlockedEntry = log.entries.find((e) => e.vehicle_id === vYardUnlockedId)!;

  for (const nonYard of [hireEntry, errandEntry, removedEntry]) {
    assert.equal(nonYard.in_yard, false);
    assert.equal(nonYard.doors_locked, null);
    assert.equal(nonYard.car_radio, null);
    assert.equal(nonYard.spare_wheel, null);
    assert.equal(nonYard.wheel_covers_all, null);
    assert.equal(nonYard.wheel_covers_count, null);
    assert.equal(nonYard.wheel_caps_all, null);
    assert.equal(nonYard.wheel_caps_count, null);
  }
  assert.equal(hireEntry.trip_status, 'OUT_ON_HIRE');
  assert.equal(errandEntry.trip_status, 'OUT_ON_ERRAND');
  assert.equal(removedEntry.trip_status, 'NOT_ON_YARD');

  assert.equal(lockedEntry.in_yard, true);
  assert.equal(lockedEntry.wheel_covers_all, true);
  assert.equal(lockedEntry.wheel_covers_count, 4);
  assert.equal(lockedEntry.wheel_caps_all, null);
  assert.equal(lockedEntry.wheel_caps_count, null);

  assert.equal(unlockedEntry.in_yard, true);
  assert.equal(unlockedEntry.doors_locked, false);
  assert.equal(unlockedEntry.wheel_covers_all, null);
  assert.equal(unlockedEntry.wheel_covers_count, null);
  assert.equal(unlockedEntry.wheel_caps_all, false);
  assert.equal(unlockedEntry.wheel_caps_count, 2);
});

test('Phase 21D: Pre-Phase 21 legacy database runtime migration preserves data and supports nullable night-log entries & announcement images/tags', async () => {
  const { db, env } = createTestEnv();

  // Downgrade only the four Phase 21-enhanced tables back to their Phase 20 DDL
  await db.exec(`
    DROP TRIGGER IF EXISTS trg_night_log_entries_tenant_match_ins;
    DROP TRIGGER IF EXISTS trg_night_log_entries_tenant_match_upd;
    DROP TABLE IF EXISTS announcement_reactions;
    DROP TABLE IF EXISTS announcement_replies;
    DROP TABLE IF EXISTS announcements;
    DROP TABLE IF EXISTS vehicle_night_log_entries;
    DROP TABLE IF EXISTS vehicle_night_logs;

    CREATE TABLE vehicle_night_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      log_date TEXT NOT NULL,
      logged_at TEXT NOT NULL,
      submitted_by_user_id INTEGER NOT NULL,
      submitted_by_name TEXT NOT NULL,
      vehicle_count INTEGER NOT NULL DEFAULT 0,
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(tenant_id, log_date)
    );
    CREATE TABLE vehicle_night_log_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      night_log_id INTEGER NOT NULL REFERENCES vehicle_night_logs(id) ON DELETE CASCADE,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id),
      reg_number TEXT NOT NULL,
      make_model TEXT NOT NULL,
      doors_locked INTEGER NOT NULL,
      car_radio TEXT NOT NULL,
      spare_wheel TEXT NOT NULL,
      wheel_covers_all INTEGER NOT NULL DEFAULT 1,
      wheel_covers_count INTEGER,
      wheel_caps_all INTEGER NOT NULL DEFAULT 1,
      wheel_caps_count INTEGER,
      remarks TEXT NOT NULL DEFAULT '',
      UNIQUE(night_log_id, vehicle_id)
    );
    CREATE TABLE announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'NORMAL',
      pinned INTEGER NOT NULL DEFAULT 0,
      share_count INTEGER NOT NULL DEFAULT 0,
      created_by_user_id INTEGER NOT NULL,
      created_by_name TEXT NOT NULL,
      created_by_role TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE announcement_replies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      author_name TEXT NOT NULL,
      author_role TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE announcement_reactions (
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      announcement_id INTEGER NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      reaction TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (announcement_id, user_id)
    );
  `);

  // Seed legacy data directly into old tables before ensureInitialSeed upgrades them
  await db
    .prepare(
      `INSERT INTO users (id, tenant_id, username, full_name, role, pin_hash, must_change_pin)
       VALUES (1, 1, 'admin', 'Legacy Admin', 'ADMIN', 'hash', 0)`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO vehicles (id, tenant_id, reg_number, vehicle_type, vehicle_class, make_model)
       VALUES (1, 1, 'OLD 1001', 'Pickup', 'HEAVY', 'Toyota Hilux')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO vehicle_night_logs (id, tenant_id, log_date, logged_at, submitted_by_user_id, submitted_by_name, vehicle_count)
       VALUES (1, 1, '2026-12-01', '2026-12-01T18:30:00Z', 1, 'Legacy Admin', 1)`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO vehicle_night_log_entries (tenant_id, night_log_id, vehicle_id, reg_number, make_model, doors_locked, car_radio, spare_wheel)
       VALUES (1, 1, 1, 'OLD 1001', 'Toyota Hilux', 1, 'Available', 'Available')`
    )
    .run();
  await db
    .prepare(
      `INSERT INTO announcements (id, tenant_id, title, body, created_by_user_id, created_by_name, created_by_role)
       VALUES (1, 1, 'Legacy Notice', 'Old notice body', 1, 'Legacy Admin', 'ADMIN')`
    )
    .run();

  // Trigger runtime migration inside ensureInitialSeed
  await ensureInitialSeed(db, env);

  // Verify legacy night-log entry survived AND nullable non-yard insert succeeds
  const oldLog = await db
    .prepare(`SELECT total_fleet, vehicles_in_yard FROM vehicle_night_logs WHERE id = 1`)
    .first<{ total_fleet: number; vehicles_in_yard: number }>();
  assert.ok(oldLog !== null);

  await db
    .prepare(
      `INSERT INTO vehicle_night_logs (id, tenant_id, log_date, logged_at, submitted_by_user_id, submitted_by_name, vehicle_count, total_fleet, vehicles_in_yard, vehicles_out_on_trip, vehicles_unlocked)
       VALUES (2, 1, '2026-12-02', '2026-12-02T18:30:00Z', 1, 'Legacy Admin', 0, 1, 0, 1, 0)`
    )
    .run();

  await db
    .prepare(
      `INSERT INTO vehicle_night_log_entries (tenant_id, night_log_id, vehicle_id, reg_number, make_model, in_yard, trip_status, doors_locked, car_radio, spare_wheel, wheel_covers_all, wheel_caps_all)
       VALUES (1, 2, 1, 'OLD 1001', 'Toyota Hilux', 0, 'OUT_ON_HIRE', NULL, NULL, NULL, NULL, NULL)`
    )
    .run();

  const migratedAnn = await db
    .prepare(`SELECT images_json, tagged_user_ids_json FROM announcements WHERE id = 1`)
    .first<{ images_json: string; tagged_user_ids_json: string }>();
  assert.equal(migratedAnn?.images_json, '[]');
  assert.equal(migratedAnn?.tagged_user_ids_json, '[]');
});
