/**
 * §24 shared-trip Depart/ETA sync:
 *  - one physical stage tap (Noted / Ready / Depart) stamps every active member
 *    of the shared group and keeps a repeat tap idempotent
 *  - one requester ETA card per member (own doc / callback id), idempotent
 *  - group ETA propagation on requester ETA (Telegram) and admin/driver ETA
 *  - legacy share=true join inherits the live ride's stamps and repaints the
 *    existing group card instead of posting a second driver card
 *
 * Mock Prisma + stubbed bot API, REAL TelegramService / CarsService.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/shared-trip-sync.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-shared-sync-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';

const { TelegramService } = require('../src/telegram/telegram.service');
const { CarsService } = require('../src/cars/cars.service');
const { bindTelegramApi, withTelegramConfig } = require('./telegram-harness');

const GROUP = 'grp-sync-1';
const MIN = 60_000;
const soon = (m: number) => new Date(Date.now() + m * MIN);

function sharedDocs() {
  const end = soon(120);
  return {
    A: {
      id: 'rA', docNumber: 'CAR-202612-9001', status: 'IN_PROGRESS', requesterId: 'rqA',
      requester: { fullName: 'First Rider', telegramChatId: null, employee: null },
      carRequest: {
        destination: 'Taunggyi', pickupLocation: 'Head Office', startDate: soon(-60), endDate: end,
        timeSlot: 'CUSTOM_HOURS', purpose: 'Site', specialRequest: '', sharedTripId: GROUP, passengers: 1,
      },
    },
    B: {
      id: 'rB', docNumber: 'CAR-202612-9002', status: 'IN_PROGRESS', requesterId: 'rqB',
      requester: { fullName: 'Second Rider', telegramChatId: null, employee: null },
      carRequest: {
        destination: 'Kalaw', pickupLocation: 'Fortune', startDate: soon(-50), endDate: soon(150),
        timeSlot: 'CUSTOM_HOURS', purpose: 'Site', specialRequest: '', sharedTripId: GROUP, passengers: 1,
      },
    },
  };
}

function sharedAssignment(id: string, requestId: string, doc: any, over: Record<string, any> = {}) {
  return {
    id,
    requestId,
    driverId: 'd1',
    vehicleId: 'v1',
    telegramMessageId: id === 'aA' ? '701' : '702',
    assignedAt: soon(-60),
    releasedAt: null,
    driverNotedAt: null,
    driverArrivedAt: null,
    departedAt: null,
    driverBackAtOfficeAt: null,
    estimatedReturnAt: null,
    requesterEtaCardSentAt: null,
    startOdoKm: 1000,
    endOdoKm: null,
    driver: { id: 'd1', name: 'Shared Driver', telegramChatId: '4242' },
    vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' },
    carRequest: doc.carRequest,
    request: doc,
    ...over,
  };
}

function stageHarness() {
  const docs = sharedDocs();
  const rows: Record<string, any> = {
    aA: sharedAssignment('aA', 'rA', docs.A),
    aB: sharedAssignment('aB', 'rB', docs.B),
  };
  const calls: any[] = [];
  const created: any[] = [];
  const repaints: string[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async (args: any) => rows[args?.where?.id] ?? Object.values(rows).find((r) => r.requestId === args?.where?.requestId) ?? null,
      findMany: async (args: any) => {
        if (args?.where?.request?.carRequest?.sharedTripId === GROUP) return Object.values(rows);
        return [];
      },
      update: async (args: any) => {
        const row = rows[args.where.id];
        if (!row) throw new Error('missing assignment ' + args.where.id);
        Object.assign(row, args.data ?? {});
        return { ...row };
      },
    },
    notification: {
      create: async (args: any) => { created.push(args?.data); return args?.data; },
      createMany: async () => ({ count: 0 }),
      findFirst: async () => null,
    },
    user: { findUnique: async () => null },
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async () => ({}) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 900 } : true) });
  svc.repaintDriverCards = async (id: string) => { repaints.push(id); return undefined; };
  svc.audit = { log: async () => ({}) };
  return { svc, rows, calls, created, repaints };
}

function requesterCardHarness() {
  const docs = sharedDocs();
  docs.A.requester.telegramChatId = '9101';
  docs.B.requester.telegramChatId = '9102';
  const rows: Record<string, any> = {
    aA: sharedAssignment('aA', 'rA', docs.A, { estimatedReturnAt: soon(45) }),
    aB: sharedAssignment('aB', 'rB', docs.B, { estimatedReturnAt: soon(45) }),
  };
  const calls: any[] = [];
  let nextMsg = 500;
  const updates: any[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async (args: any) => rows[args?.where?.id] ?? null,
      findMany: async (args: any) => (args?.where?.request?.carRequest?.sharedTripId === GROUP ? Object.values(rows) : []),
      update: async (args: any) => {
        updates.push(args);
        const row = rows[args.where.id];
        Object.assign(row, args.data ?? {});
        return row;
      },
    },
    user: { findUnique: async () => null },
    notification: { create: async () => ({}), createMany: async () => ({ count: 0 }), findFirst: async () => null },
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async () => ({}) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { respond: (method: string) => (method === 'sendMessage' ? { message_id: ++nextMsg } : true) });
  return { svc, rows, calls, updates };
}

function groupRequesterEtaHarness() {
  const docs = sharedDocs();
  docs.A.requester.telegramChatId = '9101';
  docs.B.requester.telegramChatId = '9102';
  const rows: Record<string, any> = {
    aA: sharedAssignment('aA', 'rA', docs.A, {
      trip: { status: 'STARTED' }, telegramMessageId: '701',
      request: { id: 'rA', docNumber: docs.A.docNumber, status: 'IN_PROGRESS', requesterId: 'rqA', requester: { fullName: 'First Rider' } },
    }),
    aB: sharedAssignment('aB', 'rB', docs.B, {
      trip: { status: 'STARTED' }, telegramMessageId: '702',
      request: { id: 'rB', docNumber: docs.B.docNumber, status: 'IN_PROGRESS', requesterId: 'rqB', requester: { fullName: 'Second Rider', telegramChatId: '9102' } },
    }),
  };
  const calls: any[] = [];
  const updates: any[] = [];
  const audits: any[] = [];
  const created: any[] = [];
  const mirrored: any[] = [];
  const repaints: string[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async (args: any) => rows[args?.where?.requestId === 'rA' ? 'aA' : 'aB'] ?? null,
      findMany: async (args: any) => {
        if (args?.where?.request?.carRequest?.sharedTripId === GROUP) return Object.values(rows);
        // B-C4 clash preview sees the shared partner on the same vehicle/driver
        if (args?.where?.vehicleId || args?.where?.id?.not) {
          return [{
            id: 'aB', estimatedReturnAt: null, requesterDelayUntil: null,
            request: { docNumber: docs.B.docNumber, status: 'IN_PROGRESS', carRequest: docs.B.carRequest },
          }];
        }
        return [];
      },
      update: async (args: any) => {
        updates.push(args);
        const row = Object.values(rows).find((r) => r.id === args.where.id || r.requestId === args.where.requestId);
        if (row) Object.assign(row, args.data ?? {});
        return row;
      },
    },
    notification: {
      create: async (args: any) => { created.push(args?.data); return args?.data; },
      createMany: async (args: any) => { created.push(...(args?.data ?? [])); return { count: args?.data?.length ?? 0 }; },
      findFirst: async () => null,
    },
    user: { findUnique: async (args: any) => ({ telegramChatId: 'chat-' + args?.where?.id }) },
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async (e: any) => audits.push(e) } as any,
    { usersWithPermissions: async () => ['adm-1'] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 901 } : true) });
  svc.sendAssignment = async () => true;
  svc.repaintDriverCards = async (id: string) => { repaints.push(id); return undefined; };
  svc.mirrorToUser = async (userId: string, title: string, body: string, link: string, type: string) => mirrored.push({ userId, title, body, link, type });
  svc.windowConflictRef = { checkWindowConflicts: async () => ({ conflicts: [{ requestId: 'rB', request: { docNumber: docs.B.docNumber } }] }) };
  return { svc, rows, calls, updates, audits, created, mirrored, repaints };
}

function adminEtaHarness() {
  const docs = sharedDocs();
  const plannedEnd = soon(60);
  const rowA: any = {
    id: 'aA', requestId: 'rA', driverId: 'd1', vehicleId: 'v1', releasedAt: null, estimatedReturnAt: null,
    driver: { name: 'Shared Driver' }, vehicle: { vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' },
    request: { docNumber: docs.A.docNumber, requesterId: 'rqA', status: 'IN_PROGRESS' },
    carRequest: { endDate: plannedEnd, sharedTripId: GROUP },
  };
  const rowB: any = {
    id: 'aB', requestId: 'rB', estimatedReturnAt: null,
    request: { id: 'rB', docNumber: docs.B.docNumber, requesterId: 'rqB', carRequest: { endDate: soon(150), destination: 'Kalaw', sharedTripId: GROUP } },
  };
  const updates: any[] = [];
  const notices: any[] = [];
  const audits: any[] = [];
  const mirrored: any[] = [];
  const repaints: string[] = [];
  const sends: string[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async () => rowA,
      findMany: async (args: any) => (args?.where?.request?.carRequest?.sharedTripId === GROUP ? [rowA, rowB] : []),
      update: async (args: any) => {
        updates.push(args);
        const eta = args?.data?.estimatedReturnAt;
        return { estimatedReturnAt: eta };
      },
    },
    carRequest: { findFirst: async () => null },
  };
  const telegram = {
    mirrorToUser: async (userId: string, title: string, body: string) => { mirrored.push({ userId, title, body }); return {}; },
    sendAssignment: async (id: string) => { sends.push(id); return {}; },
    repaintDriverCards: async (id: string) => { repaints.push(id); return undefined; },
  };
  // Real NotificationsService.notifyMany writes the row and mirrors to Telegram
  // ONCE per recipient — simulate that so a second manual mirror is caught.
  const notifications = {
    notifyMany: async (ids: string[], data: any) => {
      notices.push({ ids, data });
      for (const id of ids) await telegram.mirrorToUser(id, data.title, data.body);
      return {};
    },
  };
  const svc: any = new CarsService(
    prisma,
    { usersWithPermissions: async () => ['adm-1'] } as any,
    {} as any,
    notifications as any,
    { log: async (e: any) => audits.push(e) } as any,
    telegram as any,
    {} as any,
    { publish: () => undefined } as any,
  );
  return { svc, updates, notices, audits, mirrored, repaints, sends, rowA };
}

async function legacyShareHarness() {
  const notedAt = new Date(Date.now() - 40 * MIN);
  const departedAt = new Date(Date.now() - 20 * MIN);
  const docs = sharedDocs();
  const upserts: any[] = [];
  const repaints: string[] = [];
  const sent: string[] = [];
  const partner = {
    requestId: 'rA',
    sharedTripId: null,
    assignment: { driverNotedAt: notedAt, driverArrivedAt: null, departedAt, startOdoKm: null, startOdoPhoto: null, startOdoAt: null },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({ id: 'rB', docNumber: docs.B.docNumber, status: 'APPROVED', requesterId: 'rqB', carRequest: { id: 'crB', requestId: 'rB', startDate: soon(30), endDate: soon(120), assignment: null } }),
      update: async () => undefined,
    },
    vehicle: {
      findUnique: async () => ({ id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace', status: 'AVAILABLE' }),
      update: async () => undefined,
    },
    driverAbsence: { findFirst: async () => null },
    vehicleUnavailability: { findFirst: async () => null },
    driver: { update: async () => undefined, findUnique: async () => ({ name: 'Shared Driver' }) },
    carRequest: {
      findFirst: async () => partner,
      findUnique: async () => ({ sharedTripId: GROUP }),
      update: async () => undefined,
      findMany: async () => [],
    },
    carAssignment: { upsert: async () => ({ id: 'aB', requestId: 'rB' }), findUnique: async () => ({ id: 'aB' }), findMany: async () => [] },
    $transaction: async (fn: any) => fn({
      carRequest: { findFirst: async () => partner, findUnique: async () => partner, update: async () => undefined, findMany: async () => [] },
      carAssignment: {
        upsert: async (args: any) => { upserts.push(args); return { id: 'aB', requestId: 'rB' }; },
        findMany: async () => [],
      },
      requestDocument: { update: async () => undefined },
      vehicle: { update: async () => undefined },
      driver: { update: async () => undefined },
    }),
    notification: { create: async () => undefined },
  };
  const svc: any = new CarsService(
    prisma,
    { userHas: async () => true } as any,
    {} as any,
    { notify: async () => undefined } as any,
    { log: async () => undefined } as any,
    {
      sendAssignment: async (id: string) => { sent.push(id); return undefined; },
      repaintDriverCards: async (id: string) => { repaints.push(id); return undefined; },
    } as any,
  );
  await svc.assign('rB', { vehicleId: 'v1', driverId: 'd9', share: true }, { userId: 'u9', username: 'admin' });
  return { upserts, repaints, sent, notedAt, departedAt };
}

function legacyBackHarness() {
  const docs = sharedDocs();
  const departA = new Date(Date.now() - 25 * MIN);
  const rows: Record<string, any> = {
    aA: sharedAssignment('aA', 'rA', docs.A, {
      departedAt: departA, startOdoKm: 1000, endOdoKm: 1050,
      trip: { status: 'COMPLETED', endMileage: 1050 },
    }),
    aB: sharedAssignment('aB', 'rB', docs.B, {
      departedAt: null, startOdoKm: 1000, endOdoKm: 1050,
      trip: { status: 'COMPLETED', endMileage: 1050 },
    }),
  };
  const requestDocs: Record<string, any> = {
    rA: { ...docs.A, id: 'rA' },
    rB: { ...docs.B, id: 'rB' },
  };
  const findAssignment = (where: any) =>
    rows[where?.id] ?? Object.values(rows).find((r) => r.requestId === where?.requestId) ?? null;
  const prisma: any = {
    carAssignment: {
      findUnique: async (args: any) => {
        const r = findAssignment(args?.where);
        return r ? { ...r, request: requestDocs[r.requestId] ?? r.request } : null;
      },
      findMany: async (args: any) => {
        const w = args?.where ?? {};
        if (w.driverId || w.OR) return []; // no rival live trips / other holders
        if (w.request?.carRequest?.sharedTripId === GROUP) {
          let list = Object.values(rows);
          if (w.releasedAt === null) list = list.filter((r) => r.releasedAt == null);
          if (w.driverBackAtOfficeAt === null) list = list.filter((r) => r.driverBackAtOfficeAt == null);
          if (w.request?.status === 'IN_PROGRESS') list = list.filter((r) => (requestDocs[r.requestId]?.status ?? r.request?.status) === 'IN_PROGRESS');
          return list.map((r) => ({ ...r, request: requestDocs[r.requestId] ?? r.request }));
        }
        return [];
      },
      update: async (args: any) => {
        const r = findAssignment(args?.where);
        if (!r) throw new Error('missing assignment ' + JSON.stringify(args?.where));
        Object.assign(r, args.data ?? {});
        return { ...r, request: requestDocs[r.requestId] ?? r.request, driver: r.driver, vehicle: r.vehicle, carRequest: r.carRequest };
      },
    },
    requestDocument: {
      findUnique: async (args: any) => {
        const d = requestDocs[args?.where?.id];
        if (!d) return null;
        const r = Object.values(rows).find((x) => x.requestId === d.id);
        return {
          ...d,
          carRequest: { endDate: docs.A.carRequest.endDate },
          carAssignment: r ? { id: r.id, releasedAt: r.releasedAt, driverBackAtOfficeAt: r.driverBackAtOfficeAt, vehicleId: r.vehicleId, driverId: r.driverId, trip: r.trip } : null,
        };
      },
      update: async (args: any) => {
        const d = requestDocs[args?.where?.id];
        if (d) Object.assign(d, args.data ?? {});
        return d;
      },
    },
    carRequest: {
      findUnique: async () => ({ sharedTripId: GROUP }),
      update: async (args: any) => {
        const d = requestDocs[args?.where?.requestId];
        if (d?.carRequest) Object.assign(d.carRequest, args.data ?? {});
        return d?.carRequest ?? {};
      },
    },
    vehicle: { update: async () => ({}) },
    driver: { update: async () => ({}), findUnique: async () => ({ name: 'Shared Driver', telegramChatId: '4242' }) },
    ferryTrip: { findFirst: async () => null, findMany: async () => [] },
    user: { findUnique: async () => null, findMany: async () => [] },
    notification: { create: async (args: any) => args?.data ?? {}, createMany: async () => ({ count: 0 }), findFirst: async () => null },
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
    $transaction: async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)),
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async () => ({}) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  svc.notifyStage = async () => undefined;
  svc.cleanupDriverReminders = async () => undefined;
  svc.editStageMessage = async () => undefined;
  svc.repaintDriverCards = async () => undefined;
  svc.finalizeLegCard = async () => undefined;
  svc.audit = { log: async () => ({}) };
  return { svc, rows, docs: requestDocs, departA };
}

async function main() {
  console.log('\n§24 shared-trip Depart/ETA sync');

  await test('stage sync: Noted / Ready / Depart on one member stamps the whole active group (idempotent)', async () => {
    const h = stageHarness();
    const notedAt = new Date(Date.now() - 30 * MIN);
    await h.svc.applyAckStage('aA', { driverNotedAt: notedAt }, 'noted');
    assert.strictEqual(h.rows.aA.driverNotedAt?.getTime?.() ?? new Date(h.rows.aA.driverNotedAt).getTime(), notedAt.getTime());
    assert.strictEqual(new Date(h.rows.aB.driverNotedAt).getTime(), notedAt.getTime(), 'partner received the same Noted stamp');
    assert.ok(h.created.some((n: any) => n?.userId === 'rqB' && n?.type === 'CAR_DRIVER_NOTED'), 'partner requester notified on Noted');
    assert.ok(h.repaints.includes('aA'), 'group driver cards repainted in place');

    // repeat tap with a later time must not overwrite the first stamp
    const partnerNotedBefore = h.created.filter((n: any) => n?.userId === 'rqA' && n?.type === 'CAR_DRIVER_NOTED').length;
    await h.svc.applyAckStage('aB', { driverNotedAt: new Date(notedAt.getTime() + 5 * MIN) }, 'noted');
    assert.strictEqual(new Date(h.rows.aA.driverNotedAt).getTime(), notedAt.getTime());
    assert.strictEqual(new Date(h.rows.aB.driverNotedAt).getTime(), notedAt.getTime(), 'repeat Noted is idempotent');
    assert.strictEqual(
      h.created.filter((n: any) => n?.userId === 'rqA' && n?.type === 'CAR_DRIVER_NOTED').length,
      partnerNotedBefore,
      'repeat tap does not notify the partner requester again',
    );

    const readyAt = new Date(Date.now() - 20 * MIN);
    await h.svc.applyAckStage('aB', { driverArrivedAt: readyAt }, 'arrived');
    assert.strictEqual(new Date(h.rows.aA.driverArrivedAt).getTime(), readyAt.getTime(), 'partner received Ready');
    assert.strictEqual(new Date(h.rows.aB.driverArrivedAt).getTime(), readyAt.getTime());
    assert.ok(h.created.some((n: any) => n?.userId === 'rqA' && n?.type === 'CAR_DRIVER_ARRIVED'), 'partner requester notified on Ready');

    const departedAt = new Date(Date.now() - 10 * MIN);
    await h.svc.applyAckStage('aA', { departedAt }, 'depart');
    assert.strictEqual(new Date(h.rows.aA.departedAt).getTime(), departedAt.getTime());
    assert.strictEqual(new Date(h.rows.aB.departedAt).getTime(), departedAt.getTime(), 'partner received Depart');
  });

  await test('requester ETA card: one card per member, own doc/callback id, idempotent', async () => {
    const h = requesterCardHarness();
    const first = await h.svc.sendRequesterEtaCard('aA');
    assert.strictEqual(first, true, 'group send succeeded');
    const sent = h.calls.filter((c) => c.method === 'sendMessage');
    assert.strictEqual(sent.length, 2, 'one card per shared member requester');
    assert.deepStrictEqual(sent.map((m) => m.payload.chat_id).sort(), ['9101', '9102']);
    const cardA = sent.find((m) => m.payload.chat_id === '9101')!;
    const cardB = sent.find((m) => m.payload.chat_id === '9102')!;
    assert.ok(String(cardA.payload.text).includes('CAR-202612-9001'), 'A card names its own document');
    assert.ok(String(cardB.payload.text).includes('CAR-202612-9002'), 'B card names its own document');
    const buttonsA = JSON.stringify(cardA.payload.reply_markup ?? {});
    const buttonsB = JSON.stringify(cardB.payload.reply_markup ?? {});
    assert.ok(buttonsA.includes('reta:30:aA') && buttonsA.includes('retacustom:aA'), 'A callback targets A assignment');
    assert.ok(buttonsB.includes('reta:30:aB') && buttonsB.includes('retacustom:aB'), 'B callback targets B assignment');
    assert.ok(h.rows.aA.requesterEtaCardSentAt && h.rows.aB.requesterEtaCardSentAt, 'both members stamped sent');
    const again = await h.svc.sendRequesterEtaCard('aB');
    assert.strictEqual(again, false, 'repeat call does not resend');
    assert.strictEqual(h.calls.filter((c) => c.method === 'sendMessage').length, 2, 'no extra card on repeat');
  });

  await test('requester ETA (Telegram/web): propagates ETA to whole group, notifies partner requester, repaints cards', async () => {
    const h = groupRequesterEtaHarness();
    const res = await h.svc.applyRequesterEta('rA', { minutes: 60 }, { userId: 'rqA', username: 'first' }, 'web');
    assert.strictEqual(h.updates.length, 2, 'both group assignments updated');
    const byId = new Map(h.updates.map((u: any) => [u.where.id, u.data.estimatedReturnAt?.getTime?.()]));
    assert.ok(byId.has('aA') && byId.has('aB'), 'target and partner updated');
    assert.strictEqual(byId.get('aA'), res.estimatedReturnAt.getTime());
    assert.strictEqual(byId.get('aB'), res.estimatedReturnAt.getTime(), 'partner ETA is identical');
    assert.ok(h.created.some((n: any) => n?.userId === 'rqB' && String(n?.title).includes('CAR-202612-9002')), 'partner requester got own-doc notification');
    assert.ok(h.mirrored.some((m: any) => m.userId === 'rqB'), 'partner requester got Telegram mirror');
    assert.ok(h.repaints.includes('aA'), 'group cards repainted');
    const audit = h.audits.find((a: any) => a?.action === 'CAR_REQUESTER_ETA_SET');
    assert.ok(audit && audit.newValue?.sharedTripId === GROUP && audit.newValue?.appliedToRequests?.includes('CAR-202612-9002'), 'audit records the applied group');
  });

  await test('admin/driver ETA: propagates ETA to whole group, notifies partner requester, repaints cards', async () => {
    const h = adminEtaHarness();
    const res = await h.svc.setEstimatedReturn('rA', { minutes: 30 }, { userId: 'adm-1', username: 'admin' });
    assert.ok(res.success);
    assert.strictEqual(h.updates.length, 2, 'both group assignments updated');
    const etas = h.updates.map((u: any) => u.data.estimatedReturnAt.getTime());
    assert.strictEqual(etas[0], etas[1], 'both members share one ETA');
    assert.ok(h.notices.some((n: any) => n.ids.includes('rqB') && String(n.data.title).includes('CAR-202612-9002')), 'partner requester notified');
    const partnerMirrors = h.mirrored.filter((m: any) => m.userId === 'rqB' && String(m.title).includes('CAR-202612-9002'));
    assert.strictEqual(partnerMirrors.length, 1, 'partner requester gets exactly one Telegram mirror (no duplicate Delay card)');
    const adminMirrors = h.mirrored.filter((m: any) => m.userId === 'adm-1' && String(m.title).includes('CAR-202612-9001'));
    assert.strictEqual(adminMirrors.length, 1, 'admin gets exactly one Telegram mirror per Delay notice');
    const ownerMirrors = h.mirrored.filter((m: any) => m.userId === 'rqA' && String(m.title).includes('CAR-202612-9001'));
    assert.strictEqual(ownerMirrors.length, 1, 'requester gets exactly one Telegram mirror per Delay notice');
    assert.ok(h.repaints.includes('aA'), 'existing group cards repainted');
    assert.ok(h.sends.includes('aA'));
    const audit = h.audits.find((a: any) => a?.action === 'CAR_ETA_SET');
    assert.ok(audit && audit.newValue.sharedTripId === GROUP && audit.newValue.appliedToRequests.includes('CAR-202612-9002'), 'audit records group propagation');
  });

  await test('legacy shared Back at Office: partner missing Depart inherits real time and both requests close', async () => {
    const h = legacyBackHarness();
    const ok = await h.svc.finishKiloGate('aB', 'BACK');
    assert.strictEqual(ok, true, 'kilo gate accepts Back on the legacy partner');
    assert.strictEqual(new Date(h.rows.aB.departedAt).getTime(), h.departA.getTime(), 'missing Depart inherits the group departure time');
    assert.ok(h.rows.aA.driverBackAtOfficeAt instanceof Date, 'partner A got Back at Office');
    assert.ok(h.rows.aB.driverBackAtOfficeAt instanceof Date, 'tapped member B got Back at Office');
    assert.strictEqual(h.docs.rA.status, 'COMPLETED', 'request A completed with B');
    assert.strictEqual(h.docs.rB.status, 'COMPLETED', 'request B completed');
  });

  await test('legacy share=true join: inherits partner stamps, repaints existing card, no duplicate driver card', async () => {
    const h = await legacyShareHarness();
    assert.strictEqual(h.upserts.length, 1);
    const inherited = h.upserts[0].create;
    assert.strictEqual(new Date(inherited.driverNotedAt).getTime(), h.notedAt.getTime(), 'joiner inherits Noted stamp');
    assert.strictEqual(new Date(inherited.departedAt).getTime(), h.departedAt.getTime(), 'joiner inherits Depart stamp');
    assert.ok(h.repaints.includes('aB'), 'existing group card repainted in place');
    assert.strictEqual(h.sent.length, 0, 'no second/new driver card was posted');
  });

  if (failures.length) {
    console.error(`\n${failures.length} failed:\n${failures.map((f) => '  - ' + f).join('\n')}`);
    process.exit(1);
  }
  console.log(`\n${passed} passed, 0 failed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
