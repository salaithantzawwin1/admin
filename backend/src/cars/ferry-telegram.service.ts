import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { NotificationsService } from '../notifications/notifications.service';
import { PermissionsService } from '../auth/permissions.service';
import { TelegramService } from '../telegram/telegram.service';
import { FerryActor, FerryService } from './ferry.service';
import { liveRideWhere } from './overdue.util';
import { ferryServiceableWhere } from './ferry-eligibility';
import { yangonShort } from '../util/yangon-time';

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
const NOT_DRIVER = '⛔ /ferry ကို ယာဉ်မောင်း အကောင့်သာ အသုံးပြုနိုင်သည်';
const ASK_PHOTO = '📷 မထွက်ခွာမီ odometer ဓာတ်ပုံကို ပို့ပါ';
const ASK_NUMBER = '🔢 ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · /cancel ဖြင့် ပယ်ဖျက်';
const ASK_RETURN_PHOTO = '🏁 ရုံးပြန်ရောက် — odometer ဓာတ်ပုံကို ပို့ပါ';
const NO_CARS = '🚫 ယခု အားနေသော ကား မရှိပါ — Administration ကို အကြောင်းကြားပါ';
const CANCEL_AFTER_START =
  'ℹ️ ဖယ်ရီ စတင်မှု ပြီးစီးထားပြီ — ရုံးပြန်ရောက် ဓာတ်ပုံ သို့မဟုတ် ဂဏန်းကို ပြန်ပို့ပါ။ မှားယွင်းမှုရှိပါက Administration ကို အကြောင်းကြားပါ';


