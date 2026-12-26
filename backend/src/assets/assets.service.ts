import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException, forwardRef } from '@nestjs/common';
import { Prisma, UserStatus } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import QRCode from 'qrcode';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { NumberingService } from '../numbering/numbering.service';
import { Actor } from '../org/org.service';
import { stripPhotoMetadata } from './photo-metadata';
import { csvCell } from '../util/csv';
import { parseCsv } from '../util/csv-parse';
import { sniffImageType as sniffImageTypeImpl } from '../util/image-sniff';
import { assertSafeUpload } from '../util/upload-security';
import { maskSupplierName } from '../procurement/ap-visibility';
import { PurchaseOrdersService } from '../procurement/purchase-orders.service';

const ASSET_STATUSES = ['ACTIVE', 'IN_STORAGE', 'MAINTENANCE', 'DISPOSED', 'LOST'] as const;
const ASSET_CONDITIONS = ['NEW', 'USED', 'REFURBISHED', 'DAMAGED'] as const;
const OWNERSHIP_TYPES = ['OWNED', 'LEASED', 'RENTED', 'DONATED'] as const;
const DISPOSAL_METHODS = ['SOLD', 'SCRAPPED', 'DONATED', 'RETURNED'] as const;

/** Allowed status moves (P1). Same status is a no-op; anything else is 400.
 *  DISPOSED can only go back to ACTIVE (RESTORE); LOST can only be FOUND. */
const STATUS_TRANSITIONS: Record<string, readonly string[]> = {
  ACTIVE: ['IN_STORAGE', 'MAINTENANCE', 'DISPOSED', 'LOST'],
  IN_STORAGE: ['ACTIVE', 'MAINTENANCE', 'DISPOSED', 'LOST'],
  MAINTENANCE: ['ACTIVE', 'IN_STORAGE', 'DISPOSED', 'LOST'],
  LOST: ['ACTIVE'],
  DISPOSED: ['ACTIVE'],
  // set internally by "fit component" — an edit can still move it on
  IN_USE: ['ACTIVE', 'IN_STORAGE', 'MAINTENANCE', 'DISPOSED', 'LOST'],
};

/** Movement row written for every status change (P2/P3) — no silent gaps. */
function statusMovementType(from: string, to: string): string {
  if (to === 'MAINTENANCE') return 'MAINTENANCE';
  if (to === 'DISPOSED') return 'DISPOSE';
  if (to === 'LOST') return 'LOST';
  if (to === 'IN_STORAGE') return 'STORE';
  if (to === 'ACTIVE') {
    if (from === 'DISPOSED' || from === 'MAINTENANCE') return 'RESTORE';
    if (from === 'LOST') return 'FOUND';
    if (from === 'IN_STORAGE' || from === 'IN_USE') return 'UNSTORE';
  }
  return 'STATUS_CHANGE';
}

/** Categories whose data must be wiped before disposal (P4). */
const WIPE_REQUIRED_CODES = ['DTP', 'LTP', 'SRV'];

/** Asset Setup (New) master lists — each is a flat {id,name} table. */
export type SetupKind = 'categories' | 'locations' | 'custodians';

const SETUP_LABEL: Record<SetupKind, string> = {
  categories: 'Category', locations: 'Location', custodians: 'Custodian',
};

const SETUP_AUDIT: Record<SetupKind, string> = {
  categories: 'ASSET_CATEGORY', locations: 'ASSET_LOCATION', custodians: 'ASSET_CUSTODIAN',
};

/** One field a category asks for on its assets (e.g. a printer's Connection:
 *  USB / Network). `key` is the stable handle the stored values use. */
export interface SpecField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select';
  options?: string[];
  /** When true, saving the asset without a value for this field is refused
   *  and the "Needs details" review list keeps showing the asset. */
  required?: boolean;
}

/**
 * Category_Code for categories the office wants spelled out rather than derived
 * from the first three letters of the name. Keyed by the name with everything
 * but letters/digits stripped, so "Printer / Copier" becomes printercopier.
 */
const CATEGORY_CODES: Record<string, string> = {
  printer: 'PRI',
  copier: 'PRI',
  printercopier: 'PRI',
  copierprinter: 'PRI',
  desktop: 'DTP',
  laptop: 'LTP',
  server: 'SRV',
  switch: 'SWT',
  nas: 'NAS',
  monitor: 'MON',
  keyboard: 'KEY',
  mouse: 'MOU',
};

/** Asset cost ledger (§14.5) — what the money was spent on. The purchase
 *  price is NOT a kind here: it lives on Asset.purchaseCost, so the two can
 *  never disagree about what acquisition cost. */
const COST_KINDS = ['PURCHASE', 'SERVICE', 'REPAIR', 'PART', 'CONSUMABLE', 'OTHER'] as const;

const SPEC_TYPES = ['text', 'number', 'select'] as const;
const MAX_SPEC_FIELDS = 30;
const MAX_SPEC_VALUE = 200;

/** Asset photos: 5 MB, and only three raster formats. SVG is deliberately
 *  excluded — it can carry script, and this file is rendered inline. */
const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PHOTO_DIR = 'asset-photos';
const STORED_PHOTO_NAME = /^[0-9a-f-]{36}\.(jpg|png|webp)$/;

/**
 * Trust the bytes, not the browser-supplied Content-Type: a field named
 * "photo.png" carrying text/html must never reach the disk.
 */
export function sniffImageType(buf: Buffer): { mime: string; ext: string } | null {
  return sniffImageTypeImpl(buf);
}

/** 2-decimal money rounding — totals are compared and printed in kyat. */
function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** "Connection type" → "connection_type" — the key stored on every asset. */
function specKeyFrom(label: string): string {
  const key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return key || 'field';
}

