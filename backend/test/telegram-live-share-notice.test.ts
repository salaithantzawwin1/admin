/**
 * Share Trip live-join notice + Acknowledge:
 * - live join sends a separate Telegram share notice to the driver with an
 *   Acknowledge button (in addition to the immediate card repaint);
 * - the driver's Acknowledge records an audit row, deletes the notice and
 *   repaints the card;
 * - wrong-chat taps are refused; a second tap is idempotent;
 * - closed/completed trips get no notice.
 *
 * Mock Prisma + stubbed bot API, REAL TelegramService sendLiveShareNotice /
 * handleUpdate callback handler.
 * Run: cd backend && node -r ts-node/register/transpile-only test/telegram-live-share-notice.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-live-share-notice-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';

const { TelegramService, buildAssignmentBody } = require('../src/telegram/telegram.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, withTelegramConfig } = require('./telegram-harness');

const CHAT = '4242';
const ASSIGN = 'a-share';
const REQ = 'r-share';
const DOC = 'CAR-202612-0200';
const PARTNER_DOC = 'CAR-202612-0201';
const GROUP = 'grp-live';

function build(opts: { status?: string; assignmentOver?: Record<string, any> } = {}) {
  const calls: any[] = [];
  const audits: any[] = [];
  const events: any[] = [];
  const tracker: any[] = [];
  const repaints: string[] = [];
  let seq = 1;
  const assignment: any = {
    id: ASSIGN,
    requestId: REQ,
    releasedAt: null,
    driverBackAtOfficeAt: null,
    driver: { name: 'U Aung Kyaw', telegramChatId: CHAT },
    request: { docNumber: DOC, status: opts.status ?? 'IN_PROGRESS' },
    carRequest: { sharedTripId: GROUP },
    ...(opts.assignmentOver ?? {}),
  };
  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    permission: { findMany: async () => [] },
    carAssignment: {
      findUnique: async () => assignment,
      update: async () => assignment,
    },
    requestDocument: {
      findUnique: async () => ({ status: 'IN_PROGRESS' }),
      findMany: async (args: any) => {
        const group = args?.where?.carRequest?.sharedTripId;
        if (group === GROUP) return [{ docNumber: DOC }, { docNumber: PARTNER_DOC }];
        return [];
      },
    },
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
  svc.repaintDriverCards = async (id: string) => { repaints.push(id); };
  return { svc, calls, audits, events, tracker, repaints, assignment };
}

async function main() {
  console.log('telegram live-share notice');

  await test('sendLiveShareNotice sends separate HTML notice with shareack button and SHARE_JOIN tracker', async () => {
    const w = build();
    const ok = await w.svc.sendLiveShareNotice(ASSIGN, {
      doc: DOC,
      partnerDoc: PARTNER_DOC,
      destination: 'Site & <Office>',
      requester: 'Daw Hla',
    });
    assert.strictEqual(ok, true);
    const msg = w.calls.find((c) => c.method === 'sendMessage');
    assert.ok(msg, 'sendMessage called');
    assert.strictEqual(String(msg.chat_id), CHAT);
    assert.strictEqual(msg.parse_mode, 'HTML');
    assert.ok(String(msg.text).includes(DOC), 'current trip doc in notice');
    assert.ok(String(msg.text).includes(PARTNER_DOC), 'joining trip doc in notice');
    assert.ok(String(msg.text).includes('Site &amp; &lt;Office&gt;'), 'joining destination is HTML-escaped');
    assert.ok(String(msg.text).includes('Daw Hla'), 'requester name in notice');
    const button = msg.payload.reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data === `shareack:${ASSIGN}`);
    assert.ok(button, 'shareack callback button present');
    assert.match(button.text, /Acknowledge/);
    assert.strictEqual(w.tracker.length, 1, 'notice tracked');
    assert.strictEqual(w.tracker[0].role, 'SHARE_JOIN', 'tracker role SHARE_JOIN');
    assert.strictEqual(w.tracker[0].state, 'PENDING');
    assert.ok(Number(w.tracker[0].messageId) > 0, 'tracked message id');
  });

  await test('Acknowledge records audit, deletes the notice and repaints the card', async () => {
    const w = build();
    await w.svc.sendLiveShareNotice(ASSIGN, {
      doc: DOC, partnerDoc: PARTNER_DOC, destination: 'Office', requester: 'Daw Hla',
    });
    const noticeId = w.tracker[0].messageId;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `shareack:${ASSIGN}`, 'cb-share', noticeId));
    await flush(40);
    const del = w.calls.find((c) => c.method === 'deleteMessage');
    assert.ok(del, 'deleteMessage called on Acknowledge');
    assert.strictEqual(String(del.chat_id), CHAT);
    assert.strictEqual(Number(del.message_id), Number(noticeId));
    assert.strictEqual(w.tracker[0].state, 'ACKED');
    assert.strictEqual(w.tracker[0].cleanupStatus, 'DELETED');
    assert.ok(w.tracker[0].deletedAt instanceof Date, 'deletedAt stamped');
    const ack = w.audits.find((a) => a.action === 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED');
    assert.ok(ack, 'ack audit recorded');
    assert.strictEqual(ack.module, 'CARS');
    assert.strictEqual(ack.recordId, REQ);
    assert.strictEqual(ack.username, 'U Aung Kyaw');
    assert.deepStrictEqual(ack.newValue.messageIds, [Number(noticeId)]);
    assert.ok(ack.newValue.sharedTripDocs.includes(PARTNER_DOC), 'audit names shared-trip docs');
    const toast = w.calls.filter((c) => c.method === 'answerCallbackQuery').pop();
    assert.strictEqual(toast?.text, DEFAULT_DRIVER_TEMPLATES.tripChangeAckToast);
    assert.deepStrictEqual(w.repaints, [ASSIGN], 'card repainted after Ack');
    assert.ok(w.events.some((e) => e.topic === 'assignment.updated' && e.payload.requestId === REQ), 'panel refresh event');
    assert.ok(w.events.some((e) => e.topic === 'request.updated' && e.payload.requestId === REQ), 'panel refresh event');
  });

  await test('wrong chat cannot Acknowledge or clean the share notice', async () => {
    const w = build();
    await w.svc.sendLiveShareNotice(ASSIGN, { doc: DOC, partnerDoc: PARTNER_DOC, destination: 'Office', requester: 'Daw Hla' });
    const noticeId = w.tracker[0].messageId;
    await dispatchUpdate(w.svc, callbackUpdate('9999', `shareack:${ASSIGN}`, 'cb-wrong', noticeId));
    await flush(30);
    assert.ok(!w.calls.some((c) => c.method === 'deleteMessage'), 'no cleanup for wrong chat');
    assert.strictEqual(w.tracker[0].state, 'PENDING', 'still pending');
    assert.ok(!w.audits.some((a) => a.action === 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED'), 'no ack audit');
    assert.strictEqual(w.repaints.length, 0, 'no repaint for wrong chat');
    const toast = w.calls.filter((c) => c.method === 'answerCallbackQuery').pop();
    assert.strictEqual(toast?.text, DEFAULT_DRIVER_TEMPLATES.toastNoPermission);
  });

  await test('second Acknowledge tap is idempotent and does not duplicate audit/cleanup/repaint', async () => {
    const w = build();
    await w.svc.sendLiveShareNotice(ASSIGN, { doc: DOC, partnerDoc: PARTNER_DOC, destination: 'Office', requester: 'Daw Hla' });
    const noticeId = w.tracker[0].messageId;
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `shareack:${ASSIGN}`, 'cb-share-1', noticeId));
    await dispatchUpdate(w.svc, callbackUpdate(CHAT, `shareack:${ASSIGN}`, 'cb-share-2', noticeId));
    await flush(30);
    assert.strictEqual(w.audits.filter((a) => a.action === 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED').length, 1, 'one ack audit');
    assert.strictEqual(w.calls.filter((c) => c.method === 'deleteMessage').length, 1, 'one cleanup call');
    assert.strictEqual(w.repaints.length, 1, 'one repaint call');
    const toast = w.calls.filter((c) => c.method === 'answerCallbackQuery').pop();
    assert.strictEqual(toast?.text, DEFAULT_DRIVER_TEMPLATES.toastAlreadyRecorded);
  });

  await test('closed, completed or unlinked assignment gets no share notice', async () => {
    const released = build({ assignmentOver: { releasedAt: new Date() } });
    assert.strictEqual(await released.svc.sendLiveShareNotice(ASSIGN, { doc: DOC, partnerDoc: PARTNER_DOC }), false);
    assert.ok(!released.calls.some((c) => c.method === 'sendMessage'));
    const completed = build({ status: 'COMPLETED' });
    assert.strictEqual(await completed.svc.sendLiveShareNotice(ASSIGN, { doc: DOC, partnerDoc: PARTNER_DOC }), false);
    assert.ok(!completed.calls.some((c) => c.method === 'sendMessage'));
    const noChat = build({ assignmentOver: { driver: { name: 'No Chat', telegramChatId: null } } });
    assert.strictEqual(await noChat.svc.sendLiveShareNotice(ASSIGN, { doc: DOC, partnerDoc: PARTNER_DOC }), false);
    assert.ok(!noChat.calls.some((c) => c.method === 'sendMessage'));
  });

  await test('shared rider line includes the partner pickup location (HTML-escaped)', async () => {
    const body = buildAssignmentBody({
      request: { docNumber: 'CAR-A', requester: { fullName: 'First Rider' } },
      vehicle: { brandModel: 'Van', vehicleNo: 'V1' },
      carRequest: {
        destination: 'Main Dest', pickupLocation: 'Main Gate', startDate: new Date(), endDate: new Date(),
        timeSlot: 'FULL_DAY', purpose: null,
      },
    }, undefined, [{
      docNumber: 'CAR-B', destination: 'Site', pickupLocation: 'Gate & <2>', requester: { fullName: 'Daw & <B>' },
    }], DEFAULT_DRIVER_TEMPLATES);
    assert.ok(body.includes('• CAR-B — Site · Daw &amp; &lt;B&gt; · 📍 ကားထွက်မည့်နေရာ: Gate &amp; &lt;2&gt;'),
      'shared rider line carries the pickup label + escaped pickup');
    const noPickup = buildAssignmentBody({
      request: { docNumber: 'CAR-A', requester: { fullName: 'First Rider' } },
      vehicle: { brandModel: 'Van', vehicleNo: 'V1' },
      carRequest: {
        destination: 'Main Dest', pickupLocation: null, startDate: new Date(), endDate: new Date(),
        timeSlot: 'FULL_DAY', purpose: null,
      },
    }, undefined, [{ docNumber: 'CAR-C', destination: 'Town', pickupLocation: null, requester: { fullName: 'No Pickup' } }], DEFAULT_DRIVER_TEMPLATES);
    assert.ok(noPickup.includes('• CAR-C — Town · No Pickup · 📍 ကားထွက်မည့်နေရာ: —'), 'missing pickup falls back to dash');
  });

  await test('templates, DTO, Settings and service wiring carry the share notice and both requester notices', async () => {
    for (const k of ['liveShareNotice', 'carSharedLiveRequesterTitle', 'carSharedLiveRequesterBody']) {
      assert.ok(String(DEFAULT_DRIVER_TEMPLATES[k]).trim().length > 0, 'default exists: ' + k);
    }
    for (const ph of ['{doc}', '{partner}', '{destination}', '{requester}']) {
      assert.ok(String(DEFAULT_DRIVER_TEMPLATES.liveShareNotice).includes(ph), 'liveShareNotice placeholder: ' + ph);
    }
    assert.ok(String(DEFAULT_DRIVER_TEMPLATES.carAssignedLiveShareNote).includes('{p1}'), 'joining requester note names partner doc');
    assert.ok(String(DEFAULT_DRIVER_TEMPLATES.carAssignedLiveShareNote).includes('{p2}'), 'joining requester note names partner destination');
    const srcDir = path.join(__dirname, '..', 'src');
    const dto = fs.readFileSync(path.join(srcDir, 'settings', 'settings.controller.ts'), 'utf8');
    for (const k of ['liveShareNotice', 'carSharedLiveRequesterTitle', 'carSharedLiveRequesterBody']) {
      assert.ok(dto.includes(k + '?:'), 'DTO exposes ' + k);
    }
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    for (const k of ['liveShareNotice', 'carSharedLiveRequesterTitle', 'carSharedLiveRequesterBody']) {
      assert.ok(settings.includes(`'${k}'`) || settings.includes(`"${k}"`), 'Settings editor exposes ' + k);
    }
    const tg = fs.readFileSync(path.join(srcDir, 'telegram', 'telegram.service.ts'), 'utf8');
    assert.ok(tg.includes("role: 'SHARE_JOIN'"), 'share notice tracker role wired');
    assert.ok(tg.includes("action: 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED'"), 'share ack audit wired');
    assert.ok(tg.includes("startsWith('shareack:')"), 'shareack callback routed');
    assert.ok(tg.includes('sendLiveShareNotice('), 'public sendLiveShareNotice method present');
    assert.ok(tg.includes("status: { in: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] }"), 'shared rider lookup keeps COMPLETED members');
    assert.ok(tg.includes('pickupLocation: true'), 'shared rider lookup reads the partner pickup location');
    const svc = fs.readFileSync(path.join(srcDir, 'cars', 'cars.service.ts'), 'utf8');
    assert.ok(svc.includes('sendLiveShareNotice'), 'assign() sends the driver share notice');
    assert.ok(svc.includes('carSharedLiveRequesterTitle') && svc.includes('carSharedLiveRequesterBody'), 'assign() notifies existing requester A');
    assert.ok(svc.includes("'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED'"), 'CarPanel tripLog allowlist exposes the Share Ack audit');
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
