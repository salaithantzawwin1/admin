/**
 * Requester delay (⏰ 15/30 on the "car is ready" card) is a PERSISTED hold, not
 * just a chat message: it lands on car_assignments.requesterDelayUntil, stretches
 * effectiveEnd() for every conflict check (so the next trip cannot be dispatched
 * into the driver's wait) and is readable from the Car Panel / handover payload.
 *
 * Mock Prisma + stubbed TimetableService, REAL CarsService.checkAvailability /
 * overlaps / handover.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/requester-delay-window.test.ts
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

type Row = Record<string, any>;

const MIN = 60_000;

/** CarsService with a queue of answers per Prisma call, so query shapes are visible. */
function build(answers: { exemptions?: Row[]; blocks?: Row[]; conflicts?: Row[]; held?: Row[]; own?: Row } = {}) {
  const queries: Row[] = [];
  const prisma: any = {
    carAssignment: {
      findMany: async (args: Row) => {
        queries.push({ model: 'carAssignment.findMany', args });
        // 1st call = "Back at Office" exemptions, 2nd = the held-ride guard
        return args?.select?.requestId !== undefined && args?.select?.request === undefined
          ? answers.exemptions ?? []
          : answers.held ?? [];
      },
      findUnique: async (args: Row) => {
        queries.push({ model: 'carAssignment.findUnique', args });
        return null;
      },
    },
    carRequest: {
      findMany: async (args: Row) => {
        queries.push({ model: 'carRequest.findMany', args });
        return answers.conflicts ?? [];
      },
      findUnique: async (args: Row) => {
        queries.push({ model: 'carRequest.findUnique', args });
        return answers.own ?? null;
      },
    },
    vehicleUnavailability: {
      findFirst: async () => (answers.blocks ?? [])[0] ?? null,
    },
  };
  const timetable = { fleetBufferMinutes: async () => 0 };
  const svc: any = new CarsService(
    prisma,
    {} as any,
    {} as any,
    { notify: async () => undefined } as any,
    { log: async () => undefined } as any,
    {} as any,
    timetable as any,
    { publish: () => undefined } as any,
  );
  return { svc, queries, prisma };
}

function conflictRow(over: Row = {}): Row {
  return {
    requestId: 'r-old',
    sharedTripId: null,
    startDate: new Date(Date.now() - 5 * 3600_000),
    endDate: new Date(Date.now() - 3600_000),
    request: { docNumber: 'CAR-202612-0009' },
    assignment: { estimatedReturnAt: null, requesterDelayUntil: null },
    ...over,
  };
}

(async () => {
  console.log('requester-delay-window');

  const start = new Date(Date.now() + 3600_000);
  const end = new Date(start.getTime() + 3600_000);
  const startIso = start.toISOString();
  const endIso = end.toISOString();

  await test('the SQL net asks for requesterDelayUntil too (not just endDate/ETA)', async () => {
    const { svc, queries } = build();
    await svc.checkAvailability('v-1', startIso, endIso);
    const q = queries.find((x) => x.model === 'carRequest.findMany');
    assert(q, 'the conflict query ran');
    const arms: Row[] = q.args.where.OR ?? [];
    assert(
      arms.some((a) => a.assignment?.requesterDelayUntil?.gt),
      'planned end OR driver ETA OR requester delay reaches the window',
    );
    assert.strictEqual(q.args.select.assignment.select.requesterDelayUntil, true, 'the row carries the column');
  });

  await test('a booking whose planned window closed but the requester is late still blocks', async () => {
    const late = new Date(start.getTime() + 30 * MIN);
    const { svc } = build({ conflicts: [conflictRow({ assignment: { estimatedReturnAt: null, requesterDelayUntil: late } })] });
    const res = await svc.checkAvailability('v-1', startIso, endIso);
    assert.strictEqual(res.available, false, 'the car is waiting — not free');
    assert.strictEqual(res.conflicts.length, 1);
    assert.strictEqual(res.conflicts[0].request.docNumber, 'CAR-202612-0009');
  });

  await test('the same booking without the delay is free (no over-blocking)', async () => {
    const { svc } = build({ conflicts: [conflictRow()] });
    const res = await svc.checkAvailability('v-1', startIso, endIso);
    assert.strictEqual(res.available, true, 'planned end already passed');
  });

  await test('a delay that already elapsed does not hold the car', async () => {
    const past = new Date(Date.now() - 10 * MIN);
    const { svc } = build({ conflicts: [conflictRow({ assignment: { estimatedReturnAt: null, requesterDelayUntil: past } })] });
    const res = await svc.checkAvailability('v-1', startIso, endIso);
    assert.strictEqual(res.available, true, 'the wait is over');
  });

  await test('a released booking with a stale delay never blocks (release clears it)', async () => {
    // the release path writes requesterDelayUntil: null — the query net still has
    // to respect the row: here the row is simply not returned by SQL
    const { svc, queries } = build({ conflicts: [] });
    const res = await svc.checkAvailability('v-1', startIso, endIso);
    assert.strictEqual(res.available, true);
    assert(queries.some((x) => x.model === 'carAssignment.findMany'), 'exemption/hold guards still run');
  });

  await test('handover exposes the delay and keeps the car "not overdue" while waiting', async () => {
    const plannedEnd = new Date(Date.now() - 20 * MIN);
    const until = new Date(Date.now() + 10 * MIN);
    const { svc, prisma } = build();
    prisma.carAssignment.findMany = async () => [
      {
        vehicleId: 'v-1',
        releasedAt: null,
        driverBackAtOfficeAt: null,
        estimatedReturnAt: null,
        requesterDelayUntil: until,
        requesterDelayMinutes: 30,
        vehicle: { vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' },
        driver: { name: 'U Kyaw' },
        trip: { status: 'STARTED' },
        request: {
          id: 'r-1',
          docNumber: 'CAR-202612-0001',
          carRequest: { startDate: new Date(plannedEnd.getTime() - 60 * MIN), endDate: plannedEnd, destination: 'Head Office' },
        },
      },
    ];
    prisma.carRequest.findMany = async () => [
      {
        requestId: 'r-1',
        startDate: plannedEnd,
        endDate: plannedEnd,
        destination: 'Head Office',
        vehicle: { vehicleNo: 'YC-1234' },
        driver: { name: 'U Kyaw' },
        assignment: {
          driverNotedAt: null,
          driverArrivedAt: null,
          driverBackAtOfficeAt: null,
          estimatedReturnAt: null,
          requesterDelayUntil: until,
          requesterDelayMinutes: 30,
        },
        request: { id: 'r-1', docNumber: 'CAR-202612-0001', status: 'IN_PROGRESS' },
      },
    ];
    prisma.vehicleUnavailability.findMany = async () => [];

    const h = await svc.handover();
    const road = h.onRoad[0];
    assert.strictEqual(road.overdue, false, 'the car is still held by the wait, not overdue');
    assert.strictEqual(road.requesterDelayMinutes, 30);
    assert.strictEqual(new Date(road.requesterDelayUntil).getTime(), until.getTime());
    const today = h.today[0];
    assert.strictEqual(today.requesterDelayMinutes, 30, 'the today list carries it for the panel');
    assert(new Date(today.requesterDelayUntil) > new Date(), 'still in the future');
  });

  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
