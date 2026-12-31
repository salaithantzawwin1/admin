import { BadRequestException, Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ArrayMinSize, IsArray, IsIn, IsISO8601, IsInt, IsNumber, IsOptional, IsString, IsUUID, MaxLength, MinLength, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { IsNotEmpty, IsBoolean } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PermissionsService } from '../auth/permissions.service';
import { PERMISSIONS } from '../auth/permissions';
import { WorkflowService } from './workflow.service';
import { WorkflowAdminService } from './workflow-admin.service';
import { DelegationsService } from './delegations.service';
import { CreateDelegationDto } from './dto/delegation.dto';
import { Actor } from '../org/org.service';

// Note: CAR_REQUEST is intentionally excluded — it must be created via POST /cars/requests
// so the CarRequest extension row (destination, dates, vehicle type…) always exists.
export class CreateRequestDto {
  @IsString() @MinLength(3) @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(4000) description?: string;
  @IsOptional() @IsIn(['GENERIC_REQUEST', 'MEETING_ROOM_REQUEST', 'PURCHASE_REQUEST', 'OFFICE_SUPPLY_REQUEST', 'TRAVEL_REQUEST', 'MAINTENANCE_REQUEST'])
  docType?: string;
}

export class UpdateRequestDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MaxLength(4000) description?: string;
}

export class ApprovalCommentDto {
  @IsOptional() @IsString() @MaxLength(2000) comment?: string;
  /** P3-8 (D17): PUBLIC (default) or INTERNAL — internal comments are hidden
   *  from the requester in the history. RETURN rejects INTERNAL. */
  @IsOptional() @IsIn(['PUBLIC', 'INTERNAL']) commentVisibility?: string;
}

/** P1-6: cancelling always needs a written reason (spec S8). The reason is
 *  REQUIRED in the body for cancel-approved (POST). For DELETE the same DTO
 *  is optional at the pipe level because some HTTP clients drop DELETE
 *  bodies — the service enforces the reason either way (body or ?reason=). */
export class CancelReasonDto {
  @IsString() @MinLength(3) @MaxLength(2000) reason!: string;
}

export class CancelReasonOptionalDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(2000) reason?: string;
}

// ---------- workflow admin (design §8 band routing) ----------

export class WorkflowStepDto {
  @IsInt() @Min(1) level!: number;
  @IsString() @MinLength(2) roleName!: string;
  @IsOptional() @IsInt() @Min(1) minApprovals?: number;
}

export class CreateWorkflowDto {
  @IsString() @MinLength(3) @MaxLength(64) module!: string;
  @IsString() @MinLength(3) @MaxLength(120) name!: string;
  @IsOptional() @IsNumber() @Min(0) minAmount?: number;
  @IsOptional() @IsNumber() @Min(0) maxAmount?: number;
  /** P2-1 (D5): department override seam — omitted/null means global. */
  @IsOptional() @IsUUID() departmentId?: string | null;
  @IsArray() @ValidateNested({ each: true }) @Type(() => WorkflowStepDto)
  steps!: WorkflowStepDto[];
}

export class UpdateWorkflowDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(120) name?: string;
  @IsOptional() @IsBoolean() active?: boolean;
  /** explicit null clears a band side — isNumber allows the DTO to carry null via any. */
  @IsOptional() minAmount?: number | null;
  @IsOptional() maxAmount?: number | null;
  @IsOptional() @IsUUID() departmentId?: string | null;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => WorkflowStepDto)
  steps?: WorkflowStepDto[];
}

