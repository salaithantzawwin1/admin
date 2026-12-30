import { liveRideWhere, openReturnLegWhere, vehicleHasOpenReturnLeg } from './overdue.util';
import { ferryServiceableWhere } from './ferry-eligibility';

/**
 * True when this car has an OPEN ferry trip (the car is out on the ferry run).
 * The car flow must not assign the car or flip it back to AVAILABLE while a
 * ferry trip still holds it. Missing/mocked Prisma delegates fall back to false
 * so legacy unit harnesses keep working; a lookup error fails safe (true).
 */
export async function hasOpenFerryTrip(prisma: any, vehicleId: string | null | undefined): Promise<boolean> {
  if (!vehicleId) return false;
  const findFirst = prisma?.ferryTrip?.findFirst;
  if (typeof findFirst !== 'function') return false;
  try {
    const row = await findFirst.call(prisma.ferryTrip, {
      where: { vehicleId, status: 'OPEN' },
      select: { id: true },
    });
    return !!row;
  } catch {
    return true; // conservative: never free a car when the ferry lookup failed
  }
}

/**
 * True when this driver has an OPEN ferry trip (the driver is out on the ferry run).
 * The car flow must not assign the driver while a ferry trip still holds the driver.
 * Missing/mocked Prisma delegates fall back to false so legacy unit harnesses keep
 * working; a lookup error fails safe (true).
 */
export async function driverHasOpenFerryTrip(prisma: any, driverId: string | null | undefined): Promise<boolean> {
  if (!driverId) return false;
  const findFirst = prisma?.ferryTrip?.findFirst;
  if (typeof findFirst !== 'function') return false;
  try {
    const row = await findFirst.call(prisma.ferryTrip, {
      where: { driverId, status: 'OPEN' },
      select: { id: true },
    });
    return !!row;
  } catch {
    return true; // conservative: never assign a driver when the ferry lookup failed
  }
}

/** Driver ids currently out on an OPEN ferry trip — pickers must exclude them. */
export async function openFerryDriverIds(prisma: any): Promise<string[]> {
  const findMany = prisma?.ferryTrip?.findMany;
  if (typeof findMany !== 'function') return [];
  try {
    const rows = await findMany.call(prisma.ferryTrip, {
      where: { status: 'OPEN' },
      select: { driverId: true },
    });
    return Array.isArray(rows)
      ? rows
          .map((r: any) => r?.driverId)
          .filter((id: any): id is string => typeof id === 'string' && id.length > 0)
      : [];
  } catch {
    return [];
  }
}

/** Cars the ferry picker may show: in service, no live assignment, no open ferry. */
export async function listFerryFreeCars(prisma: any) {
  const [rides, ferries, returningLegs] = await Promise.all([
    prisma.carAssignment.findMany({ where: liveRideWhere, select: { vehicleId: true } }),
    prisma.ferryTrip.findMany({ where: { status: 'OPEN' }, select: { vehicleId: true } }),
    prisma.carTripLeg?.findMany
      ? prisma.carTripLeg.findMany({ where: openReturnLegWhere, select: { vehicleId: true } })
      : Promise.resolve([]),
  ]);
  const taken = [...new Set([
    ...rides.map((r: any) => r.vehicleId),
    ...ferries.map((f: any) => f.vehicleId),
    ...returningLegs.map((l: any) => l.vehicleId),
  ])];
  return prisma.vehicle.findMany({
    where: { ...ferryServiceableWhere, ...(taken.length ? { id: { notIn: taken } } : {}) },
    orderBy: { vehicleNo: 'asc' },
    select: { id: true, vehicleNo: true, brandModel: true, currentMileage: true },
  });
}

/**
 * Free the car only when nothing else holds it: a live assignment, another OPEN
 * ferry, or a car request still booked for it.
 */
export async function releaseFerryVehicle(prisma: any, vehicleId: string) {
  const [ride, open, booked, returning] = await Promise.all([
    prisma.carAssignment.findFirst({ where: { vehicleId, ...liveRideWhere }, select: { id: true } }),
    prisma.ferryTrip.findFirst({ where: { vehicleId, status: 'OPEN' }, select: { id: true } }),
    prisma.carRequest.findFirst({
      where: {
        vehicleId,
        request: { status: { in: ['APPROVED', 'IN_PROGRESS'] as never } },
        endDate: { gte: new Date() },
      },
      select: { requestId: true },
    }),
    vehicleHasOpenReturnLeg(prisma, vehicleId),
  ]);
  if (ride || open || returning) return;
  if (booked) {
    await prisma.vehicle
      .updateMany({ where: { id: vehicleId, status: 'AVAILABLE' }, data: { status: 'IN_USE' } })
      .catch(() => undefined);
    return;
  }
  await prisma.vehicle
    .updateMany({ where: { id: vehicleId, status: 'IN_USE' }, data: { status: 'AVAILABLE' } })
    .catch(() => undefined);
}
