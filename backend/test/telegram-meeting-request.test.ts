/**
 * Telegram /meeting conversational request flow — mirror of telegram-car-request.test.ts.
 *
 * Drives the REAL TelegramMeetingActionsService + REAL TelegramService poll
 * routing (handleUpdate: mtgf:* callbacks, the /meeting form block, and the
 * /meeting slash command), with a mock Prisma and a spy telegram.call().
 * Submit goes through a stub rooms.create + workflow.submit that record
 * their arguments, so a wrong actor or field mapping fails here.
 * No DB, no HTTP.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-meeting-request.test.ts
 */
const assert = require('assert');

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
  telegram.call = async (method: string, payload?: any) => {
    apiLog.push({ method, payload });
    return method === 'sendMessage' ? { message_id: 700 + apiLog.length } : null;
  };
  telegram.editMessage = async (chatId: string, messageId: number, text: string, keyboard?: any) => {
    apiLog.push({ method: 'editMessageText', payload: { chat_id: chatId, message_id: messageId, text, reply_markup: keyboard } });
    return { message_id: messageId };
  };
  return { prisma, telegram, svc, created, submitted };
}

const sent = (contains: string) =>
  apiLog.filter((l) => l.method === 'sendMessage' && String(l.payload?.text ?? '').includes(contains));
const allText = () =>
  apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').map((l) => String(l.payload?.text ?? '')).join('\n');
const lastText = () => {
  const m = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
  return m.length ? String(m[m.length - 1].payload?.text ?? '') : '';
};

async function tap(telegram: any, svc: any, data: string, callbackId: string, messageId?: number) {
  const hostId = messageId ?? svc.meetingCardMessages?.get(CHAT) ?? 700 + apiLog.length;
  telegram.callbackMessages?.set(`${CHAT}:${callbackId}`, hostId);
  await svc.handleCallback(data, CHAT, callbackId, hostId);
}

const upd = (text: string) => ({ update_id: 1, message: { message_id: 100, chat: { id: Number(CHAT) }, text } });
const cbUpd = (data: string, callbackId: string, messageId: number) => ({
  update_id: 2,
  callback_query: {
    id: callbackId,
    data,
    from: { id: Number(CHAT) },
    message: { chat: { id: Number(CHAT) }, message_id: messageId },
  },
});

