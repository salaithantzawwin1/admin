import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../org/org.service';
import { OdoGap, OdoReading, computeOdoGaps, gapKey, gapsStartingFrom, yangonDateString, yangonDayStart } from './odometer-gaps.logic';
import { TimetableService } from '../settings/timetable.service';
import { legModelEnabled } from './leg-model';

export interface GapNoteInput {
  vehicleId: string;
  fromAt: string;
  fromKm: number;
  toAt: string;
  toKm: number;
  reason: string;
}

export interface GapListItem extends OdoGap {
  status: 'OPEN' | 'EXPLAINED';
  reason: string | null;
  explainedBy: string | null;
  explainedAt: string | null;
}

export interface GapListQuery {
  vehicleId?: string;
  status?: string;
  from?: string;
  to?: string;
  q?: string;
}

/** The page opens on the last 90 days; a call can ask for another window. */
const DEFAULT_DAYS = 90;
/** Widest window one call may scan — a year of readings stays a bounded load. */
const MAX_DAYS = 366;
const DAY_MS = 86_400_000;
const YANGON_OFFSET_MS = 6.5 * 3_600_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Car reading field from the linked leg under the flag (or the projection). */
function carField(useLeg: boolean, col: string): Prisma.Sql {
  const q = Prisma.raw(`"${col}"`);
  return Prisma.sql`CASE WHEN ${useLeg} AND c."activeLegId" IS NOT NULL THEN lg.${q} ELSE c.${q} END`;
}

/**
 * A vehicleId that is not a UUID can never match a row — Prisma throws on it
 * (HTTP 500 live). Treat it as a filter that matches nothing on read, and as
 * a clear 400 on write, instead of crashing the request.
 */
export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v.trim());
}

/**
 * Fleet → Odometer gaps: the distance between two consecutive readings of the
 * same car that no trip accounts for.
 *
 * Read-only over the two writers (ferry trips, car assignments) plus one small
 * table of explanations. Every load is limited to a date window — the window
 * itself, plus the one reading each car made just before it, so the first gap
 * inside the window is still complete without pulling the car's whole history.
 * It never writes a reading and never touches Vehicle.currentMileage: an
 * explanation is a note, not usage.
 */
@Injectable()
export class OdometerGapsService {
  constructor(private prisma: PrismaService, private audit: AuditService, private timetable: TimetableService) {}

