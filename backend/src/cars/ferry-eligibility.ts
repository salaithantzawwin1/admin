/**
 * ONE definition of "this car may take a ferry trip right now" (audit P1-2).
 *
 * The picker, `startForDriver()` and `correct()` each used to spell the rule
 * differently, and the picker required `status = 'AVAILABLE'`: `assign()` sets a
 * car to IN_USE the moment a trip is booked, even one that starts tomorrow, so a
 * car standing in the yard with a 15:00 booking was invisible to `/ferry` all
 * morning. A car is eligible when it is in service and nothing LIVE holds it —
 * no live assignment (overdue.util's `liveRideWhere`) and no OPEN ferry trip.
 * Those two arms are queries over other tables, so they stay beside this filter.
 */
export const FERRY_OFF_ROAD = ['UNDER_MAINTENANCE', 'OUT_OF_SERVICE'] as const;

/** Row-level half of the rule: the car is in service. */
export const ferryServiceableWhere = {
  status: { notIn: [...FERRY_OFF_ROAD] },
};

/** Why the car's own status rules a ferry trip out, or null when it does not. */
export function ferryOffRoadReason(status: string): string | null {
  if (status === 'UNDER_MAINTENANCE') return 'is under maintenance';
  if (status === 'OUT_OF_SERVICE') return 'is out of service';
  return null;
}
