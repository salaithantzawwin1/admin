/** B-F4 — car bookings overlap a ferry window by their trip times, not by
 *  assignment audit stamps (assignedAt/releasedAt). Effective end = latest of
 *  planned endDate, driver ETA and requester delay. */
export interface CarBookingWindowRow {
  estimatedReturnAt?: Date | string | null;
  requesterDelayUntil?: Date | string | null;
  request?: {
    status?: string | null;
    carRequest?: { startDate?: Date | string | null; endDate?: Date | string | null } | null;
  } | null;
}

export function carBookingWindow(row: CarBookingWindowRow): { start: Date; end: Date } | null {
  const status = row.request?.status ?? null;
  if (!status || ['CANCELLED', 'REJECTED', 'DRAFT', 'PENDING_APPROVAL'].includes(status)) return null;
  const planned = row.request?.carRequest;
  if (!planned?.startDate || !planned?.endDate) return null;
  const start = new Date(planned.startDate);
  let end = new Date(planned.endDate);
  for (const extra of [row.estimatedReturnAt, row.requesterDelayUntil]) {
    const t = extra ? new Date(extra) : null;
    if (t && !Number.isNaN(t.getTime()) && t > end) end = t;
  }
  return { start, end };
}

export function carBookingOverlaps(row: CarBookingWindowRow, from: Date, to: Date): boolean {
  const win = carBookingWindow(row);
  return !!win && win.start < to && win.end > from;
}

export async function hasCarBookingOverlap(
  prisma: any,
  field: 'vehicleId' | 'driverId',
  id: string,
  from: Date,
  to: Date,
): Promise<boolean> {
  const model = prisma?.carAssignment;
  if (typeof model?.findMany !== 'function') return false;
  const rows = await model
    .findMany({
      where: { [field]: id },
      select: {
        id: true,
        estimatedReturnAt: true,
        requesterDelayUntil: true,
        request: { select: { status: true, carRequest: { select: { startDate: true, endDate: true } } } },
      },
    })
    .catch(() => []);
  return Array.isArray(rows) && rows.some((r: CarBookingWindowRow) => carBookingOverlaps(r, from, to));
}
