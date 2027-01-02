import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AnnouncementPriority, AnnouncementStatus, AnnouncementTargetType, Prisma, RoleName } from '@prisma/client';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.module';
import { NumberingService } from '../numbering/numbering.service';
import { NotificationsService } from '../notifications/notifications.service';
import { AuditService } from '../audit/audit.service';
import { InboundCaptureInput, InboundHandledBy, TelegramService } from '../telegram/telegram.service';
import { EventsService } from '../events/events.service';
import { Actor } from '../org/org.service';
import { htmlToText, sanitizeHtml } from './sanitize-html';
import { fillTemplate } from '../settings/odo-reject-templates';
import { resolveDriverTemplates } from '../settings/driver-templates';

const CATEGORIES = ['GENERAL', 'OFFICE', 'FACILITY', 'TRANSPORT', 'MEETING_ROOM', 'MAINTENANCE', 'SAFETY', 'HOLIDAY', 'IT', 'EMERGENCY', 'OTHER'] as const;
const PRIORITIES = ['NORMAL', 'IMPORTANT', 'URGENT', 'EMERGENCY'] as const;

/** Only a raise counts as news (F5) — lowering a priority re-notifies nobody. */
const PRIORITY_RANK: Record<string, number> = { NORMAL: 0, IMPORTANT: 1, URGENT: 2, EMERGENCY: 3 };

/**
 * Plain-text mirror of a stored body, used for search (Step G). Always built
 * from the SANITIZED html, so the column holds exactly what readers see as
 * text (no tags, no entities, no picture captions — htmlToText drops them).
 */
const searchTextOf = (sanitizedHtml: string): string => htmlToText(sanitizedHtml);

/** Escape a plain string for Telegram's HTML parse mode. */
const escapeTgHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Never keep a live binding code in the log: `/start USR-ABCDEF` is stored as
 * `/start ••••` so the Messages tab cannot be used to link someone else's chat
 * (plan §6).
 */
const maskInboundText = (text: string): string => {
  const t = text.trim();
  if (!/^\/start(@\w+)?(\s|$)/i.test(t)) return t;
  const rest = t.replace(/^\/start(@\w+)?/i, '').trim();
  return rest ? '/start ••••' : '/start';
};

export interface TargetInput {
  targetType: 'ALL' | 'DEPARTMENT' | 'ROLE' | 'EMPLOYEE' | 'BRANCH';
  targetId?: string;
}

@Injectable()
export class AnnouncementsService {
  private uploadRoot = process.env.UPLOAD_PATH || '/app/uploads';

  constructor(
    private prisma: PrismaService,
    private numbering: NumberingService,
    private notifications: NotificationsService,
    private audit: AuditService,
    private telegram: TelegramService,
    private events?: EventsService,
  ) {}

  // ---------- helpers ----------

  /** The one rule for which notices an employee may see (listMine + findOneForMe).
   *  Published, inside its publish/end window, and targeted at the actor via ALL,
   *  EMPLOYEE, ROLE, DEPARTMENT or BRANCH. Both views build their Prisma `where`
   *  from this alone, so the list and the shared-link detail cannot drift. */
  private async visibleToMeWhere(actor: Actor): Promise<Record<string, unknown>> {
    const roles = await this.prisma.userRole.findMany({ where: { userId: actor.userId }, include: { role: true } });
    const roleNames = roles.map((r) => r.role.name as string);
    const mine = await this.prisma.employee.findFirst({ where: { userId: actor.userId }, select: { departmentId: true, branchId: true } });
    const now = new Date();
    return {
      status: 'PUBLISHED',
      publishAt: { lte: now },
      OR: [{ endAt: null }, { endAt: { gt: now } }],
      AND: [
        {
          OR: [
            { targets: { some: { targetType: 'ALL' } } },
            { targets: { some: { targetType: 'EMPLOYEE', targetId: actor.userId } } },
            { targets: { some: { targetType: 'ROLE', targetId: { in: roleNames } } } },
            ...(mine?.departmentId ? [{ targets: { some: { targetType: 'DEPARTMENT' as const, targetId: mine.departmentId } } }] : []),
            ...(mine?.branchId ? [{ targets: { some: { targetType: 'BRANCH' as const, targetId: mine.branchId } } }] : []),
          ],
        },
      ],
    };
  }

  /** Resolve a target input to a label + validation against live org data. */
  private async resolveTarget(t: TargetInput): Promise<{ targetType: AnnouncementTargetType; targetId: string | null; targetLabel: string }> {
    switch (t.targetType) {
      case 'ALL':
        return { targetType: 'ALL', targetId: null, targetLabel: 'Everyone' };
      case 'DEPARTMENT': {
        if (!t.targetId) throw new BadRequestException('Department target requires targetId');
        const d = await this.prisma.department.findUnique({ where: { id: t.targetId } });
        if (!d) throw new BadRequestException('Department not found');
        return { targetType: 'DEPARTMENT', targetId: d.id, targetLabel: d.name };
      }
      case 'BRANCH': {
        if (!t.targetId) throw new BadRequestException('Branch target requires targetId');
        const b = await this.prisma.branch.findUnique({ where: { id: t.targetId } });
        if (!b) throw new BadRequestException('Branch not found');
        return { targetType: 'BRANCH', targetId: b.id, targetLabel: b.name };
      }
      case 'ROLE': {
        if (!t.targetId) throw new BadRequestException('Role target requires targetId');
        const roles = Object.values(RoleName);
        if (!roles.includes(t.targetId as never)) throw new BadRequestException('Unknown role');
        return { targetType: 'ROLE', targetId: t.targetId, targetLabel: t.targetId };
      }
      case 'EMPLOYEE': {
        if (!t.targetId) throw new BadRequestException('Employee target requires targetId');
        const u = await this.prisma.user.findUnique({ where: { id: t.targetId }, select: { id: true, fullName: true, status: true } });
        if (!u) throw new BadRequestException('User not found');
        return { targetType: 'EMPLOYEE', targetId: u.id, targetLabel: u.fullName };
      }
      default:
        throw new BadRequestException('Invalid target type');
    }
  }

  /** All users matching an announcement's targets (computed live — never a stale snapshot). */
  /** Active users one target reaches, before any de-duplication across targets. */
  private async idsForTarget(t: { targetType: AnnouncementTargetType; targetId: string | null }): Promise<string[]> {
    switch (t.targetType) {
      case 'ALL': {
        const all = await this.prisma.user.findMany({ where: { status: 'ACTIVE' }, select: { id: true } });
        return all.map((u) => u.id);
      }
      case 'DEPARTMENT': {
        const rows = await this.prisma.employee.findMany({
          where: { departmentId: t.targetId ?? '', user: { status: 'ACTIVE' } },
          select: { userId: true },
        });
        return rows.map((r) => r.userId).filter((v): v is string => !!v);
      }
      case 'BRANCH': {
        const rows = await this.prisma.employee.findMany({
          where: { branchId: t.targetId ?? '', user: { status: 'ACTIVE' } },
          select: { userId: true },
        });
        return rows.map((r) => r.userId).filter((v): v is string => !!v);
      }
      case 'ROLE': {
        const rows = await this.prisma.userRole.findMany({
          where: { role: { name: t.targetId as never }, user: { status: 'ACTIVE' } },
          select: { userId: true },
        });
        return rows.map((r) => r.userId);
      }
      case 'EMPLOYEE': {
        const u = await this.prisma.user.findUnique({ where: { id: t.targetId ?? '' }, select: { id: true, status: true } });
        return u?.status === 'ACTIVE' ? [u.id] : [];
      }
      default:
        return [];
    }
  }

