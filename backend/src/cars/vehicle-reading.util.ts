/**
 * B-C6 — one rule for "the newest odometer reading this vehicle already owns".
 * Reads every place a reading can live: car assignment returns, closed ferry
 * trips and panel car trips (car_trips.endMileage). Both the car capture path
 * and the ferry path use it so neither can undercut the other's reading.
 */
export interface VehicleReading {
  km: number;
  at: Date;
  source: 'assignment' | 'ferry' | 'car_trip';
}

export async function lastVehicleReading(
  prisma: any,
  vehicleId: string,
  opts: { excludeAssignmentId?: string; excludeTripId?: string; before?: Date } = {},
): Promise<VehicleReading | null> {
  const before = opts.before;
  const [assignment, ferry, carTrip] = await Promise.all([
    prisma.carAssignment.findFirst({
      where: {
        vehicleId,
        endOdoKm: { not: null },
        ...(opts.excludeAssignmentId ? { id: { not: opts.excludeAssignmentId } } : {}),
        ...(before
          ? { OR: [{ endOdoAt: { lt: before } }, { endOdoAt: null, releasedAt: { lt: before } }] }
          : {}),
      },
      orderBy: { endOdoAt: 'desc' },
      select: { endOdoKm: true, endOdoAt: true },
    }),
    prisma.ferryTrip.findFirst({
      where: {
        vehicleId,
        ...(opts.excludeTripId ? { id: { not: opts.excludeTripId } } : {}),
        status: 'CLOSED',
        endOdoKm: { not: null },
        ...(before ? { endedAt: { lt: before } } : {}),
      },
      orderBy: { endedAt: 'desc' },
      select: { endOdoKm: true, endedAt: true },
    }),
    prisma.carTrip
      ? prisma.carTrip.findFirst({
          where: {
            assignment: { vehicleId },
            endMileage: { not: null },
            ...(before
              ? { OR: [{ completedAt: { lt: before } }, { completedAt: null, startedAt: { lt: before } }] }
              : {}),
          },
          orderBy: { completedAt: 'desc' },
          select: { endMileage: true, completedAt: true, startedAt: true },
        })
      : Promise.resolve(null),
  ]);
  const rows: VehicleReading[] = [];
  if (assignment?.endOdoKm != null) {
    rows.push({ km: assignment.endOdoKm, at: assignment.endOdoAt ?? new Date(0), source: 'assignment' });
  }
  if (ferry?.endOdoKm != null) {
    rows.push({ km: ferry.endOdoKm, at: ferry.endedAt ?? new Date(0), source: 'ferry' });
  }
  if (carTrip?.endMileage != null) {
    rows.push({ km: carTrip.endMileage, at: carTrip.completedAt ?? carTrip.startedAt ?? new Date(0), source: 'car_trip' });
  }
  if (!rows.length) return null;
  return rows.sort((a, b) => b.at.getTime() - a.at.getTime())[0];
}
