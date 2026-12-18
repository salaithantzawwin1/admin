import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermissions } from '../auth/permissions.guard';
import { PERMISSIONS } from '../auth/permissions';
import { ReportsService } from './reports.service';

@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('reports/procurement')
export class ReportsController {
  constructor(private reports: ReportsService) {}

  /** Document flow tiles (PR/PO/invoice + 3-way match) — §33/§44. */
  @Get('dashboard')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  dashboard() {
    return this.reports.dashboardTiles();
  }

  /** Vendor purchase report — real AP spend per supplier — §34. */
  @Get('vendors')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  vendors(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.vendorPurchaseReport(from, to);
  }

  /** Purchase by account — what the money was spent on — §33/§34. */
  @Get('accounts')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  accounts(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.purchaseByAccount(from, to);
  }

  /** Purchase by asset — acquisition + related cost per asset — §34/W3. */
  @Get('assets')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  assets(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.purchaseByAsset(from, to);
  }

  /** Vendor performance — lateness/reject rate derived from live docs — §W5. */
  @Get('vendor-performance')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  vendorPerformance(@Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.vendorPerformance(from, to);
  }

  /** Budget vs actual, one month — §9. */
  @Get('budget')
  @RequirePermissions(PERMISSIONS.PROCUREMENT_READ)
  budget(@Query('year') year?: string, @Query('month') month?: string) {
    const now = new Date();
    return this.reports.budgetVsActual(Number(year) || now.getUTCFullYear(), Number(month) || now.getUTCMonth() + 1);
  }
}

/** Phase 5 — IT asset reports (register list, per-person, warranty, age,
 *  stock-take discrepancy, disposed register), each with a CSV export. */
@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('reports/assets')
export class AssetReportsController {
  constructor(private reports: ReportsService) {}

  private sendCsv(res: Response, name: string, body: string) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    // UTF-8 BOM so Excel opens Myanmar text and numbers correctly.
    res.send('\uFEFF' + body);
  }

  private listFilters(q: Record<string, string | undefined>) {
    return { categoryId: q.categoryId, status: q.status, locationId: q.locationId, custodian: q.custodian, q: q.q };
  }

  @Get('list')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  list(@Query() q: Record<string, string | undefined>) {
    return this.reports.assetList(this.listFilters(q));
  }

  @Get('list.csv')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  async listCsv(@Query() q: Record<string, string | undefined>, @Res() res: Response) {
    this.sendCsv(res, 'asset-list', await this.reports.assetListCsv(this.listFilters(q)));
  }

  @Get('per-person')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  perPerson() {
    return this.reports.assetsPerPerson();
  }

  @Get('per-person.csv')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  async perPersonCsv(@Res() res: Response) {
    this.sendCsv(res, 'assets-per-person', await this.reports.assetsPerPersonCsv());
  }

  @Get('warranty')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  warranty(@Query('months') months?: string) {
    return this.reports.warrantyExpiry(months === undefined ? 3 : Number(months));
  }

  @Get('warranty.csv')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  async warrantyCsv(@Query('months') months: string | undefined, @Res() res: Response) {
    this.sendCsv(res, 'warranty-expiry', await this.reports.warrantyExpiryCsv(months === undefined ? 3 : Number(months)));
  }

  @Get('age')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  age() {
    return this.reports.assetAgeDepreciation();
  }

  @Get('age.csv')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  async ageCsv(@Res() res: Response) {
    this.sendCsv(res, 'asset-age-depreciation', await this.reports.assetAgeDepreciationCsv());
  }

  @Get('stock-take')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  stockTake(@Query('days') days?: string) {
    return this.reports.stockTakeDiscrepancy(days === undefined ? 180 : Number(days));
  }

  @Get('stock-take.csv')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  async stockTakeCsv(@Query('days') days: string | undefined, @Res() res: Response) {
    this.sendCsv(res, 'stock-take-discrepancy', await this.reports.stockTakeDiscrepancyCsv(days === undefined ? 180 : Number(days)));
  }

  @Get('disposed')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  disposed() {
    return this.reports.disposedRegister();
  }

  @Get('disposed.csv')
  @RequirePermissions(PERMISSIONS.ASSETS_READ)
  async disposedCsv(@Res() res: Response) {
    this.sendCsv(res, 'disposed-register', await this.reports.disposedRegisterCsv());
  }
}
