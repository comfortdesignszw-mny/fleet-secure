import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { purgeExpiredDashboardPhotos } from '../src/server/notifications';
import { matchPlateInDirectory } from '../src/server/ocr';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import type {
  Driver,
  NotificationRecord,
  PlateScanResult,
  ReportPreviewData,
  SubhireReceipt,
  TripDetail,
  TripSummary,
  Vehicle,
} from '../src/shared/types';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SECOND_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mP8z8BQzwAEjDAGACfDAf9f6J9OAAAAAElFTkSuQmCC';

function createTestEnv(overrides?: Partial<AppEnv>): { db: LocalD1Adapter; env: AppEnv } {
  resetSeedCacheForTests();
  const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'schema.sql'), 'utf-8');
  const db = new LocalD1Adapter(':memory:', schemaSql);
  const env: AppEnv = {
    DB: db,
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    INITIAL_ADMIN_USERNAME: 'munyaradzimc',
    INITIAL_ADMIN_PIN: '1234',
    INITIAL_ADMIN_NAME: 'Munyaradzi Muchineripi',
    ...overrides,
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

test('Company logo upload, public branding, tenant sync, and report preview integration', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'munyaradzimc', '1234', '9999');

  // Invalid non-image logo rejected cleanly with 400
  const invalidLogoRes = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ company_logo: 'not-a-valid-image-url' }),
    }),
    env
  );
  assert.equal(invalidLogoRes.status, 400);

  // Valid PNG logo upload + company name update
  const updateRes = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        company_name: 'Munyaradzi Fleet Holdings',
        company_logo: TINY_PNG_DATA_URL,
      }),
    }),
    env
  );
  assert.equal(updateRes.status, 200);

  // Public branding reflects updated name and logo without authentication
  const brandingRes = await app.fetch(
    new Request('http://localhost/api/public/branding'),
    env
  );
  assert.equal(brandingRes.status, 200);
  const branding = (await brandingRes.json()) as { company_name: string; company_logo: string };
  assert.equal(branding.company_name, 'Munyaradzi Fleet Holdings');
  assert.equal(branding.company_logo, TINY_PNG_DATA_URL);

  // Tenant default row (id=1) stays in sync
  const tenantRow = await db
    .prepare('SELECT id, slug, name, logo_data_url FROM tenants WHERE id = 1')
    .first<{ id: number; slug: string; name: string; logo_data_url: string }>();
  assert.ok(tenantRow);
  assert.equal(tenantRow.slug, 'default');
  assert.equal(tenantRow.name, 'Munyaradzi Fleet Holdings');
  assert.equal(tenantRow.logo_data_url, TINY_PNG_DATA_URL);

  // Report preview exposes company.logo
  const reportRes = await app.fetch(
    new Request('http://localhost/api/reports/preview?type=vehicles', {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(reportRes.status, 200);
  const reportData = (await reportRes.json()) as ReportPreviewData;
  assert.equal(reportData.company.name, 'Munyaradzi Fleet Holdings');
  assert.equal(reportData.company.logo, TINY_PNG_DATA_URL);

  // Removing logo resets it cleanly
  const clearRes = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ company_logo: '' }),
    }),
    env
  );
  assert.equal(clearRes.status, 200);
  const clearedBranding = (await (
    await app.fetch(new Request('http://localhost/api/public/branding'), env)
  ).json()) as { company_logo: string };
  assert.equal(clearedBranding.company_logo, '');
});

