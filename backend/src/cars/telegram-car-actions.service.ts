import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { WorkflowService } from '../workflow/workflow.module';
import { PermissionsService } from '../auth/permissions.service';
import { TelegramService } from '../telegram/telegram.service';
import { CarsService } from './cars.service';
import { outOnRoadWhere } from './overdue.util';
import { yangonNow, yangonShort, yangonShortPadded, yangonClock } from '../util/yangon-time';

/**
 * Telegram as a full administration surface (no AMS login needed):
 * a bound Administration user taps [Approve] on the Telegram mirror of a pending
 * car request, then picks a vehicle and a driver from inline lists — every tap is
 * executed BY THE BOUND AMS USER through the very same services the web UI uses
 * (role checks, separation of duties, overlap checks, audit — nothing bypassed).
 * Lives in CarsModule (needs CarsService); wires into TelegramService's poll loop.
 */
/** Inline buttons that act on the live /car draft — only the newest card may drive it. */
const CAR_FORM_ACTIONS = [
  'carslot',
  'carquick',
  'carday',
  'carpax',
  'carextra',
  'carback',
  'carnew',
  'carsubmit',
  'carcancel',
];

@Injectable()
export class TelegramCarActionsService {
  private readonly logger = new Logger(TelegramCarActionsService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private workflow: WorkflowService,
    private cars: CarsService,
    private telegram: TelegramService,
    private permissions: PermissionsService,
  ) {}

  /** Called by CarsModule bootstrap: hook the poll loop + the submit mirror. */
  wire() {
    this.telegram.approvals = {
      // messageId must travel through — the /car stale-card guard and the tap log
      handleAction: (data, chatId, callbackId, messageId) => this.handleAction(data, chatId, callbackId, messageId),
    };
    this.telegram.commands = {
      handleText: (text, chatId) => this.handleCommand(text, chatId),
    };
    this.telegram.rejects = {
      handleText: (text, chatId) => this.handleRejectText(text, chatId),
      hasPending: (chatId) => this.pendingRejects.has(chatId),
    };
    this.telegram.carRequests = {
      handleCommand: async (text, chatId) => {
        await this.handleCarCommand(text, chatId);
        return true;
      },
      handleText: (text, chatId) => this.handleCarText(text, chatId),
      hasPending: (chatId) => this.pendingCarRequests.has(chatId),
    };
    // ⏰ Delay flow — the driver-reported ETA is EXECUTED BY CarsService (the same
    // one the web panel uses: guards, notifications, audit — nothing bypassed)
    this.telegram.etaRef = {
      reportEta: (assignmentId, minutesOrText, chatId, callbackId) =>
        this.reportEta(assignmentId, minutesOrText, chatId, callbackId),
    };
    this.workflow.onSubmittedTelegram = (requestId) => this.offerApprovalButtons(requestId);
  }

  /**
   * Slash commands (from the poll loop):
   *   /assign CAR-202609-0035 — re-offer the vehicle picker for an approved,
   *   unassigned car request (recovers a lost/scroll-past picker message)
   *   /assign              — list approved-unassigned car requests
   */
  async handleCommand(text: string, chatId: string): Promise<boolean> {
    this.logger.log(`/assign handler entered: "${text}" (chat ${chatId})`);
    const [rawCommand, ...rest] = text.replace(/\s+/, ' ').split(' ');
    const command = rawCommand.toLowerCase().replace(/@.*$/, ''); // strip /assign@BotName
    if (command === '/car') {
      await this.handleCarCommand(text, chatId);
      return true;
    }
    if (command === '/mytrips') {
      await this.handleMyTrips(chatId);
      return true;
    }
    if (command === '/help') {
      await this.sendHelpCard(chatId);
      return true;
    }
    if (command !== '/assign') {
      this.logger.warn(`/assign handler: parsed command "${command}" did not match — ignoring`);
      return false;
    }
    const docNumber = rest.join(' ').trim().toUpperCase();
    try {
      const user = await this.boundUser(chatId);
      if (!user) {
        await this.telegram.sendRaw(chatId, '❌ Your Telegram is not linked to an AMS account.');
        return true;
      }
      // same gate as the web UI's @RequirePermissions(cars.assign)
      const perms = await this.permissions.forUser(user.id);
      if (!perms.includes('cars.assign')) {
        await this.telegram.sendRaw(chatId, '⛔ You need the car-assignment permission (cars.assign) to use /assign.');
        return true;
      }
      if (!docNumber) {
        await this.sendAssignQueue(chatId);
        return true;
      }
      const request = await this.prisma.requestDocument.findFirst({
        where: { docNumber, docType: 'CAR_REQUEST' },
        include: { carRequest: { select: { assignment: { select: { releasedAt: true } } } } },
      });
      if (!request || !request.carRequest) {
        await this.telegram.sendRaw(chatId, `❌ Car request ${escapeHtml(docNumber)} not found.`);
        return true;
      }
      if (request.status === 'APPROVED' && request.carRequest.assignment?.releasedAt === null) {
        await this.telegram.sendRaw(chatId, `ℹ️ ${escapeHtml(docNumber)} already has an active assignment. Use the web UI to change it.`);
        return true;
      }
      if (request.status !== 'APPROVED') {
        await this.telegram.sendRaw(chatId, `⚠️ ${escapeHtml(docNumber)} is ${request.status} — only APPROVED requests can be assigned.`);
        return true;
      }
      // window already long gone → the trip can no longer happen; the 07:00 cron
      // will expire it — refuse instead of booking a car for a forgotten request
      const crWin = await this.prisma.carRequest.findUnique({ where: { requestId: request.id }, select: { endDate: true } });
      if (crWin?.endDate && new Date(crWin.endDate).getTime() < Date.now() - 2 * 3600 * 1000) {
        await this.telegram.sendRaw(chatId, `⌛ ${escapeHtml(docNumber)} — the trip window ended more than 2 hours ago. It is closed as unserved; ask the requester to submit a new /car request if still needed.`);
        return true;
      }
      await this.offerAssignVehicle(request.id, chatId);
    } catch (e) {
      this.logger.warn(`/assign failed: ${(e as Error).message}`);
      await this.telegram.sendRaw(chatId, '⚠️ Something went wrong — please try again.').catch(() => undefined);
    }
    return true;
  }

  // ============================================================ /mytrips — my car requests, cancel from the phone

  /** /help — Burmese quick-reference for every car shortcut (new users start here). */
  private async sendHelpCard(chatId: string): Promise<void> {
    await this.telegram.sendRaw(
      chatId,
      [
        '📖 <b>ကားတောင်းခံမှု — အသုံးပြုနည်း အမြန်လမ်းညွှန်</b>',
        '',
        '<b>/car</b> — ကားတောင်းခံမှု အသစ်',
        '<b>/meeting</b> — အစည်းအဝေး တောင်းခံမှု အသစ် (ခေါင်းစဉ် / စတင်ချိန် / တက်ရောက်သူ)',
        '• ↩️ <b>ရုံးချုပ်ပြန်</b> — လက်ရှိနေရာကနေ ရုံးချုပ်ပြန် (အမြန်)',
        '  ဥပမာ — <b>"4:00 PM / 2 / Fortune Office"</b> (အချိန် / လိုက်ပါသူ / နေရာ)',
        '• 🆕 <b>အသစ်တောင်းခံမယ်</b> — ခရီးအသစ် (ပုံမှန် form)',
        '  ရိုးရိုးရေးလည်းရ — "မန္တလေး" (နေရာ) · "5/10 09:00" (အချိန်) · "full day"',
        '',
        '<b>/mytrips</b> — ကျွန်ုပ်၏ ခရီးများ ကြည့်ရန် + [❌ ပယ်ဖျက်]',
        '  (ပယ်ဖျက်ရန် ခလုတ်ကို နှစ်ချက်နှိပ်)',
        '',
        '<i>အခြား — /help ဒီ card ကို ပြန်ပြမယ်</i>',
      ].join('\n'),
    );
  }

  /** Pending /mytrips cancellations per chat — [❌ Cancel] arms, next [✅ Yes] confirms. */
  private tripCancels = new Map<string, { requestId: string; docNumber: string; messageId?: number; at: number }>();
  private static readonly TRIP_CANCEL_TTL_MS = 5 * 60 * 1000;

