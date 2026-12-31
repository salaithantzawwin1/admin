import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.module';
import { NotificationsService } from '../notifications/notifications.service';
import { TelegramService } from '../telegram/telegram.service';
import { PermissionsService } from '../auth/permissions.service';
import { FerryService, autoReleaseTimeSetting } from './ferry.service';
import { DEFAULT_DRIVER_TEMPLATES, normalizeDriverTemplates, DRIVER_TEMPLATES_KEY, type DriverTemplates } from '../settings/driver-templates';
import { fillTemplate } from '../settings/odo-reject-templates';
import { YANGON_OFFSET_MS, yangonClock, yangonNow, yangonShort } from '../util/yangon-time';

import { resolveDriverTemplates } from '../settings/driver-templates';
import { driverFerryReason } from '../settings/driver-error-messages';
/**
 * P7 — the two ferry notifications of docs/FERRY_TRIP_PLAN.md §11, wired exactly
 * as §11.2 (stall card + driver reminder + 24 h auto-cancel) and §11.3 (17:40
 * digest) describe them. The rules live in that document; this file must not
 * grow a second copy of them.
 *
 * Both crons swallow their own errors: a Telegram outage or a bad row must never
 * take the API down with it (every other cron here behaves the same way).
 */
const STALL_AFTER_MS = 15 * 60 * 1000;
const ABANDON_AFTER_MS = 24 * 3600 * 1000;
/** §4 P7: the return leg of a trip out this long is nudged once */
const RETURN_NUDGE_AFTER_MS = 12 * 3600 * 1000;
/**
 * A refused kilo nobody fixed is nudged once after this long — the ferry twin of
 * the car kilo nudge (trip-reminders.service.ts), which waits 15 min for a
 * missing capture; a refusal gets an hour, because the driver can simply re-send.
 */
const REJECTED_NUDGE_AFTER_MS = 60 * 60 * 1000;
const MAX_LINES = 10;

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
}

