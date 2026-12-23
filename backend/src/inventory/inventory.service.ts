import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ItemCategory, Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.module';
import { NumberingService } from '../numbering/numbering.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ProcurementSettingsService, storeNameOrDefault } from '../procurement/procurement-settings.service';
import { AuditService } from '../audit/audit.service';
import { WorkflowService } from '../workflow/workflow.service';
import { PermissionsService } from '../auth/permissions.service';
import { Actor } from '../org/org.service';
import { sniffAnyImage } from '../util/image-sniff';
import { stripPhotoMetadata } from '../assets/photo-metadata';
import { assertSafeUpload } from '../util/upload-security';
import { csvCell } from '../util/csv';

import { fillTemplate } from '../settings/odo-reject-templates';
import { resolveDriverTemplates } from '../settings/driver-templates';
const DOC_PREFIX = 'OSR';

/**
 * The OSR → PR → PO → GRN chain attached to a supply request. One shape, so the
 * detail, employee and Administration read paths cannot drift apart.
 */
const SUPPLY_CHAIN_SELECT = {
  request: { select: { id: true, docNumber: true, status: true } },
  purchaseOrders: {
    select: {
      poNumber: true,
      status: true,
      supplier: { select: { name: true } },
      goodsReceipts: { select: { grnNumber: true, receivedAt: true } },
    },
  },
} satisfies Prisma.PurchaseRequestSelect;

@Injectable()
export class InventoryService {
  // P3-7 (ND-6): the pickup notices name the one configured store. Read it
  // FRESH on every notice — an earlier version cached the first read for the
  // process lifetime, so a store-name change only appeared after a restart.
  // Best-effort text: a failed read falls back to the default store name.
  private async storeName(): Promise<string> {
    try {
      return storeNameOrDefault((await this.procurementSettings.get()).storeName);
    } catch {
      return storeNameOrDefault(null);
    }
  }
  constructor(
    private prisma: PrismaService,
    private numbering: NumberingService,
    private notifications: NotificationsService,
    private audit: AuditService,
    private workflow: WorkflowService,
    private permissions: PermissionsService,
    // P3-7 (ND-6): the one named store the pickup notices point to.
    private procurementSettings: ProcurementSettingsService,
  ) {}

  // ---------- items master ----------

  /** The lines every reservation read counts: still owed to an approved request. */
  private reservationWhere(extra: Prisma.SupplyRequestLineWhereInput = {}): Prisma.SupplyRequestLineWhereInput {
    return {
      status: { in: ['PENDING', 'OUT_OF_STOCK'] },
      supplyRequest: {
        status: { in: ['PENDING', 'PURCHASING', 'READY_FOR_PICKUP', 'PARTIAL'] },
        request: { status: { in: ['APPROVED', 'COMPLETED'] } },
      },
      ...extra,
    };
  }

  /**
   * Quantity already promised per item. It is still on the shelf, but it is not
   * free to give out: the store has to keep it for that collection.
   * `excludeSupplyRequestId` drops one request's own promise, so that request
   * does not see itself as the reason it cannot be issued.
   */
  private async reservedByItem(itemIds?: string[], excludeSupplyRequestId?: string): Promise<Map<string, number>> {
    const rows = await this.prisma.supplyRequestLine.groupBy({
      by: ['itemId'],
      where: this.reservationWhere({
        ...(itemIds ? { itemId: { in: itemIds } } : {}),
        ...(excludeSupplyRequestId ? { supplyRequestId: { not: excludeSupplyRequestId } } : {}),
      }),
      _sum: { quantity: true },
    });
    return new Map(rows.map((r) => [r.itemId, r._sum.quantity ?? 0]));
  }

  /**
   * Items master for the catalog and management view: shelf balance, the
   * quantity already promised to approved requests, what is actually free, and
   * the low/out flags the badges read.
   */
  async itemsWithAlerts() {
    const [items, reserved] = await Promise.all([
      this.prisma.inventoryItem.findMany({ orderBy: { code: 'asc' } }),
      this.reservedByItem(),
    ]);
    return items.map((i) => {
      const held = reserved.get(i.id) ?? 0;
      return {
        ...i,
        reserved: held,
        available: Math.max(0, i.balance - held),
        // low = what is free, not what is on the shelf; out stays physical
        low: Math.max(0, i.balance - held) <= i.minStock,
        out: i.balance <= 0,
      };
    });
  }

  private nextItemCode(): Promise<string> {
    // atomic sequence (row-locked upsert) — safe under concurrent creates;
    // seeds itself from the highest existing ITM-#### on first use
    return this.numbering.nextStable('ITM');
  }

