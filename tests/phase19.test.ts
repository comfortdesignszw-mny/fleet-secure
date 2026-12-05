import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createEmptySketch } from '../src/components/VehicleConditionSketch';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { buildChecklistPdf, buildReportPdf } from '../src/server/pdf';
import { ensureInitialSeed, resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import type { ChecklistDetail } from '../src/shared/types';

// Valid 1x1 RGBA PNG (transparent/tinted pixel -> tests deflate inflate + SMask)
const TINY_PNG_RGBA_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// Minimal valid 1x1 baseline JPEG (SOF0 8-bit 1x1 1-component grayscale -> tests DCTDecode XObject)
const TINY_JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02, 0x02, 0x03,
  0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04, 0x05, 0x0a, 0x07,
  0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d, 0x0e, 0x12, 0x10, 0x0d,
  0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13, 0x14, 0x15, 0x15, 0x15, 0x0c, 0x0f,
  0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15, 0x14, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09, 0xff, 0xc4, 0x00, 0x14,
  0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0xd9,
]);
const TINY_JPEG_DATA_URL = `data:image/jpeg;base64,${Buffer.from(TINY_JPEG_BYTES).toString('base64')}`;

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
  const body = (await loginRes.json()) as { user: { must_change_pin: boolean } };
  if (body.user.must_change_pin) {
    await app.fetch(
      new Request('http://localhost/api/auth/change-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ currentPin: pin, newPin }),
      }),
      env
    );
  }
  return cookie;
}

function assertValidPdfXref(pdfBytes: Uint8Array): string {
  const latin1 = new TextDecoder('latin1').decode(pdfBytes);
  assert.ok(latin1.startsWith('%PDF-1.4\n'));
  assert.ok(latin1.includes('%%EOF'));
  const startXrefMatch = /startxref\n(\d+)\n%%EOF/.exec(latin1);
  assert.ok(startXrefMatch, 'startxref offset missing');
  const xrefPos = Number(startXrefMatch[1]);
  assert.equal(latin1.slice(xrefPos, xrefPos + 5), 'xref\n', 'startxref must point exactly at xref table');
  return latin1;
}