  /** /mytrips — the bound user's car requests that still matter (waiting/approved/on the road), with cancel buttons. */
  private async handleMyTrips(chatId: string): Promise<void> {
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.sendRaw(chatId, '❌ Your Telegram is not linked to an AMS account.');
      return;
    }
    const trips = await this.prisma.requestDocument.findMany({
      where: {
        requesterId: user.id,
        docType: 'CAR_REQUEST',
        status: { in: ['PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as never },
      },
      orderBy: { updatedAt: 'desc' },
      take: 10,
      select: {
        id: true, docNumber: true, status: true,
        carRequest: { select: { destination: true, startDate: true, endDate: true, vehicle: { select: { vehicleNo: true } }, driver: { select: { name: true } } } },
      },
    });
    if (trips.length === 0) {
      await this.telegram.sendRaw(chatId, '🎉 လက်ရှိ တောင်းခံထားတဲ့ ခရီး မရှိပါ။ (No open car requests — send /car to make one.)');
      return;
    }
    const statusLabel: Record<string, string> = {
      PENDING_APPROVAL: '⏳ ခွင့်ပြုချက် စောင့်နေ',
      APPROVED: '✅ အတည်ဖြစ် — ကား စောင့်နေ',
      IN_PROGRESS: '🚗 ခရီးဆက်နေ/လာချိန်',
    };
    const fmt = (d: Date) => yangonShortPadded(d);
    const lines = trips.map((t) => {
      const cr = t.carRequest;
      const car = cr?.vehicle ? `\n🚙 ${escapeHtml(cr.vehicle.vehicleNo)}${cr.driver ? ` · 👤 ${escapeHtml(cr.driver.name)}` : ''}` : '';
      return `${statusLabel[t.status] ?? t.status} — <b>${escapeHtml(t.docNumber)}</b>\n🗺 ${escapeHtml(cr?.destination ?? '—')}\n📅 ${fmt(cr!.startDate)} → ${fmt(cr!.endDate)}${car}`;
    });
    // inline keyboard mirrors the list order; data = wfa:tripcancel:<requestId> (48–63 bytes ✓)
    const keyboard = {
      inline_keyboard: trips.map((t) => [{ text: `❌ ${t.docNumber} ပယ်ဖျက်`, callback_data: `wfa:tripcancel:${t.id}` }]),
    };
    await this.telegram.sendRaw(chatId, `🧳 <b>ကျွန်ုပ်၏ ခရီးများ (${trips.length})</b>\n\n${lines.join('\n\n')}`, { reply_markup: keyboard });
  }

  /** [❌ <doc> ပယ်ဖျက်] — first tap arms (5 min TTL), the second tap on the SAME
   *  button confirms. Cancellation runs through the SAME workflow services as the
   *  web UI (PENDING → cancel; APPROVED/IN_PROGRESS → cancelApproved → the car
   *  hook frees the vehicle/driver and notifies everyone). */
  private async actTripCancel(requestId: string, chatId: string, callbackId: string): Promise<void> {
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.answer(callbackId, 'Not authorized');
      return;
    }
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { docNumber: true, status: true, requesterId: true },
    });
    if (!doc || doc.requesterId !== user.id) {
      await this.telegram.answer(callbackId, 'Not your request');
      return;
    }
    const pending = this.tripCancels.get(chatId);
    const armed = pending?.requestId === requestId && Date.now() - pending.at <= TelegramCarActionsService.TRIP_CANCEL_TTL_MS;
    if (!armed) {
      // first tap → arm + ask for confirmation (bounded map like the other conversation state)
      if (this.tripCancels.size > 200) {
        for (const [k, v] of this.tripCancels) {
          if (Date.now() - v.at > TelegramCarActionsService.TRIP_CANCEL_TTL_MS) this.tripCancels.delete(k);
        }
      }
      this.tripCancels.set(chatId, { requestId, docNumber: doc.docNumber, messageId: this.telegram.peekCallbackMessage(chatId, callbackId), at: Date.now() });
      await this.telegram.answer(callbackId, `❓ ${doc.docNumber} ကို ပယ်ဖျက်မှာလား? — အတည်ပြုရန် ထပ်နှိပ်ပါ`);
      return;
    }
    // confirmed → cancel through the same engine as the web UI
    this.tripCancels.delete(chatId);
    const actor = { userId: user.id, username: user.username } as never;
    const stamp = yangonClock(new Date());
    try {
      if (['DRAFT', 'SUBMITTED', 'PENDING_APPROVAL'].includes(doc.status)) {
        await this.workflow.cancel(requestId, actor, 'Cancelled via Telegram');
      } else if (['APPROVED', 'IN_PROGRESS'].includes(doc.status)) {
        // car module hook (registered in CarsModule) frees vehicle+driver and notifies —
        // a STARTED trip is refused by the hook, which lands in the catch below
        await this.workflow.cancelApproved(requestId, actor, 'Cancelled via Telegram');
      } else {
        await this.telegram.answer(callbackId, `Cannot cancel from ${doc.status}`);
        return;
      }
      await this.telegram.editCallbackMessage(chatId, callbackId, `❌ ပယ်ဖျက်လိုက်ပါပြီ — ${escapeHtml(doc.docNumber)} · ${stamp}`);
      await this.telegram.answer(callbackId, 'ပယ်ဖျက်ပြီးပါပြီ');
    } catch (e) {
      await this.telegram.editCallbackMessage(chatId, callbackId, `⚠️ ပယ်ဖျက်မရပါ — ${escapeHtml((e as Error).message || 'error')}`);
      await this.telegram.answer(callbackId, 'Could not cancel');
    }
  }

  /** List approved-unassigned car requests with ready-to-tap /assign commands. */
  private async sendAssignQueue(chatId: string) {
    const rows = await this.prisma.requestDocument.findMany({
      // expired windows (>24h past) are hidden — the 07:00 cron expires them; serving a forgotten request would book a dead trip
      where: { docType: 'CAR_REQUEST', status: 'APPROVED', carRequest: { vehicleId: null, endDate: { gt: new Date(Date.now() - 2 * 3600 * 1000) } } },
      orderBy: { updatedAt: 'desc' },
      take: 10,
      select: {
        docNumber: true, title: true,
        requester: { select: { fullName: true } },
        carRequest: { select: { destination: true, startDate: true, endDate: true } },
      },
    });
    if (rows.length === 0) {
      await this.telegram.sendRaw(chatId, '🎉 No approved car requests are waiting for a vehicle.');
      return;
    }
    const lines = rows.map((r) => {
      const cr = r.carRequest;
      const when = cr ? `\n📅 ${yangonShort(new Date(cr.startDate))} → ${yangonShort(new Date(cr.endDate))}` : '';
      const dest = cr?.destination ? `\n🗺 ${escapeHtml(cr.destination)}` : '';
      return `🚗 <b>${escapeHtml(r.docNumber)}</b> — ${escapeHtml(r.title)}\n👤 ${escapeHtml(r.requester.fullName)}${dest}${when}\n➡️ /assign ${r.docNumber}`;
    });
    await this.telegram.sendRaw(chatId, `📋 <b>Approved — waiting for vehicle (${rows.length})</b>\n\n${lines.join('\n\n')}`);
  }

  /** Resolve the AMS user bound to this Telegram chat (null = not authorized). */
  private async boundUser(chatId: string) {
    return this.prisma.user.findFirst({
      where: { telegramChatId: chatId, status: 'ACTIVE' },
      select: { id: true, username: true, fullName: true },
    });
  }

  /**
   * Mirror of a pending CAR request gains [✅ Approve] — sent to every bound
   * ADMINISTRATION user. Called by WorkflowService after each submit.
   */
  async offerApprovalButtons(requestId: string) {
    try {
      const request = await this.prisma.requestDocument.findUnique({
        where: { id: requestId },
        include: {
          requester: { select: { fullName: true } },
          carRequest: { select: { destination: true, startDate: true, endDate: true, pickupLocation: true, passengers: true, specialRequest: true } },
        },
      });
      if (!request || request.status !== 'PENDING_APPROVAL' || !request.carRequest) return; // car flow only
      // RBAC-native: the card goes ONLY to people whose tap can actually succeed —
      // the resolved workflow step's role (Administration for cars), SYSTEM_ADMIN,
      // and active delegates of those holders — and never to the requester
      // (separation of duties). The old `approvals.act` broadcast also reached
      // Management / Department Heads, whose [✅ Approve] always failed the
      // step-role check with a 403 and destroyed their copy of the card.
      const approverIds = await this.workflow.approverUserIds(requestId);
      const approvers = await this.prisma.user.findMany({
        where: { id: { in: approverIds }, status: 'ACTIVE', telegramChatId: { not: null } },
        select: { telegramChatId: true },
      });
      const cr = request.carRequest;
      // TZ-safe Yangon wall clock via the shared util (pre-shift +6.5h then UTC
      // getters — toLocaleString without a timeZone option follows the server's
      // zone, which broke this card on UTC runners).
      const when = `\n📅 ${yangonShort(new Date(cr.startDate))} → ${yangonShort(new Date(cr.endDate))}`;
      const dest = `\n🗺 ${cr.destination}${cr.pickupLocation ? ` (Pickup: ${cr.pickupLocation})` : ''}${cr.passengers ? ` · 👥 ${cr.passengers}` : ''}`;
      const why = request.description ? `\n📝 ${escapeHtml(request.description)}` : '';
      const special = cr.specialRequest ? `\n⭐ Special: ${escapeHtml(cr.specialRequest)}` : '';
      // ⌛ decision-time warning: approving a dead window only makes sense for
      // rides that actually happened; otherwise the request should be rejected
      const pastWarn = TelegramCarActionsService.pastWindowWarn(cr.endDate);
      const text = `🆕 <b>New car request — ${escapeHtml(request.docNumber)}</b>\n${escapeHtml(request.title)}\n👤 ${escapeHtml(request.requester.fullName)}${when}${pastWarn}${dest}${special}${why}`;
      for (const a of approvers) {
        if (!a.telegramChatId) continue;
        await this.telegram.sendRaw(a.telegramChatId, text, {
          reply_markup:        {
          inline_keyboard: [[
              { text: '✅ Approve', callback_data: `wfa:approve:${requestId}` },
              { text: '❌ Reject', callback_data: `wfa:rej:${requestId}` },
            ], [
              { text: '＋30 မိနစ်', callback_data: `wfa:ashift:${requestId}:30` },
              { text: '＋1 နာရီ', callback_data: `wfa:ashift:${requestId}:60` },
            ], [
              { text: '👁 Open in AMS', callback_data: `wfa:noop:${requestId}` },
            ]],
          },
        });
      }
    } catch (e) {
      this.logger.warn(`offerApprovalButtons failed: ${(e as Error).message}`);
    }
  }

  /**
   * Telegram caps inline-button callback_data at 64 BYTES — raw `wfa:pickv:<uuid>:<uuid>`
   * is 82+ bytes and was rejected with BUTTON_DATA_INVALID (the picker never rendered).
   * Pick buttons therefore carry short random tokens; the real ids live in this map
   * (bounded — stale buttons after a restart just answer "expired").
   * The [✅ Approve]/[❌ Reject] buttons keep their raw form: `wfa:approve:<uuid>` /
   * `wfa:rej:<uuid>` = 48 bytes ✓.
   */
  private pickTokens = new Map<string, { requestId: string; vehicleId?: string; driverId?: string }>();

  /**
   * Pending rejection reasons per chat — [❌ Reject] arms a conversation and the
   * next plain text from that chat IS the reason (Telegram has no native prompt).
   * Bounded + TTL'd so abandoned conversations expire silently (10 min).
   */
  private pendingRejects = new Map<string, { requestId: string; docNumber: string; messageId?: number; at: number }>();
  private static readonly REJECT_TTL_MS = 10 * 60 * 1000;

  /** The request a card button acts on: the uuid itself, or the pick token's payload. */
  private requestIdOf(action: string, arg1?: string): string | undefined {
    if (action === 'av' || action === 'pv' || action === 'pd') return this.pickTokens.get(arg1 ?? '')?.requestId;
    // approve / ashift / rej / noop carry the request id as their argument
    if (action === 'approve' || action === 'ashift' || action === 'rej' || action === 'noop') return arg1 || undefined;
    return undefined;
  }

  /** docNumber for the tap log — cached; a lookup failure never blocks the tap. */
  private docNumbers = new Map<string, string>();
  private async docNumberOf(requestId: string): Promise<string | undefined> {
    const hit = this.docNumbers.get(requestId);
    if (hit) return hit;
    try {
      const doc = await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { docNumber: true } });
      if (!doc) return undefined;
      if (this.docNumbers.size > 500) this.docNumbers.clear(); // bounded, like other state
      this.docNumbers.set(requestId, doc.docNumber);
      return doc.docNumber;
    } catch {
      return undefined;
    }
  }

  private newToken(payload: { requestId: string; vehicleId?: string; driverId?: string }): string {
    if (this.pickTokens.size > 1000) this.pickTokens.clear(); // bounded — pickers are transient
    const token = Math.random().toString(16).slice(2, 10) + Date.now().toString(36).slice(-3); // 11 chars → `wfa:pd:<token>` = 18 bytes
    this.pickTokens.set(token, payload);
    return token;
  }

  /** Entry point for wfa:* callbacks coming from the poll loop (prefix pre-checked). */
  async handleAction(data: string, chatId: string, callbackId: string, messageId?: number): Promise<boolean> {
    const [prefix, action, arg1] = data.split(':');
    if (prefix !== 'wfa') return false; // defensive — poll loop already filtered
    if (action === 'noop') {
      await this.telegram.answer(callbackId, 'Open AMS in your browser to view details');
      return true;
    }
    // One line for every inline-button tap on a bot card — approve/assign/reject
    // as well as the /car form — with the button, the message it was pressed on,
    // and whether that message had been replaced. Only /car form buttons have a
    // live-draft guard, so stale is '-' (no such notion) for the other cards.
    const liveCarCard = CAR_FORM_ACTIONS.includes(action) ? this.carCardMessages.get(chatId) : undefined;
    const stale = !!(messageId && liveCarCard && messageId !== liveCarCard);
    // Approve/assign/reject taps act on a request — name it (and its doc number)
    // so a log line answers "what did this button do" without the chat.
    const tapRequestId = this.requestIdOf(action, arg1);
    const tapDoc = tapRequestId ? await this.docNumberOf(tapRequestId) : undefined;
    this.logger.log(
      `card tap action=${action} card=${messageId ?? 'unknown'} stale=${liveCarCard ? (stale ? 'yes' : 'no') : '-'}${stale ? ` live=${liveCarCard}` : ''}${tapRequestId ? ` req=${tapRequestId}` : ''}${tapDoc ? ` doc=${tapDoc}` : ''}`,
    );
    // /car cards stay tappable in the chat history forever, but only the newest
    // card drives the live draft. Acting from an older card (a 🆕 / ↩️ / Submit
    // tap on a card sent earlier) would reset or submit a form the user is not
    // looking at, and repaint a DIFFERENT message, so the tap would look dead
    // while quietly wiping their answers. Nudge them to the live card instead —
    // same guard the assignment flow uses.
    if (stale) {
      await this.telegram.answer(callbackId, '⚠️ ဒီကဒ်က ဟောင်းသွားပါပြီ — အသစ်ဆုံး ကားတောင်းခံမှု ကဒ်ကို သုံးပါ (သို့) /car ပြန်ရိုက်ပါ');
      return true;
    }
    // /car form buttons — slot pick, quick time, extra fields toggle, submit, cancel.
    // Any form-mode tap settles the chooser stage into that form.
    if (['carslot', 'carquick', 'carday', 'carpax', 'carextra', 'carback', 'carnew'].includes(action)) {
      const e0 = this.liveCarDraft(chatId);
      if (e0) delete (e0.draft as Record<string, unknown>).choose;
    }
    if (action === 'carday') {
      await this.actCarDay(arg1 ?? '', chatId, callbackId);
      return true;
    }
    if (action === 'carpax') {
      await this.actCarPax(arg1 ?? '', chatId, callbackId);
      return true;
    }
    if (action === 'carslot') {
      await this.actCarSlot(arg1 ?? '', chatId, callbackId);
      return true;
    }
    if (action === 'carquick') {
      await this.actCarQuickTime(data.slice('wfa:carquick:'.length), chatId, callbackId);
      return true;
    }
    if (action === 'carextra') {
      const entry = this.liveCarDraft(chatId);
      if (!entry) {
        await this.telegram.answer(callbackId, 'Expired — send /car again');
        return true;
      }
      entry.at = Date.now();
      entry.draft.showExtra = entry.draft.showExtra ? undefined : 1;
      await this.telegram.answer(callbackId, entry.draft.showExtra ? 'ထပ်ဖြည့်ရန် ပြလိုက်ပါပြီ' : 'ဖျောက်လိုက်ပါပြီ');
      await this.sendRawCard(chatId, this.renderCarCard(chatId));
      return true;
    }
    if (action === 'carback') {
      await this.actCarBack(chatId, callbackId);
      return true;
    }
    if (action === 'carnew') {
      await this.actCarNew(chatId, callbackId);
      return true;
    }
    if (action === 'tripcancel') {
      await this.actTripCancel(arg1 ?? '', chatId, callbackId);
      return true;
    }
    if (action === 'carsubmit') {
      await this.actCarSubmit(chatId, callbackId);
      return true;
    }
    if (action === 'carcancel') {
      await this.actCarCancel(chatId, callbackId);
      return true;
    }

    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.answer(callbackId, 'Not authorized — your Telegram is not linked to an AMS account');
      return true;
    }
    const actor = { userId: user.id, username: user.username };

    if (action === 'approve') {
      await this.actApprove(arg1 ?? '', chatId, callbackId, actor);
      return true;
    }
    if (action === 'ashift') {
      await this.actApproveShift(arg1 ?? '', data, chatId, callbackId);
      return true;
    }
    if (action === 'rej') {
      await this.actBeginReject(arg1 ?? '', chatId, callbackId);
      return true;
    }
    if (action === 'av') {
      // [🚗 Assign Car] on the approved stamp — re-offers the vehicle picker (repeatable)
      const payload = this.pickTokens.get(arg1 ?? '');
      if (!payload) {
        await this.telegram.answer(callbackId, 'This button expired — send /assign <doc number> again');
        return true;
      }
      await this.offerAssignVehicle(payload.requestId, chatId);
      await this.telegram.answer(callbackId, 'Pick a vehicle');
      return true;
    }
    if (action === 'pv') {
      await this.actPickVehicle(arg1 ?? '', chatId, callbackId);
      return true;
    }
    if (action === 'pd') {
      await this.actPickDriver(arg1 ?? '', chatId, callbackId, actor);
      return true;
    }
    return true;
  }

  // pending time-shifts on approval cards — [＋30 မိနစ်] arms, second tap confirms
  private approveShifts = new Map<string, { requestId: string; minutes: number; at: number }>();
  private static readonly SHIFT_TTL_MS = 10 * 60 * 1000;

  /** [＋30 မိနစ်]/[＋1 နာရီ] on the approval card — move the trip window forward
   *  BEFORE approving (the adjust-then-approve flow, no AMS detour). First tap
   *  arms (asks to confirm), second tap shifts and re-paints the card. */
  private async actApproveShift(arg1: string, data: string, chatId: string, callbackId: string): Promise<void> {
    const requestId = arg1 ?? '';
    // data = wfa:ashift:<requestId>:<minutes> — requestId itself has no colons (uuid)
    const minutes = Number(data.split(':')[3]);
    if (!requestId || !Number.isFinite(minutes)) {
      await this.telegram.answer(callbackId, 'Bad shift request');
      return;
    }
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.answer(callbackId, 'Not authorized');
      return;
    }
    // SAME gate as the web UI's PATCH /cars/requests/:id/admin-shift
    // (@RequirePermissions(cars.assign) — CarPanel's "Administration — plan
    // change" block is canAssign-only). The callback itself carries no
    // credentials, so a bound chat WITHOUT the permission (stale/shared cards,
    // a future wider card audience) must never be able to move a live trip
    // window — before this check any bound chat could shift any pending request.
    const perms = await this.permissions.forUser(user.id);
    if (!perms.includes('cars.assign')) {
      await this.telegram.answer(callbackId, '⛔ You need the car-assignment permission (cars.assign) to shift the time');
      return;
    }
    const doc = await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { docNumber: true, status: true } });
    if (!doc || doc.status !== 'PENDING_APPROVAL') {
      this.approveShifts.delete(`${chatId}:${requestId}`);
      await this.telegram.answer(callbackId, 'Not pending anymore');
      return;
    }
    const key = `${chatId}:${requestId}`;
    const armed = this.approveShifts.get(key);
    if (!armed || armed.minutes !== minutes || Date.now() - armed.at > TelegramCarActionsService.SHIFT_TTL_MS) {
      if (this.approveShifts.size > 200) {
        for (const [k, v] of this.approveShifts) {
          if (Date.now() - v.at > TelegramCarActionsService.SHIFT_TTL_MS) this.approveShifts.delete(k);
        }
      }
      this.approveShifts.set(key, { requestId, minutes, at: Date.now() });
      await this.telegram.answer(callbackId, `❓ ${doc.docNumber} ကို +${minutes} မိနစ် ရွှေ့မှာလား? — ထပ်နှိပ်ပါ`);
      return;
    }
    this.approveShifts.delete(key);
    const cr = await this.prisma.carRequest.findUnique({ where: { requestId }, select: { startDate: true, endDate: true } });
    if (!cr) {
      await this.telegram.answer(callbackId, 'Car request not found');
      return;
    }
    try {
      await this.cars.adminShiftTime(
        requestId,
        { startDate: new Date(new Date(cr.startDate).getTime() + minutes * 60000).toISOString(), endDate: new Date(new Date(cr.endDate).getTime() + minutes * 60000).toISOString(), comment: `Time shifted +${minutes} min via Telegram by ${user.username}` },
        { userId: user.id, username: user.username } as never,
      );
      // repaint the approval card with the NEW window (fresh read)
      const fresh = await this.prisma.requestDocument.findUnique({
        where: { id: requestId },
        include: { requester: { select: { fullName: true } }, carRequest: { select: { destination: true, startDate: true, endDate: true, pickupLocation: true, passengers: true, specialRequest: true } } },
      });
      if (fresh?.carRequest) {
        const c = fresh.carRequest;
        const when = `\n📅 ${yangonShort(new Date(c.startDate))} → ${yangonShort(new Date(c.endDate))} (✏️ +${minutes} min)`;
        const dest = `\n🗺 ${escapeHtml(c.destination)}${c.pickupLocation ? ` (Pickup: ${escapeHtml(c.pickupLocation)})` : ''}${c.passengers ? ` · 👥 ${c.passengers}` : ''}`;
        const special = c.specialRequest ? `\n⭐ Special: ${escapeHtml(c.specialRequest)}` : '';
        const why = fresh.description ? `\n📝 ${escapeHtml(fresh.description)}` : '';
        // the repaint carries EVERYTHING the first card showed — the ⭐ Special line
        // and the ⌛ warning were dropped the moment the time was shifted
        await this.telegram.editCallbackMessage(
          chatId,
          callbackId,
          `🆕 <b>New car request — ${escapeHtml(fresh.docNumber)}</b>\n${escapeHtml(fresh.title)}\n👤 ${escapeHtml(fresh.requester.fullName)}${when}${TelegramCarActionsService.pastWindowWarn(c.endDate)}${dest}${special}${why}`,
          {
            inline_keyboard: [[
              { text: '✅ Approve', callback_data: `wfa:approve:${requestId}` },
              { text: '❌ Reject', callback_data: `wfa:rej:${requestId}` },
            ], [
              { text: '＋30 မိနစ်', callback_data: `wfa:ashift:${requestId}:30` },
              { text: '＋1 နာရီ', callback_data: `wfa:ashift:${requestId}:60` },
            ], [
              { text: '👁 Open in AMS', callback_data: `wfa:noop:${requestId}` },
            ]],
          },
        );
      }
      await this.telegram.answer(callbackId, `အချိန် +${minutes} မိနစ် ရွှေ့ပြီးပါပြီ — requester ကို အသိပေးလိုက်ပါပြီ`);
    } catch (e) {
      await this.telegram.answer(callbackId, `Shift failed: ${(e as Error).message}`);
    }
  }

  /** [✅ Approve] — full AMS checks, then paint the outcome and offer vehicles. */
  private async actApprove(requestId: string, chatId: string, callbackId: string, actor: { userId: string; username: string }) {
    const request = await this.prisma.requestDocument.findUnique({ where: { id: requestId } });
    if (!request) {
      await this.telegram.answer(callbackId, 'Request not found');
      return;
    }
    const stamp = yangonClock(new Date());
    this.pendingRejects.delete(chatId); // approving supersedes any armed reject conversation in this chat
    try {
      await this.workflow.approve(requestId, 'Approved via Telegram', actor as never);
      // Paint the APPROVED card with the FRESH window read back from the DB —
      // Administration may have shifted the time after this card was rendered
      // (the flow: requester proposes 14:30, admin adjusts, THEN approves); the
      // stamp must show what was actually approved, not the card's stale times.
      const fresh = await this.prisma.requestDocument.findUnique({
        where: { id: requestId },
        select: { carRequest: { select: { startDate: true, endDate: true } } },
      });
      const finalWhen = fresh?.carRequest
        ? `\n📅 ${yangonShort(new Date(fresh.carRequest.startDate))} → ${yangonShort(new Date(fresh.carRequest.endDate))}`
        : '';
      // Staged buttons (requested UX): approve FIRST, then assign — the persistent
      // [🚗 Assign Car] button also recovers a lost/scrolled-away picker message.
      await this.telegram.editCallbackMessage(
        chatId,
        callbackId,
        `✅ Approved — ${escapeHtml(request.docNumber)} · ${stamp} · by ${escapeHtml(actor.username)}${finalWhen}`,
        {
          inline_keyboard: [
            [{ text: '🚗 Assign Car', callback_data: `wfa:av:${this.newToken({ requestId })}` }],
            [{ text: '👁 Open in AMS', callback_data: `wfa:noop:${requestId}` }],
          ],
        },
      );
      await this.telegram.answer(callbackId, 'Approved — tap Assign Car next');
    } catch (e) {
      await this.telegram.editCallbackMessage(chatId, callbackId, `⚠️ ${escapeHtml((e as Error).message || 'Failed')}`);
      await this.telegram.answer(callbackId, 'Could not approve — see message');
    }
  }

  /** [❌ Reject] — arm the conversation; the reason arrives as the very next text message. */
  private async actBeginReject(requestId: string, chatId: string, callbackId: string) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { docNumber: true, status: true },
    });
    if (!request) {
      await this.telegram.answer(callbackId, 'Request not found');
      return;
    }
    if (request.status !== 'PENDING_APPROVAL') {
      await this.telegram.answer(callbackId, `Already ${request.status.toLowerCase()} — nothing to reject`);
      return;
    }
    if (this.pendingRejects.size > 200) {
      for (const [k, v] of this.pendingRejects) {
        if (Date.now() - v.at > TelegramCarActionsService.REJECT_TTL_MS) this.pendingRejects.delete(k);
      }
    }
    this.pendingRejects.set(chatId, {
      requestId,
      docNumber: request.docNumber,
      messageId: this.telegram.peekCallbackMessage(chatId, callbackId),
      at: Date.now(),
    });
    await this.telegram.sendRaw(
      chatId,
      `❌ Rejecting <b>${escapeHtml(request.docNumber)}</b> — please type the reason for the requester (or /cancel to abort).`,
    );
    await this.telegram.answer(callbackId, 'Type the rejection reason');
  }

  /** The text that follows an armed [❌ Reject]: the reason (or /cancel). */
  private async handleRejectText(text: string, chatId: string) {
    const pending = this.pendingRejects.get(chatId);
    if (!pending) return;
    if (Date.now() - pending.at > TelegramCarActionsService.REJECT_TTL_MS) {
      this.pendingRejects.delete(chatId);
      await this.telegram.sendRaw(chatId, `⌛ The rejection window for ${escapeHtml(pending.docNumber)} expired — tap ❌ Reject on the request to start again.`).catch(() => undefined);
      return;
    }
    if (text.startsWith('/cancel')) {
      this.pendingRejects.delete(chatId);
      await this.telegram.sendRaw(chatId, `↩️ Rejection of ${escapeHtml(pending.docNumber)} cancelled — the request is still waiting for approval.`);
      return;
    }
    const user = await this.boundUser(chatId);
    if (!user) {
      this.pendingRejects.delete(chatId);
      await this.telegram.sendRaw(chatId, '❌ Your Telegram is not linked to an AMS account.');
      return;
    }
    const stamp = yangonClock(new Date());
    try {
      // same engine as the web UI: role/step checks, comment required, requester notification + audit
      await this.workflow.reject(pending.requestId, text, { userId: user.id, username: user.username } as never);
      this.pendingRejects.delete(chatId);
      const outcome = `❌ Rejected — ${escapeHtml(pending.docNumber)}\n📝 ${escapeHtml(text)}\n· by ${escapeHtml(user.username)} · ${stamp}`;
      if (pending.messageId) {
        await this.telegram.editMessage(chatId, pending.messageId, outcome).catch(() => undefined);
      } else {
        await this.telegram.sendRaw(chatId, outcome);
      }
    } catch (e) {
      this.pendingRejects.delete(chatId);
      this.logger.warn(`telegram reject failed: ${(e as Error).message}`);
      await this.telegram
        .sendRaw(chatId, `⚠️ Reject failed: ${escapeHtml((e as Error).message || 'unknown error')}\nThe request is unchanged — tap ❌ Reject to try again.`)
        .catch(() => undefined);
    }
  }

  /** After approval (or /assign): inline list of available vehicles for this request's window. */
  private async offerAssignVehicle(requestId: string, chatId: string) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: {
        requester: { select: { fullName: true } },
        carRequest: { select: { destination: true, startDate: true, endDate: true, specialRequest: true, assignment: { select: { releasedAt: true } } } },
      },
    });
    if (!request?.carRequest) return;
    if (request.carRequest.assignment?.releasedAt === null) {
      await this.telegram.sendRaw(chatId, `ℹ️ ${escapeHtml(request.docNumber)} already has an active assignment. Use the web UI to change it.`);
      return;
    }
    const cr = request.carRequest;
    const busy = await this.prisma.carRequest.findMany({
      // base document status — CarRequest.status is only a mirror
      where: { requestId: { not: requestId }, request: { status: 'IN_PROGRESS' }, startDate: { lt: cr.endDate }, endDate: { gt: cr.startDate } },
      select: { vehicleId: true },
    });
    const busyIds = busy.map((b) => b.vehicleId).filter(Boolean) as string[];
    // Administration-blocked windows (service / inspection / repair) overlapping
    // the trip window exclude the car exactly like a live booking would.
    const blocked = await this.prisma.vehicleUnavailability.findMany({
      where: { status: 'ACTIVE', startsAt: { lt: cr.endDate }, endsAt: { gt: cr.startDate } },
      select: { vehicleId: true },
    });
    // A car whose ride never came back is physically out, and its window is in
    // the past so the overlap filter above cannot see it. Name it in the message
    // but never offer it as a button.
    const held = (await this.prisma.carAssignment.findMany({
      where: outOnRoadWhere,
      select: { vehicle: { select: { id: true, vehicleNo: true } } },
    })).map((h) => h.vehicle);
    const exclude = [...new Set([...busyIds, ...blocked.map((b) => b.vehicleId), ...held.map((v) => v.id)])];
    const heldNote = held.length
      ? `\n\n🏁 <b>Still out — return overdue, close that trip first:</b>\n${held.map((v) => `• ${escapeHtml(v.vehicleNo)}`).join('\n')}`
      : '';
    const vehicles = await this.prisma.vehicle.findMany({
      // DB status IN_USE also covers cars committed to a FUTURE trip — those are
      // physically free now; the busyIds window-overlap filter is the real gate.
      // UNDER_MAINTENANCE / OUT_OF_SERVICE stay excluded.
      where: { status: { in: ['AVAILABLE', 'IN_USE'] }, ...(exclude.length ? { id: { notIn: exclude } } : {}) },
      take: 8,
      select: { id: true, vehicleNo: true, brandModel: true },
    });
    const when = `\n📅 ${yangonShort(new Date(cr.startDate))} → ${yangonShort(new Date(cr.endDate))}`;
    // ⌛ assigning a trip whose window already ended (same warning the web panel
    // shows before its Assign button) — keep it visible at the decision point
    const pastWarn = new Date(cr.endDate).getTime() < Date.now()
      ? '\n⌛ <b>Window already passed</b> — you are assigning a trip that has already ended.'
      : '';
    const special = cr.specialRequest ? `\n⭐ Special: ${escapeHtml(cr.specialRequest)}` : '';
    const dest = cr.destination ? `\n🗺 ${escapeHtml(cr.destination)}` : '';
    const who = `\n👤 ${escapeHtml(request.requester.fullName)}`;
    if (vehicles.length === 0) {
      await this.telegram.sendRaw(
        chatId,
        `🚗 <b>Assign a vehicle — ${escapeHtml(request.docNumber)}</b>${who}${dest}${when}${pastWarn}${special}${heldNote}\n\n⚠️ No AVAILABLE vehicles for this window right now — free one up or retry later with <b>/assign ${escapeHtml(request.docNumber)}</b>`,
      );
      return;
    }
    await this.telegram.sendRaw(
      chatId,
      `🚗 <b>Assign a vehicle — ${escapeHtml(request.docNumber)}</b>${who}${dest}${when}${pastWarn}${special}${heldNote}`,
      {
        reply_markup: {
          inline_keyboard: vehicles.map((v) => [{ text: `${v.vehicleNo} — ${v.brandModel}`, callback_data: `wfa:pv:${this.newToken({ requestId: request.id, vehicleId: v.id })}` }]),
        },
      },
    );
  }

  /** Vehicle chosen (token → ids) → offer drivers. */
  private async actPickVehicle(token: string, chatId: string, callbackId: string) {
    const payload = this.pickTokens.get(token);
    if (!payload) {
      await this.telegram.answer(callbackId, 'This button expired — send /assign <doc number> again');
      return;
    }
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: payload.requestId },
      select: { docNumber: true, status: true },
    });
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: payload.vehicleId }, select: { vehicleNo: true, brandModel: true } });
    if (!request || !vehicle) {
      await this.telegram.answer(callbackId, 'Request or vehicle not found');
      return;
    }
    if (request.status !== 'APPROVED') {
      await this.telegram.answer(callbackId, `Request is ${request.status} — not assignable`);
      return;
    }
    await this.telegram.editCallbackMessage(chatId, callbackId, `🚗 ${escapeHtml(request.docNumber)} · ${escapeHtml(vehicle.vehicleNo)} (${escapeHtml(vehicle.brandModel)}) — pick a driver:`);
    // AVAILABLE and not on planned absence during this trip's window
    const cr = await this.prisma.requestDocument.findUnique({
      where: { id: payload.requestId },
      select: { carRequest: { select: { startDate: true, endDate: true } } },
    });
    const busyDriverIds = cr?.carRequest
      ? [
          // planned absence during the trip window
          ...(await this.prisma.driverAbsence.findMany({
            where: { status: 'ACTIVE', startsAt: { lt: cr.carRequest.endDate }, endsAt: { gt: cr.carRequest.startDate } },
            select: { driverId: true },
          })).map((x) => x.driverId),
          // already driving an overlapping IN_PROGRESS trip (not yet Back at Office)
          ...(await this.prisma.carRequest.findMany({
            where: {
              request: { status: 'IN_PROGRESS' }, // base document status — mirror-safe
              driverId: { not: null },
              requestId: { not: payload.requestId },
              startDate: { lt: cr.carRequest.endDate },
              endDate: { gt: cr.carRequest.startDate },
              assignment: { releasedAt: null, driverBackAtOfficeAt: null },
            },
            select: { driverId: true },
          })).map((x) => x.driverId),
          // still out on a ride nobody closed — its window is in the past, so the
          // overlap query above cannot see it
          ...(await this.prisma.carAssignment.findMany({
            where: { ...outOnRoadWhere, requestId: { not: payload.requestId } },
            select: { driverId: true },
          })).map((x) => x.driverId),
        ].filter(Boolean)
      : [];
    const drivers = await this.prisma.driver.findMany({
      // same future-booking rule as vehicles: ON_TRIP includes drivers booked for a
      // LATER window; busyDriverIds excludes only genuine window overlaps. ON_LEAVE / INACTIVE stay excluded.
      where: { status: { in: ['AVAILABLE', 'ON_TRIP'] }, ...(busyDriverIds.length ? { id: { notIn: busyDriverIds as string[] } } : {}) },
      take: 8,
      select: { id: true, name: true },
    });
    await this.telegram.sendRaw(chatId, `👤 <b>Pick a driver — ${escapeHtml(request.docNumber)}</b>`, {
      reply_markup: {
        inline_keyboard: [
          ...drivers.map((d) => [{ text: d.name, callback_data: `wfa:pd:${this.newToken({ requestId: payload.requestId, vehicleId: payload.vehicleId, driverId: d.id })}` }]),
          [{ text: 'No driver (car only)', callback_data: `wfa:pd:${this.newToken({ requestId: payload.requestId, vehicleId: payload.vehicleId, driverId: '-' })}` }],
        ],
      },
    });
    await this.telegram.answer(callbackId, 'Now pick a driver');
  }

  /** Driver chosen (token → ids) → run the real assign() (overlap checks + driver message) and paint the result. */
  private async actPickDriver(
    token: string,
    chatId: string,
    callbackId: string,
    actor: { userId: string; username: string },
  ) {
    const payload = this.pickTokens.get(token);
    if (!payload?.vehicleId) {
      await this.telegram.answer(callbackId, 'This button expired — send /assign <doc number> again');
      return;
    }
    const request = await this.prisma.requestDocument.findUnique({ where: { id: payload.requestId }, select: { docNumber: true } });
    if (!request) {
      await this.telegram.answer(callbackId, 'Request not found');
      return;
    }
    const driverId = payload.driverId ?? '-';
    const driverName = driverId === '-' ? '' : ((await this.prisma.driver.findUnique({ where: { id: driverId }, select: { name: true } }))?.name ?? '');
    const stamp = yangonClock(new Date());
    try {
      await this.cars.assign(payload.requestId, { vehicleId: payload.vehicleId, driverId: driverId === '-' ? undefined : driverId }, actor as never);
      this.pickTokens.delete(token); // one-shot — a second tap must not double-assign

      const who = driverName ? `\n👤 ${escapeHtml(driverName)}` : '';
      await this.telegram.editCallbackMessage(chatId, callbackId, `✅ Assigned — ${escapeHtml(request.docNumber)}${who}\n· by ${escapeHtml(actor.username)} · ${stamp}`);
      await this.telegram.answer(callbackId, 'Assigned — driver notified');
    } catch (e) {
      await this.telegram.editCallbackMessage(chatId, callbackId, `⚠️ ${escapeHtml((e as Error).message || 'Assign failed')}`);
      await this.telegram.answer(callbackId, 'Assign failed — see message');
    }
  }

  // ============================================================ /car — conversational request form

  /** TTL for an open /car conversation (plan: 15 min). */
  private static readonly CAR_TTL_MS = 15 * 60 * 1000;
  /** One /car form draft — every field optional until Submit validates. */
  /**
   * Pending /car form drafts per chat. The card lists every field at once;
   * the user answers with `Field: value` lines in any order (all at once or
   * gradually), the card re-renders after each reply, Submit validates.
   */
  private pendingCarRequests = new Map<string, { draft: Record<string, string | number | undefined>; at: number }>();

  /** Live /car draft for a chat — undefined when missing OR older than the
   *  15-min TTL (an expired draft is dropped here, so button taps cannot revive it). */
  private liveCarDraft(chatId: string): { draft: Record<string, string | number | undefined>; at: number } | undefined {
    const entry = this.pendingCarRequests.get(chatId);
    if (!entry) return undefined;
    if (Date.now() - entry.at > TelegramCarActionsService.CAR_TTL_MS) {
      this.pendingCarRequests.delete(chatId);
      this.carCardMessages.delete(chatId);
      return undefined;
    }
    return entry;
  }

  /** Bare one-word slot answers — "full day", "am", "custom" … (no label needed). */
  private static readonly BARE_SLOTS: Record<string, string> = {
    full: 'FULL_DAY',
    fullday: 'FULL_DAY',
    am: 'HALF_DAY_AM',
    halfam: 'HALF_DAY_AM',
    morning: 'HALF_DAY_AM',
    pm: 'HALF_DAY_PM',
    halfpm: 'HALF_DAY_PM',
    afternoon: 'HALF_DAY_PM',
    evening: 'HALF_DAY_PM',
    custom: 'CUSTOM_HOURS',
    customhours: 'CUSTOM_HOURS',
  };

  /** "Heading back to Head Office" intents — a rider at an offsite destination
   *  wants the return trip with minimum typing. Bare words, both languages. */
  private static readonly RETURN_INTENTS = new Set([
    'ပြန်မယ်', 'ပြန်ချင်တယ်', 'ရုံးပြန်', 'ရုံးချုပ်ပြန်', 'ပြန်ရံ',
    'back', 'backoffice', 'return', 'returntrip', 'goback',
  ]);

  /** Field aliases — Burmese-first + English, matched case-insensitively. */
  private static readonly CAR_FIELDS: { key: string; aliases: string[] }[] = [
    { key: 'destination', aliases: ['destination', 'dest', 'သွားမယ့်နေရာ', 'သွားရန်နေရာ'] },
    { key: 'start', aliases: ['start', 'start time', 'ထွက်မယ့်အချိန်', 'ထွက်ချိန်'] },
    { key: 'slot', aliases: ['slot', 'time slot', 'အချိန်အပိုင်းအခြား'] },
    { key: 'end', aliases: ['end', 'end time', 'ပြန်ရောက်မည့်အချိန်', 'ပြန်ချိန်'] },
    { key: 'passengers', aliases: ['passengers', 'pax', 'လိုက်ပါသူ', 'လိုက်သူ'] },
    { key: 'pickup', aliases: ['pickup', 'pickup location', 'တက်မည့်နေရာ', 'တက်ရမည့်နေရာ'] },
    { key: 'purpose', aliases: ['purpose', 'ရည်ရွယ်ချက်'] },
    { key: 'notes', aliases: ['notes', 'description', 'မှတ်ချက်'] },
  ];

  /** True for a line that is an answer, not a place name: "Pickup: KBZ 7 Mile"
   *  (any field alias + colon) or a return intent like "ပြန်မယ်" / "back". */
  private static isFieldAnswerLineStatic(line: string): boolean {
    const s = TelegramCarActionsService.toAsciiDigits(line.replace(/：/g, ':').replace(/\u00A0/g, ' ')).trim();
    if (TelegramCarActionsService.RETURN_INTENTS.has(s.toLowerCase().replace(/\s+/g, ''))) return true;
    const ci = s.indexOf(':');
    if (ci < 1) return false;
    const key = s.slice(0, ci).trim().toLowerCase();
    return TelegramCarActionsService.CAR_FIELDS.some((f) => f.aliases.includes(key));
  }

  /** /car — open (or re-show) the request form card. `/car <destination>` prefills the destination;
   *  following lines (e.g. `Pickup: KBZ 7 Mile`) are applied as field answers. */
  async handleCarCommand(text: string, chatId: string): Promise<void> {
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.sendRaw(chatId, '❌ Your Telegram is not linked to an AMS account.');
      return;
    }
    // fresh draft (re-issuing /car resets the form — deliberate and predictable).
    // `/car မန္တလေး` states the destination already → straight to the FULL form;
    // bare /car → the two-button CHOOSER first (return vs new), then the form.
    // lines after the first are field answers (e.g. "Pickup: KBZ 7 Mile") and
    // go through the normal text handler, so each one lands in its own field
    const rawLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let rest = (rawLines[0] ?? '').replace(/^\/car(@\S+)?/i, '').trim(); // also strip @BotName in groups
    let extraLines = rawLines.slice(1).join('\n').trim();
    // bare /car on its own line: the next line is the destination only when it
    // is a plain place — a "Field: value" or "back" answer stays an answer
    if (!rest && extraLines) {
      const ex = extraLines.split('\n');
      if (!TelegramCarActionsService.isFieldAnswerLineStatic(ex[0])) {
        rest = ex[0].trim();
        extraLines = ex.slice(1).join('\n').trim();
      }
    }
    const draft: Record<string, string | number | undefined> = {};
    if (rest || extraLines) {
      if (rest) draft.destination = rest;
      Object.assign(draft, TelegramCarActionsService.newDraftDefaultsStatic(Date.now()));
    } else draft.choose = 1; // chooser stage — see renderChooserCard/carKeyboard
    const hadConversation = this.pendingCarRequests.has(chatId);
    this.pendingCarRequests.set(chatId, { draft, at: Date.now() });
    this.sweepCarDrafts();
    // a brand-new /car (no conversation open) must post FRESH at the bottom —
    // editing the tracked card of an earlier finished/abandoned conversation
    // would repaint a message far up the chat (often "message is not modified",
    // i.e. NO visible change anywhere) and look like the bot ignoring the request
    if (!hadConversation) this.carCardMessages.delete(chatId);
    if (extraLines && !draft.choose) {
      // the extra lines apply their fields and render the card once
      await this.handleCarText(extraLines, chatId);
      return;
    }
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Track the live form card per chat so every answer EDITS that one card
   *  instead of piling a new card per keystroke (the #1 UX complaint). */
  private carCardMessages = new Map<string, number>();

  /** Text arriving while a /car conversation is open — field answers or /cancel. */
  async handleCarText(text: string, chatId: string): Promise<void> {
    const entry = this.pendingCarRequests.get(chatId);
    if (!entry) return;
    if (Date.now() - entry.at > TelegramCarActionsService.CAR_TTL_MS) {
      this.pendingCarRequests.delete(chatId);
      await this.sendRawCard(chatId, '⌛ ကားတောင်းခံမှု form က အချိန်ကုန်သွားပါပြီ — /car ကို ပြန်ရိုက်ပါ။ (The form expired — send /car again.)', {
        keyboard: 'none',
      });
      this.carCardMessages.delete(chatId); // conversation over — next /car posts a FRESH card
      return;
    }
    if (text === '/cancel') {
      this.pendingCarRequests.delete(chatId);
      // repaint the live card as the notice with no buttons, so the old form
      // keyboard cannot be tapped into a second "cancelled" round
      await this.sendRawCard(chatId, '↩️ ကားတောင်းခံမှု ပယ်ဖျက်လိုက်ပါပြီ။ (Request cancelled — nothing was submitted.)', {
        keyboard: 'none',
      });
      this.carCardMessages.delete(chatId); // conversation over — next /car posts a FRESH card
      return;
    }
    // re-issuing /car while the form is open re-opens a FRESH form (same as the
    // first /car) — handleUpdate routes bare '/car' here instead of the command
    // handler, so without this the command text became the destination.
    if (/^\/car(@\w+)?(\s|$)/i.test(text)) {
      await this.handleCarCommand(text, chatId);
      return;
    }

    entry.at = Date.now(); // touch — an active conversation never TTLs mid-typing
    // any typed answer settles the chooser — they are filling the FULL form
    delete (entry.draft as Record<string, unknown>).choose;
    // keyboards vary: fullwidth colons, non-breaking spaces, Myanmar digits —
    // normalise BEFORE parsing so none of them silently break a field answer
    const normalized = TelegramCarActionsService.toAsciiDigits(text.replace(/：/g, ':').replace(/\u00A0/g, ' '));
    const unknownKeys: string[] = [];
    const fieldWarnings: string[] = [];
    for (const rawLine of normalized.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      // "ပြန်မယ်" / "back" — the rider at an offsite destination wants the return
      // trip NOW: fill Destination = Head Office + smart pickup, one bare word
      if (TelegramCarActionsService.RETURN_INTENTS.has(line.toLowerCase().replace(/[\s!。，,\.]/g, ''))) {
        await this.prefillReturnTrip(entry.draft, chatId);
        await this.sendRawCard(chatId, this.renderCarCard(chatId));
        return;
      }
      const sep = line.indexOf(':');
      if (sep < 0) {
        // bare answer (no colon) — plain typing just works:
        // slot keyword → date/time (fills Start, then End) → Destination;
        // anything else is flagged so the hint can teach the labelled form
        const bareSlot = TelegramCarActionsService.BARE_SLOTS[line.toLowerCase().replace(/[\s_-]/g, '')];
        if (bareSlot) {
          entry.draft.slot = bareSlot;
          continue;
        }
        // "1:30 PM / 3 / Fortune Office" — time (+passengers +pickup) in one line;
        // keeps the already-prefilled TODAY date — the express return-trip flow
        const tShort = TelegramCarActionsService.parseTimeShorthandStatic(line);
        if (tShort) {
          const datePart = String(entry.draft.start ?? '').split(' ')[0] || TelegramCarActionsService.todayYangonStatic();
          entry.draft.start = `${datePart} ${tShort.time}`;
          TelegramCarActionsService.ensureEndAfterStart(entry.draft);
          if (tShort.pax != null) entry.draft.passengers = tShort.pax;
          if (tShort.pickup) this.applyReturnPickup(entry.draft, tShort.pickup);
          continue;
        }
        if (TelegramCarActionsService.parseCarDateStatic(line)) {
          this.applyBareDate(entry.draft, line);
          continue;
        }
        if (!entry.draft.destination) {
          this.setCarField(entry.draft, 'destination', line);
          continue;
        }
        // return trip: the only thing left to answer is WHERE the car fetches
        // the rider — a plain word/phrase becomes the pickup, never "unknown"
        if (entry.draft.returnTrip === 1) {
          this.applyReturnPickup(entry.draft, line);
          continue;
        }
        // new form: a second bare answer (no label) becomes Pickup automatically
        if (!entry.draft.pickup) {
          this.setCarField(entry.draft, 'pickup', line);
          continue;
        }
        unknownKeys.push(line.slice(0, 40));
        continue;
      }
      if (sep === 0) {
        unknownKeys.push(line.slice(0, 40));
        continue;
      }
      const key = line.slice(0, sep).trim().toLowerCase();
      const value = line.slice(sep + 1).trim();
      const field = TelegramCarActionsService.CAR_FIELDS.find((f) => f.aliases.includes(key));
      if (!field) {
        // the "colon" may be the TIME separator of a bare date — "5/10 09:00"
        // has no field label at all. Before flagging it unknown, try the bare
        // date / slot readings so plain typing still lands in the right field.
        const bareSlot2 = TelegramCarActionsService.BARE_SLOTS[line.toLowerCase().replace(/[\s_-]/g, '')];
        if (bareSlot2) {
          entry.draft.slot = bareSlot2;
          continue;
        }
        if (TelegramCarActionsService.parseCarDateStatic(line)) {
          this.applyBareDate(entry.draft, line);
          continue;
        }
        // "1:30 PM / 3 / Fortune Office" — the colon is the TIME separator;
        // one line = time (+pax +pickup)
        const tShort2 = TelegramCarActionsService.parseTimeShorthandStatic(line);
        if (tShort2) {
          const datePart = String(entry.draft.start ?? '').split(' ')[0] || TelegramCarActionsService.todayYangonStatic();
          entry.draft.start = `${datePart} ${tShort2.time}`;
          TelegramCarActionsService.ensureEndAfterStart(entry.draft);
          if (tShort2.pax != null) entry.draft.passengers = tShort2.pax;
          if (tShort2.pickup) this.applyReturnPickup(entry.draft, tShort2.pickup);
          continue;
        }
        unknownKeys.push(key);
        continue;
      }
      const warning = this.setCarField(entry.draft, field.key, value);
      if (warning) fieldWarnings.push(warning);
    }

    if (unknownKeys.length > 0) {
      await this.telegram.sendRaw(
        chatId,
        `❓ မသိပါသော အကွက်များ — ${escapeHtml(unknownKeys.join(', '))}\n` +
          'အကွက်အမည် ရှေ့တွင် ထည့်ရေးပါ — ဥပမာ <b>သွားမယ့်နေရာ:</b> မန္တလေး\n' +
          'ရိုးရိုးရေးလည်းရ — "မန္တလေး" (နေရာ) / "5/10 09:00" (အချိန်)\n' +
          escapeHtml(TelegramCarActionsService.CAR_FIELDS.map((f) => f.aliases[0]).join(', ')),
      );
    }
    await this.sendRawCard(chatId, (fieldWarnings.length > 0 ? `${fieldWarnings.join('\n')}\n\n` : '') + this.renderCarCard(chatId));
  }

  /**
   * A typed bare date ("5/10 09:00") — one rule, shared by both parse branches.
   * The full form fills Start, then End once Custom hours are on (a second date
   * must not silently change a Full-day request); a RETURN draft has ONE time
   * field — the fetch time — so there it is always Start. It used to land in End,
   * and Submit then died on "endDate must be after startDate".
   */
  private applyBareDate(draft: Record<string, string | number | undefined>, line: string): void {
    const field = draft.returnTrip === 1 || !(draft.slot === 'CUSTOM_HOURS' && draft.start) ? 'start' : 'end';
    this.setCarField(draft, field, line);
    if (field === 'start') TelegramCarActionsService.ensureEndAfterStart(draft);
  }

  /** Returns an optional warning line — silently ignored values were a UX trap. */
  private setCarField(draft: Record<string, unknown>, key: string, value: string): string | undefined {
    const v = value.trim();
    const empty = v === '' || v === '-' || v === '/skip';
    switch (key) {
      case 'destination':
      case 'pickup':
      case 'purpose':
      case 'notes':
        if (empty) delete draft[key];
        else draft[key] = v;
        break;
      case 'start':
      case 'end': {
        if (empty) {
          delete draft[key];
          break;
        }
        const parsed = TelegramCarActionsService.parseCarDateStatic(v);
        if (parsed) {
          draft[key] = v; // keep the human-readable value; ISO derived at submit
        } else if (/^\d{1,2}[/.]\d{1,2}([/.]\d{2,4})?$/.test(v.replace(/\s+.*$/, ''))) {
          draft[key] = v; // d/m[/y] shape — parseCarDateStatic's day-first fallback reads it
        } else {
          // "3:30 PM" (12h/24h, optional "/ pax") — rewrites only the TIME, keeps
          // the day already on the field (return trips prefill TODAY)
          const tShort = TelegramCarActionsService.parseTimeShorthandStatic(v);
          if (tShort) {
            const datePart = String(draft[key] ?? '').split(' ')[0] || TelegramCarActionsService.todayYangonStatic();
            draft[key] = `${datePart} ${tShort.time}`;
            TelegramCarActionsService.ensureEndAfterStart(draft);
            if (tShort.pax != null) draft.passengers = tShort.pax;
            if (tShort.pickup) this.applyReturnPickup(draft as Record<string, unknown>, tShort.pickup);
            break;
          }
          return `⚠️ ${key === 'start' ? 'ထွက်မယ့်အချိန်' : 'ပြန်ရောက်မည့်အချိန်'} နားမလည်ပါ — ရက်စွဲပုံစံ ဥပမာ <b>2026-10-05 08:30</b> (ဒါမှမဟုတ် 5/10 08:30)`;
        }
        break;
      }
      case 'slot':
        if (empty) delete draft.slot;
        else {
          const s = v.toLowerCase().replace(/[\s_-]/g, '');
          if (s.startsWith('full')) draft.slot = 'FULL_DAY';
          else if (s.startsWith('halfam') || s.startsWith('am')) draft.slot = 'HALF_DAY_AM';
          else if (s.startsWith('halfpm') || s.startsWith('pm')) draft.slot = 'HALF_DAY_PM';
          else if (s.startsWith('custom')) draft.slot = 'CUSTOM_HOURS';
          // unmatched → left unchanged; the card still shows the previous value
        }
        break;
      case 'passengers': {
        if (empty) {
          delete draft.passengers;
          break;
        }
        const n = Number.parseInt(v, 10);
        if (Number.isFinite(n) && n >= 1 && n <= 60) draft.passengers = n;
        else return '⚠️ လိုက်ပါသူ အရေအတွက် မမှန်ပါ — 1 မှ 60 အတွင်း ဂဏန်းဖြင့် ရေးပါ';
        break;
      }
    }
    return undefined;
  }

  /** "Heading back to Head Office": one tap on the card (or a bare "ပြန်မယ်")
   *  fills Destination = Head Office and prefills Pickup from where the user's
   *  last/current trip actually went (elsewhere → that place; unknown → blank).
   *  Used by wfa:carback and the bare-intent reading in handleCarText. */
  private async prefillReturnTrip(draft: Record<string, string | number | undefined>, chatId: string): Promise<void> {
    draft.destination = 'Head Office';
    draft.returnTrip = 1; // the rider is AT the pickup point — Start means "car comes to fetch me"
    delete draft.pickup; // stale value from a previous draft must not survive
    delete draft.notes;
    // a return trip is almost always SAME-DAY: prefill Start = now (Yangon wall
    // clock, rounded up to the next half hour) so the day question disappears —
    // the quick-time buttons or typing remain there to change it.
    // TZ-safe: pre-shift +6.5h then read via UTC getters — the container runs
    // Asia/Yangon, so LOCAL getters would double-count the offset (seen live:
    // a 10:38 tap showed 17:30).
    const now = new Date(Date.now() + 6.5 * 3600 * 1000); // Yangon = UTC+06:30, no DST
    now.setUTCMinutes(Math.ceil(now.getUTCMinutes() / 30) * 30, 0, 0); // setUTCMinutes(60) rolls into the next hour
    draft.start = TelegramCarActionsService.shortYangonStatic(now);
    // return ETA: fetch happens today; admins plan the car's freedom around the
    // return — default 2h later (same day), editable like any End answer
    draft.slot = 'CUSTOM_HOURS';
    draft.end = TelegramCarActionsService.shortYangonStatic(new Date(now.getTime() + 2 * 3600 * 1000)); // now is already pre-shifted
    draft.showExtra = 1; // the pickup point is the one thing only the rider knows — keep it visible
    let lastDest: string | null = null;
    try {
      const user = await this.boundUser(chatId);
      if (user) {
        const mine = await this.prisma.requestDocument.findFirst({
          where: { requesterId: user.id, docType: 'CAR_REQUEST', status: { in: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] as never } },
          orderBy: { createdAt: 'desc' },
          select: { carRequest: { select: { destination: true } } },
        });
        lastDest = mine?.carRequest?.destination ?? null;
      }
    } catch {
      /* best-effort — the request must never fail because of the prefill */
    }
    if (lastDest && lastDest.trim() && lastDest.trim().toLowerCase() !== 'head office') {
      draft.pickup = lastDest.trim();
      draft.notes = `Return trip — pickup from ${lastDest.trim()}`;
    } else {
      draft.notes = 'Return trip to Head Office';
    }
    // smart ETA: reuse the rider's OWN typical round-trip duration to this place
    // (median of past completed trips from the same pickup), else the flat +2h
    const etaH = await this.typicalRoundTripHours(chatId, draft.pickup);
    draft.slot = 'CUSTOM_HOURS';
    draft.end = TelegramCarActionsService.shortYangonStatic(new Date(now.getTime() + etaH * 3600 * 1000));
  }

  /** Median round-trip duration (hours) of the user's past car trips that went to
   *  `pickup` (their usual away-place), 0.25–24h window to reject outliers;
   *  null when there is no history yet → caller falls back to the flat +2h. */
  private async typicalRoundTripHours(chatId: string, pickup: unknown): Promise<number> {
    try {
      const user = await this.boundUser(chatId);
      const place = typeof pickup === 'string' ? pickup.trim().toLowerCase() : '';
      if (!user || !place) return 2;
      const trips = await this.prisma.requestDocument.findMany({
        where: {
          requesterId: user.id,
          docType: 'CAR_REQUEST',
          status: { in: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] as never },
          carRequest: { pickupLocation: { not: null } },
        },
        orderBy: { createdAt: 'desc' },
        take: 30,
        select: { carRequest: { select: { pickupLocation: true, startDate: true, endDate: true } } },
      });
      const hours = trips
        .filter((t) => (t.carRequest?.pickupLocation ?? '').trim().toLowerCase() === place)
        .map((t) => (new Date(t.carRequest!.endDate).getTime() - new Date(t.carRequest!.startDate).getTime()) / 3600000)
        .filter((h) => h >= 0.25 && h <= 24)
        .sort((a, b) => a - b);
      if (hours.length === 0) return 2; // no history — flat +2h
      const mid = Math.floor(hours.length / 2);
      const median = hours.length % 2 ? hours[mid] : (hours[mid - 1] + hours[mid]) / 2;
      return Math.min(12, Math.max(0.5, Math.round(median * 2) / 2)); // 0.5h steps, capped 12h
    } catch {
      return 2; // estimate must never break the prefill
    }
  }

  /** Keep End (ETA) ahead of Start. Any Start rewrite (shorthand, quick-time,
   *  typed date) can leave the prefilled ETA in the past — e.g. fetch moved from
   *  11:30 to 15:30 while ETA stayed 13:30 → "endDate must be after startDate"
   *  on submit. A violated ETA silently moves to Start +2h. */
  private static ensureEndAfterStart(draft: Record<string, unknown>): void {
    if (draft.slot !== 'CUSTOM_HOURS') return;
    const startIso = TelegramCarActionsService.parseCarDateStatic(String(draft.start ?? ''));
    if (!startIso) return;
    const endIso = draft.end != null ? TelegramCarActionsService.parseCarDateStatic(String(draft.end)) : null;
    if (endIso && new Date(endIso).getTime() <= new Date(startIso).getTime()) {
      // Start+2h as a Yangon wall-clock string (shortYangonStatic expects a
      // PRE-SHIFTED timestamp, so pre-shift here too)
      draft.end = TelegramCarActionsService.shortYangonStatic(new Date(new Date(startIso).getTime() + 2 * 3600 * 1000 + 6.5 * 3600 * 1000));
    }
  }

  /** Set the fetch-place on a return draft and keep the admin note in step. */
  private applyReturnPickup(draft: Record<string, unknown>, pickup: string): void {
    draft.pickup = pickup.trim();
    if (draft.returnTrip === 1) draft.notes = `Return trip — pickup from ${String(draft.pickup)}`;
  }

  /** [🆕 အသစ်တောင်းခံမယ်] (chooser / return mini-card) — open the FULL /car form
   *  with a fresh draft (NOT via handleCarCommand — that would re-show the chooser). */
  private async actCarNew(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, 'Expired — send /car again');
      return;
    }
    entry.at = Date.now();
    entry.draft = { ...TelegramCarActionsService.newDraftDefaultsStatic(Date.now()) }; // simple form: default Start + 1 passenger so Submit works with one tap
    await this.telegram.answer(callbackId, 'ပုံမှန် ကားတောင်းခံမှု ဖောင် ဖွင့်လိုက်ပါပြီ');
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** [↩️ ရုံးချုပ်ပြန်] on the card — instant return-trip draft. */
  private async actCarBack(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, 'Expired — send /car again');
      return;
    }
    entry.at = Date.now();
    await this.prefillReturnTrip(entry.draft, chatId);
    await this.telegram.answer(callbackId, 'ပြန်တောင်းခံမှု အသင့် — ဥပမာ "1:30 PM / 3 / Fortune Office" ရေးပါ');
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Slot chosen via the card's inline buttons. */
  private async actCarSlot(slot: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, 'Expired — send /car again');
      return;
    }
    entry.at = Date.now();
    entry.draft.slot = slot;
    await this.telegram.answer(callbackId, 'Slot updated');
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Day button — sets the date on Start and keeps the chosen time. */
  private async actCarDay(ymd: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, 'Expired — send /car again');
      return;
    }
    const day = TelegramCarActionsService.weekDaysStatic(Date.now()).find((d) => d.ymd === ymd);
    if (!day) {
      await this.telegram.answer(callbackId, 'ဒီရက်ကို ရွေးလို့မရပါ — ဒီနေ့မှ ရက်သတ္တပတ်အတွင်း ရွေးပါ');
      return;
    }
    entry.at = Date.now();
    const cur = typeof entry.draft.start === 'string' ? TelegramCarActionsService.parseCarDateStatic(entry.draft.start) : null;
    const time = cur ? TelegramCarActionsService.yangonTimeLabelStatic(cur) : '09:00';
    entry.draft.start = `${day.ymd} ${time}`;
    TelegramCarActionsService.ensureEndAfterStart(entry.draft);
    const warn = TelegramCarActionsService.startTimeWarningStatic(TelegramCarActionsService.parseCarDateStatic(entry.draft.start), Date.now());
    await this.telegram.answer(callbackId, warn ?? `ရက်: ${day.text}`);
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Passenger button — one tap for 1–4 (more via typed "Passengers: 6"). */
  private async actCarPax(raw: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, 'Expired — send /car again');
      return;
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1 || n > 60) {
      await this.telegram.answer(callbackId, 'လိုက်ပါသူ အရေအတွက် မမှန်ပါ');
      return;
    }
    entry.at = Date.now();
    entry.draft.passengers = n;
    await this.telegram.answer(callbackId, `လိုက်ပါသူ: ${n}`);
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Quick-pick time tapped on the card — fills Start (Yangon today/tomorrow). */
  private async actCarQuickTime(raw: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, 'Expired — send /car again');
      return;
    }
    entry.at = Date.now();
    // payload `today:15:00` / `tomorrow:09:00` → "29/9 15:00"-style short date in the draft
    // TZ-safe like the return prefill: shift +6.5h, read via UTC getters
    const [when, hhmm] = raw.split('|');
    const d = new Date(Date.now() + 6.5 * 3600 * 1000 + (when === 'tomorrow' ? 24 * 3600 * 1000 : 0));
    const hh = Math.min(23, Math.max(0, Number(hhmm?.slice(0, 2)) || 0));
    const mm = Math.min(59, Math.max(0, Number(hhmm?.slice(3, 5)) || 0));
    const p2 = (n: number) => String(n).padStart(2, '0');
    // the form picks the day with Day buttons — a time tap keeps a day
    // the user already chose (only today / no date follows the today|tomorrow data)
    const curIso = TelegramCarActionsService.parseCarDateStatic(String(entry.draft.start ?? ''));
    const curDay = curIso ? TelegramCarActionsService.startDayShortStatic(entry.draft) : '';
    let label: string;
    if (/^\d{4}-\d{2}-\d{2}$/.test(when ?? '')) {
      // slot button for the chosen Day: the payload carries the date itself
      label = `${when} ${p2(hh)}:${p2(mm)}`;
    } else if (curIso && curDay && curDay !== TelegramCarActionsService.todayYangonStatic()) {
      const y = new Date(new Date(curIso).getTime() + 6.5 * 3600 * 1000);
      label = `${y.getUTCFullYear()}-${p2(y.getUTCMonth() + 1)}-${p2(y.getUTCDate())} ${p2(hh)}:${p2(mm)}`;
    } else {
      d.setUTCHours(hh, mm, 0, 0);
      label = TelegramCarActionsService.shortYangonStatic(d);
    }
    entry.draft.start = label;
    TelegramCarActionsService.ensureEndAfterStart(entry.draft);
    const warn = TelegramCarActionsService.startTimeWarningStatic(TelegramCarActionsService.parseCarDateStatic(label), Date.now());
    await this.telegram.answer(callbackId, warn ?? `Start: ${label}`);
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** ✅ Submit — validate, create + submit as the bound user, confirm. */
  private async actCarSubmit(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, 'Expired — send /car again');
      return;
    }
    const user = await this.boundUser(chatId);
    if (!user) {
      this.pendingCarRequests.delete(chatId);
      await this.telegram.answer(callbackId, 'Not authorized');
      return;
    }
    const draft = entry.draft as Record<string, string | number | undefined>;
    const str = (k: string): string | undefined => (typeof draft[k] === 'string' ? (draft[k] as string) : undefined);
    const num = (k: string): number | undefined => (typeof draft[k] === 'number' ? (draft[k] as number) : undefined);
    const problems: string[] = [];
    const destination = str('destination');
    if (!destination || destination.trim().length < 2) problems.push('❌ သွားမယ့်နေရာ (Destination) လိုအပ်ပါသည်');
    const startRaw = str('start');
    const startIso = startRaw ? TelegramCarActionsService.parseCarDateStatic(startRaw) : null;
    if (!startIso) problems.push('❌ ထွက်မယ့်အချိန် (Start) — ဥပမာ 2026-09-28 08:30 ဒါမှမဟုတ် 5/10 09:00');
    let endIso: string | null = null;
    if (draft.slot === 'CUSTOM_HOURS') {
      const endRaw = str('end');
      endIso = endRaw ? TelegramCarActionsService.parseCarDateStatic(endRaw) : null;
      if (!endIso) problems.push('❌ ပြန်ရောက်မည့်အချိန် (End) — Custom slot အတွက် လိုအပ်ပါသည်');
    } else if (startIso) {
      // Half-day slots end at the Company Time Table clock (AM→morningEnd,
      // PM→eveningEnd — same rule the web form prefills); Full day keeps the
      // same-day 17:00 default — but a late-evening start (e.g. 17:30) would
      // make that End the PAST and reject the request; never submit an End
      // before Start: fall back to Start + 2h
      const clock = (await this.halfDayEndClock(draft.slot)) ?? '17:00';
      const [endH, endM] = clock.split(':').map(Number);
      const yangonDay = new Date(new Date(startIso).getTime() + 6.5 * 3600 * 1000);
      const yangonEnd = Date.UTC(yangonDay.getUTCFullYear(), yangonDay.getUTCMonth(), yangonDay.getUTCDate(), endH, endM) - 6.5 * 3600 * 1000;
      endIso = new Date(Math.max(yangonEnd, new Date(startIso).getTime() + 2 * 3600 * 1000)).toISOString();
    }
    // no backdated trips — a window that already ended reads as a typing
    // slip (yesterday picked by mistake). The web form blocks the same case
    // and CarsService refuses it too; Administration no longer shifts them.
    if (
      (endIso && new Date(endIso).getTime() <= Date.now()) ||
      (startIso && new Date(startIso).getTime() < Date.now())
    ) {
      problems.push('❌ ပြီးသွားပြီဖြစ်တဲ့ အချိန်ဖြစ်နေပါသည် — အခုအချိန်မှစ၍ ရွေးပါ');
    }
    if (problems.length > 0) {
      await this.telegram.answer(callbackId, 'ဖြည့်စွက်ရန် လိုအပ်သေးသည်');
      await this.sendRawCard(chatId, `${problems.map((p) => `• ${p}`).join('\n')}\n\n${this.renderCarCard(chatId)}`);
      return;
    }

    // a double-tap (or a re-delivered callback) used to run create+submit twice —
    // two live callbacks both saw an empty draft.createdId and wrote two documents
    // for one trip. One submit at a time per chat; a tap while it runs is a toast.
    if (entry.draft.submitting) {
      await this.telegram.answer(callbackId, 'ပို့နေဆဲပါ — ခဏစောင့်ပါ');
      return;
    }
    entry.draft.submitting = 1;

    const actor = { userId: user.id, username: user.username };
    try {
      // pre-flight the workflow BEFORE creating the DRAFT document — a "no active
      // workflow configured" failure used to leave a stray DRAFT request behind
      // on every submit while the workflow was switched off in Settings.
      // Mirrors WorkflowService.workflowFor: module-specific, else GENERIC_REQUEST.
      const wf =
        (await this.prisma.approvalWorkflow.findFirst({
          where: { module: 'CAR_REQUEST', active: true },
          select: { id: true, steps: { select: { id: true } } },
        })) ??
        (await this.prisma.approvalWorkflow.findFirst({
          where: { module: 'GENERIC_REQUEST', active: true },
          select: { id: true, steps: { select: { id: true } } },
        }));
      if (!wf || wf.steps.length === 0) {
        throw new Error('Workflow for car requests is not configured — ask Administration to enable it (Settings → Workflows).');
      }
      const carData = {
        destination: destination!,
        startDate: startIso!,
        endDate: endIso ?? undefined,
        timeSlot: (draft.slot as 'FULL_DAY' | 'HALF_DAY_AM' | 'HALF_DAY_PM' | 'CUSTOM_HOURS' | undefined) ?? 'FULL_DAY',
        passengers: num('passengers') ?? 1,
        pickupLocation: str('pickup'),
        purpose: str('purpose'),
      };
      // create → submit is two calls. A failed submit used to leave the DRAFT
      // behind and the next tap created a SECOND car request for the same trip.
      // Keep the created id on the draft and retry the submit against it.
      let draftId = typeof draft.createdId === 'string' ? draft.createdId : '';
      let docNumber = typeof draft.docNumber === 'string' ? draft.docNumber : undefined;
      if (draftId) {
        // the user may have fixed a field between attempts — same draft, new values
        await this.cars.updateCarRequest(draftId, carData, actor as never).catch(() => undefined);
      } else {
        const created = await this.cars.createCarRequest({ ...carData, description: str('notes') }, actor as never);
        draftId = created.id;
        draft.createdId = created.id;
        docNumber = created.docNumber;
        draft.docNumber = created.docNumber;
      }
      try {
        const submitted = (await this.workflow.submit(draftId, actor as never)) as { docNumber?: string } | undefined;
        docNumber = submitted?.docNumber ?? docNumber;
      } catch (e) {
        // the submit may have landed while its response was lost — only a request
        // still sitting in DRAFT needs the retry, anything else is already in
        const doc = await this.prisma.requestDocument
          .findUnique({ where: { id: draftId }, select: { status: true, docNumber: true } })
          .catch(() => null);
        if (!doc || doc.status === 'DRAFT') throw e;
        docNumber = doc.docNumber;
      }
      this.pendingCarRequests.delete(chatId);
      await this.telegram.answer(callbackId, 'တောင်းခံလိုက်ပါပြီ');
      // retire the live form card IN PLACE as the success card: its slot/time/
      // Submit buttons must not survive a submitted request (a later tap only
      // bounced "Expired", leaving a dead form sitting in the chat). Only the
      // "Open in AMS" row remains.
      const openMarkup = await this.openInAmsRow(`/requests/${draftId}`);
      await this.sendRawCard(
        chatId,
        `✅ တောင်းခံလိုက်ပါပြီ — <b>${escapeHtml(docNumber ?? draftId)}</b> — ခွင့်ပြုချက် စောင့်နေပါသည်။\n(Submitted — waiting for approval.)`,
        { keyboard: openMarkup ?? 'none' },
      );
      // the conversation is OVER — forget the card id too, or the NEXT /car
      // would silently EDIT this scroll-away message instead of posting a fresh
      // card at the bottom (looked like the bot ignoring the second request)
      this.carCardMessages.delete(chatId);
    } catch (e) {
      delete entry.draft.submitting; // let the rider fix the field and tap Submit again
      // creation/validation errors stay on the card; the conversation stays open for fixing
      await this.telegram.answer(callbackId, 'မအောင်မြင်ပါ — စစ်ကြည့်ပါ');
      await this.sendRawCard(chatId, `⚠️ ${escapeHtml((e as Error).message || 'Submit failed')}\n\n${this.renderCarCard(chatId)}`);
    }
  }

  private async actCarCancel(chatId: string, callbackId: string): Promise<void> {
    // a tap on the buttons of an ALREADY-cancelled card: acknowledge, send nothing.
    // Without this every later tap posted the notice again (with a fresh form
    // keyboard), which read as the request box coming back after Cancel.
    if (!this.pendingCarRequests.has(chatId)) {
      this.carCardMessages.delete(chatId);
      await this.telegram.answer(callbackId, 'ပယ်ဖျက်ပြီးသား — /car ဖြင့် အသစ် တောင်းနိုင်ပါသည်');
      return;
    }
    this.pendingCarRequests.delete(chatId);
    await this.telegram.answer(callbackId, 'ပယ်ဖျက်လိုက်ပါသည်');
    // the tracked card is repainted IN PLACE as the notice, and its keyboard is
    // emptied — cancel must not leave Submit/slot buttons to bring a form back
    await this.sendRawCard(chatId, '↩️ ကားတောင်းခံမှု ပယ်ဖျက်လိုက်ပါပြီ။ (Request cancelled — nothing was submitted.)', {
      keyboard: 'none',
    });
    this.carCardMessages.delete(chatId); // conversation over — next /car posts a FRESH card
  }

  /** Half-day End clock via CarsService's Time Table lookup — the same source
   *  the web form prefills from. Falls back to the car convention (12:00/17:00)
   *  when unit-test mocks supply no CarsService. */
  private async halfDayEndClock(slot: unknown): Promise<string | undefined> {
    try {
      return await this.cars.slotEndClock(slot as string | undefined);
    } catch {
      return slot === 'HALF_DAY_AM' ? '12:00' : slot === 'HALF_DAY_PM' ? '17:00' : undefined;
    }
  }

  /** The simple request card: Destination, Pickup, Day, Start time, Passenger
   *  (default 1). Vehicle type, slot and extra fields are hidden. */
  private renderCarCard(chatId: string): string {
    const entry = this.pendingCarRequests.get(chatId);
    const draft = (entry?.draft ?? {}) as Record<string, string | number | undefined>;
    // Return trips get a COMPACT mini-card — a rider heading back only answers
    // time / pax / place; Normal /car keeps the simple full card.
    if (draft.choose === 1) return this.renderChooserCard();
    if (draft.returnTrip === 1) return this.renderReturnCard(draft);
    const sval = (k: string): string => (typeof draft[k] === 'string' ? (draft[k] as string) : '');
    const startRaw = sval('start');
    const endRaw = sval('end');
    const startIso = startRaw ? TelegramCarActionsService.parseCarDateStatic(startRaw) : null;
    const endOk = endRaw ? TelegramCarActionsService.parseCarDateStatic(endRaw) != null : false;
    const dayShort = TelegramCarActionsService.startDayShortStatic(draft);
    const dayEntry = TelegramCarActionsService.weekDaysStatic(Date.now()).find((d) => d.short === dayShort);
    const dayLabel = dayEntry ? dayEntry.text : dayShort;
    const timeLabel = startIso ? TelegramCarActionsService.yangonTimeLabelStatic(startIso) : '';
    const startWarn = TelegramCarActionsService.startTimeWarningStatic(startIso, Date.now());
    const endHint =
      draft.slot === 'HALF_DAY_AM' || draft.slot === 'HALF_DAY_PM'
        ? 'ပြန်ရောက်ချိန် — Company Time Table အတိုင်း'
        : 'ပြန်ရောက်ချိန် မထည့်ရင် 17:00';
    const lines = [
      '🚗 <b>ကားတောင်းခံမှု — New car request</b>',
      '────────────────',
      draft.destination ? `✅ သွားမယ့်နေရာ: ${escapeHtml(String(draft.destination))}` : '1️⃣ သွားမယ့်နေရာ — ဒီ chat မှာ ရေးပါ (ဥပမာ မန္တလေး)',
      draft.pickup ? `✅ တက်မည့်နေရာ (Pickup): ${escapeHtml(String(draft.pickup))}` : '2️⃣ တက်မည့်နေရာ (Pickup) — ရေးပါ (ဥပမာ KBZ 7 Mile)',
      startIso
        ? `✅ ထွက်မယ့်ရက်: ${escapeHtml(dayLabel)}\n✅ ထွက်မယ့်အချိန်: ${escapeHtml(timeLabel)}`
        : startRaw
          ? '❌ ထွက်မယ့်အချိန်: (မမှန်ပါ)'
          : '3️⃣ ထွက်မယ့်ရက် / အချိန် — အောက်က ခလုတ်နှိပ်ပါ',
      ...(startWarn ? [startWarn] : []),
      `✅ လိုက်ပါသူ: ${draft.passengers ?? 1}`,
      ...(draft.purpose ? [`✅ ရည်ရွယ်ချက်: ${escapeHtml(String(draft.purpose))}`] : []),
      ...(draft.notes ? [`✅ မှတ်ချက်: ${escapeHtml(String(draft.notes))}`] : []),
      '────────────────',
      `⏰ ${draft.slot === 'CUSTOM_HOURS' ? (endOk ? `ပြန်ရောက်ချိန်: ${escapeHtml(endRaw)}` : 'ပြန်ရောက်ချိန် လိုအပ် (Custom)') : endHint}`,
      'ရိုးရိုးရေးလည်းရ — "မန္တလေး" (နေရာ) · "5/10 09:00" (အချိန်) · "Pickup: KBZ 7 Mile"',
      '⏰ ခလုတ်မှာ မပါတဲ့ 15:30 ကျော်အချိန် — "16:00" သို့ "4:15 PM" ဟု ရေးပါ (17:30 အထိ)',
      '<i>အမြန်စတင် — /car မန္တလေး</i>',
    ];
    return lines.join('\n');
  }

  /** The /car entry chooser: TWO flows, nothing else on screen. The forms only
   *  appear after the user picks (their requested UX — the full card was noise
   *  for someone who just wants the quick return trip). */
  private renderChooserCard(): string {
    return [
      '🚗 <b>ကားတောင်းခံမှု</b> — ဘယ်ဟာ လိုချင်လဲ?',
      '────────────────',
      '↩️ <b>ရုံးချုပ်ပြန်မယ်</b> — လက်ရှိရောက်နေတဲ့နေရာကနေ ရုံးချုပ်ပြန်မယ် (အမြန် form)',
      '🆕 <b>အသစ်တောင်းခံမယ်</b> — ခရီးအသစ်အတွက် ပုံမှန် form',
    ].join('\n');
  }

  /** The compact return-trip card: exactly what a rider must answer — nothing else.
   *  Three rows (time, place, pax) + one ETA line + one hint. */
  private renderReturnCard(draft: Record<string, string | number | undefined>): string {
    const startRaw = typeof draft.start === 'string' ? draft.start : '';
    const startIso = startRaw ? TelegramCarActionsService.parseCarDateStatic(startRaw) : null;
    const startWarn = TelegramCarActionsService.startTimeWarningStatic(startIso, Date.now());
    const lines = [
      '🚗 <b>ရုံးချုပ် ပြန်တောင်းခံမှု</b> — Return to Head Office',
      '────────────────',
      draft.start
        ? (startIso ? `✅ ကားလာခေါ်မယ့်အချိန်: ${escapeHtml(startRaw)}${TelegramCarActionsService.dayLabelStatic(startIso)}` : '❌ ကားလာခေါ်မယ့်အချိန်: (မမှန်ပါ)')
        : '1️⃣ ကားလာခေါ်မယ့်အချိန် — အောက်က ခလုတ်နှိပ် / ရေးပါ',
      ...(startWarn ? [startWarn] : []),
      draft.pickup ? `✅ ကားလာခေါ်ရမဲ့နေရာ: ${escapeHtml(String(draft.pickup))}` : '2️⃣ ကားလာခေါ်ရမဲ့နေရာ — ရေးပါ (ဥပမာ Fortune Office)',
      `✅ လိုက်ပါသူ: ${draft.passengers ?? 1}`,
    ];
    const endRaw = typeof draft.end === 'string' ? draft.end : '';
    if (endRaw && TelegramCarActionsService.parseCarDateStatic(endRaw)) {
      lines.push(`• ကား ပြန်ရနိုင်မည့်အချိန် (ETA): ${escapeHtml(endRaw)}`);
    }
    lines.push('────────────────', 'ရေးရန် — <b>"4:00 PM / 2 / Fortune Office"</b> (အချိန် / လိုက်ပါသူ / နေရာ)');
    lines.push('⏰ ခလုတ်မှာ မပါတဲ့ 15:30 ကျော်အချိန် — "16:00" သို့ "4:15 PM" ဟု ရေးပါ (17:30 အထိ)');
    return lines.join('\n');
  }

  /** Time buttons for the selected Day: +15, +30, +45 minutes from the day's
   *  base (today = now, later days = 08:00), then on the full hour (:00)
   *  up to 15:30. Past times and anything after 17:30 are never shown. */
  private static dayTimeSlotsStatic(ymd: string, nowMs: number): { hhmm: string; timeText: string; data: string }[] {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    if (!m) return [];
    const p2 = (n: number) => String(n).padStart(2, '0');
    const y = Number(m[1]); const mo = Number(m[2]); const da = Number(m[3]);
    const nowY = new Date(nowMs + 6.5 * 3600 * 1000);
    const todayYmd = `${nowY.getUTCFullYear()}-${p2(nowY.getUTCMonth() + 1)}-${p2(nowY.getUTCDate())}`;
    // base: today = now floored to 15 min, later days = 08:00
    const baseMin = ymd === todayYmd ? Math.floor((nowY.getUTCHours() * 60 + nowY.getUTCMinutes()) / 15) * 15 : 8 * 60;
    const capMin = 15 * 60 + 30; // last button 15:30
    const mins: number[] = [baseMin + 15, baseMin + 30, baseMin + 45];
    // hourly buttons sit on clock hours (:00), the first one after the +45 slot —
    // base 11:45 → 12:00, 12:15, 12:30 then 13:00, 14:00 … (never 12:45)
    const firstHour = Math.floor((baseMin + 45) / 60) + 1;
    for (let h = firstHour; h * 60 <= capMin; h++) mins.push(h * 60);
    mins.push(capMin); // always end at 15:30
    const out: { hhmm: string; timeText: string; data: string }[] = [];
    const seen = new Set<number>();
    for (const minsOfDay of mins.sort((x, z) => x - z)) {
      if (seen.has(minsOfDay)) continue;
      seen.add(minsOfDay);
      if (minsOfDay < baseMin || minsOfDay > capMin) continue;
      const hh = Math.floor(minsOfDay / 60); const mm = minsOfDay % 60;
      const isoMs = Date.UTC(y, mo - 1, da, hh, mm) - 6.5 * 3600 * 1000;
      if (isoMs < nowMs) continue; // past time hidden
      const ampm = hh >= 12 ? 'PM' : 'AM';
      const h12 = hh % 12 === 0 ? 12 : hh % 12;
      const hhmm = `${p2(hh)}:${p2(mm)}`;
      out.push({ hhmm, timeText: `${h12}:${p2(mm)} ${ampm}`, data: `${ymd}|${hhmm}` });
    }
    return out;
  }

  /** Keyboard for the live card — quick Start times, slot shortcuts,
   *  [➕ ထပ်ဖြည့်မယ်] toggle and Submit/Cancel. */
  private carKeyboard(draft: Record<string, unknown>): { inline_keyboard: { text: string; callback_data: string }[][] } {
    const b = (text: string, data: string) => ({ text, callback_data: data });
    // chooser stage: the two flows + cancel — nothing else on screen
    if (draft.choose === 1) {
      return {
        inline_keyboard: [
          [b('↩️ ရုံးချုပ်ပြန်', 'wfa:carback')],
          [b('🆕 အသစ်တောင်းခံမယ်', 'wfa:carnew')],
          [b('❌ Cancel', 'wfa:carcancel')],
        ],
      };
    }
    // simple form and return form share the Day + time buttons; the return form
    // hides the passenger row and adds the [🆕] switch button
    const days = TelegramCarActionsService.weekDaysStatic(Date.now());
    const startIso = typeof draft.start === 'string' ? TelegramCarActionsService.parseCarDateStatic(draft.start) : null;
    const startTime = startIso ? TelegramCarActionsService.yangonTimeLabelStatic(startIso) : '';
    const selectedYmd = startIso ? TelegramCarActionsService.yangonYmdStatic(startIso) : days[0].ymd;
    const dayBtn = (d: { ymd: string; short: string; text: string }) =>
      b(`${d.text}${d.ymd === selectedYmd ? ' ✓' : ''}`, `wfa:carday:${d.ymd}`);
    const dayRows = [days.slice(0, 4).map(dayBtn), days.slice(4).map(dayBtn)];
    // time buttons belong to the selected Day: 08:00–17:30 every 30 minutes,
    // past times hidden, ✓ on the chosen Start time
    const slotBtns = TelegramCarActionsService.dayTimeSlotsStatic(selectedYmd, Date.now()).map((s) => {
      const isSel = !!startIso && startTime === s.hhmm;
      return b(`🕒 ${s.timeText}${isSel ? ' ✓' : ''}`, `wfa:carquick:${s.data}`);
    });
    const slotRows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (let i = 0; i < slotBtns.length; i += 4) slotRows.push(slotBtns.slice(i, i + 4));
    // return mode: Day buttons, times, then Submit/Cancel (no passenger row)
    if (draft.returnTrip === 1) {
      return {
        inline_keyboard: [
          ...dayRows,
          ...slotRows,
          [b('🆕 အသစ်တောင်းခံမယ်', 'wfa:carnew')],
          [b('✅ Submit', 'wfa:carsubmit'), b('❌ Cancel', 'wfa:carcancel')],
        ],
      };
    }
    const pax = typeof draft.passengers === 'number' ? draft.passengers : 1;
    const paxRow = [1, 2, 3, 4].map((n) => b(`👥 ${n}${pax === n ? ' ✓' : ''}`, `wfa:carpax:${n}`));
    return {
      inline_keyboard: [
        ...dayRows,
        ...slotRows,
        paxRow,
        [b('✅ Submit', 'wfa:carsubmit'), b('❌ Cancel', 'wfa:carcancel')],
      ],
    };
  }

  /** The live form card — EDIT the tracked message when we have it, send a new
   *  one only as a fallback (first render, deleted message, other-chat glitch).
   *  Keeps the whole conversation at ONE card, never a pile of stale cards. */
  private async sendRawCard(
    chatId: string,
    text: string,
    opts: {
      keyboard?:
        | 'form'
        | 'none'
        | { inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> };
    } = {},
  ): Promise<void> {
    // 'none' = a closing notice: no form buttons at all (an empty inline_keyboard
    // also CLEARS the keyboard of the card this message edits in place); a markup
    // object is used verbatim (e.g. the submitted card's single "Open in AMS" row)
    const clearKeyboard = opts.keyboard === 'none';
    const custom = typeof opts.keyboard === 'object' ? opts.keyboard : null;
    const keyboard = clearKeyboard
      ? { inline_keyboard: [] as Array<Array<{ text: string; callback_data: string }>> }
      : custom ?? this.carKeyboard(this.pendingCarRequests.get(chatId)?.draft ?? {});
    const tracked = this.carCardMessages.get(chatId);
    if (tracked) {
      // editMessage resolves true when the edit landed OR the card already shows
      // this exact content ("message is not modified" — the user is looking at
      // the right card). Either way there is nothing more to send. Only a real
      // failure (message deleted / too old) falls back to a fresh message —
      // this was the silent /car death: errors resolved instead of throwing,
      // so the old code returned without ever sending anything.
      const landed = await this.telegram.editMessage(chatId, tracked, text, keyboard).catch(() => false);
      if (landed) return;
      this.carCardMessages.delete(chatId);
    }
    await this.telegram.sendRaw(chatId, text, clearKeyboard ? {} : { reply_markup: keyboard });
    // sendRaw hides the sendMessage result — capture the message id via the bot API
    // response mirror kept by TelegramService is unavailable, so track via lastCall hook:
    const last = (this.telegram as unknown as { lastSentMessageId?: number }).lastSentMessageId;
    if (last) this.carCardMessages.set(chatId, last);
    if (this.carCardMessages.size > 500) this.carCardMessages.clear(); // bounded, like other state
  }

  /** Warning for the chosen Start: a past time, or a time after the 17:30
   *  office close. Shown at once on the card and as the tap toast. */
  private static startTimeWarningStatic(iso: string | null, nowMs: number): string | null {
    if (!iso) return null;
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return null;
    if (t < nowMs) return '⚠️ ကုန်သွားတဲ့အချိန်ဖြစ်နေပါသည် — လက်ရှိအချိန်နောက်ပိုင်း ရွေးပါ';
    const d = new Date(t + 6.5 * 3600 * 1000);
    if (d.getUTCHours() * 60 + d.getUTCMinutes() > 17 * 60 + 30) {
      return '⚠️ ၁၇:၃၀ ကျော်အချိန်ဖြစ်နေပါသည် — ရုံးချိန် ကုန်ပါပြီ';
    }
    return null;
  }

  /** Defaults for the simple form: passenger 1 and Start = next half hour in
   *  Yangon (tomorrow 09:00 when that falls past the 17:30 office close), so one
   *  tap on Submit works once Destination is filled. */
  private static newDraftDefaultsStatic(nowMs: number): { start: string; passengers: number } {
    const d = new Date(nowMs + 6.5 * 3600 * 1000);
    d.setUTCMinutes(Math.ceil(d.getUTCMinutes() / 30) * 30, 0, 0);
    const close = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 17, 30);
    if (d.getTime() > close) {
      d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCHours(9, 0, 0, 0);
    }
    return { start: TelegramCarActionsService.shortYangonStatic(d), passengers: 1 };
  }

  /** Seven Day buttons: today + the next 6 days, each with its date. */
  private static weekDaysStatic(nowMs: number): { ymd: string; short: string; text: string }[] {
    const p2 = (n: number) => String(n).padStart(2, '0');
    const wk = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const today = new Date(nowMs + 6.5 * 3600 * 1000);
    const out: { ymd: string; short: string; text: string }[] = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
      const short = `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
      const ymd = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
      const head = i === 0 ? 'ယနေ့' : i === 1 ? 'မနက်ဖြန်' : wk[d.getUTCDay()];
      out.push({ ymd, short, text: `${head} ${short}` });
    }
    return out;
  }

  /** Short date "d/M" of the draft's Start in Yangon, or '' when unset/bad. */
  private static startDayShortStatic(draft: Record<string, unknown>): string {
    const raw = typeof draft.start === 'string' ? draft.start : '';
    const iso = raw ? TelegramCarActionsService.parseCarDateStatic(raw) : null;
    if (!iso) return '';
    const d = new Date(new Date(iso).getTime() + 6.5 * 3600 * 1000);
    return `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
  }

  /** YYYY-MM-DD of a parsed instant in Yangon. */
  private static yangonYmdStatic(iso: string): string {
    const p2 = (n: number) => String(n).padStart(2, '0');
    const d = new Date(new Date(iso).getTime() + 6.5 * 3600 * 1000);
    return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
  }

  /** HH:MM of a parsed instant in Yangon. */
  private static yangonTimeLabelStatic(iso: string): string {
    const p2 = (n: number) => String(n).padStart(2, '0');
    const d = new Date(new Date(iso).getTime() + 6.5 * 3600 * 1000);
    return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
  }

  /** Yangon short date "29/9 15:30" from a PRE-SHIFTED timestamp (+6.5h already applied) —
   *  UTC getters keep this correct no matter the server timezone.
   *  TZ-safe base lives in src/util/yangon-time.ts; shortYangonStatic stays because
   *  field parsing passes pre-shifted instants around. */
  private static shortYangonStatic(d: Date): string {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCDate()}/${d.getUTCMonth() + 1} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }

  /** Yangon "today" as a short date prefix "29/9" (same TZ-safe trick). */
  private static todayYangonStatic(): string {
    return TelegramCarActionsService.shortYangonStatic(yangonNow()).split(' ')[0];
  }

  /** " (ဒီနေ့)" / " (မနက်ဖြန်)" for a parsed INSTANT, else '' — the return card
   *  used to hardcode "(ဒီနေ့)", so a rider who picked tomorrow's quick time was
   *  told the car comes today. */
  private static dayLabelStatic(iso: string | null): string {
    if (!iso) return '';
    const day = TelegramCarActionsService.shortYangonStatic(new Date(new Date(iso).getTime() + 6.5 * 3600 * 1000)).split(' ')[0];
    if (day === TelegramCarActionsService.todayYangonStatic()) return ' (ဒီနေ့)';
    const tomorrow = TelegramCarActionsService.shortYangonStatic(new Date(yangonNow().getTime() + 24 * 3600 * 1000)).split(' ')[0];
    if (day === tomorrow) return ' (မနက်ဖြန်)';
    const entry = TelegramCarActionsService.weekDaysStatic(Date.now()).find((d) => d.short === day);
    return entry ? ` (${entry.text})` : '';
  }

  /** ⌛ warning for a card whose window has already closed — ONE wording for the
   *  approval card and for its repaint after a time shift. */
  private static pastWindowWarn(end: Date | string | null | undefined): string {
    const t = end ? new Date(end).getTime() : NaN;
    return Number.isNaN(t) || t >= Date.now()
      ? ''
      : '\n⌛ <b>Window already passed</b> — approve only if this trip still happened; otherwise reject it (stale windows auto-expire 2 hours after the window ends).';
  }

  /** "1:30 PM / 3 / Fortune Office" → { time '13:30', pax 3, pickup 'Fortune Office' } —
   *  one line = TIME [/ PAX] [/ PICKUP], 12h or 24h. A lone number ("3") or plain
   *  words NEVER match — those stay destination/pickup answers. The date-only
   *  forms ("5/10", "5/10 09:00") also never match: they lack minutes/am-pm. */
  private static parseTimeShorthandStatic(line: string): { time: string; pax?: number; pickup?: string } | null {
    const m = line.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\/(.*))?$/i);
    if (!m) return null;
    const [, hRaw, mRaw, half, rest] = m;
    if (!mRaw && !half) return null; // needs minutes or am/pm — a lone "3" is not a time
    let h = Number(hRaw);
    const mi = mRaw ? Number(mRaw) : 0;
    if (half?.toLowerCase() === 'pm' && h < 12) h += 12;
    if (half?.toLowerCase() === 'am' && h === 12) h = 0;
    if (h > 23 || mi > 59) return null;
    const p2 = (n: number) => String(n).padStart(2, '0');
    let pax: number | undefined;
    let pickup: string | undefined;
    if (rest != null) {
      const segs = rest.split('/').map((s) => s.trim()).filter((s) => s !== '');
      if (segs[0] && /^\d{1,2}$/.test(segs[0])) {
        pax = Number(segs[0]);
        if (pax < 1 || pax > 60) return null;
        pickup = segs.slice(1).join(' / ') || undefined;
      } else {
        pickup = segs.join(' / ') || undefined; // "1:30 PM / Fortune Office" — no pax given
      }
    }
    return { time: `${p2(h)}:${p2(mi)}`, ...(pax != null ? { pax } : {}), ...(pickup ? { pickup } : {}) };
  }

  /** "YYYY-MM-DD HH:MM" / "DD/MM HH:MM" / "DD/MM/YYYY HHMM" → ISO (Yangon = +06:30, no DST).
   *  Static so field parsing (setCarField) and submit validation share ONE parser. */
  private static parseCarDateStatic(raw: string): string | null {
    const t = raw.trim();
    // full form: 2026-09-28 08:30 / 2026-09-28 0830 / 2026-09-28T08:30
    const m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):?(\d{2})?$/);
    if (m) {
      const [, y, mo, d, h, mi] = m;
      const hour = Number(h);
      const minute = Number(mi ?? '0');
      if (Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
      // a clock typo must be REPORTED (the card shows "(မမှန်ပါ)"), never clamped:
      // "2026-12-20 25:00" silently became 23:00 and filed a wrong trip.
      // (A bad minute needs no guard — "09:75" is simply not a valid instant.)
      if (hour > 23) return null;
      const dt = new Date(`${y}-${mo}-${d}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+06:30`);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    // short form: D/M[/YY or YYYY] [HH[:]MM] — day-first (Myanmar usage),
    // 09:00 default when the time is omitted; year <100 → 2000+
    const s = t.match(/^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?(?:\s+(\d{1,2})[:.]?(\d{2})?)?$/);
    if (s) {
      const [, dRaw, moRaw, yRaw, hRaw, miRaw] = s;
      let day = Number(dRaw);
      let month = Number(moRaw);
      // month-first speakers (9/29 = Sep 29) hit an impossible 29th month —
      // when only one side can be a month, read the other as the day
      if (month > 12 && day <= 12) {
        [day, month] = [month, day];
      }
      if (month < 1 || month > 12 || day < 1 || day > 31) return null;
      let year = yRaw ? Number(yRaw) : new Date().getFullYear();
      if (year < 100) year += 2000;
      const hour = hRaw != null ? Number(hRaw) : 9;
      const minute = miRaw != null ? Number(miRaw) : 0;
      if (hour > 23) return null; // "5/10 25:30" is a typo, not 23:30
      const dt = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+06:30`);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
    }
    return null;
  }

  /** Myanmar digits (၇ → 7 …) → ASCII digits. */
  private static toAsciiDigits(text: string): string {
    return text.replace(/[\u1040-\u1049]/g, (ch) => String(ch.charCodeAt(0) - 0x1040));
  }

  /**
   * ⏰ Delay report from the driver's Telegram card — quick options arrive as
   * relative minutes (+30/+60/+180), the custom entry as a typed clock time
   * ("15:30" / "3:30pm"; bare "18" means the next 18:00, Yangon office time).
   * Delegates to CarsService.setEstimatedReturn (guards, Administration +
   * requester notifications, audit) and answers the callback in place.
   */
  private async reportEta(
    assignmentId: string,
    minutesOrText: number | string,
    chatId: string,
    callbackId?: string,
  ): Promise<void> {
    const done = (toast: string) =>
      callbackId ? this.telegram.answer(callbackId, toast).catch(() => undefined) : Promise.resolve();
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { id: true, requestId: true, driverId: true, releasedAt: true, driver: { select: { name: true, telegramChatId: true } }, request: { select: { docNumber: true } } },
    });
    if (!assignment || assignment.releasedAt !== null) {
      await done('Assignment not found');
      if (!callbackId) await this.telegram.sendRaw(chatId, '❌ Assignment not found.');
      return;
    }
    // security: only the bound driver's chat may report the ETA (same rule as
    // the Noted/Ready/Back buttons — a stolen callback id can't move someone's car)
    if (!assignment.driver || assignment.driver.telegramChatId !== chatId) {
      await done('Not authorized');
      return;
    }
    let minutes: number | undefined;
    let etaIso: string | undefined;
    if (typeof minutesOrText === 'number') {
      minutes = minutesOrText;
    } else {
      const parsed = TelegramCarActionsService.parseEtaClockStatic(minutesOrText);
      if (!parsed) {
        await this.telegram.sendRaw(chatId, '❌ အချိန်မထောက်ခံပါ — 15:30 သို့မဟုတ် 3:30pm လိုမျိုး ရေးပါ။');
        return;
      }
      etaIso = parsed;
    }
    try {
      const res = await this.cars.setEstimatedReturn(
        assignment.requestId,
        { ...(minutes != null ? { minutes } : {}), ...(etaIso ? { eta: etaIso } : {}) },
        undefined, // driver voice — no AMS actor; the audit stamps the driver name
      );
      const eta = res?.estimatedReturnAt ? yangonShort(new Date(res.estimatedReturnAt)) : '';
      await done(`⏰ ETA saved: ${eta}`);
      await this.telegram.sendRaw(
        chatId,
        `⏰ ETA မွတ်တမ်းတင်ပြီး — ${escapeHtml(assignment.request.docNumber)}\n🕒 ခန့်မှန်း ပြန်ရောက်ချိန်: ${escapeHtml(eta)}\n· Administration နှင့် တောင်းခံသူ အား အသိပေးလိုက်ပါပြီ`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await done(msg.slice(0, 190));
      if (!callbackId) await this.telegram.sendRaw(chatId, `❌ ${escapeHtml(msg)}`);
    }
  }

  /** "15:30" / "3:30pm" / "15" → ISO (Yangon +06:30). A bare hour means the NEXT
   *  occurrence of that clock time — "18" at 17:00 is today 18:00, at 19:00 tomorrow. */
  private static parseEtaClockStatic(raw: string): string | null {
    const line = TelegramCarActionsService.toAsciiDigits(raw.trim());
    const m = line.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!m) return null;
    const [, hRaw, mRaw, half] = m;
    if (!mRaw && !half) return null; // needs minutes or am/pm — a lone "3" is not a clock time
    let h = Number(hRaw);
    const mi = mRaw ? Number(mRaw) : 0;
    if (half?.toLowerCase() === 'pm' && h < 12) h += 12;
    if (half?.toLowerCase() === 'am' && h === 12) h = 0;
    if (h > 23 || mi > 59) return null;
    const nowY = yangonNow();
    // build today's Yangon wall-clock date string, then attach the typed time
    const p2 = (n: number) => String(n).padStart(2, '0');
    const ymd = `${nowY.getUTCFullYear()}-${p2(nowY.getUTCMonth() + 1)}-${p2(nowY.getUTCDate())}`;
    const todayAt = new Date(`${ymd}T${p2(h)}:${p2(mi)}:00+06:30`);
    // a bare "18" typed at 19:00 means TOMORROW's 18:00 — the ETA must reach forward
    const dt = todayAt <= nowY ? new Date(todayAt.getTime() + 24 * 3600 * 1000) : todayAt;
    return dt.toISOString();
  }

  /** "Open in AMS" keyboard when a web URL is configured — the inline_keyboard
   *  object itself (sendRawCard/editMessage take the markup, not a reply_markup wrapper). */
  private async openInAmsRow(link: string): Promise<{ inline_keyboard: Array<Array<{ text: string; url: string }>> } | null> {
    const { webUrl } = await this.telegramWebUrl();
    if (!webUrl) return null;
    return { inline_keyboard: [[{ text: '👁 Open in AMS', url: `${webUrl.replace(/\/$/, '')}${link}` }]] };
  }

  private async telegramWebUrl(): Promise<{ webUrl: string | null }> {
    // TelegramService keeps the config logic private — mirror the system_setting read
    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'telegram.web_url' } });
    const webUrl = (row?.value ?? '').trim().replace(/^"|"$/g, '');
    return { webUrl: webUrl || null };
  }

  private sweepCarDrafts() {
    const now = Date.now();
    for (const [k, v] of this.pendingCarRequests) {
      if (now - v.at > TelegramCarActionsService.CAR_TTL_MS) this.pendingCarRequests.delete(k);
    }
  }
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
