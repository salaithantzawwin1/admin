import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsUUID, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AnyPermission, RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { PermissionsService } from '../auth/permissions.service';
import { ProcurementService, CreatePrInput } from './procurement.service';
import { ProcurementSettingsService, ProcurementUiSettings } from './procurement-settings.service';
import { Actor } from '../org/org.service';

export class PrItemDto {
  /** Test 7: an existing line's id — sent back by the edit form so the line keeps its identity */
  @IsOptional() @IsString() id?: string;
  @IsString() @MinLength(1) @MaxLength(200) description!: string;
  @IsInt() @Min(1) quantity!: number;
  @IsString() @MinLength(1) @MaxLength(32) unit!: string; // spec §3 — Unit is mandatory
  /** Req 4 — Category typed by the requester; Administration confirms it */
  @IsOptional() @IsString() @MaxLength(80) category?: string;
  /** blank = "ask Administration to price" (only with askForPricing) */
  @IsOptional() @IsNumber() estimatedUnitPrice?: number | null;
  @IsOptional() @IsString() accountId?: string;
  @IsOptional() @IsString() assetId?: string;
}

/** P3-1: an IT review decision always carries its comment (spec §6.4). */
export class ItReviewDecisionDto {
  @IsString() @MinLength(1) @MaxLength(2000) comment!: string;
}

export class CreatePurchaseRequestDto {
  @IsOptional() @IsString() @MaxLength(200) title?: string;
  @IsString() @MinLength(1) @MaxLength(2000) justification!: string; // spec §3.1 — Purpose is always mandatory
  @IsOptional() @IsISO8601() requiredDate?: string; // ISO date; mandatory + not past for URGENT (service)
  @IsOptional() @IsIn(['NORMAL', 'URGENT']) priority?: string;
  @IsOptional() @IsString() @MaxLength(64) budgetCode?: string;
  @IsOptional() @IsIn(['NORMAL', 'EMERGENCY', 'DIRECT', 'PETTY_CASH']) purchaseType?: string; // §W4
  @IsOptional() @IsString() @MaxLength(1000) purchaseReason?: string; // mandatory for EMERGENCY/DIRECT (service-validated)
  @IsOptional() @IsString() sourceSupplyRequestId?: string; // OSR this PR buys for
  /** the requester does not know the prices — Administration fills them first */
  @IsOptional() @IsBoolean() askForPricing?: boolean;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => PrItemDto)
  items!: PrItemDto[];
}

class PriceItemDto {
  @IsString() itemId!: string;
  @IsNumber() @Min(0.01) estimatedUnitPrice!: number;
  /** Req 4 — Administration confirms the requester's Category, or corrects it */
  @IsOptional() @IsString() @MaxLength(80) category?: string;
}

class PricePurchaseRequestDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => PriceItemDto)
  items!: PriceItemDto[];
  /** mandatory when a line Category differs from the requester's value */
  @IsOptional() @IsString() @MaxLength(500) categoryReason?: string;
}

export class UpdatePurchaseRequestDto extends CreatePurchaseRequestDto {}

class RfqVendorDto {
  @IsString() supplierId!: string;
}

class CreateRfqDto {
  @IsString() @MinLength(1) @MaxLength(200) title!: string;
  @IsOptional() @IsString() @MaxLength(2000) specification?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsISO8601() dueDate?: string; // quotation due date (design §11)
  @IsOptional() @IsString() purchaseRequestId?: string; // source PR this RFQ asks vendors about
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => RfqVendorDto)
  vendors?: RfqVendorDto[];
}

class UpdateRfqDto extends CreateRfqDto {}

class LinkRfqSourceDto {
  @IsOptional() @IsString() purchaseRequestId?: string; // '' clears the link
}

