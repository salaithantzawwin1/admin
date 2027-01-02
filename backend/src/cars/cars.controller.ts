import { BadRequestException, Body, Controller, Get, Param, Patch, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Transform } from 'class-transformer';
import { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { TelegramService } from '../telegram/telegram.service';
import { CarsService } from './cars.service';
import { TripRemindersService } from './trip-reminders.service';
import { Actor } from '../org/org.service';

/**
 * Vehicle types accepted on car requests — MUST mirror the Prisma `VehicleType`
 * enum. The old hard-coded 7-value list rejected MINIVAN/MINIBUS/LIMOUSINE/
 * STAFF_BUS/VAN_CARGO requests with 400 even though the schema and the Fleet
 * panel accept them.
 */
const VEHICLE_TYPES = [
  'SEDAN', 'SUV', 'PICKUP', 'VAN', 'BUS', 'TRUCK', 'OTHER',
  'MINIVAN', 'MINIBUS', 'LIMOUSINE', 'STAFF_BUS', 'VAN_CARGO',
] as const;

class CreateCarRequestDto {
  @IsString() @MinLength(2) @MaxLength(200) destination!: string;
  @IsDateString() startDate!: string;
  @IsOptional() @IsDateString() endDate?: string; // optional — defaults to 17:00 same day
  @IsOptional() @IsString() @MaxLength(4000) description?: string;
  @IsOptional() @IsString() @MaxLength(500) purpose?: string;
  @IsOptional() @IsInt() @Min(1) @Max(60) passengers?: number;
  @IsOptional() @IsIn(VEHICLE_TYPES) vehicleTypeRequired?: string;
  @IsOptional() @IsIn(['FULL_DAY', 'HALF_DAY_AM', 'HALF_DAY_PM', 'CUSTOM_HOURS']) timeSlot?: string;
  @IsOptional() @IsString() @MaxLength(200) pickupLocation?: string;
  @IsOptional() @IsString() @MaxLength(500) specialRequest?: string;
  /** self-drive: the requester needs a car but no company driver (default: driver needed) */
  @IsOptional() @IsBoolean() driverRequired?: boolean;
}

class UpdateCarRequestDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) destination?: string;
  @IsOptional() @IsString() @MaxLength(500) purpose?: string;
  @IsOptional() @IsDateString() startDate?: string;
  @IsOptional() @IsDateString() endDate?: string;
  @IsOptional() @IsInt() @Min(1) @Max(60) passengers?: number;
  @IsOptional() @IsIn(VEHICLE_TYPES) vehicleTypeRequired?: string;
  @IsOptional() @IsIn(['FULL_DAY', 'HALF_DAY_AM', 'HALF_DAY_PM', 'CUSTOM_HOURS']) timeSlot?: string;
  @IsOptional() @IsString() @MaxLength(200) pickupLocation?: string;
  @IsOptional() @IsString() @MaxLength(500) specialRequest?: string;
  @IsOptional() @IsBoolean() driverRequired?: boolean;
}

class AdminEditCarRequestDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(200) destination?: string;
  @IsOptional() @IsString() @MaxLength(500) purpose?: string;
  @IsOptional() @IsInt() @Min(1) @Max(60) passengers?: number;
  /** Administration may set the self-drive choice for a request that never carried it */
  @IsOptional() @IsBoolean() driverRequired?: boolean;
  /** Optional Trip Instructions for the driver — stored on the assignment */
  @IsOptional() @IsString() @MaxLength(1000) tripInstruction?: string;
}

class AssignDto {
  @IsString() vehicleId!: string;
  @IsOptional() @IsString() driverId?: string;
  /** Shared trip: allow an overlapping same-car/driver assignment (convoy mode). */
  @IsOptional() @IsBoolean() share?: boolean;
  /** Q19 (Plan §21): explicit live trip to join as a shared ride (same car + driver). */
  @IsOptional() @IsString() @MaxLength(100) shareWithRequestId?: string;
  /** BR-6: Administration confirmed in the dialog that B's pickup is on the live trip's route. */
  @IsOptional() @IsBoolean() routeConfirmed?: boolean;
  /** Optional Trip Instructions for the driver — stored on the assignment */
  @IsOptional() @IsString() @MaxLength(1000) tripInstruction?: string;
}

class StartTripDto {
  @IsInt() @Min(0) startMileage!: number;
}

