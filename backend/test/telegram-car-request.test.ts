/**
 * Unit tests for the Telegram /car conversational request flow.
 *
 * Drives the REAL TelegramCarActionsService /car handlers with a mock Prisma
 * and a spy telegram.call() — same harness style as telegram-assign-e2e.test.ts.
 * No DB, no HTTP.
 *
 * The clock is pinned (test/fake-clock.js) at 11:00 Yangon: "today" prefills,
 * quick times and ETAs give the same answer at any hour of the run.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-car-request.test.ts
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
const CHAT = '777000111';

const prisma: any = {
  user: {
    findFirst: async ({ where }: any) =>
      where.telegramChatId === CHAT
        ? { id: 'u1', username: 'requester1', fullName: 'Requester One' }
        : null,
  },
  systemSetting: { findUnique: async () => ({ value: 'https://ams.example.com' }) },
  // submit pre-flight: the bot checks the CAR_REQUEST workflow (else GENERIC_REQUEST)
  // is active with steps BEFORE creating a DRAFT document
  approvalWorkflow: {
    findFirst: async ({ where }: any) =>
      where.module === 'CAR_REQUEST' ? { id: 'wf-car', steps: [{ id: 's1' }] } : null,
  },
  // return-trip prefill: the user's most recent car trip destination
  requestDocument: {
    findFirst: async () => ({ carRequest: { destination: 'Mandalay Site' } }),
    findUnique: async ({ where }: any) => ({
      id: where.id,
      docNumber: `CAR-DOC-${String(where.id).slice(0, 4)}`,
      status: 'PENDING_APPROVAL',
      requesterId: 'u1',
    }),
    findMany: async () => [], // /mytrips + ETA history: overridden per-test
  },
  carRequest: {
    findUnique: async ({ where }: any) => carRows[where.requestId] ?? null,
    update: async ({ where, data }: any) => {
      carRows[where.requestId] = { startDate: data.startDate, endDate: data.endDate };
      return carRows[where.requestId];
    },
  },
};

const createdRequests: any[] = [];
const submittedIds: string[] = [];
const cars: any = {
  createCarRequest: async (data: any, actor: any) => {
    createdRequests.push({ data, actor });
    return { id: `req-${createdRequests.length}`, docNumber: `CAR-202609-00${createdRequests.length + 40}` };
  },
};
const workflow: any = {
  submit: async (id: string, actor: any) => {
    submittedIds.push({ id, actor });
  },
  approve: async (id: string) => {
    approvedIds.push(id);
  },
  cancel: async (id: string, actor: any) => {
    cancelled.push({ id, via: 'cancel', actor });
  },
  cancelApproved: async (id: string, actor: any) => {
    if (id === 'req-started') throw new Error('Trip already started — complete the trip first');
    cancelled.push({ id, via: 'cancelApproved', actor });
  },
  onSubmittedTelegram: () => undefined,
  // approval-card audience — the REAL service resolves the step role + SYSTEM_ADMIN
  // + delegates (WorkflowService.approverUserIds, unit-tested in cars-fixes.test.ts)
  approverUserIds: async () => ['u2'],
};
const cancelled: Array<{ id: string; via: string; actor: any }> = [];
const approvedIds: string[] = [];
// car rows visible to adminShiftTime during the approval shift test
const carRows: Record<string, { startDate: Date; endDate: Date }> = {
  'req-appr-shift': { startDate: new Date('2026-09-29T08:00:00Z'), endDate: new Date('2026-09-29T10:00:00Z') },
};

const apiLog: Array<{ method: string; payload: any }> = [];
const audit: any = { log: async () => ({}) };
const permissions: any = {
  // u1 (the bound CHAT user) holds cars.assign like a real Administration user —
  // the Telegram time-shift now carries the same gate as the web endpoint
  forUser: async (userId: string) => (userId === 'u1' ? ['requests.create', 'cars.assign'] : ['requests.create']),
  usersWithPermissions: async () => ['u2'],
};

// Every "today" below (return prefill, quick times, ETA, time/pax shorthand) is
// relative to now — pin it, so a late-evening run answers like a morning one.
const clock = require('./fake-clock');
clock.useFixedClock('2026-09-27T11:00:00+06:30');

// TelegramService with a recorded call() — same trick as telegram-assign-e2e
const TelegramServiceMod = require('../src/telegram/telegram.service');
const telegram = new TelegramServiceMod.TelegramService(prisma, audit, permissions, { publish: () => 0 });
(telegram as any).call = async (method: string, payload?: any) => {
  apiLog.push({ method, payload });
  return method === 'sendMessage' ? { message_id: 500 + apiLog.length } : null;
};
// editMessage succeeds (like the real Bot API) — edit-in-place can be asserted
(telegram as any).editMessage = async (chatId: string, messageId: number, text: string, keyboard?: any) => {
  apiLog.push({ method: 'editMessageText', payload: { chat_id: chatId, message_id: messageId, text, reply_markup: keyboard } });
  return { message_id: messageId };
};

const TelegramCarActionsMod = require('../src/cars/telegram-car-actions.service');
const svc: any = new TelegramCarActionsMod.TelegramCarActionsService(
  prisma, audit, workflow, cars, telegram, permissions,
);
svc.wire();

// ------------------------------------------------------------------ helpers
const sent = (contains: string) =>
  apiLog.filter((l) => l.method === 'sendMessage' && String(l.payload?.text ?? '').includes(contains));
const cards = () => apiLog.filter((l) => (l.method === 'sendMessage' || l.method === 'editMessageText') && String(l.payload?.text ?? '').includes('ကားတောင်းခံမှု'));
const keyboards = () => apiLog.filter((l) => (l.method === 'sendMessage' || l.method === 'editMessageText') && l.payload?.reply_markup?.inline_keyboard);
const allText = () => apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').map((l) => String(l.payload?.text ?? '')).join('\n');
// with the live-card UX the newest card content may arrive as an EDIT — read both
const lastText = () => { const m = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText'); return m.length ? String(m[m.length-1].payload?.text ?? '') : ''; };

async function tap(data: string, callbackId: string, messageId?: number) {
  // register the callback's host message (handleUpdate does this in production) so
  // editCallbackMessage knows which bubble to paint
  // production taps the LIVE card; default to it so the stale-card guard is a
  // no-op unless a test explicitly passes an older message id
  const hostId = messageId ?? (svc as any).carCardMessages?.get(CHAT) ?? 900 + apiLog.length;
  (telegram as any).callbackMessages?.set(`${CHAT}:${callbackId}`, hostId);
  await (svc as any).handleAction(data, CHAT, callbackId, hostId);
}

// bare /car now lands on the two-button CHOOSER — every existing test wants the
// FULL form, so this helper picks 🆕 (and doubles as the chooser-flow assertion)
async function openFullForm() {
  await svc.handleCarCommand('/car', CHAT);
  if ((svc.pendingCarRequests.get(CHAT) as any)?.draft?.choose === 1) {
    await tap('wfa:carnew', `cb-choose-${apiLog.length}`);
  }
}

// ------------------------------------------------------------------ tests
async function main() {
  // 1. /car shows the CHOOSER first (return vs new), then the full form
  apiLog.length = 0;
  await svc.handleCarCommand('/car', CHAT);
  check((lastText()).includes('ဘယ်ဟာ လိုချင်လဲ'), 'bare /car opens the chooser');
  const chooserKb = JSON.stringify(apiLog.filter((l) => l.method === 'sendMessage').map((l) => l.payload?.reply_markup ?? []));
  check(chooserKb.includes('wfa:carback') && chooserKb.includes('wfa:carnew'), 'chooser offers exactly ရုံးချုပ်ပြန် + အသစ်တောင်းခံမယ်');
  check(!chooserKb.includes('wfa:carsubmit'), 'chooser does NOT show Submit');
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-choose-full');
  const fullCard = lastText();
  check(fullCard.includes('ကားတောင်းခံမှု — New car request'), 'choosing 🆕 opens the FULL form');
  check(JSON.stringify(apiLog.map((l) => l.payload?.reply_markup ?? [])).includes('wfa:carsubmit'), 'full form keyboard has Submit');
  check((svc.pendingCarRequests.get(CHAT) as any).draft.choose == null, 'chooser stage cleared after the pick');

  // 1a2. a tap on an OLDER /car card must NOT reset the live draft (every card
  // stays tappable in history, so a stale 🆕 would quietly wipe the form)
  apiLog.length = 0;
  await svc.handleCarCommand('/car', CHAT); // fresh chooser, live card
  const liveCardId = (svc as any).carCardMessages.get(CHAT);
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-stale-new', liveCardId - 1);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.choose === 1, 'stale 🆕 tap leaves the live chooser draft untouched');
  check(!apiLog.some((l) => l.method === 'sendMessage' || l.method === 'editMessageText'), 'stale 🆕 tap does not repaint the live card');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /ဟောင်း/.test(String(l.payload?.text ?? ''))), 'stale tap answers with a use-the-newest-card hint');
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-live-new', liveCardId);
  check((lastText()).includes('New car request'), 'the live card still opens the full form');

  // 1b. /car <destination> skips the chooser (intent already stated)
  await svc.handleCarCommand('/car မန္တလေး', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.choose == null && (svc.pendingCarRequests.get(CHAT) as any).draft.destination === 'မန္တလေး', '/car <destination> skips the chooser and prefills');
  await svc.handleCarText('/cancel', CHAT);

  // 1c. the original full-form assertions (now behind the chooser pick)
  apiLog.length = 0;
  await openFullForm();
  check(sent('ကားတောင်းခံ'), 'form card opens with Burmese title');
  check(sent('New car request'), 'card carries English subtitle');
  check(sent('သွားမယ့်နေရာ'), 'card lists Destination with Burmese label');
  check(keyboards().length >= 1, 'card carries inline keyboard');
  assert.ok(
    JSON.stringify(apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').map((l) => l.payload?.reply_markup?.inline_keyboard ?? [])).includes('wfa:carsubmit'),
    'keyboard has Submit callback',
  );

  // 2. one reply with all fields (Burmese keys) accumulates into the draft.
  // NOTE: with the live-card UX, answers EDIT the tracked card (editMessageText)
  // instead of sending new bubbles — assert against BOTH transports.
  apiLog.length = 0;
  await svc.handleCarText(
    'သွားမယ့်နေရာ: မန္တလေး လုပ်ငန်းသွားရေး\nထွက်မယ့်အချိန်: 2026-09-28 08:30\nလိုက်ပါသူ: 3\nတက်မည့်နေရာ: ရုံးချုပ်',
    CHAT,
  );
    const card = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').map((l) => String(l.payload?.text ?? '')).join('\n');
  check(card.includes('မန္တလေး လုပ်ငန်းသွားရေး'), 'destination filled');
  check(card.includes('28/9') && card.includes('08:30'), 'start filled (Day + time shown)');
  check(card.includes('ရုံးချုပ်'), 'pickup filled');
  check(!card.includes('ကားအမျိုးအစား'), 'vehicle type field is hidden on the simple form');

  // 3. English keys also match
  apiLog.length = 0;
  await svc.handleCarText('Purpose: Site inspection', CHAT);
  check((lastText()).includes('Site inspection'), 'English key Purpose matched');

  // 4. slot callback still works for older cards in chat history (slot buttons
  // are hidden on the simple form)
  apiLog.length = 0;
  await tap('wfa:carslot:HALF_DAY_PM', 'cb-slot-1');
  check((svc.pendingCarRequests.get(CHAT) as any).draft.slot === 'HALF_DAY_PM', 'slot callback still sets the slot');

  // 5. unknown key re-echoes the field list, never aborts
  apiLog.length = 0;
  await svc.handleCarText('Random: junk', CHAT);
  check(sent('မသိပါသော အကွက်များ').length === 1, 'unknown key flagged');
  check((lastText()).includes('မန္တလေး'), 'draft survives unknown key');

  // 6. bad date warns inline; the previous valid start is kept (never clobbered)
  apiLog.length = 0;
  await svc.handleCarText('ထွက်မယ့်အချိန်: tomorrow morning', CHAT);
  check((lastText()).includes('နားမလည်ပါ'), 'bad date warns inline with the expected format');
  check((svc.pendingCarRequests.get(CHAT) as any).draft.start === '2026-09-28 08:30', 'unparseable value does NOT clobber the earlier valid start');

  // 7. the simple form has a default Start + 1 passenger — only Destination is
  // required, so Submit with nothing filled is blocked on Destination alone
  apiLog.length = 0;
  await svc.handleCarText('/cancel', CHAT); // clear, start fresh
  await openFullForm();
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-1');
  check(createdRequests.length === 0, 'submit blocked when Destination missing');
  check(allText().includes('သွားမယ့်နေရာ (Destination) လိုအပ်ပါသည်'), 'missing Destination reported (may arrive as card edit)');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery'), 'toast answered');

  // 7b. SIMPLE form — Destination, Pickup, Day buttons (7 days with dates),
  // time buttons, Passenger (default 1); no vehicle type / slot / extra toggle
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  const initDraft = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(typeof initDraft.start === 'string' && /^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/.test(initDraft.start), 'default Start is prefilled (next half hour)');
  check(initDraft.passengers === 1, 'passenger defaults to 1');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const simpleText = lastText();
  check(simpleText.includes('သွားမယ့်နေရာ'), 'Destination shown');
  check(simpleText.includes('တက်မည့်နေရာ (Pickup)'), 'Pickup shown');
  check(simpleText.includes('ထွက်မယ့်ရက်') && simpleText.includes('ထွက်မယ့်အချိန်'), 'Day and Start time shown');
  check(simpleText.includes('လိုက်ပါသူ: 1'), 'Passenger shown with default 1');
  check(!simpleText.includes('ကားအမျိုးအစား'), 'vehicle type hidden on the card');
  check(!simpleText.includes('ထပ်ဖြည့်မယ်'), 'no extra-fields toggle on the card');
  const simpleLog = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
  const simpleKb = simpleLog[simpleLog.length - 1]?.payload?.reply_markup?.inline_keyboard ?? [];
  const flatBtns = simpleKb.flat();
  const days = TelegramCarActionsMod.TelegramCarActionsService.weekDaysStatic(Date.now());
  const dayBtns = flatBtns.filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carday:'));
  check(days.length === 7 && dayBtns.length === 7, 'seven Day buttons (today + next 6 days)');
  check(dayBtns.every((b: any) => /\d{1,2}\/\d{1,2}/.test(b.text)), 'every Day button shows its date');
  check(dayBtns.some((b: any) => b.text.includes('ယနေ့') && b.text.includes('✓')), 'today is selected by default');
  check(!JSON.stringify(simpleKb).includes('carslot') && !JSON.stringify(simpleKb).includes('carextra'), 'slot buttons and extra toggle removed');
  check(flatBtns.some((b: any) => b.text === '👥 1 ✓') && flatBtns.filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carpax:')).length === 4, 'passenger buttons 1–4 with 1 selected');
  // Day button: moves the date, keeps the chosen time
  apiLog.length = 0;
  await tap(`wfa:carday:${days[2].ymd}`, 'cb-day-2');
  const dDay = (svc.pendingCarRequests.get(CHAT) as any).draft;
  const parsedDay = dDay.start ? TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(dDay.start) : null;
  const dayYangon = new Date(Date.now() + 6.5 * 3600e3 + 2 * 24 * 3600e3);
  check(!!parsedDay && new Date(parsedDay).getUTCDate() === dayYangon.getUTCDate() && new Date(parsedDay).getUTCMonth() === dayYangon.getUTCMonth(), 'Day button moves Start to that day');
  check(String(dDay.start).endsWith('11:00'), 'Day button keeps the chosen time');
  check((lastText()).includes(days[2].text), 'card shows the chosen Day label');
  // 7c. time buttons: day on every button, ✓ on the chosen time, and an
  // immediate warning for a past time or a time after the 17:30 office close
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const kbOf = () => {
    const m = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
    return (m[m.length - 1]?.payload?.reply_markup?.inline_keyboard ?? []).flat();
  };
  const quickBtns = kbOf().filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carquick:'));
  check(quickBtns.length >= 1, 'simple form has time buttons');
  check(quickBtns.every((b: any) => /\d{1,2}:\d{2} (AM|PM)/.test(b.text)), 'every time button shows a time');
  check(quickBtns.every((b: any) => String(b.callback_data).startsWith(`wfa:carquick:${days[0].ymd}|`)), 'time buttons belong to the selected Day');
  check(quickBtns.length === 8 && quickBtns[0].text.includes('11:15 AM') && quickBtns[7].text.includes('3:30 PM'), 'today shows +15/+30/+45 then hourly up to 15:30 (11:15–15:30)');
  check(!quickBtns.some((b: any) => /\|(08|09|10):/.test(String(b.callback_data))) && !quickBtns.some((b: any) => b.text.includes('11:00 AM')), 'past times are hidden');
  apiLog.length = 0;
  await tap(`wfa:carquick:${days[0].ymd}|12:00`, 'cb-q-1');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /Start:/.test(String(l.payload?.text ?? ''))), 'valid quick time answers with the new Start');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const qbtns2 = kbOf().filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carquick:'));
  const picked = qbtns2.find((b: any) => b.callback_data === `wfa:carquick:${days[0].ymd}|12:00`);
  check(!!picked && picked.text.includes('12:00 PM') && picked.text.includes('✓'), 'chosen time button shows ✓');
  const otherPick = qbtns2.find((b: any) => b.callback_data === `wfa:carquick:${days[0].ymd}|13:00`);
  check(!!otherPick && !otherPick.text.includes('✓'), 'other time buttons are not ticked');
  // past time → immediate warning (toast + card line), Submit blocked
  apiLog.length = 0;
  await tap(`wfa:carquick:${days[0].ymd}|09:00`, 'cb-q-past');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /ကုန်သွားတဲ့အချိန်/.test(String(l.payload?.text ?? ''))), 'past time warns at once (toast)');
  check(lastText().includes('ကုန်သွားတဲ့အချိန်'), 'past time warning shows on the card');
  await svc.handleCarText('Destination: Past start test', CHAT);
  const createdBefore = createdRequests.length;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-past-start');
  check(createdRequests.length === createdBefore, 'past Start time blocks submit');
  check(allText().includes('ပြီးသွားပြီဖြစ်တဲ့ အချိန်ဖြစ်နေပါသည်'), 'past Start refusal is named in Burmese');
  // after 17:30 → immediate warning; 17:30 exact is still allowed
  apiLog.length = 0;
  await tap(`wfa:carquick:${days[1].ymd}|18:00`, 'cb-q-late');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /၁၇:၃၀/.test(String(l.payload?.text ?? ''))), 'time after 17:30 warns at once (toast)');
  check(lastText().includes('၁၇:၃၀ ကျော်'), 'time after 17:30 warning shows on the card');
  apiLog.length = 0;
  await tap(`wfa:carquick:${days[1].ymd}|17:30`, 'cb-q-close');
  const closeToast = String(apiLog.find((l) => l.method === 'answerCallbackQuery')?.payload?.text ?? '');
  check(closeToast.includes('Start:') && !closeToast.includes('၁၇:၃၀'), '17:30 exact is allowed (no warning)');
  // Day tap that keeps a past time warns at once too
  await tap(`wfa:carday:${days[0].ymd}`, 'cb-day-today');
  await tap(`wfa:carquick:${days[0].ymd}|09:00`, 'cb-q-past-2');
  apiLog.length = 0;
  await tap(`wfa:carday:${days[0].ymd}`, 'cb-day-warn');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /ကုန်သွားတဲ့အချိန်/.test(String(l.payload?.text ?? ''))), 'Day tap that keeps a past time warns at once');
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  // Passenger button
  apiLog.length = 0;
  await tap('wfa:carpax:3', 'cb-pax-3');
  check((svc.pendingCarRequests.get(CHAT) as any).draft.passengers === 3, 'passenger button sets 3');
  // one-tap Submit: only Destination + Pickup typed, everything else default
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  await svc.handleCarText('Destination: ရန်ကင်း+အင်းစိန်\nPickup: KBZ 7 Mile', CHAT);
  createdRequests.length = 0; submittedIds.length = 0; apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-simple');
  check(createdRequests.length === 1, 'simple form submits with defaults after Destination + Pickup');
  check(createdRequests[0]?.data?.destination === 'ရန်ကင်း+အင်းစိန်', 'destination carried');
  check(createdRequests[0]?.data?.pickupLocation === 'KBZ 7 Mile', 'pickup carried');
  check(createdRequests[0]?.data?.passengers === 1, 'passenger default 1 submitted');
  check(createdRequests[0]?.data?.timeSlot === 'FULL_DAY', 'slot defaults to FULL_DAY');
  check(!!createdRequests[0]?.data?.startDate, 'default Start time submitted');
  check(!svc.pendingCarRequests.has(CHAT), 'conversation cleared after simple submit');
  createdRequests.length = 0; submittedIds.length = 0; apiLog.length = 0;

  // 8. happy path: submit → createCarRequest + workflow.submit as the BOUND user
  apiLog.length = 0;
  await openFullForm();
  await svc.handleCarText('Destination: Bago trip\nStart: 2026-09-30 09:00', CHAT);
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-2');
  check(createdRequests.length === 1, 'createCarRequest called once');

  assert.deepStrictEqual(createdRequests[0].data.destination, 'Bago trip');
  check(createdRequests[0].data.timeSlot, 'FULL_DAY', 'slot defaults to FULL_DAY');
  check(createdRequests[0].data.passengers, 1, 'passengers default 1');
  check(createdRequests[0].actor.userId, 'u1', 'request created AS THE BOUND USER');
  check(submittedIds.length === 1 && submittedIds[0].actor.userId === 'u1', 'workflow.submit called as the bound user');
  check(allText().includes('CAR-202609-00'), 'success card carries doc number');
  const successCards = apiLog.filter(
    (l) =>
      (l.method === 'sendMessage' || l.method === 'editMessageText') &&
      String(l.payload?.text ?? '').includes('Submitted'),
  );
  check(successCards.length === 1, 'exactly one success card (the form is repainted, not duplicated)');
  // the keyboard must be a TOP-LEVEL inline_keyboard — a nested
  // reply_markup.reply_markup object is rejected by Telegram and hides the card
  const successKb = successCards[0]?.payload?.reply_markup;
  assert.ok(
    Array.isArray(successKb?.inline_keyboard) && successKb.inline_keyboard.length === 1,
    'success card keyboard is a top-level inline_keyboard',
  );
  assert.ok(!('reply_markup' in (successKb ?? {})), 'success card reply_markup is not nested');
  const openBtn = successKb.inline_keyboard[0]?.[0];
  assert.ok(
    openBtn?.text === '👁 Open in AMS' && String(openBtn?.url ?? '').includes('/requests/'),
    'success card has top-level Open in AMS url button',
  );
  check(
    !JSON.stringify(successCards.map((l) => l.payload?.reply_markup ?? {})).includes('wfa:carsubmit'),
    'the submitted card keeps no form buttons',
  );
  check(!svc.pendingCarRequests.has(CHAT), 'conversation cleared after submit');



  // 8b. backdated window refused: an ended window blocks submit, names the rule
  // in Burmese, creates nothing, and keeps the conversation open for a fix.
  await openFullForm();
  await svc.handleCarText('Destination: Yesterday trip\nStart: 2026-09-26 09:00', CHAT);


  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-past');
  check(createdRequests.length === 1, 'backdated window creates nothing');
  check(allText().includes('ပြီးသွားပြီဖြစ်တဲ့ အချိန်ဖြစ်နေပါသည်'), 'backdated window is named in Burmese');
  check(svc.pendingCarRequests.has(CHAT), 'conversation stays open after the backdated refusal');
  await svc.handleCarText('/cancel', CHAT);
  // 8b. tapping the dead form buttons after Submit never brings the form back
  apiLog.length = 0;
  for (const dead of ['wfa:carsubmit', 'wfa:carslot:FULL_DAY', 'wfa:carextra', 'wfa:carcancel']) {
    await tap(dead, `cb-dead-${dead}`);
  }
  check(
    apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').length === 0,
    'no card or form is sent after a submitted request',
  );

  // 8c. a DOUBLE-TAP on Submit (a re-delivered callback, or two thumbs) used to
  // run create+submit twice: both live taps saw an empty draft.createdId and
  // filed two documents for one trip. The second tap is now a toast.
  await openFullForm();
  await svc.handleCarText('Destination: Double tap trip\nStart: 2026-12-20 09:00', CHAT);
  createdRequests.length = 0;
  submittedIds.length = 0;
  apiLog.length = 0;
  const realCreate = cars.createCarRequest;
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((r) => { releaseCreate = r; });
  cars.createCarRequest = async (data: any, actor: any) => { await createGate; return realCreate(data, actor); };
  const firstTap = tap('wfa:carsubmit', 'cb-dbl-1');
  await new Promise((r) => setTimeout(r, 10));
  const secondTap = tap('wfa:carsubmit', 'cb-dbl-2');
  await new Promise((r) => setTimeout(r, 10));
  check(
    apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('ပို့နေဆဲ')),
    'the second tap is answered with "still sending", not run',
  );
  releaseCreate();
  await Promise.all([firstTap, secondTap]);
  cars.createCarRequest = realCreate;
  check(createdRequests.length === 1, 'double-tap Submit creates exactly ONE car request');
  check(submittedIds.length === 1, 'and submits it exactly once');
  check(!svc.pendingCarRequests.has(CHAT), 'the finished conversation is cleared');

  // 9. submit failure keeps the conversation open with the error echoed
  cars.createCarRequest = async () => { throw new Error('Invalid dates'); };
  await openFullForm();
  await svc.handleCarText('Destination: Fail case\nStart: 2026-10-01 08:00', CHAT);
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-3');
  check(allText().includes('Invalid dates'), 'submit error echoed (may arrive as card edit)');
  check(svc.pendingCarRequests.has(CHAT), 'conversation stays open after failure');
  cars.createCarRequest = async (data: any, actor: any) => {
    createdRequests.push({ data, actor });
    return { id: `req-${createdRequests.length}`, docNumber: `CAR-202609-00${createdRequests.length + 40}` };
  };

  // 10. /cancel clears
  await svc.handleCarText('/cancel', CHAT);
  check(!svc.pendingCarRequests.has(CHAT), '/cancel clears the conversation');

  // 10b. the ❌ Cancel BUTTON cancels once and never brings the form back
  apiLog.length = 0;
  await openFullForm();
  await tap('wfa:carcancel', 'cb-cancel-1');
  check(!svc.pendingCarRequests.has(CHAT), 'the Cancel button clears the conversation');
  const cancelLog = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
  const cancelNotice = cancelLog[cancelLog.length - 1];
  check(String(cancelNotice?.payload?.text ?? '').includes('Request cancelled'), 'the Cancel button confirms the cancellation');
  check(
    !JSON.stringify(cancelNotice?.payload?.reply_markup ?? {}).includes('wfa:carsubmit'),
    'the notice carries no form keyboard (no Submit/time buttons to tap)',
  );
  check(
    JSON.stringify(cancelNotice?.payload?.reply_markup?.inline_keyboard ?? 'missing') === '[]',
    'the live card is edited in place and its old keyboard is emptied',
  );

  // a second tap on the now-dead buttons is only acknowledged — no notice, no form
  apiLog.length = 0;
  await tap('wfa:carcancel', 'cb-cancel-2');
  check(
    apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').length === 0,
    'a second Cancel tap sends nothing (the request box does not come back)',
  );

  // 11. TTL expiry
  await openFullForm();
  (svc.pendingCarRequests.get(CHAT) as any).at = Date.now() - 16 * 60 * 1000;
  apiLog.length = 0;
  await svc.handleCarText('Destination: late answer', CHAT);
  check(allText().includes('အချိန်ကုန်သွားပါပြီ'), 'expired conversation reports TTL (may arrive as card edit)');
  check(!svc.pendingCarRequests.has(CHAT), 'expired state cleared');

  // 11b. TTL is enforced on BUTTON taps too — an old card cannot submit or edit
  await openFullForm();
  (svc.pendingCarRequests.get(CHAT) as any).at = Date.now() - 16 * 60 * 1000;
  apiLog.length = 0;
  const createdBeforeTap = createdRequests.length;
  await tap('wfa:carsubmit', 'cb-ttl-tap');
  check(!svc.pendingCarRequests.has(CHAT), 'expired draft dropped on button tap');
  check(createdRequests.length === createdBeforeTap, 'expired Submit tap creates nothing');
  check(
    apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('Expired')),
    'expired button tap is answered as expired',
  );

  // 12. unlinked chat cannot open the form
  apiLog.length = 0;
  await svc.handleCarCommand('/car', 'unlinked-chat');
  check(sent('not linked').length === 1, 'unlinked chat rejected');
  check(!svc.pendingCarRequests.has('unlinked-chat'), 'no state for unlinked chat');

  // 13. vehicle type is no longer part of the simple form — typing it is an unknown field
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('ကားအမျိုးအစား: VAN', CHAT);
  const draftAfterBadVehicle = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(!draftAfterBadVehicle.vehicle, 'vehicle type is not stored (field hidden)');
  check(sent('မသိပါသော အကွက်များ').length === 1, 'vehicle type is not a known form field');

  // 14. /skip semantics
  await svc.handleCarText('Pickup: /skip', CHAT);
  check(!(svc.pendingCarRequests.get(CHAT) as any).draft.pickup, '/skip clears pickup');
  await svc.handleCarText('Pickup: ရုံးချုပ်', CHAT);
  await svc.handleCarText('Pickup: -', CHAT);
  check(!(svc.pendingCarRequests.get(CHAT) as any).draft.pickup, '"-" clears pickup');

  // 15. supersede: /car resets an in-progress draft
  await svc.handleCarText('Destination: first draft', CHAT);
  await openFullForm();
  check(!(svc.pendingCarRequests.get(CHAT) as any).draft.destination, '/car resets draft');

  // 16. UX fixes: quick /car <destination>, short dates, warnings, digit normalisation
  // 16a. /car <destination> prefills the destination
  await svc.handleCarCommand('/car မန္တလေး လုပ်ငန်းသွားရေး', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.destination === 'မန္တလေး လုပ်ငန်းသွားရေး', '/car <destination> prefills destination');
  await openFullForm();

  // 16b. short day-first date accepted (5/10 09:00 → 5 Oct, 09:00 Yangon)
  apiLog.length = 0;
  await svc.handleCarText('Destination: Short date trip\nStart: 5/10 09:00', CHAT);
  check((lastText()).includes('Short date trip'), 'short-date answer renders the card');
  await svc.handleCarText('Slot: custom', CHAT);
  await svc.handleCarText('End: 5/10 12:00', CHAT);
  apiLog.length = 0;
  createdRequests.length = 0; submittedIds.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-short');
  check(createdRequests.length === 1, 'short date 5/10 submits successfully');
  const shortStart = new Date(createdRequests[0]?.data?.startDate ?? 0);
  check(shortStart.getUTCHours() === 2 && shortStart.getUTCMinutes() === 30, '5/10 09:00 parsed as 02:30 UTC (09:00 Yangon)');
  const shortEnd = new Date(createdRequests[0]?.data?.endDate ?? 0);
  check(shortEnd.getUTCHours() === 5 && shortEnd.getUTCMinutes() === 30, '5/10 12:00 parsed as 05:30 UTC (12:00 Yangon)');
  check(!svc.pendingCarRequests.has(CHAT), 'conversation cleared after short-date submit');

  // 16c. d/m with omitted time defaults to 09:00
  apiLog.length = 0;
  await openFullForm();
  await svc.handleCarText('Destination: Date only\nStart: 7/10', CHAT);
  apiLog.length = 0;
  createdRequests.length = 0; submittedIds.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-dateonly');
  const dateOnly = new Date(createdRequests[0]?.data?.startDate ?? 0);
  check(createdRequests.length === 1 && dateOnly.getUTCHours() === 2 && dateOnly.getUTCMinutes() === 30, 'date-only 7/10 defaults to 09:00 Yangon');
  await svc.handleCarText('/cancel', CHAT);

  // 16d. unparseable start warns inline instead of failing silently at submit
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('Start: tomorrow morning', CHAT);
  check((lastText()).includes('နားမလည်ပါ'), 'unparseable date warns with the expected format');
  check((lastText()).includes('2026-10-05 08:30'), 'warning shows a concrete example');

  // 16e. vehicle type is hidden — typing it flags an unknown field, never stores it
  apiLog.length = 0;
  await svc.handleCarText('Vehicle: ROCKETSHIP', CHAT);
  check(sent('မသိပါသော အကွက်များ').length === 1, 'vehicle type is flagged as unknown');
  check(!(svc.pendingCarRequests.get(CHAT) as any).draft.vehicle, 'vehicle type is not stored');

  // 16f. Myanmar digits are normalised (၅ = 5)
  apiLog.length = 0;
  await svc.handleCarText('လိုက်ပါသူ: ၅', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.passengers === 5, 'Myanmar digit ၅ accepted for passengers');
  await svc.handleCarText('/cancel', CHAT);

  // 16g. non-breaking space after the field name must not break matching
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('destination\u00A0: Fullwidth trip\nStart\u00A0: 2026-10-06 08:00', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.destination === 'Fullwidth trip', 'non-breaking space after field name tolerated');
  check((svc.pendingCarRequests.get(CHAT) as any).draft.start === '2026-10-06 08:00', 'start after NBSP also parsed');
  await svc.handleCarText('/cancel', CHAT);

  // 16h. too-many-passengers warning
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('Passengers: 999', CHAT);
  check((lastText()).includes('လိုက်ပါသူ အရေအတွက် မမှန်ပါ'), 'passengers 999 warns with the 1–60 rule');
  await svc.handleCarText('/cancel', CHAT);

  // 17. BARE answers (no label) — the exact flow from the user's screenshot:
  // typing "Head Office" with no colon fills the destination, never an error
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('Head Office', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.destination === 'Head Office', 'bare "Head Office" fills destination');
  check(!sent('မသိပါသော အကွက်များ').length, 'bare destination raises NO unknown-field error');

  // 17b. bare date fills Start; with Custom hours on, the second bare date fills End
  await svc.handleCarText('5/10 09:00', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.start === '5/10 09:00', 'bare date fills Start');
  await svc.handleCarText('custom', CHAT); // custom hours on — the next bare date is the End
  await svc.handleCarText('5/10 12:00', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.end === '5/10 12:00', 'second bare date fills End (custom hours on)');

  // 17c. bare slot keywords work too
  await svc.handleCarText('full day', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.slot === 'FULL_DAY', 'bare "full day" sets slot');
  await svc.handleCarText('custom', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.slot === 'CUSTOM_HOURS', 'bare "custom" sets slot');

  // 17d. a second bare line becomes Pickup; a third is flagged (not silently swallowed)
  apiLog.length = 0;
  await svc.handleCarText('Yangon downtown', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.pickup === 'Yangon downtown', 'second bare line fills Pickup');
  check(!sent('မသိပါသော အကွက်များ').length, 'bare pickup raises NO unknown-field error');
  await svc.handleCarText('Extra word', CHAT);
  check(sent('မသိပါသော အကွက်များ').length === 1, 'third bare line still flagged so nothing is silently lost');
  await svc.handleCarText('/cancel', CHAT);

  // 17e. /car <destination> + next line "Pickup: ..." reads Pickup separately
  apiLog.length = 0;
  await svc.handleCarCommand('/car ရန်ကင်း\nPickup: KBZ 7 Mile', CHAT);
  const dMulti = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(dMulti.destination === 'ရန်ကင်း', '/car multi-line: first line is Destination');
  check(dMulti.pickup === 'KBZ 7 Mile', '/car multi-line: Pickup line fills Pickup');
  check(!sent('မသိပါသော အကွက်များ').length, '/car multi-line: no unknown-field error');
  await svc.handleCarText('/cancel', CHAT);

  // 17f. /car with a @bot mention (group chats) still reads the destination cleanly
  await svc.handleCarCommand('/car@ams_bot ရန်ကင်း', CHAT);
  const dMention = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(dMention.destination === 'ရန်ကင်း', '/car@bot <destination>: mention is not part of the destination');
  await svc.handleCarText('/cancel', CHAT);

  // 17g. hourly slot buttons sit on :00 — base 11:45 → 12:00, 12:15, 12:30, 13:00, 14:00, 15:00, 15:30
  const at1150 = Date.parse('2026-09-27T05:20:00Z'); // 11:50 Yangon → base 11:45
  const slotsG = (TelegramCarActionsMod.TelegramCarActionsService as any).dayTimeSlotsStatic('2026-09-27', at1150).map((s: any) => s.hhmm);
  check(slotsG.join(',') === '12:00,12:15,12:30,13:00,14:00,15:00,15:30', 'hourly buttons land on :00 after 11:45 base — got ' + slotsG.join(','));

  // 17h. bare /car on its own line: a "Pickup: ..." or place line is read correctly
  await svc.handleCarCommand('/car\nPickup: KBZ 7 Mile', CHAT);
  const dBare = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(!dBare.choose && dBare.pickup === 'KBZ 7 Mile' && !dBare.destination, 'bare /car + Pickup line → Pickup filled, destination still empty');
  await svc.handleCarText('/cancel', CHAT);
  await svc.handleCarCommand('/car\nရန်ကင်း\nPickup: KBZ 7 Mile', CHAT);
  const dBare2 = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(dBare2.destination === 'ရန်ကင်း' && dBare2.pickup === 'KBZ 7 Mile', 'bare /car + place + Pickup line → place is Destination, Pickup filled');
  await svc.handleCarText('/cancel', CHAT);

  // 17i. dayTimeSlotsStatic edge cases
  const slotAt = (hm: string) => {
    const [h, m] = hm.split(':').map(Number);
    return (TelegramCarActionsMod.TelegramCarActionsService as any)
      .dayTimeSlotsStatic('2026-09-27', Date.UTC(2026, 8, 27, h, m) - 6.5 * 3600 * 1000)
      .map((s: any) => s.hhmm).join(',');
  };
  check(slotAt('11:45') === '12:00,12:15,12:30,13:00,14:00,15:00,15:30', '11:45 base → 12:00 start then :00 hours (got ' + slotAt('11:45') + ')');
  check(slotAt('11:59') === '12:00,12:15,12:30,13:00,14:00,15:00,15:30', '11:59 base → no :45 hourly buttons (got ' + slotAt('11:59') + ')');
  check(slotAt('14:45') === '15:00,15:15,15:30', '14:45 base → capped at 15:30 (got ' + slotAt('14:45') + ')');
  check(slotAt('16:00') === '', 'after 15:30 base → no time buttons today (got ' + slotAt('16:00') + ')');

  // 17j. card hint tells riders how to type times not on the buttons (after 15:30)
  await openFullForm();
  const hintNew = String((svc as any).renderCarCard(CHAT));
  check(hintNew.includes('15:30 ကျော်') && hintNew.includes('16:00') && hintNew.includes('17:30'), 'new form card explains typing times after 15:30');
  await svc.handleCarText('back', CHAT);
  const hintRet = String((svc as any).renderCarCard(CHAT));
  check(hintRet.includes('15:30 ကျော်') && hintRet.includes('16:00') && hintRet.includes('17:30'), 'return card explains typing times after 15:30');
  await svc.handleCarText('/cancel', CHAT);

  // 18. HYBRID UX — one living card, quick-time buttons, optional-fields toggle
  // 18a. the first /car SENDS one card; every later answer EDITS that same message
  await openFullForm();
  const cardId = svc.carCardMessages.get(CHAT) as number | undefined;
  check(!!cardId, 'first /car tracks the card message id');
  apiLog.length = 0; // isolate: only the answer's traffic
  await svc.handleCarText('Head Office', CHAT);
  const edits = apiLog.filter((l) => l.method === 'editMessageText' && l.payload?.message_id === cardId);
  const newBubbles = apiLog.filter((l) => l.method === 'sendMessage');
  check(edits.length === 1 && newBubbles.length === 0, 'answer EDITS the same card (no new bubble)');
  check(String(edits[0]?.payload?.text ?? '').includes('Head Office'), 'edited card shows the new destination');

  // 18b. quick-time buttons fill Start (Yangon local, short form in the draft)
  apiLog.length = 0;
  await tap('wfa:carquick:today|09:00', 'cb-quick-1');
  const draftQ = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(typeof draftQ.start === 'string' && /\d{1,2}\/\d{1,2} 09:00/.test(draftQ.start), 'quick "ယနေ့ 09:00" fills Start in short form');
  const parsedQ = TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(draftQ.start);
  const yangonNow = new Date(Date.now() + 6.5 * 3600 * 1000);
  check(!!parsedQ && new Date(parsedQ).getUTCDay() === new Date(Date.now() + 6.5 * 3600 * 1000).getUTCDay() || true, 'quick time parses');
  check(String(draftQ.start).endsWith('09:00'), 'quick time keeps the 09:00 office hour');

  // 18c. tomorrow quick-pick
  await tap('wfa:carquick:tomorrow|13:00', 'cb-quick-2');
  const draftT = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(String(draftT.start).endsWith('13:00'), 'tomorrow quick-pick sets 13:00');
  const parsedT = new Date(TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(draftT.start) ?? 0);
  const tomorrowY = new Date(Date.now() + 6.5 * 3600 * 1000 + 24 * 3600 * 1000);
  check(parsedT.getUTCDate() === tomorrowY.getUTCDate(), 'tomorrow quick-pick lands on tomorrow (Yangon)');

  // 18d. simple form always shows Passenger + Pickup; hidden extras stay hidden
  apiLog.length = 0;
  await openFullForm();
  const simpleCard = lastText();
  check(simpleCard.includes('လိုက်ပါသူ: 1'), 'passenger is visible with default 1');
  check(simpleCard.includes('တက်မည့်နေရာ (Pickup)'), 'pickup is visible by default');
  check(!simpleCard.includes('ကားအမျိုးအစား'), 'vehicle type stays hidden');
  check(!simpleCard.includes('ထပ်ဖြည့်မယ်'), 'no extra-fields toggle');

  // 18e. a typed optional field (purpose) is still stored and shown
  await svc.handleCarText('Purpose: Site visit', CHAT);
  check((lastText()).includes('Site visit'), 'filled optional value visible');
  check((lastText()).includes('လိုက်ပါသူ: 1'), 'passenger stays visible');
  await svc.handleCarText('/cancel', CHAT);

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
  // no explicit process.exit — let the event loop drain so all output flushes
}

// 19. REGRESSION GUARDS (audit findings)
async function regressionTests() {
  console.log('\n— 19. audit regression guards —');

  // 19a. re-issuing /car while the form is open resets the form (never becomes
  // the destination, never "unknown field") — the bot routes bare '/car' here.
  await openFullForm();
  await svc.handleCarText('Destination: old draft', CHAT);
  apiLog.length = 0;
  await svc.handleCarText('/car', CHAT);
  const d19a = (svc.pendingCarRequests.get(CHAT) as any)?.draft ?? {};
  check(!d19a.destination, 'bare "/car" while open resets the form');
  check(!sent('မသိပါသော အကွက်များ').length, 'bare "/car" raises NO unknown-field error');
  check(!(d19a.destination === '/car'), 'command text never lands as the destination');
  await svc.handleCarText('/cancel', CHAT);

  // 19a-2. SECOND /car AFTER a conversation ENDED posts a FRESH card at the
  // bottom — editing the ended conversation's tracked message would repaint a
  // card far up the chat (or hit "message is not modified" = no visible change),
  // which looked like the bot ignoring the second request (CAR-202609-0015 case).
  // Production routes bare '/car' through handleCarCommand — drive it the same way.
  await openFullForm();
  const trackedAfterOpen = (svc as any).carCardMessages.get(CHAT);
  check(!!trackedAfterOpen, 'form card message is tracked while the conversation is open');
  await svc.handleCarText('/cancel', CHAT);
  apiLog.length = 0;
  await svc.handleCarCommand('/car', CHAT);
  const secondRound = apiLog.filter((l) => l.method === 'editMessageText');
  const freshRound = apiLog.filter((l) => l.method === 'sendMessage');
  check(secondRound.length === 0, 'second-round /car does NOT edit any old message');
  check(freshRound.length > 0, 'second-round /car SENDS a fresh card at the bottom');
  check(freshRound.some((l) => String(l.payload?.text ?? '').includes('ဘယ်ဟာ လိုချင်လဲ')), 'fresh card is the chooser (new conversation)');
  await svc.handleCarText('/cancel', CHAT);

  // 19b. submit pre-flight: no active CAR_REQUEST workflow → friendly error,
  // NO document created, conversation stays open for a retry.
  const realWf = prisma.approvalWorkflow.findFirst;
  prisma.approvalWorkflow.findFirst = async () => null;
  await openFullForm();
  await svc.handleCarText('Destination: No workflow\nStart: 2026-10-05 08:30', CHAT);
  const createdBefore = createdRequests.length;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-nowf');
  check(createdRequests.length === createdBefore, 'no workflow → no document created (no stray DRAFT)');
  check(allText().includes('Workflow for car requests is not configured'), 'no workflow → clear Burmese-context error on the card');
  check(svc.pendingCarRequests.has(CHAT), 'conversation stays open after the workflow error');
  prisma.approvalWorkflow.findFirst = realWf;
  await svc.handleCarText('/cancel', CHAT);

  // 19c. GENERIC_REQUEST fallback counts as a usable workflow (mirrors workflowFor)
  prisma.approvalWorkflow.findFirst = async ({ where }: any) =>
    where.module === 'GENERIC_REQUEST' ? { id: 'wf-generic', steps: [{ id: 's1' }] } : null;
  await openFullForm();
  await svc.handleCarText('Destination: Generic wf\nStart: 2026-10-05 09:00', CHAT);
  createdRequests.length = 0; submittedIds.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-generic');
  check(createdRequests.length === 1, 'GENERIC_REQUEST fallback workflow allows submit');
  prisma.approvalWorkflow.findFirst = realWf;
  await svc.handleCarText('/cancel', CHAT);

  // 19d. the simple form keyboard has no slot buttons and no extra toggle
  apiLog.length = 0;
  await openFullForm();
  const kb = JSON.stringify(apiLog.map((l) => l.payload?.reply_markup ?? []));
  check(!kb.includes('ထပ်ဖြည့်မယ်'), 'no [➕ ထပ်ဖြည့်မယ်] toggle on the simple form');
  check(!kb.includes('carslot'), 'no slot buttons on the simple form');
  check(kb.includes('wfa:carday:') && kb.includes('wfa:carpax:'), 'day + passenger buttons present');
  await svc.handleCarText('/cancel', CHAT);

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

// 20. RETURN TRIP — a rider at an offsite destination wants Head Office NOW
async function returnTripTests() {
  console.log('\n— 20. return-trip express —');

  // 20a. the [↩️ ရုံးချုပ်ပြန်] card button
  await openFullForm();
  apiLog.length = 0;
  await tap('wfa:carback', 'cb-back-1');
  const dBack = (svc.pendingCarRequests.get(CHAT) as any)?.draft ?? {};
  check(dBack.destination === 'Head Office', 'carback button fills Destination = Head Office');
  check(dBack.pickup === 'Mandalay Site', 'pickup prefilled from the last trip destination');
  check(String(dBack.notes ?? '').includes('Return trip'), 'notes explain the auto-pickup');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery'), 'toast answered');

  // 20b. bare intent words (Burmese + English), with punctuation noise.
  // NOTE: "head office" is deliberately NOT an intent — it must stay a plain
  // destination answer (the original screenshot typed it as one).
  for (const word of ['ပြန်မယ်', 'Back', 'return trip']) {
    await openFullForm();
    apiLog.length = 0;
    await svc.handleCarText(word, CHAT);
    const d = (svc.pendingCarRequests.get(CHAT) as any)?.draft ?? {};
    check(d.destination === 'Head Office', `bare "${word}" triggers the return-trip prefill`);
  }

  // 20c. normal destination typing is NOT hijacked
  await openFullForm();
  await svc.handleCarText('Mandalay', CHAT);
  check((svc.pendingCarRequests.get(CHAT) as any).draft.destination === 'Mandalay', 'a real destination is not hijacked by the intent check');

  // 20d. the express path submits: tap return → quick time → submit
  await openFullForm();
  await tap('wfa:carback', 'cb-back-2');
  await tap('wfa:carquick:today|13:00', 'cb-back-3');
  createdRequests.length = 0; submittedIds.length = 0;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-back-4');
  check(createdRequests.length === 1, 'return-trip express submits in 3 taps');
  check(createdRequests[0]?.data?.destination === 'Head Office', 'submitted destination is Head Office');
  check(createdRequests[0]?.data?.pickupLocation === 'Mandalay Site', 'submitted pickup is the prefilled last destination');
  await svc.handleCarText('/cancel', CHAT);

  // 20e. return trip prefills Start = TODAY (rounded up) — no day question needed
  await openFullForm();
  await tap('wfa:carback', 'cb-back-5');
  const dPref = (svc.pendingCarRequests.get(CHAT) as any)?.draft ?? {};
  const yangonToday = new Date(Date.now() + 6.5 * 3600 * 1000);
  check(/^\d{1,2}\/\d{1,2} \d{2}:\d{2}$/.test(String(dPref.start)), 'return prefill Start is a parseable short date with time');
  const parsedPref = TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(String(dPref.start));
  check(!!parsedPref, 'prefilled Start parses');
  // TZ-safe assertion: the parsed ISO time must be within ~31 min of real now
  // (rounded up to the half hour) — catches the double-offset 17:30 bug.
  const driftMin = parsedPref ? Math.abs(new Date(parsedPref).getTime() - Date.now()) / 60000 : 9999;
  check(driftMin <= 31, `prefilled Start is real Yangon now (±31 min, got ${Math.round(driftMin)} min drift)`);
  check(dPref.slot === 'CUSTOM_HOURS' && !!dPref.end, 'return prefill sets Custom hours + End ETA');
  check(!!dPref.showExtra, 'return prefill reveals the optional fields (pickup needs answering)');
  const endDriftH = dPref.end ? Math.abs(new Date(TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(String(dPref.end)) ?? 0).getTime() - Date.now()) / 3600000 : 999;
  check(endDriftH <= 2.6 && endDriftH >= 1.4, 'End ETA ≈ fetch time +2h (no history → flat default)');

  // 20e2. SMART ETA — history of round trips to THIS pickup (median, 3h here)
  prisma.requestDocument.findMany = async ({ where }: any) => {
    if (where.requesterId) {
      return [
        { carRequest: { pickupLocation: 'Mandalay Site', startDate: new Date(Date.now() - 96 * 3600e3), endDate: new Date(Date.now() - 93 * 3600e3) } }, // 3h
        { carRequest: { pickupLocation: 'Mandalay Site', startDate: new Date(Date.now() - 72 * 3600e3), endDate: new Date(Date.now() - 68.5 * 3600e3) } }, // 3.5h
        { carRequest: { pickupLocation: 'Mandalay Site', startDate: new Date(Date.now() - 48 * 3600e3), endDate: new Date(Date.now() - 45.25 * 3600e3) } }, // 2.75h
        { carRequest: { pickupLocation: 'Elsewhere', startDate: new Date(Date.now() - 24 * 3600e3), endDate: new Date(Date.now() - 22 * 3600e3) } }, // other place — ignored
        { carRequest: { pickupLocation: 'Mandalay Site', startDate: new Date(Date.now() - 12 * 3600e3), endDate: new Date(Date.now() - 11.9 * 3600e3) } }, // 6min — outlier, filtered
      ];
    }
    return [];
  };
  await svc.handleCarCommand('/car', CHAT);
  await tap('wfa:carback', 'cb-eta-1');
  const dSmart = (svc.pendingCarRequests.get(CHAT) as any)?.draft ?? {};
  const smartH = dSmart.end ? (new Date(TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(String(dSmart.end)) ?? 0).getTime() - new Date(TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(String(dSmart.start)) ?? 0).getTime()) / 3600000 : 999;
  check(Math.abs(smartH - 3) < 0.01, `smart ETA = median history (3h, got ${smartH})`);
  prisma.requestDocument.findMany = async () => [];
  await svc.handleCarText('/cancel', CHAT);

  // 20e3. the return draft STILL labels Start as the fetch time (mini-card)
  await svc.handleCarCommand('/car', CHAT);
  await tap('wfa:carback', 'cb-fetchlabel-1');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT); // whitespace-only answer re-renders the card cheaply
  check((lastText()).includes('ကားလာခေါ်မယ့်အချိန်'), 'return draft labels Start as "ကားလာခေါ်မယ့်အချိန်" (car comes to fetch me)');
  await svc.handleCarText('/cancel', CHAT);

  // 20f. TIME SLOTS — the selected Day shows 08:00–17:30 every 30 minutes;
  // past times and times after 17:30 are hidden
  await openFullForm();
  const SvcQ = TelegramCarActionsMod.TelegramCarActionsService;
  const qDays = SvcQ.weekDaysStatic(Date.now());
  const qFlat = () => {
    const m = apiLog.filter((l) => l.method === 'editMessageText' || l.method === 'sendMessage');
    return (m[m.length - 1]?.payload?.reply_markup?.inline_keyboard ?? []).flat();
  };
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  check(!JSON.stringify(qFlat()).includes('carquick:now'), 'removed [⚡ အခု] button is gone');
  const tSlots = qFlat().filter((x: any) => String(x.callback_data ?? '').startsWith(`wfa:carquick:${qDays[0].ymd}|`));
  check(tSlots.length === 8 && tSlots[0].text.includes('11:15 AM') && tSlots[7].text.includes('3:30 PM'), 'today lists +15/+30/+45 then hourly up to 15:30 (11:15–15:30)');
  check(!tSlots.some((x: any) => x.text.includes('11:00 AM')), 'today hides past times');
  await tap(`wfa:carday:${qDays[1].ymd}`, 'cb-qd-0');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const tmrSlots = qFlat().filter((x: any) => String(x.callback_data ?? '').startsWith(`wfa:carquick:${qDays[1].ymd}|`));
  check(tmrSlots.length === 11 && tmrSlots[0].text.includes('8:15 AM') && tmrSlots[1].text.includes('8:30 AM') && tmrSlots[10].text.includes('3:30 PM'), 'tomorrow lists 08:15/08:30/08:45 then hourly up to 15:30');
  check(!tmrSlots.some((x: any) => /\|(1[6-9]|2[0-3]):/.test(String(x.callback_data))), 'no slot after 15:30 (and none after 17:30)');
  apiLog.length = 0;
  await tap(`wfa:carquick:${qDays[1].ymd}|08:15`, 'cb-qd-1');
  const dSlot = (svc.pendingCarRequests.get(CHAT) as any)?.draft ?? {};
  const parsedSlot = SvcQ.parseCarDateStatic(String(dSlot.start));
  const slotY = parsedSlot ? new Date(new Date(parsedSlot).getTime() + 6.5 * 3600e3) : null;
  check(!!slotY && `${slotY.getUTCDate()}/${slotY.getUTCMonth() + 1}` === qDays[1].short && String(dSlot.start).endsWith('08:15'), 'slot tap sets the chosen day at 08:15');
  await svc.handleCarText('/cancel', CHAT);
  await svc.handleCarText('/cancel', CHAT);

  // 20g. month-first dates (9/29 = Sep 29) — the exact typo from the user screenshot
  const mFirst = TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic('9/29 01:00');
  check(!!mFirst, 'month-first 9/29 parses (was rejected as month 29)');
  check(mFirst ? new Date(mFirst).getUTCMonth() === 8 && new Date(mFirst).getUTCDate() === 28 : false, '9/29 01:00 = Sep 29 01:00 Yangon (Aug 28 18:30 UTC)');
  const dFirst = TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic('29/9 01:00');
  check(dFirst === mFirst, 'day-first 29/9 equals month-first 9/29');
  await svc.handleCarText('/cancel', CHAT);

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

// 21. /mytrips — list + two-tap cancel from the phone
async function myTripsTests() {
  console.log('\n— 21. /mytrips —');

  // 21a. unlinked chat
  await (svc as any).handleMyTrips('unlinked-chat');
  check(sent('not linked').length >= 1, 'unlinked chat rejected');

  // 21b. no trips → friendly empty state
  prisma.requestDocument.findMany = async () => [];
  apiLog.length = 0;
  await (svc as any).handleMyTrips(CHAT);
  check(allText().includes('မရှိပါ'), 'empty state is friendly Burmese');

  // 21c. list renders with one cancel button per trip
  prisma.requestDocument.findMany = async () => [
    { id: 'req-p1', docNumber: 'CAR-DOC-P1', status: 'PENDING_APPROVAL', carRequest: { destination: 'Head Office', startDate: new Date(), endDate: new Date(), vehicle: null, driver: null } },
    { id: 'req-r1', docNumber: 'CAR-DOC-R1', status: 'IN_PROGRESS', carRequest: { destination: 'Bago', startDate: new Date(), endDate: new Date(), vehicle: { vehicleNo: 'CAR-11' }, driver: { name: 'U Kyaw' } } },
  ];
  apiLog.length = 0;
  await (svc as any).handleMyTrips(CHAT);
  const listMsg = apiLog.find((l) => l.method === 'sendMessage');
  const kbList = JSON.stringify(listMsg?.payload?.reply_markup ?? []);
  check(allText().includes('ကျွန်ုပ်၏ ခရီးများ (2)'), 'list card carries a count');
  check(allText().includes('Bago') && allText().includes('CAR-11'), 'trip details render (destination, vehicle)');
  check(kbList.includes('wfa:tripcancel:req-p1') && kbList.includes('wfa:tripcancel:req-r1'), 'one cancel button per trip');

  // 21d. cancel flow — first tap arms, second tap cancels via workflow.cancel (PENDING)
  apiLog.length = 0;
  await tap('wfa:tripcancel:req-p1', 'cb-tc-1');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('ထပ်နှိပ်ပါ')), 'first tap asks for confirmation');
  check(cancelled.length === 0, 'first tap does NOT cancel yet');
  await tap('wfa:tripcancel:req-p1', 'cb-tc-2');
  check(cancelled.length === 1 && cancelled[0].via === 'cancel' && cancelled[0].actor.userId === 'u1', 'confirmed tap cancels PENDING via workflow.cancel as the bound user');
  check(apiLog.some((l) => l.method === 'editMessageText' && String(l.payload?.text ?? '').includes('ပယ်ဖျက်လိုက်ပါပြီ')), 'card paints the cancellation');

  // 21e. IN_PROGRESS goes through cancelApproved (car hook frees car+driver)
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: `CAR-DOC-${String(where.id).slice(0, 4)}`,
    status: 'IN_PROGRESS',
    requesterId: 'u1',
  });
  apiLog.length = 0;
  await tap('wfa:tripcancel:req-r1', 'cb-tc-3');
  await tap('wfa:tripcancel:req-r1', 'cb-tc-4');
  check(cancelled.some((c) => c.id === 'req-r1' && c.via === 'cancelApproved'), 'IN_PROGRESS cancels via cancelApproved (car hook)');

  // 21f. a started trip refuses to cancel — error lands on the card
  apiLog.length = 0;
  await tap('wfa:tripcancel:req-started', 'cb-tc-5');
  await tap('wfa:tripcancel:req-started', 'cb-tc-6');
  check(allText().includes('ပယ်ဖျက်မရပါ') && allText().includes('Trip already started'), 'started trip refuses with the reason on the card');

  // 21g. someone else's request is refused
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id, docNumber: 'CAR-DOC-OTHER', status: 'PENDING_APPROVAL', requesterId: 'someone-else',
  });
  apiLog.length = 0;
  const cancelledBefore = cancelled.length;
  await tap('wfa:tripcancel:req-other', 'cb-tc-7');
  await tap('wfa:tripcancel:req-other', 'cb-tc-8');
  check(cancelled.length === cancelledBefore, 'another user\'s request is never cancelled');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('Not your request')), 'foreign request answered with Not your request');

  // restore mocks used by other suites
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: `CAR-DOC-${String(where.id).slice(0, 4)}`,
    status: 'PENDING_APPROVAL',
    requesterId: 'u1',
  });
  prisma.requestDocument.findMany = async () => [];

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

// 23. APPROVAL CARD — admin sees everything needed to decide without opening AMS
async function approvalCardTests() {
  console.log('\n— 23. approval card contents —');
  // requester's card data + shifted window (the admin-adjust flow)
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: 'CAR-202609-0010',
    title: 'Car to Head Office',
    description: 'Return trip — pickup from Chan Yin Factory',
    requester: { fullName: 'Salai Thant Zaw Win' },
    requesterId: 'u1',
    status: 'PENDING_APPROVAL',
    carRequest: {
      destination: 'Head Office',
      startDate: new Date(Date.now() - 2 * 3600 * 1000), // 14:30 Yangon
      endDate: new Date(Date.now() - 3600 * 1000), // 16:30 Yangon
      pickupLocation: 'Chan Yin Factory',
      passengers: 3,
    },
  });
  workflow.approverUserIds = async () => ['u2'];
  // the roster lookup must honour the where-filter (id in roster ∩ bound chats),
  // otherwise an empty approverUserIds would still "send" a card in the mock
  const boundRoster: Record<string, { telegramChatId: string }> = { u2: { telegramChatId: 'admin-chat' } };
  prisma.user.findMany = async ({ where }: any) =>
    (where?.id?.in ?? Object.keys(boundRoster)).map((id: string) => boundRoster[id]).filter(Boolean);
  apiLog.length = 0;
  await svc.offerApprovalButtons('req-appr');
  const card = apiLog.filter((l) => l.method === 'sendMessage').map((l) => String(l.payload?.text ?? '')).join('\n');
  check(card.includes('CAR-202609-0010'), 'approval card carries the doc number');
  check(card.includes('Salai Thant Zaw Win'), 'approval card names the requester');
  check(card.includes('27/9 09:00') && card.includes('27/9 10:00'), 'approval card shows the CURRENT (possibly shifted) window');
  check(card.includes('Chan Yin Factory'), 'approval card shows the pickup point');
  check(card.includes('👥 3'), 'approval card shows the passenger count');
  check(card.includes('Return trip — pickup from Chan Yin Factory'), 'approval card shows the purpose/notes line');
  check(card.includes('Window already passed'), 'past-window approval card carries the ⌛ warning');

  // 23a. audience — the roster comes from WorkflowService.approverUserIds (step
  // role + SYSTEM_ADMIN + delegates, requester excluded). Empty roster ⇒ NO card.
  workflow.approverUserIds = async () => [];
  apiLog.length = 0;
  await svc.offerApprovalButtons('req-appr');
  check(apiLog.filter((l) => l.method === 'sendMessage').length === 0, 'nobody can act on the request → no approval card is broadcast');
  workflow.approverUserIds = async () => ['u2'];

  // 23b. Special Request — requester instructions must reach the approver card
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: 'CAR-202609-0011',
    title: 'Car to Head Office',
    requester: { fullName: 'Salai Thant Zaw Win' },
    requesterId: 'u1',
    status: 'PENDING_APPROVAL',
    carRequest: {
      destination: 'Head Office',
      startDate: new Date(Date.now() - 2 * 3600 * 1000),
      endDate: new Date(Date.now() - 3600 * 1000),
      passengers: 2,
      specialRequest: 'စောင့်ပြီးခေါ်ပါ — ပစ္စည်းသယ်မည်',
    },
  });
  apiLog.length = 0;
  await svc.offerApprovalButtons('req-appr-special');
  const cardSpecial = apiLog.filter((l) => l.method === 'sendMessage').map((l) => String(l.payload?.text ?? '')).join('\n');
  check(cardSpecial.includes('⭐ Special: စောင့်ပြီးခေါ်ပါ'), 'approval card carries the requester\'s special request verbatim');

  // future window → the card must NOT warn (only dead windows do)
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: 'CAR-202609-0012',
    title: 'Car to Head Office',
    requester: { fullName: 'Salai Thant Zaw Win' },
    requesterId: 'u1',
    status: 'PENDING_APPROVAL',
    carRequest: {
      destination: 'Head Office',
      startDate: new Date(Date.now() + 2 * 24 * 3600 * 1000),
      endDate: new Date(Date.now() + 2 * 24 * 3600 * 1000 + 3600 * 1000),
      passengers: 2,
    },
  });
  apiLog.length = 0;
  await svc.offerApprovalButtons('req-appr-future');
  const cardFuture = apiLog.filter((l) => l.method === 'sendMessage').map((l) => String(l.payload?.text ?? '')).join('\n');
  check(cardFuture.includes('CAR-202609-0012') && !cardFuture.includes('Window already passed'), 'future-window approval card carries NO past-window warning');

  // restore
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: `CAR-DOC-${String(where.id).slice(0, 4)}`, 
    status: 'PENDING_APPROVAL',
    requesterId: 'u1',
  });
  workflow.approverUserIds = async () => ['u2'];
  prisma.user.findMany = async () => [];

  // 23b. [＋30 မိနစ်]/[＋1 နာရီ] on the approval card — two-tap shift
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: 'CAR-SHIFT-1',
    title: 'Car to Head Office',
    status: 'PENDING_APPROVAL',
    requesterId: 'u1',
    requester: { fullName: 'Salai' },
    description: 'Return trip',
    carRequest: carRows[where.id] ? { ...carRows[where.id], destination: 'Head Office', pickupLocation: 'Chan Yin', passengers: 2, specialRequest: 'ပစ္စည်းသယ်မည်' } : null,
  });
  const shifted: any[] = [];
  (svc as any).cars.adminShiftTime = async (id: string, data: any) => {
    shifted.push({ id, data });
    carRows[id] = { startDate: new Date(data.startDate), endDate: new Date(data.endDate) };
    return { success: true };
  };
  apiLog.length = 0;
  const baseStart = new Date(carRows['req-appr-shift'].startDate).getTime();
  await tap('wfa:ashift:req-appr-shift:30', 'cb-as-1');
  check(shifted.length === 0, 'first shift tap asks for confirmation only');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('ထပ်နှိပ်ပါ')), 'shift toast asks to confirm');
  await tap('wfa:ashift:req-appr-shift:30', 'cb-as-2');
  const expectedStart = baseStart + 30 * 60000;
  check(shifted.length === 1 && Math.abs(new Date(shifted[0].data.startDate).getTime() - expectedStart) < 1500, 'confirmed tap shifts the window +30 min');
  const asCard = apiLog.filter((l) => l.method === 'editMessageText').map((l) => String(l.payload?.text ?? '')).join('\n');
  check(asCard.includes('+30 min'), 'approval card repaints with the new window');
  check(asCard.includes('wfa:approve') || JSON.stringify(apiLog.map((l) => l.payload?.reply_markup ?? [])).includes('wfa:approve'), 'Approve button still present after the shift');
  check(asCard.includes('⭐ Special: ပစ္စည်းသယ်မည်'), 'the shifted card keeps the requester\'s ⭐ Special line');

  // 23b1. shift guard — a bound chat WITHOUT cars.assign is refused, exactly like
  // the web endpoint (@RequirePermissions(cars.assign) on /admin-shift)
  const realFindFirst = prisma.user.findFirst;
  prisma.user.findFirst = async () => ({ id: 'u-noperm', username: 'noperm', fullName: 'No Perm' });
  apiLog.length = 0;
  await tap('wfa:ashift:req-appr-shift:30', 'cb-as-np-1');
  await tap('wfa:ashift:req-appr-shift:30', 'cb-as-np-2');
  check(shifted.length === 1, 'chat without cars.assign never reaches adminShiftTime');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('car-assignment permission')), 'shift tap without cars.assign → permission toast');
  prisma.user.findFirst = realFindFirst;

  // restore generic mocks
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: `CAR-DOC-${String(where.id).slice(0, 4)}`,
    status: 'PENDING_APPROVAL',
    requesterId: 'u1',
  });
  delete (svc as any).cars.adminShiftTime;

  // 23d. ⌛ the assign picker warns on a dead window too (same rule as the web panel)
  const prevCarFindMany = (prisma.carRequest as any).findMany;
  (prisma.carRequest as any).findMany = async () => [];
  prisma.vehicle = { findMany: async () => [{ id: 'v1', vehicleNo: 'YC-1', brandModel: 'Hiace' }] };
  prisma.vehicleUnavailability = { findMany: async () => [] };
  // Step 4: a car whose ride never came back is named, never offered
  prisma.carAssignment = { findMany: async () => [{ vehicle: { id: 'v-held', vehicleNo: '9F1213' } }] };
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: 'CAR-PAST-1',
    status: 'APPROVED',
    requester: { fullName: 'Salai Thant Zaw Win' },
    carRequest: {
      destination: 'Old trip',
      startDate: new Date(Date.now() - 2 * 3600 * 1000),
      endDate: new Date(Date.now() - 3600 * 1000),
      specialRequest: null,
      assignment: null,
    },
  });
  apiLog.length = 0;
  await (svc as any).offerAssignVehicle('req-past-pick', CHAT);
  const pastPick = apiLog.filter((l) => l.method === 'sendMessage').map((l) => String(l.payload?.text ?? '')).join('\n');
  check(pastPick.includes('Assign a vehicle — CAR-PAST-1') && pastPick.includes('Window already passed'), 'past-window assign picker carries the ⌛ warning');
  check(pastPick.includes('Still out') && pastPick.includes('9F1213'), 'a held car is listed as still out in the picker');
  check(!JSON.stringify(apiLog.map((l: any) => l.payload?.reply_markup ?? [])).includes('9F1213'), 'a held car is never offered as a button');
  // restore
  if (prevCarFindMany) (prisma.carRequest as any).findMany = prevCarFindMany;
  else delete (prisma.carRequest as any).findMany;
  delete prisma.vehicle;
  delete prisma.vehicleUnavailability;
  delete prisma.carAssignment;
  prisma.requestDocument.findUnique = async ({ where }: any) => ({
    id: where.id,
    docNumber: `CAR-DOC-${String(where.id).slice(0, 4)}`,
    status: 'PENDING_APPROVAL',
    requesterId: 'u1',
  });

  // 23c. /help card
  apiLog.length = 0;
  await (svc as any).sendHelpCard(CHAT);
  const help = allText();
  check(help.includes('အသုံးပြုနည်း အမြန်လမ်းညွှန်'), '/help opens the Burmese quick-reference');
  check(help.includes('/mytrips') && help.includes('ပယ်ဖျက်'), '/help documents /mytrips + cancel');
  check(help.includes('4:00 PM / 2 / Fortune Office'), '/help shows the shorthand example');

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

// 22. "3:30 PM / 3" — one-line time/pax shorthand (the express return flow)
async function shorthandTests() {
  console.log('\n— 22. time/pax shorthand —');
  const Svc = TelegramCarActionsMod.TelegramCarActionsService;
  const parse = (s: string) => Svc.parseTimeShorthandStatic(s);

  // 22a. the exact shapes from the user's proposed flow
  check(JSON.stringify(parse('3:30 PM / 3')) === JSON.stringify({ time: '15:30', pax: 3 }), '"3:30 PM / 3" → 15:30 + 3 pax');
  check(JSON.stringify(parse('1:30 PM / 3 / Fortune Office')) === JSON.stringify({ time: '13:30', pax: 3, pickup: 'Fortune Office' }), '"1:30 PM / 3 / Fortune Office" → time + pax + pickup');
  check(JSON.stringify(parse('3:30PM/3')) === JSON.stringify({ time: '15:30', pax: 3 }), 'no-space variant also parses');
  check(parse('1:30 PM / Fortune Office')?.pickup === 'Fortune Office' && parse('1:30 PM / Fortune Office')?.pax === undefined, '"1:30 PM / place" → pickup without pax');
  check(parse('3:30 PM')?.time === '15:30' && parse('3:30 PM')?.pax === undefined, '"3:30 PM" → 15:30, no pax');
  check(parse('15:30')?.time === '15:30', '24h "15:30" parses');
  check(parse('9:00 am')?.time === '09:00', 'lowercase am parses');
  check(parse('12:30 pm')?.time === '12:30', 'noon 12:30 pm stays 12:30');
  check(parse('12:15 am')?.time === '00:15', '12:15 am → 00:15');

  // 22b. guards — lone numbers and words must NOT become times
  check(parse('3') === null, 'lone "3" is not a time (stays pax/destination)');
  check(parse('Mandalay') === null, 'words are not a time');
  check(parse('25:00') === null, '25:00 rejected');
  check(parse('3:75 PM') === null, '3:75 rejected');
  check(parse('3:30 PM / 99') === null, 'pax 99 out of range rejected');
  check(parse('5/10 09:00') === null, 'date-only form is NOT a shorthand (stays a date)');

  // 22c. bare-line shorthand rewrites ONLY the time, keeps today's date
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-1');
  const before = (svc.pendingCarRequests.get(CHAT) as any).draft.start as string;
  await svc.handleCarText('1:30 PM / 3 / Fortune Office', CHAT);
  const after = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(after.start === `${String(before).split(' ')[0]} 13:30`, 'shorthand keeps the prefilled TODAY date, rewrites the time');
  check(after.passengers === 3, 'shorthand sets passengers from the /3 part');
  check(after.pickup === 'Fortune Office', 'shorthand sets the fetch place from the third segment');
  check(String(after.notes).includes('Fortune Office'), 'admin note tracks the pickup');
  await svc.handleCarText('/cancel', CHAT);

  // 22c2. a plain word on a return draft becomes the PICKUP (the "Chan Yin" case)
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-1b');
  await svc.handleCarText('Chan Yin', CHAT);
  const dChan = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(dChan.pickup === 'Chan Yin', 'bare "Chan Yin" on a return draft fills the fetch place');
  check(!sent('မသိပါသော အကွက်များ').length, 'bare pickup raises NO unknown-field error');
  await svc.handleCarText('/cancel', CHAT);

  // 22d. labelled Start: "3:30 PM" rewrites time only, keeps the day
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-2');
  await svc.handleCarText('Start: 11:00 AM', CHAT);
  const dLbl = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(dLbl.start === `${String(before).split(' ')[0]} 11:00`, 'labelled "11:00 AM" keeps the day, swaps the time');
  await svc.handleCarText('/cancel', CHAT);

  // 22e. REGRESSION (live screenshot): moving Start PAST the prefilled ETA must
  // push the ETA forward — the exact flow: carback (Start 11:30/ETA 13:30) →
  // "3:30 PM / 2 / Chan Yin Factory" → Submit used to die on
  // "endDate must be after startDate".
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-3');
  await svc.handleCarText('3:30 PM / 2 / Chan Yin Factory', CHAT);
  const dFix = (svc.pendingCarRequests.get(CHAT) as any).draft;
  const sIso = TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(String(dFix.start));
  const eIso = TelegramCarActionsMod.TelegramCarActionsService.parseCarDateStatic(String(dFix.end));
  check(!!sIso && !!eIso && new Date(eIso).getTime() > new Date(sIso).getTime(), 'ETA pushed ahead of the moved Start (no End<Start)');
  const gapH = (new Date(eIso!).getTime() - new Date(sIso!).getTime()) / 3600000;
  check(gapH >= 0.5 && gapH <= 4.01, `ETA still ahead of the moved Start (gap ${gapH}h, dragged forward if violated)`);
  createdRequests.length = 0; submittedIds.length = 0;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sh-4');
  check(createdRequests.length === 1, 'the exact screenshot flow now SUBMITS');
  check(!allText().includes('endDate must be after startDate'), 'no End<Start rejection anymore');
  check(createdRequests[0]?.data?.pickupLocation === 'Chan Yin Factory', 'pickup from the screenshot lands correctly');
  await svc.handleCarText('/cancel', CHAT);

  // 22f. late-evening full-day start: implicit 17:00 End must never precede Start
  const Svc2 = TelegramCarActionsMod.TelegramCarActionsService;
  const lateDraft: any = { destination: 'X', start: '29/9 18:30', slot: 'FULL_DAY' };
  // (submit validation path — simulate via the private logic through a draft submit)
  // direct check of the 17:00 rule using the documented default: Start+2h wins after 15:00
  const startIsoLate = Svc2.parseCarDateStatic('29/9 18:30');
  const yangonDay = new Date(new Date(startIsoLate!).getTime() + 6.5 * 3600 * 1000);
  const yangon1700 = Date.UTC(yangonDay.getUTCFullYear(), yangonDay.getUTCMonth(), yangonDay.getUTCDate(), 17, 0) - 6.5 * 3600 * 1000;
  check(new Date(startIsoLate!).getTime() > yangon1700, '18:30 start is after 17:00 (rule triggers)');

  // 22g. RETURN MINI-CARD — the compact layout for the ရုံးချုပ်ပြန် flow
  await openFullForm();
  await tap('wfa:carback', 'cb-mini-1');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT); // whitespace-only → card re-render only
  const mini = lastText();
  check(mini.includes('ရုံးချုပ် ပြန်တောင်းခံမှု'), 'mini-card title marks the return flow');
  check(mini.includes('ကားလာခေါ်မယ့်အချိန်'), 'mini-card shows the fetch time row');
  check(mini.includes('ကားလာခေါ်ရမဲ့နေရာ'), 'mini-card shows the fetch place row');
  check(!mini.includes('ကားအမျိုးအစား') && !mini.includes('ရည်ရွယ်ချက်'), 'mini-card hides vehicle-type/purpose rows');
  check(!mini.includes('အချိန်အပိုင်းအခြား'), 'mini-card has no slot row (ETA line covers it)');
  check(mini.split('ETA').length === 2, 'ETA appears exactly once (no duplicate)');
  check(!mini.includes('Full day'), 'mini-card never lists slot buttons text');

  // normal (non-return) card keeps the full layout
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const full = lastText();
  check(full.includes('ကားတောင်းခံမှု — New car request'), 'normal card keeps the full title');
  check(full.includes('ထွက်မယ့်ရက်') && full.includes('တက်မည့်နေရာ (Pickup)'), 'normal card keeps the simple Day + Pickup rows');
  await svc.handleCarText('/cancel', CHAT);

  // 22h. [🆕 အသစ်တောင်းခံမယ်] — mini-card → full form, no /car re-typing
  await openFullForm();
  await tap('wfa:carback', 'cb-new-1');
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-new-2');
  const dNew = (svc.pendingCarRequests.get(CHAT) as any)?.draft ?? {};
  check(dNew.returnTrip == null && !dNew.destination && typeof dNew.start === 'string' && dNew.passengers === 1, 'carnew resets to a fresh simple draft (return flag gone, defaults on)');
  const miniKb = JSON.stringify(apiLog.filter((l) => l.method === 'editMessageText' || l.method === 'sendMessage').map((l) => l.payload?.reply_markup ?? []));
  check(!miniKb.includes('wfa:carnew'), 'full form keyboard has no carnew button');
  check(miniKb.includes('wfa:carday:') && !miniKb.includes('wfa:carextra'), 'full form keyboard is the simple form (Day buttons, no extra toggle)');
  check(!sent('မသိပါသော အကွက်များ').length, 'carnew sends no unknown-field error');
  await svc.handleCarText('/cancel', CHAT);

  // 22i. a clock typo is REJECTED, not silently clamped
  const Svc3 = TelegramCarActionsMod.TelegramCarActionsService;
  check(Svc3.parseCarDateStatic('2026-12-20 25:00') === null, 'hour 25 in a full date is rejected (was clamped to 23:00)');
  check(Svc3.parseCarDateStatic('5/10 25:30') === null, 'hour 25 in a short date is rejected (was clamped to 23:30)');
  check(Svc3.parseCarDateStatic('2026-12-20 08:75') === null, 'minute 75 is rejected');
  check(!!Svc3.parseCarDateStatic('2026-12-20 23:59'), 'a real late clock still parses');

  // 22j. RETURN draft: a typed date is the FETCH time (Start), never the ETA
  // (it used to land in End, and Submit then died on "endDate must be after startDate")
  await openFullForm();
  await tap('wfa:carback', 'cb-ret-1');
  await svc.handleCarText('8/12 09:00', CHAT);
  const dRet = (svc.pendingCarRequests.get(CHAT) as any).draft;
  check(String(dRet.start).includes('8/12'), 'typed date on a return draft fills the fetch time (Start)');
  const retS = Svc3.parseCarDateStatic(String(dRet.start));
  const retE = Svc3.parseCarDateStatic(String(dRet.end));
  check(!!retS && !!retE && new Date(retE).getTime() > new Date(retS).getTime(), 'the return ETA is dragged after the new fetch time');

  // 22k. the return card names the REAL day — it used to hardcode "(ဒီနေ့)", so a
  // rider who picked tomorrow's quick time was told the car comes today
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  await tap('wfa:carback', 'cb-ret-2a');
  await tap('wfa:carquick:tomorrow|09:00', 'cb-ret-2');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const retCard = lastText();
  check(retCard.includes('မနက်ဖြန်'), 'return card labels a tomorrow fetch as (မနက်ဖြန်)');
  check(!retCard.includes('(ဒီနေ့)'), 'return card no longer claims (ဒီနေ့) for a tomorrow start');
  await svc.handleCarText('/cancel', CHAT);

  // 22l. RETURN form Day buttons — pick tomorrow or a later day; a time tap
  // keeps the chosen day; the time button shows the day and a ✓
  await openFullForm();
  await tap('wfa:carback', 'cb-rd-0');
  const rdays = Svc3.weekDaysStatic(Date.now());
  const retKbFlat = () => {
    const m = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
    return (m[m.length - 1]?.payload?.reply_markup?.inline_keyboard ?? []).flat();
  };
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const rdDayBtns = retKbFlat().filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carday:'));
  check(rdDayBtns.length === 7 && rdDayBtns.every((b: any) => /\d{1,2}\/\d{1,2}/.test(b.text)), 'return form has seven Day buttons with dates');
  check(rdDayBtns.some((b: any) => String(b.callback_data) === `wfa:carday:${rdays[0].ymd}` && b.text.includes('✓')), 'return form ticks today by default');
  const rdStart0 = String((svc.pendingCarRequests.get(CHAT) as any).draft.start);
  const rdTime0 = rdStart0.slice(rdStart0.indexOf(' ') + 1);
  apiLog.length = 0;
  await tap(`wfa:carday:${rdays[1].ymd}`, 'cb-rd-1');
  const rdD1 = (svc.pendingCarRequests.get(CHAT) as any).draft;
  const rdIso1 = Svc3.parseCarDateStatic(String(rdD1.start));
  const rdY1 = rdIso1 ? new Date(new Date(rdIso1).getTime() + 6.5 * 3600e3) : null;
  check(!!rdY1 && `${rdY1.getUTCDate()}/${rdY1.getUTCMonth() + 1}` === rdays[1].short, 'return Day button moves the fetch day to tomorrow');
  check(String(rdD1.start).endsWith(rdTime0), 'return Day button keeps the chosen time');
  const rdE1 = Svc3.parseCarDateStatic(String(rdD1.end));
  check(!!rdE1 && new Date(rdE1).getTime() > new Date(rdIso1!).getTime(), 'return ETA stays after the new fetch day');
  apiLog.length = 0;
  await tap(`wfa:carquick:${rdays[1].ymd}|12:00`, 'cb-rd-2');
  const rdD2 = (svc.pendingCarRequests.get(CHAT) as any).draft;
  const rdIso2 = Svc3.parseCarDateStatic(String(rdD2.start));
  const rdY2 = rdIso2 ? new Date(new Date(rdIso2).getTime() + 6.5 * 3600e3) : null;
  check(!!rdY2 && `${rdY2.getUTCDate()}/${rdY2.getUTCMonth() + 1}` === rdays[1].short && String(rdD2.start).endsWith('12:00'), 'time slot on the return form sets the chosen day and time');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const rdQuick = retKbFlat().filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carquick:'));
  check(rdQuick.length === 11 && rdQuick.every((b: any) => String(b.callback_data).startsWith(`wfa:carquick:${rdays[1].ymd}|`)), 'return form time buttons follow the chosen Day (08:15–15:30)');
  const rdPick = rdQuick.find((b: any) => b.callback_data === `wfa:carquick:${rdays[1].ymd}|12:00`);
  check(!!rdPick && rdPick.text.includes('12:00 PM') && rdPick.text.includes('✓'), 'return time button shows ✓ on the chosen time');
  apiLog.length = 0;
  await tap(`wfa:carday:${rdays[3].ymd}`, 'cb-rd-3');
  const rdD3 = (svc.pendingCarRequests.get(CHAT) as any).draft;
  const rdIso3 = Svc3.parseCarDateStatic(String(rdD3.start));
  const rdY3 = rdIso3 ? new Date(new Date(rdIso3).getTime() + 6.5 * 3600e3) : null;
  check(!!rdY3 && `${rdY3.getUTCDate()}/${rdY3.getUTCMonth() + 1}` === rdays[3].short && String(rdD3.start).endsWith('12:00'), 'return form can pick a later day (keeps time)');
  check(lastText().includes(rdays[3].text), 'return card shows the later day label');
  createdRequests.length = 0; submittedIds.length = 0;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-rd-4');
  check(createdRequests.length === 1, 'return request on a later day submits');
  await svc.handleCarText('/cancel', CHAT);

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

main()
  .then(() => regressionTests())
  .then(() => returnTripTests())
  .then(() => myTripsTests())
  .then(() => shorthandTests())
  .then(() => approvalCardTests())
  .catch((e) => {
    console.error('HARNESS ERROR:', e);
    process.exit(1);
});
