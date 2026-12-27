/**
 * Plan §23.7 — old-leg reminders J6–J9.
 *
 * Mock Prisma + stub Telegram/notifications, REAL TripRemindersService methods:
 *  J6 shiftHandoverDigest includes RETURNING old legs;
 *  J7 escalateOverdueRunning chases the old driver and escalates Administration;
 *  J8 nudgePendingKilo sends ODO_PENDING_LEG without colliding with the new leg;
 *  J9 escalateStalledCapture alerts Administration once per 12 h for a stalled old leg.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase8-old-leg-reminders.test.ts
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

process.env.CAR_LEG_MODEL = '1';
const { TripRemindersService } = require('../src/cars/trip-reminders.service');

function makeLeg(over: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: 'leg-old-1',
    requestId: 'req-old-1',
    assignmentId: 'assign-active-1',
    status: 'RETURNING',
    driverBackAtOfficeAt: null,
    departedAt: new Date(now - 3 * 3600_000),
    assignedAt: new Date(now - 4 * 3600_000),
    pendingOdoStage: 'BACK',
    pendingOdoAt: new Date(now - 90 * 60_000),
    vehicleId: 'veh-old',
    driverId: 'drv-old',
    driver: { name: 'Old Driver', telegramChatId: '9001' },
    vehicle: { vehicleNo: 'OLD-123' },
    request: {
      id: 'req-old-1', docNumber: 'CAR-OLD-001', status: 'IN_PROGRESS', requesterId: 'user-1',
      carRequest: { endDate: new Date(now - 3 * 3600_000) },
    },
    ...over,
  };
}

function selectLegs(legs: any[], where: any) {
  if (!where || where.status !== 'RETURNING') return [];
  return legs.filter((l) => {
    if (l.status !== 'RETURNING' || l.driverBackAtOfficeAt != null) return false;
    if (where.pendingOdoStage && l.pendingOdoStage !== where.pendingOdoStage) return false;
    if (where.pendingOdoAt?.lte && new Date(l.pendingOdoAt).getTime() > new Date(where.pendingOdoAt.lte).getTime()) return false;
    if (where.pendingOdoAt?.gte && new Date(l.pendingOdoAt).getTime() < new Date(where.pendingOdoAt.gte).getTime()) return false;
    if (where.driver?.telegramChatId?.not === null && !l.driver?.telegramChatId) return false;
    if (where.request?.carRequest?.endDate?.lt) {
      const ended = l.request?.carRequest?.endDate ? new Date(l.request.carRequest.endDate) : null;
      if (!ended || !(ended < new Date(where.request.carRequest.endDate.lt))) return false;
    }
    return true;
  });
}

function build(opts: { assignments?: any[]; legs?: any[]; admins?: string[]; adminChats?: string[] } = {}) {
  const state: any = {
    assignments: opts.assignments ?? [],
    legs: opts.legs ?? [],
    admins: opts.admins ?? ['admin-1'],
    adminChats: opts.adminChats ?? ['admin-chat'],
    audits: [],
    notices: [],
    rawMessages: [],
    reminders: [],
    legQueries: [],
  };
  const prisma: any = {
    carAssignment: {
      findMany: async () => state.assignments,
    },
    carTripLeg: {
      findMany: async (args: any) => {
        state.legQueries.push(args);
        return selectLegs(state.legs, args?.where);
      },
    },
    carRequest: { findMany: async () => [] },
    vehicleUnavailability: { findMany: async () => [] },
    user: { findMany: async () => state.adminChats.map((telegramChatId: string) => ({ telegramChatId })) },
    auditLog: {
      findFirst: async ({ where }: any) =>
        state.audits.find((a: any) =>
          a.action === where.action && a.recordId === where.recordId &&
          new Date(a.createdAt).getTime() >= new Date(where.createdAt.gte).getTime()) ?? null,
      create: async ({ data }: any) => {
        const row = { ...data, createdAt: new Date() };
        state.audits.push(row);
        return row;
      },
    },
    notification: {
      findFirst: async () => null,
      create: async () => ({}),
    },
  };
  const notifications: any = {
    notifyMany: async (ids: string[], payload: any) => { state.notices.push({ ids, payload }); },
  };
  const telegram: any = {
    sendRaw: async (chatId: string, text: string) => { state.rawMessages.push({ chatId, text }); return true; },
    sendDriverReminder: async (input: any) => { state.reminders.push(input); return true; },
  };
  const permissions: any = { usersWithPermissions: async () => state.admins };
  const svc: any = new TripRemindersService(prisma, notifications, telegram, permissions);
  return { svc, state };
}

async function main() {
  console.log('\n-- Plan §23.7 J6–J9: old returning-leg reminders --');

  await test('J6 shiftHandoverDigest lists an open RETURNING old leg (vehicle + old driver)', async () => {
    const h = build({ legs: [makeLeg()] });
    await h.svc.shiftHandoverDigest();
    assert.strictEqual(h.state.rawMessages.length, 1, 'one Admin digest');
    const text = h.state.rawMessages[0].text;
    assert.match(text, /↩ CAR-OLD-001/, 'old leg is marked in the on-road list');
    assert.match(text, /OLD-123/, 'old vehicle is named');
    assert.match(text, /Old Driver/, 'old driver is named');
    const legQuery = h.state.legQueries.find((q: any) => q?.where?.status === 'RETURNING');
    assert.ok(legQuery, 'digest queries open RETURNING legs');
    assert.strictEqual(legQuery.where.driverBackAtOfficeAt, null);
  });

  await test('J6 shiftHandoverDigest skips a closed old leg (COMPLETED / Back at Office)', async () => {
    const h = build({ legs: [makeLeg({ status: 'COMPLETED', driverBackAtOfficeAt: new Date() })] });
    await h.svc.shiftHandoverDigest();
    assert.strictEqual(h.state.rawMessages.length, 0, 'nothing to report — digest skipped');
  });

  await test('J7 escalateOverdueRunning nudges the old driver and escalates Admin once', async () => {
    const h = build({ legs: [makeLeg()] });
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(h.state.reminders.length, 1);
    assert.strictEqual(h.state.reminders[0].type, 'OVERDUE_LEG');
    assert.strictEqual(h.state.reminders[0].legStage, 'BACK');
    assert.strictEqual(h.state.reminders[0].assignmentId, 'assign-active-1');
    assert.strictEqual(h.state.reminders[0].chatId, '9001');
    assert.match(h.state.reminders[0].text, /CAR-OLD-001/);
    assert.match(h.state.reminders[0].text, /OLD-123/);

    assert.strictEqual(h.state.notices.length, 1, 'Admin gets one bell');
    const bell = h.state.notices[0];
    assert.deepStrictEqual(bell.ids, ['admin-1']);
    assert.strictEqual(bell.payload.type, 'ESCALATED');
    assert.match(bell.payload.title, /CAR-OLD-001/);
    assert.match(bell.payload.body, /Old Driver/);
    assert.match(bell.payload.body, /OLD-123/);
    assert.strictEqual(bell.payload.link, '/requests/req-old-1');
    assert.strictEqual(bell.payload.requestId, 'req-old-1');

    const audit = h.state.audits.find((a: any) => a.action === 'CAR_RETURNING_LEG_OVERDUE');
    assert.ok(audit, 'overdue marker is written');
    assert.strictEqual(audit.recordId, 'req-old-1');
    assert.strictEqual(audit.newValue.legId, 'leg-old-1');
    assert.strictEqual(audit.newValue.assignmentId, 'assign-active-1');
    assert.ok(audit.newValue.minutesOver >= 178 && audit.newValue.minutesOver <= 182);

    await h.svc.escalateOverdueRunning();
    assert.strictEqual(h.state.notices.length, 1, 'no second Admin escalation inside the 12 h throttle');
    assert.strictEqual(h.state.audits.filter((a: any) => a.action === 'CAR_RETURNING_LEG_OVERDUE').length, 1);
  });

  await test('J7 escalateOverdueRunning under +2h nudges only; past 24h stops driver nudges', async () => {
    const young = makeLeg();
    young.request.carRequest.endDate = new Date(Date.now() - 60 * 60_000);
    const hYoung = build({ legs: [young] });
    await hYoung.svc.escalateOverdueRunning();
    assert.strictEqual(hYoung.state.reminders.length, 1);
    assert.strictEqual(hYoung.state.notices.length, 0, 'Admin not told before +2h');
    assert.strictEqual(hYoung.state.audits.length, 0);

    const old = makeLeg();
    old.request.carRequest.endDate = new Date(Date.now() - 25 * 3600_000);
    const hOld = build({ legs: [old] });
    await hOld.svc.escalateOverdueRunning();
    assert.strictEqual(hOld.state.reminders.length, 0, 'old driver is not nudged past 24h');
    assert.strictEqual(hOld.state.notices.length, 1, 'Admin still gets the escalation');
  });

  await test('J8 nudgePendingKilo nudges old-leg capture separately from the new leg', async () => {
    const now = Date.now();
    const assignment = {
      id: 'assign-active-1',
      pendingOdoStage: 'BACK',
      pendingOdoAt: new Date(now - 30 * 60_000),
      driver: { telegramChatId: '9002' },
      request: { docNumber: 'CAR-OLD-001', status: 'IN_PROGRESS' },
    };
    const leg = makeLeg({ pendingOdoAt: new Date(now - 30 * 60_000) });
    const h = build({ assignments: [assignment], legs: [leg] });
    const n = await h.svc.nudgePendingKilo();
    assert.strictEqual(n, 2, 'both the new leg and the old leg are nudged');
    const types = h.state.reminders.map((r: any) => r.type).sort();
    assert.deepStrictEqual(types, ['ODO_PENDING', 'ODO_PENDING_LEG']);
    const legNudge = h.state.reminders.find((r: any) => r.type === 'ODO_PENDING_LEG');
    assert.strictEqual(legNudge.assignmentId, 'assign-active-1');
    assert.strictEqual(legNudge.legStage, 'BACK');
    assert.strictEqual(legNudge.chatId, '9001', 'old driver’s chat');
    assert.match(legNudge.text, /CAR-OLD-001/);

    const legQuery = h.state.legQueries.find((q: any) => q?.where?.status === 'RETURNING');
    assert.ok(legQuery, 'leg sweep queries open RETURNING legs');
    assert.strictEqual(legQuery.where.pendingOdoStage, 'BACK');
    assert.strictEqual(legQuery.where.driver?.telegramChatId?.not, null, 'only drivers with a Telegram chat');
    const waited = now - new Date(legQuery.where.pendingOdoAt.lte).getTime();
    assert.ok(waited >= 14.5 * 60_000 && waited <= 15.5 * 60_000, '15-minute nudge threshold');
    const oldest = now - new Date(legQuery.where.pendingOdoAt.gte).getTime();
    assert.ok(oldest >= 23.5 * 3600_000 && oldest <= 24.5 * 3600_000, '24-hour fallback cutoff');

    assert.strictEqual(await h.svc.nudgePendingKilo(), 0, 'the same old-leg capture is not nudged twice');
    assert.strictEqual(h.state.reminders.length, 2);
  });

  await test('J8 nudgePendingKilo skips a closed old leg', async () => {
    const h = build({
      assignments: [],
      legs: [makeLeg({ status: 'COMPLETED', driverBackAtOfficeAt: new Date() })],
    });
    assert.strictEqual(await h.svc.nudgePendingKilo(), 0);
    assert.strictEqual(h.state.reminders.length, 0);
  });

  await test('J9 escalateStalledCapture alerts Admin once for a stalled old-leg Back capture', async () => {
    const leg = makeLeg({ pendingOdoAt: new Date(Date.now() - 120 * 60_000) });
    const h = build({ assignments: [], legs: [leg] });
    const n = await h.svc.escalateStalledCapture();
    assert.strictEqual(n, 1);
    assert.strictEqual(h.state.notices.length, 1);
    const bell = h.state.notices[0];
    assert.deepStrictEqual(bell.ids, ['admin-1']);
    assert.strictEqual(bell.payload.type, 'ESCALATED');
    assert.match(bell.payload.title, /CAR-OLD-001/);
    assert.match(bell.payload.body, /Old Driver/);
    assert.match(bell.payload.body, /OLD-123/);
    assert.strictEqual(bell.payload.link, '/requests/req-old-1');

    const audit = h.state.audits.find((a: any) => a.action === 'CAR_CAPTURE_STALLED');
    assert.ok(audit, 'stalled marker is written');
    assert.strictEqual(audit.recordId, 'req-old-1');
    assert.strictEqual(audit.newValue.legId, 'leg-old-1');
    assert.strictEqual(audit.newValue.assignmentId, 'assign-active-1');
    assert.strictEqual(audit.newValue.returningLeg, true);
    assert.ok(audit.newValue.minutesWaiting >= 118 && audit.newValue.minutesWaiting <= 122);

    const legQuery = h.state.legQueries.find((q: any) => q?.where?.status === 'RETURNING');
    assert.ok(legQuery, 'stalled sweep queries open RETURNING legs');
    assert.strictEqual(legQuery.where.pendingOdoStage, 'BACK');
    const waited = Date.now() - new Date(legQuery.where.pendingOdoAt.lte).getTime();
    assert.ok(waited >= 59.5 * 60_000 && waited <= 61 * 60_000, '60-minute stall threshold');

    assert.strictEqual(await h.svc.escalateStalledCapture(), 0, 'same request is not escalated again inside 12 h');
    assert.strictEqual(h.state.notices.length, 1);
    assert.strictEqual(h.state.audits.filter((a: any) => a.action === 'CAR_CAPTURE_STALLED').length, 1);
  });

  await test('J9 escalateStalledCapture skips a finished request or a capture under 60 min', async () => {
    const done = build({
      assignments: [],
      legs: [makeLeg({ request: { docNumber: 'CAR-OLD-002', status: 'COMPLETED' }, pendingOdoAt: new Date(Date.now() - 120 * 60_000) })],
    });
    assert.strictEqual(await done.svc.escalateStalledCapture(), 0);
    assert.strictEqual(done.state.notices.length, 0);

    const fresh = build({
      assignments: [],
      legs: [makeLeg({ pendingOdoAt: new Date(Date.now() - 30 * 60_000) })],
    });
    assert.strictEqual(await fresh.svc.escalateStalledCapture(), 0, 'pending under 60 min is not stalled');
    assert.strictEqual(fresh.state.notices.length, 0);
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