  private async audienceIds(announcementId: string): Promise<string[]> {
    const targets = await this.prisma.announcementTarget.findMany({ where: { announcementId } });
    if (targets.length === 0) return [];
    const ids = new Set<string>();
    for (const t of targets) for (const id of await this.idsForTarget(t)) ids.add(id);
    return [...ids];
  }

  /**
   * Who a set of picks would reach, before anything is created. The form calls
   * this while the manager ticks departments, roles and people so the real
   * head-count (union, duplicates removed) is visible before publishing.
   */
  async previewAudience(targets: TargetInput[]) {
    if (!targets?.length) return { total: 0, groups: [] as { label: string; count: number }[], duplicates: 0 };
    const resolved = await Promise.all(targets.map((t) => this.resolveTarget(t)));
    const seen = new Set<string>();
    const groups: { label: string; count: number }[] = [];
    let sum = 0;
    for (const r of resolved) {
      const ids = await this.idsForTarget(r);
      for (const id of ids) seen.add(id);
      groups.push({ label: r.targetLabel, count: ids.length });
      sum += ids.length;
    }
    return { total: seen.size, groups, duplicates: sum - seen.size };
  }

  /**
   * The end-date rule, in exactly one place: create() and update() both call it,
   * so the two paths cannot disagree. The body carries a `code` because the web
   * client decides where to show the message — keying that off the wording meant
   * a copy edit could silently drop the error under the wrong field.
   */
  private assertEndDate(publishAt: Date | null, endAt: Date | null, live: boolean) {
    if (!endAt) return;
    if (Number.isNaN(endAt.getTime())) {
      throw new BadRequestException({ code: 'END_AT_INVALID', message: 'Invalid end date' });
    }
    if (publishAt && endAt <= publishAt) {
      throw new BadRequestException({
        code: 'END_BEFORE_SEND',
        message: 'End date must be after the send date',
      });
    }
    // Expiring a live notice in the past removes it from every list on the next
    // sweep, and an EXPIRED notice can no longer be edited — so that one-way door
    // has to be the confirmed Unpublish, not a typo in a date box.
    if (live && endAt.getTime() <= Date.now()) {
      throw new BadRequestException({
        code: 'END_IN_PAST',
        message: 'A live notice cannot expire in the past — unpublish it instead',
      });
    }
  }

  // ---------- admin CRUD ----------

  async create(data: {
    title: string; content: string; category?: string; priority?: string; requiresAck?: boolean;
    publishAt?: string; endAt?: string; targets: TargetInput[];
  }, actor: Actor) {
    if (!data.title?.trim()) throw new BadRequestException('Title is required');
    if (!data.content?.trim()) throw new BadRequestException('Content is required');
    const category = (CATEGORIES as readonly string[]).includes(data.category || '') ? data.category : 'GENERAL';
    const priority = (PRIORITIES as readonly string[]).includes(data.priority || '') ? data.priority : 'NORMAL';
    if (!data.targets?.length) throw new BadRequestException('At least one target is required');
    const resolved = await Promise.all(data.targets.map((t) => this.resolveTarget(t)));

    const publishAt = data.publishAt ? new Date(data.publishAt) : null;
    const endAt = data.endAt ? new Date(data.endAt) : null;
    this.assertEndDate(publishAt, endAt, false);

    // DRAFT if no publish date, SCHEDULED if future publish date
    const status: AnnouncementStatus = !publishAt ? 'DRAFT' : publishAt > new Date() ? 'SCHEDULED' : 'DRAFT';

    // The ANN number is claimed at publish, not at create (Step 2): a draft
    // has no code yet. The sanitized body is computed once here because the
    // plain-text search mirror (Step G) must match it exactly.
    const cleanContent = sanitizeHtml(data.content.trim(), { images: true, fontSizes: true, attachmentIds: [] });
    const a = await this.prisma.announcement.create({
      data: {
        title: data.title.trim(),
        // rich text is stored as sanitized HTML — scripts/styles/event handlers never survive
        // a brand-new notice owns no file yet, so every picture is dropped here;
        // the pictures arrive later through update() once the draft has an id
        content: cleanContent,
        searchText: searchTextOf(cleanContent),
        category: category as never,
        priority: priority as never,
        status,
        publishAt,
        endAt,
        // IMPORTANT/URGENT/EMERGENCY always require ack; NORMAL can opt in
        requiresAck: priority === 'NORMAL' ? data.requiresAck === true : true,
        createdById: actor.userId,
        targets: { create: resolved },
      },
      include: { targets: true },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_CREATED', module: 'ANNOUNCEMENT', recordId: a.id,
      newValue: { code: a.code, title: a.title, priority: a.priority, requiresAck: a.requiresAck, status: a.status },
    });
    return a;
  }

  async update(id: string, data: {
    title?: string; content?: string; category?: string; priority?: string; requiresAck?: boolean; endAt?: string | null;
  }, actor: Actor) {
    const a = await this.prisma.announcement.findUnique({ where: { id }, include: { targets: true } });
    if (!a) throw new NotFoundException('Announcement not found');
    if (a.status === 'EXPIRED') throw new ConflictException('Expired announcements cannot be edited');

    // create() has always refused an end date before the publish date; the PATCH
    // path did not, so an edit could store a notice that expires before it is sent.
    // only when this request actually sets the end date: an untouched, already
        // passed expiry must not block an unrelated edit
    if (data.endAt !== undefined) {
      this.assertEndDate(a.publishAt, data.endAt === null ? null : new Date(data.endAt), a.status === 'PUBLISHED');
    }

    // content edits after publish stay possible but are audit-logged (decision log 2026-09-23)
    // The body is sanitized ONCE here: the stored HTML and its plain-text
    // search mirror (Step G) then always describe the same words.
    const cleanContent = data.content !== undefined
      ? sanitizeHtml(data.content.trim(), {
          images: true,
          fontSizes: true,
          // only the files that belong to THIS notice may stay in its body
          // (no picture in the body means no lookup at all)
          attachmentIds: /<img\b/i.test(data.content)
            ? (await this.prisma.attachment.findMany({ where: { announcementId: id }, select: { id: true } })).map((f) => f.id)
            : [],
        })
      : undefined;
    const validPriority = !!data.priority && (PRIORITIES as readonly string[]).includes(data.priority);
    const nextPriority = validPriority ? data.priority! : a.priority;
    const priorityChanged = nextPriority !== a.priority;
    // IMPORTANT/URGENT/EMERGENCY always require ack; NORMAL stores the explicit choice
    // (an edit that switches a higher priority down to NORMAL defaults to no ack unless asked).
    const nextRequiresAck = nextPriority !== 'NORMAL'
      ? true
      : data.requiresAck !== undefined
        ? data.requiresAck === true
        : priorityChanged
          ? false
          : a.requiresAck;
    // Turning acknowledgement off after people have already acked would orphan
    // the ack history (ackAt rows are kept). Keep the button on instead.
    if (a.requiresAck && !nextRequiresAck) {
      const acked = await this.prisma.announcementRead.count({
        where: { announcementId: id, ackAt: { not: null } },
      });
      if (acked > 0) {
        throw new ConflictException('This notice already has acknowledgements — keep the Acknowledge button on');
      }
    }
    const updated = await this.prisma.announcement.update({
      where: { id },
      data: {
        title: data.title?.trim(),
        content: cleanContent,
        searchText: cleanContent !== undefined ? searchTextOf(cleanContent) : undefined,
        category: (CATEGORIES as readonly string[]).includes(data.category || '') ? data.category as never : undefined,
        priority: validPriority ? data.priority as never : undefined,
        endAt: data.endAt === null ? null : data.endAt ? new Date(data.endAt) : undefined,
        requiresAck: nextRequiresAck,
      },
      include: { targets: true },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_UPDATED', module: 'ANNOUNCEMENT', recordId: id,
      oldValue: { title: a.title, priority: a.priority, requiresAck: a.requiresAck, endAt: a.endAt, status: a.status },
      newValue: { ...data, requiresAck: nextRequiresAck },
    });
    // F5: raising the priority of a live notice is the admin saying "this got
    // serious". People who already scrolled past it never look again, so the
    // ack prompt goes out once more — to those who have not acked, because a
    // second card for someone who already did is pure noise (plan §9.4 F5).
    const raised = a.status === 'PUBLISHED'
      && (PRIORITY_RANK[updated.priority] ?? 0) > (PRIORITY_RANK[a.priority] ?? 0);
    if (raised) {
      await this.reNotifyPriorityRaise(updated, a.priority, actor).catch((e) =>
        console.warn(`[announcements] priority re-notify failed for ${id}: ${(e as Error).message}`));
    }
    // A live Normal notice that just turned acknowledgement ON needs the same
    // prompt: everyone who has not acked gets the card with the Acknowledge button once
    // (without the album they already saw). A priority raise already re-sent it
    // above, so skip that case to avoid a second card.
    const ackTurnedOn = a.status === 'PUBLISHED' && !a.requiresAck && updated.requiresAck && !raised;
    if (ackTurnedOn) {
      await this.reNotifyAckRequired(updated, actor).catch((e) =>
        console.warn(`[announcements] ack re-notify failed for ${id}: ${(e as Error).message}`));
    }
    return updated;
  }