test('PDF generator embeds PNG (with SMask), JPEG (DCTDecode), and graceful monogram fallback with valid xref offsets', () => {
  const baseReport = {
    companyName: 'Savanna Executive Fleet',
    companyContact: '+263 242 777 999',
    companyAddress: '18 Borrowdale Rd, Harare',
    reportTitle: 'Client Hires Report',
    generatedAt: '2026-12-05 14:00:00',
    dateRangeLabel: '2026-12-01 to 2026-12-05',
    summaryItems: [{ label: 'Total Trips', value: '1' }],
    columns: [
      { key: 'reg', label: 'Vehicle', width: 40 },
      { key: 'client', label: 'Client', width: 60 },
    ],
    rows: [{ reg: 'AEF 1001', client: 'Zimbabwe Mining Corp' }],
  };

  // PNG RGBA logo -> embeds XObject + /SMask + /Im1 Do
  const pngPdf = assertValidPdfXref(
    buildReportPdf({ ...baseReport, companyLogo: TINY_PNG_RGBA_DATA_URL })
  );
  assert.ok(pngPdf.includes('/Subtype /Image'));
  assert.ok(pngPdf.includes('/SMask'));
  assert.ok(pngPdf.includes('/Im1 Do'));
  assert.ok(pngPdf.includes('Savanna Executive Fleet'));
  assert.ok(pngPdf.includes('18 Borrowdale Rd, Harare'));
  assert.ok(pngPdf.includes('+263 242 777 999'));

  // JPEG logo -> embeds /DCTDecode XObject + /Im1 Do
  const jpgPdf = assertValidPdfXref(
    buildReportPdf({ ...baseReport, companyLogo: TINY_JPEG_DATA_URL })
  );
  assert.ok(jpgPdf.includes('/Filter /DCTDecode'));
  assert.ok(jpgPdf.includes('/Im1 Do'));

  // Missing or malformed logo -> falls back cleanly to vector monogram crest without throwing
  const noLogoPdf = assertValidPdfXref(
    buildReportPdf({ ...baseReport, companyLogo: 'javascript:alert(1)' })
  );
  assert.ok(!noLogoPdf.includes('/Subtype /Image'));
  assert.ok(!noLogoPdf.includes('/Im1 Do'));
  assert.ok(noLogoPdf.includes('(SE) Tj'));

  // Checklist PDF embeds PNG logo and full company details
  const chkPdf = assertValidPdfXref(
    buildChecklistPdf({
      companyName: 'Savanna Executive Fleet',
      companyContact: '+263 242 777 999',
      companyAddress: '18 Borrowdale Rd, Harare',
      companyLogo: TINY_PNG_RGBA_DATA_URL,
      checklistId: 42,
      statusLabel: 'OUT (OPEN)',
      hirerLabel: "Renter's Name",
      hirerName: 'Tendai Moyo',
      representative: 'Grace K',
      cell: '+263771234567',
      carModel: 'Toyota Hilux',
      vehicleType: 'Double Cab',
      colour: 'White',
      regNumber: 'AEF 1001',
      hireDate: '2026-12-05',
      days: 3,
      returnDate: '2026-12-08',
      mileageOut: 12500,
      mileageIn: null,
      nextServiceMileage: 20000,
      datetimeIn: '',
      fuelType: 'diesel',
      fuelOut: 'Full',
      fuelIn: '',
      items: [{ idx: 1, label: 'Spare Wheel', outText: 'tick', inText: '-', note: '' }],
      differences: [],
      sketchSummary: ['No damage found (OUT)'],
      declarationText: 'Signed declaration.',
      signaturesSummary: [
        { roleLabel: 'Renter', name: 'Tendai Moyo', idNumber: '63-123456', signedAt: '2026-12-05' },
      ],
      generatedAt: '2026-12-05 14:05:00',
    })
  );
  assert.ok(chkPdf.includes('/Subtype /Image'));
  assert.ok(chkPdf.includes('/Im1 Do'));
  assert.ok(chkPdf.includes('Savanna Executive Fleet'));
  assert.ok(chkPdf.includes('18 Borrowdale Rd, Harare'));
  assert.ok(chkPdf.includes('Tel: +263 242 777 999'));
});