@Injectable()
export class AssetsService {
  private readonly logger = new Logger(AssetsService.name);
  private uploadRoot = process.env.UPLOAD_PATH || '/app/uploads';

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    // P3-6 review: completing an asset's accounting fields must re-run the
    // PR completion check — lazy because PurchaseOrdersModule already
    // depends on AssetsService (same cycle-break as other modules).
    @Inject(forwardRef(() => PurchaseOrdersService))
    private purchaseOrders: PurchaseOrdersService,
  ) {}

  /** Assets register — filters + text search; `category`/`location` included. */
  async list(filters: { q?: string; categoryId?: string; locationId?: string; status?: string; specs?: Record<string, string> }) {
    const where: any = {};
    if (filters.categoryId) where.categoryId = filters.categoryId;
    if (filters.locationId) where.locationId = filters.locationId;
    if (filters.status) {
      if (!ASSET_STATUSES.includes(filters.status as never)) throw new BadRequestException('Unknown asset status');
      where.status = filters.status;
    }
    if (filters.q) {
      where.OR = [
        { assetCode: { contains: filters.q, mode: 'insensitive' } },
        { name: { contains: filters.q, mode: 'insensitive' } },
        { serialNumber: { contains: filters.q, mode: 'insensitive' } },
        { custodian: { contains: filters.q, mode: 'insensitive' } },
      ];
    }
    // Specification filters ("Connection = USB"): the answers are JSONB, so each
    // one is an exact page on the field key the category defines. Combined with
    // q/status through AND, never by overwriting them.
    const specFilters = Object.entries(filters.specs ?? {})
      .filter(([, value]) => typeof value === 'string' && value.trim() !== '')
      .map(([key, value]) => ({ specs: { path: [key], equals: value.trim() } }));
    if (specFilters.length) {
      where.AND = [...(where.AND ?? []), ...specFilters];
    }
    const rows = await this.prisma.asset.findMany({
      where,
      orderBy: { assetCode: 'asc' },
      include: {
        category: true,
        location: true,
        department: { select: { id: true, name: true } },
        // P9 — lets the transfer/bulk dialog offer "also move attached peripherals"
        // only when the asset actually has a live peripheral link.
        _count: { select: { attachedAccessories: { where: { detachedAt: null } } } },
      },
    });
    return rows.map(({ _count, ...r }) => this.withPhoto({
      ...r,
      attachedAccessoryCount: _count?.attachedAccessories ?? 0,
    }));
  }

  /**
   * The review worklist: assets whose category or custodian is still blank,
   * or whose category marks a required specification as unanswered.
   * GRN auto-registration creates assets from the PO line alone, so this is
   * where the office assigns the code prefix/specs (category) and the person
   * answerable for the item (custodian) without opening each asset.
   * Accounting details (supplier, useful life, depreciation method) are filled
   * in on the asset form and do not put an asset on this list.
   */
  async incomplete() {
    const allCategories = await this.prisma.assetCategory.findMany({ select: { id: true, specFields: true } });
    const requiredCategoryIds = allCategories
      .filter((c) => (Array.isArray(c.specFields) ? (c.specFields as unknown as SpecField[]) : []).some((f) => f?.required))
      .map((c) => c.id);
    const rows = await this.prisma.asset.findMany({
      where: {
        OR: [
          { categoryId: null },
          { custodian: null },
          { custodian: '' },
          ...(requiredCategoryIds.length ? [{ categoryId: { in: requiredCategoryIds } }] : []),
        ],
      },
      orderBy: { assetCode: 'asc' },
      include: {
        category: true,
        location: true,
        poItems: {
          select: {
            id: true,
            description: true,
            purchaseOrder: { select: { poNumber: true } },
          },
        },
      },
    });
    return rows
      .map((r) => {
        const specFields = (Array.isArray(r.category?.specFields) ? r.category.specFields : []) as unknown as SpecField[];
        const answers = (r.specs && typeof r.specs === 'object' && !Array.isArray(r.specs) ? r.specs : {}) as Record<string, unknown>;
        const missingRequiredSpecs = specFields
          .filter((f) => f?.required && f?.key)
          .filter((f) => {
            const v = answers[f.key];
            return v === undefined || v === null || String(v).trim() === '';
          })
          .map((f) => `spec:${f.key}`);
        return {
          ...r,
          missing: [
            ...(r.categoryId ? [] : ['category']),
            ...(r.custodian && r.custodian.trim() ? [] : ['custodian']),
            ...missingRequiredSpecs,
          ],
          receivedOn: r.poItems[0]?.purchaseOrder?.poNumber ?? null,
        };
      })
      .filter((r) => r.missing.length > 0);
  }

  /**
   * One asset with its full movement history + procurement provenance (§39).
   * `maskSupplier` hides the vendor behind the PO provenance and the cost
   * ledger — GLG requires FINANCE to read asset costs without learning which
   * supplier they were paid to (see procurement/ap-visibility.ts).
   */
  async detail(id: string, maskSupplier = false) {
    const asset = await this.prisma.asset.findUnique({
      where: { id },
      include: {
        category: true,
        location: true,
        vehicle: { select: { id: true, vehicleNo: true, status: true, brandModel: true } },
        maintenanceRecords: {
          orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
          select: { id: true, code: true, status: true },
        },
        custodianUser: { select: { id: true, username: true, fullName: true } },
        department: { select: { id: true, name: true } },
        movements: {
          orderBy: { createdAt: 'desc' },
          include: { fromLocation: true, toLocation: true, createdBy: { select: { username: true, fullName: true } } },
        },
        poItems: { include: { purchaseOrder: { select: { poNumber: true, supplier: { select: { name: true } } } } } },
        // parts fitted into this asset (a cartridge in a printer) and, for a part,
        // the machine it currently sits in — both sides of the same link
        installedParts: {
          orderBy: [{ removedAt: 'asc' }, { installedAt: 'desc' }],
          include: {
            component: {
              select: {
                id: true, assetCode: true, name: true, status: true, purchaseCost: true,
                category: { select: { name: true } },
              },
            },
          },
        },
        installedIn: {
          orderBy: [{ removedAt: 'asc' }, { installedAt: 'desc' }],
          include: { parent: { select: { id: true, assetCode: true, name: true, status: true } } },
        },
        // peripherals attached to this asset (a monitor on a desktop) and, for
        // a peripheral, the machine it is attached to — both sides of the link
        attachedAccessories: {
          orderBy: [{ detachedAt: 'asc' }, { attachedAt: 'desc' }],
          include: {
            accessory: {
              select: {
                id: true, assetCode: true, name: true, status: true, purchaseCost: true,
                category: { select: { name: true } },
              },
            },
          },
        },
        accessoryOf: {
          orderBy: [{ detachedAt: 'asc' }, { attachedAt: 'desc' }],
          include: { parent: { select: { id: true, assetCode: true, name: true, status: true } } },
        },
        // the cost ledger, newest first — "how much has this asset cost us"
        costs: {
          orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
          include: {
            account: { select: { id: true, code: true, name: true } },
            supplier: { select: { id: true, name: true } },
            createdBy: { select: { username: true } },
          },
        },
      },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    if (maskSupplier) {
      // the row shapes differ (a cost's supplier can be null, a PO's supplier
      // selects the name only), so hand the helper the one field it swaps
      for (const cost of asset.costs) if (cost.supplier) maskSupplierName({ supplier: cost.supplier });
      for (const poItem of asset.poItems) {
        if (poItem.purchaseOrder?.supplier) maskSupplierName({ supplier: poItem.purchaseOrder.supplier });
      }
    }
    // Total cost of ownership = what we paid for it + everything spent since.
    // Computed on read (never stored on the asset row) so a ledger correction
    // can never leave a stale total behind.
    const purchaseCost = asset.purchaseCost != null ? Number(asset.purchaseCost) : 0;
    const recordedCost = asset.costs.reduce((sum, c) => sum + Number(c.amount), 0);
    return {
      ...this.withPhoto(asset),
      costSummary: {
        purchaseCost: round2(purchaseCost),
        recordedCost: round2(recordedCost),
        totalCost: round2(purchaseCost + recordedCost),
        entries: asset.costs.length,
      },
    };
  }

  async create(data: {
    name: string; assetCode?: string; categoryId?: string; brand?: string; model?: string;
    serialNumber?: string; custodian?: string; locationId?: string; purchaseDate?: string;
    purchaseCost?: number; description?: string; specs?: Record<string, string> | null;
    warrantyUntil?: string | null;
    supplierId?: string | null; usefulLifeYears?: number | null; depreciationMethod?: string | null;
    condition?: string | null; invoiceRef?: string | null; custodianUserId?: string | null; residualValue?: number | null;
    departmentId?: string | null; ownershipType?: string | null;
    disposalDate?: string | null; disposalMethod?: string | null; disposalProceeds?: number | null;
  }, actor: Actor) {
    const assetCode = data.assetCode?.trim().toUpperCase();
    if (assetCode) {
      const taken = await this.prisma.asset.findUnique({ where: { assetCode } });
      if (taken) throw new ConflictException(`Asset code "${assetCode}" already exists`);
    }
    const category = await this.assertRefs(data.categoryId, data.locationId, data.departmentId ?? undefined);
    await this.assertSupplier(data.supplierId ?? undefined);
    this.assertAccounting(data.usefulLifeYears, data.depreciationMethod);
    await this.assertSerialFree(data.serialNumber, null);
    if (data.purchaseCost !== undefined && data.purchaseCost !== null && data.purchaseCost < 0) {
      throw new BadRequestException('Purchase cost must be non-negative');
    }
    const condition = this.normalizeCondition(data.condition) ?? undefined;
    const residualValue = data.residualValue ?? undefined;
    if (residualValue != null && residualValue < 0) throw new BadRequestException('Residual value must be non-negative');
    if (residualValue != null && data.purchaseCost != null && residualValue > data.purchaseCost) {
      throw new BadRequestException('Residual value cannot exceed purchase cost');
    }
    const ownershipType = this.normalizeOwnershipType(data.ownershipType) ?? undefined;
    const disposalMethod = this.normalizeDisposalMethod(data.disposalMethod) ?? undefined;
    const disposalDate = data.disposalDate ? new Date(data.disposalDate) : undefined;
    if (disposalDate && Number.isNaN(disposalDate.getTime())) throw new BadRequestException('Invalid disposal date');
    const disposalProceeds = data.disposalProceeds ?? undefined;
    if (disposalProceeds != null && disposalProceeds < 0) throw new BadRequestException('Disposal proceeds must be non-negative');
    // P12 — a non-blank custodian must be a master-list entry, an active
    // department, or an active AMS employee account
    const custodian = data.custodian?.trim() || data.custodianUserId
      ? await this.resolveCustodian(data.custodian, data.custodianUserId)
      : undefined;

    const asset = await this.prisma.asset.create({
      data: {
        assetCode: assetCode || (await this.nextAutoCode(category?.name)),
        name: data.name.trim(),
        categoryId: data.categoryId || undefined,
        brand: data.brand?.trim() || undefined,
        model: data.model?.trim() || undefined,
        serialNumber: data.serialNumber?.trim() || undefined,
        serialNumberNormalized: this.serialKey(data.serialNumber) ?? undefined,
        custodian: custodian?.name,
        custodianUserId: custodian?.userId ?? undefined,
        departmentId: data.departmentId || undefined,
        ownershipType,
        disposalDate,
        disposalMethod,
        disposalProceeds,
        locationId: data.locationId || undefined,
        purchaseDate: data.purchaseDate ? new Date(data.purchaseDate) : undefined,
        purchaseCost: data.purchaseCost ?? undefined,
        residualValue,
        condition,
        invoiceRef: data.invoiceRef?.trim() || undefined,
        warrantyUntil: data.warrantyUntil ? new Date(data.warrantyUntil) : undefined,
        supplierId: data.supplierId || undefined,
        usefulLifeYears: data.usefulLifeYears ?? undefined,
        depreciationMethod: data.depreciationMethod?.trim() || undefined,
        description: data.description?.trim() || undefined,
        // only the fields this category defines survive; blanks are dropped
        specs: this.normalizeSpecs(category?.specFields, data.specs, true) ?? undefined,
      },
      include: { category: true, location: true, department: { select: { id: true, name: true } } },
    }).catch((e) => this.serialConflict(e, data.serialNumber));
    await this.prisma.assetMovement.create({
      data: {
        assetId: asset.id, type: 'REGISTER', toLocationId: asset.locationId,
        note: 'Registered', createdById: actor.userId,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_CREATED', module: 'ASSETS', recordId: asset.id,
      newValue: { assetCode: asset.assetCode, name: asset.name, assetId: asset.id, specs: asset.specs },
    });
    return asset;
  }

  /** Edit descriptive fields. Status and location changes move the lifecycle:
   *  status transitions write DISPOSE/RESTORE/MAINTENANCE movements; a
   *  location change writes a TRANSFER movement automatically (§40). */
  async update(id: string, data: {
    name?: string; assetCode?: string; categoryId?: string | null; brand?: string | null; model?: string | null;
    serialNumber?: string | null; custodian?: string | null; locationId?: string | null;
    purchaseDate?: string | null; purchaseCost?: number | null; description?: string | null; status?: string;
    specs?: Record<string, string> | null;
    warrantyUntil?: string | null;
    disposalNote?: string | null; wipedAt?: string | null; disposalApprovedBy?: string | null;
    supplierId?: string | null; usefulLifeYears?: number | null; depreciationMethod?: string | null;
    condition?: string | null; invoiceRef?: string | null; custodianUserId?: string | null; residualValue?: number | null;
    departmentId?: string | null; ownershipType?: string | null;
    disposalDate?: string | null; disposalMethod?: string | null; disposalProceeds?: number | null;
  }, actor: Actor) {
    const asset = await this.prisma.asset.findUnique({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (data.status && data.status !== asset.status && !ASSET_STATUSES.includes(data.status as never)) {
      throw new BadRequestException('Unknown asset status');
    }
    // editable asset code — the Edit dialog posts the row's own code, so only a
    // genuinely CHANGED code is uniqueness-checked (same 409 wording as create)
    const assetCode = data.assetCode?.trim().toUpperCase();
    if (assetCode && assetCode !== asset.assetCode) {
      const taken = await this.prisma.asset.findUnique({ where: { assetCode } });
      if (taken && taken.id !== id) throw new ConflictException(`Asset code "${assetCode}" already exists`);
    }
    await this.assertRefs(data.categoryId ?? undefined, data.locationId ?? undefined, data.departmentId ?? undefined);
    if (data.supplierId !== undefined) await this.assertSupplier(data.supplierId ?? undefined);
    if (data.usefulLifeYears !== undefined || data.depreciationMethod !== undefined) {
      this.assertAccounting(data.usefulLifeYears, data.depreciationMethod);
    }
    if (data.serialNumber !== undefined) await this.assertSerialFree(data.serialNumber, id);
    if (data.purchaseCost != null && data.purchaseCost < 0) {
      throw new BadRequestException('Purchase cost must be non-negative');
    }
    if (data.wipedAt && Number.isNaN(new Date(data.wipedAt).getTime())) {
      throw new BadRequestException('Invalid data wipe date');
    }
    const nextCondition = this.normalizeCondition(data.condition);
    const effectiveCost = data.purchaseCost !== undefined ? data.purchaseCost : (asset.purchaseCost != null ? Number(asset.purchaseCost) : null);
    const effectiveResidual = data.residualValue !== undefined ? data.residualValue : (asset.residualValue != null ? Number(asset.residualValue) : null);
    if (effectiveResidual != null && effectiveResidual < 0) throw new BadRequestException('Residual value must be non-negative');
    if (effectiveResidual != null && effectiveCost != null && effectiveResidual > effectiveCost) {
      throw new BadRequestException('Residual value cannot exceed purchase cost');
    }
    const nextOwnershipType = this.normalizeOwnershipType(data.ownershipType);
    const nextDisposalMethod = this.normalizeDisposalMethod(data.disposalMethod);
    if (data.disposalDate && Number.isNaN(new Date(data.disposalDate).getTime())) {
      throw new BadRequestException('Invalid disposal date');
    }
    if (data.disposalProceeds != null && data.disposalProceeds < 0) {
      throw new BadRequestException('Disposal proceeds must be non-negative');
    }
    // P12 — validate a changed custodian against the master list / active
    // departments / active users
    // (an unchanged legacy value stays saveable so old rows can still be edited)
    let nextCustodian: string | null | undefined = undefined;
    let nextCustodianUserId: string | null | undefined = undefined;
    if (data.custodianUserId) {
      const resolved = await this.resolveCustodian(data.custodian, data.custodianUserId);
      nextCustodian = resolved.name;
      nextCustodianUserId = resolved.userId;
    } else if (data.custodian !== undefined) {
      const raw = data.custodian?.trim() || '';
      if (!raw) {
        nextCustodian = null;
        nextCustodianUserId = null;
      } else if (raw === (asset.custodian ?? '').trim() && data.custodianUserId == null) {
        nextCustodian = raw;
        nextCustodianUserId = undefined;
      } else {
        const resolved = await this.resolveCustodian(raw, data.custodianUserId);
        nextCustodian = resolved.name;
        nextCustodianUserId = resolved.userId;
      }
    } else if (data.custodianUserId === null) {
      nextCustodianUserId = null;
    }

    // Specifications follow the category: a changed category re-validates the
    // stored answers (stale keys from the old category are dropped), and a
    // blank `specs` clears them.
    const specsTouched = data.specs !== undefined || data.categoryId !== undefined;
    const nextCategoryId = data.categoryId !== undefined ? (data.categoryId || null) : asset.categoryId;
    let nextSpecs: Record<string, string> | null = null;
    if (specsTouched) {
      const fields = nextCategoryId
        ? (await this.prisma.assetCategory.findUnique({ where: { id: nextCategoryId }, select: { specFields: true } }))?.specFields
        : null;
      nextSpecs = this.normalizeSpecs(fields, data.specs !== undefined ? data.specs : asset.specs, data.specs !== undefined);
    }

    // P1/P3/P4/P5 — status transition guard + disposal evidence
    const nextStatus = data.status ?? asset.status;
    if (nextStatus !== asset.status) {
      const allowed = STATUS_TRANSITIONS[asset.status] ?? [];
      if (!allowed.includes(nextStatus)) {
        throw new BadRequestException(
          asset.status === 'DISPOSED'
            ? 'A DISPOSED asset can only be RESTORED to ACTIVE'
            : asset.status === 'LOST'
              ? 'A LOST asset can only be marked FOUND (ACTIVE)'
              : `Cannot change status from ${asset.status} to ${nextStatus}`,
        );
      }
      if (nextStatus === 'DISPOSED') {
        const note = (data.disposalNote !== undefined ? data.disposalNote : asset.disposalNote)?.trim();
        if (!note) throw new BadRequestException('Disposal note is required (reason / approval reference)');
        // if this edit also clears the category, the row's old category still
        // decides whether the data-wipe rule applies
        const wipeCategoryId = nextCategoryId || asset.categoryId;
        const catName = wipeCategoryId
          ? (await this.prisma.assetCategory.findUnique({ where: { id: wipeCategoryId }, select: { name: true } }))?.name
          : null;
        const code = catName ? CATEGORY_CODES[catName.toLowerCase().replace(/[^a-z0-9]/g, '')] : undefined;
        const wiped = data.wipedAt !== undefined ? data.wipedAt : asset.wipedAt;
        if (code && WIPE_REQUIRED_CODES.includes(code) && !wiped) {
          throw new BadRequestException(`Data wipe date (wipedAt) is required before disposing a ${catName}`);
        }
      }
    }

    const updated = await this.prisma.asset.update({
      where: { id },
      data: {
        serialNumberNormalized: data.serialNumber !== undefined ? this.serialKey(data.serialNumber) : undefined,
        name: data.name?.trim() || asset.name,
        // code stays as-is when untouched/blank; a real change lands here
        assetCode: assetCode || undefined,
        // null clears the link ("— none —" in the form), undefined keeps it
        categoryId: data.categoryId !== undefined ? (data.categoryId || null) : asset.categoryId,
        brand: data.brand !== undefined ? (data.brand?.trim() || null) : undefined,
        model: data.model !== undefined ? (data.model?.trim() || null) : undefined,
        serialNumber: data.serialNumber !== undefined ? (data.serialNumber?.trim() || null) : undefined,
        custodian: nextCustodian,
        custodianUserId: nextCustodianUserId,
        locationId: data.locationId !== undefined ? (data.locationId || null) : asset.locationId,
        purchaseDate: data.purchaseDate !== undefined ? (data.purchaseDate ? new Date(data.purchaseDate) : null) : undefined,
        purchaseCost: data.purchaseCost !== undefined ? data.purchaseCost : undefined,
        residualValue: data.residualValue !== undefined ? data.residualValue : undefined,
        condition: nextCondition,
        invoiceRef: data.invoiceRef !== undefined ? (data.invoiceRef?.trim() || null) : undefined,
        disposalApprovedBy: data.disposalApprovedBy !== undefined ? (data.disposalApprovedBy?.trim() || null) : undefined,
        departmentId: data.departmentId !== undefined ? (data.departmentId || null) : undefined,
        ownershipType: nextOwnershipType,
        disposalDate: data.disposalDate !== undefined ? (data.disposalDate ? new Date(data.disposalDate) : null) : undefined,
        disposalMethod: nextDisposalMethod,
        disposalProceeds: data.disposalProceeds !== undefined ? data.disposalProceeds : undefined,
        warrantyUntil: data.warrantyUntil !== undefined ? (data.warrantyUntil ? new Date(data.warrantyUntil) : null) : undefined,
        supplierId: data.supplierId !== undefined ? (data.supplierId || null) : undefined,
        usefulLifeYears: data.usefulLifeYears !== undefined ? data.usefulLifeYears : undefined,
        depreciationMethod: data.depreciationMethod !== undefined ? (data.depreciationMethod?.trim() || null) : undefined,
        description: data.description !== undefined ? (data.description?.trim() || null) : undefined,
        disposalNote: data.disposalNote !== undefined ? (data.disposalNote?.trim() || null) : undefined,
        wipedAt: data.wipedAt !== undefined ? (data.wipedAt ? new Date(data.wipedAt) : null) : undefined,
        specs: specsTouched ? (nextSpecs ?? Prisma.DbNull) : undefined,
        status: nextStatus,
      },
      include: { category: true, location: true, department: { select: { id: true, name: true } } },
    }).catch((e) => this.serialConflict(e, data.serialNumber));

    if (asset.locationId !== updated.locationId) {
      await this.move(id, 'TRANSFER', asset.locationId, updated.locationId, 'Location changed via edit', actor);
    }
    if (asset.status !== updated.status) {
      const note = `Status ${asset.status} → ${updated.status}` +
        (updated.status === 'DISPOSED' && updated.disposalNote ? `: ${updated.disposalNote}` : '');
      await this.move(id, statusMovementType(asset.status, updated.status), updated.locationId, updated.locationId, note, actor);
    }
    // P1-5: a custodian handover without a location change is still a move of
    // custody, so it gets its own timeline row carrying who held it before/after.
    if ((asset.custodian ?? null) !== (updated.custodian ?? null) && asset.locationId === updated.locationId) {
      await this.move(id, 'CUSTODY', updated.locationId, updated.locationId,
        `Custodian ${asset.custodian || '—'} → ${updated.custodian || '—'}`, actor,
        { fromCustodian: asset.custodian, toCustodian: updated.custodian });
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_UPDATED', module: 'ASSETS', recordId: id,
      oldValue: { status: asset.status, locationId: asset.locationId, name: asset.name, assetCode: asset.assetCode, custodian: asset.custodian, specs: asset.specs, disposalNote: asset.disposalNote, wipedAt: asset.wipedAt },
      newValue: { status: updated.status, locationId: updated.locationId, name: updated.name, assetCode: updated.assetCode, custodian: updated.custodian, specs: updated.specs, disposalNote: updated.disposalNote, wipedAt: updated.wipedAt },
    });
    // P3-6 review: an edit can be the last thing a PR was waiting for (the
    // accounting fields ND-6 needs before completion). Re-check now so a
    // filled-in asset completes its PR without a further GRN or PO act.
    // Best-effort: a completion-check failure must not fail the edit itself.
    try {
      const linked = await this.prisma.purchaseOrderItem.findFirst({
        where: { OR: [{ assetId: id }, { registeredAssets: { some: { id } } }] },
        select: { purchaseOrder: { select: { purchaseRequestId: true } } },
      });
      const prId = linked?.purchaseOrder?.purchaseRequestId;
      if (prId) await this.purchaseOrders.maybeCompletePr(prId, actor);
    } catch (e) {
      this.logger.warn(`PR completion re-check after asset update ${updated.assetCode} failed: ${e instanceof Error ? e.message : e}`);
    }
    return updated;
  }

  /** P9 — active peripherals attached to the given parent asset(s). */
  private async attachedPeripherals(parentIds: string[]) {
    if (!parentIds.length) return [];
    const links = await this.prisma.assetAccessory.findMany({
      where: { parentAssetId: { in: parentIds }, detachedAt: null },
      include: {
        accessory: {
          select: { id: true, assetCode: true, status: true, locationId: true, custodian: true },
        },
      },
    });
    const seen = new Set<string>();
    const out: { id: string; assetCode: string; status: string; locationId: string | null; custodian: string | null }[] = [];
    for (const link of links) {
      const accessory = link.accessory;
      if (!accessory || seen.has(accessory.id)) continue;
      seen.add(accessory.id);
      out.push(accessory);
    }
    return out;
  }

  /** P9 — refuse a set move before any write if an attached peripheral is disposed/lost. */
  private assertTransferablePeripherals(peripherals: { assetCode: string; status: string }[]) {
    const blocked = peripherals.filter((a) => a.status === 'DISPOSED' || a.status === 'LOST');
    if (blocked.length) {
      throw new BadRequestException(
        `Cannot transfer attached peripheral(s): ${blocked.map((a) => `${a.assetCode} (${a.status})`).join(', ')}`,
      );
    }
  }

  /** §40 transfer — location + custody in one auditable move. */
  async transfer(id: string, data: { toLocationId?: string; custodian?: string | null; custodianUserId?: string | null; note?: string; includeAccessories?: boolean }, actor: Actor) {
    const asset = await this.prisma.asset.findUnique({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (asset.status === 'DISPOSED') throw new BadRequestException('A disposed asset cannot be transferred');
    if (asset.status === 'LOST') throw new BadRequestException('A lost asset cannot be transferred — mark it FOUND first');
    if (data.toLocationId && data.toLocationId !== asset.locationId) await this.assertRefs(undefined, data.toLocationId);
    // P9 — a desktop set moves together: validate its live peripherals first so
    // a refused set leaves the parent untouched.
    const peripherals = data.includeAccessories ? await this.attachedPeripherals([id]) : [];
    this.assertTransferablePeripherals(peripherals);
    let nextCustodian: string | null | undefined = undefined;
    let nextCustodianUserId: string | null | undefined = undefined;
    if (data.custodianUserId) {
      const resolved = await this.resolveCustodian(data.custodian, data.custodianUserId);
      nextCustodian = resolved.name;
      nextCustodianUserId = resolved.userId;
    } else if (data.custodian !== undefined) {
      const raw = data.custodian?.trim() || '';
      if (!raw) {
        nextCustodian = null;
        nextCustodianUserId = null;
      } else if (raw === (asset.custodian ?? '').trim()) {
        nextCustodian = raw;
        nextCustodianUserId = undefined;
      } else {
        const resolved = await this.resolveCustodian(raw, null);
        nextCustodian = resolved.name;
        nextCustodianUserId = resolved.userId;
      }
    }

    const updated = await this.prisma.asset.update({
      where: { id },
      data: {
        locationId: data.toLocationId || asset.locationId,
        custodian: nextCustodian !== undefined ? nextCustodian : asset.custodian,
        custodianUserId: nextCustodianUserId !== undefined ? nextCustodianUserId : undefined,
      },
      include: { location: true },
    });
    await this.move(id, 'TRANSFER', asset.locationId, updated.locationId, data.note?.trim() || undefined, actor,
      { fromCustodian: asset.custodian, toCustodian: updated.custodian });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_TRANSFERRED', module: 'ASSETS', recordId: id,
      oldValue: { locationId: asset.locationId, custodian: asset.custodian },
      newValue: { locationId: updated.locationId, custodian: updated.custodian },
    });
    // P9 — each attached peripheral gets its own TRANSFER movement + audit log,
    // with the same destination location/custodian as the parent.
    for (const peripheral of peripherals) {
      await this.transferAttached(
        peripheral,
        { locationId: updated.locationId, custodian: updated.custodian, custodianUserId: updated.custodianUserId },
        asset.assetCode,
        data.note?.trim(),
        actor,
      );
    }
    return updated;
  }

  /** P9 — move one already-validated peripheral with its parent, copying the
   *  parent's final destination verbatim (including a legacy custodian name). */
  private async transferAttached(
    peripheral: { id: string; locationId: string | null; custodian: string | null },
    target: { locationId: string | null; custodian: string | null; custodianUserId: string | null },
    parentCode: string,
    note: string | undefined,
    actor: Actor,
  ) {
    const updated = await this.prisma.asset.update({
      where: { id: peripheral.id },
      data: {
        locationId: target.locationId ?? peripheral.locationId,
        custodian: target.custodian,
        custodianUserId: target.custodianUserId,
      },
      include: { location: true },
    });
    await this.move(peripheral.id, 'TRANSFER', peripheral.locationId, updated.locationId,
      note || `Transferred with ${parentCode}`, actor,
      { fromCustodian: peripheral.custodian, toCustodian: updated.custodian });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_TRANSFERRED', module: 'ASSETS', recordId: peripheral.id,
      oldValue: { locationId: peripheral.locationId, custodian: peripheral.custodian },
      newValue: { locationId: updated.locationId, custodian: updated.custodian },
    });
    return updated;
  }

  /** §11.1 bulk assign — one transfer per asset, all checked before any write. */
  async bulkAssign(data: { assetIds?: string[]; custodian?: string; custodianUserId?: string | null; locationId?: string; note?: string; includeAccessories?: boolean }, actor: Actor) {
    const ids = [...new Set((data.assetIds ?? []).map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!ids.length) throw new BadRequestException('Pick at least one asset');
    if (ids.length > 500) throw new BadRequestException('Too many assets in one assign (max 500)');
    const assigned = data.custodian?.trim() || data.custodianUserId
      ? await this.resolveCustodian(data.custodian, data.custodianUserId)
      : null;
    const custodian = assigned?.name ?? null;
    if (data.locationId) await this.assertRefs(undefined, data.locationId);
    if (!custodian && !data.locationId) throw new BadRequestException('Pick a custodian or a location');
    const assets = await this.prisma.asset.findMany({ where: { id: { in: ids } } });
    if (assets.length !== ids.length) throw new BadRequestException('One or more assets were not found');
    const blocked = assets.filter((a) => a.status === 'DISPOSED' || a.status === 'LOST');
    if (blocked.length) {
      throw new BadRequestException(`Cannot assign ${blocked.map((a) => `${a.assetCode} (${a.status})`).join(', ')}`);
    }
    // P9 — expand the set with live peripherals of selected parents (deduped
    // when the peripheral was also selected), validating all before any write.
    const peripherals = data.includeAccessories ? await this.attachedPeripherals(ids) : [];
    this.assertTransferablePeripherals(peripherals);
    const coveredByParent = new Set(peripherals.map((p) => p.id));
    const updatedIds = new Set<string>(ids);
    for (const p of peripherals) updatedIds.add(p.id);
    for (const a of assets) {
      if (coveredByParent.has(a.id)) continue;
      await this.transfer(a.id, {
        toLocationId: data.locationId || undefined,
        custodian: custodian ?? undefined,
        custodianUserId: assigned?.userId ?? undefined,
        note: data.note?.trim() || undefined,
        includeAccessories: data.includeAccessories === true,
      }, actor);
    }
    const resultIds = [...updatedIds];
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_BULK_ASSIGNED', module: 'ASSETS',
      newValue: { count: resultIds.length, assetIds: resultIds, custodian, locationId: data.locationId || null, note: data.note?.trim() || null, includeAccessories: data.includeAccessories === true },
    });
    return { updated: resultIds.length, assetIds: resultIds };
  }

  /** P7 stock-take — mark the asset physically seen (QR scan). */
  async verify(id: string, data: { note?: string }, actor: Actor) {
    const asset = await this.prisma.asset.findUnique({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    if (asset.status === 'DISPOSED' || asset.status === 'LOST') {
      throw new BadRequestException(`A ${asset.status} asset cannot be verified`);
    }
    const now = new Date();
    const updated = await this.prisma.asset.update({ where: { id }, data: { lastVerifiedAt: now }, include: { location: true } });
    await this.move(id, 'AUDIT', asset.locationId, asset.locationId, data.note?.trim() || 'Physical verification (stock-take)', actor);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_VERIFIED', module: 'ASSETS', recordId: id,
      newValue: { assetCode: asset.assetCode, lastVerifiedAt: now.toISOString(), note: data.note?.trim() || null },
    });
    return updated;
  }

  /** OWNED / LEASED / RENTED / DONATED — blank clears, unknown is refused. */
  private normalizeOwnershipType(value?: string | null): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const v = value.trim().toUpperCase();
    if (!v) return null;
    if (!OWNERSHIP_TYPES.includes(v as never)) {
      throw new BadRequestException(`Ownership type must be one of ${OWNERSHIP_TYPES.join(', ')}`);
    }
    return v;
  }

  /** SOLD / SCRAPPED / DONATED / RETURNED — blank clears, unknown is refused. */
  private normalizeDisposalMethod(value?: string | null): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const v = value.trim().toUpperCase();
    if (!v) return null;
    if (!DISPOSAL_METHODS.includes(v as never)) {
      throw new BadRequestException(`Disposal method must be one of ${DISPOSAL_METHODS.join(', ')}`);
    }
    return v;
  }

  /** NEW / USED / REFURBISHED / DAMAGED — blank clears, unknown is refused. */
  private normalizeCondition(value?: string | null): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const v = value.trim().toUpperCase();
    if (!v) return null;
    if (!ASSET_CONDITIONS.includes(v as never)) {
      throw new BadRequestException(`Condition must be one of ${ASSET_CONDITIONS.join(', ')}`);
    }
    return v;
  }

  /**
   * §11.2 — a non-blank custodian must be a Custodian master-list entry, an
   * active department, or an active AMS employee account. When the picker sends
   * the employee's user id, that account wins (two people can share a name);
   * otherwise the name is matched against the master list first, then active
   * departments, then active employee fullNames. Returns the canonical name +
   * the linked AMS user id (null for master list / department).
   */
  private async resolveCustodian(name?: string | null, userId?: string | null): Promise<{ name: string; userId: string | null }> {
    const trimmed = (name ?? '').trim();
    if (userId) {
      const u = await this.prisma.user.findFirst({
        where: { id: userId, status: UserStatus.ACTIVE },
        select: { id: true, fullName: true },
      });
      if (!u) throw new BadRequestException('Unknown custodian account');
      return { name: u.fullName, userId: u.id };
    }
    if (!trimmed) throw new BadRequestException('Pick a custodian');
    const row = await this.prisma.custodian.findFirst({
      where: { name: { equals: trimmed, mode: 'insensitive' } },
      select: { name: true },
    });
    if (row) return { name: row.name, userId: null };
    const department = await this.prisma.department.findFirst({
      where: { name: { equals: trimmed, mode: 'insensitive' }, isActive: true },
      select: { name: true },
    });
    if (department) return { name: department.name, userId: null };
    const user = await this.prisma.user.findFirst({
      where: { status: UserStatus.ACTIVE, fullName: { equals: trimmed, mode: 'insensitive' } },
      select: { id: true, fullName: true },
    });
    if (user) return { name: user.fullName, userId: user.id };
    throw new BadRequestException(`Unknown custodian "${trimmed}"`);
  }

  /**
   * Record money spent on this asset AFTER it was acquired (§14.5): a service
   * visit, a spare part, consumables used on it, freight. The purchase price
   * itself is not entered here — it belongs to the asset's own row, so the
   * total never counts the same kyat twice.
   */
  async addCost(assetId: string, data: {
    kind: string; amount: number; date?: string; quantity?: number;
    accountId?: string; supplierId?: string; description?: string;
    allowDuplicate?: boolean;
  }, actor: Actor) {
    const asset = await this.prisma.asset.findUnique({ where: { id: assetId }, select: { id: true, assetCode: true } });
    if (!asset) throw new NotFoundException('Asset not found');

    const kind = String(data.kind ?? '').trim().toUpperCase();
    if (!(COST_KINDS as readonly string[]).includes(kind)) {
      throw new BadRequestException(`Unknown cost kind "${data.kind}" — use one of ${COST_KINDS.join(', ')}`);
    }
    const amount = Number(data.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('Amount must be greater than 0');
    }
    if (data.date && Number.isNaN(new Date(data.date).getTime())) {
      throw new BadRequestException('Invalid cost date');
    }
    if (data.accountId) {
      const account = await this.prisma.account.findUnique({ where: { id: data.accountId } });
      if (!account) throw new BadRequestException('Unknown account');
    }
    if (data.supplierId) {
      const supplier = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
      if (!supplier) throw new BadRequestException('Unknown supplier');
    }

    // duplicate tripwire (mirrors the Spend Entry guard): the identical
    // hand-typed cost for this asset - same UTC day, kind, amount, quantity,
    // account, supplier and description - is refused before anything is
    // written, so entering the same cost here and on Spend Entry cannot
    // count it twice. Only MANUAL rows can collide (the row this method
    // writes), so invoice/system rows never trip it.
    if (!data.allowDuplicate) {
      const when = data.date ? new Date(data.date) : new Date();
      const dayStart = new Date(Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate()));
      const rows = await this.prisma.assetCost.findMany({
        where: {
          assetId,
          sourceType: 'MANUAL',
          kind,
          amount,
          date: { gte: dayStart, lt: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000) },
          ...(data.quantity != null ? { quantity: data.quantity } : {}),
          ...(data.accountId ? { accountId: data.accountId } : { accountId: null }),
          ...(data.supplierId ? { supplierId: data.supplierId } : { supplierId: null }),
          ...(data.description?.trim() ? { description: data.description.trim() } : {}),
        },
        select: { id: true },
        take: 1,
      });
      if (rows.length) {
        throw new ConflictException(
          `This looks like the same cost already recorded for this asset: ` +
          `${amount.toLocaleString()} on ${when.toISOString().slice(0, 10)} (${kind}). ` +
          `If it is a genuinely separate cost, submit again with "allowDuplicate": true.`,
        );
      }
    }

    const row = await this.prisma.assetCost.create({
      data: {
        assetId,
        kind,
        amount,
        date: data.date ? new Date(data.date) : undefined,
        quantity: data.quantity ?? undefined,
        accountId: data.accountId || undefined,
        supplierId: data.supplierId || undefined,
        description: data.description?.trim() || undefined,
        sourceType: 'MANUAL',
        createdById: actor.userId,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_COST_ADDED', module: 'ASSETS', recordId: assetId,
      newValue: { assetCode: asset.assetCode, kind, amount: round2(amount), date: data.date ?? null, description: row.description },
    });
    return row;
  }

  /** Remove a hand-typed cost row. Rows posted from an invoice are refused —
   *  deleting one would leave the finance document and this ledger disagreeing;
   *  the invoice is where that correction belongs. */
  async removeCost(assetId: string, costId: string, actor: Actor) {
    const row = await this.prisma.assetCost.findUnique({ where: { id: costId } });
    if (!row || row.assetId !== assetId) throw new NotFoundException('Cost entry not found');
    if (row.sourceType !== 'MANUAL') {
      throw new ConflictException('This cost came from a posted invoice — correct it on the invoice, not here');
    }
    await this.prisma.assetCost.delete({ where: { id: costId } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_COST_DELETED', module: 'ASSETS', recordId: assetId,
      oldValue: { kind: row.kind, amount: Number(row.amount), date: row.date, description: row.description },
      severity: 'WARNING',
    });
    return { success: true };
  }

  /** §66 policy — assets referenced by procurement history never hard-delete:
   *  dispose (status row) keeps the audit chain; only unlinked master rows go. */
  /**
   * Fit a part asset into this asset (a cartridge into a printer).
   *
   * A cartridge bought as an asset is still a COMPONENT: the machine's cost of
   * ownership has to carry its price, and the part must stop looking like a
   * free-standing asset in the store. Installing does both — one active link per
   * part, the price posted to the parent's ledger, the movement trail on the part.
   * Consumables that are never reused are better kept as Inventory stock and
   * issued to the asset (StockTransaction ASSET_USE) instead.
   */
  async installComponent(
    parentId: string,
    data: { componentAssetId?: string; note?: string },
    actor: Actor,
  ) {
    const componentAssetId = (data.componentAssetId ?? '').trim();
    if (!componentAssetId) throw new BadRequestException('Pick the asset to install');
    if (componentAssetId === parentId) throw new BadRequestException('An asset cannot be installed in itself');

    const [parent, component] = await Promise.all([
      this.prisma.asset.findUnique({ where: { id: parentId }, select: { id: true, assetCode: true, name: true, status: true } }),
      this.prisma.asset.findUnique({
        where: { id: componentAssetId },
        select: { id: true, assetCode: true, name: true, status: true, purchaseCost: true },
      }),
    ]);
    if (!parent) throw new NotFoundException('Asset not found');
    if (!component) throw new NotFoundException('Component asset not found');
    if (parent.status === 'DISPOSED') throw new BadRequestException(`${parent.assetCode} is disposed — restore it first`);
    if (component.status === 'DISPOSED') throw new BadRequestException(`${component.assetCode} is disposed — restore it first`);

    // one physical part sits in one machine: its other holder must remove it first
    const active = await this.prisma.assetInstallation.findFirst({
      where: { componentAssetId, removedAt: null },
      include: { parent: { select: { assetCode: true } } },
    });
    if (active) {
      throw new ConflictException(
        `${component.assetCode} is already installed in ${active.parent.assetCode} — remove it there first`,
      );
    }

    const cost = component.purchaseCost != null ? Number(component.purchaseCost) : 0;
    await this.prisma.$transaction(async (tx) => {
      await tx.assetInstallation.create({
        data: {
          parentAssetId: parentId,
          componentAssetId,
          note: data.note?.trim() || null,
          createdById: actor.userId,
          costTransferred: cost > 0 ? cost : null,
        },
      });
      await tx.asset.update({ where: { id: componentAssetId }, data: { status: 'IN_USE' } });
      await tx.assetMovement.create({
        data: {
          assetId: componentAssetId,
          type: 'INSTALL',
          createdById: actor.userId,
          note: `Installed in ${parent.assetCode} — ${parent.name}${data.note?.trim() ? ` (${data.note.trim()})` : ''}`,
        },
      });
      // the part's price belongs to the machine's cost of ownership from now on
      if (cost > 0) {
        await tx.assetCost.create({
          data: {
            assetId: parentId,
            kind: 'CONSUMABLE',
            amount: cost,
            quantity: 1,
            description: `${component.assetCode} — ${component.name} installed`,
            sourceType: 'ASSET_INSTALL',
            sourceId: component.id,
            createdById: actor.userId,
          },
        });
      }
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_COMPONENT_INSTALLED', module: 'ASSETS', recordId: parentId,
      newValue: { parent: parent.assetCode, component: component.assetCode, cost },
    });
    return this.detail(parentId);
  }

  /** Take a fitted part out: back to the store, or retired when it is used up. */
  async removeComponent(parentId: string, linkId: string, data: { retire?: boolean } = {}, actor: Actor) {
    const link = await this.prisma.assetInstallation.findUnique({
      where: { id: linkId },
      include: {
        component: { select: { id: true, assetCode: true, name: true } },
        parent: { select: { assetCode: true } },
      },
    });
    if (!link || link.parentAssetId !== parentId) throw new NotFoundException('That part is not installed on this asset');
    if (link.removedAt) throw new BadRequestException('This part was already removed');

    const retire = data.retire === true;
    await this.prisma.$transaction([
      this.prisma.assetInstallation.update({ where: { id: linkId }, data: { removedAt: new Date() } }),
      this.prisma.asset.update({
        where: { id: link.componentAssetId },
        data: { status: retire ? 'DISPOSED' : 'IN_STORAGE' },
      }),
      this.prisma.assetMovement.create({
        data: {
          assetId: link.componentAssetId,
          type: retire ? 'DISPOSE' : 'UNINSTALL',
          createdById: actor.userId,
          note: retire
            ? `Used up — removed from ${link.parent.assetCode}`
            : `Removed from ${link.parent.assetCode} — back to store`,
        },
      }),
    ]);

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: retire ? 'ASSET_COMPONENT_RETIRED' : 'ASSET_COMPONENT_REMOVED', module: 'ASSETS', recordId: parentId,
      newValue: { parent: link.parent.assetCode, component: link.component.assetCode, retired: retire },
    });
    return this.detail(parentId);
  }

  /**
   * Attach a peripheral asset (monitor / keyboard / mouse) to this asset (the
   * desktop system box). Unlike installComponent this NEVER moves the
   * peripheral's price into the parent ledger and never rewrites its status —
   * each peripheral keeps its own value, warranty and lifecycle. One peripheral
   * is attached to one asset at a time (detachedAt = null means attached).
   */
  async attachAccessory(parentId: string, data: { accessoryAssetId?: string; note?: string }, actor: Actor) {
    const accessoryAssetId = (data.accessoryAssetId ?? '').trim();
    if (!accessoryAssetId) throw new BadRequestException('Pick the peripheral to attach');
    if (accessoryAssetId === parentId) throw new BadRequestException('An asset cannot be attached to itself');

    const [parent, accessory] = await Promise.all([
      this.prisma.asset.findUnique({ where: { id: parentId }, select: { id: true, assetCode: true, name: true, status: true } }),
      this.prisma.asset.findUnique({ where: { id: accessoryAssetId }, select: { id: true, assetCode: true, name: true, status: true } }),
    ]);
    if (!parent) throw new NotFoundException('Asset not found');
    if (!accessory) throw new NotFoundException('Peripheral asset not found');
    if (parent.status === 'DISPOSED') throw new BadRequestException(`${parent.assetCode} is disposed — restore it first`);
    if (accessory.status === 'DISPOSED') throw new BadRequestException(`${accessory.assetCode} is disposed — restore it first`);

    // one physical peripheral hangs on one machine: its other holder must detach it first
    const active = await this.prisma.assetAccessory.findFirst({
      where: { accessoryAssetId, detachedAt: null },
      include: { parent: { select: { assetCode: true } } },
    });
    if (active) {
      throw new ConflictException(
        `${accessory.assetCode} is already attached to ${active.parent.assetCode} — detach it there first`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.assetAccessory.create({
        data: {
          parentAssetId: parentId,
          accessoryAssetId,
          note: data.note?.trim() || null,
          createdById: actor.userId,
        },
      });
      await tx.assetMovement.create({
        data: {
          assetId: accessoryAssetId,
          type: 'ATTACH',
          createdById: actor.userId,
          note: `Attached to ${parent.assetCode} — ${parent.name}${data.note?.trim() ? ` (${data.note.trim()})` : ''}`,
        },
      });
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_ACCESSORY_ATTACHED', module: 'ASSETS', recordId: parentId,
      newValue: { parent: parent.assetCode, accessory: accessory.assetCode },
    });
    return this.detail(parentId);
  }

  /** Detach a peripheral: back to the store by default, or the chosen status. */
  async detachAccessory(parentId: string, linkId: string, data: { status?: string } = {}, actor: Actor) {
    const link = await this.prisma.assetAccessory.findUnique({
      where: { id: linkId },
      include: {
        accessory: { select: { id: true, assetCode: true, name: true } },
        parent: { select: { assetCode: true } },
      },
    });
    if (!link || link.parentAssetId !== parentId) throw new NotFoundException('That peripheral is not attached to this asset');
    if (link.detachedAt) throw new BadRequestException('This peripheral was already detached');

    const nextStatus = (data.status ?? 'IN_STORAGE').trim().toUpperCase();
    if (nextStatus !== 'IN_STORAGE' && nextStatus !== 'ACTIVE') {
      throw new BadRequestException('Detached peripheral status must be IN_STORAGE or ACTIVE');
    }

    await this.prisma.$transaction([
      this.prisma.assetAccessory.update({ where: { id: linkId }, data: { detachedAt: new Date() } }),
      this.prisma.asset.update({ where: { id: link.accessoryAssetId }, data: { status: nextStatus } }),
      this.prisma.assetMovement.create({
        data: {
          assetId: link.accessoryAssetId,
          type: 'DETACH',
          createdById: actor.userId,
          note: `Detached from ${link.parent.assetCode} — ${nextStatus === 'ACTIVE' ? 'kept active' : 'back to store'}`,
        },
      }),
    ]);

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_ACCESSORY_DETACHED', module: 'ASSETS', recordId: parentId,
      newValue: { parent: link.parent.assetCode, accessory: link.accessory.assetCode, status: nextStatus },
    });
    return this.detail(parentId);
  }

  /**
   * Printable QR label for one asset: the SVG encodes this asset's own page on
   * whatever origin served the request (:80 or :8030), so scanning it opens the
   * asset for anyone already signed in — no token is baked into the label.
   */
  async qrLabel(id: string, req: { protocol?: string; headers: Record<string, unknown> }) {
    const asset = await this.prisma.asset.findUnique({
      where: { id },
      select: { id: true, assetCode: true, name: true },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
    const proto = forwarded || req.protocol || 'http';
    const host = String(req.headers['host'] ?? 'localhost');
    const url = `${proto}://${host}/asset-register?asset=${encodeURIComponent(asset.assetCode)}`;
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, width: 320, errorCorrectionLevel: 'M' });
    return { url, svg, assetCode: asset.assetCode, name: asset.name };
  }

  async remove(id: string, actor: Actor) {
    const asset = await this.prisma.asset.findUnique({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');
    const [prCount, invCount, poCount] = await Promise.all([
      this.prisma.purchaseRequestItem.count({ where: { assetId: id } }),
      this.prisma.invoiceItem.count({ where: { assetId: id } }),
      this.prisma.purchaseOrderItem.count({ where: { assetId: id } }),
    ]);
    const used = prCount + invCount + poCount;
    if (used > 0) {
      throw new ConflictException(`Asset has ${used} procurement reference(s) — set status DISPOSED instead of deleting`);
    }
    // an asset with a live peripheral link is still part of a set: detach first.
    // (detached links keep their history row and are removed with the asset by
    // the FK cascade.)
    const [childLinks, parentLinks] = await Promise.all([
      this.prisma.assetAccessory.count({ where: { accessoryAssetId: id, detachedAt: null } }),
      this.prisma.assetAccessory.count({ where: { parentAssetId: id, detachedAt: null } }),
    ]);
    if (childLinks > 0) {
      throw new ConflictException('This asset is attached to another asset — detach it first');
    }
    if (parentLinks > 0) {
      throw new ConflictException(`This asset has ${parentLinks} attached peripheral(s) — detach them first`);
    }
    await this.prisma.asset.delete({ where: { id } }); // movements cascade (FK CASCADE)
    this.unlinkPhoto(asset.photoStoredName); // the picture goes with the row
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_DELETED', module: 'ASSETS', recordId: id,
      oldValue: { assetCode: asset.assetCode, name: asset.name },
      severity: 'WARNING',
    });
    return { success: true };
  }

  // ---------- asset photo ----------

  /** The public shape of an asset: the on-disk file name never leaves the API. */
  private withPhoto<T extends { photoStoredName?: string | null; photoMime?: string | null; photoSize?: number | null; photoUpdatedAt?: Date | null }>(asset: T) {
    const { photoStoredName, photoMime, photoSize, photoUpdatedAt, ...rest } = asset;
    return {
      ...rest,
      photo: photoStoredName
        ? { mimeType: photoMime ?? null, size: photoSize ?? null, updatedAt: photoUpdatedAt ?? null }
        : null,
    };
  }

  /** Only the exact uuid + known extension this service writes may be opened —
   *  a tampered row can never point outside the photo directory. */
  private photoPath(storedName: string): string {
    if (!STORED_PHOTO_NAME.test(storedName)) throw new NotFoundException('No photo');
    return path.join(this.uploadRoot, PHOTO_DIR, storedName);
  }

  /** Best effort: a missing/orphaned file must never block the DB update. */
  private unlinkPhoto(storedName?: string | null) {
    if (!storedName) return;
    try {
      const file = this.photoPath(storedName);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      /* ignore — the row is the source of truth */
    }
  }

  /**
   * Upload or replace the asset's photo. Everything is checked BEFORE a byte is
   * written: size, and the real file signature (never the client's MIME type).
   * The file is renamed to a random uuid with an extension derived from those
   * bytes, so a crafted name can neither collide nor execute.
   */
  async setPhoto(assetId: string, file: Express.Multer.File | undefined, actor: Actor) {
    if (!file?.buffer?.length) throw new BadRequestException('No file provided');
    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { id: true, assetCode: true, photoStoredName: true },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    if (file.size > PHOTO_MAX_BYTES) throw new BadRequestException('Photo too large (max 5 MB)');
    if (file.size !== file.buffer.length) throw new BadRequestException('Upload was truncated — please try again');
    const kind = sniffImageType(file.buffer);
    if (!kind) throw new BadRequestException('Only JPEG, PNG or WebP images are allowed');

    await assertSafeUpload(file.buffer, kind.mime, {
      audit: this.audit,
      userId: actor.userId,
      username: actor.username,
      module: 'ASSETS',
      filename: file.originalname,
    });

    const dir = path.join(this.uploadRoot, PHOTO_DIR);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const storedName = `${crypto.randomUUID()}.${kind.ext}`;
    // EXIF/GPS never reaches the volume: a photo of a machine should not say
    // where and when it was taken.
    const stored = stripPhotoMetadata(file.buffer, kind.mime);
    fs.writeFileSync(path.join(dir, storedName), stored, { mode: 0o600 });

    let updated: { photoUpdatedAt: Date | null; photoMime: string | null; photoSize: number | null };
    try {
      updated = await this.prisma.asset.update({
        where: { id: assetId },
        data: { photoStoredName: storedName, photoMime: kind.mime, photoSize: stored.length, photoUpdatedAt: new Date() },
        select: { photoUpdatedAt: true, photoMime: true, photoSize: true },
      });
    } catch (e) {
      this.unlinkPhoto(storedName); // never leave an orphan when the row failed
      throw e;
    }
    this.unlinkPhoto(asset.photoStoredName); // replaced picture is gone for good

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: asset.photoStoredName ? 'ASSET_PHOTO_REPLACED' : 'ASSET_PHOTO_ADDED',
      module: 'ASSETS', recordId: assetId,
      newValue: { assetCode: asset.assetCode, mimeType: kind.mime, size: stored.length },
    });
    return {
      photo: { mimeType: updated.photoMime, size: updated.photoSize, updatedAt: updated.photoUpdatedAt },
    };
  }

  /** Path for the guarded photo route; 404 whenever there is nothing to show. */
  async photoFile(assetId: string) {
    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { id: true, assetCode: true, photoStoredName: true, photoMime: true },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    if (!asset.photoStoredName) throw new NotFoundException('This asset has no photo');
    const filePath = this.photoPath(asset.photoStoredName);
    if (!fs.existsSync(filePath)) throw new NotFoundException('This asset has no photo');
    return { asset, filePath, mimeType: asset.photoMime ?? 'application/octet-stream' };
  }

  async removePhoto(assetId: string, actor: Actor) {
    const asset = await this.prisma.asset.findUnique({
      where: { id: assetId },
      select: { id: true, assetCode: true, photoStoredName: true },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    if (!asset.photoStoredName) throw new NotFoundException('This asset has no photo');
    await this.prisma.asset.update({
      where: { id: assetId },
      data: { photoStoredName: null, photoMime: null, photoSize: null, photoUpdatedAt: null },
    });
    this.unlinkPhoto(asset.photoStoredName);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_PHOTO_REMOVED', module: 'ASSETS', recordId: assetId,
      oldValue: { assetCode: asset.assetCode }, severity: 'WARNING',
    });
    return { success: true };
  }

  /** §39 — register a fixed asset from a PO line: cost = accepted qty × unit
   *  price (falls back to the ordered qty before any GRN), purchase date =
   *  first GRN receipt. The PO line stores the back-reference; a second
   *  registration of the same line is refused. */
  async registerFromPoLine(poItemId: string, data: {
    name?: string; categoryId?: string; locationId?: string; serialNumber?: string;
    brand?: string; model?: string; custodian?: string; purchaseCost?: number;
    specs?: Record<string, string> | null;
    usefulLifeYears?: number | null; depreciationMethod?: string | null;
  }, actor: Actor) {
    const item = await this.prisma.purchaseOrderItem.findUnique({
      where: { id: poItemId },
      include: {
        purchaseOrder: { include: { goodsReceipts: { orderBy: { receivedAt: 'asc' } } } },
        grnItems: true,
      },
    });
    if (!item) throw new NotFoundException('PO line not found');
    if (item.inventoryItemId) {
      throw new ConflictException('This PO line received consumables into stock — stock items never map to an asset');
    }
    if (item.assetId) {
      throw new ConflictException(`PO line already registered asset ${item.assetId}`);
    }

    const accepted = item.grnItems.reduce((s, g) => s + g.acceptedQty, 0);
    const cost = data.purchaseCost ?? Number(item.unitPrice) * (accepted > 0 ? accepted : item.quantity);
    if (cost < 0) throw new BadRequestException('Purchase cost must be non-negative');
    this.assertAccounting(data.usefulLifeYears, data.depreciationMethod);
    await this.assertSerialFree(data.serialNumber, null);
    const poCategory = await this.assertRefs(data.categoryId, data.locationId);

    const asset = await this.prisma.asset.create({
      data: {
        assetCode: await this.nextAutoCode(poCategory?.name),
        name: data.name?.trim() || item.description,
        categoryId: data.categoryId || undefined,
        brand: data.brand?.trim() || undefined,
        model: data.model?.trim() || undefined,
        serialNumber: data.serialNumber?.trim() || undefined,
        serialNumberNormalized: this.serialKey(data.serialNumber) ?? undefined,
        custodian: data.custodian?.trim() || undefined,
        locationId: data.locationId || undefined,
        purchaseDate: item.purchaseOrder.goodsReceipts[0]?.receivedAt ?? new Date(),
        purchaseCost: cost,
        // provenance for every unit (multi-unit completion checks all of them)
        purchaseOrderItemId: poItemId,
        // F3: the PO's vendor is known here — stamp it like registerFromGrnLine
        // does, so a hand-registered unit cannot block completion on supplierId.
        // (purchaseOrder is fully included above, as the goodsReceipts use shows.)
        supplierId: item.purchaseOrder.supplierId ?? undefined,
        usefulLifeYears: data.usefulLifeYears ?? undefined,
        depreciationMethod: data.depreciationMethod?.trim() || undefined,
        specs: this.normalizeSpecs(poCategory?.specFields, data.specs) ?? undefined,
        description: `Registered from ${item.purchaseOrder.poNumber} (line: ${item.description})`,
      },
      include: { category: true, location: true },
    }).catch((e) => this.serialConflict(e, data.serialNumber));
    await this.prisma.purchaseOrderItem.update({ where: { id: poItemId }, data: { assetId: asset.id } });
    await this.prisma.assetMovement.create({
      data: {
        assetId: asset.id, type: 'REGISTER', toLocationId: asset.locationId,
        note: `Registered from ${item.purchaseOrder.poNumber}`, createdById: actor.userId,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_REGISTERED_FROM_PO', module: 'ASSETS', recordId: asset.id,
      newValue: { assetCode: asset.assetCode, poNumber: item.purchaseOrder.poNumber, poItemId, cost },
    });
    return asset;
  }

  /**
   * §39 — receiving registers the asset: one row per accepted unit of a
   * non-stock PO line, provenance in the description, cost = that line's unit
   * price, purchase date = the GRN date. Returns what it created so the
   * receiving screen can name the new codes.
   */
  async registerFromGrnLine(data: {
    poItemId: string;
    name: string;
    quantity: number;
    unitPrice: number;
    receivedAt: Date;
    locationId?: string;
    poNumber: string;
    grnNumber: string;
    supplierId?: string;
    custodian?: string;
  }, actor: Actor) {
    const quantity = Math.max(1, Math.floor(Number(data.quantity) || 1));
    const category = await this.assertRefs(undefined, data.locationId);
    const unitCost = round2(Math.max(0, Number(data.unitPrice) || 0));
    const created: { id: string; assetCode: string; name: string }[] = [];
    for (let i = 0; i < quantity; i++) {
      const asset = await this.prisma.asset.create({
        data: {
          assetCode: await this.nextAutoCode(category?.name),
          name: (data.name || 'Received asset').trim().slice(0, 160),
          locationId: data.locationId || undefined,
          // ND-6: supplier is known at receipt (the PO's vendor); useful life /
          // depreciation stay blank for the accounting step before completion.
          supplierId: data.supplierId || undefined,
          // provenance: every unit of a multi-unit line links back to it, so
          // PR completion can check accounting fields on ALL units (the PO
          // line's single assetId back-reference only ever held the first).
          purchaseOrderItemId: data.poItemId,
          custodian: data.custodian?.trim() || undefined,
          purchaseDate: data.receivedAt,
          purchaseCost: unitCost,
          description: `Received on ${data.grnNumber} from ${data.poNumber}${quantity > 1 ? ` (unit ${i + 1}/${quantity})` : ''}`,
        },
      });
      await this.prisma.assetMovement.create({
        data: {
          assetId: asset.id,
          type: 'REGISTER',
          toLocationId: asset.locationId,
          note: `Registered on receipt ${data.grnNumber}`,
          createdById: actor.userId,
        },
      });
      created.push({ id: asset.id, assetCode: asset.assetCode, name: asset.name });
    }
    // the PO line keeps a back-reference to the first unit registered from it
    const item = await this.prisma.purchaseOrderItem.findUnique({
      where: { id: data.poItemId },
      select: { assetId: true },
    });
    if (!item?.assetId && created[0]) {
      await this.prisma.purchaseOrderItem.update({ where: { id: data.poItemId }, data: { assetId: created[0].id } });
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_REGISTERED_ON_RECEIPT', module: 'ASSETS', recordId: created[0]?.id ?? data.poItemId,
      // poItemId in newValue is the heal key for pre-link units: completion
      // checks every unit, so it must find this row by the PO line as well.
      newValue: { poNumber: data.poNumber, grnNumber: data.grnNumber, poItemId: data.poItemId, codes: created.map((c) => c.assetCode), unitCost },
    });
    return created;
  }

  /**
   * P3-6 (Spec §17): record that GRN auto-register failed for one PO line so
   * PR completion can see it. The receipt stays; the retry reads the audit
   * row's assetErrors and registers the line by hand (which clears the block).
   * Best-effort: a bookkeeping failure must never fail the receipt itself.
   *
   * Review (2026-12-14): the recordId is ALWAYS the PO line id, never an
   * assetId. maybeCompletePr looks failures up by PO line id; the first
   * version stored `item.assetId ?? poItemId`, so a retry after a partial
   * register (assetId already set) hid the failure behind the asset id and
   * the block never cleared. The registered-asset check below then decides
   * "cleared" purely from whether the line now HAS an assetId.
   */
  async registrationFailure(poItemId: string, failedAt: Date, actor: Actor) {
    try {
      const item = await this.prisma.purchaseOrderItem.findUnique({
        where: { id: poItemId },
        select: { id: true },
      });
      if (!item) return;
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'ASSET_REGISTRATION_FAILED', module: 'ASSETS', recordId: poItemId,
        newValue: { poItemId, failedAt: failedAt.toISOString() },
      });
    } catch (e) {
      this.logger.warn(`registration failure record failed for PO line ${poItemId}: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** §41 asset register CSV — one row per asset incl. acquisition provenance. */
  async csv() {
    const rows = await this.prisma.asset.findMany({
      orderBy: { assetCode: 'asc' },
      include: {
        category: true, location: true, department: { select: { id: true, name: true } },
        poItems: { include: { purchaseOrder: { select: { poNumber: true } } } },
      },
    });
    const esc = (v: unknown) => {
      return csvCell(v);
    };
    const lines = ['Asset Code,Name,Category,Specifications,Brand,Model,Serial,Custodian,Location,Status,Purchase Date,Cost MMK,Acquired via,Condition,Invoice / PO ref,Residual value,Department,Ownership type,Disposal date,Disposal method,Disposal proceeds'];
    for (const a of rows) {
      lines.push([
        a.assetCode, a.name, a.category?.name ?? '', this.specsText(a.category?.specFields, a.specs),
        a.brand ?? '', a.model ?? '',
        a.serialNumber ?? '', a.custodian ?? '', a.location?.name ?? '', a.status,
        a.purchaseDate ? a.purchaseDate.toISOString().slice(0, 10) : '',
        a.purchaseCost != null ? a.purchaseCost.toFixed(2) : '',
        a.poItems.map((p) => p.purchaseOrder.poNumber).join('; '),
        a.condition ?? '',
        a.invoiceRef ?? '',
        a.residualValue != null ? a.residualValue.toFixed(2) : '',
        a.department?.name ?? '',
        a.ownershipType ?? '',
        a.disposalDate ? a.disposalDate.toISOString().slice(0, 10) : '',
        a.disposalMethod ?? '',
        a.disposalProceeds != null ? a.disposalProceeds.toFixed(2) : '',
      ].map(esc).join(','));
    }
    return lines.join('\n');
  }

  /**
   * §41 bulk import — CSV upload. One row per asset; the same rules as the New
   * asset form apply (category must exist, specs validated incl. required
   * fields, serial unique, asset codes auto-generated unless a unique manual
   * one is given, uppercase codes). `dryRun` validates only and writes nothing.
   * Invalid rows are reported (line + column + message) and skipped; valid
   * rows are created. Unknown spec columns are reported as warnings.
   */
  async importCsv(file: { buffer?: Buffer; originalname?: string } | undefined, opts: { dryRun?: boolean } = {}, actor: Actor) {
    if (!file?.buffer?.length) throw new BadRequestException('Upload a CSV file');
    await assertSafeUpload(file.buffer, 'text/csv', {
      audit: this.audit,
      userId: actor.userId,
      username: actor.username,
      module: 'ASSETS',
      filename: file.originalname,
    });
    let table: string[][];
    try {
      table = parseCsv(file.buffer.toString('utf8'));
    } catch (e) {
      throw new BadRequestException(`Could not read the CSV: ${e instanceof Error ? e.message : 'bad file'}`);
    }
    if (table.length < 2) throw new BadRequestException('The CSV needs a header row and at least one data row');
    const norm = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    const headers = table[0].map((h) => norm(h));
    const col = (name: string) => headers.indexOf(name);
    const CORE = [
      'name', 'assetcode', 'category', 'brand', 'model', 'serialnumber', 'custodian', 'location',
      'department', 'ownershiptype', 'purchasedate', 'purchasecost', 'residualvalue', 'usefullifeyears', 'depreciationmethod', 'warrantyuntil',
      'status', 'description', 'condition', 'invoiceref', 'disposaldate', 'disposalmethod', 'disposalproceeds',
    ];
    const [categories, locations, custodians, departments, users] = await Promise.all([
      this.prisma.assetCategory.findMany(),
      this.prisma.location.findMany(),
      this.prisma.custodian.findMany(),
      this.prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
      this.prisma.user.findMany({ where: { status: UserStatus.ACTIVE }, select: { fullName: true } }),
    ]);
    // spec headers any category knows (by key or label) — the rest is a warning
    const specHeaderIds = new Set<string>();
    for (const c of categories) {
      const defs = Array.isArray(c.specFields) ? (c.specFields as unknown as SpecField[]) : [];
      for (const f of defs) {
        if (f?.key) specHeaderIds.add(norm(f.key));
        if (f?.label) specHeaderIds.add(norm(f.label));
      }
    }
    const warnings: string[] = [];
    headers.forEach((h, i) => {
      if (!h) return;
      if (CORE.includes(h) || specHeaderIds.has(h)) return;
      warnings.push(`Column "${table[0][i].trim()}" is not a known asset field or spec — ignored`);
    });

    const errors: Array<{ row: number; column?: string; message: string }> = [];
    const seenCodes = new Set<string>();
    const seenSerials = new Set<string>();
    let valid = 0;
    let imported = 0;
    let failedRows = 0;
    const dryRun = opts.dryRun === true;

    for (let r = 1; r < table.length; r++) {
      const row = table[r];
      const line = r + 1; // spreadsheet line number (header = 1)
      const cell = (name: string) => {
        const i = col(name);
        return i >= 0 ? (row[i] ?? '').trim() : '';
      };
      const rowErrors: Array<{ column?: string; message: string }> = [];
      const name = cell('name');
      if (!name) rowErrors.push({ column: 'name', message: 'Name is required' });

      let category: { id: string; name: string; specFields?: unknown } | null = null;
      const catName = cell('category');
      if (catName) {
        category = categories.find((c) => c.name.trim().toLowerCase() === catName.toLowerCase()) ?? null;
        if (!category) rowErrors.push({ column: 'category', message: `Unknown category "${catName}"` });
      }
      let locationId: string | undefined;
      const locName = cell('location');
      if (locName) {
        const loc = locations.find((l) => l.name.trim().toLowerCase() === locName.toLowerCase());
        if (!loc) rowErrors.push({ column: 'location', message: `Unknown location "${locName}"` });
        else locationId = loc.id;
      }
      let departmentId: string | undefined;
      const deptName = cell('department');
      if (deptName) {
        const dept = departments.find((d) => d.name.trim().toLowerCase() === deptName.toLowerCase());
        if (!dept) rowErrors.push({ column: 'department', message: `Unknown department "${deptName}"` });
        else departmentId = dept.id;
      }
      // P12 — custodian must be in the master list, an active department, or an
      // active AMS employee account (the matched spelling is kept)
      let custodianName: string | undefined;
      const custName = cell('custodian');
      if (custName) {
        const cust = custodians.find((c) => c.name.trim().toLowerCase() === custName.toLowerCase());
        const dept = departments.find((d) => d.name.trim().toLowerCase() === custName.toLowerCase());
        const user = users.find((u) => u.fullName.trim().toLowerCase() === custName.toLowerCase());
        if (cust) custodianName = cust.name;
        else if (dept) custodianName = dept.name;
        else if (user) custodianName = user.fullName;
        else rowErrors.push({ column: 'custodian', message: `Unknown custodian "${custName}"` });
      }

      const codeRaw = cell('assetcode');
      const assetCode = codeRaw ? codeRaw.toUpperCase() : '';
      if (assetCode && seenCodes.has(assetCode)) {
        rowErrors.push({ column: 'assetCode', message: `Duplicate asset code "${assetCode}" in this file` });
      }

      const serialNumber = cell('serialnumber');
      const serialKey = serialNumber.toUpperCase();
      if (serialKey && seenSerials.has(serialKey)) {
        rowErrors.push({ column: 'serialNumber', message: `Duplicate serial "${serialNumber}" in this file` });
      }

      // specs: columns that match this category's field key or label
      const defs = category && Array.isArray(category.specFields) ? (category.specFields as unknown as SpecField[]) : [];
      const specs: Record<string, string> = {};
      for (const f of defs) {
        if (!f?.key) continue;
        const i = headers.findIndex((h) => h && (h === norm(f.key) || (f.label && h === norm(f.label))));
        if (i < 0) continue;
        const v = (row[i] ?? '').trim();
        if (v) specs[f.key] = v;
      }

      const statusRaw = cell('status').toUpperCase();
      if (statusRaw && statusRaw !== 'ACTIVE') {
        rowErrors.push({ column: 'status', message: 'CSV import creates ACTIVE assets only' });
      }

      const purchaseCostRaw = cell('purchasecost');
      let purchaseCost: number | undefined;
      if (purchaseCostRaw) {
        purchaseCost = Number(purchaseCostRaw.replace(/,/g, ''));
        if (!Number.isFinite(purchaseCost) || purchaseCost < 0) {
          rowErrors.push({ column: 'purchaseCost', message: 'Purchase cost must be a non-negative number' });
        }
      }
      const lifeRaw = cell('usefullifeyears');
      let usefulLifeYears: number | undefined;
      if (lifeRaw) {
        usefulLifeYears = Number(lifeRaw);
        if (!Number.isInteger(usefulLifeYears) || usefulLifeYears < 1 || usefulLifeYears > 100) {
          rowErrors.push({ column: 'usefulLifeYears', message: 'Useful life must be a whole number of years between 1 and 100' });
        }
      }
      const purchaseDate = cell('purchasedate');
      if (purchaseDate && Number.isNaN(new Date(purchaseDate).getTime())) {
        rowErrors.push({ column: 'purchaseDate', message: 'Purchase date must be a valid date (YYYY-MM-DD)' });
      }
      const warrantyUntil = cell('warrantyuntil');
      if (warrantyUntil && Number.isNaN(new Date(warrantyUntil).getTime())) {
        rowErrors.push({ column: 'warrantyUntil', message: 'Warranty date must be a valid date (YYYY-MM-DD)' });
      }
      const residualRaw = cell('residualvalue');
      let residualValue: number | undefined;
      if (residualRaw !== '') {
        residualValue = Number(residualRaw.replace(/,/g, ''));
        if (!Number.isFinite(residualValue) || residualValue < 0) {
          rowErrors.push({ column: 'residualValue', message: 'Residual value must be a non-negative number' });
        } else if (purchaseCost != null && residualValue > purchaseCost) {
          rowErrors.push({ column: 'residualValue', message: 'Residual value cannot exceed purchase cost' });
        }
      }
      const conditionRaw = cell('condition').toUpperCase();
      if (conditionRaw && !ASSET_CONDITIONS.includes(conditionRaw as never)) {
        rowErrors.push({ column: 'condition', message: `Condition must be one of ${ASSET_CONDITIONS.join(', ')}` });
      }
      const ownershipRaw = cell('ownershiptype').toUpperCase();
      if (ownershipRaw && !OWNERSHIP_TYPES.includes(ownershipRaw as never)) {
        rowErrors.push({ column: 'ownershipType', message: `Ownership type must be one of ${OWNERSHIP_TYPES.join(', ')}` });
      }
      const disposalDate = cell('disposaldate');
      if (disposalDate && Number.isNaN(new Date(disposalDate).getTime())) {
        rowErrors.push({ column: 'disposalDate', message: 'Disposal date must be a valid date (YYYY-MM-DD)' });
      }
      const disposalMethodRaw = cell('disposalmethod').toUpperCase();
      if (disposalMethodRaw && !DISPOSAL_METHODS.includes(disposalMethodRaw as never)) {
        rowErrors.push({ column: 'disposalMethod', message: `Disposal method must be one of ${DISPOSAL_METHODS.join(', ')}` });
      }
      const disposalProceedsRaw = cell('disposalproceeds');
      let disposalProceeds: number | undefined;
      if (disposalProceedsRaw !== '') {
        disposalProceeds = Number(disposalProceedsRaw.replace(/,/g, ''));
        if (!Number.isFinite(disposalProceeds) || disposalProceeds < 0) {
          rowErrors.push({ column: 'disposalProceeds', message: 'Disposal proceeds must be a non-negative number' });
        }
      }

      // specs validation (select options, numbers, required fields)
      if (!rowErrors.length && category) {
        try {
          this.normalizeSpecs(category.specFields, specs, true);
        } catch (e) {
          rowErrors.push({ message: e instanceof Error ? e.message : 'Invalid specifications' });
        }
      }

      if (rowErrors.length) {
        failedRows++;
        for (const e of rowErrors) errors.push({ row: line, ...e });
        continue;
      }

      const depreciationMethod = cell('depreciationmethod') || undefined;
      const dto = {
        name, assetCode: assetCode || undefined, categoryId: category?.id,
        brand: cell('brand') || undefined, model: cell('model') || undefined,
        serialNumber: serialNumber || undefined, custodian: custodianName,
        locationId,
        departmentId,
        ownershipType: ownershipRaw || undefined,
        purchaseDate: purchaseDate || undefined,
        warrantyUntil: warrantyUntil || undefined,
        purchaseCost,
        residualValue,
        condition: conditionRaw || undefined,
        invoiceRef: cell('invoiceref') || undefined,
        disposalDate: disposalDate || undefined,
        disposalMethod: disposalMethodRaw || undefined,
        disposalProceeds,
        usefulLifeYears,
        depreciationMethod,
        description: cell('description') || undefined,
        specs: Object.keys(specs).length ? specs : undefined,
      };

      if (dryRun) {
        // same uniqueness checks the write path makes, against the DB and this file
        try {
          if (assetCode) {
            const taken = await this.prisma.asset.findUnique({ where: { assetCode } });
            if (taken) throw new ConflictException(`Asset code "${assetCode}" already exists`);
          }
          await this.assertSerialFree(serialNumber, null);
          this.assertAccounting(usefulLifeYears, depreciationMethod);
        } catch (e) {
          failedRows++;
          errors.push({ row: line, message: e instanceof Error ? e.message : String(e) });
          continue;
        }
        valid++;
        if (assetCode) seenCodes.add(assetCode);
        if (serialKey) seenSerials.add(serialKey);
        continue;
      }

      try {
        await this.create(dto, actor);
        imported++;
        valid++;
        if (assetCode) seenCodes.add(assetCode);
        if (serialKey) seenSerials.add(serialKey);
      } catch (e) {
        failedRows++;
        errors.push({ row: line, message: e instanceof Error ? e.message : String(e) });
      }
    }

    if (!dryRun && imported > 0) {
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'ASSET_IMPORTED', module: 'ASSETS',
        newValue: { imported, total: table.length - 1, failed: failedRows, filename: file.originalname ?? null },
      });
    }
    return {
      dryRun,
      total: table.length - 1,
      valid,
      imported,
      failed: failedRows,
      errors: errors.slice(0, 200),
      warnings,
    };
  }

  /** "Connection: Network (LAN); Color: Mono" — labels from the category so the
   *  sheet reads without a key, in the order the category defines. */
  private specsText(fields: unknown, specs: unknown): string {
    const defs = Array.isArray(fields) ? (fields as SpecField[]) : [];
    const values = (specs && typeof specs === 'object' && !Array.isArray(specs) ? specs : {}) as Record<string, string>;
    return defs
      .filter((f) => f?.key && values[f.key])
      .map((f) => `${f.label}: ${values[f.key]}`)
      .join('; ');
  }

  private async move(assetId: string, type: string, fromLocationId: string | null, toLocationId: string | null, note: string | undefined, actor: Actor,
    custody: { fromCustodian?: string | null; toCustodian?: string | null } = {}) {
    await this.prisma.assetMovement.create({
      data: {
        assetId, type, fromLocationId: fromLocationId || undefined, toLocationId: toLocationId || undefined,
        note, createdById: actor.userId,
        fromCustodian: custody.fromCustodian ?? undefined,
        toCustodian: custody.toCustodian ?? undefined,
      },
    });
  }

  /** P3-3 serial rule: a non-blank serial belongs to one asset only.
   *  Blank serials stay allowed (GRN lines register before the tag is read). */
  /** Test-21 race-proof keying: ONE normalized key shared by every serial write
   *  and by the unique index (`assets_serial_key_idx` on upper(trim(...))).
   *  Two creates at the same moment cannot both win — the loser hits P2002 and
   *  `serialConflict()` answers with the same 409 as the up-front check. */
  private serialKey(serialNumber: string | null | undefined): string | null {
    const s = serialNumber?.trim();
    return s ? s.toUpperCase() : null;
  }

  /** Translate a serial unique-index rejection (P2002 on the serial index)
   *  into the same 409 the up-front check throws; anything else rethrows. */
  private serialConflict(e: unknown, serialNumber: string | null | undefined): never {
    const fields = (e as any)?.meta?.target;
    const named = Array.isArray(fields) ? fields.join(',') : String(fields ?? '');
    const isSerialField = named === 'serialNumberNormalized';
    const isIndexError =
      e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002' && isSerialField;
    if (isIndexError) {
      throw new ConflictException(`Serial number "${serialNumber!.trim()}" already exists`);
    }
    throw e;
  }

  private async assertSerialFree(serialNumber: string | null | undefined, excludeId: string | null) {
    const serial = serialNumber?.trim();
    if (!serial) return;
    const taken = await this.prisma.asset.findFirst({
      where: {
        serialNumber: { equals: serial, mode: 'insensitive' },
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
      select: { id: true, assetCode: true },
    });
    if (taken) {
      throw new ConflictException(`Serial number "${serial}" already exists on asset ${taken.assetCode}`);
    }
  }

  private async assertSupplier(supplierId?: string) {
    if (!supplierId) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(supplierId)) {
      throw new BadRequestException('Unknown supplier');
    }
    const supplier = await this.prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw new BadRequestException('Unknown supplier');
  }

  private assertAccounting(usefulLifeYears: number | null | undefined, depreciationMethod: string | null | undefined) {
    if (usefulLifeYears !== undefined && usefulLifeYears !== null) {
      if (!Number.isInteger(usefulLifeYears) || usefulLifeYears < 1 || usefulLifeYears > 100) {
        throw new BadRequestException('Useful life must be a whole number of years between 1 and 100');
      }
    }
    if (depreciationMethod !== undefined && depreciationMethod !== null && depreciationMethod.trim().length > 60) {
      throw new BadRequestException('Depreciation method is too long (max 60 characters)');
    }
  }

  /** Validates the optional category/location/department links and returns the
   *  category row (callers need its name to build a category-scoped asset code). */
  private async assertRefs(categoryId?: string, locationId?: string, departmentId?: string): Promise<{ name: string; specFields?: unknown } | null> {
    let category: { name: string; specFields?: unknown } | null = null;
    if (categoryId) {
      category = await this.prisma.assetCategory.findUnique({ where: { id: categoryId } });
      if (!category) throw new BadRequestException('Unknown asset category');
    }
    if (locationId) {
      const loc = await this.prisma.location.findUnique({ where: { id: locationId } });
      if (!loc) throw new BadRequestException('Unknown location');
    }
    if (departmentId) {
      const dept = await this.prisma.department.findUnique({ where: { id: departmentId } });
      if (!dept) throw new BadRequestException('Unknown department');
    }
    return category;
  }

  // ---------- category specification fields ----------

  /** Replace a category's specification field definitions (Asset Setup tab).
   *  Empty input clears them; existing asset values are kept as-is — they are
   *  only pruned when that asset is next saved with its (new) field list. */
  async setCategorySpecFields(id: string, input: unknown, actor: Actor) {
    const prev = await this.prisma.assetCategory.findUnique({ where: { id } });
    if (!prev) throw new NotFoundException('Asset category not found');
    const fields = this.normalizeSpecFields(input);
    const row = await this.prisma.assetCategory.update({
      where: { id },
      data: { specFields: fields.length ? (fields as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ASSET_CATEGORY_SPECS_UPDATED', module: 'ASSETS', recordId: id,
      oldValue: { name: prev.name, specFields: prev.specFields },
      newValue: { name: row.name, specFields: row.specFields },
    });
    const { total } = await this.setupUsage('categories', row);
    return { ...row, usage: total };
  }

  /** Validate + normalise the field list a category defines. Keys stay stable:
   *  a field keeps the key it was saved with, so existing values survive a
   *  label edit; a brand-new field derives its key from the label. */
  private normalizeSpecFields(input: unknown): SpecField[] {
    if (!Array.isArray(input)) throw new BadRequestException('Specification fields must be a list');
    if (input.length > MAX_SPEC_FIELDS) {
      throw new BadRequestException(`At most ${MAX_SPEC_FIELDS} specification fields per category`);
    }
    const out: SpecField[] = [];
    const seen = new Set<string>();
    // Two fields with the same label would show up as two identical questions
    // in the asset form (and read the same in the CSV), so labels stay unique.
    const seenLabels = new Set<string>();
    for (const raw of input) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new BadRequestException('Each specification field must be an object');
      }
      const src = raw as Record<string, unknown>;
      const label = String(src.label ?? '').trim();
      if (!label) throw new BadRequestException('Every specification field needs a label');
      if (label.length > 60) throw new BadRequestException(`Field label "${label}" is too long (max 60)`);
      const labelId = label.toLowerCase();
      if (seenLabels.has(labelId)) {
        throw new BadRequestException(`Duplicate field label "${label}" — every field needs its own name`);
      }
      seenLabels.add(labelId);
      const type = String(src.type ?? 'text') as SpecField['type'];
      if (!(SPEC_TYPES as readonly string[]).includes(type)) {
        throw new BadRequestException(`Unknown field type "${type}"`);
      }
      const base = String(src.key ?? '').trim() ? specKeyFrom(String(src.key)) : specKeyFrom(label);
      let key = base;
      for (let n = 2; seen.has(key); n++) key = `${base}_${n}`;
      seen.add(key);
      const field: SpecField = { key, label, type };
      if (src.required === true) field.required = true;
      if (type === 'select') {
        // De-dupe case-insensitively — typing "USB, usb" must not create two
        // identical <option>s — and keep the order the admin typed.
        const options: string[] = [];
        const seenOptions = new Set<string>();
        for (const rawOption of Array.isArray(src.options) ? src.options : []) {
          const option = String(rawOption ?? '').trim();
          if (!option) continue;
          if (option.length > MAX_SPEC_VALUE) {
            throw new BadRequestException(`Option "${option.slice(0, 30)}…" is too long (max ${MAX_SPEC_VALUE})`);
          }
          const optionId = option.toLowerCase();
          if (seenOptions.has(optionId)) continue;
          seenOptions.add(optionId);
          options.push(option);
        }
        if (!options.length) throw new BadRequestException(`Field "${label}" needs at least one option`);
        if (options.length > MAX_SPEC_FIELDS) {
          throw new BadRequestException(`Field "${label}" has too many options (max ${MAX_SPEC_FIELDS})`);
        }
        field.options = options;
      }
      out.push(field);
    }
    return out;
  }

  /** Keep only the values whose key the category defines, trimmed; blanks and
   *  an empty result are stored as NULL so "not filled in" stays visible.
   *  With enforceRequired, a field the category marks required must have a
   *  value (the review list keeps showing assets saved before that flag). */
  private normalizeSpecs(fields: unknown, input: unknown, enforceRequired = false): Record<string, string> | null {
    const defs = Array.isArray(fields) ? (fields as SpecField[]) : [];
    const isObj = !!input && typeof input === 'object' && !Array.isArray(input);
    if (!isObj && !enforceRequired) return null;
    const out: Record<string, string> = {};
    for (const f of defs) {
      if (!f?.key) continue;
      const raw = isObj ? (input as Record<string, unknown>)[f.key] : undefined;
      if (raw === undefined || raw === null) continue;
      // A nested object/array is not a specification answer — String() would
      // have stored "[object Object]" in the register.
      if (typeof raw === 'object') {
        throw new BadRequestException(`"${f.label}" must be a single value`);
      }
      const value = String(raw).trim();
      if (!value) continue;
      if (value.length > MAX_SPEC_VALUE) {
        throw new BadRequestException(`"${f.label}" is too long (max ${MAX_SPEC_VALUE} characters)`);
      }
      if (f.type === 'number') {
        // "1,200" is how this office types amounts — accept it, store the number
        const n = Number(value.replace(/,/g, ''));
        if (!Number.isFinite(n)) throw new BadRequestException(`"${f.label}" must be a number`);
        out[f.key] = String(n);
        continue;
      }
      if (f.type === 'select') {
        const allowed = f.options ?? [];
        const match = allowed.find((o) => o.toLowerCase() === value.toLowerCase());
        if (!match) {
          throw new BadRequestException(`"${f.label}" must be one of: ${allowed.join(', ')}`);
        }
        out[f.key] = match;
        continue;
      }
      out[f.key] = value;
    }
    if (enforceRequired) {
      const missing = defs.filter((f) => f?.required && f?.key && !out[f.key]).map((f) => f.label || f.key);
      if (missing.length) {
        throw new BadRequestException(`Required specification field(s) missing: ${missing.join(', ')}`);
      }
    }
    return Object.keys(out).length ? out : null;
  }

  /**
   * Auto codes are scoped to the asset's category: "IT Equipment" → AST-ITE-2611-0001
   * instead of the generic AST-2611-0001, so codes sort and read by type.
   * The year is two digits (YYMM, e.g. 2611) — short enough to read, still
   * ordered by month. Only the stamp follows the month: the running number is
   * one global counter that never restarts (NumberingService.nextAssetCode).
   * A Latin-free (Burmese) name or no category keeps the plain AST- prefix.
   */
  private autoPrefix(categoryName?: string | null): string {
    const seg = this.categorySegment(categoryName);
    return seg ? `AST-${seg}` : 'AST';
  }

  /** The Category_Code printed between AST and the stamp: fixed for the names in
   *  CATEGORY_CODES (Printer / Copier → PRI), otherwise the first three A-Z/0-9
   *  characters of the category name uppercased. */
  private categorySegment(categoryName?: string | null): string {
    const name = categoryName ?? '';
    const fixed = CATEGORY_CODES[name.toLowerCase().replace(/[^a-z0-9]/g, '')];
    return fixed ?? name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  }

  /** The sequence only knows its own rows: a hand-typed code can already occupy
   *  the slot it is about to hand out, so retry until a free code comes back. */
  private async nextAutoCode(categoryName?: string | null): Promise<string> {
    const prefix = this.autoPrefix(categoryName);
    for (let i = 0; i < 10; i++) {
      const code = await this.numbering.nextAssetCode(prefix);
      const taken = await this.prisma.asset.findUnique({ where: { assetCode: code } });
      if (!taken) return code;
    }
    throw new ConflictException('Could not allocate a free asset code — please enter one manually');
  }

  // ---------- Asset Setup master data: categories / locations / custodians ----------

  /** Active org departments offered as custodians (e.g. a department-owned TV). */
  listCustodianDepartments() {
    return this.prisma.department.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
  }

  /** Rows used by the Asset Setup (New) tab. The usage count is what blocks a
   *  delete, so it is computed the same way in list and remove. */
  async listSetup(kind: SetupKind) {
    const rows: any[] = await this.setupModel(kind).findMany({ orderBy: { name: 'asc' } });
    const out = [] as Array<Record<string, unknown>>;
    for (const row of rows) {
      const { total } = await this.setupUsage(kind, row);
      out.push({ ...row, usage: total });
    }
    return out;
  }

  async createSetup(kind: SetupKind, data: { name: string }, actor: Actor) {
    const name = data.name?.trim();
    if (!name) throw new BadRequestException('Name is required');
    const taken = await this.setupModel(kind).findUnique({ where: { name } });
    if (taken) throw new ConflictException(`${SETUP_LABEL[kind]} "${name}" already exists`);
    const row = await this.setupModel(kind).create({ data: { name } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: `${SETUP_AUDIT[kind]}_CREATED`, module: 'ASSETS', recordId: row.id,
      newValue: { name },
    });
    return { ...row, usage: 0 };
  }

  async updateSetup(kind: SetupKind, id: string, data: { name: string }, actor: Actor) {
    const prev = await this.setupModel(kind).findUnique({ where: { id } });
    if (!prev) throw new NotFoundException(`${SETUP_LABEL[kind]} not found`);
    const name = data.name?.trim();
    if (!name) throw new BadRequestException('Name is required');
    if (name !== prev.name) {
      const taken = await this.setupModel(kind).findUnique({ where: { name } });
      if (taken) throw new ConflictException(`${SETUP_LABEL[kind]} "${name}" already exists`);
    }
    const row = await this.setupModel(kind).update({ where: { id }, data: { name } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: `${SETUP_AUDIT[kind]}_UPDATED`, module: 'ASSETS', recordId: id,
      oldValue: { name: prev.name }, newValue: { name },
    });
    const { total } = await this.setupUsage(kind, row);
    return { ...row, usage: total };
  }

  async removeSetup(kind: SetupKind, id: string, actor: Actor) {
    const prev = await this.setupModel(kind).findUnique({ where: { id } });
    if (!prev) throw new NotFoundException(`${SETUP_LABEL[kind]} not found`);
    const { total, parts } = await this.setupUsage(kind, prev);
    if (total > 0) {
      throw new ConflictException(
        `${SETUP_LABEL[kind]} "${prev.name}" is still used by ${parts.join(', ')} — reassign or clear those first`,
      );
    }
    await this.setupModel(kind).delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: `${SETUP_AUDIT[kind]}_DELETED`, module: 'ASSETS', severity: 'WARNING',
      recordId: id, oldValue: { name: prev.name },
    });
    return { success: true };
  }

  private setupModel(kind: SetupKind): any {
    return kind === 'categories' ? this.prisma.assetCategory
      : kind === 'locations' ? this.prisma.location
      : this.prisma.custodian;
  }

  /**
   * Referencing records that block a delete. Categories/locations are FKs with
   * ON DELETE SET NULL (deleting would silently rewrite asset rows and movement /
   * receipt history), and a custodian name is snapshotted onto assets the same way,
   * so all three are refused while still in use.
   */
  private async setupUsage(kind: SetupKind, row: { id: string; name: string }): Promise<{ total: number; parts: string[] }> {
    const label = (n: number, s: string) => (n ? [`${n} ${s}${n === 1 ? '' : 's'}`] : []);
    if (kind === 'categories') {
      const n = await this.prisma.asset.count({ where: { categoryId: row.id } });
      return { total: n, parts: label(n, 'asset') };
    }
    if (kind === 'custodians') {
      const n = await this.prisma.asset.count({ where: { custodian: row.name } });
      return { total: n, parts: label(n, 'asset') };
    }
    const [assets, receipts, from, to] = await Promise.all([
      this.prisma.asset.count({ where: { locationId: row.id } }),
      this.prisma.goodsReceipt.count({ where: { locationId: row.id } }),
      this.prisma.assetMovement.count({ where: { fromLocationId: row.id } }),
      this.prisma.assetMovement.count({ where: { toLocationId: row.id } }),
    ]);
    return {
      total: assets + receipts + from + to,
      parts: [...label(assets, 'asset'), ...label(receipts, 'goods receipt'),
        ...label(from + to, 'movement record')],
    };
  }
}
