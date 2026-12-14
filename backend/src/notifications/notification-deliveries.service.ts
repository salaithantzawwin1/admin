import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationDeliveryStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { EmailConfigService, emailAllowedForType } from './email-config.service';
import { EmailTransportService } from './email-transport';

/**
 * P3-4 (Req 17 / ND-5) — the email outbox.
 *
 * notify()/notifyMany() write the in-app row (the system of record) and
 * then call enqueueFor() here. Enqueue is a no-op unless email is enabled
 * for that notification type AND the recipient user has an email address,
 * so the default (no SMTP configured) behaviour is byte-for-byte today's:
 * no extra rows, no extra failure modes. An enqueue failure is caught by
 * the caller and logged — it must never fail the workflow that produced
 * the notification.
 *
 * The worker drains due PENDING rows every minute, sends through the
 * SMTP transport, and retries with backoff (1m → 5m → 15m → 1h), giving
 * up after MAX_ATTEMPTS and marking the row FAILED with the last error
 * kept for the admin. A FAILED row never blocks the queue.
 */

/** Give up after this many send attempts; the row stays as FAILED evidence. */
export const MAX_DELIVERY_ATTEMPTS = 5;

/** Backoff before retry n (index = attempts already made). */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

export function nextRetryDelayMs(attemptsMade: number): number | null {
  if (attemptsMade >= MAX_DELIVERY_ATTEMPTS) return null;
  const idx = Math.min(Math.max(attemptsMade - 1, 0), RETRY_DELAYS_MS.length - 1);
  return RETRY_DELAYS_MS[idx];
}

@Injectable()
export class NotificationDeliveriesService {
  private readonly logger = new Logger(NotificationDeliveriesService.name);
  private draining = false;

  constructor(
    private prisma: PrismaService,
    private emailConfig: EmailConfigService,
    private transport: EmailTransportService,
  ) {}

  /**
   * Queue the email mirror of one in-app notification, if the channel is
   * on for this type and the user has an address. Returns the queued row
   * count (0 = channel off, no address, or nothing to send). Never throws
   * for a missing address; DB errors propagate to the caller's catch.
   */
  async enqueueFor(params: {
    notificationId?: string;
    userId: string;
    type: string;
    title: string;
    body?: string;
    link?: string;
    config?: Awaited<ReturnType<EmailConfigService['getRaw']>>;
  }): Promise<number> {
    const config = params.config ?? (await this.emailConfig.getRaw());
    if (!emailAllowedForType(config, params.type)) return 0;
    const user = await this.prisma.user.findUnique({
      where: { id: params.userId },
      select: { email: true },
    });
    const recipient = user?.email?.trim();
    if (!recipient) return 0;
    await this.prisma.notificationDelivery.create({
      data: {
        notificationId: params.notificationId,
        userId: params.userId,
        channel: 'EMAIL',
        recipient,
        subject: params.title,
        body: params.body,
        link: params.link,
      },
    });
    return 1;
  }

  /** One drain pass: due PENDING rows, oldest first, capped per pass. */
  async drainOnce(limit = 50): Promise<{ sent: number; failed: number; retried: number }> {
    if (this.draining) return { sent: 0, failed: 0, retried: 0 };
    this.draining = true;
    let sent = 0;
    let failed = 0;
    let retried = 0;
    try {
      const now = new Date();
      const due = await this.prisma.notificationDelivery.findMany({
        where: {
          status: NotificationDeliveryStatus.PENDING,
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
        },
        orderBy: { createdAt: 'asc' },
        take: limit,
      });
      for (const row of due) {
        const attempts = row.attempts + 1;
        try {
          await this.transport.send({ to: row.recipient, subject: row.subject, text: row.body ?? row.subject });
          await this.prisma.notificationDelivery.update({
            where: { id: row.id },
            data: { status: NotificationDeliveryStatus.SENT, attempts, sentAt: new Date(), lastError: null },
          });
          sent += 1;
        } catch (e) {
          const message = (e as Error).message;
          const delay = nextRetryDelayMs(attempts);
          if (delay === null) {
            await this.prisma.notificationDelivery.update({
              where: { id: row.id },
              data: { status: NotificationDeliveryStatus.FAILED, attempts, lastError: message },
            });
            failed += 1;
            this.logger.warn(`email delivery ${row.id} to ${row.recipient} FAILED after ${attempts} attempts: ${message}`);
          } else {
            await this.prisma.notificationDelivery.update({
              where: { id: row.id },
              data: { attempts, lastError: message, nextAttemptAt: new Date(Date.now() + delay) },
            });
            retried += 1;
          }
        }
      }
    } finally {
      this.draining = false;
    }
    return { sent, failed, retried };
  }

  /** Every minute — email is a secondary channel; a minute is plenty. */
  @Cron(CronExpression.EVERY_MINUTE)
  async handleCron() {
    try {
      await this.drainOnce();
    } catch (e) {
      this.logger.warn(`notification delivery drain failed: ${(e as Error).message}`);
    }
  }

  /** Recent delivery rows for the Settings view (admin diagnostics). */
  async recent(limit = 50) {
    return this.prisma.notificationDelivery.findMany({
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 200),
    });
  }

  async counts() {
    const [pending, sent, failed] = await Promise.all([
      this.prisma.notificationDelivery.count({ where: { status: NotificationDeliveryStatus.PENDING } }),
      this.prisma.notificationDelivery.count({ where: { status: NotificationDeliveryStatus.SENT } }),
      this.prisma.notificationDelivery.count({ where: { status: NotificationDeliveryStatus.FAILED } }),
    ]);
    return { pending, sent, failed };
  }
}
