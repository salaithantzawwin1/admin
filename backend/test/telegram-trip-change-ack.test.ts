/**
 * Administration "Edit Trip Details" driver notice:
 * - edits to Destination/Purpose/Passengers/Trip instructions send a Telegram
 *   message with an Acknowledge button;
 * - the driver's Acknowledge records an audit row (visible in the trip's
 *   Administration changes) and deletes the Telegram message;
 * - wrong-chat taps are refused; a second tap is idempotent.
 *
 * Mock Prisma + stubbed bot API, REAL TelegramService sendTripChangeNotice /
 * handleUpdate callback handler.
 * Run: cd backend && node -r ts-node/register/transpile-only test/telegram-trip-change-ack.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-trip-change-ack-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';

const { TelegramService } = require('../src/telegram/telegram.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, withTelegramConfig } = require('./telegram-harness');

const CHAT = '4242';
const ASSIGN = 'a-change';
const REQ = 'r-change';
const DOC = 'CAR-202612-0200';

function build(opts: { status?: string; assignmentOver?: Record<string, any> } = {}) {
  const calls: any[] = [];
  const audits: any[] = [];
  const events: any[] = [];
  const tracker: any[] = [];
  let seq = 1;
  const assignment: any = {
    id: ASSIGN,
    requestId: REQ,
    releasedAt: null,
    driverBackAtOfficeAt: null,
    driver: { name: 'U Aung Kyaw', telegramChatId: CHAT },
    request: { docNumber: DOC, status: opts.status ?? 'IN_PROGRESS' },
    ...(opts.assignmentOver ?? {}),
  };
  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
    carAssignment: {
      findUnique: async () => assignment,
      update: async () => assignment,
    },
    requestDocument: { findUnique: async () => ({ status: 'IN_PROGRESS' }) },
    telegramInboundMessage: { findFirst: async () => null },
    carDriverMessage: {
      findMany: async (args: any) => {
        const w = args?.where ?? {};
        return tracker
          .filter((r) => (!w.assignmentId || r.assignmentId === w.assignmentId)
            && (!w.role || r.role === w.role)
            && (!('cleanupStatus' in w) || r.cleanupStatus === w.cleanupStatus))
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      },
      update: async (args: any) => {
        const row = tracker.find((r) => r.id === args.where.id);
        if (!row) throw new Error('tracker row not found');
        Object.assign(row, args.data);
        return row;
      },
      upsert: async (args: any) => {
        const u = args.where.chatId_messageId_role;
        let row = tracker.find((r) => r.chatId === u.chatId && r.messageId === u.messageId && r.role === u.role);
        if (row) {
          Object.assign(row, args.update);
          return row;
        }
        row = { id: `cm-${seq++}`, createdAt: new Date(), updatedAt: new Date(), cleanupStatus: null, lastError: null, ...args.create };
        tracker.push(row);
        return row;
      },
    },
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async (entry: any) => audits.push(entry) },
    { usersWithPermissions: async () => [] },
    { publish: (topic: string, payload: any) => events.push({ topic, payload }) },
  );
  svc.invalidateConfig?.();
  bindTelegramApi(svc, calls);
  return { svc, calls, audits, events, tracker, assignment };
}

async function main() {
  console.log('telegram trip change ack');

  await test('sendTripChangeNotice sends HTML message with changes and Acknowledge button', async () => {
    const w = build();
    const ok = await w.svc.sendTripChangeNotice(ASSIGN, [
      { field: 'Destination', from: 'Old Site', to: 'New Site' },
      { field: 'Trip instructions', from: 'A', to: 'Gate 2 <call> & wait' },
    ]);
    assert.strictEqual(ok, true);
    const msg = w.calls.find((c) => c.method === 'sendMessage');
    assert.ok(msg, 'sendMessage called');
    assert.strictEqual(String(msg.chat_id), CHAT);
    assert.strictEqual(msg.parse_mode, 'HTML');
    assert.ok(String(msg.text).includes(DOC), 'doc number in title');
    assert.ok(String(msg.text).includes('Destination: Old Site → New Site'), 'destination change shown');
    assert.ok(String(msg.text).includes('Gate 2 &lt;call&gt; &amp; wait'), 'changed text is HTML-escaped');
    const button = msg.payload.reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data === `tchg:${ASSIGN}`);
    assert.ok(button, 'Acknowledge callback button present');
    assert.match(button.text, /Acknowledge/);
    assert.strictEqual(w.tracker.length, 1, 'notice tracked');
    assert.strictEqual(w.tracker[0].role, 'TRIP_CHANGE');
    assert.strictEqual(w.tracker[0].state, 'PENDING');
    assert.ok(Number(w.tracker[0].messageId) > 0, 'tracked message id');
  });

  await test('Acknowledge records audit, deletes the message and marks tracker ACKED/DELETED', async () => {
    const w = build();
    await w.svc.sendTripChangeNotice(ASSIGN, [{ field: 'Destination', from: 'Old Site', to: 'New Site' }]);
    const noticeId = w.tracker[0].messageId;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `tchg:${ASSIGN}`, 'cb-tchg', noticeId));
    await flush(40);
    const del = w.calls.find((c) => c.method === 'deleteMessage');
    assert.ok(del, 'deleteMessage called on Acknowledge');
    assert.strictEqual(String(del.chat_id), CHAT);
    assert.strictEqual(Number(del.message_id), Number(noticeId));
    assert.strictEqual(w.tracker[0].state, 'ACKED');
    assert.strictEqual(w.tracker[0].cleanupStatus, 'DELETED');
    assert.ok(w.tracker[0].deletedAt instanceof Date, 'deletedAt stamped');
    const ack = w.audits.find((a) => a.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED');
    assert.ok(ack, 'ack audit recorded');
    assert.strictEqual(ack.module, 'CARS');
    assert.strictEqual(ack.recordId, REQ);
    assert.strictEqual(ack.username, 'U Aung Kyaw');
    assert.deepStrictEqual(ack.newValue.messageIds, [Number(noticeId)]);
    const toast = w.calls.filter((c) => c.method === 'answerCallbackQuery').pop();
    assert.strictEqual(toast?.text, DEFAULT_DRIVER_TEMPLATES.tripChangeAckToast);
    assert.ok(w.events.some((e) => e.topic === 'assignment.updated' && e.payload.requestId === REQ), 'panel refresh event');
    assert.ok(w.events.some((e) => e.topic === 'request.updated' && e.payload.requestId === REQ), 'panel refresh event');
  });

  await test('wrong chat cannot Acknowledge or clean the notice', async () => {
    const w = build();
    await w.svc.sendTripChangeNotice(ASSIGN, [{ field: 'Destination', from: 'Old Site', to: 'New Site' }]);
    const noticeId = w.tracker[0].messageId;
    await dispatchUpdate(w.svc, callbackUpdate('9999', `tchg:${ASSIGN}`, 'cb-wrong', noticeId));
    await flush(30);
    assert.ok(!w.calls.some((c) => c.method === 'deleteMessage'), 'no cleanup for wrong chat');
    assert.strictEqual(w.tracker[0].state, 'PENDING', 'still pending');
    assert.ok(!w.audits.some((a) => a.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED'), 'no ack audit');
    const toast = w.calls.filter((c) => c.method === 'answerCallbackQuery').pop();
    assert.strictEqual(toast?.text, DEFAULT_DRIVER_TEMPLATES.toastNoPermission);
  });

  await test('second Acknowledge tap is idempotent and does not duplicate audit/cleanup', async () => {
    const w = build();
    await w.svc.sendTripChangeNotice(ASSIGN, [{ field: 'Destination', from: 'Old Site', to: 'New Site' }]);
    const noticeId = w.tracker[0].messageId;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `tchg:${ASSIGN}`, 'cb-tchg-1', noticeId));
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `tchg:${ASSIGN}`, 'cb-tchg-2', noticeId));
    await flush(30);
    assert.strictEqual(w.audits.filter((a) => a.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED').length, 1, 'one ack audit');
    assert.strictEqual(w.calls.filter((c) => c.method === 'deleteMessage').length, 1, 'one cleanup call');
    const toast = w.calls.filter((c) => c.method === 'answerCallbackQuery').pop();
    assert.strictEqual(toast?.text, DEFAULT_DRIVER_TEMPLATES.toastAlreadyRecorded);
  });

  await test('closed or released assignment gets no notice', async () => {
    const released = build({ assignmentOver: { releasedAt: new Date() } });
    assert.strictEqual(await released.svc.sendTripChangeNotice(ASSIGN, [{ field: 'Destination', from: 'A', to: 'B' }]), false);
    assert.ok(!released.calls.some((c) => c.method === 'sendMessage'));
    const completed = build({ status: 'COMPLETED' });
    assert.strictEqual(await completed.svc.sendTripChangeNotice(ASSIGN, [{ field: 'Destination', from: 'A', to: 'B' }]), false);
    assert.ok(!completed.calls.some((c) => c.method === 'sendMessage'));
  });

  await test('templates, DTO, Settings and UI wiring carry the trip-change notice', async () => {
    for (const k of ['tripChangeNotice', 'tripChangeAckButton', 'tripChangeAckToast']) {
      assert.ok(String(DEFAULT_DRIVER_TEMPLATES[k]).trim().length > 0, 'default exists: ' + k);
    }
    assert.ok(String(DEFAULT_DRIVER_TEMPLATES.tripChangeNotice).includes('{doc}'), 'notice title gets doc');
    assert.ok(String(DEFAULT_DRIVER_TEMPLATES.tripChangeNotice).includes('{changes}'), 'notice gets changes');
    const srcDir = path.join(__dirname, '..', 'src');
    const dto = fs.readFileSync(path.join(srcDir, 'settings', 'settings.controller.ts'), 'utf8');
    for (const k of ['tripChangeNotice', 'tripChangeAckButton', 'tripChangeAckToast']) {
      assert.ok(dto.includes(k + '?:'), 'DTO exposes ' + k);
    }
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    for (const k of ['tripChangeNotice', 'tripChangeAckButton', 'tripChangeAckToast']) {
      assert.ok(settings.includes(`'${k}'`), 'Settings editor exposes ' + k);
    }
    const tg = fs.readFileSync(path.join(srcDir, 'telegram', 'telegram.service.ts'), 'utf8');
    assert.ok(tg.includes("role: 'TRIP_CHANGE'"), 'tracker role wired');
    assert.ok(tg.includes("action: 'CAR_TRIP_CHANGE_ACKNOWLEDGED'"), 'ack audit wired');
    const svc = fs.readFileSync(path.join(srcDir, 'cars', 'cars.service.ts'), 'utf8');
    assert.ok(svc.includes('sendTripChangeNotice'), 'admin edit sends the driver notice');
    const panel = fs.readFileSync(path.join(feSrc, 'components', 'CarPanel.tsx'), 'utf8');
    assert.ok(panel.includes("e.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED'"), 'CarPanel renders the ack record');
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
