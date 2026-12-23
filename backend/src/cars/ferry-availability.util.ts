import { liveRideWhere } from './overdue.util';
import { ferryServiceableWhere } from './ferry-eligibility';

/** Cars the ferry picker may show: in service, no live assignment, no open ferry. */
export async function listFerryFreeCars(prisma: any) {
  const [rides, ferries] = await Promise.all([
    prisma.carAssignment.findMany({ where: liveRideWhere, select: { vehicleId: true } }),
    prisma.ferryTrip.findMany({ where: { status: 'OPEN' }, select: { vehicleId: true } }),
  ]);
  const taken = [...new Set([...rides.map((r: any) => r.vehicleId), ...ferries.map((f: any) => f.vehicleId)])];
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
  const [ride, open, booked] = await Promise.all([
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
  ]);
  if (ride || open) return;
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
