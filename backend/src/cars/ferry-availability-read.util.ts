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

export function carBookingOverlaps(
  row: CarBookingWindowRow,
  from: Date,
  to: Date,
): boolean {
  const status = row.request?.status ?? null;
  if (!status || ['CANCELLED', 'REJECTED', 'DRAFT', 'PENDING_APPROVAL'].includes(status)) return false;
  const planned = row.request?.carRequest;
  if (!planned?.startDate || !planned?.endDate) return false;
  const start = new Date(planned.startDate);
  let end = new Date(planned.endDate);
  for (const extra of [row.estimatedReturnAt, row.requesterDelayUntil]) {
    const t = extra ? new Date(extra) : null;
    if (t && !Number.isNaN(t.getTime()) && t > end) end = t;
  }
  return start < to && end > from;
}
