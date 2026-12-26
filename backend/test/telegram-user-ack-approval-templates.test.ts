/**
 * Admin-edited wording for user bind/join messages, announcement ack toasts and
 * the admin approval card must reach Telegram.
 *
 * Saves custom text in system_settings (`telegram.driver.templates`) and runs
 * the REAL TelegramService / TelegramCarActionsService with mocked Prisma and
 * a stubbed bot API.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-user-ack-approval-templates.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-user-ack-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');
const { TelegramCarActionsService } = require('../src/cars/telegram-car-actions.service');
const { bindTelegramApi, dispatchUpdate, withTelegramConfig } = require('./telegram-harness');
const { DEFAULT_DRIVER_TEMPLATES, DRIVER_TEMPLATES_KEY, normalizeDriverTemplates, stripDefaultDriverTemplates } = require('../src/settings/driver-templates');

type Row = Record<string, any>;
const CHAT = '4242';

const CUSTOM: Row = {
  bindInvalid: 'C-BIND-INVALID',
  userBindInvalid: 'C-USER-INVALID',
  userBindExpired: 'C-USER-EXPIRED',
  userBindInUse: 'C-USER-INUSE {name}',
  userBindLinked: 'C-USER-LINKED {name}',
  joinAlreadyLinked: 'C-JOIN-ALREADY {name}',
  joinWelcome: 'C-JOIN-WELCOME',
  joinApprovedUser: 'C-JOIN-USER {name}',
  joinApprovedDriver: 'C-JOIN-DRIVER {name}',
  joinRejected: 'C-JOIN-REJECTED',
  joinReassigned: 'C-JOIN-REASSIGN {name} / {prev}',
  ackNotLinked: 'C-ACK-NOTLINKED',
  ackClosed: 'C-ACK-CLOSED',
  ackNotTargeted: 'C-ACK-NOTTARGET',
  ackAlready: 'C-ACK-ALREADY',
  ackButtonDone: 'C-ACK-BTN',
  ackThanks: 'C-ACK-THANKS {name}',
  approvalCard: 'C-CARD {doc} | {title} | {requester} | {when} | {pastWarn} | {dest} | {special} | {why}',
  approvalBtnApprove: 'C-APPROVE',
  approvalBtnReject: 'C-REJECT',
  approvalShift30: 'C-SHIFT30',
  approvalShift60: 'C-SHIFT60',
  approvalBtnOpen: 'C-OPEN',
  approvalBtnAssignCar: 'C-ASSIGN',
  approvalApprovedCard: 'C-APPROVED {doc} | {time} | {by} | {when}',
  approvalApprovedToast: 'C-APPROVED-TOAST',
  approvalApproveFailedCard: 'C-APPFAIL {error}',
  approvalApproveFailedToast: 'C-APPFAIL-TOAST',
  approvalRejectPrompt: 'C-REJPROMPT {doc}',
  approvalRejectPromptToast: 'C-REJPROMPT-TOAST',
  approvalRejectExpired: 'C-REJEXPIRED {doc}',
  approvalRejectCancelled: 'C-REJCANCELLED {doc}',
  approvalRejectedCard: 'C-REJECTED {doc} | {reason} | {by} | {time}',
  approvalRejectFailed: 'C-REJFAIL {error}',
  approvalOpenToast: 'C-OPEN-TOAST',
  approvalShiftBadRequest: 'C-SHIFT-BAD',
  approvalShiftNoPerm: 'C-SHIFT-NOPERM',
  approvalShiftNotPending: 'C-SHIFT-NOTPENDING',
  approvalShiftNotFound: 'C-SHIFT-NOTFOUND',
  approvalShiftFailed: 'C-SHIFT-FAIL {error}',
  approvalRequestNotFound: 'C-REQ-NOTFOUND',
  approvalRejectNotPending: 'C-REJ-NOTPENDING {status}',
};

function code(prefix: string, ageMs = 1000): string {
  const ts = (Date.now() - ageMs).toString(36).toUpperCase();
  return `${prefix}-${ts}-TEST`;
}

function buildTg(over: { userFindFirst?: (args: Row) => any; driverFindFirst?: any; driverFindUnique?: any; join?: any; user?: any; announcement?: any; read?: any; requestDoc?: any } = {}) {
  const calls: Row[] = [];
  const audits: Row[] = [];
  const saved = CUSTOM;
  const prisma: any = {
    systemSetting: {
      findMany: async () => [{ key: DRIVER_TEMPLATES_KEY, value: JSON.stringify(saved) }],
      findUnique: async () => null,
    },
    telegramJoinRequest: {
      updateMany: async () => ({ count: 1 }),
      upsert: async () => ({}),
      findUnique: async () => over.join ?? null,
      update: async () => ({}),
    },
    driver: {
      findFirst: async () => over.driverFindFirst ?? null,
      findUnique: async () => over.driverFindUnique ?? null,
      update: async () => ({}),
    },
    user: {
      findFirst: async (args: Row) => (over.userFindFirst ? over.userFindFirst(args) : null),
      findUnique: async () => over.user ?? null,
      update: async () => ({}),
    },
    announcement: { findUnique: async () => over.announcement ?? null },
    announcementRead: {
      findUnique: async () => over.read ?? null,
      upsert: async () => ({}),
    },
    requestDocument: { findUnique: async () => over.requestDoc ?? null },
    $transaction: async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)),
  };
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async (e: Row) => audits.push(e) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 555 } : true) });
  svc.resendActiveAssignments = async () => undefined;
  return { svc, calls, audits };
}

const startMsg = (svc: any, text: string) =>
  dispatchUpdate(svc, { update_id: 1, message: { message_id: 1, chat: { id: Number(CHAT) }, from: { id: Number(CHAT) }, text } });

const sentTo = (calls: Row[]) => calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === CHAT);

(async () => {
  console.log('telegram-user-ack-approval-templates');

  await test('bind: unknown prefix / invalid user code / expired code use Admin text', async () => {
    const a = buildTg();
    await startMsg(a.svc, '/start WRONG-123');
    assert.strictEqual(sentTo(a.calls).pop()?.text, CUSTOM.bindInvalid);

    const b = buildTg({ userFindFirst: () => null });
    await startMsg(b.svc, `/start ${code('USR')}`);
    assert.strictEqual(sentTo(b.calls).pop()?.text, CUSTOM.userBindInvalid);

    const old = code('USR', 30 * 24 * 3600 * 1000);
    let first = true;
    const c = buildTg({ userFindFirst: () => { if (first) { first = false; return { id: 'u1', username: 'daw', fullName: 'Daw Hla', telegramBindCode: old }; } return null; } });
    await startMsg(c.svc, `/start ${old}`);
    assert.strictEqual(sentTo(c.calls).pop()?.text, CUSTOM.userBindExpired);
  });

  await test('bind: already linked elsewhere uses Admin userBindInUse with {name}', async () => {
    const fresh = code('USR');
    let calls = 0;
    const { svc, calls: tgCalls } = buildTg({
      userFindFirst: () => (++calls === 1 ? { id: 'u1', username: 'daw', fullName: 'Daw Hla', telegramBindCode: fresh } : { id: 'u2', fullName: 'Other User' }),
    });
    await startMsg(svc, `/start ${fresh}`);
    assert.strictEqual(sentTo(tgCalls).pop()?.text, 'C-USER-INUSE Other User');
  });

  await test('bind: user link success uses Admin userBindLinked, plain text with {name}', async () => {
    const fresh = code('USR');
    let first = true;
    const { svc, calls } = buildTg({ userFindFirst: () => { if (first) { first = false; return { id: 'u1', username: 'daw', fullName: 'Daw Hla', telegramBindCode: fresh }; } return null; } });
    await startMsg(svc, `/start ${fresh}`);
    const msg = sentTo(calls).pop();
    assert.strictEqual(msg?.text, 'C-USER-LINKED Daw Hla');
    assert.strictEqual(msg.parse_mode, undefined, 'plain text');
  });

  await test('join: plain /start welcome and already-linked use Admin text', async () => {
    let first = true;
    const b = buildTg({ userFindFirst: () => (first ? null : { fullName: 'Daw Hla' }), driverFindFirst: null });
    // first user.findFirst in plain /start checks already linked → null → welcome
    await startMsg(b.svc, '/start');
    assert.strictEqual(sentTo(b.calls).pop()?.text, CUSTOM.joinWelcome);

    const a = buildTg({ userFindFirst: () => ({ fullName: 'Daw Hla' }) });
    await startMsg(a.svc, '/start');
    assert.strictEqual(sentTo(a.calls).pop()?.text, 'C-JOIN-ALREADY Daw Hla');
  });

  await test('join: approve user/driver and reject use Admin text', async () => {
    const join = { id: 'j1', status: 'PENDING', chatId: CHAT, tgUsername: 'daw' };
    const a = buildTg({ join, user: { id: 'u1', username: 'daw', fullName: 'Daw Hla' } });
    await a.svc.approveJoin('j1', { userId: 'u1' }, { userId: 'adm', username: 'admin' });
    assert.strictEqual(sentTo(a.calls).pop()?.text, 'C-JOIN-USER Daw Hla');

    const b = buildTg({ join, driverFindUnique: { id: 'd1', name: 'U Kyaw', telegramChatId: null } });
    await b.svc.approveJoin('j1', { driverId: 'd1' }, { userId: 'adm', username: 'admin' });
    assert.strictEqual(sentTo(b.calls).pop()?.text, 'C-JOIN-DRIVER U Kyaw');

    const c = buildTg({ join });
    await c.svc.rejectJoin('j1', { userId: 'adm', username: 'admin' });
    assert.strictEqual(sentTo(c.calls).pop()?.text, CUSTOM.joinRejected);
  });

  await test('join: reassign uses Admin joinReassigned with {name} and {prev}', async () => {
    const join = { id: 'j1', status: 'APPROVED', chatId: CHAT, tgUsername: 'daw' };
    const prevUser = { id: 'old', username: 'old', fullName: 'Old Name' };
    const { svc, calls } = buildTg({
      join,
      user: { id: 'u1', username: 'daw', fullName: 'New Name' },
      userFindFirst: (args: Row) => (args?.where?.id ? null : prevUser),
    });
    await svc.reassignJoin('j1', { userId: 'u1' }, { userId: 'adm', username: 'admin' });
    assert.strictEqual(sentTo(calls).pop()?.text, 'C-JOIN-REASSIGN New Name / Old Name (old)');
  });

  await test('announcement ack: toasts + done button + thanks use Admin text', async () => {
    const a = buildTg({
      userFindFirst: () => ({ id: 'u1', fullName: 'Daw Hla' }),
      announcement: { id: 'ann-1', code: 'ANN-1', title: 't', requiresAck: true, status: 'PUBLISHED' },
    });
    await dispatchUpdate(a.svc, {
      update_id: 1,
      callback_query: { id: 'cb1', data: 'anack:ann-1', from: { id: Number(CHAT) }, message: { message_id: 900, chat: { id: Number(CHAT) } } },
    });
    const doneBtn = a.calls.find((c) => c.method === 'editMessageReplyMarkup')?.reply_markup?.inline_keyboard?.[0]?.[0]?.text;
    assert.strictEqual(doneBtn, CUSTOM.ackButtonDone);
    assert.strictEqual(a.calls.find((c) => c.method === 'answerCallbackQuery')?.text, 'C-ACK-THANKS Daw Hla');
  });

  await test('announcement ack: unlinked / closed / already acked toasts use Admin text', async () => {
    const unlinked = buildTg({ userFindFirst: () => null });
    await dispatchUpdate(unlinked.svc, { update_id: 1, callback_query: { id: 'c0', data: 'anack:a', from: { id: Number(CHAT) } } });
    assert.strictEqual(unlinked.calls.find((c) => c.method === 'answerCallbackQuery')?.text, CUSTOM.ackNotLinked);

    const closed = buildTg({ userFindFirst: () => ({ id: 'u1', fullName: 'D' }), announcement: { id: 'a', status: 'DRAFT', requiresAck: true } });
    await dispatchUpdate(closed.svc, { update_id: 1, callback_query: { id: 'c1', data: 'anack:a', from: { id: Number(CHAT) } } });
    assert.strictEqual(closed.calls.find((c) => c.method === 'answerCallbackQuery')?.text, CUSTOM.ackClosed);

    const already = buildTg({
      userFindFirst: () => ({ id: 'u1', fullName: 'D' }),
      announcement: { id: 'a', status: 'PUBLISHED', requiresAck: true },
      read: { ackAt: new Date() },
    });
    await dispatchUpdate(already.svc, { update_id: 1, callback_query: { id: 'c2', data: 'anack:a', from: { id: Number(CHAT) } } });
    assert.strictEqual(already.calls.find((c) => c.method === 'answerCallbackQuery')?.text, CUSTOM.ackAlready);
  });

  // ---------------- admin approval card ----------------
  function buildCar(over: { request?: any; perm?: string[] } = {}) {
    const calls: Row[] = [];
    const req = over.request === undefined ? {
      id: 'req-1', docNumber: 'CAR-202612-0001', status: 'PENDING_APPROVAL', title: '<Airport>', description: 'why text',
      requester: { fullName: 'Daw & Hla' },
      carRequest: {
        destination: 'Airport', pickupLocation: 'Office', passengers: 2, specialRequest: 'VIP',
        startDate: new Date('2099-12-07T02:30:00Z'), endDate: new Date('2099-12-07T04:30:00Z'),
      },
    } : over.request;
    const prisma: any = {
      requestDocument: { findUnique: async () => req },
      user: { findMany: async () => [{ telegramChatId: 'adm-1' }], findFirst: async () => ({ id: 'u-1', username: 'admin', fullName: 'Admin A' }) },
      carRequest: { findUnique: async () => ({ startDate: new Date('2099-12-07T02:30:00Z'), endDate: new Date('2099-12-07T04:30:00Z') }) },
      telegramJoinRequest: { updateMany: async () => ({ count: 1 }) },
    };
    const workflow: any = {
      approverUserIds: async () => ['u-1'],
      approve: async () => undefined,
      reject: async () => undefined,
    };
    const cars: any = { adminShiftTime: async () => undefined };
    const telegram: any = {
      driverTemplates: async () => ({ ...DEFAULT_DRIVER_TEMPLATES, ...CUSTOM }),
      sendRaw: async (chatId: string, text: string, opts?: Row) => calls.push({ method: 'sendRaw', chatId, text, opts }),
      answer: async (cb: string, text: string) => calls.push({ method: 'answer', cb, text }),
      editCallbackMessage: async (chatId: string, cb: string, text: string, opts?: Row) => calls.push({ method: 'editCB', chatId, cb, text, opts }),
      editMessage: async (chatId: string, messageId: number, text: string) => calls.push({ method: 'editMsg', chatId, messageId, text }),
      peekCallbackMessage: () => undefined,
    };
    const svc: any = new TelegramCarActionsService(
      prisma,
      { log: async () => undefined },
      workflow,
      cars,
      telegram,
      { forUser: async () => over.perm ?? ['cars.assign'] },
    );
    svc.wire();
    return { svc, calls, prisma, telegram };
  }

  await test('approval card: offer uses Admin card template and button labels', async () => {
    const { svc, calls } = buildCar();
    await svc.offerApprovalButtons('req-1');
    const card = calls.find((c) => c.method === 'sendRaw');
    assert(card, 'card sent');
    assert(card.text.startsWith('C-CARD CAR-202612-0001 | &lt;Airport&gt; | Daw &amp; Hla | '), 'card fields escaped + filled: ' + card.text);
    assert(card.text.includes('🗺 Airport'), 'dest filled');
    assert(card.text.includes('⭐ Special: VIP'), 'special filled');
    assert(card.text.includes('📝 why text'), 'why filled');
    const btns = card.opts.reply_markup.inline_keyboard.flat().map((b: Row) => b.text);
    assert.deepStrictEqual(btns, [CUSTOM.approvalBtnApprove, CUSTOM.approvalBtnReject, CUSTOM.approvalShift30, CUSTOM.approvalShift60, CUSTOM.approvalBtnOpen]);
    assert(card.opts.reply_markup.inline_keyboard.flat().some((b: Row) => b.callback_data === 'wfa:approve:req-1'), 'approve callback kept');
  });

  await test('approval card: approve paints Admin approved card, button and toast', async () => {
    const { svc, calls } = buildCar();
    await svc.handleAction('wfa:approve:req-1', 'adm-1', 'cb-approve');
    const painted = calls.find((c) => c.method === 'editCB');
    assert(painted?.text.startsWith('C-APPROVED CAR-202612-0001 | '), 'custom approved card: ' + painted?.text);
    assert(painted.text.includes('| admin |'));
    const btns = painted.opts.inline_keyboard.flat().map((b: Row) => b.text);
    assert.deepStrictEqual(btns, [CUSTOM.approvalBtnAssignCar, CUSTOM.approvalBtnOpen]);
    assert.strictEqual(calls.find((c) => c.method === 'answer')?.text, CUSTOM.approvalApprovedToast);
  });

  await test('approval card: reject prompt, rejected card and cancel use Admin text', async () => {
    const a = buildCar();
    await a.svc.handleAction('wfa:rej:req-1', 'adm-1', 'cb-rej');
    assert.strictEqual(a.calls.find((c) => c.method === 'sendRaw')?.text, 'C-REJPROMPT CAR-202612-0001');
    assert.strictEqual(a.calls.find((c) => c.method === 'answer')?.text, CUSTOM.approvalRejectPromptToast);
    await a.telegram.rejects.handleText('Not needed', 'adm-1');
    const outcome = a.calls.filter((c) => c.method === 'sendRaw').pop();
    assert(outcome.text.startsWith('C-REJECTED CAR-202612-0001 | Not needed | admin | '), 'custom rejected card: ' + outcome.text);

    const b = buildCar();
    await b.svc.handleAction('wfa:rej:req-1', 'adm-1', 'cb-rej2');
    await b.telegram.rejects.handleText('/cancel', 'adm-1');
    assert.strictEqual(b.calls.filter((c) => c.method === 'sendRaw').pop()?.text, 'C-REJCANCELLED CAR-202612-0001');
  });

  await test('approval card: open toast, shift permission and not-found toasts use Admin text', async () => {
    const a = buildCar();
    await a.svc.handleAction('wfa:noop:req-1', 'adm-1', 'cb-n');
    assert.strictEqual(a.calls.find((c) => c.method === 'answer')?.text, CUSTOM.approvalOpenToast);

    const b = buildCar({ perm: [] });
    // B-R4: shift buttons carry a token from the offered card
    await b.svc.offerApprovalButtons('req-1');
    const shiftBtn = b.calls
      .filter((c) => c.method === 'sendRaw')
      .flatMap((c) => c.opts?.reply_markup?.inline_keyboard?.flat() ?? [])
      .find((x: Row) => String(x.callback_data ?? '').startsWith('wfa:ashift:'));
    assert(shiftBtn, 'shift button is on the card');
    await b.svc.handleAction(shiftBtn.callback_data, 'adm-1', 'cb-s');
    assert.strictEqual(b.calls.find((c) => c.method === 'answer')?.text, CUSTOM.approvalShiftNoPerm);

    const c = buildCar({ request: null });
    await c.svc.handleAction('wfa:approve:req-1', 'adm-1', 'cb-nf');
    assert.strictEqual(c.calls.find((c) => c.method === 'answer')?.text, CUSTOM.approvalRequestNotFound);
  });

  await test('Phase 6 requester reminder & Admin wait-cap keys: override, normalize, strip, DTO, Settings and service wiring', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const keys = [
      'requestT30Title', 'requestT30Body',
      'requesterOverdueTitle', 'requesterOverdueBody',
      'waitCapReachedText',
      'adminWaitCapTitle', 'adminWaitCapBody', 'adminWaitCapButton',
      'adminWaitReasonPrompt', 'adminWaitExtendedText',
    ];
    const defaults = DEFAULT_DRIVER_TEMPLATES as Row;
    const dto = fs.readFileSync(path.join(__dirname, '..', 'src', 'settings', 'settings.controller.ts'), 'utf8');
    const tg = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    const reminders = fs.readFileSync(path.join(__dirname, '..', 'src', 'cars', 'trip-reminders.service.ts'), 'utf8');
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const settings = fs.readFileSync(path.join(feSrc, 'pages', 'Settings.tsx'), 'utf8');
    for (const k of keys) {
      const custom = 'C-P6-' + k;
      assert.strictEqual(typeof defaults[k], 'string', 'default exists: ' + k);
      assert.strictEqual((normalizeDriverTemplates({ [k]: custom } as Row) as Row)[k], custom, 'override wins: ' + k);
      assert.strictEqual((normalizeDriverTemplates({ [k]: '   ' } as Row) as Row)[k], defaults[k], 'blank falls back: ' + k);
      assert.strictEqual((stripDefaultDriverTemplates({ [k]: custom } as Row) as Row)[k], custom, 'override kept: ' + k);
      assert.strictEqual(k in (stripDefaultDriverTemplates({ [k]: defaults[k] } as Row) as Row), false, 'default stripped: ' + k);
      assert.ok(dto.includes(k + '?:'), 'DTO field: ' + k);
      assert.ok(settings.includes("['" + k + "',"), 'Settings field: ' + k);
      assert.ok(tg.includes(k) || reminders.includes(k), 'service uses: ' + k);
    }
    for (const k of ['waitCapReachedText', 'adminWaitCapTitle', 'adminWaitCapBody', 'adminWaitCapButton', 'adminWaitReasonPrompt', 'adminWaitExtendedText']) {
      assert.ok(tg.includes('tpl.' + k), 'TelegramService reads ' + k);
    }
  });

  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
