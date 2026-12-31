import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApprovalActionType, Prisma, RequestDocType, WorkflowStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { legModelEnabled } from '../cars/leg-model';
import {
  carIssueBaseSql,
  carIssueNotClosedSql,
  carIssueTripDateSql,
} from '../cars/odometer-issues.sql';
import { NumberingService } from '../numbering/numbering.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';
import { EventsService } from '../events/events.service';
import { Actor } from '../org/org.service';
import { DepartmentHeadsService } from '../org/department-heads.service';
import { PROCUREMENT_SETTINGS_KEY, parseProcurementSettings } from '../procurement/procurement-settings.service';
import { EMAIL_CONFIG_KEY, parseEmailConfig } from '../notifications/email-config.service';

import { fillTemplate } from '../settings/odo-reject-templates';
import { resolveDriverTemplates } from '../settings/driver-templates';
const DOC_PREFIX: Record<string, string> = {
  GENERIC_REQUEST: 'GEN',
  CAR_REQUEST: 'CAR',
  MEETING_ROOM_REQUEST: 'MTG',
  PURCHASE_REQUEST: 'PR',
  OFFICE_SUPPLY_REQUEST: 'OSR',
  TRAVEL_REQUEST: 'TRV',
  MAINTENANCE_REQUEST: 'MRQ',
};

const OPEN_STATUSES: WorkflowStatus[] = ['SUBMITTED', 'PENDING_APPROVAL', 'ON_HOLD', 'IN_PROGRESS'];

/** P3-8 (D17): comment visibility on an approval action. */
export type CommentVisibility = 'PUBLIC' | 'INTERNAL';

/** Normalize a caller-supplied visibility; anything else stays PUBLIC. */
export function normalizeCommentVisibility(v: unknown): CommentVisibility {
  return String(v ?? '').trim().toUpperCase() === 'INTERNAL' ? 'INTERNAL' : 'PUBLIC';
}

/**
 * Doc types whose workflow depends on the request's estimated amount
 * (Procurement design §8 — amount-based approval routing).
 */
const AMOUNT_ROUTED_DOC_TYPES = new Set<string>(['PURCHASE_REQUEST']);

@Injectable()
export class WorkflowService {
  private logger = new Logger('Workflow');
  /** Injected post-boot to avoid a circular dependency (inventory ↔ workflow). */
  private inventoryHook?: { fulfill(requestId: string, actor: Actor): Promise<unknown> };
  /** R7 §9 — budget validation hook wired at bootstrap (constructor kept stable for tests). */
  private budgetHook?: { checkRequestSubmission(requestId: string): Promise<unknown> };

  /** Optional R7 §9 hook — a decision object when the PR exceed the budget, undefined when OK. */
  registerBudgetHook(hook: { checkRequestSubmission(requestId: string): Promise<unknown> }) {
    this.budgetHook = hook;
  }

  constructor(
    private prisma: PrismaService,
    private numbering: NumberingService,
    private notifications: NotificationsService,
    private audit: AuditService,
    private events?: EventsService, // optional: unit tests build this service directly
    // department tree + head resolution (parent department / branch head fallback)
    private heads?: DepartmentHeadsService,
  ) {}

  /**
   * Live push — a status transition must repaint every open tab now, not on the
   * next 15s poll. Ids only; clients refetch through the API.
   */
  private pushRequestUpdated(requestId: string) {
    try {
      this.events?.publish('request.updated', { requestId });
    } catch {
      /* SSE push is best-effort */
    }
  }  /** Register a module hook fired when its docType reaches final approval. */
  /** Optional Telegram-approval hook (wired by TelegramModule at bootstrap). */
  onSubmittedTelegram?: (requestId: string) => Promise<void>;

  registerFinalApproveHook(docType: RequestDocType, hook: (requestId: string, actor: Actor) => Promise<unknown>) {
    this.finalApproveHooks.set(docType, hook);
  }

  private finalApproveHooks = new Map<RequestDocType, (requestId: string, actor: Actor) => Promise<unknown>>();

  /** Register a module hook used when the requester cancels an APPROVED request. */
  registerCancelHook(docType: RequestDocType, hook: (requestId: string, actor: Actor) => Promise<unknown>) {
    this.cancelHooks.set(docType, hook);
  }
  registerSubmitHook(docType: RequestDocType, hook: (requestId: string, actor: Actor) => Promise<unknown>) {
    this.submitHooks.set(docType, hook);
  }

  private cancelHooks = new Map<RequestDocType, (requestId: string, actor: Actor) => Promise<unknown>>();
  private submitHooks = new Map<RequestDocType, (requestId: string, actor: Actor) => Promise<unknown>>();

  /**
   * Module status-mirror hooks: modules with a status column of their own (e.g.
   * CarRequest.status) register one of these and every workflow transition below
   * mirrors request_documents.status onto the module row in the SAME transaction
   * — one source of truth, no rows left behind at DRAFT while the document is
   * already APPROVED.
   */
  registerStatusMirror(docType: RequestDocType, mirror: (requestId: string, status: WorkflowStatus, tx: Prisma.TransactionClient) => Promise<void>) {
    this.statusMirrors.set(docType, mirror);
  }

  private statusMirrors = new Map<RequestDocType, (requestId: string, status: WorkflowStatus, tx: Prisma.TransactionClient) => Promise<void>>();

  /**
   * Module "extra viewer" hooks: user ids allowed to OPEN a request they neither
   * own nor approve — e.g. CAR_REQUEST lets the requester's department manager
   * (the optional manager-ack role) read the request they are asked to
   * acknowledge. Without this the ack was unreachable for every pure department
   * head: they hold neither ownership nor the workflow step role, so detail()
   * threw "No access" before the Car panel could render its Acknowledge button.
   */
  registerViewerHook(docType: RequestDocType, hook: (requestId: string) => Promise<string[]>) {
    this.viewerHooks.set(docType, hook);
  }

  private viewerHooks = new Map<RequestDocType, (requestId: string) => Promise<string[]>>();

  /**
   * Fire the module status mirror (best-effort: never blocks the transition).
   * Pass the open transaction when the caller has one (approve/reject/return) so
   * the module row commits atomically with the document; submit/cancel have no
   * transaction of their own and fall back to the plain client.
   */
  async mirrorStatus(docType: RequestDocType, requestId: string, status: WorkflowStatus, tx?: Prisma.TransactionClient) {
    const mirror = this.statusMirrors.get(docType);
    if (!mirror) return;
    try {
      await mirror(requestId, status, tx ?? this.prisma);
    } catch (e) {
      this.logger.warn(`status mirror failed for ${docType} ${requestId} → ${status}: ${e instanceof Error ? e.message : e}`);
    }
  }

  // ---------- helpers ----------

  private async resolveDelegation(userId: string, at: Date): Promise<string[]> {
    // returns [actual userId, ...delegate targets] — approvals made by a delegate
    // are credited to the real approver
    const active = await this.prisma.approvalDelegation.findMany({
      where: { toUserId: userId, status: 'ACTIVE', startAt: { lte: at }, endAt: { gte: at } },
    });
    return active.map((d) => d.fromUserId);
  }

  /** The department a user belongs to, from their employee record. */
  private async userDepartmentId(userId: string): Promise<string | null> {
    const employee = await this.prisma.employee.findFirst({ where: { userId }, select: { departmentId: true } });
    return employee?.departmentId ?? null;
  }

  /**
   * Head users of one department — the configured head first, then active
   * DEPARTMENT_HEAD holders of that department, then the parent department,
   * then the branch head. One helper keeps notify, approve, reject and the
   * inbox on the same rule.
   */
  private async departmentHeadUserIds(departmentId: string): Promise<string[]> {
    if (this.heads) return this.heads.headUserIds(departmentId);
    const holders = await this.prisma.userRole.findMany({
      where: { role: { name: 'DEPARTMENT_HEAD' }, user: { status: 'ACTIVE' } },
      select: { userId: true },
    });
    const ids = holders.map((h) => h.userId);
    if (ids.length === 0) return [];
    const employees = await this.prisma.employee.findMany({
      where: { userId: { in: ids }, departmentId },
      select: { userId: true },
    });
    return employees.map((e) => e.userId).filter((id): id is string => Boolean(id));
  }

  /**
   * P1-4 (Req 7, spec §7.6 / §8 risk 1): a Department Head step with nobody to
   * sign it deadlocks the request. Check it at submit, before the status moves:
   *  • requester has no department → refuse with an actionable message;
   *  • no head in the department, its parents or its branch → refuse;
   *  • the head comes from a parent or the branch → allow, and record why;
   *  • the requester IS the only head → allow, record it, and tell
   *    Administration (self-approval stays blocked, so they must sign).
   * PR only for now — the guard is reused by the IT review step (P3-1).
   */
  private async submitRouting(
    request: { departmentId: string | null; requesterId: string; docType: string },
    workflow: { steps: { roleName: string }[] },
  ): Promise<{ blocked?: string; fallback?: { code: string; reason: string } }> {
    if (request.docType !== 'PURCHASE_REQUEST') return {};
    if (!workflow.steps.some((s) => s.roleName === 'DEPARTMENT_HEAD')) return {};
    if (!request.departmentId) {
      return {
        blocked:
          'Your employee record has no department, so the Department Head step has no approver. Ask Administration to set your department, then submit again.',
      };
    }
    const resolved = this.heads
      ? await this.heads.headSource(request.departmentId)
      : { userIds: await this.departmentHeadUserIds(request.departmentId), source: 'DEPARTMENT' as const };

    if (resolved.userIds.length === 0) {
      return {
        blocked:
          'No Department Head is set for your department, its parent departments or its branch, so this request cannot be approved. Ask Administration to name a department head, then submit again.',
      };
    }
    if (resolved.source === 'PARENT' || resolved.source === 'BRANCH') {
      const reason = resolved.source === 'BRANCH'
        ? 'Fallback: neither the department nor its parents have a head — the branch head signs this step'
        : 'Fallback: the department has no head — the nearest parent department head signs this step';
      return { fallback: { code: `HEAD_FROM_${resolved.source}`, reason } };
    }
    if (resolved.userIds.length === 1 && resolved.userIds[0] === request.requesterId) {
      return {
        fallback: {
          code: 'REQUESTER_IS_HEAD',
          reason: 'The requester is the only Department Head here, so the requester cannot sign this step — Administration must sign on their behalf',
        },
      };
    }
    // P2-5: a BRANCH_HEAD step with no head for the branch would strand the
    // top band. Administration signs it on the branch head's behalf — recorded.
    if (workflow.steps.some((s) => s.roleName === 'BRANCH_HEAD')) {
      const branchHeads = await this.branchHeadUserIds(request.departmentId);
      if (branchHeads.length === 0) {
        return {
          fallback: {
            code: 'BRANCH_HEAD_MISSING',
            reason: 'No Branch Head is set for this branch — Administration signs the Branch Head step on the branch head’s behalf',
          },
        };
      }
    }
    return {};
  }

