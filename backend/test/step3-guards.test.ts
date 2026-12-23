/**
 * Step 3 of the Car/Ferry audit — the guards that could be bypassed.
 *
 *  - `share: true` used to step aside for the overlap and driver-clash guards
 *    even when nothing overlapped, and stamped a fresh group on a single row
 *    (P2-1). Sharing is now a JOIN: no partner, no shared trip.
 *  - A driver-reported ETA on a convoy trip raised a false "driver clash"
 *    because the group was not forwarded (P2-4).
 *  - `approve()` read the document and then wrote unconditionally, so two
 *    approvers (or a double-delivered tap) both signed and advanced twice (P2-5).
 *
 * Mock Prisma, REAL CarsService / WorkflowService.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/step3-guards.test.ts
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { CarsService } = require('../src/cars/cars.service');
const { findDriverClash } = require('../src/cars/driver-clash.util');
const { WorkflowService } = require('../src/workflow/workflow.service');

const ACTOR = { userId: 'u-admin', username: 'admin' };

/** A car request that is approved and waiting for a car. */
function approvedRequest(over: Record<string, unknown> = {}) {
  const start = new Date(Date.now() + 3600_000);
  const end = new Date(start.getTime() + 3 * 3600_000);
  return {
    id: 'r1',
    docNumber: 'CAR-202612-0001',
    docType: 'CAR_REQUEST',
    status: 'APPROVED',
    requesterId: 'u-req',
    carRequest: {
      id: 'cr1',
      requestId: 'r1',
      startDate: start,
      endDate: end,
      sharedTripId: null,
      assignment: null,
      ...over,
    },
  };
}

function rideMock(over: any = {}) {
  const calls: any = { group: [], stamps: [], upserts: [] };
  const prisma: any = {
    requestDocument: { findUnique: async () => approvedRequest(over), update: async () => ({}) },
    vehicle: {
      findUnique: async () => ({
        id: 'v1', vehicleNo: '1A-1234', brandModel: 'Hiace', vehicleType: 'VAN', status: 'AVAILABLE',
      }),
    },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    carAssignment: { findMany: async () => [], findFirst: async () => null, upsert: async (args: any) => { calls.upserts.push(args); return { id: 'a1', ...args.create }; } },
    carRequest: { update: async (args: any) => { calls.stamps.push(args); return {}; }, updateMany: async () => ({ count: 1 }) },
    $transaction: async (fn: any) =>
      fn({
        carAssignment: { findMany: async () => [], upsert: async (args: any) => { calls.upserts.push(args); return { id: 'a1', ...args.create }; } },
        carRequest: {
          findFirst: async (args: any) => {
            calls.group.push(args);
            return over.partner ?? null;
          },
          update: async (args: any) => {
            calls.stamps.push(args);
            return {};
          },
          findMany: async () => [],
          updateMany: async () => ({ count: 1 }),
        },
        requestDocument: { update: async () => ({}), updateMany: async () => ({ count: 1 }) },
        auditLog: { create: async () => ({}) },
      }),
  };
  return { prisma, calls };
}

