/**
 * Telegram /meeting conversational request flow — wizard like /car.
 *
 * Drives the REAL TelegramMeetingActionsService + REAL TelegramService poll
 * routing (handleUpdate: mtgf:* callbacks, the /meeting wizard block, and the
 * /meeting slash command), with a mock Prisma and a spy telegram.call().
 * Submit goes through a stub rooms.create + workflow.submit that record
 * their arguments, so a wrong actor or field mapping fails here.
 * No DB, no HTTP.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-meeting-request.test.ts
 */
const assert = require('assert');
const { allText, bindTelegramApi, callbackUpdate, dispatchUpdate, dispatchUpdates, lastText, messageUpdate, withTelegramConfig } = require('./telegram-harness');
const clock = require('./fake-clock');
const FIXED_NOW = '2026-12-10T11:00:00+06:30';
clock.useFixedClock(FIXED_NOW);

let checks = 0;
const failures: string[] = [];
function check(cond: unknown, label: string) {
  if (cond) {
    checks++;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.error(`  ✗ ${label}`);
  }
}

// ------------------------------------------------------------------ mocks
const CHAT = '777000222';
const DAY = '2026-12-10';

function makeStores() {
  const users: Record<string, any> = {
    [CHAT]: { id: 'u1', username: 'requester1', fullName: 'Requester One' },
  };
  const prisma: any = {
    user: {
      findFirst: async ({ where }: any) =>
        where.telegramChatId ? users[where.telegramChatId] ?? null : null,
    },
    systemSetting: { findUnique: async () => ({ value: 'https://ams.example.com' }), findMany: async () => [] },
    driver: { findFirst: async () => null },
    approvalWorkflow: {
      findFirst: async ({ where }: any) =>
        where.module === 'MEETING_ROOM_REQUEST' ? { id: 'wf-mtg', steps: [{ id: 's1' }] } : null,
    },
  };
  return { prisma, users };
}

const apiLog: Array<{ method: string; payload: any }> = [];
const audit: any = { log: async () => ({}) };
const permissions: any = { usersWithPermissions: async () => [], forUser: async () => [] };

const TelegramServiceMod = require('../src/telegram/telegram.service');
const TelegramMeetingMod = require('../src/meeting-rooms/telegram-meeting-actions.service');

function buildPrisma() {
  const { prisma } = makeStores();
  withTelegramConfig(prisma);
  const telegram = new TelegramServiceMod.TelegramService(prisma, audit, permissions, { publish: () => 0 });
  const created: Array<{ data: any; actor: any }> = [];
  const submitted: Array<{ id: string; actor: any }> = [];
  const rooms: any = {
    create: async (data: any, actor: any) => {
      created.push({ data, actor });
      return { id: `mtg-${created.length}`, docNumber: `MTG-202612-00${created.length}` };
    },
  };
  const workflow: any = {
    submit: async (id: string, actor: any) => {
      submitted.push({ id, actor });
      return { docNumber: 'MTG-202612-0001' };
    },
  };
  const svc: any = new TelegramMeetingMod.TelegramMeetingActionsService(prisma, rooms, workflow, telegram);
  svc.wire();
  bindTelegramApi(telegram, apiLog, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 700 + apiLog.length } : true) });
  telegram.editMessage = async (chatId: string, messageId: number, text: string, keyboard?: any) => {
    apiLog.push({ method: 'editMessageText', payload: { chat_id: chatId, message_id: messageId, text, reply_markup: keyboard } });
    return { message_id: messageId };
  };
  return { prisma, telegram, svc, created, submitted };
}

const sent = (contains: string) =>
  apiLog.filter((l) => l.method === 'sendMessage' && String(l.payload?.text ?? '').includes(contains));

let cbSeq = 0;
async function tap(telegram: any, svc: any, data: string, callbackId?: string, messageId?: number) {
  const id = callbackId ?? `cb-${++cbSeq}`;
  const hostId = messageId ?? svc.getMeetingCardMessageId(CHAT) ?? 700 + apiLog.length;
  await dispatchUpdate(telegram, callbackUpdate(CHAT, data, id, hostId));
}

