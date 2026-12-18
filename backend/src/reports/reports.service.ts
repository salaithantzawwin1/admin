import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { BudgetService } from '../budget/budget.service';
import { csvRow } from '../util/csv';

export interface AssetListFilters {
  categoryId?: string;
  status?: string;
  locationId?: string;
  custodian?: string;
  q?: string;
}

const ACTIVE_INVOICE = ['APPROVED', 'POSTED'];

/** Per §23 principle: every number below is aggregated from real transaction rows. */
@Injectable()
export class ReportsService {
  constructor(
    private prisma: PrismaService,
    private budget: BudgetService,
  ) {}

  /** §33/§44: procurement dashboard tiles — document flow at a glance. */
  async dashboardTiles() {
    const [prByStatus, poByStatus, invoiceByStatus, invoiceByMatch] = await this.prisma.$transaction([
      this.prisma.requestDocument.groupBy({
        by: ['status'],
        where: { docType: 'PURCHASE_REQUEST' },
        _count: { _all: true },
        orderBy: { status: 'asc' },
      }),
      this.prisma.purchaseOrder.groupBy({ by: ['status'], _count: { _all: true }, orderBy: { status: 'asc' } }),
      this.prisma.invoice.groupBy({ by: ['status'], _count: { _all: true }, orderBy: { status: 'asc' } }),
      this.prisma.invoice.groupBy({
        by: ['matchStatus'],
        where: { matchStatus: { in: ['MATCHED', 'PARTIAL_MATCH', 'MISMATCH', 'NO_MATCH'] } },
        _count: { _all: true },
        orderBy: { matchStatus: 'asc' },
      }),
    ]);
    const toMap = (rows: { status?: string | null; matchStatus?: string | null; _count: { _all: number } }[], key: 'status' | 'matchStatus') =>
      Object.fromEntries(rows.map((r) => [r[key] ?? 'NULL', r._count._all]));
    return {
      purchaseRequests: toMap(prByStatus as never, 'status'),
      purchaseOrders: toMap(poByStatus as never, 'status'),
      invoices: toMap(invoiceByStatus as never, 'status'),
      invoiceMatches: toMap(invoiceByMatch as never, 'matchStatus'),
      // GLG ERP §W2 — purchasing summary: real money + queue numbers (§33)
      summary: await this.purchasingSummary(),
    };
  }

  /** §W2 purchasing summary — this-month spend, open queues, payables outstandings. */
  private async purchasingSummary() {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [monthAgg, openPos, pendingInvoiceCount, payAgg, overdueCount, prPendingCount] = await this.prisma.$transaction([
      // this-month purchase: real AP spend (APPROVED/POSTED invoices dated this month)
      this.prisma.invoice.aggregate({
        where: { status: { in: ACTIVE_INVOICE }, invoiceDate: { gte: monthStart } },
        _sum: { total: true },
      }),
      // outstanding PO value: every PO still in flight (not CLOSED/CANCELLED)
      this.prisma.purchaseOrder.findMany({
        where: { status: { notIn: ['CLOSED', 'CANCELLED'] } },
        include: { items: { select: { quantity: true, unitPrice: true } } },
      }),
      // pending invoices: vendor bills not yet approved/posted
      this.prisma.invoice.count({ where: { status: { in: ['DRAFT', 'SUBMITTED'] } } }),
      // payables: Σ balance of approved/posted invoices (rollup maintained by W1)
      this.prisma.invoice.aggregate({
        where: { status: { in: ACTIVE_INVOICE } },
        _sum: { total: true, paidAmount: true },
      }),
      this.prisma.invoice.count({
        where: { status: { in: ACTIVE_INVOICE }, dueDate: { lt: now } },
      }),
      this.prisma.requestDocument.count({ where: { docType: 'PURCHASE_REQUEST', status: 'PENDING_APPROVAL' } }),
    ]);
    const outstandingPoValue = openPos.reduce(
      (s, po) => s + po.items.reduce((si, i) => si + Number(i.unitPrice) * i.quantity, 0),
      0,
    );
    // POs still expecting goods → the receiving (GRN) queue
    const pendingGrnCount = openPos.filter((po) =>
      ['APPROVED', 'SENT_TO_VENDOR', 'PARTIALLY_RECEIVED'].includes(po.status),
    ).length;
    const invoiced = Number(payAgg._sum.total ?? 0);
    const paid = Number(payAgg._sum.paidAmount ?? 0);
    return {
      thisMonthPurchase: round2(Number(monthAgg._sum.total ?? 0)),
      prPendingCount,
      outstandingPoValue: round2(outstandingPoValue),
      pendingGrnCount,
      pendingInvoiceCount,
      pendingPayment: round2(invoiced - paid),
      overdueInvoiceCount: overdueCount,
    };
  }

