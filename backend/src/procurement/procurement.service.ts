import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { NumberingService } from '../numbering/numbering.service';
import { AuditService } from '../audit/audit.service';
import { auditContext } from '../audit/request-context';
import { Actor } from '../org/org.service';
import { normalizePurchaseType } from './purchase-types';
import { PermissionsService } from '../auth/permissions.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WorkflowService } from '../workflow/workflow.service';
import { DepartmentHeadsService } from '../org/department-heads.service';
import { ProcurementSettingsService, ProcurementUiSettings } from './procurement-settings.service';

import { fillTemplate } from '../settings/odo-reject-templates';
import { resolveDriverTemplates } from '../settings/driver-templates';
/** Every WorkflowStatus value — the only statuses /procurement/requests filters by. */
const DOC_STATUSES = [
  'DRAFT', 'SUBMITTED', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED',
  'CANCELLED', 'ON_HOLD', 'IN_PROGRESS', 'COMPLETED', 'CLOSED',
];

export interface PrItemInput {
  description: string;
  quantity: number;
  unit: string; // spec section 3 \u2014 Unit is mandatory
  /** null/undefined = the requester asked Administration to estimate it */
  estimatedUnitPrice?: number | null;
  /** Req 4 — Category typed by the requester (per line) */
  category?: string;
  accountId?: string;
  assetId?: string;
  /** Test 7 — the existing line's id when the edit form sends it back. The
   *  update path then keeps that row (same id) and changes only the fields
   *  that differ; a different/empty id creates, a missing old line deletes. */
  id?: string;
}

/** ND-8 / D16 stage names (spec §9) — a pure derivation, never stored.
 *  One place decides the name, so the API, the list page and the detail
 *  panel always show the same word. The shared WorkflowStatus enum and
 *  every stored row stay untouched; `stage` is computed on read from the
 *  fields that already prove where the PR stands:
 *   - document status (DRAFT / PENDING_APPROVAL / APPROVED / COMPLETED / …)
 *   - the IT gate (itReviewStatus RETURNED means revision is required)
 *   - whether every line carries an estimate (pricingPending)
 *   - revisionNo (a returned PR that was revised again and re-pends is
 *     still revision_required until IT re-approves it)
 * `poStatuses` is optional: when the caller loaded the PR's PO statuses,
 * the late stages follow the purchase order (purchasing /
 * partially_received / completed); without it, APPROVED reads purchasing
 * until the document itself flips to COMPLETED.
 */
export type PrStage =
  | 'draft'
  | 'revision_required'
  | 'pending_estimation'
  | 'it_reviewed'
  | 'dept_approved'
  | 'branch_approved'
  | 'purchasing'
  | 'partially_received'
  | 'fully_received'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'closed';

export function prStageOf(input: {
  status: string;
  itReviewStatus?: string | null;
  revisionNo?: number | null;
  pricingPending?: boolean;
  poStatuses?: string[] | null;
}): PrStage {
  const { status, itReviewStatus, revisionNo } = input;
  switch (status) {
    case 'DRAFT': {
      // an IT return that nobody has answered yet — and, once the requester
      // revised it (revisionNo > 0) but IT has not re-approved, the same name:
      // the PR is still waiting for its revision (test: revision loop memory)
      const returned = itReviewStatus === 'RETURNED' || ((revisionNo ?? 0) > 0 && itReviewStatus === 'PENDING');
      if (returned) return 'revision_required';
      if (input.pricingPending) return 'pending_estimation';
      if (itReviewStatus === 'PENDING') return 'it_reviewed';
      return 'draft';
    }
    case 'PENDING_APPROVAL':
      // the chain decides dept vs branch vs admin — no stored field proves
      // which level is live, so the generic in-approval name is the honest one
      return 'dept_approved';
    case 'APPROVED': {
      const pos = input.poStatuses ?? [];
      if (pos.includes('PARTIALLY_RECEIVED')) return 'partially_received';
      if (pos.length > 0 && pos.every((s) => ['FULLY_RECEIVED', 'CLOSED'].includes(s))) return 'fully_received';
      return 'purchasing';
    }
    case 'COMPLETED':
      return 'completed';
    case 'REJECTED':
      return 'rejected';
    case 'CANCELLED':
      return 'cancelled';
    case 'CLOSED':
      return 'closed';
    default:
      // SUBMITTED / IN_PROGRESS / ON_HOLD and anything unforeseen: the PR is
      // on its way through approval, like PENDING_APPROVAL
      return 'dept_approved';
  }
}

export interface CreatePrInput {
  title?: string;
  justification: string; // spec §3.1 — always mandatory
  requiredDate?: string;
  priority?: string;
  budgetCode?: string;
  /** §W4 — NORMAL / EMERGENCY / DIRECT / PETTY_CASH (+ reason for the exceptions). */
  purchaseType?: string;
  purchaseReason?: string;
  /** Office supply request this PR is buying for (OSR → PR → PO → GRN chain). */
  sourceSupplyRequestId?: string;
  /** the requester does not know the prices — lines may be blank for pricing */
  askForPricing?: boolean;
  items: PrItemInput[];
}

/**
 * Procurement — Purchase Request (design §5–7, phase P1) + RFQ/Quotation
 * (design §11–14, phase P3/P4).
 *
 * The approval side lives on RequestDocument (docType = PURCHASE_REQUEST,
 * doc number PR-…, multi-level approval via the shared workflow engine). A
 * quotation request (RFQ-…) is its own record with no approval step. This
 * service carries the procurement-specific fields for both.
 */
