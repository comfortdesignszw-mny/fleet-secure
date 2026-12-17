import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server/app';
import { LocalD1Adapter } from '../src/server/local-d1';
import { resetSeedCacheForTests } from '../src/server/seed';
import type { AppEnv } from '../src/server/types';
import type {
  ExternalGarage,
  FleetMaintenanceOverview,
  GarageVisit,
  NotificationRecord,
  PartsInventoryItem,
  Vehicle,
  VehicleDirectoryStatsResponse,
  VehiclePartTrackingItem,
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
    branch?: string;
  }
): Promise<{ cookie: string; userId: number; branch: string | null }> {
  const createRes = await app.fetch(
    new Request('http://localhost/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify(payload),
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const data = (await createRes.json()) as { user: { id: number; branch: string | null } };
  const cookie = await loginAndChangePin(app, env, payload.username, payload.pin, `${payload.pin}99`);
  return { cookie, userId: data.user.id, branch: data.user.branch };
}

async function createVehicleRecord(
  app: ReturnType<typeof createApp>,
  env: AppEnv,
  cookie: string,
  payload: {
    reg_number: string;
    vehicle_type: string;
    make_model: string;
    condition?: string;
    last_known_mileage?: number;
    branch?: string;
    ownership_type?: 'COMPANY' | 'SUBHIRED';
    defleeted?: boolean;
  }
): Promise<Vehicle> {
  const res = await app.fetch(
    new Request('http://localhost/api/vehicles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        condition: 'Good',
        last_known_mileage: 20000,
        ...payload,
      }),
    }),
    env
  );
  assert.equal(res.status, 201);
  const data = (await res.json()) as { vehicle: Vehicle };
  return data.vehicle;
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
        phone: '+263771000222',
        licence_number: licenceNumber,
        licence_expiry: '2030-12-31',
      }),
    }),
    env
  );
  assert.equal(res.status, 201);
  const data = (await res.json()) as { driver: { id: number } };
  return data.driver.id;
}

