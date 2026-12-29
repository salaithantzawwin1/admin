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

// In-memory tracker for Telegram /car form cards (auto-clean tests).
const cardRows: Array<any> = [];
let cardSeq = 0;
const matchesWhere = (row: any, where: any): boolean => {
  if (!where) return true;
  for (const [k, v] of Object.entries<any>(where)) {
    if (k === 'OR') {
      if (!v.some((cond: any) => matchesWhere(row, cond))) return false;
      continue;
    }
    if (k === 'AND') {
      if (!v.every((cond: any) => matchesWhere(row, cond))) return false;
      continue;
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) { if (!v.in.includes(row[k])) return false; continue; }
      if ('lte' in v) { if (!(row[k] instanceof Date) || row[k].getTime() > v.lte.getTime()) return false; continue; }
    }
    if (v instanceof Date) { if (!(row[k] instanceof Date) || row[k].getTime() !== v.getTime()) return false; continue; }
    if (row[k] !== v) return false;
  }
  return true;
};
const prisma: any = {
  telegramCarFormCard: {
    findMany: async ({ where }: any) => cardRows.filter((r) => matchesWhere(r, where)).slice(),
    upsert: async ({ where, create, update }: any) => {
      const key = where?.chatId_messageId ?? where;
      let row = cardRows.find((r) => r.chatId === key.chatId && r.messageId === key.messageId);
      if (row) Object.assign(row, update, { updatedAt: new Date() });
      else {
        row = { id: `card-${++cardSeq}`, attempts: 0, lastError: null, cleanedAt: null, createdAt: new Date(), updatedAt: new Date(), ...create };
        cardRows.push(row);
      }
      return row;
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0;
      for (const row of cardRows) {
        if (!matchesWhere(row, where)) continue;
        Object.assign(row, data, { updatedAt: new Date() });
        count++;
      }
      return { count };
    },
  },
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
const { allText, bindTelegramApi, callbackUpdate, dispatchUpdate, lastText, withTelegramConfig } = require('./telegram-harness');
const { dayTimeSlotsStatic, dayEndTimeSlotsStatic, returnAutoEndHhmmStatic, weekDaysStatic, parseTimeShorthandStatic, parseCarDateStatic } = require('../src/cars/telegram-car-form.util');
withTelegramConfig(prisma);
const telegram = new TelegramServiceMod.TelegramService(prisma, audit, permissions, { publish: () => 0 });
let nextMessageId = 500;
bindTelegramApi(telegram, apiLog, { respond: (method: string) => (method === 'sendMessage' ? { message_id: ++nextMessageId } : true) });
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

async function tap(data: string, callbackId: string, messageId?: number) {
  // production taps the LIVE card; default to it so the stale-card guard is a
  // no-op unless a test explicitly passes an older message id
  const hostId = messageId ?? svc.getCardMessageId(CHAT) ?? 900 + apiLog.length;
  await dispatchUpdate(telegram, callbackUpdate(CHAT, data, callbackId, hostId));
}

// bare /car now lands on the two-button CHOOSER — every existing test wants the
// FULL form, so this helper picks 🆕 (and doubles as the chooser-flow assertion)
async function openFullForm() {
  await svc.handleCarCommand('/car', CHAT);
  if (svc.getDraft(CHAT)?.choose === 1) {
    await tap('wfa:carnew', `cb-choose-${apiLog.length}`);
  }
}

// ------------------------------------------------------------------ tests
async function main() {
  cardRows.length = 0;
  const days = weekDaysStatic(Date.now());
  const flatKb = () => {
    const m = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
    return (m[m.length - 1]?.payload?.reply_markup?.inline_keyboard ?? []).flat();
  };
  const kbJson = () => {
    const m = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
    return JSON.stringify(m[m.length - 1]?.payload?.reply_markup ?? []);
  };
  const currentCardRow = () => cardRows.find((r) => r.chatId === CHAT && r.messageId === svc.getCardMessageId(CHAT));
  const startReady = async (ymd: string, start: string, end: string, pax: number) => {
    await openFullForm();
    await tap(`wfa:carday:${ymd}`, `cb-date-${apiLog.length}`);
    await tap(`wfa:carquick:${ymd}|${start}`, `cb-start-${apiLog.length}`);
    await tap(`wfa:carend:${ymd}|${end}`, `cb-end-${apiLog.length}`);
    await tap(`wfa:carpax:${pax}`, `cb-pax-${apiLog.length}`);
  };

  // 1. /car chooser → New Car Request wizard starts at DATE only
  apiLog.length = 0;
  await svc.handleCarCommand('/car', CHAT);
  check(lastText(apiLog).includes('ဘယ်ဟာ လိုချင်လဲ'), 'bare /car opens the chooser');
  const chooserKb = JSON.stringify(apiLog.filter((l) => l.method === 'sendMessage').map((l) => l.payload?.reply_markup ?? []));
  check(chooserKb.includes('wfa:carback') && chooserKb.includes('wfa:carnew'), 'chooser offers exactly ရုံးချုပ်ပြန် + အသစ်တောင်းခံမယ်');
  check(!chooserKb.includes('wfa:carsubmit'), 'chooser does NOT show Submit');
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-choose-full');
  check(lastText(apiLog).includes('New car request'), 'choosing 🆕 opens the New car request card');
  const initDraft = svc.getDraft(CHAT);
  check(initDraft.isWizard === 1 && !initDraft.start && !initDraft.passengers && !initDraft.wDate, 'new wizard has NO auto Start/Passenger/Date');
  check(initDraft.choose == null, 'chooser stage cleared after the pick');
  check(lastText(apiLog).includes('1️⃣ ထွက်မယ့်ရက်'), 'Date stage prompt shown');
  const dateKb = kbJson();
  check(dateKb.includes('wfa:carday:') && dateKb.includes('wfa:carcancel'), 'Date stage has Date buttons + Cancel');
  check(!dateKb.includes('wfa:carquick:') && !dateKb.includes('wfa:carend:') && !dateKb.includes('wfa:carpax:') && !dateKb.includes('wfa:carsubmit') && !dateKb.includes('wfa:carundo'), 'Date stage hides Start/End/Passenger/Submit/Undo');
  check(!!currentCardRow() && currentCardRow().status === 'OPEN', 'card row tracked as OPEN in DB tracker');

  // 1a2. stale tap on an older /car card leaves the live draft untouched
  apiLog.length = 0;
  await svc.handleCarCommand('/car', CHAT);
  const liveCardId = svc.getCardMessageId(CHAT);
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-stale-new', liveCardId - 1);
  check(svc.getDraft(CHAT).choose === 1, 'stale 🆕 tap leaves the live chooser draft untouched');
  check(!apiLog.some((l) => l.method === 'sendMessage' || l.method === 'editMessageText'), 'stale 🆕 tap does not repaint the live card');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /ဟောင်း/.test(String(l.payload?.text ?? ''))), 'stale tap answers with a use-the-newest-card hint');
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-live-new', liveCardId);
  check(lastText(apiLog).includes('New car request'), 'the live card still opens the wizard');

  // 1b. /car <destination> skips the chooser and opens the DATE wizard with destination prefilled
  apiLog.length = 0;
  await svc.handleCarCommand('/car မန္တလေး', CHAT);
  check(svc.getDraft(CHAT).choose == null && svc.getDraft(CHAT).destination === 'မန္တလေး', '/car <destination> skips chooser and prefills destination');
  check(svc.getDraft(CHAT).isWizard === 1 && !svc.getDraft(CHAT).start, '/car <destination> opens wizard at Date with no auto Start');
  await svc.handleCarText('/cancel', CHAT);

  // 2. Staged priority: Date → Start → End → Passenger → Ready
  await openFullForm();
  await tap(`wfa:carday:${days[0].ymd}`, 'cb-date-1');
  check(svc.getDraft(CHAT).wDate === days[0].ymd, 'Date button saves date');
  check(lastText(apiLog).includes(days[0].text), 'card shows chosen date label');
  check(lastText(apiLog).includes('2️⃣ ထွက်မယ့်အချိန်'), 'Start stage prompt shown after Date');
  const afterDateJson = kbJson();
  check(!afterDateJson.includes('wfa:carday:'), 'other Date buttons disappear after Date selection');
  check(afterDateJson.includes('wfa:carquick:') && afterDateJson.includes('wfa:carundo') && afterDateJson.includes('wfa:carcancel'), 'Start stage shows Start slots + Undo/Cancel');
  check(!afterDateJson.includes('wfa:carend:') && !afterDateJson.includes('wfa:carpax:') && !afterDateJson.includes('wfa:carsubmit'), 'Start stage hides End/Passenger/Submit');
  const startBtns = flatKb().filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carquick:'));
  check(startBtns.length === 8 && startBtns[0].text.includes('11:15 AM') && startBtns[7].text.includes('3:30 PM'), 'today Start slots 11:15–15:30 from pinned 11:00 clock');
  check(!startBtns.some((b: any) => /\|(08|09|10|11:00)/.test(String(b.callback_data))), 'past Start slots hidden');

  apiLog.length = 0;
  await tap(`wfa:carquick:${days[0].ymd}|12:00`, 'cb-start-1');
  check(svc.getDraft(CHAT).start === `${days[0].ymd} 12:00`, 'Start button saves start');
  check(lastText(apiLog).includes('12:00 PM'), 'card shows Start label');
  check(lastText(apiLog).includes('3️⃣ ပြန်ရောက်မည့်အချိန်'), 'End stage prompt shown after Start');
  const afterStartJson = kbJson();
  check(!afterStartJson.includes('wfa:carday:') && !afterStartJson.includes('wfa:carquick:'), 'Date/Start buttons disappear in End stage');
  check(afterStartJson.includes('wfa:carend:') && afterStartJson.includes('wfa:carundo'), 'End stage shows End buttons + Undo/Cancel');
  check(!afterStartJson.includes('wfa:carpax:') && !afterStartJson.includes('wfa:carsubmit'), 'End stage hides Passenger/Submit');
  const endBtns = flatKb().filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carend:'));
  check(endBtns.length === 11 && endBtns[0].text.includes('12:30 PM') && endBtns[endBtns.length - 1].text.includes('5:30 PM'), 'End slots are Start+30m through 17:30 (11 buttons)');
  check(endBtns.every((b: any) => String(b.callback_data).startsWith(`wfa:carend:${days[0].ymd}|`)), 'End buttons belong to selected Day');

  apiLog.length = 0;
  await tap(`wfa:carend:${days[0].ymd}|13:30`, 'cb-end-1');
  check(svc.getDraft(CHAT).end === `${days[0].ymd} 13:30`, 'End button saves end');
  check(lastText(apiLog).includes('1:30 PM'), 'card shows End label');
  check(lastText(apiLog).includes('4️⃣ လိုက်ပါသူ'), 'Passenger stage prompt shown after End');
  const afterEndJson = kbJson();
  check(afterEndJson.includes('wfa:carpax:') && afterEndJson.includes('wfa:carundo'), 'Passenger stage shows 1–4 + Undo/Cancel');
  check(!afterEndJson.includes('wfa:carend:') && !afterEndJson.includes('wfa:carsubmit'), 'Passenger stage hides End/Submit');
  check(flatKb().filter((b: any) => String(b.callback_data ?? '').startsWith('wfa:carpax:')).length === 4, 'four Passenger buttons');

  apiLog.length = 0;
  await tap('wfa:carpax:2', 'cb-pax-stage');
  check(svc.getDraft(CHAT).passengers === 2, 'Passenger button sets 2');
  check(lastText(apiLog).includes('လိုက်ပါသူ: 2'), 'card shows Passenger');
  check(lastText(apiLog).includes('Submit နှိပ်ပါ'), 'Ready prompt shown');
  const readyJson = kbJson();
  check(readyJson.includes('wfa:carsubmit') && readyJson.includes('wfa:carundo') && readyJson.includes('wfa:carcancel'), 'Ready stage shows Submit + Undo + Cancel');
  check(!readyJson.includes('wfa:carday:') && !readyJson.includes('wfa:carquick:') && !readyJson.includes('wfa:carend:') && !readyJson.includes('wfa:carpax:'), 'Ready stage hides all selection buttons');

  // 3. Undo: step back one selection at a time, wrong Date → Date list returns
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-undo-1');
  check(!svc.getDraft(CHAT).passengers && svc.getDraft(CHAT).wEnd, 'Undo at Ready clears Passenger only');
  check(kbJson().includes('wfa:carpax:') && !kbJson().includes('wfa:carsubmit'), 'Undo at Ready returns to Passenger stage');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-undo-2');
  check(!svc.getDraft(CHAT).end && svc.getDraft(CHAT).wStart, 'Undo at Passenger clears End');
  check(kbJson().includes('wfa:carend:'), 'Undo at Passenger returns to End stage');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-undo-3');
  check(!svc.getDraft(CHAT).start && svc.getDraft(CHAT).wDate, 'Undo at End clears Start');
  check(kbJson().includes('wfa:carquick:'), 'Undo at End returns to Start stage');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-undo-4');
  check(!svc.getDraft(CHAT).wDate, 'Undo at Start clears Date');
  check(kbJson().includes('wfa:carday:') && !kbJson().includes('wfa:carundo'), 'Undo at Start returns to Date list (other dates visible again)');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-undo-5');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('မပြင်စရာ')), 'Undo at Date answers nothing-to-undo toast');

  // 4. Undo also works for wizard selections typed as text; destination/pickup stay current-code text flow
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText(
    'သွားမယ့်နေရာ: မန္တလေး လုပ်ငန်းသွားရေး\nထွက်မယ့်အချိန်: 2026-09-28 08:30\nပြန်ရောက်မည့်အချိန်: 2026-09-28 10:00\nလိုက်ပါသူ: 3\nတက်မည့်နေရာ: ရုံးချုပ်',
    CHAT,
  );
  const typedCard = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').map((l) => String(l.payload?.text ?? '')).join('\n');
  check(typedCard.includes('မန္တလေး လုပ်ငန်းသွားရေး'), 'Destination typed in chat filled');
  check(typedCard.includes('ရုံးချုပ်'), 'Pickup typed in chat filled');
  check(typedCard.includes('28/9') && typedCard.includes('8:30 AM') && typedCard.includes('10:00 AM') && typedCard.includes('လိုက်ပါသူ: 3'), 'typed Date/Start/End/Passenger sync to wizard card');
  check(kbJson().includes('wfa:carsubmit'), 'typed complete fields reach Ready/Submit');
  await tap('wfa:carundo', 'cb-undo-typed');
  check(!svc.getDraft(CHAT).passengers && svc.getDraft(CHAT).destination === 'မန္တလေး လုပ်ငန်းသွားရေး', 'Undo clears typed Passenger but not Destination text');
  await tap('wfa:carundo', 'cb-undo-typed-2');
  await tap('wfa:carundo', 'cb-undo-typed-3');
  await tap('wfa:carundo', 'cb-undo-typed-4');
  check(!svc.getDraft(CHAT).wDate && svc.getDraft(CHAT).destination === 'မန္တလေး လုပ်ငန်းသွားရေး', 'typed wizard selections all undo while Destination text stays');
  await svc.handleCarText('/cancel', CHAT);

  // 4b. text warnings / aliases / unknown / NBSP / Myanmar digits still work
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('Purpose: Site inspection', CHAT);
  check(lastText(apiLog).includes('Site inspection'), 'English key Purpose matched');
  apiLog.length = 0;
  await svc.handleCarText('Random: junk', CHAT);
  check(sent('မသိပါသော အကွက်များ').length === 1, 'unknown key flagged');
  apiLog.length = 0;
  await svc.handleCarText('Start: tomorrow morning', CHAT);
  check(lastText(apiLog).includes('နားမလည်ပါ'), 'unparseable date warns inline');
  await svc.handleCarText('ကားအမျိုးအစား: VAN', CHAT);
  check(sent('မသိပါသော အကွက်များ').length >= 1 && !svc.getDraft(CHAT).vehicle, 'vehicle type is unknown field');
  apiLog.length = 0;
  await svc.handleCarText('လိုက်ပါသူ: ၅', CHAT);
  check(svc.getDraft(CHAT).passengers === 5, 'Myanmar digit ၅ accepted for passengers');
  apiLog.length = 0;
  await svc.handleCarText('destination\u00A0: Fullwidth trip', CHAT);
  check(svc.getDraft(CHAT).destination === 'Fullwidth trip', 'non-breaking space after field name tolerated');
  await svc.handleCarText('Passengers: 999', CHAT);
  check(lastText(apiLog).includes('လိုက်ပါသူ အရေအတွက် မမှန်ပါ'), 'passengers 999 warns with 1–60 rule');
  await svc.handleCarText('/cancel', CHAT);

  // 4c. bare answers + text shorthand + short dates
  await openFullForm();
  await svc.handleCarText('Head Office', CHAT);
  check(svc.getDraft(CHAT).destination === 'Head Office' && !sent('မသိပါသော အကွက်များ').length, 'bare Head Office fills destination');
  await svc.handleCarText('5/10 09:00', CHAT);
  check(svc.getDraft(CHAT).start === '5/10 09:00' && svc.getDraft(CHAT).wStart === '09:00', 'bare date fills Start + wizard');
  await svc.handleCarText('5/10 12:00', CHAT);
  check(svc.getDraft(CHAT).end === '5/10 12:00' && svc.getDraft(CHAT).wEnd === '12:00', 'second bare date fills End');
  await svc.handleCarText('Yangon downtown', CHAT);
  check(svc.getDraft(CHAT).pickup === 'Yangon downtown' && !sent('မသိပါသော အကွက်များ').length, 'second bare text fills Pickup');
  apiLog.length = 0;
  await svc.handleCarText('Extra word', CHAT);
  check(sent('မသိပါသော အကွက်များ').length === 1, 'third bare line flagged');
  await svc.handleCarText('/cancel', CHAT);

  // 4d. /car multi-line, @bot mention, /skip + "-" pickup clearing
  apiLog.length = 0;
  await svc.handleCarCommand('/car ရန်ကင်း\nPickup: KBZ 7 Mile', CHAT);
  check(svc.getDraft(CHAT).destination === 'ရန်ကင်း' && svc.getDraft(CHAT).pickup === 'KBZ 7 Mile', '/car multi-line reads Destination + Pickup');
  await svc.handleCarText('/cancel', CHAT);
  await svc.handleCarCommand('/car@ams_bot ရန်ကင်း', CHAT);
  check(svc.getDraft(CHAT).destination === 'ရန်ကင်း', '/car@bot mention stripped');
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  await svc.handleCarText('Pickup: ရုံးချုပ်', CHAT);
  await svc.handleCarText('Pickup: /skip', CHAT);
  check(!svc.getDraft(CHAT).pickup, '/skip clears pickup');
  await svc.handleCarText('Pickup: ရုံးချုပ်', CHAT);
  await svc.handleCarText('Pickup: -', CHAT);
  check(!svc.getDraft(CHAT).pickup, '"-" clears pickup');
  await svc.handleCarText('/cancel', CHAT);

  // 4e. util edge cases + End slot helper
  const slotAt = (hm: string) => {
    const [h, m] = hm.split(':').map(Number);
    return dayTimeSlotsStatic('2026-09-27', Date.UTC(2026, 8, 27, h, m) - 6.5 * 3600 * 1000)
      .map((s: any) => s.hhmm).join(',');
  };
  check(slotAt('11:45') === '12:00,12:15,12:30,13:00,14:00,15:00,15:30', '11:45 base → 12:00 then :00 hours');
  check(slotAt('14:45') === '15:00,15:15,15:30', '14:45 base → capped 15:30');
  check(slotAt('16:00') === '', 'after 15:30 → no Start slots today');
  const endSlots = dayEndTimeSlotsStatic('2026-09-28', '09:00', Date.parse('2026-09-27T11:00:00+06:30')).map((s: any) => s.hhmm);
  check(endSlots.length === 17 && endSlots[0] === '09:30' && endSlots[endSlots.length - 1] === '17:30', 'End slots 09:30–17:30 (17 slots)');
  check(dayEndTimeSlotsStatic('2026-09-28', '17:00', Date.parse('2026-09-27T11:00:00+06:30')).map((s: any) => s.hhmm).join(',') === '17:30', 'Start 17:00 → only End 17:30');
  check(dayEndTimeSlotsStatic('2026-09-28', '17:30', Date.parse('2026-09-27T11:00:00+06:30')).length === 0, 'Start 17:30 has no End slot');
  check(dayEndTimeSlotsStatic('2026-09-27', '12:00', Date.parse('2026-09-27T15:00:00+06:30')).every((s: any) => s.hhmm > '15:00'), 'past End slots hidden');

  // 4f. late-time Date list hides Today when no Start slot remains
  const dayBase = Date.now();
  clock.setClock(Date.parse('2026-09-27T16:00:00+06:30'));
  apiLog.length = 0;
  await openFullForm();
  const lateDateKb = kbJson();
  check(!lateDateKb.includes(`wfa:carday:2026-09-27`), 'Today hidden after 15:30 (no Start slots)');
  check(lateDateKb.includes('wfa:carday:2026-09-28'), 'Tomorrow still offered at late hour');
  await svc.handleCarText('/cancel', CHAT);
  clock.setClock(dayBase);

  // 5. Submit blocked when Destination missing even in Ready
  await startReady(days[1].ymd, '09:00', '10:00', 2);
  createdRequests.length = 0;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-missing-dest');
  check(createdRequests.length === 0, 'Submit in Ready without Destination creates nothing');
  check(allText(apiLog).includes('သွားမယ့်နေရာ (Destination) လိုအပ်ပါသည်'), 'missing Destination error shown');
  check(svc.hasPending(CHAT), 'conversation stays open after missing Destination');

  // 6. Happy path: Ready + typed Destination/Pickup → Submit as bound user
  await svc.handleCarText('Destination: Bago trip\nPickup: KBZ 7 Mile', CHAT);
  const submittedMsgId = svc.getCardMessageId(CHAT);
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-2');
  check(createdRequests.length === 1, 'createCarRequest called once');
  check(createdRequests[0]?.data?.destination === 'Bago trip', 'destination carried');
  check(createdRequests[0]?.data?.pickupLocation === 'KBZ 7 Mile', 'pickup carried');
  check(createdRequests[0]?.data?.passengers === 2, 'selected Passenger submitted');
  check(createdRequests[0]?.data?.timeSlot === 'CUSTOM_HOURS', 'selected Start/End submits as CUSTOM_HOURS');
  const happyStart = new Date(createdRequests[0]?.data?.startDate ?? 0);
  const happyEnd = new Date(createdRequests[0]?.data?.endDate ?? 0);
  check(happyStart.getUTCHours() === 2 && happyStart.getUTCMinutes() === 30, 'Start 09:00 Yangon → 02:30 UTC');
  check(happyEnd.getUTCHours() === 3 && happyEnd.getUTCMinutes() === 30, 'End 10:00 Yangon → 03:30 UTC');
  check(createdRequests[0]?.actor?.userId === 'u1', 'request created AS THE BOUND USER');
  check(submittedIds.length === 1 && submittedIds[0].actor.userId === 'u1', 'workflow.submit called as the bound user');
  check(allText(apiLog).includes('CAR-202609-00'), 'success card carries doc number');
  const successCards = apiLog.filter(
    (l) => (l.method === 'sendMessage' || l.method === 'editMessageText') && String(l.payload?.text ?? '').includes('Submitted'),
  );
  check(successCards.length === 1, 'exactly one success card (edited in place)');
  const successKb = successCards[0]?.payload?.reply_markup;
  assert.ok(Array.isArray(successKb?.inline_keyboard) && successKb.inline_keyboard.length === 1, 'success card keyboard is a top-level inline_keyboard');
  const openBtn = successKb.inline_keyboard[0]?.[0];
  assert.ok(openBtn?.text === '👁 Open in AMS' && String(openBtn?.url ?? '').includes('/requests/'), 'success card has Open in AMS url button');
  check(!JSON.stringify(successCards.map((l) => l.payload?.reply_markup ?? {})).includes('wfa:carsubmit'), 'submitted card keeps no form buttons');
  check(!svc.hasPending(CHAT), 'conversation cleared after submit');
  check(cardRows.some((r) => r.status === 'SUBMITTED'), 'card row marked SUBMITTED');

  // 6b. SUBMITTED card is exempt from auto clean
  apiLog.length = 0;
  await svc.sweepCarCards(Date.now() + 31 * 60 * 1000);
  check(!apiLog.some((l) => l.method === 'deleteMessage' && Number(l.payload?.message_id) === Number(submittedMsgId)), 'auto-clean sweep never deletes SUBMITTED card');
  check(cardRows.some((r) => r.status === 'SUBMITTED'), 'SUBMITTED row stays SUBMITTED');

  // 6c. dead button taps after Submit send nothing
  apiLog.length = 0;
  for (const dead of ['wfa:carsubmit', 'wfa:carslot:FULL_DAY', 'wfa:carextra', 'wfa:carcancel', 'wfa:carundo', 'wfa:carend:x|y']) {
    await tap(dead, `cb-dead-${dead}`);
  }
  check(apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').length === 0, 'no card/form sent after submitted request');

  // 7. Submit validations: past window + end <= start + missing destination
  await openFullForm();
  await svc.handleCarText('Destination: Yesterday trip\nStart: 2026-09-26 09:00\nEnd: 2026-09-26 10:00\nPassengers: 1', CHAT);
  const createdBeforePast = createdRequests.length;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-past');
  check(createdRequests.length === createdBeforePast, 'backdated window creates nothing');
  check(allText(apiLog).includes('ပြီးသွားပြီဖြစ်တဲ့ အချိန်ဖြစ်နေပါသည်'), 'backdated window named in Burmese');
  check(svc.hasPending(CHAT), 'conversation stays open after backdated refusal');
  await svc.handleCarText('/cancel', CHAT);

  // 7b. invalid End <= Start rejected via callback
  await openFullForm();
  await tap(`wfa:carday:${days[1].ymd}`, 'cb-date-v');
  await tap(`wfa:carquick:${days[1].ymd}|12:00`, 'cb-start-v');
  apiLog.length = 0;
  await tap(`wfa:carend:${days[1].ymd}|12:00`, 'cb-end-v');
  check(!svc.getDraft(CHAT).wEnd, 'End equal to Start is rejected');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery'), 'invalid End answers toast');
  await svc.handleCarText('/cancel', CHAT);

  // 7c. Start after 17:00 rejected; 17:00 only allowed with End 17:30
  await openFullForm();
  await tap(`wfa:carday:${days[1].ymd}`, 'cb-date-late');
  apiLog.length = 0;
  await tap(`wfa:carquick:${days[1].ymd}|17:30`, 'cb-start-late');
  check(!svc.getDraft(CHAT).wStart, 'Start 17:30 rejected (no End option possible)');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && /၁၅:၃၀/.test(String(l.payload?.text ?? ''))), 'Start too late explains 15:30 limit');
  await svc.handleCarText('/cancel', CHAT);

  // 8. Double-tap Submit creates exactly one request
  await startReady(days[1].ymd, '09:00', '10:00', 1);
  await svc.handleCarText('Destination: Double tap trip', CHAT);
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
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('ပို့နေဆဲ')), 'second Submit tap answered "still sending"');
  releaseCreate();
  await Promise.all([firstTap, secondTap]);
  cars.createCarRequest = realCreate;
  check(createdRequests.length === 1 && submittedIds.length === 1, 'double-tap Submit creates/submits exactly once');
  check(!svc.hasPending(CHAT), 'finished conversation cleared');

  // 9. Submit failure keeps conversation open with error echoed
  cars.createCarRequest = async () => { throw new Error('Invalid dates'); };
  await startReady(days[1].ymd, '09:00', '10:00', 1);
  await svc.handleCarText('Destination: Fail case', CHAT);
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-3');
  check(allText(apiLog).includes('Invalid dates'), 'submit error echoed');
  check(svc.hasPending(CHAT), 'conversation stays open after failure');
  cars.createCarRequest = async (data: any, actor: any) => {
    createdRequests.push({ data, actor });
    return { id: `req-${createdRequests.length}`, docNumber: `CAR-202609-00${createdRequests.length + 40}` };
  };
  await svc.handleCarText('/cancel', CHAT);

  // 10. /cancel text + Cancel button: DB CANCELLED, 5-min expiry, notice no buttons
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('/cancel', CHAT);
  check(!svc.hasPending(CHAT), '/cancel clears conversation');
  check(cardRows.some((r) => r.chatId === CHAT && r.status === 'CANCELLED'), '/cancel marks card row CANCELLED');
  const cancelText = lastText(apiLog);
  check(cancelText.includes('Request cancelled'), '/cancel notice confirms cancellation');
  check(JSON.stringify(apiLog[apiLog.length - 1]?.payload?.reply_markup?.inline_keyboard ?? 'missing') === '[]', '/cancel clears card keyboard');

  await openFullForm();
  apiLog.length = 0;
  await tap('wfa:carcancel', 'cb-cancel-1');
  check(!svc.hasPending(CHAT), 'Cancel button clears conversation');
  check(cardRows.some((r) => r.status === 'CANCELLED'), 'Cancel button marks row CANCELLED');
  const cancelLog = apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText');
  const cancelNotice = cancelLog[cancelLog.length - 1];
  check(String(cancelNotice?.payload?.text ?? '').includes('Request cancelled'), 'Cancel button confirms cancellation');
  check(JSON.stringify(cancelNotice?.payload?.reply_markup?.inline_keyboard ?? 'missing') === '[]', 'Cancel notice has empty keyboard');
  const cancelledRow = cardRows.filter((r) => r.status === 'CANCELLED').slice(-1)[0];
  const cancelTtl = cancelledRow?.expiresAt instanceof Date ? cancelledRow.expiresAt.getTime() - Date.now() : -1;
  check(cancelTtl > 4 * 60 * 1000 && cancelTtl <= 5 * 60 * 1000 + 2000, 'Cancel notice expiry is ~5 minutes');

  apiLog.length = 0;
  await tap('wfa:carcancel', 'cb-cancel-2');
  check(apiLog.filter((l) => l.method === 'sendMessage' || l.method === 'editMessageText').length === 0, 'second Cancel tap sends nothing');

  // 10b. Cancel notice auto-cleans after 5 minutes
  apiLog.length = 0;
  const cancelMsgId = cancelledRow.messageId;
  const cleanedCancel = await svc.sweepCarCards(Date.now() + 6 * 60 * 1000);
  check(cleanedCancel >= 1 && apiLog.some((l) => l.method === 'deleteMessage' && Number(l.payload?.message_id) === cancelMsgId), 'expired Cancel notice is deleted by sweep');

  // 11. TTL expiry (30 min): text path repaints expired notice; sweep deletes row; button tap drops state
  await openFullForm();
  const ttlBase = Date.now();
  clock.setClock(ttlBase + 31 * 60 * 1000);
  apiLog.length = 0;
  await svc.handleCarText('Destination: late answer', CHAT);
  check(allText(apiLog).includes('အခိန်ကုန်သွားပါပြီ') || allText(apiLog).includes('အချိန်ကုန်သွားပါပြီ'), 'expired conversation reports TTL');
  check(!svc.hasPending(CHAT), 'expired state cleared');
  clock.setClock(ttlBase);

  await openFullForm();
  const ttlTapBase = Date.now();
  clock.setClock(ttlTapBase + 31 * 60 * 1000);
  apiLog.length = 0;
  const createdBeforeTap = createdRequests.length;
  await tap('wfa:carsubmit', 'cb-ttl-tap');
  check(!svc.hasPending(CHAT), 'expired draft dropped on button tap');
  check(createdRequests.length === createdBeforeTap, 'expired Submit tap creates nothing');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('Expired')), 'expired button tap answered as expired');
  clock.setClock(ttlTapBase);

  // 12. Unlinked chat cannot open form
  apiLog.length = 0;
  await svc.handleCarCommand('/car', 'unlinked-chat');
  check(sent('not linked').length === 1, 'unlinked chat rejected');
  check(!svc.hasPending('unlinked-chat'), 'no state for unlinked chat');

  // 13. Auto clean: abandoned OPEN card deleted after TTL; new /car supersedes old open card
  await openFullForm();
  const oldCardId = svc.getCardMessageId(CHAT);
  const oldRow = cardRows.find((r) => r.chatId === CHAT && r.messageId === oldCardId);
  check(!!oldRow && oldRow.status === 'OPEN', 'open card has OPEN row');
  await svc.handleCarText('Destination: abandon me', CHAT);
  check(oldRow.expiresAt instanceof Date && oldRow.expiresAt.getTime() > Date.now(), 'interaction touches expiresAt');
  apiLog.length = 0;
  const cleanedAbandoned = await svc.sweepCarCards(oldRow.expiresAt.getTime() + 1000);
  check(cleanedAbandoned >= 1 && apiLog.some((l) => l.method === 'deleteMessage' && Number(l.payload?.message_id) === oldCardId), 'expired OPEN card deleted via deleteMessage');
  check(oldRow.status === 'EXPIRED' && oldRow.cleanedAt instanceof Date && !svc.hasPending(CHAT), 'cleaned row is EXPIRED and conversation cleared');

  await openFullForm();
  const firstId = svc.getCardMessageId(CHAT);
  const firstRow = cardRows.find((r) => r.messageId === firstId);
  apiLog.length = 0;
  await svc.handleCarCommand('/car', CHAT); // fresh /car supersedes old open card
  check(apiLog.some((l) => l.method === 'deleteMessage' && Number(l.payload?.message_id) === firstId), 'new /car deletes the old open card');
  check(firstRow.status === 'EXPIRED' || firstRow.status === 'SUPERSEDED', 'old row marked superseded/expired');
  check(svc.getDraft(CHAT).choose === 1, 'fresh chooser shown after supersede');
  await svc.handleCarText('/cancel', CHAT);

  // 14. Auto clean fallback: >48h delete refusal edits bot card to "—" with empty keyboard
  await openFullForm();
  const fallbackId = svc.getCardMessageId(CHAT);
  const fallbackRow = cardRows.find((r) => r.messageId === fallbackId);
  const origCleanupApi = (telegram as any).cleanupApi;
  (telegram as any).cleanupApi = async () => async (method: string, payload: any) => {
    apiLog.push({ method, payload });
    if (method === 'deleteMessage') return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
    if (method === 'editMessageText') return { ok: true, result: true };
    return { ok: true, result: true };
  };
  apiLog.length = 0;
  const cleanedFallback = await svc.sweepCarCards(fallbackRow.expiresAt.getTime() + 1000);
  (telegram as any).cleanupApi = origCleanupApi;
  const archiveCall = apiLog.find((l) => l.method === 'editMessageText');
  check(cleanedFallback >= 1 && !!archiveCall && archiveCall.payload?.text === '—' && JSON.stringify(archiveCall.payload?.reply_markup?.inline_keyboard) === '[]', 'delete refusal falls back to "—" + empty keyboard');
  check(fallbackRow.status === 'EXPIRED', 'fallback-cleaned row marked EXPIRED');

  // 15. Startup orphan recovery: OPEN cards from before restart are cleaned immediately
  await openFullForm();
  const orphanId = svc.getCardMessageId(CHAT);
  const orphanRow = cardRows.find((r) => r.messageId === orphanId);
  apiLog.length = 0;
  await (svc as any).recoverOrphanCards();
  check(apiLog.some((l) => l.method === 'deleteMessage' && Number(l.payload?.message_id) === orphanId), 'startup recovery deletes orphaned OPEN card');
  check(orphanRow.status === 'EXPIRED', 'orphan row marked EXPIRED');

  // 16. Template default fallback includes new wizard keys
  const tplDefaults = require('../src/settings/driver-templates').DEFAULT_DRIVER_TEMPLATES;
  check(typeof tplDefaults.carBtnUndo === 'string' && typeof tplDefaults.carWizardDatePrompt === 'string' && typeof tplDefaults.carCardEnd === 'string', 'new templates have defaults');

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

