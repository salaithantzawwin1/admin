/**
 * Plan §23 Phase C — old driver Telegram leg-return card:
 * Back at Office → dashboard photo → odometer → returnOldLeg(), DONE card.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/phase8-leg-return.test.ts
 */
require('reflect-metadata');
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack ?? e.message : e}`);
    });
}

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-leg-return-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const {
  bindTelegramApi, callbackUpdate, dispatchUpdate, messageUpdate, photoUpdate, withTelegramConfig, flush,
} = require('./telegram-harness');

function build(opts: { editOk?: boolean; leg?: any } = {}) {
  const calls: any[] = [];
  const updates: any[] = [];
  const returnCalls: any[] = [];
  const leg: any = opts.leg ?? {
    id: 'leg1', requestId: 'r1', status: 'RETURNING', driverBackAtOfficeAt: null,
    endOdoKm: null, telegramMessageId: '555',
    driver: { name: 'Old Driver', telegramChatId: '4242' },
    vehicle: { id: 'v1', vehicleNo: 'V1', brandModel: 'Probox' },
    request: { docNumber: 'CAR-202612-0400' },
    assignment: { driver: { name: 'New Driver' } },
  };
  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    telegramInboundMessage: { findFirst: async () => null },
    carTripLeg: {
      findUnique: async (args: any) => (args.where.id === leg.id ? leg : null),
      update: async (args: any) => { updates.push(args); Object.assign(leg, args.data ?? {}); return leg; },
    },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async () => {} } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, {
    fileBytes: Buffer.from('jpeg-bytes'),
    ...(opts.editOk === false ? { fail: (method: string) => (method === 'editMessageText' ? 'message to edit not found' : '') } : {}),
  });
  svc.inbound = { capture: async () => ({ id: 'in-1', announcementId: null }), markHandled: async () => undefined };
  svc.legReturnRef = {
    returnLeg: async (...args: any[]) => {
      returnCalls.push(args);
      leg.status = 'COMPLETED';
      leg.endOdoKm = args[1].endOdoKm;
      leg.driverBackAtOfficeAt = new Date();
      await svc.stampLegReturnCard(args[0]);
      return { success: true, status: 'COMPLETED' };
    },
  };
  const messages = () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.payload?.text ?? c.text ?? ''));
  const edits = () => calls.filter((c) => c.method === 'editMessageText');
  return {
    svc, calls, updates, returnCalls, leg, messages, edits,
    last: () => messages().slice(-1)[0] ?? '',
    lastEdit: () => edits().slice(-1)[0],
    toast: () => String(calls.filter((c) => c.method === 'answerCallbackQuery').slice(-1)[0]?.payload?.text ?? ''),
  };
}

(async () => {
  console.log('\n-- Plan §23 Phase C: old driver Telegram leg-return flow --');

  await test('templates: default old-car return keys exist', () => {
    for (const key of ['legReturnCard', 'btnLegReturn', 'legReturnDone', 'legReturnAskPhoto',
      'legReturnAskOdo', 'legReturnOdoNeedsPhoto', 'legReturnOdoInvalid', 'legReturnCancelled',
      'legReturnFailed', 'legReturnStartToast']) {
      assert.ok(DEFAULT_DRIVER_TEMPLATES[key], `missing template ${key}`);
    }
  });

  await test('sendLegReturnCard(): edits the old card with the legback button', async () => {
    const h = build();
    await h.svc.sendLegReturnCard('leg1');
    const edit = h.lastEdit();
    assert.ok(edit, 'old card edited');
    assert.match(String(edit.payload?.text ?? edit.text ?? ''), /Old car return — CAR-202612-0400/);
    assert.strictEqual(edit.payload?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data, 'legback:leg1');
  });

  await test('sendLegReturnCard(): sends a new card when no old message id is stored', async () => {
    const leg: any = {
      id: 'leg1', requestId: 'r1', status: 'RETURNING', driverBackAtOfficeAt: null, endOdoKm: null,
      telegramMessageId: null, driver: { name: 'Old Driver', telegramChatId: '4242' },
      vehicle: { vehicleNo: 'V1', brandModel: 'Probox' }, request: { docNumber: 'CAR-202612-0400' },
      assignment: { driver: { name: 'New Driver' } },
    };
    const h = build({ leg });
    await h.svc.sendLegReturnCard('leg1');
    assert.match(h.last(), /Old car return/);
    assert.match(String(h.updates[0].data.telegramMessageId), /^\d+$/, 'new card message id is stored on the leg');
  });

  await test('legback callback: only the leg driver can start; completed leg is refused', async () => {
    const h = build();
    await dispatchUpdate(h.svc, callbackUpdate('9999', 'legback:leg1', 'cb-1', 555));
    assert.strictEqual(h.toast(), DEFAULT_DRIVER_TEMPLATES.toastNoPermission);

    await dispatchUpdate(h.svc, callbackUpdate('4242', 'legback:leg1', 'cb-2', 555));
    assert.match(h.toast(), /dashboard odometer photo/);
    assert.match(h.last(), /Old car return — send a photo of the dashboard odometer/);

    const done = build();
    done.leg.status = 'COMPLETED';
    await dispatchUpdate(done.svc, callbackUpdate('4242', 'legback:leg1', 'cb-3', 555));
    assert.strictEqual(done.toast(), DEFAULT_DRIVER_TEMPLATES.toastAlreadyDone);
  });

  await test('legback flow: photo → invalid km keeps draft → valid km calls returnOldLeg and stamps DONE', async () => {
    const h = build();
    await dispatchUpdate(h.svc, callbackUpdate('4242', 'legback:leg1', 'cb-1', 555));
    await dispatchUpdate(h.svc, photoUpdate('4242', 'file-1'));
    assert.match(h.last(), /Send the return odometer reading in km/);

    await dispatchUpdate(h.svc, messageUpdate('4242', '12.5'));
    assert.match(h.last(), /whole kilometres/);
    assert.strictEqual(h.returnCalls.length, 0, 'bad km is not sent to the service');

    await dispatchUpdate(h.svc, messageUpdate('4242', '1,300'));
    assert.strictEqual(h.returnCalls.length, 1);
    assert.strictEqual(h.returnCalls[0][0], 'leg1');
    assert.strictEqual(h.returnCalls[0][1].endOdoKm, 1300);
    assert.strictEqual(h.returnCalls[0][1].photo.buffer.toString(), 'jpeg-bytes');
    assert.deepStrictEqual(h.returnCalls[0][2], { username: 'Old Driver' });
    assert.strictEqual(h.lastEdit().payload?.message_id, 555);
    assert.match(String(h.lastEdit().payload?.text ?? h.lastEdit().text ?? ''), /Old car back — CAR-202612-0400/);
    assert.deepStrictEqual(h.lastEdit().payload?.reply_markup, { inline_keyboard: [] });

    // draft is cleared after success
    const before = h.messages().length;
    await dispatchUpdate(h.svc, messageUpdate('4242', 'hello again'));
    await flush();
    assert.strictEqual(h.messages().length, before, 'later text is not consumed by a finished draft');
  });

  await test('legback flow: photo download failure keeps draft on PHOTO step', async () => {
    const h = build();
    await dispatchUpdate(h.svc, callbackUpdate('4242', 'legback:leg1', 'cb-1', 555));
    h.svc.fetchPhoto = async () => null;
    await dispatchUpdate(h.svc, photoUpdate('4242', 'file-1'));
    assert.match(h.last(), /Could not get the photo/);
    assert.strictEqual(h.returnCalls.length, 0);
    await dispatchUpdate(h.svc, messageUpdate('4242', '1300'));
    assert.match(h.last(), /send a photo of the dashboard odometer/i);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('FAILURES:\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