async function completeWizard(telegram: any, svc: any, opts: { day?: string; start?: string; end?: string; pax?: number } = {}) {
  const day = opts.day ?? DAY;
  const start = opts.start ?? '11:00';
  const end = opts.end ?? '12:00';
  const pax = opts.pax ?? 2;
  await tap(telegram, svc, `mtgf:day:${day}`);
  await tap(telegram, svc, `mtgf:start:${day}|${start}`);
  await tap(telegram, svc, `mtgf:end:${day}|${end}`);
  await tap(telegram, svc, `mtgf:pax:${pax}`);
}

const keyboardOf = (log: typeof apiLog, method?: string) =>
  JSON.stringify(
    log
      .filter((l) => (method ? l.method === method : l.method === 'editMessageText' || l.method === 'sendMessage'))
      .map((l) => l.payload?.reply_markup ?? []),
  );

// ------------------------------------------------------------------ tests
async function main() {
  // 1. /meeting opens the wizard at DATE (bound user)
  {
    const { telegram, svc } = buildPrisma();
    apiLog.length = 0;
    await svc.handleMeetingCommand('/meeting', CHAT);
    check(lastText(apiLog).includes('အစည်းအဝေး တောင်းခံမှု'), 'bare /meeting opens the form card');
    check(lastText(apiLog).includes('New meeting request'), 'card carries English subtitle');
    const kb = keyboardOf(apiLog, 'sendMessage');
    check(kb.includes('mtgf:day:2026-12-10'), 'DATE step shows today button');
    check(kb.includes('mtgf:day:2026-12-11'), 'DATE step shows tomorrow button');
    check(kb.includes('mtgf:cancel'), 'DATE step has Cancel');
    check(!kb.includes('mtgf:submit'), 'Submit is hidden at DATE');
    check(!kb.includes('mtgf:quick'), 'legacy quick buttons are gone');
    check(svc.hasPending(CHAT), 'conversation is open');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 2. /meeting <title> prefills the title and starts at DATE
  {
    const { telegram, svc } = buildPrisma();
    apiLog.length = 0;
    await svc.handleMeetingCommand('/meeting Weekly progress review', CHAT);
    check(svc.getDraft(CHAT).title === 'Weekly progress review', '/meeting <title> prefills title');
    check(keyboardOf(apiLog).includes('mtgf:day:2026-12-10'), '/meeting <title> still starts at DATE');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 3. unlinked chat cannot open the form
  {
    const { svc } = buildPrisma();
    apiLog.length = 0;
    await svc.handleMeetingCommand('/meeting', 'unlinked-chat');
    check(sent('not linked').length === 1, 'unlinked chat rejected');
    check(!svc.hasPending('unlinked-chat'), 'no state for unlinked chat');
  }

  // 4. labelled answers accumulate; text input still advances the wizard; bare date/second bare date fill Start/End
  {
    const { svc } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    apiLog.length = 0;
    await svc.handleMeetingText('ခေါင်းစဉ်: Weekly sync\nစတင်ချိန်: 2026-12-12 09:00\nပြီးဆုံးချိန်: 2026-12-12 10:30\nတက်ရောက်သူ: 5', CHAT);
    const d = svc.getDraft(CHAT);
    check(d.title === 'Weekly sync', 'Burmese title key matched');
    check(d.start === '2026-12-12 09:00', 'Burmese start key matched');
    check(d.end === '2026-12-12 10:30', 'Burmese end key matched');
    check(d.attendees === 5, 'Burmese attendees key matched');
    check(d.date === '2026-12-12', 'text start also fills wizard date');
    check(keyboardOf(apiLog).includes('mtgf:submit'), 'text answers that complete all fields reach READY');
    await svc.handleMeetingText('External: Acme Ltd', CHAT);
    check(svc.getDraft(CHAT).external === 'Acme Ltd', 'external companies stored');
    await svc.handleMeetingText('/cancel', CHAT);

    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('12/12 09:00', CHAT);
    check(svc.getDraft(CHAT).start === '12/12 09:00', 'bare date fills Start');
    await svc.handleMeetingText('12/12 11:00', CHAT);
    check(svc.getDraft(CHAT).end === '12/12 11:00', 'second bare date fills End');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 5. bad date warns inline; the previous valid start is kept
  {
    const { svc } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Ops review\nStart: 2026-12-12 09:00', CHAT);
    apiLog.length = 0;
    await svc.handleMeetingText('Start: tomorrow morning', CHAT);
    check(lastText(apiLog).includes('နားမလည်ပါ'), 'bad date warns inline');
    check(svc.getDraft(CHAT).start === '2026-12-12 09:00', 'unparseable value does NOT clobber the earlier valid start');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 6. unknown key re-echoes the field list, never aborts
  {
    const { svc } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Keep me', CHAT);
    apiLog.length = 0;
    await svc.handleMeetingText('Random: junk', CHAT);
    check(sent('မသိပါသော အကွက်များ').length === 1, 'unknown key flagged');
    check(svc.getDraft(CHAT).title === 'Keep me', 'draft survives unknown key');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 7. Submit is blocked before READY, and missing required fields block Submit at READY
  {
    const { svc, telegram, created } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:submit', 'cb-mtg-sub-early');
    check(created.length === 0, 'submit blocked before READY');
    check(svc.hasPending(CHAT), 'pending stays open after early submit');

    await completeWizard(telegram, svc);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:submit', 'cb-mtg-sub-1');
    check(created.length === 0, 'submit blocked when Title missing');
    check(allText(apiLog).includes('ခေါင်းစဉ် (Title)'), 'missing Title reported');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 8. happy path: wizard → submit → rooms.create + workflow.submit as the BOUND user
  {
    const { svc, telegram, created, submitted } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Budget review', CHAT);
    await completeWizard(telegram, svc, { start: '11:00', end: '12:00', pax: 2 });
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:submit', 'cb-mtg-sub-2');
    check(created.length === 1, 'rooms.create called once');
    assert.deepStrictEqual(created[0].data.title, 'Budget review');
    check(created[0].actor.userId === 'u1', 'meeting created AS THE BOUND USER');
    check(created[0].data.attendees === 2, 'attendees from Attendees step');
    check(created[0].data.meetingType === 'INTERNAL', 'type defaults INTERNAL');
    const startMs = new Date(created[0].data.startTime).getTime();
    const endMs = new Date(created[0].data.endTime).getTime();
    check(endMs - startMs === 3600 * 1000, 'start/end from chosen slots');
    check(submitted.length === 1 && submitted[0].actor.userId === 'u1', 'workflow.submit called as the bound user');
    check(allText(apiLog).includes('MTG-202612-0001') && allText(apiLog).includes('Submitted'), 'success card carries doc number');
    check(!svc.hasPending(CHAT), 'conversation cleared after submit');
  }

  // 9. double-tap Submit creates exactly ONE meeting
  {
    const { svc, telegram, created, submitted } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Double tap', CHAT);
    await completeWizard(telegram, svc);
    const hostId = svc.getMeetingCardMessageId(CHAT);
    apiLog.length = 0;
    await dispatchUpdates(telegram, [
      callbackUpdate(CHAT, 'mtgf:submit', 'cb-dbl-1', hostId),
      callbackUpdate(CHAT, 'mtgf:submit', 'cb-dbl-2', hostId),
    ]);
    check(created.length === 1, 'double-tap Submit creates exactly ONE meeting');
    check(submitted.length === 1, 'and submits it exactly once');
  }

  // 10. stale-card tap is refused and leaves the live draft untouched
  {
    const { svc, telegram } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Live draft', CHAT);
    const liveCardId = svc.getMeetingCardMessageId(CHAT);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:day:2026-12-10', 'cb-stale', liveCardId - 1);
    check(svc.getDraft(CHAT).title === 'Live draft', 'stale tap leaves the live draft untouched');
    check(svc.getDraft(CHAT).date === undefined, 'stale tap does not select a date');
    check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /ဟောင်း/.test(String(l.payload?.text ?? ''))), 'stale tap answers with a use-the-newest-card hint');
    check(!apiLog.some((l) => l.method === 'editMessageText' || l.method === 'sendMessage'), 'stale tap does not repaint the live card');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 11. wizard stages Date → Start → End → Attendees → Ready, plus Undo step-back
  {
    const { svc, telegram } = buildPrisma();
    apiLog.length = 0;
    await svc.handleMeetingCommand('/meeting Weekly sync', CHAT);

    // DATE
    check(keyboardOf(apiLog).includes('mtgf:day:2026-12-10'), 'DATE: day buttons shown');
    check(!keyboardOf(apiLog).includes('mtgf:start:'), 'DATE: start buttons hidden');
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:day:2026-12-10');
    check(svc.getDraft(CHAT).date === '2026-12-10', 'DATE tap stores date');

    // START
    check(keyboardOf(apiLog).includes('mtgf:start:2026-12-10|11:00'), 'START: current 30-min slot shown');
    check(keyboardOf(apiLog).includes('mtgf:start:2026-12-10|17:00'), 'START: last slot 17:00 shown');
    check(!keyboardOf(apiLog).includes('mtgf:start:2026-12-10|10:30'), 'START: past slot hidden');
    check(!keyboardOf(apiLog).includes('mtgf:start:2026-12-10|17:30'), 'START: 17:30 is not a start slot');
    check(!keyboardOf(apiLog).includes('mtgf:day:'), 'START: date buttons hidden');
    check(keyboardOf(apiLog).includes('mtgf:undo') && keyboardOf(apiLog).includes('mtgf:cancel'), 'START: Undo and Cancel shown');
    check(lastText(apiLog).includes('စတင်ချိန်'), 'START: start prompt shown');
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:start:2026-12-10|11:00');
    check(svc.getDraft(CHAT).start === '2026-12-10 11:00', 'START tap stores start');

    // END
    check(keyboardOf(apiLog).includes('mtgf:end:2026-12-10|11:30'), 'END: first end slot is Start+30m');
    check(keyboardOf(apiLog).includes('mtgf:end:2026-12-10|17:30'), 'END: last end slot 17:30 shown');
    check(!keyboardOf(apiLog).includes('mtgf:end:2026-12-10|11:00'), 'END: start time is not an end slot');
    check(!keyboardOf(apiLog).includes('mtgf:start:'), 'END: start buttons hidden');
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:end:2026-12-10|12:00');
    check(svc.getDraft(CHAT).end === '2026-12-10 12:00', 'END tap stores end');

    // ATTENDEES
    check(keyboardOf(apiLog).includes('mtgf:pax:1') && keyboardOf(apiLog).includes('mtgf:pax:10'), 'ATTENDEES: 1–10 shown');
    check(!keyboardOf(apiLog).includes('mtgf:submit'), 'ATTENDEES: Submit hidden');
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:pax:2');
    check(svc.getDraft(CHAT).attendees === 2, 'ATTENDEES tap stores attendees');

    // READY card
    check(lastText(apiLog).includes('တက်ရောက်သူ: 2'), 'READY: summary carries attendees');
    check(lastText(apiLog).includes('Submit နှိပ်ပါ'), 'READY: prompt shown');
    check(keyboardOf(apiLog).includes('mtgf:submit'), 'READY: Submit shown');
    check(keyboardOf(apiLog).includes('mtgf:type') && keyboardOf(apiLog).includes('mtgf:it') && keyboardOf(apiLog).includes('mtgf:driver') && keyboardOf(apiLog).includes('mtgf:extra'), 'READY: optional toggles shown');
    check(keyboardOf(apiLog).includes('mtgf:undo') && keyboardOf(apiLog).includes('mtgf:cancel'), 'READY: Undo and Cancel shown');

    // Undo back through each stage
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:undo');
    check(svc.getDraft(CHAT).attendees === undefined && svc.getDraft(CHAT).end === '2026-12-10 12:00', 'UNDO from READY restores ATTENDEES');
    check(!keyboardOf(apiLog).includes('mtgf:submit') && keyboardOf(apiLog).includes('mtgf:pax:1'), 'UNDO READY: Submit hidden, attendee buttons shown');
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:undo');
    check(svc.getDraft(CHAT).end === undefined && svc.getDraft(CHAT).start === '2026-12-10 11:00', 'UNDO restores END');
    check(keyboardOf(apiLog).includes('mtgf:end:2026-12-10|14:00') || keyboardOf(apiLog).includes('mtgf:end:2026-12-10|11:30'), 'UNDO END: end buttons shown');
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:undo');
    check(svc.getDraft(CHAT).start === undefined && svc.getDraft(CHAT).date === '2026-12-10', 'UNDO restores START');
    check(keyboardOf(apiLog).includes('mtgf:start:2026-12-10|11:00'), 'UNDO START: start buttons shown');
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:undo');
    check(svc.getDraft(CHAT).date === undefined, 'UNDO restores DATE');
    check(keyboardOf(apiLog).includes('mtgf:day:2026-12-10') && !keyboardOf(apiLog).includes('mtgf:undo'), 'UNDO DATE: day buttons shown, Undo hidden');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 12. /cancel text and the Cancel button both clear
  {
    const { svc, telegram } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('/cancel', CHAT);
    check(!svc.hasPending(CHAT), '/cancel clears the conversation');

    await svc.handleMeetingCommand('/meeting', CHAT);
    await tap(telegram, svc, 'mtgf:cancel');
    check(!svc.hasPending(CHAT), 'the Cancel button clears the conversation');
    check(lastText(apiLog).includes('cancelled'), 'the Cancel button confirms the cancellation');
  }

  // 13. TTL is 30 minutes: alive at 29 min, expired after 30 min
  {
    const { svc } = buildPrisma();
    const base = Date.now();
    await svc.handleMeetingCommand('/meeting', CHAT);
    clock.setClock(base + 29 * 60 * 1000);
    await svc.handleMeetingText('Title: still alive', CHAT);
    check(svc.hasPending(CHAT) && svc.getDraft(CHAT).title === 'still alive', 'conversation alive at 29 minutes');
    clock.setClock(base + 29 * 60 * 1000 + 31 * 60 * 1000);
    apiLog.length = 0;
    await svc.handleMeetingText('Title: late answer', CHAT);
    clock.setClock(base);
    check(allText(apiLog).includes('expired'), 'expired conversation reports TTL');
    check(!svc.hasPending(CHAT), 'expired state cleared');
  }

  // 14. REAL poll routing: /meeting text opens the wizard; text answers reach READY; submit works
  {
    const { telegram, svc, created } = buildPrisma();
    apiLog.length = 0;
    await dispatchUpdate(telegram, messageUpdate(CHAT, '/meeting', { message_id: 100 }));
    check(svc.hasPending(CHAT), 'poll routing: /meeting opens the form');
    await dispatchUpdate(telegram, messageUpdate(CHAT, 'Title: Routed meeting', { message_id: 100 }));
    check(svc.getDraft(CHAT).title === 'Routed meeting', 'poll routing: answer lands in the draft');
    await dispatchUpdate(telegram, messageUpdate(CHAT, 'Start: 2026-12-12 09:00', { message_id: 100 }));
    check(svc.getDraft(CHAT).start === '2026-12-12 09:00', 'poll routing: start lands in the draft');
    await dispatchUpdate(telegram, messageUpdate(CHAT, '12/12 10:00', { message_id: 100 }));
    check(svc.getDraft(CHAT).end === '12/12 10:00', 'poll routing: end lands in the draft');
    await dispatchUpdate(telegram, messageUpdate(CHAT, '5', { message_id: 100 }));
    check(svc.getDraft(CHAT).attendees === 5, 'poll routing: attendees lands in the draft');
    check(keyboardOf(apiLog).includes('mtgf:submit'), 'poll routing: text answer reaches READY');
    const liveCardId = svc.getMeetingCardMessageId(CHAT);
    await dispatchUpdate(telegram, callbackUpdate(CHAT, 'mtgf:submit', 'cb-routed', liveCardId));
    check(created.length === 1, 'poll routing: mtgf:submit created the meeting');
    check(created[0]?.actor.userId === 'u1', 'poll routing: created AS THE BOUND USER');
    check(created[0]?.data.attendees === 5, 'poll routing: attendees from text');
  }

  // 15. workflow pre-flight: no active MEETING_ROOM_REQUEST / GENERIC workflow → no document created
  {
    const { prisma, svc, telegram, created } = buildPrisma();
    prisma.approvalWorkflow.findFirst = async () => null;
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: No workflow', CHAT);
    await completeWizard(telegram, svc);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:submit', 'cb-nowf');
    check(created.length === 0, 'no workflow → no document created (no stray DRAFT)');
    check(allText(apiLog).includes('not configured'), 'no workflow → clear error on the card');
    check(svc.hasPending(CHAT), 'conversation stays open after the workflow error');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 16. Today is hidden on the DATE step when no start slot remains today
  {
    const { svc, telegram } = buildPrisma();
    clock.useFixedClock('2026-12-10T17:30:00+06:30');
    apiLog.length = 0;
    await svc.handleMeetingCommand('/meeting', CHAT);
    const kb = keyboardOf(apiLog);
    check(!kb.includes('mtgf:day:2026-12-10'), 'today hidden when no slots remain');
    check(kb.includes('mtgf:day:2026-12-11'), 'tomorrow still offered');
    await svc.handleMeetingText('/cancel', CHAT);
    clock.useFixedClock(FIXED_NOW);
  }

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

main();