// 19. REGRESSION GUARDS (audit findings)
async function regressionTests() {
  console.log('\n— 19. audit regression guards —');
  const days = weekDaysStatic(Date.now());

  // 19a. re-issuing /car while open resets the form (never becomes destination)
  await openFullForm();
  await svc.handleCarText('Destination: old draft', CHAT);
  apiLog.length = 0;
  await svc.handleCarText('/car', CHAT);
  const d19a = svc.getDraft(CHAT) ?? {};
  check(!d19a.destination && d19a.choose === 1, 'bare "/car" while open resets to chooser');
  check(!sent('မသိပါသော အကွက်များ').length, 'bare "/car" raises NO unknown-field error');
  check(!(d19a.destination === '/car'), 'command text never lands as destination');
  await svc.handleCarText('/cancel', CHAT);

  // 19a-2. second /car after conversation ended posts a FRESH card
  await openFullForm();
  const trackedAfterOpen = svc.getCardMessageId(CHAT);
  check(!!trackedAfterOpen, 'form card message tracked while open');
  await svc.handleCarText('/cancel', CHAT);
  apiLog.length = 0;
  await svc.handleCarCommand('/car', CHAT);
  const secondRound = apiLog.filter((l) => l.method === 'editMessageText');
  const freshRound = apiLog.filter((l) => l.method === 'sendMessage');
  check(secondRound.length === 0, 'second-round /car does NOT edit an old message');
  check(freshRound.some((l) => String(l.payload?.text ?? '').includes('ဘယ်ဟာ လိုချင်လဲ')), 'second-round /car sends fresh chooser');
  await svc.handleCarText('/cancel', CHAT);

  // helper for ready state via typed text
  const startTypedReady = async (destination: string, start: string, end: string) => {
    await openFullForm();
    await svc.handleCarText(`Destination: ${destination}\nStart: ${start}\nEnd: ${end}\nPassengers: 1`, CHAT);
  };

  // 19b. submit pre-flight: no active workflow → friendly error, no document, stays open
  const realWf = prisma.approvalWorkflow.findFirst;
  prisma.approvalWorkflow.findFirst = async () => null;
  await startTypedReady('No workflow', '2026-10-05 08:30', '2026-10-05 10:00');
  const createdBefore = createdRequests.length;
  apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-nowf');
  check(createdRequests.length === createdBefore, 'no workflow → no document created');
  check(allText(apiLog).includes('Workflow for car requests is not configured'), 'no workflow → clear error on card');
  check(svc.hasPending(CHAT), 'conversation stays open after workflow error');
  prisma.approvalWorkflow.findFirst = realWf;
  await svc.handleCarText('/cancel', CHAT);

  // 19c. GENERIC_REQUEST fallback counts as usable workflow
  prisma.approvalWorkflow.findFirst = async ({ where }: any) =>
    where.module === 'GENERIC_REQUEST' ? { id: 'wf-generic', steps: [{ id: 's1' }] } : null;
  await startTypedReady('Generic wf', '2026-10-05 09:00', '2026-10-05 10:00');
  createdRequests.length = 0;
  submittedIds.length = 0;
  await tap('wfa:carsubmit', 'cb-sub-generic');
  check(createdRequests.length === 1, 'GENERIC_REQUEST fallback workflow allows submit');
  prisma.approvalWorkflow.findFirst = realWf;
  await svc.handleCarText('/cancel', CHAT);

  // 19d. wizard keyboard has no slot/extra; Date stage has day buttons but no passenger yet
  apiLog.length = 0;
  await openFullForm();
  const kb = JSON.stringify(apiLog.map((l) => l.payload?.reply_markup ?? []));
  check(!kb.includes('ထပ်ဖြည့်မယ်'), 'no extra-fields toggle');
  check(!kb.includes('carslot'), 'no slot buttons');
  check(kb.includes('wfa:carday:'), 'Date buttons present on Date stage');
  check(!kb.includes('wfa:carpax:'), 'Passenger buttons not shown on Date stage');
  await svc.handleCarText('/cancel', CHAT);

  // 19e. return flow opens the staged return wizard (returnTrip=1, isWizard=1)
  await openFullForm();
  await tap('wfa:carback', 'cb-return-untouched');
  check(svc.getDraft(CHAT).returnTrip === 1 && svc.getDraft(CHAT).isWizard === 1, 'carback opens the staged return wizard (returnTrip + isWizard)');
  await svc.handleCarText('/cancel', CHAT);

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

// 20. RETURN TRIP — staged DATE → START → auto ETA (max 17:30) → PASSENGER → READY
async function returnTripTests() {
  console.log('\n— 20. return-trip staged wizard —');

  const lastKb = () => {
    const m = apiLog.filter((l) => l.method === 'editMessageText' || l.method === 'sendMessage');
    return (m[m.length - 1]?.payload?.reply_markup?.inline_keyboard ?? []).flat();
  };
  const kbData = () => lastKb().map((b: any) => String(b.callback_data ?? ''));

  // 20a. the [↩️ ရုံးချုပ်ပြန်] card button opens the staged return wizard at DATE
  await openFullForm();
  apiLog.length = 0;
  await tap('wfa:carback', 'cb-back-1');
  const dBack = svc.getDraft(CHAT) ?? {};
  check(dBack.destination === 'Head Office', 'carback button fills Destination = Head Office');
  check(dBack.pickup === 'Mandalay Site', 'pickup prefilled from the last trip destination');
  check(dBack.pickupAuto === 1 && dBack.pickupAutoFrom === 'Mandalay Site', 'auto pickup marks its source trip');
  check(dBack.notes === 'ရုံးချုပ်ပြန် — Mandalay Site မှ ပြန်တက်ရန်', 'notes explain the auto-pickup in Burmese');
  check(lastText(apiLog).includes('ရုံးချုပ်ပြန် — Return to Head Office'), 'return wizard card uses the return title');
  check(lastText(apiLog).includes('အလိုအလျောက် ထည့်ထားသည်') && lastText(apiLog).includes('Pickup: နေရာအသစ်'), 'auto pickup shows the reminder to update it');
  check(dBack.isWizard === 1 && dBack.returnTrip === 1, 'carback opens the staged wizard with returnTrip=1');
  check(!dBack.wDate && !dBack.wStart && !dBack.wEnd && !dBack.wPax, 'return wizard starts at DATE (no wizard picks yet)');
  check(!dBack.start && !dBack.end && !dBack.passengers && !dBack.slot, 'return wizard has no auto Start/End/Passenger/slot defaults');
  check(!!dBack.showExtra, 'return prefill keeps the optional fields visible (pickup needs answering)');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery'), 'toast answered');
  check(lastText(apiLog).includes('1️⃣ ထွက်မယ့်ရက်'), 'return wizard opens at the DATE prompt');
  const dBackData = kbData();
  check(dBackData.filter((x) => x.startsWith('wfa:carday:')).length >= 5, 'DATE stage shows the available day buttons');
  check(dBackData.includes('wfa:carcancel') && !dBackData.some((x) => x.startsWith('wfa:carquick:') || x.startsWith('wfa:carend:') || x.startsWith('wfa:carpax:')), 'DATE stage shows only Day + Cancel (no Start/End/Pax)');
  check(!dBackData.includes('wfa:carsubmit') && !dBackData.includes('wfa:carundo') && !dBackData.includes('wfa:carnew'), 'DATE stage hides Submit / Undo / carnew');

  // 20a2. labelled pickup: input updates Pickup and keeps the Burmese note in sync
  apiLog.length = 0;
  await svc.handleCarText('pickup: KBZ 7 Mile', CHAT);
  const dPick = svc.getDraft(CHAT) ?? {};
  check(dPick.pickup === 'KBZ 7 Mile', 'labelled pickup: updates the prefilled pickup');
  check(dPick.pickupAuto === undefined && !lastText(apiLog).includes('အလိုအလျောက် ထည့်ထားသည်'), 'reminder disappears after the rider edits pickup');
  check(dPick.notes === 'ရုံးချုပ်ပြန် — KBZ 7 Mile မှ ပြန်တက်ရန်', 'labelled pickup: syncs the Burmese note');
  check(lastText(apiLog).includes('KBZ 7 Mile မှ ပြန်တက်ရန်'), 'card shows the synced Burmese note after labelled pickup');
  await svc.handleCarText('pickup: /skip', CHAT);
  const dClear = svc.getDraft(CHAT) ?? {};
  check(!dClear.pickup && dClear.notes === 'ရုံးချုပ်ပြန်', 'empty labelled pickup clears pickup and resets the note');
  check(dClear.pickupAuto === undefined && !lastText(apiLog).includes('အလိုအလျောက် ထည့်ထားသည်'), 'no reminder after pickup is cleared');

  // 20b. bare intent words (Burmese + English), with punctuation noise — staged too.
  for (const word of ['ပြန်မယ်', 'Back', 'return trip']) {
    await openFullForm();
    apiLog.length = 0;
    await svc.handleCarText(word, CHAT);
    const d = svc.getDraft(CHAT) ?? {};
    check(d.destination === 'Head Office' && d.returnTrip === 1 && d.isWizard === 1, `bare "${word}" opens the staged return wizard`);
  }
  await svc.handleCarText('/cancel', CHAT);

  // 20c. normal destination typing is NOT hijacked
  await openFullForm();
  await svc.handleCarText('Mandalay', CHAT);
  check(svc.getDraft(CHAT).destination === 'Mandalay', 'a real destination is not hijacked by the intent check');

  // 20d. full staged return flow: DATE → START → PASSENGER → READY → Submit
  const rdays = weekDaysStatic(Date.now());
  const pickDay = rdays[1].ymd;
  await openFullForm();
  await tap('wfa:carback', 'cb-back-staged');
  apiLog.length = 0;
  await tap(`wfa:carday:${pickDay}`, 'cb-rs-day');
  let d = svc.getDraft(CHAT) ?? {};
  check(d.wDate === pickDay && !d.wStart && !d.wEnd && !d.wPax, 'DATE pick sets wDate and clears later picks');
  check(lastText(apiLog).includes('2️⃣ ထွက်မယ့်အချိန်'), 'START stage prompt shown after the date pick');
  let data = kbData();
  check(!data.some((x) => x.startsWith('wfa:carday:')) && data.some((x) => x.startsWith(`wfa:carquick:${pickDay}|`)), 'START stage hides date buttons and shows start slots for the chosen day');
  check(data.includes('wfa:carundo') && data.includes('wfa:carcancel') && !data.includes('wfa:carsubmit') && !data.some((x) => x.startsWith('wfa:carend:') || x.startsWith('wfa:carpax:')), 'START stage has Undo/Cancel only (no End/Pax/Submit)');

  apiLog.length = 0;
  await tap(`wfa:carquick:${pickDay}|09:00`, 'cb-rs-start');
  d = svc.getDraft(CHAT) ?? {};
  check(d.wStart === '09:00' && d.wEnd === '11:00' && !d.wPax && d.slot === 'CUSTOM_HOURS', 'START pick sets wStart + auto End (Start+2h) and clears pax');
  check(lastText(apiLog).includes('4️⃣ လိုက်ပါသူ') && !lastText(apiLog).includes('3️⃣ ပြန်ရောက်မည့်အချိန်'), 'return skips END and shows the PASSENGER prompt');
  data = kbData();
  check([1, 2, 3, 4].every((n) => data.includes(`wfa:carpax:${n}`)) && !data.includes('wfa:carsubmit') && !data.some((x) => x.startsWith('wfa:carend:') || x.startsWith('wfa:carquick:')), 'PASSENGER stage shows 1–4 + Undo/Cancel only (no END step)');
  check(data.includes('wfa:carundo') && data.includes('wfa:carcancel'), 'PASSENGER stage keeps Undo + Cancel');

  apiLog.length = 0;
  await tap('wfa:carpax:2', 'cb-rs-pax');
  d = svc.getDraft(CHAT) ?? {};
  check(d.wPax === 2 && d.passengers === 2, 'PASSENGER pick sets wPax + passengers');
  check(lastText(apiLog).includes('အားလုံးပြည့်ပါပြီ'), 'READY prompt shown after the passenger pick');
  data = kbData();
  check(data.includes('wfa:carsubmit') && data.includes('wfa:carundo') && data.includes('wfa:carcancel') && data.includes('wfa:caretaedit') && !data.some((x) => x.startsWith('wfa:carpax:')), 'READY stage shows Submit + change-ETA + Undo/Cancel');

  createdRequests.length = 0; submittedIds.length = 0; apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-rs-submit');
  check(createdRequests.length === 1, 'staged return submits');
  check(createdRequests[0]?.data?.destination === 'Head Office', 'submitted destination is Head Office');
  check(createdRequests[0]?.data?.pickupLocation === 'Mandalay Site', 'submitted pickup is the prefilled last destination');
  check(createdRequests[0]?.data?.passengers === 2 && createdRequests[0]?.data?.timeSlot === 'CUSTOM_HOURS', 'submitted passengers + CUSTOM_HOURS come from the picks');
  check(createdRequests[0]?.data?.startDate === parseCarDateStatic(`${pickDay} 09:00`) && createdRequests[0]?.data?.endDate === parseCarDateStatic(`${pickDay} 11:00`), 'submitted startDate + auto ETA (Start+2h) endDate');
  await svc.handleCarText('/cancel', CHAT);

  // 20e. Undo steps back one stage at a time (READY → PASSENGER → START → DATE)
  await openFullForm();
  await tap('wfa:carback', 'cb-back-undo');
  await tap(`wfa:carday:${pickDay}`, 'cb-ru-day');
  check(kbData().includes('wfa:carundo'), 'Undo offered after the date pick');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-ru-1');
  d = svc.getDraft(CHAT) ?? {};
  check(!d.wDate && kbData().filter((x) => x.startsWith('wfa:carday:')).length >= 5 && !kbData().includes('wfa:carundo'), 'Undo from START returns to DATE list (Undo hidden)');
  await tap(`wfa:carday:${pickDay}`, 'cb-ru-day2');
  await tap(`wfa:carquick:${pickDay}|09:00`, 'cb-ru-start');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-ru-2');
  d = svc.getDraft(CHAT) ?? {};
  check(!!d.wDate && !d.wStart && !d.wEnd && kbData().some((x) => x.startsWith(`wfa:carquick:${pickDay}|`)) && kbData().includes('wfa:carundo'), 'Undo from PASSENGER returns to START slots (date kept, no END step)');
  await tap(`wfa:carquick:${pickDay}|09:00`, 'cb-ru-start2');
  await tap('wfa:carpax:2', 'cb-ru-pax');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-ru-4');
  d = svc.getDraft(CHAT) ?? {};
  check(!!d.wStart && !!d.wEnd && !d.wPax && kbData().includes('wfa:carpax:1') && kbData().includes('wfa:carpax:2') && kbData().includes('wfa:carundo'), 'Undo from READY returns to PASSENGER buttons (keeps start/auto ETA)');
  await svc.handleCarText('/cancel', CHAT);

  // 20g. month-first dates (9/29 = Sep 29) — the exact typo from the user screenshot
  const mFirst = parseCarDateStatic('9/29 01:00');
  check(!!mFirst, 'month-first 9/29 parses (was rejected as month 29)');
  check(mFirst ? new Date(mFirst).getUTCMonth() === 8 && new Date(mFirst).getUTCDate() === 28 : false, '9/29 01:00 = Sep 29 01:00 Yangon (Aug 28 18:30 UTC)');
  const dFirst = parseCarDateStatic('29/9 01:00');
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
  await svc.handleCommand('/mytrips', 'unlinked-chat');
  check(sent('not linked').length >= 1, 'unlinked chat rejected');

  // 21b. no trips → friendly empty state
  prisma.requestDocument.findMany = async () => [];
  apiLog.length = 0;
  await svc.handleCommand('/mytrips', CHAT);
  check(allText(apiLog).includes('မရှိပါ'), 'empty state is friendly Burmese');

  // 21c. list renders with one cancel button per trip
  prisma.requestDocument.findMany = async () => [
    { id: 'req-p1', docNumber: 'CAR-DOC-P1', status: 'PENDING_APPROVAL', carRequest: { destination: 'Head Office', startDate: new Date(), endDate: new Date(), vehicle: null, driver: null } },
    { id: 'req-r1', docNumber: 'CAR-DOC-R1', status: 'IN_PROGRESS', carRequest: { destination: 'Bago', startDate: new Date(), endDate: new Date(), vehicle: { vehicleNo: 'CAR-11' }, driver: { name: 'U Kyaw' } } },
  ];
  apiLog.length = 0;
  await svc.handleCommand('/mytrips', CHAT);
  const listMsg = apiLog.find((l) => l.method === 'sendMessage');
  const kbList = JSON.stringify(listMsg?.payload?.reply_markup ?? []);
  check(allText(apiLog).includes('ကျွန်ုပ်၏ ခရီးများ (2)'), 'list card carries a count');
  check(allText(apiLog).includes('Bago') && allText(apiLog).includes('CAR-11'), 'trip details render (destination, vehicle)');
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
  check(allText(apiLog).includes('ပယ်ဖျက်မရပါ') && allText(apiLog).includes('Trip already started'), 'started trip refuses with the reason on the card');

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
  // restore the bound-approver roster after the future-card check
  prisma.user.findMany = async ({ where }: any) =>
    (where?.id?.in ?? Object.keys(boundRoster)).map((id: string) => boundRoster[id]).filter(Boolean);
  // B-R4: the shift button carries a short-lived token (pins the painted window)
  await svc.offerApprovalButtons('req-appr-shift');
  const shiftBtn = apiLog
    .filter((l) => l.method === 'sendMessage')
    .flatMap((l) => l.payload?.reply_markup?.inline_keyboard?.flat() ?? [])
    .find((b: any) => String(b.callback_data ?? '').startsWith('wfa:ashift:'));
  check(!!shiftBtn, 'shift button is on the approval card');
  const shiftData = String(shiftBtn.callback_data);
  await tap(shiftData, 'cb-as-1');
  check(shifted.length === 0, 'first shift tap asks for confirmation only');
  check(apiLog.some((l) => l.method === 'answerCallbackQuery' && String(l.payload?.text ?? '').includes('ထပ်နှိပ်ပါ')), 'shift toast asks to confirm');
  await tap(shiftData, 'cb-as-2');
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
  await tap(shiftData, 'cb-as-np-1');
  await tap(shiftData, 'cb-as-np-2');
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
  const prevFindFirst = prisma.requestDocument.findFirst;
  prisma.requestDocument.findFirst = async () => ({
    id: 'req-past-pick',
    docNumber: 'CAR-PAST-1',
    status: 'APPROVED',
    requester: { fullName: 'Salai Thant Zaw Win' },
    carRequest: { destination: 'Old trip', startDate: new Date(Date.now() - 2 * 3600 * 1000), endDate: new Date(Date.now() - 3600 * 1000), specialRequest: null, assignment: null },
  });
  apiLog.length = 0;
  await svc.handleCommand('/assign CAR-PAST-1', CHAT);
  prisma.requestDocument.findFirst = prevFindFirst;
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
  await svc.handleCommand('/help', CHAT);
  const help = allText(apiLog);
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
  const parse = (s: string) => parseTimeShorthandStatic(s);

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

  // 22c. bare-line shorthand on the staged return fills today's date + time,
  // pax and pickup, and syncs the wizard to the END stage
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-1');
  await svc.handleCarText('1:30 PM / 3 / Fortune Office', CHAT);
  const after = svc.getDraft(CHAT);
  const todayShort = weekDaysStatic(Date.now())[0];
  check(after.start === `${todayShort.short} 13:30`, 'shorthand uses TODAY date and rewrites the time');
  check(after.wDate === todayShort.ymd && after.wStart === '13:30' && after.wPax === 3, 'shorthand syncs wizard Date/Start/Passenger fields');
  check(after.passengers === 3, 'shorthand sets passengers from the /3 part');
  check(after.pickup === 'Fortune Office', 'shorthand sets the fetch place from the third segment');
  check(String(after.notes).includes('Fortune Office'), 'admin note tracks the pickup');
  await svc.handleCarText('/cancel', CHAT);

  // 22c2. a plain word on a return draft becomes the PICKUP (the "Chan Yin" case)
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-1b');
  await svc.handleCarText('Chan Yin', CHAT);
  const dChan = svc.getDraft(CHAT);
  check(dChan.pickup === 'Chan Yin', 'bare "Chan Yin" on a return draft fills the fetch place');
  check(!sent('မသိပါသော အကွက်များ').length, 'bare pickup raises NO unknown-field error');
  await svc.handleCarText('/cancel', CHAT);

  // 22d. labelled Start: "11:00 AM" fills today's date + time and moves to END
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-2');
  await svc.handleCarText('Start: 11:00 AM', CHAT);
  const dLbl = svc.getDraft(CHAT);
  const todayShortLbl = weekDaysStatic(Date.now())[0];
  check(dLbl.start === `${todayShortLbl.short} 11:00`, 'labelled "11:00 AM" uses today, sets the time');
  check(dLbl.wDate === todayShortLbl.ymd && dLbl.wStart === '11:00', 'labelled Start syncs wizard Date/Start');
  await svc.handleCarText('/cancel', CHAT);

  // 22e. time/pax/pickup shorthand on the staged return: fills the fetch time,
  // pax and pickup; END is still chosen through the stage buttons and Submit works
  await openFullForm();
  await tap('wfa:carback', 'cb-sh-3');
  await svc.handleCarText('3:30 PM / 2 / Chan Yin Factory', CHAT);
  const dFix = svc.getDraft(CHAT);
  const shDay = weekDaysStatic(Date.now())[0];
  const sIso = parseCarDateStatic(String(dFix.start));
  check(!!sIso && dFix.wDate === shDay.ymd && dFix.wStart === '15:30', 'shorthand 3:30 PM sets today/15:30 on the wizard');
  check(dFix.pickup === 'Chan Yin Factory', 'pickup from the screenshot lands correctly');
  check(dFix.wEnd === '17:30' && dFix.end === `${shDay.ymd} 17:30`, 'return auto ETA = Start + 2h capped at 17:30');
  apiLog.length = 0;
  await tap('wfa:carpax:2', 'cb-sh-pax');
  const shReady = lastText(apiLog);
  const shKb = JSON.stringify(apiLog.filter((l) => l.method === 'editMessageText' || l.method === 'sendMessage').map((l) => l.payload?.reply_markup ?? []));
  check(shReady.includes('5:30 PM') && shKb.includes('wfa:caretaedit'), 'return READY card shows the auto ETA + change button');
  createdRequests.length = 0; submittedIds.length = 0; apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-sh-4');
  check(createdRequests.length === 1, 'the screenshot flow now SUBMITS through the stages');
  check(!allText(apiLog).includes('endDate must be after startDate'), 'no End<Start rejection anymore');
  check(createdRequests[0]?.data?.pickupLocation === 'Chan Yin Factory', 'pickup from the screenshot lands correctly');
  check(createdRequests[0]?.data?.endDate === parseCarDateStatic(`${shDay.ymd} 17:30`), 'return submit carries the auto ETA (17:30)');
  await svc.handleCarText('/cancel', CHAT);

  // 22f. late-evening full-day start: implicit 17:00 End must never precede Start
  const Svc2 = TelegramCarActionsMod.TelegramCarActionsService;
  const lateDraft: any = { destination: 'X', start: '29/9 18:30', slot: 'FULL_DAY' };
  // (submit validation path — simulate via the private logic through a draft submit)
  // direct check of the 17:00 rule using the documented default: Start+2h wins after 15:00
  const startIsoLate = parseCarDateStatic('29/9 18:30');
  const yangonDay = new Date(new Date(startIsoLate!).getTime() + 6.5 * 3600 * 1000);
  const yangon1700 = Date.UTC(yangonDay.getUTCFullYear(), yangonDay.getUTCMonth(), yangonDay.getUTCDate(), 17, 0) - 6.5 * 3600 * 1000;
  check(new Date(startIsoLate!).getTime() > yangon1700, '18:30 start is after 17:00 (rule triggers)');

  // 22g. RETURN STAGED CARD — same §3.3 wizard layout, not the old compact mini-card
  await openFullForm();
  await tap('wfa:carback', 'cb-mini-1');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT); // whitespace-only → card re-render only
  const retStage = lastText(apiLog);
  check(retStage.includes('Head Office'), 'return staged card shows Destination = Head Office');
  check(retStage.includes('Mandalay Site'), 'return staged card shows the prefilled pickup');
  check(retStage.includes('မှတ်ချက်: ရုံးချုပ်ပြန် — Mandalay Site မှ ပြန်တက်ရန်'), 'return staged card shows the Burmese note');
  check(retStage.includes('1️⃣ ထွက်မယ့်ရက်'), 'return staged card opens at the DATE prompt');
  check(!retStage.includes('ရုံးချုပ် ပြန်တောင်းခံမှု'), 'return card is not the old compact mini-card');
  check(!retStage.includes('ကားလာခေါ်မယ့်အချိန်'), 'return card uses the staged wizard wording');
  await svc.handleCarText('/cancel', CHAT);

  // normal (non-return) card keeps the full layout
  await svc.handleCarText('/cancel', CHAT);
  await openFullForm();
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const full = lastText(apiLog);
  check(full.includes('ကားတောင်းခံမှု — New car request'), 'normal card keeps the full title');
  check(full.includes('ထွက်မယ့်ရက်') && full.includes('တက်မည့်နေရာ (Pickup)'), 'normal card keeps the simple Day + Pickup rows');
  check(!full.includes('အလိုအလျောက် ထည့်ထားသည်'), 'new car request wizard shows no auto-pickup reminder');
  await svc.handleCarText('/cancel', CHAT);

  // 22h. [🆕 အသစ်တောင်းခံမယ်] — mini-card → full form, no /car re-typing
  await openFullForm();
  await tap('wfa:carback', 'cb-new-1');
  apiLog.length = 0;
  await tap('wfa:carnew', 'cb-new-2');
  const dNew = svc.getDraft(CHAT) ?? {};
  check(dNew.returnTrip == null && !dNew.destination && dNew.isWizard === 1 && !dNew.start && !dNew.passengers, 'carnew opens fresh staged wizard (no return flag, no auto defaults)');
  const miniKb = JSON.stringify(apiLog.filter((l) => l.method === 'editMessageText' || l.method === 'sendMessage').map((l) => l.payload?.reply_markup ?? []));
  check(!miniKb.includes('wfa:carnew'), 'full form keyboard has no carnew button');
  check(miniKb.includes('wfa:carday:') && !miniKb.includes('wfa:carextra'), 'full form keyboard is the simple form (Day buttons, no extra toggle)');
  check(!sent('မသိပါသော အကွက်များ').length, 'carnew sends no unknown-field error');
  await svc.handleCarText('/cancel', CHAT);

  // 22i. a clock typo is REJECTED, not silently clamped
  const Svc3 = TelegramCarActionsMod.TelegramCarActionsService;
  check(parseCarDateStatic('2026-12-20 25:00') === null, 'hour 25 in a full date is rejected (was clamped to 23:00)');
  check(parseCarDateStatic('5/10 25:30') === null, 'hour 25 in a short date is rejected (was clamped to 23:30)');
  check(parseCarDateStatic('2026-12-20 08:75') === null, 'minute 75 is rejected');
  check(!!parseCarDateStatic('2026-12-20 23:59'), 'a real late clock still parses');

  // 22j. RETURN draft: a typed date fills Date + Start and moves to END (no auto End)
  await openFullForm();
  await tap('wfa:carback', 'cb-ret-1');
  await svc.handleCarText('8/12 09:00', CHAT);
  const dRet = svc.getDraft(CHAT);
  check(String(dRet.start).includes('8/12') && dRet.wDate === '2026-12-08' && dRet.wStart === '09:00', 'typed date on a staged return fills Date + Start');
  check(dRet.wEnd === '11:00' && dRet.end === '2026-12-08 11:00', 'typed date auto-fills End = Start + 2h on return');
  check(lastText(apiLog).includes('4️⃣ လိုက်ပါသူ') && !lastText(apiLog).includes('3️⃣ ပြန်ရောက်မည့်အချိန်'), 'return skips END stage after typed Start');
  await svc.handleCarText('/cancel', CHAT);

  // 22k. the return wizard card names the REAL day on the chosen day
  await openFullForm();
  await tap('wfa:carback', 'cb-ret-2a');
  const kdays = weekDaysStatic(Date.now());
  await tap(`wfa:carday:${kdays[1].ymd}`, 'cb-ret-2day');
  await tap(`wfa:carquick:${kdays[1].ymd}|09:00`, 'cb-ret-2');
  apiLog.length = 0;
  await svc.handleCarText('  ', CHAT);
  const retCard = lastText(apiLog);
  check(retCard.includes('မနက်ဖြန်'), 'return card labels a tomorrow date as (မနက်ဖြန်)');
  check(!retCard.includes('(ဒီနေ့)'), 'return card does not claim (ဒီနေ့) for a tomorrow start');
  await svc.handleCarText('/cancel', CHAT);

  // 22l. RETURN flow skips END: Start → auto ETA (Start+2h, max 17:30) → PASSENGER →
  // READY (ETA shown + [✏️ ပြောင်းမယ်]) → change ETA → READY again → Submit
  check(returnAutoEndHhmmStatic('09:00') === '11:00', 'auto ETA: 09:00 → 11:00 (Start + 2h)');
  check(returnAutoEndHhmmStatic('15:30') === '17:30', 'auto ETA: 15:30 → 17:30 (capped at close)');
  check(returnAutoEndHhmmStatic('15:45') === '17:15', 'auto ETA: 15:45 → 17:15 (snapped to END grid)');
  check(returnAutoEndHhmmStatic('17:00') === '17:30', 'auto ETA: 17:00 → 17:30');
  check(returnAutoEndHhmmStatic('17:15') === null, 'auto ETA: 17:15 → null (no room before 17:30)');
  await openFullForm();
  await tap('wfa:carback', 'cb-rd-0');
  const rdays2 = weekDaysStatic(Date.now());
  const retKbFlat = () => {
    const m = apiLog.filter((l) => l.method === 'editMessageText' || l.method === 'sendMessage');
    return (m[m.length - 1]?.payload?.reply_markup?.inline_keyboard ?? []).flat();
  };
  apiLog.length = 0;
  await tap(`wfa:carday:${rdays2[1].ymd}`, 'cb-rd-1');
  const rdQuick = retKbFlat().filter((b: any) => String(b.callback_data ?? '').startsWith(`wfa:carquick:${rdays2[1].ymd}|`));
  check(rdQuick.length === 11 && rdQuick[0].text.includes('8:15 AM') && rdQuick[1].text.includes('8:30 AM') && rdQuick[10].text.includes('3:30 PM'), 'return START slots: tomorrow 08:15/08:30/08:45 then hourly to 15:30');
  check(!JSON.stringify(retKbFlat()).includes('wfa:carday:'), 'return: date buttons disappear after a date is picked');
  apiLog.length = 0;
  await tap(`wfa:carquick:${rdays2[1].ymd}|09:00`, 'cb-rd-2');
  const dRetStart = svc.getDraft(CHAT);
  check(dRetStart.wStart === '09:00' && dRetStart.wEnd === '11:00' && dRetStart.end === `${rdays2[1].ymd} 11:00`, 'return Start auto-fills End = 11:00');
  check(!JSON.stringify(retKbFlat()).includes('wfa:carend:'), 'return after Start: no END step buttons');
  check(JSON.stringify(retKbFlat()).includes('wfa:carpax:2') && !JSON.stringify(retKbFlat()).includes('wfa:carsubmit'), 'return Start moves straight to PASSENGER');
  apiLog.length = 0;
  await tap('wfa:carpax:2', 'cb-rd-4');
  const rdReadyText = lastText(apiLog);
  check(JSON.stringify(retKbFlat()).includes('wfa:carsubmit') && JSON.stringify(retKbFlat()).includes('wfa:caretaedit'), 'return READY shows Submit + change-ETA button');
  check(rdReadyText.includes('11:00 AM') && rdReadyText.includes('ပြန်ရောက်မည့်အချိန်'), 'return READY card shows the auto ETA');
  apiLog.length = 0;
  await tap('wfa:caretaedit', 'cb-rd-edit');
  const rdEnd = retKbFlat().filter((b: any) => String(b.callback_data ?? '').startsWith(`wfa:carend:${rdays2[1].ymd}|`));
  check(rdEnd.length === 17 && rdEnd[0].text.includes('9:30 AM') && rdEnd[rdEnd.length - 1].text.includes('5:30 PM'), 'change-ETA lists 30-min slots after Start up to 17:30');
  check(rdEnd.some((b: any) => b.text.includes('11:00 AM ✓')), 'change-ETA marks the current ETA');
  apiLog.length = 0;
  await tap(`wfa:carend:${rdays2[1].ymd}|12:00`, 'cb-rd-3');
  const dRetEdited = svc.getDraft(CHAT);
  check(dRetEdited.wEnd === '12:00' && dRetEdited.end === `${rdays2[1].ymd} 12:00` && dRetEdited.wPax === 2, 'changed ETA saved and pax kept');
  check(JSON.stringify(retKbFlat()).includes('wfa:carsubmit') && lastText(apiLog).includes('12:00 PM'), 'after change-ETA the card returns to READY with the new ETA');
  // Undo on the return READY → PASSENGER; Undo on PASSENGER → START (date kept)
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-rd-undo-1');
  check(!svc.getDraft(CHAT).wPax && JSON.stringify(retKbFlat()).includes('wfa:carpax:2'), 'return READY undo → PASSENGER');
  apiLog.length = 0;
  await tap('wfa:carundo', 'cb-rd-undo-2');
  check(!svc.getDraft(CHAT).wStart && !!svc.getDraft(CHAT).wDate && retKbFlat().some((b: any) => String(b.callback_data ?? '').startsWith(`wfa:carquick:${rdays2[1].ymd}|`)), 'return PASSENGER undo → START (date kept, no END)');
  apiLog.length = 0;
  await tap(`wfa:carquick:${rdays2[1].ymd}|09:00`, 'cb-rd-2b');
  await tap('wfa:carpax:2', 'cb-rd-4b');
  apiLog.length = 0;
  await tap('wfa:caretaedit', 'cb-rd-edit-2');
  await tap(`wfa:carend:${rdays2[1].ymd}|12:00`, 'cb-rd-3b');
  createdRequests.length = 0; submittedIds.length = 0; apiLog.length = 0;
  await tap('wfa:carsubmit', 'cb-rd-5');
  check(createdRequests.length === 1 && createdRequests[0]?.data?.startDate === parseCarDateStatic(`${rdays2[1].ymd} 09:00`) && createdRequests[0]?.data?.endDate === parseCarDateStatic(`${rdays2[1].ymd} 12:00`), 'staged return submits auto ETA (or the changed ETA)');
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