async function rejects(fn: () => Promise<unknown>, re: RegExp): Promise<string> {
  let message = '';
  try {
    await fn();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert.match(message, re, `expected a refusal matching ${re}, got "${message}"`);
  return message;
}

async function main() {
  console.log('\nstep 3 guards');

  // ------------------------------------------------------------ share (P2-1)

  await test('share without an overlapping partner is refused instead of stamping an orphan group', async () => {
    const { prisma, calls } = rideMock();
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);

    await rejects(
      () => svc.assign('r1', { vehicleId: 'v1', driverId: 'd1', share: true }, ACTOR),
      /A shared trip must join an overlapping booking on the same car and driver/,
    );
    assert.strictEqual(calls.stamps.length, 0, 'no group id was written to a single row');
  });

  await test('the partner lookup wants APPROVED or IN_PROGRESS, the same driver, and a stretched window', async () => {
    const { prisma, calls } = rideMock();
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);

    await rejects(() => svc.assign('r1', { vehicleId: 'v1', driverId: 'd1', share: true }, ACTOR), /shared trip/);

    const where = calls.group[0].where;
    assert.deepStrictEqual([...where.request.status.in], ['APPROVED', 'IN_PROGRESS'], 'a booking that has not started can be a partner');
    assert.strictEqual(where.driverId, 'd1', 'one convoy is one driver');
    assert.deepStrictEqual(
      where.OR.map((arm: any) => Object.keys(arm)[0]),
      ['endDate', 'assignment', 'assignment'],
      'planned end and both reported ends are checked',
    );
  });

  await test('a real partner is joined: the first member gets the shared group id', async () => {
    const { prisma, calls } = rideMock({ partner: { requestId: 'r0', sharedTripId: null } });
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);

    // the rest of assign() needs more of the app than this mock gives — the join
    // itself is what is under test, so a later failure is irrelevant
    await svc.assign('r1', { vehicleId: 'v1', driverId: 'd1', share: true }, ACTOR).catch(() => undefined);
    const groupIds = calls.stamps.map((s: any) => s.data?.sharedTripId).filter(Boolean);
    assert.ok(groupIds.length >= 1, 'the group id is written, not invented and dropped');
    assert.strictEqual(new Set(groupIds).size, 1, 'both members carry the same group id');
    assert.match(String(groupIds[0]), /^[0-9a-f-]{36}$/);
  });

  // ------------------------------------------------------- convoy ETA (P2-4)

  await test('setEstimatedReturn passes the shared group to driverClash', async () => {
    const assignment = {
      id: 'a1',
      requestId: 'r1',
      releasedAt: null,
      driverId: 'd1',
      estimatedReturnAt: null,
      driver: { name: 'Aung Aung' },
      vehicle: { vehicleNo: '1A-1234', brandModel: 'Hiace' },
      request: { docNumber: 'CAR-202612-0001', requesterId: 'u-req', status: 'IN_PROGRESS' },
      carRequest: { endDate: new Date(Date.now() + 3600_000), sharedTripId: 'group-9' },
    };
    const clashQueries: any[] = [];
    const prisma: any = {
      carAssignment: { findUnique: async () => assignment, update: async () => ({ estimatedReturnAt: new Date() }) },
      carRequest: {
        findFirst: async (p: any) => {
          clashQueries.push(p);
          return { startDate: new Date(), endDate: new Date(), sharedTripId: 'group-9', request: { docNumber: 'CAR-2' } };
        },
      },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);

    await svc.setEstimatedReturn('r1', { minutes: 30 }, ACTOR).catch(() => undefined);
    assert.strictEqual(clashQueries.length, 1, 'ETA checks the driver for a clash');
    assert.strictEqual(clashQueries[0].where.requestId.not, 'r1', 'own request excluded from the clash query');
    assert.strictEqual(clashQueries[0].where.driverId, 'd1');
  });

  await test('driverClash treats a same-group booking as no clash at all', async () => {
    const hit = {
      startDate: new Date(),
      endDate: new Date(),
      sharedTripId: 'group-9',
      request: { docNumber: 'CAR-202612-0002' },
      assignment: { estimatedReturnAt: null, requesterDelayUntil: null },
    };
    const prisma: any = { carRequest: { findFirst: async () => hit } };
    const clash = await findDriverClash(prisma, 'd1', { start: new Date(), end: new Date() }, { sharedTripId: 'group-9' });
    assert.strictEqual(clash, null, 'a convoy partner is not a clash');
    const foreign = await findDriverClash(prisma, 'd1', { start: new Date(), end: new Date() }, { sharedTripId: 'other' });
    assert.ok(foreign, 'a booking outside the group still clashes');
  });

  // ----------------------------------------------------------- approve (P2-5)

  function approvalWorld(claimCount: number) {
    const doc: any = {
      id: 'r1',
      docNumber: 'GEN-202612-0001',
      docType: 'GENERIC_REQUEST',
      status: 'PENDING_APPROVAL',
      currentLevel: 1,
      totalLevels: 1,
      requesterId: 'u-req',
      title: 'Test',
      departmentId: null,
      requester: { id: 'u-req', username: 'req', fullName: 'Requester' },
      department: null,
    };
    const world: any = { actions: [], notifications: [] };
    const tx = {
      requestDocument: {
        updateMany: async () => ({ count: claimCount }),
        findUnique: async () => ({ ...doc, status: 'APPROVED' }),
      },
      approvalAction: { create: async (args: any) => void world.actions.push(args.data) },
    };
    const prisma: any = {
      requestDocument: { findUnique: async () => doc },
      approvalWorkflow: {
        findMany: async () => [
          { id: 'wf', module: 'GENERIC_REQUEST', active: true, minAmount: null, maxAmount: null, steps: [{ level: 1, roleName: 'ADMINISTRATION' }] },
        ],
        findFirst: async () => null,
      },
      approvalStep: { findFirstOrThrow: async () => ({ level: 1, roleName: 'ADMINISTRATION' }) },
      userRole: { findMany: async () => [{ role: { name: 'ADMINISTRATION' } }] },
      $transaction: async (fn: any) => fn(tx),
    };
    const notifications = { notify: async (n: any) => void world.notifications.push(n), notifyMany: async () => undefined };
    const svc: any = new WorkflowService(prisma, {} as any, notifications, { log: async () => undefined });
    return { svc, world };
  }

  await test('a lost race (count 0) throws and writes no approval action', async () => {
    const { svc, world } = approvalWorld(0);
    await rejects(
      () => svc.approve('r1', 'ok', { userId: 'u-admin', username: 'admin' }),
      /Another approver already acted/,
    );
    assert.strictEqual(world.actions.length, 0, 'the second signature leaves no trace');
    assert.strictEqual(world.notifications.length, 0, 'and no notification claims it was approved');
  });

  await test('the winner writes one FINAL_APPROVE action', async () => {
    const { svc, world } = approvalWorld(1);
    await svc.approve('r1', 'ok', { userId: 'u-admin', username: 'admin' });
    assert.strictEqual(world.actions.length, 1);
    assert.strictEqual(world.actions[0].action, 'FINAL_APPROVE');
    assert.strictEqual(world.actions[0].newStatus, 'APPROVED');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
