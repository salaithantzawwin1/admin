import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import * as fs from 'fs';
import { IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AnyPermission, RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { InventoryService } from './inventory.service';
import { SuppliersService } from '../suppliers/suppliers.service';
import { Actor } from '../org/org.service';

export class CreateItemDto {
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsOptional() @IsIn(['STATIONERY', 'BOOKS', 'PAPER', 'ELECTRONICS', 'CLEANING', 'KITCHEN', 'FURNITURE', 'IT_SUPPLIES', 'OTHER']) category?: string;
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsOptional() @IsInt() @Min(0) balance?: number;
  @IsOptional() @IsInt() @Min(0) minStock?: number;
  @IsOptional() @IsInt() @Min(0) reorderLevel?: number;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
}

export class UpdateItemDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsIn(['STATIONERY', 'BOOKS', 'PAPER', 'ELECTRONICS', 'CLEANING', 'KITCHEN', 'FURNITURE', 'IT_SUPPLIES', 'OTHER']) category?: string;
  @IsOptional() @IsString() @MaxLength(20) unit?: string;
  @IsOptional() @IsInt() @Min(0) minStock?: number;
  @IsOptional() @IsInt() @Min(0) reorderLevel?: number;
  @IsOptional() @IsString() @MaxLength(500) description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class IssueRequestDto {
  @IsArray() items!: { itemId: string; quantity: number }[];
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class FulfillDto {
  /** who physically collected the items at the counter (typed by Administration) */
  @IsOptional() @IsString() @MaxLength(120) receivedByName?: string;
  /** true = the admin chose to take stock promised to another approved request */
  @IsOptional() @IsBoolean() overrideReserved?: boolean;
}

export class EditLinesDto {
  @IsArray() items!: { itemId: string; quantity: number }[];
}

export class StartPurchasingDto {
  /** the day the items will be collectable ("today" / "tomorrow" in the UI) */
  @IsDateString() expectedReadyOn!: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class RestockDto {
  @IsString() itemId!: string;
  @IsInt() @Min(1) quantity!: number;
  @IsOptional() @IsString() @MaxLength(200) reference?: string;
  @IsOptional() @Min(0) unitPrice?: number; // price per unit (spending report)
  @IsOptional() @IsString() @MaxLength(120) supplier?: string; // legacy free-text fallback
  @IsOptional() @IsString() supplierId?: string; // Supplier master id (preferred)
  /** Budget account this purchase belongs to (§9/§17) — optional. */
  @IsOptional() @IsString() accountId?: string;
}

export class IssueToAssetDto {
  @IsString() assetId!: string;
  @IsInt() @Min(1) quantity!: number;
  @IsOptional() @IsString() @MaxLength(200) note?: string;
  /** When the part is used inside a service job, stamp its MRC number. */
  @IsOptional() @IsString() maintenanceRecordId?: string;
  /** Only after confirming a genuinely separate repeat of an identical issue. */
  @IsOptional() @IsBoolean() allowDuplicate?: boolean;
}

export class SupplierDto {
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

export class UpdateSupplierDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(300) address?: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

@ApiTags('inventory')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('inventory')
export class InventoryController {
  constructor(private inventory: InventoryService, private suppliers: SuppliersService) {}

  private actor(req): Actor {
    return { userId: req.user.id, username: req.user.username };
  }

  // ---------- items ----------
  // PO line picker: same reason as GET /suppliers — an order/bill creator may
  // pick a stock item without the warehouse read code, so procurement.manage is
  // accepted alongside inventory.read.
  @AnyPermission([PERMISSIONS.INVENTORY_READ], [PERMISSIONS.PROCUREMENT_MANAGE])
  @Get('items')
  items() {
    return this.inventory.itemsWithAlerts();
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('items')
  createItem(@Req() req, @Body() dto: CreateItemDto) {
    return this.inventory.createItem(dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Patch('items/:id')
  updateItem(@Req() req, @Param('id') id: string, @Body() dto: UpdateItemDto) {
    return this.inventory.updateItem(id, dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Delete('items/:id')
  deleteItem(@Req() req, @Param('id') id: string) {
    return this.inventory.deleteItem(id, this.actor(req));
  }

  // ---------- item images ----------
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('items/:id/image')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }))
  setImage(@Req() req, @Param('id') id: string, @UploadedFile() file: Express.Multer.File | undefined) {
    return this.inventory.setImage(id, file, this.actor(req));
  }

  /**
   * Item thumbnails render in plain <img> tags (no custom headers possible),
   * so the client swaps in a short-lived single-use ticket from
   * POST /auth/media-ticket (?ticket=) - the JWT never enters a URL.
   */
  @Get('items/:id/image')
  getImage(@Param('id') id: string, @Res() res?: Response) {
    return this.inventory.getImage(id).then(({ filePath, mime }) => {
      res!.setHeader('Content-Type', mime);
      res!.setHeader('Cache-Control', 'private, max-age=300');
      res!.setHeader('X-Content-Type-Options', 'nosniff');
      res!.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      fs.createReadStream(filePath).pipe(res!);
    });
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Delete('items/:id/image')
  removeImage(@Req() req, @Param('id') id: string) {
    return this.inventory.removeImage(id, this.actor(req));
  }

  // ---------- issue requests ----------
  @RequirePermissions(PERMISSIONS.REQUESTS_CREATE)
  @Post('requests')
  createIssueRequest(@Req() req, @Body() dto: IssueRequestDto) {
    return this.inventory.createIssueRequest(dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.REQUESTS_READ_OWN)
  @Get('requests/mine')
  myRequests(@Req() req) {
    return this.inventory.myRequests(this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Get('requests/pending')
  pendingRequests() {
    return this.inventory.pendingRequests();
  }

  /** Approved → buying: records the expected collection day the requester sees. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('requests/:requestId/purchasing')
  startPurchasing(@Req() req, @Param('requestId') requestId: string, @Body() dto: StartPurchasingDto) {
    return this.inventory.startPurchasing(requestId, dto, this.actor(req));
  }

  /** Buying → on the shelf: tells the requester the items are ready to collect. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('requests/:requestId/ready')
  markReady(@Req() req, @Param('requestId') requestId: string) {
    return this.inventory.markReady(requestId, this.actor(req));
  }

  /** Hand the items over — the only step that deducts stock. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('requests/:requestId/fulfill')
  fulfill(@Req() req, @Param('requestId') requestId: string, @Body() dto: FulfillDto) {
    return this.inventory.fulfill(requestId, this.actor(req), {
      receivedByName: dto?.receivedByName,
      overrideReserved: dto?.overrideReserved === true,
    });
  }

  /** Mixed sourcing — issue the lines already on the shelf, keep buying the rest. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('requests/:requestId/issue-available')
  issueAvailable(@Req() req, @Param('requestId') requestId: string) {
    return this.inventory.issueInStock(requestId, this.actor(req));
  }

  /** The requester confirms they collected the items. */
  @RequirePermissions(PERMISSIONS.REQUESTS_CREATE)
  @Post('requests/:requestId/confirm-receipt')
  confirmReceipt(@Req() req, @Param('requestId') requestId: string) {
    return this.inventory.confirmReceipt(requestId, this.actor(req));
  }

  /** The requester withdraws a request that is still awaiting approval. */
  @RequirePermissions(PERMISSIONS.REQUESTS_CREATE)
  @Post('requests/:requestId/withdraw')
  withdraw(@Req() req, @Param('requestId') requestId: string) {
    return this.inventory.withdraw(requestId, this.actor(req));
  }

  /** Fix the items/quantities of an own request that is still awaiting approval. */
  @RequirePermissions(PERMISSIONS.REQUESTS_CREATE)
  @Patch('requests/:requestId/lines')
  editLines(@Req() req, @Param('requestId') requestId: string, @Body() dto: EditLinesDto) {
    return this.inventory.editLines(requestId, dto.items, this.actor(req));
  }

  /** Supply consumption per department / item for a month (defaults to this month). */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Get('consumption')
  consumption(@Query('start') start?: string, @Query('end') end?: string) {
    return this.inventory.consumptionReport(start || undefined, end || undefined);
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Get('consumption.csv')
  async consumptionCsv(@Query('start') start?: string, @Query('end') end?: string, @Res() res?: Response) {
    const { filename, content } = await this.inventory.consumptionCsv(start || undefined, end || undefined);
    res!.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res!.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res!.send(content);
  }

  /** Manual trigger for the stale-pickup reminder pass (also runs daily at 08:30). */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('pickup-reminders')
  pickupReminders() {
    return this.inventory.remindStalePickups();
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('requests/:requestId/reject')
  reject(@Req() req, @Param('requestId') requestId: string, @Body() body: { reason?: string }) {
    return this.inventory.rejectFulfillment(requestId, body.reason, this.actor(req));
  }

  /** Administration cancels an approved (not yet issued) supply request. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('requests/:requestId/admin-cancel')
  adminCancel(@Req() req, @Param('requestId') requestId: string, @Body() body: { reason?: string }) {
    return this.inventory.adminCancelSupply(requestId, body.reason, this.actor(req));
  }

  // ---------- restock ----------
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('restock')
  restock(@Req() req, @Body() dto: RestockDto) {
    return this.inventory.restock(dto, this.actor(req));
  }

  /** §14/§24 — issue stock to a fixed asset (cartridge → printer, filter → Aircon). */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('items/:id/issue-to-asset')
  issueToAsset(@Req() req, @Param('id') id: string, @Body() dto: IssueToAssetDto) {
    return this.inventory.issueToAsset({ ...dto, itemId: id }, this.actor(req));
  }

  /** Spending per item for one month (defaults to the current month). */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Get('spending')
  spending(@Query('start') start?: string, @Query('end') end?: string) {
    return this.inventory.spendingReport(start || undefined, end || undefined);
  }

  /** Lifetime purchased qty + cost per item. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Get('purchase-totals')
  purchaseTotals() {
    return this.inventory.purchaseTotals();
  }

  /** Monthly spending as CSV download. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Get('spending.csv')
  async spendingCsv(@Query('start') start?: string, @Query('end') end?: string, @Res() res?: Response) {
    const { filename, content } = await this.inventory.spendingCsv(start || undefined, end || undefined);
    res!.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res!.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res!.send(content);
  }

  /** Full movement ledger (Received/Issued + Who/When/What) for a month window. */
  @RequirePermissions(PERMISSIONS.INVENTORY_READ)
  @Get('ledger.csv')
  async ledgerCsv(@Query('start') start?: string, @Query('end') end?: string, @Res() res?: Response) {
    const { filename, content } = await this.inventory.ledgerCsv(start || undefined, end || undefined);
    res!.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res!.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res!.send(content);
  }

  /** Manual trigger for the low-stock alert pass (also runs daily at 08:00). */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('low-stock/alert')
  alertNow(@Req() req) {
    return this.inventory.alertLowStock(this.actor(req));
  }

  /** Dashboard widget — most-issued items over the recent window. */
  @RequirePermissions(PERMISSIONS.INVENTORY_READ)
  @Get('movement-summary')
  movementSummary(@Query('days') days?: string) {
    return this.inventory.movementSummary(Number(days) || 30);
  }

  /** Auto-reorder queue — balance ≤ reorder level with suggested top-up qty. */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Get('reorder-suggestions')
  reorderSuggestions() {
    return this.inventory.reorderSuggestions();
  }

  /** Manual trigger for the reorder alert pass (also runs daily at 08:00). */
  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('reorder/alert')
  reorderAlertNow() {
    return this.inventory.alertReorder();
  }

  /** Supplies issued to one employee (issued-items history on the Employees page). */
  // employees.read keeps this aligned with the directory gate: legacy org.read
  // holders (FINANCE, PURCHASING…) must not read issue ledgers through it.
  @RequirePermissions(PERMISSIONS.EMPLOYEES_READ)
  @Get('employees/:id/issued-items')
  employeeIssuedItems(@Param('id') id: string) {
    return this.inventory.employeeIssuedItems(id);
  }

  // ---------- suppliers master (delegates to the standalone Suppliers module) ----------
  // Restock dropdown + item screens use this alias, so inventory.manage alone
  // suffices. Deliberately NOT gated by plain inventory.read (which every role
  // holds by default): otherwise an RBAC-matrix revocation of suppliers.read
  // for FINANCE/EMPLOYEE leaks the full vendor master through this alias.
  @AnyPermission([PERMISSIONS.INVENTORY_MANAGE], [PERMISSIONS.SUPPLIERS_READ], [PERMISSIONS.SUPPLIERS_MANAGE])
  @Get('suppliers')
  listSuppliersAlias(@Query('all') all?: string) {
    return this.suppliers.list(all === '1');
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Post('suppliers')
  createSupplier(@Req() req, @Body() dto: SupplierDto) {
    return this.suppliers.create(dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Patch('suppliers/:id')
  updateSupplier(@Req() req, @Param('id') id: string, @Body() dto: UpdateSupplierDto) {
    return this.suppliers.update(id, dto, this.actor(req));
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_MANAGE)
  @Delete('suppliers/:id')
  deleteSupplier(@Req() req, @Param('id') id: string) {
    return this.suppliers.remove(id, this.actor(req));
  }

  // ---------- history ----------
  @RequirePermissions(PERMISSIONS.INVENTORY_READ)
  @Get('items/:id/history')
  itemHistory(@Param('id') id: string) {
    return this.inventory.itemHistory(id);
  }

  @RequirePermissions(PERMISSIONS.INVENTORY_READ)
  @Get('low-stock')
  lowStock() {
    return this.inventory.lowStock();
  }
}
