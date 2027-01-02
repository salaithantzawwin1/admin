/**
 * Phase 3A–3D — Depart + ETA move, Ready/Back auto-accept, runtime next-trip guard.
 *
 * Run:  cd backend && CLAMAV_ENABLED=false node -r ts-node/register/transpile-only test/telegram-odo-auto-accept.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-odo-auto-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';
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

const { TelegramService } = require('../src/telegram/telegram.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, messageUpdate, photoUpdate, withTelegramConfig } = require('./telegram-harness');

const CHAT = '4242';
const RQ_CHAT = '999';
const DRIVER = 'd-1';
const now = Date.now();
const HOUR = 3600_000;

function project(value: any, select: any): any {
  if (value == null || !select || select === true) return value;
  const out: any = {};
  for (const key of Object.keys(select)) {
    const rule = select[key];
    if (!rule) continue;
    if (rule === true) out[key] = value[key];
    else if (rule && typeof rule === 'object' && rule.select) out[key] = project(value[key], rule.select);
    else out[key] = value[key];
  }
  return out;
}

function makeRow(id: string, over: any = {}) {
  const requestId = over.requestId ?? 'req-' + id;
  const base: any = {
    id,
    requestId,
    vehicleId: 'v-1',
    driverId: DRIVER,
    assignedById: 'u-admin',
    assignedAt: new Date(now - 2 * HOUR),
    telegramMessageId: null,
    releasedAt: null,
    driverNotedAt: new Date(now - 2 * HOUR),
    driverArrivedAt: null,
    departedAt: null,
    driverBackAtOfficeAt: null,
    startOdoKm: null,
    startOdoAt: null,
    endOdoKm: null,
    endOdoAt: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    requesterReadyAt: null,
    requesterEtaCardSentAt: null,
    driver: { id: DRIVER, name: 'U Kyaw', telegramChatId: CHAT },
    vehicle: { id: 'v-1', vehicleNo: 'YGN-1234', brandModel: 'Toyota Hiace' },
    request: {
      id: requestId,
      docNumber: over.docNumber ?? 'CAR-202612-01' + id.slice(-2),
      status: over.status ?? 'APPROVED',
      requesterId: 'rq-1',
      requester: { fullName: 'Requester', telegramChatId: over.requesterChat ?? null, employee: { phone: '09' } },
      carRequest: {
        pickupLocation: 'Office',
        destination: 'Site',
        startDate: new Date(now - HOUR),
        endDate: over.endDate ?? new Date(now + 2 * HOUR),
        sharedTripId: over.sharedTripId ?? null,
        passengers: 2,
        specialRequest: null,
      },
    },
  };
  base.carRequest = base.request.carRequest;
  return base;
}

function world(rows: any[], opts: { requesterChat?: string; stubGate?: boolean } = {}) {
  if (opts.requesterChat) rows.forEach((r) => { r.request.requester.telegramChatId = opts.requesterChat; });
  const store: Record<string, any> = {};
  for (const r of rows) store[r.id] = r;
  const calls: any[] = [];
  const audits: any[] = [];
  const captures: any[] = [];
  const gateCalls: any[] = [];
  const stamps: any[] = [];
  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
    requestDocument: { findUnique: async () => ({ status: 'IN_PROGRESS' }), update: async () => ({}) },
    driver: {
      findFirst: async (args: any) => (args?.where?.telegramChatId === CHAT ? { id: DRIVER } : null),
      findUnique: async () => ({ name: 'U Kyaw', telegramChatId: CHAT }),
      update: async () => ({}),
    },
    vehicle: { update: async () => ({}) },
    user: { findUnique: async () => null, findFirst: async () => null },
    notification: { create: async () => ({}), createMany: async () => ({ count: 0 }) },
    telegramInboundMessage: { findFirst: async () => null },
    carDriverMessage: { findFirst: async () => null, findMany: async () => [], update: async () => ({}), updateMany: async () => ({ count: 0 }), create: async (a: any) => ({ id: 'cm-' + calls.length, ...a.data }) },
    auditLog: { findFirst: async () => null, create: async () => ({}) },
    carAssignment: {
      findUnique: async (args: any) => {
        const row = store[args?.where?.id] ?? null;
        if (!row) return null;
        const out: any = { ...row };
        if (args?.select) return project(row, args.select);
        if (args?.include) {
          for (const k of Object.keys(args.include)) {
            if (k === 'carRequest' || k === 'request') out[k] = project(row[k], args.include[k]?.select);
            else out[k] = row[k];
          }
        }
        return out;
      },
      findFirst: async (args: any) => {
        if (!args?.where?.pendingOdoStage) return null;
        const since = args?.where?.pendingOdoAt?.gte;
        const armed = Object.values(store)
          .filter((r: any) => r.driver?.telegramChatId === CHAT && r.pendingOdoStage && (!since || r.pendingOdoAt >= since))
          .sort((a: any, b: any) => b.pendingOdoAt - a.pendingOdoAt);
        return armed[0] ? project(armed[0], args.select) : null;
      },
      findMany: async (args: any) => {
        const w = args?.where ?? {};
        let list = Object.values(store);
        if (args?.where?.OR) {
          // resumeOdometerCapture(): today's tap-based trips
          const since = w.OR[0]?.driverBackAtOfficeAt?.gte;
          return list
            .filter((r: any) => r.driverId === w.driverId && ((r.driverBackAtOfficeAt && r.driverBackAtOfficeAt >= since) || (r.driverArrivedAt && r.driverArrivedAt >= since)))
            .sort((a: any, b: any) => b.assignedAt - a.assignedAt)
            .map((r: any) => project(r, args.select));
        }
        if (w.driverId) list = list.filter((r: any) => r.driverId === w.driverId);
        if (w.releasedAt === null) list = list.filter((r: any) => r.releasedAt == null);
        if (w.driverBackAtOfficeAt === null) list = list.filter((r: any) => r.driverBackAtOfficeAt == null);
        const st = w.request?.status?.in;
        if (Array.isArray(st)) list = list.filter((r: any) => st.includes(r.request?.status));
        const notId = w.request?.id?.not;
        if (notId) list = list.filter((r: any) => r.requestId !== notId && r.request?.id !== notId);
        list.sort((a: any, b: any) => new Date(b.assignedAt).getTime() - new Date(a.assignedAt).getTime());
        if (args?.take) list = list.slice(0, args.take);
        return list.map((r: any) => project(r, args.select));
      },
      update: async (args: any) => {
        const row = store[args.where.id];
        if (row) Object.assign(row, args.data);
        const patch = args.data ?? {};
        if (patch.driverArrivedAt || patch.driverBackAtOfficeAt || patch.driverNotedAt || patch.departedAt) {
          stamps.push({ id: args.where.id, patch, action: patch.driverBackAtOfficeAt ? 'returned' : patch.driverArrivedAt ? 'arrived' : patch.departedAt ? 'depart' : 'noted' });
        }
        const out: any = row ? { ...row } : null;
        if (out && args?.include) {
          for (const k of Object.keys(args.include)) {
            if (k === 'carRequest' || k === 'request') out[k] = project(row[k], args.include[k]?.select);
          }
        }
        return out;
      },
    },
    $transaction: async (fn: any) => fn(prisma),
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(prisma, { log: async (a: any) => audits.push(a) } as any, { usersWithPermissions: async () => [] } as any, { publish: () => undefined } as any);
  svc.inbound = { capture: async () => ({ id: 'in-1', announcementId: null }), markHandled: async () => undefined };
  bindTelegramApi(svc, calls, { fileBytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]) });
  svc.odoRef = {
    capture: async (assignmentId: string, data: any) => {
      captures.push({ assignmentId, ...data });
      const r = store[assignmentId];
      if (r) {
        if (data.stage === 'READY') { r.startOdoKm = data.km; r.startOdoAt = new Date(); }
        else { r.endOdoKm = data.km; r.endOdoAt = new Date(); }
      }
      return {};
    },
  };
  if (opts.stubGate) {
    svc.finishKiloGate = async (assignmentId: string, stage: string) => {
      gateCalls.push({ assignmentId, stage });
      const r = store[assignmentId];
      if (r) {
        if (stage === 'READY') r.driverArrivedAt = new Date();
        else r.driverBackAtOfficeAt = new Date();
      }
      return true;
    };
  }
  const sent = () => calls.filter((c) => c.method === 'sendMessage');
  const texts = (chatId?: string) => sent().filter((c) => chatId == null || String(c.chat_id) === String(chatId)).map((c) => String(c.payload?.text ?? ''));
  const toasts = () => calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => String(c.payload?.text ?? ''));
  const etaCards = () => sent().filter((c) => JSON.stringify(c.payload?.reply_markup ?? {}).includes('reta:'));
  return { svc, rows: store, calls, audits, captures, gateCalls, stamps, texts, toasts, etaCards, sent, prisma };
}

async function main() {
  console.log('\n-- Phase 3A–3D: Depart, auto-accept, runtime guard --');

  await test('3A: Depart stamps departedAt + audit + sends ETA one time; Ready never sends ETA', async () => {
    const row = makeRow('a1');
    const w = world([row], { requesterChat: RQ_CHAT });
    // auto Ready first: no tap, photo + caption -> confirm -> odo:ok
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-a1', '45210', { message_id: 71 }));
    await flush();
    assert.strictEqual(w.captures.length, 0, 'nothing recorded before odo:ok');
    assert.ok(w.svc.pendingOdoState(CHAT), 'capture automatically armed');
    const card = w.sent().find((c) => JSON.stringify(c.payload?.reply_markup ?? {}).includes('odo:ok:a1'));
    assert.ok(card, 'confirm card shown');
    assert.match(String(card.payload.text), /Depart/, 'confirm card says next Depart');
    const a1Ok = card.payload.reply_markup.inline_keyboard.flat().find((b: any) => String(b.callback_data).startsWith('odo:ok:a1:')).callback_data;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, a1Ok, 'cb-ok', 71));
    await flush();
    assert.strictEqual(w.captures.length, 1, 'odo:ok records');
    assert.strictEqual(w.captures[0].km, 45210);
    assert.ok(row.driverArrivedAt instanceof Date, 'Ready stamped');
    assert.strictEqual(row.departedAt, null, 'Ready does not depart');
    assert.strictEqual(w.etaCards().length, 0, 'Ready does not send requester ETA card');

    row.telegramMessageId = '777';
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, 'depart:a1', 'cb-dep', 777));
    await flush();
    assert.ok(row.departedAt instanceof Date, 'Depart stamps departedAt');
    assert.ok(w.audits.some((a) => a.action === 'DRIVER_DEPARTED'), 'DRIVER_DEPARTED audit written');
    assert.strictEqual(w.etaCards().length, 1, 'Depart sends requester ETA card once');
    const firstDepart = row.departedAt.getTime();
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, 'depart:a1', 'cb-dep2', 777));
    await flush();
    assert.strictEqual(row.departedAt.getTime(), firstDepart, 'second Depart is a no-op');
    assert.strictEqual(w.etaCards().length, 1, 'ETA card is not sent twice');
    assert.strictEqual(w.texts(CHAT).some((t) => t.includes('odometer')), false, 'no reload prompt');
  });

  await test('3B: text first (bare number) auto-arms READY, photo then confirm, no tap', async () => {
    const row = makeRow('a2');
    const w = world([row], { stubGate: true });
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
    await flush();
    assert.ok(w.svc.pendingOdoState(CHAT), 'number auto-armed a capture');
    assert.strictEqual(w.captures.length, 0, 'number alone records nothing');
    assert.strictEqual(row.driverArrivedAt, null, 'number alone does not stamp');
    assert.ok(w.texts(CHAT).some((t) => /45,210/.test(t) && /ဓာတ်ပုံ/.test(t)), 'driver asked for the photo');
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-a2', undefined, { message_id: 73 }));
    await flush();
    const card = w.sent().find((c) => JSON.stringify(c.payload?.reply_markup ?? {}).includes('odo:ok:a2'));
    assert.ok(card, 'confirm card after photo');
    assert.strictEqual(w.captures.length, 0, 'no record before confirm');
    const a2Ok = card.payload.reply_markup.inline_keyboard.flat().find((b: any) => String(b.callback_data).startsWith('odo:ok:a2:')).callback_data;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, a2Ok, 'cb-a2', 73));
    await flush();
    assert.strictEqual(w.captures.length, 1);
    assert.strictEqual(w.captures[0].stage, 'READY');
    assert.strictEqual(w.captures[0].km, 45210);
    assert.deepStrictEqual(w.gateCalls, [{ assignmentId: 'a2', stage: 'READY' }]);
    assert.strictEqual(row.departedAt, null, 'auto Ready does not depart');
  });

  await test('3C: window-over BACK auto-accept needs depart; no confirm = no write', async () => {
    const row = makeRow('a3', {
      status: 'IN_PROGRESS',
      endDate: new Date(now - HOUR),
      requesterChat: null,
    });
    row.startOdoKm = 1000;
    row.startOdoAt = new Date(now - 3 * HOUR);
    row.driverArrivedAt = new Date(now - 3 * HOUR);
    row.departedAt = new Date(now - 2 * HOUR);
    const w = world([row], { stubGate: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-a3', '2000', { message_id: 74 }));
    await flush();
    assert.ok(w.svc.pendingOdoState(CHAT)?.stage === 'BACK', 'window-over starts a BACK candidate');
    assert.strictEqual(w.captures.length, 0, 'confirm required');
    const card = w.sent().find((c) => JSON.stringify(c.payload?.reply_markup ?? {}).includes('odo:ok:a3'));
    assert.ok(card, 'BACK confirm card shown');
    const a3Ok = card.payload.reply_markup.inline_keyboard.flat().find((b: any) => String(b.callback_data).startsWith('odo:ok:a3:')).callback_data;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, a3Ok, 'cb-a3', 74));
    await flush();
    assert.strictEqual(w.captures.length, 1);
    assert.strictEqual(w.captures[0].stage, 'BACK');
    assert.strictEqual(w.captures[0].km, 2000);
    assert.deepStrictEqual(w.gateCalls, [{ assignmentId: 'a3', stage: 'BACK' }]);
  });

  await test('3C: window-over + no Depart is refused; no start refused; window still open no auto BACK', async () => {
    const noDep = makeRow('a4', { status: 'IN_PROGRESS', endDate: new Date(now - HOUR) });
    noDep.startOdoKm = 1000;
    noDep.driverArrivedAt = new Date(now - 3 * HOUR);
    noDep.departedAt = null;
    const w = world([noDep], { stubGate: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-a4', '2000', { message_id: 75 }));
    await flush();
    assert.strictEqual(w.captures.length, 0);
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'no capture armed without Depart');
    assert.ok(w.texts(CHAT).some((t) => /Depart/.test(t)), 'driver told to press Depart first');
    assert.strictEqual(w.gateCalls.length, 0);
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, 'returned:a4', 'cb-a4', 75));
    await flush();
    assert.ok(w.toasts().some((t) => /Depart/.test(t)), 'Back tap toast says Depart first');
    assert.strictEqual(noDep.driverBackAtOfficeAt, null, 'no Back stamp');

    const open = makeRow('a5', { status: 'IN_PROGRESS', endDate: new Date(now + 2 * HOUR) });
    open.startOdoKm = 1000;
    open.driverArrivedAt = new Date(now - 2 * HOUR);
    open.departedAt = new Date(now - HOUR);
    const w2 = world([open], { stubGate: true });
    await dispatchUpdate(w2.svc, photoUpdate(CHAT, 'file-a5', '2000', { message_id: 76 }));
    await flush();
    assert.strictEqual(w2.svc.pendingOdoState(CHAT), undefined, 'window still open: Back tap/return context still required');
    assert.strictEqual(w2.captures.length, 0, 'no auto BACK while window is open');
    assert.strictEqual(w2.gateCalls.length, 0);
  });

  await test('reject retry: BACK photo+caption after a refusal is recorded before window end', async () => {
    const row = makeRow('r1', { status: 'IN_PROGRESS', endDate: new Date(now + 2 * HOUR) });
    row.startOdoKm = 12035;
    row.startOdoAt = new Date(now - HOUR);
    row.driverArrivedAt = new Date(now - HOUR);
    row.departedAt = new Date(now - 10 * 60_000);
    const w = world([row], { stubGate: true });
    w.prisma.auditLog.findFirst = async (args: any) => {
      if (args?.where?.action === 'CAR_ODOMETER_REJECTED' && args.where.recordId === row.requestId) {
        return { newValue: { stage: 'BACK', km: 12025 } };
      }
      return null;
    };
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-r1', '12035', { message_id: 90 }));
    await flush();
    assert.ok(!w.texts(CHAT).some((t) => /live trip တစ်ခုတည်း မတွေ့ပါ/.test(t)), 'no false no-live-trip reply');
    assert.strictEqual(w.captures.length, 1, 'corrected photo+caption is recorded as the tapped retry');
    assert.strictEqual(w.captures[0].stage, 'BACK');
    assert.strictEqual(w.captures[0].km, 12035);
    assert.deepStrictEqual(w.gateCalls, [{ assignmentId: 'r1', stage: 'BACK' }]);
    assert.ok(row.driverBackAtOfficeAt instanceof Date, 'Back stamped after the corrected reading');
  });

  await test('reject retry: bare BACK number after a refusal asks for the photo, not a no-trip reply', async () => {
    const row = makeRow('r2', { status: 'IN_PROGRESS', endDate: new Date(now + 2 * HOUR) });
    row.startOdoKm = 12035;
    row.startOdoAt = new Date(now - HOUR);
    row.driverArrivedAt = new Date(now - HOUR);
    row.departedAt = new Date(now - 10 * 60_000);
    const w = world([row], { stubGate: true });
    w.prisma.auditLog.findFirst = async (args: any) => {
      if (args?.where?.action === 'CAR_ODOMETER_REJECTED' && args.where.recordId === row.requestId) {
        return { newValue: { stage: 'BACK', km: 12025 } };
      }
      return null;
    };
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '12045', { message_id: 91 }));
    await flush();
    assert.strictEqual(w.svc.pendingOdoState(CHAT)?.stage, 'BACK', 'number armed the BACK retry');
    assert.strictEqual(w.captures.length, 0, 'number alone records nothing');
    assert.ok(w.texts(CHAT).some((t) => /12,045/.test(t) && /ဓာတ်ပုံ/.test(t)), 'driver asked for the new photo');
    assert.ok(!w.texts(CHAT).some((t) => /live trip တစ်ခုတည်း မတွေ့ပါ/.test(t)), 'no false no-live-trip reply');
  });

  await test('open-window BACK prompt: photo+caption before Back tap names the trip and asks for Back at Office', async () => {
    const row = makeRow('r3', { status: 'IN_PROGRESS', endDate: new Date(now + 2 * HOUR) });
    row.startOdoKm = 12035;
    row.startOdoAt = new Date(now - HOUR);
    row.driverArrivedAt = new Date(now - HOUR);
    row.departedAt = new Date(now - 10 * 60_000);
    const w = world([row], { stubGate: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-r3', '12045', { message_id: 92 }));
    await flush();
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'no capture auto-armed before the Back tap');
    assert.strictEqual(w.captures.length, 0, 'no odometer written before the Back tap');
    assert.ok(!w.texts(CHAT).some((t) => /live trip တစ်ခုတည်း မတွေ့ပါ/.test(t)), 'no false no-live-trip reply');
    assert.ok(w.texts(CHAT).some((t) => t.includes(row.request.docNumber) && /Back at Office/.test(t)), 'reply names the trip and asks to tap Back at Office');
  });

  await test('open-window BACK prompt: bare number before Back tap also names the trip', async () => {
    const row = makeRow('r4', { status: 'IN_PROGRESS', endDate: new Date(now + 2 * HOUR) });
    row.startOdoKm = 12035;
    row.startOdoAt = new Date(now - HOUR);
    row.driverArrivedAt = new Date(now - HOUR);
    row.departedAt = new Date(now - 10 * 60_000);
    const w = world([row], { stubGate: true });
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '12045', { message_id: 93 }));
    await flush();
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'no capture armed before the Back tap');
    assert.strictEqual(w.captures.length, 0, 'no odometer written before the Back tap');
    assert.ok(!w.texts(CHAT).some((t) => /live trip တစ်ခုတည်း မတွေ့ပါ/.test(t)), 'no false no-live-trip reply');
    assert.ok(w.texts(CHAT).some((t) => t.includes(row.request.docNumber) && /Back at Office/.test(t)), 'reply names the trip and asks to tap Back at Office');
  });

  await test('open-window DEPART prompt: photo before Depart tap asks for Depart, not no-live-trip', async () => {
    const row = makeRow('r5', { status: 'IN_PROGRESS', endDate: new Date(now + 2 * HOUR) });
    row.startOdoKm = 12035;
    row.startOdoAt = new Date(now - HOUR);
    row.driverArrivedAt = new Date(now - HOUR);
    row.departedAt = null;
    const w = world([row], { stubGate: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-r5', '12045', { message_id: 94 }));
    await flush();
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'no capture armed before Depart');
    assert.strictEqual(w.captures.length, 0, 'no odometer written before Depart');
    assert.ok(!w.texts(CHAT).some((t) => /live trip တစ်ခုတည်း မတွေ့ပါ/.test(t)), 'no false no-live-trip reply');
    assert.ok(w.texts(CHAT).some((t) => /Depart/.test(t)), 'reply asks for Depart first');
  });

  await test('window-over DEPART prompt: a photo without caption still asks for Depart', async () => {
    const row = makeRow('r6', { status: 'IN_PROGRESS', endDate: new Date(now - HOUR) });
    row.startOdoKm = 12035;
    row.startOdoAt = new Date(now - 3 * HOUR);
    row.driverArrivedAt = new Date(now - 3 * HOUR);
    row.departedAt = null;
    const w = world([row], { stubGate: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-r6', undefined, { message_id: 95 }));
    await flush();
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'no capture armed before Depart');
    assert.strictEqual(w.captures.length, 0, 'no odometer written before Depart');
    assert.ok(w.texts(CHAT).some((t) => /Depart/.test(t)), 'photo alone still gets the Depart-first reply');
  });

  await test('3B: no live trip / multiple live / shared multi / COMPLETED are never guessed', async () => {
    const done = makeRow('a6', { status: 'COMPLETED' });
    const wDone = world([done]);
    await dispatchUpdate(wDone.svc, photoUpdate(CHAT, 'file-a6', undefined, { message_id: 77 }));
    await flush();
    assert.strictEqual(wDone.svc.pendingOdoState(CHAT), undefined, 'completed trip never auto-arms');
    assert.strictEqual(wDone.captures.length, 0);
    assert.strictEqual(wDone.sent().length, 0, 'no reply for inactive trip');

    const m1 = makeRow('b1', { sharedTripId: null });
    const m2 = makeRow('b2', { sharedTripId: null });
    const wMulti = world([m1, m2]);
    await dispatchUpdate(wMulti.svc, photoUpdate(CHAT, 'file-b', '2000', { message_id: 78 }));
    await flush();
    assert.strictEqual(wMulti.svc.pendingOdoState(CHAT), undefined, 'two live trips -> no guess');
    assert.ok(wMulti.texts(CHAT).some((t) => /ခရီးစဉ် နှစ်ခု/.test(t)), 'clear template on multiple live');

    const s1 = makeRow('c1', { sharedTripId: 'g1' });
    const s2 = makeRow('c2', { sharedTripId: 'g1' });
    const wShared = world([s1, s2]);
    await dispatchUpdate(wShared.svc, photoUpdate(CHAT, 'file-c', '2000', { message_id: 79 }));
    await flush();
    assert.strictEqual(wShared.svc.pendingOdoState(CHAT), undefined, 'shared convoy -> no guess');
    assert.ok(wShared.texts(CHAT).some((t) => /ခရီးစဉ် နှစ်ခု/.test(t)));
  });

  await test('3D: another live trip blocks Ready/Back taps and pending odometer writes; same group allowed', async () => {
    const liveA = makeRow('live-a', { sharedTripId: null });
    const liveB = makeRow('live-b', { sharedTripId: null });
    liveB.startOdoKm = 1000;
    liveB.driverArrivedAt = new Date(now - 2 * HOUR);
    liveB.departedAt = new Date(now - HOUR);
    liveB.telegramMessageId = '888';
    const w = world([liveA, liveB], { stubGate: true });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, 'returned:live-b', 'cb-b', 888));
    await flush();
    const docA = liveA.request.docNumber;
    assert.ok(w.toasts().some((t) => t.includes(docA) && /Back at Office/.test(t)), 'toast names the blocking trip');
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'blocked Back arms nothing');
    assert.strictEqual(liveB.driverBackAtOfficeAt, null, 'blocked Back stamps nothing');

    // pending capture (old card armed earlier) is blocked at the photo too
    w.svc.armOdo(CHAT, 'live-b', 'BACK', undefined, 2000);
    await flush();
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-x', undefined, { message_id: 80 }));
    await flush();
    assert.ok(w.texts(CHAT).some((t) => t.includes(docA)), 'photo blocked with blocking doc');
    assert.strictEqual(w.captures.length, 0, 'no odometer write while another trip is live');
    assert.strictEqual(w.gateCalls.length, 0);

    // same shared group peer is exempt from the guard
    const gA = makeRow('g-a', { sharedTripId: 'grp' });
    const gB = makeRow('g-b', { sharedTripId: 'grp' });
    gB.startOdoKm = 1000;
    gB.driverArrivedAt = new Date(now - 2 * HOUR);
    gB.departedAt = new Date(now - HOUR);
    gB.telegramMessageId = '889';
    const wSame = world([gA, gB], { stubGate: true });
    await dispatchUpdate(wSame.svc, callbackUpdate(CHAT, 'returned:g-b', 'cb-g', 889));
    await flush();
    assert.ok(!wSame.toasts().some((t) => t.includes(gA.request.docNumber) && /Back at Office/.test(t)), 'same group not blocked');
    assert.ok(wSame.sent().some((c) => JSON.stringify(c.payload?.reply_markup ?? {}).includes('vehconfirm:yes:g-b:BACK')), 'same group reaches the Back vehicle confirm');

    // after the other trip is closed, the card is allowed again
    liveA.driverBackAtOfficeAt = new Date();
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, 'returned:live-b', 'cb-b2', 888));
    await flush();
    assert.ok(w.svc.pendingOdoState(CHAT)?.assignmentId === 'live-b', 'allowed after other trip closed');
  });

  await test('W2: a stale STARTED car trip blocks auto BACK and never stores the photo', async () => {
    const row = makeRow('stale', {
      status: 'IN_PROGRESS',
      endDate: new Date(now - 5 * HOUR),
    });
    row.startOdoKm = 1000;
    row.startOdoAt = new Date(now - 6 * HOUR);
    row.driverArrivedAt = new Date(now - 6 * HOUR);
    row.departedAt = new Date(now - 5 * HOUR);
    row.trip = { status: 'STARTED' };
    const w = world([row], { stubGate: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-stale', '2000', { message_id: 81 }));
    await flush();
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'no car BACK pending armed for stale car');
    assert.strictEqual(row.pendingOdoStage, null, 'no pending stage written');
    assert.strictEqual(row.pendingOdoPhoto, null, 'photo not stored for the stale car');
    assert.strictEqual(w.captures.length, 0, 'no odometer written');
    assert.ok(w.texts(CHAT).some((t) => t.includes(row.request.docNumber) && /Back at Office/.test(t)), 'stale close guidance names the doc');
  });

  await test('W2: an open ferry trip consumes the photo before stale car auto BACK', async () => {
    const row = makeRow('stale2', {
      status: 'IN_PROGRESS',
      endDate: new Date(now - 5 * HOUR),
    });
    row.startOdoKm = 1000;
    row.startOdoAt = new Date(now - 6 * HOUR);
    row.driverArrivedAt = new Date(now - 6 * HOUR);
    row.departedAt = new Date(now - 5 * HOUR);
    row.trip = { status: 'STARTED' };
    const w = world([row], { stubGate: true });
    const ferryPhotos: any[] = [];
    w.svc.ferryRef = {
      hasOpenTrip: async () => true,
      handlePhoto: async (chatId: string, photo: any, captionKm?: number | null) => {
        ferryPhotos.push({ chatId, size: photo.buffer.length, captionKm });
        return true;
      },
      handleCommand: async () => false,
      handleCallback: async () => false,
      handleText: async () => false,
      handleCancel: async () => false,
    };
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-ferry', '2000', { message_id: 82 }));
    await flush();
    assert.strictEqual(ferryPhotos.length, 1, 'open ferry owns the photo');
    assert.strictEqual(ferryPhotos[0].captionKm, 2000);
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'ferry photo never becomes car BACK pending');
    assert.strictEqual(row.pendingOdoStage, null);
    assert.strictEqual(row.pendingOdoPhoto, null);
  });

  await test('W2: a stale explicit car pending capture yields to an open ferry trip and is cleared', async () => {
    const row = makeRow('stale3', {
      status: 'IN_PROGRESS',
      endDate: new Date(now - 5 * HOUR),
    });
    row.startOdoKm = 1000;
    row.startOdoAt = new Date(now - 6 * HOUR);
    row.driverArrivedAt = new Date(now - 6 * HOUR);
    row.departedAt = new Date(now - 5 * HOUR);
    row.trip = { status: 'STARTED' };
    row.pendingOdoStage = 'BACK';
    row.pendingOdoAt = new Date(now - 10 * 60_000);
    row.pendingOdoKm = 2000;
    const w = world([row], { stubGate: true });
    w.svc.pendingOdo.set(CHAT, { assignmentId: 'stale3', stage: 'BACK', at: row.pendingOdoAt.getTime(), km: 2000, auto: true });
    const ferryPhotos: any[] = [];
    w.svc.ferryRef = {
      hasOpenTrip: async () => true,
      handlePhoto: async (chatId: string, photo: any, captionKm?: number | null) => {
        ferryPhotos.push({ chatId, captionKm });
        return true;
      },
      handleCommand: async () => false,
      handleCallback: async () => false,
      handleText: async () => false,
      handleCancel: async () => false,
    };
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-ferry2', '2000', { message_id: 83 }));
    await flush();
    assert.strictEqual(ferryPhotos.length, 1, 'open ferry consumes the photo');
    assert.strictEqual(row.pendingOdoStage, null, 'stale car pending cleared');
    assert.strictEqual(row.pendingOdoKm, null, 'stale car pending number cleared');
    assert.strictEqual(w.svc.pendingOdoState(CHAT), undefined, 'no stale memory capture');
  });

  await test('W2: resumeOdometerCapture ignores released and closed assignments', async () => {
    const released = makeRow('rel', { status: 'IN_PROGRESS', endDate: new Date(now - HOUR) });
    released.releasedAt = new Date(now - 30 * 60_000);
    released.driverBackAtOfficeAt = new Date(now - 30 * 60_000);
    released.startOdoKm = 1000;
    const done = makeRow('done', { status: 'COMPLETED', endDate: new Date(now - HOUR) });
    done.driverArrivedAt = new Date(now - 30 * 60_000);
    const w = world([released, done]);
    const resumed = await (w.svc as any).resumeOdometerCapture(CHAT);
    assert.strictEqual(resumed, null, 'no capture is inferred from a released or closed trip');
  });

  await test('template wiring: new Phase 3 keys exist, editable and used', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const keys = ['odoAutoReadyPrompt', 'odoAutoNoTrip', 'odoDepartNext', 'gateDepartFirstToast', 'nextTripBlockedToast', 'odoOtherTripActive', 'reminderStaleCarReturn', 'departDoneToast', 'btnDepart'];
    for (const k of keys) assert.ok(typeof (DEFAULT_DRIVER_TEMPLATES as any)[k] === 'string' && (DEFAULT_DRIVER_TEMPLATES as any)[k].length > 0, `${k} has a default`);
    const srcDir = path.join(__dirname, '..', 'src');
    const dto = fs.readFileSync(path.join(srcDir, 'settings', 'settings.controller.ts'), 'utf8');
    const svc = fs.readFileSync(path.join(srcDir, 'telegram', 'telegram.service.ts'), 'utf8');
    const fe = path.join(process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src'), 'pages', 'Settings.tsx');
    const settings = fs.readFileSync(fe, 'utf8');
    for (const k of keys) {
      assert.ok(dto.includes(k + '?:'), `${k} in DTO`);
      assert.ok(settings.includes(k), `${k} in Settings editor`);
    }
    for (const k of ['odoAutoReadyPrompt', 'odoAutoNoTrip', 'odoDepartNext', 'gateDepartFirstToast', 'nextTripBlockedToast', 'odoOtherTripActive', 'reminderStaleCarReturn', 'departDoneToast', 'btnDepart']) {
      assert.ok(svc.includes(k), `${k} used by telegram.service`);
    }
    assert.ok(!/Ready ကို အရင်နှိပ်ပါ/.test(DEFAULT_DRIVER_TEMPLATES.bareNumberKept), 'bareNumberKept no longer tells the driver to tap Ready first');
    assert.ok(/auto-accept|မလို/.test(DEFAULT_DRIVER_TEMPLATES.bareNumberKept));
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(' - ' + f));
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