test('Dashboard odometer/fuel photos persist on trips & subhires and purge automatically after 90 days', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'munyaradzimc', '1234', '9999');

  const vRes = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        reg_number: 'PHO 101',
        vehicle_type: 'SUV',
        make_model: 'Toyota Fortuner',
        condition: 'Good',
        last_known_mileage: 25000,
      }),
    }),
    env
  );
  assert.equal(vRes.status, 201);
  const vehicle = ((await vRes.json()) as { vehicle: Vehicle }).vehicle;

  const dRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ full_name: 'Farai Mupfumi', phone: '+263771234567' }),
    }),
    env
  );
  assert.equal(dRes.status, 201);
  const driver = ((await dRes.json()) as { driver: Driver }).driver;

  // Invalid photo format on trip out is rejected with 400
  const badPhotoTripRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vehicle.id,
        driver_id: driver.id,
        client_name: 'Bad Photo Co',
        days_hired: 1,
        expected_return_date: '2026-12-02',
        mileage_out: 25000,
        fuel_out: 'Full',
        opening_checklist_by: 'Munyaradzi Muchineripi',
        dashboard_photo_out: 'invalid-photo-payload',
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(badPhotoTripRes.status, 400);

  // Create old trip (100 days ago) with dashboard photos out & in
  const tripOldOutRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vehicle.id,
        driver_id: driver.id,
        client_name: 'Old Client Ltd',
        days_hired: 2,
        expected_return_date: '2026-08-25',
        mileage_out: 25000,
        fuel_out: 'Full',
        opening_checklist_by: 'Munyaradzi Muchineripi',
        dashboard_photo_out: TINY_PNG_DATA_URL,
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(tripOldOutRes.status, 201);
  const oldTrip = ((await tripOldOutRes.json()) as { trip: TripSummary }).trip;
  assert.equal(oldTrip.has_dashboard_photo_out, true);

  const tripOldInRes = await app.fetch(
    new Request(`http://localhost/api/trips/${oldTrip.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        mileage_in: 25340,
        fuel_in: '3/4',
        closing_checklist_by: 'Munyaradzi Muchineripi',
        dashboard_photo_in: SECOND_PNG_DATA_URL,
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(tripOldInRes.status, 200);
  const closedOldTrip = ((await tripOldInRes.json()) as { trip: TripSummary }).trip;
  assert.equal(closedOldTrip.has_dashboard_photo_out, true);
  assert.equal(closedOldTrip.has_dashboard_photo_in, true);

  // Verify full photos are exposed on GET /api/trips/:id
  const detailRes = await app.fetch(
    new Request(`http://localhost/api/trips/${oldTrip.id}`, {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(detailRes.status, 200);
  const detailData = (await detailRes.json()) as TripDetail;
  assert.equal(detailData.out.dashboard_photo_out, TINY_PNG_DATA_URL);
  assert.equal(detailData.inRecord?.dashboard_photo_in, SECOND_PNG_DATA_URL);

  // Create recent trip (today) with dashboard photo out — should NOT be purged
  const tripRecentOutRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        vehicle_id: vehicle.id,
        driver_id: driver.id,
        destination: 'Harare CBD',
        reason: 'Bank run',
        mileage_out: 25340,
        fuel_out: '3/4',
        opening_checklist_by: 'Munyaradzi Muchineripi',
        dashboard_photo_out: TINY_PNG_DATA_URL,
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(tripRecentOutRes.status, 201);
  const recentTrip = ((await tripRecentOutRes.json()) as { trip: TripSummary }).trip;

  // Create old subhire receipt + release with dashboard photos
  const subReceiveRes = await app.fetch(
    new Request('http://localhost/api/subhires', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        subhirer_name: 'Partner Fleet Co',
        representative: 'Tendai',
        phone: '+263779998877',
        address: '10 Samora Machel Ave',
        received_mileage: 12000,
        fuel_level: 'Full',
        opening_checklist_by: 'Munyaradzi Muchineripi',
        dashboard_photo_in: TINY_PNG_DATA_URL,
        new_vehicle: {
          vehicle_type: 'Double Cab',
          make_model: 'Isuzu D-Max',
          reg_number: 'SUB 909',
          fuel_type: 'diesel',
          condition: 'Good',
          last_known_mileage: 12000,
        },
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(subReceiveRes.status, 201);
  const subReceipt = ((await subReceiveRes.json()) as { receipt: SubhireReceipt }).receipt;
  assert.equal(subReceipt.has_dashboard_photo_in, true);

  const subReleaseRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${subReceipt.id}/release`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        release_mileage: 12450,
        fuel_out: '1/2',
        closing_checklist_by: 'Munyaradzi Muchineripi',
        dashboard_photo_out: SECOND_PNG_DATA_URL,
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(subReleaseRes.status, 200);
  const subDetailRes = await app.fetch(
    new Request(`http://localhost/api/subhires/${subReceipt.id}`, {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(subDetailRes.status, 200);
  const subDetail = ((await subDetailRes.json()) as { receipt: SubhireReceipt }).receipt;
  assert.equal(subDetail.dashboard_photo_in, TINY_PNG_DATA_URL);
  assert.equal(subDetail.dashboard_photo_out, SECOND_PNG_DATA_URL);

  // Backdate old trip & old subhire photo timestamps by 95 days
  const expiredIso = new Date(Date.now() - 95 * 86_400_000).toISOString();
  await db
    .prepare('UPDATE trip_out SET dashboard_photo_out_at = ? WHERE trip_id = ?')
    .bind(expiredIso, oldTrip.id)
    .run();
  await db
    .prepare('UPDATE trip_in SET dashboard_photo_in_at = ? WHERE trip_id = ?')
    .bind(expiredIso, oldTrip.id)
    .run();
  await db
    .prepare(
      'UPDATE subhire_receipts SET dashboard_photo_in_at = ?, dashboard_photo_out_at = ? WHERE id = ?'
    )
    .bind(expiredIso, expiredIso, subReceipt.id)
    .run();

  const purgeRes = await purgeExpiredDashboardPhotos(db, 90);
  assert.equal(purgeRes.purgedOut, 1);
  assert.equal(purgeRes.purgedIn, 1);
  assert.equal(purgeRes.purgedSubhireIn, 1);
  assert.equal(purgeRes.purgedSubhireOut, 1);
  assert.equal(purgeRes.totalPurged, 4);

  // Verify old trip photos purged while numeric odometer & fuel readings remain intact
  const oldTripAfter = (await (
    await app.fetch(
      new Request(`http://localhost/api/trips/${oldTrip.id}`, { headers: { Cookie: adminCookie } }),
      env
    )
  ).json()) as TripDetail;
  assert.equal(oldTripAfter.out.dashboard_photo_out, null);
  assert.equal(oldTripAfter.out.mileage_out, 25000);
  assert.equal(oldTripAfter.out.fuel_out, 'Full');
  assert.equal(oldTripAfter.inRecord?.dashboard_photo_in, null);
  assert.equal(oldTripAfter.inRecord?.mileage_in, 25340);
  assert.equal(oldTripAfter.inRecord?.fuel_in, '3/4');

  // Verify recent trip photo (< 90 days) is preserved
  const recentTripAfter = (await (
    await app.fetch(
      new Request(`http://localhost/api/trips/${recentTrip.id}`, {
        headers: { Cookie: adminCookie },
      }),
      env
    )
  ).json()) as TripDetail;
  assert.equal(recentTripAfter.out.dashboard_photo_out, TINY_PNG_DATA_URL);

  // Verify old subhire photos purged while numeric readings preserved
  const subAfter = ((await (
    await app.fetch(
      new Request(`http://localhost/api/subhires/${subReceipt.id}`, {
        headers: { Cookie: adminCookie },
      }),
      env
    )
  ).json()) as { receipt: SubhireReceipt }).receipt;
  assert.equal(subAfter.dashboard_photo_in, null);
  assert.equal(subAfter.dashboard_photo_out, null);
  assert.equal(subAfter.received_mileage, 12000);
  assert.equal(subAfter.release_mileage, 12450);

  // Audit log records retention purge
  const auditRow = await db
    .prepare(
      `SELECT action, new_json FROM audit_log WHERE action = 'DASHBOARD_PHOTOS_RETENTION_PURGE' ORDER BY id DESC LIMIT 1`
    )
    .first<{ action: string; new_json: string }>();
  assert.ok(auditRow);
  const parsed = JSON.parse(auditRow.new_json) as { total_purged: number };
  assert.equal(parsed.total_purged, 4);
});

test('Multi-tenant foundation has default tenant and tenant_id columns on core operational tables', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);

  const defaultTenant = await db
    .prepare('SELECT id, slug, active FROM tenants WHERE id = 1')
    .first<{ id: number; slug: string; active: number }>();
  assert.ok(defaultTenant);
  assert.equal(defaultTenant.slug, 'default');
  assert.equal(defaultTenant.active, 1);

  const tables = [
    'users',
    'drivers',
    'vehicles',
    'trips',
    'audit_log',
    'settings',
    'notifications',
    'checklists',
    'subhire_receipts',
  ];

  for (const tbl of tables) {
    const { results } = await db
      .prepare(`PRAGMA table_info(${tbl})`)
      .all<{ name: string; dflt_value: string | null }>();
    const tenantCol = results.find((col) => col.name === 'tenant_id');
    assert.ok(tenantCol, `Expected tenant_id column on ${tbl}`);
    assert.equal(String(tenantCol.dflt_value), '1');
  }
});