  /** §34: vendor purchase report — real AP spend per supplier over a period. */
  async vendorPurchaseReport(from?: string, to?: string) {
    const invoices = await this.prisma.invoice.findMany({
      where: { status: { in: ACTIVE_INVOICE }, ...(this.period(from, to)) },
      include: {
        supplier: { select: { id: true, name: true } },
        items: { select: { quantity: true, unitPrice: true } },
      },
    });
    const bySupplier = new Map<string, { supplierId: string; supplier: string; invoiceCount: number; subtotal: number; invoices: number }>();
    for (const inv of invoices) {
      const key = inv.supplier.id;
      const row = bySupplier.get(key) ?? { supplierId: key, supplier: inv.supplier.name, invoiceCount: 0, subtotal: 0, invoices: 0 };
      const lines = inv.items.reduce((s, i) => s + Number(i.unitPrice) * i.quantity, 0);
      row.invoiceCount += 1;
      row.invoices = row.invoiceCount;
      row.subtotal = round2(row.subtotal + lines + Number(inv.tax));
      bySupplier.set(key, row);
    }
    return [...bySupplier.values()].sort((a, b) => b.subtotal - a.subtotal);
  }

  /** §33/§34: purchase by account / asset — what the money was spent on. */
  async purchaseByAccount(from?: string, to?: string) {
    const items = await this.prisma.invoiceItem.findMany({
      where: { invoice: { status: { in: ACTIVE_INVOICE }, ...(this.period(from, to)) } },
      include: { account: { select: { id: true, code: true, name: true } } },
    });
    const byAccount = new Map<string, { accountId: string; accountCode: string | null; account: string; lineCount: number; total: number }>();
    for (const it of items) {
      if (!it.account) continue;
      const key = it.account.id;
      const row = byAccount.get(key) ?? { accountId: key, accountCode: it.account.code, account: it.account.name, lineCount: 0, total: 0 };
      row.lineCount += 1;
      row.total = round2(row.total + Number(it.unitPrice) * it.quantity);
      byAccount.set(key, row);
    }
    return [...byAccount.values()].sort((a, b) => b.total - a.total);
  }