  /** Submit-time fallback: tell Administration and the requester who will sign (P1-4). */
  private async notifyRoutingFallback(
    request: { id: string; docNumber: string; title: string; requesterId: string },
    fallback: { code: string; reason: string },
  ) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const staff = await this.prisma.userRole.findMany({
      where: { role: { name: { in: ['ADMINISTRATION', 'SYSTEM_ADMIN'] } }, user: { status: 'ACTIVE' } },
      select: { userId: true },
    });
    const ids = [...new Set([...staff.map((s) => s.userId), request.requesterId])];
    await this.notifications.notifyMany(ids, {
      type: 'SUBMITTED',
      title:  fillTemplate(ntpl.workflowApprovalFallbackTitle, { p1: request.docNumber }) ,
      body:  fillTemplate(ntpl.workflowApprovalFallbackBody, { p1: request.title, p2: fallback.reason }) ,
      link: `/requests/${request.id}`,
      requestId: request.id,
    });
  }

  /**
   * The head who holds this request's Department Head step right now.
   *
   * A department or branch can name up to three heads in priority order, but
   * only one of them holds the step: the first head with an active account.
   * The others are backups — advanceHeadTurns() passes the step on when the
   * holder does not act. A null stamp means "not routed yet", so the first
   * head holds it; that keeps single-head and old in-flight data unchanged.
   */
  private async headHolder(roleName: string, departmentId: string | null | undefined, stamped: string | null | undefined): Promise<string | null> {
    const heads = departmentId ? await this.headUserIdsForStep(roleName, departmentId) : [];
    if (stamped && heads.includes(stamped)) return stamped;
    return heads[0] ?? null;
  }

  private async userRoleNames(userId: string): Promise<string[]> {
    const rows = await this.prisma.userRole.findMany({
      where: { userId, role: { name: { not: undefined } } },
      include: { role: true },
    });
    return rows.map((r) => r.role.name as string);
  }

  /**
   * Estimated amount of a request, if its doc type carries one (design §8).
   * Only amount-routed doc types are considered — everything else routes by
   * docType alone (null amount → default workflow).
   */
  private async amountFor(requestId: string, docType?: string): Promise<number | null> {
    if (docType && !AMOUNT_ROUTED_DOC_TYPES.has(docType)) return null;
    const pr = await this.prisma.purchaseRequest.findUnique({
      where: { requestId },
      include: { items: true },
    });
    if (!pr) return null;
    const total = pr.items.reduce((sum, it) => sum + Number(it.estimatedUnitPrice ?? 0) * it.quantity, 0);
    return Number.isFinite(total) ? total : null;
  }

  /**
   * Resolve the workflow for a docType (design §8, Phase 2):
   *  1. if an estimated amount is known — the active workflow whose amount band
   *     [minAmount, maxAmount] contains it (both bounds inclusive, optional);
   *  2. else the module's unbounded (default) workflow;
   *  3. else the GENERIC_REQUEST fallback.
   */
  private async workflowFor(docType: string, amount?: number | null) {
    // D5 seam: a workflow row may name a department, but routing still reads the
    // global rows only (department overrides are not configured yet). A
    // half-configured override must never take another department's requests.
    const candidates = await this.prisma.approvalWorkflow.findMany({
      where: { module: docType, active: true, departmentId: null },
      include: { steps: { orderBy: { level: 'asc' } } },
    });
    const withSteps = candidates.filter((w) => w.steps.length > 0);

    if (amount !== undefined && amount !== null) {
      const band = withSteps.find((w) => {
        const min = w.minAmount === null ? null : Number(w.minAmount);
        const max = w.maxAmount === null ? null : Number(w.maxAmount);
        if (min === null && max === null) return false; // default workflow handled below
        return (min === null || amount >= min) && (max === null || amount <= max);
      });
      if (band) return band;
    }

    const unbounded = withSteps.find((w) => w.minAmount === null && w.maxAmount === null);
    if (unbounded) return unbounded;

    const generic = await this.prisma.approvalWorkflow.findFirst({
      where: { module: 'GENERIC_REQUEST', active: true },
      include: { steps: { orderBy: { level: 'asc' } } },
    });
    return generic && generic.steps.length > 0 ? generic : null;
  }

  /**
   * P2-1: the workflow that governs THIS request. A document freezes its
   * workflow id at submit, so an edited amount band or a re-levelled step set
   * never moves a running approval onto another chain — it finishes on the one
   * it started with. Drafts and rows submitted before the freeze resolve live.
   */
  private async workflowForRequest(request: { id?: string; docType: string; workflowId?: string | null }) {
    if (request.workflowId) {
      const frozen = await this.prisma.approvalWorkflow.findUnique({
        where: { id: request.workflowId },
        include: { steps: { orderBy: { level: 'asc' } } },
      });
      // a workflow with no steps can sign nothing — resolve live instead of stranding
      if (frozen && frozen.steps.length > 0) return frozen;
    }
    return this.workflowFor(request.docType, request.id ? await this.amountFor(request.id, request.docType) : null);
  }

  /**
   * P3-4 (Req 17): tell the requester an intermediate approval happened.
   * Gated by the email-config setting notifyRequesterOnIntermediate (default
   * OFF keeps today's "next approvers only" behaviour). Best-effort: a
   * settings read failure must never fail the approval itself.
   */
  private async notifyRequesterIntermediate(request: { id: string; docNumber: string; requesterId: string; title: string }, nextLevel: number) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    try {
      const row = await this.prisma.systemSetting.findUnique({ where: { key: EMAIL_CONFIG_KEY } });
      if (!parseEmailConfig(row?.value).notifyRequesterOnIntermediate) return;
      await this.notifications.notify({
        userId: request.requesterId, type: 'APPROVED_INTERMEDIATE',
        title:  fillTemplate(ntpl.workflowApprovedIntermediateTitle, { p1: request.docNumber, p2: nextLevel - 1 }) ,
        body:  fillTemplate(ntpl.workflowApprovedIntermediateBody, { p1: request.title, p2: nextLevel }) ,
        link: `/requests/${request.id}`, requestId: request.id,
      });
    } catch (e) {
      this.logger.warn(`intermediate requester notify failed for ${request.docNumber}: ${e instanceof Error ? e.message : e}`);
    }
  }

  private async notifyApprovers(requestId: string, level: number, type: Parameters<NotificationsService['notifyMany']>[1]['type'], title: string, body: string) {
    const request = await this.prisma.requestDocument.findUnique({ where: { id: requestId }, select: { docType: true, departmentId: true, workflowId: true } });
    // resolve the workflow the same way approve/submit does — the frozen chain
    // of a submitted document, amount bands otherwise
    const workflow = request
      ? await this.workflowForRequest({ id: requestId, docType: request.docType, workflowId: request.workflowId })
      : null;
    const step = workflow?.steps.find((s) => s.level === level);
    if (!step) {
      this.logger.warn(`notifyApprovers: no step at level ${level} for ${request?.docType} ${requestId}`);
      return;
    }
    // A Department Head step belongs to the requester's own department, and only
    // ONE head holds it: the first head with an active account. The backups are
    // told only when advanceHeadTurns() passes the step on. Administration keeps
    // its on-behalf coverage.
    let holderIds: string[];
    if (this.isOrgHeadStep(step.roleName)) {
      const heads = request?.departmentId ? await this.headUserIdsForStep(step.roleName, request.departmentId) : [];
      // stamp the turn so the handoff clock has a start (a request that already
      // carries a valid holder keeps it — this is the same body for that person)
      if (request?.departmentId) {
        await this.prisma.requestDocument.update({
          where: { id: requestId },
          data: { headTurnUserId: heads[0] ?? null, headTurnAt: new Date() },
        });
      }
      const administration = await this.prisma.userRole.findMany({
        where: { role: { name: 'ADMINISTRATION' }, user: { status: 'ACTIVE' } },
        select: { userId: true },
      });
      holderIds = [...(heads[0] ? [heads[0]] : []), ...administration.map((u) => u.userId)];
    } else {
      const usersWithRole = await this.prisma.userRole.findMany({
        where: { role: { name: step.roleName }, user: { status: 'ACTIVE' } },
        select: { userId: true },
      });
      holderIds = usersWithRole.map((u) => u.userId);
    }
    let userIds = holderIds;
    // notify delegates too
    const delegations = await this.prisma.approvalDelegation.findMany({
      where: { status: 'ACTIVE', startAt: { lte: new Date() }, endAt: { gte: new Date() }, fromUserId: { in: userIds } },
      select: { toUserId: true },
    });
    userIds = [...userIds, ...delegations.map((d) => d.toUserId)];
    await this.notifications.notifyMany([...new Set(userIds)], { type, title, body, link: `/requests/${requestId}`, requestId });
  }

  /**
   * Users who could act on this request RIGHT NOW — the same authority
   * approve()/reject() enforce: holders of the current workflow step's role,
   * SYSTEM_ADMIN (the superuser bypass in approve()), and active delegates of
   * those holders (the delegation branch in approve()). The requester is
   * excluded — separation of duties, they can never act on their own request.
   *
   * Used by the Telegram approval-card fan-out so the [✅ Approve] / [❌ Reject]
   * buttons only reach people whose tap can actually succeed. (The old
   * `approvals.act` broadcast also reached Management / Department Heads, whose
   * tap always failed the step-role check with a 403.)
   */
  async approverUserIds(requestId: string): Promise<string[]> {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id: requestId },
      select: { docType: true, currentLevel: true, requesterId: true, departmentId: true, headTurnUserId: true, workflowId: true },
    });
    if (!request) return [];
    const workflow = await this.workflowForRequest({ id: requestId, docType: request.docType, workflowId: request.workflowId });
    const step = workflow?.steps.find((s) => s.level === request.currentLevel);
    if (!step) return [];
    // Department Head steps are department-scoped: only that department's head,
    // plus Administration (on-behalf) and SYSTEM_ADMIN, can act.
    // only the head on turn can act, so only that head's card is fanned out
    const headOnTurn = this.isOrgHeadStep(step.roleName)
      ? await this.headHolder(step.roleName, request.departmentId, request.headTurnUserId)
      : null;
    const holderIds: string[] = this.isOrgHeadStep(step.roleName)
      ? [
          ...(headOnTurn ? [headOnTurn] : []),
          ...(await this.prisma.userRole.findMany({
            where: { role: { name: { in: ['ADMINISTRATION', 'SYSTEM_ADMIN'] } }, user: { status: 'ACTIVE' } },
            select: { userId: true },
          })).map((h) => h.userId),
        ]
      : (await this.prisma.userRole.findMany({
          where: { role: { name: { in: [step.roleName, 'SYSTEM_ADMIN'] } }, user: { status: 'ACTIVE' } },
          select: { userId: true },
        })).map((h) => h.userId);
    const delegates = holderIds.length
      ? await this.prisma.approvalDelegation.findMany({
          where: { status: 'ACTIVE', startAt: { lte: new Date() }, endAt: { gte: new Date() }, fromUserId: { in: holderIds } },
          select: { toUserId: true },
        })
      : [];
    return [...new Set([...holderIds, ...delegates.map((d) => d.toUserId)])].filter((id) => id !== request.requesterId);
  }

  /** Departments this head may sign for — every department where they are the resolved head. */
  private async headScopeDepartmentIds(userId: string): Promise<string[]> {
    if (this.heads) return this.heads.headDepartmentIds(userId);
    const mine = await this.userDepartmentId(userId);
    return mine ? [mine] : [];
  }

  /**
   * May this user sign as the head of that department? Covers the configured
   * head, a DEPARTMENT_HEAD based in the department, the nearest parent
   * department head, and the branch head.
   */
  private async isHeadOf(userId: string, departmentId: string | null | undefined): Promise<boolean> {
    if (!departmentId) return false;
    return (await this.departmentHeadUserIds(departmentId)).includes(userId);
  }

  /**
   * P2-5 (Req 7 / ND-2): steps whose approver comes from the org tree rather
   * than from a role holder. DEPARTMENT_HEAD resolves the department chain
   * (own → parent → branch fallback); BRANCH_HEAD resolves the heads of the
   * branch the requester's department sits in, so the top band can name that
   * step explicitly instead of relying on the fallback.
   */
  private isOrgHeadStep(roleName: string): boolean {
    return roleName === 'DEPARTMENT_HEAD' || roleName === 'BRANCH_HEAD';
  }

  /** Who may sign this org-head step for that department, primary first. */
  private async headUserIdsForStep(roleName: string, departmentId: string): Promise<string[]> {
    if (roleName === 'BRANCH_HEAD') return this.branchHeadUserIds(departmentId);
    return this.departmentHeadUserIds(departmentId);
  }

  private async branchHeadUserIds(departmentId: string): Promise<string[]> {
    if (this.heads?.branchHeadUserIds) return this.heads.branchHeadUserIds(departmentId);
    return [];
  }

  /** Departments inside a branch this user heads. */
  private async branchScopeDepartmentIds(userId: string): Promise<string[]> {
    if (this.heads?.branchHeadDepartmentIds) return this.heads.branchHeadDepartmentIds(userId);
    return [];
  }

  /** May this user sign this org-head step for that department? */
  private async isOrgHeadOf(roleName: string, userId: string, departmentId: string | null | undefined): Promise<boolean> {
    if (!departmentId) return false;
    return (await this.headUserIdsForStep(roleName, departmentId)).includes(userId);
  }

  // ---------- CRUD ----------

  async create(data: { title: string; description?: string; docType?: string }, actor: Actor) {
    const docType = (data.docType || 'GENERIC_REQUEST') as keyof typeof DOC_PREFIX;
    const docNumber = await this.numbering.next(DOC_PREFIX[docType] || 'GEN');

    const employee = await this.prisma.employee.findFirst({ where: { userId: actor.userId } });

    const request = await this.prisma.requestDocument.create({
      data: {
        docNumber,
        docType: docType as never,
        title: data.title,
        description: data.description,
        requesterId: actor.userId,
        departmentId: employee?.departmentId,
      },
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'REQUEST_CREATED', module: 'WORKFLOW', recordId: request.id,
      newValue: { docNumber, title: data.title },
    });

    return request;
  }

  async update(id: string, data: { title?: string; description?: string }, actor: Actor) {
    const request = await this.mustFind(id);
    if (request.requesterId !== actor.userId) throw new ForbiddenException('Not your request');
    if (request.status !== 'DRAFT') throw new BadRequestException('Only DRAFT requests can be edited');

    const updated = await this.prisma.requestDocument.update({
      where: { id },
      data: { title: data.title, description: data.description },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'REQUEST_UPDATED', module: 'WORKFLOW', recordId: id,
      oldValue: { title: request.title, description: request.description },
      newValue: data,
    });
    return updated;
  }

  /** Car trips the Dashboard counts as unresolved odometer issues (same rules as OdometerIssuesService),
   *  limited to the recent (last 30 days) or older bucket. */
  private async carOdometerIssueRequestIds(bucket: 'recent' | 'older', includeClosed = false): Promise<string[]> {
    // Shared rule with carSummary() in backend/src/cars/odometer-issues.service.ts
    // (list filter = dashboard count). Closed issues stay out of the open list
    // unless the caller explicitly asks for the "Show closed" view.
    const useLeg = await legModelEnabled(this.prisma);
    const dateFilter = bucket === 'older'
      ? Prisma.sql`AND ${carIssueTripDateSql(useLeg)} < NOW() - INTERVAL '30 days'`
      : Prisma.sql`AND ${carIssueTripDateSql(useLeg)} >= NOW() - INTERVAL '30 days'`;
    const closedFilter = includeClosed ? Prisma.sql`` : Prisma.sql`AND ${carIssueNotClosedSql()}`;
    const rows = await this.prisma.$queryRaw<Array<{ requestId: string }>>`
      SELECT DISTINCT a."requestId"::text AS "requestId"
      FROM car_assignments a
      JOIN request_documents r ON r.id = a."requestId"
      LEFT JOIN car_requests cr ON cr."requestId" = a."requestId"
      LEFT JOIN car_trip_legs lg ON lg.id = a."activeLegId"
      WHERE r."docType" = 'CAR_REQUEST'
        AND ${carIssueBaseSql(useLeg)}
        ${closedFilter}
        ${dateFilter}
    `;
    return rows.map((r) => r.requestId);
  }

  async list(params: { page: number; pageSize: number; status?: string; mine?: boolean; dept?: boolean; docType?: string; archived?: string; q?: string; departmentId?: string; driverId?: string; odometerIssue?: boolean | 'recent' | 'older'; odometerIssueIncludeClosed?: boolean; upcoming?: boolean; sort?: 'newest' | 'startDate_asc' | 'startDate_desc' }, actor: Actor) {
    const where: Prisma.RequestDocumentWhereInput = {};
    if (params.mine) where.requesterId = actor.userId;
    if (params.status) where.status = params.status as WorkflowStatus;
    if (params.docType) where.docType = params.docType as RequestDocType;
    // auto-archived (cancelled >30d) docs are hidden unless explicitly requested:
    //   ?archived=exclude (default) · ?archived=only (archive view) · ?archived=all
    if (params.archived === 'only') where.archivedAt = { not: null };
    else if (params.archived !== 'all') where.archivedAt = null;
    if (params.dept) {
      const employee = await this.prisma.employee.findFirst({ where: { userId: actor.userId } });
      if (employee?.departmentId) where.departmentId = employee.departmentId;
      else where.requesterId = actor.userId; // no employee/department record → fall back to own requests
    }
    // Requests-tab filters. The desk searches by the person and the car, not
    // only by document number: free text covers requester, driver (the car's
    // driver or the one on a released booking), destination, vehicle and the
    // doc number. The car relation clauses are added only for CAR_REQUEST so
    // the same query stays valid for every other doc type.
    if (params.departmentId) where.departmentId = params.departmentId;
    if (params.q) {
      const text = { contains: params.q, mode: 'insensitive' as const };
      where.OR = [
        { docNumber: text },
        { title: text },
        { requester: { fullName: text } },
        // the department is how the desk names a request too ("the IT trip")
        { department: { name: text } },
        ...(params.docType === 'CAR_REQUEST'
          ? [
              { carRequest: { destination: text } },
              { carRequest: { vehicle: { vehicleNo: text } } },
              { carRequest: { driver: { name: text } } },
              { carRequest: { assignment: { driver: { name: text } } } },
            ]
          : []),
      ];
    }
    // Driver filter = the current driver OR the driver the booking was made for
    // (a released booking keeps the name on the assignment row only).
    if (params.driverId) {
      const driverClause: any = {
        OR: [
          { carRequest: { driverId: params.driverId } },
          { carRequest: { assignment: { driverId: params.driverId } } },
        ],
      };
      where.AND = Array.isArray(where.AND) ? [...where.AND, driverClause] : driverClause;
    }
    // Dashboard car-trip odometer alert: limited to the same trips the card counts.
    // A non-car list cannot match the car-only issue rule. 'recent' covers only
    // the last 30 days; 'older' covers the rest.
    if (params.odometerIssue) {
      const bucket = params.odometerIssue === 'older' ? 'older' : 'recent';
      const issueClause = params.docType === 'CAR_REQUEST'
        ? { id: { in: await this.carOdometerIssueRequestIds(bucket, params.odometerIssueIncludeClosed === true) } }
        : { id: { in: [] as string[] } };
      where.AND = Array.isArray(where.AND) ? [...where.AND, issueClause] : where.AND ? [where.AND, issueClause] : issueClause;
    }
    // Requests-tab "Upcoming only": car requests whose requested start time has
    // not passed yet. With sort=startDate_asc it finds future bookings created
    // long ago that would fall off the newest-created pages.
    if (params.upcoming && params.docType === 'CAR_REQUEST') {
      const upcomingClause = { carRequest: { startDate: { gte: new Date() } } };
      where.AND = Array.isArray(where.AND) ? [...where.AND, upcomingClause] : where.AND ? [where.AND, upcomingClause] : upcomingClause;
    }
    const startSort = params.docType === 'CAR_REQUEST'
      ? (params.sort === 'startDate_asc' ? 'asc' as const : params.sort === 'startDate_desc' ? 'desc' as const : null)
      : null;

    const [items, total] = await this.prisma.$transaction([
      this.prisma.requestDocument.findMany({
        where,
        orderBy: startSort
          ? [{ carRequest: { startDate: startSort } }, { createdAt: 'desc' as const }]
          : { createdAt: 'desc' as const },
        skip: (params.page - 1) * params.pageSize,
        take: params.pageSize,
        include: {
          requester: { select: { username: true, fullName: true } },
          department: { select: { name: true } },
          _count: { select: { attachments: true } },
          // Car Requests list: driver ack stages (✓ Noted / 🚦 Ready / 🚗 Depart / 🏁 Back)
          // shown inline — the driver works through these while the doc sits IN_PROGRESS
          // — plus the ⏰ ETA so Administration sees delays right in the list, and the
          // assigned driver's name so the status cell answers "who has the car?"
          ...(params.docType === 'CAR_REQUEST' ? {
            carRequest: {
              select: {
                // vehicleId: the list flags APPROVED rows with no car yet —
                // cleared on release too, so it always matches the assign queue
                vehicleId: true,
                // shared-trip group: the list badges every member (🔗 Shared trip)
                // and shows the group's taps (one driver, one ride)
                // — see attachSharedRideAcks()
                sharedTripId: true,
                // requested trip window — the Requests tab shows a Request Date
                // column for future bookings, and the ETA chip needs the planned end
                startDate: true,
                endDate: true,
                driver: { select: { name: true } },
                // releasedAt: an APPROVED row with no live car but an assignment
                // row means the booking was RELEASED after a car was picked — the
                // list must not call that "vehicle not assigned" (CAR-202611-0005)
                assignment: {
                  select: {
                    releasedAt: true, driverNotedAt: true, driverArrivedAt: true, departedAt: true,
                    driverBackAtOfficeAt: true, estimatedReturnAt: true,
                    // who the booking was for: "assigned then released" has to name
                    // the car and driver, not just say the request is unassigned
                    vehicle: { select: { vehicleNo: true } }, driver: { select: { name: true } },
                  },
                },
              },
            },
          } : params.docType ? {} : {
            // My Requests (mixed doc types) still needs the requested trip window
            // so a future car request shows its date range beside Created.
            carRequest: { select: { startDate: true, endDate: true } },
          }),
        },
      }),
      this.prisma.requestDocument.count({ where }),
    ]);
    if (params.docType === 'CAR_REQUEST')
      await this.attachSharedRideAcks(items as Array<{ docNumber?: string; status?: string; carRequest?: any }>);
    return { items, total, page: params.page, pageSize: params.pageSize };
  }

  /**
   * Shared ride = ONE car, ONE driver, ONE set of taps (sharedTripId group).
   * Two things are attached to every member row:
   *  - `sharedWith`: doc numbers of the OTHER members, so the list can show a
   *    "🔗 Shared trip" badge — group membership used to be visible only through
   *    the inherited taps, so a shared trip with no taps yet looked solo.
   *  - `sharedRide`: the group's taps, for a member whose own assignment row has
   *    none (the list used to draw "⏳ Noted" as if nothing happened).
   */
  private async attachSharedRideAcks(items: Array<{ docNumber?: string; status?: string; carRequest?: any }>) {
    const groups = Array.from(
      new Set(items.map((i) => i.carRequest?.sharedTripId).filter((g: unknown): g is string => typeof g === 'string')),
    );
    if (groups.length === 0) return;
    const members = await this.prisma.carRequest.findMany({
      where: { sharedTripId: { in: groups } },
      orderBy: { startDate: 'asc' },
      select: {
        sharedTripId: true,
        endDate: true,
        request: { select: { docNumber: true, status: true } },
        assignment: { select: { driverNotedAt: true, driverArrivedAt: true, departedAt: true, driverBackAtOfficeAt: true } },
      },
    });
    // a CANCELLED / REJECTED member never rode: it must not be badged as shared
    const rides = (status: string) => ['APPROVED', 'IN_PROGRESS', 'COMPLETED'].includes(status);
    // group membership is independent of taps/status: every member learns who
    // else is on the ride, so the badge survives an untouched or finished trip
    const docNumbers = new Map<string, string[]>();
    // the shared ride's effective planned end = the group's latest endDate;
    // a member with an earlier own endDate must not read as late (EtaChip)
    const groupEnd = new Map<string, Date>();
    for (const m of members) {
      if (!m.sharedTripId || !rides(m.request.status)) continue;
      const list = docNumbers.get(m.sharedTripId) ?? [];
      list.push(m.request.docNumber);
      docNumbers.set(m.sharedTripId, list);
      if (m.endDate) {
        const end = new Date(m.endDate);
        const prevEnd = groupEnd.get(m.sharedTripId);
        if (!prevEnd || end > prevEnd) groupEnd.set(m.sharedTripId, end);
      }
    }
    // one representative per group: the member with the most driver taps
    const best = new Map<string, { docNumber: string; notedAt: Date | null; arrivedAt: Date | null; departedAt: Date | null; backAtOfficeAt: Date | null; taps: number }>();
    for (const m of members) {
      if (!m.sharedTripId || !m.assignment || !rides(m.request.status)) continue;
      const a = m.assignment;
      const taps = (a.driverNotedAt ? 1 : 0) + (a.driverArrivedAt ? 1 : 0) + (a.departedAt ? 1 : 0) + (a.driverBackAtOfficeAt ? 1 : 0);
      if (taps === 0) continue;
      const prev = best.get(m.sharedTripId);
      if (prev && prev.taps >= taps) continue;
      best.set(m.sharedTripId, {
        docNumber: m.request.docNumber,
        notedAt: a.driverNotedAt,
        arrivedAt: a.driverArrivedAt,
        departedAt: a.departedAt,
        backAtOfficeAt: a.driverBackAtOfficeAt,
        taps,
      });
    }
    for (const item of items) {
      const cr = item.carRequest;
      // a CANCELLED / REJECTED row never rode — no badge, no inherited taps
      if (!cr?.sharedTripId || !rides(item.status ?? '')) continue;
      // every group member carries the badge, own taps or not
      const others = (docNumbers.get(cr.sharedTripId) ?? []).filter((d) => d !== item.docNumber);
      if (others.length > 0) cr.sharedWith = others;
      const sharedEnd = groupEnd.get(cr.sharedTripId);
      if (sharedEnd) cr.sharedEndDate = sharedEnd;
      const own = cr.assignment;
      if (own?.driverNotedAt || own?.driverArrivedAt || own?.departedAt || own?.driverBackAtOfficeAt) continue; // own taps win
      const partner = best.get(cr.sharedTripId);
      if (!partner) continue;
      cr.sharedRide = {
        docNumber: partner.docNumber,
        notedAt: partner.notedAt,
        arrivedAt: partner.arrivedAt,
        departedAt: partner.departedAt,
        backAtOfficeAt: partner.backAtOfficeAt,
      };
    }
  }

  /**
   * Who may read one request: its requester, an approver of its workflow
   * (delegate-aware, SYSTEM_ADMIN included) or a module-declared extra viewer.
   * Shared with module endpoints so an approver sees the same document — prices
   * included — that the detail page shows.
   */
  async canView(id: string, actor: Actor): Promise<boolean> {
    const request = await this.mustFind(id);
    if (request.requesterId === actor.userId) return true;
    return this.canViewAsNonOwner(request, actor);
  }

  private async canViewAsNonOwner(request: { id: string; docType: RequestDocType; workflowId?: string | null }, actor: Actor): Promise<boolean> {
    const wf = await this.workflowForRequest({ id: request.id, docType: request.docType, workflowId: request.workflowId });
    const stepRoles = (wf?.steps ?? []).map((s) => s.roleName as string);
    // Approver visibility must mirror approve(): a delegate whose principal holds
    // a step role (or SYSTEM_ADMIN) can act on this request from the inbox and
    // Telegram, so the detail page has to open for them as well. The old
    // own-roles-only check threw "No access" for exactly that delegate — e.g.
    // right after they approve a car/meeting request (Approvals navigates to
    // this page), or when the delegate opens it from their pending list.
    const delegators = await this.resolveDelegation(actor.userId, new Date());
    const ownRoles = await this.userRoleNames(actor.userId);
    const effectiveRoles = delegators.length > 0
      ? [
          ...ownRoles,
          ...(await this.prisma.userRole.findMany({ where: { userId: { in: delegators } }, include: { role: true } })).map(
            (r) => r.role.name as string,
          ),
        ]
      : ownRoles;
    if (effectiveRoles.includes('SYSTEM_ADMIN') || stepRoles.some((r) => effectiveRoles.includes(r))) return true;

    // module-declared extra viewers (CAR_REQUEST → the requester's dept manager)
    const viewerHook = this.viewerHooks.get(request.docType);
    if (viewerHook) {
      try {
        return (await viewerHook(request.id)).includes(actor.userId);
      } catch {
        // a broken hook must neither widen access nor block the owner/approver
      }
    }
    return false;
  }

  async detail(id: string, actor: Actor) {
    const request = await this.mustFind(id);
    const isOwner = request.requesterId === actor.userId;

    if (!isOwner && !(await this.canViewAsNonOwner(request, actor))) throw new ForbiddenException('No access');

    const [actions, attachments] = await Promise.all([
      this.prisma.approvalAction.findMany({
        where: { requestId: id },
        orderBy: { createdAt: 'asc' },
        include: { approver: { select: { username: true, fullName: true } } },
      }),
      this.prisma.attachment.findMany({ where: { requestId: id }, orderBy: { createdAt: 'desc' } }),
    ]);

    // current step info for approvers
    let currentStep: Awaited<ReturnType<typeof this.prisma.approvalStep.findFirst>> = null;
    if (request.status === 'PENDING_APPROVAL' || request.status === 'SUBMITTED') {
      const wf = await this.workflowForRequest({ id, docType: request.docType, workflowId: request.workflowId });
      if (wf) {
        currentStep = await this.prisma.approvalStep.findFirst({
          where: { workflowId: wf.id, level: request.currentLevel },
        });
      }
    }

    // P2-1: the chain this request follows (frozen id once submitted) so the
    // history tab can name the band every action belongs to
    const chain = await this.workflowForRequest({ id, docType: request.docType, workflowId: request.workflowId });
    const workflow = chain
      ? { id: chain.id, name: chain.name, minAmount: chain.minAmount, maxAmount: chain.maxAmount }
      : null;

    const roles = await this.userRoleNames(actor.userId);
    // P3-8 (D17): INTERNAL comments never reach the requester — the row and
    // its text are both withheld (no redacted placeholder leak). Everyone
    // else (approvers, admins, viewers) sees the full history.
    const visibleActions = isOwner
      ? actions.filter((a) => (a as any).commentVisibility !== 'INTERNAL')
      : actions;
    return { ...request, actions: visibleActions, attachments, currentStep, isOwner, roles, workflow };
  }

  // ---------- workflow transitions ----------

  /** `onBehalf` is internal (PR pricing): the caller verified the actor's permission. */
  async submit(id: string, actor: Actor, opts: { onBehalf?: boolean } = {}) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const request = await this.mustFind(id);
    if (request.requesterId !== actor.userId && !opts.onBehalf) throw new ForbiddenException('Only the requester can submit');
    if (request.status !== 'DRAFT') throw new BadRequestException(`Cannot submit from status ${request.status}`);

    const amount = await this.amountFor(id, request.docType as string);
    // A PR's route comes from its estimated total: a draft saved before prices
    // were mandatory would total 0 and quietly take the lowest band.
    if (request.docType === 'PURCHASE_REQUEST' && amount === 0) {
      throw new BadRequestException(
        'Every purchase request line needs an estimated unit price — the approval chain is chosen from the estimated total',
      );
    }

    // §9 budget check: a PR's estimated totals per account are compared with
    // that account's remaining monthly budget (real spend from invoices).
    if (request.docType === 'PURCHASE_REQUEST' && this.budgetHook) {
      const verdict = await this.budgetHook.checkRequestSubmission(id) as
        | { blocked: { account: string; estimated: number; budget: number; alreadySpent: number; remaining: number }[]; year: number; month: number }
        | undefined;
      if (verdict) {
        // Structured 409 (code BUDGET_EXCEEDED): the frontend opens a friendly
        // explain modal showing which account is blocked and its remaining
        // amount — `message` stays for plain-text consumers (Telegram, logs).
        throw new ConflictException({
          message: `Budget check (§9): ${verdict.blocked.map((b) => `${b.account} — estimated ${b.estimated.toLocaleString()} > remaining ${b.remaining.toLocaleString()}`).join('; ')} — resolve the ${verdict.year}/${verdict.month} budget first`,
          code: 'BUDGET_EXCEEDED',
          blocked: verdict.blocked,
          year: verdict.year,
          month: verdict.month,
        });
      }
    }

    // P3-1 (ND-1, §13.4): parallel IT gate — approval routing runs only when
    // the gate passes. An IT Category PR whose review is still pending (or
    // was returned for revision) stays DRAFT here; estimation and IT review
    // ran in parallel DRAFT queues before this point.
    if (request.docType === 'PURCHASE_REQUEST') {
      const pr = await this.prisma.purchaseRequest.findUnique({
        where: { requestId: id },
        select: { id: true, itReviewRequired: true, itReviewStatus: true },
      });
      // Test 10 (D14): every line's Category must be confirmed by
      // Administration before routing — a line with no category at all, or
      // one Administration never confirmed/set, stays DRAFT here.
      const unconfirmed = await this.prisma.purchaseRequestItem.findMany({
        where: { purchaseRequestId: pr?.id, OR: [{ category: null }, { categoryConfirmedAt: null }] },
        select: { description: true },
      });
      if (unconfirmed.length > 0) {
        throw new BadRequestException(
          `Administration must confirm or set the category for every line before submission: ${unconfirmed.map((i) => i.description).join(', ')}`,
        );
      }
      if (pr?.itReviewRequired && pr.itReviewStatus !== 'APPROVED') {
        throw new BadRequestException(
          pr.itReviewStatus === 'RETURNED'
            ? 'IT review returned this purchase request for revision — edit it to act on the IT comment, then submit again'
            : 'IT technical review is pending for this purchase request — approval starts once IT approves it',
        );
      }
    }

    const workflow = await this.workflowFor(request.docType as string, amount);
    if (!workflow || !workflow.active || workflow.steps.length === 0) {
      throw new BadRequestException('No active workflow configured');
    }

    // P1-4: refuse a chain that nobody can sign, record the fallback that works
    const routing = await this.submitRouting(request, workflow);
    if (routing.blocked) throw new BadRequestException(routing.blocked);

    const firstLevel = workflow.steps[0].level;
    const updated = await this.prisma.requestDocument.update({
      where: { id },
      data: {
        status: 'PENDING_APPROVAL',
        currentLevel: firstLevel,
        totalLevels: workflow.steps.length,
        submittedAt: new Date(),
        // P2-1: freeze the resolved chain and start the level clock
        workflowId: workflow.id,
        levelEnteredAt: new Date(),
        // P2-2: a resubmit starts a fresh Urgent SLA clock
        slaEscalatedLevel: null,
        ...(routing.fallback ? { fallbackReason: routing.fallback.reason } : {}),
      },
    });

    await this.prisma.approvalAction.create({
      data: {
        requestId: id, level: 0, approverId: actor.userId,
        action: 'SUBMIT', previousStatus: 'DRAFT', newStatus: 'PENDING_APPROVAL',
        // P2-1 snapshot: the role the chain opens at
        roleName: workflow.steps[0].roleName, workflowId: workflow.id,
        commentVisibility: 'PUBLIC',
      },
    });

    // module status mirror (e.g. CarRequest.status follows the document)
    await this.mirrorStatus(request.docType as RequestDocType, id, 'PENDING_APPROVAL');

    // Administration's own paperwork carries no separate Administration sign-off
    // — the document may already be APPROVED when this returns.
    const signed = await this.autoSignAdministration(id);
    if (signed.status === 'PENDING_APPROVAL') {
      await this.notifyApprovers(
        id, signed.currentLevel, 'SUBMITTED',
        fillTemplate(ntpl.wfApproverSubmittedTitle, { doc: request.docNumber }),
        fillTemplate(ntpl.wfApproverSubmittedBody, { title: request.title }),
      );
      // Telegram surface: bound Administration users get [Approve]/[Reject] buttons (optional hook)
      await this.onSubmittedTelegram?.(id).catch(() => undefined);
    }

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'REQUEST_SUBMITTED', module: 'WORKFLOW', recordId: id,
      oldValue: { status: 'DRAFT' },
      newValue: { status: 'PENDING_APPROVAL', level: firstLevel, ...(opts.onBehalf ? { onBehalfOf: request.requesterId } : {}) },
    });

    if (routing.fallback) {
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'REQUEST_ROUTED_FALLBACK', module: 'WORKFLOW', recordId: id,
        newValue: { docNumber: request.docNumber, code: routing.fallback.code, reason: routing.fallback.reason },
      });
      await this.notifyRoutingFallback(request, routing.fallback);
    }

    const submitHook = this.submitHooks.get(request.docType as RequestDocType);
    if (submitHook) {
      try {
        await submitHook(id, actor);
      } catch (e) {
        this.logger.warn(`post-submit hook failed for ${request.docNumber}: ${e instanceof Error ? e.message : e}`);
      }
    }

    this.pushRequestUpdated(id);
    return signed;
  }

  /**
   * Administration-department paperwork does not wait for Administration's own
   * signature: when the requester holds the ADMINISTRATION role, each
   * ADMINISTRATION step on their document is signed on their behalf (recorded
   * as a normal APPROVE action with an explanatory comment), so the chain moves
   * to the next independent role (an Administration officer's PR still needs
   * Department Head / Finance / Management as before). RFQs are created
   * APPROVED by procurement and never reach this path. Requesters without the
   * ADMINISTRATION role are untouched, and the requester can still never sign a
   * step they do not hold.
   */
  private async autoSignAdministration(requestId: string) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    for (;;) {
      const doc = await this.prisma.requestDocument.findUnique({ where: { id: requestId } });
      if (!doc) throw new NotFoundException('Request not found');
      if (doc.status !== 'PENDING_APPROVAL') return doc;
      const requesterId = doc.requesterId;
      const requesterRoles = await this.userRoleNames(requesterId);
      if (!requesterRoles.includes('ADMINISTRATION')) return doc;

      const workflow = await this.workflowForRequest({ id: requestId, docType: doc.docType, workflowId: doc.workflowId });
      const step = workflow?.steps.find((s) => s.level === doc.currentLevel);
      if (!step || step.roleName !== 'ADMINISTRATION') return doc;

      const isLastLevel = doc.currentLevel >= doc.totalLevels;
      const newStatus: WorkflowStatus = isLastLevel ? 'APPROVED' : 'PENDING_APPROVAL';
      const nextLevel = isLastLevel ? doc.currentLevel : doc.currentLevel + 1;
      const requester = await this.prisma.user.findUnique({ where: { id: requesterId }, select: { username: true } });
      const actor: Actor = { userId: requesterId, username: requester?.username ?? 'requester' };
      const signedLevel = doc.currentLevel;
      const previousStatus = doc.status;

      const updated = await this.prisma.$transaction(async (tx) => {
        const r = await tx.requestDocument.update({
          where: { id: requestId },
          data: {
            status: newStatus,
            currentLevel: nextLevel,
            ...(isLastLevel ? {} : { levelEnteredAt: new Date() }),
          },
        });
        await tx.approvalAction.create({
          data: {
            requestId, level: signedLevel, approverId: requesterId,
            action: isLastLevel ? 'FINAL_APPROVE' : 'APPROVE',
            comment: 'Auto-approved — Administration department request needs no separate Administration sign-off',
            previousStatus, newStatus,
            // P2-1 snapshot: auto-sign records the step it signed
            roleName: step.roleName, workflowId: step.workflowId, commentVisibility: 'PUBLIC',
          },
        });
        await this.mirrorStatus(doc.docType as RequestDocType, requestId, newStatus, tx);
        return r;
      });

      await this.audit.log({
        userId: requesterId, username: actor.username,
        action: isLastLevel ? 'REQUEST_FINAL_APPROVED' : 'REQUEST_APPROVED',
        module: 'WORKFLOW', recordId: requestId,
        oldValue: { status: previousStatus, level: signedLevel },
        newValue: { status: newStatus, level: nextLevel, autoApproved: true },
      });

      if (isLastLevel) {
        await this.notifications.notify({
          userId: requesterId, type: 'FINAL_APPROVED',
          title:  fillTemplate(ntpl.workflowApprovedAutoAdminTitle, { p1: doc.docNumber }) ,
          body:  fillTemplate(ntpl.workflowApprovedAutoAdminBody, {  }) ,
          link: `/requests/${requestId}`, requestId,
        });
        const hook = this.finalApproveHooks.get(doc.docType as RequestDocType);
        if (hook) {
          try {
            await hook(requestId, actor);
          } catch (e) {
            this.logger.warn(`post-approval hook failed for ${doc.docNumber}: ${e instanceof Error ? e.message : e}`);
          }
        }
        this.pushRequestUpdated(requestId);
        return updated;
      }

      this.pushRequestUpdated(requestId);
      // not the last step — read the document again and sign the next step if it is
      // another Administration signature
    }
  }

  async approve(id: string, comment: string | undefined, actor: Actor, commentVisibility?: CommentVisibility | unknown) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const request = await this.mustFind(id);
    if (request.status !== 'PENDING_APPROVAL') throw new BadRequestException(`Cannot approve from status ${request.status}`);
    // separation of duties: a requester can never approve/reject their own request
    if (request.requesterId === actor.userId) {
      throw new ForbiddenException('You cannot act on your own request');
    }

    const workflow = await this.workflowForRequest({ id, docType: request.docType, workflowId: request.workflowId });
    if (!workflow) throw new BadRequestException('No active workflow configured');
    const step = await this.prisma.approvalStep.findFirstOrThrow({
      where: { workflowId: workflow.id, level: request.currentLevel },
    });
    const roles = await this.userRoleNames(actor.userId);
    const now = new Date();

    // A Department Head step is signed by the chosen head of the requester's
    // department (parent / branch fallback included) — no DEPARTMENT_HEAD role
    // needed — or by the Administration office on that head's behalf.
    // P2-5: BRANCH_HEAD steps use the same machinery, resolved from the branch.
    const isHeadStep = this.isOrgHeadStep(step.roleName);
    const isAdministration = roles.includes('ADMINISTRATION');
    const isSuperadmin = roles.includes('SYSTEM_ADMIN');
    // Sequential head routing: one head holds the step at a time. The first head
    // with an active account holds it; a backup holds it only after the handoff
    // clock passed it on, so a backup cannot sign early.
    const onTurn = isHeadStep ? await this.headHolder(step.roleName, request.departmentId, request.headTurnUserId) : null;
    const isChosenHead = isHeadStep && onTurn !== null && onTurn === actor.userId;
    const actsForHead = isHeadStep && isAdministration && !isChosenHead && !isSuperadmin;
    // a resolved head who is not on turn yet gets a clear reason, not "requires role"
    if (isHeadStep && !isSuperadmin && !isAdministration && !isChosenHead && (await this.isOrgHeadOf(step.roleName, actor.userId, request.departmentId))) {
      throw new ForbiddenException('Another head holds this step right now — it passes to you if they do not act');
    }
    let actingFor: string | null = null; // delegation: approve on behalf of
    let onBehalfOfDepartment: string | null = null;
    let onBehalfDeptName: string | null = null;
    if (actsForHead && request.departmentId) {
      // Administration signing another department's head step: on-behalf
      onBehalfOfDepartment = request.departmentId;
      onBehalfDeptName = (await this.prisma.department.findUnique({ where: { id: request.departmentId }, select: { name: true } }))?.name ?? null;
      actingFor = onTurn;
    }

    const isDirect = isSuperadmin || isChosenHead || actsForHead || roles.includes(step.roleName);
    if (!isDirect) {
      const delegations = await this.resolveDelegation(actor.userId, now);
      const delegateUserRoles = await this.prisma.userRole.findMany({
        where: { userId: { in: delegations }, role: { name: step.roleName } },
      });
      if (delegateUserRoles.length > 0) {
        const delegatorId = delegateUserRoles[0].userId;
        // a delegated head keeps that head's department scope
        if (this.isOrgHeadStep(step.roleName) && !(await this.isOrgHeadOf(step.roleName, delegatorId, request.departmentId))) {
          throw new ForbiddenException('Department Head approval is limited to that head\u2019s own department');
        }
        // a delegation is only good while the delegator holds the step
        if (this.isOrgHeadStep(step.roleName) && onTurn !== delegatorId) {
          throw new ForbiddenException('Only the head who holds this step can delegate it right now');
        }
        actingFor = delegatorId;
      } else {
        throw new ForbiddenException(`Requires role ${step.roleName} (or a delegation)`);
      }
    } else if (isHeadStep && !isSuperadmin && !isAdministration && !isChosenHead) {
      // a DEPARTMENT_HEAD holder based in another department
      throw new ForbiddenException('Department Head approval is limited to your own department \u2014 Administration signs on the head\u2019s behalf');
    }

    const isLastLevel = request.currentLevel >= request.totalLevels;
    const newStatus: WorkflowStatus = isLastLevel ? 'APPROVED' : 'PENDING_APPROVAL';
    const nextLevel = isLastLevel ? request.currentLevel : request.currentLevel + 1;

    const updated = await this.prisma.$transaction(async (tx) => {
      // ONE approver wins: the read above is a snapshot, so two approvers (or a
      // double-delivered Telegram tap) both passed it, both wrote an
      // ApprovalAction and both advanced the chain (audit P2-5). The conditional
      // write is the guard; a lost race rolls back this whole transaction, so the
      // second signature leaves no trace.
      const claim = await tx.requestDocument.updateMany({
        where: { id, status: 'PENDING_APPROVAL', currentLevel: request.currentLevel },
        data: { status: newStatus, currentLevel: nextLevel, ...(isLastLevel ? {} : { levelEnteredAt: new Date() }) },
      });
      if (claim.count === 0) {
        throw new ConflictException('Another approver already acted on this request — reload it');
      }
      await tx.approvalAction.create({
        data: {
          requestId: id, level: request.currentLevel,           approverId: actor.userId,
          action: isLastLevel ? 'FINAL_APPROVE' : 'APPROVE',
          comment: onBehalfDeptName
            ? [comment, `On behalf of the ${onBehalfDeptName} Department Head`].filter(Boolean).join(' — ')
            : comment,
          previousStatus: request.status, newStatus,
          // P2-1 snapshot: the role that signed, the chain it signed on, and the
          // person this signature acts for (delegation / on-behalf)
          roleName: step.roleName, workflowId: workflow.id, actingForId: actingFor,
          commentVisibility: normalizeCommentVisibility(commentVisibility),
        },
      });
      // module status mirror — same transaction as the document update
      await this.mirrorStatus(request.docType as RequestDocType, id, newStatus, tx);
      return (await tx.requestDocument.findUnique({ where: { id } })) ?? request;
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: isLastLevel ? 'REQUEST_FINAL_APPROVED' : 'REQUEST_APPROVED',
      module: 'WORKFLOW', recordId: id,
      oldValue: { status: request.status, level: request.currentLevel },
      newValue: { status: newStatus, level: nextLevel, actingFor, onBehalfOfDepartment },
    });

    if (isLastLevel) {
      await this.notifications.notify({
        userId: request.requesterId, type: 'FINAL_APPROVED',
        title:  fillTemplate(ntpl.workflowApprovedFinalTitle, { p1: request.docNumber }) ,
        body:  fillTemplate(ntpl.workflowApprovedFinalBody, {  }) ,
        link: `/requests/${id}`, requestId: id,
      });
      // module hook (e.g. office supply → stock deduction / fulfillment)
      const hook = this.finalApproveHooks.get(request.docType);
      if (hook) {
        try {
          await hook(id, actor);
        } catch (e) {
          // the approval stands; fulfillment issues are surfaced in the module + logs
          this.logger.warn(`post-approval hook failed for ${request.docNumber}: ${e instanceof Error ? e.message : e}`);
        }
      }
    } else {
      // The next step may be Administration's own signature on Administration's
      // own document — sign it and move on instead of notifying anyone.
      const signed = await this.autoSignAdministration(id);
      if (signed.status === 'PENDING_APPROVAL') {
        await this.notifyApprovers(
          id, signed.currentLevel, 'SUBMITTED',
          fillTemplate(ntpl.wfApproverNextTitle, { doc: request.docNumber, level: signed.currentLevel }),
          fillTemplate(ntpl.wfApproverNextBody, { title: request.title }),
        );
        // P3-4: same transition, requester side (setting-gated) — the audit
        // above recorded level currentLevel; the next level is the signed one
        await this.notifyRequesterIntermediate(request, signed.currentLevel);
      }
      this.pushRequestUpdated(id);
      return signed;
    }

    this.pushRequestUpdated(id); // approval flips the badge/status in every open tab
    return updated;
  }

  /**
   * Approver authority check shared by approve/reject/return: the actor must hold the
   * current workflow step's role (or act via an active delegation). Used by the
   * reject/return paths which the controller-level guards cannot scope per-request.
   */
  private async assertApproverForStep(request: { id: string; docType: string; currentLevel: number; requesterId?: string; departmentId?: string | null; headTurnUserId?: string | null; workflowId?: string | null }, actor: Actor) {
    // separation of duties: a requester can never act on their own request
    if (request.requesterId === actor.userId) {
      throw new ForbiddenException('You cannot act on your own request');
    }
    const workflow = await this.workflowForRequest({ id: request.id, docType: request.docType, workflowId: request.workflowId });
    if (!workflow) throw new BadRequestException('No active workflow configured');
    const step = await this.prisma.approvalStep.findFirstOrThrow({
      where: { workflowId: workflow.id, level: request.currentLevel },
    });
    const roles = await this.userRoleNames(actor.userId);
    const isSuperadmin = roles.includes('SYSTEM_ADMIN');
    const isAdministration = roles.includes('ADMINISTRATION');
    // Department Head steps are department-scoped (parent and branch heads
    // included) and signable without the DEPARTMENT_HEAD role;
    // Administration signs on the head's behalf.
    const isHeadStep = this.isOrgHeadStep(step.roleName);
    // only the head on turn may reject or return the request
    const onTurn = isHeadStep ? await this.headHolder(step.roleName, request.departmentId, request.headTurnUserId) : null;
    const isChosenHead = isHeadStep && onTurn !== null && onTurn === actor.userId;
    if (isHeadStep && !isSuperadmin && !isAdministration && !isChosenHead && (await this.isOrgHeadOf(step.roleName, actor.userId, request.departmentId))) {
      throw new ForbiddenException('Another head holds this step right now — it passes to you if they do not act');
    }

    if (isSuperadmin || isChosenHead || (isHeadStep && isAdministration) || roles.includes(step.roleName)) {
      if (isHeadStep && !isSuperadmin && !isAdministration && !isChosenHead) {
        throw new ForbiddenException('Department Head approval is limited to your own department \u2014 Administration signs on the head\u2019s behalf');
      }
      return {
        workflow,
        step,
        // Administration signing a Department Head step acts for that head
        actingForId: isHeadStep && isAdministration && !isChosenHead && !isSuperadmin ? onTurn : null,
      };
    }

    const delegations = await this.resolveDelegation(actor.userId, new Date());
    if (delegations.length > 0) {
      const delegateUserRoles = await this.prisma.userRole.findMany({
        where: { userId: { in: delegations }, role: { name: step.roleName } },
      });
      if (delegateUserRoles.length > 0) {
        if (this.isOrgHeadStep(step.roleName) && !(await this.isOrgHeadOf(step.roleName, delegateUserRoles[0].userId, request.departmentId))) {
          throw new ForbiddenException('Department Head approval is limited to that head\u2019s own department');
        }
        // a delegation is only good while the delegator holds the step
        if (this.isOrgHeadStep(step.roleName) && onTurn !== delegateUserRoles[0].userId) {
          throw new ForbiddenException('Only the head who holds this step can delegate it right now');
        }
        return { workflow, step, actingForId: delegateUserRoles[0].userId };
      }
    }
    throw new ForbiddenException(`Requires role ${step.roleName} (or a delegation)`);
  }

  async reject(id: string, comment: string | undefined, actor: Actor, commentVisibility?: CommentVisibility | unknown) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const request = await this.mustFind(id);
    if (request.status !== 'PENDING_APPROVAL') throw new BadRequestException(`Cannot reject from status ${request.status}`);
    if (!comment) throw new BadRequestException('A comment is required when rejecting');
    const { workflow, step, actingForId } = await this.assertApproverForStep(request, actor);
    // P3-8 leak fix: one normalized value drives both the stored row and the
    // requester notification below. An INTERNAL reject must never put its
    // comment text in the REJECTED notice — the requester gets a general body.
    const visibility = normalizeCommentVisibility(commentVisibility);

    const updated = await this.prisma.$transaction(async (tx) => {
      // ONE actor wins: same conditional claim as approve(). Without it a
      // concurrent reject or a reject racing an approve could close a request
      // twice (or close an already-approved one) and leave conflicting actions.
      const claim = await tx.requestDocument.updateMany({
        where: { id, status: 'PENDING_APPROVAL' },
        data: { status: 'REJECTED' },
      });
      if (claim.count === 0) {
        throw new ConflictException('Another approver already acted on this request — reload it');
      }
      await tx.approvalAction.create({
        data: {
          requestId: id, level: request.currentLevel, approverId: actor.userId,
          action: 'REJECT', comment, previousStatus: request.status, newStatus: 'REJECTED',
          roleName: step.roleName, workflowId: workflow.id, actingForId,
          commentVisibility: visibility,
        },
      });
      // module status mirror — same transaction as the document update
      await this.mirrorStatus(request.docType as RequestDocType, id, 'REJECTED', tx);
      return (await tx.requestDocument.findUnique({ where: { id } })) ?? request;
    });

    await this.notifications.notify({
      userId: request.requesterId, type: 'REJECTED',
      title:  fillTemplate(ntpl.workflowRejectedTitle, { p1: request.docNumber }) ,
      // P3-8 leak fix: PUBLIC keeps the exact reason text; INTERNAL sends a
      // general body only. The stored internal comment stays audit-only.
      body: visibility === 'INTERNAL'
        ? ntpl.wfRejectedInternalBody
        : comment,
      link: `/requests/${id}`, requestId: id,
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'REQUEST_REJECTED', module: 'WORKFLOW', recordId: id,
      oldValue: { status: request.status }, newValue: { status: 'REJECTED' },
    });

    this.pushRequestUpdated(id);
    return updated;
  }

  /** Return to requester for correction → back to DRAFT, requester can resubmit. */
  async returnToRequester(id: string, comment: string | undefined, actor: Actor, commentVisibility?: CommentVisibility | unknown) {
    // §13.4 point 3: a RETURN is a revision instruction — without a comment
    // the requester has nothing to act on, so it is mandatory for every step.
    const ntpl = await resolveDriverTemplates(this.notifications);
    if (!comment?.trim()) throw new BadRequestException('A reason comment is required to return a request');
    // P3-8 (D17): a RETURN's comment is the revision instruction, so it must
    // stay requester-visible — an INTERNAL return would strand them.
    const _vis = normalizeCommentVisibility(commentVisibility);
    if (_vis === 'INTERNAL') throw new BadRequestException('A return comment must be visible to the requester');
    const request = await this.mustFind(id);
    if (request.status !== 'PENDING_APPROVAL') throw new BadRequestException(`Cannot return from status ${request.status}`);
    const { workflow, step, actingForId } = await this.assertApproverForStep(request, actor);

    const updated = await this.prisma.$transaction(async (tx) => {
      const r = await tx.requestDocument.update({
        where: { id },
        data: { status: 'DRAFT', currentLevel: 0, levelEnteredAt: null, slaEscalatedLevel: null },
      });
      await tx.approvalAction.create({
        data: {
          requestId: id, level: request.currentLevel, approverId: actor.userId,
          action: 'RETURN', comment, previousStatus: request.status, newStatus: 'DRAFT',
          roleName: step.roleName, workflowId: workflow.id, actingForId,
          commentVisibility: 'PUBLIC',
        },
      });
      // module status mirror — back to DRAFT alongside the document
      await this.mirrorStatus(request.docType as RequestDocType, id, 'DRAFT', tx);
      return r;
    });

    await this.notifications.notify({
      userId: request.requesterId, type: 'RETURNED',
      title:  fillTemplate(ntpl.workflowReturnedTitle, { p1: request.docNumber }) ,
      body: comment || ntpl.wfReturnedDefaultBody,
      link: `/requests/${id}`, requestId: id,
    });

    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'REQUEST_RETURNED', module: 'WORKFLOW', recordId: id,
      oldValue: { status: request.status }, newValue: { status: 'DRAFT' },
    });

    this.pushRequestUpdated(id);
    return updated;
  }

  async cancel(id: string, actor: Actor, reason?: string) {
    // P1-6: a cancel always needs a written reason (spec S8). The DELETE route
    // has no body, so the controller also accepts ?reason= — one mandatory rule.
    const ntpl = await resolveDriverTemplates(this.notifications);
    const cancelReason = (reason ?? '').trim();
    if (!cancelReason) throw new BadRequestException('Cancel reason is required');
    const request = await this.mustFind(id);
    if (request.requesterId !== actor.userId) throw new ForbiddenException('Only the requester can cancel');
    if (!['DRAFT', 'PENDING_APPROVAL', 'SUBMITTED'].includes(request.status)) {
      throw new BadRequestException(`Cannot cancel from status ${request.status}`);
    }

    const updated = await this.prisma.requestDocument.update({
      where: { id }, data: { status: 'CANCELLED', cancelReason },
    });
    // module status mirror (e.g. CarRequest.status follows the document)
    await this.mirrorStatus(request.docType as RequestDocType, id, 'CANCELLED');
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'REQUEST_CANCELLED', module: 'WORKFLOW', recordId: id,
      oldValue: { status: request.status }, newValue: { status: 'CANCELLED', cancelReason },
    });
    // the current-level approvers may still have it in their inbox — clear the stale entry
    try {
      const workflow = await this.workflowForRequest({ id, docType: request.docType, workflowId: request.workflowId });
      const step = workflow?.steps.find((s) => s.level === request.currentLevel) ?? null;
      if (step) {
        // Department Head steps belong to the requester's own department: only
        // that head and the Administration office (which signs on their behalf)
        // are told — other departments' heads never had this request anyway.
        const onTurn = this.isOrgHeadStep(step.roleName) ? await this.headHolder(step.roleName, request.departmentId, request.headTurnUserId) : null;
        const holderIds: string[] = this.isOrgHeadStep(step.roleName)
          ? [
              ...(onTurn ? [onTurn] : []),
              ...(await this.prisma.userRole.findMany({
                where: { role: { name: 'ADMINISTRATION' }, user: { status: 'ACTIVE' } },
                select: { userId: true },
              })).map((h) => h.userId),
            ]
          : (await this.prisma.userRole.findMany({
              where: { role: { name: step.roleName }, user: { status: 'ACTIVE' } },
              select: { userId: true },
            })).map((h) => h.userId);
        for (const userId of [...new Set(holderIds)]) {
          if (userId === actor.userId) continue;
          await this.notifications.notify({
            userId, type: 'CANCELLED',
            title:  fillTemplate(ntpl.workflowWithdrawnTitle, { p1: request.docNumber }) ,
            body:  fillTemplate(ntpl.workflowWithdrawnBody, { p1: request.title, p2: cancelReason }) ,
            link: `/requests/${id}`, requestId: id,
          });
        }
      }
    } catch {
      // notification is best-effort; the cancellation itself must not fail
    }
    return updated;
  }

  /**
   * Requester-initiated cancel of an APPROVED (or in-flight) request —
   * "I no longer need this". Delegates to the owning module's admin-cancel so
   * the vehicle/room is freed and Administration + the driver are notified
   * (in-app + Telegram mirror). Only the requester may do this.
   */
  async cancelApproved(id: string, actor: Actor, reason?: string) {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const cancelReason = (reason ?? '').trim();
    if (!cancelReason) throw new BadRequestException('Cancel reason is required');
    const request = await this.mustFind(id);
    // P1-6 / spec S8: an APPROVED (or in-flight) Purchase Request may no longer
    // be cancelled by the requester alone. Administration must authorise it,
    // and only while no downstream commitment exists (no PO, no GRN stock).
    // Other doc types keep the existing requester-cancel behaviour.
    if (request.docType === 'PURCHASE_REQUEST') {
      const roles = await this.userRoleNames(actor.userId);
      const isAdmin = roles.includes('ADMINISTRATION') || roles.includes('SYSTEM_ADMIN');
      if (!isAdmin) {
        throw new ForbiddenException('An approved purchase request can only be cancelled with Administration authorisation — ask Administration to cancel it');
      }
      const pr = await this.prisma.purchaseRequest.findUnique({
        where: { requestId: id },
        select: { id: true, purchaseOrders: { select: { id: true, poNumber: true, status: true, goodsReceipts: { select: { id: true } } } } },
      });
      if (!pr) throw new NotFoundException('Purchase request not found');
      const livePos = pr.purchaseOrders.filter((po) => po.status !== 'CANCELLED');
      if (livePos.length > 0) {
        const grns = livePos.flatMap((po) => po.goodsReceipts);
        if (grns.length > 0) {
          throw new ConflictException(`Cannot cancel: goods have already been received (${grns.length} GRN) — reverse the receipt first`);
        }
        throw new ConflictException(`Cannot cancel: purchase order(s) ${livePos.map((po) => po.poNumber).join(', ')} already exist — cancel the PO first`);
      }
    } else if (request.requesterId !== actor.userId) {
      // legacy path (cars / rooms / supplies): Administration may also cancel
      // on the requester's behalf, everyone else must be the requester.
      const roles = await this.userRoleNames(actor.userId);
      if (!roles.includes('ADMINISTRATION') && !roles.includes('SYSTEM_ADMIN')) {
        throw new ForbiddenException('Only the requester can cancel their request');
      }
    }
    if (!['APPROVED', 'IN_PROGRESS'].includes(request.status)) {
      throw new BadRequestException(`Cannot cancel from status ${request.status} — use Recall while awaiting approval`);
    }
    const hook = this.cancelHooks.get(request.docType);
    if (hook) {
      await hook(id, actor);
    } else {
      await this.prisma.requestDocument.update({ where: { id }, data: { status: 'CANCELLED', cancelReason } });
      await this.mirrorStatus(request.docType as RequestDocType, id, 'CANCELLED');
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'REQUEST_CANCELLED_APPROVED', module: 'WORKFLOW', recordId: id,
      oldValue: { status: request.status },
      newValue: { status: 'CANCELLED', cancelReason, docType: request.docType },
    });
    // tell the requester when Administration cancelled on their behalf
    if (request.requesterId !== actor.userId) {
      await this.notifications.notify({
        userId: request.requesterId, type: 'CANCELLED',
        title:  fillTemplate(ntpl.workflowCancelledByAdminTitle, { p1: request.docNumber }) ,
        body:  fillTemplate(ntpl.workflowCancelledByAdminBody, { p1: request.title, p2: cancelReason }) ,
        link: `/requests/${id}`, requestId: id,
      }).catch(() => undefined);
    }
    return { success: true };
  }

  /** Approvals inbox: pending requests I can actually act on — my roles (per docType) match the resolved workflow step, plus the SYSTEM_ADMIN superuser bypass and active delegations. Own requests are excluded (approve() rejects them). */
  async inbox(actor: Actor, page = 1, pageSize = 20) {
    const where = await this.inboxWhere(actor);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.requestDocument.findMany({
        where,
        orderBy: { submittedAt: 'asc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          requester: { select: { username: true, fullName: true } },
          department: { select: { name: true } },
          // Pending Approvals shows a future car request's requested date range
          carRequest: { select: { startDate: true, endDate: true } },
        },
      }),
      this.prisma.requestDocument.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }

  /**
   * Sidebar badge for the same inbox — COUNT only, so a 15s poll never pulls
   * document rows or joins.
   */
  async inboxCount(actor: Actor) {
    return this.prisma.requestDocument.count({ where: await this.inboxWhere(actor) });
  }

  /**
   * The inbox filter, shared by inbox() and inboxCount() so the badge can never
   * disagree with the list it opens.
   */
  private async inboxWhere(actor: Actor): Promise<Prisma.RequestDocumentWhereInput> {
    const roles = await this.userRoleNames(actor.userId);
    const now = new Date();

    // delegations I am acting for
    const delegations = await this.prisma.approvalDelegation.findMany({
      where: { toUserId: actor.userId, status: 'ACTIVE', startAt: { lte: now }, endAt: { gte: now } },
    });
    const effectiveRoleSets: string[][] = [roles];
    for (const d of delegations) {
      effectiveRoleSets.push(await this.userRoleNames(d.fromUserId));
    }
    const allRoles = [...new Set(effectiveRoleSets.flat())];
    // SYSTEM_ADMIN bypass — mirrors approve()'s superuser check and the
    // approverUserIds `role in [step.roleName, 'SYSTEM_ADMIN']` fan-out: an admin
    // may act at ANY level of ANY workflow, so their inbox must list every
    // pending request. Workflow steps never name SYSTEM_ADMIN as a step role,
    // so without this the admin's Pending Approvals list was always empty even
    // though their approve() tap succeeds everywhere.
    const isSuperadmin = allRoles.includes('SYSTEM_ADMIN');
    // The Administration office is organisation-wide: it sees every department's
    // queue and signs Department Head steps on that head's behalf.
    const isAdministration = allRoles.includes('ADMINISTRATION');
    const seesAllDepartments = isSuperadmin || isAdministration;
    // Departments where this user is the resolved head — their own head picks
    // and any department they are delegated for. A chosen head does not need
    // the DEPARTMENT_HEAD role, so this scope is what puts their head step in
    // the inbox; the same scope keeps other departments out.
    let myHeadScopes: string[] | undefined;
    const headScopes = async () => {
      if (myHeadScopes === undefined) {
        const ids = new Set<string>();
        for (const owner of [actor.userId, ...delegations.map((d) => d.fromUserId)]) {
          for (const dept of await this.headScopeDepartmentIds(owner)) ids.add(dept);
        }
        myHeadScopes = [...ids];
      }
      return myHeadScopes;
    };
    // P2-5: a BRANCH_HEAD step looks at the departments inside a branch this
    // reader heads — separate from the department-head scope, so a dept head
    // never sees a branch step (and the reverse).
    let myBranchScopes: string[] | undefined;
    const branchScopes = async () => {
      if (myBranchScopes === undefined) {
        const ids = new Set<string>();
        for (const owner of [actor.userId, ...delegations.map((d) => d.fromUserId)]) {
          for (const dept of await this.branchScopeDepartmentIds(owner)) ids.add(dept);
        }
        myBranchScopes = [...ids];
      }
      return myBranchScopes;
    };
    // Who can be on turn for this reader: themselves and any head they hold an
    // active delegation for. A head step shows in the inbox only for that id —
    // a backup sees it after advanceHeadTurns() passes the step on.
    const onTurnIds = [actor.userId, ...delegations.map((d) => d.fromUserId)];

    // resolve the applicable workflow per docType, then match (docType, level) pairs
    // by role — prevents cross-workflow level leakage (e.g. head seeing CAR requests)
    const pendingDocTypes = await this.prisma.requestDocument.findMany({
      where: { status: 'PENDING_APPROVAL' },
      select: { docType: true },
      distinct: ['docType'],
    });

    const or: Prisma.RequestDocumentWhereInput[] = [];
    for (const { docType } of pendingDocTypes) {
      if (AMOUNT_ROUTED_DOC_TYPES.has(docType as string)) continue; // handled per-request below
      const wf = await this.workflowFor(docType as string);
      if (!wf || !wf.active) continue;
      for (const step of wf.steps) {
        const role = step.roleName as string;
        const viaRole = allRoles.includes(role);
        // Administration covers Department Head steps — signed on the head's behalf.
        const viaAdministration = this.isOrgHeadStep(role) && isAdministration;
        // a chosen head signs without the role, so their head step belongs here
        const viaHead = this.isOrgHeadStep(role) && !seesAllDepartments
          && (await (role === 'BRANCH_HEAD' ? branchScopes() : headScopes())).length > 0;
        if (!(isSuperadmin || viaRole || viaAdministration || viaHead)) continue;
        // Department-level approval is scoped to the request's own department,
        // so the TPT head never sees (or signs) a CY request.
        if (this.isOrgHeadStep(role) && !seesAllDepartments) {
          const scopes = await (role === 'BRANCH_HEAD' ? branchScopes() : headScopes());
          if (scopes.length === 0) continue;
          or.push({
            docType: docType as RequestDocType,
            currentLevel: step.level,
            // sequential routing: only the head on turn (or an unrouted row) sees
            // the head step, so a backup's inbox stays empty until its turn
            OR: [
              { departmentId: { in: scopes }, headTurnUserId: { in: onTurnIds } },
              { departmentId: { in: scopes }, headTurnUserId: null },
            ],
          });
        } else {
          or.push({ docType: docType as RequestDocType, currentLevel: step.level });
        }
      }
    }

    // amount-routed doc types (design §8): the workflow — and therefore the
    // approving role at the current level — depends on each request's total,
    // so resolve per request instead of per docType
    const amountRoutedTypes = [...AMOUNT_ROUTED_DOC_TYPES];
    if (amountRoutedTypes.length > 0) {
      const amountRoutedPending = await this.prisma.requestDocument.findMany({
        where: { status: 'PENDING_APPROVAL', docType: { in: amountRoutedTypes as RequestDocType[] } },
        select: { id: true, docType: true, currentLevel: true, departmentId: true, headTurnUserId: true, workflowId: true },
      });
      for (const doc of amountRoutedPending) {
        const wf = await this.workflowForRequest({ id: doc.id, docType: doc.docType, workflowId: doc.workflowId });
        const step = wf?.steps.find((s) => s.level === doc.currentLevel);
        if (!step) continue;
        const role = step.roleName as string;
        const viaRole = allRoles.includes(role);
        const viaAdministration = this.isOrgHeadStep(role) && isAdministration;
        const viaHead = this.isOrgHeadStep(role) && !seesAllDepartments
          && (await (role === 'BRANCH_HEAD' ? branchScopes() : headScopes())).length > 0;
        if (!(isSuperadmin || viaRole || viaAdministration || viaHead)) continue;
        if (this.isOrgHeadStep(role) && !seesAllDepartments) {
          const scopes = await (role === 'BRANCH_HEAD' ? branchScopes() : headScopes());
          if (!doc.departmentId || !scopes.includes(doc.departmentId)) continue;
          // sequential routing: a backup sees it only after the step passes on
          if (doc.headTurnUserId && !onTurnIds.includes(doc.headTurnUserId)) continue;
        }
        or.push({ id: doc.id });
      }
    }

    return or.length > 0
      ? { status: 'PENDING_APPROVAL', requesterId: { not: actor.userId }, OR: or }
      : { status: 'PENDING_APPROVAL', requesterId: { not: actor.userId }, id: { in: [] } };
  }

  /**
   * Auto-archive: CANCELLED requests older than 30 days leave the default lists
   * (soft archive — archivedAt set; ?archived=only/all still reaches them).
   * Kept REJECTED out of scope on purpose: rejections may still be contested.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async archiveStaleCancelled() {
    const days = Number(process.env.ARCHIVE_AFTER_DAYS || 30);
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000);
    const res = await this.prisma.requestDocument.updateMany({
      where: { status: 'CANCELLED', archivedAt: null, updatedAt: { lt: cutoff } },
      data: { archivedAt: new Date() },
    });
    if (res.count > 0) {
      this.logger.log(`auto-archived ${res.count} cancelled request(s) older than ${days}d`);
      await this.audit.log({
        action: 'REQUESTS_AUTO_ARCHIVED', module: 'WORKFLOW',
        newValue: { count: res.count, olderThanDays: days },
      });
    }
  }

  /** Escalation: escalate pending L1 requests older than N days to MANAGEMENT (Plan §5). */
  @Cron(CronExpression.EVERY_HOUR)
  async escalateStaleRequests() {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const hours = Number(process.env.ESCALATION_AFTER_HOURS || 72);
    const cutoff = new Date(Date.now() - hours * 3600 * 1000);

    // P2-2 follow-up: a PURCHASE_REQUEST now has its own Urgent SLA clock that
    // notifies without moving the level. This generic cron still SKIPS a level,
    // so it must never touch a PR — two escalations on one request would
    // contradict each other.
    const stale = await this.prisma.requestDocument.findMany({
      where: {
        status: 'PENDING_APPROVAL', currentLevel: 1, escalated: false,
        submittedAt: { lt: cutoff }, docType: { not: 'PURCHASE_REQUEST' },
      },
      take: 50,
    });

    for (const request of stale) {
      if (request.docType === 'PURCHASE_REQUEST') continue; // belt and braces
      // only escalate when the resolved workflow actually has a next level
      const wf = await this.workflowForRequest({ id: request.id, docType: request.docType, workflowId: request.workflowId });
      const current = (wf?.steps ?? []).find((s) => s.level === request.currentLevel);
      const next = (wf?.steps ?? []).find((s) => s.level > request.currentLevel);
      if (!next) continue; // single-level workflow — nothing to escalate to
      await this.prisma.requestDocument.update({
        where: { id: request.id },
        data: { escalated: true, currentLevel: next.level, levelEnteredAt: new Date() },
      });
      await this.prisma.approvalAction.create({
        data: {
          requestId: request.id, level: request.currentLevel, approverId: request.requesterId,
          action: 'RETURN', comment: `Auto-escalated to ${next.roleName} after ${hours}h pending`,
          previousStatus: 'PENDING_APPROVAL', newStatus: 'PENDING_APPROVAL',
          // P2-1 snapshot: the step the request sat on when the clock ran out
          roleName: (current ?? next).roleName, workflowId: wf?.id, commentVisibility: 'PUBLIC',
        },
      });
      await this.notifyApprovers(
        request.id, next.level, 'ESCALATED',
        fillTemplate(ntpl.wfApproverEscalatedTitle, { doc: request.docNumber }),
        fillTemplate(ntpl.wfApproverEscalatedBody, { hours }),
      );
      await this.notifications.notify({
        userId: request.requesterId, type: 'ESCALATED',
        title:  fillTemplate(ntpl.workflowEscalatedRequesterTitle, { p1: request.docNumber }) ,
        body:  fillTemplate(ntpl.workflowEscalatedRequesterBody, {  }) ,
        link: `/requests/${request.id}`, requestId: request.id,
      });
    }
    if (stale.length > 0) console.log(`[workflow] escalated ${stale.length} stale request(s)`);
  }

  /**
   * P2-2 (Req 11, ND-7): the Urgent SLA clock.
   *
   * A URGENT purchase request may sit `urgentSlaHours` (setting, default 72 —
   * calendar hours) at one approval level. The next level's approvers and the
   * requester are then told, ONCE per level entry. The request does not move:
   * no level is skipped and nothing is auto-approved, so the original stage
   * keeps tracking. NORMAL requests get no clock (ND-7), and the generic
   * Level-1 escalation above is a separate mechanism that stays unchanged.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async escalateUrgentSla() {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const hours = await this.urgentSlaHours();
    const cutoff = new Date(Date.now() - hours * 3600 * 1000);
    const stale = await this.prisma.requestDocument.findMany({
      where: {
        status: 'PENDING_APPROVAL',
        docType: 'PURCHASE_REQUEST',
        levelEnteredAt: { lt: cutoff },
        purchaseRequest: { priority: 'URGENT' },
      },
      select: {
        id: true, docNumber: true, title: true, docType: true, currentLevel: true,
        requesterId: true, workflowId: true, slaEscalatedLevel: true,
      },
      take: 50,
    });
    let sent = 0;
    for (const request of stale) {
      // one notice per level entry; the flag is written before the notify so a
      // second run cannot send the same notice again
      if (request.slaEscalatedLevel === request.currentLevel) continue;
      const wf = await this.workflowForRequest({ id: request.id, docType: request.docType, workflowId: request.workflowId });
      const step = wf?.steps.find((s) => s.level === request.currentLevel);
      const next = wf?.steps.find((s) => s.level > request.currentLevel);
      await this.prisma.requestDocument.update({
        where: { id: request.id },
        data: { slaEscalatedLevel: request.currentLevel },
      });
      if (next) {
        await this.notifyApprovers(
          request.id, next.level, 'ESCALATED',
          fillTemplate(ntpl.wfApproverUrgentTitle, { doc: request.docNumber }),
          fillTemplate(ntpl.wfApproverUrgentBody, {
            title: request.title, hours, level: request.currentLevel, role: step?.roleName ?? ntpl.wfApproverRoleFallback,
          }),
        );
      }
      await this.notifications.notify({
        userId: request.requesterId, type: 'ESCALATED',
        title:  fillTemplate(ntpl.workflowUrgentSlaRequesterTitle, { p1: request.docNumber }) ,
        body:  fillTemplate(ntpl.workflowUrgentSlaRequesterBody, { p1: hours, p2: request.currentLevel, p3: next ? ntpl.wfUrgentNextNotified : ntpl.wfUrgentLastApprover }) ,
        link: `/requests/${request.id}`, requestId: request.id,
      });
      await this.audit.log({
        action: 'REQUEST_URGENT_SLA_ESCALATED', module: 'WORKFLOW', recordId: request.id,
        newValue: {
          docNumber: request.docNumber, level: request.currentLevel,
          nextLevel: next?.level ?? null, hours, priority: 'URGENT',
        },
      });
      sent++;
    }
    if (sent > 0) this.logger.log(`Urgent SLA: told the next approvers on ${sent} request(s) past ${hours}h`);
    return sent;
  }

  /** P2-2: the Urgent SLA threshold from settings (default 72 calendar hours). */
  private async urgentSlaHours(): Promise<number> {
    const row = await this.prisma.systemSetting.findUnique({ where: { key: PROCUREMENT_SETTINGS_KEY } });
    return parseProcurementSettings(row?.value).urgentSlaHours;
  }

  /**
   * Sequential head routing: a Department Head step sits with one head at a
   * time. When the head on turn does not act within HEAD_HANDOFF_AFTER_HOURS
   * (default 24), the step passes to the next head in priority order and that
   * head is notified. The last head keeps it — the Management escalation above
   * still applies. Runs hourly, so the real wait is the limit plus up to 1h.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async advanceHeadTurns() {
    const ntpl = await resolveDriverTemplates(this.notifications);
    const hours = Number(process.env.HEAD_HANDOFF_AFTER_HOURS || 24);
    const cutoff = new Date(Date.now() - hours * 3600 * 1000);
    const waiting = await this.prisma.requestDocument.findMany({
      where: { status: 'PENDING_APPROVAL', headTurnAt: { lt: cutoff } },
      select: { id: true, docNumber: true, docType: true, currentLevel: true, departmentId: true, headTurnUserId: true, workflowId: true },
      take: 100,
    });
    let moved = 0;
    for (const request of waiting) {
      const wf = await this.workflowForRequest({ id: request.id, docType: request.docType, workflowId: request.workflowId });
      const step = wf?.steps.find((s) => s.level === request.currentLevel);
      if (!step || !this.isOrgHeadStep(step.roleName)) continue;
      const heads = request.departmentId ? await this.headUserIdsForStep(step.roleName, request.departmentId) : [];
      const current = request.headTurnUserId && heads.includes(request.headTurnUserId) ? request.headTurnUserId : heads[0];
      if (!current) continue;
      const next = heads[heads.indexOf(current) + 1];
      const now = new Date();
      if (!next) {
        // the last head keeps the step; re-stamp so this row stops being scanned
        await this.prisma.requestDocument.update({ where: { id: request.id }, data: { headTurnUserId: current, headTurnAt: now } });
        continue;
      }
      await this.prisma.requestDocument.update({ where: { id: request.id }, data: { headTurnUserId: next, headTurnAt: now } });
      moved++;
      await this.notifications.notify({
        userId: next, type: 'SUBMITTED',
        title:  fillTemplate(ntpl.workflowHeadStepPassedTitle, { p1: request.docNumber }) ,
        body:  fillTemplate(ntpl.workflowHeadStepPassedBody, { p1: hours }) ,
        link: `/requests/${request.id}`, requestId: request.id,
      });
      await this.audit.log({
        action: 'HEAD_STEP_PASSED', module: 'WORKFLOW', recordId: request.id,
        oldValue: { head: current }, newValue: { head: next, afterHours: hours },
      });
    }
    if (moved > 0) this.logger.log(`passed ${moved} head step(s) to the next head after ${hours}h`);
  }

  /**
   * One-time backfill for requests that were already waiting at a Department
   * Head step before sequential routing existed. Stamp the first head with an
   * active account and start the handoff clock, so only that head holds the
   * step. Idempotent — a row that already carries a stamp is left alone.
   */
  async backfillHeadTurns() {
    const pending = await this.prisma.requestDocument.findMany({
      where: { status: 'PENDING_APPROVAL', headTurnUserId: null },
      select: { id: true, docType: true, currentLevel: true, departmentId: true, workflowId: true },
    });
    let stamped = 0;
    for (const request of pending) {
      if (!request.departmentId) continue;
      const wf = await this.workflowForRequest({ id: request.id, docType: request.docType, workflowId: request.workflowId });
      const step = wf?.steps.find((s) => s.level === request.currentLevel);
      if (!step || !this.isOrgHeadStep(step.roleName)) continue;
      const heads = await this.headUserIdsForStep(step.roleName, request.departmentId);
      if (!heads[0]) continue;
      await this.prisma.requestDocument.update({
        where: { id: request.id },
        data: { headTurnUserId: heads[0], headTurnAt: new Date() },
      });
      stamped++;
    }
    this.logger.log(`stamped ${stamped} pending head step(s) with the first head`);
    return stamped;
  }

  private async mustFind(id: string) {
    const request = await this.prisma.requestDocument.findUnique({
      where: { id },
      include: {
        requester: { select: { id: true, username: true, fullName: true } },
        department: { select: { id: true, name: true } },
      },
    });
    if (!request) throw new NotFoundException('Request not found');
    return request;
  }
}
