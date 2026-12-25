/**
 * Inbound capture must not break — or be broken by — the existing conversations
 * (plan §6, R1–R7 / P4).
 *
 * The poll loop routes one message through: odometer capture → reject reason →
 * custom ETA → /car form → slash commands → /start. The message log is inserted
 * BEFORE that routing and labelled afterwards, so these rules must hold:
 *
 *   R1  a Reply to one of our announcement cards is never consumed by an armed
 *       flow, and no "photo first" nag is sent for it;
 *   R3  text a flow consumed is stored with that flow's label;
 *   R4  `/msg <text>` files a message and leaves every flow armed;
 *   R7  command precedence is unchanged (`/assign` still runs as a command).
 *
 * The odometer capture is armed through the public vehicle-confirm callback and
 * driven through the public polling lifecycle — no private handler is replaced.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-inbound-routing.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-odo-routing-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';
const assert = require('assert');
const fs = require('fs');
const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, texts, withTelegramConfig } = require('./telegram-harness');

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

type Harness = {
  svc: any;
  captured: any[];
  marks: [string | null | undefined, string][];
  readings: any[];
  calls: any[];
  sent: string[];
  row: any;
  commandTexts: string[];
  formTexts: string[];
};

/**
 * @param opts.announcementId   what capture() links the message to
 * @param opts.formOpen         the /car form is open in this chat
 */
function makeService(opts: {
  announcementId?: string | null;
  formOpen?: boolean;
}): Harness {
  const row: any = {
    id: 'as-1',
    assignedAt: new Date(Date.now() - 3600_000),
    driverNotedAt: new Date(Date.now() - 55 * 60_000),
    driverArrivedAt: null,
    driverBackAtOfficeAt: null,
    startOdoKm: null,
    endOdoKm: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    driver: { name: 'U Kyaw', telegramChatId: '4242' },
    vehicle: { brandModel: 'Toyota Hiace', vehicleNo: 'YC-1234' },
    carRequest: { pickupLocation: 'Office', destination: 'Site' },
    request: { docNumber: 'CAR-202612-0001', requesterId: 'u-1', requester: { telegramChatId: null } },
  };
  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    driver: { findFirst: async () => null },
    telegramInboundMessage: { findFirst: async () => null },
    carAssignment: {
      findUnique: async (args: any) => {
        if (args?.select?.pendingOdoPhoto !== undefined && Object.keys(args.select).length === 1) {
          return { pendingOdoPhoto: row.pendingOdoPhoto };
        }
        return row;
      },
      findFirst: async () => null,
      findMany: async () => [],
      update: async (args: any) => {
        Object.assign(row, args.data);
        return row;
      },
    },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(prisma, {} as any, { usersWithPermissions: async () => [] } as any, {} as any);
  const captured: any[] = [];
  const marks: [string | null | undefined, string][] = [];
  const calls: any[] = [];
  const readings: any[] = [];
  const commandTexts: string[] = [];
  const formTexts: string[] = [];

  svc.inbound = {
    capture: async (input: any) => {
      captured.push(input);
      return { id: 'row-1', announcementId: opts.announcementId ?? null };
    },
    markHandled: async (id: string | null | undefined, by: string) => {
      marks.push([id, by]);
    },
  };
  bindTelegramApi(svc, calls);
  svc.odoRef = {
    capture: async (assignmentId: string, data: any) => {
      readings.push({ assignmentId, ...data });
    },
  };
  svc.commands = {
    handleText: async (text: string) => {
      commandTexts.push(text);
      return true;
    },
  };
  svc.carRequests = {
    hasPending: () => !!opts.formOpen,
    handleText: async (text: string) => {
      formTexts.push(text);
    },
  };

  return {
    svc,
    captured,
    marks,
    readings,
    calls,
    row,
    get sent() { return texts(calls); },
    commandTexts,
    formTexts,
  } as Harness;
}

/** Arm the odometer capture through the public vehicle-confirm callback. */
async function armViaTap(h: Harness) {
  await dispatchUpdate(h.svc, callbackUpdate('4242', 'vehconfirm:yes:as-1:READY', 'cb-arm', 777));
  await flush();
  h.calls.length = 0;
}

const update = (message: any) => ({ update_id: 1, message: { chat: { id: 4242 }, ...message } });