test('Phase 22A: Vehicle type default ordering, branch/ownership/defleeted filters, and Branch + Global statistics', async () => {
  const { env } = createTestEnv();
  const app = createApp();
  const admin1Cookie = await loginAndChangePin(app, env, 'admin', '1234', '5678');

  const harareStaff = await createStaffUser(app, env, admin1Cookie, {
    username: 'harare_sup',
    full_name: 'Harare Supervisor',
    role: 'SUPERVISOR',
    pin: '2222',
    branch: 'Harare Branch',
  });
  assert.equal(harareStaff.branch, 'Harare Branch');

  const driverId = await createDriverRecord(app, env, admin1Cookie, 'Tafadzwa Moyo', 'DL-2201');
  const driver2Id = await createDriverRecord(app, env, admin1Cookie, 'Rumbidzai Ncube', 'DL-2202');

  // Create vehicles intentionally in reverse type order to validate default ordering
  const vExec = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 001',
    vehicle_type: 'Executive Sedan',
    make_model: 'Mercedes E200',
    branch: 'Harare Branch',
    ownership_type: 'COMPANY',
  });
  const vTruck = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 002',
    vehicle_type: 'Truck',
    make_model: 'Hino 300',
    branch: 'Mutare Branch',
    ownership_type: 'SUBHIRED',
  });
  const vBus = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 003',
    vehicle_type: 'Bus',
    make_model: 'Yutong 65',
    branch: 'Mutare Branch',
    ownership_type: 'COMPANY',
    defleeted: true,
  });
  const vMiniBus = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 004',
    vehicle_type: 'Mini-Bus',
    make_model: 'Toyota Quantum',
    branch: 'Harare Branch',
    ownership_type: 'SUBHIRED',
  });
  const vDoubleCab = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 005',
    vehicle_type: 'Double Cab',
    make_model: 'Toyota Hilux',
    branch: 'Harare Branch',
    ownership_type: 'COMPANY',
    condition: 'Accident',
  });
  const vSingleCab = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 006',
    vehicle_type: 'Single Cab',
    make_model: 'Isuzu D-Max',
    branch: 'Harare Branch',
    ownership_type: 'COMPANY',
  });
  const vSuv = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 007',
    vehicle_type: 'SUV',
    make_model: 'Toyota Fortuner',
    branch: 'Harare Branch',
    ownership_type: 'COMPANY',
  });
  const vMiniSuv = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 008',
    vehicle_type: 'Mini SUV',
    make_model: 'Suzuki Brezza',
    branch: 'Mutare Branch',
    ownership_type: 'COMPANY',
  });
  const vSedan = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 009',
    vehicle_type: 'Sedan',
    make_model: 'Toyota Corolla',
    branch: 'Harare Branch',
    ownership_type: 'COMPANY',
  });
  const vHatch = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'AAA 010',
    vehicle_type: 'Hatchback',
    make_model: 'Honda Fit',
    branch: 'Harare Branch',
    ownership_type: 'COMPANY',
  });

  // Verify default listing ordering: Hatchback -> Sedan -> Mini-SUV -> SUV -> Single Cab -> Double Cab -> Mini-Bus -> Bus -> Truck -> Executive Sedan
  const listRes = await app.fetch(
    new Request('http://localhost/api/vehicles?includeInactive=1&limit=50', {
      headers: { Cookie: admin1Cookie },
    }),
    env
  );
  assert.equal(listRes.status, 200);
  const listData = (await listRes.json()) as { items: Vehicle[] };
  const regs = listData.items.map((v) => v.reg_number);
  assert.deepEqual(regs, [
    vHatch.reg_number,
    vSedan.reg_number,
    vMiniSuv.reg_number,
    vSuv.reg_number,
    vSingleCab.reg_number,
    vDoubleCab.reg_number,
    vMiniBus.reg_number,
    vBus.reg_number,
    vTruck.reg_number,
    vExec.reg_number,
  ]);

  // Verify Kombi/Mini Buses filter, Branch filter, Ownership filter
  const kombiRes = await app.fetch(
    new Request('http://localhost/api/vehicles?vehicle_type=Kombi%2FMini%20Buses', {
      headers: { Cookie: admin1Cookie },
    }),
    env
  );
  assert.equal(kombiRes.status, 200);
  const kombiData = (await kombiRes.json()) as { items: Vehicle[] };
  assert.equal(kombiData.items.length, 1);
  assert.equal(kombiData.items[0].id, vMiniBus.id);

  const mutareRes = await app.fetch(
    new Request('http://localhost/api/vehicles?branch=Mutare%20Branch&includeInactive=1', {
      headers: { Cookie: admin1Cookie },
    }),
    env
  );
  assert.equal(mutareRes.status, 200);
  const mutareData = (await mutareRes.json()) as { items: Vehicle[] };
  assert.equal(mutareData.items.length, 3);

  const subhiredRes = await app.fetch(
    new Request('http://localhost/api/vehicles?ownership_type=SUBHIRED', {
      headers: { Cookie: admin1Cookie },
    }),
    env
  );
  assert.equal(subhiredRes.status, 200);
  const subhiredData = (await subhiredRes.json()) as { items: Vehicle[] };
  assert.equal(subhiredData.items.length, 2);

  const branchesRes = await app.fetch(
    new Request('http://localhost/api/vehicles/branches', {
      headers: { Cookie: harareStaff.cookie },
    }),
    env
  );
  assert.equal(branchesRes.status, 200);
  const branchesData = (await branchesRes.json()) as { branches: string[] };
  assert.deepEqual(branchesData.branches, ['Harare Branch', 'Mutare Branch']);

  // Dispatch vHatch on Hire and vSedan on Errand, and put vSingleCab in Garage
  const hireRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: vHatch.id,
        driver_id: driverId,
        client_name: 'Acme Client',
        mileage_out: 20000,
        fuel_out: '3/4',
        opening_checklist_by: 'Inspector',
      }),
    }),
    env
  );
  assert.equal(hireRes.status, 201);

  const errandRes = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        vehicle_id: vSedan.id,
        driver_id: driver2Id,
        destination: 'Airport',
        reason: 'Parts Pickup',
        mileage_out: 20000,
        fuel_out: '1/2',
      }),
    }),
    env
  );
  assert.equal(errandRes.status, 201);

  const gvCreateRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/garage-visits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({
        vehicle_id: vSingleCab.id,
        visit_date: '2026-12-17',
        workshop_name: 'City Garage',
        reason: 'Clutch overhaul',
        odometer_km: 20000,
      }),
    }),
    env
  );
  assert.equal(gvCreateRes.status, 201);
  const gvData = (await gvCreateRes.json()) as { visit: GarageVisit };
  await app.fetch(
    new Request(`http://localhost/api/fleet-maintenance/garage-visits/${gvData.visit.id}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({ decision: 'APPROVED' }),
    }),
    env
  );
  await app.fetch(
    new Request(`http://localhost/api/fleet-maintenance/garage-visits/${gvData.visit.id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: admin1Cookie },
      body: JSON.stringify({ visit_status: 'IN_GARAGE' }),
    }),
    env
  );

  // Branch user gets their own branch stats automatically on Branch View + Global Workspace View
  const statsRes = await app.fetch(
    new Request('http://localhost/api/vehicles/stats', {
      headers: { Cookie: harareStaff.cookie },
    }),
    env
  );
  assert.equal(statsRes.status, 200);
  const statsData = (await statsRes.json()) as VehicleDirectoryStatsResponse;
  assert.equal(statsData.user_branch, 'Harare Branch');
  assert.equal(statsData.selected_branch, 'Harare Branch');

  // Harare has 7 vehicles: vExec, vMiniBus, vDoubleCab(Accident), vSingleCab(InGarage), vSuv, vSedan(Errand), vHatch(Hire)
  assert.equal(statsData.branch_view.total_vehicles, 7);
  assert.equal(statsData.branch_view.out_on_hire, 1);
  assert.equal(statsData.branch_view.out_on_errands, 1);
  assert.equal(statsData.branch_view.in_garages, 1);
  assert.equal(statsData.branch_view.accident_involved, 1);
  assert.equal(statsData.branch_view.defleeted, 0);
  assert.equal(statsData.branch_view.available_now, 3); // vExec, vMiniBus, vSuv

  // Global view covers all 10 vehicles (including Mutare's 2 + defleeted Bus)
  assert.equal(statsData.global_view.total_vehicles, 10);
  assert.equal(statsData.global_view.defleeted, 1);
  assert.equal(statsData.global_view.accident_involved, 1);
  assert.equal(statsData.global_view.subhired_count, 2);
  assert.equal(statsData.global_view.company_owned_count, 8);
  assert.equal(statsData.global_view.by_branch.length, 2);

  // Tenant 2 isolation check on stats & branches
  const t2 = await signupTenant(app, env, {
    company_name: 'Delta Fleet',
    full_name: 'T2 Admin',
    username: 't2admin',
    pin: '8888',
  });
  const t2StatsRes = await app.fetch(
    new Request('http://localhost/api/vehicles/stats', {
      headers: { Cookie: t2.cookie },
    }),
    env
  );
  assert.equal(t2StatsRes.status, 200);
  const t2Stats = (await t2StatsRes.json()) as VehicleDirectoryStatsResponse;
  assert.equal(t2Stats.global_view.total_vehicles, 0);
  assert.deepEqual(t2Stats.branches, []);
});

