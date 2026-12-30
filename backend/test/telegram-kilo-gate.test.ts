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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-kilo-gate-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, messageUpdate, photoUpdate, withTelegramConfig } = require('./telegram-harness');

const CHAT = '4242';
const ASSIGN = 'a-kilo';

type Row = Record<string, any>;

function baseRow(over: Row = {}): Row {
  const row = {
    id: ASSIGN,
    requestId: 'r-1',
    driverId: 'd-1',
    vehicleId: 'v-1',
    assignedById: 'u-1',
    telegramMessageId: '777',
    driverNotedAt: new Date('2026-12-24T00:45:00Z'),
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
  // Phase 3A fixtures: a row that already recorded its departure reading and
  // left the office has departedAt unless the case explicitly tests the gate.
  if (over.departedAt === undefined && row.startOdoKm != null && row.driverArrivedAt != null) {
    row.departedAt = new Date();
  }
  return row;
}

function project(value: any, select: any): any {
  if (value == null || !select || select === true) return value;
  const out: Row = {};
  for (const key of Object.keys(select)) {
    const rule = select[key];
    if (!rule) continue;
    if (rule === true) out[key] = value[key];
    else if (rule && typeof rule === 'object' && rule.select) out[key] = project(value[key], rule.select);
    else out[key] = value[key];
  }
  return out;
}

function build(row: Row = baseRow(), opts: { recent?: boolean } = {}) {
  const stamps: Array<{ id: string; patch: Row; action: string }> = [];
  const sharedTripId = row.carRequest?.sharedTripId ?? null;
  const audits: Row[] = [];
  const calls: Row[] = [];
  const freed: string[] = [];
  const completed: string[] = [];
  const marks: string[] = [];
  const prisma: any = {
    requestDocument: { findMany: async () => row.sharedRiderRows ?? [] },
    carAssignment: {
      findUnique: async (args: any) => {
        if (args?.include?.carRequest?.select) {
          return {
            ...row,
            carRequest: project(row.carRequest, args.include.carRequest.select),
            request: project(row.request, args.include.request?.select),
          };
        }
        if (args?.select?.carRequest?.select?.sharedTripId) {
          return { ...row, carRequest: { ...(row.carRequest ?? {}), sharedTripId } };
        }
        return row;
      },
      findMany: async () => [],
      update: async (args: any) => {
        Object.assign(row, args.data);
        if (args.data?.driverArrivedAt || args.data?.driverBackAtOfficeAt || args.data?.driverNotedAt) {
          stamps.push({
            id: args.where.id,
            patch: args.data,
            action: args.data.driverBackAtOfficeAt ? 'returned' : args.data.driverArrivedAt ? 'arrived' : 'noted',
          });
        }
        const carSelect = args.include?.carRequest?.select;
        return row.carRequest && carSelect ? { ...row, carRequest: project(row.carRequest, carSelect) } : row;
      },
    },
    vehicle: { update: async (args: any) => { freed.push(args.where.id); return {}; } },
    driver: {
      findFirst: async () => ({ id: 'd-1' }),
      findUnique: async () => ({ name: 'U Kyaw', telegramChatId: CHAT }),
      update: async () => ({}),
    },
    user: { findUnique: async () => null },
    notification: { create: async () => ({}), createMany: async () => ({ count: 0 }) },
    // the inbound log the bot reads back: a kilo typed in the chat, and a photo
    // sent earlier (the reopen of a caption/pre-photo capture)
    telegramInboundMessage: {
      findFirst: async (args: any) => (opts.recent === false ? null : args?.where?.kind === 'PHOTO' ? { photoFileId: 'file-9' } : { text: '1,000' }),
    },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async (e: Row) => audits.push(e) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 1 } : method === 'getFile' ? { file_path: 'photos/odo.jpg' } : true) });
  svc.completeAfterReturn = async (id: string) => completed.push(id);
  // the update-level tests drive the REAL photo/text handlers (download + file on disk)
  const photos: Row[] = [];
  svc.inbound = {
    capture: async () => ({ id: 'in-1', announcementId: null }),
    markHandled: async (_id: string, by: string) => {
      marks.push(by);
    },
  };
  svc.odoRef = {
    capture: async (id: string, data: Row) => {
      photos.push({ id, ...data });
      if (data.stage === 'READY') row.startOdoKm = data.km;
      else row.endOdoKm = data.km;
    },
  };
  return {
    svc,
    row,
    photos,
    marks,
    stamps,
    audits,
    calls,
    get armed() {
      return calls
        .filter((c) => c.method === 'sendMessage' && JSON.stringify(c.reply_markup ?? {}).includes('vehconfirm:yes:'))
        .map((c) => {
          const btn = c.reply_markup.inline_keyboard.flat().find((b: any) => String(b.callback_data).startsWith('vehconfirm:yes:'));
          const [, , id, stage] = String(btn.callback_data).split(':');
          return { id, stage };
        });
    },
    freed,
    completed,
    toast: () => {
      const t = [...calls].reverse().find((c) => c.method === 'answerCallbackQuery');
      return String(t?.text ?? '');
    },
    messages: () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.text ?? '')),
  };
}

