/**
 * Future car assignment: defer the driver's Car Trip card until 20 minutes
 * before the requested start; near-start and already-started trips send at once.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/future-assignment-card.test.ts
 */
require('reflect-metadata');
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
const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { TelegramService } = require('../src/telegram/telegram.service');
const { DRIVER_CARD_LEAD_MS, isDriverCardDue, isAssignmentStarted } = require('../src/cars/overdue.util');

const MIN = 60_000;
const future = (minutes: number) => new Date(Date.now() + minutes * MIN);

function assignHarness(startDate: Date) {
  const sends: string[] = [];
  const tx: any = {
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
        id: 'r1', docNumber: 'CAR-FUTURE', docType: 'CAR_REQUEST', status: 'APPROVED', requesterId: 'u1',
        carRequest: {
          id: 'cr1', requestId: 'r1', startDate,
          endDate: new Date(startDate.getTime() + 2 * 3600_000),
          assignment: null,
        },
      }),
    },
    vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: 'V1', brandModel: 'Model', status: 'AVAILABLE' }) },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async () => ({ name: 'Driver' }), update: async () => {} },
    carRequest: { findFirst: async () => null },
    $transaction: async (fn: any) => fn(tx),
  };
  const notifications = { notify: async () => undefined };
  const audit = { log: async () => undefined };
  const telegram = {
    sendAssignment: async (id: string) => { sends.push(id); },
    repaintDriverCards: async () => undefined,
  };
  const svc: any = new CarsService(prisma, {} as any, {} as any, notifications, audit, telegram);
  return { svc, sends };
}

function dueHarness(rows: any[], existingGroupCard: any = null) {
  const sent: string[] = [];
  const seen: any = {};
  const prisma: any = {
    carAssignment: {
      findMany: async (args: any) => { seen.query = args; return rows; },
      findFirst: async (args: any) => { seen.groupCheck = args; return existingGroupCard; },
    },
  };
  const telegram = { sendAssignment: async (id: string) => { sent.push(id); } };
  const svc: any = new TripRemindersService(prisma, {} as any, telegram, {} as any);
  return { svc, sent, seen };
}

