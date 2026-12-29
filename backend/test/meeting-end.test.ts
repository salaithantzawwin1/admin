/**
 * Meeting END (complete) — who may end a live meeting.
 *
 * Why:
 *  • The requester must be able to END their OWN meeting from Web and from
 *    Telegram (`🏁 End meeting`, callback `mtgend:<requestId>`), so the room
 *    frees the moment the meeting actually ends instead of at endTime.
 *  • A stranger (bound to a Telegram chat, or an ordinary web user) must NOT
 *    be able to end someone else's meeting.
 *  • A holder of `meeting-rooms.assign` (Administration) may end ANY live
 *    meeting — via Web (`complete()` service check) and via Telegram
 *    (`handleMeetingEnd` → `canComplete` → `complete`).
 *  • The system auto-complete actor (`userId ''` / username `system`) stays
 *    allowed internally.
 *  • An unbound Telegram chat, a non-live meeting, and a second tap on an
 *    already-ended card must be refused honestly — never silently "ended".
 *  • On success: doc + booking go COMPLETED, the room is freed (only when no
 *    other live booking still uses it), an audit row is written, and the
 *    Telegram card button is repainted `✅ Meeting ended`.
 *
 * Mock Prisma with an in-memory store. The REAL MeetingRoomsService
 * (canComplete / complete) and the REAL TelegramService callback routing
 * (`handleUpdate` → `mtgend:` → `handleMeetingEnd`) are exercised together:
 * one fake `complete()` would hide a broken permission check in the service.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/meeting-end.test.ts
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
const { bindTelegramApi, dispatchUpdate, withTelegramConfig } = require('./telegram-harness');
const { MeetingRoomsService } = require('../src/meeting-rooms/meeting-rooms.service');

const OWNER = 'u-owner';
const STRANGER = 'u-stranger';
const ADMIN = 'u-admin';
const REQ = 'req-1';
const ROOM = 'room-a';
const OWNER_CHAT = '1501';
const STRANGER_CHAT = '1502';
const ADMIN_CHAT = '1503';
const START = new Date(Date.now() + 3600_000);
const END = new Date(Date.now() + 7200_000);

function docRow(overrides: any = {}) {
  return {
    id: REQ,
    docNumber: 'MTG-202612-0099',
    status: 'IN_PROGRESS',
    requesterId: OWNER,
    meetingRequest: {
      requestId: REQ,
      title: 'Sync',
      attendees: 5,
      roomId: ROOM,
      startTime: START,
      endTime: END,
      status: 'IN_PROGRESS',
      completedAt: null as Date | null,
    },
    ...overrides,
  } as any;
}

/** In-memory store: doc + booking + room, mutated by the real services. */
function makeStore(opts: { status?: string; otherLive?: number } = {}) {
  const doc = docRow();
  if (opts.status) doc.status = opts.status;
  const room = { id: ROOM, name: 'Room A', status: 'IN_USE' };
  return { doc, room, otherLive: opts.otherLive ?? 0, writes: [] as string[] };
}

function makePrisma(store: any) {
  const prisma: any = {
    requestDocument: {
      findUnique: async (a: any) => {
        if (a?.where?.id !== REQ) return null;
        if (a?.select?.requesterId) return { requesterId: store.doc.requesterId };
        if (a?.select?.status) return { status: store.doc.status, docNumber: store.doc.docNumber };
        return store.doc;
      },
      update: async (a: any) => {
        store.writes.push('requestDocument.update');
        store.doc.status = a.data.status;
        return store.doc;
      },
    },
    meetingRoomRequest: {
      update: async (a: any) => {
        store.writes.push('meetingRoomRequest.update');
        Object.assign(store.doc.meetingRequest, a.data);
        return store.doc.meetingRequest;
      },
      // other live booking: current if it covers now, none future
      count: async (a: any) => (a?.where?.startTime?.lte ? store.otherLive : 0),
    },
    meetingRoom: {
      findUnique: async () => ({ status: store.room.status }),
      update: async (a: any) => {
        store.writes.push('meetingRoom.update');
        store.room.status = a.data.status;
        return store.room;
      },
    },
    user: {
      findFirst: async (a: any) => {
        const chat = a?.where?.telegramChatId;
        const byChat: Record<string, any> = {
          [OWNER_CHAT]: { id: OWNER, fullName: 'Owner Person' },
          [STRANGER_CHAT]: { id: STRANGER, fullName: 'Stranger Person' },
          [ADMIN_CHAT]: { id: ADMIN, fullName: 'Admin Person' },
        };
        return byChat[String(chat)] ?? null;
      },
    },
    $transaction: async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)),
    __calls: [] as any[],
  };
  return prisma;
}

function makeMeetingService(prisma: any, permsByUser: Record<string, string[]>) {
  const notifications: any[] = [];
  const audits: any[] = [];
  const svc = new MeetingRoomsService(
    prisma,
    {} as any,
    { notify: async (n: any) => notifications.push(n) } as any,
    { log: async (a: any) => audits.push(a) } as any,
    {
      forUser: async (u: string) => permsByUser[u] ?? [],
      userHas: async (u: string, code: string) => (permsByUser[u] ?? []).includes(code),
      usersWithPermissions: async () => [],
    } as any,
    { sendRaw: async () => undefined } as any,
  );
  return { svc, notifications, audits };
}

