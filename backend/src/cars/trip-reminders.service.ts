import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.module';
import { ODO_FILE_NAME, ODO_FILE_TTL_MS, ODO_PENDING_DIR, ODO_REJECTED_TTL_MS, odoPath } from './odometer-files';
import { isHeldRide, isOutOnRoad, liveRideWhere } from './overdue.util';
import { NotificationsService } from '../notifications/notifications.service';
import { TelegramService } from '../telegram/telegram.service';
import { PermissionsService } from '../auth/permissions.service';
import { yangonShort, yangonClock } from '../util/yangon-time';

const REMINDER_TYPE = 'REMINDER' as never; // existing NotificationType enum value

/** How long a car request may outlive its own window before it is closed unserved.
 *  2 hours, not 24: nothing can be served for a window that is over, and a day of
 *  retention kept yesterday's trips in the Administration queue under "window
 *  passed" as if they were still waiting for a car (CAR-202611-0004). */
const STALE_AFTER_MS = 2 * 3600 * 1000;

/** An armed kilo capture waits this long before the driver gets one reminder. */
const KILO_NUDGE_AFTER_MS = 15 * 60 * 1000;

/** An armed Ready capture that never completes waits this long before Admin is told. */
const KILO_STALL_AFTER_MS = 60 * 60 * 1000;

/**
 * Reminders for upcoming car trips (Plan §20): when a week's worth of requests
 * exists, requesters get a bell reminder 24h before their trip starts.   * Idempotent — at most one REMINDER per request (checked before sending).
 */