test('Security middleware blocks SQLi, XSS, phishing links, CSRF, and rate-limit floods while alerting Admin munyaradzimc', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'munyaradzimc', '1234', '9999');

  // 1. SQL injection in payload blocked with 403
  const sqliRes = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'x-forwarded-for': '203.0.113.10',
      },
      body: JSON.stringify({
        reg_number: "ABC' OR 1=1 --",
        vehicle_type: 'Sedan',
        make_model: 'Test',
        condition: 'Good',
        last_known_mileage: 100,
      }),
    }),
    env
  );
  assert.equal(sqliRes.status, 403);

  // 2. XSS / script injection blocked with 403
  const xssRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'x-forwarded-for': '203.0.113.11',
      },
      body: JSON.stringify({
        full_name: '<script>alert(1)</script>',
        phone: '+263771112233',
      }),
    }),
    env
  );
  assert.equal(xssRes.status, 403);

  // 3. Phishing URL blocked with 403
  const phishRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'x-forwarded-for': '203.0.113.12',
      },
      body: JSON.stringify({
        full_name: 'Legit Name',
        phone: '+263771112233',
        address: 'Verify at https://evil-phish.example.com/login',
      }),
    }),
    env
  );
  assert.equal(phishRes.status, 403);

  // 4. CSRF cross-origin mismatch blocked with 403
  const csrfRes = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        Origin: 'https://attacker.example.net',
        'x-forwarded-for': '203.0.113.13',
      },
      body: JSON.stringify({
        reg_number: 'SAFE 123',
        vehicle_type: 'Sedan',
        make_model: 'Corolla',
        condition: 'Good',
        last_known_mileage: 500,
      }),
    }),
    env
  );
  assert.equal(csrfRes.status, 403);

  // Verify SECURITY_INCIDENT_DETECTED audit entries + HIGH notifications for munyaradzimc
  const { results: auditEntries } = await db
    .prepare(
      `SELECT entity_id, new_json FROM audit_log WHERE action = 'SECURITY_INCIDENT_DETECTED' ORDER BY id ASC`
    )
    .all<{ entity_id: string; new_json: string }>();
  const categories = auditEntries.map((r) => r.entity_id);
  assert.ok(categories.includes('SQL_INJECTION'));
  assert.ok(categories.includes('XSS_INJECTION'));
  assert.ok(categories.includes('PHISHING_URL'));
  assert.ok(categories.includes('CSRF_MISMATCH'));

  const inboxRes = await app.fetch(
    new Request('http://localhost/api/notifications?priority=HIGH', {
      headers: { Cookie: adminCookie },
    }),
    env
  );
  assert.equal(inboxRes.status, 200);
  const inboxData = (await inboxRes.json()) as { items: NotificationRecord[] };
  const securityAlerts = inboxData.items.filter((n) => n.event_type === 'SECURITY_ALERT');
  assert.ok(securityAlerts.length >= 4);
  assert.ok(securityAlerts.every((n) => n.priority === 'HIGH'));

  // 5. Deduplication within 5-minute cooldown for repeated identical XSS title
  await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'x-forwarded-for': '203.0.113.14',
      },
      body: JSON.stringify({
        full_name: '<script>alert(2)</script>',
        phone: '+263771112233',
      }),
    }),
    env
  );
  const xssAlertCountRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM notifications
       WHERE event_type = 'SECURITY_ALERT' AND title = 'Blocked script injection attempt'`
    )
    .first<{ cnt: number }>();
  assert.equal(xssAlertCountRow?.cnt, 1);

  // 6. Rate limiting flood on auth route (> 25 requests from single IP returns 429 + Retry-After)
  let hitRateLimit = false;
  for (let i = 0; i < 27; i++) {
    const res = await app.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-for': '203.0.113.99',
        },
        body: JSON.stringify({ username: `nonexistent_${i}`, pin: '0000' }),
      }),
      env
    );
    if (res.status === 429) {
      hitRateLimit = true;
      assert.ok(Number(res.headers.get('retry-after')) >= 1);
      break;
    }
  }
  assert.equal(hitRateLimit, true);
});

test('License plate OCR endpoint validation, honest 503 when key missing, and directory plate matching', async () => {
  const { db, env } = createTestEnv({ GEMINI_API_KEY: '' });
  await ensureInitialSeed(db, env);
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'munyaradzimc', '1234', '9999');

  // Unauthenticated scan blocked -> 401
  const unauthRes = await app.fetch(
    new Request('http://localhost/api/ocr/scan-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: TINY_PNG_DATA_URL }),
    }),
    env
  );
  assert.equal(unauthRes.status, 401);

  // Invalid image rejected -> 400
  const invalidImgRes = await app.fetch(
    new Request('http://localhost/api/ocr/scan-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ image: 'not-an-image' }),
    }),
    env
  );
  assert.equal(invalidImgRes.status, 400);

  // Honest 503 when GEMINI_API_KEY is not configured
  const missingKeyRes = await app.fetch(
    new Request('http://localhost/api/ocr/scan-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ image: TINY_PNG_DATA_URL }),
    }),
    env
  );
  assert.equal(missingKeyRes.status, 503);

  // Directory matching normalizes spaces/case and surfaces open trip status
  const vRes = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        reg_number: 'AFX 4821',
        vehicle_type: 'Double Cab',
        make_model: 'Toyota Hilux',
        condition: 'Good',
        last_known_mileage: 18500,
      }),
    }),
    env
  );
  assert.equal(vRes.status, 201);
  const createdVehicle = ((await vRes.json()) as { vehicle: Vehicle }).vehicle;

  const matched = await matchPlateInDirectory(db, 'afx4821');
  assert.equal(matched.normalized_plate, 'AFX4821');
  assert.ok(matched.matched_vehicle);
  assert.equal(matched.matched_vehicle.id, createdVehicle.id);
  assert.equal(matched.matched_vehicle.reg_number, 'AFX 4821');
  assert.equal(matched.open_trip, null);

  const unmatched = await matchPlateInDirectory(db, 'ZZZ 9999');
  assert.equal(unmatched.matched_vehicle, null);
  assert.equal(unmatched.normalized_plate, 'ZZZ 9999');

  // Unauthenticated lookup blocked -> 401
  const unauthLookup = await app.fetch(
    new Request('http://localhost/api/ocr/lookup-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ plate: 'AFX 4821' }),
    }),
    env
  );
  assert.equal(unauthLookup.status, 401);

  // Too short lookup rejected -> 400
  const shortLookup = await app.fetch(
    new Request('http://localhost/api/ocr/lookup-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ plate: 'A-' }),
    }),
    env
  );
  assert.equal(shortLookup.status, 400);

  // Hyphen/lowercase lookup matches vehicle and logs to plate_scans
  const matchLookupRes = await app.fetch(
    new Request('http://localhost/api/ocr/lookup-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ plate: 'afx-4821', mode: 'HIRE_OUT' }),
    }),
    env
  );
  assert.equal(matchLookupRes.status, 200);
  const matchPayload = (await matchLookupRes.json()) as { result: PlateScanResult };
  assert.ok(matchPayload.result.matched_vehicle);
  assert.equal(matchPayload.result.matched_vehicle.id, createdVehicle.id);
  assert.equal(matchPayload.result.matched_vehicle.reg_number, 'AFX 4821');
  assert.equal(matchPayload.result.open_trip, null);

  // Unmatched lookup returns null matched_vehicle and logs NOT_FOUND in plate_scans
  const missLookupRes = await app.fetch(
    new Request('http://localhost/api/ocr/lookup-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ plate: 'XYZ-7777', mode: 'ERRAND_OUT' }),
    }),
    env
  );
  assert.equal(missLookupRes.status, 200);
  const missPayload = (await missLookupRes.json()) as { result: PlateScanResult };
  assert.equal(missPayload.result.matched_vehicle, null);
  assert.equal(missPayload.result.normalized_plate, 'XYZ 7777');

  // Open trip on vehicle is surfaced during lookup
  const driverRes = await app.fetch(
    new Request('http://localhost/api/drivers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ full_name: 'Lookup Driver', phone: '0772111222' }),
    }),
    env
  );
  assert.equal(driverRes.status, 201);
  const createdDriver = ((await driverRes.json()) as { driver: Driver }).driver;

  const tripOutRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: createdVehicle.id,
        driver_id: createdDriver.id,
        client_name: 'Lookup Client',
        days_hired: 2,
        mileage_out: 18500,
        fuel_out: 'Full',
        opening_checklist_by: 'Munyaradzi Muchineripi',
        device_time: new Date().toISOString(),
      }),
    }),
    env
  );
  assert.equal(tripOutRes.status, 201);

  const inUseLookupRes = await app.fetch(
    new Request('http://localhost/api/ocr/lookup-plate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ plate: 'AFX 4821', mode: 'HIRE_IN' }),
    }),
    env
  );
  assert.equal(inUseLookupRes.status, 200);
  const inUsePayload = (await inUseLookupRes.json()) as { result: PlateScanResult };
  assert.ok(inUsePayload.result.open_trip);
  assert.equal(inUsePayload.result.open_trip.vehicle_id, createdVehicle.id);

  // Verify plate_scans persisted all 3 lookups with tenant_id
  const scanRows = await db
    .prepare('SELECT tenant_id, source, matched_status, normalized_plate, mode FROM plate_scans ORDER BY id ASC')
    .all<{ tenant_id: number; source: string; matched_status: string; normalized_plate: string; mode: string }>();
  assert.equal(scanRows.results.length, 3);
  assert.equal(scanRows.results[0].tenant_id, 1);
  assert.equal(scanRows.results[0].source, 'MANUAL_LOOKUP');
  assert.equal(scanRows.results[0].matched_status, 'MATCHED');
  assert.equal(scanRows.results[1].matched_status, 'NOT_FOUND');
  assert.equal(scanRows.results[2].mode, 'HIRE_IN');
});

test('Pre-existing database without tenant_id upgrades cleanly via schema.sql and ensureInitialSeed', async () => {
  resetSeedCacheForTests();
  const legacySql = `
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL,
      pin_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      must_change_pin INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE drivers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      licence_number TEXT,
      licence_expiry TEXT,
      phone TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reg_number TEXT NOT NULL UNIQUE COLLATE NOCASE,
      vehicle_type TEXT NOT NULL,
      vehicle_class TEXT NOT NULL,
      make_model TEXT NOT NULL,
      condition TEXT NOT NULL DEFAULT 'Good',
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `;
  const db = new LocalD1Adapter(':memory:', legacySql);
  const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'schema.sql'), 'utf-8');
  await db.exec(schemaSql);
  await ensureInitialSeed(db, {
    DB: db,
    INITIAL_ADMIN_USERNAME: 'munyaradzimc',
    INITIAL_ADMIN_PIN: '1234',
    INITIAL_ADMIN_NAME: 'Munyaradzi Muchineripi',
  });

  const userCols = await db.prepare('PRAGMA table_info(users)').all<{ name: string }>();
  assert.ok(userCols.results.some((c) => c.name === 'tenant_id'));
  const vehicleCols = await db.prepare('PRAGMA table_info(vehicles)').all<{ name: string }>();
  assert.ok(vehicleCols.results.some((c) => c.name === 'tenant_id'));
  const scanCols = await db.prepare('PRAGMA table_info(plate_scans)').all<{ name: string }>();
  assert.ok(scanCols.results.some((c) => c.name === 'tenant_id'));
});

