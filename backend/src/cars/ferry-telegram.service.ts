import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { NotificationsService } from '../notifications/notifications.service';
import { PermissionsService } from '../auth/permissions.service';
import { TelegramService } from '../telegram/telegram.service';
import { FerryActor, LATE_END_PHOTO_WINDOW_MIN, FerryService, autoReleaseTimeSetting } from './ferry.service';
import { listFerryFreeCars } from './ferry-availability.util';
import { ferryServiceableWhere } from './ferry-eligibility';
import { yangonShort } from '../util/yangon-time';
import { fillTemplate } from '../settings/odo-reject-templates';
import { DEFAULT_DRIVER_TEMPLATES, normalizeDriverTemplates, DRIVER_TEMPLATES_KEY, type DriverTemplates } from '../settings/driver-templates';
import { SAME_PHOTO_REASON } from './odometer-capture.service';
import { driverHasOpenReturnLeg, isOutOnRoad, liveRideWhere } from './overdue.util';
import { driverFerryReason, driverOdoRejectReason } from '../settings/driver-error-messages';
import { cleanupDriverMessages, type CleanupBatchItem, type DriverMessageCleanupOutcome } from '../telegram/driver-message-cleanup';

/**
 * `/ferry` in Telegram — the driver's start leg (docs/FERRY_TRIP_PLAN.md §12 P3).
 *
 * The driver has no user account, so this is the only way in: the chat binding
 * (Driver.telegramChatId) IS the authorisation (§7, R30). Everything below calls
 * FerryService, the same service Administration's routes use — the guards are
 * not duplicated here, they are the service's.
 *
 * No pending* state of our own: the trip row holds the half-capture
 * (startOdoKm / startOdoPhoto), so a restart between the photo and the number
 * loses nothing — the next message finds the same open trip and asks for what is
 * still missing (plan R12).
 */

/** §11.4: copy the helper, do not refactor the three services that already have it. */
function escapeHtml(value: string): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const DRIVER_ACTOR: FerryActor = { username: 'driver-telegram' };
// Wording lives in settings/driver-templates.ts (Settings -> Driver Messages).






@Injectable()
export class FerryTelegramService {
  private readonly logger = new Logger(FerryTelegramService.name);
  private tplCache: DriverTemplates | null = null;
  private tplCheck = 0;
  private async tpl(): Promise<DriverTemplates> {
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
    private ferry: FerryService,
    private telegram: TelegramService,
    private notifications: NotificationsService,
    private permissions: PermissionsService,
  ) {}

  /** Called by CarsModule bootstrap — hook the poll loop. */
  wire() {
    this.telegram.ferryRef = {
      handleCommand: (chatId) => this.handleCommand(chatId),
      handleCallback: (data, chatId) => this.handleCallback(data, chatId),
      handlePhoto: (chatId, photo, captionKm, messageId) => this.handlePhoto(chatId, photo, captionKm, messageId),
      handleText: (chatId, text, messageId) => this.handleText(chatId, text, messageId),
      handleCancel: (chatId) => this.handleCancel(chatId),
      hasOpenTrip: (chatId) => this.hasOpenTrip(chatId),
      handleLatePhoto: (chatId, photo, messageId) => this.handleLatePhoto(chatId, photo, messageId),
      hasLatePhoto: (chatId) => this.hasLatePhoto(chatId),
    };
  }

  // ---------- entry points from the poll loop ----------

