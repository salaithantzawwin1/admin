/**
 * B-C6 — one rule for "the newest odometer reading this vehicle already owns".
 * Reads every place a reading can live: car assignment returns, closed ferry
 * trips and panel car trips (car_trips.endMileage). Both the car capture path
 * and the ferry path use it so neither can undercut the other's reading.
 */
export interface VehicleReading {
  km: number;
  at: Date | null;
  /** where this reading lives — lets a desk recovery open the earlier trip */
  source?: 'assignment' | 'ferry' | 'car_trip';
  refId?: string | null;
}

export async function lastVehicleReading(
  prisma: any,
  vehicleId: string,
  opts: { excludeAssignmentId?: string; excludeTripId?: string; before?: Date } = {},
): Promise<VehicleReading | null> {
  const before = opts.before;
  const query = (model: any, args: any): Promise<any> =>
    typeof model?.findFirst === 'function'
      ? Promise.resolve(model.findFirst(args)).catch(() => null)
      : Promise.resolve(null);
  const [assignment, ferry, carTrip] = await Promise.all([
    query(prisma.carAssignment, {
      where: {
        vehicleId,
        endOdoKm: { not: null },
        ...(opts.excludeAssignmentId ? { id: { not: opts.excludeAssignmentId } } : {}),
        ...(before
          ? { OR: [{ endOdoAt: { lt: before } }, { endOdoAt: null, releasedAt: { lt: before } }] }
          : {}),
      },
      orderBy: { endOdoAt: 'desc' },
      select: { id: true, endOdoKm: true, endOdoAt: true },
    }),
    query(prisma.ferryTrip, {
      where: {
        vehicleId,
        ...(opts.excludeTripId ? { id: { not: opts.excludeTripId } } : {}),
        status: 'CLOSED',
        endOdoKm: { not: null },
        ...(before ? { endedAt: { lt: before } } : {}),
      },
      orderBy: { endedAt: 'desc' },
      select: { id: true, endOdoKm: true, endedAt: true },
    }),
    query(prisma.carTrip, {
      where: {
        assignment: { vehicleId },
        endMileage: { not: null },
        ...(before
          ? { OR: [{ completedAt: { lt: before } }, { completedAt: null, startedAt: { lt: before } }] }
          : {}),
      },
      orderBy: { completedAt: 'desc' },
      select: { id: true, endMileage: true, completedAt: true, startedAt: true },
    }),
  ]);
  const rows: VehicleReading[] = [];
  if (assignment?.endOdoKm != null) rows.push({ km: assignment.endOdoKm, at: assignment.endOdoAt ?? null, source: 'assignment', refId: assignment.id ?? null });
  if (ferry?.endOdoKm != null) rows.push({ km: ferry.endOdoKm, at: ferry.endedAt ?? null, source: 'ferry', refId: ferry.id ?? null });
  if (carTrip?.endMileage != null) {
    rows.push({ km: carTrip.endMileage, at: carTrip.completedAt ?? carTrip.startedAt ?? null, source: 'car_trip', refId: carTrip.id ?? null });
  }
  if (!rows.length) return null;
  return rows.sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))[0];
}
