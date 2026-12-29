import { Injectable, Logger, Optional } from '@nestjs/common';
import { NotificationType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { TelegramService } from '../telegram/telegram.service';
import { EventsService } from '../events/events.service';
import { NotificationDeliveriesService } from './notification-deliveries.service';
import { EmailConfigService } from './email-config.service';
import { resolveDriverTemplates, type DriverTemplates } from '../settings/driver-templates';

/**
 * P3-4 (Req 17 / ND-5): in-app stays the system of record. After the
 * in-app row is committed, the email mirror is QUEUED in the outbox
 * (notification_deliveries) instead of being sent inline — a drained
 * worker retries it with backoff, so an SMTP hiccup can never fail or
 * delay the workflow that produced the notification. Email is off by
 * default (no SMTP configured → enqueue is a no-op), which keeps today's
 * behaviour identical until an admin turns the channel on in Settings.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private prisma: PrismaService,
    private telegram: TelegramService,
    private events: EventsService,
    // optional: unit tests build this service directly without the outbox
    @Optional() private deliveries?: NotificationDeliveriesService,
    @Optional() private emailConfig?: EmailConfigService,
  ) {}

  /** Wording templates for notifications that are also mirrored to Telegram. */
  async driverTemplates(): Promise<DriverTemplates> {
    return resolveDriverTemplates(this.telegram);
  }

  /** Queue the email mirror — best-effort, never fails the caller. */
  private async queueEmail(params: {
    notificationId?: string;
    userId: string;
    type: NotificationType;
    title: string;
    body?: string;
    link?: string;
  }) {
    if (!this.deliveries) return;
    try {
      await this.deliveries.enqueueFor({ ...params });
    } catch (e) {
      this.logger.warn(`email enqueue failed for user ${params.userId}: ${(e as Error).message}`);
    }
  }

  async notify(params: {
    userId: string;
    type: NotificationType;
    title: string;
    body?: string;
    link?: string;
    requestId?: string;
    /** Alert dedup key (VMS spec §6.4) — unique per recipient+event; a
     *  duplicate insert throws P2002 and the caller treats it as "already sent". */
    dedupeKey?: string;
  }) {
    const created = await this.prisma.notification.create({ data: params });
    // best-effort Telegram mirror — DB write stays authoritative, Telegram must never fail the flow
    this.telegram.mirrorToUser(params.userId, params.title, params.body, params.link, params.type, params.requestId)
      .catch((e) => this.logger.warn(`telegram mirror failed: ${(e as Error).message}`));
    // P3-4: queue the email mirror in the outbox (no-op while email is off)
    void this.queueEmail({ notificationId: created.id, userId: params.userId, type: params.type, title: params.title, body: params.body, link: params.link });
    // live push for open tabs — best-effort, never fails the write
    try {
      this.events.publish('notification', { userIds: [params.userId], requestId: params.requestId });
    } catch {
      /* SSE push is best-effort */
    }
    return created;
  }

  /** Post-commit delivery for a notification row the caller already wrote
   *  inside its own transaction — no write here, so the DB row stays
   *  committed by the caller's transaction. Order matches notify(): the
   *  Telegram mirror goes out best-effort first (never fails the flow),
   *  then the live SSE push for open tabs. P3-4 queues the email mirror
   *  the same way (no notificationId known here — the row itself carries
   *  the user + type, so the outbox row simply leaves it null). */
  publishCorrection(userId: string, title: string, body?: string, link?: string, type?: NotificationType, requestId?: string) {
    this.telegram.mirrorToUser(userId, title, body, link, type, requestId)
      .catch((e) => this.logger.warn(`telegram mirror failed: ${(e as Error).message}`));
    if (type) {
      void this.queueEmail({ userId, type, title, body, link });
    }
    this.events.publish('notification', { userIds: [userId], requestId });
  }

  async notifyMany(userIds: string[], data: {
    type: NotificationType;
    title: string;
    body?: string;
    link?: string;
    requestId?: string;
    /**
     * The caller delivers its own Telegram message (an announcement card with
     * the ✓ Acknowledge button). Skipping the plain text mirror here is what
     * stops every subscriber getting two Telegram messages per notice — the
     * mirror *and* the card (plan §9.4 F9). Never set it when the caller has no
     * Telegram delivery of its own.
     */
    skipTelegram?: boolean;
  }) {
    if (userIds.length === 0) return;
    const { skipTelegram, ...row } = data;
    await this.prisma.notification.createMany({
      data: userIds.map((userId) => ({ userId, ...row })),
    });
    this.events.publish('notification', { userIds, requestId: data.requestId });
    for (const userId of userIds) {
      // skipTelegram only skips the plain Telegram mirror (the caller sends
      // its own card). Email is a different channel: queueing it here does
      // not duplicate the card, and announcements must not silently lose
      // their email copy just because the caller owns the Telegram side.
      // P3-4: queue each recipient's email mirror (no-op while email is off)
      void this.queueEmail({ userId, type: data.type, title: data.title, body: data.body, link: data.link });
      if (skipTelegram) continue;
      this.telegram.mirrorToUser(userId, data.title, data.body, data.link, data.type, data.requestId)
        .catch((e) => this.logger.warn(`telegram mirror failed: ${(e as Error).message}`));
    }
  }

  list(userId: string, page = 1, pageSize = 20, unreadOnly = false) {
    const where = unreadOnly ? { userId, readStatus: 'UNREAD' as const } : { userId };
    return this.prisma.$transaction([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({ where: { userId, readStatus: 'UNREAD' } }),
    ]);
  }

  /** Lightweight poll target for the bell badge — single COUNT query. */
  countUnread(userId: string) {
    return this.prisma.notification.count({ where: { userId, readStatus: 'UNREAD' } });
  }

  async markRead(userId: string, id: string) {
    await this.prisma.notification.updateMany({
      where: { id, userId },
      data: { readStatus: 'READ' },
    });
    return { success: true };
  }

  async markAllRead(userId: string) {
    await this.prisma.notification.updateMany({
      where: { userId, readStatus: 'UNREAD' },
      data: { readStatus: 'READ' },
    });
    return { success: true };
  }
}