class CompleteTripDto {
  @IsInt() @Min(0) endMileage!: number;
  @IsOptional() @IsString() @MaxLength(1000) remarks?: string;
}

/** Clear a pending READY capture — the admin note is required and trimmed. */
export class ClearPendingOdometerDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(500)
  comment!: string;
}

/** RC-9: accept a refused departure reading (below-last-return) — note required. */
export class OverrideOdometerDto {
  @IsOptional()
  @IsString()
  stage?: string;
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(300)
  note!: string;
}

/** Administration close of an overdue ride: the return km is required, a reason
 *  only when the number is an estimate (OVERDUE_RETURN_GUARD_PLAN.md, Step 5). */
class CloseTripDto {
  @IsInt() @Min(0) @Max(9999999) endOdoKm!: number;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
  @IsOptional() @IsBoolean() estimated?: boolean;
}

class ExpenseDto {
  @IsIn(['FUEL', 'TOLL', 'PARKING', 'REPAIR', 'OTHER']) type!: string;
  @IsNumber() @Min(0.01) @Max(999999999) amount!: number;
  /** FUEL only — the receipt's litres; price per litre is derived server-side */
  @IsOptional() @IsNumber() @Min(0.1) @Max(10000) litres?: number;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsDateString() expenseDate?: string;
}

/** The two waits a requester may ask for (⏰ 15 / ⏰ 30) — the same pair the
 *  Telegram card offers. A free-text minute count is deliberately NOT accepted. */
class RequesterDelayDto {
  @IsInt() @IsIn([15, 30]) minutes!: number;
}

/** The requester's return-ETA move: relative minutes (the web chips) or an
 *  absolute ISO time (a future typed clock). Bounds and the extend-only rule
 *  live in applyRequesterEta() — the same method the Telegram path calls. */
class RequesterEtaDto {
  @IsOptional() @IsInt() @Min(1) @Max(4320) minutes?: number;
  @IsOptional() @IsDateString() eta?: string;
}

/** Web Car Panel resolution of a driver-reported requester no-show. */
class NoShowActionDto {
  @IsIn(['WAIT', 'END']) action!: 'WAIT' | 'END';
  @IsOptional() @IsString() @MaxLength(500) comment?: string;
}

@ApiTags('cars')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('cars')
export class CarsController {
  constructor(private cars: CarsService, private telegram: TelegramService, private reminders: TripRemindersService) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  @Post('requests')
  create(@Req() req, @Body() dto: CreateCarRequestDto) {
    return this.cars.createCarRequest(dto, this.actor(req));
  }

  /** APPROVED car requests still waiting for a vehicle assignment (Administration queue).
   *  fleet.read guard: the queue carries requester names + destinations — previously
   *  ANY logged-in user could read it (same for /assignments and /availability below). */
  @RequirePermissions(PERMISSIONS.FLEET_READ)
  @Get('requests/approved-unassigned')
  approvedUnassigned(
    @Query('q') q?: string,
    @Query('upcoming') upcoming?: string,
    @Query('sort') sort?: string,
  ) {
    return this.cars.listApprovedUnassigned({
      q: (q ?? '').trim().slice(0, 80) || undefined,
      upcoming: upcoming === '1' || upcoming === 'true',
      sort: sort === 'startDate_asc' || sort === 'startDate_desc' ? sort : 'newest',
    });
  }

  /** Shift-handover summary: on-road trips (⏰ delays flagged), today's trips,
   *  blocked vehicles — the next Administration shift picks up from here. */
  @RequirePermissions(PERMISSIONS.FLEET_READ)
  @Get('handover')
  handover() {
    return this.cars.handover();
  }

  /** Car requests in my department(s) still missing the optional manager ack. */
  @Get('manager-acks/pending')
  pendingManagerAcks(@Req() req) {
    return this.cars.myPendingManagerAcks(req.user.id);
  }

  /** OPTIONAL manager ack — pure FYI, never blocks the workflow. */
  @Post('requests/:requestId/manager-ack')
  managerAck(@Req() req, @Param('requestId') requestId: string) {
    return this.cars.managerAck(requestId, this.actor(req));
  }

  /** Clash preview for a time window (form pre-warning, before submitting). */
  @Get('availability/conflicts')
  windowConflicts(@Query('startDate') startDate: string, @Query('endDate') endDate: string) {
    return this.cars.checkWindowConflicts(startDate, endDate);
  }