  /** Single notice for an employee — only when /mine would show it to them.
   *  DRAFT/SCHEDULED/EXPIRED and notices not targeted at the actor read as
   *  not-found, so a shared link never leaks a hidden notice. Shape matches
   *  one /mine row plus attachments, so the employee detail view opens as-is. */
  async findOneForMe(id: string, actor: Actor) {
    const a = await this.prisma.announcement.findFirst({
      where: { id, ...(await this.visibleToMeWhere(actor)) },
      include: {
        reads: { where: { userId: actor.userId }, select: { ackAt: true } },
        createdBy: { select: { fullName: true } },
        attachments: { orderBy: { createdAt: 'asc' }, take: 4, select: { id: true, filename: true, mimeType: true, size: true } },
      },
    });
    if (!a) throw new NotFoundException('Announcement not found');
    const photos = (a.attachments ?? []).filter((f: any) => f.mimeType.startsWith('image/'));
    return {
      ...a,
      createdBy: a.createdBy?.fullName ?? null,
      read: a.reads.length > 0,
      acked: a.reads[0]?.ackAt ?? null,
      photos,
    };
  }

  /** One notice for reading (the messages tab's side panel, admin detail). */
  async findOne(id: string) {
    const a = await this.prisma.announcement.findUnique({
      where: { id },
      include: { targets: true, createdBy: { select: { fullName: true } }, attachments: true },
    });
    if (!a) throw new NotFoundException('Announcement not found');
    return {
      ...a,
      createdBy: a.createdBy?.fullName ?? null,
      attachments: a.attachments.map((x) => ({ id: x.id, filename: x.filename, size: x.size, mimeType: x.mimeType })),
    };
  }