test('Multi-tenant reports and checklist PDFs strictly embed each tenant logo and company header without cross-tenant leaks', async () => {
  const { db, env } = createTestEnv();
  await ensureInitialSeed(db, env);
  const app = createApp();

  // Tenant 1 configures Alpha branding + PNG logo
  const t1AdminCookie = await loginAndChangePin(app, env, 'admin', '1234', '9999');
  const set1Res = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: t1AdminCookie },
      body: JSON.stringify({
        company_name: 'Alpha Car Rentals',
        company_logo: TINY_PNG_RGBA_DATA_URL,
        contact_numbers: '+263 242 111 222',
        company_address: '10 Samora Machel, Harare',
      }),
    }),
    env
  );
  assert.equal(set1Res.status, 200);

  // Create Tenant 1 vehicle & checklist
  const v1Res = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t1AdminCookie },
      body: JSON.stringify({
        reg_number: 'ALP 001',
        vehicle_type: 'Sedan',
        make_model: 'Toyota Corolla',
        condition: 'Good',
        last_known_mileage: 10000,
      }),
    }),
    env
  );
  const v1 = ((await v1Res.json()) as { vehicle: { id: number } }).vehicle;
  const sig = { name: 'Rep One', id_number: '11-1111', signature_data_url: TINY_PNG_RGBA_DATA_URL };
  const c1Res = await app.fetch(
    new Request('http://localhost/api/checklists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: t1AdminCookie },
      body: JSON.stringify({
        vehicle_id: v1.id,
        hirer_type: 'renter',
        hirer_name: 'Alpha Renter',
        representative: 'Alpha Rep',
        cell: '+263771111111',
        days: 2,
        mileage_out: 10000,
        fuel_type: 'petrol',
        fuel_out: 'Full',
        sketch: { ...createEmptySketch('sedan'), no_damage_out: true },
        signatures: { outRenter: sig, outCompany: sig },
        items: [
          {
            custom_label: 'Spare Wheel',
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
  assert.equal(c1Res.status, 201);
  const c1 = ((await c1Res.json()) as { checklist: ChecklistDetail }).checklist;

  // Tenant 2 signs up and configures distinct company name, address, contact, and JPEG logo
  const t2Signup = await app.fetch(
    new Request('http://localhost/api/auth/signup-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        company_name: 'Beta Victoria Safaris',
        full_name: 'Beta Admin',
        username: 'beta_admin',
        pin: '4321',
      }),
    }),
    env
  );
  assert.equal(t2Signup.status, 201);
  const t2Cookie = (t2Signup.headers.get('set-cookie') || '').split(';')[0];

  const set2Res = await app.fetch(
    new Request('http://localhost/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: t2Cookie },
      body: JSON.stringify({
        company_name: 'Beta Victoria Safaris',
        company_logo: TINY_JPEG_DATA_URL,
        contact_numbers: '+263 83 284 9999',
        company_address: '45 Livingstone Way, Victoria Falls',
      }),
    }),
    env
  );
  assert.equal(set2Res.status, 200);

  // Tenant 1 Exports: PDF, MD, CSV, and Checklist PDF carry Alpha letterhead & PNG image
  const t1ReportPdf = assertValidPdfXref(
    new Uint8Array(
      await (
        await app.fetch(
          new Request('http://localhost/api/reports/export?type=vehicles&format=pdf', {
            headers: { Cookie: t1AdminCookie },
          }),
          env
        )
      ).arrayBuffer()
    )
  );
  assert.ok(t1ReportPdf.includes('Alpha Car Rentals'));
  assert.ok(t1ReportPdf.includes('10 Samora Machel, Harare'));
  assert.ok(t1ReportPdf.includes('/Subtype /Image'));
  assert.ok(!t1ReportPdf.includes('Beta Victoria Safaris'));

  const t1ReportMd = await (
    await app.fetch(
      new Request('http://localhost/api/reports/export?type=vehicles&format=md', {
        headers: { Cookie: t1AdminCookie },
      }),
      env
    )
  ).text();
  assert.ok(t1ReportMd.includes(`![Alpha Car Rentals Logo](${TINY_PNG_RGBA_DATA_URL})`));
  assert.ok(t1ReportMd.includes('10 Samora Machel, Harare'));
  assert.ok(t1ReportMd.includes('+263 242 111 222'));

  const t1ReportCsv = await (
    await app.fetch(
      new Request('http://localhost/api/reports/export?type=vehicles&format=csv', {
        headers: { Cookie: t1AdminCookie },
      }),
      env
    )
  ).text();
  assert.ok(t1ReportCsv.includes('Company,Alpha Car Rentals'));
  assert.ok(t1ReportCsv.includes('Address,"10 Samora Machel, Harare"'));

  const t1ChkPdf = assertValidPdfXref(
    new Uint8Array(
      await (
        await app.fetch(
          new Request(`http://localhost/api/checklists/${c1.id}/pdf`, {
            headers: { Cookie: t1AdminCookie },
          }),
          env
        )
      ).arrayBuffer()
    )
  );
  assert.ok(t1ChkPdf.includes('Alpha Car Rentals'));
  assert.ok(t1ChkPdf.includes('/Subtype /Image'));
  assert.ok(!t1ChkPdf.includes('Beta Victoria Safaris'));

  // Tenant 2 Exports: PDF and MD carry Beta letterhead + JPEG logo and zero Alpha data
  const t2ReportPdf = assertValidPdfXref(
    new Uint8Array(
      await (
        await app.fetch(
          new Request('http://localhost/api/reports/export?type=vehicles&format=pdf', {
            headers: { Cookie: t2Cookie },
          }),
          env
        )
      ).arrayBuffer()
    )
  );
  assert.ok(t2ReportPdf.includes('Beta Victoria Safaris'));
  assert.ok(t2ReportPdf.includes('45 Livingstone Way, Victoria Falls'));
  assert.ok(t2ReportPdf.includes('+263 83 284 9999'));
  assert.ok(t2ReportPdf.includes('/Filter /DCTDecode'));
  assert.ok(!t2ReportPdf.includes('Alpha Car Rentals'));
});
