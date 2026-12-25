import { syncLegForAssignment, withoutLegReadOverlay, type LegSyncOpts } from './leg-model';

/**
 * Option (b) — keep the `car_trips` row AND the canonical `car_trip_legs` row
 * in step with the reading the Telegram / OdometerBox capture writes on the
 * assignment.
 *
 * The trip table is the single journey record for BOTH close-out paths: the
 * driver's Ready/Back gate and the panel's manual start/complete. Idempotent,
 * never invents a reading, and never re-opens a COMPLETED trip when a later
 * correction only refreshes the departure number.
 *
 * Plan §17.6.4 A11 — the trip mirror and the leg sync are one call, so a future
 * caller cannot update one and forget the other. When the flag is off the leg
 * sync is a no-op; `car_trips` still behaves exactly as before. The source read
 * bypasses the leg read overlay so the sync always copies the assignment row
 * the write path just changed.
 */
export async function syncTripMirror(
  db: any,
  assignmentId: string,
  stage: 'READY' | 'BACK',
  legOpts: LegSyncOpts = {},
): Promise<void> {
  const run = async (tx: any): Promise<void> => {
    await withoutLegReadOverlay(async () => {
      const a = await tx.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { startOdoKm: true, endOdoKm: true, startOdoAt: true },
      });
      if (!a) return;

      if (stage === 'READY') {
        // no departure number yet — never create a trip with an invented reading
        if (a.startOdoKm == null) return;
        await tx.carTrip.upsert({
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
      const existing = await tx.carTrip.findUnique({
        where: { assignmentId },
        select: { startMileage: true },
      });
      // A return with no departure reading anywhere would close a COMPLETED row with
      // a null startMileage: a journey whose distance can never be computed and a
      // permanent data error in the usage report. Never invent one — skip the mirror.
      // A panel-started trip already carries its own startMileage, so it still closes.
      const startMileage = a.startOdoKm ?? existing?.startMileage ?? null;
      if (startMileage == null) return;
      await tx.carTrip.upsert({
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
    });

    // Always sync the canonical leg with the same source row, even when the
    // mirror skipped (e.g. BACK with no departure reading anywhere). With the
    // flag off this is a no-op.
    await syncLegForAssignment(tx, assignmentId, legOpts);
  };

  if (typeof db?.$transaction === 'function') {
    // The overlay bypass must wrap the transaction call itself: Prisma runs
    // transaction queries through the middleware with the async context that
    // existed when $transaction was called, not one created inside the callback.
    await withoutLegReadOverlay(() =>
      db.$transaction((tx: any) => run(tx), { timeout: 30000 }));
  } else {
    await withoutLegReadOverlay(() => run(db));
  }
}
