/**
 * Plan completion checks: leg-card state machine, B-C6 vehicle reading,
 * B-F4 car-booking window overlap, and §16.4 bot prompt archive helper.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-plan-completion.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { canTransitionLegCard, isLegCardState } = require('../src/telegram/leg-card-state');
const { lastVehicleReading } = require('../src/cars/vehicle-reading.util');
const { carBookingOverlaps } = require('../src/cars/ferry-availability-read.util');
const { TelegramService } = require('../src/telegram/telegram.service');

const T = (iso: string) => new Date(iso);

async function main() {
  console.log('plan completion checks');

  await test('leg-card state machine allows the full path and keeps SAVED final', () => {
    assert.ok(canTransitionLegCard(null, 'ASK_VEHICLE'));
    assert.ok(canTransitionLegCard('ASK_VEHICLE', 'ASK_PHOTO'));
    assert.ok(canTransitionLegCard('ASK_PHOTO', 'WAIT_PHOTO'));
    assert.ok(canTransitionLegCard('WAIT_PHOTO', 'ASK_NUMBER'));
    assert.ok(canTransitionLegCard('ASK_NUMBER', 'CONFIRM'));
    assert.ok(canTransitionLegCard('CONFIRM', 'SAVED'));
    assert.ok(canTransitionLegCard('ASK_NUMBER', 'ERROR'));
    assert.ok(canTransitionLegCard('ERROR', 'ASK_NUMBER'));
    assert.ok(canTransitionLegCard('ERROR', 'ASK_PHOTO'));
    assert.ok(canTransitionLegCard('SAVED', 'SAVED'));
    assert.strictEqual(canTransitionLegCard('SAVED', 'ERROR'), false, 'SAVED cannot be edited');
    assert.strictEqual(canTransitionLegCard('SAVED', 'ASK_NUMBER'), false);
    assert.strictEqual(isLegCardState('WAIT_PHOTO'), true);
    assert.strictEqual(isLegCardState('UNDONE'), true, 'stored UNDO state is a real state');
    assert.strictEqual(isLegCardState('NOPE'), false);
  });

  await test('B-C6: lastVehicleReading picks the newest reading across assignment, ferry and car_trip', async () => {
    let assignmentAt: Date | null = T('2026-12-20T08:00:00Z');
    let ferryAt: Date | null = T('2026-12-21T08:00:00Z');
    let tripAt: Date | null = T('2026-12-19T08:00:00Z');
    const prisma: any = {
      carAssignment: { findFirst: async () => (assignmentAt ? { endOdoKm: 1000, endOdoAt: assignmentAt } : null) },
      ferryTrip: { findFirst: async () => (ferryAt ? { endOdoKm: 2000, endedAt: ferryAt } : null) },
      carTrip: { findFirst: async () => (tripAt ? { endMileage: 3000, completedAt: tripAt, startedAt: tripAt } : null) },
    };
    let r = await lastVehicleReading(prisma, 'v1');
    assert.strictEqual(r?.km, 2000);
    tripAt = T('2026-12-22T08:00:00Z');
    r = await lastVehicleReading(prisma, 'v1');
    assert.strictEqual(r?.km, 3000, 'car_trips.endMileage is included');
    ferryAt = null; tripAt = null;
    r = await lastVehicleReading(prisma, 'v1');
    assert.strictEqual(r?.km, 1000);
    assert.strictEqual(r?.at?.toISOString(), '2026-12-20T08:00:00.000Z');
    assignmentAt = null;
    r = await lastVehicleReading(prisma, 'v1');
    assert.strictEqual(r, null);
  });

  await test('B-F4: car booking overlap uses trip window and effective end, not assignment stamps', () => {
    const from = T('2026-12-26T02:00:00Z');
    const to = T('2026-12-26T04:00:00Z');
    const request = { status: 'IN_PROGRESS', carRequest: { startDate: T('2026-12-26T03:00:00Z'), endDate: T('2026-12-26T04:00:00Z') } };
    assert.strictEqual(carBookingOverlaps({ request }, from, to), true, 'overlapping booking blocks');
    const past = { status: 'COMPLETED', carRequest: { startDate: T('2026-12-25T03:00:00Z'), endDate: T('2026-12-25T04:00:00Z') } };
    assert.strictEqual(carBookingOverlaps({ request: past }, from, to), false, 'finished past booking does not block');
    const cancelled = { status: 'CANCELLED', carRequest: request.carRequest };
    assert.strictEqual(carBookingOverlaps({ request: cancelled }, from, to), false, 'cancelled request does not block');
    const delayed = {
      request: { status: 'IN_PROGRESS', carRequest: { startDate: T('2026-12-26T01:00:00Z'), endDate: T('2026-12-26T02:30:00Z') } },
      requesterDelayUntil: T('2026-12-26T03:30:00Z'),
    };
    assert.strictEqual(carBookingOverlaps(delayed, from, to), true, 'requester delay stretches the effective end');
  });

  await test('§16.4: archiveBotPrompt upserts one archive row with message and stage', async () => {
    const calls: any[] = [];
    const prisma: any = {
      carBotPromptArchive: {
        upsert: async (args: any) => { calls.push(args); return {}; },
      },
    };
    const svc: any = new TelegramService(prisma, {} as any, {} as any, {} as any);
    await svc.archiveBotPrompt({
      chatId: '1501493695',
      messageId: 42,
      assignmentId: 'asg-1',
      legStage: 'READY',
      role: 'LEG_CARD',
      state: 'ASK_PHOTO',
      archivedVia: 'editMessageText',
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].where.chatId_messageId_role.chatId, '1501493695');
    assert.strictEqual(calls[0].create.role, 'LEG_CARD');
    assert.strictEqual(calls[0].create.legStage, 'READY');
    assert.strictEqual(calls[0].create.archivedVia, 'editMessageText');
    assert.ok(String(calls[0].create.note).includes('archived'));
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error('  - ' + f));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
