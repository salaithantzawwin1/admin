import { Prisma } from '@prisma/client';

/**
 * Option (b) — keep the `car_trips` row in step with the reading the Telegram /
 * OdometerBox capture writes on the assignment.
 *
 * The trip table is the single journey record for BOTH close-out paths: the
 * driver's Ready/Back gate and the panel's manual start/complete. Idempotent,
 * never invents a reading, and never re-opens a COMPLETED trip when a later
 * correction only refreshes the departure number.
 */
export async function syncTripMirror(
  db: Prisma.TransactionClient,
  assignmentId: string,
  stage: 'READY' | 'BACK',
): Promise<void> {
  const a = await db.carAssignment.findUnique({
    where: { id: assignmentId },
    select: { startOdoKm: true, endOdoKm: true, startOdoAt: true },
  });
  if (!a) return;

  if (stage === 'READY') {
    // no departure number yet — never create a trip with an invented reading
    if (a.startOdoKm == null) return;
    await db.carTrip.upsert({
      where: { assignmentId },
      create: {
        assignmentId,
        status: 'STARTED',
        startMileage: a.startOdoKm,
        startedAt: a.startOdoAt ?? new Date(),
      },
      // a correction must not downgrade a trip the BACK gate already closed
      update: { startMileage: a.startOdoKm },
    });
    return;
  }

  // BACK
  if (a.endOdoKm == null) return;
  await db.carTrip.upsert({
    where: { assignmentId },
    create: {
      assignmentId,
      status: 'COMPLETED',
      startMileage: a.startOdoKm ?? undefined,
      endMileage: a.endOdoKm,
      startedAt: a.startOdoAt ?? undefined,
      completedAt: new Date(),
    },
    update: {
      status: 'COMPLETED',
      endMileage: a.endOdoKm,
      completedAt: new Date(),
      ...(a.startOdoKm != null ? { startMileage: a.startOdoKm } : {}),
    },
  });
}