  /**
   * "Use as template": copy the text, classification and audience into a fresh
   * DRAFT. The schedule is cleared and pictures are left behind (the files belong
   * to the source notice), so nothing can be published by accident.
   */
  async duplicate(id: string, actor: Actor) {
    const a = await this.prisma.announcement.findUnique({ where: { id }, include: { targets: true } });
    if (!a) throw new NotFoundException('Announcement not found');
    const copy = await this.create(
      {
        title: `${a.title} (copy)`.slice(0, 200),
        content: a.content,
        category: a.category,
        priority: a.priority,
        requiresAck: a.requiresAck,
        targets: a.targets.map((t) => ({ targetType: t.targetType, targetId: t.targetId ?? undefined })),
      },
      actor,
    );
    // the pictures come along too, so a repeat notice needs no re-upload: the
    // bytes are COPIED (new stored name) and the two notices never share a file
    const files = await this.prisma.attachment.findMany({ where: { announcementId: id } });
    let copied = 0;
    for (const f of files) {
      const src = path.join(this.uploadRoot, f.storedName);
      if (!fs.existsSync(src)) continue;
      const storedName = `${randomUUID()}${path.extname(f.storedName)}`;
      fs.copyFileSync(src, path.join(this.uploadRoot, storedName));
      await this.prisma.attachment.create({
        data: {
          announcementId: copy.id,
          filename: f.filename,
          storedName,
          mimeType: f.mimeType,
          size: f.size,
          uploadedById: actor.userId,
        },
      });
      copied += 1;
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_DUPLICATED', module: 'ANNOUNCEMENT', recordId: copy.id,
      newValue: { from: a.code, code: copy.code, audience: a.targets.length, files: copied },
    });
    return copy;
  }

  async remove(id: string, actor: Actor) {
    const a = await this.prisma.announcement.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Announcement not found');
    // DRAFT/SCHEDULED can be deleted; published history must be kept (Plan §18)
    if (a.status === 'PUBLISHED' || a.status === 'EXPIRED') {
      throw new ConflictException('Published announcements stay in history — set an end date to expire it instead');
    }
    // delete attachment files (DB rows cascade) before dropping the announcement
    const files = await this.prisma.attachment.findMany({ where: { announcementId: id }, select: { storedName: true } });
    await this.prisma.announcement.delete({ where: { id } });
    for (const f of files) {
      const p = path.join(this.uploadRoot, f.storedName);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_DELETED', module: 'ANNOUNCEMENT', recordId: id,
      oldValue: { code: a.code, title: a.title }, severity: 'WARNING',
    });
    return { success: true };
  }

  /**
   * Unpublish — pull a live announcement back to DRAFT.
   * The audience keeps its read/ack history for the records; the announcement
   * simply stops being visible (listMine only shows PUBLISHED) and can be
   * edited or re-published afterwards.
   */
  async unpublish(id: string, actor: Actor) {
    const a = await this.prisma.announcement.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Announcement not found');
    if (a.status !== 'PUBLISHED') throw new ConflictException('Only published announcements can be unpublished');
    // The ANN number stays: it was claimed at the first publish and must
    // never be reused or dropped, so a re-publish keeps the same code.
    const updated = await this.prisma.announcement.update({ where: { id }, data: { status: 'DRAFT' } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_UNPUBLISHED', module: 'ANNOUNCEMENT', recordId: id,
      oldValue: { code: a.code, status: 'PUBLISHED' },
      newValue: { code: a.code, status: 'DRAFT' },
    });
    return updated;
  }

  /** Toggle the pin — pinned announcements float to the top of every list. */
  async togglePin(id: string, actor: Actor) {
    const a = await this.prisma.announcement.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Announcement not found');
    const pinnedAt = a.pinnedAt ? null : new Date();
    const updated = await this.prisma.announcement.update({ where: { id }, data: { pinnedAt } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: pinnedAt ? 'ANNOUNCEMENT_PINNED' : 'ANNOUNCEMENT_UNPINNED', module: 'ANNOUNCEMENT', recordId: id,
      newValue: { code: a.code, pinned: !!pinnedAt },
    });
    return updated;
  }

  async publish(id: string, actor: Actor) {
    const a = await this.prisma.announcement.findUnique({ where: { id }, include: { targets: true } });
    if (!a) throw new NotFoundException('Announcement not found');
    if (a.status === 'PUBLISHED') throw new ConflictException('Already published');
    if (a.status === 'EXPIRED') throw new ConflictException('Expired announcements cannot be republished');

    const now = new Date();
    // Atomic claim (Step 2): number + status flip in ONE updateMany guarded
    // by the status we just read. Two admins clicking Publish at once — or a
    // click racing the scheduler — can only win once; the loser gets count 0
    // and is refused instead of double-sending the notice. The code is
    // claimed BEFORE delivery, so the Telegram card and the audit log below
    // always carry it.
    const claimed = await this.prisma.announcement.updateMany({
      where: { id, status: { in: ['DRAFT', 'SCHEDULED'] } },
      data: {
        code: a.code ?? (await this.numbering.next('ANN')),
        status: 'PUBLISHED',
        publishAt: a.publishAt && a.publishAt <= now ? a.publishAt : now,
      },
    });
    if (claimed.count !== 1) {
      throw new ConflictException('This announcement was already published by someone else');
    }
    const updated = await this.prisma.announcement.findUnique({ where: { id } });
    if (!updated) throw new NotFoundException('Announcement not found');

    await this.deliverPublished(updated, { userId: actor.userId, username: actor.username, via: 'publish' });
    return updated;
  }

  /**
   * Deliver a published announcement to its audience — in-app notification,
   * Telegram mirror, photo album and the announcement card (with the ✓
   * Acknowledge button on requiresAck notices — Normal opted in, or
   * IMPORTANT/URGENT/EMERGENCY).
   *
   * Shared by the manual Publish action and the scheduled lifecycle cron: a
   * scheduled notice must reach people exactly like a hand-published one. The
   * cron used to flip the status with a bulk updateMany and notify nobody, so a
   * scheduled URGENT announcement arrived in silence with no acknowledge
   * button (plan §1 G1 / P0.5 F1).
   */
  private async deliverPublished(
    a: { id: string; code: string | null; title: string; content: string; priority: string; requiresAck: boolean },
    actor: { userId?: string; username?: string; via: 'publish' | 'schedule' },
  ) {
    const userIds = [...new Set(await this.audienceIds(a.id))];
    const notifBody = htmlToText(a.content).slice(0, 300) || a.title;
    const annTpl = await resolveDriverTemplates(this.notifications);
    await this.notifications.notifyMany(userIds, {
      type: 'ANNOUNCEMENT',
      title:  fillTemplate(annTpl.announcementNotifyTitle, { p1: a.priority === 'NORMAL' ? annTpl.announcementDefaultLabel : a.priority, p2: a.title }) ,
      // Telegram/notification channels take plain text — strip the rich-text markup
      body: notifBody,
      link: '/announcements',
      // F9: the announcement card below *is* the Telegram message. The mirror
      // used to send a second, plainer message to the same chat for every
      // publish, so each subscriber got two notifications for one notice.
      skipTelegram: true,
    });
    // photos + card (Acknowledge button on requiresAck notices) ride along for anyone bound to the bot
    await this.sendPhotosToAudience(a.id, userIds, {
      id: a.id, code: a.code, title: a.title, priority: a.priority, requiresAck: a.requiresAck,
    }, notifBody);
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_PUBLISHED', module: 'ANNOUNCEMENT', recordId: a.id,
      newValue: { code: a.code, audience: userIds.length, via: actor.via },
    });
  }

  /**
   * After publish, push the announcement to every audience member's Telegram
   * chat — photos as a real album, then a text card; requiresAck notices carry
   * a ✓ Acknowledge button (callback anack:<id>) that records the ack without
   * opening AMS. Best-effort, never blocks the publish.
   */
  private async sendPhotosToAudience(announcementId: string, userIds: string[], a: { id: string; code: string | null; title: string; priority: string; requiresAck: boolean }, body: string, opts: { album?: boolean } = {}) {
    const ntpl = await resolveDriverTemplates(this.telegram);
    try {
      // a re-notify sends only the card — the photos were already seen (F5)
      const photos = opts.album === false ? [] : await this.prisma.attachment.findMany({
        where: { announcementId, mimeType: { startsWith: 'image/' } },
        orderBy: { createdAt: 'asc' },
        take: 10,
      });
      const files = photos.map((p) => path.join(this.uploadRoot, p.storedName));
      // code is claimed before delivery, so it is set here; the null guard
      // only keeps a future caller from printing "(null)" on the card.
      const tpl = ntpl;
      const caption = fillTemplate(tpl.announcementAlbumCaption, {
        label: escapeTgHtml(a.priority === 'NORMAL' ? tpl.announcementDefaultLabel : a.priority),
        title: escapeTgHtml(a.title),
        codePart: a.code ? fillTemplate(tpl.announcementCodePart, { code: escapeTgHtml(a.code) }) : '',
        body: escapeTgHtml(body.slice(0, 300)),
      });
      // EVERY bound recipient gets the card. The old `slice(0, 100)` silently
      // dropped the card — and with it the ✓ Acknowledge button — for anyone
      // past the 100th audience member, so acknowledgement stats were wrong on
      // large audiences (plan §13.1 D3 / P0.5 F10). Batched to stay inside
      // Telegram's ~30 messages/second global limit.
      const BATCH = 25;
      let sent = 0;
      let failed = 0;
      for (let i = 0; i < userIds.length; i += BATCH) {
        const chunk = userIds.slice(i, i + BATCH);
        const bound = await this.prisma.user.findMany({
          where: { id: { in: chunk }, telegramChatId: { not: null } },
          select: { id: true, telegramChatId: true },
        });
        for (const u of bound) {
          if (!u.telegramChatId) continue;
          try {
            const album = files.length > 0 ? await this.telegram.sendPhotoAlbum(u.telegramChatId, files, caption) : null;
            const card = await this.telegram.sendAnnouncementCard(u.telegramChatId, a, body);
            await this.recordChatSend(announcementId, u.telegramChatId, [
              ...(card ? [card.message_id] : []),
              ...(album ?? []).map((m) => m.message_id),
            ]);
            sent += 1;
          } catch {
            failed += 1;
            // F9 dropped the text mirror, so the card is the only Telegram copy
            // of this notice: if it fails, fall back to plain text rather than
            // leaving that chat with nothing at all.
            await this.telegram.mirrorToUser(u.id, fillTemplate(ntpl.announcementFallbackTitle, { title: a.title }), body.slice(0, 300), '/announcements', 'ANNOUNCEMENT')
              .catch(() => undefined);
          }
        }
        if (i + BATCH < userIds.length) await new Promise((r) => setTimeout(r, 200));
      }
      await this.audit.log({
        action: 'ANNOUNCEMENT_PHOTOS_TELEGRAM', module: 'ANNOUNCEMENT', recordId: announcementId,
        newValue: { code: a.code, photos: files.length, audience: userIds.length, recipients: sent, failed, ackButton: a.requiresAck },
      });
    } catch {
      /* photos-in-Telegram is a bonus — never fail the publish */
    }
  }

  /**
   * Remember the Telegram message ids we sent for this announcement in each chat
   * (the card and every album photo), so a subscriber's Reply — which carries
   * reply_to_message.message_id — can be matched to the exact announcement it
   * answers instead of guessing from the newest card in the chat (plan §5 / P3).
   * Bookkeeping only: a failure is logged and never breaks delivery.
   */
  private async recordChatSend(announcementId: string, chatId: string, messageIds: number[]) {
    const ids = [...new Set(messageIds.filter((id) => Number.isFinite(id)))];
    if (ids.length === 0) return;
    try {
      await this.prisma.announcementChatSend.createMany({
        data: ids.map((messageId) => ({ announcementId, chatId, messageId: BigInt(messageId) })),
        skipDuplicates: true,
      });
    } catch (e) {
      console.warn(`[announcements] could not record telegram message ids for chat ${chatId}: ${(e as Error).message}`);
    }
  }

  // ---------- inbound subscriber messages (plan §6 / P4) ----------

  /**
   * Store one message a subscriber sent the bot — text, photo or document — and
   * work out who sent it and which announcement (if any) it answers.
   *
   * Nothing here may throw into the Telegram poll loop, and nothing here may
   * consume the update: the caller routes it afterwards exactly as before and
   * labels the row with `markHandled()`. Set `TELEGRAM_INBOUND=0` to switch the
   * whole capture path off (the old behaviour, minus a restart only).
   */
  async captureInbound(
    input: InboundCaptureInput,
  ): Promise<{ id: string; announcementId: string | null } | null> {
    if (process.env.TELEGRAM_INBOUND === '0') return null;
    try {
      const kind = input.photo ? 'PHOTO' : input.documentName ? 'DOCUMENT' : 'TEXT';
      // sender: a bound AMS user first, then a bound driver (driver-only chat)
      const user = await this.prisma.user.findFirst({
        where: { telegramChatId: input.chatId },
        select: { id: true, fullName: true },
      });
      const driver = user
        ? null
        : await this.prisma.driver.findFirst({
            where: { telegramChatId: input.chatId },
            select: { id: true, name: true },
          });
      // R5: only an AMS user's chat can belong to an announcement thread — a
      // driver-only chat has no announcements audience, so it stays General.
      let announcementId: string | null = null;
      if (user && input.replyToMessageId != null) {
        const sent = await this.prisma.announcementChatSend.findFirst({
          where: { chatId: input.chatId, messageId: BigInt(input.replyToMessageId) },
          select: { announcementId: true },
        });
        announcementId = sent?.announcementId ?? null;
      }
      const row = await this.prisma.telegramInboundMessage.create({
        data: {
          chatId: input.chatId,
          telegramMessageId: input.messageId != null ? BigInt(input.messageId) : null,
          replyToMessageId: input.replyToMessageId != null ? BigInt(input.replyToMessageId) : null,
          mediaGroupId: input.mediaGroupId ?? null,
          userId: user?.id ?? null,
          driverId: driver?.id ?? null,
          // unbound chats keep whatever Telegram gave us, so the tab can at least
          // show who wrote ("Not linked") instead of an empty bubble
          senderName: user?.fullName ?? driver?.name ?? input.senderName ?? null,
          kind,
          text: input.text ? maskInboundText(input.text) : null,
          photoFileId: input.photo?.fileId ?? null,
          photoWidth: input.photo?.width ?? null,
          photoHeight: input.photo?.height ?? null,
          documentName: input.documentName ?? null,
          announcementId,
          handledBy: announcementId ? 'ANNOUNCEMENT_REPLY' : 'GENERAL',
          state: 'NEW',
        },
        select: { id: true, announcementId: true },
      });
      // a signal only — the tab refetches through the normal API
      this.events?.publish('message.new');
      return row;
    } catch (e) {
      // (chatId, telegramMessageId) is unique: Telegram re-delivering an update
      // after a crash must not duplicate the bubble. Answer with the row we
      // already have, so a re-delivered card reply still counts as one (R1).
      if ((e as { code?: string }).code === 'P2002' && input.messageId != null) {
        const existing = await this.prisma.telegramInboundMessage
          .findFirst({
            where: { chatId: input.chatId, telegramMessageId: BigInt(input.messageId) },
            select: { id: true, announcementId: true },
          })
          .catch(() => null);
        return existing ?? null;
      }
      console.warn(`[announcements] inbound capture failed for chat ${input.chatId}: ${(e as Error).message}`);
      return null;
    }
  }

  /** Label the flow that consumed a captured message (plan §6 / R3). */
  async markHandled(id: string | null | undefined, handledBy: InboundHandledBy) {
    if (!id) return;
    try {
      await this.prisma.telegramInboundMessage.updateMany({
        // never rewrite an explicit announcement reply — R1 decides that once
        where: { id, handledBy: { not: 'ANNOUNCEMENT_REPLY' } },
        data: { handledBy },
      });
    } catch (e) {
      console.warn(`[announcements] could not label inbound message ${id}: ${(e as Error).message}`);
    }
  }

  // ---------- admin views ----------

  /** Admin list — pinned first, then newest; each row carries audience-size + department member counts.
   *  Also flags the caller's own read/ack so the admin view can mark-read on open (like /mine). */
  async listAll(
    page = 1,
    pageSize = 20,
    opts: { status?: string; priority?: string; q?: string } = {},
    actor: Actor,
  ) {
    // Bounded page (default 20, max 100) so a long history cannot slow the
    // admin list. `total` counts every row matching the filters so the UI can
    // page without loading all. Filters run HERE, on the whole table — never
    // only on the loaded page (that hid every notice outside the page).
    const take = Math.min(100, Math.max(1, Math.floor(pageSize) || 20));
    const pageNo = Math.max(1, Math.floor(page) || 1);
    const skip = (pageNo - 1) * take;
    const STATUSES = ['PUBLISHED', 'DRAFT', 'SCHEDULED', 'EXPIRED'];
    const PRIORITIES = ['NORMAL', 'IMPORTANT', 'URGENT', 'EMERGENCY'];
    // LIVE is a view, not a stored status: published and not past its end date.
    const liveWhere = {
      status: 'PUBLISHED' as const,
      OR: [{ endAt: null }, { endAt: { gt: new Date() } }],
    };
    const requested = opts.status;
    const status = requested === 'LIVE' || (requested && STATUSES.includes(requested)) ? requested : undefined;
    const priority = opts.priority && PRIORITIES.includes(opts.priority) ? opts.priority : undefined;
    const q = (opts.q ?? '').trim().slice(0, 200);
    // Priority + search shape the base set; the status chip then narrows it.
    // Status counts come from the base set (before the status narrowing) so
    // each chip shows how many notices that status holds for this search.
    const baseWhere: Record<string, unknown> = {
      ...(priority ? { priority } : {}),
      ...(q
        ? {
            OR: [
              { title: { contains: q, mode: 'insensitive' } },
              // code is null on drafts/scheduled — contains on a null column
              // simply does not match, which is exactly right
              { code: { contains: q, mode: 'insensitive' } },
              // Step G: match the plain-text mirror, not the HTML markup
              // (searching content matched tag names and entities, not words)
              { searchText: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const where: Record<string, unknown> =
      status === 'LIVE' ? { AND: [baseWhere, liveWhere] } : { ...baseWhere, ...(status ? { status } : {}) };
    const [total, rows, statusGroups, liveCount] = await Promise.all([
      this.prisma.announcement.count({ where }),
      this.prisma.announcement.findMany({
        where,
        skip,
        take,
        orderBy: [{ pinnedAt: 'desc' }, { createdAt: 'desc' }],
        include: { targets: true, createdBy: { select: { fullName: true } }, _count: { select: { reads: true } } },
      }),
      this.prisma.announcement.groupBy({ by: ['status'], where: baseWhere, _count: { _all: true } }),
      this.prisma.announcement.count({ where: { AND: [baseWhere, liveWhere] } }),
    ]);
    const statusCounts: Record<string, number> = { ALL: 0, LIVE: liveCount, PUBLISHED: 0, DRAFT: 0, SCHEDULED: 0, EXPIRED: 0 };
    for (const g of statusGroups ?? []) {
      const n = (g as any)?._count?._all ?? 0;
      if (STATUSES.includes((g as any).status)) statusCounts[(g as any).status] = n;
      statusCounts.ALL += n;
    }
    // acked count per row in ONE query — the admin list shows "Acked 31/128" (F2)
    const ids = rows.map((r) => r.id);
    const ackGroups = ids.length
      ? await this.prisma.announcementRead.groupBy({
          by: ['announcementId'],
          where: { announcementId: { in: ids }, ackAt: { not: null } },
          _count: { _all: true },
        })
      : [];
    const ackMap = new Map(ackGroups.map((g) => [g.announcementId, g._count._all]));
    // the caller's own reads, same one-query shape — the admin detail view
    // marks read on open, so it needs to know whether it already has.
    const myReads = ids.length
      ? await this.prisma.announcementRead.findMany({
          where: { announcementId: { in: ids }, userId: actor.userId },
          select: { announcementId: true, ackAt: true },
        })
      : [];
    const myReadMap = new Map(myReads.map((r) => [r.announcementId, r.ackAt]));
    const deptCounts = await this.prisma.$queryRaw<{ departmentId: string; memberCount: number }[]>`
      SELECT "departmentId", "memberCount" FROM "department_member_counts"`;
    const countMap = new Map(deptCounts.map((d) => [d.departmentId, d.memberCount]));
    const enriched = await Promise.all(rows.map(async (a) => {
      const audience = await this.audienceIds(a.id);
      return {
        ...a,
        audienceCount: audience.length,
        ackCount: ackMap.get(a.id) ?? 0,
        read: myReadMap.has(a.id),
        acked: myReadMap.get(a.id) ?? null,
        targetsWithCounts: a.targets.map((t) => ({
          ...t,
          memberCount: t.targetType === 'DEPARTMENT' && t.targetId ? (countMap.get(t.targetId) ?? null) : null,
        })),
      };
    }));
    return { items: enriched, total, page: pageNo, pageSize: take, statusCounts };
  }

  /** Target/read/unread/acked for the tracking view (all notices; ack counts matter when requiresAck, Plan §18). */
  async readStats(id: string) {
    const a = await this.prisma.announcement.findUnique({ where: { id } });
    if (!a) throw new NotFoundException('Announcement not found');
    const audience = await this.audienceIds(id);
    const reads = await this.prisma.announcementRead.findMany({ where: { announcementId: id } });
    const ackedSet = new Set(reads.filter((r) => r.ackAt).map((r) => r.userId));
    const readSet = new Set(reads.map((r) => r.userId));

    // per-department breakdown (users without a department ride under "—")
    const members = await this.prisma.user.findMany({
      where: { id: { in: audience }, status: 'ACTIVE' },
      select: {
        id: true,
        fullName: true,
        username: true,
        employee: { select: { department: { select: { id: true, name: true } } } },
      },
    });
    const byDept = new Map<string, { departmentId: string | null; name: string; target: number; read: number; acked: number }>();
    for (const m of members) {
      const key = m.employee?.department?.id ?? 'none';
      if (!byDept.has(key)) {
        byDept.set(key, {
          departmentId: m.employee?.department?.id ?? null,
          name: m.employee?.department?.name ?? 'No department',
          target: 0, read: 0, acked: 0,
        });
      }
      const row = byDept.get(key)!;
      row.target += 1;
      if (readSet.has(m.id)) row.read += 1;
      if (ackedSet.has(m.id)) row.acked += 1;
    }

    return {
      target: audience.length,
      read: audience.filter((u) => readSet.has(u)).length,
      unread: audience.filter((u) => !readSet.has(u)).length,
      acked: audience.filter((u) => ackedSet.has(u)).length,
      requiresAck: a.requiresAck,
      departments: [...byDept.values()].sort((x, y) => y.target - x.target),
      readRows: reads.map((r) => ({ userId: r.userId, readAt: r.readAt, ackAt: r.ackAt })),
      // the chase list (F3): every target with their own read/ack timestamps,
      // including the ones who never opened it — those are the ones to chase
      people: members
        .map((m) => {
          const r = reads.find((x) => x.userId === m.id);
          return {
            userId: m.id,
            name: m.fullName,
            username: m.username,
            department: m.employee?.department?.name ?? null,
            readAt: r?.readAt ?? null,
            ackAt: r?.ackAt ?? null,
          };
        })
        .sort(
          (x, y) =>
            // unacked first (the chase list), then department (no department last),
            // then name — so "who still owes me" is always at the top
            Number(!!x.ackAt) - Number(!!y.ackAt) ||
            (x.department ?? '\uffff').localeCompare(y.department ?? '\uffff') ||
            x.name.localeCompare(y.name),
        ),
    };
  }

  // ---------- employee views ----------

  /** Announcements visible to the current user (published, in window, targeted).
   *  Paginated like listAll ({ items, total, page, pageSize }, default 50, max 100).
   *  The page is cut in the DATABASE, thin ids first, not in memory: the id
   *  query applies the F8 order in SQL (pinned first, then needs-ack / unread /
   *  read rank which lives on announcement_reads, then newest) with
   *  LIMIT/OFFSET + COUNT(*), and only that page's rows are loaded for the card
   *  shape. So a page request costs one bounded scan, and the order holds
   *  across pages because the database sorts before it slices. The audience
   *  rule comes from the same helpers visibleToMeWhere() resolves (roles,
   *  department, branch), so list and detail still cannot drift. */
  async listMine(actor: Actor, page = 1, pageSize = 50) {
    const take = Math.min(100, Math.max(1, Math.floor(pageSize) || 50));
    const pageNo = Math.max(1, Math.floor(page) || 1);
    const skip = (pageNo - 1) * take;

    const roles = await this.prisma.userRole.findMany({ where: { userId: actor.userId }, include: { role: true } });
    const roleNames = roles.map((r) => r.role.name as string);
    const mine = await this.prisma.employee.findFirst({ where: { userId: actor.userId }, select: { departmentId: true, branchId: true } });
    const now = new Date();
    // Ids (never null in the DB) keep the Prisma.sql fragments below total.
    const deptId = mine?.departmentId ?? '';
    const branchId = mine?.branchId ?? '';

    // F8 rank needs this reader's announcement_reads row: 0 needs ack (still
    // unread and requiresAck), 1 unread, 2 read. Pinned notices come first as
    // a group (newest pin first), then rank, then newest publishAt. COALESCE
    // order keys put the NULL publishAt a visible row cannot have last-safe.
    // One WHERE fragment feeds both queries below, so the count and the page
    // can never disagree on who may see what. The count runs on its own
    // because COUNT(*) OVER () on an empty page (past the end) yields no row
    // at all, and a past-end page must still report the whole total.
    const audienceWhere = Prisma.sql`
      WHERE a.status = 'PUBLISHED'
        AND a."publishAt" <= ${now}
        AND (a."endAt" IS NULL OR a."endAt" > ${now})
        AND EXISTS (
          SELECT 1 FROM announcement_targets t
          WHERE t."announcementId" = a.id
            AND (
              t."targetType" = 'ALL'
              OR (t."targetType" = 'EMPLOYEE' AND t."targetId" = ${actor.userId}::text)
              OR (t."targetType" = 'ROLE' AND t."targetId" = ANY (${roleNames}))
              ${deptId ? Prisma.sql`OR (t."targetType" = 'DEPARTMENT' AND t."targetId" = ${deptId}::text)` : Prisma.empty}
              ${branchId ? Prisma.sql`OR (t."targetType" = 'BRANCH' AND t."targetId" = ${branchId}::text)` : Prisma.empty}
            )
        )`;
    const [countRows, pageIds] = await Promise.all([
      this.prisma.$queryRaw<Array<{ total: number }>>`
        SELECT COUNT(*)::int AS total FROM announcements a ${audienceWhere}`,
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT a.id
        FROM announcements a
        LEFT JOIN announcement_reads r
          ON r."announcementId" = a.id AND r."userId" = ${actor.userId}::uuid
        ${audienceWhere}
        ORDER BY
          CASE WHEN a."pinnedAt" IS NULL THEN 1 ELSE 0 END,
          a."pinnedAt" DESC NULLS LAST,
          CASE
            WHEN a."requiresAck" AND r.id IS NULL THEN 0
            WHEN r.id IS NULL THEN 1
            ELSE 2
          END,
          COALESCE(a."publishAt", a."createdAt") DESC,
          a.id DESC
        LIMIT ${take} OFFSET ${skip}`,
    ]);
    const total = countRows.length ? Number(countRows[0].total) : 0;
    const ids = pageIds.map((r) => r.id);
    if (!ids.length) return { items: [], total, page: pageNo, pageSize: take };

    // Load just this page for the card shape, then put the rows back in the
    // database order (Prisma IN has no order). Same include as before.
    const rows = await this.prisma.announcement.findMany({
      where: { id: { in: ids } },
      include: {
        targets: true,
        reads: { where: { userId: actor.userId }, select: { readAt: true, ackAt: true } },
        createdBy: { select: { fullName: true } },
        // first photos so list cards can show thumbnails without a second round-trip
        attachments: { orderBy: { createdAt: 'asc' }, take: 4, select: { id: true, filename: true, mimeType: true, size: true } },
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const items = ids.flatMap((id) => {
      const a = byId.get(id);
      if (!a) return [];
      return [{
        id: a.id, code: a.code, title: a.title, content: a.content, category: a.category,
        priority: a.priority, publishAt: a.publishAt, startAt: a.startAt, endAt: a.endAt,
        requiresAck: a.requiresAck, createdBy: a.createdBy.fullName,
        // pinnedAt travels with the row so the UI can keep the pin groups it renders
        pinnedAt: a.pinnedAt,
        read: a.reads.length > 0, acked: a.reads[0]?.ackAt ?? null,
        photos: a.attachments.filter((f) => f.mimeType.startsWith('image/')),
      }];
    });
    return { items, total, page: pageNo, pageSize: take };
  }

  /** How many notices visible to this user are still unread — the sidebar badge.
   *  Same visibility as listMine (visibleToMeWhere), so the badge can never
   *  count a notice the employee cannot open. Two COUNTs, no rows loaded. */
  async unreadCount(actor: Actor) {
    const where = await this.visibleToMeWhere(actor);
    const [visible, read] = await Promise.all([
      this.prisma.announcement.count({ where }),
      this.prisma.announcementRead.count({
        where: { userId: actor.userId, announcement: where },
      }),
    ]);
    return { unread: Math.max(0, visible - read) };
  }

  /** Mark read on open; returns the announcement if visible to the user.
   *  Checks the one notice via findOneForMe, not listMine: listMine is capped
   *  (take 50), so a visible notice past the cap must still pass here. */
  async markRead(id: string, actor: Actor) {
    await this.findOneForMe(id, actor);
    await this.prisma.announcementRead.upsert({
      where: { announcementId_userId: { announcementId: id, userId: actor.userId } },
      update: {},
      create: { announcementId: id, userId: actor.userId },
    });
    return { success: true };
  }

  async ack(id: string, actor: Actor) {
    // Same rule as markRead: one notice via findOneForMe, so the take-50
    // cap on listMine cannot block a visible ack.
    const a = await this.findOneForMe(id, actor);
    if (!a.requiresAck) throw new BadRequestException('This announcement does not require acknowledgement');
    await this.prisma.announcementRead.upsert({
      where: { announcementId_userId: { announcementId: id, userId: actor.userId } },
      update: { ackAt: new Date() },
      create: { announcementId: id, userId: actor.userId, ackAt: new Date() },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_ACKED', module: 'ANNOUNCEMENT', recordId: id,
    });
    return { success: true };
  }

  // ---------- crons ----------

  /**
   * The priority of a published notice went up (F5). Send the acknowledgement prompt once
   * more — only to the people who still owe an acknowledgement, and without the
   * photo album they have already seen.
   */
  private async reNotifyPriorityRaise(
    a: { id: string; code: string | null; title: string; content: string; priority: string; requiresAck: boolean },
    oldPriority: string,
    actor: Actor,
  ) {
    const audience = [...new Set(await this.audienceIds(a.id))];
    const acked = new Set(
      (await this.prisma.announcementRead.findMany({
        where: { announcementId: a.id, ackAt: { not: null } },
        select: { userId: true },
      })).map((r) => r.userId),
    );
    const pending = audience.filter((id) => !acked.has(id));
    // everyone already acked — there is nobody left to chase
    if (pending.length === 0) return;
    const body = htmlToText(a.content).slice(0, 300) || a.title;
    await this.notifications.notifyMany(pending, {
      type: 'ANNOUNCEMENT',
      title:  fillTemplate((await resolveDriverTemplates(this.notifications)).announcementPriorityRaisedTitle, { p1: a.priority, p2: a.title }) ,
      body,
      link: '/announcements',
      // the card below is the Telegram message (F9)
      skipTelegram: true,
    });
    await this.sendPhotosToAudience(a.id, pending, a, body, { album: false });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_RENOTIFIED', module: 'ANNOUNCEMENT', recordId: a.id,
      oldValue: { priority: oldPriority },
      newValue: { priority: a.priority, renotified: pending.length, alreadyAcked: acked.size },
    });
  }

  /**
   * Acknowledgement was turned ON for an already-published notice. Send the
   * in-app notification and the ack-button card once to everyone who has not
   * acked yet (including people who have not opened it); people who already
   * acked are not disturbed. No photo album — they already got it at publish.
   */
  private async reNotifyAckRequired(
    a: { id: string; code: string | null; title: string; content: string; priority: string; requiresAck: boolean },
    actor: Actor,
  ) {
    const audience = [...new Set(await this.audienceIds(a.id))];
    const acked = new Set(
      (await this.prisma.announcementRead.findMany({
        where: { announcementId: a.id, ackAt: { not: null } },
        select: { userId: true },
      })).map((r) => r.userId),
    );
    const pending = audience.filter((id) => !acked.has(id));
    if (pending.length === 0) return;
    const body = htmlToText(a.content).slice(0, 300) || a.title;
    const annTpl = await resolveDriverTemplates(this.notifications);
    await this.notifications.notifyMany(pending, {
      type: 'ANNOUNCEMENT',
      title: fillTemplate(annTpl.announcementNotifyTitle, {
        p1: a.priority === 'NORMAL' ? annTpl.announcementDefaultLabel : a.priority,
        p2: a.title,
      }),
      body,
      link: '/announcements',
      // the card below is the Telegram message (F9)
      skipTelegram: true,
    });
    await this.sendPhotosToAudience(a.id, pending, a, body, { album: false });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'ANNOUNCEMENT_RENOTIFIED', module: 'ANNOUNCEMENT', recordId: a.id,
      oldValue: { requiresAck: false },
      newValue: { requiresAck: true, reason: 'ack-enabled', renotified: pending.length, alreadyAcked: acked.size },
    });
  }

  /**
   * Daily escalation digest (F7): an IMPORTANT/URGENT notice that nobody has
   * acknowledged 24 h after publishing is not "sent", it is stuck. Send the
   * creator and everyone holding `announcements.manage` one digest per notice
   * per day that names how many people still have not acked.
   *
   * Throttling rides on `Notification.dedupeKey` (unique), so a restart, a
   * second instance or an overlapping tick cannot send the same day twice.
   */
  @Cron('0 0 8 * * *')
  async unackedDigestCron() {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await this.prisma.announcement.findMany({
      where: {
        status: 'PUBLISHED',
        requiresAck: true,
        priority: { in: ['IMPORTANT', 'URGENT', 'EMERGENCY'] },
        publishAt: { lte: cutoff },
      },
      select: { id: true, code: true, title: true, priority: true, createdById: true },
    });
    if (rows.length === 0) return;

    // creator + every active holder of announcements.manage (plan §13.1 D10)
    const managers = await this.prisma.user
      .findMany({
        where: {
          status: 'ACTIVE',
          userRoles: {
            some: { role: { permissions: { some: { permission: { code: 'announcements.manage' } } } } },
          },
        },
        select: { id: true },
      })
      .catch(() => [] as { id: string }[]);
    const day = new Date().toISOString().slice(0, 10);
    let sent = 0;

    for (const a of rows) {
      const audience = [...new Set(await this.audienceIds(a.id))];
      if (audience.length === 0) continue;
      const acked = new Set(
        (await this.prisma.announcementRead.findMany({
          where: { announcementId: a.id, ackAt: { not: null } },
          select: { userId: true },
        })).map((r) => r.userId),
      );
      const pending = audience.filter((id) => !acked.has(id));
      if (pending.length === 0) continue;

      const names = await this.prisma.user.findMany({
        where: { id: { in: pending.slice(0, 5) } },
        select: { id: true, fullName: true },
      });
      const tpl = await resolveDriverTemplates(this.telegram);
      const who = names.map((n) => n.fullName).join(tpl.announcementUnackedSeparator);
      const title = fillTemplate(tpl.announcementUnackedTitle, { count: pending.length, title: a.title });
      const body = fillTemplate(tpl.announcementUnackedBody, {
        code: a.code ?? '',
        priority: a.priority,
        count: pending.length,
        total: audience.length,
        names: who ? `${who}${pending.length > names.length ? tpl.announcementUnackedMore : ''}` : '',
      }).trimEnd();
      const recipients = [...new Set([a.createdById, ...managers.map((m) => m.id)])];

      for (const userId of recipients) {
        try {
          await this.notifications.notify({
            userId,
            type: 'ANNOUNCEMENT',
            title,
            body,
            link: `/announcements?ann=${a.id}`,
            // one digest per notice per person per day
            dedupeKey: `ann:${a.id}:digest:${day}:${userId}`,
          });
          sent += 1;
        } catch (e) {
          // P2002 = this person already got today's digest
          if ((e as { code?: string }).code !== 'P2002') {
            console.warn(`[announcements] digest failed for ${a.id} → ${userId}: ${(e as Error).message}`);
          }
        }
      }
    }
    if (sent > 0) console.log(`[announcements] unacked digest sent to ${sent} recipient(s)`);
    return sent;
  }

  /** Every minute: SCHEDULED → PUBLISHED when publishAt arrives; PUBLISHED → EXPIRED after endAt. */
  // Every minute, on the minute. This used to be '0 5 * * * *', which is not
  // "every minute" but "once an hour at :05" — so a notice scheduled for 08:01
  // went out at 09:05, and the publish time shown to the admin was a lie.
  @Cron('0 * * * * *')
  async lifecycleCron() {
    const now = new Date();
    // Scheduled → published, one row at a time, through the same delivery path
    // as the Publish button. The bulk updateMany notified nobody, so a
    // scheduled URGENT notice landed with no Telegram card and no acknowledge
    // button (plan §1 G1 / P0.5 F1).
    const due = await this.prisma.announcement.findMany({
      where: { status: 'SCHEDULED', publishAt: { lte: now } },
      select: { id: true },
    });
    let published = 0;
    for (const { id } of due) {
      try {
        // Claim the row first: a slow tick, an overlapping tick or a second
        // instance must not deliver the same announcement twice. The ANN
        // number rides along in the same claim (Step 2), so the delivered
        // card carries a code just like a hand publish.
        const row = await this.prisma.announcement.findUnique({ where: { id }, select: { code: true } });
        const claimed = await this.prisma.announcement.updateMany({
          where: { id, status: 'SCHEDULED' },
          data: { status: 'PUBLISHED', code: row?.code ?? (await this.numbering.next('ANN')) },
        });
        if (claimed.count !== 1) continue;
        const a = await this.prisma.announcement.findUnique({ where: { id } });
        if (!a) continue;
        await this.deliverPublished(a, { username: 'scheduler', via: 'schedule' });
        published += 1;
      } catch (e) {
        // Nothing reached anyone: put it back so the next tick retries instead
        // of leaving an undelivered notice marked published.
        console.error(`[announcements] scheduled publish failed for ${id}: ${(e as Error).message}`);
        // Nothing reached anyone, so the number claimed above was never
        // shown anywhere — clear it again so the retry claims a fresh one
        // instead of two notices ever sharing (or skipping visibly) a code.
        await this.prisma.announcement
          .updateMany({ where: { id, status: 'PUBLISHED' }, data: { status: 'SCHEDULED', code: null } })
          .catch(() => undefined);
      }
    }
    const toExpire = await this.prisma.announcement.updateMany({
      where: { status: 'PUBLISHED', endAt: { lte: now } },
      data: { status: 'EXPIRED' },
    });
    if (published > 0) console.log(`[announcements] published ${published} scheduled announcement(s)`);
    if (toExpire.count > 0) console.log(`[announcements] expired ${toExpire.count} announcement(s)`);
  }

  /**
   * Empty-draft cleanup (Step C, ANNOUNCEMENTS_RICH_TEXT_PLAN). Opening the
   * editor to type a notice creates a DRAFT row first (so pictures can be
   * uploaded against it); if the author walks away, the empty row — and any
   * first files they uploaded before leaving — would sit forever. Delete
   * DRAFTS older than 24 hours that have no title and no body text,
   * together with their files (the attachment rows cascade).
   *
   * 'Empty' is judged on the stored text, not the raw HTML: a row the
   * editor touched can hold `<p></p>` and still be empty, while a row whose
   * body is only a picture is NOT empty — the picture is the content. A
   * draft the author named is never deleted, however old it is.
   *
   * The delete itself is the claim (status must still be DRAFT), so a tick
   * racing an author's save cannot take a live draft. File names are
   * read before the claim and unlinked only after the row is gone — the
   * same order remove() uses.
   */
  @Cron('0 15 * * * *') // hourly, at :15 — off the minute with lifecycleCron
  async emptyDraftCleanupCron() {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const stale = await this.prisma.announcement.findMany({
      where: { status: 'DRAFT', createdAt: { lt: cutoff } },
      select: { id: true, code: true, title: true, content: true, createdAt: true },
    });
    let deleted = 0;
    for (const a of stale) {
      if (a.title?.trim()) continue;
      const hasPicture = /<img\b/i.test(a.content);
      if (hasPicture || htmlToText(a.content).trim()) continue;
      try {
        // Read the file names BEFORE the row goes: the attachment rows
        // cascade with the announcement, so asking afterwards finds none.
        // If the claim below loses, nothing is unlinked.
        const files = await this.prisma.attachment.findMany({
          where: { announcementId: a.id }, select: { storedName: true },
        });
        const claimed = await this.prisma.announcement.deleteMany({
          where: { id: a.id, status: 'DRAFT' },
        });
        if (claimed.count !== 1) continue;
        for (const f of files) {
          const p = path.join(this.uploadRoot, f.storedName);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
        await this.audit.log({
          username: 'scheduler',
          action: 'ANNOUNCEMENT_DRAFT_EXPIRED', module: 'ANNOUNCEMENT', recordId: a.id,
          oldValue: { code: a.code, title: a.title, createdAt: a.createdAt, files: files.length },
          severity: 'WARNING',
        });
        deleted += 1;
      } catch (e) {
        console.error(`[announcements] empty draft cleanup failed for ${a.id}: ${(e as Error).message}`);
      }
    }
    if (deleted > 0) console.log(`[announcements] deleted ${deleted} empty draft announcement(s) older than 24h`);
  }
}