  private range(fromQ?: string, toQ?: string) {
    // A malformed or impossible day (2026-02-31) must not quietly become a
    // different day the user never picked — say so instead of scanning it.
    if (fromQ) {
      if (!DATE_ONLY.test(fromQ) || yangonDayStart(fromQ) == null) throw new BadRequestException('Pick valid dates');
    }
    if (toQ) {
      if (!DATE_ONLY.test(toQ) || yangonDayStart(toQ) == null) throw new BadRequestException('Pick valid dates');
    }
    const nowY = Date.now() + YANGON_OFFSET_MS;
    const toStr = toQ && DATE_ONLY.test(toQ) ? toQ : new Date(nowY).toISOString().slice(0, 10);
    const fromStr =
      fromQ && DATE_ONLY.test(fromQ) ? fromQ : new Date(nowY - (DEFAULT_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
    const from = new Date(yangonDayStart(fromStr) as number);
    const toMs = yangonDayStart(toStr) as number;
    const to = new Date(toMs + DAY_MS - 1);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('Pick valid dates');
    if (to.getTime() < from.getTime()) throw new BadRequestException('The start date is after the end date');
    if (to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) {
      throw new BadRequestException('Pick a range of at most 366 days');
    }
    return { from, to, fromStr, toStr };
  }

  /** Readings inside the window only. */
  private async readings(from: Date, to: Date, vehicleId?: string): Promise<OdoReading[]> {
    const vehicleWhere = vehicleId ? { vehicleId } : {};
    const [ferry, cars] = await Promise.all([
      this.prisma.ferryTrip.findMany({
        where: {
          ...vehicleWhere,
          // A cancelled trip never happened: its readings must not pair with
          // real ones and invent a gap (recomputeMileage already ignores it).
          status: { not: 'CANCELLED' },
          OR: [
            { startedAt: { gte: from, lte: to } },
            { startOdoAt: { gte: from, lte: to } },
            { endedAt: { gte: from, lte: to } },
          ],
        },
        select: {
          id: true,
          vehicleId: true,
          startedAt: true,
          startOdoAt: true,
          startOdoKm: true,
          endedAt: true,
          endOdoKm: true,
          vehicle: { select: { vehicleNo: true } },
          driver: { select: { name: true } },
        },
      }),
      this.prisma.carAssignment.findMany({
        where: {
          ...vehicleWhere,
          OR: [
            { startOdoAt: { gte: from, lte: to } },
            { endOdoAt: { gte: from, lte: to } },
          ],
        },
        select: {
          id: true,
          vehicleId: true,
          startOdoKm: true,
          startOdoAt: true,
          endOdoKm: true,
          endOdoAt: true,
          vehicle: { select: { vehicleNo: true } },
          request: { select: { docNumber: true } },
        },
      }),
    ]);

    const inWindow = (at: Date | null) => !!at && at.getTime() >= from.getTime() && at.getTime() <= to.getTime();
    const out: OdoReading[] = [];
    for (const f of ferry) {
      const vehicleNo = f.vehicle?.vehicleNo ?? '';
      const label = `Ferry · ${f.driver?.name ?? 'driver'}`;
      // the reading is stamped with when it arrived, not when the row opened
      const startAt = f.startOdoAt ?? f.startedAt;
      if (f.startOdoKm != null && inWindow(startAt)) {
        out.push({ vehicleId: f.vehicleId, vehicleNo, at: startAt, km: f.startOdoKm, source: 'FERRY_START', tripKind: 'FERRY', tripId: f.id, label });
      }
      if (f.endOdoKm != null && inWindow(f.endedAt)) {
        out.push({ vehicleId: f.vehicleId, vehicleNo, at: f.endedAt as Date, km: f.endOdoKm, source: 'FERRY_END', tripKind: 'FERRY', tripId: f.id, label });
      }
    }
    for (const c of cars) {
      const vehicleNo = c.vehicle?.vehicleNo ?? '';
      const label = c.request?.docNumber ? `Car ${c.request.docNumber}` : 'Car request';
      if (c.startOdoKm != null && inWindow(c.startOdoAt)) {
        out.push({ vehicleId: c.vehicleId, vehicleNo, at: c.startOdoAt as Date, km: c.startOdoKm, source: 'CAR_START', tripKind: 'CAR', tripId: c.id, label });
      }
      if (c.endOdoKm != null && inWindow(c.endOdoAt)) {
        out.push({ vehicleId: c.vehicleId, vehicleNo, at: c.endOdoAt as Date, km: c.endOdoKm, source: 'CAR_END', tripKind: 'CAR', tripId: c.id, label });
      }
    }
    return out;
  }

  /**
   * The last reading each car made BEFORE the window. Without it the first gap
   * inside the window would start from nothing; with it the page stays exact
   * and still loads only a bounded set of rows.
   */
  private async boundaryReadings(vehicleIds: string[], from: Date): Promise<OdoReading[]> {
    if (!vehicleIds.length) return [];
    const ids = Prisma.join(vehicleIds.map((id) => Prisma.sql`${id}::uuid`));
    const useLeg = await legModelEnabled(this.prisma);
    const cAt = (col: string) => carField(useLeg, col);
    const rows = await this.prisma.$queryRaw<
      Array<{ vehicleId: string; vehicleNo: string; at: Date; km: number; source: string; kind: string; tripId: string; label: string }>
    >`
      WITH r AS (
        SELECT v.id AS "vehicleId", v."vehicleNo", COALESCE(f."startOdoAt", f."startedAt") AS at, f."startOdoKm" AS km,
               'FERRY_START' AS source, 'FERRY' AS kind, f.id AS "tripId",
               'Ferry · ' || COALESCE(d.name, 'driver') AS label
        FROM ferry_trips f
        JOIN vehicles v ON v.id = f."vehicleId"
        LEFT JOIN drivers d ON d.id = f."driverId"
        WHERE f."startOdoKm" IS NOT NULL AND f.status <> 'CANCELLED' AND COALESCE(f."startOdoAt", f."startedAt") < ${from}
        UNION ALL
        SELECT v.id, v."vehicleNo", f."endedAt", f."endOdoKm",
               'FERRY_END', 'FERRY', f.id,
               'Ferry · ' || COALESCE(d.name, 'driver')
        FROM ferry_trips f
        JOIN vehicles v ON v.id = f."vehicleId"
        LEFT JOIN drivers d ON d.id = f."driverId"
        WHERE f."endOdoKm" IS NOT NULL AND f.status <> 'CANCELLED' AND f."endedAt" IS NOT NULL AND f."endedAt" < ${from}
        UNION ALL
        SELECT v.id, v."vehicleNo", ${cAt('startOdoAt')}, ${cAt('startOdoKm')},
               'CAR_START', 'CAR', c.id,
               COALESCE('Car ' || rd."docNumber", 'Car request')
        FROM car_assignments c
        LEFT JOIN car_trip_legs lg ON lg.id = c."activeLegId"
        JOIN vehicles v ON v.id = c."vehicleId"
        LEFT JOIN request_documents rd ON rd.id = c."requestId"
        WHERE ${cAt('startOdoKm')} IS NOT NULL AND ${cAt('startOdoAt')} IS NOT NULL AND ${cAt('startOdoAt')} < ${from}
        UNION ALL
        SELECT v.id, v."vehicleNo", ${cAt('endOdoAt')}, ${cAt('endOdoKm')},
               'CAR_END', 'CAR', c.id,
               COALESCE('Car ' || rd."docNumber", 'Car request')
        FROM car_assignments c
        LEFT JOIN car_trip_legs lg ON lg.id = c."activeLegId"
        JOIN vehicles v ON v.id = c."vehicleId"
        LEFT JOIN request_documents rd ON rd.id = c."requestId"
        WHERE ${cAt('endOdoKm')} IS NOT NULL AND ${cAt('endOdoAt')} IS NOT NULL AND ${cAt('endOdoAt')} < ${from}
      )
      SELECT DISTINCT ON ("vehicleId") "vehicleId", "vehicleNo", at, km, source, kind, "tripId", label
      FROM r
      WHERE "vehicleId" IN (${ids})
      ORDER BY "vehicleId", at DESC
    `;
    return rows.map((r) => ({
      vehicleId: r.vehicleId,
      vehicleNo: r.vehicleNo ?? '',
      at: r.at,
      km: Number(r.km),
      source: r.source as OdoReading['source'],
      tripKind: r.kind as OdoReading['tripKind'],
      tripId: r.tripId,
      label: r.label ?? '',
    }));
  }

  /**
   * The other end of every trip that has a reading inside the window but whose
   * mate sits outside it (before `from` or after `to`). Without the mate the
   * trip looks one-reading and its own distance becomes a fake gap at the edge.
   */
  private async edgeReadings(vehicleIds: string[], from: Date, to: Date): Promise<OdoReading[]> {
    if (!vehicleIds.length) return [];
    const ids = Prisma.join(vehicleIds.map((id) => Prisma.sql`${id}::uuid`));
    const useLeg = await legModelEnabled(this.prisma);
    const cAt = (col: string) => carField(useLeg, col);
    const rows = await this.prisma.$queryRaw<
      Array<{ vehicleId: string; vehicleNo: string; at: Date; km: number; source: string; kind: string; tripId: string; label: string }>
    >`
      WITH r AS (
        SELECT v.id AS "vehicleId", v."vehicleNo", COALESCE(f."startOdoAt", f."startedAt") AS at, f."startOdoKm" AS km,
               'FERRY_START' AS source, 'FERRY' AS kind, f.id AS "tripId",
               'Ferry · ' || COALESCE(d.name, 'driver') AS label,
               f."endedAt" AS mate
        FROM ferry_trips f
        JOIN vehicles v ON v.id = f."vehicleId"
        LEFT JOIN drivers d ON d.id = f."driverId"
        WHERE f."startOdoKm" IS NOT NULL AND f.status <> 'CANCELLED'
          AND (COALESCE(f."startOdoAt", f."startedAt") < ${from} OR COALESCE(f."startOdoAt", f."startedAt") > ${to})
          AND f."endedAt" IS NOT NULL AND f."endedAt" >= ${from} AND f."endedAt" <= ${to}
        UNION ALL
        SELECT v.id, v."vehicleNo", f."endedAt", f."endOdoKm",
               'FERRY_END', 'FERRY', f.id,
               'Ferry · ' || COALESCE(d.name, 'driver'),
               COALESCE(f."startOdoAt", f."startedAt")
        FROM ferry_trips f
        JOIN vehicles v ON v.id = f."vehicleId"
        LEFT JOIN drivers d ON d.id = f."driverId"
        WHERE f."endOdoKm" IS NOT NULL AND f.status <> 'CANCELLED'
          AND (f."endedAt" < ${from} OR f."endedAt" > ${to})
          AND COALESCE(f."startOdoAt", f."startedAt") >= ${from} AND COALESCE(f."startOdoAt", f."startedAt") <= ${to}
        UNION ALL
        SELECT v.id, v."vehicleNo", ${cAt('startOdoAt')}, ${cAt('startOdoKm')},
               'CAR_START', 'CAR', c.id,
               COALESCE('Car ' || rd."docNumber", 'Car request'),
               ${cAt('endOdoAt')}
        FROM car_assignments c
        LEFT JOIN car_trip_legs lg ON lg.id = c."activeLegId"
        JOIN vehicles v ON v.id = c."vehicleId"
        LEFT JOIN request_documents rd ON rd.id = c."requestId"
        WHERE ${cAt('startOdoKm')} IS NOT NULL AND ${cAt('startOdoAt')} IS NOT NULL
          AND (${cAt('startOdoAt')} < ${from} OR ${cAt('startOdoAt')} > ${to})
          AND ${cAt('endOdoAt')} >= ${from} AND ${cAt('endOdoAt')} <= ${to}
        UNION ALL
        SELECT v.id, v."vehicleNo", ${cAt('endOdoAt')}, ${cAt('endOdoKm')},
               'CAR_END', 'CAR', c.id,
               COALESCE('Car ' || rd."docNumber", 'Car request'),
               ${cAt('startOdoAt')}
        FROM car_assignments c
        LEFT JOIN car_trip_legs lg ON lg.id = c."activeLegId"
        JOIN vehicles v ON v.id = c."vehicleId"
        LEFT JOIN request_documents rd ON rd.id = c."requestId"
        WHERE ${cAt('endOdoKm')} IS NOT NULL AND ${cAt('endOdoAt')} IS NOT NULL
          AND (${cAt('endOdoAt')} < ${from} OR ${cAt('endOdoAt')} > ${to})
          AND ${cAt('startOdoAt')} >= ${from} AND ${cAt('startOdoAt')} <= ${to}
      )
      SELECT DISTINCT ON ("vehicleId", "tripId", source) "vehicleId", "vehicleNo", at, km, source, kind, "tripId", label
      FROM r
      WHERE "vehicleId" IN (${ids}) AND at IS NOT NULL
      ORDER BY "vehicleId", "tripId", source, at
    `;
    return rows.map((r) => ({
      vehicleId: r.vehicleId,
      vehicleNo: r.vehicleNo ?? '',
      at: r.at,
      km: Number(r.km),
      source: r.source as OdoReading['source'],
      tripKind: r.kind as OdoReading['tripKind'],
      tripId: r.tripId,
      label: r.label ?? '',
    }));
  }

  async list(query: GapListQuery) {
    const asked = this.range(query.from, query.to);
    // A non-UUID vehicleId matches no car — short-circuit before any query
    // touches it, so a stale link/bookmark returns an empty page, not a 500.
    if (query.vehicleId != null && query.vehicleId !== '' && !isUuid(query.vehicleId)) {
      return {
        items: [],
        range: { from: asked.fromStr, to: asked.toStr },
        countingFrom: await this.timetable.odometerStartDate().catch(() => null),
        countingStartsAfterWindow: false,
        summary: { open: 0, explained: 0, openKm: 0, reversed: 0 },
      };
    }
    // Company go-live: before this day the fleet was still on trial data, so a
    // reading from the trial must never be paired with a real one.
    const countingFrom = await this.timetable.odometerStartDate();
    const countingMs = countingFrom ? yangonDayStart(countingFrom) : null;
    let from = asked.from;
    if (countingMs != null && countingMs > from.getTime()) from = new Date(countingMs);
    const to = asked.to;
    const toStr = asked.toStr;
    // Go-live can sit after the end of the window (set for tomorrow): nothing can
    // be shown yet, and from > to would be a nonsense range on the page.
    if (from.getTime() > to.getTime()) {
      return {
        items: [],
        range: { from: toStr, to: toStr },
        countingFrom,
        countingStartsAfterWindow: true,
        summary: { open: 0, explained: 0, openKm: 0, reversed: 0 },
      };
    }
    const fromStr = yangonDateString(from.getTime());
    const inWindow = await this.readings(from, to, query.vehicleId);
    const vehicleIds = Array.from(new Set(inWindow.map((r) => r.vehicleId)));
    // The boundary row alone cannot tell the truth about a trip that straddles
    // the window edge (its other end sits inside the window, and vice versa).
    // Load the mate reading of every trip that touches the edge pair, so a
    // trip's own start -> end still covers itself and no false gap appears.
    const edge = await this.edgeReadings(vehicleIds, from, to);
    const boundary = await this.boundaryReadings(vehicleIds, from);

    // A boundary reading can repeat an in-window one when a trip straddles the
    // window edge — keep one copy so the pairing stays correct.
    const seen = new Set<string>();
    const all: OdoReading[] = [];
    for (const r of [...boundary, ...edge, ...inWindow]) {
      const id = `${r.tripKind}:${r.tripId}:${r.source}`;
      if (seen.has(id)) continue;
      seen.add(id);
      all.push(r);
    }

    const fromMs = from.getTime();
    const toMs = to.getTime();
    let gaps = computeOdoGaps(all).filter((g) => {
      const ms = Date.parse(g.toAt);
      return ms >= fromMs && ms <= toMs;
    });
    if (countingMs != null) gaps = gapsStartingFrom(gaps, countingMs);

    const gapVehicleIds = Array.from(new Set(gaps.map((g) => g.vehicleId)));
    const notes = gapVehicleIds.length
      ? await this.prisma.odometerGapNote.findMany({ where: { vehicleId: { in: gapVehicleIds } } })
      : [];
    const byKey = new Map(notes.map((n) => [gapKey(n.vehicleId, n.fromAt.toISOString(), n.toAt.toISOString()), n]));

    const q = (query.q ?? '').trim().toLowerCase();
    let items: GapListItem[] = gaps.map((g) => {
      const note = byKey.get(g.key);
      return {
        ...g,
        status: note ? 'EXPLAINED' : 'OPEN',
        reason: note?.reason ?? null,
        explainedBy: note?.noteByName ?? null,
        explainedAt: note ? note.updatedAt.toISOString() : null,
      };
    });

    if (query.status === 'OPEN' || query.status === 'EXPLAINED') items = items.filter((i) => i.status === query.status);
    if (q) items = items.filter((i) => i.vehicleNo.toLowerCase().includes(q) || (i.reason ?? '').toLowerCase().includes(q));

    const open = items.filter((i) => i.status === 'OPEN');
    return {
      items,
      range: { from: fromStr, to: toStr },
      countingFrom,
      countingStartsAfterWindow: false,
      summary: {
        open: open.length,
        explained: items.length - open.length,
        openKm: open.reduce((sum, i) => sum + Math.max(0, i.gapKm), 0),
        reversed: items.filter((i) => i.kind === 'REVERSED').length,
      },
    };
  }

  /** Attach (or replace) the reason for one gap. A note, never a reading. */
  /**
   * Car requests that may explain a gap: the trips of this car whose window
   * overlaps the gap. The desk picks one and its doc number goes into the note,
   * so the reason names a real trip.
   */
  async nearbyRequests(vehicleId: string, from?: string, to?: string) {
    if (!vehicleId || !isUuid(vehicleId)) throw new BadRequestException('Pick a vehicle');
    const fromAt = from ? new Date(from) : new Date(Date.now() - 7 * DAY_MS);
    const toAt = to ? new Date(to) : new Date();
    if (Number.isNaN(fromAt.getTime()) || Number.isNaN(toAt.getTime())) {
      throw new BadRequestException('The gap dates are not valid');
    }
    const rows = await this.prisma.carAssignment.findMany({
      // ONLY trips that overlap the gap. A late return stretches a booking
      // past its planned end, so the net takes every return time that can
      // reach the gap start: the planned end, the driver's ⏰ ETA, the
      // requester's own delay, and the real Back-at-Office time of a car
      // that did come back late.
      where: {
        vehicleId,
        carRequest: {
          startDate: { lt: toAt },
          OR: [
            { endDate: { gt: fromAt } },
            { assignment: { estimatedReturnAt: { gt: fromAt } } },
            { assignment: { requesterDelayUntil: { gt: fromAt } } },
            { assignment: { driverBackAtOfficeAt: { gt: fromAt } } },
          ],
        },
      },
      orderBy: { assignedAt: 'desc' },
      take: 20,
      select: {
        requestId: true,
        carRequest: {
          select: {
            destination: true,
            startDate: true,
            endDate: true,
            request: { select: { docNumber: true, status: true } },
          },
        },
      },
    });
    return rows
      .map((r) => ({
        requestId: r.requestId,
        docNumber: r.carRequest?.request?.docNumber ?? '',
        status: r.carRequest?.request?.status ?? '',
        destination: r.carRequest?.destination ?? '',
        startDate: r.carRequest?.startDate ?? null,
        endDate: r.carRequest?.endDate ?? null,
      }))
      .filter((r) => r.docNumber);
  }

  /**
   * The request id behind a doc number written in a note — the row badge links
   * to that trip's page. null when the document is gone (a deleted request).
   */
  async requestIdByDocNumber(docNumber: string) {
    const doc = (docNumber ?? '').trim();
    if (!/^CAR-\d{6}-\d{4}$/.test(doc)) throw new BadRequestException('That is not a car request number');
    const row = await this.prisma.requestDocument.findUnique({ where: { docNumber: doc }, select: { id: true } });
    return { requestId: row?.id ?? null };
  }

  async explain(input: GapNoteInput, actor: Actor) {
    const vehicleId = (input.vehicleId ?? '').trim();
    if (!vehicleId || !isUuid(vehicleId)) throw new BadRequestException('Pick a vehicle');
    if (!Number.isInteger(input.fromKm) || !Number.isInteger(input.toKm)) {
      throw new BadRequestException('The readings must be whole kilometres');
    }
    const reason = input.reason.trim();
    if (reason.length < 2) throw new BadRequestException('Give a short reason (at least 2 characters)');
    if (reason.length > 300) throw new BadRequestException('Keep the reason under 300 characters');
    const fromAt = new Date(input.fromAt);
    const toAt = new Date(input.toAt);
    if (Number.isNaN(fromAt.getTime()) || Number.isNaN(toAt.getTime())) {
      throw new BadRequestException('The gap dates are not valid');
    }
    if (toAt.getTime() < fromAt.getTime()) throw new BadRequestException('The gap dates are in the wrong order');

    const existing = await this.prisma.odometerGapNote.findUnique({
      where: { vehicleId_fromAt_toAt: { vehicleId, fromAt, toAt } },
    });
    const note = await this.prisma.odometerGapNote.upsert({
      where: { vehicleId_fromAt_toAt: { vehicleId, fromAt, toAt } },
      create: {
        vehicleId,
        fromAt,
        fromKm: input.fromKm,
        fromSource: 'READING',
        toAt,
        toKm: input.toKm,
        toSource: 'READING',
        reason,
        noteById: actor.userId,
        noteByName: actor.username,
      },
      update: { reason, noteById: actor.userId, noteByName: actor.username },
    });

    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: existing ? 'ODOMETER_GAP_EXPLAINED' : 'ODOMETER_GAP_REASON_ADDED',
      module: 'CARS',
      recordId: note.id,
      oldValue: existing ? { reason: existing.reason } : undefined,
      newValue: { vehicleId: input.vehicleId, fromKm: input.fromKm, toKm: input.toKm, gapKm: input.toKm - input.fromKm, reason },
    });

    return { id: note.id, ok: true };
  }
}
