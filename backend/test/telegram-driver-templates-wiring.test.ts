/**
 * Admin-edited Driver Messages wording must reach the driver.
 *
 * Each test saves custom wording in system_settings
 * (`telegram.driver.templates`) and runs the REAL code path with a mocked
 * Prisma and a stubbed bot API. Every placeholder is filled, HTML is escaped
 * where the message uses HTML, and a partial save leaves other keys on the
 * built-in default.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-driver-templates-wiring.test.ts
 */
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');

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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-driver-wiring-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');
const { MeetingRoomsService } = require('../src/meeting-rooms/meeting-rooms.service');
const { DEFAULT_DRIVER_TEMPLATES, DRIVER_TEMPLATES_KEY } = require('../src/settings/driver-templates');
const { fillTemplate } = require('../src/settings/odo-reject-templates');

const DRIVER_CHAT = '4242';
type Row = Record<string, any>;

const CUSTOM = {
  toastAlreadyDone: 'CUSTOM-ALREADY-DONE',
  driverReassignNotice: 'CUSTOM-REASSIGN {doc} → {vehicle}',
  driverTimeChangeNotice: 'CUSTOM-TIME {doc} | {start} → {end}{note}',
  driverCancelledNotice: 'CUSTOM-CANCEL {doc} | {who} | {vehicle}{reason}',
  driverBindInvalid: 'CUSTOM-BIND-INVALID',
  driverBindExpired: 'CUSTOM-BIND-EXPIRED',
  driverBindInUse: 'CUSTOM-BIND-IN-USE',
  driverBindLinked: 'CUSTOM-BIND-LINKED {name}',
  meetDriverCard: 'CUSTOM-MEET {title} | {when} | {attendees} | {name} | {phone} | {driver}',
};

function code(ageMs: number): string {
  const ts = (Date.now() - ageMs).toString(36).toUpperCase();
  return `DRV-${ts}-TEST`;
}

