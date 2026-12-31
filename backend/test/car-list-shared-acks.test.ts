/**
 * Car Requests list — shared-trip ACK lane.
 *
 * A shared ride is ONE car, ONE driver and ONE set of taps (sharedTripId group).
 * A member row can carry an assignment of its own with no taps, or none at all,
 * while the driver already tapped ✓ Noted / 🚦 Ready / 🏁 Back at office on the
 * partner row. The list used to draw "⏳ Noted" for that member, so the trip read
 * as unacknowledged in Car Requests even though the detail panel was correct.
 *
 * Contract: GET /requests?docType=CAR_REQUEST attaches `carRequest.sharedRide`
 * (the group's taps, same shape as the detail panel) whenever this row has no
 * taps of its own — and never overrides a row that has them.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-list-shared-acks.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const ACTOR = { userId: 'u-admin', username: 'sysadmin' };
const GROUP = '11111111-1111-4111-8111-111111111111';

function makeService(rows: any[], groupMembers: any[]) {
  const calls: any = {};
  const prisma: any = {
    requestDocument: {
      findMany: async (a: any) => {
        calls.listArgs = a;
        return rows;
      },
      count: async () => rows.length,
    },
    carRequest: {
      findMany: async (a: any) => {
        calls.groupArgs = a;
        const ids = a?.where?.sharedTripId?.in ?? [];
        return groupMembers.filter((m) => ids.includes(m.sharedTripId));
      },
    },
    $transaction: async (ops: any[]) => Promise.all(ops),
  };
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;
  const svc = new WorkflowService(prisma, {} as any, { notifyMany: noop, notify: noop } as any, { log: noop } as any);
  return { svc, calls };
}

async function list(rows: any[], groupMembers: any[]) {
  const { svc } = makeService(rows, groupMembers);
  const res = await (svc as any).list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', mine: true }, ACTOR);
  return res.items as any[];
}

async function main() {
  console.log('\n-- Car Requests list: shared-trip ack lane --');

  await test('a shared member with NO own taps shows the group taps (CAR-202610-0081 / 0084 regression)', async () => {
    const noted = new Date('2026-10-30T04:00:00Z');
    const ready = new Date('2026-10-30T04:20:00Z');
    const departed = new Date('2026-10-30T04:25:00Z');
    const rows = [
      {
        id: 'r-84', docNumber: 'CAR-202610-0084', status: 'IN_PROGRESS',
        carRequest: {
          vehicleId: 'v1', driver: { name: 'Lay Win' }, sharedTripId: GROUP,
          assignment: { driverNotedAt: null, driverArrivedAt: null, departedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null },
        },
      },
      {
        id: 'r-81', docNumber: 'CAR-202610-0081', status: 'IN_PROGRESS',
        carRequest: {
          vehicleId: 'v1', driver: { name: 'Lay Win' }, sharedTripId: GROUP,
          assignment: { driverNotedAt: noted, driverArrivedAt: ready, departedAt: departed, driverBackAtOfficeAt: null, estimatedReturnAt: null },
        },
      },
    ];
    const items = await list(rows, [
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0081', status: 'IN_PROGRESS' }, assignment: { driverNotedAt: noted, driverArrivedAt: ready, departedAt: departed, driverBackAtOfficeAt: null } },
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0084', status: 'IN_PROGRESS' }, assignment: { driverNotedAt: null, driverArrivedAt: null, departedAt: null, driverBackAtOfficeAt: null } },
    ]);
    const member = items.find((i) => i.docNumber === 'CAR-202610-0084')!;
    assert.ok(member.carRequest.sharedRide, 'the shared member must carry the group taps');
    assert.strictEqual(member.carRequest.sharedRide.notedAt, noted);
    assert.strictEqual(member.carRequest.sharedRide.arrivedAt, ready);
    assert.strictEqual(member.carRequest.sharedRide.departedAt, departed, 'the shared member must show the group Depart stamp');
    assert.strictEqual(member.carRequest.sharedRide.docNumber, 'CAR-202610-0081', 'the lane names the row the taps came from');
    assert.strictEqual(member.carRequest.sharedTripId, GROUP, 'the list keeps the group id so the client can label the ride');
    assert.deepStrictEqual(member.carRequest.sharedWith, ['CAR-202610-0081'], 'the row carries the 🔗 Shared trip badge partner');
    const partner = items.find((i) => i.docNumber === 'CAR-202610-0081')!;
    assert.deepStrictEqual(partner.carRequest.sharedWith, ['CAR-202610-0084'], 'the badge is symmetrical — every member names the others');
  });

  await test('list API select includes departedAt for own and shared Depart badges (CAR-202612-0096 regression)', async () => {
    const noted = new Date('2026-10-30T04:00:00Z');
    const ready = new Date('2026-10-30T04:10:00Z');
    const departed = new Date('2026-10-30T04:15:00Z');
    const rows = [
      {
        id: 'r-96', docNumber: 'CAR-202610-0096', status: 'IN_PROGRESS',
        carRequest: {
          vehicleId: 'v1', sharedTripId: GROUP,
          assignment: { driverNotedAt: noted, driverArrivedAt: ready, departedAt: departed, driverBackAtOfficeAt: null, estimatedReturnAt: null },
        },
      },
    ];
    const { svc, calls } = makeService(rows, [
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0096', status: 'IN_PROGRESS' }, assignment: { driverNotedAt: noted, driverArrivedAt: ready, departedAt: departed, driverBackAtOfficeAt: null } },
    ]);
    const res = await (svc as any).list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', mine: true }, ACTOR);
    assert.strictEqual(res.items[0].carRequest.assignment.departedAt, departed, 'own row keeps its Depart stamp');
    assert.strictEqual(calls.listArgs.include.carRequest.select.assignment.select.departedAt, true, 'list select must fetch assignment.departedAt');
    assert.strictEqual(calls.groupArgs.select.assignment.select.departedAt, true, 'shared-trip select must fetch assignment.departedAt');
  });

  await test('list API select includes requested trip dates for the Request Date column', async () => {
    const startDate = new Date('2027-01-05T02:00:00Z');
    const endDate = new Date('2027-01-05T10:00:00Z');
    const rows = [
      {
        id: 'r-future', docNumber: 'CAR-202701-0001', status: 'PENDING_APPROVAL',
        carRequest: { vehicleId: null, sharedTripId: null, startDate, endDate, assignment: null },
      },
    ];
    const { svc, calls } = makeService(rows, []);
    const res = await (svc as any).list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', mine: true }, ACTOR);
    assert.strictEqual(res.items[0].carRequest.startDate, startDate, 'future request keeps its requested start');
    assert.strictEqual(res.items[0].carRequest.endDate, endDate, 'future request keeps its requested end');
    assert.strictEqual(calls.listArgs.include.carRequest.select.startDate, true, 'list select must fetch startDate');
    assert.strictEqual(calls.listArgs.include.carRequest.select.endDate, true, 'list select must fetch endDate');
  });

  await test('own taps always win — no sharedRide, but the 🔗 Shared trip badge still shows', async () => {
    const ownNoted = new Date('2026-10-30T05:00:00Z');
    const rows = [
      {
        id: 'r-81', docNumber: 'CAR-202610-0081', status: 'IN_PROGRESS',
        carRequest: {
          vehicleId: 'v1', sharedTripId: GROUP,
          assignment: { driverNotedAt: ownNoted, driverArrivedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null },
        },
      },
    ];
    const items = await list(rows, [
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0081', status: 'IN_PROGRESS' }, assignment: { driverNotedAt: new Date('2026-10-30T09:00:00Z'), driverArrivedAt: null, driverBackAtOfficeAt: null } },
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0084', status: 'IN_PROGRESS' }, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null } },
    ]);
    assert.strictEqual(items[0].carRequest.sharedRide, undefined, 'own row keeps its own taps');
    assert.deepStrictEqual(items[0].carRequest.sharedWith, ['CAR-202610-0084'], 'the badge does not depend on who carries the taps');
  });

  await test('a solo (unshared) row is untouched — no group lookup, no sharedRide', async () => {
    const rows = [
      {
        id: 'r-90', docNumber: 'CAR-202610-0090', status: 'IN_PROGRESS',
        carRequest: { vehicleId: 'v2', sharedTripId: null, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null } },
      },
    ];
    const items = await list(rows, []);
    assert.strictEqual(items[0].carRequest.sharedRide, undefined);
    assert.strictEqual(items[0].carRequest.sharedWith, undefined, 'a solo request is never badged as shared');
  });

  await test('a shared group where NOBODY has tapped yet stays pending (no phantom ✓)', async () => {
    const rows = [
      {
        id: 'r-95', docNumber: 'CAR-202610-0095', status: 'IN_PROGRESS',
        carRequest: { vehicleId: 'v3', sharedTripId: GROUP, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null } },
      },
    ];
    const items = await list(rows, [
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0095', status: 'IN_PROGRESS' }, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null } },
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0096', status: 'IN_PROGRESS' }, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null } },
    ]);
    assert.strictEqual(items[0].carRequest.sharedRide, undefined, 'an untouched group must still read as waiting');
    assert.deepStrictEqual(items[0].carRequest.sharedWith, ['CAR-202610-0096'], 'an untouched group is still visibly shared');
  });

  await test('a CANCELLED member of the group is not listed as a shared trip (it never rode)', async () => {
    const rows = [
      {
        id: 'r-44', docNumber: 'CAR-202610-0044', status: 'COMPLETED',
        carRequest: { vehicleId: 'v4', sharedTripId: GROUP, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null } },
      },
      {
        id: 'r-45', docNumber: 'CAR-202610-0045', status: 'CANCELLED',
        carRequest: { vehicleId: null, sharedTripId: GROUP, assignment: null },
      },
    ];
    const items = await list(rows, [
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0044', status: 'COMPLETED' }, assignment: { driverNotedAt: new Date(), driverArrivedAt: null, driverBackAtOfficeAt: null } },
      { sharedTripId: GROUP, request: { docNumber: 'CAR-202610-0045', status: 'CANCELLED' }, assignment: null },
    ]);
    assert.strictEqual(items[0].carRequest.sharedWith, undefined, 'a cancelled companion must not badge the ride');
    assert.strictEqual(items[1].carRequest.sharedWith, undefined, 'a cancelled row itself must not be badged as a shared ride');
  });

  await test('shared group members expose the group max endDate as sharedEndDate (EtaChip effective end)', async () => {
    const earlyEnd = new Date('2027-01-05T08:00:00Z');
    const lateEnd = new Date('2027-01-05T11:30:00Z');
    const rows = [
      {
        id: 'r-e1', docNumber: 'CAR-202701-0101', status: 'IN_PROGRESS',
        carRequest: { vehicleId: 'v1', sharedTripId: GROUP, startDate: new Date('2027-01-05T02:00:00Z'), endDate: earlyEnd, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null } },
      },
      {
        id: 'r-e2', docNumber: 'CAR-202701-0102', status: 'IN_PROGRESS',
        carRequest: { vehicleId: 'v1', sharedTripId: GROUP, startDate: new Date('2027-01-05T02:00:00Z'), endDate: lateEnd, assignment: { driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null } },
      },
    ];
    const { svc, calls } = makeService(rows, [
      { sharedTripId: GROUP, endDate: earlyEnd, request: { docNumber: 'CAR-202701-0101', status: 'IN_PROGRESS' }, assignment: null },
      { sharedTripId: GROUP, endDate: lateEnd, request: { docNumber: 'CAR-202701-0102', status: 'IN_PROGRESS' }, assignment: null },
    ]);
    const res = await (svc as any).list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST' }, ACTOR);
    for (const item of res.items) {
      assert.strictEqual(new Date(item.carRequest.sharedEndDate).getTime(), lateEnd.getTime(), `${item.docNumber} must use the group max endDate`);
    }
    assert.strictEqual(calls.groupArgs.select.endDate, true, 'shared-trip select must fetch endDate for group max');
  });

  await test('mixed list API (My Requests) fetches carRequest dates without a docType', async () => {
    const { svc, calls } = makeService([], []);
    await (svc as any).list({ page: 1, pageSize: 100, mine: true }, ACTOR);
    assert.strictEqual(calls.listArgs.include.carRequest.select.startDate, true, 'mixed list must fetch startDate for car requests');
    assert.strictEqual(calls.listArgs.include.carRequest.select.endDate, true, 'mixed list must fetch endDate for car requests');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