/** Chart-of-accounts master data (Settings → Accounts). Code optional + unique; '' clears it. */
class CreateAccountDto {
  @IsOptional() @IsString() @MaxLength(32) code?: string;
  @IsString() @MinLength(1) @MaxLength(200) name!: string;
  @IsOptional() @IsString() categoryId?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

class UpdateAccountDto {
  @IsOptional() @IsString() @MaxLength(32) code?: string;
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) name?: string;
  @IsOptional() @IsString() categoryId?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

/** Req 1 (P1-2) + Req 3 (P1-3) — PR form settings. Default ON = today's behaviour. */
class ProcurementSettingsDto {
  @IsOptional() @IsBoolean() requesterPricing?: boolean;
  @IsOptional() @IsBoolean() showPurchaseType?: boolean;
  @IsOptional() @IsBoolean() showBudgetCode?: boolean;
  /** P2-2 (ND-7): URGENT SLA in calendar hours, 1–720. */
  @IsOptional() @IsInt() @Min(1) @Max(720) urgentSlaHours?: number;
  /** P3-3: GRN assets default custodian to the PR requester (default off). */
  @IsOptional() @IsBoolean() grnCustodianDefault?: boolean;
  /** P3-7 (ND-6): the one named store pickup notices point to. */
  @IsOptional() @IsString() @MaxLength(120) storeName?: string;
  /** D19 (ND-4): the one configured currency (three letters, e.g. MMK). */
  @IsOptional() @IsString() @MaxLength(3) currency?: string;
}

class CategoryLineDto {
  @IsString() itemId!: string;
  @IsOptional() @IsString() @MaxLength(80) category?: string;
}

class ConfirmCategoriesDto {
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => CategoryLineDto)
  items!: CategoryLineDto[];
  /** mandatory when a line Category differs from the requester's value */
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

class AddRfqVendorDto {
  @IsString() supplierId!: string;
  @IsOptional() @IsInt() @Min(0) priority?: number;
  @IsOptional() @IsString() @MaxLength(200) contactReason?: string;
}

class QuotationItemDto {
  @IsString() @MinLength(1) @MaxLength(200) description!: string;
  @IsInt() @Min(1) quantity!: number;
  @IsOptional() @IsString() @MaxLength(32) unit?: string;
  @IsNumber() @Min(0) unitPrice!: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) taxPercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) discountPercent?: number;
  @IsOptional() @IsInt() @Min(0) deliveryDays?: number;
  @IsOptional() @IsInt() @Min(0) warrantyMonths?: number;
}

class AddQuotationDto {
  @IsString() supplierId!: string;
  @IsString() @MinLength(1) @MaxLength(100) quoteNumber!: string;
  @IsOptional() @IsISO8601() quoteDate?: string;
  @IsOptional() @IsISO8601() dueDate?: string; // promised delivery date
  @IsOptional() @IsISO8601() validUntil?: string;
  @IsOptional() @IsString() @MaxLength(200) paymentTerms?: string;
  @IsOptional() taxIncluded?: boolean;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => QuotationItemDto)
  items!: QuotationItemDto[];
}

class CreateComparisonDto {
  @IsString() recommendedSupplierId!: string;
  @IsString() recommendedQuoteId!: string;
  @IsString() @MinLength(1) @MaxLength(2000) selectionReason!: string;
  @IsOptional() @IsString() @MaxLength(300) supportingDocument?: string;
  @IsOptional() @IsUUID() supportingAttachmentId?: string;
}

@ApiTags('procurement')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('procurement')
export class ProcurementController {
  constructor(
    private procurement: ProcurementService,
    private permissions: PermissionsService,
    private settings: ProcurementSettingsService,
  ) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  /** Same pattern as /requests list: office-wide visibility needs procurement.read. */
  private async canReadAll(req): Promise<boolean> {
    const granted = await this.permissions.forUser(req.user.id);
    return granted.includes(PERMISSIONS.PROCUREMENT_READ);
  }

  /**
   * procurement.manage without procurement.read still runs the office-wide
   * buy flow (RFQ / PO from an APPROVED request), so the PR list and detail open
   * every APPROVED row — drafts and pending approvals stay own-only.
   */
  private async canSeeApproved(req): Promise<boolean> {
    const granted = await this.permissions.forUser(req.user.id);
    return granted.includes(PERMISSIONS.PROCUREMENT_MANAGE);
  }

  // ---------- master lookups (PR form pickers) ----------
  @Get('accounts')
  accounts(@Query('all') all?: string) {
    // `listAccounts(activeOnly)` — invert the `all` flag: pickers (no param) get
    // ACTIVE-only rows; the Settings management table passes ?all=1 for everything.
    // (was `all === '1'` — inverted since Phase 1: inactive accounts leaked into
    //  the PO/invoice pickers and the management table hid them; caught by prod E2E)
    return this.procurement.listAccounts(all !== '1');
  }

  @Get('account-categories')
  accountCategories() {
    return this.procurement.listAccountCategories();
  }

  /** §39 asset-registration pickers — categories + stock locations. */
  @Get('asset-categories')
  assetCategories() {
    return this.procurement.listAssetCategories();
  }

  @Get('asset-locations')
  assetLocations() {
    return this.procurement.listAssetLocations();
  }

  // ---------- PR form settings (design §5) ----------
  /** Any signed-in user may read them — the PR form shapes itself from this. */
  @Get('settings')
  getSettings(): Promise<ProcurementUiSettings> {
    return this.settings.get();
  }