  /** Fleet status overview for requesters (informational, no personal data). */
  @Get('fleet-overview')
  fleetOverview() {
    return this.cars.requesterFleetOverview();
  }

  /** §21 live-share picker: live trips this APPROVED request can join (same car + driver rules). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('requests/:requestId/share-candidates')
  shareCandidates(@Param('requestId') requestId: string) {
    return this.cars.shareCandidates(requestId);
  }

  /** Read-only seat-capacity preview for the Assign/Join dialog (warning only). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('requests/:requestId/seat-preview')
  seatPreview(
    @Param('requestId') requestId: string,
    @Query('vehicleId') vehicleId?: string,
    @Query('shareWithRequestId') shareWithRequestId?: string,
  ) {
    return this.cars.seatPreview(requestId, {
      vehicleId: vehicleId || undefined,
      shareWithRequestId: shareWithRequestId || undefined,
    });
  }

  @Get('requests/:requestId')
  byRequest(@Req() req, @Param('requestId') requestId: string) {
    return this.cars.findByRequest(requestId, this.actor(req));
  }

  @Patch('requests/:requestId')
  update(@Req() req, @Param('requestId') requestId: string, @Body() dto: UpdateCarRequestDto) {
    return this.cars.updateCarRequest(requestId, dto, this.actor(req));
  }

  /** Vehicle availability in a window — fleet data, not personal: fleet.read. */
  @RequirePermissions(PERMISSIONS.FLEET_READ)
  @Get('availability')
  availability(
    @Query('vehicleId') vehicleId: string,
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('excludeRequestId') excludeRequestId?: string,
  ) {
    return this.cars.checkAvailability(vehicleId, startDate, endDate, excludeRequestId);
  }