test('Phase 22B: External Garages Directory, 4-stage garage workflow, Vehicles in Garages, and Parts Inventory', async () => {
  const { env } = createTestEnv();
  const app = createApp();
  const adminCookie = await loginAndChangePin(app, env, 'admin', '1234', '5678');
  const fm = await createStaffUser(app, env, adminCookie, {
    username: 'fm_user',
    full_name: 'Fleet Manager',
    role: 'FLEET_MANAGER',
    pin: '3333',
  });

  const veh = await createVehicleRecord(app, env, adminCookie, {
    reg_number: 'AFG 4401',
    vehicle_type: 'Double Cab',
    make_model: 'Ford Ranger',
    branch: 'Harare Branch',
  });

  // 1. Create External Garage in Directory
  const garRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/garages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm.cookie },
      body: JSON.stringify({
        name: 'Msasa Diesel Specialists',
        address: '15 Borgward Rd, Msasa',
        contact_number: '+263 77 555 8899',
        contact_person: 'Eng. Phiri',
        location: 'Harare',
        specialty: 'Diesel Engines & Injectors',
      }),
    }),
    env
  );
  assert.equal(garRes.status, 201);
  const garData = (await garRes.json()) as { garage: ExternalGarage };
  assert.equal(garData.garage.name, 'Msasa Diesel Specialists');

  // 2. Request Garage Visit with inline new_garage creation
  const visitRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/garage-visits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm.cookie },
      body: JSON.stringify({
        vehicle_id: veh.id,
        visit_date: '2026-12-17',
        new_garage: {
          name: 'Workington Suspension Hub',
          location: 'Workington, Harare',
          contact_person: 'B. Ndlovu',
          contact_number: '+263 71 222 3344',
        },
        reason: 'Front Shock Absorbers & Ball Joints',
        odometer_km: 20000,
        estimated_cost: 320,
      }),
    }),
    env
  );
  assert.equal(visitRes.status, 201);
  const visitCreated = (await visitRes.json()) as {
    visit: GarageVisit;
    createdGarage?: ExternalGarage;
  };
  assert.ok(visitCreated.createdGarage);
  assert.equal(visitCreated.visit.workflow_stage, 'PENDING');
  assert.equal(visitCreated.visit.garage_id, visitCreated.createdGarage.id);

  // Stage 2: Admin Approves -> APPROVED_BY_ADMIN
  const decRes = await app.fetch(
    new Request(
      `http://localhost/api/fleet-maintenance/garage-visits/${visitCreated.visit.id}/decision`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ decision: 'APPROVED', approval_notes: 'Go ahead' }),
      }
    ),
    env
  );
  assert.equal(decRes.status, 200);
  const decData = (await decRes.json()) as { visit: GarageVisit };
  assert.equal(decData.visit.workflow_stage, 'APPROVED_BY_ADMIN');

  // Stage 3: Garage Service in Progress -> appears in vehiclesInGarages
  const inGarRes = await app.fetch(
    new Request(
      `http://localhost/api/fleet-maintenance/garage-visits/${visitCreated.visit.id}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: fm.cookie },
        body: JSON.stringify({ visit_status: 'IN_GARAGE' }),
      }
    ),
    env
  );
  assert.equal(inGarRes.status, 200);
  const inGarData = (await inGarRes.json()) as { visit: GarageVisit };
  assert.equal(inGarData.visit.workflow_stage, 'GARAGE_SERVICE_IN_PROGRESS');

  // Parts Request + Ordinary Inventory Stock
  const prRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/parts-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm.cookie },
      body: JSON.stringify({
        request_date: '2026-12-17',
        vehicle_id: veh.id,
        parts_required: 'Front Brake Pads + Discs',
        is_full_service_kit: false,
        date_required: '2026-12-18',
        estimated_amount: 145,
      }),
    }),
    env
  );
  assert.equal(prRes.status, 201);

  const ordStockRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/parts-inventory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm.cookie },
      body: JSON.stringify({
        part_name: '5W-30 Engine Oil (5L)',
        part_number: 'OIL-5W30-5L',
        category: 'ORDINARY_STOCK',
        quantity_on_hand: 12,
        unit: 'containers',
        unit_cost: 38.5,
        supplier: 'Castrol ZW',
      }),
    }),
    env
  );
  assert.equal(ordStockRes.status, 201);
  const ordStockData = (await ordStockRes.json()) as { item: PartsInventoryItem };
  assert.equal(ordStockData.item.category, 'ORDINARY_STOCK');

  const ovRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/overview', {
      headers: { Cookie: fm.cookie },
    }),
    env
  );
  assert.equal(ovRes.status, 200);
  const ov = (await ovRes.json()) as FleetMaintenanceOverview;
  assert.equal(ov.externalGarages.length, 2);
  assert.equal(ov.vehiclesInGarages.length, 1);
  assert.equal(ov.vehiclesInGarages[0].garage_name, 'Workington Suspension Hub');
  assert.equal(ov.vehiclesInGarages[0].reason, 'Front Shock Absorbers & Ball Joints');
  assert.equal(ov.partsInventory.length, 1);
  assert.equal(ov.partsRequests.length, 1);

  // Stage 4: Done & Back to Office
  const doneRes = await app.fetch(
    new Request(
      `http://localhost/api/fleet-maintenance/garage-visits/${visitCreated.visit.id}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: fm.cookie },
        body: JSON.stringify({ visit_status: 'COMPLETED', actual_cost: 310 }),
      }
    ),
    env
  );
  assert.equal(doneRes.status, 200);
  const doneData = (await doneRes.json()) as { visit: GarageVisit };
  assert.equal(doneData.visit.workflow_stage, 'DONE_AND_BACK_TO_OFFICE');

  const ovAfterRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/overview', {
      headers: { Cookie: fm.cookie },
    }),
    env
  );
  const ovAfter = (await ovAfterRes.json()) as FleetMaintenanceOverview;
  assert.equal(ovAfter.vehiclesInGarages.length, 0);
});

