/**
 * §11/§12 remaining bug batch (2026-12-25).
 *
 * Covers: B-C3 (T-15 nudge reaches started trips + effective end), B-C10
 * (driver bell uses driver wording), B-R1 (one Telegram mirror per dispatcher),
 * B-R4 (stale shift card refused + other approver cards refreshed + requester
 * edit refreshes cards), B-R8 (picker counts APPROVED/ETA/ferry and orders),
 * B-R9 (API refuses a past start). B-F1 lives in ferry-reminders.test.ts.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-remaining-bugs.test.ts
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack ?? e.message : e}`);
    });
}

const { CarsService } = require('../src/cars/cars.service');
const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { TelegramCarActionsService } = require('../src/cars/telegram-car-actions.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const { fillTemplate } = require('../src/settings/odo-reject-templates');
const { yangonClock } = require('../src/util/yangon-time');

const ACTOR = { userId: 'u-admin', username: 'admin' };
const MIN = 60_000;
const now = () => new Date();

function reminders(prisma: any, telegram: any = {}) {
  return new TripRemindersService(
    prisma,
    { notify: async () => ({}), notifyMany: async () => ({}) } as any,
    { sendRaw: async () => true, mirrorToUser: async () => ({}), ...telegram } as any,
    { usersWithPermissions: async () => [] } as any,
  );
}

async function main() {
  console.log('\n-- §11/§12 remaining bugs --');

  // ------------------------------------------------------------------ B-C3
  await test('B-C3: T-15 nudge reaches a started trip and uses the effective end (ETA/delay)', async () => {
    const raws: string[] = [];
    const notifs: any[] = [];
    let capturedWhere: any = null;
    const past = new Date(Date.now() - 30 * MIN);
    const etaSoon = new Date(Date.now() + 10 * MIN);
    const soon = new Date(Date.now() + 10 * MIN);
    const rows = [
      // started trip whose planned window already closed, but the driver ETA is in 10 min
      { id: 'a1', trip: { status: 'STARTED' }, estimatedReturnAt: etaSoon, requesterDelayUntil: null, releasedAt: null, driverBackAtOfficeAt: null,
        driver: { id: 'd1', name: 'D1', telegramChatId: 'chat-1' }, vehicle: { vehicleNo: 'V1' },
        request: { id: 'r1', docNumber: 'CAR-202612-0071', requesterId: 'u-req1', requester: { fullName: 'Req 1' } } },
      // started trip past its window with no ETA/delay — must NOT nudge
      { id: 'a2', trip: { status: 'STARTED' }, estimatedReturnAt: null, requesterDelayUntil: null, releasedAt: null, driverBackAtOfficeAt: null,
        driver: { id: 'd2', name: 'D2', telegramChatId: 'chat-2' }, vehicle: { vehicleNo: 'V2' },
        request: { id: 'r2', docNumber: 'CAR-202612-0072', requesterId: 'u-req2', requester: { fullName: 'Req 2' } } },
      // started trip whose planned window ends in 10 min
      { id: 'a3', trip: { status: 'STARTED' }, estimatedReturnAt: null, requesterDelayUntil: null, releasedAt: null, driverBackAtOfficeAt: null,
        driver: { id: 'd3', name: 'D3', telegramChatId: 'chat-3' }, vehicle: { vehicleNo: 'V3' },
        request: { id: 'r3', docNumber: 'CAR-202612-0073', requesterId: 'u-req3', requester: { fullName: 'Req 3' } } },
    ];
    const prisma: any = {
      carAssignment: {
        findMany: async (args: any) => { capturedWhere = args.where; return rows; },
      },
      carRequest: {
        findUnique: async ({ where }: any) => ({
          endDate: where.requestId === 'r3' ? soon : past,
        }),
      },
      notification: {
        findFirst: async ({ where }: any) => (notifs.some((n) => n.requestId === where.requestId) ? { id: 'n' } : null),
        create: async (p: any) => { notifs.push(p.data); return {}; },
      },
      driver: { findUnique: async () => null },
      auditLog: { create: async () => {} },
    };
    const svc: any = reminders(prisma, { sendRaw: async (_chat: string, text: string) => { raws.push(text); return true; } });
    await svc.endingSoonNudge();
    assert.strictEqual(capturedWhere.trip, undefined, 'the query no longer filters trip: null');
    assert.ok(Array.isArray(capturedWhere.OR), 'the query filters planned end / ETA / requester delay');
    assert.strictEqual(raws.length, 2, 'only the two trips whose effective end is within 15 min are nudged');
    const docs = notifs.filter((n) => n.userId === 'u-req1' || n.userId === 'u-req3').map((n) => n.title);
    assert.ok(docs.some((t) => String(t).includes('CAR-202612-0071')), 'the started + ETA trip is nudged');
    assert.ok(docs.some((t) => String(t).includes('CAR-202612-0073')), 'the started + planned-window trip is nudged');
    assert.ok(!notifs.some((n) => n.requestId === 'r2'), 'a past effective end is skipped');
    // idempotent: second run repeats nothing
    await svc.endingSoonNudge();
    assert.strictEqual(raws.length, 2, 'second tick sends nothing new');
  });

  // ------------------------------------------------------------------ B-C10
  await test('B-C10: a driver without Telegram gets the driver bell wording, not the admin wording', async () => {
    const notifs: any[] = [];
    const end = new Date(Date.now() + 10 * MIN);
    const prisma: any = {
      carAssignment: {
        findMany: async () => [{
          id: 'a1', estimatedReturnAt: null, requesterDelayUntil: null, releasedAt: null, driverBackAtOfficeAt: null,
          trip: { status: 'STARTED' },
          driver: { id: 'd1', name: 'D1', telegramChatId: null }, vehicle: { vehicleNo: 'V1' },
          request: { id: 'r1', docNumber: 'CAR-202612-0074', requesterId: 'u-req', requester: { fullName: 'Req' } },
        }],
      },
      carRequest: { findUnique: async () => ({ endDate: end }) },
      notification: {
        findFirst: async () => null,
        create: async (p: any) => { notifs.push(p.data); return {}; },
      },
      driver: { findUnique: async () => ({ employee: { user: { id: 'u-driver' } } }) },
      auditLog: { create: async () => {} },
    };
    const svc: any = reminders(prisma);
    await svc.endingSoonNudge();
    const bell = notifs.find((n) => n.userId === 'u-driver');
    assert.ok(bell, 'the driver AMS bell is created');
    assert.strictEqual(bell.title, fillTemplate(DEFAULT_DRIVER_TEMPLATES.reminderWindowEndingDriverTitle, { doc: 'CAR-202612-0074' }));
    assert.strictEqual(bell.body, fillTemplate(DEFAULT_DRIVER_TEMPLATES.reminderWindowEndingDriverBody, { when: yangonClock(end) }));
    assert.notStrictEqual(bell.body, fillTemplate(DEFAULT_DRIVER_TEMPLATES.reminderWindowEndingAdminBody, { when: yangonClock(end) }), 'not the admin body');
    assert.ok(!String(bell.body).includes('Administration'), 'driver bell does not tell the driver to inform Administration');
  });

  // ------------------------------------------------------------------ B-R1
  await test('B-R1: notifyReadyToAssign sends one Telegram mirror per dispatcher with the request id', async () => {
    const mirrored: Array<{ id: string; type?: string; requestId?: string }> = [];
    const notes: any[] = [];
    const svc: any = new CarsService(
      {
        requestDocument: {
          findUnique: async () => ({
            docNumber: 'CAR-202612-0075', requesterId: 'u-req',
            carRequest: { destination: 'Mandalay', pickupLocation: 'HO', startDate: now(), endDate: now(), passengers: 2, vehicleTypeRequired: 'VAN' },
          }),
        },
      },
      { usersWithPermissions: async () => ['u-a', 'u-b', 'u-req'] },
      {} as any,
      { notifyMany: async (_ids: string[], p: any) => notes.push(p) } as any,
      { log: async () => {} } as any,
      { mirrorToUser: async (id: string, _title: string, _body: string, _link: string, type?: string, requestId?: string) => { mirrored.push({ id, type, requestId }); } } as any,
      {} as any,
      { publish: () => 0 } as any,
    );
    await svc.notifyReadyToAssign('r1');
    assert.strictEqual(notes.length, 1, 'in-app fan-out once');
    assert.strictEqual(notes[0].skipTelegram, true, 'notifyMany skips its own Telegram mirror');
    assert.deepStrictEqual(mirrored.map((m) => m.id), ['u-a', 'u-b'], 'one mirror per dispatcher, requester excluded');
    assert.ok(mirrored.every((m) => m.type === 'APPROVED' && m.requestId === 'r1'), 'mirror carries the request id for early resolution');
  });

  // ------------------------------------------------------------------ B-R4
  await test('B-R4: a stale shift card is refused + refreshed, and a valid shift refreshes the other approvers', async () => {
    let curStart = new Date(Date.now() + 24 * 60 * MIN);
    let curEnd = new Date(curStart.getTime() + 6 * 60 * MIN);
    const answers: any[] = [];
    const sends: any[] = [];
    const edits: any[] = [];
    const shiftCalls: any[] = [];
    const prisma: any = {
      user: {
        findFirst: async () => ({ id: 'u-admin', username: 'admin', fullName: 'Admin' }),
        findMany: async () => [{ telegramChatId: 'chat-1' }, { telegramChatId: 'chat-2' }],
      },
      requestDocument: {
        findUnique: async (args: any) => {
          const base: any = {
            id: 'r1', docNumber: 'CAR-202612-0076', title: 'Car to Taunggyi', status: 'PENDING_APPROVAL', description: null,
            requester: { fullName: 'Req' },
            carRequest: { destination: 'Taunggyi', startDate: curStart, endDate: curEnd, pickupLocation: null, passengers: 2, specialRequest: null },
          };
          return base;
        },
      },
      carRequest: {
        findUnique: async () => ({ startDate: curStart, endDate: curEnd }),
      },
    };
    const telegram: any = {
      answer: async (cb: string, text: string) => answers.push({ cb, text }),
      sendRaw: async (chat: string, text: string, extra?: any) => sends.push({ chat, text, extra }),
      editCallbackMessage: async (chat: string, cb: string, text: string, extra?: any) => edits.push({ chat, cb, text, extra }),
    };
    const svc: any = new TelegramCarActionsService(
      prisma,
      { log: async () => {} } as any,
      { approverUserIds: async () => ['u-admin', 'u-other'] } as any,
      {
        adminShiftTime: async (_id: string, payload: any) => {
          shiftCalls.push(payload);
          curStart = new Date(payload.startDate);
          curEnd = new Date(payload.endDate);
        },
      } as any,
      telegram,
      { forUser: async () => ['cars.assign'] } as any,
    );
    await svc.offerApprovalButtons('r1');
    assert.strictEqual(sends.length, 2, 'original card sent to both approvers');
    const card1Shift = sends[0].extra.reply_markup.inline_keyboard[1][0].callback_data;
    assert.ok(card1Shift.startsWith('wfa:ashift:'), 'shift button carries a token, not the raw window');
    assert.ok(!card1Shift.includes(':30'), 'no raw requestId:minutes payload');

    // another admin shifts the window — this old card is now stale
    curStart = new Date(curStart.getTime() + 30 * 60_000);
    curEnd = new Date(curEnd.getTime() + 30 * 60_000);
    await svc.handleAction(card1Shift, 'chat-1', 'cb-stale');
    assert.strictEqual(shiftCalls.length, 0, 'a stale card never shifts again (no +60 stacking)');
    assert.ok(answers[answers.length - 1].text.includes('out of date'), 'stale toast shown');
    assert.strictEqual(sends.length, 4, 'fresh cards sent to both approvers');
    const card2Shift = sends[3].extra.reply_markup.inline_keyboard[1][0].callback_data;
    const card2Chat = sends[3].chat;
    assert.strictEqual(card2Chat, 'chat-2', 'second approver got the fresh card');

    await svc.handleAction(card2Shift, card2Chat, 'cb-arm');
    assert.strictEqual(shiftCalls.length, 0, 'first tap only arms');
    assert.ok(answers[answers.length - 1].text.includes('CAR-202612-0076'), 'arm toast names the document');
    await svc.handleAction(card2Shift, card2Chat, 'cb-confirm');
    assert.strictEqual(shiftCalls.length, 1, 'second tap shifts exactly once');
    assert.strictEqual(new Date(shiftCalls[0].startDate).getTime(), curStart.getTime(), 'shift is applied to the current window');
    const sendsAfter = sends.length;
    assert.strictEqual(sendsAfter, 5, 'the other approver gets a fresh card; the clicking chat uses the edited card');
    assert.strictEqual(sends[4].chat, 'chat-1', 'the other approver is refreshed');
    assert.strictEqual(edits.length, 1, 'the clicking card is repainted in place');
  });

  await test('B-R4: a requester edit while pending calls the approver-card refresh hook', async () => {
    const calls: string[] = [];
    const start = new Date(Date.now() + 48 * 60 * MIN);
    const end = new Date(start.getTime() + 3 * 60 * MIN);
    const svc: any = new CarsService(
      {
        carRequest: {
          findUnique: async () => ({
            requestId: 'r1', destination: 'Old', purpose: null, passengers: 2, pickupLocation: null,
            startDate: start, endDate: end, request: { status: 'PENDING_APPROVAL', requesterId: 'u-req' },
          }),
          update: async (args: any) => ({ ...args.data, requestId: 'r1' }),
        },
      },
      {} as any, {} as any, {} as any,
      { log: async () => {} } as any, {} as any, {} as any, {} as any,
    );
    svc.onCarRequestEdited = async (id: string) => { calls.push(id); };
    await svc.updateCarRequest('r1', { destination: 'New Place' }, { userId: 'u-req', username: 'req' });
    assert.deepStrictEqual(calls, ['r1'], 'pending edit refreshes the approver cards');
  });

  // ------------------------------------------------------------------ B-R8
  await test('B-R8: vehicle picker counts APPROVED overlaps + open ferry trips and orders by vehicle number', async () => {
    const sends: any[] = [];
    let busyWhere: any = null;
    let vehicleArgs: any = null;
    const prisma: any = {
      user: { findFirst: async () => ({ id: 'u-admin', username: 'admin' }) },
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-202612-0078',
          requester: { fullName: 'Req' },
          carRequest: { destination: 'X', startDate: new Date(Date.now() + 24 * 60 * MIN), endDate: new Date(Date.now() + 30 * 60 * MIN), specialRequest: null, assignment: { releasedAt: new Date() } },
        }),
      },
      carRequest: {
        findMany: async (args: any) => { busyWhere = args.where; return [{ vehicleId: 'v-busy' }]; },
      },
      vehicleUnavailability: { findMany: async () => [] },
      carAssignment: { findMany: async () => [] },
      ferryTrip: { findMany: async () => [{ vehicleId: 'v-ferry' }] },
      vehicle: {
        findMany: async (args: any) => {
          vehicleArgs = args;
          const notIn: string[] = args?.where?.id?.notIn ?? [];
          return [
            { id: 'v-a', vehicleNo: '1A-1111', brandModel: 'A' },
            { id: 'v-b', vehicleNo: '2B-2222', brandModel: 'B' },
          ].filter((v) => !notIn.includes(v.id));
        },
      },
    };
    const svc: any = new TelegramCarActionsService(
      prisma,
      { log: async () => {} } as any,
      {} as any,
      {} as any,
      { answer: async () => {}, sendRaw: async (chat: string, text: string, extra?: any) => sends.push({ chat, text, extra }), editCallbackMessage: async () => {} } as any,
      { forUser: async () => ['cars.assign'] } as any,
    );
    await (svc as any).offerAssignVehicle('r1', 'chat-1');
    assert.ok(busyWhere.request.status.in.includes('APPROVED'), 'APPROVED bookings count as busy');
    assert.ok(Array.isArray(busyWhere.OR), 'ETA/requester-delay stretch is included');
    assert.ok(vehicleArgs.where.id.notIn.includes('v-busy'), 'overlapping vehicle excluded');
    assert.ok(vehicleArgs.where.id.notIn.includes('v-ferry'), 'open ferry vehicle excluded');
    assert.strictEqual(vehicleArgs.orderBy.vehicleNo, 'asc', 'deterministic vehicle order');
    assert.strictEqual(sends.length, 1, 'vehicle picker rendered');
  });

  await test('B-R8: driver picker counts live trips (APPROVED/IN_PROGRESS) and orders by name', async () => {
    const sends: any[] = [];
    let liveWhere: any = null;
    let driverArgs: any = null;
    let assignmentCalls = 0;
    const prisma: any = {
      user: { findFirst: async () => ({ id: 'u-admin', username: 'admin' }) },
      requestDocument: {
        findUnique: async (args: any) => {
          if (args.select?.carRequest) return { carRequest: { startDate: new Date(Date.now() + 24 * 60 * MIN), endDate: new Date(Date.now() + 30 * 60 * MIN), sharedTripId: null } };
          return { docNumber: 'CAR-202612-0079', status: 'APPROVED' };
        },
      },
      vehicle: { findUnique: async () => ({ vehicleNo: '1A-1111', brandModel: 'A' }) },
      driverAbsence: { findMany: async () => [] },
      carAssignment: {
        findMany: async (args: any) => {
          if (!liveWhere && args?.where?.request?.status?.in) liveWhere = args.where;
          assignmentCalls++;
          return assignmentCalls === 1
            ? [
                { driverId: 'd-overlap', request: { carRequest: { sharedTripId: null } } },
                { driverId: 'd-live', request: { carRequest: { sharedTripId: null } } },
              ]
            : [];
        },
      },
      driver: {
        findMany: async (args: any) => { driverArgs = args; return [{ id: 'd-free', name: 'Free Driver' }]; },
      },
    };
    const svc: any = new TelegramCarActionsService(
      prisma,
      { log: async () => {} } as any,
      {} as any,
      {} as any,
      { answer: async () => {}, sendRaw: async (chat: string, text: string, extra?: any) => sends.push({ chat, text, extra }), editCallbackMessage: async () => {} } as any,
      { forUser: async () => ['cars.assign'] } as any,
    );
    (svc as any).pickTokens.set('tok1', { requestId: 'r1', vehicleId: 'v1' });
    await svc.handleAction('wfa:pv:tok1', 'chat-1', 'cb-1');
    assert.ok(liveWhere.request.status.in.includes('APPROVED'), 'APPROVED driver bookings count as busy');
    assert.ok(liveWhere.request.status.in.includes('IN_PROGRESS'), 'IN_PROGRESS driver bookings count as busy');
    assert.ok(driverArgs.where.id.notIn.includes('d-overlap'), 'overlapping driver excluded');
    assert.ok(driverArgs.where.id.notIn.includes('d-live'), 'driver with another live trip excluded');
    assert.strictEqual(driverArgs.orderBy.name, 'asc', 'deterministic driver order');
    assert.ok(sends.length >= 1, 'driver picker rendered');
  });

  // ------------------------------------------------------------------ B-R9
  await test('B-R9: API refuses a past start time on create and edit (Telegram/web rule)', async () => {
    const svc: any = new CarsService({} as any, {} as any, {} as any, {} as any, { log: async () => {} } as any, {} as any);
    const pastStart = new Date(Date.now() - 60 * MIN).toISOString();
    const futureEnd = new Date(Date.now() + 60 * MIN).toISOString();
    await assert.rejects(
      () => svc.createCarRequest({ destination: 'X', startDate: pastStart, endDate: futureEnd }, ACTOR),
      /start time is in the past/,
    );
    const editSvc: any = new CarsService(
      {
        carRequest: {
          findUnique: async () => ({
            requestId: 'r1', destination: 'X', purpose: null, passengers: 2, pickupLocation: null,
            startDate: new Date(Date.now() + 24 * 60 * MIN), endDate: new Date(Date.now() + 26 * 60 * MIN),
            request: { status: 'PENDING_APPROVAL', requesterId: 'u-req' },
          }),
        },
      },
      {} as any, {} as any, {} as any, {} as any, {} as any,
    );
    await assert.rejects(
      () => editSvc.updateCarRequest('r1', { startDate: pastStart, endDate: futureEnd }, { userId: 'u-req', username: 'req' }),
      /start time is in the past/,
    );
  });

  await test('new templates exist and are wired in DTO/Settings', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const t: any = DEFAULT_DRIVER_TEMPLATES;
    assert.ok(t.reminderWindowEndingDriverTitle.includes('{doc}'));
    assert.ok(t.reminderWindowEndingDriverBody.includes('{when}'));
    assert.ok(t.assignDriverHasLiveTrip.includes('{doc}') && /Back at Office/.test(t.assignDriverHasLiveTrip));
    assert.ok(t.approvalShiftStale.length > 0);
    const dir = path.join(__dirname, '..', 'src');
    const dto = fs.readFileSync(path.join(dir, 'settings', 'settings.controller.ts'), 'utf8');
    for (const k of ['reminderWindowEndingDriverTitle', 'reminderWindowEndingDriverBody', 'assignDriverHasLiveTrip', 'approvalShiftStale']) {
      assert.ok(dto.includes(k + '?:'), 'DTO exposes ' + k);
    }
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    for (const k of ['reminderWindowEndingDriverTitle', 'reminderWindowEndingDriverBody', 'assignDriverHasLiveTrip', 'approvalShiftStale']) {
      assert.ok(settings.includes(k), 'Settings editor shows ' + k);
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(' - ' + f));
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
