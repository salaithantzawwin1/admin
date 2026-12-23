import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.module';
import { NotificationsService } from '../notifications/notifications.service';
import { ClamavHealthService } from './clamav-health.service';
import { DEFAULT_DRIVER_TEMPLATES, resolveDriverTemplates, type DriverTemplates } from './driver-templates';
import { fillTemplate } from './odo-reject-templates';
import type { ClamavHealth, ClamavHealthStatus } from './clamav-health.service';

export type ClamavAlertStatus = 'stale' | 'unavailable';

/** Re-alert while the problem continues, at most once per this window per recipient. */
export const CLAMAV_ALERT_REPEAT_MS = 6 * 60 * 60 * 1000;
export const CLAMAV_ALERT_LINK = '/settings?tab=health';

export interface ClamavAlertCopy {
  status: ClamavAlertStatus;
  title: string;
  body: string;
}

export interface ClamavAlertRunResult {
  status: ClamavHealthStatus;
  recipients: number;
  sent: number;
}

/** Time bucket in the unique dedupe key: one alert per recipient per 6 hours. */
export function clamavAlertBucket(nowMs: number): number {
  return Math.floor(nowMs / CLAMAV_ALERT_REPEAT_MS);
}

export function clamavAlertKey(status: ClamavAlertStatus, nowMs: number, userId: string): string {
  return `clamav:${status}:${clamavAlertBucket(nowMs)}:${userId}`;
}

/** Alert only for stale definitions (>48h) or an unavailable scanner. */
export function clamavAlertCopy(health: ClamavHealth, tpl: DriverTemplates = DEFAULT_DRIVER_TEMPLATES): ClamavAlertCopy | null {
  if (health.status === 'stale') {
    const hours = health.ageSeconds == null ? null : Math.max(1, Math.floor(health.ageSeconds / 3600));
    const parts = [
      health.version ? fillTemplate(tpl.clamavMetaVersion, { version: health.version }) : null,
      health.definitionVersion ? fillTemplate(tpl.clamavMetaDefinitions, { version: health.definitionVersion }) : null,
      health.definitionDate ? fillTemplate(tpl.clamavMetaDate, { date: health.definitionDate }) : null,
    ].filter(Boolean).join(tpl.clamavMetaSeparator);
    const age = hours == null
      ? tpl.clamavStaleAgeMore
      : fillTemplate(tpl.clamavStaleAgeHours, { hours });
    return {
      status: 'stale',
      title: fillTemplate(tpl.clamavStaleTitle, { age }),
      body: fillTemplate(tpl.clamavStaleBody, { parts: parts ? `${parts}${tpl.clamavStalePartsSuffix}` : '' }),
    };
  }
  if (health.status === 'unavailable') {
    return {
      status: 'unavailable',
      title: tpl.clamavUnavailableTitle,
      body: fillTemplate(tpl.clamavUnavailableBody, { message: health.message ?? tpl.clamavUnreachable }),
    };
  }
  return null;
}

@Injectable()
export class ClamavAlertsService {
  private readonly logger = new Logger(ClamavAlertsService.name);
  private running = false;

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private clamavHealth: ClamavHealthService,
  ) {}

  /** Every 15 minutes; the ClamAV health probe itself is cached for 5 minutes. */
  @Cron('0 */15 * * * *')
  async handleCron() {
    if (this.running) return;
    this.running = true;
    try {
      await this.runCheck();
    } catch (e) {
      this.logger.warn(`ClamAV health alert check failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async runCheck(now: Date = new Date(), healthOverride?: ClamavHealth): Promise<ClamavAlertRunResult> {
    const health = healthOverride ?? (await this.clamavHealth.getHealth());
    const alert = clamavAlertCopy(health, await resolveDriverTemplates(this.notifications));
    if (!alert) return { status: health.status, recipients: 0, sent: 0 };

    const recipients = await this.activeAdminRecipients();
    if (recipients.length === 0) return { status: alert.status, recipients: 0, sent: 0 };

    // Real cooldown from the stored rows, not the key bucket: a fixed time
    // bucket would let a boundary (e.g. 17:55 then 18:10) re-alert after 15 min.
    const recent = await this.prisma.notification.findMany({
      where: {
        userId: { in: recipients },
        type: 'CLAMAV_ALERT',
        dedupeKey: { startsWith: `clamav:${alert.status}:` },
        createdAt: { gte: new Date(now.getTime() - CLAMAV_ALERT_REPEAT_MS) },
      },
      select: { userId: true },
    });
    const recentlyAlerted = new Set(recent.map((row) => row.userId));

    let sent = 0;
    for (const userId of recipients) {
      if (recentlyAlerted.has(userId)) continue;
      try {
        await this.notifications.notify({
          userId,
          type: 'CLAMAV_ALERT',
          title: alert.title,
          body: alert.body,
          link: CLAMAV_ALERT_LINK,
          dedupeKey: clamavAlertKey(alert.status, now.getTime(), userId),
        });
        sent += 1;
      } catch (e) {
        // Unique-key collision = another run already alerted this recipient in this window.
        if ((e as { code?: string }).code === 'P2002') continue;
        this.logger.warn(`ClamAV alert for user ${userId} failed: ${(e as Error).message}`);
      }
    }
    if (sent > 0) {
      this.logger.warn(`ClamAV health alert (${alert.status}) sent to ${sent} active admin/sysadmin user(s)`);
    }
    return { status: alert.status, recipients: recipients.length, sent };
  }

  /** Active users holding ADMINISTRATION or SYSTEM_ADMIN, one row per user. */
  private async activeAdminRecipients(): Promise<string[]> {
    const rows = await this.prisma.userRole.findMany({
      where: {
        role: { name: { in: ['ADMINISTRATION', 'SYSTEM_ADMIN'] } },
        user: { status: 'ACTIVE' },
      },
      select: { userId: true },
    });
    return [...new Set(rows.map((row) => row.userId))];
  }
}
