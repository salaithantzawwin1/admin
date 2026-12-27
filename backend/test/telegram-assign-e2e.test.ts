/**
 * Local E2E harness for the Telegram /assign command surface.
 *
 * Drives the REAL TelegramService.handleUpdate (the poll-loop entry point) and the
 * REAL TelegramCarActionsService, with only the Telegram Bot API transport replaced
 * by a spy — so message payloads and callback payloads are exactly what Telegram
 * would receive. No DB, no HTTP.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-assign-e2e.test.ts
 */
import { TelegramService } from '../src/telegram/telegram.service';
import { TelegramCarActionsService } from '../src/cars/telegram-car-actions.service';
const { bindTelegramApi, dispatchUpdate } = require('./telegram-harness');

// ----------------------------------------------------------------- fixtures
const CHAT_OK = '1501493695'; // bound ACTIVE user with cars.assign
const CHAT_NOPERM = '555000111'; // bound ACTIVE user WITHOUT cars.assign
const CHAT_INACTIVE = '555000222'; // bound but INACTIVE user
const CHAT_STRANGER = '555000333'; // not linked at all

const VEHICLES = [
  { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace', status: 'AVAILABLE' },
  { id: 'v2', vehicleNo: 'YC-5678', brandModel: 'Hilux', status: 'AVAILABLE' },
];
const DRIVERS = [
  { id: 'd1', name: 'U Kyaw', status: 'AVAILABLE' },
  { id: 'd2', name: 'U Aung', status: 'AVAILABLE' },
];

const DAY = 24 * 3600 * 1000;
const now = Date.now();
const mkCr = (dest: string, vehicleId: string | null, assignment: { releasedAt: Date | null } | null) => ({
  destination: dest,
  startDate: new Date(now + 2 * DAY),
  endDate: new Date(now + 2 * DAY + 6 * 3600 * 1000),
  pickupLocation: 'Head Office',
  vehicleId,
  assignment,
});

let docs: any[] = [];

function seedDocs() {
  docs = [
    { id: 'r1', docNumber: 'CAR-202609-0036', docType: 'CAR_REQUEST', status: 'APPROVED', title: 'Car to Testing Place', requester: { fullName: 'Salai Thant Zaw Win' }, carRequest: mkCr('Testing Place', null, null) },
    { id: 'r2', docNumber: 'CAR-202609-0037', docType: 'CAR_REQUEST', status: 'PENDING_APPROVAL', title: 'Pending trip', requester: { fullName: 'Pending Person' }, carRequest: mkCr('Pending City', null, null) },
    { id: 'r3', docNumber: 'CAR-202609-0038', docType: 'CAR_REQUEST', status: 'APPROVED', title: 'Already assigned trip', requester: { fullName: 'Assigned Person' }, carRequest: mkCr('Assigned City', 'v9', { releasedAt: null }) },
    { id: 'r4', docNumber: 'CAR-202609-0039', docType: 'CAR_REQUEST', status: 'APPROVED', title: 'No vehicles left trip', requester: { fullName: 'Unlucky Person' }, carRequest: mkCr('Far City', null, null) },
  ];
}
seedDocs();

const USERS = [
  { id: 'u1', username: 'salaithantzawwin', fullName: 'Salai Thant Zaw Win', status: 'ACTIVE', telegramChatId: CHAT_OK },
  { id: 'u2', username: 'clerk1', fullName: 'Clerk One', status: 'ACTIVE', telegramChatId: CHAT_NOPERM },
  { id: 'u3', username: 'old1', fullName: 'Old One', status: 'SUSPENDED', telegramChatId: CHAT_INACTIVE },
];

// ------------------------------------------------------------- mock services
const prisma: any = {
  user: {
    findFirst: async ({ where }: any) => USERS.find((u) => u.telegramChatId === where.telegramChatId && u.status === where.status) ?? null,
  },
  // A configured bot from the start. config() caches this for a minute, so a
  // token stubbed later in the run never reaches the first mirror: every stage
  // mirror then took the "no-token" skip path and looked like a missing send.
  systemSetting: {
    findMany: async () => [
      { key: 'telegram.bot_token', value: 'TEST-TOKEN' },
      { key: 'telegram.enabled', value: 'true' },
    ],
  },
  requestDocument: {
    findFirst: async ({ where }: any) => docs.find((d) => d.docNumber === where.docNumber && d.docType === where.docType) ?? null,
    findUnique: async ({ where }: any) => docs.find((d) => d.id === where.id) ?? null,
    findMany: async ({ where }: any) =>
      docs.filter((d) => d.docType === 'CAR_REQUEST' && d.status === 'APPROVED' && d.carRequest?.vehicleId === null),
  },
  driverAbsence: { findMany: async () => [] }, // no planned absences in the base fixture
  // no Administration block windows in the base fixture (offerAssignVehicle/assign
  // query these on every pick)
  vehicleUnavailability: { findMany: async () => [], findFirst: async () => null },
  carRequest: { findMany: async () => [], findUnique: async () => null },
  // the picker and assign() read the assignments still out on the road; without
  // this the whole /assign path threw "Cannot read properties of undefined"
  carAssignment: { findMany: async () => [] }, // no busy vehicles in-window; null endDate → expired-window pre-check skips
  vehicle: {
    findMany: async ({ where, take }: any) => {
      const notIn: string[] = where?.id?.notIn ?? [];
      return VEHICLES.filter((v) => !notIn.includes(v.id)).slice(0, take ?? 8);
    },
    findUnique: async ({ where }: any) => VEHICLES.find((v) => v.id === where.id) ?? null,
  },
  driver: {
    findMany: async () => DRIVERS,
    findUnique: async ({ where }: any) => DRIVERS.find((d) => d.id === where.id) ?? null,
  },
};
const auditCalls: string[] = [];
const audit: any = { log: async (p: any) => { auditCalls.push(p.action); } };
const rejectComments: Array<{ rid: string; comment: string }> = [];
const workflow: any = {
  approve: async (rid: string) => {
    const d = docs.find((x) => x.id === rid);
    if (d) d.status = 'APPROVED';
  },
  reject: async (rid: string, comment: string) => {
    if (!comment) throw new Error('A comment is required when rejecting');
    const d = docs.find((x) => x.id === rid);
    if (d && d.status !== 'PENDING_APPROVAL') throw new Error(`Cannot reject from status ${d.status}`);
    if (d) d.status = 'REJECTED';
    rejectComments.push({ rid, comment });
  },
  // approval-card audience = WorkflowService.approverUserIds (step role +
  // SYSTEM_ADMIN + delegates, minus requester — unit-tested in cars-fixes.test.ts)
  approverUserIds: async () => ['u1'],
}; // enough of WorkflowService for the approve-stamp + reject paths
const assignCalls: Array<{ requestId: string; payload: any; actor: any }> = [];
const cars: any = {
  assign: async (requestId: string, payload: any, actor: any) => {
    assignCalls.push({ requestId, payload, actor });
    if (payload.driverId === 'd2') throw new Error('Vehicle YC-1234 is already booked for this window');
    return { ok: true };
  },
};

const apiLog: Array<{ method: string; payload: any }> = [];

const permissions: any = {
  forUser: async (userId: string) => (userId === 'u1' ? ['cars.assign', 'approvals.act', 'requests.read.own'] : ['requests.read.own']),
  usersWithPermissions: async (codes: string[]) => (codes.includes('cars.assign') ? ['u1', 'u2'] : codes.includes('approvals.act') ? ['u1'] : ['u9']),
};

const telegram = new TelegramService(prisma, audit, permissions, { publish: () => 0 } as any);
bindTelegramApi(telegram, apiLog, { respond: (method: string) => (method === 'sendMessage' ? { message_id: 1000 + apiLog.length } : method === 'editMessageText' ? null : true) });

const tgActions = new TelegramCarActionsService(prisma, audit, workflow, cars, telegram, permissions);
tgActions.wire(); // exactly what CarsModule.onApplicationBootstrap does

// ----------------------------------------------------------------- harness
let failures = 0;
const check = (cond: boolean, label: string) => {
  console.log(`${cond ? ' ✅' : '❌ FAIL'} ${label}`);
  if (!cond) failures++;
};
const sent = (contains: string) =>
  apiLog.filter((e) => e.method === 'sendMessage' && typeof e.payload?.text === 'string' && e.payload.text.includes(contains));
const last = (method: string) => [...apiLog].reverse().find((e) => e.method === method);
const logLen = () => apiLog.length;

const text = (t: string, chatId: number) =>
  dispatchUpdate(telegram, { update_id: apiLog.length + 1, message: { chat: { id: chatId }, text: t, from: { id: chatId, username: 'tester', first_name: 'Tester' } } });
const tap = (data: string, callbackId: string, msgId: number, chatId: number = Number(CHAT_OK)) =>
  dispatchUpdate(telegram, { update_id: apiLog.length + 1, callback_query: { id: callbackId, data, from: { id: chatId }, message: { chat: { id: chatId }, message_id: msgId } } });

(async () => {
  console.log('— Telegram /assign E2E (local, no network) —');

  // 1. routing: unknown command is swallowed silently
  const before = logLen();
  const handledUnknown = await (telegram as any).commands.handleText('/ping', CHAT_OK);
  check(handledUnknown === false && logLen() === before, 'unknown /ping → unhandled, bot stays silent');

  // 2. chat not linked at all
  await text('/assign', Number(CHAT_STRANGER));
  check(sent('❌ Your Telegram is not linked to an AMS account.').length > 0, 'unlinked chat → "not linked" error');

  // 3. bound but INACTIVE user counts as not authorized
  await text('/assign', Number(CHAT_INACTIVE));
  check(sent('❌ Your Telegram is not linked').length >= 2, 'INACTIVE bound user → treated as not linked');

  // 4. bound user without cars.assign
  await text('/assign', Number(CHAT_NOPERM));
  check(sent('⛔ You need the car-assignment permission').length > 0, 'user without cars.assign → permission denied');

  // 5. bare /assign → queue of approved-unassigned docs
  await text('/assign', Number(CHAT_OK));
  const queueMsg = sent('Approved — waiting for vehicle').pop(); // inside <b> tags
  check(!!queueMsg, 'bare /assign → queue message sent');
  check(!!queueMsg && queueMsg.payload.text.includes('CAR-202609-0036') && queueMsg.payload.text.includes('CAR-202609-0039'), 'queue lists both approved-unassigned docs');
  check(!!queueMsg && queueMsg.payload.text.includes('(2)'), 'queue count = 2 (pending + assigned docs excluded)');

  // 6. not found
  await text('/assign CAR-202609-9999', Number(CHAT_OK));
  check(sent('❌ Car request CAR-202609-9999 not found.').length > 0, 'unknown doc number → not found error');

  // 7. wrong status: pending approval
  await text('/assign CAR-202609-0037', Number(CHAT_OK));
  check(sent('⚠️ CAR-202609-0037 is PENDING_APPROVAL — only APPROVED requests can be assigned.').length > 0, 'PENDING_APPROVAL doc → rejected with status');

  // 8. active assignment
  await text('/assign CAR-202609-0038', Number(CHAT_OK));
  check(sent('ℹ️ CAR-202609-0038 already has an active assignment').length > 0, 'actively assigned doc → politely refused');

  // 9. happy path: picker message with vehicle buttons + context
  await text('/assign CAR-202609-0036', Number(CHAT_OK));
  const picker = sent('Assign a vehicle — CAR-202609-0036').pop(); // inside <b> tags
  check(!!picker, 'approved-unassigned doc → picker message sent');
  const kb = picker?.payload?.reply_markup?.inline_keyboard ?? [];
  check(kb.length === 2, 'picker offers 2 available vehicles as inline buttons');
  check(kb[0]?.[0]?.text === 'YC-1234 — Toyota Hiace', 'button label = "YC-1234 — Toyota Hiace"');
  const vehicleCb = String(kb[0]?.[0]?.callback_data ?? '');
  check(vehicleCb.startsWith('wfa:pv:'), 'vehicle button uses short token callback (wfa:pv:…)');
  check(Buffer.byteLength(kb[0]?.[0]?.callback_data ?? '', 'utf8') <= 64, 'callback_data fits Telegram\'s 64-byte limit');
  check(!!picker?.payload?.text.includes('👤 Salai Thant Zaw Win'), 'picker shows requester');
  check(!!picker?.payload?.text.includes('🗺 Testing Place'), 'picker shows destination');
  check(!!picker?.payload?.text.includes('📅'), 'picker shows the time window');

  // 10. /assign@BotName suffix is stripped
  await text('/assign@AmsBot CAR-202609-0036', Number(CHAT_OK));
  check(sent('Assign a vehicle — CAR-202609-0036').length >= 2, '/assign@AmsBot … → bot suffix stripped, picker re-offered');

  // 11. zero vehicles available for the window
  (prisma.vehicle as any).findMany = async () => [];
  await text('/assign CAR-202609-0039', Number(CHAT_OK));
  check(sent('⚠️ No AVAILABLE vehicles').length > 0, 'no available vehicles → explanatory message (not a dead message)');
  check(sent('/assign CAR-202609-0039').length > 0, 'zero-vehicle message tells the admin how to retry');
  (prisma.vehicle as any).findMany = async ({ where, take }: any) => {
    const notIn: string[] = where?.id?.notIn ?? [];
    return VEHICLES.filter((v) => !notIn.includes(v.id)).slice(0, take ?? 8);
  };

  // 11b. STAGED APPROVE UX: [✅ Approve] paints the stamp + [🚗 Assign Car] — NO auto-picker
  const approveBefore = logLen();
  await tap('wfa:approve:r1', 'cb-approve', 90);
  const stampMsg = last('editMessageText');
  check(!!stampMsg && stampMsg.payload.text.includes('✅ Approved — CAR-202609-0036'), 'approve tap → message painted with ✅ Approved stamp');
  const skb = stampMsg?.payload?.reply_markup?.inline_keyboard ?? [];
  const avBtn: any = skb.flat().find((b: any) => b?.text === '🚗 Assign Car');
  check(!!avBtn, 'approved stamp carries a persistent [🚗 Assign Car] button');
  check(String(avBtn?.callback_data ?? '').startsWith('wfa:av:') && Buffer.byteLength(avBtn?.callback_data ?? '', 'utf8') <= 64, 'Assign Car callback is a short token within the 64-byte limit');
  check(!!skb.flat().find((b: any) => b?.text === '👁 Open in AMS'), 'Open in AMS button still present under the stamp');
  check(logLen() === approveBefore + 2, 'approve does NOT auto-send the picker (staged UX — assign on demand)');
  const approveToast = last('answerCallbackQuery');
  check(!!approveToast && approveToast.payload.text.includes('Approved'), 'approve tap acknowledged with a toast');

  // 11c. [🚗 Assign Car] re-offers the picker on demand (recoverable at any time)
  const avBefore = logLen();
  await tap(avBtn.callback_data, 'cb-av', 91);
  const rePicker = sent('Assign a vehicle — CAR-202609-0036').pop();
  check(logLen() > avBefore && !!rePicker, '[Assign Car] tap → vehicle picker re-offered');
  const reKb = rePicker?.payload?.reply_markup?.inline_keyboard ?? [];
  check(reKb.length === 2 && String(reKb[0]?.[0]?.callback_data ?? '').startsWith('wfa:pv:'), 're-offered picker carries fresh vehicle tokens');

  // 11d. expired Assign-Car token → polite answer
  await tap('wfa:av:deadbeef00', 'cb-av-expired', 92);
  check(!!last('answerCallbackQuery') && last('answerCallbackQuery')!.payload.text.includes('expired'), 'expired Assign-Car token → "expired" answer');

  // 11e. Assign-Car on an already-assigned doc → info, not a second picker
  const r3Doc = docs.find((d) => d.id === 'r3')!;
  const r3Status = r3Doc.status;
  r3Doc.status = 'PENDING_APPROVAL';
  await (tgActions as any).offerApprovalButtons('r3');
  r3Doc.status = r3Status;
  const activeMirror = sent('New car request — CAR-202609-0038').pop();
  const activeAvBtn = activeMirror?.payload?.reply_markup?.inline_keyboard?.flat()
    .find((b: any) => String(b?.callback_data ?? '').startsWith('wfa:av:'));
  await tap(String(activeAvBtn?.callback_data ?? ''), 'cb-av-active', 93);

  check(sent('already has an active assignment').length > 0, 'Assign-Car on actively-assigned doc → "already assigned" info (no duplicate picker)');

  // 12. FULL action flow through the real poll-loop handler (callbacks with REAL button payloads)
  const driverPickerBefore = logLen();
  await tap(vehicleCb, 'cb-pickv-1', 100); // tap the exact callback_data Telegram would deliver
  const driverMsg = sent('Pick a driver — CAR-202609-0036').pop(); // inside <b> tags
  check(logLen() > driverPickerBefore && !!driverMsg, 'tapping a vehicle → driver picker message');
  const dkb = driverMsg?.payload?.reply_markup?.inline_keyboard ?? [];
  const driverCb = String(dkb.find((row: any[]) => row[0]?.text === 'U Kyaw')?.[0]?.callback_data ?? '');
  check(driverCb.startsWith('wfa:pd:'), 'driver buttons use short token callback (wfa:pd:…)');
  check(Buffer.byteLength(driverCb, 'utf8') <= 64, 'driver callback_data fits the 64-byte limit');
  check(dkb.some((row: any[]) => row[0]?.text === 'No driver (car only)'), '"No driver (car only)" option present');
  const toast = last('answerCallbackQuery');
  check(!!toast && toast.payload.text === 'Now pick a driver', 'vehicle tap acknowledged with a toast');

  // 12b. tampered / expired token → polite answer, nothing crashes
  await tap('wfa:pv:deadbeef00', 'cb-expired', 199);
  const expiredToast = last('answerCallbackQuery');
  check(!!expiredToast && expiredToast.payload.text.includes('expired'), 'unknown/expired token → "expired" answer, no crash');

  // 13. driver chosen → real cars.assign called with the bound actor
  await tap(driverCb, 'cb-pickd-1', 101);
  check(assignCalls.length === 1 && assignCalls[0].requestId === 'r1', 'driver tap → cars.assign() executed');
  check(assignCalls[0]?.payload?.vehicleId === 'v1' && assignCalls[0]?.payload?.driverId === 'd1', 'cars.assign receives chosen vehicle+driver');
  check(assignCalls[0]?.actor?.username === 'salaithantzawwin', 'assignment executed AS the bound AMS user');
  const done = last('editMessageText');
  check(!!done && done.payload.text.includes('✅ Assigned — CAR-202609-0036'), 'picker message repainted with ✅ Assigned');
  check(!!done && done.payload.message_id === 101, 'repaint targets the tapped message');
  check(!!last('answerCallbackQuery') && last('answerCallbackQuery')!.payload.text === 'Assigned — driver notified', 'success toast sent');

  // 13b. token is one-shot: second tap on the same driver button must NOT double-assign
  await tap(driverCb, 'cb-pickd-replay', 103);
  check(assignCalls.length === 1, 'replayed driver token → no second assign (one-shot)');
  const replayToast = last('answerCallbackQuery');
  check(!!replayToast && replayToast.payload.text.includes('expired'), 'replayed token answers "expired"');

  // 14. assign failure (overlap) → error painted, nothing crashes
  await text('/assign CAR-202609-0036', Number(CHAT_OK));
  const picker2 = sent('Assign a vehicle — CAR-202609-0036').pop();
  const v2cb = String(picker2?.payload?.reply_markup?.inline_keyboard.find((row: any[]) => row[0]?.text === 'YC-5678 — Hilux')?.[0]?.callback_data ?? '');
  await tap(v2cb, 'cb-pickv-2', 104);
  const driverMsg2 = sent('Pick a driver — CAR-202609-0036').pop();
  const d2cb = String(driverMsg2?.payload?.reply_markup?.inline_keyboard.find((row: any[]) => row[0]?.text === 'U Aung')?.[0]?.callback_data ?? '');
  await tap(d2cb, 'cb-pickd-2', 102);
  const failed = last('editMessageText');
  check(assignCalls.length === 2, 'second driver tap reaches cars.assign');
  check(!!failed && failed.payload.text.includes('⚠️ Vehicle YC-1234 is already booked'), 'assign error surfaces on the message');

  // ---------------------------------------------------------- driver stage mirrors
  // Mock the pieces notifyStage touches: notifications, ADMINISTRATION roster,
  // assigner/mirror user lookups, and the assignment row + stage update.
  const ADMIN_CHAT = '555000999';
  prisma.notification = { createMany: async () => undefined, create: async () => undefined } as any;
  // Administration roster now resolves through PermissionsService (usersWithPermissions):
  // u1 (assigner) + u2 (Administration) hold cars.assign — u9 (the acting admin) is added
  // dynamically by the dedup scenarios below.
  (prisma as any).userRole = { findMany: async () => [{ userId: 'u9' }] }; // legacy shape kept for older paths
  (prisma.user as any).findUnique = async ({ where }: any) => {
    if (where.id === 'u1') return { telegramChatId: CHAT_OK };
    if (where.id === 'u2') return { telegramChatId: ADMIN_CHAT };
    if (where.id === 'u9') return { telegramChatId: ADMIN_CHAT };
    if (where.id === 'rq') return { telegramChatId: '555000888' }; // the requester
    return null;
  };
  (prisma.user as any).findMany = async ({ where }: any) => {
    const ids: string[] = where?.id?.in ?? [];
    return USERS.filter((u) => ids.includes(u.id) && u.status === 'ACTIVE' && u.telegramChatId);
  };
  const ackStore: Record<string, any> = {};
  const mkAssignment = (id: string) => (ackStore[id] ??= {
    id, requestId: 'r1', vehicleId: 'v1', driverId: 'd1', assignedById: 'u1', // assigned via Telegram by u1
    driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, telegramMessageId: '555',
  });
  (prisma as any).carAssignment = {
    findUnique: async ({ where }: any) => mkAssignment(where.id),
    update: async ({ where, data }: any) => {
      const row = mkAssignment(where.id);
      Object.assign(row, data);
      return {
        ...row,
        driver: { id: 'd1', name: 'U Kyaw', telegramChatId: null },
        vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' },
        carRequest: { destination: 'Testing Place', pickupLocation: 'Head Office', startDate: new Date(), endDate: new Date(), timeSlot: 'AM', purpose: null },
        request: { id: 'r1', docNumber: 'CAR-202609-0036', requesterId: 'rq', requester: { fullName: 'Salai Thant Zaw Win', employee: null } },
      };
    },
  };
  (prisma.vehicle as any).update = async () => undefined; // freeVehicle
  (prisma.driver as any).update = async () => undefined;

  // auto-complete mock: completeAfterReturn runs a small tx — request lookup + status writes
  const txWrites: any[] = [];
  let txTrip: string | null = null; // trip status seen by the auto-complete guard
  (prisma as any).$transaction = async (fn: (tx: any) => Promise<unknown>) =>
    fn({
      requestDocument: {
        findUnique: async ({ where: { id } }: any) => {
          const d = docs.find((x) => x.id === id);
          return d ? { id: d.id, status: d.status, docNumber: d.docNumber, requesterId: 'rq', carAssignment: { trip: txTrip ? { status: txTrip } : null } } : null;
        },
        update: async ({ where: { id }, data }: any) => {
          const d = docs.find((x) => x.id === id);
          if (d) d.status = data.status;
          txWrites.push({ table: 'requestDocument', id, data });
        },
      },
      carRequest: {
        update: async ({ where: { requestId }, data }: any) => txWrites.push({ table: 'carRequest', requestId, data }),
      },
    });

  // 15. each driver stage mirrors into the ASSIGNER's chat (and Administration keeps getting theirs)
  await (telegram as any).manualAck('a1', 'noted', { userId: 'u9', username: 'admin1' });
  const notedMirrors = sent('✓ U Kyaw noted CAR-202609-0036');
  check(notedMirrors.length === 2, 'Noted stage mirrors to exactly 2 chats (assigner + Administration)');
  check(notedMirrors.some((m) => m.payload.chat_id === CHAT_OK), 'assigner chat receives the Noted mirror');
  check(notedMirrors.some((m) => m.payload.chat_id === ADMIN_CHAT), 'Administration chat still receives the Noted mirror');
  const reqNoted = sent('✓ Driver noted — CAR-202609-0036');
  check(reqNoted.length === 1 && reqNoted[0].payload.chat_id === '555000888', 'Noted → requester (only) gets the driver+vehicle acknowledgement');
  check(String(reqNoted[0]?.payload?.text ?? '').includes('U Kyaw'), 'requester Noted message names the driver');

  await (telegram as any).manualAck('a1', 'arrived', { userId: 'u9', username: 'admin1' });
  const readyMirrors = sent('🚦 U Kyaw ready — CAR-202609-0036');
  check(readyMirrors.some((m) => m.payload.chat_id === CHAT_OK), 'Ready stage mirrors to the assigner chat');
  check(sent('🚗 Car is ready — CAR-202609-0036').length === 1, 'requester still receives the car-ready message');

  // trip under way (as it would be in production when the driver reports back)
  docs.find((d) => d.id === 'r1')!.status = 'IN_PROGRESS';
  await (telegram as any).manualAck('a1', 'returned', { userId: 'u9', username: 'admin1' });
  check(sent('🏁 Car available — CAR-202609-0036').some((m) => m.payload.chat_id === CHAT_OK), 'Back-at-office mirrors to the assigner chat');
  check(auditCalls.filter((a) => a === 'REQUEST_AUTO_COMPLETED').length === 1, 'Back-at-office auto-completes the request (REQUEST_AUTO_COMPLETED audit)');
  check(docs.find((d) => d.id === 'r1')!.status === 'COMPLETED', 'IN_PROGRESS request becomes COMPLETED after Back at Office');
  check(txWrites.some((w) => w.table === 'requestDocument' && w.data.status === 'COMPLETED'), 'base document row is closed');
  check(txWrites.some((w) => w.table === 'carRequest' && w.data.status === 'COMPLETED'), 'CarRequest mirror row also COMPLETED');

  // 15a-2. a STARTED trip (mileage open) is NOT auto-completed — Admin closes it via the trip form
  docs.find((d) => d.id === 'r1')!.status = 'IN_PROGRESS';
  txTrip = 'STARTED';
  await (telegram as any).manualAck('a5', 'returned', { userId: 'u9', username: 'admin1' });
  check(docs.find((d) => d.id === 'r1')!.status === 'IN_PROGRESS', 'STARTED trip stays IN_PROGRESS after Back at Office (mileage close-out stays with Administration)');
  check(auditCalls.filter((a) => a === 'REQUEST_AUTO_COMPLETED').length === 1, 'no auto-complete audit for a STARTED trip');
  txTrip = null;

  // 15b. assigner who IS Administration must get exactly ONE mirror (deduped):
  // roster shrinks to the assigner alone (u1) — he must receive exactly one
  // mirror, not a roster copy + an assigner copy.
  const beforeDedup = sent('✓ U Kyaw noted CAR-202609-0036').length;
  const realUsersWithPermissions = permissions.usersWithPermissions;
  permissions.usersWithPermissions = async (codes: string[]) =>
    codes.includes('cars.assign') ? ['u1'] : realUsersWithPermissions(codes);
  await (telegram as any).manualAck('a2', 'noted', { userId: 'u9', username: 'admin1' });
  const dedupDelta = sent('✓ U Kyaw noted CAR-202609-0036').length - beforeDedup;
  check(dedupDelta === 1, 'assigner who is also Administration receives exactly ONE mirror (no duplicate)');
  permissions.usersWithPermissions = realUsersWithPermissions;

  // ---------------------------------------------------------- reject flow (❌ button + reason conversation)
  // approver roster for offerApprovalButtons: our bound admin chat
  (prisma as any).user.findMany = async () => USERS.filter((u) => u.telegramChatId === CHAT_OK).map((u) => ({ telegramChatId: u.telegramChatId }));
  apiLog.length = 0;

  // 20. the approval mirror now carries a Reject button
  await (tgActions as any).offerApprovalButtons('r2'); // r2 = CAR-202609-0037, still PENDING
  const mirror2 = sent('New car request — CAR-202609-0037').pop();
  const rejBtn: any = mirror2?.payload?.reply_markup?.inline_keyboard?.flat().find((b: any) => b?.text === '❌ Reject');
  check(!!rejBtn && rejBtn.callback_data === 'wfa:rej:r2', 'approval mirror offers [❌ Reject] beside [✅ Approve]');
  check(Buffer.byteLength(rejBtn?.callback_data ?? '', 'utf8') <= 64, 'Reject callback fits the 64-byte limit');

  // 21. tapping Reject arms the conversation and asks for a reason
  await tap('wfa:rej:r2', 'cb-rej-1', 70);
  const askMsg = sent('— please type the reason').pop();
  check(!!askMsg && String(askMsg.payload.text).includes('CAR-202609-0037') && String(askMsg.payload.text).includes('/cancel'), 'Reject tap → bot asks for a reason (with /cancel hint)');
  const rejToast = last('answerCallbackQuery');
  check(!!rejToast && rejToast.payload.text.includes('reason'), 'Reject tap acknowledged with a toast');
  check((telegram as any).rejects.hasPending(CHAT_OK), 'conversation armed — next text becomes the reason');

  // 21b. wrong status is refused (r1 already APPROVED by test 11b)
  await tap('wfa:rej:r1', 'cb-rej-done', 71);
  const doneToast = last('answerCallbackQuery');
  check(!!doneToast && doneToast.payload.text.includes('nothing to reject'), 'Reject on non-pending doc → refused, no conversation armed');
  check(!(telegram as any).rejects.hasPending(CHAT_OK) === false, 'original r2 conversation still armed (untouched)');

  // 22. /cancel aborts without touching the request
  await text('/cancel', Number(CHAT_OK));
  check(sent('Rejection of CAR-202609-0037 cancelled').length === 1, '/cancel aborts the reject conversation politely');
  check(!(telegram as any).rejects.hasPending(CHAT_OK), 'conversation state cleared after /cancel');
  check(docs.find((d) => d.id === 'r2')!.status === 'PENDING_APPROVAL', '/cancel leaves the request PENDING');

  // 23. real reject: re-arm → the next text IS the reason → workflow.reject runs
  await tap('wfa:rej:r2', 'cb-rej-2', 72);
  await text('Vehicle unavailable for that date', Number(CHAT_OK));
  check(rejectComments.some((c) => c.rid === 'r2' && c.comment === 'Vehicle unavailable for that date'), 'reason text → workflow.reject() called with the typed comment');
  check(docs.find((d) => d.id === 'r2')!.status === 'REJECTED', 'request transitions to REJECTED');
  const stamp2 = last('editMessageText');
  check(!!stamp2 && stamp2.payload.message_id === 72 && String(stamp2.payload.text).includes('❌ Rejected — CAR-202609-0037'), 'original mirror repaints with the ❌ outcome stamp');
  check(String(stamp2?.payload?.text ?? '').includes('Vehicle unavailable'), 'outcome stamp shows the reason');
  check(String(stamp2?.payload?.text ?? '').includes('by salaithantzawwin'), 'outcome stamp names the rejecting admin');
  check(!(telegram as any).rejects.hasPending(CHAT_OK), 'conversation consumed after successful reject');

  // 23b. rejection failure → reason surfaced, state cleared, request unchanged
  await tap('wfa:rej:r2', 'cb-rej-3', 73); // r2 now REJECTED → arming refused
  await tap('wfa:rej:r3', 'cb-rej-4', 74); // arm against r3… but r3 is APPROVED → refused
  const failToast = last('answerCallbackQuery');
  check(!!failToast && failToast.payload.text.includes('nothing to reject'), 'arming against already-final docs refused');

  // 23c. defense-in-depth: an UNBOUND chat cannot arm or inject a rejection
  await tap('wfa:rej:r2', 'cb-rej-unbound', 75, Number(CHAT_STRANGER));
  await text('sneaky reason', Number(CHAT_STRANGER));
  check(!!last('answerCallbackQuery'), 'unbound reject tap is answered');
  check(!(telegram as any).rejects.hasPending(CHAT_STRANGER), 'unbound chat cannot arm a reject conversation');
  check(rejectComments.every((c) => c.comment !== 'sneaky reason'), 'unbound chat cannot inject a rejection');

  // ---------------------------------------------------------- post-assign message matrix
  // Drive the REAL sendAssignment → REAL driver-side handleCallback through all three
  // stages, asserting every chat's expected traffic end-to-end.
  const REQUESTER_CHAT = '555000888';
  const DRIVER_CHAT = '555000777'; // Telegram-bound driver
  // bot configured so sendAssignment/editStageMessage proceed past their config gate
  (prisma.systemSetting as any).findMany = async () => [
    { key: 'telegram.bot_token', value: 'TEST-TOKEN' },
    { key: 'telegram.enabled', value: 'true' },
  ];
  const fullAssignment = (id: string, driver = { id: 'd1', name: 'U Kyaw', telegramChatId: DRIVER_CHAT }) => ({
    id, requestId: 'r1', vehicleId: 'v1', driverId: driver.id, assignedById: 'u1',
    driverNotedAt: null, driverArrivedAt: null, departedAt: null, driverBackAtOfficeAt: null, telegramMessageId: '555',
    // readings already on the row: the taps below test the STAGE MACHINE, not the
    // kilo gate (that lives in telegram-kilo-gate.test.ts) — a captured reading
    // keeps the one-tap path
    startOdoKm: 1000, endOdoKm: 2000,
    driver,
    vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' },
    carRequest: { destination: 'Testing Place', pickupLocation: 'Head Office', startDate: new Date(), endDate: new Date(), timeSlot: 'AM', purpose: null },
    request: { id: 'r1', docNumber: 'CAR-202609-0036', requesterId: 'rq', requester: { fullName: 'Salai Thant Zaw Win', employee: { phone: '0977000111' } } },
  });
  const assignmentStore: Record<string, any> = {};
  const assignmentRow = (id: string) => {
    if (!assignmentStore[id]) {
      assignmentStore[id] = id === 'a4'
        ? fullAssignment('a4', { id: 'd9', name: 'Bound Driver', telegramChatId: DRIVER_CHAT })
        : fullAssignment(id);
    }
    return assignmentStore[id];
  };
  (prisma as any).carAssignment = {
    findUnique: async ({ where }: any) => assignmentRow(where.id),
    update: async ({ where, data }: any) => Object.assign(assignmentRow(where.id), data),
  };
  const assignedMsgCount = () => sent('ကား တာဝန်ပေးအပ်ပြီး — CAR-202609-0036').length;
  apiLog.length = 0; // isolate the matrix
  (prisma.userRole as any).findMany = async () => [{ userId: 'u9' }]; // pin roster shape (userId) for notifyStage

  // 16. assignment → driver receives the FULL route card (real sendAssignment)
  await (telegram as any).sendAssignment('a3');
  const driverCard = sent('ကား တာဝန်ပေးအပ်ပြီး — CAR-202609-0036').pop();
  check(!!driverCard && driverCard.payload.chat_id === DRIVER_CHAT, 'assigned → driver card with route details (driver chat)');
  check(!!driverCard && String(driverCard.payload.text).includes('📍 ကားထွက်မည့်နေရာ: Head Office'), 'driver card carries pickup, destination');
  check(!!driverCard && String(driverCard.payload.text).includes('👤 တောင်းခံသူ: Salai Thant Zaw Win'), 'driver card carries requester + vehicle info');
  check(!!driverCard && String(driverCard.payload.text).includes('မြေပုံတွင် ကြည့်ရန်'), 'driver card carries a Maps link');
  const dkb2 = driverCard?.payload?.reply_markup?.inline_keyboard?.[0] ?? [];
  check(dkb2.length === 4 && dkb2.every((b: any) => !String(b.text).startsWith('✅')), 'driver card shows all 4 stage buttons (Noted/Ready/Depart/Back, none done yet)');
  check(assignedMsgCount() === 1, 'exactly ONE assignment card was sent overall (requester/admin chats get none of it)');

  // 17. driver taps Noted → stage machine + mirrors (assigner + Administration)
  await tap('noted:a4', 'cb-noted', 555, Number(DRIVER_CHAT));
  check(auditCalls.includes('DRIVER_NOTED'), 'driver Noted tap → DRIVER_NOTED audit entry');
  check(sent('✓ Bound Driver noted CAR-202609-0036').length === 2, 'Noted mirrors = 2 (assigner + Administration chats)');
  check(sent('✓ Bound Driver noted CAR-202609-0036').every((m) => [CHAT_OK, ADMIN_CHAT].includes(m.payload.chat_id)), 'Noted mirrors go to assigner + Administration only');
  const notedToast = last('answerCallbackQuery');
  check(!!notedToast && notedToast.payload.text.includes('Administration ကို အသိပေးပြီးပါပြီ'), 'Noted tap acknowledged to the DRIVER with a toast');
  check(!!last('editMessageText') && last('editMessageText')!.payload.message_id === 555, 'driver card repaints with stage progress (same message)');

  // 18. driver taps Ready → requester rich message + mirrors
  await tap('arrived:a4', 'cb-arrived', 555, Number(DRIVER_CHAT));
  check(auditCalls.includes('DRIVER_ARRIVED'), 'driver Ready tap → DRIVER_ARRIVED audit entry');
  const reqReady = sent('🚗 Car is ready — CAR-202609-0036');
  check(reqReady.length === 1 && reqReady[0].payload.chat_id === REQUESTER_CHAT, 'Ready → REQUESTER (only) gets the rich car-ready message');
  check(String(reqReady[0]?.payload?.text ?? '').includes('is ready. Pickup: Head Office'), 'requester message names the driver + vehicle + route');
  check(sent('🚦 Bound Driver ready — CAR-202609-0036').length === 2, 'Ready mirrors = 2 (assigner + Administration)');

  // 18b. driver taps Depart → departedAt + DRIVER_DEPARTED audit (Phase 3A)
  await tap('depart:a4', 'cb-depart', 555, Number(DRIVER_CHAT));
  check(auditCalls.includes('DRIVER_DEPARTED'), 'driver Depart tap → DRIVER_DEPARTED audit entry');
  check(assignmentRow('a4').departedAt instanceof Date, 'Depart stamps departedAt');

  // 19. driver taps Back → vehicle freed + mirrors + AUTO-COMPLETE (IN_PROGRESS → COMPLETED)
  await tap('returned:a4', 'cb-back', 555, Number(DRIVER_CHAT));
  check(auditCalls.includes('DRIVER_RETURNED'), 'driver Back tap → DRIVER_RETURNED audit entry');
  const backMirrors = sent('🏁 Car available — CAR-202609-0036');
  check(backMirrors.length === 2 && backMirrors.every((m) => [CHAT_OK, ADMIN_CHAT].includes(m.payload.chat_id)), 'Back mirrors = 2 (assigner + Administration)');
  check(sent('Car is ready').length === 1, 'requester receives NO Back-at-office message');
  check(assignedMsgCount() === 1, 'requester/admin chats never receive the driver assignment card');
  check(docs.find((d) => d.id === 'r1')!.status === 'COMPLETED', 'driver Back tap (real callback path) auto-completes the request');
  check(auditCalls.filter((a) => a === 'REQUEST_AUTO_COMPLETED').length === 2, 'auto-complete audit fired again via the driver callback path');
  const autoBefore = auditCalls.filter((a) => a === 'REQUEST_AUTO_COMPLETED').length;
  await (telegram as any).completeAfterReturn('r1');
  check(auditCalls.filter((a) => a === 'REQUEST_AUTO_COMPLETED').length === autoBefore, 're-running completion on a COMPLETED doc is a no-op (idempotent)');

  // ---------------------------------------------------------- shared-trip group flows
  // REGRESSION (a8199d7 follow-up): when a second request joins as a SHARED trip,
  // the FIRST driver card — rendered before the join — must repaint with the
  // 🧑‍🤝‍🧑 Shared trip rider list (previously it stayed stale forever).
  // Model: requestDocuments rA (first trip, driver has a live card) + rB (second,
  // just joined) share sharedTripId 'grp-1'; one assignment row per request.
  const GROUP = 'grp-1';
  const sharedDocs = [
    { id: 'rA', docNumber: 'CAR-202609-0050', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requester: { fullName: 'First Rider' }, carRequest: { id: 'crA', requestId: 'rA', destination: 'Taunggyi', pickupLocation: 'Head Office', startDate: new Date(), endDate: new Date(), timeSlot: 'AM', purpose: null, sharedTripId: GROUP, passengers: 2 } },
    { id: 'rB', docNumber: 'CAR-202609-0051', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requester: { fullName: 'Second Rider' }, carRequest: { id: 'crB', requestId: 'rB', destination: 'Office Run', pickupLocation: 'Fortune', startDate: new Date(), endDate: new Date(), timeSlot: 'AM', purpose: null, sharedTripId: GROUP, passengers: 1 } },
  ];
  const sharedAssignments: Record<string, any> = {
    aA: { id: 'aA', requestId: 'rA', vehicleId: 'v1', driverId: 'd9', assignedById: 'u1', driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, telegramMessageId: '8001', startOdoKm: 1000, endOdoKm: 2000, driver: { id: 'd9', name: 'Shared Driver', telegramChatId: DRIVER_CHAT }, vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' }, carRequest: sharedDocs[0].carRequest, request: { id: 'rA', docNumber: 'CAR-202609-0050', requesterId: 'rqA', requester: { fullName: 'First Rider', employee: null } } },
    aB: { id: 'aB', requestId: 'rB', vehicleId: 'v1', driverId: 'd9', assignedById: 'u1', driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null, telegramMessageId: '8002', startOdoKm: 1000, endOdoKm: 2000, driver: { id: 'd9', name: 'Shared Driver', telegramChatId: DRIVER_CHAT }, vehicle: { id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace' }, carRequest: sharedDocs[1].carRequest, request: { id: 'rB', docNumber: 'CAR-202609-0051', requesterId: 'rqB', requester: { fullName: 'Second Rider', employee: null } } },
  };
  const sharedUpdateCalls: string[] = [];
  const sharedSave = prisma.carAssignment;
  const sharedFindUnique = sharedSave.findUnique;
  prisma.carAssignment = {
    ...sharedSave,
    findUnique: async ({ where }: any) => {
      if (where.id === 'aA') return sharedAssignments.aA;
      if (where.id === 'aB') return sharedAssignments.aB;
      return sharedFindUnique({ where });
    },
    update: async ({ where, data }: any) => {
      const row = sharedAssignments[where.id];
      if (row) {
        sharedUpdateCalls.push(where.id);
        Object.assign(row, data);
        return { ...row };
      }
      return sharedSave.update({ where, data });
    },
  } as any;
  const realReqDoc = prisma.requestDocument;
  (prisma.requestDocument as any).findMany = async ({ where }: any) => {
    const group = where?.carRequest?.sharedTripId;
    if (group === GROUP) {
      const statusFilter = where?.status;
      const rows = sharedDocs.filter((d) => {
        if (!statusFilter) return true;
        if (typeof statusFilter === 'string') return d.status === statusFilter;
        if (Array.isArray(statusFilter?.in)) return statusFilter.in.includes(d.status);
        return true;
      });
      return rows.map((d) => ({ ...d, carAssignment: { id: d.id === 'rA' ? 'aA' : 'aB' } }));
    }
    return (realReqDoc as any).findMany({ where });
  };
  apiLog.length = 0; // isolate shared-trip traffic

  // 24. joining repaints BOTH cards — the peer's stale first-trip card is the regression
  await (telegram as any).repaintDriverCards('aB');
  const sharedCards = apiLog.filter((e) => e.method === 'sendMessage' && typeof e.payload?.text === 'string' && e.payload.text.includes('🧑‍🤝‍🧑 ခရီးစဉ် မျှဝေ'));
  check(sharedCards.length === 2, 'shared repaint sends BOTH member cards (the stale first-trip card included)');
  // match on the card TITLE — every shared card also lists the peer's doc in its rider section
  const firstCard = sharedCards.find((m) => String(m.payload.text).includes('ကား တာဝန်ပေးအပ်ပြီး — CAR-202609-0050'));
  const secondCard = sharedCards.find((m) => String(m.payload.text).includes('ကား တာဝန်ပေးအပ်ပြီး — CAR-202609-0051'));
  check(!!firstCard && String(firstCard.payload.text).includes('CAR-202609-0051 — Office Run · Second Rider'), 'first-trip card now lists the joining peer (regression fixed)');
  check(!!firstCard && String(firstCard.payload.text).includes('• CAR-202609-0051 — Office Run · Second Rider · 📍 ကားထွက်မည့်နေရာ: Fortune'), 'first-trip card still shows the joining peer pickup location');
  check(!!secondCard && String(secondCard.payload.text).includes('CAR-202609-0050 — Taunggyi · First Rider'), 'joining card lists the first rider too');
  check(!!secondCard && String(secondCard.payload.text).includes('• CAR-202609-0050 — Taunggyi · First Rider · 📍 ကားထွက်မည့်နေရာ: Head Office'), 'joining card still shows the first rider pickup location');
  const b2bRow = (msg: any) => (msg?.payload?.reply_markup?.inline_keyboard ?? []).flat().find((b: any) => b?.text === '🏁 Back at Office — BOTH trips');
  check(!!b2bRow(firstCard) && b2bRow(firstCard).callback_data === 'b2b:aA', 'first card carries the combined Back button (b2b:aA)');
  check(!!b2bRow(secondCard) && b2bRow(secondCard).callback_data === 'b2b:aB', 'second card carries the combined Back button (b2b:aB)');

  // 25. assign() itself triggers the group repaint (CarsService → telegram fan-out)
  const { CarsService } = require('../src/cars/cars.service');
  const repaintCalls: string[] = [];
  const svcSharedAssign: any = new CarsService(
    {
      requestDocument: { findUnique: async () => ({ id: 'rB', docNumber: 'CAR-202609-0051', status: 'APPROVED', requesterId: 'rqB', carRequest: { id: 'crB', requestId: 'rB', startDate: new Date(), endDate: new Date(), assignment: null } }), update: async () => undefined },
      vehicle: { findUnique: async () => ({ id: 'v1', vehicleNo: 'YC-1234', brandModel: 'Toyota Hiace', status: 'AVAILABLE' }), update: async () => undefined },
      driverAbsence: { findFirst: async () => null },
      // assign() refuses vehicles blocked by an Administration unavailability window
      vehicleUnavailability: { findFirst: async () => null },
      driver: { update: async () => undefined, findUnique: async () => ({ name: 'Shared Driver' }) },
      carRequest: { findFirst: async () => ({ requestId: 'rA', sharedTripId: GROUP }), findUnique: async () => ({ sharedTripId: GROUP }), update: async () => undefined, findMany: async () => [] },
      carAssignment: { upsert: async () => ({ id: 'aB', requestId: 'rB' }), findUnique: async () => ({ id: 'aB' }), findMany: async () => [] },
      $transaction: async (fn: any) => fn({
        carRequest: { findFirst: async () => ({ requestId: 'rA', sharedTripId: null }), update: async () => undefined, findMany: async () => [] },
        carAssignment: { upsert: async () => ({ id: 'aB', requestId: 'rB' }), findMany: async () => [] },
        requestDocument: { update: async () => undefined },
        vehicle: { update: async () => undefined },
        driver: { update: async () => undefined },
      }),
      notification: { create: async () => undefined },
    } as any,
    { userHas: async () => true } as any,
    {} as any,
    { notify: async () => undefined } as any,
    { log: async () => undefined } as any,
    { sendAssignment: async () => undefined, repaintDriverCards: async (id: string) => { repaintCalls.push(id); } } as any,
  );
  await svcSharedAssign.assign('rB', { vehicleId: 'v1', driverId: 'd9', share: true }, { userId: 'u9', username: 'admin' });
  check(repaintCalls.includes('aB'), 'share-assign calls repaintDriverCards (group fan-out wired in assign())');

  // 26. combined Back — one tap (×2 confirm) completes BOTH shared trips
  apiLog.length = 0;
  auditCalls.length = 0;
  txWrites.length = 0;
  const statuses = () => sharedDocs.map((d) => d.status);
  // make the tx read the SHARED docs so completeAfterReturn closes rA+rB
  (prisma as any).$transaction = async (fn: any) => fn({
    requestDocument: {
      findUnique: async ({ where: { id } }: any) => {
        const d = sharedDocs.find((x) => x.id === id);
        return d ? { id: d.id, status: d.status, docNumber: d.docNumber, requesterId: d.requesterId, carAssignment: { trip: null } } : null;
      },
      update: async ({ where: { id }, data }: any) => {
        const d = sharedDocs.find((x) => x.id === id);
        if (d) d.status = data.status;
        txWrites.push({ table: 'requestDocument', id, data });
      },
    },
    carRequest: { update: async () => undefined },
  });
  (prisma as any).user.findUnique = async ({ where }: any) => (where.id === 'rqA' ? { telegramChatId: '555000881' } : where.id === 'rqB' ? { telegramChatId: '555000882' } : null);
  // FIRST tap arms the confirm — nothing closes yet
  // The repaint above sent a FRESH card; a tap must come from that card's message id
  // (the stale-card guard rejects old ids by design).
  const aACardMsgId = Number(sharedAssignments.aA.telegramMessageId);
  check(aACardMsgId !== 8001, 'repaint stored the fresh card id on aA (stale id superseded)');
  await tap('b2b:aA', 'cb-b2b-1', aACardMsgId, Number(DRIVER_CHAT));
  check(statuses().every((s) => s === 'IN_PROGRESS'), 'first b2b tap only ARMS the confirm — both trips still IN_PROGRESS');
  check(last('answerCallbackQuery')?.payload?.text === 'ခရီးစဉ် နှစ်ခုလုံး ပြီးကြောင်း အတည်ပြုရန် ထပ်နှိပ်ပါ', 'first tap answers with the confirm prompt');
  // SECOND tap within 30s executes — both trips close with ONE logical action
  await tap('b2b:aA', 'cb-b2b-2', aACardMsgId, Number(DRIVER_CHAT));
  check(statuses().every((s) => s === 'COMPLETED'), 'confirmed b2b tap completes BOTH shared requests');
  check(txWrites.filter((w) => w.table === 'requestDocument' && w.data.status === 'COMPLETED').length === 2, 'both base documents closed (COMPLETED)');
  check(auditCalls.filter((a) => a === 'REQUEST_AUTO_COMPLETED').length === 2, 'auto-complete audit fired for BOTH trips');
  check(auditCalls.filter((a) => a === 'DRIVER_RETURNED').length === 2, 'DRIVER_RETURNED audit recorded per trip (combinedBack: true)');
  check(sharedAssignments.aA.driverBackAtOfficeAt && sharedAssignments.aB.driverBackAtOfficeAt, 'both assignments carry driverBackAtOfficeAt');
  check(sharedUpdateCalls.includes('aA') && sharedUpdateCalls.includes('aB'), 'stage machine ran for both assignment rows');
  const b2bDone = [...apiLog].reverse().find((e) => e.method === 'answerCallbackQuery');
  check(!!b2bDone && String(b2bDone.payload?.text ?? '').includes('ခရီးစဉ် နှစ်ခုလုံး ပြီးပါပြီ'), 'final toast confirms BOTH trips are done');

  // 26b. Shared trip section survives completion: one rider done first, then all done
  sharedDocs[0].status = 'COMPLETED';
  sharedDocs[1].status = 'IN_PROGRESS';
  apiLog.length = 0;
  await (telegram as any).repaintDriverCards('aB');
  const oneDoneCards = apiLog.filter((e) => e.method === 'editMessageText');
  const oneDoneText = oneDoneCards.map((e) => String(e.payload?.text ?? '')).join('\n');
  check(oneDoneText.includes('CAR-202609-0050 — Taunggyi · First Rider'), 'first rider completed: still listed on active partner card after repaint');
  check(oneDoneText.includes('📍 ကားထွက်မည့်နေရာ: Head Office'), 'first rider completed: pickup location still listed on active partner card');
  sharedDocs[0].status = 'COMPLETED';
  sharedDocs[1].status = 'COMPLETED';
  apiLog.length = 0;
  await (telegram as any).editStageMessage(sharedAssignments.aA);
  await (telegram as any).editStageMessage(sharedAssignments.aB);
  const allDoneText = apiLog.filter((e) => e.method === 'editMessageText').map((e) => String(e.payload?.text ?? '')).join('\n');
  check(allDoneText.includes('CAR-202609-0051 — Office Run · Second Rider'), 'all completed: A final card still lists B in Shared trip section');
  check(allDoneText.includes('📍 ကားထွက်မည့်နေရာ: Fortune'), 'all completed: A final card still lists B pickup location');
  check(allDoneText.includes('CAR-202609-0050 — Taunggyi · First Rider'), 'all completed: B final card still lists A in Shared trip section');
  check(allDoneText.includes('📍 ကားထွက်မည့်နေရာ: Head Office'), 'all completed: B final card still lists A pickup location');

  // 27. stray chat cannot trigger the combined back (driver-binding enforced)
  const strayBefore = statuses().join(',');
  await tap('b2b:aB', 'cb-b2b-stray', 8002, Number(CHAT_STRANGER));
  check(statuses().join(',') === strayBefore, 'stranger chat tapping b2b → nothing happens (not authorized)');
  check(last('answerCallbackQuery')?.payload?.text === 'ခွင့်ပြုချက် မရှိပါ', 'stranger tap answered with Not authorized');

  console.log(failures === 0 ? '\nALL CHECKS PASSED ✅' : `\n${failures} CHECK(S) FAILED ❌`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('HARNESS ERROR:', e);
  process.exit(2);
});
