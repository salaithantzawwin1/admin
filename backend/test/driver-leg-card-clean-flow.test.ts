/**
 * Plan §16 — leg-card clean flow, DB tracker, restart cleanup, reminder cleanup
 * and undo card retraction.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/driver-leg-card-clean-flow.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-clean-flow-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';
require('reflect-metadata');

const assert = require('assert');
const { TelegramService } = require('../src/telegram/telegram.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const {
  bindTelegramApi,
  dispatchUpdate,
  flush,
  withTelegramConfig,
  messageUpdate,
  photoUpdate,
  callbackUpdate,
} = require('./telegram-harness');

let passed = 0;
const failures = [];
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const CHAT = '1501493695';
const ASSIGN = '30000000-0000-4000-8000-000000000082';
const REQ = '10000000-0000-4000-8000-000000000082';
const DOC = 'CAR-202612-0082';
const BACK_AT = new Date('2026-12-23T07:13:05.000Z');
const READY_AT = new Date('2026-12-23T06:41:00.000Z');

function matches(row, where) {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (v && typeof v === 'object' && Array.isArray(v.in)) {
      if (!v.in.includes(row[k])) return false;
      continue;
    }
    if (k === 'OR') {
      if (!Array.isArray(v) || !v.some((sub) => matches(row, sub))) return false;
      continue;
    }
    if (v && typeof v === 'object' && v.lt) {
      if (row[k] == null) return false;
      const rv = row[k] instanceof Date ? row[k] : new Date(row[k]);
      if (!(rv.getTime() < new Date(v.lt).getTime())) return false;
      continue;
    }
    if (row[k] !== v) return false;
  }
  return true;
}
function sorted(rows, orderBy) {
  if (!orderBy) return [...rows];
  const [k, dir] = Object.entries(orderBy)[0];
  const mul = dir === 'desc' ? -1 : 1;
  return [...rows].sort((a, b) => {
    const av = a[k] instanceof Date ? a[k].getTime() : new Date(a[k] ?? 0).getTime();
    const bv = b[k] instanceof Date ? b[k].getTime() : new Date(b[k] ?? 0).getTime();
    return (av - bv) * mul;
  });
}

function createWorld(opts = {}) {
  const calls = [];
  const tracker = [];
  const captures = [];
  const audit = [];
  const marks = [];
  let seq = 1;

  const row = {
    id: ASSIGN,
    requestId: REQ,
    vehicleId: 'veh-1',
    driverId: 'drv-1',
    assignedById: 'assigner-1',
    assignedAt: new Date(Date.now() - 3600_000),
    releasedAt: null,
    driverNotedAt: READY_AT,
    driverArrivedAt: null,
    driverBackAtOfficeAt: null,
    startOdoKm: null,
    endOdoKm: null,
    startOdoAt: null,
    endOdoAt: null,
    startOdoPhoto: null,
    endOdoPhoto: null,
    pendingOdoStage: null,
    pendingOdoKm: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoAt: null,
    telegramMessageId: '346',
    trip: { status: 'STARTED', endMileage: null },
    driver: { name: 'U Aung Kyaw', telegramChatId: CHAT },
    vehicle: { brandModel: 'Toyota Corolla', vehicleNo: 'YGN-1234' },
    carRequest: {
      pickupLocation: 'Office',
      destination: 'Site',
      startDate: new Date(Date.now() - 300_000),
      endDate: new Date(Date.now() + 7200_000),
      timeSlot: 'FULL_DAY',
      purpose: 'E2E test',
      specialRequest: null,
      sharedTripId: null,
      passengers: 1,
    },
    request: {
      id: REQ,
      requestId: REQ,
      docNumber: DOC,
      requesterId: 'u-1',
      requester: { fullName: 'Requester', telegramChatId: null, employee: { phone: '09' } },
    },
    ...(opts.seed || {}),
  };
  // Phase 3A: old-flow fixtures that already recorded start + Ready have left.
  if (row.startOdoKm != null && row.departedAt == null && !(opts.seed && Object.prototype.hasOwnProperty.call(opts.seed, 'departedAt'))) {
    row.departedAt = row.startOdoAt || READY_AT;
  }

  const prisma = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    carAssignment: {
      findUnique: async () => row,
      findFirst: async (args) => {
        const w = args && args.where;
        if (!w || !w.pendingOdoStage) return null; // only loadPending asks for this shape
        if (!row.pendingOdoStage || !row.pendingOdoAt) return null;
        const gte = w.pendingOdoAt && w.pendingOdoAt.gte;
        if (gte && new Date(row.pendingOdoAt).getTime() < new Date(gte).getTime()) return null;
        return row;
      },
      findMany: async () => [],
      update: async (args) => {
        Object.assign(row, args.data);
        return row;
      },
    },
    telegramInboundMessage: { findFirst: async () => null },
    requestDocument: { findUnique: async () => ({ status: 'IN_PROGRESS' }) },
    vehicle: { update: async () => ({}) },
    driver: { update: async () => ({}) },
    user: {
      findUnique: async (args) => {
        const chats = opts.userChats || {};
        const id = args?.where?.id;
        return Object.prototype.hasOwnProperty.call(chats, id) ? { telegramChatId: chats[id] } : null;
      },
    },
    auditLog: { findFirst: async () => null, create: async () => ({}), findMany: async () => [] },
    $transaction: async (fn) => fn(prisma),
    carDriverMessage: {
      findFirst: async (args) => sorted(tracker.filter((r) => matches(r, args && args.where)), args && args.orderBy)[0] ?? null,
      findMany: async (args) => sorted(tracker.filter((r) => matches(r, args && args.where)), args && args.orderBy).slice(0, args && args.take ? args.take : undefined),
      create: async (args) => {
        const r = { id: `cm-${seq++}`, createdAt: new Date(), updatedAt: new Date(), cleanupStatus: null, lastError: null, ...args.data };
        tracker.push(r);
        return r;
      },
      update: async (args) => {
        const r = tracker.find((x) => x.id === args.where.id);
        if (!r) throw new Error('tracker row not found');
        Object.assign(r, args.data, { updatedAt: new Date() });
        return r;
      },
      upsert: async (args) => {
        const u = args.where.chatId_messageId_role;
        let r = tracker.find((x) => x.chatId === u.chatId && x.messageId === u.messageId && x.role === u.role);
        if (r) {
          Object.assign(r, args.update, { updatedAt: new Date() });
          return r;
        }
        r = { id: `cm-${seq++}`, createdAt: new Date(), updatedAt: new Date(), cleanupStatus: null, lastError: null, ...args.create };
        tracker.push(r);
        return r;
      },
    },
  };
  const settings = [{ key: 'driver.clean_cards', value: opts.clean === false ? '0' : '1' }];
  if (opts.templates) {
    settings.push({ key: 'telegram.driver.templates', value: JSON.stringify(opts.templates) });
  }
  withTelegramConfig(prisma, settings);

  function makeService() {
    const permissions = {
      usersWithPermissions: async (codes) =>
        Array.isArray(codes) && codes.includes('cars.assign') ? opts.adminIds || [] : [],
    };
    const svc = new TelegramService(prisma, { log: async (entry) => audit.push(entry) }, permissions, {});
    svc.invalidateConfig();
    svc.inbound = {
      capture: async () => ({ id: 'in-1', announcementId: null }),
      markHandled: async (id, by) => marks.push([id, by]),
    };
    svc.auditOdoRejection = async () => undefined;
    svc.finishKiloGate = async (assignmentId, stage) => {
      row[stage === 'READY' ? 'driverArrivedAt' : 'driverBackAtOfficeAt'] = new Date();
      row[stage === 'READY' ? 'startOdoAt' : 'endOdoAt'] = new Date();
      row[stage === 'READY' ? 'startOdoPhoto' : 'endOdoPhoto'] = 'saved.jpg';
      return true;
    };
    svc.odoRef = {
      capture: async (assignmentId, data) => {
        captures.push({ assignmentId, ...data });
        if (opts.rejectKm && opts.rejectKm(data.km)) {
          throw new Error(
            `Departure reading (${data.km.toLocaleString()} km) is below the last recorded return of YGN-1234 (341,790 km on 2026-12-18) — check the number, or correct that earlier entry first`,
          );
        }
        row[data.stage === 'READY' ? 'startOdoKm' : 'endOdoKm'] = data.km;
      },
    };
    bindTelegramApi(svc, calls, opts.apiOpts);
    return svc;
  }

  const svc = makeService();
  return {
    svc,
    makeService,
    row,
    prisma,
    tracker,
    calls,
    captures,
    audit,
    marks,
    activeRows: (role) => tracker.filter((r) => r.role === role && r.cleanupStatus == null),
    addTracker: (r) => {
      const created = { id: `cm-${seq++}`, createdAt: new Date(), updatedAt: new Date(), cleanupStatus: null, lastError: null, ...r };
      tracker.push(created);
      return created;
    },
  };
}

async function main() {
  console.log('§16 leg-card clean flow + tracker + reminders + undo');

  await test('Ready before Noted does not open a READY leg card', async () => {
    const w = createWorld({ seed: { driverNotedAt: null, driverArrivedAt: null } });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-before-noted', 346));
    await flush(40);
    assert.strictEqual(w.tracker.length, 0, 'no READY leg card opened');
    assert.ok(
      w.calls.some((c) => c.method === 'answerCallbackQuery' && /Noted/.test(String(c.payload?.text || ''))),
      'driver is told to tap Noted first',
    );
  });

  await test('Start leg card edits one message through ASK_VEHICLE → ASK_PHOTO → ASK_NUMBER, moves ERROR below the rejected input, then SAVED, and deletes inputs', async () => {
    const w = createWorld({
      rejectKm: (km) => km < 341800,
      adminIds: ['adm-bound'],
      userChats: { 'adm-bound': '9001', 'assigner-1': null },
    });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready', 346));
    await flush(40);

    let card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'READY');
    assert.ok(card, 'leg card row created');
    assert.strictEqual(card.state, 'ASK_VEHICLE');
    assert.ok(w.calls.some((c) => c.method === 'sendMessage' && JSON.stringify(c.payload).includes('vehconfirm:yes:')));
    const cardMsg = card.messageId;

    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-yes', cardMsg));
    await flush(40);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ASK_PHOTO', 'vehicle yes edits the same card to photo prompt');
    assert.ok(w.calls.some((c) => c.method === 'editMessageText' && c.payload.message_id === cardMsg));
    assert.strictEqual(w.calls.filter((c) => c.method === 'sendMessage').length, 1, 'no second ask message');
    assert.ok(
      !w.calls.some((c) => c.method === 'sendMessage' && String(c.chat_id) === '9001'),
      'vehicle Yes sends no admin notification',
    );

    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-9', undefined, { message_id: 7001 }));
    await flush(40);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ASK_NUMBER', 'photo asks for the number on the same card');
    assert.ok(w.tracker.some((r) => r.role === 'INPUT' && r.messageId === 7001 && r.cleanupStatus == null), 'photo input tracked');

    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341000', { message_id: 7002 }));
    await flush(40);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ERROR', 'rejected number moves the active card to ERROR');
    const movedCardMsg = card.messageId;
    assert.notStrictEqual(movedCardMsg, cardMsg, 'refusal card is a new message below the rejected input');
    assert.strictEqual(w.calls.filter((c) => c.method === 'sendMessage').length, 2, 'error is sent as a separate bot message');
    const rejectSend = w.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(/341,000/.test(String(rejectSend.payload.text)), 'refusal message names the rejected number');
    assert.ok(
      w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === Number(cardMsg)),
      'old card above the rejected input is cleaned',
    );
    assert.ok(
      !w.calls.some(
        (c) =>
          c.method === 'editMessageText' &&
          Number(c.payload.message_id) === Number(cardMsg) &&
          /341,000/.test(String(c.payload.text)),
      ),
      'old card above the driver input is not edited with the refusal',
    );
    assert.strictEqual(w.row.pendingOdoStage, null, 'P4: rejected capture is cleared');
    assert.strictEqual(w.row.pendingOdoPhoto, null, 'P4: rejected pending photo is cleared');

    // P4: a valid number alone cannot reuse the rejected photo; start a fresh
    // capture with the same vehicle confirm, then send a FRESH photo + number.
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341860', { message_id: 7003 }));
    await flush(40);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ERROR', 'a number alone after rejection does not record or reuse the old photo');
    assert.strictEqual(w.row.startOdoKm, null, 'nothing recorded before a fresh photo');

    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-yes-2', cardMsg));
    await flush(40);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ASK_PHOTO', 're-armed capture asks for a fresh photo on the moved card');
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageText' && c.payload.message_id === movedCardMsg),
      're-armed prompt edits the moved card',
    );
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-10', undefined, { message_id: 7004 }));
    await flush(40);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ASK_NUMBER', 'fresh photo asks for the number');
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341860', { message_id: 7005 }));
    await flush(60);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'SAVED', 'fresh photo + valid number edits the moved card to SAVED');
    assert.strictEqual(w.row.startOdoKm, 341860);
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageMedia' && c.payload.message_id === movedCardMsg && /Start Odometer/.test(String(c.payload.media))),
      'final card is photo+caption on the moved message',
    );
    assert.strictEqual(w.calls.filter((c) => c.method === 'sendMessage').length, 2, 'no success message');
    const inputs = w.tracker.filter((r) => r.role === 'INPUT');
    assert.deepStrictEqual(inputs.map((r) => r.messageId).sort((a, b) => a - b), [7001, 7002, 7004, 7005]);
    assert.ok(inputs.every((r) => r.cleanupStatus === 'DELETED' && r.deletedAt), 'all driver inputs marked DELETED with deletedAt');
    const deleted = w.calls.filter((c) => c.method === 'deleteMessage').map((c) => Number(c.payload.message_id));
    for (const id of [7001, 7002, 7004, 7005, Number(cardMsg)]) {
      assert.ok(deleted.includes(id), `deleted includes ${id}`);
    }
  });

  await test('End odometer refusal from photo+caption posts the warning below the rejected photo and finalizes on the moved card', async () => {
    const w = createWorld({
      seed: { driverNotedAt: READY_AT, driverArrivedAt: READY_AT, startOdoKm: 341799, startOdoAt: READY_AT },
      rejectKm: (km) => km < 341800,
    });
    w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 7200, state: 'SAVED' });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back-reject', 346));
    await flush(40);
    let card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'BACK');
    assert.ok(card && card.state === 'ASK_PHOTO', 'End card opens');
    const oldCardMsg = card.messageId;
    const sendsBefore = w.calls.filter((c) => c.method === 'sendMessage').length;

    // Screenshot shape: dashboard photo + caption below the last return is rejected.
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-back-1', '341000', { message_id: 7501 }));
    await flush(70);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ERROR', 'End card is ERROR after refusal');
    assert.notStrictEqual(card.messageId, oldCardMsg, 'tracked End card moves to the new refusal message');
    const sends = w.calls.filter((c) => c.method === 'sendMessage');
    assert.strictEqual(sends.length, sendsBefore + 1, 'refusal is one new bot message below the rejected photo');
    const rejectMsg = sends[sends.length - 1];
    assert.ok(/341,000/.test(String(rejectMsg.payload.text)), 'refusal names the rejected caption number');
    assert.ok(
      w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === Number(oldCardMsg)),
      'old card above the rejected photo is cleaned',
    );
    assert.ok(w.tracker.some((r) => r.role === 'INPUT' && r.messageId === 7501), 'rejected photo tracked for cleanup');
    assert.strictEqual(w.row.endOdoKm, null, 'rejected reading is not recorded');

    // Tap Back at Office again, send a fresh photo + valid caption: the moved card finalizes.
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back-rearm', 346));
    await flush(40);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ASK_PHOTO', 're-armed End capture edits the moved card');
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-back-2', '341900', { message_id: 7502 }));
    await flush(80);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'SAVED', 'fresh End photo + valid caption finalizes');
    assert.strictEqual(w.row.endOdoKm, 341900);
    assert.ok(
      w.calls.some(
        (c) =>
          c.method === 'editMessageMedia' &&
          Number(c.payload.message_id) === Number(card.messageId) &&
          /End Odometer/.test(String(c.payload.media)),
      ),
      'final End card edits the moved message',
    );
  });

  const lastConfirmButton = (w: any) => {
    const call = [...w.calls]
      .reverse()
      .find((c) => c.method === 'sendMessage' && JSON.stringify(c.payload?.reply_markup ?? {}).includes(`odo:ok:${ASSIGN}:`));
    if (!call) return null;
    const btn = call.payload.reply_markup.inline_keyboard.flat().find((b: any) => String(b.callback_data).startsWith(`odo:ok:${ASSIGN}:`));
    return btn ? { call, data: String(btn.callback_data) } : null;
  };

  await test('Start auto confirm from photo+caption is posted below the photo on a new card and finalizes on it', async () => {
    const w = createWorld({ rejectKm: () => false });
    const oldCard = w.addTracker({
      assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8800, state: 'ASK_PHOTO',
    });
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'READY', at: Date.now(), auto: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-auto-1', '341860', { message_id: 8801 }));
    await flush(70);

    const card = w.tracker.find((r) => r.id === oldCard.id);
    assert.strictEqual(card.state, 'CONFIRM', 'auto photo+caption moves the card to CONFIRM');
    assert.notStrictEqual(card.messageId, 8800, 'confirm card moved to a new message below the photo');
    assert.ok(
      w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8800),
      'old card above the photo is cleaned',
    );
    assert.ok(
      !w.calls.some((c) => c.method === 'editMessageText' && Number(c.payload.message_id) === 8800 && /341,860/.test(String(c.payload.text))),
      'old card above the photo is not edited with the confirm text',
    );
    const btn = lastConfirmButton(w);
    assert.ok(btn, 'confirm card carries the odo:ok button');
    assert.ok(/341,860/.test(String(btn.call.payload.text)), 'confirm card names the photo number');
    assert.strictEqual(w.row.startOdoKm, null, 'nothing is recorded before the confirm tap');

    await dispatchUpdate(w.svc, callbackUpdate(CHAT, btn.data, 'cb-auto-start', card.messageId));
    await flush(90);
    const saved = w.tracker.find((r) => r.id === oldCard.id);
    assert.strictEqual(saved.state, 'SAVED', 'confirm tap finalizes on the moved card');
    assert.strictEqual(w.row.startOdoKm, 341860);
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageMedia' && Number(c.payload.message_id) === Number(saved.messageId) && /Start Odometer/.test(String(c.payload.media))),
      'final Start card edits the moved message',
    );
    const input = w.tracker.find((r) => r.role === 'INPUT' && r.messageId === 8801);
    assert.ok(input && input.cleanupStatus === 'DELETED', 'driver photo input cleaned after confirm');
  });

  await test('End auto confirm from photo+caption is posted below the photo on a new card and finalizes on it', async () => {
    const w = createWorld({
      seed: { driverNotedAt: READY_AT, driverArrivedAt: READY_AT, startOdoKm: 341799, startOdoAt: READY_AT },
      rejectKm: () => false,
    });
    w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 7200, state: 'SAVED' });
    const oldCard = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8900, state: 'ASK_PHOTO',
    });
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'BACK', at: Date.now(), auto: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-auto-back', '341900', { message_id: 8901 }));
    await flush(70);

    const card = w.tracker.find((r) => r.id === oldCard.id);
    assert.strictEqual(card.state, 'CONFIRM', 'End auto photo+caption moves the card to CONFIRM');
    assert.notStrictEqual(card.messageId, 8900, 'End confirm card moved to a new message below the photo');
    assert.ok(
      w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8900),
      'old End card above the photo is cleaned',
    );
    assert.ok(
      !w.calls.some((c) => c.method === 'editMessageText' && Number(c.payload.message_id) === 8900 && /341,900/.test(String(c.payload.text))),
      'old End card above the photo is not edited with the confirm text',
    );
    const btn = lastConfirmButton(w);
    assert.ok(btn, 'End confirm card carries the odo:ok button');
    assert.ok(!/Ready အလိုအလျောက်/.test(String(btn.call.payload.text)), 'End confirm card uses the End wording');
    assert.strictEqual(w.row.endOdoKm, null, 'End reading is not recorded before confirm');

    await dispatchUpdate(w.svc, callbackUpdate(CHAT, btn.data, 'cb-auto-end', card.messageId));
    await flush(90);
    const saved = w.tracker.find((r) => r.id === oldCard.id);
    assert.strictEqual(saved.state, 'SAVED', 'End confirm tap finalizes on the moved card');
    assert.strictEqual(w.row.endOdoKm, 341900);
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageMedia' && Number(c.payload.message_id) === Number(saved.messageId) && /End Odometer/.test(String(c.payload.media))),
      'final End card edits the moved message',
    );
    const input = w.tracker.find((r) => r.role === 'INPUT' && r.messageId === 8901);
    assert.ok(input && input.cleanupStatus === 'DELETED', 'End driver photo input cleaned after confirm');
  });

  await test('number first then photo posts the confirm card below the photo on a new message', async () => {
    const w = createWorld({ rejectKm: () => false });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-nf', 346));
    await flush(40);
    let card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'READY');
    const askCardMsg = card.messageId;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-yes-nf', askCardMsg));
    await flush(40);
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341860', { message_id: 8951 }));
    await flush(50);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ASK_PHOTO', 'number first keeps asking for the photo');
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-nf', undefined, { message_id: 8952 }));
    await flush(70);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'CONFIRM', 'photo after number shows the confirm card');
    assert.notStrictEqual(card.messageId, askCardMsg, 'confirm card is a new message below the photo');
    assert.ok(
      w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === Number(askCardMsg)),
      'old ask card above the photo is cleaned',
    );
    const confirmSend = [...w.calls].reverse().find((c) => c.method === 'sendMessage' && JSON.stringify(c.payload?.reply_markup ?? {}).includes(`odo:ok:${ASSIGN}:`));
    assert.ok(confirmSend && /341,860/.test(String(confirmSend.payload.text)), 'confirm card is sent as a new message naming the number');
    assert.ok(
      !w.calls.some((c) => c.method === 'editMessageText' && Number(c.payload.message_id) === Number(askCardMsg) && JSON.stringify(c.payload?.reply_markup ?? {}).includes(`odo:ok:${ASSIGN}:`)),
      'old ask card is not edited into the confirm card',
    );
  });

  await test('auto photo then number text posts the confirm card below the number on a new message', async () => {
    const w = createWorld({ rejectKm: () => false });
    const oldCard = w.addTracker({
      assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8960, state: 'ASK_PHOTO',
    });
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'READY', at: Date.now(), auto: true });
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-auto-text', undefined, { message_id: 8961 }));
    await flush(60);
    let card = w.tracker.find((r) => r.id === oldCard.id);
    assert.strictEqual(card.state, 'ASK_NUMBER', 'photo without caption asks for the number');
    const asksCardMsg = card.messageId;
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341860', { message_id: 8962 }));
    await flush(70);
    card = w.tracker.find((r) => r.id === oldCard.id);
    assert.strictEqual(card.state, 'CONFIRM', 'number after photo shows the confirm card');
    assert.notStrictEqual(card.messageId, asksCardMsg, 'confirm card is a new message below the number');
    assert.ok(
      w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === Number(asksCardMsg)),
      'old ask card above the number is cleaned',
    );
    assert.ok(
      !w.calls.some((c) => c.method === 'editMessageText' && Number(c.payload.message_id) === Number(asksCardMsg) && JSON.stringify(c.payload?.reply_markup ?? {}).includes(`odo:ok:${ASSIGN}:`)),
      'old ask card is not edited into the confirm card',
    );
    assert.ok(lastConfirmButton(w), 'confirm card carries the odo:ok button');
  });

  await test('recent photo+number before the Ready tap posts the confirm card below the input on a new message', async () => {
    const w = createWorld({ rejectKm: () => false });
    const oldCard = w.addTracker({
      assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8970, state: 'ASK_VEHICLE',
    });
    (w.svc as any).recentOdoNumber = async () => ({ km: 341860, inboundId: 'in-num' });
    (w.svc as any).recentOdoPhoto = async () => ({ photo: { buffer: Buffer.from('jpeg-bytes'), size: 10 }, inboundId: 'in-photo' });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-recent', 346));
    await flush(40);
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-yes-recent', oldCard.messageId));
    await flush(60);
    const card = w.tracker.find((r) => r.id === oldCard.id);
    assert.strictEqual(card.state, 'CONFIRM', 'recent photo+number goes straight to CONFIRM');
    assert.notStrictEqual(card.messageId, 8970, 'confirm card is a new message below the last input');
    assert.ok(
      w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8970),
      'old card is cleaned',
    );
    assert.ok(lastConfirmButton(w), 'recent-input confirm card carries the odo:ok button');
  });

  await test('photo+caption before Back: tap-Back prompt and reused photo are cleaned when the End card saves', async () => {
    const now = Date.now();
    const w = createWorld({
      seed: {
        driverNotedAt: READY_AT,
        driverArrivedAt: READY_AT,
        startOdoKm: 341799,
        startOdoAt: READY_AT,
        departedAt: new Date(now - 10 * 60_000),
      },
      rejectKm: () => false,
      apiOpts: { fileBytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]) },
    });
    w.row.request.status = 'IN_PROGRESS';
    w.row.request.carRequest = w.row.carRequest;
    w.row.carRequest.endDate = new Date(now + 2 * 3600_000);
    w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 7200, state: 'SAVED' });
    w.prisma.driver.findFirst = async () => ({ id: 'drv-1' });
    w.prisma.carAssignment.findMany = async (args: any) => (args?.where?.request?.id?.not ? [] : [w.row]);
    const inbound = {
      id: 'in-back-photo', photoFileId: 'file-back-pre', telegramMessageId: 9310, text: '341900',
      kind: 'PHOTO', odoUse: 'NONE', receivedAt: new Date(now),
    };
    w.prisma.telegramInboundMessage.findFirst = async () => inbound;

    // 8:57 PM shape: photo+caption while Back is not tapped and the window is open.
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-back-pre', '341900', { message_id: 9310 }));
    await flush(70);
    assert.strictEqual(w.row.endOdoKm, null, 'nothing recorded before the Back tap');
    const prompt = w.tracker.find((r) => r.role === 'TRANSIENT' && r.legStage === 'BACK');
    assert.ok(prompt, 'tap-Back prompt is tracked as a transient bot message');
    const promptCall = w.calls.find((c) => c.method === 'sendMessage' && /Back at Office/.test(String(c.payload.text || '')) && /CAR-202612-0082/.test(String(c.payload.text || '')));
    assert.ok(promptCall, 'prompt names the trip and Back at Office');
    assert.deepStrictEqual(
      promptCall.payload.reply_markup?.inline_keyboard?.[0]?.[0],
      { text: '🏁 Back at Office', callback_data: `backtap:${ASSIGN}` },
      'prompt carries a Back at Office button for this trip',
    );

    // Tapping the prompt's own Back at Office button (not the assignment card)
    // reuses the already-sent photo+caption and opens the confirm card.
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `backtap:${ASSIGN}`, 'cb-back-pre', prompt.messageId));
    await flush(70);
    assert.ok(w.tracker.some((r) => r.role === 'INPUT' && r.messageId === 9310), 'reused driver photo is tracked as INPUT');
    const btn = lastConfirmButton(w);
    assert.ok(btn, 'confirm card shown for the reused photo+number');
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, btn.data, 'cb-back-pre-ok', 346));
    await flush(140);

    assert.strictEqual(w.row.endOdoKm, 341900, 'End reading recorded');
    const deleted = w.calls.filter((c) => c.method === 'deleteMessage').map((c) => Number(c.payload.message_id));
    assert.ok(deleted.includes(prompt.messageId), 'tap-Back prompt is cleaned after the End card saves');
    assert.ok(deleted.includes(9310), 'reused driver photo bubble is cleaned after the End card saves');
    assert.strictEqual(w.tracker.find((r) => r.id === prompt.id).cleanupStatus, 'DELETED', 'prompt row marked DELETED');
    assert.strictEqual(w.tracker.find((r) => r.role === 'INPUT' && r.messageId === 9310).cleanupStatus, 'DELETED', 'input row marked DELETED');
  });

  await test('photo+caption before Noted: Noted prompt button works and prompt is cleaned when the Start card saves', async () => {
    const now = Date.now();
    const w = createWorld({
      seed: { driverNotedAt: null, driverArrivedAt: null, startOdoKm: null, startOdoAt: null },
      rejectKm: () => false,
      apiOpts: { fileBytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]) },
    });
    w.row.request.status = 'IN_PROGRESS';
    w.row.request.carRequest = w.row.carRequest;
    w.row.carRequest.endDate = new Date(now + 2 * 3600_000);
    w.prisma.driver.findFirst = async () => ({ id: 'drv-1' });
    w.prisma.carAssignment.findMany = async (args: any) => (args?.where?.request?.id?.not ? [] : [w.row]);
    w.prisma.telegramInboundMessage.findFirst = async () => ({
      id: 'in-noted-photo', photoFileId: 'file-noted-pre', telegramMessageId: 9410, text: '341900',
      kind: 'PHOTO', odoUse: 'NONE', receivedAt: new Date(now),
    });

    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-noted-pre', '341900', { message_id: 9410 }));
    await flush(70);
    assert.strictEqual(w.row.driverNotedAt, null, 'Noted not stamped before the button tap');
    const prompt = w.tracker.find((r) => r.role === 'TRANSIENT' && r.legStage === 'READY');
    assert.ok(prompt, 'Noted prompt is tracked as a transient bot message');
    const promptCall = w.calls.find((c) => c.method === 'sendMessage' && c.payload.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `notedtap:${ASSIGN}`);
    assert.ok(promptCall, 'Noted prompt carries a Noted button');
    assert.deepStrictEqual(
      promptCall.payload.reply_markup.inline_keyboard[0][0],
      { text: '✓ Noted', callback_data: `notedtap:${ASSIGN}` },
      'Noted button label and callback',
    );

    // Tapping the prompt's own Noted button stamps Noted on the assignment.
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `notedtap:${ASSIGN}`, 'cb-noted-pre', prompt.messageId));
    await flush(70);
    assert.ok(w.row.driverNotedAt, 'Noted stamped from the prompt button');

    // After Noted, a photo+caption auto-arms READY and asks for confirmation.
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-ready-new', '341900', { message_id: 9411 }));
    await flush(70);
    const btn = lastConfirmButton(w);
    assert.ok(btn, 'Start confirm card shown');
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, btn.data, 'cb-noted-pre-ok', 346));
    await flush(140);

    assert.strictEqual(w.row.startOdoKm, 341900, 'Start reading recorded');
    const deleted = w.calls.filter((c) => c.method === 'deleteMessage').map((c) => Number(c.payload.message_id));
    assert.ok(deleted.includes(prompt.messageId), 'Noted prompt is cleaned when the Start card saves');
    assert.ok(deleted.includes(9411), 'start photo input is cleaned');
    assert.strictEqual(w.tracker.find((r) => r.id === prompt.id).cleanupStatus, 'DELETED', 'Noted prompt row marked DELETED');
  });

  await test('photo+caption before Depart: Depart prompt button works and prompt is cleaned when the End card saves', async () => {
    const now = Date.now();
    const w = createWorld({
      seed: {
        driverNotedAt: READY_AT,
        driverArrivedAt: READY_AT,
        startOdoKm: 341799,
        startOdoAt: READY_AT,
        departedAt: null,
      },
      rejectKm: () => false,
      apiOpts: { fileBytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]) },
    });
    w.row.request.status = 'IN_PROGRESS';
    w.row.request.carRequest = w.row.carRequest;
    w.row.carRequest.endDate = new Date(now + 2 * 3600_000);
    w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 7300, state: 'SAVED' });
    w.prisma.driver.findFirst = async () => ({ id: 'drv-1' });
    w.prisma.carAssignment.findMany = async (args: any) => (args?.where?.request?.id?.not ? [] : [w.row]);
    w.prisma.telegramInboundMessage.findFirst = async () => ({
      id: 'in-depart-photo', photoFileId: 'file-depart-pre', telegramMessageId: 9510, text: '45100',
      kind: 'PHOTO', odoUse: 'NONE', receivedAt: new Date(now),
    });

    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-depart-pre', '45100', { message_id: 9510 }));
    await flush(70);
    assert.strictEqual(w.row.departedAt, null, 'Depart not stamped before the button tap');
    const prompt = w.tracker.find((r) => r.role === 'TRANSIENT' && r.legStage === 'BACK');
    assert.ok(prompt, 'Depart prompt is tracked as a transient bot message');
    const promptCall = w.calls.find((c) => c.method === 'sendMessage' && c.payload.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data === `departtap:${ASSIGN}`);
    assert.ok(promptCall, 'Depart prompt carries a Depart button');
    assert.deepStrictEqual(
      promptCall.payload.reply_markup.inline_keyboard[0][0],
      { text: '🚗 Depart', callback_data: `departtap:${ASSIGN}` },
      'Depart button label and callback',
    );

    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `departtap:${ASSIGN}`, 'cb-depart-pre', prompt.messageId));
    await flush(70);
    assert.ok(w.row.departedAt, 'Depart stamped from the prompt button');

    // Back tap reuses the already-sent photo+caption and opens the confirm card.
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back-after-dep', 346));
    await flush(70);
    assert.ok(w.tracker.some((r) => r.role === 'INPUT' && r.messageId === 9510), 'reused driver photo is tracked as INPUT');
    const btn = lastConfirmButton(w);
    assert.ok(btn, 'End confirm card shown for the reused photo+number');
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, btn.data, 'cb-back-after-dep-ok', 346));
    await flush(140);

    assert.strictEqual(w.row.endOdoKm, 45100, 'End reading recorded');
    const deleted = w.calls.filter((c) => c.method === 'deleteMessage').map((c) => Number(c.payload.message_id));
    assert.ok(deleted.includes(prompt.messageId), 'Depart prompt is cleaned when the End card saves');
    assert.ok(deleted.includes(9510), 'reused driver photo bubble is cleaned');
    assert.strictEqual(w.tracker.find((r) => r.id === prompt.id).cleanupStatus, 'DELETED', 'Depart prompt row marked DELETED');
  });

  await test('Ready vehicle No notifies bound Administration on Telegram and leaves the card in ERROR', async () => {
    const w = createWorld({
      adminIds: ['adm-bound', 'adm-unbound'],
      userChats: { 'adm-bound': '9001', 'adm-unbound': null, 'assigner-1': '9002' },
    });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-no', 346));
    await flush(40);
    const card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'READY');
    assert.ok(card, 'READY leg card created');
    assert.strictEqual(card.state, 'ASK_VEHICLE');
    const before = w.calls.length;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:no:${ASSIGN}:READY`, 'cb-no', card.messageId));
    await flush(60);
    assert.strictEqual(w.tracker.find((r) => r.id === card.id).state, 'ERROR', 'READY card becomes ERROR');
    const driverCard = w.calls.find(
      (c) => c.method === 'editMessageText' && Number(c.payload.message_id) === Number(card.messageId),
    );
    assert.ok(driverCard && String(driverCard.payload.text).includes('contact Administration'), 'driver sees wrong-vehicle message');
    const adminSends = w.calls.slice(before).filter((c) => c.method === 'sendMessage');
    assert.deepStrictEqual(
      adminSends.map((c) => String(c.chat_id)).sort(),
      ['9001', '9002'],
      'only bound admins/assigner get Telegram notification',
    );
    const adminMsg = adminSends.find((c) => String(c.chat_id) === '9001');
    const adminText = String(adminMsg?.payload?.text || '');
    for (const part of [DOC, 'U Aung Kyaw', 'YGN-1234', 'Toyota Corolla']) {
      assert.ok(adminText.includes(part), 'admin notification names ' + part);
    }
    assert.ok(adminText.includes('wrong vehicle'), 'admin notification states wrong vehicle');
    assert.ok(!w.captures.some((c) => c.stage === 'READY'), 'No does not start odometer capture');
  });

  await test('old flow Ready No also notifies Administration and uses editable admin wording', async () => {
    const w = createWorld({
      clean: false,
      adminIds: ['adm-bound'],
      userChats: { 'adm-bound': '9001', 'assigner-1': null },
      templates: {
        carWrongVehicleAdminTitle: 'CUSTOM WRONG {doc}',
        carWrongVehicleAdminBody: 'CUSTOM BODY {vehicleNo} {vehicleModel}',
      },
    });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-old-no', 346));
    await flush(40);
    assert.strictEqual(w.tracker.length, 0, 'flag-off Ready uses old flow (no tracker row)');
    const before = w.calls.length;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:no:${ASSIGN}:READY`, 'cb-old-no', 346));
    await flush(60);
    const plain = w.calls
      .slice(before)
      .find((c) => c.method === 'sendMessage' && String(c.chat_id) === CHAT);
    assert.ok(
      plain && !plain.payload.reply_markup && String(plain.payload.text).includes('contact Administration'),
      'old flow sends a plain wrong-vehicle message',
    );
    const admin = w.calls
      .slice(before)
      .find((c) => c.method === 'sendMessage' && String(c.chat_id) === '9001');
    assert.ok(admin, 'admin gets Telegram notification in old flow');
    const text = String(admin.payload.text);
    assert.ok(text.includes('CUSTOM WRONG ' + DOC), 'custom admin title used');
    assert.ok(text.includes('CUSTOM BODY YGN-1234 Toyota Corolla'), 'custom admin body used');
    assert.strictEqual(w.tracker.length, 0, 'still no tracker row in old flow');
  });

  await test('clean mode BACK skips vehicle confirm and opens the End Odometer card directly', async () => {
    const w = createWorld({ seed: { driverNotedAt: READY_AT, driverArrivedAt: READY_AT, startOdoKm: 341799, startOdoAt: READY_AT } });
    w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 7200, state: 'SAVED' });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back', 346));
    await flush(40);
    const sent = w.calls.filter((c) => c.method === 'sendMessage');
    assert.strictEqual(sent.length, 1, 'one End card is sent');
    assert.ok(!JSON.stringify(sent[0].payload).includes('vehconfirm:'), 'no vehicle confirm buttons');
    assert.ok(!JSON.stringify(sent[0].payload).includes('Is this the car'), 'no vehicle confirm question');
    const card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'BACK');
    assert.ok(card, 'BACK leg card tracked');
    assert.strictEqual(card.state, 'ASK_PHOTO');
    assert.strictEqual(w.tracker.filter((r) => r.role === 'LEG_CARD' && r.legStage === 'BACK').length, 1);
    assert.ok(w.calls.some((c) => c.method === 'answerCallbackQuery'));
  });

  await test('old card keeps old BACK flow when flag is ON but no clean READY card exists', async () => {
    const w = createWorld({ seed: { driverNotedAt: READY_AT, driverArrivedAt: READY_AT, startOdoKm: 341799, startOdoAt: READY_AT } });
    // CAR-202612-0086 shape: an old-flow READY input row exists (already deleted), but no READY LEG_CARD row.
    w.addTracker({
      assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT,
      messageId: 7201, state: 'PENDING', cleanupStatus: 'DELETED',
    });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back-legacy', 346));
    await flush(40);
    const sent = w.calls.filter((c) => c.method === 'sendMessage');
    assert.strictEqual(sent.length, 1);
    assert.ok(JSON.stringify(sent[0].payload).includes('vehconfirm:yes:'), 'old mode still asks vehicle confirm');
    assert.strictEqual(w.tracker.filter((r) => r.role === 'LEG_CARD').length, 0, 'old card creates no leg card row');
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:BACK`, 'cb-back-legacy-yes', 346));
    await flush(40);
    const legacyAsk = w.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(legacyAsk && !legacyAsk.payload.reply_markup, 'old flow sends a plain ask message, not a clean leg card');
    assert.ok(!w.tracker.some((r) => r.role === 'LEG_CARD'), 'still no clean leg card row');

    // Finish the old BACK flow through photo + number: it must stay plain-message old mode.
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-legacy', undefined, { message_id: 7401 }));
    await flush(50);
    const photoAsk = w.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(photoAsk && !photoAsk.payload.reply_markup, 'old flow asks for the number with a plain message');
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341800', { message_id: 7402 }));
    await flush(70);
    assert.strictEqual(w.captures.length, 1);
    assert.strictEqual(w.captures[0].stage, 'BACK');
    assert.strictEqual(w.captures[0].km, 341800);
    assert.ok(!w.tracker.some((r) => r.role === 'LEG_CARD'), 'old card never creates a clean leg card row');
    assert.ok(!w.calls.some((c) => c.method === 'editMessageMedia'), 'old card never edits a clean leg card');
    const success = w.calls.filter((c) => c.method === 'sendMessage').at(-1);
    assert.ok(success && /341,800/.test(String(success.payload.text)), 'old success message is sent');
  });

  await test('flag off keeps the old BACK vehicle-confirm message and creates no tracker row', async () => {
    const w = createWorld({
      clean: false,
      seed: { driverNotedAt: READY_AT, driverArrivedAt: READY_AT, startOdoKm: 341799, startOdoAt: READY_AT },
    });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back-old', 346));
    await flush(40);
    const sent = w.calls.filter((c) => c.method === 'sendMessage');
    assert.strictEqual(sent.length, 1);
    assert.ok(JSON.stringify(sent[0].payload).includes('vehconfirm:yes:'), 'old mode still asks vehicle confirm');
    assert.strictEqual(w.tracker.length, 0, 'flag-off flow does not write tracker rows');
  });

  await test('tracker survives restart mid-capture: number edits the same card and deletes photo + number inputs', async () => {
    const w = createWorld({
      seed: { driverNotedAt: READY_AT, driverArrivedAt: READY_AT, startOdoKm: 341799, startOdoAt: READY_AT },
      rejectKm: () => false,
    });
    w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 7200, state: 'SAVED' });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back2', 346));
    await flush(40);
    const card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'BACK');
    assert.ok(card && card.state === 'ASK_PHOTO');
    const cardMsg = card.messageId;

    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-9', undefined, { message_id: 7101 }));
    await flush(50);
    assert.strictEqual(w.tracker.find((r) => r.id === card.id).state, 'ASK_NUMBER');
    assert.ok(w.row.pendingOdoPhoto, 'pending photo persisted to DB/disk');
    assert.ok(w.tracker.some((r) => r.role === 'INPUT' && r.messageId === 7101 && r.cleanupStatus == null));

    // simulate backend restart: brand new TelegramService, same DB/disk/fetch boundary
    const svc2 = w.makeService();
    const beforeSends = w.calls.filter((c) => c.method === 'sendMessage').length;
    await dispatchUpdate(svc2, messageUpdate(CHAT, '341900', { message_id: 7102 }));
    await flush(70);

    assert.strictEqual(w.captures.length, 1);
    assert.strictEqual(w.captures[0].km, 341900);
    assert.strictEqual(w.captures[0].stage, 'BACK');
    const cardAfter = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(cardAfter.state, 'SAVED', 'restarted service reuses the tracked card');
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageMedia' && c.payload.message_id === cardMsg && /End Odometer/.test(String(c.payload.media))),
      'same tracked End card edited to final',
    );
    assert.strictEqual(w.calls.filter((c) => c.method === 'sendMessage').length, beforeSends, 'restart creates no duplicate ask/success card');
    const inputs = w.tracker.filter((r) => r.role === 'INPUT');
    assert.deepStrictEqual(inputs.map((r) => r.messageId).sort((a, b) => a - b), [7101, 7102]);
    assert.ok(inputs.every((r) => r.cleanupStatus === 'DELETED' && r.deletedAt), 'photo from before restart and number after restart both deleted');
    const deleted = w.calls.filter((c) => c.method === 'deleteMessage').map((c) => c.payload.message_id).sort((a, b) => a - b);
    assert.ok(deleted.includes(7101) && deleted.includes(7102));
  });

  await test('driver reminders: one active per type, stage cleanup deletes it, >24h sweep deletes stale rows', async () => {
    const w = createWorld();
    const first = await w.svc.sendDriverReminder({
      assignmentId: ASSIGN, legStage: 'READY', type: 'ODO_PENDING', chatId: CHAT, text: 'nudge 1',
    });
    assert.strictEqual(first, true);
    const rem = w.tracker.find((r) => r.role === 'REMINDER' && r.state === 'ODO_PENDING');
    assert.ok(rem && rem.legStage === 'READY' && rem.cleanupStatus == null, 'reminder tracked');
    const sentBefore = w.calls.filter((c) => c.method === 'sendMessage').length;
    const dup = await w.svc.sendDriverReminder({
      assignmentId: ASSIGN, legStage: 'READY', type: 'ODO_PENDING', chatId: CHAT, text: 'nudge 2',
    });
    assert.strictEqual(dup, false, 'active duplicate blocked');
    assert.strictEqual(w.calls.filter((c) => c.method === 'sendMessage').length, sentBefore, 'no duplicate send');
    assert.strictEqual(w.tracker.filter((r) => r.role === 'REMINDER' && r.cleanupStatus == null).length, 1);

    const ending = await w.svc.sendDriverReminder({
      assignmentId: ASSIGN, type: 'ENDING_SOON', chatId: CHAT, text: 'ending soon',
    });
    assert.strictEqual(ending, true);
    await w.svc.cleanupDriverReminders(ASSIGN, 'READY');
    assert.strictEqual(rem.cleanupStatus, 'DELETED', 'READY reminder cleaned when READY resolves');
    assert.ok(rem.deletedAt);
    const endingRow = w.tracker.find((r) => r.role === 'REMINDER' && r.state === 'ENDING_SOON');
    assert.strictEqual(endingRow.cleanupStatus, null, 'BACK/other reminder stays until its stage resolves');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && c.payload.message_id === rem.messageId));

    const oldMsg = w.addTracker({
      assignmentId: ASSIGN, legStage: null, role: 'REMINDER', kind: 'BOT', chatId: CHAT,
      messageId: 7999, state: 'OVERDUE', createdAt: new Date(Date.now() - 25 * 3600_000),
    });
    const swept = await w.svc.sweepDriverReminders();
    assert.strictEqual(swept, 1, 'one stale reminder swept');
    assert.strictEqual(oldMsg.cleanupStatus, 'DELETED');
    assert.ok(oldMsg.deletedAt);
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && c.payload.message_id === 7999));

    await w.svc.cleanupDriverReminders(ASSIGN, 'BACK');
    assert.strictEqual(endingRow.cleanupStatus, 'DELETED', 'Back resolves remaining reminders');
  });

  await test('undo Back at Office retracts the End card + inputs and the next Back opens a fresh card', async () => {
    const w = createWorld({
      seed: {
        driverNotedAt: READY_AT,
        driverArrivedAt: READY_AT,
        driverBackAtOfficeAt: BACK_AT,
        startOdoKm: 341799,
        startOdoAt: READY_AT,
        endOdoKm: null,
        endOdoAt: null,
        trip: { status: 'STARTED', endMileage: null },
      },
    });
    w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 7200, state: 'SAVED' });
    const cardRow = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 7300, state: 'SAVED',
    });
    const inputRow = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'INPUT', kind: 'USER', chatId: CHAT,
      messageId: 7301, state: 'PENDING',
    });
    // fake undo endpoint prerequisites
    w.prisma.requestDocument.findUnique = async () => ({
      status: 'IN_PROGRESS',
      docNumber: DOC,
      carRequest: {
        assignment: {
          id: ASSIGN,
          requestId: REQ,
          vehicleId: 'veh-1',
          driverId: 'drv-1',
          releasedAt: null,
          driverNotedAt: w.row.driverNotedAt,
          driverArrivedAt: w.row.driverArrivedAt,
          driverBackAtOfficeAt: w.row.driverBackAtOfficeAt,
          startOdoKm: w.row.startOdoKm,
          startOdoAt: w.row.startOdoAt,
          endOdoKm: null,
          endOdoAt: null,
          trip: { status: 'STARTED', endMileage: null },
        },
      },
    });
    w.prisma.auditLog.findFirst = async () => ({
      action: 'DRIVER_RETURNED_OVERRIDE',
      username: 'admin1',
      createdAt: BACK_AT,
      newValue: { manual: true, via: 'admin1', driverBackAtOfficeAt: BACK_AT.toISOString() },
    });
    const res = await w.svc.undoBackAtOffice(REQ, { userId: 'admin-1', username: 'admin1' }, 'mistake');
    assert.strictEqual(res.success, true);
    assert.strictEqual(w.row.driverBackAtOfficeAt, null);
    assert.strictEqual(cardRow.cleanupStatus, 'DELETED');
    assert.strictEqual(cardRow.state, 'UNDONE');
    assert.ok(cardRow.deletedAt, 'End card row marked retracted');
    assert.strictEqual(inputRow.cleanupStatus, 'DELETED');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && c.payload.message_id === 7300));
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && c.payload.message_id === 7301));
    assert.ok(w.audit.some((a) => a.action === 'CAR_BACK_AT_OFFICE_UNDONE'), 'undo audit unchanged');

    const sendsBefore = w.calls.filter((c) => c.method === 'sendMessage').length;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-again', 346));
    await flush(40);
    const fresh = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'BACK' && r.cleanupStatus == null);
    assert.ok(fresh, 'next Back creates a fresh active tracked card');
    assert.notStrictEqual(fresh.id, cardRow.id);
    assert.strictEqual(fresh.state, 'ASK_PHOTO');
    assert.strictEqual(w.calls.filter((c) => c.method === 'sendMessage').length, sendsBefore + 1, 'fresh card sent once');
  });

  await test('edit failure sends a replacement leg card, cleans the old card, and capture still succeeds', async () => {
    let cardId = null;
    const w = createWorld({
      rejectKm: () => false,
      apiOpts: {
        fail: (method, payload) => {
          if (method === 'editMessageText' && cardId != null && Number(payload?.message_id) === Number(cardId)) {
            return 'Bad Request: message to edit not found';
          }
          return undefined;
        },
      },
    });
    const warns = [];
    const logger = (w.svc as any).logger;
    logger.warn = (...args) => { warns.push(args.map(String).join(' ')); };
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-edit-fail', 346));
    await flush(40);
    let card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'READY');
    assert.ok(card && card.state === 'ASK_VEHICLE', 'initial ask card created');
    cardId = card.messageId;
    const sendsBefore = w.calls.filter((c) => c.method === 'sendMessage' && Number(c.chat_id) === Number(CHAT)).length;

    // vehicle Yes edits the card to ASK_PHOTO; the edit fails -> replacement card
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-yes-edit-fail', cardId));
    await flush(60);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'ASK_PHOTO', 'state advances after the failed edit');
    assert.notStrictEqual(card.messageId, cardId, 'tracked row now points at the replacement card');
    assert.strictEqual(w.tracker.filter((r) => r.role === 'LEG_CARD' && r.legStage === 'READY').length, 1, 'still one tracked leg card row');
    const sendsAfter = w.calls.filter((c) => c.method === 'sendMessage' && Number(c.chat_id) === Number(CHAT));
    assert.strictEqual(sendsAfter.length, sendsBefore + 1, 'replacement ask card sent as one new message');
    const replacement = sendsAfter[sendsAfter.length - 1];
    assert.ok(replacement && String(replacement.payload?.text || '').length > 0, 'replacement has ask text');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === Number(cardId)), 'old card cleaned');
    assert.ok(warns.some((m) => /editMessageText failed/.test(m)), 'edit failure logged');

    // capture still completes on the replacement card
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-9', undefined, { message_id: 7001 }));
    await flush(40);
    assert.strictEqual(w.tracker.find((r) => r.id === card.id).state, 'ASK_NUMBER', 'photo continues on the replacement card');
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341860', { message_id: 7002 }));
    await flush(70);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'SAVED', 'capture succeeds after the edit failure');
    assert.strictEqual(w.row.startOdoKm, 341860);
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageMedia' && Number(c.payload.message_id) === Number(card.messageId)),
      'final photo edits the replacement card',
    );
    const inputs = w.tracker.filter((r) => r.role === 'INPUT');
    assert.deepStrictEqual(inputs.map((r) => r.messageId).sort((a, b) => a - b), [7001, 7002]);
    assert.ok(inputs.every((r) => r.cleanupStatus === 'DELETED'), 'inputs still deleted after the failure');
  });

  await test('final photo edit/delete failure sends a replacement photo card, cleans best-effort, and still marks SAVED', async () => {
    let cardId = null;
    const w = createWorld({
      rejectKm: () => false,
      apiOpts: {
        fail: (method, payload) => {
          if (method === 'editMessageMedia' && cardId != null && Number(payload?.message_id) === Number(cardId)) {
            return 'Bad Request: message to edit not found';
          }
          if (method === 'deleteMessage' && cardId != null && Number(payload?.message_id) === Number(cardId)) {
            return 'Bad Request: message to delete not found';
          }
          return undefined;
        },
      },
    });
    const warns = [];
    const logger = (w.svc as any).logger;
    logger.warn = (...args) => { warns.push(args.map(String).join(' ')); };
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-final-fail', 346));
    await flush(40);
    let card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'READY');
    assert.ok(card && card.state === 'ASK_VEHICLE');
    cardId = card.messageId;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-yes-final-fail', cardId));
    await flush(40);
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-9', undefined, { message_id: 7101 }));
    await flush(50);
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341860', { message_id: 7102 }));
    await flush(90);
    card = w.tracker.find((r) => r.id === card.id);
    assert.strictEqual(card.state, 'SAVED', 'capture succeeds and row is SAVED');
    assert.strictEqual(w.row.startOdoKm, 341860, 'odometer captured');
    assert.notStrictEqual(card.messageId, cardId, 'row points at the replacement photo card');
    const photoMsg = w.calls.find((c) => c.method === 'sendPhoto' && Number(c.chat_id) === Number(CHAT));
    assert.ok(photoMsg, 'replacement photo card sent');
    assert.ok(/Start Odometer/.test(String(photoMsg.payload?.caption || '')), 'replacement photo carries the Start caption');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === Number(cardId)), 'old card delete attempted');
    assert.ok(warns.some((m) => /editMessageMedia failed/.test(m)), 'media edit failure logged');
    const inputs = w.tracker.filter((r) => r.role === 'INPUT');
    assert.deepStrictEqual(inputs.map((r) => r.messageId).sort((a, b) => a - b), [7101, 7102]);
    assert.ok(inputs.every((r) => r.cleanupStatus === 'DELETED'), 'inputs cleaned');
  });

  await test('final Start card caption comes from the legStartCaption template', async () => {
    const w = createWorld({
      rejectKm: () => false,
      templates: { legStartCaption: 'START {km} · {docNumber} · {vehicleNo} · {time}' },
    });
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-tpl', 346));
    await flush(40);
    const card = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'READY');
    assert.ok(card && card.state === 'ASK_VEHICLE');
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-yes-tpl', card.messageId));
    await flush(40);
    await dispatchUpdate(w.svc, photoUpdate(CHAT, 'file-9', undefined, { message_id: 7201 }));
    await flush(50);
    await dispatchUpdate(w.svc, messageUpdate(CHAT, '341860', { message_id: 7202 }));
    await flush(80);
    const mediaCall = w.calls.find((c) => c.method === 'editMessageMedia' && Number(c.payload.message_id) === Number(card.messageId));
    assert.ok(mediaCall, 'final photo edited in place');
    const mediaText = String(mediaCall.payload?.media || '');
    assert.ok(/START 341,860 · CAR-202612-0082 · YGN-1234 · /.test(mediaText), 'custom legStartCaption used with filled placeholders: ' + mediaText.slice(0, 180));
  });

  await test('sweepFailedDriverCleanups retries only old FAILED rows and records the outcome', async () => {
    const w = createWorld({
      apiOpts: {
        fail: (method, payload) => {
          if (method === 'deleteMessage' && Number(payload?.message_id) === 8303) return 'Too Many Requests: retry after 5';
          return undefined;
        },
      },
    });
    const old = new Date(Date.now() - 30 * 60_000);
    const fresh = new Date(Date.now() - 60_000);
    const okRow = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8301, state: 'PENDING', cleanupStatus: 'FAILED', cleanupAttemptedAt: old, lastError: 'network' });
    const stuckRow = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'REMINDER', kind: 'BOT', chatId: CHAT, messageId: 8303, state: 'ODO_PENDING', cleanupStatus: 'FAILED', cleanupAttemptedAt: old, lastError: 'network' });
    const recentRow = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8302, state: 'PENDING', cleanupStatus: 'FAILED', cleanupAttemptedAt: fresh, lastError: 'network' });
    const doneRow = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8304, state: 'PENDING', cleanupStatus: 'DELETED', cleanupAttemptedAt: old });
    const resolved = await w.svc.sweepFailedDriverCleanups();
    assert.strictEqual(resolved, 1, 'one old FAILED row resolved');
    assert.strictEqual(okRow.cleanupStatus, 'DELETED', 'old FAILED row retried to DELETED');
    assert.ok(okRow.deletedAt, 'deletedAt recorded');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8301), 'message delete retried');
    assert.strictEqual(stuckRow.cleanupStatus, 'FAILED', 'persistent failure stays FAILED');
    assert.ok(/Too Many Requests/.test(String(stuckRow.lastError || '')), 'lastError updated');
    assert.ok(new Date(stuckRow.cleanupAttemptedAt).getTime() > old.getTime(), 'cleanupAttemptedAt advanced for next retry');
    assert.strictEqual(recentRow.cleanupStatus, 'FAILED', 'recent FAILED row skipped');
    assert.strictEqual(recentRow.cleanupAttemptedAt, fresh, 'recent row untouched');
    assert.ok(!w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8302), 'recent row not retried yet');
    assert.ok(!w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8304), 'already clean row untouched');
  });

  await test('admin capture sync finalizes the active leg card and clears inputs/reminders', async () => {
    const w = createWorld({ rejectKm: () => false });
    w.row.startOdoKm = 341860;
    w.row.startOdoPhoto = 'saved.jpg';
    w.row.driverArrivedAt = READY_AT;
    const card = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8400, state: 'ASK_NUMBER' });
    const input = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8401, state: 'PENDING' });
    const reminder = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'REMINDER', kind: 'BOT', chatId: CHAT, messageId: 8402, state: 'ODO_PENDING', cleanupStatus: null });
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'READY' });
    await w.svc.syncLegCardsAfterCapture(ASSIGN, 'READY', 341860);
    assert.strictEqual(card.state, 'SAVED', 'active card finalized in place');
    assert.strictEqual(card.cleanupStatus, null, 'final card stays visible');
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageText' && Number(c.payload.message_id) === 8400 && /Start Odometer/.test(String(c.payload.text))),
      'final Start caption edits the same card',
    );
    assert.strictEqual(input.cleanupStatus, 'DELETED', 'pending input deleted');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8401));
    assert.strictEqual(reminder.cleanupStatus, 'DELETED', 'stage reminder cleaned');
    assert.strictEqual((w.svc as any).pendingOdo.has(CHAT), false, 'in-memory pending capture cleared');
    const before = w.calls.length;
    await w.svc.syncLegCardsAfterCapture(ASSIGN, 'READY', 341860);
    assert.ok(!w.calls.slice(before).some((c) => c.method === 'editMessageText' || c.method === 'sendMessage'), 'already SAVED card is not touched again');
  });

  await test('auto-close retracts unfinished leg cards, keeps SAVED final cards, and cleans inputs/reminders', async () => {
    const w = createWorld();
    const startCard = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8500, state: 'SAVED' });
    const backCard = w.addTracker({ assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8510, state: 'ASK_PHOTO' });
    const backInput = w.addTracker({ assignmentId: ASSIGN, legStage: 'BACK', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8511, state: 'PENDING' });
    const reminder = w.addTracker({ assignmentId: ASSIGN, legStage: 'BACK', role: 'REMINDER', kind: 'BOT', chatId: CHAT, messageId: 8512, state: 'ODO_PENDING', cleanupStatus: null });
    await w.svc.retractOpenDriverLegCards(ASSIGN);
    assert.strictEqual(startCard.state, 'SAVED', 'final Start card untouched');
    assert.strictEqual(startCard.cleanupStatus, null, 'final Start card stays visible');
    assert.ok(!w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8500), 'final card not deleted');
    assert.strictEqual(backCard.state, 'UNDONE', 'unfinished BACK card retracted');
    assert.strictEqual(backCard.cleanupStatus, 'DELETED');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8510));
    assert.strictEqual(backInput.cleanupStatus, 'DELETED', 'tracked input deleted');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8511));
    assert.strictEqual(reminder.cleanupStatus, 'DELETED', 'reminder cleaned');
  });

  await test('admin BACK capture still finalizes and cleans after the READY card was retracted', async () => {
    const w = createWorld({ rejectKm: () => false });
    w.row.startOdoKm = 341799;
    w.row.endOdoKm = 341900;
    w.row.endOdoAt = BACK_AT;
    w.row.driverBackAtOfficeAt = BACK_AT;
    const retractedReady = w.addTracker({
      assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8600, state: 'UNDONE', cleanupStatus: 'DELETED',
    });
    const input = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'INPUT', kind: 'USER', chatId: CHAT,
      messageId: 8601, state: 'PENDING',
    });
    const reminder = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'REMINDER', kind: 'BOT', chatId: CHAT,
      messageId: 8602, state: 'ODO_PENDING', cleanupStatus: null,
    });
    w.row.pendingOdoStage = 'BACK';
    w.row.pendingOdoAt = new Date();
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'BACK' });
    await w.svc.syncLegCardsAfterCapture(ASSIGN, 'BACK', 341900);
    assert.strictEqual(retractedReady.cleanupStatus, 'DELETED', 'retracted READY card untouched');
    assert.strictEqual(input.cleanupStatus, 'DELETED', 'BACK input cleaned after READY retraction');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8601));
    assert.strictEqual(reminder.cleanupStatus, 'DELETED', 'BACK reminder cleaned after READY retraction');
    assert.strictEqual((w.svc as any).pendingOdo.has(CHAT), false, 'pending capture cleared');
    const endCard = w.tracker.find((r) => r.role === 'LEG_CARD' && r.legStage === 'BACK' && r.cleanupStatus == null);
    assert.ok(endCard, 'final End card row created');
    assert.strictEqual(endCard.state, 'SAVED');
    assert.ok(
      w.calls.some((c) => c.method === 'sendMessage' && Number(c.chat_id) === Number(CHAT) && /End Odometer/.test(String(c.payload.text))),
      'final End card sent',
    );
  });

  await test('old-flow desk capture clears pending capture and resolves reminders without creating a card', async () => {
    const w = createWorld({ clean: false });
    w.row.pendingOdoStage = 'BACK';
    w.row.pendingOdoKm = 341900;
    w.row.pendingOdoAt = new Date();
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'BACK' });
    const reminder = w.addTracker({ assignmentId: ASSIGN, legStage: 'BACK', role: 'REMINDER', kind: 'BOT', chatId: CHAT, messageId: 8660, state: 'ODO_PENDING', cleanupStatus: null });
    await w.svc.syncLegCardsAfterCapture(ASSIGN, 'BACK', 341900);
    assert.strictEqual((w.svc as any).pendingOdo.has(CHAT), false, 'stale armed capture cleared even when clean cards are off');
    assert.strictEqual(w.row.pendingOdoStage, null, 'DB pending stage cleared');
    assert.strictEqual(w.row.pendingOdoKm, null, 'DB pending km cleared');
    assert.strictEqual(reminder.cleanupStatus, 'DELETED', 'stage reminder cleaned even when clean cards are off');
    assert.strictEqual(w.tracker.filter((r) => r.role === 'LEG_CARD').length, 0, 'old flow creates no leg card');
  });

  await test('auto-close clears an armed pending capture (memory + DB columns), also when clean cards are off', async () => {
    const w = createWorld();
    w.row.pendingOdoStage = 'BACK';
    w.row.pendingOdoKm = 341900;
    w.row.pendingOdoAt = new Date();
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'BACK' });
    await w.svc.retractOpenDriverLegCards(ASSIGN);
    assert.strictEqual((w.svc as any).pendingOdo.has(CHAT), false, 'memory pending cleared on auto-close');
    assert.strictEqual(w.row.pendingOdoStage, null, 'DB pending stage cleared');
    assert.strictEqual(w.row.pendingOdoKm, null, 'DB pending km cleared');
    assert.strictEqual(w.row.pendingOdoAt, null, 'DB pending timestamp cleared');

    const off = createWorld({ clean: false });
    off.row.pendingOdoStage = 'READY';
    off.row.pendingOdoAt = new Date();
    (off.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'READY' });
    const offReminder = off.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'REMINDER', kind: 'BOT', chatId: CHAT, messageId: 8661, state: 'ODO_PENDING', cleanupStatus: null });
    await off.svc.retractOpenDriverLegCards(ASSIGN);
    assert.strictEqual((off.svc as any).pendingOdo.has(CHAT), false, 'flag-off auto-close also clears memory pending');
    assert.strictEqual(off.row.pendingOdoStage, null, 'flag-off auto-close also clears DB pending');
    assert.strictEqual(offReminder.cleanupStatus, 'DELETED', 'flag-off auto-close also cleans reminders');
  });
  await test('auto-close retracts only unfinished same-stage rows and keeps a SAVED card in that stage', async () => {
    const w = createWorld();
    const savedBack = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8610, state: 'SAVED',
    });
    const openBack = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8611, state: 'ASK_PHOTO',
    });
    const input = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'INPUT', kind: 'USER', chatId: CHAT,
      messageId: 8612, state: 'PENDING',
    });
    await w.svc.retractOpenDriverLegCards(ASSIGN);
    assert.strictEqual(savedBack.state, 'SAVED', 'SAVED card keeps its state');
    assert.strictEqual(savedBack.cleanupStatus, null, 'SAVED card stays visible');
    assert.ok(!w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8610), 'SAVED card message not deleted');
    assert.strictEqual(openBack.state, 'UNDONE', 'unfinished duplicate card retracted');
    assert.strictEqual(openBack.cleanupStatus, 'DELETED');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8611));
    assert.strictEqual(input.cleanupStatus, 'DELETED', 'same-stage input still cleaned');
  });

  await test('sweepFailedDriverCleanups retries FAILED rows with null cleanupAttemptedAt', async () => {
    const w = createWorld();
    const legacy = w.addTracker({
      assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT,
      messageId: 8710, state: 'PENDING', cleanupStatus: 'FAILED', cleanupAttemptedAt: null, lastError: 'legacy',
    });
    const resolved = await w.svc.sweepFailedDriverCleanups();
    assert.strictEqual(resolved, 1, 'null-attempted row picked up');
    assert.strictEqual(legacy.cleanupStatus, 'DELETED');
    assert.ok(legacy.deletedAt);
    assert.ok(legacy.cleanupAttemptedAt instanceof Date, 'attempt time stamped after retry');
  });

  await test('sweepFailedDriverCleanups: permanent failures become terminal and do not block later rows', async () => {
    const blocked = new Set([8701, 8702, 8703]);
    const w = createWorld({
      apiOpts: {
        fail: (method, payload) => {
          const id = Number(payload?.message_id);
          if (method === 'deleteMessage' && blocked.has(id)) return 'Bad Request: chat not found';
          return undefined;
        },
      },
    });
    const old = new Date(Date.now() - 30 * 60_000);
    const mk = (id, at) => w.addTracker({
      assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT,
      messageId: id, state: 'PENDING', cleanupStatus: 'FAILED', cleanupAttemptedAt: at, lastError: 'old',
    });
    const perm1 = mk(8701, old);
    const perm2 = mk(8702, old);
    const perm3 = mk(8703, old);
    const newer = mk(8704, new Date(Date.now() - 20 * 60_000));

    const first = await w.svc.sweepFailedDriverCleanups({ limit: 2, minAgeMs: 0 });
    assert.strictEqual(first, 0, 'permanent failures are not counted as resolved');
    assert.strictEqual(perm1.cleanupStatus, 'FAILED_PERMANENT', 'non-retryable failure marked terminal');
    assert.strictEqual(perm2.cleanupStatus, 'FAILED_PERMANENT', 'non-retryable failure marked terminal');
    assert.strictEqual(perm3.cleanupStatus, 'FAILED', 'batch limit leaves the next row for later');
    assert.strictEqual(newer.cleanupStatus, 'FAILED', 'newer row not in first batch');

    const callsBefore = w.calls.filter((c) => c.method === 'deleteMessage').length;
    const second = await w.svc.sweepFailedDriverCleanups({ limit: 2, minAgeMs: 0 });
    assert.strictEqual(second, 1, 'next batch reaches the remaining rows and resolves the retryable one');
    assert.strictEqual(perm3.cleanupStatus, 'FAILED_PERMANENT', 'remaining permanent row terminal');
    assert.strictEqual(newer.cleanupStatus, 'DELETED', 'newer retryable row is resolved');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8704), 'newer row deleted');

    const third = await w.svc.sweepFailedDriverCleanups({ limit: 2, minAgeMs: 0 });
    assert.strictEqual(third, 0, 'no rows left to retry');
    const afterThird = w.calls.filter((c) => c.method === 'deleteMessage').length;
    assert.strictEqual(afterThird, callsBefore + 2, 'terminal rows are never retried again');
  });

  await test('a permanent Telegram cleanup failure is stored terminal, not as retryable FAILED', async () => {
    const w = createWorld({
      apiOpts: {
        fail: (method, payload) =>
          method === 'deleteMessage' && Number(payload?.message_id) === 8620 ? 'Bad Request: chat not found' : undefined,
      },
    });
    const backCard = w.addTracker({
      assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT,
      messageId: 8620, state: 'ASK_PHOTO',
    });
    await w.svc.retractOpenDriverLegCards(ASSIGN);
    assert.strictEqual(backCard.cleanupStatus, 'FAILED_PERMANENT');
    const before = w.calls.filter((c) => c.method === 'deleteMessage').length;
    const n = await w.svc.sweepFailedDriverCleanups({ limit: 50, minAgeMs: 0 });
    assert.strictEqual(n, 0, 'terminal row not selected by the sweep');
    assert.strictEqual(w.calls.filter((c) => c.method === 'deleteMessage').length, before, 'terminal row not retried');
  });

  await test('auto-close before READY is saved retracts READY + BACK unsaved cards, inputs, reminders and pending capture; SAVED rows stay', async () => {
    const w = createWorld();
    const savedReady = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8630, state: 'SAVED' });
    const openReady = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8631, state: 'ASK_VEHICLE' });
    const savedBack = w.addTracker({ assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8632, state: 'SAVED' });
    const openBack = w.addTracker({ assignmentId: ASSIGN, legStage: 'BACK', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8633, state: 'ASK_PHOTO' });
    const readyInput = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8634, state: 'PENDING' });
    const backInput = w.addTracker({ assignmentId: ASSIGN, legStage: 'BACK', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8635, state: 'PENDING' });
    const reminder = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'REMINDER', kind: 'BOT', chatId: CHAT, messageId: 8636, state: 'ODO_PENDING', cleanupStatus: null });
    w.row.pendingOdoStage = 'READY';
    w.row.pendingOdoKm = 341860;
    w.row.pendingOdoAt = new Date();
    (w.svc as any).pendingOdo.set(CHAT, { assignmentId: ASSIGN, stage: 'READY' });
    await w.svc.retractOpenDriverLegCards(ASSIGN);
    for (const saved of [savedReady, savedBack]) {
      assert.strictEqual(saved.state, 'SAVED', 'SAVED card keeps its state');
      assert.strictEqual(saved.cleanupStatus, null, 'SAVED card stays visible');
    }
    assert.ok(!w.calls.some((c) => c.method === 'deleteMessage' && [8630, 8632].includes(Number(c.payload.message_id))), 'SAVED cards not deleted');
    assert.strictEqual(openReady.state, 'UNDONE', 'unsaved READY card retracted');
    assert.strictEqual(openReady.cleanupStatus, 'DELETED');
    assert.strictEqual(openBack.state, 'UNDONE', 'unsaved BACK card retracted');
    assert.strictEqual(openBack.cleanupStatus, 'DELETED');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8631), 'READY card message deleted');
    assert.ok(w.calls.some((c) => c.method === 'deleteMessage' && Number(c.payload.message_id) === 8633), 'BACK card message deleted');
    assert.strictEqual(readyInput.cleanupStatus, 'DELETED', 'READY input cleaned');
    assert.strictEqual(backInput.cleanupStatus, 'DELETED', 'BACK input cleaned');
    assert.strictEqual(reminder.cleanupStatus, 'DELETED', 'reminder cleaned');
    assert.strictEqual((w.svc as any).pendingOdo.has(CHAT), false, 'pending capture cleared');
    assert.strictEqual(w.row.pendingOdoStage, null, 'DB pending stage cleared');
    assert.strictEqual(w.row.pendingOdoKm, null, 'DB pending km cleared');
  });

  await test('sibling sync clears a DB-only pending capture, inputs and reminders without sending a fresh final card', async () => {
    const w = createWorld();
    const input = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'INPUT', kind: 'USER', chatId: CHAT, messageId: 8641, state: 'PENDING' });
    const reminder = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'REMINDER', kind: 'BOT', chatId: CHAT, messageId: 8642, state: 'ODO_PENDING', cleanupStatus: null });
    w.row.pendingOdoStage = 'READY';
    w.row.pendingOdoKm = 341860;
    w.row.pendingOdoAt = new Date();
    await w.svc.syncLegCardsAfterCapture(ASSIGN, 'READY', 341860, { requireExistingCard: true });
    assert.strictEqual(w.row.pendingOdoStage, null, 'sibling DB pending stage cleared');
    assert.strictEqual(w.row.pendingOdoKm, null, 'sibling DB pending km cleared');
    assert.strictEqual(w.row.pendingOdoAt, null, 'sibling DB pending timestamp cleared');
    assert.strictEqual(input.cleanupStatus, 'DELETED', 'sibling input cleaned');
    assert.strictEqual(reminder.cleanupStatus, 'DELETED', 'sibling reminder cleaned');
    assert.strictEqual(w.tracker.filter((r) => r.role === 'LEG_CARD').length, 0, 'no leg card created for a partner without one');
    assert.ok(!w.calls.some((c) => c.method === 'sendMessage' && /Start Odometer/.test(String(c.payload.text || ''))), 'no unsolicited final card');
  });

  await test('sibling sync finalizes an existing partner leg card after the shared reading is copied', async () => {
    const w = createWorld();
    w.row.startOdoKm = 341860;
    w.row.startOdoPhoto = 'saved.jpg';
    w.row.driverArrivedAt = READY_AT;
    const card = w.addTracker({ assignmentId: ASSIGN, legStage: 'READY', role: 'LEG_CARD', kind: 'BOT', chatId: CHAT, messageId: 8650, state: 'ASK_NUMBER' });
    await w.svc.syncLegCardsAfterCapture(ASSIGN, 'READY', 341860, { requireExistingCard: true });
    assert.strictEqual(card.state, 'SAVED', 'existing partner card finalized');
    assert.ok(
      w.calls.some((c) => c.method === 'editMessageText' && Number(c.payload.message_id) === 8650 && /Start Odometer/.test(String(c.payload.text))),
      'partner final Start card edited in place',
    );
  });

  await test('wiring: desk capture, auto-close and failed-cleanup cron call the new hooks', () => {
    const fs = require('fs');
    const path = require('path');
    const dir = path.join(__dirname, '..', 'src');
    const cars = fs.readFileSync(path.join(dir, 'cars', 'cars.service.ts'), 'utf8');
    assert.ok(cars.includes('actor?.userId && typeof (this.telegram as any)?.syncLegCardsAfterCapture'), 'captureOdometer guards desk actor before sync');
    assert.ok(cars.includes('syncLegCardsAfterCapture(assignmentId, stage, km)'), 'captureOdometer calls syncLegCardsAfterCapture for desk actors');
    assert.ok(cars.includes('syncLegCardsAfterCapture(s.id, stage, km, { requireExistingCard: true })'), 'captureOdometer syncs shared-ride sibling assignments');
    assert.ok(cars.includes('finishKiloGate(s.id, stage, { username: actor.username })'), 'captureOdometer stamps shared-ride sibling stage without desk userId');
    const rem = fs.readFileSync(path.join(dir, 'cars', 'trip-reminders.service.ts'), 'utf8');
    assert.ok(rem.includes('retractOpenDriverLegCards'), 'releaseExpired calls retractOpenDriverLegCards');
    assert.ok(rem.includes('sweepFailedDriverCleanups'), 'cron calls sweepFailedDriverCleanups');
    assert.ok(/@Cron\('0 \*\/15 \* \* \* \*'\)[\s\S]{0,200}retryFailedDriverCleanups/.test(rem), 'failed-cleanup retry has a 15-minute cron');
  });

  console.log(`\ndriver-leg-card-clean-flow: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('Failures:\n' + failures.map((f) => ' - ' + f).join('\n'));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