async function main() {
  console.log('telegram inbound routing');

  await test('a card reply is stored and returns before any armed flow (R1)', async () => {
    const h = makeService({ announcementId: 'ann-1' });
    await armViaTap(h);
    await dispatchUpdate(h.svc, update({ message_id: 77, text: '22', reply_to_message: { message_id: 900 } }));

    assert.strictEqual(h.captured.length, 1, 'stored first');
    assert.strictEqual(h.captured[0].replyToMessageId, 900, 'the reply target is passed through');
    assert.strictEqual(h.marks.length, 0, 'the reading flow never saw the number');
    assert.strictEqual(h.sent.length, 0, 'no “photo first” nag for a card reply');
    assert.ok(h.svc.pendingOdoState('4242'), 'capture stays armed');
    assert.strictEqual(h.svc.pendingOdoState('4242').km, undefined, 'the card reply never became the kilo');
  });

  await test('a photo reply to a card is stored and never becomes odometer evidence (R1/R2)', async () => {
    const h = makeService({ announcementId: 'ann-1' });
    await armViaTap(h);
    await dispatchUpdate(h.svc,
      update({
        message_id: 78,
        photo: [
          { file_id: 'small', width: 90, height: 90 },
          { file_id: 'large', width: 1280, height: 960 },
        ],
        reply_to_message: { message_id: 900 },
      }),
    );
    assert.strictEqual(h.captured[0].photo.fileId, 'large', 'largest size is stored');
    assert.strictEqual(h.svc.pendingOdoState('4242')?.photo, undefined, 'the odometer never takes a card reply as evidence');
    assert.strictEqual(h.marks.length, 0);
    assert.strictEqual(h.readings.length, 0);
  });

  await test('a normal odometer photo is stored AND consumed (R2/R3)', async () => {
    const h = makeService({});
    await armViaTap(h);
    await dispatchUpdate(h.svc, update({ message_id: 79, photo: [{ file_id: 'dash', width: 800, height: 600 }] }));
    assert.strictEqual(h.captured[0].photo.fileId, 'dash');
    assert.ok(h.svc.pendingOdoState('4242')?.photo?.buffer?.length, 'the real photo handler kept the photo');
    assert.deepStrictEqual(h.marks, [['row-1', 'ODOMETER']], 'and the row says who took it');
    assert.ok(h.row.pendingOdoPhoto, 'the photo is persisted on the assignment');
  });

  await test('a reading consumed by the odometer is labelled ODOMETER (R3)', async () => {
    const h = makeService({});
    await armViaTap(h);
    await dispatchUpdate(h.svc, update({ message_id: 80, text: '123456' }));
    assert.strictEqual(h.svc.pendingOdoState('4242')?.km, 123456, 'the real text handler kept the number');
    assert.strictEqual(h.row.pendingOdoKm, 123456);
    assert.deepStrictEqual(h.marks, [['row-1', 'ODOMETER']]);
    assert.ok(h.sent.some((t) => /123,?456/.test(t)), 'the driver is answered');
  });

  await test('a /car form answer is labelled CAR_FORM (R3)', async () => {
    const h = makeService({ formOpen: true });
    await dispatchUpdate(h.svc, update({ message_id: 81, text: 'Yangon → Mandalay' }));
    assert.deepStrictEqual(h.formTexts, ['Yangon → Mandalay']);
    assert.deepStrictEqual(h.marks, [['row-1', 'CAR_FORM']]);
  });

  await test('/msg files the message and leaves the odometer armed (R4)', async () => {
    const h = makeService({});
    await armViaTap(h);
    await dispatchUpdate(h.svc, update({ message_id: 82, text: '/msg car breakdown at 3pm' }));
    assert.deepStrictEqual(h.marks, [['row-1', 'GENERAL']], 'never labelled ODOMETER');
    assert.ok(h.svc.pendingOdoState('4242'), 'still armed for the next number');
    assert.strictEqual(h.svc.pendingOdoState('4242').km, undefined);
    assert.strictEqual(h.sent.length, 1, 'answered with one confirmation line');
    assert.ok(h.sent[0].startsWith('✓'), 'confirmation text');
  });

  await test('a slash command still wins while a flow is armed (R7)', async () => {
    const h = makeService({});
    await armViaTap(h);
    await dispatchUpdate(h.svc, update({ message_id: 83, text: '/assign CAR-202611-0001' }));
    assert.deepStrictEqual(h.commandTexts, ['/assign CAR-202611-0001'], 'command precedence unchanged');
    assert.deepStrictEqual(h.marks, [['row-1', 'COMMAND']]);
    assert.ok(!h.svc.pendingOdoState('4242'), 'the other slash command aborts the pending capture');
  });

  await test('a plain text with no flow armed is logged as GENERAL', async () => {
    const h = makeService({});
    await dispatchUpdate(h.svc, update({ message_id: 84, text: 'hello there' }));
    assert.strictEqual(h.captured[0].text, 'hello there');
    assert.deepStrictEqual(h.marks, [], 'nothing consumed it — stays GENERAL from insert');
  });

  await test('a caption on a photo becomes the message text', async () => {
    const h = makeService({});
    await dispatchUpdate(h.svc,
      update({ message_id: 85, photo: [{ file_id: 'p', width: 10, height: 10 }], caption: 'broken chair' }),
    );
    assert.strictEqual(h.captured[0].text, 'broken chair');
    assert.strictEqual(h.captured[0].photo.fileId, 'p');
  });

  await test('capture is optional — an unwired bot still routes normally', async () => {
    const h = makeService({});
    await armViaTap(h);
    delete h.svc.inbound;
    await dispatchUpdate(h.svc, update({ message_id: 86, text: '999' }));
    assert.strictEqual(h.svc.pendingOdoState('4242')?.km, 999, 'flow unaffected by a missing hook');
    assert.strictEqual(h.marks.length, 0);
  });

  try { fs.rmSync(process.env.UPLOAD_PATH, { recursive: true, force: true }); } catch { /* temp */ }
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