test('Phase 22C: Vehicle Parts Tracking mileage countdown and auto-detected Admin-only due alerts', async () => {
  const { env } = createTestEnv();
  const app = createApp();
  const admin1Cookie = await loginAndChangePin(app, env, 'admin', '1234', '5678');

  const fm1 = await createStaffUser(app, env, admin1Cookie, {
    username: 'fm_track',
    full_name: 'Track Manager',
    role: 'FLEET_MANAGER',
    pin: '3333',
  });
  const driverUser = await createStaffUser(app, env, admin1Cookie, {
    username: 'drv_track',
    full_name: 'Track Driver',
    role: 'DRIVER',
    pin: '4444',
  });

  // Tenant 2 admin must never receive Tenant 1 part alerts
  const t2 = await signupTenant(app, env, {
    company_name: 'Horizon Car Hire',
    full_name: 'T2 Admin',
    username: 't2admin',
    pin: '9999',
  });

  const veh = await createVehicleRecord(app, env, admin1Cookie, {
    reg_number: 'ABZ 7700',
    vehicle_type: 'SUV',
    make_model: 'Toyota Prado',
    last_known_mileage: 50000,
    branch: 'Harare Branch',
  });
  const driverId = await createDriverRecord(app, env, admin1Cookie, 'Kudzai Chikomo', 'DL-7700');

  // Fit tracked part at 50,000 km with 10,000 km interval -> due at 60,000 km
  const trkRes = await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/parts-tracking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm1.cookie },
      body: JSON.stringify({
        vehicle_id: veh.id,
        part_name: 'Full Timing Belt & Oil Service Kit',
        installed_date: '2026-12-01',
        installed_odometer_km: 50000,
        service_interval_km: 10000,
        notes: 'OEM kit installed',
      }),
    }),
    env
  );
  assert.equal(trkRes.status, 201);
  const trkCreated = (await trkRes.json()) as { tracking: VehiclePartTrackingItem };
  assert.equal(trkCreated.tracking.due_odometer_km, 60000);
  assert.equal(trkCreated.tracking.remaining_km, 10000);
  assert.equal(trkCreated.tracking.due_state, 'OK');

  // Trip 1: 50,000 -> 59,600 (9,600 km travelled -> DUE_SOON, 400 km remaining, NO overdue alert yet)
  const out1 = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm1.cookie },
      body: JSON.stringify({
        trip_type: 'HIRE',
        vehicle_id: veh.id,
        driver_id: driverId,
        client_name: 'Safari Lodge',
        mileage_out: 50000,
        fuel_out: 'Full',
        opening_checklist_by: 'Inspector',
      }),
    }),
    env
  );
  assert.equal(out1.status, 201);
  const out1Data = (await out1.json()) as { trip: { id: number } };

  const in1 = await app.fetch(
    new Request(`http://localhost/api/trips/${out1Data.trip.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm1.cookie },
      body: JSON.stringify({
        mileage_in: 59600,
        fuel_in: '1/2',
        condition_in: 'Good',
        closing_checklist_by: 'Inspector',
      }),
    }),
    env
  );
  assert.equal(in1.status, 200);

  const listMidRes = await app.fetch(
    new Request(`http://localhost/api/fleet-maintenance/parts-tracking?vehicle_id=${veh.id}`, {
      headers: { Cookie: fm1.cookie },
    }),
    env
  );
  const listMid = (await listMidRes.json()) as { items: VehiclePartTrackingItem[] };
  assert.equal(listMid.items[0].km_travelled, 9600);
  assert.equal(listMid.items[0].remaining_km, 400);
  assert.equal(listMid.items[0].due_state, 'DUE_SOON');
  assert.equal(listMid.items[0].notified_due_at, null);

  // Trip 2: 59,600 -> 60,250 (10,250 km travelled >= 10,000 km interval -> OVERDUE + Admin Alert!)
  const out2 = await app.fetch(
    new Request('http://localhost/api/trips/out', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm1.cookie },
      body: JSON.stringify({
        trip_type: 'ERRAND',
        vehicle_id: veh.id,
        driver_id: driverId,
        destination: 'Bulawayo',
        reason: 'Transfer',
        mileage_out: 59600,
        fuel_out: '3/4',
      }),
    }),
    env
  );
  assert.equal(out2.status, 201);
  const out2Data = (await out2.json()) as { trip: { id: number } };

  const in2 = await app.fetch(
    new Request(`http://localhost/api/trips/${out2Data.trip.id}/in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: fm1.cookie },
      body: JSON.stringify({
        mileage_in: 60250,
        fuel_in: '1/4',
        condition_in: 'Good',
        closing_checklist_by: 'Inspector',
      }),
    }),
    env
  );
  assert.equal(in2.status, 200);

  // Admin 1 receives PART_REPLACEMENT_DUE alert
  const adminNotifsRes = await app.fetch(
    new Request('http://localhost/api/notifications', {
      headers: { Cookie: admin1Cookie },
    }),
    env
  );
  assert.equal(adminNotifsRes.status, 200);
  const adminNotifs = (await adminNotifsRes.json()) as { items: NotificationRecord[] };
  const partAlerts = adminNotifs.items.filter((n) => n.event_type === 'PART_REPLACEMENT_DUE');
  assert.equal(partAlerts.length, 1);
  assert.match(partAlerts[0].title, /ABZ 7700/);
  assert.match(partAlerts[0].body, /Full Timing Belt & Oil Service Kit/);

  // Re-poll overview & notifications unread-count -> must stay idempotent (still 1 alert)
  await app.fetch(
    new Request('http://localhost/api/fleet-maintenance/overview', {
      headers: { Cookie: fm1.cookie },
    }),
    env
  );
  await app.fetch(
    new Request('http://localhost/api/notifications/unread-count', {
      headers: { Cookie: admin1Cookie },
    }),
    env
  );
  const adminNotifsAfterRes = await app.fetch(
    new Request('http://localhost/api/notifications', {
      headers: { Cookie: admin1Cookie },
    }),
    env
  );
  const adminNotifsAfter = (await adminNotifsAfterRes.json()) as { items: NotificationRecord[] };
  assert.equal(
    adminNotifsAfter.items.filter((n) => n.event_type === 'PART_REPLACEMENT_DUE').length,
    1
  );

  // Non-admin (Driver / Fleet Manager) and Tenant 2 Admin must NOT receive PART_REPLACEMENT_DUE alerts
  const fmNotifs = (await (
    await app.fetch(
      new Request('http://localhost/api/notifications', { headers: { Cookie: fm1.cookie } }),
      env
    )
  ).json()) as { items: NotificationRecord[] };
  assert.equal(fmNotifs.items.filter((n) => n.event_type === 'PART_REPLACEMENT_DUE').length, 0);

  const drvNotifs = (await (
    await app.fetch(
      new Request('http://localhost/api/notifications', { headers: { Cookie: driverUser.cookie } }),
      env
    )
  ).json()) as { items: NotificationRecord[] };
  assert.equal(drvNotifs.items.filter((n) => n.event_type === 'PART_REPLACEMENT_DUE').length, 0);

  const t2Notifs = (await (
    await app.fetch(
      new Request('http://localhost/api/notifications', { headers: { Cookie: t2.cookie } }),
      env
    )
  ).json()) as { items: NotificationRecord[] };
  assert.equal(t2Notifs.items.filter((n) => n.event_type === 'PART_REPLACEMENT_DUE').length, 0);

  // Mark part as replaced
  const replaceRes = await app.fetch(
    new Request(
      `http://localhost/api/fleet-maintenance/parts-tracking/${trkCreated.tracking.id}/replace`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fm1.cookie },
        body: JSON.stringify({ replaced_odometer_km: 60250, notes: 'Changed cleanly' }),
      }
    ),
    env
  );
  assert.equal(replaceRes.status, 200);
  const replacedData = (await replaceRes.json()) as { tracking: VehiclePartTrackingItem };
  assert.equal(replacedData.tracking.status, 'REPLACED');
  assert.equal(replacedData.tracking.due_state, 'REPLACED');
});
