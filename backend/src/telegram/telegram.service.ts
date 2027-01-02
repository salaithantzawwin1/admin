import { Injectable, Logger, OnModuleDestroy, OnModuleInit, BadRequestException, NotFoundException, ForbiddenException, ConflictException } from '@nestjs/common';
import { WorkflowStatus } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { PermissionsService } from '../auth/permissions.service';
import { EventsService } from '../events/events.service';
import { yangonShort, yangonClock } from '../util/yangon-time';
import { ODO_FILE_NAME, ODO_FILE_TTL_MS, ODO_PENDING_DIR, isCarRejectedPhotoEvidence, odoPath } from '../cars/odometer-files';
import { SAME_PHOTO_REASON } from '../cars/odometer-capture.service';
import { syncTripMirror } from '../cars/trip-mirror';
import { syncLegForAssignment, withoutLegReadOverlay } from '../cars/leg-model';
import { hasOpenFerryTrip } from '../cars/ferry-availability.util';
import { isDriverCardDue, isAssignmentStarted, openReturnLegWhere, requestHasOpenReturnLeg, resolveStaleCarReturn } from '../cars/overdue.util';
import { driverLiveAssignment } from '../cars/driver-live.util';
import { canTransitionLegCard } from './leg-card-state';
import { carBookingWindow } from '../cars/ferry-availability-read.util';
import { getRequesterNoShowInfo } from '../cars/requester-noshow.util';
import { fillTemplate } from '../settings/odo-reject-templates';
import { DEFAULT_DRIVER_TEMPLATES, normalizeDriverTemplates, mergeLegacyRefusal, DRIVER_TEMPLATES_KEY, type DriverTemplates } from '../settings/driver-templates';
import { ODO_REJECT_KEY, type OdoRejectTemplates } from '../settings/odo-reject-templates';
import { driverIssueReason, driverOdoRejectReason } from '../settings/driver-error-messages';
import { assertSafeUpload } from '../util/upload-security';
import {
  cleanupDriverMessages,
  type CleanupBatchItem,
  type DriverMessageCleanupOutcome,
  type TelegramApiCall,
  type TelegramApiResult,
} from './driver-message-cleanup';
import {
  MESSAGE_RETENTION_KEY,
  TELEGRAM_DELETE_AGE_LIMIT_MS,
  classifyNotificationType,
  normalizeMessageRetention,
  retentionTtlMinutes,
  type MessageRetentionConfig,
  type RetentionCategory,
} from './message-retention';

/**
 * Telegram driver-notification bot (Plan: Car assignment → Noted/Arrived/Back flow).
 *
 * Uses the raw Bot API over HTTPS (no client dependency): sendMessage with an
 * inline keyboard whose buttons advance through the ack stages. Runs on
 * long-polling (getUpdates) because this server sits on a LAN without public
 * HTTPS, so webhooks are not an option.
 *
 * Every entry point is a silent no-op when the bot token is unset or the
 * feature is disabled — assignment flows must never fail because of Telegram.
 */

const API = (token: string, method: string) => `https://api.telegram.org/bot${token}/${method}`;

/**
 * One odometer capture waiting for the driver's number.
 *
 * Mirrored on the assignment row (`pendingOdo*`) so a deploy, restart or crash
 * cannot lose a photo the driver already sent — the bug that cost CAR-202611-0023
 * its return reading on 2026-11-10.
 */
interface OdoPending {
  assignmentId: string;
  stage: 'READY' | 'BACK';
  at: number;
  photo?: { buffer: Buffer; size: number };
  /** a number the driver typed BEFORE the photo — kept, never discarded */
  km?: number;
  /** Phase 3: armed by auto-accept (no Ready/Back tap) — number-after-photo needs confirm */
  auto?: boolean;
}

interface IssueDraft {
  assignmentId: string;
  requestId: string;
  driverName: string;
  step: 'LOCATION' | 'PHOTO' | 'ODO';
  location?: string;
  photo?: { buffer: Buffer; size: number };
  at: number;
}

interface HandoverDraft {
  legId: string;
  assignmentId: string;
  requestId: string;
  driverName: string;
  step: 'PHOTO' | 'ODO';
  photo?: { buffer: Buffer; size: number };
  at: number;
}

/** Phase C: old driver brings the swapped-out car back (photo → km). */
interface LegBackDraft {
  legId: string;
  driverName: string;
  step: 'PHOTO' | 'ODO';
  photo?: { buffer: Buffer; size: number };
  photoName?: string;
  at: number;
}

interface CardKeyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
}

const ODO_OPEN_STATUSES: WorkflowStatus[] = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];

/** Telegram callback_data is 64 bytes; the UUID + action prefix leaves <=19 bytes for the attempt token. */
const ODO_ATTEMPT_TOKEN_MAX = 19;
const TELEGRAM_CALLBACK_MAX_BYTES = 64;

const KEY_TOKEN = 'telegram.bot_token';
const KEY_ENABLED = 'telegram.enabled';
const KEY_WEB_URL = 'telegram.web_url';

/** Days a bind code stays valid before it must be regenerated. */
const BIND_CODE_TTL_MS = 7 * 24 * 3600 * 1000;

/** Any chat may hold at most one binding — a user code wins over a stale driver link. */
const CODE_PREFIXES = ['USR-', 'DRV-'] as const;

/** Long-poll timeout passed to getUpdates (seconds). */
const POLL_TIMEOUT_S = 30;

/** Re-check settings/config at most this often while polling. */
const CONFIG_REFRESH_MS = 60_000;
/** Old car return draft lives this long before the next message expires it. */
const LEG_BACK_TTL_MS = 10 * 60_000;

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; data?: string; from?: { id: number }; message?: { chat: { id: number }; message_id: number } };
}

/** A Telegram message as the poll loop receives it (only the fields we use). */
export interface TgMessage {
  message_id?: number;
  chat: { id: number };
  text?: string;
  /** photo/text the subscriber typed under a photo — treated as message text */
  caption?: string;
  /** all photos of one album share this id, so bubbles can be grouped */
  media_group_id?: string;
  from?: { id: number; username?: string; first_name?: string; last_name?: string };
  /** Telegram *Reply* — the ONLY reliable link to the message being answered */
  reply_to_message?: { message_id: number };
  document?: { file_id: string; file_name?: string };
  /** the driver's dashboard photo, or any photo a subscriber sends (sizes, largest last) */
  photo?: { file_id: string; file_size?: number; width?: number; height?: number }[];
}

/** What the inbound-message log needs from one update (plan §6 / P4). */
export interface InboundCaptureInput {
  chatId: string;
  messageId?: number;
  replyToMessageId?: number;
  mediaGroupId?: string;
  senderName?: string;
  text?: string;
  photo?: { fileId: string; width?: number; height?: number };
  documentName?: string;
}

export type InboundHandledBy =
  | 'ANNOUNCEMENT_REPLY'
  | 'GENERAL'
  | 'CAR_FORM'
  | 'REJECT_REASON'
  | 'ODOMETER'
  | 'ETA'
  | 'COMMAND';

/**
 * A kilo typed as a photo's caption ("180145", "180,145"). Telegram delivers the
 * photo and that text as one message, so the number must count as the reading —
 * dropping it made the driver retype a number he had already sent. null = none.
 */
function captionKmOf(caption: string | undefined): number | null {
  const digits = (caption ?? '').replace(/[,\s]/g, '');
  return /^\d{1,7}$/.test(digits) ? Number(digits) : null;
}

@Injectable()
export class TelegramService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramService.name);
  /** Wired by TelegramModule after both services exist (avoids constructor cycle). */
  approvals?: { handleAction(data: string, chatId: string, callbackId: string, messageId?: number): Promise<boolean> };
  /** Slash-command surface (wired by CarsModule) — returns true when the text was handled. */
  commands?: { handleText(text: string, chatId: string): Promise<boolean> };
  /**
   * Subscriber-message log (wired by AnnouncementsModule). Capture never
   * consumes an update: the update still runs through every flow below, and the
   * row is labelled with whatever ended up handling it (plan §6 / P4).
   */
  inbound?: {
    capture(input: InboundCaptureInput): Promise<{ id: string; announcementId: string | null } | null>;
    markHandled(id: string | null | undefined, handledBy: InboundHandledBy): Promise<void>;
  };
  /** Reject-reason conversation state + handler (wired by CarsModule). */
  rejects?: {
    handleText(text: string, chatId: string): Promise<void>;
    hasPending(chatId: string): boolean;
  };
  /** /meeting request-form conversation (wired by MeetingRoomsModule). */
  meetingRequests?: {
    /** true when the text was a /meeting command (or consumed by the form). */
    handleCommand(text: string, chatId: string): Promise<boolean>;
    handleText(text: string, chatId: string): Promise<void>;
    hasPending(chatId: string): boolean;
    /** mtgf:* form buttons — only the newest card may drive the draft. */
    handleCallback(data: string, chatId: string, callbackId: string, messageId?: number): Promise<boolean>;
  };
  /** /car request-form conversation (wired by CarsModule). */
  carRequests?: {
    /** true when the text was a /car command (or consumed by the form). */
    handleCommand(text: string, chatId: string): Promise<boolean>;
    handleText(text: string, chatId: string): Promise<void>;
    hasPending(chatId: string): boolean;
  };
  /** ⏰ Delay (driver-reported ETA) executor (wired by CarsModule → CarsService). */
  etaRef?: {
    reportEta(assignmentId: string, minutesOrText: number | string, chatId: string, callbackId?: string): Promise<void>;
  };
  /** Phase 6: CarsService.checkWindowConflicts for requester ETA extensions. */
  windowConflictRef?: {
    checkWindowConflicts(startDate: string, endDate: string): Promise<{ conflicts?: any[] }>;
  };
  /** 🔧 Breakdown report executor (wired by CarsModule → CarsService.reportIssue). */
  issueRef?: {
    report(
      requestId: string,
      reason: string,
      actor: { userId?: string; username: string },
      details?: { location?: string; endOdoKm?: number; photo?: { buffer: Buffer; size: number } },
    ): Promise<{ assignmentId?: string }>;
  };
  /** 🏁 Old-leg return executor (wired by CarsModule → CarsService.returnOldLeg). */
  legReturnRef?: {
    returnLeg(
      legId: string,
      data: { endOdoKm: number; photo?: { buffer: Buffer; size: number } },
      actor: { username: string },
    ): Promise<{ success?: boolean; completedRequest?: boolean; status?: string }>;
  };
  /** 🤝 Driver handover executor (wired by CarsModule → CarsService.takeOver / acknowledgeHandover). */
  handoverRef?: {
    takeOver(
      legId: string,
      actor: { username: string },
      data?: { km?: number; photo?: { buffer: Buffer; size: number } },
    ): Promise<{ completed?: boolean; alreadyDone?: boolean; assignmentId?: string; requestId?: string; status?: string }>;
    acknowledge(
      legId: string,
      actor: { username: string },
    ): Promise<{ completed?: boolean; alreadyDone?: boolean; assignmentId?: string; requestId?: string; status?: string }>;
  };
  /** 🛣️ Odometer capture executor (wired by CarsModule → CarsService.captureOdometer). */
  odoRef?: {
    capture(
      assignmentId: string,
      data: { stage: 'READY' | 'BACK'; km: number; photo?: { buffer: Buffer; size: number } },
      actor: { username: string },
    ): Promise<unknown>;
  };
  /** 🚐 Ferry trips (docs/FERRY_TRIP_PLAN.md P3) — wired by CarsModule → FerryTelegramService. */
  ferryRef?: {
    handleCommand(chatId: string): Promise<boolean>;
    handleCallback(data: string, chatId: string): Promise<boolean>;
    handlePhoto(chatId: string, photo: { buffer: Buffer; size: number }, captionKm?: number | null, messageId?: number): Promise<boolean>;
    handleText(chatId: string, text: string, messageId?: number): Promise<boolean>;
    handleCancel(chatId: string): Promise<boolean>;
    hasOpenTrip(chatId: string): Promise<boolean>;
    handleLatePhoto(chatId: string, photo: { buffer: Buffer; size: number }, messageId?: number): Promise<boolean>;
    hasLatePhoto(chatId: string): Promise<boolean>;
  };
  /** AnnouncementsService (wired by AnnouncementsModule) — audience checks for ack buttons. */
  announcementsRef?: { findOneForMe(id: string, actor: { userId: string; username: string }): Promise<unknown> };
  /** 🏁 Meeting "End meeting" button (wired by MeetingRoomsModule → MeetingRoomsService.complete). */
  meetingEndRef?: {
    complete(requestId: string, actor: { userId: string; username: string }): Promise<unknown>;
    canComplete(requestId: string, actor: { userId: string; username: string }): Promise<boolean>;
  };
  /** ⏱ Meeting "Extend time" Time Card (mtgx:*) — wired by MeetingRoomsModule. */
  meetingExtendRef?: {
    extend(requestId: string, minutes: number, actor: { userId: string; username: string }): Promise<{
      success: boolean; docNumber: string; title: string; roomName: string; oldEnd: Date; newEnd: Date;
    }>;
    canExtend(requestId: string, actor: { userId: string; username: string }): Promise<boolean>;
  };
  /** 📩 Meeting invitation Join / Busy buttons (mtgr:*) — wired by MeetingRoomsModule. */
  meetingRsvpRef?: {
    respond(
      requestId: string,
      actor: { userId: string; username: string },
      rsvp: string,
    ): Promise<{ docNumber: string; title: string; rsvp: string }>;
  };
  private polling = false;
  private loop: Promise<void> | null = null;
  private lastConfigCheck = 0;
  private cachedToken: string | null = null;
  private cachedEnabled = false;

  constructor(private prisma: PrismaService, private audit: AuditService, private permissions: PermissionsService, private events: EventsService) {}

  async onModuleInit() {
    this.polling = true;
    this.loop = this.pollLoop();
  }

  async onModuleDestroy() {
    this.polling = false;
    await this.loop?.catch(() => undefined);
  }

  /** Bot config — token from system_settings (Settings → Telegram tab), feature flag. */
  private async config(): Promise<{ token: string | null; enabled: boolean }> {
    const now = Date.now();
    if (now - this.lastConfigCheck > CONFIG_REFRESH_MS) {
      try {
        const rows = await this.prisma.systemSetting.findMany({
          where: { key: { in: [KEY_TOKEN, KEY_ENABLED] } },
        });
        const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        this.cachedToken = map[KEY_TOKEN] || null;
        this.cachedEnabled = map[KEY_ENABLED] === 'true';
        this.lastConfigCheck = now;
      } catch {
        /* DB hiccup — keep last known config */
      }
    }
    return { token: this.cachedToken, enabled: this.cachedEnabled };
  }

  /** Invalidate the cached config so a Settings save takes effect immediately. */
  invalidateConfig() {
    this.lastConfigCheck = 0;
    this.lastDriverTplCheck = 0;
  }

  /** At most one deleteWebhook attempt per 10 minutes (conflict self-heal). */
  private lastWebhookDrop = 0;

  private async dropForeignWebhook() {
    if (Date.now() - this.lastWebhookDrop < 10 * 60_000) return;
    this.lastWebhookDrop = Date.now();
    const { token } = await this.config();
    if (!token) return;
    try {
      const res = await fetch(API(token, 'deleteWebhook'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ drop_pending_updates: false }),
      });
      const json = (await res.json()) as { ok: boolean; description?: string };
      this.logger.log(`self-heal: dropped foreign webhook (${json.ok ? 'ok' : json.description})`);
      await this.audit.log({ action: 'TELEGRAM_WEBHOOK_DROPPED', module: 'SETTINGS', newValue: { reason: 'getUpdates conflict' } });
    } catch {
      /* retried on the next conflict */
    }
  }

  private async call<T = unknown>(
    method: string,
    payload?: Record<string, unknown>,
    opts?: { notModifiedIsOk?: boolean; onNetworkError?: () => void },
  ): Promise<T | null> {
    const { token, enabled } = await this.config();
    if (!token || !enabled) return null;
    try {
      const res = await fetch(API(token, method), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
      });
      const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
      if (!json.ok) {
        // editing a card to the exact content it already shows is NOT an error
        // for our purposes — the card the user sees is already correct
        if (opts?.notModifiedIsOk && json.description?.includes('message is not modified')) {
          return true as T;
        }
        this.logger.warn(`Telegram ${method} failed: ${json.description ?? res.status}`);
        // another host re-registered a webhook — drop it (throttled) so the
        // poll loop recovers without a human (button acks/commands die otherwise)
        if (json.description?.includes('webhook is active')) await this.dropForeignWebhook();
        return null;
      }
      return json.result ?? null;
    } catch (err) {
      this.logger.warn(`Telegram ${method} error: ${(err as Error).message}`);
      // The request never reached Telegram (network), unlike a refusal above.
      // Reported through this call's own opts callback only — a shared service
      // flag would let one in-flight mirror steal another mirror's outcome.
      opts?.onNetworkError?.();
      return null;
    }
  }

  /** Exposed for the Settings "Send test message" button (fails loudly with reason). */
  async sendTest(chatId: string): Promise<{ ok: boolean; error?: string }> {
    const { token, enabled } = await this.config();
    if (!token) return { ok: false, error: 'Bot token is not set' };
    if (!enabled) return { ok: false, error: 'Telegram integration is disabled' };
    const tpl = await this.driverTemplates();
    try {
      const res = await fetch(API(token, 'sendMessage'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: tpl.tgTestMessage }),
      });
      const json = (await res.json()) as { ok: boolean; description?: string };
      return json.ok ? { ok: true } : { ok: false, error: json.description ?? `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  // ---------------------------------------------------------------- polling

  private async pollLoop() {
    let offset = 0;
    while (this.polling) {
      try {
        const { token, enabled } = await this.config();
        if (!token || !enabled) {
          await sleep(15_000);
          continue;
        }
        const updates = await this.call<TgUpdate[]>('getUpdates', {
          timeout: POLL_TIMEOUT_S,
          offset,
          allowed_updates: ['message', 'callback_query'],
        });
        if (Array.isArray(updates)) {
          for (const u of updates) {
            offset = Math.max(offset, u.update_id + 1);
            await this.handleUpdate(u).catch((err) => this.logger.warn(`update handling failed: ${(err as Error).message}`));
          }
        }
      } catch (err) {
        this.logger.warn(`poll error: ${(err as Error).message}`);
        await sleep(5_000);
      }
    }
  }

  /**
   * Store a subscriber message via the wired inbound log. Best-effort and
   * insert-only: it returns null when capturing is off or the write failed, and
   * whatever comes back is used to label the message later.
   */
  private async captureInbound(
    chatId: string,
    m: TgMessage | undefined,
  ): Promise<{ id: string; announcementId: string | null } | null> {
    if (!this.inbound) return null;
    const sizes = m?.photo ?? [];
    const largest = sizes[sizes.length - 1]; // Telegram sends sizes smallest → largest
    try {
      return await this.inbound.capture({
        chatId,
        messageId: m?.message_id,
        replyToMessageId: m?.reply_to_message?.message_id,
        mediaGroupId: m?.media_group_id,
        senderName:
          [m?.from?.first_name, m?.from?.last_name].filter(Boolean).join(' ') ||
          (m?.from?.username ? `@${m.from.username}` : undefined),
        text: m?.text ?? m?.caption,
        photo: largest ? { fileId: largest.file_id, width: largest.width, height: largest.height } : undefined,
        documentName: m?.document?.file_name,
      });
    } catch (e) {
      this.logger.warn(`inbound capture failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** Label what actually handled the message (no-op when capturing is off). */
  private async markInbound(id: string | null | undefined, handledBy: InboundHandledBy) {
    if (!id || !this.inbound) return;
    await this.inbound.markHandled(id, handledBy).catch(() => undefined);
  }

  private inboundModel(): any {
    return (this.prisma as any)?.telegramInboundMessage;
  }

  /** P4: claim inbound row(s) for one capture attempt so no other stage can reuse them. */
  private async claimInboundOdo(
    ids: Array<string | null | undefined> | undefined,
    owner: { ownerType: 'CAR' | 'FERRY'; ownerId?: string | null; stage?: string | null; attemptAt?: Date | null },
    state: 'PENDING' | 'CONSUMED' | 'VOID' = 'PENDING',
  ): Promise<void> {
    const db = this.inboundModel();
    if (typeof db?.updateMany !== 'function') return;
    const unique = [...new Set((ids ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0))];
    if (unique.length === 0) return;
    await db
      .updateMany({
        where: { id: { in: unique }, odoUse: 'NONE' },
        data: {
          odoUse: state,
          odoOwnerType: owner.ownerType,
          odoOwnerId: owner.ownerId ?? null,
          odoStage: owner.stage ?? null,
          odoAttemptAt: owner.attemptAt ?? null,
          odoUsedAt: state === 'PENDING' ? null : new Date(),
        },
      })
      .catch(() => undefined);
  }

  /** P4: move all PENDING rows owned by one car attempt to its final state. */
  private async settleInboundOdo(
    assignmentId: string,
    state: 'CONSUMED' | 'REJECTED' | 'VOID',
    stage?: 'READY' | 'BACK',
    attemptAt?: Date,
  ): Promise<void> {
    const db = this.inboundModel();
    if (typeof db?.updateMany !== 'function') return;
    const where: Record<string, unknown> = {
      odoUse: 'PENDING',
      odoOwnerType: 'CAR',
      odoOwnerId: assignmentId,
    };
    if (stage) where.odoStage = stage;
    if (attemptAt) where.odoAttemptAt = attemptAt;
    await db
      .updateMany({ where, data: { odoUse: state, odoUsedAt: new Date() } })
      .catch(() => undefined);
  }

  /** P4: a ferry-consumed message must never feed a car odometer lookup. */
  private async consumeFerryInbound(id: string | null | undefined): Promise<void> {
    if (!id) return;
    await this.claimInboundOdo([id], { ownerType: 'FERRY', ownerId: null, stage: null, attemptAt: null }, 'CONSUMED');
  }

  private async handleUpdate(u: TgUpdate) {
    if (u.callback_query?.data && u.callback_query.from?.id) {
      const chatId = String(u.callback_query.message?.chat?.id ?? u.callback_query.from.id);
      if (u.callback_query.message?.message_id) {
        this.callbackMessages.set(`${chatId}:${u.callback_query.id}`, u.callback_query.message.message_id);
        if (this.callbackMessages.size > 500) this.callbackMessages.clear(); // bounded
      }
      // Telegram-approval flow (wfa:*) first — driver acks and others fall through
      if (u.callback_query.data.startsWith('wfa:')) {
        // the tapped message id lets /car refuse taps on cards older than the
        // live one instead of silently acting on a form the user cannot see
        await this.approvals
          ?.handleAction(
            u.callback_query.data,
            String(u.callback_query.from.id),
            u.callback_query.id,
            u.callback_query.message?.message_id,
          )
          .catch(() => undefined);
        return;
      }
      // ⚠️ the driver, parked and waiting, says the requester never showed up —
      // informational only: the bell rings, nothing about the trip changes
      if (u.callback_query.data.startsWith('drvnoshow:')) {
        await this.handleDriverNoShow(
          u.callback_query.data,
          String(u.callback_query.from.id),
          u.callback_query.id,
          u.callback_query.message?.message_id,
        ).catch((err) => this.logger.warn(`driver no-show failed: ${(err as Error).message}`));
        return;
      }
      // ✅ the driver says the requester who asked for a wait has turned up —
      // the only record of the actual arrival (spec 6.2)
      if (u.callback_query.data.startsWith('reqin:')) {
        await this.handleRequesterArrived(
          u.callback_query.data,
          String(u.callback_query.from.id),
          u.callback_query.id,
          u.callback_query.message?.message_id,
        ).catch((err) => this.logger.warn(`requester arrival failed: ${(err as Error).message}`));
        return;
      }
      // ✏️ driver acknowledges Administration's Edit Trip Details notice
      if (u.callback_query.data.startsWith('tchg:')) {
        await this.handleTripChangeAck(
          u.callback_query.data.slice('tchg:'.length),
          String(u.callback_query.from.id),
          u.callback_query.id,
        ).catch((err) => this.logger.warn(`trip change ack failed: ${(err as Error).message}`));
        return;
      }
      // 🔔 driver acknowledges the Share Trip driver notice (separate from the card)
      if (u.callback_query.data.startsWith('shareack:')) {
        await this.handleShareNoticeAck(
          u.callback_query.data.slice('shareack:'.length),
          String(u.callback_query.from.id),
          u.callback_query.id,
        ).catch((err) => this.logger.warn(`share notice ack failed: ${(err as Error).message}`));
        return;
      }
      // ⏰ the requester's return-ETA taps on their own trip card (reta:* /
      // retacustom:*) — the chat must be the requester's, checked in the handler
      if (
        u.callback_query.data.startsWith('reta:') ||
        u.callback_query.data.startsWith('retacustom:')
      ) {
        await this.handleRequesterEta(
          u.callback_query.data,
          String(u.callback_query.from.id),
          u.callback_query.id,
        ).catch((err) => this.logger.warn(`requester ETA failed: ${(err as Error).message}`));
        return;
      }
      // ⏰ the requester's own "I'm 15/30 minutes late" tap on the "car is ready"
      // card — answered here so it never falls through to the driver acks
      if (u.callback_query.data.startsWith('rlate:')) {
        await this.handleRequesterDelay(
          u.callback_query.data,
          String(u.callback_query.from.id),
          u.callback_query.id,
          u.callback_query.message?.message_id,
        ).catch((err) => this.logger.warn(`requester delay failed: ${(err as Error).message}`));
        return;
      }
      // Phase 6: Administration approves a wait beyond the 120-minute cap (+ reason)
      if (u.callback_query.data.startsWith('rwcap:')) {
        await this.handleAdminWaitCap(
          u.callback_query.data,
          String(u.callback_query.from.id),
          u.callback_query.id,
        ).catch((err) => this.logger.warn(`admin wait cap failed: ${(err as Error).message}`));
        return;
      }
      // 📅 /meeting form buttons (mtgf:*) — quick times / toggles / Submit; the
      // wired service owns the draft, and only the newest card may drive it
      if (u.callback_query.data.startsWith('mtgf:')) {
        await this.meetingRequests
          ?.handleCallback(
            u.callback_query.data,
            String(u.callback_query.from.id),
            u.callback_query.id,
            u.callback_query.message?.message_id,
          )
          .catch((err) => this.logger.warn(`meeting form callback failed: ${(err as Error).message}`));
        return;
      }
      // 🏁 meeting "End meeting" button (mtgend:<requestId>) — the requester
      // taps it when the meeting actually ends; the service re-checks owner/admin
      if (u.callback_query.data.startsWith('mtgend:')) {
        await this.handleMeetingEnd(u.callback_query.data.slice('mtgend:'.length), String(u.callback_query.from.id), u.callback_query.id).catch((err) =>
          this.logger.warn(`meeting end failed: ${(err as Error).message}`),
        );
        return;
      }
      // ⏱ meeting Extend Time card (mtgx:<requestId> or mtgx:<requestId>:<minutes>)
      if (u.callback_query.data.startsWith('mtgx:')) {
        await this.handleMeetingExtend(
          u.callback_query.data,
          String(u.callback_query.from.id),
          u.callback_query.id,
          u.callback_query.message?.message_id,
        ).catch((err) => this.logger.warn(`meeting extend failed: ${(err as Error).message}`));
        return;
      }
      // 📩 meeting invitation Join / Busy (mtgr:<requestId>:join|busy)
      if (u.callback_query.data.startsWith('mtgr:')) {
        await this.handleMeetingRsvp(
          u.callback_query.data,
          String(u.callback_query.from.id),
          u.callback_query.id,
        ).catch((err) => this.logger.warn(`meeting RSVP failed: ${(err as Error).message}`));
        return;
      }
      // announcement acknowledge buttons (anack:<announcementId>)
      if (u.callback_query.data.startsWith('anack:')) {
        await this.handleAnnouncementAck(u.callback_query.data.slice('anack:'.length), String(u.callback_query.from.id), u.callback_query.id).catch((err) =>
          this.logger.warn(`announcement ack failed: ${(err as Error).message}`),
        );
        return;
      }
      // 🛣️ "does this photo match the number you typed?" (odo:ok / odo:fix)
      if (u.callback_query.data.startsWith('odo:')) {
        await this.handleOdoCallback(u.callback_query.data, chatId, u.callback_query.id).catch((err) =>
          this.logger.warn(`odometer confirm failed: ${(err as Error).message}`),
        );
        return;
      }
      // 🚗 vehicle confirmation before odometer capture
      if (u.callback_query.data.startsWith('vehconfirm:')) {
        await this.handleVehicleConfirm(u.callback_query.data, chatId, u.callback_query.id).catch((err) =>
          this.logger.warn(`vehicle confirm failed: ${(err as Error).message}`),
        );
        return;
      }
      // 🚐 ferry car picker (ferry:pick:<vehicleId>)
      if (u.callback_query.data.startsWith('ferry:')) {
        // B-F7: stop the Telegram button spinner even when the handler has no toast
        await this.call('answerCallbackQuery', { callback_query_id: u.callback_query.id }).catch(() => undefined);
        await this.ferryRef
          ?.handleCallback(u.callback_query.data, chatId)
          .catch((err) => this.logger.warn(`ferry callback failed: ${(err as Error).message}`));
        return;
      }
      await this.handleCallback(u.callback_query.data, String(u.callback_query.from.id), u.callback_query.id);
      return;
    }
    const chatId = u.message?.chat?.id != null ? String(u.message.chat.id) : null;
    if (!chatId) return;
    const text = (u.message?.text ?? u.message?.caption)?.trim();
    const captionKm = captionKmOf(u.message?.caption);
    // 📥 Store every subscriber message FIRST — text and photos, consumed by a
    // flow or not (plan §6 / P4). Insert-only: it never changes what the update
    // does next, and it never throws into the poll loop.
    const rec = await this.captureInbound(chatId, u.message);
    // R1 — an explicit Reply to one of OUR announcement cards is a subscriber
    // answer. No armed flow may swallow it, and no "photo first" nag is sent:
    // the odometer/whatsapp-style prompts would be nonsense for a card reply.
    if (rec?.announcementId) return;
    // R4 — /msg <text> files a message in the inbox without touching any flow.
    if (text && /^\/msg(@\w+)?(\s|$)/i.test(text)) {
      await this.markInbound(rec?.id, 'GENERAL');
      await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).msgReceivedAck });
      return;
    }
    // W5 — a dashboard photo sent as a Telegram document must not be dropped
    // silently while a car/ferry odometer capture is waiting for a photo.
    if (u.message?.document) {
      if (await this.handleOdoDocument(chatId, rec?.id).catch(() => false)) return;
    }
    // 📸 media album: only the first photo of one media_group_id drives a flow;
    // the rest are stored in the inbound log and ignored (no duplicate captures).
    if (u.message?.media_group_id && u.message?.photo?.length) {
      const key = `${chatId}:${u.message.media_group_id}`;
      const nowMs = Date.now();
      for (const [k, at] of this.seenMediaGroups) {
        if (nowMs - at > 10 * 60_000) this.seenMediaGroups.delete(k);
      }
      if (this.seenMediaGroups.has(key)) {
        await this.markInbound(rec?.id, 'GENERAL');
        return;
      }
      this.seenMediaGroups.set(key, nowMs);
    }
    // P3 photo routing precedence (one owner per photo):
    // 1) explicit armed/persisted car capture on a live, non-stale assignment;
    // 2) open ferry trip; 3) old-leg/handover/issue drafts (below);
    // 4) auto-derived car capture only when no open ferry exists and not stale.
    if (u.message?.photo?.length) {
      const routed = await this.routePhotoToOwner(
        chatId,
        u.message.photo,
        captionKm,
        rec?.id,
        u.message.message_id,
      ).catch((err) => {
        this.logger.warn(`photo routing failed: ${(err as Error).message}`);
        return false;
      });
      if (routed) return;
    }
    // 🏁 Old car return chat flow — dashboard photo → return odometer.
    let legBackDraft = this.pendingLegBack.get(chatId);
    if (!legBackDraft && !this.pendingOdo.has(chatId)) {
      const restored = await this.loadLegBackPending(chatId).catch(() => null);
      if (restored) {
        legBackDraft = restored;
        this.pendingLegBack.set(chatId, restored);
      }
    }
    if (legBackDraft) {
      if (Date.now() - legBackDraft.at > LEG_BACK_TTL_MS) {
        this.pendingLegBack.delete(chatId);
        await this.clearLegPending(legBackDraft.legId);
        await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).legReturnCancelled });
        return;
      }
      if (u.message?.photo?.length) {
        await this.markInbound(rec?.id, 'GENERAL');
        await this.handleLegBackPhoto(chatId, legBackDraft, u.message.photo).catch((err) =>
          this.logger.warn(`leg return photo failed: ${(err as Error).message}`),
        );
        return;
      }
      if (text) {
        if (text === '/cancel') {
          this.pendingLegBack.delete(chatId);
          await this.clearLegPending(legBackDraft.legId);
          await this.markInbound(rec?.id, 'COMMAND');
          await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).legReturnCancelled });
          return;
        }
        if (text.startsWith('/')) {
          this.pendingLegBack.delete(chatId);
          await this.clearLegPending(legBackDraft.legId);
        } else {
          await this.markInbound(rec?.id, 'GENERAL');
          await this.handleLegBackText(chatId, legBackDraft, text).catch((err) =>
            this.logger.warn(`leg return text failed: ${(err as Error).message}`),
          );
          return;
        }
      } else {
        await this.markInbound(rec?.id, 'GENERAL');
        const t = await this.driverTemplates();
        await this.call('sendMessage', { chat_id: chatId, text: legBackDraft.step === 'PHOTO' ? t.legReturnAskPhoto : t.legReturnAskOdo });
        return;
      }
    }
    // 🤝 Driver handover Take Over chat flow — dashboard photo → handover odometer.
    const handoverDraft = this.pendingHandover.get(chatId);
    if (handoverDraft) {
      if (Date.now() - handoverDraft.at > 10 * 60 * 1000) {
        this.pendingHandover.delete(chatId);
        await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).takeoverCancelled });
        return;
      }
      if (u.message?.photo?.length) {
        await this.markInbound(rec?.id, 'GENERAL');
        await this.handleHandoverPhoto(chatId, handoverDraft, u.message.photo).catch((err) =>
          this.logger.warn(`handover photo failed: ${(err as Error).message}`),
        );
        return;
      }
      if (text) {
        if (text === '/cancel') {
          this.pendingHandover.delete(chatId);
          await this.markInbound(rec?.id, 'COMMAND');
          await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).takeoverCancelled });
          return;
        }
        if (text.startsWith('/')) {
          this.pendingHandover.delete(chatId);
        } else {
          await this.markInbound(rec?.id, 'GENERAL');
          await this.handleHandoverText(chatId, handoverDraft, text).catch((err) =>
            this.logger.warn(`handover text failed: ${(err as Error).message}`),
          );
          return;
        }
      } else {
        await this.markInbound(rec?.id, 'GENERAL');
        await this.call('sendMessage', { chat_id: chatId, text: handoverDraft.step === 'PHOTO' ? (await this.driverTemplates()).takeoverAskPhoto : (await this.driverTemplates()).takeoverAskOdo });
        return;
      }
    }
    // 🔧 Report Issue chat flow — location text → dashboard photo → end odometer.
    const issueDraft = this.pendingIssue.get(chatId);
    if (issueDraft) {
      if (u.message?.photo?.length) {
        await this.markInbound(rec?.id, 'GENERAL');
        await this.handleIssuePhoto(chatId, issueDraft, u.message.photo).catch((err) =>
          this.logger.warn(`issue photo failed: ${(err as Error).message}`),
        );
        return;
      }
      if (text) {
        if (text === '/cancel') {
          this.pendingIssue.delete(chatId);
          await this.markInbound(rec?.id, 'COMMAND');
          await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).issueCancelled });
          return;
        }
        if (text.startsWith('/')) {
          this.pendingIssue.delete(chatId); // another slash command aborts the draft
        } else {
          await this.markInbound(rec?.id, 'GENERAL');
          await this.handleIssueText(chatId, issueDraft, text).catch((err) =>
            this.logger.warn(`issue text failed: ${(err as Error).message}`),
          );
          return;
        }
      } else {
        await this.markInbound(rec?.id, 'GENERAL');
        await this.call('sendMessage', { chat_id: chatId, text: this.issuePrompt(await this.driverTemplates(), issueDraft.step) });
        return;
      }
    }
    // 🛣️ A dashboard photo can arrive with NO capture armed: the window expired,
    // a deploy cleared the in-memory map, or the driver sent it just before the
    // tap. Storing it silently left the bot mute and the trip without its kilo, so
    // re-arm from the taps that already happened and take this photo as evidence.
    if (u.message?.photo?.length) {
      // Phase 3B: Ready Photo+Text auto-accept — no Ready tap needed for one
      // clear live trip. The photo still needs the odo:ok confirm before any write.
      const auto = await this.resolveAutoOdoTrip(chatId).catch(() => null);
      if (auto && 'blocked' in auto) {
        // Before Back, a photo alone stays unowned for the live car capture (it
        // is used when the driver taps Back). Only a photo+caption gets the
        // tap-Back prompt, so an old closed ferry trip is still never asked.
        const silentPhoto = captionKm == null && auto.blocked === 'BACK_TAP_FIRST';
        if (!silentPhoto) {
          await this.markInbound(rec?.id, 'ODOMETER');
          await this.sendAutoBlockedReply(chatId, auto);
          return;
        }
      }
      if (auto && 'stage' in auto) {
        // A rejected-reading retry is the tapped flow: leave the number to the
        // caption path so photo+caption records directly, as after a manual tap.
        const firstKm = auto.retry ? undefined : captionKm ?? undefined;
        await this.armOdo(chatId, auto.assignment.id, auto.stage, undefined, firstKm, !auto.retry);
        await this.markInbound(rec?.id, 'ODOMETER');
        await this.handleOdoPhoto(chatId, u.message.photo, captionKm, u.message.message_id, rec?.id).catch((err) =>
          this.logger.warn(`odometer photo failed: ${(err as Error).message}`),
        );
        return;
      }
      const resumed = await this.resumeOdometerCapture(chatId).catch(() => null);
      if (resumed) {
        // keep a persisted pending number/photo across a restart (armOdo without
        // them would clear the pending columns before the photo is handled)
        const restored = await this.loadPending(chatId).catch(() => null);
        await this.armOdo(chatId, resumed.assignmentId, resumed.stage, restored?.photo, restored?.km);
        await this.markInbound(rec?.id, 'ODOMETER');
        await this.handleOdoPhoto(chatId, u.message.photo, captionKm, u.message.message_id, rec?.id).catch((err) =>
          this.logger.warn(`odometer photo failed: ${(err as Error).message}`),
        );
        return;
      }
      // W3: last owner for a photo with no live car/ferry capture/draft — a
      // late return dashboard photo after a number-first ferry close. It never
      // re-arms a closed car trip.
      const lateFerry = await this.handleLateFerryPhoto(chatId, u.message.photo, rec?.id, u.message.message_id).catch((err) => {
        this.logger.warn(`late ferry photo failed: ${(err as Error).message}`);
        return false;
      });
      if (lateFerry) return;
    }
    if (!text) return;
    this.logger.log(`TG text update from ${chatId}: "${text}"`);
    // 🛣️ an armed odometer capture — the next number IS the reading (photo first).
    // A capture restored from the database (P8) is not in the map yet, so a bare
    // number or /cancel is let through to look it up: that is how a driver finishes
    // a capture the deploy interrupted.
    const bareNumber = /^\d{1,7}$/.test(text.replace(/[,\s]/g, ''));
    if (this.pendingOdo.has(chatId) || bareNumber || text === '/cancel') {
      const handled = await this.handleOdoText(chatId, text, u.message?.message_id, rec?.id).catch(() => false);
      if (handled) {
        await this.markInbound(rec?.id, 'ODOMETER');
        return;
      }
    }
    // 🚐 a bare number or /cancel for the driver's open ferry trip
    if ((bareNumber || text === '/cancel') && this.ferryRef) {
      const handled = await this.ferryRef.handleText(chatId, text, u.message?.message_id).catch(() => false);
      if (handled) {
        await this.markInbound(rec?.id, 'ODOMETER');
        await this.consumeFerryInbound(rec?.id);
        return;
      }
    }
    // 🔢 A bare number with NO capture waiting used to vanish in silence: the driver
    // typed his kilo, saw no reply, and the trip kept no reading. Keep the number
    // (it is in the inbound log, and the next Ready / Back tap picks it up) and say
    // what is missing.
    if (bareNumber && !this.pendingOdo.has(chatId)) {
      const driver = await this.prisma.driver
        .findFirst({ where: { telegramChatId: chatId }, select: { id: true } })
        .catch(() => null);
      if (driver) {
        const tpl = await this.driverTemplates();
        const auto = await this.resolveAutoOdoTrip(chatId).catch(() => null);
        if (auto && 'blocked' in auto) {
          await this.markInbound(rec?.id, 'ODOMETER');
          await this.sendAutoBlockedReply(chatId, auto);
          return;
        }
        if (auto && 'stage' in auto) {
          const km = Number(text.replace(/[,\s]/g, ''));
          await this.armOdo(chatId, auto.assignment.id, auto.stage, undefined, km, !auto.retry, [rec?.id]);
          await this.markInbound(rec?.id, 'ODOMETER');
          await this.call('sendMessage', {
            chat_id: chatId,
            text: fillTemplate(tpl.bareNumberKept, { km: km.toLocaleString() }),
          });
          return;
        }
        await this.markInbound(rec?.id, 'ODOMETER');
        await this.call('sendMessage', {
          chat_id: chatId,
          text: fillTemplate(tpl.odoAutoNoTrip, { km: text.replace(/[,\s]/g, '') }),
        });
        return;
      }
    }
    // an in-progress reject conversation — the next text IS the reason (or /cancel aborts).
    // Any OTHER slash command aborts the conversation first, then runs normally
    // (so /assign etc. are never swallowed as a "reason").
    if (this.rejects?.hasPending(chatId)) {
      if (text === '/cancel' || !text.startsWith('/')) {
        await this.markInbound(rec?.id, text === '/cancel' ? 'COMMAND' : 'REJECT_REASON');
        await this.rejects.handleText(text, chatId).catch(() => undefined);
        return;
      }
      await this.markInbound(rec?.id, 'COMMAND');
      await this.rejects.handleText('/cancel', chatId).catch(() => undefined);
    }
    // an armed ⏰ custom-ETA entry — the next text IS the new expected return time
    if (this.pendingEtaCustom.has(chatId)) {
      const armed = this.pendingEtaCustom.get(chatId)!;
      if (text === '/cancel' || !text.startsWith('/')) {
        this.pendingEtaCustom.delete(chatId);
        if (text !== '/cancel' && this.etaRef) {
          await this.markInbound(rec?.id, 'ETA');
          await this.etaRef.reportEta(armed.assignmentId, text, chatId).catch(() => undefined);
        } else {
          await this.markInbound(rec?.id, 'COMMAND');
        }
        return;
      }
      this.pendingEtaCustom.delete(chatId); // any other slash command aborts the ETA entry
    }
    // Phase 6: an Administration wait-cap approval reason — next text IS the reason
    if (this.pendingAdminWait.has(chatId)) {
      const armed = this.pendingAdminWait.get(chatId)!;
      if (text === '/cancel' || !text.startsWith('/')) {
        this.pendingAdminWait.delete(chatId);
        if (text !== '/cancel') {
          await this.markInbound(rec?.id, 'REJECT_REASON');
          const tpl = await this.driverTemplates();
          try {
            const res = await this.extendRequesterWaitByAdmin(
              armed.requestId,
              armed.minutes,
              text,
              { userId: armed.actorId, username: armed.username },
            );
            await this.call('sendMessage', {
              chat_id: chatId,
              text: fillTemplate(tpl.adminWaitExtendedText, {
                doc: escapeHtml(res.docNumber),
                minutes: armed.minutes,
                until: fmtTime(res.until),
                reason: escapeHtml(text),
              }),
              parse_mode: 'HTML',
            }).catch(() => undefined);
          } catch {
            await this.call('sendMessage', { chat_id: chatId, text: tpl.errGeneric }).catch(() => undefined);
          }
        } else {
          await this.markInbound(rec?.id, 'COMMAND');
        }
        return;
      }
      this.pendingAdminWait.delete(chatId); // another slash command aborts it
    }
    // an armed requester return-ETA entry — the next text IS the new return time
    if (this.pendingRequesterEta.has(chatId)) {
      const armed = this.pendingRequesterEta.get(chatId)!;
      if (text === '/cancel' || !text.startsWith('/')) {
        this.pendingRequesterEta.delete(chatId);
        if (text !== '/cancel') {
          await this.markInbound(rec?.id, 'ETA');
          await this.submitRequesterEtaText(armed.assignmentId, text, chatId).catch(() => undefined);
        } else {
          await this.markInbound(rec?.id, 'COMMAND');
        }
        return;
      }
      this.pendingRequesterEta.delete(chatId); // any other slash command aborts the entry
    }
    // an open /meeting form — the next text is field answers (or /cancel aborts).
    // Runs BEFORE the /car form block: two forms are never open in one chat at
    // once in practice, and /meeting while a /car draft is open must start
    // fresh rather than be swallowed as a car field answer.
    if (this.meetingRequests?.hasPending(chatId)) {
      if (text === '/cancel' || /^\/meeting(@\w+)?(\s|$)/i.test(text) || !text.startsWith('/')) {
        await this.markInbound(rec?.id, text.startsWith('/') ? 'COMMAND' : 'CAR_FORM');
        await this.meetingRequests.handleText(text, chatId).catch(() => undefined);
        return;
      }
      await this.markInbound(rec?.id, 'COMMAND');
      await this.meetingRequests.handleText('/cancel', chatId).catch(() => undefined);
    }
    // an open /car form — the next text is field answers (or /cancel aborts).
    // Runs BEFORE the slash-command fallback so /car itself opens/refreshes
    // the form while it is already open, and other commands still abort it.
    if (this.carRequests?.hasPending(chatId)) {
      if (text === '/cancel' || text === '/car' || !text.startsWith('/')) {
        await this.markInbound(rec?.id, text.startsWith('/') ? 'COMMAND' : 'CAR_FORM');
        await this.carRequests.handleText(text, chatId).catch(() => undefined);
        return;
      }
      await this.markInbound(rec?.id, 'COMMAND');
      await this.carRequests.handleText('/cancel', chatId).catch(() => undefined);
    }
    // 🚐 /ferry — the driver's own trip; the chat binding is the authorisation (R30)
    if (/^\/ferry(@\w+)?$/i.test(text)) {
      await this.markInbound(rec?.id, 'COMMAND');
      // R2: a new command must not silently throw an armed odometer capture away
      if (this.pendingOdo.has(chatId)) {
        await this.call('sendMessage', {
          chat_id: chatId,
          text: (await this.driverTemplates()).ferryCommandWhileOdoPending,
          parse_mode: 'HTML',
        });
        return;
      }
      const handled = await this.ferryRef?.handleCommand(chatId).catch((err) => {
        this.logger.warn(`ferry command failed: ${(err as Error).message}`);
        return false;
      });
      if (!handled) {
        await this.sendRaw(chatId, (await this.driverTemplates()).ferryNotDriver).catch(() => undefined);
      }
      return;
    }
    // 📅 /meeting — a bound user files a meeting-room request with the same
    // card form as /car (wired by MeetingRoomsModule)
    if (/^\/meeting(@\w+)?(\s|$)/i.test(text)) {
      await this.markInbound(rec?.id, 'COMMAND');
      const handled = await this.meetingRequests?.handleCommand(text, chatId).catch((err) => {
        this.logger.warn(`meeting command failed: ${(err as Error).message}`);
        return false;
      });
      if (!handled) {
        await this.sendRaw(chatId, (await this.driverTemplates()).meetingCommandDenied).catch(() => undefined);
      }
      return;
    }
    // slash commands (except /start — the bind/join flow owns it)
    if (text.startsWith('/') && !text.startsWith('/start')) {
      await this.markInbound(rec?.id, 'COMMAND');
      const handled = await this.commands
        ?.handleText(text, chatId)
        .catch((err) => {
          this.logger.warn(`TG command handler error for "${text}": ${(err as Error).message}`);
          return false;
        });
      if (!handled) this.logger.warn(`TG command NOT handled: "${text}" (hook: ${this.commands ? 'wired' : 'MISSING'})`);
      return;
    }
    if (!text.startsWith('/start')) return;
    await this.markInbound(rec?.id, 'COMMAND');
    const code = text.replace('/start', '').trim();
    if (code) {
      await this.handleBind(code, chatId, u.message?.from?.username, u.message?.from?.first_name);
      return;
    }
    // plain /start: register the chat as a PENDING join draft for admin approval
    const tgUsername = u.message?.from?.username ?? null;
    const displayName =
      [u.message?.from?.first_name, u.message?.from?.last_name].filter(Boolean).join(' ') || null;
    const alreadyUser = await this.prisma.user.findFirst({ where: { telegramChatId: chatId } });
    const alreadyDriver = await this.prisma.driver.findFirst({ where: { telegramChatId: chatId } });
    if (alreadyUser || alreadyDriver) {
      const name = alreadyUser?.fullName ?? alreadyDriver?.name;
      await this.call('sendMessage', { chat_id: chatId, text: fillTemplate((await this.driverTemplates()).joinAlreadyLinked, { name: escapeHtml(name ?? 'a registered account') }) });
      return;
    }
    await this.prisma.telegramJoinRequest.upsert({
      where: { chatId },
      create: { chatId, tgUsername, displayName },
      update: { tgUsername, displayName, status: 'PENDING', boundUserId: null, boundDriverId: null, decidedById: null, decidedAt: null },
    });
    await this.call('sendMessage', {
      chat_id: chatId,
      text: (await this.driverTemplates()).joinWelcome,
    });
    await this.audit.log({ action: 'TELEGRAM_JOIN_REQUESTED', module: 'SETTINGS', recordId: chatId, newValue: { tgUsername, displayName } });
    // admin pings are best-effort and never block the user's /start reply
    this.notifyAdminsOfJoin(displayName, tgUsername, chatId).catch(() => undefined);
  }

  /** Tell Administration + sysadmins a new join draft is waiting (in-app + Telegram mirror). */
  private async notifyAdminsOfJoin(displayName: string | null, tgUsername: string | null, chatId: string) {
    try {
      // RBAC-native: whoever manages users gets join requests
      const userIds = await this.permissions.usersWithPermissions(['users.manage']);
      const tpl = await this.driverTemplates();
      const who = [displayName, tgUsername ? `@${tgUsername}` : null].filter(Boolean).join(tpl.tgJoinWhoSeparator) || chatId;
      const title = fillTemplate(tpl.tgJoinRequestTitle, { who });
      const body = fillTemplate(tpl.tgJoinRequestBody, {
        name: displayName ?? chatId,
        username: tgUsername ? fillTemplate(tpl.tgJoinUsername, { username: tgUsername }) : '',
      });
      const link = '/settings?tab=joins';
      if (userIds.length) {
        await this.prisma.notification.createMany({
          data: userIds.map((userId) => ({ userId, type: 'TELEGRAM_JOIN_REQUESTED' as const, title, body, link })),
        });
        for (const userId of userIds) {
          await this.mirrorToUser(userId, title, body, link, 'TELEGRAM_JOIN_REQUESTED').catch(() => undefined);
        }
      }
    } catch (e) {
      this.logger.warn(`join notification failed: ${(e as Error).message}`);
    }
  }

  /**
   * Fill the identity of a join draft from Telegram itself. An older draft was
   * stored before the webhook kept the name/username, and an account can make
   * its @username public later, so the row the admin reads should be the live
   * one. getChat is read-only; a failure leaves the stored row untouched.
   */
  private async refreshJoinProfile(j: {
    id: string;
    chatId: string;
    tgUsername: string | null;
    displayName: string | null;
  }) {
    if (j.displayName) return null;
    try {
      const chat = await this.call<{
        username?: string;
        first_name?: string;
        last_name?: string;
      }>('getChat', { chat_id: j.chatId }, { notModifiedIsOk: true });
      if (!chat) return null;
      const tgUsername = chat.username ?? j.tgUsername;
      const displayName =
        [chat.first_name, chat.last_name].filter(Boolean).join(' ') || j.displayName;
      if (tgUsername === j.tgUsername && displayName === j.displayName) return null;
      await this.prisma.telegramJoinRequest.update({
        where: { id: j.id },
        data: { tgUsername, displayName },
      });
      return { tgUsername, displayName };
    } catch {
      return null;
    }
  }

  /** Status counts for the Settings joins tab badges (not capped by the list limit). */
  async joinCounts() {
    const grouped = await this.prisma.telegramJoinRequest.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    const counts = { pending: 0, approved: 0, rejected: 0, total: 0 };
    for (const g of grouped) {
      const n = g._count._all;
      counts.total += n;
      if (g.status === 'PENDING') counts.pending = n;
      else if (g.status === 'APPROVED') counts.approved = n;
      else if (g.status === 'REJECTED') counts.rejected = n;
    }
    return counts;
  }

  /**
   * Administration: join drafts — by default PENDING; pass status=ALL for everything.
   * Server-side search + pagination (replaces the old hard take:100 that hid row 101+):
   * `q` matches display name, @username, chat id, or the LIVE bound user/driver name;
   * `total` counts the whole filtered set, so the UI can say "Showing 50 of 253".
   */
  async listJoins(status = 'PENDING', opts: { q?: string; page?: number; pageSize?: number } = {}) {
    const q = (opts.q ?? '').trim().toLowerCase();
    const size = Math.min(200, Math.max(1, Math.floor(Number(opts.pageSize) || 50)));
    const page = Math.max(1, Math.floor(Number(opts.page) || 1));
    const where: Record<string, unknown> = status && status !== 'ALL' ? { status } : {};
    // the bound-account search runs on the join rows (boundUserId/boundDriverId), the rest in SQL
    let boundChatIds: string[] | null = null;
    if (q) {
      const [hitUsers, hitDrivers] = await Promise.all([
        this.prisma.user.findMany({ where: { OR: [{ fullName: { contains: q, mode: 'insensitive' } }, { username: { contains: q, mode: 'insensitive' } }], telegramChatId: { not: null } }, select: { telegramChatId: true } }),
        this.prisma.driver.findMany({ where: { name: { contains: q, mode: 'insensitive' }, telegramChatId: { not: null } }, select: { telegramChatId: true } }),
      ]);
      boundChatIds = [...hitUsers.map((u) => u.telegramChatId), ...hitDrivers.map((d) => d.telegramChatId)].filter((c): c is string => !!c);
      where.OR = [
        { displayName: { contains: q, mode: 'insensitive' } },
        { tgUsername: { contains: q, mode: 'insensitive' } },
        { chatId: { contains: q } },
        ...(boundChatIds.length ? [{ chatId: { in: boundChatIds } }] : []),
      ];
    }
    const [rows, total] = await Promise.all([
      this.prisma.telegramJoinRequest.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * size,
        take: size,
      }),
      this.prisma.telegramJoinRequest.count({ where }),
    ]);
    // enrich approved rows with the LIVE binding state (an admin may have moved
    // the chat to another account afterwards — surface the drift)
    const users = await this.prisma.user.findMany({
      where: { telegramChatId: { not: null } },
      select: { id: true, username: true, fullName: true, telegramChatId: true, telegramUsername: true },
    });
    const drivers = await this.prisma.driver.findMany({
      where: { telegramChatId: { not: null } },
      select: { id: true, name: true, telegramChatId: true, telegramUsername: true },
    });
    // Rows that still lack an identity used to be refreshed inline here — one
    // sequential getChat per row, up to 20 — which made the APPROVED tab take
    // ~5s to render (14 of 24 rows were missing a username in prod). The list
    // must never wait on Telegram: return the stored values now and refresh in
    // the background so the next open already shows the fresh name.
    const enriched = rows.map((j) => j);
    let budget = 20;
    void Promise.all(
      rows.map(async (j) => {
        if (j.displayName || budget <= 0) return;
        budget -= 1;
        await this.refreshJoinProfile(j);
      }),
    ).catch(() => undefined);
    const items = enriched.map((j) => {
      const boundUser = users.find((u) => u.telegramChatId === j.chatId);
      const boundDriver = drivers.find((d) => d.telegramChatId === j.chatId);
      return {
        ...j,
        bound: boundUser
          ? { kind: 'user' as const, id: boundUser.id, name: `${boundUser.fullName} (${boundUser.username})`, telegramUsername: boundUser.telegramUsername }
          : boundDriver
            ? { kind: 'driver' as const, id: boundDriver.id, name: boundDriver.name, telegramUsername: boundDriver.telegramUsername }
            : null,
      };
    });
    return { rows: items, total, page, pageSize: size };
  }

  /**
   * Bind-history timeline for one Telegram chat — every join / bind / re-assign /
   * unbind / reject event recorded in the audit log, resolved to human labels.
   */
  async chatHistory(chatId: string) {
    const logs = await this.prisma.auditLog.findMany({
      where: {
        action: {
          in: [
            'TELEGRAM_JOIN_REQUESTED', 'TELEGRAM_JOIN_APPROVED', 'TELEGRAM_JOIN_REJECTED',
            'TELEGRAM_JOIN_REASSIGNED', 'TELEGRAM_USER_BOUND', 'TELEGRAM_DRIVER_BOUND',
            'TELEGRAM_ADMIN_UNBIND', 'TELEGRAM_JOIN_DELETED',
          ],
        },
        OR: [{ recordId: chatId }, { newValue: { path: ['chatId'], equals: chatId } }, { oldValue: { path: ['chatId'], equals: chatId } }],
      },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    return logs.map((l) => {
      const nv = (l.newValue ?? {}) as Record<string, unknown>;
      const ov = (l.oldValue ?? {}) as Record<string, unknown>;
      let label = l.action;
      let account: string | null = null;
      if (l.action === 'TELEGRAM_JOIN_REQUESTED') {
        label = 'Joined the bot (/start) — draft request';
      } else if (l.action === 'TELEGRAM_JOIN_APPROVED') {
        account = (nv.boundUser as string) ?? (nv.boundDriver as string) ?? null;
        label = 'Approved & linked';
      } else if (l.action === 'TELEGRAM_JOIN_REASSIGNED') {
        account = (nv.boundUser as string) ?? (nv.boundDriver as string) ?? null;
        label = typeof ov.holder === 'string' && ov.holder ? `Re-assigned (was ${ov.holder})` : 'Re-assigned';
      } else if (l.action === 'TELEGRAM_JOIN_REJECTED') {
        label = 'Join request rejected';
      } else if (l.action === 'TELEGRAM_USER_BOUND') {
        account = typeof l.username === 'string' ? l.username : null;
        label = 'Linked via /start code (self bind)';
      } else if (l.action === 'TELEGRAM_DRIVER_BOUND') {
        account = (nv.driver as string) ?? null;
        label = 'Linked via /start code (driver)';
      } else if (l.action === 'TELEGRAM_ADMIN_UNBIND') {
        label = 'Unlinked by Administration';
      } else if (l.action === 'TELEGRAM_JOIN_DELETED') {
        label = 'Deleted by Administration — removed from the join list';
      }
      // 'driver-telegram' / 'requester-telegram' are the bot's actor names, not
      // people — show a clear label instead of the raw bot name on this screen.
      // Apply the same rule to the account chip: its text comes from stored
      // audit fields, so an old row can still carry a raw bot name there.
      const cleanBotName = (v: string | null): string | null =>
        v === 'driver-telegram'
          ? 'the driver (Telegram)'
          : v === 'requester-telegram'
            ? 'the requester (Telegram)'
            : v;
      if (account) account = cleanBotName(account);
      if (l.action === 'TELEGRAM_JOIN_REASSIGNED' && typeof ov.holder === 'string' && ov.holder) {
        label = `Re-assigned (was ${cleanBotName(ov.holder)})`;
      }
      const byRaw = l.username ?? 'system';
      const by = cleanBotName(byRaw) ?? byRaw;
      return { at: l.createdAt, action: l.action, label, account, by };
    });
  }

  /**
   * Administration: move an APPROVED join's chat to a different system user or
   * driver (fixing a wrong "assign" — users mis-pick all the time).
   * The previous holder loses the chat atomically; both sides get a Telegram notice.
   */
  async reassignJoin(joinId: string, target: { userId?: string; driverId?: string }, actor: { userId: string; username: string }) {
    const join = await this.prisma.telegramJoinRequest.findUnique({ where: { id: joinId } });
    if (!join) throw new Error('Join request not found');
    if (join.status !== 'APPROVED') throw new Error('Only approved joins can be re-assigned');
    if (!target.userId === !target.driverId) throw new Error('Pick exactly one system user or driver');
    const tpl = await this.driverTemplates();

    const prevUser = await this.prisma.user.findFirst({ where: { telegramChatId: join.chatId } });
    const prevDriver = prevUser ? null : await this.prisma.driver.findFirst({ where: { telegramChatId: join.chatId } });
    const prevLabel = prevUser ? `${prevUser.fullName} (${prevUser.username})` : prevDriver?.name;

    if (target.userId) {
      const user = await this.prisma.user.findUnique({ where: { id: target.userId } });
      if (!user) throw new Error('User not found');
      const clash = await this.prisma.user.findFirst({ where: { telegramChatId: join.chatId, id: { not: user.id } } });
      if (clash && clash.id !== prevUser?.id) {
        throw new Error(`This chat is already linked to user "${clash.fullName}" — unbind first`);
      }
      if (prevUser?.id === user.id) throw new Error('Already linked to that user — pick a different account');
      await this.prisma.$transaction([
        // strip the chat from the previous holder (user or driver) in the same transaction
        ...(prevUser ? [this.prisma.user.update({ where: { id: prevUser.id }, data: { telegramChatId: null, telegramUsername: null } })] : []),
        ...(prevDriver ? [this.prisma.driver.update({ where: { id: prevDriver.id }, data: { telegramChatId: null, telegramUsername: null } })] : []),
        this.prisma.user.update({ where: { id: user.id }, data: { telegramChatId: join.chatId, telegramUsername: join.tgUsername } }),
        this.prisma.telegramJoinRequest.update({
          where: { id: joinId },
          data: { boundUserId: user.id, boundDriverId: null, decidedById: actor.userId, decidedAt: new Date() },
        }),
      ]);
      // politely tell the previous holder they were moved
      if (prevUser || prevDriver) {
        await this.call('sendMessage', {
          chat_id: join.chatId,
          text: fillTemplate(tpl.joinReassigned, { name: escapeHtml(user.fullName), prev: escapeHtml(prevLabel ?? 'another account') }),
        }).catch(() => undefined);
      }
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'TELEGRAM_JOIN_REASSIGNED', module: 'SETTINGS', recordId: joinId,
        oldValue: { chatId: join.chatId, holder: prevLabel },
        newValue: { chatId: join.chatId, boundUserId: user.id, boundUser: user.username },
      });
      return { ok: true, moved: prevLabel ?? null, to: user.fullName };
    }

    const driver = await this.prisma.driver.findUnique({ where: { id: target.driverId! } });
    if (!driver) throw new Error('Driver not found');
    if (driver.telegramChatId && driver.telegramChatId !== join.chatId) {
      throw new Error(`Driver ${driver.name} is already linked to another chat — unbind or re-link that one first`);
    }
    if (prevDriver?.id === driver.id) throw new Error('Already linked to that driver — pick a different driver');
    await this.prisma.$transaction([
      ...(prevUser ? [this.prisma.user.update({ where: { id: prevUser.id }, data: { telegramChatId: null, telegramUsername: null } })] : []),
      ...(prevDriver ? [this.prisma.driver.update({ where: { id: prevDriver.id }, data: { telegramChatId: null, telegramUsername: null } })] : []),
      this.prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: join.chatId, telegramUsername: join.tgUsername } }),
      this.prisma.telegramJoinRequest.update({
        where: { id: joinId },
        data: { boundDriverId: driver.id, boundUserId: null, decidedById: actor.userId, decidedAt: new Date() },
      }),
    ]);
    if (prevUser || prevDriver) {
      await this.call('sendMessage', {
        chat_id: join.chatId,
        text: fillTemplate(tpl.joinReassigned, { name: `driver ${escapeHtml(driver.name)}`, prev: escapeHtml(prevLabel ?? 'another account') }),
      }).catch(() => undefined);
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_JOIN_REASSIGNED', module: 'SETTINGS', recordId: joinId,
      oldValue: { chatId: join.chatId, holder: prevLabel },
      newValue: { chatId: join.chatId, boundDriverId: driver.id, boundDriver: driver.name },
    });
    // the newly linked driver may already hold an active assignment
    await this.resendActiveAssignments(driver.id);
    return { ok: true, moved: prevLabel ?? null, to: driver.name };
  }

  /** Administration: approve a join draft and bind it to the chosen AMS user or driver. */
  async approveJoin(joinId: string, target: { userId?: string; driverId?: string }, actor: { userId: string; username: string }) {
    const join = await this.prisma.telegramJoinRequest.findUnique({ where: { id: joinId } });
    if (!join) throw new Error('Join request not found');
    if (join.status !== 'PENDING') throw new Error(`Join request already ${join.status.toLowerCase()}`);
    if (!target.userId === !target.driverId) throw new Error('Pick exactly one system user or driver');
    const tpl = await this.driverTemplates();

    if (target.userId) {
      const user = await this.prisma.user.findUnique({ where: { id: target.userId } });
      if (!user) throw new Error('User not found');
      const clash = await this.prisma.user.findFirst({ where: { telegramChatId: join.chatId, id: { not: user.id } } });
      if (clash) throw new Error(`This Telegram account is already linked to user "${clash.fullName}" — unbind first`);
      await this.prisma.$transaction([
        this.prisma.user.update({
          where: { id: user.id },
          data: { telegramChatId: join.chatId, telegramUsername: join.tgUsername },
        }),
        this.prisma.telegramJoinRequest.update({
          where: { id: joinId },
          data: { status: 'APPROVED', boundUserId: user.id, decidedById: actor.userId, decidedAt: new Date() },
        }),
      ]);
      await this.call('sendMessage', {
        chat_id: join.chatId,
        text: fillTemplate(tpl.joinApprovedUser, { name: escapeHtml(user.fullName) }),
      });
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'TELEGRAM_JOIN_APPROVED', module: 'SETTINGS', recordId: joinId,
        newValue: { chatId: join.chatId, boundUserId: user.id, boundUser: user.username },
      });
      return { ok: true };
    }
    const driver = await this.prisma.driver.findUnique({ where: { id: target.driverId! } });
    if (!driver) throw new Error('Driver not found');
    if (driver.telegramChatId && driver.telegramChatId !== join.chatId) {
      throw new Error(`Driver ${driver.name} is already linked to another chat — regenerate the bind code or unbind first`);
    }
    await this.prisma.$transaction([
      this.prisma.driver.update({
        where: { id: driver.id },
        data: { telegramChatId: join.chatId, telegramUsername: join.tgUsername },
      }),
      this.prisma.telegramJoinRequest.update({
        where: { id: joinId },
        data: { status: 'APPROVED', boundDriverId: driver.id, decidedById: actor.userId, decidedAt: new Date() },
      }),
    ]);      await this.call('sendMessage', {
        chat_id: join.chatId,
        text: fillTemplate(tpl.joinApprovedDriver, { name: escapeHtml(driver.name) }),
      });
      // deliver any trip already assigned to this driver before they were linked
      await this.resendActiveAssignments(driver.id);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_JOIN_APPROVED', module: 'SETTINGS', recordId: joinId,
      newValue: { chatId: join.chatId, boundDriverId: driver.id, boundDriver: driver.name },
    });
    return { ok: true };
  }

  /** Administration: reject a join draft. */
  async rejectJoin(joinId: string, actor: { userId: string; username: string }) {
    const join = await this.prisma.telegramJoinRequest.findUnique({ where: { id: joinId } });
    if (!join) throw new Error('Join request not found');
    if (join.status !== 'PENDING') throw new Error(`Join request already ${join.status.toLowerCase()}`);
    await this.prisma.telegramJoinRequest.update({
      where: { id: joinId },
      data: { status: 'REJECTED', decidedById: actor.userId, decidedAt: new Date() },
    });
    await this.call('sendMessage', {
      chat_id: join.chatId,
      text: (await this.driverTemplates()).joinRejected,
    }).catch(() => undefined);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_JOIN_REJECTED', module: 'SETTINGS', recordId: joinId,
      oldValue: { chatId: join.chatId },
    });
    return { ok: true };
  }

  /**
   * Administration: permanently delete a join request from the list.
   * Approved joins are refused — unbind the chat first (that also drops the join
   * back to PENDING, where it can be deleted). Deleting a PENDING draft is safe:
   * if the person sends /start again they simply appear as a brand-new request.
   */
  async deleteJoin(joinId: string, actor: { userId: string; username: string }) {
    const join = await this.prisma.telegramJoinRequest.findUnique({ where: { id: joinId } });
    if (!join) throw new Error('Join request not found');
    if (join.status === 'APPROVED') throw new Error('This join is approved and linked — unbind it first, then delete');
    await this.prisma.telegramJoinRequest.delete({ where: { id: joinId } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_JOIN_DELETED', module: 'SETTINGS', recordId: joinId,
      oldValue: { chatId: join.chatId, status: join.status, tgUsername: join.tgUsername, displayName: join.displayName },
    });
    return { ok: true };
  }

  /** Bind a chat via /start <code> — USR- codes link a system user, DRV- codes a driver. */
  private async handleBind(rawCode: string, chatId: string, tgUsername?: string, displayName?: string) {
    const norm = rawCode.toUpperCase();
    const prefix = norm.slice(0, 4);
    const tpl = await this.driverTemplates();
    if (!CODE_PREFIXES.some((p) => prefix === p)) {
      await this.call('sendMessage', { chat_id: chatId, text: tpl.bindInvalid });
      return;
    }
    if (prefix === 'USR-') {
      const user = await this.prisma.user.findFirst({ where: { telegramBindCode: { startsWith: norm } } });
      // consume any pending join draft — the code flow supersedes it
      await this.prisma.telegramJoinRequest.updateMany({
        where: { chatId, status: 'PENDING' },
        data: { status: 'SUPERSEDED', displayName: displayName ?? null, tgUsername: tgUsername ?? null },
      });
      if (!user || !user.telegramBindCode) {
        await this.call('sendMessage', { chat_id: chatId, text: tpl.userBindInvalid });
        return;
      }
      if (Date.now() - this.codeCreatedAt(user.telegramBindCode) > BIND_CODE_TTL_MS) {
        await this.call('sendMessage', { chat_id: chatId, text: tpl.userBindExpired });
        return;
      }
      const clash = await this.prisma.user.findFirst({ where: { telegramChatId: chatId, id: { not: user.id } } });
      if (clash) {
        await this.call('sendMessage', {
          chat_id: chatId,
          text: fillTemplate(tpl.userBindInUse, { name: clash.fullName }),
        });
        return;
      }
      await this.prisma.user.update({
        where: { id: user.id },
        data: { telegramChatId: chatId, telegramBindCode: null, telegramUsername: tgUsername ?? null },
      });
      await this.call('sendMessage', {
        chat_id: chatId,
        text: fillTemplate(tpl.userBindLinked, { name: user.fullName }),
      });
      await this.audit.log({
        action: 'TELEGRAM_USER_BOUND', module: 'AUTH', recordId: user.id,
        username: user.username, newValue: { telegramUsername: tgUsername ?? null, chatId },
      });
      return;
    }
    // DRV- code: link a driver
    const driver = await this.prisma.driver.findFirst({ where: { telegramBindCode: { startsWith: norm } } });
    await this.prisma.telegramJoinRequest.updateMany({
      where: { chatId, status: 'PENDING' },
      data: { status: 'SUPERSEDED', displayName: displayName ?? null, tgUsername: tgUsername ?? null },
    });
    if (!driver || !driver.telegramBindCode) {
      await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).driverBindInvalid });
      return;
    }
    if (Date.now() - this.codeCreatedAt(driver.telegramBindCode) > BIND_CODE_TTL_MS) {
      await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).driverBindExpired });
      return;
    }
    if (driver.telegramChatId && driver.telegramChatId !== chatId) {
      await this.call('sendMessage', {
        chat_id: chatId,
        text: (await this.driverTemplates()).driverBindInUse,
      });
      return;
    }
    await this.prisma.driver.update({
      where: { id: driver.id },
      data: { telegramChatId: chatId, telegramBindCode: null, telegramUsername: tgUsername ?? null },
    });
    await this.audit.log({
      action: 'TELEGRAM_DRIVER_BOUND', module: 'FLEET', recordId: driver.id,
      newValue: { chatId, driver: driver.name, telegramUsername: tgUsername ?? null },
    });
    // the driver may already hold an active assignment (assigned before linking)
    await this.resendActiveAssignments(driver.id);
    await this.call('sendMessage', {
      chat_id: chatId,
      text: fillTemplate((await this.driverTemplates()).driverBindLinked, { name: driver.name }),
    });
  }

  private codeCreatedAt(code: string): number {
    // Codes are `<PREFIX>-<base36 timestamp>-<rand>` — timestamp is embedded on generation
    const parts = code.split('-');
    const ts = Number.parseInt(parts[1] ?? '', 36);
    return Number.isFinite(ts) ? ts : 0;
  }

  /** Generate a bind code for a system user (self-service, Profile → Telegram). */
  async regenerateUserBindCode(userId: string) {
    const code = `USR-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    await this.prisma.user.update({ where: { id: userId }, data: { telegramBindCode: code } });
    return code;
  }

  /** Binding state for the Profile UI. */
  async userBinding(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { telegramChatId: true, telegramBindCode: true, telegramUsername: true },
    });
    return {
      telegramChatId: user?.telegramChatId ?? null,
      telegramBindCode: user?.telegramBindCode ?? null,
      telegramUsername: user?.telegramUsername ?? null,
    };
  }

  /** Unbind a user's chat (self-service or admin). */
  async unbindUser(userId: string) {
    await this.prisma.user.update({
      where: { id: userId },
      data: { telegramChatId: null, telegramBindCode: null, telegramUsername: null },
    });
  }

  /**
   * Administration: release an approved chat from its holder (user or driver).
   * The chat itself is told what happened; the join row flips back to PENDING so
   * the same Telegram account can be re-linked (or the person re-/starts).
   */
  async unbindJoinChat(joinId: string, actor: { userId: string; username: string }) {
    const join = await this.prisma.telegramJoinRequest.findUnique({ where: { id: joinId } });
    if (!join) throw new Error('Join request not found');
    const prevUser = await this.prisma.user.findFirst({ where: { telegramChatId: join.chatId } });
    const prevDriver = prevUser ? null : await this.prisma.driver.findFirst({ where: { telegramChatId: join.chatId } });
    if (!prevUser && !prevDriver) throw new Error('This chat is not linked to any account');
    const prevLabel = prevUser ? `${prevUser.fullName} (${prevUser.username})` : prevDriver?.name ?? 'unknown';

    await this.prisma.$transaction([
      prevUser
        ? this.prisma.user.update({ where: { id: prevUser.id }, data: { telegramChatId: null, telegramUsername: null } })
        : this.prisma.driver.update({ where: { id: prevDriver!.id }, data: { telegramChatId: null, telegramUsername: null } }),
      this.prisma.telegramJoinRequest.update({
        where: { id: joinId },
        data: { status: 'PENDING', boundUserId: null, boundDriverId: null, decidedById: null, decidedAt: null },
      }),
    ]);

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TELEGRAM_ADMIN_UNBIND', module: 'SETTINGS', recordId: joinId,
      oldValue: { chatId: join.chatId, holder: prevLabel },
      newValue: { chatId: join.chatId, holder: prevLabel, via: 'joins-ui' },
    });

    const tpl = await this.driverTemplates();
    await this.call('sendMessage', {
      chat_id: join.chatId,
      text: fillTemplate(tpl.tgUnlinkNotice, { name: escapeHtml(prevLabel) }),
    }).catch(() => undefined);

    return { unbound: prevLabel };
  }

  /**
   * Push the ACTIVE assignment card(s) to a freshly (re)bound driver's chat —
   * covers "assigned first, linked later": without this, a driver who binds after
   * the assignment never receives the trip card (sendAssignment is assign-time only).
   */
  async resendActiveAssignments(driverId: string) {
    try {
      const assignments = await this.prisma.carAssignment.findMany({
        where: { driverId, releasedAt: null },
        select: {
          id: true,
          telegramMessageId: true,
          releasedAt: true,
          driverBackAtOfficeAt: true,
          endOdoAt: true,
          startOdoKm: true,
          startOdoAt: true,
          driverArrivedAt: true,
          pendingOdoStage: true,
          departedAt: true,
          trip: { select: { status: true } },
          request: { select: { carRequest: { select: { startDate: true } } } },
        },
        take: 3, // requestId is unique on car_assignments — at most one active per request
      });
      for (const a of assignments) {
        // A future assignment's card is still deferred; the T-20 sweep sends it.
        if (!a.telegramMessageId && !isDriverCardDue(a.request?.carRequest?.startDate)
          && !isAssignmentStarted(a)) continue;
        await this.sendAssignment(a.id);
      }
      // §23 T10 — a driver who binds after the swap also needs the Old Car
      // Return card for their old RETURNING leg (the assignment projection
      // now points at the new driver/vehicle).
      const legTable: any = this.prisma.carTripLeg;
      if (typeof legTable?.findMany === 'function') {
        const returning = await legTable.findMany({
          where: { driverId, status: 'RETURNING', driverBackAtOfficeAt: null },
          select: { id: true },
          take: 3,
        });
        for (const leg of returning ?? []) {
          await this.sendLegReturnCard(leg.id);
        }
      }
    } catch (e) {
      this.logger.warn(`resendActiveAssignments failed: ${(e as Error).message}`);
    }
  }

  /** Bot identity for the Settings/Profile UI (@botname from getMe). */
  async getMe(): Promise<{ username?: string; configured: boolean }> {
    const { token } = await this.config();
    if (!token) return { configured: false };
    const res = await this.call<{ username?: string }>('getMe');
    return { username: res?.username, configured: true };
  }

  // -------------------------------------------------------------- callbacks

  /**
   * Acknowledge an announcement straight from the Telegram button. The chat
   * must be bound to a user who is in the announcement's audience — upserts
   * the ack timestamp, repaints the button, and tells Administration in-app.
   */
  /**
   * 🏁 "End meeting" on the room-assigned card (mtgend:<requestId>). The chat
   * must be bound to the requester (or a user with meeting-rooms.assign);
   * MeetingRoomsService.complete re-checks the same rule, so a forwarded tap
   * cannot end someone else's meeting. On success the room frees at once.
   */
  private async handleMeetingEnd(requestId: string, fromChatId: string, callbackId: string) {
    const reply = (text: string) => this.call('answerCallbackQuery', { callback_query_id: callbackId, text });
    const tpl = await this.driverTemplates();
    if (!this.meetingEndRef) {
      await reply(tpl.meetEndHandlerNotReady);
      return;
    }
    const user = await this.prisma.user.findFirst({ where: { telegramChatId: fromChatId }, select: { id: true, fullName: true } });
    if (!user) {
      await reply(tpl.meetEndChatNotLinked);
      return;
    }
    const actor = { userId: user.id, username: user.fullName };
    const req = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { status: true, docNumber: true },
    });
    if (!req) {
      await reply(tpl.meetEndRequestNotFound);
      return;
    }
    if (req.status !== 'IN_PROGRESS') {
      await reply(req.status === 'COMPLETED' ? tpl.meetEndAlreadyEnded : tpl.meetEndNotLive);
      return;
    }
    if (!(await this.meetingEndRef.canComplete(requestId, actor))) {
      await reply(tpl.meetEndNoPermission);
      return;
    }
    try {
      await this.meetingEndRef.complete(requestId, actor);
    } catch (e) {
      await reply((e as Error).message || tpl.meetEndFailed);
      return;
    }
    // repaint the card button as done, like the announcement ack
    const msgId = this.callbackMessages.get(`${fromChatId}:${callbackId}`);
    if (msgId) {
      await this.call('editMessageReplyMarkup', {
        chat_id: fromChatId,
        message_id: msgId,
        reply_markup: { inline_keyboard: [[{ text: tpl.meetEndDoneButton, callback_data: 'noop' }]] },
      }).catch(() => undefined);
    }
    await reply(fillTemplate(tpl.meetEndToast, { doc: req.docNumber }));
  }

  /** ⏱ Extend time card (mtgx:) — open options, then apply +15/+30/+60/+120. */
  private async handleMeetingExtend(data: string, fromChatId: string, callbackId: string, messageId?: number) {
    const reply = (text: string) => this.call('answerCallbackQuery', { callback_query_id: callbackId, text });
    const tpl = await this.driverTemplates();
    if (!this.meetingExtendRef) {
      await reply(tpl.meetExtendNotReady);
      return;
    }
    const user = await this.prisma.user.findFirst({ where: { telegramChatId: fromChatId }, select: { id: true, fullName: true } });
    if (!user) {
      await reply(tpl.meetEndChatNotLinked);
      return;
    }
    const actor = { userId: user.id, username: user.fullName };
    const rest = data.slice('mtgx:'.length);
    const sep = rest.indexOf(':');
    const requestId = sep >= 0 ? rest.slice(0, sep) : rest;
    const minutes = sep >= 0 ? Number(rest.slice(sep + 1)) : 0;
    const msgId = messageId ?? this.callbackMessages.get(`${fromChatId}:${callbackId}`);
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    if (!minutes) {
      const req = await this.prisma.requestDocument.findUnique({
        where: { id: requestId },
        select: {
          docNumber: true, status: true,
          meetingRequest: { select: { title: true, endTime: true, roomId: true, room: { select: { name: true } } } },
        },
      });
      if (!req || !req.meetingRequest) {
        await reply(tpl.meetEndRequestNotFound);
        return;
      }
      if (req.status !== 'IN_PROGRESS' || !req.meetingRequest.roomId) {
        await reply(tpl.meetEndNotLive);
        return;
      }
      if (!(await this.meetingExtendRef.canExtend(requestId, actor))) {
        await reply(tpl.meetEndNoPermission);
        return;
      }
      const text = fillTemplate(tpl.meetExtendCard, {
        doc: esc(req.docNumber),
        title: esc(req.meetingRequest.title),
        room: esc(req.meetingRequest.room?.name ?? ''),
        end: esc(yangonShort(req.meetingRequest.endTime)),
      });
      const kb = {
        inline_keyboard: [
          [
            { text: tpl.meetExtendBtn15, callback_data: `mtgx:${requestId}:15` },
            { text: tpl.meetExtendBtn30, callback_data: `mtgx:${requestId}:30` },
          ],
          [
            { text: tpl.meetExtendBtn60, callback_data: `mtgx:${requestId}:60` },
            { text: tpl.meetExtendBtn120, callback_data: `mtgx:${requestId}:120` },
          ],
          [{ text: tpl.meetEndMeetingButton, callback_data: `mtgend:${requestId}` }],
        ],
      };
      if (msgId) await this.editMessage(fromChatId, msgId, text, kb).catch(() => false);
      else await this.sendRaw(fromChatId, text, { reply_markup: kb }).catch(() => false);
      await reply(tpl.meetExtendChooseToast);
      return;
    }

    try {
      const res = await this.meetingExtendRef.extend(requestId, minutes, actor);
      const text = fillTemplate(tpl.meetExtendedCard, {
        doc: esc(res.docNumber),
        title: esc(res.title),
        room: esc(res.roomName),
        end: esc(yangonShort(res.newEnd)),
      });
      const kb = {
        inline_keyboard: [
          [{ text: tpl.meetExtendTimeButton, callback_data: `mtgx:${requestId}` }],
          [{ text: tpl.meetEndMeetingButton, callback_data: `mtgend:${requestId}` }],
        ],
      };
      if (msgId) await this.editMessage(fromChatId, msgId, text, kb).catch(() => false);
      else await this.sendRaw(fromChatId, text, { reply_markup: kb }).catch(() => false);
      await reply(fillTemplate(tpl.meetExtendToast, { end: yangonShort(res.newEnd) }));
    } catch (e) {
      await reply(((e as Error).message || tpl.meetEndFailed).slice(0, 190));
    }
  }

  /** 📩 Participant Join / Busy tap on their invitation card. */
  private async handleMeetingRsvp(data: string, fromChatId: string, callbackId: string) {
    const reply = (text: string) => this.call('answerCallbackQuery', { callback_query_id: callbackId, text });
    const tpl = await this.driverTemplates();
    if (!this.meetingRsvpRef) {
      await reply(tpl.meetEndHandlerNotReady);
      return;
    }
    const user = await this.prisma.user.findFirst({ where: { telegramChatId: fromChatId }, select: { id: true, fullName: true } });
    if (!user) {
      await reply(tpl.meetEndChatNotLinked);
      return;
    }
    const rest = data.slice('mtgr:'.length);
    const sep = rest.lastIndexOf(':');
    const requestId = sep >= 0 ? rest.slice(0, sep) : rest;
    const action = sep >= 0 ? rest.slice(sep + 1) : '';
    try {
      const res = await this.meetingRsvpRef.respond(requestId, { userId: user.id, username: user.fullName }, action);
      const msgId = this.callbackMessages.get(`${fromChatId}:${callbackId}`);
      if (msgId) {
        const stamp = res.rsvp === 'BUSY' ? tpl.meetRsvpBusyStamp : tpl.meetRsvpJoinedStamp;
        await this.call('editMessageReplyMarkup', {
          chat_id: fromChatId,
          message_id: msgId,
          reply_markup: { inline_keyboard: [[{ text: stamp, callback_data: 'noop' }]] },
        }).catch(() => undefined);
      }
      await reply(
        res.rsvp === 'BUSY'
          ? fillTemplate(tpl.meetRsvpBusyToast, { title: res.title })
          : fillTemplate(tpl.meetRsvpJoinToast, { title: res.title }),
      );
    } catch (e) {
      await reply(((e as Error).message || tpl.meetEndFailed).slice(0, 190));
    }
  }

  private async handleAnnouncementAck(announcementId: string, fromChatId: string, callbackId: string) {
    const tpl = await this.driverTemplates();
    const user = await this.prisma.user.findFirst({ where: { telegramChatId: fromChatId }, select: { id: true, fullName: true } });
    if (!user) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.ackNotLinked });
      return;
    }
    const a = await this.prisma.announcement.findUnique({ where: { id: announcementId }, select: { id: true, code: true, title: true, requiresAck: true, status: true } });
    if (!a || a.status !== 'PUBLISHED' || !a.requiresAck) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.ackClosed });
      return;
    }
    // a bound user who was never targeted is told politely (no ack is recorded)
    const targeted = await isAnnouncementTargeted(this.announcementsRef, announcementId, user.id);
    if (!targeted) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.ackNotTargeted });
      return;
    }
    const read = await this.prisma.announcementRead.findUnique({
      where: { announcementId_userId: { announcementId, userId: user.id } },
    });
    if (read?.ackAt) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.ackAlready });
      return;
    }
    await this.prisma.announcementRead.upsert({
      where: { announcementId_userId: { announcementId, userId: user.id } },
      update: { ackAt: new Date(), readAt: read?.readAt ?? new Date() },
      create: { announcementId, userId: user.id, readAt: new Date(), ackAt: new Date() },
    });
    await this.audit.log({
      userId: user.id, username: user.fullName,
      action: 'ANNOUNCEMENT_ACKED', module: 'ANNOUNCEMENT', recordId: announcementId,
      newValue: { code: a.code, via: 'telegram' },
    });
    // repaint the message button as done
    const msgId = this.callbackMessages.get(`${fromChatId}:${callbackId}`);
    if (msgId) {
      await this.call('editMessageReplyMarkup', {
        chat_id: fromChatId,
        message_id: msgId,
        reply_markup: { inline_keyboard: [[{ text: tpl.ackButtonDone, callback_data: 'noop' }]] },
      }).catch(() => undefined);
    }
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: fillTemplate(tpl.ackThanks, { name: user.fullName }) });
  }

  /** Phase 2C/3D helper: another live trip of this driver (same group exempt). */
  private async otherLiveTripFor(a: any): Promise<{ request?: { docNumber?: string | null } | null } | null> {
    const driverId = a?.driverId ?? a?.driver?.id;
    if (!driverId) return null;
    try {
      return await driverLiveAssignment(this.prisma, driverId, {
        excludeRequestId: a?.requestId ?? undefined,
        sharedTripId: a?.carRequest?.sharedTripId ?? null,
      });
    } catch (e) {
      this.logger.warn(`next-trip guard check failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** Phase 3D guard for odometer paths that only carry an assignment id. */
  private async checkOdoGuard(assignmentId: string): Promise<{ doc: string } | null> {
    try {
      const row = await (this.prisma as any).carAssignment.findUnique({
        where: { id: assignmentId },
        select: {
          driverId: true,
          requestId: true,
          carRequest: { select: { sharedTripId: true } },
          request: { select: { docNumber: true } },
        },
      });
      if (!row?.driverId) return null;
      const other = await this.otherLiveTripFor(row);
      if (!other) return null;
      return { doc: other.request?.docNumber ?? row.request?.docNumber ?? '—' };
    } catch (e) {
      this.logger.warn(`odometer next-trip guard failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** Driver acknowledged Administration's Edit Trip Details notice: record it and clean the message. */
  private async handleTripChangeAck(
    assignmentId: string,
    fromChatId: string,
    callbackId: string,
  ): Promise<void> {
    const tpl = await this.driverTemplates();
    if (!assignmentId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastInvalidRequest });
      return;
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        requestId: true,
        driver: { select: { name: true, telegramChatId: true } },
        request: { select: { docNumber: true } },
      },
    }).catch(() => null);
    if (!a) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAssignmentNotFound });
      return;
    }
    if (!a.driver?.telegramChatId || a.driver.telegramChatId !== fromChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoPermission });
      return;
    }
    const db = this.driverMessagesDb();
    let rows: any[] = [];
    if (typeof db?.findMany === 'function') {
      rows = await db.findMany({
        where: { assignmentId, role: 'TRIP_CHANGE', cleanupStatus: null },
        orderBy: { createdAt: 'asc' },
      }).catch(() => []);
    }
    const active = Array.isArray(rows) ? rows.filter((r) => String(r.chatId ?? '') === fromChatId) : [];
    if (!active.length) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAlreadyRecorded });
      return;
    }
    const messageIds = active.map((r) => Number(r.messageId)).filter((n) => Number.isFinite(n) && n > 0);
    const driverName = a.driver?.name?.trim() || 'driver-telegram';
    try {
      await this.audit.log({
        username: driverName,
        action: 'CAR_TRIP_CHANGE_ACKNOWLEDGED',
        module: 'CARS',
        recordId: a.requestId,
        newValue: {
          assignmentId,
          messageIds,
          ...(a.request?.docNumber ? { docNumber: a.request.docNumber } : {}),
        },
      });
    } catch (e) {
      this.logger.warn(`trip change ack audit failed on ${assignmentId}: ${(e as Error).message}`);
    }
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.tripChangeAckToast });
    const outcomes = await this.cleanupDriverChatMessages(
      fromChatId,
      active.map((r) => ({ messageId: Number(r.messageId), kind: 'BOT' as const })),
      { maxAttempts: 2, retryDelayMs: 250 },
    ).catch(() => [] as DriverMessageCleanupOutcome[]);
    const byId = new Map(outcomes.map((o) => [Number(o.messageId), o]));
    const now = new Date();
    for (const row of active) {
      const outcome = byId.get(Number(row.messageId));
      if (!db?.update) continue;
      await db.update({
        where: { id: row.id },
        data: {
          state: 'ACKED',
          cleanupStatus: outcome ? this.cleanupStatusFor(outcome) : 'FAILED',
          cleanupAttemptedAt: now,
          deletedAt: outcome && ['DELETED', 'NOT_FOUND', 'ARCHIVED'].includes(outcome.status) ? now : row.deletedAt ?? null,
          lastError: outcome?.error ?? null,
        },
      }).catch(() => undefined);
    }
    try {
      this.events.publish('assignment.updated', { requestId: a.requestId });
      this.events.publish('request.updated', { requestId: a.requestId });
    } catch {
      /* SSE push is best-effort */
    }
  }

  /** Driver acknowledged the Share Trip notice: audited, delete the notice, repaint the card. */
  private async handleShareNoticeAck(
    assignmentId: string,
    fromChatId: string,
    callbackId: string,
  ): Promise<void> {
    const tpl = await this.driverTemplates();
    if (!assignmentId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastInvalidRequest });
      return;
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        requestId: true,
        driver: { select: { name: true, telegramChatId: true } },
        request: { select: { docNumber: true } },
      },
    }).catch(() => null);
    if (!a) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAssignmentNotFound });
      return;
    }
    if (!a.driver?.telegramChatId || a.driver.telegramChatId !== fromChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoPermission });
      return;
    }
    const db = this.driverMessagesDb();
    let rows: any[] = [];
    if (typeof db?.findMany === 'function') {
      rows = await db.findMany({
        where: { assignmentId, role: 'SHARE_JOIN', cleanupStatus: null },
        orderBy: { createdAt: 'asc' },
      }).catch(() => []);
    }
    const active = Array.isArray(rows) ? rows.filter((r) => String(r.chatId ?? '') === fromChatId) : [];
    if (!active.length) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAlreadyRecorded });
      return;
    }
    const messageIds = active.map((r) => Number(r.messageId)).filter((n) => Number.isFinite(n) && n > 0);
    const driverName = a.driver?.name?.trim() || 'driver-telegram';
    let sharedTripDocs: string[] = [];
    try {
      const ctx = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { carRequest: { select: { sharedTripId: true } } },
      }).catch(() => null);
      const group = ctx?.carRequest?.sharedTripId;
      if (group && typeof (this.prisma.requestDocument as any)?.findMany === 'function') {
        const docs = await this.prisma.requestDocument.findMany({
          where: { docType: 'CAR_REQUEST', status: { in: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] }, carRequest: { sharedTripId: group } },
          select: { docNumber: true },
        }).catch(() => []);
        sharedTripDocs = (Array.isArray(docs) ? docs : [])
          .map((d: any) => String(d?.docNumber ?? ''))
          .filter(Boolean);
      }
    } catch {
      /* audit enrichment is best-effort */
    }
    try {
      await this.audit.log({
        username: driverName,
        action: 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED',
        module: 'CARS',
        recordId: a.requestId,
        newValue: {
          assignmentId,
          messageIds,
          ...(a.request?.docNumber ? { docNumber: a.request.docNumber } : {}),
          ...(sharedTripDocs.length ? { sharedTripDocs } : {}),
        },
      });
    } catch (e) {
      this.logger.warn(`share notice ack audit failed on ${assignmentId}: ${(e as Error).message}`);
    }
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.tripChangeAckToast });
    const outcomes = await this.cleanupDriverChatMessages(
      fromChatId,
      active.map((r) => ({ messageId: Number(r.messageId), kind: 'BOT' as const })),
      { maxAttempts: 2, retryDelayMs: 250 },
    ).catch(() => [] as DriverMessageCleanupOutcome[]);
    const byId = new Map(outcomes.map((o) => [Number(o.messageId), o]));
    const now = new Date();
    for (const row of active) {
      const outcome = byId.get(Number(row.messageId));
      if (!db?.update) continue;
      await db.update({
        where: { id: row.id },
        data: {
          state: 'ACKED',
          cleanupStatus: outcome ? this.cleanupStatusFor(outcome) : 'FAILED',
          cleanupAttemptedAt: now,
          deletedAt: outcome && ['DELETED', 'NOT_FOUND', 'ARCHIVED'].includes(outcome.status) ? now : row.deletedAt ?? null,
          lastError: outcome?.error ?? null,
        },
      }).catch(() => undefined);
    }
    // Ack refreshes the card in place (stale notice is gone; shared rider stays).
    await this.repaintDriverCards(assignmentId).catch(() => undefined);
    try {
      this.events.publish('assignment.updated', { requestId: a.requestId });
      this.events.publish('request.updated', { requestId: a.requestId });
    } catch {
      /* SSE push is best-effort */
    }
  }

  private async handleCallback(data: string, fromChatId: string, callbackId: string) {
    const parts = data.split(':');
    let action = parts[0];
    const assignmentId = parts[1];
    if (!assignmentId) return;
    // ✅-labelled (grayed) buttons on a finished stage — acknowledge politely, change nothing
    if (action === 'noop') {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastAlreadyDone });
      return;
    }
    // 🤝 Driver handover: callback data is takeover:<newLegId> or handover:<oldLegId>.
    if (action === 'takeover' || action === 'handover') {
      await this.handleHandoverCallback(action, assignmentId, fromChatId, callbackId);
      return;
    }
    // 🏁 Old-leg return: callback data is legback:<oldLegId> — verified against the leg's driver.
    if (action === 'legback') {
      await this.handleLegBackCallback(assignmentId, fromChatId, callbackId);
      return;
    }
    // ⏰ Delay (driver-reported ETA): data = eta:<minutes>:<assignmentId>, minutes=0
    // meaning "offer the quick options". Handled BEFORE the standard lookup — the
    // assignment id rides in slot 3 here, not slot 2.
    if (action === 'eta') {
      const minutes = Number(assignmentId);
      const targetId = data.split(':')[2] ?? '';
      if (!Number.isFinite(minutes) || !targetId) {
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastDelayBadRequest });
        return;
      }
      if (minutes === 0) {
        const tpl = await this.driverTemplates();
        const options: { text: string; minutes: number }[] = [
          { text: tpl.etaMinutes30, minutes: 30 },
          { text: tpl.etaMinutes60, minutes: 60 },
          { text: tpl.etaMinutes180, minutes: 180 },
        ];
        await this.call('sendMessage', {
          chat_id: fromChatId,
          text: tpl.etaAskPrompt,
          reply_markup: {
            inline_keyboard: [
              ...options.map((o) => [{ text: o.text, callback_data: `eta:${o.minutes}:${targetId}` }]),
              [{ text: tpl.etaCustomButton, callback_data: `etacustom:${targetId}` }],
            ],
          },
        });
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.etaChooseToast });
        return;
      }
      if (!this.etaRef) {
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: 'ETA handler not ready' });
        return;
      }
      await this.etaRef.reportEta(targetId, minutes, fromChatId, callbackId);
      return;
    }
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        driver: true,
        vehicle: true,
        carRequest: { select: { destination: true, pickupLocation: true, startDate: true, endDate: true, timeSlot: true, purpose: true, sharedTripId: true } },
        request: { select: { id: true, docNumber: true, requesterId: true, requester: { select: { fullName: true, employee: { select: { phone: true } } } } } },
      },
    });
    if (!assignment) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastAssignmentNotFound });
      return;
    }
    // Security: only the bound driver's chat may act on their assignment
    if (!assignment.driver?.telegramChatId || assignment.driver.telegramChatId !== fromChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastNoPermission });
      return;
    }
    // Stale-card guard: re-assigning rewrites the same assignment row and sends a
    // fresh card, but the OLD message keeps its buttons forever — Telegram cannot
    // delete what the driver already scrolled to, and both cards look identical.
    // A tap on the old one used to stamp the NEW trip as Noted / Ready / Back
    // (the row is shared, so the write had no way to tell the cards apart).
    // The assignment stores the message id of the card it last sent; only a tap
    // on THAT message may drive the stage. Missing ids (map trimmed, older card,
    // repaint before the id was stored) stay permissive rather than locking the
    // driver out of their own trip.
    // Prompt buttons (backtap / notedtap / departtap) live on their own prompt
    // message, not the assignment card, so they must not hit the stale-card
    // guard; the driver-binding check above already ran.
    const promptTap = action === 'backtap' || action === 'notedtap' || action === 'departtap';
    if (action === 'backtap') action = 'returned';
    else if (action === 'notedtap') action = 'noted';
    else if (action === 'departtap') action = 'depart';
    const tappedMessageId = this.callbackMessages.get(`${fromChatId}:${callbackId}`);
    if (!promptTap && tappedMessageId && assignment.telegramMessageId && String(tappedMessageId) !== assignment.telegramMessageId) {
      await this.call('answerCallbackQuery', {
        callback_query_id: callbackId,
        text: (await this.driverTemplates()).toastStaleMessage,
      });
      return;
    }
    // Phase 5 — driver reports a breakdown after departure → location/photo/End Odometer → WAITING_REPLACEMENT.
    if (action === 'issue') {
      if ((assignment as any).issueReportedAt) {
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastAlreadyDone });
        return;
      }
      if (!this.issueRef) {
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: 'Issue handler not ready' });
        return;
      }
      const issueTpl = await this.driverTemplates();
      const armedAt = Date.now();
      this.pendingIssue.set(fromChatId, {
        assignmentId: assignment.id,
        requestId: assignment.requestId,
        driverName: assignment.driver?.name ?? 'driver',
        step: 'LOCATION',
        at: armedAt,
      });
      setTimeout(() => {
        const cur = this.pendingIssue.get(fromChatId);
        if (cur?.at === armedAt) this.pendingIssue.delete(fromChatId);
      }, 10 * 60_000).unref?.();
      await this.call('sendMessage', { chat_id: fromChatId, text: this.issuePrompt(issueTpl, 'LOCATION') });
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: issueTpl.issueStartToast });
      return;
    }
    // Phase 3D runtime next-trip guard: Ready/Back/Depart (including old or
    // stale card taps) must not move a driver who still has ANOTHER live trip.
    // Shared/convoy group is exempt (driverLiveAssignment handles it).
    if (action === 'arrived' || action === 'returned' || action === 'depart' || action === 'b2b') {
      const blocked = await this.otherLiveTripFor(assignment);
      if (blocked) {
        const doc = blocked.request?.docNumber ?? '—';
        this.logger.warn(`next-trip guard blocked ${action} on ${assignmentId}: driver still has live trip ${doc}`);
        await this.call('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: fillTemplate((await this.driverTemplates()).nextTripBlockedToast, { doc }),
        });
        return;
      }
    }
    // Phase 3A — Depart is its own tap after Ready/start odo and before Back.
    // It writes departedAt (leg → DEPARTED), sends the requester ETA card once,
    // and moves the requester-ETA trigger off Ready.
    if (action === 'depart') {
      const { toastAlreadyDone, gateReadyFirstToast, departDoneToast } = await this.driverTemplates();
      if (assignment.driverBackAtOfficeAt || (assignment as any).departedAt) {
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: toastAlreadyDone });
        return;
      }
      if (!assignment.driverArrivedAt || assignment.startOdoKm == null) {
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: gateReadyFirstToast });
        return;
      }
      const now = new Date();
      const updated = await this.applyAckStage(assignment.id, { departedAt: now } as any, 'depart');
      await this.sendRequesterEtaCard(assignment.id).catch(() => undefined);
      await this.editStageMessage(updated);
      await this.audit.log({
        action: 'DRIVER_DEPARTED',
        module: 'CARS',
        recordId: updated.request.id,
        username: updated.driver?.name ?? 'driver',
        newValue: { departedAt: (updated as any).departedAt ?? now, startOdoKm: assignment.startOdoKm, driverArrivedAt: assignment.driverArrivedAt },
      });
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: departDoneToast });
      return;
    }
    // "🏁 Back at Office — BOTH trips": two-tap confirm (arm → confirm within 30s)
    // — completing two requests from one tap must never be a single accidental press.
    // (AFTER the driver-binding check above — closing trips is a driver-only power.)
    if (action === 'b2b') {
      // 🛣️ Kilo gate — closing BOTH rides still needs the return photo + number
      // first (one reading covers the shared car). No stamp, no vehicle release.
      if (assignment.endOdoKm == null) {
        await this.askVehicleConfirm(assignmentId, 'BACK').catch(() => undefined);
        await this.call('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: (await this.driverTemplates()).bothNeedOdoToast,
        });
        return;
      }
      if (this.pendingCombinedBack.get(fromChatId) === assignmentId) {
        this.pendingCombinedBack.delete(fromChatId);
        try {
          await this.combinedBackAtOffice(assignmentId, { username: assignment.driver.name || 'driver-telegram' });
        } catch {
          /* the toast below still answers — completion failures surface via the per-trip stamps */
        }
        await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).bothDoneToast });
        return;
      }
      this.pendingCombinedBack.set(fromChatId, assignmentId);
      setTimeout(() => this.pendingCombinedBack.delete(fromChatId), 30_000).unref?.();
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).bothConfirmToast });
      return;
    }
    if (action === 'etacustom') {
      // arm the free-text ETA entry: the driver's next message becomes the ETA
      // (the assignment was already auth-checked above — this chat owns the card)
      this.pendingEtaCustom.set(fromChatId, { assignmentId: assignmentId, at: Date.now() });
      setTimeout(() => this.pendingEtaCustom.delete(fromChatId), 10 * 60_000).unref?.();
      const tpl = await this.driverTemplates();
      await this.call('sendMessage', {
        chat_id: fromChatId,
        text: tpl.etaCustomPrompt,
      });
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.etaTypeTimeToast });
      return;
    }
    // 🛣️ KILO GATE — "Ready" and "Back at Office" are only stamped once the
    // driver's dashboard PHOTO and the NUMBER are both recorded. A tap alone arms
    // the capture (persisted on the row) and answers with the prompt; the confirm
    // card finishes it and finishKiloGate() stamps the stage at that moment.
    // A trip whose reading is already on the row (older data, or Administration
    // entered it in AMS) keeps the old one-tap behaviour — never lock a driver
    // out of a stage the evidence already proves.
    if (action === 'arrived' || action === 'returned') {
      const stage: 'READY' | 'BACK' = action === 'arrived' ? 'READY' : 'BACK';
      const stampDone = stage === 'READY' ? !!assignment.driverArrivedAt : !!assignment.driverBackAtOfficeAt;
      const captured = stage === 'READY' ? assignment.startOdoKm != null : assignment.endOdoKm != null;
      // Stage order: Ready needs the driver's own ✓ Noted first.
      if (!stampDone && stage === 'READY' && !assignment.driverNotedAt) {
        await this.call('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: (await this.driverTemplates()).gateNotedFirstToast,
        });
        return;
      }
      // Closing a trip whose DEPARTURE reading was never recorded would leave a
      // return number with nothing to subtract it from — finish Ready first.
      if (!stampDone && stage === 'BACK' && assignment.startOdoKm == null && !assignment.driverArrivedAt) {
        await this.call('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: (await this.driverTemplates()).gateReadyFirstToast,
        });
        return;
      }
      // Phase 3A: Back requires the Depart tap once the start odometer exists.
      // A shared partner that missed Depart (legacy split) inherits the group's
      // real departure time instead of blocking the whole ride's Back at Office.
      if (!stampDone && stage === 'BACK' && assignment.startOdoKm != null && !(assignment as any).departedAt) {
        const inherited = await this.inheritGroupDepartForBack(assignment, assignment.carRequest?.sharedTripId ?? null);
        if (!inherited) {
          await this.call('answerCallbackQuery', {
            callback_query_id: callbackId,
            text: (await this.driverTemplates()).gateDepartFirstToast,
          });
          return;
        }
      }
      if (!stampDone && !captured) {
        await this.askVehicleConfirm(assignment.id, stage).catch(() => undefined);
        await this.call('answerCallbackQuery', {
          callback_query_id: callbackId,
          text:
            stage === 'READY'
              ? (await this.driverTemplates()).gateReadyToast
              : (await this.driverTemplates()).gateBackToast,
        });
        return;
      }
    }
    // Stage machine: each action only fires from its own stage (or later, filling gaps)
    const now = new Date();
    const patch: Record<string, Date> = {};
    if (action === 'noted' && !assignment.driverNotedAt) patch.driverNotedAt = now;
    else if (action === 'arrived' && !assignment.driverArrivedAt) {
      patch.driverArrivedAt = now;
    } else if (action === 'returned' && !assignment.driverBackAtOfficeAt) {
      patch.driverBackAtOfficeAt = now;
      if (!assignment.driverNotedAt) patch.driverNotedAt = now;
      if (!assignment.driverArrivedAt) patch.driverArrivedAt = now;
    } else {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastAlreadyDone });
      return;
    }
    // Stamp the stage BEFORE the completion step: completeAfterReturn() reads the
    // driver's own "Back at Office" as proof that a ride whose booking was released
    // at window end really happened (CAR-202611-0005). With the old order the stamp
    // was still missing at that moment, so the request stayed APPROVED and the list
    // kept calling it "not assigned".
    const updated = await this.applyAckStage(assignment.id, patch, action);
    // Phase 3A: requester ETA card is sent from the Depart handler only — not here.
    if (action === 'returned') {
      await this.freeVehicle(assignment.id);
      await this.completeAfterReturn(assignment.requestId);
      await this.completeSharedReturn(updated, { username: assignment.driver?.name || 'driver-telegram' });
    }
    await this.editStageMessage(updated);
    await this.answerCallback(updated, callbackId, action);
    await this.audit.log({
      action: action === 'noted' ? 'DRIVER_NOTED' : action === 'arrived' ? 'DRIVER_ARRIVED' : 'DRIVER_RETURNED',
      module: 'CARS',
      recordId: updated.request.id,
      username: updated.driver?.name ?? 'driver',
      newValue: { driverNotedAt: updated.driverNotedAt, driverArrivedAt: updated.driverArrivedAt, driverBackAtOfficeAt: updated.driverBackAtOfficeAt },
    });
  }

  // ------------------------------------------------------------------
  // Odometer capture over Telegram (photo → kilo → recorded)
  // ------------------------------------------------------------------

  /**
   * Arm the capture for one assignment and ask the driver for the photo.
   *
   * 2026-12: this is the GATE, not an afterthought — a Ready / Back tap no longer
   * stamps the stage, it only arms this capture. The stage moves when the photo
   * AND the number are recorded (finishKiloGate). The persisted `pendingOdo*`
   * columns mean a deploy in between still knows which trip is waiting.
   */
  private async askVehicleConfirm(assignmentId: string, stage: 'READY' | 'BACK') {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        vehicle: { select: { vehicleNo: true, brandModel: true } },
        driver: { select: { telegramChatId: true } },
      },
    });
    const chatId = a?.driver?.telegramChatId;
    if (!a || !chatId) return;
    const cleanMode = await this.cleanCardsEnabledFor(stage, assignmentId);
    // Clean leg-card flow: Ready confirms the vehicle once; Back at Office goes
    // straight to the End Odometer photo prompt on the same trip (no repeat ask).
    if (cleanMode && stage === 'BACK') {
      await this.askOdometer(assignmentId, stage);
      return;
    }
    const tpl = await this.driverTemplates();
    const model = a.vehicle.brandModel ? ' (' + a.vehicle.brandModel + ')' : '';
    const text = fillTemplate(tpl.vehConfirmText, {
      vehicleNo: `${a.vehicle.vehicleNo}${model}`,
      carNumber: a.vehicle.vehicleNo,
      model: a.vehicle.brandModel ?? '',
    });
    const keyboard: CardKeyboard = {
      inline_keyboard: [
        [
          { text: tpl.vehConfirmYes, callback_data: `vehconfirm:yes:${assignmentId}:${stage}` },
          { text: tpl.vehConfirmNo, callback_data: `vehconfirm:no:${assignmentId}:${stage}` },
        ],
      ],
    };
    if (cleanMode) {
      await this.showLegCard(chatId, assignmentId, stage, text, 'ASK_VEHICLE', keyboard);
      return;
    }
    await this.call('sendMessage', {
      chat_id: chatId,
      text,
      reply_markup: keyboard,
    });
  }

  private async handleVehicleConfirm(data: string, chatId: string, callbackId: string) {
    const [, action, assignmentId, stage] = data.split(':');
    if (action === 'yes') {
      const blocked = await this.checkOdoGuard(assignmentId);
      if (blocked) {
        this.logger.warn(`next-trip guard blocked vehicle confirm ${stage} on ${assignmentId}: ${blocked.doc}`);
        await this.call('answerCallbackQuery', {
          callback_query_id: callbackId,
          text: fillTemplate((await this.driverTemplates()).nextTripBlockedToast, { doc: blocked.doc }),
        });
        return;
      }
    }
    await this.call('answerCallbackQuery', { callback_query_id: callbackId });
    if (action === 'yes') {
      await this.askOdometer(assignmentId, stage as 'READY' | 'BACK');
    } else {
      this.logger.warn(`Driver reported wrong vehicle for assignment ${assignmentId}`);
      const text = (await this.driverTemplates()).vehConfirmWrongVehicle;
      if (await this.cleanCardsEnabledFor(stage as 'READY' | 'BACK', assignmentId)) {
        await this.editLegCardState(chatId, assignmentId, stage as 'READY' | 'BACK', text, 'ERROR');
      } else {
        await this.call('sendMessage', {
          chat_id: chatId,
          text,
        });
      }
      if (stage === 'READY') {
        await this.notifyAdminsWrongVehicle(assignmentId).catch(() => undefined);
      }
    }
  }

  /**
   * Driver tapped No at the Ready vehicle confirm — tell Administration on
   * Telegram (RBAC cars.assign holders, plus the dispatcher who assigned this
   * trip when their chat is bound). Best-effort: the driver's card must never
   * fail because an admin notification could not be sent.
   */
  private async notifyAdminsWrongVehicle(assignmentId: string) {
    try {
      const a = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: {
          assignedById: true,
          driver: { select: { name: true } },
          vehicle: { select: { vehicleNo: true, brandModel: true } },
          request: { select: { id: true, docNumber: true } },
        },
      });
      if (!a?.request) return;
      const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
      const recipients = new Set<string>(Array.isArray(adminIds) ? adminIds : []);
      // The dispatcher also watches their own trip; mirrorToUser skips a user without a chat.
      if (a.assignedById) recipients.add(a.assignedById);
      if (!recipients.size) return;
      const tpl = await this.driverTemplates();
      const driverName = a.driver?.name ?? 'Driver';
      const vehicleNo = a.vehicle?.vehicleNo ?? '-';
      const vehicleModel = a.vehicle?.brandModel ?? tpl.fallbackVehicleWord;
      const title = fillTemplate(tpl.carWrongVehicleAdminTitle, {
        driverName,
        doc: a.request.docNumber,
        vehicleNo,
        vehicleModel,
      });
      const body = fillTemplate(tpl.carWrongVehicleAdminBody, {
        driverName,
        doc: a.request.docNumber,
        vehicleNo,
        vehicleModel,
      });
      const link = `/requests/${a.request.id}`;
      for (const userId of recipients) {
        await this.mirrorToUser(userId, title, body, link, 'CAR_WRONG_VEHICLE').catch(() => undefined);
      }
    } catch (e) {
      this.logger.warn(`wrong-vehicle admin notification failed: ${(e as Error).message}`);
    }
  }

  private async askOdometer(assignmentId: string, stage: 'READY' | 'BACK') {
    const a = await (this.prisma as any).carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        startOdoKm: true,
        departedAt: true,
        endOdoKm: true,
        requestId: true,
        startOdoAt: true,
        endOdoAt: true,
        assignedAt: true,
        driverNotedAt: true,
        driverArrivedAt: true,
        driver: { select: { name: true, telegramChatId: true } },
        vehicle: { select: { brandModel: true, vehicleNo: true } },
        carRequest: { select: { pickupLocation: true, destination: true } },
        request: {
          select: {
            docNumber: true,
            requesterId: true,
            requester: { select: { telegramChatId: true } },
          },
        },
      },
    });
    const chatId = a?.driver?.telegramChatId;
    if (!a || !chatId) return;
    if (stage === 'READY' && !a.driverNotedAt && !a.driverArrivedAt) {
      const tpl = await this.driverTemplates();
      await this.call('sendMessage', { chat_id: chatId, text: tpl.gateNotedFirstToast });
      return;
    }
    if (stage === 'READY' ? a.startOdoKm != null : a.endOdoKm != null) return; // already captured
    // Phase 3A: Back requires the Depart tap once a start reading exists.
    if (stage === 'BACK' && a.startOdoKm != null && !a.departedAt) {
      const tpl = await this.driverTemplates();
      await this.call('sendMessage', { chat_id: chatId, text: tpl.gateDepartFirstToast });
      return;
    }
    const cleanMode = await this.cleanCardsEnabledFor(stage, assignmentId);
    // The Ready tap only arms the odometer capture. The requester's ⏰ 15/30
    // card is NOT sent here: it goes out from notifyStage('arrived') once the
    // start odometer (photo + number) is accepted and the Ready stage is
    // stamped (finishKiloGate), or when Administration records the override.
    // Keep a kilo the driver typed a few seconds BEFORE this tap. It is already in
    // the inbound log, and asking for it again is how 341,626 on CAR-202611-0039 was
    // lost (sent 09:29, Ready tapped 09:30, never recorded). A prefilled number turns
    // the photo into the one-tap confirmation below instead of a two-part answer.
    const recentNumber = await this.recentOdoNumber(chatId, a).catch(() => null);
    const recentKm = recentNumber?.km ?? null;
    // Both halves may already be in the chat: the driver sent the dashboard photo
    // with the kilo as its caption BEFORE tapping (the common habit). Keep both and
    // ask for one tap of confirmation instead of making him retype the number.
    if (recentNumber && recentKm != null) {
      const recentPhoto = await this.recentOdoPhoto(chatId, assignmentId).catch(() => null);
      if (recentPhoto) {
        await this.armOdo(chatId, assignmentId, stage, recentPhoto.photo, recentKm, false, [
          recentNumber.inboundId,
          recentPhoto.inboundId,
        ]);
        // The reused photo/number bubbles are driver inputs for this leg; clean
        // them with the leg so the chat does not keep a second copy of the photo.
        if (recentNumber.messageId != null) await this.trackDriverInput(chatId, assignmentId, stage, recentNumber.messageId);
        if (recentPhoto.messageId != null) await this.trackDriverInput(chatId, assignmentId, stage, recentPhoto.messageId);
        const tpl = await this.driverTemplates();
        const baseText = fillTemplate(tpl.askConfirmPhotoNumber, { docNumber: a.request.docNumber, km: recentKm.toLocaleString(), stageAction: stage === 'READY' ? '"Ready"' : '"Back at Office"' });
        const text = stage === 'READY' ? `${baseText}\n${tpl.odoDepartNext}` : baseText;
        const keyboard = this.odoConfirmKeyboard(assignmentId, tpl, this.currentOdoToken(chatId));
        if (cleanMode) await this.showLegCard(chatId, assignmentId, stage, text, 'CONFIRM', keyboard, { forceNew: true });
        else await this.call('sendMessage', { chat_id: chatId, text, reply_markup: keyboard });
        return;
      }
    }
    await this.armOdo(chatId, assignmentId, stage, undefined, recentKm ?? undefined, false, recentNumber ? [recentNumber.inboundId] : undefined);
    if (recentNumber?.messageId != null) await this.trackDriverInput(chatId, assignmentId, stage, recentNumber.messageId);
    const tpl = await this.driverTemplates();
    const tplHead = fillTemplate(tpl.askReadyHead, { docNumber: a.request.docNumber });
    const head = stage === 'READY' ? tplHead : fillTemplate(tpl.askBackHead, { docNumber: a.request.docNumber });
    const askText =
      recentKm != null
        ? `${head}\n${fillTemplate(tpl.askNumberKnown, { km: recentKm.toLocaleString() })}`
        : `${head}\n${tpl.askNumberFirst}`;
    if (cleanMode) await this.showLegCard(chatId, assignmentId, stage, askText, 'ASK_PHOTO');
    else await this.call('sendMessage', { chat_id: chatId, text: askText });
  }

  /**
   * The photo AND the number are recorded — NOW the stage the driver tapped is
   * stamped (at confirm time, as agreed) and its normal side effects run:
   * Ready notifies the requester/Administration; Back at Office frees the car and
   * closes the request. Best-effort on purpose: a Telegram or notification
   * hiccup must never undo a reading that is already on disk.
   */
  async finishKiloGate(
    assignmentId: string,
    stage: 'READY' | 'BACK',
    actor?: { userId?: string; username: string },
  ): Promise<boolean> {
    try {
      const cleanMode = await this.cleanCardsEnabledFor(stage, assignmentId);
      const a = await this.prisma.carAssignment.findUnique({ where: { id: assignmentId } });
      if (!a) return false;
      // Stage order: no Ready stamp without the driver's ✓ Noted (late auto-close included).
      if (stage === 'READY' && !a.driverArrivedAt && !a.driverNotedAt) {
        this.logger.warn(`kilo gate refused READY on ${assignmentId}: Noted not tapped`);
        return false;
      }
      // a closed or dropped request has nothing left to move — an odometer entered
      // later is a correction, not a stage
      let docStatus: string | null = null;
      try {
        const doc = await this.prisma.requestDocument.findUnique({
          where: { id: a.requestId },
          select: { status: true },
        });
        docStatus = doc?.status ?? null;
      } catch {
        /* older callers mock prisma without requestDocument — carry on */
      }
      if (docStatus === 'CANCELLED' || docStatus === 'REJECTED') return false;
      const action = stage === 'READY' ? 'arrived' : 'returned';
      // Late odometer after auto-close (CAR-202612-0081): the janitor already
      // closed the request COMPLETED and released the booking. The accepted
      // reading still proves the stage happened, so stamp the missing ack on
      // the assignment — but keep the request COMPLETED and do NOT re-run the
      // notifications / vehicle-free / completion side effects.
      if (docStatus === 'COMPLETED') {
        if (stage === 'READY' ? !!a.driverArrivedAt : !!a.driverBackAtOfficeAt) return true;
        if (stage === 'READY' && a.driverBackAtOfficeAt) return false;
        const now = new Date();
        const patch: Record<string, Date> = {};
        if (stage === 'READY') {
          patch.driverArrivedAt = now;
        } else {
          patch.driverBackAtOfficeAt = now;
          if (!a.driverNotedAt) patch.driverNotedAt = now;
          if (!a.driverArrivedAt) patch.driverArrivedAt = now;
        }
        await this.prisma.carAssignment.update({ where: { id: assignmentId }, data: patch });
        await syncLegForAssignment(this.prisma, assignmentId, {
          actorId: actor?.userId ?? null, actorName: actor?.username ?? 'driver-telegram', changeType: 'LATE_ODO',
        }).catch(() => undefined);
        try {
          this.events?.publish('assignment.updated', { requestId: a.requestId });
          this.events?.publish('request.updated', { requestId: a.requestId });
          this.events?.publish('driver.updated', { driverId: a.driverId ?? undefined });
        } catch {
          /* SSE push is best-effort */
        }
        await this.audit.log({
          action: stage === 'READY' ? 'DRIVER_ARRIVED' : 'DRIVER_RETURNED',
          module: 'CARS',
          recordId: a.requestId,
          ...(actor?.userId ? { userId: actor.userId } : {}),
          username: actor?.username ?? 'driver-telegram',
          newValue: {
            ...patch,
            kiloGated: true,
            lateOdometer: true,
            requestStatus: 'COMPLETED',
            recordedBy: actor?.username ?? 'driver-telegram',
            ...(stage === 'READY' ? { startOdoKm: a.startOdoKm } : { endOdoKm: a.endOdoKm }),
          },
        });
        if (cleanMode && actor?.userId) await this.finalizeLegCard(assignmentId, stage);
        return true;
      }
      // Phase 3D runtime guard re-check: no stamp while another live trip exists.
      const blockedBy = await this.checkOdoGuard(assignmentId);
      if (blockedBy) {
        this.logger.warn(`kilo gate blocked ${stage} on ${assignmentId}: driver still has live trip ${blockedBy.doc}`);
        return false;
      }
      // Phase 3A: Back cannot stamp before Depart (start reading + departedAt).
      // Legacy shared member missing Depart inherits the group's real departure
      // time so one Back at Office still closes both trips.
      if (stage === 'BACK' && a.startOdoKm != null && !(a as any).departedAt) {
        const sharedTripId = await this.sharedTripIdForRequest(a.requestId);
        const inherited = await this.inheritGroupDepartForBack(a, sharedTripId);
        if (!inherited) {
          this.logger.warn(`kilo gate refused BACK on ${assignmentId}: Depart not tapped`);
          return false;
        }
      }
      // already moved (a second confirm tap, or an admin override landed first)
      if (stage === 'READY' ? !!a.driverArrivedAt : !!a.driverBackAtOfficeAt) return true;
      const now = new Date();
      const patch: Record<string, Date> = {};
      if (stage === 'READY') {
        patch.driverArrivedAt = now;
      } else {
        patch.driverBackAtOfficeAt = now;
        if (!a.driverNotedAt) patch.driverNotedAt = now;
        if (!a.driverArrivedAt) patch.driverArrivedAt = now;
      }
      const updated = await this.applyAckStage(assignmentId, patch, action);
      // Phase 3A: requester ETA card moved to the Depart handler (not Ready).
      if (action === 'returned') {
        await this.freeVehicle(assignmentId);
        await this.completeAfterReturn(a.requestId);
        await this.completeSharedReturn(updated, {
          ...(actor?.userId ? { userId: actor.userId } : {}),
          username: actor?.username ?? updated.driver?.name ?? 'driver-telegram',
        });
      }
      await this.editStageMessage(updated);
      await this.audit.log({
      action: action === 'arrived' ? 'DRIVER_ARRIVED' : 'DRIVER_RETURNED',
        module: 'CARS',
        recordId: updated.request.id,
        // who moved the stage: the Administration user when the kilo came from the
        // AMS OdometerBox, the driver's chat otherwise
        ...(actor?.userId ? { userId: actor.userId } : {}),
        username: actor?.username ?? updated.driver?.name ?? 'driver',
        newValue: {
          ...patch,
          kiloGated: true,
          recordedBy: actor?.username ?? 'driver-telegram',
          ...(stage === 'READY' ? { startOdoKm: a.startOdoKm } : { endOdoKm: a.endOdoKm }),
        },
      });
      // AMS OdometerBox acceptance: the driver did not send this photo/number in
      // Telegram, so tell them the Ready went out to the requester there too.
      if (cleanMode && actor?.userId) {
        await this.finalizeLegCard(assignmentId, stage);
      }
      if (stage === 'READY' && actor?.userId && !cleanMode) {
        const chatId = updated.driver?.telegramChatId;
        if (chatId) {
          try {
            const tpl = await this.driverTemplates();
            await this.call('sendMessage', {
              chat_id: chatId,
              text: fillTemplate(tpl.recordSuccessReady, { km: Number(a.startOdoKm ?? 0).toLocaleString() }),
            });
          } catch {
            /* the stage and requester notice already landed */
          }
        }
      }
      return true;
    } catch (e) {
      this.logger.warn(`kilo gate could not stamp ${stage} on ${assignmentId}: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Arm one chat for an odometer capture (photo → kilo) with an expiry.
   *
   * The window is 3 h, not 30 min: drivers tap "Back at office" and only send the
   * kilo after their next errand, and a capture that expired in between left the
   * photo unanswered (the bot went silent) and the trip without a return reading.
   */
  private async armOdo(
    chatId: string,
    assignmentId: string,
    stage: 'READY' | 'BACK',
    photo?: { buffer: Buffer; size: number },
    km?: number,
    auto = false,
    inboundIds?: Array<string | null | undefined>,
  ) {
    const at = Date.now();
    const entry: OdoPending = { assignmentId, stage, at, ...(auto ? { auto: true } : {}) };
    if (photo) entry.photo = photo;
    if (km != null) entry.km = km;
    this.pendingOdo.set(chatId, entry);
    // P8 — persist the capture. Memory alone lost the photo on every deploy; the
    // row now says which assignment/stage is waiting, and the file stays on disk.
    const data: Record<string, unknown> = { pendingOdoStage: stage, pendingOdoAt: new Date(at) };
    if (!photo) {
      // a fresh capture: the old photo belongs to a capture nobody finished
      data.pendingOdoPhoto = null;
      data.pendingOdoFileId = null;
    }
    if (km != null) data.pendingOdoKm = km;
    else if (!photo) data.pendingOdoKm = null;
    // P4: rows from a superseded attempt cannot be offered to this new attempt.
    await this.settleInboundOdo(assignmentId, 'VOID');
    // A fresh capture orphans the file the previous stage left behind: the row
    // stops naming it and storePendingPhoto() only unlinks a file the column
    // still points at — so read the old name FIRST, then drop the file. This is
    // the "Ready photo sent, driver taps Back at office before typing the kilo"
    // path, which used to leave one JPEG per tap on the volume for ever.
    try {
      const old = !photo
        ? ((await this.prisma.carAssignment
            .findUnique({ where: { id: assignmentId }, select: { pendingOdoPhoto: true } })
            .catch(() => null))?.pendingOdoPhoto ?? null)
        : null;
      await this.prisma.carAssignment.update({ where: { id: assignmentId }, data });
      await syncLegForAssignment(this.prisma, assignmentId, {}).catch(() => undefined);
      if (old && ODO_FILE_NAME.test(old) && !(await isCarRejectedPhotoEvidence(this.prisma, old))) {
        try {
          fs.unlinkSync(path.join(this.pendingOdoDir(), old));
        } catch {
          /* already gone — nothing to reclaim */
        }
      }
    } catch {
      /* best-effort — the pending memory entry is already armed */
    }
    await this.claimInboundOdo(inboundIds, {
      ownerType: 'CAR',
      ownerId: assignmentId,
      stage,
      attemptAt: new Date(at),
    });
    setTimeout(() => {
      const p = this.pendingOdo.get(chatId);
      if (p && p.assignmentId === assignmentId && p.at === at) this.pendingOdo.delete(chatId);
    }, TelegramService.ODO_TTL_MS).unref?.();
  }

  /** Public snapshot of the armed odometer capture for a chat (undefined when none). */
  pendingOdoState(chatId: string): OdoPending | undefined {
    return this.pendingOdo.get(chatId);
  }

  /** Where an armed capture waits for its kilo — the same folder the janitor sweeps. */
  private pendingOdoDir(): string {
    return odoPath(ODO_PENDING_DIR);
  }

  /**
   * Keep the driver's photo the moment it arrives.
   *
   * Until now it lived only in `pendingOdo`, so a deploy threw away photos the
   * driver had already sent. The file is written here and the row records which
   * assignment it belongs to; the reading itself is still the driver's typed
   * number, so this is evidence storage, nothing more.
   */
  private async storePendingPhoto(assignmentId: string, buffer: Buffer, fileId?: string): Promise<string | null> {
    try {
      await assertSafeUpload(buffer, 'image/jpeg', { audit: this.audit, module: 'TELEGRAM' });
      fs.mkdirSync(this.pendingOdoDir(), { recursive: true });
      const name = `${randomUUID()}.jpg`;
      fs.writeFileSync(path.join(this.pendingOdoDir(), name), buffer, { mode: 0o600 });
      const old = await this.prisma.carAssignment
        .findUnique({ where: { id: assignmentId }, select: { pendingOdoPhoto: true } })
        .catch(() => null);
      await this.prisma.carAssignment.update({
        where: { id: assignmentId },
        data: { pendingOdoPhoto: name, pendingOdoFileId: fileId ?? null, pendingOdoAt: new Date() },
      });
      await syncLegForAssignment(this.prisma, assignmentId, {}).catch(() => undefined);
      if (
        old?.pendingOdoPhoto &&
        old.pendingOdoPhoto !== name &&
        !(await isCarRejectedPhotoEvidence(this.prisma, old.pendingOdoPhoto))
      ) {
        try {
          fs.unlinkSync(path.join(this.pendingOdoDir(), old.pendingOdoPhoto));
        } catch {
          /* the row is the source of truth */
        }
      }
      return name;
    } catch (e) {
      this.logger.warn(`could not keep the pending odometer photo: ${(e as Error).message}`);
      return null;
    }
  }

  /** Read a kept photo back from disk (after a restart, or for the confirm tap). */
  private readPendingPhoto(name: string): { buffer: Buffer; size: number } | null {
    try {
      const buffer = fs.readFileSync(path.join(this.pendingOdoDir(), name));
      return buffer.length ? { buffer, size: buffer.length } : null;
    } catch {
      return null;
    }
  }

  private async pendingPhotoFromDb(assignmentId: string): Promise<{ buffer: Buffer; size: number } | null> {
    const row = await this.prisma.carAssignment
      .findUnique({ where: { id: assignmentId }, select: { pendingOdoPhoto: true, pendingOdoStage: true, pendingOdoAt: true } })
      .catch(() => null);
    if (!row?.pendingOdoPhoto) return null;
    // P4: a photo is pending only while its stage is still armed and fresh; a
    // rejected/cleared capture must never be read back as active input.
    if (!row.pendingOdoStage || !['READY', 'BACK'].includes(row.pendingOdoStage)) return null;
    if (!row.pendingOdoAt || Date.now() - new Date(row.pendingOdoAt).getTime() > ODO_FILE_TTL_MS) return null;
    if (await this.pendingPhotoRejected(assignmentId)) return null;
    return this.readPendingPhoto(row.pendingOdoPhoto);
  }

  /**
   * Rebuild an armed capture from the database — the whole point of persisting it:
   * a fresh process still knows which trip waits for its kilo, and still has the
   * photo, so the driver only has to type the number.
   */
  private async loadPending(chatId: string): Promise<OdoPending | null> {
    const since = new Date(Date.now() - ODO_FILE_TTL_MS);
    const a = await this.prisma.carAssignment
      .findFirst({
        where: {
          pendingOdoStage: { in: ['READY', 'BACK'] },
          pendingOdoAt: { gte: since },
          releasedAt: null,
          request: { status: { in: ODO_OPEN_STATUSES } },
          driver: { telegramChatId: chatId },
        },
        orderBy: { pendingOdoAt: 'desc' },
        select: {
          id: true, pendingOdoStage: true, pendingOdoAt: true, pendingOdoPhoto: true, pendingOdoKm: true,
          releasedAt: true, request: { select: { status: true } },
        },
      })
      .catch(() => null);
    if (!a?.pendingOdoStage || !a.pendingOdoAt || !['READY', 'BACK'].includes(a.pendingOdoStage)) return null;
    const status = a.request?.status;
    if (a.releasedAt != null || (status && !ODO_OPEN_STATUSES.includes(status))) {
      await this.clearPending(a.id).catch(() => undefined);
      return null;
    }
    const entry: OdoPending = {
      assignmentId: a.id,
      stage: a.pendingOdoStage === 'READY' ? 'READY' : 'BACK',
      at: a.pendingOdoAt.getTime(),
    };
    const photo = a.pendingOdoPhoto ? this.readPendingPhoto(a.pendingOdoPhoto) : null;
    if (photo) entry.photo = photo;
    if (a.pendingOdoKm != null) entry.km = a.pendingOdoKm;
    this.pendingOdo.set(chatId, entry);
    return entry;
  }

  /**
   * Whether an armed capture still belongs to a ride that may be recorded.
   * Manual close / cancel / release end the ride; a live departure past the
   * stale cutoff is refused (W2/P3); a legacy janitor-released row with an
   * IN_PROGRESS request and a start reading remains a late-return gap.
   */
  private async pendingCaptureCheck(
    assignmentId: string,
  ): Promise<{ ok: boolean; stale: boolean; doc?: string }> {
    const row = await (this.prisma as any).carAssignment
      ?.findUnique?.({
        where: { id: assignmentId },
        select: {
          releasedAt: true,
          driverBackAtOfficeAt: true,
          endOdoKm: true,
          endOdoAt: true,
          startOdoKm: true,
          startOdoAt: true,
          driverArrivedAt: true,
          pendingOdoStage: true,
          estimatedReturnAt: true,
          requesterDelayUntil: true,
          trip: { select: { status: true } },
          request: {
            select: {
              status: true,
              docNumber: true,
              carRequest: { select: { endDate: true, sharedTripId: true } },
            },
          },
        },
      })
      .catch(() => null);
    if (!row) return { ok: false, stale: false };
    if (row.endOdoKm != null || row.endOdoAt != null) return { ok: false, stale: false };
    const status = row.request?.status;
    if (status && ['CANCELLED', 'REJECTED', 'COMPLETED'].includes(status)) return { ok: false, stale: false };
    if (row.releasedAt != null) {
      return { ok: status === 'IN_PROGRESS' && row.startOdoKm != null, stale: false };
    }
    if (!status || ODO_OPEN_STATUSES.includes(status as WorkflowStatus)) {
      const stale = await resolveStaleCarReturn(this.prisma, row).catch(() => ({ stale: false, doc: '—' }));
      if (stale.stale) return { ok: false, stale: true, doc: stale.doc };
    }
    return { ok: true, stale: false };
  }

  /** Latest driver-rejection time for this request — older inbound messages cannot be reused. */
  private async odoRejectionCutoff(requestId?: string | null): Promise<Date | null> {
    if (!requestId) return null;
    const auditLog = (this.prisma as any).auditLog;
    if (typeof auditLog?.findFirst !== 'function') return null;
    const row = await auditLog
      .findFirst({
        where: { action: 'CAR_ODOMETER_REJECTED', module: 'CARS', recordId: requestId },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      })
      .catch(() => null);
    return row?.createdAt ? new Date(row.createdAt) : null;
  }

  /**
   * True when the latest refusal for this request is for `stage` and is still
   * fresh (within the pending-file TTL). The refusal tells the driver to send a
   * new number and photo; that retry must reach the same trip even when the
   * planned return window has not ended yet (early Back at Office).
   */
  private async recentOdoRejection(requestId: string | null | undefined, stage: 'READY' | 'BACK'): Promise<boolean> {
    if (!requestId) return false;
    const auditLog = (this.prisma as any).auditLog;
    if (typeof auditLog?.findFirst !== 'function') return false;
    const row = await auditLog
      .findFirst({
        where: {
          action: 'CAR_ODOMETER_REJECTED',
          module: 'CARS',
          recordId: requestId,
          createdAt: { gte: new Date(Date.now() - ODO_FILE_TTL_MS) },
        },
        orderBy: { createdAt: 'desc' },
        select: { newValue: true },
      })
      .catch(() => null);
    return row?.newValue?.stage === stage;
  }

  /** True when the assignment's pending photo is already kept as rejected evidence. */
  private async pendingPhotoRejected(assignmentId: string): Promise<boolean> {
    const auditLog = (this.prisma as any).auditLog;
    if (typeof auditLog?.findFirst !== 'function') return false;
    const row = await (this.prisma as any).carAssignment
      ?.findUnique?.({
        where: { id: assignmentId },
        select: { requestId: true, pendingOdoPhoto: true },
      })
      .catch(() => null);
    if (!row?.requestId || !row.pendingOdoPhoto) return false;
    const rejected = await auditLog
      .findFirst({
        where: {
          action: 'CAR_ODOMETER_REJECTED',
          module: 'CARS',
          recordId: row.requestId,
          newValue: { path: ['photoName'], equals: row.pendingOdoPhoto },
        },
        select: { id: true },
      })
      .catch(() => null);
    return !!rejected;
  }

  /**
   * Atomically consume a confirm attempt before capture. The pending stage is
   * changed to CLAIMED by one conditional UPDATE, so a second parallel tap
   * (same process or another worker) cannot pass. On rejection the whole
   * pending capture is cleared (P4) so the driver sends a new photo and number.
   */
  private async claimPendingOdo(assignmentId: string, pending: OdoPending): Promise<'db' | 'memory' | null> {
    const model = this.prisma.carAssignment as any;
    if (typeof model.updateMany === 'function') {
      const res = await model
        .updateMany({
          // P4: consume this exact attempt, not just any BACK/READY capture on
          // the assignment. A newer photo/number gets a new pendingOdoAt, so an
          // old in-flight tap can never claim the newer attempt.
          where: {
            id: assignmentId,
            pendingOdoStage: pending.stage,
            pendingOdoAt: new Date(pending.at),
          },
          data: { pendingOdoStage: 'CLAIMED' },
        })
        .catch(() => null);
      return res?.count === 1 ? 'db' : null;
    }
    const key = `${assignmentId}:${pending.stage}:${pending.at}`;
    if (this.odoClaimInFlight.has(key)) return null;
    this.odoClaimInFlight.add(key);
    return 'memory';
  }

  /** Drop a capture: memory, the row's pending columns and the file on disk. */
  private async clearPending(assignmentId: string) {
    await this.settleInboundOdo(assignmentId, 'VOID');
    for (const [chatId, p] of this.pendingOdo) {
      if (p.assignmentId === assignmentId) this.pendingOdo.delete(chatId);
    }
    try {
      const row = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { pendingOdoPhoto: true },
      });
      // read the name off BEFORE the update clears the column — the row object can
      // be the same instance a mock/client hands back, and nulling first lost the file
      const photoName = row?.pendingOdoPhoto ?? null;
      await this.prisma.carAssignment.update({
        where: { id: assignmentId },
        data: { pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null },
      });
      await syncLegForAssignment(this.prisma, assignmentId, {}).catch(() => undefined);
      if (photoName && !(await isCarRejectedPhotoEvidence(this.prisma, photoName))) {
        try {
          fs.unlinkSync(path.join(this.pendingOdoDir(), photoName));
        } catch {
          /* already gone */
        }
      }
    } catch {
      /* best-effort — a stale row expires on its own */
    }
  }

  /**
   * Phase 3B/3C active-trip resolver.
   *
   * Returns null when auto-accept does not apply (feature off / no row / legacy
   * fixture without request status) so the tap-based flow and old resume path
   * keep working. A blocked result names the reason; a candidate is the single
   * live assignment for READY (no start reading) or BACK (window over + started
   * + departed + no end reading). Shared/convoy and multiple live trips never
   * guess.
   */
  private autoBlockedMessage(tpl: DriverTemplates, auto: { blocked: string; doc?: string }): string {
    if (auto.blocked === 'DEPART_FIRST') return tpl.gateDepartFirstToast;
    if (auto.blocked === 'NOTED_FIRST') return tpl.gateNotedFirstToast;
    if (auto.blocked === 'STALE_CAR_RETURN') return fillTemplate(tpl.reminderStaleCarReturn, { doc: auto.doc ?? '—' });
    if (auto.blocked === 'BACK_TAP_FIRST') return fillTemplate(tpl.carBackTapFirst, { doc: auto.doc ?? '—' });
    return fillTemplate(tpl.odoOtherTripActive, { doc: auto.doc ?? '—' });
  }

  /** Send a blocked-prompt reply; the tap-Back prompt is tracked so leg cleanup removes it. */
  private async sendAutoBlockedReply(
    chatId: string,
    auto: { blocked: string; doc?: string; assignmentId?: string },
  ): Promise<void> {
    const tpl = await this.driverTemplates();
    const msg = this.autoBlockedMessage(tpl, auto);
    const payload: Record<string, unknown> = { chat_id: chatId, text: msg };
    if (auto.assignmentId) {
      const btn =
        auto.blocked === 'BACK_TAP_FIRST'
          ? { text: tpl.btnBackAtOffice, callback_data: `backtap:${auto.assignmentId}` }
          : auto.blocked === 'NOTED_FIRST'
            ? { text: tpl.btnNoted, callback_data: `notedtap:${auto.assignmentId}` }
            : auto.blocked === 'DEPART_FIRST'
              ? { text: tpl.btnDepart, callback_data: `departtap:${auto.assignmentId}` }
              : null;
      if (btn) payload.reply_markup = { inline_keyboard: [[btn]] };
    }
    const sent = await this.call<{ message_id?: number }>('sendMessage', payload);
    if (auto.assignmentId && sent?.message_id) {
      // Track the prompt on the leg whose save cleans it: Noted prompt → READY
      // leg save; Depart prompt → BACK leg save (READY is already saved).
      const stage = auto.blocked === 'NOTED_FIRST' ? 'READY' : auto.blocked === 'BACK_TAP_FIRST' || auto.blocked === 'DEPART_FIRST' ? 'BACK' : null;
      if (stage) await this.trackTransientBot(chatId, auto.assignmentId, stage, sent.message_id);
    }
  }

  private async resolveAutoOdoTrip(
    chatId: string,
  ): Promise<
    | { assignment: any; stage: 'READY' | 'BACK'; retry?: boolean }
    | { blocked: 'MULTIPLE' | 'SHARED' | 'DEPART_FIRST' | 'NOTED_FIRST' | 'BACK_TAP_FIRST' | 'STALE_CAR_RETURN'; doc?: string; assignmentId?: string }
    | null
  > {
    if (process.env.CAR_PHASE3_AUTO === '0') return null;
    const OPEN = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];
    const driver = await this.prisma.driver
      .findFirst({ where: { telegramChatId: chatId }, select: { id: true } })
      .catch(() => null);
    if (!driver?.id) return null;
    const rows: any[] = await (this.prisma as any).carAssignment
      .findMany({
        where: {
          driverId: driver.id,
          driverBackAtOfficeAt: null,
          request: { status: { in: OPEN } },
        },
        orderBy: { assignedAt: 'desc' },
        take: 10,
        select: {
          id: true,
          driverId: true,
          requestId: true,
          releasedAt: true,
          driverBackAtOfficeAt: true,
          driverNotedAt: true,
          driverArrivedAt: true,
          departedAt: true,
          startOdoKm: true,
          startOdoAt: true,
          endOdoKm: true,
          endOdoAt: true,
          pendingOdoStage: true,
          estimatedReturnAt: true,
          requesterDelayUntil: true,
          assignedAt: true,
          trip: { select: { status: true } },
          request: {
            select: {
              docNumber: true,
              status: true,
              carRequest: { select: { endDate: true, sharedTripId: true } },
            },
          },
        },
      })
      .catch(() => []);
    if (!Array.isArray(rows) || !rows.length) return null;
    // legacy unit fixtures carry no request.status — leave them to the old flow
    if (!rows.some((r) => r.request?.status && OPEN.includes(r.request.status))) return null;
    const live = rows.filter((r) => r.releasedAt == null && r.request?.status && OPEN.includes(r.request.status));
    if (live.length > 1) {
      const shared = live.every((r) => r.request?.carRequest?.sharedTripId && r.request.carRequest.sharedTripId === live[0].request?.carRequest?.sharedTripId);
      return { blocked: shared ? 'SHARED' : 'MULTIPLE', doc: live.map((r) => r.request?.docNumber ?? '—').join(', ') };
    }
    const now = Date.now();
    const windowOver = (r: any) => {
      const endAt = r.request?.carRequest?.endDate ? new Date(r.request.carRequest.endDate).getTime() : null;
      return r.releasedAt != null || (endAt != null && endAt <= now);
    };
    if (live.length === 1) {
      const t = live[0];
      const doc = t.request?.docNumber ?? '—';
      if (t.request?.carRequest?.sharedTripId) return { blocked: 'SHARED', doc };
      if (t.startOdoKm == null) return t.driverNotedAt ? { assignment: t, stage: 'READY' } : { blocked: 'NOTED_FIRST', doc, assignmentId: t.id };
      if (!t.departedAt) {
        // Started but not departed yet: no auto BACK. Tell the driver the trip
        // exists and that Depart comes before Back instead of falling through
        // to the bare-number "no live trip" reply.
        return { blocked: 'DEPART_FIRST', doc, assignmentId: t.id };
      }
      // The driver was told to send a new number + photo after a refusal. Keep
      // that retry on this trip even before the planned return time, when the
      // P4 refusal already cleared the pending capture.
      if (t.endOdoKm == null && t.startOdoKm != null && (await this.recentOdoRejection(t.requestId, 'BACK'))) {
        return { assignment: t, stage: 'BACK', retry: true };
      }
      if (windowOver(t) && t.endOdoKm == null) {
        const stale = await resolveStaleCarReturn(this.prisma, t).catch(() => ({ stale: false }));
        if (stale.stale) return { blocked: 'STALE_CAR_RETURN', doc, assignmentId: t.id };
        return { assignment: t, stage: 'BACK' };
      }
      // Departed with the return window still open and no Back tap yet: the
      // trip is live, but the driver must tap Back at Office before the reading
      // can be recorded. Say that instead of "no live trip found".
      if (t.endOdoKm == null) return { blocked: 'BACK_TAP_FIRST', doc, assignmentId: t.id };
      return null;
    }
    // no unreleased live row: window-over gap on a released booking still open
    const gap = rows.filter(
      (r) => r.releasedAt != null && r.request?.status === 'IN_PROGRESS' && r.startOdoKm != null && r.endOdoKm == null,
    );
    if (gap.length > 1) return { blocked: 'MULTIPLE', doc: gap.map((r) => r.request?.docNumber ?? '—').join(', ') };
    if (gap.length === 1) {
      const t = gap[0];
      const doc = t.request?.docNumber ?? '—';
      if (t.request?.carRequest?.sharedTripId) return { blocked: 'SHARED', doc };
      if (!t.departedAt) return { blocked: 'DEPART_FIRST', doc };
      return { assignment: t, stage: 'BACK' };
    }
    return null;
  }

  /** Auto-accept confirm card text — READY always tells the driver Depart is next. */
  private autoConfirmText(tpl: DriverTemplates, stage: 'READY' | 'BACK', km: number): string {
    const lines: string[] = [];
    if (stage === 'READY') lines.push(tpl.odoAutoReadyPrompt);
    lines.push(fillTemplate(tpl.photoConfirmText, { km: km.toLocaleString() }));
    if (stage === 'READY') lines.push(tpl.odoDepartNext);
    return lines.join('\n');
  }

  private odoConfirmKeyboard(assignmentId: string, tpl: DriverTemplates, token: string): CardKeyboard {
    const okData = `odo:ok:${assignmentId}:${token}`;
    const fixData = `odo:fix:${assignmentId}:${token}`;
    if (
      Buffer.byteLength(okData, 'utf8') > TELEGRAM_CALLBACK_MAX_BYTES ||
      Buffer.byteLength(fixData, 'utf8') > TELEGRAM_CALLBACK_MAX_BYTES
    ) {
      throw new Error('odo callback_data exceeds Telegram 64-byte limit');
    }
    return {
      inline_keyboard: [
        [
          { text: tpl.askConfirmButtonOk, callback_data: okData },
          { text: tpl.askConfirmButtonFix, callback_data: fixData },
        ],
      ],
    };
  }

  /**
   * Short attempt token for the confirm/fix buttons (P4): ties a card to one
   * pending attempt. Telegram allows 64 bytes of callback_data; `odo:fix:` (8) +
   * UUID (36) + colon (1) leaves only 19 ASCII bytes for the token.
   */
  private odoAttemptToken(pending: Pick<OdoPending, 'assignmentId' | 'at' | 'photo'>): string {
    const at = Number(pending.at) || 0;
    const digest = createHash('sha256')
      .update(`${pending.assignmentId}:${at}:${pending.photo?.size ?? 0}`)
      .digest('hex')
      .slice(0, 6);
    const stamp = at.toString(36).slice(-(ODO_ATTEMPT_TOKEN_MAX - digest.length));
    return `${stamp}${digest}`;
  }

  private currentOdoToken(chatId: string): string {
    const pending = this.pendingOdo.get(chatId);
    return pending ? this.odoAttemptToken(pending) : '';
  }

  /**
   * One audit trail for every refused Telegram odometer reading, whichever path
   * carried it: the number typed after a photo (`recordOdoReading`) and the
   * confirm-card tap `odo:ok` (`handleOdoCallback`). Car Trip Details reads
   * these CAR_ODOMETER_REJECTED rows, so both paths must write the same shape.
   * Best-effort: an audit failure must never break the driver's reply.
   */
  private async auditOdoRejection(
    assignmentId: string,
    stage: 'READY' | 'BACK',
    km: number,
    reason: string,
  ) {
    try {
      const row = await this.prisma.carAssignment
        .findUnique({ where: { id: assignmentId }, select: { requestId: true, pendingOdoPhoto: true } })
        .catch(() => null);
      if (!row?.requestId) return;
      const photoName =
        typeof row.pendingOdoPhoto === 'string' && ODO_FILE_NAME.test(row.pendingOdoPhoto)
          ? row.pendingOdoPhoto
          : null;
      await this.audit.log({
        username: 'driver-telegram',
        action: 'CAR_ODOMETER_REJECTED',
        module: 'CARS',
        recordId: row.requestId,
        severity: 'WARNING',
        newValue: { stage, km, reason, via: 'telegram', ...(photoName ? { photoName } : {}) } as never,
      });
      // repaint open panels at once — the desk sees the rejection without a reload
      try {
        this.events.publish('request.updated', { requestId: row.requestId });
      } catch {
        /* SSE push is best-effort */
      }
    } catch {
      /* the audit trail must never break the driver reply */
    }
  }

  /**
   * [✓ မှန်] / [✏️ ဂဏန်း ပြင] on the "does this photo match the number" card.
   *
   * A photo that arrives AFTER a number is not recorded on its own: it could be a
   * fuel receipt or another car's dashboard, so the driver — who is looking at the
   * odometer — makes the pairing.
   */
  private async handleOdoCallback(data: string, chatId: string, callbackId: string) {
    const [, action, assignmentId, token] = data.split(':');
    const pending = this.pendingOdo.get(chatId) ?? (await this.loadPending(chatId));
    if (!pending || pending.assignmentId !== assignmentId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmExpiredToast });
      return;
    }
    const captureState = await this.pendingCaptureCheck(assignmentId);
    if (!captureState.ok) {
      if (captureState.stale) {
        await this.discardPendingOdo(assignmentId).catch(() => this.clearPending(assignmentId));
      } else {
        await this.clearPending(assignmentId);
      }
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmExpiredToast });
      if (captureState.stale) {
        await this.call('sendMessage', {
          chat_id: chatId,
          text: fillTemplate((await this.driverTemplates()).reminderStaleCarReturn, { doc: captureState.doc ?? '—' }),
        });
      }
      return;
    }
    // P4: a tap with a missing/expired/wrong attempt token (an older card or a
    // newer photo/number invalidation) fails harmlessly and leaves the live
    // pending attempt untouched.
    const expectedToken = this.odoAttemptToken(pending);
    if (!token || token !== expectedToken) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmExpiredToast });
      return;
    }
    // Phase 3D guard: no odometer write/stamp while another live trip exists.
    const blocked = await this.checkOdoGuard(assignmentId);
    if (blocked) {
      this.logger.warn(`next-trip guard blocked odo:${action} on ${assignmentId}: ${blocked.doc}`);
      await this.call('answerCallbackQuery', {
        callback_query_id: callbackId,
        text: fillTemplate((await this.driverTemplates()).nextTripBlockedToast, { doc: blocked.doc }),
      });
      return;
    }
    const cleanMode = await this.cleanCardsEnabledFor(pending.stage, assignmentId);
    if (action === 'fix') {
      // P4: odo:fix consumes the old attempt atomically too. Only the first
      // tap can clear the number and rotate pendingOdoAt (new token); a second
      // tap on the old card gets the expired toast and writes nothing.
      const nowMs = Date.now();
      const model = this.prisma.carAssignment as any;
      if (typeof model.updateMany === 'function') {
        const res = await model
          .updateMany({
            where: {
              id: assignmentId,
              pendingOdoStage: pending.stage,
              pendingOdoAt: new Date(pending.at),
            },
            data: {
              pendingOdoStage: pending.stage,
              pendingOdoKm: null,
              pendingOdoAt: new Date(nowMs),
            },
          })
          .catch(() => null);
        if (res?.count !== 1) {
          await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmExpiredToast });
          return;
        }
      } else {
        const key = `${assignmentId}:${pending.stage}:${pending.at}`;
        if (this.odoClaimInFlight.has(key)) {
          await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmExpiredToast });
          return;
        }
        this.odoClaimInFlight.add(key);
      }
      this.pendingOdo.set(chatId, { ...pending, km: undefined, at: nowMs });
      // P4: the old card's number/photo rows cannot feed the rotated attempt.
      await this.settleInboundOdo(assignmentId, 'VOID', pending.stage, new Date(pending.at));
      // The old attempt key is dead once pendingOdoAt rotates; drop it so the
      // memory fallback does not keep keys for the life of the process.
      this.odoClaimInFlight.delete(`${assignmentId}:${pending.stage}:${pending.at}`);
      await syncLegForAssignment(this.prisma, assignmentId, {}).catch(() => undefined);
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).fixNumberToast });
      const fixText = (await this.driverTemplates()).fixNumberPrompt;
      if (cleanMode) await this.editLegCardState(chatId, assignmentId, pending.stage, fixText, 'ASK_NUMBER');
      else await this.call('sendMessage', { chat_id: chatId, text: fixText });
      return;
    }
    const km = pending.km;
    const photo = pending.photo ?? (await this.pendingPhotoFromDb(assignmentId));
    if (km == null || !photo) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmNoNumberToast });
      return;
    }
    const claim = await this.claimPendingOdo(assignmentId, pending);
    if (!claim) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmExpiredToast });
      return;
    }
    try {
      if (!this.odoRef) throw new Error('Odometer handler not ready');
      await this.odoRef.capture(assignmentId, { stage: pending.stage, km, photo }, { username: 'driver-telegram' });
      // 🛣️ the gate: the tap only armed this capture — the stage moves NOW
      const gateOk = await this.finishKiloGate(assignmentId, pending.stage);
      await this.settleInboundOdo(assignmentId, 'CONSUMED', pending.stage, new Date(pending.at));
      await this.clearPending(assignmentId);
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmDoneToast });
      await this.cleanupTrackedMessages(chatId, assignmentId, pending.stage);
      const tpl = await this.driverTemplates();
      if (cleanMode) {
        await this.finalizeLegCard(assignmentId, pending.stage, km, photo);
        return;
      }
      if (pending.stage === 'READY') {
        const readyText = gateOk
          ? fillTemplate(tpl.recordSuccessReady, { km: km.toLocaleString() })
          : tpl.toastOdoReadyPartial;
        await this.editCallbackMessage(chatId, callbackId, readyText);
      } else {
        await this.editCallbackMessage(chatId, callbackId, fillTemplate(tpl.confirmRecorded, { km: km.toLocaleString() }));
      }
    } catch (e) {
      const reason = (e as Error).message || (await this.driverTemplates()).confirmFailedToast;
      // P4: audit first (so the quarantined photo is kept as rejected evidence),
      // then clear the pending capture; the old card must not confirm anything.
      await this.auditOdoRejection(assignmentId, pending.stage, km, reason);
      await this.settleInboundOdo(assignmentId, 'REJECTED', pending.stage, new Date(pending.at));
      await this.discardPendingOdo(assignmentId).catch(() => this.clearPending(assignmentId));
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).confirmFailedToast });
      const rejectText = this.odoRejectedText(pending.stage, km, reason, await this.driverTemplates());
      if (cleanMode) {
        await this.postLegCardBelow(chatId, assignmentId, pending.stage, rejectText);
        return;
      }
      await this.call('sendMessage', {
        chat_id: chatId,
        text: rejectText,
      });
    } finally {
      if (claim === 'memory') this.odoClaimInFlight.delete(`${assignmentId}:${pending.stage}:${pending.at}`);
    }
  }

  /**
   * Re-arm a capture the driver never finished — used when a photo arrives and no
   * capture is waiting for it (the window expired, or a deploy cleared it).
   *
   * Which stage? Only what the taps already prove: a returned trip whose return
   * kilo is missing wants BACK; an arrived trip whose departure kilo is missing
   * wants READY. Anything less certain returns null and the photo is just stored
   * (a fuel receipt must never become odometer evidence).
   */
  private async resumeOdometerCapture(chatId: string): Promise<{ assignmentId: string; stage: 'READY' | 'BACK' } | null> {
    const driver = await this.prisma.driver.findFirst({
      where: { telegramChatId: chatId },
      select: { id: true },
    }).catch(() => null);
    if (!driver) return null;
    // A persisted pending capture (P8) outranks tap-inference: the photo belongs
    // to the trip whose capture is still armed in its row. Taking the newest
    // trip by assignedAt instead filed a NEWER trip's READY photo as the OLDER
    // trip's BACK reading (live, testing 2026-12-10: Trip B's READY photo
    // landed on Trip A's BACK because A was assigned after B). Newest pending
    // row wins, exactly like loadPending().
    const pending = await this.loadPending(chatId).catch(() => null);
    if (pending) return { assignmentId: pending.assignmentId, stage: pending.stage };
    // only the day's trips: an old unfinished row must not turn a receipt photo
    // sent today into yesterday's odometer evidence
    const since = new Date(Date.now() - 24 * 60 * 60_000);
    const trips = await this.prisma.carAssignment.findMany({
      where: {
        driverId: driver.id,
        releasedAt: null,
        endOdoKm: null,
        request: { status: { in: ODO_OPEN_STATUSES } },
        OR: [{ driverBackAtOfficeAt: { gte: since } }, { driverArrivedAt: { gte: since } }],
      },
      orderBy: { assignedAt: 'desc' },
      take: 5,
      select: {
        id: true,
        startOdoKm: true,
        endOdoKm: true,
        driverArrivedAt: true,
        driverBackAtOfficeAt: true,
        releasedAt: true,
        request: { select: { status: true, carRequest: { select: { endDate: true } } } },
      },
    }).catch(() => []);
    const now = Date.now();
    for (const t of trips) {
      if (t.releasedAt != null || t.endOdoKm != null) continue;
      if (t.request?.status && !ODO_OPEN_STATUSES.includes(t.request.status)) continue;
      // The window is over — released, or the planned end has passed. A photo that
      // arrives after that is the RETURN reading: the car is home, and if the
      // departure kilo is missing too, the earlier reading is the one that got lost.
      // Judging by "arrived and no departure kilo" alone filed 341,651 — the arrival
      // number — as CAR-202611-0039's departure, because the Back tap came five
      // seconds after the photo.
      const endAt = t.request?.carRequest?.endDate ?? null;
      const windowOver = t.releasedAt != null || (endAt != null && endAt.getTime() <= now);
      if (windowOver && t.endOdoKm == null) return { assignmentId: t.id, stage: 'BACK' };
      if (t.driverBackAtOfficeAt && t.endOdoKm == null) return { assignmentId: t.id, stage: 'BACK' };
      if (t.driverArrivedAt && t.startOdoKm == null) return { assignmentId: t.id, stage: 'READY' };
    }
    return null;
  }

  /**
   * The last bare kilo this chat sent for this assignment, from the inbound log.
   *
   * Drivers type the number a few seconds BEFORE they tap Ready / Back, and that
   * bare number used to be dropped because no capture was armed yet
   * (CAR-202611-0039: 341,626 at 09:29, Ready tapped 09:30, departure reading lost).
   * The text is already stored, so read it back instead of asking again. Never
   * reaches past the assignment's own start or a reading already recorded — an
   * earlier trip's kilo must not become this trip's evidence.
   */
  private async recentOdoNumber(
    chatId: string,
    a: { requestId?: string | null; assignedAt: Date | null; startOdoAt: Date | null; endOdoAt: Date | null },
  ): Promise<{ km: number; inboundId: string | null; messageId: number | null } | null> {
    const floor = [
      a.assignedAt?.getTime() ?? 0,
      a.startOdoAt?.getTime() ?? 0,
      a.endOdoAt?.getTime() ?? 0,
      Date.now() - 6 * 60 * 60_000,
    ];
    const sinceMs = Math.max(...floor);
    const cutoff = await this.odoRejectionCutoff(a.requestId);
    const afterRejection = cutoff != null && cutoff.getTime() >= sinceMs;
    const row = await this.prisma.telegramInboundMessage
      .findFirst({
        where: {
          chatId,
          // P4: only an unowned inbound row may feed a new attempt; rejected,
          // consumed, ferry-owned and superseded rows stay out.
          odoUse: 'NONE',
          // TEXT and PHOTO: a caption ("180145") is stored as the photo message's
          // text, and a driver who captioned the dashboard photo was made to retype
          // a number he had already sent.
          kind: { in: ['TEXT', 'PHOTO'] },
          announcementId: null,
          text: { not: null },
          receivedAt: afterRejection ? { gt: cutoff! } : { gte: new Date(sinceMs) },
        },
        orderBy: { receivedAt: 'desc' },
        select: { id: true, text: true, telegramMessageId: true },
      })
      .catch(() => null);
    // 4+ digits: a 1-3 digit stray is a quantity, not a dashboard reading
    const digits = (row?.text ?? '').replace(/[,\s]/g, '');
    if (!/^\d{4,7}$/.test(digits)) return null;
    const msgId = row?.telegramMessageId != null ? Number(row.telegramMessageId) : null;
    return { km: Number(digits), inboundId: row?.id ?? null, messageId: msgId != null && Number.isFinite(msgId) ? msgId : null };
  }

  /**
   * P3 photo routing precedence (one owner per photo). Returns true when the
   * photo was consumed or answered by a clear stale-car/ferry instruction.
   */
  private async routePhotoToOwner(
    chatId: string,
    photos: { file_id: string; file_size?: number }[],
    captionKm: number | null,
    inboundId?: string | null,
    messageId?: number,
  ): Promise<boolean> {
    const pending = this.pendingOdo.get(chatId) ?? (await this.loadPending(chatId).catch(() => null));
    if (pending) {
      const check = await this.pendingCaptureCheck(pending.assignmentId);
      if (check.ok) {
        await this.markInbound(inboundId, 'ODOMETER');
        await this.handleOdoPhoto(chatId, photos, captionKm, messageId, inboundId).catch((err) =>
          this.logger.warn(`odometer photo failed: ${(err as Error).message}`),
        );
        return true;
      }
      if (check.stale) {
        await this.discardPendingOdo(pending.assignmentId).catch(() => this.clearPending(pending.assignmentId));
        if (this.ferryRef && (await this.ferryRef.hasOpenTrip(chatId).catch(() => false))) {
          if (await this.handleOpenFerryPhoto(chatId, photos, captionKm, inboundId, messageId)) return true;
        }
        await this.markInbound(inboundId, 'ODOMETER');
        await this.call('sendMessage', {
          chat_id: chatId,
          text: fillTemplate((await this.driverTemplates()).reminderStaleCarReturn, { doc: check.doc ?? '—' }),
        });
        return true;
      }
      await this.clearPending(pending.assignmentId);
    }
    if (this.ferryRef && (await this.ferryRef.hasOpenTrip(chatId).catch(() => false))) {
      if (await this.handleOpenFerryPhoto(chatId, photos, captionKm, inboundId, messageId)) return true;
    }
    return false;
  }

  /**
   * Route a dashboard photo to the driver's OPEN ferry trip when one is open.
   * Returns true when the ferry handler consumed the photo.
   */
  private async handleOpenFerryPhoto(
    chatId: string,
    photos: { file_id: string; file_size?: number }[],
    captionKm: number | null,
    inboundId?: string | null,
    messageId?: number,
  ): Promise<boolean> {
    if (!this.ferryRef) return false;
    const hasTrip = await this.ferryRef.hasOpenTrip(chatId).catch(() => false);
    if (!hasTrip) return false;
    const best = [...photos].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0];
    const photo = best ? await this.fetchPhoto(best.file_id).catch(() => null) : null;
    if (!photo) return false;
    const handled = await this.ferryRef
      .handlePhoto(chatId, { buffer: photo.buffer, size: photo.buffer.length }, captionKm, messageId)
      .catch(() => false);
    if (handled) {
      await this.markInbound(inboundId, 'ODOMETER');
      await this.consumeFerryInbound(inboundId);
    }
    return handled;
  }

  /**
   * W3 — a late return dashboard photo after a number-first ferry close.
   * Only reached when no explicit car capture, open ferry trip or draft owns
   * the photo, so it cannot re-arm a closed car trip.
   */
  private async handleLateFerryPhoto(
    chatId: string,
    photos: { file_id: string; file_size?: number }[],
    inboundId?: string | null,
    messageId?: number,
  ): Promise<boolean> {
    if (!this.ferryRef?.handleLatePhoto) return false;
    // A live car trip owns the driver's dashboard photo (for example a photo sent
    // before the Back tap). Do not ask an old CLOSED ferry trip about it: that
    // answered EXPIRED on CAR-202612-0237 while the car trip was IN_PROGRESS.
    // A recent in-window ferry gap is still a real W3 owner and keeps its reply.
    const driver = await this.prisma.driver
      .findFirst({ where: { telegramChatId: chatId }, select: { id: true } })
      .catch(() => null);
    if (driver?.id && (await driverLiveAssignment(this.prisma, driver.id).catch(() => null))) {
      const recentGap = this.ferryRef.hasLatePhoto
        ? await this.ferryRef.hasLatePhoto(chatId).catch(() => false)
        : false;
      if (!recentGap) return false;
    }
    const best = [...photos].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0];
    const photo = best ? await this.fetchPhoto(best.file_id).catch(() => null) : null;
    if (!photo) return false;
    const handled = await this.ferryRef
      .handleLatePhoto(chatId, { buffer: photo.buffer, size: photo.buffer.length }, messageId)
      .catch(() => false);
    if (handled) {
      await this.markInbound(inboundId, 'ODOMETER');
      await this.consumeFerryInbound(inboundId);
    }
    return handled;
  }

  /**
   * W5 — the driver sent the dashboard photo as a Telegram *document* instead of
   * a Photo. We do not ingest document bytes; reply clearly with the next step
   * when an odometer capture is waiting (car pending/auto, old-leg/handover/issue
   * photo step, or an open ferry trip).
   */
  private async handleOdoDocument(chatId: string, inboundId?: string | null): Promise<boolean> {
    let waiting = this.pendingOdo.has(chatId);
    if (!waiting) {
      waiting =
        this.pendingLegBack.has(chatId) ||
        this.pendingHandover.get(chatId)?.step === 'PHOTO' ||
        this.pendingIssue.get(chatId)?.step === 'PHOTO';
    }
    if (!waiting && this.ferryRef) {
      waiting =
        (await this.ferryRef.hasOpenTrip(chatId).catch(() => false)) ||
        (await this.ferryRef.hasLatePhoto(chatId).catch(() => false));
    }
    if (!waiting) waiting = !!(await this.loadPending(chatId).catch(() => null));
    if (!waiting) waiting = !!(await this.resolveAutoOdoTrip(chatId).catch(() => null));
    if (!waiting) return false;
    await this.markInbound(inboundId, 'ODOMETER');
    await this.call('sendMessage', { chat_id: chatId, text: (await this.driverTemplates()).odoDocumentAsPhoto });
    return true;
  }

  /**
   * Driver sent the dashboard photo: keep it until the number arrives — unless the
   * number came with it as the caption, in which case the reading is recorded now.
   */
  private async handleOdoPhoto(
    chatId: string,
    photos: { file_id: string; file_size?: number }[],
    captionKm: number | null = null,
    messageId?: number,
    inboundId?: string | null,
  ) {
    const pending = this.pendingOdo.get(chatId);
    const discardInbound = async () => {
      if (!pending) return;
      await this.claimInboundOdo(
        [inboundId],
        { ownerType: 'CAR', ownerId: pending.assignmentId, stage: pending.stage, attemptAt: new Date(pending.at) },
        'VOID',
      );
    };
    if (!pending) return;
    const captureState = await this.pendingCaptureCheck(pending.assignmentId);
    if (!captureState.ok) {
      if (captureState.stale) {
        await this.discardPendingOdo(pending.assignmentId).catch(() => this.clearPending(pending.assignmentId));
      } else {
        await this.clearPending(pending.assignmentId);
      }
      return;
    }
    // Phase 3D guard: reject before fetching/storing/tracking when another trip is live.
    const blocked = await this.checkOdoGuard(pending.assignmentId);
    if (blocked) {
      this.logger.warn(`next-trip guard blocked odometer photo on ${pending.assignmentId}: ${blocked.doc}`);
      await discardInbound();
      await this.call('sendMessage', {
        chat_id: chatId,
        text: fillTemplate((await this.driverTemplates()).nextTripBlockedToast, { doc: blocked.doc }),
      });
      return;
    }
    const cleanMode = await this.cleanCardsEnabledFor(pending.stage, pending.assignmentId);
    if (messageId != null) await this.trackDriverInput(chatId, pending.assignmentId, pending.stage, messageId);
    const best = [...photos].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0];
    if (!best) return;
    if ((best.file_size ?? 0) > 5 * 1024 * 1024) {
      await discardInbound();
      const text = (await this.driverTemplates()).photoTooBig;
      if (cleanMode) await this.postLegCardBelow(chatId, pending.assignmentId, pending.stage, text);
      else await this.call('sendMessage', { chat_id: chatId, text });
      return;
    }
    const photo = await this.fetchPhoto(best.file_id).catch(() => null);
    if (!photo) {
      await discardInbound();
      const text = (await this.driverTemplates()).photoGetFailed;
      if (cleanMode) await this.postLegCardBelow(chatId, pending.assignmentId, pending.stage, text);
      else await this.call('sendMessage', { chat_id: chatId, text });
      return;
    }
    // keep the file (P8) and bind it to this assignment, then re-arm with a fresh window
    await this.storePendingPhoto(pending.assignmentId, photo.buffer, best.file_id);
    try {
      this.odoPhotoRef?.afterStore?.(pending.assignmentId, photo);
    } catch {
      /* the reader is an observer — it must never break the capture */
    }
    if (pending.km == null && captionKm != null) {
      // Phase 3B: auto-armed capture keeps the confirm card even when the
      // number arrives as the photo caption — no stamp on the photo alone.
      if (pending.auto) {
        const tpl = await this.driverTemplates();
        const km = captionKm;
        await this.armOdo(chatId, pending.assignmentId, pending.stage, photo, km, true, [inboundId]);
        const text = this.autoConfirmText(tpl, pending.stage, km);
        const keyboard = this.odoConfirmKeyboard(pending.assignmentId, tpl, this.currentOdoToken(chatId));
        if (cleanMode) await this.showLegCard(chatId, pending.assignmentId, pending.stage, text, 'CONFIRM', keyboard, { forceNew: true });
        else await this.call('sendMessage', { chat_id: chatId, text, reply_markup: keyboard });
        return;
      }
      await this.claimInboundOdo([inboundId], {
        ownerType: 'CAR',
        ownerId: pending.assignmentId,
        stage: pending.stage,
        attemptAt: new Date(pending.at),
      });
      await this.recordOdoReading(chatId, pending, captionKm, photo);
      return;
    }
    await this.armOdo(chatId, pending.assignmentId, pending.stage, photo, pending.km, !!pending.auto, [inboundId]);
    const tpl = await this.driverTemplates();
    if (pending.km != null) {
      // P7 — the number came first, so the photo is offered as evidence and the
      // driver confirms the pairing (a receipt must never become the odometer)
      const text = pending.auto
        ? this.autoConfirmText(tpl, pending.stage, pending.km)
        : [fillTemplate(tpl.photoConfirmText, { km: pending.km.toLocaleString() }), ...(pending.stage === 'READY' ? [tpl.odoDepartNext] : [])].join('\n');
      const keyboard = this.odoConfirmKeyboard(pending.assignmentId, tpl, this.currentOdoToken(chatId));
      if (cleanMode) {
        await this.showLegCard(chatId, pending.assignmentId, pending.stage, text, 'CONFIRM', keyboard, { forceNew: true });
        return;
      }
      await this.call('sendMessage', { chat_id: chatId, text, reply_markup: keyboard });
      return;
    }
    if (cleanMode) {
      await this.showLegCard(chatId, pending.assignmentId, pending.stage, tpl.photoReceivedAskNumber, 'ASK_NUMBER');
      return;
    }
    await this.call('sendMessage', { chat_id: chatId, text: tpl.photoReceivedAskNumber });
  }

  private issuePrompt(tpl: DriverTemplates, step: 'LOCATION' | 'PHOTO' | 'ODO'): string {
    if (step === 'LOCATION') return tpl.issueAskLocation;
    if (step === 'PHOTO') return tpl.issueAskPhoto;
    return tpl.issueAskEndOdo;
  }

  private async handleIssueText(chatId: string, draft: IssueDraft, text: string) {
    const tpl = await this.driverTemplates();
    const value = text.trim();
    const skip = /^(skip|ကျော်)$/i.test(value);
    if (draft.step === 'LOCATION') {
      draft.location = skip ? undefined : value.slice(0, 500);
      draft.step = 'PHOTO';
      await this.call('sendMessage', { chat_id: chatId, text: this.issuePrompt(tpl, 'PHOTO') });
      return;
    }
    if (draft.step === 'PHOTO') {
      if (!skip) {
        await this.call('sendMessage', { chat_id: chatId, text: this.issuePrompt(tpl, 'PHOTO') });
        return;
      }
      draft.step = 'ODO';
      await this.call('sendMessage', { chat_id: chatId, text: this.issuePrompt(tpl, 'ODO') });
      return;
    }
    let km: number | undefined;
    if (!skip) {
      if (!draft.photo) {
        await this.call('sendMessage', { chat_id: chatId, text: tpl.issueEndOdoNeedsPhoto });
        return;
      }
      const n = Number(value.replace(/[,\s]/g, ''));
      if (!Number.isInteger(n) || n < 0 || n > 9_999_999) {
        await this.call('sendMessage', { chat_id: chatId, text: tpl.issueEndOdoInvalid });
        return;
      }
      km = n;
    }
    this.pendingIssue.delete(chatId);
    try {
      const res = await this.issueRef!.report(
        draft.requestId,
        'Reported by driver on Telegram',
        { username: draft.driverName },
        {
          ...(draft.location ? { location: draft.location } : {}),
          ...(km != null ? { endOdoKm: km, photo: draft.photo } : {}),
        },
      );
      if (res?.assignmentId) await this.sendAssignment(res.assignmentId, true).catch(() => undefined);
      await this.call('sendMessage', { chat_id: chatId, text: tpl.issueReported });
    } catch (e) {
      await this.call('sendMessage', { chat_id: chatId, text: driverIssueReason((e as Error).message, tpl.issueReportFailed) });
    }
  }

  private async handleIssuePhoto(chatId: string, draft: IssueDraft, photos: { file_id: string; file_size?: number }[]) {
    const tpl = await this.driverTemplates();
    if (draft.step !== 'PHOTO') {
      await this.call('sendMessage', {
        chat_id: chatId,
        text: draft.step === 'LOCATION' ? tpl.issueAskLocationFirst : tpl.issueAskEndOdoNumber,
      });
      return;
    }
    const best = [...photos].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0];
    if (!best) return;
    if ((best.file_size ?? 0) > 5 * 1024 * 1024) {
      await this.call('sendMessage', { chat_id: chatId, text: tpl.issuePhotoTooBig });
      return;
    }
    const photo = await this.fetchPhoto(best.file_id).catch(() => null);
    if (!photo) {
      await this.call('sendMessage', { chat_id: chatId, text: tpl.issuePhotoGetFailed });
      return;
    }
    draft.photo = photo;
    draft.step = 'ODO';
    await this.call('sendMessage', { chat_id: chatId, text: this.issuePrompt(tpl, 'ODO') });
  }

  // ------------------------------------------------------------- driver handover

  /** Remove the previous driver's old assignment buttons before/after a driver change. */
  async retireDriverCard(driverId: string, messageId?: string | number | null) {
    if (!messageId) return;
    const driver = await this.prisma.driver.findUnique({ where: { id: driverId }, select: { telegramChatId: true } }).catch(() => null);
    if (!driver?.telegramChatId) return;
    await this.call('editMessageReplyMarkup', {
      chat_id: driver.telegramChatId,
      message_id: Number(messageId),
      reply_markup: { inline_keyboard: [] },
    }).catch(() => undefined);
  }

  /** C4: turn the previous driver's card into a Hand Over card. */
  async sendHandoverRequest(oldLegId: string) {
    const leg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: oldLegId },
      include: {
        driver: true,
        vehicle: true,
        request: { select: { docNumber: true } },
        assignment: { include: { driver: { select: { name: true } } } },
      },
    });
    if (!leg?.driver?.telegramChatId) return;
    const t = await this.driverTemplates();
    const text = fillTemplate(t.handoverRequestText, {
      doc: escapeHtml(leg.request?.docNumber ?? ''),
      driver: escapeHtml(leg.assignment?.driver?.name ?? '—'),
      vehicle: escapeHtml(`${leg.vehicle?.vehicleNo ?? ''}${leg.vehicle?.brandModel ? ` (${leg.vehicle.brandModel})` : ''}`.trim()),
    });
    const keyboard = { inline_keyboard: [[{ text: t.btnHandOver, callback_data: `handover:${oldLegId}` }]] };
    if (leg.telegramMessageId) {
      const ok = await this.editMessage(leg.driver.telegramChatId, Number(leg.telegramMessageId), text, keyboard).catch(() => false);
      if (ok) return;
    }
    const msg = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: leg.driver.telegramChatId, text, parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }, reply_markup: keyboard,
    }).catch(() => null);
    if (msg?.message_id) {
      await this.prisma.carTripLeg.update({ where: { id: oldLegId }, data: { telegramMessageId: String(msg.message_id) } as any }).catch(() => undefined);
    }
  }

  /** Repaint the new driver's card after Take Over / handover completion and stamp the old card. */
  async onHandoverCompleted(assignmentId: string, oldLegId?: string | null) {
    await this.sendAssignment(assignmentId, true).catch(() => undefined);
    if (!oldLegId) return;
    const oldLeg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: oldLegId },
      include: { driver: true, request: { select: { docNumber: true } } },
    }).catch(() => null);
    if (oldLeg) await this.stampHandoverCard(oldLeg, 'DONE');
  }

  /** Phase C: send/turn the old driver's card into an Old Car Return card. */
  async sendLegReturnCard(oldLegId: string) {
    const leg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: oldLegId },
      include: {
        driver: true,
        vehicle: true,
        request: { select: { docNumber: true } },
        assignment: { include: { driver: { select: { name: true } } } },
      },
    }).catch(() => null);
    if (!leg?.driver?.telegramChatId) return;
    const t = await this.driverTemplates();
    const text = fillTemplate(t.legReturnCard, {
      doc: escapeHtml(leg.request?.docNumber ?? ''),
      vehicle: escapeHtml(`${leg.vehicle?.vehicleNo ?? ''}${leg.vehicle?.brandModel ? ` (${leg.vehicle.brandModel})` : ''}`.trim()),
      driver: escapeHtml(leg.assignment?.driver?.name ?? '—'),
    });
    const keyboard = { inline_keyboard: [[{ text: t.btnLegReturn, callback_data: `legback:${oldLegId}` }]] };
    if (leg.telegramMessageId) {
      const ok = await this.editMessage(leg.driver.telegramChatId, Number(leg.telegramMessageId), text, keyboard).catch(() => false);
      if (ok) return;
    }
    const msg = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: leg.driver.telegramChatId, text, parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }, reply_markup: keyboard,
    }).catch(() => null);
    if (msg?.message_id) {
      await this.prisma.carTripLeg.update({ where: { id: oldLegId }, data: { telegramMessageId: String(msg.message_id) } as any }).catch(() => undefined);
    }
  }

  /** Stamp the old driver's return card DONE (no buttons). */
  async stampLegReturnCard(legId: string) {
    const leg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: legId },
      include: { driver: true, vehicle: true, request: { select: { docNumber: true } } },
    }).catch(() => null);
    if (!leg?.driver?.telegramChatId) return;
    const t = await this.driverTemplates();
    const text = fillTemplate(t.legReturnDone, {
      doc: escapeHtml(leg.request?.docNumber ?? ''),
      vehicle: escapeHtml(`${leg.vehicle?.vehicleNo ?? ''}${leg.vehicle?.brandModel ? ` (${leg.vehicle.brandModel})` : ''}`.trim()),
      km: leg.endOdoKm != null ? Number(leg.endOdoKm).toLocaleString() : '—',
    });
    if (leg.telegramMessageId) {
      const ok = await this.editMessage(leg.driver.telegramChatId, Number(leg.telegramMessageId), text, { inline_keyboard: [] }).catch(() => false);
      if (ok) return;
    }
    await this.call('sendMessage', { chat_id: leg.driver.telegramChatId, text, parse_mode: 'HTML' }).catch(() => undefined);
  }

  /** 🏁 legback:<legId> — old driver starts the Back at Office photo + km flow. */
  private async handleLegBackCallback(legId: string, chatId: string, callbackId: string) {
    const t = await this.driverTemplates();
    const answer = (text: string) => this.call('answerCallbackQuery', { callback_query_id: callbackId, text });
    if (!this.legReturnRef) {
      await answer(t.legReturnFailed);
      return;
    }
    const leg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: legId },
      include: { driver: { select: { name: true, telegramChatId: true } } },
    }).catch(() => null);
    if (!leg || !leg.driver?.telegramChatId || leg.driver.telegramChatId !== chatId) {
      await answer(t.toastNoPermission);
      return;
    }
    if (leg.status === 'COMPLETED' || leg.status === 'CANCELLED') {
      await answer(t.toastAlreadyDone);
      await this.stampLegReturnCard(legId);
      return;
    }
    if (leg.status !== 'RETURNING' || leg.driverBackAtOfficeAt != null) {
      await answer(t.toastAlreadyDone);
      return;
    }
    this.pendingIssue.delete(chatId);
    this.pendingHandover.delete(chatId);
    this.pendingLegBack.set(chatId, {
      legId, driverName: leg.driver.name || 'driver', step: 'PHOTO', at: Date.now(),
    });
    // §23 J8/J9 — persist the pending old-leg capture so the kilo nudge and
    // stalled-capture sweep can find it (the assignment row already points at
    // the new leg, so it cannot carry this old leg's capture state).
    if (leg.pendingOdoAt == null) {
      await this.prisma.carTripLeg.update({
        where: { id: legId },
        data: { pendingOdoStage: 'BACK', pendingOdoAt: new Date() } as any,
      }).catch(() => undefined);
    }
    await answer(t.legReturnStartToast);
    await this.call('sendMessage', { chat_id: chatId, text: t.legReturnAskPhoto });
  }

  /** T9: restore an old-leg return draft from carTripLeg after a restart/deploy. */
  private async loadLegBackPending(chatId: string): Promise<LegBackDraft | null> {
    const table: any = (this.prisma as any).carTripLeg;
    if (typeof table?.findFirst !== 'function') return null;
    const leg = await table.findFirst({
      where: {
        status: 'RETURNING',
        driverBackAtOfficeAt: null,
        pendingOdoStage: 'BACK',
        pendingOdoAt: { gte: new Date(Date.now() - LEG_BACK_TTL_MS) },
        driver: { telegramChatId: chatId },
      },
      orderBy: { pendingOdoAt: 'desc' },
      select: {
        id: true,
        pendingOdoAt: true,
        pendingOdoPhoto: true,
        driver: { select: { name: true } },
      },
    }).catch(() => null);
    if (!leg?.id || !leg.pendingOdoAt) return null;
    // A newer active-assignment capture outranks an older old-leg capture.
    const assignments: any = (this.prisma as any).carAssignment;
    if (typeof assignments?.findFirst === 'function') {
      const active = await assignments.findFirst({
        where: {
          pendingOdoStage: { not: null },
          pendingOdoAt: { gte: new Date(Date.now() - ODO_FILE_TTL_MS) },
          driver: { telegramChatId: chatId },
        },
        orderBy: { pendingOdoAt: 'desc' },
        select: { pendingOdoAt: true },
      }).catch(() => null);
      if (active?.pendingOdoAt && new Date(active.pendingOdoAt) > new Date(leg.pendingOdoAt)) return null;
    }
    const photo = leg.pendingOdoPhoto ? this.readPendingPhoto(leg.pendingOdoPhoto) : null;
    return {
      legId: leg.id,
      driverName: leg.driver?.name || 'driver',
      step: photo ? 'ODO' : 'PHOTO',
      ...(photo ? { photo, photoName: leg.pendingOdoPhoto } : {}),
      at: new Date(leg.pendingOdoAt).getTime(),
    };
  }

  private async handleLegBackPhoto(chatId: string, draft: LegBackDraft, photos: { file_id: string; file_size?: number }[]) {
    const t = await this.driverTemplates();
    if (draft.step !== 'PHOTO') {
      await this.call('sendMessage', { chat_id: chatId, text: t.legReturnAskOdo });
      return;
    }
    const best = [...photos].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0];
    if (!best) return;
    if ((best.file_size ?? 0) > 5 * 1024 * 1024) {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverPhotoTooBig });
      return;
    }
    const photo = await this.fetchPhoto(best.file_id).catch(() => null);
    if (!photo) {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverPhotoGetFailed });
      return;
    }
    const photoName = await this.storeLegPendingPhoto(draft.legId, photo.buffer, best.file_id);
    draft.photo = photo;
    draft.photoName = photoName ?? undefined;
    draft.step = 'ODO';
    draft.at = Date.now();
    await this.call('sendMessage', { chat_id: chatId, text: t.legReturnAskOdo });
  }

  private async handleLegBackText(chatId: string, draft: LegBackDraft, text: string) {
    const t = await this.driverTemplates();
    if (draft.step === 'PHOTO') {
      await this.call('sendMessage', { chat_id: chatId, text: t.legReturnAskPhoto });
      return;
    }
    if (!draft.photo) {
      await this.call('sendMessage', { chat_id: chatId, text: t.legReturnOdoNeedsPhoto });
      return;
    }
    const digits = text.replace(/[,\s]/g, '');
    if (!/^\d{1,7}$/.test(digits)) {
      await this.call('sendMessage', { chat_id: chatId, text: t.legReturnOdoInvalid });
      return;
    }
    if (!this.legReturnRef) {
      await this.call('sendMessage', { chat_id: chatId, text: t.legReturnFailed });
      return;
    }
    try {
      await this.legReturnRef.returnLeg(
        draft.legId,
        { endOdoKm: Number(digits), photo: draft.photo },
        { username: draft.driverName },
      );
      this.pendingLegBack.delete(chatId);
      await this.clearLegPending(draft.legId, draft.photoName);
    } catch (e) {
      await this.call('sendMessage', { chat_id: chatId, text: (e as Error).message || t.legReturnFailed });
    }
  }

  /** Keep the old-leg return photo on disk so a restart does not lose it. */
  private async storeLegPendingPhoto(legId: string, buffer: Buffer, fileId?: string): Promise<string | null> {
    try {
      await assertSafeUpload(buffer, 'image/jpeg', { audit: this.audit, module: 'TELEGRAM' });
      fs.mkdirSync(this.pendingOdoDir(), { recursive: true });
      const name = `${randomUUID()}.jpg`;
      fs.writeFileSync(path.join(this.pendingOdoDir(), name), buffer, { mode: 0o600 });
      const table: any = (this.prisma as any).carTripLeg;
      const old = await table.findUnique({
        where: { id: legId },
        select: { pendingOdoPhoto: true },
      }).catch(() => null);
      await table.update({
        where: { id: legId },
        data: {
          pendingOdoStage: 'BACK',
          pendingOdoPhoto: name,
          pendingOdoFileId: fileId ?? null,
          pendingOdoAt: new Date(),
        },
      });
      if (old?.pendingOdoPhoto && old.pendingOdoPhoto !== name && !(await isCarRejectedPhotoEvidence(this.prisma, old.pendingOdoPhoto))) {
        try {
          fs.unlinkSync(path.join(this.pendingOdoDir(), old.pendingOdoPhoto));
        } catch {
          /* the row is the source of truth */
        }
      }
      return name;
    } catch (e) {
      this.logger.warn(`could not keep the old-leg odometer photo: ${(e as Error).message}`);
      return null;
    }
  }

  /** §23 J8/J9 — clear the old leg's persisted pending capture on cancel/timeout. */
  private async clearLegPending(legId: string | null | undefined, fallbackPhotoName?: string) {
    if (!legId) return;
    const table: any = (this.prisma as any).carTripLeg;
    if (typeof table?.update !== 'function') return;
    let photoName = fallbackPhotoName ?? null;
    if (typeof table.findUnique === 'function') {
      const row = await table.findUnique({
        where: { id: legId },
        select: { pendingOdoPhoto: true },
      }).catch(() => null);
      if (row?.pendingOdoPhoto) photoName = row.pendingOdoPhoto;
    }
    await table.update({
      where: { id: legId },
      data: { pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null },
    }).catch(() => undefined);
    if (photoName && ODO_FILE_NAME.test(photoName) && !(await isCarRejectedPhotoEvidence(this.prisma, photoName))) {
      try {
        fs.unlinkSync(path.join(this.pendingOdoDir(), photoName));
      } catch {
        /* already gone */
      }
    }
  }

  /** Close the old driver's Hand Over card with a waiting or done text and no buttons. */
  private async stampHandoverCard(oldLeg: any, state: 'WAITING' | 'DONE') {
    if (!oldLeg?.driver?.telegramChatId || !oldLeg.telegramMessageId) return;
    const t = await this.driverTemplates();
    const text = fillTemplate(state === 'DONE' ? t.handoverCardDone : t.handoverCardWaiting, {
      doc: escapeHtml(oldLeg.request?.docNumber ?? ''),
      time: fmtTime(oldLeg.handoverConfirmedAt ?? new Date()),
    });
    await this.editMessage(oldLeg.driver.telegramChatId, Number(oldLeg.telegramMessageId), text, { inline_keyboard: [] }).catch(() => undefined);
  }

  /** 🤝 Take Over / Hand Over callback. */
  private async handleHandoverCallback(action: 'takeover' | 'handover', legId: string, chatId: string, callbackId: string) {
    const t = await this.driverTemplates();
    const answer = (text: string) => this.call('answerCallbackQuery', { callback_query_id: callbackId, text });
    if (!this.handoverRef) {
      await answer(t.issueReportFailed);
      return;
    }
    try {
      if (action === 'takeover') {
        const leg: any = await this.prisma.carTripLeg.findUnique({
          where: { id: legId },
          include: {
            driver: true,
            assignment: { include: { trip: true } },
            request: { select: { id: true, status: true } },
          },
        });
        const a = leg?.assignment;
        if (!leg || !a || a.activeLegId !== legId) { await answer(t.toastAlreadyDone); return; }
        if (!leg.driver?.telegramChatId || leg.driver.telegramChatId !== chatId) { await answer(t.carCancelNotYours); return; }
        if (a.releasedAt !== null || leg.request?.status !== 'IN_PROGRESS') { await answer(t.toastAlreadyDone); return; }
        const readyTakeover = leg.status === 'READY' && leg.handoverFromLegId && a.trip?.status !== 'WAITING_HANDOVER';
        if (readyTakeover) {
          const res = await this.handoverRef.takeOver(legId, { username: leg.driver.name || 'driver' });
          await answer(res?.alreadyDone ? t.toastAlreadyDone : t.takeoverDoneToast);
          return;
        }
        if (leg.status !== 'WAITING_HANDOVER' && a.trip?.status !== 'WAITING_HANDOVER') { await answer(t.toastAlreadyDone); return; }
        if (leg.takeoverAt || leg.handoverOdoAt) { await answer(t.takeoverWaitingHandoverToast); return; }
        this.pendingIssue.delete(chatId);
        this.pendingHandover.set(chatId, {
          legId, assignmentId: a.id, requestId: a.requestId,
          driverName: leg.driver.name || 'driver', step: 'PHOTO', at: Date.now(),
        });
        await answer(t.takeoverStartToast);
        await this.call('sendMessage', { chat_id: chatId, text: t.takeoverAskPhoto });
        return;
      }
      const oldLeg: any = await this.prisma.carTripLeg.findUnique({
        where: { id: legId },
        include: { driver: true, assignment: true, request: { select: { docNumber: true } } },
      });
      if (!oldLeg || !oldLeg.driver?.telegramChatId || oldLeg.driver.telegramChatId !== chatId) {
        await answer(t.carCancelNotYours); return;
      }
      if (oldLeg.status === 'COMPLETED' && oldLeg.handoverConfirmedAt) {
        await this.stampHandoverCard(oldLeg, 'DONE');
        await answer(t.toastAlreadyDone); return;
      }
      if (oldLeg.status !== 'DEPARTED') { await answer(t.toastAlreadyDone); return; }
      const res = await this.handoverRef.acknowledge(legId, { username: oldLeg.driver.name || 'driver' });
      if (res?.assignmentId) await this.sendAssignment(res.assignmentId, true).catch(() => undefined);
      if (res?.completed) {
        await this.stampHandoverCard(oldLeg, 'DONE');
        await answer(res.alreadyDone ? t.toastAlreadyDone : t.handoverDoneToast);
      } else {
        await this.stampHandoverCard(oldLeg, 'WAITING');
        await answer(t.handoverRecordedToast);
      }
    } catch (e) {
      await answer((e as Error).message || t.issueReportFailed);
    }
  }

  private async handleHandoverPhoto(chatId: string, draft: HandoverDraft, photos: { file_id: string; file_size?: number }[]) {
    const t = await this.driverTemplates();
    if (draft.step !== 'PHOTO') {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverAskOdo });
      return;
    }
    const best = [...photos].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0];
    if (!best) return;
    if ((best.file_size ?? 0) > 5 * 1024 * 1024) {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverPhotoTooBig });
      return;
    }
    const photo = await this.fetchPhoto(best.file_id).catch(() => null);
    if (!photo) {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverPhotoGetFailed });
      return;
    }
    draft.photo = photo;
    draft.step = 'ODO';
    draft.at = Date.now();
    await this.call('sendMessage', { chat_id: chatId, text: t.takeoverAskOdo });
  }

  private async handleHandoverText(chatId: string, draft: HandoverDraft, text: string) {
    const t = await this.driverTemplates();
    if (draft.step !== 'ODO') {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverAskPhoto });
      return;
    }
    if (!draft.photo) {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverOdoNeedsPhoto });
      return;
    }
    const km = Number(text.trim().replace(/[,\s]/g, ''));
    if (!Number.isInteger(km) || km < 0 || km > 9_999_999) {
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverOdoInvalid });
      return;
    }
    if (Date.now() - draft.at > 10 * 60 * 1000) {
      this.pendingHandover.delete(chatId);
      await this.call('sendMessage', { chat_id: chatId, text: t.takeoverCancelled });
      return;
    }
    try {
      const res = await this.handoverRef!.takeOver(draft.legId, { username: draft.driverName }, { km, photo: draft.photo });
      this.pendingHandover.delete(chatId);
      if (res?.assignmentId) await this.sendAssignment(res.assignmentId, true).catch(() => undefined);
      await this.call('sendMessage', { chat_id: chatId, text: res?.completed ? t.takeoverDone : t.takeoverWaitingHandover });
    } catch (e) {
      await this.call('sendMessage', { chat_id: chatId, text: (e as Error).message || t.issueReportFailed });
    }
  }

  /** One photo from the bot's file API, size-checked. null = retry / too big / no token. */
  private async fetchPhoto(fileId: string): Promise<{ buffer: Buffer; size: number } | null> {
    const { token } = await this.config();
    if (!token) return null;
    const file = await this.call<{ file_path?: string }>('getFile', { file_id: fileId });
    if (!file?.file_path) return null;
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length || buffer.length > 5 * 1024 * 1024) return null;
    return { buffer, size: buffer.length };
  }

  /**
   * Photo bytes for a stored inbox message. The inbound log keeps only the
   * Telegram file id, so the admin inbox proxy pulls the image on demand.
   */
  exportPhoto(fileId: string): Promise<{ buffer: Buffer; size: number } | null> {
    return this.fetchPhoto(fileId).catch(() => null);
  }

  /**
   * Plain text to a chat we already know. No parse mode: an admin's reply is
   * free text, and Telegram would read `_` or `*` in it as markup.
   */
  /**
   * Send one photo or document to a chat (the Messages inbox Attach button and
   * drag-and-drop). Telegram's Bot API takes the bytes as multipart form data;
   * the reply link is kept so the person still sees which message is answered.
   */
  async sendFile(
    chatId: string,
    file: { buffer: Buffer; filename: string; mimeType?: string },
    opts: { caption?: string; replyToMessageId?: number | null } = {},
  ): Promise<{ messageId: number | null; fileId: string | null; kind: 'PHOTO' | 'DOCUMENT' } | null> {
    const { token, enabled } = await this.config();
    if (!token || !enabled) return null;
    const isPhoto = (file.mimeType ?? '').startsWith('image/');
    const method = isPhoto ? 'sendPhoto' : 'sendDocument';
    const field = isPhoto ? 'photo' : 'document';
    try {
      const form = new FormData();
      form.append('chat_id', chatId);
      form.append(field, new Blob([new Uint8Array(file.buffer)], file.mimeType ? { type: file.mimeType } : undefined), file.filename);
      if (opts.caption?.trim()) form.append('caption', opts.caption.trim().slice(0, 1024));
      if (opts.replyToMessageId != null) form.append('reply_to_message_id', String(opts.replyToMessageId));
      const res = await fetch(API(token, method), { method: 'POST', body: form });
      const json = (await res.json()) as { ok: boolean; result?: any; description?: string };
      if (!json.ok) {
        this.logger.warn(`Telegram ${method} failed: ${json.description ?? res.status}`);
        return null;
      }
      const result = json.result as Record<string, any> | undefined;
      const photo = Array.isArray(result?.photo) ? result.photo[result.photo.length - 1] : undefined;
      return {
        messageId: typeof result?.message_id === 'number' ? result.message_id : null,
        fileId: isPhoto ? (photo?.file_id ?? null) : (result?.document?.file_id ?? null),
        kind: isPhoto ? 'PHOTO' : 'DOCUMENT',
      };
    } catch (err) {
      this.logger.warn(`Telegram ${method} error: ${(err as Error).message}`);
      return null;
    }
  }

  async sendText(
    chatId: string,
    text: string,
    replyToMessageId?: number | null,
  ): Promise<{ messageId: number | null } | null> {
    const payload: Record<string, unknown> = { chat_id: chatId, text };
    if (replyToMessageId != null) {
      // Telegram's own reply preview: the person sees which message is answered
      payload.reply_to_message_id = replyToMessageId;
      // the quoted message may have been deleted from the chat — still deliver,
      // just without the quote, instead of dropping the admin's answer
      payload.allow_sending_without_reply = true;
    }
    const res = await this.call<{ message_id?: number }>('sendMessage', payload);
    if (!res) return null;
    return { messageId: res.message_id ?? null };
  }

  /**
   * The newest dashboard photo this chat already sent, from the inbound log.
   *
   * Drivers routinely send the photo a few seconds BEFORE they tap Ready / Back
   * (or send it twice and type the number later). That photo was stored (P4) but
   * the armed capture answered "send the photo first" — so the reading never made
   * it to the trip and the trip showed no kilo photo at all. Look the evidence up
   * instead of asking again. Never reaches past the assignment's own start (an
   * earlier trip's photo must not become this trip's evidence).
   */
  private async recentOdoPhoto(
    chatId: string,
    assignmentId: string,
  ): Promise<{ photo: { buffer: Buffer; size: number }; inboundId: string | null; messageId: number | null } | null> {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { assignedAt: true, requestId: true },
    });
    if (!a) return null;
    const windowStart = new Date(Date.now() - 6 * 60 * 60_000);
    const since = a.assignedAt && a.assignedAt > windowStart ? a.assignedAt : windowStart;
    const cutoff = await this.odoRejectionCutoff(a.requestId ?? null);
    const afterRejection = cutoff != null && cutoff.getTime() >= since.getTime();
    const row = await this.prisma.telegramInboundMessage.findFirst({
      where: {
        chatId,
        // P4: one photo, one owner — consumed/rejected/ferry rows are excluded.
        odoUse: 'NONE',
        kind: 'PHOTO',
        photoFileId: { not: null },
        announcementId: null,
        receivedAt: afterRejection ? { gt: cutoff! } : { gte: since },
      },
      orderBy: { receivedAt: 'desc' },
      select: { id: true, photoFileId: true, telegramMessageId: true },
    });
    if (!row?.photoFileId) return null;
    const photo = await this.fetchPhoto(row.photoFileId).catch(() => null);
    if (!photo) return null;
    const msgId = row.telegramMessageId != null ? Number(row.telegramMessageId) : null;
    return {
      photo: { buffer: photo.buffer, size: photo.size ?? photo.buffer.length },
      inboundId: row.id ?? null,
      messageId: msgId != null && Number.isFinite(msgId) ? msgId : null,
    };
  }

  /** Driver sent text while a capture is armed: the number (or /cancel). true = consumed. */
  private async handleOdoText(chatId: string, text: string, messageId?: number, inboundId?: string | null): Promise<boolean> {
    // P8 — a capture survives a deploy: the row still says which trip is waiting
    const pending = this.pendingOdo.get(chatId) ?? (await this.loadPending(chatId));
    if (!pending) return false;
    const captureState = await this.pendingCaptureCheck(pending.assignmentId);
    if (!captureState.ok) {
      if (captureState.stale) {
        await this.discardPendingOdo(pending.assignmentId).catch(() => this.clearPending(pending.assignmentId));
        await this.call('sendMessage', {
          chat_id: chatId,
          text: fillTemplate((await this.driverTemplates()).reminderStaleCarReturn, { doc: captureState.doc ?? '—' }),
        });
        return true;
      }
      await this.clearPending(pending.assignmentId);
      return false;
    }
    const cleanMode = await this.cleanCardsEnabledFor(pending.stage, pending.assignmentId);
    if (text === '/cancel') {
      await this.clearPending(pending.assignmentId);
      const textCancel = (await this.driverTemplates()).cancelDone;
      if (cleanMode) await this.editLegCardState(chatId, pending.assignmentId, pending.stage, textCancel, 'ERROR');
      else await this.call('sendMessage', { chat_id: chatId, text: textCancel });
      return true;
    }
    // any other command aborts the capture instead of being swallowed by it
    if (text.startsWith('/')) {
      this.pendingOdo.delete(chatId);
      return false;
    }
    // Phase 3D guard: no number accepted/recorded while another trip is live.
    const blocked = await this.checkOdoGuard(pending.assignmentId);
    if (blocked) {
      this.logger.warn(`next-trip guard blocked odometer number on ${pending.assignmentId}: ${blocked.doc}`);
      await this.claimInboundOdo(
        [inboundId],
        { ownerType: 'CAR', ownerId: pending.assignmentId, stage: pending.stage, attemptAt: new Date(pending.at) },
        'VOID',
      );
      await this.call('sendMessage', {
        chat_id: chatId,
        text: fillTemplate((await this.driverTemplates()).nextTripBlockedToast, { doc: blocked.doc }),
      });
      return true;
    }
    // the photo may have arrived BEFORE the tap armed this capture (or before a
    // re-arm) — it is already in the inbound log, so use it rather than nagging.
    // A rejected photo is evidence for Administration, never fresh driver input.
    let photo: { buffer: Buffer; size: number } | undefined = pending.photo;
    const rejectedPending = await this.pendingPhotoRejected(pending.assignmentId).catch(() => false);
    if (rejectedPending) {
      photo = undefined;
      if (pending.photo) this.pendingOdo.set(chatId, { ...pending, photo: undefined, at: Date.now() });
    }
    if (!photo && !rejectedPending) {
      const recent = await this.recentOdoPhoto(chatId, pending.assignmentId).catch(() => null);
      if (recent) {
        photo = recent.photo;
        await this.claimInboundOdo([recent.inboundId], {
          ownerType: 'CAR',
          ownerId: pending.assignmentId,
          stage: pending.stage,
          attemptAt: new Date(pending.at),
        });
        if (recent.messageId != null) await this.trackDriverInput(chatId, pending.assignmentId, pending.stage, recent.messageId);
      }
      if (!photo) photo = (await this.pendingPhotoFromDb(pending.assignmentId)) ?? undefined;
      if (photo) this.pendingOdo.set(chatId, { ...pending, photo, at: Date.now() });
    }
    if (!photo) {
      // P7 — the number is KEPT, not thrown away: CAR-202611-0023 lost 341,363
      // exactly here (the driver typed it 80 minutes after the photo window shut).
      const digits = text.replace(/[,\s]/g, '');
      if (!/^\d{1,7}$/.test(digits)) {
        const textAsk = (await this.driverTemplates()).askSendNumberOnly;
        if (cleanMode) await this.editLegCardState(chatId, pending.assignmentId, pending.stage, textAsk, 'ASK_NUMBER');
        else await this.call('sendMessage', { chat_id: chatId, text: textAsk });
        return true;
      }
      const num = Number(digits);
      if (messageId != null) await this.trackDriverInput(chatId, pending.assignmentId, pending.stage, messageId);
      await this.armOdo(chatId, pending.assignmentId, pending.stage, undefined, num, !!pending.auto, [inboundId]);
      const textKept = fillTemplate((await this.driverTemplates()).askNumberKept, { km: num.toLocaleString() });
      if (cleanMode) await this.showLegCard(chatId, pending.assignmentId, pending.stage, textKept, 'ASK_PHOTO');
      else await this.call('sendMessage', { chat_id: chatId, text: textKept });
      return true;
    }
    const cleanNum = text.replace(/[,\s]/g, '');
    if (!/^\d{1,7}$/.test(cleanNum)) {
      const textAsk = (await this.driverTemplates()).askNumberOnlyWithPhoto;
      if (cleanMode) await this.editLegCardState(chatId, pending.assignmentId, pending.stage, textAsk, 'ASK_NUMBER');
      else await this.call('sendMessage', { chat_id: chatId, text: textAsk });
      return true;
    }
    if (messageId != null) await this.trackDriverInput(chatId, pending.assignmentId, pending.stage, messageId);
    if (pending.auto) {
      // Phase 3B: auto capture always shows the photo–number confirm card first.
      const km = Number(cleanNum);
      const tpl = await this.driverTemplates();
      await this.armOdo(chatId, pending.assignmentId, pending.stage, photo, km, true, [inboundId]);
      const text = this.autoConfirmText(tpl, pending.stage, km);
      const keyboard = this.odoConfirmKeyboard(pending.assignmentId, tpl, this.currentOdoToken(chatId));
      if (cleanMode) await this.showLegCard(chatId, pending.assignmentId, pending.stage, text, 'CONFIRM', keyboard, { forceNew: true });
      else await this.call('sendMessage', { chat_id: chatId, text, reply_markup: keyboard });
      return true;
    }
    await this.claimInboundOdo([inboundId], {
      ownerType: 'CAR',
      ownerId: pending.assignmentId,
      stage: pending.stage,
      attemptAt: new Date(pending.at),
    });
    await this.recordOdoReading(chatId, pending, Number(cleanNum), photo);
    return true;
  }

  /** Plan §16 leg-card flow switch (test DB / env; default off = old flow). */
  private async cleanCardsEnabled(): Promise<boolean> {
    if (process.env.DRIVER_CLEAN_CARDS === '1') return true;
    try {
      const row = await this.prisma.systemSetting.findUnique({
        where: { key: 'driver.clean_cards' },
        select: { value: true },
      });
      return row?.value === '1' || row?.value === 'true';
    } catch {
      return false;
    }
  }

  /**
   * §16 old-card gate. The flag applies to cards sent from now on: READY starts
   * clean while the flag is on. BACK stays clean only when this assignment
   * actually started clean (a READY LEG_CARD tracker row exists); old-flow cards
   * such as CAR-202612-0086 keep the old Back at Office flow to the end.
   */
  private async cleanCardsEnabledFor(stage: 'READY' | 'BACK', assignmentId: string): Promise<boolean> {
    if (!(await this.cleanCardsEnabled())) return false;
    if (stage === 'READY') return true;
    return this.assignmentStartedClean(assignmentId);
  }

  /**
   * §16 old-card gate for BACK: true when this assignment ever opened a clean
   * READY card, even after that card was retracted (cleanupStatus set). Old-flow
   * cards never write a READY LEG_CARD row.
   */
  private async assignmentStartedClean(assignmentId: string): Promise<boolean> {
    return !!(await this.anyLegCardRow(assignmentId, 'READY'));
  }

  /** Any LEG_CARD row for a stage, including a retracted one (any cleanupStatus). */
  private async anyLegCardRow(assignmentId: string, stage: 'READY' | 'BACK'): Promise<any | null> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findFirst) return null;
      return await db.findFirst({
        where: { assignmentId, legStage: stage, role: 'LEG_CARD' },
        orderBy: { createdAt: 'desc' },
      });
    } catch {
      return null;
    }
  }

  /** Terminal status for a permanent (non-retryable) Telegram cleanup failure. */
  private cleanupStatusFor(outcome: DriverMessageCleanupOutcome): string {
    return outcome.status === 'FAILED' && outcome.retryable === false ? 'FAILED_PERMANENT' : outcome.status;
  }

  private driverMessagesDb(): any {
    return (this.prisma as any).carDriverMessage;
  }

  private async getLegCardRow(assignmentId: string, stage: 'READY' | 'BACK'): Promise<any | null> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findFirst) return null;
      return await db.findFirst({
        where: { assignmentId, legStage: stage, role: 'LEG_CARD', cleanupStatus: null },
        orderBy: { createdAt: 'desc' },
      });
    } catch {
      return null;
    }
  }

  /** Persist a driver photo/number message id for cleanup after restart. */
  private async trackDriverInput(
    chatId: string,
    assignmentId: string,
    stage: 'READY' | 'BACK',
    messageId?: number,
  ): Promise<void> {
    if (typeof messageId !== 'number' || !Number.isFinite(messageId) || messageId <= 0) return;
    try {
      const db = this.driverMessagesDb();
      if (!db?.upsert) return;
      await db.upsert({
        where: { chatId_messageId_role: { chatId, messageId, role: 'INPUT' } },
        update: { assignmentId, legStage: stage, kind: 'USER', state: 'PENDING', cleanupStatus: null, lastError: null },
        create: {
          assignmentId,
          legStage: stage,
          role: 'INPUT',
          kind: 'USER',
          chatId,
          messageId,
          state: 'PENDING',
        },
      });
    } catch (e) {
      this.logger.warn(`track driver input failed: ${(e as Error).message}`);
    }
  }

  /** Track a temporary bot prompt for one leg so the leg cleanup removes it. */
  private async trackTransientBot(
    chatId: string,
    assignmentId: string,
    stage: 'READY' | 'BACK',
    messageId?: number,
  ): Promise<void> {
    if (typeof messageId !== 'number' || !Number.isFinite(messageId) || messageId <= 0) return;
    try {
      const db = this.driverMessagesDb();
      if (!db?.upsert) return;
      await db.upsert({
        where: { chatId_messageId_role: { chatId, messageId, role: 'TRANSIENT' } },
        update: { assignmentId, legStage: stage, kind: 'BOT', state: 'PENDING', cleanupStatus: null, lastError: null },
        create: {
          assignmentId,
          legStage: stage,
          role: 'TRANSIENT',
          kind: 'BOT',
          chatId,
          messageId,
          state: 'PENDING',
        },
      });
    } catch (e) {
      this.logger.warn(`track transient bot message failed: ${(e as Error).message}`);
    }
  }

  /** Track a requester delay/no-show notice so it can be removed when the requester arrives. */
  private async trackDriverNotice(
    chatId: string,
    assignmentId: string,
    messageId: number,
    state: 'DELAY' | 'WAIT',
  ): Promise<void> {
    if (typeof messageId !== 'number' || !Number.isFinite(messageId) || messageId <= 0) return;
    try {
      const db = this.driverMessagesDb();
      if (!db?.upsert) return;
      await db.upsert({
        where: { chatId_messageId_role: { chatId, messageId, role: 'DELAY_NOTICE' } },
        update: { assignmentId, kind: 'BOT', state, cleanupStatus: null, cleanupAttemptedAt: null, deletedAt: null, lastError: null },
        create: {
          assignmentId,
          legStage: null,
          role: 'DELAY_NOTICE',
          kind: 'BOT',
          chatId,
          messageId,
          state,
          cleanupStatus: null,
          cleanupAttemptedAt: null,
          deletedAt: null,
          lastError: null,
        },
      });
    } catch (e) {
      this.logger.warn(`track driver notice failed: ${(e as Error).message}`);
    }
  }

  /** Track an Edit Trip Details notice so Acknowledge can clean it after restart too. */
  private async trackTripChangeNotice(
    chatId: string,
    assignmentId: string,
    messageId: number,
  ): Promise<void> {
    if (typeof messageId !== 'number' || !Number.isFinite(messageId) || messageId <= 0) return;
    try {
      const db = this.driverMessagesDb();
      if (!db?.upsert) return;
      await db.upsert({
        where: { chatId_messageId_role: { chatId, messageId, role: 'TRIP_CHANGE' } },
        update: { assignmentId, kind: 'BOT', state: 'PENDING', cleanupStatus: null, cleanupAttemptedAt: null, deletedAt: null, lastError: null },
        create: {
          assignmentId,
          legStage: null,
          role: 'TRIP_CHANGE',
          kind: 'BOT',
          chatId,
          messageId,
          state: 'PENDING',
          cleanupStatus: null,
          cleanupAttemptedAt: null,
          deletedAt: null,
          lastError: null,
        },
      });
    } catch (e) {
      this.logger.warn(`track trip change notice failed: ${(e as Error).message}`);
    }
  }

  /** Track a Share Trip notice so Acknowledge can clean it after restart too. */
  private async trackShareNotice(
    chatId: string,
    assignmentId: string,
    messageId: number,
  ): Promise<void> {
    if (typeof messageId !== 'number' || !Number.isFinite(messageId) || messageId <= 0) return;
    try {
      const db = this.driverMessagesDb();
      if (!db?.upsert) return;
      await db.upsert({
        where: { chatId_messageId_role: { chatId, messageId, role: 'SHARE_JOIN' } },
        update: { assignmentId, kind: 'BOT', state: 'PENDING', cleanupStatus: null, cleanupAttemptedAt: null, deletedAt: null, lastError: null },
        create: {
          assignmentId,
          legStage: null,
          role: 'SHARE_JOIN',
          kind: 'BOT',
          chatId,
          messageId,
          state: 'PENDING',
          cleanupStatus: null,
          cleanupAttemptedAt: null,
          deletedAt: null,
          lastError: null,
        },
      });
    } catch (e) {
      this.logger.warn(`track share notice failed: ${(e as Error).message}`);
    }
  }

  /** Public hook for CarsService: clear delay/no-show notices on a closed trip. */
  async cleanupRequesterDelayNotices(assignmentId: string): Promise<void> {
    await this.cleanupRequesterNotices(assignmentId);
  }

  /** Delete (or archive >48h) tracked requester delay/no-show notices for an assignment. */
  private async cleanupRequesterNotices(assignmentId: string): Promise<void> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findMany) return;
      const rows = await db.findMany({
        where: { assignmentId, role: 'DELAY_NOTICE', cleanupStatus: null },
      });
      if (!Array.isArray(rows) || rows.length === 0) return;
      const byChat = new Map<string, any[]>();
      for (const row of rows) {
        const chat = String(row.chatId ?? '');
        if (!chat) continue;
        const list = byChat.get(chat) ?? [];
        list.push(row);
        byChat.set(chat, list);
      }
      for (const [chat, list] of byChat) {
        const outcomes = await this.cleanupDriverChatMessages(
          chat,
          list.map((r) => ({ messageId: Number(r.messageId), kind: 'BOT' as const })),
          { maxAttempts: 2, retryDelayMs: 250 },
        ).catch(() => [] as DriverMessageCleanupOutcome[]);
        const byId = new Map(outcomes.map((o) => [o.messageId, o]));
        for (const row of list) {
          const outcome = byId.get(Number(row.messageId));
          if (!outcome) continue;
          await db.update({
            where: { id: row.id },
            data: {
              cleanupStatus: this.cleanupStatusFor(outcome),
              cleanupAttemptedAt: new Date(),
              deletedAt: outcome.status === 'DELETED' ? new Date() : row.deletedAt ?? null,
              lastError: outcome.error ?? null,
            },
          }).catch(() => undefined);
        }
      }
      this.logger.log(`requester notice cleanup ${assignmentId}: ${rows.length} row(s)`);
    } catch (e) {
      this.logger.warn(`requester notice cleanup failed ${assignmentId}: ${(e as Error).message}`);
    }
  }

  private async sendPhotoBuffer(
    chatId: string,
    buffer: Buffer,
    caption: string,
  ): Promise<{ message_id: number } | null> {
    const { token, enabled } = await this.config();
    if (!token || !enabled) return null;
    try {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('caption', caption);
      fd.append('parse_mode', 'HTML');
      fd.append('photo', new Blob([new Uint8Array(buffer)], { type: 'image/jpeg' }), 'odometer.jpg');
      const res = await fetch(API(token, 'sendPhoto'), { method: 'POST', body: fd });
      const json = (await res.json()) as { ok: boolean; result?: { message_id?: number }; description?: string };
      if (!json.ok || !json.result?.message_id) {
        this.logger.warn(`Telegram sendPhoto failed: ${json.description ?? res.status}`);
        return null;
      }
      return { message_id: json.result.message_id };
    } catch (err) {
      this.logger.warn(`Telegram sendPhoto error: ${(err as Error).message}`);
      return null;
    }
  }

  private async editMessageMediaPhoto(
    chatId: string,
    messageId: number,
    buffer: Buffer,
    caption: string,
  ): Promise<boolean> {
    const { token, enabled } = await this.config();
    if (!token || !enabled) return false;
    try {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('message_id', String(messageId));
      fd.append(
        'media',
        JSON.stringify({ type: 'photo', media: 'attach://odoPhoto', caption, parse_mode: 'HTML' }),
      );
      fd.append('reply_markup', JSON.stringify({ inline_keyboard: [] }));
      fd.append('odoPhoto', new Blob([new Uint8Array(buffer)], { type: 'image/jpeg' }), 'odometer.jpg');
      const res = await fetch(API(token, 'editMessageMedia'), { method: 'POST', body: fd });
      const json = (await res.json()) as { ok: boolean; description?: string };
      if (json.ok) return true;
      if (/message is not modified/i.test(json.description ?? '')) return true;
      this.logger.warn(`Telegram editMessageMedia failed: ${json.description ?? res.status}`);
      return false;
    } catch (err) {
      this.logger.warn(`Telegram editMessageMedia error: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Send or edit the single tracked leg card (ASK_VEHICLE/ASK_PHOTO/CONFIRM/ERROR).
   * forceNew skips the edit and sends a replacement below the last driver input.
   */
  private async showLegCard(
    chatId: string,
    assignmentId: string,
    stage: 'READY' | 'BACK',
    text: string,
    state: string,
    keyboard?: CardKeyboard,
    opts: { forceNew?: boolean } = {},
  ): Promise<any | null> {
    const db = this.driverMessagesDb();
    const row = await this.getLegCardRow(assignmentId, stage);
    if (row && row.cleanupStatus == null) {
      if (row.state === 'SAVED') return row;
      if (!canTransitionLegCard(row.state, state)) {
        this.logger.warn(`leg card ${stage} transition refused ${row.state} -> ${state} msg=${row.messageId}`);
        return row;
      }
      if (!opts.forceNew) {
        const ok = await this.editMessage(
          chatId,
          Number(row.messageId),
          text,
          keyboard ?? { inline_keyboard: [] },
        ).catch(() => false);
        if (ok) {
          try {
            await db.update({ where: { id: row.id }, data: { state, lastError: null } });
          } catch { /* row state is best-effort */ }
          this.logger.log(`leg card ${stage} ${state} msg=${row.messageId}`);
          return { ...row, state };
        }
      }
    }
    const sent = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text,
      ...(keyboard ? { reply_markup: keyboard } : {}),
    });
    if (!sent?.message_id) return row ?? null;
    if (row) {
      const oldMessageId = Number(row.messageId);
      try {
        await db.update({
          where: { id: row.id },
          data: { chatId, messageId: sent.message_id, state, cleanupStatus: null, lastError: null },
        });
      } catch { /* best-effort */ }
      if (oldMessageId && oldMessageId !== sent.message_id) {
        // edit failed on the old card: remove/archive it so only the replacement
        // stays with active buttons (R5 fallback — never two visible asks).
        await this.cleanupDriverChatMessages(
          chatId,
          [{ messageId: oldMessageId, kind: 'BOT' }],
          { maxAttempts: 1 },
        ).catch(() => []);
      }
      this.logger.log(`leg card ${stage} ${state} msg=${sent.message_id}`);
      return { ...row, chatId, messageId: sent.message_id, state };
    }
    try {
      const created = await db.create({
        data: { assignmentId, legStage: stage, role: 'LEG_CARD', kind: 'BOT', chatId, messageId: sent.message_id, state },
      });
      this.logger.log(`leg card ${stage} ${state} msg=${sent.message_id}`);
      return created;
    } catch (e) {
      this.logger.warn(`leg card create failed ${stage}: ${(e as Error).message}`);
      return null;
    }
  }

  /** Edit the active leg card to an error/ask state; never touches a saved final card. */
  private async editLegCardState(
    chatId: string,
    assignmentId: string,
    stage: 'READY' | 'BACK',
    text: string,
    state: string,
    keyboard?: CardKeyboard,
  ): Promise<void> {
    const db = this.driverMessagesDb();
    const row = await this.getLegCardRow(assignmentId, stage);
    if (row && row.cleanupStatus == null) {
      if (row.state === 'SAVED') return;
      if (!canTransitionLegCard(row.state, state)) {
        this.logger.warn(`leg card ${stage} transition refused ${row.state} -> ${state} msg=${row.messageId}`);
        return;
      }
      const ok = await this.editMessage(
        chatId,
        Number(row.messageId),
        text,
        keyboard ?? { inline_keyboard: [] },
      ).catch(() => false);
      if (ok) {
        try {
          await db.update({ where: { id: row.id }, data: { state, lastError: null } });
        } catch { /* best-effort */ }
        return;
      }
    }
    await this.showLegCard(chatId, assignmentId, stage, text, state, keyboard);
  }

  /**
   * Refusal card for a rejected odometer input: send a NEW card below the
   * driver's photo/number (Ferry shows it the same way), move the tracked row
   * to it, and clean up the older card above the rejected input.
   */
  private async postLegCardBelow(
    chatId: string,
    assignmentId: string,
    stage: 'READY' | 'BACK',
    text: string,
  ): Promise<void> {
    await this.showLegCard(chatId, assignmentId, stage, text, 'ERROR', undefined, { forceNew: true });
  }

  /** Final Start/End Odometer card = the captured photo + km/time caption (in place). */
  private async finalizeLegCard(
    assignmentId: string,
    stage: 'READY' | 'BACK',
    km?: number,
    photoOverride?: { buffer: Buffer; size: number },
  ): Promise<void> {
    try {
      if (!(await this.cleanCardsEnabledFor(stage, assignmentId))) return;
      const a = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: {
          startOdoKm: true,
          endOdoKm: true,
          startOdoAt: true,
          endOdoAt: true,
          startOdoPhoto: true,
          endOdoPhoto: true,
          driver: { select: { telegramChatId: true } },
          vehicle: { select: { vehicleNo: true } },
          request: { select: { docNumber: true } },
        },
      });
      const chatId = a?.driver?.telegramChatId;
      if (!a || !chatId) return;
      const tpl = await this.driverTemplates();
      const finalKm = (stage === 'READY' ? a.startOdoKm : a.endOdoKm) ?? km ?? 0;
      const when = (stage === 'READY' ? a.startOdoAt : a.endOdoAt) ?? new Date();
      const caption = fillTemplate(stage === 'READY' ? tpl.legStartCaption : tpl.legEndCaption, {
        docNumber: escapeHtml(a.request?.docNumber ?? ''),
        vehicleNo: escapeHtml(a.vehicle?.vehicleNo ?? ''),
        km: Number(finalKm).toLocaleString(),
        time: fmtTime(when),
      });
      let photo = photoOverride;
      if (!photo) {
        const name = stage === 'READY' ? a.startOdoPhoto : a.endOdoPhoto;
        if (name && /^[0-9a-f-]{36}\.(jpg|png|webp)$/.test(name)) {
          try {
            const file = odoPath(name);
            if (fs.existsSync(file)) {
              const buffer = fs.readFileSync(file);
              if (buffer.length) photo = { buffer, size: buffer.length };
            }
          } catch { /* keep text fallback below */ }
        }
      }
      const db = this.driverMessagesDb();
      const row = await this.getLegCardRow(assignmentId, stage);
      const saveRow = async (data: Record<string, unknown>, messageId?: number) => {
        try {
          if (row) await db.update({ where: { id: row.id }, data });
          else if (messageId != null && db?.create) {
            await db.create({
              data: { assignmentId, legStage: stage, role: 'LEG_CARD', kind: 'BOT', chatId, messageId, state: 'SAVED' },
            });
          }
        } catch { /* best-effort */ }
      };
      if (!photo) {
        const text = `${caption}\n📷 —`;
        if (row) {
          const ok = await this.editMessage(chatId, Number(row.messageId), text, { inline_keyboard: [] }).catch(() => false);
          if (ok) {
            await saveRow({ state: 'SAVED', cleanupStatus: null, lastError: null });
            this.logger.log(`leg card ${stage} SAVED msg=${row.messageId}`);
            return;
          }
        }
        const sent = await this.call<{ message_id?: number }>('sendMessage', { chat_id: chatId, text });
        if (sent?.message_id) {
          await saveRow({ messageId: sent.message_id, state: 'SAVED', cleanupStatus: null, lastError: null }, sent.message_id);
          this.logger.log(`leg card ${stage} SAVED msg=${sent.message_id}`);
        }
        return;
      }
      if (row) {
        const oldCardMessageId = Number(row.messageId);
        const edited = await this.editMessageMediaPhoto(chatId, oldCardMessageId, photo.buffer, caption);
        if (edited) {
          await saveRow({ state: 'SAVED', cleanupStatus: null, lastError: null });
          this.logger.log(`leg card ${stage} SAVED msg=${row.messageId}`);
          return;
        }
        const sent = await this.sendPhotoBuffer(chatId, photo.buffer, caption);
        if (sent?.message_id) {
          await saveRow({ messageId: sent.message_id, state: 'SAVED', cleanupStatus: null, lastError: null });
          await this.cleanupDriverChatMessages(chatId, [{ messageId: oldCardMessageId, kind: 'BOT' }], { maxAttempts: 1 }).catch(() => []);
          this.logger.log(`leg card ${stage} SAVED replacement msg=${sent.message_id}`);
        }
        return;
      }
      const sent = await this.sendPhotoBuffer(chatId, photo.buffer, caption);
      if (sent?.message_id) {
        await saveRow({}, sent.message_id);
        this.logger.log(`leg card ${stage} SAVED msg=${sent.message_id}`);
      }
    } catch (e) {
      this.logger.warn(`finalize leg card failed ${stage} ${assignmentId}: ${(e as Error).message}`);
    }
  }

  /** Clean DB-tracked driver inputs + any transient bot rows for one leg; survives restart. */
  private async cleanupTrackedMessages(
    chatId: string,
    assignmentId: string,
    stage: 'READY' | 'BACK',
  ): Promise<void> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findMany) return;
      const rows = await db.findMany({
        where: { assignmentId, legStage: stage, role: { in: ['INPUT', 'TRANSIENT'] }, cleanupStatus: null },
        orderBy: { createdAt: 'asc' },
      });
      if (!Array.isArray(rows) || rows.length === 0) return;
      const items = rows.map((r: any) => ({
        messageId: Number(r.messageId),
        kind: r.kind === 'BOT' ? ('BOT' as const) : ('USER' as const),
      }));
      const outcomes = await this.cleanupDriverChatMessages(chatId, items, { maxAttempts: 2, retryDelayMs: 250 });
      const now = new Date();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const outcome = outcomes[i];
        if (!outcome) continue;
        try {
          await db.update({
            where: { id: row.id },
            data: {
              cleanupStatus: this.cleanupStatusFor(outcome),
              cleanupAttemptedAt: now,
              deletedAt: ['DELETED', 'NOT_FOUND', 'ARCHIVED'].includes(outcome.status) ? now : null,
              lastError: outcome.error ?? null,
            },
          });
        } catch { /* best-effort */ }
        await this.archiveIfArchived(row, outcome, { chatId, assignmentId, legStage: stage });
      }
      const summary = outcomes.map((o) => `${o.kind}:${o.messageId}:${o.status}`).join(', ');
      this.logger.log(`tracked cleanup ${assignmentId} ${stage}: ${summary}`);
      const skippedAge = outcomes.filter((o) => o.status === 'SKIPPED_AGE');
      const failed = outcomes.filter((o) => o.status === 'FAILED');
      if (skippedAge.length > 0 || failed.length > 0) {
        this.logger.warn(`tracked cleanup skipped ${assignmentId} ${stage}: ${summary}`);
      }
      if (skippedAge.length > 0) {
        const a = await this.prisma.carAssignment
          .findUnique({ where: { id: assignmentId }, select: { requestId: true } })
          .catch(() => null);
        if (a?.requestId) {
          await this.audit.log({
            username: 'driver-telegram',
            action: 'TELEGRAM_CLEANUP_SKIPPED_AGE',
            module: 'CARS',
            recordId: a.requestId,
            newValue: { assignmentId, stage, outcomes: skippedAge },
          });
        }
      }
    } catch (e) {
      this.logger.warn(`tracked cleanup failed ${assignmentId}: ${(e as Error).message}`);
    }
  }

  /**
   * R7 — send a tracked driver reminder. One active reminder per assignment +
   * type (+ leg stage); duplicate sends while active are skipped. A reminder older
   * than 24h is cleaned first (delete / §16.8 archive) and may be sent again.
   */
  async sendDriverReminder(input: {
    assignmentId?: string | null;
    legStage?: 'READY' | 'BACK' | null;
    type: string;
    chatId: string;
    text: string;
  }): Promise<boolean> {
    try {
      const db = this.driverMessagesDb();
      const ttlMs = 24 * 3600_000;
      if (input.assignmentId && db?.findMany) {
        const existing = await db.findMany({
          where: {
            assignmentId: input.assignmentId,
            role: 'REMINDER',
            state: input.type,
            cleanupStatus: null,
            ...(input.legStage ? { legStage: input.legStage } : {}),
          },
          orderBy: { createdAt: 'asc' },
        });
        if (Array.isArray(existing) && existing.length) {
          const now = Date.now();
          const age = (r: any) => now - new Date(r.createdAt).getTime();
          const stale = existing.filter((r: any) => age(r) >= ttlMs);
          const fresh = existing.filter((r: any) => age(r) < ttlMs);
          if (stale.length) await this.cleanupReminderRows(stale);
          if (fresh.length) return false;
        }
      }
      const sent = await this.call<{ message_id?: number }>('sendMessage', {
        chat_id: input.chatId,
        text: input.text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      });
      if (!sent?.message_id) return false;
      this.lastSentMessageId = sent.message_id;
      if (input.assignmentId && db?.upsert) {
        await db.upsert({
          where: { chatId_messageId_role: { chatId: input.chatId, messageId: sent.message_id, role: 'REMINDER' } },
          update: {
            assignmentId: input.assignmentId,
            legStage: input.legStage ?? null,
            state: input.type,
            kind: 'BOT',
            cleanupStatus: null,
            lastError: null,
          },
          create: {
            assignmentId: input.assignmentId,
            legStage: input.legStage ?? null,
            role: 'REMINDER',
            state: input.type,
            kind: 'BOT',
            chatId: input.chatId,
            messageId: sent.message_id,
          },
        });
      }
      return true;
    } catch (e) {
      this.logger.warn(`send driver reminder failed: ${(e as Error).message}`);
      return false;
    }
  }

  /** Clean tracked REMINDER rows with delete / >48h archive fallback and record outcomes. */
  private async cleanupReminderRows(rows: any[]): Promise<void> {
    const db = this.driverMessagesDb();
    if (!Array.isArray(rows) || rows.length === 0 || !db?.update) return;
    for (const row of rows) {
      try {
        const outcomes = await this.cleanupDriverChatMessages(
          String(row.chatId),
          [{ messageId: Number(row.messageId), kind: 'BOT' }],
          { maxAttempts: 2, retryDelayMs: 250 },
        );
        const outcome = outcomes[0];
        if (!outcome) continue;
        const now = new Date();
        await db.update({
          where: { id: row.id },
          data: {
            cleanupStatus: this.cleanupStatusFor(outcome),
            cleanupAttemptedAt: now,
            deletedAt: ['DELETED', 'NOT_FOUND', 'ARCHIVED'].includes(outcome.status) ? now : null,
            lastError: outcome.error ?? null,
          },
        });
        await this.archiveIfArchived(row, outcome);
        this.logger.log(
          `reminder cleanup ${row.assignmentId ?? ''} ${row.state ?? ''}: BOT:${row.messageId}:${outcome.status}`,
        );
      } catch (e) {
        this.logger.warn(`reminder cleanup failed ${row.messageId}: ${(e as Error).message}`);
      }
    }
  }

  /** R7 — remove active driver reminders whose stage/scope is now resolved. */
  async cleanupDriverReminders(
    assignmentId: string,
    scope: 'NOTED' | 'READY' | 'BACK' | 'ALL' = 'ALL',
  ): Promise<void> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findMany) return;
      const rows = await db.findMany({
        where: { assignmentId, role: 'REMINDER', cleanupStatus: null },
        orderBy: { createdAt: 'asc' },
      });
      if (!Array.isArray(rows) || rows.length === 0) return;
      const selected = rows.filter((r: any) => {
        if (scope === 'ALL' || scope === 'BACK') return true;
        if (scope === 'NOTED') return r.state === 'NOTED';
        return r.state === 'NOTED' || r.legStage === 'READY';
      });
      await this.cleanupReminderRows(selected);
    } catch (e) {
      this.logger.warn(`cleanup driver reminders failed ${assignmentId}: ${(e as Error).message}`);
    }
  }

  /** R7 — auto-delete/archive active driver reminders older than 24h. */
  async sweepDriverReminders(maxAgeMs = 24 * 3600_000): Promise<number> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findMany) return 0;
      const rows = await db.findMany({
        where: { role: 'REMINDER', cleanupStatus: null, createdAt: { lt: new Date(Date.now() - maxAgeMs) } },
        orderBy: { createdAt: 'asc' },
      });
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      await this.cleanupReminderRows(rows);
      return rows.length;
    } catch (e) {
      this.logger.warn(`sweep driver reminders failed: ${(e as Error).message}`);
      return 0;
    }
  }

  /** Plan §16.7 — retry FAILED driver-chat cleanup rows (oldest first, bounded batch). */
  async sweepFailedDriverCleanups(opts: { limit?: number; minAgeMs?: number } = {}): Promise<number> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findMany) return 0;
      const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
      const minAgeMs = Math.max(0, Number(opts.minAgeMs ?? 10 * 60_000));
      const cutoff = new Date(Date.now() - minAgeMs);
      const rows = await db.findMany({
        // legacy rows may have no attempt stamp — treat them as due; permanent
        // failures are terminal (FAILED_PERMANENT) and never selected again
        where: {
          cleanupStatus: 'FAILED',
          OR: [{ cleanupAttemptedAt: { lt: cutoff } }, { cleanupAttemptedAt: null }],
        },
        orderBy: { cleanupAttemptedAt: 'asc' },
        take: limit,
      });
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      let resolved = 0;
      for (const row of rows) {
        const kind = row.kind === 'USER' ? ('USER' as const) : ('BOT' as const);
        const outcomes = await this.cleanupDriverChatMessages(
          String(row.chatId),
          [{ messageId: Number(row.messageId), kind }],
          { maxAttempts: 2, retryDelayMs: 250 },
        );
        const outcome = outcomes[0];
        if (!outcome) continue;
        const now = new Date();
        const status = this.cleanupStatusFor(outcome);
        await db.update({
          where: { id: row.id },
          data: {
            cleanupStatus: status,
            cleanupAttemptedAt: now,
            lastError: outcome.error ?? null,
            deletedAt: ['DELETED', 'NOT_FOUND', 'ARCHIVED'].includes(status) ? now : row.deletedAt ?? null,
          },
        }).catch(() => undefined);
        await this.archiveIfArchived(row, outcome);
        if (status !== 'FAILED' && status !== 'FAILED_PERMANENT') resolved++;
        this.logger.log(`failed cleanup retry ${row.assignmentId ?? ''} ${row.role}:${row.messageId}:${status}`);
      }
      return resolved;
    } catch (e) {
      this.logger.warn(`sweep failed driver cleanups failed: ${(e as Error).message}`);
      return 0;
    }
  }

  /** Plan §16.7 — desk/admin odometer capture: keep only the final Start/End card. */
  async syncLegCardsAfterCapture(
    assignmentId: string,
    stage: 'READY' | 'BACK',
    km?: number,
    opts: { requireExistingCard?: boolean } = {},
  ): Promise<void> {
    try {
      // An armed capture for this leg is spent, even on the old flow where there
      // is no clean card to finalize — a stale entry would swallow the next message.
      let pendingInMemory = false;
      for (const [chatId, p] of this.pendingOdo) {
        if (p.assignmentId === assignmentId && p.stage === stage) {
          this.pendingOdo.delete(chatId);
          pendingInMemory = true;
        }
      }
      const a = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { pendingOdoStage: true, driver: { select: { telegramChatId: true } } },
      });
      // Clear the DB pending columns + photo too (a sibling never goes through
      // captureOdometer's own-row pending clear).
      if (pendingInMemory || a?.pendingOdoStage === stage) await this.clearPending(assignmentId);
      await this.cleanupDriverReminders(assignmentId, stage);
      if (!(await this.cleanCardsEnabledFor(stage, assignmentId))) return;
      const chatId = a?.driver?.telegramChatId;
      if (!chatId) return;
      await this.cleanupTrackedMessages(chatId, assignmentId, stage);
      const row = await this.getLegCardRow(assignmentId, stage);
      // A shared-ride partner only resolves leg cards it already has: a partner
      // that never opened a clean card must not get an unsolicited final card.
      if (opts.requireExistingCard && !row && !(await this.anyLegCardRow(assignmentId, stage))) return;
      if (!row || row.state !== 'SAVED') await this.finalizeLegCard(assignmentId, stage, km);
    } catch (e) {
      this.logger.warn(`sync leg cards after capture failed ${assignmentId} ${stage}: ${(e as Error).message}`);
    }
  }

  /** Plan §16.7 — auto-close: retract unfinished leg cards/inputs; final SAVED cards stay. */
  async retractOpenDriverLegCards(assignmentId: string): Promise<void> {
    try {
      // An armed capture must not survive the close (memory, pending columns, photo).
      await this.clearPending(assignmentId);
      await this.cleanupDriverReminders(assignmentId, 'ALL');
      if (!(await this.cleanCardsEnabled())) return;
      const db = this.driverMessagesDb();
      if (!db?.findMany) return;
      const rows = await db.findMany({
        where: { assignmentId, role: 'LEG_CARD', cleanupStatus: null },
        orderBy: { createdAt: 'asc' },
      });
      const stages = new Set<'READY' | 'BACK'>();
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row.state === 'SAVED') continue;
          stages.add(row.legStage === 'BACK' ? 'BACK' : 'READY');
        }
      }
      for (const stage of stages) await this.retractLegCard(assignmentId, stage, { skipSaved: true });
    } catch (e) {
      this.logger.warn(`retract open leg cards failed ${assignmentId}: ${(e as Error).message}`);
    }
  }


  /**
   * §16.5 — undo Back at Office retracts the End Odometer card and tracked inputs.
   * `skipSaved` keeps a finalized SAVED card of the same stage when only an
   * unfinished duplicate card is being retracted (auto-close).
   */
  private async retractLegCard(
    assignmentId: string,
    stage: 'READY' | 'BACK',
    opts: { skipSaved?: boolean } = {},
  ): Promise<void> {
    try {
      const db = this.driverMessagesDb();
      if (!db?.findMany || !db?.update) return;
      const rows = await db.findMany({
        where: {
          assignmentId,
          legStage: stage,
          role: { in: ['LEG_CARD', 'INPUT', 'TRANSIENT'] },
          cleanupStatus: null,
        },
        orderBy: { createdAt: 'asc' },
      });
      const selected = opts.skipSaved && Array.isArray(rows)
        ? rows.filter((row: any) => !(row.role === 'LEG_CARD' && row.state === 'SAVED'))
        : rows;
      if (!Array.isArray(selected) || selected.length === 0) return;
      for (const row of selected) {
        const chatId = String(row.chatId);
        const kind = row.kind === 'USER' ? ('USER' as const) : ('BOT' as const);
        const outcomes = await this.cleanupDriverChatMessages(
          chatId,
          [{ messageId: Number(row.messageId), kind }],
          { maxAttempts: 2, retryDelayMs: 250 },
        );
        const outcome = outcomes[0];
        if (!outcome) continue;
        const now = new Date();
        await db.update({
          where: { id: row.id },
          data: {
            state: row.role === 'LEG_CARD' ? 'UNDONE' : row.state,
            cleanupStatus: this.cleanupStatusFor(outcome),
            cleanupAttemptedAt: now,
            deletedAt: ['DELETED', 'NOT_FOUND', 'ARCHIVED'].includes(outcome.status) ? now : null,
            lastError: outcome.error ?? null,
          },
        });
        await this.archiveIfArchived(row, outcome, { assignmentId, legStage: stage });
        this.logger.log(`leg card retract ${assignmentId} ${stage} ${row.role}:${row.messageId}:${outcome.status}`);
      }
    } catch (e) {
      this.logger.warn(`leg card retract failed ${assignmentId} ${stage}: ${(e as Error).message}`);
    }
  }

  /** Driver ask/record/cancel wording from system_settings (Settings -> Driver Messages); built-in when unset.
   *  Reads both rows in one call and folds the old refusal row in with the same
   *  rule Settings uses (mergeLegacyRefusal), so the bot never speaks older words
   *  than the screen shows. */
  private lastDriverTplCheck = 0;
  private cachedDriverTpl: DriverTemplates | null = null;
  async driverTemplates(): Promise<DriverTemplates> {
    const now = Date.now();
    if (!this.cachedDriverTpl || now - this.lastDriverTplCheck > CONFIG_REFRESH_MS) {
      try {
        const rows = await this.prisma.systemSetting.findMany({ where: { key: { in: [DRIVER_TEMPLATES_KEY, ODO_REJECT_KEY] } } });
        const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        let current: Partial<DriverTemplates> | null = null;
        try { current = map[DRIVER_TEMPLATES_KEY] ? (JSON.parse(map[DRIVER_TEMPLATES_KEY]) as Partial<DriverTemplates>) : null; } catch { current = null; }
        let legacy: Partial<OdoRejectTemplates> | null = null;
        try { legacy = map[ODO_REJECT_KEY] ? (JSON.parse(map[ODO_REJECT_KEY]) as Partial<OdoRejectTemplates>) : null; } catch { legacy = null; }
        this.cachedDriverTpl = mergeLegacyRefusal(current, legacy ? {
          rejectBelowDeparture: legacy.belowDeparture,
          rejectBelowLastReturn: legacy.belowLastReturn,
          rejectGeneric: legacy.generic,
          rejectSamePhotoCar: legacy.samePhoto,
        } : null);
        this.lastDriverTplCheck = now;
      } catch { /* keep last known wording */ }
    }
    return this.cachedDriverTpl ?? DEFAULT_DRIVER_TEMPLATES;
  }

  /**
   * The Burmese wording for a refused odometer number. The English reason still
   * rides along in brackets for the audit trail / Administration, but the driver
   * gets the two numbers he must compare, and one clear instruction: check the
   * dashboard photo and send the number again — the photo itself is already
   * saved, so he does not need to send it twice.
   */
  odoRejectedText(stage: 'READY' | 'BACK', km: number, reason: string, driverTpl: Partial<DriverTemplates> = DEFAULT_DRIVER_TEMPLATES): string {
    // Refusal wording lives in Settings -> Driver Messages.
    const driver = normalizeDriverTemplates(driverTpl);
    const stageWord = stage === 'READY' ? driver.odoStageStart : driver.odoStageEnd;
    const templates = { belowDeparture: driver.rejectBelowDeparture, belowLastReturn: driver.rejectBelowLastReturn, samePhoto: driver.rejectSamePhotoCar, generic: driver.rejectGeneric };
    // Driver copy is always Burmese, even though the raw English reason stays
    // on the audit row / Admin Web UI (CAR_ODOMETER_REJECTED).
    const base = { stage: stageWord, km: km.toLocaleString(), reason: driverOdoRejectReason(reason), vehicleNo: '', last: '' };
    const m = /\((\d[\d,]*) km\) cannot be less than the departure reading \((\d[\d,]*) km\)/.exec(reason);
    const below = /below the last recorded return of (\S+) \((\d[\d,]*) km on ([^)]+)\)/.exec(reason);
    if (m) {
      const refused = Number(m[1].replace(/,/g, ''));
      const startKm = Number(m[2].replace(/,/g, ''));
      return fillTemplate(templates.belowDeparture, {
        ...base, km: refused.toLocaleString(), startKm: startKm.toLocaleString(),
        lastReturnKm: startKm.toLocaleString(), lastReturnDate: '', exampleKm: '342500',
      });
    }
    if (reason === SAME_PHOTO_REASON) {
      // Settings -> Driver Messages owns this wording (rejectSamePhotoCar).
      const samePhotoTpl = templates.samePhoto;
      return fillTemplate(samePhotoTpl, {
        ...base, startKm: '', lastReturnKm: '', lastReturnDate: '', exampleKm: '342500',
      });
    }
    if (below) {
      const lastReturnKm = Number(below[2].replace(/,/g, '')).toLocaleString();
      return fillTemplate(templates.belowLastReturn, {
        ...base, vehicleNo: below[1], last: lastReturnKm, startKm: lastReturnKm, lastReturnKm, lastReturnDate: below[3], exampleKm: '342500',
      });
    }
    return fillTemplate(templates.generic, { ...base, startKm: '', lastReturnKm: '', lastReturnDate: '', exampleKm: '342500' });
  }

  /**
   * The photo and the number are both in hand — one path for "number typed after
   * the photo" and "number sent as the photo's caption" so the two cannot drift.
   */
  private async recordOdoReading(
    chatId: string,
    pending: OdoPending,
    km: number,
    photo: { buffer: Buffer; size: number },
  ) {
    // Phase 3D: last check before the odometer write/stamp (race safety).
    const blocked = await this.checkOdoGuard(pending.assignmentId);
    if (blocked) {
      this.logger.warn(`next-trip guard blocked odometer write on ${pending.assignmentId}: ${blocked.doc}`);
      await this.settleInboundOdo(pending.assignmentId, 'VOID', pending.stage, new Date(pending.at));
      this.pendingOdo.delete(chatId);
      await this.call('sendMessage', {
        chat_id: chatId,
        text: fillTemplate((await this.driverTemplates()).nextTripBlockedToast, { doc: blocked.doc }),
      });
      return;
    }
    this.pendingOdo.delete(chatId);
    const cleanMode = await this.cleanCardsEnabledFor(pending.stage, pending.assignmentId);
    try {
      if (!this.odoRef) throw new Error('Odometer handler not ready');
      await this.odoRef.capture(
        pending.assignmentId,
        { stage: pending.stage, km, photo },
        { username: 'driver-telegram' },
      );
      // 🛣️ the gate: the tap only armed this capture — the stage moves NOW
      const gateOk = await this.finishKiloGate(pending.assignmentId, pending.stage);
      await this.settleInboundOdo(pending.assignmentId, 'CONSUMED', pending.stage, new Date(pending.at));
      // the reading landed — the kept photo and the pending row are done
      await this.clearPending(pending.assignmentId);
      await this.cleanupTrackedMessages(chatId, pending.assignmentId, pending.stage);
      if (cleanMode) {
        await this.finalizeLegCard(pending.assignmentId, pending.stage, km, photo);
        return;
      }
      if (pending.stage === 'READY' && !gateOk) {
        await this.call('sendMessage', {
          chat_id: chatId,
          text: (await this.driverTemplates()).toastOdoReadyPartial,
        });
        return;
      }
      await this.call('sendMessage', {
        chat_id: chatId,
        text:
          fillTemplate(pending.stage === 'READY' ? (await this.driverTemplates()).recordSuccessReady : (await this.driverTemplates()).recordSuccessBack, { km: km.toLocaleString() }),
      });
    } catch (e) {
      const reason = (e as Error).message || (await this.driverTemplates()).odoFailFallback;
      // The driver saw this ⚠️ in Telegram — now Administration must see it too:
      // without a trail the desk learned about a stuck capture only when the
      // driver phoned (CAR-202612-0029: 235,211 rejected against the typo'd
      // 253,195 departure, trip parked IN_PROGRESS with nobody knowing why).
      await this.auditOdoRejection(pending.assignmentId, pending.stage, km, reason);
      await this.settleInboundOdo(pending.assignmentId, 'REJECTED', pending.stage, new Date(pending.at));
      // P4: a rejection clears the pending capture (row, leg mirror, memory and
      // non-evidence file); the audit above keeps the photo as rejected evidence.
      await this.discardPendingOdo(pending.assignmentId).catch(() => this.clearPending(pending.assignmentId));
      const rejectText = this.odoRejectedText(pending.stage, km, reason, await this.driverTemplates());
      if (cleanMode) {
        await this.postLegCardBelow(chatId, pending.assignmentId, pending.stage, rejectText);
        return;
      }
      await this.call('sendMessage', {
        chat_id: chatId,
        text: rejectText,
      });
    }
  }

  /** Shared-trip stage field that belongs to the ONE physical ride. */
  private sharedStageField(action: string): 'driverNotedAt' | 'driverArrivedAt' | 'departedAt' | null {
    if (action === 'noted') return 'driverNotedAt';
    if (action === 'arrived') return 'driverArrivedAt';
    if (action === 'depart') return 'departedAt';
    return null;
  }

  /** Active assignment rows of one shared-trip group (including the given request). */
  private async sharedGroupAssignmentsFor(
    a: { id?: string; requestId?: string; carRequest?: { sharedTripId?: string | null } | null },
  ): Promise<any[]> {
    const group = a?.carRequest?.sharedTripId ?? null;
    if (!group) return [];
    const model = this.prisma?.carAssignment as any;
    if (typeof model?.findMany !== 'function') return [];
    try {
      const rows = await model.findMany({
        where: {
          request: { status: 'IN_PROGRESS', carRequest: { sharedTripId: group } },
          releasedAt: null,
          driverBackAtOfficeAt: null,
        },
        select: {
          id: true,
          requestId: true,
          assignedAt: true,
          driverNotedAt: true,
          driverArrivedAt: true,
          departedAt: true,
          estimatedReturnAt: true,
          requesterEtaCardSentAt: true,
          request: {
            select: {
              id: true,
              docNumber: true,
              status: true,
              requesterId: true,
              requester: { select: { fullName: true, telegramChatId: true } },
              carRequest: { select: { destination: true, pickupLocation: true, startDate: true, endDate: true, sharedTripId: true } },
            },
          },
          vehicle: { select: { vehicleNo: true, brandModel: true } },
        },
      });
      return Array.isArray(rows) ? rows.filter((r: any) => r && r.id) : [];
    } catch {
      return [];
    }
  }

  /** Shared-trip id of one request document (source row, no leg overlay). */
  private async sharedTripIdForRequest(requestId: string | null | undefined): Promise<string | null> {
    if (!requestId) return null;
    try {
      const cr = await (this.prisma as any).carRequest?.findUnique?.({
        where: { requestId }, select: { sharedTripId: true },
      });
      return cr?.sharedTripId ?? null;
    } catch {
      return null;
    }
  }

  /** Legacy shared partner missing Depart inherits the group's real departure time. */
  private async inheritGroupDepartForBack(assignment: any, group: string | null): Promise<boolean> {
    if (!assignment) return false;
    if (assignment.departedAt) return true;
    if (!group) return false;
    const dep = await this.sharedGroupDepartureStamp(group);
    if (!dep) return false;
    try {
      await this.prisma.carAssignment.update({ where: { id: assignment.id }, data: { departedAt: dep } });
      await syncLegForAssignment(this.prisma, assignment.id, {
        actorName: 'driver-telegram', changeType: 'BACK_DEPART_SYNC',
      }).catch(() => undefined);
      assignment.departedAt = dep;
      return true;
    } catch {
      return false;
    }
  }

  /** One Back at Office closes the whole shared ride: stamp and complete every active member. */
  private async completeSharedReturn(updated: any, actor: { userId?: string; username: string }): Promise<void> {
    const group = updated?.carRequest?.sharedTripId ?? null;
    if (!group) return;
    const members = await this.sharedGroupAssignmentsFor(updated);
    const backAt = updated?.driverBackAtOfficeAt ? new Date(updated.driverBackAtOfficeAt) : new Date();
    const groupDepart = members.some((m: any) => m.id !== updated.id && !m.departedAt)
      ? await this.sharedGroupDepartureStamp(group)
      : null;
    for (const m of members) {
      if (m.id === updated.id) continue;
      const patch: Record<string, Date> = { driverBackAtOfficeAt: backAt };
      if (!m.driverNotedAt) patch.driverNotedAt = backAt;
      if (!m.driverArrivedAt) patch.driverArrivedAt = backAt;
      if (!m.departedAt && groupDepart) patch.departedAt = groupDepart;
      try {
        const u = await this.applyAckStage(m.id, patch, 'returned');
        await this.editStageMessage(u).catch(() => undefined);
        await this.completeAfterReturn(m.requestId);
        await this.audit.log({
          ...(actor.userId ? { userId: actor.userId } : {}),
          username: actor.username,
          action: 'DRIVER_RETURNED', module: 'CARS', recordId: m.requestId,
          newValue: { sharedGroupClose: true, groupId: group, ...actor },
        }).catch(() => undefined);
      } catch {
        /* best-effort sibling close; the tapped member is already stamped */
      }
    }
  }

  /** Earliest Depart stamp recorded by any member of a shared-trip group. */
  private async sharedGroupDepartureStamp(group: string | null | undefined): Promise<Date | null> {
    if (!group) return null;
    const model = this.prisma?.carAssignment as any;
    if (typeof model?.findMany !== 'function') return null;
    try {
      const rows = await model.findMany({
        where: { request: { carRequest: { sharedTripId: group } }, departedAt: { not: null } },
        select: { departedAt: true },
      });
      const times = (Array.isArray(rows) ? rows : [])
        .map((r: any) => r?.departedAt)
        .filter((v: any) => v != null)
        .map((v: any) => new Date(v))
        .filter((d: Date) => !Number.isNaN(d.getTime()));
      return times.length ? times.reduce((min, d) => (d < min ? d : min)) : null;
    } catch {
      return null;
    }
  }

  /** Core stage machine shared by the Telegram callback and the manual admin override. */
  private async applyAckStage(assignmentId: string, patch: Record<string, Date>, action: string) {
    const stageField = this.sharedStageField(action);
    let sourcePatch: Record<string, Date> = patch;
    let sharedMembers: any[] = [];
    let sharedStamp: Date | null = null;
    if (stageField) {
      const pre = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: {
          id: true, requestId: true,
          driverNotedAt: true, driverArrivedAt: true, departedAt: true, driverBackAtOfficeAt: true,
          carRequest: { select: { sharedTripId: true } },
        },
      }).catch(() => null);
      const group = (pre as any)?.carRequest?.sharedTripId ?? null;
      if (group) {
        sharedMembers = await this.sharedGroupAssignmentsFor(pre as any);
        if (pre?.id && !sharedMembers.some((m: any) => m.id === assignmentId)) {
          sharedMembers = [{ ...(pre as any), id: assignmentId }, ...sharedMembers];
        }
        const own = (pre as any)?.[stageField] ? new Date((pre as any)[stageField]) : null;
        const stamps = sharedMembers
          .map((m: any) => m?.[stageField])
          .filter((v: any) => v != null)
          .map((v: any) => new Date(v))
          .filter((d: Date) => !Number.isNaN(d.getTime()));
        if (own && !Number.isNaN(own.getTime())) stamps.push(own);
        const earliest = stamps.length ? stamps.reduce((min, d) => (d < min ? d : min)) : null;
        sharedStamp = own && !Number.isNaN(own.getTime()) ? own : (earliest ?? patch[stageField] ?? null);
        sourcePatch = { ...patch, ...(sharedStamp ? { [stageField]: sharedStamp } : {}) };
      }
    }
    const updated = (await this.prisma.carAssignment.update({
      where: { id: assignmentId },
      data: sourcePatch,
      include: {
        driver: true,
        vehicle: true,
        carRequest: { select: { destination: true, pickupLocation: true, startDate: true, endDate: true, timeSlot: true, purpose: true, passengers: true, specialRequest: true, sharedTripId: true } },
        request: {
          select: {
            id: true,
            docNumber: true,
            requesterId: true,
            requester: { select: { fullName: true, telegramChatId: true, employee: { select: { phone: true } } } },
          },
        },
      },
    })) as PrismaCarAssignment;
    await syncLegForAssignment(this.prisma, assignmentId, {
      actorName: 'driver-telegram', changeType: 'ACK_' + String(action || 'STAGE').toUpperCase(),
    }).catch(() => undefined);
    // One car, one driver, one physical stage: stamp the same stage on every
    // active shared member that is still missing it, and sync their legs too.
    const newlyStampedSiblings: string[] = [];
    const extraRequestIds: string[] = [];
    if (stageField && sharedMembers.length > 1 && sharedStamp) {
      for (const m of sharedMembers) {
        if (!m?.id || m.id === assignmentId || m.driverBackAtOfficeAt) continue;
        if ((m as any)[stageField] != null) continue;
        try {
          await this.prisma.carAssignment.update({ where: { id: m.id }, data: { [stageField]: sharedStamp } });
          newlyStampedSiblings.push(String(m.id));
          if (m.requestId) extraRequestIds.push(String(m.requestId));
          await syncLegForAssignment(this.prisma, m.id, {
            actorName: 'driver-telegram', changeType: 'ACK_' + String(action || 'STAGE').toUpperCase(),
          }).catch(() => undefined);
        } catch {
          /* best-effort fan-out; the tapped row is already stamped */
        }
      }
    }
    if (action !== 'depart') {
      await this.notifyStage(updated, action as 'noted' | 'arrived' | 'returned', newlyStampedSiblings, sharedMembers);
      // R7 — a stamped stage resolves its driver reminders: remove the transient
      // reminder bubbles from the driver chat (best-effort; never blocks a stage).
      await this.cleanupDriverReminders(
        assignmentId,
        action === 'noted' ? 'NOTED' : action === 'arrived' ? 'READY' : 'BACK',
      );
    }
    if (stageField && (updated.carRequest as any)?.sharedTripId) {
      await this.repaintDriverCards(updated.id).catch(() => undefined);
    }
    // live push — open Car Panels / dashboards refetch immediately (best-effort).
    // A stage moves the DOCUMENT too (Ready starts the trip, Back at Office can
    // close it), so the header badge and the lists hear the same signal.
    try {
      const requestIds = new Set<string>([updated.request.id, ...extraRequestIds]);
      for (const rid of requestIds) {
        this.events.publish('assignment.updated', { requestId: rid });
        this.events.publish('request.updated', { requestId: rid });
      }
      this.events.publish('driver.updated', { driverId: updated.driver?.id });
    } catch {
      /* SSE push is best-effort */
    }
    return updated;
  }

  /**
   * Administration manual override — mark an ack stage from AMS itself
   * (e.g. the driver confirmed by phone and Telegram is down). Same routing
   * and vehicle-freeing effects as the driver's Telegram buttons.
   */
  async manualAck(
    assignmentId: string,
    action: 'noted' | 'arrived' | 'depart' | 'returned',
    actor: { userId: string; username: string },
    opts: { override?: boolean } = {},
  ) {
    const assignment = await this.prisma.carAssignment.findUnique({ where: { id: assignmentId } });
    if (!assignment) return null;
    const now = new Date();
    const patch: Record<string, Date> = {};
    if (action === 'noted' && !assignment.driverNotedAt) patch.driverNotedAt = now;
    else if (action === 'arrived' && !assignment.driverArrivedAt) {
      if (!assignment.driverNotedAt) {
        throw new BadRequestException('The driver has not tapped Noted yet — record Noted first');
      }
      patch.driverArrivedAt = now;
    } else if (action === 'depart' && !(assignment as any).departedAt) {
      if (assignment.driverBackAtOfficeAt) {
        throw new BadRequestException('The trip is already back at office — Depart cannot be recorded');
      }
      if (!assignment.driverArrivedAt) {
        throw new BadRequestException('The driver has not reached Ready yet — record Ready first');
      }
      patch.departedAt = now;
    } else if (action === 'returned' && !assignment.driverBackAtOfficeAt) {
      patch.driverBackAtOfficeAt = now;
      if (!assignment.driverNotedAt) patch.driverNotedAt = now;
      if (!assignment.driverArrivedAt) patch.driverArrivedAt = now;
    } else return null; // already done
    // same order as the Telegram callback: stamp first, then complete
    const updated = await this.applyAckStage(assignmentId, patch, action);
    // Phase 3A: Depart is its own tap — same effects as the driver's Depart
    // button: tell the requester (ETA card once) and repaint the driver card.
    if (action === 'depart') {
      await this.sendRequesterEtaCard(assignmentId).catch(() => undefined);
      await this.editStageMessage(updated).catch(() => undefined);
    }
    if (action === 'returned') {
      await this.freeVehicle(assignmentId);
      await this.completeAfterReturn(assignment.requestId);
      await this.completeSharedReturn(updated, { userId: actor.userId, username: actor.username });
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action:
        action === 'noted'
          ? 'DRIVER_NOTED'
          : action === 'depart'
            ? 'DRIVER_DEPARTED'
            : opts.override
              ? action === 'arrived' ? 'DRIVER_ARRIVED_OVERRIDE' : 'DRIVER_RETURNED_OVERRIDE'
              : action === 'arrived' ? 'DRIVER_ARRIVED' : 'DRIVER_RETURNED',
      module: 'CARS',
      recordId: updated.request.id,
      newValue: {
        manual: true, via: actor.username, ...(opts.override ? { kiloOverride: true } : {}), ...patch,
        ...(action === 'noted' && (updated as any).driverNotedAt ? { driverNotedAt: (updated as any).driverNotedAt } : {}),
        ...(action === 'arrived' && (updated as any).driverArrivedAt ? { driverArrivedAt: (updated as any).driverArrivedAt } : {}),
        ...(action === 'depart' && (updated as any).departedAt ? { departedAt: (updated as any).departedAt } : {}),
      },
    });
    return updated;
  }

  /**
   * Undo an accidental Administration "Override Back" (CAR-202612-0082).
   *
   * Only while the request is still open (IN_PROGRESS), the booking has not been
   * released, no return odometer exists and the trip is not closed. The stamp and
   * any Noted/Ready fields the override back-filled are cleared, the vehicle and
   * driver go back to IN_USE / ON_TRIP, and the request keeps IN_PROGRESS. Every
   * undo writes CAR_BACK_AT_OFFICE_UNDONE with the old stamps and restored state.
   */
  async undoBackAtOffice(requestId: string, actor: { userId: string; username: string }, reasonInput?: string) {
    // AD-3 / Q10: every undo needs a mandatory reason (driver Back or override).
    const reason = typeof reasonInput === 'string' ? reasonInput.trim().slice(0, 500) : '';
    if (!reason) throw new BadRequestException('A reason is required to undo Back at Office');
    if (await requestHasOpenReturnLeg(this.prisma, requestId)) {
      throw new ConflictException('Old vehicle is still returning to office — close its Back at Office first');
    }
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: {
        status: true,
        docNumber: true,
        carRequest: {
          select: {
            assignment: {
              select: {
                id: true,
                requestId: true,
                vehicleId: true,
                driverId: true,
                releasedAt: true,
                driverNotedAt: true,
                driverArrivedAt: true,
                driverBackAtOfficeAt: true,
                startOdoKm: true,
                startOdoAt: true,
                endOdoKm: true,
                endOdoAt: true,
                trip: { select: { status: true, endMileage: true } },
              },
            },
          },
        },
      },
    });
    if (!doc?.carRequest?.assignment) throw new NotFoundException('No assignment for this request');
    if (doc.status !== 'IN_PROGRESS') {
      throw new BadRequestException(`Cannot undo Back at Office from status ${doc.status}`);
    }
    const a = doc.carRequest.assignment;
    if (a.releasedAt) throw new ConflictException('This assignment was already released — Back at Office cannot be undone');
    if (!a.driverBackAtOfficeAt) throw new ConflictException('Back at Office is not recorded on this assignment');
    if (a.endOdoKm != null || a.endOdoAt != null) {
      throw new ConflictException('A return odometer is already recorded — Back at Office cannot be undone');
    }
    if (a.trip?.status === 'COMPLETED' || a.trip?.endMileage != null) {
      throw new ConflictException('The trip is already closed — Back at Office cannot be undone');
    }
    const lastReturn = await this.prisma.auditLog.findFirst({
      where: { recordId: requestId, action: { in: ['DRIVER_RETURNED', 'DRIVER_RETURNED_OVERRIDE'] } },
      orderBy: { createdAt: 'desc' },
      select: { action: true, username: true, createdAt: true, newValue: true },
    });
    if (!lastReturn || !['DRIVER_RETURNED', 'DRIVER_RETURNED_OVERRIDE'].includes(lastReturn.action)) {
      throw new BadRequestException('No driver Back at Office record found to undo');
    }
    const overridePatch = (lastReturn.newValue ?? {}) as Record<string, unknown>;
    const sameTime = (v: unknown, at: Date | null) => {
      if (!v || !at) return false;
      const d = v instanceof Date ? v : new Date(String(v));
      return !Number.isNaN(d.getTime()) && d.getTime() === at.getTime();
    };
    const clears: Record<string, null> = { driverBackAtOfficeAt: null };
    if (overridePatch.driverArrivedAt && sameTime(overridePatch.driverArrivedAt, a.driverArrivedAt)) {
      clears.driverArrivedAt = null;
    }
    if (overridePatch.driverNotedAt && sameTime(overridePatch.driverNotedAt, a.driverNotedAt)) {
      clears.driverNotedAt = null;
    }
    await this.prisma.$transaction(async (tx: any) => {
      const others = await tx.carAssignment.findMany({
        where: {
          id: { not: a.id },
          releasedAt: null,
          driverBackAtOfficeAt: null,
          OR: [
            ...(a.vehicleId ? [{ vehicleId: a.vehicleId }] : []),
            ...(a.driverId ? [{ driverId: a.driverId }] : []),
          ],
        },
        select: { id: true },
      });
      if (others.length > 0) {
        throw new ConflictException('Vehicle or driver is now assigned to another live trip — Back at Office cannot be undone');
      }
      await tx.carAssignment.update({ where: { id: a.id }, data: clears });
      await syncLegForAssignment(tx, a.id, {
        actorId: actor.userId, actorName: actor.username, changeType: 'UNDO_BACK',
      });
      if (a.vehicleId) await tx.vehicle.update({ where: { id: a.vehicleId }, data: { status: 'IN_USE' } });
      if (a.driverId) await tx.driver.update({ where: { id: a.driverId }, data: { status: 'ON_TRIP' } });
    });
    const clearedStages = Object.keys(clears);
    const note = reason;
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'CAR_BACK_AT_OFFICE_UNDONE',
      module: 'CARS',
      recordId: requestId,
      oldValue: {
        driverBackAtOfficeAt: a.driverBackAtOfficeAt,
        ...('driverArrivedAt' in clears ? { driverArrivedAt: a.driverArrivedAt } : {}),
        ...('driverNotedAt' in clears ? { driverNotedAt: a.driverNotedAt } : {}),
        overrideBy: lastReturn.username ?? null,
        overrideAt: lastReturn.createdAt ?? null,
        returnedAction: lastReturn.action,
      },
      newValue: {
        action: 'returned',
        returnedAction: lastReturn.action,
        clearedStages,
        vehicleId: a.vehicleId ?? null,
        driverId: a.driverId ?? null,
        vehicleStatus: a.vehicleId ? 'IN_USE' : null,
        driverStatus: a.driverId ? 'ON_TRIP' : null,
        requestStatus: doc.status,
        reason: note,
        comment: note,
      },
    });
    // §16.5 — remove the End Odometer card / tracked inputs so a stale End card
    // never remains; the next Back tap rebuilds the flow on a fresh card.
    await this.retractLegCard(a.id, 'BACK');
    try {
      this.events?.publish('assignment.updated', { requestId });
      this.events?.publish('request.updated', { requestId });
      this.events?.publish('driver.updated', { driverId: a.driverId ?? undefined });
    } catch {
      /* SSE push is best-effort */
    }
    return {
      success: true,
      requestId,
      assignmentId: a.id,
      clearedStages,
      status: doc.status,
      vehicleStatus: a.vehicleId ? 'IN_USE' : null,
      driverStatus: a.driverId ? 'ON_TRIP' : null,
    };
  }

  /**
   * Clear a pending capture after a confirmed DB clear (or clear it directly).
   * Unlike the best-effort clearPending(), a direct call awaits the DB update and
   * throws on failure; memory and the pending photo file are only touched after
   * the DB update succeeds.
   */
  /** Clear every dangling car pending capture for a driver after a ferry starts. */
  async discardDanglingCarPendingForDriver(driverId: string): Promise<void> {
    const model: any = (this.prisma as any)?.carAssignment;
    if (typeof model?.findMany !== 'function') return;
    const rows = await model
      .findMany({ where: { driverId, pendingOdoStage: { not: null } }, select: { id: true } })
      .catch(() => []);
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row?.id) continue;
      await this.discardPendingOdo(row.id).catch(() => this.clearPending(row.id));
    }
  }

  async discardPendingOdo(
    assignmentId: string,
    opts?: { dbAlreadyCleared?: boolean; photoName?: string | null },
  ): Promise<void> {
    await this.settleInboundOdo(assignmentId, 'VOID');
    let photoName = opts?.photoName ?? null;
    if (!opts?.dbAlreadyCleared) {
      const row = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { pendingOdoPhoto: true },
      });
      if (!row) throw new Error('Assignment not found');
      photoName = row.pendingOdoPhoto ?? null;
      await this.prisma.carAssignment.update({
        where: { id: assignmentId },
        data: {
          pendingOdoStage: null,
          pendingOdoPhoto: null,
          pendingOdoFileId: null,
          pendingOdoKm: null,
          pendingOdoAt: null,
        },
      });
      await syncLegForAssignment(this.prisma, assignmentId, {}).catch(() => undefined);
    }
    for (const [chatId, p] of this.pendingOdo) {
      if (p.assignmentId === assignmentId) this.pendingOdo.delete(chatId);
    }
    if (photoName && !(await isCarRejectedPhotoEvidence(this.prisma, photoName))) {
      try {
        fs.unlinkSync(path.join(this.pendingOdoDir(), photoName));
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * Drop an armed odometer capture for this assignment — a re-assign or release
   * makes the driver's half-finished photo/number belong to a car that is no
   * longer theirs, and writing it to the new row would corrupt its history.
   */
  forgetOdometer(assignmentId: string) {
    // a re-assign/release makes a half-finished capture belong to nobody
    void this.clearPending(assignmentId);
  }

  /**
   * Auto-complete the request once the driver signalled "Back at Office".
   *
   * Public because the RETURN ODOMETER can arrive after the stamp and must be
   * able to run this too: a trip whose reading came late left the document
   * IN_PROGRESS with a COMPLETED trip (CAR-202612-0021, CAR-202612-0029).
   * Previously only the vehicle/driver were freed while the document stayed
   * IN_PROGRESS until Administration manually completed (or cancelled) it —
   * list views showed a physically finished trip as still running.
   * Guard: a trip the driver STARTED keeps its mileage close-out with the
   * Administration trip form (completeTrip); anything not live is untouched.
   * Best-effort — the driver's ack must never fail because of this.
   */
  /** "Back at Office": free the vehicle + driver immediately (also on re-assign paths). */
  private async freeVehicle(assignmentId: string) {
    await freeVehicleAndDriver(this.prisma, assignmentId);
  }

  async completeAfterReturn(requestId: string | undefined) {
    if (!requestId) return;
    try {
      const done = await this.prisma.$transaction(async (tx: {
        requestDocument: { findUnique: (a: unknown) => Promise<{ status: string; docNumber: string; requesterId: string; carRequest?: { endDate?: Date | null } | null; carAssignment?: { id?: string; releasedAt?: Date | null; driverBackAtOfficeAt?: Date | null; vehicleId?: string | null; driverId?: string | null; trip?: { status: string; endMileage?: number | null } | null } | null } | null>; update: (a: unknown) => Promise<unknown> };
        carRequest: { update: (a: unknown) => Promise<unknown> };
        carAssignment: { update: (a: unknown) => Promise<unknown> };
      }) => {
        const r = await tx.requestDocument.findUnique({
          where: { id: requestId },
          select: {
            status: true, docNumber: true, requesterId: true,
            carRequest: { select: { endDate: true } },
            carAssignment: {
              select: { id: true, releasedAt: true, driverBackAtOfficeAt: true, vehicleId: true, driverId: true, trip: { select: { status: true, endMileage: true } } },
            },
          },
        });
        if (!r) return null;
        // The janitor releases a booking at its window end and re-queues the
        // request as APPROVED. A driver still on the road reaches Telegram a
        // minute later: the taps land on that released assignment, the trip did
        // happen, and gating completion on IN_PROGRESS alone left the request
        // APPROVED with every ack stamped (CAR-202611-0005 on 2026-11-02 —
        // vehicle 10:30 release, "back at office" 10:40). Accept the driver's
        // own return as proof, whatever the row status became meanwhile.
        // ...but only once that window really is over. An ADMIN release hands an
        // upcoming booking back to the assign queue: a tap from the driver's old
        // card (the car is already gone) closed a ride that has not happened yet
        // and left the request COMPLETED, so it could never be re-assigned.
        const windowEnded = !r.carRequest?.endDate || r.carRequest.endDate.getTime() <= Date.now();
        const releasedButReturned =
          r.status === 'APPROVED' && r.carAssignment?.driverBackAtOfficeAt != null && windowEnded;
        if (r.status !== 'IN_PROGRESS' && !releasedButReturned) return null;
        // Option (b): a STARTED trip with no return reading is genuinely open
        // (Ready captured, Back not yet) — leave it for the admin. A trip the
        // BACK gate already closed (COMPLETED, endMileage set) lets the request
        // auto-complete, which is why the BACK close must land before this runs.
        if (r.carAssignment?.trip?.status === 'STARTED' && r.carAssignment.trip.endMileage == null) return null;
        // Plan §23: the old leg of a swap is still returning — leave IN_PROGRESS
        if (await requestHasOpenReturnLeg(tx as any, requestId)) return null;
        await tx.carRequest.update({
          where: { requestId },
          data: {
            status: 'COMPLETED',
            // re-link the car and driver the janitor unlinked, so the closed
            // request keeps its cost/usage history
            ...(r.carAssignment?.vehicleId ? { vehicleId: r.carAssignment.vehicleId } : {}),
            ...(r.carAssignment?.driverId ? { driverId: r.carAssignment.driverId } : {}),
          },
        });
        await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'COMPLETED' } });
        // Release the row the way completeTrip() does. A COMPLETED request whose
        // assignment still has releasedAt=null counts as LIVE to the handover and
        // on-road readers: the finished trip came back in those lists (12 prod
        // rows before this line existed). Keep an earlier release time if the
        // janitor already stamped one.
        if (r.carAssignment?.id && !r.carAssignment.releasedAt) {
          await tx.carAssignment.update({
            where: { id: r.carAssignment.id },
            data: { releasedAt: new Date(), estimatedReturnAt: null },
          });
          await syncLegForAssignment(tx, r.carAssignment.id, { changeType: 'AUTO_COMPLETE' });
        }
        return r;
      });
      if (!done) return;
      // the DOCUMENT moved to COMPLETED here, not just the assignment — after the
      // stage push above already went out, so this closing status needs its own
      // signal or the badge stayed on IN_PROGRESS (still offering Change
      // assignment / Start trip) until a manual reload.
      this.events?.publish('request.updated', { requestId });
      await this.audit.log({
        action: 'REQUEST_AUTO_COMPLETED',
        module: 'CARS',
        recordId: requestId,
        newValue: {
          reason:
            done.status === 'IN_PROGRESS'
              ? 'Back at Office'
              : 'Back at Office — booking had already been released at window end',
          auto: true,
        },
      });
      await this.prisma.notification.create({
        data: {
          userId: done.requesterId,
          type: 'TRIP_COMPLETED',
          title: fillTemplate((await this.driverTemplates()).tripCompletedTitle, { doc: done.docNumber }),
          body: fillTemplate((await this.driverTemplates()).tripCompletedBody, {}),
          link: `/requests/${requestId}`,
          requestId,
        },
      });
      await this.mirrorToUser(done.requesterId, fillTemplate((await this.driverTemplates()).tripCompletedTitle, { doc: done.docNumber }), fillTemplate((await this.driverTemplates()).tripCompletedBody, {}), `/requests/${requestId}`, 'TRIP_COMPLETED').catch(() => undefined);
    } catch {
      /* best-effort — freeing the vehicle must never fail the driver's ack */
    }
  }

  private async answerCallback(
    a: PrismaCarAssignment,
    callbackId: string,
    action: string,
  ) {
    const tpl = (await this.driverTemplates());
    const label = action === 'noted' ? tpl.ackNoted : action === 'arrived' ? tpl.ackReady : tpl.ackBack;
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: label });
  }

  /**
   * The requester's one-tap ⏰ 15/30 card. Sent from notifyStage('arrived') only
   * after the Ready stage is stamped — i.e. after the start odometer (photo +
   * number) is accepted, or an Administration override. requesterReadyAt keeps
   * it to one card per assignment cycle (cleared on re-assign).
   */
  private async sendRequesterReadyCard(
    assignmentId: string,
    _assignedAt: Date | string,
    chatId: string,
    doc: string,
    body: string,
  ): Promise<boolean> {
    // Guard first (DB truth): a stamp means this cycle already sent the card.
    // (Persisted on the row, so a restart cannot forget it — re-assign clears it.)
    const row = await this.prisma.carAssignment
      .findUnique({ where: { id: assignmentId }, select: { requesterReadyAt: true } })
      .catch(() => null);
    if (row?.requesterReadyAt) return false;
    const tpl = await this.driverTemplates();
    const ok = await this.call('sendMessage', {
      chat_id: chatId,
      text: [
        fillTemplate(tpl.carReadyTitle, { doc: escapeHtml(doc) }),
        escapeHtml(body),
        '',
        fillTemplate(tpl.carReadyPrompt, {}),
      ].join('\n'),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [[
          { text: tpl.rlate15Button, callback_data: `rlate:15:${assignmentId}` },
          { text: tpl.rlate30Button, callback_data: `rlate:30:${assignmentId}` },
        ]],
      },
    })
      .then(() => true)
      .catch(() => false);
    if (ok) {
      try {
        await this.prisma.carAssignment.update({
          where: { id: assignmentId },
          data: { requesterReadyAt: new Date() },
        });
        await syncLegForAssignment(this.prisma, assignmentId, {}).catch(() => undefined);
      } catch {
        /* stamp write failed — card already sent; a retry may duplicate once */
      }
    }
    return ok;
  }

  /**
   * ⏰ The requester's RETURN-ETA card, sent when the trip actually starts (the
   * car is on the road). Three quick extensions and a typed time; both land in
   * applyRequesterEta(), which enforces owner + STARTED + extend-only. Silent
   * no-op when the requester has no bound chat or the trip is already closed.
   * One card per assignment — persisted on the row (`requesterEtaCardSentAt`)
   * so a restart after the first send does not resend it on the next Ready tap.
   */
  async sendRequesterEtaCard(assignmentId: string): Promise<boolean> {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        estimatedReturnAt: true,
        requesterEtaCardSentAt: true,
        carRequest: { select: { sharedTripId: true } },
        request: {
          select: {
            docNumber: true,
            requester: { select: { telegramChatId: true } },
            carRequest: { select: { destination: true, endDate: true } },
          },
        },
      },
    });
    if (!a || a.releasedAt || a.driverBackAtOfficeAt) return false;
    // One shared ride, one physical depart: every active member's requester gets
    // their own ETA card (own doc / destination / callback assignment id), once.
    const targets: any[] = [a];
    const group = (a as any).carRequest?.sharedTripId ?? null;
    if (group) {
      const rows = await this.sharedGroupAssignmentsFor({ id: a.id, carRequest: { sharedTripId: group } });
      const seen = new Set<string>([assignmentId]);
      for (const r of rows) {
        if (!r?.id || seen.has(String(r.id))) continue;
        seen.add(String(r.id));
        targets.push(r);
      }
    }
    const tpl = await this.driverTemplates();
    let sentAny = false;
    for (const t of targets) {
      const tId = String(t.id ?? assignmentId);
      if (t.releasedAt || t.driverBackAtOfficeAt || t.requesterEtaCardSentAt) continue;
      const chatId = t.request?.requester?.telegramChatId;
      if (!chatId || !t.request?.docNumber) continue;
      const plannedEnd = t.request?.carRequest?.endDate ? new Date(t.request.carRequest.endDate) : null;
      const eta = t.estimatedReturnAt ? new Date(t.estimatedReturnAt) : plannedEnd;
      const sent = await this.call<{ message_id?: number }>('sendMessage', {
        chat_id: chatId,
        text: this.requesterCardText(tpl, t.request.docNumber, t.request.carRequest?.destination, eta, null, null),
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: this.requesterCardKeyboard(tpl, tId) },
      }).catch(() => null);
      if (!sent) continue;
      sentAny = true;
      try {
        await this.prisma.carAssignment.update({
          where: { id: tId },
          data: {
            requesterEtaCardSentAt: new Date(),
            ...(sent.message_id ? { requesterCardMessageId: sent.message_id } : {}),
          },
        });
        await syncLegForAssignment(this.prisma, tId, {}).catch(() => undefined);
      } catch {
        /* card sent; stamp may retry on next call */
      }
    }
    return sentAny;
  }

  private requesterCardText(
    tpl: DriverTemplates,
    doc: string,
    destination: string | null | undefined,
    eta: Date | null,
    vehicleNo: string | null,
    driverName: string | null,
  ): string {
    return [
      fillTemplate(tpl.retaCardTitle, { doc: escapeHtml(doc) }),
      destination ? `📍 ${escapeHtml(destination)}` : '',
      vehicleNo ? `🚗 ${escapeHtml(vehicleNo)}` : '',
      driverName ? `👤 ${escapeHtml(driverName)}` : '',
      eta ? fillTemplate(tpl.retaCardEtaLine, { eta: fmtTime(eta) }) : '',
      '',
      fillTemplate(tpl.retaCardPrompt, {}),
    ].filter(Boolean).join('\n');
  }

  private requesterCardKeyboard(tpl: DriverTemplates, assignmentId: string, includeTwoHour = true): any[] {
    return [
      [
        { text: tpl.retaMinutes30, callback_data: `reta:30:${assignmentId}` },
        { text: tpl.retaMinutes60, callback_data: `reta:60:${assignmentId}` },
        ...(includeTwoHour ? [{ text: tpl.retaMinutes120, callback_data: `reta:120:${assignmentId}` }] : []),
      ],
      [{ text: tpl.etaCustomButton, callback_data: `retacustom:${assignmentId}` }],
    ];
  }

  /** Phase 6 (Q11): T-30 requester-only card (+30 / +1h / pick time). */
  async sendRequesterT30Card(assignmentId: string): Promise<boolean> {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        estimatedReturnAt: true,
        request: {
          select: {
            docNumber: true,
            requester: { select: { telegramChatId: true } },
            carRequest: { select: { destination: true, endDate: true } },
          },
        },
      },
    });
    const chatId = a?.request?.requester?.telegramChatId;
    if (!a || !chatId || a.releasedAt || a.driverBackAtOfficeAt) return false;
    const plannedEnd = a.request.carRequest ? new Date(a.request.carRequest.endDate) : null;
    const eta = a.estimatedReturnAt ? new Date(a.estimatedReturnAt) : plannedEnd;
    const tpl = await this.driverTemplates();
    const sent = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text: [
        fillTemplate(tpl.requestT30Title, { doc: escapeHtml(a.request.docNumber) }),
        a.request.carRequest?.destination ? `📍 ${escapeHtml(a.request.carRequest.destination)}` : '',
        eta ? fillTemplate(tpl.requestT30Body, { eta: fmtTime(eta) }) : '',
      ].filter(Boolean).join('\n'),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: this.requesterCardKeyboard(tpl, a.id, false) },
    }).catch(() => null);
    if (!sent) return false;
    if (sent.message_id) await this.rememberRequesterCard(assignmentId, sent.message_id);
    return true;
  }

  /** Phase 6 (Q11): requester overdue card — doc, current ETA, extend buttons. */
  async sendRequesterOverdueCard(assignmentId: string, etaInput?: Date | string | null): Promise<boolean> {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        estimatedReturnAt: true,
        requesterDelayUntil: true,
        request: {
          select: {
            docNumber: true,
            requester: { select: { telegramChatId: true } },
            carRequest: { select: { destination: true, endDate: true } },
          },
        },
      },
    });
    const chatId = a?.request?.requester?.telegramChatId;
    if (!a || !chatId || a.releasedAt || a.driverBackAtOfficeAt) return false;
    const plannedEnd = a.request.carRequest ? new Date(a.request.carRequest.endDate) : null;
    const eta = etaInput
      ? new Date(etaInput)
      : a.estimatedReturnAt ? new Date(a.estimatedReturnAt)
        : a.requesterDelayUntil ? new Date(a.requesterDelayUntil)
          : plannedEnd;
    const mins = eta ? Math.max(0, Math.round((Date.now() - eta.getTime()) / 60_000)) : 0;
    const tpl = await this.driverTemplates();
    const sent = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text: [
        fillTemplate(tpl.requesterOverdueTitle, { doc: escapeHtml(a.request.docNumber) }),
        a.request.carRequest?.destination ? `📍 ${escapeHtml(a.request.carRequest.destination)}` : '',
        eta ? fillTemplate(tpl.requesterOverdueBody, { eta: fmtTime(eta), mins }) : '',
      ].filter(Boolean).join('\n'),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: this.requesterCardKeyboard(tpl, a.id) },
    }).catch(() => null);
    if (!sent) return false;
    if (sent.message_id) await this.rememberRequesterCard(assignmentId, sent.message_id);
    return true;
  }

  private async rememberRequesterCard(assignmentId: string, messageId: number): Promise<void> {
    await this.prisma.carAssignment.update({
      where: { id: assignmentId },
      data: { requesterCardMessageId: messageId },
    }).catch(() => undefined);
  }

  /**
   * Phase 6: after Change vehicle/driver the ETA/wait is preserved. Send a fresh
   * requester card when the ETA changed; when it did not change, refresh any
   * tracked card in place instead of sending another message.
   */
  async refreshRequesterAfterChange(assignmentId: string, previousEta?: Date | string | null): Promise<boolean> {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        estimatedReturnAt: true,
        requesterCardMessageId: true,
        vehicle: { select: { vehicleNo: true } },
        driver: { select: { name: true } },
        request: {
          select: {
            docNumber: true,
            requester: { select: { telegramChatId: true } },
            carRequest: { select: { destination: true, endDate: true } },
          },
        },
      },
    });
    const chatId = a?.request?.requester?.telegramChatId;
    if (!a || !chatId || a.releasedAt || a.driverBackAtOfficeAt) return false;
    const plannedEnd = a.request.carRequest ? new Date(a.request.carRequest.endDate) : null;
    const eta = a.estimatedReturnAt ? new Date(a.estimatedReturnAt) : plannedEnd;
    const prev = previousEta ? new Date(previousEta) : null;
    const sameEta = (prev?.getTime() ?? null) === (a.estimatedReturnAt ? new Date(a.estimatedReturnAt).getTime() : null);
    const tpl = await this.driverTemplates();
    const text = this.requesterCardText(tpl, a.request.docNumber, a.request.carRequest?.destination, eta, a.vehicle?.vehicleNo ?? null, a.driver?.name ?? null);
    const tracked = a.requesterCardMessageId ? { chatId, messageId: a.requesterCardMessageId } : null;
    if (sameEta) {
      if (!tracked) return false;
      const ok = await this.call('editMessageText', {
        chat_id: tracked.chatId,
        message_id: tracked.messageId,
        text,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: this.requesterCardKeyboard(tpl, a.id) },
      }).catch(() => null);
      return !!ok;
    }
    const sent = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: this.requesterCardKeyboard(tpl, a.id) },
    }).catch(() => null);
    if (!sent) return false;
    if (sent.message_id) await this.rememberRequesterCard(assignmentId, sent.message_id);
    return true;
  }

  private async notifyStage(
    a: PrismaCarAssignment,
    action: 'noted' | 'arrived' | 'returned',
    notifiedSiblings?: string[],
    groupMembers?: any[],
  ) {
    const tpl = await this.driverTemplates();
    const doc = a.request.docNumber;
    const driverName = a.driver?.name ?? 'Driver';
    // RBAC-native: the broadcast goes to whoever can assign cars/trips
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
    const link = `/requests/${a.request.id}`;
    // The admin who MADE this assignment watches the driver's progress live in
    // their own chat (they dispatched it — Noted/Ready/Back reach the dispatcher
    // too) — deduped against the broadcast so a chat never gets
    // the same stage message twice.
    let assignerChatId: string | null = null;
    try {
      const assigner = await this.prisma.user.findUnique({ where: { id: a.assignedById }, select: { telegramChatId: true } });
      assignerChatId = assigner?.telegramChatId ?? null;
    } catch {
      assignerChatId = null;
    }
    const recipients = assignerChatId && !adminIds.includes(a.assignedById) ? [...adminIds, a.assignedById] : adminIds;
    if (action === 'noted') {
      const userIds = recipients;
      await this.prisma.notification.createMany({
        data: userIds.map((userId) => ({
          userId,
          type: 'CAR_DRIVER_NOTED' as const,
          title: fillTemplate(tpl.driverNotedAdminTitle, { driverName, doc }),
          body: fillTemplate(tpl.driverNotedAdminBody, {}),
          link,
          requestId: a.request.id,
        })),
      });
      for (const userId of userIds) {
        await this.mirrorToUser(userId, fillTemplate(tpl.driverNotedAdminTitle, { driverName, doc }), fillTemplate(tpl.driverNotedAdminBody, {}), link, 'CAR_DRIVER_NOTED').catch(() => undefined);
      }
      // the requester also learns their trip is acknowledged — with WHO is coming
      const notedBody = fillTemplate(tpl.driverNotedRequesterBody, { driverName, vehicleModel: a.vehicle?.brandModel ?? tpl.fallbackVehicleWord, vehicleNo: a.vehicle?.vehicleNo ?? '-', pickup: a.carRequest?.pickupLocation || '-', destination: a.carRequest?.destination ?? '' });
      await this.prisma.notification.create({
        data: {
          userId: a.request.requesterId,
          type: 'CAR_DRIVER_NOTED' as const,
          title: fillTemplate(tpl.driverNotedRequesterTitle, { doc }),
          body: notedBody,
          link,
          requestId: a.request.id,
        },
      });
      await this.mirrorToUser(a.request.requesterId, fillTemplate(tpl.driverNotedRequesterTitle, { doc }), notedBody, link, 'CAR_DRIVER_NOTED').catch(() => undefined);
    } else if (action === 'arrived') {
      // requester gets the rich "your car is ready" message…
      const requesterBody = fillTemplate(tpl.carReadyRequesterBody, { driverName, vehicleModel: a.vehicle?.brandModel ?? tpl.fallbackVehicleWord, vehicleNo: a.vehicle?.vehicleNo ?? '-', pickup: a.carRequest?.pickupLocation || '-', destination: a.carRequest?.destination ?? '' });
      await this.prisma.notification.create({
        data: {
          userId: a.request.requesterId,
          type: 'CAR_DRIVER_ARRIVED' as const,
          title: fillTemplate(tpl.carReadyRequesterTitle, { doc }),
          body: requesterBody,
          link,
          requestId: a.request.id,
        },
      });
      // …with a one-tap way to say they are 15/30 minutes late: the requester
      // stands at the pickup point and the driver is already waiting, so the
      // message they get IS the place to report it (no phone call needed)
      const requesterChat = a.request.requester.telegramChatId;
      if (requesterChat) {
        // sent once the Ready stage is stamped (start odometer accepted, or override)
        await this.sendRequesterReadyCard(a.id, a.assignedAt, requesterChat, doc, requesterBody);
      } else {
        await this.mirrorToUser(a.request.requesterId, fillTemplate(tpl.carReadyRequesterTitle, { doc }), requesterBody, link, 'CAR_DRIVER_ARRIVED').catch(() => undefined);
      }
      // …and Administration sees the driver's Ready report too (fleet oversight)
      const userIds = recipients;
      await this.prisma.notification.createMany({
        data: userIds.map((userId) => ({
          userId,
          type: 'CAR_DRIVER_ARRIVED' as const,
          title: fillTemplate(tpl.carReadyAdminTitle, { driverName, doc }),
          body: fillTemplate(tpl.carReadyAdminBody, {}),
          link,
          requestId: a.request.id,
        })),
      });
      for (const userId of userIds) {
        await this.mirrorToUser(userId, fillTemplate(tpl.carReadyAdminTitle, { driverName, doc }), fillTemplate(tpl.carReadyAdminBody, {}), link, 'CAR_DRIVER_ARRIVED').catch(() => undefined);
      }
    } else {
      const userIds = recipients;
      await this.prisma.notification.createMany({
        data: userIds.map((userId) => ({
          userId,
          type: 'CAR_DRIVER_RETURNED' as const,
          title: fillTemplate(tpl.carAvailableTitle, { doc }),
          body: fillTemplate(tpl.carAvailableBody, { driverName, vehicleNo: a.vehicle?.vehicleNo ?? tpl.fallbackVehicleWord }),
          link,
          requestId: a.request.id,
        })),
      });
      for (const userId of userIds) {
        await this.mirrorToUser(userId, fillTemplate(tpl.carAvailableTitle, { doc }), fillTemplate(tpl.carAvailableBody, { driverName, vehicleNo: a.vehicle?.vehicleNo ?? tpl.fallbackVehicleWord }), link, 'CAR_DRIVER_RETURNED').catch(() => undefined);
      }
    }
    // Shared trip: the partner requester(s) hear the same physical stage once
    // (Administration already got the single slot above; never duplicate it).
    if (action === 'noted' || action === 'arrived') {
      const group = (a.carRequest as any)?.sharedTripId ?? null;
      if (group) {
        const members = groupMembers?.length ? groupMembers : await this.sharedGroupAssignmentsFor(a as any);
        const siblings = members.filter(
          (s: any) => s.id !== a.id && (!notifiedSiblings || notifiedSiblings.includes(String(s.id))),
        );
        for (const s of siblings) {
          const sDoc = s.request?.docNumber;
          const sReqId = s.request?.requesterId;
          if (!sDoc || !sReqId) continue;
          const sReqDocId = s.request?.id ?? s.requestId;
          const sLink = `/requests/${sReqDocId}`;
          const sVeh = s.vehicle ?? a.vehicle;
          const sCarReq = s.request?.carRequest ?? null;
          const sChat = s.request?.requester?.telegramChatId ?? null;
          if (action === 'noted') {
            const sBody = fillTemplate(tpl.driverNotedRequesterBody, { driverName, vehicleModel: sVeh?.brandModel ?? tpl.fallbackVehicleWord, vehicleNo: sVeh?.vehicleNo ?? '-', pickup: sCarReq?.pickupLocation || '-', destination: sCarReq?.destination ?? '' });
            const sTitle = fillTemplate(tpl.driverNotedRequesterTitle, { doc: sDoc });
            await this.prisma.notification.create({ data: { userId: sReqId, type: 'CAR_DRIVER_NOTED' as const, title: sTitle, body: sBody, link: sLink, requestId: sReqDocId } }).catch(() => undefined);
            await this.mirrorToUser(sReqId, sTitle, sBody, sLink, 'CAR_DRIVER_NOTED').catch(() => undefined);
          } else {
            const sBody = fillTemplate(tpl.carReadyRequesterBody, { driverName, vehicleModel: sVeh?.brandModel ?? tpl.fallbackVehicleWord, vehicleNo: sVeh?.vehicleNo ?? '-', pickup: sCarReq?.pickupLocation || '-', destination: sCarReq?.destination ?? '' });
            const sTitle = fillTemplate(tpl.carReadyRequesterTitle, { doc: sDoc });
            await this.prisma.notification.create({ data: { userId: sReqId, type: 'CAR_DRIVER_ARRIVED' as const, title: sTitle, body: sBody, link: sLink, requestId: sReqDocId } }).catch(() => undefined);
            if (sChat) {
              await this.sendRequesterReadyCard(s.id, s.assignedAt ?? new Date(), sChat, sDoc, sBody);
            } else {
              await this.mirrorToUser(sReqId, sTitle, sBody, sLink, 'CAR_DRIVER_ARRIVED').catch(() => undefined);
            }
          }
        }
      }
    }
  }

  // ------------------------------------------------------------- assignment

  /**
   * Driver keyboard — ALL THREE buttons always visible in order (Noted → Ready →
   * Back at Office); completed ones are labelled ✅ and act as no-ops, so the
   * layout the driver sees never changes shape (only grays out stage by stage).
   */
  private assignmentKeyboard(
    a: {
      driverNotedAt?: Date | null;
      driverArrivedAt?: Date | null;
      departedAt?: Date | null;
      driverBackAtOfficeAt?: Date | null;
      requesterDelayUntil?: Date | null;
      requesterArrivedAt?: Date | null;
      issueReportedAt?: Date | null;
      trip?: { status?: string | null } | null;
      activeLeg?: {
        id: string;
        status?: string | null;
        handoverFromLegId?: string | null;
        takeoverAt?: Date | null;
        handoverOdoAt?: Date | null;
      } | null;
    },
    assignmentId: string,
    sharedCtx?: { sharedTripId: string | null },
    tpl?: DriverTemplates | null,
  ) {
    const t: DriverTemplates = tpl ?? DEFAULT_DRIVER_TEMPLATES;
    const btn = (done: boolean, label: string, action: string) => ({
      text: done ? `✅ ${label}` : label,
      callback_data: done ? 'noop' : `${action}:${assignmentId}`,
    });
    // C3/C4: new driver must Take Over before the normal stage buttons return.
    const leg = a.activeLeg ?? null;
    const waitingHandover = a.trip?.status === 'WAITING_HANDOVER' || leg?.status === 'WAITING_HANDOVER';
    if (leg?.handoverFromLegId && !leg.takeoverAt && (leg.status === 'READY' || waitingHandover)) {
      return { inline_keyboard: [[{ text: t.btnTakeOver, callback_data: `takeover:${leg.id}` }]] };
    }
    if (waitingHandover) {
      return { inline_keyboard: [[{ text: `⏳ ${t.btnTakeOver}`, callback_data: `noop:${assignmentId}` }]] };
    }
    const rows = [[
      btn(!!a.driverNotedAt, t.btnNoted, 'noted'),
      btn(!!a.driverArrivedAt, t.btnReady, 'arrived'),
      btn(!!a.departedAt, t.btnDepart, 'depart'),
      btn(!!a.driverBackAtOfficeAt, t.btnBackAtOffice, 'returned'),
    ]];
    // 🔧 Report Issue — offered once the car has departed and before Back at Office.
    if (a.departedAt && !a.driverBackAtOfficeAt && !a.issueReportedAt) {
      rows.push([{ text: t.btnReportIssue, callback_data: `issue:${assignmentId}` }]);
    }
    // ⏰ Delay — running late? report the new expected return time. Quick options
    // (+30 မိနစ် / +1 နာရီ / +3 နာရီ) arm a one-tap report; AMS + the requester
    // are notified and the car stays blocked until the ETA (or Back at Office).
    if (!a.driverBackAtOfficeAt) {
      rows.push([{ text: t.btnLate, callback_data: `eta:0:${assignmentId}` }]);
    }
    // ✅ Requester ရောက်ပြီ — offered ONLY while a requester-reported ⏰ wait is
    // on the row: nobody else observes the requester turning up, and with no
    // ask there is nothing to measure the arrival against (spec 6.2). Once
    // stamped it stays as a ✅ label so the card keeps its shape.
    if (a.requesterArrivedAt) {
      rows.push([{ text: fillTemplate(t.btnRequesterArrivedDone, { time: fmtTime(a.requesterArrivedAt) }), callback_data: 'noop' }]);
    } else if (a.requesterDelayUntil && !a.driverBackAtOfficeAt) {
      rows.push([{ text: t.btnRequesterArrived, callback_data: `reqin:${assignmentId}` }]);
    }
    // shared trip: a one-tap way to close BOTH rides at once (two-tap confirm).
    // Only until this card's own Back is pressed — after that the peer keeps its
    // own button and the regular per-card flow finishes it.
    if (sharedCtx?.sharedTripId && !a.driverBackAtOfficeAt) {
      rows.push([{ text: t.btnBothTrips, callback_data: `b2b:${assignmentId}` }]);
    }
    return { inline_keyboard: rows };
  }

  /** Push the assignment message (all three stage buttons) to the driver's chat.
   *  editInPlace=true repaints the already-tracked card instead of posting a duplicate. */
  async sendAssignment(assignmentId: string, editInPlace = false) {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        driver: true,
        vehicle: true,
        activeLeg: true,
        trip: { select: { status: true } },
        carRequest: { select: { destination: true, pickupLocation: true, startDate: true, endDate: true, timeSlot: true, purpose: true, specialRequest: true, sharedTripId: true, passengers: true } },
        request: {
          select: {
            docNumber: true,
            requester: { select: { fullName: true, employee: { select: { phone: true } } } },
          },
        },
      },
    });
    if (!a?.driver?.telegramChatId) return; // never assigned a driver, or not bound yet — silent
    const cr = a.carRequest;
    if (!cr) return;
    // shared trip: list the other riders of the same group for the driver
    const sharedRiders = await this.sharedRidersFor(a.request.docNumber, cr.sharedTripId);
    const { token, enabled } = await this.config();
    if (!token || !enabled) return;

    const keyboard = this.assignmentKeyboard(a, a.id, { sharedTripId: cr.sharedTripId ?? null }, await this.driverTemplates());
    if (editInPlace && a.telegramMessageId) {
      const edited = await this.editMessage(a.driver.telegramChatId, Number(a.telegramMessageId), buildAssignmentBody(a, { noted: a.driverNotedAt, arrived: a.driverArrivedAt, back: a.driverBackAtOfficeAt }, sharedRiders, await this.driverTemplates()), keyboard).catch(() => false);
      if (edited) return; // card repainted in place — no duplicate posted
    }
    const message = await this.call<{ message_id: number }>('sendMessage', {
      chat_id: a.driver.telegramChatId,
      text: buildAssignmentBody(a, undefined, sharedRiders, await this.driverTemplates()),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: keyboard,
    });
    if (message?.message_id) {
      await this.prisma.carAssignment.update({
        where: { id: a.id },
        data: { telegramMessageId: String(message.message_id) },
      });
      await syncLegForAssignment(this.prisma, a.id, {}).catch(() => undefined);
    }
    // NOTE: no automatic group fan-out here — sendAssignment is called per-card BY
    // repaintDriverCards(); fanning out from inside would recurse forever. Entry
    // points (share-assign, combined Back) call repaintDriverCards() explicitly.
  }

  /**
   * Separate driver notice for Administration's Edit Trip Details change.
   * The assignment card is repainted in place too; this notice carries an
   * Acknowledge button so the driver's awareness is recorded and the message can
   * be cleaned up after the tap.
   */
  async sendTripChangeNotice(
    assignmentId: string,
    changes: Array<{ field: string; from: string; to: string }>,
  ): Promise<boolean> {
    if (!assignmentId || !changes?.length) return false;
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        driver: { select: { telegramChatId: true } },
        request: { select: { docNumber: true, status: true } },
      },
    }).catch(() => null);
    const chatId = a?.driver?.telegramChatId;
    if (!a || !chatId || a.releasedAt || a.driverBackAtOfficeAt) return false;
    if (a.request?.status && a.request.status !== 'IN_PROGRESS') return false;
    const tpl = await this.driverTemplates();
    const doc = a.request?.docNumber ?? '—';
    const changeLines = changes
      .map((c) => `• ${escapeHtml(fillTemplate(tpl.carsUpdatedItem, { field: c.field, from: c.from, to: c.to }))}`)
      .join('\n');
    const sent = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text: fillTemplate(tpl.tripChangeNotice, { doc: escapeHtml(doc), changes: changeLines }),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [[{ text: tpl.tripChangeAckButton, callback_data: `tchg:${a.id}` }]],
      },
    }).catch(() => null);
    if (!sent?.message_id) return false;
    await this.trackTripChangeNotice(chatId, a.id, sent.message_id);
    return true;
  }

  /**
   * Separate Share Trip notice for the live driver with an Acknowledge button.
   * The card itself is repainted immediately on join; this notice only records
   * the driver's awareness and is deleted when the button is tapped.
   */
  async sendLiveShareNotice(
    assignmentId: string,
    info: { doc?: string | null; partnerDoc: string; destination?: string | null; requester?: string | null },
  ): Promise<boolean> {
    if (!assignmentId || !info?.partnerDoc) return false;
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        driver: { select: { telegramChatId: true } },
        request: { select: { docNumber: true, status: true } },
      },
    }).catch(() => null);
    const chatId = a?.driver?.telegramChatId;
    if (!a || !chatId || a.releasedAt || a.driverBackAtOfficeAt) return false;
    if (a.request?.status && a.request.status !== 'IN_PROGRESS') return false;
    const tpl = await this.driverTemplates();
    const doc = info.doc || a.request?.docNumber || '—';
    const sent = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text: fillTemplate(tpl.liveShareNotice, {
        doc: escapeHtml(doc),
        partner: escapeHtml(info.partnerDoc),
        destination: escapeHtml(info.destination || '—'),
        requester: escapeHtml(info.requester || '—'),
      }),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [[{ text: tpl.tripChangeAckButton, callback_data: `shareack:${a.id}` }]],
      },
    }).catch(() => null);
    if (!sent?.message_id) return false;
    await this.trackShareNotice(chatId, a.id, sent.message_id);
    return true;
  }

  /** Repaint the driver's message for the current stage — same card, progress lines + grayed buttons. */
  private async editStageMessage(a: PrismaCarAssignment) {
    if (!a.telegramMessageId || !a.driver?.telegramChatId) return;
    const { token, enabled } = await this.config();
    if (!token || !enabled) return;
    const sharedCtx = await this.sharedCtx(a.id);
    // stage repaints must keep the 🧑‍🤝‍🧑 rider section (and the combined Back button
    // stays until this card's own Back) — fetch riders for shared groups here too
    const riders = await this.sharedRidersFor(a.request.docNumber, sharedCtx?.sharedTripId).catch(() => null);

    await this.call('editMessageText', {
      chat_id: a.driver.telegramChatId,
      message_id: Number(a.telegramMessageId),
      text: buildAssignmentBody(a, { noted: a.driverNotedAt, arrived: a.driverArrivedAt, back: a.driverBackAtOfficeAt }, riders, await this.driverTemplates()),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: this.assignmentKeyboard(a, a.id, sharedCtx, await this.driverTemplates()),
    });
  }

  /** sharedTripId of an assignment's car request (null when unshared / row missing). */
  private async sharedCtx(assignmentId: string): Promise<{ sharedTripId: string | null } | undefined> {
    try {
      const row = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { carRequest: { select: { sharedTripId: true } } },
      });
      return { sharedTripId: row?.carRequest?.sharedTripId ?? null };
    } catch {
      return undefined; // unmocked prisma in tests — plain keyboard, no combined row
    }
  }

  /** Other riders of a shared-trip group (doc, destination, requester) — null for solo trips. */
  private async sharedRidersFor(
    ownDocNumber: string,
    group: string | null | undefined,
  ): Promise<Array<{ docNumber: string; destination: string; pickupLocation: string | null; requester: { fullName: string } }> | null> {
    if (!group) return null;
    const riders = await this.prisma.requestDocument.findMany({
      where: {
        docType: 'CAR_REQUEST',
        // COMPLETED stays visible too: when one rider finishes first, or all
        // finish, the Trip Details Card must keep its Shared trip section.
        status: { in: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] },
        carRequest: { sharedTripId: group },
      },
      select: { docNumber: true, requester: { select: { fullName: true } }, carRequest: { select: { destination: true, pickupLocation: true } } },
      orderBy: { docNumber: 'asc' },
    });
    return riders
      .filter((r) => r.docNumber !== ownDocNumber)
      .map((r) => ({ docNumber: r.docNumber, destination: r.carRequest?.destination ?? '—', pickupLocation: r.carRequest?.pickupLocation ?? null, requester: { fullName: r.requester.fullName } }));
  }

  /**
   * Shared-trip repaint — re-render EVERY active member's driver card through the
   * real sendAssignment() so all cards carry the full 🧑‍🤝‍🧑 Shared trip rider list
   * and the combined Back button. Idempotent: cards already showing the same
   * content are a Telegram "message is not modified" no-op. Never throws.
   */
  async repaintDriverCards(assignmentId: string) {
    try {
      const row = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { carRequest: { select: { sharedTripId: true } } },
      });
      const group = row?.carRequest?.sharedTripId;
      if (!group) return; // plain solo trip — nothing to fan out
      const members = await this.prisma.requestDocument.findMany({
        where: {
          docType: 'CAR_REQUEST',
          status: 'IN_PROGRESS',
          carRequest: { sharedTripId: group },
        },
        select: { carAssignment: { select: { id: true } } },
        orderBy: { docNumber: 'asc' },
      });
      for (const m of members) {
        const id = m.carAssignment?.id;
        if (!id) continue;
        // prefer an IN-PLACE edit of the card the driver already has — sendAssignment
        // would post a DUPLICATE card every time the group changes (two joins = three
        // identical cards in the driver's chat)
        const a = await this.prisma.carAssignment.findUnique({ where: { id }, select: { telegramMessageId: true } }).catch(() => null);
        // repaint only edits cards the driver already has: a member without a
        // card (late-joined rider B, §21) must NOT get an unsolicited new card
        if (a?.telegramMessageId) {
          await this.sendAssignment(id, true).catch(() => undefined);
        }
      }
    } catch {
      /* repaint is a nicety — must never break assign/ack flows */
    }
  }

  /**
   * Combined "Back at Office — BOTH trips" for a shared pair: free the car+driver
   * ONCE, stage the ack timestamps on every still-active member, auto-complete
   * each request (same guards as a single Back), repaint both cards ✅.
   * Returns the per-trip outcomes for the audit log.
   */
  async combinedBackAtOffice(assignmentId: string, actor: { userId?: string; username: string }) {
    // Source-row reads: the copy/mirror logic below writes the assignment
    // projection and then re-reads it; the leg read overlay would return the
    // not-yet-synced leg value and skip the partner's mirror/leg sync.
    const first = await withoutLegReadOverlay(() =>
      this.prisma.carAssignment.findUnique({ where: { id: assignmentId } }));
    if (!first) return [];
    if (await requestHasOpenReturnLeg(this.prisma, first.requestId)) return [];
    const row = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { carRequest: { select: { sharedTripId: true } } },
    });
    const group = row?.carRequest?.sharedTripId;
    const members: Array<{ carAssignment: { id: string } | null }> = group
      ? await this.prisma.requestDocument.findMany({
          where: { docType: 'CAR_REQUEST', status: 'IN_PROGRESS', carRequest: { sharedTripId: group } },
          select: { carAssignment: { select: { id: true } } },
          orderBy: { docNumber: 'asc' },
        })
      : [{ carAssignment: { id: assignmentId } }];
    const ids = [...new Set(members.map((m) => m.carAssignment?.id).filter((v): v is string => !!v))];
    if (!ids.includes(assignmentId)) ids.push(assignmentId);

    // Shared ride — one return reading covers the whole convoy. If the confirmed
    // card already carries a return km, copy it to any partner still missing it
    // (same as captureOdometer's sibling sync) so every member's trip mirror can
    // close with the same end mileage and its card/pending can be resolved.
    const canonicalEndKm = first.endOdoKm ?? null;
    if (canonicalEndKm != null) {
      const endPhoto = first.endOdoPhoto ?? null;
      const endAt = first.endOdoAt ?? new Date();
      for (const id of ids) {
        if (id === assignmentId) continue;
        const s = await withoutLegReadOverlay(() =>
          this.prisma.carAssignment.findUnique({
            where: { id },
            select: { endOdoKm: true, endOdoPhoto: true, endOdoAt: true },
          })).catch(() => null);
        if (!s || s.endOdoKm != null) continue;
        await this.prisma.carAssignment.update({
          where: { id },
          data: { endOdoKm: canonicalEndKm, endOdoPhoto: endPhoto, endOdoAt: endAt },
        }).catch(() => undefined);
      }
    }

    // Make every member's leg reflect the assignment projection (including the
    // return reading just copied above) before the reads below. Under flag-on
    // the read overlay prefers the leg; without this sync a partner whose leg
    // still has no end reading reads back null and is skipped by the mirror.
    for (const id of ids) {
      await syncLegForAssignment(this.prisma, id, { changeType: 'BACK_CONVOY' }).catch(() => undefined);
    }

    // Close each member's trip mirror from its return reading BEFORE completion:
    // completeAfterReturn refuses a STARTED trip with no endMileage, so a
    // pre-entered reading used to stamp Back yet leave the request IN_PROGRESS
    // and the car/driver reserved for ever.
    for (const id of ids) {
      const r = await withoutLegReadOverlay(() =>
        this.prisma.carAssignment.findUnique({
          where: { id },
          select: { startOdoKm: true, endOdoKm: true },
        })).catch(() => null);
      if (!r || r.endOdoKm == null) continue;
      await syncTripMirror(this.prisma, id, 'BACK', { changeType: 'BACK_CONVOY' }).catch(() => undefined);
    }

    // mileage safety: if ANY member's trip is still STARTED (odometer open — no
    // return reading could be mirrored), keep the car+driver reserved like the
    // single Back-at-Office path. A pre-entered return reading no longer blocks.
    let anyStarted = false;
    for (const id of ids) {
      const t = await this.prisma.carAssignment.findUnique({ where: { id }, select: { trip: { select: { status: true, endMileage: true } } } }).catch(() => null);
      const trip = (t as { trip?: { status?: string; endMileage?: number | null } } | null)?.trip;
      if (trip?.status === 'STARTED') anyStarted = true;
    }
    if (!anyStarted) {
      await this.freeVehicle(assignmentId); // one car, one driver — freeing once is enough
    }
    // Closing with a known return reading keeps the fleet odometer at least at
    // that reading (never lower) — same rule captureOdometer/completeTrip apply.
    if (canonicalEndKm != null) {
      const veh = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { vehicleId: true, vehicle: { select: { currentMileage: true } } },
      }).catch(() => null);
      if (veh?.vehicleId) {
        const currentKm = veh.vehicle?.currentMileage ?? 0;
        const nextKm = Math.max(canonicalEndKm, currentKm);
        if (nextKm !== currentKm) {
          await this.prisma.vehicle.update({
            where: { id: veh.vehicleId },
            data: { currentMileage: nextKm },
          }).catch(() => undefined);
        }
      }
    }
    const now = new Date();
    const results: Array<{ requestId: string; done: boolean }> = [];
    for (const id of ids) {
      const a = await this.prisma.carAssignment.findUnique({ where: { id } });
      if (!a || a.driverBackAtOfficeAt) {
        if (a) results.push({ requestId: a.requestId, done: false }); // already closed — skip
        continue;
      }
      const patch: Record<string, Date> = {
        driverBackAtOfficeAt: now,
        ...(a.driverNotedAt ? {} : { driverNotedAt: now }),
        ...(a.driverArrivedAt ? {} : { driverArrivedAt: now }),
      };
      // One shared ride: a member that missed the Depart stamp (legacy split)
      // inherits the group's real Depart time before Back, so history never
      // jumps READY → BACK_AT_OFFICE.
      if (!(a as any).departedAt) {
        const groupDepart = await this.sharedGroupDepartureStamp(group);
        if (groupDepart) patch.departedAt = groupDepart;
      }
      const updated = await this.applyAckStage(id, patch, 'returned');
      // Repaint this member's assignment card now (before the doc leaves
      // IN_PROGRESS, so the shared rider list still renders). editStageMessage
      // skips a member with no tracked card — no unsolicited card.
      await this.editStageMessage(updated).catch(() => undefined);
      await this.completeAfterReturn(a.requestId);
      await this.audit.log({
        ...(actor.userId ? { userId: actor.userId } : {}), username: actor.username,
        action: 'DRIVER_RETURNED', module: 'CARS', recordId: a.requestId,
        newValue: { combinedBack: true, groupId: group ?? null, ...actor },
      });
      // Resolve an existing clean leg card / pending photo / reminders / tracked
      // inputs once the return reading is on the row. Only when the reading
      // exists — an admin combined-back with no km still arms the capture below.
      if (a.endOdoKm != null) {
        await this.syncLegCardsAfterCapture(id, 'BACK', a.endOdoKm, { requireExistingCard: true }).catch(() => undefined);
      }
      results.push({ requestId: a.requestId, done: true });
    }
    // Fallback group repaint for any member whose doc was completed before this call.
    await this.repaintDriverCards(assignmentId).catch(() => undefined);
    // 🛣️ the car came back: ask for the return odometer (photo → kilo)
    await this.askVehicleConfirm(assignmentId, 'BACK').catch(() => undefined);
    return results;
  }

  /**
   * The assignment was handed to a different vehicle/driver — tell the PREVIOUS
   * driver directly (they hold no AMS account) so they know they're off the trip.
   */
  async notifyDriverOfReassign(requestId: string, docNumber: string, previousDriverId: string, newVehicleLabel: string) {
    try {
      const prev = await this.prisma.driver.findUnique({ where: { id: previousDriverId } });
      if (!prev?.telegramChatId) return;
      const tpl = await this.driverTemplates();
      await this.call('sendMessage', {
        chat_id: prev.telegramChatId,
        text: fillTemplate(tpl.driverReassignNotice, { doc: escapeHtml(docNumber), vehicle: escapeHtml(newVehicleLabel) }),
        parse_mode: 'HTML',
      });
      await this.audit.log({
        action: 'TELEGRAM_DRIVER_REASSIGN_NOTIFIED', module: 'CARS', recordId: requestId,
        newValue: { driver: prev.name, chatId: prev.telegramChatId },
      });
    } catch {
      /* notification must never break the reassignment */
    }
  }

  /**
   * Administration shifted the trip time — tell the assigned driver directly
   * (they hold no AMS account) so they plan the new window.
   */
  async notifyDriverOfTimeChange(requestId: string, docNumber: string, driverId: string, start: Date, end: Date, comment?: string) {
    try {
      const driver = await this.prisma.driver.findUnique({ where: { id: driverId } });
      if (!driver?.telegramChatId) return;
      const tpl = await this.driverTemplates();
      await this.call('sendMessage', {
        chat_id: driver.telegramChatId,
        text: fillTemplate(tpl.driverTimeChangeNotice, {
          doc: escapeHtml(docNumber),
          start: escapeHtml(yangonShort(start)),
          end: escapeHtml(yangonShort(end)),
          note: comment ? fillTemplate(tpl.driverTimeChangeNote, { note: escapeHtml(comment) }) : '',
        }),
        parse_mode: 'HTML',
      });
      await this.audit.log({
        action: 'TELEGRAM_DRIVER_TIMECHANGE_NOTIFIED', module: 'CARS', recordId: requestId,
        newValue: { driver: driver.name, start: start.toISOString(), end: end.toISOString() },
      });
    } catch {
      /* notification must never break the time shift */
    }
  }

  /** Regenerate (or create) a bind code for a driver — used by Settings/Drivers UI. */
  async regenerateBindCode(driverId: string) {
    const code = `DRV-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    await this.prisma.driver.update({ where: { id: driverId }, data: { telegramBindCode: code, telegramChatId: null } });
    return code;
  }

  /**
   * Mirror an in-app notification to the user's Telegram chat (if bound).
   * Used by NotificationsService so every AMS notification also reaches Telegram.
   * With `telegram.web_url` configured, a link path becomes an "Open in AMS" button.
   */
  async mirrorToUser(userId: string, title: string, body?: string, link?: string, type?: string, requestId?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { telegramChatId: true } });
    if (!user?.telegramChatId) {
      // Proof of the skip too: without this line a skipped mirror is
      // indistinguishable from a delivered one (no sent log, no fail warn).
      this.logger.log(
        `telegram mirror skipped user=${userId} type=${type ?? '-'} reason=no-chat title=${JSON.stringify(title)}`,
      );
      return;
    }
    const chatId = user.telegramChatId;
    // Same silence problem as no-chat, from the config side: with Telegram
    // disabled (or no bot token) call() returns null without a warn, so a
    // skipped mirror again looked exactly like a delivered one. Log the
    // skip with its reason before attempting the send.
    const { token, enabled } = await this.config();
    if (!token || !enabled) {
      this.logger.log(
        `telegram mirror skipped user=${userId} type=${type ?? '-'} reason=${!token ? 'no-token' : 'disabled'} chatId=${chatId} title=${JSON.stringify(title)}`,
      );
      return;
    }
    const { result: sent, networkError } = await this.sendToChat(chatId, title, body, link);
    // Success proof in the log: before this, a delivered mirror left NO trace
    // and the only evidence was the absence of a `Telegram sendMessage failed` warn.
    if (sent) {
      this.logger.log(
        `telegram mirror sent user=${userId} type=${type ?? '-'} chatId=${chatId} messageId=${sent.message_id ?? '-'} title=${JSON.stringify(title)}`,
      );
      if (sent.message_id != null) {
        await this.saveTrackedMessage({
          chatId,
          messageId: Number(sent.message_id),
          userId,
          category: classifyNotificationType(type),
          notificationType: type ?? null,
          requestId: requestId ?? null,
          requireAdmin: true,
        }).catch((e) => this.logger.warn(`telegram mirror retention track failed: ${(e as Error).message}`));
      }
      return;
    }
    // Why the mirror did not land, in the same line shape as the other skips:
    //  - networkError: fetch threw, Telegram never answered (also covers a
    //    body-read failure);
    //  - rejected: Telegram answered ok:false (chat not found, user blocked
    //    the bot, ...) — call() already warns with its own description.
    // Tying either to user/type/title here keeps every mirror outcome findable
    // on one grep, instead of network failures hiding in a bare error warn.
    const reason = networkError ? 'network-error' : 'rejected';
    this.logger.log(
      `telegram mirror skipped user=${userId} type=${type ?? '-'} reason=${reason} chatId=${chatId} title=${JSON.stringify(title)}`,
    );
    // Accumulate failures; when this reason crosses the threshold inside the
    // window, sysadmins get ONE in-app alert (see maybeAlertMirrorFailures).
    // The alert's own mirror is excluded so it can never feed the counter.
    if (type !== 'TELEGRAM_MIRROR_FAILURE') this.noteMirrorFailure(reason);
  }

  /**
   * Mirror-failure alert state: rejected/network-error timestamps in a
   * rolling window. In-memory on purpose — a restart re-arms the counter,
   * which is fine: an alert is a nudge, not an audit trail (the skipped log
   * lines and the fail warns remain the record).
   */
  private mirrorFailures: Array<{ at: number; reason: 'rejected' | 'network-error' }> = [];
  private mirrorAlertInFlight = false;
  /** Last alert ATTEMPT (sent or failed) — the cooldown runs from here. */
  private lastMirrorAlertAt = 0;
  private static readonly MIRROR_ALERT_THRESHOLD = 5;
  private static readonly MIRROR_ALERT_WINDOW_MS = 60 * 60_000;
  private static readonly MIRROR_ALERT_COOLDOWN_MS = 60 * 60_000;

  private noteMirrorFailure(reason: 'rejected' | 'network-error') {
    const now = Date.now();
    // During cooldown failures still accumulate (so the next alert reports a
    // true count), but the alert itself is suppressed until it expires.
    this.mirrorFailures = this.mirrorFailures.filter((f) => now - f.at < TelegramService.MIRROR_ALERT_WINDOW_MS);
    this.mirrorFailures.push({ at: now, reason });
    if (now - this.lastMirrorAlertAt < TelegramService.MIRROR_ALERT_COOLDOWN_MS) return;
    this.maybeAlertMirrorFailures().catch((e) =>
      this.logger.warn(`mirror failure alert failed: ${(e as Error).message}`),
    );
  }

  /**
   * ONE in-app notification to active SYSTEM_ADMIN users once failures pile
   * up (≥5 in the last hour), suppressed for 1 h after each attempt
   * (lastMirrorAlertAt — set before the write, so a failed create still
   * cools down instead of retrying on the next mirror). The alert itself is
   * created directly (not via NotificationsService) and mirrored to
   * Telegram only when the sysadmin has a chat — a failed alert mirror must
   * not re-arm the counter, hence the type guard below and the in-flight flag.
   */
  private async maybeAlertMirrorFailures() {
    if (this.mirrorAlertInFlight) return;
    if (Date.now() - this.lastMirrorAlertAt < TelegramService.MIRROR_ALERT_COOLDOWN_MS) return;
    if (this.mirrorFailures.length < TelegramService.MIRROR_ALERT_THRESHOLD) return;
    this.mirrorAlertInFlight = true;
    // The attempt itself starts the cooldown — even if the write below fails
    // or no sysadmin exists, the next mirror must not retry immediately.
    this.lastMirrorAlertAt = Date.now();
    try {
      const now = Date.now();
      const inWindow = this.mirrorFailures.filter(
        (f) => now - f.at < TelegramService.MIRROR_ALERT_WINDOW_MS,
      );
      const failCount = inWindow.length;
      if (failCount < TelegramService.MIRROR_ALERT_THRESHOLD) return;
      const rejected = inWindow.filter((f) => f.reason === 'rejected').length;
      const network = failCount - rejected;
      const admins = await this.prisma.userRole.findMany({
        where: { role: { name: 'SYSTEM_ADMIN' }, user: { status: 'ACTIVE' } },
        select: { userId: true },
      });
      // Counted failures are consumed by this attempt: the next alert needs
      // a fresh pile-up after the cooldown (failures during cooldown are
      // kept and reported then).
      this.mirrorFailures = [];
      if (!admins.length) return;
      const alertTpl = await this.driverTemplates();
      const title = fillTemplate(alertTpl.tgMirrorAlertTitle, { count: failCount });
      const body = fillTemplate(alertTpl.tgMirrorAlertBody, { count: failCount, rejected, network });
      const data = admins.map((a) => ({
        userId: a.userId,
        type: 'TELEGRAM_MIRROR_FAILURE' as const,
        title,
        body,
      }));
      await this.prisma.notification.createMany({ data });
      this.events.publish('notification', { userIds: admins.map((a) => a.userId) });
      this.logger.warn(`telegram mirror failure alert sent to ${admins.length} sysadmin(s): ${body}`);
      // Best-effort Telegram copy for sysadmins who bound a chat. Type guard:
      // a TELEGRAM_MIRROR_FAILURE mirror failure must never feed the counter.
      for (const a of admins) {
        const chatRow = await this.prisma.user
          .findUnique({ where: { id: a.userId }, select: { telegramChatId: true } })
          .catch(() => null);
        if (chatRow?.telegramChatId) {
          await this.mirrorToUser(a.userId, title, body, undefined, 'TELEGRAM_MIRROR_FAILURE').catch(
            () => undefined,
          );
        }
      }
    } finally {
      this.mirrorAlertInFlight = false;
    }
  }

  /**
   * Administration cancelled an approved car booking — reply directly to the
   * driver's Telegram chat (they don't hold an AMS account) so they know the
   * trip is off and can plan the rest of their day.
   */
  async notifyDriverOfCancellation(
    requestId: string,
    docNumber: string,
    comment?: string,
    origin: 'administration' | 'requester' = 'administration',
  ) {
    try {
      const a = await this.prisma.carAssignment.findFirst({
        where: { requestId },
        orderBy: { assignedAt: 'desc' },
        include: {
          driver: true,
          vehicle: true,
          carRequest: {
            select: {
              destination: true, pickupLocation: true, startDate: true, endDate: true,
              timeSlot: true, purpose: true, specialRequest: true, sharedTripId: true, passengers: true,
            },
          },
          request: { select: { docNumber: true, requester: { select: { fullName: true, employee: { select: { phone: true } } } } } },
        },
      });
      if (!a?.driver?.telegramChatId) return;
      const cancelTpl = await this.driverTemplates();
      const byWhom = origin === 'requester' ? cancelTpl.delayByRequester : cancelTpl.delayByAdmin;
      const cancelWho = origin === 'requester' ? cancelTpl.driverCancelByRequester : cancelTpl.driverCancelByAdmin;
      // Close the live card FIRST: leaving Ready/Back buttons under a cancelled
      // trip let a stray tap stamp stages and ring "car is ready" / "car
      // available" to Administration and the requester for a trip that is gone.
      const cardClosed = await this.closeCancelledCard(a, docNumber, byWhom, comment);
      if (!cardClosed) {
        // no card to close (never sent, or the edit was rejected) — a plain notice
        // still has to reach the driver
        await this.call('sendMessage', {
          chat_id: a.driver.telegramChatId,
          text: fillTemplate(cancelTpl.driverCancelledNotice, {
            doc: escapeHtml(docNumber),
            who: cancelWho,
            vehicle: escapeHtml(a.vehicle?.vehicleNo ?? '-'),
            reason: comment ? fillTemplate(cancelTpl.driverCancelReason, { reason: escapeHtml(comment) }) : '',
          }),
          parse_mode: 'HTML',
        });
      }
      await this.audit.log({
        action: 'TELEGRAM_DRIVER_CANCEL_NOTIFIED', module: 'CARS', recordId: requestId,
        newValue: { driver: a.driver.name, chatId: a.driver.telegramChatId, origin, cardClosed },
      });
    } catch (e) {
      this.logger.warn(`driver cancel notice failed: ${(e as Error).message}`);
    }
  }

  /**
   * Repaint the driver's live assignment card as CANCELLED and drop its buttons.
   * Telegram cannot delete what the driver already has, so the card is edited in
   * place: same route/vehicle details, one ❌ banner, no live stage buttons.
   * Returns false when there is no card to edit (the caller then sends a notice).
   */
  private async closeCancelledCard(
    a: {
      telegramMessageId?: string | null;
      driver?: { telegramChatId: string | null } | null;
      driverNotedAt?: Date | null;
      driverArrivedAt?: Date | null;
      driverBackAtOfficeAt?: Date | null;
      request: { docNumber: string; requester: { fullName: string; employee?: { phone: string | null } | null } };
      vehicle?: { brandModel: string; vehicleNo: string } | null;
      carRequest?: {
        destination: string; pickupLocation: string | null; startDate: Date; endDate: Date;
        timeSlot: string; purpose: string | null; specialRequest?: string | null; passengers?: number | null;
      } | null;
      estimatedReturnAt?: Date | null;
    },
    docNumber: string,
    byWhom: string,
    comment?: string,
  ): Promise<boolean> {
    const chatId = a.driver?.telegramChatId;
    if (!a.telegramMessageId || !chatId) return false;
    const tpl = await this.driverTemplates();
    const body = buildAssignmentBody(a, { noted: a.driverNotedAt, arrived: a.driverArrivedAt, back: a.driverBackAtOfficeAt }, null, tpl, { hideNotedPrompt: true });
    const banner =
      fillTemplate(tpl.cardCancelledBanner, { docNumber: escapeHtml(docNumber) }) + '\n' +
      fillTemplate(tpl.cardCancelledBy, { byWhom, commentPart: comment ? ` — ${escapeHtml(comment)}` : '' }) + '\n' +
      tpl.cardCancelledButtonsDead + '\n\n';
    return this.editMessage(chatId, Number(a.telegramMessageId), `${banner}${body}`, { inline_keyboard: [] }).catch(() => false);
  }

  /**
   * ⏰ Requester's own "I'm 15/30 minutes late" report — data = rlate:<minutes>:<assignmentId>.
   *
   * The driver is already parked and waiting, so the person who knows is the
   * requester, and their bound chat is the identity (no AMS account, no binding
   * row). The driver is told to wait, Administration's bell rings, and the card
   * the requester tapped turns into the confirmation. Nothing about the booking
   * window changes here: the plan is still the plan — this is information, not a
   * plan edit (Administration keeps ＋30/＋1h for that).
   */
  private async handleRequesterDelay(data: string, fromChatId: string, callbackId: string, tappedMessageId?: number) {
    const [, minsRaw, assignmentId] = data.split(':');
    const minutes = Number(minsRaw);
    if (!assignmentId || !Number.isFinite(minutes) || minutes <= 0 || minutes > 180) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastDelayBadRequest });
      return;
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { request: { select: { id: true, requesterId: true, requester: { select: { telegramChatId: true } } } } },
    });
    if (!a) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastAssignmentNotFound });
      return;
    }
    // security: only the requester's own chat may report their delay
    if (!a.request.requester.telegramChatId || a.request.requester.telegramChatId !== fromChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: (await this.driverTemplates()).toastNoPermission });
      return;
    }
    try {
      const { until, docNumber } = await this.applyRequesterDelay(
        a.request.id,
        minutes,
        { userId: a.request.requesterId, username: 'requester-telegram' },
        'telegram',
      );
      // the tapped card becomes the confirmation (its buttons drop away)
      if (tappedMessageId) {
        await this.call('editMessageText', {
          chat_id: fromChatId,
          message_id: tappedMessageId,
          text: fillTemplate((await this.driverTemplates()).requesterDelayConfirmText, { doc: escapeHtml(docNumber), minutes, until: fmtTime(until) }),
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [] },
        }).catch(() => undefined);
      }
      await this.call('answerCallbackQuery', {
        callback_query_id: callbackId,
        text: fillTemplate((await this.driverTemplates()).requesterDelayToast, { minutes }),
      });
    } catch (e) {
      // the shared method throws English (it also backs the web endpoint) —
      // Telegram always answers in Burmese
      await this.call('answerCallbackQuery', {
        callback_query_id: callbackId,
        text: this.delayErrorText(e, await this.driverTemplates()),
      });
    }
  }

  /**
   * ✅ The driver, waiting on a requester-reported ⏰ delay, says the requester
   * has now turned up — data = reqin:<assignmentId>.
   *
   * This stamp is the ONLY record of the actual arrival (nobody else watches the
   * pickup point), and it exists so the Car Panel can judge the ask: "asked 15
   * min · promised by 16:23 · arrived 16:31 (8 min late)". Only meaningful while
   * a delay is on the row — with no ask there is nothing to compare against, so
   * a stale tap is refused in Burmese and nothing is written.
   */
  private async handleRequesterArrived(data: string, fromChatId: string, callbackId: string, tappedMessageId?: number) {
    const tpl = await this.driverTemplates();
    const [, assignmentId] = data.split(':');
    if (!assignmentId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastInvalidRequest });
      return;
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        driver: true,
        request: {
          select: {
            id: true,
            docNumber: true,
            status: true,
            requester: { select: { fullName: true } },
          },
        },
      },
    });
    if (!a) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAssignmentNotFound });
      return;
    }
    // security: only the driver of THIS trip (their bound chat) may stamp it
    if (!a.driver?.telegramChatId || a.driver.telegramChatId !== fromChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoPermission });
      return;
    }
    if (a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS') {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastTripFinished });
      return;
    }
    // no ⏰ ask → nobody was waiting on a promise, so there is nothing to record
    if (!a.requesterDelayUntil) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoDelayAsk });
      return;
    }
    if (a.requesterArrivedAt) {
      if (tappedMessageId) await this.sendAssignment(a.id, true).catch(() => undefined);
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAlreadyRecorded });
      return;
    }
    const { verdict } = await this.stampRequesterArrived(a, tpl, { username: 'driver-telegram' }, 'telegram-driver', {
      chatId: fromChatId,
      repaintCard: !!tappedMessageId,
    });
    await this.call('answerCallbackQuery', {
      callback_query_id: callbackId,
      text: fillTemplate(tpl.requesterArrivedToast, { verdict }),
    });
  }

  /**
   * Shared requester-arrival stamp + delay/no-show notice cleanup. Both the
   * driver's Telegram `reqin:` tap and Administration's Car Panel action use
   * this path, so the audit, bell, repaint and notice cleanup cannot drift.
   */
  private async stampRequesterArrived(
    a: {
      id: string;
      requesterDelayUntil: Date | null;
      requesterDelayMinutes: number | null;
      driver?: { telegramChatId?: string | null } | null;
      request: { id: string; docNumber: string; requester: { fullName: string } };
    },
    tpl: DriverTemplates,
    actor: { username: string; userId?: string },
    source: 'telegram-driver' | 'web-admin',
    opts: { chatId?: string; repaintCard: boolean },
  ): Promise<{ arrivedAt: Date; verdict: string; lateMin: number; minutes: number | null; doc: string }> {
    const arrivedAt = new Date();
    const until = a.requesterDelayUntil!;
    const doc = a.request.docNumber;
    const who = a.request.requester.fullName;
    const minutes = a.requesterDelayMinutes;
    // signed: >0 = later than the promised time, <0 = earlier, 0 = on time
    const lateMin = Math.round((arrivedAt.getTime() - until.getTime()) / 60_000);
    await this.prisma.carAssignment.update({
      where: { id: a.id },
      data: { requesterArrivedAt: arrivedAt },
    });
    await syncLegForAssignment(this.prisma, a.id, { changeType: 'REQUESTER_ARRIVED' }).catch(() => undefined);
    const verdict = lateMin > 0
      ? fillTemplate(tpl.verdictLate, { min: lateMin })
      : lateMin < 0
        ? fillTemplate(tpl.verdictEarly, { min: -lateMin })
        : tpl.verdictOnTime;
    // Administration keeps the verdict in the bell (the panel shows it too)
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
    if (adminIds.length) {
      await this.prisma.notification
        .createMany({
          data: adminIds.map((userId) => ({
            userId,
            type: 'CAR_REQUESTER_ARRIVED' as const,
            title: fillTemplate(tpl.requesterArrivedTitle, { doc }),
            body: fillTemplate(tpl.requesterArrivedBody, { who, minutes: minutes ?? '—', arrivedTime: fmtTime(arrivedAt), verdict }),
            link: `/requests/${a.request.id}`,
            requestId: a.request.id,
          })),
        })
        .catch(() => undefined);
      for (const userId of adminIds) {
        await this.mirrorToUser(
          userId,
          fillTemplate(tpl.requesterArrivedTitle, { doc }),
          fillTemplate(tpl.requesterArrivedBody, { who, minutes: minutes ?? '—', arrivedTime: fmtTime(arrivedAt), verdict }),
          `/requests/${a.request.id}`,
          'CAR_REQUESTER_ARRIVED',
        ).catch(() => undefined);
      }
    }
    await this.audit.log({
      action: 'CAR_REQUESTER_ARRIVED',
      module: 'CARS',
      recordId: a.request.id,
      username: actor.username,
      ...(actor.userId ? { userId: actor.userId } : {}),
      newValue: {
        assignmentId: a.id,
        docNumber: doc,
        minutes,
        until: until.toISOString(),
        arrivedAt: arrivedAt.toISOString(),
        lateMin,
        ...(opts.chatId ? { chatId: opts.chatId } : {}),
        ...(actor.userId ? { actorId: actor.userId } : {}),
        source,
      },
    });
    // The driver's delay/no-show notice must not keep an active button after
    // the requester arrived, whether the driver or Administration recorded it.
    await this.cleanupRequesterNotices(a.id).catch(() => undefined);
    // the card becomes the ✅ record (button drops, label takes its place)
    if (opts.repaintCard) await this.sendAssignment(a.id, true).catch(() => undefined);
    try {
      this.events?.publish?.('assignment.updated', { requestId: a.request.id });
      this.events?.publish?.('request.updated', { requestId: a.request.id });
    } catch {
      /* SSE push is best-effort */
    }
    return { arrivedAt, verdict, lateMin, minutes, doc };
  }

  /** Car Panel: Administration records that the requester arrived. */
  async applyRequesterArrivedByAdmin(
    requestId: string,
    actor: { userId?: string; username: string },
  ): Promise<{ success: true; alreadyRecorded: boolean; arrivedAt: Date; docNumber: string; verdict?: string }> {
    const tpl = await this.driverTemplates();
    const a = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        driver: true,
        request: {
          select: {
            id: true,
            docNumber: true,
            status: true,
            requesterId: true,
            requester: { select: { fullName: true } },
          },
        },
      },
    });
    if (!a) throw new NotFoundException('This request has no car assignment');
    if (a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS') {
      throw new BadRequestException('The trip is already closed — requester arrival can no longer be recorded');
    }
    if (!a.requesterDelayUntil) {
      throw new BadRequestException('No requester wait is active on this trip');
    }
    if (a.requesterArrivedAt) {
      return { success: true, alreadyRecorded: true, arrivedAt: a.requesterArrivedAt, docNumber: a.request.docNumber };
    }
    const res = await this.stampRequesterArrived(a, tpl, actor, 'web-admin', { repaintCard: true });
    return { success: true, alreadyRecorded: false, arrivedAt: res.arrivedAt, verdict: res.verdict, docNumber: res.doc };
  }

  /** Car Panel: "စောင့်လိုက်ပါအုံး" — Administration extends the wait by 15 minutes and tells the driver. */
  async applyRequesterNoShowWait(
    requestId: string,
    actor: { userId?: string; username: string },
  ): Promise<{ success: true; until: Date; minutes: number; docNumber: string }> {
    const minutes = 15;
    const tpl = await this.driverTemplates();
    const a = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        driver: true,
        request: {
          select: {
            id: true,
            docNumber: true,
            status: true,
            requesterId: true,
            requester: { select: { fullName: true } },
          },
        },
      },
    });
    if (!a) throw new NotFoundException('This request has no car assignment');
    if (a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS') {
      throw new BadRequestException('The trip is already closed');
    }
    if (a.requesterArrivedAt) throw new BadRequestException('The requester has already arrived');
    if (a.departedAt) throw new BadRequestException('The car has already departed — waiting longer is no longer possible');
    if (!a.requesterDelayUntil) throw new BadRequestException('No requester wait is active on this trip');
    const noShow = await getRequesterNoShowInfo(this.prisma, a.request.id, a, a.request.status);
    if (!noShow?.active) throw new BadRequestException('No requester no-show is open on this trip');
    const now = new Date();
    const prevUntil = a.requesterDelayUntil ? new Date(a.requesterDelayUntil) : null;
    const base = prevUntil && prevUntil > now ? prevUntil : now;
    const until = new Date(base.getTime() + minutes * 60_000);
    await this.prisma.carAssignment.update({
      where: { id: a.id },
      data: { requesterDelayUntil: until },
    });
    await syncLegForAssignment(this.prisma, a.id, {
      changeType: 'REQUESTER_DELAY',
      actorId: actor.userId ?? null,
      actorName: actor.username,
      reason: 'no-show wait extended by Administration',
    }).catch(() => undefined);
    // replace the stale no-show prompt with a fresh "keep waiting" notice
    await this.cleanupRequesterNotices(a.id).catch(() => undefined);
    const doc = a.request.docNumber;
    if (a.driver?.telegramChatId) {
      const sent = await this.call<{ message_id?: number }>('sendMessage', {
        chat_id: a.driver.telegramChatId,
        text:
          fillTemplate(tpl.noShowWaitDriverTitle, { doc: escapeHtml(doc) }) + '\n' +
          fillTemplate(tpl.noShowWaitDriverBody, { minutes, until: fmtTime(until) }),
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: tpl.btnRequesterArrived, callback_data: `reqin:${a.id}` }]],
        },
      }).catch(() => undefined);
      if (sent?.message_id) {
        await this.trackDriverNotice(a.driver.telegramChatId, a.id, sent.message_id, 'WAIT');
      }
      await this.sendAssignment(a.id, true).catch(() => undefined);
    }
    await this.audit.log({
      action: 'CAR_NO_SHOW_WAIT_EXTENDED',
      module: 'CARS',
      recordId: a.request.id,
      username: actor.username,
      ...(actor.userId ? { userId: actor.userId } : {}),
      oldValue: { requesterDelayUntil: prevUntil ? prevUntil.toISOString() : null },
      newValue: {
        assignmentId: a.id,
        docNumber: doc,
        minutes,
        previousUntil: prevUntil ? prevUntil.toISOString() : null,
        until: until.toISOString(),
        source: 'web-admin',
        ...(actor.userId ? { actorId: actor.userId } : {}),
      },
    });
    try {
      this.events?.publish?.('assignment.updated', { requestId: a.request.id });
      this.events?.publish?.('request.updated', { requestId: a.request.id });
    } catch {
      /* SSE push is best-effort */
    }
    return { success: true, until, minutes, docNumber: doc };
  }

  /**
   * ⚠️ The driver, parked and waiting, reports that the requester never showed up.
   *
   * Informational only: no status, no assignment field, no cancel — Administration
   * decides (release / cancel / manual close) from the bell. A separate
   * notification type (CAR_NO_SHOW) keeps it apart from CAR_ETA_SET, and a second
   * tap is a no-op so the bell cannot ring twice for the same wait.
   */
  private async handleDriverNoShow(data: string, fromChatId: string, callbackId: string, tappedMessageId?: number) {
    const tpl = await this.driverTemplates();
    const [, assignmentId] = data.split(':');
    if (!assignmentId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastInvalidRequest });
      return;
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        driver: true,
        vehicle: true,
        request: {
          select: {
            id: true,
            docNumber: true,
            status: true,
            requesterId: true,
            requester: { select: { fullName: true } },
          },
        },
      },
    });
    if (!a) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAssignmentNotFound });
      return;
    }
    // security: only the driver of THIS trip (their bound chat) may report it
    if (!a.driver?.telegramChatId || a.driver.telegramChatId !== fromChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoPermission });
      return;
    }
    if (a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS') {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastTripFinished });
      return;
    }
    // a no-show only means something while somebody is actually being waited for
    if (!a.requesterDelayUntil) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoDelayAsk });
      return;
    }
    if (a.requesterArrivedAt) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAlreadyRecorded });
      return;
    }
    const until = a.requesterDelayUntil;
    const doc = a.request.docNumber;
    const who = a.request.requester.fullName;
    // idempotent — AuditService has no read method: one row, compared in JS
    // (no JSON-path filter, no Postgres JSON operator)
    const last = await this.prisma.auditLog.findFirst({
      where: { action: 'CAR_NO_SHOW_FLAGGED', recordId: a.request.id },
      orderBy: { createdAt: 'desc' },
      select: { newValue: true },
    });
    const alreadyFlagged = (last?.newValue as { assignmentId?: string } | null)?.assignmentId === assignmentId;
    if (!alreadyFlagged) {
      const driverName = a.driver.name;
      const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
      if (adminIds.length) {
        await this.prisma.notification
          .createMany({
            data: adminIds.map((userId) => ({
              userId,
              type: 'CAR_NO_SHOW' as const,
              title: fillTemplate(tpl.noShowTitle, { doc }),
              body:
                fillTemplate(tpl.noShowBody, { driverName, who }) +
                fillTemplate(tpl.noShowAdminSuffix, { until: fmtTime(until) }),
              link: `/requests/${a.request.id}`,
              requestId: a.request.id,
            })),
          })
          .catch(() => undefined);
        for (const userId of adminIds) {
          await this.mirrorToUser(
            userId,
            fillTemplate(tpl.noShowTitle, { doc }),
            fillTemplate(tpl.noShowBody, { driverName, who }),
            `/requests/${a.request.id}`,
            'CAR_NO_SHOW',
          ).catch(() => undefined);
        }
      }
      await this.audit.log({
        action: 'CAR_NO_SHOW_FLAGGED',
        module: 'CARS',
        recordId: a.request.id,
        username: 'driver-telegram',
        newValue: {
          assignmentId,
          driverId: a.driverId,
          docNumber: doc,
          requesterDelayUntil: until.toISOString(),
          minutes: a.requesterDelayMinutes,
          chatId: fromChatId,
          source: 'telegram-driver',
        },
      });
    }
    // drop the button from the tapped card so a second tap cannot ring again
    if (tappedMessageId) {
      await this.call('editMessageText', {
        chat_id: fromChatId,
        message_id: tappedMessageId,
        text:
          fillTemplate(tpl.noShowDriverTitle, { doc: escapeHtml(doc) }) + '\n' +
          fillTemplate(tpl.noShowDriverNote, {}),
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] },
      }).catch(() => undefined);
    }
    // live Car Panels must open the no-show actions as soon as the driver flags it
    try {
      this.events?.publish?.('assignment.updated', { requestId: a.request.id });
      this.events?.publish?.('request.updated', { requestId: a.request.id });
    } catch {
      /* SSE push is best-effort */
    }
    await this.call('answerCallbackQuery', {
      callback_query_id: callbackId,
      text: alreadyFlagged ? tpl.noShowToastAlready : tpl.noShowToastSent,
    });
  }

  /** Burmese answer for a failed ⏰ delay report (the web endpoint keeps the English one). */
  private delayErrorText(e: unknown, tpl: DriverTemplates): string {
    if (e instanceof ForbiddenException) return tpl.toastNotRequester;
    if (e instanceof NotFoundException) return tpl.toastAssignmentNotFound;
    if (e instanceof BadRequestException) {
      const msg = (e.message ?? '').toLowerCase();
      if (msg.includes('released')) return tpl.delayErrReleased;
      if (msg.includes('closed')) return tpl.toastTripFinishedDelay;
      if (msg.includes('not arrived')) return tpl.delayErrNotArrived;
      if (msg.includes('120 minutes') || msg.includes('administration')) return tpl.waitCapReachedText;
      return tpl.delayErrInvalid;
    }
    return tpl.errGeneric;
  }

  /** Burmese answer for a failed ⏰ return-ETA report. */
  private etaErrorText(e: unknown, tpl: DriverTemplates): string {
    if (e instanceof ForbiddenException) return tpl.toastNotRequester;
    if (e instanceof NotFoundException) return tpl.toastAssignmentNotFound;
    if (e instanceof BadRequestException) {
      const msg = (e.message ?? '').toLowerCase();
      if (msg.includes('closed')) return tpl.toastTripFinishedEta;
      if (msg.includes('not started')) return tpl.etaErrNotStarted;
      if (msg.includes('only reach forward')) return tpl.etaErrOnlyForward;
      return tpl.etaErrInvalid;
    }
    return tpl.errGeneric;
  }

  /**
   * A tap on the requester's return-ETA card (reta:* / retacustom:*). The chat
   * must be the requester's own — applyRequesterEta() re-checks the owner, the
   * STARTED trip and the extend-only rule.
   */
  private async handleRequesterEta(data: string, fromChatId: string, callbackId: string): Promise<void> {
    const tpl = await this.driverTemplates();
    const custom = data.startsWith('retacustom:');
    const assignmentId = custom ? data.slice('retacustom:'.length) : data.split(':')[2];
    const minutes = custom ? null : Number(data.split(':')[1]);
    if (!assignmentId || (!custom && (!Number.isFinite(minutes) || (minutes as number) <= 0))) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastInvalidRequest });
      return;
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { requestId: true, request: { select: { requesterId: true, requester: { select: { fullName: true, telegramChatId: true } } } } },
    });
    if (!a) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastAssignmentNotFound });
      return;
    }
    if (!a.request.requester.telegramChatId || a.request.requester.telegramChatId !== fromChatId) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoPermission });
      return;
    }
    if (custom) {
      this.pendingRequesterEta.set(fromChatId, { assignmentId, at: Date.now() });
      setTimeout(() => this.pendingRequesterEta.delete(fromChatId), 10 * 60_000).unref?.();
      await this.call('sendMessage', {
        chat_id: fromChatId,
        text: tpl.toastEtaPrompt,
      });
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastEnterTime });
      return;
    }
    try {
      const { estimatedReturnAt, docNumber } = await this.applyRequesterEta(
        a.requestId,
        { minutes: minutes as number },
        { userId: a.request.requesterId, username: a.request.requester.fullName },
        'telegram',
      );
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastEtaMovedDone });
      await this.call('sendMessage', {
        chat_id: fromChatId,
        text: fillTemplate(tpl.requesterEtaMovedText, { doc: escapeHtml(docNumber), until: fmtTime(estimatedReturnAt) }),
        parse_mode: 'HTML',
      }).catch(() => undefined);
    } catch (e) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: this.etaErrorText(e, tpl) });
    }
  }

  /** The typed answer to a retacustom: — minutes or a Yangon clock time. */
  private async submitRequesterEtaText(assignmentId: string, text: string, fromChatId: string): Promise<void> {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { requestId: true, request: { select: { requesterId: true, requester: { select: { fullName: true, telegramChatId: true } } } } },
    });
    if (!a || !a.request.requester.telegramChatId || a.request.requester.telegramChatId !== fromChatId) return;
    const parsed = TelegramService.parseRequesterEtaText(text);
    if (!parsed) {
      await this.call('sendMessage', {
        chat_id: fromChatId,
        text: (await this.driverTemplates()).toastEtaInvalid,
      }).catch(() => undefined);
      return;
    }
    try {
      const { estimatedReturnAt, docNumber } = await this.applyRequesterEta(
        a.requestId,
        parsed,
        { userId: a.request.requesterId, username: a.request.requester.fullName },
        'telegram',
      );
      await this.call('sendMessage', {
        chat_id: fromChatId,
        text: fillTemplate((await this.driverTemplates()).requesterEtaMovedText, { doc: escapeHtml(docNumber), until: fmtTime(estimatedReturnAt) }),
        parse_mode: 'HTML',
      }).catch(() => undefined);
    } catch (e) {
      await this.call('sendMessage', { chat_id: fromChatId, text: `❌ ${this.etaErrorText(e, await this.driverTemplates())}` }).catch(() => undefined);
    }
  }

  /** "45" / "45 min" / "15:30" / "3:30pm" → what applyRequesterEta() accepts. */
  static parseRequesterEtaText(raw: string): { minutes?: number; eta?: string } | null {
    const line = raw.replace(/[\u1040-\u1049]/g, (ch) => String(ch.charCodeAt(0) - 0x1040)).trim();
    const mins = line.match(/^(\d{1,4})\s*(m|min|mins|minutes|မိနစ်)?$/i);
    if (mins && (mins[2] || Number(mins[1]) <= 600)) {
      const n = Number(mins[1]);
      return n > 0 ? { minutes: n } : null;
    }
    const clock = line.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!clock) return null;
    const [, hRaw, mRaw, half] = clock;
    if (!mRaw && !half) return null;
    let h = Number(hRaw);
    const mi = mRaw ? Number(mRaw) : 0;
    if (half?.toLowerCase() === 'pm' && h < 12) h += 12;
    if (half?.toLowerCase() === 'am' && h === 12) h = 0;
    if (h > 23 || mi > 59) return null;
    const nowY = new Date(Date.now() + 6.5 * 3600_000);
    const p2 = (n: number) => String(n).padStart(2, '0');
    const ymd = `${nowY.getUTCFullYear()}-${p2(nowY.getUTCMonth() + 1)}-${p2(nowY.getUTCDate())}`;
    let dt = new Date(`${ymd}T${p2(h)}:${p2(mi)}:00+06:30`);
    if (dt.getTime() <= Date.now()) dt = new Date(dt.getTime() + 24 * 3600_000);
    return { eta: dt.toISOString() };
  }

  /**
   * ⏰ "I'm 15/30 minutes late" — ONE implementation for both entries: the
   * requester's Telegram card (handleRequesterDelay) and the web
   * POST /cars/requests/:id/requester-delay for accounts with no bound chat.
   *
   * Owner check, trip-state check, the column write, the driver message, the
   * Administration bell and the audit all live here so the two entries can never
   * drift apart. Telegram-only concerns (chat identity, the tapped card) stay in
   * handleRequesterDelay.
   */
  async applyRequesterDelay(
    requestId: string,
    minutes: number,
    actor: { userId: string; username: string },
    source: 'web' | 'telegram',
  ): Promise<{ until: Date; docNumber: string; requesterName: string }> {
    const tpl = await this.driverTemplates();
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 120) {
      throw new BadRequestException('A requester wait must be between 1 and 120 minutes');
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        driver: true,
        request: {
          select: {
            id: true,
            docNumber: true,
            status: true,
            requesterId: true,
            requester: { select: { fullName: true } },
          },
        },
      },
    });
    if (!a) throw new NotFoundException('This request has no car assignment');
    // who may speak for the trip: the requester, and nobody else. The eta
    // endpoint learned this the hard way (a finance account could set someone
    // else's ETA), so the rule lives in the service, not in the controller.
    if (a.request.requesterId !== actor.userId) {
      throw new ForbiddenException('Only the requester can report this trip’s delay');
    }
    if (a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS') {
      throw new BadRequestException(
        a.releasedAt
          ? 'The booking was released — a delay can no longer be recorded; re-assign the car first'
          : 'The trip is already closed — a delay can no longer be recorded',
      );
    }
    // somebody is only kept waiting by a car that is actually there: the Ready
    // tap alone only arms the odometer capture and sends no requester card, so
    // a delay can only be reported after the start odometer (photo + number) is
    // accepted and the Ready stage is stamped (driverArrivedAt).
    if (!a.driverArrivedAt) {
      throw new BadRequestException('The car has not arrived yet — a delay can only be reported once the driver is there');
    }
    // same base as every other minutes ETA path (admin ETA, driver Delay,
    // requester return ETA): the wait already on the row if it is still
    // ahead, otherwise now — never backwards from a promise already half
    // spent. A repeat tap therefore stacks on the pending wait instead of
    // resetting the clock to now + minutes and SHORTENING the hold below
    // what the driver was already told.
    const now = new Date();
    const currentWait = a.requesterDelayUntil ? new Date(a.requesterDelayUntil) : null;
    const stacking = !!(currentWait && currentWait > now);
    const base = stacking ? currentWait! : now;
    const until = new Date(base.getTime() + minutes * 60_000);
    // Asked time = the FIRST tap of this wait. A stacked repeat tap keeps the
    // original ask: its until grew, so until − minutes would land INSIDE
    // the wait and read later than the real first ask. Only a fresh wait (no
    // pending until still ahead) resets the ask to now.
    const prevAsked = (a as { requesterDelayAskedAt?: Date | string | null }).requesterDelayAskedAt;
    const askedAt = stacking && prevAsked ? new Date(prevAsked) : now;
    // Phase 6 (Q5): total wait across stacked taps is capped at 120 minutes.
    // Refuse further requester taps; Administration can approve more with a reason.
    const totalWaitMinutes = Math.round((until.getTime() - askedAt.getTime()) / 60_000);
    if (totalWaitMinutes > 120) {
      await this.notifyAdminWaitCap(a.id, a.request.id, a.request.docNumber, minutes).catch(() => undefined);
      throw new BadRequestException(
        'Total requester wait cannot exceed 120 minutes — Administration approval with a reason is required',
      );
    }
    const doc = a.request.docNumber;
    // PERSIST the wait — a chat message alone is forgettable: the Car Panel kept
    // showing the car free and the next trip could be dispatched into the
    // driver's wait. effectiveEnd() reads this column, so availability, assign,
    // reassign and the driver-clash guard all see the stretch.
    await this.prisma.carAssignment.update({
      where: { id: a.id },
      data: { requesterDelayUntil: until, requesterDelayMinutes: minutes, requesterDelayAskedAt: askedAt },
    });
    await syncLegForAssignment(this.prisma, a.id, { changeType: 'REQUESTER_DELAY' }).catch(() => undefined);
    const who = a.request.requester.fullName;
    // the driver is the one waiting in the car — tell them first
    if (a.driver?.telegramChatId) {
      const sent = await this.call<{ message_id?: number }>('sendMessage', {
        chat_id: a.driver.telegramChatId,
        text:
          fillTemplate(tpl.delayDriverTitle, { minutes, doc: escapeHtml(doc) }) + '\n' +
          fillTemplate(tpl.delayDriverBody, { who: escapeHtml(who), until: fmtTime(until) }),
        parse_mode: 'HTML',
        // the driver is parked and waiting — the only person who can see that the
        // requester never turned up (spec 6.1). Administration decides what follows.
        reply_markup: {
          inline_keyboard: [[{ text: tpl.btnRequesterNoShow, callback_data: `drvnoshow:${a.id}` }]],
        },
      }).catch(() => undefined);
      if (sent?.message_id) {
        await this.trackDriverNotice(a.driver.telegramChatId, a.id, sent.message_id, 'DELAY');
      }
      // …and the trip card itself gains the ✅ Requester ရောက်ပြီ row — the wait
      // is the only state that offers it (assignmentKeyboard), so the card has
      // to be repainted the moment the ask lands, not at the next stage tap.
      await this.sendAssignment(a.id, true).catch(() => undefined);
    }
    // …then Administration (bell + Telegram where bound)
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
    if (adminIds.length) {
      await this.prisma.notification
        .createMany({
          data: adminIds.map((userId) => ({
            userId,
            type: 'CAR_ETA_SET' as const,
            title: fillTemplate(tpl.etaLateTitle, { minutes, doc }),
            body: fillTemplate(tpl.etaLateBody, { who, minutes }) + ' (until ' + fmtTime(until) + ').',
            link: `/requests/${a.request.id}`,
            requestId: a.request.id,
          })),
        })
        .catch(() => undefined);
      for (const userId of adminIds) {
        await this.mirrorToUser(
          userId,
          fillTemplate(tpl.etaLateTitle, { minutes, doc }),
          fillTemplate(tpl.etaLateBody, { who, minutes }),
          `/requests/${a.request.id}`,
          'CAR_ETA_SET',
        ).catch(() => undefined);
      }
    }
    await this.audit.log({
      action: 'CAR_REQUESTER_DELAY_REPORTED',
      module: 'CARS',
      recordId: a.request.id,
      username: actor.username,
      newValue: { minutes, until: until.toISOString(), askedAt: askedAt.toISOString(), source, docNumber: doc, persisted: 'carAssignment.requesterDelayUntil' },
    });
    try {
      this.events?.publish?.('assignment.updated', { requestId: a.request.id });
      this.events?.publish?.('request.updated', { requestId: a.request.id });
    } catch {
      /* SSE push is best-effort */
    }
    return { until, docNumber: doc, requesterName: who };
  }

  /** Phase 6: notify Administration (bell + Telegram card with +15/+30/+60 approve buttons) when a requester tap hits the cap. */
  private async notifyAdminWaitCap(assignmentId: string, requestId: string, docNumber: string, requestedMinutes: number): Promise<void> {
    const tpl = await this.driverTemplates();
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
    if (!adminIds.length) return;
    const title = fillTemplate(tpl.adminWaitCapTitle, { doc: docNumber });
    const body = fillTemplate(tpl.adminWaitCapBody, { minutes: requestedMinutes, doc: docNumber });
    await this.prisma.notification.createMany({
      data: adminIds.map((userId) => ({
        userId,
        type: 'CAR_ETA_SET' as const,
        title,
        body,
        link: `/requests/${requestId}`,
        requestId,
      })),
    }).catch(() => undefined);
    const findMany = (this.prisma.user as any)?.findMany;
    const users: any[] = typeof findMany === 'function'
      ? await findMany.call(this.prisma.user, {
          where: { id: { in: adminIds } },
          select: { id: true, telegramChatId: true },
        }).catch(() => [])
      : [];
    for (const u of users) {
      if (!u.telegramChatId) continue;
      await this.call('sendMessage', {
        chat_id: u.telegramChatId,
        text: title + '\n' + body,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[15, 30, 60].map((m) => ({
            text: fillTemplate(tpl.adminWaitCapButton, { minutes: m }),
            callback_data: `rwcap:${m}:${assignmentId}`,
          }))],
        },
      }).catch(() => undefined);
    }
  }

  /** Phase 6: Admin tapped an approval button — arm the next text as the mandatory reason. */
  private async handleAdminWaitCap(data: string, fromChatId: string, callbackId: string): Promise<void> {
    const tpl = await this.driverTemplates();
    const [, minutesRaw, assignmentId] = data.split(':');
    const minutes = Number(minutesRaw);
    if (!assignmentId || !Number.isFinite(minutes) || minutes <= 0) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastInvalidRequest });
      return;
    }
    const user = await this.prisma.user.findFirst({
      where: { telegramChatId: fromChatId },
      select: { id: true, username: true, fullName: true },
    }).catch(() => null);
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
    if (!user || !adminIds.includes(user.id)) {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastNoPermission });
      return;
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        releasedAt: true,
        driverBackAtOfficeAt: true,
        request: { select: { id: true, docNumber: true, status: true } },
      },
    }).catch(() => null);
    if (!a || a.releasedAt || a.driverBackAtOfficeAt || a.request?.status !== 'IN_PROGRESS') {
      await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastTripFinishedDelay });
      return;
    }
    this.pendingAdminWait.set(fromChatId, {
      requestId: a.request.id,
      minutes,
      actorId: user.id,
      username: user.username ?? user.fullName ?? 'admin',
      at: Date.now(),
    });
    setTimeout(() => this.pendingAdminWait.delete(fromChatId), 10 * 60_000).unref?.();
    await this.call('sendMessage', {
      chat_id: fromChatId,
      text: fillTemplate(tpl.adminWaitReasonPrompt, { doc: a.request.docNumber, minutes }),
      parse_mode: 'HTML',
    }).catch(() => undefined);
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text: tpl.toastEnterTime });
  }

  /**
   * Phase 6 (Q5): Administration approval path for the 120-minute requester wait
   * cap. Mandatory reason + audit; extends the pending wait beyond the cap and
   * tells the driver, requester and Administration.
   */
  async extendRequesterWaitByAdmin(
    requestId: string,
    minutes: number,
    reason: string,
    actor: { userId: string; username: string },
  ): Promise<{ until: Date; docNumber: string; minutes: number }> {
    const tpl = await this.driverTemplates();
    const note = typeof reason === 'string' ? reason.trim() : '';
    if (!note) throw new BadRequestException('reason is required to extend the requester wait');
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 480) {
      throw new BadRequestException('An Administration wait extension must be between 1 and 480 minutes');
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        driver: { select: { id: true, name: true, telegramChatId: true } },
        request: {
          select: {
            id: true,
            docNumber: true,
            status: true,
            requesterId: true,
            requester: { select: { fullName: true, telegramChatId: true } },
          },
        },
      },
    });
    if (!a) throw new NotFoundException('This request has no car assignment');
    if (a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS') {
      throw new BadRequestException('The trip is already closed — the requester wait can no longer be extended');
    }
    if (!a.driverArrivedAt) {
      throw new BadRequestException('The car has not arrived yet — a wait can only be extended once the driver is there');
    }
    const now = new Date();
    const currentWait = a.requesterDelayUntil ? new Date(a.requesterDelayUntil) : null;
    const base = currentWait && currentWait > now ? currentWait : now;
    const until = new Date(base.getTime() + minutes * 60_000);
    const prevAsked = (a as { requesterDelayAskedAt?: Date | string | null }).requesterDelayAskedAt;
    const askedAt = prevAsked ? new Date(prevAsked) : now;
    const previousUntil = currentWait;
    await this.prisma.carAssignment.update({
      where: { id: a.id },
      data: { requesterDelayUntil: until, requesterDelayMinutes: Math.round((until.getTime() - askedAt.getTime()) / 60_000), requesterDelayAskedAt: askedAt },
    });
    await syncLegForAssignment(this.prisma, a.id, { changeType: 'REQUESTER_DELAY_ADMIN_EXTEND' }).catch(() => undefined);
    const doc = a.request.docNumber;
    const who = a.request.requester.fullName;
    if (a.driver?.telegramChatId) {
      await this.call('sendMessage', {
        chat_id: a.driver.telegramChatId,
        text:
          fillTemplate(tpl.delayDriverTitle, { minutes, doc: escapeHtml(doc) }) + '\n' +
          fillTemplate(tpl.delayDriverBody, { who: escapeHtml(who), until: fmtTime(until) }),
        parse_mode: 'HTML',
      }).catch(() => undefined);
      await this.sendAssignment(a.id, true).catch(() => undefined);
    }
    if (a.request.requester?.telegramChatId) {
      await this.call('sendMessage', {
        chat_id: a.request.requester.telegramChatId,
        text: fillTemplate(tpl.requesterDelayConfirmText, { doc: escapeHtml(doc), minutes, until: fmtTime(until) }),
        parse_mode: 'HTML',
      }).catch(() => undefined);
    }
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
    if (adminIds.length) {
      await this.prisma.notification.createMany({
        data: adminIds.map((userId) => ({
          userId,
          type: 'CAR_ETA_SET' as const,
          title: fillTemplate(tpl.etaLateTitle, { minutes, doc }),
          body: fillTemplate(tpl.adminWaitExtendedBody, { reason: note, until: fmtTime(until) }),
          link: `/requests/${a.request.id}`,
          requestId: a.request.id,
        })),
      }).catch(() => undefined);
    }
    await this.audit.log({
      action: 'CAR_REQUESTER_WAIT_ADMIN_EXTENDED',
      module: 'CARS',
      recordId: a.request.id,
      username: actor.username,
      oldValue: { requesterDelayUntil: previousUntil },
      newValue: { minutes, until: until.toISOString(), reason: note, docNumber: doc },
    });
    try {
      this.events?.publish?.('assignment.updated', { requestId: a.request.id });
      this.events?.publish?.('request.updated', { requestId: a.request.id });
    } catch {
      /* SSE push is best-effort */
    }
    return { until, docNumber: doc, minutes };
  }

  /**
   * ⏰ "The car will come back later" — the REQUESTER's own return ETA, from the
   * web (POST /cars/requests/:id/requester-eta) and from their Telegram trip card
   * (reta:* taps / a typed time).
   *
   * Same owner check and the same live-trip rules as applyRequesterDelay, plus
   * one of its own: the booking must be IN_PROGRESS with the trip STARTED (an ETA
   * means the car is on the road) and the new time may only reach FORWARD — past
   * now, past the planned end and past whatever ETA is already on the row. The
   * driver learns on Telegram, every cars.assign holder gets the bell, the audit
   * records who moved it and from which entry.
   */
  async applyRequesterEta(
    requestId: string,
    data: { minutes?: number; eta?: string },
    actor: { userId: string; username: string },
    source: 'web' | 'telegram',
    opts?: { adminConfirm?: boolean; reason?: string },
  ): Promise<{ estimatedReturnAt: Date; docNumber: string; requesterName: string }> {
    const tpl = await this.driverTemplates();
    const adminReason = typeof opts?.reason === 'string' ? opts.reason.trim() : '';
    if (opts?.adminConfirm && !adminReason) {
      throw new BadRequestException('reason is required to confirm a clashing return ETA');
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        driver: { select: { id: true, name: true, telegramChatId: true } },
        trip: { select: { status: true } },
        carRequest: { select: { endDate: true, sharedTripId: true } },
        request: {
          select: {
            id: true,
            docNumber: true,
            status: true,
            requesterId: true,
            requester: { select: { fullName: true } },
          },
        },
      },
    });
    if (!a || !a.request) throw new NotFoundException('This request has no car assignment');
    // who may speak for the trip: the requester, and nobody else (an admin edit
    // of the ETA goes through the cars.assign endpoint, or the guarded clash-confirm
    // endpoint which passes adminConfirm: true)
    if (!opts?.adminConfirm && a.request.requesterId !== actor.userId) {
      throw new ForbiddenException('Only the requester can change this trip’s return ETA');
    }
    if (a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS') {
      throw new BadRequestException('The trip is already closed — a return ETA can no longer be changed');
    }
    if (a.trip?.status !== 'STARTED') {
      throw new BadRequestException('The trip has not started yet — a return ETA can only be set once the car is on the road');
    }
    const now = new Date();
    const planned = a.carRequest ? new Date(a.carRequest.endDate) : now;
    const previous = a.estimatedReturnAt ? new Date(a.estimatedReturnAt) : null;
    // Shared trip: the return time is one physical fact; use the latest ETA
    // already recorded on any active member as the forward-only base.
    const sharedGroup = (a.carRequest as any)?.sharedTripId ?? null;
    const sharedMembers = sharedGroup
      ? await this.sharedGroupAssignmentsFor(a as any)
      : [];
    const sharedEtas = sharedMembers
      .map((m: any) => (m.estimatedReturnAt ? new Date(m.estimatedReturnAt) : null))
      .filter((d: Date | null): d is Date => !!d && !Number.isNaN(d.getTime()));
    const groupPrevious = [...(previous ? [previous] : []), ...sharedEtas].reduce<Date | null>((max, d) => (!max || d > max ? d : max), null);
    // only extend. Quick buttons (+30 / +60 / +120) move forward FROM the
    // current ETA — the ETA already on the row if set, otherwise the planned
    // end — but never from the past: if the trip already ran past its current
    // ETA the base is now, so a tap extends instead of tripping the guard.
    // An absolute clock time (typed "15:30") is taken as given and must still
    // land after now, the plan and any earlier ETA.
    const base = [now, planned, ...(groupPrevious ? [groupPrevious] : [])].reduce((x, y) => (y > x ? y : x));
    let eta: Date;
    if (data.eta) {
      eta = new Date(data.eta);
    } else if (Number.isFinite(data.minutes) && (data.minutes as number) > 0) {
      eta = new Date(base.getTime() + (data.minutes as number) * 60_000);
    } else {
      throw new BadRequestException('Provide minutes (> 0) or an eta timestamp');
    }
    if (Number.isNaN(eta.getTime())) throw new BadRequestException('Invalid eta timestamp');
    if (eta.getTime() <= base.getTime()) {
      throw new BadRequestException(
        `A return ETA can only reach forward — it must land after ${fmtTime(base)}`,
      );
    }
    const cap = new Date(now.getTime() + 72 * 3600_000);
    if (eta > cap) throw new BadRequestException('ETA cannot be more than 72 hours ahead');
    // B-C4: extending the ETA must not collide with the car/driver's next trip.
    let nextClash: string | null = null;
    if (typeof (this.prisma.carAssignment as { findMany?: unknown })?.findMany === 'function') {
      const others = await this.prisma.carAssignment
        .findMany({
          where: {
            id: { not: a.id },
            releasedAt: null,
            driverBackAtOfficeAt: null,
            OR: [
              { vehicleId: a.vehicleId },
              ...(a.driverId ? [{ driverId: a.driverId }] : []),
            ],
            request: { status: 'IN_PROGRESS' },
          },
          select: {
            estimatedReturnAt: true,
            requesterDelayUntil: true,
            request: {
              select: {
                status: true,
                docNumber: true,
                carRequest: { select: { startDate: true, endDate: true, sharedTripId: true } },
              },
            },
          },
        })
        .catch(() => [] as any[]);
      for (const c of others) {
        // shared-trip partners are ONE physical ride, not a rival next trip
        if (sharedGroup && c.request?.carRequest?.sharedTripId === sharedGroup) continue;
        const win = carBookingWindow(c);
        if (win && win.start < eta && win.end > now) {
          nextClash = c.request?.docNumber ?? 'the next trip';
          break;
        }
      }
    }
    // Phase 6 (Q5/Q11): also run the shared checkWindowConflicts preview so a
    // booking-window clash (even without a matching active assignment row) is
    // caught; the requester cannot bypass it, Administration must confirm.
    if (this.windowConflictRef?.checkWindowConflicts) {
      const conflicts = await this.windowConflictRef
        .checkWindowConflicts(now.toISOString(), eta.toISOString())
        .then((r) => r?.conflicts ?? [])
        .catch(() => [] as any[]);
      const ownDoc = a.request.docNumber;
      const groupDocs = new Set<string>([
        ownDoc,
        ...sharedMembers.map((m: any) => m?.request?.docNumber).filter(Boolean),
      ]);
      const groupReqIds = new Set<string>([
        a.request.id,
        a.requestId,
        ...sharedMembers.map((m: any) => m?.request?.id ?? m?.requestId).filter(Boolean),
      ]);
      for (const c of conflicts) {
        const doc = c?.request?.docNumber ?? c?.requestId ?? null;
        if (!doc || doc === ownDoc || groupDocs.has(String(doc)) || (c?.requestId && groupReqIds.has(String(c.requestId))) || String(c?.requestId ?? '').startsWith('BLOCKED')) continue;
        nextClash = nextClash ?? String(doc);
        break;
      }
    }
    if (nextClash && !opts?.adminConfirm) {
      const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
      if (adminIds.length) {
        await this.prisma.notification
          .createMany({
            data: adminIds.map((userId) => ({
              userId,
              type: 'CAR_ETA_SET' as const,
              title: fillTemplate(tpl.etaMovedTitle, { doc: a.request!.docNumber }),
              body: fillTemplate(tpl.etaClashAdminBody, { eta: fmtTime(eta), doc: nextClash }),
              link: `/requests/${a.request!.id}`,
              requestId: a.request!.id,
            })),
          })
          .catch(() => undefined);
      }
      throw new ConflictException(
        `The return ETA would overlap the next trip (${nextClash}) — Administration must confirm it first`,
      );
    }
    const sharedIds = sharedMembers.length > 1
      ? [...new Set([a.id, ...sharedMembers.map((m: any) => m.id).filter(Boolean)])]
      : [a.id];
    for (const id of sharedIds) {
      await this.prisma.carAssignment.update({ where: { id }, data: { estimatedReturnAt: eta } });
      await syncLegForAssignment(this.prisma, id, { changeType: 'REQUESTER_ETA' }).catch(() => undefined);
    }
    const doc = a.request.docNumber;
    const who = a.request.requester.fullName;
    const until = eta;
    // the driver is the one on the road — tell them first, then repaint their card
    if (a.driver?.telegramChatId) {
      await this.call('sendMessage', {
        chat_id: a.driver.telegramChatId,
        text:
          fillTemplate(tpl.etaDriverMovedTitle, { doc: escapeHtml(doc) }) + '\n' +
          fillTemplate(tpl.etaDriverMovedBody, { who: escapeHtml(who), until: fmtTime(until) }),
        parse_mode: 'HTML',
      }).catch(() => undefined);
      await this.sendAssignment(a.id, true).catch(() => undefined);
      if (sharedIds.length > 1) await this.repaintDriverCards(a.id).catch(() => undefined);
    }
    // …then Administration (bell + Telegram where bound)
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
    if (adminIds.length) {
      await this.prisma.notification
        .createMany({
          data: adminIds.map((userId) => ({
            userId,
            type: 'CAR_ETA_SET' as const,
            title: fillTemplate(tpl.etaMovedTitle, { doc }),
            body: fillTemplate(tpl.etaMovedBody, { who, until: fmtTime(until) }) + ' The car stays blocked until then or Back at Office.',
            link: `/requests/${a.request!.id}`,
            requestId: a.request!.id,
          })),
        })
        .catch(() => undefined);
      for (const userId of adminIds) {
        await this.mirrorToUser(
          userId,
          fillTemplate(tpl.etaMovedTitle, { doc }),
          fillTemplate(tpl.etaMovedBody, { who, until: fmtTime(until) }),
          `/requests/${a.request!.id}`,
          'CAR_ETA_SET',
        ).catch(() => undefined);
      }
    }
    // Shared trip: the partner requester(s) must see the same moved ETA too.
    if (sharedIds.length > 1) {
      const notified = new Set<string>(adminIds);
      for (const m of sharedMembers) {
        const uid = m?.request?.requesterId;
        if (!uid || uid === a.request.requesterId || notified.has(uid)) continue;
        notified.add(uid);
        const mDoc = m.request?.docNumber ?? doc;
        const mReqId = m.request?.id ?? m.requestId ?? a.request.id;
        const mTitle = fillTemplate(tpl.etaMovedTitle, { doc: mDoc });
        const mBody = fillTemplate(tpl.etaMovedBody, { who, until: fmtTime(until) }) + ' The car stays blocked until then or Back at Office.';
        await this.prisma.notification.create({ data: { userId: uid, type: 'CAR_ETA_SET' as const, title: mTitle, body: mBody, link: `/requests/${mReqId}`, requestId: mReqId } }).catch(() => undefined);
        await this.mirrorToUser(uid, mTitle, mBody, `/requests/${mReqId}`, 'CAR_ETA_SET').catch(() => undefined);
      }
    }
    await this.audit.log({
      action: 'CAR_REQUESTER_ETA_SET',
      module: 'CARS',
      recordId: a.request.id,
      username: actor.username,
      oldValue: { estimatedReturnAt: previous, plan: planned },
      newValue: {
        estimatedReturnAt: until.toISOString(),
        minutes: data.minutes ?? null,
        source,
        docNumber: doc,
        ...(sharedIds.length > 1 ? { sharedTripId: (a.carRequest as any)?.sharedTripId ?? null, appliedToRequests: sharedMembers.map((m: any) => m.request?.docNumber).filter(Boolean) } : {}),
        ...(nextClash && opts?.adminConfirm ? { adminConfirmedClash: nextClash, reason: adminReason } : {}),
      },
    });
    try {
      const eventIds = new Set<string>([a.request.id]);
      for (const m of sharedMembers) if (m?.requestId) eventIds.add(m.requestId);
      for (const rid of eventIds) {
        this.events?.publish?.('assignment.updated', { requestId: rid });
        this.events?.publish?.('request.updated', { requestId: rid });
      }
    } catch {
      /* SSE push is best-effort */
    }
    return { estimatedReturnAt: until, docNumber: doc, requesterName: who };
  }

  /** Raw HTML message with an arbitrary keyboard — used by the Telegram-approval flow. */
  /** message_id of the most recent successful sendMessage via sendRaw/call —
   *  lets the /car form track its live card without exposing call(). */
  lastSentMessageId?: number;

  /** Plan §16.8 — clean tracked driver-chat messages with bounded retries. */
  private async cleanupDriverChatMessages(
    chatId: string,
    items: CleanupBatchItem[],
    opts: { maxAttempts?: number; retryDelayMs?: number } = {},
  ): Promise<DriverMessageCleanupOutcome[]> {
    const api = await this.driverCleanupApi();
    if (!api) {
      return items.map((it) => ({
        chatId,
        messageId: it.messageId,
        kind: it.kind,
        status: 'FAILED' as const,
        // disabled is a temporary config state — retry once the bot is enabled
        retryable: true,
        error: 'Telegram integration is disabled',
      }));
    }
    return cleanupDriverMessages(api, chatId, items, opts);
  }

  /** §16.4 — archive a row recorded only when the cleanup outcome was ARCHIVED. */
  private async archiveIfArchived(
    row: any,
    outcome: { status: string; archivedVia?: string | null },
    fallback: { chatId?: string; assignmentId?: string | null; legStage?: string | null } = {},
  ): Promise<void> {
    if (outcome.status !== 'ARCHIVED') return;
    await this.archiveBotPrompt({
      chatId: String(row.chatId ?? fallback.chatId ?? ''),
      messageId: row.messageId,
      assignmentId: row.assignmentId ?? fallback.assignmentId ?? null,
      legStage: row.legStage ?? fallback.legStage ?? null,
      role: row.role,
      state: row.state,
      archivedVia: outcome.archivedVia,
    });
  }

  /** §16.4 — persist a record when an old bot prompt is archived in place. */
  private async archiveBotPrompt(input: {
    chatId: string;
    messageId: number | string;
    assignmentId?: string | null;
    legStage?: string | null;
    role?: string | null;
    state?: string | null;
    archivedVia?: string | null;
  }): Promise<void> {
    try {
      const db = (this.prisma as any).carBotPromptArchive;
      if (!db?.upsert) return;
      const chatId = String(input.chatId);
      const messageId = Number(input.messageId);
      const role = String(input.role || 'BOT');
      if (!chatId || !Number.isFinite(messageId)) return;
      await db.upsert({
        where: { chatId_messageId_role: { chatId, messageId, role } },
        create: {
          chatId,
          messageId,
          assignmentId: input.assignmentId ?? null,
          legStage: input.legStage ?? null,
          role,
          state: input.state ?? null,
          archivedVia: input.archivedVia ?? null,
          note: 'old bot prompt archived in place (>48h)',
        },
        update: {
          archivedVia: input.archivedVia ?? null,
          state: input.state ?? null,
          archivedAt: new Date(),
        },
      });
    } catch { /* archive record is best-effort */ }
  }

  private async driverCleanupApi(): Promise<TelegramApiCall | null> {
    const { token, enabled } = await this.config();
    if (!token || !enabled) return null;
    return async (method, payload): Promise<TelegramApiResult> => {
      try {
        const res = await fetch(API(token, method), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        const json = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
        return { ok: !!json.ok, result: json.result, description: json.description };
      } catch (err) {
        return { ok: false, description: (err as Error).message, networkError: true };
      }
    };
  }

  async sendRaw(chatId: string, text: string, extra: Record<string, unknown> = {}): Promise<boolean> {
    const sent = await this.call<{ message_id?: number }>('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });
    if (!sent?.message_id) return false;
    this.lastSentMessageId = sent.message_id;
    return true;
  }

  /**
   * Plan §24.7 item 3 — send an Administration digest and track it as DIGEST,
   * so the cleanup cron removes it after the digest TTL (default 3h).
   */
  async sendRawDigest(chatId: string, text: string, digestType = 'ADMIN_DIGEST'): Promise<boolean> {
    const sent = await this.call<{ message_id?: number }>('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    if (!sent?.message_id) return false;
    this.lastSentMessageId = sent.message_id;
    await this.saveTrackedMessage({
      chatId,
      messageId: Number(sent.message_id),
      category: 'DIGEST',
      notificationType: digestType,
      requireAdmin: false,
    }).catch((e) => this.logger.warn(`telegram digest retention track failed: ${(e as Error).message}`));
    return true;
  }

  /** Send a raw HTML message and return its exact message_id (for tracked cards). */
  async sendRawReturningId(chatId: string, text: string, extra: Record<string, unknown> = {}): Promise<number | undefined> {
    const sent = await this.call<{ message_id?: number }>('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra });
    const id = sent?.message_id;
    if (id) this.lastSentMessageId = id;
    return id ?? undefined;
  }

  /** Raw Bot API caller with Telegram's error description (reuses the driver-cleanup helper). */
  async cleanupApi(): Promise<TelegramApiCall | null> {
    return this.driverCleanupApi();
  }

  /** §24.7 item 3 — DB accessor for the Admin Telegram retention tracker. */
  private trackedMessagesDb(): any {
    return (this.prisma as any).telegramTrackedMessage;
  }

  /** Effective Admin Telegram retention config from Settings (defaults 2h / 3h / keep). */
  async getMessageRetentionConfig(): Promise<MessageRetentionConfig> {
    try {
      const row = await this.prisma.systemSetting.findUnique({ where: { key: MESSAGE_RETENTION_KEY } });
      return normalizeMessageRetention(row?.value);
    } catch {
      return normalizeMessageRetention(null);
    }
  }

  /** Admin Telegram policy applies to Administration staff (cars.assign holders). */
  private async isCarAdminRecipient(userId: string): Promise<boolean> {
    try {
      const perms: any = this.permissions;
      if (!perms || typeof perms.usersWithPermissions !== 'function') return false;
      const ids = await perms.usersWithPermissions(['cars.assign']);
      return Array.isArray(ids) && ids.map(String).includes(String(userId));
    } catch {
      return false;
    }
  }

  /** Persist a sent Admin Telegram message with its policy category and TTL. */
  private async saveTrackedMessage(input: {
    chatId: string;
    messageId: number;
    userId?: string | null;
    category: RetentionCategory;
    notificationType?: string | null;
    requestId?: string | null;
    requireAdmin: boolean;
  }): Promise<void> {
    const db = this.trackedMessagesDb();
    if (!db?.upsert) return;
    if (!Number.isFinite(input.messageId) || input.messageId <= 0) return;
    if (input.requireAdmin && (!input.userId || !(await this.isCarAdminRecipient(input.userId)))) return;
    const cfg = await this.getMessageRetentionConfig();
    const ttl = retentionTtlMinutes(input.category, cfg);
    const deleteAfterAt = ttl > 0 ? new Date(Date.now() + ttl * 60_000) : null;
    const data = {
      chatId: input.chatId,
      messageId: input.messageId,
      userId: input.userId ?? null,
      category: input.category,
      notificationType: input.notificationType ?? null,
      requestId: input.requestId ?? null,
      ttlMinutes: ttl > 0 ? ttl : null,
      deleteAfterAt,
    };
    await db.upsert({
      where: { chatId_messageId: { chatId: input.chatId, messageId: input.messageId } },
      create: { ...data, cleanupStatus: null },
      update: { ...data, cleanupStatus: null, cleanupAttemptedAt: null, deletedAt: null, lastError: null },
    });
  }

  /**
   * Plan §24.7 item 3 — cleanup sweep for expired Admin Telegram messages.
   * Deletes only tracked rows whose deleteAfterAt is due; ACTION alerts have
   * no deleteAfterAt by default and are never selected. Messages older than
   * 48h are skipped (Bot API limit). In-app rows and audit logs are untouched.
   */
  async sweepMirrorMessageRetention(
    now: Date = new Date(),
    opts: { limit?: number; retryAfterMs?: number } = {},
  ): Promise<{ checked: number; deleted: number; failed: number; skipped: number }> {
    const result = { checked: 0, deleted: 0, failed: 0, skipped: 0 };
    const db = this.trackedMessagesDb();
    if (!db?.findMany) return result;
    const retryCutoff = new Date(now.getTime() - (opts.retryAfterMs ?? 10 * 60_000));
    let rows: any[] = [];
    try {
      rows = await db.findMany({
        where: {
          deleteAfterAt: { not: null, lte: now },
          OR: [
            { cleanupStatus: null },
            { cleanupStatus: 'FAILED', cleanupAttemptedAt: { lt: retryCutoff } },
          ],
        },
        orderBy: { deleteAfterAt: 'asc' },
        take: opts.limit ?? 50,
      });
    } catch (e) {
      this.logger.warn(`telegram retention query failed: ${(e as Error).message}`);
      return result;
    }
    if (!Array.isArray(rows) || rows.length === 0) return result;
    const api = await this.cleanupApi();
    if (!api) {
      this.logger.log('telegram retention sweep skipped: Telegram integration is disabled');
      return result;
    }
    const ageCutoff = now.getTime() - TELEGRAM_DELETE_AGE_LIMIT_MS;
    for (const row of rows) {
      result.checked++;
      const createdAt = row.createdAt ? new Date(row.createdAt) : null;
      if (createdAt && Number.isFinite(createdAt.getTime()) && createdAt.getTime() < ageCutoff) {
        await db.update({
          where: { id: row.id },
          data: {
            cleanupStatus: 'SKIPPED_AGE',
            cleanupAttemptedAt: now,
            lastError: 'older than 48h — Telegram Bot API cannot delete',
          },
        }).catch(() => undefined);
        result.skipped++;
        this.logger.log(`telegram retention skipped age ${row.category} type=${row.notificationType ?? '-'} chat=${row.chatId} messageId=${row.messageId}`);
        continue;
      }
      const response = await api('deleteMessage', { chat_id: row.chatId, message_id: row.messageId });
      const description = String(response?.description ?? '');
      const ok = !!response?.ok;
      const notFound = /message to delete not found|message not found/i.test(description);
      const ageLimit = /can['’]?t be deleted|can not be deleted/i.test(description);
      if (ok || notFound) {
        await db.update({
          where: { id: row.id },
          data: {
            cleanupStatus: ok ? 'DELETED' : 'NOT_FOUND',
            cleanupAttemptedAt: now,
            deletedAt: now,
            lastError: null,
          },
        }).catch(() => undefined);
        result.deleted++;
        this.logger.log(`telegram retention deleted ${row.category} type=${row.notificationType ?? '-'} chat=${row.chatId} messageId=${row.messageId} status=${ok ? 'DELETED' : 'NOT_FOUND'}`);
      } else if (ageLimit) {
        await db.update({
          where: { id: row.id },
          data: {
            cleanupStatus: 'SKIPPED_AGE',
            cleanupAttemptedAt: now,
            lastError: description || 'Telegram refused deletion (older than 48h)',
          },
        }).catch(() => undefined);
        result.skipped++;
        this.logger.log(`telegram retention skipped age ${row.category} type=${row.notificationType ?? '-'} chat=${row.chatId} messageId=${row.messageId}`);
      } else {
        await db.update({
          where: { id: row.id },
          data: {
            cleanupStatus: 'FAILED',
            cleanupAttemptedAt: now,
            lastError: description || (response?.networkError ? 'network error' : 'Telegram deleteMessage failed'),
          },
        }).catch(() => undefined);
        result.failed++;
        this.logger.log(`telegram retention failed ${row.category} type=${row.notificationType ?? '-'} chat=${row.chatId} messageId=${row.messageId} error=${description || 'unknown'}`);
      }
    }
    if (result.deleted || result.failed || result.skipped) {
      this.logger.log(`telegram retention sweep: checked=${result.checked} deleted=${result.deleted} failed=${result.failed} skipped=${result.skipped}`);
    }
    return result;
  }

  /**
   * Plan §24.7 item 3 follow-up — delete tracked Admin INFO mirrors as soon as
   * their event is resolved (for example "Ready to assign" after assignment),
   * without waiting for the normal TTL. Only rows for this request, in INFO
   * category and the selected notification types are brought forward; ACTION
   * alerts and other requests keep their normal retention policy.
   */
  async resolveMirrorMessages(input: {
    requestId: string;
    notificationTypes?: string[];
    now?: Date;
  }): Promise<{ matched: number; checked: number; deleted: number; failed: number; skipped: number }> {
    const result = { matched: 0, checked: 0, deleted: 0, failed: 0, skipped: 0 };
    const db = this.trackedMessagesDb();
    if (!db?.updateMany) return result;
    const requestId = String(input?.requestId ?? '').trim();
    if (!requestId) return result;
    const types = (input.notificationTypes ?? ['APPROVED'])
      .map((t) => String(t ?? '').trim())
      .filter(Boolean);
    if (types.length === 0) return result;
    const now = input.now ?? new Date();
    try {
      const res = await db.updateMany({
        where: {
          requestId,
          notificationType: { in: types },
          category: 'INFO',
          cleanupStatus: null,
          OR: [{ deleteAfterAt: null }, { deleteAfterAt: { gt: now } }],
        },
        data: { deleteAfterAt: now },
      });
      result.matched = Number(res?.count ?? 0);
    } catch (e) {
      this.logger.warn(`telegram retention resolve query failed: ${(e as Error).message}`);
      return result;
    }
    if (result.matched === 0) return result;
    const sweep = await this.sweepMirrorMessageRetention(now, { limit: Math.max(50, result.matched) });
    Object.assign(result, sweep);
    this.logger.log(
      `telegram retention resolved request=${requestId} types=${types.join(',')} matched=${result.matched} deleted=${result.deleted} failed=${result.failed} skipped=${result.skipped}`,
    );
    return result;
  }

  /**
   * §24.7 item 3 follow-up — fire-and-forget cleanup for assign/cancel
   * responses and the expire cron. It returns immediately so Telegram latency
   * never blocks the HTTP response or the cron loop; failures stay in logs and
   * the row remains due for the next cleanup sweep.
   */
  resolveMirrorMessagesInBackground(input: {
    requestId: string;
    notificationTypes?: string[];
  }): void {
    void this.resolveMirrorMessages(input).catch((e) =>
      this.logger.warn(`telegram retention background resolve failed: ${(e as Error).message}`),
    );
  }

  /**
   * Send up to 10 local image files as ONE Telegram photo album (sendMediaGroup,
   * multipart upload) — announcement photos arrive as real viewable photos, not
   * links. Caption rides on the first item. Silent no-op when disabled/unbound;
   * never throws (notifications must not break on Telegram hiccups).
   */
  async sendPhotoAlbum(chatId: string, files: string[], caption = ''): Promise<Array<{ message_id: number }> | null> {
    const paths = files
      .filter((p) => p && fs.existsSync(p) && fs.statSync(p).size <= 5 * 1024 * 1024)
      .slice(0, 10);
    if (paths.length === 0) return null;
    const { token, enabled } = await this.config();
    if (!token || !enabled) return null;
    try {
      if (paths.length === 1) {
        const one = await this.uploadMedia('sendPhoto', chatId, paths[0], caption ? { caption, parse_mode: 'HTML' } : {});
        return one ? [one] : null;
      }
      const fd = new FormData();
      fd.append('chat_id', chatId);
      fd.append('media', JSON.stringify(paths.map((p, i) => ({
        type: 'photo',
        media: `attach://photo${i}`,
        ...(i === 0 && caption ? { caption, parse_mode: 'HTML' } : {}),
      }))));
      paths.forEach((p, i) => fd.append(`photo${i}`, new Blob([fs.readFileSync(p)]), path.basename(p)));
      const res = await fetch(API(token, 'sendMediaGroup'), { method: 'POST', body: fd });
      const json = (await res.json()) as { ok: boolean; result?: Array<{ message_id: number }>; description?: string };
      if (!json.ok) {
        this.logger.warn(`Telegram sendMediaGroup failed: ${json.description ?? res.status}`);
        return null;
      }
      return json.result ?? null;
    } catch (err) {
      this.logger.warn(`Telegram sendMediaGroup error: ${(err as Error).message}`);
      return null;
    }
  }

  /**
   * Announcement card — IMPORTANT+ notices get a ✓ Acknowledge button right in
   * the chat (callback `anack:<id>`); NORMAL ones just get the album + text.
   * Only called for users in the audience, after the photo album.
   */
  async sendAnnouncementCard(
    chatId: string,
    a: { id: string; code: string | null; title: string; priority: string; requiresAck: boolean },
    body: string,
  ): Promise<{ message_id: number } | null> {
    const tpl = await this.driverTemplates();
    const label = a.priority === 'NORMAL' ? tpl.announcementDefaultLabel : a.priority;
    const lines = [
      fillTemplate(tpl.announcementCardHeading, {
        emoji: a.priority === 'NORMAL' ? '📢' : '🚨',
        label: escapeHtml(label),
        title: escapeHtml(a.title),
      }),
      // code is claimed before the card is sent; the guard only keeps a
      // future caller from printing an empty tag line.
      ...(a.code ? [fillTemplate(tpl.announcementCodeLine, { code: escapeHtml(a.code) })] : []),
    ];
    if (body) lines.push(escapeHtml(body));
    const { webUrl } = await this.webUrl();
    const openRow = webUrl ? [{ text: tpl.openInAmsButton, url: `${webUrl.replace(/\/$/, '')}/announcements` }] : [];
    const rows = a.requiresAck
      ? [[{ text: tpl.announcementAckButton, callback_data: `anack:${a.id}` }], openRow]
      : [openRow];
    const res = await this.call<{ message_id?: number }>('sendMessage', {
      chat_id: chatId,
      text: lines.join('\n'),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: rows.filter((r) => r.length > 0) },
    });
    // the id lets a Reply in the chat be matched back to this exact announcement
    // (plan §5 / P3) — null means Telegram did not accept the message
    return res && typeof res.message_id === 'number' ? { message_id: res.message_id } : null;
  }

  /** Upload one local file as a photo/document via multipart — never throws. */
  async uploadMedia(method: 'sendPhoto' | 'sendDocument', chatId: string, filePath: string, extra: Record<string, unknown> = {}): Promise<{ message_id: number } | null> {
    const { token, enabled } = await this.config();
    if (!token || !enabled) return null;
    if (!fs.existsSync(filePath)) return null;
    try {
      const fd = new FormData();
      fd.append('chat_id', chatId);
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null) fd.append(k, String(v));
      }
      fd.append(method === 'sendPhoto' ? 'photo' : 'document', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
      const res = await fetch(API(token, method), { method: 'POST', body: fd });
      const json = (await res.json()) as { ok: boolean; result?: { message_id: number }; description?: string };
      if (!json.ok) {
        this.logger.warn(`Telegram ${method} failed: ${json.description ?? res.status}`);
        return null;
      }
      return json.result ?? null;
    } catch (err) {
      this.logger.warn(`Telegram ${method} error: ${(err as Error).message}`);
      return null;
    }
  }

  /** Acknowledge a callback query (toast in the Telegram UI). */
  async answer(callbackId: string, text: string) {
    await this.call('answerCallbackQuery', { callback_query_id: callbackId, text });
  }

  /** Replace the message that carried the pressed button — paints the outcome stamp (and optionally a new keyboard). */
  async editCallbackMessage(
    chatId: string,
    callbackId: string,
    text: string,
    keyboard?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> },
  ) {
    // callback queries carry the message id — resolve it from the last poll update cache
    const msgId = this.callbackMessages.get(`${chatId}:${callbackId}`);
    if (!msgId) return;
    await this.editMessage(chatId, msgId, text, keyboard);
  }

  /** message_id that a recent callback belonged to (lookup without consuming) — for the reject conversation. */
  peekCallbackMessage(chatId: string, callbackId: string): number | undefined {
    return this.callbackMessages.get(`${chatId}:${callbackId}`);
  }

  /** Edit an arbitrary bot message by (chatId, messageId) — used by the reject conversation's later outcome stamp. */
  /** Edit a card message. Resolves true when the edit landed OR when Telegram
   *  reports "message is not modified" (the card already shows this content —
   *  callers treat that as success); false when the edit genuinely failed
   *  (message deleted, too old, network) so callers can fall back to sending. */
  async editMessage(
    chatId: string,
    messageId: number,
    text: string,
    // a markup row carries either a callback (our buttons) or a url ("Open in AMS")
    keyboard?: { inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>> },
  ): Promise<boolean> {
    const res = await this.call('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(keyboard ? { reply_markup: keyboard } : {}),
    }, { notModifiedIsOk: true });
    return res != null;
  }

  /** message_id per (chat, callback) seen in the poll loop — for editCallbackMessage. */
  private callbackMessages = new Map<string, number>();
  /** chatId → assignmentId armed for the two-tap "Back at Office — BOTH trips" confirm (30s TTL). */
  private pendingCombinedBack = new Map<string, string>();
  /** chatId → assignment armed for the ⏰ custom-ETA text entry (10 min TTL). */
  private pendingEtaCustom = new Map<string, { assignmentId: string; at: number }>();
  /** chat → Report Issue draft (location → photo → end odometer; 10 min TTL). */
  private pendingIssue = new Map<string, IssueDraft>();
  /** chat → Take Over draft (dashboard photo → handover odometer; 10 min TTL). */
  private pendingHandover = new Map<string, HandoverDraft>();
  /** chat → Old car return draft (dashboard photo → return odometer; 10 min TTL). */
  private pendingLegBack = new Map<string, LegBackDraft>();
  /** chats waiting to type a new return ETA for their own trip (reta custom) */
  private pendingRequesterEta = new Map<string, { assignmentId: string; at: number }>();
  /** Admin wait-cap approval: next text from this admin chat is the reason. */
  private pendingAdminWait = new Map<string, { requestId: string; minutes: number; actorId: string; username: string; at: number }>();
  /** How long an armed odometer capture waits for the kilo (see armOdo). */
  private static readonly ODO_TTL_MS = 3 * 60 * 60_000;
  /** 🛣️ odometer capture armed for this chat: waiting for the photo, then the kilo. */
  private pendingOdo = new Map<string, OdoPending>();
  /** Fallback confirm-claim lock for unit mocks without carAssignment.updateMany. */
  private odoClaimInFlight = new Set<string>();
  /** 📸 one media album (media_group_id) is handled once per chat for 10 minutes. */
  private seenMediaGroups = new Map<string, number>();
  /**
   * Hook wired by CarsModule: hand a photo that was just kept to the OCR reader.
   * Pure observer (shadow mode) — it never changes what gets recorded, and a
   * reader that throws is swallowed here.
   */
  odoPhotoRef?: { afterStore: (assignmentId: string, photo: { buffer: Buffer; size: number }) => void };

  /** Shared notification payload — text plus an optional "Open in AMS" deep link. */
  private async sendToChat(chatId: string, title: string, body?: string, link?: string) {
    const tpl = await this.driverTemplates();
    const lines = [`🔔 ${escapeHtml(title)}`];
    if (body) lines.push(escapeHtml(body));
    const { webUrl } = await this.webUrl();
    const keyboard = webUrl && link?.startsWith('/')
      ? { inline_keyboard: [[{ text: tpl.openInAmsButton, url: `${webUrl.replace(/\/$/, '')}${link}` }]] }
      : undefined;
    // Telegram's result (message_id) on success, null on failure/disabled —
    // callers must not treat "no throw" as proof the message was sent.
    // networkError separates a transport failure (fetch threw, Telegram never
    // answered) from an ok:false refusal, so callers can log them apart. It
    // is captured per send in this closure: mirrors run concurrently, so a
    // service-level flag set/reset here would cross-talk between them (one
    // mirror's network failure marking another's refusal, or vice versa).
    let networkError = false;
    const result = await this.call<{ message_id?: number }>(
      'sendMessage',
      {
        chat_id: chatId,
        text: lines.join('\n'),
        link_preview_options: { is_disabled: true },
        ...(keyboard ? { reply_markup: keyboard } : {}),
      },
      { onNetworkError: () => { networkError = true; } },
    );
    return result ? { result, networkError: false } : { result: null, networkError };
  }

  /** Optional public AMS URL for deep links (system setting telegram.web_url). */
  private async webUrl(): Promise<{ webUrl: string }> {
    try {
      const row = await this.prisma.systemSetting.findUnique({ where: { key: KEY_WEB_URL } });
      return { webUrl: row?.value ?? '' };
    } catch {
      return { webUrl: '' };
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type PrismaCarAssignment = {
  id: string;
  driverId: string | null;
  vehicleId: string;
  telegramMessageId: string | null;
  assignedById: string;
  assignedAt: Date;
  driverNotedAt: Date | null;
  driverArrivedAt: Date | null;
  driverBackAtOfficeAt: Date | null;
  driver: { id: string; name: string; telegramChatId: string | null } | null;
  vehicle?: { id: string; vehicleNo: string; brandModel: string } | null;
  carRequest?: { destination: string; pickupLocation: string | null; startDate: Date; endDate: Date; timeSlot: string; purpose: string | null; specialRequest?: string | null; passengers?: number | null } | null;
  request: {
    id: string;
    docNumber: string;
    requesterId: string;
    requester: { fullName: string; telegramChatId?: string | null; employee?: { phone: string | null } | null };
  };
};

function escapeHtml(s: string) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeMarkdown(s: string) {
  return s.replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, '\\$&');
}

function fmtDate(d: Date) {
  // verbose "29 Sept 2026" for announcement cards — explicit timeZone, TZ-safe
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Yangon' });
}

function fmtTime(d: Date) {
  // consolidated on the shared TZ-safe Yangon formatter (src/util/yangon-time.ts)
  return yangonClock(d);
}

/** Reuse AnnouncementsService targeting logic for the Telegram ack guard. */
export async function isAnnouncementTargeted(announcementsRef: any, announcementId: string, userId: string): Promise<boolean> {
  const svc = announcementsRef;
    if (!svc) return true; // unwired (tests) — permissive
    try {
      // one notice via findOneForMe, not listMine: listMine is capped
      // (take 50), so a targeted notice past the cap must still pass.
      await svc.findOneForMe(announcementId, { userId, username: 'telegram' });
      return true;
    } catch {
      return false;
    }
  }

/** "Back at Office": free the vehicle + driver immediately (also on re-assign paths). */
export async function freeVehicleAndDriver(prisma: any, assignmentId: string) {
    const a = await prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        vehicleId: true, driverId: true, estimatedReturnAt: true,
        carRequest: { select: { sharedTripId: true } },
      },
    });
    if (!a) return;
    // Another LIVE assignment may still hold this car or driver — a stale driver
    // card (its request was released and the car re-assigned to someone else)
    // must not hand that trip's vehicle back to the pool. Convoy members of the
    // SAME group are one ride (one Back at Office ends it for all), so they do
    // not block. The guard is best-effort: a failed lookup keeps the old freeing
    // behaviour rather than blocking the driver's acknowledgement.
    const group = a.carRequest?.sharedTripId ?? null;
    let blocking: Array<{ vehicleId: string; driverId: string | null }> = [];
    try {
      const others = await prisma.carAssignment.findMany({
        where: {
          id: { not: assignmentId },
          releasedAt: null,
          driverBackAtOfficeAt: null,
          OR: [{ vehicleId: a.vehicleId }, ...(a.driverId ? [{ driverId: a.driverId }] : [])],
        },
        select: { vehicleId: true, driverId: true, carRequest: { select: { sharedTripId: true } } },
      });
      blocking = others
        .filter((o) => !(group && o.carRequest?.sharedTripId === group))
        .map((o) => ({ vehicleId: o.vehicleId, driverId: o.driverId }));
      // Plan §23: an old leg still returning holds its car + driver
      const legTable = prisma?.carTripLeg;
      if (typeof legTable?.findMany === 'function') {
        const legs = await legTable.findMany({
          where: { ...openReturnLegWhere, OR: [{ vehicleId: a.vehicleId }, ...(a.driverId ? [{ driverId: a.driverId }] : [])] },
          select: { vehicleId: true, driverId: true },
        });
        for (const l of legs) blocking.push({ vehicleId: l.vehicleId ?? '', driverId: l.driverId ?? null });
      }
    } catch {
      /* guard is best-effort — never break the ack because a lookup failed */
    }
    if (!blocking.some((o) => o.vehicleId === a.vehicleId)) {
      // B-C1: never hand a car back to the pool while an OPEN ferry trip holds it.
      const onOpenFerry = await hasOpenFerryTrip(prisma, a.vehicleId);
      if (!onOpenFerry) {
        await prisma.vehicle.update({ where: { id: a.vehicleId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
      }
    }
    if (a.driverId && !blocking.some((o) => o.driverId === a.driverId)) {
      await prisma.driver.update({ where: { id: a.driverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
    }
    // Back at Office is the physical truth — clear the driver's ⏰ ETA so the
    // car's availability math falls back to the planned window immediately.
    // The REQUESTER-delay record is kept: it is history the Car Panel reports
    // ("waited 15 min"), not a hold — availability already stops at the release,
    // and wiping it here is what made a closed trip forget the wait (Stage 1).
    if (a.estimatedReturnAt != null) {
      await prisma.carAssignment.update({
        where: { id: assignmentId },
        data: { estimatedReturnAt: null },
      }).catch(() => undefined);
      await syncLegForAssignment(prisma, assignmentId, {}).catch(() => undefined);
    }
  }

/**
 * Body of the driver's assignment message — the SAME full card at every stage
 * (route, vehicle, requester, maps link); only the progress timestamp lines
 * appear under it as the driver works through Noted → Ready → Back. The card
 * layout is code-pinned; only its two free-text sentences (the 📌 guide and
 * the "✓ Noted" prompt, and the button labels) come from the Driver Templates (Settings -> Driver
 * Messages) — HTML-escaped here so a saved wording can never break the card.
 * Callers pass `tpl`; omitted = built-in wording (tests / legacy paths).
   */
export function buildAssignmentBody(
    a: {
      request: { docNumber: string; requester: { fullName: string; employee?: { phone: string | null } | null } };
      vehicle?: { brandModel: string; vehicleNo: string } | null;
      carRequest?: { destination: string; pickupLocation: string | null; startDate: Date; endDate: Date; timeSlot: string; purpose: string | null; specialRequest?: string | null; sharedTripId?: string | null; passengers?: number | null } | null;
      tripInstruction?: string | null;
      estimatedReturnAt?: Date | null;
      sharedRiders?: { docNumber: string; destination: string; pickupLocation?: string | null; requester: { fullName: string } }[] | null;
    },
    stages?: { noted?: Date | null; arrived?: Date | null; back?: Date | null } | null,
    sharedRiders?: { docNumber: string; destination: string; pickupLocation?: string | null; requester: { fullName: string } }[] | null,
    tpl?: DriverTemplates | null,
    opts?: { hideNotedPrompt?: boolean },
  ): string {
    const cr = a.carRequest;
    if (!cr) return escapeHtml(fillTemplate((tpl?.cardTitle) ?? DEFAULT_DRIVER_TEMPLATES.cardTitle, { doc: a.request.docNumber, destination: '' }));
    // the rider list arrives as the 3rd parameter (sendAssignment / editStageMessage);
    // a.sharedRiders is kept as a legacy fallback — the prisma row never carries it,
    // so the section silently never rendered before this was fixed.
    const riders = sharedRiders ?? a.sharedRiders ?? null;
    const when = `${fmtDate(cr.startDate)} · ${fmtTime(cr.startDate)} – ${fmtTime(cr.endDate)} (${cr.timeSlot})`;
    const pickup = cr.pickupLocation || '—';
    const phone = a.request.requester.employee?.phone;
    const lines = [
      `<b>${escapeHtml(fillTemplate((tpl?.cardTitle) ?? DEFAULT_DRIVER_TEMPLATES.cardTitle, { doc: a.request.docNumber, destination: cr.destination }))}</b>`,
      ``,
      `📅 ${escapeHtml(when)}`,
      `🚙 ${a.vehicle ? escapeHtml(`${a.vehicle.brandModel} · ${a.vehicle.vehicleNo}`) : '—'}`,
      `${escapeHtml(fillTemplate((tpl?.cardPickupLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardPickupLabel, { pickup }))}`,
      `${escapeHtml(fillTemplate((tpl?.cardDestinationLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardDestinationLabel, { destination: cr.destination }))}`,
      fillTemplate((tpl?.cardPassengersLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardPassengersLabel, { passengers: cr.passengers ?? 1 }),
      fillTemplate((tpl?.cardRequesterLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardRequesterLabel, { name: escapeHtml(a.request.requester.fullName), phone: phone ? ' (' + escapeHtml(phone) + ')' : '' }),
      cr.purpose ? `📝 ${escapeHtml(cr.purpose)}` : '',
      // Administration's optional Trip Instructions for the driver — entered at
      // assign time or edited later in the Car Request Details panel
      a.tripInstruction?.trim() ? fillTemplate((tpl?.cardTripInstructionLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardTripInstructionLabel, { instruction: escapeHtml(a.tripInstruction.trim()) }) : '',
      // driver-reported ETA (⏰ Delay) — replaces the planned end on the card
      // until Back at Office clears it
      a.estimatedReturnAt ? fillTemplate((tpl?.cardEtaLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardEtaLabel, { eta: fmtTime(a.estimatedReturnAt), date: fmtDate(a.estimatedReturnAt) }) : '',
      // requester's special instruction ("wait and call me", "carrying goods…")
      // — the driver must see it BEFORE heading out
      cr.specialRequest ? fillTemplate((tpl?.cardSpecialRequestLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardSpecialRequestLabel, { request: escapeHtml(cr.specialRequest) }) : '',
      // shared trip — the driver sees who else is riding the same car
      ...(riders && riders.length > 0
        ? [``, fillTemplate((tpl?.cardSharedTripHeading) ?? DEFAULT_DRIVER_TEMPLATES.cardSharedTripHeading, {}), ...riders.map((r) => `• ${escapeHtml(r.docNumber)} — ${escapeHtml(r.destination)} · ${escapeHtml(r.requester.fullName)} · ${escapeHtml(fillTemplate((tpl?.cardPickupLabel) ?? DEFAULT_DRIVER_TEMPLATES.cardPickupLabel, { pickup: r.pickupLocation || '—' }))}`)]
        : []),
    ].filter((l) => l !== undefined);
    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${pickup} to ${cr.destination}`)}`;
    // Burmese guidance — the #1 operational failure is a driver who never taps
    // "🏁 Back at Office" (the car then blocks until the auto-close cron fires)
    const guide =
      '<i>📌 ထွက်ခွာမီ "🚦 Ready" နှိပ်ပြီး odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ။ ' +
      'ရုံးပြန်ရောက်ရင် "🏁 Back at Office" နှိပ်ပြီး ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ။ ' +
      'ဓာတ်ပုံနဲ့ ဂဏန်း နှစ်ခုလုံး ပြီးမှ အဆင့် မှတ်တမ်းတင်မည်။ ' +
      'မနှိပ်ဘဲထားခဲ့ရင် window ကုန်ပြီး မကြာမီ အလိုအလျောက် ပိတ်သွားမည်။</i>';
    const cardGuide = tpl ? `<i>${escapeHtml(tpl.cardGuide)}</i>` : guide;
    if (stages && (stages.noted || stages.arrived || stages.back)) {
      if (stages.noted) lines.push(fillTemplate((tpl?.cardStageNoted) ?? DEFAULT_DRIVER_TEMPLATES.cardStageNoted, { time: fmtTime(stages.noted) }));
      if (stages.arrived) lines.push(fillTemplate((tpl?.cardStageReady) ?? DEFAULT_DRIVER_TEMPLATES.cardStageReady, { time: fmtTime(stages.arrived) }));
      if (stages.back) lines.push(fillTemplate((tpl?.cardStageBack) ?? DEFAULT_DRIVER_TEMPLATES.cardStageBack, { time: fmtTime(stages.back) }));
      lines.push('', cardGuide);
    } else if (opts?.hideNotedPrompt) {
      lines.push(cardGuide);
    } else {
      lines.push(tpl ? escapeHtml(tpl.cardNotedPrompt) : 'ခရီးစဉ်ကို လက်ခံကြောင်း သိရအောင် "✓ Noted" ကို နှိပ်ပါ။', '', cardGuide);
    }
    return `${lines.join('\n')}\n${fillTemplate((tpl?.cardMapLink) ?? DEFAULT_DRIVER_TEMPLATES.cardMapLink, { url: mapsUrl })}`;
  }