async function armViaTap(h: any, stage: 'READY' | 'BACK') {
  await dispatchUpdate(h.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:${stage}`, 'cb-arm', 777));
  await flush();
  h.calls.length = 0;
}

async function main() {
  console.log('\ntelegram kilo gate');

  // --- the two message shapes a driver actually uses -------------------------

  await test('a photo with the kilo as its caption records it and stamps Ready', async () => {
    const h = build(baseRow(), { recent: false }); // no reading on the row
      await armViaTap(h, 'READY');
      await dispatchUpdate(h.svc, photoUpdate(CHAT, 'file-9', '1,000', { message_id: 71 }));
      assert.strictEqual(h.photos.length, 1, 'caption + photo is one complete reading');
      assert.deepStrictEqual(h.photos[0], { id: ASSIGN, stage: 'READY', km: 1000, photo: h.photos[0].photo });
      assert.ok(h.photos[0].photo?.buffer?.length, 'the photo is the evidence');
      assert.strictEqual(h.stamps.length, 1, 'the gate stamps the stage right after the reading');
      assert.ok(h.stamps[0].patch.driverArrivedAt instanceof Date, 'Ready is stamped');
      assert.ok(h.messages().some((t) => t.includes('Requester ဆီကို Ready ပို့လိုက်ပါပြီ')), 'driver is told the requester was notified');
  });

  await test('a photo alone and then the number alone records it and stamps Back at office', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }), { recent: false });
      await armViaTap(h, 'BACK');
      await dispatchUpdate(h.svc, photoUpdate(CHAT, 'file-9', undefined, { message_id: 71 }));
      assert.strictEqual(h.photos.length, 0, 'the photo alone records nothing yet');
      assert.strictEqual(h.stamps.length, 0, 'and it does not stamp the stage');
      assert.ok(h.messages().some((t) => /ဂဏန်း/.test(t)), 'the driver is asked for the number');

      await dispatchUpdate(h.svc, messageUpdate(CHAT, '2,000', { message_id: 72 }));
      assert.strictEqual(h.photos.length, 1, 'the follow-up number completes the reading');
      assert.strictEqual(h.photos[0].km, 2000);
      assert.ok(h.photos[0].photo?.buffer?.length, 'the earlier photo is reused, not asked for again');
      assert.strictEqual(h.stamps.length, 1, 'Back at office is stamped now');
      assert.ok(h.stamps[0].patch.driverBackAtOfficeAt instanceof Date);
      assert.deepStrictEqual(h.freed, ['v-1'], 'the car is freed only now');
  });

  await test('a Ready tap with no reading stamped nothing — the capture is armed instead', async () => {
    const h = build(); // startOdoKm: null
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-1', 777));
    assert.strictEqual(h.stamps.length, 0, 'no stage stamp on a bare tap');
    assert.deepStrictEqual(h.armed, [{ id: ASSIGN, stage: 'READY' }], 'the photo + number capture is armed');
    assert.match(h.toast(), /odometer/, 'the driver is told why nothing moved');
    assert.match(h.toast(), /Requester ဆီကို Ready မပို့သေးပါ။/, 'driver is told the requester was not notified');
  });

  await test('a Ready tap on a trip whose departure reading exists still stamps (older data)', async () => {
    const h = build(baseRow({ startOdoKm: 1000 }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `arrived:${ASSIGN}`, 'cb-2', 777));
    assert.strictEqual(h.stamps.length, 1, 'the stage moves');
    assert.strictEqual(h.stamps[0].action, 'arrived');
    assert.ok(h.stamps[0].patch.driverArrivedAt instanceof Date, 'Ready is stamped');
    assert.strictEqual(h.armed.length, 0, 'no capture is armed for a reading already on the row');
  });

  await test('a Back tap with no return reading stamped nothing — the capture is armed instead', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-3', 777));
    assert.strictEqual(h.stamps.length, 0, 'no Back stamp on a bare tap');
    assert.deepStrictEqual(h.armed, [{ id: ASSIGN, stage: 'BACK' }]);
    assert.strictEqual(h.freed.length, 0, 'the car is not handed back before the reading');
    assert.match(h.toast(), /odometer/);
  });

  await test('Back at Office is refused while the departure reading is still missing', async () => {
    const h = build(); // no Ready, no departure kilo
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `returned:${ASSIGN}`, 'cb-4', 777));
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
    assert.strictEqual(h.stamps[0].patch.driverNotedAt, undefined, 'the Noted stamp is left as it was');
    assert.strictEqual(h.freed.length, 0, 'Ready does not free the car');
    assert.ok(h.audits.some((a) => a.action === 'DRIVER_ARRIVED' && a.newValue?.kiloGated === true), 'the gate is visible in the audit trail');
  });

  await test('Back at Office is stamped + the car freed + the request closed once the kilo is recorded', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await h.svc.finishKiloGate(ASSIGN, 'BACK');
    assert.strictEqual(h.stamps[0].action, 'returned');
    assert.ok(h.stamps[0].patch.driverBackAtOfficeAt instanceof Date);
    assert.deepStrictEqual(h.freed, ['v-1'], 'the vehicle is freed only now');
    assert.deepStrictEqual(h.completed, ['r-1'], 'the request is closed only now');
  });

  await test('a second confirm never double-stamps', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await h.svc.finishKiloGate(ASSIGN, 'READY');
    assert.strictEqual(h.stamps.length, 0, 'already Ready — nothing to move');
  });

  await test('"Back at Office — BOTH trips" also waits for the return reading', async () => {
    const h = build(baseRow({ startOdoKm: 1000, driverArrivedAt: new Date() }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `b2b:${ASSIGN}`, 'cb-5', 777));
    assert.deepStrictEqual(h.armed, [{ id: ASSIGN, stage: 'BACK' }], 'the return capture is armed, the pair is not closed');
    assert.match(h.toast(), /odometer/);
  });

  const fullCardRow = (over: Row = {}): Row => baseRow({
    telegramMessageId: '555',
    tripInstruction: 'Audit Trip Instruction',
    estimatedReturnAt: new Date('2026-12-24T04:30:00Z'),
    vehicle: { id: 'v-1', vehicleNo: 'YGN-9012', brandModel: 'Toyota Hiace' },
    carRequest: {
      destination: 'Audit Destination',
      pickupLocation: 'Audit Pickup',
      startDate: new Date('2026-12-24T01:00:00Z'),
      endDate: new Date('2026-12-24T03:00:00Z'),
      timeSlot: 'CUSTOM_HOURS',
      purpose: 'Audit Purpose',
      passengers: 4,
      specialRequest: 'Wait and call requester',
      sharedTripId: '00000000-0000-4000-8000-000000000001',
    },
    request: {
      id: 'r-1',
      docNumber: 'CAR-202612-AUDIT',
      requesterId: 'rq-1',
      requester: { fullName: 'Daw Requester', telegramChatId: null, employee: { phone: '09-123456789' } },
    },
    sharedRiderRows: [{ docNumber: 'CAR-202612-PEER', carRequest: { destination: 'Peer Place' }, requester: { fullName: 'Peer Rider' } }],
    ...over,
  });

  const assertAllCardFields = (text: string, label: string, exclude: string[] = []) => {
    const fields: Array<[string, string]> = [
      ['CAR-202612-AUDIT', 'doc number'],
      ['Toyota Hiace · YGN-9012', 'vehicle'],
      ['07:30 – 09:30', 'trip window'],
      ['(CUSTOM_HOURS)', 'time slot'],
      ['📍 ကားထွက်မည့်နေရာ: Audit Pickup', 'pickup'],
      ['🗺 သွားရမည့်နေရာ: Audit Destination', 'destination'],
      ['👥 လူဦးရေ: 4', 'passengers'],
      ['👤 တောင်းခံသူ: Daw Requester (09-123456789)', 'requester + phone'],
      ['📝 Audit Purpose', 'purpose'],
      ['🧭 ခရီးစဉ် ညွှန်ကြားချက်: Audit Trip Instruction', 'trip instruction'],
      ['⏰ ခန့်မှန်း ပြန်ရောက်ချိန်: 11:00 (24 Dec 2026)', 'ETA'],
      ['⭐ အထူး ညွှန်ကြားချက်: Wait and call requester', 'special request'],
      ['🧑‍🤝‍🧑 ခရီးစဉ် မျှဝေ', 'shared rider heading'],
      ['• CAR-202612-PEER — Peer Place · Peer Rider', 'shared rider'],
      ['📌', 'guide'],
      ['မြေပုံတွင် ကြည့်ရန်', 'map link label'],
      ['Audit%20Pickup%20to%20Audit%20Destination', 'map link'],
    ];
    for (const [needle, name] of fields) {
      if (exclude.includes(name)) continue;
      assert.ok(text.includes(needle), `${label} keeps ${name}`);
    }
  };

  await test('admin edit repaint keeps every card field and the Noted prompt before Noted', async () => {
    const h = build(fullCardRow({ driverNotedAt: null }));
    await h.svc.sendAssignment(ASSIGN, true);
    const edit = h.calls.find((c) => c.method === 'editMessageText');
    assert.ok(edit, 'admin edit repaints the driver card in place');
    const text = String(edit.payload?.text ?? '');
    assertAllCardFields(text, 'admin edit repaint');
    assert.match(text, /"✓ Noted" ကို နှိပ်ပါ။/, 'admin edit repaint keeps the Noted prompt before Noted');
    const kb = JSON.stringify(edit.payload?.reply_markup ?? {});
    assert.ok(kb.includes(`noted:${ASSIGN}`) && kb.includes(`arrived:${ASSIGN}`) && kb.includes(`returned:${ASSIGN}`), 'all three stage buttons stay active');
  });

  await test('stage repaint keeps every card field and stage state after Noted', async () => {
    const h = build(fullCardRow({ driverNotedAt: null }));
    await dispatchUpdate(h.svc, callbackUpdate(CHAT, `noted:${ASSIGN}`, 'cb-noted-audit', 555));
    const edit = h.calls.find((c) => c.method === 'editMessageText');
    assert.ok(edit, 'Noted repaints the driver card');
    const text = String(edit.payload?.text ?? '');
    assertAllCardFields(text, 'stage repaint');
    assert.ok(text.includes('လက်ခံပြီး'), 'stage repaint keeps the Noted stage line');
    assert.ok(!text.includes('"✓ Noted" ကို နှိပ်ပါ။'), 'Noted prompt is replaced by the stage line');
    const buttons = (edit.payload?.reply_markup?.inline_keyboard ?? []).flat();
    const notedBtn: any = buttons.find((b: any) => String(b?.text ?? '').includes('Noted'));
    const readyBtn: any = buttons.find((b: any) => String(b?.text ?? '').includes('Ready'));
    const backBtn: any = buttons.find((b: any) => String(b?.text ?? '').includes('Back at Office'));
    assert.ok(notedBtn && notedBtn.callback_data === 'noop', 'Noted button is marked done');
    assert.ok(readyBtn && readyBtn.callback_data === `arrived:${ASSIGN}`, 'Ready button stays active');
    assert.ok(backBtn && backBtn.callback_data === `returned:${ASSIGN}`, 'Back at Office button stays active');
  });

  await test('admin edit repaint after Noted shows the stage line, not the Noted prompt', async () => {
    const h = build(fullCardRow({ driverNotedAt: new Date('2026-12-24T00:45:00Z') }));
    await h.svc.sendAssignment(ASSIGN, true);
    const edit = h.calls.find((c) => c.method === 'editMessageText');
    assert.ok(edit, 'admin edit repaints the driver card in place');
    const text = String(edit.payload?.text ?? '');
    assertAllCardFields(text, 'admin edit repaint after Noted');
    assert.ok(text.includes('လက်ခံပြီး'), 'the Noted stage line is shown');
    assert.ok(!text.includes('"✓ Noted" ကို နှိပ်ပါ။'), 'the Noted prompt is not shown after Noted');
    const buttons = (edit.payload?.reply_markup?.inline_keyboard ?? []).flat();
    const notedBtn: any = buttons.find((b: any) => String(b?.text ?? '').includes('Noted'));
    assert.ok(notedBtn && notedBtn.callback_data === 'noop', 'Noted button is marked done');
  });

  await test('a cancelled card before Noted keeps every field and does not ask for Noted', async () => {
    const h = build(fullCardRow({ driverNotedAt: null }));
    const ok = await h.svc.closeCancelledCard(h.row, 'CAR-202612-AUDIT', 'Administration');
    assert.strictEqual(ok, true, 'cancelled card edited in place');
    const edit = h.calls.find((c) => c.method === 'editMessageText');
    assert.ok(edit, 'cancelled card is edited');
    const text = String(edit.payload?.text ?? '');
    assertAllCardFields(text, 'cancelled card', ['shared rider heading', 'shared rider']);
    assert.ok(!text.includes('"✓ Noted" ကို နှိပ်ပါ။'), 'cancelled card does not ask for Noted');
    assert.deepStrictEqual(edit.payload?.reply_markup, { inline_keyboard: [] }, 'buttons removed');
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

  await test('a kilo typed with no capture waiting is answered, not swallowed in silence', async () => {
    const h = build();
    await dispatchUpdate(h.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
    assert.deepStrictEqual(h.marks, ['ODOMETER'], 'filed as a kilo, not a stray message');
    const reply = h.messages().join(' | ');
    assert.match(reply, /45210/, 'the number is echoed back');
    assert.match(reply, /Ready/, 'it says which button to tap');
    assert.match(reply, /ဓာတ်ပုံ/, 'and that the photo is what is missing');
  });

  await test('a photo captioned with the kilo BEFORE the tap is confirmed, never re-asked', async () => {
    const h = build(); // no reading on the row yet
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, `vehconfirm:yes:${ASSIGN}:READY`, 'cb-veh-yes', 777));
      const sent = h.calls.filter((c) => c.method === 'sendMessage');
      assert.strictEqual(sent.length, 1, 'one message, not "send the photo" + "type the number"');
      const buttons = sent[0].reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
      assert.strictEqual(buttons.length, 2, 'one tap confirms both halves');
      assert.ok(buttons[0].startsWith(`odo:ok:${ASSIGN}:`), 'confirm button has the attempt token');
      assert.ok(buttons[1].startsWith(`odo:fix:${ASSIGN}:`), 'fix button has the attempt token');
      assert.ok(buttons.every((d: string) => Buffer.byteLength(d, 'ascii') <= 64), 'callback_data fits 64 bytes');
      assert.match(String(sent[0].text), /1,000/, 'the caption number is kept');

      // the ✓ tap records it and the gate stamps Ready in the same breath
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, buttons[0], 'cb-9', 777));
      assert.strictEqual(h.photos.length, 1);
      assert.strictEqual(h.photos[0].km, 1000);
      assert.ok(h.photos[0].photo?.buffer?.length, 'the photo sent before the tap is the evidence');
      assert.strictEqual(h.stamps.length, 1, 'and Ready is stamped');
  });

  await test('the gate audit names the AMS user who recorded the kilo', async () => {
    const h = build();
    await h.svc.finishKiloGate(ASSIGN, 'READY', { userId: 'u-9', username: 'admin1' });
    const entry = h.audits.find((a) => a.action === 'DRIVER_ARRIVED');
    assert.ok(entry);
    assert.strictEqual(entry.username, 'admin1', 'the audit says who entered the reading');
    assert.strictEqual(entry.userId, 'u-9');
    assert.strictEqual(entry.newValue.recordedBy, 'admin1');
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
