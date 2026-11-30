import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { NumberingService } from '../numbering/numbering.service';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../org/org.service';
import { maskSupplierIdentity } from './ap-visibility';

export interface InvoiceItemInput {
  description: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  accountId?: string;
  assetId?: string;
}

export interface CreateInvoiceInput {
  supplierId: string;
  supplierInvoiceNumber: string;
  invoiceDate: string;
  dueDate?: string;
  purchaseOrderId?: string;
  goodsReceiptId?: string;
  tax?: number;
  note?: string;
  items: InvoiceItemInput[];
}

/** §25 — invoice lifecycle aligned to the accounting flow. */
const INVOICE_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ['SUBMITTED', 'CANCELLED'],
  SUBMITTED: ['APPROVED', 'REJECTED'],
  APPROVED: ['POSTED', 'CANCELLED'],
  POSTED: [],
  REJECTED: ['DRAFT'],
  CANCELLED: [],
};

/** Tolerance for unit-price comparison (MMK has no minor unit; 0.01 buys precision). */
const PRICE_TOLERANCE = 0.011;

/**
 * Procurement Phase 4 (roadmap R6, design §22–25): vendor invoices + the
 * three-way match.
 *
 * §35 controls implemented here:
 *  • Control 3 — GRN check: SUBMIT requires a PO, and the PO must have at
 *    least one GRN (warning/hold → invoice cannot proceed to approval
 *    against phantom deliveries).
 *  • Control 4 — invoice ≤ PO amount: routed into the match verdict.
 *  • Control 5 — duplicate invoice: UNIQUE (supplierId, supplierInvoiceNumber).
 *
 * Three-way match (§23) compares per description line:
 *   PO ordered qty + PO price  ←→  GRN accepted qty  ←→  invoice billed
 * Verdicts: MATCHED / PARTIAL_MATCH / MISMATCH (+ NO_MATCH when no PO link).
 * Mismatches block approval — Resolve first (§25 "Resolve" branch).
 */
@Injectable()
export class InvoicesService {
  constructor(
    private prisma: PrismaService,
    private numbering: NumberingService,
    private audit: AuditService,
  ) {}

