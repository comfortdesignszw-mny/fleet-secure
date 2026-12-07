import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { getNightLogReminderStatusForTenant } from '../src/server/nightLogs';
import { checkAndNotifyNightLogReminder } from '../src/server/notifications';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import {
  toHarareYmd,
  type AnnouncementItem,
  type NotificationRecord,
  type OccurrenceBookEntry,
  type VehicleNightLogRecord,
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
): Promise<{ cookie: string; tenantId: number }> {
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
  const data = (await res.json()) as { user: { tenant_id: number } };
  return { cookie, tenantId: data.user.tenant_id };
}

async function createStaffUser(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  adminCookie: string,
  payload: { username: string; full_name: string; role: 'DRIVER' | 'SUPERVISOR' | 'FLEET_MANAGER'; pin: string }
): Promise<string> {
  const createRes = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify(payload),
    }),
    env
  );
  assert.equal(createRes.status, 201);
  return loginAndChangePin(app, env, payload.username, payload.pin, `${payload.pin}99`);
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
  const body = (await res.json()) as { vehicle: { id: number } };
  return body.vehicle.id;
}

test('Daily Vehicle Night Log: strict RBAC, directory lookup, custom wheel counts, and 18:00-20:00 SUPERVISOR-only reminder', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();

  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '987654');
  const supervisorCookie = await createStaffUser(app, env, adminCookie, {
    username: 'sec.sup',
    full_name: 'Tariro Security Supervisor',
    role: 'SUPERVISOR',
    pin: '4321',
  });
  const fleetCookie = await createStaffUser(app, env, adminCookie, {
    username: 'fleet.mgr',
    full_name: 'Chipo Fleet Manager',
    role: 'FLEET_MANAGER',
    pin: '5432',
  });
  const driverCookie = await createStaffUser(app, env, adminCookie, {
    username: 'drv.one',
    full_name: 'Tinashe Driver',
    role: 'DRIVER',
    pin: '6543',
  });

  // Create tenant 1 vehicle and tenant 2 vehicle for strict multi-tenant test
  const v1Id = await createVehicle(app, env, adminCookie, 'AEF 1001', 'Toyota Corolla');
  const v2Id = await createVehicle(app, env, adminCookie, 'AEF 1002', 'Hilux GD6');
  const tenant2 = await signupTenant(app, env, {
    company_name: 'Tenant Two Mobility',
    full_name: 'Tenant Two Admin',
    username: 't2admin',
    pin: '778899',
  });
  const t2VehicleId = await createVehicle(app, env, tenant2.cookie, 'ZZZ 9999', 'Honda Fit');

  // DRIVER & FLEET_MANAGER must NOT see/access Daily Vehicle Night Log
  for (const forbiddenCookie of [driverCookie, fleetCookie]) {
    const tplForb = await app.fetch(
      new Request('http://localhost/api/night-logs/template', {
        headers: { Cookie: forbiddenCookie },
      }),
      env
    );
    assert.equal(tplForb.status, 403);

    const listForb = await app.fetch(
      new Request('http://localhost/api/night-logs', {
        headers: { Cookie: forbiddenCookie },
      }),
      env
    );
    assert.equal(listForb.status, 403);
  }

  // SUPERVISOR loads template -> sees only tenant 1 vehicles (not tenant 2's)
  const tplRes = await app.fetch(
    new Request('http://localhost/api/night-logs/template', {
      headers: { Cookie: supervisorCookie },
    }),
    env
  );
  assert.equal(tplRes.status, 200);
  const tplJson = (await tplRes.json()) as {
    vehicles: Array<{ vehicle_id: number; reg_number: string }>;
  };
  assert.equal(tplJson.vehicles.length, 2);
  assert.ok(!tplJson.vehicles.some((v) => v.vehicle_id === t2VehicleId));

  // Cross-tenant vehicle submission fails
  const crossRes = await app.fetch(
    new Request('http://localhost/api/night-logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supervisorCookie },
      body: JSON.stringify({
        entries: [
          {
            vehicle_id: t2VehicleId,
            doors_locked: true,
            car_radio: 'Available',
            spare_wheel: 'Available',
            wheel_covers_all: true,
            wheel_covers_count: 4,
            wheel_caps_all: true,
            wheel_caps_count: 4,
          },
        ],
      }),
    }),
    env
  );
  assert.equal(crossRes.status, 404);

  // Test 18:00-20:00 Harare supervisor-only reminder BEFORE today's log is submitted
  // Harare is UTC+2:
  // 17:55 Harare = 15:55 UTC (outside window -> 0 notifications)
  // 18:30 Harare = 16:30 UTC (inside window -> notifies SUPERVISOR only!)
  // 20:05 Harare = 18:05 UTC (outside window -> 0 notifications)
  const todayHarare = toHarareYmd(new Date());
  const beforeWindow = new Date(`${todayHarare}T15:55:00.000Z`);
  const inWindow = new Date(`${todayHarare}T16:30:00.000Z`);
  const inWindowLater = new Date(`${todayHarare}T16:45:00.000Z`);
  const afterWindow = new Date(`${todayHarare}T18:05:00.000Z`);

  const beforeRes = await checkAndNotifyNightLogReminder(db, { tenantId: 1, now: beforeWindow });
  assert.equal(beforeRes.newlyNotified, 0);

  const afterRes = await checkAndNotifyNightLogReminder(db, { tenantId: 1, now: afterWindow });
  assert.equal(afterRes.newlyNotified, 0);

  const inStatusBefore = await getNightLogReminderStatusForTenant(db, 1, 'SUPERVISOR', inWindow);
  assert.equal(inStatusBefore.inWindow, true);
  assert.equal(inStatusBefore.hasTodayLog, false);
  assert.equal(inStatusBefore.shouldRemindSupervisor, true);

  const adminStatusBefore = await getNightLogReminderStatusForTenant(db, 1, 'ADMIN', inWindow);
  assert.equal(adminStatusBefore.shouldRemindSupervisor, false);

  const inRes = await checkAndNotifyNightLogReminder(db, { tenantId: 1, now: inWindow });
  assert.equal(inRes.newlyNotified, 1);

  // Idempotent duplicate check in same window
  const dupRes = await checkAndNotifyNightLogReminder(db, { tenantId: 1, now: inWindowLater });
  assert.equal(dupRes.newlyNotified, 0);

  // Verify ONLY SUPERVISOR received NIGHT_LOG_REMINDER (not Admin, Fleet Manager, or Driver)
  const supInboxRes = await app.fetch(
    new Request('http://localhost/api/notifications', {
      headers: { Cookie: supervisorCookie },
    }),
    env
  );
  const supInbox = (await supInboxRes.json()) as { items: NotificationRecord[] };
  assert.equal(
    supInbox.items.filter((n) => n.event_type === 'NIGHT_LOG_REMINDER').length,
    1
  );

  const adminInboxRes = await app.fetch(
    new Request('http://localhost/api/notifications', {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  const adminInbox = (await adminInboxRes.json()) as { items: NotificationRecord[] };
  assert.equal(
    adminInbox.items.filter((n) => n.event_type === 'NIGHT_LOG_REMINDER').length,
    0
  );

  // SUPERVISOR submits today's Daily Vehicle Night Log
  // (v1 uses Wheel Covers -> no Wheel Caps; v2 uses Wheel Caps -> no Wheel Covers)
  const postRes = await app.fetch(
    new Request('http://localhost/api/night-logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supervisorCookie },
      body: JSON.stringify({
        notes: 'All yard gates locked and lights checked',
        entries: [
          {
            vehicle_id: v1Id,
            doors_locked: true,
            car_radio: 'Available',
            spare_wheel: 'Available',
            wheel_covers_all: true,
            wheel_covers_count: 4,
            remarks: 'Clean and parked in Bay 2',
          },
          {
            vehicle_id: v2Id,
            doors_locked: false,
            car_radio: 'N/A',
            spare_wheel: 'Available',
            wheel_caps_all: false,
            wheel_caps_count: 2,
            remarks: '2 wheel caps missing on return',
          },
        ],
      }),
    }),
    env
  );
  assert.equal(postRes.status, 201);
  const createdBody = (await postRes.json()) as { log: VehicleNightLogRecord };
  assert.equal(createdBody.log.log_date, todayHarare);
  assert.equal(createdBody.log.submitted_by_name, 'Tariro Security Supervisor');
  assert.equal(createdBody.log.entries.length, 2);
  assert.equal(createdBody.log.entries[0].wheel_covers_all, true);
  assert.equal(createdBody.log.entries[0].wheel_covers_count, 4);
  assert.equal(createdBody.log.entries[0].wheel_caps_all, null);
  assert.equal(createdBody.log.entries[0].wheel_caps_count, null);
  assert.equal(createdBody.log.entries[1].doors_locked, false);
  assert.equal(createdBody.log.entries[1].wheel_covers_all, null);
  assert.equal(createdBody.log.entries[1].wheel_covers_count, null);
  assert.equal(createdBody.log.entries[1].wheel_caps_all, false);
  assert.equal(createdBody.log.entries[1].wheel_caps_count, 2);

  // History lists the submitted log & reminder status clears
  const histRes = await app.fetch(
    new Request('http://localhost/api/night-logs', {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(histRes.status, 200);
  const histBody = (await histRes.json()) as { items: VehicleNightLogRecord[] };
  assert.equal(histBody.items.length, 1);
  assert.equal(histBody.items[0].entries.length, 2);

  const statusAfterLog = await getNightLogReminderStatusForTenant(db, 1, 'SUPERVISOR', inWindow);
  assert.equal(statusAfterLog.hasTodayLog, true);
  assert.equal(statusAfterLog.shouldRemindSupervisor, false);
});

test('Occurrence Book (OB): sequential +1 entry numbering per tenant, authentic writer, strict RBAC, and ADMIN-only read confirmation', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();

  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '987654');
  const supervisorCookie = await createStaffUser(app, env, adminCookie, {
    username: 'ob.sup',
    full_name: 'Kuda Night Supervisor',
    role: 'SUPERVISOR',
    pin: '4321',
  });
  const fleetCookie = await createStaffUser(app, env, adminCookie, {
    username: 'ob.fleet',
    full_name: 'Fleet User',
    role: 'FLEET_MANAGER',
    pin: '5432',
  });
  const driverCookie = await createStaffUser(app, env, adminCookie, {
    username: 'ob.driver',
    full_name: 'Driver User',
    role: 'DRIVER',
    pin: '6543',
  });

  // DRIVER & FLEET_MANAGER are completely barred from Occurrence Book
  for (const forbidden of [driverCookie, fleetCookie]) {
    const r1 = await app.fetch(
      new Request('http://localhost/api/occurrence-book', { headers: { Cookie: forbidden } }),
      env
    );
    assert.equal(r1.status, 403);
    const r2 = await app.fetch(
      new Request('http://localhost/api/occurrence-book', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: forbidden },
        body: JSON.stringify({ report_text: 'Unauthorized OB write' }),
      }),
      env
    );
    assert.equal(r2.status, 403);
  }

  // Supervisor writes Entry #1 (client cannot spoof reported_by_name)
  const ob1Res = await app.fetch(
    new Request('http://localhost/api/occurrence-book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supervisorCookie },
      body: JSON.stringify({
        report_text: '18:15 Gate shift handover completed. Keys for 10 vehicles accounted for.',
        reported_by_name: 'Spoofed Name',
      }),
    }),
    env
  );
  assert.equal(ob1Res.status, 201);
  const ob1 = ((await ob1Res.json()) as { entry: OccurrenceBookEntry }).entry;
  assert.equal(ob1.entry_number, 1);
  assert.equal(ob1.reported_by_name, 'Kuda Night Supervisor');
  assert.equal(ob1.read_confirmed, false);

  // Admin writes Entry #2 -> sequential +1
  const ob2Res = await app.fetch(
    new Request('http://localhost/api/occurrence-book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        report_text: 'Spare key cabinet seal verified intact.',
      }),
    }),
    env
  );
  assert.equal(ob2Res.status, 201);
  const ob2 = ((await ob2Res.json()) as { entry: OccurrenceBookEntry }).entry;
  assert.equal(ob2.entry_number, 2);
  assert.equal(ob2.reported_by_name, 'Tenant One Admin');

  // Tenant Two starts cleanly at Entry #1 and cannot read Tenant One's entries
  const tenant2 = await signupTenant(app, env, {
    company_name: 'Savanna Motors',
    full_name: 'Savanna Admin',
    username: 'savadmin',
    pin: '112233',
  });
  const t2ObRes = await app.fetch(
    new Request('http://localhost/api/occurrence-book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: tenant2.cookie },
      body: JSON.stringify({ report_text: 'Tenant 2 first OB entry' }),
    }),
    env
  );
  assert.equal(t2ObRes.status, 201);
  const t2Ob = ((await t2ObRes.json()) as { entry: OccurrenceBookEntry }).entry;
  assert.equal(t2Ob.entry_number, 1);
  assert.equal(t2Ob.tenant_id, tenant2.tenantId);

  // Supervisor CANNOT mark OB entry as Read & Checked (ADMIN ONLY)
  const supConfirmRes = await app.fetch(
    new Request(`http://localhost/api/occurrence-book/${ob1.id}/confirm-read`, {
      method: 'POST',
      headers: { Cookie: supervisorCookie },
    }),
    env
  );
  assert.equal(supConfirmRes.status, 403);

  // Cross-tenant Admin CANNOT confirm another tenant's OB entry
  const crossConfirmRes = await app.fetch(
    new Request(`http://localhost/api/occurrence-book/${ob1.id}/confirm-read`, {
      method: 'POST',
      headers: { Cookie: tenant2.cookie },
    }),
    env
  );
  assert.equal(crossConfirmRes.status, 404);

  // Tenant 1 ADMIN confirms OB Entry #1 as Read & Checked
  const adminConfirmRes = await app.fetch(
    new Request(`http://localhost/api/occurrence-book/${ob1.id}/confirm-read`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(adminConfirmRes.status, 200);
  const confirmed = ((await adminConfirmRes.json()) as { entry: OccurrenceBookEntry }).entry;
  assert.equal(confirmed.read_confirmed, true);
  assert.equal(confirmed.read_confirmed_by_name, 'Tenant One Admin');
  assert.ok(confirmed.read_confirmed_at);
});

