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
  const existing = await db.carTrip.findUnique({
    where: { assignmentId },
    select: { startMileage: true },
  });
  // A return with no departure reading anywhere would close a COMPLETED row with
  // a null startMileage: a journey whose distance can never be computed and a
  // permanent data error in the usage report. Never invent one — skip the mirror.
  // A panel-started trip already carries its own startMileage, so it still closes.
  const startMileage = a.startOdoKm ?? existing?.startMileage ?? null;
  if (startMileage == null) return;
  await db.carTrip.upsert({
    where: { assignmentId },
    create: {
      assignmentId,
      status: 'COMPLETED',
      startMileage,
      endMileage: a.endOdoKm,
      startedAt: a.startOdoAt ?? undefined,
      completedAt: new Date(),
    },
    update: {
      status: 'COMPLETED',
      endMileage: a.endOdoKm,
      completedAt: new Date(),
      startMileage,
    },
  });
}
