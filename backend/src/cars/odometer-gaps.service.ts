import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../org/org.service';
import { OdoGap, OdoReading, computeOdoGaps, gapKey } from './odometer-gaps.logic';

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

/**
 * Fleet → Odometer gaps (docs planning note): the distance between two
 * consecutive readings of the same car that no trip accounts for.
 *
 * Read-only over the two writers (ferry trips, car assignments) plus one small
 * table of explanations. It never writes a reading and never touches
 * Vehicle.currentMileage — an explanation is a note, not usage.
 */
@Injectable()
export class OdometerGapsService {
  constructor(private prisma: PrismaService, private audit: AuditService) {}

  private async readings(vehicleId?: string): Promise<OdoReading[]> {
    const where = vehicleId ? { vehicleId } : {};
    const [ferry, cars] = await Promise.all([
      this.prisma.ferryTrip.findMany({
        where,
        select: {
          id: true,
          vehicleId: true,
          startedAt: true,
          startOdoKm: true,
          endedAt: true,
          endOdoKm: true,
          vehicle: { select: { vehicleNo: true } },
          driver: { select: { name: true } },
        },
      }),
      this.prisma.carAssignment.findMany({
        where,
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

    const out: OdoReading[] = [];
    for (const f of ferry) {
      const vehicleNo = f.vehicle?.vehicleNo ?? '';
      const label = `Ferry · ${f.driver?.name ?? 'driver'}`;
      if (f.startOdoKm != null) {
        out.push({ vehicleId: f.vehicleId, vehicleNo, at: f.startedAt, km: f.startOdoKm, source: 'FERRY_START', tripKind: 'FERRY', tripId: f.id, label });
      }
      if (f.endOdoKm != null && f.endedAt) {
        out.push({ vehicleId: f.vehicleId, vehicleNo, at: f.endedAt, km: f.endOdoKm, source: 'FERRY_END', tripKind: 'FERRY', tripId: f.id, label });
      }
    }
    for (const c of cars) {
      const vehicleNo = c.vehicle?.vehicleNo ?? '';
      const label = c.request?.docNumber ? `Car ${c.request.docNumber}` : 'Car request';
      if (c.startOdoKm != null && c.startOdoAt) {
        out.push({ vehicleId: c.vehicleId, vehicleNo, at: c.startOdoAt, km: c.startOdoKm, source: 'CAR_START', tripKind: 'CAR', tripId: c.id, label });
      }
      if (c.endOdoKm != null && c.endOdoAt) {
        out.push({ vehicleId: c.vehicleId, vehicleNo, at: c.endOdoAt, km: c.endOdoKm, source: 'CAR_END', tripKind: 'CAR', tripId: c.id, label });
      }
    }
    return out;
  }

  async list(query: GapListQuery) {
    const gaps = computeOdoGaps(await this.readings(query.vehicleId));
    const vehicleIds = Array.from(new Set(gaps.map((g) => g.vehicleId)));
    const notes = vehicleIds.length
      ? await this.prisma.odometerGapNote.findMany({ where: { vehicleId: { in: vehicleIds } } })
      : [];
    const byKey = new Map(notes.map((n) => [gapKey(n.vehicleId, n.fromAt.toISOString(), n.toAt.toISOString()), n]));

    const fromMs = query.from ? Date.parse(`${query.from}T00:00:00+06:30`) : null;
    const toMs = query.to ? Date.parse(`${query.to}T23:59:59.999+06:30`) : null;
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
    if (fromMs != null && !Number.isNaN(fromMs)) items = items.filter((i) => Date.parse(i.toAt) >= fromMs);
    if (toMs != null && !Number.isNaN(toMs)) items = items.filter((i) => Date.parse(i.toAt) <= toMs);

    const open = items.filter((i) => i.status === 'OPEN');
    return {
      items,
      summary: {
        open: open.length,
        explained: items.length - open.length,
        openKm: open.reduce((sum, i) => sum + Math.max(0, i.gapKm), 0),
        reversed: items.filter((i) => i.kind === 'REVERSED').length,
      },
    };
  }

  /** Attach (or replace) the reason for one gap. A note, never a reading. */
  async explain(input: GapNoteInput, actor: Actor) {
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
      where: { vehicleId_fromAt_toAt: { vehicleId: input.vehicleId, fromAt, toAt } },
    });
    const note = await this.prisma.odometerGapNote.upsert({
      where: { vehicleId_fromAt_toAt: { vehicleId: input.vehicleId, fromAt, toAt } },
      create: {
        vehicleId: input.vehicleId,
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
