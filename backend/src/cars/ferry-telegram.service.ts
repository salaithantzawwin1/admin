import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { NotificationsService } from '../notifications/notifications.service';
import { PermissionsService } from '../auth/permissions.service';
import { TelegramService } from '../telegram/telegram.service';
import { FerryActor, FerryService } from './ferry.service';
import { liveRideWhere } from './overdue.util';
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
const NO_CARS = '🚫 ယခု အားနေသော ကား မရှိပါ — Administration ကို အကြောင်းကြားပါ';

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
      handlePhoto: (chatId, photo) => this.handlePhoto(chatId, photo),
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
      await this.say(
        chatId,
        `🚐 ${escapeHtml(open.vehicle.vehicleNo)} ဖြင့် ထွက်ခွာနေဆဲ — ပြန်ရောက် odometer ပြီးမှ ခရီးအသစ် စနိုင်သည် (/cancel ဖြင့် ပယ်ဖျက်)`,
      );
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
    const [, action, vehicleId] = data.split(':');
    if (action !== 'pick' || !vehicleId) return false;

    const driver = await this.driverOf(chatId);
    if (!driver) {
      await this.say(chatId, NOT_DRIVER);
      return true;
    }
    try {
      await this.ferry.startForDriver(driver.id, vehicleId, DRIVER_ACTOR);
    } catch (e) {
      await this.say(chatId, '⛔ ' + escapeHtml((e as Error).message));
      return true;
    }
    await this.say(chatId, ASK_PHOTO);
    return true;
  }

  /** A dashboard photo while this driver's start leg still has no file. */
  async handlePhoto(chatId: string, photo: { buffer: Buffer; size: number }): Promise<boolean> {
    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip || trip.startOdoPhoto) return false;

    try {
      const result = await this.ferry.attachStart(trip.id, { photo }, DRIVER_ACTOR, driver.id);
      if (!result.complete) {
        await this.say(chatId, ASK_NUMBER);
        return true;
      }
      await this.finishStart(chatId, trip.id);
      return true;
    } catch (e) {
      await this.say(chatId, '⛔ ' + escapeHtml((e as Error).message));
      return true;
    }
  }

  /** A bare number while this driver's start leg still has no reading (number-first is fine). */
  async handleText(chatId: string, text: string): Promise<boolean> {
    if (text === '/cancel') return this.handleCancel(chatId);
    const digits = text.replace(/[,\s]/g, '');
    if (!/^\d{1,7}$/.test(digits)) return false;

    const driver = await this.driverOf(chatId);
    if (!driver) return false;
    const trip = await this.openTripOf(driver.id);
    if (!trip || trip.startOdoKm != null) return false;

    try {
      const result = await this.ferry.attachStart(trip.id, { km: digits }, DRIVER_ACTOR, driver.id);
      if (!result.complete) {
        await this.say(chatId, ASK_PHOTO);
        return true;
      }
      await this.finishStart(chatId, trip.id);
      return true;
    } catch (e) {
      await this.say(chatId, '⛔ ' + escapeHtml((e as Error).message));
      return true;
    }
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

  /** Cars the picker may show: available, no live assignment, no open ferry (§7 D4). */
  private async freeCars() {
    const [rides, ferries] = await Promise.all([
      this.prisma.carAssignment.findMany({ where: liveRideWhere, select: { vehicleId: true } }),
      this.prisma.ferryTrip.findMany({ where: { status: 'OPEN' }, select: { vehicleId: true } }),
    ]);
    const taken = [...new Set([...rides.map((r) => r.vehicleId), ...ferries.map((f) => f.vehicleId)])];
    return this.prisma.vehicle.findMany({
      where: { status: 'AVAILABLE', ...(taken.length ? { id: { notIn: taken } } : {}) },
      orderBy: { vehicleNo: 'asc' },
      select: { id: true, vehicleNo: true, brandModel: true, currentMileage: true },
    });
  }

  private async askNext(chatId: string, trip: { startOdoPhoto: string | null; startOdoKm: number | null }) {
    await this.say(chatId, !trip.startOdoPhoto ? ASK_PHOTO : ASK_NUMBER);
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
      `✅ မှတ်တမ်းတင်ပြီး — ${escapeHtml(trip.vehicle.vehicleNo)} · ထွက်ခွာ ${km} km\nပြန်ရောက်ရင် /ferry ထပ်ရိုက်ပါ`,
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
        body: `${trip.driver.name} took ${trip.vehicle.brandModel} (${car}) at ${yangonShort(trip.startedAt)} with ${km} km. Photo attached.`,
        link: '/fleet?tab=ferry',
      })
      .catch((err) => this.logger.warn(`ferry start notification failed: ${(err as Error).message}`));
  }

  private async say(chatId: string, text: string) {
    await this.telegram.sendRaw(chatId, text).catch((err) => this.logger.warn(`ferry message failed: ${(err as Error).message}`));
  }
}
