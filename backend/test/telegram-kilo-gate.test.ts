/**
 * Kilo gate — a driver's Ready / Back at office tap no longer stamps the stage on
 * its own: the dashboard PHOTO and the NUMBER must both be recorded first, and
 * the stamp happens at confirm time. Administration keeps an explicit override
 * (AMS → simulate-ack with override) that is audit-logged as such.
 *
 * Mock Prisma + stubbed bot API, REAL TelegramService.handleCallback /
 * finishKiloGate / manualAck.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-kilo-gate.test.ts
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const { TelegramService } = require('../src/telegram/telegram.service');

const CHAT = '4242';
const ASSIGN = 'a-kilo';

type Row = Record<string, any>;

function baseRow(over: Row = {}): Row {
  return {
    id: ASSIGN,
    requestId: 'r-1',
    driverId: 'd-1',
    vehicleId: 'v-1',
    assignedById: 'u-1',
    telegramMessageId: '777',
    driverNotedAt: null,
    driverArrivedAt: null,
    driverBackAtOfficeAt: null,
    startOdoKm: null,
    endOdoKm: null,
    estimatedReturnAt: null,
    driver: { id: 'd-1', name: 'U Kyaw', telegramChatId: CHAT },
    vehicle: { id: 'v-1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' },
    carRequest: null,
    request: {
      id: 'r-1',
      docNumber: 'CAR-202612-0001',
      requesterId: 'rq-1',
      requester: { fullName: 'Requester', employee: null },
    },
    ...over,
  };
}

function build(row: Row = baseRow()) {
  const stamps: Array<{ id: string; patch: Row; action: string }> = [];
  const audits: Row[] = [];
  const calls: Row[] = [];
  const armed: Array<{ id: string; stage: string }> = [];
  const freed: string[] = [];
  const completed: string[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async () => row,
      update: async (args: any) => Object.assign(row, args.data),
    },
  };
  const svc: any = new TelegramService(prisma, {} as any, {} as any, { log: async (e: Row) => audits.push(e) });
  svc.audit = { log: async (e: Row) => audits.push(e) };
  svc.call = async (method: string, payload: Row) => {
    calls.push({ method, ...payload });
    return { message_id: 1 };
  };
  svc.applyAckStage = async (id: string, patch: Row, action: string) => {
    stamps.push({ id, patch, action });
    return baseRow({ ...row, ...patch });
  };
  svc.editStageMessage = async () => undefined;
  svc.answerCallback = async (_a: Row, callbackId: string, action: string) => {
    calls.push({ method: 'answerCallbackQuery', callback_query_id: callbackId, action });
  };
  svc.freeVehicle = async (id: string) => freed.push(id);
  svc.completeAfterReturn = async (id: string) => completed.push(id);
  svc.askOdometer = async (id: string, stage: string) => {
    armed.push({ id, stage });
  };
  svc.combinedBackAtOffice = async () => {
    armed.push({ id: 'combined', stage: 'B2B' });
    return [];
  };
  return {
    svc,
    row,
    stamps,
    audits,
    calls,
    armed,
    freed,
    completed,
    toast: () => {
      const t = [...calls].reverse().find((c) => c.method === 'answerCallbackQuery');
      return String(t?.text ?? '');
    },
    messages: () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.text ?? '')),
  };
}

async function main() {
  console.log('\ntelegram kilo gate');

  await test('a Ready tap with no reading stamped nothing — the capture is armed instead', async () => {
    const h = build(); // startOdoKm: null
    await h.svc.handleCallback(`arrived:${ASSIGN}`, CHAT, 'cb-1');
    assert.strictEqual(h.stamps.length, 0, 'no stage stamp on a bare tap');
    assert.deepStrictEqual(h.armed, [{ id: ASSIGN, stage: 'READY' }], 'the photo + number capture is armed');
    assert.match(h.toast(), /odometer/, 'the driver is told why nothing moved');
  });

  await test('a Ready tap on a trip whose departure reading exists still stamps (older data)', async () => {
    const h = build(baseRow({ startOdoKm: 1000 }));
    await h.svc.handleCallback(`arrived:${ASSIGN}`, CHAT, 'cb-2');
    assert.strictEqual(h.stamps.length, 1, 'the stage moves');
    assert.strictEqual(h.stamps[0].action, 'arrived');
    assert.ok(h.stamps[0].patch.driverArrivedAt instanceof Date, 'Ready is stamped');
    assert.strictEqual(h.armed.length, 0, 'no capture is armed for a reading already on the row');
  });

  await test('a Back tap with no return reading stamped nothing — the capture is armed instead', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await h.svc.handleCallback(`returned:${ASSIGN}`, CHAT, 'cb-3');
    assert.strictEqual(h.stamps.length, 0, 'no Back stamp on a bare tap');
    assert.deepStrictEqual(h.armed, [{ id: ASSIGN, stage: 'BACK' }]);
    assert.strictEqual(h.freed.length, 0, 'the car is not handed back before the reading');
    assert.match(h.toast(), /odometer/);
  });

  await test('Back at Office is refused while the departure reading is still missing', async () => {
    const h = build(); // no Ready, no departure kilo
    await h.svc.handleCallback(`returned:${ASSIGN}`, CHAT, 'cb-4');
    assert.strictEqual(h.stamps.length, 0);
    assert.strictEqual(h.armed.length, 0, 'no return capture is armed on a trip that never departed');
    assert.match(h.toast(), /Ready/, 'the driver is sent back to the Ready step');
  });

  await test('Ready is stamped at CONFIRM time once the kilo is recorded', async () => {
    const h = build();
    await h.svc.finishKiloGate(ASSIGN, 'READY');
    assert.strictEqual(h.stamps.length, 1);
    assert.strictEqual(h.stamps[0].action, 'arrived');
    assert.ok(h.stamps[0].patch.driverArrivedAt instanceof Date, 'the stage is stamped');
    assert.ok(h.stamps[0].patch.driverNotedAt instanceof Date, 'Noted is backfilled when it was skipped');
    assert.strictEqual(h.freed.length, 0, 'Ready does not free the car');
    assert.ok(h.audits.some((a) => a.action === 'DRIVER_ARRIVED' && a.newValue?.kiloGated === true), 'the gate is visible in the audit trail');
  });

  await test('Back at Office is stamped + the car freed + the request closed once the kilo is recorded', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await h.svc.finishKiloGate(ASSIGN, 'BACK');
    assert.strictEqual(h.stamps[0].action, 'returned');
    assert.ok(h.stamps[0].patch.driverBackAtOfficeAt instanceof Date);
    assert.deepStrictEqual(h.freed, [ASSIGN], 'the vehicle is freed only now');
    assert.deepStrictEqual(h.completed, ['r-1'], 'the request is closed only now');
  });

  await test('a second confirm never double-stamps', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await h.svc.finishKiloGate(ASSIGN, 'READY');
    assert.strictEqual(h.stamps.length, 0, 'already Ready — nothing to move');
  });

  await test('"Back at Office — BOTH trips" also waits for the return reading', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await h.svc.handleCallback(`b2b:${ASSIGN}`, CHAT, 'cb-5');
    assert.deepStrictEqual(h.armed, [{ id: ASSIGN, stage: 'BACK' }], 'the return capture is armed, the pair is not closed');
    assert.match(h.toast(), /odometer/);
  });

  await test('the admin override is audit-logged as an override', async () => {
    const h = build();
    await h.svc.manualAck(ASSIGN, 'arrived', { userId: 'u-9', username: 'admin1' }, { override: true });
    assert.strictEqual(h.stamps.length, 1, 'the stage is recorded');
    const entry = h.audits.find((a) => String(a.action).includes('OVERRIDE'));
    assert.ok(entry, 'an *_OVERRIDE action is written');
    assert.strictEqual(entry.action, 'DRIVER_ARRIVED_OVERRIDE');
    assert.strictEqual(entry.newValue.kiloOverride, true, 'the reason is on the row');
  });

  await test('a normal admin ack keeps the plain audit action', async () => {
    const h = build(baseRow({ driverNotedAt: new Date() }));
    await h.svc.manualAck(ASSIGN, 'arrived', { userId: 'u-9', username: 'admin1' });
    assert.strictEqual(h.audits[0].action, 'DRIVER_ARRIVED');
    assert.strictEqual(h.audits[0].newValue.kiloOverride, undefined);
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