  /** Administration (procurement.manage) or a settings admin may change them. */
  @Put('settings')
  @AnyPermission([PERMISSIONS.USERS_MANAGE], [PERMISSIONS.PROCUREMENT_MANAGE])
  setSettings(@Req() req, @Body() body: ProcurementSettingsDto): Promise<ProcurementUiSettings> {
    return this.settings.update(body, this.actor(req));
  }

  // ---------- chart of accounts CRUD (Settings → Accounts) ----------
  @Post('accounts')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  createAccount(@Req() req, @Body() body: CreateAccountDto) {
    return this.procurement.createAccount(body, this.actor(req));
  }

  @Patch('accounts/:id')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  updateAccount(@Req() req, @Param('id') id: string, @Body() body: UpdateAccountDto) {
    return this.procurement.updateAccount(id, body, this.actor(req));
  }

  @Delete('accounts/:id')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  deleteAccount(@Req() req, @Param('id') id: string) {
    return this.procurement.deleteAccount(id, this.actor(req));
  }

  @Get('assets')
  assets() {
    return this.procurement.listAssets();
  }

  // ---------- purchase requests ----------
  @Get('requests')
  async list(
    @Req() req,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
  ) {
    return this.procurement.list({
      page: Number(page) || 1,
      pageSize: Math.min(Number(pageSize) || 50, 200),
      status,
      canReadAll: await this.canReadAll(req),
      seeApprovedAll: await this.canSeeApproved(req),
      actor: this.actor(req),
    });
  }

  /** Sidebar badge: DRAFT PRs whose lines still have no estimate. */
  @Get('pricing/count')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  async pricingCount() {
    return { count: await this.procurement.pricingQueueCount() };
  }

  @Get('requests/:requestId')
  async byRequest(@Req() req, @Param('requestId') requestId: string) {
    return this.procurement.byRequest(requestId, {
      ...this.actor(req),
      canReadAll: await this.canReadAll(req),
      seeApprovedAll: await this.canSeeApproved(req),
    });
  }

  /** Who quoted on the RFQ raised for this PR — the PO form's supplier default. */
  @Get('requests/:requestId/quoted-suppliers')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  quotedSuppliers(@Param('requestId') requestId: string) {
    return this.procurement.quotedSuppliersForPr(requestId);
  }

