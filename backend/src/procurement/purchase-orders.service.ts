import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { NumberingService } from '../numbering/numbering.service';
import { AuditService } from '../audit/audit.service';
import { InventoryService } from '../inventory/inventory.service';
import { BudgetService } from '../budget/budget.service';
import { AssetsService } from '../assets/assets.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ProcurementSettingsService, storeNameOrDefault } from './procurement-settings.service';
import { Actor } from '../org/org.service';
import { normalizePurchaseType } from './purchase-types';

import { fillTemplate } from '../settings/odo-reject-templates';
import { resolveDriverTemplates } from '../settings/driver-templates';
export interface PoItemInput {
  description: string;
  inventoryItemId?: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  /** §17/§39 — required on every new line: the purchasing stage owns Account. */
  accountId: string;
}

export interface CreatePoInput {
  purchaseRequestId?: string;
  supplierId: string;
  expectedDelivery?: string;
  deliveryAddress?: string;
  paymentTerms?: string;
  deliveryTerms?: string;
  note?: string;
  /** §W4 — NORMAL / EMERGENCY / DIRECT / PETTY_CASH (+ reason for the exceptions). */
  purchaseType?: string;
  purchaseReason?: string;
  items: PoItemInput[];
}

export type GrnDisposition = 'ASSET' | 'INVENTORY' | 'SERVICE' | 'DO_NOT_ADD';

export interface GrnItemInput {
  poItemId: string;
  receivedQty: number;
  acceptedQty: number;
  rejectedQty?: number;
  condition?: string;
  /** false = this accepted line is a service, do not create a fixed asset. */
  registerAsset?: boolean;
  /**
   * P3-5 (Req 12): where this receipt's accepted units go. Overrides the
   * PO-line default (stock line -> INVENTORY, plain line -> ASSET) and
   * the legacy registerAsset flag. DO_NOT_ADD keeps the units out of
   * both the store and the asset register.
   */
  disposition?: GrnDisposition;
  /** Required when disposition is DO_NOT_ADD; optional override note otherwise. */
  dispositionReason?: string;
}

export interface CreateGrnInput {
  deliveryNoteNo?: string;
  locationId?: string;
  remarks?: string;
  items: GrnItemInput[];
}

/**
 * How far a PO may run above the PR estimate it fills before approval has to be
 * confirmed again. Vendor prices move — but not without someone saying so.
 */
export const PO_ESTIMATE_TOLERANCE = 0.1;

/** §16 status machine — which transitions are legal. */
const PO_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ['APPROVED', 'CANCELLED'],
  // An approved PO is an order — goods may be received straight away. There is
  // no "sent to vendor" stop: nothing was ever sent, the status only gated GRN.
  APPROVED: ['PARTIALLY_RECEIVED', 'FULLY_RECEIVED', 'CANCELLED'],
  // legacy rows only: POs stamped SENT_TO_VENDOR before the send step was removed
  SENT_TO_VENDOR: ['PARTIALLY_RECEIVED', 'FULLY_RECEIVED', 'CANCELLED'],
  // CANCELLED: a part-delivered PO whose remainder the vendor will never ship
  // used to be stuck forever (no legal transition out of PARTIALLY_RECEIVED)
  // CLOSED: everything ordered arrived but a unit was rejected and never
  // replaced — accepted alone can never reach the ordered qty, so without this
  // the PO stayed PARTIALLY_RECEIVED with no way out.
  PARTIALLY_RECEIVED: ['PARTIALLY_RECEIVED', 'FULLY_RECEIVED', 'CLOSED', 'CANCELLED'],
  FULLY_RECEIVED: ['CLOSED'],
  CLOSED: [],
  CANCELLED: [],
};

/**
 * Procurement Phase 3 (design §15–20, roadmap R5): Purchase Order + GRN.
 *
 * Design §35 controls implemented here:
 *  • Control 1 — no approval, no PO: a PO can only leave DRAFT when its linked
 *    PR's base document is APPROVED (POs created without a PR are approved
 *    explicitly via the same transition — an auditable act, not a silent one).
 *  • Control 2 — PO-required receiving: every GRN references a PO line.
 *  • Over-receiving guard: accepted qty across all GRNs can never exceed the
 *    ordered qty per line (partial deliveries §19 via multiple GRNs).
 *
 * GRN posts accepted consumable quantity as PURCHASE stock IN into the
 * EXISTING StockTransaction ledger (spec §23 — transactions are the source of
 * truth; no parallel stock system). Asset/service lines carry no itemId and
 * post nothing.
 */
