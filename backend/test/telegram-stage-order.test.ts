/**
 * Stage order guard: driver must do Noted -> Ready (start odometer photo+text)
 * -> Depart -> Back at Office. Ready without Noted is refused on every path;
 * Depart and Back keep their existing gate checks.
 *
 * Mock Prisma + stubbed bot API, REAL TelegramService.handleCallback /
 * finishKiloGate / manualAck / handleUpdate.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-stage-order.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-stage-order-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';

const { TelegramService } = require('../src/telegram/telegram.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, photoUpdate, withTelegramConfig } = require('./telegram-harness');

const CHAT = '4242';
const ASSIGN = 'a-order';
const REQ = 'r-order';

type Row = Record<string, any>;

function baseRow(over: Row = {}): Row {
  return {
    id: ASSIGN,
    requestId: REQ,
    driverId: 'd-1',
    vehicleId: 'v-1',
    assignedById: 'u-1',
    telegramMessageId: '777',
    assignedAt: new Date(),
    releasedAt: null,
    driverNotedAt: null,
    driverArrivedAt: null,
    departedAt: null,
    driverBackAtOfficeAt: null,
    startOdoKm: null,
    endOdoKm: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    driver: { id: 'd-1', name: 'U Kyaw', telegramChatId: CHAT },
    vehicle: { id: 'v-1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' },
    carRequest: {
      pickupLocation: 'Office',
      destination: 'Site',
      startDate: new Date(Date.now() - 3600_000),
      endDate: new Date(Date.now() + 3600_000),
      timeSlot: 'FULL_DAY',
      purpose: 'Order check',
      sharedTripId: null,
      passengers: 1,
    },
    request: {
      id: REQ,
      docNumber: 'CAR-202612-0170',
      status: 'IN_PROGRESS',
      requesterId: 'rq-1',
      requester: { fullName: 'Requester', telegramChatId: null, employee: { phone: '09' } },
    },
    ...over,
  };
}

function build(row: Row = baseRow()) {
  const calls: Row[] = [];
  const stamps: Row[] = [];
  const audits: Row[] = [];
  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
    requestDocument: { findUnique: async () => ({ status: 'IN_PROGRESS' }), update: async () => ({}) },
    telegramInboundMessage: { findFirst: async () => null },
    notification: { create: async () => ({}), createMany: async () => ({ count: 0 }) },
    driver: { findFirst: async () => ({ id: 'd-1' }), findUnique: async () => ({ name: 'U Kyaw', telegramChatId: CHAT }), update: async () => ({}) },
    vehicle: { update: async () => ({}) },
    user: { findUnique: async () => null },
    carAssignment: {
      findUnique: async () => row,
      findFirst: async () => null,
      findMany: async (args: Row) => (args?.select?.driverNotedAt ? [row] : []),
      update: async (args: Row) => {
        Object.assign(row, args.data ?? {});
        if (args.data?.driverNotedAt || args.data?.driverArrivedAt || args.data?.departedAt || args.data?.driverBackAtOfficeAt) {
          stamps.push({ data: args.data });
        }
        return row;
      },
    },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async (e: Row) => audits.push(e) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 1 } : true) });
  svc.inbound = { capture: async () => ({ id: 'in-1', announcementId: null }), markHandled: async () => undefined };
  svc.odoRef = { capture: async () => ({}) };
  return {
    svc,
    row,
    calls,
    stamps,
    audits,
    toast: () => String(calls.filter((c) => c.method === 'answerCallbackQuery').pop()?.payload?.text ?? ''),
    messages: () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.payload?.text ?? '')),
  };
}

async function main() {
  console.log('telegram driver stage order');

  await test('Ready tap before Noted is refused: no stamp, no odometer capture', async () => {
    const h = build(baseRow({ driverNotedAt: null }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready', 777));
    await flush();
    assert.strictEqual(h.stamps.length, 0, 'no Ready stamp written');
    assert.strictEqual(h.svc.pendingOdoState(CHAT), undefined, 'no odometer capture armed');
    assert.match(h.toast(), /Noted/, 'driver is told to tap Noted first');
    assert.ok(!h.messages().some((t) => t.includes('odometer')), 'no odometer prompt sent');
  });

  await test('Ready photo auto-accept before Noted is refused with the Noted message', async () => {
    const h = build(baseRow({ driverNotedAt: null }));
    await dispatchUpdate(h.svc, photoUpdate(CHAT, 'file-9', '45210', { message_id: 71 }));
    await flush();
    assert.strictEqual(h.svc.pendingOdoState(CHAT), undefined, 'no capture armed from the photo');
    assert.strictEqual(h.stamps.length, 0, 'no stage stamp');
    assert.ok(h.messages().some((t) => /Noted/.test(t)), 'driver is told to tap Noted first');
  });

  await test('Direct vehicle-confirm READY before Noted cannot arm the odometer capture', async () => {
    const h = build(baseRow({ driverNotedAt: null }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-veh', 777));
    await flush();
    assert.strictEqual(h.svc.pendingOdoState(CHAT), undefined, 'no capture armed');
    assert.strictEqual(h.stamps.length, 0, 'no stage stamp');
    assert.ok(h.messages().some((t) => /Noted/.test(t)), 'driver is told to tap Noted first');
  });

  await test('After Noted, Ready can arm the odometer capture and finish the Ready stage', async () => {
    const h = build(baseRow({ driverNotedAt: null }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `noted:${ASSIGN}`, 'cb-noted', 777));
    await flush();
    assert.ok(h.row.driverNotedAt instanceof Date, 'Noted stamp lands first');
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-ready-ok', 777));
    await flush();
    assert.ok(
      h.calls.some((c) => c.method === 'sendMessage' && JSON.stringify(c.payload?.reply_markup ?? {}).includes(`vehconfirm:yes:${ASSIGN}:READY`)),
      'Ready moves to the vehicle / odometer step',
    );
    h.row.startOdoKm = 45210;
    assert.strictEqual(await h.svc.finishKiloGate(ASSIGN, 'READY'), true, 'kilo gate stamps Ready after Noted');
    assert.ok(h.row.driverArrivedAt instanceof Date, 'Ready stamp lands');
  });

  await test('Depart before Ready is refused', async () => {
    const h = build(baseRow({ driverNotedAt: new Date(), driverArrivedAt: null, startOdoKm: null }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `depart:${ASSIGN}`, 'cb-depart-early', 777));
    await flush();
    assert.strictEqual(h.row.departedAt, null, 'no Depart stamp');
    assert.match(h.toast(), /Ready|odometer/, 'driver is sent back to Ready');
  });

  await test('Back at Office before Ready is refused', async () => {
    const h = build(baseRow({ driverNotedAt: new Date(), driverArrivedAt: null, startOdoKm: null }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back-early', 777));
    await flush();
    assert.strictEqual(h.row.driverBackAtOfficeAt, null, 'no Back stamp');
    assert.match(h.toast(), /Ready/, 'driver is sent back to Ready');
  });

  await test('Back at Office before Depart is refused', async () => {
    const h = build(
      baseRow({
        driverNotedAt: new Date(),
        driverArrivedAt: new Date(),
        startOdoKm: 45210,
        departedAt: null,
        endOdoKm: null,
      }),
    );
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-back-nodepart', 777));
    await flush();
    assert.strictEqual(h.row.driverBackAtOfficeAt, null, 'no Back stamp');
    assert.match(h.toast(), /Depart/, 'driver is sent back to Depart');
  });

  await test('Administration manual Ready also refuses a missing Noted (override included)', async () => {
    const h = build(baseRow({ driverNotedAt: null }));
    await assert.rejects(
      () => h.svc.manualAck(ASSIGN, 'arrived', { userId: 'u-1', username: 'admin1' }),
      /Noted/,
      'normal manual Ready is refused',
    );
    await assert.rejects(
      () => h.svc.manualAck(ASSIGN, 'arrived', { userId: 'u-1', username: 'admin1' }, { override: true }),
      /Noted/,
      'override Ready is refused too',
    );
    assert.strictEqual(h.stamps.length, 0, 'no Ready stamp');
  });

  await test('template, DTO, Settings and service wiring carry the Noted-first gate', async () => {
    assert.ok(String(DEFAULT_DRIVER_TEMPLATES.gateNotedFirstToast).includes('Noted'), 'default toast exists');
    const srcDir = path.join(__dirname, '..', 'src');
    const dto = fs.readFileSync(path.join(srcDir, 'settings', 'settings.controller.ts'), 'utf8');
    assert.ok(dto.includes('gateNotedFirstToast?:'), 'DTO exposes gateNotedFirstToast');
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    assert.ok(settings.includes("'gateNotedFirstToast'"), 'Settings editor exposes gateNotedFirstToast');
    const tg = fs.readFileSync(path.join(srcDir, 'telegram', 'telegram.service.ts'), 'utf8');
    assert.ok(tg.includes("blocked: 'NOTED_FIRST'") || tg.includes("'NOTED_FIRST'"), 'auto Ready path blocks on Noted');
    assert.ok(tg.includes('kilo gate refused READY'), 'kilo gate refuses Ready without Noted');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error('  - ' + f));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