  async list(params: { page: number; pageSize: number; status?: string }, maskSupplier = false) {
    const where = params.status ? { status: params.status } : undefined;
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        include: {
          supplier: { select: { id: true, name: true } },
          purchaseOrder: { select: { id: true, poNumber: true, status: true } },
          items: true,
          // the list flags POSTED bills that still have no paper on file
          _count: { select: { attachments: true } },
        },
      }),
    ]);
    if (maskSupplier) rows.forEach(maskSupplierIdentity);
    return { items: rows, total, page: params.page, pageSize: params.pageSize };
  }

  async byId(id: string, maskSupplier = false) {
    const inv = await this.prisma.invoice.findUnique({
      where: { id },
      include: {
        // id + name only: the invoice screen never shows the vendor's contact
        // details, and keeping them out of this payload means the read-only leg
        // has nothing sensitive to mask beyond the name
        supplier: { select: { id: true, name: true } },
        purchaseOrder: {
          select: {
            id: true, poNumber: true, status: true, orderDate: true,
            items: true,
            goodsReceipts: { select: { id: true, grnNumber: true, receivedAt: true, items: true } },
          },
        },
        goodsReceipt: { select: { id: true, grnNumber: true, receivedAt: true } },
        createdBy: { select: { fullName: true } },
        items: { orderBy: { id: 'asc' } },
        // bill photo / PDF and supporting papers (no stored file name or path —
        // the bytes are only served by the guarded download route)
        attachments: {
          select: { id: true, filename: true, mimeType: true, size: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        },
        // v2 P1-1: the payment panel — every payment row plus the petty-cash
        // expenses behind them, so the screen can show what was paid, when and
        // from which pot of money.
        payments: {
          select: {
            id: true, paymentNumber: true, date: true, amount: true, method: true,
            reference: true, note: true, fundingSource: true, payerName: true,
            pettyCashTransactionId: true,
            createdBy: { select: { fullName: true, username: true } },
          },
          orderBy: { date: 'asc' },
        },
        pettyCashExpenses: {
          select: {
            id: true, code: true, date: true, amount: true, payee: true,
            payment: { select: { paymentNumber: true } },
          },
          orderBy: { date: 'asc' },
        },
      },
    });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (maskSupplier) maskSupplierIdentity(inv);
    return inv;
  }

  async create(data: CreateInvoiceInput, actor: Actor) {
    return this.createWithStatus(data, actor, 'DRAFT');
  }

  /** create + immediately submit (same validation path, one audited act). */
  async createAndSubmit(data: CreateInvoiceInput, actor: Actor) {
    return this.createWithStatus(data, actor, 'SUBMITTED');
  }

  private async createWithStatus(data: CreateInvoiceInput, actor: Actor, status: 'DRAFT' | 'SUBMITTED') {
    if (!data.items?.length) throw new BadRequestException('At least one invoice line is required');

    const supplier = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
    if (!supplier || !supplier.isActive) throw new BadRequestException('A valid, active supplier is required');

    const supplierInvoiceNumber = data.supplierInvoiceNumber?.trim();
    if (!supplierInvoiceNumber) throw new BadRequestException("The vendor's invoice number is required");
    // Control 5 (§35): duplicate vendor bill guard
    const dup = await this.prisma.invoice.findFirst({
      where: { supplierId: data.supplierId, supplierInvoiceNumber },
      select: { invoiceNumber: true, status: true },
    });
    if (dup) {
      throw new ConflictException(`Duplicate invoice: supplier ${supplier.name} already has ${dup.invoiceNumber} (${dup.status}) for bill #${supplierInvoiceNumber}`);
    }

    const items = data.items.map((it, idx) => this.normalizeItem(it, idx));
    const subtotal = items.reduce((s, it) => s + it.quantity * it.unitPrice, 0);
    const tax = Number(data.tax ?? 0);
    if (!Number.isFinite(tax) || tax < 0) throw new BadRequestException('Tax must be a non-negative number');
    const total = subtotal + tax;

    if (data.purchaseOrderId) {
      const po = await this.prisma.purchaseOrder.findUnique({ where: { id: data.purchaseOrderId } });
      if (!po) throw new NotFoundException('Purchase order not found');
      if (!['APPROVED', 'SENT_TO_VENDOR', 'PARTIALLY_RECEIVED', 'FULLY_RECEIVED', 'CLOSED'].includes(po.status)) {
        throw new BadRequestException(`PO ${po.poNumber} is ${po.status} — invoices reference an active PO`);
      }
    }
    if (data.goodsReceiptId) {
      const grn = await this.prisma.goodsReceipt.findUnique({ where: { id: data.goodsReceiptId } });
      if (!grn) throw new NotFoundException('GRN not found');
      if (data.purchaseOrderId && grn.purchaseOrderId !== data.purchaseOrderId) {
        throw new BadRequestException('The linked GRN belongs to a different PO');
      }
    }

    // dates are client input: an unparsable one must not surface as a Prisma 500,
    // and a bill cannot be due before it was issued
    const invoiceDate = new Date(data.invoiceDate);
    if (Number.isNaN(invoiceDate.getTime())) throw new BadRequestException('Invoice date is required (YYYY-MM-DD)');
    const dueDate = data.dueDate ? new Date(data.dueDate) : null;
    if (dueDate && Number.isNaN(dueDate.getTime())) throw new BadRequestException('Due date is not a valid date');
    if (dueDate && dueDate.getTime() < invoiceDate.getTime()) {
      throw new BadRequestException('Due date cannot be before the invoice date');
    }

    const inv = await this.prisma.invoice.create({
      data: {
        invoiceNumber: await this.numbering.next('INV'),
        supplierInvoiceNumber,
        supplierId: data.supplierId,
        status,
        // a created-to-submit invoice was submitted now: stamp it so the
        // register's submitted column is not blank until someone re-submits
        submittedAt: status === 'SUBMITTED' ? new Date() : undefined,
        invoiceDate,
        dueDate: dueDate ?? undefined,
        purchaseOrderId: data.purchaseOrderId || undefined,
        goodsReceiptId: data.goodsReceiptId || undefined,
        subtotal,
        tax,
        total,
        note: data.note?.trim() || undefined,
        createdById: actor.userId,
        items: {
          create: items.map((it) => ({
            description: it.description,
            quantity: it.quantity,
            unit: it.unit,
            unitPrice: it.unitPrice,
            accountId: it.accountId || undefined,
            assetId: it.assetId || undefined,
          })),
        },
      },
      include: { items: true },
    });

    // a created-to-submit invoice computes its match immediately; return the
    // row as it stands after that write (status verdict + submittedAt), not the
    // stale pre-match snapshot the INSERT returned
    let saved = inv;
    if (status === 'SUBMITTED') {
      await this.recomputeMatch(inv.id);
      const fresh = await this.prisma.invoice.findUnique({ where: { id: inv.id }, include: { items: true } });
      if (fresh) saved = fresh;
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: status === 'DRAFT' ? 'INVOICE_CREATED' : 'INVOICE_CREATED_SUBMITTED',
      module: 'PROCUREMENT', recordId: inv.id,
      newValue: { invoiceNumber: inv.invoiceNumber, supplier: supplier.name, supplierBillNo: supplierInvoiceNumber, total, items: items.length },
    });
    return saved;
  }

  /** §23 — recompute the three-way match for an invoice (persisted for the UI). */
  async recomputeMatch(invoiceId: string) {
    const inv = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { items: true, purchaseOrder: { include: { items: true, goodsReceipts: { include: { items: true } } } } },
    });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (!inv.purchaseOrder) {
      return this.prisma.invoice.update({
        where: { id: invoiceId },
        data: { matchStatus: 'NO_MATCH', matchDetail: { reason: 'No PO reference — service/direct bill, not matched' } },
      });
    }

    const po = inv.purchaseOrder;
    // GRN accepted qty per PO line across ALL GRNs of the PO
    const accepted = new Map<string, number>();
    for (const g of po.goodsReceipts) for (const gi of g.items) {
      accepted.set(gi.poItemId, (accepted.get(gi.poItemId) ?? 0) + gi.acceptedQty);
    }

    // A bill may repeat one PO line's description across several lines (two
    // batches, two prices). Each line used to be matched on its own, so two
    // lines of 10 against an order of 10 both looked fine and the bill read as
    // MATCHED at twice the ordered amount. Billing is accumulated per PO line
    // (description-keyed, same rule as the PO match above).
    const billedQty = new Map<string, number>();
    const billedAmount = new Map<string, number>();

    const lines = inv.items.map((item) => {
      // PO/GRN side is keyed by description (PO has no productId; this
      // organisation writes descriptions identically on PR → PO → invoice)
      const poItem = [...po.items]
        .find((p) => p.description.localeCompare(item.description, undefined, { sensitivity: 'base' }) === 0);
      const key = poItem?.id ?? `unmatched:${item.description.trim().toLowerCase()}`;
      const lineQty = (billedQty.get(key) ?? 0) + item.quantity;
      const lineAmount = (billedAmount.get(key) ?? 0) + item.quantity * Number(item.unitPrice);
      billedQty.set(key, lineQty);
      billedAmount.set(key, lineAmount);

      const grnAccepted = poItem ? (accepted.get(poItem.id) ?? 0) : 0;
      const ordered = poItem?.quantity ?? 0;
      const poPrice = Number(poItem?.unitPrice ?? 0);

      const priceOk = poPrice > 0 && Math.abs(Number(item.unitPrice) - poPrice) <= PRICE_TOLERANCE * Math.max(poPrice, 1);
      const amountTolerance = Math.max(ordered * poPrice * 0.01, 100); // §22-style small rounding window
      const invoiceTooHigh = lineAmount > ordered * poPrice + amountTolerance;

      // §23 quantity ladder: billing more than GRN-accepted (in total, across
      // this bill's lines for that PO line) is a hard MISMATCH; billing exactly
      // what was ordered is a MATCH when the delivery is complete and a
      // legitimate PARTIAL_MATCH while deliveries are still under way.
      const billedBeyondReceived = lineQty > grnAccepted;
      const deliveryComplete = grnAccepted >= ordered;

      let lineStatus: 'MATCHED' | 'PARTIAL_MATCH' | 'MISMATCH';
      if (billedBeyondReceived || !priceOk || invoiceTooHigh) lineStatus = 'MISMATCH';
      else if (deliveryComplete && lineQty === ordered) lineStatus = 'MATCHED';
      else lineStatus = 'PARTIAL_MATCH';

      return {
        description: item.description,
        invoiceQty: item.quantity, invoiceUnitPrice: Number(item.unitPrice),
        billedQty: lineQty,
        orderedQty: ordered, grnAcceptedQty: grnAccepted, poUnitPrice: poPrice,
        priceOk, invoiceTooHigh, billedBeyondReceived,
        status: lineStatus,
      };
    });

    // §23 verdict: any hard violation (billed > received, price ≠ PO,
    // invoice over PO line amount) → MISMATCH; otherwise PARTIAL_MATCH if
    // deliveries are still under way, MATCHED when every line is complete.
    const hasMismatch = lines.some((l) => l.status === 'MISMATCH');
    const hasPartial = lines.some((l) => l.status === 'PARTIAL_MATCH');
    const status = hasMismatch ? 'MISMATCH' : hasPartial ? 'PARTIAL_MATCH' : 'MATCHED';

    return this.prisma.invoice.update({
      where: { id: invoiceId },
      data: { matchStatus: status, matchDetail: { lines } },
    });
  }

  async transition(id: string, action: 'submit' | 'approve' | 'reject' | 'post' | 'cancel' | 'redraft', actor: Actor) {
    const inv = await this.prisma.invoice.findUnique({ where: { id } });
    if (!inv) throw new NotFoundException('Invoice not found');

    const next: Record<string, { to: string; stamp?: string } | undefined> = {
      submit: { to: 'SUBMITTED', stamp: 'submittedAt' },
      approve: { to: 'APPROVED', stamp: 'approvedAt' },
      reject: { to: 'REJECTED', stamp: 'rejectedAt' },
      post: { to: 'POSTED', stamp: 'postedAt' },
      cancel: { to: 'CANCELLED' },
      redraft: { to: 'DRAFT' },
    };
    const target = next[action];
    if (!target) throw new BadRequestException('Unknown action');
    if (!INVOICE_TRANSITIONS[inv.status]?.includes(target.to)) {
      throw new ConflictException(`Cannot ${action} an invoice in status ${inv.status}`);
    }

    // v2 BR-14: recorded money keeps the bill alive. Cancelling or rejecting an
    // invoice that already has payments would leave the ledger counting money
    // against a void document, so the payments must be removed first — an
    // explicit, audited step, never a side effect of a status change.
    if ((target.to === 'CANCELLED' || target.to === 'REJECTED') && Number(inv.paidAmount) > 0) {
      throw new ConflictException(
        `Invoice ${inv.invoiceNumber} has ${Number(inv.paidAmount).toLocaleString()} MMK recorded as paid — remove the payment(s) first`,
      );
    }

    // Control 3 (§35): GRN check at submission — invoice needs a PO with at least one GRN
    if (action === 'submit') {
      if (!inv.purchaseOrderId) {
        throw new ConflictException('Submit requires a linked PO (Control 3 — GRN check / hold)');
      }
      const grnCount = await this.prisma.goodsReceipt.count({ where: { purchaseOrderId: inv.purchaseOrderId } });
      if (grnCount === 0) {
        throw new ConflictException('No GRN on the linked PO — invoice held (Control 3). Record a GRN first');
      }
      // Control 4 (§35): invoice total must not exceed PO total
      if (inv.purchaseOrderId) {
        const po = await this.prisma.purchaseOrder.findUnique({
          where: { id: inv.purchaseOrderId },
          include: { items: true },
        });
        const poTotal = (po?.items ?? []).reduce((s, i) => s + Number(i.unitPrice) * i.quantity, 0);
        if (Number(inv.total) > poTotal + 0.01) {
          throw new ConflictException(`Invoice total ${inv.total} exceeds PO amount ${poTotal} (Control 4) — adjust the bill`);
        }
      }
      await this.recomputeMatch(id);
    }

    // GLG ERP §W1 — an invoice with recorded money cannot be cancelled out from
    // under the payments: delete the payments (audited) first, then cancel.
    if (action === 'cancel') {
      const payCount = await this.prisma.payment.count({ where: { invoiceId: id } });
      if (payCount > 0) {
        throw new ConflictException(`Invoice has ${payCount} recorded payment(s) — delete them first (Payments page) before cancelling`);
      }
    }

    // §25 approval gate: only MATCHED / PARTIAL_MATCH invoices may be approved.
    // MISMATCH routes to review (Reject → resolve → redraft → resubmit).
    if (action === 'approve') {
      // the verdict is computed at submission time; deliveries and receipts may
      // have moved since, so approval reads a freshly computed match instead of
      // the stale snapshot stored on the row
      const fresh = await this.recomputeMatch(id);
      const matchStatus = fresh.matchStatus ?? 'NOT RUN';
      if (!['MATCHED', 'PARTIAL_MATCH'].includes(matchStatus)) {
        throw new ConflictException(`Approval blocked — 3-way match is ${matchStatus} (§25). Resolve the mismatch, then resubmit`);
      }
    }

    const updated = await this.prisma.invoice.update({
      where: { id },
      data: { status: target.to, ...(target.stamp ? { [target.stamp]: new Date() } : {}) },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: `INVOICE_${action.toUpperCase()}`, module: 'PROCUREMENT', recordId: id,
      oldValue: { status: inv.status, match: inv.matchStatus },
      newValue: { status: target.to, match: updated.matchStatus },
    });
    // §14.5 — a POSTED invoice is money actually spent: every line tagged with
    // an asset flows into the asset cost ledger, so the asset page and the
    // finance side read the same numbers instead of two parallel histories.
    if (action === 'post') await this.recordAssetCosts(id);
    return updated;
  }

  /**
   * §14.5 — copy the posted invoice's asset-tagged lines into `asset_costs`.
   * `createMany(..., skipDuplicates)` plus the (sourceType, sourceId) unique
   * index makes it idempotent: the same line can never be counted twice.
   * The purchase price of the asset itself is NOT written here — that is
   * Asset.purchaseCost (set when the asset was registered).
   */
  private async recordAssetCosts(invoiceId: string) {
    const inv = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { items: true },
    });
    if (!inv) return;
    const rows = inv.items
      .filter((it) => !!it.assetId)
      .map((it) => ({
        assetId: it.assetId as string,
        date: inv.invoiceDate,
        kind: 'PURCHASE',
        amount: Number(it.unitPrice) * it.quantity,
        quantity: it.quantity,
        accountId: it.accountId,
        supplierId: inv.supplierId,
        description: `${it.description} — ${inv.invoiceNumber}`,
        sourceType: 'INVOICE',
        sourceId: it.id,
        createdById: inv.createdById,
      }));
    if (!rows.length) return;
    await this.prisma.assetCost.createMany({ data: rows, skipDuplicates: true });
  }

  /**
   * Remove a CANCELLED invoice and its lines — the audited cleanup for a bill
   * recorded by mistake. Cancelling is the gate: money already recorded against
   * the bill, or asset cost rows booked from it, is history the ledger depends
   * on, so those invoices stay.
   */
  async remove(id: string, actor: Actor) {
    const inv = await this.prisma.invoice.findUnique({
      where: { id },
      include: {
        supplier: { select: { name: true } },
        items: { select: { id: true } },
        payments: { select: { id: true } },
      },
    });
    if (!inv) throw new NotFoundException('Invoice not found');
    if (inv.status !== 'CANCELLED') {
      throw new ConflictException(`Invoice ${inv.invoiceNumber} is ${inv.status} — cancel it first, then delete`);
    }
    if (inv.payments.length) {
      throw new ConflictException(`Invoice has ${inv.payments.length} recorded payment(s) — delete them first (Payments page)`);
    }
    const itemIds = inv.items.map((i) => i.id);
    if (itemIds.length) {
      const costs = await this.prisma.assetCost.count({
        where: { sourceType: 'INVOICE', sourceId: { in: itemIds } },
      });
      if (costs) {
        throw new ConflictException('Asset cost rows were booked from this invoice — it cannot be deleted');
      }
    }
    await this.prisma.invoice.delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'INVOICE_DELETED', module: 'PROCUREMENT', recordId: id,
      oldValue: {
        invoiceNumber: inv.invoiceNumber, supplier: inv.supplier.name,
        supplierInvoiceNumber: inv.supplierInvoiceNumber, total: Number(inv.total),
        status: inv.status, invoiceDate: inv.invoiceDate,
      },
      severity: 'WARNING',
    });
    return { success: true, invoiceNumber: inv.invoiceNumber };
  }

  private normalizeItem(it: InvoiceItemInput, idx: number) {
    const description = (it.description ?? '').trim();
    if (!description) throw new BadRequestException(`Line ${idx + 1}: description is required`);
    const quantity = Math.floor(Number(it.quantity));
    if (!Number.isFinite(quantity) || quantity < 1) throw new BadRequestException(`Line ${idx + 1}: quantity must be at least 1`);
    const unitPrice = Number(it.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new BadRequestException(`Line ${idx + 1}: unit price must be a positive number`);
    return {
      description,
      quantity,
      unit: it.unit?.trim() || undefined,
      unitPrice,
      accountId: it.accountId || undefined,
      assetId: it.assetId || undefined,
    };
  }
}