  /** §34/W3: purchase by asset — acquisition cost (PO lines, migration-54
   *  provenance link) + later related spend, read from the asset cost ledger.
   *  The ledger is the single source for spend on an asset (invoice posting and
   *  the asset page both write to it), so this report cannot disagree with the
   *  asset's own page. */
  async purchaseByAsset(from?: string, to?: string) {
    const costs = await this.prisma.assetCost.findMany({
      where: { date: this.datePeriod(from, to) },
      include: { asset: { select: { id: true, assetCode: true, name: true } } },
    });
    type Row = {
      assetId: string; assetCode: string | null; asset: string | null;
      poLineCount: number; purchaseCost: number;
      costRowCount: number; recordedCost: number; total: number;
    };
    const byAsset = new Map<string, Row>();
    const rowFor = (assetId: string, assetCode: string | null, name: string | null): Row => {
      let row = byAsset.get(assetId);
      if (!row) {
        row = { assetId, assetCode, asset: name, poLineCount: 0, purchaseCost: 0, costRowCount: 0, recordedCost: 0, total: 0 };
        byAsset.set(assetId, row);
      }
      return row;
    };
    for (const c of costs) {
      const row = rowFor(c.asset.id, c.asset.assetCode, c.asset.name);
      row.costRowCount += 1;
      row.recordedCost = round2(row.recordedCost + Number(c.amount));
      row.total = round2(row.purchaseCost + row.recordedCost);
    }
    // acquisition side: the asset register itself (§39). Every asset carries its
    // own purchase cost and purchase date — registered by hand, from a PO line or
    // automatically from a GRN line (where one PO line produces several units).
    // Reading PO lines instead multiplied the line amount by its quantity onto
    // the single asset the PO item pointed at, while its sibling units from the
    // same receipt showed no acquisition cost at all.
    const assets = await this.prisma.asset.findMany({
      where: { purchaseCost: { gt: 0 }, purchaseDate: this.datePeriod(from, to) },
      include: { poItems: { select: { id: true } } },
    });
    for (const a of assets) {
      const row = rowFor(a.id, a.assetCode, a.name);
      row.poLineCount = a.poItems.length;
      row.purchaseCost = round2(row.purchaseCost + Number(a.purchaseCost));
      row.total = round2(row.purchaseCost + row.recordedCost);
    }
    return [...byAsset.values()].sort((a, b) => b.total - a.total);
  }

  /** §W5 vendor performance — derived from live documents (no manual rating):
   *  PO count/value, average delivery lateness (expected delivery vs GRN),
   *  reject rate from GRN lines. */
  async vendorPerformance(from?: string, to?: string) {
    const pos = await this.prisma.purchaseOrder.findMany({
      where: { orderDate: this.poPeriod(from, to) },
      include: {
        supplier: { select: { id: true, name: true } },
        items: { select: { quantity: true, unitPrice: true } },
        goodsReceipts: { select: { receivedAt: true, items: { select: { orderedQty: true, rejectedQty: true } } } },
      },
    });
    type Perf = {
      supplierId: string; supplier: string;
      poCount: number; poValue: number;
      grnCount: number; lateDaysTotal: number; lateCount: number;
      orderedQty: number; rejectedQty: number;
      avgDaysLate: number | null; rejectRatePercent: number;
    };
    const bySup = new Map<string, Perf>();
    for (const po of pos) {
      let row = bySup.get(po.supplier.id);
      if (!row) {
        row = { supplierId: po.supplier.id, supplier: po.supplier.name, poCount: 0, poValue: 0, grnCount: 0, lateDaysTotal: 0, lateCount: 0, orderedQty: 0, rejectedQty: 0, avgDaysLate: null, rejectRatePercent: 0 };
        bySup.set(po.supplier.id, row);
      }
      row.poCount += 1;
      row.poValue = round2(row.poValue + po.items.reduce((s, i) => s + Number(i.unitPrice) * i.quantity, 0));
      for (const grn of po.goodsReceipts) {
        row.grnCount += 1;
        // lateness only measurable when the PO promised a delivery date
        if (po.expectedDelivery) {
          const lateMs = grn.receivedAt.getTime() - po.expectedDelivery.getTime();
          row.lateDaysTotal += Math.max(0, Math.round(lateMs / 86400000));
          row.lateCount += 1;
        }
        for (const gi of grn.items) {
          row.orderedQty += gi.orderedQty;
          row.rejectedQty += gi.rejectedQty;
        }
      }
    }
    return [...bySup.values()]
      .map((r) => ({
        supplierId: r.supplierId, supplier: r.supplier,
        poCount: r.poCount, poValue: r.poValue, grnCount: r.grnCount,
        avgDaysLate: r.lateCount > 0 ? round2(r.lateDaysTotal / r.lateCount) : null,
        rejectRatePercent: r.orderedQty > 0 ? round2((r.rejectedQty / r.orderedQty) * 100) : 0,
      }))
      .sort((a, b) => b.poValue - a.poValue);
  }

  // -------------------------------------------------------------------------
  // Phase 5 — IT asset reports. All six read live asset rows (plus the DISPOSE
  // movement for disposal dates) so they can never disagree with the register.
  // -------------------------------------------------------------------------

