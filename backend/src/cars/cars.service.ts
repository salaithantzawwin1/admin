import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, InternalServerErrorException, NotFoundException, Optional } from '@nestjs/common';
import { Prisma, TripStatus, VehicleStatus, WorkflowStatus } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.module';
import { PermissionsService } from '../auth/permissions.service';
import { NumberingService } from '../numbering/numbering.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';
import { WorkflowService } from '../workflow/workflow.service';
import { TelegramService } from '../telegram/telegram.service';
import { TimetableService } from '../settings/timetable.service';
import { EventsService } from '../events/events.service';
import { yangonShort } from '../util/yangon-time';
import { Actor } from '../org/org.service';
import { FleetComplianceService } from '../fleet/compliance.service';
import { DepartmentHeadsService } from '../org/department-heads.service';
import { isDriverCardDue, isAssignmentStarted, driverHasOpenReturnLeg, effectiveReturnEnd, isHeldRide, isOutOnRoad, liveRideWhere, openReturnLegs, openReturnLegVehicleIds, outOnRoadWhere, requestHasOpenReturnLeg, requestReturningLegState, resolveReturnOverdue, staleReturnAfterMinutesFrom, vehicleHasOpenReturnLeg } from './overdue.util';
import { ACTIVE_LEG_STATUSES, RETURNING_LEG_STATUS, deriveLegOdoStatus, LEG_COPY_FIELDS } from './leg-model';
import { findDriverClash } from './driver-clash.util';
import { driverLiveAssignment } from './driver-live.util';
import { getRequesterNoShowInfo } from './requester-noshow.util';
import { driverHasOpenFerryTrip, hasOpenFerryTrip } from './ferry-availability.util';
import { lastVehicleReading } from './vehicle-reading.util';
import { pruneOrphanSharedGroups, renormalizeVehicleStatuses } from './janitor.util';
import { OdometerCaptureService, SAME_PHOTO_REASON } from './odometer-capture.service';
import { isCarRejectedPhotoEvidence } from './odometer-files';
import { syncTripMirror } from './trip-mirror';
import { legModelEnabled, mapLegStatus, syncLegForAssignment } from './leg-model';
import { fillTemplate } from '../settings/odo-reject-templates';
import { resolveDriverTemplates } from '../settings/driver-templates';

/**
 * One CSV cell: = + - @ at the start, or after leading spaces/tabs/control
 * characters, gets a single quote so spreadsheet apps do not run it as a
 * formula. Cells with a comma, quote or line break are wrapped in quotes.
 * Both usage CSV exports share this helper.
 */
export function csvEsc(v: unknown) {
  let s = v == null ? '' : String(v);
  if (typeof v === 'string' && /^[\s\u0000-\u001f]*[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** §21 Q19 — the live trip selected by `shareWithRequestId` (same car + driver). */
type LiveSharePartner = {
  requestId: string;
  vehicleId: string | null;
  driverId: string | null;
  sharedTripId: string | null;
  startDate: Date;
  endDate: Date;
  destination: string | null;
  request: { docNumber?: string | null; status?: string | null; requesterId?: string | null };
  assignment: {
    id: string;
    releasedAt: Date | null;
    driverBackAtOfficeAt: Date | null;
    endOdoAt: Date | null;
    driverNotedAt: Date | null;
    driverArrivedAt: Date | null;
    departedAt: Date | null;
    startOdoKm: number | null;
    startOdoPhoto: string | null;
    startOdoAt: Date | null;
    pendingOdoStage: string | null;
    estimatedReturnAt: Date | null;
    requesterDelayUntil: Date | null;
  } | null;
};

type UndoChangeMode = 'REASSIGN' | 'DRIVER_TAKEOVER' | 'DRIVER_HANDOVER' | 'VEHICLE_DRIVER_CHANGE';
type UndoChangeState = {
  allowed: boolean;
  reason?: string;
  status?: number;
  request?: any;
  assignment?: any;
  oldLeg?: any;
  newLeg?: any;
  latestLog?: any;
  mode?: UndoChangeMode;
  restoredStatus?: string;
  oldVehicle?: any;
  newVehicle?: any;
  oldDriver?: any;
  newDriver?: any;
};

interface RequesterUsageRow {
  requesterId: string;
  name: string;
  username: string;
  department: string | null;
  requested: number;
  approved: number;
  completed: number;
  trips: number;
  km: number;
  vehicles: number;
}

@Injectable()
export class CarsService {
  private static readonly MAX_TRIP_KM = 200;
  constructor(
    private prisma: PrismaService,
    private permissions: PermissionsService,
    private numbering: NumberingService,
    private notifications: NotificationsService,
    private audit: AuditService,
    private telegram: TelegramService,
    private timetable: TimetableService,
    private events: EventsService,
    /** VMS §6.5 document-compliance block — optional so legacy test
     *  constructions keep working; the app provides it via FleetComplianceModule. */
    @Optional() private compliance?: FleetComplianceService,
    /** 🛣️ the shared capture engine (car trips + ferry legs) — optional for tests */
    @Optional() private odoCapture?: OdometerCaptureService,
    /** department tree head resolution (parent department / branch head) — optional for tests */
    @Optional() private heads?: DepartmentHeadsService,
  ) {}

  /** Tests build this service by hand; the engine is stateless, so it is made lazily. */
  private get odo(): OdometerCaptureService {
    return (this.odoCapture ??= new OdometerCaptureService());
  }

  /** B-R4: optional hook set by CarsModule — a pending request edit repaints the approver cards. */
  onCarRequestEdited?: (requestId: string) => Promise<void>;

  /** Requester usage rows are reused across page flips and CSV for this long. */
  private static readonly REQUESTER_USAGE_TTL_MS = 45_000;
  private requesterUsageCache: { at: number; version: string; rows: RequesterUsageRow[] } | null = null;

  /**
   * Live push for open panels — every transition that already notifies someone
   * must ALSO signal the watchers, or a second open tab only catches up on the
   * 15s poll. The frame carries ids only; clients refetch through the API.
   *
   * Both signals, always: the Car panel refetches on assignment.updated, the
   * document header and the Administration lists on request.updated. Sending one
   * and forgetting the other is how the status badge kept showing a released trip
   * as live, so callers no longer choose.
   */
  private push(requestId: string) {
    try {
      this.events.publish('assignment.updated', { requestId });
      this.events.publish('request.updated', { requestId });
    } catch {
      /* SSE push is best-effort */
    }
  }

  /** VMS §6.5 — mandatory-document + driver-licence rules for one assignment.
   *  Throws the block reason so assign/reassign/dispatch all fail the same way;
   *  the message is surfaced verbatim by the Car panel. */
  private async assertDispatchCompliant(vehicle: { id: string; vehicleNo: string; vehicleType: string; driverId?: string | null }, driverId: string | null | undefined, when: 'assign' | 'dispatch') {
    if (!this.compliance) return; // compliance module not wired (tests) — no block
    const violations = await this.compliance.violationsFor(vehicle, { driverId: driverId ?? null });
    if (violations.length > 0) {
      throw new ConflictException(
        `Document compliance blocks ${when === 'dispatch' ? 'dispatch of ' : ''}${vehicle.vehicleNo}: ${violations.map((v) => v.detail).join('; ')}`,
      );
    }
  }

  /**
   * Create a car request: creates the base RequestDocument (workflow drives approval)
   * plus the CarRequest extension row with schedule details.
   * End date is optional — defaults to 17:00 of the start date (same-day default).
   */
  async createCarRequest(data: {
    description?: string;
    vehicleTypeRequired?: string;
    passengers?: number;
    destination: string;
    purpose?: string;
    startDate: string;
    endDate?: string;
    timeSlot?: string;
    pickupLocation?: string;
    specialRequest?: string;
    driverRequired?: boolean;
  }, actor: Actor) {
    const startDate = new Date(data.startDate);
    // End optional: half-day slots take the Company Time Table window
    // (AM→morningEnd, PM→eveningEnd); other slots default to same-day 17:00
    // (most requests are single-day trips)
    const endDate = data.endDate ? new Date(data.endDate) : new Date(startDate);
    if (!data.endDate) {
      const clock = (await this.slotEndClock(data.timeSlot)) ?? '17:00';
      const [h, m] = clock.split(':').map(Number);
      endDate.setHours(h, m, 0, 0);
    }
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
      throw new BadRequestException('Invalid dates');
    }
    if (endDate <= startDate) throw new BadRequestException('endDate must be after startDate');
    // no backdated trips: a window that already ended is a typo (or a clock
    // the user read wrong), not a booking — Administration shifts nothing and
    // the car's calendar takes the hit. Same rule on the web form and the
    // Telegram /car submit; this is the net both of them land in.
    if (endDate.getTime() <= Date.now()) {
      throw new BadRequestException('This trip window has already ended — pick a start time from now on');
    }
    // B-R9: the Telegram form and the web picker already refuse a past start
    // time; the API net applies the same rule (5 min grace for a form that was
    // open while the minute ticked over).
    if (startDate.getTime() < Date.now() - 5 * 60_000) {
      throw new BadRequestException('This start time is in the past — pick a start time from now on');
    }

    // base workflow request
    const request = await this.prisma.requestDocument.create({
      data: {
        docNumber: await this.numbering.next('CAR'),
        docType: 'CAR_REQUEST',
        title: `Car to ${data.destination}`,
        description: data.description,
        requesterId: actor.userId,
        departmentId: (await this.prisma.employee.findFirst({ where: { userId: actor.userId } }))?.departmentId,
      },
    });

    const carRequest = await this.prisma.carRequest.create({
      data: {
        requestId: request.id,
        vehicleTypeRequired: data.vehicleTypeRequired as never,
        // the web form and Telegram already send ≥ 1, but a direct API call could
        // carry 0/negative/garbage — the seat count is what Administration plans by
        passengers: Math.min(60, Math.max(1, Math.floor(Number(data.passengers) || 1))),
        destination: data.destination,
        purpose: data.purpose,
        specialRequest: data.specialRequest,
        startDate,
        endDate,
        timeSlot: (data.timeSlot || 'FULL_DAY') as never,
        pickupLocation: data.pickupLocation,
        // self-drive choice: absent = the driver is needed (every old request)
        driverRequired: data.driverRequired ?? true,
      },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_REQUEST_CREATED', module: 'CARS', recordId: request.id,
      newValue: { docNumber: request.docNumber, destination: data.destination, startDate, endDate },
    });

    return { ...request, carRequest };
  }

  /** Cars attached to a base request (for the request detail page). */
  async findByRequest(requestId: string, actor?: Actor) {
    const car = await this.prisma.carRequest.findUnique({
      where: { requestId },
      include: {
        vehicle: true, driver: true, managerAckBy: { select: { fullName: true } },
        // Purpose + Details on the details card: the base document carries the
        // title and the free-text description the requester wrote at creation.
        request: { select: { title: true, description: true, status: true } },
        // a released booking still has to name the car and driver that were sent
        assignment: {
          include: {
            trip: true,
            vehicle: { select: { vehicleNo: true, brandModel: true } },
            driver: { select: { name: true } },
          },
        },
      },
    });
    if (!car || !actor) return car;

    // SYSTEM_ADMIN is the canonical superuser marker; other access is permission-based
    const isSystemAdmin = await this.prisma.userRole.findFirst({
      where: { userId: actor.userId, role: { name: 'SYSTEM_ADMIN' } },
      select: { userId: true },
    }).then((r) => !!r);
    const granted = await this.permissions.forUser(actor.userId);
    const canAssign = granted.includes('cars.assign');
    const isOwner = (await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { requesterId: true } }))?.requesterId === actor.userId;
    // RBAC-native: approver-level access = approvals.act permission (was hard-coded role ADMINISTRATION)
    const isApprover = await this.permissions.userHas(actor.userId, 'approvals.act');

    // Who may give the optional FYI ack on this request: the org-tree manager of
    // the requester, or any holder of cars.manager-ack (a manager with no
    // Employee/department link has no tree scope, so the grant is their way in).
    const ackManagers = await this.managerAckUserIds(requestId).catch(() => [] as string[]);
    const ackByPermission = granted.includes('cars.manager-ack');
    const isAckManager = ackManagers.includes(actor.userId) || ackByPermission;
    if (!isOwner && !isSystemAdmin && !canAssign && !isApprover && !isAckManager) {
      throw new ForbiddenException('No access');
    }
    // shared trip: the other riders of the same car+driver (panel badge + Telegram card)
    // COMPLETED members are included — a shared trip that has finished is still a
    // shared trip, and the badge used to vanish the moment the group completed.
    if (car.sharedTripId) {
      const riders = await this.prisma.requestDocument.findMany({
        where: {
          docType: 'CAR_REQUEST',
          status: { in: ['APPROVED', 'IN_PROGRESS', 'COMPLETED'] },
          carRequest: { sharedTripId: car.sharedTripId },
        },
        select: { id: true, docNumber: true, requester: { select: { fullName: true } } },
        orderBy: { docNumber: 'asc' },
      });
      (car as typeof car & { sharedRiders?: { requestId: string; docNumber: string; requester: string }[] }).sharedRiders = riders
        .filter((r) => r.id !== requestId)
        .map((r) => ({ requestId: r.id, docNumber: r.docNumber, requester: r.requester.fullName }));
      // A shared member whose own vehicle link is gone (janitor re-queued the
      // earlier window before this fix, or an explicit release) still rode the
      // group's car — surface it instead of "no vehicle was assigned".
      if (!car.vehicle || !car.assignment?.driverNotedAt) {
        const partner = await this.prisma.carRequest.findFirst({
          where: { sharedTripId: car.sharedTripId, requestId: { not: requestId }, vehicleId: { not: null } },
          orderBy: { startDate: 'asc' },
          select: {
            vehicle: { select: { vehicleNo: true, brandModel: true } },
            driver: { select: { name: true } },
            request: { select: { docNumber: true } },
            // one driver, one ride: the group's ack taps ARE this member's taps
            assignment: { select: { driverNotedAt: true, driverArrivedAt: true, departedAt: true, driverBackAtOfficeAt: true } },
          },
        });
        (car as typeof car & {
          sharedRide?: {
            docNumber: string;
            vehicleNo: string | null;
            brandModel: string | null;
            driverName: string | null;
            notedAt?: Date | null;
            arrivedAt?: Date | null;
            departedAt?: Date | null;
            backAtOfficeAt?: Date | null;
          } | null;
        }).sharedRide = partner
          ? {
              docNumber: partner.request.docNumber,
              vehicleNo: partner.vehicle?.vehicleNo ?? null,
              brandModel: partner.vehicle?.brandModel ?? null,
              driverName: partner.driver?.name ?? null,
              notedAt: partner.assignment?.driverNotedAt ?? null,
              arrivedAt: partner.assignment?.driverArrivedAt ?? null,
              departedAt: partner.assignment?.departedAt ?? null,
              backAtOfficeAt: partner.assignment?.driverBackAtOfficeAt ?? null,
            }
          : null;
      }
    }

    // "Who moved this trip, and when?" — Administration's manual stamps and the
    // kilo entries they typed are audit rows already. Attach them to the payload
    // so the panel names the person next to the stage instead of forcing the desk
    // to leave for the audit screen. A driver's own Telegram tap carries no
    // username, so only rows WITH a username describe an Administration edit.
    let manualLog: Array<{ id?: string; action: string; username: string | null; createdAt: Date; newValue: unknown; oldValue: unknown }> = [];
    try {
      manualLog = await this.prisma.auditLog.findMany({
        where: {
          recordId: requestId,
          action: {
            in: [
              'DRIVER_NOTED', 'DRIVER_ARRIVED_OVERRIDE', 'DRIVER_RETURNED_OVERRIDE', 'CAR_ODOMETER_RECORDED', 'CAR_ODOMETER_REJECTED', 'CAR_BACK_AT_OFFICE_UNDONE', 'CAR_REASSIGN_UNDONE',
              // the desk's other edits belong on the trip too: a delay it recorded and
              // a destination/purpose/passenger fix it made after the trip closed
              'CAR_ETA_SET', 'CAR_REQUEST_ADMIN_EDITED', 'CAR_TRIP_CHANGE_ACKNOWLEDGED', 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED',
            ],
          },
        },
        orderBy: { createdAt: 'asc' },
        select: { id: true, action: true, username: true, createdAt: true, newValue: true, oldValue: true },
      });
    } catch {
      // the panel must still open when the audit read fails — the log is extra
    }
    // Walk EVERY reading (the driver's own taps included) so a correction added
    // after this fix still shows what it replaced: 2,351,107 -> 235,107.
    type TripLogRow = {
      action: string;
      by: string;
      at: Date;
      km: number | null;
      previousKm: number | null;
      stage: 'READY' | 'BACK' | null;
      /** a later reading replaced this one — the strip dims it and marks it corrected */
      superseded?: boolean;
      /** CAR_ODOMETER_REJECTED: why the driver's reading was refused (the ⚠️ he saw) */
      reason?: string;
      /** CAR_ODOMETER_REJECTED: that audit row's id — the panel opens its kept photo */
      auditId?: string | null;
      /** CAR_ODOMETER_REJECTED: the kept photo name written on that audit row */
      photoName?: string;
      /** CAR_ODOMETER_REJECTED: the rejected reading still recorded later (driver re-sent after a fix) */
      resolved?: boolean;
      /** CAR_ETA_SET: the promised return and the plan it was measured against */
      eta?: Date | null;
      plannedEnd?: Date | null;
      /** CAR_REQUEST_ADMIN_EDITED: which fields changed, from what to what */
      changes?: { field: string; from: string; to: string }[];
    };
    const asDate = (x: unknown): Date | null => {
      if (typeof x !== 'string' && !(x instanceof Date)) return null;
      const d = new Date(x as string);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const lastKm: { READY?: number; BACK?: number } = {};
    // Walk EVERY row first: a driver's own Telegram reading (no username) is not
    // an Administration edit, but it IS the number a later desk correction replaced
    // — filtering before this walk lost the 2,351,107 → 235,107 story.
    const walked: TripLogRow[] = manualLog
      .map((r) => {
        const v = (r.newValue ?? {}) as {
          km?: unknown; stage?: unknown; previousKm?: unknown; reason?: unknown;
          estimatedReturnAt?: unknown; changes?: unknown; photoName?: unknown;
        };
        const old = (r.oldValue ?? {}) as { plannedEnd?: unknown };
        const km = typeof v.km === 'number' ? v.km : null;
        const stage = v.stage === 'READY' || v.stage === 'BACK' ? v.stage : null;
        let previousKm = typeof v.previousKm === 'number' ? v.previousKm : null;
        if (km != null && stage) {
          const before = lastKm[stage];
          if (previousKm == null && before != null && before !== km) previousKm = before;
          lastKm[stage] = km;
        }
        const changes = Array.isArray(v.changes)
          ? (v.changes as { field?: unknown; from?: unknown; to?: unknown }[])
              .filter((c) => typeof c.field === 'string')
              .map((c) => ({
                field: String(c.field),
                from: String(c.from ?? '—'),
                to: String(c.to ?? '—'),
              }))
          : undefined;
        return {
          action: r.action,
          by: r.username as string,
          at: r.createdAt,
          km,
          previousKm: previousKm != null && previousKm !== km ? previousKm : null,
          stage,
          auditId: r.id ?? null,
          photoName:
            typeof v.photoName === 'string' && CarsService.ODO_NAME.test(v.photoName)
              ? v.photoName
              : undefined,
          eta: asDate(v.estimatedReturnAt),
          plannedEnd: asDate(old.plannedEnd),
          changes,
          reason: typeof v.reason === 'string' && v.reason ? v.reason : undefined,
          resolved: false,
        };
      });
    // only rows written by a person in the web app describe an Administration edit
    // — except a rejected driver reading: the desk must see what the driver was
    // told (CAR-202612-0029), so CAR_ODOMETER_REJECTED rows pass through too.
    const rows = walked.filter(
      (r) => (r.by && r.by !== 'driver-telegram') || r.action === 'CAR_ODOMETER_REJECTED' || r.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED' || r.action === 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED',
    );
    // 'requester-telegram' rows stay visible below: the requester is a system
    // user reporting their own delay/ETA, so the desk must see the row —
    // renamed after the filter, like the rejected driver rows.
    // 'driver-telegram' is the bot's actor name, not a person — on a rejected
    // reading the trip's driver is who sent the refused number, so name them
    // (and say it came via Telegram) instead of leaving the desk to guess who
    // "driver-telegram" is. Renamed AFTER the filter above, so the driver's own
    // recorded readings stay out of the Administration-changes list.
    const tripDriverName =
      car.driver?.name?.trim() ||
      car.assignment?.driver?.name?.trim() ||
      (car as { sharedRide?: { driverName?: string | null } }).sharedRide?.driverName?.trim() ||
      null;
    rows.forEach((row) => {
      if ((row.action === 'CAR_ODOMETER_REJECTED' || row.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED' || row.action === 'CAR_SHARED_LIVE_TRIP_ACKNOWLEDGED') && row.by === 'driver-telegram') {
        row.by = tripDriverName ? `${tripDriverName} (Telegram)` : 'the driver (Telegram)';
      }
      if (row.by === 'requester-telegram') {
        row.by = 'the requester (Telegram)';
      }
    });
    // a rejection is resolved once the same stage records successfully afterwards.
    // Check against the walked history, not the filtered rows: the driver's own
    // Telegram recording carries no username and is filtered out above, yet it
    // is exactly the re-send that resolves the rejection.
    rows.forEach((row) => {
      if (row.action !== 'CAR_ODOMETER_REJECTED' || !row.stage) return;
      const idx = walked.indexOf(row);
      if (idx >= 0 && walked.some((later, j) => j > idx && later.action === 'CAR_ODOMETER_RECORDED' && later.stage === row.stage)) {
        row.resolved = true;
      }
    });
    // A corrected reading leaves BOTH rows on the trail — the wrong one is history,
    // but next to the fix it read as if it were still true. Mark the replaced row so
    // the panel can say "corrected" and dim it.
    rows.forEach((row, i) => {
      if (row.km == null || !row.stage) return;
      if (rows.some((later, j) => j > i && later.km != null && later.stage === row.stage)) row.superseded = true;
    });
    // §23 Phase B — trip_change_logs rows (vehicle+driver swap, old leg return)
    // are shown on the same Administration changes strip as audit events.
    let changeRows: TripLogRow[] = [];
    try {
      if (typeof (this.prisma as any).tripChangeLog?.findMany === 'function') {
        const logs = await this.prisma.tripChangeLog.findMany({
          where: { requestId, changeType: { in: ['VEHICLE_DRIVER_CHANGE', 'OLD_LEG_RETURNED'] } },
          orderBy: { createdAt: 'asc' },
          select: { changeType: true, actorName: true, reason: true, after: true, createdAt: true },
        });
        changeRows = (logs ?? []).map((r: any) => {
          const after = (r.after ?? {}) as { endOdoKm?: unknown };
          return {
            action: r.changeType,
            by: r.actorName ?? 'Administration',
            at: r.createdAt,
            km: typeof after.endOdoKm === 'number' ? after.endOdoKm : null,
            previousKm: null,
            stage: null,
            reason: typeof r.reason === 'string' && r.reason ? r.reason : undefined,
          };
        });
      }
    } catch {
      // the panel must still open when the change-log read fails
    }
    (car as typeof car & { tripLog?: TripLogRow[] }).tripLog = [...rows, ...changeRows]
      .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    // the panel paints the ack button from this — one answer from the server, so
    // the button can never appear for someone the POST would refuse
    (car as typeof car & { canManagerAck?: boolean }).canManagerAck =
      !car.managerAckAt && (isSystemAdmin || ackByPermission || ackManagers.includes(actor.userId));

    // Server verdict for the Undo Back at Office button (AD-3): a driver Back
    // or an Administration override, still-open request, no return odometer, live row.
    let lastReturnAudit: { action: string } | null = null;
    try {
      if (typeof (this.prisma.auditLog as { findFirst?: unknown })?.findFirst === 'function') {
        lastReturnAudit = await this.prisma.auditLog.findFirst({
          where: { recordId: requestId, action: { in: ['DRIVER_RETURNED', 'DRIVER_RETURNED_OVERRIDE'] } },
          orderBy: { createdAt: 'desc' },
          select: { action: true },
        });
      }
    } catch {
      /* panel still opens when the audit read fails */
    }
    const undoable =
      car.request?.status === 'IN_PROGRESS' &&
      !!car.assignment &&
      !car.assignment.releasedAt &&
      !!car.assignment.driverBackAtOfficeAt &&
      car.assignment.endOdoKm == null &&
      car.assignment.endOdoAt == null &&
      (lastReturnAudit?.action === 'DRIVER_RETURNED' || lastReturnAudit?.action === 'DRIVER_RETURNED_OVERRIDE');
    (car as typeof car & { canUndoBackAtOffice?: boolean }).canUndoBackAtOffice = undoable;

    // Server verdict for the admin-only undo of the latest driver/vehicle change.
    try {
      const canUndoChange = car.request?.status === 'IN_PROGRESS' && !!car.assignment && !car.assignment.releasedAt
        ? await this.undoChangeVerdict(requestId)
        : { allowed: false };
      (car as typeof car & { canUndoChange?: typeof canUndoChange }).canUndoChange = canUndoChange;
    } catch {
      (car as typeof car & { canUndoChange?: { allowed: boolean } }).canUndoChange = { allowed: false };
    }

    // Driver-reported no-show history + open state for the Car Panel actions.
    const noShow = await getRequesterNoShowInfo(this.prisma, requestId, car.assignment, car.request?.status);
    (car as typeof car & { requesterNoShow?: { flaggedAt: string; waitExtendedAt: string | null; active: boolean } | null }).requesterNoShow =
      noShow
        ? {
            flaggedAt: noShow.flaggedAt.toISOString(),
            waitExtendedAt: noShow.waitExtendedAt?.toISOString() ?? null,
            active: noShow.active,
          }
        : null;

    // §23 Phase B — leg history for the returning old leg block (old vehicle/driver,
    // Noted/Ready/Depart history, Back at Office state, end odometer/photo).
    let legs: any[] = [];
    try {
      if (typeof (this.prisma as any).carTripLeg?.findMany === 'function') {
        legs = await this.prisma.carTripLeg.findMany({
          where: { requestId },
          orderBy: { seq: 'asc' },
          select: {
            id: true, status: true, driverNotedAt: true, driverArrivedAt: true, departedAt: true,
            driverBackAtOfficeAt: true, startOdoKm: true, endOdoKm: true, endOdoPhoto: true,
            vehicle: { select: { vehicleNo: true, brandModel: true } },
            driver: { select: { name: true } },
          },
        });
      }
    } catch {
      // the panel must still open when the leg read fails
    }
    (car as typeof car & { legs?: any[] }).legs = legs;

    // W7 — server-computed overdue-return verdict for CarPanel. Uses the same
    // shared effective end (planned end, ETA, requester delay, shared-group
    // latest end), STARTED trips included, and the configurable stale threshold.
    const staleAfter = await staleReturnAfterMinutesFrom(this.timetable);
    const overdue = car.assignment
      ? await resolveReturnOverdue(this.prisma, car.assignment, {
          plannedEnd: car.endDate,
          sharedTripId: car.sharedTripId,
          now: new Date(),
          staleAfterMinutes: staleAfter,
        })
      : { overdueReturn: false, effectiveReturnAt: null };
    (car as typeof car & { overdueReturn?: boolean; effectiveReturnAt?: string | null }).overdueReturn = overdue.overdueReturn;
    (car as typeof car & { overdueReturn?: boolean; effectiveReturnAt?: string | null }).effectiveReturnAt = overdue.effectiveReturnAt
      ? overdue.effectiveReturnAt.toISOString()
      : null;

    return car;
  }

  /**
   * Car Panel no-show action: "End trip" while the driver is still waiting
   * before Depart. The car has not left yet (Ready only captured the start
   * odometer), so the trip is cancelled, the vehicle/driver are freed and the
   * car_trips mirror + leg are closed as CANCELLED.
   */
  async endRequesterNoShow(requestId: string, actor: Actor, comment?: string) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: { include: { trip: true } } } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST') throw new NotFoundException('Car request not found');
    const assignment = request.carRequest?.assignment;
    if (!assignment) throw new BadRequestException('This request has no car assignment');
    if (request.status !== 'IN_PROGRESS' || assignment.releasedAt || assignment.driverBackAtOfficeAt) {
      throw new BadRequestException('The trip is already closed');
    }
    if (assignment.departedAt) {
      throw new BadRequestException('The car has already departed — close the trip with the return km instead');
    }
    const noShow = await getRequesterNoShowInfo(this.prisma, requestId, assignment, request.status);
    if (!noShow?.active) throw new BadRequestException('No requester no-show is open on this trip');
    const docNumber = request.docNumber;
    const cancelComment = comment?.trim() || 'Requester no-show — Administration ended the trip';
    await this.adminCancelApproved(requestId, cancelComment, actor, 'administration', { allowBeforeDeparture: true });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_NO_SHOW_CANCELLED', module: 'CARS', recordId: requestId,
      newValue: { assignmentId: assignment.id, docNumber, source: 'web-admin', comment: cancelComment },
    });
    await this.telegram.cleanupRequesterDelayNotices(assignment.id).catch(() => undefined);
    this.push(requestId);
    return { success: true, action: 'END', docNumber };
  }

  /**
   * Administration edit of the trip's own words — destination, purpose and
   * passenger count — allowed AFTER approval and after the trip is COMPLETED.
   *
   * The requester path (updateCarRequest) stops at PENDING_APPROVAL on purpose:
   * the booking belongs to the desk once it is approved. But the desk had no
   * endpoint to fix a wrong destination the requester phoned in, so a COMPLETED
   * trip kept a name that never happened. Every save writes who + when + what
   * into the audit trail, which the trip's Administration changes strip shows.
   */
  async adminEditCarRequest(
    requestId: string,
    data: { destination?: string; purpose?: string; passengers?: number; driverRequired?: boolean; tripInstruction?: string },
    actor: Actor,
  ) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: true } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST' || !request.carRequest) {
      throw new NotFoundException('Car request not found');
    }
    if (['REJECTED', 'CANCELLED', 'RETURNED'].includes(request.status)) {
      throw new BadRequestException(`Cannot edit a ${request.status.toLowerCase()} request`);
    }
    const car = request.carRequest;
    if (
      data.destination === undefined && data.purpose === undefined && data.passengers === undefined
      && data.driverRequired === undefined && data.tripInstruction === undefined
    ) {
      throw new BadRequestException('Nothing to change — send destination, purpose, passengers, driverRequired or tripInstruction');
    }
    const destination = data.destination !== undefined ? data.destination.trim() : car.destination;
    if (destination.length < 2) throw new BadRequestException('Destination is required');
    if (destination.length > 200) throw new BadRequestException('Destination is too long (200 characters max)');
    const purpose = data.purpose !== undefined ? (data.purpose.trim() || null) : car.purpose;
    if (purpose && purpose.length > 500) throw new BadRequestException('Purpose is too long (500 characters max)');
    const passengers = data.passengers !== undefined
      ? Math.min(60, Math.max(1, Math.floor(Number(data.passengers) || 1)))
      : car.passengers;
    // Trip Instructions live on the assignment row (they belong to the driver,
    // not the request); the Car Panel edits them together with the trip words.
    const currentAssignment = car.assignment ?? null;
    const previousInstruction = currentAssignment?.tripInstruction ?? null;
    let tripInstruction: string | null | undefined;
    if (data.tripInstruction !== undefined) {
      tripInstruction = data.tripInstruction.trim() || null;
      if (tripInstruction && tripInstruction.length > 1000) {
        throw new BadRequestException('Trip instructions are too long (1000 characters max)');
      }
      if (tripInstruction && !currentAssignment) {
        throw new BadRequestException('Assign a vehicle and driver first — trip instructions belong to the assignment');
      }
    }
    const instructionChanged = tripInstruction !== undefined && !!currentAssignment
      && tripInstruction !== previousInstruction;

    const updTpl = await resolveDriverTemplates(this.notifications);
    const empty = updTpl.fallbackDash;
    const changes: { field: string; from: string; to: string }[] = [];
    const driverChanges: { field: string; from: string; to: string }[] = [];
    const pushDriverChange = (field: string, from: string, to: string) => {
      const change = { field, from, to };
      changes.push(change);
      driverChanges.push(change);
    };
    if (destination !== car.destination) {
      pushDriverChange(updTpl.carsUpdatedFieldDestination, car.destination, destination);
    }
    if ((purpose ?? '') !== (car.purpose ?? '')) {
      pushDriverChange(updTpl.carsUpdatedFieldPurpose, car.purpose ?? empty, purpose ?? empty);
    }
    if (passengers !== car.passengers) {
      pushDriverChange(updTpl.carsUpdatedFieldPassengers, String(car.passengers), String(passengers));
    }
    // self-drive: the desk may correct a request that never carried the choice
    const driverRequired = data.driverRequired ?? car.driverRequired;
    if (driverRequired !== car.driverRequired) {
      const yesNo = (v: boolean) => v ? updTpl.carsUpdatedYes : updTpl.carsUpdatedNoSelfDrive;
      changes.push({ field: updTpl.carsUpdatedFieldDriver, from: yesNo(car.driverRequired), to: yesNo(driverRequired) });
    }
    if (instructionChanged) {
      pushDriverChange(updTpl.carsUpdatedFieldInstructions, previousInstruction ?? empty, tripInstruction ?? empty);
    }
    if (changes.length === 0) return { success: true, changed: 0 };

    await this.prisma.$transaction(async (tx) => {
      await tx.carRequest.update({ where: { requestId }, data: { destination, purpose, passengers, driverRequired } });
      // the document title IS "Car to <destination>" — leaving it behind shows the
      // old place in lists and on the page header
      if (destination !== car.destination) {
        await tx.requestDocument.update({ where: { id: requestId }, data: { title: `Car to ${destination}` } });
      }
      if (instructionChanged && currentAssignment) {
        await tx.carAssignment.update({ where: { id: currentAssignment.id }, data: { tripInstruction: tripInstruction ?? null } });
        await syncLegForAssignment(tx, currentAssignment.id, {
          actorId: actor.userId, actorName: actor.username, changeType: 'INSTRUCTION_EDIT',
        });
      }
    });

    // Seat-capacity warning after a passenger edit: uses the current shared
    // group and the assigned vehicle; warning only, never blocks the edit.
    const warnings: string[] = [];
    const editedVehicleId = currentAssignment?.vehicleId ?? car.vehicleId ?? null;
    if (passengers !== car.passengers && editedVehicleId && typeof (this.prisma as any).vehicle?.findUnique === 'function') {
      const editedVehicle = await this.prisma.vehicle.findUnique({
        where: { id: editedVehicleId },
        select: { vehicleNo: true, capacity: true },
      });
      if (editedVehicle) {
        const seatLoad = await this.sharedSeatLoad(this.prisma, {
          requestId,
          passengers,
          sharedTripId: car.sharedTripId ?? null,
          vehicle: editedVehicle,
        });
        if (seatLoad.warning) warnings.push(seatLoad.warning);
      }
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_REQUEST_ADMIN_EDITED', module: 'CARS', recordId: requestId,
      oldValue: { destination: car.destination, purpose: car.purpose, passengers: car.passengers, driverRequired: car.driverRequired, tripInstruction: previousInstruction },
      newValue: { destination, purpose, passengers, driverRequired, ...(tripInstruction !== undefined ? { tripInstruction } : {}), changes, ...(warnings.length ? { warnings } : {}) },
    });
    // the driver's Telegram card carries the trip words and instructions — repaint
    // it in place while the ride is live so every admin edit reaches the driver
    // without a re-send
    // an early future assignment has no driver card yet — wait for the T-20 sweep
    const deferAssignmentCard = !!currentAssignment && !currentAssignment.telegramMessageId
      && !isDriverCardDue(car.startDate) && !isAssignmentStarted(currentAssignment);
    if (currentAssignment && request.status === 'IN_PROGRESS'
      && !currentAssignment.releasedAt && !currentAssignment.driverBackAtOfficeAt
      && !deferAssignmentCard) {
      await this.telegram.sendAssignment(currentAssignment.id, true).catch(() => undefined);
      // a separate driver message with Acknowledge gives a visible record that
      // the driver was told; the flat card repaint alone left the change silent
      if (driverChanges.length > 0) {
        await this.telegram.sendTripChangeNotice(currentAssignment.id, driverChanges).catch(() => undefined);
      }
    }
    // a finished trip needs no bell and no Telegram card: the requester reads the
    // change in the trip's Administration changes list, which keeps who, when and
    // what. A live trip still needs the warning — the car may be on its way to
    // the old place.
    if (request.status !== 'COMPLETED') {
      await this.notifications.notify({
        userId: request.requesterId, type: 'CAR_TRIP_CHANGED' as never,
        title:  fillTemplate(updTpl.carAdminEditedTitle, { p1: request.docNumber }) ,
        body: changes.map((c) => fillTemplate(updTpl.carsUpdatedItem, { field: c.field, from: c.from, to: c.to })).join(' · '),
        link: `/requests/${requestId}`, requestId,
      }).catch(() => undefined);
    }
    this.push(requestId);
    return { success: true, changed: changes.length, changes, ...(warnings.length ? { warnings } : {}) };
  }

  /**
   * Update car details while the requester still owns the outcome.
   *
   * The gate used to be `status !== 'DRAFT'` — but the create flow submits the
   * request immediately (CarRequestForm and Telegram /car both POST then
   * submit), so a request a user can actually open is never DRAFT. Every edit
   * was refused with "Only DRAFT requests can be edited", which is why the
   * passenger count (and the rest of the form) could not be changed at all.
   *
   * DRAFT + PENDING_APPROVAL are editable; once APPROVED/IN_PROGRESS the booking
   * belongs to Administration (assignment, shift, driver notice), so edits stop.
   */
  async updateCarRequest(requestId: string, data: {
    destination?: string; purpose?: string; startDate?: string; endDate?: string;
    passengers?: number; vehicleTypeRequired?: string; timeSlot?: string; pickupLocation?: string;
    specialRequest?: string; driverRequired?: boolean;
  }, actor: Actor) {
    const car = await this.prisma.carRequest.findUnique({ where: { requestId }, include: { request: true } });
    if (!car) throw new NotFoundException('Car request not found');
    if (car.request.requesterId !== actor.userId) throw new ForbiddenException('Not your request');
    if (!['DRAFT', 'PENDING_APPROVAL'].includes(car.request.status)) {
      throw new BadRequestException(
        'Only requests still awaiting approval can be edited — ask Administration to adjust an approved trip',
      );
    }
    // same window rule the create path enforces: a one-sided edit must not
    // produce an end at/before the start (the old code wrote both blindly)
    const startDate = data.startDate ? new Date(data.startDate) : car.startDate;
    const endDate = data.endDate ? new Date(data.endDate) : car.endDate;
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate <= startDate) {
      throw new BadRequestException('endDate must be after startDate');
    }
    // the create rule also holds for edits that carry dates (a passenger-only
    // edit of a pending request never reaches here, so a request that expired
    // while waiting for approval can still be corrected other ways)
    if ((data.startDate || data.endDate) && endDate.getTime() <= Date.now()) {
      throw new BadRequestException('This trip window has already ended — pick a start time from now on');
    }
    // B-R9: same past-start net as createCarRequest / the Telegram form.
    if ((data.startDate || data.endDate) && startDate.getTime() < Date.now() - 5 * 60_000) {
      throw new BadRequestException('This start time is in the past — pick a start time from now on');
    }

    const updated = await this.prisma.carRequest.update({
      where: { requestId },
      data: {
        destination: data.destination,
        purpose: data.purpose,
        passengers: data.passengers === undefined
          ? undefined
          : Math.min(60, Math.max(1, Math.floor(Number(data.passengers) || 1))),
        vehicleTypeRequired: data.vehicleTypeRequired as never,
        timeSlot: data.timeSlot as never,
        pickupLocation: data.pickupLocation,
        specialRequest: data.specialRequest,
        driverRequired: data.driverRequired,
        startDate: data.startDate ? new Date(data.startDate) : undefined,
        endDate: data.endDate ? new Date(data.endDate) : undefined,
      },
    });
    // mid-review edits must be traceable — the approver sees the new values but
    // never who changed what or when
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_REQUEST_UPDATED', module: 'CARS', recordId: requestId,
      oldValue: { destination: car.destination, purpose: car.purpose, passengers: car.passengers, pickupLocation: car.pickupLocation },
      newValue: { destination: updated.destination, purpose: updated.purpose, passengers: updated.passengers, pickupLocation: updated.pickupLocation },
    });
    // B-R4: approver cards are stale after a requester edit while pending.
    if (car.request.status === 'PENDING_APPROVAL') {
      await this.onCarRequestEdited?.(requestId).catch(() => undefined);
    }
    return updated;
  }

  /**
   * Effective end of a booking window = the latest of the planned end, the
   * driver-reported ETA (⏰ Delay) and the requester's own short delay (⏰ 15/30
   * on the "car is ready" message — the driver waits at the pickup point, so the
   * car is still taken that long). The fleet card and every conflict check use
   * this, so a re-assign cannot land inside the wait.
   */
  private effectiveEnd(plannedEnd: Date, eta?: Date | null, requesterDelayUntil?: Date | null): Date {
    return effectiveReturnEnd(plannedEnd, eta, requesterDelayUntil) ?? plannedEnd;
  }

  /**
   * Refuse a car whose ride left the office and never came back (the Step 1
   * hold). `client` is either `this.prisma` (the fast pre-check) or the
   * transaction, so the pre-check and the insert ask the very same question.
   */
  private async assertVehicleNotHeld(
    client: { carAssignment: { findMany: (args: unknown) => PromiseLike<unknown[]> } },
    vehicleId: string,
    vehicleNo: string,
    exempt?: { requestId: string; sharedTripId?: string | null } | null,
  ) {
    // Q19 live share: exempt ONLY the explicitly chosen live trip's own hold
    // (and its existing shared-ride group — after one rider joins, every member
    // of that one ride is the same car out on the road). Any other held ride on
    // this car still blocks (BR-10).
    const where: Record<string, unknown> = { vehicleId, ...outOnRoadWhere };
    if (exempt?.requestId) where.requestId = { not: exempt.requestId };
    if (exempt?.sharedTripId) where.NOT = { request: { carRequest: { sharedTripId: exempt.sharedTripId } } };
    const [held] = await client.carAssignment.findMany({
      where,
      select: { id: true },
      take: 1,
    });
    if (held) throw new ConflictException(`Vehicle ${vehicleNo} is still out on an overdue trip — close that trip first`);
    if (await vehicleHasOpenReturnLeg(client as any, vehicleId, exempt?.requestId ? { excludeRequestId: exempt.requestId } : {})) {
      throw new ConflictException(`Vehicle ${vehicleNo} is still returning from an old trip — record its Back at Office first`);
    }
  }

  /**
   * §21 Q19 — resolve the explicitly chosen live trip that a new request joins.
   * Sharing is a JOIN: the partner must be live (IN_PROGRESS, not returned),
   * use the same vehicle and the same driver, and its window (open-ended while
   * the car is out on the road) must overlap the joining request.
   */
  private async resolveLiveSharePartner(
    client: any,
    requestId: string,
    target: { partnerRequestId: string; vehicleId: string; driverId?: string; windowStart: Date; windowEnd: Date },
  ): Promise<LiveSharePartner> {
    if (target.partnerRequestId === requestId) {
      throw new BadRequestException('A request cannot be shared with itself');
    }
    const partner = await client?.carRequest?.findUnique?.({
      where: { requestId: target.partnerRequestId },
      select: {
        requestId: true,
        vehicleId: true,
        driverId: true,
        sharedTripId: true,
        destination: true,
        startDate: true,
        endDate: true,
        request: { select: { docNumber: true, status: true, requesterId: true } },
        assignment: {
          select: {
            id: true, releasedAt: true, driverBackAtOfficeAt: true, endOdoAt: true,
            driverNotedAt: true, driverArrivedAt: true, departedAt: true,
            startOdoKm: true, startOdoPhoto: true, startOdoAt: true, pendingOdoStage: true,
            estimatedReturnAt: true, requesterDelayUntil: true,
          },
        },
      },
    });
    if (!partner || !partner.request) throw new NotFoundException('Shared trip target not found');
    const doc = partner.request.docNumber ?? '—';
    if (partner.request.status !== 'IN_PROGRESS') {
      throw new ConflictException(`Trip ${doc} is not a live trip (current: ${partner.request.status}) — only an IN_PROGRESS trip can be joined as a shared ride`);
    }
    const pa = partner.assignment;
    if (!pa || pa.releasedAt != null || pa.driverBackAtOfficeAt != null || pa.endOdoAt != null) {
      throw new ConflictException(`Trip ${doc} is no longer live (back at office or closed) — it cannot be joined as a shared ride`);
    }
    if (partner.vehicleId !== target.vehicleId) {
      throw new BadRequestException(`A shared ride must use the same vehicle as ${doc}`);
    }
    if (partner.driverId !== target.driverId) {
      throw new BadRequestException(`A shared ride must use the same driver as ${doc}`);
    }
    if (target.windowEnd.getTime() <= Date.now()) {
      throw new BadRequestException('This trip window has already ended — it cannot be shared with a live trip');
    }
    // A car out on the road (Ready/Depart) occupies its car+driver until Back
    // at Office (BR-5 open-ended); a Noted-only trip keeps its planned/stretched end.
    const out = isOutOnRoad(pa as any) || pa.departedAt != null;
    const partnerEnd = out ? null : this.effectiveEnd(partner.endDate, pa.estimatedReturnAt, pa.requesterDelayUntil);
    if (partnerEnd && target.windowStart.getTime() >= partnerEnd.getTime()) {
      throw new BadRequestException(`This trip starts after ${doc} ends — the windows do not overlap, so it cannot be a shared ride`);
    }
    if (target.windowEnd.getTime() <= new Date(partner.startDate).getTime()) {
      throw new BadRequestException(`This trip ends before ${doc} starts — the windows do not overlap, so it cannot be a shared ride`);
    }
    return partner as LiveSharePartner;
  }

  /**
   * §21 Q19 — serialize live joins on the chosen trip's assignment row.
   * Without this, two things race: a driver tapping Back at Office between the
   * in-tx read and the commit (join lands on a returned trip), and two joins
   * stamping different group ids on the same solo trip. The row lock is held
   * until the join commits; minimal test doubles without $queryRaw skip it.
   */
  private async lockLiveSharePartner(client: any, partnerRequestId: string) {
    if (typeof client?.$queryRaw !== 'function') return;
    await client.$queryRaw`
      SELECT a.id
      FROM car_assignments a
      JOIN request_documents r ON r.id = a."requestId"
      WHERE a."requestId" = ${partnerRequestId}::uuid
      FOR UPDATE OF a, r
    `;
  }

  /** §21 Q19 — the ONE ride's stamps/start reading copied onto a late joiner. */
  private sharedInheritedFields(a: LiveSharePartner['assignment']) {
    return {
      driverNotedAt: a?.driverNotedAt ?? null,
      driverArrivedAt: a?.driverArrivedAt ?? null,
      departedAt: a?.departedAt ?? null,
      startOdoKm: a?.startOdoKm ?? null,
      startOdoPhoto: a?.startOdoPhoto ?? null,
      startOdoAt: a?.startOdoAt ?? null,
    };
  }

  /**
   * A "shared trip" is a GROUP of requests riding one car+driver. When a member
   * leaves the group (released, cancelled, or moved onto another car) the rest
   * keep the group id — correct. But a group that is left with ONE member is no
   * longer shared: the stale stamp kept that row looking like a convoy member
   * (panel badge, "same group" exemptions inside overlaps()/driverClash), long
   * after its partner was gone. The last member is stamped back to a plain
   * single booking here, inside the same transaction that removed the partner.
   */
  private async pruneSharedGroup(
    tx: {
      carRequest: {
        findMany: (args: unknown) => PromiseLike<Array<{ requestId: string }>>;
        update: (args: unknown) => PromiseLike<unknown>;
      };
    },
    sharedTripId: string | null | undefined,
  ) {
    if (!sharedTripId) return;
    const members = await tx.carRequest.findMany({
      where: { sharedTripId },
      select: { requestId: true },
    });
    if (members.length !== 1) return; // still a real group (or already empty)
    await tx.carRequest.update({ where: { requestId: members[0].requestId }, data: { sharedTripId: null } });
  }

  /** Administration-configured hand-back buffer (Settings → Fleet), default 30 min.
   *  Falls back silently when the settings module is absent (unit-test mocks). */
  private async bufferMinutes(): Promise<number> {
    try {
      const b = await this.timetable.fleetBufferMinutes();
      if (Number.isFinite(b) && b >= 0 && b <= 240) return b;
    } catch {
      /* mock-prisma tests construct the service without TimetableService */
    }
    return 30;
  }

  /** Half-day End clock from Settings → Company Time Table:
   *  HALF_DAY_AM → morningEnd, HALF_DAY_PM → eveningEnd; other slots → undefined.
   *  Falls back to the car convention (12:00 / 17:00) when the settings module
   *  is absent (unit-test mocks). Shared by createCarRequest's End default and
   *  the Telegram /car flow — one source of truth for "when does AM end?". */
  async slotEndClock(timeSlot?: string): Promise<string | undefined> {
    if (timeSlot !== 'HALF_DAY_AM' && timeSlot !== 'HALF_DAY_PM') return undefined;
    const fallback = timeSlot === 'HALF_DAY_AM' ? '12:00' : '17:00';
    try {
      const tt = await this.timetable.get();
      const clock = timeSlot === 'HALF_DAY_AM' ? tt.morningEnd : tt.eveningEnd;
      return typeof clock === 'string' && /^\d{2}:\d{2}$/.test(clock) ? clock : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * Fleet overview for requesters (information only — assignment decisions
   * stay with Administration): each vehicle's current status plus its booked
   * windows over the next 7 days from live (PENDING/APPROVED/IN_PROGRESS)
   * car requests. No personal data — doc number + time window only.
   */
  async requesterFleetOverview() {
    const now = new Date();
    const in7days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    // Same "Back at Office" exemption as overlaps(): once the driver tapped
    // "🏁 Back at Office" the car is physically back (vehicle shows AVAILABLE) —
    // keeping its window in the Booked list contradicted the status badge and
    // made requesters think the car was still taken.
    const exempt = await this.prisma.carAssignment.findMany({
      where: { releasedAt: null, driverBackAtOfficeAt: { not: null } },
      select: { requestId: true },
    });

    const [vehicles, plannedBookings, blocks] = await Promise.all([
      this.prisma.vehicle.findMany({
        orderBy: { vehicleNo: 'asc' },
        select: { id: true, vehicleNo: true, brandModel: true, status: true },
      }),
      this.prisma.carRequest.findMany({
        where: {
          // base document status is the single source of truth (CarRequest.status
          // is only a mirror kept in sync by the workflow status-mirror hook)
          request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
          startDate: { lt: in7days },
          endDate: { gt: now },
          ...(exempt.length ? { requestId: { notIn: exempt.map((b) => b.requestId) } } : {}),
        },
        select: {
          requestId: true,
          vehicleId: true,
          startDate: true,
          endDate: true,
          request: { select: { docNumber: true } },
          // driver name rides along so the fleet card can say WHO has the car
          assignment: {
            select: {
              estimatedReturnAt: true,
              requesterDelayUntil: true,
              driver: { select: { name: true } },
            },
          },
        },
        orderBy: { startDate: 'asc' },
      }),
      // Administration-blocked windows (service / inspection / repair) — shown
      // on the 7-day card like a booking and treated as a hard status below.
      this.prisma.vehicleUnavailability.findMany({
        where: { status: 'ACTIVE', startsAt: { lt: in7days }, endsAt: { gt: now } },
        select: { vehicleId: true, startsAt: true, endsAt: true, reason: true },
      }),
    ]);

    // The badge is the PHYSICAL status, not the booking state: a car committed
    // to a FUTURE trip is not "in use" yet — it is merely BOOKED (the windows
    // below say so). assign()/reassign() flip the DB status to IN_USE at
    // assignment time, so derive the true badge from live windows instead:
    //   • a booking whose window covers now           → IN_USE (on the road)
    //   • only future bookings                        → BOOKED (committed, not rolling)
    //   • UNDER_MAINTENANCE / OUT_OF_SERVICE          → kept verbatim (physical)
    //   • otherwise                                   → AVAILABLE
    // The stale-DB-IN_USE trust that used to sit here ('|| v.status === IN_USE'
    // → BOOKED) was removed: a released assignment whose status flip back got
    // lost anywhere between Oct 2-5 left 2P2942 flagged BOOKED with "No
    // bookings in the next 7 days" — a contradiction the requester can see.
    // The badge is now derived purely from live windows + running-late trips,
    // exactly like Fleet listVehicles() does.
    // A trip the driver STARTED that runs past its window keeps covering "now"
    // through the base-status filter only until endDate — a running-late ride
    // would flash AVAILABLE and let someone else book the car. Treat the trip
    // as still covering now until its odometer close-out (Back at Office /
    // completeTrip) — the same exemption the conflict checks apply.
    const liveRides = await this.prisma.carAssignment.findMany({
      where: liveRideWhere,
      select: {
        vehicleId: true, releasedAt: true, driverBackAtOfficeAt: true, endOdoAt: true,
        startOdoKm: true, startOdoAt: true, driverArrivedAt: true, pendingOdoStage: true,
        estimatedReturnAt: true, requesterDelayUntil: true,
        trip: { select: { status: true } },
        request: { select: { carRequest: { select: { endDate: true, sharedTripId: true } } } },
      },
    });
    // running-late map carries the EFFECTIVE end (planned end vs driver ETA —
    // whichever is later) so a delayed ride keeps covering "now" that long
    const runningLate = new Map(
      liveRides
        .filter((t) => t.request.carRequest)
        .map(
          (t) =>
            [t.vehicleId, this.effectiveEnd(new Date(t.request.carRequest!.endDate), t.estimatedReturnAt, t.requesterDelayUntil)] as const,
        ),
    );
    // A held ride (departure recorded, no return) has every window in the past,
    // so lateEnd is too and the badge would fall through to AVAILABLE. The hold
    // covers "now" directly instead of travelling through the ETA map.
    const heldNow = new Set(liveRides.filter(isHeldRide).map((t) => t.vehicleId));
    // an old car driving back after a swap is still out on the road
    const returningNow = new Set(await openReturnLegVehicleIds(this.prisma));
    // W7 — same server stale-return flag as Fleet/CarPanel: STARTED trips are
    // included, using the shared effective end (requester delay + shared group)
    // and the configurable threshold. Returning legs stay overdue immediately.
    const staleAfter = await staleReturnAfterMinutesFrom(this.timetable);
    const overdueNow = new Set<string>(returningNow);
    for (const t of liveRides) {
      if (!t.vehicleId) continue;
      const verdict = await resolveReturnOverdue(this.prisma, t, { now, staleAfterMinutes: staleAfter });
      if (verdict.overdueReturn) overdueNow.add(t.vehicleId);
    }
    // A trip past its planned end stays on the card while it is still out:
    // STARTED, an ETA / requester wait still ahead, or a held ride. The planned
    // query above filters endDate > now, so without this the row (and its
    // driver name + ETA + likely-free hint) vanished the moment the planned
    // end passed even though the badge still read IN_USE (CAR-202612-0032:
    // planned end 07:30, STARTED, ETA 10:58, driver name gone from the card).
    const liveBookings = await this.prisma.carAssignment.findMany({
      where: {
        releasedAt: null,
        driverBackAtOfficeAt: null,
        request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
        OR: [
          { trip: { status: 'STARTED' } },
          { estimatedReturnAt: { gt: now } },
          { requesterDelayUntil: { gt: now } },
          outOnRoadWhere,
        ],
      },
      select: {
        requestId: true,
        vehicleId: true,
        estimatedReturnAt: true,
        requesterDelayUntil: true,
        driver: { select: { name: true } },
        request: { select: { docNumber: true, carRequest: { select: { startDate: true, endDate: true } } } },
      },
    });
    const exemptIds = new Set(exempt.map((b) => b.requestId));
    const seenBookingIds = new Set(plannedBookings.map((b) => b.requestId));
    const bookings = [...plannedBookings];
    for (const t of liveBookings) {
      if (!t.requestId || seenBookingIds.has(t.requestId) || exemptIds.has(t.requestId)) continue;
      const cr = t.request?.carRequest;
      if (!cr?.startDate || !cr?.endDate) continue;
      seenBookingIds.add(t.requestId);
      bookings.push({
        requestId: t.requestId,
        vehicleId: t.vehicleId,
        startDate: cr.startDate,
        endDate: cr.endDate,
        request: { docNumber: t.request.docNumber },
        assignment: {
          estimatedReturnAt: t.estimatedReturnAt,
          requesterDelayUntil: t.requesterDelayUntil,
          driver: t.driver,
        },
      });
    }
    const liveBookingIds = new Set<string>();
    for (const t of liveBookings) {
      if (t.requestId && !exemptIds.has(t.requestId)) liveBookingIds.add(t.requestId);
    }
    const buf = await this.bufferMinutes();
    return vehicles.map((v) => {
      const mine = bookings.filter((b) => b.vehicleId === v.id);
      const parked = v.status === 'UNDER_MAINTENANCE' || v.status === 'OUT_OF_SERVICE';
      const lateEnd = runningLate.get(v.id);
      const liveMine = mine.filter((b) => liveBookingIds.has(b.requestId));
      const coversNow = mine.some((b) => b.startDate <= now && b.endDate >= now) || (lateEnd !== undefined && lateEnd >= now) || heldNow.has(v.id) || returningNow.has(v.id) || liveMine.length > 0;
      // (coversNow note: the planned-window test above uses the PLANNED end, so a
      // STARTED/ETA-ahead trip past its planned end is kept IN_USE via liveMine
      // and the running-late map, not by rewriting its planned end.)
      // Administration-blocked window (service/inspection) covering now → the car
      // is physically not drivable regardless of any booking around it.
      const blockedNow = blocks.some((u) => u.vehicleId === v.id && u.startsAt <= now && u.endsAt > now);
      // BOOKED is a presentational value (not in the Prisma enum) — type it explicitly
      const status: VehicleStatus | 'BOOKED' = blockedNow
        ? 'UNDER_MAINTENANCE'
        : parked
          ? v.status
          : coversNow
            ? 'IN_USE'
            : mine.length > 0 || lateEnd !== undefined
              ? 'BOOKED'
              : 'AVAILABLE';
      return {
        ...v,
        status,
        // W7 — server-computed overdue return (held, STARTED stale, returning leg)
        overdueReturn: overdueNow.has(v.id),
        bookings: [
          // effective end (planned end vs driver-reported ETA) + the hand-back
          // buffer produce the "likely free from ~HH:mm" hint requesters see
          ...mine.map((b) => ({
            docNumber: b.request?.docNumber,
            startDate: b.startDate,
            endDate: b.endDate,
            estimatedReturnAt: b.assignment?.estimatedReturnAt ?? null,
            // requester-reported wait — the availability card names it so nobody
            // promises this car to the next trip while the driver is still waiting
            requesterDelayUntil: b.assignment?.requesterDelayUntil ?? null,
            driverName: b.assignment?.driver?.name ?? null,
            likelyFreeFrom: new Date(
              this.effectiveEnd(b.endDate, b.assignment?.estimatedReturnAt, b.assignment?.requesterDelayUntil).getTime() + buf * 60_000,
            ),
          })),
          // blocked windows surface on the same card (reason = the booking label)
          ...blocks
            .filter((u) => u.vehicleId === v.id)
            .map((u) => ({ docNumber: `🛠 ${u.reason || 'Unavailable'}`, startDate: u.startsAt, endDate: u.endsAt })),
        ].sort((a, b) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime()),
      };
    });
  }

  /**
   * Clash preview: active car requests whose window overlaps the given window —
   * lets the form warn the requester BEFORE submitting (no vehicle needed).
   */
  async checkWindowConflicts(startDate: string, endDate: string) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Invalid window');
    }
    const conflicts = await this.prisma.carRequest.findMany({
      where: {
        // filter on the BASE document status, not CarRequest.status — the workflow
        // engine writes request_documents.status while CarRequest.status can stay
        // DRAFT forever (no mirroring), which hid every approved booking from this
        // pre-warning. Rejected/cancelled/returned docs must not warn.
        request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
        startDate: { lt: end },
        // a live trip past its PLANNED end still holds the car: its driver
        // ETA / requester wait / STARTED trip may reach into the new window,
        // exactly like overlaps() — the old planned-only net missed it and
        // the form showed no warning while the car was still out.
        OR: [
          { endDate: { gt: start } },
          { assignment: { estimatedReturnAt: { gt: start } } },
          { assignment: { requesterDelayUntil: { gt: start } } },
        ],
      },
      select: {
        requestId: true,
        startDate: true,
        endDate: true,
        destination: true,
        // Back-at-Office trim + driver-ETA extension: a driver who signalled
        // "Back at Office" freed the vehicle at that moment — the alert must not
        // cover time after it; a ⏰ Delay report extends the window instead.
        assignment: { select: { driverBackAtOfficeAt: true, estimatedReturnAt: true, requesterDelayUntil: true, releasedAt: true, trip: { select: { status: true } } } },
        request: { select: { docNumber: true, status: true } },
      },
      orderBy: { startDate: 'asc' },
      take: 10,
    });
    // Administration-blocked windows (service/inspection) warn too — a new
    // request landing inside them cannot be assigned until reshuffled.
    const blocked = await this.prisma.vehicleUnavailability.findMany({
      where: { status: 'ACTIVE', startsAt: { lt: end }, endsAt: { gt: start } },
      select: { startsAt: true, endsAt: true, reason: true, vehicle: { select: { vehicleNo: true } } },
      orderBy: { startsAt: 'asc' },
      take: 10,
    });
    // B20: an old vehicle still RETURNING to the office holds the car with no
    // known return time — warn for it as an open-ended conflict until Back at
    // Office closes the leg.
    const returningLegs = await openReturnLegs(this.prisma, {}, {
      requestId: true,
      departedAt: true,
      assignedAt: true,
      request: { select: { docNumber: true } },
      vehicle: { select: { vehicleNo: true } },
    });
    const returningRequestIds = new Set(returningLegs.map((l) => l.requestId));
    // SQL already checked the PLANNED windows overlap; trim each clash to the
    // actual absence (early Back at Office) and drop clashes that no longer
    // reach the new window at all — same "Back at Office" exemption the
    // availability/assign paths already apply, now also for the pre-warning.
    const trimmed = conflicts
      .map((c) => {
        const planned = c.endDate;
        const back = c.assignment?.driverBackAtOfficeAt;
        // no Back at Office yet → the driver's ⏰ ETA (when later) holds the car
        const late = !back ? this.effectiveEnd(planned, c.assignment?.estimatedReturnAt, c.assignment?.requesterDelayUntil) : planned;
        // effective end = the earlier of the ETA-extended end and the driver's return
        return {
          ...c,
          ...(back && back < late ? { endDate: back } : late > planned ? { endDate: late } : {}),
        };
      })
      .filter((c) => c.endDate > start)
      .filter((c) => c.assignment?.releasedAt == null)
      .filter((c) => !returningRequestIds.has(c.requestId))
      .map(({ assignment: _assignment, request, requestId: _requestId, ...rest }) => ({ ...rest, request: { docNumber: request?.docNumber } }));
    const returningConflicts = returningLegs.map((leg) => ({
      requestId: leg.requestId,
      startDate: leg.departedAt ?? leg.assignedAt ?? new Date(),
      endDate: null,
      openEnded: true,
      request: {
        docNumber: `↩ ${leg.request?.docNumber ?? 'Old trip'}${leg.vehicle?.vehicleNo ? ` (${leg.vehicle.vehicleNo})` : ''} — old vehicle returning to office`,
      },
    }));
    // blocked windows are surfaced as their own list so the form can name the
    // car + reason ("🛠 Service") instead of pretending it is a booking
    const blockedWindows = blocked.map((u) => ({
      startDate: u.startsAt,
      endDate: u.endsAt,
      vehicleNo: u.vehicle?.vehicleNo ?? '—',
      reason: u.reason || 'Unavailable',
    }));
    // the form's "likely free from ~" hint uses the same buffer as the fleet card
    return { conflicts: [...returningConflicts, ...trimmed], blockedWindows, bufferMinutes: await this.bufferMinutes() };
  }

  /**
   * Availability check for a vehicle in a time window.
   * Overlap rule: existing.start < new.end AND existing.end > new.start
   * considering requests in PENDING_APPROVAL/APPROVED/IN_PROGRESS with an assignment
   * (assigned vehicles) or (before assignment) overlapping approved car requests.
   */
  async checkAvailability(vehicleId: string, startDate: string, endDate: string, excludeRequestId?: string) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    // an unparseable query used to reach Prisma as an Invalid Date and surface as
    // a 500 from the picker; it is a bad request, not a server failure
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Invalid window');
    }
    return this.overlaps(vehicleId, start, end, excludeRequestId);
  }

  private async overlaps(vehicleId: string, start: Date, end: Date, excludeRequestId?: string) {
    // vehicle is free again once the driver signalled "Back at Office" — those
    // requests must not block a new overlapping trip (CarAssignment.carRequestId
    // is never set by assign(), so the CarRequest.assignment relation can't be used)
    const exempt = await this.prisma.carAssignment.findMany({
      where: { vehicleId, releasedAt: null, driverBackAtOfficeAt: { not: null } },
      select: { requestId: true },
    });
    // Administration-blocked window (service/inspection/repair) overlapping the
    // requested window → the vehicle is NOT available for it. No exemption — a
    // blocked car is blocked for everyone (the admin must cancel the window).
    const block = await this.prisma.vehicleUnavailability.findFirst({
      where: { vehicleId, status: 'ACTIVE', startsAt: { lt: end }, endsAt: { gt: start } },
      select: { startsAt: true, endsAt: true, reason: true },
    });
    if (block) {
      return {
        available: false,
        conflicts: [
          {
            requestId: 'BLOCKED',
            sharedTripId: null,
            startDate: block.startsAt,
            endDate: block.endsAt,
            request: { docNumber: `🛠 ${block.reason || 'Vehicle unavailable'} — cancel the unavailability window first` },
          },
        ],
      };
    }
    const returningLeg = (await openReturnLegs(this.prisma, {
      vehicleId,
      ...(excludeRequestId ? { requestId: { not: excludeRequestId } } : {}),
    }, { requestId: true, request: { select: { docNumber: true } } }))[0] ?? null;
    if (returningLeg) {
      const at = new Date();
      return {
        available: false,
        conflicts: [{
          requestId: returningLeg.requestId,
          sharedTripId: null,
          startDate: at,
          endDate: new Date(at.getTime() + 60 * 60 * 1000),
          request: { docNumber: `↩ ${returningLeg.request?.docNumber ?? 'Old trip'} — old vehicle returning to office` },
        }],
      };
    }
    const conflicts = await this.prisma.carRequest.findMany({
      where: {
        vehicleId,
        // exclude THIS request's own booking (requestId, not the CarRequest.id —
        // the old `id: { not: requestId }` never matched, so admin-shift kept
        // colliding with the very booking it was shifting)
        requestId: {
          ...(excludeRequestId ? { not: excludeRequestId } : {}),
          ...(exempt.length ? { notIn: exempt.map((b) => b.requestId) } : {}),
        },
        // base document status (SUBMITTED included — a submitted booking already
        // plans the car) — CarRequest.status is only a mirror
        request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
        startDate: { lt: end },
        // a ⏰ Delay / requester wait stretches a booking past its planned end, so
        // the SQL net is widened: planned end OR either reported time may still
        // reach `start`
        OR: [
          { endDate: { gt: start } },
          { assignment: { estimatedReturnAt: { gt: start } } },
          { assignment: { requesterDelayUntil: { gt: start } } },
        ],
      },
      select: {
        requestId: true, sharedTripId: true, startDate: true, endDate: true,
        request: { select: { docNumber: true } },
        assignment: { select: { estimatedReturnAt: true, requesterDelayUntil: true } },
      },
    });
    // effective end (planned end vs either report — whichever is latest) decides
    const stretched = conflicts
      .filter((c) => this.effectiveEnd(c.endDate, c.assignment?.estimatedReturnAt, c.assignment?.requesterDelayUntil) > start)
      .map(({ assignment: _assignment, ...rest }) => rest);
    // A ride that left the office and never came back is not free, whatever its
    // windows say: refuse a booking that starts inside the hand-back buffer. Only
    // the near future — a car an hour late must still be bookable next week,
    // which is exactly what a blanket block would prevent — so a window beyond
    // the buffer skips this query entirely.
    const bufferMs = (await this.bufferMinutes()) * 60_000;
    const [held] = start.getTime() < Date.now() + bufferMs
      ? await this.prisma.carAssignment.findMany({
          where: { vehicleId, ...outOnRoadWhere, ...(excludeRequestId ? { requestId: { not: excludeRequestId } } : {}) },
          select: { requestId: true, request: { select: { carRequest: { select: { sharedTripId: true } } } } },
          take: 1,
        })
      : [];
    const heldGroup = held?.request?.carRequest?.sharedTripId ?? null;
    // the caller's own shared-trip group — only worth a query when something
    // can overlap (an empty window on a free car costs nothing extra)
    const own = excludeRequestId && (stretched.length > 0 || held)
      ? await this.prisma.carRequest.findUnique({ where: { requestId: excludeRequestId }, select: { sharedTripId: true } })
      : null;
    const ownGroup = own?.sharedTripId ?? null;
    // block unless the caller rides in the held ride's own group (both null =
    // no group at all, which must still block)
    if (held && (!ownGroup || ownGroup !== heldGroup)) {
      const now = new Date();
      return {
        available: false,
        conflicts: [{
          requestId: held.requestId,
          sharedTripId: heldGroup,
          startDate: now,
          endDate: new Date(now.getTime() + bufferMs),
          request: { docNumber: '🏁 Still out — return overdue' },
        }],
      };
    }
    // a shared-trip member only blocks rides OUTSIDE its own group — when the
    // caller belongs to a group, same-group bookings are not conflicts
    if (ownGroup) {
      const inGroup = stretched.filter((c) => c.sharedTripId === ownGroup);
      if (inGroup.length > 0) {
        const remaining = stretched.filter((c) => c.sharedTripId !== ownGroup);
        return { available: remaining.length === 0, conflicts: remaining };
      }
    }
    return { available: stretched.length === 0, conflicts: stretched };
  }

  /**
   * Driver double-booking guard — one driver, two cars, overlapping windows.
   * The web and Telegram pickers already grey out a busy driver
   * (fleet.busyDriverIds), but a direct API call bypassed that check. Window
   * rule = the ⏰ Delay stretch (effectiveEnd), the same one the pickers and
   * overlaps() use; a released row or a ride the driver already closed with
   * "🏁 Back at Office" is free again and never blocks. A held ride (departed,
   * never returned) has no usable window left, so it clashes for ANY window —
   * the driver is provably still on the road. Convoy members share one driver on
   * purpose; those callers skip the guard themselves, so this helper only
   * answers "is this driver holding another trip?".
   */
  private async driverClash(driverId: string, window: { start: Date; end: Date }, opts: { excludeRequestId?: string; sharedTripId?: string | null } = {}) {
    return findDriverClash(this.prisma, driverId, window, opts);
  }

  /**
   * Phase 2C / Q18 — one driver, one live trip, even when the windows do not
   * overlap. A live trip = an unreleased assignment without Back at Office on a
   * request that is still open (Noted / Ready / Departed / active). Same
   * shared/convoy group is exempt; a different group still blocks.
   */
  /**
   * Final approval → tell Administration NOW that this trip is waiting for a
   * vehicle. Only the requester used to get a bell on approval, so an approved
   * car request could sit untouched in the assign queue until the "start time
   * passed" nudge hours later. This is the approver → dispatcher hand-off.
   */
  async notifyReadyToAssign(requestId: string) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: {
        docNumber: true,
        requesterId: true,
        carRequest: {
          select: { destination: true, pickupLocation: true, startDate: true, endDate: true, passengers: true, vehicleTypeRequired: true },
        },
      },
    });
    if (!request?.carRequest) return; // not a car request (or the extension row is missing)
    const admins = (await this.permissions.usersWithPermissions(['cars.assign'])).filter((id) => id !== request.requesterId);
    if (admins.length === 0) return;
    const c = request.carRequest;
    const readyTpl = await resolveDriverTemplates(this.notifications);
    const title = fillTemplate(readyTpl.carsReadyAssignTitle, { doc: request.docNumber });
    const body = fillTemplate(readyTpl.carsReadyAssignBody, {
      route: `${c.destination}${c.pickupLocation ? fillTemplate(readyTpl.carsReadyPickupNote, { pickup: c.pickupLocation }) : ''}`,
      when: fillTemplate(readyTpl.carsReadyWhen, { start: yangonShort(c.startDate), end: yangonShort(c.endDate) }),
      pax: fillTemplate(readyTpl.carsReadyPax, { count: c.passengers ?? 1 }),
      type: c.vehicleTypeRequired ? fillTemplate(readyTpl.carsReadyTypeNote, { type: c.vehicleTypeRequired }) : '',
    });
    // B-R1: notifyMany follows with its own Telegram mirror — skip that mirror
    // here so the explicit loop below is the ONE Telegram copy per dispatcher.
    await this.notifications.notifyMany(admins, {
      type: 'APPROVED',
      title,
      body,
      link: '/car-requests',
      requestId,
      skipTelegram: true,
    });
    // dispatchers also live in Telegram — mirror the same line there (once)
    for (const userId of admins) {
      await this.telegram.mirrorToUser(userId, title, body, '/car-requests', 'APPROVED', requestId).catch(() => undefined);
    }
    this.push(requestId);
  }

  /**
   * Seat load for a request on a target vehicle. A shared trip counts every
   * active member of the same shared group (APPROVED / IN_PROGRESS) plus this
   * request. Warning only: callers never block an assignment for capacity.
   */
  private async sharedSeatLoad(
    db: any,
    opts: {
      requestId?: string | null;
      passengers: number;
      sharedTripId?: string | null;
      vehicle: { vehicleNo?: string | null; capacity: number };
      extraPassengers?: number;
      shared?: boolean;
    },
  ): Promise<{
    capacity: number;
    requestPassengers: number;
    groupPassengers: number;
    totalPassengers: number;
    overBy: number;
    warning: string | null;
  }> {
    const requestPassengers = Math.max(1, opts.passengers ?? 1);
    const capacity = Number(opts.vehicle.capacity ?? 0);
    const sharedTripId = opts.sharedTripId ?? null;
    let groupPassengers = 0;
    if (sharedTripId && typeof db?.carRequest?.findMany === 'function') {
      const others = await db.carRequest.findMany({
        where: {
          sharedTripId,
          ...(opts.requestId ? { requestId: { not: opts.requestId } } : {}),
          request: { status: { in: ['APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
        },
        select: { passengers: true },
      });
      groupPassengers = (others || []).reduce(
        (sum: number, row: any) => sum + Math.max(1, row.passengers ?? 1),
        0,
      );
    }
    groupPassengers += Math.max(0, Number(opts.extraPassengers ?? 0));
    const totalPassengers = requestPassengers + groupPassengers;
    const overBy = Math.max(0, totalPassengers - capacity);
    const isShared = !!(sharedTripId || opts.extraPassengers || opts.shared);
    const vehicleNo = opts.vehicle.vehicleNo ?? 'vehicle';
    const warning = overBy > 0
      ? isShared
        ? `Shared trip: ${totalPassengers} passengers exceed ${vehicleNo}'s capacity of ${capacity} (over by ${overBy})`
        : `${requestPassengers} passengers exceed ${vehicleNo}'s capacity of ${capacity}`
      : null;
    return { capacity, requestPassengers, groupPassengers, totalPassengers, overBy, warning };
  }

  /** Administration assigns vehicle (+ optional driver) to an APPROVED car request.
   *  `share=true` explicitly joins an overlapping request onto the same car+driver
   *  (convoy mode) — the overlap/driver-busy guards deliberately step aside, but
   *  maintenance/out-of-service vehicles and planned-absent drivers still block. */
  /**
   * §21 live-share picker — live trips an APPROVED request (B) may join.
   * Same BR-2..BR-5 rules as assign(): A live, same overlap/window rules
   * (open-ended once the car is out on the road), B not self-drive and window
   * still open. The admin must still pick the trip explicitly.
   */
  async shareCandidates(requestId: string) {
    const own = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { status: true, carRequest: { select: { startDate: true, endDate: true, driverRequired: true, passengers: true } } },
    });
    if (!own) throw new NotFoundException('Car request not found');
    const cr = own.carRequest;
    if (!cr || own.status !== 'APPROVED' || cr.driverRequired === false || cr.endDate.getTime() <= Date.now()) return [];
    const rows = await this.prisma.carRequest.findMany({
      where: {
        requestId: { not: requestId },
        request: { status: 'IN_PROGRESS' },
        vehicleId: { not: null },
        driverId: { not: null },
        assignment: { releasedAt: null, driverBackAtOfficeAt: null, endOdoAt: null },
      },
      select: {
        requestId: true,
        destination: true,
        vehicleId: true,
        driverId: true,
        startDate: true,
        endDate: true,
        sharedTripId: true,
        passengers: true,
        request: { select: { docNumber: true } },
        vehicle: { select: { vehicleNo: true, capacity: true } },
        driver: { select: { name: true } },
        assignment: {
          select: {
            driverNotedAt: true, driverArrivedAt: true, departedAt: true,
            startOdoKm: true, startOdoAt: true, pendingOdoStage: true,
            estimatedReturnAt: true, requesterDelayUntil: true,
          },
        },
      },
      orderBy: { startDate: 'desc' },
    });
    type Candidate = {
      requestId: string; docNumber: string; destination: string;
      vehicleId: string; vehicleNo: string | null;
      driverId: string; driverName: string | null;
      stage: 'ASSIGNED' | 'NOTED' | 'READY' | 'DEPARTED';
      warning: string | null;
    };
    const out: Candidate[] = [];
    const ownPassengers = Math.max(1, cr.passengers ?? 1);
    for (const row of rows) {
      const pa = row.assignment;
      if (!pa || !row.vehicleId || !row.driverId) continue;
      if (row.startDate.getTime() >= cr.endDate.getTime()) continue;
      const onRoad = isOutOnRoad(pa as any) || pa.departedAt != null;
      const end = onRoad ? null : this.effectiveEnd(row.endDate, pa.estimatedReturnAt, pa.requesterDelayUntil);
      if (end && cr.startDate.getTime() >= end.getTime()) continue;
      const partnerPassengers = Math.max(1, row.passengers ?? 1);
      const vehicleCapacity = Number(row.vehicle?.capacity ?? 0);
      const seatLoad = row.sharedTripId
        ? await this.sharedSeatLoad(this.prisma, {
            requestId,
            passengers: ownPassengers,
            sharedTripId: row.sharedTripId,
            vehicle: { vehicleNo: row.vehicle?.vehicleNo ?? null, capacity: vehicleCapacity },
          })
        : await this.sharedSeatLoad(this.prisma, {
            requestId,
            passengers: ownPassengers,
            sharedTripId: null,
            extraPassengers: partnerPassengers,
            shared: true,
            vehicle: { vehicleNo: row.vehicle?.vehicleNo ?? null, capacity: vehicleCapacity },
          });
      out.push({
        requestId: row.requestId,
        docNumber: row.request?.docNumber ?? '—',
        destination: row.destination,
        vehicleId: row.vehicleId,
        vehicleNo: row.vehicle?.vehicleNo ?? null,
        driverId: row.driverId,
        driverName: row.driver?.name ?? null,
        stage: pa.departedAt != null
          ? 'DEPARTED'
          : onRoad ? 'READY' : pa.driverNotedAt != null ? 'NOTED' : 'ASSIGNED',
        warning: seatLoad.warning,
      });
    }
    return out;
  }

  async assign(requestId: string, data: { vehicleId: string; driverId?: string; share?: boolean; shareWithRequestId?: string; routeConfirmed?: boolean; tripInstruction?: string }, actor: Actor) {
    // Central permission check: the controller guards the web route, but the
    // Telegram callbacks and direct service callers must pass the same gate.
    if (actor?.userId && typeof this.permissions?.forUser === 'function') {
      const granted = await this.permissions.forUser(actor.userId);
      if (!granted.includes('cars.assign')) {
        throw new ForbiddenException('You need the car-assignment permission (cars.assign) to assign a vehicle');
      }
    }
    const ntpl = await resolveDriverTemplates(this.notifications);
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: true } }, requester: { select: { fullName: true } } },
    });
    if (!request || !request.carRequest) throw new NotFoundException('Car request not found');
    const carReq = request.carRequest;
    if (request.status !== 'APPROVED') {
      throw new BadRequestException(`Only APPROVED requests can be assigned (current: ${request.status})`);
    }
    // An existing assignment only blocks re-assignment while it is still active —
    // a released assignment (releasedAt set) may be re-assigned, so its row is updated.
    if (request.carRequest.assignment && request.carRequest.assignment.releasedAt === null) {
      throw new ConflictException('Vehicle already assigned to this request');
    }
    const tripInstruction = data.tripInstruction?.trim() || null;
    if (tripInstruction && tripInstruction.length > 1000) {
      throw new BadRequestException('Trip instructions are too long (1000 characters max)');
    }

    const shareWithRequestId = data.shareWithRequestId?.trim() || null;
    const share = data.share === true || !!shareWithRequestId; // explicit opt-in from the Car panel
    if (share && !data.driverId) {
      throw new BadRequestException('Shared trips need a driver — pick the driver of the trip you are joining');
    }
    // self-drive = a car and NO company driver. A driver here would contradict
    // the request (driverRequired false) and hide the driver's own taps.
    if (carReq.driverRequired === false && data.driverId) {
      throw new BadRequestException(
        'This request is self-drive — a car only. Clear "No company driver" first if a driver is really needed',
      );
    }

    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: data.vehicleId } });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    // Audit #1: assign() never compared the request with the car it picked. A
    // different vehicle type or a seat count over the car's capacity is a
    // WARNING, not a block — Administration may deliberately substitute a car —
    // but it must reach the desk in the reply and in the audit row.
    const warnings: string[] = [];
    const passengers = Math.max(1, carReq.passengers ?? 1);
    if (carReq.vehicleTypeRequired && carReq.vehicleTypeRequired !== vehicle.vehicleType) {
      warnings.push(`Vehicle type ${vehicle.vehicleType} differs from the requested ${carReq.vehicleTypeRequired}`);
    }
    // A shared trip uses the group total computed inside the transaction once
    // the group is resolved; keep the single-request warning for ordinary rides.
    if (!share && passengers > vehicle.capacity) {
      warnings.push(`${passengers} passengers exceed ${vehicle.vehicleNo}'s capacity of ${vehicle.capacity}`);
    }
    if (vehicle.status === 'OUT_OF_SERVICE' || vehicle.status === 'UNDER_MAINTENANCE') {
      throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is ${vehicle.status}`);
    }
    // Post-departure / live share (Q19, §21): resolve the explicitly chosen
    // live trip FIRST so the hold guard can exempt that one trip's car only
    // (same vehicle + same driver). Every other held car, ferry, absence,
    // maintenance and availability guard still blocks.
    const liveShareTarget = shareWithRequestId
      ? { partnerRequestId: shareWithRequestId, vehicleId: data.vehicleId, driverId: data.driverId, windowStart: request.carRequest.startDate, windowEnd: request.carRequest.endDate }
      : null;
    const livePartner = liveShareTarget
      ? await this.resolveLiveSharePartner(this.prisma, requestId, liveShareTarget)
      : null;
    // A ride that left the office and never came back is not a free car, however
    // empty its calendar looks (Step 3 keeps it IN_USE). Deliberately not exempt
    // for shared trips: the car really is on the road somewhere — the only
    // exception is the live trip the admin explicitly chose to join (above).
    await this.assertVehicleNotHeld(this.prisma, data.vehicleId, vehicle.vehicleNo, livePartner ? { requestId: livePartner.requestId, sharedTripId: livePartner.sharedTripId } : null);
    // B-C1: a car out on an OPEN ferry trip is not available for a car trip.
    if (await hasOpenFerryTrip(this.prisma, data.vehicleId)) {
      throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is out on an open ferry trip — close it before assigning`);
    }
    // Driver open-ferry guard: the vehicle may be free while the driver is still
    // out on another vehicle's OPEN ferry trip — do not put the same driver on a
    // car trip until that ferry trip is closed or cancelled.
    if (data.driverId && (await driverHasOpenFerryTrip(this.prisma, data.driverId))) {
      throw new ConflictException('Driver is out on an open ferry trip — finish or cancel it before assigning');
    }
    if (data.driverId && (await driverHasOpenReturnLeg(this.prisma, data.driverId, { excludeRequestId: requestId }))) {
      throw new ConflictException('Driver is still bringing an old car back to the office — pick another driver');
    }
    // VMS §6.5 + §8.2 step 6 — a mandatory document that is expired or missing
    // (or the assigned driver's expired licence) blocks allocation. Policy is
    // configured per document type (mandatoryForDispatch), default off.
    await this.assertDispatchCompliant(vehicle, data.driverId, 'assign');

    // planned-unavailability guard: a vehicle blocked by Administration (service /
    // inspection / repair) for the trip window cannot be assigned — no exemption
    // (even shared trips must take another car; cancel the window first instead)
    const blocked = await this.prisma.vehicleUnavailability.findFirst({
      where: { vehicleId: data.vehicleId, status: 'ACTIVE', startsAt: { lt: request.carRequest.endDate }, endsAt: { gt: request.carRequest.startDate } },
      select: { startsAt: true, endsAt: true, reason: true },
    });
    if (blocked) {
      throw new ConflictException(
        `Vehicle ${vehicle.vehicleNo} is unavailable ${blocked.startsAt.toISOString()} → ${blocked.endsAt.toISOString()}${blocked.reason ? ` (${blocked.reason})` : ''} — overlaps this trip`,
      );
    }

    // planned-absence guard: a driver with ACTIVE absence covering the trip window cannot be assigned
    // (shared trips included — a driver cannot convoy two trips while officially on leave)
    const start = request.carRequest.startDate;
    const end = request.carRequest.endDate;
    if (data.driverId) {
      const absent = await this.prisma.driverAbsence.findFirst({
        where: {
          driverId: data.driverId,
          status: 'ACTIVE',
          startsAt: { lt: end },
          endsAt: { gt: start },
        },
        select: { startsAt: true, endsAt: true, reason: true },
      });
      if (absent) {
        throw new ConflictException(
          `Driver is on planned absence ${absent.startsAt.toISOString().slice(0, 10)} → ${absent.endsAt.toISOString().slice(0, 10)}${absent.reason ? ` (${absent.reason})` : ''} — overlaps this trip`,
        );
      }
    }

    // Phase 2C / Q18 next-trip guard: a driver with ANY live trip (even a
    // non-overlapping future one) cannot take a second ride until Back at Office.
    // Shared/convoy groups stay exempt (same sharedTripId group).
    if (data.driverId && !share) {
      const live = await driverLiveAssignment(this.prisma, data.driverId, {
        excludeRequestId: requestId,
        sharedTripId: carReq.sharedTripId ?? null,
      });
      if (live) {
        throw new ConflictException(
          fillTemplate(ntpl.assignDriverHasLiveTrip, { doc: live.request?.docNumber ?? '—' }),
        );
      }
    }

    // driver double-booking guard: the web and Telegram pickers grey out a driver
    // who already holds an overlapping trip (fleet.busyDriverIds), but assign()
    // itself never checked it — a direct API call could put one driver on two cars.
    // Same window rule as the pickers, plus the ⏰ Delay stretch that overlaps()
    // counts. Explicit shared/convoy trips and members of this request's own group
    // deliberately ride the same driver, so they step aside.
    if (data.driverId && !share && !carReq.sharedTripId) {
      const clash = await this.driverClash(data.driverId, { start, end }, { excludeRequestId: requestId });
      if (clash) {
        throw new ConflictException(
          `Driver is already assigned to ${clash.request.docNumber} ${clash.startDate.toISOString()} → ${this.effectiveEnd(clash.endDate, clash.assignment?.estimatedReturnAt, clash.assignment?.requesterDelayUntil).toISOString()} — pick another driver, or join that trip as a shared one`,
        );
      }
    }

    // double-booking prevention: transaction + overlap re-check
    // (skipped for explicit shared trips — see the group stamp inside the tx)
    let joinedSharedTripId: string | null = null;
    let legacyInheritedDepartedAt: Date | null = null;
    const assignment = await this.prisma.$transaction(async (tx) => {
      let legacyGroupPartner: any = null;
      // live share: re-resolve the partner INSIDE the tx (race-safe). If it
      // returned / closed between the pre-check and here, the join is refused.
      let txPartner: LiveSharePartner | null = null;
      if (liveShareTarget) {
        // serialize on A's assignment row BEFORE validating/committing (race-safe)
        await this.lockLiveSharePartner(tx, liveShareTarget.partnerRequestId);
        txPartner = await this.resolveLiveSharePartner(tx, requestId, liveShareTarget);
      }
      // the pre-check is not race-safe — the janitor can hold this car between it
      // and this insert, so ask again inside the transaction (exempt only the
      // explicitly chosen live trip's own hold)
      await this.assertVehicleNotHeld(tx, data.vehicleId, vehicle.vehicleNo, txPartner ? { requestId: txPartner.requestId, sharedTripId: txPartner.sharedTripId } : null);
      if (await hasOpenFerryTrip(tx, data.vehicleId)) {
        throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is out on an open ferry trip — close it before assigning`);
      }
      if (data.driverId && (await driverHasOpenFerryTrip(tx, data.driverId))) {
        throw new ConflictException('Driver is out on an open ferry trip — finish or cancel it before assigning');
      }
      if (data.driverId && (await driverHasOpenReturnLeg(tx, data.driverId, { excludeRequestId: requestId }))) {
        throw new ConflictException('Driver is still bringing an old car back to the office — pick another driver');
      }
      // shared-trip group: join the overlapping booking already riding this car+driver
      // (looked up INSIDE the tx; the stamped group makes overlaps() skip the pair)
      let sharedTripId: string | null = null;
      if (txPartner) {
        // live join: reuse the partner's group, or stamp the first member now
        sharedTripId = txPartner.sharedTripId ?? crypto.randomUUID();
        if (!txPartner.sharedTripId) {
          await tx.carRequest.update({ where: { requestId: txPartner.requestId }, data: { sharedTripId } });
        }
      } else if (share) {
        // join the overlapping booking already riding this car+driver. Matching on
        // vehicleId only (not driverId — the first ride may have been assigned
        // driver-less) and stamping the FIRST member too so both rows share the
        // group id that overlaps() uses to skip the pair.
        const group = await tx.carRequest.findFirst({
          where: {
            vehicleId: data.vehicleId,
            requestId: { not: requestId },
            // a booking that starts later is a partner too — requiring
            // IN_PROGRESS found nothing and stamped an orphan group (audit P2-1)
            request: { status: { in: ['APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
            // one convoy = one car AND one driver: a partner driven by somebody
            // else would put two drivers behind one wheel.
            ...(data.driverId ? { driverId: data.driverId } : {}),
            startDate: { lt: end },
            OR: [
              { endDate: { gt: start } },
              { assignment: { estimatedReturnAt: { gt: start } } },
              { assignment: { requesterDelayUntil: { gt: start } } },
            ],
          },
          orderBy: { startDate: 'asc' },
          select: {
            requestId: true,
            sharedTripId: true,
            // one physical ride: inherit the partner's stage stamps + start odometer
            assignment: {
              select: {
                driverNotedAt: true,
                driverArrivedAt: true,
                departedAt: true,
                startOdoKm: true,
                startOdoPhoto: true,
                startOdoAt: true,
              },
            },
          },
        });
        legacyGroupPartner = group;
        // A "shared" flag with nothing to share used to stamp a fresh group on a
        // single row (an orphan group the janitor later cleared) and step aside
        // for BOTH the overlap and driver-clash guards. Sharing is a JOIN, not an
        // override: no partner, no shared trip.
        if (!group) {
          throw new BadRequestException(
            'A shared trip must join an overlapping booking on the same car and driver — assign this ride separately instead',
          );
        }
        sharedTripId = group.sharedTripId ?? crypto.randomUUID();
        if (!group.sharedTripId) {
          // first member of a new group gets its stamp here (B carries the same id below)
          await tx.carRequest.update({ where: { requestId: group.requestId }, data: { sharedTripId } });
        }
      }
      // Phase 2C race re-check: two concurrent assigns of the same driver must
      // leave only one winner — ask again inside the transaction.
      if (data.driverId && !share) {
        const liveInTx = await driverLiveAssignment(tx, data.driverId, {
          excludeRequestId: requestId,
          sharedTripId: carReq.sharedTripId ?? null,
        });
        if (liveInTx) {
          throw new ConflictException(
            fillTemplate(ntpl.assignDriverHasLiveTrip, { doc: liveInTx.request?.docNumber ?? '—' }),
          );
        }
      }
      // re-check overlap inside the transaction for race safety
      // same "Back at Office" exemption as checkAvailability — inside the tx for race safety
      const exempt = await tx.carAssignment.findMany({
        where: { vehicleId: data.vehicleId, releasedAt: null, driverBackAtOfficeAt: { not: null } },
        select: { requestId: true },
      });
      const conflicts = await tx.carRequest.findMany({
        where: {
          vehicleId: data.vehicleId,
          requestId: { not: requestId, ...(exempt.length ? { notIn: exempt.map((b) => b.requestId) } : {}) },
          // base document status (single source of truth) — CarRequest.status is a mirror
          request: { status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
          startDate: { lt: end },
          // a ⏰ Delay / requester wait stretches a booking past its planned end,
          // so the net is widened exactly like overlaps(): planned end OR either
          // reported time. Without this a car still out on a reported-late trip
          // was handed to the next request because its PLANNED window had closed.
          OR: [
            { endDate: { gt: start } },
            { assignment: { estimatedReturnAt: { gt: start } } },
            { assignment: { requesterDelayUntil: { gt: start } } },
          ],
        },
        select: {
          startDate: true,
          endDate: true,
          request: { select: { docNumber: true } },
          assignment: { select: { estimatedReturnAt: true, requesterDelayUntil: true } },
        },
      });
      // effective end (planned vs either report) decides: a stretched clash whose
      // planned window already closed still holds the car
      const stillRiding = conflicts.filter(
        (c) => this.effectiveEnd(c.endDate, c.assignment?.estimatedReturnAt, c.assignment?.requesterDelayUntil) > start,
      );
      // shared trips skip the overlap block — the admin explicitly linked the rides
      if (stillRiding.length > 0 && !share) {
        throw new ConflictException(
          `Vehicle ${vehicle.vehicleNo} is already booked ${stillRiding[0].startDate.toISOString()} → ${this.effectiveEnd(stillRiding[0].endDate, stillRiding[0].assignment?.estimatedReturnAt, stillRiding[0].assignment?.requesterDelayUntil).toISOString()}${stillRiding[0].request ? ` on ${stillRiding[0].request.docNumber}` : ''}`,
        );
      }

      joinedSharedTripId = sharedTripId;
      const inheritedFields = txPartner
        ? this.sharedInheritedFields(txPartner.assignment)
        : legacyGroupPartner?.assignment
          ? this.sharedInheritedFields(legacyGroupPartner.assignment)
          : null;
      if (!txPartner && inheritedFields?.departedAt) {
        legacyInheritedDepartedAt = new Date(inheritedFields.departedAt);
      }
      // upsert: after a release the assignment row still exists (releasedAt set),
      // so re-assigning must update it rather than create a duplicate
      const a = await tx.carAssignment.upsert({
        where: { requestId },
        create: {
          requestId,
          carRequestId: carReq.id,
          vehicleId: data.vehicleId,
          driverId: data.driverId,
          assignedById: actor.userId,
          tripInstruction,
          // live share (Q19): the late joiner carries the ONE ride's stamps and
          // start reading (Noted / Ready / Depart + start odometer)
          ...(inheritedFields ?? {}),
        },
        update: {
          // keep the backlink to the car request — sendAssignment() needs it to
          // build the driver's route message (silently skipped when missing!)
          carRequestId: carReq.id,
          vehicleId: data.vehicleId,
          driverId: data.driverId,
          assignedById: actor.userId,
          assignedAt: new Date(),
          // a fresh assignment cycle takes the instructions entered in the assign form
          tripInstruction,
          releasedAt: null,
          // a re-used assignment row starts a fresh ack cycle (previous trip's
          // Noted/Arrived/Back timestamps and Telegram message must not leak)
          driverNotedAt: null,
          driverArrivedAt: null,
          // requester cards belong to the old cycle: a fresh assignment may
          // send the ⏰ ready/ETA cards again (stamps also gate re-sends after
          // a backend restart — see TelegramService)
          requesterReadyAt: null,
          requesterEtaCardSentAt: null,
          driverBackAtOfficeAt: null,
          telegramMessageId: null,
          // ...and neither may its odometer: those kilos belong to the car that
          // was just taken off this booking, and counting them again would put
          // the wrong distance on both vehicles' monthly totals
          startOdoKm: null,
          startOdoPhoto: null,
          startOdoAt: null,
          endOdoKm: null,
          endOdoPhoto: null,
          endOdoAt: null,
          odoNudgeAt: null,
          // ...and the OCR shadow reading belonged to that car's dashboard too:
          // kept, the next typed kilo was compared against the OLD photo (a false
          // "matched" audit line) and odoCheckedAt claimed this row was verified
          odoReadKm: null,
          odoReadAt: null,
          odoReadSource: null,
          odoReadConfidence: null,
          odoCheckedAt: null,
          // live share (Q19): override the fresh-cycle resets with the ONE
          // ride's stamps and start reading inherited from the chosen trip
          ...(inheritedFields ?? {}),
        },
      });
      await tx.carRequest.update({
        where: { requestId },
        // sharedTripId is stamped (or cleared on a plain re-assign) right beside
        // the vehicle links so availability queries can exclude the group
        data: { vehicleId: data.vehicleId, driverId: data.driverId, sharedTripId, status: 'IN_PROGRESS' },
      });
      // keep the base document in step with the car-specific status (list badges,
      // dashboards and 'my requests' views read request_documents)
      await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'IN_PROGRESS' } });
      if (share) {
        const seatLoad = await this.sharedSeatLoad(tx, {
          requestId,
          passengers,
          sharedTripId,
          shared: true,
          vehicle,
        });
        if (seatLoad.warning) warnings.push(seatLoad.warning);
      }
      await tx.vehicle.update({
        where: { id: data.vehicleId },
        data: { status: 'IN_USE' },
      });
      if (data.driverId) {
        await tx.driver.update({ where: { id: data.driverId }, data: { status: 'ON_TRIP' } }).catch(() => undefined);
      }
      if (txPartner) {
        // live join (Q19): B inherits the one ride's stamps + start reading.
        // Create/sync B's `car_trips` mirror in step with the leg (STARTED,
        // startMileage = inherited startOdoKm) so a later handover/reassign on
        // the shared ride has a real trip row instead of failing with
        // "Trip row is missing — cannot start a driver handover".
        await syncTripMirror(tx, a.id, 'READY', {
          actorId: actor.userId, actorName: actor.username, changeType: 'SHARE_JOIN', newCycle: true,
        });
      } else if (legacyGroupPartner?.assignment) {
        // legacy share=true join: same one-ride inheritance + leg/trip mirror.
        const hasStartOdo = inheritedFields?.startOdoKm != null;
        const follow = { actorId: actor.userId, actorName: actor.username, changeType: 'SHARE_JOIN', newCycle: true };
        if (hasStartOdo && typeof (tx as any).carAssignment?.findUnique === 'function') {
          await syncTripMirror(tx, a.id, 'READY', follow);
        } else {
          await syncLegForAssignment(tx, a.id, follow);
        }
      } else {
        await syncLegForAssignment(tx, a.id, {
          actorId: actor.userId, actorName: actor.username, changeType: 'ASSIGN', newCycle: true,
        });
      }
      return a;
    });

    // §24.7 item 3 — "Ready to assign" is resolved the moment a car is
    // assigned: remove the tracked Admin Telegram cards in the background so
    // the assign response never waits for Telegram. The assignment is already
    // committed; failures leave the row due for the next sweep.
    this.telegram.resolveMirrorMessagesInBackground?.({ requestId, notificationTypes: ['APPROVED'] });

    // the requester's bell/Telegram copy names the driver when one is assigned
    // (same wording as the driver's "Car is ready" message); no driver yet →
    // vehicle line only
    const driver = data.driverId
      ? await this.prisma.driver.findUnique({ where: { id: data.driverId }, select: { name: true } })
      : null;
    await this.notifications.notify({
      userId: request.requesterId,
      type: 'CAR_ASSIGNED',
      title:  fillTemplate(ntpl.carAssignedRequesterTitle, { p1: request.docNumber }) ,
      // shared-trip riders are told up front: one car, other riders, same window
      body:  fillTemplate(ntpl.carAssignedRequesterBody, {
        p1: vehicle.vehicleNo, p2: vehicle.brandModel,
        p3: driver?.name ? fillTemplate(ntpl.carAssignedDriverNote, { name: driver.name }) : '',
        p4: livePartner
          ? fillTemplate(ntpl.carAssignedLiveShareNote, {
              p1: livePartner.request?.docNumber ?? '—',
              p2: livePartner.destination ?? '—',
            })
          : share ? ntpl.carAssignedSharedNote : '',
      }) ,
      link: `/requests/${requestId}`, requestId,
    });
    // live join also tells the EXISTING rider (A) that another request (B) now
    // shares their car — B got the CAR_ASSIGNED notice above; A would otherwise
    // never know who joined.
    const partnerRequesterId = livePartner?.request?.requesterId ?? null;
    if (livePartner && partnerRequesterId && partnerRequesterId !== request.requesterId) {
      const partnerDoc = livePartner.request?.docNumber ?? '—';
      await this.notifications.notify({
        userId: partnerRequesterId,
        type: 'CAR_TRIP_CHANGED',
        title: fillTemplate(ntpl.carSharedLiveRequesterTitle, { p1: partnerDoc }),
        body: fillTemplate(ntpl.carSharedLiveRequesterBody, {
          p1: partnerDoc,
          p2: request.docNumber,
          p3: request.requester?.fullName ?? '—',
          p4: request.carRequest.destination ?? '—',
        }),
        link: `/requests/${livePartner.requestId}`,
        requestId: livePartner.requestId,
      });
    }

    // Telegram route message to the driver (silent no-op when token unset/disabled;
    // fire-and-forget so a slow/unreachable Telegram never delays the assignment).
    // For a shared trip, ALSO repaint the peer assignment's card — its driver card
    // was rendered before this request joined the group and must show the new
    // 🧑‍🤝‍🧑 Shared trip section (and the peer requester's panel refetches via SSE).
    if (livePartner) {
      // late join (§21 Stage 2): the driver already has the live trip's card —
      // repaint the group's card(s) in place and do NOT post a new route card
      // for the joining rider (repaintDriverCards never creates cards).
      await this.telegram.repaintDriverCards(assignment.id).catch(() => undefined);
      // a separate Share notice + Acknowledge goes to the driver who already
      // holds the live card (A's assignment); Ack cleans the notice and repaints
      // the card with the new shared rider.
      if (livePartner.assignment?.id) {
        await this.telegram.sendLiveShareNotice?.(livePartner.assignment.id, {
          doc: livePartner.request?.docNumber ?? '—',
          partnerDoc: request.docNumber,
          destination: request.carRequest.destination ?? '—',
          requester: request.requester?.fullName ?? '—',
        }).catch(() => undefined);
      }
      // the joined car is already on the road: tell B's requester once (the
      // send stamp requesterEtaCardSentAt prevents a repeat after a restart)
      if (livePartner.assignment?.departedAt != null) {
        await this.telegram.sendRequesterEtaCard?.(assignment.id).catch(() => undefined);
      }
    } else if (share) {
      // legacy share=true join: one physical ride = one driver card. Repaint the
      // existing group card(s) in place; do NOT post a second route card.
      await this.telegram.repaintDriverCards?.(assignment.id).catch(() => undefined);
      // joining a ride already on the road: the new rider gets their own ETA
      // card once (the same stamp makes it idempotent across restarts)
      if (legacyInheritedDepartedAt) {
        await this.telegram.sendRequesterEtaCard?.(assignment.id).catch(() => undefined);
      }
    } else if (isDriverCardDue(start)) {
      // Future trips assigned early get their card from the T-20 sweep instead.
      this.telegram.sendAssignment(assignment.id).catch(() => undefined);
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_ASSIGNED', module: 'CARS', recordId: requestId,
      newValue: {
        vehicleId: data.vehicleId, driverId: data.driverId,
        ...(tripInstruction ? { tripInstruction } : {}),
        ...(share ? { sharedTrip: true } : {}),
        ...(livePartner ? { liveShare: true, shareWithRequestId: livePartner.requestId } : {}),
        // a substitute car / tight seat count stays visible for later review
        ...(warnings.length ? { warnings } : {}),
      },
    });
    const livePartnerStage = livePartner
      ? (() => {
          const pa = livePartner.assignment;
          return pa?.departedAt != null
            ? 'DEPARTED'
            : (pa && isOutOnRoad(pa as any) ? 'READY' : (pa?.driverNotedAt != null ? 'NOTED' : 'ASSIGNED'));
        })()
      : null;
    if (livePartner) {
      const pa = livePartner.assignment;
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'CAR_SHARED_LIVE_TRIP', module: 'CARS', recordId: requestId,
        newValue: {
          partnerRequestId: livePartner.requestId,
          partnerDocNumber: livePartner.request?.docNumber ?? null,
          vehicleId: data.vehicleId,
          driverId: data.driverId,
          sharedTripId: joinedSharedTripId,
          partnerStage: livePartnerStage,
          inheritedStartOdoKm: pa?.startOdoKm ?? null,
          routeConfirmed: data.routeConfirmed === true,
        },
      });
    }
    // a half-finished odometer capture belongs to the PREVIOUS car — drop it
    this.telegram.forgetOdometer?.(assignment.id);
    // the requester's panel is already open in another tab — show the car now
    // (the DOCUMENT went APPROVED → IN_PROGRESS too, so the header badge moves)
    this.push(requestId);
    // live share: A's open panel/list also shows the joining rider now
    if (livePartner) this.push(livePartner.requestId);
    // warnings ride along (the panel shows them) but never block the assignment;
    // BR-11 live-share response fields name the joined trip and inherited stage.
    return {
      ...assignment,
      warnings,
      ...(livePartner ? {
        sharedWithRequestId: livePartner.requestId,
        partnerDocNumber: livePartner.request?.docNumber ?? null,
        sharedTripId: joinedSharedTripId,
        inheritedStage: livePartnerStage,
      } : {}),
    };
  }

  // ------------------------------------------------------------------
  // Odometer (car kilo) at the driver's Ready / Back at Office taps
  // ------------------------------------------------------------------
  private odoRoot = process.env.UPLOAD_PATH || '/app/uploads';
  /** Only a name this service wrote may be opened — a tampered row cannot escape the folder. */
  private static readonly ODO_NAME = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;

  /**
   * Record the car's kilo at departure (READY) or return (BACK), with the
   * dashboard photo as evidence. The stage itself is stamped through the same
   * driver-ack path the Telegram buttons use (telegram.manualAck), so a reading
   * entered by Administration when the driver phoned it in frees the car and
   * closes the request exactly like a driver tap — and a reading added AFTER the
   * driver already tapped only fills the numbers in.
   *
   * Guards, because a typo here becomes a wrong monthly distance forever:
   *  • whole kilometres, non-negative;
   *  • the return reading cannot be below the departure reading;
   *  • a departure reading cannot be below the last return this vehicle already
   *    recorded (odometers only ever go up) — correct the earlier entry instead;
   *  • a NEW reading needs a photo; correcting a reading that already has one
   *    may reuse it.
   */
  async captureOdometer(
    assignmentId: string,
    data: { stage?: string; km?: number | string },
    photo: { buffer: Buffer; size?: number } | undefined,
    actor: { userId?: string; username: string },
    opts?: { overrideNote?: string },
  ) {
    const stage = data.stage === 'READY' ? 'READY' : data.stage === 'BACK' ? 'BACK' : null;
    if (!stage) throw new BadRequestException('stage must be READY (departure) or BACK (return)');
    const km = Number(data.km);
    if (!Number.isInteger(km) || km < 0 || km > 9_999_999) {
      throw new BadRequestException('Enter the odometer reading as whole kilometres');
    }
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        vehicle: { select: { id: true, vehicleNo: true, currentMileage: true } },
        request: { select: { id: true, docNumber: true, status: true } },
        carRequest: { select: { sharedTripId: true, startDate: true } },
      },
    });
    if (!a) throw new NotFoundException('Assignment not found');
    // Administration Department staff may record an odometer manually even when
    // they do not hold cars.assign (the endpoint is otherwise gated by that
    // permission). Keep the door narrow: only that department, or holders of
    // cars.assign, may write a reading.
    if (actor?.userId && typeof this.permissions?.forUser === 'function' && typeof this.prisma?.user?.findUnique === 'function') {
      const granted = await this.permissions.forUser(actor.userId);
      if (!granted.includes('cars.assign')) {
        const u = await this.prisma.user.findUnique({
          where: { id: actor.userId },
          include: { employee: { include: { department: true } } },
        });
        const isAdminDept =
          !!u?.employee?.department?.name &&
          /administration/i.test(u.employee.department.name);
        if (!isAdminDept) {
          throw new ForbiddenException('You do not have permission to perform this action');
        }
      }
    }
    // the number this stage already held — a correction must leave a trail, or
    // "2,351,107 -> 235,107" looks like the desk only ever typed 235,107
    const previousKm = stage === 'READY' ? a.startOdoKm : a.endOdoKm;

    // A finished trip's recorded departure reading cannot be overwritten by late Telegram READY.
    if (
      stage === 'READY' &&
      actor?.username === 'driver-telegram' &&
      a.startOdoKm != null &&
      (a.driverBackAtOfficeAt != null || a.request?.status === 'COMPLETED')
    ) {
      const reason = `Departure reading is already recorded (${(a.startOdoKm as number).toLocaleString()} km) — the trip is finished`;
      await this.recordRejectedCar(a, stage, km, reason, actor, photo);
      throw new BadRequestException(reason);
    }

    // A recorded return reading is final for the driver's Telegram path; only an
    // explicit Administration correction may replace it. Blocks a stale confirm
    // that raced with manual close / another confirm tap.
    if (stage === 'BACK' && actor?.username === 'driver-telegram' && (a.endOdoKm != null || a.endOdoAt != null)) {
      const reason = `Return reading is already recorded (${Number(a.endOdoKm ?? 0).toLocaleString()} km) — the trip is closed`;
      await this.recordRejectedCar(a, stage, km, reason, actor, photo);
      throw new BadRequestException(reason);
    }
    if (stage === 'BACK' && a.startOdoKm != null) {
      if (km < a.startOdoKm) {
        const reason = `Return reading (${km.toLocaleString()} km) cannot be less than the departure reading (${a.startOdoKm.toLocaleString()} km)`;
        await this.recordRejectedCar(a, stage, km, reason, actor, photo);
        throw new BadRequestException(reason);
      }
      if (km > a.startOdoKm + CarsService.MAX_TRIP_KM) {
        const reason = `Return reading (${km.toLocaleString()} km) is more than ${CarsService.MAX_TRIP_KM} km above the departure reading (${a.startOdoKm.toLocaleString()} km) — check the number or the vehicle`;
        await this.recordRejectedCar(a, stage, km, reason, actor, photo);
        throw new BadRequestException(reason);
      }
    }
    if (stage === 'READY') {
      // Compare against the return recorded BEFORE this trip, not the latest
      // return of the car. A historical correction (a completed trip recorded
      // after a later trip already has its reading) otherwise fails against a
      // return that happened AFTER this trip. Anchor = this trip's planned start,
      // falling back to when it was assigned.
      const tripStart = a.carRequest?.startDate ?? a.assignedAt ?? new Date();
      // B-C6: one rule for the previous reading — assignment returns, closed
      // ferry trips and panel car_trips all count.
      const reading = await lastVehicleReading(this.prisma, a.vehicleId, {
        excludeAssignmentId: assignmentId,
        before: tripStart,
      });
      const lastReturn = reading ? { endOdoKm: reading.km, endOdoAt: reading.at } : null;
      if (lastReturn?.endOdoKm != null && km < lastReturn.endOdoKm && !opts?.overrideNote) {
        const on = lastReturn.endOdoAt ? lastReturn.endOdoAt.toISOString().slice(0, 10) : 'an earlier trip';
        const reason = `Departure reading (${km.toLocaleString()} km) is below the last recorded return of ${a.vehicle.vehicleNo} (${lastReturn.endOdoKm.toLocaleString()} km on ${on}) — check the number, or correct that earlier entry first`;
        await this.recordRejectedCar(a, stage, km, reason, actor, photo, {
          belowLastReturn: true,
          lastReturnKm: lastReturn.endOdoKm,
          lastReturnDate: on,
          lastReturnSource: reading?.source,
          lastReturnRefId: reading?.refId ?? null,
          vehicleNo: a.vehicle.vehicleNo,
        });
        throw new BadRequestException(reason);
      }
      if (lastReturn?.endOdoKm != null && km > lastReturn.endOdoKm + CarsService.MAX_TRIP_KM) {
        const on = lastReturn.endOdoAt ? lastReturn.endOdoAt.toISOString().slice(0, 10) : 'an earlier trip';
        const reason = `Departure reading (${km.toLocaleString()} km) is more than ${CarsService.MAX_TRIP_KM} km above the last recorded return of ${a.vehicle.vehicleNo} (${lastReturn.endOdoKm.toLocaleString()} km on ${on}) — check the number or the vehicle`;
        await this.recordRejectedCar(a, stage, km, reason, actor, photo);
        throw new BadRequestException(reason);
      }
    }

    const existing = stage === 'READY' ? a.startOdoPhoto : a.endOdoPhoto;
    // A driver photo that is still armed (pendingOdoPhoto) IS the evidence for
    // this stage — e.g. his return number was rejected for being below the
    // departure, and Administration reads the true number off his photo and
    // records it here without asking him to send the same photo again.
    const pendingName =
      stage === a.pendingOdoStage && a.pendingOdoPhoto && CarsService.ODO_NAME.test(a.pendingOdoPhoto)
        ? a.pendingOdoPhoto
        : null;
    const pendingDirFile = pendingName ? path.join(this.odoRoot, 'odometer', 'pending', pendingName) : null;
    const legacyPendingFile = pendingName ? path.join(this.odoRoot, 'odometer', pendingName) : null;
    // legacy rows stored a rejected web photo in the root odometer/ folder
    const pendingFile =
      pendingDirFile && fs.existsSync(pendingDirFile)
        ? pendingDirFile
        : legacyPendingFile && fs.existsSync(legacyPendingFile)
          ? legacyPendingFile
          : null;
    const pendingPhoto =
      pendingFile
        ? { buffer: fs.readFileSync(pendingFile) }
        : undefined;
    // the number guard and the evidence photo on disk are the half a ferry leg
    // shares (odometer-capture.service.ts); its ack, audit and events stay here
    let stored: string | null;
    try {
      ({ stored } = await this.odo.capture({
      entity: 'assignment',
      stage,
      km,
      photo: photo ?? pendingPhoto,
      existing,
      // a shared trip's members point at the SAME file — never delete one that
      // another row still references
      stillUsed: () =>
        this.prisma.carAssignment.count({
          where: { OR: [{ startOdoPhoto: existing }, { endOdoPhoto: existing }] },
        }) as Promise<number>,
      // the departure picture sent again as the return (CAR-0007/0012) is
      // refused inside storePhoto before anything is written — the OTHER
      // stage's file on THIS row is the one it must not match
      otherPhoto: stage === 'READY' ? a.endOdoPhoto : a.startOdoPhoto,
      }));
    } catch (e) {
      const reason = (e as Error)?.message ?? '';
      if (reason === SAME_PHOTO_REASON) {
        await this.recordRejectedCar(a, stage, km, SAME_PHOTO_REASON, actor, photo ?? pendingPhoto);
      } else if (/^(That image is too small|The odometer photo|Photo too large)/.test(reason)) {
        // RC-14: a refused photo upload stays on the record too — the panel and
        // the audit trail must show why the admin's photo was not accepted.
        await this.recordRejectedCar(a, stage, km, reason, actor, photo ?? pendingPhoto);
      }
      throw e;
    }

    const now = new Date();
    // a successful reading for this stage replaces the armed/rejected capture —
    // clear the pending columns in the same write so the panel stops showing it
    const pendingMatchesStage = a.pendingOdoStage === stage;
    const fields = {
      ...(stage === 'READY'
        ? { startOdoKm: km, startOdoPhoto: stored, startOdoAt: now }
        : { endOdoKm: km, endOdoPhoto: stored, endOdoAt: now }),
      ...(pendingMatchesStage
        ? { pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null }
        : {}),
    };
    // Option (b): the reading and its car_trips mirror commit together, so the
    // trip table never lags the odometer columns. syncTripMirror is idempotent
    // and never invents a reading or re-opens a COMPLETED trip (correction path).
    await this.prisma.$transaction(async (tx) => {
      await tx.carAssignment.update({ where: { id: assignmentId }, data: fields });
      // A11 — one helper keeps car_trips and the canonical leg in step.
      await syncTripMirror(tx, assignmentId, stage, {
        actorId: actor.userId, actorName: actor.username,
        changeType: stage === 'READY' ? 'ODO_READY' : 'ODO_BACK',
      });
    });

    // the pending photo file is no longer named by the row once the reading is
    // saved — drop it after the row commits (legacy root files are left to sweep),
    // except a refused reading's kept photo: its audit row still shows it for 14 days
    if (pendingMatchesStage && pendingName) {
      try {
        if (!(await isCarRejectedPhotoEvidence(this.prisma, pendingName))) {
          fs.unlinkSync(path.join(this.odoRoot, 'odometer', 'pending', pendingName));
        }
      } catch {
        /* already gone or legacy root file — nothing to drop here */
      }
    }

    // The car's own odometer is what the usage card's "since service" position
    // and the dispatch guard (startMileage >= current odometer) read — and it was
    // only ever written by hand in the Fleet edit form, so every vehicle sat at
    // 0 km and service-due could never fire. An accepted reading IS the newest
    // truth for that car, so move it forward (never back: a corrected typo must
    // not roll the fleet's number below a later trip's reading).
    try {
      const next = Math.max(km, a.vehicle.currentMileage ?? 0);
      if (next !== (a.vehicle.currentMileage ?? 0)) {
        await this.prisma.vehicle.update({ where: { id: a.vehicleId }, data: { currentMileage: next } });
      }
    } catch {
      /* the reading itself already landed — the fleet number is best-effort */
    }

    // A shared ride is ONE physical trip booked twice: the same kilo (and the same
    // photo) belongs to every member. Without this the partner row sits at
    // "pending" for ever and the month's report looks like a lost reading.
    const sharedTripId = a.carRequest?.sharedTripId ?? null;
    if (sharedTripId) {
      const siblings = await this.prisma.carAssignment.findMany({
        where: {
          id: { not: assignmentId },
          vehicleId: a.vehicleId,
          carRequest: { sharedTripId },
          ...(stage === 'READY' ? { startOdoKm: null } : { endOdoKm: null }),
        },
        select: { id: true, requestId: true, driverBackAtOfficeAt: true },
      }).catch(() => []);
      for (const s of siblings) {
        await this.prisma.carAssignment.update({ where: { id: s.id }, data: fields }).catch(() => undefined);
        // option (b): every member keeps its own car_trips row (assignmentId is
        // unique) so no convoy partner is left looking "not started"
        await syncTripMirror(this.prisma, s.id, stage).catch(() => undefined);
        // The copied reading is proof the shared ride started / came back, so
        // stamp this partner's stage too: its assignment card and requesters must
        // match the saved leg card below. Never pass a desk userId here — the
        // desk finishKiloGate path finalizes cards without requireExistingCard and
        // would send an unsolicited final card to a partner that has none.
        const tgAny: any = this.telegram;
        if (typeof tgAny?.finishKiloGate === 'function') {
          await tgAny.finishKiloGate(s.id, stage, { username: actor.username }).catch(() => undefined);
        }
        // a partner whose Back-at-Office already stamped but whose reading came
        // late needs the same close as the own row (see below)
        if (stage === 'BACK' && s.driverBackAtOfficeAt) {
          await this.telegram.completeAfterReturn(s.requestId).catch(() => undefined);
        }
        // Plan §16.7 — the partner got the same reading, so resolve its clean leg
        // card/inputs/reminders too (only cards it already has; never a new card).
        if (typeof tgAny?.syncLegCardsAfterCapture === 'function') {
          await tgAny.syncLegCardsAfterCapture(s.id, stage, km, { requireExistingCard: true }).catch(() => undefined);
        }
        this.push(s.requestId); // a convoy member's panel shows the same reading
      }
    }

    // 🛣️ The kilo IS the proof — recording it (AMS OdometerBox, or the driver's
    // Telegram capture through this same path) moves the stage exactly as the
    // driver's confirm card does: Ready starts the trip, Back at office frees the
    // car and closes the request. Idempotent, so a reading added after the tap
    // never moves a stamp that already happened, and a departure reading entered
    // after the car came back never stamps a Ready later than the return.
    let stamped: 'READY' | 'BACK' | null = null;
    if (stage === 'READY' && !a.driverArrivedAt && !a.driverBackAtOfficeAt) stamped = 'READY';
    else if (stage === 'BACK' && !a.driverBackAtOfficeAt) stamped = 'BACK';
    if (stamped) {
      try {
        await this.telegram.finishKiloGate(assignmentId, stage, {
          ...(actor.userId ? { userId: actor.userId } : {}),
          username: actor.username,
        });
      } catch {
        // the reading is already saved — a notification hiccup must not undo it
        stamped = null;
      }
    }

    // The reading can arrive AFTER the driver's "Back at Office" was already
    // stamped (a manual override by Administration, or a Telegram photo that
    // came late). Then the kilo gate above is skipped — the stamp already
    // exists — and the one step that closes the request never runs: the mirror
    // closes the trip row while the document stays IN_PROGRESS with
    // releasedAt null for ever (CAR-202612-0021, CAR-202612-0029). The stamp is
    // proof of the return, so let the same auto-complete decide; it still
    // refuses an open STARTED trip and a request that is already closed.
    if (stage === 'BACK' && a.driverBackAtOfficeAt) {
      try {
        await this.telegram.completeAfterReturn(a.requestId);
      } catch {
        // the reading is saved — a close hiccup must not undo it
      }
    }

    // Plan §16.7 — an Administration desk capture finalizes the driver's clean
    // leg card (final Start/End card only, tracked inputs/reminders cleaned).
    // The Telegram driver path runs its own finalize after captureOdometer().
    if (actor?.userId && typeof (this.telegram as any)?.syncLegCardsAfterCapture === 'function') {
      await (this.telegram as any).syncLegCardsAfterCapture(assignmentId, stage, km).catch(() => undefined);
    }

    const who = actor.userId ? { userId: actor.userId, username: actor.username } : { username: actor.username };
    await this.audit.log({
      ...who,
      action: 'CAR_ODOMETER_RECORDED',
      module: 'CARS',
      recordId: a.requestId,
      newValue: {
        stage, km,
        previousKm: previousKm ?? undefined,
        photo: !!stored, replaced: existing === stored ? undefined : existing ?? undefined, stamped, docNumber: a.request.docNumber,
      },
    });
    if (opts?.overrideNote) {
      await this.audit.log({
        ...who,
        action: 'CAR_ODOMETER_OVERRIDE',
        module: 'CARS',
        recordId: a.requestId,
        severity: 'WARNING',
        newValue: { stage, km, note: opts.overrideNote, belowLastReturn: true, photo: !!stored },
      } as never).catch(() => undefined);
      const driver = await this.prisma.driver
        .findUnique({ where: { id: a.driverId ?? '' }, select: { telegramChatId: true } })
        .catch(() => null);
      if (driver?.telegramChatId && typeof (this.telegram as any)?.sendRaw === 'function') {
        await (this.telegram as any)
          .sendRaw(driver.telegramChatId, `✅ Administration က သင့် စထွက် odometer ဂဏန်း ${km.toLocaleString()} km ကို မှတ်တမ်းတင်လိုက်ပါပြီ — ${opts.overrideNote}`)
          .catch(() => undefined);
      }
    }

    // 🛣️ OCR shadow check (docs/ODOMETER_OCR_PLAN.md): the reader never decides,
    // but the audit trail now says whether the typed number matched the photo.
    // That is how shadow mode measures accuracy before a driver ever sees a
    // mismatch card — no behaviour change, one extra audit line.
    if (a.odoReadKm != null) {
      const matched = a.odoReadKm === km;
      await this.prisma.carAssignment
        .update({ where: { id: assignmentId }, data: { odoCheckedAt: matched ? new Date() : null } })
        .catch(() => undefined);
      await this.audit
        .log({
          ...who,
          action: 'CAR_ODOMETER_OCR_CHECK',
          module: 'CARS',
          recordId: a.requestId,
          newValue: { readKm: a.odoReadKm, typedKm: km, stage, matched, mode: 'shadow' } as never,
        })
        .catch(() => undefined);
    }
    // the stamp above can open (READY) or close (BACK) the document, so both layers repaint
    this.push(a.requestId);

    const usageKm =
      stage === 'BACK' && a.startOdoKm != null ? km - a.startOdoKm : a.endOdoKm != null && a.startOdoKm != null ? a.endOdoKm - a.startOdoKm : null;
    return {
      assignmentId,
      stage,
      km,
      stamped,
      usageKm,
      startOdoKm: stage === 'READY' ? km : a.startOdoKm,
      endOdoKm: stage === 'BACK' ? km : a.endOdoKm,
    };
  }

  /**
   * A reading the guards refused is kept like the driver's Telegram refusal
   * already is: the CAR_ODOMETER_REJECTED audit row Car Trip Details reads,
   * plus the refused photo as the armed pending photo (14 days) so
   * Administration can read the true number off it and record that instead.
   * Best-effort: evidence must never mask the refusal itself.
   */
  private async recordRejectedCar(
    a: { id: string; requestId: string; pendingOdoStage?: string | null; pendingOdoPhoto?: string | null },
    stage: 'READY' | 'BACK',
    km: number,
    reason: string,
    actor: { userId?: string; username: string },
    photo: { buffer: Buffer; size?: number } | undefined,
    meta?: {
      belowLastReturn?: boolean;
      lastReturnKm?: number;
      lastReturnDate?: string;
      lastReturnSource?: string;
      lastReturnRefId?: string | null;
      vehicleNo?: string;
    },
  ) {
    try {
      const existingPending =
        a.pendingOdoStage === stage && a.pendingOdoPhoto && CarsService.ODO_NAME.test(a.pendingOdoPhoto)
          ? a.pendingOdoPhoto
          : null;
      // the PENDING route/reuse read odometer/pending/ — store the refused
      // photo in the same folder the Telegram pending capture uses
      const name = photo?.buffer?.length ? await this.odo.storeRejectedPhoto('assignment', photo, true) : null;
      if (name) {
        await this.prisma.carAssignment.update({
          where: { id: a.id },
          data: { pendingOdoStage: stage, pendingOdoPhoto: name, pendingOdoKm: km, pendingOdoAt: new Date() },
        }).catch(() => undefined);
        await syncLegForAssignment(this.prisma, a.id, {}).catch(() => undefined);
      }
      const photoName = name ?? existingPending;
      // the Telegram driver's own refusal is audited in recordOdoReading (with
      // his Burmese reply) — a second row here would double the trip-log warning
      if (actor.username !== 'driver-telegram') {
        await this.audit.log({
          ...(actor.userId ? { userId: actor.userId } : {}),
          username: actor.username,
          action: 'CAR_ODOMETER_REJECTED',
          module: 'CARS',
          recordId: a.requestId,
          severity: 'WARNING',
          newValue: { stage, km, reason, via: 'web', ...(meta ?? {}), ...(photoName ? { photoName } : {}) },
        } as never).catch(() => undefined);
      }
    } catch {
      /* the refusal itself already has the driver's attention */
    }
    if (meta?.belowLastReturn) {
      await this.alertAdminsBelowReturn(a.requestId, stage, km, reason, meta).catch(() => undefined);
    }
  }

  /** RC-9: alert Administration when a departure reading is refused below the last return. */
  private async alertAdminsBelowReturn(
    requestId: string,
    stage: 'READY' | 'BACK',
    km: number,
    reason: string,
    meta: { lastReturnKm?: number; lastReturnDate?: string; vehicleNo?: string },
  ) {
    if (!this.notifications || !this.permissions || typeof this.permissions.usersWithPermissions !== 'function') return;
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']).catch(() => [] as string[]);
    if (!adminIds.length) return;
    const car = await this.prisma.carAssignment
      .findFirst({
        where: { requestId },
        orderBy: { assignedAt: 'desc' },
        select: { driver: { select: { name: true } }, vehicle: { select: { vehicleNo: true } } },
      })
      .catch(() => null);
    const vehicleNo = meta.vehicleNo ?? car?.vehicle?.vehicleNo ?? '-';
    const driver = car?.driver?.name ?? 'Driver';
    await this.notifications.notifyMany(adminIds, {
      type: 'CAR_ODO_SUPERSEDED',
      title: `Odometer refused — ${stage === 'READY' ? 'departure' : 'return'} ${km.toLocaleString()} km is below last return (${vehicleNo})`,
      body:
        `${driver} · ${vehicleNo}: ${reason}. ` +
        `Last return: ${meta.lastReturnKm != null ? meta.lastReturnKm.toLocaleString() + ' km' : '-'} on ${meta.lastReturnDate ?? '-'}. ` +
        'Open the request to correct the earlier return or override this reading. The driver can send a corrected number at any time.',
      link: `/requests/${requestId}`,
      requestId,
    }).catch(() => undefined);
  }

  /**
   * RC-9 one-click desk recovery: accept the refused departure reading when the
   * earlier return was the mistake. Requires a note; only bypasses the
   * below-last-return guard and writes CAR_ODOMETER_OVERRIDE.
   */
  async overrideOdometer(
    assignmentId: string,
    data: { stage?: string; note?: string },
    actor: { userId?: string; username: string },
  ) {
    const stage = data.stage === 'READY' ? 'READY' : data.stage === 'BACK' ? 'BACK' : null;
    if (stage !== 'READY') throw new BadRequestException('Only a refused departure (READY) reading can be overridden');
    const note = (data.note ?? '').trim();
    if (note.length < 2) throw new BadRequestException('An override needs a short note');
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { id: true, requestId: true, startOdoKm: true, pendingOdoStage: true, pendingOdoKm: true, pendingOdoPhoto: true },
    });
    if (!a) throw new NotFoundException('Assignment not found');
    if (a.startOdoKm != null) throw new ConflictException('A departure reading is already recorded');
    const rej = await this.prisma.auditLog.findFirst({
      where: { recordId: a.requestId, action: 'CAR_ODOMETER_REJECTED' },
      orderBy: { createdAt: 'desc' },
      select: { newValue: true, createdAt: true },
    });
    const v = (rej?.newValue ?? {}) as { stage?: unknown; km?: unknown; reason?: unknown };
    if (!rej || v.stage !== 'READY' || typeof v.km !== 'number' || !/below the last recorded return/i.test(String(v.reason ?? ''))) {
      throw new BadRequestException('This trip has no below-last-return departure refusal to override');
    }
    let km = v.km;
    if (a.pendingOdoStage === 'READY' && a.pendingOdoKm != null) km = a.pendingOdoKm;
    const result = await this.captureOdometer(assignmentId, { stage: 'READY', km }, undefined, actor, { overrideNote: note });
    return result;
  }

  /** The odometer photo of one stage — same access rule as the request panel. */
  async odometerPhoto(assignmentId: string, stage: string, actor: Actor) {
    const a = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: { requestId: true, startOdoPhoto: true, endOdoPhoto: true },
    });
    if (!a) throw new NotFoundException('Assignment not found');
    // Anyone allowed to open the request may see its evidence photos.
    await this.findByRequest(a.requestId, actor);
    // PENDING: the driver's sent-but-not-saved photo (his number was rejected, or
    // he has not typed it yet) — Administration reads the true number off it.
    // REJECTED_<auditId>: one refusal's kept photo from the audit row (stable even
    // after a newer rejection replaces the pending photo).
    let name: string | null = null;
    let filePath: string | null = null;
    const rejectedMatch = /^REJECTED_([0-9a-fA-F-]{36})$/.exec(stage);
    if (rejectedMatch) {
      const row = await this.prisma.auditLog.findFirst({
        where: {
          id: rejectedMatch[1],
          recordId: a.requestId,
          action: 'CAR_ODOMETER_REJECTED',
        },
        select: { newValue: true },
      });
      const v = (row?.newValue ?? {}) as { photoName?: unknown };
      name = typeof v.photoName === 'string' && CarsService.ODO_NAME.test(v.photoName) ? v.photoName : null;
      if (!name) throw new NotFoundException('No photo for that stage');
      const pendingPath = path.join(this.odoRoot, 'odometer', 'pending', name);
      filePath = fs.existsSync(pendingPath) ? pendingPath : path.join(this.odoRoot, 'odometer', name);
    } else if (stage === 'PENDING') {
      const row = await this.prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { pendingOdoPhoto: true },
      });
      name = row?.pendingOdoPhoto ?? null;
      if (!name || !CarsService.ODO_NAME.test(name)) throw new NotFoundException('No pending photo for that stage');
      const pendingPath = path.join(this.odoRoot, 'odometer', 'pending', name);
      // legacy rows stored the rejected web photo in odometer/ itself
      filePath = fs.existsSync(pendingPath) ? pendingPath : path.join(this.odoRoot, 'odometer', name);
    } else {
      name = stage === 'READY' ? a.startOdoPhoto : stage === 'BACK' ? a.endOdoPhoto : null;
      if (!name || !CarsService.ODO_NAME.test(name)) throw new NotFoundException('No photo for that stage');
      filePath = path.join(this.odoRoot, 'odometer', name);
    }
    if (!fs.existsSync(filePath)) throw new NotFoundException('The photo file is missing');
    const mime = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return { filePath, mime };
  }

  /** Plan §23 — old returning leg's odometer photo; same request access rule as the panel. */
  async legOdometerPhoto(legId: string, stage: string, actor: Actor) {
    const leg = await this.prisma.carTripLeg.findUnique({
      where: { id: legId },
      select: { requestId: true, startOdoPhoto: true, endOdoPhoto: true },
    });
    if (!leg) throw new NotFoundException('Old leg not found');
    await this.findByRequest(leg.requestId, actor);
    const name = stage === 'READY' ? leg.startOdoPhoto : stage === 'BACK' ? leg.endOdoPhoto : null;
    if (!name || !CarsService.ODO_NAME.test(name)) throw new NotFoundException('No photo for that stage');
    const filePath = path.join(this.odoRoot, 'odometer', name);
    if (!fs.existsSync(filePath)) throw new NotFoundException('The photo file is missing');
    const mime = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return { filePath, mime };
  }

  /**
   * The stored dashboard photo of one odometer stage, for the offline
   * seven-segment reader and its labelling queue. Permission is the caller's
   * business (the browser path below, `odometerPhoto()`, checks the request);
   * this is the plain "where is the file" lookup.
   */
  async odometerPhotoFile(assignmentId: string, stage: string) {
    const row = await this.prisma.carAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        startOdoPhoto: true,
        endOdoPhoto: true,
        startOdoKm: true,
        endOdoKm: true,
        vehicle: { select: { vehicleNo: true } },
      },
    });
    if (!row) return null;
    const name = stage === 'READY' ? row.startOdoPhoto : stage === 'BACK' ? row.endOdoPhoto : null;
    if (!name || !CarsService.ODO_NAME.test(name)) return null;
    const filePath = path.join(this.odoRoot, 'odometer', name);
    if (!fs.existsSync(filePath)) return null;
    return {
      filePath,
      vehicleNo: row.vehicle?.vehicleNo ?? null,
      typedKm: (stage === 'READY' ? row.startOdoKm : row.endOdoKm) ?? null,
    };
  }

  /** Yangon calendar month → UTC window (the office books in Asia/Yangon). */
  private monthBounds(y: number, mo: number) {
    if (mo < 1 || mo > 12) throw new BadRequestException('month must look like 2026-11');
    const start = new Date(Date.UTC(y, mo - 1, 1) - 6.5 * 3600 * 1000);
    const end = new Date(Date.UTC(mo === 12 ? y + 1 : y, mo === 12 ? 0 : mo, 1) - 6.5 * 3600 * 1000);
    return { start, end, label: `${y}-${String(mo).padStart(2, '0')}` };
  }

  private monthWindow(month?: string) {
    const m = /^(\d{4})-(\d{2})$/.exec((month ?? '').trim());
    const nowY = new Date(Date.now() + 6.5 * 3600 * 1000);
    const y = m ? Number(m[1]) : nowY.getUTCFullYear();
    const mo = m ? Number(m[2]) : nowY.getUTCMonth() + 1;
    return this.monthBounds(y, mo);
  }

  /** A vehicle is "expensive to run" this far above the fleet's MMK per km. */
  private static readonly FUEL_FLAG_RATIO = 1.3;
  /** …and only once it has actually driven this much in the period. */
  private static readonly FUEL_FLAG_MIN_KM = 50;

  /**
   * Monthly distance per vehicle, built from the odometer readings alone:
   * one trip = BACK reading − READY reading, a vehicle's month = the sum of its
   * completed trips in that month. Trips that opened but never closed in the
   * month are listed separately as "waiting for the return reading" so a gap is
   * visible instead of silently shrinking the total.
   */
  async vehicleUsage(month?: string) {
    const { start, end, label } = this.monthWindow(month);
    // Phase 7 (Q4/Q8/Q14): when the leg model is on, read the leg odometer
    // directly and count only ACTIVE odometer legs (SUPERSEDED/RELEASED are
    // skipped). Flag off keeps the assignment projection path unchanged.
    const useLeg = await legModelEnabled(this.prisma);
    const usageWhere = {
      OR: [
        // Bucket by the DAY THE TRIP RAN, not the day the number was keyed: a
        // reading entered later (the driver typed it at night, Administration
        // backfilled it a week on) belongs to its own month, not to the month
        // of the keying — which silently moved distance between months.
        { carRequest: { startDate: { gte: start, lt: end } } },
        // rows with no booking link fall back to the reading's own timestamp
        { carRequest: { is: null }, startOdoAt: { gte: start, lt: end } },
        { carRequest: { is: null }, endOdoAt: { gte: start, lt: end } },
      ],
    };
    const usageSelect = {
      id: true,
      vehicleId: true,
      startOdoKm: true,
      endOdoKm: true,
      startOdoAt: true,
      endOdoAt: true,
      startOdoPhoto: true,
      endOdoPhoto: true,
      driver: { select: { name: true } },
      vehicle: { select: { vehicleNo: true, brandModel: true, currentMileage: true, serviceIntervalKm: true, lastServiceKm: true } },
      request: { select: { id: true, docNumber: true } },
      carRequest: { select: { destination: true, startDate: true, sharedTripId: true } },
    };
    const rows: any[] = useLeg
      ? await this.prisma.carTripLeg.findMany({
          where: { ...usageWhere, odoStatus: 'ACTIVE' },
          select: { ...usageSelect, requestId: true, assignmentId: true },
          orderBy: [{ endOdoAt: 'asc' }, { startOdoAt: 'asc' }],
        })
      : await this.prisma.carAssignment.findMany({
          where: usageWhere,
          select: usageSelect,
          orderBy: [{ endOdoAt: 'asc' }, { startOdoAt: 'asc' }],
        });
    // Fuel bought for the vehicle in the same month — a distance is only useful
    // next to what it cost, so the report carries both and their ratio.
    const vehicleIds = [...new Set(rows.map((r) => r.vehicleId).filter((v): v is string => !!v))];
    const fuelByVehicle = new Map<string, number>();
    const fuelLitresByVehicle = new Map<string, number>();
    if (vehicleIds.length) {
      try {
        const fuelRows = await this.prisma.carExpense.findMany({
          where: { vehicleId: { in: vehicleIds }, type: 'FUEL', expenseDate: { gte: start, lt: end } },
          select: { vehicleId: true, amount: true, litres: true },
        });
        for (const f of fuelRows) {
          fuelByVehicle.set(f.vehicleId, (fuelByVehicle.get(f.vehicleId) ?? 0) + Number(f.amount));
          if (f.litres != null) fuelLitresByVehicle.set(f.vehicleId, (fuelLitresByVehicle.get(f.vehicleId) ?? 0) + Number(f.litres));
        }
      } catch {
        /* the report is still useful without the money column */
      }
    }

    type Trip = {
      assignmentId: string;
      /** the request document — the row links to its trip details page */
      requestId: string;
      docNumber: string;
      destination: string | null;
      startDate: Date | null;
      driverName: string | null;
      startOdoKm: number | null;
      endOdoKm: number | null;
      startOdoAt: Date | null;
      endOdoAt: Date | null;
      usageKm: number | null;
      hasPhoto: boolean;
      complete: boolean;
      /** part of a shared ride — one car, several bookings */
      shared: boolean;
      /** the partner booking of a shared ride: the distance is counted once */
      sharedDuplicate: boolean;
    };
    /** One driver-initiated ferry run in the month (P7) — already counted in totalKm. */
    type FerryRow = {
      id: string;
      vehicleNo: string;
      driverName: string | null;
      startOdoKm: number;
      endOdoKm: number;
      endedAt: Date | null;
      usageKm: number;
    };
    const byVehicle = new Map<string, {
      vehicleNo: string; brandModel: string | null; totalKm: number; tripCount: number;
      /** trips of this car in the month that still miss a reading (total is short by them) */
      pendingCount: number; trips: Trip[];
      /** P7: the part of totalKm that came from ferry trips (never a second total) */
      ferryKm: number; ferryTripCount: number; ferryTrips: FerryRow[];
      /** service position: distance driven since the last recorded service */
      serviceIntervalKm: number | null;
      lastServiceKm: number | null;
      currentMileage: number;
    }>();
    // Shared-ride dedupe is per booking request, not per leg: a replaced or
    // handed-over request can have several sequential legs (each leg's own
    // distance counts), while the partner booking of the same shared drive is
    // skipped.
    const countedShared = new Map<string, string>();
    for (const r of rows) {
      if (!r.vehicleId) continue;
      if (r.startOdoKm == null && r.endOdoKm == null) continue;
      const complete = r.startOdoKm != null && r.endOdoKm != null;
      // Invalid end < start reading: skip it like the trend report and parity SQL.
      if (complete && (r.endOdoKm as number) < (r.startOdoKm as number)) continue;
      const sharedTripId = r.carRequest?.sharedTripId ?? null;
      const owner = countedShared.get(sharedTripId ?? '');
      const rowOwner = r.requestId ?? r.id;
      // two bookings, one car, one physical drive: counting both would double the
      // month's distance, so the first booking of a shared group owns the number
      const duplicate = sharedTripId ? !!owner && owner !== rowOwner : false;
      if (sharedTripId && !owner) countedShared.set(sharedTripId, rowOwner);
      const usageKm = complete && !duplicate ? (r.endOdoKm as number) - (r.startOdoKm as number) : null;
      const g = byVehicle.get(r.vehicleId) ?? {
        vehicleNo: r.vehicle?.vehicleNo ?? '—',
        brandModel: r.vehicle?.brandModel ?? null,
        totalKm: 0,
        tripCount: 0,
        pendingCount: 0,
        trips: [] as Trip[],
        ferryKm: 0,
        ferryTripCount: 0,
        ferryTrips: [] as FerryRow[],
        serviceIntervalKm: r.vehicle?.serviceIntervalKm ?? null,
        lastServiceKm: r.vehicle?.lastServiceKm ?? null,
        currentMileage: r.vehicle?.currentMileage ?? 0,
      };
      g.trips.push({
        assignmentId: String(r.assignmentId ?? r.id),
        requestId: r.request.id,
        docNumber: r.request.docNumber,
        destination: r.carRequest?.destination ?? null,
        startDate: r.carRequest?.startDate ?? null,
        driverName: r.driver?.name ?? null,
        startOdoKm: r.startOdoKm,
        endOdoKm: r.endOdoKm,
        startOdoAt: r.startOdoAt,
        endOdoAt: r.endOdoAt,
        usageKm,
        hasPhoto: !!(r.startOdoPhoto || r.endOdoPhoto),
        complete,
        shared: !!sharedTripId,
        sharedDuplicate: duplicate,
      });
      if (usageKm != null) {
        g.totalKm += usageKm;
        g.tripCount += 1;
      } else if (!duplicate) {
        // the month's total is short by this trip: the card says how many are
        // waiting instead of letting a small number look complete
        g.pendingCount += 1;
      }
      byVehicle.set(r.vehicleId, g);
    }

    // P7 — a driver-initiated ferry run is distance too. CLOSED trips only: an open
    // trip has no return reading yet, and a guessed distance would put a wrong
    // number in a report people budget from. Same window rule as an assignment
    // (the day the trip ran), so neither source can be counted twice (R26).
    const ferryRows = await this.prisma.ferryTrip.findMany({
      where: {
        status: 'CLOSED',
        startedAt: { gte: start, lt: end },
        startOdoKm: { not: null },
        endOdoKm: { not: null },
      },
      select: {
        id: true,
        vehicleId: true,
        startOdoKm: true,
        endOdoKm: true,
        endedAt: true,
        driver: { select: { name: true } },
        vehicle: { select: { vehicleNo: true, brandModel: true, currentMileage: true, serviceIntervalKm: true, lastServiceKm: true } },
      },
    });
    for (const f of ferryRows) {
      if (f.startOdoKm == null || f.endOdoKm == null) continue;
      const usageKm = f.endOdoKm - f.startOdoKm;
      const g = byVehicle.get(f.vehicleId) ?? {
        vehicleNo: f.vehicle?.vehicleNo ?? '—',
        brandModel: f.vehicle?.brandModel ?? null,
        totalKm: 0,
        tripCount: 0,
        pendingCount: 0,
        trips: [] as Trip[],
        ferryKm: 0,
        ferryTripCount: 0,
        ferryTrips: [] as FerryRow[],
        serviceIntervalKm: f.vehicle?.serviceIntervalKm ?? null,
        lastServiceKm: f.vehicle?.lastServiceKm ?? null,
        currentMileage: f.vehicle?.currentMileage ?? 0,
      };
      g.ferryTrips.push({
        id: f.id,
        vehicleNo: g.vehicleNo,
        driverName: f.driver?.name ?? null,
        startOdoKm: f.startOdoKm,
        endOdoKm: f.endOdoKm,
        endedAt: f.endedAt,
        usageKm,
      });
      g.ferryKm += usageKm;
      g.ferryTripCount += 1;
      g.totalKm += usageKm;
      g.tripCount += 1;
      byVehicle.set(f.vehicleId, g);
    }

    const vehicles = [...byVehicle.entries()]
      .map(([vehicleId, g]) => {
        const fuelCost = Math.round((fuelByVehicle.get(vehicleId) ?? 0) * 100) / 100;
        const fuelLitres = Math.round((fuelLitresByVehicle.get(vehicleId) ?? 0) * 100) / 100;
        const sinceServiceKm = g.lastServiceKm != null ? Math.max(0, g.currentMileage - g.lastServiceKm) : null;
        return {
          vehicleId,
          ...g,
          fuelCost,
          fuelLitres,
          fuelPricePerLitre: fuelLitres > 0 && fuelCost > 0 ? Math.round((fuelCost / fuelLitres) * 100) / 100 : null,
          fuelCostPerKm: g.totalKm > 0 && fuelCost > 0 ? Math.round((fuelCost / g.totalKm) * 100) / 100 : null,
          sinceServiceKm,
          serviceDue: !!(g.serviceIntervalKm && g.serviceIntervalKm > 0 && sinceServiceKm != null && sinceServiceKm >= g.serviceIntervalKm),
        };
      })
      .sort((a, b) => a.vehicleNo.localeCompare(b.vehicleNo));
    const pendingCount = vehicles.reduce((n, v) => n + v.trips.filter((t) => !t.complete).length, 0);
    return {
      month: label,
      from: start,
      to: end,
      grandTotalKm: vehicles.reduce((n, v) => n + v.totalKm, 0),
      grandTotalFuel: Math.round(vehicles.reduce((n, v) => n + v.fuelCost, 0) * 100) / 100,
      grandTotalFuelLitres: Math.round(vehicles.reduce((n, v) => n + v.fuelLitres, 0) * 100) / 100,
      tripCount: vehicles.reduce((n, v) => n + v.tripCount, 0),
      pendingCount,
      vehicles,
    };
  }

  /**
   * CSV of the monthly usage report: one row per trip (departure → return, with
   * the distance) followed by a subtotal per vehicle and the fleet total. Trips
   * with a missing reading are exported as PENDING instead of being dropped, so
   * the spreadsheet shows the same gap the screen does. Excel needs the BOM and
   * CRLF to open UTF-8 in one piece. Text starting with = + - @ gets a leading
   * single quote so spreadsheet apps do not run it as a formula.
   */
  async vehicleUsageCsv(month?: string) {
    const r = await this.vehicleUsage(month);
    const day = (d: Date | null) =>
      d ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yangon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d) : '';
    const km = (n: number | null) => (n == null ? '' : String(n));
    const lines: string[] = [
      ['Vehicle', 'Brand/Model', 'Doc No.', 'Trip date', 'Destination', 'Driver', 'Departure km', 'Return km', 'Distance km', 'Status', 'Fuel cost (MMK)', 'Fuel litres', 'Price per litre', 'Fuel per km', 'Source']
        .map(csvEsc)
        .join(','),
    ];
    for (const v of r.vehicles) {
      for (const t of v.trips) {
        lines.push(
          [
            v.vehicleNo, v.brandModel ?? '', t.docNumber, day(t.startDate), t.destination ?? '', t.driverName ?? '',
            km(t.startOdoKm), km(t.endOdoKm), t.complete ? String(t.usageKm) : '', t.complete ? 'COMPLETE' : 'PENDING',
            '', '', '', '', 'assignment',
          ].map(csvEsc).join(','),
        );
      }
      // P7 — this car's ferry runs, one row each: the same kilometres the monthly
      // total now contains, tagged so the spreadsheet can tell the two apart
      for (const f of v.ferryTrips) {
        lines.push(
          [v.vehicleNo, v.brandModel ?? '', 'FERRY', day(f.endedAt), 'ferry', f.driverName ?? '',
            km(f.startOdoKm), km(f.endOdoKm), km(f.usageKm), 'COMPLETE', '', '', '', '', 'ferry']
            .map(csvEsc).join(','),
        );
      }
      lines.push(
        [v.vehicleNo, v.brandModel ?? '', 'SUBTOTAL', '', '', '', '', '', String(v.totalKm), `${v.tripCount} trip(s)`,
          v.fuelCost ? String(v.fuelCost) : '', v.fuelLitres ? String(v.fuelLitres) : '',
          v.fuelPricePerLitre != null ? String(v.fuelPricePerLitre) : '', v.fuelCostPerKm != null ? String(v.fuelCostPerKm) : '', '']
          .map(csvEsc).join(','),
      );
    }
    lines.push(
      ['ALL VEHICLES', '', 'TOTAL', '', '', '', '', '', String(r.grandTotalKm), `${r.tripCount} trip(s), ${r.pendingCount} pending`,
        String(r.grandTotalFuel), String(r.grandTotalFuelLitres),
        r.grandTotalFuelLitres > 0 ? String(Math.round((r.grandTotalFuel / r.grandTotalFuelLitres) * 100) / 100) : '',
        r.grandTotalKm > 0 && r.grandTotalFuel > 0 ? String(Math.round((r.grandTotalFuel / r.grandTotalKm) * 100) / 100) : '', '']
        .map(csvEsc).join(','),
    );
    return { filename: `vehicle-usage-${r.month}.csv`, csv: `\ufeff${lines.join('\r\n')}\r\n` };
  }


  /**
   * All-time usage per requester: how many car requests each person made, how
   * many were approved and completed, how many cars and trips they used and the
   * distance those trips drove. Paged (`page`, `limit`), sorted by distance.
   * A shared ride (one car, several bookings) adds its distance, car and trip
   * once — on the first booking of the group that has both odometer readings —
   * so the numbers never double and a booking without readings does not hide
   * the trip.
   * Ferry runs have no requester and are not part of this report.
   * Rows are cached for 45 s and re-checked against a cheap data version, so a
   * page flip or CSV export does not re-read the whole table.
   */
  private async requesterUsageRows(): Promise<RequesterUsageRow[]> {
    const version = await this.requesterUsageVersion();
    const cached = this.requesterUsageCache;
    if (cached && Date.now() - cached.at < CarsService.REQUESTER_USAGE_TTL_MS && cached.version === version) {
      return cached.rows;
    }
    const APPROVED = new Set(['APPROVED', 'IN_PROGRESS', 'COMPLETED', 'CLOSED']);
    const COMPLETED = new Set(['COMPLETED', 'CLOSED']);
    // Phase 7 (Q4/Q8/Q14): in leg mode read every ACTIVE-odometer leg of the
    // booking (each leg holds its own odometer).
    const useLeg = await legModelEnabled(this.prisma);
    const rows: any[] = await this.prisma.carRequest.findMany({
      select: {
        id: true,
        status: true,
        startDate: true,
        sharedTripId: true,
        request: {
          select: {
            requesterId: true,
            requester: { select: { fullName: true, username: true } },
            department: { select: { name: true } },
          },
        },
        ...(useLeg
          ? {
              tripLegs: {
                where: { odoStatus: 'ACTIVE' },
                select: { vehicleId: true, startOdoKm: true, endOdoKm: true },
                orderBy: [{ seq: 'asc' }],
              },
            }
          : { assignment: { select: { vehicleId: true, startOdoKm: true, endOdoKm: true } } }),
      },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    });
    const byRequester = new Map<string, {
      requesterId: string; name: string; username: string; department: string | null;
      requested: number; approved: number; completed: number;
      trips: number; km: number; vehicleIds: Set<string>;
    }>();
    const countedShared = new Map<string, string>();
    for (const r of rows) {
      const uid = r.request?.requesterId;
      if (!uid) continue;
      const g = byRequester.get(uid) ?? {
        requesterId: uid,
        name: r.request.requester?.fullName ?? r.request.requester?.username ?? '—',
        username: r.request.requester?.username ?? '',
        department: r.request.department?.name ?? null,
        requested: 0, approved: 0, completed: 0, trips: 0, km: 0, vehicleIds: new Set<string>(),
      };
      g.requested += 1;
      if (APPROVED.has(String(r.status))) g.approved += 1;
      if (COMPLETED.has(String(r.status))) g.completed += 1;
      const legs: any[] = useLeg
        ? (r.tripLegs ?? [])
        : (r.assignment ? [r.assignment] : []);
      const shared = r.sharedTripId ?? null;
      for (const a of legs) {
        if (!a || a.startOdoKm == null || a.endOdoKm == null) continue;
        // Invalid end < start reading: skip it like monthly usage and the trend report.
        if ((a.endOdoKm as number) < (a.startOdoKm as number)) continue;
        const owner = countedShared.get(shared ?? '');
        // one physical shared drive: the first booking with readings owns it,
        // but every sequential leg of that booking still adds its own distance
        const duplicate = shared ? !!owner && owner !== r.id : false;
        if (duplicate) continue;
        if (shared && !owner) countedShared.set(shared, r.id);
        g.km += a.endOdoKm - a.startOdoKm;
        g.trips += 1;
        if (a.vehicleId) g.vehicleIds.add(a.vehicleId);
      }
      byRequester.set(uid, g);
    }
    const computed = [...byRequester.values()]
      .map(({ vehicleIds, ...g }) => ({ ...g, vehicles: vehicleIds.size }))
      .sort((a, b) => b.km - a.km || b.requested - a.requested || a.name.localeCompare(b.name) || a.requesterId.localeCompare(b.requesterId));
    this.requesterUsageCache = { at: Date.now(), version, rows: computed };
    return computed;
  }

  /**
   * Cheap data version for the requester usage cache: row count + newest update
   * on car requests, and the odometer columns on assignments. New bookings,
   * status/date/shared-trip edits and odometer readings all change it. User
   * name or department edits are not covered; the 45 s TTL bounds that.
   */
  private async requesterUsageVersion() {
    const useLeg = await legModelEnabled(this.prisma);
    const odoSource = useLeg
      ? this.prisma.carTripLeg.aggregate({
          where: { odoStatus: 'ACTIVE' },
          _count: { _all: true },
          _max: { startOdoAt: true, endOdoAt: true, updatedAt: true },
          _sum: { startOdoKm: true, endOdoKm: true },
        })
      : this.prisma.carAssignment.aggregate({
          _count: { _all: true },
          _max: { startOdoAt: true, endOdoAt: true },
          _sum: { startOdoKm: true, endOdoKm: true },
        });
    const [req, asg] = await Promise.all([
      this.prisma.carRequest.aggregate({ _count: { _all: true }, _max: { updatedAt: true } }),
      odoSource,
    ]);
    const ms = (d: Date | null | undefined) => (d ? new Date(d).getTime() : 0);
    return [
      req._count._all, ms(req._max.updatedAt),
      asg._count._all, ms(asg._max.startOdoAt), ms(asg._max.endOdoAt),
      asg._sum.startOdoKm ?? 0, asg._sum.endOdoKm ?? 0,
      ms((asg._max as any).updatedAt),
    ].join(':');
  }

  /** One page of the all-time requester report (`?page=1&limit=20`). */
  async requesterUsage(page?: string | number, limit?: string | number) {
    const lim = Math.min(Math.max(Math.trunc(Number(limit)) || 20, 1), 100);
    const pg = Math.max(Math.trunc(Number(page)) || 1, 1);
    const all = await this.requesterUsageRows();
    const total = all.length;
    const totalPages = Math.max(1, Math.ceil(total / lim));
    const safePage = Math.min(pg, totalPages);
    const requesters = all.slice((safePage - 1) * lim, safePage * lim);
    return {
      page: safePage,
      limit: lim,
      total,
      totalPages,
      totals: {
        requested: all.reduce((n, r) => n + r.requested, 0),
        approved: all.reduce((n, r) => n + r.approved, 0),
        completed: all.reduce((n, r) => n + r.completed, 0),
        trips: all.reduce((n, r) => n + r.trips, 0),
        km: all.reduce((n, r) => n + r.km, 0),
      },
      requesters,
    };
  }

  /** The whole requester report as CSV (all pages, same numbers as the screen). */
  async requesterUsageCsv() {
    const all = await this.requesterUsageRows();
    const lines: string[] = [
      ['Requester', 'Username', 'Department', 'Requested', 'Approved', 'Completed', 'Vehicles', 'Trips', 'Distance km']
        .map(csvEsc).join(','),
    ];
    for (const r of all) {
      lines.push(
        [r.name, r.username, r.department ?? '', r.requested, r.approved, r.completed, r.vehicles, r.trips, r.km]
          .map(csvEsc).join(','),
      );
    }
    lines.push(
      ['TOTAL', '', '', all.reduce((n, r) => n + r.requested, 0), all.reduce((n, r) => n + r.approved, 0),
        all.reduce((n, r) => n + r.completed, 0), '', '', all.reduce((n, r) => n + r.km, 0)]
        .map(csvEsc).join(','),
    );
    return { filename: 'requester-usage.csv', csv: `\ufeff${lines.join('\r\n')}\r\n` };
  }

  /**
   * Monthly distance history per vehicle (last `months` months ending at the
   * selected one) with the fuel spent in each month. The Usage tab draws the
   * trend from this and flags a vehicle whose MMK per km runs well above the
   * fleet's — the usual signature of a fuel-card problem or a leak.
   */
  async vehicleUsageTrend(month?: string, months = 6) {
    const anchor = this.monthWindow(month);
    const [ay, am] = anchor.label.split('-').map(Number);
    const count = Math.min(Math.max(Math.trunc(Number(months)) || 6, 2), 12);
    const windows: Array<{ label: string; start: Date; end: Date }> = [];
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(ay, am - 1 - i, 1));
      windows.push(this.monthBounds(d.getUTCFullYear(), d.getUTCMonth() + 1));
    }
    const from = windows[0].start;
    const to = windows[windows.length - 1].end;

    // Phase 7 (Q4/Q8/Q14): leg mode reads each ACTIVE-odometer leg's readings;
    // flag off keeps the assignment projection path.
    const useLeg = await legModelEnabled(this.prisma);
    const trendWhere = {
      startOdoKm: { not: null },
      endOdoKm: { not: null },
      // same month rule as the report: the month the trip ran, not the month
      // the number was keyed in
      OR: [
        { carRequest: { startDate: { gte: from, lt: to } } },
        { carRequest: { is: null }, endOdoAt: { gte: from, lt: to } },
      ],
    };
    const trendSelect = {
      vehicleId: true,
      startOdoKm: true,
      endOdoKm: true,
      endOdoAt: true,
      vehicle: { select: { vehicleNo: true, brandModel: true } },
      carRequest: { select: { sharedTripId: true, startDate: true } },
    };
    const rows: any[] = useLeg
      ? await this.prisma.carTripLeg.findMany({
          where: { ...trendWhere, odoStatus: 'ACTIVE' },
          select: { ...trendSelect, requestId: true },
        })
      : await this.prisma.carAssignment.findMany({
          where: trendWhere,
          select: { ...trendSelect, requestId: true },
        });
    // P7 — CLOSED ferry runs belong in the trend too, bucketed by the day the
    // trip ran (startedAt), the same rule as the monthly report, so the trend
    // line and the month's total show the same kilometres.
    const ferryRows = await (async () => {
      try {
        return await this.prisma.ferryTrip.findMany({
          where: {
            status: 'CLOSED',
            startedAt: { gte: from, lt: to },
            startOdoKm: { not: null },
            endOdoKm: { not: null },
          },
          select: {
            vehicleId: true,
            startOdoKm: true,
            endOdoKm: true,
            startedAt: true,
            vehicle: { select: { vehicleNo: true, brandModel: true } },
          },
        });
      } catch {
        return [] as Array<{ vehicleId: string; startOdoKm: number | null; endOdoKm: number | null; startedAt: Date | null; vehicle: { vehicleNo: string; brandModel: string | null } | null }>;
      }
    })();
    const fuelRows = await (async () => {
      try {
        return await this.prisma.carExpense.findMany({
          where: { type: 'FUEL', expenseDate: { gte: from, lt: to } },
          select: { vehicleId: true, amount: true, expenseDate: true },
        });
      } catch {
        return [] as Array<{ vehicleId: string; amount: unknown; expenseDate: Date }>;
      }
    })();

    const monthKey = (d: Date) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yangon', year: 'numeric', month: '2-digit' }).format(d);
    const km = new Map<string, Map<string, number>>();
    const fuel = new Map<string, Map<string, number>>();
    const meta = new Map<string, { vehicleNo: string; brandModel: string | null }>();
    const sharedSeen = new Map<string, string>();
    const bump = (store: Map<string, Map<string, number>>, vehicleId: string, key: string, value: number) => {
      const m = store.get(vehicleId) ?? new Map<string, number>();
      m.set(key, (m.get(key) ?? 0) + value);
      store.set(vehicleId, m);
    };
    for (const r of rows) {
      const when = r.carRequest?.startDate ?? r.endOdoAt;
      if (!r.vehicleId || !when) continue;
      const key = monthKey(when);
      const group = r.carRequest?.sharedTripId ?? null;
      if (group) {
        const gk = `${group}:${key}`;
        const owner = sharedSeen.get(gk);
        const rowOwner = r.requestId ?? r.id;
        // skip only the partner booking; several sequential legs of the owning
        // booking each count their own distance
        if (owner && owner !== rowOwner) continue;
        if (!owner) sharedSeen.set(gk, rowOwner);
      }
      const distance = (r.endOdoKm as number) - (r.startOdoKm as number);
      if (!Number.isFinite(distance) || distance < 0) continue;
      bump(km, r.vehicleId, key, distance);
      if (r.vehicle) meta.set(r.vehicleId, { vehicleNo: r.vehicle.vehicleNo, brandModel: r.vehicle.brandModel ?? null });
    }
    for (const f of ferryRows) {
      if (!f.vehicleId || !f.startedAt || f.startOdoKm == null || f.endOdoKm == null) continue;
      const distance = f.endOdoKm - f.startOdoKm;
      if (!Number.isFinite(distance) || distance < 0) continue;
      bump(km, f.vehicleId, monthKey(f.startedAt), distance);
      if (f.vehicle) meta.set(f.vehicleId, { vehicleNo: f.vehicle.vehicleNo, brandModel: f.vehicle.brandModel ?? null });
    }
    for (const f of fuelRows) {
      if (!f.vehicleId || !f.expenseDate) continue;
      bump(fuel, f.vehicleId, monthKey(f.expenseDate), Number(f.amount));
    }

    const labels = windows.map((w) => w.label);
    const vehicleIds = [...new Set([...km.keys(), ...fuel.keys()])];
    const vehicles = vehicleIds.map((vehicleId) => {
      const series = labels.map((label) => {
        const totalKm = km.get(vehicleId)?.get(label) ?? 0;
        const fuelCost = Math.round((fuel.get(vehicleId)?.get(label) ?? 0) * 100) / 100;
        return { month: label, totalKm, fuelCost, fuelPerKm: totalKm > 0 && fuelCost > 0 ? Math.round((fuelCost / totalKm) * 100) / 100 : null };
      });
      const totalKm = series.reduce((n, s) => n + s.totalKm, 0);
      const fuelCost = Math.round(series.reduce((n, s) => n + s.fuelCost, 0) * 100) / 100;
      return {
        vehicleId,
        vehicleNo: meta.get(vehicleId)?.vehicleNo ?? '—',
        brandModel: meta.get(vehicleId)?.brandModel ?? null,
        series,
        totalKm,
        fuelCost,
        fuelPerKm: totalKm > 0 && fuelCost > 0 ? Math.round((fuelCost / totalKm) * 100) / 100 : null,
      };
    });

    const fleetKm = vehicles.reduce((n, v) => n + v.totalKm, 0);
    const fleetFuel = vehicles.reduce((n, v) => n + v.fuelCost, 0);
    const fleetFuelPerKm = fleetKm > 0 && fleetFuel > 0 ? Math.round((fleetFuel / fleetKm) * 100) / 100 : null;
    const out = vehicles
      .map((v) => ({
        ...v,
        flagged:
          !!v.fuelPerKm && !!fleetFuelPerKm &&
          v.totalKm >= CarsService.FUEL_FLAG_MIN_KM &&
          v.fuelPerKm > fleetFuelPerKm * CarsService.FUEL_FLAG_RATIO,
      }))
      .sort((a, b) => a.vehicleNo.localeCompare(b.vehicleNo));

    return { months: labels, fleetFuelPerKm, vehicles: out };
  }

  /** Combined "Back at Office — BOTH trips" for a shared pair (Administration override; mirrors manualAck). */
  async combinedBack(requestId: string, actor: Actor) {
    const a = await this.prisma.carAssignment.findUnique({ where: { requestId } });
    if (!a) throw new NotFoundException('Assignment not found');
    const results = await this.telegram.combinedBackAtOffice(a.id, { userId: actor.userId, username: actor.username });
    const done = results.filter((r) => r.done).length;
    return { done, results, freedVehicleId: a.vehicleId };
  }

  /**
   * Department managers allowed to ack a car request: every DEPARTMENT_HEAD
   * (or users.manage holder) of ANY department the requester's employee belongs
   * to — one employee can head several departments. SYSTEM_ADMIN always passes.
   */
  async managerAckUserIds(requestId: string): Promise<string[]> {
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { requester: { select: { employee: { select: { departmentId: true, headedDepartments: { select: { id: true } } } } } } },
    });
    const employee = doc?.requester?.employee;
    if (!employee) return [];
    // departments the requester belongs to + departments they head (either counts)
    const deptIds = [...new Set([employee.departmentId, ...employee.headedDepartments.map((d) => d.id)].filter(Boolean) as string[])];
    if (deptIds.length === 0) return [];
    const ids = new Set<string>();
    if (this.heads) {
      // the same resolver approvals use: department head, parent department
      // head, then branch head
      for (const id of deptIds) for (const userId of await this.heads.headUserIds(id)) ids.add(userId);
    } else {
      const heads = await this.prisma.userRole.findMany({
        where: {
          role: { name: 'DEPARTMENT_HEAD' },
          user: { status: 'ACTIVE', employee: { OR: [{ departmentId: { in: deptIds } }, { headedDepartments: { some: { id: { in: deptIds } } } }] } },
        },
        select: { userId: true },
      });
      for (const h of heads) ids.add(h.userId);
    }
    // "Manager" is the MANAGEMENT role, and a manager does not always head the
    // department. A manager sitting IN the requester's department gives the same
    // FYI ack, scoped to that department: no new permission, and approval routing
    // (DepartmentHeadsService) is untouched — that stays head-only.
    const managers = await this.prisma.userRole.findMany({
      where: {
        role: { name: { in: ['MANAGEMENT', 'DEPARTMENT_HEAD'] } },
        user: {
          status: 'ACTIVE',
          employee: { OR: [{ departmentId: { in: deptIds } }, { headedDepartments: { some: { id: { in: deptIds } } } }] },
        },
      },
      select: { userId: true },
    });
    for (const m of managers) ids.add(m.userId);
    return [...ids];
  }

  /**
   * Everyone the request page must OPEN for: the org-tree managers of the
   * requester plus every holder of cars.manager-ack. A manager with no Employee
   * row has no tree scope, so the grant is the only way in — and the ack button
   * is useless if the page itself answers "No access".
   */
  async managerAckViewerIds(requestId: string): Promise<string[]> {
    const ids = new Set(await this.managerAckUserIds(requestId).catch(() => [] as string[]));
    try {
      const holders = await this.prisma.userRole.findMany({
        where: {
          role: { permissions: { some: { permission: { code: 'cars.manager-ack' } } } },
          user: { status: 'ACTIVE' },
        },
        select: { userId: true },
      });
      for (const h of holders) ids.add(h.userId);
    } catch {
      // a failed lookup must neither widen nor block access
    }
    return [...ids];
  }

  /**
   * OPTIONAL manager acknowledgement of a car request — pure FYI for the
   * department manager, never blocks the workflow or the assignment.
   */
  async managerAck(requestId: string, actor: Actor) {
    const allowed = await this.managerAckUserIds(requestId);
    const isSuper = await this.prisma.userRole.findFirst({ where: { userId: actor.userId, role: { name: 'SYSTEM_ADMIN' } } });
    // cars.manager-ack is the explicit grant for a manager the org tree cannot
    // place (no Employee row / no department) — the matrix decides who holds it
    const byPermission = await this.permissions.userHas(actor.userId, 'cars.manager-ack');
    if (!isSuper && !byPermission && !allowed.includes(actor.userId)) {
      throw new ForbiddenException('Only a department manager of the requester can acknowledge');
    }
    const car = await this.prisma.carRequest.findUnique({ where: { requestId } });
    if (!car) throw new NotFoundException('Car request not found');
    if (car.managerAckAt) throw new ConflictException('Already acknowledged');
    const updated = await this.prisma.carRequest.update({
      where: { requestId },
      data: { managerAckAt: new Date(), managerAckById: actor.userId },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_MANAGER_ACK', module: 'CARS', recordId: requestId,
    });
    return updated;
  }

  /** Pending manager acks — the requester's department(s) I manage (bell inbox helper). */
  async myPendingManagerAcks(userId: string) {
    // departments this manager heads, including every sub-department and
    // every department of a branch they head
    const scoped = this.heads ? await this.heads.headDepartmentIds(userId) : [];
    const employee = await this.prisma.employee.findFirst({ where: { userId }, select: { departmentId: true, headedDepartments: { select: { id: true } } } });
    if (!employee && scoped.length === 0) return [];
    const deptIds = [...new Set([
      ...scoped,
      ...(employee ? [employee.departmentId, ...employee.headedDepartments.map((d) => d.id)] : []),
    ].filter(Boolean) as string[])];
    if (deptIds.length === 0) return [];
    return this.prisma.requestDocument.findMany({
      where: {
        docType: 'CAR_REQUEST',
        status: { in: ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] },
        carRequest: { managerAckAt: null },
        OR: [
          { requester: { employee: { departmentId: { in: deptIds } } } },
          { requester: { employee: { headedDepartments: { some: { id: { in: deptIds } } } } } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        id: true, docNumber: true, title: true, status: true, createdAt: true,
        requester: { select: { fullName: true } },
        department: { select: { name: true } },
        carRequest: { select: { destination: true, startDate: true, endDate: true, managerAckAt: true } },
      },
    });
  }

  /** Release assignment (e.g. trip cancelled). */
  /**
   * Change the assigned vehicle/driver of a live assignment (fleet plan change).
   * Atomic: releases the previous assignment row state and re-writes it to the new
   * vehicle/driver (fresh ack cycle). The PREVIOUS driver gets a Telegram cancel
   * notice (their job is off), the NEW driver gets the full route message, and the
   * requester is told who is coming instead. A started trip blocks the change.
   */
  async reassign(requestId: string, data: { vehicleId: string; driverId?: string; reason?: string; confirmSharedSplit?: boolean }, actor: Actor) {
    // Q6 — every vehicle/driver change needs a reason so the change log and
    // audit trail explain why the trip moved to another car or driver.
    const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
    if (!reason) throw new BadRequestException('reason is required to change the vehicle or driver');
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: {
        carRequest: { include: { assignment: { include: { trip: true, driver: true, vehicle: true, activeLeg: true } }, vehicle: true } },
      },
    });
    if (!request || !request.carRequest) throw new NotFoundException('Car request not found');
    const carReq = request.carRequest;
    const assignment = carReq.assignment;
    if (!assignment || assignment.releasedAt !== null) throw new NotFoundException('No active assignment to change — assign instead');
    if (request.status !== 'IN_PROGRESS') {
      throw new BadRequestException(`Only IN_PROGRESS assignments can be changed (current: ${request.status})`);
    }
    const driverChanged = (data.driverId ?? null) !== (assignment.driverId ?? null);
    const vehicleChanged = data.vehicleId !== assignment.vehicleId;
    const wasStarted = isAssignmentStarted(assignment);
    const oldMessageId = assignment.telegramMessageId;
    const oldLeg = (assignment as any).activeLeg ?? null;
    // Phase 6: preserve ETA/wait across Change vehicle/driver; the requester card
    // is refreshed after the change (new card only when the ETA changed).
    const previousEta = assignment.estimatedReturnAt ?? null;
    if ((assignment as any).issueReportedAt) {
      throw new ConflictException('An issue is reported on this trip — assign a replacement car or mark the request INCOMPLETE');
    }
    if (assignment.driverBackAtOfficeAt != null || assignment.endOdoKm != null || assignment.trip?.status === 'COMPLETED' || assignment.trip?.status === 'CANCELLED') {
      throw new BadRequestException('Trip is already back at office — the driver cannot be changed (C5)');
    }
    if (assignment.trip?.status === 'WAITING_HANDOVER') {
      throw new ConflictException('A driver handover is already waiting for Take Over / Hand Over');
    }
    // A complete swap (old leg RETURNING + new active leg) blocks another change.
    // A partial swap (old leg RETURNING, no new leg) may be retried to finish it.
    const returnState = await requestReturningLegState(this.prisma, requestId);
    if (returnState === 'swap') {
      throw new ConflictException('This request still has an old vehicle returning to office — close its Back at Office first');
    }
    if (data.vehicleId === assignment.vehicleId && !driverChanged) {
      throw new ConflictException('Pick a different vehicle or driver');
    }
    // Condition 3: start odometer recorded, not departed → new driver takes over.
    // Condition 4: departed → waiting handover; previous driver Hand Over, new
    // driver Take Over with the handover odometer. Same vehicle only.
    const hasStartOdo = (assignment as any).startOdoKm != null;
    const departed = (assignment as any).departedAt != null || (assignment.trip?.status === 'STARTED' && !hasStartOdo);
    let handoverMode: 'NONE' | 'SWAP' | 'TAKEOVER' | 'WAITING_HANDOVER' = 'NONE';
    if (returnState === 'orphan') {
      if (!vehicleChanged || !driverChanged || !data.driverId) {
        throw new BadRequestException('An old leg is still returning without a new leg — finish the swap with a new vehicle and driver');
      }
      handoverMode = 'SWAP';
    } else if (departed) {
      if (vehicleChanged && driverChanged && data.driverId) {
        handoverMode = 'SWAP';
      } else if (!vehicleChanged && driverChanged && data.driverId) {
        handoverMode = 'WAITING_HANDOVER';
      } else {
        throw new BadRequestException('After departure change both vehicle and driver, or only the driver with the same vehicle for a handover');
      }
    } else if (hasStartOdo && assignment.trip) {
      // C3 only applies to a mirrored trip with its start odometer; a legacy
      // held ride without a trip row stays on the return-km close path.
      if (vehicleChanged || !driverChanged || !data.driverId) {
        throw new BadRequestException('Start odometer is recorded — only a new driver can take over the same vehicle');
      }
      handoverMode = 'TAKEOVER';
    } else if (isOutOnRoad(assignment)) {
      throw new BadRequestException('Ride is still out — close it with the return km instead of changing the car or driver');
    }
    // Q9 — moving one member out of a shared group must be a deliberate
    // Administration decision. The other members stay on the original leg.
    const sharedGroup = carReq.sharedTripId ?? null;
    let sharedSplit = false;
    if (sharedGroup) {
      const others = await this.prisma.carRequest.findMany({
        where: { sharedTripId: sharedGroup, requestId: { not: requestId } },
        select: { requestId: true, request: { select: { docNumber: true } } },
      });
      if (others.length > 0) {
        if (data.confirmSharedSplit !== true) {
          throw new ConflictException(
            `This trip is shared with ${others.map((o: any) => o.request?.docNumber ?? o.requestId).join(', ')} — confirm the shared-group split to continue; the other request(s) stay on the original leg`,
          );
        }
        sharedSplit = true;
      }
    }
    // Same rule as assign(): a self-drive request takes a car and no driver.
    if (carReq.driverRequired === false && data.driverId) {
      throw new BadRequestException(
        'This request is self-drive — a car only. Clear "No company driver" first if a driver is really needed',
      );
    }

    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: data.vehicleId } });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (vehicle.status === 'OUT_OF_SERVICE' || vehicle.status === 'UNDER_MAINTENANCE') {
      throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is ${vehicle.status}`);
    }
    // §6.5 — the REPLACEMENT vehicle+driver must satisfy the same compliance
    // rules as the original assignment
    await this.assertDispatchCompliant(vehicle, data.driverId ?? assignment.driverId, 'assign');
    // planned-unavailability guard for the replacement vehicle (same rule as assign)
    // a ride that left the office and never came back is not a free car — the
    // SAME Step-1 hold assign() enforces. reassign() only looked at the vehicle
    // it was moving AWAY from, so "Change vehicle" could hand a request to a car
    // that is provably still out on an overdue trip.
    if (handoverMode === 'NONE' || handoverMode === 'SWAP') {
      await this.assertVehicleNotHeld(this.prisma, data.vehicleId, vehicle.vehicleNo);
      if (await hasOpenFerryTrip(this.prisma, data.vehicleId)) {
        throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is out on an open ferry trip — close it before assigning`);
      }
      // planned-unavailability guard for the replacement vehicle (same rule as assign)
      const blockedRe = await this.prisma.vehicleUnavailability.findFirst({
        where: { vehicleId: data.vehicleId, status: 'ACTIVE', startsAt: { lt: request.carRequest.endDate }, endsAt: { gt: request.carRequest.startDate } },
        select: { startsAt: true, endsAt: true, reason: true },
      });
      if (blockedRe) {
        throw new ConflictException(
          `Vehicle ${vehicle.vehicleNo} is unavailable ${blockedRe.startsAt.toISOString()} → ${blockedRe.endsAt.toISOString()}${blockedRe.reason ? ` (${blockedRe.reason})` : ''} — overlaps this trip`,
        );
      }
    }
    // Driver open-ferry guard for the replacement driver (same rule as assign).
    if (data.driverId && (await driverHasOpenFerryTrip(this.prisma, data.driverId))) {
      throw new ConflictException('Driver is out on an open ferry trip — finish or cancel it before assigning');
    }
    // planned-absence guard for the replacement driver (same rule as assign)
    if (data.driverId && data.driverId !== assignment.driverId) {
      const start = request.carRequest.startDate;
      const end = request.carRequest.endDate;
      const absent = await this.prisma.driverAbsence.findFirst({
        where: {
          driverId: data.driverId,
          status: 'ACTIVE',
          startsAt: { lt: end },
          endsAt: { gt: start },
        },
        select: { startsAt: true, endsAt: true, reason: true },
      });
      if (absent) {
        throw new ConflictException(
          `Driver is on planned absence ${absent.startsAt.toISOString().slice(0, 10)} → ${absent.endsAt.toISOString().slice(0, 10)}${absent.reason ? ` (${absent.reason})` : ''} — overlaps this trip`,
        );
      }
    }
    // Reassign clears this request's shared-group stamp, so the target seat
    // check counts only this request's passengers (warning only, never blocks).
    const warnings: string[] = [];
    const seatLoad = await this.sharedSeatLoad(this.prisma, {
      requestId,
      passengers: Math.max(1, carReq.passengers ?? 1),
      sharedTripId: null,
      vehicle,
    });
    if (seatLoad.warning) warnings.push(seatLoad.warning);
    const previousDriverId = assignment.driverId;

    // driver double-booking guard for the REPLACEMENT driver — same rule as
    // assign(). The Change vehicle / driver endpoint rewrites the assignment row
    // directly, so without this a direct API call could hand one driver a second
    // overlapping car. A shared-group member is skipped (the row is about to
    // lose its group stamp anyway, so only a genuine second booking blocks).
    if (data.driverId && data.driverId !== previousDriverId) {
      const clash = await this.driverClash(
        data.driverId,
        { start: carReq.startDate, end: carReq.endDate },
        { excludeRequestId: requestId },
      );
      if (clash) {
        throw new ConflictException(
          `Driver is already assigned to ${clash.request.docNumber} ${clash.startDate.toISOString()} → ${this.effectiveEnd(clash.endDate, clash.assignment?.estimatedReturnAt, clash.assignment?.requesterDelayUntil).toISOString()} — pick another driver`,
        );
      }
    }

    let handoverOldLegId: string | null = null;
    await this.prisma.$transaction(async (tx) => {
      const activeStates: WorkflowStatus[] = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];
      if (data.driverId && (await driverHasOpenFerryTrip(tx, data.driverId))) {
        throw new ConflictException('Driver is out on an open ferry trip — finish or cancel it before assigning');
      }
      if (handoverMode === 'NONE' || handoverMode === 'SWAP') {
        // overlap re-check for the NEW vehicle (excluding this request's own booking).
        // Same "Back at Office" exemption as assign()/overlaps(): a vehicle whose
        // driver already signalled "Back at Office" is free again and must not
        // block the new booking (CarAssignment.carRequestId is not reliably set,
        // so the CarRequest.assignment relation can't be joined here).
        if (await hasOpenFerryTrip(tx, data.vehicleId)) {
          throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is out on an open ferry trip — close it before assigning`);
        }
        const exempt = await tx.carAssignment.findMany({
          where: { vehicleId: data.vehicleId, releasedAt: null, driverBackAtOfficeAt: { not: null } },
          select: { requestId: true },
        });
        const conflicts = await tx.carRequest.findMany({
          where: {
            vehicleId: data.vehicleId,
            requestId: { not: requestId, ...(exempt.length ? { notIn: exempt.map((b) => b.requestId) } : {}) },
            // base document status (single source of truth) — CarRequest.status is a mirror
            request: { status: { in: activeStates } },
            startDate: { lt: carReq.endDate },
            // ⏰ Delay / requester wait — same window rule as assign()/overlaps()
            OR: [
              { endDate: { gt: carReq.startDate } },
              { assignment: { estimatedReturnAt: { gt: carReq.startDate } } },
              { assignment: { requesterDelayUntil: { gt: carReq.startDate } } },
            ],
          },
          select: {
            requestId: true, endDate: true,
            assignment: { select: { estimatedReturnAt: true, requesterDelayUntil: true } },
          },
        });
        const stillRiding = conflicts.filter(
          (c) => this.effectiveEnd(c.endDate, c.assignment?.estimatedReturnAt, c.assignment?.requesterDelayUntil) > carReq.startDate,
        );
        if (stillRiding.length > 0) {
          throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is already booked in this window — pick another`);
        }
        if (handoverMode === 'SWAP' && (await vehicleHasOpenReturnLeg(tx, data.vehicleId))) {
          throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is still returning from an old trip — record its Back at Office first`);
        }

        // free the OLD vehicle (only when no other live booking uses it)
        if (handoverMode === 'NONE' && carReq.vehicleId && carReq.vehicleId !== data.vehicleId) {
          const others = await tx.carRequest.count({
            where: { vehicleId: carReq.vehicleId, requestId: { not: requestId }, request: { status: { in: activeStates } } },
          });
          if (others === 0 && !(await hasOpenFerryTrip(tx, carReq.vehicleId))) {
            await tx.vehicle.update({ where: { id: carReq.vehicleId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
          }
        }
      }
      // free the OLD driver (only when no other live booking uses them); a swap
      // keeps the old driver ON_TRIP until the old leg reaches Back at Office
      if (handoverMode !== 'SWAP' && previousDriverId && previousDriverId !== (data.driverId ?? null)) {
        const otherTrips = await tx.carRequest.count({
          where: { driverId: previousDriverId, requestId: { not: requestId }, request: { status: { in: activeStates } } },
        });
        if (otherTrips === 0) await tx.driver.update({ where: { id: previousDriverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
      }

      // Rewrite the same assignment row to the new driver/vehicle.
      const assignmentData: any = {
        carRequestId: carReq.id,
        vehicleId: data.vehicleId,
        driverId: data.driverId ?? null,
        assignedById: actor.userId,
        assignedAt: new Date(),
        releasedAt: null,
        driverBackAtOfficeAt: null,
        telegramMessageId: null,
        endOdoKm: null,
        endOdoPhoto: null,
        endOdoAt: null,
        odoNudgeAt: null,
        pendingOdoStage: null,
        pendingOdoPhoto: null,
        pendingOdoFileId: null,
        pendingOdoKm: null,
        pendingOdoAt: null,
        odoReadKm: null,
        odoReadAt: null,
        odoReadSource: null,
        odoReadConfidence: null,
        odoCheckedAt: null,
        issueReportedAt: null,
        issueReason: null,
        issueLocation: null,
      };
      if (handoverMode === 'TAKEOVER') {
        // C3: keep the start odometer + Ready stamps so the new driver takes over.
        assignmentData.departedAt = null;
      } else if (handoverMode === 'WAITING_HANDOVER') {
        // C4: the new driver starts from Take Over + handover odometer.
        assignmentData.driverNotedAt = null;
        assignmentData.driverArrivedAt = null;
      } else {
        // Fresh booking: clear leftover taps and odometer evidence. Phase 6 keeps
        // the requester ETA/wait (and its card stamps) across the change.
        Object.assign(assignmentData, {
          driverNotedAt: null,
          driverArrivedAt: null,
          departedAt: null,
          startOdoKm: null,
          startOdoPhoto: null,
          startOdoAt: null,
        });
      }
      await tx.carAssignment.update({ where: { id: assignment.id }, data: assignmentData });
      await tx.carRequest.update({
        where: { requestId },
        // moving off the shared car+driver clears the group stamp — this ride
        // becomes a normal single booking again (re-assign as share to relink)
        data: { vehicleId: data.vehicleId, driverId: data.driverId ?? null, sharedTripId: null },
      });
      // the members left behind were riding with this row — a single survivor is
      // no longer a shared trip
      await this.pruneSharedGroup(tx, carReq.sharedTripId);
      await tx.vehicle.update({ where: { id: data.vehicleId }, data: { status: 'IN_USE' } });
      if (data.driverId) {
        await tx.driver.update({ where: { id: data.driverId }, data: { status: 'ON_TRIP' } }).catch(() => undefined);
      }
      if (handoverMode !== 'NONE' && !oldLeg && returnState !== 'orphan') {
        throw new ConflictException('This trip has no leg history — driver handover or swap is unavailable');
      }
      if (handoverMode === 'WAITING_HANDOVER' && !assignment.trip) {
        throw new BadRequestException('Trip row is missing — cannot start a driver handover');
      }
      if (handoverMode === 'WAITING_HANDOVER') {
        await tx.carTrip.update({ where: { id: assignment.trip!.id }, data: { status: 'WAITING_HANDOVER' as any } });
        const legSync = await syncLegForAssignment(tx, assignment.id, {
          actorId: actor.userId, actorName: actor.username, reason,
          changeType: 'DRIVER_HANDOVER', newCycle: true, keepOldLeg: true,
        });
        if (legSync?.skipped) throw new BadRequestException('Driver handover requires the car leg model to be enabled');
        if (legSync?.legId && legSync?.oldLegId) {
          await tx.carTripLeg.update({
            where: { id: legSync.legId },
            data: { handoverFromLegId: legSync.oldLegId, takeoverAt: null, handoverConfirmedAt: null } as any,
          });
        }
        handoverOldLegId = legSync?.oldLegId ?? oldLeg?.id ?? null;
      } else if (handoverMode === 'TAKEOVER') {
        const legSync = await syncLegForAssignment(tx, assignment.id, {
          actorId: actor.userId, actorName: actor.username, reason,
          changeType: 'DRIVER_TAKEOVER', newCycle: true,
        });
        if (legSync?.skipped) throw new BadRequestException('Driver handover requires the car leg model to be enabled');
        if (legSync?.legId && legSync?.oldLegId) {
          await tx.carTripLeg.update({
            where: { id: legSync.legId },
            data: { handoverFromLegId: legSync.oldLegId, takeoverAt: null } as any,
          });
        }
      } else if (handoverMode === 'SWAP') {
        // The new car/driver starts a fresh trip; the old leg stays open as RETURNING.
        // A legacy held ride may have no trip mirror yet — the new leg still opens.
        if (assignment.trip) {
          await tx.carTrip.update({
            where: { assignmentId: assignment.id },
            data: { status: 'NOT_STARTED', startMileage: null, endMileage: null, startedAt: null, completedAt: null, remarks: null },
          });
        }
        const legSync = await syncLegForAssignment(tx, assignment.id, {
          actorId: actor.userId, actorName: actor.username, reason,
          changeType: 'VEHICLE_DRIVER_CHANGE', newCycle: true, oldLegMode: 'RETURNING',
        });
        if (legSync?.skipped) {
          throw new BadRequestException('Changing both vehicle and driver requires the car leg model to be enabled');
        }
      } else {
        const legSync = await syncLegForAssignment(tx, assignment.id, {
          actorId: actor.userId, actorName: actor.username, reason, changeType: 'REASSIGN', newCycle: true,
        });
        if (legSync?.skipped && legSync.reason === 'flag_off') {
          // Q6 must not depend on the leg-model flag: log the change (with reason)
          // directly while the flag is off; the leg sync writes it when on.
          await tx.tripChangeLog.create({
            data: {
              requestId,
              assignmentId: assignment.id,
              changeType: 'REASSIGN',
              actorId: actor.userId,
              actorName: actor.username,
              reason,
              before: {
                vehicleId: assignment.vehicleId,
                driverId: assignment.driverId ?? null,
                status: mapLegStatus(assignment, assignment.trip),
              },
              after: {
                vehicleId: data.vehicleId,
                driverId: data.driverId ?? null,
                status: 'ASSIGNED',
              },
            },
          });
        }
      }
    });

    // notify: previous driver (Telegram direct — job is off or Hand Over card), new driver (route message), requester
    if (previousDriverId && previousDriverId !== (data.driverId ?? null) && handoverMode !== 'SWAP') {
      if (handoverMode === 'WAITING_HANDOVER' && handoverOldLegId) {
        await this.callTelegram('sendHandoverRequest', handoverOldLegId);
      } else {
        await this.callTelegram('retireDriverCard', previousDriverId, oldMessageId);
        await this.telegram.notifyDriverOfReassign(requestId, request.docNumber, previousDriverId, `${vehicle.vehicleNo} (${vehicle.brandModel})`).catch(() => undefined);
      }
    }
    if (isDriverCardDue(carReq.startDate) || wasStarted) {
      await this.telegram.sendAssignment(assignment.id).catch(() => undefined);
    }
    // Phase C: old driver gets the Old Car Return card to send the Back at Office photo + km.
    if (handoverMode === 'SWAP' && oldLeg?.id) {
      await this.callTelegram('sendLegReturnCard', oldLeg.id);
    }
    // Phase 6: requester card with the new vehicle/driver info — new message only
    // when the ETA changed, otherwise any tracked card is edited in place.
    const tgRefresh: any = this.telegram;
    if (typeof tgRefresh.refreshRequesterAfterChange === 'function') {
      await tgRefresh.refreshRequesterAfterChange(assignment.id, previousEta).catch(() => undefined);
    }
    const prevVehicleLabel = `${carReq.vehicle?.vehicleNo ?? ''}${carReq.vehicle?.brandModel ? ` (${carReq.vehicle.brandModel})` : ''}`.trim() || 'previous vehicle';
    // name the new driver in the requester's notification; the same row also
    // feeds the AMS-account bell mirror below (one lookup instead of two)
    const newDriver = (driverChanged && data.driverId)
      ? await this.prisma.driver.findUnique({ where: { id: data.driverId }, select: { name: true, employee: { select: { user: { select: { id: true } } } } } })
      : null;
    const assignTpl = await resolveDriverTemplates(this.notifications);
    await this.notifications.notify({
      userId: request.requesterId,
      type: 'CAR_ASSIGNED',
      title:  fillTemplate(assignTpl.carAssignmentChangedTitle, { p1: request.docNumber }) ,
      body: [
        vehicleChanged ? fillTemplate(assignTpl.carsAssignChangedVehicle, { prev: prevVehicleLabel, vehicle: vehicle.vehicleNo, brand: vehicle.brandModel }) : null,
        driverChanged ? (newDriver?.name ? fillTemplate(assignTpl.carsAssignChangedDriver, { driver: newDriver.name }) : assignTpl.carsAssignChangedDriverGeneric) : null,
        fillTemplate(assignTpl.carsAssignChangedSchedule, { start: yangonShort(carReq.startDate), end: yangonShort(carReq.endDate) }),
      ].filter(Boolean).join(' · '),
      link: `/requests/${requestId}`, requestId,
    });
    // NEW driver holds an AMS account in some setups — mirror a bell notification too
    if (driverChanged && data.driverId) {
      const newDriverUserId = newDriver?.employee?.user?.id;
      if (newDriverUserId) {
        await this.notifications.notify({
          userId: newDriverUserId,
          type: 'CAR_ASSIGNED',
          title:  fillTemplate(assignTpl.carAssignedDriverTitle, { p1: request.docNumber }) ,
          body:  fillTemplate(assignTpl.carAssignedDriverBody, { p1: vehicle.vehicleNo, p2: vehicle.brandModel, p3: yangonShort(carReq.startDate), p4: yangonShort(carReq.endDate), p5: carReq.pickupLocation ?? assignTpl.fallbackDash, p6: carReq.destination, p7: carReq.specialRequest ? fillTemplate(assignTpl.carAssignedSpecialNote, { note: carReq.specialRequest }) : '' }) ,
          link: `/requests/${requestId}`, requestId,
        });
      }
    }

    // Phase 7 (b3): waiting-handover bell to the other Administrators. The
    // actor made the change, the requester already gets CAR_ASSIGNED above, and
    // the drivers get the Telegram Hand Over / Take Over cards — no duplicate.
    if (handoverMode === 'WAITING_HANDOVER') {
      const hoAdmins = typeof (this.permissions as any)?.usersWithPermissions === 'function'
        ? await this.permissions.usersWithPermissions(['cars.assign'])
        : [];
      const hoRecipients = hoAdmins.filter((id: string) => id !== request.requesterId && id !== actor.userId);
      if (hoRecipients.length > 0 && typeof (this.notifications as any).notifyMany === 'function') {
        await this.notifications.notifyMany(hoRecipients, {
          type: 'CAR_WAITING_HANDOVER' as any,
          title: fillTemplate(assignTpl.carWaitingHandoverAdminTitle, { doc: request.docNumber }),
          body: fillTemplate(assignTpl.carWaitingHandoverAdminBody, {
            vehicle: vehicle.vehicleNo,
            oldDriver: (assignment as any).driver?.name ?? assignTpl.fallbackDash,
            driver: newDriver?.name ?? assignTpl.fallbackDash,
          }),
          link: `/requests/${requestId}`, requestId,
        });
      }
    }
    // Phase 7 (b3): an old leg closed before it ran (start reading present) has
    // its odometer SUPERSEDED by the change. Tell the old driver's linked AMS
    // account only; the requester notice is already sent above (no duplicate).
    const odoSuperseded = !!oldLeg && handoverMode !== 'WAITING_HANDOVER'
      && (oldLeg as any).startOdoKm != null && (oldLeg as any).endOdoKm == null
      && (oldLeg as any).departedAt == null && (oldLeg as any).driverBackAtOfficeAt == null;
    if (odoSuperseded && previousDriverId) {
      const oldDriverUser = typeof (this.prisma as any).driver?.findUnique === 'function'
        ? await this.prisma.driver.findUnique({
            where: { id: previousDriverId },
            select: { employee: { select: { user: { select: { id: true } } } } },
          }).catch(() => null)
        : null;
      const oldDriverUserId = (oldDriverUser as any)?.employee?.user?.id;
      if (oldDriverUserId) {
        await this.notifications.notify({
          userId: oldDriverUserId,
          type: 'CAR_ODO_SUPERSEDED' as any,
          title: fillTemplate(assignTpl.carOdoSupersededTitle, { doc: request.docNumber }),
          body: fillTemplate(assignTpl.carOdoSupersededBody, {
            km: (oldLeg as any).startOdoKm,
            vehicle: (assignment as any).vehicle?.vehicleNo ?? vehicle.vehicleNo,
          }),
          link: `/requests/${requestId}`, requestId,
        });
      }
    }

    this.telegram.forgetOdometer?.(assignment.id);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_REASSIGNED', module: 'CARS', recordId: requestId,
      oldValue: { vehicleId: assignment.vehicleId, driverId: assignment.driverId },
      newValue: {
        vehicleId: data.vehicleId, driverId: data.driverId ?? null, reason,
        ...(sharedSplit ? { sharedSplit: true } : {}),
        ...(handoverMode !== 'NONE' ? { handover: handoverMode } : {}),
        ...(handoverMode === 'SWAP' ? { swap: true } : {}),
        ...(warnings.length ? { warnings } : {}),
      },
    });

    // a re-assign of a released booking re-opens it (APPROVED → IN_PROGRESS)
    this.push(requestId);
    const changed = await this.prisma.carAssignment.findUnique({ where: { requestId }, include: { vehicle: true, driver: true } });
    return changed ? { ...changed, warnings } : changed;
  }

  /**
   * §3.1/§3.2 — server verdict for the admin-only undo of the latest
   * driver/vehicle change. Read-only; the POST repeats all guards in a locked
   * transaction, so this verdict can only hide the button, never bypass a guard.
   */
  async undoChangeVerdict(requestId: string) {
    const state = await this.evaluateUndoChange(this.prisma, requestId);
    return {
      allowed: state.allowed,
      ...(state.reason ? { reason: state.reason } : {}),
      ...(state.oldVehicle?.vehicleNo ? { oldVehicleNo: state.oldVehicle.vehicleNo } : {}),
      ...(state.oldDriver?.name ? { oldDriverName: state.oldDriver.name } : {}),
      ...(state.newVehicle?.vehicleNo ? { newVehicleNo: state.newVehicle.vehicleNo } : {}),
      ...(state.newDriver?.name ? { newDriverName: state.newDriver.name } : {}),
      ...(state.mode ? { changeType: state.mode } : {}),
    };
  }

  /** Shared read-only guard evaluation for undoChangeVerdict + undoLastChange. */
  private async evaluateUndoChange(db: any, requestId: string): Promise<UndoChangeState> {
    const deny = (reason: string, status = 409): UndoChangeState => ({ allowed: false, reason, status });
    if (typeof db?.requestDocument?.findUnique !== 'function') return deny('No active assignment to undo a change for', 404);
    const request = await db.requestDocument.findUnique({
      where: { id: requestId },
      select: {
        id: true, status: true,
        carRequest: {
          select: {
            sharedTripId: true, startDate: true,
            assignment: {
              select: {
                id: true, activeLegId: true, releasedAt: true,
                driverBackAtOfficeAt: true, issueReportedAt: true,
                endOdoKm: true, endOdoPhoto: true, endOdoAt: true,
                estimatedReturnAt: true, telegramMessageId: true,
                trip: { select: { id: true, status: true, startedAt: true } },
              },
            },
          },
        },
      },
    });
    const carRequest = request?.carRequest;
    const assignment = carRequest?.assignment;
    if (!request || !carRequest || !assignment) return deny('No active assignment to undo a change for', 404);
    if (request.status !== 'IN_PROGRESS') return deny(`Only IN_PROGRESS requests can undo a driver/vehicle change (current: ${request.status})`, 400);
    if (assignment.releasedAt) return deny('This assignment was already released — no driver/vehicle change can be undone', 409);
    if (!(await legModelEnabled(db))) return deny('The car leg model is disabled — driver/vehicle change undo is unavailable', 409);
    if (assignment.driverBackAtOfficeAt != null || assignment.endOdoKm != null || assignment.endOdoAt != null || assignment.endOdoPhoto != null) {
      return deny('Back at Office or the return odometer is already recorded — the change cannot be undone', 409);
    }
    if (assignment.issueReportedAt != null) return deny('An issue is reported on this trip — the change cannot be undone', 409);
    const tripStatus = assignment.trip?.status;
    if (tripStatus === 'COMPLETED' || tripStatus === 'CANCELLED' || tripStatus === 'WAITING_REPLACEMENT') {
      return deny(`Trip is ${tripStatus} — the change cannot be undone`, 409);
    }
    if (carRequest.sharedTripId) return deny('This request is in a live shared group — split changes cannot be undone automatically', 409);
    if (!assignment.activeLegId) return deny('No active leg found — the latest driver/vehicle change cannot be undone', 409);
    if (typeof db?.tripChangeLog?.findFirst !== 'function' || typeof db?.carTripLeg?.findUnique !== 'function') {
      return deny('Change history is unavailable — the change cannot be undone', 409);
    }
    const latestLog = await db.tripChangeLog.findFirst({
      where: { assignmentId: assignment.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true, oldLegId: true, newLegId: true, changeType: true, before: true, createdAt: true },
    });
    if (!latestLog) return deny('No recent driver/vehicle change to undo', 409);
    if (latestLog.changeType === 'UNDO_CHANGE') return deny('The latest change is already undone — nothing left to undo', 409);
    const undoableTypes = ['REASSIGN', 'DRIVER_TAKEOVER', 'DRIVER_HANDOVER', 'VEHICLE_DRIVER_CHANGE', 'LEG_REPLACED'];
    if (!undoableTypes.includes(String(latestLog.changeType))) return deny('No recent driver/vehicle change to undo', 409);
    if (latestLog.newLegId !== assignment.activeLegId) return deny('A newer change has already been made — only the latest change can be undone', 409);
    if (!latestLog.oldLegId || !latestLog.newLegId) return deny('Change history is incomplete — the change cannot be undone safely', 409);

    let reassignAudit: any = null;
    if (typeof db?.auditLog?.findFirst === 'function') {
      try {
        reassignAudit = await db.auditLog.findFirst({
          where: { recordId: requestId, action: 'CAR_REASSIGNED' },
          orderBy: { createdAt: 'desc' },
          select: { id: true, newValue: true, createdAt: true },
        });
      } catch {
        reassignAudit = null;
      }
    }
    if (!reassignAudit) return deny('No recent driver/vehicle change to undo', 409);
    const logTime = latestLog.createdAt ? new Date(latestLog.createdAt).getTime() : NaN;
    const auditTime = reassignAudit.createdAt ? new Date(reassignAudit.createdAt).getTime() : NaN;
    if (!Number.isNaN(logTime) && !Number.isNaN(auditTime) && auditTime < logTime) {
      return deny('No recent driver/vehicle change to undo', 409);
    }
    const auditNew: any = reassignAudit.newValue && typeof reassignAudit.newValue === 'object' ? reassignAudit.newValue : {};
    if (auditNew.sharedSplit === true) {
      return deny('This change split a shared group — shared-group split changes cannot be undone automatically', 409);
    }

    const oldLeg = await db.carTripLeg.findUnique({ where: { id: latestLog.oldLegId } });
    const newLeg = await db.carTripLeg.findUnique({ where: { id: latestLog.newLegId } });
    if (!oldLeg || !newLeg) return deny('The old or new leg is missing — the change cannot be undone safely', 409);
    if (oldLeg.assignmentId !== assignment.id || newLeg.assignmentId !== assignment.id || oldLeg.requestId !== requestId || newLeg.requestId !== requestId) {
      return deny('The change history does not match this assignment — the change cannot be undone safely', 409);
    }

    let mode: UndoChangeMode;
    if (auditNew.swap === true || auditNew.handover === 'SWAP' || latestLog.changeType === 'VEHICLE_DRIVER_CHANGE') {
      mode = 'VEHICLE_DRIVER_CHANGE';
    } else if (auditNew.handover === 'WAITING_HANDOVER' || latestLog.changeType === 'DRIVER_HANDOVER') {
      mode = 'DRIVER_HANDOVER';
    } else if (auditNew.handover === 'TAKEOVER' || latestLog.changeType === 'DRIVER_TAKEOVER') {
      mode = 'DRIVER_TAKEOVER';
    } else if (latestLog.changeType === 'REASSIGN' || latestLog.changeType === 'LEG_REPLACED') {
      mode = 'REASSIGN';
    } else {
      return deny('This change type cannot be undone automatically', 409);
    }

    const expectedOldStatus = mode === 'VEHICLE_DRIVER_CHANGE'
      ? 'RETURNING'
      : mode === 'DRIVER_HANDOVER' ? 'DEPARTED' : 'RELEASED';
    if (oldLeg.status !== expectedOldStatus) {
      return deny(`The old leg is ${oldLeg.status} — this change can no longer be undone`, 409);
    }
    if (oldLeg.endOdoKm != null || oldLeg.endOdoPhoto != null || oldLeg.endOdoAt != null || oldLeg.driverBackAtOfficeAt != null || oldLeg.handoverOdoKm != null || oldLeg.handoverOdoAt != null || oldLeg.handoverConfirmedAt != null) {
      return deny('The old leg already has a return or handover reading — the change cannot be undone', 409);
    }

    const sameInstant = (a: any, b: any) => {
      if (!a || !b) return false;
      const ta = new Date(a).getTime();
      const tb = new Date(b).getTime();
      return !Number.isNaN(ta) && !Number.isNaN(tb) && ta === tb;
    };
    const inheritedTakeover = mode === 'DRIVER_TAKEOVER';
    if (newLeg.driverNotedAt != null && !(inheritedTakeover && sameInstant(newLeg.driverNotedAt, oldLeg.driverNotedAt))) {
      return deny('The new driver has already acknowledged (Noted) — the change can no longer be undone', 409);
    }
    if (newLeg.driverArrivedAt != null && !(inheritedTakeover && sameInstant(newLeg.driverArrivedAt, oldLeg.driverArrivedAt))) {
      return deny('The new leg has already reached Ready — the change can no longer be undone', 409);
    }
    if (newLeg.takeoverAt != null || newLeg.handoverOdoKm != null || newLeg.handoverOdoPhoto != null || newLeg.handoverOdoAt != null || newLeg.handoverConfirmedAt != null) {
      return deny('Take Over / Hand Over has already started — the change can no longer be undone', 409);
    }
    if (newLeg.endOdoKm != null || newLeg.endOdoPhoto != null || newLeg.endOdoAt != null || newLeg.driverBackAtOfficeAt != null) {
      return deny('The new leg already has a return reading or Back at Office — the change cannot be undone', 409);
    }
    if (newLeg.pendingOdoStage != null || newLeg.pendingOdoPhoto != null || newLeg.pendingOdoFileId != null || newLeg.pendingOdoKm != null || newLeg.pendingOdoAt != null) {
      return deny('The new driver has a pending odometer capture — clear or finish it before undoing', 409);
    }
    if (mode === 'REASSIGN' || mode === 'VEHICLE_DRIVER_CHANGE') {
      if (newLeg.startOdoKm != null || newLeg.startOdoPhoto != null || newLeg.startOdoAt != null || newLeg.departedAt != null || newLeg.driverArrivedAt != null || newLeg.pendingOdoStage === 'READY') {
        return deny('The new leg has already started (Ready/Depart/odometer) — the change cannot be undone', 409);
      }
    }
    if (typeof db?.carExpense?.count === 'function') {
      const expCount = await db.carExpense.count({ where: { legId: newLeg.id } });
      if (Number(expCount) > 0) return deny('An expense is already attached to the new leg — the change cannot be undone', 409);
    }

    if (typeof db?.vehicle?.findUnique !== 'function' || typeof db?.driver?.findUnique !== 'function') {
      return deny('Vehicle/driver lookup is unavailable — the change cannot be undone', 409);
    }
    const oldVehicle = await db.vehicle.findUnique({ where: { id: oldLeg.vehicleId }, select: { id: true, vehicleNo: true, brandModel: true, status: true } });
    if (!oldVehicle) return deny('The previous vehicle no longer exists — the change cannot be undone', 409);
    if (oldVehicle.status === 'OUT_OF_SERVICE' || oldVehicle.status === 'UNDER_MAINTENANCE') {
      return deny(`Previous vehicle ${oldVehicle.vehicleNo} is ${oldVehicle.status} — the change cannot be undone`, 409);
    }
    const newVehicle = await db.vehicle.findUnique({ where: { id: newLeg.vehicleId }, select: { id: true, vehicleNo: true, brandModel: true, status: true } });
    if (!newVehicle) return deny('The current vehicle no longer exists — the change cannot be undone', 409);
    const oldDriver = oldLeg.driverId
      ? await db.driver.findUnique({ where: { id: oldLeg.driverId }, select: { id: true, name: true, status: true } })
      : null;
    if (oldLeg.driverId && !oldDriver) return deny('The previous driver no longer exists — the change cannot be undone', 409);
    const newDriver = newLeg.driverId
      ? await db.driver.findUnique({ where: { id: newLeg.driverId }, select: { id: true, name: true, status: true } })
      : null;
    if (newLeg.driverId && !newDriver) return deny('The current driver no longer exists — the change cannot be undone', 409);

    const activeStates = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];
    const liveUseCount = async (whereExtra: Record<string, unknown>) => {
      let total = 0;
      if (typeof db?.carRequest?.count === 'function') {
        total += Number(await db.carRequest.count({
          where: { ...whereExtra, requestId: { not: requestId }, request: { status: { in: activeStates } } },
        })) || 0;
      }
      if (typeof db?.carAssignment?.count === 'function') {
        total += Number(await db.carAssignment.count({
          where: { ...whereExtra, requestId: { not: requestId }, releasedAt: null, driverBackAtOfficeAt: null, endOdoAt: null },
        })) || 0;
      }
      return total;
    };

    if (await liveUseCount({ vehicleId: oldLeg.vehicleId }) > 0) {
      return deny(`Previous vehicle ${oldVehicle.vehicleNo} is used by another live trip — the change cannot be undone`, 409);
    }
    if (await hasOpenFerryTrip(db, oldLeg.vehicleId)) {
      return deny(`Previous vehicle ${oldVehicle.vehicleNo} is out on an open ferry trip — the change cannot be undone`, 409);
    }
    if (await vehicleHasOpenReturnLeg(db, oldLeg.vehicleId, { excludeRequestId: requestId })) {
      return deny(`Previous vehicle ${oldVehicle.vehicleNo} is still returning from another trip — the change cannot be undone`, 409);
    }
    if (oldLeg.driverId) {
      if (await liveUseCount({ driverId: oldLeg.driverId }) > 0) {
        return deny(`Previous driver ${oldDriver?.name ?? '—'} is assigned to another live trip — the change cannot be undone`, 409);
      }
      if (await driverHasOpenFerryTrip(db, oldLeg.driverId)) {
        return deny(`Previous driver ${oldDriver?.name ?? '—'} is out on an open ferry trip — the change cannot be undone`, 409);
      }
      if (await driverHasOpenReturnLeg(db, oldLeg.driverId, { excludeRequestId: requestId })) {
        return deny(`Previous driver ${oldDriver?.name ?? '—'} is still returning another trip — the change cannot be undone`, 409);
      }
    }
    if (await liveUseCount({ vehicleId: newLeg.vehicleId }) > 0) {
      return deny(`Current vehicle ${newVehicle.vehicleNo} is used by another live trip — the change cannot be undone`, 409);
    }
    if (await hasOpenFerryTrip(db, newLeg.vehicleId)) {
      return deny(`Current vehicle ${newVehicle.vehicleNo} is out on an open ferry trip — the change cannot be undone`, 409);
    }
    if (await vehicleHasOpenReturnLeg(db, newLeg.vehicleId, { excludeRequestId: requestId })) {
      return deny(`Current vehicle ${newVehicle.vehicleNo} is still returning from another trip — the change cannot be undone`, 409);
    }
    if (newLeg.driverId) {
      if (await liveUseCount({ driverId: newLeg.driverId }) > 0) {
        return deny(`Current driver ${newDriver?.name ?? '—'} is assigned to another live trip — the change cannot be undone`, 409);
      }
      if (await driverHasOpenFerryTrip(db, newLeg.driverId)) {
        return deny(`Current driver ${newDriver?.name ?? '—'} is out on an open ferry trip — the change cannot be undone`, 409);
      }
      if (await driverHasOpenReturnLeg(db, newLeg.driverId, { excludeRequestId: requestId })) {
        return deny(`Current driver ${newDriver?.name ?? '—'} is still returning another trip — the change cannot be undone`, 409);
      }
    }

    const beforeSnap: any = latestLog.before && typeof latestLog.before === 'object' ? latestLog.before : {};
    const beforeStatus = typeof beforeSnap.status === 'string' ? beforeSnap.status : null;
    const derivedOldStatus = oldLeg.departedAt != null
      ? 'DEPARTED'
      : (oldLeg.driverArrivedAt != null || oldLeg.startOdoKm != null || oldLeg.startOdoAt != null || oldLeg.pendingOdoStage === 'READY')
        ? 'READY'
        : oldLeg.driverNotedAt != null ? 'NOTED' : 'ASSIGNED';
    // Handover/SWAP always restore the old departed leg (plan §3.2 step 3).
    // Reassign/Take Over trust before.status only when it matches the old-leg stamps.
    const restoredStatus = mode === 'DRIVER_HANDOVER' || mode === 'VEHICLE_DRIVER_CHANGE'
      ? 'DEPARTED'
      : beforeStatus && ['ASSIGNED', 'NOTED', 'READY', 'DEPARTED'].includes(beforeStatus) && beforeStatus === derivedOldStatus
        ? beforeStatus
        : derivedOldStatus;

    return {
      allowed: true,
      request,
      assignment,
      oldLeg,
      newLeg,
      latestLog,
      mode,
      restoredStatus,
      oldVehicle,
      newVehicle,
      oldDriver,
      newDriver,
    };
  }

  /**
   * §3.2 — Administration undoes the latest reassign/takeover/handover/swap
   * before the new driver acts or the old leg finishes. One locked transaction;
   * history rows are cancelled/restored, never deleted; best-effort cards after commit.
   */
  async undoLastChange(requestId: string, actor: Actor, reasonInput?: string) {
    const reason = typeof reasonInput === 'string' ? reasonInput.trim() : '';
    if (!reason) throw new BadRequestException('A reason is required to undo the driver/vehicle change');
    if (reason.length > 500) throw new BadRequestException('Reason must be 1–500 characters');

    let outcome: any = null;
    let postCtx: any = null;

    await this.prisma.$transaction(async (tx: any) => {
      if (typeof tx?.$queryRawUnsafe === 'function') {
        await tx.$queryRawUnsafe('SELECT id FROM car_assignments WHERE "requestId" = $1::uuid FOR UPDATE', requestId);
      }
      const state = await this.evaluateUndoChange(tx, requestId);
      if (!state.allowed) {
        const message = state.reason ?? 'The driver/vehicle change cannot be undone';
        if (state.status === 404) throw new NotFoundException(message);
        if (state.status === 400) throw new BadRequestException(message);
        throw new ConflictException(message);
      }
      const s: any = state;
      const { request, assignment, oldLeg, newLeg, latestLog, mode, restoredStatus } = s;
      const now = new Date();
      const restoredTripStatus = restoredStatus === 'DEPARTED' ? 'STARTED' : 'NOT_STARTED';

      // Cancel the new leg first: the partial unique index
      // car_trip_legs_one_active_per_request allows only one active leg per
      // request, so activating the old leg while the new one is still active
      // would fail the transaction.
      await tx.carTripLeg.update({
        where: { id: newLeg.id },
        data: {
          status: 'CANCELLED',
          odoStatus: 'RELEASED',
          releasedAt: now,
        },
      });
      await tx.carTripLeg.update({
        where: { id: oldLeg.id },
        data: {
          status: restoredStatus,
          odoStatus: deriveLegOdoStatus(oldLeg, restoredStatus),
          releasedAt: null,
        },
      });

      const keepAssignmentFields = new Set([
        'requestId', 'carRequestId', 'releasedAt',
        'estimatedReturnAt', 'requesterDelayUntil', 'requesterDelayMinutes',
        'requesterDelayAskedAt', 'requesterArrivedAt', 'requesterReadyAt', 'requesterEtaCardSentAt',
      ]);
      const restoredAssignment: any = {
        activeLegId: oldLeg.id,
        releasedAt: null,
        issueReportedAt: null,
        issueReason: null,
        issueLocation: null,
        odoNudgeAt: null,
      };
      for (const key of LEG_COPY_FIELDS) {
        if (keepAssignmentFields.has(key)) continue;
        restoredAssignment[key] = oldLeg[key] ?? null;
      }
      await tx.carAssignment.update({ where: { id: assignment.id }, data: restoredAssignment });
      await tx.carRequest.update({
        where: { requestId },
        data: { vehicleId: oldLeg.vehicleId, driverId: oldLeg.driverId ?? null },
      });

      if (assignment.trip) {
        const tripData: any = {
          legId: oldLeg.id,
          status: restoredTripStatus,
          startMileage: oldLeg.startOdoKm ?? null,
          endMileage: oldLeg.endOdoKm ?? null,
          completedAt: null,
          remarks: null,
        };
        if (restoredTripStatus === 'STARTED') {
          tripData.startedAt = oldLeg.departedAt ?? oldLeg.startOdoAt ?? oldLeg.driverArrivedAt ?? assignment.trip.startedAt ?? now;
        } else {
          tripData.startedAt = null;
        }
        await tx.carTrip.update({ where: { id: assignment.trip.id }, data: tripData });
      }

      if (oldLeg.vehicleId) await tx.vehicle.update({ where: { id: oldLeg.vehicleId }, data: { status: 'IN_USE' } });
      if (oldLeg.driverId) await tx.driver.update({ where: { id: oldLeg.driverId }, data: { status: 'ON_TRIP' } });
      if (newLeg.vehicleId && newLeg.vehicleId !== oldLeg.vehicleId) {
        await tx.vehicle.update({ where: { id: newLeg.vehicleId }, data: { status: 'AVAILABLE' } });
      }
      if (newLeg.driverId && newLeg.driverId !== oldLeg.driverId) {
        await tx.driver.update({ where: { id: newLeg.driverId }, data: { status: 'AVAILABLE' } });
      }

      const undoLog = await tx.tripChangeLog.create({
        data: {
          requestId,
          assignmentId: assignment.id,
          legId: oldLeg.id,
          oldLegId: newLeg.id,
          newLegId: oldLeg.id,
          changeType: 'UNDO_CHANGE',
          actorId: actor.userId,
          actorName: actor.username,
          reason,
          before: {
            activeLegId: newLeg.id,
            status: newLeg.status,
            vehicleId: newLeg.vehicleId,
            driverId: newLeg.driverId ?? null,
            changeType: mode,
            priorLogId: latestLog.id,
          },
          after: {
            activeLegId: oldLeg.id,
            status: restoredStatus,
            vehicleId: oldLeg.vehicleId,
            driverId: oldLeg.driverId ?? null,
            cancelledLegId: newLeg.id,
          },
        },
      });

      await this.audit.log({
        userId: actor.userId,
        username: actor.username,
        action: 'CAR_REASSIGN_UNDONE',
        module: 'CARS',
        recordId: requestId,
        oldValue: {
          vehicleId: newLeg.vehicleId,
          driverId: newLeg.driverId ?? null,
          newLegId: newLeg.id,
          changeLogId: latestLog.id,
          changeType: mode,
        },
        newValue: {
          vehicleId: oldLeg.vehicleId,
          driverId: oldLeg.driverId ?? null,
          oldLegId: oldLeg.id,
          cancelledLegId: newLeg.id,
          restoredStatus,
          reason,
          priorChangeType: mode,
          requestStatus: request.status,
          undoLogId: undoLog?.id ?? null,
        },
      }, tx, { rethrow: true });

      outcome = {
        success: true,
        requestId,
        assignmentId: assignment.id,
        restoredLegId: oldLeg.id,
        restoredVehicleId: oldLeg.vehicleId,
        restoredDriverId: oldLeg.driverId ?? null,
        cancelledLegId: newLeg.id,
        cancelledVehicleId: newLeg.vehicleId,
        cancelledDriverId: newLeg.driverId ?? null,
        auditAction: 'CAR_REASSIGN_UNDONE',
      };
      postCtx = { request, assignment, oldLeg, newLeg, mode, restoredStatus, restoredTripStatus, restoredAssignment };
    }, { timeout: 30000 });

    // Best-effort after commit — card cleanup, resend, requester refresh, SSE.
    // A notification failure must never turn a committed undo into a 500.
    try {
      this.telegram?.forgetOdometer?.(outcome.assignmentId);
    } catch {
      /* post-commit odometer cleanup is best-effort */
    }
    try {
      if (postCtx) {
        const { request, assignment, oldLeg, newLeg, restoredStatus, restoredTripStatus, restoredAssignment } = postCtx;
        if (newLeg.driverId) {
          await this.callTelegram('retireDriverCard', newLeg.driverId, newLeg.telegramMessageId ?? assignment.telegramMessageId);
        }
        if (oldLeg.driverId && oldLeg.telegramMessageId) {
          await this.callTelegram('retireDriverCard', oldLeg.driverId, oldLeg.telegramMessageId);
        }
        await this.callTelegram('retractOpenDriverLegCards', assignment.id);
        const restoredView: any = {
          ...assignment,
          ...restoredAssignment,
          trip: assignment.trip ? {
            ...assignment.trip,
            legId: oldLeg.id,
            status: restoredTripStatus,
            startMileage: oldLeg.startOdoKm ?? null,
            endMileage: null,
          } : assignment.trip,
        };
        const startDate = request.carRequest?.startDate;
        if (isDriverCardDue(startDate) || isAssignmentStarted(restoredView)) {
          await this.callTelegram('sendAssignment', assignment.id);
        }
        await this.callTelegram('refreshRequesterAfterChange', assignment.id, assignment.estimatedReturnAt ?? null);
        this.push(requestId);
        try {
          this.events.publish('driver.updated', { driverId: oldLeg.driverId ?? undefined });
          if (newLeg.driverId && newLeg.driverId !== oldLeg.driverId) {
            this.events.publish('driver.updated', { driverId: newLeg.driverId });
          }
        } catch {
          /* SSE push is best-effort */
        }
      }
    } catch {
      /* post-commit notifications are best-effort */
    }
    return outcome;
  }

  /**
   * Clear a driver's pending READY capture so Change vehicle / driver can run.
   * One transaction locks the live assignment + request, re-checks eligibility,
   * performs the conditional update, and writes the audit log; any failure rolls
   * back and no audit row is kept. Memory/file cleanup happens after commit.
   */
  async clearPendingOdometer(requestId: string, comment: string, actor: Actor) {
    const note = typeof comment === 'string' ? comment.trim() : '';
    if (note.length < 2 || note.length > 500) {
      throw new BadRequestException('comment must be 2–500 characters after trimming');
    }
    let cleared: { assignmentId: string; photoName: string | null };
    const useLeg = await legModelEnabled(this.prisma);
    try {
      cleared = await this.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{
          assignmentId: string;
          pendingOdoStage: string | null;
          pendingOdoPhoto: string | null;
          pendingOdoKm: number | null;
          pendingOdoAt: Date | null;
          startOdoKm: number | null;
          startOdoAt: Date | null;
          startOdoPhoto: string | null;
          driverArrivedAt: Date | null;
          endOdoKm: number | null;
          endOdoAt: Date | null;
          driverBackAtOfficeAt: Date | null;
          tripExists: boolean;
        }>>`
          SELECT a.id AS "assignmentId",
                 a."pendingOdoStage",
                 a."pendingOdoPhoto",
                 a."pendingOdoKm",
                 a."pendingOdoAt",
                 a."startOdoKm",
                 a."startOdoAt",
                 a."startOdoPhoto",
                 a."driverArrivedAt",
                 a."endOdoKm",
                 a."endOdoAt",
                 a."driverBackAtOfficeAt",
                 (EXISTS (SELECT 1 FROM car_trips t WHERE t."assignmentId" = a.id)
                  OR (${useLeg} AND EXISTS (
                    SELECT 1 FROM car_trip_legs lg
                    WHERE lg.id = a."activeLegId"
                      AND (lg.status IN ('DEPARTED', 'BACK_AT_OFFICE', 'COMPLETED') OR lg."startOdoKm" IS NOT NULL)
                  ))) AS "tripExists"
          FROM car_assignments a
          JOIN request_documents r ON r.id = a."requestId"
          WHERE a."requestId" = ${requestId}::uuid
            AND a."releasedAt" IS NULL
            AND r.status = 'IN_PROGRESS'
          FOR UPDATE OF a, r
        `;
        const row = rows[0];
        if (!row) {
          throw new NotFoundException({
            code: 'ODO_PENDING_NOT_FOUND',
            message: 'No live assignment, or the request is not IN_PROGRESS',
          });
        }
        if (row.tripExists) {
          throw new ConflictException({
            code: 'ODO_TRIP_ALREADY_STARTED',
            message: 'A trip row already exists for this assignment — close it with the return km instead',
          });
        }
        if (row.pendingOdoStage !== 'READY') {
          throw new ConflictException({
            code: 'ODO_PENDING_NOT_READY',
            message: 'The pending capture is not at READY',
          });
        }
        if (
          row.startOdoKm != null || row.startOdoAt != null || row.startOdoPhoto != null ||
          row.driverArrivedAt != null || row.endOdoKm != null || row.endOdoAt != null ||
          row.driverBackAtOfficeAt != null
        ) {
          throw new ConflictException({
            code: 'ODO_READING_ALREADY_EXISTS',
            message: 'A departure or return reading is already recorded — close the trip with the return km instead',
          });
        }
        const updated = await tx.carAssignment.updateMany({
          where: {
            id: row.assignmentId,
            releasedAt: null,
            pendingOdoStage: 'READY',
            startOdoKm: null,
            startOdoAt: null,
            startOdoPhoto: null,
            driverArrivedAt: null,
            endOdoKm: null,
            endOdoAt: null,
            driverBackAtOfficeAt: null,
            trip: { is: null },
            request: { status: 'IN_PROGRESS' },
          },
          data: {
            pendingOdoStage: null,
            pendingOdoPhoto: null,
            pendingOdoFileId: null,
            pendingOdoKm: null,
            pendingOdoAt: null,
          },
        });
        if (updated.count !== 1) {
          throw new ConflictException({
            code: 'ODO_READING_ALREADY_EXISTS',
            message: 'Odometer state changed — reload the request and try again',
          });
        }
        await this.audit.log(
          {
            userId: actor.userId,
            username: actor.username,
            action: 'CAR_ODOMETER_PENDING_CLEARED',
            module: 'CARS',
            recordId: requestId,
            newValue: {
              stage: row.pendingOdoStage,
              pendingOdoAt: row.pendingOdoAt,
              pendingOdoKm: row.pendingOdoKm,
              hasPhoto: Boolean(row.pendingOdoPhoto),
              comment: note,
            },
          },
          tx,
          { rethrow: true },
        );
        await syncLegForAssignment(tx, row.assignmentId, {
          actorId: actor.userId, actorName: actor.username,
        });
        return { assignmentId: row.assignmentId, photoName: row.pendingOdoPhoto ?? null };
      });
    } catch (e) {
      if (e instanceof HttpException) throw e;
      throw new InternalServerErrorException({
        code: 'ODO_PENDING_CLEAR_FAILED',
        message: 'Could not clear the pending capture — nothing was changed',
      });
    }
    // DB transaction committed — now drop the in-memory capture and pending photo.
    await this.telegram?.discardPendingOdo?.(cleared.assignmentId, {
      dbAlreadyCleared: true,
      photoName: cleared.photoName,
    });
    return { id: cleared.assignmentId, cleared: true };
  }

  async release(requestId: string, actor: Actor) {
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        trip: true,
        request: { select: { status: true, carRequest: { select: { sharedTripId: true } } } },
      },
    });
    if (!assignment) throw new NotFoundException('No assignment for this request');
    // A released row is history. Calling release again (or on a request that has
    // since been completed / cancelled) used to rewrite the status back to
    // APPROVED and hand the car to the pool — a COMPLETED trip silently re-opened.
    if (assignment.releasedAt) {
      throw new BadRequestException('This assignment was already released — assign a vehicle instead');
    }
    if (!['APPROVED', 'IN_PROGRESS'].includes(assignment.request.status)) {
      throw new BadRequestException(`Cannot release from status ${assignment.request.status}`);
    }
    if (assignment.trip && assignment.trip.status === 'STARTED') {
      throw new BadRequestException('Trip already started — complete or cancel the trip first');
    }
    // Releasing a ride that left and never came back would unlink the car, send
    // the request back to APPROVED (then cancel it 2 h later) and wipe its
    // odometer on the next assign. Point Administration at the manual close.
    if (isOutOnRoad(assignment)) {
      throw new BadRequestException('Ride is still out — close it with the return km instead of releasing it');
    }
    if (await requestHasOpenReturnLeg(this.prisma, requestId)) {
      throw new ConflictException('Old vehicle is still returning to office — record its Back at Office first');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.carAssignment.update({
        where: { id: assignment.id },
        data: {
          releasedAt: new Date(), estimatedReturnAt: null, requesterDelayUntil: null, requesterDelayMinutes: null, requesterDelayAskedAt: null,
          pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null,
        },
      });
      await tx.carRequest.update({ where: { requestId }, data: { vehicleId: null, driverId: null, sharedTripId: null, status: 'APPROVED' } });
      // the partner that was riding with this one is now alone in its group
      await this.pruneSharedGroup(tx, assignment.request.carRequest?.sharedTripId ?? null);
      await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'APPROVED' } });
      // the car may still be held by another LIVE booking (a shared convoy member,
      // or the next trip the fleet already gave it) — hand it to the pool only
      // when nothing else is riding it. Same rule adminCancelApproved() applies.
      const activeStates: WorkflowStatus[] = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];
      const othersOnVehicle = await tx.carRequest.count({
        where: { vehicleId: assignment.vehicleId, requestId: { not: requestId }, request: { status: { in: activeStates } } },
      });
      if (othersOnVehicle === 0 && !(await hasOpenFerryTrip(tx, assignment.vehicleId))
        && !(await vehicleHasOpenReturnLeg(tx, assignment.vehicleId, { excludeRequestId: requestId }))) {
        await tx.vehicle.update({ where: { id: assignment.vehicleId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
      }
      if (assignment.driverId) {
        const othersForDriver = await tx.carRequest.count({
          where: { driverId: assignment.driverId, requestId: { not: requestId }, request: { status: { in: activeStates } } },
        });
        if (othersForDriver === 0 && !(await driverHasOpenReturnLeg(tx, assignment.driverId, { excludeRequestId: requestId }))) {
          await tx.driver.update({ where: { id: assignment.driverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
        }
      }
      await syncLegForAssignment(tx, assignment.id, {
        actorId: actor.userId, actorName: actor.username, changeType: 'RELEASE',
      });
    });

    await this.discardPendingCaptureAfterCommit(assignment.id, (assignment as any).pendingOdoPhoto ?? null);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_ASSIGNMENT_RELEASED', module: 'CARS', recordId: requestId,
    });

    // the DOCUMENT went IN_PROGRESS → APPROVED, not just the assignment
    this.push(requestId);
    return { success: true };
  }

  /** Drop the in-memory capture and pending file after a lifecycle transaction cleared the columns. */
  private async discardPendingCaptureAfterCommit(assignmentId: string, photoName?: string | null) {
    try {
      const tg: any = this.telegram;
      if (typeof tg?.discardPendingOdo === 'function') {
        await tg.discardPendingOdo(assignmentId, { dbAlreadyCleared: true, photoName: photoName ?? null });
      }
    } catch {
      /* the row is already cleared; memory/file cleanup is best effort */
    }
  }

  /**
   * Administration actions on APPROVED requests: cancel outright or shift the
   * time window (fleet plan changes). The requester is notified either way.
   * `origin` distinguishes the two callers — the workflow's cancel hook runs this
   * for a REQUESTER-initiated "I no longer need it", and the audit/notification
   * wording must say so instead of blaming Administration for a cancel the
   * requester themselves made.
   */
  async adminCancelApproved(
    requestId: string,
    comment: string | undefined,
    actor: Actor,
    origin: 'administration' | 'requester' = 'administration',
    opts: { allowBeforeDeparture?: boolean } = {},
  ) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: { include: { trip: true } } } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST') throw new NotFoundException('Car request not found');
    if (!['APPROVED', 'PENDING_APPROVAL', 'IN_PROGRESS'].includes(request.status)) {
      throw new BadRequestException(`Cannot cancel from status ${request.status}`);
    }
    if (await requestHasOpenReturnLeg(this.prisma, requestId)) {
      throw new ConflictException('Old vehicle is still returning to office — record its Back at Office first');
    }
    const cancelAssignment = request.carRequest?.assignment;
    // Q7 — the requester may cancel only before the car leaves. Once Depart is
    // recorded (even after Back at Office) only Administration may close/cancel.
    if (origin === 'requester' && cancelAssignment?.departedAt != null) {
      throw new BadRequestException('Requester cannot cancel after departure — ask Administration');
    }
    // A no-show End trip happens before Depart: Ready may have started the
    // trip mirror and recorded a start odometer, but the car is still at pickup.
    const beforeDeparture = opts.allowBeforeDeparture === true
      && !!cancelAssignment
      && !cancelAssignment.departedAt
      && !cancelAssignment.driverBackAtOfficeAt
      && cancelAssignment.endOdoAt == null
      && cancelAssignment.endOdoKm == null;
    if (!beforeDeparture) {
      if (cancelAssignment?.trip?.status === 'STARTED') {
        throw new BadRequestException('Trip already started — complete the trip first');
      }
      // B-C9: a Ready race (armed READY capture) or a ride that already left is
      // physically out even before the trip mirror exists. Never cancel it out
      // from under the driver; close it with the return km instead.
      if (cancelAssignment && isOutOnRoad(cancelAssignment)) {
        throw new BadRequestException('Ride is still out — close it with the return km instead of cancelling');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await this.releaseResourcesIfFree(tx, requestId, request.carRequest?.vehicleId, request.carRequest?.driverId);
      // release the assignment row (if any) so its booking window no longer blocks others
      if (request.carRequest?.assignment && request.carRequest.assignment.releasedAt === null) {
        if (beforeDeparture && request.carRequest.assignment.trip
          && request.carRequest.assignment.trip.status !== 'CANCELLED') {
          await tx.carTrip.update({
            where: { assignmentId: request.carRequest.assignment.id },
            data: { status: 'CANCELLED' },
          });
        }
        await tx.carAssignment.update({
          where: { id: request.carRequest.assignment.id },
          // the requester's wait stays on the row: CANCELLED is read by no
          // conflict/availability query — nothing has to be cleared for it
          data: {
            releasedAt: new Date(), estimatedReturnAt: null,
            pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null,
          },
        });
        await syncLegForAssignment(tx, request.carRequest.assignment.id, {
          actorId: actor.userId, actorName: actor.username, changeType: 'CANCEL',
        });
      }
      // clear vehicle links + mirror the new status on the CarRequest row so
      // availability checks / fleet overview immediately stop counting this booking
      await tx.carRequest.update({
        where: { requestId },
        data: { vehicleId: null, driverId: null, sharedTripId: null, status: 'CANCELLED' },
      });
      // a cancelled member leaves its partner alone → the survivor stops being shared
      await this.pruneSharedGroup(tx, request.carRequest?.sharedTripId ?? null);
      await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'CANCELLED' } });
      // (mirrored in the same transaction above)
    });

    if (request.carRequest?.assignment) {
      await this.discardPendingCaptureAfterCommit(
        request.carRequest.assignment.id,
        (request.carRequest.assignment as any).pendingOdoPhoto ?? null,
      );
    }
    // §24.7 item 3 — a cancelled APPROVED request no longer needs assignment.
    // Cleanup runs in the background so the cancel response never waits.
    this.telegram.resolveMirrorMessagesInBackground?.({ requestId, notificationTypes: ['APPROVED'] });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: origin === 'requester' ? 'CAR_CANCELLED_BY_REQUESTER' : 'CAR_ADMIN_CANCELLED',
      module: 'CARS', recordId: requestId,
      newValue: { comment, origin },
    });
    const cancelTpl = await resolveDriverTemplates(this.notifications);
    await this.notifications.notify({
      userId: request.requesterId, type: 'CANCELLED',
      title: origin === 'requester'
        ? fillTemplate(cancelTpl.carsCancelTitleRequester, { doc: request.docNumber })
        : fillTemplate(cancelTpl.carsCancelTitleAdmin, { doc: request.docNumber }),
      body: origin === 'requester'
        ? comment || cancelTpl.carsCancelBodyRequester
        : comment || cancelTpl.carsCancelBodyAdmin,
      link: `/requests/${requestId}`, requestId,
    });
    // the assigned driver doesn't hold an AMS account — reply to their Telegram directly
    // origin travels with the notice: the driver must read "cancelled by the
    // requester" when that is what happened, not be told Administration did it
    await this.telegram.notifyDriverOfCancellation(requestId, request.docNumber, comment, origin);
    this.push(requestId); // status + freed car repaint everywhere
    return { success: true };
  }

  /**
   * Q12 — preview the trips affected by changing this request's car/driver or by
   * a breakdown. Read-only: nothing is reassigned automatically; Administration
   * decides. Returns other live bookings for the target vehicle/driver, the
   * driver clash (if any) and shared-group members.
   */
  async changeImpact(requestId: string, opts: { vehicleId?: string; driverId?: string } = {}) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: { include: { trip: true } }, vehicle: true, driver: true } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST' || !request.carRequest) throw new NotFoundException('Car request not found');
    const cr = request.carRequest;
    const targetVehicleId = opts.vehicleId || cr.vehicleId || cr.assignment?.vehicleId || null;
    const targetDriverId = opts.driverId !== undefined ? (opts.driverId || null) : (cr.driverId ?? cr.assignment?.driverId ?? null);
    const sharedTripId = cr.sharedTripId ?? null;
    // Reassign leaves the shared group, so the preview counts this request only.
    const targetVehicle = targetVehicleId && typeof (this.prisma as any).vehicle?.findUnique === 'function'
      ? await this.prisma.vehicle.findUnique({
          where: { id: targetVehicleId },
          select: { vehicleNo: true, capacity: true },
        })
      : null;
    const seatCapacity = targetVehicle
      ? await this.sharedSeatLoad(this.prisma, {
          requestId,
          passengers: Math.max(1, cr.passengers ?? 1),
          sharedTripId: null,
          vehicle: targetVehicle,
        })
      : null;
    const activeStates: WorkflowStatus[] = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];

    const sharedWith: Array<{ requestId: string; docNumber: string | null }> = sharedTripId
      ? (await this.prisma.carRequest.findMany({
          where: { sharedTripId, requestId: { not: requestId } },
          select: { requestId: true, request: { select: { docNumber: true } } },
        })).map((r: any) => ({ requestId: r.requestId, docNumber: r.request?.docNumber ?? null }))
      : [];

    const or: any[] = [];
    if (targetVehicleId) or.push({ vehicleId: targetVehicleId });
    if (targetDriverId) or.push({ driverId: targetDriverId });
    const related: any[] = or.length ? await this.prisma.carRequest.findMany({
      where: { requestId: { not: requestId }, request: { status: { in: activeStates } }, OR: or },
      select: {
        requestId: true, startDate: true, endDate: true, destination: true, vehicleId: true, driverId: true,
        request: { select: { docNumber: true } },
        vehicle: { select: { vehicleNo: true } },
        driver: { select: { name: true } },
      },
      orderBy: { startDate: 'asc' },
      take: 20,
    }) : [];
    const returningLegs = or.length ? await openReturnLegs(this.prisma, {
      requestId: { not: requestId },
      OR: or,
    }, {
      requestId: true, vehicleId: true, driverId: true, departedAt: true, assignedAt: true,
      request: { select: { docNumber: true } },
      vehicle: { select: { vehicleNo: true } },
      driver: { select: { name: true } },
    }) : [];
    const affectedTrips = [
      ...related.map((r: any) => ({
        requestId: r.requestId,
        docNumber: r.request?.docNumber ?? null,
        destination: r.destination,
        startDate: r.startDate,
        endDate: r.endDate,
        vehicleId: r.vehicleId,
        vehicleNo: r.vehicle?.vehicleNo ?? null,
        driverId: r.driverId,
        driverName: r.driver?.name ?? null,
        affects: [r.vehicleId === targetVehicleId ? 'vehicle' : null, r.driverId === targetDriverId ? 'driver' : null].filter(Boolean),
      })),
      ...returningLegs.map((l: any) => {
        const at = l.departedAt ?? l.assignedAt;
        return {
          requestId: l.requestId,
          docNumber: l.request?.docNumber ?? null,
          destination: 'Old vehicle returning to office',
          startDate: at,
          endDate: at,
          vehicleId: l.vehicleId,
          vehicleNo: l.vehicle?.vehicleNo ?? null,
          driverId: l.driverId,
          driverName: l.driver?.name ?? null,
          affects: [l.vehicleId === targetVehicleId ? 'vehicle' : null, l.driverId === targetDriverId ? 'driver' : null].filter(Boolean),
          returningLeg: true,
        };
      }),
    ];

    const clash: any = targetDriverId
      ? await this.driverClash(targetDriverId, { start: cr.startDate, end: cr.endDate }, { excludeRequestId: requestId, sharedTripId }).catch(() => null)
      : null;
    return {
      requestId,
      docNumber: request.docNumber,
      vehicleId: targetVehicleId,
      driverId: targetDriverId,
      sharedTripId,
      sharedWith,
      affectedTrips,
      seatCapacity,
      driverConflict: clash ? { docNumber: clash.request?.docNumber ?? null, startDate: clash.startDate, endDate: clash.endDate } : null,
    };
  }

  /**
   * Read-only seat-capacity preview for the Assign/Join dialog. Warning only:
   * no writes, no audit row, and it never blocks an assignment. With
   * shareWithRequestId it previews joining that live trip's shared group.
   */
  async seatPreview(
    requestId: string,
    opts: { vehicleId?: string; shareWithRequestId?: string } = {},
  ) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: true },
    });
    if (!request || request.docType !== 'CAR_REQUEST' || !request.carRequest) {
      throw new NotFoundException('Car request not found');
    }
    const cr = request.carRequest;
    const targetVehicleId = opts.vehicleId || cr.vehicleId || null;
    if (!targetVehicleId) return null;
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: targetVehicleId },
      select: { vehicleNo: true, capacity: true },
    });
    if (!vehicle) return null;
    const passengers = Math.max(1, cr.passengers ?? 1);
    let sharedTripId = cr.sharedTripId ?? null;
    let extraPassengers = 0;
    let shared = !!sharedTripId;
    if (opts.shareWithRequestId && opts.shareWithRequestId !== requestId) {
      const partner = await this.prisma.carRequest.findUnique({
        where: { requestId: opts.shareWithRequestId },
        select: { passengers: true, sharedTripId: true },
      });
      if (partner) {
        shared = true;
        if (partner.sharedTripId) {
          sharedTripId = partner.sharedTripId;
          extraPassengers = 0;
        } else {
          sharedTripId = null;
          extraPassengers = Math.max(1, partner.passengers ?? 1);
        }
      }
    }
    return this.sharedSeatLoad(this.prisma, {
      requestId,
      passengers,
      sharedTripId,
      extraPassengers,
      shared,
      vehicle,
    });
  }

  /** Free a vehicle/driver only when no other live booking still uses them. */
  private async releaseResourcesIfFree(
    tx: any,
    requestId: string,
    vehicleId: string | null | undefined,
    driverId: string | null | undefined,
  ) {
    const activeStates: WorkflowStatus[] = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];
    if (vehicleId) {
      const others = await tx.carRequest.count({
        where: { vehicleId, requestId: { not: requestId }, request: { status: { in: activeStates } } },
      });
      const otherAssignments = typeof tx.carAssignment?.count === 'function'
        ? await tx.carAssignment.count({ where: { vehicleId, requestId: { not: requestId }, releasedAt: null, request: { status: { in: activeStates } } } })
        : 0;
      if (others === 0 && otherAssignments === 0 && !(await hasOpenFerryTrip(tx, vehicleId))
        && !(await vehicleHasOpenReturnLeg(tx, vehicleId, { excludeRequestId: requestId }))) {
        await tx.vehicle.update({ where: { id: vehicleId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
      }
    }
    if (driverId) {
      const otherTrips = await tx.carRequest.count({
        where: { driverId, requestId: { not: requestId }, request: { status: { in: activeStates } } },
      });
      const otherAssignments = typeof tx.carAssignment?.count === 'function'
        ? await tx.carAssignment.count({ where: { driverId, requestId: { not: requestId }, releasedAt: null, request: { status: { in: activeStates } } } })
        : 0;
      if (otherTrips === 0 && otherAssignments === 0
        && !(await driverHasOpenReturnLeg(tx, driverId, { excludeRequestId: requestId }))) {
        await tx.driver.update({ where: { id: driverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
      }
    }
  }

  /** One maintenance asset per vehicle + an OPEN CORRECTIVE record for a broken car. */
  private async openVehicleMaintenance(
    tx: any,
    opts: {
      vehicleId: string;
      vehicle?: { vehicleNo?: string | null; brandModel?: string | null } | null;
      maintenanceCode: string;
      now: Date;
      problem: string;
      note: string;
      createdById: string;
    },
  ): Promise<{ assetCode: string; maintenanceCode: string }> {
    const vehicleNo = opts.vehicle?.vehicleNo ?? opts.vehicleId;
    const assetCode = `VEH-${vehicleNo}`;
    let asset = await tx.asset.findUnique({ where: { assetCode } });
    if (!asset) {
      asset = await tx.asset.create({
        data: {
          assetCode,
          vehicleId: opts.vehicleId,
          name: `Fleet vehicle ${vehicleNo}${opts.vehicle?.brandModel ? ` — ${opts.vehicle.brandModel}` : ''}`,
          brand: opts.vehicle?.brandModel ?? null,
          status: 'MAINTENANCE',
          description: 'Fleet vehicle maintenance history (auto-created from car trip)',
        },
      });
    } else {
      await tx.asset.update({ where: { id: asset.id }, data: { status: 'MAINTENANCE', vehicleId: opts.vehicleId } });
    }
    await tx.maintenanceRecord.create({
      data: {
        code: opts.maintenanceCode,
        assetId: asset.id,
        type: 'CORRECTIVE',
        status: 'OPEN',
        date: opts.now,
        problem: opts.problem,
        note: opts.note,
        createdById: opts.createdById,
      },
    });
    return { assetCode: asset.assetCode, maintenanceCode: opts.maintenanceCode };
  }

  /**
   * Phase 5 — driver reports a breakdown after departure. The active leg stays
   * on the same request and the trip moves to WAITING_REPLACEMENT until
   * Administration assigns another car or closes the request INCOMPLETE.
   */
  async reportIssue(
    requestId: string,
    data: { reason?: string; location?: string; endOdoKm?: number | string; photo?: { buffer: Buffer; size?: number } },
    actor: { userId?: string; username: string },
  ) {
    const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
    const location = typeof data.location === 'string' ? data.location.trim() : '';
    if (!reason) throw new BadRequestException('reason is required to report an issue');
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: { include: { trip: true } } } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST' || !request.carRequest) throw new NotFoundException('Car request not found');
    if (request.status !== 'IN_PROGRESS') {
      throw new BadRequestException(`Only IN_PROGRESS requests can report an issue (current: ${request.status})`);
    }
    const assignment = request.carRequest.assignment;
    if (!assignment || assignment.releasedAt !== null) throw new BadRequestException('No active assignment to report an issue for');
    if ((assignment as any).issueReportedAt) throw new ConflictException('An issue is already reported — waiting for replacement');
    if ((assignment as any).trip?.status === 'WAITING_HANDOVER') {
      throw new BadRequestException('Handover in progress — finish Take Over / Hand Over before reporting an issue');
    }
    if ((assignment as any).departedAt == null) {
      throw new BadRequestException('Report issue after departure — before departure use Release or cancel');
    }
    const rawKm = data.endOdoKm === undefined || data.endOdoKm === null ? '' : String(data.endOdoKm).trim();
    const km = rawKm === '' ? null : Number(rawKm);
    if (km != null && (!Number.isInteger(km) || km < 0)) {
      throw new BadRequestException('Enter the car A end odometer as whole kilometres');
    }
    if (data.photo && km == null) throw new BadRequestException('Enter the car A end odometer with its photo');
    if (km != null && !data.photo && !(assignment as any).endOdoPhoto) {
      throw new BadRequestException('Attach the odometer photo for the end odometer');
    }
    const now = new Date();
    const actorId = actor.userId || undefined;
    let storedPhoto: string | null = (assignment as any).endOdoPhoto ?? null;
    if (data.photo) {
      const stored = await this.odo.storePhoto(
        'assignment', data.photo, storedPhoto, undefined, (assignment as any).startOdoPhoto ?? null,
      );
      storedPhoto = stored.stored;
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.carAssignment.update({
        where: { id: assignment.id },
        data: {
          issueReportedAt: now,
          issueReason: reason,
          issueLocation: location || null,
          ...(km != null ? { endOdoKm: km, endOdoPhoto: storedPhoto, endOdoAt: now } : {}),
        } as any,
      });
      if (assignment.trip) {
        await tx.carTrip.update({ where: { assignmentId: assignment.id }, data: { status: 'WAITING_REPLACEMENT' as any } });
      }
      const legSync = await syncLegForAssignment(tx, assignment.id, {
        actorId, actorName: actor.username, reason, changeType: 'ISSUE_REPORTED',
      });
      if (legSync?.skipped && legSync.reason === 'flag_off') {
        await tx.tripChangeLog.create({
          data: {
            requestId, assignmentId: assignment.id, changeType: 'ISSUE_REPORTED',
            actorId, actorName: actor.username, reason,
            before: { status: mapLegStatus(assignment, assignment.trip), endOdoKm: assignment.endOdoKm ?? null },
            after: { status: 'WAITING_REPLACEMENT', ...(km != null ? { endOdoKm: km } : {}) },
          },
        });
      }
    });
    await this.audit.log({
      userId: actorId, username: actor.username,
      action: 'CAR_ISSUE_REPORTED', module: 'CARS', recordId: requestId,
      newValue: { reason, location: location || null, endOdoKm: km, hasPhoto: !!storedPhoto },
    });
    // Phase 7 (b3): the issue puts the request in WAITING_REPLACEMENT; the
    // existing requester+admin notices keep their call sites and only switch
    // to the new type (no second/duplicate notice). Audit action stays CAR_ISSUE_REPORTED.
    const issueType = 'CAR_WAITING_REPLACEMENT' as any;
    const issueTpl = await resolveDriverTemplates(this.notifications);
    const details =
      (location ? fillTemplate(issueTpl.carIssueLocationPart, { location }) : '') +
      (km != null ? fillTemplate(issueTpl.carIssueEndOdoPart, { km }) : '');
    await this.notifications.notify({
      userId: request.requesterId,
      type: issueType,
      title: fillTemplate(issueTpl.carIssueRequesterTitle, { doc: request.docNumber }),
      body: fillTemplate(issueTpl.carIssueRequesterBody, { reason, details }),
      link: `/requests/${requestId}`, requestId,
    });
    const admins = typeof (this.permissions as any)?.usersWithPermissions === 'function'
      ? await this.permissions.usersWithPermissions(['cars.assign'])
      : [];
    const adminRecipients = admins.filter((id: string) => id !== request.requesterId && id !== actor.userId);
    if (adminRecipients.length > 0 && typeof (this.notifications as any).notifyMany === 'function') {
      await this.notifications.notifyMany(adminRecipients, {
        type: issueType,
        title: fillTemplate(issueTpl.carIssueAdminTitle, { doc: request.docNumber }),
        body: fillTemplate(issueTpl.carIssueAdminBody, { reason, details }),
        link: `/requests/${requestId}`, requestId,
      });
    }
    this.push(requestId);
    return { success: true, status: 'WAITING_REPLACEMENT', assignmentId: assignment.id };
  }

  /**
   * Phase 5 — Administration assigns a replacement car after a reported issue.
   * The old car goes UNDER_MAINTENANCE, the request gets a fresh leg/driver
   * cycle, and the started trip mirror restarts at NOT_STARTED.
   */
  async assignReplacement(
    requestId: string,
    data: { vehicleId?: string; driverId?: string; reason?: string },
    actor: Actor,
  ) {
    const vehicleId = data.vehicleId;
    if (!vehicleId) throw new BadRequestException('vehicleId is required for a replacement car');
    const reason = typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim() : 'Replacement for reported issue';
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: { include: { trip: true, activeLeg: true } }, vehicle: true } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST' || !request.carRequest) throw new NotFoundException('Car request not found');
    if (request.status !== 'IN_PROGRESS') {
      throw new BadRequestException(`Only IN_PROGRESS requests can get a replacement (current: ${request.status})`);
    }
    const cr = request.carRequest;
    const assignment = cr.assignment;
    if (!assignment || assignment.releasedAt !== null) throw new BadRequestException('No active assignment to replace');
    const wasStarted = isAssignmentStarted(assignment);
    if (!(assignment as any).issueReportedAt) throw new BadRequestException('No issue is reported on this assignment');
    if (assignment.trip?.status === 'WAITING_HANDOVER') {
      throw new ConflictException('A driver handover is in progress — finish it before assigning a replacement');
    }
    const oldVehicleId = cr.vehicleId ?? assignment.vehicleId;
    if (vehicleId === oldVehicleId) throw new BadRequestException('Pick a different vehicle as the replacement');
    if (cr.driverRequired === false && data.driverId) {
      throw new BadRequestException('This request is self-drive — a car only');
    }
    const newDriverId = data.driverId ?? null;
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId } });
    if (!vehicle) throw new NotFoundException('Vehicle not found');
    if (vehicle.status === 'OUT_OF_SERVICE' || vehicle.status === 'UNDER_MAINTENANCE') {
      throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is ${vehicle.status}`);
    }
    await this.assertDispatchCompliant(vehicle, newDriverId ?? assignment.driverId, 'assign');
    await this.assertVehicleNotHeld(this.prisma, vehicleId, vehicle.vehicleNo);
    if (await hasOpenFerryTrip(this.prisma, vehicleId)) {
      throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is out on an open ferry trip — close it before assigning`);
    }
    if (newDriverId && (await driverHasOpenFerryTrip(this.prisma, newDriverId))) {
      throw new ConflictException('Driver is out on an open ferry trip — finish or cancel it before assigning');
    }
    const blocked = await this.prisma.vehicleUnavailability.findFirst({
      where: { vehicleId, status: 'ACTIVE', startsAt: { lt: cr.endDate }, endsAt: { gt: cr.startDate } },
      select: { startsAt: true, endsAt: true, reason: true },
    });
    if (blocked) {
      throw new ConflictException(`Vehicle ${vehicle.vehicleNo} is unavailable over this trip window`);
    }
    if (newDriverId && newDriverId !== assignment.driverId) {
      const clash = await this.driverClash(newDriverId, { start: cr.startDate, end: cr.endDate }, { excludeRequestId: requestId });
      if (clash) {
        throw new ConflictException(`Driver is already assigned to ${clash.request.docNumber} over this trip window — pick another driver`);
      }
    }
    const oldDriverId = assignment.driverId;
    const oldVehicle = cr.vehicle ?? null;
    const oldVehicleNo = oldVehicle?.vehicleNo ?? oldVehicleId;
    const issueReason = (assignment as any).issueReason ?? 'Reported issue';
    const issueLocation = (assignment as any).issueLocation ?? null;
    const now = new Date();
    const maintenanceCode = await this.numbering.next('MRC', now, 2);
    let maintenanceAssetCode = '';
    await this.prisma.$transaction(async (tx) => {
      if (newDriverId && (await driverHasOpenFerryTrip(tx, newDriverId))) {
        throw new ConflictException('Driver is out on an open ferry trip — finish or cancel it before assigning');
      }
      const maintenance = await this.openVehicleMaintenance(tx, {
        vehicleId: oldVehicleId,
        vehicle: oldVehicle,
        maintenanceCode,
        now,
        problem: issueReason,
        note: `Replacement assigned for ${request.docNumber}: ${issueReason}${issueLocation ? ` at ${issueLocation}` : ''}`,
        createdById: actor.userId,
      });
      maintenanceAssetCode = maintenance.assetCode;
      await tx.vehicle.update({ where: { id: oldVehicleId }, data: { status: 'UNDER_MAINTENANCE' } });
      await tx.vehicle.update({ where: { id: vehicleId }, data: { status: 'IN_USE' } });
      if (oldDriverId && oldDriverId !== newDriverId) {
        await this.releaseResourcesIfFree(tx, requestId, null, oldDriverId);
      }
      if (newDriverId) {
        await tx.driver.update({ where: { id: newDriverId }, data: { status: 'ON_TRIP' } }).catch(() => undefined);
      }
      await tx.carAssignment.update({
        where: { id: assignment.id },
        data: {
          carRequestId: cr.id,
          vehicleId,
          driverId: newDriverId,
          assignedById: actor.userId,
          assignedAt: new Date(),
          releasedAt: null,
          estimatedReturnAt: null,
          requesterDelayUntil: null,
          requesterDelayMinutes: null,
          requesterDelayAskedAt: null,
          requesterArrivedAt: null,
          driverNotedAt: null,
          driverArrivedAt: null,
          departedAt: null,
          requesterReadyAt: null,
          requesterEtaCardSentAt: null,
          driverBackAtOfficeAt: null,
          telegramMessageId: null,
          startOdoKm: null,
          startOdoPhoto: null,
          startOdoAt: null,
          endOdoKm: null,
          endOdoPhoto: null,
          endOdoAt: null,
          odoNudgeAt: null,
          odoReadKm: null,
          odoReadAt: null,
          odoReadSource: null,
          odoReadConfidence: null,
          odoCheckedAt: null,
          issueReportedAt: null,
          issueReason: null,
          issueLocation: null,
        } as any,
      });
      if (assignment.trip) {
        await tx.carTrip.update({
          where: { assignmentId: assignment.id },
          data: { status: 'NOT_STARTED', startMileage: null, endMileage: null, startedAt: null, completedAt: null, remarks: null },
        });
      }
      await tx.carRequest.update({
        where: { requestId },
        data: { vehicleId, driverId: newDriverId, sharedTripId: null },
      });
      await this.pruneSharedGroup(tx, cr.sharedTripId);
      const legSync = await syncLegForAssignment(tx, assignment.id, {
        actorId: actor.userId, actorName: actor.username, reason, changeType: 'REPLACEMENT', newCycle: true,
      });
      if (legSync?.skipped && legSync.reason === 'flag_off') {
        await tx.tripChangeLog.create({
          data: {
            requestId, assignmentId: assignment.id, changeType: 'REPLACEMENT',
            actorId: actor.userId, actorName: actor.username, reason,
            before: { vehicleId: oldVehicleId, driverId: oldDriverId ?? null, status: 'WAITING_REPLACEMENT' },
            after: { vehicleId, driverId: newDriverId, status: 'ASSIGNED' },
          },
        });
      }
    });
    if (isDriverCardDue(cr.startDate) || wasStarted) {
      await this.telegram.sendAssignment(assignment.id).catch(() => undefined);
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_REPLACEMENT_ASSIGNED', module: 'CARS', recordId: requestId,
      oldValue: { vehicleId: oldVehicleId, driverId: oldDriverId ?? null },
      newValue: {
        vehicleId, driverId: newDriverId, reason,
        oldVehicleStatus: 'UNDER_MAINTENANCE',
        maintenanceCode, maintenanceAssetCode,
      },
    });
    const newDriver = newDriverId && typeof (this.prisma as any).driver?.findUnique === 'function'
      ? await this.prisma.driver.findUnique({ where: { id: newDriverId }, select: { name: true } }).catch(() => null)
      : null;
    const replTpl = await resolveDriverTemplates(this.notifications);
    await this.notifications.notify({
      userId: request.requesterId,
      type: 'CAR_REPLACEMENT_ASSIGNED' as any,
      title: fillTemplate(replTpl.carReplacementAssignedTitle, { doc: request.docNumber }),
      body: fillTemplate(replTpl.carReplacementAssignedBody, {
        vehicle: vehicle.vehicleNo,
        model: vehicle.brandModel ?? '',
        driverNote: newDriver?.name ? fillTemplate(replTpl.carReplacementDriverNote, { driver: newDriver.name }) : '',
        oldVehicle: oldVehicleNo,
        code: maintenanceCode,
      }),
      link: `/requests/${requestId}`, requestId,
    });
    // Phase 7 (b3): if the replaced leg held only a start reading, that reading
    // is SUPERSEDED — notify the old driver's linked account only, no duplicate.
    const oldLegForOdo = (assignment as any).activeLeg ?? null;
    if (oldLegForOdo && oldLegForOdo.startOdoKm != null && oldLegForOdo.endOdoKm == null
      && oldLegForOdo.departedAt == null && oldLegForOdo.driverBackAtOfficeAt == null && oldDriverId) {
      const oldDriverUser = typeof (this.prisma as any).driver?.findUnique === 'function'
        ? await this.prisma.driver.findUnique({
            where: { id: oldDriverId },
            select: { employee: { select: { user: { select: { id: true } } } } },
          }).catch(() => null)
        : null;
      const oldDriverUserId = (oldDriverUser as any)?.employee?.user?.id;
      if (oldDriverUserId) {
        await this.notifications.notify({
          userId: oldDriverUserId,
          type: 'CAR_ODO_SUPERSEDED' as any,
          title: fillTemplate(replTpl.carOdoSupersededTitle, { doc: request.docNumber }),
          body: fillTemplate(replTpl.carOdoSupersededBody, {
            km: oldLegForOdo.startOdoKm,
            vehicle: oldVehicleNo ?? vehicle.vehicleNo,
          }),
          link: `/requests/${requestId}`, requestId,
        });
      }
    }
    this.push(requestId);
    return this.prisma.carAssignment.findUnique({ where: { requestId }, include: { vehicle: true, driver: true } });
  }

  /**
   * Q7 — Administration-only close when no replacement car is available.
   * Requires a reason, releases the car/driver without faking a return reading,
   * marks request + car request INCOMPLETE and records the audit trail.
   */
  async markIncomplete(requestId: string, reason: string | undefined, actor: Actor) {
    const note = typeof reason === 'string' ? reason.trim() : '';
    if (!note) throw new BadRequestException('reason is required to mark a request INCOMPLETE');
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: { include: { trip: true } }, vehicle: true } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST') throw new NotFoundException('Car request not found');
    if (request.status !== 'IN_PROGRESS') {
      throw new BadRequestException(`Only IN_PROGRESS requests can be marked INCOMPLETE (current: ${request.status})`);
    }
    const cr = request.carRequest;
    const returnState = await requestReturningLegState(this.prisma, requestId);
    if (returnState === 'swap') {
      throw new ConflictException('Old vehicle is still returning to office — record its Back at Office first');
    }
    const orphanReturning = returnState === 'orphan';
    const assignment = cr?.assignment as any;
    const broken = !!assignment?.issueReportedAt;
    const brokenVehicleId = broken ? cr?.vehicleId ?? assignment?.vehicleId ?? null : null;
    const now = new Date();
    const maintenanceCode = brokenVehicleId ? await this.numbering.next('MRC', now, 2) : '';
    let maintenanceAssetCode = '';
    const cancelledReturningLegs: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      // Orphan swap (old leg RETURNING, no new leg): cancel the open old leg so
      // the car/driver are free and the request can close INCOMPLETE.
      if (orphanReturning) {
        const legs = typeof tx.carTripLeg?.findMany === 'function'
          ? await tx.carTripLeg.findMany({
              where: { requestId, status: RETURNING_LEG_STATUS, driverBackAtOfficeAt: null },
              select: { id: true },
            })
          : [];
        for (const l of Array.isArray(legs) ? legs : []) {
          await tx.carTripLeg.update({
            where: { id: l.id },
            data: {
              status: 'CANCELLED',
              releasedAt: now,
              pendingOdoStage: null,
              pendingOdoPhoto: null,
              pendingOdoFileId: null,
              pendingOdoKm: null,
              pendingOdoAt: null,
            },
          });
          cancelledReturningLegs.push(l.id);
        }
      }
      if (brokenVehicleId) {
        const issueReason = assignment?.issueReason ?? 'Reported issue';
        const issueLocation = assignment?.issueLocation ?? null;
        const maintenance = await this.openVehicleMaintenance(tx, {
          vehicleId: brokenVehicleId,
          vehicle: cr?.vehicle ?? null,
          maintenanceCode,
          now,
          problem: issueReason,
          note: `Request marked INCOMPLETE: ${note}${issueLocation ? ` · Reported at ${issueLocation}` : ''}`,
          createdById: actor.userId,
        });
        maintenanceAssetCode = maintenance.assetCode;
        await tx.vehicle.update({ where: { id: brokenVehicleId }, data: { status: 'UNDER_MAINTENANCE' } });
        await this.releaseResourcesIfFree(tx, requestId, null, cr?.driverId);
      } else {
        await this.releaseResourcesIfFree(tx, requestId, cr?.vehicleId, cr?.driverId);
      }
      if (cr?.assignment && cr.assignment.releasedAt === null) {
        if (cr.assignment.trip && cr.assignment.trip.status !== 'COMPLETED' && cr.assignment.trip.status !== 'CANCELLED') {
          await tx.carTrip.update({ where: { assignmentId: cr.assignment.id }, data: { status: 'CANCELLED' } });
        }
        await tx.carAssignment.update({ where: { id: cr.assignment.id }, data: { releasedAt: new Date(), estimatedReturnAt: null } });
        if (!orphanReturning) {
          await syncLegForAssignment(tx, cr.assignment.id, {
            actorId: actor.userId, actorName: actor.username, reason: note, changeType: 'INCOMPLETE',
          });
        }
      }
      await tx.carRequest.update({
        where: { requestId },
        data: { vehicleId: null, driverId: null, sharedTripId: null, status: 'INCOMPLETE' as any },
      });
      await this.pruneSharedGroup(tx, cr?.sharedTripId ?? null);
      await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'INCOMPLETE' as any } });
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_REQUEST_INCOMPLETE', module: 'CARS', recordId: requestId,
      oldValue: { status: request.status },
      newValue: {
        status: 'INCOMPLETE', reason: note,
        ...(cancelledReturningLegs.length ? { cancelledReturningLegs } : {}),
        ...(maintenanceCode ? { maintenanceCode, maintenanceAssetCode, vehicleStatus: 'UNDER_MAINTENANCE' } : {}),
      },
    });
    const incompleteTpl = await resolveDriverTemplates(this.notifications);
    await this.notifications.notify({
      userId: request.requesterId,
      type: 'CAR_REQUEST_INCOMPLETE' as any,
      title: fillTemplate(incompleteTpl.carRequestIncompleteTitle, { doc: request.docNumber }),
      body: fillTemplate(incompleteTpl.carRequestIncompleteBody, { reason: note }),
      link: `/requests/${requestId}`, requestId,
    });
    this.push(requestId);
    return {
      success: true, status: 'INCOMPLETE',
      ...(maintenanceCode ? { maintenanceCode, maintenanceAssetCode } : {}),
    };
  }

  /** Best-effort Telegram card refresh from a service transition. */
  private async callTelegram(method: string, ...args: any[]) {
    const fn = (this.telegram as any)?.[method];
    if (typeof fn !== 'function') return;
    try {
      await fn.apply(this.telegram, args);
    } catch {
      /* card refresh must never break the state change */
    }
  }

  /**
   * Phase 4 — new driver taps Take Over on a handover leg.
   * C3 (READY): confirms takeover and keeps the start odometer.
   * C4 (WAITING_HANDOVER): stores the handover odometer + photo and completes
   * the handover when the previous driver has already tapped Hand Over.
   */
  async takeOver(
    legId: string,
    actor: { username: string },
    data?: { km?: number; photo?: { buffer: Buffer; size: number } },
  ) {
    const leg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: legId },
      include: {
        driver: true,
        assignment: { include: { trip: true } },
        request: { select: { id: true, status: true } },
      },
    });
    if (!leg) throw new NotFoundException('Handover leg not found');
    const a = leg.assignment;
    if (!a || a.activeLegId !== legId) {
      throw new ConflictException('This trip was already changed — use the newest card');
    }
    if (a.releasedAt !== null || leg.request?.status !== 'IN_PROGRESS') {
      throw new BadRequestException('This trip is no longer live');
    }
    const oldLegId: string | null = leg.handoverFromLegId ?? null;
    if (leg.status === 'READY' && oldLegId && a.trip?.status !== 'WAITING_HANDOVER') {
      if (leg.takeoverAt) {
        return { completed: true, alreadyDone: true, assignmentId: a.id, requestId: a.requestId, status: 'READY' };
      }
      const upd = await this.prisma.carTripLeg.updateMany({
        where: { id: legId, takeoverAt: null },
        data: { takeoverAt: new Date() } as any,
      });
      if (!upd.count) {
        return { completed: true, alreadyDone: true, assignmentId: a.id, requestId: a.requestId, status: 'READY' };
      }
      await this.audit.log({
        username: actor.username,
        action: 'DRIVER_TOOK_OVER', module: 'CARS', recordId: a.requestId,
        newValue: { legId, handoverFromLegId: oldLegId, condition: 'C3' },
      });
      await this.callTelegram('onHandoverCompleted', a.id);
      return { completed: true, assignmentId: a.id, requestId: a.requestId, status: 'READY' };
    }
    if (leg.handoverOdoAt != null && leg.status !== 'WAITING_HANDOVER') {
      return { completed: true, alreadyDone: true, assignmentId: a.id, requestId: a.requestId, status: leg.status };
    }
    if (leg.status !== 'WAITING_HANDOVER' && a.trip?.status !== 'WAITING_HANDOVER') {
      throw new BadRequestException('No handover is waiting on this leg');
    }
    if (!oldLegId) throw new ConflictException('This handover has no previous leg');
    if (leg.handoverOdoAt != null) {
      return { completed: false, alreadyDone: true, assignmentId: a.id, requestId: a.requestId, status: 'WAITING_HANDOVER' };
    }
    const rawKm = data?.km;
    if (rawKm == null || !data?.photo) {
      throw new BadRequestException('Take over with the handover odometer reading and its photo');
    }
    const km = Number(rawKm);
    if (!Number.isInteger(km) || km < 0 || km > 9_999_999) {
      throw new BadRequestException('Enter the handover odometer as whole kilometres');
    }
    if (a.startOdoKm != null && km < a.startOdoKm) {
      throw new BadRequestException(`Handover reading (${km.toLocaleString()} km) cannot be less than the departure reading (${a.startOdoKm.toLocaleString()} km)`);
    }
    if (a.startOdoKm != null && km > a.startOdoKm + CarsService.MAX_TRIP_KM) {
      throw new BadRequestException(`Handover reading (${km.toLocaleString()} km) is more than ${CarsService.MAX_TRIP_KM} km above the departure reading (${a.startOdoKm.toLocaleString()} km) — check the number`);
    }
    const stored = await this.odo.storePhoto(
      'assignment', data.photo, leg.handoverOdoPhoto ?? null, undefined, a.startOdoPhoto ?? null,
    );
    const now = new Date();
    let result: any = { completed: false, assignmentId: a.id, requestId: a.requestId, oldLegId, status: 'WAITING_HANDOVER' };
    await this.prisma.$transaction(async (tx) => {
      const upd = await tx.carTripLeg.updateMany({
        where: { id: legId, handoverOdoAt: null },
        data: { handoverOdoKm: km, handoverOdoPhoto: stored.stored, handoverOdoAt: now, takeoverAt: now } as any,
      });
      if (!upd.count) {
        result = { ...result, alreadyDone: true };
        return;
      }
      const completed = await this.finalizeHandover(tx, legId, oldLegId, { actorName: actor.username });
      if (completed) result = completed;
    });
    await this.audit.log({
      username: actor.username,
      action: 'CAR_HANDOVER_ODOMETER_RECORDED', module: 'CARS', recordId: a.requestId,
      newValue: { legId, oldLegId, handoverOdoKm: km, completed: !!result.completed },
    });
    if (result.completed) {
      await this.audit.log({
        username: actor.username,
        action: 'CAR_HANDOVER_COMPLETED', module: 'CARS', recordId: a.requestId,
        newValue: { legId, oldLegId, handoverOdoKm: km, condition: 'C4' },
      });
      await this.callTelegram('onHandoverCompleted', a.id, oldLegId);
    }
    return result;
  }

  /**
   * Phase 4 — previous driver taps Hand Over on the old leg. Records the
   * confirmation and completes the handover if the new driver's Take Over
   * odometer is already in.
   */
  async acknowledgeHandover(oldLegId: string, actor: { username: string }) {
    const oldLeg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: oldLegId },
      include: { assignment: true },
    });
    if (!oldLeg) throw new NotFoundException('Handover leg not found');
    const a = oldLeg.assignment;
    if (!a) throw new NotFoundException('No active assignment for this handover');
    if (oldLeg.status === 'COMPLETED' && oldLeg.handoverConfirmedAt) {
      return { completed: true, alreadyDone: true, assignmentId: a.id, requestId: a.requestId };
    }
    if (oldLeg.status !== 'DEPARTED') {
      throw new ConflictException('No handover is pending for this leg');
    }
    const newLegId = a.activeLegId;
    if (!newLegId || newLegId === oldLegId) throw new ConflictException('No handover is pending for this leg');
    let alreadyDone = false;
    if (oldLeg.handoverConfirmedAt) {
      alreadyDone = true;
    } else {
      const upd = await this.prisma.carTripLeg.updateMany({
        where: { id: oldLegId, handoverConfirmedAt: null },
        data: { handoverConfirmedAt: new Date() } as any,
      });
      if (upd.count) {
        await this.audit.log({
          username: actor.username,
          action: 'DRIVER_HANDED_OVER', module: 'CARS', recordId: a.requestId,
          newValue: { oldLegId, newLegId },
        });
      } else {
        alreadyDone = true;
      }
    }
    let completed: any = null;
    await this.prisma.$transaction(async (tx) => {
      completed = await this.finalizeHandover(tx, newLegId, oldLegId, { actorName: actor.username });
    });
    if (completed) {
      await this.audit.log({
        username: actor.username,
        action: 'CAR_HANDOVER_COMPLETED', module: 'CARS', recordId: a.requestId,
        newValue: { oldLegId, newLegId, handoverOdoKm: completed.handoverKm, condition: 'C4' },
      });
      await this.callTelegram('onHandoverCompleted', a.id, oldLegId);
      return { ...completed, alreadyDone };
    }
    return { completed: false, alreadyDone, assignmentId: a.id, requestId: a.requestId, oldLegId, newLegId, status: 'WAITING_HANDOVER' };
  }

  /** Phase 4 — Administration confirms a handover when the previous driver cannot tap Hand Over. */
  async confirmHandover(requestId: string, reason: string | undefined, actor: Actor) {
    const note = typeof reason === 'string' ? reason.trim() : '';
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: { include: { assignment: { include: { trip: true, activeLeg: true } } } } },
    });
    if (!request || request.docType !== 'CAR_REQUEST' || !request.carRequest) throw new NotFoundException('Car request not found');
    if (request.status !== 'IN_PROGRESS') {
      throw new BadRequestException(`Only IN_PROGRESS requests can confirm a handover (current: ${request.status})`);
    }
    const a = request.carRequest.assignment;
    if (!a || a.releasedAt !== null) throw new BadRequestException('No active assignment for this request');
    if (a.trip?.status !== 'WAITING_HANDOVER') {
      throw new BadRequestException('No driver handover is waiting on this request');
    }
    const activeLeg: any = (a as any).activeLeg;
    if (!activeLeg || activeLeg.id !== a.activeLegId || activeLeg.status !== 'WAITING_HANDOVER' || !activeLeg.handoverFromLegId) {
      throw new BadRequestException('No driver handover is waiting on this request');
    }
    if (activeLeg.handoverOdoKm == null || activeLeg.handoverOdoAt == null) {
      throw new BadRequestException('The new driver must take over with the handover odometer first');
    }
    let completed: any = null;
    await this.prisma.$transaction(async (tx) => {
      completed = await this.finalizeHandover(tx, activeLeg.id, activeLeg.handoverFromLegId, {
        actorId: actor.userId, actorName: actor.username,
        reason: note || 'Administration confirmed handover', confirmOldLeg: true,
      });
    });
    if (!completed) throw new ConflictException('Handover could not be completed — check the handover odometer');
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_HANDOVER_ADMIN_CONFIRMED', module: 'CARS', recordId: requestId,
      oldValue: { status: 'WAITING_HANDOVER' },
      newValue: { status: 'STARTED', oldLegId: activeLeg.handoverFromLegId, newLegId: activeLeg.id, reason: note || null },
    });
    await this.callTelegram('onHandoverCompleted', a.id, activeLeg.handoverFromLegId);
    this.push(requestId);
    return { success: true, status: 'STARTED', assignmentId: a.id, oldLegId: activeLeg.handoverFromLegId };
  }

  /** Close the old leg and make the new leg DEPARTED once Hand Over + Take Over odometer are both in. */
  private async finalizeHandover(
    tx: any,
    newLegId: string,
    oldLegId: string,
    opts: {
      actorId?: string | null; actorName?: string | null; reason?: string | null;
      confirmOldLeg?: boolean;
    },
  ) {
    const newLeg = await tx.carTripLeg.findUnique({ where: { id: newLegId } });
    const oldLeg = await tx.carTripLeg.findUnique({ where: { id: oldLegId } });
    if (!newLeg || !oldLeg) return null;
    if (newLeg.status !== 'WAITING_HANDOVER' || oldLeg.status === 'COMPLETED') return null;
    if (newLeg.handoverOdoKm == null || newLeg.handoverOdoAt == null) return null;
    if (!opts.confirmOldLeg && oldLeg.handoverConfirmedAt == null) return null;
    const km = newLeg.handoverOdoKm;
    const photo = newLeg.handoverOdoPhoto ?? null;
    const handoverAt: Date = newLeg.handoverOdoAt;
    const confirmedAt: Date = oldLeg.handoverConfirmedAt ?? handoverAt;
    await tx.carTripLeg.update({
      where: { id: oldLegId },
      data: { status: 'COMPLETED', endOdoKm: km, endOdoPhoto: photo, endOdoAt: handoverAt, handoverConfirmedAt: confirmedAt } as any,
    });
    await tx.carTripLeg.update({
      where: { id: newLegId },
      data: {
        status: 'DEPARTED', startOdoKm: km, startOdoPhoto: photo, startOdoAt: handoverAt,
        handoverOdoKm: km, handoverOdoPhoto: photo, handoverOdoAt: handoverAt,
        takeoverAt: newLeg.takeoverAt ?? handoverAt,
        driverNotedAt: newLeg.driverNotedAt ?? handoverAt,
        driverArrivedAt: newLeg.driverArrivedAt ?? handoverAt,
        departedAt: handoverAt,
      } as any,
    });
    const a: any = await tx.carAssignment.findUnique({ where: { id: newLeg.assignmentId } });
    if (!a) return null;
    await tx.carAssignment.update({
      where: { id: a.id },
      data: {
        startOdoKm: km, startOdoPhoto: photo, startOdoAt: handoverAt,
        driverNotedAt: a.driverNotedAt ?? handoverAt,
        driverArrivedAt: a.driverArrivedAt ?? handoverAt,
        departedAt: handoverAt,
        driverBackAtOfficeAt: null,
        endOdoKm: null, endOdoPhoto: null, endOdoAt: null,
        issueReportedAt: null, issueReason: null, issueLocation: null,
      } as any,
    });
    await tx.carTrip.update({
      where: { assignmentId: a.id },
      data: { status: 'STARTED' as any, legId: newLegId, startMileage: km, endMileage: null },
    });
    await syncLegForAssignment(tx, a.id, {
      actorId: opts.actorId ?? null, actorName: opts.actorName ?? null,
      reason: opts.reason ?? null, changeType: 'HANDOVER_COMPLETED',
    });
    return {
      completed: true, assignmentId: a.id, requestId: a.requestId,
      oldLegId, newLegId, handoverKm: km,
    };
  }

  async adminShiftTime(requestId: string, data: { startDate: string; endDate?: string; comment?: string }, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { carRequest: true },
    });
    if (!request || request.docType !== 'CAR_REQUEST') throw new NotFoundException('Car request not found');
    // IN_PROGRESS is allowed to match the CarPanel UI ("Shift time" shows for live
    // requests) — but a trip the driver already started must not be teleported
    // to another time window by a plan change.
    if (!['APPROVED', 'PENDING_APPROVAL', 'IN_PROGRESS'].includes(request.status)) {
      throw new BadRequestException(`Cannot shift time from status ${request.status}`);
    }
    if (request.status === 'IN_PROGRESS') {
      const assignment = await this.prisma.carAssignment.findUnique({
        where: { requestId },
        select: { trip: { select: { status: true } } },
      });
      if (assignment?.trip?.status === 'STARTED') {
        throw new BadRequestException('Trip already started — complete or release the trip before shifting the time');
      }
    }

    const start = new Date(data.startDate);
    // End OPTIONAL for admin shifts — when omitted, the ORIGINAL duration rides
    // along (move the fetch to 3:00 PM on a 4:33→5:00 request → 3:00→3:27).
    // This is the common case: Administration adjusts WHEN the car comes, not
    // how long the rider needs it.
    const originalDurationMin = request.carRequest
      ? (new Date(request.carRequest.endDate).getTime() - new Date(request.carRequest.startDate).getTime()) / 60000
      : 0;
    const end = data.endDate ? new Date(data.endDate) : new Date(start.getTime() + originalDurationMin * 60000);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Invalid time window');
    }

    // if a vehicle is already assigned, the new window must stay conflict-free
    if (request.carRequest?.vehicleId) {
      const avail = await this.overlaps(request.carRequest.vehicleId, start, end, requestId);
      if (!avail.available) {
        throw new ConflictException('The vehicle is already booked in the new window — release it or pick another window');
      }
    }

    // the DRIVER moves with the trip: a shift can slide this booking straight
    // into another trip the same driver already holds (assign()/reassign() guard
    // their windows, but the shift path only checked the vehicle). Convoy members
    // of this request's own group ride one driver on purpose and are skipped.
    if (request.carRequest?.driverId) {
      const clash = await this.driverClash(
        request.carRequest.driverId,
        { start, end },
        { excludeRequestId: requestId, sharedTripId: request.carRequest.sharedTripId ?? null },
      );
      if (clash) {
        throw new ConflictException(
          `The driver is already on ${clash.request.docNumber} ${yangonShort(clash.startDate)} → ${yangonShort(this.effectiveEnd(clash.endDate, clash.assignment?.estimatedReturnAt, clash.assignment?.requesterDelayUntil))} — pick a window that does not overlap, or change the driver first`,
        );
      }
    }

    await this.prisma.carRequest.update({
      where: { requestId },
      data: { startDate: start, endDate: end },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_TIME_SHIFTED', module: 'CARS', recordId: requestId,
      oldValue: { start: request.carRequest?.startDate, end: request.carRequest?.endDate },
      newValue: { start, end },
    });
    await this.notifications.notify({
      userId: request.requesterId, type: 'CAR_TRIP_CHANGED' as never,
      title:  fillTemplate(ntpl.carTimeChangedTitle, { p1: request.docNumber }) ,
      body:  fillTemplate(ntpl.carTimeChangedBody, { p1: yangonShort(start), p2: yangonShort(end), p3: data.comment ? fillTemplate(ntpl.carTimeChangeNote, { note: data.comment }) : '' }) ,
      link: `/requests/${requestId}`, requestId,
    });
    // the assigned driver holds no AMS account — tell them on Telegram directly
    if (request.carRequest?.driverId) {
      await this.telegram.notifyDriverOfTimeChange(requestId, request.docNumber, request.carRequest.driverId, start, end, data.comment).catch(() => undefined);
    }
    this.push(requestId); // the moved window shows without a reload
    return { success: true };
  }

  /**
   * Driver-reported ETA (Telegram ⏰ Delay quick options / custom time).
   * Stores the expected return on the ASSIGNMENT (not the request): the booking
   * window stays the plan, the ETA is the operational truth layered on top.
   * effective end = max(planned end, ETA) feeds the fleet card, the conflict
   * pre-warning and every availability check until Back at Office clears it.
   */
  async setEstimatedReturn(requestId: string, data: { minutes?: number; eta?: string }, actor?: Actor) {
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        vehicle: { select: { vehicleNo: true, brandModel: true } },
        driver: { select: { name: true } },
        request: { select: { docNumber: true, requesterId: true, status: true } },
        carRequest: { select: { startDate: true, endDate: true, sharedTripId: true } },
      },
    });
    if (!assignment || assignment.releasedAt !== null) throw new NotFoundException('No active assignment for this request');
    const wasStarted = isAssignmentStarted(assignment);

    const planned = assignment.carRequest ? new Date(assignment.carRequest.endDate) : new Date();
    const now = new Date();
    // Shared trip: one car/driver means one return time. Load every active
    // member so an ETA set on any member lands on the whole group.
    const sharedGroupId = assignment.carRequest?.sharedTripId ?? null;
    let sharedGroupMembers: any[] = [];
    if (sharedGroupId && typeof (this.prisma.carAssignment as any)?.findMany === 'function') {
      const rows = await (this.prisma.carAssignment as any).findMany({
        where: {
          request: { status: 'IN_PROGRESS', carRequest: { sharedTripId: sharedGroupId } },
          releasedAt: null,
          driverBackAtOfficeAt: null,
        },
        select: {
          id: true,
          requestId: true,
          estimatedReturnAt: true,
          request: {
            select: {
              id: true,
              docNumber: true,
              requesterId: true,
              carRequest: { select: { endDate: true, destination: true, sharedTripId: true } },
            },
          },
        },
      }).catch(() => [] as any[]);
      if (Array.isArray(rows)) sharedGroupMembers = rows.filter((r: any) => r && r.id);
    }
    const sharedGroupIds = sharedGroupId && sharedGroupMembers.length
      ? [...new Set([assignment.id, ...sharedGroupMembers.map((m: any) => m.id).filter(Boolean)])]
      : [assignment.id];
    const groupPreviousEtas = sharedGroupMembers
      .map((m: any) => (m.estimatedReturnAt ? new Date(m.estimatedReturnAt) : null))
      .filter((d: Date | null): d is Date => !!d && !Number.isNaN(d.getTime()));
    // quick buttons (+30 / +60 / +120) move forward FROM the current ETA —
    // the ETA already on the row if set, otherwise the planned end — but
    // never from the past: if the trip already ran past its current ETA the
    // base is now, so a tap still extends instead of earning a 400.
    // Absolute timestamps (Telegram custom clock time) are taken as given
    // and checked below.
    const currentEta = [assignment.estimatedReturnAt ? new Date(assignment.estimatedReturnAt) : planned, now, ...groupPreviousEtas]
      .reduce((x, y) => (y > x ? y : x));
    let eta: Date;
    if (data.eta) {
      eta = new Date(data.eta);
    } else if (Number.isFinite(data.minutes) && (data.minutes as number) > 0) {
      eta = new Date(currentEta.getTime() + (data.minutes as number) * 60_000);
    } else {
      throw new BadRequestException('Provide minutes (> 0) or an eta timestamp');
    }
    if (Number.isNaN(eta.getTime())) throw new BadRequestException('Invalid eta timestamp');
    const cap = new Date(now.getTime() + 72 * 3600 * 1000);
    // ETA must land after "now" and inside sane bounds: no wiping a delay back
    // to the past (a real extension always reaches forward), capped at +72h
    if (eta <= now) throw new BadRequestException('ETA must be in the future');
    if (eta > cap) throw new BadRequestException('ETA cannot be more than 72 hours ahead');

    // ⏰ ETA vs the same driver's NEXT booking: a delay reaching into another trip
    // the driver already holds is a clash Administration has to see NOW. The ETA
    // itself is still recorded — the driver is already on the road, so hiding the
    // real signal would be worse; assign()/reassign()/startTrip() carry the hard
    // blocks, this is the warning + audit flag for the trip already running.
    const driverClash = assignment.driverId
      ? await this.driverClash(
          assignment.driverId,
          { start: now, end: eta },
          // convoy members share one driver on purpose — without the group the
          // ETA on a shared trip reported a false "driver clash" (audit P2-4)
          { excludeRequestId: assignment.requestId, sharedTripId: assignment.carRequest?.sharedTripId ?? null },
        )
      : null;

    let updated: any = null;
    for (const id of sharedGroupIds) {
      const row = await this.prisma.carAssignment.update({
        where: id === assignment.id ? { requestId } : { id },
        data: { estimatedReturnAt: eta },
      });
      if (id === assignment.id) updated = row;
      await syncLegForAssignment(this.prisma, id, {
        actorId: actor?.userId ?? null, actorName: actor?.username ?? 'system', changeType: 'ETA_SET',
      }).catch(() => undefined);
    }
    await this.audit.log({
      ...(actor ? { userId: actor.userId, username: actor.username } : {}),
      action: 'CAR_ETA_SET',
      module: 'CARS',
      recordId: requestId,
      username: actor?.username ?? assignment.driver?.name ?? 'driver-telegram',
      oldValue: { plannedEnd: planned, previousEta: assignment.estimatedReturnAt ?? null },
      newValue: {
        estimatedReturnAt: eta,
        ...(driverClash ? { driverClashWith: driverClash.request.docNumber } : {}),
        ...(sharedGroupIds.length > 1 ? { sharedTripId: sharedGroupId, appliedToRequests: sharedGroupMembers.map((m: any) => m.request?.docNumber).filter(Boolean) } : {}),
      },
    });

    // who learns about the delay: Administration (cars.assign) + the requester —
    // the dispatcher is watching the trip and the rider is waiting for the car
    const adminIds = await this.permissions.usersWithPermissions(['cars.assign']);
    const recipients = adminIds.includes(assignment.request.requesterId) ? adminIds : [...adminIds, assignment.request.requesterId];
    const when = yangonShort(eta);
    const etaTpl = await resolveDriverTemplates(this.notifications);
    const veh = assignment.vehicle
      ? fillTemplate(etaTpl.carsEtaVehicle, { brand: assignment.vehicle.brandModel, vehicle: assignment.vehicle.vehicleNo })
      : etaTpl.fallbackVehicleWord;
    const reporterLabel = actor?.username?.trim()
      ? fillTemplate(etaTpl.carsEtaReporterUser, { username: actor.username.trim() })
      : fillTemplate(etaTpl.carsEtaReporterDriver, { name: assignment.driver?.name?.trim() || etaTpl.fallbackUnknown });
    const clashLine = driverClash
      ? fillTemplate(etaTpl.carsEtaClashNote, { doc: driverClash.request.docNumber, start: yangonShort(driverClash.startDate) })
      : null;
    const etaNotice = (docNo: string, plannedAt: Date) => {
      const title = driverClash
        ? fillTemplate(etaTpl.carsEtaTitleClash, { doc: docNo })
        : fillTemplate(etaTpl.carsEtaTitle, { doc: docNo });
      const body = eta > plannedAt
        ? fillTemplate(etaTpl.carsEtaBodyLate, { reporter: reporterLabel, vehicle: veh, when, planned: yangonShort(plannedAt), clash: clashLine ?? '' })
        : fillTemplate(etaTpl.carsEtaBodyOnTime, { reporter: reporterLabel, vehicle: veh, when, planned: yangonShort(plannedAt), clash: clashLine ?? '' });
      return { title, body };
    };
    const { title, body } = etaNotice(assignment.request.docNumber, planned);
    // notifyMany writes the in-app row and mirrors to Telegram once per recipient
    // itself — do NOT mirror again here (that sent every admin two Delay cards).
    await this.notifications.notifyMany(recipients, {
      type: 'CAR_ETA_SET' as never,
      title,
      body,
      link: `/requests/${assignment.requestId}`,
      requestId: assignment.requestId,
    });
    // Shared trip: notify every partner requester for their own document too.
    if (sharedGroupIds.length > 1) {
      const notifiedUids = new Set<string>(recipients);
      for (const m of sharedGroupMembers) {
        if (!m?.id || m.id === assignment.id || m.requestId === assignment.requestId) continue;
        const uid = m.request?.requesterId;
        if (!uid || notifiedUids.has(uid)) continue;
        notifiedUids.add(uid);
        const mDoc = m.request?.docNumber ?? assignment.request.docNumber;
        const mReqId = m.request?.id ?? m.requestId;
        const mPlanned = m.request?.carRequest?.endDate ? new Date(m.request.carRequest.endDate) : planned;
        const { title: mTitle, body: mBody } = etaNotice(mDoc, mPlanned);
        await this.notifications.notifyMany([uid], {
          type: 'CAR_ETA_SET' as never,
          title: mTitle,
          body: mBody,
          link: `/requests/${mReqId}`,
          requestId: mReqId,
        }).catch(() => undefined);
      }
    }
    // the driver's own trip card shows the ETA line (editStageMessage repaints it).
    // An early future assignment has no card yet — the T-20 sweep sends it later.
    const cardDeferred = !assignment.telegramMessageId
      && !isDriverCardDue(assignment.carRequest?.startDate) && !wasStarted;
    if (!cardDeferred) {
      await this.telegram.sendAssignment(assignment.id, true).catch(() => undefined);
    }
    if (sharedGroupIds.length > 1 && typeof (this.telegram as any)?.repaintDriverCards === 'function') {
      await (this.telegram as any).repaintDriverCards(assignment.id).catch(() => undefined);
    }
    for (const id of sharedGroupIds) {
      const member = sharedGroupMembers.find((m: any) => m.id === id);
      this.push(id === assignment.id ? assignment.requestId : (member?.requestId ?? assignment.requestId));
    }
    return {
      success: true,
      estimatedReturnAt: updated?.estimatedReturnAt ?? eta,
      // surfaced so the Car panel can paint the clash without a second round-trip
      driverClash: driverClash
        ? {
            docNumber: driverClash.request.docNumber,
            startDate: driverClash.startDate,
            endDate: this.effectiveEnd(driverClash.endDate, driverClash.assignment?.estimatedReturnAt, driverClash.assignment?.requesterDelayUntil),
          }
        : null,
    };
  }

  /**
   * Shift-handover summary for Administration: everything the next shift needs
   * to pick up cleanly — trips on the road (with ⏰ delays flagged), today's
   * remaining trips, and vehicles currently blocked for service/inspection.
   * Local day = container TZ (Asia/Rangoon in deployment).
   */
  async handover() {
    const now = new Date();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

    const liveAssignments = await this.prisma.carAssignment.findMany({
      where: { releasedAt: null, driverBackAtOfficeAt: null },
      include: {
        vehicle: { select: { vehicleNo: true, brandModel: true } },
        driver: { select: { name: true } },
        trip: { select: { status: true } },
        request: { select: { id: true, docNumber: true, carRequest: { select: { startDate: true, endDate: true, destination: true } } } },
      },
    });
    const onRoad = liveAssignments
      // "On the road right now" is only for trips that have reached their start
      // time. A future booking assigned days ahead sits at IN_PROGRESS but must
      // not appear on the road (or count as a delayed trip) before it starts.
      .filter((a) => a.request?.carRequest && new Date(a.request.carRequest.startDate).getTime() <= now.getTime())
      .map((a) => {
        const plannedEnd = new Date(a.request.carRequest!.endDate);
        const eta = a.estimatedReturnAt ? new Date(a.estimatedReturnAt) : null;
        // the next shift sees the whole hold: planned end, driver ETA, and the
        // requester's own "I'm 15/30 min late" — the latest of the three
        const late = this.effectiveEnd(plannedEnd, eta, a.requesterDelayUntil);
        return {
          requestId: a.request.id,
          docNumber: a.request.docNumber,
          vehicle: a.vehicle?.vehicleNo ?? '—',
          driver: a.driver?.name ?? null,
          destination: a.request.carRequest!.destination,
          plannedEnd,
          estimatedReturnAt: a.estimatedReturnAt,
          requesterDelayUntil: a.requesterDelayUntil,
          requesterDelayMinutes: a.requesterDelayMinutes,
          tripStarted: a.trip?.status === 'STARTED',
          overdue: late < now,
        };
      });

    const today = await this.prisma.carRequest.findMany({
      where: {
        request: { status: { in: ['APPROVED', 'IN_PROGRESS'] as WorkflowStatus[] } },
        startDate: { lt: dayEnd },
        // widened like requesterFleetOverview: a live STARTED / ETA-ahead /
        // held trip whose planned end already passed still belongs on the
        // next shift's list — dropping it here hid driver + ETA all day.
        OR: [
          { endDate: { gte: dayStart } },
          { assignment: { estimatedReturnAt: { gt: now } } },
          { assignment: { requesterDelayUntil: { gt: now } } },
          { assignment: { trip: { status: 'STARTED' } } },
          { assignment: outOnRoadWhere },
        ],
        vehicleId: { not: null },
      },
      orderBy: { startDate: 'asc' },
      select: {
        requestId: true,
        startDate: true,
        endDate: true,
        destination: true,
        vehicle: { select: { vehicleNo: true } },
        driver: { select: { name: true } },
        assignment: {
          select: {
            driverNotedAt: true, driverArrivedAt: true, driverBackAtOfficeAt: true,
            estimatedReturnAt: true, requesterDelayUntil: true, requesterDelayMinutes: true,
            // a COMPLETED trip is closed even when nobody tapped Back at Office
            trip: { select: { status: true } },
          },
        },
        request: { select: { id: true, docNumber: true, status: true } },
      },
    });

    const blocked = await this.prisma.vehicleUnavailability.findMany({
      where: { status: 'ACTIVE', startsAt: { lte: now }, endsAt: { gt: now } },
      include: { vehicle: { select: { vehicleNo: true, brandModel: true } } },
      orderBy: { endsAt: 'asc' },
    });
    const returningLegs = await openReturnLegs(this.prisma, {}, {
      requestId: true, vehicleId: true, driverId: true, departedAt: true, assignedAt: true,
      request: { select: { docNumber: true, carRequest: { select: { destination: true } } } },
      vehicle: { select: { vehicleNo: true } },
      driver: { select: { name: true } },
    });

    return {
      onRoad,
      returningLegs: returningLegs.map((l: any) => ({
        requestId: l.requestId,
        docNumber: l.request?.docNumber ?? null,
        vehicle: l.vehicle?.vehicleNo ?? '—',
        driver: l.driver?.name ?? null,
        destination: l.request?.carRequest?.destination ?? '—',
        returningSince: l.departedAt ?? l.assignedAt,
      })),
      delayedCount: onRoad.filter((t) => t.estimatedReturnAt && new Date(t.estimatedReturnAt) > t.plannedEnd).length,
      // A ride whose car is already back is DONE, not "still to come": the query
      // above only knows the request window, so a trip that returned early (or
      // was closed by Administration) stayed in this list until midnight. Drop
      // it as soon as Back at Office is stamped (any channel, incl. the
      // Administration override) or its trip is COMPLETED.
      today: today
        .filter((t) => !t.assignment?.driverBackAtOfficeAt && t.assignment?.trip?.status !== 'COMPLETED')
        .map((t) => ({
        requestId: t.request.id,
        docNumber: t.request.docNumber,
        status: t.request.status,
        startDate: t.startDate,
        endDate: t.endDate,
        destination: t.destination,
        vehicle: t.vehicle?.vehicleNo ?? '—',
        driver: t.driver?.name ?? null,
        notedAt: t.assignment?.driverNotedAt ?? null,
        readyAt: t.assignment?.driverArrivedAt ?? null,
        backAt: t.assignment?.driverBackAtOfficeAt ?? null,
        estimatedReturnAt: t.assignment?.estimatedReturnAt ?? null,
        // requester-reported wait (⏰ 15/30 from the "car is ready" card)
        requesterDelayUntil: t.assignment?.requesterDelayUntil ?? null,
        requesterDelayMinutes: t.assignment?.requesterDelayMinutes ?? null,
      })),
      blocked: blocked.map((u) => ({
        vehicle: u.vehicle?.vehicleNo ?? '—',
        brandModel: u.vehicle?.brandModel ?? '',
        startsAt: u.startsAt,
        endsAt: u.endsAt,
        reason: u.reason || 'Unavailable',
      })),
      generatedAt: now,
    };
  }

  /**
   * Administration queue: car requests that are APPROVED but still have no vehicle
   * assigned (carRequest.vehicleId is cleared on release too, so re-released
   * requests reappear here automatically).
   * Requests whose window ended >24h ago are HIDDEN — the 07:00 cron expires
   * them shortly after; serving them would book a car for a ride that cannot
   * happen (the rider forgot to cancel).
   */
  async listApprovedUnassigned(params: { q?: string; upcoming?: boolean; sort?: 'newest' | 'startDate_asc' | 'startDate_desc' } = {}) {
    const carRequestWhere: any = {
      vehicleId: null,
      // 2 hours, matching expireStaleRequests(): a window that is over cannot be
      // served, so it leaves this queue instead of lingering for a day
      endDate: { gt: new Date(Date.now() - 2 * 3600 * 1000) },
    };
    // Upcoming only: future bookings whose requested start time has not passed.
    if (params.upcoming) carRequestWhere.startDate = { gte: new Date() };
    const where: any = { docType: 'CAR_REQUEST', status: 'APPROVED', carRequest: carRequestWhere };
    if (params.q) {
      const text = { contains: params.q, mode: 'insensitive' as const };
      where.OR = [
        { docNumber: text },
        { title: text },
        { requester: { fullName: text } },
        { department: { name: text } },
        { carRequest: { destination: text } },
      ];
    }
    const orderBy = params.sort === 'startDate_asc' || params.sort === 'startDate_desc'
      ? [{ carRequest: { startDate: params.sort === 'startDate_asc' ? 'asc' as const : 'desc' as const } }, { updatedAt: 'desc' as const }]
      : { updatedAt: 'desc' as const };
    return this.prisma.requestDocument.findMany({
      where,
      orderBy,
      include: {
        requester: { select: { username: true, fullName: true } },
        department: { select: { name: true } },
        carRequest: {
          select: {
            destination: true, startDate: true, endDate: true, vehicleTypeRequired: true, passengers: true,
            // a request re-queued after a release still carries the car + driver
            // that WERE dispatched — the queue must not call it "no vehicle"
            assignment: {
              select: {
                releasedAt: true, driverNotedAt: true, driverArrivedAt: true, driverBackAtOfficeAt: true,
                vehicle: { select: { vehicleNo: true } }, driver: { select: { name: true } },
              },
            },
          },
        },
      },
    });
  }

  /** List assignments for Administration processing views. */
  listAssignments(activeOnly = false) {
    return this.prisma.carAssignment.findMany({
      where: activeOnly ? { releasedAt: null } : undefined,
      orderBy: { assignedAt: 'desc' },
      include: {
        request: { select: { docNumber: true, title: true, status: true } },
        vehicle: { select: { vehicleNo: true, brandModel: true } },
        driver: { select: { name: true } },
        trip: true,
      },
    });
  }

  // ---------- trips ----------

  async startTrip(requestId: string, data: { startMileage: number }, actor: Actor) {
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        vehicle: true,
        trip: true,
        // the dispatch-time driver re-check needs this trip's own window + group
        carRequest: { select: { startDate: true, endDate: true, sharedTripId: true } },
      },
    });
    if (!assignment) throw new NotFoundException('No assignment for this request');
    // A released row (janitor auto-release / explicit release) is history: its
    // vehicle was handed back to the pool, so dispatching it would start a trip
    // on a car someone else may already have taken.
    if (assignment.releasedAt) {
      throw new ConflictException('This assignment was released — assign a vehicle first');
    }
    // Option (b): the Telegram Ready gate may have created the trip row already.
    // Starting again is not an error — hand back the trip that already exists.
    if (assignment.trip) return assignment.trip;
    if (data.startMileage < assignment.vehicle.currentMileage) {
      throw new BadRequestException(
        `Start mileage (${data.startMileage}) cannot be less than current odometer (${assignment.vehicle.currentMileage})`,
      );
    }
    // VMS §8.3 — a trip cannot be DISPATCHED while blocked by a mandatory
    // compliance rule: re-check at start (documents may have expired since assign)
    await this.assertDispatchCompliant(assignment.vehicle, assignment.driverId, 'dispatch');
    if (await vehicleHasOpenReturnLeg(this.prisma, assignment.vehicleId, { excludeRequestId: requestId })) {
      throw new ConflictException('Vehicle is still returning from an old trip — record its Back at Office first');
    }
    if (assignment.driverId && (await driverHasOpenReturnLeg(this.prisma, assignment.driverId, { excludeRequestId: requestId }))) {
      throw new ConflictException('Driver is still bringing an old car back to the office — finish that first');
    }

    // dispatch-time driver re-check: assign()/reassign() only see the PLANNED
    // windows, so a Trip 1 that overran (no ⏰ ETA reported, or an ETA that
    // stretched) can still be on the road when Trip 2 is due. The driver is one
    // person — refuse to dispatch while another trip of theirs is unfinished:
    //   • a STARTED trip never closed with "🏁 Back at Office" is physically out
    //     regardless of what the timetable says → hard block
    //   • otherwise fall back to the window test incl. the ⏰ Delay stretch
    // Same-group convoy rides ride one car+driver on purpose and are skipped.
    if (assignment.driverId) {
      const mine = assignment.carRequest;
      const others = await this.prisma.carAssignment.findMany({
        where: {
          driverId: assignment.driverId,
          requestId: { not: requestId },
          releasedAt: null,
          driverBackAtOfficeAt: null,
          request: { status: 'IN_PROGRESS' },
        },
        select: {
          estimatedReturnAt: true,
          requesterDelayUntil: true,
          trip: { select: { status: true } },
          request: {
            select: {
              docNumber: true,
              carRequest: { select: { startDate: true, endDate: true, sharedTripId: true } },
            },
          },
        },
      });
      const blocker = others.find((o) => {
        const other = o.request.carRequest;
        if (!other) return false;
        if (mine?.sharedTripId && other.sharedTripId === mine.sharedTripId) return false;
        if (o.trip?.status === 'STARTED') return true;
        if (!mine) return false;
        return other.startDate < mine.endDate && this.effectiveEnd(other.endDate, o.estimatedReturnAt, o.requesterDelayUntil) > mine.startDate;
      });
      if (blocker) {
        const other = blocker.request.carRequest!;
        const until = this.effectiveEnd(other.endDate, blocker.estimatedReturnAt, blocker.requesterDelayUntil);
        throw new ConflictException(
          `Driver is still on ${blocker.request.docNumber} (until ${until.toISOString()}) — close it with "Back at Office" or reassign a driver before dispatching`,
        );
      }
    }

    const trip = await this.prisma.$transaction(async (tx) => {
      const t = await tx.carTrip.create({
        data: {
          assignmentId: assignment.id,
          status: 'STARTED',
          startMileage: data.startMileage,
          startedAt: new Date(),
        },
      });
      await tx.vehicle.update({
        where: { id: assignment.vehicleId },
        data: { currentMileage: data.startMileage },
      });
      await syncLegForAssignment(tx, assignment.id, {
        actorId: actor.userId, actorName: actor.username, changeType: 'START_TRIP',
      });
      return t;
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TRIP_STARTED', module: 'CARS', recordId: requestId,
      newValue: { startMileage: data.startMileage },
    });
    this.push(requestId); // Start trip only moves the trip row, but the badge must agree
    return trip;
  }

  async completeTrip(requestId: string, data: { endMileage: number; remarks?: string }, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: { vehicle: true, trip: true },
    });
    if (!assignment?.trip) throw new NotFoundException('Trip not started for this request');
    // Option (b): the Telegram BACK gate may have closed the trip already —
    // completing again returns the closed row instead of a false 400.
    if (assignment.trip.status === 'COMPLETED') return assignment.trip;
    if (assignment.trip.status !== 'STARTED') {
      throw new BadRequestException(`Cannot complete trip from status ${assignment.trip.status}`);
    }
    if (data.endMileage < (assignment.trip.startMileage ?? 0)) {
      throw new BadRequestException(
        `End mileage (${data.endMileage}) cannot be less than start mileage (${assignment.trip.startMileage})`,
      );
    }

    const distance = data.endMileage - (assignment.trip.startMileage ?? 0);
    // A swap's old car may still be returning: close the new leg now and leave
    // the request IN_PROGRESS until the old leg reaches Back at Office.
    const returningOpen = await requestHasOpenReturnLeg(this.prisma, requestId);

    const trip = await this.prisma.$transaction(async (tx) => {
      const t = await this.closeTripRow(tx, assignment.trip!.id, data.endMileage, data.remarks);
      // Only free the vehicle if no other active assignment took it meanwhile
      // (e.g. driver signalled "Back at Office" on Telegram and Administration
      // already re-assigned the car to a new trip before this completion).
      const otherActive = await tx.carAssignment.count({
        where: { vehicleId: assignment.vehicleId, id: { not: assignment.id }, releasedAt: null },
      });
      // B-C1: keep the car IN_USE while an OPEN ferry trip or an old RETURNING leg still holds it.
      const onOpenFerry = await hasOpenFerryTrip(tx, assignment.vehicleId);
      const oldLegReturning = await vehicleHasOpenReturnLeg(tx, assignment.vehicleId, { excludeRequestId: requestId });
      await tx.vehicle.update({
        where: { id: assignment.vehicleId },
        data: {
          // B-C2: never lower the fleet odometer (a stale panel form could send
          // an older reading than the fleet already recorded).
          currentMileage: Math.max(data.endMileage, assignment.vehicle.currentMileage ?? 0),
          ...(otherActive === 0 && !onOpenFerry && !oldLegReturning ? { status: 'AVAILABLE' as const } : {}),
        },
      });
      // Close the assignment row in the same breath — an assignment that stays
      // releasedAt=null after the ride is over is still "live" for every reader:
      // handover/on-road lists and the 17:00 + 17:30 digests keep showing the
      // finished trip, and the hourly overdue cron keeps nudging the driver with
      // "tap 🏁 Back at Office" for a trip that is already closed (the janitor
      // deliberately skips rows whose trip is COMPLETED, so nothing else would).
      await tx.carAssignment.update({
        where: { id: assignment.id },
        // requesterDelay* deliberately kept: the ride is COMPLETED, which no
        // availability query reads, and the panel still shows what was waited
        data: { releasedAt: new Date(), estimatedReturnAt: null },
      });
      if (!returningOpen) {
        await tx.carRequest.update({ where: { requestId }, data: { status: 'COMPLETED' } });
        await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'COMPLETED' } });
      }
      // a driver is one person: finishing ONE trip of a shared convoy must not put
      // them back in the pool while the partner request is still on the road
      if (assignment.driverId) {
        const otherTrips = await tx.carAssignment.count({
          where: { driverId: assignment.driverId, id: { not: assignment.id }, releasedAt: null },
        });
        const oldLegReturningDriver = await driverHasOpenReturnLeg(tx, assignment.driverId, { excludeRequestId: requestId });
        if (otherTrips === 0 && !oldLegReturningDriver) {
          await tx.driver.update({ where: { id: assignment.driverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
        }
      }
      await syncLegForAssignment(tx, assignment.id, {
        actorId: actor.userId, actorName: actor.username, changeType: 'COMPLETE_TRIP',
      });
      return t;
    });

    if (!returningOpen) {
      await this.notifications.notify({
        userId: (await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { requesterId: true } }))!.requesterId,
        type: 'TRIP_COMPLETED',
        title:  fillTemplate(ntpl.carTripCompletedTitle, { p1: (await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { docNumber: true } }))!.docNumber }) ,
        body:  fillTemplate(ntpl.carTripCompletedBody, { p1: distance }) ,
        link: `/requests/${requestId}`, requestId,
      });
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'TRIP_COMPLETED', module: 'CARS', recordId: requestId,
      oldValue: { status: 'STARTED' },
      newValue: { endMileage: data.endMileage, distance },
    });
    this.push(requestId); // COMPLETED closes the doc too
    return trip;
  }

  /**
   * Trip-row close-out, shared by the two ways a trip ends: the driver's
   * 🏁 Back at Office with a return km (`completeTrip`) and Administration's
   * manual close of an overdue ride (`closeTripManually`). A copied body would
   * drift from this one and the fleet usage report reads exactly these columns.
   */
  private closeTripRow(tx: Prisma.TransactionClient, tripId: string, km: number, remarks?: string) {
    return tx.carTrip.update({
      where: { id: tripId },
      data: { status: 'COMPLETED', endMileage: km, completedAt: new Date(), remarks },
    });
  }

  /**
   * Plan §23 Phase B — close the old leg of a post-departure swap (RETURNING →
   * COMPLETED) when the old car reaches the office. Records its return odometer,
   * frees the old car/driver only when no other claim holds them, and closes the
   * request when the new leg is already done. Administration may use this as an
   * override with a reason when the old driver cannot tap Back at Office.
   */
  async returnOldLeg(
    legId: string,
    data: { endOdoKm?: number | string; reason?: string; adminOverride?: boolean; photo?: { buffer: Buffer; size?: number } },
    actor: { userId?: string; username: string },
  ) {
    const km = Number(data.endOdoKm);
    if (data.endOdoKm === undefined || data.endOdoKm === null || String(data.endOdoKm).trim() === ''
      || !Number.isInteger(km) || km < 0 || km > 9_999_999) {
      throw new BadRequestException('Enter the old car return odometer as whole kilometres');
    }
    const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
    if (data.adminOverride && !reason) {
      throw new BadRequestException('reason is required for an Administration return override');
    }
    if (!data.adminOverride && !data.photo) {
      throw new BadRequestException('Attach the Back at Office odometer photo');
    }
    const leg: any = await this.prisma.carTripLeg.findUnique({
      where: { id: legId },
      include: {
        vehicle: { select: { id: true, vehicleNo: true, currentMileage: true } },
        driver: { select: { id: true, name: true } },
        request: {
          select: {
            id: true, docNumber: true, status: true, requesterId: true,
            carRequest: { select: { sharedTripId: true } },
          },
        },
        assignment: { include: { trip: true } },
      },
    });
    if (!leg) throw new NotFoundException('Old leg not found');
    if (leg.status !== 'RETURNING' || leg.driverBackAtOfficeAt != null) {
      throw new ConflictException('This leg is not returning to office — nothing to close');
    }
    if (leg.startOdoKm != null && km < leg.startOdoKm) {
      throw new BadRequestException(
        `Return reading (${km.toLocaleString()} km) cannot be less than the departure reading (${leg.startOdoKm.toLocaleString()} km)`,
      );
    }
    let storedPhoto: string | null = null;
    if (data.photo) {
      const stored = await this.odo.storePhoto(
        'assignment', data.photo, null, undefined, leg.startOdoPhoto ?? null,
      );
      storedPhoto = stored.stored;
    }
    const now = new Date();
    const activeStates: WorkflowStatus[] = ['SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'IN_PROGRESS'];
    let completedRequest = false;
    let releasedOrphanAssignment = false;
    await this.prisma.$transaction(async (tx) => {
      await tx.carTripLeg.update({
        where: { id: leg.id },
        data: {
          status: 'COMPLETED',
          odoStatus: 'ACTIVE',
          endOdoKm: km,
          endOdoAt: now,
          driverBackAtOfficeAt: now,
          ...(storedPhoto ? { endOdoPhoto: storedPhoto } : {}),
          pendingOdoStage: null,
          pendingOdoPhoto: null,
          pendingOdoFileId: null,
          pendingOdoKm: null,
          pendingOdoAt: null,
        } as any,
      });
      const a = leg.assignment;
      if (a && a.releasedAt == null) {
        const otherActiveLeg = typeof tx.carTripLeg?.findFirst === 'function'
          ? await tx.carTripLeg.findFirst({
              where: { requestId: leg.requestId, id: { not: leg.id }, status: { in: ACTIVE_LEG_STATUSES } },
              select: { id: true },
            })
          : null;
        const pointsToThis = a.activeLegId == null || a.activeLegId === leg.id;
        if (!otherActiveLeg && pointsToThis && leg.request?.status === 'IN_PROGRESS') {
          // Orphan swap: the old leg was the only leg. Release the stale
          // assignment and send the approved request back to the queue so a
          // new car/driver can be assigned.
          if (a.trip && a.trip.status !== 'COMPLETED' && a.trip.status !== 'CANCELLED') {
            await tx.carTrip.update({ where: { assignmentId: a.id }, data: { status: 'CANCELLED' } }).catch(() => undefined);
          }
          // Keep leg + assignment release stamps equal: the leg read overlay
          // copies releasedAt from the active leg, and assign() checks it.
          await tx.carTripLeg.update({ where: { id: leg.id }, data: { releasedAt: now } });
          await tx.carAssignment.update({
            where: { id: a.id },
            data: { releasedAt: now, estimatedReturnAt: null },
          });
          await tx.carRequest.update({
            where: { requestId: leg.requestId },
            data: { vehicleId: null, driverId: null, sharedTripId: null, status: 'APPROVED' },
          });
          if (leg.request?.carRequest?.sharedTripId) {
            await this.pruneSharedGroup(tx, leg.request.carRequest.sharedTripId);
          }
          await tx.requestDocument.update({ where: { id: leg.requestId }, data: { status: 'APPROVED' } });
          releasedOrphanAssignment = true;
        }
      }
      if (leg.vehicleId) {
        const otherLeg = await vehicleHasOpenReturnLeg(tx, leg.vehicleId, { excludeLegId: leg.id });
        const otherAssignment = typeof tx.carAssignment?.count === 'function'
          ? await tx.carAssignment.count({ where: { vehicleId: leg.vehicleId, releasedAt: null, request: { status: { in: activeStates } } } })
          : 0;
        const onFerry = await hasOpenFerryTrip(tx, leg.vehicleId);
        await tx.vehicle.update({
          where: { id: leg.vehicleId },
          data: {
            currentMileage: Math.max(km, leg.vehicle?.currentMileage ?? 0),
            ...(otherLeg || otherAssignment > 0 || onFerry ? {} : { status: 'AVAILABLE' as const }),
          },
        }).catch(() => undefined);
      }
      if (leg.driverId) {
        const otherLeg = await driverHasOpenReturnLeg(tx, leg.driverId, { excludeLegId: leg.id });
        const otherAssignment = typeof tx.carAssignment?.count === 'function'
          ? await tx.carAssignment.count({ where: { driverId: leg.driverId, releasedAt: null, request: { status: { in: activeStates } } } })
          : 0;
        if (!otherLeg && otherAssignment === 0) {
          await tx.driver.update({ where: { id: leg.driverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
        }
      }
      await tx.tripChangeLog.create({
        data: {
          requestId: leg.requestId,
          assignmentId: leg.assignmentId,
          legId: leg.id,
          changeType: 'OLD_LEG_RETURNED',
          actorId: actor.userId ?? null,
          actorName: actor.username,
          reason: reason || null,
          before: { status: 'RETURNING' } as any,
          after: { status: 'COMPLETED', endOdoKm: km, driverBackAtOfficeAt: now } as any,
        },
      }).catch(() => undefined);
      const newLegDone = !releasedOrphanAssignment && !!a && (
        a.releasedAt != null || a.driverBackAtOfficeAt != null || a.endOdoAt != null || a.endOdoKm != null
        || a.trip?.status === 'COMPLETED' || a.trip?.status === 'CANCELLED'
      );
      if (newLegDone && leg.request?.status === 'IN_PROGRESS') {
        if (a.releasedAt == null) {
          await tx.carAssignment.update({
            where: { id: a.id },
            data: { releasedAt: now, estimatedReturnAt: null },
          });
          await syncLegForAssignment(tx, a.id, { changeType: 'AUTO_COMPLETE' }).catch(() => undefined);
        }
        await tx.carRequest.update({ where: { requestId: leg.requestId }, data: { status: 'COMPLETED' } });
        await tx.requestDocument.update({ where: { id: leg.requestId }, data: { status: 'COMPLETED' } });
        completedRequest = true;
      }
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_RETURNING_LEG_BACK', module: 'CARS', recordId: leg.requestId,
      oldValue: { legId: leg.id, status: 'RETURNING' },
      newValue: {
        legId: leg.id, endOdoKm: km, hasPhoto: !!storedPhoto,
        reason: reason || null, adminOverride: data.adminOverride === true, requestCompleted: completedRequest,
        releasedAssignment: releasedOrphanAssignment,
      },
    });
    if (completedRequest) {
      const tpl = await resolveDriverTemplates(this.notifications);
      await this.notifications.notify({
        userId: leg.request.requesterId,
        type: 'TRIP_COMPLETED',
        title: fillTemplate(tpl.tripCompletedTitle, { doc: leg.request.docNumber }),
        body: tpl.tripCompletedBody,
        link: `/requests/${leg.requestId}`, requestId: leg.requestId,
      }).catch(() => undefined);
      this.push(leg.requestId);
    }
    await this.callTelegram('stampLegReturnCard', leg.id);
    return { success: true, legId: leg.id, status: 'COMPLETED', completedRequest };
  }

  /**
   * Close an overdue ride by hand — the exit that makes the Step 1 hold safe
   * (docs/OVERDUE_RETURN_GUARD_PLAN.md, Step 5).
   *
   * A held car cannot be released or reassigned (Step 4), so without this it has
   * no way back into the pool. The close records the return reading exactly like
   * a Back tap does, but it deliberately does NOT stamp `driverBackAtOfficeAt`:
   * that column means "the driver tapped 🏁" and it feeds the driver discipline
   * report — faking it would hide the very miss this feature exists to expose.
   * Idempotent: a second call on a closed row is a 409, never a second write.
   */
  async closeTripManually(
    requestId: string,
    data: { endOdoKm: number; reason?: string; estimated?: boolean },
    actor: Actor,
  ) {
    const endOdoKm = Number(data.endOdoKm);
    if (!Number.isInteger(endOdoKm) || endOdoKm < 0 || endOdoKm > 9_999_999) {
      throw new BadRequestException('Enter the return odometer reading as whole kilometres');
    }
    const estimated = data.estimated === true;
    const reason = (data.reason ?? '').trim();
    // an estimated number is a guess, and a guess without a reason is worthless
    // to the next person reading the monthly distance
    if (estimated && reason.length < 5) {
      throw new BadRequestException('An estimated return reading needs a reason (at least 5 characters)');
    }

    const assignment = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: {
        request: { select: { docNumber: true, requesterId: true } },
        vehicle: { select: { id: true, vehicleNo: true, currentMileage: true } },
        driver: { select: { id: true, name: true, telegramChatId: true } },
        carRequest: { select: { endDate: true } },
        trip: true,
      },
    });
    if (!assignment) throw new NotFoundException('No assignment for this request');

    if (assignment.releasedAt != null || assignment.driverBackAtOfficeAt != null || assignment.endOdoAt != null) {
      throw new ConflictException('This trip is already closed — there is nothing to close manually');
    }
    // No ride evidence and no STARTED trip: the car never left, so this row
    // belongs to the janitor's "release back to the pool" branch, not here.
    if (!isOutOnRoad(assignment) && assignment.trip?.status !== 'STARTED') {
      throw new ConflictException('This request has no ride to close — no departure was recorded');
    }
    // The departure reading lives on either record: the assignment's departure
    // capture columns (Ready + km) or the trip row's `startMileage` (Start trip
    // / OdometerBox). Checking only `startOdoKm` let a STARTED trip close below
    // its own start, which is a negative distance on the monthly report —
    // completeTrip already refuses exactly that.
    const departureKm = assignment.startOdoKm ?? assignment.trip?.startMileage ?? null;
    if (departureKm != null && endOdoKm < departureKm) {
      throw new BadRequestException(
        `Return reading (${endOdoKm.toLocaleString()} km) cannot be less than the departure reading (${departureKm.toLocaleString()} km)`,
      );
    }
    // Same plausibility bound as captureOdometer: a manual close is another
    // odometer write path, so a typo (e.g. one extra digit) must not inflate
    // mileage and monthly usage past the shared 200 km trip limit.
    if (departureKm != null && endOdoKm > departureKm + CarsService.MAX_TRIP_KM) {
      throw new BadRequestException(
        `Return reading (${endOdoKm.toLocaleString()} km) is more than ${CarsService.MAX_TRIP_KM} km above the departure reading (${departureKm.toLocaleString()} km) — check the number or the vehicle`,
      );
    }

    const now = new Date();
    const planned = assignment.carRequest?.endDate ?? now;
    const effectiveEnd = this.effectiveEnd(planned, assignment.estimatedReturnAt, assignment.requesterDelayUntil);
    const minutesOver = Math.max(0, Math.round((now.getTime() - effectiveEnd.getTime()) / 60_000));
    const returningOpen = await requestHasOpenReturnLeg(this.prisma, requestId);

    await this.prisma.$transaction(async (tx) => {
      // the BACK reading — the same columns captureOdometer writes, minus the
      // photo (a manual close usually has none; OdometerBox can attach one later)
      await tx.carAssignment.update({
        where: { id: assignment.id },
        data: {
          endOdoKm,
          endOdoAt: now,
          releasedAt: now,
          estimatedReturnAt: null,
          // W6 — a pending photo/number must never outlive the closed ride
          pendingOdoStage: null,
          pendingOdoPhoto: null,
          pendingOdoFileId: null,
          pendingOdoKm: null,
          pendingOdoAt: null,
          // the requester's wait stays on the row (history): the ride is closed,
          // so nothing reads it for availability any more
          // deliberately NOT driverBackAtOfficeAt — see the method comment
        },
      });
      if (assignment.trip) await this.closeTripRow(tx, assignment.trip.id, endOdoKm);
      const otherActive = await tx.carAssignment.count({
        where: { vehicleId: assignment.vehicleId, id: { not: assignment.id }, releasedAt: null },
      });
      // B-C1: keep the car IN_USE while an OPEN ferry trip or old RETURNING leg still holds it.
      const onOpenFerry = await hasOpenFerryTrip(tx, assignment.vehicleId);
      const oldLegReturning = await vehicleHasOpenReturnLeg(tx, assignment.vehicleId, { excludeRequestId: requestId });
      await tx.vehicle.update({
        where: { id: assignment.vehicleId },
        data: {
          // never lower the fleet number — the rule captureOdometer already applies
          currentMileage: Math.max(endOdoKm, assignment.vehicle.currentMileage ?? 0),
          ...(otherActive === 0 && !onOpenFerry && !oldLegReturning ? { status: 'AVAILABLE' as const } : {}),
        },
      });
      if (assignment.driverId) {
        const otherTrips = await tx.carAssignment.count({
          where: { driverId: assignment.driverId, id: { not: assignment.id }, releasedAt: null },
        });
        const oldLegReturningDriver = await driverHasOpenReturnLeg(tx, assignment.driverId, { excludeRequestId: requestId });
        if (otherTrips === 0 && !oldLegReturningDriver) {
          await tx.driver.update({ where: { id: assignment.driverId }, data: { status: 'AVAILABLE' } }).catch(() => undefined);
        }
      }
      if (!returningOpen) {
        await tx.carRequest.update({ where: { requestId }, data: { status: 'COMPLETED' } });
        await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'COMPLETED' } });
      }
      await syncLegForAssignment(tx, assignment.id, {
        actorId: actor.userId, actorName: actor.username, changeType: 'MANUAL_CLOSE',
      });
    });

    await this.discardPendingCaptureAfterCommit(assignment.id, (assignment as any).pendingOdoPhoto ?? null);

    const who = { ...(actor.userId ? { userId: actor.userId } : {}), username: actor.username };
    const docNumber = assignment.request.docNumber;
    const closeTpl = await resolveDriverTemplates(this.telegram);
    const kmTxt = fillTemplate(closeTpl.carsCloseKm, { km: endOdoKm.toLocaleString() });
    // the reading keeps its ordinary odometer audit, marked as an admin write so
    // the monthly report can tell a typed-in number from a photographed one
    await this.audit.log({
      ...who,
      action: 'CAR_ODOMETER_RECORDED',
      module: 'CARS',
      recordId: requestId,
      newValue: { stage: 'BACK', km: endOdoKm, photo: false, source: 'ADMIN_MANUAL', estimated, docNumber },
    });
    await this.audit.log({
      ...who,
      action: 'CAR_TRIP_MANUALLY_CLOSED',
      module: 'CARS',
      recordId: requestId,
      newValue: {
        endOdoKm,
        estimated,
        reason: reason || null,
        minutesOver,
        closedById: actor.userId ?? null,
        photo: false,
        docNumber,
      },
    });

    const estimatedTxt = estimated ? closeTpl.carManualCloseEstimated : '';
    const title = fillTemplate(closeTpl.carsAdminCloseTitle, { doc: docNumber });
    const body = fillTemplate(closeTpl.carsAdminCloseBody, { km: kmTxt, est: estimatedTxt });
    await this.notifications.notify({
      userId: assignment.request.requesterId,
      type: 'TRIP_COMPLETED',
      title:  fillTemplate(closeTpl.carManualCloseRequesterTitle, { p1: docNumber }) ,
      body:  fillTemplate(closeTpl.carManualCloseRequesterBody, { p1: kmTxt, p2: estimatedTxt }) ,
      link: `/requests/${requestId}`,
      requestId,
    });
    // the driver's own Telegram card said "on trip" — tell them it is closed
    if (assignment.driver?.telegramChatId) {
      const dist = assignment.startOdoKm != null ? fillTemplate(closeTpl.carsCloseDistance, { km: endOdoKm - assignment.startOdoKm }) : '';
      const tpl = closeTpl;
      await this.telegram
        .sendRaw(assignment.driver.telegramChatId, fillTemplate(tpl.carsCloseAdminNotice, {
          doc: docNumber, km: kmTxt, dist,
        }))
        .catch(() => undefined);
    }
    // the other dispatchers need to see the close, not just the one who did it
    const adminIds = (await this.permissions.usersWithPermissions(['cars.assign'])).filter((id) => id !== actor.userId);
    for (const userId of adminIds) {
      await this.telegram.mirrorToUser(userId, title, body, `/requests/${requestId}`, 'TRIP_COMPLETED').catch(() => undefined);
    }

    this.push(requestId);
    return {
      success: true,
      endOdoKm,
      endOdoAt: now,
      estimated,
      minutesOver,
      released: true,
      driverBackAtOffice: false, // the missing tap stays visible
    };
  }

  // ---------- expenses ----------

  /**
   * Expense access rule: Administration (cars.assign) manages fleet spending, and
   * the requester may add/view expenses for their OWN trip (e.g. fuel paid in cash).
   * Everyone else is forbidden — without this guard any logged-in user could read
   * and write expenses on ANY request by id (no controller-level guard existed).
   */
  private async assertExpenseAccess(requestId: string, actor: Actor) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { requesterId: true },
    });
    if (!request) throw new NotFoundException('Car request not found');
    if (request.requesterId === actor.userId) return; // the owner always has access
    if (await this.permissions.userHas(actor.userId, 'cars.assign')) return; // Administration
    throw new ForbiddenException('Only Administration or the requester can access trip expenses');
  }

  async addExpense(requestId: string, data: {
    type: string; amount: number; description?: string; expenseDate?: string; litres?: number;
  }, actor: Actor) {
    await this.assertExpenseAccess(requestId, actor);
    const assignment = await this.prisma.carAssignment.findUnique({
      where: { requestId },
      include: { trip: true },
    });
    if (!assignment?.trip) throw new NotFoundException('Trip not started for this request');

    if (!data.amount || data.amount <= 0) throw new BadRequestException('Amount must be positive');
    // litres only make sense on fuel — a toll in litres is a typo, not data
    if (data.litres != null && data.type === 'FUEL' && (!Number.isFinite(data.litres) || data.litres <= 0)) {
      throw new BadRequestException('Litres must be a positive number');
    }
    const litres = data.type === 'FUEL' && data.litres ? new Prisma.Decimal(data.litres) : undefined;

    const expense = await this.prisma.carExpense.create({
      data: {
        tripId: assignment.trip.id,
        vehicleId: assignment.vehicleId,
        type: data.type as never,
        amount: new Prisma.Decimal(data.amount),
        litres,
        description: data.description,
        expenseDate: data.expenseDate ? new Date(data.expenseDate) : new Date(),
        createdById: actor.userId,
      },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'CAR_EXPENSE_ADDED', module: 'CARS', recordId: expense.id,
      newValue: { requestId, type: data.type, amount: data.amount, litres: litres ? Number(litres) : undefined },
    });
    return expense;
  }

  async listExpenses(requestId: string, actor: Actor) {
    await this.assertExpenseAccess(requestId, actor);
    const assignment = await this.prisma.carAssignment.findUnique({ where: { requestId }, include: { trip: true } });
    if (!assignment?.trip) return [];
    return this.prisma.carExpense.findMany({
      where: { tripId: assignment.trip.id },
      orderBy: { expenseDate: 'desc' },
    });
  }
}
