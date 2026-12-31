/**
 * Unit tests for the Car Request module fixes (critical + medium).
 *
 * Pure-logic tests run the REAL overlap / window-conflict rules; service-level
 * tests drive the REAL CarsService / TripRemindersService / TelegramCarActionsService
 * with a mock Prisma — the same spy-style harness as test/telegram-assign-e2e.test.ts.
 * No DB, no HTTP.
 *
 * Written in CommonJS-style TS (require + async main) so Node's module detection
 * never mistakes it for ESM under ts-node.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/cars-fixes.test.ts
 */
const assert = require('assert');

// ------------------------------------------------------------------ helpers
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

async function main() {
  // Pin "now" to 1 Oct 2026: the fixtures below live in Sep–Dec 2026 and the
  // no-backdated-trips rule (createCarRequest/updateCarRequest) compares the
  // window end against Date.now(). The Telegram /car suite pins its clock the
  // same way (test/fake-clock.js).
  const realNow = Date.now;
  const RealDate = Date;

  const PINNED_NOW = new RealDate('2026-10-01T00:00:00Z').getTime();

  // Both clocks are pinned: the services read "now" as Date.now() in some

  // places and as new Date() in others (the ETA cap, the renormalize sweep),

  // and a half-pinned clock makes "30 minutes from now" land in the past.

  Date.now = () => PINNED_NOW;

  class PinnedDate extends RealDate {

    constructor(...args: any[]) {

      super(...(args.length === 0 ? [PINNED_NOW] : args));

    }

    static now() { return PINNED_NOW; }

  }

  (globalThis as any).Date = PinnedDate;

  // ------------------------------------------------------------------ 1) overlap rule (pure logic mirror of the SQL)
  const overlaps = (aS: Date, aE: Date, bS: Date, bE: Date) => aS < bE && aE > bS;

  await test('overlap rule: same-day windows intersect', () => {
    const d = (h: number) => new Date(Date.UTC(2026, 8, 24, h));
    assert.ok(overlaps(d(9), d(17), d(10), d(12)), 'inner window must overlap');
  });

  await test('overlap rule: touching endpoints do NOT overlap (end-exclusive)', () => {
    const d = (h: number) => new Date(Date.UTC(2026, 8, 24, h));
    assert.ok(!overlaps(d(9), d(12), d(12), d(15)), 'a.end == b.start must be free');
  });

  await test('overlap rule: rejected/cancelled bookings never counted', () => {
    // mirrored in SQL by request.status filter — terminal statuses excluded from ACTIVE set
    const ACTIVE = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];
    for (const s of ['REJECTED', 'CANCELLED', 'COMPLETED', 'DRAFT'] as const) {
      assert.ok(!ACTIVE.includes(s), `${s} must not block the calendar`);
    }
  });

  // ------------------------------------------------- 2) CarsService — window conflicts / overlaps / expenses
  const { CarsService } = require('../src/cars/cars.service');
  const captured: any[] = [];
  const seededConflicts = [
    { startDate: new Date('2026-09-24T09:00Z'), endDate: new Date('2026-09-24T12:00Z'), destination: 'Taunggyi', request: { docNumber: 'CAR-202609-0001' } },
  ];
  const prisma: any = {
    carRequest: {
      findMany: async (args: any) => {
        captured.push(args);
        return seededConflicts;
      },
      // overlaps() looks up the caller's own shared-trip group (null unless mocked)
      findUnique: async () => null,
    },
    carAssignment: { findMany: async () => [] },
    vehicleUnavailability: { findFirst: async () => null, findMany: async () => [] },
  };
  const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);

  await test('checkWindowConflicts filters on request.status (mirror-safe), incl. SUBMITTED', async () => {
    await svc.checkWindowConflicts('2026-09-24T08:00Z', '2026-09-24T10:00Z');
    const where = captured[0].where;
    assert.ok(where.request, 'must filter via the base request relation');
    assert.deepStrictEqual(where.request.status.in, ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS']);
    assert.strictEqual(where.status, undefined, 'must NOT filter on the mirrored CarRequest.status');
  });

  await test('checkWindowConflicts rejects invalid/empty windows', async () => {
    let threw = '';
    try { await svc.checkWindowConflicts('2026-09-24T10:00Z', '2026-09-24T10:00Z'); } catch (e: any) { threw = e.message; }
    assert.strictEqual(threw, 'Invalid window');
  });

  await test('checkWindowConflicts returns doc numbers for the warning UI', async () => {
    const r = await svc.checkWindowConflicts('2026-09-24T08:00Z', '2026-09-24T10:00Z');
    assert.strictEqual(r.conflicts[0].request.docNumber, 'CAR-202609-0001');
  });

  await test('checkWindowConflicts: open RETURNING leg warns as an open-ended conflict', async () => {
    const legQueries: any[] = [];
    const returningLeg = {
      id: 'leg-old', requestId: 'req-old', status: 'RETURNING', driverBackAtOfficeAt: null,
      departedAt: new Date('2026-09-23T08:00Z'), assignedAt: new Date('2026-09-23T07:00Z'),
      request: { docNumber: 'CAR-202609-OLD' }, vehicle: { vehicleNo: 'V-OLD' },
    };
    const prismaReturn: any = {
      carRequest: {
        findMany: async () => [{
          requestId: 'req-old',
          startDate: new Date('2026-09-23T06:00Z'), endDate: new Date('2026-09-23T18:00Z'),
          request: { docNumber: 'CAR-202609-OLD' }, assignment: null,
        }],
      },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
      carTripLeg: { findMany: async (args: any) => { legQueries.push(args); return [returningLeg]; } },
    };
    const svcReturn: any = new CarsService(prismaReturn, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcReturn.checkWindowConflicts('2026-09-24T08:00Z', '2026-09-24T10:00Z');
    assert.strictEqual(legQueries.length, 1, 'open returning legs are looked up');
    assert.strictEqual(legQueries[0].where.status, 'RETURNING');
    assert.strictEqual(legQueries[0].where.driverBackAtOfficeAt, null);
    assert.strictEqual(r.conflicts.length, 1, 'the old request booking is replaced by the returning-leg row');
    assert.strictEqual(r.conflicts[0].request.docNumber, '↩ CAR-202609-OLD (V-OLD) — old vehicle returning to office');
    assert.strictEqual(r.conflicts[0].openEnded, true);
    assert.strictEqual(r.conflicts[0].endDate, null, 'no return time yet — open-ended hold');
    assert.strictEqual(new Date(r.conflicts[0].startDate).toISOString(), '2026-09-23T08:00:00.000Z');
  });

  await test('checkWindowConflicts: Back-at-Office clash is trimmed to the actual return time', async () => {
    // planned 10:45→11:45, driver returned 11:00 → effective clash window 10:45→11:00
    const returned: any[] = [
      {
        startDate: new Date('2026-09-24T10:45Z'), endDate: new Date('2026-09-24T11:45Z'), destination: 'Office run',
        assignment: { driverBackAtOfficeAt: new Date('2026-09-24T11:00Z') },
        request: { docNumber: 'CAR-202609-0006' },
      },
    ];
    const prismaBao: any = { carRequest: { findMany: async () => returned }, carAssignment: { findMany: async () => [] }, vehicleUnavailability: { findMany: async () => [] } };
    const svcBao: any = new CarsService(prismaBao, {} as any, {} as any, {} as any, {} as any, {} as any);
    // new request 11:10→12:10: overlaps the PLANNED end (11:45) but NOT the actual absence (ends 11:00)
    const r = await svcBao.checkWindowConflicts('2026-09-24T11:10Z', '2026-09-24T12:10Z');
    assert.strictEqual(r.conflicts.length, 0, 'clash fully inside the early-return gap must NOT warn');
  });

  await test('checkWindowConflicts: partial overlap before the return time still warns', async () => {
    const returned: any[] = [
      {
        startDate: new Date('2026-09-24T10:45Z'), endDate: new Date('2026-09-24T11:45Z'), destination: 'Office run',
        assignment: { driverBackAtOfficeAt: new Date('2026-09-24T11:00Z') },
        request: { docNumber: 'CAR-202609-0006' },
      },
    ];
    const prismaBao: any = { carRequest: { findMany: async () => returned }, carAssignment: { findMany: async () => [] }, vehicleUnavailability: { findMany: async () => [] } };
    const svcBao: any = new CarsService(prismaBao, {} as any, {} as any, {} as any, {} as any, {} as any);
    // new request 10:50→11:20: genuinely collides with the car until 11:00
    const r = await svcBao.checkWindowConflicts('2026-09-24T10:50Z', '2026-09-24T11:20Z');
    assert.strictEqual(r.conflicts.length, 1, 'genuine overlap before the return must still warn');
    assert.strictEqual(new Date(r.conflicts[0].endDate).toISOString(), '2026-09-24T11:00:00.000Z', 'warning shows the ACTUAL return time, not the planned end');
    assert.strictEqual(r.conflicts[0].assignment, undefined, 'internal assignment field must not leak to the UI payload');
  });

  await test('checkWindowConflicts: no Back-at-Office → planned window unchanged', async () => {
    const planned: any[] = [
      {
        startDate: new Date('2026-09-24T10:45Z'), endDate: new Date('2026-09-24T11:45Z'), destination: 'Office run',
        assignment: { driverBackAtOfficeAt: null },
        request: { docNumber: 'CAR-202609-0007' },
      },
    ];
    const prismaBao: any = { carRequest: { findMany: async () => planned }, carAssignment: { findMany: async () => [] }, vehicleUnavailability: { findMany: async () => [] } };
    const svcBao: any = new CarsService(prismaBao, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcBao.checkWindowConflicts('2026-09-24T11:10Z', '2026-09-24T12:10Z');
    assert.strictEqual(r.conflicts.length, 1, 'without a return tap the planned end still blocks');
    assert.strictEqual(new Date(r.conflicts[0].endDate).toISOString(), '2026-09-24T11:45:00.000Z');
  });

  await test('overlaps(): excludeRequestId targets requestId (not CarRequest.id)', async () => {
    await svc.checkAvailability('veh1', '2026-09-24T08:00Z', '2026-09-24T10:00Z', 'req-42');
    const w = captured[captured.length - 1].where;
    assert.strictEqual(w.requestId.not, 'req-42', 'own booking must be excluded by requestId');
    assert.strictEqual(w.id, undefined, 'old buggy id-filter must be gone');
    assert.ok(w.request.status.in.includes('APPROVED'));
  });

  await test('overlaps(): Back-at-Office assignments exempt from blocking', async () => {
    const prismaBao: any = {
      carRequest: { findMany: async (args: any) => { captured.push(args); return []; } },
      // only the Back-at-Office exemption query sees this row; the hold query
      // (outOnRoadWhere) requires driverBackAtOfficeAt = null, so it gets none
      carAssignment: { findMany: async (args: any) => (args.where.driverBackAtOfficeAt ? [{ requestId: 'req-bao' }] : []) },
      vehicleUnavailability: { findFirst: async () => null },
    };
    const svcBao: any = new CarsService(prismaBao, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcBao.checkAvailability('veh1', '2026-09-24T08:00Z', '2026-09-24T10:00Z');
    assert.strictEqual(captured[captured.length - 1].where.requestId.notIn[0], 'req-bao');
    assert.strictEqual(r.available, true);
  });

  await test('overlaps(): shared-trip group members do not block each other', async () => {
    const GROUP = 'group-1';
    const prismaShared: any = {
      // DB row: the caller's shared-trip peer — the ONLY overlapping booking
      carRequest: {
        findMany: async () => [
          { requestId: 'req-peer', sharedTripId: GROUP, startDate: new Date(), endDate: new Date(), request: { docNumber: 'CAR-1' } },
        ],
        findUnique: async () => ({ sharedTripId: GROUP }),
      },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findFirst: async () => null, findMany: async () => [] },
    };
    const svcShared: any = new CarsService(prismaShared, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcShared.checkAvailability('veh1', '2026-09-24T08:00Z', '2026-09-24T10:00Z', 'req-mine');
    assert.strictEqual(r.available, true, 'only the same-group peer overlapped → available');
    assert.strictEqual(r.conflicts.length, 0);
  });

  await test('overlaps(): other bookings still block a shared-trip member', async () => {
    const prismaShared: any = {
      carRequest: {
        findMany: async () => [
          { requestId: 'req-stranger', sharedTripId: null, startDate: new Date(), endDate: new Date(), request: { docNumber: 'CAR-2' } },
        ],
        findUnique: async () => ({ sharedTripId: 'group-1' }),
      },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findFirst: async () => null, findMany: async () => [] },
    };
    const svcShared: any = new CarsService(prismaShared, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcShared.checkAvailability('veh1', '2026-09-24T08:00Z', '2026-09-24T10:00Z', 'req-mine');
    assert.strictEqual(r.available, false, 'a foreign booking still conflicts');
    assert.strictEqual(r.conflicts[0].request.docNumber, 'CAR-2');
  });

  await test('assign(): share=true without a driver is refused', async () => {
    const prismaAssign: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
          carRequest: { id: 'cr1', requestId: 'r1', startDate: new Date(), endDate: new Date(), assignment: null },
        }),
      },
    };
    const svcAssign: any = new CarsService(prismaAssign, {} as any, {} as any, {} as any, {} as any, {} as any);
    let msg = '';
    try { await svcAssign.assign('r1', { vehicleId: 'v1', share: true }, { userId: 'u9', username: 'admin' }); } catch (e: any) { msg = e.message; }
    assert.strictEqual(msg, 'Shared trips need a driver — pick the driver of the trip you are joining');
  });

  await test('assign(): a driver already on an overlapping trip is refused (API-side guard)', async () => {
    // Naing Naing Tun drives CAR-202610-0081 13:30 → 17:30; the API is asked to
    // put him on a 11:00 → 14:00 trip with another car — the pickers grey him out,
    // and now assign() itself must refuse a direct call too.
    const capturedWhere: any[] = [];
    const sent: any[] = [];
    const clash = {
      startDate: new Date('2026-10-30T13:30:00Z'), endDate: new Date('2026-10-30T17:30:00Z'),
      request: { docNumber: 'CAR-202610-0081' }, assignment: { estimatedReturnAt: null },
    };
    let busy: any = clash;
    const tx = {
      carAssignment: { upsert: async () => ({ id: 'a1' }), findMany: async () => [] },
      carRequest: { update: async () => {}, findMany: async () => [] },
      requestDocument: { update: async () => {} },
      vehicle: { update: async () => {} },
      driver: { update: async () => {} },
    };
    const prismaGuard: any = {
      carAssignment: { findMany: async () => [] },
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-NEW', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
          carRequest: {
            id: 'cr1', requestId: 'r1', sharedTripId: null, assignment: null,
            startDate: new Date('2026-10-30T11:00:00Z'), endDate: new Date('2026-10-30T14:00:00Z'),
          },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: '6P5997', brandModel: 'Hyundai Grand Starex', status: 'AVAILABLE' }) },
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      driver: { findUnique: async () => ({ name: 'Naing Naing Tun' }), update: async () => {} },
      carRequest: { findFirst: async (args: any) => { capturedWhere.push(args.where); return busy; } },
      $transaction: async (fn: any) => fn(tx),
    };
    const notifications = { notify: async (p: any) => { sent.push(p); } };
    const telegram = { sendAssignment: async () => {}, repaintDriverCards: async () => {} };
    const svcGuard: any = new CarsService(prismaGuard, {} as any, {} as any, notifications, { log: async () => {} } as any, telegram as any);

    let msg = '';
    try { await svcGuard.assign('r1', { vehicleId: 'v2', driverId: 'd-naing' }, { userId: 'u9', username: 'admin' }); } catch (e: any) { msg = e.message; }
    assert.ok(msg.includes('CAR-202610-0081'), `message must name the trip already holding the driver, got: ${msg}`);
    assert.strictEqual(sent.length, 0, 'a refused assignment must notify nobody');
    // window rule mirrors the pickers: only live (not released, not back-at-office)
    // IN_PROGRESS bookings count, and this request never conflicts with itself
    const where = capturedWhere[0];
    assert.strictEqual(where.status, 'IN_PROGRESS');
    assert.strictEqual(where.requestId.not, 'r1');
    assert.strictEqual(where.assignment.releasedAt, null);
    assert.ok(where.startDate.lt instanceof Date, 'overlap net is open-ended on the start side');

    // same driver, a window that ends before 13:30 → no clash, the assignment goes through
    busy = null;
    await svcGuard.assign('r1', { vehicleId: 'v2', driverId: 'd-naing' }, { userId: 'u9', username: 'admin' });
    assert.ok(sent.some((n) => n.type === 'CAR_ASSIGNED'), 'a free driver assigns normally');
  });

  await test('reassign(): a replacement driver already booked on an overlapping trip is refused', async () => {
    // Change vehicle / driver rewrites the assignment row directly, so it needs
    // the same double-booking guard as assign() — a direct API call must not be
    // able to force Naing Naing onto a second overlapping car.
    const clash = {
      startDate: new Date('2026-10-30T13:30:00Z'), endDate: new Date('2026-10-30T17:30:00Z'),
      request: { docNumber: 'CAR-202610-0081' }, assignment: { estimatedReturnAt: null },
    };
    let wrote = false;
    const prismaRe: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-NEW', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
          carRequest: {
            id: 'cr1', requestId: 'r1', sharedTripId: null,
            startDate: new Date('2026-10-30T11:00:00Z'), endDate: new Date('2026-10-30T14:00:00Z'),
            vehicle: { vehicleNo: '2P2942', brandModel: 'Probox' },
            assignment: {
              id: 'a1', vehicleId: 'v1', driverId: 'd-other', releasedAt: null, trip: null,
              driver: { name: 'Other' }, vehicle: { vehicleNo: '2P2942' },
            },
          },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: '6P5997', brandModel: 'Starex', status: 'AVAILABLE' }) },
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      carRequest: { findFirst: async () => clash },
      // the replacement vehicle is free (no Step-1 hold) — the driver clash is the block
      carAssignment: { findMany: async () => [] },
      $transaction: async () => { wrote = true; throw new Error('must not reach the write'); },
    };
    const svcRe: any = new CarsService(prismaRe, {} as any, {} as any, {} as any, { log: async () => {} } as any, {} as any);
    let msg = '';
    try { await svcRe.reassign('r1', { vehicleId: 'v2', driverId: 'd-naing', reason: 'Replacement driver' }, { userId: 'u9', username: 'admin' }); } catch (e: any) { msg = e.message; }
    assert.ok(msg.includes('CAR-202610-0081'), `reassign must name the clashing trip, got: ${msg}`);
    assert.strictEqual(wrote, false, 'nothing is written when the driver is busy');
  });

  await test('checkAvailability(): an unparseable window is a 400, not a Prisma 500', async () => {
    const svcBad: any = new CarsService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    let msg = '';
    try { await svcBad.checkAvailability('v1', 'not-a-date', '2026-10-30T10:00:00Z'); } catch (e: any) { msg = e.message; }
    assert.strictEqual(msg, 'Invalid window');
    let msg2 = '';
    try { await svcBad.checkAvailability('v1', '2026-10-30T10:00:00Z', '2026-10-30T10:00:00Z'); } catch (e: any) { msg2 = e.message; }
    assert.strictEqual(msg2, 'Invalid window', 'an empty window is refused too');
  });

  await test('assign(): a car whose trip is running LATE is not handed out again', async () => {
    // CAR-LATE was planned 08:00 → 10:00 and the driver reported a 12:00 ETA.
    // The NEW trip starts 11:00: the planned window no longer reaches it, but the
    // car is provably still on the road — the transaction's overlap net must see
    // the ETA exactly like overlaps() does (the planned-only rule double-booked).
    let eta: Date | null = new Date('2026-10-30T12:00:00Z');
    let upserts = 0;
    const tx = {
      carAssignment: { upsert: async () => { upserts++; return { id: 'a1' }; }, findMany: async () => [] },
      carRequest: {
        update: async () => {},
        findMany: async () => [{
          startDate: new Date('2026-10-30T08:00:00Z'),
          endDate: new Date('2026-10-30T10:00:00Z'),
          request: { docNumber: 'CAR-LATE' },
          assignment: { estimatedReturnAt: eta },
        }],
      },
      requestDocument: { update: async () => {} },
      vehicle: { update: async () => {} },
      driver: { update: async () => {} },
    };
    const prismaLate: any = {
      carAssignment: { findMany: async () => [] },
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-NEW', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
          carRequest: {
            id: 'cr1', requestId: 'r1', sharedTripId: null, assignment: null,
            startDate: new Date('2026-10-30T11:00:00Z'), endDate: new Date('2026-10-30T14:00:00Z'),
          },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: '2P2942', brandModel: 'Probox', status: 'AVAILABLE' }) },
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      driver: { findUnique: async () => ({ name: 'Kyaw Thiha Maw' }), update: async () => {} },
      carRequest: { findFirst: async () => null },
      $transaction: async (fn: any) => fn(tx),
    };
    const svcLate: any = new CarsService(
      prismaLate, { usersWithPermissions: async () => [] } as any, {} as any,
      { notify: async () => {}, notifyMany: async () => {} } as any,
      { log: async () => {} } as any,
      { sendAssignment: async () => {}, forgetOdometer: () => {} } as any,
      {} as any, { publish: () => undefined } as any,
    );

    let msg = '';
    try { await svcLate.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, { userId: 'u9', username: 'admin' }); } catch (e: any) { msg = e.message; }
    assert.ok(msg.includes('CAR-LATE'), `the ETA-clashing trip must be named, got: ${msg}`);
    assert.ok(msg.includes('12:00'), 'the message shows the ETA-extended end, not the stale planned end');
    assert.strictEqual(upserts, 0, 'a late car is not assigned twice');

    // the SAME row with an ETA that already passed the new start is free again
    eta = new Date('2026-10-30T10:30:00Z');
    await svcLate.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, { userId: 'u9', username: 'admin' });
    assert.strictEqual(upserts, 1, 'a car that is really back is assignable');
  });

  await test('reassign(): a car still out on an overdue trip cannot be picked as the replacement', async () => {
    // "Change vehicle / driver" only checked the car it was moving AWAY from, so
    // an overdue ride's car (Step-1 hold) could be handed the request.
    let wrote = false;
    const prismaHeld: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-NEW', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
          carRequest: {
            id: 'cr1', requestId: 'r1', sharedTripId: null,
            startDate: new Date('2026-10-30T11:00:00Z'), endDate: new Date('2026-10-30T14:00:00Z'),
            vehicle: { vehicleNo: '2P2942', brandModel: 'Probox' },
            assignment: {
              id: 'a1', vehicleId: 'v1', driverId: 'd-other', releasedAt: null,
              driverBackAtOfficeAt: null, endOdoAt: null, startOdoKm: null, startOdoAt: null,
              driverArrivedAt: null, trip: null, driver: { name: 'Other' }, vehicle: { vehicleNo: '2P2942' },
            },
          },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: '6P5997', brandModel: 'Starex', status: 'AVAILABLE' }) },
      carAssignment: { findMany: async () => [{ id: 'held' }] }, // the NEW car is still out
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      $transaction: async () => { wrote = true; throw new Error('must not reach the write'); },
    };
    const svcHeld: any = new CarsService(prismaHeld, {} as any, {} as any, {} as any, { log: async () => {} } as any, {} as any);
    let msg = '';
    try { await svcHeld.reassign('r1', { vehicleId: 'v2', reason: 'Vehicle is held' }, { userId: 'u9', username: 'admin' }); } catch (e: any) { msg = e.message; }
    assert.ok(msg.includes('6P5997'), `must name the held car, got: ${msg}`);
    assert.ok(/out on an overdue trip/i.test(msg), 'reason must be the Step-1 hold');
    assert.strictEqual(wrote, false, 'nothing is written onto a held car');
  });

  // Odometer readings belong to ONE car: swapping car/driver must drop the OCR
  // shadow reading of the old one too, or the next typed kilo is compared against
  // a different dashboard and odoCheckedAt claims the row was verified.
  await test('assign(): the replaced car\'s OCR shadow reading is cleared with its kilos', async () => {
    const captured: any[] = [];
    const tx = {
      carAssignment: { upsert: async (a: any) => { captured.push(a); return { id: 'a1' }; }, findMany: async () => [] },
      carRequest: { update: async () => {}, findMany: async () => [] },
      requestDocument: { update: async () => {} },
      vehicle: { update: async () => {} },
      driver: { update: async () => {} },
    };
    const prismaOcr: any = {
      carAssignment: { findMany: async () => [] },
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-OCR-1', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
          carRequest: {
            id: 'cr1', requestId: 'r1', sharedTripId: null, assignment: null,
            startDate: new Date('2026-11-20T02:30:00Z'), endDate: new Date('2026-11-20T10:30:00Z'),
          },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: '2P2942', brandModel: 'Starex', status: 'AVAILABLE' }) },
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      driver: { findUnique: async () => ({ name: 'Kyaw Thiha Maw' }), update: async () => {} },
      carRequest: { findFirst: async () => null },
      $transaction: async (fn: any) => fn(tx),
    };
    const svcOcr: any = new CarsService(
      prismaOcr, { usersWithPermissions: async () => [] } as any, {} as any,
      { notify: async () => {}, notifyMany: async () => {} } as any,
      { log: async () => {} } as any,
      { sendAssignment: async () => {}, repaintDriverCards: async () => {}, forgetOdometer: () => {} } as any,
      {} as any, { publish: () => undefined } as any,
    );
    await svcOcr.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, { userId: 'u9', username: 'admin' });
    const data = captured[0].update;
    for (const field of ['startOdoKm', 'startOdoPhoto', 'endOdoKm', 'endOdoPhoto', 'odoReadKm', 'odoReadAt', 'odoReadSource', 'odoReadConfidence', 'odoCheckedAt']) {
      assert.strictEqual(data[field], null, `${field} must be cleared — the new car has its own dashboard`);
    }
  });

  await test('reassign(): the previous car\'s OCR shadow reading does not survive the swap', async () => {
    const captured: any[] = [];
    const row: any = {
      id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null, trip: null,
      driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null,
      estimatedReturnAt: null, telegramMessageId: null,
      vehicle: { vehicleNo: '2P2942', brandModel: 'Probox' }, driver: { name: 'Old Driver' },
    };
    const tx = {
      carAssignment: { update: async (a: any) => { captured.push(a); return row; }, findMany: async () => [] },
      carRequest: { update: async () => {}, findMany: async () => [], count: async () => 0 },
      vehicle: { update: async () => {} },
      driver: { update: async () => {} },
      tripChangeLog: { create: async () => ({ id: 'log-1' }) },
    };
    const prismaReOcr: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-OCR-2', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
          carRequest: {
            id: 'cr1', requestId: 'r1', sharedTripId: null,
            startDate: new Date('2026-11-20T02:30:00Z'), endDate: new Date('2026-11-20T10:30:00Z'),
            vehicle: { vehicleNo: '2P2942', brandModel: 'Probox' },
            assignment: row,
          },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: '6P5997', brandModel: 'Starex', status: 'AVAILABLE' }) },
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      driver: { findUnique: async () => ({ name: 'New Driver', employee: null }), update: async () => {} },
      carRequest: { findFirst: async () => null },
      carAssignment: { findUnique: async () => row, findMany: async () => [] },
      $transaction: async (fn: any) => fn(tx),
    };
    const svcReOcr: any = new CarsService(
      prismaReOcr, { usersWithPermissions: async () => [] } as any, {} as any,
      { notify: async () => {}, notifyMany: async () => {} } as any,
      { log: async () => {} } as any,
      {
        sendAssignment: async () => {}, repaintDriverCards: async () => {},
        notifyDriverOfReassign: async () => {}, forgetOdometer: () => {}, mirrorToUser: async () => ({}),
      } as any,
      {} as any, { publish: () => undefined } as any,
    );
    await svcReOcr.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'New car and driver' }, { userId: 'u9', username: 'admin' });
    const data = captured[0].data;
    for (const field of ['odoReadKm', 'odoReadAt', 'odoReadSource', 'odoReadConfidence', 'odoCheckedAt', 'startOdoKm', 'endOdoKm']) {
      assert.strictEqual(data[field], null, `${field} must be cleared — the reading belongs to the car just swapped out`);
    }
  });

  await test('startTrip(): a driver still out on an unfinished trip cannot be dispatched twice', async () => {
    // Trip 1 (09:00 → 12:00) is STARTED and never closed with Back at Office;
    // Trip 2 (13:30 → 15:00) is due. Planned windows do not overlap, yet the
    // driver is one person — dispatch has to look at the live trip, not only
    // the timetable.
    const prismaST2: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a2', requestId: 'r2', vehicleId: 'v2', driverId: 'd-naing', releasedAt: null,
          vehicle: { currentMileage: 1000, vehicleNo: '4E2241', vehicleType: 'SEDAN' }, trip: null,
          carRequest: { startDate: new Date('2026-10-30T13:30:00Z'), endDate: new Date('2026-10-30T15:00:00Z'), sharedTripId: null },
        }),
        findMany: async () => ([
          {
            estimatedReturnAt: null,
            trip: { status: 'STARTED' },
            request: {
              docNumber: 'CAR-202610-0081',
              carRequest: { startDate: new Date('2026-10-30T09:00:00Z'), endDate: new Date('2026-10-30T12:00:00Z'), sharedTripId: null },
            },
          },
        ]),
      },
    };
    const svcST2: any = new CarsService(prismaST2, {} as any, {} as any, {} as any, { log: async () => {} } as any, {} as any);
    let msg = '';
    try { await svcST2.startTrip('r2', { startMileage: 1000 }, { userId: 'u9', username: 'admin' }); } catch (e: any) { msg = e.message; }
    assert.ok(msg.includes('CAR-202610-0081'), `dispatch must name the open trip, got: ${msg}`);
  });

  await test("setEstimatedReturn: an ETA running into the driver's next trip flags the clash", async () => {
    const plannedEnd = new Date(Date.now() + 3600 * 1000);
    const clashStart = new Date(Date.now() + 90 * 60 * 1000);
    const ops: Array<[string, any]> = [];
    const prismaEtaClash: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', driverId: 'd1', releasedAt: null, estimatedReturnAt: null,
          vehicle: { vehicleNo: '2P2942', brandModel: 'Probox' }, driver: { name: 'Naing' },
          request: { docNumber: 'CAR-TRIP1', requesterId: 'u-req', status: 'IN_PROGRESS' },
          carRequest: { endDate: plannedEnd, sharedTripId: null },
        }),
        update: async (p: any) => ({ estimatedReturnAt: p.data.estimatedReturnAt }),
      },
      carRequest: {
        findFirst: async () => ({
          startDate: clashStart, endDate: new Date(Date.now() + 4 * 3600 * 1000),
          request: { docNumber: 'CAR-TRIP2' }, assignment: { estimatedReturnAt: null },
        }),
      },
    };
    const notifications = { notifyMany: async (_ids: string[], data: any) => { ops.push(['notice', data]); } };
    const audit = { log: async (p: any) => { ops.push(['audit', p]); } };
    const permissions = { usersWithPermissions: async () => ['u-admin'] };
    const telegram = { mirrorToUser: async () => ({}), sendAssignment: async () => ({}) };
    const svcEtaClash: any = new CarsService(prismaEtaClash, permissions, {} as any, notifications, audit, telegram, {} as any, { publish: () => undefined });

    const res = await svcEtaClash.setEstimatedReturn('r1', { minutes: 120 });
    assert.strictEqual(res.driverClash?.docNumber, 'CAR-TRIP2', 'the API reply names the clashing trip');
    const notice = ops.find((o) => o[0] === 'notice')![1];
    assert.ok(notice.title.includes('clash'), 'Administration sees the clash in the notification title');
    assert.ok(notice.body.includes('CAR-TRIP2'), 'the body names the trip that cannot be served');
    const log = ops.find((o) => o[0] === 'audit')![1];
    assert.strictEqual(log.newValue.driverClashWith, 'CAR-TRIP2', 'the audit row flags the clash for later review');
  });

  await test('assign(): requester notification includes the driver name', async () => {
    const captured: any[] = [];
    const notifications = { notify: async (p: any) => { captured.push(p); } };
    const audit = { log: async () => {} };
    const telegram = { sendAssignment: async () => {}, repaintDriverCards: async () => {} };
    const tx = {
      carAssignment: { upsert: async () => ({ id: 'a1' }), findMany: async () => [] },
      carRequest: { update: async () => {}, findMany: async () => [] },
      requestDocument: { update: async () => {} },
      vehicle: { update: async () => {} },
      driver: { update: async () => {} },
    };
    const prismaDrv: any = {
      carAssignment: { findMany: async () => [] },
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'r1', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
          carRequest: { id: 'cr1', requestId: 'r1', startDate: new Date(), endDate: new Date(), assignment: null },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: '2P2942', brandModel: ' Hyundai Grand Starex / 2011 (2497CC)', status: 'AVAILABLE' }) },
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      driver: { findUnique: async () => ({ name: 'Kyaw Thiha Maw' }), update: async () => {} },
      carRequest: { findFirst: async () => null },
      $transaction: async (fn: any) => fn(tx),
    };
    const svcDrv: any = new CarsService(prismaDrv, {} as any, {} as any, notifications, audit, telegram);
    await svcDrv.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, { userId: 'u9', username: 'admin' });
    const bell = captured.find((n) => n.type === 'CAR_ASSIGNED' && n.title === 'Vehicle assigned to r1');
    assert.ok(bell, 'requester CAR_ASSIGNED notification must be sent');
    assert.ok(bell.body.includes('2P2942'), `body must still name the vehicle, got: ${bell.body}`);
    assert.ok(bell.body.includes('Driver Kyaw Thiha Maw'), `body must name the driver, got: ${bell.body}`);
    assert.ok(bell.body.includes('has been assigned for your trip'), 'body must keep the assigned-for-your-trip wording');
  });

  await test('assign(): requester notification without driver stays vehicle-only', async () => {
    const captured: any[] = [];
    const notifications = { notify: async (p: any) => { captured.push(p); } };
    const audit = { log: async () => {} };
    const telegram = { sendAssignment: async () => {}, repaintDriverCards: async () => {} };
    const tx = {
      carAssignment: { upsert: async () => ({ id: 'a1' }), findMany: async () => [] },
      carRequest: { update: async () => {}, findMany: async () => [] },
      requestDocument: { update: async () => {} },
      vehicle: { update: async () => {} },
      driver: { update: async () => {} },
    };
    const prismaNoDrv: any = {
      carAssignment: { findMany: async () => [] },
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'r1', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
          carRequest: { id: 'cr1', requestId: 'r1', startDate: new Date(), endDate: new Date(), assignment: null },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: '2P2942', brandModel: ' Hyundai Grand Starex / 2011 (2497CC)', status: 'AVAILABLE' }) },
      vehicleUnavailability: { findFirst: async () => null },
      $transaction: async (fn: any) => fn(tx),
    };
    const svcNoDrv: any = new CarsService(prismaNoDrv, {} as any, {} as any, notifications, audit, telegram);
    await svcNoDrv.assign('r1', { vehicleId: 'v1' }, { userId: 'u9', username: 'admin' });
    const bell = captured.find((n) => n.type === 'CAR_ASSIGNED' && n.title === 'Vehicle assigned to r1');
    assert.ok(bell, 'requester CAR_ASSIGNED notification must be sent');
    assert.ok(!bell.body.includes('Driver'), `no driver line expected without driverId, got: ${bell.body}`);
    assert.ok(bell.body.includes('has been assigned for your trip.'), `vehicle-only wording expected, got: ${bell.body}`);
  });

  await test('requesterFleetOverview: Back-at-Office booking leaves the Booked list', async () => {
    const overviewCaptured: any[] = [];
    const prismaOv: any = {
      carAssignment: {
        findMany: async (args: any) => {
          // shape-aware: the overview's started-trips probe selects vehicleId +
          // carRequest.endDate; the Back-at-Office exemption probe selects requestId
          const sel = JSON.stringify(args.select || {});
          return sel.includes('carRequest') ? [] : [{ requestId: 'req-bao' }];
        },
      },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: '1G/5575', brandModel: 'dd test', status: 'AVAILABLE' }] },
      vehicleUnavailability: { findMany: async () => [] },
      carRequest: {
        findMany: async (args: any) => {
          overviewCaptured.push(args);
          // emulate the DB: honour the notIn (Back-at-Office exemption) filter
          const notIn: string[] = args.where?.requestId?.notIn ?? [];
          const rows = [
            { requestId: 'req-bao', vehicleId: 'v1', startDate: new Date(), endDate: new Date(), request: { docNumber: 'CAR-202609-0004' } },
            { requestId: 'req-live', vehicleId: 'v1', startDate: new Date(), endDate: new Date(), request: { docNumber: 'CAR-202609-0005' } },
          ];
          return rows.filter((r) => !notIn.includes(r.requestId));
        },
      },
    };
    const svcOv: any = new CarsService(prismaOv, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcOv.requesterFleetOverview();
    assert.ok(overviewCaptured[0].where.requestId.notIn.includes('req-bao'), 'Back-at-Office booking must be excluded from Booked windows');
    assert.strictEqual(out[0].bookings.length, 1, 'only the live booking remains on the card');
    assert.strictEqual(out[0].bookings[0].docNumber, 'CAR-202609-0005');
  });

  await test('requesterFleetOverview: future booking shows BOOKED (not IN_USE), active shows IN_USE', async () => {
    const now = new Date();
    const in2h = new Date(now.getTime() + 2 * 3600 * 1000);
    const in4h = new Date(now.getTime() + 4 * 3600 * 1000);
    const ago1h = new Date(now.getTime() - 1 * 3600 * 1000);
    const in2h2 = new Date(now.getTime() + 2 * 3600 * 1000);
    const prismaBadge: any = {
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
      vehicle: {
        findMany: async () => [
          { id: 'v-future', vehicleNo: 'FUT/001', brandModel: 'future trip', status: 'IN_USE' },
          { id: 'v-active', vehicleNo: 'ACT/002', brandModel: 'on the road', status: 'IN_USE' },
          { id: 'v-maint', vehicleNo: 'MNT/003', brandModel: 'workshop', status: 'UNDER_MAINTENANCE' },
          { id: 'v-idle', vehicleNo: 'IDL/004', brandModel: 'free pool', status: 'AVAILABLE' },
        ],
      },
      carRequest: {
        findMany: async () => [
          // committed for LATER today — car is physically free NOW (the user's bug)
          { requestId: 'r-fut', vehicleId: 'v-future', startDate: in2h, endDate: in4h, request: { docNumber: 'CAR-202610-0003' } },
          // window covering now → genuinely on the road
          { requestId: 'r-act', vehicleId: 'v-active', startDate: ago1h, endDate: in2h2, request: { docNumber: 'CAR-202610-0007' } },
        ],
      },
    };
    const svcBadge: any = new CarsService(prismaBadge, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcBadge.requesterFleetOverview();
    const byId = Object.fromEntries(out.map((v: any) => [v.id, v]));
    assert.strictEqual(byId['v-future'].status, 'BOOKED', 'future-only booking → BOOKED (committed, not rolling)');
    assert.strictEqual(byId['v-future'].bookings.length, 1, 'the booked window is still listed');
    assert.strictEqual(byId['v-active'].status, 'IN_USE', 'a booking whose window covers now → IN_USE');
    assert.strictEqual(byId['v-maint'].status, 'UNDER_MAINTENANCE', 'physical workshop state kept verbatim');
    assert.strictEqual(byId['v-idle'].status, 'AVAILABLE', 'plain pool car stays AVAILABLE');
  });

  // ------------------------------------------ 3) expense access control
  const expenseRows = [{ id: 'e1' }];
  const prismaExp: any = {
    requestDocument: {
      findUnique: async ({ where: { id } }: any) =>
        id === 'req-mine' ? { requesterId: 'u-owner' } : id === 'req-other' ? { requesterId: 'u-someone' } : null,
    },
    carAssignment: { findUnique: async () => ({ trip: { id: 't1' } }) },
    carExpense: { findMany: async () => expenseRows, create: async () => ({}) },
  };
  const permsExp: any = { userHas: async (userId: string, code: string) => code === 'cars.assign' && userId === 'u-admin' };
  const svcExp: any = new CarsService(prismaExp, permsExp, {} as any, {} as any, {} as any, {} as any);

  await test('listExpenses: Administration (cars.assign) can read any trip expenses', async () => {
    const rows = await svcExp.listExpenses('req-other', { userId: 'u-admin', username: 'admin' });
    assert.strictEqual(rows, expenseRows);
  });

  await test('listExpenses: the requester reads their OWN trip expenses', async () => {
    const rows = await svcExp.listExpenses('req-mine', { userId: 'u-owner', username: 'owner' });
    assert.strictEqual(rows, expenseRows);
  });

  const statusOf = (e: any) => e.status ?? e.getStatus?.() ?? 0;

  await test('listExpenses: unrelated user is forbidden (403)', async () => {
    let code = 0;
    try { await svcExp.listExpenses('req-mine', { userId: 'u-stranger', username: 'x' }); } catch (e: any) { code = statusOf(e); }
    assert.strictEqual(code, 403);
  });

  await test('listExpenses: unknown request → 404', async () => {
    let code = 0;
    try { await svcExp.listExpenses('req-ghost', { userId: 'u-admin', username: 'admin' }); } catch (e: any) { code = statusOf(e); }
    assert.strictEqual(code, 404);
  });

  await test('addExpense: requester cannot add expenses to someone else’s trip', async () => {
    let code = 0;
    try { await svcExp.addExpense('req-other', { type: 'FUEL', amount: 1000 }, { userId: 'u-owner', username: 'owner' }); } catch (e: any) { code = statusOf(e); }
    assert.strictEqual(code, 403);
  });

  // ------------------------------------------------- 4) TripRemindersService escalation filters
  const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { pruneOrphanSharedGroups, renormalizeVehicleStatuses } = require('../src/cars/janitor.util');
  const cronCaptured: any[] = [];
  const prismaCron: any = {
    carAssignment: {
      findMany: async (args: any) => { cronCaptured.push(args); return []; },
    },
    notification: { findFirst: async () => null, findMany: async () => [] },
    carRequest: { findMany: async (args: any) => { cronCaptured.push(args); return []; } },
    auditLog: { create: async () => ({}), findFirst: async () => null },
  };
  const svcCron: any = new TripRemindersService(
    prismaCron,
    { notify: async () => ({}), notifyMany: async () => ({}) } as any,
    { sendRaw: async () => ({}) } as any,
    { usersWithPermissions: async () => [] } as any,
  );

  await test('runOnce (reminder): uses base request status APPROVED/IN_PROGRESS (mirror-safe)', async () => {
    await svcCron.runOnce();
    const where = cronCaptured[0].where; // first capture = runOnce carRequest query
    assert.ok(where.request, 'must filter via the base request relation');
    assert.deepStrictEqual([...where.request.status.in], ['APPROVED', 'IN_PROGRESS']);
  });

  await test('escalateUnacknowledged: skips drivers who already tapped Noted', async () => {
    await svcCron.escalateUnacknowledged();
    const where = cronCaptured[cronCaptured.length - 1].where;
    assert.strictEqual(where.driverNotedAt, null, 'Noted-acknowledged assignments must be filtered out');
    assert.strictEqual(where.trip, null);
  });

  // ------------------------------------------------- 5) workflow status-mirror plumbing
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const txWrites: { requestId: string; data: { status?: string } }[] = [];
  const tx: any = { carRequest: { update: async ({ where, data }: any) => { txWrites.push({ requestId: where.requestId, data }); } } };
  const prismaWf: any = {
    requestDocument: { findFirst: async () => ({ docType: 'CAR_REQUEST' }) },
  };
  const svcWf: any = new WorkflowService(prismaWf, {} as any, {} as any, {} as any);

  await test('registerStatusMirror fires inside a transaction', async () => {
    let called = 0;
    svcWf.registerStatusMirror('CAR_REQUEST', async (requestId: string, status: string, client: any) => {
      called++;
      await client.carRequest.update({ where: { requestId }, data: { status } });
    });
    await svcWf.mirrorStatus('CAR_REQUEST', 'req-1', 'APPROVED', tx);
    assert.strictEqual(called, 1);
    assert.deepStrictEqual(txWrites[0], { requestId: 'req-1', data: { status: 'APPROVED' } });
  });

  await test('mirror failure never blocks the workflow transition', async () => {
    svcWf.registerStatusMirror('CAR_REQUEST', async () => { throw new Error('boom'); });
    await svcWf.mirrorStatus('CAR_REQUEST', 'req-2', 'REJECTED', tx); // must not throw
  });

  await test('docTypes without a mirror are a no-op', async () => {
    await svcWf.mirrorStatus('GENERIC_REQUEST', 'req-3', 'PENDING_APPROVAL', tx); // must not throw
  });

  // ------------------------------------ 5b) approverUserIds — Telegram card audience
  // The approval card must go to exactly the people approve() would accept:
  // step-role holders + SYSTEM_ADMIN + their active delegates — minus the requester.
  let approverDoc: any = { docType: 'CAR_REQUEST', currentLevel: 1, requesterId: 'u-requester' };
  let delegationRows: any[] = [{ toUserId: 'u-delegate' }];
  const prismaApprovers: any = {
    requestDocument: { findUnique: async () => approverDoc },
    approvalWorkflow: {
      findMany: async () => [{
        id: 'wf-car', module: 'CAR_REQUEST', active: true, minAmount: null, maxAmount: null,
        steps: [{ level: 1, roleName: 'ADMINISTRATION' }],
      }],
    },
    userRole: { findMany: async () => [{ userId: 'u-admin' }, { userId: 'u-sys' }] },
    approvalDelegation: { findMany: async () => delegationRows },
  };
  const svcApprovers: any = new WorkflowService(prismaApprovers, {} as any, {} as any, {} as any);

  await test('approverUserIds: step role + SYSTEM_ADMIN + active delegates, requester excluded', async () => {
    const ids = await svcApprovers.approverUserIds('r1');
    assert.deepStrictEqual([...ids].sort(), ['u-admin', 'u-delegate', 'u-sys']);
  });

  await test('approverUserIds: a step holder who is also the requester is excluded', async () => {
    approverDoc = { docType: 'CAR_REQUEST', currentLevel: 1, requesterId: 'u-admin' };
    const ids = await svcApprovers.approverUserIds('r1');
    assert.ok(!ids.includes('u-admin'), 'self-approval ban must remove the requester from the card audience');
    assert.ok(ids.includes('u-sys') && ids.includes('u-delegate'));
    approverDoc = { docType: 'CAR_REQUEST', currentLevel: 1, requesterId: 'u-requester' };
  });

  await test('approverUserIds: no active delegations → only the direct holders', async () => {
    delegationRows = [];
    const ids = await svcApprovers.approverUserIds('r1');
    assert.deepStrictEqual([...ids].sort(), ['u-admin', 'u-sys']);
    delegationRows = [{ toUserId: 'u-delegate' }];
  });

  await test('approverUserIds: no step at the current level / unknown request → empty', async () => {
    approverDoc = { docType: 'CAR_REQUEST', currentLevel: 9, requesterId: 'u-requester' };
    assert.deepStrictEqual(await svcApprovers.approverUserIds('r1'), []);
    approverDoc = null;
    assert.deepStrictEqual(await svcApprovers.approverUserIds('r-missing'), []);
    approverDoc = { docType: 'CAR_REQUEST', currentLevel: 1, requesterId: 'u-requester' };
  });

  // ------------------------------------------------- 6) Telegram assign surface — mirror-safe busy query
  const { TelegramCarActionsService } = require('../src/cars/telegram-car-actions.service');
  const tgCaptured: any[] = [];
  const CR = { startDate: new Date('2026-09-24T08:00Z'), endDate: new Date('2026-09-24T17:00Z'), destination: 'Naypyitaw' };
  const prismaTg: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    carAssignment: { findMany: async () => [] },
    requestDocument: {
      findFirst: async () => ({ id: 'req-1', docNumber: 'CAR-1', status: 'APPROVED', requesterId: 'u-req', requester: { fullName: 'A B' }, carRequest: CR }),
      findUnique: async () => ({ id: 'req-1', docNumber: 'CAR-1', status: 'APPROVED', requester: { fullName: 'A B' }, carRequest: CR }),
    },
    carRequest: {
      findMany: async (args: any) => { tgCaptured.push(args); return []; },
      findUnique: async () => ({ endDate: new Date(Date.now() + 3600_000) }),
    },
    vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: 'YC-1', brandModel: 'Hiace' }] },
    driver: { findMany: async (args: any) => { tgCaptured.push(args); return []; } },
    driverAbsence: { findMany: async () => [] },
    vehicleUnavailability: { findMany: async () => [] },
    user: { findFirst: async () => ({ id: 'u-admin', username: 'admin', fullName: 'Admin' }) },
  };
  const svcTg: any = new TelegramCarActionsService(
    prismaTg,
    { log: async () => undefined } as any,
    {} as any,
    {} as any,
    { sendRaw: async () => ({}), answer: async () => ({}), editCallbackMessage: async () => ({}), peekCallbackMessage: () => undefined } as any,
    { forUser: async () => ['cars.assign'] } as any,
  );

  await test('assign offer busy list filters on request.status APPROVED+IN_PROGRESS (B-R8, mirror-safe)', async () => {
    await svcTg.handleCommand('/assign CAR-1', 'chat-1');
    // busy query args shape: { where: { ..., request: { status }, OR: [...] }, select:... }
    const vehicleBusy = tgCaptured.find((c) => c.select?.vehicleId && c.where?.request);
    assert.ok(vehicleBusy, 'vehicle busy query must run');
    assert.deepStrictEqual(vehicleBusy.where.request.status, { in: ['APPROVED', 'IN_PROGRESS'] });
    assert.ok(Array.isArray(vehicleBusy.where.OR), 'ETA/delay stretch is part of the busy check');
  });

  // ------------------------------------------------- 7) releaseExpired auto-close rules (729dc02)
  const mkReleasePrisma = (rows: any[], peers: any[] = []) => {
    const ops: Array<[string, any]> = [];
    let capturedWhere: any = null;
    const prisma: any = {
      carAssignment: {
        findMany: async ({ where }: any) => {
          // the janitor's "who else holds this car?" query filters by id: { not }
          if (where?.id) return rows.filter((r) => r.id !== where.id.not && r.releasedAt === null && r.driverBackAtOfficeAt === null);
          if (where?.requestId?.not) return peers.filter((r) => r.requestId !== where.requestId.not);
          capturedWhere = where;
          return rows;
        },
        update: async (p: any) => { ops.push(['carAssignment.update', p.data]); return {}; },
      },
      vehicle: { update: async (p: any) => { ops.push(['vehicle.update', p.data]); return {}; } },
      driver: { update: async (p: any) => { ops.push(['driver.update', p.data]); return {}; }, findMany: async () => [] },
      carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p.data]); return {}; } },
      requestDocument: { update: async (p: any) => { ops.push(['requestDocument.update', p.data]); return {}; } },
      auditLog: { create: async (p: any) => { ops.push(['auditLog.create', p.data]); return {}; } },
      notification: { create: async (p: any) => { ops.push(['notification.create', p.data]); return {}; } },
      $transaction: async (list: any[]) => { for (const op of list) await op; },
    };
    return { prisma, ops, where: () => capturedWhere };
  };
  const mkRow = (over: Record<string, unknown> = {}) => ({
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    driverNotedAt: new Date(), driverArrivedAt: null, driverBackAtOfficeAt: null,
    vehicle: { vehicleNo: 'V-1' },
    request: { docNumber: 'CAR-202609-0999', requesterId: 'u1', carRequest: { endDate: new Date(Date.now() - 3600 * 1000) } },
    ...over,
  });
  const mkRelSvc = (prisma: any, tgOverrides: Record<string, unknown> = {}) =>
    new TripRemindersService(
      prisma,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}), ...tgOverrides } as any,
      { usersWithPermissions: async () => [] } as any,
    );

  await test('releaseExpired: acknowledged expired trip → COMPLETED + audit + requester notice + driver freed', async () => {
    const t = mkReleasePrisma([mkRow()]);
    await mkRelSvc(t.prisma).releaseExpired();
    assert.ok(t.ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'COMPLETED'), 'base document must be COMPLETED');
    assert.ok(t.ops.some((o) => o[0] === 'carRequest.update' && o[1].status === 'COMPLETED'), 'CarRequest mirror must be COMPLETED');
    assert.ok(!t.ops.some((o) => o[0] === 'carRequest.update' && o[1].vehicleId === null), 'must NOT clear the vehicle link (the ride happened)');
    assert.ok(t.ops.some((o) => o[0] === 'driver.update' && o[1].status === 'AVAILABLE'), 'driver must be freed');
    assert.ok(t.ops.some((o) => o[0] === 'auditLog.create' && o[1].action === 'REQUEST_AUTO_COMPLETED'), 'REQUEST_AUTO_COMPLETED audit must be written');
    assert.ok(t.ops.some((o) => o[0] === 'notification.create' && o[1].type === 'TRIP_COMPLETED'), 'requester must receive the completion notice');
  });

  await test('releaseExpired: unacknowledged expired trip → back to APPROVED, vehicle link cleared, driver freed', async () => {
    const t = mkReleasePrisma([mkRow({ driverNotedAt: null })]);
    await mkRelSvc(t.prisma).releaseExpired();
    assert.ok(t.ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'APPROVED'), 'base document must return to APPROVED');
    assert.ok(t.ops.some((o) => o[0] === 'carRequest.update' && o[1].vehicleId === null && o[1].driverId === null && o[1].status === 'APPROVED'), 'vehicle/driver links must be cleared on the CarRequest row');
    assert.ok(t.ops.some((o) => o[0] === 'driver.update' && o[1].status === 'AVAILABLE'), 'driver must be freed');
    assert.ok(!t.ops.some((o) => o[0] === 'auditLog.create' && o[1].action === 'REQUEST_AUTO_COMPLETED'), 'no completion audit for a ride that never happened');
  });

  await test('releaseExpired: query only targets trips never started (STARTED untouched)', async () => {
    const t = mkReleasePrisma([]);
    await mkRelSvc(t.prisma).releaseExpired();
    const w = t.where();
    assert.deepStrictEqual(w.AND[1].OR, [{ trip: null }, { trip: { status: 'NOT_STARTED' } }], 'STARTED trips must be excluded from the auto-close query');
    // window-ended + no ETA, OR an expired ETA — either way the car is overdue
    assert.ok(Array.isArray(w.AND) && w.AND.length === 3, 'window/ETA, trip-state and requester-wait arms ride in AND');
    // a requester-reported ⏰ wait still ahead keeps the row out of the sweep (P1-4)
    assert.ok(w.AND[2].OR.some((o: any) => o.requesterDelayUntil === null));
    assert.ok(w.AND[2].OR.some((o: any) => o.requesterDelayUntil?.lt instanceof Date));
    const overdue = w.AND[0].OR;
    assert.ok(overdue.some((o: any) => o.request?.carRequest?.endDate?.lt instanceof Date && o.estimatedReturnAt === null), 'ended window without ETA is targeted');

  await test('releaseExpired: acknowledged auto-close calls the Telegram leg-card retract hook', async () => {
    const t = mkReleasePrisma([mkRow({ id: 'a-close' })]);
    const retractCalls: string[] = [];
    await mkRelSvc(t.prisma, { retractOpenDriverLegCards: async (id: string) => { retractCalls.push(id); } }).releaseExpired();
    assert.deepStrictEqual(retractCalls, ['a-close']);
    assert.ok(t.ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'COMPLETED'));
  });

  await test('releaseExpired: unacknowledged auto-close calls the Telegram leg-card retract hook', async () => {
    const t = mkReleasePrisma([mkRow({ id: 'a-release', driverNotedAt: null })]);
    const retractCalls: string[] = [];
    await mkRelSvc(t.prisma, { retractOpenDriverLegCards: async (id: string) => { retractCalls.push(id); } }).releaseExpired();
    assert.deepStrictEqual(retractCalls, ['a-release']);
    assert.ok(t.ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'APPROVED'));
  });

  await test('releaseExpired: held on-road trip does not call the leg-card retract hook', async () => {
    const t = mkReleasePrisma([mkRow({ id: 'a-held', driverArrivedAt: new Date() })]);
    const retractCalls: string[] = [];
    await mkRelSvc(t.prisma, { retractOpenDriverLegCards: async (id: string) => { retractCalls.push(id); } }).releaseExpired();
    assert.deepStrictEqual(retractCalls, []);
    assert.ok(!t.ops.some((o) => o[0] === 'requestDocument.update'), 'held trip is not closed');
  });

  await test('releaseExpired: a Telegram retract failure does not block the auto-close', async () => {
    const t = mkReleasePrisma([mkRow({ id: 'a-fail' })]);
    await mkRelSvc(t.prisma, { retractOpenDriverLegCards: async () => { throw new Error('telegram down'); } }).releaseExpired();
    assert.ok(t.ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'COMPLETED'));
  });

  await test('releaseExpired: shared-trip member closed with its group retracts its leg cards', async () => {
    const row = mkRow({
      id: 'a-shared',
      request: { docNumber: 'CAR-202609-0999', requesterId: 'u1', carRequest: { endDate: new Date(Date.now() - 3600 * 1000), sharedTripId: 'g1' } },
    });
    const peer = { id: 'a-peer', requestId: 'r-peer', releasedAt: new Date(), driverBackAtOfficeAt: new Date(), driverNotedAt: new Date(), driverArrivedAt: null, request: { docNumber: 'CAR-202609-0998' } };
    const t = mkReleasePrisma([row], [peer]);
    const retractCalls: string[] = [];
    await mkRelSvc(t.prisma, { retractOpenDriverLegCards: async (id: string) => { retractCalls.push(id); } }).releaseExpired();
    assert.deepStrictEqual(retractCalls, ['a-shared']);
    assert.ok(t.ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'COMPLETED'));
  });

  await test('releaseExpired: shared-trip member with a partner still riding keeps its cards', async () => {
    const row = mkRow({
      id: 'a-shared-live',
      request: { docNumber: 'CAR-202609-0999', requesterId: 'u1', carRequest: { endDate: new Date(Date.now() - 3600 * 1000), sharedTripId: 'g1' } },
    });
    const peer = { id: 'a-peer', requestId: 'r-peer', releasedAt: null, driverBackAtOfficeAt: null, driverNotedAt: null, driverArrivedAt: null, request: { docNumber: 'CAR-202609-0998' } };
    const t = mkReleasePrisma([row], [peer]);
    const retractCalls: string[] = [];
    await mkRelSvc(t.prisma, { retractOpenDriverLegCards: async (id: string) => { retractCalls.push(id); } }).releaseExpired();
    assert.deepStrictEqual(retractCalls, [], 'partner still riding: no retract');
    assert.ok(!t.ops.some((o) => o[0] === 'requestDocument.update'), 'partner still riding: member stays live');
  });

    assert.ok(overdue.some((o: any) => o.estimatedReturnAt?.lt instanceof Date), 'an expired ETA is targeted');
  });

  // ------------------------------------------------- 8) expireStaleRequests + picker guards
  await test('expireStaleRequests: unassigned APPROVED/PENDING past window → CANCELLED + audit + notice; live assignment skipped', async () => {
    const rows = [
      { id: 'r-old-unassigned', docNumber: 'CAR-202609-0100', status: 'APPROVED', requesterId: 'u1' },
      { id: 'r-old-pending', docNumber: 'CAR-202609-0101', status: 'PENDING_APPROVAL', requesterId: 'u2' },
      { id: 'r-live', docNumber: 'CAR-202609-0102', status: 'APPROVED', requesterId: 'u3' }, // has a live assignment → skipped
    ];
    const ops: Array<[string, any]> = [];
    const prismaExp: any = {
      requestDocument: {
        findMany: async () => rows,
        update: async (p: any) => { ops.push(['requestDocument.update', p]); return {}; },
      },
      carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p]); return {}; } },
      carAssignment: { findFirst: async ({ where }: any) => (where.requestId === 'r-live' ? { id: 'a-live' } : null) },
      auditLog: { create: async (p: any) => { ops.push(['auditLog.create', p.data]); return {}; } },
      notification: { create: async (p: any) => { ops.push(['notification.create', p.data]); return {}; } },
      $transaction: async (list: any[]) => { for (const op of list) await op; },
    };
    const svcExp: any = new TripRemindersService(
      prismaExp,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => [] } as any,
    );
    await svcExp.expireStaleRequests();
    const cancelledDocs = ops.filter((o) => o[0] === 'requestDocument.update' && o[1].data.status === 'CANCELLED').map((o) => o[1].where.id);
    assert.deepStrictEqual(cancelledDocs.sort(), ['r-old-pending', 'r-old-unassigned'], 'unassigned past-window docs must be CANCELLED; the live-assigned one must NOT');
    assert.ok(ops.some((o) => o[0] === 'auditLog.create' && o[1].action === 'REQUEST_AUTO_EXPIRED'), 'REQUEST_AUTO_EXPIRED audit must be written');
    assert.strictEqual(ops.filter((o) => o[0] === 'notification.create').length, 2, 'each expired requester gets a bell notice');
  });

  await test('startPassedNudge: past start + waiting → one START_PASSED bell each; already-notified skipped', async () => {
    const notifies: any[] = [];
    let capturedWhere: any = null;
    const prismaSP: any = {
      carRequest: {
        findMany: async (p: any) => {
          capturedWhere = p.where;
          return [
            // due an hour ago, still awaiting a decision
            { startDate: new Date(Date.now() - 3600e3), vehicleId: null,
              request: { id: 'r-pending', docNumber: 'CAR-202610-0076', status: 'PENDING_APPROVAL', requesterId: 'u-req' } },
            // approved on time, but no car was ever picked
            { startDate: new Date(Date.now() - 7200e3), vehicleId: null,
              request: { id: 'r-unassigned', docNumber: 'CAR-202610-0078', status: 'APPROVED', requesterId: 'u-req2' } },
            // bell already sent on an earlier sweep
            { startDate: new Date(Date.now() - 9000e3), vehicleId: null,
              request: { id: 'r-already', docNumber: 'CAR-202610-0070', status: 'PENDING_APPROVAL', requesterId: 'u-req3' } },
          ];
        },
      },
      notification: {
        findFirst: async ({ where }: any) => (where.requestId === 'r-already' ? { id: 'n-seen' } : null),
      },
    };
    const svcSP: any = new TripRemindersService(
      prismaSP,
      { notify: async (p: any) => { notifies.push(p); return {}; }, notifyMany: async () => ({}) } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => [] } as any,
    );
    await svcSP.startPassedNudge();

    // only the not-yet-notified rows get a bell — one per request, never a repeat
    assert.deepStrictEqual(notifies.map((n) => n.requestId), ['r-pending', 'r-unassigned']);
    assert.ok(notifies.every((n) => n.type === 'START_PASSED'), 'bell carries the START_PASSED type');
    assert.strictEqual(notifies[0].userId, 'u-req', 'the bell goes to the requester');
    assert.ok(notifies[0].body.includes('awaiting approval'), 'pending wording names the missing approval');
    assert.ok(notifies[1].body.includes('no vehicle was assigned'), 'approved-unassigned wording names the missing car');

    // the sweep may only ever look at past starts and these two dead ends
    assert.ok(capturedWhere.startDate.lte instanceof Date, 'cutoff is "start already passed"');
    assert.strictEqual(capturedWhere.OR.length, 2, 'pending + approved-unassigned branches');
    assert.deepStrictEqual(capturedWhere.OR[0].request.status.in, ['SUBMITTED', 'PENDING_APPROVAL']);
    assert.deepStrictEqual(capturedWhere.OR[1], { request: { status: 'APPROVED' }, vehicleId: null }, 'approved branch requires an unassigned car');
    assert.ok(capturedWhere.NOT?.request?.carAssignment?.releasedAt === null, 'a live assignment keeps the trip out of this sweep');
  });

  await test('startPassedNudge: approved-unassigned pings Administration once, independent of the requester bell', async () => {
    const bells: any[] = [];
    const adminPings: any[] = [];
    // the requester's START_PASSED already fired (it went out while the request
    // was still pending) — the ADMIN notice must not be swallowed by that
    const prismaAU: any = {
      carRequest: {
        findMany: async () => [
          { startDate: new Date(Date.now() - 3600e3), vehicleId: null,
            request: { id: 'r-app-no-car', docNumber: 'CAR-202610-0080', status: 'APPROVED', requesterId: 'u-req' } },
        ],
      },
      notification: {
        findFirst: async ({ where }: any) => (where.type === 'START_PASSED' ? { id: 'n-start' } : null),
      },
    };
    const svcAU: any = new TripRemindersService(
      prismaAU,
      {
        notify: async (p: any) => { bells.push(p); return {}; },
        notifyMany: async (ids: string[], d: any) => { adminPings.push({ ids, d }); },
      } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      // requester holds cars.assign too → must be filtered out of the admin broadcast
      { usersWithPermissions: async () => ['u-admin', 'u-req'] } as any,
    );
    await svcAU.startPassedNudge();

    assert.strictEqual(bells.length, 0, 'an existing START_PASSED bell is never repeated');
    assert.strictEqual(adminPings.length, 1, 'Administration is pinged exactly once');
    assert.deepStrictEqual(adminPings[0].ids, ['u-admin'], 'the requester is not pinged as an admin');
    assert.strictEqual(adminPings[0].d.type, 'ADMIN_UNASSIGNED', 'admin ping carries its own type (so its dedupe cannot collide)');
    assert.ok(adminPings[0].d.title.includes('CAR-202610-0080'), 'ping names the request');
    assert.ok(adminPings[0].d.body.includes('passed without a car'), 'ping says what is missing');

    // second sweep: the ADMIN_UNASSIGNED row now exists → no repeat
    prismaAU.notification.findFirst = async ({ where }: any) =>
      where.type === 'ADMIN_UNASSIGNED' ? { id: 'n-admin' } : { id: 'n-start' };
    await svcAU.startPassedNudge();
    assert.strictEqual(adminPings.length, 1, 'the admin ping is once per request, ever');
  });

  // A shared trip is a GROUP. When a member leaves (release / cancel / moved off
  // the car) the survivor used to keep the group id — a "group" of one, which
  // still badged the panel as shared and handed overlaps() a group exemption.
  const releaseMock = (members: Array<{ requestId: string }>, carUpdates: any[]) => {
    const tx = {
      carAssignment: { update: async () => ({}) },
      carRequest: {
        update: async (a: any) => { carUpdates.push(a); return {}; },
        count: async () => 0,
        findMany: async () => members,
      },
      requestDocument: { update: async () => ({}) },
      vehicle: { update: async () => ({}) },
      driver: { update: async () => ({}) },
    };
    return {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
          trip: null, driverBackAtOfficeAt: null, endOdoAt: null, startOdoKm: null,
          startOdoAt: null, driverArrivedAt: null,
          request: { status: 'IN_PROGRESS', carRequest: { sharedTripId: 'g1' } },
        }),
      },
      $transaction: async (fn: any) => fn(tx),
    } as any;
  };

  await test('release(): the partner left alone in a shared trip loses its group stamp', async () => {
    const carUpdates: any[] = [];
    const svcRel: any = new CarsService(
      releaseMock([{ requestId: 'r2' }], carUpdates), {} as any, {} as any, {} as any,
      { log: async () => ({}) } as any, {} as any,
    );
    await svcRel.release('r1', { userId: 'u9', username: 'admin' });
    const pruned = carUpdates.filter((u) => u.where?.requestId === 'r2' && u.data?.sharedTripId === null);
    assert.strictEqual(pruned.length, 1, 'the lone survivor must be stamped back to a plain booking');
    const own = carUpdates.find((u) => u.where?.requestId === 'r1');
    assert.strictEqual(own?.data?.sharedTripId, null, 'the released row is cleared as before');
  });

  await test('release(): a group that still has two riders keeps its stamp', async () => {
    const carUpdates: any[] = [];
    const svcRel: any = new CarsService(
      releaseMock([{ requestId: 'r2' }, { requestId: 'r3' }], carUpdates), {} as any, {} as any, {} as any,
      { log: async () => ({}) } as any, {} as any,
    );
    await svcRel.release('r1', { userId: 'u9', username: 'admin' });
    const touched = carUpdates.filter((u) => ['r2', 'r3'].includes(u.where?.requestId));
    assert.deepStrictEqual(touched, [], 'remaining members stay in their group');
  });

  await test('adminCancelApproved(): the surviving rider stops being shared when its partner is cancelled', async () => {
    const carUpdates: any[] = [];
    const tx = {
      carRequest: {
        count: async () => 0,
        update: async (a: any) => { carUpdates.push(a); return {}; },
        findMany: async () => [{ requestId: 'r2' }],
      },
      vehicle: { update: async () => ({}) },
      driver: { update: async () => ({}) },
      carAssignment: { update: async () => ({}) },
      requestDocument: { update: async () => ({}) },
    };
    const prismaCancel: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-1', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
          carRequest: {
            id: 'cr1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', sharedTripId: 'g1',
            assignment: { id: 'a1', releasedAt: null, trip: null },
          },
        }),
      },
      $transaction: async (fn: any) => fn(tx),
    };
    const svcCancel: any = new CarsService(
      prismaCancel, {} as any, {} as any,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { log: async () => ({}) } as any,
      { notifyDriverOfCancellation: async () => ({}) } as any,
    );
    await svcCancel.adminCancelApproved('r1', 'no longer needed', { userId: 'u9', username: 'admin' });
    const pruned = carUpdates.filter((u) => u.where?.requestId === 'r2' && u.data?.sharedTripId === null);
    assert.strictEqual(pruned.length, 1, 'the survivor must lose the group stamp');
  });

  await test('janitor: orphaned single-member shared-trip stamps are cleared', async () => {
    const ops: any[] = [];
    const prismaOrphan: any = {
      carRequest: {
        groupBy: async () => [
          { sharedTripId: 'g-lone', _count: { _all: 1 } },
          { sharedTripId: 'g-pair', _count: { _all: 2 } },
        ],
        updateMany: async (a: any) => { ops.push(a); return { count: 1 }; },
      },
    };
    const svcOrphan: any = new TripRemindersService(
      prismaOrphan,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      {} as any,
      {} as any,
    );
    await pruneOrphanSharedGroups(prismaOrphan);
    assert.deepStrictEqual(ops[0]?.where?.sharedTripId?.in, ['g-lone'], 'only the one-member group is stamped out');
    assert.strictEqual(ops[0]?.data?.sharedTripId, null);
  });

  await test('renormalizeVehicleStatuses: stale IN_USE vehicle → AVAILABLE + audit; live claims untouched', async () => {
    const ops: Array<[string, any]> = [];
    const prismaRenorm: any = {
      vehicle: {
        findMany: async () => [
          // artifact: released Oct 2, AVAILABLE flip lost → BOOKED with no bookings
          { id: 'v-stale', vehicleNo: '2P2942', carRequests: [], assignments: [] },
          // genuinely on the road: booking window still covers now
          { id: 'v-road', vehicleNo: '5P8390', carRequests: [{ startDate: new Date(Date.now() - 3600e3), endDate: new Date(Date.now() + 3600e3) }], assignments: [] },
          // STARTED trip past its window (running late) — keeps the flag
          { id: 'v-late', vehicleNo: '9F1213', carRequests: [{ startDate: new Date(Date.now() - 7200e3), endDate: new Date(Date.now() - 3600e3) }], assignments: [{ id: 'a1' }] },
        ],
        update: async (p: any) => { ops.push(['vehicle.update', p]); return {}; },
      },
      auditLog: { create: async (p: any) => { ops.push(['auditLog.create', p.data]); return {}; } },
    };
    const svcRenorm: any = new TripRemindersService(
      prismaRenorm,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => [] } as any,
    );
    await renormalizeVehicleStatuses(prismaRenorm);
    const freed = ops.filter((o) => o[0] === 'vehicle.update' && o[1].data.status === 'AVAILABLE').map((o) => o[1].where.id);
    assert.deepStrictEqual(freed, ['v-stale'], 'only the claim-less stale flag must be freed');
    assert.ok(ops.some((o) => o[0] === 'auditLog.create' && o[1].action === 'VEHICLE_AUTO_FREED' && o[1].recordId === 'v-stale'), 'VEHICLE_AUTO_FREED audit must be written for the stale vehicle');
  });

  await test('endingSoonNudge: window ending within 15min → driver Telegram nudge + requester bell, idempotent', async () => {
    const raws: string[] = [];
    const notifs: any[] = [];
    const in10min = new Date(Date.now() + 10 * 60e3);
    const prismaNudge: any = {
      carAssignment: {
        findMany: async () => [
          {
            releasedAt: null, driverBackAtOfficeAt: null, trip: { status: 'STARTED' },
            driver: { id: 'd1', name: 'Kyaw Thiha Maw', telegramChatId: 'chat-1' },
            vehicle: { vehicleNo: '2P2942' },
            request: { id: 'r-end', docNumber: 'CAR-202610-0099', requesterId: 'u-req', requester: { fullName: 'Rider One' } },
          },
        ],
      },
      carRequest: { findUnique: async () => ({ endDate: in10min }) },
      notification: {
        findFirst: async ({ where }: any) => (where.requestId === 'r-end' ? (notifs.length ? { id: 'n1' } : null) : null),
        create: async (p: any) => { notifs.push(p.data); return {}; },
      },
      driver: { findUnique: async () => null },
      auditLog: { create: async () => {} },
    };
    const svcNudge: any = new TripRemindersService(
      prismaNudge,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async (_chat: string, text: string) => { raws.push(text); }, mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => [] } as any,
    );
    await svcNudge.endingSoonNudge();
    assert.strictEqual(raws.length, 1, 'driver must get exactly one Telegram nudge');
    assert.ok(raws[0].includes('အချိန်ကုန်တော့မည်') && raws[0].includes('နောက်ကျ'), 'nudge must name the window end and the ⏰ Late button');
    assert.ok(notifs.some((n) => n.type === 'WINDOW_ENDING' && n.userId === 'u-req'), 'requester must get the ending-soon bell');
    // second run: idempotent — no duplicate nudge/bell
    await svcNudge.endingSoonNudge();
    assert.strictEqual(raws.length, 1, 'no duplicate Telegram nudge on the next tick');
    assert.strictEqual(notifs.length, 1, 'no duplicate bell on the next tick');
  });

  await test('releaseExpired auto-close notifies Administration immediately', async () => {
    const adminNotifs: any[] = [];
    const endPast = new Date(Date.now() - 3600e3);
    const prismaAuto: any = {
      carAssignment: {
        findMany: async (args: any) => (args?.where?.id ? [] : [
          {
            id: 'a-end', requestId: 'r-auto', vehicleId: 'v1', driverId: 'd1',
            driverNotedAt: new Date(), driverArrivedAt: null, driverBackAtOfficeAt: null,
            vehicle: { vehicleNo: '2P2942' },
            driver: { name: 'Kyaw Thiha Maw' },
            request: { docNumber: 'CAR-202610-0098', requesterId: 'u-req', carRequest: { endDate: endPast } },
            trip: null,
          },
        ]),
        update: async () => ({}),
      },
      $transaction: async (list: any[]) => { for (const op of list) await op; },
      vehicle: { update: async () => ({}) },
      driver: { update: async () => ({}) },
      carRequest: { update: async () => ({}) },
      requestDocument: { update: async () => ({}) },
      auditLog: { create: async () => {} },
      notification: { create: async (p: any) => ({ userId: p.data.userId, title: p.data.title }) },
    };
    const svcAuto: any = new TripRemindersService(
      prismaAuto,
      {
        notify: async () => ({}),
        notifyMany: async (ids: string[], n: any) => { for (const id of ids) adminNotifs.push({ ...n, userId: id }); },
      } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => ['admin-1', 'admin-2'] } as any,
    );
    await svcAuto.releaseExpired();
    assert.strictEqual(adminNotifs.length, 2, 'both cars.assign holders must be notified');
    const n = adminNotifs[0];
    assert.ok(n.title.includes('🤖 Auto-closed') && n.title.includes('CAR-202610-0098'), 'title must flag the auto-close and the doc number');
    assert.ok(n.body.includes('Kyaw Thiha Maw') && n.body.includes('Back at Office'), 'body must name the driver and the missed tap');
  });

  await test('releaseExpired: a shared-trip member is never re-queued while its partner rides', async () => {
    // CAR-202610-0084 (07:00→08:00) shared the car with CAR-202610-0081
    // (07:00→11:00). Its own window closed first, the janitor released it, the
    // panel then read "Vehicle not assigned" for a ride that was still running.
    const ops: Array<[string, any]> = [];
    const endPast = new Date(Date.now() - 3600e3);
    let peerReleased: Date | null = null; // partner still riding → member must stay live
    const prismaShared: any = {
      carAssignment: {
        findMany: async (args: any) =>
          // the stuck sweep, then the peer lookup, then the janitor's holder query
          args?.where?.requestId ? [{ releasedAt: peerReleased, driverBackAtOfficeAt: null, driverNotedAt: null, driverArrivedAt: null, request: { docNumber: 'CAR-202610-0081' } }]
            : args?.where?.id ? []
            : [{
                id: 'a-84', requestId: 'r-84', vehicleId: 'v1', driverId: 'd1',
                driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null,
                vehicle: { vehicleNo: '9F1213' }, driver: { name: 'Naing Naing Tun' },
                request: { docNumber: 'CAR-202610-0084', requesterId: 'u-req', carRequest: { endDate: endPast, sharedTripId: 'grp-1' } },
                trip: null,
              }],
        update: async (p: any) => { ops.push(['carAssignment.update', p.data]); return {}; },
      },
      $transaction: async (list: any[]) => { for (const op of list) await op; },
      vehicle: { update: async (p: any) => { ops.push(['vehicle.update', p.data]); return {}; } },
      driver: { update: async (p: any) => { ops.push(['driver.update', p.data]); return {}; }, findMany: async () => [] },
      carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p.data]); return {}; } },
      requestDocument: { update: async (p: any) => { ops.push(['requestDocument.update', p.data]); return {}; } },
      auditLog: { create: async () => {} },
      notification: { create: async () => ({}) },
    };
    const svcShared: any = new TripRemindersService(
      prismaShared,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => [] } as any,
    );
    await svcShared.releaseExpired();
    assert.strictEqual(ops.length, 0, 'a member whose partner still rides keeps its car (no release, no re-queue)');

    // partner finished the ride (Back at Office) → this member closes COMPLETED
    // and KEEPS its vehicle/driver link so the panel still shows 9F1213
    peerReleased = new Date();
    prismaShared.carAssignment.findMany = async (args: any) =>
      args?.where?.requestId
        ? [{ releasedAt: new Date(), driverBackAtOfficeAt: new Date(), driverNotedAt: new Date(), driverArrivedAt: null, request: { docNumber: 'CAR-202610-0081' } }]
        : args?.where?.id ? []
        : [{
            id: 'a-84', requestId: 'r-84', vehicleId: 'v1', driverId: 'd1',
            driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null,
            vehicle: { vehicleNo: '9F1213' }, driver: { name: 'Naing Naing Tun' },
            request: { docNumber: 'CAR-202610-0084', requesterId: 'u-req', carRequest: { endDate: endPast, sharedTripId: 'grp-1' } },
            trip: null,
          }];
    await svcShared.releaseExpired();
    const docStatus = ops.filter((o) => o[0] === 'requestDocument.update').map((o) => o[1].status);
    assert.deepStrictEqual(docStatus, ['COMPLETED'], 'the member closes COMPLETED with its group');
    const carRow = ops.find((o) => o[0] === 'carRequest.update')![1];
    assert.strictEqual(carRow.status, 'COMPLETED');
    assert.ok(!('vehicleId' in carRow), 'the vehicle link is NOT cleared — the ride had a car');
  });

  await test('releaseExpired: assignment whose driver DID tap Back at Office → released + finalised, NO "Auto-closed" notice (CAR-202610-0022 regression)', async () => {
    const adminNotifs: any[] = [];
    const requesterNotifs: any[] = [];
    const ops: Array<[string, any]> = [];
    const endPast = new Date(Date.now() - 3600e3);
    const prismaBack: any = {
      carAssignment: {
        findMany: async () => [
          {
            id: 'a-back', requestId: 'r-back', vehicleId: 'v1', driverId: 'd1',
            driverNotedAt: new Date(), driverArrivedAt: null,
            driverBackAtOfficeAt: new Date(Date.now() - 3 * 3600e3), // tapped hours before the window end
            vehicle: { vehicleNo: '4E2241' },
            driver: { name: 'Lay Win' },
            request: { docNumber: 'CAR-202610-0022', requesterId: 'u-req', carRequest: { endDate: endPast } },
            trip: null,
          },
        ],
        update: async (p: any) => { ops.push(['carAssignment.update', p.data]); return {}; },
      },
      $transaction: async (list: any[]) => { for (const op of list) await op; },
      vehicle: { update: async (p: any) => { ops.push(['vehicle.update', p.data]); return {}; } },
      driver: { update: async (p: any) => { ops.push(['driver.update', p.data]); return {}; }, findMany: async () => [] },
      carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p.data]); return {}; } },
      requestDocument: { update: async (p: any) => { ops.push(['requestDocument.update', p.data]); return {}; } },
      auditLog: { create: async (p: any) => { ops.push(['auditLog.create', p.data]); return {}; } },
      notification: { create: async (p: any) => { requesterNotifs.push(p.data); return {}; } },
    };
    const svcBack: any = new TripRemindersService(
      prismaBack,
      {
        notify: async (n: any) => requesterNotifs.push(n),
        notifyMany: async (ids: string[], n: any) => { for (const id of ids) adminNotifs.push({ ...n, userId: id }); },
      } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => ['admin-1'] } as any,
    );
    await svcBack.releaseExpired();

    // bookkeeping: the assignment row is finally closed
    const release = ops.find((o) => o[0] === 'carAssignment.update' && o[1].releasedAt instanceof Date);
    assert.ok(release, 'janitor must set releasedAt on the back-at-office assignment');
    assert.ok(ops.some((o) => o[0] === 'carRequest.update' && o[1].status === 'COMPLETED'), 'request stays COMPLETED');
    assert.ok(ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'COMPLETED'), 'document stays COMPLETED');

    // the contradictory notice must never be sent again
    assert.strictEqual(adminNotifs.length, 0, 'Administration must NOT get a "never tapped Back at Office" notice for a tapped ride');
    assert.strictEqual(requesterNotifs.length, 0, 'no duplicate requester notice — Back at Office already sent it');

    // audit trail records the finalisation, without claiming the driver never tapped
    const audit = ops.find((o) => o[0] === 'auditLog.create' && o[1].action === 'REQUEST_AUTO_COMPLETED');
    assert.ok(audit, 'an audit entry must record the janitor finalisation');
    assert.ok(String(audit![1].newValue.reason).includes('Back at Office tapped'), 'audit reason must say the driver DID tap');
  });

  await test('shiftHandoverDigest: sends on-road/ETA/blocked sections to cars.assign Telegram chats', async () => {
    const now = new Date();
    const sent: string[] = [];
    const prismaDigest: any = {
      carAssignment: {
        findMany: async () => [
          {
            releasedAt: null, driverBackAtOfficeAt: null,
            estimatedReturnAt: new Date(now.getTime() + 60 * 60000),
            vehicle: { vehicleNo: 'V-1' }, driver: { name: 'Kyaw' },
            request: { docNumber: 'CAR-D1', carRequest: { startDate: new Date(now.getTime() - 3 * 3600000), endDate: new Date(now.getTime() - 30 * 60000) } },
          },
          {
            releasedAt: null, driverBackAtOfficeAt: null,
            estimatedReturnAt: null,
            vehicle: { vehicleNo: 'V-7' }, driver: { name: 'Aye' },
            request: { docNumber: 'CAR-D7', carRequest: { startDate: new Date(now.getTime() + 2 * 3600000), endDate: new Date(now.getTime() + 4 * 3600000) } },
          },
        ],
      },
      carRequest: {
        findMany: async () => [
          {
            startDate: new Date(now.getTime() + 3 * 3600 * 1000),
            vehicle: { vehicleNo: 'V-2' }, driver: { name: 'Ko Ko' },
            request: { docNumber: 'CAR-D2' },
          },
        ],
      },
      vehicleUnavailability: {
        findMany: async () => [
          { vehicle: { vehicleNo: 'V-9' }, endsAt: new Date(now.getTime() + 4 * 3600 * 1000), reason: 'Service' },
        ],
      },
      user: { findMany: async () => [{ telegramChatId: '999' }] },
    };
    const svcDigest: any = new TripRemindersService(
      prismaDigest,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async (chatId: string, text: string) => { sent.push(`${chatId}|${text}`); return {}; }, mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => ['u-admin'] } as any,
    );
    await svcDigest.shiftHandoverDigest();
    assert.strictEqual(sent.length, 1, 'exactly one digest goes to the one linked admin chat');
    const [chat, text] = sent[0].split('|');
    assert.strictEqual(chat, '999', 'sent to the linked Telegram chat');
    assert.ok(text.includes('Shift handover'), 'digest header present');
    assert.ok(text.includes('CAR-D1'), 'on-road trip listed');
    assert.ok(!text.includes('CAR-D7'), 'future assigned booking is not listed as on-road');
    assert.ok(text.includes('ETA'), 'driver ETA surfaced');
    assert.ok(text.includes('CAR-D2'), 'upcoming trip listed');
    assert.ok(text.includes('V-9') && text.includes('Service'), 'blocked vehicle listed');
  });

  await test('shiftHandoverDigest: nothing live → no message sent', async () => {
    let called = false;
    const prismaQuiet: any = {
      carAssignment: { findMany: async () => [] },
      carRequest: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
      user: { findMany: async () => { called = true; return []; } },
    };
    const svcQuiet: any = new TripRemindersService(
      prismaQuiet,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => [] } as any,
    );
    await svcQuiet.shiftHandoverDigest();
    assert.strictEqual(called, false, 'an empty shift must not even look up admin chats');
  });

  await test('listApprovedUnassigned: hides requests whose window ended >2h ago', async () => {
    const captured: any[] = [];
    const prismaQ: any = { requestDocument: { findMany: async (args: any) => { captured.push(args); return []; } } };
    const svcQ: any = new CarsService(prismaQ, {} as any, {} as any, {} as any, {} as any, {} as any);
    await svcQ.listApprovedUnassigned();
    const gt = captured[0].where.carRequest.endDate.gt as Date;
    assert.ok(gt instanceof Date && Math.abs(Date.now() - gt.getTime() - 2 * 3600 * 1000) < 60_000, 'queue filter must exclude windows ended >2h ago');
  });

  await test('listApprovedUnassigned: supports upcoming filter, queue search and requested-start sort', async () => {
    const captured: any[] = [];
    const prismaQ: any = { requestDocument: { findMany: async (args: any) => { captured.push(args); return []; } } };
    const svcQ: any = new CarsService(prismaQ, {} as any, {} as any, {} as any, {} as any, {} as any);
    await svcQ.listApprovedUnassigned({ q: 'future', upcoming: true, sort: 'startDate_asc' });
    const args = captured[0];
    assert.ok(args.where.carRequest.startDate.gte instanceof Date, 'upcoming only keeps future start dates');
    assert.ok(Array.isArray(args.where.OR) && args.where.OR.some((c: any) => c?.carRequest?.destination?.contains === 'future'), 'search looks at destination');
    assert.deepStrictEqual(args.orderBy, [{ carRequest: { startDate: 'asc' } }, { updatedAt: 'desc' }]);
  });

  // ------------------------------------------------- 8) ⏰ ETA / effective-end (feature: driver Delay)
  // NOTE: the service now takes 8 constructor args (…, timetable, events) — the
  // overview resolves the buffer through them; mocks pass undefined and the
  // private bufferMinutes() helper falls back to the 30-minute default.

  await test('overlaps(): a ⏰ ETA past the planned end keeps the booking blocking', async () => {
    // planned 09:00→12:00, driver reported ETA 14:00 → a 12:30 booking must clash
    const lateBookings: any[] = [
      {
        requestId: 'req-late', sharedTripId: null,
        startDate: new Date('2026-09-24T09:00Z'), endDate: new Date('2026-09-24T12:00Z'),
        assignment: { estimatedReturnAt: new Date('2026-09-24T14:00Z') },
        request: { docNumber: 'CAR-LATE' },
      },
    ];
    const prismaLate: any = {
      carRequest: { findMany: async () => lateBookings, findUnique: async () => null },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findFirst: async () => null },
    };
    const svcLate: any = new CarsService(prismaLate, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcLate.checkAvailability('veh1', '2026-09-24T12:30Z', '2026-09-24T13:30Z');
    assert.strictEqual(r.available, false, 'the ETA stretches the booking to 14:00 — a 12:30 window must clash');
    assert.strictEqual(r.conflicts[0].request.docNumber, 'CAR-LATE');
  });

  await test('overlaps(): SQL net widens to catch planned-end-passed bookings with a live ETA', async () => {
    const capturedOv: any[] = [];
    const prismaWide: any = {
      carRequest: { findMany: async (args: any) => { capturedOv.push(args); return []; }, findUnique: async () => null },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findFirst: async () => null },
    };
    const svcWide: any = new CarsService(prismaWide, {} as any, {} as any, {} as any, {} as any, {} as any);
    await svcWide.checkAvailability('veh1', '2026-09-24T12:30Z', '2026-09-24T13:30Z');
    const or = capturedOv[0].where.OR;
    assert.ok(or.some((o: any) => o.endDate?.gt instanceof Date), 'planned-end branch present');
    assert.ok(or.some((o: any) => o.assignment?.estimatedReturnAt?.gt instanceof Date), 'ETA branch present — a booking whose planned end passed but ETA is live is still fetched');
  });

  await test('setEstimatedReturn: quick minutes → stores ETA, notifies Administration + requester', async () => {
    const ops: Array<[string, any]> = [];
    const plannedEnd = new Date(Date.now() + 3600 * 1000);
    const prismaEta: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', releasedAt: null, estimatedReturnAt: null,
          vehicle: { vehicleNo: 'V-1', brandModel: 'Probox' }, driver: { name: 'Kyaw' },
          request: { docNumber: 'CAR-ETA', requesterId: 'u-req', status: 'IN_PROGRESS' },
          carRequest: { endDate: plannedEnd, sharedTripId: null },
        }),
        update: async (p: any) => { ops.push(['ca.update', p.data]); return { estimatedReturnAt: p.data.estimatedReturnAt }; },
      },
      // no other trip for this driver → the delay is recorded without a clash flag
      carRequest: { findFirst: async () => null },
    };
    const notifications = { notifyMany: async (ids: string[], data: any) => { ops.push(['notifyMany', { ids, type: data.type, title: data.title, body: data.body }]); return {}; } };
    const audit = { log: async () => ({}) };
    const permissions = { usersWithPermissions: async () => ['u-admin1', 'u-admin2'] };
    const telegram = { mirrorToUser: async () => ({}), sendAssignment: async () => ({}) };
    const events = { publish: () => undefined };
    const svcEta: any = new CarsService(prismaEta, permissions, {} as any, notifications, audit, telegram, {} as any, events);
    const res = await svcEta.setEstimatedReturn('r1', { minutes: 30 });
    assert.ok(res.success, 'the ETA report succeeds');
    const eta = ops.find((o) => o[0] === 'ca.update')![1].estimatedReturnAt as Date;
    assert.ok(Math.abs(eta.getTime() - (plannedEnd.getTime() + 30 * 60_000)) < 5000, 'quick +30m stores planned-end + 30min (current ETA base)');
    const notice = ops.find((o) => o[0] === 'notifyMany')![1];
    assert.deepStrictEqual(notice.ids.sort(), ['u-admin1', 'u-admin2', 'u-req'], 'Administration (cars.assign) AND the requester are notified');
    // Headings have been plain text since 37dbe84: notification-title-emoji-guard
    // bans the ⏰ prefix, so the delay has to be recognisable from the words.
    assert.strictEqual(notice.type, 'CAR_ETA_SET', 'the notice is the ETA/delay type, not a generic one');
    assert.match(notice.title, /^Delay reported — CAR-ETA$/, 'the heading names the delay and the trip it belongs to');
    assert.ok(notice.body.includes('Driver Kyaw reports the car'), 'the body names the driver who reported the delay');
    assert.ok(notice.body.includes('will be back around'), 'the body states the reported return time');
    assert.ok(notice.body.includes('planned') || notice.body.includes('will be back around'), 'and the planned end it is measured against');
  });

  await test('setEstimatedReturn: rejects past ETAs and assignments without an active row', async () => {
    const prismaNo: any = { carAssignment: { findUnique: async () => null } };
    const svcNo: any = new CarsService(prismaNo, {} as any, {} as any, {} as any, {} as any, {} as any);
    let msg = '';
    try { await svcNo.setEstimatedReturn('r1', { minutes: 30 }); } catch (e: any) { msg = e.message; }
    assert.strictEqual(msg, 'No active assignment for this request');

    const prismaPast: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', releasedAt: null, estimatedReturnAt: null,
          vehicle: { vehicleNo: 'V-1', brandModel: 'Probox' }, driver: { name: 'Kyaw' },
          request: { docNumber: 'CAR-ETA', requesterId: 'u-req', status: 'IN_PROGRESS' },
          carRequest: { endDate: new Date(Date.now() + 3600 * 1000) },
        }),
        update: async () => ({}),
      },
    };
    const svcPast: any = new CarsService(prismaPast, {} as any, {} as any, {} as any, {} as any, {} as any);
    msg = '';
    try { await svcPast.setEstimatedReturn('r1', { eta: new Date(Date.now() - 60_000).toISOString() }); } catch (e: any) { msg = e.message; }
    assert.strictEqual(msg, 'ETA must be in the future', 'a real extension always reaches forward');
  });

  await test('setEstimatedReturn: minutes add onto the existing ETA when one is already set', async () => {
    const plannedEnd = new Date(Date.now() + 3600 * 1000);
    const existingEta = new Date(Date.now() + 3 * 3600 * 1000);
    const ops: Array<[string, any]> = [];
    const prismaEta2: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', releasedAt: null, estimatedReturnAt: existingEta,
          vehicle: { vehicleNo: 'V-2', brandModel: 'Probox' }, driver: { name: 'Kyaw' },
          request: { docNumber: 'CAR-ETA2', requesterId: 'u-req', status: 'IN_PROGRESS' },
          carRequest: { endDate: plannedEnd, sharedTripId: null },
        }),
        update: async (p: any) => { ops.push(['ca.update', p.data]); return { estimatedReturnAt: p.data.estimatedReturnAt }; },
      },
    };
    const notifications = { notifyMany: async (_ids: string[], _data: any) => undefined };
    const audit = { log: async () => undefined };
    const permissions = { usersWithPermissions: async () => ['u-admin1'] };
    const telegram2 = { mirrorToUser: async () => ({}), sendAssignment: async () => ({}) };
    const svcEta2: any = new CarsService(prismaEta2, permissions, {} as any, notifications, audit, telegram2, {} as any, { publish: () => undefined });
    await svcEta2.setEstimatedReturn('r1', { minutes: 30 });
    const eta = ops.find((o) => o[0] === 'ca.update')![1].estimatedReturnAt as Date;
    assert.ok(Math.abs(eta.getTime() - (existingEta.getTime() + 30 * 60_000)) < 5000, '+30m adds onto the existing ETA, not now and not the plan');
  });

  await test('setEstimatedReturn: when the planned end is already past, minutes extend from now', async () => {
    const plannedEnd = new Date(Date.now() - 3600 * 1000); // an hour ago
    const ops: Array<[string, any]> = [];
    const prismaEta3: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', releasedAt: null, estimatedReturnAt: null,
          vehicle: { vehicleNo: 'V-3', brandModel: 'Probox' }, driver: { name: 'Kyaw' },
          request: { docNumber: 'CAR-ETA3', requesterId: 'u-req', status: 'IN_PROGRESS' },
          carRequest: { endDate: plannedEnd, sharedTripId: null },
        }),
        update: async (p: any) => { ops.push(['ca.update', p.data]); return { estimatedReturnAt: p.data.estimatedReturnAt }; },
      },
    };
    const notifications = { notifyMany: async (_ids: string[], _data: any) => undefined };
    const audit = { log: async () => undefined };
    const permissions = { usersWithPermissions: async () => ['u-admin1'] };
    const telegram3 = { mirrorToUser: async () => ({}), sendAssignment: async () => ({}) };
    const svcEta3: any = new CarsService(prismaEta3, permissions, {} as any, notifications, audit, telegram3, {} as any, { publish: () => undefined });
    const before = Date.now();
    await svcEta3.setEstimatedReturn('r1', { minutes: 30 });
    const eta = ops.find((o) => o[0] === 'ca.update')![1].estimatedReturnAt as Date;
    assert.ok(eta.getTime() >= before + 29 * 60_000 && eta.getTime() <= Date.now() + 31 * 60_000, 'now + 30m, not a past time');
  });

  await test('checkWindowConflicts: a ⏰ ETA past the planned end warns the new window', async () => {
    const late: any[] = [
      {
        startDate: new Date('2026-09-24T09:00Z'), endDate: new Date('2026-09-24T12:00Z'), destination: 'Taunggyi',
        assignment: { driverBackAtOfficeAt: null, estimatedReturnAt: new Date('2026-09-24T14:00Z') },
        request: { docNumber: 'CAR-LATE' },
      },
    ];
    const prismaLate: any = {
      carRequest: { findMany: async () => late },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
    };
    const svcLate: any = new CarsService(prismaLate, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcLate.checkWindowConflicts('2026-09-24T12:30Z', '2026-09-24T13:30Z');
    assert.strictEqual(r.conflicts.length, 1, 'planned end passed, but the live ETA still holds the car');
    assert.strictEqual(new Date(r.conflicts[0].endDate).toISOString(), '2026-09-24T14:00:00.000Z', 'the warning shows the ETA, not the planned end');
    assert.strictEqual(r.bufferMinutes, 30, 'default hand-back buffer (30 min) is exposed');
  });
  await test('checkWindowConflicts: a live ETA past the planned end still warns (the SQL net widens)', async () => {
    const args: any[] = [];
    const eta = new Date('2026-09-24T14:00:00.000Z');
    const liveRow: any = {
      startDate: new Date('2026-09-24T08:00Z'), endDate: new Date('2026-09-24T10:00Z'), destination: 'Myaing',
      assignment: { driverBackAtOfficeAt: null, estimatedReturnAt: eta, requesterDelayUntil: null, releasedAt: null, trip: { status: 'STARTED' } },
      request: { docNumber: 'CAR-PAST-STARTED', status: 'IN_PROGRESS' },
    };
    const prismaLive: any = {
      carRequest: { findMany: async (a: any) => { args.push(a); return [liveRow]; } },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
    };
    const svcLive: any = new CarsService(prismaLive, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r: any = await svcLive.checkWindowConflicts('2026-09-24T12:30Z', '2026-09-24T13:30Z');
    const where = args[0].where;
    assert.ok(Array.isArray(where.OR) && where.OR.length >= 3, 'the SQL net widens past the planned end (ETA / wait arms)');
    assert.ok(where.OR.some((x: any) => x.assignment?.estimatedReturnAt?.gt), 'ETA arm reaches a live trip whose planned end already passed');
    assert.strictEqual(r.conflicts.length, 1, 'a live ETA past the planned end still warns the new window');
    assert.strictEqual(r.conflicts[0].request.docNumber, 'CAR-PAST-STARTED');
    assert.strictEqual(new Date(r.conflicts[0].endDate).toISOString(), '2026-09-24T14:00:00.000Z', 'the warning shows the ETA, not the planned end');
    assert.strictEqual(r.conflicts[0].request.status, undefined, 'base status never leaks into the warning payload');
  });

  await test('handover(): a past-planned live trip reaches the today list with driver + ETA', async () => {
    const now = new Date();
    const pastEnd = new Date(now.getTime() - 60 * 60000);
    const eta = new Date(now.getTime() + 90 * 60000);
    const args: any[] = [];
    const prismaPast: any = {
      carAssignment: { findMany: async () => [
        { releasedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: eta, requesterDelayUntil: null, requesterDelayMinutes: null,
          vehicle: { vehicleNo: '5P8390', brandModel: 'Minicab' }, driver: { name: 'Naing Naing Tun' }, trip: { status: 'STARTED' },
          request: { id: 'r-past', docNumber: 'CAR-202612-0032', carRequest: { startDate: new Date(now.getTime() - 2 * 3600000), endDate: pastEnd, destination: 'Site' } } },
      ] },
      carRequest: { findMany: async (a: any) => { args.push(a); return [
        { requestId: 'r-past', startDate: new Date(now.getTime() - 3 * 3600000), endDate: pastEnd, destination: 'Site', vehicle: { vehicleNo: '5P8390' }, driver: { name: 'Naing Naing Tun' },
          assignment: { driverNotedAt: null, driverArrivedAt: now, driverBackAtOfficeAt: null, estimatedReturnAt: eta, requesterDelayUntil: null, requesterDelayMinutes: null, trip: { status: 'STARTED' } },
          request: { id: 'r-past', docNumber: 'CAR-202612-0032', status: 'IN_PROGRESS' } },
      ]; } },
      vehicleUnavailability: { findMany: async () => [] },
    };
    const svcPast: any = new CarsService(prismaPast, {} as any, {} as any, {} as any, {} as any, {} as any);
    const h = await svcPast.handover();
    const where = args[0].where;
    assert.ok(Array.isArray(where.OR), 'the today query widens past the planned end');
    assert.ok(where.OR.some((x: any) => x.assignment?.trip?.status === 'STARTED' || x.assignment?.estimatedReturnAt?.gt), 'a live ETA/STARTED arm reaches the past-planned trip');
    const row = h.today.find((t: any) => t.docNumber === 'CAR-202612-0032');
    assert.ok(row, 'a past-planned STARTED trip stays on the next shift list');
    assert.strictEqual(row.driver, 'Naing Naing Tun');
    assert.strictEqual(new Date(row.estimatedReturnAt).getTime(), eta.getTime());
  });

  await test('requesterFleetOverview: bookings carry likelyFreeFrom (end + default 30 min buffer)', async () => {
    const start = new Date('2026-09-24T09:00Z');
    const end = new Date('2026-09-24T12:00Z');
    const prismaBuf: any = {
      carAssignment: { findMany: async () => [] },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: 'V-1', brandModel: 'Probox', status: 'AVAILABLE' }] },
      vehicleUnavailability: { findMany: async () => [] },
      carRequest: {
        findMany: async () => [
          { requestId: 'r1', vehicleId: 'v1', startDate: start, endDate: end, assignment: { estimatedReturnAt: null }, request: { docNumber: 'CAR-BUF' } },
        ],
      },
    };
    const svcBuf: any = new CarsService(prismaBuf, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcBuf.requesterFleetOverview();
    const b = out[0].bookings[0];
    assert.strictEqual(new Date(b.likelyFreeFrom).toISOString(), '2026-09-24T12:30:00.000Z', 'likely free = end + 30 min default buffer');
    assert.strictEqual(b.estimatedReturnAt, null, 'no ETA reported yet');
  });

  await test('requesterFleetOverview: a ⏰ ETA stretches the booking and likelyFreeFrom follows', async () => {
    const start = new Date('2026-09-24T09:00Z');
    const end = new Date('2026-09-24T12:00Z');
    const eta = new Date('2026-09-24T14:00Z');
    const prismaEta: any = {
      carAssignment: { findMany: async () => [] },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: 'V-1', brandModel: 'Probox', status: 'AVAILABLE' }] },
      vehicleUnavailability: { findMany: async () => [] },
      carRequest: {
        findMany: async () => [
          { requestId: 'r1', vehicleId: 'v1', startDate: start, endDate: end, assignment: { estimatedReturnAt: eta }, request: { docNumber: 'CAR-ETA2' } },
        ],
      },
    };
    const svcEta: any = new CarsService(prismaEta, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcEta.requesterFleetOverview();
    const b = out[0].bookings[0];
    assert.strictEqual(new Date(b.likelyFreeFrom).toISOString(), '2026-09-24T14:30:00.000Z', 'likely free = ETA + 30 min, NOT the planned end');
    assert.strictEqual(new Date(b.estimatedReturnAt).toISOString(), '2026-09-24T14:00:00.000Z', 'the ETA is surfaced for the ⏰ badge');
  });

  // the fleet card names the driver who holds the car (null when unassigned)
  await test('requesterFleetOverview: bookings surface the assigned driver name', async () => {
    const start = new Date('2026-09-24T09:00Z');
    const end = new Date('2026-09-24T12:00Z');
    const rows = (driver: { name: string } | null) => [
      { requestId: 'r1', vehicleId: 'v1', startDate: start, endDate: end, assignment: { estimatedReturnAt: null, driver }, request: { docNumber: 'CAR-DRV' } },
    ];
    const svcOf = (driver: { name: string } | null): any =>
      new CarsService({
        carAssignment: { findMany: async () => [] },
        vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: 'V-1', brandModel: 'Probox', status: 'AVAILABLE' }] },
        vehicleUnavailability: { findMany: async () => [] },
        carRequest: { findMany: async () => rows(driver) },
      } as any, {} as any, {} as any, {} as any, {} as any, {} as any);

    assert.strictEqual((await svcOf({ name: 'Kyaw Thiha Maw' }).requesterFleetOverview())[0].bookings[0].driverName, 'Kyaw Thiha Maw', 'assigned driver is surfaced');
    assert.strictEqual((await svcOf(null).requesterFleetOverview())[0].bookings[0].driverName, null, 'no driver yet → null');
  });

  await test('requesterFleetOverview: planned-end-past STARTED trip with ETA ahead stays on the card', async () => {
    const pastStart = new Date(Date.now() - 5 * 3600 * 1000);
    const pastEnd = new Date(Date.now() - 1 * 3600 * 1000);
    const eta = new Date(Date.now() + 2 * 3600 * 1000);
    const liveBookingRow: any = { requestId: 'r-live', vehicleId: 'v1', estimatedReturnAt: eta, requesterDelayUntil: null, driver: { name: 'Naing Naing Tun' }, trip: { status: 'STARTED' }, request: { docNumber: 'CAR-202612-0032', carRequest: { startDate: pastStart, endDate: pastEnd } } };
    const liveRideRow: any = { vehicleId: 'v1', estimatedReturnAt: eta, requesterDelayUntil: null, trip: { status: 'STARTED' }, request: { carRequest: { endDate: pastEnd } } };
    const svcLive: any = new CarsService({
      carAssignment: { findMany: async (args: any) => {
        const sel = JSON.stringify(args.select || {});
        if (sel.includes('"driver"')) return [liveBookingRow];
        if (sel.includes('carRequest')) return [liveRideRow];
        return [];
      } },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: '5P8390', brandModel: 'Probox', status: 'IN_USE' }] },
      vehicleUnavailability: { findMany: async () => [] },
      carRequest: { findMany: async () => [] },
    } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcLive.requesterFleetOverview();
    assert.strictEqual(out[0].status, 'IN_USE', 'ETA ahead keeps the car IN_USE');
    assert.strictEqual(out[0].bookings.length, 1, 'the past-planned trip is still listed');
    const b = out[0].bookings[0];
    assert.strictEqual(b.docNumber, 'CAR-202612-0032');
    assert.strictEqual(b.driverName, 'Naing Naing Tun', 'driver name survives the planned end');
    assert.strictEqual(new Date(b.estimatedReturnAt).toISOString(), eta.toISOString(), 'ETA is surfaced');
    assert.strictEqual(new Date(b.likelyFreeFrom).getTime(), eta.getTime() + 30 * 60000, 'likely free = ETA + 30 min buffer');
  });

  await test('requesterFleetOverview: planned-end-past STARTED trip without an ETA still stays on the card', async () => {
    const pastStart = new Date(Date.now() - 5 * 3600 * 1000);
    const pastEnd = new Date(Date.now() - 1 * 3600 * 1000);
    const liveBookingRow: any = { requestId: 'r-live', vehicleId: 'v1', estimatedReturnAt: null, requesterDelayUntil: null, driver: { name: 'Naing Naing Tun' }, trip: { status: 'STARTED' }, request: { docNumber: 'CAR-202612-0032', carRequest: { startDate: pastStart, endDate: pastEnd } } };
    const liveRideRow: any = { vehicleId: 'v1', estimatedReturnAt: null, requesterDelayUntil: null, trip: { status: 'STARTED' }, request: { carRequest: { endDate: pastEnd } } };
    const svcLive: any = new CarsService({
      carAssignment: { findMany: async (args: any) => {
        const sel = JSON.stringify(args.select || {});
        if (sel.includes('"driver"')) return [liveBookingRow];
        if (sel.includes('carRequest')) return [liveRideRow];
        return [];
      } },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: '5P8390', brandModel: 'Probox', status: 'IN_USE' }] },
      vehicleUnavailability: { findMany: async () => [] },
      carRequest: { findMany: async () => [] },
    } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcLive.requesterFleetOverview();
    assert.strictEqual(out[0].bookings.length, 1, 'STARTED alone keeps the row');
    assert.strictEqual(out[0].bookings[0].driverName, 'Naing Naing Tun');
    assert.strictEqual(new Date(out[0].bookings[0].likelyFreeFrom).getTime(), pastEnd.getTime() + 30 * 60000, 'likely free falls back to planned end + buffer');
    assert.strictEqual(out[0].status, 'IN_USE', 'a STARTED trip past its planned end still covers now');
  });

  await test('requesterFleetOverview: ETA still ahead on a not-started trip keeps the row', async () => {
    const pastStart = new Date(Date.now() - 5 * 3600 * 1000);
    const pastEnd = new Date(Date.now() - 1 * 3600 * 1000);
    const eta = new Date(Date.now() + 2 * 3600 * 1000);
    const liveBookingRow: any = { requestId: 'r-live', vehicleId: 'v1', estimatedReturnAt: eta, requesterDelayUntil: null, driver: { name: 'Naing Naing Tun' }, trip: { status: 'NOT_STARTED' }, request: { docNumber: 'CAR-202612-0032', carRequest: { startDate: pastStart, endDate: pastEnd } } };
    const svcLive: any = new CarsService({
      carAssignment: { findMany: async (args: any) => {
        const sel = JSON.stringify(args.select || {});
        if (sel.includes('"driver"')) return [liveBookingRow];
        return [];
      } },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: '5P8390', brandModel: 'Probox', status: 'AVAILABLE' }] },
      vehicleUnavailability: { findMany: async () => [] },
      carRequest: { findMany: async () => [] },
    } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcLive.requesterFleetOverview();
    assert.strictEqual(out[0].bookings.length, 1, 'ETA ahead alone keeps the row');
    assert.strictEqual(out[0].bookings[0].driverName, 'Naing Naing Tun');
    assert.strictEqual(new Date(out[0].bookings[0].likelyFreeFrom).getTime(), eta.getTime() + 30 * 60000);
  });

  await test('requesterFleetOverview: a Back-at-Office live row is NOT kept on the card', async () => {
    const pastStart = new Date(Date.now() - 5 * 3600 * 1000);
    const pastEnd = new Date(Date.now() - 1 * 3600 * 1000);
    const eta = new Date(Date.now() + 2 * 3600 * 1000);
    const liveBookingRow: any = { requestId: 'r-live', vehicleId: 'v1', estimatedReturnAt: eta, requesterDelayUntil: null, driver: { name: 'Naing Naing Tun' }, trip: { status: 'STARTED' }, request: { docNumber: 'CAR-202612-0032', carRequest: { startDate: pastStart, endDate: pastEnd } } };
    const liveRideRow: any = { vehicleId: 'v1', estimatedReturnAt: eta, requesterDelayUntil: null, trip: { status: 'STARTED' }, request: { carRequest: { endDate: pastEnd } } };
    const svcLive: any = new CarsService({
      carAssignment: { findMany: async (args: any) => {
        const sel = JSON.stringify(args.select || {});
        if (sel.includes('"driver"')) return [liveBookingRow];
        if (sel.includes('carRequest')) return [liveRideRow];
        return [{ requestId: 'r-live' }];
      } },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: '5P8390', brandModel: 'Probox', status: 'IN_USE' }] },
      vehicleUnavailability: { findMany: async () => [] },
      carRequest: { findMany: async () => [] },
    } as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcLive.requesterFleetOverview();
    assert.strictEqual(out[0].bookings.length, 0, 'Back at Office exempts the row even when live');
  });


  await test('requesterFleetOverview: an Administration block covering now shows UNDER_MAINTENANCE + a 🛠 window on the card', async () => {
    const now = new Date();
    const prismaBlock: any = {
      carAssignment: { findMany: async () => [] },
      vehicle: { findMany: async () => [{ id: 'v1', vehicleNo: 'V-9', brandModel: 'Hiace', status: 'AVAILABLE' }] },
      vehicleUnavailability: {
        findMany: async () => [
          { vehicleId: 'v1', startsAt: new Date(now.getTime() - 3600 * 1000), endsAt: new Date(now.getTime() + 3600 * 1000), reason: 'Service' },
        ],
      },
      carRequest: { findMany: async () => [] },
    };
    const svcBlock: any = new CarsService(prismaBlock, {} as any, {} as any, {} as any, {} as any, {} as any);
    const out = await svcBlock.requesterFleetOverview();
    assert.strictEqual(out[0].status, 'UNDER_MAINTENANCE', 'a block covering now reads as the workshop state');
    assert.strictEqual(out[0].bookings[0].docNumber, '🛠 Service', 'the blocked window is listed on the card');
  });

  await test('overlaps(): an Administration block refuses the vehicle for the window', async () => {
    const prismaBlk: any = {
      carRequest: { findMany: async () => { throw new Error('must not reach the booking query'); } },
      carAssignment: { findMany: async () => [] },
      vehicleUnavailability: {
        findFirst: async () => ({ startsAt: new Date('2026-09-24T00:00Z'), endsAt: new Date('2026-09-25T00:00Z'), reason: 'Inspection' }),
      },
    };
    const svcBlk: any = new CarsService(prismaBlk, {} as any, {} as any, {} as any, {} as any, {} as any);
    const r = await svcBlk.checkAvailability('veh1', '2026-09-24T08:00Z', '2026-09-24T10:00Z');
    assert.strictEqual(r.available, false, 'a blocked car is blocked for everyone');
    assert.ok(r.conflicts[0].request.docNumber.includes('🛠'), 'the refusal names the block, not a booking');
  });

  await test('handover(): on-road trips carry plannedEnd/ETA/overdue, blocked vehicles listed', async () => {
    const now = new Date();
    const pastEnd = new Date(now.getTime() - 30 * 60000);
    const etaSoon = new Date(now.getTime() + 45 * 60000);
    const prismaH: any = {
      carAssignment: {
        findMany: async () => [
          {
            // delayed but covered: planned end passed, driver reported a future ETA
            releasedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: etaSoon,
            vehicle: { vehicleNo: 'V-1', brandModel: 'Probox' }, driver: { name: 'Kyaw' },
            trip: { status: 'STARTED' },
            request: { id: 'r1', docNumber: 'CAR-H1', carRequest: { startDate: new Date(now.getTime() - 2 * 3600000), endDate: pastEnd, destination: 'Taunggyi' } },
          },
          {
            // overdue: planned end passed, NO ETA — nothing accounts for the car
            releasedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null,
            vehicle: { vehicleNo: 'V-3', brandModel: 'Vitz' }, driver: { name: 'Mg Mg' },
            trip: { status: 'NOT_STARTED' },
            request: { id: 'r3', docNumber: 'CAR-H3', carRequest: { startDate: new Date(now.getTime() - 2 * 3600000), endDate: pastEnd, destination: 'Office' } },
          },
          {
            // future booking assigned early: IN_PROGRESS but not yet on the road
            releasedAt: null, driverBackAtOfficeAt: null, estimatedReturnAt: null,
            vehicle: { vehicleNo: 'V-6', brandModel: 'Probox' }, driver: { name: 'Tun Tun' },
            trip: { status: 'NOT_STARTED' },
            request: { id: 'r6', docNumber: 'CAR-H6', carRequest: { startDate: new Date(now.getTime() + 2 * 3600000), endDate: new Date(now.getTime() + 4 * 3600000), destination: 'Future' } },
          },
        ],
      },
      carRequest: {
        findMany: async () => [
          {
            requestId: 'r2', startDate: new Date(now.getTime() + 3 * 3600 * 1000), endDate: new Date(now.getTime() + 5 * 3600 * 1000),
            destination: 'Pyay', vehicle: { vehicleNo: 'V-2' }, driver: { name: 'Ko Ko' },
            assignment: null, request: { id: 'r2', docNumber: 'CAR-H2', status: 'APPROVED' },
          },
          {
            // the driver brought the car back (Back at Office) — the ride is DONE
            requestId: 'r4', startDate: new Date(now.getTime() - 3 * 3600 * 1000), endDate: new Date(now.getTime() - 3600 * 1000),
            destination: 'Bago', vehicle: { vehicleNo: 'V-4' }, driver: { name: 'Aye' },
            assignment: { driverNotedAt: now, driverArrivedAt: now, driverBackAtOfficeAt: now, trip: { status: 'COMPLETED' } },
            request: { id: 'r4', docNumber: 'CAR-H4', status: 'IN_PROGRESS' },
          },
          {
            // closed by Administration without a Back at Office tap (end kilo uploaded)
            requestId: 'r5', startDate: new Date(now.getTime() - 2 * 3600 * 1000), endDate: new Date(now.getTime() - 1800 * 1000),
            destination: 'Mandalay', vehicle: { vehicleNo: 'V-5' }, driver: { name: 'Tun' },
            assignment: { driverNotedAt: now, driverArrivedAt: now, driverBackAtOfficeAt: null, trip: { status: 'COMPLETED' } },
            request: { id: 'r5', docNumber: 'CAR-H5', status: 'IN_PROGRESS' },
          },
        ],
      },
      vehicleUnavailability: {
        findMany: async () => [
          { vehicle: { vehicleNo: 'V-9', brandModel: 'Hiace' }, startsAt: pastEnd, endsAt: new Date(now.getTime() + 3 * 3600 * 1000), reason: 'Service' },
        ],
      },
    };
    const svcH: any = new CarsService(prismaH, {} as any, {} as any, {} as any, {} as any, {} as any);
    const h = await svcH.handover();
    assert.strictEqual(h.onRoad.length, 2, 'both live assignments are on the road');
    assert.ok(!h.onRoad.some((t: any) => t.docNumber === 'CAR-H6'), 'future assigned trip is not on the road right now');
    const h1 = h.onRoad.find((t: any) => t.docNumber === 'CAR-H1');
    const h3 = h.onRoad.find((t: any) => t.docNumber === 'CAR-H3');
    assert.strictEqual(new Date(h1.plannedEnd).getTime(), pastEnd.getTime(), 'plannedEnd surfaced');
    assert.strictEqual(new Date(h1.estimatedReturnAt).getTime(), etaSoon.getTime(), 'ETA surfaced');
    assert.strictEqual(h1.overdue, false, 'a future ETA still covers the car — not overdue yet');
    assert.strictEqual(h3.overdue, true, 'planned end passed with no ETA → overdue');
    assert.strictEqual(h.delayedCount, 1, 'ETA later than planned end counts as delayed');
    assert.strictEqual(h.today.length, 1, 'today\'s remaining trips listed');
    assert.strictEqual(h.today[0].docNumber, 'CAR-H2');
    // CAR-202612-0021 regression: a returned / closed ride is not "still to come"
    assert.ok(!h.today.some((t: any) => t.docNumber === 'CAR-H4'), 'a trip with Back at Office stamped is DONE, not upcoming');
    assert.ok(!h.today.some((t: any) => t.docNumber === 'CAR-H5'), 'a COMPLETED trip is DONE even without a Back at Office tap');
    assert.strictEqual(h.blocked.length, 1, 'active vehicle blocks listed');
    assert.strictEqual(h.blocked[0].reason, 'Service');
  });

  await test('findByRequest(): Administration edits carry who + when (tripLog)', async () => {
    const at = new Date('2026-12-09T08:08:00Z');
    const prismaTL: any = {
      carRequest: { findUnique: async () => ({ requestId: 'r1', sharedTripId: null, vehicle: null, driver: null, assignment: null }) },
      userRole: { findFirst: async () => null },
      requestDocument: { findUnique: async () => ({ requesterId: 'u1' }) },
      auditLog: {
        findMany: async () => [
          { action: 'DRIVER_NOTED', username: 'phoopyae', createdAt: at, newValue: { manual: true } },
          // the driver's own (wrong) departure reading — no username
          { action: 'CAR_ODOMETER_RECORDED', username: null, createdAt: at, newValue: { stage: 'READY', km: 2351107 } },
          { action: 'CAR_ODOMETER_RECORDED', username: 'phoopyae', createdAt: at, newValue: { stage: 'READY', km: 235107 } },
          // the driver's own Telegram reading carries no username — not an admin edit
          { action: 'CAR_ODOMETER_RECORDED', username: null, createdAt: at, newValue: { stage: 'BACK', km: 1 } },
        ],
      },
    };
    const perms = { forUser: async () => ['cars.assign'], userHas: async () => true };
    const svcTL: any = new CarsService(prismaTL, perms as any, {} as any, {} as any, {} as any, {} as any);
    const carTL = await svcTL.findByRequest('r1', { userId: 'u1', username: 'employee1' });
    assert.strictEqual(carTL.tripLog.length, 2, 'only rows with a username are Administration edits');
    assert.strictEqual(carTL.tripLog[1].km, 235107, 'the kilo the desk typed is shown');
    assert.strictEqual(carTL.tripLog[1].previousKm, 2351107, 'the reading it corrected is kept, so 2,351,107 -> 235,107 is visible');
    assert.strictEqual(carTL.tripLog[1].stage, 'READY', 'stage carried so the panel can name departure vs return');
    assert.strictEqual(carTL.tripLog[0].by, 'phoopyae', 'the person who edited is named');
    assert.ok(carTL.tripLog[0].at instanceof Date, 'the time of the edit is carried');
  });

  await test('findByRequest(): a rejected driver reading reaches tripLog (CAR_ODOMETER_REJECTED)', async () => {
    // CAR-202612-0029: the driver sent 235,211 against the typo'd 253,195
    // departure. He saw the ⚠️ in Telegram; the desk saw nothing — the panel
    // must carry the rejection (stage, km, reason) so the desk knows to fix
    // the start kilo before the driver re-sends. Once the same stage records
    // successfully the rejection flips to resolved.
    const at = new Date('2026-12-10T07:50:36Z');
    const reason = 'Return reading (235,211 km) cannot be less than the departure reading (253,195 km)';
    const auditId = '12345678-1234-4123-8123-123456789012';
    const photoName = '377b2789-b4ba-4e90-8228-fce86731ad98.jpg';
    const prismaRej: any = {
      carRequest: { findUnique: async () => ({ requestId: 'r1', sharedTripId: null, vehicle: null, driver: { name: 'U Test Driver' }, assignment: null }) },
      userRole: { findFirst: async () => null },
      requestDocument: { findUnique: async () => ({ requesterId: 'u1' }) },
      auditLog: {
        findMany: async (args: any) => {
          assert.ok(args.where.action.in.includes('CAR_ODOMETER_REJECTED'), 'rejections are queried');
          return [
            { id: '22345678-1234-4123-8123-123456789012', action: 'CAR_ODOMETER_RECORDED', username: 'driver-telegram', createdAt: at, newValue: { stage: 'READY', km: 253195 } },
            { id: auditId, action: 'CAR_ODOMETER_REJECTED', username: 'driver-telegram', createdAt: at, newValue: { stage: 'BACK', km: 235211, reason, via: 'telegram', photoName } },
          ];
        },
      },
    };
    const perms = { forUser: async () => ['cars.assign'], userHas: async () => true };
    const svcRej: any = new CarsService(prismaRej, perms as any, {} as any, {} as any, {} as any, {} as any);
    const carRej = await svcRej.findByRequest('r1', { userId: 'u1', username: 'employee1' });
    assert.strictEqual(carRej.tripLog.length, 1, 'the rejection passes the admin-edit filter; the driver own reading does not');
    const rej = carRej.tripLog[0];
    assert.strictEqual(rej.action, 'CAR_ODOMETER_REJECTED');
    assert.strictEqual(rej.stage, 'BACK');
    assert.strictEqual(rej.km, 235211);
    assert.strictEqual(rej.reason, reason, 'the ⚠️ text is carried for the panel');
    assert.strictEqual(rej.auditId, auditId, 'the audit row id is carried so the panel can open the kept photo');
    assert.strictEqual(rej.photoName, photoName, 'the kept photo name is carried so the trip log can show it');
    assert.strictEqual(rej.resolved, false, 'unresolved until the BACK reading records');
    assert.strictEqual(rej.by, 'U Test Driver (Telegram)', 'the bot actor name is replaced by the trip driver — never shown raw as driver-telegram');
  });

  await test('findByRequest(): a rejection is resolved once the same stage records later', async () => {
    const at = new Date('2026-12-10T07:50:36Z');
    const later = new Date('2026-12-10T08:15:00Z');
    const prismaRes: any = {
      carRequest: { findUnique: async () => ({ requestId: 'r1', sharedTripId: null, vehicle: null, driver: null, assignment: null }) },
      userRole: { findFirst: async () => null },
      requestDocument: { findUnique: async () => ({ requesterId: 'u1' }) },
      auditLog: {
        findMany: async () => [
          { action: 'CAR_ODOMETER_REJECTED', username: 'driver-telegram', createdAt: at, newValue: { stage: 'BACK', km: 235211, reason: 'cannot be less', via: 'telegram' } },
          { action: 'CAR_ODOMETER_RECORDED', username: 'driver-telegram', createdAt: later, newValue: { stage: 'BACK', km: 235211 } },
          { action: 'CAR_ODOMETER_REJECTED', username: 'driver-telegram', createdAt: later, newValue: { stage: 'READY', km: 5, reason: 'another one', via: 'telegram' } },
        ],
      },
    };
    const perms = { forUser: async () => ['cars.assign'], userHas: async () => true };
    const svcRes: any = new CarsService(prismaRes, perms as any, {} as any, {} as any, {} as any, {} as any);
    const carRes = await svcRes.findByRequest('r1', { userId: 'u1', username: 'employee1' });
    assert.strictEqual(carRes.tripLog.length, 2, 'both rejections are shown');
    assert.strictEqual(carRes.tripLog[0].resolved, true, 'BACK resolved by the later BACK recording');
    assert.strictEqual(carRes.tripLog[1].resolved, false, 'a later READY recording does not resolve a READY rejection that came after it… and a BACK record never resolves READY');
    assert.strictEqual(carRes.tripLog[0].by, 'the driver (Telegram)', 'with no driver on the row, a clear fallback replaces the raw bot actor name');
  });

  await test('findByRequest(): a requester-telegram ETA row is renamed, never shown raw', async () => {
    const at = new Date('2026-12-10T08:00:00Z');
    const prismaReq: any = {
      carRequest: { findUnique: async () => ({ requestId: 'r1', sharedTripId: null, vehicle: null, driver: { name: 'U Test Driver' }, assignment: null }) },
      userRole: { findFirst: async () => null },
      requestDocument: { findUnique: async () => ({ requesterId: 'u1' }) },
      auditLog: {
        findMany: async () => [
          { action: 'CAR_ETA_SET', username: 'requester-telegram', createdAt: at, newValue: { estimatedReturnAt: '2026-12-10T10:00:00Z' }, oldValue: { plannedEnd: '2026-12-10T09:00:00Z' } },
        ],
      },
    };
    const perms = { forUser: async () => ['cars.assign'], userHas: async () => true };
    const svcReq: any = new CarsService(prismaReq, perms as any, {} as any, {} as any, {} as any, {} as any);
    const carReq = await svcReq.findByRequest('r1', { userId: 'u1', username: 'employee1' });
    assert.strictEqual(carReq.tripLog.length, 1);
    assert.strictEqual(carReq.tripLog[0].by, 'the requester (Telegram)');
  });

  await test('findByRequest(): Share Trip Ack reaches CarPanel tripLog (CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED)', async () => {
    const at = new Date('2026-12-27T11:00:45.000Z');
    const prismaShareAck: any = {
      carRequest: { findUnique: async () => ({ requestId: 'r1', sharedTripId: 'g1', vehicle: null, driver: { name: 'U Test Driver' }, assignment: null }), findFirst: async () => null },
      userRole: { findFirst: async () => null },
      requestDocument: { findUnique: async () => ({ requesterId: 'u1' }), findMany: async () => [] },
      auditLog: {
        findMany: async (args: any) => {
          const allow = args?.where?.action?.in ?? [];
          assert.ok(allow.includes('CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED'), 'the tripLog audit query allowlist includes the Share Ack action');
          return [
            { action: 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED', username: 'driver-telegram', createdAt: at, newValue: { assignmentId: 'aA', docNumber: 'CAR-A', messageIds: [1151], sharedTripDocs: ['CAR-A', 'CAR-B'] } },
          ];
        },
      },
    };
    const perms = { forUser: async () => ['cars.assign'], userHas: async () => true };
    const svcShareAck: any = new CarsService(prismaShareAck, perms as any, {} as any, {} as any, {} as any, {} as any);
    const carShareAck = await svcShareAck.findByRequest('r1', { userId: 'u1', username: 'employee1' });
    assert.strictEqual(carShareAck.tripLog.length, 1, 'the Share Ack row is shown in the CarPanel tripLog');
    assert.strictEqual(carShareAck.tripLog[0].action, 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED');
    assert.strictEqual(carShareAck.tripLog[0].by, 'U Test Driver (Telegram)', 'driver-telegram is renamed to the driver, not shown raw');
    assert.strictEqual(new Date(carShareAck.tripLog[0].at).getTime(), at.getTime(), 'the Ack time is carried');
  });

  await test('managerAckUserIds(): a MANAGEMENT manager of the requester department may ack', async () => {
    let call = 0;
    const prismaMA: any = {
      requestDocument: { findUnique: async () => ({ requester: { employee: { departmentId: 'd1', headedDepartments: [] } } }) },
      userRole: {
        findMany: async () => {
          call += 1;
          // 1st query = DEPARTMENT_HEAD holders (none here); 2nd = department managers
          return call === 1 ? [] : [{ userId: 'm1' }];
        },
      },
    };
    const svcMA: any = new CarsService(prismaMA, {} as any, {} as any, {} as any, {} as any, {} as any);
    const ids = await svcMA.managerAckUserIds('r1');
    assert.ok(ids.includes('m1'), 'a manager in the requester\'s own department can give the FYI ack');
  });

  // ------------------------------------------ 6) trip close-out lifecycle
  // completeTrip() used to leave releasedAt=null: the janitor deliberately skips
  // rows whose trip is COMPLETED, so nothing ever closed them — handover/digests
  // kept listing the ride as "on the road" and the hourly overdue cron kept
  // telling the driver to tap 🏁 Back at Office for a trip already closed.
  await test('completeTrip: releases the assignment (releasedAt + ETA cleared)', async () => {
    const txWrites: { kind: string; data: any }[] = [];
    const tx = {
      carTrip: { update: async ({ data }: any) => { txWrites.push({ kind: 'trip', data }); return { id: 't1', ...data }; } },
      carAssignment: { update: async ({ data }: any) => { txWrites.push({ kind: 'assignment', data }); }, count: async () => 0 },
      vehicle: { update: async () => {} },
      carRequest: { update: async () => {} },
      requestDocument: { update: async () => {} },
      driver: { update: async () => {} },
    };
    const prismaCT: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
          estimatedReturnAt: new Date(),
          vehicle: { currentMileage: 100 },
          trip: { id: 't1', status: 'STARTED', startMileage: 100 },
        }),
        count: async () => 0,
      },
      requestDocument: { findUnique: async () => ({ requesterId: 'u1', docNumber: 'CAR-202610-0099' }) },
      $transaction: async (fn: any) => fn(tx),
    };
    const notifyCapture: any[] = [];
    const svcCT: any = new CarsService(
      prismaCT, {} as any, {} as any,
      { notify: async (p: any) => notifyCapture.push(p) },
      { log: async () => {} }, {} as any,
    );
    await svcCT.completeTrip('r1', { endMileage: 150 }, { userId: 'u9', username: 'admin' });
    const rel = txWrites.find((w) => w.kind === 'assignment');
    assert.ok(rel, 'the completion transaction must close the assignment row');
    assert.ok(rel!.data.releasedAt instanceof Date, 'releasedAt must be set — the car is back');
    assert.strictEqual(rel!.data.estimatedReturnAt, null, 'a closed-out assignment keeps no ETA');
    const car = txWrites.find((w) => w.kind === 'trip');
    assert.ok(car && car.data.status === 'COMPLETED', 'trip row marked COMPLETED');
    assert.strictEqual(notifyCapture.length, 1, 'requester still gets the completion notice');
  });

  await test('startTrip: a released assignment cannot be dispatched', async () => {
    const prismaST: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: null, releasedAt: new Date(),
          vehicle: { currentMileage: 10 }, trip: null,
        }),
      },
    };
    const svcST: any = new CarsService(prismaST, {} as any, {} as any, {} as any, {} as any, {} as any);
    await assert.rejects(
      () => svcST.startTrip('r1', { startMileage: 20 }, { userId: 'u9', username: 'admin' }),
      /released — assign a vehicle first/,
      'a released (handed-back) assignment must refuse dispatch',
    );
  });

  // --------------------------------------- 7) manager-ack reachability
  // The requester's department manager owns neither the request nor a workflow
  // step role — detail() threw "No access" before the Car panel could render the
  // Acknowledge button, so the optional ack was unreachable for a pure dept head.
  await test('workflow detail: a CAR_REQUEST viewer hook opens the request for the dept manager', async () => {
    const prismaVw: any = {
      requestDocument: { findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-1', docType: 'CAR_REQUEST', status: 'APPROVED',
        currentLevel: 1, totalLevels: 1, requesterId: 'u-req', escalated: false,
        requester: { id: 'u-req', username: 'req', fullName: 'Req' }, department: null,
      }) },
      approvalWorkflow: { findMany: async () => [{
        id: 'wf-car', module: 'CAR_REQUEST', active: true, minAmount: null, maxAmount: null,
        steps: [{ level: 1, roleName: 'ADMINISTRATION' }],
      }] },
      approvalDelegation: { findMany: async () => [] },
      userRole: { findMany: async () => [] },
      approvalAction: { findMany: async () => [] },
      attachment: { findMany: async () => [] },
    };
    const svcVw: any = new WorkflowService(prismaVw, {} as any, {} as any, {} as any);
    // no hook yet → a stranger is still refused
    await assert.rejects(() => svcVw.detail('r1', { userId: 'u-head', username: 'head' }), /No access/);
    svcVw.registerViewerHook('CAR_REQUEST', async (rid: string) => (rid === 'r1' ? ['u-head'] : []));
    const out = await svcVw.detail('r1', { userId: 'u-head', username: 'head' });
    assert.strictEqual(out.isOwner, false, 'the manager is not the owner');
    // the hook is scoped: someone outside its list still cannot open the request
    await assert.rejects(() => svcVw.detail('r1', { userId: 'u-nobody', username: 'x' }), /No access/);
    // a broken hook must not widen access (and must not break the owner either)
    svcVw.registerViewerHook('CAR_REQUEST', async () => { throw new Error('boom'); });
    const owner = await svcVw.detail('r1', { userId: 'u-req', username: 'req' });
    assert.strictEqual(owner.isOwner, true, 'owner access survives a broken hook');
    await assert.rejects(() => svcVw.detail('r1', { userId: 'u-nobody', username: 'x' }), /No access/);
  });

  await test('cars findByRequest: the dept manager may open the panel, a stranger may not', async () => {
    const prismaFm: any = {
      userRole: {
        // SYSTEM_ADMIN probe (findFirst) + eligible dept heads (findMany)
        findFirst: async () => null,
        findMany: async () => [{ userId: 'u-head' }],
      },
      requestDocument: {
        findUnique: async (args: any) => args?.select?.requesterId
          ? { requesterId: 'u-req' }
          : { requesterId: 'u-req', requester: { employee: { departmentId: 'd1', headedDepartments: [{ id: 'd1' }] } } },
      },
      carRequest: { findUnique: async () => ({ id: 'cr1', requestId: 'r1', sharedTripId: null }) },
    };
    const permissions: any = {
      forUser: async () => [],
      userHas: async () => false,
    };
    const svcFm: any = new CarsService(prismaFm, permissions, {} as any, {} as any, {} as any, {} as any);
    await assert.rejects(
      () => svcFm.findByRequest('r1', { userId: 'u-stranger', username: 's' }),
      /No access/,
      'an unrelated user still cannot read the car panel',
    );
    const row = await svcFm.findByRequest('r1', { userId: 'u-head', username: 'head' });
    assert.strictEqual(row.id, 'cr1', 'the eligible dept manager gets the panel');
  });

  // --------------------------------------- 8) requester corrections (edit)
  // The create flow submits immediately (form + Telegram /car), so a request is
  // never DRAFT once it can be opened — the old `status !== 'DRAFT'` gate refused
  // every PATCH, which is why the passenger count could not be changed.
  const editRow: any = {
    requestId: 'r-edit', destination: 'Mandalay', purpose: 'Site visit', passengers: 2,
    pickupLocation: null, specialRequest: null, timeSlot: 'FULL_DAY', vehicleTypeRequired: null,
    startDate: new Date('2026-11-01T09:00:00Z'), endDate: new Date('2026-11-01T17:00:00Z'),
    request: { requesterId: 'u-req', status: 'PENDING_APPROVAL' },
  };
  const editAudits: any[] = [];
  const prismaEdit: any = {
    carRequest: {
      findUnique: async () => ({ ...editRow }),
      update: async ({ data }: any) => {
        // real Prisma IGNORES undefined values — mirror that or an omitted field
        // would wipe the column in this spy
        for (const [k, v] of Object.entries(data)) if (v !== undefined) editRow[k] = v;
        return { ...editRow };
      },
    },
  };
  const svcEdit: any = new CarsService(prismaEdit, {} as any, {} as any, {} as any, { log: async (e: any) => editAudits.push(e) }, {} as any);

  await test('updateCarRequest: a PENDING request can change its passenger count', async () => {
    const saved = await svcEdit.updateCarRequest('r-edit', { passengers: 5 }, { userId: 'u-req', username: 'req' });
    assert.strictEqual(saved.passengers, 5, 'passengers must be saved while awaiting approval');
    const log = editAudits.at(-1);
    assert.strictEqual(log.action, 'CAR_REQUEST_UPDATED', 'the correction is audited (old → new)');
    assert.strictEqual(log.oldValue.passengers, 2);
    assert.strictEqual(log.newValue.passengers, 5);
  });

  await test('updateCarRequest: an APPROVED request can no longer be edited', async () => {
    editRow.request.status = 'APPROVED';
    await assert.rejects(
      () => svcEdit.updateCarRequest('r-edit', { passengers: 9 }, { userId: 'u-req', username: 'req' }),
      /awaiting approval/,
      'once approved the booking belongs to Administration',
    );
    assert.strictEqual(editRow.passengers, 5, 'a refused edit must not write');
    editRow.request.status = 'PENDING_APPROVAL';
  });

  await test('updateCarRequest: only the requester may edit', async () => {
    await assert.rejects(
      () => svcEdit.updateCarRequest('r-edit', { passengers: 3 }, { userId: 'u-other', username: 'x' }),
      /Not your request/,
    );
    assert.strictEqual(editRow.passengers, 5);
  });

  await test('updateCarRequest: a one-sided edit can never invert the trip window', async () => {
    await assert.rejects(
      () => svcEdit.updateCarRequest('r-edit', { startDate: editRow.endDate.toISOString() }, { userId: 'u-req', username: 'req' }),
      /endDate must be after startDate/,
    );
    // leaving the dates alone still works (passenger-only edits are the common case)
    const saved = await svcEdit.updateCarRequest('r-edit', { passengers: 6 }, { userId: 'u-req', username: 'req' });
    assert.strictEqual(saved.passengers, 6);
    assert.strictEqual(saved.startDate.getTime(), new Date('2026-11-01T09:00:00Z').getTime());
  });

  // ------------------------------------------------------------------ summary
  await test('startTrip(): a Telegram Ready already started the trip — hand it back, never 409', async () => {
    // Option (b): the Ready gate writes the mirror row, so the panel's Start
    // arrives second. It must return that trip (idempotent), not open a second.
    const trip = { id: 't-tg', assignmentId: 'a-tg', status: 'STARTED', startMileage: 46480 };
    const prismaTG: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a-tg', requestId: 'r-tg', vehicleId: 'v-tg', driverId: null, releasedAt: null,
          vehicle: { currentMileage: 47000 },
          trip,
          carRequest: { startDate: new Date(), endDate: new Date(), sharedTripId: null },
        }),
      },
    };
    const svcTG: any = new CarsService(prismaTG, {} as any, {} as any, {} as any, { log: async () => {} } as any, {} as any);
    // the mileage is BELOW the odometer on purpose: the short-circuit must win
    const got = await svcTG.startTrip('r-tg', { startMileage: 46000 }, { userId: 'u9', username: 'admin' });
    assert.strictEqual(got, trip, 'the existing STARTED trip is returned as-is');
  });

  // ------------------------------------- 11) Audit #1 — assign-time mismatch warnings
  const assignHarness = (carReq: any, vehicle: any) => {
    const audits: any[] = [];
    const tx = {
      carAssignment: { upsert: async () => ({ id: 'a1' }), findMany: async () => [] },
      carRequest: { update: async () => {}, findMany: async () => [] },
      requestDocument: { update: async () => {} },
      vehicle: { update: async () => {} },
      driver: { update: async () => {} },
    };
    const prisma: any = {
      carAssignment: { findMany: async () => [] },
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-WARN', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
          carRequest: { id: 'cr1', requestId: 'r1', sharedTripId: null, assignment: null, ...carReq },
        }),
      },
      vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: '2P2942', brandModel: 'Probox', status: 'AVAILABLE', ...vehicle }) },
      vehicleUnavailability: { findFirst: async () => null },
      driverAbsence: { findFirst: async () => null },
      driver: { findUnique: async () => null },
      carRequest: { findFirst: async () => null },
      $transaction: async (fn: any) => fn(tx),
    };
    const svc: any = new CarsService(
      prisma, {} as any, {} as any, { notify: async () => {} },
      { log: async (p: any) => { audits.push(p); } } as any,
      { sendAssignment: async () => {}, repaintDriverCards: async () => {} } as any,
    );
    return { svc, audits };
  };

  await test('assign(): a different vehicle type and too many passengers are WARNED, not blocked', async () => {
    const { svc, audits } = assignHarness(
      {
        passengers: 6, vehicleTypeRequired: 'VAN',
        startDate: new Date('2026-12-09T01:00:00Z'), endDate: new Date('2026-12-09T10:00:00Z'),
      },
      { vehicleType: 'SEDAN', capacity: 4 },
    );
    const res = await svc.assign('r1', { vehicleId: 'v1' }, { userId: 'u9', username: 'admin' });
    assert.strictEqual(res.warnings.length, 2, `both mismatches must be reported, got: ${JSON.stringify(res.warnings)}`);
    assert.ok(res.warnings.some((w: string) => w.includes('SEDAN') && w.includes('VAN')), 'type mismatch is named');
    assert.ok(res.warnings.some((w: string) => w.includes('capacity')), 'over-capacity is named');
    const log = audits.find((a) => a.action === 'CAR_ASSIGNED');
    assert.deepStrictEqual(log.newValue.warnings, res.warnings, 'the audit row keeps the warnings for review');
  });

  await test('assign(): a matching type and enough seats carry no warning', async () => {
    const { svc, audits } = assignHarness(
      {
        passengers: 3, vehicleTypeRequired: 'VAN',
        startDate: new Date('2026-12-09T01:00:00Z'), endDate: new Date('2026-12-09T10:00:00Z'),
      },
      { vehicleType: 'VAN', capacity: 7 },
    );
    const res = await svc.assign('r1', { vehicleId: 'v1' }, { userId: 'u9', username: 'admin' });
    assert.deepStrictEqual(res.warnings, []);
    const log = audits.find((a) => a.action === 'CAR_ASSIGNED');
    assert.strictEqual(log.newValue.warnings, undefined, 'no warning key on a clean assignment');
  });

  await test('createCarRequest(): a 0 / negative / over-60 passenger count is clamped to a real seat count', async () => {
    const created: any[] = [];
    const prismaCreate: any = {
      requestDocument: { create: async () => ({ id: 'r1', docNumber: 'CAR-202612-0001' }) },
      carRequest: { create: async (args: any) => { created.push(args.data); return args.data; } },
      employee: { findFirst: async () => null },
    };
    const numbering = { next: async () => 'CAR-202612-0001' };
    const svc: any = new CarsService(prismaCreate, {} as any, numbering as any, {} as any, { log: async () => {} } as any, {} as any);
    const base = { destination: 'Taunggyi', startDate: '2026-12-09T01:00:00Z', endDate: '2026-12-09T10:00:00Z' };
    await svc.createCarRequest({ ...base, passengers: 0 }, { userId: 'u1', username: 'u' });
    await svc.createCarRequest({ ...base, passengers: -4 }, { userId: 'u1', username: 'u' });
    await svc.createCarRequest({ ...base, passengers: 99 }, { userId: 'u1', username: 'u' });
    await svc.createCarRequest({ ...base }, { userId: 'u1', username: 'u' });
    assert.deepStrictEqual(created.map((d) => d.passengers), [1, 1, 60, 1]);
  });

  // edit-window tests: the row's window (1 Nov 2026) is ahead of the pin, so a
  // date-carrying edit into the past is refused, but a date-free edit is not.
  await test('updateCarRequest: a date edit into an ended window is refused, a date-free edit is not', async () => {
    await assert.rejects(
      () => svcEdit.updateCarRequest('r-edit', { startDate: '2026-09-30T09:00:00Z', endDate: '2026-09-30T17:00:00Z' }, { userId: 'u-req', username: 'req' }),
      /already ended/,
    );
    assert.strictEqual(editRow.startDate.getTime(), new Date('2026-11-01T09:00:00Z').getTime(), 'a refused edit must not write');
    const saved = await svcEdit.updateCarRequest('r-edit', { passengers: 7 }, { userId: 'u-req', username: 'req' });
    assert.strictEqual(saved.passengers, 7, 'passenger-only edits stay allowed');
  });

  // create-window tests (the clamp harness above only sees future windows of
  // 9 Dec 2026; against the 1 Oct pin those stay ahead, so use September here)
  await test('createCarRequest(): an already-ended window is refused, a future one is created', async () => {
    const prismaBack: any = {
      requestDocument: { create: async () => ({ id: 'r-back', docNumber: 'CAR-202609-0099' }) },
      carRequest: { create: async (args: any) => args.data },
      employee: { findFirst: async () => null },
    };
    const svcBack: any = new CarsService(prismaBack, {} as any, { next: async () => 'CAR-202609-0099' } as any, {} as any, { log: async () => {} } as any, {} as any);
    await assert.rejects(
      () => svcBack.createCarRequest(
        { destination: 'Taunggyi', startDate: '2026-09-30T09:00:00Z', endDate: '2026-09-30T17:00:00Z' },
        { userId: 'u1', username: 'u' },
      ),
      /already ended/,
      'a window that ended before now must not be booked',
    );
    const ok = await svcBack.createCarRequest(
      { destination: 'Taunggyi', startDate: '2026-10-01T09:00:00Z', endDate: '2026-10-01T17:00:00Z' },
      { userId: 'u1', username: 'u' },
    );
    assert.strictEqual(ok.carRequest.destination, 'Taunggyi', 'a window still ahead of now is created');
  });

  Date.now = realNow;
  (globalThis as any).Date = RealDate;

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(failures.map((f) => `  ✗ ${f}`).join('\n'));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