// ------------------------------------------------------------------ tests
async function main() {
  // 1. /meeting opens the form card (bound user)
  {
    const { telegram, svc } = buildPrisma();
    apiLog.length = 0;
    await svc.handleMeetingCommand('/meeting', CHAT);
    check(lastText().includes('အစည်းအဝေး တောင်းခံမှု'), 'bare /meeting opens the form card');
    check(lastText().includes('New meeting request'), 'card carries English subtitle');
    check(JSON.stringify(apiLog.map((l) => l.payload?.reply_markup ?? [])).includes('mtgf:submit'), 'card keyboard has Submit');
    check(svc.pendingMeetings.has(CHAT), 'conversation is open');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 2. /meeting <title> prefills the title
  {
    const { svc } = buildPrisma();
    await svc.handleMeetingCommand('/meeting Weekly progress review', CHAT);
    check((svc.pendingMeetings.get(CHAT) as any).draft.title === 'Weekly progress review', '/meeting <title> prefills title');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 3. unlinked chat cannot open the form
  {
    const { svc } = buildPrisma();
    apiLog.length = 0;
    await svc.handleMeetingCommand('/meeting', 'unlinked-chat');
    check(sent('not linked').length === 1, 'unlinked chat rejected');
    check(!svc.pendingMeetings.has('unlinked-chat'), 'no state for unlinked chat');
  }

  // 4. labelled answers (Burmese + English keys) accumulate; bare date/second bare date fill Start/End
  {
    const { svc } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    apiLog.length = 0;
    await svc.handleMeetingText('ခေါင်းစဉ်: Weekly sync\nစတင်ချိန်: 2026-12-12 09:00\nတက်ရောက်သူ: 5', CHAT);
    const d = (svc.pendingMeetings.get(CHAT) as any).draft;
    check(d.title === 'Weekly sync', 'Burmese title key matched');
    check(d.start === '2026-12-12 09:00', 'Burmese start key matched');
    check(d.attendees === 5, 'Burmese attendees key matched');
    await svc.handleMeetingText('ပြီးဆုံးချိန်: 2026-12-12 10:30', CHAT);
    check((svc.pendingMeetings.get(CHAT) as any).draft.end === '2026-12-12 10:30', 'Burmese end key matched');
    await svc.handleMeetingText('External: Acme Ltd', CHAT);
    check((svc.pendingMeetings.get(CHAT) as any).draft.external === 'Acme Ltd', 'external companies stored');
    await svc.handleMeetingText('/cancel', CHAT);

    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('12/12 09:00', CHAT);
    check((svc.pendingMeetings.get(CHAT) as any).draft.start === '12/12 09:00', 'bare date fills Start');
    await svc.handleMeetingText('12/12 11:00', CHAT);
    check((svc.pendingMeetings.get(CHAT) as any).draft.end === '12/12 11:00', 'second bare date fills End');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 5. bad date warns inline; the previous valid start is kept
  {
    const { svc } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Ops review\nStart: 2026-12-12 09:00', CHAT);
    apiLog.length = 0;
    await svc.handleMeetingText('Start: tomorrow morning', CHAT);
    check(lastText().includes('နားမလည်ပါ'), 'bad date warns inline');
    check((svc.pendingMeetings.get(CHAT) as any).draft.start === '2026-12-12 09:00', 'unparseable value does NOT clobber the earlier valid start');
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
    check((svc.pendingMeetings.get(CHAT) as any).draft.title === 'Keep me', 'draft survives unknown key');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 7. missing required fields block Submit with the card re-shown
  {
    const { svc, telegram, created } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Only title', CHAT);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:submit', 'cb-mtg-sub-1');
    check(created.length === 0, 'submit blocked when Start missing');
    check(allText().includes('စတင်ချိန် (Start)'), 'missing Start reported');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 8. happy path: submit → rooms.create + workflow.submit as the BOUND user, End defaults +1h
  {
    const { svc, telegram, created, submitted } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Budget review\nStart: 2026-12-12 09:00', CHAT);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:submit', 'cb-mtg-sub-2');
    check(created.length === 1, 'rooms.create called once');
    assert.deepStrictEqual(created[0].data.title, 'Budget review');
    check(created[0].actor.userId === 'u1', 'meeting created AS THE BOUND USER');
    check(created[0].data.attendees === 1, 'attendees default 1');
    check(created[0].data.meetingType === 'INTERNAL', 'type defaults INTERNAL');
    const startMs = new Date(created[0].data.startTime).getTime();
    const endMs = new Date(created[0].data.endTime).getTime();
    check(endMs - startMs === 3600 * 1000, 'End defaults to Start +1h (web rule)');
    check(submitted.length === 1 && submitted[0].actor.userId === 'u1', 'workflow.submit called as the bound user');
    check(allText().includes('MTG-202612-0001') && allText().includes('Submitted'), 'success card carries doc number');
    check(!svc.pendingMeetings.has(CHAT), 'conversation cleared after submit');
  }

  // 9. double-tap Submit creates exactly ONE meeting
  {
    const { svc, telegram, created, submitted } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Double tap\nStart: 2026-12-12 09:00', CHAT);
    apiLog.length = 0;
    const realCreate = telegram;
    void realCreate;
    const hostId = svc.meetingCardMessages.get(CHAT);
    telegram.callbackMessages?.set(`${CHAT}:cb-dbl-1`, hostId);
    telegram.callbackMessages?.set(`${CHAT}:cb-dbl-2`, hostId);
    const t1 = svc.handleCallback('mtgf:submit', CHAT, 'cb-dbl-1', hostId);
    const t2 = svc.handleCallback('mtgf:submit', CHAT, 'cb-dbl-2', hostId);
    await Promise.all([t1, t2]);
    check(created.length === 1, 'double-tap Submit creates exactly ONE meeting');
    check(submitted.length === 1, 'and submits it exactly once');
  }

  // 10. stale-card tap is refused and leaves the live draft untouched
  {
    const { svc, telegram } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: Live draft', CHAT);
    const liveCardId = svc.meetingCardMessages.get(CHAT);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:quick:today|09:00', 'cb-stale', liveCardId - 1);
    check((svc.pendingMeetings.get(CHAT) as any).draft.title === 'Live draft', 'stale tap leaves the live draft untouched');
    check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /ဟောင်း/.test(String(l.payload?.text ?? ''))), 'stale tap answers with a use-the-newest-card hint');
    check(!apiLog.some((l) => l.method === 'editMessageText' || l.method === 'sendMessage'), 'stale tap does not repaint the live card');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 11. quick-time + duration + toggles update the draft
  {
    const { svc, telegram } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await tap(telegram, svc, 'mtgf:quick:today|09:00', 'cb-q1');
    const d1 = (svc.pendingMeetings.get(CHAT) as any).draft;
    check(typeof d1.start === 'string' && String(d1.start).endsWith('09:00'), 'quick time fills Start');
    await tap(telegram, svc, 'mtgf:dur:120', 'cb-dur1');
    const d2 = (svc.pendingMeetings.get(CHAT) as any).draft;
    check(typeof d2.end === 'string' && d2.end !== d2.start, 'duration +2h fills End');
    await tap(telegram, svc, 'mtgf:it', 'cb-it1');
    check((svc.pendingMeetings.get(CHAT) as any).draft.it === 1, 'IT toggle on');
    await tap(telegram, svc, 'mtgf:driver', 'cb-dr1');
    check((svc.pendingMeetings.get(CHAT) as any).draft.driver === 1, 'driver toggle on');
    await tap(telegram, svc, 'mtgf:type', 'cb-ty1');
    check((svc.pendingMeetings.get(CHAT) as any).draft.type === 'EXTERNAL', 'type toggle flips to EXTERNAL');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  // 12. /cancel text and the Cancel button both clear; a second Cancel tap sends nothing new
  {
    const { svc, telegram } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('/cancel', CHAT);
    check(!svc.pendingMeetings.has(CHAT), '/cancel clears the conversation');

    await svc.handleMeetingCommand('/meeting', CHAT);
    await tap(telegram, svc, 'mtgf:cancel', 'cb-cancel-1');
    check(!svc.pendingMeetings.has(CHAT), 'the Cancel button clears the conversation');
    check(lastText().includes('cancelled'), 'the Cancel button confirms the cancellation');
  }

  // 13. TTL expiry
  {
    const { svc } = buildPrisma();
    await svc.handleMeetingCommand('/meeting', CHAT);
    (svc.pendingMeetings.get(CHAT) as any).at = Date.now() - 16 * 60 * 1000;
    apiLog.length = 0;
    await svc.handleMeetingText('Title: late answer', CHAT);
    check(allText().includes('expired'), 'expired conversation reports TTL');
    check(!svc.pendingMeetings.has(CHAT), 'expired state cleared');
  }

  // 14. REAL poll routing: /meeting text opens the form; answers flow into it
  {
    const { telegram, svc, created } = buildPrisma();
    apiLog.length = 0;
    await telegram.handleUpdate(upd('/meeting'));
    check(svc.pendingMeetings.has(CHAT), 'poll routing: /meeting opens the form');
    await telegram.handleUpdate(upd('Title: Routed meeting'));
    check((svc.pendingMeetings.get(CHAT) as any)?.draft?.title === 'Routed meeting', 'poll routing: answer lands in the draft');
    await telegram.handleUpdate(upd('Start: 2026-12-12 09:00'));
    check((svc.pendingMeetings.get(CHAT) as any)?.draft?.start === '2026-12-12 09:00', 'poll routing: start lands in the draft');
    const liveCardId = svc.meetingCardMessages.get(CHAT);
    await telegram.handleUpdate(cbUpd('mtgf:submit', 'cb-routed', liveCardId));
    check(created.length === 1, 'poll routing: mtgf:submit created the meeting');
    check(created[0]?.actor.userId === 'u1', 'poll routing: created AS THE BOUND USER');
  }

  // 15. workflow pre-flight: no active MEETING_ROOM_REQUEST / GENERIC workflow → no document created
  {
    const { prisma, svc, telegram, created } = buildPrisma();
    prisma.approvalWorkflow.findFirst = async () => null;
    await svc.handleMeetingCommand('/meeting', CHAT);
    await svc.handleMeetingText('Title: No workflow\nStart: 2026-12-12 09:00', CHAT);
    apiLog.length = 0;
    await tap(telegram, svc, 'mtgf:submit', 'cb-nowf');
    check(created.length === 0, 'no workflow → no document created (no stray DRAFT)');
    check(allText().includes('not configured'), 'no workflow → clear error on the card');
    check(svc.pendingMeetings.has(CHAT), 'conversation stays open after the workflow error');
    await svc.handleMeetingText('/cancel', CHAT);
  }

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

main();