@Injectable()
export class TripRemindersService {
  private readonly logger = new Logger(TripRemindersService.name);
  /** capture key → when its one nudge went out (see nudgePendingKilo) */
  private readonly kiloNudged = new Map<string, number>();

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private telegram: TelegramService,
    private permissions: PermissionsService,
  ) {}

  /** Send TRIP_REMINDER for APPROVED/IN_PROGRESS car requests starting within the next 24h. */
  async runOnce(): Promise<number> {
    const now = new Date();
    const in24h = new Date(now.getTime() + 24 * 3600 * 1000);

    const upcoming = await this.prisma.carRequest.findMany({
      where: {
        // base document status (single source of truth) — CarRequest.status is a mirror
        request: { status: { in: ['APPROVED', 'IN_PROGRESS'] as never } },
        startDate: { gte: now, lte: in24h },
        vehicleId: { not: null }, // assigned only — reminders start after Administration assigns a car
      },
      include: {
        request: { select: { id: true, docNumber: true, requesterId: true } },
        vehicle: { select: { vehicleNo: true, brandModel: true } },
        driver: { select: { name: true } },
      },
    });

    let sent = 0;
    for (const trip of upcoming) {
      // idempotency: skip if this request already got a reminder
      const existing = await this.prisma.notification.findFirst({
        where: { requestId: trip.requestId, type: REMINDER_TYPE },
        select: { id: true },
      });
      if (existing) continue;

      // same-day trips start in a few hours — "Tomorrow's" would be wrong for them
      const isSameDay = new Date(trip.startDate).toDateString() === now.toDateString();

      await this.notifications.notify({
        userId: trip.request.requesterId,
        type: REMINDER_TYPE,
        title: `${isSameDay ? 'Today' : 'Tomorrow'}'s trip — ${trip.request.docNumber}`,
        body: `Vehicle ${trip.vehicle?.vehicleNo ?? ''} (${trip.vehicle?.brandModel ?? ''})${trip.driver ? ` with driver ${trip.driver.name}` : ''} is arranged for your trip starting ${yangonShort(trip.startDate)}.`,
        link: `/requests/${trip.requestId}`,
        requestId: trip.requestId,
      });
      sent++;
    }
    return sent;
  }

  // twice hourly (:25/:55) — a single 07:30 tick died with the morning reboots
  // (no reminder ever sent since Sep 25); idempotent per request, so extra
  // sweeps are free and each request still gets at most one REMINDER
  @Cron('0 25,55 * * * *')
  async daily() {
    const sent = await this.runOnce();
    if (sent > 0) console.log(`[cars] sent ${sent} trip reminder(s)`);
  }

  /**
   * KILO nudge — the driver tapped Ready / Back at office but the odometer photo
   * and number never arrived, so the stage is not stamped and the trip is either
   * not started or not closed. One reminder per capture (15 min after the tap),
   * pointing at the exact button that is waiting.
   *
   * In-memory dedupe on purpose: the capture row itself stays untouched (its
   * `pendingOdoAt` is the capture's own clock) and a restart can only cost one
   * extra reminder, never a loop of them.
   */
  @Cron('0 */5 * * * *') // every 5 min; only captures that waited 15+ min qualify
  async nudgePendingKilo(): Promise<number> {
    const now = Date.now();
    for (const [key, at] of this.kiloNudged) if (now - at > 24 * 3600_000) this.kiloNudged.delete(key);
    let rows: any[] = [];
    try {
      rows = await this.prisma.carAssignment.findMany({
        where: {
          releasedAt: null,
          pendingOdoStage: { not: null },
          // waited at least 15 min, but not for days: an ancient half-capture is a
          // data-cleanup job, not something to wake the driver about
          pendingOdoAt: { lte: new Date(now - KILO_NUDGE_AFTER_MS), gte: new Date(now - 24 * 3600_000) },
          driver: { telegramChatId: { not: null } },
          // only the stage the driver actually tapped and that is still missing
          OR: [
            { pendingOdoStage: 'READY', driverArrivedAt: null },
            { pendingOdoStage: 'BACK', driverBackAtOfficeAt: null },
          ],
        },
        orderBy: { pendingOdoAt: 'asc' },
        take: 50,
        select: {
          id: true,
          pendingOdoStage: true,
          pendingOdoAt: true,
          driver: { select: { telegramChatId: true } },
          request: { select: { docNumber: true, status: true } },
        },
      });
    } catch {
      return 0; // a lookup failure must never break the scheduler
    }
    let sent = 0;
    for (const row of rows) {
      const chatId: string | null = row.driver?.telegramChatId ?? null;
      const status: string = row.request?.status ?? '';
      if (!chatId || !row.pendingOdoAt) continue;
      // a finished or dropped request has nothing left to nudge
      if (['COMPLETED', 'CANCELLED', 'REJECTED'].includes(status)) continue;
      const key = `${row.id}:${new Date(row.pendingOdoAt).toISOString()}`;
      if (this.kiloNudged.has(key)) continue;
      const doc = escapeHtml(row.request?.docNumber ?? '');
      const stage = row.pendingOdoStage === 'READY' ? 'READY' : 'BACK';
      const text =
        stage === 'READY'
          ? [
              `⏳ <b>သတိပေးချက် — ${doc}</b>`,
              `odometer (kilo) ဓာတ်ပုံနှင့် ဂဏန်း မပို့ရသေးပါ။`,
              `ဒါကြောင့် <b>"🚦 Ready"</b> ကို မမှတ်ရသေးဘဲ ခရီးစဉ် မစရသေးပါ။`,
              ``,
              `odometer ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷 ပြီးရင် ဂဏန်း ရိုက်ထည့်ပါ။`,
              `(မလုပ်တော့ရင် /cancel — Administration က ဆက်လုပ်နိုင်ပါတယ်)`,
            ].join('\n')
          : [
              `⏳ <b>သတိပေးချက် — ${doc}</b>`,
              `ပြန်ရောက် odometer (kilo) ဓာတ်ပုံနှင့် ဂဏန်း မပို့ရသေးပါ။`,
              `ဒါကြောင့် <b>"🏁 Back at Office"</b> ကို မမှတ်ရသေးဘဲ ခရီးစဉ် မပိတ်ရသေးပါ။`,
              ``,
              `odometer ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷 ပြီးရင် ဂဏန်း ရိုက်ထည့်ပါ။`,
              `(မလုပ်တော့ရင် /cancel — Administration က ဆက်လုပ်နိုင်ပါတယ်)`,
            ].join('\n');
      const ok = await this.telegram.sendRaw(chatId, text).catch(() => false);
      if (ok) {
        this.kiloNudged.set(key, now);
        sent++;
        this.logger.log(`[cars] kilo nudge sent — ${row.request?.docNumber ?? row.id} (${stage})`);
      }
    }
    return sent;
  }

  /**
   * A capture that never completes is the ONE hold with no exit of its own.
   *
   * `outOnRoadWhere` counts an armed Ready as departure (audit P1-1), so the
   * janitor deliberately refuses to free such a car — it may be on the road, and
   * freeing it is the CAR-202611-0039 double-booking. But the driver's single
   * 15-minute nudge can be missed, and `escalateOverdueRunning` only speaks after
   * the booking window ends (+2 h). For a multi-day booking that leaves the car
   * reserved and silent for days: nobody can see that the capture died.
   *
   * So tell Administration once (repeat at most every 12 h): the reading or a
   * manual close is their call. Do NOT auto-release — that would hand a car that
   * is probably still out to the next requester.
   */
  @Cron('0 20 * * * *') // hourly, just after escalateOverdueRunning
  async escalateStalledCapture(): Promise<number> {
    let rows: any[] = [];
    try {
      rows = await this.prisma.carAssignment.findMany({
        where: {
          releasedAt: null,
          pendingOdoStage: 'READY',
          driverArrivedAt: null,
          driverBackAtOfficeAt: null,
          endOdoAt: null,
          pendingOdoAt: { lte: new Date(Date.now() - KILO_STALL_AFTER_MS) },
        },
        orderBy: { pendingOdoAt: 'asc' },
        take: 50,
        select: {
          id: true,
          requestId: true,
          pendingOdoAt: true,
          driver: { select: { name: true } },
          vehicle: { select: { vehicleNo: true } },
          request: { select: { docNumber: true, status: true } },
        },
      });
    } catch {
      return 0; // a lookup failure must never break the scheduler
    }
    let sent = 0;
    const now = new Date();
    for (const row of rows) {
      // a finished or dropped request has nothing left to escalate
      if (row.request?.status !== 'IN_PROGRESS' || !row.pendingOdoAt) continue;
      const recent = await this.prisma.auditLog
        .findFirst({
          where: {
            action: 'CAR_CAPTURE_STALLED',
            recordId: row.requestId,
            createdAt: { gte: new Date(now.getTime() - 12 * 3600 * 1000) },
          },
          select: { id: true },
        })
        .catch(() => null);
      if (recent) continue;
      const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
      if (!adminIds.length) continue; // nothing written — retry next tick
      const waited = Math.round((now.getTime() - new Date(row.pendingOdoAt).getTime()) / 60000);
      const doc = row.request.docNumber;
      await this.notifications.notifyMany(adminIds, {
        type: 'ESCALATED' as never,
        title: `Odometer not captured — ${doc}`,
        body: `${row.driver?.name ?? 'The driver'} tapped Ready ${waited} min ago but the dashboard photo + number never arrived, so the trip is not started. ${row.vehicle?.vehicleNo ?? 'The car'} is treated as out on the road and stays reserved. Get the reading, or close the trip manually from the request page.`,
        link: `/requests/${row.requestId}`,
        requestId: row.requestId,
      });
      await this.prisma.auditLog
        .create({
          data: {
            action: 'CAR_CAPTURE_STALLED',
            module: 'CARS',
            recordId: row.requestId,
            newValue: { assignmentId: row.id, minutesWaiting: waited, auto: true },
          },
        })
        .catch(() => undefined);
      sent++;
      this.logger.log(`[cars] stalled capture escalated — ${doc} (${waited} min)`);
    }
    return sent;
  }

  /**
   * Driver-not-started escalation (Plan §22): an assignment whose trip window
   * has already begun but whose driver has never acknowledged it (no ✓ Noted)
   * — ping the driver directly on Telegram and raise it to Administration.
   * Idempotent per stage: at most one DRIVER_NUDGE per request per day
   * (recent one is re-sent as a Telegram nudge, not a fresh bell).
   */
  @Cron('0 */30 * * * *') // same cadence as releaseExpired — every 30 min
  async escalateUnacknowledged() {
    try {
      const now = new Date();
      // window started 15+ min ago and ends in the future (still relevant), or
      // started within the last 24h (covers overnight/late trips after the fact)
      const windowStart = new Date(now.getTime() - 24 * 3600 * 1000);

      const overdue = await this.prisma.carAssignment.findMany({
        where: {
          releasedAt: null,
          trip: null, // no CarTrip row at all == trip never started
          driverNotedAt: null, // the driver has not even tapped "✓ Noted" —
          // without this filter a driver who DID acknowledge (Noted/Arrived) but
          // has not started the trip yet got nagged + escalated every 30 minutes
          request: { carRequest: { startDate: { lte: new Date(now.getTime() - 15 * 60 * 1000), gte: windowStart } } },
        },
        include: {
          driver: { select: { id: true, name: true, telegramChatId: true } },
          vehicle: { select: { vehicleNo: true, brandModel: true } },
          request: {
            select: { docNumber: true, requester: { select: { fullName: true } }, carRequest: { select: { startDate: true, pickupLocation: true, destination: true } } },
          },
        },
      });

      for (const a of overdue) {
        if (!a.driver) continue; // defensive — assignment without a driver should not exist
        if (a.driverNotedAt || a.driverArrivedAt) continue; // acknowledged late/in between runs — skip (defensive second line)
        const cr = a.request.carRequest;
        const when = cr?.startDate ? yangonShort(new Date(cr.startDate)) : 'the scheduled time';
        const pickup = cr?.pickupLocation ?? '—';
        const dest = cr?.destination ?? '—';

        // 1) driver nudge — direct Telegram message to the driver's chat
        if (a.driver.telegramChatId) {
          await this.telegram.sendRaw(
            a.driver.telegramChatId,
            [
              `⏰ <b>သတိပေးချက် — ${escapeHtml(a.request.docNumber)}</b>`,
              `သင့်ခရီးစဉ်ကို ${escapeHtml(when)} မှာ စတင်ခဲ့ပြီး ဖြစ်ပေမယ့် လက်ခံကြောင်း (acknowledge) မလုပ်ရသေးပါ။`,
              ``,
              `📍 ကားထွက်မည့်နေရာ: ${escapeHtml(pickup)}`,
              `🗺 သွားရမည့်နေရာ: ${escapeHtml(dest)}`,
              ``,
              `ခရီးစဉ်ကို ကြည့်ပြီး <b>"✓ Noted"</b> ကို နှိပ်ပေးပါ၊ ဒါမှ Administration က သင်ခရီးစဉ်ကို သိရှိကြောင်း သိပါမယ်။`,
            ].join('\n'),
          ).catch(() => undefined);
        }

        // 2) Administration escalation — idempotent: at most one per request per day
        const recent = await this.prisma.notification.findFirst({
          where: {
            type: 'ESCALATED' as never,
            requestId: a.requestId,
            createdAt: { gte: new Date(now.getTime() - 24 * 3600 * 1000) },
          },
          select: { id: true },
        });
        if (recent) continue;

        // RBAC-native: whoever can assign cars/trips gets the no-ack escalation
        const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
        const title = `Driver has not acknowledged — ${a.request.docNumber}`;
        const body = `${a.driver.name} has not tapped ✓ Noted for the trip that started ${when} (vehicle ${a.vehicle?.vehicleNo ?? '—'}). ${a.driver.telegramChatId ? 'Driver was reminded on Telegram.' : 'Driver has no Telegram link — reach them directly.'}`;
        await this.notifications.notifyMany(adminIds, {
          type: 'ESCALATED' as never,
          title,
          body,
          link: `/requests/${a.requestId}`,
          requestId: a.requestId,
        });
        await this.auditNudge(a.requestId, a.driver.name);
        this.logger.log(`escalated unacknowledged trip ${a.request.docNumber} (driver ${a.driver.name})`);
      }
    } catch (e) {
      this.logger.warn(`escalateUnacknowledged failed: ${(e as Error).message}`);
    }
  }

  private async auditNudge(requestId: string, driverName: string) {
    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'TRIP_DRIVER_NUDGED', module: 'CARS', recordId: requestId,
          newValue: { driver: driverName },
        },
      });
    } catch {
      /* audit must never break the escalation */
    }
  }

  /**
   * Auto-close: assignments whose request window ended with no recorded trip
   * activity keep the vehicle IN_USE forever. Three outcomes:
   *  • driver tapped "🏁 Back at Office" → the ride ended properly — the janitor
   *    only finalises the bookkeeping (releasedAt was deliberately left open so
   *    the Back-at-Office exemption queries in cars.service keep working until
   *    this sweep) and sends NO "never tapped" notice (the Back-at-Office path
   *    already notified requester + Administration).
   *  • Noted/Ready tapped (but not Back at Office) → the trip HAPPENED — close
   *    it COMPLETED (the old code flipped these back to APPROVED, so finished
   *    rides reappeared in the "waiting for vehicle" list a day later).
   *  • never acknowledged → the ride plausibly never happened — release the
   *    vehicle back to the pool and re-await assignment (APPROVED).
   * All paths free the DRIVER. Trips genuinely on the road (trip STARTED) are
   * left alone.
   */
  @Cron('0 */30 * * * *')
  async releaseExpired() {
    const now = new Date();
    // Late-return buffer: a driver who finishes the ride a few minutes after the
    // planned end taps Noted/Ready/Back on his phone. Releasing exactly on the
    // clock turned those taps into a released booking and a re-queued request
    // (CAR-202611-0005: released 10:30, "Back at Office" 10:40). Give the
    // driver this much room before the booking goes back to the pool.
    const RELEASE_GRACE_MS = 15 * 60 * 1000;
    const releaseAfter = new Date(now.getTime() - RELEASE_GRACE_MS);

    const stuck = await this.prisma.carAssignment.findMany({
      where: {
        releasedAt: null,
        // link via requestId — carAssignment.carRequestId is not always set.
        // A ⏰ ETA past the planned end keeps the assignment out of the janitor
        // until the ETA passes (Back at Office remains the early exit).
        AND: [
          {
            OR: [
              { request: { carRequest: { endDate: { lt: releaseAfter } } }, estimatedReturnAt: null },
              { estimatedReturnAt: { lt: releaseAfter } },
            ],
          },
          { OR: [{ trip: null }, { trip: { status: 'NOT_STARTED' } }] },
          // A requester-reported ⏰ wait is a hold the janitor must honour: the
          // pickers already treat it as the effective end (effectiveEnd()), but
          // this sweep only looked at the planned end / driver ETA, so a 30-minute
          // wait was cut short by the fixed 15-minute grace (audit P1-4).
          { OR: [{ requesterDelayUntil: null }, { requesterDelayUntil: { lt: releaseAfter } }] },
        ],
      },        include: {
        vehicle: { select: { vehicleNo: true } },
        driver: { select: { name: true } },
        request: { select: { docNumber: true, requesterId: true, carRequest: { select: { endDate: true, sharedTripId: true } } } },
      },
    });

    for (const a of stuck) {
      // The sweep can be looking at a dead row while the SAME car or driver has
      // already been handed to the next trip. Writing AVAILABLE there made the
      // fleet show an in-use car as free; the janitor now only frees what nobody
      // else still holds (a shared-ride partner is the same ride, not a rival).
      const held = await this.otherLiveHolders(a);
      // built lazily: the shared-trip branch below skips the driver release, and
      // creating the promise up-front would still run it in a mocked/test client
      const freedDriver = () => (a.driverId && !held.driver
        ? [this.prisma.driver.update({ where: { id: a.driverId }, data: { status: 'AVAILABLE' } })]
        : []);
      const freedVehicle = () => (a.vehicleId && !held.vehicle
        ? [this.prisma.vehicle.update({ where: { id: a.vehicleId }, data: { status: 'AVAILABLE' } })]
        : []);
      if (a.driverBackAtOfficeAt) {
        // Driver DID tap "🏁 Back at Office" — the car was freed and the request
        // completed at that moment; this sweep only closes the assignment row.
        // Sending the "never tapped Back at Office" notice here produced the
        // contradictory 🏁-then-🤖 message pair (CAR-202610-0022).
        await this.prisma.$transaction([
          this.prisma.carAssignment.update({ where: { id: a.id }, data: { releasedAt: now, estimatedReturnAt: null } }),
          ...freedVehicle(),
          ...freedDriver(),
          this.prisma.carRequest.update({ where: { requestId: a.requestId }, data: { status: 'COMPLETED' } }),
          this.prisma.requestDocument.update({ where: { id: a.requestId }, data: { status: 'COMPLETED' } }),
        ]);
        await this.prisma.auditLog
          .create({
            data: {
              action: 'REQUEST_AUTO_COMPLETED', module: 'CARS', recordId: a.requestId,
              newValue: { reason: 'Back at Office tapped — janitor finalised the assignment', auto: true },
            },
          })
          .catch(() => undefined);
        console.log(`[cars] finalised back-at-office assignment ${a.request.docNumber} (no notice — driver did tap)`);
        continue;
      }
      // SHARED ride (one car+driver serving several requests, sharedTripId): the
      // group ends together. A member whose own window closed early must NOT be
      // re-queued while its partner is still riding — that cleared its vehicle
      // link and the panel then claimed "no vehicle was assigned" for a ride that
      // already ran (CAR-202610-0084 next to CAR-202610-0081).
      if (a.request.carRequest?.sharedTripId) {
        const peers = await this.prisma.carAssignment.findMany({
          where: {
            requestId: { not: a.requestId },
            request: { carRequest: { sharedTripId: a.request.carRequest.sharedTripId } },
          },
          select: {
            releasedAt: true, driverBackAtOfficeAt: true, driverNotedAt: true, driverArrivedAt: true,
            request: { select: { docNumber: true } },
          },
        });
        if (peers.some((p) => p.releasedAt === null)) {
          console.log(`[cars] shared-trip member ${a.request.docNumber} kept live — partner still riding`);
          continue;
        }
        const rode = peers.some((p) => p.driverBackAtOfficeAt || p.driverNotedAt || p.driverArrivedAt);
        if (rode) {
          // the group's ride happened → close this member COMPLETED and KEEP the
          // vehicle/driver link so the panel still shows the shared car
          await this.prisma.$transaction([
            this.prisma.carAssignment.update({ where: { id: a.id }, data: { releasedAt: now, estimatedReturnAt: null } }),
            this.prisma.carRequest.update({ where: { requestId: a.requestId }, data: { status: 'COMPLETED' } }),
            this.prisma.requestDocument.update({ where: { id: a.requestId }, data: { status: 'COMPLETED' } }),
          ]);
          await this.prisma.auditLog
            .create({
              data: {
                action: 'REQUEST_AUTO_COMPLETED', module: 'CARS', recordId: a.requestId,
                newValue: {
                  reason: 'Shared ride completed with its group — janitor finalised this member',
                  auto: true,
                  sharedWith: peers.map((p) => p.request.docNumber),
                },
              },
            })
            .catch(() => undefined);
          console.log(`[cars] shared-trip member ${a.request.docNumber} closed COMPLETED with its group`);
          continue;
        }
      }
      // The convoy branch ABOVE must stay first: "Back at Office" is a per-row
      // stamp (telegram.manualAck stamps one row, and captureOdometer copies the
      // reading — not the tap — to the partner rows), so a convoy partner whose
      // own window closed early can carry no evidence on its row while the group
      // has long returned. Holding it here instead of closing it with its group
      // would keep that row live for ever.
      if (isOutOnRoad(a)) {
        // The ride left the office and never came back: hold instead of closing.
        // "Noted/Ready" only says the driver acknowledged the trip; the proof of
        // return is the 🏁 Back tap or a return reading, and neither happened.
        if (a.vehicleId) {
          await this.prisma.vehicle
            .update({ where: { id: a.vehicleId }, data: { status: 'IN_USE' } })
            .catch(() => undefined);
        }
        await this.auditHeldOnce(a);
        continue;
      }
      if (a.driverNotedAt || a.driverArrivedAt) {
        // driver confirmed the ride → complete it, do NOT re-await a car
        await this.prisma.$transaction([
          this.prisma.carAssignment.update({ where: { id: a.id }, data: { releasedAt: now, estimatedReturnAt: null } }),
          ...freedVehicle(),
          ...freedDriver(),
          this.prisma.carRequest.update({ where: { requestId: a.requestId }, data: { status: 'COMPLETED' } }),
          this.prisma.requestDocument.update({ where: { id: a.requestId }, data: { status: 'COMPLETED' } }),
        ]);
        // same audit + requester notice the Back-at-Office path writes
        await this.prisma.auditLog.create({
          data: {
            action: 'REQUEST_AUTO_COMPLETED', module: 'CARS', recordId: a.requestId,
            newValue: { reason: 'Window ended without "Back at Office" — auto-closed', auto: true },
          },
        }).catch(() => undefined);
        await this.prisma.notification.create({
          data: {
            userId: a.request.requesterId,
            type: 'TRIP_COMPLETED' as never,
            title: `✅ Trip completed — ${a.request.docNumber}`,
            body: 'The trip window ended, so the request was closed automatically.',
            link: `/requests/${a.requestId}`,
            requestId: a.requestId,
          },
        }).catch(() => undefined);
        // same Telegram mirror the Back-at-Office completion sends (best-effort)
        await this.telegram
          .mirrorToUser(a.request.requesterId, `✅ Trip completed — ${a.request.docNumber}`, 'The trip window ended, so the request was closed automatically.', `/requests/${a.requestId}`, 'TRIP_COMPLETED')
          .catch(() => undefined);
        // Administration learns IMMEDIATELY (not only at the 17:30 digest) that
        // the driver never tapped "🏁 Back at Office" and the ride was auto-closed
        try {
          const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
          await this.notifications.notifyMany(adminIds.filter((id) => id !== a.request.requesterId), {
            type: 'TRIP_COMPLETED' as never,
            title: `🤖 Auto-closed — ${a.request.docNumber}`,
            body: `${a.driver?.name ?? 'The driver'} never tapped "🏁 Back at Office" and the window ended, so the ride was closed and ${a.vehicle?.vehicleNo ?? 'the vehicle'} returned to the pool automatically.`,
            link: `/requests/${a.requestId}`,
            requestId: a.requestId,
          });
        } catch { /* best-effort */ }
        console.log(`[cars] auto-COMPLETED ${a.request.docNumber} (driver acknowledged, window over)`);
      } else {
        // mirror the release on the car row and the base document (back to APPROVED,
        // awaiting a new assignment)
        await this.prisma.$transaction([
          this.prisma.carAssignment.update({ where: { id: a.id }, data: { releasedAt: now, estimatedReturnAt: null } }),
          ...freedVehicle(),
          ...freedDriver(),
          this.prisma.carRequest.update({ where: { requestId: a.requestId }, data: { vehicleId: null, driverId: null, status: 'APPROVED' } }),
          this.prisma.requestDocument.update({ where: { id: a.requestId }, data: { status: 'APPROVED' } }),
        ]);
        // Unlinking the car is right (it goes back to the pool) but silent: the
        // row then reads "vehicle not assigned" even though Administration did
        // assign one, so a dispatch that did happen looked like one that never
        // did. The assignment row keeps the history — say what happened, once,
        // where Administration will actually read it.
        await this.prisma.auditLog.create({
          data: {
            action: 'CAR_TRIP_WINDOW_RELEASED', module: 'CARS', recordId: a.requestId,
            newValue: {
              reason: 'Window ended with no driver confirmation — vehicle and driver released',
              vehicleId: a.vehicleId, driverId: a.driverId, vehicleNo: a.vehicle?.vehicleNo ?? null,
              driverName: a.driver?.name ?? null, auto: true,
            },
          },
        }).catch(() => undefined);
        try {
          const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
          await this.notifications.notifyMany(adminIds.filter((id) => id !== a.request.requesterId), {
            type: 'TRIP_COMPLETED' as never,
            title: `Window ended — ${a.request.docNumber}`,
            body: `${a.vehicle?.vehicleNo ?? 'The vehicle'} / ${a.driver?.name ?? 'the driver'} were assigned, but nobody confirmed the trip, so the booking was released and the car returned to the pool. Assign again if the ride still has to happen.`,
            link: `/requests/${a.requestId}`,
            requestId: a.requestId,
          });
        } catch { /* best-effort — the release itself already succeeded */ }
        console.log(`[cars] released ${a.request.docNumber} at window end (no driver confirmation)`);
      }
    }
    await this.freeOrphanedDrivers();
    await this.renormalizeVehicleStatuses();
    await this.pruneOrphanSharedGroups();
  }

  /**
   * One `CAR_OVERDUE_RETURN_HELD` row per request per 12 h — the same throttle
   * style `escalateOverdueRunning` uses for its ESCALATED notice, so a 30-minute
   * sweep cannot flood the audit trail with the same hold. Never throws: the
   * hold itself is the status write above, this is only the trail.
   */
  private async auditHeldOnce(a: {
    requestId: string;
    vehicleId: string | null;
    driverId: string | null;
    request: { docNumber: string; carRequest?: { endDate: Date } | null };
  }): Promise<void> {
    try {
      const since = new Date(Date.now() - 12 * 3600 * 1000);
      const recent = await this.prisma.auditLog.findFirst({
        where: { action: 'CAR_OVERDUE_RETURN_HELD', recordId: a.requestId, createdAt: { gte: since } },
        select: { id: true },
      });
      if (recent) return;
      const endDate = a.request.carRequest?.endDate ?? null;
      await this.prisma.auditLog.create({
        data: {
          action: 'CAR_OVERDUE_RETURN_HELD', module: 'CARS', recordId: a.requestId,
          newValue: {
            reason: 'Window ended with the ride still out and no "Back at Office" tap — vehicle held IN_USE, manual close required',
            vehicleId: a.vehicleId,
            driverId: a.driverId,
            endDate: endDate ? endDate.toISOString() : null,
            minutesOver: endDate ? Math.round((Date.now() - endDate.getTime()) / 60000) : null,
            auto: true,
          },
        },
      });
      console.log(`[cars] holding ${a.request.docNumber} — ride out past window, no Back tap`);
    } catch {
      /* best-effort — a missing audit must not stop the sweep */
    }
  }

  /**
   * Does another live assignment still hold this car or driver? Rows already
   * released, or already back at the office, are done; a peer in the SAME
   * sharedTripId group is the same physical ride, not a rival claim.
   *
   * Deliberately conservative: a row the current sweep has not touched yet
   * still counts as a holder, so the janitor never yanks a car out from under
   * a trip — renormalizeVehicleStatuses/freeOrphanedDrivers correct the flag
   * afterwards if nothing really holds it.
   */
  private async otherLiveHolders(a: {
    id: string;
    vehicleId: string | null;
    driverId: string | null;
    request: { carRequest?: { sharedTripId: string | null } | null };
  }): Promise<{ vehicle: boolean; driver: boolean }> {
    if (!a.vehicleId && !a.driverId) return { vehicle: false, driver: false };
    const group = a.request.carRequest?.sharedTripId ?? null;
    const rows = await this.prisma.carAssignment.findMany({
      where: {
        id: { not: a.id },
        releasedAt: null,
        driverBackAtOfficeAt: null,
        OR: [
          ...(a.vehicleId ? [{ vehicleId: a.vehicleId }] : []),
          ...(a.driverId ? [{ driverId: a.driverId }] : []),
        ],
      },
      select: {
        vehicleId: true,
        driverId: true,
        request: { select: { carRequest: { select: { sharedTripId: true } } } },
      },
    });
    const others = rows.filter((r) => !(group && r.request?.carRequest?.sharedTripId === group));
    return {
      vehicle: !!a.vehicleId && others.some((r) => r.vehicleId === a.vehicleId),
      driver: !!a.driverId && others.some((r) => r.driverId === a.driverId),
    };
  }

  /**
   * Self-heal: drivers stuck ON_TRIP with no live IN_PROGRESS ride (leftovers
   * from the pre-fix cancel/auto-release paths, or manual edits). Available
   * again — a driver marked busy with nothing to drive is invisible to the
   * assign pickers. Runs at the tail of releaseExpired, never throws.
   */
  private async freeOrphanedDrivers() {
    try {
      const now = new Date();
      const stuckDrivers = await this.prisma.driver.findMany({
        where: {
          status: 'ON_TRIP',
          NOT: { carAssignments: { some: { releasedAt: null, request: { status: 'IN_PROGRESS' } } } },
        },
        select: { id: true, name: true },
      });
      for (const d of stuckDrivers) {
        await this.prisma.driver.update({ where: { id: d.id }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
        await this.prisma.auditLog.create({
          data: { action: 'DRIVER_AUTO_FREED', module: 'CARS', recordId: d.id, newValue: { reason: 'No active assignment — auto-freed by janitor cron' } },
        }).catch(() => undefined);
        this.logger.log(`freed orphaned ON_TRIP driver ${d.name}`);
      }
    } catch (e) {
      this.logger.warn(`freeOrphanedDrivers failed: ${(e as Error).message}`);
    }
  }

  /**
   * Self-heal for vehicles: a car whose DB status still says IN_USE but which
   * has no live claim on it (no active booking covering/after now, no STARTED
   * trip) is physically back in the pool — the flag is an artifact (e.g. a
   * release whose AVAILABLE write was lost, 2P2942 stuck BOOKED Oct 2-6).
   * Mirrors freeOrphanedDrivers: repairs the DB column so assignment pickers
   * and any other DB-status reader see the truth. Never throws.
   */
  private async renormalizeVehicleStatuses() {
    try {
      const now = new Date();
      const inUse = await this.prisma.vehicle.findMany({
        where: { status: 'IN_USE' },
        select: {
          id: true, vehicleNo: true,
          carRequests: { where: { request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as never } } }, select: { startDate: true, endDate: true } },
          // a held ride is live too: releasedAt/back/return are all empty and the
          // sweep already excluded a STARTED trip, so without the ride-evidence
          // arm this self-heal would free the held car every 30 minutes (and log
          // a VEHICLE_AUTO_FREED for it). The predicate is imported, not copied:
          // the armed READY capture (P1-1) has to arrive here with the rest.
          assignments: {
            where: liveRideWhere,
            select: { id: true },
          },
        },
      });
      for (const v of inUse) {
        const hasLive = v.carRequests.some((b) => new Date(b.endDate) >= now) || v.assignments.length > 0;
        if (!hasLive) {
          await this.prisma.vehicle.update({ where: { id: v.id }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
          await this.prisma.auditLog.create({
            data: { action: 'VEHICLE_AUTO_FREED', module: 'CARS', recordId: v.id, newValue: { reason: 'Status said IN_USE with no live booking/trip — renormalized by janitor cron' } },
          }).catch(() => undefined);
          this.logger.log(`renormalized vehicle ${v.vehicleNo} IN_USE → AVAILABLE (no live booking/trip)`);
        }
      }
    } catch (e) {
      this.logger.warn(`renormalizeVehicleStatuses failed: ${(e as Error).message}`);
    }
  }

  /**
   * Self-heal for shared-trip stamps: a group is a GROUP of requests riding one
   * car+driver, so a stamp left on a single row is meaningless. CarService prunes
   * its own groups inside the release/cancel/reassign transaction; this sweep
   * covers what those paths (or older data) could not — every group whose member
   * count dropped to one loses its stamp, so the panel stops badging a plain
   * booking as shared and overlaps() stops handing it group exemptions.
   */
  private async pruneOrphanSharedGroups() {
    try {
      const groups = await this.prisma.carRequest.groupBy({
        by: ['sharedTripId'],
        where: { sharedTripId: { not: null } },
        _count: { _all: true },
      });
      const lone = groups
        .filter((g) => g._count._all === 1 && g.sharedTripId)
        .map((g) => g.sharedTripId as string);
      if (lone.length === 0) return;
      const cleared = await this.prisma.carRequest.updateMany({
        where: { sharedTripId: { in: lone } },
        data: { sharedTripId: null },
      });
      this.logger.log(`cleared ${cleared.count} orphaned shared-trip stamp(s) (group left with one member)`);
    } catch (e) {
      this.logger.warn(`pruneOrphanSharedGroups failed: ${(e as Error).message}`);
    }
  }

  /**
   * "Start time passed" — the missing first rung of the request ladder.
   * Reported case: CAR-202610-0076 was due 28 Oct 15:30 and the requester
   * heard nothing while it sat unapproved; the only notice that ever fires is
   * the expiry bell 24h AFTER the window closed (expireStaleRequests below).
   *
   * Two dead ends are caught the moment the scheduled start arrives:
   *   • SUBMITTED/PENDING_APPROVAL — the trip cannot start on time, nobody told them
   *   • APPROVED with no vehicle — approved, but Administration never picked a car
   *     (an assignment still open means the Back-at-Office flow owns it, not this)
   *
   * One START_PASSED bell per request, ever — so a 5-minute sweep is free to
   * repeat and never nags. Ladder: T+start → this bell, window-end +24h →
   * expireStaleRequests (CANCELLED + "⌛ Request expired").
   */
  @Cron('0 */5 * * * *') // every 5 min — "immediately" from the requester's side
  async startPassedNudge() {
    try {
      const now = new Date();
      const overdue = await this.prisma.carRequest.findMany({
        where: {
          startDate: { lte: now },
          OR: [
            { request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL'] as never } } },
            { request: { status: 'APPROVED' as never }, vehicleId: null },
          ],
          // a live assignment belongs to the trip itself, not to this sweep
          NOT: { request: { carAssignment: { releasedAt: null } } },
        },
        select: {
          startDate: true,
          vehicleId: true,
          request: { select: { id: true, docNumber: true, status: true, requesterId: true } },
        },
        orderBy: { startDate: 'asc' },
        take: 100,
      });

      let sent = 0;
      let adminPinged = 0;
      for (const r of overdue) {
        const when = yangonShort(r.startDate);
        // idempotency: at most one START_PASSED bell per request
        const existing = await this.prisma.notification.findFirst({
          where: { requestId: r.request.id, type: 'START_PASSED' as never },
          select: { id: true },
        });
        if (!existing) {
          const pending = r.request.status !== 'APPROVED';
          const body = pending
            ? `Your car request for ${when} is still awaiting approval, so the trip could not start on time. Contact Administration — or submit a new request — if you still need the vehicle.`
            : `Your car request for ${when} was approved, but no vehicle was assigned before the start time passed. Contact Administration: the trip needs to be re-planned.`;
          await this.notifications.notify({
            userId: r.request.requesterId,
            type: 'START_PASSED' as never,
            title: `⏳ Start time passed — ${r.request.docNumber}`,
            body,
            link: `/requests/${r.request.id}`,
            requestId: r.request.id,
          });
          sent++;
        }

        // APPROVED + no car at start time: the requester cannot fix this — only
        // Administration can assign a vehicle (or cancel). Their ping is checked
        // INDEPENDENTLY of the requester's bell: that one may already have fired
        // while the request was still pending approval (CAR-202610-0080), which
        // must not swallow the admin notice. Once per request, ever.
        if (r.request.status === 'APPROVED') {
          const adminSeen = await this.prisma.notification.findFirst({
            where: { requestId: r.request.id, type: 'ADMIN_UNASSIGNED' as never },
            select: { id: true },
          });
          if (!adminSeen) {
            const admins = (await this.permissions.usersWithPermissions(['cars.assign']))
              .filter((id) => id !== r.request.requesterId);
            if (admins.length > 0) {
              await this.notifications.notifyMany(admins, {
                type: 'ADMIN_UNASSIGNED' as never,
                title: `🚗 No vehicle assigned — ${r.request.docNumber}`,
                body: `Approved, but ${when} passed without a car being assigned. Assign a vehicle or cancel it so the requester is not left waiting.`,
                link: '/car-requests',
                requestId: r.request.id,
              });
              adminPinged++;
            }
          }
        }
      }
      if (sent > 0) this.logger.log(`sent ${sent} start-passed notice(s) for overdue car request(s)`);
      if (adminPinged > 0) this.logger.log(`pinged Administration about ${adminPinged} approved-unassigned request(s) past start time`);
    } catch (e) {
      this.logger.warn(`startPassedNudge failed: ${(e as Error).message}`);
    }
  }

  /**
   * Expire forgotten requests: a car request whose window ended MORE than 24h
   * ago and that never got a vehicle (or never got approved) can no longer
   * happen — the rider forgot to cancel. Close it CANCELLED with an audit
   * trail and tell the requester, so Administration's waiting lists only ever
   * contain trips that can still be served. Assigned/STARTED rides are never
   * touched (those close via Back-at-Office / the trip form).
   */
  // twice hourly (:05/:35) instead of a single 07:00 tick — the box boots late
  // morning after power cuts, so a once-a-day 07:00 tick kept getting killed
  // before it ever ran; windows ended >24h then sat APPROVED forever
  // (CAR-202610-0007). Same 24h rule, just a cadence that survives reboots.
  @Cron('0 */5 * * * *') // every 5 min — a dead window must leave the queue promptly
  async expireStaleRequests() {
    try {
      const cutoff = new Date(Date.now() - STALE_AFTER_MS);
      const stale = await this.prisma.requestDocument.findMany({
        where: {
          docType: 'CAR_REQUEST',
          status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED'] as never },
          carRequest: { endDate: { lt: cutoff } },
        },
        select: { id: true, docNumber: true, status: true, requesterId: true },
        take: 100,
        orderBy: { updatedAt: 'asc' },
      });
      let expired = 0;
      for (const r of stale) {
        // an APPROVED request with a LIVE assignment belongs to the Back-at-Office
        // flow, not this one — skip it (defensive re-check inside the loop)
        if (r.status === 'APPROVED') {
          const live = await this.prisma.carAssignment.findFirst({ where: { requestId: r.id, releasedAt: null }, select: { id: true } });
          if (live) continue;
        }
        // was a car ever sent? "nobody assigned one" and "assigned, but the driver
        // never confirmed" are different stories and must read differently
        const everAssigned = !!(await this.prisma.carAssignment.findFirst({ where: { requestId: r.id }, select: { id: true } }));
        await this.prisma.$transaction([
          this.prisma.requestDocument.update({ where: { id: r.id }, data: { status: 'CANCELLED' } }),
          this.prisma.carRequest.update({ where: { requestId: r.id }, data: { status: 'CANCELLED' } }),
        ]);
        await this.prisma.auditLog.create({
          data: {
            action: 'REQUEST_AUTO_EXPIRED', module: 'CARS', recordId: r.id,
            newValue: {
              reason: everAssigned
                ? 'Window ended without the driver confirmation — closed unserved'
                : 'Window ended without a vehicle — closed unserved',
              wasStatus: r.status, everAssigned,
            },
          },
        }).catch(() => undefined);
        await this.prisma.notification.create({
          data: {
            userId: r.requesterId,
            type: 'CANCELLED' as never,
            title: `Request expired — ${r.docNumber}`,
            body: everAssigned
              ? 'A car and driver were assigned, but the trip was never confirmed. The window has passed, so the request was closed — submit a new one if the ride is still needed.'
              : 'No vehicle was assigned before the trip window ended, so the request was closed automatically. Submit a new request if you still need the car.',
            link: `/requests/${r.id}`,
            requestId: r.id,
          },
        }).catch(() => undefined);
        await this.telegram
          .mirrorToUser(r.requesterId, `⌛ Request expired — ${r.docNumber}`, 'The trip window passed without the request being used, so it was closed automatically. /car နဲ့ အသစ်ပြန်တောင်းနိုင်ပါတယ်။', `/requests/${r.id}`, 'CANCELLED')
          .catch(() => undefined);
        // Administration learns too: an unserved window is a dispatch miss to review
        try {
          const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
          await this.notifications.notifyMany(adminIds.filter((id) => id !== r.requesterId), {
            type: 'CANCELLED' as never,
            title: `Closed unserved — ${r.docNumber}`,
            body: everAssigned
              ? 'A car and driver were assigned but the driver never confirmed the trip, and the window has now passed — the request was closed.'
              : 'The trip window ended with no vehicle assigned, so the request was closed unserved.',
            link: `/requests/${r.id}`,
            requestId: r.id,
          });
        } catch { /* best-effort — the close itself already happened */ }
        expired++;
      }
      if (expired > 0) {
        const hours = Math.round(STALE_AFTER_MS / 3_600_000);
        this.logger.log(`auto-expired ${expired} unserved car request(s) (window ended >${hours}h ago)`);
      }
    } catch (e) {
      this.logger.warn(`expireStaleRequests failed: ${(e as Error).message}`);
    }
  }

  /**
   * T-15 "ending soon" nudge: a live assignment whose window ends within the
   * next 15 minutes pings the driver — "can you make it back on time? If not,
   * tap ⏰ နောက်ကျ and report the new return time." Purpose: the Late button
   * only helps if the driver remembers it BEFORE the window ends. Idempotent
   * per assignment (one WINDOW_ENDING bell ever); the janitor's later sweeps
   * cover whatever the driver does with it.
   */
  @Cron('0 */15 * * * *') // every 15 min at :00/:15/:30/:45 — the tick just before the T-15 point
  async endingSoonNudge() {
    try {
      const now = new Date();
      const soon = new Date(now.getTime() + 15 * 60 * 1000);
      const ending = await this.prisma.carAssignment.findMany({
        where: {
          releasedAt: null,
          driverBackAtOfficeAt: null,
          trip: null, // never started the mileage form
          request: { status: 'IN_PROGRESS', carRequest: { endDate: { gt: now, lte: soon } } },
        },
        include: {
          driver: { select: { id: true, name: true, telegramChatId: true } },
          vehicle: { select: { vehicleNo: true } },
          request: { select: { id: true, docNumber: true, requesterId: true, requester: { select: { fullName: true } } } },
        },
      });
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for (const a of ending) {
        const endAt = await this.prisma.carRequest.findUnique({ where: { requestId: a.request.id }, select: { endDate: true } });
        const end = endAt?.endDate ? new Date(endAt.endDate) : null;
        const when = end ? yangonClock(end) : '—';
        // idempotency: one WINDOW_ENDING bell per assignment ever
        const already = await this.prisma.notification.findFirst({
          where: { type: 'WINDOW_ENDING' as never, requestId: a.request.id },
          select: { id: true },
        });
        if (already) continue;
        await this.prisma.notification.create({
          data: {
            userId: a.request.requesterId,
            type: 'WINDOW_ENDING' as never,
            title: `⏳ Trip ending soon — ${a.request.docNumber}`,
            body: `The vehicle window ends at ${when}. The driver was asked to confirm the return time.`,
            link: `/requests/${a.request.id}`,
            requestId: a.request.id,
          },
        }).catch(() => undefined);
        const driverMsg = [
          `⏳ <b>အချိန်ကုန်တော့မည် — ${escapeHtml(a.request.docNumber)}</b>`,
          `ခရီးစဉ်အတွက် ယူထားသော အချိန် (booking window) သည် ${escapeHtml(when)} မှာ ကုန်ဆုံးပါမယ်။`,
          ``,
          `အချိန်မီ ပြန်ရောက်နိုင်မှာလား?`,
          `• ရောက်နိုင်တယ် — ပြန်ရောက်တာနဲ့ သင့်အတွက် သတ်မှတ်ထားတဲ့ ခရီးစဉ်ပေါ်က <b>"🏁 Back at Office"</b> ကို နှိပ်ပြီး ပြန်ရောက် odometer ဓာတ်ပုံ + ဂဏန်း ပို့ပါ။`,
          `• နောက်ကျမယ် — <b>"⏰ နောက်ကျ"</b> ကို နှိပ်ပြီး ပြန်ရောက်နိုင်မယ့် အချိန်အသစ်ကို အသိပေးပါ၊ ဒါမှ Administration က ကား အပြင်မှာ ရှိနေတုန်းဆိုတာ သိပါမယ်။`,
        ].join('\n');
        if (a.driver?.telegramChatId) {
          await this.telegram.sendRaw(a.driver.telegramChatId, driverMsg).catch(() => undefined);
        } else {
          // no Telegram link — a bell in the driver's AMS account, if any
          const driverUser = await this.prisma.driver.findUnique({ where: { id: a.driver?.id ?? '' }, select: { employee: { select: { user: { select: { id: true } } } } } }).catch(() => null);
          const uid = driverUser?.employee?.user?.id;
          if (uid) {
            await this.prisma.notification.create({
              data: {
                userId: uid,
                type: 'WINDOW_ENDING' as never,
                title: `⏳ ခရီးစဉ် အချိန်ကုန်တော့မည် — ${a.request.docNumber}`,
                body: `ခရီးစဉ်အတွက် ယူထားသော အချိန် (booking window) သည် ${when} မှာ ကုန်ဆုံးပါမယ်။ နောက်ကျမည်ဆိုရင် Administration ကို အသိပေးပါ။`,
                link: `/requests/${a.request.id}`,
                requestId: a.request.id,
              },
            }).catch(() => undefined);
          }
        }
        await this.auditLogCreateSafe(a.request.id, { windowEnd: end });
      }
      if (ending.length > 0) this.logger.log(`ending-soon nudge sent for ${ending.length} assignment(s)`);
    } catch (e) {
      this.logger.warn(`endingSoonNudge failed: ${(e as Error).message}`);
    }
  }

  /**
   * Odometer follow-up: a trip whose stage was tapped but whose car kilo was
   * never recorded has no distance, so the month's total silently loses it.
   * Nudge Administration (cars.assign holders) at most once a day per
   * assignment until the reading arrives; the car panel is one click away.
   */
  @Cron('0 20 * * * *') // hourly at :20 — quiet, and after the shift's rush
  async odometerMissingNudge() {
    try {
      const now = new Date();
      const old = new Date(now.getTime() - 2 * 3600 * 1000); // give the driver time to send it
      const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000);
      // Only the last fortnight is worth chasing. The old query had no age or
      // status filter, so every cancelled October booking whose driver tapped
      // Ready kept waking Administration up daily (119 nudges by November).
      const since = new Date(now.getTime() - 14 * 24 * 3600 * 1000);
      const rows = await this.prisma.carAssignment.findMany({
        where: {
          AND: [
            {
              OR: [
                { driverArrivedAt: { not: null, gte: since, lt: old }, startOdoKm: null },
                { driverBackAtOfficeAt: { not: null, gte: since, lt: old }, endOdoKm: null },
              ],
            },
            { OR: [{ odoNudgeAt: null }, { odoNudgeAt: { lt: dayAgo } }] },
            // a trip that was cancelled or never submitted needs no chase
            { request: { status: { notIn: ['CANCELLED', 'REJECTED', 'DRAFT'] as never[] } } },
          ],
        },
        select: {
          id: true,
          startOdoKm: true,
          endOdoKm: true,
          driver: { select: { name: true } },
          vehicle: { select: { vehicleNo: true } },
          request: { select: { id: true, docNumber: true } },
        },
        orderBy: { driverBackAtOfficeAt: 'desc' },
        take: 50,
      });
      if (rows.length === 0) return;
      const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
      let sent = 0;
      for (const a of rows) {
        const missing: string[] = [];
        if (a.startOdoKm == null) missing.push('departure kilometre (Ready)');
        if (a.endOdoKm == null) missing.push('return kilometre (Back at office)');
        if (missing.length === 0) continue;
        if (adminIds.length > 0) {
          await this.notifications.notifyMany(adminIds, {
            type: REMINDER_TYPE as never,
            title: `Odometer missing — ${a.request.docNumber}`,
            body: `${a.vehicle?.vehicleNo ?? 'The vehicle'}${a.driver?.name ? ` (${a.driver.name})` : ''} has no ${missing.join(' and ')}. Open the car panel, enter the kilo and attach the dashboard photo so the monthly usage stays correct.`,
            link: `/requests/${a.request.id}`,
            requestId: a.request.id,
          }).catch(() => undefined);
        }
        await this.prisma.carAssignment.update({ where: { id: a.id }, data: { odoNudgeAt: now } }).catch(() => undefined);
        await this.prisma.auditLog.create({
          data: { action: 'CAR_ODOMETER_NUDGE', module: 'CARS', recordId: a.request.id, newValue: { missing } as never },
        }).catch(() => undefined);
        sent++;
      }
      if (sent > 0) this.logger.log(`odometer nudge sent for ${sent} assignment(s)`);
    } catch (e) {
      this.logger.warn(`odometerMissingNudge failed: ${(e as Error).message}`);
    }
  }

  private async auditLogCreateSafe(requestId: string, meta: Record<string, unknown>) {
    await this.prisma.auditLog.create({
      data: { action: 'WINDOW_ENDING_NUDGE', module: 'CARS', recordId: requestId, newValue: meta as never },
    }).catch(() => undefined);
  }

  /**
   * 17:30 Yangon day-end digest for Administration: every car assignment that
   * ended its window today without a "🏁 Back at Office" tap, split into held
   * (the janitor kept it live — only the manual close can free it), auto-closed
   * and mileage-open (trip STARTED — awaiting Administration's mileage
   * close-out). One message per cars.assign holder with a Telegram chat; silent
   * when there is nothing to report.
   */
  @Cron('0 30 17 * * *')
  async dayEndDigest() {
    try {
      const now = new Date();
      const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1, 17, 30)); // yesterday 17:30 UTC ≈ today 00:00 Yangon
      const assignments = await this.prisma.carAssignment.findMany({
        where: {
          // Today's misses, PLUS every ride still out from an earlier day: a car
          // nobody closed is an open item until Administration closes it, so it
          // must not drop off this list after one night.
          OR: [
            {
              request: { carRequest: { endDate: { gte: dayStart, lte: now } } },
              OR: [{ driverBackAtOfficeAt: null }, { driverBackAtOfficeAt: { gte: dayStart } }],
            },
            { AND: [liveRideWhere, { request: { status: 'IN_PROGRESS', carRequest: { endDate: { lt: dayStart } } } }] },
          ],
        },
        include: {
          driver: { select: { name: true } },
          vehicle: { select: { vehicleNo: true } },
          trip: { select: { status: true } },
          request: { select: { docNumber: true, status: true, carRequest: { select: { endDate: true } } } },
        },
      });
      const noBack = assignments.filter(
        (a) => !a.driverBackAtOfficeAt && a.request.carRequest && new Date(a.request.carRequest.endDate) <= now &&
          (!a.trip || a.trip.status === 'NOT_STARTED') && ['APPROVED', 'COMPLETED'].includes(a.request.status),
      );
      const mileageOpen = assignments.filter((a) => a.trip?.status === 'STARTED');
      // Held (Step 1): the janitor refuses to auto-close a car that left the
      // office, so the request stays IN_PROGRESS and neither bucket above keeps
      // it — the miss would vanish from the one list Administration reads at
      // 17:30. An ⏰ ETA still in the future means the ride is not overdue yet.
      // The query carries these over from earlier days, so one stuck car nags
      // every evening until it is closed; `isHeldRide` keeps a STARTED trip in
      // the mileage bucket instead of counting it twice.
      const held = assignments.filter(
        (a) => a.request.status === 'IN_PROGRESS' && isOutOnRoad(a) && isHeldRide(a) &&
          !(a.estimatedReturnAt && a.estimatedReturnAt > now),
      );
      if (noBack.length === 0 && mileageOpen.length === 0 && held.length === 0) return;
      const lines: string[] = ['📋 <b>Day-end — trips without "Back at Office"</b>'];
      if (held.length > 0) {
        lines.push('', '<b>🏁 Overdue returns — close with the return km:</b>');
        for (const a of held) {
          // the date, not just a clock time: a car held since Monday must not
          // read like it ended at 17:30 today
          const ended = new Date(a.request.carRequest!.endDate);
          const daysLate = Math.floor((now.getTime() - ended.getTime()) / 86_400_000);
          lines.push(`• ${escapeHtml(a.request.docNumber)} — ${escapeHtml(a.driver?.name ?? 'no driver')} · ${escapeHtml(a.vehicle?.vehicleNo ?? '—')} · ended ${yangonShort(ended)}${daysLate > 0 ? ` · ${daysLate} d late` : ''}`);
        }
      }
      if (noBack.length > 0) {
        lines.push('', '<b>🤖 Auto-closed (window ended, driver never tapped):</b>');
        for (const a of noBack) lines.push(`• ${escapeHtml(a.request.docNumber)} — ${escapeHtml(a.driver?.name ?? 'no driver')} · ${escapeHtml(a.vehicle?.vehicleNo ?? '—')} · ended ${fmtYgn(a.request.carRequest!.endDate)}`);
      }
      if (mileageOpen.length > 0) {
        lines.push('', '<b>🧮 Mileage open (trip STARTED — complete the trip form):</b>');
        for (const a of mileageOpen) lines.push(`• ${escapeHtml(a.request.docNumber)} — ${escapeHtml(a.driver?.name ?? '—')} · ${escapeHtml(a.vehicle?.vehicleNo ?? '—')}`);
      }
      lines.push('', '<i>Ask drivers to tap 🏁 Back at Office right when they return and send the return odometer photo + km — the trip closes and the car frees once both are in.</i>');
      const text = lines.join('\n');
      const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
      const admins = await this.prisma.user.findMany({
        where: { id: { in: adminIds }, telegramChatId: { not: null } },
        select: { telegramChatId: true },
      });
      for (const a of admins) {
        if (a.telegramChatId) await this.telegram.sendRaw(a.telegramChatId, text).catch(() => undefined);
      }
      this.logger.log(`day-end digest sent to ${admins.length} admin(s): ${held.length} overdue, ${noBack.length} auto-closed, ${mileageOpen.length} mileage-open`);
    } catch (e) {
      this.logger.warn(`dayEndDigest failed: ${(e as Error).message}`);
    }
  }

  /**
   * Shift-handover digest (17:00 Yangon — the day shift hands over): today's
   * remaining trips, what is on the road right now (⏰ delays flagged) and
   * vehicles blocked for service/inspection. Administration-only (cars.assign
   * holders with a linked Telegram chat).
   */
  @Cron('0 0 17 * * *')
  async shiftHandoverDigest() {
    try {
      const now = new Date();
      const dayStart = new Date(now);
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

      const liveAssignments = await this.prisma.carAssignment.findMany({
        where: { releasedAt: null, driverBackAtOfficeAt: null },
        include: {
          vehicle: { select: { vehicleNo: true } },
          driver: { select: { name: true } },
          request: { select: { docNumber: true, carRequest: { select: { endDate: true } } } },
        },
      });
      const onRoad = liveAssignments.filter((a) => a.request?.carRequest);
      const delayed = onRoad.filter((a) => a.estimatedReturnAt && new Date(a.estimatedReturnAt) > new Date(a.request.carRequest!.endDate));

      const today = await this.prisma.carRequest.findMany({
        where: {
          request: { status: { in: ['APPROVED', 'IN_PROGRESS'] as never[] } },
          startDate: { gte: now, lt: dayEnd },
          vehicleId: { not: null },
        },
        orderBy: { startDate: 'asc' },
        select: {
          startDate: true,
          vehicle: { select: { vehicleNo: true } },
          driver: { select: { name: true } },
          request: { select: { docNumber: true } },
        },
      });

      const blocked = await this.prisma.vehicleUnavailability.findMany({
        where: { status: 'ACTIVE', startsAt: { lte: now }, endsAt: { gt: now } },
        include: { vehicle: { select: { vehicleNo: true } } },
        orderBy: { endsAt: 'asc' },
      });

      // Today's distance (Yangon day) from the odometer readings — the handover
      // should say how much the fleet actually drove, not only who is still out.
      // A shared ride is one physical drive, so its group counts once.
      const nowY = new Date(Date.now() + 6.5 * 3600 * 1000);
      const yStart = new Date(Date.UTC(nowY.getUTCFullYear(), nowY.getUTCMonth(), nowY.getUTCDate()) - 6.5 * 3600 * 1000);
      const yEnd = new Date(yStart.getTime() + 24 * 3600 * 1000);
      const odoToday = await this.prisma.carAssignment.findMany({
        where: { endOdoAt: { gte: yStart, lt: yEnd }, startOdoKm: { not: null }, endOdoKm: { not: null } },
        select: {
          startOdoKm: true,
          endOdoKm: true,
          vehicle: { select: { vehicleNo: true } },
          carRequest: { select: { sharedTripId: true } },
        },
      }).catch(() => [] as Array<{ startOdoKm: number | null; endOdoKm: number | null; vehicle: { vehicleNo: string } | null; carRequest: { sharedTripId: string | null } | null }>);
      const sharedSeen = new Set<string>();
      const kmByVehicle = new Map<string, number>();
      let todayKm = 0;
      for (const r of odoToday) {
        const group = r.carRequest?.sharedTripId ?? null;
        if (group) {
          if (sharedSeen.has(group)) continue;
          sharedSeen.add(group);
        }
        const km = (r.endOdoKm ?? 0) - (r.startOdoKm ?? 0);
        if (!Number.isFinite(km) || km < 0) continue;
        todayKm += km;
        const plate = r.vehicle?.vehicleNo ?? '—';
        kmByVehicle.set(plate, (kmByVehicle.get(plate) ?? 0) + km);
      }

      if (onRoad.length === 0 && today.length === 0 && blocked.length === 0 && todayKm === 0) {
        this.logger.log('shift-handover digest: nothing to report — skipped');
        return;
      }

      const lines: string[] = [`🔄 <b>Shift handover — ${escapeHtml(yangonClock(now))}</b>`];
      if (onRoad.length > 0) {
        lines.push('', `<b>🚗 On the road (${onRoad.length}):</b>`);
        for (const a of onRoad) {
          const planned = a.request.carRequest ? yangonClock(new Date(a.request.carRequest.endDate)) : '—';
          const eta = a.estimatedReturnAt ? ` · ⏰ ETA ${yangonClock(new Date(a.estimatedReturnAt))}` : '';
          lines.push(`• ${escapeHtml(a.request.docNumber)} — ${escapeHtml(a.vehicle?.vehicleNo ?? '—')} · ${escapeHtml(a.driver?.name ?? 'no driver')} · planned end ${planned}${eta}`);
        }
      }
      if (delayed.length > 0) {
        lines.push('', `<b>⏰ Delayed (${delayed.length}) — driver reported a later return:</b>`);
        for (const a of delayed) lines.push(`• ${escapeHtml(a.request.docNumber)} — ETA ${yangonClock(new Date(a.estimatedReturnAt!))} (planned ${yangonClock(new Date(a.request.carRequest!.endDate))})`);
      }
      if (today.length > 0) {
        lines.push('', `<b>📅 Still to come today (${today.length}):</b>`);
        for (const t of today.slice(0, 10)) {
          lines.push(`• ${yangonClock(new Date(t.startDate))} — ${escapeHtml(t.request.docNumber)} · ${escapeHtml(t.vehicle?.vehicleNo ?? '—')}${t.driver ? ` · ${escapeHtml(t.driver.name)}` : ''}`);
        }
        if (today.length > 10) lines.push(`• …and ${today.length - 10} more`);
      }
      if (blocked.length > 0) {
        lines.push('', `<b>🛠 Blocked vehicles (${blocked.length}):</b>`);
        for (const u of blocked) lines.push(`• ${escapeHtml(u.vehicle?.vehicleNo ?? '—')} — ${escapeHtml(u.reason || 'Unavailable')} · until ${yangonClock(new Date(u.endsAt))}`);
      }
      if (todayKm > 0) {
        lines.push('', `<b>🛣️ Today's distance (${todayKm.toLocaleString()} km):</b>`);
        for (const [plate, km] of [...kmByVehicle.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
          lines.push(`• ${escapeHtml(plate)} — ${km.toLocaleString()} km`);
        }
      }
      lines.push('', '<i>⏰ ETA သည် ကား ပြန်ရောက်မည့် ခန့်မှန်းချိန် — Back at Office နှိပ်ပါက အလိုအလျောက် ပျက်ပြယ်မည်။</i>');
      const text = lines.join('\n');
      const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
      const admins = await this.prisma.user.findMany({
        where: { id: { in: adminIds }, telegramChatId: { not: null } },
        select: { telegramChatId: true },
      });
      for (const a of admins) {
        if (a.telegramChatId) await this.telegram.sendRaw(a.telegramChatId, text).catch(() => undefined);
      }
      this.logger.log(`shift-handover digest sent to ${admins.length} admin(s): ${onRoad.length} on-road, ${delayed.length} delayed, ${today.length} upcoming, ${blocked.length} blocked`);
    } catch (e) {
      this.logger.warn(`shiftHandoverDigest failed: ${(e as Error).message}`);
    }
  }

  /**
   * Monday 08:00 Yangon — the week's distance and fuel per vehicle for
   * Administration, with any vehicle running well above the fleet's cost per
   * kilometre flagged (the first sign of a fuel-card or odometer problem).
   * Shared rides count once. Silent when nothing was driven.
   */
  @Cron('0 0 8 * * 1')
  async weeklyUsageDigest() {
    try {
      return await this.sendWeeklyUsageDigestNow();
    } catch (e) {
      this.logger.warn(`weeklyUsageDigest failed: ${(e as Error).message}`);
      return { sent: 0, totalKm: 0, fuelCost: 0, flagged: 0, vehicles: [] as Array<{ plate: string; km: number; fuel: number; perKm: number | null; flagged: boolean }>, preview: '' };
    }
  }

  /**
   * The message itself — the cron above and the Usage tab's "send now" button
   * run the very same code, so what Administration previews is what arrives.
   */
  async sendWeeklyUsageDigestNow() {
    const nowY = new Date(Date.now() + 6.5 * 3600 * 1000);
    const todayStart = new Date(Date.UTC(nowY.getUTCFullYear(), nowY.getUTCMonth(), nowY.getUTCDate()) - 6.5 * 3600 * 1000);
    const from = new Date(todayStart.getTime() - 7 * 24 * 3600 * 1000);
    const to = todayStart;

    const rows = await this.prisma.carAssignment.findMany({
      where: { endOdoAt: { gte: from, lt: to }, startOdoKm: { not: null }, endOdoKm: { not: null } },
      select: {
        startOdoKm: true,
        endOdoKm: true,
        vehicle: { select: { id: true, vehicleNo: true } },
        carRequest: { select: { sharedTripId: true } },
      },
    });
    // Closed ferry runs are distance too (same rule as the monthly report): a
    // run that returned in the window counts once, an open run is skipped.
    const ferryRows = await (async () => {
      try {
        return await this.prisma.ferryTrip.findMany({
          where: { status: 'CLOSED', endedAt: { gte: from, lt: to }, startOdoKm: { not: null }, endOdoKm: { not: null } },
          select: { vehicleId: true, startOdoKm: true, endOdoKm: true, vehicle: { select: { vehicleNo: true } } },
        });
      } catch {
        return [] as Array<{ vehicleId: string; startOdoKm: number | null; endOdoKm: number | null; vehicle: { vehicleNo: string } | null }>;
      }
    })();
    const fuelRows = await this.prisma.carExpense.findMany({
      where: { type: 'FUEL', expenseDate: { gte: from, lt: to } },
      select: { vehicleId: true, amount: true, litres: true },
    }).catch(() => [] as Array<{ vehicleId: string; amount: unknown; litres: unknown }>);

    const kmByVehicle = new Map<string, { plate: string; km: number }>();
    const sharedSeen = new Set<string>();
    let totalKm = 0;
    for (const r of rows) {
      const id = r.vehicle?.id;
      if (!id) continue;
      const group = r.carRequest?.sharedTripId ?? null;
      if (group) {
        if (sharedSeen.has(group)) continue;
        sharedSeen.add(group);
      }
      const distance = (r.endOdoKm ?? 0) - (r.startOdoKm ?? 0);
      if (!Number.isFinite(distance) || distance < 0) continue;
      const cur = kmByVehicle.get(id) ?? { plate: r.vehicle?.vehicleNo ?? '—', km: 0 };
      cur.km += distance;
      kmByVehicle.set(id, cur);
      totalKm += distance;
    }
    for (const f of ferryRows) {
      if (!f.vehicleId || f.startOdoKm == null || f.endOdoKm == null) continue;
      const distance = f.endOdoKm - f.startOdoKm;
      if (!Number.isFinite(distance) || distance < 0) continue;
      const cur = kmByVehicle.get(f.vehicleId) ?? { plate: f.vehicle?.vehicleNo ?? '—', km: 0 };
      cur.km += distance;
      kmByVehicle.set(f.vehicleId, cur);
      totalKm += distance;
    }
    const fuelByVehicle = new Map<string, number>();
    const litresByVehicle = new Map<string, number>();
    let totalFuel = 0;
    let totalLitres = 0;
    for (const f of fuelRows) {
      if (!f.vehicleId) continue;
      fuelByVehicle.set(f.vehicleId, (fuelByVehicle.get(f.vehicleId) ?? 0) + Number(f.amount));
      totalFuel += Number(f.amount);
      if (f.litres != null) {
        litresByVehicle.set(f.vehicleId, (litresByVehicle.get(f.vehicleId) ?? 0) + Number(f.litres));
        totalLitres += Number(f.litres);
      }
    }
    const ids = [...new Set([...kmByVehicle.keys(), ...fuelByVehicle.keys()])];
    if (ids.length === 0 || (totalKm === 0 && totalFuel === 0)) {
      this.logger.log('weekly usage digest: nothing driven — skipped');
      return { sent: 0, totalKm: 0, fuelCost: 0, flagged: 0, vehicles: [] as Array<{ plate: string; km: number; fuel: number; perKm: number | null; flagged: boolean }>, preview: '' };
    }
    const fleetPerKm = totalKm > 0 && totalFuel > 0 ? totalFuel / totalKm : null;
    const perVehicle = ids
      .map((id) => {
        const km = kmByVehicle.get(id)?.km ?? 0;
        const fuel = Math.round((fuelByVehicle.get(id) ?? 0) * 100) / 100;
        const litres = Math.round((litresByVehicle.get(id) ?? 0) * 100) / 100;
        const perKm = km > 0 && fuel > 0 ? Math.round((fuel / km) * 100) / 100 : null;
        return {
          plate: kmByVehicle.get(id)?.plate ?? '—',
          km,
          fuel,
          litres,
          pricePerLitre: litres > 0 && fuel > 0 ? Math.round((fuel / litres) * 100) / 100 : null,
          perKm,
          flagged: !!perKm && !!fleetPerKm && km >= 50 && perKm > fleetPerKm * 1.3,
        };
      })
      .sort((a, b) => b.km - a.km);

    const lines: string[] = [`🗓️ <b>Weekly fleet usage — ${escapeHtml(yangonShort(from))} → ${escapeHtml(yangonShort(to))}</b>`];
    lines.push(`🛣️ <b>${totalKm.toLocaleString()} km</b> · ⛽ ${Math.round(totalFuel).toLocaleString()} MMK${fleetPerKm ? ` · ${Math.round(fleetPerKm).toLocaleString()} MMK/km` : ''}`);
    if (totalLitres > 0) lines.push(`⛽ ${Math.round(totalLitres).toLocaleString()} L · ${Math.round(totalFuel / totalLitres).toLocaleString()} MMK/L`);
    lines.push('', '<b>Per vehicle:</b>');
    for (const v of perVehicle.slice(0, 20)) {
      const parts = [`${v.km.toLocaleString()} km`];
      if (v.fuel > 0) parts.push(`${Math.round(v.fuel).toLocaleString()} MMK`);
      if (v.litres > 0) parts.push(`${Math.round(v.litres).toLocaleString()} L`);
      if (v.perKm != null) parts.push(`${Math.round(v.perKm).toLocaleString()} MMK/km`);
      lines.push(`• ${escapeHtml(v.plate)} — ${parts.join(' · ')}${v.flagged ? ' ⚠️ high' : ''}`);
    }
    if (perVehicle.length > 20) lines.push(`• …and ${perVehicle.length - 20} more`);
    if (perVehicle.some((v) => v.flagged)) {
      lines.push('', '<i>⚠️ = more than 30% above the fleet average per km — check the fuel receipts or the odometer entry.</i>');
    }
    const text = lines.join('\n');

    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
    const admins = await this.prisma.user.findMany({
      where: { id: { in: adminIds }, telegramChatId: { not: null } },
      select: { telegramChatId: true },
    });
    for (const a of admins) {
      if (a.telegramChatId) await this.telegram.sendRaw(a.telegramChatId, text).catch(() => undefined);
    }
    const flagged = perVehicle.filter((v) => v.flagged).length;
    this.logger.log(`weekly usage digest sent to ${admins.length} admin(s): ${totalKm} km, ${flagged} flagged`);
    return {
      sent: admins.length,
      totalKm,
      fuelCost: Math.round(totalFuel),
      fuelLitres: Math.round(totalLitres * 100) / 100,
      flagged,
      vehicles: perVehicle.map((v) => ({ plate: v.plate, km: v.km, fuel: v.fuel, litres: v.litres, perKm: v.perKm, flagged: v.flagged })),
      preview: text,
    };
  }

  /**
   * Daily 09:00 — a vehicle that has driven its service interval since the last
   * recorded service gets one reminder a week to Fleet/Administration. The
   * interval and the last service odometer live on the vehicle, so this needs
   * no maintenance record; clearing the interval stops the reminders.
   */
  @Cron('0 0 9 * * *')
  async serviceDueNudge() {
    try {
      const vehicles = await this.prisma.vehicle.findMany({
        where: { serviceIntervalKm: { not: null }, lastServiceKm: { not: null } },
        select: { id: true, vehicleNo: true, currentMileage: true, serviceIntervalKm: true, lastServiceKm: true, serviceNudgedAt: true },
      });
      const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000);
      const due = vehicles.filter((v) =>
        v.serviceIntervalKm != null && v.lastServiceKm != null &&
        v.currentMileage - v.lastServiceKm >= v.serviceIntervalKm &&
        (!v.serviceNudgedAt || v.serviceNudgedAt < weekAgo),
      );
      if (due.length === 0) return { sent: 0, vehicles: [] as Array<{ vehicleNo: string; sinceServiceKm: number }> };

      const userIds = await this.permissions.usersWithPermissions(['fleet.manage', 'cars.assign']);
      for (const v of due) {
        const sinceServiceKm = v.currentMileage - (v.lastServiceKm as number);
        await this.notifications.notifyMany(userIds, {
          type: 'VEHICLE_SERVICE_DUE' as never,
          title: `🛠 ${v.vehicleNo} is due for service`,
          body: `${sinceServiceKm.toLocaleString()} km since the last service (every ${(v.serviceIntervalKm as number).toLocaleString()} km) — book it before the next trip.`,
          link: '/fleet',
        });
      }
      await this.prisma.vehicle.updateMany({
        where: { id: { in: due.map((v) => v.id) } },
        data: { serviceNudgedAt: new Date() },
      });
      this.logger.log(`service due: ${due.length} vehicle(s) reminded`);
      return {
        sent: due.length,
        vehicles: due.map((v) => ({ vehicleNo: v.vehicleNo, sinceServiceKm: v.currentMileage - (v.lastServiceKm as number) })),
      };
    } catch (e) {
      this.logger.warn(`serviceDueNudge failed: ${(e as Error).message}`);
      return { sent: 0, vehicles: [] as Array<{ vehicleNo: string; sinceServiceKm: number }> };
    }
  }



  /**
   * Overdue running trips: the booking window ended but the driver never tapped
   * "🏁 Back at Office" — the vehicle still shows IN_USE and blocks new bookings.
   * The driver is nudged hourly for the first 24 h (after that it is an
   * Administration problem, not a reminder problem). Administration is told in
   * two stages: a STARTED trip keeps the immediate alert (one ESCALATED per
   * request per 12h), a held ride gets the distinct manual-close alert from +2h
   * (once a day past 25h). Booking stays reserved until the driver signals back
   * or Administration closes it — that is deliberate: silently freeing a car that
   * might still be on the road would double-book it.
   */
  @Cron('0 15 * * * *') // hourly at :15
  async escalateOverdueRunning() {
    try {
      const now = new Date();
      const overdue = await this.prisma.carAssignment.findMany({
        where: {
          releasedAt: null,
          driverBackAtOfficeAt: null,
          // a ⏰ ETA past the planned end is the deadline that counts — an ETA
          // still in the future is not overdue (same rule as releaseExpired, so
          // the hold and the escalation always agree on when "late" starts)
          OR: [
            { request: { carRequest: { endDate: { lt: now } } }, estimatedReturnAt: null },
            { estimatedReturnAt: { lt: now } },
          ],
        },
        include: {
          driver: { select: { name: true, telegramChatId: true } },
          vehicle: { select: { vehicleNo: true } },
          request: { select: { docNumber: true, carRequest: { select: { endDate: true } } } },
          // held rows carry no trip (or NOT_STARTED); a STARTED trip keeps the
          // original immediate alert and must not also get the manual-close one
          trip: { select: { status: true } },
        },
      });

      for (const a of overdue) {
        // effective end: the planned end, stretched by a driver-reported ⏰ ETA
        const planned = a.request.carRequest?.endDate ?? null;
        const ended = a.estimatedReturnAt && (!planned || a.estimatedReturnAt > planned) ? a.estimatedReturnAt : planned;
        if (!ended) continue; // the query always yields one; nothing to measure without it
        const overMins = Math.round((now.getTime() - ended.getTime()) / 60000);
        const when = yangonShort(ended);

        // 1) driver nudge on Telegram — the first 24 h only; past that the ride is
        //    an Administration problem (manual close), and hourly pings only teach
        //    the driver to ignore the bot
        const driverChat = a.driver?.telegramChatId;
        const nudgeDriver = !!driverChat && overMins < 24 * 60;
        if (nudgeDriver && driverChat) {
          await this.telegram.sendRaw(
            driverChat,
            [
              `🏁 <b>အချိန်ကျော်နေသည် — ${escapeHtml(a.request.docNumber)}</b>`,
              `ခရီးစဉ်အတွက် ယူထားသော အချိန်သည် ${escapeHtml(when)} မှာ ကုန်ဆုံးခဲ့ပြီး (${overMins} မိနစ် ကြာပြီ) ခရီးစဉ် မပိတ်ရသေးပါ။`,
              `ကား ${escapeHtml(a.vehicle?.vehicleNo ?? '—')} ကို ဆက်လက် သိမ်းထားဆဲ ဖြစ်ပါတယ်။`,
              ``,
              `ရုံးပြန်ရောက်ပြီဆိုရင် သင့် assignment message ပေါ်က <b>"🏁 Back at Office"</b> ကို နှိပ်ပါ — ကား ချက်ချင်း ပြန်လွတ်ပါမယ်။`,
            ].join('\n'),
          ).catch(() => undefined);
        }

        // 2) Administration — two stages: a STARTED trip can be completed, a
        //    held ride has no exit at all without the audited manual close.
        if (a.trip?.status === 'STARTED') {
          // the existing immediate safety net, unchanged (one per request / 12h)
          const recent = await this.prisma.notification.findFirst({
            where: { type: 'ESCALATED' as never, requestId: a.requestId, createdAt: { gte: new Date(now.getTime() - 12 * 3600 * 1000) } },
            select: { id: true },
          });
          if (recent) continue;

          const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
          await this.notifications.notifyMany(adminIds, {
            type: 'ESCALATED' as never,
            title: `🏁 Trip overdue — ${a.request.docNumber}`,
            body: `${a.driver?.name ?? 'The driver'} has not tapped "Back at Office" ${overMins} min after the window ended (${when}). Vehicle ${a.vehicle?.vehicleNo ?? '—'} is still reserved${nudgeDriver ? ' — driver was nudged on Telegram' : a.driver?.telegramChatId ? ' — nudges stopped after 24 h, call the driver' : ' — driver has no Telegram, call them'}. Use the request page to complete the trip or release the assignment.`,
            link: `/requests/${a.requestId}`,
            requestId: a.requestId,
          });
          this.logger.log(`escalated overdue running trip ${a.request.docNumber} (+${overMins} min)`);
          continue;
        }

        // held: no trip row to complete, so the only way to free the car is the
        // manual close (Step 5). Say it once, from +2h; after 25h overdue the
        // reminder drops to once a day. The marker is separate from ESCALATED
        // on purpose — the earlier notice must not swallow this one.
        // (a held row is nudged about the driver above, but needs no STARTED gate)
        if (overMins < 120) continue;
        const recentClose = await this.prisma.auditLog.findFirst({
          where: {
            action: 'CAR_OVERDUE_CLOSE_REQUIRED', recordId: a.requestId,
            createdAt: { gte: new Date(now.getTime() - (overMins >= 25 * 60 ? 24 : 12) * 3600 * 1000) },
          },
          select: { id: true },
        });
        if (recentClose) continue;
        await this.prisma.auditLog.create({
          data: {
            action: 'CAR_OVERDUE_CLOSE_REQUIRED', module: 'CARS', recordId: a.requestId,
            newValue: { vehicleId: a.vehicleId, driverId: a.driverId, minutesOver: overMins, auto: true },
          },
        }).catch(() => undefined);
        const adminsHeld = await this.permissions.usersWithPermissions(['cars.assign']);
        await this.notifications.notifyMany(adminsHeld, {
          type: 'ESCALATED' as never,
          title: `🏁 Return overdue — ${a.request.docNumber} (${Math.floor(overMins / 60)}h ${overMins % 60}m)`,
          body: `${a.driver?.name ?? 'The driver'} has not tapped "Back at Office". ${a.vehicle?.vehicleNo ?? 'The vehicle'} is still held and cannot be assigned. Close the trip manually with the return km from the request page (Cars → request → Odometer / Close trip).`,
          link: `/requests/${a.requestId}`,
          requestId: a.requestId,
        });
        this.logger.log(`overdue close required for ${a.request.docNumber} (+${overMins} min)`);
      }
    } catch (e) {
      this.logger.warn(`escalateOverdueRunning failed: ${(e as Error).message}`);
    }
  }

  /**
   * Reclaim dashboard photos nothing points at any more.
   *
   * Every writer that replaces or forgets a photo clears the row without touching
   * the file: assign()/reassign() null startOdoPhoto/endOdoPhoto, clearPending()
   * the armed capture, and a crash between the row write and the unlink loses the
   * file too. A ferry leg wrote its photo before the number guard ran, so a
   * refused reading left a file no ferry_trips row ever named. Left alone these
   * JPEGs sit on the uploads volume for ever, so every 6 h a file in odometer/,
   * odometer/pending/ or ferry/ goes when (a) its name is one this service wrote,
   * (b) no car_assignments or ferry_trips row names it, and (c) it is older than
   * the capture lifetime — a capture still in flight is never destroyed.
   *
   * Never throws: a missing volume or a failing query must not stop the janitor.
   */
  @Cron('0 15 */6 * * *')
  async sweepOrphanedOdoPhotos(): Promise<number> {
    try {
      const [rows, ferryRows] = await Promise.all([
        this.prisma.carAssignment.findMany({
          select: { pendingOdoPhoto: true, startOdoPhoto: true, endOdoPhoto: true, pendingOdoAt: true },
        }),
        this.prisma.ferryTrip.findMany({ select: { startOdoPhoto: true, endOdoPhoto: true, rejectedOdoPhoto: true } }),
      ]);
      const referenced = new Set<string>();
      for (const r of rows) {
        for (const name of [r.pendingOdoPhoto, r.startOdoPhoto, r.endOdoPhoto]) if (name) referenced.add(name);
      }
      // a pending photo whose capture is past the 7-day evidence window is a
      // refused reading's kept evidence (see ODO_REJECTED_TTL_MS) — reclaim it
      // through the rejected path even though the row still names it
      const REJECTED_WINDOW_MS = ODO_REJECTED_TTL_MS;
      for (const r of rows) {
        if (r.pendingOdoPhoto && r.pendingOdoAt && Date.now() - new Date(r.pendingOdoAt).getTime() > REJECTED_WINDOW_MS) {
          referenced.delete(r.pendingOdoPhoto);
        }
      }
      // a ferry photo is evidence too — never mistake it for an orphan
      const rejectedPhotos = new Set<string>();
      for (const r of ferryRows) {
        for (const name of [r.startOdoPhoto, r.endOdoPhoto]) if (name) referenced.add(name);
        if (r.rejectedOdoPhoto) rejectedPhotos.add(r.rejectedOdoPhoto);
      }
      // history photos live only in the audit rows' photoName — aged by the
      // refusal time on the row, not the file mtime (a re-served copy must not
      // restart the 7-day evidence window)
      const historyPhotoAged = new Map<string, number>();
      try {
        const histCutoff = new Date(Date.now() - ODO_REJECTED_TTL_MS);
        const histRows = await this.prisma.auditLog.findMany({
          where: {
            action: { in: ['FERRY_END_REJECTED', 'FERRY_START_REJECTED'] },
            // only refusals inside the evidence window pin a photo; older
            // rows cannot keep a file alive, so the sweep never reads them
            createdAt: { gte: histCutoff },
          },
          select: { newValue: true, createdAt: true },
          // bounded read, NEWEST first: with asc + take the sweep would pin
          // only the oldest 5000 refusals and could delete a newer kept photo
          // it never read — the keep-set must always cover the newest rows
          orderBy: { createdAt: 'desc' },
          take: 5000,
        });
        for (const r of histRows) {
          const v = (r.newValue ?? {}) as { photoName?: unknown };
          if (typeof v.photoName === 'string' && ODO_FILE_NAME.test(v.photoName)) {
            rejectedPhotos.add(v.photoName);
            const t = new Date(r.createdAt as unknown as string).getTime();
            if (Number.isFinite(t)) historyPhotoAged.set(v.photoName, t);
          }
        }
      } catch {
        /* the sweep must never stop on a history read failure */
      }
      const removedHistory = this.reclaimHistoryPhotos(historyPhotoAged, referenced);
      // a refused reading's photo (car pending + ferry rejectedOdo) is shown in
      // the panel for seven days, then reclaimed even though the row names it
      const removed =
        removedHistory +
        this.reclaimOdoFiles(odoPath(ODO_PENDING_DIR), referenced, rejectedPhotos) +
        this.reclaimOdoFiles(odoPath(), referenced, rejectedPhotos) +
        this.reclaimOdoFiles(this.ferryPhotoDir(), referenced, rejectedPhotos);
      if (removed > 0) this.logger.log(`reclaimed ${removed} orphaned odometer photo(s)`);
      return removed;
    } catch (e) {
      this.logger.warn(`odometer photo sweep failed: ${(e as Error).message}`);
      return 0;
    }
  }

  /** Ferry legs keep their photos beside the odometer tree, not inside it. */
  private ferryPhotoDir(): string {
    return path.join(process.env.UPLOAD_PATH || '/app/uploads', 'ferry');
  }

  /** Delete ferry history photos whose refusal time is past the 7-day
   *  evidence window — file mtime must not reset the clock. */
  private reclaimHistoryPhotos(aged: Map<string, number>, referenced: Set<string>): number {
    let removed = 0;
    const cutoff = Date.now() - ODO_REJECTED_TTL_MS;
    for (const [name, refusalAt] of aged) {
      if (refusalAt > cutoff) continue;
      // a name the trip row still legitimately uses (start/end/snapshot) is
      // kept by the ordinary rules below; only history-only names go here
      if (referenced.has(name)) continue;
      const full = path.join(this.ferryPhotoDir(), name);
      try {
        fs.unlinkSync(full);
        removed++;
      } catch {
        /* already gone — nothing to reclaim */
      }
    }
    return removed;
  }

  /** Unlink the capture-named files in `dir` that no row names and that are past the TTL.
   *  A name in `rejected` is a refused reading's kept photo: the panel shows it
   *  for seven days (ODO_REJECTED_TTL_MS), then it goes even though a row names it. */
  private reclaimOdoFiles(dir: string, referenced: Set<string>, rejected?: Set<string>): number {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return 0; // nothing was ever stored on this volume
    }
    const cutoff = Date.now() - ODO_FILE_TTL_MS;
    const rejectedCutoff = Date.now() - ODO_REJECTED_TTL_MS;
    let removed = 0;
    for (const name of names) {
      if (!ODO_FILE_NAME.test(name)) continue;
      const isRejected = !!rejected?.has(name);
      if (!isRejected && referenced.has(name)) continue;
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).mtimeMs > (isRejected ? rejectedCutoff : cutoff)) continue; // still in its window
        fs.unlinkSync(full);
        removed++;
      } catch {
        /* raced with the writer — nothing left to reclaim */
      }
    }
    return removed;
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** HH:MM in Yangon time for the digest lines — consolidated on the shared
 *  TZ-safe formatter (src/util/yangon-time.ts). */
function fmtYgn(d: Date): string {
  return yangonClock(d);
}