  /** Assignment list carries requester names — Administration/superuser eyes only. */
  @RequirePermissions(PERMISSIONS.FLEET_READ)
  @Get('assignments')
  assignments(@Query('activeOnly') activeOnly?: string) {
    return this.cars.listAssignments(activeOnly === 'true');
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/assign')
  assign(@Req() req, @Param('requestId') requestId: string, @Body() dto: AssignDto) {
    return this.cars.assign(requestId, { ...dto, share: dto.share === true }, this.actor(req));
  }

  /** Administration manual ack override — same effects as the driver's Telegram buttons
   *  (used when the driver confirms by phone and Telegram is unavailable). */
  /**
   * Odometer (car kilo) at READY (departure) or BACK (return) — multipart:
   * `km` = the reading, `file` = the dashboard photo.
   */
  @Post('assignments/:assignmentId/odometer')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  captureOdometer(
    @Req() req,
    @Param('assignmentId') assignmentId: string,
    @Body() body: { stage?: string; km?: string },
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.cars.captureOdometer(assignmentId, body, file, this.actor(req));
  }

  /** RC-9: override a refused below-last-return departure reading (note required, audited). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('assignments/:assignmentId/odometer/override')
  overrideOdometer(
    @Req() req,
    @Param('assignmentId') assignmentId: string,
    @Body() dto: OverrideOdometerDto,
  ) {
    return this.cars.overrideOdometer(assignmentId, dto, this.actor(req));
  }

  /** Clear a driver's pending READY capture after admin confirms the car did not leave. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/odometer/clear-pending')
  clearPendingOdometer(@Req() req, @Param('requestId') requestId: string, @Body() dto: ClearPendingOdometerDto) {
    return this.cars.clearPendingOdometer(requestId, dto.comment, this.actor(req));
  }

  /** Odometer photo of one stage (READY | BACK) — request-access checked in the service. */
  @Get('assignments/:assignmentId/odometer/:stage/photo')
  async odometerPhoto(@Req() req, @Param('assignmentId') assignmentId: string, @Param('stage') stage: string, @Res() res: Response) {
    const { filePath, mime } = await this.cars.odometerPhoto(assignmentId, stage, this.actor(req));
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.sendFile(filePath);
  }

  /** Plan §23 — old returning leg's odometer photo (READY | BACK), request-access checked. */
  @Get('legs/:legId/odometer/:stage/photo')
  async legOdometerPhoto(@Req() req, @Param('legId') legId: string, @Param('stage') stage: string, @Res() res: Response) {
    const { filePath, mime } = await this.cars.legOdometerPhoto(legId, stage, this.actor(req));
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.sendFile(filePath);
  }

  /** Monthly distance per vehicle (`?month=YYYY-MM`), from the odometer readings. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('usage')
  vehicleUsage(@Query('month') month?: string) {
    return this.cars.vehicleUsage(month);
  }

  /** Send the weekly usage summary now (the Monday 08:00 cron is the same message). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('usage/weekly-digest')
  sendWeeklyUsageDigest() {
    return this.reminders.sendWeeklyUsageDigestNow();
  }

  /** Monthly distance trend per vehicle (last `months` months) + fuel per km. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('usage/trend')
  vehicleUsageTrend(@Query('month') month?: string, @Query('months') months?: string) {
    return this.cars.vehicleUsageTrend(month, Number(months) || 6);
  }

  /** The same report as a spreadsheet-friendly CSV (`?month=YYYY-MM`). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('usage.csv')
  async vehicleUsageCsv(@Query('month') month: string | undefined, @Res() res: Response) {
    const { filename, csv } = await this.cars.vehicleUsageCsv(month);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }

  /** All-time usage per requester (`?page=1&limit=20`), sorted by distance. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('usage/requesters')
  requesterUsage(@Query('page') page?: string, @Query('limit') limit?: string) {
    return this.cars.requesterUsage(page, limit);
  }

  /** The whole requester report as CSV (all requesters, not just one page). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('usage/requesters.csv')
  async requesterUsageCsv(@Res() res: Response) {
    const { filename, csv } = await this.cars.requesterUsageCsv();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('assignments/simulate-ack')
  simulateAck(@Req() req, @Body() dto: { assignmentId?: string; action?: string; override?: boolean }) {
    if (!dto.assignmentId || !['noted', 'arrived', 'depart', 'returned'].includes(dto.action ?? '')) {
      throw new BadRequestException('assignmentId and action (noted|arrived|depart|returned) are required');
    }
    return this.telegram.manualAck(
      dto.assignmentId,
      dto.action as 'noted' | 'arrived' | 'depart' | 'returned',
      this.actor(req),
      // Ready / Back normally wait for the driver's odometer photo + number; the
      // override is the desk's explicit escape hatch and lands in the audit trail.
      { override: dto.override === true },
    );
  }


  /** AD-3 / Q10: undo a driver or Administration Back at Office while the request
   *  is still open and no return odometer exists. Reason is mandatory. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/undo-back')
  undoBack(@Req() req, @Param('requestId') requestId: string, @Body() body: { reason?: string; comment?: string }) {
    return this.telegram.undoBackAtOffice(requestId, this.actor(req), body?.reason ?? body?.comment);
  }

  /** Combined "Back at Office — BOTH trips" for a shared-trip pair — frees the car
   *  once, completes every still-active member request, repaints both driver cards. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/combined-back')
  combinedBack(@Req() req, @Param('requestId') requestId: string) {
    return this.cars.combinedBack(requestId, this.actor(req));
  }

  /** Administration: cancel an APPROVED/assigned car request (fleet plan change). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/admin-cancel')
  adminCancel(@Req() req, @Param('requestId') requestId: string, @Body() body: { comment?: string }) {
    return this.cars.adminCancelApproved(requestId, body.comment, this.actor(req));
  }

  /** Web Car Panel — resolve a requester no-show: WAIT (+15 min, tell driver) or END (cancel before Depart). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/no-show')
  resolveNoShow(@Req() req, @Param('requestId') requestId: string, @Body() dto: NoShowActionDto) {
    return dto.action === 'END'
      ? this.cars.endRequesterNoShow(requestId, this.actor(req), dto.comment)
      : this.telegram.applyRequesterNoShowWait(requestId, this.actor(req));
  }

  /** Web Car Panel — Administration records "Requester arrived" (same write as the driver's reqin tap). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/requester-arrived')
  requesterArrivedAdmin(@Req() req, @Param('requestId') requestId: string) {
    return this.telegram.applyRequesterArrivedByAdmin(requestId, this.actor(req));
  }

  /** Administration may correct destination / purpose / passengers of a trip that
   *  is already approved — even one that COMPLETED (the desk fixes it when the
   *  requester phones in a change). Who + when + what lands in the audit trail. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Patch('requests/:requestId/admin-edit')
  adminEdit(@Req() req, @Param('requestId') requestId: string, @Body() dto: AdminEditCarRequestDto) {
    return this.cars.adminEditCarRequest(requestId, dto, this.actor(req));
  }

  /** Administration: shift the time window of an APPROVED/PENDING car request. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Patch('requests/:requestId/admin-shift')
  adminShift(@Req() req, @Param('requestId') requestId: string, @Body() body: { startDate: string; endDate?: string; comment?: string }) {
    return this.cars.adminShiftTime(requestId, body, this.actor(req));
  }

  /**
   * Driver-reported ETA (⏰ Delay): when the car is actually expected back.
   * Administration or the assigned driver may set it; effective-end on the fleet
   * card / conflict pre-warning = max(planned end, ETA) until Back at Office.
   */
  // Administration-only (CarPanel gates the ETA control on cars.assign): the
  // driver's own ETA path is Telegram (chat-verified service call), never this
  // endpoint — without this guard any logged-in user could rewrite any trip's
  // ETA (verified: a finance account got 201 on someone else's trip).
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/eta')
  setEta(@Req() req, @Param('requestId') requestId: string, @Body() body: { minutes?: number; eta?: string }) {
    return this.cars.setEstimatedReturn(requestId, { minutes: body.minutes, eta: body.eta }, this.actor(req));
  }

  /**
   * ⏰ The requester's own "I'll be 15/30 minutes late" from the web — the twin of
   * the Telegram rlate button, for accounts with no bound chat (they had no way to
   * report at all, so the driver's wait stayed invisible to everyone).
   *
   * Deliberately NO @RequirePermissions: a requester does not hold cars.assign, and
   * the guard that matters is the owner check inside applyRequesterDelay() — the
   * same method the Telegram path calls.
   */
  @Post('requests/:requestId/requester-delay')
  requesterDelay(@Req() req, @Param('requestId') requestId: string, @Body() dto: RequesterDelayDto) {
    return this.telegram.applyRequesterDelay(requestId, dto.minutes, this.actor(req), 'web');
  }

  /**
   * ⏰ The requester's own "the car will come back later" from the web — the
   * twin of the Telegram reta buttons. Deliberately NO @RequirePermissions:
   * same reason as requester-delay — the owner check inside
   * applyRequesterEta() is the guard (IN_PROGRESS + trip STARTED + extend-only).
   */
  @Post('requests/:requestId/requester-eta')
  requesterEta(@Req() req, @Param('requestId') requestId: string, @Body() dto: RequesterEtaDto) {
    return this.telegram.applyRequesterEta(requestId, { minutes: dto.minutes, eta: dto.eta }, this.actor(req), 'web');
  }

  /** Phase 6 — Administration confirms a requester ETA extension that clashes with another trip. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/requester-eta/confirm-clash')
  confirmRequesterEtaClash(
    @Req() req,
    @Param('requestId') requestId: string,
    @Body() body: { minutes?: number; eta?: string; reason?: string },
  ) {
    return this.telegram.applyRequesterEta(
      requestId,
      { minutes: body?.minutes, eta: body?.eta },
      this.actor(req),
      'web',
      { adminConfirm: true, reason: body?.reason },
    );
  }

  /** Phase 6 — Administration extends the requester wait past the 120-minute cap with a mandatory reason. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/requester-wait/extend')
  extendRequesterWait(
    @Req() req,
    @Param('requestId') requestId: string,
    @Body() body: { minutes?: number; reason?: string },
  ) {
    return this.telegram.extendRequesterWaitByAdmin(requestId, Number(body?.minutes), body?.reason ?? '', this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/reassign')
  reassign(@Req() req, @Param('requestId') requestId: string, @Body() body: { vehicleId?: string; driverId?: string; reason?: string; confirmSharedSplit?: boolean }) {
    if (!body?.vehicleId) throw new BadRequestException('vehicleId is required');
    return this.cars.reassign(requestId, {
      vehicleId: body.vehicleId,
      driverId: body.driverId || undefined,
      reason: body.reason,
      ...(body.confirmSharedSplit === true ? { confirmSharedSplit: true } : {}),
    }, this.actor(req));
  }

  /** Plan shared-trip seat capacity + undo change — admin-only undo of the latest driver/vehicle change. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/undo-change')
  undoChange(@Req() req, @Param('requestId') requestId: string, @Body() body: { reason?: string }) {
    return this.cars.undoLastChange(requestId, this.actor(req), body?.reason);
  }

  /** Plan §23 Phase B — Administration records the old vehicle's Back at Office after a swap (override). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('legs/:legId/return')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  returnOldLeg(
    @Req() req,
    @Param('legId') legId: string,
    @Body() body: { endOdoKm?: number | string; reason?: string },
    @UploadedFile() file?: any,
  ) {
    return this.cars.returnOldLeg(legId, {
      endOdoKm: body?.endOdoKm,
      reason: body?.reason,
      adminOverride: true,
      ...(file ? { photo: { buffer: file.buffer, size: file.size } } : {}),
    }, this.actor(req));
  }

  /** Phase 4 — Administration confirms a pending driver handover when the previous driver cannot tap Hand Over. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/confirm-handover')
  confirmHandover(@Req() req, @Param('requestId') requestId: string, @Body() body: { reason?: string }) {
    return this.cars.confirmHandover(requestId, body?.reason, this.actor(req));
  }

  /** Q12 — trips affected if this request moves to another car/driver or breaks down. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Get('requests/:requestId/change-impact')
  changeImpact(@Param('requestId') requestId: string, @Query('vehicleId') vehicleId?: string, @Query('driverId') driverId?: string) {
    return this.cars.changeImpact(requestId, { vehicleId: vehicleId || undefined, driverId });
  }

  /** Phase 5 — driver reports a breakdown after departure (waiting replacement). */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/report-issue')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  reportIssue(
    @Req() req,
    @Param('requestId') requestId: string,
    @Body() body: { reason?: string; location?: string; endOdoKm?: string },
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.cars.reportIssue(requestId, {
      reason: body?.reason,
      location: body?.location,
      ...(body?.endOdoKm !== undefined && body.endOdoKm !== '' ? { endOdoKm: body.endOdoKm } : {}),
      ...(file ? { photo: { buffer: file.buffer, size: file.size } } : {}),
    }, this.actor(req));
  }

