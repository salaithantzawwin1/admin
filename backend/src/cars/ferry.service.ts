import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { TelegramService } from '../telegram/telegram.service';
import { PermissionsService } from '../auth/permissions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OdometerCaptureService, SAME_PHOTO_REASON, REJECTED_PHOTO_REASON, fileFingerprint, photoFingerprint, samePhoto } from './odometer-capture.service';
import { fillTemplate } from '../settings/odo-reject-templates';
import { YANGON_OFFSET_MS } from '../util/yangon-time';
import { resolveDriverTemplates } from '../settings/driver-templates';
import { sniffImageType } from '../util/image-sniff';
import { ODO_FILE_NAME } from './odometer-files';
import { driverHasOpenReturnLeg, liveRideWhere, vehicleHasOpenReturnLeg } from './overdue.util';
import { releaseFerryVehicle } from './ferry-availability.util';
import { lastVehicleReading } from './vehicle-reading.util';
import { hasCarBookingOverlap } from './ferry-availability-read.util';
import { ferryOffRoadReason } from './ferry-eligibility';
import { autoReleaseTimeSetting } from './ferry-auto-release.util';
export { DEFAULT_AUTO_RELEASE_TIME, AUTO_RELEASE_TIME_KEY, parseAutoReleaseTime, autoReleaseTimeSetting } from './ferry-auto-release.util';

/**
 * Driver-initiated ferry trips (docs/FERRY_TRIP_PLAN.md §12 P2).
 *
 * Two surfaces share this one service:
 *  • Administration through the HTTP routes in ferry.controller.ts (JWT +
 *    `ferry.manage`);
 *  • the Telegram bot, which has no token to show, so it calls these methods
 *    directly (P3/P4) the way `cars.module.ts` wires `odoRef.capture`. Nothing a
 *    driver reaches is on the API (R30).
 *
 * The rules themselves live in the plan, not here: §7 D2 (a leg records only
 * with photo + number — except the END leg, where a valid typed number alone
 * closes the trip and the photo follows later), D4 (one open trip per driver,
 * no live assignment) and D5 (a correction needs a note, a driver, and stays
 * inside 30 days).
 */
/**
 * Who performed the write: a real user from the routes, or the bot, which has no
 * account behind it (R30) — so `userId` is optional and the audit row keeps the
 * username only.
 */
export interface FerryActor {
  userId?: string;
  username: string;
}

export type FerryStage = 'START' | 'END';
export type FerryStatus = 'OPEN' | 'CLOSED' | 'CANCELLED';
export type LateEndPhotoState = 'READY' | 'EXPIRED' | 'ALREADY' | 'SAME_PHOTO' | 'NO_TRIP';
export interface LateEndPhotoResult {
  state: LateEndPhotoState;
  tripId?: string;
  vehicleNo?: string;
  endOdoKm?: number;
}

/** W3: how long a late return photo can be attached after a number-first close. */
export const LATE_END_PHOTO_WINDOW_MIN = 30;

const STATUSES: FerryStatus[] = ['OPEN', 'CLOSED', 'CANCELLED'];

export interface FerryListFilter {
  from?: string;
  to?: string;
  driverId?: string;
  vehicleId?: string;
  status?: string;
  /** §13: `1`/`true` = only auto-released rows (CANCELLED with autoReleasedAt set) */
  autoReleased?: string;
}

export interface FerryLegInput {
  km?: number | string | null;
  photo?: { buffer: Buffer; size?: number };
}

/** Manual Ferry entry: Administration fills back a run the driver never started
 *  in the bot (e.g. /ferry in Telegram on another car). The backfill's own proof
 *  — date/time out and back, kilo text, photos, a note — all required by the
 *  caller; here every field is optional so the same shape serves a CLOSED run
 *  (end leg given) and an OPEN one still out (no end leg). */
export const MANUAL_MARK = 'Manual entry: ';

export function isManualNote(note: string | null | undefined) {
  return (note ?? '').startsWith(MANUAL_MARK);
}

export interface FerryManualInput {
  driverId?: string;
  vehicleId?: string;
  /** ISO date-time the car went out (Yangon wall time converted by the UI) */
  startedAt?: string;
  /** ISO date-time the car came back — omitted = still out (OPEN) */
  endedAt?: string | null;
  startOdoKm?: number | string | null;
  endOdoKm?: number | string | null;
  startPhoto?: { buffer: Buffer; size?: number };
  endPhoto?: { buffer: Buffer; size?: number };
  note: string;
}

export interface FerryCorrectInput extends FerryLegInput {
  vehicleId?: string;
  startOdoKm?: number | string | null;
  endOdoKm?: number | string | null;
  note: string;
  /** follow-up photo leg: 'END' (default) or 'START' — anything else means END */
  endOdoPhoto?: string;
}

/** UTC instant of Yangon local midnight for the calendar date of `now`. */
export function startOfTodayYangon(now: Date = new Date()): Date {
  const y = new Date(now.getTime() + YANGON_OFFSET_MS);
  return new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate()) - YANGON_OFFSET_MS);
}

/** Yangon calendar date as DD.MM.YYYY — the wording the auto-release notice uses. */
export function formatYangonDate(date: Date): string {
  const y = new Date(date.getTime() + YANGON_OFFSET_MS);
  const dd = String(y.getUTCDate()).padStart(2, '0');
  const mm = String(y.getUTCMonth() + 1).padStart(2, '0');
  return dd + '.' + mm + '.' + y.getUTCFullYear();
}

/** True when the Yangon wall-clock time of `now` is at or after the cutoff. */
export function isAtOrAfterAutoReleaseCutoff(now: Date, cutoff: string): boolean {
  const y = new Date(now.getTime() + YANGON_OFFSET_MS);
  const mins = y.getUTCHours() * 60 + y.getUTCMinutes();
  const m = /^(\d{2}):(\d{2})$/.exec(cutoff);
  const c = m ? Number(m[1]) * 60 + Number(m[2]) : 5 * 60;
  return mins >= c;
}

/** D5: a correction may not reach further back than this. */
const CORRECTION_WINDOW_DAYS = 30;

/** Mirrors CarsService.MAX_TRIP_KM: one trip cannot plausibly drive more than
 *  this many kilometres — a higher number is a typo or a misread odometer. */
const MAX_TRIP_KM = 200;

