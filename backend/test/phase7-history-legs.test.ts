/**
 * Phase 7 (a4) — correlated driver history and vehicle 360 return EVERY leg
 * (seq, vehicle, driver, start/end odometer), not only the active-leg
 * projection on car_assignments.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/phase7-history-legs.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: unknown) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
  }
}

function makeService(prisma: any) {
  const { FleetService } = require('../src/fleet/fleet.service');
  const noop = async () => undefined;
  return new FleetService(
    prisma,
    { log: noop } as any,
    { emit: noop } as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

const LEG1 = {
  id: 'leg-1', seq: 1, status: 'RELEASED', odoStatus: 'SUPERSEDED',
  assignedAt: new Date('2026-12-20T01:00:00Z'),
  driverNotedAt: null, driverArrivedAt: null, departedAt: null, driverBackAtOfficeAt: null,
  startOdoKm: 1000, endOdoKm: null,
  vehicle: { vehicleNo: 'YGN-1111', brandModel: 'Toyota' },
  driver: { id: 'd1', name: 'U Aung' },
};
const LEG2 = {
  id: 'leg-2', seq: 2, status: 'COMPLETED', odoStatus: 'ACTIVE',
  assignedAt: new Date('2026-12-20T02:00:00Z'),
  driverNotedAt: new Date('2026-12-20T02:10:00Z'),
  driverArrivedAt: new Date('2026-12-20T02:20:00Z'),
  departedAt: new Date('2026-12-20T02:30:00Z'),
  driverBackAtOfficeAt: new Date('2026-12-20T04:00:00Z'),
  startOdoKm: 1050, endOdoKm: 1120,
  vehicle: { vehicleNo: 'YGN-2222', brandModel: 'Honda' },
  driver: { id: 'd2', name: 'U Ba' },
};
const ASSIGNMENT = {
  id: 'asg-1',
  assignedAt: new Date('2026-12-20T01:00:00Z'),
  driverId: 'd1',
  driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null,
  startOdoKm: 1050, endOdoKm: 1120,
  vehicle: { vehicleNo: 'YGN-2222', brandModel: 'Honda' },
  driver: { id: 'd2', name: 'U Ba' },
  request: { docNumber: 'CAR-202612-0001', status: 'COMPLETED', requester: { fullName: 'Daw Hla' } },
  trip: { status: 'COMPLETED' },
  tripLegs: [LEG1, LEG2],
};

async function main() {
  await test('correlatedHistory returns all legs of each assignment (seq order)', async () => {
    const prisma: any = {
      driver: {
        findUnique: async () => ({
          id: 'd1', name: 'U Aung', employeeId: 'emp-1',
          employee: { id: 'emp-1', employeeNo: 'E001', fullName: 'U Aung' },
        }),
      },
      employee: { findUnique: async () => ({ userId: 'u-1' }) },
      carRequest: { findMany: async () => [{ requestId: 'rq-1' }] },
      carAssignment: {
        findMany: async (args: any) => {
          assert.ok(args.include.tripLegs, 'query includes tripLegs');
          assert.deepStrictEqual(args.include.tripLegs.orderBy, { seq: 'asc' });
          return [ASSIGNMENT];
        },
      },
    };
    const svc = makeService(prisma);
    const res = await svc.correlatedHistory('d1');
    assert.strictEqual(res.assignments.length, 1);
    const row = res.assignments[0];
    assert.strictEqual(row.legs.length, 2, 'both legs returned');
    assert.deepStrictEqual(row.legs.map((l: any) => l.seq), [1, 2]);
    assert.deepStrictEqual(row.legs.map((l: any) => l.vehicle), ['YGN-1111', 'YGN-2222']);
    assert.deepStrictEqual(row.legs.map((l: any) => l.driver), ['U Aung', 'U Ba']);
    assert.deepStrictEqual(row.legs.map((l: any) => l.odoStatus), ['SUPERSEDED', 'ACTIVE']);
    assert.strictEqual(row.legs[0].startKm, 1000);
    assert.strictEqual(row.legs[0].endKm, null);
    assert.strictEqual(row.legs[1].startKm, 1050);
    assert.strictEqual(row.legs[1].endKm, 1120);
    // existing assignment fields stay intact
    assert.strictEqual(row.startKm, 1050);
    assert.strictEqual(row.endKm, 1120);
  });

  await test('vehicleDetail returns a legs list with every leg of the vehicle', async () => {
    const prisma: any = {
      vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: 'YGN-2222', driver: null, photos: [] }) },
      carAssignment: { findMany: async () => [ASSIGNMENT] },
      carTrip: { findMany: async () => [] },
      carExpense: { findMany: async () => [] },
      carRequest: { findMany: async () => [] },
      carTripLeg: {
        findMany: async (args: any) => {
          assert.deepStrictEqual(args.where, { vehicleId: 'v1' });
          assert.strictEqual(args.take, 50);
          return [{
            id: 'leg-2', seq: 2, status: 'COMPLETED', odoStatus: 'ACTIVE',
            assignmentId: 'asg-1', requestId: 'rq-1', driverId: 'd2',
            assignedAt: new Date('2026-12-20T02:00:00Z'), releasedAt: null,
            driverNotedAt: null, driverArrivedAt: null, departedAt: new Date('2026-12-20T02:30:00Z'),
            driverBackAtOfficeAt: new Date('2026-12-20T04:00:00Z'),
            startOdoKm: 1050, endOdoKm: 1120,
            startOdoAt: null, endOdoAt: null,
            request: { docNumber: 'CAR-202612-0001' },
            driver: { id: 'd2', name: 'U Ba' },
          }];
        },
      },
    };
    const svc = makeService(prisma);
    const res = await svc.vehicleDetail('v1');
    assert.ok(Array.isArray(res.legs), 'legs array returned');
    assert.strictEqual(res.legs.length, 1);
    const l = res.legs[0];
    assert.strictEqual(l.seq, 2);
    assert.strictEqual(l.docNumber, 'CAR-202612-0001');
    assert.strictEqual(l.driver, 'U Ba');
    assert.strictEqual(l.odoStatus, 'ACTIVE');
    assert.strictEqual(l.startKm, 1050);
    assert.strictEqual(l.endKm, 1120);
  });

  console.log(`\nphase7-history-legs: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