@ApiTags('workflow')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class WorkflowController {
  constructor(
    private workflow: WorkflowService,
    private delegations: DelegationsService,
    private permissions: PermissionsService,
    private workflowAdmin: WorkflowAdminService,
  ) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  // ---------- requests ----------
  @Get('requests')
  async list(
    @Req() req,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('scope') scope?: string,
    @Query('docType') docType?: string,
    @Query('archived') archived?: string,
    // Requests tab search/filter: free text (requester, driver, destination,
    // doc no) plus an exact department and driver
    @Query('q') q?: string,
    @Query('departmentId') departmentId?: string,
    @Query('driverId') driverId?: string,
    // Dashboard car-trip odometer alert: only trips with an unresolved odometer issue.
    // '1'/'true' = last 30 days, 'older' = everything older than 30 days.
    @Query('odometerIssue') odometerIssue?: string,
    // "Show resolved/dismissed" on the odometer issue list
    @Query('issueClosed') issueClosed?: string,
    // Requests-tab upcoming/future filter + requested-start sort
    @Query('upcoming') upcoming?: string,
    @Query('sort') sort?: string,
  ) {
    // RBAC: the office-wide (unscoped) list needs requests.read.all — callers
    // without it are silently scoped down to their own requests instead of 403
    // (MyRequests/CarRequests share one list component; 'dept' is checked in the service).
    let effectiveScope = scope;
    if (scope !== 'mine' && scope !== 'dept') {
      const granted = await this.permissions.forUser(req.user.id);
      if (!granted.includes(PERMISSIONS.REQUESTS_READ_ALL)) effectiveScope = 'mine';
    }
    return this.workflow.list({
      page: Math.max(1, Number(page || 1)),
      pageSize: Math.min(100, Number(pageSize || 20)),
      status,
      docType,
      archived,
      q: (q ?? '').trim().slice(0, 80) || undefined,
      departmentId: departmentId || undefined,
      driverId: driverId || undefined,
      odometerIssue: odometerIssue === 'older'
        ? 'older'
        : (odometerIssue === '1' || odometerIssue === 'true' ? 'recent' : undefined),
      odometerIssueIncludeClosed: issueClosed === '1' || issueClosed === 'true',
      upcoming: upcoming === '1' || upcoming === 'true',
      sort: sort === 'startDate_asc' || sort === 'startDate_desc' ? sort : 'newest',
      mine: effectiveScope === 'mine',
      dept: effectiveScope === 'dept',
    }, this.actor(req));
  }

  @Post('requests')
  create(@Req() req, @Body() dto: CreateRequestDto) {
    // An OSR needs item lines and a stock ledger, which only the Inventory
    // module can create — a generic document (title only) can never be
    // fulfilled and used to sit APPROVED forever (OSR-202611-0001).
    if (dto.docType === 'OFFICE_SUPPLY_REQUEST') {
      throw new BadRequestException('Office supply requests are created from Inventory → Office supplies (pick items and quantities)');
    }
    return this.workflow.create(dto, this.actor(req));
  }

  @Get('requests/inbox')
  inbox(@Req() req, @Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.workflow.inbox(this.actor(req), Math.max(1, Number(page || 1)), Math.min(100, Number(pageSize || 20)));
  }

  /** Sidebar badge: the inbox size as a COUNT (no document rows). */
  @Get('requests/inbox/count')
  async inboxCount(@Req() req) {
    return { count: await this.workflow.inboxCount(this.actor(req)) };
  }

  @Get('requests/:id')
  detail(@Req() req, @Param('id') id: string) {
    return this.workflow.detail(id, this.actor(req));
  }

  @Patch('requests/:id')
  update(@Req() req, @Param('id') id: string, @Body() dto: UpdateRequestDto) {
    return this.workflow.update(id, dto, this.actor(req));
  }

  @Post('requests/:id/submit')
  submit(@Req() req, @Param('id') id: string) {
    return this.workflow.submit(id, this.actor(req));
  }

  @Post('requests/:id/approve')
  approve(@Req() req, @Param('id') id: string, @Body() dto: ApprovalCommentDto) {
    return this.workflow.approve(id, dto.comment, this.actor(req), dto.commentVisibility);
  }

  @Post('requests/:id/reject')
  reject(@Req() req, @Param('id') id: string, @Body() dto: ApprovalCommentDto) {
    return this.workflow.reject(id, dto.comment, this.actor(req), dto.commentVisibility);
  }

  @Post('requests/:id/return')
  returnRequest(@Req() req, @Param('id') id: string, @Body() dto: ApprovalCommentDto) {
    return this.workflow.returnToRequester(id, dto.comment, this.actor(req), dto.commentVisibility);
  }

  @Delete('requests/:id')
  cancel(@Req() req, @Param('id') id: string, @Body() dto: CancelReasonOptionalDto, @Query('reason') reason?: string) {
    return this.workflow.cancel(id, this.actor(req), dto?.reason ?? reason);
  }

  /** Requester cancels an APPROVED request — routed to the owning module so the
   *  vehicle/room/stock is freed and Administration + driver get notified. */
  @Post('requests/:id/cancel-approved')
  cancelApproved(@Req() req, @Param('id') id: string, @Body() dto: CancelReasonDto) {
    return this.workflow.cancelApproved(id, this.actor(req), dto?.reason);
  }

  // ---------- delegations ----------
  @Get('delegations')
  listDelegations(@Req() req) {
    return this.delegations.listMine(this.actor(req));
  }

  @Post('delegations')
  createDelegation(@Req() req, @Body() dto: CreateDelegationDto) {
    return this.delegations.create(dto, this.actor(req));
  }

  @Patch('delegations/:id/end')
  endDelegation(@Req() req, @Param('id') id: string) {
    return this.delegations.end(id, this.actor(req));
  }

  // ---------- workflow admin (users.manage) ----------
  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('workflows')
  listWorkflows() {
    return this.workflowAdmin.list();
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Get('workflows/modules')
  availableModules() {
    return this.workflowAdmin.availableModules();
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Post('workflows')
  createWorkflow(@Req() req, @Body() dto: CreateWorkflowDto) {
    return this.workflowAdmin.create(dto as never, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.USERS_MANAGE)
  @Patch('workflows/:id')
  updateWorkflow(@Req() req, @Param('id') id: string, @Body() dto: UpdateWorkflowDto) {
    return this.workflowAdmin.update(id, dto as never, this.actor(req));
  }
}