@Injectable()
export class FerryTelegramService {
  private readonly logger = new Logger(FerryTelegramService.name);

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
      handlePhoto: (chatId, photo, captionKm) => this.handlePhoto(chatId, photo, captionKm),
      handleText: (chatId, text) => this.handleText(chatId, text),
      handleCancel: (chatId) => this.handleCancel(chatId),
      hasOpenTrip: (chatId) => this.hasOpenTrip(chatId),
    };
  }

  // ---------- entry points from the poll loop ----------

  /** `/ferry` — state-aware: an unfinished start is resumed, a complete one is not restarted. */
  async handleCommand(chatId: string): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) {
      await this.say(chatId, NOT_DRIVER);
      return true;
    }
    if (driver.status === 'ON_LEAVE' || driver.status === 'INACTIVE') {
      await this.say(chatId, `⛔ ${escapeHtml(driver.name)} — ခွင့်ယူထားသူ / ပိတ်ထားသူ ဖြစ်နေသဖြင့် ဖယ်ရီ ခရီး မစနိုင်ပါ`);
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

    const cars = await this.freeCars();
    if (!cars.length) {
      await this.say(chatId, NO_CARS);
      return true;
    }
    await this.telegram.sendRaw(chatId, '🚐 <b>ကား ရွေးပါ</b>', {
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
      await this.say(chatId, NOT_DRIVER);
      return true;
    }
    // ✖️ on the long-open return card — the driver's own trip only
    if (action === 'cancel' && value) {
      const open = await this.openTripOf(driver.id);
      if (!open || open.id !== value) return false;
      await this.handleCancel(chatId);
      return true;
    }
    if (action !== 'pick' || !value) return false;
    try {
      await this.ferry.startForDriver(driver.id, value, DRIVER_ACTOR);
    } catch (e) {
      await this.say(chatId, '⛔ ' + escapeHtml((e as Error).message));
      return true;
    }
    await this.say(chatId, ASK_PHOTO);
    return true;
  }

  /**
   * A dashboard photo for whichever leg is waiting for one (start or return).
   * `captionKm` is a kilo typed as the photo's caption — Telegram delivers the two
   * together, so taking only the photo made the driver retype a number he already sent.
   */
  async handlePhoto(chatId: string, photo: { buffer: Buffer; size: number }, captionKm?: number | null): Promise<boolean> {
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
    const waitingNumber = startDone ? !!trip.endOdoPhoto : !!trip.startOdoPhoto;
    if (waitingNumber && captionKm == null) {
      await this.say(
        chatId,
        startDone
          ? ASK_NUMBER
          : '🔢 Start ဂဏန်း မရောက်သေးပါ — ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · ပြီးမှ ရုံးပြန်လာချိန် ဓာတ်ပုံ ပို့ပါ',
      );
      return true;
    }
    try {
      const result = startDone
        ? await this.ferry.attachEnd(trip.id, leg, DRIVER_ACTOR, driver.id)
        : await this.ferry.attachStart(trip.id, leg, DRIVER_ACTOR, driver.id);
      if (!result.complete) {
        await this.say(chatId, ASK_NUMBER);
        return true;
      }
      if (startDone) await this.finishEnd(chatId, trip.id);
      else await this.finishStart(chatId, trip.id);
      return true;
    } catch (e) {
      await this.say(chatId, '⛔ ' + escapeHtml((e as Error).message));
      return true;
    }
  }

  /** A bare number for whichever leg is waiting for one (number-first is fine on both). */
  async handleText(chatId: string, text: string): Promise<boolean> {
    if (text === '/cancel') return this.cancelOrExplain(chatId);
    const digits = text.replace(/[,\s]/g, '');
    if (!/^\d{1,7}$/.test(digits)) return false;

    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip) return false;

    const startDone = trip.startOdoKm != null && !!trip.startOdoPhoto;
    // that reading is already on the row — the leg is waiting for its PHOTO, so
    // say so instead of leaving the driver's message unanswered
    if (startDone ? trip.endOdoKm != null : trip.startOdoKm != null) {
      await this.say(chatId, startDone ? ASK_RETURN_PHOTO : ASK_PHOTO);
      return true;
    }

    try {
      const result = startDone
        ? await this.ferry.attachEnd(trip.id, { km: digits }, DRIVER_ACTOR, driver.id)
        : await this.ferry.attachStart(trip.id, { km: digits }, DRIVER_ACTOR, driver.id);
      if (!result.complete) {
        await this.say(chatId, startDone ? ASK_RETURN_PHOTO : ASK_PHOTO);
        return true;
      }
      if (startDone) await this.finishEnd(chatId, trip.id);
      else await this.finishStart(chatId, trip.id);
      return true;
    } catch (e) {
      await this.say(chatId, '⛔ ' + escapeHtml((e as Error).message));
      return true;
    }
  }

  /**
   * `/cancel` (P3-5): a trip whose start is complete is evidence of a real drive,
   * so the command explains how to re-send the return leg instead of throwing the
   * miles away. The ✖️ on the 12 h card stays a deliberate cancel.
   */
  private async cancelOrExplain(chatId: string): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip) return false;
    if (trip.startOdoKm != null && trip.startOdoPhoto) {
      await this.say(chatId, CANCEL_AFTER_START);
      return true;
    }
    return this.handleCancel(chatId);
  }

  /** `/cancel` — the driver clears his own mis-start; the row stays as evidence. */
  async handleCancel(chatId: string): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip) return false;
    await this.ferry.cancelForDriver(trip.id, driver.id, DRIVER_ACTOR);
    await this.say(chatId, `🚫 ဖယ်ရီ ခရီးစဉ် ပယ်ဖျက်ပြီး — ${escapeHtml(trip.vehicle.vehicleNo)}`);
    return true;
  }

  async hasOpenTrip(chatId: string): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    return !!(await this.openTripOf(driver.id));
  }

  // ---------- pieces ----------

  private async driverOf(chatId: string) {
    return this.prisma.driver.findFirst({
      where: { telegramChatId: chatId },
      select: { id: true, name: true, status: true },
    });
  }

  private async openTripOf(driverId: string) {
    return this.prisma.ferryTrip.findFirst({
      where: { driverId, status: 'OPEN' },
      include: { vehicle: { select: { id: true, vehicleNo: true, brandModel: true } } },
    });
  }

  /**
   * Cars the picker may show: in service, no live assignment, no open ferry
   * (§7 D4). NOT `status = AVAILABLE`: a car reserved for a later car trip is
   * IN_USE from the moment it is assigned, and it is still standing in the yard
   * (audit P1-2 — the picker and startForDriver share this rule).
   */
  private async freeCars() {
    const [rides, ferries] = await Promise.all([
      this.prisma.carAssignment.findMany({ where: liveRideWhere, select: { vehicleId: true } }),
      this.prisma.ferryTrip.findMany({ where: { status: 'OPEN' }, select: { vehicleId: true } }),
    ]);
    const taken = [...new Set([...rides.map((r) => r.vehicleId), ...ferries.map((f) => f.vehicleId)])];
    return this.prisma.vehicle.findMany({
      where: { ...ferryServiceableWhere, ...(taken.length ? { id: { notIn: taken } } : {}) },
      orderBy: { vehicleNo: 'asc' },
      select: { id: true, vehicleNo: true, brandModel: true, currentMileage: true },
    });
  }

  private async askNext(chatId: string, trip: { startOdoPhoto: string | null; startOdoKm: number | null }) {
    await this.say(chatId, !trip.startOdoPhoto ? ASK_PHOTO : ASK_NUMBER);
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
    const lines = [`🏁 ရုံးပြန်ရောက် — ${escapeHtml(trip.vehicle.vehicleNo)}`];
    if (long) lines.push(`⏱ ${Math.round(hours)} နာရီကြာ ထွက်ခွာနေသည်`);
    lines.push(!trip.endOdoPhoto ? ASK_RETURN_PHOTO : ASK_NUMBER);
    await this.telegram.sendRaw(
      chatId,
      lines.join('\n'),
      long
        ? { reply_markup: { inline_keyboard: [[{ text: '✖️ ပယ်ဖျက်', callback_data: `ferry:cancel:${trip.id}` }]] } }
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
    const parts = [`✅ ပြန်ရောက် မှတ်တမ်းတင်ပြီး — ${escapeHtml(trip.vehicle.vehicleNo)}`, `${from} → ${to} km`];
    if (km != null) parts.push(`(${km.toLocaleString()} km)`);
    if (hours != null) parts.push(`· ${hours < 1 ? Math.round(hours * 60) + ' မိနစ်' : Math.round(hours) + ' နာရီ'}`);
    await this.say(chatId, parts.join(' ') + '\nခရီးအသစ် စဖို့ /ferry ရိုက်ပါ');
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
    await this.say(
      chatId,
      `✅ မှတ်တမ်းတင်ပြီး — ${escapeHtml(trip.vehicle.vehicleNo)} · ထွက်ခွာ ${km} km\nရုံးပြန်ရောက်ရင် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ (/ferry ထပ်ရိုက်ဖို့ မလို)`,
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
    await this.notifications
      .notifyMany(userIds, {
        type: 'FERRY_STARTED',
        title: `🚐 Ferry started — ${car}`,
        body: `${trip.driver.name} took ${trip.vehicle.brandModel} (${car}) at ${yangonShort(trip.startedAt)} with ${km} km. Photo on the trip (Fleet → Ferry trips).`,
        link: '/fleet?tab=ferry',
      })
      .catch((err) => this.logger.warn(`ferry start notification failed: ${(err as Error).message}`));
  }

  private async say(chatId: string, text: string) {
    await this.telegram.sendRaw(chatId, text).catch((err) => this.logger.warn(`ferry message failed: ${(err as Error).message}`));
  }
}
