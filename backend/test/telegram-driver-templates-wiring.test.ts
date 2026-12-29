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
const { NotificationsService } = require('../src/notifications/notifications.service');
const { MeetingRoomsService } = require('../src/meeting-rooms/meeting-rooms.service');
const { TelegramCarActionsService } = require('../src/cars/telegram-car-actions.service');
const { AnnouncementsService } = require('../src/announcements/announcements.service');
const { FerryTelegramService } = require('../src/cars/ferry-telegram.service');
const { CarsService } = require('../src/cars/cars.service');
const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { LicenseRemindersService } = require('../src/licenses/license-reminders.service');
const { ClamavAlertsService } = require('../src/settings/clamav-alerts.service');
const { FleetService } = require('../src/fleet/fleet.service');
const { FerryRemindersService } = require('../src/cars/ferry-reminders.service');
const { DEFAULT_DRIVER_TEMPLATES, DRIVER_TEMPLATES_KEY } = require('../src/settings/driver-templates');
const { fillTemplate } = require('../src/settings/odo-reject-templates');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, messageUpdate, mirroredMessage, photoUpdate, texts } = require('./telegram-harness');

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

function build(opts: { saved?: Row; driver?: Row | null; assignment?: Row | null; fileOk?: boolean } = {}) {
  const calls: Row[] = [];
  const audits: Row[] = [];
  const saved = opts.saved ?? CUSTOM;
  const settings = [
    { key: DRIVER_TEMPLATES_KEY, value: JSON.stringify(saved) },
    { key: 'telegram.bot_token', value: 'TESTTOKEN' },
    { key: 'telegram.enabled', value: 'true' },
  ];
  const prisma: any = {
    systemSetting: {
      findMany: async ({ where }: Row = {}) => {
        const keys: string[] = where?.key?.in ?? [];
        return keys.length ? settings.filter((r) => keys.includes(r.key)) : settings;
      },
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
      update: async () => ({}),
    },
  };
  const svc: any = new TelegramService(
    prisma,
    { log: async (e: Row) => audits.push(e) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  bindTelegramApi(svc, calls, { messageId: 555, ...(opts.fileOk === false ? { fileOk: false } : {}) });
  svc.resendActiveAssignments = async () => undefined;
  return { svc, calls, audits };
}

const sendStart = (svc: any, raw: string) =>
  dispatchUpdate(svc, {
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
    await dispatchUpdate(svc, {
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
    assert.ok((src.match(/\.toastAlreadyDone/g) ?? []).length >= 3, 'all already-done sites use toastAlreadyDone');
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

  // ============================================================ runtime wiring:
  // Admin overrides from system_settings must reach the REAL Telegram API calls
  // (captured at telegram.call) for the new key groups, not only the source pins.
  function stack(saved: Row) {
    const calls: Row[] = [];
    const settings = [
      { key: DRIVER_TEMPLATES_KEY, value: JSON.stringify(saved) },
      { key: 'telegram.bot_token', value: 'TESTTOKEN' },
      { key: 'telegram.enabled', value: 'true' },
    ];
    const prisma: any = {
      systemSetting: {
        findMany: async ({ where }: Row = {}) => {
          const keys: string[] = where?.key?.in ?? [];
          return keys.length ? settings.filter((r) => keys.includes(r.key)) : settings;
        },
        findUnique: async ({ where }: Row = {}) => {
          if (where?.key === DRIVER_TEMPLATES_KEY) return settings[0];
          if (where?.key === 'telegram.web_url') return { value: 'https://ams.test' };
          return null;
        },
      },
      user: {
        findUnique: async ({ where }: Row = {}) => (where?.id ? { telegramChatId: 'chat-' + where.id } : null),
        findFirst: async () => null,
        findMany: async () => [],
      },
      notification: {
        create: async (p: Row) => ({ id: 'n1', ...p.data }),
        createMany: async () => ({ count: 1 }),
      },
    };
    const telegram: any = new TelegramService(
      prisma,
      { log: async () => undefined } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    bindTelegramApi(telegram, calls);
    const notifications: any = new NotificationsService(
      prisma,
      telegram,
      { publish: () => undefined } as any,
    );
    return { prisma, telegram, notifications, calls };
  }

  await test('runtime /assign: overrides reach the bot API (no perm, queue, not found, wrong status)', async () => {
    const O = {
      assignNoPerm: 'CUSTOM-ASSIGN-NOPERM',
      assignRequestNotFound: 'CUSTOM-ASSIGN-NOTFOUND {doc}',
      assignQueueEmpty: 'CUSTOM-ASSIGN-QUEUE-EMPTY',
      assignQueueHeader: 'CUSTOM-ASSIGN-QUEUE-HEADER {count}',
      assignQueueItem: 'CUSTOM-ASSIGN-QUEUE-ITEM {doc} {title} {requester}',
      assignWrongStatus: 'CUSTOM-ASSIGN-WRONG {doc} {status}',
      assignAssignedCard: 'CUSTOM-ASSIGN-CARD {doc} {who} {by} {time}',
      assignAssignedToast: 'CUSTOM-ASSIGN-TOAST',
      assignFailedCard: 'CUSTOM-ASSIGN-FAILCARD {error}',
      assignFailedToast: 'CUSTOM-ASSIGN-FAILTOAST',
    };
    const st = stack(O);
    let perms: string[] = [];
    let findFirst: any = null;
    let findMany: any[] = [];
    let failAssign = false;
    st.prisma.user.findFirst = async () => ({ id: 'u-admin', username: 'admin', fullName: 'Admin' });
    st.prisma.requestDocument = {
      findFirst: async () => findFirst,
      findMany: async () => findMany,
      findUnique: async () => ({ docNumber: 'CAR-202612-0001' }),
    };
    st.prisma.carRequest = { findUnique: async () => ({ endDate: new Date(Date.now() + 3600_000) }) };
    st.prisma.driver = {
      findUnique: async () => ({ name: 'U Driver' }),
      findMany: async () => [{ id: 'd1', name: 'U Driver' }],
    };
    const winStart = new Date(Date.now() - 3600_000);
    const winEnd = new Date(Date.now() + 3600_000);
    st.prisma.requestDocument.findUnique = async () => ({
      id: 'r1', docNumber: 'CAR-202612-0001', status: 'APPROVED',
      requester: { fullName: 'Daw A' },
      carRequest: { destination: 'Office', startDate: winStart, endDate: winEnd, specialRequest: null, assignment: null },
    });
    st.prisma.carRequest = {
      findUnique: async () => ({ endDate: winEnd }),
      findMany: async () => [],
    };
    st.prisma.vehicleUnavailability = { findMany: async () => [] };
    st.prisma.carAssignment = { findMany: async () => [] };
    st.prisma.driverAbsence = { findMany: async () => [] };
    st.prisma.vehicle = {
      findMany: async () => [{ id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Hiace' }],
      findUnique: async () => ({ vehicleNo: 'YC-1234', brandModel: 'Hiace' }),
    };
    const permissions: any = { forUser: async () => perms };
    const cars: any = { assign: async () => { if (failAssign) throw new Error('boom'); return {}; } };
    const svc: any = new TelegramCarActionsService(
      st.prisma, { log: async () => undefined } as any, {} as any, cars, st.telegram, permissions,
    );
    svc.wire();

    await svc.handleCommand('/assign', 'admin-chat');
    assert.strictEqual(texts(st.calls).pop(), 'CUSTOM-ASSIGN-NOPERM');

    perms = ['cars.assign'];
    await svc.handleCommand('/assign', 'admin-chat');
    assert.strictEqual(texts(st.calls).pop(), 'CUSTOM-ASSIGN-QUEUE-EMPTY');

    findMany = [{ docNumber: 'CAR-202612-0009', title: 'Site visit', requester: { fullName: 'Daw A' }, carRequest: { destination: 'Office', startDate: new Date(), endDate: new Date() } }];
    await svc.handleCommand('/assign', 'admin-chat');
    const queue = texts(st.calls).pop() ?? '';
    assert(queue.startsWith('CUSTOM-ASSIGN-QUEUE-HEADER 1\n\n'), 'queue header override');
    assert(queue.includes('CUSTOM-ASSIGN-QUEUE-ITEM CAR-202612-0009 Site visit Daw A'), 'queue item override');

    findFirst = null;
    await svc.handleCommand('/assign CAR-202612-0001', 'admin-chat');
    assert.strictEqual(texts(st.calls).pop(), 'CUSTOM-ASSIGN-NOTFOUND CAR-202612-0001');

    findFirst = { id: 'r1', docNumber: 'CAR-202612-0001', status: 'PENDING_APPROVAL', carRequest: { assignment: null } };
    await svc.handleCommand('/assign CAR-202612-0001', 'admin-chat');
    assert.strictEqual(texts(st.calls).pop(), 'CUSTOM-ASSIGN-WRONG CAR-202612-0001 PENDING_APPROVAL');

    const pickDriverCallback = async (seq: number): Promise<string> => {
      findFirst = { id: 'r1', docNumber: 'CAR-202612-0001', status: 'APPROVED', carRequest: { assignment: null } };
      await svc.handleCommand('/assign CAR-202612-0001', 'admin-chat');
      const picker = st.calls
        .filter((c: any) => c.method === 'sendMessage' && JSON.stringify(c.reply_markup ?? {}).includes('wfa:pv:'))
        .pop();
      const vehCb = picker.reply_markup.inline_keyboard.flat().find((b: any) => String(b.callback_data).startsWith('wfa:pv:')).callback_data;
      await dispatchUpdate(st.telegram, {
        update_id: 50 + seq * 2,
        callback_query: { id: `cb-pv-${seq}`, data: vehCb, from: { id: 'admin-chat', username: 'admin' }, message: { chat: { id: 'admin-chat' }, message_id: 700 + seq } },
      });
      const driverMsg = st.calls
        .filter((c: any) => c.method === 'sendMessage' && JSON.stringify(c.reply_markup ?? {}).includes('wfa:pd:'))
        .pop();
      const btn = driverMsg.reply_markup.inline_keyboard
        .flat()
        .find((b: any) => String(b.callback_data).startsWith('wfa:pd:') && String(b.text) === 'U Driver');
      return String(btn.callback_data);
    };
    const driverCb1 = await pickDriverCallback(1);
    await dispatchUpdate(st.telegram, {
      update_id: 1,
      callback_query: { id: 'cb1', data: driverCb1, from: { id: 'admin-chat', username: 'admin' }, message: { chat: { id: 'admin-chat' }, message_id: 777 } },
    });
    assert.match(texts(st.calls, 'editMessageText').pop() ?? '', /^CUSTOM-ASSIGN-CARD CAR-202612-0001 /);
    assert.strictEqual(st.calls.filter((c) => c.method === 'answerCallbackQuery').pop()?.text, 'CUSTOM-ASSIGN-TOAST');

    failAssign = true;
    const driverCb2 = await pickDriverCallback(2);
    await dispatchUpdate(st.telegram, {
      update_id: 2,
      callback_query: { id: 'cb2', data: driverCb2, from: { id: 'admin-chat', username: 'admin' }, message: { chat: { id: 'admin-chat' }, message_id: 778 } },
    });
    assert.strictEqual(texts(st.calls, 'editMessageText').pop(), 'CUSTOM-ASSIGN-FAILCARD boom');
    assert.strictEqual(st.calls.filter((c) => c.method === 'answerCallbackQuery').pop()?.text, 'CUSTOM-ASSIGN-FAILTOAST');
  });

  await test('runtime meeting room: overrides reach notification mirror + Telegram room card', async () => {
    const O = {
      meetRoomCard: 'CUSTOM-ROOM {title}|{room}|{location}|{attendees}|{link}',
      meetEndMeetingButton: 'CUSTOM-END',
      meetAssignedTitleNew: 'CUSTOM-MEET-TITLE {doc}',
      meetAssignedBodyNew: 'CUSTOM-MEET-BODY {room}{location}',
      meetUnassignedTitle: 'CUSTOM-UNASSIGNED-T {count}',
      meetUnassignedBody: 'CUSTOM-UNASSIGNED-B {list}',
      meetUnassignedItem: 'CUSTOM-UNASSIGNED-I {doc}|{title}|{pax}',
    };
    const st = stack(O);
    const mrRow = {
      id: 'mr1', docNumber: 'MR-202612-0001', status: 'APPROVED', requesterId: 'u-req',
      requester: { telegramChatId: 'chat-req' },
      meetingRequest: {
        id: 'mt1', title: 'Weekly', roomId: null,
        startTime: new Date('2026-12-07T02:30:00Z'), endTime: new Date('2026-12-07T03:30:00Z'), attendees: 2,
      },
    };
    st.prisma.requestDocument = {
      findUnique: async () => mrRow,
      findMany: async () => ({
        // handled below via override for the cron test too
      } as any),
    };
    st.prisma.requestDocument.findMany = async () => [{
      docNumber: 'MR-202612-0002', title: 'Old meeting', meetingRequest: { startTime: new Date('2026-12-01T02:00:00Z'), attendees: 4 },
    }];
    st.prisma.meetingRoom = { findUnique: async () => ({ id: 'room1', name: 'Hall', location: 'Floor 2', capacity: 10, status: 'AVAILABLE' }) };
    st.prisma.meetingRoomRequest = { findMany: async () => [], count: async () => 0 };
    st.prisma.$transaction = async (fn: any) => fn({
      meetingRoomRequest: { update: async () => ({}), count: async () => 0 },
      requestDocument: { update: async () => ({}) },
      meetingRoom: { findUnique: async () => ({ status: 'AVAILABLE' }), update: async () => ({}) },
    });
    const permissions: any = { usersWithPermissions: async () => ['u-mgr'] };
    const audit: any = { log: async () => undefined };
    const svc: any = new MeetingRoomsService(st.prisma, {} as any, st.notifications, audit, permissions, st.telegram);

    await svc.assign('mr1', 'room1', { userId: 'u-admin', username: 'admin' });
    await flush();
    const assignedMsg = mirroredMessage(st.calls, 'CUSTOM-MEET-TITLE MR-202612-0001');
    assert(assignedMsg, 'assigned notification override mirrored to Telegram');
    assert(assignedMsg.includes('CUSTOM-MEET-BODY Hall (Floor 2)'), 'assigned body override');
    const card = st.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === 'chat-req');
    assert(card, 'calendar card sent to requester');
    assert(String(card.text).startsWith('CUSTOM-ROOM Weekly|Hall| · Floor 2|2|https://calendar.google.com/'), 'meetRoomCard override + placeholders');
    const cardBtns = (card.reply_markup?.inline_keyboard ?? []).flat();
    assert.strictEqual(cardBtns.find((b: any) => b.callback_data === 'mtgend:mr1')?.text, 'CUSTOM-END', 'End meeting button override');
    assert(cardBtns.some((b: any) => b.callback_data === 'mtgx:mr1'), 'Extend time button present');

    await svc.unassignedMeetingReminderCron();
    await flush();
    const unassigned = mirroredMessage(st.calls, 'CUSTOM-UNASSIGNED-T 1');
    assert(unassigned, 'unassigned reminder override mirrored');
    assert(unassigned.includes('CUSTOM-UNASSIGNED-I MR-202612-0002|Old meeting|4'), 'unassigned item override');
  });

  await test('runtime meeting room lifecycle: changed assignment, removed, time changed, completed and cancelled overrides reach Telegram mirror', async () => {
    const O = {
      meetAssignedTitleChanged: 'CUSTOM-MEET-CHANGED-T {doc}',
      meetAssignedBodyChanged: 'CUSTOM-MEET-CHANGED-B {room}{location}',
      meetRemovedTitle: 'CUSTOM-MEET-REMOVED-T {doc}',
      meetRemovedBody: 'CUSTOM-MEET-REMOVED-B',
      meetTimeChangedTitle: 'CUSTOM-MEET-TIME-T {doc}',
      meetTimeChangedBody: 'CUSTOM-MEET-TIME-B {start} -> {end}{note}',
      meetCompletedTitle: 'CUSTOM-MEET-COMPLETE-T {doc}',
      meetCompletedBody: 'CUSTOM-MEET-COMPLETE-B {title}',
      meetCancelledByAdminTitle: 'CUSTOM-MEET-CANCEL-T {doc}',
      meetCancelledByAdminBody: 'CUSTOM-MEET-CANCEL-B',
      meetCancelledToAdminTitle: 'CUSTOM-MEET-CANCEL-ADM-T {doc}',
      meetCancelledToAdminBody: 'CUSTOM-MEET-CANCEL-ADM-B',
    };
    const st = stack(O);
    const mrRow: Row = {
      id: 'mr1', docNumber: 'MR-202612-0001', status: 'APPROVED', requesterId: 'u-req',
      requester: { telegramChatId: 'chat-req' },
      meetingRequest: {
        id: 'mt1', title: 'Weekly Sync', roomId: null,
        startTime: new Date('2026-12-07T02:30:00Z'), endTime: new Date('2026-12-07T03:30:00Z'), attendees: 2,
      },
    };
    st.prisma.requestDocument = { findUnique: async () => mrRow };
    st.prisma.meetingRoom = { findUnique: async () => ({ id: 'room1', name: 'Hall', location: 'Floor 2', capacity: 10, status: 'AVAILABLE' }) };
    st.prisma.meetingRoomRequest = {
      findMany: async () => [],
      count: async () => 0,
      update: async () => ({}),
      findUnique: async () => ({ participants: [{ userId: 'u-p1' }, { userId: 'u-p2' }] }),
    };
    st.prisma.$transaction = async (fn: any) => fn({
      meetingRoomRequest: { update: async () => ({}), count: async () => 0 },
      requestDocument: { update: async () => ({}) },
      meetingRoom: { findUnique: async () => ({ status: 'AVAILABLE' }), update: async () => ({}) },
    });
    const permissions: any = { usersWithPermissions: async () => ['u-mgr'], userHas: async () => false };
    const audit: any = { log: async () => undefined };
    const actor = { userId: 'u-admin', username: 'admin' };
    const svc: any = new MeetingRoomsService(st.prisma, {} as any, st.notifications, audit, permissions, st.telegram);

    // changed assignment (IN_PROGRESS re-assignment from room0 to room1)
    mrRow.status = 'IN_PROGRESS';
    mrRow.meetingRequest.roomId = 'room0';
    await svc.assign('mr1', 'room1', actor);
    await flush();
    const changed = mirroredMessage(st.calls, 'CUSTOM-MEET-CHANGED-T MR-202612-0001');
    assert(changed, 'assigned-changed title override mirrored');
    assert(changed!.includes('CUSTOM-MEET-CHANGED-B Hall (Floor 2)'), 'assigned-changed body override');

    // removed room (clear)
    mrRow.status = 'IN_PROGRESS';
    mrRow.meetingRequest.roomId = 'room1';
    await svc.assign('mr1', undefined, actor);
    await flush();
    const removed = mirroredMessage(st.calls, 'CUSTOM-MEET-REMOVED-T MR-202612-0001');
    assert(removed, 'removed title override mirrored');
    assert(removed!.includes('CUSTOM-MEET-REMOVED-B'), 'removed body override');

    // time shifted
    mrRow.status = 'APPROVED';
    mrRow.meetingRequest.roomId = null;
    await svc.adminShiftTime('mr1', { startTime: '2026-12-08T02:30:00Z', endTime: '2026-12-08T03:30:00Z', comment: 'New slot' }, actor);
    await flush();
    const shifted = mirroredMessage(st.calls, 'CUSTOM-MEET-TIME-T MR-202612-0001');
    assert(shifted, 'time-changed title override mirrored');
    assert(shifted!.includes('CUSTOM-MEET-TIME-B '), 'time-changed body override');
    assert(shifted!.includes('Note: New slot'), 'time-changed note placeholder filled');

    // completed by requester
    mrRow.status = 'IN_PROGRESS';
    mrRow.meetingRequest.roomId = 'room1';
    await svc.complete('mr1', { userId: 'u-req', username: 'requester' });
    await flush();
    const completed = mirroredMessage(st.calls, 'CUSTOM-MEET-COMPLETE-T MR-202612-0001');
    assert(completed, 'completed title override mirrored');
    assert(completed!.includes('CUSTOM-MEET-COMPLETE-B Weekly Sync'), 'completed body override');

    // cancelled by admin: requester + participants
    mrRow.status = 'APPROVED';
    mrRow.meetingRequest.roomId = null;
    await svc.adminCancel('mr1', undefined, actor);
    await flush();
    const cancelledReq = mirroredMessage(st.calls, 'CUSTOM-MEET-CANCEL-T MR-202612-0001');
    assert(cancelledReq, 'cancelled-by-admin title override mirrored');
    assert(cancelledReq!.includes('CUSTOM-MEET-CANCEL-B'), 'cancelled-by-admin body override');
    const cancelledAdm = mirroredMessage(st.calls, 'CUSTOM-MEET-CANCEL-ADM-T MR-202612-0001');
    assert(cancelledAdm, 'cancelled-to-participants title override mirrored');
    assert(cancelledAdm!.includes('CUSTOM-MEET-CANCEL-ADM-B'), 'cancelled-to-participants body override');
  });

  await test('runtime meeting room support and invite: IT assist, approved and invite overrides reach Telegram mirror', async () => {
    const O = {
      meetItTitle: 'CUSTOM-MEET-IT-T {doc}',
      meetItBody: 'CUSTOM-MEET-IT-B {title}|{when}|{pax}',
      meetApprovedTitle: 'CUSTOM-MEET-APPROVED-T {doc}',
      meetApprovedBody: 'CUSTOM-MEET-APPROVED-B {title}|{when}',
      meetInviteTitle: 'CUSTOM-MEET-INVITE-T {doc}',
      meetInviteBody: 'CUSTOM-MEET-INVITE-B {title}|{when}|{pax}',
    };
    const st = stack(O);
    const mrRow: Row = {
      id: 'mr1', docNumber: 'MR-202612-0001', status: 'APPROVED', requesterId: 'u-req',
      requester: { fullName: 'Daw & Hla', employee: { phone: '09-123' }, telegramChatId: 'chat-req' },
      meetingRequest: {
        id: 'mt1', title: 'Weekly Sync', roomId: null,
        startTime: new Date('2026-12-07T02:30:00Z'), endTime: new Date('2026-12-07T04:30:00Z'),
        attendees: 5, itAssist: true, reservedDriver: false,
      },
    };
    st.prisma.requestDocument = { findUnique: async () => mrRow };
    st.prisma.employee = { findMany: async () => [{ userId: 'u-it' }] };
    st.prisma.meetingRoomRequest = {
      findUnique: async () => ({ participants: [{ userId: 'u-p1', user: { telegramChatId: 'chat-p1' } }] }),
    };
    const permissions: any = { usersWithPermissions: async () => [] };
    const audit: any = { log: async () => undefined };
    const svc: any = new MeetingRoomsService(st.prisma, {} as any, st.notifications, audit, permissions, st.telegram);

    await svc.notifySupportTeams('mr1');
    await flush();
    const it = mirroredMessage(st.calls, 'CUSTOM-MEET-IT-T MR-202612-0001');
    assert(it, 'IT assist title override mirrored');
    assert(it!.includes('CUSTOM-MEET-IT-B Weekly Sync|') && it!.includes('|5'), 'IT assist body override + placeholders');
    const approved = mirroredMessage(st.calls, 'CUSTOM-MEET-APPROVED-T MR-202612-0001');
    assert(approved, 'approved participant title override mirrored');
    assert(approved!.includes('CUSTOM-MEET-APPROVED-B Weekly Sync|'), 'approved participant body override');

    await svc.notifyParticipantsOnSubmit('mr1', { userId: 'u-req', username: 'requester' });
    await flush();
    const invite = st.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === 'chat-p1');
    assert(invite, 'invite card sent to participant Telegram');
    assert(String(invite.text).includes('CUSTOM-MEET-INVITE-T MR-202612-0001'), 'invite title override on card');
    assert(String(invite.text).includes('CUSTOM-MEET-INVITE-B Weekly Sync|') && String(invite.text).includes('|5'), 'invite body override + placeholders');
    const inviteBtns = (invite.reply_markup?.inline_keyboard ?? []).flat();
    assert(inviteBtns.some((b: any) => b.callback_data === 'mtgr:mr1:join'), 'Join button');
    assert(inviteBtns.some((b: any) => b.callback_data === 'mtgr:mr1:busy'), 'Busy button');
  });

  await test('runtime announcement: card heading/code/ack button, album caption and unacked digest overrides', async () => {
    const O = {
      announcementCardHeading: 'CUSTOM-ANN-HEAD {emoji} {label} {title}',
      announcementCodeLine: 'CUSTOM-ANN-CODE {code}',
      announcementAckButton: 'CUSTOM-ANN-ACK',
      announcementAlbumCaption: 'CUSTOM-ANN-CAP {label}|{title}{codePart}|{body}',
      announcementUnackedTitle: 'CUSTOM-UNACK-T {count} {title}',
      announcementUnackedBody: 'CUSTOM-UNACK-B {code}/{priority}/{count}/{total}/{names}',
    };
    const st = stack(O);
    const ann = { id: 'a1', code: 'ANN-1', title: 'Hello <All>', priority: 'IMPORTANT', requiresAck: true };
    await st.telegram.sendAnnouncementCard('chat-a', ann, 'Body');
    const card = st.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === 'chat-a');
    assert(card, 'announcement card sent');
    assert(String(card.text).startsWith('CUSTOM-ANN-HEAD 🚨 IMPORTANT Hello &lt;All&gt;\nCUSTOM-ANN-CODE ANN-1\nBody'), 'card overrides');
    assert.strictEqual(card.reply_markup?.inline_keyboard?.[0]?.[0]?.text, 'CUSTOM-ANN-ACK', 'ack button override');

    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ams-ann-wire-'));
    fs.writeFileSync(path.join(tmp, 'p1.jpg'), 'x');
    const draft = {
      id: 'a1', code: 'ANN-1', title: 'Hello <All>', content: '<p>Body text</p>',
      priority: 'NORMAL', requiresAck: false, status: 'DRAFT', publishAt: null, endAt: null, createdById: 'u-admin',
    };
    st.prisma.announcement = {
      findUnique: async () => ({ ...draft }),
      updateMany: async () => ({ count: 1 }),
    };
    st.prisma.announcementTarget = { findMany: async () => [{ targetType: 'ALL', targetId: null }] };
    st.prisma.attachment = { findMany: async () => [{ storedName: 'p1.jpg', mimeType: 'image/jpeg' }] };
    st.prisma.announcementChatSend = { createMany: async () => ({ count: 1 }) };
    st.prisma.user.findMany = async ({ where }: Row = {}) => {
      if (where?.status === 'ACTIVE') return [{ id: 'u1' }];
      if (where?.id?.in) return [{ id: 'u1', telegramChatId: 'chat-u1' }];
      return [];
    };
    const prevUploadRoot = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = tmp;
    const annSvc: any = new AnnouncementsService(st.prisma, {} as any, st.notifications, { log: async () => undefined } as any, st.telegram);
    process.env.UPLOAD_PATH = prevUploadRoot;
    const albumCaptions: string[] = [];
    st.telegram.sendPhotoAlbum = async (_chat: string, _files: string[], caption: string) => {
      albumCaptions.push(caption);
      return [{ message_id: 1 }];
    };
    try {
      await annSvc.publish('a1', { userId: 'u-admin', username: 'admin' });
      assert(albumCaptions[0]?.startsWith('CUSTOM-ANN-CAP Announcement|Hello &lt;All&gt; (ANN-1)|Body text'), 'album caption override');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    st.prisma.announcement = { findMany: async () => [{ id: 'a1', code: 'ANN-1', title: 'Notice', priority: 'URGENT', createdById: 'u-creator' }] };
    st.prisma.announcementTarget = { findMany: async () => [{ targetType: 'ALL', targetId: null }] };
    st.prisma.announcementRead = { findMany: async () => [] };
    st.prisma.user.findMany = async ({ where }: Row = {}) => {
      if (where?.status === 'ACTIVE' && where?.userRoles) return [{ id: 'u-mgr' }];
      if (where?.id?.in) return [{ id: 'u-a1', fullName: 'Aung' }, { id: 'u-a2', fullName: 'Hla' }];
      if (where?.status === 'ACTIVE') return [{ id: 'u-a1' }, { id: 'u-a2' }];
      return [];
    };
    await annSvc.unackedDigestCron();
    await flush();
    assert(mirroredMessage(st.calls, 'CUSTOM-UNACK-T 2 Notice'), 'unacked title override');
    assert(mirroredMessage(st.calls, 'CUSTOM-UNACK-B ANN-1/URGENT/2/2/Aung, Hla'), 'unacked body override');
  });

  await test('runtime ferry started: overrides reach the Telegram notification mirror', async () => {
    const st = stack({
      ferryStartedTitle: 'CUSTOM-FERRY-T {vehicle}',
      ferryStartedBody: 'CUSTOM-FERRY-B {driver}|{brand}|{vehicle}|{at}|{km}',
    });
    const trip = {
      id: 't1', startedAt: new Date('2026-12-07T02:30:00Z'), startOdoKm: null, startOdoPhoto: '/uploads/start.jpg',
      vehicle: { id: 'v1', vehicleNo: 'CAR-1', brandModel: 'Hiace' }, driver: { name: 'U Kyaw' },
    };
    st.prisma.driver = { findFirst: async () => ({ id: 'd1', name: 'U Kyaw', status: 'AVAILABLE' }) };
    st.prisma.ferryTrip = {
      findFirst: async () => trip,
      findUnique: async () => ({ ...trip, startOdoKm: 45210 }),
      updateMany: async () => ({ count: 1 }),
    };
    const ferry: any = { attachStart: async () => ({ complete: true }) };
    const permissions: any = { usersWithPermissions: async () => ['u-adm'] };
    const svc: any = new FerryTelegramService(st.prisma, ferry, st.telegram, st.notifications, permissions);
    // Public driver entrypoint: typed start odometer completes the start leg and sends the admin card.
    await svc.handleText(DRIVER_CHAT, '45210');
    await flush();
    const msg = mirroredMessage(st.calls, 'CUSTOM-FERRY-T CAR-1');
    assert(msg, 'ferry started title override mirrored');
    assert(msg.includes('CUSTOM-FERRY-B U Kyaw|Hiace|CAR-1|'), 'ferry started body override filled');
  });

  await test('runtime car close: carsCloseAdminNotice override reaches the driver chat', async () => {
    const st = stack({ carsCloseAdminNotice: 'CUSTOM-CLOSE {doc}|{km}{dist}' });
    const row: any = {
      id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1',
      releasedAt: null, driverBackAtOfficeAt: null, endOdoAt: null,
      startOdoKm: 341626, startOdoAt: new Date(Date.now() - 240 * 60_000), driverArrivedAt: new Date(Date.now() - 230 * 60_000),
      estimatedReturnAt: null,
      request: { docNumber: 'CAR-202611-0039', requesterId: 'u-req' },
      vehicle: { id: 'v1', vehicleNo: '9F1213', currentMileage: 341000 },
      driver: { id: 'd1', name: 'Naing Naing Tun', telegramChatId: 'chat-driver' },
      carRequest: { endDate: new Date(Date.now() - 180 * 60_000) }, trip: null,
    };
    st.prisma.carAssignment = {
      findUnique: async () => ({ ...row }),
      update: async (p: Row) => { Object.assign(row, p.data); return {}; },
      count: async () => 0,
    };
    for (const m of ['carTrip', 'vehicle', 'driver', 'carRequest', 'requestDocument']) st.prisma[m] = { update: async () => ({}) };
    st.prisma.$transaction = async (fn: any) => fn(st.prisma);
    const notes: Row[] = [];
    const svc: any = new CarsService(
      st.prisma,
      { usersWithPermissions: async () => ['u-admin', 'u-actor'] } as any,
      {} as any,
      { notify: async (p: Row) => { notes.push(p); return {}; } } as any,
      { log: async () => undefined } as any,
      st.telegram,
      {} as any,
      { publish: () => undefined } as any,
    );
    await svc.closeTripManually('r1', { endOdoKm: 341651 }, { userId: 'u-admin', username: 'admin' });
    const msg = st.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === 'chat-driver');
    assert(msg, 'driver chat received the close notice');
    assert.strictEqual(msg.text, 'CUSTOM-CLOSE CAR-202611-0039|341,651 km · 25 km');
    assert.strictEqual(notes.length, 1, 'requester notification still sent');
  });

  await test('runtime car ready-to-assign + ETA conditional fragments: overrides reach notifications', async () => {
    const st = stack({
      carsReadyAssignTitle: 'CUSTOM-READY-T {doc}',
      carsReadyAssignBody: 'CUSTOM-READY-B {route}|{when}|{pax}{type}',
      carsReadyPickupNote: ' [P:{pickup}]',
      carsReadyWhen: '{start}=>{end}',
      carsReadyPax: '{count} riders',
      carsReadyTypeNote: ' [{type}]',
      carsEtaTitleClash: 'CUSTOM-ETA-T {doc}',
      carsEtaBodyLate: 'CUSTOM-ETA-B {reporter}|{vehicle}|{when}|{planned}{clash}',
      carsEtaReporterUser: 'R-USER {username}',
      carsEtaVehicle: 'V {brand}/{vehicle}',
      carsEtaClashNote: ' CLASH {doc} {start}',
    });
    st.prisma.requestDocument = {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-1', requesterId: 'u-req',
        carRequest: {
          destination: 'Airport', pickupLocation: 'Office', passengers: 3, vehicleTypeRequired: 'SUV',
          startDate: new Date('2026-12-07T02:30:00Z'), endDate: new Date('2026-12-07T04:30:00Z'),
        },
      }),
    };
    const permissions: any = { usersWithPermissions: async () => ['u-adm'] };
    const notes: Row[] = [];
    st.notifications.notifyMany = async (_ids: string[], p: Row) => { notes.push(p); };
    st.notifications.notify = async (p: Row) => { notes.push(p); };
    st.telegram.mirrorToUser = async () => undefined;
    st.telegram.sendAssignment = async () => undefined;
    const svc: any = new CarsService(
      st.prisma, permissions, {} as any, st.notifications, { log: async () => undefined } as any,
      st.telegram, {} as any, { publish: () => undefined } as any,
    );
    await svc.notifyReadyToAssign('r1');
    const ready = notes.find((n) => n.title === 'CUSTOM-READY-T CAR-1');
    assert(ready, 'ready title override sent');
    assert(ready!.body.startsWith('CUSTOM-READY-B Airport [P:Office]|'), 'pickup note override');
    assert(ready!.body.includes('3 riders [SUV]'), 'pax/type overrides');
    assert(ready!.body.includes('=>'), 'when override');

    const assignmentRow: Row = {
      id: 'a1', requestId: 'r1', driverId: 'd1', releasedAt: null, estimatedReturnAt: null,
      vehicle: { vehicleNo: '9F1213', brandModel: 'Hiace' }, driver: { name: 'U Kyaw' },
      request: { docNumber: 'CAR-1', requesterId: 'u-req', status: 'IN_PROGRESS' },
      carRequest: { endDate: new Date(Date.now() + 3600_000), sharedTripId: null },
    };
    st.prisma.carAssignment = {
      findUnique: async () => assignmentRow,
      update: async () => ({ estimatedReturnAt: new Date(Date.now() + 5400_000) }),
    };
    st.prisma.carRequest = {
      findFirst: async () => ({
        startDate: new Date(Date.now() + 2 * 3600_000), endDate: new Date(Date.now() + 3 * 3600_000),
        sharedTripId: null, request: { docNumber: 'CAR-2' }, assignment: null,
      }),
    };
    await svc.setEstimatedReturn('r1', { minutes: 30 }, { userId: 'u-admin', username: 'admin' });
    const etaNote = notes.find((n) => n.title === 'CUSTOM-ETA-T CAR-1');
    assert(etaNote, 'clash ETA title override sent');
    assert(etaNote!.body.includes('CUSTOM-ETA-B R-USER admin|V Hiace/9F1213|'), 'reporter + vehicle overrides');
    assert(etaNote!.body.includes(' CLASH CAR-2 '), 'driver clash note override');
  });

  await test('runtime weekly usage + ferry digest parts: overrides reach Telegram sendRaw', async () => {
    const st = stack({
      digWeeklyTitle: 'CUSTOM-WEEK {from} {to}',
      digWeeklySummary: 'CUSTOM-SUM {km}|{fuel}|{perKm}',
      digWeeklyPerKm: 'CUSTOM-PK {perKm}',
      digWeeklyLitres: 'CUSTOM-LIT {litres}|{price}',
      digWeeklyPartKm: 'CUSTOM-KM {km}',
      digWeeklyPartFuel: 'CUSTOM-FUEL {fuel}',
      digWeeklyPartLitres: 'CUSTOM-L {litres}',
      digWeeklyPartPerKm: 'CUSTOM-PK2 {perKm}',
      digWeeklyFlag: ' CUSTOM-HIGH',
      digWeeklyItem: 'CUSTOM-ITEM {plate} {parts}{flag}',
    });
    Object.assign(st.prisma, {
      carAssignment: {
        findMany: async () => [
          { startOdoKm: 1000, endOdoKm: 1100, vehicle: { id: 'v1', vehicleNo: 'YGN-1234' }, carRequest: { sharedTripId: null } },
          { startOdoKm: 500, endOdoKm: 600, vehicle: { id: 'v2', vehicleNo: 'YGN-5678' }, carRequest: { sharedTripId: null } },
        ],
      },
      carExpense: {
        findMany: async () => [{ vehicleId: 'v1', amount: 400000 }, { vehicleId: 'v2', amount: 30000 }],
      },
      user: {
        ...st.prisma.user,
        findMany: async () => [{ telegramChatId: '777' }],
      },
      carRequest: { findMany: async () => [] },
      vehicleUnavailability: { findMany: async () => [] },
    });
    const svc: any = new TripRemindersService(
      st.prisma, st.notifications, st.telegram, { usersWithPermissions: async () => ['u-adm'] } as any,
    );
    const res = await svc.weeklyUsageDigest();
    await flush();
    assert.strictEqual(res.sent, 1);
    const msg = texts(st.calls).find((t) => t.includes('CUSTOM-WEEK')) ?? '';
    assert(msg, 'weekly digest override sent via Telegram API');
    assert(msg.includes('CUSTOM-SUM 200|430,000|CUSTOM-PK 2,150'), 'summary + perKm overrides');
    assert(msg.includes('CUSTOM-ITEM YGN-1234 CUSTOM-KM 100 · CUSTOM-FUEL 400,000 · CUSTOM-PK2 4,000 CUSTOM-HIGH'), 'flagged item parts override');
    assert(msg.includes('CUSTOM-ITEM YGN-5678 CUSTOM-KM 100 · CUSTOM-FUEL 30,000 · CUSTOM-PK2 300'), 'second item parts override');
  });

  await test('runtime license reminder: overridden title, body and day suffix reach Telegram mirror', async () => {
    const st = stack({
      licenseExpiringTitle: 'CUSTOM-LIC {name} · {days} {daysWord}',
      licenseExpiringBody: 'CUSTOM-LIC-B {reg} · due {due} · threshold {threshold}',
      licenseDayPlural: 'DAYS',
    });
    const now = new Date();
    const dueDate = new Date(now.getTime() + 5 * 86_400_000);
    st.prisma.importExportLicense = {
      findMany: async () => [{ id: 'lic-1', name: 'Export Licence', registrationNo: 'LIC-9', dueDate }],
    };
    st.prisma.notification.findMany = async () => [];
    const permissions: any = { usersWithPermissions: async () => ['u-lic'] };
    const svc: any = new LicenseRemindersService(st.prisma, st.notifications, permissions);
    const res = await svc.runReminders(now);
    await flush();
    assert.strictEqual(res.sent, 1);
    const msg = mirroredMessage(st.calls, 'CUSTOM-LIC Export Licence ·') ?? '';
    assert(msg, 'license reminder override mirrored to Telegram');
    assert.match(msg, /CUSTOM-LIC Export Licence · \d+ DAYS/);
    assert(msg.includes('CUSTOM-LIC-B LIC-9 · due '), 'license reminder body override');
  });

  await test('runtime ClamAV stale alert: overridden copy and metadata parts reach Telegram mirror', async () => {
    const st = stack({
      clamavStaleTitle: 'CUSTOM-CLAM {age}',
      clamavStaleAgeHours: 'AGE{hours}',
      clamavStaleBody: 'CUSTOM-CLAM-B [{parts}]',
      clamavMetaVersion: 'CV {version}',
      clamavMetaDefinitions: 'DEF#{version}',
      clamavMetaDate: 'DATED {date}',
      clamavMetaSeparator: ' + ',
      clamavStalePartsSuffix: ' END',
    });
    const now = new Date('2026-12-19T12:00:00.000Z');
    const health = {
      enabled: true, status: 'stale', version: '1.5.5', definitionVersion: '28216',
      definitionDate: '2026-12-16T12:00:00.000Z', ageSeconds: 72 * 3600, checkedAt: now.toISOString(),
    };
    st.prisma.userRole = { findMany: async () => [{ userId: 'u-clam' }] };
    st.prisma.notification.findMany = async () => [];
    const svc: any = new ClamavAlertsService(st.prisma, st.notifications, { getHealth: async () => health });
    const res = await svc.runCheck(now, health);
    await flush();
    assert.strictEqual(res.sent, 1);
    const msg = mirroredMessage(st.calls, 'CUSTOM-CLAM AGE72') ?? '';
    assert(msg, 'ClamAV alert override mirrored to Telegram');
    assert(
      msg.includes('CUSTOM-CLAM-B [CV 1.5.5 + DEF#28216 + DATED 2026-12-16T12:00:00.000Z END]'),
      'ClamAV metadata parts override',
    );
  });

  await test('runtime fleet expiry alert: overridden title, body and in-days wording reach Telegram mirror', async () => {
    const st = stack({
      fleetExpiryDocTitle: 'CUSTOM-FLEET {docLabel}/{label}',
      fleetExpiryBody: 'CUSTOM-FLEET-B {docLabel}|{label}|{when}|{date}',
      fleetExpiryWhenInDays: 'IN {days} DAYS',
    });
    const now = new Date('2026-10-16T06:00:00Z');
    const expiry = new Date(now.getTime() + 7 * 86_400_000);
    st.prisma.vehicle = {
      findMany: async () => [{ id: 'v-week', vehicleNo: 'YGN-1003', registrationExpiry: expiry, insuranceExpiry: null }],
    };
    st.prisma.driver = { findMany: async () => [] };
    st.prisma.vehicleDocument = { findMany: async () => [] };
    st.prisma.carRequest = { findMany: async () => [] };
    st.prisma.carAssignment = { findMany: async () => [] };
    st.prisma.notification.findMany = async () => [];
    const permissions: any = { usersWithPermissions: async () => ['u-fleet'] };
    const svc: any = new FleetService(
      st.prisma, {} as any, {} as any, st.telegram, st.notifications, permissions, {} as any,
    );
    const res = await svc.runExpiryAlerts(now);
    await flush();
    assert.strictEqual(res.sent, 1);
    const msg = mirroredMessage(st.calls, 'CUSTOM-FLEET ') ?? '';
    assert(msg, 'fleet expiry override mirrored to Telegram');
    assert(msg.includes('CUSTOM-FLEET-B '), 'fleet expiry body override');
    assert(msg.includes('|IN 7 DAYS|2026-10-23'), 'fleet expiry in-days wording override');
  });

  await test('runtime ferry daily digest: overridden item lines, readings, trip word and top vehicle reach Telegram API', async () => {
    const st = stack({
      digFerryTitle: 'CUSTOM-FERRY-DIG {date}',
      digFerryStarted: 'STARTED {n}',
      digFerryStartedItem: 'START [{at}] {vehicle}/{driver} km {km}{outFor}',
      digFerryOutFor: ' · OUT {span}',
      digFerryReturned: 'RETURNED {n}',
      digFerryReturnedItem: 'RET [{at}] {vehicle} end {endKm} trip {tripKm} took {took}',
      digFerryOpen: 'OPEN {n}',
      digFerryOpenStateOut: 'OUTSINCE {at} {span}',
      digFerryOpenItem: 'OPEN-LINE {vehicle}/{driver} {state}{late}',
      digFerryCorrected: 'CORRECTED {n}',
      digFerryCorrectedReadings: 'READ {start}->{end}',
      digFerryCorrectedItem: 'CORR {vehicle} {km} {note}',
      digFerryCancelled: 'CANCELLED {n}',
      digFerrySummary: 'SUMMARY {count} {tripWord} {km} km{top}',
      digFerryTripOne: 'ONE-TRIP',
      digFerryTripMany: 'MANY-TRIPS',
      digFerryTop: ' TOP {vehicle} x{count}',
      ferrySummaryFooter: 'CUSTOM-FOOTER',
    });
    const nowMs = Date.now();
    const started = [{
      id: 't-open', status: 'OPEN', startedAt: new Date(nowMs - 20 * 60_000),
      startOdoKm: 100, endOdoKm: null, endedAt: null,
      vehicle: { vehicleNo: 'FERRY-1' }, driver: { name: 'U Kyaw' },
      correctionNote: null, correctedAt: null,
    }];
    const returned = [{
      id: 't-return', status: 'CLOSED', startedAt: new Date(nowMs - 70 * 60_000), endedAt: new Date(nowMs - 10 * 60_000),
      startOdoKm: 100, endOdoKm: 150, vehicle: { vehicleNo: 'FERRY-1' }, driver: { name: 'U Kyaw' },
      correctionNote: null, correctedAt: null,
    }];
    const corrected = [{
      id: 't-corr', status: 'CLOSED', startedAt: new Date(nowMs - 90 * 60_000), endedAt: new Date(nowMs - 30 * 60_000),
      startOdoKm: 200, endOdoKm: 260, correctedAt: new Date(nowMs - 5 * 60_000),
      vehicle: { vehicleNo: 'FERRY-2' }, driver: { name: 'U Aung' }, correctionNote: 'fixed',
    }];
    let findCalls = 0;
    st.prisma.ferryTrip = {
      findMany: async () => {
        findCalls += 1;
        if (findCalls === 1) return started;
        if (findCalls === 2) return returned;
        if (findCalls === 3) return started;
        if (findCalls === 4) return corrected;
        return [];
      },
    };
    st.prisma.user.findMany = async () => [{ telegramChatId: 'chat-ferry' }];
    const permissions: any = { usersWithPermissions: async () => ['u-ferry'] };
    const svc: any = new FerryRemindersService(st.prisma, st.notifications, st.telegram, permissions, {} as any);
    await svc.ferryDailyDigest();
    await flush();
    const msg = mirroredMessage(st.calls, 'CUSTOM-FERRY-DIG') ?? '';
    assert(msg, 'ferry digest override sent via Telegram API');
    assert(msg.includes('START ['), 'started item override');
    assert(msg.includes(' · OUT '), 'open-trip outFor override');
    assert(msg.includes('RET ['), 'returned item override');
    assert(msg.includes('CORR FERRY-2 READ 200->260 fixed'), 'corrected readings + item override');
    assert(msg.includes('SUMMARY 1 ONE-TRIP 50 km TOP FERRY-1 x1'), 'trip word + top override');
    assert(msg.includes('CUSTOM-FOOTER'), 'ferry digest footer override');
  });

  const ISSUE_CUSTOM = {
    btnReportIssue: 'CUSTOM-ISSUE-BUTTON',
    issueAskLocation: 'CUSTOM-ISSUE-LOC',
    issueAskPhoto: 'CUSTOM-ISSUE-PHOTO',
    issueAskEndOdo: 'CUSTOM-ISSUE-ODO',
    issueAskLocationFirst: 'CUSTOM-ISSUE-LOC-FIRST',
    issueAskEndOdoNumber: 'CUSTOM-ISSUE-ODO-NUMBER',
    issuePhotoTooBig: 'CUSTOM-ISSUE-TOO-BIG',
    issuePhotoGetFailed: 'CUSTOM-ISSUE-GET-FAIL',
    issueEndOdoNeedsPhoto: 'CUSTOM-ISSUE-NEED-PHOTO',
    issueEndOdoInvalid: 'CUSTOM-ISSUE-BAD-KM',
    issueReported: 'CUSTOM-ISSUE-REPORTED',
    issueReportFailed: 'CUSTOM-ISSUE-REPORT-FAIL',
    issueCancelled: 'CUSTOM-ISSUE-CANCELLED',
    issueStartToast: 'CUSTOM-ISSUE-START-TOAST',
  };
  const issueAssignment = {
    id: 'a-issue', requestId: 'r-issue', driverId: 'd1', vehicleId: 'v1',
    telegramMessageId: '777', departedAt: new Date(), issueReportedAt: null,
    driver: { id: 'd1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT },
  };
  const lastSent = (calls: Row[]) => texts(calls).slice(-1)[0];
  const lastToast = (calls: Row[]) => String(calls.filter((c) => c.method === 'answerCallbackQuery').slice(-1)[0]?.text ?? '');

  await test('Report Issue driver card: Report Issue button label override', async () => {
    const cardAssignment = {
      id: 'a-issue', requestId: 'r-issue', driverId: 'd1', vehicleId: 'v1',
      telegramMessageId: null,
      driverNotedAt: new Date(), driverArrivedAt: new Date(), departedAt: new Date(),
      driverBackAtOfficeAt: null, requesterDelayUntil: null, requesterArrivedAt: null,
      issueReportedAt: null, activeLeg: null, trip: { status: 'STARTED' },
      driver: { id: 'd1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT },
      vehicle: { vehicleNo: 'YC-1234', brandModel: 'Toyota' },
      request: { docNumber: 'CAR-202612-0001', requester: { fullName: 'Daw Hla', employee: { phone: '09-1' } } },
      carRequest: {
        destination: 'Site', pickupLocation: 'Office',
        startDate: new Date(), endDate: new Date(),
        timeSlot: 'AM', purpose: 'Work', specialRequest: null,
        sharedTripId: null, passengers: 0,
      },
    };
    const card = build({ saved: ISSUE_CUSTOM, assignment: cardAssignment });
    await card.svc.sendAssignment('a-issue');
    const msg = card.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === DRIVER_CHAT);
    assert(msg, 'driver assignment card sent');
    const buttons = msg.reply_markup.inline_keyboard.flat();
    const issueBtn = buttons.find((x: Row) => x?.callback_data === 'issue:a-issue');
    assert.strictEqual(issueBtn?.text, ISSUE_CUSTOM.btnReportIssue, 'Report Issue button label override');
  });

  await test('Report Issue flow: Admin prompts, validation and success text reach the driver', async () => {
    const b = build({ saved: ISSUE_CUSTOM, assignment: issueAssignment });
    const issueCalls: Row[] = [];
    b.svc.issueRef = { report: async (...args: Row[]) => { issueCalls.push(args); return { assignmentId: 'a-issue' }; } };
    b.svc.sendAssignment = async () => undefined;
    await dispatchUpdate(b.svc, callbackUpdate(DRIVER_CHAT, 'issue:a-issue', 'cb-issue', 777));
    assert.strictEqual(lastToast(b.calls), ISSUE_CUSTOM.issueStartToast, 'start toast override');
    assert.strictEqual(lastSent(b.calls), ISSUE_CUSTOM.issueAskLocation, 'location prompt override');

    await dispatchUpdate(b.svc, photoUpdate(DRIVER_CHAT, 'file-early'));
    assert.strictEqual(lastSent(b.calls), ISSUE_CUSTOM.issueAskLocationFirst, 'photo-before-location override');

    await dispatchUpdate(b.svc, messageUpdate(DRIVER_CHAT, 'Highway 2'));
    assert.strictEqual(lastSent(b.calls), ISSUE_CUSTOM.issueAskPhoto, 'photo prompt override');

    await dispatchUpdate(b.svc, photoUpdate(DRIVER_CHAT, 'file-9'));
    assert.strictEqual(lastSent(b.calls), ISSUE_CUSTOM.issueAskEndOdo, 'end odometer prompt override');

    await dispatchUpdate(b.svc, photoUpdate(DRIVER_CHAT, 'file-extra'));
    assert.strictEqual(lastSent(b.calls), ISSUE_CUSTOM.issueAskEndOdoNumber, 'photo-at-end-odo override');

    await dispatchUpdate(b.svc, messageUpdate(DRIVER_CHAT, 'abc'));
    assert.strictEqual(lastSent(b.calls), ISSUE_CUSTOM.issueEndOdoInvalid, 'invalid km override');

    await dispatchUpdate(b.svc, messageUpdate(DRIVER_CHAT, '45,210'));
    assert.strictEqual(issueCalls.length, 1, 'issueRef called once');
    assert.strictEqual(issueCalls[0][1], 'Reported by driver on Telegram', 'default reason kept');
    assert.strictEqual(issueCalls[0][3].location, 'Highway 2');
    assert.strictEqual(issueCalls[0][3].endOdoKm, 45210);
    assert.strictEqual(lastSent(b.calls), ISSUE_CUSTOM.issueReported, 'success text override');
  });

  await test('Report Issue flow: Admin limit/error/needs-photo/cancel texts reach the driver', async () => {
    const big = build({ saved: ISSUE_CUSTOM, assignment: issueAssignment });
    big.svc.issueRef = { report: async () => ({}) };
    await dispatchUpdate(big.svc, callbackUpdate(DRIVER_CHAT, 'issue:a-issue', 'cb-big', 777));
    await dispatchUpdate(big.svc, messageUpdate(DRIVER_CHAT, 'Somewhere'));
    await dispatchUpdate(big.svc, photoUpdate(DRIVER_CHAT, 'file-big', undefined, { photo: [{ file_id: 'file-big', file_size: 6 * 1024 * 1024 }] }));
    assert.strictEqual(lastSent(big.calls), ISSUE_CUSTOM.issuePhotoTooBig, 'photo-too-big override');

    const fail = build({ saved: ISSUE_CUSTOM, assignment: issueAssignment, fileOk: false });
    fail.svc.issueRef = { report: async () => ({}) };
    await dispatchUpdate(fail.svc, callbackUpdate(DRIVER_CHAT, 'issue:a-issue', 'cb-fail', 777));
    await dispatchUpdate(fail.svc, messageUpdate(DRIVER_CHAT, 'Somewhere'));
    await dispatchUpdate(fail.svc, photoUpdate(DRIVER_CHAT, 'file-fail'));
    assert.strictEqual(lastSent(fail.calls), ISSUE_CUSTOM.issuePhotoGetFailed, 'photo fetch fail override');

    const need = build({ saved: ISSUE_CUSTOM, assignment: issueAssignment });
    need.svc.issueRef = { report: async () => ({}) };
    await dispatchUpdate(need.svc, callbackUpdate(DRIVER_CHAT, 'issue:a-issue', 'cb-need', 777));
    await dispatchUpdate(need.svc, messageUpdate(DRIVER_CHAT, 'Skip'));
    await dispatchUpdate(need.svc, messageUpdate(DRIVER_CHAT, 'Skip'));
    assert.strictEqual(lastSent(need.calls), ISSUE_CUSTOM.issueAskEndOdo, 'skip photo asks end odo');
    await dispatchUpdate(need.svc, messageUpdate(DRIVER_CHAT, '1234'));
    assert.strictEqual(lastSent(need.calls), ISSUE_CUSTOM.issueEndOdoNeedsPhoto, 'end-odo-needs-photo override');

    const cancel = build({ saved: ISSUE_CUSTOM, assignment: issueAssignment });
    cancel.svc.issueRef = { report: async () => ({}) };
    await dispatchUpdate(cancel.svc, callbackUpdate(DRIVER_CHAT, 'issue:a-issue', 'cb-cancel', 777));
    await dispatchUpdate(cancel.svc, messageUpdate(DRIVER_CHAT, '/cancel'));
    assert.strictEqual(lastSent(cancel.calls), ISSUE_CUSTOM.issueCancelled, 'cancel text override');

    const err = build({ saved: ISSUE_CUSTOM, assignment: issueAssignment });
    err.svc.issueRef = { report: async () => { throw new Error(''); } };
    await dispatchUpdate(err.svc, callbackUpdate(DRIVER_CHAT, 'issue:a-issue', 'cb-err', 777));
    await dispatchUpdate(err.svc, messageUpdate(DRIVER_CHAT, 'Skip'));
    await dispatchUpdate(err.svc, messageUpdate(DRIVER_CHAT, 'Skip'));
    await dispatchUpdate(err.svc, messageUpdate(DRIVER_CHAT, 'Skip'));
    assert.strictEqual(lastSent(err.calls), ISSUE_CUSTOM.issueReportFailed, 'report-failed fallback override');
  });

  await test('Phase 6 requester reminder & Admin wait-cap overrides reach the real Telegram calls', async () => {
    const O = {
      requestT30Title: 'P6-T30-TITLE {doc}',
      requestT30Body: 'P6-T30-BODY {eta}',
      requesterOverdueTitle: 'P6-OVER-TITLE {doc}',
      requesterOverdueBody: 'P6-OVER-BODY {eta} {mins}',
      waitCapReachedText: 'P6-CAP-REACHED',
      adminWaitCapTitle: 'P6-ADMIN-TITLE {doc}',
      adminWaitCapBody: 'P6-ADMIN-BODY {minutes}',
      adminWaitCapButton: 'P6-BTN {minutes}',
      adminWaitReasonPrompt: 'P6-REASON-PROMPT {doc} {minutes}',
      adminWaitExtendedText: 'P6-EXTENDED {doc} | {minutes} | {until} | {reason}',
    };
    const st = stack(O);
    const now = Date.now();
    const waitRow = {
      id: 'a-p6',
      requestId: 'r-p6',
      releasedAt: null,
      driverBackAtOfficeAt: null,
      driverArrivedAt: new Date(now - 10 * 60_000),
      estimatedReturnAt: new Date(now + 60 * 60_000),
      requesterDelayUntil: new Date(now + 120 * 60_000),
      requesterDelayAskedAt: new Date(now),
      requesterDelayMinutes: 120,
      requesterCardMessageId: null,
      driver: { id: 'd1', name: 'U Driver', telegramChatId: null },
      request: {
        id: 'r-p6',
        docNumber: 'CAR-P6-1',
        status: 'IN_PROGRESS',
        requesterId: 'rq1',
        requester: { fullName: 'Daw Hla', telegramChatId: '9191' },
        carRequest: { destination: 'Site', endDate: new Date(now + 60 * 60_000) },
      },
    };
    st.prisma.carAssignment = {
      findUnique: async () => waitRow,
      update: async () => ({}),
    };
    st.prisma.user.findFirst = async () => ({ id: 'u-admin', username: 'admin', fullName: 'Admin' });
    st.prisma.user.findMany = async () => [{ id: 'u-admin', telegramChatId: '7777' }];
    (st.telegram as any).permissions = { usersWithPermissions: async () => ['u-admin'] };

    // T-30 requester card override (title + body + placeholders).
    assert.strictEqual(await st.telegram.sendRequesterT30Card('a-p6'), true);
    const t30 = texts(st.calls, 'sendMessage').find((t) => t.includes('P6-T30-TITLE'));
    assert.ok(t30 && t30.includes('P6-T30-TITLE CAR-P6-1') && t30.includes('P6-T30-BODY'), 'T-30 title/body override: ' + t30);

    // requester overdue card override (title + body + eta/mins).
    assert.strictEqual(await st.telegram.sendRequesterOverdueCard('a-p6', new Date(now - 30 * 60_000)), true);
    const over = texts(st.calls, 'sendMessage').find((t) => t.includes('P6-OVER-TITLE'));
    assert.ok(over && over.includes('P6-OVER-TITLE CAR-P6-1') && over.includes('P6-OVER-BODY'), 'overdue title/body override: ' + over);

    // Requester delay tap over the 120-min cap: toast override + Admin card overrides.
    await dispatchUpdate(st.telegram, callbackUpdate('9191', 'rlate:15:a-p6', 'cb-rlate-p6', 555));
    const toast = st.calls.filter((c) => c.method === 'answerCallbackQuery').slice(-1)[0];
    assert.strictEqual(toast?.text, O.waitCapReachedText, 'waitCapReachedText toast override');
    const adminCard = st.calls.find((c) => c.method === 'sendMessage' && String(c.chat_id) === '7777' && String(c.text).includes('P6-ADMIN-TITLE'));
    assert.ok(adminCard && String(adminCard.text).includes('P6-ADMIN-TITLE CAR-P6-1') && String(adminCard.text).includes('P6-ADMIN-BODY 15'), 'Admin card title/body override');
    const btns = adminCard.reply_markup.inline_keyboard.flat();
    assert.deepStrictEqual(btns.map((b: Row) => b.text), ['P6-BTN 15', 'P6-BTN 30', 'P6-BTN 60'], 'Admin card button override');
    assert.deepStrictEqual(btns.map((b: Row) => b.callback_data), ['rwcap:15:a-p6', 'rwcap:30:a-p6', 'rwcap:60:a-p6'], 'Admin card callbacks kept');

    // Admin taps +30, then types the reason: prompt + extended confirmation overrides.
    await dispatchUpdate(st.telegram, callbackUpdate('7777', 'rwcap:30:a-p6', 'cb-rwcap-p6', 900));
    const prompt = texts(st.calls, 'sendMessage').slice(-1)[0];
    assert.strictEqual(prompt, 'P6-REASON-PROMPT CAR-P6-1 30', 'adminWaitReasonPrompt override');
    await dispatchUpdate(st.telegram, messageUpdate('7777', 'Bridge closed'));
    const confirm = texts(st.calls, 'sendMessage').filter((t) => t.includes('P6-EXTENDED')).slice(-1)[0];
    assert.ok(confirm && confirm.startsWith('P6-EXTENDED CAR-P6-1 | 30 | ') && confirm.endsWith(' | Bridge closed'), 'adminWaitExtendedText override: ' + confirm);
  });

  const failed = failures.length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