test('Announcements & Notices: tenant-global visibility, management-only posting, and all-user social reply/like/dislike/share', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();

  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '987654');
  const supervisorCookie = await createStaffUser(app, env, adminCookie, {
    username: 'ann.sup',
    full_name: 'Supervisor Nyasha',
    role: 'SUPERVISOR',
    pin: '4321',
  });
  const fleetCookie = await createStaffUser(app, env, adminCookie, {
    username: 'ann.fleet',
    full_name: 'Fleet Manager Rutendo',
    role: 'FLEET_MANAGER',
    pin: '5432',
  });
  const driverCookie = await createStaffUser(app, env, adminCookie, {
    username: 'ann.driver',
    full_name: 'Driver Blessing',
    role: 'DRIVER',
    pin: '6543',
  });

  // DRIVER cannot create announcements
  const drvCreateRes = await app.fetch(
    new Request('http://localhost/api/announcements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
      body: JSON.stringify({
        title: 'Driver trying to post notice',
        body: 'Should be rejected with 403',
      }),
    }),
    env
  );
  assert.equal(drvCreateRes.status, 403);

  // ADMIN, FLEET_MANAGER, and SUPERVISOR can create announcements
  const supPost = await app.fetch(
    new Request('http://localhost/api/announcements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: supervisorCookie },
      body: JSON.stringify({
        title: 'Gate Closing Time Update',
        body: 'All vehicles returning after 18:00 must clear with Night Security.',
        priority: 'IMPORTANT',
        pinned: true,
      }),
    }),
    env
  );
  assert.equal(supPost.status, 201);
  const notice1 = ((await supPost.json()) as { announcement: AnnouncementItem }).announcement;

  const fleetPost = await app.fetch(
    new Request('http://localhost/api/announcements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fleetCookie },
      body: JSON.stringify({
        title: 'Fuel Card Reconciliation Friday',
        body: 'Submit all fuel slips before 15:00.',
        priority: 'NORMAL',
      }),
    }),
    env
  );
  assert.equal(fleetPost.status, 201);

  // DRIVER sees both Tenant 1 announcements
  const drvListRes = await app.fetch(
    new Request('http://localhost/api/announcements', { headers: { Cookie: driverCookie } }),
    env
  );
  assert.equal(drvListRes.status, 200);
  const drvList = ((await drvListRes.json()) as { items: AnnouncementItem[] }).items;
  assert.equal(drvList.length, 2);
  assert.equal(drvList[0].id, notice1.id); // pinned first

  // Tenant 2 is strictly isolated from Tenant 1 announcements
  const tenant2 = await signupTenant(app, env, {
    company_name: 'Victoria Falls Transfers',
    full_name: 'VF Admin',
    username: 'vfadmin',
    pin: '334455',
  });
  const t2ListRes = await app.fetch(
    new Request('http://localhost/api/announcements', { headers: { Cookie: tenant2.cookie } }),
    env
  );
  const t2List = ((await t2ListRes.json()) as { items: AnnouncementItem[] }).items;
  assert.equal(t2List.length, 0);

  // Cross-tenant reply/react/share blocked with 404
  const crossReplyRes = await app.fetch(
    new Request(`http://localhost/api/announcements/${notice1.id}/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: tenant2.cookie },
      body: JSON.stringify({ body: 'Cross tenant intrusion' }),
    }),
    env
  );
  assert.equal(crossReplyRes.status, 404);

  // DRIVER replies to notice1
  const replyRes = await app.fetch(
    new Request(`http://localhost/api/announcements/${notice1.id}/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
      body: JSON.stringify({ body: 'Copy that, will check in at the main gate.' }),
    }),
    env
  );
  assert.equal(replyRes.status, 201);

  // DRIVER likes -> switches to dislike -> clears reaction -> shares
  const likeRes = await app.fetch(
    new Request(`http://localhost/api/announcements/${notice1.id}/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
      body: JSON.stringify({ reaction: 'LIKE' }),
    }),
    env
  );
  assert.equal(likeRes.status, 200);
  assert.deepEqual(await likeRes.json(), {
    like_count: 1,
    dislike_count: 0,
    my_reaction: 'LIKE',
  });

  const dislikeRes = await app.fetch(
    new Request(`http://localhost/api/announcements/${notice1.id}/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
      body: JSON.stringify({ reaction: 'DISLIKE' }),
    }),
    env
  );
  assert.deepEqual(await dislikeRes.json(), {
    like_count: 0,
    dislike_count: 1,
    my_reaction: 'DISLIKE',
  });

  const clearRes = await app.fetch(
    new Request(`http://localhost/api/announcements/${notice1.id}/react`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: driverCookie },
      body: JSON.stringify({ reaction: null }),
    }),
    env
  );
  assert.deepEqual(await clearRes.json(), {
    like_count: 0,
    dislike_count: 0,
    my_reaction: null,
  });

  const shareRes = await app.fetch(
    new Request(`http://localhost/api/announcements/${notice1.id}/share`, {
      method: 'POST',
      headers: { Cookie: driverCookie },
    }),
    env
  );
  assert.equal(shareRes.status, 200);
  assert.deepEqual(await shareRes.json(), { share_count: 1 });

  // Hydrated feed shows reply and share count
  const finalListRes = await app.fetch(
    new Request('http://localhost/api/announcements', { headers: { Cookie: adminCookie } }),
    env
  );
  const finalItems = ((await finalListRes.json()) as { items: AnnouncementItem[] }).items;
  const target = finalItems.find((i) => i.id === notice1.id)!;
  assert.equal(target.reply_count, 1);
  assert.equal(target.replies[0].author_name, 'Driver Blessing');
  assert.equal(target.replies[0].author_role, 'DRIVER');
  assert.equal(target.share_count, 1);
});
