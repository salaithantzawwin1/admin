/**
 * Driver-reported requester no-show history for one assignment.
 *
 * The event lives in the audit trail (`CAR_NO_SHOW_FLAGGED`), so the Car
 * Panel can show it after the requester arrives or the trip closes. `active`
 * is true only while the no-show is still unresolved on a live assignment;
 * the Web actions (Wait +15 / Requester arrived / End trip) use that flag.
 */
export interface RequesterNoShowInfo {
  flaggedAt: Date;
  waitExtendedAt: Date | null;
  active: boolean;
}

export async function getRequesterNoShowInfo(
  db: any,
  requestId: string,
  assignment: {
    id: string;
    requesterArrivedAt?: Date | string | null;
    releasedAt?: Date | string | null;
    driverBackAtOfficeAt?: Date | string | null;
  } | null | undefined,
  status?: string | null,
): Promise<RequesterNoShowInfo | null> {
  if (!assignment) return null;
  try {
    const audit = db?.auditLog;
    if (typeof audit?.findFirst !== 'function') return null;
    const [flag, resolved, wait] = await Promise.all([
      audit.findFirst({
        where: { recordId: requestId, action: 'CAR_NO_SHOW_FLAGGED' },
        orderBy: { createdAt: 'desc' },
        select: { newValue: true, createdAt: true },
      }),
      audit.findFirst({
        where: { recordId: requestId, action: { in: ['CAR_REQUESTER_ARRIVED', 'CAR_NO_SHOW_CANCELLED'] } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      audit.findFirst({
        where: { recordId: requestId, action: 'CAR_NO_SHOW_WAIT_EXTENDED' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    ]);
    if (!flag) return null;
    const flaggedAssignment = (flag.newValue as { assignmentId?: string } | null)?.assignmentId;
    if (flaggedAssignment !== assignment.id) return null;
    const flagAt = new Date(flag.createdAt);
    if (Number.isNaN(flagAt.getTime())) return null;
    const resolvedAt = resolved?.createdAt ? new Date(resolved.createdAt) : null;
    const waitAt = wait?.createdAt ? new Date(wait.createdAt) : null;
    const active =
      status === 'IN_PROGRESS' &&
      !assignment.requesterArrivedAt &&
      !assignment.releasedAt &&
      !assignment.driverBackAtOfficeAt &&
      !(resolvedAt && resolvedAt.getTime() >= flagAt.getTime());
    return {
      flaggedAt: flagAt,
      waitExtendedAt: waitAt && waitAt.getTime() >= flagAt.getTime() ? waitAt : null,
      active,
    };
  } catch {
    return null;
  }
}