  @Post('requests')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_CREATE)
  create(@Req() req, @Body() body: CreatePurchaseRequestDto) {
    return this.procurement.create(body as CreatePrInput, this.actor(req));
  }

  @Patch('requests/:requestId')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_CREATE)
  update(@Req() req, @Param('requestId') requestId: string, @Body() body: UpdatePurchaseRequestDto) {
    return this.procurement.update(requestId, body as CreatePrInput, this.actor(req));
  }

  /** Requester: "I don't know the prices — please estimate them for me." */
  @Post('requests/:requestId/request-pricing')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_CREATE)
  requestPricing(@Req() req, @Param('requestId') requestId: string) {
    return this.procurement.requestPricing(requestId, this.actor(req));
  }

  /**
   * P3-1 (ND-1): DRAFT PRs with IT Category lines awaiting the parallel IT
   * technical review. Visible to IT heads and Administration (on-behalf).
   */
  @Get('it-review/queue')
  async itReviewQueue(@Req() req) {
    return this.procurement.itReviewQueue(this.actor(req));
  }

  /** P3-1: IT head approves the technical review (comment mandatory). */
  @Post('requests/:requestId/it-review/approve')
  approveItReview(@Req() req, @Param('requestId') requestId: string, @Body() body: ItReviewDecisionDto) {
    return this.procurement.approveItReview(requestId, body.comment, this.actor(req));
  }

  /** P3-1: IT head returns the PR for revision (comment mandatory — never terminal). */
  @Post('requests/:requestId/it-review/return')
  returnItReview(@Req() req, @Param('requestId') requestId: string, @Body() body: ItReviewDecisionDto) {
    return this.procurement.returnItReview(requestId, body.comment, this.actor(req));
  }

  /** Procurement: fill the missing estimates and send the PR into approval. */
  @Patch('requests/:requestId/pricing')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  priceAndSubmit(@Req() req, @Param('requestId') requestId: string, @Body() body: PricePurchaseRequestDto) {
    return this.procurement.priceAndSubmit(requestId, body.items, this.actor(req), body.categoryReason);
  }

  /**
   * P2-4: confirm/correct the Category on a priced DRAFT purchase request.
   * No price change and no submit — the request stays DRAFT.
   */
  @Patch('requests/:requestId/category')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  confirmCategories(@Req() req, @Param('requestId') requestId: string, @Body() body: ConfirmCategoriesDto) {
    return this.procurement.confirmCategories(requestId, body.items, this.actor(req), body.reason);
  }

  // ---------- RFQ (design §11): Request for Quotation ----------
  @Get('rfqs')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  async rfqs(@Query('page') page = '1', @Query('pageSize') pageSize = '20') {
    return this.procurement.listRfqs({
      page: Number(page) || 1,
      pageSize: Math.min(Number(pageSize) || 20, 100),
    });
  }

  @Get('rfqs/:rfqId')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  async rfq(@Req() req, @Param('rfqId') rfqId: string) {
    return this.procurement.byRfq(rfqId, {
      ...this.actor(req),
      canReadAll: await this.canReadAll(req),
    });
  }

  @Post('rfqs')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  createRfq(@Req() req, @Body() body: CreateRfqDto) {
    return this.procurement.createRfq(body, this.actor(req));
  }

  @Patch('rfqs/:rfqId')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  updateRfq(@Req() req, @Param('rfqId') rfqId: string, @Body() body: UpdateRfqDto) {
    return this.procurement.updateRfq(rfqId, body, this.actor(req));
  }

  /** Link an RFQ that predates the PR link; '' unlinks it. */
  @Patch('rfqs/:rfqId/source-pr')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  linkSourcePr(@Req() req, @Param('rfqId') rfqId: string, @Body() body: LinkRfqSourceDto) {
    return this.procurement.linkRfqSourcePr(rfqId, body.purchaseRequestId, this.actor(req));
  }

  @Patch('rfqs/:rfqId/status')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  rfqStatus(@Req() req, @Param('rfqId') rfqId: string, @Body() body: { status: string }) {
    return this.procurement.updateRfqStatus(rfqId, body?.status, this.actor(req));
  }

  @Patch('rfqs/:rfqId/close')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  closeRfq(@Req() req, @Param('rfqId') rfqId: string) {
    return this.procurement.closeRfq(rfqId, this.actor(req));
  }

  /** Delete an RFQ that has no quotations yet (audited). Once a vendor quoted, close it. */
  @Delete('rfqs/:rfqId')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  deleteRfq(@Req() req, @Param('rfqId') rfqId: string) {
    return this.procurement.deleteRfq(rfqId, this.actor(req));
  }

  // ---------- RFQ vendors (design §11) ----------
  @Get('rfqs/:rfqId/vendors')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  rfqVendors(@Param('rfqId') rfqId: string) {
    return this.procurement.listRfqVendors(rfqId);
  }

  @Post('rfqs/:rfqId/vendors')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  addRfqVendor(@Req() req, @Param('rfqId') rfqId: string, @Body() body: AddRfqVendorDto) {
    return this.procurement.addRfqVendor(rfqId, body, this.actor(req));
  }

  // ---------- Vendor quotation (design §12) ----------
  @Get('rfqs/:rfqId/quotations')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  rfqQuotations(@Param('rfqId') rfqId: string) {
    return this.procurement.listQuotations(rfqId);
  }

  @Post('rfqs/:rfqId/quotations')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  addQuotation(@Req() req, @Param('rfqId') rfqId: string, @Body() body: AddQuotationDto) {
    return this.procurement.addQuotation(rfqId, body, this.actor(req));
  }

  /** Correct a quotation recorded by mistake (open RFQ, no §14 decision yet). */
  @Patch('rfqs/:rfqId/quotations/:quotationId')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  updateQuotation(
    @Req() req,
    @Param('rfqId') rfqId: string,
    @Param('quotationId') quotationId: string,
    @Body() body: AddQuotationDto,
  ) {
    return this.procurement.updateQuotation(rfqId, quotationId, body, this.actor(req));
  }

  /** Remove a quotation recorded by mistake (open RFQ, no §14 decision yet). */
  @Delete('rfqs/:rfqId/quotations/:quotationId')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  deleteQuotation(@Req() req, @Param('rfqId') rfqId: string, @Param('quotationId') quotationId: string) {
    return this.procurement.deleteQuotation(rfqId, quotationId, this.actor(req));
  }

  /** Live comparison view (design §13) — quotes sorted by net total. */
  @Get('rfqs/:rfqId/comparison')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  rfqComparisonSummary(@Param('rfqId') rfqId: string) {
    return this.procurement.compareQuotations(rfqId);
  }

  // ---------- Comparison decision (design §13-14) ----------
  @Get('rfqs/:rfqId/decision')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  rfqDecision(@Param('rfqId') rfqId: string) {
    return this.procurement.findComparison(rfqId);
  }

  @Post('rfqs/:rfqId/decision')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_MANAGE)
  createComparison(@Req() req, @Param('rfqId') rfqId: string, @Body() body: CreateComparisonDto) {
    return this.procurement.createComparison(rfqId, body, this.actor(req));
  }
}