(async () => {
  console.log('future-assignment-card');

  await test('card timing helper: due within 20 min, starts later, or is already started', () => {
    assert.strictEqual(DRIVER_CARD_LEAD_MS, 20 * MIN);
    const now = Date.now();
    assert.strictEqual(isDriverCardDue(new Date(now + 20 * MIN), now), true, 'exactly 20 min before is due');
    assert.strictEqual(isDriverCardDue(new Date(now + 21 * MIN), now), false, '21 min before is deferred');
    assert.strictEqual(isDriverCardDue(new Date(now - MIN), now), true, 'past start is due');
    assert.strictEqual(isDriverCardDue(undefined, now), true, 'missing start keeps current behavior');
    assert.strictEqual(isAssignmentStarted({ trip: { status: 'STARTED' } }), true);
    assert.strictEqual(isAssignmentStarted({ departedAt: new Date() }), true);
    assert.strictEqual(isAssignmentStarted({ releasedAt: null, driverBackAtOfficeAt: null, endOdoAt: null, startOdoKm: 100, startOdoAt: new Date(), driverArrivedAt: null }), true);
    assert.strictEqual(isAssignmentStarted({ trip: { status: 'NOT_STARTED' }, departedAt: null }), false);
  });

  await test('assign(): early future trip defers the Car Trip card; near/past trips send now', async () => {
    const early = assignHarness(future(60));
    await early.svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, { userId: 'u9', username: 'admin' });
    assert.deepStrictEqual(early.sends, [], 'future trip >20 min away must not send the driver card at assign time');

    const near = assignHarness(future(10));
    await near.svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, { userId: 'u9', username: 'admin' });
    assert.deepStrictEqual(near.sends, ['a1'], 'trip starting within 20 min sends immediately');

    const started = assignHarness(future(-5));
    await started.svc.assign('r1', { vehicleId: 'v1', driverId: 'd1' }, { userId: 'u9', username: 'admin' });
    assert.deepStrictEqual(started.sends, ['a1'], 'past/started trip sends immediately');
  });

  await test('sendDueAssignmentCards(): sends due unstarted cards once and one card per shared group', async () => {
    const rows = [
      { id: 'a-solo', driver: { telegramChatId: '101' }, request: { carRequest: { sharedTripId: null } } },
      { id: 'a-nog', driver: { telegramChatId: null }, request: { carRequest: { sharedTripId: null } } },
      { id: 'g1-a', driver: { telegramChatId: '202' }, request: { carRequest: { sharedTripId: 'group-1' } } },
      { id: 'g1-b', driver: { telegramChatId: '202' }, request: { carRequest: { sharedTripId: 'group-1' } } },
    ];
    const h = dueHarness(rows);
    const sent = await h.svc.sendDueAssignmentCards();
    assert.strictEqual(sent, 2);
    assert.deepStrictEqual(h.sent, ['a-solo', 'g1-a'], 'one card per solo assignment and one for the shared ride');
    assert.strictEqual(h.seen.query.where.telegramMessageId, null, 'only assignments without a driver card are candidates');
    assert.strictEqual(h.seen.query.where.request.status.in.includes('IN_PROGRESS'), true);
    assert.ok(h.seen.query.where.request.carRequest.startDate.lte instanceof Date);
    const leadMs = h.seen.query.where.request.carRequest.startDate.lte.getTime() - Date.now();
    assert.ok(Math.abs(leadMs - DRIVER_CARD_LEAD_MS) < 5000, 'sweep cutoff is ~20 minutes from now');
    assert.ok(h.seen.query.where.OR.some((x: any) => x.trip?.status === 'NOT_STARTED'), 'started trips are not swept');
    assert.strictEqual(h.seen.groupCheck.where.telegramMessageId.not, null, 'group card lookup finds an existing card');
  });

  await test('sendDueAssignmentCards(): shared group with an existing member card sends no duplicate', async () => {
    const rows = [
      { id: 'g2-a', driver: { telegramChatId: '303' }, request: { carRequest: { sharedTripId: 'group-2' } } },
    ];
    const h = dueHarness(rows, { id: 'partner-card' });
    const sent = await h.svc.sendDueAssignmentCards();
    assert.strictEqual(sent, 0);
    assert.deepStrictEqual(h.sent, [], 'existing shared-trip card must not be duplicated');
  });

  await test('resendActiveAssignments(): driver binding early does not push a deferred future card', async () => {
    const sent: string[] = [];
    const rows = [
      { id: 'future-pending', telegramMessageId: null, releasedAt: null, request: { carRequest: { startDate: future(60) } } },
      { id: 'near-pending', telegramMessageId: null, releasedAt: null, request: { carRequest: { startDate: future(10) } } },
      { id: 'future-sent', telegramMessageId: '55', releasedAt: null, request: { carRequest: { startDate: future(60) } } },
      { id: 'future-started', telegramMessageId: null, releasedAt: null, departedAt: new Date(), request: { carRequest: { startDate: future(60) } } },
    ];
    const prisma: any = {
      carAssignment: { findMany: async () => rows },
      carTripLeg: { findMany: async () => [] },
    };
    const svc: any = new TelegramService(prisma, { log: async () => undefined } as any, {} as any, {} as any);
    svc.sendAssignment = async (id: string) => { sent.push(id); };
    await svc.resendActiveAssignments('d1');
    assert.deepStrictEqual(sent, ['near-pending', 'future-sent', 'future-started'],
      'future pending card waits for T-20; near, already-sent, and started cards still push');
  });

  if (failures.length) {
    console.error(`\n${failures.length} failed, ${passed} passed`);
    for (const f of failures) console.error(` - ${f}`);
    process.exit(1);
  }
  console.log(`\n${passed} passed, 0 failed`);
})();