  private readonly assetRefs = {
    category: { select: { id: true, name: true } },
    location: { select: { id: true, name: true } },
  };

  private optionalId(value: string | undefined, label: string): string | undefined {
    const v = value?.trim();
    if (!v) return undefined;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
      throw new BadRequestException(`Invalid ${label}`);
    }
    return v;
  }

  /** P10a: asset list by category / status / location / custodian, with totals. */
  async assetList(filters: AssetListFilters = {}) {
    const categoryId = this.optionalId(filters.categoryId, 'categoryId');
    const locationId = this.optionalId(filters.locationId, 'locationId');
    const where: Record<string, unknown> = {};
    if (categoryId) where.categoryId = categoryId;
    if (locationId) where.locationId = locationId;
    if (filters.status?.trim()) where.status = filters.status.trim();
    if (filters.custodian?.trim()) where.custodian = { equals: filters.custodian.trim(), mode: 'insensitive' };
    const q = filters.q?.trim();
    if (q) {
      where.OR = [
        { assetCode: { contains: q, mode: 'insensitive' } },
        { name: { contains: q, mode: 'insensitive' } },
        { serialNumber: { contains: q, mode: 'insensitive' } },
        { custodian: { contains: q, mode: 'insensitive' } },
      ];
    }
    const assets = await this.prisma.asset.findMany({
      where,
      include: this.assetRefs,
      orderBy: { assetCode: 'asc' },
    });
    const rows = assets.map((a) => ({
      id: a.id,
      assetCode: a.assetCode,
      name: a.name,
      category: a.category?.name ?? null,
      location: a.location?.name ?? null,
      custodian: a.custodian,
      status: a.status,
      serialNumber: a.serialNumber,
      purchaseDate: a.purchaseDate,
      purchaseCost: a.purchaseCost == null ? null : Number(a.purchaseCost),
      warrantyUntil: a.warrantyUntil,
      usefulLifeYears: a.usefulLifeYears,
      lastVerifiedAt: a.lastVerifiedAt,
    }));
    const byStatusMap = new Map<string, { key: string; count: number; totalPurchaseCost: number }>();
    const byCategoryMap = new Map<string, { key: string; count: number; totalPurchaseCost: number }>();
    const byLocationMap = new Map<string, { key: string; count: number; totalPurchaseCost: number }>();
    let totalPurchaseCost = 0;
    for (const r of rows) {
      const cost = r.purchaseCost ?? 0;
      totalPurchaseCost += cost;
      const bump = (m: Map<string, { key: string; count: number; totalPurchaseCost: number }>, key: string) => {
        const cur = m.get(key) ?? { key, count: 0, totalPurchaseCost: 0 };
        cur.count += 1;
        cur.totalPurchaseCost = round2(cur.totalPurchaseCost + cost);
        m.set(key, cur);
      };
      bump(byStatusMap, r.status);
      bump(byCategoryMap, r.category ?? 'Uncategorised');
      bump(byLocationMap, r.location ?? 'Unassigned');
    }
    return {
      rows,
      summary: {
        count: rows.length,
        totalPurchaseCost: round2(totalPurchaseCost),
        byStatus: [...byStatusMap.values()].sort((a, b) => b.count - a.count),
        byCategory: [...byCategoryMap.values()].sort((a, b) => b.count - a.count),
        byLocation: [...byLocationMap.values()].sort((a, b) => b.count - a.count),
      },
    };
  }

  async assetListCsv(filters: AssetListFilters = {}) {
    const { rows } = await this.assetList(filters);
    const lines = [
      csvRow(['Code', 'Name', 'Category', 'Status', 'Serial', 'Custodian', 'Location', 'Purchase date', 'Purchase cost', 'Warranty until', 'Useful life (years)', 'Last verified']),
    ];
    for (const r of rows) {
      lines.push(csvRow([
        r.assetCode, r.name, r.category ?? '', r.status, r.serialNumber ?? '', r.custodian ?? '',
        r.location ?? '', isoDay(r.purchaseDate), r.purchaseCost ?? '', isoDay(r.warrantyUntil),
        r.usefulLifeYears ?? '', isoDay(r.lastVerifiedAt),
      ]));
    }
    return lines.join('\r\n') + '\r\n';
  }

  /** P10b: assets per person (custodian) — who holds what. DISPOSED assets are left out. */
  async assetsPerPerson() {
    const assets = await this.prisma.asset.findMany({
      where: { status: { not: 'DISPOSED' } },
      include: this.assetRefs,
      orderBy: [{ custodian: 'asc' }, { assetCode: 'asc' }],
    });
    const groups = new Map<string, {
      custodian: string;
      count: number;
      totalPurchaseCost: number;
      assets: { id: string; assetCode: string; name: string; category: string | null; location: string | null; status: string; purchaseCost: number | null }[];
    }>();
    for (const a of assets) {
      const raw = a.custodian?.trim();
      // Merge legacy spelling differences ("u aung" / "U Aung") into one person.
      const key = raw ? raw.toLowerCase() : '(unassigned)';
      let g = groups.get(key);
      if (!g) {
        g = { custodian: raw || '(Unassigned)', count: 0, totalPurchaseCost: 0, assets: [] };
        groups.set(key, g);
      }
      const cost = a.purchaseCost == null ? null : Number(a.purchaseCost);
      g.count += 1;
      g.totalPurchaseCost = round2(g.totalPurchaseCost + (cost ?? 0));
      g.assets.push({
        id: a.id,
        assetCode: a.assetCode,
        name: a.name,
        category: a.category?.name ?? null,
        location: a.location?.name ?? null,
        status: a.status,
        purchaseCost: cost,
      });
    }
    const rows = [...groups.values()].sort((a, b) => {
      if (a.custodian === '(Unassigned)') return 1;
      if (b.custodian === '(Unassigned)') return -1;
      return a.custodian.localeCompare(b.custodian);
    });
    return {
      rows,
      summary: {
        people: rows.filter((r) => r.custodian !== '(Unassigned)').length,
        assetCount: assets.length,
        totalPurchaseCost: round2(rows.reduce((s, r) => s + r.totalPurchaseCost, 0)),
      },
    };
  }

  async assetsPerPersonCsv() {
    const { rows } = await this.assetsPerPerson();
    const lines = [csvRow(['Custodian', 'Total assets', 'Total purchase cost', 'Code', 'Asset', 'Category', 'Location', 'Status', 'Purchase cost'])];
    for (const g of rows) {
      for (const a of g.assets) {
        lines.push(csvRow([
          g.custodian, g.count, g.totalPurchaseCost, a.assetCode, a.name,
          a.category ?? '', a.location ?? '', a.status, a.purchaseCost ?? '',
        ]));
      }
    }
    return lines.join('\r\n') + '\r\n';
  }

  /** P10c: warranty expiry — expiring within the next N months (plus already expired). */
  async warrantyExpiry(months = 3) {
    const m = Number.isFinite(Number(months)) && Number(months) > 0 ? Math.min(60, Math.floor(Number(months))) : 3;
    const now = new Date();
    const until = new Date(now);
    until.setUTCMonth(until.getUTCMonth() + m);
    const assets = await this.prisma.asset.findMany({
      where: { warrantyUntil: { not: null, lte: until }, status: { not: 'DISPOSED' } },
      include: this.assetRefs,
      orderBy: { warrantyUntil: 'asc' },
    });
    const rows = assets.map((a) => {
      const end = a.warrantyUntil as Date;
      const daysLeft = Math.ceil((end.getTime() - now.getTime()) / 86400000);
      return {
        id: a.id,
        assetCode: a.assetCode,
        name: a.name,
        category: a.category?.name ?? null,
        location: a.location?.name ?? null,
        custodian: a.custodian,
        status: a.status,
        warrantyUntil: end,
        daysLeft,
        state: daysLeft < 0 ? 'EXPIRED' : daysLeft <= 30 ? 'DUE_SOON' : 'UPCOMING',
      };
    });
    return {
      rows,
      summary: {
        windowMonths: m,
        count: rows.length,
        expired: rows.filter((r) => r.state === 'EXPIRED').length,
        dueSoon: rows.filter((r) => r.state === 'DUE_SOON').length,
        upcoming: rows.filter((r) => r.state === 'UPCOMING').length,
      },
    };
  }

  async warrantyExpiryCsv(months = 3) {
    const { rows } = await this.warrantyExpiry(months);
    const lines = [csvRow(['Code', 'Name', 'Category', 'Custodian', 'Location', 'Status', 'Warranty until', 'Days left', 'State'])];
    for (const r of rows) {
      lines.push(csvRow([
        r.assetCode, r.name, r.category ?? '', r.custodian ?? '', r.location ?? '', r.status,
        isoDay(r.warrantyUntil), r.daysLeft, r.state,
      ]));
    }
    return lines.join('\r\n') + '\r\n';
  }

  /** P10d: age / useful life / depreciation (straight-line) per live asset. */
  async assetAgeDepreciation() {
    const assets = await this.prisma.asset.findMany({
      where: { status: { not: 'DISPOSED' } },
      include: this.assetRefs,
      orderBy: { assetCode: 'asc' },
    });
    const now = new Date();
    const rows = assets.map((a) => {
      const cost = a.purchaseCost == null ? null : Number(a.purchaseCost);
      const residualValue = a.residualValue == null ? 0 : Number(a.residualValue);
      const life = a.usefulLifeYears && a.usefulLifeYears > 0 ? a.usefulLifeYears : null;
      let ageYears: number | null = null;
      let dueDate: Date | null = null;
      let daysToDue: number | null = null;
      let annualDepreciation: number | null = null;
      let accumulatedDepreciation: number | null = null;
      let bookValue: number | null = null;
      const rawAge = a.purchaseDate ? (now.getTime() - a.purchaseDate.getTime()) / (365.25 * 86400000) : null;
      if (rawAge !== null) ageYears = round2(Math.max(0, rawAge));
      if (a.purchaseDate && life) {
        dueDate = new Date(a.purchaseDate);
        dueDate.setUTCFullYear(dueDate.getUTCFullYear() + life);
        daysToDue = Math.ceil((dueDate.getTime() - now.getTime()) / 86400000);
      }
      if (cost !== null && life) {
        const base = Math.max(0, cost - residualValue);
        annualDepreciation = round2(base / life);
        const elapsed = rawAge === null ? 0 : Math.max(0, Math.min(life, rawAge));
        accumulatedDepreciation = round2(Math.min(base, base * (elapsed / life)));
        bookValue = round2(Math.max(residualValue, cost - accumulatedDepreciation));
      }
      return {
        id: a.id,
        assetCode: a.assetCode,
        name: a.name,
        category: a.category?.name ?? null,
        location: a.location?.name ?? null,
        custodian: a.custodian,
        status: a.status,
        purchaseDate: a.purchaseDate,
        purchaseCost: cost,
        residualValue,
        ageYears,
        usefulLifeYears: life,
        depreciationMethod: a.depreciationMethod ?? (life ? 'STRAIGHT_LINE' : null),
        dueDate,
        daysToDue,
        annualDepreciation,
        accumulatedDepreciation,
        bookValue,
        state: daysToDue === null ? 'NO_LIFE' : daysToDue <= 0 ? 'DUE' : daysToDue <= 365 ? 'DUE_SOON' : 'IN_USE',
      };
    });
    return {
      rows,
      summary: {
        count: rows.length,
        totalPurchaseCost: round2(rows.reduce((s, r) => s + (r.purchaseCost ?? 0), 0)),
        totalBookValue: round2(rows.reduce((s, r) => s + (r.bookValue ?? 0), 0)),
        dueSoon: rows.filter((r) => r.state === 'DUE_SOON' || r.state === 'DUE').length,
        fullyDepreciated: rows.filter((r) => r.bookValue !== null && r.bookValue === r.residualValue).length,
        noLife: rows.filter((r) => r.state === 'NO_LIFE').length,
      },
    };
  }

  async assetAgeDepreciationCsv() {
    const { rows } = await this.assetAgeDepreciation();
    const lines = [csvRow(['Code', 'Name', 'Category', 'Status', 'Purchase date', 'Purchase cost', 'Residual value', 'Age (years)', 'Useful life (years)', 'Method', 'Disposal due', 'Days to due', 'Annual depreciation', 'Accumulated depreciation', 'Book value', 'State'])];
    for (const r of rows) {
      lines.push(csvRow([
        r.assetCode, r.name, r.category ?? '', r.status, isoDay(r.purchaseDate), r.purchaseCost ?? '', r.residualValue ?? '',
        r.ageYears ?? '', r.usefulLifeYears ?? '', r.depreciationMethod ?? '', isoDay(r.dueDate), r.daysToDue ?? '',
        r.annualDepreciation ?? '', r.accumulatedDepreciation ?? '', r.bookValue ?? '', r.state,
      ]));
    }
    return lines.join('\r\n') + '\r\n';
  }

  /** P10e: stock-take discrepancy — LOST assets and assets not verified in the period. */
  async stockTakeDiscrepancy(days = 180) {
    const d = Number.isFinite(Number(days)) && Number(days) > 0 ? Math.min(3650, Math.floor(Number(days))) : 180;
    const since = new Date(Date.now() - d * 86400000);
    const assets = await this.prisma.asset.findMany({
      where: { status: { not: 'DISPOSED' } },
      include: this.assetRefs,
      orderBy: { assetCode: 'asc' },
    });
    const all = assets.map((a) => {
      const isLost = a.status === 'LOST';
      const recent = !!a.lastVerifiedAt && a.lastVerifiedAt >= since;
      // A LOST asset is never "verified", even if it was scanned recently.
      const verified = !isLost && recent;
      const reason = isLost ? 'LOST' : !a.lastVerifiedAt ? 'NEVER_VERIFIED' : !recent ? 'NOT_VERIFIED_RECENTLY' : null;
      return {
        id: a.id,
        assetCode: a.assetCode,
        name: a.name,
        category: a.category?.name ?? null,
        location: a.location?.name ?? null,
        custodian: a.custodian,
        status: a.status,
        purchaseCost: a.purchaseCost == null ? null : Number(a.purchaseCost),
        lastVerifiedAt: a.lastVerifiedAt,
        verified,
        discrepancy: reason !== null,
        reason,
      };
    });
    const rows = all
      .filter((r) => r.discrepancy)
      .sort((a, b) => (a.reason === 'LOST' ? 0 : 1) - (b.reason === 'LOST' ? 0 : 1) || a.assetCode.localeCompare(b.assetCode));
    const lost = all.filter((r) => r.status === 'LOST').length;
    const verified = all.filter((r) => r.verified).length;
    const notVerified = all.length - lost - verified;
    return {
      rows,
      summary: {
        periodDays: d,
        since,
        total: all.length,
        verified,
        notVerified,
        lost,
        // Every asset is either verified, not verified, or lost.
        discrepancy: rows.length,
      },
    };
  }

  async stockTakeDiscrepancyCsv(days = 180) {
    const { rows } = await this.stockTakeDiscrepancy(days);
    const lines = [csvRow(['Code', 'Name', 'Category', 'Custodian', 'Location', 'Status', 'Reason', 'Last verified', 'Purchase cost'])];
    for (const r of rows) {
      lines.push(csvRow([
        r.assetCode, r.name, r.category ?? '', r.custodian ?? '', r.location ?? '', r.status,
        r.reason ?? '', isoDay(r.lastVerifiedAt), r.purchaseCost ?? '',
      ]));
    }
    return lines.join('\r\n') + '\r\n';
  }

  /** P10f: disposed register — date, reason, wipe date and original cost. */
  async disposedRegister() {
    const assets = await this.prisma.asset.findMany({
      where: { status: 'DISPOSED' },
      include: {
        ...this.assetRefs,
        movements: {
          where: { type: 'DISPOSE' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true, note: true },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });
    const rows = assets.map((a) => ({
      id: a.id,
      assetCode: a.assetCode,
      name: a.name,
      category: a.category?.name ?? null,
      location: a.location?.name ?? null,
      custodian: a.custodian,
      serialNumber: a.serialNumber,
      purchaseDate: a.purchaseDate,
      purchaseCost: a.purchaseCost == null ? null : Number(a.purchaseCost),
      disposedAt: a.disposalDate ?? a.movements[0]?.createdAt ?? a.updatedAt,
      disposalNote: a.disposalNote ?? a.movements[0]?.note ?? null,
      disposalApprovedBy: a.disposalApprovedBy ?? null,
      disposalMethod: a.disposalMethod ?? null,
      disposalProceeds: a.disposalProceeds == null ? null : Number(a.disposalProceeds),
      wipedAt: a.wipedAt,
    }));
    return {
      rows,
      summary: {
        count: rows.length,
        totalPurchaseCost: round2(rows.reduce((s, r) => s + (r.purchaseCost ?? 0), 0)),
        wiped: rows.filter((r) => r.wipedAt).length,
      },
    };
  }

  async disposedRegisterCsv() {
    const { rows } = await this.disposedRegister();
    const lines = [csvRow(['Code', 'Name', 'Category', 'Serial', 'Custodian', 'Location', 'Purchase date', 'Purchase cost', 'Disposed on', 'Disposal method', 'Disposal proceeds', 'Disposal note', 'Approved by', 'Wiped on'])];
    for (const r of rows) {
      lines.push(csvRow([
        r.assetCode, r.name, r.category ?? '', r.serialNumber ?? '', r.custodian ?? '', r.location ?? '',
        isoDay(r.purchaseDate), r.purchaseCost ?? '', isoDay(r.disposedAt), r.disposalMethod ?? '', r.disposalProceeds ?? '', r.disposalNote ?? '', r.disposalApprovedBy ?? '', isoDay(r.wipedAt),
      ]));
    }
    return lines.join('\r\n') + '\r\n';
  }

  /** §9: budget vs actual for one month across all budgeted accounts. */
  async budgetVsActual(year: number, month: number) {
    const rows = await this.budget.list({ year, month });
    return rows.map((r) => ({
      accountId: r.accountId,
      account: r.account?.name ?? r.accountId,
      accountCode: r.account?.code,
      amount: r.amount,
      spent: r.spent,
      remaining: r.remaining,
      usedPercent: r.usedPercent,
    }));
  }

  private period(from?: string, to?: string) {
    const gte = from && !Number.isNaN(new Date(from).getTime()) ? new Date(from) : undefined;
    const lt = to && !Number.isNaN(new Date(to).getTime()) ? new Date(new Date(to).getTime() + 24 * 3600 * 1000) : undefined;
    return gte || lt ? { invoiceDate: { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } } : {};
  }

  /** `date`-column period for ledger reports (asset_costs.date). */
  private datePeriod(from?: string, to?: string): { gte?: Date; lt?: Date } {
    const gte = from && !Number.isNaN(new Date(from).getTime()) ? new Date(from) : undefined;
    const lt = to && !Number.isNaN(new Date(to).getTime()) ? new Date(new Date(to).getTime() + 24 * 3600 * 1000) : undefined;
    return gte || lt ? { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } : {};
  }

  /** orderDate period for PO-side reports (W3/W5). */
  private poPeriod(from?: string, to?: string): { gte?: Date; lt?: Date } {
    const gte = from && !Number.isNaN(new Date(from).getTime()) ? new Date(from) : undefined;
    const lt = to && !Number.isNaN(new Date(to).getTime()) ? new Date(new Date(to).getTime() + 24 * 3600 * 1000) : undefined;
    return gte || lt ? { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } : {};
  }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function isoDay(d: Date | null | undefined): string {
  return d ? d.toISOString().slice(0, 10) : '';
}