function escapeHtmlLocal(value: unknown): string {
  return String(value ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
}

/** One page of the web table; the CSV is the surface that carries the whole range. */
const LIST_PAGE_SIZE = 100;
const LIST_PAGE_MAX = 200;

/** Photos of the ferry tree (UPLOAD_PATH/ferry) — same rules as the car ones. */
const PHOTO_DIR = 'ferry';

function parseDay(value: string, field: string, endOfDay = false): Date {
  const withTime = value.length === 10 ? value + (endOfDay ? 'T23:59:59.999' : 'T00:00:00.000') : value;
  const d = new Date(withTime);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(field + ' must be a date (YYYY-MM-DD)');
  return d;
}

/** The trip's distance, or null while a leg is still missing its number. */
function distanceOf(trip: { startOdoKm: number | null; endOdoKm: number | null }): number | null {
  return trip.startOdoKm != null && trip.endOdoKm != null ? trip.endOdoKm - trip.startOdoKm : null;
}

@Injectable()
export class FerryService {
  private readonly root = process.env.UPLOAD_PATH || '/app/uploads';

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private capture: OdometerCaptureService,
    /** the driver's own copy of a correction/cancel (D5) — silent when unset */
    @Optional() private telegram?: TelegramService,
    @Optional() private notifications?: NotificationsService,
    @Optional() private permissions?: PermissionsService,
  ) {}

  // ---------- reads (the web table) ----------

  /**
   * One page of the Administration table, newest first, with the `total` of the
   * whole filtered set. The old hard `take: 500` cut the record off without a
   * word: the 501st trip back was simply not in the table the office reads.
   * `csv()` below stays the unpaged one — an export is the full file.
   */
  async list(filter: FerryListFilter = {}, page = 1, pageSize = LIST_PAGE_SIZE) {
    const p = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
    const size = Number.isFinite(pageSize) && pageSize >= 1
      ? Math.min(LIST_PAGE_MAX, Math.floor(pageSize))
      : LIST_PAGE_SIZE;
    const where = this.whereOf(filter);
    const rows = await this.prisma.ferryTrip.findMany({
      where,
      orderBy: { startedAt: 'desc' },
      skip: (p - 1) * size,
      take: size,
      include: {
        driver: { select: { id: true, name: true } },
        vehicle: { select: { id: true, vehicleNo: true, brandModel: true } },
      },
    });
    const total = await this.prisma.ferryTrip.count({ where });
    const rejected = await this.rejectionAuditOf(rows);
    return {
      items: rows.map((t) => ({ ...t, distanceKm: distanceOf(t), ...rejected.get(t.id) })),
      total,
      page: p,
      pageSize: size,
    };
  }

  /** The table's filter → Prisma where — the CSV export uses the very same rules.
   *  The date range follows the list date: endedAt for a closed trip, startedAt for an open one. */
  private whereOf(filter: FerryListFilter): Prisma.FerryTripWhereInput {
    const where: Prisma.FerryTripWhereInput = {};
    if (filter.status) {
      if (!STATUSES.includes(filter.status as FerryStatus)) {
        throw new BadRequestException('status must be OPEN, CLOSED or CANCELLED');
      }
      where.status = filter.status as FerryStatus;
    }
    if (filter.autoReleased === '1' || filter.autoReleased === 'true') {
      // Only trips still waiting for the missing end: a completed auto-released
      // trip keeps autoReleasedAt for history but is CLOSED, not missing end.
      where.status = 'CANCELLED';
      where.autoReleasedAt = { not: null };
    }
    if (filter.driverId) where.driverId = filter.driverId;
    if (filter.vehicleId) where.vehicleId = filter.vehicleId;
    if (filter.from || filter.to) {
      const range: Prisma.DateTimeFilter = {};
      if (filter.from) range.gte = parseDay(filter.from, 'from');
      if (filter.to) range.lte = parseDay(filter.to, 'to', true);
      where.OR = [
        { endedAt: { ...range, not: null } },
        { endedAt: null, startedAt: range },
      ];
    }
    return where;
  }

  /**
   * The whole filtered record as CSV — the web table's export button (P6).
   * Same filters as `list`, but without its 500-row page: an export is the file
   * an office keeps, so silently dropping rows past 500 would be a wrong file.
   */
  async csv(filter: FerryListFilter = {}) {
    const rows = await this.prisma.ferryTrip.findMany({
      where: this.whereOf(filter),
      orderBy: { startedAt: 'desc' },
      include: {
        driver: { select: { name: true } },
        vehicle: { select: { vehicleNo: true } },
      },
    });
    const esc = (v: unknown) => {
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const stamp = (d: Date | null) =>
      d
        ? new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Asia/Yangon',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(d)
        : '';
    const km = (n: number | null) => (n == null ? '' : String(n));
    const lines: string[] = [
      ['Started', 'Ended', 'Driver', 'Car', 'Start km', 'End km', 'Distance km', 'Status', 'Note', 'Corrected at', 'Correction note', 'Manual']
        .map(esc)
        .join(','),
    ];
    for (const t of rows) {
      lines.push(
        [
          stamp(t.startedAt), stamp(t.endedAt), t.driver?.name ?? '', t.vehicle?.vehicleNo ?? '',
          km(t.startOdoKm), km(t.endOdoKm), km(distanceOf(t)), t.status, t.note ?? '',
          stamp(t.correctedAt), t.correctionNote ?? '', (t.isManual || isManualNote(t.correctionNote)) ? 'Manual' : '',
        ].map(esc).join(','),
      );
    }
    return {
      filename: `ferry-trips-${filter.from || 'all'}_${filter.to || 'all'}.csv`,
      csv: `\ufeff${lines.join('\r\n')}\r\n`,
    };
  }

  async getOne(id: string) {
    const trip = await this.prisma.ferryTrip.findUnique({
      where: { id },
      include: {
        driver: { select: { id: true, name: true, phone: true } },
        vehicle: { select: { id: true, vehicleNo: true, brandModel: true } },
      },
    });
    if (!trip) throw new NotFoundException('Ferry trip not found');
    const rejected = await this.rejectionAuditOf([trip]);
    return { ...trip, distanceKm: distanceOf(trip), ...rejected.get(trip.id), rejectedHistory: await this.rejectedHistoryOf(trip) };
  }

  /**
   * Every refused reading of this trip, newest first — kilo-wrong and
   * same-photo alike. The FERRY_*_REJECTED audit rows are the history of
   * record (they are never overwritten, unlike the trip's single rejectedOdo*
   * snapshot), so both cases stay visible with their reason and photo even
   * after a later refusal replaced the snapshot. Resolved = a valid reading
   * for that stage was recorded after the refusal (rejectedOdoResolvedAt, or
   * the leg photo/km now on the row). Best-effort: a failed read returns [].
   */
  private async rejectedHistoryOf(trip: {
    id: string;
    rejectedOdoStage: string | null;
    rejectedOdoKm: number | null;
    driver?: { name: string } | null;
    startOdoKm: number | null;
    startOdoPhoto: string | null;
    endOdoKm: number | null;
    endOdoPhoto: string | null;
    startOdoAt: Date | null;
    endedAt: Date | null;
    rejectedOdoResolvedAt: Date | null;
  }): Promise<Array<{
    auditId: string;
    stage: string | null;
    km: number | null;
    reason: string | null;
    photoName: string | null;
    at: string;
    by: string | null;
    resolved: boolean;
    belowLastReturn?: boolean;
    lastReturnKm?: number | null;
    lastReturnDate?: string | null;
    lastReturnSource?: string | null;
    lastReturnRefId?: string | null;
  }>> {
    try {
      const rows = await this.prisma.auditLog.findMany({
        where: {
          recordId: trip.id,
          action: { in: ['FERRY_END_REJECTED', 'FERRY_START_REJECTED'] },
        },
        orderBy: { createdAt: 'desc' },
        // bounded read: a driver who spams refusals must not slow the panel
        take: 200,
        select: { id: true, username: true, createdAt: true, newValue: true },
      });
      return rows.map((r) => {
        const v = (r.newValue ?? {}) as {
          stage?: unknown; km?: unknown; reason?: unknown; photoName?: unknown;
          belowLastReturn?: unknown; lastReturnKm?: unknown; lastReturnDate?: unknown;
          lastReturnSource?: unknown; lastReturnRefId?: unknown;
        };
        const stage = typeof v.stage === 'string' ? v.stage : null;
        const km = typeof v.km === 'number' ? v.km : null;
        const at = r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt as unknown as string);
        // A valid leg reading recorded after this refusal resolves it. The
        // snapshot flag alone is not enough: it tracks only the latest
        // refusal, so an earlier refusal of the same stage would read
        // "rejected" forever even after the driver re-sent correctly.
        const legAt =
          stage === 'END'
            ? trip.endOdoKm != null && !!trip.endOdoPhoto && trip.endedAt
              ? new Date(trip.endedAt).getTime()
              : null
            : stage === 'START'
              ? trip.startOdoKm != null && !!trip.startOdoPhoto && trip.startOdoAt
                ? new Date(trip.startOdoAt).getTime()
                : null
              : null;
        // The snapshot refusal is resolved when rejectedOdoResolvedAt is set
        // (a new refusal resets it to null). The audit row is written a few ms
        // after the decision, so a same-call close stamps the leg and the
        // resolution before the audit row's createdAt — compare the leg stamp
        // with a small tolerance (production trip 807c398d: 43 ms gap made it
        // read rejected / not recorded).
        const isSnapshot =
          stage != null && stage === trip.rejectedOdoStage && km === (trip.rejectedOdoKm ?? null);
        const resolved =
          isSnapshot && !!trip.rejectedOdoResolvedAt
            ? true
            : legAt != null && legAt >= at.getTime() - 2000;
        const by =
          r.username === 'driver-telegram'
            ? trip.driver?.name?.trim()
              ? `${trip.driver.name.trim()} (Telegram)`
              : 'the driver (Telegram)'
            : r.username ?? null;
        return {
          auditId: r.id,
          stage,
          km,
          reason: typeof v.reason === 'string' ? v.reason : null,
          photoName: typeof v.photoName === 'string' && ODO_FILE_NAME.test(v.photoName) ? v.photoName : null,
          at: at.toISOString(),
          by,
          resolved,
          ...(v.belowLastReturn === true
            ? {
                belowLastReturn: true,
                lastReturnKm: typeof v.lastReturnKm === 'number' ? v.lastReturnKm : null,
                lastReturnDate: typeof v.lastReturnDate === 'string' ? v.lastReturnDate : null,
                lastReturnSource: typeof v.lastReturnSource === 'string' ? v.lastReturnSource : null,
                lastReturnRefId: typeof v.lastReturnRefId === 'string' ? v.lastReturnRefId : null,
              }
            : {}),
        };
      });
    } catch {
      return [];
    }
  }

  /**
   * Who refused the reading still on the row, and when — the username and time
   * live only on the FERRY_*_REJECTED audit row, so the panel reads that row
   * back instead of guessing from rejectedOdoAt. The row's stage and km must
   * match the kept refusal, so an older refusal the trip has since resolved
   * is never shown as the one on the row. Best-effort: a failed read returns
   * nothing and the panel simply shows no name.
   */
  private async rejectionAuditOf(
    trips: Array<{
      id: string;
      rejectedOdoStage: string | null;
      rejectedOdoKm: number | null;
      driver?: { name: string } | null;
    }>,
  ): Promise<Map<string, { rejectedBy: string | null; rejectedByAt: string | null }>> {
    const out = new Map<string, { rejectedBy: string | null; rejectedByAt: string | null }>();
    const refused = trips.filter((t) => t.rejectedOdoKm != null);
    if (!refused.length) return out;
    let rows: Array<{ recordId: string | null; username: string | null; createdAt: Date; newValue: unknown }> = [];
    try {
      rows = await this.prisma.auditLog.findMany({
        where: {
          recordId: { in: refused.map((t) => t.id) },
          action: { in: ['FERRY_END_REJECTED', 'FERRY_START_REJECTED'] },
        },
        orderBy: { createdAt: 'desc' },
        select: { recordId: true, username: true, createdAt: true, newValue: true },
      });
    } catch {
      return out;
    }
    for (const trip of refused) {
      // newest refusal for this stage and number first — rows arrive newest first
      const hit = rows.find((r) => {
        if (r.recordId !== trip.id) return false;
        const v = (r.newValue ?? {}) as { stage?: unknown; km?: unknown };
        return v.stage === trip.rejectedOdoStage && v.km === trip.rejectedOdoKm;
      });
      if (hit) {
        // 'driver-telegram' is the bot's own actor name, not a person — the
        // trip's driver is who sent the refused reading, so name them. A desk
        // user keeps their username. When the driver row is gone, fall back to
        // a clear sentence the panel can show as-is.
        const rejectedBy =
          hit.username === 'driver-telegram'
            ? trip.driver?.name?.trim()
              ? `${trip.driver.name.trim()} (Telegram)`
              : 'the driver (Telegram)'
            : hit.username;
        out.set(trip.id, {
          rejectedBy: rejectedBy ?? null,
          rejectedByAt: hit.createdAt instanceof Date ? hit.createdAt.toISOString() : String(hit.createdAt),
        });
      }
    }
    return out;
  }

  /** The stored dashboard photo of one leg — a name this service wrote only.
   *  REJECTED serves the refused reading's kept photo (the car panel's pattern). */
  async photo(tripId: string, stage: string) {
    // REJECTED_<auditId> serves that one refusal's kept photo (its audit row
    // id — stable even when a newer refusal arrives); plain REJECTED keeps
    // serving the trip's latest snapshot photo.
    const auditMatch = /^REJECTED_([0-9a-fA-F-]{36})$/.exec(stage);
    const st = auditMatch || stage === 'REJECTED' ? null : this.stageOf(stage);
    const trip = await this.prisma.ferryTrip.findUnique({
      where: { id: tripId },
      select: { startOdoPhoto: true, endOdoPhoto: true, rejectedOdoPhoto: true },
    });
    if (!trip) throw new NotFoundException('Ferry trip not found');
    let name: string | null = stage === 'REJECTED' ? trip.rejectedOdoPhoto : st === 'START' ? trip.startOdoPhoto : trip.endOdoPhoto;
    if (auditMatch) {
      const row = await this.prisma.auditLog.findFirst({
        where: {
          id: auditMatch[1],
          recordId: tripId,
          action: { in: ['FERRY_END_REJECTED', 'FERRY_START_REJECTED'] },
        },
        select: { newValue: true },
      });
      const v = (row?.newValue ?? {}) as { photoName?: unknown };
      name = typeof v.photoName === 'string' && ODO_FILE_NAME.test(v.photoName) ? v.photoName : null;
    }
    if (!name || !ODO_FILE_NAME.test(name)) throw new NotFoundException('No photo for that stage');
    const filePath = path.join(this.root, PHOTO_DIR, name);
    if (!fs.existsSync(filePath)) throw new NotFoundException('No photo for that stage');
    const mime = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return { filePath, mime };
  }

  // ---------- the driver's side (called by the bot, never by a route) ----------

  /** D4: a driver may hold one open trip and no live assignment; the car must be free. */
  async startForDriver(driverId: string, vehicleId: string, actor: FerryActor) {
    const [driver, vehicle] = await Promise.all([
      this.prisma.driver.findUnique({
        where: { id: driverId },
        select: { id: true, name: true, status: true, telegramChatId: true },
      }),
      this.prisma.vehicle.findUnique({
        where: { id: vehicleId },
        select: { id: true, vehicleNo: true, brandModel: true, status: true },
      }),
    ]);
    if (!driver) throw new NotFoundException('Driver not found');
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    // a driver on leave / deactivated must not take a car out, even from the bot
    // (same set the assignment driver picker hides — telegram-car-actions:812)
    if (driver.status === 'ON_LEAVE' || driver.status === 'INACTIVE') {
      throw new ConflictException(
        driver.name + ' is ' + driver.status + ' — a driver on leave or inactive cannot start a ferry trip',
      );
    }

    const [openTrip, driverRide, vehicleRide, vehicleTrip, driverReturning, vehicleReturning] = await Promise.all([
      this.prisma.ferryTrip.findFirst({ where: { driverId, status: 'OPEN' }, select: { id: true, startedAt: true } }),
      this.prisma.carAssignment.findFirst({ where: { driverId, ...liveRideWhere }, select: { id: true } }),
      this.prisma.carAssignment.findFirst({ where: { vehicleId, ...liveRideWhere }, select: { id: true } }),
      this.prisma.ferryTrip.findFirst({ where: { vehicleId, status: 'OPEN' }, select: { id: true } }),
      driverHasOpenReturnLeg(this.prisma, driverId),
      vehicleHasOpenReturnLeg(this.prisma, vehicleId),
    ]);
    if (openTrip) {
      const since = openTrip.startedAt.toISOString().slice(0, 16).replace('T', ' ');
      throw new ConflictException(driver.name + ' still has an open ferry trip (started ' + since + ' UTC) — finish or cancel it first');
    }
    if (driverRide) throw new ConflictException(driver.name + ' is on a car assignment right now — finish that trip first');
    if (driverReturning) throw new ConflictException(driver.name + ' is still bringing an old car back to the office — finish that first');
    // NOT `status = AVAILABLE`: assign() sets IN_USE for a booking that starts
    // tomorrow, so the old guard refused a car standing in the yard all morning
    // (audit P1-2). In service + nothing LIVE holding it is the whole rule.
    const offRoad = ferryOffRoadReason(vehicle.status);
    if (offRoad) throw new ConflictException(vehicle.vehicleNo + ' ' + offRoad + ' — pick a car that is in service');
    if (vehicleRide) throw new ConflictException(vehicle.vehicleNo + ' is out on an assignment right now');
    if (vehicleReturning) throw new ConflictException(vehicle.vehicleNo + ' is still returning from an old trip — record its Back at Office first');
    if (vehicleTrip) throw new ConflictException(vehicle.vehicleNo + ' is already out on another ferry trip');

    const trip = await this.prisma
      .$transaction(async (tx) => {
        // the four reads above are a snapshot: another driver can claim the car
        // in between. Re-check the live ride inside the transaction; the OPEN
        // trip race is the partial unique index's job (P2002 below).
        const stillRiding = await tx.carAssignment.findFirst({
          where: { vehicleId, ...liveRideWhere },
          select: { id: true },
        });
        if (stillRiding) {
          throw new ConflictException(vehicle.vehicleNo + ' just went out on an assignment — pick another car');
        }
        if (await vehicleHasOpenReturnLeg(tx, vehicleId)) {
          throw new ConflictException(vehicle.vehicleNo + ' is still returning from an old trip — record its Back at Office first');
        }
        if (await driverHasOpenReturnLeg(tx, driverId)) {
          throw new ConflictException(driver.name + ' is still bringing an old car back to the office — finish that first');
        }
        const row = await tx.ferryTrip.create({ data: { driverId, vehicleId } });
        await tx.vehicle.update({ where: { id: vehicleId }, data: { status: 'IN_USE' } });
        await tx.driver.update({ where: { id: driverId }, data: { status: 'ON_TRIP' } }).catch(() => undefined);
        return row;
      })
      .catch((e: unknown) => {
        // the partial unique indexes are the real guard against two taps at once
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          const target = String((e.meta as { target?: unknown } | undefined)?.target ?? '');
          if (target.includes('vehicle')) {
            throw new ConflictException(vehicle.vehicleNo + ' just started another ferry trip — only one open trip per car');
          }
          throw new ConflictException(driver.name + ' just started another ferry trip — only one open trip is allowed');
        }
        throw e;
      });

    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_TRIP_STARTED',
      module: 'CARS',
      recordId: trip.id,
      newValue: { driverId, driverName: driver.name, vehicleId, vehicleNo: vehicle.vehicleNo },
    });
    return trip;
  }

  /**
   * D2: the departure leg stores whatever arrived, but is only *recorded* once
   * both the photo and the number are on the row — the caller (bot) decides what
   * to ask for next from `complete`.
   */
  async attachStart(tripId: string, input: FerryLegInput, actor: FerryActor, driverId?: string) {
    const trip = await this.loadForLeg(tripId, driverId);
    const km = this.kmOf(input.km);
    const hasPhoto = !!input.photo?.buffer?.length;

    if (km == null && !hasPhoto && trip.startOdoKm == null) {
      throw new BadRequestException('Send the odometer photo and the number to record the departure');
    }
    const nextKm = km ?? trip.startOdoKm;
    if (nextKm != null && trip.endOdoKm != null && nextKm > trip.endOdoKm) {
      const reason = 'Departure reading cannot be above the return reading already recorded';
      if (km != null) await this.recordRejected(trip.id, 'START', km, reason, actor, input.photo);
      throw new BadRequestException(reason);
    }
    if (km != null) {
      const last = await this.lastReading(trip.vehicleId, trip.id);
      if (last != null && km < last.km) {
        const reason =
          'Departure reading (' +
          km.toLocaleString() +
          ' km) is below the last recorded return of ' +
          trip.vehicle.vehicleNo +
          ' (' +
          last.km.toLocaleString() +
          ' km on ' +
          last.at.toISOString().slice(0, 10) +
          ') — check the number, or correct that earlier entry first';
        await this.recordRejected(trip.id, 'START', km, reason, actor, input.photo, {
          belowLastReturn: true,
          lastReturnKm: last.km,
          lastReturnDate: last.at.toISOString().slice(0, 10),
          lastReturnSource: last.source,
          lastReturnRefId: last.refId,
          vehicleNo: trip.vehicle.vehicleNo,
        });
        throw new BadRequestException(reason);
      }
      if (last != null && km > last.km + MAX_TRIP_KM) {
        const reason =
          'Departure reading (' +
          km.toLocaleString() +
          ' km) is more than ' +
          MAX_TRIP_KM +
          ' km above the last recorded return of ' +
          trip.vehicle.vehicleNo +
          ' (' +
          last.km.toLocaleString() +
          ' km on ' +
          last.at.toISOString().slice(0, 10) +
          ') — check the number or the vehicle';
        await this.recordRejected(trip.id, 'START', km, reason, actor, input.photo);
        throw new BadRequestException(reason);
      }
    }

    // a photo the guards already refused on this trip must not come back in as
    // the departure photo — even after the driver fixed the number. The old
    // photo stays as rejected evidence and the reading is refused again.
    if (
      hasPhoto &&
      trip.rejectedOdoStage === 'START' &&
      trip.rejectedOdoPhoto &&
      (await this.isSameAsOther(input.photo as { buffer: Buffer }, trip.rejectedOdoPhoto))
    ) {
      if (km != null) await this.recordRejected(trip.id, 'START', km, REJECTED_PHOTO_REASON, actor);
      else await this.recordRejectedPhotoOnly(trip.id, 'START', REJECTED_PHOTO_REASON, actor, undefined, trip.rejectedOdoKm);
      throw new BadRequestException(REJECTED_PHOTO_REASON);
    }
    // a photo identical to the return leg's is the same picture twice (the
    // CAR-0007/0012 trap in ferry form) — keep it as rejected evidence, like
    // the car panel's pending photo, then refuse it
    if (hasPhoto && trip.endOdoPhoto && (await this.isSameAsOther(input.photo as { buffer: Buffer }, trip.endOdoPhoto))) {
      if (km != null) await this.recordRejected(trip.id, 'START', km, SAME_PHOTO_REASON, actor, input.photo);
      else await this.recordRejectedPhotoOnly(trip.id, 'START', SAME_PHOTO_REASON, actor, input.photo);
      throw new BadRequestException(SAME_PHOTO_REASON);
    }
    let stored: string | null;
    try {
      stored = hasPhoto ? await this.storePhoto(input.photo as { buffer: Buffer }, trip.startOdoPhoto, trip.endOdoPhoto) : trip.startOdoPhoto;
    } catch (e) {
      const reason = (e as Error)?.message ?? '';
      if (this.isPhotoGuardReason(reason)) {
        if (nextKm != null) await this.recordRejected(trip.id, 'START', nextKm, reason, actor, input.photo);
        else await this.recordRejectedPhotoOnly(trip.id, 'START', reason, actor, input.photo);
      }
      throw e;
    }
    const complete = nextKm != null && !!stored;
    const now = new Date();
    await this.prisma.ferryTrip.update({
      where: { id: trip.id },
      data: {
        startOdoKm: nextKm,
        startOdoPhoto: stored,
        // the moment the departure reading became usable — odometer gaps pair on
        // this, not on startedAt (the row opens minutes or hours earlier)
        ...(complete && !trip.startOdoAt ? { startOdoAt: now } : {}),
        lastActivityAt: now,
        // a refused departure reading that now went through is "resolved" —
        // stage-matched, so a return refusal is never marked by a departure fix
        ...(complete && trip.rejectedOdoStage === 'START' ? { rejectedOdoResolvedAt: now } : {}),
      },
    });
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_START_RECORDED',
      module: 'CARS',
      recordId: trip.id,
      oldValue: { startOdoKm: trip.startOdoKm, startOdoPhoto: trip.startOdoPhoto },
      newValue: { startOdoKm: nextKm, startOdoPhoto: stored, complete },
    });
    return { id: trip.id, stage: 'START' as FerryStage, km: nextKm, complete, distanceKm: null };
  }

  /** The return leg closes on its number (D2, amended): a valid return km closes the trip even without a usable photo; the photo is evidence to follow up, not a gate. */
  async attachEnd(tripId: string, input: FerryLegInput, actor: FerryActor, driverId?: string) {
    const trip = await this.loadForLeg(tripId, driverId);
    const km = this.kmOf(input.km);
    const hasPhoto = !!input.photo?.buffer?.length;
    if (km == null && !hasPhoto) {
      throw new BadRequestException('Send the return odometer number to close the trip (photo welcome, but the number is what closes it)');
    }
    const nextKm = km ?? trip.endOdoKm;

    if (nextKm != null && trip.startOdoKm != null && nextKm < trip.startOdoKm) {
      const reason =
        'Return reading (' +
        nextKm.toLocaleString() +
        ' km) cannot be less than the departure reading (' +
        trip.startOdoKm.toLocaleString() +
        ' km)';
      await this.recordRejected(trip.id, 'END', nextKm, reason, actor, input.photo);
      throw new BadRequestException(reason);
    }
    if (nextKm != null && trip.startOdoKm != null && nextKm > trip.startOdoKm + MAX_TRIP_KM) {
      const reason =
        'Return reading (' +
        nextKm.toLocaleString() +
        ' km) is more than ' +
        MAX_TRIP_KM +
        ' km above the departure reading (' +
        trip.startOdoKm.toLocaleString() +
        ' km) — check the number or the vehicle';
      await this.recordRejected(trip.id, 'END', nextKm, reason, actor, input.photo);
      throw new BadRequestException(reason);
    }

    // an old photo already refused on this trip is never accepted as the
    // return photo either: a valid number still closes the trip, without it the
    // reading is refused
    if (
      hasPhoto &&
      trip.rejectedOdoStage === 'END' &&
      trip.rejectedOdoPhoto &&
      (await this.isSameAsOther(input.photo as { buffer: Buffer }, trip.rejectedOdoPhoto))
    ) {
      if (nextKm != null) {
        await this.recordRejected(trip.id, 'END', nextKm, REJECTED_PHOTO_REASON, actor);
        return this.closeEndOnNumber(trip, nextKm, actor);
      }
      await this.recordRejectedPhotoOnly(trip.id, 'END', REJECTED_PHOTO_REASON, actor, undefined, trip.rejectedOdoKm);
      throw new BadRequestException(REJECTED_PHOTO_REASON);
    }
    // The departure picture sent again as the return (same photo twice) is NOT
    // used as the return photo — the guard stays. But the typed number is a
    // real reading, so with a km the trip closes on the number and the picture
    // is kept only as rejected evidence for Administration to check later
    // (2026-12-14 Lay Win / 2P2942). Without a km nothing is recorded.
    if (hasPhoto && trip.startOdoPhoto && (await this.isSameAsOther(input.photo as { buffer: Buffer }, trip.startOdoPhoto))) {
      if (nextKm != null) {
        await this.recordRejected(trip.id, 'END', nextKm, SAME_PHOTO_REASON, actor, input.photo);
        return this.closeEndOnNumber(trip, nextKm, actor);
      }
      await this.recordRejectedPhotoOnly(trip.id, 'END', SAME_PHOTO_REASON, actor, input.photo);
      throw new BadRequestException(SAME_PHOTO_REASON);
    }
    let stored: string | null;
    try {
      stored = hasPhoto ? await this.storePhoto(input.photo as { buffer: Buffer }, trip.endOdoPhoto, trip.startOdoPhoto) : trip.endOdoPhoto;
    } catch (e) {
      const reason = (e as Error)?.message ?? '';
      if (this.isPhotoGuardReason(reason)) {
        if (nextKm != null) await this.recordRejected(trip.id, 'END', nextKm, reason, actor, input.photo);
        else await this.recordRejectedPhotoOnly(trip.id, 'END', reason, actor, input.photo);
      }
      throw e;
    }

    // number alone closes the return leg (text sent first, photo to follow);
    // a photo alone (no km yet) still keeps the trip open waiting for its number
    const complete = nextKm != null;
    const now = new Date();
    await this.prisma.ferryTrip.update({
      where: { id: trip.id },
      data: {
        endOdoKm: nextKm,
        endOdoPhoto: stored,
        lastActivityAt: now,
        // a refused return reading that now went through is "resolved" —
        // stage-matched, incl. a photo-only refusal (km stays null on the row)
        ...(complete && trip.rejectedOdoStage === 'END' ? { rejectedOdoResolvedAt: now } : {}),
        ...(complete ? { status: 'CLOSED' as const, endedAt: now } : {}),
      },
    });
    if (complete) {
      // the trip is closed whatever happened to the car meanwhile (R3) — the
      // reading is evidence of a real drive, not a claim of availability
      await this.releaseVehicle(trip.vehicleId);
      await this.releaseDriver(trip.driverId);
      await this.bumpMileage(trip.vehicleId, nextKm as number);
    }
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: complete ? 'FERRY_TRIP_CLOSED' : 'FERRY_END_RECORDED',
      module: 'CARS',
      recordId: trip.id,
      oldValue: { endOdoKm: trip.endOdoKm, endOdoPhoto: trip.endOdoPhoto, status: trip.status },
      newValue: { endOdoKm: nextKm, endOdoPhoto: stored, complete, photoOnFile: !!stored },
    });
    return {
      id: trip.id,
      stage: 'END' as FerryStage,
      km: nextKm,
      complete,
      distanceKm: complete ? (nextKm as number) - (trip.startOdoKm as number) : null,
    };
  }

  /**
   * Close the return leg on its typed number after the duplicate-photo guard
   * refused the picture. The km is written as the end reading (photo stays
   * blank), the refusal stays on the row as rejected evidence — resolved,
   * because the number it carried is now the recorded reading — and the car
   * and driver are freed exactly as a photo-complete close frees them.
   * Administration adds the correct return photo later via correct().
   */
  private async closeEndOnNumber(
    trip: { id: string; vehicleId: string; driverId: string; startOdoKm: number | null; endOdoPhoto: string | null; rejectedOdoStage?: string | null },
    nextKm: number,
    actor: FerryActor,
  ) {
    const now = new Date();
    await this.prisma.ferryTrip.update({
      where: { id: trip.id },
      data: {
        endOdoKm: nextKm,
        endOdoPhoto: trip.endOdoPhoto,
        lastActivityAt: now,
        rejectedOdoResolvedAt: now,
        status: 'CLOSED' as const,
        endedAt: now,
      },
    });
    await this.releaseVehicle(trip.vehicleId);
    await this.releaseDriver(trip.driverId);
    await this.bumpMileage(trip.vehicleId, nextKm);
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_TRIP_CLOSED',
      module: 'CARS',
      recordId: trip.id,
      oldValue: { endOdoKm: null, endOdoPhoto: trip.endOdoPhoto, status: 'OPEN' },
      newValue: { endOdoKm: nextKm, endOdoPhoto: trip.endOdoPhoto, complete: true, closedOnNumberOnly: true, photoOnFile: !!trip.endOdoPhoto },
    });
    return {
      id: trip.id,
      stage: 'END' as FerryStage,
      km: nextKm,
      complete: true,
      distanceKm: trip.startOdoKm != null ? nextKm - trip.startOdoKm : null,
    };
  }

  /** W3: true when the driver has an unphotographed closed return inside the
   *  late-photo window (used by the document edge reply). A newer photographed
   *  trip must not hide that gap. */
  async hasLateEndPhoto(driverId: string): Promise<boolean> {
    const cutoff = new Date(Date.now() - LATE_END_PHOTO_WINDOW_MIN * 60_000);
    const trip = await this.prisma.ferryTrip.findFirst({
      where: {
        driverId,
        status: 'CLOSED',
        endOdoKm: { not: null },
        endOdoPhoto: null,
        endedAt: { gte: cutoff },
      },
      select: { id: true },
    });
    return !!trip;
  }

  /**
   * W3: attach a late return dashboard photo after the return NUMBER closed
   * the trip. It only fills endOdoPhoto on the same driver's most recent CLOSED
   * trip that still lacks one; a newer already-photographed trip must not mask
   * an older no-photo trip inside the window. It keeps endOdoKm/status untouched,
   * never overwrites an existing photo, and audits FERRY_END_PHOTO_LATE. The
   * atomic update guards a concurrent administration follow-up photo or second
   * late upload.
   */
  async attachLateEndPhoto(
    driverId: string,
    photo: { buffer: Buffer; size?: number },
    actor: FerryActor,
  ): Promise<LateEndPhotoResult> {
    const orderBy: Prisma.FerryTripOrderByWithRelationInput[] = [{ endedAt: 'desc' }, { startedAt: 'desc' }];
    const include = { vehicle: { select: { vehicleNo: true } } };
    const cutoff = new Date(Date.now() - LATE_END_PHOTO_WINDOW_MIN * 60_000);
    // Priority: an unphotographed closed trip still inside the window, even if
    // a newer trip already has its photo. Only when no such gap exists fall back
    // to the latest closed trip so an old expired gap cannot hide the newer
    // trip's ALREADY reply.
    const noPhoto = await this.prisma.ferryTrip.findFirst({
      where: {
        driverId,
        status: 'CLOSED',
        endOdoKm: { not: null },
        endOdoPhoto: null,
        endedAt: { gte: cutoff },
      },
      orderBy,
      include,
    });
    const latest = noPhoto ?? await this.prisma.ferryTrip.findFirst({
      where: { driverId, status: 'CLOSED', endOdoKm: { not: null } },
      orderBy,
      include,
    });
    if (!latest) return { state: 'NO_TRIP' };
    const base = {
      tripId: latest.id,
      vehicleNo: latest.vehicle?.vehicleNo,
      endOdoKm: latest.endOdoKm ?? undefined,
    };
    if (!noPhoto) return { state: latest.endOdoPhoto ? 'ALREADY' : 'EXPIRED', ...base };
    if (!photo?.buffer?.length) return { state: 'NO_TRIP', ...base };
    let stored: string;
    try {
      const saved = await this.storePhoto(photo, null, latest.startOdoPhoto);
      if (!saved) return { state: 'NO_TRIP', ...base };
      stored = saved;
    } catch (e) {
      if ((e as Error).message === SAME_PHOTO_REASON) return { state: 'SAME_PHOTO', ...base };
      throw e;
    }
    const updated = await this.prisma.ferryTrip.updateMany({
      where: { id: latest.id, status: 'CLOSED', endOdoPhoto: null, endOdoKm: { not: null } },
      data: { endOdoPhoto: stored, lastActivityAt: new Date() },
    });
    if (updated.count === 0) return { state: 'ALREADY', ...base };
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_END_PHOTO_LATE',
      module: 'CARS',
      recordId: latest.id,
      oldValue: { endOdoKm: latest.endOdoKm, endOdoPhoto: null, status: 'CLOSED' },
      newValue: { endOdoKm: latest.endOdoKm, endOdoPhoto: stored, status: 'CLOSED', late: true },
    });
    return { state: 'READY', ...base };
  }

  /** The driver clears his own mis-start (P4 `/cancel`). */
  async cancelForDriver(tripId: string, driverId: string, actor: FerryActor) {
    const trip = await this.prisma.ferryTrip.findUnique({ where: { id: tripId }, select: { driverId: true } });
    if (!trip) throw new NotFoundException('Ferry trip not found');
    if (trip.driverId !== driverId) throw new ConflictException('That ferry trip belongs to another driver');
    return this.cancel(tripId, 'Cancelled by the driver', actor, { notifyDriver: false });
  }

  // ---------- Manual entry (backfill) ----------

  /**
   * Administration fills back a ferry run that never happened in the bot — the
   * driver used /ferry on another car, the phone died, the run was driven but
   * never registered. This is the ONLY way an Administration user creates a
   * trip: the driver path (startForDriver) stays Telegram-only, so a backfill
   * can never be mistaken for a driver start, and the row is marked Manual
   * (correctedAt/correctionNote + the FERRY_TRIP_MANUAL audit) so the panel
   * and the CSV say so wherever a correction is shown.
   *
   * Rules — the same evidence rules as the legs, written as one row:
   *  - driver must exist and be in service (not ON_LEAVE / INACTIVE), car must
   *    exist and be in service (ferryOffRoadReason);
   *  - the window [out, back] must not overlap another ferry trip of the same
   *    car or the same driver, nor a car assignment of the car in that window;
   *  - start km is required (a backfill without it is a guess), end km >= start
   *    km, and neither reading may sit below the car's last recorded return;
   *  - when an end leg is given, the back time must not precede the out time;
   *  - a photo pair may not be the same picture twice (SAME_PHOTO_REASON);
   *  - the 30-day correction window applies to the OUT time, like correct().
   * A run still out (no back time, no end leg) is created OPEN and holds the
   * car + driver exactly like a bot start; a completed run is CLOSED with its
   * endedAt, and the car's mileage learns its return reading.
   */
  async createManual(input: FerryManualInput, actor: FerryActor) {
    const note = (input.note ?? '').trim();
    if (note.length < 2) throw new BadRequestException('A manual entry needs a short note');
    const driverId = (input.driverId ?? '').trim();
    const vehicleId = (input.vehicleId ?? '').trim();
    if (!driverId) throw new BadRequestException('Pick the driver for this manual entry');
    if (!vehicleId) throw new BadRequestException('Pick the car for this manual entry');
    const startKm = this.kmOf(input.startOdoKm);
    if (startKm == null) throw new BadRequestException('Start km is required for a manual entry');
    const endKm = this.kmOf(input.endOdoKm);
    if (endKm != null && endKm < startKm) {
      throw new BadRequestException(
        'Return reading (' + endKm.toLocaleString() + ' km) cannot be less than the departure reading (' + startKm.toLocaleString() + ' km)',
      );
    }

    if (!input.startedAt) throw new BadRequestException('Date and time out is required for a manual entry');
    const startedAt = new Date(input.startedAt);
    if (Number.isNaN(startedAt.getTime())) throw new BadRequestException('Date and time out must be a date and time');
    this.assertInsideCorrectionWindow(startedAt);
    let endedAt: Date | null = null;
    if (input.endedAt) {
      endedAt = new Date(input.endedAt);
      if (Number.isNaN(endedAt.getTime())) throw new BadRequestException('Date and time back must be a date and time');
      if (endedAt.getTime() < startedAt.getTime()) {
        throw new BadRequestException('The return time cannot be before the departure time');
      }
    }
    // No back time but a return reading (or photo) was typed: the run came back,
    // just un-stamped — close it at the save moment rather than invent a time.
    const closed = endedAt != null || endKm != null || !!input.endPhoto?.buffer?.length;
    const endStamp = endedAt ?? (closed ? new Date() : null);

    const [driver, vehicle] = await Promise.all([
      this.prisma.driver.findUnique({
        where: { id: driverId },
        select: { id: true, name: true, status: true },
      }),
      this.prisma.vehicle.findUnique({
        where: { id: vehicleId },
        select: { id: true, vehicleNo: true, brandModel: true, status: true },
      }),
    ]);
    if (!driver) throw new NotFoundException('Driver not found');
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (driver.status === 'ON_LEAVE' || driver.status === 'INACTIVE') {
      throw new ConflictException(
        driver.name + ' is ' + driver.status + ' — a manual entry needs a driver in service',
      );
    }
    const offRoad = ferryOffRoadReason(vehicle.status);
    if (offRoad) throw new ConflictException(vehicle.vehicleNo + ' ' + offRoad + ' — pick a car that is in service');

    // one car, one driver, one window: a backfill sits in the past, so "no live
    // trip right now" is not the rule — the run's own window must be free.
    const windowTo = endStamp ?? startedAt;
    const [carRide, driverRide, carTrip, driverTrip] = await Promise.all([
      hasCarBookingOverlap(this.prisma, 'vehicleId', vehicleId, startedAt, windowTo),
      hasCarBookingOverlap(this.prisma, 'driverId', driverId, startedAt, windowTo),
      this.prisma.ferryTrip.findFirst({
        where: {
          vehicleId,
          status: { not: 'CANCELLED' },
          startedAt: { lt: windowTo },
          OR: [{ endedAt: null }, { endedAt: { gt: startedAt } }],
        },
        select: { id: true, startedAt: true },
      }),
      this.prisma.ferryTrip.findFirst({
        where: {
          driverId,
          status: { not: 'CANCELLED' },
          startedAt: { lt: windowTo },
          OR: [{ endedAt: null }, { endedAt: { gt: startedAt } }],
        },
        select: { id: true, startedAt: true },
      }),
    ]);
    if (carRide) throw new ConflictException(vehicle.vehicleNo + ' was out on an assignment in that window — pick another car or time');
    if (carTrip) {
      throw new ConflictException(
        vehicle.vehicleNo + ' already has a ferry trip in that window (started ' + carTrip.startedAt.toISOString().slice(0, 16).replace('T', ' ') + ') — pick another car or time',
      );
    }
    if (driverTrip) {
      throw new ConflictException(
        driver.name + ' already has a ferry trip in that window (started ' + driverTrip.startedAt.toISOString().slice(0, 16).replace('T', ' ') + ') — pick another driver or time',
      );
    }
    if (driverRide) throw new ConflictException(driver.name + ' was out on an assignment in that window — pick another driver or time');

    // the readings may not undercut what the car already recorded (R26, like correct())
    const baseline = await this.lastReading(vehicleId);
    if (baseline) {
      for (const [label, km] of [['Departure', startKm], ['Return', endKm]] as Array<[string, number | null]>) {
        if (km != null && km < baseline.km) {
          throw new BadRequestException(
            label + ' reading (' + km.toLocaleString() + ' km) is below the car\'s last reading (' + baseline.km.toLocaleString() + ' km) — correct that other trip instead',
          );
        }
      }
    }

    // the duplicate trap: the second photo is stored with the first as its
    // "other leg" file, so storePhoto refuses the same picture twice (and a
    // too-small or non-image file) before anything is written.
    const storedStart = input.startPhoto?.buffer?.length ? await this.storePhoto(input.startPhoto, null, null) : null;
    const storedEnd = input.endPhoto?.buffer?.length ? await this.storePhoto(input.endPhoto, null, storedStart) : null;

    const now = new Date();
    const stampNote = MANUAL_MARK + note;
    const trip = await this.prisma.ferryTrip.create({
      data: {
        driverId,
        vehicleId,
        status: closed ? 'CLOSED' : 'OPEN',
        startedAt,
        startOdoKm: startKm,
        startOdoPhoto: storedStart,
        startOdoAt: storedStart ? startedAt : null,
        endedAt: endStamp,
        endOdoKm: endKm,
        endOdoPhoto: storedEnd,
        lastActivityAt: now,
        // the Manual mark: the panel's Corrected column and the CSV read
        // correctedAt/correctionNote, so a backfill shows there, never silently
        correctedById: actor.userId ?? null,
        correctedAt: now,
        correctionNote: stampNote,
        isManual: true,
        note: stampNote,
      },
    });

    if (closed) {
      // a finished run frees nothing and holds nothing; it only teaches the car
      if (endKm != null) await this.bumpMileage(vehicleId, endKm);
    } else {
      // still out: hold the car and the driver like a bot start does. The
      // partial unique indexes already refused a second OPEN trip for the car
      // or the driver, so these updates are the hold, not a race guard.
      await this.prisma.vehicle
        .updateMany({ where: { id: vehicleId, status: { notIn: ['IN_USE', 'OUT_OF_SERVICE', 'UNDER_MAINTENANCE'] } }, data: { status: 'IN_USE' } })
        .catch(() => undefined);
      await this.prisma.driver
        .updateMany({ where: { id: driverId, status: { not: 'ON_TRIP' } }, data: { status: 'ON_TRIP' } })
        .catch(() => undefined);
    }

    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_TRIP_MANUAL',
      module: 'CARS',
      recordId: trip.id,
      newValue: {
        manual: true,
        driverId,
        driverName: driver.name,
        vehicleId,
        vehicleNo: vehicle.vehicleNo,
        startedAt,
        endedAt: endStamp,
        startOdoKm: startKm,
        endOdoKm: endKm,
        startPhoto: !!storedStart,
        endPhoto: !!storedEnd,
        status: closed ? 'CLOSED' : 'OPEN',
        note,
      },
    });
    return this.getOne(trip.id);
  }

  // ---------- Administration ----------

  /** P5.3: a trip that never happened is cancelled, never deleted (D5). */
  async cancel(tripId: string, note: string, actor: FerryActor, opts: { notifyDriver?: boolean } = {}) {
    const text = (note ?? '').trim();
    if (text.length < 2) throw new BadRequestException('A cancellation needs a short note');
    const trip = await this.findTrip(tripId);
    if (trip.status === 'CANCELLED') throw new ConflictException('This ferry trip is already cancelled');
    this.assertInsideCorrectionWindow(trip.startedAt);

    await this.prisma.ferryTrip.update({
      where: { id: trip.id },
      data: { status: 'CANCELLED', correctedById: actor.userId ?? null, correctedAt: new Date(), correctionNote: text },
    });
    await this.releaseVehicle(trip.vehicleId);
    await this.releaseDriver(trip.driverId);
    // a cancelled trip never counts, so the car's number goes back to what is left
    // (or stays where it was when this run was its only reading)
    await this.recomputeMileage(trip.vehicleId);

    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_TRIP_CANCELLED',
      module: 'CARS',
      recordId: trip.id,
      oldValue: { status: trip.status, startOdoKm: trip.startOdoKm, endOdoKm: trip.endOdoKm },
      newValue: { status: 'CANCELLED', note: text },
    });
    if (opts.notifyDriver !== false) {
      await this.notifyDriver(trip.driverId, fillTemplate((await resolveDriverTemplates(this.telegram)).ferryAdminCancelled, { text }));
    }
    return this.getOne(trip.id);
  }

  /**
   * Administration ends an OPEN trip the driver never brought back (phone ran
   * out, forgot the return, wrong car). This closes the row WITHOUT inventing a
   * reading: the start/return kilometres stay exactly as captured, the distance
   * stays blank when the return leg is missing, and the reason is required,
   * audited and sent to the driver. It is never automatic.
   */
  async endByAdmin(tripId: string, note: string, actor: FerryActor) {
    const text = (note ?? '').trim();
    if (text.length < 2) throw new BadRequestException('Ending a ferry trip needs a short note');
    const trip = await this.findTrip(tripId);
    if (trip.status === 'CLOSED') throw new ConflictException('This ferry trip is already closed');
    if (trip.status === 'CANCELLED') throw new ConflictException('A cancelled ferry trip cannot be ended');

    const now = new Date();
    const noteLine = 'Ended by Administration: ' + text;
    // a number the driver typed without a photo (FERRY_END_RECORDED) is still a
    // real reading — it gets its stamp and the car learns it (P2-6)
    const endKm = trip.endOdoKm;
    await this.prisma.ferryTrip.update({
      where: { id: trip.id },
      data: {
        status: 'CLOSED',
        endedAt: now,
        // FerryTrip has no endOdoAt column (that is CarAssignment) — `endedAt`
        // IS the return reading's time, and gaps pair on it.
        note: [trip.note, noteLine].filter(Boolean).join('\n'),
      },
    });
    await this.releaseVehicle(trip.vehicleId);
    await this.releaseDriver(trip.driverId);
    // the same rule attachEnd() applies: a reading is the newest truth for that
    // car, so closing with one must not leave currentMileage on the older number
    // (service due and the "below last reading" guard read it)
    if (endKm != null) await this.bumpMileage(trip.vehicleId, endKm);

    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_TRIP_ENDED',
      module: 'CARS',
      recordId: trip.id,
      oldValue: { status: trip.status, startOdoKm: trip.startOdoKm, endOdoKm: trip.endOdoKm },
      newValue: {
        status: 'CLOSED',
        endedAt: now,
        note: text,
        startOdoKm: trip.startOdoKm,
        endOdoKm: trip.endOdoKm,
        readingAdded: false,
        mileageBumped: endKm != null,
      },
    });
    await this.notifyDriver(
      trip.driverId,
      fillTemplate((await resolveDriverTemplates(this.telegram)).ferryAdminClosed, { text }),
    );
    return this.getOne(trip.id);
  }

  /** P5.1/P5.2: wrong car or wrong kilo — photos travel, both cars' mileage is re-derived. */
  async correct(tripId: string, input: FerryCorrectInput, actor: FerryActor) {
    const note = (input.note ?? '').trim();
    if (note.length < 2) throw new BadRequestException('A correction needs a short note');

    const trip = await this.findTrip(tripId);
    if (trip.status === 'CANCELLED') throw new ConflictException('A cancelled ferry trip cannot be corrected');
    this.assertInsideCorrectionWindow(trip.startedAt);

    const newVehicleId = input.vehicleId ?? trip.vehicleId;
    const vehicleChanged = newVehicleId !== trip.vehicleId;
    const startKm = input.startOdoKm === undefined ? trip.startOdoKm : this.kmOf(input.startOdoKm);
    const endKm = input.endOdoKm === undefined ? trip.endOdoKm : this.kmOf(input.endOdoKm);
    const startChanged = startKm !== trip.startOdoKm;
    const endChanged = endKm !== trip.endOdoKm;
    const kmChanged = startChanged || endChanged;
    const hasPhoto = !!input.photo?.buffer?.length;
    if (!vehicleChanged && !kmChanged && !hasPhoto) throw new BadRequestException('Nothing to correct — send a vehicle, a reading, or a photo');

    if (startKm != null && endKm != null && endKm < startKm) {
      throw new BadRequestException(
        'Return reading (' +
          endKm.toLocaleString() +
          ' km) cannot be less than the departure reading (' +
          startKm.toLocaleString() +
          ' km)',
      );
    }

    // a corrected reading may not undercut what the car already had before this
    // run — the same rule attachStart/attachEnd apply (R26). Only the readings
    // that changed are checked, and the baseline is the reading before this
    // trip started: a later trip's reading must not block fixing an older run
    // (e.g. entering the missing return reading of a closed trip).
    if (kmChanged) {
      const baseline = await this.lastReading(newVehicleId, trip.id, trip.startedAt);
      if (baseline) {
        for (const [label, km, changed] of [
          ['Departure', startKm, startChanged],
          ['Return', endKm, endChanged],
        ] as Array<[string, number | null, boolean]>) {
          if (changed && km != null && km < baseline.km) {
            throw new BadRequestException(
              label +
                ' reading (' +
                km.toLocaleString() +
                ' km) is below the car\'s last reading (' +
                baseline.km.toLocaleString() +
                ' km) — correct the other trip instead',
            );
          }
        }
        if (startChanged && startKm != null && startKm > baseline.km + MAX_TRIP_KM) {
          throw new BadRequestException(
            'Departure reading (' +
              startKm.toLocaleString() +
              ' km) is more than ' +
              MAX_TRIP_KM +
              ' km above the car\'s last reading (' +
              baseline.km.toLocaleString() +
              ' km) — check the number or the vehicle',
          );
        }
      }
      if (endChanged && endKm != null && startKm != null && endKm > startKm + MAX_TRIP_KM) {
        throw new BadRequestException(
          'Return reading (' +
            endKm.toLocaleString() +
            ' km) is more than ' +
            MAX_TRIP_KM +
            ' km above the departure reading (' +
            startKm.toLocaleString() +
            ' km) — check the number or the vehicle',
        );
      }
    }

    let target = trip.vehicle;
    if (vehicleChanged) {
      const vehicle = await this.prisma.vehicle.findUnique({
        where: { id: newVehicleId },
        select: { id: true, vehicleNo: true, brandModel: true, status: true },
      });
      if (!vehicle) throw new NotFoundException('Vehicle not found');
      // a car that is off the road cannot become the corrected car: the reading
      // would attach to a vehicle nobody was driving
      if (vehicle.status === 'OUT_OF_SERVICE' || vehicle.status === 'UNDER_MAINTENANCE') {
        throw new ConflictException(vehicle.vehicleNo + ' is ' + vehicle.status + ' — pick a car that is in service');
      }
      // "free for that window", not merely free now (P5): a correction moves the
      // run's evidence onto the car that actually drove it, so any overlap —
      // another ferry or an office assignment — is a contradiction, not a warning.
      const window = { from: trip.startedAt, to: trip.endedAt ?? new Date() };
      const ride = await hasCarBookingOverlap(this.prisma, 'vehicleId', newVehicleId, window.from, window.to);
      const other = await this.prisma.ferryTrip.findFirst({
        where: {
          vehicleId: newVehicleId,
          id: { not: trip.id },
          status: { not: 'CANCELLED' },
          startedAt: { lt: window.to },
          OR: [{ endedAt: null }, { endedAt: { gt: window.from } }],
        },
        select: { id: true, startedAt: true, endedAt: true },
      });
      if (ride) throw new ConflictException(vehicle.vehicleNo + ' was out on an assignment in that window — pick another car');
      if (other) throw new ConflictException(vehicle.vehicleNo + ' already has a ferry trip in that window — pick another car');
      target = vehicle;
    }

    // Administration follow-up photo: the return photo is the default (the
    // number-only close left it blank); endOdoPhoto === 'START' targets the
    // departure leg instead. The other leg's picture is refused the same way
    // the driver path refuses it — a duplicate can never become evidence.
    let photoStage: 'START' | 'END' | null = null;
    let storedPhoto: string | null = null;
    if (hasPhoto) {
      photoStage = (input as { endOdoPhoto?: unknown }).endOdoPhoto === 'START' ? 'START' : 'END';
      const other = photoStage === 'END' ? trip.startOdoPhoto : trip.endOdoPhoto;
      if (other && (await this.isSameAsOther(input.photo as { buffer: Buffer }, other))) {
        throw new BadRequestException(SAME_PHOTO_REASON);
      }
      storedPhoto = await this.storePhoto(input.photo as { buffer: Buffer }, photoStage === 'END' ? trip.endOdoPhoto : trip.startOdoPhoto, other);
    }
    const now2 = new Date();
    await this.prisma.ferryTrip.update({
      where: { id: trip.id },
      data: {
        vehicleId: newVehicleId,
        startOdoKm: startKm,
        endOdoKm: endKm,
        ...(storedPhoto && photoStage === 'END' ? { endOdoPhoto: storedPhoto } : {}),
        ...(storedPhoto && photoStage === 'START' ? { startOdoPhoto: storedPhoto } : {}),
        ...(storedPhoto && trip.rejectedOdoStage === photoStage ? { rejectedOdoResolvedAt: now2 } : {}),
        ...(startKm != null && !trip.startOdoAt ? { startOdoAt: new Date() } : {}),
        correctedById: actor.userId ?? null,
        correctedAt: new Date(),
        correctionNote: note,
      },
    });

    // the old car goes back to what its remaining readings say, the new one takes
    // the highest reading it now owns (the rule captureOdometer() applies)
    await this.recomputeMileage(trip.vehicleId);
    if (vehicleChanged) {
      await this.recomputeMileage(newVehicleId);
      await this.releaseVehicle(trip.vehicleId);
      if (trip.status === 'OPEN') {
        // the run is still out: the car that owns it must not also be offered.
        // Not just `AVAILABLE` — a corrected car may already be IN_USE for a
        // later booking, and any in-service status has to become IN_USE (P1-2).
        await this.prisma.vehicle
          .updateMany({
            where: { id: newVehicleId, status: { notIn: ['IN_USE', 'UNDER_MAINTENANCE', 'OUT_OF_SERVICE'] } },
            data: { status: 'IN_USE' },
          })
          .catch(() => undefined);
      }
    }

    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_TRIP_CORRECTED',
      module: 'CARS',
      recordId: trip.id,
      oldValue: {
        vehicleId: trip.vehicleId,
        vehicleNo: trip.vehicle.vehicleNo,
        startOdoKm: trip.startOdoKm,
        endOdoKm: trip.endOdoKm,
      },
      newValue: {
        vehicleId: newVehicleId,
        vehicleNo: target.vehicleNo,
        startOdoKm: startKm,
        endOdoKm: endKm,
        note,
        ...(storedPhoto ? { photoStage, endOdoPhoto: storedPhoto } : {}),
      },
    });
    await this.notifyDriver(
      trip.driverId,
      fillTemplate((await resolveDriverTemplates(this.telegram)).ferryAdminEdited, { note }) +
        ' · ' +
        target.vehicleNo +
        (startKm != null ? ' · ' + startKm.toLocaleString() + ' km' : '') +
        (endKm != null ? ' → ' + endKm.toLocaleString() + ' km' : ''),
    );
    return this.getOne(trip.id);
  }

  /**
   * RC-9 one-click desk recovery: accept the driver's refused START reading
   * when the earlier return is the mistake. Only bypasses the below-last-return
   * guard; a note is mandatory and the decision is audited.
   */
  async overrideStart(tripId: string, input: { note: string }, actor: FerryActor) {
    const note = (input.note ?? '').trim();
    if (note.length < 2) throw new BadRequestException('An override needs a short note');
    const trip = await this.findTrip(tripId);
    if (trip.status === 'CANCELLED') throw new ConflictException('A cancelled ferry trip cannot be overridden');
    if (trip.status !== 'OPEN') throw new ConflictException('Only an open ferry trip departure reading can be overridden');
    if (trip.rejectedOdoStage !== 'START' || trip.rejectedOdoKm == null) {
      throw new BadRequestException('This trip has no refused departure reading to override');
    }
    if (trip.rejectedOdoResolvedAt) throw new ConflictException('This refused reading is already resolved');
    if (!/below the last recorded return/i.test(trip.rejectedOdoReason ?? '')) {
      throw new BadRequestException('Only a below-last-return refusal can be overridden here');
    }
    const km = trip.rejectedOdoKm;
    if (trip.endOdoKm != null && km > trip.endOdoKm) {
      throw new BadRequestException('Departure reading cannot be above the return reading already recorded');
    }
    const photo = trip.startOdoPhoto ?? trip.rejectedOdoPhoto ?? null;
    const now = new Date();
    await this.prisma.ferryTrip.update({
      where: { id: trip.id },
      data: {
        startOdoKm: km,
        startOdoPhoto: photo,
        startOdoAt: trip.startOdoAt ?? now,
        lastActivityAt: now,
        rejectedOdoResolvedAt: now,
        rejectedNudgeAt: null,
        correctedById: actor.userId ?? null,
        correctedAt: now,
      },
    });
    await this.recomputeMileage(trip.vehicleId);
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_START_OVERRIDE',
      module: 'CARS',
      recordId: trip.id,
      oldValue: { startOdoKm: trip.startOdoKm, rejectedOdoKm: trip.rejectedOdoKm, rejectedReason: trip.rejectedOdoReason },
      newValue: { startOdoKm: km, startOdoPhoto: photo, note, belowLastReturn: true, photo: !!photo },
    });
    await this.notifyDriver(
      trip.driverId,
      `✅ Administration က သင့် စထွက် odometer ဂဏန်း ${km.toLocaleString()} km ကို မှတ်တမ်းတင်လိုက်ပါပြီ — ${note}`,
    );
    return this.getOne(trip.id);
  }

  // ---------- §13 auto-release / complete missing end ----------

  /**
   * §13: daily cutoff auto-release. Releases every eligible previous-day OPEN
   * ferry trip (startedAt < startOfTodayYangon) by setting status=CANCELLED,
   * autoReleasedAt=now, freeing vehicle+driver, recomputing mileage, auditing
   * FERRY_TRIP_AUTO_RELEASED and notifying driver+Admin. Never writes end
   * readings. Idempotent: a second tick finds autoReleasedAt set and skips.
   */
  async autoRelease(now: Date = new Date(), actor: FerryActor = { username: 'system' }): Promise<number> {
    const cutoff = await autoReleaseTimeSetting(this.prisma);
    if (!isAtOrAfterAutoReleaseCutoff(now, cutoff)) return 0;
    const startOfToday = startOfTodayYangon(now);
    const eligible = await this.prisma.ferryTrip.findMany({
      where: { status: 'OPEN', startedAt: { lt: startOfToday }, autoReleasedAt: null },
      include: {
        vehicle: { select: { id: true, vehicleNo: true } },
        driver: { select: { id: true, name: true, telegramChatId: true } },
      },
    });
    let released = 0;
    for (const trip of eligible) {
      const claim = await this.prisma.ferryTrip.updateMany({
        where: { id: trip.id, status: 'OPEN', startedAt: { lt: startOfToday }, autoReleasedAt: null },
        data: {
          status: 'CANCELLED',
          autoReleasedAt: now,
          correctedAt: now,
          correctedById: null,
          correctionNote: 'Auto-released: previous-day trip still open at ' + cutoff + ' Yangon cutoff',
        },
      });
      if (claim.count !== 1) continue;
      await this.releaseVehicle(trip.vehicleId);
      await this.releaseDriver(trip.driverId);
      await this.recomputeMileage(trip.vehicleId);
      const elapsedHours = Math.round((now.getTime() - trip.startedAt.getTime()) / 3_600_000);
      await this.audit.log({
        userId: actor.userId,
        username: actor.username,
        action: 'FERRY_TRIP_AUTO_RELEASED',
        module: 'CARS',
        recordId: trip.id,
        oldValue: { status: 'OPEN', startedAt: trip.startedAt, startOdoKm: trip.startOdoKm, endOdoKm: null, endOdoPhoto: null, endedAt: null },
        newValue: {
          status: 'CANCELLED',
          autoReleasedAt: now,
          vehicleId: trip.vehicleId,
          vehicleNo: trip.vehicle?.vehicleNo,
          driverId: trip.driverId,
          driverName: trip.driver?.name,
          startedAt: trip.startedAt,
          cutoffTime: cutoff,
          timezone: 'Asia/Yangon',
          dayBoundary: startOfToday.toISOString(),
          elapsedHours,
          startOdoKm: trip.startOdoKm,
          endOdoKm: null,
          endOdoPhoto: null,
          endedAt: null,
        },
      });
      const driverMsg = fillTemplate((await resolveDriverTemplates(this.telegram)).ferryAutoReleasedDriver, {
        vehicleNo: escapeHtmlLocal(trip.vehicle?.vehicleNo ?? '—'),
        autoReleaseTime: cutoff,
        startedDate: formatYangonDate(trip.startedAt),
        releasedDate: formatYangonDate(now),
      });
      await this.notifyDriver(trip.driverId, driverMsg);
      if (this.permissions && this.notifications) {
        try {
          const userIds = await this.permissions.usersWithPermissions(['ferry.manage']);
          if (userIds.length) {
            const adminTpl = (await resolveDriverTemplates(this.telegram)).ferryAutoReleasedAdmin;
            const adminMsg = fillTemplate(adminTpl, {
              vehicleNo: escapeHtmlLocal(trip.vehicle?.vehicleNo ?? '—'),
              driverName: escapeHtmlLocal(trip.driver?.name ?? '—'),
              startedAt: trip.startedAt.toISOString().slice(0, 16).replace('T', ' '),
              hours: elapsedHours,
              autoReleaseTime: cutoff,
            });
            await this.notifications.notifyMany(userIds, {
              type: 'REMINDER',
              title: 'Ferry auto-released — ' + (trip.vehicle?.vehicleNo ?? '—'),
              body: adminMsg,
              link: '/fleet?tab=ferry',
            });
          }
        } catch { /* best effort */ }
      }
      released++;
    }
    return released;
  }

  /**
   * §13.5: Administration completes the missing end reading of an auto-released
   * trip. Only status=CANCELLED && autoReleasedAt != null. Reuses correct()'s
   * reading/photo validation; sets CLOSED + endedAt + end km/photo; recomputes
   * mileage; audits FERRY_TRIP_AUTO_RELEASE_COMPLETED; notifies driver with
   * ferryAdminAutoCompleted. Does NOT release vehicle/driver.
   */
  async completeAutoReleased(tripId: string, input: {
    note: string;
    startOdoKm?: number | string | null;
    endOdoKm?: number | string | null;
    endedAt?: string | null;
    startPhoto?: { buffer: Buffer; size?: number };
    endPhoto?: { buffer: Buffer; size?: number };
  }, actor: FerryActor) {
    const note = (input.note ?? '').trim();
    if (note.length < 2) throw new BadRequestException('A completion needs a short note');
    const trip = await this.findTrip(tripId);
    if (trip.status === 'OPEN') throw new ConflictException('Use End trip or correction for an open trip');
    if (trip.status === 'CLOSED') throw new ConflictException('This ferry trip is already closed');
    if (trip.status !== 'CANCELLED' || (trip as any).autoReleasedAt == null) {
      throw new ConflictException('A manually cancelled ferry trip cannot be completed');
    }
    this.assertInsideCorrectionWindow(trip.startedAt);

    const startKmInput = input.startOdoKm === undefined ? undefined : this.kmOf(input.startOdoKm);
    const endKmInput = input.endOdoKm === undefined ? undefined : this.kmOf(input.endOdoKm);
    const startKm = startKmInput === undefined ? trip.startOdoKm : (startKmInput ?? trip.startOdoKm);
    // allow omitting start when already present; if present in DB, keep DB value (do not overwrite with different)
    const finalStartKm = trip.startOdoKm != null ? trip.startOdoKm : (startKm ?? null);
    if (trip.startOdoKm != null && startKmInput != null && startKmInput !== trip.startOdoKm) {
      // do not overwrite existing start reading with a different value
    }
    const endKm = endKmInput === undefined ? trip.endOdoKm : endKmInput;

    if (finalStartKm == null) throw new BadRequestException('Start reading is required before completing this trip');
    if (endKm == null) throw new BadRequestException('Return reading is required to complete this trip');

    // endedAt parse
    let endedAt: Date;
    if (input.endedAt) {
      endedAt = new Date(input.endedAt);
      if (Number.isNaN(endedAt.getTime())) throw new BadRequestException('Return time must be a date and time');
    } else {
      endedAt = new Date();
    }
    if (endedAt.getTime() < trip.startedAt.getTime()) throw new BadRequestException('The return time cannot be before the departure time');
    if (endedAt.getTime() > Date.now()) throw new BadRequestException('Return time cannot be in the future');

    // bounds
    if (endKm < finalStartKm) {
      throw new BadRequestException('Return reading (' + endKm.toLocaleString() + ' km) cannot be less than the departure reading (' + finalStartKm.toLocaleString() + ' km)');
    }
    if (endKm > finalStartKm + MAX_TRIP_KM) {
      throw new BadRequestException('Return reading (' + endKm.toLocaleString() + ' km) is more than ' + MAX_TRIP_KM + ' km above the departure reading (' + finalStartKm.toLocaleString() + ' km) — check the number or the vehicle');
    }
    const baseline = await this.lastReading(trip.vehicleId, trip.id, trip.startedAt);
    if (baseline) {
      if (finalStartKm < baseline.km) {
        throw new BadRequestException('Departure reading (' + finalStartKm.toLocaleString() + ' km) is below the car\'s last reading (' + baseline.km.toLocaleString() + ' km) — correct the other trip instead');
      }
      if (finalStartKm > baseline.km + MAX_TRIP_KM) {
        throw new BadRequestException('Departure reading (' + finalStartKm.toLocaleString() + ' km) is more than ' + MAX_TRIP_KM + ' km above the car\'s last reading (' + baseline.km.toLocaleString() + ' km) — check the number or the vehicle');
      }
      if (endKm < baseline.km) {
        throw new BadRequestException('Return reading (' + endKm.toLocaleString() + ' km) is below the car\'s last reading (' + baseline.km.toLocaleString() + ' km) — correct the other trip instead');
      }
    }
    // next-reading guard
    const nextTrip = await this.prisma.ferryTrip.findFirst({
      where: { vehicleId: trip.vehicleId, id: { not: trip.id }, status: { not: 'CANCELLED' }, startedAt: { gte: endedAt }, startOdoKm: { not: null } },
      orderBy: { startedAt: 'asc' },
      select: { startOdoKm: true },
    });
    if (nextTrip && endKm > (nextTrip.startOdoKm as number)) {
      throw new ConflictException('Return reading (' + endKm.toLocaleString() + ' km) is above the vehicle\'s next recorded reading (' + (nextTrip.startOdoKm as number).toLocaleString() + ' km) — correct the newer trip first');
    }
    // overlap guard
    const ride = await hasCarBookingOverlap(this.prisma, 'vehicleId', trip.vehicleId, trip.startedAt, endedAt);
    const otherFerry = await this.prisma.ferryTrip.findFirst({
      where: { vehicleId: trip.vehicleId, id: { not: trip.id }, status: { not: 'CANCELLED' }, startedAt: { lt: endedAt }, OR: [{ endedAt: null }, { endedAt: { gt: trip.startedAt } }] },
      select: { id: true },
    });
    if (ride) throw new ConflictException(trip.vehicle?.vehicleNo + ' was out on an assignment in that window — correct the time first');
    if (otherFerry) throw new ConflictException(trip.vehicle?.vehicleNo + ' already has a ferry trip in that window — correct the time first');
    const driverOther = await this.prisma.ferryTrip.findFirst({
      where: { driverId: trip.driverId, id: { not: trip.id }, status: { not: 'CANCELLED' }, startedAt: { lt: endedAt }, OR: [{ endedAt: null }, { endedAt: { gt: trip.startedAt } }] },
      select: { id: true },
    });
    if (driverOther) throw new ConflictException('Driver already has a ferry trip in that window');

    // photo handling
    const hasStartPhoto = !!input.startPhoto?.buffer?.length;
    const hasEndPhoto = !!input.endPhoto?.buffer?.length;
    if (hasStartPhoto && trip.startOdoPhoto) throw new BadRequestException('Start photo already exists');
    if (hasEndPhoto && trip.endOdoPhoto) throw new BadRequestException('Return photo already exists');
    let storedStartPhoto: string | null = null;
    let storedEndPhoto: string | null = null;
    // same-photo guards
    if (hasStartPhoto && trip.endOdoPhoto) {
      const same = await this.isSameAsOther(input.startPhoto as { buffer: Buffer }, trip.endOdoPhoto);
      if (same) throw new BadRequestException(SAME_PHOTO_REASON);
    }
    if (hasEndPhoto && (trip.startOdoPhoto || storedStartPhoto)) {
      const other = storedStartPhoto ? storedStartPhoto : trip.startOdoPhoto;
      if (other) {
        const same = await this.isSameAsOther(input.endPhoto as { buffer: Buffer }, other);
        if (same) throw new BadRequestException(SAME_PHOTO_REASON);
      }
    }
    if (hasStartPhoto) {
      try { storedStartPhoto = await this.storePhoto(input.startPhoto as { buffer: Buffer }, trip.startOdoPhoto, trip.endOdoPhoto); } catch (e) { throw e; }
    }
    if (hasEndPhoto) {
      try { storedEndPhoto = await this.storePhoto(input.endPhoto as { buffer: Buffer }, trip.endOdoPhoto, (storedStartPhoto ?? trip.startOdoPhoto)); } catch (e) {
        // cleanup stored start photo
        throw e;
      }
    }

    // atomic claim
    const data: any = {
      status: 'CLOSED',
      startOdoKm: finalStartKm,
      endOdoKm: endKm,
      endedAt,
      correctedById: actor.userId ?? null,
      correctedAt: new Date(),
      correctionNote: [trip.correctionNote, 'Completed after auto-release: ' + note].filter(Boolean).join('\n'),
    };
    if (storedStartPhoto) data.startOdoPhoto = storedStartPhoto;
    if (storedEndPhoto) data.endOdoPhoto = storedEndPhoto;
    if (trip.startOdoAt == null && finalStartKm != null) data.startOdoAt = new Date();
    if (trip.rejectedOdoStage === 'START' && storedStartPhoto) data.rejectedOdoResolvedAt = new Date();
    if (trip.rejectedOdoStage === 'END' && storedEndPhoto) data.rejectedOdoResolvedAt = new Date();

    const claim = await this.prisma.ferryTrip.updateMany({
      where: { id: trip.id, status: 'CANCELLED', autoReleasedAt: { not: null } },
      data,
    });
    if (claim.count !== 1) {
      // cleanup photos
      throw new ConflictException('Trip changed by another action — reload and try again');
    }

    await this.recomputeMileage(trip.vehicleId);
    const mileageAfter = await this.prisma.vehicle.findUnique({ where: { id: trip.vehicleId }, select: { currentMileage: true } }).then((v: any) => v?.currentMileage ?? null);

    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'FERRY_TRIP_AUTO_RELEASE_COMPLETED',
      module: 'CARS',
      recordId: trip.id,
      oldValue: { status: 'CANCELLED', autoReleasedAt: trip.autoReleasedAt, startedAt: trip.startedAt, startOdoKm: trip.startOdoKm, endOdoKm: null, endedAt: null, startOdoPhoto: trip.startOdoPhoto ?? null, endOdoPhoto: null, correctionNote: trip.correctionNote },
      newValue: { status: 'CLOSED', autoReleasedAt: trip.autoReleasedAt, startOdoKm: finalStartKm, endOdoKm: endKm, endedAt, note, distanceKm: endKm - finalStartKm, newStartPhoto: storedStartPhoto, newEndPhoto: storedEndPhoto, startPhoto: (storedStartPhoto ?? trip.startOdoPhoto), endPhoto: (storedEndPhoto ?? trip.endOdoPhoto), mileageAfter },
    });

    await this.notifyDriver(trip.driverId, fillTemplate((await resolveDriverTemplates(this.telegram)).ferryAdminAutoCompleted, {
      vehicleNo: trip.vehicle?.vehicleNo ?? '—',
      startKm: finalStartKm.toLocaleString(),
      endKm: endKm.toLocaleString(),
      note,
    }));

    return this.getOne(trip.id);
  }

  // ---------- helpers ----------

  /**
   * A reading the guards refused is kept on the row — number, reason and time —
   * so the trip panel shows what the driver sent and why it was not used. The
   * row itself is otherwise untouched: no photo is written and no mileage moves.
   */
  private async recordRejected(
    tripId: string,
    stage: FerryStage,
    km: number,
    reason: string,
    actor: FerryActor,
    photo?: { buffer: Buffer; size?: number },
    meta?: {
      belowLastReturn?: boolean;
      lastReturnKm?: number;
      lastReturnDate?: string;
      lastReturnSource?: string;
      lastReturnRefId?: string | null;
      vehicleNo?: string;
    },
  ) {
    const rejectedPhoto = photo?.buffer?.length && this.capture.storeRejectedPhoto ? await this.capture.storeRejectedPhoto('ferry', photo) : null;
    await this.prisma.ferryTrip
      .update({
        where: { id: tripId },
        data: {
          rejectedOdoStage: stage,
          rejectedOdoKm: km,
          rejectedOdoReason: reason,
          rejectedOdoAt: new Date(),
          rejectedOdoResolvedAt: null,
          rejectedNudgeAt: null, // a new refusal earns its own reminder
          ...(rejectedPhoto ? { rejectedOdoPhoto: rejectedPhoto } : {}),
        },
      })
      .catch(() => undefined);
    // the refusal is part of the trip's record: who sent what, when, and why it
    // was not used — the panel shows it, the audit trail keeps it
    await this.audit
      .log({
        userId: actor.userId,
        username: actor.username,
        action: stage === 'END' ? 'FERRY_END_REJECTED' : 'FERRY_START_REJECTED',
        module: 'CARS',
        recordId: tripId,
        newValue: { stage, km, reason, ...(meta ?? {}), ...(rejectedPhoto ? { photo: true, photoName: rejectedPhoto } : {}) },
      })
      .catch(() => undefined);
    if (meta?.belowLastReturn) {
      await this.alertAdminsBelowReturn(tripId, stage, km, reason, meta).catch(() => undefined);
    }
  }

  /** RC-9: one in-app + Telegram alert to Administration when a START is refused for being below the last return. */
  private async alertAdminsBelowReturn(
    tripId: string,
    stage: FerryStage,
    km: number,
    reason: string,
    meta: { lastReturnKm?: number; lastReturnDate?: string; vehicleNo?: string },
  ) {
    if (!this.notifications || !this.permissions || typeof this.permissions.usersWithPermissions !== 'function') return;
    const adminIds = await this.permissions.usersWithPermissions(['ferry.manage']).catch(() => [] as string[]);
    if (!adminIds.length) return;
    const trip = await this.prisma.ferryTrip.findUnique({
      where: { id: tripId },
      select: { driver: { select: { name: true } }, vehicle: { select: { vehicleNo: true } } },
    }).catch(() => null);
    const vehicleNo = meta.vehicleNo ?? trip?.vehicle?.vehicleNo ?? '-';
    const driver = trip?.driver?.name ?? 'Driver';
    const title = `Odometer refused — ferry ${stage} ${km.toLocaleString()} km is below last return (${vehicleNo})`;
    const body =
      `${driver} · ${vehicleNo}: ${reason}. ` +
      `Last return: ${meta.lastReturnKm != null ? meta.lastReturnKm.toLocaleString() + ' km' : '-'} on ${meta.lastReturnDate ?? '-'}. ` +
      'Open the trip to correct the earlier return or override this reading. The driver can send a corrected number at any time.';
    await this.notifications.notifyMany(adminIds, {
      type: 'FERRY_START_STALLED',
      title,
      body,
      link: `/fleet?tab=ferry&openTrip=${tripId}`,
    }).catch(() => undefined);
  }

  /** A photo-only arrival the same-photo guard refused: no number was sent, so
   *  the panel shows the picture and the reason but claims no kilo. Resolved
   *  when a real reading for that stage lands. */
  private async recordRejectedPhotoOnly(tripId: string, stage: FerryStage, reason: string, actor: FerryActor, photo?: { buffer: Buffer; size?: number }, km?: number | null) {
    const rejectedPhoto = photo?.buffer?.length && this.capture.storeRejectedPhoto ? await this.capture.storeRejectedPhoto('ferry', photo) : null;
    // RC-15: a photo the size guard refused cannot be kept as evidence, but the
    // refusal must still be recorded on the trip and in the audit trail.
    await this.prisma.ferryTrip
      .update({
        where: { id: tripId },
        data: {
          rejectedOdoStage: stage,
          rejectedOdoKm: km ?? null,
          rejectedOdoReason: reason,
          rejectedOdoAt: new Date(),
          rejectedOdoResolvedAt: null,
          rejectedNudgeAt: null,
          ...(rejectedPhoto ? { rejectedOdoPhoto: rejectedPhoto } : {}),
        },
      })
      .catch(() => undefined);
    await this.audit
      .log({
        userId: actor.userId,
        username: actor.username,
        action: stage === 'END' ? 'FERRY_END_REJECTED' : 'FERRY_START_REJECTED',
        module: 'CARS',
        recordId: tripId,
        newValue: { stage, km: null, reason, ...(rejectedPhoto ? { photo: true, photoName: rejectedPhoto } : {}) },
      })
      .catch(() => undefined);
  }

  /** Photo guard refusals from the capture engine (size, format, unreadable). */
  private isPhotoGuardReason(reason: string): boolean {
    return /^(That image is too small|The odometer photo|Photo too large)/.test(reason);
  }

  private stageOf(stage: string): FerryStage {
    if (stage === 'START' || stage === 'END') return stage;
    throw new BadRequestException('stage must be START or END');
  }

  /** undefined = not sent, null = sent empty (cleared) — both are "no number". */
  private kmOf(km?: number | string | null): number | null {
    if (km === undefined || km === null || km === '') return null;
    return this.capture.kmOf(km);
  }

  private async storePhoto(photo: { buffer: Buffer }, existing: string | null, otherPhoto?: string | null) {
    const { stored } = await this.capture.storePhoto('ferry', photo, existing, (name) =>
      this.prisma.ferryTrip.count({ where: { OR: [{ startOdoPhoto: name }, { endOdoPhoto: name }] } }),
      otherPhoto,
    );
    return stored;
  }

  /**
   * True when a new upload is byte-identical to the other leg's stored photo
   * (after the metadata strip). The caller keeps that photo as rejected
   * evidence and refuses it with the capture engine's own message.
   */
  private async isSameAsOther(photo: { buffer: Buffer }, otherPhoto: string): Promise<boolean> {
    const type = photo?.buffer?.length ? sniffImageType(photo.buffer) : null;
    if (!type || !ODO_FILE_NAME.test(otherPhoto)) return false; // storePhoto raises the real error
    const otherHash = fileFingerprint(path.join(this.root, PHOTO_DIR, otherPhoto));
    return samePhoto(photoFingerprint(photo.buffer, type.mime), otherHash);
  }

  /** D5: no correction (readings, car or cancel) reaches further back than this. */
  private assertInsideCorrectionWindow(startedAt: Date) {
    const ageDays = (Date.now() - startedAt.getTime()) / 86_400_000;
    if (ageDays > CORRECTION_WINDOW_DAYS) {
      throw new BadRequestException('Only the last ' + CORRECTION_WINDOW_DAYS + ' days can be corrected (D5)');
    }
  }

  private async findTrip(id: string) {
    const trip = await this.prisma.ferryTrip.findUnique({
      where: { id },
      include: { vehicle: { select: { id: true, vehicleNo: true, brandModel: true, status: true } } },
    });
    if (!trip) throw new NotFoundException('Ferry trip not found');
    return trip;
  }

  private async loadForLeg(id: string, driverId?: string) {
    const trip = await this.prisma.ferryTrip.findUnique({
      where: { id },
      include: { vehicle: { select: { id: true, vehicleNo: true } } },
    });
    if (!trip) throw new NotFoundException('Ferry trip not found');
    if (driverId && trip.driverId !== driverId) throw new ConflictException('That ferry trip belongs to another driver');
    if (trip.status !== 'OPEN') throw new ConflictException('This ferry trip is already ' + trip.status.toLowerCase());
    return trip;
  }

  /** The newest reading the car already had before `before` (default: any time) — one rule for both flows (R26, B-C6). */
  private async lastReading(vehicleId: string, excludeTripId?: string, before?: Date): Promise<{ km: number; at: Date; source?: string; refId?: string | null } | null> {
    const reading = await lastVehicleReading(this.prisma, vehicleId, { excludeTripId, before });
    return reading ? { km: reading.km, at: reading.at ?? new Date(0), source: reading.source, refId: reading.refId } : null;
  }

  /**
   * currentMileage = the highest return reading the car still owns.
   *
   * When there is nothing left to derive from — the write took the car's only
   * reading away (a trip moved to another car, or a cancelled run) — the car
   * keeps the number it last showed. Zeroing it there would wipe a mileage that
   * came from the odometer (or from the office, at creation) merely because the
   * evidence moved elsewhere.
   */
  private async recomputeMileage(vehicleId: string) {
    const [assignment, ferry] = await Promise.all([
      this.prisma.carAssignment.aggregate({ where: { vehicleId, endOdoKm: { not: null } }, _max: { endOdoKm: true } }),
      this.prisma.ferryTrip.aggregate({
        where: { vehicleId, status: 'CLOSED', endOdoKm: { not: null } },
        _max: { endOdoKm: true },
      }),
    ]);
    const readings = [assignment._max.endOdoKm, ferry._max.endOdoKm].filter((v): v is number => v != null);
    // nothing left to derive from: keep the last known value, never zero the car
    if (!readings.length) return null;
    const next = Math.max(...readings);
    await this.prisma.vehicle
      .update({ where: { id: vehicleId }, data: { currentMileage: next } })
      .catch(() => undefined);
    return next;
  }

  /** A reading is the newest truth for that car — never move it back (P1 rule). */
  private async bumpMileage(vehicleId: string, km: number) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { currentMileage: true } });
    const next = Math.max(km, vehicle?.currentMileage ?? 0);
    if (next !== (vehicle?.currentMileage ?? 0)) {
      await this.prisma.vehicle
        .update({ where: { id: vehicleId }, data: { currentMileage: next } })
        .catch(() => undefined);
    }
  }

  /**
   * Free the car only when nothing else holds it: a live assignment, another
   * OPEN ferry, or a car request still booked for it. `assign()` sets IN_USE at
   * assignment time, so without the booking arm ending a ferry trip on a car
   * with a 15:00 request would flip it to AVAILABLE and offer it again (P1-2).
   */
  private async releaseVehicle(vehicleId: string) {
    await releaseFerryVehicle(this.prisma, vehicleId);
  }

  private async releaseDriver(driverId: string) {
    const [ride, open, returning] = await Promise.all([
      this.prisma.carAssignment.findFirst({ where: { driverId, ...liveRideWhere }, select: { id: true } }),
      this.prisma.ferryTrip.findFirst({ where: { driverId, status: 'OPEN' }, select: { id: true } }),
      driverHasOpenReturnLeg(this.prisma, driverId),
    ]);
    if (ride || open || returning) return;
    await this.prisma.driver
      .updateMany({ where: { id: driverId, status: 'ON_TRIP' }, data: { status: 'AVAILABLE' } })
      .catch(() => undefined);
  }

  /** D5: the driver is the only person told — no broadcast, Administration reads the digest. */
  private async notifyDriver(driverId: string, text: string) {
    if (!this.telegram) return;
    const driver = await this.prisma.driver
      .findUnique({ where: { id: driverId }, select: { telegramChatId: true } })
      .catch(() => null);
    if (!driver?.telegramChatId) return;
    await this.telegram.sendRaw(driver.telegramChatId, text).catch(() => undefined);
  }
}
