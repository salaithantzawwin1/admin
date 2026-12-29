/**
 * Meeting Room Telegram lifecycle:
 *  • approved + room not assigned yet → requester Telegram message
 *  • participant invite card → Join / Busy buttons → stored RSVP
 *  • 15-minute end reminder (idempotent, re-arms after extend)
 *  • Extend Time Card callbacks (+15/+30/+60/+120) + conflict checks
 *  • calendar API carries attendee names / RSVP
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/meeting-room-telegram-lifecycle.test.ts
 */
const assert = require('assert');
const fs = require('node:fs');
const path = require('node:path');
const clock = require('./fake-clock');
clock.useFixedClock('2026-12-29T12:00:00+06:30');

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

const { MeetingRoomsService } = require('../src/meeting-rooms/meeting-rooms.service');
const { TelegramService } = require('../src/telegram/telegram.service');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, withTelegramConfig } = require('./telegram-harness');

const OWNER = { userId: 'u-owner', username: 'owner' };
const CHAT_OWNER = '1501';
const CHAT_P1 = '1502';

function makeService(prisma: any, perms: string[] = [], admins: string[] = []) {
  const calls: any[] = [];
  const notifications: any[] = [];
  const notifyMany: any[] = [];
  const audits: any[] = [];
  const eventsPublishes: any[] = [];
  const events = {
    publish: (type: string, targets: any = {}) => {
      eventsPublishes.push({ type, ...targets });
      return 1;
    },
  };
  const telegram: any = {
    sendRaw: async (chat: string, text: string, extra: any = {}) => {
      calls.push({ chat, text, extra });
      return true;
    },
  };
  const svc = new MeetingRoomsService(
    prisma,
    {} as any,
    {
      notify: async (n: any) => notifications.push(n),
      notifyMany: async (ids: string[], n: any) => notifyMany.push({ ids, ...n }),
    } as any,
    { log: async (a: any) => audits.push(a) } as any,
    {
      forUser: async () => perms,
      userHas: async (_u: string, code: string) => perms.includes(code),
      usersWithPermissions: async () => admins,
    } as any,
    telegram,
    events as any,
  );
  return { svc, calls, notifications, notifyMany, audits, eventsPublishes };
}

function baseDoc(overrides: any = {}) {
  return {
    id: 'req-1',
    docNumber: 'MTG-202612-0001',
    status: 'IN_PROGRESS',
    requesterId: 'u-owner',
    requester: { fullName: 'Owner', telegramChatId: CHAT_OWNER, employee: null },
    meetingRequest: {
      id: 'mr-1',
      title: 'Weekly Sync',
      attendees: 5,
      roomId: 'room-a',
      startTime: new Date('2026-12-29T12:00:00+06:30'),
      endTime: new Date('2026-12-29T13:00:00+06:30'),
      itAssist: false,
      reservedDriver: false,
      room: { name: 'Board Room' },
    },
    ...overrides,
  };
}

