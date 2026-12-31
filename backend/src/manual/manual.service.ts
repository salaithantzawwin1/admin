import { BadRequestException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { AttachmentsService } from '../attachments/attachments.service';
import { sanitizeHtml } from '../announcements/sanitize-html';
import { generateHTML } from '@tiptap/html/server';
import { createExtensions } from './tiptap-extensions';
import { validateBodyJson } from './tiptap-validation';

/**
 * User Manual.
 *
 * Reads: a nested tree (chapter → page → sub-page → …) of PUBLISHED rows,
 * open to every signed-in user. Writes: `manual.manage` only, gated in the controller.
 * Bodies are sanitized with the announcements allow-list (plus images, which
 * only the manual needs).
 */

export interface ManualTocItem {
  id: string;
  slug: string;
  parentId: string | null;
  titleEn: string;
  titleMm: string | null;
  order: number;
  children: ManualTocItem[];
}

export interface ManualSearchHit {
  slug: string;
  titleEn: string;
  titleMm: string | null;
  chapter: string | null;
  snippet: string;
  lastCheckedAt?: Date | null;
}

export interface ManualPage {
  id: string;
  slug: string;
  parentId: string | null;
  titleEn: string;
  titleMm: string | null;
  bodyHtml: string;
  order: number;
  status: string;
  updatedAt: Date;
  updatedByName: string | null;
  lastCheckedAt?: Date | null;
  feedbackHelpful?: number;
  feedbackNotHelpful?: number;
}

/** Version history retention cap (#5): keep at most this many snapshots per page. */
export const MANUAL_VERSION_CAP = 50;

/** Feedback inbox page size (commented votes per request, newest first). */
export const MANUAL_FEEDBACK_PAGE = 200;

/** Per-page feedback page size (one manual page's problem reports). */
export const MANUAL_PAGE_FEEDBACK_PAGE = 100;

export interface ManualFeedbackRow {
  id: string;
  helpful: boolean;
  comment: string | null;
  username: string | null;
  /** Reporter's display name (User.fullName), when the account still exists. */
  fullName: string | null;
  createdAt: Date;
  /** Owning page (only on the all-pages list). */
  slug?: string;
  titleEn?: string;
  titleMm?: string | null;
}

export interface ManualVersionRow {
  id: string;
  titleEn: string;
  titleMm: string | null;
  status: string;
  savedByName: string | null;
  createdAt: Date;
  hasPhotos: boolean;
}

type Actor = { userId: string; username: string };
const MAX_SNIPPET = 160;

@Injectable()
export class ManualService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private attachments: AttachmentsService,
  ) {}

  // ============================================================ read

  /** Chapters with their pages nested, published only. */
  async tableOfContents(): Promise<ManualTocItem[]> {
    const rows = await this.prisma.manualSection.findMany({
      where: { status: 'PUBLISHED' },
      select: { id: true, slug: true, parentId: true, titleEn: true, titleMm: true, order: true },
      orderBy: [{ order: 'asc' }, { titleEn: 'asc' }],
    });
    const byId = new Map(rows.map((r) => [r.id, { ...r, children: [] as ManualTocItem[] }]));
    const roots: ManualTocItem[] = [];
    for (const r of rows) {
      const node = byId.get(r.id)!;
      // a page whose chapter is still DRAFT is promoted, not hidden with it
      const parent = r.parentId ? byId.get(r.parentId) : undefined;
      (parent ? parent.children : roots).push(node);
    }
    return roots;
  }

  /** One published page plus the depth-first reading order, for prev/next links. */
  async bySlug(slug: string) {
    const section = await this.prisma.manualSection.findFirst({ where: { slug, status: 'PUBLISHED' } });
    if (!section) throw new NotFoundException('Manual page not found');
    // Walk up to the root chapter so a sub-page still reports its chapter.
    let chapter: { slug: string; titleEn: string; titleMm: string | null } | null = null;
    if (section.parentId) {
      const seen = new Set<string>();
      let cur: string | null = section.parentId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const row = await this.prisma.manualSection.findUnique({
          where: { id: cur },
          select: { slug: true, titleEn: true, titleMm: true, parentId: true },
        });
        if (!row) break;
        chapter = { slug: row.slug, titleEn: row.titleEn, titleMm: row.titleMm };
        cur = row.parentId ?? null;
      }
    }
    const flat = this.flattenToc(await this.tableOfContents());
    const at = flat.findIndex((s) => s.slug === slug);
    const link = (i: number) => (i >= 0 && i < flat.length ? { slug: flat[i].slug, titleEn: flat[i].titleEn, titleMm: flat[i].titleMm } : null);
    return {
      section: {
        id: section.id,
        slug: section.slug,
        titleEn: section.titleEn,
        titleMm: section.titleMm,
        bodyHtml: section.bodyHtml,
        updatedAt: section.updatedAt,
        updatedByName: section.updatedByName,
        lastCheckedAt: section.lastCheckedAt ?? null,
      },
      chapter,
      prev: link(at - 1),
      next: link(at + 1),
    };
  }

  /** Title / keyword / body search over published pages. */
  async search(q: string): Promise<ManualSearchHit[]> {
    const term = (q ?? '').trim();
    if (term.length < 2) return [];
    const rows = await this.prisma.manualSection.findMany({
      where: {
        status: 'PUBLISHED',
        OR: [
          { titleEn: { contains: term, mode: 'insensitive' } },
          { titleMm: { contains: term, mode: 'insensitive' } },
          { keywords: { contains: term, mode: 'insensitive' } },
          { bodyHtml: { contains: term, mode: 'insensitive' } },
        ],
      },
      select: { slug: true, parentId: true, titleEn: true, titleMm: true, bodyHtml: true, lastCheckedAt: true },
      orderBy: [{ order: 'asc' }],
      take: 40,
    });
    if (rows.length === 0) return [];
    const all = (await this.prisma.manualSection.findMany({
      select: { id: true, parentId: true, titleEn: true },
    })) as { id: string; parentId: string | null; titleEn: string }[];
    const byId = new Map(all.map((s) => [s.id, s]));
    const pathOf = (parentId: string | null): string | null => {
      const parts: string[] = [];
      const seen = new Set<string>();
      let cur = parentId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const p = byId.get(cur);
        if (!p) break;
        parts.unshift(p.titleEn);
        cur = p.parentId;
      }
      return parts.length ? parts.join(' / ') : null;
    };
    return rows.map((r) => ({
      slug: r.slug,
      titleEn: r.titleEn,
      titleMm: r.titleMm,
      chapter: pathOf(r.parentId),
      snippet: ManualService.snippet(r.bodyHtml, term),
      lastCheckedAt: r.lastCheckedAt ?? null,
    }));
  }

  /**
   * Plain-text window around the first match. Captions are part of the body,
   * so a word in a caption finds its page too.`
   */
  private static snippet(bodyHtml: string, term: string): string {
    const text = ManualService.toText(bodyHtml);
    const at = text.toLowerCase().indexOf(term.toLowerCase());
    if (at < 0) return text.slice(0, MAX_SNIPPET) + (text.length > MAX_SNIPPET ? '…' : '');
    const start = Math.max(0, at - 50);
    const end = Math.min(text.length, start + MAX_SNIPPET);
    return (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
  }

  static toText(html: string): string {
    return (html ?? '')
      .replace(/<(br|\/p|\/li|\/h[1-6]|\/tr|\/div)\s*\/?>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  // ============================================================ manage (manual.manage)

  /** Every page, drafts included — the chapters screen. */
  async listAll(): Promise<ManualPage[]> {
    const sections = (await this.prisma.manualSection.findMany({
      select: {
        id: true, slug: true, parentId: true, titleEn: true, titleMm: true,
        order: true, status: true, updatedAt: true, updatedByName: true, lastCheckedAt: true,
      },
      orderBy: [{ parentId: 'asc' }, { order: 'asc' }, { titleEn: 'asc' }],
    })) as unknown as ManualPage[];
    // Reader feedback counts (#8) for the chapters screen: the votes live
    // in the audit log (recordId = section id), so count them here and
    // merge onto each row. Missing audit table (old mock) degrades to 0.
    const counts = new Map<string, { helpful: number; notHelpful: number }>();
    if (sections.length > 0 && this.prisma.auditLog?.groupBy) {
      try {
        const rows = await this.prisma.auditLog.groupBy({
          by: ['recordId', 'action'],
          where: {
            module: 'USER_MANUAL',
            action: { in: ['MANUAL_FEEDBACK_HELPFUL', 'MANUAL_FEEDBACK_NOT_HELPFUL'] },
            recordId: { in: sections.map((s) => s.id) },
          },
          _count: { _all: true },
        });
        for (const r of rows as { recordId: string | null; action: string; _count?: { _all?: number } }[]) {
          if (!r.recordId) continue;
          const cur = counts.get(r.recordId) ?? { helpful: 0, notHelpful: 0 };
          const n = r._count?._all ?? 0;
          if (r.action === 'MANUAL_FEEDBACK_HELPFUL') cur.helpful += n;
          else cur.notHelpful += n;
          counts.set(r.recordId, cur);
        }
      } catch { /* counts are a display extra; never fail the list */ }
    }
    return sections.map((s) => ({
      ...s,
      feedbackHelpful: counts.get(s.id)?.helpful ?? 0,
      feedbackNotHelpful: counts.get(s.id)?.notHelpful ?? 0,
    }));
  }

  /** Snapshot one version, then prune the oldest beyond the retention cap (#5). */
  private async createVersionAndPrune(db: any, data: {
    sectionId: string; titleEn: string; titleMm: string | null; bodyHtml: string;
    bodyJson?: any; status: string; savedById: string | null; savedByName: string | null;
  }) {
    if (!db.manualVersion?.create) return;
    await db.manualVersion.create({ data: { ...data, bodyJson: data.bodyJson ?? null } });
    if (!db.manualVersion.findMany || !db.manualVersion.deleteMany) return;
    const beyond = await db.manualVersion.findMany({
      where: { sectionId: data.sectionId },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
      skip: MANUAL_VERSION_CAP,
    });
    if (beyond.length > 0) {
      await db.manualVersion.deleteMany({ where: { id: { in: beyond.map((v: { id: string }) => v.id) } } });
    }
  }

  /** Run fn in a transaction when the client supports it (test mocks may not). */
  private async runInTransaction<T>(fn: (db: any) => Promise<T>): Promise<T> {
    const db: any = this.prisma;
    if (typeof db.$transaction === 'function') return db.$transaction((tx: any) => fn(tx));
    return fn(db);
  }

  /** Autosave takes a snapshot only when the last one is older than 10 minutes. */
  private async autosaveSnapshotDue(db: any, sectionId: string): Promise<boolean> {
    if (!db.manualVersion?.findFirst) return true;
    const last = await db.manualVersion.findFirst({
      where: { sectionId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (!last?.createdAt) return true;
    return Date.now() - new Date(last.createdAt).getTime() > 10 * 60 * 1000;
  }

  /** One page in any status — the editor loads drafts this way. */
  async findForEdit(slug: string) {
    const row = await this.prisma.manualSection.findUnique({ where: { slug }, include: { _count: { select: { attachments: true } } } });
    if (!row) throw new NotFoundException('Manual page not found');
    return row;
  }

  async create(
    dto: { titleEn: string; titleMm?: string; parentId?: string | null; status?: string },
    actor: Actor,
  ) {
    const titleEn = (dto.titleEn ?? '').trim();
    if (titleEn.length < 3) throw new BadRequestException('Title must be at least 3 characters');
    if (dto.parentId) {
      const parent = await this.prisma.manualSection.findUnique({ where: { id: dto.parentId }, select: { id: true } });
      if (!parent) throw new NotFoundException('Parent page not found');
    }
    const slug = await this.uniqueSlug(titleEn);
    const order = (await this.siblingCount(dto.parentId ?? null)) + 1;
    const row = await this.prisma.manualSection.create({
      data: {
        slug,
        parentId: dto.parentId ?? null,
        titleEn,
        titleMm: (dto.titleMm ?? '').trim() || null,
        bodyHtml: '',
        bodyJson: { type: 'doc', content: [{ type: 'paragraph' }] },
        order,
        status: dto.status === 'PUBLISHED' ? 'PUBLISHED' : 'DRAFT',
        updatedById: actor.userId,
        updatedByName: actor.username,
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'MANUAL_SECTION_CREATED', module: 'USER_MANUAL', recordId: row.id,
      newValue: { slug, titleEn, parentId: row.parentId, status: row.status },
    });
    return row;
  }

  /** Save one page. Body is sanitized; screenshots are the only allowed images. */
  async update(
    slug: string,
    dto: { titleEn?: string; titleMm?: string; bodyJson?: Record<string, unknown>; expectedLockVersion?: number; status?: string; keywords?: string; markChecked?: boolean; autosave?: boolean },
    actor: Actor,
  ) {
    const before = await this.prisma.manualSection.findUnique({ where: { slug } });
    if (!before) throw new NotFoundException('Manual page not found');
    const isAutosave = dto.autosave === true;
    if (isAutosave && before.status === 'PUBLISHED') {
      throw new BadRequestException('Autosave is not allowed for published pages');
    }
    const data: Record<string, unknown> = { updatedById: actor.userId, updatedByName: actor.username };

    if (dto.titleEn !== undefined) {
      if (dto.titleEn.trim().length < 3) throw new BadRequestException('Title must be at least 3 characters');
      data.titleEn = dto.titleEn.trim();
    }
    if (dto.titleMm !== undefined) data.titleMm = dto.titleMm.trim() || null;

    // Tiptap path: client sends bodyJson. Backend validates, generates HTML,
    // sanitizes, and stores both. Client bodyHtml is never trusted.
    let newBodyHtml: string | undefined = undefined;
    if (dto.bodyJson !== undefined) {
      const newBodyJson = await validateBodyJson(dto.bodyJson, before.id, this.prisma);
      const generated = generateHTML(newBodyJson, createExtensions());
      // Attachment ids are already validated for ownership in validateBodyJson,
      // so collect them from the doc instead of re-querying the DB.
      const attachmentIds: string[] = [];
      const walk = (n: any) => {
        if (n && n.type === 'image' && n.attrs && typeof n.attrs.attachmentId === 'string') attachmentIds.push(n.attrs.attachmentId);
        if (Array.isArray(n?.content)) n.content.forEach(walk);
      };
      walk(newBodyJson);
      newBodyHtml = sanitizeHtml(generated, {
        images: true, fonts: true, fontSizes: true, colors: true, tables: true,
        attachmentIds,
      });
      data.bodyJson = newBodyJson;
      data.bodyHtml = newBodyHtml;
    }

    if (dto.keywords !== undefined) data.keywords = dto.keywords.trim() || null;
    if (dto.status !== undefined) data.status = dto.status === 'PUBLISHED' ? 'PUBLISHED' : 'DRAFT';
    if (isAutosave) delete data.status; // autosave never publishes or changes status
    if (dto.markChecked) data.lastCheckedAt = new Date();

    const bodyChanged = newBodyHtml !== undefined && newBodyHtml !== before.bodyHtml;
    const changed =
      (dto.titleEn !== undefined && dto.titleEn.trim() !== before.titleEn) ||
      (dto.titleMm !== undefined && (dto.titleMm.trim() || null) !== (before.titleMm ?? null)) ||
      bodyChanged ||
      (dto.status !== undefined && data.status !== before.status);

    const expected = dto.expectedLockVersion ?? before.lockVersion;
    const after: any = await this.runInTransaction(async (tx) => {
      const result = await tx.manualSection.updateMany({
        where: { slug, lockVersion: expected },
        data: { ...data, lockVersion: { increment: 1 } },
      });
      if (result.count === 0) {
        const current = await tx.manualSection.findUnique({ where: { slug } });
        throw new HttpException(
          {
            message: 'Conflict: the page was modified by someone else. Reload and retry.',
            currentLockVersion: current?.lockVersion ?? null,
            bodyJson: current?.bodyJson ?? null,
            bodyHtml: current?.bodyHtml ?? null,
            updatedAt: current?.updatedAt ?? null,
            updatedByName: current?.updatedByName ?? null,
          },
          409,
        );
      }
      const snapshotDue = changed && (!isAutosave || await this.autosaveSnapshotDue(tx, before.id));
      if (snapshotDue) {
        await this.createVersionAndPrune(tx, {
          sectionId: before.id,
          titleEn: before.titleEn,
          titleMm: before.titleMm ?? null,
          bodyHtml: before.bodyHtml,
          bodyJson: before.bodyJson ?? null,
          status: before.status,
          savedById: before.updatedById ?? null,
          savedByName: before.updatedByName ?? null,
        });
      }
      const after = await tx.manualSection.findUnique({ where: { slug } });
      if (isAutosave) {
        // Autosave entries are aggregated per session: one audit row per 30-minute window.
        const recent = tx.auditLog?.findFirst
          ? await tx.auditLog.findFirst({
              where: {
                action: 'MANUAL_SECTION_AUTOSAVED', module: 'USER_MANUAL',
                recordId: after.id, userId: actor.userId,
                createdAt: { gte: new Date(Date.now() - 30 * 60 * 1000) },
              },
              select: { id: true },
            }).catch(() => null)
          : null;
        if (!recent) {
          await this.audit.log({
            userId: actor.userId, username: actor.username,
            action: 'MANUAL_SECTION_AUTOSAVED', module: 'USER_MANUAL', recordId: after.id,
            oldValue: { titleEn: before.titleEn, status: before.status },
            newValue: { titleEn: after.titleEn, status: after.status },
          }, tx);
        }
      } else {
        await this.audit.log({
          userId: actor.userId, username: actor.username,
          action: 'MANUAL_SECTION_UPDATED', module: 'USER_MANUAL', recordId: after.id,
          oldValue: { titleEn: before.titleEn, status: before.status },
          newValue: { titleEn: after.titleEn, status: after.status },
        }, tx);
      }
      return after;
    });
    return { ok: true, slug: after.slug, status: after.status, updatedAt: after.updatedAt, lockVersion: after.lockVersion, bodyJson: after.bodyJson ?? null, bodyHtml: after.bodyHtml };
  }

  /**
   * Screenshot for one page. Goes through the normal attachment store, but the
   * gate is `manual.manage` (the controller) — an editor does not also need
   * `attachments.use`, which belongs to request/announcement uploads.
   */
  async uploadScreenshot(slug: string, file: Express.Multer.File, actor: Actor) {
    const section = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true } });
    if (!section) throw new NotFoundException('Manual page not found');
    return this.attachments.upload(file, undefined, actor.userId, actor.username, undefined, undefined, section.id);
  }

  async remove(slug: string, actor: Actor) {
    const row = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true, titleEn: true, parentId: true } });
    if (!row) throw new NotFoundException('Manual page not found');
    const children = await this.prisma.manualSection.count({ where: { parentId: row.id } });
    if (children > 0) {
      throw new BadRequestException(`"${row.titleEn}" still has ${children} page(s). Delete or move them first.`);
    }
    await this.prisma.manualSection.delete({ where: { id: row.id } });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'MANUAL_SECTION_DELETED', module: 'USER_MANUAL', recordId: row.id,
      oldValue: { titleEn: row.titleEn, parentId: row.parentId },
      severity: 'WARNING',
    });
    return { ok: true };
  }

  /** Move one page up or down inside its chapter (order is rewritten 1..n). */
  async move(slug: string, direction: 'up' | 'down', actor: Actor) {
    const row = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true, parentId: true } });
    if (!row) throw new NotFoundException('Manual page not found');
    const siblings = await this.prisma.manualSection.findMany({
      where: { parentId: row.parentId },
      select: { id: true },
      orderBy: [{ order: 'asc' }, { titleEn: 'asc' }],
    });
    const ids = siblings.map((s) => s.id);
    const at = ids.indexOf(row.id);
    const to = direction === 'up' ? at - 1 : at + 1;
    if (at < 0 || to < 0 || to >= ids.length) return { ok: true, moved: false };
    [ids[at], ids[to]] = [ids[to], ids[at]];
    for (let i = 0; i < ids.length; i += 1) {
      await this.prisma.manualSection.update({ where: { id: ids[i] }, data: { order: i + 1 } });
    }
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'MANUAL_SECTION_REORDERED', module: 'USER_MANUAL', recordId: row.id,
      newValue: { direction, order: ids.indexOf(row.id) + 1 },
    });
    return { ok: true, moved: true };
  }

  /** Move a page or sub-page under another chapter/page and place it in order. */
  async moveParent(slug: string, dto: { parentId: string; order?: number }, actor: Actor) {
    const row = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true, parentId: true, titleEn: true } });
    if (!row) throw new NotFoundException('Manual page not found');
    const target = await this.prisma.manualSection.findUnique({ where: { id: dto.parentId }, select: { id: true } });
    if (!target) throw new NotFoundException('Target page not found');
    if (target.id === row.id) throw new BadRequestException('A page cannot move under itself');
    // Cycle guard: the target must not be this page or one of its descendants.
    let cur: string | null = target.id;
    const seen = new Set<string>();
    while (cur) {
      if (cur === row.id) throw new BadRequestException('A page cannot move under its own sub-page');
      if (seen.has(cur)) break;
      seen.add(cur);
      const parent = await this.prisma.manualSection.findUnique({ where: { id: cur }, select: { parentId: true } });
      cur = parent?.parentId ?? null;
    }
    const sameParent = row.parentId === target.id;
    return this.runInTransaction(async (tx) => {
      const oldSiblings = (await tx.manualSection.findMany({
        where: { parentId: row.parentId },
        select: { id: true },
        orderBy: [{ order: 'asc' }, { titleEn: 'asc' }],
      })) as { id: string }[];
      const newSiblings = sameParent
        ? oldSiblings
        : ((await tx.manualSection.findMany({
            where: { parentId: target.id },
            select: { id: true },
            orderBy: [{ order: 'asc' }, { titleEn: 'asc' }],
          })) as { id: string }[]);
      await tx.manualSection.update({ where: { id: row.id }, data: { parentId: target.id } });
      if (!sameParent) {
        const oldIds = oldSiblings.map((s) => s.id).filter((id) => id !== row.id);
        for (let i = 0; i < oldIds.length; i += 1) {
          await tx.manualSection.update({ where: { id: oldIds[i] }, data: { order: i + 1 } });
        }
      }
      const ids = newSiblings.map((s) => s.id).filter((id) => id !== row.id);
      const requested = dto.order && dto.order >= 1 ? Math.min(dto.order, ids.length + 1) : ids.length + 1;
      ids.splice(requested - 1, 0, row.id);
      for (let i = 0; i < ids.length; i += 1) {
        await tx.manualSection.update({ where: { id: ids[i] }, data: { order: i + 1 } });
      }
      await this.audit.log({
        userId: actor.userId, username: actor.username,
        action: 'MANUAL_SECTION_REPARENTED', module: 'USER_MANUAL', recordId: row.id,
        oldValue: { parentId: row.parentId, titleEn: row.titleEn },
        newValue: { parentId: target.id, order: requested },
      }, tx);
      return { ok: true, moved: true, parentId: target.id, order: requested };
    });
  }

  // ============================================================ feedback / versions / checked

  /** Reader feedback (#8): was this page helpful? Stored in the section keywords-free audit trail. */
  async feedback(slug: string, helpful: boolean, comment: string | undefined, actor: Actor) {
    const row = await this.prisma.manualSection.findFirst({
      where: { slug, status: 'PUBLISHED' },
      select: { id: true, titleEn: true },
    });
    if (!row) throw new NotFoundException('Manual page not found');
    const text = (comment ?? '').trim().slice(0, 1000) || null;
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: helpful ? 'MANUAL_FEEDBACK_HELPFUL' : 'MANUAL_FEEDBACK_NOT_HELPFUL',
      module: 'USER_MANUAL', recordId: row.id,
      newValue: { slug, titleEn: row.titleEn, comment: text },
    });
    return { ok: true };
  }


  /**
   * Display names for feedback reporters. Audit rows keep the login
   * username snapshot from submit time; lookup by userId first (the
   * stable key), then by current username, so renamed accounts and
   * older rows still resolve. Missing users keep null — the UI then
   * shows the stored username alone.
   */
  private async reporterNames(
    rows: { userId: string | null; username: string | null }[],
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    const user = this.prisma.user;
    if (!user?.findMany || rows.length === 0) return names;
    try {
      const ids = [...new Set(rows.map((r) => r.userId).filter((v): v is string => !!v))];
      const usernames = [...new Set(rows.map((r) => r.username).filter((v): v is string => !!v))];
      const users = await user.findMany({
        where: {
          OR: [
            ...(ids.length ? [{ id: { in: ids } }] : []),
            ...(usernames.length ? [{ username: { in: usernames } }] : []),
          ],
        },
        select: { id: true, username: true, fullName: true },
      }) as { id: string; username: string; fullName: string }[];
      for (const u of users) { names.set(u.id, u.fullName); names.set(u.username, u.fullName); }
    } catch { /* keep the stored username only */ }
    return names;
  }

  /**
   * Reader feedback comments for one page, newest first (manage view).
   * Problem reports carry a comment; plain 👍/👎 votes have none and are
   * counted on the chapters screen instead of listed here. Results are
   * paged: pass the last row id you already have as `cursor` to load the
   * next older page (same size). Degrades to an empty list when the
   * audit model is unavailable.
   */
  async listFeedback(slug: string, cursor?: string): Promise<ManualFeedbackRow[]> {
    const section = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true } });
    if (!section) throw new NotFoundException('Manual page not found');
    if (!this.prisma.auditLog?.findMany) return [];
    try {
      const rows = await this.prisma.auditLog.findMany({
        where: {
          module: 'USER_MANUAL', recordId: section.id,
          action: { in: ['MANUAL_FEEDBACK_HELPFUL', 'MANUAL_FEEDBACK_NOT_HELPFUL'] },
          // only problem reports (comment present) — plain votes are counted
          // on the chapters screen and must not eat into the row limit
          newValue: { path: ['comment'], not: Prisma.AnyNull },
        },
        select: { id: true, action: true, username: true, userId: true, createdAt: true, newValue: true },
        // createdAt + id keeps paging stable when many rows share a timestamp
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: MANUAL_PAGE_FEEDBACK_PAGE,
        // "load older": start after the last row the client already has
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      const typed = rows as { id: string; action: string; username: string | null; userId: string | null; createdAt: Date; newValue: unknown }[];
      const names = await this.reporterNames(typed);
      return typed
        .map((r) => {
          const nv = (r.newValue && typeof r.newValue === 'object') ? r.newValue as { comment?: unknown } : {};
          const comment = typeof nv.comment === 'string' && nv.comment.trim() ? nv.comment : null;
          return {
            id: r.id, helpful: r.action === 'MANUAL_FEEDBACK_HELPFUL', comment,
            username: r.username ?? null,
            fullName: (r.userId ? names.get(r.userId) : undefined) ?? (r.username ? names.get(r.username) : undefined) ?? null,
            createdAt: r.createdAt,
          };
        })
        .filter((r) => r.comment !== null);
    } catch { return []; }
  }

  /**
   * Every commented reader vote across all pages, newest first
   * (manage view inbox). The comment filter runs in the database
   * (Json path not null), so a plain 👍/👎 flood can never push older
   * problem reports out. Results are paged: pass the last row id you
   * already have as `cursor` to load the next older page (same size).
   * Degrades to an empty list without an audit model.
   */
  async listAllFeedback(cursor?: string): Promise<ManualFeedbackRow[]> {
    if (!this.prisma.auditLog?.findMany) return [];
    try {
      const [rows, sections] = await Promise.all([
        this.prisma.auditLog.findMany({
          where: {
            module: 'USER_MANUAL',
            action: { in: ['MANUAL_FEEDBACK_HELPFUL', 'MANUAL_FEEDBACK_NOT_HELPFUL'] },
            // comment-only rows, filtered by Postgres itself
            newValue: { path: ['comment'], not: Prisma.AnyNull },
          },
          select: { id: true, action: true, username: true, userId: true, createdAt: true, newValue: true, recordId: true },
          // createdAt + id keeps paging stable when many rows share a timestamp
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: MANUAL_FEEDBACK_PAGE,
          // "load older": start after the last row the client already has
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        }) as Promise<{ id: string; action: string; username: string | null; userId: string | null; createdAt: Date; newValue: unknown; recordId: string | null }[]>,
        this.prisma.manualSection.findMany({
          select: { id: true, slug: true, titleEn: true, titleMm: true },
        }) as Promise<{ id: string; slug: string; titleEn: string; titleMm: string | null }[]>,
      ]);
      const byId = new Map(sections.map((s) => [s.id, s]));
      const names = await this.reporterNames(rows as { userId: string | null; username: string | null }[]);
      return (rows as { id: string; action: string; username: string | null; userId: string | null; createdAt: Date; newValue: unknown; recordId: string | null }[])
        .map((r) => {
          const nv = (r.newValue && typeof r.newValue === 'object') ? r.newValue as { comment?: unknown; slug?: unknown } : {};
          const comment = typeof nv.comment === 'string' && nv.comment.trim() ? nv.comment : null;
          const sec = r.recordId ? byId.get(r.recordId) : undefined;
          return {
            id: r.id, helpful: r.action === 'MANUAL_FEEDBACK_HELPFUL', comment,
            username: r.username ?? null,
            fullName: (r.userId ? names.get(r.userId) : undefined) ?? (r.username ? names.get(r.username) : undefined) ?? null,
            createdAt: r.createdAt,
            slug: sec?.slug ?? (typeof nv.slug === 'string' ? nv.slug : undefined),
            titleEn: sec?.titleEn, titleMm: sec?.titleMm ?? null,
          };
        })
        .filter((r) => r.comment !== null);
    } catch { return []; }
  }

  /** Version history (#5): previous saves, newest first. */
  async listVersions(slug: string): Promise<ManualVersionRow[]> {
    const section = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true } });
    if (!section) throw new NotFoundException('Manual page not found');
    if (!this.prisma.manualVersion) return [];
    const rows = await this.prisma.manualVersion.findMany({
      where: { sectionId: section.id },
      select: { id: true, titleEn: true, titleMm: true, status: true, savedByName: true, createdAt: true, bodyHtml: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((r: any) => ({ ...r, hasPhotos: /<img/i.test(r.bodyHtml || '') })) as ManualVersionRow[];
  }

  async deleteVersion(slug: string, versionId: string) {
    const section = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true } });
    if (!section) throw new NotFoundException('Manual page not found');
    if (!this.prisma.manualVersion) throw new NotFoundException('Version not found');
    const ver = await this.prisma.manualVersion.findFirst({ where: { id: versionId, sectionId: section.id } });
    if (!ver) throw new NotFoundException('Version not found');
    await this.prisma.manualVersion.delete({ where: { id: versionId } });
    return { ok: true };
  }

  /** Restore one previous version (#5). The current state is snapshotted first. */
  async restoreVersion(slug: string, versionId: string, actor: Actor) {
    const section = await this.prisma.manualSection.findUnique({ where: { slug } });
    if (!section) throw new NotFoundException('Manual page not found');
    if (!this.prisma.manualVersion) throw new NotFoundException('Version not found');
    const ver = await this.prisma.manualVersion.findFirst({ where: { id: versionId, sectionId: section.id } });
    if (!ver) throw new NotFoundException('Version not found');
    // Validate the version we are restoring BEFORE taking a snapshot, so a bad
    // or stale version fails without writing anything.
    let restoreBodyJson: any = null;
    let sourceHtml = ver.bodyHtml || '';
    if (ver.bodyJson) {
      restoreBodyJson = await validateBodyJson(ver.bodyJson, section.id, this.prisma);
      sourceHtml = generateHTML(restoreBodyJson, createExtensions());
    }
    await this.createVersionAndPrune(this.prisma, {
      sectionId: section.id, titleEn: section.titleEn, titleMm: section.titleMm ?? null,
      bodyHtml: section.bodyHtml, bodyJson: section.bodyJson ?? null, status: section.status,
      savedById: section.updatedById ?? null, savedByName: section.updatedByName ?? null,
    });
    // Restore depends on version era: post-migration versions carry bodyJson ->
    // regenerate sanitized HTML; pre-migration versions carry bodyHtml only ->
    // sanitize it. Stored bodyHtml is never copied verbatim.
    const shots = /<img/i.test(sourceHtml)
      ? await this.prisma.attachment.findMany({ where: { manualSectionId: section.id }, select: { id: true } })
      : [];
    const restoreBodyHtml = sanitizeHtml(sourceHtml, {
      images: true, fonts: true, fontSizes: true, colors: true, tables: true,
      attachmentIds: shots.map((s) => s.id),
    });
    const after = await this.prisma.manualSection.update({
      where: { slug },
      data: {
        titleEn: ver.titleEn, titleMm: ver.titleMm ?? null,
        bodyHtml: restoreBodyHtml, bodyJson: restoreBodyJson,
        status: ver.status,
        updatedById: actor.userId, updatedByName: actor.username,
        lockVersion: { increment: 1 },
      },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'MANUAL_SECTION_RESTORED', module: 'USER_MANUAL', recordId: after.id,
      newValue: { slug, versionId },
    });
    return { ok: true, slug: after.slug, status: after.status, updatedAt: after.updatedAt };
  }

  /** Mark reviewed (#10). */
  async markChecked(slug: string, actor: Actor) {
    const before = await this.prisma.manualSection.findUnique({ where: { slug } });
    if (!before) throw new NotFoundException('Manual page not found');
    const after = await this.prisma.manualSection.update({
      where: { slug },
      data: { lastCheckedAt: new Date(), updatedById: actor.userId, updatedByName: actor.username },
    });
    await this.audit.log({
      userId: actor.userId, username: actor.username,
      action: 'MANUAL_SECTION_CHECKED', module: 'USER_MANUAL', recordId: after.id,
      oldValue: { lastCheckedAt: before.lastCheckedAt ?? null },
      newValue: { lastCheckedAt: after.lastCheckedAt },
    });
    return { ok: true, slug: after.slug, lastCheckedAt: after.lastCheckedAt };
  }

  // ------------------------------------------------------------ helpers

  private siblingCount(parentId: string | null) {
    return this.prisma.manualSection.count({ where: { parentId } });
  }

  /** Flatten a chapter tree depth-first (chapter, page, sub-page). */
  private flattenToc(nodes: ManualTocItem[]): ManualTocItem[] {
    const out: ManualTocItem[] = [];
    for (const node of nodes) {
      out.push(node);
      if (node.children?.length) out.push(...this.flattenToc(node.children));
    }
    return out;
  }



  /** "Car Request" → car-request, then car-request-2, -3 … on a clash. */
  private async uniqueSlug(title: string) {
    const base =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'page';
    let slug = base;
    for (let n = 2; n < 100; n += 1) {
      const taken = await this.prisma.manualSection.findUnique({ where: { slug }, select: { id: true } });
      if (!taken) return slug;
      slug = `${base}-${n}`;
    }
    return `${base}-${Date.now()}`;
  }
}