/** "3 h 20 m" — the digest/stall copy uses this, never a raw millisecond count. */
function span(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60_000));
  if (mins < 60) return `${mins} m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return mins % 60 ? `${hrs} h ${mins % 60} m` : `${hrs} h`;
  const days = Math.floor(hrs / 24);
  return hrs % 24 ? `${days} d ${hrs % 24} h` : `${days} d`;
}

/** The UTC instant of today's 00:00 Yangon — the digest's window. */
function yangonDayStart(): Date {
  const y = yangonNow();
  return new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate()) - YANGON_OFFSET_MS);
}

@Injectable()
export class FerryRemindersService {
  private readonly logger = new Logger(FerryRemindersService.name);

  private tplCache: DriverTemplates | null = null;
  private tplCheck = 0;
  /** Driver wording from system_settings (Settings -> Driver Messages), same cache as FerryTelegramService. */
  private async driverTpl(): Promise<DriverTemplates> {
    const now = Date.now();
    if (!this.tplCache || now - this.tplCheck > 60_000) {
      try {
        const row = await this.prisma.systemSetting.findUnique({ where: { key: DRIVER_TEMPLATES_KEY } });
        this.tplCache = normalizeDriverTemplates(row?.value ? (JSON.parse(row.value) as Partial<DriverTemplates>) : null);
        this.tplCheck = now;
      } catch { /* keep last known wording */ }
    }
    return this.tplCache ?? DEFAULT_DRIVER_TEMPLATES;
  }

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private telegram: TelegramService,
    private permissions: PermissionsService,
    private ferry: FerryService,
  ) {}

  // ---------------------------------------------------------------- §11.2 stall

  @Cron('0 */5 * * * *')
  async ferryStallGuard() {
    try {
      const now = new Date();

      // (a) 24 h without a completed start: the pick never became a trip.
      // Cancelled, never deleted (D5), so the driver's one-OPEN slot is free again.
      // B-F1: a start is complete only when BOTH the kilo and the photo arrived.
      // A number without a photo used to match none of the sweeps and stayed OPEN
      // forever — it is an unfinished start like an empty one.
      const abandoned = await this.prisma.ferryTrip.findMany({
        where: {
          status: 'OPEN',
          startedAt: { lt: new Date(now.getTime() - ABANDON_AFTER_MS) },
          OR: [{ startOdoKm: null }, { startOdoPhoto: null }],
        },
        select: { id: true },
      });
      for (const trip of abandoned) {
        // §11.2 scenario 5 asks for the audit line and the digest, not a driver
        // message — and the admin wording ("Administration cancelled it") would
        // be wrong for a sweep nobody pressed.
        await this.ferry
          .cancel(trip.id, 'auto: start never completed (24 h)', { username: 'system' }, { notifyDriver: false })
          .then(() => this.logger.log(`ferry ${trip.id} auto-cancelled — start never completed`))
          .catch((e) => this.logger.warn(`ferry auto-cancel ${trip.id} failed: ${(e as Error).message}`));
      }
      // a trip can still be stalled for its card without being abandoned
      const stalled = await this.prisma.ferryTrip.findMany({
        where: {
          status: 'OPEN',
          startedAt: { gt: new Date(now.getTime() - ABANDON_AFTER_MS) },
          lastActivityAt: { lte: new Date(now.getTime() - STALL_AFTER_MS) },
          OR: [{ startOdoKm: null }, { startOdoPhoto: null }],
        },
        include: {
          vehicle: { select: { vehicleNo: true, brandModel: true } },
          driver: { select: { name: true, telegramChatId: true } },
        },
      });
      if (stalled.length) {
        // the card is held outside 07:00–19:00 Yangon; the driver reminder is not
        const hour = yangonNow().getUTCHours();
        // B-F6: quiet hours 19:00–07:00 Yangon (18:00–18:59 is NOT quiet).
        const quietHours = hour < 7 || hour >= 19;

        for (const trip of stalled) {
          if (!trip.driverNudgeAt) await this.nudgeDriver(trip);
          if (!quietHours && !trip.adminStallAt) await this.stallCard(trip, now);
        }
      }

      // the 12 h return nudge rides the same tick: an early return on "no stalls"
      // here used to be exactly the bug that would have silenced it
      await this.nudgeReturnLeg(now);
      // and so does the refused-kilo reminder: the driver sent a number, it was
      // refused, and an hour later the trip is still waiting for a good one
      await this.nudgeRejectedReading(now);
      // §13 daily cutoff auto-release: previous-day OPEN trips only.
      try {
        const released = await this.ferry.autoRelease(now);
        if (released) this.logger.log('ferry auto-released ' + released + ' trip(s)');
      } catch (e) {
        this.logger.warn('ferry auto-release failed: ' + (e as Error).message);
      }
    } catch (e) {
      this.logger.warn(`ferryStallGuard failed: ${(e as Error).message}`);
    }
  }

  /** §11.2 rule 2: the marker is written only after the message actually left. */
  private async nudgeDriver(trip: { id: string; startOdoPhoto: string | null; driver: { telegramChatId: string | null } | null }) {
    const chatId = trip.driver?.telegramChatId;
    if (!chatId) return;
    // §11.2's second quiet skip — "a driver who messaged in the last 2 minutes" —
    // cannot fire from here: the query above only returns trips already 15
    // minutes quiet, which is stricter.
    const tpl = await this.driverTpl();
    const what = trip.startOdoPhoto ? tpl.ferryWhatNumberOnly : tpl.ferryWhatPhotoAndNumber;
    const ok = await this.telegram
      .sendRaw(chatId, fillTemplate(tpl.ferryNudgeOpen, { what }))
      .catch(() => false);
    if (!ok) return; // stays NULL → the next tick retries (R24)
    await this.prisma.ferryTrip
      .update({ where: { id: trip.id }, data: { driverNudgeAt: new Date() } })
      .catch(() => undefined);
  }

  /**
   * §4 P7's last bullet — the 12 h twin of the car "kilo missing" nudge: the
   * departure reading landed but the return never did. One message per trip
   * (`returnNudgeAt`), the marker written only after a send that actually left,
   * and no quiet-hour gate: it is the driver's own trip (§11.2's reasoning).
   */
  private async nudgeReturnLeg(now: Date) {
    const stuck = await this.prisma.ferryTrip.findMany({
      where: {
        status: 'OPEN',
        // B-F1: only a COMPLETE departure reading starts the 12 h return clock
        startOdoKm: { not: null },
        startOdoPhoto: { not: null },
        returnNudgeAt: null,
        startedAt: { lte: new Date(now.getTime() - RETURN_NUDGE_AFTER_MS) },
      },
      include: { vehicle: { select: { vehicleNo: true } }, driver: { select: { telegramChatId: true } } },
    });
    for (const trip of stuck) {
      const chatId = trip.driver?.telegramChatId;
      if (!chatId) continue;
      const hours = Math.round((now.getTime() - trip.startedAt.getTime()) / 3_600_000);
      const cutoff = await autoReleaseTimeSetting(this.prisma);
      const ok = await this.telegram
        .sendRaw(chatId, fillTemplate((await this.driverTpl()).ferryNudgeReturn, { vehicleNo: escapeHtml(trip.vehicle?.vehicleNo ?? '—'), hours, autoReleaseTime: cutoff }))
        .catch(() => false);
      if (!ok) continue; // stays NULL → the next tick retries (same rule as driverNudgeAt)
      await this.prisma.ferryTrip
        .update({ where: { id: trip.id }, data: { returnNudgeAt: new Date() } })
        .catch(() => undefined);
    }
  }

  /**
   * A refused kilo that nobody fixed: one message per refusal (`rejectedNudgeAt`),
   * the marker written only after a send that actually left — the same rule as
   * the other two driver reminders. A resolved refusal is never nudged, and a
   * fresh one waits an hour so the driver can simply re-send. OPEN trips only: a cancelled trip is dead — its driver was already told, and a re-send card for it only confuses; the same goes for a trip Administration already closed.
   */
  private async nudgeRejectedReading(now: Date) {
    const stuck = await this.prisma.ferryTrip.findMany({
      where: {
        // OPEN only: a cancelled trip is dead — its driver was already told it
        // was cancelled, and a re-send card for it only confuses. The same
        // goes for a trip Administration already closed.
        status: 'OPEN',
        rejectedOdoKm: { not: null },
        rejectedOdoResolvedAt: null,
        rejectedNudgeAt: null,
        rejectedOdoAt: { lte: new Date(now.getTime() - REJECTED_NUDGE_AFTER_MS) },
      },
      include: { vehicle: { select: { vehicleNo: true } }, driver: { select: { telegramChatId: true } } },
    });
    for (const trip of stuck) {
      const chatId = trip.driver?.telegramChatId;
      if (!chatId) continue;
      const km = Number(trip.rejectedOdoKm).toLocaleString();
      const vehicleNo = escapeHtml(trip.vehicle?.vehicleNo ?? '—');
      // Wording comes from Settings -> Driver Messages (same cache pattern as
      // FerryTelegramService); values are escaped — the card is sent as HTML.
      const tpl = await this.driverTpl();
      // The stored/audit reason is English for Administration; the driver gets Burmese.
      const reason = escapeHtml(
        trip.rejectedOdoReason
          ? driverFerryReason(trip.rejectedOdoReason)
          : tpl.ferryRejectedReasonFallback,
      );
      const text = fillTemplate(tpl.ferryRejectedOdoNudge, { vehicleNo, km, reason });
      const ok = await this.telegram.sendRaw(chatId, text).catch(() => false);
      if (!ok) continue; // stays NULL → the next tick retries
      await this.prisma.ferryTrip
        .update({ where: { id: trip.id }, data: { rejectedNudgeAt: new Date() } })
        .catch(() => undefined);
    }
  }

  /** §11.2 rule 1: claim first, then notify, roll the claim back only on a DB failure. */
  private async stallCard(
    trip: {
      id: string;
      startedAt: Date;
      startOdoPhoto: string | null;
      /** §11.2: the photo/number restarts the clock, so this is the photo's stamp */
      lastActivityAt: Date;
      vehicle: { vehicleNo: string } | null;
      driver: { name: string } | null;
    },
    now: Date,
  ) {
    const claimed = await this.prisma.ferryTrip.updateMany({
      // B-F1: same unfinished-start rule as the query above (number without photo included)
      where: { id: trip.id, adminStallAt: null, status: 'OPEN', OR: [{ startOdoKm: null }, { startOdoPhoto: null }] },
      data: { adminStallAt: now },
    });
    if (claimed.count === 0) return; // already told, or it completed meanwhile

    const userIds = await this.permissions.usersWithPermissions(['ferry.manage']);
    if (!userIds.length) {
      // nobody to tell: do not keep a claim that would silence the card forever
      await this.prisma.ferryTrip.update({ where: { id: trip.id }, data: { adminStallAt: null } }).catch(() => undefined);
      return;
    }

    const car = trip.vehicle?.vehicleNo ?? '—';
    const driver = trip.driver?.name ?? '—';
    const stallTpl = await resolveDriverTemplates(this.notifications);
    const what = trip.startOdoPhoto
      ? fillTemplate(stallTpl.ferryStallPhotoMissing, { at: yangonClock(trip.lastActivityAt) })
      : stallTpl.ferryStallNoPhoto;
    await this.notifications
      .notifyMany(userIds, {
        type: 'FERRY_START_STALLED',
        title: fillTemplate(stallTpl.ferryStallTitle, { vehicle: car }),
        body: fillTemplate(stallTpl.ferryStallBody, { driver, at: yangonClock(trip.startedAt), what }),
        link: '/fleet?tab=ferry',
      })
      .catch(async (e) => {
        // the bell rows are the durable part; if they were not written the claim
        // must not swallow every later tick
        this.logger.warn(`ferry stall card failed: ${(e as Error).message}`);
        await this.prisma.ferryTrip.update({ where: { id: trip.id }, data: { adminStallAt: null } }).catch(() => undefined);
      });
  }

  // ---------------------------------------------------------------- §11.3 digest

  /** 17:40 Yangon — ten minutes after the car day-end digest, so the two do not collide. */
  @Cron('0 40 17 * * *')
  async ferryDailyDigest() {
    try {
      const now = new Date();
      const dayStart = yangonDayStart();

      const [started, returned, open, corrected, cancelled] = await Promise.all([
        this.prisma.ferryTrip.findMany({
          // P3-4: a trip that started and returned today belongs to 🏁 Returned
          // only — listing it here as well made one trip read twice
          // B-F3: only OPEN trips belong to Started; CLOSED is Returned, CANCELLED is Cancelled.
          where: { startedAt: { gte: dayStart, lte: now }, startOdoKm: { not: null }, status: 'OPEN' },
          orderBy: { startedAt: 'asc' },
          include: { driver: { select: { name: true } }, vehicle: { select: { vehicleNo: true } } },
        }),
        this.prisma.ferryTrip.findMany({
          where: { status: 'CLOSED', endedAt: { gte: dayStart, lte: now }, startOdoKm: { not: null }, endOdoKm: { not: null } },
          orderBy: { endedAt: 'asc' },
          include: { driver: { select: { name: true } }, vehicle: { select: { vehicleNo: true } } },
        }),
        this.prisma.ferryTrip.findMany({
          where: { status: 'OPEN' },
          orderBy: { startedAt: 'asc' },
          include: { driver: { select: { name: true } }, vehicle: { select: { vehicleNo: true } } },
        }),
        this.prisma.ferryTrip.findMany({
          // a cancellation also stamps correctedAt/correctionNote — it belongs to
          // the ✖️ section only, never twice in the same digest
          // B-F5: manual backfills are not corrections (isManual survives edits).
          where: { correctedAt: { gte: dayStart, lte: now }, status: { not: 'CANCELLED' }, isManual: false },
          orderBy: { correctedAt: 'asc' },
          include: { vehicle: { select: { vehicleNo: true } } },
        }),
        this.prisma.ferryTrip.findMany({
          where: { status: 'CANCELLED', updatedAt: { gte: dayStart, lte: now } },
          orderBy: { updatedAt: 'asc' },
          include: { driver: { select: { name: true } }, vehicle: { select: { vehicleNo: true } } },
        }),
      ]);

      const carriedOver = open.filter((t) => t.startedAt < dayStart).length;
      // B-F2: open covers started and carried-over trips, including a trip with no reading yet.
      if (!open.length && !returned.length && !corrected.length && !cancelled.length) {
        this.logger.log('ferry digest: nothing to report — skipped');
        return;
      }

      const tpl = await this.driverTpl();
      const lines: string[] = [fillTemplate(tpl.digFerryTitle, { date: yangonShort(now) })];

      if (started.length) {
        lines.push('', fillTemplate(tpl.digFerryStarted, { n: started.length }));
        for (const t of started.slice(0, MAX_LINES)) {
          const outFor = t.status === 'OPEN' ? fillTemplate(tpl.digFerryOutFor, { span: span(now.getTime() - t.startedAt.getTime()) }) : '';
          lines.push(fillTemplate(tpl.digFerryStartedItem, {
            at: yangonClock(t.startedAt), vehicle: escapeHtml(t.vehicle?.vehicleNo ?? '—'),
            driver: escapeHtml(t.driver?.name ?? '—'), km: (t.startOdoKm ?? 0).toLocaleString(), outFor,
          }));
        }
        if (started.length > MAX_LINES) lines.push(fillTemplate(tpl.digMore, { count: started.length - MAX_LINES }));
      }

      if (returned.length) {
        lines.push('', fillTemplate(tpl.digFerryReturned, { n: returned.length }));
        for (const t of returned.slice(0, MAX_LINES)) {
          const km = (t.endOdoKm as number) - (t.startOdoKm as number);
          const took = t.endedAt ? span(t.endedAt.getTime() - t.startedAt.getTime()) : '—';
          lines.push(fillTemplate(tpl.digFerryReturnedItem, {
            at: yangonClock(t.endedAt as Date), vehicle: escapeHtml(t.vehicle?.vehicleNo ?? '—'),
            endKm: (t.endOdoKm as number).toLocaleString(), tripKm: km.toLocaleString(), took,
          }));
        }
        if (returned.length > MAX_LINES) lines.push(fillTemplate(tpl.digMore, { count: returned.length - MAX_LINES }));
      }

      if (open.length) {
        lines.push('', fillTemplate(tpl.digFerryOpen, { n: open.length }));
        for (const t of open.slice(0, MAX_LINES)) {
          const state = t.startOdoKm == null
            ? t.startOdoPhoto
              ? fillTemplate(tpl.digFerryOpenStatePhoto, { at: yangonClock(t.startedAt) })
              : fillTemplate(tpl.digFerryOpenStateMissing, { at: yangonClock(t.startedAt) })
            : fillTemplate(tpl.digFerryOpenStateOut, { at: yangonClock(t.startedAt), span: span(now.getTime() - t.startedAt.getTime()) });
          const late = t.startedAt < dayStart
            ? fillTemplate(tpl.digFerryLate, { days: Math.floor((dayStart.getTime() - t.startedAt.getTime()) / 86_400_000) + 1 })
            : '';
          lines.push(fillTemplate(tpl.digFerryOpenItem, {
            vehicle: escapeHtml(t.vehicle?.vehicleNo ?? '—'), driver: escapeHtml(t.driver?.name ?? '—'), state, late,
          }));
        }
        if (open.length > MAX_LINES) lines.push(fillTemplate(tpl.digMore, { count: open.length - MAX_LINES }));
      }

      if (corrected.length) {
        lines.push('', fillTemplate(tpl.digFerryCorrected, { n: corrected.length }));
        for (const t of corrected.slice(0, MAX_LINES)) {
          const km = t.startOdoKm != null && t.endOdoKm != null
            ? fillTemplate(tpl.digFerryCorrectedReadings, { start: t.startOdoKm.toLocaleString(), end: t.endOdoKm.toLocaleString() })
            : tpl.digFerryCorrectedNoReadings;
          lines.push(fillTemplate(tpl.digFerryCorrectedItem, {
            vehicle: escapeHtml(t.vehicle?.vehicleNo ?? '—'), km,
            note: escapeHtml(t.correctionNote ?? tpl.digFerryCorrectedNoNote),
          }));
        }
        if (corrected.length > MAX_LINES) lines.push(fillTemplate(tpl.digMore, { count: corrected.length - MAX_LINES }));
      }

      if (cancelled.length) {
        lines.push('', fillTemplate(tpl.digFerryCancelled, { n: cancelled.length }));
        for (const t of cancelled.slice(0, MAX_LINES)) {
          const auto = (t.correctionNote ?? '').startsWith('auto:') ? tpl.digFerryAuto : '';
          lines.push(fillTemplate(tpl.digFerryCancelledItem, {
            vehicle: escapeHtml(t.vehicle?.vehicleNo ?? '—'), driver: escapeHtml(t.driver?.name ?? '—'),
            at: yangonClock(t.startedAt), auto,
          }));
        }
        if (cancelled.length > MAX_LINES) lines.push(fillTemplate(tpl.digMore, { count: cancelled.length - MAX_LINES }));
      }

      const totalKm = returned.reduce((n, t) => n + ((t.endOdoKm as number) - (t.startOdoKm as number)), 0);
      const busiest = countBy(returned, (t) => t.vehicle?.vehicleNo ?? '—');
      const top = busiest.sort((a, b) => b[1] - a[1])[0];
      const tripWord = returned.length === 1 ? tpl.digFerryTripOne : tpl.digFerryTripMany;
      const topTxt = top ? fillTemplate(tpl.digFerryTop, { vehicle: escapeHtml(top[0]), count: top[1] }) : '';
      lines.push('', fillTemplate(tpl.digFerrySummary, { count: returned.length, tripWord, km: totalKm.toLocaleString(), top: topTxt }));
      lines.push('', tpl.ferrySummaryFooter);

      const text = lines.join('\n');
      const adminIds = await this.permissions.usersWithPermissions(['ferry.manage']);
      const admins = await this.prisma.user.findMany({
        where: { id: { in: adminIds }, telegramChatId: { not: null } },
        select: { telegramChatId: true },
      });
      const tgAny: any = this.telegram;
      for (const a of admins) {
        if (!a.telegramChatId) continue;
        if (typeof tgAny.sendRawDigest === 'function') {
          await tgAny.sendRawDigest(a.telegramChatId, text, 'FERRY_DAILY_DIGEST').catch(() => undefined);
        } else {
          await this.telegram.sendRaw(a.telegramChatId, text).catch(() => undefined);
        }
      }
      this.logger.log(
        `ferry digest sent to ${admins.length} admin(s): ${started.length} started, ${returned.length} returned, ${open.length} open, ${corrected.length} corrected, ${cancelled.length} cancelled`,
      );
    } catch (e) {
      this.logger.warn(`ferryDailyDigest failed: ${(e as Error).message}`);
    }
  }
}

function countBy<T>(rows: T[], key: (row: T) => string): Array<[string, number]> {
  const map = new Map<string, number>();
  for (const row of rows) map.set(key(row), (map.get(key(row)) ?? 0) + 1);
  return [...map.entries()];
}