  /** Phase 5 — Administration assigns a replacement car after a reported issue. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/assign-replacement')
  assignReplacement(@Req() req, @Param('requestId') requestId: string, @Body() body: { vehicleId?: string; driverId?: string; reason?: string }) {
    if (!body?.vehicleId) throw new BadRequestException('vehicleId is required');
    return this.cars.assignReplacement(requestId, {
      vehicleId: body.vehicleId,
      driverId: body.driverId || undefined,
      reason: body.reason,
    }, this.actor(req));
  }

  /** Q7 — Administration closes a request with no replacement car as INCOMPLETE. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/incomplete')
  markIncomplete(@Req() req, @Param('requestId') requestId: string, @Body() body: { reason?: string }) {
    return this.cars.markIncomplete(requestId, body?.reason, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/release')
  release(@Req() req, @Param('requestId') requestId: string) {
    return this.cars.release(requestId, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/trip/start')
  startTrip(@Req() req, @Param('requestId') requestId: string, @Body() dto: StartTripDto) {
    return this.cars.startTrip(requestId, dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/trip/complete')
  completeTrip(@Req() req, @Param('requestId') requestId: string, @Body() dto: CompleteTripDto) {
    return this.cars.completeTrip(requestId, dto, this.actor(req));
  }

  /** Close an OVERDUE ride by hand with the return reading — the only way out of
   *  the hold (release/reassign are refused while the car is still out). Audited,
   *  notified, and it does not fake the driver's 🏁 Back at Office tap. */
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  @Post('requests/:requestId/trip/close')
  closeTripManually(@Req() req, @Param('requestId') requestId: string, @Body() dto: CloseTripDto) {
    return this.cars.closeTripManually(requestId, dto, this.actor(req));
  }

  /** Expense access (cars.assign or the request's owner) is enforced in the service —
   *  these endpoints previously had NO access control at all. */
  @Post('requests/:requestId/expenses')
  addExpense(@Req() req, @Param('requestId') requestId: string, @Body() dto: ExpenseDto) {
    return this.cars.addExpense(requestId, dto, this.actor(req));
  }

  @Get('requests/:requestId/expenses')
  expenses(@Req() req, @Param('requestId') requestId: string) {
    return this.cars.listExpenses(requestId, this.actor(req));
  }
}
