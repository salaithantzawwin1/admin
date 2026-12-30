import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { WorkflowService } from '../workflow/workflow.module';
import { PermissionsService } from '../auth/permissions.service';
import { TelegramService } from '../telegram/telegram.service';
import { CarsService } from './cars.service';
import { openReturnLegDriverIds, openReturnLegVehicleIds, outOnRoadWhere } from './overdue.util';
import { openFerryDriverIds } from './ferry-availability.util';
import { yangonNow, yangonShort, yangonShortPadded, yangonClock } from '../util/yangon-time';
import { fillTemplate } from '../settings/odo-reject-templates';
import { DEFAULT_DRIVER_TEMPLATES, DriverTemplates, resolveDriverTemplates } from '../settings/driver-templates';
import { dayTimeSlotsStatic, dayEndTimeSlotsStatic, returnAutoEndHhmmStatic, weekDaysStatic, parseTimeShorthandStatic, parseCarDateStatic } from './telegram-car-form.util';
import { cleanupDriverMessage } from '../telegram/driver-message-cleanup';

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
  'carend',
  'carday',
  'carpax',
  'carextra',
  'carback',
  'carnew',
  'carundo',
  'caretaedit',
  'carsubmit',
  'carcancel',
];

@Injectable()
export class TelegramCarActionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramCarActionsService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private workflow: WorkflowService,
    private cars: CarsService,
    private telegram: TelegramService,
    private permissions: PermissionsService,
  ) {}

  /** Editable wording (Settings → Driver Messages); refreshed on every entry. */
  private tplCache: DriverTemplates = DEFAULT_DRIVER_TEMPLATES;
  private async tpl(): Promise<DriverTemplates> {
    this.tplCache = await resolveDriverTemplates(this.telegram);
    return this.tplCache;
  }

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
      hasPending: (chatId) => this.hasPending(chatId),
    };
    // ⏰ Delay flow — the driver-reported ETA is EXECUTED BY CarsService (the same
    // one the web panel uses: guards, notifications, audit — nothing bypassed)
    this.telegram.etaRef = {
      reportEta: (assignmentId, minutesOrText, chatId, callbackId) =>
        this.reportEta(assignmentId, minutesOrText, chatId, callbackId),
    };
    this.workflow.onSubmittedTelegram = (requestId) => this.offerApprovalButtons(requestId);
  }

  /** Public view used by the poll loop and tests: is a /car form open in this chat? */
  hasPending(chatId: string): boolean {
    return this.pendingCarRequests.has(chatId);
  }

  /** Public snapshot of the live /car draft (undefined when none or expired). */
  getDraft(chatId: string): Record<string, string | number | undefined> | undefined {
    return this.liveCarDraft(chatId)?.draft;
  }

  /** Public id of the live /car card message (undefined when none is tracked). */
  getCardMessageId(chatId: string): number | undefined {
    return this.carCardMessages.get(chatId);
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
      const tpl = await this.tpl();
      if (!user) {
        await this.telegram.sendRaw(chatId, tpl.notLinkedAccount);
        return true;
      }
      // same gate as the web UI's @RequirePermissions(cars.assign)
      const perms = await this.permissions.forUser(user.id);
      if (!perms.includes('cars.assign')) {
        await this.telegram.sendRaw(chatId, tpl.assignNoPerm);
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
        await this.telegram.sendRaw(chatId, fillTemplate(tpl.assignRequestNotFound, { doc: escapeHtml(docNumber) }));
        return true;
      }
      if (request.status === 'APPROVED' && request.carRequest.assignment?.releasedAt === null) {
        await this.telegram.sendRaw(chatId, fillTemplate(tpl.assignAlreadyActive, { doc: escapeHtml(docNumber) }));
        return true;
      }
      if (request.status !== 'APPROVED') {
        await this.telegram.sendRaw(chatId, fillTemplate(tpl.assignWrongStatus, { doc: escapeHtml(docNumber), status: request.status }));
        return true;
      }
      // window already long gone → the trip can no longer happen; the 07:00 cron
      // will expire it — refuse instead of booking a car for a forgotten request
      const crWin = await this.prisma.carRequest.findUnique({ where: { requestId: request.id }, select: { endDate: true } });
      if (crWin?.endDate && new Date(crWin.endDate).getTime() < Date.now() - 2 * 3600 * 1000) {
        await this.telegram.sendRaw(chatId, fillTemplate(tpl.assignWindowEnded, { doc: escapeHtml(docNumber) }));
        return true;
      }
      await this.offerAssignVehicle(request.id, chatId);
    } catch (e) {
      this.logger.warn(`/assign failed: ${(e as Error).message}`);
      await this.telegram.sendRaw(chatId, (await this.tpl()).assignFailed).catch(() => undefined);
    }
    return true;
  }

  // ============================================================ /mytrips — my car requests, cancel from the phone

  /** /help — Burmese quick-reference for every car shortcut (new users start here). */
  private async sendHelpCard(chatId: string): Promise<void> {
    const tpl = await this.tpl();
    await this.telegram.sendRaw(chatId, tpl.carHelpCard);
  }

  /** Pending /mytrips cancellations per chat — [❌ Cancel] arms, next [✅ Yes] confirms. */
  private tripCancels = new Map<string, { requestId: string; docNumber: string; messageId?: number; at: number }>();
  private static readonly TRIP_CANCEL_TTL_MS = 5 * 60 * 1000;

  /** /mytrips — the bound user's car requests that still matter (waiting/approved/on the road), with cancel buttons. */
  private async handleMyTrips(chatId: string): Promise<void> {
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.sendRaw(chatId, (await this.tpl()).notLinkedAccount);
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
    const tpl = await this.tpl();
    if (trips.length === 0) {
      await this.telegram.sendRaw(chatId, tpl.carNoTrips);
      return;
    }
    const statusLabel: Record<string, string> = {
      PENDING_APPROVAL: tpl.carTripStatusPending,
      APPROVED: tpl.carTripStatusApproved,
      IN_PROGRESS: tpl.carTripStatusInProgress,
    };
    const fmt = (d: Date) => yangonShortPadded(d);
    const lines = trips.map((t) => {
      const cr = t.carRequest;
      const car = cr?.vehicle ? `\n🚙 ${escapeHtml(cr.vehicle.vehicleNo)}${cr.driver ? ` · 👤 ${escapeHtml(cr.driver.name)}` : ''}` : '';
      return `${statusLabel[t.status] ?? t.status} — <b>${escapeHtml(t.docNumber)}</b>\n🗺 ${escapeHtml(cr?.destination ?? '—')}\n📅 ${fmt(cr!.startDate)} → ${fmt(cr!.endDate)}${car}`;
    });
    // inline keyboard mirrors the list order; data = wfa:tripcancel:<requestId> (48–63 bytes ✓)
    const keyboard = {
      inline_keyboard: trips.map((t) => [{ text: fillTemplate(tpl.carTripsCancelButton, { docNumber: t.docNumber }), callback_data: `wfa:tripcancel:${t.id}` }]),
    };
    await this.telegram.sendRaw(chatId, `${fillTemplate(tpl.carMyTripsHeader, { count: trips.length })}\n\n${lines.join('\n\n')}`, { reply_markup: keyboard });
  }

  /** [❌ <doc> ပယ်ဖျက်] — first tap arms (5 min TTL), the second tap on the SAME
   *  button confirms. Cancellation runs through the SAME workflow services as the
   *  web UI (PENDING → cancel; APPROVED/IN_PROGRESS → cancelApproved → the car
   *  hook frees the vehicle/driver and notifies everyone). */
  private async actTripCancel(requestId: string, chatId: string, callbackId: string): Promise<void> {
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.answer(callbackId, (await this.tpl()).toastNotAuthorized);
      return;
    }
    const tpl = await this.tpl();
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { docNumber: true, status: true, requesterId: true },
    });
    if (!doc || doc.requesterId !== user.id) {
      await this.telegram.answer(callbackId, tpl.carCancelNotYours);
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
      await this.telegram.answer(callbackId, fillTemplate(tpl.carCancelConfirm, { doc: escapeHtml(doc.docNumber) }));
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
        await this.telegram.answer(callbackId, fillTemplate(tpl.carCancelCannot, { status: doc.status }));
        return;
      }
      await this.telegram.editCallbackMessage(chatId, callbackId, fillTemplate(tpl.carCancelDone, { doc: escapeHtml(doc.docNumber), stamp }));
      await this.telegram.answer(callbackId, tpl.carCancelDoneToast);
    } catch (e) {
      await this.telegram.editCallbackMessage(chatId, callbackId, fillTemplate(tpl.carCancelFailed, { error: escapeHtml((e as Error).message || 'error') }));
      await this.telegram.answer(callbackId, tpl.carCancelFailedToast);
    }
  }

  /** List approved-unassigned car requests with ready-to-tap /assign commands. */
  private async sendAssignQueue(chatId: string) {
    const tpl = await this.tpl();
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
      await this.telegram.sendRaw(chatId, tpl.assignQueueEmpty);
      return;
    }
    const lines = rows.map((r) => {
      const cr = r.carRequest;
      const when = cr ? `\n📅 ${yangonShort(new Date(cr.startDate))} → ${yangonShort(new Date(cr.endDate))}` : '';
      const dest = cr?.destination ? `\n🗺 ${escapeHtml(cr.destination)}` : '';
      return fillTemplate(tpl.assignQueueItem, {
        doc: escapeHtml(r.docNumber), title: escapeHtml(r.title),
        requester: escapeHtml(r.requester.fullName), dest, when,
      });
    });
    await this.telegram.sendRaw(chatId, `${fillTemplate(tpl.assignQueueHeader, { count: rows.length })}\n\n${lines.join('\n\n')}`);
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
  async offerApprovalButtons(requestId: string, opts: { excludeChatId?: string } = {}) {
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
      const tpl = await this.tpl();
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
      const text = fillTemplate(tpl.approvalCard, {
        doc: escapeHtml(request.docNumber),
        title: escapeHtml(request.title),
        requester: escapeHtml(request.requester.fullName),
        when, pastWarn, dest, special, why,
      });
      const startMs = new Date(cr.startDate).getTime();
      const endMs = new Date(cr.endDate).getTime();
      for (const a of approvers) {
        if (!a.telegramChatId || a.telegramChatId === opts.excludeChatId) continue;
        const shift30 = this.newShiftToken({ requestId, minutes: 30, expectStart: startMs, expectEnd: endMs });
        const shift60 = this.newShiftToken({ requestId, minutes: 60, expectStart: startMs, expectEnd: endMs });
        await this.telegram.sendRaw(a.telegramChatId, text, {
          reply_markup:        {
          inline_keyboard: [[
              { text: tpl.approvalBtnApprove, callback_data: `wfa:approve:${requestId}` },
              { text: tpl.approvalBtnReject, callback_data: `wfa:rej:${requestId}` },
            ], [
              { text: tpl.approvalShift30, callback_data: `wfa:ashift:${shift30}` },
              { text: tpl.approvalShift60, callback_data: `wfa:ashift:${shift60}` },
            ], [
              { text: tpl.approvalBtnOpen, callback_data: `wfa:noop:${requestId}` },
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
    if (action === 'ashift') return this.shiftTokens.get(arg1 ?? '')?.requestId;
    // approve / rej / noop carry the request id as their argument
    if (action === 'approve' || action === 'rej' || action === 'noop') return arg1 || undefined;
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
      await this.telegram.answer(callbackId, (await this.tpl()).approvalOpenToast);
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
      await this.telegram.answer(callbackId, (await this.tpl()).carToastStaleCard);
      return true;
    }
    // /car form buttons — slot pick, quick time, extra fields toggle, submit, cancel.
    // Any form-mode tap settles the chooser stage into that form.
    if (['carslot', 'carquick', 'carday', 'carpax', 'carextra', 'carback', 'carnew', 'caretaedit'].includes(action)) {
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
    if (action === 'carend') {
      await this.actCarEnd(data.slice('wfa:carend:'.length), chatId, callbackId);
      return true;
    }
    if (action === 'carundo') {
      await this.actCarUndo(chatId, callbackId);
      return true;
    }
    if (action === 'caretaedit') {
      await this.actCarEtaEdit(chatId, callbackId);
      return true;
    }
    if (action === 'carextra') {
      const entry = this.liveCarDraft(chatId);
      if (!entry) {
        await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
        return true;
      }
      entry.at = Date.now();
      entry.draft.showExtra = entry.draft.showExtra ? undefined : 1;
      await this.telegram.answer(callbackId, entry.draft.showExtra ? (await this.tpl()).toastExtraShown : (await this.tpl()).toastExtraHidden);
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
      await this.telegram.answer(callbackId, (await this.tpl()).assignNotAuthorizedToast);
      return true;
    }
    const actor = { userId: user.id, username: user.username };

    // Phase 2A / B-R5: every assign-related button (Assign Car, pick vehicle,
    // pick driver) needs the same cars.assign gate as the web endpoint. The
    // approval card audience can include delegates without cars.assign.
    if (['av', 'pv', 'pd'].includes(action)) {
      const granted = await this.permissions.forUser(user.id);
      if (!granted.includes('cars.assign')) {
        await this.telegram.answer(callbackId, (await this.tpl()).assignNoPermission);
        return true;
      }
    }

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
        const tpl = await this.tpl();
        await this.telegram.answer(callbackId, tpl.assignBtnExpired);
        return true;
      }
      await this.offerAssignVehicle(payload.requestId, chatId);
      await this.telegram.answer(callbackId, (await this.tpl()).assignPickVehicleToast);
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

  private static readonly SHIFT_TTL_MS = 10 * 60 * 1000;
  /** B-R4: shift button tokens pin the window each card was painted with.
   *  `armed` carries the first-tap confirm state (one map, no parallel map). */
  private shiftTokens = new Map<string, { requestId: string; minutes: number; expectStart: number; expectEnd: number; armed?: { chatId: string; at: number } }>();
  private newShiftToken(payload: { requestId: string; minutes: number; expectStart: number; expectEnd: number }): string {
    if (this.shiftTokens.size > 1000) this.shiftTokens.clear();
    const token = Math.random().toString(16).slice(2, 10) + Date.now().toString(36).slice(-3);
    this.shiftTokens.set(token, payload);
    return token;
  }

  /** [＋30 မိနစ်]/[＋1 နာရီ] on the approval card — move the trip window forward
   *  BEFORE approving (the adjust-then-approve flow, no AMS detour). First tap
   *  arms (asks to confirm), second tap shifts and re-paints the card. */
  private async actApproveShift(arg1: string, data: string, chatId: string, callbackId: string): Promise<void> {
    // B-R4: the button carries a short shift token; its payload pins the window
    // the card was painted with, so a stale card cannot stack another shift.
    const payload = this.shiftTokens.get(arg1 ?? '');
    const requestId = payload?.requestId ?? '';
    const minutes = Number(payload?.minutes);
    if (!payload || !requestId || !Number.isFinite(minutes)) {
      await this.telegram.answer(callbackId, (await this.tpl()).approvalShiftStale);
      return;
    }
    const { expectStart, expectEnd } = payload;
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.answer(callbackId, (await this.tpl()).toastNotAuthorized);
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
      await this.telegram.answer(callbackId, (await this.tpl()).approvalShiftNoPerm);
      return;
    }
    const tpl = await this.tpl();
    const doc = await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { docNumber: true, status: true } });
    if (!doc || doc.status !== 'PENDING_APPROVAL') {
      await this.telegram.answer(callbackId, tpl.approvalShiftNotPending);
      return;
    }
    const currentWindow = await this.prisma.carRequest.findUnique({ where: { requestId }, select: { startDate: true, endDate: true } });
    if (!currentWindow) {
      await this.telegram.answer(callbackId, tpl.approvalShiftNotFound);
      return;
    }
    if (new Date(currentWindow.startDate).getTime() !== expectStart || new Date(currentWindow.endDate).getTime() !== expectEnd) {
      payload.armed = undefined;
      // stale card: refuse the tap and send fresh cards so nobody acts on old times
      await this.telegram.answer(callbackId, tpl.approvalShiftStale);
      await this.offerApprovalButtons(requestId).catch(() => undefined);
      return;
    }
    const armed = payload.armed;
    if (!armed || armed.chatId !== chatId || Date.now() - armed.at > TelegramCarActionsService.SHIFT_TTL_MS) {
      payload.armed = { chatId, at: Date.now() };
      await this.telegram.answer(callbackId, fillTemplate(tpl.carShiftConfirm, { doc: doc.docNumber, minutes }));
      return;
    }
    payload.armed = undefined;
    const cr = await this.prisma.carRequest.findUnique({ where: { requestId }, select: { startDate: true, endDate: true } });
    if (!cr) {
      await this.telegram.answer(callbackId, tpl.approvalShiftNotFound);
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
        const startMs = new Date(c.startDate).getTime();
        const endMs = new Date(c.endDate).getTime();
        const shift30 = this.newShiftToken({ requestId, minutes: 30, expectStart: startMs, expectEnd: endMs });
        const shift60 = this.newShiftToken({ requestId, minutes: 60, expectStart: startMs, expectEnd: endMs });
        const when = `\n📅 ${yangonShort(new Date(c.startDate))} → ${yangonShort(new Date(c.endDate))} (✏️ +${minutes} min)`;
        const dest = `\n🗺 ${escapeHtml(c.destination)}${c.pickupLocation ? ` (Pickup: ${escapeHtml(c.pickupLocation)})` : ''}${c.passengers ? ` · 👥 ${c.passengers}` : ''}`;
        const special = c.specialRequest ? `\n⭐ Special: ${escapeHtml(c.specialRequest)}` : '';
        const why = fresh.description ? `\n📝 ${escapeHtml(fresh.description)}` : '';
        // the repaint carries EVERYTHING the first card showed — the ⭐ Special line
        // and the ⌛ warning were dropped the moment the time was shifted
        await this.telegram.editCallbackMessage(
          chatId,
          callbackId,
          fillTemplate(tpl.approvalCard, {
            doc: escapeHtml(fresh.docNumber),
            title: escapeHtml(fresh.title),
            requester: escapeHtml(fresh.requester.fullName),
            when,
            pastWarn: TelegramCarActionsService.pastWindowWarn(c.endDate),
            dest, special, why,
          }),
          {
            inline_keyboard: [[
              { text: tpl.approvalBtnApprove, callback_data: `wfa:approve:${requestId}` },
              { text: tpl.approvalBtnReject, callback_data: `wfa:rej:${requestId}` },
            ], [
              { text: tpl.approvalShift30, callback_data: `wfa:ashift:${shift30}` },
              { text: tpl.approvalShift60, callback_data: `wfa:ashift:${shift60}` },
            ], [
              { text: tpl.approvalBtnOpen, callback_data: `wfa:noop:${requestId}` },
            ]],
          },
        );
      }
      // B-R4: other approvers get a fresh card with the new window too
      await this.offerApprovalButtons(requestId, { excludeChatId: chatId }).catch(() => undefined);
      await this.telegram.answer(callbackId, fillTemplate(tpl.carShiftDone, { minutes }));
    } catch (e) {
      await this.telegram.answer(callbackId, fillTemplate(tpl.approvalShiftFailed, { error: (e as Error).message }));
    }
  }

  /** [✅ Approve] — full AMS checks, then paint the outcome and offer vehicles. */
  private async actApprove(requestId: string, chatId: string, callbackId: string, actor: { userId: string; username: string }) {
    const tpl = await this.tpl();
    const request = await this.prisma.requestDocument.findUnique({ where: { id: requestId } });
    if (!request) {
      await this.telegram.answer(callbackId, tpl.approvalRequestNotFound);
      return;
    }
    const stamp = yangonClock(new Date());
    this.pendingRejects.delete(chatId); // approving supersedes any armed reject conversation in this chat
    try {
      const updated: any = await this.workflow.approve(requestId, 'Approved via Telegram', actor as never);
      // Paint the card with the FRESH window read back from the DB —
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
      // Phase 2B / B-R6: multi-step workflows stay PENDING_APPROVAL after a
      // non-final level. Never show "Approved + Assign" until the document is
      // really APPROVED; paint an intermediate card and send the next-level
      // approval card to the next approvers.
      if (updated?.status === 'PENDING_APPROVAL') {
        const level = String(updated.currentLevel ?? '');
        const total = String(updated.totalLevels ?? '');
        await this.telegram.editCallbackMessage(
          chatId,
          callbackId,
          fillTemplate(tpl.approvalIntermediateCard, {
            doc: escapeHtml(request.docNumber), level, total, time: stamp, by: escapeHtml(actor.username), when: finalWhen,
          }),
          {
            inline_keyboard: [[{ text: tpl.approvalBtnOpen, callback_data: `wfa:noop:${requestId}` }]],
          },
        );
        await this.telegram.answer(callbackId, fillTemplate(tpl.approvalIntermediateToast, { level, total }));
        await this.offerApprovalButtons(requestId);
        return;
      }
      // Staged buttons (requested UX): approve FIRST, then assign — the persistent
      // [🚗 Assign Car] button also recovers a lost/scrolled-away picker message.
      await this.telegram.editCallbackMessage(
        chatId,
        callbackId,
        fillTemplate(tpl.approvalApprovedCard, {
          doc: escapeHtml(request.docNumber), time: stamp, by: escapeHtml(actor.username), when: finalWhen,
        }),
        {
          inline_keyboard: [
            [{ text: tpl.approvalBtnAssignCar, callback_data: `wfa:av:${this.newToken({ requestId })}` }],
            [{ text: tpl.approvalBtnOpen, callback_data: `wfa:noop:${requestId}` }],
          ],
        },
      );
      await this.telegram.answer(callbackId, tpl.approvalApprovedToast);
    } catch (e) {
      await this.telegram.editCallbackMessage(chatId, callbackId, fillTemplate(tpl.approvalApproveFailedCard, { error: escapeHtml((e as Error).message || 'Failed') }));
      await this.telegram.answer(callbackId, tpl.approvalApproveFailedToast);
    }
  }

  /** [❌ Reject] — arm the conversation; the reason arrives as the very next text message. */
  private async actBeginReject(requestId: string, chatId: string, callbackId: string) {
    const tpl = await this.tpl();
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { docNumber: true, status: true },
    });
    if (!request) {
      await this.telegram.answer(callbackId, tpl.approvalRequestNotFound);
      return;
    }
    if (request.status !== 'PENDING_APPROVAL') {
      await this.telegram.answer(callbackId, fillTemplate(tpl.approvalRejectNotPending, { status: request.status.toLowerCase() }));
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
      fillTemplate(tpl.approvalRejectPrompt, { doc: escapeHtml(request.docNumber) }),
    );
    await this.telegram.answer(callbackId, tpl.approvalRejectPromptToast);
  }

  /** The text that follows an armed [❌ Reject]: the reason (or /cancel). */
  private async handleRejectText(text: string, chatId: string) {
    const pending = this.pendingRejects.get(chatId);
    if (!pending) return;
    const tpl = await this.tpl();
    if (Date.now() - pending.at > TelegramCarActionsService.REJECT_TTL_MS) {
      this.pendingRejects.delete(chatId);
      await this.telegram.sendRaw(chatId, fillTemplate(tpl.approvalRejectExpired, { doc: escapeHtml(pending.docNumber) })).catch(() => undefined);
      return;
    }
    if (text.startsWith('/cancel')) {
      this.pendingRejects.delete(chatId);
      await this.telegram.sendRaw(chatId, fillTemplate(tpl.approvalRejectCancelled, { doc: escapeHtml(pending.docNumber) }));
      return;
    }
    const user = await this.boundUser(chatId);
    if (!user) {
      this.pendingRejects.delete(chatId);
      await this.telegram.sendRaw(chatId, (await this.tpl()).notLinkedAccount);
      return;
    }
    const stamp = yangonClock(new Date());
    try {
      // same engine as the web UI: role/step checks, comment required, requester notification + audit
      await this.workflow.reject(pending.requestId, text, { userId: user.id, username: user.username } as never);
      this.pendingRejects.delete(chatId);
      const outcome = fillTemplate(tpl.approvalRejectedCard, { doc: escapeHtml(pending.docNumber), reason: escapeHtml(text), by: escapeHtml(user.username), time: stamp });
      if (pending.messageId) {
        await this.telegram.editMessage(chatId, pending.messageId, outcome).catch(() => undefined);
      } else {
        await this.telegram.sendRaw(chatId, outcome);
      }
    } catch (e) {
      this.pendingRejects.delete(chatId);
      this.logger.warn(`telegram reject failed: ${(e as Error).message}`);
      await this.telegram
        .sendRaw(chatId, fillTemplate(tpl.approvalRejectFailed, { error: escapeHtml((e as Error).message || 'unknown error') }))
        .catch(() => undefined);
    }
  }

  /** After approval (or /assign): inline list of available vehicles for this request's window. */
  private async offerAssignVehicle(requestId: string, chatId: string) {
    // Phase 2A / B-R5: defense in depth — direct callers and stale /assign
    // cards cannot bypass the cars.assign permission.
    const bound = await this.boundUser(chatId);
    if (!bound) {
      await this.telegram.sendRaw(chatId, (await this.tpl()).assignNotAuthorizedToast);
      return;
    }
    if (!(await this.permissions.forUser(bound.id)).includes('cars.assign')) {
      await this.telegram.sendRaw(chatId, (await this.tpl()).assignNoPermission);
      return;
    }
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: {
        requester: { select: { fullName: true } },
        carRequest: { select: { destination: true, startDate: true, endDate: true, specialRequest: true, assignment: { select: { releasedAt: true } } } },
      },
    });
    if (!request?.carRequest) return;
    const tpl = await this.tpl();
    if (request.carRequest.assignment?.releasedAt === null) {
      await this.telegram.sendRaw(chatId, fillTemplate(tpl.assignAlreadyActive, { doc: escapeHtml(request.docNumber) }));
      return;
    }
    const cr = request.carRequest;
    // B-R8: APPROVED bookings overlap too, and an ⏰ ETA / requester delay
    // stretches a booking past its planned end — count both, same as assign().
    const busy = await this.prisma.carRequest.findMany({
      // base document status — CarRequest.status is only a mirror
      where: {
        requestId: { not: requestId },
        request: { status: { in: ['APPROVED', 'IN_PROGRESS'] } },
        startDate: { lt: cr.endDate },
        OR: [
          { endDate: { gt: cr.startDate } },
          { assignment: { estimatedReturnAt: { gt: cr.startDate } } },
          { assignment: { requesterDelayUntil: { gt: cr.startDate } } },
        ],
      },
      select: { vehicleId: true },
    });
    // B-R8: a car out on an OPEN ferry trip is not offered either.
    const ferryHeld = (this.prisma as any).ferryTrip?.findMany
      ? await (this.prisma as any).ferryTrip.findMany({ where: { status: 'OPEN' }, select: { vehicleId: true } })
      : [];
    const returningVehicleIds = await openReturnLegVehicleIds(this.prisma);
    const busyIds = [
      ...busy.map((b) => b.vehicleId),
      ...ferryHeld.map((f: any) => f.vehicleId),
      ...returningVehicleIds,
    ].filter(Boolean) as string[];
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
      ? fillTemplate(tpl.assignHeldNote, { vehicles: held.map((v) => `• ${escapeHtml(v.vehicleNo)}`).join('\n') })
      : '';
    const vehicles = await this.prisma.vehicle.findMany({
      // DB status IN_USE also covers cars committed to a FUTURE trip — those are
      // physically free now; the busyIds window-overlap filter is the real gate.
      // UNDER_MAINTENANCE / OUT_OF_SERVICE stay excluded.
      where: { status: { in: ['AVAILABLE', 'IN_USE'] }, ...(exclude.length ? { id: { notIn: exclude } } : {}) },
      orderBy: { vehicleNo: 'asc' },
      take: 8,
      select: { id: true, vehicleNo: true, brandModel: true },
    });
    const when = `\n📅 ${yangonShort(new Date(cr.startDate))} → ${yangonShort(new Date(cr.endDate))}`;
    // ⌛ assigning a trip whose window already ended (same warning the web panel
    // shows before its Assign button) — keep it visible at the decision point
    const pastWarn = new Date(cr.endDate).getTime() < Date.now() ? tpl.assignPastWindowWarn : '';
    const special = cr.specialRequest ? `\n⭐ Special: ${escapeHtml(cr.specialRequest)}` : '';
    const dest = cr.destination ? `\n🗺 ${escapeHtml(cr.destination)}` : '';
    const who = `\n👤 ${escapeHtml(request.requester.fullName)}`;
    const title = fillTemplate(tpl.assignVehicleTitle, { doc: escapeHtml(request.docNumber) });
    if (vehicles.length === 0) {
      await this.telegram.sendRaw(
        chatId,
        `${title}${who}${dest}${when}${pastWarn}${special}${heldNote}${fillTemplate(tpl.assignVehicleNoAvail, { doc: escapeHtml(request.docNumber) })}`,
      );
      return;
    }
    await this.telegram.sendRaw(
      chatId,
      `${title}${who}${dest}${when}${pastWarn}${special}${heldNote}`,
      {
        reply_markup: {
          inline_keyboard: vehicles.map((v) => [{ text: `${v.vehicleNo} — ${v.brandModel}`, callback_data: `wfa:pv:${this.newToken({ requestId: request.id, vehicleId: v.id })}` }]),
        },
      },
    );
  }

  /** Vehicle chosen (token → ids) → offer drivers. */
  private async actPickVehicle(token: string, chatId: string, callbackId: string) {
    const tpl = await this.tpl();
    const bound = await this.boundUser(chatId);
    if (!bound) {
      await this.telegram.answer(callbackId, tpl.assignNotAuthorizedToast);
      return;
    }
    if (!(await this.permissions.forUser(bound.id)).includes('cars.assign')) {
      await this.telegram.answer(callbackId, tpl.assignNoPermission);
      return;
    }
    const payload = this.pickTokens.get(token);
    if (!payload) {
      await this.telegram.answer(callbackId, tpl.assignBtnExpired);
      return;
    }
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: payload.requestId },
      select: { docNumber: true, status: true },
    });
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: payload.vehicleId }, select: { vehicleNo: true, brandModel: true } });
    if (!request || !vehicle) {
      await this.telegram.answer(callbackId, tpl.assignRequestOrVehicleNotFound);
      return;
    }
    if (request.status !== 'APPROVED') {
      await this.telegram.answer(callbackId, fillTemplate(tpl.assignNotAssignable, { status: request.status }));
      return;
    }
    await this.telegram.editCallbackMessage(chatId, callbackId, fillTemplate(tpl.assignPickDriverLine, {
      doc: escapeHtml(request.docNumber), vehicle: escapeHtml(vehicle.vehicleNo), brand: escapeHtml(vehicle.brandModel),
    }));
    // AVAILABLE and not on planned absence during this trip's window
    const cr = await this.prisma.requestDocument.findUnique({
      where: { id: payload.requestId },
      select: { carRequest: { select: { startDate: true, endDate: true, sharedTripId: true } } },
    });
    const sharedGroup = cr?.carRequest?.sharedTripId ?? null;
    // B-R8 + Phase 2C: busy = absence, overlapping APPROVED/IN_PROGRESS booking
    // (ETA/delay stretch included), any other live trip (even non-overlapping),
    // or a ride still out. Same shared/convoy group is exempt from the live rule.
    const liveAssignments = await this.prisma.carAssignment.findMany({
      where: {
        driverId: { not: null },
        releasedAt: null,
        driverBackAtOfficeAt: null,
        request: {
          status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] },
          id: { not: payload.requestId },
        },
      },
      select: { driverId: true, request: { select: { carRequest: { select: { sharedTripId: true } } } } },
    });
    const busyDriverIds = cr?.carRequest
      ? [
          // planned absence during the trip window
          ...(await this.prisma.driverAbsence.findMany({
            where: { status: 'ACTIVE', startsAt: { lt: cr.carRequest.endDate }, endsAt: { gt: cr.carRequest.startDate } },
            select: { driverId: true },
          })).map((x) => x.driverId),
          // Phase 2C: any other live trip of this driver — subsumes the old
          // window-overlap query because a live trip blocks even when future
          // (same shared/convoy group exempt)
          ...liveAssignments
            .filter((x: any) => !(sharedGroup && x.request?.carRequest?.sharedTripId === sharedGroup))
            .map((x: any) => x.driverId),
          // still out on a ride nobody closed — its window is in the past, so the
          // overlap query above cannot see it
          ...(await this.prisma.carAssignment.findMany({
            where: { ...outOnRoadWhere, requestId: { not: payload.requestId } },
            select: { driverId: true },
          })).map((x) => x.driverId),
          // Plan §23: old driver of a swap is still bringing the old car back
          ...(await openReturnLegDriverIds(this.prisma)),
          // a driver out on an OPEN ferry trip cannot take a car trip
          ...(await openFerryDriverIds(this.prisma)),
        ].filter(Boolean)
      : [];
    const drivers = await this.prisma.driver.findMany({
      // same future-booking rule as vehicles: ON_TRIP includes drivers booked for a
      // LATER window; busyDriverIds excludes only genuine window overlaps. ON_LEAVE / INACTIVE stay excluded.
      where: { status: { in: ['AVAILABLE', 'ON_TRIP'] }, ...(busyDriverIds.length ? { id: { notIn: busyDriverIds as string[] } } : {}) },
      orderBy: { name: 'asc' },
      take: 8,
      select: { id: true, name: true },
    });
    await this.telegram.sendRaw(chatId, fillTemplate(tpl.assignPickDriverTitle, { doc: escapeHtml(request.docNumber) }), {
      reply_markup: {
        inline_keyboard: [
          ...drivers.map((d) => [{ text: d.name, callback_data: `wfa:pd:${this.newToken({ requestId: payload.requestId, vehicleId: payload.vehicleId, driverId: d.id })}` }]),
          [{ text: tpl.assignNoDriverButton, callback_data: `wfa:pd:${this.newToken({ requestId: payload.requestId, vehicleId: payload.vehicleId, driverId: '-' })}` }],
        ],
      },
    });
    await this.telegram.answer(callbackId, tpl.assignPickDriverToast);
  }

  /** Driver chosen (token → ids) → run the real assign() (overlap checks + driver message) and paint the result. */
  private async actPickDriver(
    token: string,
    chatId: string,
    callbackId: string,
    actor: { userId: string; username: string },
  ) {
    const tpl = await this.tpl();
    if (!actor?.userId || !(await this.permissions.forUser(actor.userId)).includes('cars.assign')) {
      await this.telegram.answer(callbackId, tpl.assignNoPermission);
      return;
    }
    const payload = this.pickTokens.get(token);
    if (!payload?.vehicleId) {
      await this.telegram.answer(callbackId, tpl.assignBtnExpired);
      return;
    }
    const request = await this.prisma.requestDocument.findUnique({ where: { id: payload.requestId }, select: { docNumber: true } });
    if (!request) {
      await this.telegram.answer(callbackId, tpl.assignRequestNotFoundShort);
      return;
    }
    const driverId = payload.driverId ?? '-';
    const driverName = driverId === '-' ? '' : ((await this.prisma.driver.findUnique({ where: { id: driverId }, select: { name: true } }))?.name ?? '');
    const stamp = yangonClock(new Date());
    try {
      await this.cars.assign(payload.requestId, { vehicleId: payload.vehicleId, driverId: driverId === '-' ? undefined : driverId }, actor as never);
      this.pickTokens.delete(token); // one-shot — a second tap must not double-assign

      const who = driverName ? `\n👤 ${escapeHtml(driverName)}` : '';
      await this.telegram.editCallbackMessage(chatId, callbackId, fillTemplate(tpl.assignAssignedCard, {
        doc: escapeHtml(request.docNumber), who, by: escapeHtml(actor.username), time: stamp,
      }));
      await this.telegram.answer(callbackId, tpl.assignAssignedToast);
    } catch (e) {
      await this.telegram.editCallbackMessage(chatId, callbackId, fillTemplate(tpl.assignFailedCard, {
        error: escapeHtml((e as Error).message || 'Assign failed'),
      }));
      await this.telegram.answer(callbackId, tpl.assignFailedToast);
    }
  }

  // ============================================================ /car — conversational request form

  /** TTL for an open /car conversation + auto-clean of unfinished cards. */
  private static readonly CAR_TTL_MS = 30 * 60 * 1000;
  private static readonly CAR_CANCEL_TTL_MS = 5 * 60 * 1000;
  private carTtlMsCache = TelegramCarActionsService.CAR_TTL_MS;
  private sweepTimer?: NodeJS.Timeout;
  /** One /car form draft — every field optional until Submit validates. */
  /**
   * Pending /car form drafts per chat. New requests use the staged wizard
   * (Date → Start → End → Passenger); return trips keep the compact card.
   */
  private pendingCarRequests = new Map<string, { draft: Record<string, string | number | undefined>; at: number }>();

  /** Live /car draft for a chat — undefined when missing OR older than the TTL. */
  private liveCarDraft(chatId: string): { draft: Record<string, string | number | undefined>; at: number } | undefined {
    const entry = this.pendingCarRequests.get(chatId);
    if (!entry) return undefined;
    if (Date.now() - entry.at > this.carTtlMsCache) {
      this.pendingCarRequests.delete(chatId);
      this.carCardMessages.delete(chatId);
      return undefined;
    }
    return entry;
  }

  /** TTL from settings (`telegram.car_form_ttl_minutes`, 5–120) or 30 min. */
  private async carFormTtlMs(): Promise<number> {
    try {
      const row = await this.prisma.systemSetting.findUnique({ where: { key: 'telegram.car_form_ttl_minutes' } });
      const mins = Number(String(row?.value ?? '').replace(/^"|"$/g, ''));
      if (Number.isFinite(mins) && mins >= 5 && mins <= 120) {
        this.carTtlMsCache = Math.round(mins * 60 * 1000);
      }
    } catch { /* keep the 30-min default */ }
    return this.carTtlMsCache;
  }

  // ------------------------------------------------------------ /car wizard helpers
  private static hhmmLabelStatic(hhmm: unknown): string {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm ?? '').trim());
    if (!m) return String(hhmm ?? '');
    const hh = Number(m[1]); const mm = m[2];
    const ampm = hh >= 12 ? 'PM' : 'AM';
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}:${mm} ${ampm}`;
  }

  private static wizardStepStatic(draft: Record<string, string | number | undefined>): 'DATE' | 'START' | 'END' | 'PASSENGER' | 'READY' {
    if (!draft.wDate) return 'DATE';
    if (!draft.wStart) return 'START';
    if (draft.returnTrip === 1) {
      // Return trips hide the END step: the ETA is auto-filled from Start and
      // only reopened (END) when the rider taps [✏️ ပြန်ရောက်ချိန် ပြောင်းမယ်].
      if (draft.etaEdit === 1) return 'END';
      if (!draft.wEnd) return 'START';
      if (!draft.wPax) return 'PASSENGER';
      return 'READY';
    }
    if (!draft.wEnd) return 'END';
    if (!draft.wPax) return 'PASSENGER';
    return 'READY';
  }

  /** Return wizard: End = Start + 2h (max 17:30), snapped to the END-button grid. */
  private static applyReturnAutoEndStatic(draft: Record<string, string | number | undefined>): void {
    if (draft.isWizard !== 1 || draft.returnTrip !== 1 || !draft.wDate || !draft.wStart) return;
    const endHhmm = returnAutoEndHhmmStatic(String(draft.wStart));
    if (!endHhmm) {
      delete draft.wEnd; delete draft.end;
      return;
    }
    draft.wEnd = endHhmm;
    draft.end = `${draft.wDate} ${endHhmm}`;
    draft.slot = 'CUSTOM_HOURS';
  }

  private static clearWizardFieldsStatic(draft: Record<string, string | number | undefined>): void {
    delete draft.isWizard; delete draft.wDate; delete draft.wStart; delete draft.wEnd; delete draft.wPax;
    delete draft.etaManual; delete draft.etaEdit;
  }

  /** Keep the wizard fields in step with values typed through handleCarText. */
  private static syncWizardFromDraft(draft: Record<string, string | number | undefined>): void {
    if (draft.isWizard !== 1) return;
    const prevStartKey = `${draft.wDate ?? ''}|${draft.wStart ?? ''}`;
    const startRaw = typeof draft.start === 'string' ? draft.start : '';
    const startIso = startRaw ? parseCarDateStatic(startRaw) : null;
    if (startIso) {
      const d = new Date(new Date(startIso).getTime() + 6.5 * 3600 * 1000);
      const p2 = (n: number) => String(n).padStart(2, '0');
      draft.wDate = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
      draft.wStart = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
    }
    // Return trip: a new Start always re-derives the auto ETA (a manual ETA is
    // cleared by a Start change); other field answers keep the rider's ETA.
    if (draft.returnTrip === 1 && draft.wStart) {
      const newStartKey = `${draft.wDate ?? ''}|${draft.wStart ?? ''}`;
      if (newStartKey !== prevStartKey) {
        delete draft.etaManual; delete draft.etaEdit;
      }
      if (draft.etaManual !== 1) TelegramCarActionsService.applyReturnAutoEndStatic(draft);
    }
    const endRaw = typeof draft.end === 'string' ? draft.end : '';
    const endIso = endRaw ? parseCarDateStatic(endRaw) : null;
    if (endIso) {
      const d = new Date(new Date(endIso).getTime() + 6.5 * 3600 * 1000);
      const p2 = (n: number) => String(n).padStart(2, '0');
      if (!draft.wDate) draft.wDate = `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
      draft.wEnd = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
      draft.slot = 'CUSTOM_HOURS';
      if (!draft.start) draft.start = `${draft.wDate} ${draft.wEnd}`;
    }
    if (typeof draft.passengers === 'number' && draft.passengers >= 1) draft.wPax = draft.passengers;
    if (draft.wPax) draft.passengers = draft.wPax;
  }

  private static wizardDateLabelStatic(draft: Record<string, string | number | undefined>, tpl: DriverTemplates): string {
    const ymd = String(draft.wDate ?? '');
    const day = weekDaysStatic(Date.now(), tpl).find((d) => d.ymd === ymd);
    if (day) return day.text;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
    return m ? `${Number(m[3])}/${Number(m[2])}` : ymd;
  }

  /** Dates that still have at least one valid Start slot today/this week. */
  private static availableWeekDaysStatic(nowMs: number, tpl: DriverTemplates = DEFAULT_DRIVER_TEMPLATES) {
    return weekDaysStatic(nowMs, tpl).filter((d) =>
      dayTimeSlotsStatic(d.ymd, nowMs).some((s) => dayEndTimeSlotsStatic(d.ymd, s.hhmm, nowMs).length > 0),
    );
  }

  /** Start slots that leave room for an End later the same day (≤17:30). */
  private static wizardStartSlotsStatic(ymd: string, nowMs: number) {
    return dayTimeSlotsStatic(ymd, nowMs).filter((s) => dayEndTimeSlotsStatic(ymd, s.hhmm, nowMs).length > 0);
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
    await this.tpl();
    await this.carFormTtlMs();
    const user = await this.boundUser(chatId);
    if (!user) {
      await this.telegram.sendRaw(chatId, (await this.tpl()).notLinkedAccount);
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
      draft.isWizard = 1; // New Car Request opens the staged wizard at DATE
    } else draft.choose = 1; // chooser stage — see renderChooserCard/carKeyboard
    // a fresh /car always supersedes the old card(s), so only one live card stays
    // in the chat and abandoned cards are cleaned immediately.
    await this.supersedeOpenCards(chatId);
    this.pendingCarRequests.set(chatId, { draft, at: Date.now() });
    this.carCardMessages.delete(chatId);
    this.sweepCarDrafts();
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
    await this.tpl();
    await this.carFormTtlMs();
    if (Date.now() - entry.at > this.carTtlMsCache) {
      this.pendingCarRequests.delete(chatId);
      await this.markCardForCleanup(chatId);
      await this.sendRawCard(chatId, (await this.tpl()).carFormExpired, {
        keyboard: 'none',
      });
      this.carCardMessages.delete(chatId); // conversation over — next /car posts a FRESH card
      return;
    }
    if (text === '/cancel') {
      this.pendingCarRequests.delete(chatId);
      await this.setCardStatus(chatId, 'CANCELLED');
      // repaint the live card as the notice with no buttons, so the old form
      // keyboard cannot be tapped into a second "cancelled" round
      await this.sendRawCard(chatId, (await this.tpl()).carCancelledText, {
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
        delete entry.draft.start; delete entry.draft.end; delete entry.draft.slot; delete entry.draft.passengers;
        TelegramCarActionsService.clearWizardFieldsStatic(entry.draft);
        entry.draft.isWizard = 1;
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
        const tShort = parseTimeShorthandStatic(line);
        if (tShort) {
          const datePart = String(entry.draft.start ?? '').split(' ')[0] || TelegramCarActionsService.todayYangonStatic();
          entry.draft.start = `${datePart} ${tShort.time}`;
          TelegramCarActionsService.ensureEndAfterStart(entry.draft);
          if (tShort.pax != null) entry.draft.passengers = tShort.pax;
          if (tShort.pickup) this.applyReturnPickup(entry.draft, tShort.pickup);
          TelegramCarActionsService.syncWizardFromDraft(entry.draft);
          continue;
        }
        if (parseCarDateStatic(line)) {
          await this.applyBareDate(entry.draft, line);
          TelegramCarActionsService.syncWizardFromDraft(entry.draft);
          continue;
        }
        if (!entry.draft.destination) {
          await this.setCarField(entry.draft, 'destination', line);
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
          await this.setCarField(entry.draft, 'pickup', line);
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
        if (parseCarDateStatic(line)) {
          await this.applyBareDate(entry.draft, line);
          TelegramCarActionsService.syncWizardFromDraft(entry.draft);
          continue;
        }
        // "1:30 PM / 3 / Fortune Office" — the colon is the TIME separator;
        // one line = time (+pax +pickup)
        const tShort2 = parseTimeShorthandStatic(line);
        if (tShort2) {
          const datePart = String(entry.draft.start ?? '').split(' ')[0] || TelegramCarActionsService.todayYangonStatic();
          entry.draft.start = `${datePart} ${tShort2.time}`;
          TelegramCarActionsService.ensureEndAfterStart(entry.draft);
          if (tShort2.pax != null) entry.draft.passengers = tShort2.pax;
          if (tShort2.pickup) this.applyReturnPickup(entry.draft, tShort2.pickup);
          TelegramCarActionsService.syncWizardFromDraft(entry.draft);
          continue;
        }
        unknownKeys.push(key);
        continue;
      }
      const warning = await this.setCarField(entry.draft, field.key, value);
      TelegramCarActionsService.syncWizardFromDraft(entry.draft);
      if (warning) fieldWarnings.push(warning);
    }

    if (unknownKeys.length > 0) {
      await this.telegram.sendRaw(
        chatId,
        fillTemplate((await this.tpl()).carUnknownFields, {
          keys: escapeHtml(unknownKeys.join(', ')),
          fields: escapeHtml(TelegramCarActionsService.CAR_FIELDS.map((f) => f.aliases[0]).join(', ')),
        }),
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
  private async applyBareDate(draft: Record<string, string | number | undefined>, line: string): Promise<void> {
    const wizardEnd = draft.isWizard === 1 && !!draft.wStart && !draft.wEnd;
    const field = wizardEnd ? 'end' : draft.returnTrip === 1 ? 'start' : !(draft.slot === 'CUSTOM_HOURS' && draft.start) ? 'start' : 'end';
    await this.setCarField(draft, field, line);
    if (field === 'start') TelegramCarActionsService.ensureEndAfterStart(draft);
  }

  /** Returns an optional warning line — silently ignored values were a UX trap. */
  private async setCarField(draft: Record<string, unknown>, key: string, value: string): Promise<string | undefined> {
    const tpl = await this.tpl();
    const v = value.trim();
    const empty = v === '' || v === '-' || v === '/skip';
    switch (key) {
      case 'destination':
      case 'purpose':
      case 'notes':
        if (empty) delete draft[key];
        else draft[key] = v;
        break;
      case 'pickup':
        if (draft.returnTrip === 1) this.applyReturnPickup(draft, empty ? '' : v);
        else if (empty) delete draft.pickup;
        else draft.pickup = v;
        break;
      case 'start':
      case 'end': {
        if (empty) {
          delete draft[key];
          break;
        }
        const parsed = parseCarDateStatic(v);
        if (parsed) {
          draft[key] = v; // keep the human-readable value; ISO derived at submit
          if (key === 'end' && draft.returnTrip === 1 && draft.isWizard === 1) draft.etaManual = 1;
        } else if (/^\d{1,2}[/.]\d{1,2}([/.]\d{2,4})?$/.test(v.replace(/\s+.*$/, ''))) {
          draft[key] = v; // d/m[/y] shape — parseCarDateStatic's day-first fallback reads it
        } else {
          // "3:30 PM" (12h/24h, optional "/ pax") — rewrites only the TIME, keeps
          // the day already on the field (return trips prefill TODAY)
          const tShort = parseTimeShorthandStatic(v);
          if (tShort) {
            const datePart = String(draft[key] ?? '').split(' ')[0] || TelegramCarActionsService.todayYangonStatic();
            draft[key] = `${datePart} ${tShort.time}`;
            TelegramCarActionsService.ensureEndAfterStart(draft);
            if (tShort.pax != null) draft.passengers = tShort.pax;
            if (tShort.pickup) this.applyReturnPickup(draft as Record<string, unknown>, tShort.pickup);
            break;
          }
          return fillTemplate(tpl.carWarnDateUnknown, { field: key === 'start' ? 'ထွက်မယ့်အချိန်' : 'ပြန်ရောက်မည့်အချိန်' });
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
        else return tpl.carWarnPax;
        break;
      }
    }
    return undefined;
  }

  /** "Heading back to Head Office": one tap on the card (or a bare "ပြန်မယ်")
   *  fills Destination = Head Office and prefills Pickup from where the user's
   *  last/current trip actually went (elsewhere → that place; unknown → blank).
   *  Used by wfa:carback and the bare-intent reading in handleCarText.
   *  The caller clears any legacy time fields and opens the staged wizard at DATE. */
  private async prefillReturnTrip(draft: Record<string, string | number | undefined>, chatId: string): Promise<void> {
    draft.destination = 'Head Office';
    draft.returnTrip = 1; // the rider is AT the pickup point — Start means "car comes to fetch me"
    delete draft.pickup; // stale value from a previous draft must not survive
    delete draft.notes;
    delete draft.pickupAuto; delete draft.pickupAutoFrom;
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
      draft.pickupAuto = 1; // auto-filled from an old trip — show the update reminder
      draft.pickupAutoFrom = lastDest.trim();
      draft.notes = TelegramCarActionsService.returnTripNote(lastDest.trim());
    } else {
      draft.notes = TelegramCarActionsService.returnTripNote();
    }
  }

  /** Keep End (ETA) ahead of Start. Any Start rewrite (shorthand, quick-time,
   *  typed date) can leave the prefilled ETA in the past — e.g. fetch moved from
   *  11:30 to 15:30 while ETA stayed 13:30 → "endDate must be after startDate"
   *  on submit. A violated ETA silently moves to Start +2h. */
  private static ensureEndAfterStart(draft: Record<string, unknown>): void {
    if (draft.slot !== 'CUSTOM_HOURS') return;
    const startIso = parseCarDateStatic(String(draft.start ?? ''));
    if (!startIso) return;
    const endIso = draft.end != null ? parseCarDateStatic(String(draft.end)) : null;
    if (endIso && new Date(endIso).getTime() <= new Date(startIso).getTime()) {
      // Start+2h as a Yangon wall-clock string (shortYangonStatic expects a
      // PRE-SHIFTED timestamp, so pre-shift here too)
      draft.end = TelegramCarActionsService.shortYangonStatic(new Date(new Date(startIso).getTime() + 2 * 3600 * 1000 + 6.5 * 3600 * 1000));
    }
  }

  /** Burmese admin note for a return-trip draft, kept in step with the pickup. */
  private static returnTripNote(pickup?: string): string {
    const place = (pickup ?? '').trim();
    return place ? `ရုံးချုပ်ပြန် — ${place} မှ ပြန်တက်ရန်` : 'ရုံးချုပ်ပြန်';
  }

  /** Set or clear the fetch-place on a return draft and keep the admin note in step. */
  private applyReturnPickup(draft: Record<string, unknown>, pickup: string): void {
    const place = pickup.trim();
    if (place) draft.pickup = place;
    else delete draft.pickup;
    // the rider edited/cleared the pickup — it is no longer the auto prefill
    delete draft.pickupAuto; delete draft.pickupAutoFrom;
    if (draft.returnTrip === 1) draft.notes = TelegramCarActionsService.returnTripNote(place);
  }

  /** [🆕 အသစ်တောင်းခံမယ်] (chooser / return mini-card) — open the FULL /car form
   *  with a fresh draft (NOT via handleCarCommand — that would re-show the chooser). */
  private async actCarNew(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    entry.at = Date.now();
    entry.draft = { isWizard: 1 }; // staged Date → Start → End → Passenger, no auto defaults
    await this.telegram.answer(callbackId, (await this.tpl()).carToastNewForm);
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** [↩️ ရုံးချုပ်ပြန်] on the card — instant return-trip draft. */
  private async actCarBack(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    entry.at = Date.now();
    await this.prefillReturnTrip(entry.draft, chatId);
    delete entry.draft.start; delete entry.draft.end; delete entry.draft.slot; delete entry.draft.passengers;
    TelegramCarActionsService.clearWizardFieldsStatic(entry.draft);
    entry.draft.isWizard = 1;
    await this.telegram.answer(callbackId, (await this.tpl()).carToastReturnReady);
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Slot chosen via the card's inline buttons. */
  private async actCarSlot(slot: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    entry.at = Date.now();
    entry.draft.slot = slot;
    await this.telegram.answer(callbackId, (await this.tpl()).carToastSlotUpdated);
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Day button — sets the date on Start and keeps the chosen time. */
  private async actCarDay(ymd: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    const tpl = await this.tpl();
    if (entry.draft.isWizard === 1) {
      const avail = TelegramCarActionsService.availableWeekDaysStatic(Date.now(), tpl).find((d) => d.ymd === ymd);
      if (!avail) {
        await this.telegram.answer(callbackId, tpl.carToastBadDay);
        return;
      }
      entry.at = Date.now();
      entry.draft.wDate = avail.ymd;
      delete entry.draft.wStart; delete entry.draft.wEnd; delete entry.draft.wPax;
      delete entry.draft.start; delete entry.draft.end; delete entry.draft.passengers; delete entry.draft.slot;
      await this.telegram.answer(callbackId, fillTemplate(tpl.carDayToast, { day: avail.text }));
      await this.sendRawCard(chatId, this.renderCarCard(chatId));
      return;
    }
    const day = weekDaysStatic(Date.now(), tpl).find((d) => d.ymd === ymd);
    if (!day) {
      await this.telegram.answer(callbackId, tpl.carToastBadDay);
      return;
    }
    entry.at = Date.now();
    const cur = typeof entry.draft.start === 'string' ? parseCarDateStatic(entry.draft.start) : null;
    const time = cur ? TelegramCarActionsService.yangonTimeLabelStatic(cur) : '09:00';
    entry.draft.start = `${day.ymd} ${time}`;
    if (entry.draft.returnTrip === 1) entry.draft.wDate = day.ymd;
    TelegramCarActionsService.ensureEndAfterStart(entry.draft);
    const warn = TelegramCarActionsService.startTimeWarningStatic(parseCarDateStatic(entry.draft.start), Date.now(), tpl);
    await this.telegram.answer(callbackId, warn ?? fillTemplate(tpl.carDayToast, { day: day.text }));
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Passenger button — one tap for 1–4 (more via typed "Passengers: 6"). */
  private async actCarPax(raw: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    const n = Number.parseInt(raw, 10);
    if (!Number.isFinite(n) || n < 1 || n > 60) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastNoPax);
      return;
    }
    entry.at = Date.now();
    entry.draft.passengers = n;
    if (entry.draft.isWizard === 1) entry.draft.wPax = n;
    await this.telegram.answer(callbackId, fillTemplate((await this.tpl()).carToastPax, { n }));
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Quick-pick time tapped on the card — fills Start (Yangon today/tomorrow). */
  private async actCarQuickTime(raw: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    const tpl = await this.tpl();
    if (entry.draft.isWizard === 1) {
      await this.actWizardStart(raw, entry, chatId, callbackId, tpl);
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
    const curIso = parseCarDateStatic(String(entry.draft.start ?? ''));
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
    const warn = TelegramCarActionsService.startTimeWarningStatic(parseCarDateStatic(label), Date.now(), tpl);
    await this.telegram.answer(callbackId, warn ?? fillTemplate(tpl.carToastStart, { label }));
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Wizard START stage: validate a Start slot and move to END. */
  private async actWizardStart(
    raw: string,
    entry: { draft: Record<string, string | number | undefined>; at: number },
    chatId: string,
    callbackId: string,
    tpl: DriverTemplates,
  ): Promise<void> {
    const draft = entry.draft;
    const [ymd, hhmmRaw] = String(raw ?? '').split('|');
    const hhmm = String(hhmmRaw ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || ymd !== String(draft.wDate ?? '') || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) {
      await this.telegram.answer(callbackId, tpl.carToastBadDay);
      return;
    }
    const iso = parseCarDateStatic(`${ymd} ${hhmm}`);
    if (!iso || new Date(iso).getTime() < Date.now()) {
      await this.telegram.answer(callbackId, tpl.carWarnPastTime);
      return;
    }
    if (dayEndTimeSlotsStatic(ymd, hhmm, Date.now()).length === 0) {
      await this.telegram.answer(callbackId, tpl.carWarnStartTooLate);
      return;
    }
    const retEnd = draft.returnTrip === 1 ? returnAutoEndHhmmStatic(hhmm) : null;
    if (draft.returnTrip === 1 && !retEnd) {
      await this.telegram.answer(callbackId, tpl.carWarnStartTooLate);
      return;
    }
    entry.at = Date.now();
    draft.wDate = ymd;
    draft.wStart = hhmm;
    delete draft.wEnd; delete draft.wPax;
    delete draft.end; delete draft.passengers; delete draft.slot;
    delete draft.etaManual; delete draft.etaEdit;
    draft.start = `${ymd} ${hhmm}`;
    if (draft.returnTrip === 1 && retEnd) {
      // Return trips skip the END step: ETA = Start + 2h (max 17:30)
      draft.wEnd = retEnd;
      draft.end = `${ymd} ${retEnd}`;
      draft.slot = 'CUSTOM_HOURS';
    }
    await this.telegram.answer(callbackId, fillTemplate(tpl.carToastStart, { label: TelegramCarActionsService.hhmmLabelStatic(hhmm) }));
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Wizard END stage: End must be after Start and no later than 17:30. */
  private async actCarEnd(raw: string, chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    const tpl = await this.tpl();
    const draft = entry.draft;
    if (draft.isWizard !== 1 || !draft.wDate || !draft.wStart) {
      await this.telegram.answer(callbackId, tpl.carToastNothingToUndo);
      return;
    }
    const [ymd, hhmmRaw] = String(raw ?? '').split('|');
    const hhmm = String(hhmmRaw ?? '').trim();
    const startMin = Number(String(draft.wStart).slice(0, 2)) * 60 + Number(String(draft.wStart).slice(3, 5));
    const endMin = /^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm) ? Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)) : NaN;
    if (ymd !== String(draft.wDate) || !Number.isFinite(endMin)) {
      await this.telegram.answer(callbackId, tpl.carToastBadDay);
      return;
    }
    if (endMin <= startMin) {
      await this.telegram.answer(callbackId, tpl.carReqEnd);
      return;
    }
    if (endMin > 17 * 60 + 30) {
      await this.telegram.answer(callbackId, tpl.carWarnAfterClose);
      return;
    }
    const iso = parseCarDateStatic(`${ymd} ${hhmm}`);
    if (!iso || new Date(iso).getTime() <= Date.now()) {
      await this.telegram.answer(callbackId, tpl.carWarnPastTime);
      return;
    }
    entry.at = Date.now();
    draft.wEnd = hhmm;
    // Return wizard: END is only reached from the READY card's [✏️ ပြောင်းမယ်]
    // button — keep the already-chosen passengers and go straight back to READY.
    const keepPax = draft.returnTrip === 1 && draft.etaEdit === 1;
    if (draft.returnTrip === 1) {
      draft.etaManual = 1;
      delete draft.etaEdit;
    }
    if (!keepPax) { delete draft.wPax; delete draft.passengers; }
    draft.end = `${ymd} ${hhmm}`;
    draft.slot = 'CUSTOM_HOURS';
    await this.telegram.answer(callbackId, fillTemplate(tpl.carToastEnd, { end: TelegramCarActionsService.hhmmLabelStatic(hhmm) }));
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** [✏️ ပြန်ရောက်ချိန် ပြောင်းမယ်] on the return READY card — reopen the END
   *  slot buttons; the saved pax is kept and the card returns to READY after a pick. */
  private async actCarEtaEdit(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    const tpl = await this.tpl();
    const draft = entry.draft;
    if (draft.isWizard !== 1 || draft.returnTrip !== 1 || !draft.wStart || !draft.wEnd) {
      await this.telegram.answer(callbackId, tpl.carToastNothingToUndo);
      return;
    }
    entry.at = Date.now();
    draft.etaEdit = 1;
    await this.telegram.answer(callbackId, fillTemplate(tpl.carToastEnd, { end: TelegramCarActionsService.hhmmLabelStatic(draft.wEnd) }));
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** Undo one wizard selection and show that stage's choices again. */
  private async actCarUndo(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    const tpl = await this.tpl();
    const draft = entry.draft;
    if (draft.isWizard !== 1) {
      await this.telegram.answer(callbackId, tpl.carToastNothingToUndo);
      return;
    }
    const step = TelegramCarActionsService.wizardStepStatic(draft);
    if (step === 'DATE') {
      await this.telegram.answer(callbackId, tpl.carToastNothingToUndo);
      return;
    }
    entry.at = Date.now();
    if (draft.returnTrip === 1) {
      // Return wizard: DATE → START → PASSENGER → READY (END is hidden).
      if (step === 'END') {
        delete draft.etaEdit; // leave the ETA picker without changing the ETA
      } else if (step === 'READY') {
        delete draft.wPax; delete draft.passengers;
      } else if (step === 'PASSENGER') {
        delete draft.wStart; delete draft.wEnd; delete draft.wPax;
        delete draft.start; delete draft.end; delete draft.passengers; delete draft.slot;
        delete draft.etaManual; delete draft.etaEdit;
      } else if (step === 'START') {
        delete draft.wDate; delete draft.wStart; delete draft.wEnd; delete draft.wPax;
        delete draft.start; delete draft.end; delete draft.passengers; delete draft.slot;
        delete draft.etaManual; delete draft.etaEdit;
      }
    } else if (step === 'READY') {
      delete draft.wPax; delete draft.passengers;
    } else if (step === 'PASSENGER') {
      delete draft.wEnd; delete draft.wPax; delete draft.end; delete draft.passengers; delete draft.slot;
    } else if (step === 'END') {
      delete draft.wStart; delete draft.wEnd; delete draft.wPax;
      delete draft.start; delete draft.end; delete draft.passengers; delete draft.slot;
    } else if (step === 'START') {
      delete draft.wDate; delete draft.wStart; delete draft.wEnd; delete draft.wPax;
      delete draft.start; delete draft.end; delete draft.passengers; delete draft.slot;
    }
    await this.telegram.answer(callbackId, tpl.carToastUndone);
    await this.sendRawCard(chatId, this.renderCarCard(chatId));
  }

  /** ✅ Submit — validate, create + submit as the bound user, confirm. */
  private async actCarSubmit(chatId: string, callbackId: string): Promise<void> {
    const entry = this.liveCarDraft(chatId);
    if (!entry) {
      await this.telegram.answer(callbackId, (await this.tpl()).carToastExpired);
      return;
    }
    const user = await this.boundUser(chatId);
    if (!user) {
      this.pendingCarRequests.delete(chatId);
      await this.telegram.answer(callbackId, (await this.tpl()).toastNotAuthorized);
      return;
    }
    const tpl = await this.tpl();
    const draft = entry.draft as Record<string, string | number | undefined>;
    const str = (k: string): string | undefined => (typeof draft[k] === 'string' ? (draft[k] as string) : undefined);
    const num = (k: string): number | undefined => (typeof draft[k] === 'number' ? (draft[k] as number) : undefined);
    const problems: string[] = [];
    const destination = str('destination');
    if (!destination || destination.trim().length < 2) problems.push(tpl.carReqDestination);
    const startRaw = str('start');
    const startIso = startRaw ? parseCarDateStatic(startRaw) : null;
    if (!startIso) problems.push(tpl.carReqStart);
    if (draft.isWizard === 1 && typeof draft.passengers !== 'number') problems.push(tpl.carReqPax);
    let endIso: string | null = null;
    if (draft.isWizard === 1 || draft.slot === 'CUSTOM_HOURS') {
      const endRaw = str('end');
      endIso = endRaw ? parseCarDateStatic(endRaw) : null;
      if (!endIso) problems.push(tpl.carReqEnd);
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
    if (startIso && endIso && new Date(endIso).getTime() <= new Date(startIso).getTime()) {
      if (!problems.includes(tpl.carReqEnd)) problems.push(tpl.carReqEnd);
    }
    if (
      (endIso && new Date(endIso).getTime() <= Date.now()) ||
      (startIso && new Date(startIso).getTime() < Date.now())
    ) {
      problems.push(tpl.carReqPast);
    }
    if (problems.length > 0) {
      await this.telegram.answer(callbackId, tpl.carToastNeedMore);
      await this.sendRawCard(chatId, `${problems.map((p) => `• ${p}`).join('\n')}\n\n${this.renderCarCard(chatId)}`);
      return;
    }

    // a double-tap (or a re-delivered callback) used to run create+submit twice —
    // two live callbacks both saw an empty draft.createdId and wrote two documents
    // for one trip. One submit at a time per chat; a tap while it runs is a toast.
    if (entry.draft.submitting) {
      await this.telegram.answer(callbackId, tpl.carToastSubmitting);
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
      await this.setCardStatus(chatId, 'SUBMITTED');
      await this.telegram.answer(callbackId, tpl.carToastSubmitted);
      // retire the live form card IN PLACE as the success card: its slot/time/
      // Submit buttons must not survive a submitted request (a later tap only
      // bounced "Expired", leaving a dead form sitting in the chat). Only the
      // "Open in AMS" row remains.
      const openMarkup = await this.openInAmsRow(`/requests/${draftId}`);
      await this.sendRawCard(
        chatId,
        fillTemplate(tpl.carSubmittedText, { doc: escapeHtml(docNumber ?? draftId) }),
        { keyboard: openMarkup ?? 'none' },
      );
      // the conversation is OVER — forget the card id too, or the NEXT /car
      // would silently EDIT this scroll-away message instead of posting a fresh
      // card at the bottom (looked like the bot ignoring the second request)
      this.carCardMessages.delete(chatId);
    } catch (e) {
      delete entry.draft.submitting; // let the rider fix the field and tap Submit again
      // creation/validation errors stay on the card; the conversation stays open for fixing
      await this.telegram.answer(callbackId, tpl.carToastSubmitFailed);
      await this.sendRawCard(chatId, `${fillTemplate(tpl.carSubmitError, { error: escapeHtml((e as Error).message || 'Submit failed') })}\n\n${this.renderCarCard(chatId)}`);
    }
  }

  private async actCarCancel(chatId: string, callbackId: string): Promise<void> {
    const tpl = await this.tpl();
    // a tap on the buttons of an ALREADY-cancelled card: acknowledge, send nothing.
    // Without this every later tap posted the notice again (with a fresh form
    // keyboard), which read as the request box coming back after Cancel.
    if (!this.pendingCarRequests.has(chatId)) {
      this.carCardMessages.delete(chatId);
      await this.telegram.answer(callbackId, tpl.carCancelAlreadyToast);
      return;
    }
    this.pendingCarRequests.delete(chatId);
    await this.setCardStatus(chatId, 'CANCELLED');
    await this.telegram.answer(callbackId, tpl.carCancelToast);
    // the tracked card is repainted IN PLACE as the notice, and its keyboard is
    // emptied — cancel must not leave Submit/slot buttons to bring a form back
    await this.sendRawCard(chatId, (await this.tpl()).carCancelledText, {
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
    if (draft.isWizard === 1) return this.renderWizardCard(draft);
    if (draft.returnTrip === 1) return this.renderReturnCard(draft);
    const tpl = this.tplCache;
    const sval = (k: string): string => (typeof draft[k] === 'string' ? (draft[k] as string) : '');
    const startRaw = sval('start');
    const endRaw = sval('end');
    const startIso = startRaw ? parseCarDateStatic(startRaw) : null;
    const endOk = endRaw ? parseCarDateStatic(endRaw) != null : false;
    const dayShort = TelegramCarActionsService.startDayShortStatic(draft);
    const dayEntry = weekDaysStatic(Date.now(), tpl).find((d) => d.short === dayShort);
    const dayLabel = dayEntry ? dayEntry.text : dayShort;
    const timeLabel = startIso ? TelegramCarActionsService.yangonTimeLabelStatic(startIso) : '';
    const startWarn = TelegramCarActionsService.startTimeWarningStatic(startIso, Date.now(), tpl);
    const endHint =
      draft.slot === 'HALF_DAY_AM' || draft.slot === 'HALF_DAY_PM'
        ? tpl.carCardEtaHintHalf
        : tpl.carCardEtaHintFull;
    const lines = [
      tpl.carCardTitle,
      '────────────────',
      draft.destination
        ? fillTemplate(tpl.carCardDestinationSet, { destination: escapeHtml(String(draft.destination)) })
        : tpl.carCardDestinationAsk,
      draft.pickup
        ? fillTemplate(tpl.carCardPickupSet, { pickup: escapeHtml(String(draft.pickup)) })
        : tpl.carCardPickupAsk,
      startIso
        ? `${fillTemplate(tpl.carCardDay, { day: escapeHtml(dayLabel) })}\n${fillTemplate(tpl.carCardTime, { time: escapeHtml(timeLabel) })}`
        : startRaw
          ? tpl.carCardTimeInvalid
          : tpl.carCardDateTimeAsk,
      ...(startWarn ? [startWarn] : []),
      fillTemplate(tpl.carCardPax, { pax: draft.passengers ?? 1 }),
      ...(draft.purpose ? [fillTemplate(tpl.carCardPurpose, { purpose: escapeHtml(String(draft.purpose)) })] : []),
      ...(draft.notes ? [fillTemplate(tpl.carCardNotes, { notes: escapeHtml(String(draft.notes)) })] : []),
      '────────────────',
      draft.slot === 'CUSTOM_HOURS'
        ? (endOk ? fillTemplate(tpl.carCardEtaCustomOk, { end: escapeHtml(endRaw) }) : tpl.carCardEtaCustomAsk)
        : endHint,
      tpl.carCardHint,
      tpl.carCardLateHint,
      tpl.carCardQuickHint,
    ];
    return lines.join('\n');
  }

  /** Staged New Car Request card: Date → Start → End → Passenger → Ready.
   *  Destination/Pickup stay chat-text fields (current code flow). */
  private renderWizardCard(draft: Record<string, string | number | undefined>): string {
    const tpl = this.tplCache;
    const step = TelegramCarActionsService.wizardStepStatic(draft);
    const lines = [
      draft.returnTrip === 1 ? tpl.carReturnWizardTitle : tpl.carCardTitle,
      '────────────────',
      draft.destination
        ? fillTemplate(tpl.carCardDestinationSet, { destination: escapeHtml(String(draft.destination)) })
        : tpl.carCardDestinationAsk,
      draft.pickup
        ? fillTemplate(tpl.carCardPickupSet, { pickup: escapeHtml(String(draft.pickup)) })
        : tpl.carCardPickupAsk,
    ];
    if (draft.returnTrip === 1 && draft.pickupAuto === 1) {
      lines.push(fillTemplate(tpl.carReturnPickupAutoNote, {
        last: escapeHtml(String(draft.pickupAutoFrom ?? draft.pickup ?? '')),
      }));
    }
    if (draft.wDate) lines.push(fillTemplate(tpl.carCardDay, { day: escapeHtml(TelegramCarActionsService.wizardDateLabelStatic(draft, tpl)) }));
    if (draft.wStart) lines.push(fillTemplate(tpl.carCardTime, { time: escapeHtml(TelegramCarActionsService.hhmmLabelStatic(draft.wStart)) }));
    if (draft.wEnd) lines.push(fillTemplate(tpl.carCardEnd, { end: escapeHtml(TelegramCarActionsService.hhmmLabelStatic(draft.wEnd)) }));
    if (draft.wPax) lines.push(fillTemplate(tpl.carCardPax, { pax: draft.wPax }));
    if (draft.purpose) lines.push(fillTemplate(tpl.carCardPurpose, { purpose: escapeHtml(String(draft.purpose)) }));
    if (draft.notes) lines.push(fillTemplate(tpl.carCardNotes, { notes: escapeHtml(String(draft.notes)) }));
    const prompt =
      step === 'DATE' ? tpl.carWizardDatePrompt
        : step === 'START' ? tpl.carWizardStartPrompt
          : step === 'END' ? tpl.carWizardEndPrompt
            : step === 'PASSENGER' ? tpl.carWizardPaxPrompt
              : tpl.carWizardReadyPrompt;
    lines.push('────────────────', prompt);
    return lines.join('\n');
  }

  /** The /car entry chooser: TWO flows, nothing else on screen. The forms only
   *  appear after the user picks (their requested UX — the full card was noise
   *  for someone who just wants the quick return trip). */
  private renderChooserCard(): string {
    const tpl = this.tplCache;
    return [tpl.carChooserTitle, '────────────────', tpl.carChooserReturn, tpl.carChooserNew].join('\n');
  }

  /** The compact return-trip card: exactly what a rider must answer — nothing else.
   *  Three rows (time, place, pax) + one ETA line + one hint. */
  private renderReturnCard(draft: Record<string, string | number | undefined>): string {
    const tpl = this.tplCache;
    const startRaw = typeof draft.start === 'string' ? draft.start : '';
    const startIso = startRaw ? parseCarDateStatic(startRaw) : null;
    const startWarn = TelegramCarActionsService.startTimeWarningStatic(startIso, Date.now(), tpl);
    const lines = [
      tpl.carReturnTitle,
      '────────────────',
      draft.start
        ? (startIso ? fillTemplate(tpl.carReturnTime, { start: escapeHtml(startRaw), dayLabel: TelegramCarActionsService.dayLabelStatic(startIso, tpl) }) : tpl.carReturnTimeInvalid)
        : tpl.carReturnTimeAsk,
      ...(startWarn ? [startWarn] : []),
      draft.pickup
        ? fillTemplate(tpl.carReturnPickup, { pickup: escapeHtml(String(draft.pickup)) })
        : tpl.carReturnPickupAsk,
      fillTemplate(tpl.carReturnPax, { pax: draft.passengers ?? 1 }),
    ];
    const endRaw = typeof draft.end === 'string' ? draft.end : '';
    if (endRaw && parseCarDateStatic(endRaw)) {
      lines.push(fillTemplate(tpl.carReturnEta, { eta: escapeHtml(endRaw) }));
    }
    lines.push('────────────────', tpl.carReturnWriteHint, tpl.carCardLateHint);
    return lines.join('\n');
  }

  /** Keyboard for the live card — quick Start times, slot shortcuts,
   *  [➕ ထပ်ဖြည့်မယ်] toggle and Submit/Cancel. */
  private carKeyboard(draft: Record<string, unknown>): { inline_keyboard: { text: string; callback_data: string }[][] } {
    const tpl = this.tplCache;
    const b = (text: string, data: string) => ({ text, callback_data: data });
    // chooser stage: the two flows + cancel — nothing else on screen
    if (draft.choose === 1) {
      return {
        inline_keyboard: [
          [b(tpl.carBtnReturn, 'wfa:carback')],
          [b(tpl.carBtnNew, 'wfa:carnew')],
          [b(tpl.btnCancel, 'wfa:carcancel')],
        ],
      };
    }
    if (draft.isWizard === 1) return this.wizardKeyboard(draft, tpl);
    // return form keeps the Day + time buttons; it hides the passenger row
    // and adds the [🆕] switch button
    const days = weekDaysStatic(Date.now(), tpl);
    const startIso = typeof draft.start === 'string' ? parseCarDateStatic(draft.start) : null;
    const startTime = startIso ? TelegramCarActionsService.yangonTimeLabelStatic(startIso) : '';
    const selectedYmd = startIso ? TelegramCarActionsService.yangonYmdStatic(startIso) : days[0].ymd;
    const dayBtn = (d: { ymd: string; short: string; text: string }) =>
      b(`${d.text}${d.ymd === selectedYmd ? ' ✓' : ''}`, `wfa:carday:${d.ymd}`);
    const dayRows = [days.slice(0, 4).map(dayBtn), days.slice(4).map(dayBtn)];
    // time buttons belong to the selected Day: 08:00–17:30 every 30 minutes,
    // past times hidden, ✓ on the chosen Start time
    const slotBtns = dayTimeSlotsStatic(selectedYmd, Date.now()).map((s) => {
      const isSel = !!startIso && startTime === s.hhmm;
      return b(`🕒 ${s.timeText}${isSel ? ' ✓' : ''}`, `wfa:carquick:${s.data}`);
    });
    const slotRows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (let i = 0; i < slotBtns.length; i += 4) slotRows.push(slotBtns.slice(i, i + 4));
    // return mode: Day buttons, times, then Submit/Cancel (no passenger row)
    if (draft.returnTrip === 1) {
      const dayPicked = !!draft.wDate;
      return {
        inline_keyboard: [
          ...(dayPicked ? [] : dayRows),
          ...slotRows,
          dayPicked
            ? [b(tpl.carBtnUndo, 'wfa:carundo'), b(tpl.carBtnNew, 'wfa:carnew')]
            : [b(tpl.carBtnNew, 'wfa:carnew')],
          [b(tpl.btnSubmit, 'wfa:carsubmit'), b(tpl.btnCancel, 'wfa:carcancel')],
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
        [b(tpl.btnSubmit, 'wfa:carsubmit'), b(tpl.btnCancel, 'wfa:carcancel')],
      ],
    };
  }

  /** Keyboard for the staged New Car Request: only the current stage's buttons. */
  private wizardKeyboard(
    draft: Record<string, unknown>,
    tpl: DriverTemplates,
  ): { inline_keyboard: { text: string; callback_data: string }[][] } {
    const b = (text: string, data: string) => ({ text, callback_data: data });
    const now = Date.now();
    const step = TelegramCarActionsService.wizardStepStatic(draft as Record<string, string | number | undefined>);
    const nav = [b(tpl.carBtnUndo, 'wfa:carundo'), b(tpl.btnCancel, 'wfa:carcancel')];
    if (step === 'DATE') {
      const days = TelegramCarActionsService.availableWeekDaysStatic(now, tpl);
      const dayBtns = days.map((d) => b(d.text, `wfa:carday:${d.ymd}`));
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < dayBtns.length; i += 4) rows.push(dayBtns.slice(i, i + 4));
      return { inline_keyboard: [...rows, [b(tpl.btnCancel, 'wfa:carcancel')]] };
    }
    if (step === 'START') {
      const slots = TelegramCarActionsService.wizardStartSlotsStatic(String(draft.wDate ?? ''), now)
        .map((s) => b(`🕒 ${s.timeText}`, `wfa:carquick:${s.data}`));
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < slots.length; i += 4) rows.push(slots.slice(i, i + 4));
      return { inline_keyboard: [...rows, nav] };
    }
    if (step === 'END') {
      const ends = dayEndTimeSlotsStatic(String(draft.wDate ?? ''), String(draft.wStart ?? ''), now)
        .map((s) => b(`🕒 ${s.timeText}${draft.returnTrip === 1 && draft.wEnd === s.hhmm ? ' ✓' : ''}`, `wfa:carend:${s.data}`));
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < ends.length; i += 4) rows.push(ends.slice(i, i + 4));
      return { inline_keyboard: [...rows, nav] };
    }
    if (step === 'PASSENGER') {
      const paxRow = [1, 2, 3, 4].map((n) => b(`👥 ${n}`, `wfa:carpax:${n}`));
      return { inline_keyboard: [paxRow, nav] };
    }
    return {
      inline_keyboard: [
        [b(tpl.btnSubmit, 'wfa:carsubmit')],
        ...(draft.returnTrip === 1 ? [[b(tpl.carBtnChangeEta, 'wfa:caretaedit')]] : []),
        nav,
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
      if (landed) {
        if (this.pendingCarRequests.has(chatId)) await this.touchTrackedCard(chatId, tracked);
        return;
      }
      this.carCardMessages.delete(chatId);
      await this.markCardSuperseded(chatId, tracked);
    }
    const extra = clearKeyboard ? {} : { reply_markup: keyboard };
    let sentId: number | undefined;
    const tel = this.telegram as unknown as {
      sendRawReturningId?: (c: string, t: string, e?: Record<string, unknown>) => Promise<number | undefined>;
    };
    if (typeof tel.sendRawReturningId === 'function') {
      sentId = await tel.sendRawReturningId(chatId, text, extra);
    } else {
      await this.telegram.sendRaw(chatId, text, extra);
    }
    if (sentId) {
      this.carCardMessages.set(chatId, sentId);
      if (this.pendingCarRequests.has(chatId)) {
        await this.trackCardOpen(chatId, sentId, this.pendingCarRequests.get(chatId)?.draft ?? {});
      }
    }
    if (this.carCardMessages.size > 500) this.carCardMessages.clear(); // bounded, like other state
  }

  /** Warning for the chosen Start: a past time, or a time after the 17:30
   *  office close. Shown at once on the card and as the tap toast. */
  private static startTimeWarningStatic(iso: string | null, nowMs: number, tpl: DriverTemplates = DEFAULT_DRIVER_TEMPLATES): string | null {
    if (!iso) return null;
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return null;
    if (t < nowMs) return tpl.carWarnPastTime;
    const d = new Date(t + 6.5 * 3600 * 1000);
    if (d.getUTCHours() * 60 + d.getUTCMinutes() > 17 * 60 + 30) {
      return tpl.carWarnAfterClose;
    }
    return null;
  }

  /** Seven Day buttons: today + the next 6 days, each with its date. */

  /** Short date "d/M" of the draft's Start in Yangon, or '' when unset/bad. */
  private static startDayShortStatic(draft: Record<string, unknown>): string {
    const raw = typeof draft.start === 'string' ? draft.start : '';
    const iso = raw ? parseCarDateStatic(raw) : null;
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
  private static dayLabelStatic(iso: string | null, tpl: DriverTemplates = DEFAULT_DRIVER_TEMPLATES): string {
    if (!iso) return '';
    const day = TelegramCarActionsService.shortYangonStatic(new Date(new Date(iso).getTime() + 6.5 * 3600 * 1000)).split(' ')[0];
    if (day === TelegramCarActionsService.todayYangonStatic()) return tpl.carDaySuffixToday;
    const tomorrow = TelegramCarActionsService.shortYangonStatic(new Date(yangonNow().getTime() + 24 * 3600 * 1000)).split(' ')[0];
    if (day === tomorrow) return tpl.carDaySuffixTomorrow;
    const entry = weekDaysStatic(Date.now(), tpl).find((d) => d.short === day);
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

  /** "YYYY-MM-DD HH:MM" / "DD/MM HH:MM" / "DD/MM/YYYY HHMM" → ISO (Yangon = +06:30, no DST).
   *  Static so field parsing (setCarField) and submit validation share ONE parser. */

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
    const tpl = await this.tpl();
    const done = (toast: string) =>
      callbackId ? this.telegram.answer(callbackId, toast).catch(() => undefined) : Promise.resolve();
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { id: true, requestId: true, driverId: true, releasedAt: true, driver: { select: { name: true, telegramChatId: true } }, request: { select: { docNumber: true } } },
    });
    if (!assignment || assignment.releasedAt !== null) {
      await done(tpl.etaNotFoundToast);
      if (!callbackId) await this.telegram.sendRaw(chatId, tpl.etaNotFoundCard);
      return;
    }
    // security: only the bound driver's chat may report the ETA (same rule as
    // the Noted/Ready/Back buttons — a stolen callback id can't move someone's car)
    if (!assignment.driver || assignment.driver.telegramChatId !== chatId) {
      await done(tpl.etaNotAuthorizedToast);
      return;
    }
    let minutes: number | undefined;
    let etaIso: string | undefined;
    if (typeof minutesOrText === 'number') {
      minutes = minutesOrText;
    } else {
      const parsed = TelegramCarActionsService.parseEtaClockStatic(minutesOrText);
      if (!parsed) {
        await this.telegram.sendRaw(chatId, tpl.etaInvalidTime);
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
      await done(fillTemplate(tpl.etaSavedToast, { eta }));
      await this.telegram.sendRaw(
        chatId,
        fillTemplate(tpl.etaSavedCard, { doc: escapeHtml(assignment.request.docNumber), eta: escapeHtml(eta) }),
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
    const tpl = await this.tpl();
    return { inline_keyboard: [[{ text: tpl.approvalBtnOpen, url: `${webUrl.replace(/\/$/, '')}${link}` }]] };
  }

  private async telegramWebUrl(): Promise<{ webUrl: string | null }> {
    // TelegramService keeps the config logic private — mirror the system_setting read
    const row = await this.prisma.systemSetting.findUnique({ where: { key: 'telegram.web_url' } });
    const webUrl = (row?.value ?? '').trim().replace(/^"|"$/g, '');
    return { webUrl: webUrl || null };
  }

  // ------------------------------------------------------------ card tracking + auto clean
  private carCardModel(): {
    findMany?: (args: unknown) => Promise<Array<Record<string, unknown>>>;
    upsert?: (args: unknown) => Promise<unknown>;
    updateMany?: (args: unknown) => Promise<unknown>;
  } | undefined {
    return (this.prisma as unknown as {
      telegramCarFormCard?: {
        findMany?: (args: unknown) => Promise<Array<Record<string, unknown>>>;
        upsert?: (args: unknown) => Promise<unknown>;
        updateMany?: (args: unknown) => Promise<unknown>;
      };
    }).telegramCarFormCard;
  }

  private cardFlowType(draft: Record<string, string | number | undefined>): string {
    if (draft.choose === 1) return 'CHOOSER';
    if (draft.returnTrip === 1) return 'RETURN';
    return 'NEW';
  }

  private async trackCardOpen(chatId: string, messageId: number, draft: Record<string, string | number | undefined>): Promise<void> {
    const model = this.carCardModel();
    if (!model?.upsert) return;
    const expiresAt = new Date(Date.now() + (await this.carFormTtlMs()));
    try {
      await model.upsert({
        where: { chatId_messageId: { chatId, messageId } },
        create: { chatId, messageId, flowType: this.cardFlowType(draft), status: 'OPEN', expiresAt },
        update: { flowType: this.cardFlowType(draft), status: 'OPEN', expiresAt, cleanedAt: null, lastError: null, attempts: 0 },
      });
    } catch { /* tracking is best-effort and must never break the card */ }
  }

  private async touchTrackedCard(chatId: string, messageId?: number): Promise<void> {
    const model = this.carCardModel();
    if (!model?.updateMany) return;
    const msgId = messageId ?? this.carCardMessages.get(chatId);
    if (!msgId) return;
    try {
      await model.updateMany({
        where: { chatId, messageId: msgId, status: 'OPEN' },
        data: {
          flowType: this.cardFlowType(this.pendingCarRequests.get(chatId)?.draft ?? {}),
          expiresAt: new Date(Date.now() + (await this.carFormTtlMs())),
        },
      });
    } catch { /* best-effort */ }
  }

  private async setCardStatus(chatId: string, status: 'SUBMITTED' | 'CANCELLED'): Promise<void> {
    const model = this.carCardModel();
    const msgId = this.carCardMessages.get(chatId);
    if (!model?.updateMany || !msgId) return;
    try {
      await model.updateMany({
        where: { chatId, messageId: msgId, status: { in: ['OPEN', 'CANCELLED'] } },
        data: status === 'SUBMITTED'
          ? { status, expiresAt: null, cleanedAt: null }
          : { status, expiresAt: new Date(Date.now() + TelegramCarActionsService.CAR_CANCEL_TTL_MS) },
      });
    } catch { /* best-effort */ }
  }

  private async markCardForCleanup(chatId: string): Promise<void> {
    const model = this.carCardModel();
    const msgId = this.carCardMessages.get(chatId);
    if (!model?.updateMany || !msgId) return;
    try {
      await model.updateMany({ where: { chatId, messageId: msgId, status: 'OPEN' }, data: { expiresAt: new Date() } });
    } catch { /* best-effort */ }
  }

  private async markCardSuperseded(chatId: string, messageId: number): Promise<void> {
    const model = this.carCardModel();
    if (!model?.updateMany) return;
    try {
      await model.updateMany({ where: { chatId, messageId, status: 'OPEN' }, data: { status: 'SUPERSEDED', expiresAt: new Date() } });
    } catch { /* best-effort */ }
  }

  /** A fresh /car supersedes every older open card and cleans it immediately. */
  private async supersedeOpenCards(chatId: string): Promise<void> {
    const model = this.carCardModel();
    if (!model?.updateMany) return;
    try {
      const res = (await model.updateMany({
        where: { chatId, status: 'OPEN' },
        data: { status: 'SUPERSEDED', expiresAt: new Date() },
      })) as { count?: number } | undefined;
      if (Number(res?.count ?? 0) > 0) await this.sweepCarCards();
    } catch { /* best-effort */ }
  }

  /** Lifecycle: startup orphan recovery + 60-second cleanup sweep. */
  onModuleInit(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => { void this.sweepCarCards(); }, 60_000);
    this.sweepTimer.unref?.();
    void this.recoverOrphanCards();
  }

  onModuleDestroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
  }

  /** After a restart the in-memory drafts are gone → every OPEN card is orphaned. */
  private async recoverOrphanCards(): Promise<void> {
    const model = this.carCardModel();
    if (!model?.updateMany) return;
    try {
      await model.updateMany({ where: { status: 'OPEN' }, data: { status: 'SUPERSEDED', expiresAt: new Date() } });
    } catch { /* best-effort */ }
    await this.sweepCarCards();
  }

  /** Delete expired/cancelled/superseded bot cards. SUBMITTED cards are never touched. */
  async sweepCarCards(nowMs = Date.now()): Promise<number> {
    const model = this.carCardModel();
    if (!model?.findMany) return 0;
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = await model.findMany({
        where: {
          status: { in: ['OPEN', 'CANCELLED', 'SUPERSEDED'] },
          OR: [{ status: 'SUPERSEDED' }, { expiresAt: { lte: new Date(nowMs) } }],
        },
        orderBy: { expiresAt: 'asc' },
        take: 50,
      });
    } catch {
      return 0;
    }
    const api = await (this.telegram as unknown as {
      cleanupApi?: () => Promise<import('../telegram/driver-message-cleanup').TelegramApiCall | null>;
    }).cleanupApi?.();
    if (!api) return 0;
    let cleaned = 0;
    for (const row of rows) {
      const chatId = String(row.chatId ?? '');
      const messageId = Number(row.messageId ?? 0);
      if (!chatId || !messageId) continue;
      const live = this.pendingCarRequests.get(chatId);
      const tracked = this.carCardMessages.get(chatId);
      if (row.status === 'OPEN' && live && tracked === messageId && nowMs - live.at <= this.carTtlMsCache) {
        continue; // still active — never delete a form the user is filling
      }
      const outcome = await cleanupDriverMessage(api, chatId, messageId, 'BOT');
      const ok = ['DELETED', 'ARCHIVED', 'NOT_FOUND'].includes(outcome.status);
      if (ok) {
        if (tracked === messageId) {
          this.pendingCarRequests.delete(chatId);
          this.carCardMessages.delete(chatId);
        }
        try {
          await model.updateMany?.({
            where: { id: row.id },
            data: { status: 'EXPIRED', cleanedAt: new Date(nowMs), attempts: Number(row.attempts ?? 0) + 1, lastError: outcome.error ?? null },
          });
        } catch { /* best-effort */ }
        cleaned++;
      } else {
        const attempts = Number(row.attempts ?? 0) + 1;
        const exhausted = attempts >= 3 || outcome.retryable === false;
        try {
          await model.updateMany?.({
            where: { id: row.id },
            data: {
              attempts,
              lastError: outcome.error ?? 'cleanup failed',
              ...(exhausted ? { status: 'EXPIRED', cleanedAt: new Date(nowMs) } : { expiresAt: new Date(nowMs + 60_000) }),
            },
          });
        } catch { /* best-effort */ }
        if (exhausted && tracked === messageId) {
          this.pendingCarRequests.delete(chatId);
          this.carCardMessages.delete(chatId);
        }
      }
    }
    return cleaned;
  }

  private sweepCarDrafts() {
    const now = Date.now();
    for (const [k, v] of this.pendingCarRequests) {
      if (now - v.at > this.carTtlMsCache) this.pendingCarRequests.delete(k);
    }
  }
}

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