async function main() {
  console.log('\n-- approved but room not assigned --');

  await test('final approval without room sends requester a Telegram message', async () => {
    const doc = baseDoc({ requester: { fullName: 'Owner', telegramChatId: CHAT_OWNER, employee: null } });
    doc.meetingRequest.roomId = null;
    const prisma: any = {
      requestDocument: { findUnique: async () => doc },
      meetingRoomRequest: { findUnique: async () => ({ participants: [] }) },
    };
    const { svc, calls } = makeService(prisma);
    await svc.notifySupportTeams('req-1');
    assert.strictEqual(calls.length, 1, 'one requester message');
    assert.strictEqual(calls[0].chat, CHAT_OWNER);
    assert.ok(calls[0].text.includes('MTG-202612-0001'), 'doc number in message');
    assert.ok(calls[0].text.includes('Weekly Sync'), 'title in message');
    assert.ok(calls[0].text.includes('approved'), 'approved wording');
  });

  await test('unbound requester gets no Telegram message', async () => {
    const doc = baseDoc({ requester: { fullName: 'Owner', telegramChatId: null, employee: null } });
    doc.meetingRequest.roomId = null;
    const prisma: any = {
      requestDocument: { findUnique: async () => doc },
      meetingRoomRequest: { findUnique: async () => ({ participants: [] }) },
    };
    const { svc, calls } = makeService(prisma);
    await svc.notifySupportTeams('req-1');
    assert.strictEqual(calls.length, 0);
  });

  console.log('\n-- participant invitation: Join / Busy --');

  await test('invite sends card with Join and Busy buttons, in-app skips Telegram mirror', async () => {
    const prisma: any = {
      requestDocument: { findUnique: async () => baseDoc() },
      meetingRoomRequest: {
        findUnique: async () => ({
          participants: [{ userId: 'u-p1', user: { telegramChatId: CHAT_P1 } }],
        }),
      },
    };
    const { svc, calls, notifyMany } = makeService(prisma);
    await svc.notifyParticipantsOnSubmit('req-1', OWNER);
    assert.strictEqual(notifyMany.length, 1);
    assert.strictEqual(notifyMany[0].skipTelegram, true, 'plain mirror skipped, own card sent');
    assert.deepStrictEqual(notifyMany[0].ids, ['u-p1']);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].chat, CHAT_P1);
    assert.ok(calls[0].text.includes('Weekly Sync'));
    const btns = calls[0].extra.reply_markup.inline_keyboard.flat();
    assert.ok(btns.some((b: any) => b.callback_data === 'mtgr:req-1:join'), 'Join callback');
    assert.ok(btns.some((b: any) => b.callback_data === 'mtgr:req-1:busy'), 'Busy callback');
  });

  await test('respondToInvite stores JOIN/BUSY and rejects non-invited or ended meetings', async () => {
    const updates: any[] = [];
    let row: any = { id: 'mr-1', title: 'Weekly Sync', participants: [{ id: 'mp-1' }], request: { docNumber: 'MTG-1', status: 'APPROVED', requesterId: 'u-owner' } };
    const rsvpQueries: any[] = [];
    const prisma: any = {
      meetingRoomRequest: { findUnique: async () => row },
      meetingParticipant: {
        update: async (a: any) => { updates.push(a); return {}; },
        findMany: async (a: any) => { rsvpQueries.push(a); return [{ rsvp: 'JOIN' }, { rsvp: 'BUSY' }, { rsvp: null }]; },
      },
    };
    const { svc, audits, notifyMany, eventsPublishes } = makeService(prisma, [], ['u-admin', 'u-owner']);
    const joined = await svc.respondToInvite('req-1', { userId: 'u-p1', username: 'P One' }, 'join');
    assert.strictEqual(joined.rsvp, 'JOIN');
    assert.strictEqual(rsvpQueries[0].where.meetingRoomRequestId, 'mr-1', 'counts query uses meeting request row id, not document id');
    assert.strictEqual(updates[0].where.id, 'mp-1');
    assert.strictEqual(updates[0].data.rsvp, 'JOIN');
    assert.ok(updates[0].data.rsvpAt instanceof Date);
    assert.ok(audits.some((a) => a.action === 'MEETING_RSVP' && a.newValue.rsvp === 'JOIN'));
    assert.ok(eventsPublishes.some((e) => e.type === 'request.updated' && e.requestId === 'req-1'), 'RSVP change publishes request.updated signal');
    assert.strictEqual(notifyMany.length, 1, 'summary sent to requester + admins');
    assert.deepStrictEqual(notifyMany[0].ids, ['u-owner', 'u-admin'], 'deduped recipients, actor excluded');
    assert.ok(notifyMany[0].title.includes('MTG-1'), 'summary title has doc');
    assert.ok(notifyMany[0].body.includes('Join: 1') && notifyMany[0].body.includes('Busy: 1') && notifyMany[0].body.includes('Pending: 1'), 'summary body has counts');

    row = { id: 'mr-1', title: 'Weekly Sync', participants: [{ id: 'mp-1' }], request: { docNumber: 'MTG-1', status: 'APPROVED', requesterId: 'u-owner' } };
    const busy = await svc.respondToInvite('req-1', { userId: 'u-p1', username: 'P One' }, 'busy');
    assert.strictEqual(busy.rsvp, 'BUSY');
    assert.strictEqual(updates[1].data.rsvp, 'BUSY');

    row = { id: 'mr-1', title: 'Weekly Sync', participants: [], request: { docNumber: 'MTG-1', status: 'APPROVED', requesterId: 'u-owner' } };
    await assert.rejects(() => svc.respondToInvite('req-1', { userId: 'u-x', username: 'X' }, 'join'), /not invited/);
    row = { id: 'mr-1', title: 'Weekly Sync', participants: [{ id: 'mp-1' }], request: { docNumber: 'MTG-1', status: 'CANCELLED', requesterId: 'u-owner' } };
    await assert.rejects(() => svc.respondToInvite('req-1', OWNER, 'join'), /no longer active/);
  });

  console.log('\n-- 15-minute end reminder --');

  function reminderSetup(rows: any[]) {
    const updates: any[] = [];
    const prisma: any = {
      meetingRoomRequest: {
        findMany: async () => rows,
        updateMany: async (a: any) => { updates.push(a); return { count: 1 }; },
      },
    };
    return { ...makeService(prisma), updates, prisma };
  }
  const now = new Date('2026-12-29T12:00:00+06:30');
  const dueRow = () => ({
    requestId: 'req-1', title: 'Weekly Sync',
    endTime: new Date(now.getTime() + 10 * 60 * 1000), endReminderFor: null,
    room: { name: 'Board Room' },
    request: { docNumber: 'MTG-1', requester: { telegramChatId: CHAT_OWNER } },
  });

  await test('reminder within 15 min sends Extend + End Meeting card and claims endReminderFor', async () => {
    const { svc, calls, updates } = reminderSetup([dueRow()]);
    const n = await svc.sendEndReminders(now);
    assert.strictEqual(n, 1);
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(updates[0].where.requestId, 'req-1');
    assert.strictEqual(new Date(updates[0].data.endReminderFor).getTime(), new Date(dueRow().endTime).getTime());
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].chat, CHAT_OWNER);
    assert.ok(calls[0].text.includes('Weekly Sync') && calls[0].text.includes('Board Room'));
    const btns = calls[0].extra.reply_markup.inline_keyboard.flat();
    assert.ok(btns.some((b: any) => b.callback_data === 'mtgx:req-1'), 'Extend button');
    assert.ok(btns.some((b: any) => b.callback_data === 'mtgend:req-1'), 'End Meeting button');
  });

  await test('reminder is not repeated for the same endTime', async () => {
    const row = dueRow();
    row.endReminderFor = row.endTime;
    const { svc, calls, updates } = reminderSetup([row]);
    assert.strictEqual(await svc.sendEndReminders(now), 0);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(updates.length, 0);
  });

  await test('failed Telegram send releases the claim so the next cron retries', async () => {
    const row: any = dueRow();
    const updates: any[] = [];
    const prisma: any = {
      meetingRoomRequest: {
        findMany: async () => (row.endReminderFor ? [] : [row]),
        updateMany: async (a: any) => {
          updates.push(a);
          row.endReminderFor = a.data.endReminderFor === null ? null : row.endTime;
          return { count: 1 };
        },
      },
    };
    let fail = true;
    const calls: any[] = [];
    const telegram: any = {
      sendRaw: async (chat: string, text: string, extra: any = {}) => {
        calls.push({ chat, text, extra });
        return !fail;
      },
    };
    const svc = new MeetingRoomsService(
      prisma, {} as any,
      { notify: async () => undefined, notifyMany: async () => undefined } as any,
      { log: async () => undefined } as any,
      { forUser: async () => [], userHas: async () => false, usersWithPermissions: async () => [] } as any,
      telegram,
    );
    assert.strictEqual(await svc.sendEndReminders(now), 0, 'failed send is not counted');
    assert.strictEqual(updates.length, 2, 'claim then release');
    assert.strictEqual(updates[1].data.endReminderFor, null, 'claim released');
    assert.strictEqual(new Date(updates[1].where.endReminderFor).getTime(), new Date(row.endTime).getTime(), 'release matches claimed endTime');
    assert.strictEqual(row.endReminderFor, null, 'still unreminded after failure');
    assert.strictEqual(calls.length, 1);
    fail = false;
    assert.strictEqual(await svc.sendEndReminders(now), 1, 'next cron retries and sends');
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(row.endReminderFor, row.endTime, 'claimed after success');
  });

  await test('no reminder outside the 15-min window or without Telegram chat', async () => {
    const old = dueRow(); old.endTime = new Date(now.getTime() - 60_000);
    const far = dueRow(); far.endTime = new Date(now.getTime() + 20 * 60_000);
    const noChat = dueRow(); noChat.request.requester.telegramChatId = null;
    const { svc, calls } = reminderSetup([old, far, noChat]);
    assert.strictEqual(await svc.sendEndReminders(now), 0);
    assert.strictEqual(calls.length, 0);
  });

  console.log('\n-- Extend Meeting time --');

  function extendSetup(opts: { status?: string; roomId?: string | null; conflicts?: any[]; owner?: boolean } = {}) {
    const updates: any[] = [];
    const doc = baseDoc();
    doc.status = opts.status ?? 'IN_PROGRESS';
    doc.meetingRequest.roomId = opts.roomId === undefined ? 'room-a' : opts.roomId;
    const prisma: any = {
      requestDocument: {
        findUnique: async (a: any) => {
          if (a?.select?.requesterId) return { requesterId: opts.owner === false ? 'u-other' : 'u-owner' };
          return doc;
        },
      },
      meetingRoomRequest: {
        findMany: async () => opts.conflicts ?? [],
        update: async (a: any) => { updates.push(a); return {}; },
      },
    };
    return { ...makeService(prisma), updates, prisma, doc };
  }

  await test('extend +30 moves endTime, resets reminder flag, writes audit', async () => {
    const s = extendSetup();
    const oldEnd = new Date(s.doc.meetingRequest.endTime).getTime();
    const res = await s.svc.extendMeeting('req-1', 30, OWNER);
    assert.strictEqual(res.newEnd.getTime(), oldEnd + 30 * 60 * 1000);
    assert.strictEqual(s.updates.length, 1);
    assert.strictEqual(new Date(s.updates[0].data.endTime).getTime(), oldEnd + 30 * 60 * 1000);
    assert.strictEqual(s.updates[0].data.endReminderFor, null);
    assert.ok(s.audits.some((a) => a.action === 'MEETING_TIME_EXTENDED' && a.newValue.minutes === 30));
  });

  await test('extend conflict with next booking is rejected and writes nothing', async () => {
    const oldEnd = new Date(baseDoc().meetingRequest.endTime).getTime();
    const s = extendSetup({
      conflicts: [{ startTime: new Date(oldEnd + 10 * 60_000), endTime: new Date(oldEnd + 60 * 60_000), request: { docNumber: 'MTG-2' } }],
    });
    await assert.rejects(() => s.svc.extendMeeting('req-1', 30, OWNER), /already booked.*MTG-2/);
    assert.strictEqual(s.updates.length, 0);
  });

  await test('stranger cannot extend; invalid status / no room / invalid minutes are refused', async () => {
    const stranger = extendSetup({ owner: false });
    await assert.rejects(() => stranger.svc.extendMeeting('req-1', 30, { userId: 'u-x', username: 'X' }), /Only the requester or Administration/);
    assert.strictEqual(stranger.updates.length, 0);

    const done = extendSetup({ status: 'COMPLETED' });
    await assert.rejects(() => done.svc.extendMeeting('req-1', 30, OWNER), /Only IN_PROGRESS/);

    const noRoom = extendSetup({ roomId: null });
    await assert.rejects(() => noRoom.svc.extendMeeting('req-1', 30, OWNER), /No room assigned/);

    const bad = extendSetup();
    await assert.rejects(() => bad.svc.extendMeeting('req-1', 20, OWNER), /Extension must be/);
  });

  console.log('\n-- Telegram mtgx: Extend Time Card callbacks --');

  function makeTelegramHarness(opts: { conflicts?: any[] } = {}) {
    const updates: any[] = [];
    const calls: any[] = [];
    const doc = baseDoc();
    doc.requesterId = 'u-owner';
    const prisma: any = {
      user: {
        findFirst: async (a: any) => {
          if (a?.where?.telegramChatId === CHAT_OWNER) return { id: 'u-owner', fullName: 'Owner' };
          if (a?.where?.telegramChatId === CHAT_P1) return { id: 'u-p1', fullName: 'Part One' };
          return null;
        },
      },
      requestDocument: {
        findUnique: async (a: any) => {
          if (a?.select?.requesterId) return { requesterId: 'u-owner' };
          if (a?.select?.meetingRequest) {
            return {
              docNumber: doc.docNumber, status: doc.status,
              meetingRequest: {
                title: doc.meetingRequest.title, endTime: doc.meetingRequest.endTime,
                roomId: doc.meetingRequest.roomId, room: { name: 'Board Room' },
              },
            };
          }
          return doc;
        },
      },
      meetingRoomRequest: {
        findMany: async () => opts.conflicts ?? [],
        update: async (a: any) => { updates.push(a); return {}; },
        findUnique: async () => ({
          id: 'mr-1', title: 'Weekly Sync', participants: [{ id: 'mp-1' }], request: { docNumber: doc.docNumber, status: 'APPROVED', requesterId: 'u-owner' },
        }),
      },
      meetingParticipant: {
        update: async (a: any) => { updates.push(a); return {}; },
        findMany: async () => [{ rsvp: 'BUSY' }, { rsvp: null }],
      },
    };
    withTelegramConfig(prisma);
    const tg: any = new TelegramService(prisma, { log: async () => undefined } as any, { usersWithPermissions: async () => [] } as any, { publish: () => undefined } as any);
    const meeting = new MeetingRoomsService(
      prisma,
      {} as any,
      { notify: async () => undefined, notifyMany: async () => undefined } as any,
      { log: async () => undefined } as any,
      { forUser: async () => [], userHas: async () => false, usersWithPermissions: async () => [] } as any,
      tg,
    );
    tg.meetingExtendRef = {
      extend: (id: string, minutes: number, actor: any) => meeting.extendMeeting(id, minutes, actor),
      canExtend: (id: string, actor: any) => meeting.canExtend(id, actor),
    };
    tg.meetingRsvpRef = {
      respond: (id: string, actor: any, rsvp: string) => meeting.respondToInvite(id, actor, rsvp),
    };
    bindTelegramApi(tg, calls);
    return { tg, calls, updates, doc };
  }

  await test('mtgx:<id> opens Time Card with +15/+30/+60/+120 and End Meeting', async () => {
    const { tg, calls } = makeTelegramHarness();
    await dispatchUpdate(tg, callbackUpdate(CHAT_OWNER, 'mtgx:req-1', 'cb-open', 55));
    const edit = calls.find((c) => c.method === 'editMessageText');
    assert.ok(edit, 'Time Card edits the message');
    assert.ok(String(edit.payload.text).includes('Extend meeting time'));
    const btns = edit.payload.reply_markup.inline_keyboard.flat();
    for (const m of [15, 30, 60, 120]) assert.ok(btns.some((b: any) => b.callback_data === `mtgx:req-1:${m}`), `+${m} button`);
    assert.ok(btns.some((b: any) => b.callback_data === 'mtgend:req-1'), 'End Meeting button on Time Card');
  });

  await test('mtgx:<id>:30 extends the meeting and repaints the card with new end', async () => {
    const { tg, calls, updates, doc } = makeTelegramHarness();
    const oldEnd = new Date(doc.meetingRequest.endTime).getTime();
    await dispatchUpdate(tg, callbackUpdate(CHAT_OWNER, 'mtgx:req-1:30', 'cb-30', 55));
    assert.strictEqual(updates.length, 1);
    assert.strictEqual(new Date(updates[0].data.endTime).getTime(), oldEnd + 30 * 60_000);
    const edit = calls.find((c) => c.method === 'editMessageText');
    assert.ok(edit && String(edit.payload.text).includes('Meeting extended'), 'extended card shown');
    const answer = calls.find((c) => c.method === 'answerCallbackQuery');
    assert.ok(answer && /Extended to/.test(String(answer.payload.text)), 'toast confirms new end');
  });

  await test('mtgx conflict is answered as an error and does not extend', async () => {
    const oldEnd = new Date(baseDoc().meetingRequest.endTime).getTime();
    const { tg, calls, updates } = makeTelegramHarness({
      conflicts: [{ startTime: new Date(oldEnd + 60_000), endTime: new Date(oldEnd + 3600_000), request: { docNumber: 'MTG-9' } }],
    });
    await dispatchUpdate(tg, callbackUpdate(CHAT_OWNER, 'mtgx:req-1:30', 'cb-conf', 55));
    assert.strictEqual(updates.length, 0);
    const answer = calls.find((c) => c.method === 'answerCallbackQuery');
    assert.ok(answer && /already booked/.test(String(answer.payload.text)), 'conflict message shown');
  });

  console.log('\n-- Telegram mtgr: participant RSVP callback --');

  await test('participant taps Busy → RSVP stored, buttons repainted, toast shown', async () => {
    const { tg, calls, updates } = makeTelegramHarness();
    await dispatchUpdate(tg, callbackUpdate(CHAT_P1, 'mtgr:req-1:busy', 'cb-rsvp', 77));
    assert.ok(updates.some((u) => u.where?.id === 'mp-1' && u.data?.rsvp === 'BUSY'), 'participant row updated');
    const edit = calls.find((c) => c.method === 'editMessageReplyMarkup');
    assert.ok(edit && JSON.stringify(edit.payload.reply_markup).includes('You marked busy'), 'stamp repainted');
    const answer = calls.find((c) => c.method === 'answerCallbackQuery');
    assert.ok(answer && /Marked busy/.test(String(answer.payload.text)), 'busy toast');
  });

  console.log('\n-- calendar attendee names --');

  await test('monthlyAvailability returns attendeeNames and participants with RSVP', async () => {
    const prisma: any = {
      meetingRoom: { findMany: async () => [{ id: 'room-a', name: 'Board Room', location: 'GF', capacity: 10, facilities: null, status: 'BOOKED' }] },
      meetingRoomRequest: {
        findMany: async () => [{
          roomId: 'room-a', requestId: 'req-1', startTime: new Date('2026-12-29T12:00:00+06:30'), endTime: new Date('2026-12-29T13:00:00+06:30'),
          status: 'IN_PROGRESS', title: 'Weekly Sync', attendees: 5,
          attendeeNames: 'Daw A, U B',
          participants: [{ rsvp: 'JOIN', user: { fullName: 'Mg C' } }, { rsvp: 'BUSY', user: { fullName: 'Mg D' } }, { rsvp: null, user: { fullName: 'Mg E' } }],
          request: { docNumber: 'MTG-1', requester: { fullName: 'Owner' } },
        }],
      },
    };
    const { svc } = makeService(prisma);
    const out = await svc.monthlyAvailability('2026-12-01T00:00:00Z', '2027-01-01T00:00:00Z');
    const b = out.rooms[0].bookings[0];
    assert.strictEqual(b.attendeeNames, 'Daw A, U B');
    assert.deepStrictEqual(b.participants, [
      { name: 'Mg C', rsvp: 'JOIN' },
      { name: 'Mg D', rsvp: 'BUSY' },
      { name: 'Mg E', rsvp: null },
    ]);
    assert.deepStrictEqual(b.rsvpCounts, { join: 1, busy: 1, pending: 1 });
  });

  await test('calendar UI renders attendee names and BOOKED status', async () => {
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const file = path.join(feSrc, 'components', 'MeetingMonthCalendar.tsx');
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(src.includes('attendeeNames'), 'attendeeNames field');
    assert.ok(src.includes('attendeeLabels'), 'names helper rendered');
    assert.ok(src.includes('BOOKED'), 'BOOKED badge');
    assert.ok(src.includes('participants'), 'participant RSVP names');
    assert.ok(src.includes('rsvpCounts'), 'RSVP counts field');
    assert.ok(src.includes('rsvpCountLabel'), 'RSVP count label rendered');
  });

  await test('meeting detail participants tab renders each RSVP label and summary counts', async () => {
    const feSrc = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const file = path.join(feSrc, 'pages', 'RequestDetail.tsx');
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(src.includes("k: 'participants'") && src.includes("label: 'Participate members'"), 'Participate members tab');
    assert.ok(src.includes("p.rsvp === 'JOIN'") && src.includes("p.rsvp === 'BUSY'"), 'per-participant RSVP label');
    assert.ok(src.includes("'Join'") && src.includes("'Busy'") && src.includes("'Pending'"), 'Join/Busy/Pending labels');
    assert.ok(src.includes('participantCounts.join') && src.includes('participantCounts.busy') && src.includes('participantCounts.pending'), 'RSVP summary counts');
    assert.ok(src.includes('onParticipantsChange={setMeetingParticipants}'), 'participants come from MeetingRoomPanel');
    assert.ok(!src.includes('/meeting-rooms/requests/'), 'no duplicate meeting request fetch in RequestDetail');
    const panelSrc = fs.readFileSync(path.join(feSrc, 'components', 'MeetingRoomPanel.tsx'), 'utf8');
    assert.ok(panelSrc.includes('rsvp?: string | null'), 'participant rsvp field');
    assert.ok(!panelSrc.includes('rsvpCounts.join'), 'members list is no longer inside the Meeting Request Details grid');
    assert.ok(panelSrc.includes('onParticipantsChange?.(r?.participants ?? [])'), 'MeetingRoomPanel reports participants from its own fetch');
    assert.ok(panelSrc.includes("useLiveReload(['request.updated']"), 'MeetingRoomPanel refreshes on live RSVP updates');
  });

  console.log(`\n  ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  FAIL ${f}`);
    process.exit(1);
  }
}

main();
