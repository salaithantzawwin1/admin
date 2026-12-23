/**
 * Requester-set return ETA (⏰ reta buttons on Telegram + POST /requester-eta
 * on the web): owner-only, IN_PROGRESS + trip STARTED only, extend-only (past
 * now, past the plan and past any ETA already on the row), driver told on
 * Telegram, Administration bell + mirror, audit records source.
 *
 * Mock Prisma + stubbed bot API, REAL TelegramService.applyRequesterEta /
 * handleRequesterEta (through handleUpdate) / sendRequesterEtaCard.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/requester-eta.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-requester-eta-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, withTelegramConfig } = require('./telegram-harness');

const DRIVER_CHAT = '4242';
const REQ_CHAT = '9191';
const ASSIGN = 'a-eta';
const MIN = 60_000;

type Row = Record<string, any>;

function iso(minAhead: number): Date {
  return new Date(Date.now() + minAhead * MIN);
}

function assignmentRow(over: Row = {}): Row {
  const base: Row = {
    id: ASSIGN,
    requestId: 'r-1',
    driverId: 'd-1',
    vehicleId: 'v-1',
    assignedById: 'u-1',
    telegramMessageId: '777',
    assignedAt: new Date(Date.now() - 60 * MIN),
    releasedAt: null,
    driverNotedAt: new Date(Date.now() - 55 * MIN),
    driverArrivedAt: new Date(Date.now() - 50 * MIN),
    driverBackAtOfficeAt: null,
    estimatedReturnAt: null,
    startOdoKm: 1000,
    endOdoKm: null,
    trip: { status: 'STARTED' },
    driver: { id: 'd-1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT },
    vehicle: { id: 'v-1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace', status: 'IN_USE' },
    carRequest: {
      destination: 'Head Office',
      pickupLocation: 'Chan Yin',
      startDate: iso(-60),
      endDate: iso(30), // plan ends in 30 min — minutes now add onto this (current ETA)
      timeSlot: 'CUSTOM_HOURS',
      purpose: 'Meeting',
      specialRequest: '',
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
    driver: { findFirst: async () => null },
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
  // sendAssignment repaints the driver's card; keep it out of these assertions
  svc.sendAssignment = async () => true;
  return { svc, calls, audits, notes, created, writes, writeArgs, row };
}

const tap = (svc: any, data: string, from: string, messageId = 900) =>
  dispatchUpdate(svc, callbackUpdate(from, data, `cb-${data}`, messageId));

const OWNER = { userId: 'rq-1', username: 'dawhla' };

(async () => {
  console.log('requester-eta');

  await test('owner extends past the plan: written, driver telegram, admin bell, audit (web)', async () => {
    const { svc, calls, notes, audits, writes, writeArgs } = build();
    const res = await svc.applyRequesterEta('r-1', { minutes: 120 }, OWNER, 'web');
    assert.strictEqual(writes.length, 1, 'exactly one write');
    const eta = new Date(writeArgs[0].data.estimatedReturnAt);
    const plannedEnd = iso(30).getTime();
    assert(Math.abs(eta.getTime() - (plannedEnd + 120 * MIN)) < 60_000, 'minutes add onto the planned end (current ETA)');
    assert(Math.abs(eta.getTime() - res.estimatedReturnAt.getTime()) < 1000, 'row and answer agree');
    assert(
      calls.some((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT && c.text.includes('CAR-202612-0001')),
      'driver told on Telegram',
    );
    assert(
      notes.some((n) => n.type === 'CAR_ETA_SET' && n.userId === 'adm-1' && n.title.includes('Requester moved the return ETA')),
      'Administration bell',
    );
    const audit = audits.find((a) => a.action === 'CAR_REQUESTER_ETA_SET');
    assert(audit, 'audited');
    assert.strictEqual(audit.username, 'dawhla');
    assert.strictEqual(audit.newValue.source, 'web');
    assert.strictEqual(audit.newValue.minutes, 120);
    assert.strictEqual(audit.oldValue.estimatedReturnAt, null);
  });

  await test('extend-only: absolute times before the plan are refused; minutes always extend from the current ETA', async () => {
    // +10 minutes now lands on planned+10 — a forward move, never a 400.
    const { svc, writes, writeArgs } = build();
    const res = await svc.applyRequesterEta('r-1', { minutes: 10 }, OWNER, 'web');
    assert.strictEqual(writes.length, 1, 'small minutes no longer trip the guard');
    assert(Math.abs(res.estimatedReturnAt.getTime() - (iso(30).getTime() + 10 * MIN)) < 60_000, 'planned end + 10m');

    // an existing ETA is the base: +120 from iso(180) — never pulls it back.
    const later = build(assignmentRow({ estimatedReturnAt: iso(180) }));
    const res2 = await later.svc.applyRequesterEta('r-1', { minutes: 120 }, OWNER, 'web');
    assert.strictEqual(later.writes.length, 1);
    assert(Math.abs(res2.estimatedReturnAt.getTime() - (iso(180).getTime() + 120 * MIN)) < 60_000, 'previous ETA + 120m');

    // an absolute clock time before the plan is still refused.
    const abs = build();
    await assert.rejects(
      () => abs.svc.applyRequesterEta('r-1', { eta: new Date().toISOString() }, OWNER, 'web'),
      /only reach forward/,
    );
    assert.strictEqual(abs.writes.length, 0, 'no write on refusal');
  });

  await test('overdue plan: minutes extend from now, not from the past planned end', async () => {
    const row = assignmentRow();
    row.carRequest.endDate = iso(-60); // trip already ran an hour past the plan
    const { svc, writes } = build(row);
    const before = Date.now();
    const res = await svc.applyRequesterEta('r-1', { minutes: 30 }, OWNER, 'web');
    assert.strictEqual(writes.length, 1, 'past the plan still extends — no 400');
    const etaMs = res.estimatedReturnAt.getTime();
    assert(etaMs >= before + 29 * MIN && etaMs <= Date.now() + 31 * MIN, 'now + 30m, not planned + 30m (which is already past)');
  });

  await test('owner check: another user is refused and nothing is written or sent', async () => {
    const { svc, calls, writes } = build();
    await assert.rejects(
      () => svc.applyRequesterEta('r-1', { minutes: 120 }, { userId: 'someone-else', username: 'x' }, 'web'),
      /Only the requester/,
    );
    assert.strictEqual(writes.length, 0);
    assert(!calls.some((c) => c.method === 'sendMessage'), 'nobody pinged');
  });

  await test('trip must be STARTED: before departure and after close both refuse', async () => {
    const notStarted = build(assignmentRow({ trip: null }));
    await assert.rejects(
      () => notStarted.svc.applyRequesterEta('r-1', { minutes: 120 }, OWNER, 'web'),
      /has not started yet/,
    );
    assert.strictEqual(notStarted.writes.length, 0);

    const done = build(assignmentRow({ trip: { status: 'COMPLETED' }, driverBackAtOfficeAt: new Date() }));
    await assert.rejects(() => done.svc.applyRequesterEta('r-1', { minutes: 120 }, OWNER, 'web'), /already closed/);

    const released = build(assignmentRow({ releasedAt: new Date() }));
    await assert.rejects(() => released.svc.applyRequesterEta('r-1', { minutes: 120 }, OWNER, 'web'), /already closed/);
  });

  await test('bounds: no input, past time and >72h are refused', async () => {
    const { svc, writes } = build();
    await assert.rejects(() => svc.applyRequesterEta('r-1', {}, OWNER, 'web'), /Provide minutes/);
    await assert.rejects(() => svc.applyRequesterEta('r-1', { eta: 'not-a-date' }, OWNER, 'web'));
    await assert.rejects(
      () => svc.applyRequesterEta('r-1', { eta: iso(80 * 60).toISOString() }, OWNER, 'web'),
      /72 hours/,
    );
    assert.strictEqual(writes.length, 0);
  });

  await test('Telegram reta tap from the requester chat lands (source=telegram)', async () => {
    const row = assignmentRow();
    row.carRequest.endDate = iso(10); // +60 adds onto the planned end
    const { svc, calls, writes, audits } = build(row);
    await tap(svc, `reta:60:${ASSIGN}`, REQ_CHAT);
    assert.strictEqual(writes.length, 1, 'persisted');
    const audit = audits.find((a) => a.action === 'CAR_REQUESTER_ETA_SET');
    assert(audit && audit.newValue.source === 'telegram', 'source recorded');
    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert(cb && cb.text.includes('ပြန်ရောက်ချိန် ရွှေ့ပြီး'), 'toast confirms in Burmese');
  });

  await test('Telegram reta tap from another chat is refused before any write', async () => {
    const { svc, writes } = build();
    await tap(svc, `reta:120:${ASSIGN}`, DRIVER_CHAT);
    assert.strictEqual(writes.length, 0, 'the driver chat cannot move the requester ETA');
  });

  await test('typed custom time: minutes and clock both parse and land', async () => {
    const row = assignmentRow();
    row.carRequest.endDate = iso(10);
    const { svc, writes, writeArgs } = build(row);
    await tap(svc, `retacustom:${ASSIGN}`, REQ_CHAT);
    await dispatchUpdate(svc, {
      update_id: 2,
      message: { message_id: 901, chat: { id: Number(REQ_CHAT) }, from: { id: Number(REQ_CHAT) }, text: '90' },
    });
    assert.strictEqual(writes.length, 1, 'minutes entry persisted');
    // typed minutes add onto the current ETA (planned end iso(10)) — never onto now
    const ahead = (new Date(writeArgs[0].data.estimatedReturnAt).getTime() - iso(10).getTime()) / MIN;
    assert(ahead > 89 && ahead <= 90, `≈ planned + 90 min (got ${ahead.toFixed(1)})`);

    assert.deepStrictEqual(TelegramService.parseRequesterEtaText('45'), { minutes: 45 });
    assert.deepStrictEqual(TelegramService.parseRequesterEtaText('45 min'), { minutes: 45 });
    assert.strictEqual(TelegramService.parseRequesterEtaText('soon'), null);
    assert.strictEqual(TelegramService.parseRequesterEtaText('25:99'), null);
    const clock = TelegramService.parseRequesterEtaText('23:59');
    assert(clock && clock.eta && new Date(clock.eta).getTime() > Date.now(), 'clock time resolves forward');
  });

  await test('retacustom arms the entry; the next text from that chat is consumed', async () => {
    const row = assignmentRow();
    row.carRequest.endDate = iso(10);
    const { svc, calls, writes } = build(row);
    await tap(svc, `retacustom:${ASSIGN}`, REQ_CHAT);
    assert(calls.some((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT), 'prompt sent');
    await dispatchUpdate(svc, {
      update_id: 2,
      message: { message_id: 901, chat: { id: Number(REQ_CHAT) }, from: { id: Number(REQ_CHAT) }, text: '120' },
    });
    assert.strictEqual(writes.length, 1, 'typed answer persisted');
    await dispatchUpdate(svc, {
      update_id: 3,
      message: { message_id: 902, chat: { id: Number(REQ_CHAT) }, from: { id: Number(REQ_CHAT) }, text: '240' },
    });
    assert.strictEqual(writes.length, 1, 'entry consumed: the next text does nothing');
  });

  await test('ETA card: quick + custom buttons once, silent when closed/unbound', async () => {
    const { svc, calls } = build();
    assert.strictEqual(await svc.sendRequesterEtaCard(ASSIGN), true);
    const toReq = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT);
    assert.strictEqual(toReq.length, 1, 'one ETA card');
    const datas = toReq[0].reply_markup.inline_keyboard.flat().map((b: Row) => b.callback_data);
    assert.deepStrictEqual(datas, [`reta:30:${ASSIGN}`, `reta:60:${ASSIGN}`, `reta:120:${ASSIGN}`, `retacustom:${ASSIGN}`]);
    assert.strictEqual(await svc.sendRequesterEtaCard(ASSIGN), false, 'not repeated');

    const closed = build(assignmentRow({ driverBackAtOfficeAt: new Date() }));
    assert.strictEqual(await closed.svc.sendRequesterEtaCard(ASSIGN), false, 'silent after Back at Office');

    const unbound = assignmentRow();
    unbound.request.requester.telegramChatId = null;
    const noChat = build(unbound);
    assert.strictEqual(await noChat.svc.sendRequesterEtaCard(ASSIGN), false, 'silent with no bound chat');

    // restart simulation: the send stamp lives on the ROW, so a brand-new
    // service instance (empty memory) still must not repeat the card.
    const first = build(assignmentRow());
    assert.strictEqual(await first.svc.sendRequesterEtaCard(ASSIGN), true);
    assert(first.row.requesterEtaCardSentAt, 'ETA card stamp persisted on the row');
    const afterRestart = build(first.row);
    assert.strictEqual(await afterRestart.svc.sendRequesterEtaCard(ASSIGN), false, 'restart does not resend the ETA card');
    assert.strictEqual(afterRestart.calls.filter((c) => c.method === 'sendMessage').length, 0, 'no Telegram send after restart');
  });

  await test('ready card: ⏰ 15/30 buttons once; stamp persists across a restart', async () => {
    const readyRow = () => assignmentRow({ driverArrivedAt: null, requesterEtaCardSentAt: new Date() });
    const arrive = (b: any) => b.svc.manualAck(ASSIGN, 'arrived', { userId: 'u-1', username: 'admin' });
    const first = build(readyRow());
    await arrive(first);
    const toReq = first.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT);
    assert.strictEqual(toReq.length, 1, 'one ready card');
    const datas = toReq[0].reply_markup.inline_keyboard.flat().map((b: Row) => b.callback_data);
    assert.deepStrictEqual(datas, [`rlate:15:${ASSIGN}`, `rlate:30:${ASSIGN}`]);
    assert(first.row.requesterReadyAt, 'ready card stamp persisted on the row');

    // the stage stamp is cleared but the ready stamp stays → no duplicate card in-process
    first.row.driverArrivedAt = null;
    await arrive(first);
    assert.strictEqual(
      first.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT).length,
      1,
      'not repeated in-process',
    );

    // restart simulation: fresh instance, same row — the stamp must hold.
    first.row.driverArrivedAt = null;
    const afterRestart = build(first.row);
    await arrive(afterRestart);
    assert.strictEqual(afterRestart.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT).length, 0, 'no Telegram send after restart');

    // a re-assigned row clears the stamp → the next cycle sends once again.
    const nextCycle = build(readyRow());
    await arrive(nextCycle);
    assert.strictEqual(
      nextCycle.calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === REQ_CHAT).length,
      1,
      'new cycle sends again',
    );
    assert(nextCycle.row.requesterReadyAt, 'new cycle stamp persisted');
  });

  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