function build(opts: { saved?: Row; driver?: Row | null; assignment?: Row | null } = {}) {
  const calls: Row[] = [];
  const audits: Row[] = [];
  const saved = opts.saved ?? CUSTOM;
  const prisma: any = {
    systemSetting: {
      findMany: async () => [{ key: DRIVER_TEMPLATES_KEY, value: JSON.stringify(saved) }],
      findUnique: async () => null,
    },
    telegramJoinRequest: { updateMany: async () => ({ count: 1 }) },
    driver: {
      findFirst: async () => opts.driver ?? null,
      findUnique: async () => opts.driver ?? null,
      update: async (a: Row) => ({ ...(opts.driver ?? {}), ...(a?.data ?? {}) }),
    },
    carAssignment: {
      findFirst: async () => opts.assignment ?? null,
      findUnique: async () => opts.assignment ?? null,
    },
  };
  const svc: any = new TelegramService(
    prisma,
    { log: async () => undefined } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  svc.audit = { log: async (e: Row) => audits.push(e) };
  svc.call = async (method: string, payload: Row) => {
    calls.push({ method, ...payload });
    return method === 'sendMessage' ? { message_id: 555 } : true;
  };
  svc.resendActiveAssignments = async () => undefined;
  return { svc, calls, audits };
}

const sendStart = (svc: any, raw: string) =>
  svc.handleUpdate({
    update_id: 1,
    message: { message_id: 1, chat: { id: Number(DRIVER_CHAT) }, from: { id: Number(DRIVER_CHAT) }, text: `/start ${raw}` },
  });

(async () => {
  console.log('telegram-driver-templates-wiring');

  await test('bind: invalid code sends Admin’s driverBindInvalid text', async () => {
    const { svc, calls } = build({ driver: null });
    await sendStart(svc, code(1000));
    const msg = calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert(msg, 'reply sent');
    assert.strictEqual(msg.text, CUSTOM.driverBindInvalid);
    assert.strictEqual(msg.parse_mode, undefined, 'plain text');
  });

  await test('bind: expired code sends Admin’s driverBindExpired text', async () => {
    const old = code(30 * 24 * 3600 * 1000);
    const { svc, calls } = build({ driver: { id: 'd-1', name: 'U Kyaw', telegramBindCode: old, telegramChatId: null } });
    await sendStart(svc, old);
    const msg = calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert.strictEqual(msg?.text, CUSTOM.driverBindExpired);
  });

  await test('bind: chat already linked elsewhere sends Admin’s driverBindInUse text', async () => {
    const fresh = code(1000);
    const { svc, calls } = build({
      driver: { id: 'd-1', name: 'U Kyaw', telegramBindCode: fresh, telegramChatId: '9999' },
    });
    await sendStart(svc, fresh);
    const msg = calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert.strictEqual(msg?.text, CUSTOM.driverBindInUse);
  });

  await test('bind: success sends Admin’s driverBindLinked with {name} filled (plain text)', async () => {
    const fresh = code(1000);
    const { svc, calls } = build({
      driver: { id: 'd-1', name: 'U Kyaw', telegramBindCode: fresh, telegramChatId: null },
    });
    await sendStart(svc, fresh);
    const msg = calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert.strictEqual(msg?.text, 'CUSTOM-BIND-LINKED U Kyaw');
    assert.strictEqual(msg.parse_mode, undefined, 'no MarkdownV2 leftover');
  });

  await test('bind: a partial saved row keeps the default for other bind messages', async () => {
    const old = code(30 * 24 * 3600 * 1000);
    const { svc, calls } = build({
      saved: { driverBindInvalid: 'ONLY-THIS-IS-CUSTOM' },
      driver: { id: 'd-1', name: 'U Kyaw', telegramBindCode: old, telegramChatId: null },
    });
    await sendStart(svc, old);
    const msg = calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert.strictEqual(msg?.text, DEFAULT_DRIVER_TEMPLATES.driverBindExpired);
  });

  await test('toast: Already done button uses Admin’s toastAlreadyDone text', async () => {
    const { svc, calls } = build();
    await svc.handleUpdate({
      update_id: 1,
      callback_query: {
        id: 'cb-done',
        data: 'noop:x',
        from: { id: Number(DRIVER_CHAT) },
        message: { message_id: 900, chat: { id: Number(DRIVER_CHAT) } },
      },
    });
    const cb = calls.find((c) => c.method === 'answerCallbackQuery');
    assert.strictEqual(cb?.text, CUSTOM.toastAlreadyDone);
  });

  await test('toast: both Already-done sites and no old toastStageDone key', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'telegram', 'telegram.service.ts'), 'utf8');
    assert.strictEqual((src.match(/\.toastAlreadyDone/g) ?? []).length, 2, 'both sites use toastAlreadyDone');
    assert.ok(!src.includes('toastStageDone'), 'old duplicate key is gone');
  });

  await test('reassign notice: Admin template fills {doc} and {vehicle} (HTML escaped)', async () => {
    const { svc, calls } = build({ driver: { id: 'd-prev', name: 'U Old', telegramChatId: DRIVER_CHAT } });
    await svc.notifyDriverOfReassign('req-1', 'CAR-202612-0001', 'd-prev', 'YC-9999 Toyota & Co');
    const msg = calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert.strictEqual(msg?.text, 'CUSTOM-REASSIGN CAR-202612-0001 → YC-9999 Toyota &amp; Co');
    assert.strictEqual(msg.parse_mode, 'HTML');
  });

  await test('time-change notice: Admin template fills {doc}/{start}/{end}/{note}', async () => {
    const { svc, calls } = build({ driver: { id: 'd-1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT } });
    const start = new Date('2026-12-07T02:30:00Z');
    const end = new Date('2026-12-07T04:30:00Z');
    await svc.notifyDriverOfTimeChange('req-1', 'CAR-202612-0001', 'd-1', start, end, 'ရွှေ့မည်');
    let msg = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT).pop();
    assert(msg?.text.startsWith('CUSTOM-TIME CAR-202612-0001 | '), 'custom template with doc');
    assert(msg.text.includes(' → '), 'start/end filled');
    assert(msg.text.endsWith('\nNote: ရွှေ့မည်'), 'note appended');
    await svc.notifyDriverOfTimeChange('req-1', 'CAR-202612-0001', 'd-1', start, end);
    msg = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT).pop();
    assert(!msg.text.includes('Note:'), 'no note when comment is empty');
  });

  await test('cancel notice (no card): Admin template fills {doc}/{who}/{vehicle}/{reason}', async () => {
    const assignment = {
      telegramMessageId: null,
      driver: { name: 'U Kyaw', telegramChatId: DRIVER_CHAT },
      vehicle: { vehicleNo: 'YC-1234', brandModel: 'Toyota' },
      request: { docNumber: 'CAR-202612-0001' },
    };
    const { svc, calls } = build({ assignment });
    await svc.notifyDriverOfCancellation('req-1', 'CAR-202612-0001', 'မလိုအပ်တော့ပါ', 'requester');
    let msg = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT).pop();
    assert.strictEqual(msg?.text, 'CUSTOM-CANCEL CAR-202612-0001 | the requester | YC-1234\nReason: မလိုအပ်တော့ပါ');
    assert.strictEqual(msg.parse_mode, 'HTML');
    await svc.notifyDriverOfCancellation('req-1', 'CAR-202612-0001', undefined, 'administration');
    msg = calls.filter((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT).pop();
    assert.strictEqual(msg?.text, 'CUSTOM-CANCEL CAR-202612-0001 | Administration | YC-1234');
  });

  await test('meeting driver card: Admin’s meetDriverCard fills every placeholder', async () => {
    const sent: Row[] = [];
    const prisma: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'req-m1',
          docNumber: 'MR-202612-0001',
          requester: { fullName: 'Daw & Hla', employee: { phone: '09-123' } },
          meetingRequest: {
            title: 'A <B> meeting',
            startTime: new Date('2026-12-07T02:30:00Z'),
            endTime: new Date('2026-12-07T04:30:00Z'),
            attendees: 5,
            reservedDriver: true,
            itAssist: false,
          },
        }),
      },
      driver: {
        findMany: async () => [{ name: 'U Kyaw', telegramChatId: DRIVER_CHAT }],
      },
      meetingRoomRequest: { findUnique: async () => ({ participants: [] }) },
      employee: { findMany: async () => [] },
    };
    const telegram: any = {
      sendRaw: async (chatId: string, text: string) => sent.push({ chatId, text }),
      driverTemplates: async () => ({ ...DEFAULT_DRIVER_TEMPLATES, ...CUSTOM }),
    };
    const svc = new MeetingRoomsService(
      prisma,
      {} as any,
      { notifyMany: async () => undefined } as any,
      { log: async () => undefined } as any,
      { usersWithPermissions: async () => [] } as any,
      telegram,
    );
    await svc.notifySupportTeams('req-m1');
    assert.strictEqual(sent.length, 1, 'one driver received the card');
    assert.strictEqual(sent[0].chatId, DRIVER_CHAT);
    assert(sent[0].text.startsWith('CUSTOM-MEET A &lt;B&gt; meeting | '), 'title escaped + custom wording');
    assert(sent[0].text.includes(' | 5 | Daw &amp; Hla |  (09-123) | U Kyaw'), 'all placeholders filled');
    assert.ok(sent[0].text.includes(' → '), 'when filled');
    // sanity: the same template would fill from the default shape too
    assert.strictEqual(fillTemplate('X {name}', { name: 'Y' }), 'X Y');
  });

  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