/** Real TelegramService with fake Bot API calls; meetingEndRef = the REAL service. */
function makeTelegram(prisma: any, meeting: any) {
  const calls: any[] = [];
  const svc: any = new TelegramService(
    prisma,
    { log: async () => undefined } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  svc.meetingEndRef = meeting;
  withTelegramConfig(prisma);
  bindTelegramApi(svc, calls);
  return { svc, calls };
}

function mtgendUpdate(chatId: string, callbackId: string, messageId = 21) {
  return {
    update_id: 1,
    callback_query: {
      id: callbackId,
      data: `mtgend:${REQ}`,
      from: { id: Number(chatId) },
      message: { chat: { id: Number(chatId) }, message_id: messageId },
    },
  };
}

const answerText = (calls: any[], callbackId: string) =>
  String(calls.find((c) => c.method === 'answerCallbackQuery' && c.payload?.callback_query_id === callbackId)?.payload?.text ?? '');

async function main() {
  console.log('\n-- meeting END: canComplete rule --');

  await test('requester can END their own meeting (canComplete = true)', async () => {
    const store = makeStore();
    const { svc } = makeMeetingService(makePrisma(store), {});
    assert.strictEqual(await svc.canComplete(REQ, { userId: OWNER, username: 'owner' }), true);
  });

  await test('stranger cannot END someone else\'s meeting (canComplete = false)', async () => {
    const store = makeStore();
    const { svc } = makeMeetingService(makePrisma(store), {});
    assert.strictEqual(await svc.canComplete(REQ, { userId: STRANGER, username: 'stranger' }), false);
  });

  await test('meeting-rooms.assign holder can END any live meeting (canComplete = true)', async () => {
    const store = makeStore();
    const { svc } = makeMeetingService(makePrisma(store), { [ADMIN]: ['meeting-rooms.assign'] });
    assert.strictEqual(await svc.canComplete(REQ, { userId: ADMIN, username: 'admin' }), true);
  });

  await test('system actor can END internally (canComplete = true)', async () => {
    const store = makeStore();
    const { svc } = makeMeetingService(makePrisma(store), {});
    assert.strictEqual(await svc.canComplete(REQ, { userId: '', username: 'system' }), true);
  });

  await test('unknown request id → canComplete = false', async () => {
    const store = makeStore();
    const { svc } = makeMeetingService(makePrisma(store), {});
    assert.strictEqual(await svc.canComplete('no-such-id', { userId: OWNER, username: 'owner' }), false);
  });

  console.log('\n-- meeting END: complete() (Web path) --');

  await test('requester ends own meeting: COMPLETED + room freed + audit + notify', async () => {
    const store = makeStore();
    const { svc, notifications, audits } = makeMeetingService(makePrisma(store), {});
    await svc.complete(REQ, { userId: OWNER, username: 'owner' });
    assert.strictEqual(store.doc.status, 'COMPLETED', 'doc COMPLETED');
    assert.strictEqual(store.doc.meetingRequest.status, 'COMPLETED', 'booking COMPLETED');
    assert.ok(store.doc.meetingRequest.completedAt instanceof Date, 'completedAt stamped');
    assert.strictEqual(store.room.status, 'AVAILABLE', 'room freed');
    assert.ok(audits.some((a: any) => a.action === 'MEETING_COMPLETED'), 'audit written');
    assert.ok(notifications.some((n: any) => n.type === 'MEETING_COMPLETED'), 'requester notified');
  });

  await test('stranger complete() is refused with 403 and writes nothing', async () => {
    const store = makeStore();
    const { svc } = makeMeetingService(makePrisma(store), {});
    await assert.rejects(() => svc.complete(REQ, { userId: STRANGER, username: 'stranger' }), /Only the requester or Administration/);
    assert.strictEqual(store.writes.length, 0, 'no writes on refusal');
    assert.strictEqual(store.room.status, 'IN_USE', 'room still busy');
    assert.strictEqual(store.doc.status, 'IN_PROGRESS', 'meeting still live');
  });

  await test('meeting-rooms.assign holder ends any meeting; room freed when no other live booking', async () => {
    const store = makeStore();
    const { svc, audits } = makeMeetingService(makePrisma(store), { [ADMIN]: ['meeting-rooms.assign'] });
    await svc.complete(REQ, { userId: ADMIN, username: 'admin' });
    assert.strictEqual(store.doc.status, 'COMPLETED');
    assert.strictEqual(store.room.status, 'AVAILABLE', 'room freed');
    assert.ok(audits.some((a: any) => a.action === 'MEETING_COMPLETED' && a.username === 'admin'), 'audit names the admin');
  });

  await test('room stays IN_USE while another live booking still uses it', async () => {
    const store = makeStore({ otherLive: 1 });
    const { svc } = makeMeetingService(makePrisma(store), {});
    await svc.complete(REQ, { userId: OWNER, username: 'owner' });
    assert.strictEqual(store.doc.status, 'COMPLETED', 'meeting still ends');
    assert.strictEqual(store.room.status, 'IN_USE', 'room kept busy for the other booking');
  });

  await test('a meeting that is not IN_PROGRESS cannot be completed', async () => {
    const store = makeStore({ status: 'PENDING_APPROVAL' });
    const { svc } = makeMeetingService(makePrisma(store), {});
    await assert.rejects(() => svc.complete(REQ, { userId: OWNER, username: 'owner' }), /Only IN_PROGRESS/);
    assert.strictEqual(store.writes.length, 0, 'no writes');
  });

  console.log('\n-- meeting END: Telegram mtgend callback --');

  await test('requester tap ends the meeting, repaints the card and answers ✓', async () => {
    const store = makeStore();
    const prisma = makePrisma(store);
    const { svc: meeting } = makeMeetingService(prisma, {});
    const { svc, calls } = makeTelegram(prisma, meeting);
    await dispatchUpdate(svc, mtgendUpdate(OWNER_CHAT, 'cb-owner'));
    assert.strictEqual(store.doc.status, 'COMPLETED', 'meeting ended by the tap');
    assert.strictEqual(store.room.status, 'AVAILABLE', 'room freed');
    const edit = calls.find((c) => c.method === 'editMessageReplyMarkup');
    assert.ok(edit, 'card button repainted');
    const kb = JSON.stringify(edit.payload.reply_markup);
    assert.ok(/Meeting ended/.test(kb), 'button now reads ✅ Meeting ended');
    assert.ok(/room freed/.test(answerText(calls, 'cb-owner')), 'tap answered with the freed-room text');
  });

  await test('stranger tap is refused honestly; nothing ends', async () => {
    const store = makeStore();
    const prisma = makePrisma(store);
    const { svc: meeting } = makeMeetingService(prisma, {});
    const { svc, calls } = makeTelegram(prisma, meeting);
    await dispatchUpdate(svc, mtgendUpdate(STRANGER_CHAT, 'cb-stranger'));
    assert.strictEqual(store.doc.status, 'IN_PROGRESS', 'meeting still live');
    assert.strictEqual(store.room.status, 'IN_USE', 'room still busy');
    assert.ok(/Only the requester or Administration/.test(answerText(calls, 'cb-stranger')), 'told why');
  });

  await test('meeting-rooms.assign holder tap ends the meeting from Telegram', async () => {
    const store = makeStore();
    const prisma = makePrisma(store);
    const { svc: meeting } = makeMeetingService(prisma, { [ADMIN]: ['meeting-rooms.assign'] });
    const { svc, calls } = makeTelegram(prisma, meeting);
    await dispatchUpdate(svc, mtgendUpdate(ADMIN_CHAT, 'cb-admin'));
    assert.strictEqual(store.doc.status, 'COMPLETED', 'admin tap ended it');
    assert.strictEqual(store.room.status, 'AVAILABLE', 'room freed');
    assert.ok(/room freed/.test(answerText(calls, 'cb-admin')), 'answered ✓');
  });

  await test('unbound chat tap is refused; nothing ends', async () => {
    const store = makeStore();
    const prisma = makePrisma(store);
    const { svc: meeting } = makeMeetingService(prisma, {});
    const { svc, calls } = makeTelegram(prisma, meeting);
    await dispatchUpdate(svc, mtgendUpdate('9999', 'cb-unbound'));
    assert.strictEqual(store.doc.status, 'IN_PROGRESS', 'meeting still live');
    assert.ok(/not linked/.test(answerText(calls, 'cb-unbound')), 'told the chat is not linked');
  });

  await test('second tap on an ended meeting says already ended (no double free)', async () => {
    const store = makeStore();
    const prisma = makePrisma(store);
    const { svc: meeting } = makeMeetingService(prisma, {});
    const { svc, calls } = makeTelegram(prisma, meeting);
    await dispatchUpdate(svc, mtgendUpdate(OWNER_CHAT, 'cb-first'));
    assert.strictEqual(store.doc.status, 'COMPLETED', 'first tap ended it');
    const writesAfterFirst = store.writes.length;
    await dispatchUpdate(svc, mtgendUpdate(OWNER_CHAT, 'cb-second'));
    assert.ok(/already ended/.test(answerText(calls, 'cb-second')), 'second tap answered honestly');
    assert.strictEqual(store.writes.length, writesAfterFirst, 'second tap writes nothing');
  });

  await test('tap on a non-live (PENDING_APPROVAL) meeting is refused', async () => {
    const store = makeStore({ status: 'PENDING_APPROVAL' });
    const prisma = makePrisma(store);
    const { svc: meeting } = makeMeetingService(prisma, {});
    const { svc, calls } = makeTelegram(prisma, meeting);
    await dispatchUpdate(svc, mtgendUpdate(OWNER_CHAT, 'cb-pending'));
    assert.strictEqual(store.writes.length, 0, 'nothing written');
    assert.ok(/not live/.test(answerText(calls, 'cb-pending')), 'told it is not live');
  });

  console.log(`\n  ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exit(1);
  }
}

main();