@Injectable()
export class ProcurementService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private numbering: NumberingService,
    private permissions: PermissionsService,
    private notifications: NotificationsService,
    private workflow: WorkflowService,
    private settings: ProcurementSettingsService,
    // optional: IT head resolution for the P3-1 gate (unit tests omit it)
    private heads?: DepartmentHeadsService,
  ) {}

  /**
   * Req 1 (P1-2): the global setting decides whether the requester may type
   * prices. OFF = Administration estimates every line, so a request that still
   * carries prices is refused (silently dropping them would hide the mistake).
   * Returns whether requester pricing is allowed.
   */
  private async requesterPricingAllowed(items: PrItemInput[], trusted: boolean, ui: ProcurementUiSettings): Promise<boolean> {
    if (trusted) return true;
    if (ui.requesterPricing) return true;
    const priced = items.find((i) => Number(i.estimatedUnitPrice) > 0);
    if (priced) {
      throw new BadRequestException(
        `Requesters cannot set prices — Administration estimates them (line: ${priced.description})`,
      );
    }
    return false;
  }

  /**
   * Spec S3/S3.1 (P1-1): Purpose/justification is always mandatory. For URGENT
   * the required date is mandatory and must not be before the submission date
   * (today). NORMAL required date is optional but, if given, must be a valid
   * ISO date and not in the past.
   */
  private validatePrHeader(data: CreatePrInput): { priority: 'NORMAL' | 'URGENT'; requiredDate: Date | undefined } {
    const justification = (data.justification ?? '').trim();
    if (!justification) throw new BadRequestException('Purpose / justification is required');
    const priority = (data.priority === 'URGENT' ? 'URGENT' : 'NORMAL') as 'NORMAL' | 'URGENT';
    let requiredDate: Date | undefined;
    if (data.requiredDate) {
      requiredDate = new Date(data.requiredDate);
      if (Number.isNaN(requiredDate.getTime())) throw new BadRequestException('Invalid requiredDate');
    }
    if (priority === 'URGENT' && !requiredDate) {
      throw new BadRequestException('Required date is mandatory for URGENT purchase requests');
    }
    if (requiredDate) {
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const reqDay = new Date(requiredDate.getFullYear(), requiredDate.getMonth(), requiredDate.getDate());
      if (reqDay < startOfToday) {
        throw new BadRequestException('Required date must not be before the submission date');
      }
    }
    return { priority, requiredDate };
  }

  // ---------- master lookups (form pickers) ----------
  listAccounts(activeOnly = true) {
    return this.prisma.account.findMany({
      where: activeOnly ? { active: true } : undefined,
      orderBy: { name: 'asc' },
      include: { category: true },
    });
  }

  listAssets() {
    return this.prisma.asset.findMany({
      orderBy: { assetCode: 'asc' },
      include: { category: true, location: true },
    });
  }

  // ---------- chart of accounts (Settings → Accounts; CRUD master data) ----------
  listAccountCategories() {
    return this.prisma.accountCategory.findMany({ orderBy: { name: 'asc' } });
  }

  /** §39 asset-registration pickers (Register asset from a PO line). */
  listAssetCategories() {
    return this.prisma.assetCategory.findMany({ orderBy: { name: 'asc' } });
  }

  listAssetLocations() {
    return this.prisma.location.findMany({ orderBy: { name: 'asc' } });
  }

  async createAccount(
    data: { code?: string; name: string; categoryId?: string; active?: boolean },
    actor: Actor,
  ) {
    const code = data.code?.trim() || null;
    if (code) {
      const taken = await this.prisma.account.findUnique({ where: { code } });
      if (taken) throw new ConflictException(`Account code "${code}" already exists`);
    }
    if (data.categoryId) {
      const cat = await this.prisma.accountCategory.findUnique({ where: { id: data.categoryId } });
      if (!cat) throw new BadRequestException('Unknown account category');
    }
    const account = await this.prisma.account.create({
      data: {
        code,
        name: data.name.trim(),
        categoryId: data.categoryId || null,
        active: data.active ?? true,
      },
      include: { category: true },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ACCOUNT_CREATED', module: 'PROCUREMENT', recordId: account.id,
      newValue: { code, name: account.name, category: account.category?.name, active: account.active },
    });
    return account;
  }

  async updateAccount(
    id: string,
    data: { code?: string; name?: string; categoryId?: string; active?: boolean },
    actor: Actor,
  ) {
    const prev = await this.prisma.account.findUnique({ where: { id }, include: { category: true } });
    if (!prev) throw new NotFoundException('Account not found');
    // code: undefined = keep, '' = clear, other = set (unique check against the rest of the chart)
    const code = data.code === undefined ? prev.code : (data.code.trim() || null);
    if (code && code !== prev.code) {
      const taken = await this.prisma.account.findUnique({ where: { code } });
      if (taken) throw new ConflictException(`Account code "${code}" already exists`);
    }
    if (data.categoryId) {
      const cat = await this.prisma.accountCategory.findUnique({ where: { id: data.categoryId } });
      if (!cat) throw new BadRequestException('Unknown account category');
    }
    const account = await this.prisma.account.update({
      where: { id },
      data: {
        ...(data.code !== undefined ? { code } : {}),
        ...(data.name !== undefined ? { name: data.name.trim() } : {}),
        ...(data.categoryId !== undefined ? { categoryId: data.categoryId || null } : {}),
        ...(data.active !== undefined ? { active: data.active } : {}),
      },
      include: { category: true },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ACCOUNT_UPDATED', module: 'PROCUREMENT', recordId: id,
      oldValue: { code: prev.code, name: prev.name, category: prev.category?.name, active: prev.active },
      newValue: { code: account.code, name: account.name, category: account.category?.name, active: account.active },
    });
    return account;
  }

  /**
   * Hard delete only when the account has NO history (PR/PO/invoice lines,
   * monthly budgets) — same audit-integrity rule as user deletion. Accounts
   * WITH history must be deactivated (active=false) instead, so old documents
   * keep pointing at a real row and the account leaves every form picker.
   */
  async deleteAccount(id: string, actor: Actor) {
    const account = await this.prisma.account.findUnique({
      where: { id },
      include: { _count: { select: { prItems: true, poItems: true, invoiceItems: true, monthlyBudgets: true } } },
    });
    if (!account) throw new NotFoundException('Account not found');
    const c = account._count;
    const usedIn: string[] = [];
    if (c.prItems) usedIn.push(`${c.prItems} purchase-request line${c.prItems === 1 ? '' : 's'}`);
    if (c.poItems) usedIn.push(`${c.poItems} PO line${c.poItems === 1 ? '' : 's'}`);
    if (c.invoiceItems) usedIn.push(`${c.invoiceItems} invoice line${c.invoiceItems === 1 ? '' : 's'}`);
    if (c.monthlyBudgets) usedIn.push(`${c.monthlyBudgets} monthly budget${c.monthlyBudgets === 1 ? '' : 's'}`);
    if (usedIn.length) {
      throw new ConflictException(
        `Account "${account.code ? `${account.code} — ` : ''}${account.name}" is used by ${usedIn.join(', ')} — deactivate it instead of deleting (audit integrity)`,
      );
    }
    await this.prisma.account.delete({ where: { id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ACCOUNT_DELETED', module: 'PROCUREMENT', recordId: id,
      oldValue: { code: account.code, name: account.name, active: account.active },
    });
    return { id, deleted: true };
  }

  // ---------- purchase requests ----------
  /**
   * Lists PRs — every requester sees their own; procurement.read sees all.
   * procurement.manage without procurement.read sees its own plus every
   * APPROVED request (the ones it can turn into an RFQ / PO).
   */
  async list(params: { page: number; pageSize: number; status?: string; canReadAll: boolean; seeApprovedAll?: boolean; actor: Actor }) {
    // WorkflowStatus is a Prisma enum: an unknown filter used to reach the
    // query and come back as a 500 instead of "no such filter".
    if (params.status && !DOC_STATUSES.includes(params.status)) {
      throw new BadRequestException(`Unknown status filter "${params.status}"`);
    }
    const visibility = params.canReadAll
      ? {}
      : params.seeApprovedAll
        // P3-6: COMPLETED PRs stay in the manager view — the work is done, not gone
        ? { OR: [{ requesterId: params.actor.userId }, { status: 'APPROVED' as const }, { status: 'COMPLETED' as const }] }
        : { requesterId: params.actor.userId };
    const where = {
      docType: 'PURCHASE_REQUEST' as const,
      ...(params.status ? { status: params.status as never } : {}),
      ...visibility,
    };
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.requestDocument.count({ where }),
      this.prisma.requestDocument.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        include: {
          requester: { select: { id: true, fullName: true } },
          department: { select: { id: true, name: true } },
          purchaseRequest: {
            include: {
              items: true,
              purchaseOrders: { select: { status: true } },
            },
          },
        },
      }),
    ]);
    // ND-8/D16: the spec stage name (derived, never stored) rides along so
    // the list page shows the same word the detail panel shows.
    for (const row of rows as any[]) {
      const pr = row.purchaseRequest;
      if (pr && row.docType === 'PURCHASE_REQUEST') {
        pr.stage = prStageOf({
          status: row.status,
          itReviewStatus: pr.itReviewStatus,
          revisionNo: pr.revisionNo,
          pricingPending: (pr.items ?? []).some((i: any) => !(Number(i.estimatedUnitPrice) > 0)),
          poStatuses: (pr.purchaseOrders ?? []).map((p: any) => p.status),
        });
      }
    }
    return { items: rows, total, page: params.page, pageSize: params.pageSize };
  }

  /**
   * How many PRs wait for Administration's estimates (DRAFT with a blank line).
   * The sidebar badge polls this — a single COUNT, no document payload.
   */
  pricingQueueCount() {
    return this.prisma.requestDocument.count({
      where: {
        docType: 'PURCHASE_REQUEST',
        status: 'DRAFT',
        purchaseRequest: {
          items: { some: { OR: [{ estimatedUnitPrice: null }, { estimatedUnitPrice: { lte: 0 } }] } },
        },
      },
    });
  }

  /**
   * One PR with its items — owner, procurement.read, or one of its approvers: an
   * approver must see the lines and prices the detail page shows, even without
   * the procurement.read the module normally requires.
   */
  async byRequest(requestId: string, actor: Actor & { canReadAll?: boolean; seeApprovedAll?: boolean }) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: {
        requester: { select: { id: true, fullName: true } },
        department: { select: { id: true, name: true } },
      },
    });
    if (!request || request.docType !== 'PURCHASE_REQUEST') throw new NotFoundException('Purchase request not found');
    // Mirrors the list visibility: a manager reads every APPROVED (or COMPLETED, P3-6) request.
    const seesApproved = !!actor.seeApprovedAll && (request.status === 'APPROVED' || request.status === 'COMPLETED');
    if (
      request.requesterId !== actor.userId &&
      !actor.canReadAll &&
      !seesApproved &&
      !(await this.workflow.canView(requestId, actor))
    ) {
      throw new ForbiddenException('Not your request');
    }
    const pr = await this.prisma.purchaseRequest.findUnique({
      where: { requestId },
      include: {
        purchaseOrders: { select: { status: true } },
        items: {
          orderBy: { id: 'asc' },
          include: {
            account: { include: { category: true } },
            asset: true,
          },
        },
      },
    });
    return {
      ...request,
      purchaseRequest: pr
        ? {
            ...pr,
            // ND-8/D16: derived spec stage name (see prStageOf). PO statuses
            // are loaded here only for the stage, so purchasing /
            // partially_received / fully_received read correctly.
            stage: prStageOf({
              status: request.status,
              itReviewStatus: pr.itReviewStatus,
              revisionNo: pr.revisionNo,
              pricingPending: (pr.items ?? []).some((i: any) => !(Number(i.estimatedUnitPrice) > 0)),
              poStatuses: (pr.purchaseOrders ?? []).map((p: any) => p.status),
            }),
          }
        : pr,
    };
  }

  /**
   * P3-1 (ND-1): does this PR need the parallel IT technical review? ND-1 —
   * a Category flagged as an IT Category Purchase requires IT review. The
   * line Category is free text (P2-4), so the trigger is an IT word in any
   * line's category. Blank categories never trigger it (today's behaviour).
   */
  private itReviewTrigger(categories: (string | null | undefined)[]): boolean {
    // one pattern, case-insensitive anywhere in the category: "IT
    // Equipment", "office it supplies" and "IT-hardware" all pend the gate;
    // "Stationery" and "Hospitality" do not (no standalone IT word).
    return categories.some((c) => /\bit\b/i.test((c ?? '').trim()));
  }

  /**
   * P3-1 gate — the ONLY gate rule for every line change (create, pricing,
   * category confirm/correct, draft edit). `before` is null only on create.
   * What IT approved is the reviewed **content**: each line's category AND
   * description/spec. Both are compared (multisets, so line order and casing
   * do not matter); description is what carries the spec text, so a spec
   * edit re-pends an APPROVED gate even when the Category set is unchanged
   * (acceptance test 8). Pricing keeps DESCRIPTION on both sides equal by
   * construction there, so a price-only change still keeps APPROVED.
   * RETURNED is NOT kept: submit refuses every status but APPROVED and the
   * queue shows only PENDING, so keeping RETURNED would trap the PR — the
   * first edit after a return re-runs the trigger and re-pends the gate.
   * Any content change — or a create, or a RETURNED gate — re-runs the
   * trigger: IT lines -> PENDING for a fresh review, no IT lines ->
   * NOT_REQUIRED.
   *
   * Compare decisions:
   * - Case-only changes keep APPROVED: categories are free text and the
   *   trigger is case-insensitive ("IT Equipment" -> "it equipment"); text
   *   is trimmed and lower-cased before comparing. Gate compare only — the
   *   correction checks in pricing/confirmCategories stay case-sensitive,
   *   so a case-only edit is still a recorded correction with a reason.
   * - A same-category NEW line re-pends APPROVED: the compare is a multiset
   *   (line count included). IT approved the lines in front of it; an added
   *   line was never under review. A price/quantity change is not a new line.
   */
  private itGate(
    before: { category?: string | null; description?: string | null }[] | null,
    after: { category?: string | null; description?: string | null }[],
    current?: { itReviewRequired: boolean; itReviewStatus: string },
  ): { itReviewRequired: boolean; itReviewStatus: string } {
    if (before && current?.itReviewRequired && current.itReviewStatus === 'APPROVED') {
      const norm = (items: { category?: string | null; description?: string | null }[]) =>
        items
          .map((x) => `${(x.description ?? '').trim().toLowerCase()}|${(x.category ?? '').trim().toLowerCase()}`)
          .sort();
      const a = norm(before);
      const b = norm(after);
      if (a.length === b.length && a.every((v, k) => v === b[k])) {
        return { itReviewRequired: true, itReviewStatus: current.itReviewStatus };
      }
    }
    const required = this.itReviewTrigger(after.map((x) => x.category));
    return { itReviewRequired: required, itReviewStatus: required ? 'PENDING' : 'NOT_REQUIRED' };
  }

  /**
   * P3-1: the ONLY authority list for the IT gate, primary first — the IT
   * department head chain plus IT_HEAD role holders BASED IN the IT
   * department (DepartmentHeadsService.itHeadUserIds). An IT_HEAD holder
   * in another department is not in this list and cannot sign. Callers
   * record a missing head (never silently skip) and Administration may
   * sign on their behalf (ND-3).
   */
  private async itHeads(): Promise<string[]> {
    if (this.heads?.itHeadUserIds) return this.heads.itHeadUserIds();
    return [];
  }

  /** Active role names for a user (the IT gate authority check). */
  private async roleNamesOf(userId: string): Promise<string[]> {
    const rows = await this.prisma.userRole.findMany({
      where: { userId, user: { status: 'ACTIVE' } },
      select: { role: { select: { name: true } } },
    });
    return rows.map((r) => r.role.name as string);
  }

  /**
   * P3-1 (ND-1, §13.4): the parallel IT technical review queue — DRAFT PRs
   * whose lines carry an IT Category and whose gate is still PENDING. Like
   * the pricing queue this is an independent queue against the same PR, so
   * estimation and IT review proceed in parallel. Only IT heads (and
   * Administration / SYSTEM_ADMIN, who may sign on their behalf) see it.
   */
  async itReviewQueue(actor: Actor) {
    const heads = await this.itHeads();
    const roles = await this.roleNamesOf(actor.userId);
    // itHeads() alone decides IT-head authority (IT-department scoped);
    // ADMINISTRATION / SYSTEM_ADMIN only add their on-behalf right.
    const canSign = heads.includes(actor.userId)
      || roles.includes('ADMINISTRATION')
      || roles.includes('SYSTEM_ADMIN');
    if (!canSign) return { items: [], total: 0 };
    const rows = await this.prisma.requestDocument.findMany({
      where: {
        docType: 'PURCHASE_REQUEST',
        status: 'DRAFT',
        purchaseRequest: { itReviewRequired: true, itReviewStatus: 'PENDING' },
      },
      orderBy: { createdAt: 'asc' },
      include: {
        requester: { select: { id: true, fullName: true } },
        purchaseRequest: { include: { items: true } },
      },
    });
    return { items: rows, total: rows.length };
  }

  /** Who may sign the IT gate for this PR — itHeads() only (IT-department scoped), plus Administration/SYSTEM_ADMIN on behalf. */
  private async itGateAuthority(requestId: string, actor: Actor) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { purchaseRequest: { include: { items: true } } },
    });
    if (!request || request.docType !== 'PURCHASE_REQUEST' || !request.purchaseRequest) {
      throw new NotFoundException('Purchase request not found');
    }
    if (request.status !== 'DRAFT') throw new BadRequestException('IT review applies only while the purchase request is a draft');
    const pr = request.purchaseRequest;
    if (!pr.itReviewRequired) throw new BadRequestException('This purchase request has no IT Category lines — IT review is not required');
    const heads = await this.itHeads();
    const roles = await this.roleNamesOf(actor.userId);
    // IT-head authority is itHeads() only (IT department scope) — an
    // IT_HEAD role held in another department does not sign here.
    const isHead = heads.includes(actor.userId);
    const onBehalf = !isHead && (roles.includes('ADMINISTRATION') || roles.includes('SYSTEM_ADMIN'));
    if (!isHead && !onBehalf) {
      throw new ForbiddenException('Only the IT head (or Administration on their behalf) can review this purchase request');
    }
    if (request.requesterId === actor.userId && !onBehalf) {
      throw new ForbiddenException('You cannot review your own purchase request');
    }
    return { request, pr, heads, onTurn: heads[0] ?? null, onBehalf };
  }

  /**
   * P3-1: approve the IT technical review. The comment is mandatory (spec
   * §6.4); the category lines stay read-only for IT. When no IT head is
   * configured the absence is recorded — Administration signing on behalf
   * is an audited fallback, never a silent skip.
   */
  async approveItReview(requestId: string, comment: string, actor: Actor) {
    return this.signItReview('approve', requestId, comment, actor);
  }

  /**
   * P3-1: return the PR to the requester for revision (spec §6.4 — IT
   * "reject" is RETURN, never terminal REJECT). The comment is mandatory
   * and is what the requester acts on; the edit that follows snapshots
   * the old lines (revision memory) and re-runs this gate.
   */
  async returnItReview(requestId: string, comment: string, actor: Actor) {
    return this.signItReview('return', requestId, comment, actor);
  }

  /** The one IT gate decision path — approve and return differ only by decision values. */
  private async signItReview(decision: 'approve' | 'return', requestId: string, comment: string, actor: Actor) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const approved = decision === 'approve';
    const status = approved ? 'APPROVED' : 'RETURNED';
    const note = (comment ?? '').trim();
    if (!note) {
      throw new BadRequestException(approved
        ? 'An IT review approval needs a comment'
        : 'Returning a purchase request for revision needs a comment — the requester acts on it');
    }
    const { request, pr, onTurn, onBehalf } = await this.itGateAuthority(requestId, actor);
    if (pr.itReviewStatus !== 'PENDING') {
      throw new BadRequestException(`IT review is already ${pr.itReviewStatus.toLowerCase()}`);
    }
    const actingFor = onBehalf ? onTurn : null;
    await this.prisma.$transaction(async (tx) => {
      // ONE signature wins: the authority check above read a snapshot, so
      // the IT head and Administration (on-behalf) can both pass it at
      // once. The conditional claim is the guard — only the write that
      // flips PENDING -> the decision status counts; a lost race rolls
      // back the whole transaction, so the second signature leaves no row.
      const claim = await tx.purchaseRequest.updateMany({
        where: { id: pr.id, itReviewStatus: 'PENDING' },
        data: { itReviewStatus: status },
      });
      if (claim.count === 0) {
        throw new ConflictException('Another reviewer already acted on this IT review — reload the purchase request');
      }
      await tx.approvalAction.create({
        data: {
          requestId, level: 0, approverId: actor.userId,
          action: approved ? 'APPROVE' : 'RETURN', comment: note,
          previousStatus: 'DRAFT', newStatus: 'DRAFT',
          roleName: 'IT_HEAD', actingForId: actingFor,
        },
      });
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: approved ? 'PURCHASE_REQUEST_IT_REVIEW_APPROVED' : 'PURCHASE_REQUEST_IT_REVIEW_RETURNED',
      module: 'PROCUREMENT', recordId: requestId,
      oldValue: { itReviewStatus: 'PENDING', itReviewRequired: true },
      newValue: {
        docNumber: request.docNumber, itReviewStatus: status, comment: note,
        actingFor, onBehalfOfDepartment: onBehalf ? 'IT' : null,
        ...(onTurn === null ? { fallback: 'IT_HEAD_MISSING' } : {}),
      },
    });
    await this.notifications.notify({
      userId: request.requesterId,
      type: approved ? 'SUBMITTED' : 'RETURNED',
      title: approved
        ? fillTemplate(ntpl.procItApprovedTitle, { doc: request.docNumber })
        : fillTemplate(ntpl.procItReturnedTitle, { doc: request.docNumber }),
      body: approved
        ? fillTemplate(ntpl.procItApprovedBody, { note })
        : note,
      link: `/requests/${requestId}`, requestId,
    });
    return { success: true, itReviewStatus: status };
  }

  /** DRAFT PR + items for the pricing actions; 404/400 guards shared. */
  private async prForPricing(requestId: string) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      include: { purchaseRequest: { include: { items: true } } },
    });
    if (!request || request.docType !== 'PURCHASE_REQUEST' || !request.purchaseRequest) {
      throw new NotFoundException('Purchase request not found');
    }
    if (request.status !== 'DRAFT') throw new BadRequestException('Prices can only be set on a draft');
    return { request, pr: request.purchaseRequest };
  }

  /**
   * Requester: "I don't know the prices — Administration, please estimate."
   * The PR stays a DRAFT (it cannot be submitted without prices), so it shows
   * up in the pricing queue and purchasers are notified.
   */
  async requestPricing(requestId: string, actor: Actor) {
    const { request, pr } = await this.prForPricing(requestId);
    if (request.requesterId !== actor.userId) throw new ForbiddenException('Not your request');
    const open = pr.items.filter((i) => !(Number(i.estimatedUnitPrice) > 0));
    if (open.length === 0) {
      throw new BadRequestException('Every line already has an estimated price — submit it for approval instead');
    }
    // A second click (or a double submit) must not ping every buyer again.
    const { notified } = await this.notifyPricingNeeded(request, pr.items);
    if (notified === 0) return { success: true, lines: open.length, notified: 0, alreadyRequested: true };
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'PURCHASE_REQUEST_PRICING_REQUESTED', module: 'PROCUREMENT', recordId: requestId,
      newValue: { docNumber: request.docNumber, lines: open.length, notified },
    });
    return { success: true, lines: open.length, notified };
  }

  /**
   * Procurement gets ONE alert per request (24h dedupe) whenever a PR lands in
   * the pricing queue — whether the requester explicitly asked for pricing or
   * simply saved a draft with blank estimates. Without this the queue filled up
   * silently and the request sat in DRAFT with nobody looking at it.
   */
  private async notifyPricingNeeded(
    request: { id: string; docNumber: string; title: string },
    items: { description: string; quantity: number; estimatedUnitPrice?: unknown }[],
  ) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const open = items.filter((i) => !(Number(i.estimatedUnitPrice) > 0));
    if (open.length === 0) return { lines: 0, notified: 0 };
    const title = fillTemplate(ntpl.procPricingTitle, { doc: request.docNumber });
    const already = await this.prisma.notification.findFirst({
      where: { type: 'SUBMITTED', title, createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
      select: { id: true },
    });
    if (already) return { lines: open.length, notified: 0 };
    const buyers = await this.permissions.usersWithPermissions(['procurement.manage']);
    await this.notifications.notifyMany(buyers, {
      type: 'SUBMITTED',
      title,
      body:  fillTemplate(ntpl.procurementPricingNeededBody, { p1: request.title, p2: open.map((i) => fillTemplate(ntpl.procPricingItem, { description: i.description, quantity: i.quantity })).join(ntpl.procPricingListSeparator) }) ,
      link: '/procurement?pricing=1',
      requestId: request.id,
    });
    return { lines: open.length, notified: buyers.length };
  }

  /**
   * Procurement: fill the missing estimates, then send the PR into approval on
   * the requester's behalf — the approval band is computed from the new total,
   * so the requester never has to guess a price.
   */
  async priceAndSubmit(
    requestId: string,
    prices: { itemId: string; estimatedUnitPrice: number; category?: string }[],
    actor: Actor,
    categoryReason?: string,
  ) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const { request, pr } = await this.prForPricing(requestId);
    const given = new Map(prices.map((p) => [p.itemId, Number(p.estimatedUnitPrice)]));
    const givenCategory = new Map(
      prices
        .filter((p) => typeof p.category === 'string')
        .map((p) => [p.itemId, (p.category as string).trim()]),
    );
    // Req 4 (P2-4, ND-1): the requester typed a Category per line. Admin-
    // istration CONFIRMS it by sending the same value, or CORRECTS it — a
    // correction needs a reason and leaves an immutable old → new audit row.
    // The requester's value is never overwritten silently.
    const corrections = pr.items
      .filter((i) => givenCategory.has(i.id) && (givenCategory.get(i.id) ?? '') !== (i.category ?? ''))
      .map((i) => ({
        itemId: i.id,
        description: i.description,
        oldValue: i.category ?? null,
        newValue: givenCategory.get(i.id) || null,
      }));
    const reason = (categoryReason ?? '').trim();
    if (corrections.length > 0 && !reason) {
      throw new BadRequestException(
        `A category correction needs a reason (${corrections.map((c) => `${c.description}: ${c.oldValue ?? '—'} → ${c.newValue ?? '—'}`).join('; ')}) — the requester sees the change`,
      );
    }
    const items = pr.items.map((i) => ({
      ...i,
      price: given.get(i.id) ?? Number(i.estimatedUnitPrice ?? 0),
      // a line the caller did not send keeps its stored category untouched
      category: givenCategory.has(i.id) ? givenCategory.get(i.id) || null : i.category ?? null,
      // Test 10: a line sent with a category is confirmed here — the same
      // value confirms it, a changed value corrects it (reason above).
      sentCategory: givenCategory.has(i.id),
    }));
    const missing = items.filter((i) => !(i.price > 0));
    if (missing.length > 0) {
      throw new BadRequestException(`Set a price for every line: ${missing.map((i) => i.description).join(', ')}`);
    }
    const lines = items.map((i) => ({
      description: i.description, quantity: i.quantity, unit: i.unit ?? '', estimatedUnitPrice: i.price,
    }));
    // P3-1: a corrected category (above) may move the PR in/out of IT scope.
    // An unchanged Category set keeps the gate as-is — pricing alone must
    // never reset an APPROVED IT review back to PENDING.
    const gateAfterPricing = this.itGate(pr.items, items, pr);
    const gateChanged = gateAfterPricing.itReviewRequired !== pr.itReviewRequired
      || gateAfterPricing.itReviewStatus !== pr.itReviewStatus;
    await this.prisma.$transaction([
      ...items.map((i) =>
        this.prisma.purchaseRequestItem.update({
          where: { id: i.id },
          data: {
            estimatedUnitPrice: i.price, category: i.category,
            ...(i.sentCategory ? { categoryConfirmedById: actor.userId, categoryConfirmedAt: new Date() } : {}),
          },
        }),
      ),
      ...(gateChanged
        ? [this.prisma.purchaseRequest.update({ where: { id: pr.id }, data: gateAfterPricing })]
        : []),
      this.prisma.requestDocument.update({
        where: { id: requestId },
        data: { description: this.describe(lines, pr.justification ?? undefined) },
      }),
    ]);

    await this.workflow.submit(requestId, actor, { onBehalf: true });
    const total = lines.reduce((sum, i) => sum + i.estimatedUnitPrice * i.quantity, 0);
    await this.notifications.notify({
      userId: request.requesterId, type: 'SUBMITTED',
      title:  fillTemplate(ntpl.procurementPricedTitle, { p1: request.docNumber }) ,
      body:  fillTemplate(ntpl.procurementPricedBody, { p1: total.toLocaleString() }) ,
      link: `/requests/${requestId}`, requestId,
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'PURCHASE_REQUEST_PRICED', module: 'PROCUREMENT', recordId: requestId,
      newValue: { docNumber: request.docNumber, estimatedTotal: total, items: lines.length },
    });
    // one immutable row per corrected line: actor + old + new + reason
    for (const c of corrections) {
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'PURCHASE_REQUEST_CATEGORY_CORRECTED', module: 'PROCUREMENT', recordId: requestId,
        oldValue: { itemId: c.itemId, description: c.description, category: c.oldValue },
        newValue: { itemId: c.itemId, description: c.description, category: c.newValue, reason },
      });
    }
    if (corrections.length > 0) {
      await this.notifications.notify({
        userId: request.requesterId, type: 'SUBMITTED',
        title:  fillTemplate(ntpl.procurementCategoryCorrectedTitle, { p1: request.docNumber }) ,
        body:  fillTemplate(ntpl.procurementCategoryCorrectedBody, { p1: corrections
          .map((c) => `${c.description}: ${c.oldValue ?? '—'} → ${c.newValue ?? '—'}`)
          .join('; '), p2: reason }) ,
        link: `/requests/${requestId}`, requestId,
      });
    }
    return { success: true, total, categoryCorrections: corrections.length };
  }

  /**
   * P2-4 follow-up (Req 4): Administration confirms or corrects the per-line
   * Category on a DRAFT purchase request whose prices are already complete —
   * without touching a price and without submitting it. Same rules as the
   * pricing dialog: the same value is a confirmation, a change needs a reason,
   * every change is audited (actor + old + new + reason) and the requester is
   * told, so the requester's value is never overwritten silently.
   */
  async confirmCategories(
    requestId: string,
    lines: { itemId: string; category?: string }[],
    actor: Actor,
    reason?: string,
  ) {
    const { request, pr } = await this.prForPricing(requestId);
    const given = new Map(
      lines
        .filter((l) => typeof l.category === 'string')
        .map((l) => [l.itemId, (l.category as string).trim()]),
    );
    const corrections = pr.items
      .filter((i) => given.has(i.id) && (given.get(i.id) ?? '') !== (i.category ?? ''))
      .map((i) => ({
        itemId: i.id,
        description: i.description,
        oldValue: i.category ?? null,
        newValue: given.get(i.id) || null,
      }));
    const note = (reason ?? '').trim();
    if (corrections.length > 0 && !note) {
      throw new BadRequestException(
        `A category correction needs a reason (${corrections.map((c) => `${c.description}: ${c.oldValue ?? '—'} → ${c.newValue ?? '—'}`).join('; ')}) — the requester sees the change`,
      );
    }
    // Test 10: every line the caller sends a category for is confirmed by
    // this call — the same value confirms it (no correction), a changed
    // value corrects it (reason required above). Until a line carries this
    // stamp, workflow submit refuses it.
    const stamps = pr.items.filter(
      (i) => given.has(i.id) && (given.get(i.id) ?? '') !== '',
    );
    if (corrections.length > 0) {
      // P3-1 (§13.4 point 3, selective invalidation): a category change
      // re-runs the IT gate from the corrected lines — into IT scope pends
      // it anew, out of IT scope clears the requirement. The gate rule is
      // itGate: a correction that leaves the Category set unchanged keeps
      // the gate (APPROVED stays APPROVED); a changed set re-triggers.
      const after = pr.items.map((i) => {
        const c = corrections.find((x) => x.itemId === i.id);
        return { category: c ? c.newValue : i.category, description: i.description };
      });
      const gateAfter = this.itGate(pr.items, after, pr);
      const gateChanged = gateAfter.itReviewRequired !== pr.itReviewRequired
        || gateAfter.itReviewStatus !== pr.itReviewStatus;
      // One transaction for line writes, the gate write (skipped when the
      // gate value is unchanged), the correction audit rows and the
      // requester notification: all land or none does. Audit's own log()
      // swallows DB errors by design, so its row is built here directly
      // with the same fields and request meta.
      const catTpl = await resolveDriverTemplates(this.notifications);
      const catTitle = fillTemplate(catTpl.procurementCategoryCorrectedTitle, { p1: request.docNumber });
      const catBody = fillTemplate(catTpl.procurementCategoryCorrectedBody, {
        p1: corrections.map((c) => fillTemplate(catTpl.procCategoryCorrectedItem, {
          description: c.description, old: c.oldValue ?? catTpl.fallbackDash, new: c.newValue ?? catTpl.fallbackDash,
        })).join('; '),
        p2: note,
      });
      const meta = auditContext.getStore();
      await this.prisma.$transaction([
        ...stamps.map((i) =>
          this.prisma.purchaseRequestItem.update({
            where: { id: i.id },
            data: {
              // a corrected line takes the new value; a confirmed line keeps its own
              category: given.get(i.id) || (i.category ?? null),
              categoryConfirmedById: actor.userId, categoryConfirmedAt: new Date(),
            },
          })),
        ...corrections.map((c) =>
          this.prisma.purchaseRequestItem.update({ where: { id: c.itemId }, data: { category: c.newValue } })),
        ...(gateChanged
          ? [this.prisma.purchaseRequest.update({ where: { id: pr.id }, data: gateAfter })]
          : []),
        ...corrections.map((c) =>
          this.prisma.auditLog.create({
            data: {
              userId: actor.userId, username: actor.username,
              action: 'PURCHASE_REQUEST_CATEGORY_CORRECTED', module: 'PROCUREMENT', recordId: requestId,
              oldValue: { itemId: c.itemId, description: c.description, category: c.oldValue },
              newValue: { itemId: c.itemId, description: c.description, category: c.newValue, reason: note },
              ipAddress: meta?.ip, userAgent: meta?.userAgent, severity: 'INFO',
            },
          })),
        this.prisma.notification.create({
          data: {
            userId: request.requesterId, type: 'SUBMITTED',
            title: catTitle,
            body: catBody,
            link: `/requests/${requestId}`, requestId,
          },
        }),
      ]);
      // The notification row is committed. Best-effort post-commit delivery
      // only: the Telegram mirror and the SSE push must never reach back
      // into the transaction or fail the correction.
      try {
        await this.notifications.publishCorrection(
          request.requesterId,
          catTitle,
          catBody,
          `/requests/${requestId}`, 'SUBMITTED', requestId,
        );
      } catch {
        /* post-commit delivery is best-effort */
      }
    }
    if (corrections.length === 0 && stamps.length > 0) {
      await this.prisma.$transaction([
        ...stamps.map((i) =>
          this.prisma.purchaseRequestItem.update({
            where: { id: i.id },
            data: { categoryConfirmedById: actor.userId, categoryConfirmedAt: new Date() },
          })),
      ]);
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'PURCHASE_REQUEST_CATEGORY_CONFIRMED', module: 'PROCUREMENT', recordId: requestId,
        newValue: {
          docNumber: request.docNumber,
          lines: stamps.map((i) => ({ itemId: i.id, description: i.description, category: i.category ?? null })),
        },
      });
    }
    return { success: true, corrections: corrections.length };
  }

  /** Creates a PR as a workflow document (DRAFT). The requester submits it via the standard POST /requests/:id/submit afterwards — same flow as car and meeting-room requests. */
  async create(data: CreatePrInput, actor: Actor, opts: { trustedPricing?: boolean } = {}) {
    const ui = await this.settings.get();
    const pricingAllowed = await this.requesterPricingAllowed(data.items, opts.trustedPricing === true, ui);
    const items = this.normalizeItems(data.items, data.askForPricing !== true && pricingAllowed);
    // link back to the supply request this PR is buying for — a dangling id
    // would make the traceability chain lie, so refuse it here
    if (data.sourceSupplyRequestId) {
      const supply = await this.prisma.officeSupplyRequest.findUnique({
        where: { requestId: data.sourceSupplyRequestId },
        select: { requestId: true },
      });
      if (!supply) throw new BadRequestException('Linked supply request not found');
    }
    const total = items.reduce((sum, it) => sum + (it.estimatedUnitPrice ?? 0) * it.quantity, 0);
    const title = (data.title?.trim() || items[0].description).slice(0, 200);
    const { priority, requiredDate } = this.validatePrHeader(data);
    // §W4 — purchase classification (EMERGENCY/DIRECT require a written reason).
    // P1-3: when the form hides the field the input is ignored, not trusted.
    const purchase = ui.showPurchaseType
      ? normalizePurchaseType(data.purchaseType, data.purchaseReason)
      : { purchaseType: 'NORMAL', purchaseReason: undefined };
    const budgetCode = ui.showBudgetCode ? data.budgetCode?.trim() || undefined : undefined;

    const request = await this.prisma.requestDocument.create({
      data: {
        docNumber: await this.numbering.next('PR'),
        docType: 'PURCHASE_REQUEST',
        title: `Purchase: ${title}`,
        description: this.describe(items, data.justification),
        requesterId: actor.userId,
        departmentId: (await this.prisma.employee.findFirst({ where: { userId: actor.userId } }))?.departmentId,
      },
    });

    const pr = await this.prisma.purchaseRequest.create({
      data: {
        requestId: request.id,
        requiredDate,
        priority: priority as never,
        justification: data.justification?.trim() || undefined,
        budgetCode,
        purchaseType: purchase.purchaseType,
        purchaseReason: purchase.purchaseReason,
        ...this.itGate(null, items),
        sourceSupplyRequestId: data.sourceSupplyRequestId || undefined,
        items: {
          create: items.map((it) => ({
            description: it.description,
            quantity: it.quantity,
            unit: it.unit,
            estimatedUnitPrice: it.estimatedUnitPrice,
            category: it.category,
            accountId: it.accountId,
            assetId: it.assetId,
          })),
        },
      },
      include: { items: true },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'PURCHASE_REQUEST_CREATED', module: 'PROCUREMENT', recordId: request.id,
      newValue: {
        docNumber: request.docNumber, items: items.length, estimatedTotal: total, priority,
        purchaseType: purchase.purchaseType, purchaseReason: purchase.purchaseReason ?? null,
        pricesPending: items.some((it) => !(Number(it.estimatedUnitPrice) > 0)),
      },
    });

    // blank estimates = the PR sits in procurement's pricing queue — tell them
    await this.notifyPricingNeeded(request, items);

    return { ...request, purchaseRequest: pr };
  }

  /** Edit a PR draft — owner only, only while DRAFT. Lines keep their ids (test 7): a line that carries its id is updated in place, new lines are created, dropped lines are deleted, and the changed fields are recorded in the audit trail. */
  async update(requestId: string, data: CreatePrInput, actor: Actor, opts: { trustedPricing?: boolean } = {}) {
    const request = await this.prisma.requestDocument.findUnique({ where: { id: requestId } });
    if (!request || request.docType !== 'PURCHASE_REQUEST') throw new NotFoundException('Purchase request not found');
    if (request.requesterId !== actor.userId) throw new ForbiddenException('Not your request');
    if (request.status !== 'DRAFT') throw new BadRequestException('Only DRAFT purchase requests can be edited');

    const ui = await this.settings.get();
    const pricingAllowed = await this.requesterPricingAllowed(data.items, opts.trustedPricing === true, ui);
    const items = this.normalizeItems(data.items, data.askForPricing !== true && pricingAllowed);
    const pr = await this.prisma.purchaseRequest.findUnique({
      where: { requestId },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    if (!pr) throw new NotFoundException('Purchase request not found');
    const previousItemCount = (pr.items ?? []).length;
    // P3-1 / §13.4 point 3 (revision with memory): snapshot the lines being
    // replaced BEFORE the wholesale delete, so the RETURN → edit → resubmit
    // loop keeps the prior values in the audit trail (oldValue full JSON).
    const previousItems = (pr.items ?? []).map((i) => ({
      description: i.description, quantity: i.quantity, unit: i.unit,
      estimatedUnitPrice: i.estimatedUnitPrice === null ? null : Number(i.estimatedUnitPrice),
      category: i.category, accountId: i.accountId, assetId: i.assetId,
    }));
    const wasReturned = pr.itReviewStatus === 'RETURNED';

    const header = this.validatePrHeader(data);
    const priority = header.priority;
    const requiredDate = header.requiredDate ?? null;
    // P1-3: a hidden field is ignored on edit too (stored back as NORMAL / null)
    const purchase = ui.showPurchaseType
      ? normalizePurchaseType(data.purchaseType, data.purchaseReason)
      : { purchaseType: 'NORMAL', purchaseReason: undefined };
    const budgetCode = ui.showBudgetCode ? data.budgetCode?.trim() || null : null;

    // Test 7 — keep each line's identity: an incoming line that carries the
    // id of an existing line UPDATEs that row (delta only), a line without a
    // known id is created, and an existing line the edit no longer sends is
    // deleted. The old whole-list delete+recreate lost line ids (and any
    // record that pointed at them). The per-line changed fields are written
    // to the audit trail (oldValue.changedFields) so a reviewer can see
    // exactly what changed, per line, without comparing full snapshots.
    const lineField = (it: any) => ({
      description: it.description,
      quantity: it.quantity,
      unit: it.unit ?? null,
      estimatedUnitPrice: it.estimatedUnitPrice == null ? null : Number(it.estimatedUnitPrice),
      category: it.category ?? null,
      accountId: it.accountId ?? null,
      assetId: it.assetId ?? null,
    });
    const oldById = new Map((pr.items ?? []).map((i: any) => [i.id, lineField(i)]));
    const keptIds = new Set<string>();
    const changedFields: { itemId?: string; description: string; added?: true; removed?: true; fields: string[] }[] = [];
    const itemOps: any[] = [];
    for (const it of items) {
      const next = lineField(it);
      const known = it.id && oldById.has(it.id) ? it.id : null;
      if (known) {
        keptIds.add(known);
        const prev = oldById.get(known)!;
        const fields = Object.keys(next).filter((f) => String(prev[f] ?? '') !== String(next[f] ?? ''));
        if (fields.length > 0) {
          const delta = Object.fromEntries(fields.map((f) => [f, next[f]]));
          itemOps.push(this.prisma.purchaseRequestItem.update({ where: { id: known }, data: delta }));
          changedFields.push({ itemId: known, description: next.description, fields });
        }
      } else {
        itemOps.push(this.prisma.purchaseRequestItem.create({ data: { purchaseRequestId: pr.id, ...next } }));
        changedFields.push({ description: next.description, added: true, fields: ['description', 'quantity', 'unit', 'estimatedUnitPrice', 'category', 'accountId', 'assetId'] });
      }
    }
    for (const [oldId, prev] of oldById) {
      if (!keptIds.has(oldId)) {
        itemOps.push(this.prisma.purchaseRequestItem.delete({ where: { id: oldId } }));
        changedFields.push({ itemId: oldId, description: prev.description, removed: true, fields: [] });
      }
    }

    await this.prisma.$transaction([
      ...itemOps,
      this.prisma.purchaseRequest.update({
        where: { id: pr.id },
        data: {
          requiredDate,
          priority: priority as never,
          justification: data.justification?.trim() || null,
          budgetCode,
          purchaseType: purchase.purchaseType,
          purchaseReason: purchase.purchaseReason ?? null,
          // P3-1: itGate — an edit that keeps the reviewed content
          // (category + description/spec) keeps an APPROVED gate; any
          // content change re-runs the trigger (test 8). An edit after an
          // IT RETURN bumps revisionNo (D15).
          ...this.itGate(previousItems, items, pr),
          ...(wasReturned ? { revisionNo: pr.revisionNo + 1 } : {}),
        },
      }),
      this.prisma.requestDocument.update({
        where: { id: requestId },
        data: {
          title: `Purchase: ${(data.title?.trim() || items[0].description).slice(0, 200)}`,
          description: this.describe(items, data.justification),
        },
      }),
    ]);

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'PURCHASE_REQUEST_UPDATED', module: 'PROCUREMENT', recordId: requestId,
      // P3-1: full prior lines preserved (revision memory); the old count
      // alone used to hide what the edit actually changed
      oldValue: { items: previousItemCount, lines: previousItems, changedFields, itReviewStatus: pr.itReviewStatus, revisionNo: pr.revisionNo },
      newValue: { items: items.length, changedFields, revisionNo: wasReturned ? pr.revisionNo + 1 : pr.revisionNo },
    });

    await this.notifyPricingNeeded(request, items);

    return this.byRequest(requestId, { ...actor, canReadAll: true });
  }

  /**
   * Bridge: submit a Supplier PO draft → a real PR (phase P1 replaces the old
   * "lines as text description" conversion). Creates the workflow document and
   * the PR entity with one item per draft line, then returns both ids.
   */
  async createFromSupplierDraft(draft: {
    supplier: { name: string };
    lines: { item: { code: string; name: string; unit: string | null }; quantity: number; unitPrice: unknown }[];
    note?: string;
  }, actor: Actor) {
    const missingUnit = draft.lines.find((l) => !(l.item.unit ?? '').trim());
    if (missingUnit) {
      throw new BadRequestException(`Supplier catalog item ${missingUnit.item.code} has no unit of measure - set its unit before converting to a purchase request`);
    }
    const items: PrItemInput[] = draft.lines.map((l) => ({
      description: `${l.item.name} (${l.item.code})`,
      quantity: l.quantity,
      unit: (l.item.unit as string).trim(),
      estimatedUnitPrice: l.unitPrice === null || l.unitPrice === undefined ? undefined : Number(l.unitPrice),
    }));
    return this.create(
      {
        title: `${draft.supplier.name}${draft.note ? ` — ${draft.note}` : ''}`.slice(0, 200),
        justification: draft.note ? `Vendor PO draft — ${draft.supplier.name}. ${draft.note}` : `Vendor PO draft — ${draft.supplier.name}.`,
        items,
      },
      actor,
      // the draft already carries vendor prices — Administration, not a requester
      { trustedPricing: true },
    );
  }

  // ---------- Quotation request (design §11): "ask vendors for prices" ----------
  /**
   * A quotation request is a record, not a workflow document: it lives in its own
   * table with an RFQ- number and an OPEN/CLOSED status, so it never enters an
   * approval inbox, the badge count or My Requests. The vendors asked
   * (rfq_vendors), their quotations and the recorded decision keep their
   * existing rfqId FKs and row ids.
   */

  /** Lists quotation requests (purchasing view). */
  async listRfqs(params: { page: number; pageSize: number }) {
    const [total, rows] = await this.prisma.$transaction([
      this.prisma.quotationRequest.count(),
      this.prisma.quotationRequest.findMany({
        orderBy: { createdAt: 'desc' },
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        include: {
          requestedBy: { select: { id: true, fullName: true } },
          department: { select: { id: true, name: true } },
          rfqVendors: { include: { supplier: { select: { id: true, name: true } } } },
          quotations: { select: { id: true, quoteNumber: true, supplier: { select: { name: true } } } },
          comparison: { include: { recommendedSupplier: { select: { id: true, name: true } }, supportingAttachment: { select: { id: true, filename: true } } } },
        },
      }),
    ]);
    // the screens read a flat row plus `rfq`; keep that shape with no workflow doc
    const items = rows.map((r) => ({ ...r, requester: r.requestedBy, rfq: r }));
    return { items, total, page: params.page, pageSize: params.pageSize };
  }

  async byRfq(rfqId: string, actor: Actor & { canReadAll?: boolean }) {
    const rfq = await this.prisma.quotationRequest.findUnique({
      where: { id: rfqId },
      include: {
        requestedBy: { select: { id: true, fullName: true } },
        department: { select: { id: true, name: true } },
        purchaseRequest: { select: { requestId: true, request: { select: { docNumber: true } } } },
        rfqVendors: { include: { supplier: true }, orderBy: { priority: 'asc' } },
        quotations: { include: { supplier: true, items: { orderBy: { id: 'asc' } } }, orderBy: { quoteDate: 'desc' } },
        comparison: { include: this.decisionPaperInclude() },
      },
    });
    if (!rfq) throw new NotFoundException('RFQ not found');
    if (rfq.requestedById !== actor.userId && !actor.canReadAll) {
      throw new ForbiddenException('Not your RFQ');
    }
    return { ...rfq, requester: rfq.requestedBy, rfq };
  }

  /** The RFQ's source PR, stored as purchase_requests.id (the FK's target). */
  private async resolveSourcePr(requestId?: string): Promise<string | null> {
    if (!requestId) return null;
    const pr = await this.prisma.purchaseRequest.findUnique({ where: { requestId } });
    if (!pr) throw new NotFoundException('Purchase request not found');
    return pr.id;
  }

  /**
   * The quotation the PO should start from — the §14 recommendation, or the only
   * quotation on the RFQ. Its vendor becomes the default supplier and its lines
   * the default unit prices, so what was quoted is what gets ordered. Both stay
   * editable on the PO: buying elsewhere is still allowed.
   */
  async quotedSuppliersForPr(requestId: string) {
    const pr = await this.prisma.purchaseRequest.findUnique({ where: { requestId } });
    if (!pr) throw new NotFoundException('Purchase request not found');
    const rfq = await this.prisma.quotationRequest.findFirst({
      where: { purchaseRequestId: pr.id },
      orderBy: { createdAt: 'desc' },
      include: {
        comparison: {
          include: { recommendedQuote: { include: { supplier: true, items: { orderBy: { id: 'asc' } } } } },
        },
        quotations: {
          orderBy: { createdAt: 'desc' },
          include: { supplier: true, items: { orderBy: { id: 'asc' } } },
        },
      },
    });
    if (!rfq) return { rfq: null, quote: null };
    const quote = rfq.comparison?.recommendedQuote
      ?? (rfq.quotations.length === 1 ? rfq.quotations[0] : null);
    return {
      rfq: { docNumber: rfq.docNumber },
      quote: quote
        ? {
            quoteNumber: quote.quoteNumber,
            supplier: { id: quote.supplier.id, name: quote.supplier.name },
            items: quote.items.map((i) => ({
              description: i.description,
              quantity: i.quantity,
              unit: i.unit ?? null,
              unitPrice: Number(i.unitPrice),
            })),
          }
        : null,
    };
  }

  /**
   * Point an existing RFQ at the PR it was raised for. Allowed after creation and
   * submission because RFQs made before the link existed still need it, and it
   * only feeds the PO form's defaults. '' unlinks.
   */
  async linkRfqSourcePr(rfqId: string, purchaseRequestId: string | undefined, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    if (rfq.status !== 'OPEN') {
      throw new BadRequestException(`${rfq.docNumber} is ${rfq.status.toLowerCase()} — its source PR can no longer change`);
    }
    const prLink = await this.resolveSourcePr(purchaseRequestId || undefined);
    await this.prisma.quotationRequest.update({ where: { id: rfq.id }, data: { purchaseRequestId: prLink } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'RFQ_SOURCE_PR_LINKED', module: 'PROCUREMENT', recordId: rfqId,
      newValue: { purchaseRequestId: prLink },
    });
    return this.byRfq(rfqId, { ...actor, canReadAll: true });
  }

  async createRfq(data: {
    title: string;
    specification?: string;
    notes?: string;
    dueDate?: string; // quotation due date (design §11)
    purchaseRequestId?: string; // the approved PR this RFQ is asked for
    vendors?: { supplierId: string }[];
  }, actor: Actor) {
    if (!data.title?.trim()) throw new BadRequestException('RFQ title is required');
    // optional source PR: the RFQ normally asks vendors about one request
    const purchaseRequestId = await this.resolveSourcePr(data.purchaseRequestId);
    const supplierIds = [...new Set((data.vendors ?? []).map((v) => v.supplierId))];
    if (supplierIds.length) {
      const count = await this.prisma.supplier.count({ where: { id: { in: supplierIds }, isActive: true } });
      if (count !== supplierIds.length) throw new BadRequestException('All vendors must exist and be active suppliers');
    }
    const dueDate = data.dueDate ? new Date(data.dueDate) : undefined;
    if (dueDate && Number.isNaN(dueDate.getTime())) throw new BadRequestException('Invalid dueDate');

    // A quotation request is its own record — no workflow document, no approval,
    // no inbox entry. The RFQ- number keeps its monthly sequence.
    const departmentId = (await this.prisma.employee.findFirst({ where: { userId: actor.userId } }))?.departmentId ?? null;
    const rfq = await this.prisma.quotationRequest.create({
      data: {
        docNumber: await this.numbering.next('RFQ'),
        title: data.title.trim().slice(0, 200),
        description: data.specification?.trim() || data.notes?.trim() || undefined,
        status: 'OPEN',
        purchaseRequestId,
        requestedById: actor.userId,
        departmentId,
        dueDate,
        specification: data.specification?.trim() || undefined,
        notes: data.notes?.trim() || undefined,
      },
    });

    const createdVendors = await Promise.all(
      supplierIds.map((supplierId) => this.inviteVendor(rfq.id, supplierId, actor.userId)),
    );

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'RFQ_CREATED', module: 'PROCUREMENT', recordId: rfq.id,
      newValue: { docNumber: rfq.docNumber, vendors: createdVendors.length, purchaseRequestId },
    });

    return { ...rfq, rfq: { ...rfq, rfqVendors: createdVendors } };
  }

  /** Edit a quotation request while it is still OPEN. */
  async updateRfq(rfqId: string, data: {
    title?: string;
    specification?: string;
    notes?: string;
    dueDate?: string;
    purchaseRequestId?: string;
    vendors?: { supplierId: string }[];
  }, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    if (rfq.requestedById !== actor.userId) throw new ForbiddenException('Only the requester can edit the RFQ');
    if (rfq.status !== 'OPEN') {
      throw new BadRequestException(`RFQ ${rfq.docNumber} is ${rfq.status.toLowerCase()} — it can no longer be edited`);
    }

    const dueDate = data.dueDate ? new Date(data.dueDate) : undefined;
    if (dueDate && Number.isNaN(dueDate.getTime())) throw new BadRequestException('Invalid dueDate');
    // '' unlinks the RFQ from its source PR, undefined leaves the link alone
    const prLink = data.purchaseRequestId === undefined
      ? undefined
      : await this.resolveSourcePr(data.purchaseRequestId || undefined);

    if (data.vendors) {
      const supplierIds = [...new Set(data.vendors.map((v) => v.supplierId))];
      if (supplierIds.length) {
        const count = await this.prisma.supplier.count({ where: { id: { in: supplierIds }, isActive: true } });
        if (count !== supplierIds.length) throw new BadRequestException('All vendors must exist and be active suppliers');
      }
      const existing = await this.prisma.rfqVendor.findMany({ where: { rfqId: rfq.id }, select: { supplierId: true } });
      const existingIds = new Set(existing.map((e) => e.supplierId));
      await Promise.all(
        supplierIds.filter((s) => !existingIds.has(s)).map((supplierId) => this.inviteVendor(rfq.id, supplierId, actor.userId)),
      );
    }

    await this.prisma.quotationRequest.update({
      where: { id: rfq.id },
      data: {
        title: data.title?.trim() ? data.title.trim().slice(0, 200) : undefined,
        description: data.specification?.trim() || data.notes?.trim() || undefined,
        dueDate,
        purchaseRequestId: prLink,
        specification: data.specification?.trim() || undefined,
        notes: data.notes?.trim() || undefined,
      },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'RFQ_UPDATED', module: 'PROCUREMENT', recordId: rfqId,
      newValue: { vendors: data.vendors?.length, dueDate: data.dueDate },
    });
    return this.byRfq(rfqId, { ...actor, canReadAll: true });
  }

  /** Which suppliers received this RFQ. */
  async listRfqVendors(rfqId: string) {
    const rfq = await this.getRfq(rfqId);
    return this.prisma.rfqVendor.findMany({
      where: { rfqId: rfq.id },
      orderBy: { priority: 'asc' },
      include: { supplier: true },
    });
  }

  /** Supplier invite (design §11) — one vendor per RFQ, priority ordering. */
  async addRfqVendor(rfqId: string, data: { supplierId: string; priority?: number; contactReason?: string }, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    this.assertRfqAcceptsAnswers(rfq);
    const supplier = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
    if (!supplier || !supplier.isActive) throw new BadRequestException('A valid, active supplier is required');

    let vendor;
    try {
      vendor = await this.prisma.rfqVendor.create({
        data: {
          rfqId: rfq.id,
          supplierId: data.supplierId,
          priority: data.priority ?? 0,
          contactReason: data.contactReason?.trim() || 'RFQ invite',
          createdById: actor.userId,
        },
        include: { supplier: true },
      });
    } catch {
      throw new ConflictException(`${supplier.name} is already invited on this RFQ`);
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'RFQ_VENDOR_ADDED', module: 'PROCUREMENT', recordId: rfqId,
      newValue: { supplier: supplier.name },
    });
    return vendor;
  }

  /** Close an open quotation round; no approval involved. */
  async updateRfqStatus(rfqId: string, status: string, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    if (status !== 'CLOSED') throw new BadRequestException('A quotation request supports only the CLOSED status');
    if (rfq.status !== 'OPEN') throw new BadRequestException(`RFQ ${rfq.docNumber} is ${rfq.status.toLowerCase()} — it can no longer be closed`);

    const updated = await this.prisma.quotationRequest.update({
      where: { id: rfqId },
      data: { status: 'CLOSED' },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'RFQ_CLOSED', module: 'PROCUREMENT', recordId: rfqId,
      oldValue: { status: rfq.status }, newValue: { status: 'CLOSED' },
    });
    return updated;
  }

  /**
   * Remove a quotation request that has no quotations yet, together with its
   * vendors. Once a vendor has answered, the request is a record of that answer —
   * close it instead — so one raised by mistake can still be cleaned up without
   * leaving a phantom row in every list.
   */
  async deleteRfq(rfqId: string, actor: Actor) {
    const rfq = await this.prisma.quotationRequest.findUnique({
      where: { id: rfqId },
      include: {
        quotations: { select: { quoteNumber: true } },
        rfqVendors: { select: { supplierId: true } },
        comparison: { select: { id: true } },
      },
    });
    if (!rfq) throw new NotFoundException('RFQ not found');
    if (rfq.quotations.length || rfq.comparison) {
      throw new ConflictException(`RFQ ${rfq.docNumber} has quotations recorded — close it instead of deleting it`);
    }
    if (rfq.status !== 'OPEN') {
      throw new ConflictException(`RFQ ${rfq.docNumber} is ${rfq.status.toLowerCase()} — it can no longer be deleted`);
    }
    // children first: the decision row restricts its quotation, so it has to go
    // before the quotations the rest of the tree cascades from
    await this.prisma.$transaction([
      this.prisma.quotationComparison.deleteMany({ where: { rfqId: rfq.id } }),
      this.prisma.quotation.deleteMany({ where: { rfqId: rfq.id } }),
      this.prisma.rfqVendor.deleteMany({ where: { rfqId: rfq.id } }),
      this.prisma.quotationRequest.delete({ where: { id: rfq.id } }),
    ]);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'RFQ_DELETED', module: 'PROCUREMENT', recordId: rfq.id,
      oldValue: {
        docNumber: rfq.docNumber, title: rfq.title, status: rfq.status,
        vendors: rfq.rfqVendors.length,
        quotations: rfq.quotations.map((q) => q.quoteNumber),
        hadDecision: !!rfq.comparison,
      },
      severity: 'WARNING',
    });
    return { success: true, docNumber: rfq.docNumber };
  }

  async closeRfq(rfqId: string, actor: Actor) {
    return this.updateRfqStatus(rfqId, 'CLOSED', actor);
  }

  // ---------- quotations (design §12) ----------
  /** Per-vendor answers on an RFQ. */
  async listQuotations(rfqId: string) {
    const rfq = await this.getRfq(rfqId);
    return this.prisma.quotation.findMany({
      where: { rfqId: rfq.id },
      include: {
        supplier: true,
        items: { orderBy: { id: 'asc' } },
      },
      orderBy: { quoteDate: 'desc' },
    });
  }

  async addQuotation(rfqId: string, data: {
    supplierId: string;
    quoteNumber: string;
    quoteDate?: string;
    dueDate?: string;
    validUntil?: string;
    paymentTerms?: string;
    taxIncluded?: boolean;
    note?: string;
    items: { description: string; quantity: number; unit?: string; unitPrice: number; taxPercent?: number; deliveryDays?: number; warrantyMonths?: number; discountPercent?: number }[];
  }, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    // a closed round is evidence of the answers it already has
    this.assertRfqAcceptsAnswers(rfq);
    const supplier = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
    if (!supplier || !supplier.isActive) throw new BadRequestException('A valid, active supplier is required');
    if (!data.quoteNumber?.trim()) throw new BadRequestException('Vendor quotation number is required');
    const quoteDate = this.parseDate(data.quoteDate, 'Quote date') ?? new Date();
    const dueDate = this.parseDate(data.dueDate, 'Due date');
    const validUntil = this.parseDate(data.validUntil, 'Valid-until date');
    if (await this.prisma.quotation.findFirst({ where: { rfqId: rfq.id, supplierId: data.supplierId, quoteNumber: data.quoteNumber.trim() } })) {
      throw new ConflictException(`Quotation ${data.quoteNumber} already recorded for ${supplier.name} on this RFQ`);
    }
    if (await this.prisma.quotation.findFirst({ where: { rfqId: rfq.id, supplierId: data.supplierId } })) {
      throw new ConflictException(`${supplier.name} already answered this RFQ — one quotation per vendor (design §12)`);
    }
    const invited = await this.prisma.rfqVendor.findFirst({ where: { rfqId: rfq.id, supplierId: data.supplierId } });
    if (!invited) throw new BadRequestException(`${supplier.name} is not invited on this RFQ — add the vendor first`);

    const quotation = await this.prisma.quotation.create({
      data: {
        rfqId: rfq.id,
        supplierId: data.supplierId,
        quoteNumber: data.quoteNumber.trim(),
        quoteDate,
        dueDate,
        validUntil,
        paymentTerms: data.paymentTerms?.trim() || undefined,
        taxIncluded: data.taxIncluded ?? true,
        note: data.note?.trim() || undefined,
        createdById: actor.userId,
        items: {
          create: data.items.map((it, idx) => ({
            ...this.normalizeQuotationItem(it, idx),
            createdById: actor.userId,
          })),
        },
      },
      include: { items: true, supplier: true },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'QUOTATION_CREATED', module: 'PROCUREMENT', recordId: quotation.id,
      newValue: { rfqNumber: rfq.docNumber, supplier: supplier.name, quoteNumber: quotation.quoteNumber, items: quotation.items.length },
    });
    return quotation;
  }

  /** Live comparison read model (design §13): per-quote line totals sorted top-down. */
  async compareQuotations(rfqId: string) {
    const rfq = await this.getRfq(rfqId);
    const quotes = await this.prisma.quotation.findMany({
      where: { rfqId: rfq.id },
      include: { supplier: { select: { id: true, name: true } }, items: true },
    });
    const rows = quotes.map((q) => {
      const lines = q.items.map((it) => {
        const discount = Number(it.discountPercent ?? 0);
        const net = Number(it.unitPrice) * it.quantity * (1 - discount / 100);
        const tax = net * (Number(it.taxPercent ?? 0) / 100);
        return {
          description: it.description, quantity: it.quantity, unitPrice: Number(it.unitPrice),
          discountPercent: discount, taxPercent: Number(it.taxPercent ?? 0), lineTotal: net + tax,
          deliveryDays: it.deliveryDays, warrantyMonths: it.warrantyMonths,
        };
      });
      const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
      return {
        quotationId: q.id, quoteNumber: q.quoteNumber, supplierId: q.supplier.id, supplier: q.supplier.name,
        taxIncluded: q.taxIncluded, paymentTerms: q.paymentTerms, validUntil: q.validUntil,
        lines, subtotal, lineCount: lines.length,
      };
    });
    return rows.sort((a, b) => a.subtotal - b.subtotal);
  }

  /**
   * A quotation recorded by mistake can be corrected while the round is still
   * open and no vendor has been selected: replace its header and lines. Once a
   * §14 decision exists the quote is the evidence behind that decision, so it
   * is frozen — deleting the decision has no endpoint, by design.
   */
  async updateQuotation(rfqId: string, quotationId: string, data: {
    supplierId: string;
    quoteNumber: string;
    quoteDate?: string;
    dueDate?: string;
    validUntil?: string;
    paymentTerms?: string;
    taxIncluded?: boolean;
    note?: string;
    items: { description: string; quantity: number; unit?: string; unitPrice: number; taxPercent?: number; deliveryDays?: number; warrantyMonths?: number; discountPercent?: number }[];
  }, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    this.assertQuotationMutable(rfq);
    await this.assertNoDecision(rfq);
    const quote = await this.prisma.quotation.findUnique({
      where: { id: quotationId },
      include: { supplier: { select: { name: true } }, items: true },
    });
    if (!quote || quote.rfqId !== rfq.id) throw new NotFoundException('Quotation not found on this RFQ');
    if (!data.quoteNumber?.trim()) throw new BadRequestException('Vendor quotation number is required');
    if (!data.items?.length) throw new BadRequestException('At least one quotation line is required');

    const supplier = await this.prisma.supplier.findUnique({ where: { id: data.supplierId } });
    if (!supplier || !supplier.isActive) throw new BadRequestException('A valid, active supplier is required');
    const invited = await this.prisma.rfqVendor.findFirst({ where: { rfqId: rfq.id, supplierId: data.supplierId } });
    if (!invited) throw new BadRequestException(`${supplier.name} is not invited on this RFQ — add the vendor first`);
    const quoteDate = this.parseDate(data.quoteDate, 'Quote date');
    const dueDate = this.parseDate(data.dueDate, 'Due date');
    const validUntil = this.parseDate(data.validUntil, 'Valid-until date');
    const duplicateNumber = await this.prisma.quotation.findFirst({
      where: { rfqId: rfq.id, supplierId: data.supplierId, quoteNumber: data.quoteNumber.trim(), NOT: { id: quotationId } },
    });
    if (duplicateNumber) {
      throw new ConflictException(`Quotation ${data.quoteNumber} already recorded for ${supplier.name} on this RFQ`);
    }
    const duplicateVendor = await this.prisma.quotation.findFirst({
      where: { rfqId: rfq.id, supplierId: data.supplierId, NOT: { id: quotationId } },
    });
    if (duplicateVendor) {
      throw new ConflictException(`${supplier.name} already answered this RFQ — one quotation per vendor (design §12)`);
    }

    const updated = await this.prisma.quotation.update({
      where: { id: quotationId },
      data: {
        supplierId: data.supplierId,
        quoteNumber: data.quoteNumber.trim(),
        quoteDate: quoteDate ?? quote.quoteDate,
        dueDate: dueDate ?? null,
        validUntil: validUntil ?? null,
        paymentTerms: data.paymentTerms?.trim() || null,
        taxIncluded: data.taxIncluded ?? quote.taxIncluded,
        note: data.note?.trim() || null,
        items: {
          deleteMany: {},
          create: data.items.map((it, idx) => ({
            ...this.normalizeQuotationItem(it, idx),
            createdById: actor.userId,
          })),
        },
      },
      include: { items: true, supplier: true },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'QUOTATION_UPDATED', module: 'PROCUREMENT', recordId: quotationId,
      oldValue: {
        rfqNumber: rfq.docNumber, supplier: quote.supplier.name, quoteNumber: quote.quoteNumber,
        items: quote.items.map((i) => ({ description: i.description, quantity: i.quantity, unitPrice: Number(i.unitPrice) })),
      },
      newValue: {
        rfqNumber: rfq.docNumber, supplier: updated.supplier.name, quoteNumber: updated.quoteNumber,
        items: updated.items.map((i) => ({ description: i.description, quantity: i.quantity, unitPrice: Number(i.unitPrice) })),
      },
    });
    return updated;
  }

  /** Remove a quotation recorded by mistake while the round is still open. */
  async deleteQuotation(rfqId: string, quotationId: string, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    this.assertQuotationMutable(rfq);
    await this.assertNoDecision(rfq);
    const quote = await this.prisma.quotation.findUnique({
      where: { id: quotationId },
      include: { supplier: { select: { id: true, name: true } }, items: true },
    });
    if (!quote || quote.rfqId !== rfq.id) throw new NotFoundException('Quotation not found on this RFQ');

    await this.prisma.quotation.delete({ where: { id: quotationId } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'QUOTATION_DELETED', module: 'PROCUREMENT', recordId: quotationId,
      oldValue: {
        rfqNumber: rfq.docNumber, supplier: quote.supplier.name, quoteNumber: quote.quoteNumber,
        lines: quote.items.length,
        items: quote.items.map((i) => ({ description: i.description, quantity: i.quantity, unitPrice: Number(i.unitPrice) })),
      },
      severity: 'WARNING',
    });
    return { success: true, quoteNumber: quote.quoteNumber };
  }

  /** A closed round takes no new vendors and no new answers (the API used to
   *  accept both, so a CLOSED RFQ could still grow a fresh quotation). */
  private assertRfqAcceptsAnswers(rfq: { docNumber: string; status: string }) {
    if (rfq.status !== 'OPEN') {
      throw new ConflictException(`RFQ ${rfq.docNumber} is ${rfq.status.toLowerCase()} — it accepts no new vendors or quotations`);
    }
  }

  /** Client-supplied ISO date → Date, with a 400 instead of a Prisma 500. */
  private parseDate(value: string | undefined, label: string): Date | undefined {
    if (!value) return undefined;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new BadRequestException(`${label} is not a valid date`);
    return date;
  }

  /** Quotations are evidence once the round closes or a vendor is selected. */
  private assertQuotationMutable(rfq: { docNumber: string; status: string; id: string }) {
    if (rfq.status !== 'OPEN') {
      throw new BadRequestException(`RFQ ${rfq.docNumber} is ${rfq.status.toLowerCase()} — its quotations can no longer change`);
    }
  }

  /** The §14 decision references its quotation, so the quote is frozen after it. */
  private async assertNoDecision(rfq: { docNumber: string; id: string }) {
    const decision = await this.prisma.quotationComparison.findUnique({ where: { rfqId: rfq.id }, select: { id: true } });
    if (decision) {
      throw new ConflictException(
        `RFQ ${rfq.docNumber} has a recorded vendor decision — its quotations can no longer change`,
      );
    }
  }

  // ---------- comparison / vendor selection (design §13-14) ----------
  private decisionPaperInclude() {
    return {
      recommendedSupplier: true,
      recommendedQuote: { include: { items: true, supplier: true } },
      createdBy: { select: { id: true, fullName: true } },
      supportingAttachment: { select: { id: true, filename: true, mimeType: true, size: true, createdAt: true, rfqId: true, quotationId: true } },
    };
  }

  async findComparison(rfqId: string) {
    const rfq = await this.getRfq(rfqId);
    return this.prisma.quotationComparison.findUnique({
      where: { rfqId: rfq.id },
      include: this.decisionPaperInclude(),
    });
  }

  async createComparison(rfqId: string, data: {
    recommendedSupplierId: string;
    recommendedQuoteId: string;
    selectionReason: string;
    supportingDocument?: string;
    supportingAttachmentId?: string;
  }, actor: Actor) {
    const rfq = await this.getRfq(rfqId);
    const quote = await this.prisma.quotation.findUnique({
      where: { id: data.recommendedQuoteId },
      include: { supplier: { select: { name: true } } },
    });
    if (!quote || quote.rfqId !== rfq.id) throw new NotFoundException('The recommended quotation is not on this RFQ');
    if (quote.supplierId !== data.recommendedSupplierId) {
      throw new BadRequestException('The quoted supplier must own the recommended quotation');
    }
    if (!data.selectionReason?.trim()) throw new BadRequestException('The selection reason is required (design §14 justification)');
    // §11 acceptance: the decision may reference one real paper. It must
    // belong to the recommended quotation, or to this RFQ — never to another
    // quotation or another RFQ. A wrong/unknown id is refused, never dropped.
    let supportingAttachment: { id: string; filename: string; quotationId: string | null; rfqId: string | null } | null = null;
    if (data.supportingAttachmentId) {
      supportingAttachment = await this.prisma.attachment.findUnique({ where: { id: data.supportingAttachmentId } });
      const belongsToQuote = supportingAttachment?.quotationId === quote.id;
      const belongsToRfq = supportingAttachment?.rfqId === rfq.id;
      if (!supportingAttachment || (!belongsToQuote && !belongsToRfq)) {
        throw new BadRequestException('The referenced paper must belong to the recommended quotation or to this RFQ');
      }
    }
    if (await this.prisma.quotationComparison.findUnique({ where: { rfqId: rfq.id } })) {
      throw new ConflictException('One comparison decision per RFQ (§14)');
    }

    const comparison = await this.prisma.quotationComparison.create({
      data: {
        rfqId: rfq.id,
        recommendedSupplierId: data.recommendedSupplierId,
        recommendedQuoteId: data.recommendedQuoteId,
        selectionReason: data.selectionReason.trim(),
        supportingDocument: data.supportingDocument?.trim() || undefined,
        supportingAttachmentId: supportingAttachment?.id ?? undefined,
        status: 'SELECTED',
        createdById: actor.userId,
      },
      include: this.decisionPaperInclude(),
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'COMPARISON_CREATED', module: 'PROCUREMENT', recordId: comparison.id,
      newValue: { rfqId, recommendedSupplier: comparison.recommendedSupplier.name, selectionReason: comparison.selectionReason, ...(supportingAttachment ? { supportingAttachmentId: supportingAttachment.id, supportingAttachmentFilename: supportingAttachment.filename } : {}) },
    });
    return comparison;
  }

  // ---------- helpers ----------
  private async getRfq(rfqId: string) {
    const rfq = await this.prisma.quotationRequest.findUnique({ where: { id: rfqId } });
    if (!rfq) throw new NotFoundException('RFQ not found');
    return rfq;
  }

  private async inviteVendor(rfqId: string, supplierId: string, actorUserId: string, reason = 'RFQ invite') {
    try {
      return await this.prisma.rfqVendor.create({
        data: { rfqId, supplierId, priority: 0, contactReason: reason, createdById: actorUserId },
        include: { supplier: true },
      });
    } catch {
      return this.prisma.rfqVendor.findUnique({ where: { rfqId_supplierId: { rfqId, supplierId } }, include: { supplier: true } });
    }
  }

  /**
   * Validates + normalizes PR line items (shared by create/update/bridge).
   * A blank price is allowed only on the "ask Administration to price" path:
   * such a PR cannot be submitted, it waits in the pricing queue instead.
   */
  private normalizeItems(items: PrItemInput[] | undefined, requirePrice = true) {
    if (!items || items.length === 0) throw new BadRequestException('At least one item is required');
    return items.map((it, idx) => {
      const description = (it.description ?? '').trim();
      if (!description) throw new BadRequestException(`Item ${idx + 1}: description is required`);
      const quantity = Math.floor(Number(it.quantity));
      if (!Number.isFinite(quantity) || quantity < 1) throw new BadRequestException(`Item ${idx + 1}: quantity must be at least 1`);
      const unit = (it.unit ?? '').trim();
      if (!unit) throw new BadRequestException(`Item ${idx + 1}: unit is required`);
      const price = it.estimatedUnitPrice == null ? null : Number(it.estimatedUnitPrice);
      if (price !== null && (!Number.isFinite(price) || price < 0)) {
        throw new BadRequestException(`Item ${idx + 1}: estimated unit price must be a positive number`);
      }
      if (requirePrice && !(price! > 0)) {
        throw new BadRequestException(
          `Item ${idx + 1}: estimated unit price is required (greater than 0) — the approval chain is chosen from the estimated total, or ask Administration to price it`,
        );
      }
      return {
        ...(it.id ? { id: it.id } : {}),
        description,
        quantity,
        unit,
        estimatedUnitPrice: price,
        // Req 4: optional, per line — blank is stored as NULL, never ''
        category: (it.category ?? '').trim() || null,
        accountId: it.accountId || undefined,
        assetId: it.assetId || undefined,
      };
    });
  }

  /** Validates + normalizes one quotation line (shared by addQuotation). */
  private normalizeQuotationItem(it: {
    description: string; quantity: number; unit?: string; unitPrice: number;
    taxPercent?: number; deliveryDays?: number; warrantyMonths?: number; discountPercent?: number;
  }, idx: number) {
    const description = (it.description ?? '').trim();
    if (!description) throw new BadRequestException(`Quote line ${idx + 1}: description is required`);
    const quantity = Math.floor(Number(it.quantity));
    if (!Number.isFinite(quantity) || quantity < 1) throw new BadRequestException(`Quote line ${idx + 1}: quantity must be at least 1`);
    const unitPrice = Number(it.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new BadRequestException(`Quote line ${idx + 1}: unit price must be a positive number`);

    const pct = (v: number | undefined, name: string) => {
      const n = Number(v ?? 0);
      if (!Number.isFinite(n) || n < 0 || n > 100) throw new BadRequestException(`Quote line ${idx + 1}: ${name} must be 0..100`);
      return n;
    };
    const delivery = it.deliveryDays === undefined || it.deliveryDays === null ? undefined : Math.floor(Number(it.deliveryDays));
    const warranty = it.warrantyMonths === undefined || it.warrantyMonths === null ? undefined : Math.floor(Number(it.warrantyMonths));

    return {
      description,
      quantity,
      unit: it.unit?.trim() || undefined,
      unitPrice,
      taxPercent: pct(it.taxPercent, 'taxPercent'),
      deliveryDays: Number.isFinite(delivery as number) && (delivery as number) >= 0 ? delivery : undefined,
      warrantyMonths: Number.isFinite(warranty as number) && (warranty as number) >= 0 ? warranty : undefined,
      discountPercent: pct(it.discountPercent, 'discountPercent'),
    };
  }

  /** PR summary for the workflow document description (readable in approvals). */
  private describe(items: { description: string; quantity: number; unit?: string; estimatedUnitPrice: number | null }[], justification?: string): string {
    const pending = items.some((it) => !(Number(it.estimatedUnitPrice) > 0));
    const lines = items.map(
      (it) => `• ${it.description} ×${it.quantity}${it.unit ? ` ${it.unit}` : ''} @ ${it.estimatedUnitPrice ?? 'price pending'}`,
    );
    const total = items.reduce((sum, it) => sum + Number(it.estimatedUnitPrice ?? 0) * it.quantity, 0);
    const parts = [...lines, `Estimated total: ${total.toLocaleString()}${pending ? ' (some prices pending)' : ''}`];
    if (justification?.trim()) parts.unshift(`Purpose: ${justification.trim()}`);
    return parts.join('\n');
  }
}