@Injectable()
export class PurchaseOrdersService {
  private readonly logger = new Logger(PurchaseOrdersService.name);
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private inventory: InventoryService,
    private budget: BudgetService,
    private assets: AssetsService,
    private notifications: NotificationsService,
    private procurementSettings: ProcurementSettingsService,
  ) {}

  // ---------- PO lifecycle ----------

  async list(params: { page: number; pageSize: number; status?: string }) {
    const where = params.status ? { status: params.status } : undefined;
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.purchaseOrder.count({ where }),
      this.prisma.purchaseOrder.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        include: {
          supplier: { select: { id: true, name: true } },
          purchaseRequest: { select: { request: { select: { id: true, docNumber: true, status: true } } } },
          items: true,
          _count: { select: { goodsReceipts: true } },
        },
      }),
    ]);
    return { items: rows, total, page: params.page, pageSize: params.pageSize };
  }

  async byId(id: string) {
    const po = await this.prisma.purchaseOrder.findUnique({
      where: { id },
      include: {
        supplier: true,
        purchaseRequest: { select: { request: { select: { id: true, docNumber: true, status: true } } } },
        items: { orderBy: { id: 'asc' }, include: { inventoryItem: { select: { id: true, code: true, name: true, unit: true, balance: true } }, asset: { select: { id: true, assetCode: true, name: true } }, grnItems: true } },
        goodsReceipts: { orderBy: { receivedAt: 'desc' }, include: { items: true, receivedBy: { select: { fullName: true } } } },
      },
    });
    if (!po) throw new NotFoundException('Purchase order not found');
    // received-to-date per line for the UI's partial-delivery progress
    const received = new Map<string, number>();
    for (const it of po.items) {
      received.set(it.id, it.grnItems.reduce((sum, g) => sum + g.acceptedQty, 0));
    }
    return { ...po, receivedByItem: Object.fromEntries(received) };
  }

  /**
   * P3-4 (Req 17): the PR requester heard nothing between final PR approval
   * and goods arrival. PO create/approve now tell them directly. Best-effort
   * and PR-linked only — ad-hoc POs have no requester to tell.
   */
  private async notifyPrRequester(kind: 'PO_CREATED' | 'PO_APPROVED', po: { poNumber: string; purchaseRequest?: { request?: { id?: string; docNumber?: string; requesterId?: string } } | null }) {
    const reqDoc = po.purchaseRequest?.request;
    if (!reqDoc?.requesterId) return;
    try {
      await this.notifications.notify({
        userId: reqDoc.requesterId,
        type: kind,
        title: kind === 'PO_CREATED'
          ? fillTemplate((await resolveDriverTemplates(this.notifications)).poCreatedTitle, { po: po.poNumber })
          : fillTemplate((await resolveDriverTemplates(this.notifications)).poApprovedTitle, { po: po.poNumber }),
        body: kind === 'PO_CREATED'
          ? fillTemplate((await resolveDriverTemplates(this.notifications)).poCreatedBody, { po: po.poNumber, doc: reqDoc.docNumber ?? 'request' })
          : fillTemplate((await resolveDriverTemplates(this.notifications)).poApprovedBody, { po: po.poNumber, doc: reqDoc.docNumber ?? 'request' }),
        link: reqDoc.id ? `/requests/${reqDoc.id}` : undefined,
        requestId: reqDoc.id,
      });
    } catch (e) {
      // notification failure must never fail the PO act itself — but keep the reason
      this.logger.warn(`PO ${kind} requester notify failed for ${po.poNumber}: ${e instanceof Error ? e.message : e}`);
    }
  }

  async create(data: CreatePoInput, actor: Actor) {
    if (!data.items?.length) throw new BadRequestException('At least one item is required');
    const supplier = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
    if (!supplier || !supplier.isActive) throw new BadRequestException('A valid, active supplier is required');

    let purchaseRequestId: string | undefined;
    if (data.purchaseRequestId) {
      const pr = await this.prisma.purchaseRequest.findUnique({
        where: { requestId: data.purchaseRequestId },
        include: { request: { select: { status: true, docNumber: true } } },
      });
      if (!pr) throw new NotFoundException('Purchase request not found');
      // Control 1 (§35): no approval, no PO — and a completed PR takes no new PO
      if (pr.request.status !== 'APPROVED') {
        throw new ConflictException(`PR ${pr.request.docNumber} is not approved yet (${pr.request.status}) — no approval, no PO`);
      }
      purchaseRequestId = pr.id;
    }

    const items = data.items.map((it, idx) => this.normalizePoItem(it, idx));
    const expectedDelivery = data.expectedDelivery ? new Date(data.expectedDelivery) : undefined;
    if (expectedDelivery && Number.isNaN(expectedDelivery.getTime())) {
      throw new BadRequestException('Expected delivery is not a valid date');
    }
    // §W4 — purchase classification (EMERGENCY/DIRECT require a written reason)
    const purchase = normalizePurchaseType(data.purchaseType, data.purchaseReason);

    // §17 — the account on each line must exist (it drives the §9 budget check
    // below and the invoice/ledger classification later)
    const accountIds = [...new Set(items.map((i) => i.accountId))];
    const accounts = await this.prisma.account.findMany({ where: { id: { in: accountIds } }, select: { id: true } });
    if (accounts.length !== accountIds.length) {
      const known = new Set(accounts.map((a) => a.id));
      throw new BadRequestException(`Unknown account: ${accountIds.filter((id) => !known.has(id)).join(', ')}`);
    }

    // §9 budget check at the purchasing stage — the PR form no longer carries
    // accounts, so PO creation is where estimated totals are enforced against
    // the current month's remaining budget (same structured BUDGET_EXCEEDED
    // payload as the PR-submit hook → the same explain modal in the UI).
    const perAccount = new Map<string, number>();
    for (const it of items) perAccount.set(it.accountId, (perAccount.get(it.accountId) ?? 0) + it.quantity * it.unitPrice);
    const verdict = await this.budget.checkTotals(perAccount);
    if (verdict) {
      throw new ConflictException({
        message: `Budget check (§9): ${verdict.blocked.map((b) => `${b.account} — estimated ${b.estimated.toLocaleString()} > remaining ${b.remaining.toLocaleString()}`).join('; ')} — resolve the ${verdict.year}/${verdict.month} budget first`,
        code: 'BUDGET_EXCEEDED',
        blocked: verdict.blocked,
        year: verdict.year,
        month: verdict.month,
      });
    }

    const po = await this.prisma.purchaseOrder.create({
      data: {
        poNumber: await this.numbering.next('PO'),
        purchaseRequestId,
        supplierId: data.supplierId,
        status: 'DRAFT',
        expectedDelivery,
        deliveryAddress: data.deliveryAddress?.trim() || undefined,
        paymentTerms: data.paymentTerms?.trim() || undefined,
        deliveryTerms: data.deliveryTerms?.trim() || undefined,
        note: data.note?.trim() || undefined,
        purchaseType: purchase.purchaseType,
        purchaseReason: purchase.purchaseReason,
        createdById: actor.userId,
        items: { create: items },
      },
      include: { items: true, purchaseRequest: { include: { request: { select: { id: true, docNumber: true, requesterId: true } } } } },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'PO_CREATED', module: 'PROCUREMENT', recordId: po.id,
      newValue: { poNumber: po.poNumber, supplier: supplier.name, items: items.length, purchaseType: purchase.purchaseType, purchaseReason: purchase.purchaseReason ?? null },
    });
    await this.notifyPrRequester('PO_CREATED', po as never);
    return po;
  }

  /** §16 transition with guard checks (approve = Control 1 enforcement point for ad-hoc POs). */
  async transition(
    id: string,
    action: 'approve' | 'close' | 'cancel',
    actor: Actor,
    opts: { confirmOverEstimate?: boolean; reason?: string } = {},
  ) {
    const po = await this.prisma.purchaseOrder.findUnique({
      where: { id },
      include: {
        items: true,
        purchaseRequest: {
          include: {
            request: { select: { status: true, docNumber: true, id: true, requesterId: true } },
            items: { select: { quantity: true, estimatedUnitPrice: true } },
          },
        },
      },
    });
    if (!po) throw new NotFoundException('Purchase order not found');

    const next: Record<string, { to: string; stamp?: string } | undefined> = {
      approve: { to: 'APPROVED' },
      close: { to: 'CLOSED', stamp: 'closedAt' },
      cancel: { to: 'CANCELLED', stamp: 'cancelledAt' },
    };
    const target = next[action];
    if (!target) throw new BadRequestException('Unknown action');
    if (!PO_TRANSITIONS[po.status]?.includes(target.to)) {
      throw new ConflictException(`Cannot ${action} a PO in status ${po.status}`);
    }

    // Control 1: approving an ad-hoc PO (no PR) is an explicit, audited act;
    // a PR-linked PO must show an APPROVED PR (defense in depth — create blocks it already).
    // COMPLETED (P3-6) also passes: a second PO finishing the same PR may be
    // approved after the first one already completed it.
    if (action === 'approve' && po.purchaseRequest && !['APPROVED', 'COMPLETED'].includes(po.purchaseRequest.request.status)) {
      throw new ConflictException(`Linked PR is ${po.purchaseRequest.request.status} — no approval, no PO`);
    }

    // The PR's estimate is the amount that was approved; a PO that costs more
    // than it (beyond the tolerance) needs the approver to say so explicitly.
    let overEstimate: { prNumber: string; estimate: number; total: number; percent: number } | undefined;
    if (action === 'approve' && po.purchaseRequest) {
      const estimate = po.purchaseRequest.items.reduce((s, i) => s + Number(i.estimatedUnitPrice ?? 0) * i.quantity, 0);
      const total = po.items.reduce((s, i) => s + Number(i.unitPrice) * i.quantity, 0);
      if (estimate > 0 && total > estimate * (1 + PO_ESTIMATE_TOLERANCE)) {
        overEstimate = {
          prNumber: po.purchaseRequest.request.docNumber,
          estimate,
          total,
          percent: Math.round((total / estimate - 1) * 1000) / 10,
        };
        if (!opts.confirmOverEstimate) {
          throw new ConflictException({
            message: `PO total ${total.toLocaleString()} is ${overEstimate.percent}% above the ${overEstimate.prNumber} estimate ${estimate.toLocaleString()} — approve again to confirm`,
            code: 'ESTIMATE_EXCEEDED',
            ...overEstimate,
            tolerancePercent: PO_ESTIMATE_TOLERANCE * 100,
          });
        }
      }
    }

    // only a fully-received PO may close
    if (action === 'close') {
      const agg = await this.prisma.goodsReceiptItem.aggregate({
        where: { poItem: { purchaseOrderId: id } },
        _sum: { acceptedQty: true },
      });
      const ordered = await this.prisma.purchaseOrderItem.aggregate({
        where: { purchaseOrderId: id },
        _sum: { quantity: true },
      });
      const rejected = await this.prisma.goodsReceiptItem.aggregate({
        where: { poItem: { purchaseOrderId: id } },
        _sum: { rejectedQty: true },
      });
      // Accepted + rejected is what actually arrived: a unit the supplier never
      // replaces is written off, and checking accepted alone left that PO open
      // (PARTIALLY_RECEIVED) for good.
      if ((agg._sum.acceptedQty ?? 0) + (rejected._sum.rejectedQty ?? 0) < (ordered._sum.quantity ?? 0)) {
        throw new ConflictException('Cannot close before every line is fully received');
      }
    }

    const updated = await this.prisma.purchaseOrder.update({
      where: { id },
      data: { status: target.to, ...(target.stamp ? { [target.stamp]: new Date() } : {}) },
    });
    if (action === 'approve') await this.notifyPrRequester('PO_APPROVED', po as never);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: `PO_${action.toUpperCase()}`, module: 'PROCUREMENT', recordId: id,
      oldValue: { status: po.status },
      newValue: { status: target.to, ...(overEstimate ? { overEstimate } : {}),
        // P3-6 (Spec §17): a close-with-outstanding / cancel records its reason
        ...(opts.reason?.trim() ? { reason: opts.reason.trim() } : {}) },
    });
    // P3-6 (Spec §17): closing/cancelling the last PO can finish the PR —
    // re-check completion here; no receipt is needed for this path.
    if (action !== 'approve' && po.purchaseRequest) {
      try {
        await this.maybeCompletePr(po.purchaseRequest.id, actor);
      } catch (e) {
        // completion bookkeeping must never fail the PO act itself
        this.logger.warn(`PR completion check failed after PO ${action} ${po.poNumber}: ${e instanceof Error ? e.message : e}`);
      }
    }
    return updated;
  }

  // ---------- GRN (receiving) ----------

  async createGrn(poId: string, data: CreateGrnInput, actor: Actor) {
    const po = await this.prisma.purchaseOrder.findUnique({
      where: { id: poId },
      include: {
        items: true,
        // the PR this PO fills — read once here so the arrival notices below
        // need no second round trip
        purchaseRequest: {
          select: {
            // P3-6: the PR id lets the completion check run after the receipt
            id: true,
            request: { select: { id: true, docNumber: true, requesterId: true, requester: { select: { fullName: true } } } },
            sourceSupplyRequest: {
              select: { requestId: true, request: { select: { id: true, docNumber: true, requesterId: true } } },
            },
          },
        },
      },
    });
    if (!po) throw new NotFoundException('Purchase order not found');
    // Control 2 (§35): PO-required receiving — an approved PO can receive at once
    // (SENT_TO_VENDOR is kept for rows stamped before the send step was removed)
    if (!['APPROVED', 'SENT_TO_VENDOR', 'PARTIALLY_RECEIVED'].includes(po.status)) {
      throw new ConflictException(`Receiving requires an approved purchase order (current: ${po.status})`);
    }
    if (!data.items?.length) throw new BadRequestException('At least one received line is required');
    // P3-3: GRN assets take the PO supplier; the requester custodian default
    // applies only when the setting is on (default off preserves blanks).
    // F2b: same rule as the pickup notice — a settings failure must not
    // block receiving; the custodian default falls back to off.
    let grnCustodianDefault = false;
    try { grnCustodianDefault = (await this.procurementSettings.get()).grnCustodianDefault; } catch { /* keep false */ }

    // already-accepted per line (across prior GRNs) → over-receiving guard
    const prior = await this.prisma.goodsReceiptItem.groupBy({
      by: ['poItemId'],
      where: { poItem: { purchaseOrderId: poId } },
      _sum: { acceptedQty: true },
    });
    const accepted = new Map(prior.map((p) => [p.poItemId, p._sum.acceptedQty ?? 0]));
    // One GRN may mention the same PO line twice; the DB has one balance per
    // line, so the guard must accumulate this request's own lines too — checked
    // one by one, two entries of 60 against an order of 100 both passed.
    const planned = new Map<string, number>();

    const lines = data.items.map((it, idx) => {
      const poItem = po.items.find((p) => p.id === it.poItemId);
      if (!poItem) throw new BadRequestException(`Line ${idx + 1}: unknown PO item`);
      const receivedQty = Math.floor(Number(it.receivedQty));
      const acceptedQty = Math.floor(Number(it.acceptedQty));
      const rejectedQty = Math.floor(Number(it.rejectedQty ?? 0));
      if (!Number.isFinite(receivedQty) || receivedQty < 0) throw new BadRequestException(`Line ${idx + 1}: invalid receivedQty`);
      if (!Number.isFinite(acceptedQty) || acceptedQty < 0) throw new BadRequestException(`Line ${idx + 1}: invalid acceptedQty`);
      if (!Number.isFinite(rejectedQty) || rejectedQty < 0) throw new BadRequestException(`Line ${idx + 1}: invalid rejectedQty`);
      if (acceptedQty + rejectedQty !== receivedQty) {
        throw new BadRequestException(`Line ${idx + 1}: accepted + rejected must equal received`);
      }
      if (acceptedQty === 0 && rejectedQty === 0) throw new BadRequestException(`Line ${idx + 1}: nothing received`);
      const already = (accepted.get(poItem.id) ?? 0) + (planned.get(poItem.id) ?? 0);
      if (already + acceptedQty > poItem.quantity) {
        throw new ConflictException(`Line ${idx + 1}: would exceed the ordered quantity (${already}/${poItem.quantity} already accepted)`);
      }
      planned.set(poItem.id, (planned.get(poItem.id) ?? 0) + acceptedQty);
      // P3-5: resolve the per-receipt disposition. Explicit disposition
      // wins; the legacy registerAsset flag maps onto it; otherwise the
      // PO line shape decides (stock line -> INVENTORY, plain -> ASSET).
      const disposition: GrnDisposition = it.disposition
        ?? (it.registerAsset === false ? 'SERVICE' : poItem.inventoryItemId ? 'INVENTORY' : 'ASSET');
      const dispositionReason = it.dispositionReason?.trim() || undefined;
      if (disposition === 'DO_NOT_ADD' && !dispositionReason) {
        throw new BadRequestException(`Line ${idx + 1}: a reason is required when disposition is DO_NOT_ADD`);
      }
      if (disposition === 'INVENTORY' && !poItem.inventoryItemId) {
        throw new BadRequestException(`Line ${idx + 1}: cannot post to inventory — this PO line has no inventory item`);
      }
      return {
        poItemId: poItem.id,
        orderedQty: poItem.quantity,
        receivedQty,
        acceptedQty,
        rejectedQty,
        condition: it.condition?.trim() || undefined,
        inventoryItemId: poItem.inventoryItemId, // for stock posting
        // received goods belong in the fixed-asset register by default;
        // service lines opt out per GRN line
        registerAsset: disposition === 'ASSET',
        disposition,
        dispositionReason,
        unitPrice: Number(poItem.unitPrice), // ledger spending data (Decimal → number)
        description: poItem.description,
      };
    });

    const grnNumber = await this.numbering.next('GRN');
    const stockLines = lines.filter((l) => l.disposition === 'INVENTORY' && l.inventoryItemId && l.acceptedQty > 0);

    const grn = await this.prisma.$transaction(async (tx) => {
      const created = await tx.goodsReceipt.create({
        data: {
          grnNumber,
          purchaseOrderId: poId,
          receivedById: actor.userId,
          locationId: data.locationId || undefined,
          deliveryNoteNo: data.deliveryNoteNo?.trim() || undefined,
          remarks: data.remarks?.trim() || undefined,
          items: {
            create: lines.map((l) => ({
              poItemId: l.poItemId, orderedQty: l.orderedQty, receivedQty: l.receivedQty,
              acceptedQty: l.acceptedQty, rejectedQty: l.rejectedQty, condition: l.condition,
              disposition: l.disposition, dispositionReason: l.dispositionReason,
            })),
          },
        },
        include: { items: true },
      });

      // stock IN into the existing ledger via the inventory engine (row-locked,
      // balanceAfter computed, immutable audit trail) — accepted consumables only
      for (const l of stockLines) {
        await this.inventory.postStockIn({
          itemId: l.inventoryItemId!,
          quantity: l.acceptedQty,
          reference: `${grnNumber} / ${po.poNumber} — ${l.description}`,
          actor,
          client: tx,
          unitPrice: l.unitPrice,
          supplierId: po.supplierId,
        });
      }
      return created;
    });

    // recompute PO status from receipts (PARTIALLY_RECEIVED / FULLY_RECEIVED)
    const after = await this.prisma.goodsReceiptItem.groupBy({
      by: ['poItemId'],
      where: { poItem: { purchaseOrderId: poId } },
      _sum: { acceptedQty: true },
    });
    const ordered = await this.prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: poId }, select: { quantity: true } });
    const totalOrdered = ordered.reduce((s, o) => s + o.quantity, 0);
    const totalAccepted = after.reduce((s, a) => s + (a._sum.acceptedQty ?? 0), 0);
    const newStatus = totalAccepted >= totalOrdered ? 'FULLY_RECEIVED' : 'PARTIALLY_RECEIVED';
    if (['PARTIALLY_RECEIVED', 'FULLY_RECEIVED'].includes(newStatus)) {
      await this.prisma.purchaseOrder.update({
        where: { id: poId },
        data: { status: newStatus },
      });
    }

    // §39 — "we bought it, so it belongs in the register": every accepted unit
    // of a NON-stock line becomes an asset right here, with the PO/GRN as its
    // provenance (cost = line unit price, purchase date = this receipt).
    // Stock lines keep posting to the consumable ledger instead.
    const assetsCreated: { id: string; assetCode: string; name: string }[] = [];
    const assetErrors: string[] = [];
    const assetCandidates = lines.filter((l) => l.disposition === 'ASSET' && l.acceptedQty > 0);
    for (const l of assetCandidates) {
      const poItem = po.items.find((p) => p.id === l.poItemId);
      if (!poItem || poItem.assetId) continue; // already registered by hand
      try {
        const created = await this.assets.registerFromGrnLine(
          {
            poItemId: l.poItemId,
            name: l.description,
            quantity: l.acceptedQty,
            unitPrice: l.unitPrice,
            receivedAt: grn.receivedAt,
            locationId: data.locationId || undefined,
            poNumber: po.poNumber,
            grnNumber,
            supplierId: po.supplierId,
            custodian: grnCustodianDefault ? (po.purchaseRequest?.request.requester?.fullName ?? undefined) : undefined,
          },
          actor,
        );
        assetsCreated.push(...created);
      } catch (e) {
        // The receipt already happened and stays; the warning tells the office
        // to register that particular line by hand. P3-6: also leave a durable
        // failure row so PR completion stays blocked until the hand register.
        assetErrors.push(l.description + ': ' + (e instanceof Error ? e.message : 'asset registration failed'));
        await this.assets.registrationFailure(l.poItemId, new Date(), actor);
      }
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'GRN_CREATED', module: 'PROCUREMENT', recordId: grn.id,
      newValue: {
        grnNumber, po: po.poNumber,
        lines: lines.length,
        accepted: lines.reduce((s, l) => s + l.acceptedQty, 0),
        rejected: lines.reduce((s, l) => s + l.rejectedQty, 0),
        stockPosted: stockLines.reduce((s, l) => s + l.acceptedQty, 0),
        dispositions: Object.fromEntries(
          (['ASSET', 'INVENTORY', 'SERVICE', 'DO_NOT_ADD'] as GrnDisposition[]).map((d) => [
            d,
            lines.filter((l) => l.disposition === d).reduce((s, l) => s + l.acceptedQty, 0),
          ]),
        ),
        poStatus: newStatus,
        assetsCreated: assetsCreated.map((a) => a.assetCode),
        assetErrors,
      },
    });

    // Receiving is the moment the requester can act on: the PR requester was
    // never told anything after approval, and an office supply request that was
    // bought for needs its collection notice. Both come from the PO's PR.
    const pr = po.purchaseRequest;
    // F2: the notice names the store; a settings read failure must NOT fail
    // the receipt (the goods are already booked). Fall back to the default.
    let grnStoreName = storeNameOrDefault(null);
    try { grnStoreName = storeNameOrDefault((await this.procurementSettings.get()).storeName); } catch { /* default above */ }
    if (pr) {
      // "collect them from the store" only makes sense for goods: a service
      // line is accepted but has nothing to pick up, so it must not inflate
      // the count the requester reads
      const collectable = lines.filter((l) => l.disposition === 'INVENTORY' || l.disposition === 'ASSET').reduce((s, l) => s + l.acceptedQty, 0);
      await this.notifications.notify({
        userId: pr.request.requesterId, type: 'SUPPLY_READY_FOR_PICKUP',
        title:  fillTemplate((await resolveDriverTemplates(this.notifications)).poNtf01T, { p1: pr.request.docNumber }) ,
        // the requester only ever sees "approved", then silence — say plainly
        // that what they asked for has physically arrived and where it is
        body: collectable > 0
          ? fillTemplate((await resolveDriverTemplates(this.notifications)).poGoodsBodyCollect, { grn: grnNumber, count: collectable, po: po.poNumber, store: grnStoreName })
          : fillTemplate((await resolveDriverTemplates(this.notifications)).poGoodsBodyService, { grn: grnNumber, po: po.poNumber }),
        link: `/requests/${pr.request.id}`, requestId: pr.request.id,
      });
      const osr = pr.sourceSupplyRequest;
      if (osr) {
        // the PR is raised by whoever buys for the OSR; when that is the
        // requester themselves, one notice says it all
        if (osr.request.requesterId !== pr.request.requesterId) {
          await this.notifications.notify({
            userId: osr.request.requesterId, type: 'SUPPLY_PURCHASING',
            title:  fillTemplate((await resolveDriverTemplates(this.notifications)).poNtf02T, { p1: osr.request.docNumber }) ,
            body:  fillTemplate((await resolveDriverTemplates(this.notifications)).poNtf03B, { p1: grnNumber, p2: po.poNumber }) ,
            link: `/requests/${osr.request.id}`, requestId: osr.request.id,
          });
        }
        // the buying note the requester sees now carries the real source
        await this.prisma.officeSupplyRequest.update({
          where: { requestId: osr.requestId },
          data: { purchaseNote: `${grnNumber} · ${po.poNumber}` },
        });
      }
    }

    // P3-6 (Spec §17): this receipt may have finished the whole PR — flip it
    // to COMPLETED and send the one summary notice (tags + links included).
    let prCompleted = false;
    if (po.purchaseRequest) {
      try {
        prCompleted = (await this.maybeCompletePr(po.purchaseRequest.id, actor)) !== null;
      } catch (e) {
        this.logger.warn(`PR completion check failed after GRN ${grnNumber}: ${e instanceof Error ? e.message : e}`);
      }
    }

    return { ...grn, poStatus: newStatus, assetsCreated, assetErrors, ...(prCompleted ? { prCompleted: true } : {}) };
  }

  /**
   * P3-6 (Spec §17) — PR completion transition. The PR flips APPROVED →
   * COMPLETED once every one of its POs is settled (FULLY_RECEIVED / CLOSED /
   * CANCELLED), every received accepted unit carries a disposition record,
   * no GRN asset registration is still failing, and every asset registered
   * for the PR has its accounting fields (supplier / useful life /
   * depreciation — ND-6: before completion, not at the dock). On the flip
   * the requester gets ONE summary notice with the asset tags and the
   * GRN/PO links. Idempotent: a COMPLETED PR is never re-notified, and the
   * status flip is a conditional update so two racing calls cannot both send.
   * Returns the summary when this call flipped the PR, else null.
   */
  async maybeCompletePr(
    prId: string,
    actor: Actor,
  ): Promise<{ assetTags: string[]; assetLinks: string[]; grns: string[]; pos: string[] } | null> {
    const load = await this.prisma.purchaseRequest.findUnique({
      where: { id: prId },
      select: {
        id: true,
        request: { select: { id: true, docNumber: true, status: true, requesterId: true } },
        purchaseOrders: {
          select: {
            poNumber: true, status: true,
            items: { select: { id: true, quantity: true, assetId: true } },
            goodsReceipts: { select: { grnNumber: true, items: { select: { acceptedQty: true } } } },
          },
        },
      },
    });
    if (!load || load.request.status !== 'APPROVED') return null;
    const pos = load.purchaseOrders;
    if (pos.length === 0) return null;

    // every PO settled — received in full, or formally closed/cancelled
    const settled = pos.every((p) => ['FULLY_RECEIVED', 'CLOSED', 'CANCELLED'].includes(p.status));
    if (!settled) return null;

    // every ordered unit accounted for: accepted in full, or the PO closed /
    // cancelled with the remainder written off on the record. Every GRN line
    // carries its disposition (P3-5), so accepted units are disposed units.
    const orderedQty = pos.reduce((s, p) => s + p.items.reduce((a, i) => a + i.quantity, 0), 0);
    const acceptedQty = pos.reduce(
      (s, p) => s + p.goodsReceipts.reduce((a, g) => a + g.items.reduce((b, i) => b + i.acceptedQty, 0), 0), 0);
    const fullyAccounted = acceptedQty >= orderedQty ||
      pos.every((p) => ['CLOSED', 'CANCELLED'].includes(p.status));
    if (!fullyAccounted) return null;

    // no asset registration still failing on any of this PR's lines — a
    // durable failure row (ASSET_REGISTRATION_FAILED) counts until the line
    // is registered by hand (assetId set), which clears the block.
    const lineAssetId = new Map<string, string | null>();
    for (const p of pos) for (const i of p.items) lineAssetId.set(i.id, i.assetId);
    const failures = await this.prisma.auditLog.findMany({
      where: { action: 'ASSET_REGISTRATION_FAILED', recordId: { in: [...lineAssetId.keys()] } },
      select: { newValue: true },
    });
    const pendingFailure = failures.some((f) => {
      const v = f.newValue as { poItemId?: string } | null;
      return !v?.poItemId || !lineAssetId.get(v.poItemId);
    });
    if (pendingFailure) return null;

    // ND-6: accounting fields complete on EVERY unit this PR registered.
    // A GRN line can register N assets but the PO line's assetId back-reference
    // holds only the first — checking just that one completed multi-unit PRs
    // while units 2..N still lacked useful life. Assets now carry
    // purchaseOrderItemId provenance; pre-link rows are healed from the
    // ASSET_REGISTERED_ON_RECEIPT audit trail (codes stamped at registration).
    const lineIds = [...lineAssetId.keys()];
    let assets = lineIds.length
      ? await this.prisma.asset.findMany({
          where: { purchaseOrderItemId: { in: lineIds } },
          select: { id: true, assetCode: true, supplierId: true, usefulLifeYears: true, depreciationMethod: true, purchaseOrderItemId: true, status: true },
        })
      : []; // DISPOSED units are filtered out below (F1)
    assets = assets.filter((a) => a.status !== 'DISPOSED');
    const seen = new Set(assets.map((a) => a.id));
    const linkedIds = [...new Set([...lineAssetId.values()].filter(Boolean) as string[])];
    const unlinked = linkedIds.filter((id) => !seen.has(id));
    if (unlinked.length) {
      const extra = await this.prisma.asset.findMany({
        where: { id: { in: unlinked } },
        select: { id: true, assetCode: true, supplierId: true, usefulLifeYears: true, depreciationMethod: true, purchaseOrderItemId: true, status: true },
      });
      assets = [...assets, ...extra.filter((a) => a.status !== 'DISPOSED')]; // F1
      for (const a of extra) seen.add(a.id);
    }
    // heal: units registered before the link column existed carry no
    // purchaseOrderItemId and (except the first) no line back-reference, so
    // neither lookup above sees them. Their tags are on the receipt audit
    // rows (codes + poItemId): load those assets, stamp the link, and check
    // them like every other unit.
    //
    // Scoped (2026-12-14 review): the query reads ONLY this PR's rows. Every
    // receipt row keys its first unit in recordId, and that unit is loaded
    // above (linked, or the line's back-referenced first) — so one scoped
    // read by those asset ids covers both eras: new rows carry poItemId in
    // newValue (matched in memory to this PR's lines), old rows map back
    // through the back-reference map (line -> first unit). No audit scan.
    if (lineIds.length) {
      const firstUnitToLine = new Map<string, string>();
      for (const [lineId, firstId] of lineAssetId) if (firstId) firstUnitToLine.set(firstId, lineId);
      const healIds = [...new Set([...assets.map((a) => a.id), ...firstUnitToLine.keys()])];
      const regRows = healIds.length
        ? await this.prisma.auditLog.findMany({
            where: { action: 'ASSET_REGISTERED_ON_RECEIPT', recordId: { in: healIds } },
            select: { recordId: true, newValue: true },
          })
        : [];
      const codeToLine = new Map<string, string>();
      for (const r of regRows) {
        const v = r.newValue as { poItemId?: string; codes?: string[] } | null;
        const lineId = v?.poItemId ?? null;
        // old rows: recordId is the line's back-referenced first unit.
        const viaBackRef = !lineId && r.recordId
          ? firstUnitToLine.get(r.recordId) ?? null
          : null;
        const effectiveLine = lineId ?? viaBackRef;
        if (!effectiveLine || !lineIds.includes(effectiveLine)) continue;
        for (const code of v?.codes ?? []) if (!codeToLine.has(code)) codeToLine.set(code, effectiveLine);
      }
      const stamp = async (a: { id: string; assetCode: string; purchaseOrderItemId: string | null }, lineId: string) => {
        try {
          await this.prisma.asset.update({ where: { id: a.id }, data: { purchaseOrderItemId: lineId } });
          a.purchaseOrderItemId = lineId;
        } catch (e) {
          // best-effort heal: a failed stamp must not fail the completion check
          this.logger.warn(`asset link heal failed for ${a.assetCode}: ${e instanceof Error ? e.message : e}`);
        }
      };
      // already-loaded units that still lack the link (back-referenced firsts)
      for (const a of assets.filter((x) => !x.purchaseOrderItemId)) {
        const lineId = codeToLine.get(a.assetCode);
        if (lineId) await stamp(a, lineId);
      }
      // units no lookup saw yet: load by tag, stamp, and include in the check
      const missingCodes = [...codeToLine.keys()].filter((code) => !assets.some((a) => a.assetCode === code));
      if (missingCodes.length) {
        const found = await this.prisma.asset.findMany({
          where: { assetCode: { in: missingCodes } },
          select: { id: true, assetCode: true, supplierId: true, usefulLifeYears: true, depreciationMethod: true, purchaseOrderItemId: true, status: true },
        });
        for (const a of found.filter((x) => x.status !== 'DISPOSED')) { // F1: never heal dead units

          const lineId = codeToLine.get(a.assetCode);
          if (lineId) await stamp(a, lineId);
          assets.push(a);
        }
      }
    }
    const incomplete = assets.some(
      (a) => !a.supplierId || a.usefulLifeYears == null || !a.depreciationMethod?.trim());
    if (incomplete) return null;

    const assetTags = assets.map((a) => a.assetCode);
    // frontend assets page lives at /asset-register (no /assets/:id route):
    // link there with the tag as the search text instead of a dead route.
    const assetLinks = assets.map((a) => `/asset-register?q=${encodeURIComponent(a.assetCode)}`);
    const grns = pos.flatMap((p) => p.goodsReceipts.map((g) => g.grnNumber));
    const poNumbers = pos.map((p) => p.poNumber);

    // conditional flip: only the call that moves APPROVED → COMPLETED notifies
    const flipped = await this.prisma.requestDocument.updateMany({
      where: { id: load.request.id, status: 'APPROVED' },
      data: { status: 'COMPLETED' },
    });
    if (flipped.count === 0) return null;
    await this.prisma.purchaseRequest.update({ where: { id: load.id }, data: { completedAt: new Date() } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'PR_COMPLETED', module: 'PROCUREMENT', recordId: load.request.id,
      oldValue: { status: 'APPROVED' },
      newValue: { status: 'COMPLETED', assetTags, grns, pos: poNumbers, orderedQty, acceptedQty, disposedQty: acceptedQty },
    });
    try {
      await this.notifications.notify({
        userId: load.request.requesterId, type: 'PR_COMPLETED',
        title:  fillTemplate((await resolveDriverTemplates(this.notifications)).poNtf04T, { p1: load.request.docNumber }) ,
        body: fillTemplate((await resolveDriverTemplates(this.notifications)).poRequestCompleteBody, {
          doc: load.request.docNumber, accepted: acceptedQty, receiptCount: grns.length,
          grns: grns.join(', ') || 'none', poCount: poNumbers.length, pos: poNumbers.join(', '),
          assets: assetTags.length ? ` Asset tag(s): ${assetTags.join(', ')}.` : '',
        }),
        link: `/requests/${load.request.id}`, requestId: load.request.id,
      });
    } catch (e) {
      // the flip already happened; a lost notice must not hide it — keep the reason
      this.logger.warn(`PR completion notice failed for ${load.request.docNumber}: ${e instanceof Error ? e.message : e}`);
    }
    return { assetTags, assetLinks, grns, pos: poNumbers };
  }

  private normalizePoItem(it: PoItemInput, idx: number) {
    const description = (it.description ?? '').trim();
    if (!description) throw new BadRequestException(`Item ${idx + 1}: description is required`);
    const quantity = Math.floor(Number(it.quantity));
    if (!Number.isFinite(quantity) || quantity < 1) throw new BadRequestException(`Item ${idx + 1}: quantity must be at least 1`);
    const unitPrice = Number(it.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new BadRequestException(`Item ${idx + 1}: unit price must be a positive number`);
    const accountId = (it.accountId ?? '').trim();
    if (!accountId) throw new BadRequestException(`Item ${idx + 1}: account is required (pick the account this purchase is charged to)`);
    return {
      description,
      inventoryItemId: it.inventoryItemId || undefined,
      quantity,
      unit: it.unit?.trim() || undefined,
      unitPrice,
      accountId,
    };
  }
}
