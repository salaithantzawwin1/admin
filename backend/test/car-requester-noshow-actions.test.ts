/**
 * Requester delay / no-show follow-up (CAR-202612-0169 / CAR-202612-0170):
 *  - driver delay notice is tracked and auto-cleaned when the requester arrives;
 *  - Web Car Panel can Wait +15, record Requester arrived, or End trip before Depart;
 *  - Acknowledgements / Trip progress show the driver's Depart stamp.
 *
 * Mock Prisma + stubbed bot API for TelegramService; hand-built CarsService for
 * the no-show cancel transaction. Source pins cover the Car Panel and wiring.
 */
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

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

process.env.UPLOAD_PATH = os.tmpdir() + '/ams-requester-noshow-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');
const { CarsService } = require('../src/cars/cars.service');
const { getRequesterNoShowInfo } = require('../src/cars/requester-noshow.util');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const { fillTemplate } = require('../src/settings/odo-reject-templates');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, withTelegramConfig } = require('./telegram-harness');

const DRIVER_CHAT = '4242';
const REQ_CHAT = '9191';
const ASSIGN = 'a-noshow';
const REQ_ID = 'r-noshow';

type Row = Record<string, any>;

function assignmentRow(over: Row = {}): Row {
  const base: Row = {
    id: ASSIGN,
    requestId: REQ_ID,
    driverId: 'd-1',
    vehicleId: 'v-1',
    assignedById: 'u-1',
    telegramMessageId: '777',
    assignedAt: new Date('2026-12-25T08:00:00Z'),
    releasedAt: null,
    driverNotedAt: new Date('2026-12-25T08:05:00Z'),
    driverArrivedAt: new Date('2026-12-25T08:10:00Z'),
    departedAt: null,
    driverBackAtOfficeAt: null,
    requesterDelayUntil: null,
    requesterDelayMinutes: null,
    requesterDelayAskedAt: null,
    requesterArrivedAt: null,
    estimatedReturnAt: null,
    startOdoKm: 1000,
    endOdoKm: null,
    driver: { id: 'd-1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT },
    vehicle: { id: 'v-1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace', status: 'IN_USE' },
    carRequest: {
      destination: 'Head Office',
      pickupLocation: 'Chan Yin',
      startDate: new Date('2026-12-25T08:30:00Z'),
      endDate: new Date('2026-12-25T10:30:00Z'),
      timeSlot: 'CUSTOM_HOURS',
      purpose: 'Meeting',
      specialRequest: null,
      sharedTripId: null,
      passengers: 2,
    },
    request: {
      id: REQ_ID,
      docNumber: 'CAR-202612-0170',
      status: 'IN_PROGRESS',
      requesterId: 'rq-1',
      requester: { fullName: 'Finance1', telegramChatId: REQ_CHAT, employee: { phone: '09-123' } },
    },
  };
  return { ...base, ...over };
}

function build(row: Row = assignmentRow(), opts: {
  notices?: Row[];
  noShowFlag?: Row | null;
  arrivedAudit?: Row | null;
  noShowChannel?: string | null;
  departedAt?: Row | null;
} = {}) {
  const calls: Row[] = [];
  const audits: Row[] = [];
  const notes: Row[] = [];
  const events: Row[] = [];
  const updates: Row[] = [];
  const cleanupCalls: Row[] = [];
  const notices: Row[] = opts.notices ? opts.notices.map((n) => ({ ...n })) : [];
  let nextNoticeId = 1;
  const dbNotice = {
    upsert: async ({ where, update, create }: Row) => {
      const key = where?.chatId_messageId_role ?? {};
      let existing = notices.find((n) =>
        n.chatId === key.chatId && n.messageId === key.messageId && n.role === key.role,
      );
      if (existing) {
        Object.assign(existing, update);
        return existing;
      }
      existing = { id: `dm-${nextNoticeId++}`, createdAt: new Date(), ...create };
      notices.push(existing);
      return existing;
    },
    findMany: async ({ where }: Row) => notices.filter((n) => {
      if (where.assignmentId && n.assignmentId !== where.assignmentId) return false;
      if (where.role && n.role !== where.role) return false;
      if (where.cleanupStatus === null && n.cleanupStatus != null) return false;
      return true;
    }),
    update: async ({ where, data }: Row) => {
      const found = notices.find((n) => n.id === where.id);
      if (found) Object.assign(found, data);
      return found;
    },
  };
  const prisma: any = {
    carAssignment: {
      findUnique: async () => row,
      findFirst: async () => row,
      update: async (args: Row) => {
        updates.push(args);
        Object.assign(row, args.data ?? {});
        return row;
      },
    },
    carDriverMessage: dbNotice,
    user: { findUnique: async () => ({ telegramChatId: null }) },
    notification: {
      create: async (args: Row) => { notes.push(args?.data); return args?.data; },
      createMany: async (args: Row) => { notes.push(...(args?.data ?? [])); return { count: (args?.data ?? []).length }; },
    },
    auditLog: {
      findFirst: async ({ where }: Row) => {
        if (where?.action === 'CAR_NO_SHOW_FLAGGED') return opts.noShowFlag ?? null;
        if (where?.action === 'CAR_REQUESTER_ARRIVED') return opts.arrivedAudit ?? null;
        if (where?.action === 'CAR_NO_SHOW_WAIT_EXTENDED') return null;
        return null;
      },
      create: async (args: Row) => args?.data,
    },
    systemSetting: { findMany: async () => [], findUnique: async () => null },
  };
  withTelegramConfig(prisma);
  const permissions = { usersWithPermissions: async () => ['adm-1'] };
  const svc: any = new TelegramService(
    prisma,
    { log: async (e: Row) => audits.push(e) } as any,
    permissions as any,
    { publish: (name: string, payload: Row) => events.push({ name, payload }) } as any,
  );
  bindTelegramApi(svc, calls, {
    respond: (method: string) => (method === 'sendMessage' ? { message_id: 700 } : true),
  });
  svc.cleanupDriverChatMessages = async (chatId: string, items: Row[]) => {
    cleanupCalls.push({ chatId, items });
    return items.map((it) => ({
      chatId,
      messageId: it.messageId,
      kind: it.kind,
      status: 'DELETED',
      retryable: false,
    }));
  };
  return { svc, calls, audits, notes, events, updates, cleanupCalls, notices, row, prisma };
}

const tap = (svc: any, data: string, from: string, messageId = 900) =>
  dispatchUpdate(svc, callbackUpdate(from, data, `cb-${data}`, messageId));

(async () => {
  console.log('car-requester-noshow-actions');

  await test('delay notice is tracked and auto-cleaned when the requester arrives', async () => {
    const h = build();
    await tap(h.svc, `rlate:15:${ASSIGN}`, REQ_CHAT);
    assert.strictEqual(h.notices.length, 1, 'delay notice tracked');
    assert.strictEqual(h.notices[0].role, 'DELAY_NOTICE');
    assert.strictEqual(h.notices[0].state, 'DELAY');
    assert.strictEqual(h.notices[0].messageId, 700);
    assert.strictEqual(h.notices[0].cleanupStatus, null);

    await tap(h.svc, `reqin:${ASSIGN}`, DRIVER_CHAT);
    assert.strictEqual(h.cleanupCalls.length, 1, 'arrival cleans the driver notice');
    assert.strictEqual(h.cleanupCalls[0].chatId, DRIVER_CHAT);
    assert.deepStrictEqual(h.cleanupCalls[0].items.map((i: Row) => i.messageId), [700]);
    assert.strictEqual(h.notices[0].cleanupStatus, 'DELETED');
    assert(h.notices[0].deletedAt instanceof Date, 'deletedAt recorded');
    assert(h.row.requesterArrivedAt instanceof Date, 'requester arrival stamped');
    const audit = h.audits.find((a) => a.action === 'CAR_REQUESTER_ARRIVED');
    assert(audit, 'arrival audited');
    assert.strictEqual(audit.username, 'driver-telegram');
    assert.strictEqual(audit.newValue.source, 'telegram-driver');
    assert(h.notes.some((n) => n.type === 'CAR_REQUESTER_ARRIVED' && n.userId === 'adm-1'), 'admin bell rings');
  });

  await test('no-show report history survives arrival/close; active only while open', async () => {
    const flagAt = new Date('2026-12-25T15:41:45.846Z');
    const arrivedAt = new Date('2026-12-25T15:47:32.902Z');
    const dbWith = (resolved: Row | null) => ({
      auditLog: {
        findFirst: async ({ where }: Row) => {
          if (where?.action === 'CAR_NO_SHOW_FLAGGED') return { createdAt: flagAt, newValue: { assignmentId: ASSIGN } };
          if (where?.action && typeof where.action === 'object') return resolved;
          return null;
        },
      },
    });
    const closed = await getRequesterNoShowInfo(
      dbWith({ createdAt: arrivedAt }),
      REQ_ID,
      { id: ASSIGN, requesterArrivedAt: arrivedAt, releasedAt: null, driverBackAtOfficeAt: null },
      'COMPLETED',
    );
    assert(closed, 'history is returned after the trip closes');
    assert.strictEqual(closed.active, false, 'closed history is not actionable');
    assert.strictEqual(closed.flaggedAt.toISOString(), flagAt.toISOString());
    const open = await getRequesterNoShowInfo(
      dbWith(null),
      REQ_ID,
      { id: ASSIGN, requesterArrivedAt: null, releasedAt: null, driverBackAtOfficeAt: null },
      'IN_PROGRESS',
    );
    assert.strictEqual(open?.active, true, 'unresolved live no-show is actionable');
  });

  await test('Car Panel Wait +15 extends the wait, cleans old notice, tells driver and audits', async () => {
    const promised = new Date(Date.now() + 10 * 60_000);
    const row = assignmentRow({
      requesterDelayUntil: promised,
      requesterDelayMinutes: 15,
      requesterDelayAskedAt: new Date(Date.now() - 5 * 60_000),
    });
    const flagAt = new Date(Date.now() - 60_000);
    const h = build(row, {
      notices: [{
        id: 'dm-old', assignmentId: ASSIGN, role: 'DELAY_NOTICE', kind: 'BOT',
        chatId: DRIVER_CHAT, messageId: 555, state: 'DELAY', cleanupStatus: null,
      }],
      noShowFlag: { createdAt: flagAt, newValue: { assignmentId: ASSIGN } },
    });
    const result = await h.svc.applyRequesterNoShowWait(REQ_ID, { userId: 'admin-1', username: 'admin1' });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.minutes, 15);
    assert.strictEqual(result.until.getTime(), promised.getTime() + 15 * 60_000, 'stacks on pending wait');
    const upd = h.updates.find((u) => u.where?.id === ASSIGN);
    assert(upd, 'wait persisted');
    assert.strictEqual(new Date(upd.data.requesterDelayUntil).getTime(), promised.getTime() + 15 * 60_000);
    assert.strictEqual(h.notices.find((n) => n.id === 'dm-old').cleanupStatus, 'DELETED', 'old no-show notice cleaned');
    const waitNotice = h.notices.find((n) => n.messageId === 700);
    assert(waitNotice, 'new wait notice tracked');
    assert.strictEqual(waitNotice.state, 'WAIT');
    const sent = h.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert(sent, 'driver told');
    assert(sent.text.includes('Administration'), 'Administration wording');
    assert(sent.text.includes('15'), '15 minutes shown');
    assert(sent.text.includes('CAR-202612-0170'), 'trip doc shown');
    assert.strictEqual(sent.reply_markup.inline_keyboard[0][0].callback_data, `reqin:${ASSIGN}`);
    const audit = h.audits.find((a) => a.action === 'CAR_NO_SHOW_WAIT_EXTENDED');
    assert(audit, 'wait audit');
    assert.strictEqual(audit.username, 'admin1');
    assert.strictEqual(audit.newValue.source, 'web-admin');
    assert.strictEqual(audit.newValue.minutes, 15);
    assert(h.events.some((e) => e.name === 'assignment.updated'), 'SSE pushed');
  });

  await test('Car Panel Requester arrived uses the shared stamp, cleans notice and audits web-admin', async () => {
    const row = assignmentRow({
      requesterDelayUntil: new Date(Date.now() + 10 * 60_000),
      requesterDelayMinutes: 15,
    });
    const h = build(row, {
      notices: [{
        id: 'dm-old', assignmentId: ASSIGN, role: 'DELAY_NOTICE', kind: 'BOT',
        chatId: DRIVER_CHAT, messageId: 555, state: 'WAIT', cleanupStatus: null,
      }],
    });
    const result = await h.svc.applyRequesterArrivedByAdmin(REQ_ID, { userId: 'admin-1', username: 'admin1' });
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.alreadyRecorded, false);
    assert(h.row.requesterArrivedAt instanceof Date, 'arrival persisted');
    assert.strictEqual(h.notices[0].cleanupStatus, 'DELETED', 'driver notice cleaned');
    assert(h.cleanupCalls.some((c) => c.chatId === DRIVER_CHAT), 'cleanup called');
    const audit = h.audits.find((a) => a.action === 'CAR_REQUESTER_ARRIVED');
    assert(audit, 'arrival audit');
    assert.strictEqual(audit.username, 'admin1');
    assert.strictEqual(audit.newValue.source, 'web-admin');
    assert.strictEqual(audit.newValue.actorId, 'admin-1');
    const edit = h.calls.find((c) => c.method === 'editMessageText' && c.message_id === 777);
    assert(edit, 'driver assignment card repainted');
    assert(h.notes.some((n) => n.type === 'CAR_REQUESTER_ARRIVED' && n.userId === 'adm-1'), 'admin bell');
    const again = await h.svc.applyRequesterArrivedByAdmin(REQ_ID, { userId: 'admin-1', username: 'admin1' });
    assert.strictEqual(again.alreadyRecorded, true, 'idempotent');
    assert.strictEqual(h.audits.filter((a) => a.action === 'CAR_REQUESTER_ARRIVED').length, 1, 'no duplicate audit');
  });

  await test('Car Panel End trip cancels before Depart, releases car/driver, audits CAR_NO_SHOW_CANCELLED', async () => {
    const carUpdates: Row[] = [];
    const tripUpdates: Row[] = [];
    const auditRows: Row[] = [];
    const notified: Row[] = [];
    const cleanup: string[] = [];
    const driverCancels: Row[] = [];
    const flagAt = new Date(Date.now() - 60_000);
    const mkPrisma = (flag: boolean) => {
      const request = () => ({
        id: REQ_ID, docNumber: 'CAR-202612-0170', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'rq-1',
        carRequest: {
          id: 'cr1', requestId: REQ_ID, vehicleId: 'v-1', driverId: 'd-1', sharedTripId: null,
          assignment: {
            id: ASSIGN, releasedAt: null, departedAt: null, driverBackAtOfficeAt: null,
            endOdoAt: null, endOdoKm: null, startOdoKm: 1000, startOdoAt: new Date(), driverArrivedAt: new Date(),
            trip: { status: 'STARTED' },
          },
        },
      });
      const tx = {
        carRequest: {
          count: async () => 0,
          update: async (a: Row) => { carUpdates.push(a); return {}; },
          findMany: async () => [],
        },
        vehicle: { update: async () => ({}) },
        driver: { update: async () => ({}) },
        carAssignment: { update: async () => ({}) },
        carTrip: { update: async (a: Row) => { tripUpdates.push(a); return {}; } },
        requestDocument: { update: async () => ({}) },
      };
      return {
        requestDocument: { findUnique: async () => request() },
        auditLog: {
          findFirst: async ({ where }: Row) => {
            if (where?.action === 'CAR_NO_SHOW_FLAGGED') {
              return flag ? { createdAt: flagAt, newValue: { assignmentId: ASSIGN } } : null;
            }
            return null;
          },
        },
        $transaction: async (fn: any) => fn(tx),
      } as any;
    };
    const svc: any = new CarsService(
      mkPrisma(true), {} as any, {} as any,
      { notify: async (n: Row) => { notified.push(n); return n; }, notifyMany: async () => ({}) } as any,
      { log: async (e: Row) => { auditRows.push(e); return e; } } as any,
      {
        notifyDriverOfCancellation: async (...args: Row[]) => { driverCancels.push(args); return true; },
        cleanupRequesterDelayNotices: async (id: string) => { cleanup.push(id); },
      } as any,
      {} as any,
      { publish: () => undefined } as any,
    );
    const res = await svc.endRequesterNoShow(REQ_ID, { userId: 'admin-1', username: 'admin1' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.action, 'END');
    assert(tripUpdates.some((u) => u.where?.assignmentId === ASSIGN && u.data?.status === 'CANCELLED'), 'trip mirror CANCELLED');
    assert(carUpdates.some((u) => u.where?.requestId === REQ_ID && u.data?.status === 'CANCELLED'), 'CarRequest CANCELLED');
    assert(carUpdates.some((u) => u.where?.requestId === REQ_ID && u.data?.vehicleId === null && u.data?.driverId === null), 'vehicle/driver links cleared');
    assert(notified.some((n) => n.type === 'CANCELLED' && n.userId === 'rq-1'), 'requester notified');
    assert.strictEqual(driverCancels.length, 1, 'driver cancellation notice sent');
    assert.strictEqual(driverCancels[0][3], 'administration');
    assert.deepStrictEqual(cleanup, [ASSIGN], 'delay/no-show notice cleaned');
    assert(auditRows.some((a) => a.action === 'CAR_ADMIN_CANCELLED'), 'admin cancel audit');
    const ns = auditRows.find((a) => a.action === 'CAR_NO_SHOW_CANCELLED');
    assert(ns, 'no-show cancel audit');
    assert.strictEqual(ns.username, 'admin1');
    assert.strictEqual(ns.newValue.assignmentId, ASSIGN);
    assert.strictEqual(ns.newValue.source, 'web-admin');

    const rejected: any = new CarsService(
      mkPrisma(false), {} as any, {} as any,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { log: async () => ({}) } as any,
      { notifyDriverOfCancellation: async () => true, cleanupRequesterDelayNotices: async () => undefined } as any,
      {} as any,
      { publish: () => undefined } as any,
    );
    await assert.rejects(
      () => rejected.endRequesterNoShow(REQ_ID, { userId: 'admin-1', username: 'admin1' }),
      /No requester no-show is open/,
      'end without an open no-show is refused',
    );
  });

  await test('frontend/backend wiring: Depart acknowledgement, no-show actions, templates and DTO', async () => {
    const srcDir = path.join(__dirname, '..', 'src');
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const panel = fs.readFileSync(path.join(feSrc, 'components', 'CarPanel.tsx'), 'utf8');
    assert.ok(panel.includes('label="Driver Depart"'), 'Acknowledgements has Driver Depart');
    assert.ok(panel.includes('departedAt?: string | null;'), 'assignment type carries departedAt');
    assert.ok(panel.includes('requesterNoShow?: { flaggedAt: string; waitExtendedAt?: string | null; active: boolean } | null;'), 'requesterNoShow state typed');
    assert.ok(panel.includes('Driver reported requester no-show'), 'no-show report shown in Acknowledgements');
    assert.ok(panel.includes('/cars/requests/${requestId}/no-show'), 'no-show action endpoint wired');
    assert.ok(panel.includes('/cars/requests/${requestId}/requester-arrived'), 'requester-arrived endpoint wired');
    assert.ok(panel.includes('Wait +15 min'), 'Wait action present');
    assert.ok(panel.includes('End trip'), 'End trip action present');
    assert.ok(panel.includes('Requester arrived'), 'Requester arrived action present');
    assert.ok(panel.includes("label: 'Depart'") || panel.includes("'Depart', a.departedAt"), 'Depart stage in progress/ack lane');

    const controller = fs.readFileSync(path.join(srcDir, 'cars', 'cars.controller.ts'), 'utf8');
    assert.ok(controller.includes("@Post('requests/:requestId/no-show')"), 'no-show endpoint');
    assert.ok(controller.includes("@Post('requests/:requestId/requester-arrived')"), 'requester-arrived endpoint');
    const carsSvc = fs.readFileSync(path.join(srcDir, 'cars', 'cars.service.ts'), 'utf8');
    assert.ok(carsSvc.includes('endRequesterNoShow'), 'service end method');
    assert.ok(carsSvc.includes('getRequesterNoShowInfo') && carsSvc.includes('active: noShow.active'), 'service returns no-show history + active state');
    assert.ok(carsSvc.includes('allowBeforeDeparture'), 'pre-depart cancel allowed only via no-show');
    assert.ok(carsSvc.includes("action: 'CAR_NO_SHOW_CANCELLED'"), 'no-show cancel audit');
    const tg = fs.readFileSync(path.join(srcDir, 'telegram', 'telegram.service.ts'), 'utf8');
    assert.ok(tg.includes("role: 'DELAY_NOTICE'"), 'delay notice tracked');
    assert.ok(tg.includes('cleanupRequesterNotices'), 'notice cleanup wired');
    assert.ok(tg.includes("action: 'CAR_NO_SHOW_WAIT_EXTENDED'"), 'wait extend audit');
    assert.ok(tg.includes('getRequesterNoShowInfo'), 'Telegram wait action uses the shared no-show state');
    const dto = fs.readFileSync(path.join(srcDir, 'settings', 'settings.controller.ts'), 'utf8');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    for (const key of ['noShowWaitDriverTitle', 'noShowWaitDriverBody']) {
      assert.strictEqual(typeof (DEFAULT_DRIVER_TEMPLATES as any)[key], 'string', 'default exists: ' + key);
      assert.ok((DEFAULT_DRIVER_TEMPLATES as any)[key].trim().length > 0, 'default not blank: ' + key);
      assert.ok(dto.includes(key + '?:'), 'DTO exposes ' + key);
      assert.ok(settings.includes("'" + key + "'") || settings.includes('"' + key + '"'), 'Settings editor exposes ' + key);
    }
    const waitTitle = fillTemplate(DEFAULT_DRIVER_TEMPLATES.noShowWaitDriverTitle, { doc: 'CAR-202612-0170' });
    assert(waitTitle.includes('Administration') && waitTitle.includes('CAR-202612-0170'), 'wait title wording');
    const waitBody = fillTemplate(DEFAULT_DRIVER_TEMPLATES.noShowWaitDriverBody, { minutes: 15, until: '16:00' });
    assert(waitBody.includes('15') && waitBody.includes('16:00'), 'wait body fills minutes/until');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
