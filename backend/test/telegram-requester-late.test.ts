/**
 * Cancelled trips close the driver's card (no live buttons left under a trip
 * that no longer exists), the notice says WHO cancelled it, and the requester
 * can report a short delay (⏰ ၁၅/၃၀ မိနစ်) from the "car is ready" message.
 *
 * Mock Prisma + stubbed bot API, REAL TelegramService.notifyStage /
 * notifyDriverOfCancellation / handleRequesterDelay (through handleUpdate).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-requester-late.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-requester-late-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, withTelegramConfig } = require('./telegram-harness');

const DRIVER_CHAT = '4242';
const REQ_CHAT = '9191';
const ASSIGN = 'a-late';

type Row = Record<string, any>;

function assignmentRow(over: Row = {}): Row {
  const base: Row = {
    id: ASSIGN,
    requestId: 'r-1',
    driverId: 'd-1',
    vehicleId: 'v-1',
    assignedById: 'u-1',
    telegramMessageId: '777',
    assignedAt: new Date('2026-12-07T02:00:00Z'),
    releasedAt: null,
    driverNotedAt: new Date('2026-12-07T02:05:00Z'),
    driverArrivedAt: new Date('2026-12-07T02:10:00Z'),
    driverBackAtOfficeAt: null,
    estimatedReturnAt: null,
    startOdoKm: 1000,
    endOdoKm: null,
    driver: { id: 'd-1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT },
    vehicle: { id: 'v-1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace', status: 'IN_USE' },
    carRequest: {
      destination: 'Head Office',
      pickupLocation: 'Chan Yin',
      startDate: new Date('2026-12-07T02:30:00Z'),
      endDate: new Date('2026-12-07T04:30:00Z'),
      timeSlot: 'CUSTOM_HOURS',
      purpose: 'Meeting',
      specialRequest: 'ပစ္စည်းသယ်မည်',
      sharedTripId: null,
      passengers: 2,
    },
    request: {
      id: 'r-1',
      docNumber: 'CAR-202612-0001',
      status: 'IN_PROGRESS',
      requesterId: 'rq-1',
      requester: { fullName: 'Daw Hla', telegramChatId: REQ_CHAT, employee: { phone: '09-123' } },
    },
  };
  return { ...base, ...over };
}

function build(row: Row = assignmentRow(), opts: { adminIds?: string[] } = {}) {
  const calls: Row[] = [];
  const audits: Row[] = [];
  const notes: Row[] = [];
  const created: Row[] = [];
  const writes: string[] = [];
  const writeArgs: Row[] = [];
  const prisma: any = {
    carAssignment: {
      findFirst: async () => row,
      findUnique: async () => row,
      update: async (args: Row) => {
        writes.push('carAssignment.update');
        writeArgs.push(args);
        // like a real DB write: the requester-ready stamp must land on the row
        // so the second send attempt (kilo confirm) sees it and stays silent
        Object.assign(row, args.data ?? {});
        return row;
      },
    },
    user: {
      findUnique: async (args: any) => ({
        telegramChatId: args?.where?.id === 'rq-1' ? REQ_CHAT : 'admin-chat',
      }),
    },
    notification: {
      create: async (args: any) => {
        created.push(args?.data);
        return args?.data;
      },
      createMany: async (args: any) => {
        notes.push(...(args?.data ?? []));
        return { count: (args?.data ?? []).length };
      },
    },
    systemSetting: { findMany: async () => [], findUnique: async () => null },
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
  return { svc, calls, audits, notes, created, writes, writeArgs };
}

const tap = (svc: any, data: string, from: string, messageId = 900) =>
  dispatchUpdate(svc, callbackUpdate(from, data, `cb-${data}`, messageId));

(async () => {
  console.log('telegram-requester-late');

  await test('cancel closes the driver card: no live buttons, ❌ banner, reason', async () => {
    const { svc, calls, audits } = build();
    await svc.notifyDriverOfCancellation('r-1', 'CAR-202612-0001', 'ကား ပျက်သွား', 'administration');

    const edit = calls.find((c) => c.method === 'editMessageText');
    assert(edit, 'the driver card was edited');
    assert.strictEqual(String(edit.chat_id), DRIVER_CHAT);
    assert.strictEqual(edit.message_id, 777);
    assert.deepStrictEqual(edit.reply_markup, { inline_keyboard: [] }, 'buttons dropped');
    assert(edit.text.includes('ပယ်ဖျက်လိုက်ပါပြီ'), 'banner present');
    assert(edit.text.includes('CAR-202612-0001'), 'doc number kept');
    assert(edit.text.includes('Administration က ပယ်ဖျက်လိုက်သည်'), 'admin wording');
    assert(edit.text.includes('ကား ပျက်သွား'), 'reason kept');
    assert(edit.text.includes('YC-1234'), 'the card still shows which car was freed');
    // the card already carries the notice — a second plain message would duplicate it
    assert(!calls.some((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT));

    const audit = audits.find((a) => a.action === 'TELEGRAM_DRIVER_CANCEL_NOTIFIED');
    assert(audit, 'audit written');
    assert.strictEqual(audit.newValue.origin, 'administration');
    assert.strictEqual(audit.newValue.cardClosed, true);
  });

  await test('a requester-cancelled trip does not blame Administration', async () => {
    const { svc, calls } = build();
    await svc.notifyDriverOfCancellation('r-1', 'CAR-202612-0001', undefined, 'requester');
    const edit = calls.find((c) => c.method === 'editMessageText');
    assert(edit.text.includes('တောင်းခံသူ ကိုယ်တိုင် ပယ်ဖျက်လိုက်သည်'), 'requester wording');
    assert(!edit.text.includes('Administration'), 'no Administration blame');
  });

  await test('no card to close → plain notice, origin still correct', async () => {
    const { svc, calls } = build(assignmentRow({ telegramMessageId: null }));
    await svc.notifyDriverOfCancellation('r-1', 'CAR-202612-0001', 'မလိုအပ်တော့ပါ', 'requester');
    assert(!calls.some((c) => c.method === 'editMessageText'), 'nothing to edit');
    const msg = calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert(msg, 'driver still told');
    assert(msg.text.includes('was cancelled by the requester'), 'english origin line');
    assert(msg.text.includes('မလိုအပ်တော့ပါ'), 'reason shown');
  });

  await test('Ready puts ⏰ 15/30 buttons on the requester’s ready message', async () => {
    const row = assignmentRow({ driverArrivedAt: null, requesterEtaCardSentAt: new Date() });
    const { svc, calls, created, notes } = build(row);
    await svc.manualAck(ASSIGN, 'arrived', { userId: 'u-1', username: 'admin' });

    const toReq = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT);
    assert.strictEqual(toReq.length, 1, 'exactly one ready message (no mirror duplicate)');
    const datas = toReq[0].reply_markup.inline_keyboard.flat().map((b: Row) => b.callback_data);
    assert.deepStrictEqual(datas, [`rlate:15:${ASSIGN}`, `rlate:30:${ASSIGN}`]);
    assert(toReq[0].text.includes('ကား အသင့်ဖြစ်ပါပြီ'), 'ready wording');
    assert(
      toReq[0].reply_markup.inline_keyboard.flat().some((b: Row) => b.text.includes('၁၅')),
      'the 15-minute button is labelled',
    );

    assert(
      created.some((n) => n.type === 'CAR_DRIVER_ARRIVED' && n.userId === 'rq-1'),
      'in-app bell still rings for the requester',
    );
    assert(
      notes.some((n) => n.type === 'CAR_DRIVER_ARRIVED' && n.userId === 'adm-1'),
      'Administration still hears Ready',
    );
  });

  await test('⏰ 15 tap: driver told to wait, admin notified, card confirmed', async () => {
    const { svc, calls, notes, audits, writes, writeArgs } = build();
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);

    const toDriver = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert.strictEqual(toDriver.length, 1, 'one message to the driver');
    assert(toDriver[0].text.includes('15 မိနစ်'), 'minutes in the driver message');
    assert(toDriver[0].text.includes('CAR-202612-0001'), 'which trip');
    assert(toDriver[0].text.includes('Daw Hla'), 'who is late');

    assert(
      notes.some((n) => n.type === 'CAR_ETA_SET' && n.userId === 'adm-1' && n.title.includes('15 min late')),
      'Administration bell + telegram',
    );

    const edit = calls.find((c) => c.method === 'editMessageText' && c.message_id === 900);
    assert(edit, 'the tapped card is repainted');
    assert.strictEqual(String(edit.chat_id), REQ_CHAT);
    assert.deepStrictEqual(edit.reply_markup, { inline_keyboard: [] }, 'buttons drop away');
    assert(edit.text.includes('15 မိနစ် နောက်ကျမည်'), 'confirmation on the card');

    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert(cb.text.includes('15 မိနစ်'), 'toast confirms');

    const audit = audits.find((a) => a.action === 'CAR_REQUESTER_DELAY_REPORTED');
    assert(audit, 'audited');
    assert.strictEqual(audit.newValue.minutes, 15);
    assert.strictEqual(audit.newValue.docNumber, 'CAR-202612-0001');
    assert.strictEqual(audit.newValue.persisted, 'carAssignment.requesterDelayUntil');

    // the wait is PERSISTED on the assignment (the Car Panel + every conflict
    // check read it), but the PLAN is untouched: the booking window stays
    // Administration's call (＋30 / ＋1h).
    assert.strictEqual(writes.length, 1, 'exactly one persistence write');
    const w = writeArgs[0];
    assert.strictEqual(w.where.id, ASSIGN);
    assert.strictEqual(w.data.requesterDelayMinutes, 15, 'the tapped option is kept');
    const aheadMin = (new Date(w.data.requesterDelayUntil).getTime() - Date.now()) / 60_000;
    assert(aheadMin > 14 && aheadMin <= 15, `requesterDelayUntil ≈ +15 min (got ${aheadMin.toFixed(1)})`);
    // the panel's asked time is stamped, not derived: first tap → ask ≈ now,
    // and until − asked is the tapped option
    assert(w.data.requesterDelayAskedAt, 'the first ask time is persisted');
    const askedDeltaMin = Math.abs(new Date(w.data.requesterDelayAskedAt).getTime() - Date.now()) / 60_000;
    assert(askedDeltaMin < 1, `requesterDelayAskedAt ≈ now (off by ${askedDeltaMin.toFixed(2)} min)`);
    const askedToUntil = (new Date(w.data.requesterDelayUntil).getTime() - new Date(w.data.requesterDelayAskedAt).getTime()) / 60_000;
    assert(Math.abs(askedToUntil - 15) < 0.05, `until − asked = tapped 15 (got ${askedToUntil.toFixed(2)})`);
  });

  await test('⏰ repeat tap stacks on the pending wait (max(current, now) base)', async () => {
    const promised = new Date(Date.now() + 20 * 60_000);
    const row = assignmentRow({ requesterDelayUntil: promised, requesterDelayMinutes: 15 });
    const { svc, calls, writes, writeArgs } = build(row);
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);

    assert.strictEqual(writes.length, 1, 'the extended wait is persisted');
    const until = new Date(writeArgs[0].data.requesterDelayUntil);
    assert.strictEqual(writeArgs[0].data.requesterDelayMinutes, 15, 'the tapped option is kept');
    const aheadMin = (until.getTime() - Date.now()) / 60_000;
    assert(aheadMin > 34 && aheadMin <= 36, `promised +15 ≈ +35 min, not now + 15 (got ${aheadMin.toFixed(1)})`);
    const toDriver = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert.strictEqual(toDriver.length, 1, 'driver told the new wait');
    assert(toDriver[0].text.includes('15 မိနစ်'), 'minutes in the driver message');
  });

  await test('⏰ stacked tap keeps the FIRST ask time (panel asked ≠ until − minutes)', async () => {
    // first tap 5 min ago (+15, still pending); repeat tap stacks +15 on top.
    // until grows to firstAsked + 30, so until − minutes (= firstAsked + 15)
    // would read 15 min LATER than the real first ask — only the stamped
    // column keeps the panel honest.
    const firstAsked = new Date(Date.now() - 5 * 60_000);
    const promised = new Date(firstAsked.getTime() + 15 * 60_000);
    const row = assignmentRow({ requesterDelayUntil: promised, requesterDelayMinutes: 15, requesterDelayAskedAt: firstAsked });
    const { svc, writes, writeArgs } = build(row);
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);

    assert.strictEqual(writes.length, 1, 'the extended wait is persisted');
    const w = writeArgs[0].data;
    assert.strictEqual(new Date(w.requesterDelayAskedAt).getTime(), firstAsked.getTime(), 'the first ask is kept, not reset to now');
    const until = new Date(w.requesterDelayUntil);
    assert.strictEqual(until.getTime() - promised.getTime(), 15 * 60_000, 'stacked on the pending until');
    const legacyAsked = new Date(until.getTime() - 15 * 60_000);
    assert(legacyAsked.getTime() > firstAsked.getTime(), 'until − minutes reads inside the wait (the old panel bug)');
    const totalWait = (until.getTime() - firstAsked.getTime()) / 60_000;
    assert(Math.abs(totalWait - 30) < 0.05, `total promised from first ask = 30 (got ${totalWait.toFixed(2)})`);
  });

  await test('⏰ tap after the pending wait expired resets the ask time to now', async () => {
    const oldAsked = new Date(Date.now() - 90 * 60_000);
    const promised = new Date(oldAsked.getTime() + 15 * 60_000); // long past
    const row = assignmentRow({ requesterDelayUntil: promised, requesterDelayMinutes: 15, requesterDelayAskedAt: oldAsked });
    const { svc, writes, writeArgs } = build(row);
    await tap(svc, `rlate:30:${ASSIGN}`, REQ_CHAT);

    assert.strictEqual(writes.length, 1, 'the new wait is persisted');
    const w = writeArgs[0].data;
    const askedDeltaMin = Math.abs(new Date(w.requesterDelayAskedAt).getTime() - Date.now()) / 60_000;
    assert(askedDeltaMin < 1, `fresh ask ≈ now, not the expired ask (off by ${askedDeltaMin.toFixed(2)} min)`);
    const aheadMin = (new Date(w.requesterDelayUntil).getTime() - Date.now()) / 60_000;
    assert(aheadMin > 29 && aheadMin <= 30, `fresh until ≈ now + 30 (got ${aheadMin.toFixed(1)})`);
  });

  await test('⏰ stacked tap on a pre-column row stamps an ask time instead of keeping null', async () => {
    const promised = new Date(Date.now() + 10 * 60_000);
    const row = assignmentRow({ requesterDelayUntil: promised, requesterDelayMinutes: 15 });
    const { svc, writes, writeArgs } = build(row);
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);

    assert.strictEqual(writes.length, 1, 'the extended wait is persisted');
    const w = writeArgs[0].data;
    assert(w.requesterDelayAskedAt, 'an ask time is stamped (legacy rows have none)');
    const askedDeltaMin = Math.abs(new Date(w.requesterDelayAskedAt).getTime() - Date.now()) / 60_000;
    assert(askedDeltaMin < 1, `ask ≈ now (off by ${askedDeltaMin.toFixed(2)} min)`);
  });

  await test('⏰ repeat tap leaves the driver ETA and the booking window untouched', async () => {
    const promised = new Date(Date.now() + 20 * 60_000);
    const row = assignmentRow({ requesterDelayUntil: promised, requesterDelayMinutes: 15 });
    const { svc, writes, writeArgs } = build(row);
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);

    assert.strictEqual(writes.length, 1, 'exactly one persistence write');
    const w = writeArgs[0];
    assert.strictEqual(w.data.estimatedReturnAt, undefined, 'the driver ETA column is not touched');
    assert.strictEqual(w.data.endDate, undefined, 'the booking window is not changed');
  });

  await test('a stranger’s tap changes nothing', async () => {
    const { svc, calls, notes } = build();
    await tap(svc, `rlate:30:${ASSIGN}`, '3131');
    assert(!calls.some((c) => c.method === 'sendMessage'), 'no message sent');
    assert(!calls.some((c) => c.method === 'editMessageText'), 'no card edited');
    assert.strictEqual(notes.length, 0, 'no admin notification');
    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert(cb.text.includes('ခွင့်ပြုချက်'), 'refused politely');
  });

  await test('an ARMED Ready capture does not accept the delay yet (start odometer not accepted)', async () => {
    // New rule: the Ready tap only arms the odometer capture and sends no
    // requester card. The delay is accepted only after the start odometer
    // (photo + number) is accepted and driverArrivedAt is stamped.
    const row = assignmentRow({ driverArrivedAt: null, startOdoKm: null, pendingOdoStage: 'READY' });
    const { svc, calls, writes } = build(row);
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);

    assert.strictEqual(writes.length, 0, 'nothing recorded');
    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert(cb.text.includes('ရောက်ပြီးမှ'), 'the car has not arrived yet');
  });

  await test('before the Ready tap the delay is still refused', async () => {
    const row = assignmentRow({ driverArrivedAt: null, startOdoKm: null, pendingOdoStage: null });
    const { svc, calls, writes } = build(row);
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);
    assert.strictEqual(writes.length, 0, 'nothing recorded');
    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert(cb.text.includes('ရောက်ပြီးမှ'), 'the car has not arrived yet');
  });

  await test('a released booking says "released", not "closed"', async () => {
    const { svc, calls } = build(assignmentRow({ releasedAt: new Date() }));
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);
    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert(cb.text.includes('ပြန်လွှတ်ပြီးပါပြီ'), 'told the booking was released');
  });

  await test('the Ready tap sends no requester card — the accepted odometer sends it once', async () => {
    const armed = assignmentRow({ driverArrivedAt: null, startOdoKm: null, pendingOdoStage: 'READY', requesterEtaCardSentAt: new Date() });
    const { svc, calls } = build(armed);
    await dispatchUpdate(svc, callbackUpdate(DRIVER_CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-veh', 777)); // the tap arms the capture only
    const before = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT);
    assert.strictEqual(before.length, 0, 'no ready card before the start odometer is accepted');
    await svc.finishKiloGate(ASSIGN, 'READY'); // the kilo gate completes
    const toReq = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT);
    assert.strictEqual(toReq.length, 1, 'one card when the start odometer is accepted');
    const datas = toReq[0].reply_markup.inline_keyboard.flat().map((b: Row) => b.callback_data);
    assert.deepStrictEqual(datas, [`rlate:15:${ASSIGN}`, `rlate:30:${ASSIGN}`]);
  });

  await test('a finished trip refuses the delay', async () => {
    const base = assignmentRow();
    const { svc, calls } = build(assignmentRow({ request: { ...base.request, status: 'COMPLETED' } }));
    await tap(svc, `rlate:15:${ASSIGN}`, REQ_CHAT);
    assert(!calls.some((c) => c.method === 'sendMessage'), 'driver not pinged');
    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert(cb.text.includes('ပြီးသွားပါပြီ'), 'told the trip is over');
  });

  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
