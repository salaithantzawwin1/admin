/**
 * Plan Phase 6 — Reminder/ETA/Overdue runtime rules.
 *
 * Fake-clock tests covering:
 *  (a) T-30 requester-only card (+30/+1h/pick-time), no driver T-30;
 *  (b) requester overdue cadence from ETA+15, every 60 min, stops after Back;
 *  (c) total 120-min requester wait cap + Administration reason/audit path;
 *  (d) post-change requester card: ETA preserved, edit when unchanged, new card when ETA changed;
 *  (e) extend clash check + Administration confirm + shifted reminder idempotency.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/phase6-reminders-eta.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-phase6-' + process.pid;

const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, withTelegramConfig } = require('./telegram-harness');

const MIN = 60_000;
const REQ_CHAT = '9191';
const DRIVER_CHAT = '4242';
const ASSIGN = 'a-p6';

// ---- fake clock ----
const RealDate = Date;
let nowMs = RealDate.parse('2026-12-27T03:00:00Z');
class FakeDate extends RealDate {
  constructor(...args: any[]) {
    if (args.length === 0) super(nowMs);
    else super(...(args as [any]));
  }
  static now() {
    return nowMs;
  }
}
(global as any).Date = FakeDate;
const setClock = (ms: number) => { nowMs = ms; };
const at = (minuteOffset: number) => new RealDate(nowMs + minuteOffset * MIN);

type Row = Record<string, any>;

function assignmentRow(over: Row = {}): Row {
  const base: Row = {
    id: ASSIGN,
    requestId: 'r-p6',
    driverId: 'd-1',
    vehicleId: 'v-1',
    assignedById: 'u-1',
    telegramMessageId: '777',
    assignedAt: at(-60),
    releasedAt: null,
    driverNotedAt: at(-55),
    driverArrivedAt: at(-50),
    driverBackAtOfficeAt: null,
    estimatedReturnAt: null,
    requesterDelayUntil: null,
    requesterDelayMinutes: null,
    requesterDelayAskedAt: null,
    requesterArrivedAt: null,
    requesterReadyAt: null,
    requesterEtaCardSentAt: null,
    requesterCardMessageId: null,
    startOdoKm: 1000,
    endOdoKm: null,
    trip: { status: 'STARTED' },
    vehicle: { id: 'v-1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace', status: 'IN_USE' },
    driver: { id: 'd-1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT },
    carRequest: {
      destination: 'Head Office',
      pickupLocation: 'Chan Yin',
      startDate: at(-60),
      endDate: at(20),
      timeSlot: 'CUSTOM_HOURS',
      purpose: 'Meeting',
      specialRequest: '',
      sharedTripId: null,
      passengers: 2,
    },
    request: {
      id: 'r-p6',
      docNumber: 'CAR-202612-0006',
      status: 'IN_PROGRESS',
      requesterId: 'rq-1',
      requester: { fullName: 'Daw Hla', telegramChatId: REQ_CHAT, employee: { phone: '09-123' } },
    },
    ...over,
  };
  return base;
}

function reminderHarness(rows: Row[], nowIso?: string) {
  const notifications: Row[] = [];
  const cards: Row[] = [];
  const driverMsgs: Row[] = [];
  const adminNotices: Row[] = [];
  const prisma: any = {
    carAssignment: {
      findMany: async ({ where }: any) => rows
        .filter((r) => {
          if (where?.releasedAt === null && r.releasedAt != null) return false;
          if (where?.driverBackAtOfficeAt === null && r.driverBackAtOfficeAt != null) return false;
          if (where?.id?.not && r.id === where.id.not) return false;
          return true;
        })
        .map((r) => ({ ...r, request: { ...r.request, carRequest: r.request?.carRequest ?? r.carRequest } })),
      findUnique: async ({ where }: any) => rows.find((r) => r.id === where.id || r.requestId === where.requestId) ?? null,
      update: async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id || r.requestId === where.requestId);
        if (row) Object.assign(row, data);
        return row;
      },
    },
    carRequest: {
      findUnique: async ({ where }: any) => rows.find((r) => r.requestId === where.requestId)?.carRequest ?? null,
    },
    notification: {
      findFirst: async ({ where }: any) =>
        notifications.find((n) => n.dedupeKey === where.dedupeKey && (!where.type || n.type === where.type)) ?? null,
      create: async ({ data }: any) => {
        notifications.push(data);
        return data;
      },
      createMany: async ({ data }: any) => {
        notifications.push(...data);
        return { count: data.length };
      },
    },
    auditLog: {
      findFirst: async () => null,
      create: async ({ data }: any) => ({ ...data }),
    },
    driver: { findUnique: async () => null, findFirst: async () => null },
    carTrip: { updateMany: async () => ({ count: 0 }) },
    $transaction: async (list: any) => {
      for (const item of list) await item;
    },
  };
  const telegram: any = {
    driverTemplates: async () => require('../src/settings/driver-templates').DEFAULT_DRIVER_TEMPLATES,
    sendRequesterT30Card: async (id: string) => { cards.push({ kind: 't30', id }); return true; },
    sendRequesterOverdueCard: async (id: string, eta: Date) => { cards.push({ kind: 'overdue', id, eta }); return true; },
    sendDriverReminder: async (input: Row) => { driverMsgs.push(input); return true; },
    sendRaw: async (chatId: string, text: string) => { driverMsgs.push({ chatId, text }); return {}; },
    sendAssignment: async () => true,
    mirrorToUser: async () => undefined,
  };
  const svc: any = new TripRemindersService(
    prisma,
    { notifyMany: async (_ids: string[], n: Row) => { adminNotices.push(n); }, notify: async () => ({}) } as any,
    telegram,
    { usersWithPermissions: async () => ['adm-1'] } as any,
  );
  return { svc, rows, notifications, cards, driverMsgs, adminNotices, prisma, telegram };
}

function telegramHarness(row: Row = assignmentRow(), opts: { adminIds?: string[]; conflicts?: any[] } = {}) {
  const calls: Row[] = [];
  const audits: Row[] = [];
  const notes: Row[] = [];
  const writes: Row[] = [];
  const findUniqueWheres: Row[] = [];
  const prisma: any = {
    carAssignment: {
      findFirst: async () => row,
      findUnique: async ({ where }: any) => {
        findUniqueWheres.push(where ?? {});
        if (where?.id && where.id !== row.id) return null;
        if (where?.requestId && where.requestId !== row.requestId) return null;
        return row;
      },
      update: async (args: Row) => {
        writes.push(args);
        Object.assign(row, args.data ?? {});
        return row;
      },
    },
    carRequest: { findMany: async () => [] },
    notification: {
      create: async (args: any) => ({ ...(args?.data ?? {}) }),
      createMany: async (args: any) => { notes.push(...(args?.data ?? [])); return { count: (args?.data ?? []).length }; },
    },
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    user: {
      findUnique: async () => ({ telegramChatId: '7777' }),
      findFirst: async ({ where }: any) => ({ id: 'adm-1', username: 'admin', fullName: 'Admin', telegramChatId: where?.telegramChatId ?? '7777' }),
      findMany: async () => [{ id: 'adm-1', telegramChatId: '7777' }],
    },
    driver: { findFirst: async () => null, findUnique: async () => null },
  };
  const permissions = { usersWithPermissions: async () => opts.adminIds ?? ['adm-1'] };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async (e: Row) => audits.push(e) } as any,
    permissions as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 555 } : true) });
  svc.sendAssignment = async () => true;
  svc.windowConflictRef = {
    checkWindowConflicts: async () => ({ conflicts: opts.conflicts ?? [] }),
  };
  return { svc, calls, audits, notes, writes, findUniqueWheres, row, prisma };
}

const OWNER = { userId: 'rq-1', username: 'dawhla' };

(async () => {
  console.log('phase6-reminders-eta');

  await test('T-30 card goes to the requester only, once per effective end, no driver T-30', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const row = assignmentRow({ carRequest: { ...assignmentRow().carRequest, endDate: at(20) } });
    const h = reminderHarness([row]);
    await h.svc.requesterT30Nudge();
    assert.strictEqual(h.cards.filter((c) => c.kind === 't30').length, 1, 'one T-30 requester card');
    assert.strictEqual(h.driverMsgs.length, 0, 'no driver T-30 reminder');
    assert(h.notifications.some((n) => String(n.dedupeKey).startsWith('REQUESTER_T30:r-p6:')), 'dedupe key records window');
    await h.svc.requesterT30Nudge();
    assert.strictEqual(h.cards.filter((c) => c.kind === 't30').length, 1, 'same window is idempotent');

    // extended ETA → a fresh T-30 card once for the new end
    row.carRequest.endDate = at(29);
    await h.svc.requesterT30Nudge();
    assert.strictEqual(h.cards.filter((c) => c.kind === 't30').length, 2, 'shifted ETA gets one new T-30 card');
    await h.svc.requesterT30Nudge();
    assert.strictEqual(h.cards.filter((c) => c.kind === 't30').length, 2, 'shifted card idempotent');
  });

  await test('T-30 Telegram card carries +30 / +1h / pick-time buttons only', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const row = assignmentRow({ carRequest: { ...assignmentRow().carRequest, endDate: at(20) } });
    const h = telegramHarness(row);
    assert.strictEqual(await h.svc.sendRequesterT30Card(ASSIGN), true);
    const sent = h.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT);
    assert.strictEqual(sent.length, 1);
    const datas = sent[0].reply_markup.inline_keyboard.flat().map((b: Row) => b.callback_data);
    assert.deepStrictEqual(datas, [`reta:30:${ASSIGN}`, `reta:60:${ASSIGN}`, `retacustom:${ASSIGN}`]);
  });

  await test('requester overdue: starts at ETA+15, then every 60 min, stops after Back', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const eta = at(0);
    const row = assignmentRow({
      trip: { status: 'STARTED' },
      carRequest: { ...assignmentRow().carRequest, endDate: eta },
      request: {
        ...assignmentRow().request,
        requesterId: 'rq-1',
        requester: { fullName: 'Daw Hla', telegramChatId: REQ_CHAT },
      },
    });
    const h = reminderHarness([row]);
    const overdueCount = () => h.cards.filter((c) => c.kind === 'overdue').length;

    setClock(eta.getTime() + 14 * MIN);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(overdueCount(), 0, 'no requester overdue before ETA+15');

    setClock(eta.getTime() + 15 * MIN);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(overdueCount(), 1, 'first overdue at ETA+15');
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(overdueCount(), 1, 'same slot does not repeat');
    const firstNote = h.notifications.find((n) => String(n.dedupeKey).startsWith('REQUESTER_OVERDUE:'));
    assert(firstNote && firstNote.userId === 'rq-1', 'requester overdue bell/notification recorded');
    assert.strictEqual(firstNote.type, 'CAR_REQUESTER_OVERDUE', 'overdue bell uses its own type');
    assert.ok(!h.notifications.some((n: any) => String(n.dedupeKey).startsWith('REQUESTER_OVERDUE:') && n.type === 'WINDOW_ENDING'), 'no generic WINDOW_ENDING duplicate for requester overdue');

    setClock(eta.getTime() + 74 * MIN);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(overdueCount(), 1, 'not due again until +60 min');

    setClock(eta.getTime() + 75 * MIN);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(overdueCount(), 2, 'second overdue at ETA+75');

    setClock(eta.getTime() + 135 * MIN);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(overdueCount(), 3, 'third overdue at ETA+135');

    // Back at Office stops the cadence
    row.driverBackAtOfficeAt = new Date();
    setClock(eta.getTime() + 195 * MIN);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(overdueCount(), 3, 'Back at Office stops requester overdue');
  });

  await test('requester wait cap: 120 total allowed, over-cap tap rejected with Admin path', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const row = assignmentRow({
      driverArrivedAt: at(-10),
      requesterDelayUntil: at(60),
      requesterDelayAskedAt: new Date(nowMs),
      requesterDelayMinutes: 60,
    });
    const h = telegramHarness(row);
    await h.svc.applyRequesterDelay('r-p6', 60, OWNER, 'web');
    assert.strictEqual(new Date(row.requesterDelayUntil).getTime(), nowMs + 120 * MIN, 'exact 120-min total allowed');
    await assert.rejects(
      () => h.svc.applyRequesterDelay('r-p6', 15, OWNER, 'web'),
      /120 minutes|Administration/i,
    );
    assert.strictEqual(new Date(row.requesterDelayUntil).getTime(), nowMs + 120 * MIN, 'rejected tap did not write');
  });

  await test('Admin wait extension requires reason + audit, and clears the cap', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const row = assignmentRow({
      driverArrivedAt: at(-10),
      requesterDelayUntil: at(120),
      requesterDelayAskedAt: new Date(nowMs),
      requesterDelayMinutes: 120,
    });
    const h = telegramHarness(row);
    await assert.rejects(
      () => h.svc.extendRequesterWaitByAdmin('r-p6', 30, '  ', { userId: 'adm-1', username: 'admin' }),
      /reason is required/,
    );
    const res = await h.svc.extendRequesterWaitByAdmin('r-p6', 30, 'Traffic jam', { userId: 'adm-1', username: 'admin' });
    assert.strictEqual(res.until.getTime(), nowMs + 150 * MIN, 'extended beyond 120');
    const audit = h.audits.find((a) => a.action === 'CAR_REQUESTER_WAIT_ADMIN_EXTENDED');
    assert(audit && audit.newValue.reason === 'Traffic jam' && audit.username === 'admin', 'reason audited');
    // requester can still not stack past the cap on their own
    await assert.rejects(
      () => h.svc.applyRequesterDelay('r-p6', 15, OWNER, 'web'),
      /120 minutes|Administration/i,
    );
  });

  await test('post-change card: unchanged ETA edits card content, changed ETA sends a new card; ETA kept', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const eta = at(60);
    const row = assignmentRow({ estimatedReturnAt: eta, requesterEtaCardSentAt: null });
    const h = telegramHarness(row);
    assert.strictEqual(await h.svc.sendRequesterEtaCard(ASSIGN), true);
    assert.strictEqual(row.requesterCardMessageId, 555, 'message id persisted on the row');
    const sentBefore = h.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT).length;
    // simulate Change vehicle/driver and a RESTART (new service instance, empty memory):
    // ETA unchanged, new vehicle/driver on the row
    row.vehicle = { id: 'v-2', vehicleNo: 'YC-9999', brandModel: 'Ford', status: 'IN_USE' };
    row.driver = { id: 'd-2', name: 'U New Driver', telegramChatId: DRIVER_CHAT };
    const fresh = telegramHarness(row);
    assert.strictEqual(await fresh.svc.refreshRequesterAfterChange(ASSIGN, eta), true);
    assert.strictEqual(
      fresh.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT).length,
      0,
      'unchanged ETA does not send a duplicate card after restart',
    );
    const edit = fresh.calls.find((c) => c.method === 'editMessageText');
    assert(edit && String(edit.chat_id) === REQ_CHAT && edit.text.includes('YC-9999'), 'card content refreshed with new vehicle');
    // ETA changed → new card
    const later = at(90);
    row.estimatedReturnAt = later;
    assert.strictEqual(await fresh.svc.refreshRequesterAfterChange(ASSIGN, eta), true);
    const newCard = fresh.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT).pop();
    assert(newCard && newCard.text.includes('YC-9999'), 'new card sent when ETA changed');
  });

  await test('cap rejection sends Admin Telegram card; tap + reason text extends and audits', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const row = assignmentRow({
      driverArrivedAt: at(-10),
      requesterDelayUntil: at(120),
      requesterDelayAskedAt: new Date(nowMs),
      requesterDelayMinutes: 120,
    });
    const h = telegramHarness(row, { adminIds: ['adm-1'] });
    await assert.rejects(
      () => h.svc.applyRequesterDelay('r-p6', 15, OWNER, 'web'),
      /120 minutes|Administration/i,
    );
    const adminCard = h.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === '7777');
    assert(adminCard, 'Admin Telegram card sent on cap rejection');
    const datas = adminCard.reply_markup.inline_keyboard.flat().map((b: Row) => b.callback_data);
    assert(datas.includes(`rwcap:30:${ASSIGN}`), 'approve button carries assignment + minutes');
    // Admin taps +30, then sends the mandatory reason as a normal text
    await dispatchUpdate(h.svc, {
      update_id: 98,
      callback_query: {
        id: 'cb-rwcap',
        data: `rwcap:30:${ASSIGN}`,
        from: { id: 7777 },
        message: { message_id: 900, chat: { id: 7777 } },
      },
    });
    const prompt = h.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === '7777').pop();
    assert(prompt && /reason/i.test(prompt.text), 'reason prompt sent');
    await dispatchUpdate(h.svc, {
      update_id: 100,
      message: { message_id: 903, chat: { id: 7777 }, from: { id: 7777 }, text: 'Traffic jam' },
    });
    const audit = h.audits.find((a) => a.action === 'CAR_REQUESTER_WAIT_ADMIN_EXTENDED');
    assert(audit && audit.newValue.reason === 'Traffic jam' && audit.username === 'admin', 'reason audited');
    assert.strictEqual(new Date(row.requesterDelayUntil).getTime(), nowMs + 150 * MIN, 'wait extended by 30');
  });

  await test('regression: Admin wait-cap callback resolves assignment id to request id (no ID mismatch)', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const row = assignmentRow({
      driverArrivedAt: at(-10),
      requesterDelayUntil: at(120),
      requesterDelayAskedAt: new Date(nowMs),
      requesterDelayMinutes: 120,
    });
    assert.notStrictEqual(ASSIGN, row.requestId, 'fixture keeps assignment id and request document id distinct');
    const h = telegramHarness(row, { adminIds: ['adm-1'] });
    await assert.rejects(
      () => h.svc.applyRequesterDelay('r-p6', 15, OWNER, 'web'),
      /120 minutes|Administration/i,
    );
    const adminCard = h.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === '7777');
    const datas = adminCard.reply_markup.inline_keyboard.flat().map((b: Row) => b.callback_data);
    assert(datas.includes(`rwcap:30:${ASSIGN}`), 'callback data carries assignment id');
    h.findUniqueWheres.length = 0; // inspect only the callback lookup + reason extension
    await dispatchUpdate(h.svc, {
      update_id: 101,
      callback_query: {
        id: 'cb-rwcap-regression',
        data: `rwcap:30:${ASSIGN}`,
        from: { id: 7777 },
        message: { message_id: 900, chat: { id: 7777 } },
      },
    });
    assert(
      h.findUniqueWheres.some((w) => w.id === ASSIGN && !w.requestId),
      'callback lookup reads the assignment by id (assignment id is a real assignment id)',
    );
    h.findUniqueWheres.length = 0;
    await dispatchUpdate(h.svc, {
      update_id: 102,
      message: { message_id: 904, chat: { id: 7777 }, from: { id: 7777 }, text: 'Collision on road' },
    });
    assert(
      h.findUniqueWheres.some((w) => w.requestId === 'r-p6' && !w.id),
      'reason extension resolves the request document id (r-p6), not the assignment id',
    );
    assert(
      !h.findUniqueWheres.some((w) => w.requestId === ASSIGN),
      'assignment id is never passed as requestId (mock does not hide the ID mismatch)',
    );
    const audit = h.audits.find((a) => a.action === 'CAR_REQUESTER_WAIT_ADMIN_EXTENDED');
    assert(audit && audit.newValue.reason === 'Collision on road', 'extension succeeded and audited with the reason');
    assert.strictEqual(new Date(row.requesterDelayUntil).getTime(), nowMs + 150 * MIN, 'wait extended by 30');
  });

  await test('CarPanel has the Administration wait extension control wired to the endpoint', async () => {
    const fs = require('fs');
    const path = require('path');
    const candidates = [
      process.env.CAR_PANEL_PATH,
      path.join(__dirname, '../../frontend/src/components/CarPanel.tsx'),
      '/fe/src/components/CarPanel.tsx',
    ].filter(Boolean) as string[];
    let src = '';
    for (const c of candidates) { try { src = fs.readFileSync(c, 'utf8'); break; } catch { /* next */ } }
    assert(src, 'CarPanel.tsx found');
    assert(src.includes('requester-wait/extend'), 'endpoint wired');
    assert(src.includes('Extend wait'), 'Admin button present');
    assert(src.includes('Reason (required)'), 'reason input present');
    assert(src.includes('canExtendRequesterWait'), 'visible only to cars.assign');
  });

  await test('extend clash: requester tap blocked, admin confirm with reason succeeds + audit; reason required', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const row = assignmentRow({ carRequest: { ...assignmentRow().carRequest, endDate: at(30) } });
    const h = telegramHarness(row, { conflicts: [{ requestId: 'other', request: { docNumber: 'CAR-202612-9999' } }] });
    await assert.rejects(
      () => h.svc.applyRequesterEta('r-p6', { minutes: 60 }, OWNER, 'web'),
      /overlap the next trip/i,
    );
    assert(h.notes.some((n) => n.type === 'CAR_ETA_SET' && String(n.body).includes('CAR-202612-9999')), 'Admin notified of clash');
    await assert.rejects(
      () => h.svc.applyRequesterEta('r-p6', { minutes: 60 }, { userId: 'adm-1', username: 'admin' }, 'web', { adminConfirm: true, reason: '' }),
      /reason is required/,
    );
    const res = await h.svc.applyRequesterEta(
      'r-p6',
      { minutes: 60 },
      { userId: 'adm-1', username: 'admin' },
      'web',
      { adminConfirm: true, reason: 'Next trip shifted' },
    );
    assert(res.estimatedReturnAt.getTime() > at(30).getTime(), 'Admin-confirmed ETA written');
    const audit = h.audits.find((a) => a.action === 'CAR_REQUESTER_ETA_SET');
    assert(audit && audit.newValue.adminConfirmedClash === 'CAR-202612-9999', 'confirmed clash audited');
    assert.strictEqual(audit.newValue.reason, 'Next trip shifted');
  });

  await test('extend shifts T-30/requester-overdue cadence to the new ETA (idempotent)', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const oldEta = at(20);
    const row = assignmentRow({
      trip: { status: 'STARTED' },
      carRequest: { ...assignmentRow().carRequest, endDate: oldEta },
    });
    const h = reminderHarness([row]);
    await h.svc.requesterT30Nudge();
    const t30 = () => h.cards.filter((c) => c.kind === 't30').length;
    assert.strictEqual(t30(), 1, 'old ETA got T-30');
    // extend by 60 min via the real Telegram path on the same row
    const tg = telegramHarness(row);
    await tg.svc.applyRequesterEta('r-p6', { minutes: 60 }, OWNER, 'web');
    // reminder harness shares the row object; its endDate isn't updated by applyRequesterEta
    // (only estimatedReturnAt is written), which is exactly how effective-end sees it.
    await h.svc.requesterT30Nudge();
    assert.strictEqual(t30(), 1, 'new ETA is >30m away, no early T-30');
    setClock(nowMs + 50 * MIN);
    await h.svc.requesterT30Nudge();
    assert.strictEqual(t30(), 2, 'new ETA earns a fresh T-30 card');
    await h.svc.requesterT30Nudge();
    assert.strictEqual(t30(), 2, 'new T-30 is idempotent');
  });

  await test('shared group reminders use the group max planned end (T-30 / T-15 not fired by earlier member end)', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const base = assignmentRow();
    const groupEndA = at(10);
    const groupEndB = at(40);
    const a = assignmentRow({
      id: 'a-sh-A', requestId: 'r-sh-A',
      carRequest: { ...base.carRequest, endDate: groupEndA, sharedTripId: 'grp-rem-1' },
      request: { ...base.request, id: 'r-sh-A', docNumber: 'CAR-202612-9101', requesterId: 'rq-A', requester: { fullName: 'A', telegramChatId: '9101' } },
    });
    const b = assignmentRow({
      id: 'a-sh-B', requestId: 'r-sh-B',
      carRequest: { ...base.carRequest, endDate: groupEndB, sharedTripId: 'grp-rem-1' },
      request: { ...base.request, id: 'r-sh-B', docNumber: 'CAR-202612-9102', requesterId: 'rq-B', requester: { fullName: 'B', telegramChatId: '9102' } },
    });
    const h = reminderHarness([a, b]);
    await h.svc.requesterT30Nudge();
    assert.strictEqual(h.cards.filter((c) => c.kind === 't30').length, 0, 'no T-30 while group max end is still >30m away');
    await h.svc.endingSoonNudge();
    assert.strictEqual(h.driverMsgs.filter((m) => m.type === 'ENDING_SOON').length, 0, 'no T-15 while group max end is still >15m away');
    setClock(nowMs + 25 * MIN);
    await h.svc.requesterT30Nudge();
    assert.ok(h.cards.filter((c) => c.kind === 't30').length >= 1, 'T-30 fires at the group max end');
    await h.svc.endingSoonNudge();
    assert.ok(h.driverMsgs.some((m) => m.type === 'ENDING_SOON'), 'T-15 fires at the group max end');
  });

  await test('shared group overdue uses group max planned end, not the earlier member end', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const base = assignmentRow();
    const groupEnd = at(10);
    const a = assignmentRow({
      id: 'a-ov-A', requestId: 'r-ov-A',
      carRequest: { ...base.carRequest, endDate: at(-10), sharedTripId: 'grp-ov-1' },
      request: { ...base.request, id: 'r-ov-A', docNumber: 'CAR-202612-9201', requesterId: 'rq-A', requester: { fullName: 'A', telegramChatId: '9201' } },
    });
    const b = assignmentRow({
      id: 'a-ov-B', requestId: 'r-ov-B',
      carRequest: { ...base.carRequest, endDate: groupEnd, sharedTripId: 'grp-ov-1' },
      request: { ...base.request, id: 'r-ov-B', docNumber: 'CAR-202612-9202', requesterId: 'rq-B', requester: { fullName: 'B', telegramChatId: '9202' } },
    });
    const h = reminderHarness([a, b]);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(h.cards.filter((c) => c.kind === 'overdue').length, 0, 'early member row is not overdue before group max end');
    assert.strictEqual(h.driverMsgs.filter((m) => m.type === 'OVERDUE').length, 0, 'no early driver overdue nudge');
    setClock(nowMs + 25 * MIN);
    await h.svc.escalateOverdueRunning();
    const cards = h.cards.filter((c) => c.kind === 'overdue');
    assert.ok(cards.length >= 1, 'requester overdue starts at group max end + 15');
    assert.strictEqual(new Date(cards[0].eta).getTime(), groupEnd.getTime(), 'overdue ETA is the group max planned end');
  });

  await test('shared group overdue honors the shared ETA (later partner ETA holds the whole group)', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const base = assignmentRow();
    const sharedEta = at(40);
    const a = assignmentRow({
      id: 'a-eta-A', requestId: 'r-eta-A', estimatedReturnAt: null,
      carRequest: { ...base.carRequest, endDate: at(-10), sharedTripId: 'grp-eta-1' },
      request: { ...base.request, id: 'r-eta-A', docNumber: 'CAR-202612-9301', requesterId: 'rq-A', requester: { fullName: 'A', telegramChatId: '9301' } },
    });
    const b = assignmentRow({
      id: 'a-eta-B', requestId: 'r-eta-B', estimatedReturnAt: sharedEta,
      carRequest: { ...base.carRequest, endDate: at(-10), sharedTripId: 'grp-eta-1' },
      request: { ...base.request, id: 'r-eta-B', docNumber: 'CAR-202612-9302', requesterId: 'rq-B', requester: { fullName: 'B', telegramChatId: '9302' } },
    });
    const h = reminderHarness([a, b]);
    setClock(nowMs + 25 * MIN);
    await h.svc.escalateOverdueRunning();
    assert.strictEqual(h.cards.filter((c) => c.kind === 'overdue').length, 0, 'position with null own ETA waits for the shared ETA');
    setClock(nowMs + 30 * MIN);
    await h.svc.escalateOverdueRunning();
    const cards = h.cards.filter((c) => c.kind === 'overdue');
    assert.ok(cards.length >= 1, 'requester overdue starts after shared ETA + 15');
    assert.strictEqual(new Date(cards[0].eta).getTime(), sharedEta.getTime(), 'overdue ETA uses the shared ETA');
  });

  await test('unstarted assigned trip gets no ending-soon or requester T-30 reminder', async () => {
    setClock(RealDate.parse('2026-12-27T03:00:00Z'));
    const base = assignmentRow();
    const unstarted = assignmentRow({
      id: 'a-unstarted', requestId: 'r-unstarted',
      trip: { status: 'NOT_STARTED' },
      startOdoKm: null, startOdoAt: null, driverArrivedAt: null, pendingOdoStage: null, endOdoKm: null, endOdoAt: null,
      carRequest: { ...base.carRequest, startDate: at(15), endDate: at(20) },
      request: { ...base.request, id: 'r-unstarted', docNumber: 'CAR-202612-9200', status: 'IN_PROGRESS' },
    });
    const h = reminderHarness([unstarted]);
    await h.svc.endingSoonNudge();
    await h.svc.requesterT30Nudge();
    assert.strictEqual(h.driverMsgs.length, 0, 'no ending-soon driver nudge before the trip starts');
    assert.strictEqual(h.cards.filter((c) => c.kind === 't30').length, 0, 'no requester T-30 card before the trip starts');
    assert.strictEqual(h.notifications.length, 0, 'no reminder bell before the trip starts');
  });

  (global as any).Date = RealDate;
  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
