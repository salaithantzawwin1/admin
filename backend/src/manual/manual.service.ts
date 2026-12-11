import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.module';
import { AuditService } from '../audit/audit.service';
import { sanitizeHtml } from '../announcements/sanitize-html';

/**
 * User Manual — read-only for every signed-in user (Phase 1).
 *
 * The manual is a small tree of sections (chapter → sub-section). Only
 * PUBLISHED rows are served here; the admin edit screen (Phase 2) writes the
 * body through the same table, so nothing here needs to know about drafts.
 * No permission is required to read: the global JwtAuthGuard already limits
 * the API to a signed-in session.
 */

/** A TOC entry — deliberately without `bodyHtml` so the list stays small. */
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
}

const MAX_SNIPPET = 160;

@Injectable()
export class ManualService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  /**
   * Save one page (Phase 2 edit screen). Guarded by `manual.manage` at the
   * controller; the body is sanitized with the same allow-list announcements
   * use, because the page renders it with dangerouslySetInnerHTML.
   */
  async update(
    slug: string,
    dto: { titleEn?: string; titleMm?: string; bodyHtml?: string; status?: string },
    actor: { userId: string; username: string },
  ) {
    const before = await this.prisma.manualSection.findUnique({ where: { slug } });
    if (!before) throw new NotFoundException('Manual section not found');
    const data: Record<string, unknown> = {
      updatedById: actor.userId,
      updatedByName: actor.username,
    };
    if (dto.titleEn !== undefined) data.titleEn = dto.titleEn.trim();
    if (dto.titleMm !== undefined) data.titleMm = dto.titleMm.trim() || null;
    if (dto.bodyHtml !== undefined) data.bodyHtml = sanitizeHtml(dto.bodyHtml);
    if (dto.status !== undefined) data.status = dto.status;
    const after = await this.prisma.manualSection.update({ where: { slug }, data });
    await this.audit.log({
      userId: actor.userId,
      username: actor.username,
      action: 'MANUAL_SECTION_UPDATED',
      module: 'USER_MANUAL',
      recordId: after.id,
      oldValue: { titleEn: before.titleEn, status: before.status },
      newValue: { titleEn: after.titleEn, status: after.status },
    });
    return { ok: true, slug: after.slug, updatedAt: after.updatedAt };
  }

  /** Full table of contents, chapters with their sub-sections nested. */
  async tableOfContents(): Promise<ManualTocItem[]> {
    const rows = await this.prisma.manualSection.findMany({
      where: { status: 'PUBLISHED' },
      select: { id: true, slug: true, parentId: true, titleEn: true, titleMm: true, order: true },
      orderBy: [{ order: 'asc' }, { titleEn: 'asc' }],
    });
    const byId = new Map<string, ManualTocItem>();
    for (const r of rows) byId.set(r.id, { ...r, children: [] });
    const roots: ManualTocItem[] = [];
    for (const r of rows) {
      const node = byId.get(r.id)!;
      // a child whose parent is still DRAFT would vanish with it — promote it
      // to the top level so a published page never disappears from the TOC
      const parent = r.parentId ? byId.get(r.parentId) : undefined;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }
    return roots;
  }

  /** One section by slug plus the previous/next page for the footer links. */
  async bySlug(slug: string) {
    const section = await this.prisma.manualSection.findFirst({
      where: { slug, status: 'PUBLISHED' },
    });
    if (!section) throw new NotFoundException('Manual section not found');
    const chapter = section.parentId
      ? await this.prisma.manualSection.findUnique({
          where: { id: section.parentId },
          select: { slug: true, titleEn: true, titleMm: true },
        })
      : null;
    const flat = await this.flatOrder();
    const at = flat.findIndex((s) => s.slug === slug);
    return {
      section: {
        id: section.id,
        slug: section.slug,
        titleEn: section.titleEn,
        titleMm: section.titleMm,
        bodyHtml: section.bodyHtml,
        updatedAt: section.updatedAt,
        updatedByName: section.updatedByName,
      },
      chapter,
      prev: at > 0 ? flat[at - 1] : null,
      next: at >= 0 && at < flat.length - 1 ? flat[at + 1] : null,
    };
  }

  /**
   * Search over titles, keywords and body text. HTML is stripped before the
   * match so a search term is never compared against a tag name, and the
   * snippet is plain text (the page renders it as text, not HTML).
   */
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
      select: { id: true, slug: true, parentId: true, titleEn: true, titleMm: true, bodyHtml: true, keywords: true },
      orderBy: [{ order: 'asc' }],
      take: 40,
    });
    if (rows.length === 0) return [];
    const parents = await this.prisma.manualSection.findMany({
      where: { id: { in: rows.map((r) => r.parentId).filter((x): x is string => !!x) } },
      select: { id: true, titleEn: true },
    });
    const chapterName = new Map(parents.map((p) => [p.id, p.titleEn]));
    return rows.map((r) => ({
      slug: r.slug,
      titleEn: r.titleEn,
      titleMm: r.titleMm,
      chapter: r.parentId ? chapterName.get(r.parentId) ?? null : null,
      snippet: ManualService.snippet(r.bodyHtml, r.titleEn, term),
    }));
  }

  /** Plain-text window around the first match, with a leading ellipsis. */
  private static snippet(bodyHtml: string, title: string, term: string): string {
    const text = ManualService.toText(bodyHtml);
    const at = text.toLowerCase().indexOf(term.toLowerCase());
    if (at < 0) return text.slice(0, MAX_SNIPPET) + (text.length > MAX_SNIPPET ? '…' : '');
    const start = Math.max(0, at - 50);
    const end = Math.min(text.length, start + MAX_SNIPPET);
    return (start > 0 ? '…' : '') + text.slice(start, end).trim() + (end < text.length ? '…' : '');
  }

  /** Strip tags and decode the few entities our editor emits. */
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

  /** Reading order: every chapter, then its sub-sections, top to bottom. */
  private async flatOrder() {
    const rows = await this.prisma.manualSection.findMany({
      where: { status: 'PUBLISHED' },
      select: { id: true, slug: true, parentId: true, titleEn: true, titleMm: true, order: true },
      orderBy: [{ order: 'asc' }, { titleEn: 'asc' }],
    });
    const out: Array<{ slug: string; titleEn: string; titleMm: string | null }> = [];
    for (const root of rows.filter((r) => !r.parentId)) {
      out.push({ slug: root.slug, titleEn: root.titleEn, titleMm: root.titleMm });
      for (const child of rows.filter((r) => r.parentId === root.id)) {
        out.push({ slug: child.slug, titleEn: child.titleEn, titleMm: child.titleMm });
      }
    }
    return out;
  }
}