  /** `/ferry` — state-aware: an unfinished start is resumed, a complete one is not restarted. */
  async handleCommand(chatId: string): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) {
      await this.say(chatId, (await this.tpl()).ferryNotDriver);
      return true;
    }
    if (driver.status === 'ON_LEAVE' || driver.status === 'INACTIVE') {
      await this.say(chatId, fillTemplate((await this.tpl()).ferryDriverBlocked, { name: escapeHtml(driver.name) }));
      return true;
    }

    const open = await this.openTripOf(driver.id);
    if (open) {
      if (open.startOdoKm == null || !open.startOdoPhoto) {
        await this.askNext(chatId, open);
        return true;
      }
      // R21: a complete start is the return leg — never a dead-end message
      await this.askReturn(chatId, open);
      return true;
    }

    // W2: a live car trip (or a returning old car) owns the driver first.
    // Do not show the ferry picker until that car work is closed.
    const carBlock = await this.liveCarBlockMessage(driver.id);
    if (carBlock) {
      await this.say(chatId, fillTemplate((await this.tpl()).ferryError, { reason: escapeHtml(carBlock) }));
      return true;
    }

    const cars = await this.freeCars();
    if (!cars.length) {
      await this.say(chatId, (await this.tpl()).ferryNoCars);
      return true;
    }
    await this.sendTracked(chatId, (await this.tpl()).ferryPickCar, {
      reply_markup: {
        inline_keyboard: cars.map((c) => [
          {
            text: `🚗 ${c.vehicleNo} · ${c.brandModel} · ${c.currentMileage.toLocaleString()} km`,
            callback_data: `ferry:pick:${c.id}`,
          },
        ]),
      },
    });
    return true;
  }

  /** `ferry:pick:<vehicleId>` — the pick opens the row, nothing else (D1: no card yet). */
  async handleCallback(data: string, chatId: string): Promise<boolean> {
    const [, action, value] = data.split(':');

    const driver = await this.driverOf(chatId);
    if (!driver) {
      await this.say(chatId, (await this.tpl()).ferryNotDriver);
      return true;
    }
    // ✖️ on the long-open return card — the driver's own trip only
    if (action === 'cancel' && value) {
      const open = await this.openTripOf(driver.id);
      if (!open || open.id !== value) {
        if (!open) {
          // §13 follow-up: an old 12 h card whose trip was auto-released
          const old = await this.prisma.ferryTrip.findFirst({
            where: { id: value, driverId: driver.id, status: 'CANCELLED', autoReleasedAt: { not: null } },
            include: { vehicle: { select: { vehicleNo: true } } },
          });
          if (old) {
            await this.sayAutoReleasedAfter(chatId, old);
            return true;
          }
        }
        return false;
      }
      await this.handleCancel(chatId);
      return true;
    }
    if (action !== 'pick' || !value) return false;
    // An old picker card must not start a second trip while a ferry trip is open.
    const openTrip = await this.openTripOf(driver.id);
    if (openTrip) {
      const tp = await this.tpl();
      await this.say(chatId, fillTemplate(tp.ferryError, { reason: escapeHtml(tp.ferryOpenTripBlock) }));
      return true;
    }
    // W2: repeat the live car preflight on the pick callback (the card may be old).
    const carBlock = await this.liveCarBlockMessage(driver.id);
    if (carBlock) {
      await this.say(chatId, fillTemplate((await this.tpl()).ferryError, { reason: escapeHtml(carBlock) }));
      return true;
    }
    try {
      await this.ferry.startForDriver(driver.id, value, DRIVER_ACTOR);
    } catch (e) {
      await this.say(chatId, fillTemplate((await this.tpl()).ferryError, { reason: escapeHtml(driverFerryReason((e as Error).message)) }));
      return true;
    }
    // W2/P3: a new ferry trip must not be outranked by a dangling car capture
    // left on a stale/released assignment for this driver.
    await this.telegram.discardDanglingCarPendingForDriver?.(driver.id).catch(() => undefined);
    const tp = await this.tpl();
    const started = await this.openTripOf(driver.id);
    await this.say(chatId, fillTemplate(tp.ferryAskPhoto, { vehicleNo: escapeHtml(started?.vehicle?.vehicleNo ?? '—') }));
    return true;
  }

  /**
   * A dashboard photo for whichever leg is waiting for one (start or return).
   * `captionKm` is a kilo typed as the photo's caption — Telegram delivers the two
   * together, so taking only the photo made the driver retype a number he already sent.
   */
  async handlePhoto(chatId: string, photo: { buffer: Buffer; size: number }, captionKm?: number | null, messageId?: number): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip) return false;

    const startDone = trip.startOdoKm != null && !!trip.startOdoPhoto;
    const leg: { photo: { buffer: Buffer; size: number }; km?: number } =
      captionKm != null ? { photo, km: captionKm } : { photo };
    // A leg whose photo is already on the row is waiting for its NUMBER. Saying
    // so (rather than returning false in silence) is what stopped re-sent photos
    // from looking frozen — but a photo whose CAPTION is the number is that
    // number arriving, so it must be recorded, not answered (audit P2-2).
    const endComplete = startDone && !!trip.endOdoPhoto && trip.endOdoKm != null;
    if (endComplete) return false;
    await this.trackInput(chatId, messageId);
    const waitingNumber = startDone ? !!trip.endOdoPhoto : !!trip.startOdoPhoto;
    if (waitingNumber && captionKm == null) {
      if (startDone) await this.sayReturnNumber(chatId, trip.vehicle.vehicleNo);
      else await this.say(chatId, (await this.tpl()).ferryStartNumberMissing);
      return true;
    }
    try {
      const result = startDone
        ? await this.ferry.attachEnd(trip.id, leg, DRIVER_ACTOR, driver.id)
        : await this.ferry.attachStart(trip.id, leg, DRIVER_ACTOR, driver.id);
      if (!result.complete) {
        if (startDone) await this.sayReturnNumber(chatId, trip.vehicle.vehicleNo);
        else await this.say(chatId, (await this.tpl()).ferryAskNumber);
        return true;
      }
      if (startDone) await this.finishEnd(chatId, trip.id);
      else await this.finishStart(chatId, trip.id);
      return true;
    } catch (e) {
      const msg = (e as Error).message;
      if (msg === SAME_PHOTO_REASON) {
        const tp = await this.tpl();
        const stageWord = startDone ? tp.odoStageEnd : tp.odoStageStart;
        const kmWord = leg.km != null ? leg.km.toLocaleString() : '';
        const tpl = tp.rejectSamePhotoFerry;
        await this.say(chatId, fillTemplate(tpl, { stage: stageWord, km: kmWord, reason: escapeHtml(driverOdoRejectReason(msg)) }));
        return true;
      }
      if (await this.sayBelowLastReturn(chatId, msg, trip, leg.km)) return true;
      await this.say(chatId, fillTemplate((await this.tpl()).ferryError, { reason: escapeHtml(driverFerryReason(msg)) }));
      return true;
    }
  }

  /** A bare number for whichever leg is waiting for one (number-first is fine on both). */
  async handleText(chatId: string, text: string, messageId?: number): Promise<boolean> {
    // P3-5: `/cancel` on a completed start explains the return leg instead of
    // dropping its readings; the 12 h card's ✖️ stays a deliberate cancel
    if (text === '/cancel') return this.handleCancel(chatId, { explainAfterStart: true, messageId });
    const digits = text.replace(/[,\s]/g, '');
    if (!/^\d{1,7}$/.test(digits)) return false;

    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip) {
      // §13 follow-up: a return number after auto-release gets the editable
      // "already auto-cancelled — Administration will fill the missing reading" reply.
      if (await this.autoReleasedFollowUp(chatId, driver.id)) return true;
      return false;
    }

    await this.trackInput(chatId, messageId);
    const startDone = trip.startOdoKm != null && !!trip.startOdoPhoto;
    // START leg: a number already on the row means the photo is still missing.
    // The END leg is different now: a typed return number closes the trip by
    // itself, so it is never answered with "send the photo" here.
    if (!startDone && trip.startOdoKm != null) {
      const tp = await this.tpl();
      await this.say(chatId, fillTemplate(tp.ferryNumberSavedAskPhoto, { km: trip.startOdoKm.toLocaleString() }));
      return true;
    }

    try {
      const result = startDone
        ? await this.ferry.attachEnd(trip.id, { km: digits }, DRIVER_ACTOR, driver.id)
        : await this.ferry.attachStart(trip.id, { km: digits }, DRIVER_ACTOR, driver.id);
      if (!result.complete) {
        if (startDone) {
          await this.sayReturnNumber(chatId, trip.vehicle.vehicleNo);
        } else {
          const tp = await this.tpl();
          const km = result.km ?? Number(digits);
          await this.say(chatId, fillTemplate(tp.ferryNumberSavedAskPhoto, { km: km.toLocaleString() }));
        }
        return true;
      }
      if (startDone) await this.finishEnd(chatId, trip.id);
      else await this.finishStart(chatId, trip.id);
      return true;
    } catch (e) {
      const msg = (e as Error).message;
      if (await this.sayBelowLastReturn(chatId, msg, trip, Number(digits))) return true;
      await this.say(chatId, fillTemplate((await this.tpl()).ferryError, { reason: escapeHtml(driverFerryReason(msg)) }));
      return true;
    }
  }

  /**
   * START reading below the last recorded return: Car and Ferry share one
   * Settings -> Driver Messages template (rejectBelowLastReturn), filled with
   * the refused reading {km}, the last return {lastReturnKm} (also {last}),
   * its date {lastReturnDate} and the Vehicle Number {vehicleNo}.
   * Returns true when the message was sent.
   */
  private async sayBelowLastReturn(
    chatId: string,
    reason: string,
    trip: { vehicle?: { vehicleNo?: string } | null },
    fallbackKm?: number,
  ): Promise<boolean> {
    const m = /^(?:Departure|Start) reading \(([\d,]+) km\) is below the last recorded return of (.+?) \(([\d,]+) km on ([^)]+)\)/.exec(String(reason ?? ''));
    if (!m) return false;
    const tp = await this.tpl();
    const refused = fallbackKm != null ? fallbackKm.toLocaleString() : m[1];
    await this.say(
      chatId,
      fillTemplate(tp.rejectBelowLastReturn, {
        stage: tp.odoStageStart,
        km: refused,
        lastReturnKm: m[3],
        last: m[3],
        lastReturnDate: m[4],
        vehicleNo: escapeHtml(trip.vehicle?.vehicleNo ?? m[2]),
        reason: escapeHtml(driverFerryReason(reason)),
      }),
    );
    return true;
  }

  /** `/cancel` — the driver clears his own mis-start; the row stays as evidence. */
  async handleCancel(chatId: string, opts: { explainAfterStart?: boolean; messageId?: number } = {}): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip) {
      // §13 follow-up: /cancel after auto-release points at the cancelled trip
      if (await this.autoReleasedFollowUp(chatId, driver.id)) return true;
      return false;
    }
    // a completed start is evidence of a real drive — throwing it away loses the
    // miles, so the typed command points at the return leg instead (P3-5)
    if (opts.explainAfterStart && trip.startOdoKm != null && trip.startOdoPhoto) {
      await this.say(chatId, (await this.tpl()).ferryCancelAfterStart);
      return true;
    }
    await this.trackInput(chatId, opts.messageId);
    await this.ferry.cancelForDriver(trip.id, driver.id, DRIVER_ACTOR);
    await this.cleanupFerryChat(chatId);
    await this.say(chatId, fillTemplate((await this.tpl()).ferryCancelled, { vehicleNo: escapeHtml(trip.vehicle.vehicleNo) }));
    return true;
  }

  async hasOpenTrip(chatId: string): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    return !!(await this.openTripOf(driver.id));
  }

  /** W5: a document can still be a late return photo inside the W3 window. */
  async hasLatePhoto(chatId: string): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    return this.ferry.hasLateEndPhoto(driver.id).catch(() => false);
  }

  /** W3: a dashboard photo sent after a number-first close. Attaches once
   *  inside the window; every other case gets a clear reply, never silence. */
  async handleLatePhoto(
    chatId: string,
    photo: { buffer: Buffer; size: number },
    messageId?: number,
  ): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    try {
      // §13 follow-up: a return photo after auto-release is not attached to the
      // cancelled trip; the driver gets the editable reply instead.
      if (await this.autoReleasedFollowUp(chatId, driver.id)) return true;
      await this.trackInput(chatId, messageId);
      const res = await this.ferry.attachLateEndPhoto(driver.id, photo, DRIVER_ACTOR);
      const tp = await this.tpl();
      if (res.state === 'READY') {
        await this.cleanupFerryChat(chatId);
        await this.say(
          chatId,
          fillTemplate(tp.ferryLatePhotoAttached, {
            vehicleNo: escapeHtml(res.vehicleNo ?? '—'),
            km: res.endOdoKm != null ? res.endOdoKm.toLocaleString() : '—',
          }),
        );
      } else if (res.state === 'EXPIRED') {
        await this.say(chatId, fillTemplate(tp.ferryLatePhotoExpired, { minutes: LATE_END_PHOTO_WINDOW_MIN }));
      } else if (res.state === 'ALREADY') {
        await this.say(chatId, tp.ferryLatePhotoAlready);
      } else if (res.state === 'SAME_PHOTO') {
        await this.say(chatId, tp.ferryLatePhotoSamePhoto);
      } else {
        await this.say(chatId, tp.ferryLatePhotoNoMatch);
      }
      return true;
    } catch (e) {
      await this.say(chatId, fillTemplate((await this.tpl()).ferryError, { reason: escapeHtml(driverFerryReason((e as Error).message)) }));
      return true;
    }
  }

  // ---------- pieces ----------

  private async driverOf(chatId: string) {
    return this.prisma.driver.findFirst({
      where: { telegramChatId: chatId },
      select: { id: true, name: true, status: true },
    });
  }

  /**
   * W2 preflight: return the Burmese reason the ferry picker/pick is blocked
   * while the driver still has live car work. Missing delegates in legacy test
   * doubles fall through so `FerryService.startForDriver` stays the backstop.
   */
  private async liveCarBlockMessage(driverId: string): Promise<string | null> {
    try {
      const model: any = this.prisma?.carAssignment;
      const row =
        typeof model?.findFirst === 'function'
          ? await model
              .findFirst({
                where: { driverId, ...liveRideWhere },
                select: {
                  id: true,
                  releasedAt: true,
                  driverBackAtOfficeAt: true,
                  endOdoAt: true,
                  startOdoKm: true,
                  startOdoAt: true,
                  driverArrivedAt: true,
                  pendingOdoStage: true,
                  request: { select: { docNumber: true } },
                  vehicle: { select: { vehicleNo: true } },
                  trip: { select: { status: true } },
                },
              })
              .catch(() => null)
          : null;
      if (row) {
        const doc = row.request?.docNumber ?? '—';
        const vehicleNo = row.vehicle?.vehicleNo ?? '—';
        const out = row.trip?.status === 'STARTED' || isOutOnRoad(row);
        const tpl = await this.tpl();
        return fillTemplate(out ? tpl.ferryLiveCarBlock : tpl.ferryCarHeldBlock, {
          doc,
          vehicleNo,
        });
      }
      if (await driverHasOpenReturnLeg(this.prisma, driverId)) {
        return (await this.tpl()).ferryOldLegBlock;
      }
    } catch {
      /* keep startForDriver as the race-safe backstop */
    }
    return null;
  }

  private async openTripOf(driverId: string) {
    return this.prisma.ferryTrip.findFirst({
      where: { driverId, status: 'OPEN' },
      include: { vehicle: { select: { id: true, vehicleNo: true, brandModel: true } } },
    });
  }

  /**
   * §13 follow-up: the driver's latest ferry trip was auto-released
   * (CANCELLED with autoReleasedAt). An end photo/number or /cancel sent after
   * that must not reopen or touch the row — it gets the editable reply.
   */
  private async latestAutoReleasedTripOf(driverId: string) {
    const last = await this.prisma.ferryTrip.findFirst({
      where: { driverId },
      orderBy: { startedAt: 'desc' },
      include: { vehicle: { select: { id: true, vehicleNo: true, brandModel: true } } },
    });
    if (!last) return null;
    return last.status === 'CANCELLED' && (last as any).autoReleasedAt != null ? last : null;
  }

  private async sayAutoReleasedAfter(chatId: string, trip: { vehicle?: { vehicleNo?: string } | null }) {
    const cutoff = await autoReleaseTimeSetting(this.prisma);
    await this.say(chatId, fillTemplate((await this.tpl()).ferryAutoReleasedFollowUp, {
      vehicleNo: escapeHtml(trip.vehicle?.vehicleNo ?? '—'),
      autoReleaseTime: cutoff,
    }));
  }

  /** True when the follow-up reply was sent; a live car trip keeps its own flow. */
  private async autoReleasedFollowUp(chatId: string, driverId: string): Promise<boolean> {
    const last = await this.latestAutoReleasedTripOf(driverId);
    if (!last) return false;
    if (await this.liveCarBlockMessage(driverId)) return false;
    await this.sayAutoReleasedAfter(chatId, last);
    return true;
  }

  /**
   * Cars the picker may show: in service, no live assignment, no open ferry
   * (§7 D4). NOT `status = AVAILABLE`: a car reserved for a later car trip is
   * IN_USE from the moment it is assigned, and it is still standing in the yard
   * (audit P1-2 — the picker and startForDriver share this rule).
   */
  private async freeCars() {
    return listFerryFreeCars(this.prisma);
  }

  private async askNext(
    chatId: string,
    trip: { startOdoPhoto: string | null; startOdoKm: number | null; vehicle?: { vehicleNo?: string } | null },
  ) {
    const tpl = await this.tpl();
    if (!trip.startOdoPhoto) {
      await this.say(chatId, fillTemplate(tpl.ferryAskPhoto, { vehicleNo: escapeHtml(trip.vehicle?.vehicleNo ?? '—') }));
    } else {
      await this.say(chatId, tpl.ferryAskNumber);
    }
  }

  private async sayReturnNumber(chatId: string, vehicleNo: string) {
    const tpl = await this.tpl();
    await this.say(chatId, fillTemplate(tpl.ferryAskReturnNumber, { vehicleNo: escapeHtml(vehicleNo) }));
  }

  /**
   * `🏁 ရုံးပြန်ရောက်` — the return leg. A trip open for 12 h or more also shows
   * its duration and a ✖️, so the driver can clear a trip he never finished (P4).
   * No time gate (§7 D3): a night return is fine, the card only reports hours.
   */
  private async askReturn(
    chatId: string,
    trip: { id: string; startedAt: Date; endOdoPhoto: string | null; vehicle: { vehicleNo: string } },
  ) {
    const hours = (Date.now() - trip.startedAt.getTime()) / 3_600_000;
    const long = hours >= 12;
    const tpl = await this.tpl();
    const vehicleNo = escapeHtml(trip.vehicle.vehicleNo);
    const lines = [fillTemplate(tpl.ferryReturnHead, { vehicleNo })];
    if (long) lines.push(fillTemplate(tpl.ferryLongOpen, { hours: String(Math.round(hours)) }));
    lines.push(
      fillTemplate(!trip.endOdoPhoto ? tpl.ferryAskReturnPhoto : tpl.ferryAskReturnNumber, { vehicleNo }),
    );
    await this.sendTracked(
      chatId,
      lines.join('\n'),
      long
        ? { reply_markup: { inline_keyboard: [[{ text: tpl.ferryCancelButton, callback_data: `ferry:cancel:${trip.id}` }]] } }
        : {},
    );
  }

  /** The return leg closed the trip — no Administration card; the 17:40 digest lists it (§11.1). */
  private async finishEnd(chatId: string, tripId: string) {
    const trip = await this.prisma.ferryTrip.findUnique({
      where: { id: tripId },
      include: { vehicle: { select: { vehicleNo: true } } },
    });
    if (!trip) return;
    const from = (trip.startOdoKm ?? 0).toLocaleString();
    const to = (trip.endOdoKm ?? 0).toLocaleString();
    const km = trip.startOdoKm != null && trip.endOdoKm != null ? trip.endOdoKm - trip.startOdoKm : null;
    const hours = trip.endedAt ? (trip.endedAt.getTime() - trip.startedAt.getTime()) / 3_600_000 : null;
    const tpl = await this.tpl();
    const kmPart = km != null ? ` (${km.toLocaleString()} km)` : '';
    const parts = [fillTemplate(tpl.ferryReturnDone, { vehicleNo: escapeHtml(trip.vehicle.vehicleNo), from, to, kmPart, timePart: '' })];

    if (hours != null) parts.push(`· ${hours < 1 ? Math.round(hours * 60) + ' ' + tpl.unitMinutes : Math.round(hours) + ' ' + tpl.unitHours}`);
    if (!trip.endOdoPhoto) {
      const samePhoto = trip.rejectedOdoStage === 'END' && trip.rejectedOdoReason === SAME_PHOTO_REASON;
      parts.push(samePhoto ? tpl.ferryReturnPhotoSamePhoto : tpl.ferryReturnPhotoMissing);
    }
    await this.cleanupFerryChat(chatId);
    await this.say(chatId, parts.join(' ') + '\n' + (await this.tpl()).ferryReturnNewTrip);
  }

  /** Both halves are on the row: tell the driver, then the one Administration card (§11.1). */
  private async finishStart(chatId: string, tripId: string) {
    const trip = await this.prisma.ferryTrip.findUnique({
      where: { id: tripId },
      include: {
        vehicle: { select: { vehicleNo: true, brandModel: true } },
        driver: { select: { name: true } },
      },
    });
    if (!trip) return;
    const km = (trip.startOdoKm ?? 0).toLocaleString();
    await this.cleanupFerryChat(chatId);
    await this.say(
      chatId,
      fillTemplate((await this.tpl()).ferryStartDone, { vehicleNo: escapeHtml(trip.vehicle.vehicleNo), km }),
    );
    await this.adminStartCard(trip).catch((err) =>
      this.logger.warn(`ferry start card failed: ${(err as Error).message}`),
    );
  }

  /**
   * The start card — once per trip. The claim is the conditional update
   * (`adminStartAt IS NULL`), the same rule §11.1 states, so two taps and two
   * poll cycles cannot send it twice.
   */
  private async adminStartCard(trip: {
    id: string;
    startedAt: Date;
    startOdoKm: number | null;
    vehicle: { vehicleNo: string; brandModel: string };
    driver: { name: string };
  }) {
    const claimed = await this.prisma.ferryTrip.updateMany({
      where: { id: trip.id, adminStartAt: null },
      data: { adminStartAt: new Date() },
    });
    if (claimed.count === 0) return;

    const userIds = await this.permissions.usersWithPermissions(['ferry.manage']);
    if (!userIds.length) return;
    const car = trip.vehicle.vehicleNo;
    const km = (trip.startOdoKm ?? 0).toLocaleString();
    const tpl = await this.tpl();
    await this.notifications
      .notifyMany(userIds, {
        type: 'FERRY_STARTED',
        title: fillTemplate(tpl.ferryStartedTitle, { vehicle: car }),
        body: fillTemplate(tpl.ferryStartedBody, {
          driver: trip.driver.name, brand: trip.vehicle.brandModel, vehicle: car,
          at: yangonShort(trip.startedAt), km,
        }),
        link: '/fleet?tab=ferry',
      })
      .catch((err) => this.logger.warn(`ferry start notification failed: ${(err as Error).message}`));
  }

  private async say(chatId: string, text: string): Promise<number | undefined> {
    return this.sendTracked(chatId, text);
  }

  /** Send a ferry bot message and remember its id so it can be cleaned at leg completion. */
  private async sendTracked(chatId: string, text: string, extra: Record<string, unknown> = {}): Promise<number | undefined> {
    let id: number | undefined;
    try {
      const t: any = this.telegram as any;
      if (typeof t.sendRawReturningId === 'function') {
        id = await t.sendRawReturningId(chatId, text, extra);
        if (!id) return undefined;
      } else {
        await t.sendRaw(chatId, text, extra);
        return undefined;
      }
    } catch (err) {
      this.logger.warn(`ferry message failed: ${(err as Error).message}`);
      return undefined;
    }
    await this.trackMessage(chatId, id, 'BOT', 'BOT');
    return id;
  }

  /** Remember a driver photo/number message so completion can remove it. */
  private async trackInput(chatId: string, messageId?: number): Promise<void> {
    if (messageId == null) return;
    await this.trackMessage(chatId, messageId, 'INPUT', 'USER');
  }

  private async trackMessage(
    chatId: string,
    messageId: number | undefined,
    role: 'BOT' | 'INPUT',
    kind: 'BOT' | 'USER',
  ): Promise<void> {
    const id = Number(messageId);
    if (!Number.isFinite(id) || id <= 0) return;
    try {
      const db = (this.prisma as any).ferryDriverMessage;
      if (typeof db?.upsert !== 'function') return;
      await db.upsert({
        where: { chatId_messageId_role: { chatId, messageId: id, role } },
        update: { kind, state: 'PENDING', cleanupStatus: null, lastError: null },
        create: { chatId, messageId: id, role, kind, state: 'PENDING' },
      });
    } catch (e) {
      this.logger.warn(`ferry message track failed: ${(e as Error).message}`);
    }
  }

  /**
   * Remove/archive every tracked ferry message in this chat (bot prompts, refusals
   * and the driver's number/photo messages). Telegram refuses deletes older than
   * 48 h: old bot messages are edited to "—", old driver messages are left as-is.
   * Stored odometer photos and audit rows are never touched here.
   */
  private async cleanupFerryChat(chatId: string): Promise<void> {
    try {
      const db = (this.prisma as any).ferryDriverMessage;
      if (typeof db?.findMany !== 'function') return;
      const rows: any[] = await db.findMany({ where: { chatId, cleanupStatus: null } });
      if (!rows.length) return;
      const t: any = this.telegram as any;
      const api = typeof t.cleanupApi === 'function' ? await t.cleanupApi() : null;
      if (!api) return;
      const items: CleanupBatchItem[] = rows.map((r) => ({
        messageId: Number(r.messageId),
        kind: r.kind === 'USER' ? 'USER' : 'BOT',
      }));
      const outcomes: DriverMessageCleanupOutcome[] = await cleanupDriverMessages(api, chatId, items, {
        maxAttempts: 2,
        retryDelayMs: 250,
      });
      const byId = new Map(outcomes.map((o) => [o.messageId, o]));
      const now = new Date();
      for (const row of rows) {
        const o = byId.get(Number(row.messageId));
        if (!o) continue;
        const status = o.status === 'FAILED' && o.retryable === false ? 'FAILED_PERMANENT' : o.status;
        const gone = o.status === 'DELETED' || o.status === 'NOT_FOUND' || o.status === 'ARCHIVED';
        await db
          .update({
            where: { id: row.id },
            data: {
              cleanupStatus: status,
              cleanupAttemptedAt: now,
              deletedAt: gone ? now : null,
              lastError: o.error ?? null,
            },
          })
          .catch(() => undefined);
      }
      this.logger.log(`ferry chat cleanup ${chatId}: ${rows.length} message(s)`);
    } catch (e) {
      this.logger.warn(`ferry chat cleanup failed: ${(e as Error).message}`);
    }
  }
}