  async createItem(data: { name: string; category?: string; unit?: string; balance?: number; minStock?: number; reorderLevel?: number; description?: string }, actor: Actor) {
    const item = await this.prisma.inventoryItem.create({
      data: {
        code: await this.nextItemCode(),
        name: data.name.trim(),
        category: (data.category || 'STATIONERY') as ItemCategory,
        unit: data.unit?.trim() || 'pcs',
        // opening balance is recorded as a PURCHASE transaction so the ledger stays complete
        balance: 0,
        minStock: data.minStock ?? 0,
        reorderLevel: data.reorderLevel ?? null,
        description: data.description,
      },
    });
    if (data.balance && data.balance > 0) {
      await this.applyTransaction(item.id, 'PURCHASE', data.balance, `Opening stock for ${item.code}`, undefined, actor);
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVENTORY_ITEM_CREATED', module: 'INVENTORY', recordId: item.id,
      newValue: { code: item.code, name: item.name, unit: item.unit, openingBalance: data.balance ?? 0 },
    });
    return item;
  }

  async updateItem(id: string, data: { name?: string; category?: string; unit?: string; minStock?: number; reorderLevel?: number | null; description?: string; isActive?: boolean }, actor: Actor) {
    const item = await this.prisma.inventoryItem.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Item not found');
    // balance is never edited here — only via PURCHASE/ISSUE/RETURN/ADJUSTMENT transactions
    const updated = await this.prisma.inventoryItem.update({
      where: { id },
      data: {
        name: data.name?.trim(),
        category: data.category as ItemCategory | undefined,
        unit: data.unit?.trim(),
        minStock: data.minStock,
        reorderLevel: data.reorderLevel,
        description: data.description,
        isActive: data.isActive,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVENTORY_ITEM_UPDATED', module: 'INVENTORY', recordId: id,
      oldValue: { name: item.name, category: item.category, unit: item.unit, minStock: item.minStock, reorderLevel: item.reorderLevel, isActive: item.isActive },
      newValue: data,
    });
    return updated;
  }

  /** Delete only when the item has no transaction history — otherwise deactivate. */
  // ---------- item images ----------

  private uploadRoot = process.env.UPLOAD_PATH || '/app/uploads';
  private static IMAGE_MIME: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  };

  /** Store an uploaded photo for an item (replaces any previous photo). */
  async setImage(id: string, file: Express.Multer.File | undefined, actor: Actor) {
    if (!file || !file.buffer?.length) throw new BadRequestException('No image provided');
    const ext = path.extname(file.originalname || '').toLowerCase().slice(0, 6) || '.png';
    if (!InventoryService.IMAGE_MIME[ext]) throw new BadRequestException(`Not an image: ${ext}`);
    if (file.size > 5 * 1024 * 1024) throw new BadRequestException('Image too large (max 5 MB)');
    // trust the bytes, not the file name: a renamed HTML/PHP file is refused
    const sniffed = sniffAnyImage(file.buffer);
    if (!sniffed) throw new BadRequestException('Only JPEG, PNG, GIF or WebP images are allowed');
    const item = await this.prisma.inventoryItem.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Item not found');

    await assertSafeUpload(file.buffer, sniffed, {
      audit: this.audit,
      userId: actor.userId,
      username: actor.username,
      module: 'INVENTORY',
      filename: file.originalname,
    });

    const storedBuffer = stripPhotoMetadata(file.buffer, sniffed);
    if (!fs.existsSync(this.uploadRoot)) fs.mkdirSync(this.uploadRoot, { recursive: true });
    const byMime = Object.entries(InventoryService.IMAGE_MIME).find(([, mime]) => mime === sniffed);
    const storedName = `item-${crypto.randomUUID()}${byMime?.[0] ?? '.png'}`;
    fs.writeFileSync(path.join(this.uploadRoot, storedName), storedBuffer, { mode: 0o600 });

    const old = item.imageStoredName;
    const updated = await this.prisma.inventoryItem.update({ where: { id }, data: { imageStoredName: storedName } });
    if (old && old !== storedName) {
      const oldPath = path.join(this.uploadRoot, old);
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVENTORY_ITEM_IMAGE_SET', module: 'INVENTORY', recordId: id,
      newValue: { code: item.code, name: item.name },
    });
    return updated;
  }

  /** Resolve the on-disk path + mime for an item photo (public — catalog thumbnails). */
  async getImage(id: string) {
    const item = await this.prisma.inventoryItem.findUnique({ where: { id }, select: { imageStoredName: true } });
    const name = item?.imageStoredName;
    if (!name) throw new NotFoundException('No image for this item');
    const filePath = path.join(this.uploadRoot, name);
    if (!fs.existsSync(filePath)) throw new NotFoundException('Image file missing on disk');
    const mime = InventoryService.IMAGE_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
    return { filePath, mime };
  }

  async removeImage(id: string, actor: Actor) {
    const item = await this.prisma.inventoryItem.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Item not found');
    if (!item.imageStoredName) throw new NotFoundException('No image to remove');
    const filePath = path.join(this.uploadRoot, item.imageStoredName);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    await this.prisma.inventoryItem.update({ where: { id }, data: { imageStoredName: null } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVENTORY_ITEM_IMAGE_REMOVED', module: 'INVENTORY', recordId: id,
      oldValue: { code: item.code, name: item.name },
    });
    return { success: true };
  }

  async deleteItem(id: string, actor: Actor) {
    const item = await this.prisma.inventoryItem.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Item not found');
    const txCount = await this.prisma.stockTransaction.count({ where: { itemId: id } });
    const lineCount = await this.prisma.supplyRequestLine.count({ where: { itemId: id } });
    if (txCount > 0 || lineCount > 0) {
      throw new ConflictException(
        `Item ${item.code} has ${Math.max(txCount, lineCount)} transaction/request record(s) — deactivate it instead`,
      );
    }
    await this.prisma.inventoryItem.delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVENTORY_ITEM_DELETED', module: 'INVENTORY', recordId: id,
      oldValue: { code: item.code, name: item.name },
      severity: 'WARNING',
    });
    return { success: true };
  }

  // ---------- core stock engine (transactional) ----------

  /**
   * Public entry to the stock engine for OTHER modules: GRN receiving (procurement
   * P3) posts accepted consumable quantity as PURCHASE stock IN through this
   * engine — one ledger, no parallel stock system (spec §23).
   */
  async postStockIn(params: {
    itemId: string;
    quantity: number;
    reference?: string;
    actor: Actor;
    client?: Prisma.TransactionClient;
    unitPrice?: number;
    supplierId?: string;
  }) {
    return this.applyTransaction(
      params.itemId,
      'PURCHASE',
      params.quantity,
      params.reference,
      undefined,
      params.actor,
      params.client,
      params.unitPrice,
      undefined,
      params.supplierId,
    );
  }

  /**
   * Apply a stock movement inside a transaction: locks the item row, applies the
   * delta, prevents negative balance, writes the immutable ledger entry.
   * quantity > 0 = IN (PURCHASE/RETURN), quantity < 0 = OUT (ISSUE).
   */
  private async applyTransaction(
    itemId: string,
    type: 'PURCHASE' | 'ISSUE' | 'RETURN' | 'ADJUSTMENT',
    signedQty: number,
    reference: string | undefined,
    requestId: string | undefined,
    actor: Actor,
    client?: Prisma.TransactionClient,
    unitPrice?: number,
    supplier?: string,
    supplierId?: string,
    issuedToEmployeeId?: string | null,
    assetId?: string,
    purpose?: string,
    accountId?: string,
    pettyCashId?: string,
  ) {
    const run = async (tx: Prisma.TransactionClient) => {
      // row lock so concurrent issues cannot both pass the balance check
      const item = await tx.$queryRaw<{ id: string; balance: number }[]>`
        SELECT id, balance FROM inventory_items WHERE id = ${itemId}::uuid FOR UPDATE`;
      if (!item[0]) throw new NotFoundException('Item not found');
      const newBalance = item[0].balance + signedQty;
      if (newBalance < 0) {
        throw new ConflictException(`Insufficient stock — balance ${item[0].balance}, requested ${Math.abs(signedQty)}`);
      }
      await tx.inventoryItem.update({
        where: { id: itemId },
        data: { balance: newBalance, ...(unitPrice !== undefined ? { lastUnitPrice: unitPrice } : {}) },
      });
      return tx.stockTransaction.create({
        data: {
          itemId, type, quantity: signedQty, balanceAfter: newBalance,
          reference, requestId, createdById: actor.userId,
          ...(issuedToEmployeeId ? { issuedToEmployeeId } : {}),
          ...(assetId ? { assetId } : {}),
          ...(purpose ? { purpose } : {}),
          ...(accountId ? { accountId } : {}),
          ...(pettyCashId ? { pettyCashId } : {}),
          ...(unitPrice !== undefined ? { unitPrice } : {}),
          ...(supplier ? { supplier } : {}),
          ...(supplierId ? { supplierId } : {}),
        },
      });
    };
    return client ? run(client) : this.prisma.$transaction(run);
  }

  /**
   * Issue stock straight to a fixed asset (§14/§24) — a cartridge to a printer,
   * a filter to an Aircon, a part used during a maintenance job.
   *
   * The stock ledger stays the source of truth for the balance (ISSUE with
   * purpose ASSET_USE / MAINTENANCE), and the asset cost ledger gets a
   * CONSUMABLE row at the item's last purchase price, so "what has this printer
   * cost us" already includes its consumables without a second, hand-kept total.
   * No price known yet → the usage is still recorded, with no invented money.
   */
  async issueToAsset(data: {
    itemId: string; assetId: string; quantity: number; note?: string; maintenanceRecordId?: string;
    allowDuplicate?: boolean;
  }, actor: Actor) {
    if (!Number.isInteger(data.quantity) || data.quantity <= 0) {
      throw new BadRequestException('Quantity must be a positive whole number');
    }
    const item = await this.prisma.inventoryItem.findUnique({ where: { id: data.itemId } });
    if (!item) throw new NotFoundException('Item not found');
    const asset = await this.prisma.asset.findUnique({ where: { id: data.assetId } });
    if (!asset) throw new BadRequestException('Unknown asset');

    let reference = data.note?.trim() || `Issued to ${asset.assetCode}`;
    if (data.maintenanceRecordId) {
      const record = await this.prisma.maintenanceRecord.findUnique({ where: { id: data.maintenanceRecordId } });
      if (!record) throw new BadRequestException('Unknown maintenance record');
      reference = `${record.code} — ${reference}`;
    }

    // duplicate tripwire (mirrors the Spend Entry guard): the identical
    // issue to this asset already in the store ledger - same item, asset
    // and quantity, on the same UTC day - is refused before any stock moves,
    // so issuing here and on Spend Entry cannot take the same units twice.
    // The ledger reference is deliberately NOT matched: this route stores the
    // operator note ("Toner swap" / "Issued to AST-…") while Spend Entry
    // stores "Spend entry PC-… — AST-…", so a reference match could never
    // see a cross-route repeat. Two genuinely separate hand-outs of the same
    // item to the same asset on one day are confirmed with allowDuplicate.
    if (!data.allowDuplicate) {
      const dayStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
      const rows = await this.prisma.stockTransaction.findMany({
        where: {
          itemId: data.itemId,
          assetId: data.assetId,
          type: 'ISSUE',
          quantity: -data.quantity,
          createdAt: { gte: dayStart, lt: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000) },
        },
        select: { id: true },
        take: 1,
      });
      if (rows.length) {
        throw new ConflictException(
          `This looks like the same stock issue already recorded: ${data.quantity} x ${item.code} to this asset today. ` +
          `If the units were handed over again, submit again with "allowDuplicate": true.`,
        );
      }
    }

    const unitPrice = item.lastUnitPrice != null ? Number(item.lastUnitPrice) : undefined;
    const tx = await this.applyTransaction(
      data.itemId, 'ISSUE', -data.quantity, reference, undefined, actor,
      undefined, undefined, undefined, undefined, null,
      data.assetId, data.maintenanceRecordId ? 'MAINTENANCE' : 'ASSET_USE',
    );

    // CONSUMABLE row on the asset — one per issue (sourceId = the stock tx id)
    if (unitPrice !== undefined && unitPrice > 0) {
      await this.prisma.assetCost.create({
        data: {
          assetId: data.assetId,
          kind: 'CONSUMABLE',
          amount: Math.round(unitPrice * data.quantity * 100) / 100,
          quantity: data.quantity,
          description: `${item.name} × ${data.quantity} ${item.unit} — ${item.code}`,
          sourceType: 'STOCK_ISSUE',
          sourceId: tx.id,
          createdById: actor.userId,
        },
      });
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVENTORY_ISSUED_TO_ASSET', module: 'INVENTORY', recordId: data.itemId,
      newValue: {
        assetCode: asset.assetCode, itemCode: item.code, quantity: data.quantity,
        balanceAfter: tx.balanceAfter, unitPrice, maintenanceRecordId: data.maintenanceRecordId ?? null,
      },
    });
    const updated = await this.prisma.inventoryItem.findUnique({ where: { id: data.itemId } });
    return { transaction: tx, item: updated, unitPrice: unitPrice ?? null };
  }

  // ---------- issue requests (Plan §12: via the reusable approval workflow) ----------

  /** Employee submits an issue request (created as DRAFT then submitted to the workflow). */
  async createIssueRequest(
    data: { items: { itemId: string; quantity: number }[]; note?: string },
    actor: Actor,
  ) {
    if (!data.items?.length) throw new BadRequestException('At least one item is required');
    for (const line of data.items) {
      if (!line.itemId) throw new BadRequestException('itemId is required');
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
        throw new BadRequestException('Quantity must be a positive whole number');
      }
    }
    // validate items exist & are active
    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: data.items.map((i) => i.itemId) }, isActive: true },
    });
    if (items.length !== new Set(data.items.map((i) => i.itemId)).size) {
      throw new BadRequestException('One of the items does not exist or is inactive');
    }

    const doc = await this.workflow.create({ title: 'Office supplies', docType: 'OFFICE_SUPPLY_REQUEST' }, actor);
    const supply = await this.prisma.officeSupplyRequest.create({
      data: { requestId: doc.id, note: data.note },
    });
    await this.prisma.supplyRequestLine.createMany({
      data: data.items.map((i) => ({ supplyRequestId: supply.id, itemId: i.itemId, quantity: i.quantity })),
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_REQUEST_CREATED', module: 'INVENTORY', recordId: doc.id,
      newValue: { docNumber: doc.docNumber, lines: data.items },
    });

    // straight into approval — issue requests have no editing phase
    await this.workflow.submit(doc.id, actor);
    return { ...doc, supplyRequestId: supply.id };
  }

  /** Detail for the request page / panels. */
  async findByRequest(requestId: string) {
    return this.prisma.officeSupplyRequest.findUnique({
      where: { requestId },
      include: {
        lines: { include: { item: { select: { code: true, name: true, unit: true, balance: true } } } },
        // OSR → PR → PO → GRN: what we bought for this request and where it came from
        purchaseRequests: { select: SUPPLY_CHAIN_SELECT },
      },
    });
  }

  /** My requests history for the employee view. */
  async myRequests(actor: Actor) {
    return this.prisma.requestDocument.findMany({
      where: { requesterId: actor.userId, docType: 'OFFICE_SUPPLY_REQUEST' },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        supplyRequest: {
          include: {
            lines: { include: { item: { select: { code: true, name: true, unit: true } } } },
            purchaseRequests: { select: SUPPLY_CHAIN_SELECT },
          },
        },
      },
    });
  }

  /**
   * Administration queue: requests awaiting fulfillment decision.
   * Includes COMPLETED docs whose supplies never finished — a fully-short
   * request auto-completes at approval time (stock untouched) with the
   * requester told "Administration will restock and fulfill later"; those
   * must stay visible here until fulfilled or cancelled.
   */
  async pendingRequests() {
    const docs = await this.prisma.requestDocument.findMany({
      where: {
        docType: 'OFFICE_SUPPLY_REQUEST',
        status: { in: ['APPROVED', 'COMPLETED'] },
        // everything not yet handed over: preparing, buying, or waiting on the shelf
        supplyRequest: { status: { in: ['PENDING', 'PURCHASING', 'READY_FOR_PICKUP', 'PARTIAL'] } },
      },
      orderBy: { submittedAt: 'asc' },
      include: {
        requester: { select: { username: true, fullName: true } },
        department: { select: { name: true } },
        supplyRequest: {
          include: {
            lines: { include: { item: { select: { code: true, name: true, unit: true, balance: true } } } },
            // where the missing items were bought (OSR → PR → PO → GRN)
            purchaseRequests: { select: SUPPLY_CHAIN_SELECT },
          },
        },
      },
    });
    const itemIds = [...new Set(docs.flatMap((d) => d.supplyRequest?.lines.map((l) => l.itemId) ?? []))];
    if (itemIds.length === 0) return docs;
    const held = await this.reservedByItem(itemIds);
    return docs.map((d) => {
      const supply = d.supplyRequest;
      if (!supply) return d;
      // this queue is asking "can I issue THIS request?" — its own promise does
      // not compete with itself, every other approved request does
      const own = new Map<string, number>();
      for (const l of supply.lines) {
        if (l.status === 'PENDING' || l.status === 'OUT_OF_STOCK') {
          own.set(l.itemId, (own.get(l.itemId) ?? 0) + l.quantity);
        }
      }
      return {
        ...d,
        supplyRequest: {
          ...supply,
          lines: supply.lines.map((l) => {
            const other = Math.max(0, (held.get(l.itemId) ?? 0) - (own.get(l.itemId) ?? 0));
            return { ...l, item: { ...l.item, reserved: other, available: Math.max(0, l.item.balance - other) } };
          }),
        },
      };
    });
  }

  /** One document + its supply header, or 404 — shared by the stage actions. */
  private async supplyDoc(requestId: string) {
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { supplyRequest: true },
    });
    if (!doc?.supplyRequest) throw new NotFoundException('Supply request not found');
    return doc;
  }

  /** "20 Nov 2026" in the office timezone — notification copy only. */
  private dayText(d: Date) {
    return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Yangon', day: '2-digit', month: 'short', year: 'numeric' }).format(d);
  }

  /**
   * Final approval lands here. Nothing is deducted: Administration prepares the
   * items and moves them through buying → ready for pickup → handed over.
   */
  async onApproved(requestId: string) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const doc = await this.supplyDoc(requestId);
    await this.notifications.notify({
      userId: doc.requesterId, type: 'APPROVED',
      title:  fillTemplate(ntpl.supplyApprovedTitle, { p1: doc.docNumber }) ,
      body:  fillTemplate(ntpl.supplyApprovedBody, {  }) ,
      link: `/requests/${requestId}`, requestId,
    });
  }

  /**
   * Approved → buying. The expected collection day is what the requester sees
   * ("today / tomorrow"), and an optional note carries the supplier or PO number.
   */
  async startPurchasing(requestId: string, data: { expectedReadyOn: string; note?: string }, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const expected = new Date(data.expectedReadyOn);
    if (Number.isNaN(expected.getTime())) throw new BadRequestException('Choose the day the items will be ready');
    const doc = await this.supplyDoc(requestId);
    const supply = doc.supplyRequest!;
    // PARTIAL = some lines were already issued from the shelf; the rest is still bought
    if (!['PENDING', 'PURCHASING', 'PARTIAL'].includes(supply.status)) {
      throw new ConflictException(`Already ${supply.status} — the buying stage is over`);
    }
    // COMPLETED = "approved and partially issued already"; the remaining lines
    // are still bought, so the ETA can still be set
    if (!['APPROVED', 'COMPLETED'].includes(doc.status)) {
      throw new BadRequestException(`Workflow status is ${doc.status} — not approved yet`);
    }
    const note = data.note?.trim() || null;
    await this.prisma.officeSupplyRequest.update({
      where: { requestId },
      data: {
        status: 'PURCHASING',
        expectedReadyOn: expected,
        purchasingAt: supply.purchasingAt ?? new Date(),
        purchaseNote: note ?? supply.purchaseNote,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_PURCHASING_STARTED', module: 'INVENTORY', recordId: requestId,
      newValue: { docNumber: doc.docNumber, expectedReadyOn: expected.toISOString(), note },
    });
    await this.notifications.notify({
      userId: doc.requesterId, type: 'SUPPLY_PURCHASING',
      title:  fillTemplate(ntpl.supplyBuyingTitle, { p1: doc.docNumber }) ,
      body:  fillTemplate(ntpl.supplyBuyingBody, { p1: this.dayText(expected) }) ,
      link: `/requests/${requestId}`, requestId,
    });
    return { status: 'PURCHASING', expectedReadyOn: expected };
  }

  /** Buying → on the shelf. No stock moves yet; collection still has to happen. */
  async markReady(requestId: string, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const doc = await this.supplyDoc(requestId);
    const supply = doc.supplyRequest!;
    if (!['PENDING', 'PURCHASING', 'PARTIAL'].includes(supply.status)) {
      throw new ConflictException(`Already ${supply.status} — nothing to mark ready`);
    }
    if (!['APPROVED', 'COMPLETED'].includes(doc.status)) {
      throw new BadRequestException(`Workflow status is ${doc.status} — not approved yet`);
    }
    const now = new Date();
    await this.prisma.officeSupplyRequest.update({
      where: { requestId },
      data: { status: 'READY_FOR_PICKUP', readyAt: now },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_READY_FOR_PICKUP', module: 'INVENTORY', recordId: requestId,
      newValue: { docNumber: doc.docNumber, readyAt: now.toISOString(), expectedReadyOn: supply.expectedReadyOn?.toISOString() ?? null },
    });
    await this.notifications.notify({
      userId: doc.requesterId, type: 'SUPPLY_READY_FOR_PICKUP',
      title:  fillTemplate(ntpl.supplyReadyToCollectTitle, { p1: doc.docNumber }) ,
      body:  fillTemplate(ntpl.supplyReadyToCollectBody, { p1: await this.storeName() }) ,
      link: `/requests/${requestId}`, requestId,
    });
    return { status: 'READY_FOR_PICKUP', readyAt: now };
  }

  /**
   * Hand the items over: per line, deduct stock inside one transaction and mark
   * the line FULFILLED (or OUT_OF_STOCK when the balance is short). The whole
   * request completes only when every line is fulfilled. This is the ONLY place
   * stock leaves the shelf — approval and the buying stage never deduct.
   */
  async fulfill(
    requestId: string,
    actor: Actor,
    opts: { partial?: boolean; receivedByName?: string; overrideReserved?: boolean } = {},
  ) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: {
        requester: { select: { username: true, fullName: true, employee: { select: { id: true } } } },
        supplyRequest: { include: { lines: { include: { item: true } } } },
      },
    });
    if (!doc?.supplyRequest) throw new NotFoundException('Supply request not found');
    const supply = doc.supplyRequest;
    // Stock leaves the shelf only here — at hand-over. PREPARING/BUYING rows are
    // still not collectable; PARTIAL is a retry after restocking. `partial` is
    // the mixed-sourcing path: issue the lines we already have and keep buying
    // the rest, instead of making the employee wait for the whole basket.
    const allowed = opts.partial
      ? ['PENDING', 'PURCHASING', 'READY_FOR_PICKUP', 'PARTIAL']
      : ['READY_FOR_PICKUP', 'PARTIAL'];
    if (!allowed.includes(supply.status)) {
      throw new ConflictException(
        opts.partial
          ? `Nothing can be issued from stock at stage ${supply.status}`
          : 'Mark the items ready for collection before handing them over',
      );
    }
    // the document stays APPROVED while waiting; a partly handed-over request
    // (OUT_OF_STOCK lines) can be retried after restocking
    if (!['APPROVED', 'PENDING_APPROVAL', 'IN_PROGRESS', 'COMPLETED'].includes(doc.status)) {
      throw new BadRequestException(`Workflow status is ${doc.status} — cannot fulfill yet`);
    }
    if (doc.status === 'PENDING_APPROVAL') {
      throw new BadRequestException('Request is still awaiting approval');
    }

    // Stock promised to OTHER approved requests is not ours to hand out. Free
    // stock is what the shelf has minus those promises; a request's own promise
    // is not a rival to itself.
    const held = await this.reservedByItem(supply.lines.map((l) => l.itemId), supply.id);
    const freeNow = (l: (typeof supply.lines)[number]) => l.item.balance - (held.get(l.itemId) ?? 0);
    const open = supply.lines.filter((l) => l.status !== 'FULFILLED');
    // mixed sourcing only makes sense when something has to be bought — an
    // all-free basket goes through the hand-over record instead
    if (opts.partial && open.length > 0 && open.every((l) => l.quantity <= freeNow(l))) {
      throw new ConflictException('Everything on this request is in stock — hand it over so the collection is recorded');
    }
    // a hand-over may not quietly take units another approved request is
    // waiting for; the admin can still override that, explicitly
    if (!opts.partial && !opts.overrideReserved) {
      const blocked = open.filter((l) => l.quantity <= l.item.balance && l.quantity > freeNow(l));
      if (blocked.length > 0) {
        throw new ConflictException({
          message: `Stock is reserved for another approved request: ${blocked.map((l) => `${l.item.code} (need ${l.quantity}, ${Math.max(0, freeNow(l))} free)`).join('; ')} — hand over anyway to take it`,
          code: 'STOCK_RESERVED',
          lines: blocked.map((l) => ({
            code: l.item.code,
            name: l.item.name,
            requested: l.quantity,
            balance: l.item.balance,
            reserved: Math.max(0, held.get(l.itemId) ?? 0),
            available: Math.max(0, freeNow(l)),
          })),
        });
      }
    }

    const handedOverBy = (await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { fullName: true } }))?.fullName ?? actor.username;
    let issuedNow = 0;
    const result = await this.prisma.$transaction(async (tx) => {
      const shortages: { code: string; requested: number; available: number }[] = [];
      for (const line of supply.lines) {
        // PENDING = not yet attempted; OUT_OF_STOCK = a previous pass found the
        // shelf short — retry it (fresh locked balance read below decides again)
        if (line.status !== 'PENDING' && line.status !== 'OUT_OF_STOCK') continue;
        // fresh, locked read — line.item.balance may be stale (another request
        // could have consumed stock between the load above and this transaction)
        const current = await tx.inventoryItem.findUnique({ where: { id: line.itemId }, select: { code: true, balance: true } });
        if (!current) {
          if (opts.partial) continue;
          await tx.supplyRequestLine.update({ where: { id: line.id }, data: { status: 'OUT_OF_STOCK' } });
          shortages.push({ code: line.item.code, requested: line.quantity, available: 0 });
          continue;
        }
        const free = current.balance - (held.get(line.itemId) ?? 0);
        // override = the admin accepted taking units promised to another request
        const takeable = opts.overrideReserved ? current.balance : Math.min(current.balance, free);
        if (line.quantity > takeable) {
          // mixed sourcing: a line we do not have yet is simply bought later —
          // do not brand it OUT_OF_STOCK before the purchase has even started
          if (opts.partial) continue;
          await tx.supplyRequestLine.update({ where: { id: line.id }, data: { status: 'OUT_OF_STOCK' } });
          shortages.push({ code: current.code, requested: line.quantity, available: Math.max(0, takeable) });
          continue;
        }
        // deduct via the ledger (row-locked, negative-proof)
        await this.applyTransaction(line.itemId, 'ISSUE', -line.quantity, doc.docNumber, doc.id, actor, tx, undefined, undefined, undefined, doc.requester?.employee?.id ?? null);
        await tx.supplyRequestLine.update({
          where: { id: line.id },
          data: { status: 'FULFILLED', fulfilledQty: line.quantity },
        });
        issuedNow++;
      }
      const after = await tx.supplyRequestLine.findMany({ where: { supplyRequestId: supply.id } });
      const allFulfilled = after.every((l) => l.status === 'FULFILLED');
      const anyFulfilled = after.some((l) => l.status === 'FULFILLED');
      if (opts.partial && issuedNow === 0) {
        // roll the whole attempt back — nothing free on the shelf to give out
        throw new ConflictException('Nothing on this request is free yet — the stock is reserved for other requests or still to be bought');
      }
      const newStatus = allFulfilled ? 'FULFILLED' : anyFulfilled ? 'PARTIAL' : 'PENDING';
      await tx.officeSupplyRequest.update({
        where: { requestId: doc.id },
        data: {
          status: newStatus,
          fulfilledAt: allFulfilled ? new Date() : null,
          // the hand-over record belongs to the counter action, not to a
          // shelf-only issue; a partial issue does not close the request
          ...(opts.partial
            ? {}
            : {
                handedOverByName: handedOverBy,
                receivedByName: opts.receivedByName?.trim() || null,
                receivedConfirmedAt: null,
              }),
        },
      });
      if (doc.status === 'APPROVED') {
        await tx.requestDocument.update({ where: { id: doc.id }, data: { status: 'COMPLETED' } });
      }
      return { newStatus, shortages };
    });

    // low-stock alerts forAdministration after the deduction
    await this.alertLowStock(actor);
    if (result.shortages.length > 0) {
      await this.notifications.notify({
        userId: doc.requesterId, type: 'RETURNED' as never,
        title:  fillTemplate(ntpl.supplyOutOfStockTitle, { p1: doc.docNumber }) ,
        body:  fillTemplate(ntpl.supplyOutOfStockBody, { p1: result.shortages.map((s) => fillTemplate(ntpl.invShortageItem, { code: s.code, requested: s.requested, available: s.available })).join(', ') }) ,
        link: `/requests/${doc.id}`, requestId: doc.id,
      });
    } else if (result.newStatus === 'FULFILLED') {
      await this.notifications.notify({
        userId: doc.requesterId, type: 'TRIP_COMPLETED' as never,
        title:  fillTemplate(ntpl.supplyHandedOverTitle, { p1: doc.docNumber }) ,
        body:  fillTemplate(ntpl.supplyHandedOverBody, {  }) ,
        link: `/requests/${doc.id}`, requestId: doc.id,
      });
    } else {
      // mixed sourcing — part of the basket left the shelf, the rest is bought
      await this.notifications.notify({
        userId: doc.requesterId, type: 'SUPPLY_PURCHASING',
        title:  fillTemplate(ntpl.supplyPartlyIssuedTitle, { p1: doc.docNumber }) ,
        body:  fillTemplate(ntpl.supplyPartlyIssuedBody, {  }) ,
        link: `/requests/${doc.id}`, requestId: doc.id,
      });
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: opts.partial ? 'SUPPLY_REQUEST_ISSUED_FROM_STOCK' : 'SUPPLY_REQUEST_FULFILLED', module: 'INVENTORY', recordId: doc.id,
      newValue: {
        status: result.newStatus, shortages: result.shortages,
        // an explicit takeover of another request's stock must be traceable
        ...(opts.overrideReserved ? { overrideReserved: true } : {}),
        handedOverBy: opts.partial ? null : handedOverBy,
        receivedByName: opts.partial ? null : opts.receivedByName?.trim() || null,
        issuedLines: issuedNow,
      },
    });
    return result;
  }

  /**
   * Mixed sourcing: issue what the shelf can free, keep buying the rest.
   * fulfill() owns the free-stock checks (including the "everything is free —
   * hand it over instead" refusal), so this is only the partial entry point.
   */
  issueInStock(requestId: string, actor: Actor) {
    return this.fulfill(requestId, actor, { partial: true });
  }

  /**
   * The requester says "I got the items" — the other half of the hand-over
   * record, so a later "I never received them" has an answer.
   */
  async confirmReceipt(requestId: string, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { supplyRequest: true, requester: { select: { fullName: true, username: true } } },
    });
    if (!doc?.supplyRequest) throw new NotFoundException('Supply request not found');
    if (doc.requesterId !== actor.userId) throw new ForbiddenException('Only the requester can confirm receipt');
    if (doc.supplyRequest.receivedConfirmedAt) return { success: true, already: true, receivedConfirmedAt: doc.supplyRequest.receivedConfirmedAt };
    // only a hand-over can be confirmed: READY rows are still on the shelf and
    // the stock has not moved, so "I got these" there would contradict the ledger
    if (!['PARTIAL', 'FULFILLED'].includes(doc.supplyRequest.status)) {
      throw new BadRequestException('Nothing has been handed over yet');
    }
    const now = new Date();
    await this.prisma.officeSupplyRequest.update({
      where: { requestId },
      data: {
        receivedConfirmedAt: now,
        receivedByName: doc.supplyRequest.receivedByName ?? doc.requester.fullName,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_RECEIPT_CONFIRMED', module: 'INVENTORY', recordId: doc.id,
      newValue: { docNumber: doc.docNumber, receivedByName: doc.supplyRequest.receivedByName ?? doc.requester.fullName },
    });
    const managers = await this.permissions.usersWithPermissions(['inventory.manage']);
    await this.notifications.notifyMany(managers, {
      type: 'SUPPLY_COLLECTED',
      title:  fillTemplate(ntpl.supplyCollectionConfirmedTitle, { p1: doc.docNumber }) ,
      body:  fillTemplate(ntpl.supplyCollectionConfirmedBody, { p1: doc.requester.fullName ?? doc.requester.username }) ,
      link: `/requests/${doc.id}`, requestId: doc.id,
    });
    return { success: true, receivedConfirmedAt: now };
  }

  /** The requester withdraws their own request before it is approved. */
  async withdraw(requestId: string, actor: Actor) {
    const doc = await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { docType: true } });
    if (!doc || doc.docType !== 'OFFICE_SUPPLY_REQUEST') throw new NotFoundException('Supply request not found');
    await this.workflow.cancel(requestId, actor, 'Withdrawn by requester');
    // workflow.cancel mirrors REJECTED onto the supply lines and notifies
    // approvers; the requester's own confirmation is recorded here
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_REQUEST_WITHDRAWN', module: 'INVENTORY', recordId: requestId,
    });
    return { success: true };
  }

  /** Fix a request that is still waiting for approval (items + quantities). */
  async editLines(requestId: string, items: { itemId: string; quantity: number }[], actor: Actor) {
    if (!items?.length) throw new BadRequestException('At least one item is required');
    for (const line of items) {
      if (!line.itemId) throw new BadRequestException('itemId is required');
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
        throw new BadRequestException('Quantity must be a positive whole number');
      }
    }
    const found = await this.prisma.inventoryItem.findMany({
      where: { id: { in: items.map((i) => i.itemId) }, isActive: true },
      select: { id: true },
    });
    if (found.length !== new Set(items.map((i) => i.itemId)).size) {
      throw new BadRequestException('One of the items does not exist or is inactive');
    }
    const doc = await this.prisma.requestDocument.findUnique({ where: { id: requestId }, include: { supplyRequest: true } });
    if (!doc?.supplyRequest) throw new NotFoundException('Supply request not found');
    if (doc.requesterId !== actor.userId) throw new ForbiddenException('Not your request');
    if (doc.status !== 'PENDING_APPROVAL') {
      throw new BadRequestException('Only a request still awaiting approval can be edited — withdraw it and raise a new one');
    }
    const before = await this.prisma.supplyRequestLine.findMany({ where: { supplyRequestId: doc.supplyRequest.id } });
    await this.prisma.$transaction([
      this.prisma.supplyRequestLine.deleteMany({ where: { supplyRequestId: doc.supplyRequest.id } }),
      this.prisma.supplyRequestLine.createMany({
        data: items.map((i) => ({ supplyRequestId: doc.supplyRequest!.id, itemId: i.itemId, quantity: i.quantity })),
      }),
    ]);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_REQUEST_EDITED', module: 'INVENTORY', recordId: requestId,
      oldValue: { lines: before.map((l) => ({ itemId: l.itemId, quantity: l.quantity })) },
      newValue: { lines: items },
    });
    return { success: true };
  }

  /**
   * Administration cancels an approved supply request — the requester gets a
   * CANCELLED notification (Telegram mirror included). Anything already issued
   * (FULFILLED lines) is left intact; only still-pending lines are closed.
   */
  async adminCancelSupply(requestId: string, reason: string | undefined, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { supplyRequest: true },
    });
    if (!doc?.supplyRequest) throw new NotFoundException('Supply request not found');
    // COMPLETED here means "approved, auto-fulfill pending" (e.g. out-of-stock) —
    // still cancellable as long as nothing was actually issued from the store.
    if (!['APPROVED', 'IN_PROGRESS', 'PENDING_APPROVAL', 'COMPLETED'].includes(doc.status)) {
      throw new BadRequestException(`Cannot cancel from status ${doc.status}`);
    }
    // anything still waiting (preparing, buying, on the shelf) can be withdrawn —
    // stock has not moved yet. PARTIAL already issued some lines; those stay
    // fulfilled and only the open lines are closed.
    if (!['PENDING', 'PURCHASING', 'READY_FOR_PICKUP', 'PARTIAL'].includes(doc.supplyRequest.status)) {
      throw new BadRequestException('Items were already handed over — this request can no longer be cancelled');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.supplyRequestLine.updateMany({
        where: { supplyRequestId: doc.supplyRequest!.id, status: { in: ['PENDING', 'OUT_OF_STOCK'] } },
        data: { status: 'REJECTED' },
      });
      await tx.officeSupplyRequest.update({
        where: { requestId },
        data: { status: 'REJECTED' },
      });
      await tx.requestDocument.update({ where: { id: requestId }, data: { status: 'CANCELLED' } });
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_REQUEST_CANCELLED', module: 'INVENTORY', recordId: requestId,
      newValue: { reason, previousStatus: doc.status },
    });
    await this.notifications.notify({
      userId: doc.requesterId, type: 'CANCELLED',
      title:  fillTemplate(ntpl.supplyCancelledTitle, { p1: doc.docNumber }) ,
      body: reason || ntpl.invCancelDefaultBody,
      link: `/requests/${requestId}`, requestId,
    });
    return { success: true };
  }

  async rejectFulfillment(requestId: string, reason: string | undefined, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const doc = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { supplyRequest: true },
    });
    if (!doc?.supplyRequest) throw new NotFoundException('Supply request not found');
    if (!['PENDING', 'PURCHASING'].includes(doc.supplyRequest.status)) {
      throw new ConflictException(`Already ${doc.supplyRequest.status}`);
    }

    // close everything atomically: pending lines → REJECTED, supply header → REJECTED,
    // and the workflow document itself leaves APPROVED/COMPLETED so it stops showing
    // as collectable in the UI (nothing was issued, so nothing needs rollback)
    await this.prisma.$transaction(async (tx) => {
      await tx.supplyRequestLine.updateMany({
        where: { supplyRequestId: doc.supplyRequest!.id, status: 'PENDING' },
        data: { status: 'REJECTED' },
      });
      await tx.officeSupplyRequest.update({
        where: { requestId },
        data: { status: 'REJECTED' },
      });
      await tx.requestDocument.update({
        where: { id: requestId },
        data: { status: 'CANCELLED' },
      });
    });
    await this.notifications.notify({
      userId: doc.requesterId, type: 'REJECTED',
      title:  fillTemplate(ntpl.supplyNotFulfilledTitle, { p1: doc.docNumber }) ,
      body: reason || ntpl.invNotFulfilledDefaultBody,
      link: `/requests/${doc.id}`, requestId: doc.id,
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLY_REQUEST_REJECTED', module: 'INVENTORY', recordId: doc.id,
      newValue: { reason },
    });
    return { success: true };
  }

  // ---------- restock / purchases ----------

  async restock(data: { itemId: string; quantity: number; reference?: string; unitPrice?: number; supplier?: string; supplierId?: string; accountId?: string }, actor: Actor) {
    if (!Number.isInteger(data.quantity) || data.quantity <= 0) {
      throw new BadRequestException('Quantity must be a positive whole number');
    }
    if (data.unitPrice !== undefined && (!Number.isFinite(data.unitPrice) || data.unitPrice < 0)) {
      throw new BadRequestException('Unit price must be zero or a positive number');
    }
    const price = data.unitPrice !== undefined ? Math.round(data.unitPrice * 100) / 100 : undefined;
    // supplier by master id (preferred) or free-text fallback
    let supplierName = data.supplier?.trim() || undefined;
    let supplierId: string | undefined;
    if (data.supplierId) {
      const s = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
      if (!s) throw new BadRequestException('Supplier not found');
      supplierId = s.id;
      supplierName = s.name;
    }
    // budget classification (§9/§17) — optional, so a stock purchase can land in
    // the month's spend instead of disappearing from Finance's view
    if (data.accountId) {
      const account = await this.prisma.account.findUnique({ where: { id: data.accountId } });
      if (!account) throw new BadRequestException('Account not found');
    }
    const tx = await this.applyTransaction(data.itemId, 'PURCHASE', data.quantity, data.reference || 'Restock', undefined, actor, undefined, price, supplierName, supplierId, undefined, undefined, undefined, data.accountId);
    const item = await this.prisma.inventoryItem.findUnique({ where: { id: data.itemId } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVENTORY_RESTOCK', module: 'INVENTORY', recordId: data.itemId,
      newValue: { quantity: data.quantity, balanceAfter: tx.balanceAfter, reference: data.reference, unitPrice: price, supplier: supplierName, accountId: data.accountId },
    });
    return { transaction: tx, item };
  }

  // ---------- suppliers master ----------

  listSuppliers(includeInactive = false) {
    return this.prisma.supplier.findMany({
      where: includeInactive ? undefined : { isActive: true },
      orderBy: { name: 'asc' },
    });
  }

  async createSupplier(data: { name: string; phone?: string; address?: string; note?: string }, actor: Actor) {
    const name = data.name.trim();
    if (!name) throw new BadRequestException('Supplier name is required');
    const exists = await this.prisma.supplier.findUnique({ where: { name } });
    if (exists) throw new ConflictException(`Supplier "${name}" already exists`);
    const supplier = await this.prisma.supplier.create({
      data: { name, phone: data.phone, address: data.address, note: data.note },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLIER_CREATED', module: 'INVENTORY', recordId: supplier.id,
      newValue: { name },
    });
    return supplier;
  }

  async updateSupplier(id: string, data: { name?: string; phone?: string; address?: string; note?: string; isActive?: boolean }, actor: Actor) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id } });
    if (!supplier) throw new NotFoundException('Supplier not found');
    if (data.name !== undefined) {
      const name = data.name.trim();
      if (!name) throw new BadRequestException('Supplier name is required');
      const dup = await this.prisma.supplier.findFirst({ where: { name, id: { not: id } } });
      if (dup) throw new ConflictException(`Supplier "${name}" already exists`);
    }
    const updated = await this.prisma.supplier.update({ where: { id }, data: { name: data.name?.trim(), phone: data.phone, address: data.address, note: data.note, isActive: data.isActive } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLIER_UPDATED', module: 'INVENTORY', recordId: id,
      oldValue: { name: supplier.name, phone: supplier.phone, isActive: supplier.isActive },
      newValue: data,
    });
    return updated;
  }

  async deleteSupplier(id: string, actor: Actor) {
    const supplier = await this.prisma.supplier.findUnique({ where: { id } });
    if (!supplier) throw new NotFoundException('Supplier not found');
    const txCount = await this.prisma.stockTransaction.count({ where: { supplierId: id } });
    if (txCount > 0) {
      throw new ConflictException(`Supplier has ${txCount} purchase record(s) — deactivate it instead`);
    }
    await this.prisma.supplier.delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'SUPPLIER_DELETED', module: 'INVENTORY', recordId: id,
      oldValue: { name: supplier.name },
      severity: 'WARNING',
    });
    return { success: true };
  }

  // ---------- history & alerts ----------

  /**
   * Item ledger — Who / When / What for every stock movement.
   * WHO: who recorded it (createdBy) and, for ISSUE, who received the stock
   *      (the supply request's requester — the employee walking out with the items).
   * WHAT: doc number reference + unit price + linked request title.
   */
  async itemHistory(itemId: string) {
    const rows = await this.prisma.stockTransaction.findMany({
      where: { itemId },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        createdBy: { select: { fullName: true } },
        issuedToEmployee: { select: { fullName: true } },
        request: { select: { title: true, requester: { select: { fullName: true, username: true } } } },
      },
    });
    return rows.map((t) => ({
      id: t.id,
      type: t.type,
      quantity: t.quantity,
      balanceAfter: t.balanceAfter,
      reference: t.reference,
      unitPrice: t.unitPrice,
      createdAt: t.createdAt,
      createdBy: t.createdBy,
      requestTitle: t.request?.title ?? null,
      issuedTo:
        t.issuedToEmployee?.fullName ??
        (t.type === 'ISSUE' ? t.request?.requester.fullName ?? null : null),
    }));
  }

  /**
   * Full movement ledger CSV (Received/Issued with Who/When/What) — one row per
   * stock transaction in the window, Excel-friendly.
   */
  async ledgerCsv(monthStart?: string, monthEnd?: string) {
    const now = new Date();
    const start = monthStart ? new Date(monthStart) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = monthEnd ? new Date(monthEnd) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Invalid period');
    }
    const rows = await this.prisma.stockTransaction.findMany({
      where: { createdAt: { gte: start, lt: end }, item: { isActive: true } },
      orderBy: { createdAt: 'desc' },
      include: {
        item: { select: { code: true, name: true, unit: true } },
        createdBy: { select: { fullName: true } },
        issuedToEmployee: { select: { fullName: true } },
        request: { select: { title: true, requester: { select: { fullName: true } } } },
      },
    });
    const esc = (v: string | number | null | undefined) => {
      return csvCell(v);
    };
    const lines: string[] = [];
    lines.push(['Date', 'Type', 'Item code', 'Item name', 'Qty', 'Unit', 'Balance after', 'Ref / doc', 'What (request title)', 'Recorded by', 'Received by (ISSUE)'].join(','));
    for (const t of rows) {
      lines.push([
        esc(t.createdAt.toISOString().slice(0, 16).replace('T', ' ')),
        esc(t.type),
        esc(t.item.code),
        esc(t.item.name),
        (t.quantity > 0 ? '+' : '') + t.quantity,
        esc(t.item.unit),
        t.balanceAfter,
        esc(t.reference),
        esc(t.request?.title),
        esc(t.createdBy.fullName),
        esc(t.type === 'ISSUE' ? (t.issuedToEmployee?.fullName ?? t.request?.requester.fullName) : ''),
      ].join(','));
    }
    const month = start.toISOString().slice(0, 7);
    return { filename: `stock-ledger-${month}.csv`, content: '\ufeff' + lines.join('\r\n') };
  }

  /** Active items whose FREE stock (balance − reserved) is at/below threshold. */
  async lowStock() {
    // one reservation read, shared with the catalog/alerts view
    return (await this.itemsWithAlerts()).filter((i) => i.isActive && i.low);
  }

  /**
   * Stock movement summary for the Dashboard widget — the most-issued items
   * over the last `days` (defaults 30) with current balance + health flag.
   */
  async movementSummary(days = 30, top = 5) {
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);
    const issued = await this.prisma.stockTransaction.groupBy({
      by: ['itemId'],
      where: { type: 'ISSUE', quantity: { lt: 0 }, createdAt: { gte: since }, item: { isActive: true } },
      _sum: { quantity: true },
      _count: { _all: true },
    });
    if (issued.length === 0) return { windowDays: days, top: [] };
    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: issued.map((r) => r.itemId) } },
      select: { id: true, code: true, name: true, unit: true, balance: true, minStock: true },
    });
    const byId = new Map(items.map((i) => [i.id, i]));
    const ranked = issued
      .map((r) => {
        const item = byId.get(r.itemId);
        if (!item) return null;
        return {
          itemId: r.itemId, code: item.code, name: item.name, unit: item.unit,
          balance: item.balance, low: item.balance <= item.minStock,
          issuedQty: Math.abs(r._sum.quantity ?? 0),
          issues: r._count._all,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.issuedQty - a.issuedQty)
      .slice(0, top);
    return { windowDays: days, top: ranked };
  }

  /**
   * Auto-reorder suggestions — every active item whose FREE stock (balance minus
   * what approved requests already hold) is at/below its reorder level (or ≈3×
   * the alert threshold when no reorder level is set), with the recommended
   * top-up quantity and estimated cost. Counting the shelf alone would call an
   * item healthy while every unit of it is already promised to someone.
   */
  async reorderSuggestions() {
    const items = await this.prisma.inventoryItem.findMany({
      where: { isActive: true },
      orderBy: { code: 'asc' },
      select: { id: true, code: true, name: true, unit: true, balance: true, minStock: true, reorderLevel: true, lastUnitPrice: true },
    });
    const reserved = await this.reservedByItem(items.map((i) => i.id));
    return items
      .map((i) => {
        const held = reserved.get(i.id) ?? 0;
        const available = Math.max(0, i.balance - held);
        const target = i.reorderLevel ?? (i.minStock > 0 ? i.minStock * 3 : null);
        if (target === null || available > target) return null;
        const suggestedQty = Math.max(target - available, 1);
        const lastUnitPrice = i.lastUnitPrice !== null ? Number(i.lastUnitPrice) : null;
        return {
          itemId: i.id, code: i.code, name: i.name, unit: i.unit,
          balance: i.balance, reserved: held, available,
          threshold: i.minStock, reorderLevel: i.reorderLevel,
          suggestedQty,
          lastUnitPrice,
          estimatedCost: lastUnitPrice !== null ? Math.round(lastUnitPrice * suggestedQty * 100) / 100 : null,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }

  /**
   * Supplies issued to one employee — powers the "Issued items" tab on the
   * Employees page. Direct ledger rows first (issuedToEmployeeId), legacy rows
   * via the linked supply request's requester.
   */
  async employeeIssuedItems(employeeId: string) {
    const employee = await this.prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) throw new NotFoundException('Employee not found');
    const rows = await this.prisma.stockTransaction.findMany({
      where: {
        type: 'ISSUE',
        OR: [{ issuedToEmployeeId: employeeId }, { request: { requester: { employee: { id: employeeId } } } }],
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        item: { select: { code: true, name: true, unit: true } },
        createdBy: { select: { fullName: true } },
        request: { select: { title: true } },
      },
    });
    return rows.map((t) => ({
      id: t.id,
      at: t.createdAt,
      itemCode: t.item.code,
      itemName: t.item.name,
      quantity: Math.abs(t.quantity),
      unit: t.item.unit,
      reference: t.reference,
      requestTitle: t.request?.title ?? null,
      issuedBy: t.createdBy.fullName,
    }));
  }

  /**
   * Push the reorder queue to whoever manages inventory (RBAC-native:
   * inventory.manage holders — Telegram mirror included). One combined
   * message per Yangon calendar day; also runs on the daily 08:00 stock pass.
   */
  async alertReorder() {
    // One combined message per Yangon calendar day. Dedupe on the day boundary,
    // not on a rolling 24 h window, so every item is listed once a day and a
    // second run on the same day never duplicates it.
    const now = new Date();
    const ymd = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Yangon', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
    const dayStart = new Date(`${ymd}T00:00:00+06:30`);
    const recent = await this.prisma.notification.findFirst({
      where: { type: 'LOW_STOCK', title: { startsWith: 'Reorder — ' }, createdAt: { gte: dayStart } },
      select: { id: true },
    });
    if (recent) return 0;

    const suggestions = await this.reorderSuggestions();
    if (suggestions.length === 0) return 0;

    // managers decide, Purchasing buys — both get the reorder queue
    const recipients = await this.permissions.usersWithPermissions(['inventory.manage', 'org.manage']);
    if (recipients.length === 0) return 0;
    const reorderTpl = await resolveDriverTemplates(this.notifications);
    const lines = suggestions.map((s) => fillTemplate(reorderTpl.invReorderItem, {
      code: s.code, name: s.name, available: s.available, unit: s.unit,
      reserved: s.reserved > 0 ? fillTemplate(reorderTpl.invReorderReservedNote, { balance: s.balance, reserved: s.reserved }) : '',
      reorder: s.reorderLevel ?? fillTemplate(reorderTpl.invReorderFallbackLevel, { threshold: s.threshold }),
      qty: s.suggestedQty,
      cost: s.estimatedCost !== null ? fillTemplate(reorderTpl.invReorderCostNote, { cost: s.estimatedCost.toLocaleString() }) : '',
    }));
    const n = suggestions.length;
    const word = n === 1 ? reorderTpl.invReorderItemWordOne : reorderTpl.invReorderItemWordMany;
    const title = fillTemplate(reorderTpl.invReorderTitle, { count: n, word });
    const body = fillTemplate(reorderTpl.invReorderBody, { count: n, word, lines: lines.join('\n') });
    await this.notifications.notifyMany(recipients, {
      type: 'LOW_STOCK',
      title,
      body,
      link: '/inventory',
    });
    console.log(`[inventory] reorder alert sent: ${n} item(s) to ${recipients.length} recipient(s)`);
    return 1;
  }

  /**
   * Spending report — how much was spent per item in a period (Plan §12 purchasing).
   * Uses the unit price recorded on each PURCHASE; falls back to the item's latest
   * known price when an old entry has none.
   */
  async spendingReport(monthStart?: string, monthEnd?: string) {
    const now = new Date();
    const start = monthStart ? new Date(monthStart) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = monthEnd ? new Date(monthEnd) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Invalid period');
    }

    const purchases = await this.prisma.stockTransaction.findMany({
      where: { type: 'PURCHASE', createdAt: { gte: start, lt: end }, item: { isActive: true } },
      select: { itemId: true, quantity: true, unitPrice: true, reference: true, supplier: true, supplierId: true, createdAt: true, item: { select: { code: true, name: true, unit: true, lastUnitPrice: true } } },
      orderBy: { createdAt: 'desc' },
    });

    const byItem = new Map<string, { itemId: string; code: string; name: string; unit: string; qty: number; cost: number; estimated: boolean; lastUnitPrice: number | null; entries: { quantity: number; unitPrice: number | null; reference: string | null; createdAt: Date }[] }>();
    const bySupplier = new Map<string, { supplier: string; qty: number; cost: number; noPrice: boolean }>();
    for (const p of purchases) {
      const row = byItem.get(p.itemId) ?? {
        itemId: p.itemId, code: p.item.code, name: p.item.name, unit: p.item.unit,
        qty: 0, cost: 0, estimated: false,
        lastUnitPrice: p.item.lastUnitPrice !== null ? Number(p.item.lastUnitPrice) : null,
        entries: [],
      };
      const qty = p.quantity; // PURCHASE entries are positive
      const unit = p.unitPrice !== null ? Number(p.unitPrice) : p.item.lastUnitPrice !== null ? Number(p.item.lastUnitPrice) : null;
      row.qty += qty;
      if (unit !== null) row.cost += qty * unit;
      row.entries.push({ quantity: qty, unitPrice: p.unitPrice !== null ? Number(p.unitPrice) : null, reference: p.reference, createdAt: p.createdAt });
      byItem.set(p.itemId, row);

      // by-supplier summary (same window) — keyed by master id when linked
      const sKey = p.supplierId ?? (p.supplier?.trim() || 'Unspecified');
      const s = bySupplier.get(sKey) ?? { supplier: p.supplier?.trim() || 'Unspecified', qty: 0, cost: 0, noPrice: false };
      s.qty += qty;
      if (unit !== null) s.cost += qty * unit;
      else s.noPrice = true;
      bySupplier.set(sKey, s);
    }

    const items = [...byItem.values()].map((r) => ({
      ...r,
      avgUnitPrice: r.qty > 0 ? Math.round((r.cost / r.qty) * 100) / 100 : null,
      noPrice: r.lastUnitPrice === null && r.entries.every((e) => e.unitPrice === null),
      // some entries had no explicit price and were valued at the item's latest known price
      estimated: r.lastUnitPrice !== null && r.entries.some((e) => e.unitPrice === null),
    }));
    const total = Math.round(items.reduce((s, i) => s + i.cost, 0) * 100) / 100;
    const suppliers = [...bySupplier.values()]
      .map((s) => ({ ...s, cost: Math.round(s.cost * 100) / 100, avgUnitPrice: s.qty > 0 ? Math.round((s.cost / s.qty) * 100) / 100 : null }))
      .sort((a, b) => b.cost - a.cost);
    return { monthStart: start.toISOString(), monthEnd: end.toISOString(), total, suppliers, items: items.sort((a, b) => b.cost - a.cost) };
  }

  /** Lifetime purchased qty + cost per item (all months) — shown in the item ledger. */
  async purchaseTotals() {
    const rows = await this.prisma.stockTransaction.groupBy({
      by: ['itemId'],
      where: { type: 'PURCHASE' },
      _sum: { quantity: true, unitPrice: true },
    });
    // unitPrice is not additive — recompute cost per item from entries
    const items = await this.prisma.inventoryItem.findMany({
      select: { id: true, code: true, name: true, unit: true, lastUnitPrice: true },
    });
    const entries = await this.prisma.stockTransaction.findMany({
      where: { type: 'PURCHASE' },
      select: { itemId: true, quantity: true, unitPrice: true },
    });
    const byItem = new Map<string, { qty: number; cost: number; explicit: number; unpriced: number }>();
    for (const e of entries) {
      const row = byItem.get(e.itemId) ?? { qty: 0, cost: 0, explicit: 0, unpriced: 0 };
      row.qty += e.quantity;
      if (e.unitPrice !== null) {
        row.cost += e.quantity * Number(e.unitPrice);
        row.explicit++;
      } else {
        row.unpriced += e.quantity; // valued later at the item's fallback price, per unit
      }
      byItem.set(e.itemId, row);
    }
    return items
      .filter((i) => byItem.has(i.id))
      .map((i) => {
        const r = byItem.get(i.id)!;
        const fallback = i.lastUnitPrice !== null ? Number(i.lastUnitPrice) : null;
        const cost = Math.round((r.cost + (fallback !== null ? r.unpriced * fallback : 0)) * 100) / 100;
        return {
          itemId: i.id, code: i.code, name: i.name, unit: i.unit,
          qty: r.qty, cost,
          avgUnitPrice: r.qty > 0 ? Math.round((cost / r.qty) * 100) / 100 : null,
          noPrice: r.explicit === 0 && fallback === null,
          estimated: r.unpriced > 0 && fallback !== null,
        };
      })
      .sort((a, b) => b.cost - a.cost);
  }

  /** CSV of the monthly spending report (Excel-friendly BOM + commas). */
  async spendingCsv(monthStart?: string, monthEnd?: string) {
    const report = await this.spendingReport(monthStart, monthEnd);
    const esc = (v: string | number | null) => {
      return csvCell(v);
    };
    const lines: string[] = [];
    lines.push(['Item code', 'Item name', 'Unit', 'Qty in', 'Avg unit price', 'Cost'].join(','));
    for (const i of report.items) {
      lines.push([
        esc(i.code), esc(i.name), esc(i.unit), i.qty,
        i.avgUnitPrice ?? '', i.cost,
      ].join(','));
    }
    lines.push(['', '', '', '', 'TOTAL', report.total].join(','));
    if (report.suppliers.length > 0) {
      lines.push('');
      lines.push(['By supplier', 'Qty', 'Avg unit price', 'Cost'].join(','));
      for (const s of report.suppliers) {
        lines.push([esc(s.supplier), s.qty, s.avgUnitPrice ?? '', s.cost].join(','));
      }
    }
    const month = report.monthStart.slice(0, 7);
    return { filename: `purchases-${month}.csv`, content: '\ufeff' + lines.join('\r\n') };
  }

  /** Notify Administration when items drop to/below threshold (idempotent per state change). */
  async alertLowStock(actor?: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const items = await this.lowStock();
    let sent = 0;
    if (items.length > 0) {
      // RBAC-native: whoever manages inventory gets low-stock alerts
      const admins = await this.permissions.usersWithPermissions(['inventory.manage']);
      for (const item of items) {
        const recent = await this.prisma.notification.findFirst({
          where: { type: 'LOW_STOCK', title: `Low stock — ${item.name}`, createdAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) } },
          select: { id: true },
        });
        if (recent) continue;
        const suggested = item.minStock * 3 - item.available;
        await this.notifications.notifyMany(admins, {
          type: 'LOW_STOCK',
          title:  fillTemplate(ntpl.lowStockAlertTitle, { p1: item.name }) ,
          body:  fillTemplate(ntpl.lowStockAlertBody, { p1: item.code, p2: item.available, p3: item.unit, p4: item.reserved > 0 ? fillTemplate(ntpl.invLowStockReservedNote, { balance: item.balance, reserved: item.reserved }) : '', p5: item.minStock, p6: Math.max(suggested, item.minStock), p7: item.unit }) ,
          link: '/inventory',
        });
        sent++;
      }
    }
    if (sent > 0) console.log(`[inventory] low-stock alert(s) sent: ${sent}`);
    return sent;
  }

  /**
   * Supply consumption in a period — what left the shelf, per department and per
   * item, valued at the ledger's unit price (falling back to the item's latest
   * known price). This is the "what did each department use this month" report.
   */
  async consumptionReport(monthStart?: string, monthEnd?: string) {
    const now = new Date();
    const start = monthStart ? new Date(monthStart) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = monthEnd ? new Date(monthEnd) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw new BadRequestException('Invalid period');
    }
    const rows = await this.prisma.stockTransaction.findMany({
      where: { type: 'ISSUE', createdAt: { gte: start, lt: end }, item: { isActive: true } },
      orderBy: { createdAt: 'desc' },
      include: {
        item: { select: { code: true, name: true, unit: true, lastUnitPrice: true } },
        request: {
          select: {
            docNumber: true,
            department: { select: { name: true } },
            requester: { select: { fullName: true, employee: { select: { department: { select: { name: true } } } } } },
          },
        },
      },
    });

    type Row = { name: string; qty: number; value: number; lines: number; unpriced: number };
    const departments = new Map<string, Row>();
    const items = new Map<string, Row & { code: string; unit: string }>();
    let totalQty = 0;
    let totalValue = 0;
    let unpricedLines = 0;
    for (const t of rows) {
      const qty = Math.abs(t.quantity);
      const unit = t.unitPrice !== null ? Number(t.unitPrice) : t.item.lastUnitPrice !== null ? Number(t.item.lastUnitPrice) : null;
      const value = unit !== null ? Math.round(qty * unit * 100) / 100 : 0;
      if (unit === null) unpricedLines++;
      totalQty += qty;
      totalValue += value;

      const dept = t.request?.department?.name ?? t.request?.requester.employee?.department?.name ?? 'Unassigned';
      const d = departments.get(dept) ?? { name: dept, qty: 0, value: 0, lines: 0, unpriced: 0 };
      d.qty += qty; d.value += value; d.lines++;
      if (unit === null) d.unpriced++;
      departments.set(dept, d);

      const i = items.get(t.item.code) ?? { name: t.item.name, code: t.item.code, unit: t.item.unit, qty: 0, value: 0, lines: 0, unpriced: 0 };
      i.qty += qty; i.value += value; i.lines++;
      if (unit === null) i.unpriced++;
      items.set(t.item.code, i);
    }

    return {
      monthStart: start.toISOString(),
      monthEnd: end.toISOString(),
      totalQty,
      totalValue: Math.round(totalValue * 100) / 100,
      unpricedLines,
      departments: [...departments.values()]
        .map((d) => ({ ...d, value: Math.round(d.value * 100) / 100 }))
        .sort((a, b) => b.value - a.value || b.qty - a.qty),
      items: [...items.values()]
        .map((i) => ({ ...i, value: Math.round(i.value * 100) / 100 }))
        .sort((a, b) => b.qty - a.qty),
    };
  }

  /** Consumption report as CSV — one row per issue, plus the department summary. */
  async consumptionCsv(monthStart?: string, monthEnd?: string) {
    const report = await this.consumptionReport(monthStart, monthEnd);
    const esc = (v: string | number | null | undefined) => csvCell(v);
    const lines: string[] = [];
    lines.push(['Department', 'Total qty', 'Total value (Ks)', 'Lines'].join(','));
    for (const d of report.departments) {
      lines.push([esc(d.name), d.qty, d.value, d.lines].join(','));
    }
    lines.push(['', '', '', ''].join(','));
    lines.push(['Item code', 'Item name', 'Unit', 'Qty issued', 'Value (Ks)', 'Lines'].join(','));
    for (const i of report.items) {
      lines.push([esc(i.code), esc(i.name), esc(i.unit), i.qty, i.value, i.lines].join(','));
    }
    lines.push(['', '', '', '', 'TOTAL', report.totalValue].join(','));
    const month = report.monthStart.slice(0, 7);
    return { filename: `supply-consumption-${month}.csv`, content: '\ufeff' + lines.join('\r\n') };
  }

  /**
   * Ready-for-pickup requests nobody collected. Day 3: nudge the requester.
   * Day 7: tell Administration as well (the items are sitting on the shelf).
   * Idempotent per day so a cron rerun never spams.
   */
  async remindStalePickups(staleDays = 3, escalateDays = 7) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const now = Date.now();
    const stale = await this.prisma.officeSupplyRequest.findMany({
      where: { status: 'READY_FOR_PICKUP', readyAt: { lte: new Date(now - staleDays * 24 * 3600 * 1000) } },
      include: { request: { select: { id: true, docNumber: true, requesterId: true, requester: { select: { fullName: true } } } } },
    });
    if (stale.length === 0) return 0;
    let sent = 0;
    // One settings read for the whole batch (2026-12-14 review): a rename
    // mid-batch still applies from the NEXT notice (markReady reads fresh);
    // within one cron run every reminder names the same store.
    const store = await this.storeName();
    const managers = await this.permissions.usersWithPermissions(['inventory.manage']);
    for (const s of stale) {
      const request = s.request;
      if (!request) continue;
      const recent = await this.prisma.notification.findFirst({
        where: { type: 'SUPPLY_PICKUP_REMINDER', title: `Still waiting — ${request.docNumber}`, createdAt: { gte: new Date(now - 24 * 3600 * 1000) } },
        select: { id: true },
      });
      if (recent) continue;
      const days = Math.floor((now - (s.readyAt?.getTime() ?? now)) / (24 * 3600 * 1000));
      await this.notifications.notify({
        userId: request.requesterId, type: 'SUPPLY_PICKUP_REMINDER',
        title:  fillTemplate(ntpl.supplyStillWaitingTitle, { p1: request.docNumber }) ,
        body:  fillTemplate(ntpl.supplyStillWaitingBody, { p1: days, p2: days === 1 ? '' : ntpl.supplyDayPlural, p3: store }) ,
        link: `/requests/${request.id}`, requestId: request.id,
      });
      if (days >= escalateDays && managers.length > 0) {
        await this.notifications.notifyMany(managers, {
          type: 'SUPPLY_PICKUP_REMINDER',
          title:  fillTemplate(ntpl.supplyNotCollectedTitle, { p1: request.docNumber }) ,
          body:  fillTemplate(ntpl.supplyNotCollectedBody, { p1: request.requester?.fullName ?? ntpl.fallbackRequester, p2: days }) ,
          link: '/inventory?tab=management', requestId: request.id,
        });
      }
      await this.prisma.officeSupplyRequest.update({ where: { requestId: request.id }, data: { lastReminderAt: new Date() } });
      sent++;
    }
    if (sent > 0) console.log(`[inventory] pickup reminder(s) sent: ${sent}`);
    return sent;
  }

  /** Daily 08:00 — LOW_STOCK alerts + auto-reorder suggestions for Administration. */
  @Cron('0 0 8 * * *')
  async lowStockCron() {
    await this.alertLowStock();
    await this.alertReorder();
  }

  /** Daily 08:30 — nudge requesters who have not collected ready items. */
  @Cron('0 30 8 * * *')
  async pickupReminderCron() {
    await this.remindStalePickups();
  }
}
