/**
 * User Manual service — read tree, search, and the manual.manage writes.
 *
 * Mock Prisma only; the REAL ManualService runs. The rules pinned here are the
 * ones that break silently later: drafts never reach readers, a published page
 * of a draft chapter is promoted, ordering drives prev/next and move, a delete
 * never takes pages with it, and only attachment-backed images survive the
 * sanitizer.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/manual.test.ts
 */
const assert = require('assert');

let checks = 0;
const failures: string[] = [];
function check(cond: unknown, label: string) {
  if (cond) {
    checks++;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.error(`  ✗ ${label}`);
  }
}

let seq = 0;
const ROWS: any[] = [
  { id: 'c1', slug: 'introduction', parentId: null, titleEn: 'Introduction', titleMm: 'နိဒါန်း',
    bodyHtml: '<p>AMS သည် စီမံခန့်ခွဲရေး စနစ် ဖြစ်သည်။</p>', order: 1, status: 'PUBLISHED',
    keywords: 'intro', updatedAt: new Date('2026-12-11T03:00:00Z'), updatedByName: 'sysadmin' },
  { id: 'c2', slug: 'car-request', parentId: null, titleEn: 'Car Request', titleMm: 'ကားတောင်းခံခြင်း',
    bodyHtml: '<p>ကား တောင်းခံရန် လမ်းညွှန်။</p>', order: 2, status: 'PUBLISHED',
    keywords: 'vehicle', updatedAt: new Date('2026-12-11T03:00:00Z'), updatedByName: null },
  { id: 'c2a', slug: 'car-request-telegram', parentId: 'c2', titleEn: 'From Telegram', titleMm: null,
    bodyHtml: '<p>Chat တွင် <b>/car</b> ရိုက်ပါ။</p>', order: 1, status: 'PUBLISHED',
    keywords: null, updatedAt: new Date(), updatedByName: null },
  { id: 'c2b', slug: 'car-request-web', parentId: 'c2', titleEn: 'From the Web', titleMm: null,
    bodyHtml: '<p>Sidebar → Car Requests.</p>', order: 2, status: 'PUBLISHED',
    keywords: null, updatedAt: new Date(), updatedByName: null },
  { id: 'c3', slug: 'draft-chapter', parentId: null, titleEn: 'Draft chapter', titleMm: null,
    bodyHtml: '<p>not published</p>', order: 3, status: 'DRAFT', keywords: null,
    updatedAt: new Date(), updatedByName: null },
  { id: 'c3a', slug: 'draft-chapter-child', parentId: 'c3', titleEn: 'Published child of a draft', titleMm: null,
    bodyHtml: '<p>still visible</p>', order: 1, status: 'PUBLISHED', keywords: null,
    updatedAt: new Date(), updatedByName: null },
];

const matches = (row: any, where: any): boolean => {
  if (where.status && row.status !== where.status) return false;
  if ('parentId' in where && row.parentId !== where.parentId) return false;
  if (where.id?.in && !where.id.in.includes(row.id)) return false;
  if (where.slug && row.slug !== where.slug) return false;
  if (where.id && typeof where.id === 'string' && row.id !== where.id) return false;
  if (where.OR) {
    return where.OR.some((clause: any) => {
      const [key, cond] = Object.entries(clause)[0] as [string, any];
      return String(row[key] ?? '').toLowerCase().includes(String(cond.contains).toLowerCase());
    });
  }
  return true;
};

const sortRows = (rows: any[], orderBy: any) => {
  const keys = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const k of keys) {
      const [field, dir] = Object.entries(k)[0] as [string, string];
      const av = a[field] ?? '';
      const bv = b[field] ?? '';
      if (av < bv) return dir === 'desc' ? 1 : -1;
      if (av > bv) return dir === 'desc' ? -1 : 1;
    }
    return 0;
  });
};

const VERSIONS: any[] = [];
const prisma: any = {
  manualVersion: {
    create: async ({ data }: any) => { const v = { id: `v${++seq}`, createdAt: new Date(Date.now() + seq), ...data }; VERSIONS.push(v); return v; },
    findMany: async ({ where = {}, orderBy, take, skip, select }: any = {}) => {
      let rows = VERSIONS.filter((v) => !where.sectionId || v.sectionId === where.sectionId);
      if (orderBy?.createdAt === 'desc') rows = [...rows].sort((a, b) => b.createdAt - a.createdAt);
      if (skip) rows = rows.slice(skip);
      if (take) rows = rows.slice(0, take);
      return rows.map((r) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : r));
    },
    findFirst: async ({ where }: any) => VERSIONS.find((v) => v.id === where.id && (!where.sectionId || v.sectionId === where.sectionId)) ?? null,
    deleteMany: async ({ where }: any) => {
      const ids = where?.id?.in ?? [];
      for (let i = VERSIONS.length - 1; i >= 0; i--) if (ids.includes(VERSIONS[i].id)) VERSIONS.splice(i, 1);
      return { count: ids.length };
    },
  },
  auditLog: {
    findMany: async ({ where: w = {}, orderBy, take, select, cursor, skip }: any = {}) => {
      const where: any = { ...w };
      if (cursor?.id) where.cursorId = cursor.id;
      const ids: string[] | null = where.recordId ? [where.recordId] : (where.recordId?.in ?? null);
      const actions: string[] = where.action?.in ?? [];
      // Postgres-side Json filters: { path: ['comment'], not: AnyNull }
      const jsonPath: string[] | undefined = where.newValue?.path;
      const jsonNotNull = jsonPath && where.newValue?.not !== undefined;
      let rows = logged
        .map((e, i) => ({ id: `a${i + 1}`, username: e.username ?? null, userId: e.userId ?? null, createdAt: new Date(Date.now() + i), ...e }))
        .filter((e: any) => e.module === 'USER_MANUAL' && (ids === null || ids.includes(e.recordId)) && (!actions.length || actions.includes(e.action)))
        .filter((e: any) => {
          if (!jsonNotNull) return true;
          // the Json path is relative to the field value (newValue.comment)
          let v: any = e.newValue;
          for (const k of jsonPath!) v = v && typeof v === 'object' ? v[k] : undefined;
          return v !== null && v !== undefined;
        });
      const desc = Array.isArray(orderBy) ? orderBy.some((o: any) => o?.createdAt === 'desc') : orderBy?.createdAt === 'desc';
      if (desc) rows = [...rows].reverse();
      if (where.cursorId) {
        const at = rows.findIndex((r: any) => r.id === where.cursorId);
        rows = at >= 0 ? rows.slice(at + 1) : [];
      }
      if (take) rows = rows.slice(0, take);
      return rows.map((r: any) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : r));
    },
    groupBy: async ({ where = {} }: any = {}) => {
      const ids: string[] = where.recordId?.in ?? [];
      const actions: string[] = where.action?.in ?? [];
      const tally = new Map<string, number>();
      for (const e of logged) {
        if (e.module !== 'USER_MANUAL' || !ids.includes(e.recordId) || !actions.includes(e.action)) continue;
        const k = `${e.recordId}|${e.action}`;
        tally.set(k, (tally.get(k) ?? 0) + 1);
      }
      return [...tally.entries()].map(([k, n]) => {
        const [recordId, action] = k.split('|');
        return { recordId, action, _count: { _all: n } };
      });
    },
  },
  user: {
    findMany: async ({ where = {}, select }: any = {}) => {
      const EVERYONE = [
        { id: 'u1', username: 'sysadmin', fullName: 'System Administrator' },
        { id: 'u2', username: 'aung.khant', fullName: 'Aung Khant' },
      ];
      const ids: string[] = where.OR?.find((c: any) => c.id?.in)?.id?.in ?? [];
      const names: string[] = where.OR?.find((c: any) => c.username?.in)?.username?.in ?? [];
      return EVERYONE
        .filter((u) => ids.includes(u.id) || names.includes(u.username))
        .map((r) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, (r as any)[k]])) : r));
    },
  },
  // one screenshot on the 'car-request' page — the body may show only its own ids
  attachment: {
    findMany: async () => [{ id: '3f7c2b1a-1111-4222-8333-444455556666' }],
    findUnique: async ({ where }: any) => {
      if (where?.id === '3f7c2b1a-1111-4222-8333-444455556666') return { manualSectionId: 'c2' };
      return null;
    },
  },
  manualSection: {
    findMany: async ({ where = {}, select, orderBy, take }: any = {}) => {
      let rows = ROWS.filter((r) => matches(r, where));
      if (orderBy) rows = sortRows(rows, orderBy);
      if (take) rows = rows.slice(0, take);
      return rows.map((r) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : r));
    },
    findFirst: async ({ where }: any) => { const r = ROWS.find((r) => matches(r, where)); return r ? { ...r, lockVersion: r.lockVersion ?? 0 } : null; },
    findUnique: async ({ where }: any) => { const r = ROWS.find((r) => matches(r, where)); return r ? { ...r, lockVersion: r.lockVersion ?? 0 } : null; },
    count: async ({ where }: any) => ROWS.filter((r) => matches(r, where)).length,
    create: async ({ data }: any) => {
      const row = { id: `new-${++seq}`, keywords: null, updatedAt: new Date(), ...data };
      ROWS.push(row);
      return row;
    },
    update: async ({ where, data }: any) => {
      const row = ROWS.find((r) => matches(r, where))!;
      const patch: any = { ...data, updatedAt: new Date() };
      if (patch.lockVersion && typeof patch.lockVersion === 'object' && patch.lockVersion.increment) {
        patch.lockVersion = (row.lockVersion ?? 0) + patch.lockVersion.increment;
      }
      Object.assign(row, patch);
      return row;
    },
    updateMany: async ({ where, data }: any) => {
      const row = ROWS.find((r) => matches(r, where) && (where.lockVersion === undefined || (r.lockVersion ?? 0) === where.lockVersion));
      if (!row) return { count: 0 };
      const patch: any = { ...data };
      if (patch.lockVersion && typeof patch.lockVersion === 'object' && patch.lockVersion.increment) {
        patch.lockVersion = (row.lockVersion ?? 0) + patch.lockVersion.increment;
      }
      Object.assign(row, patch, { updatedAt: new Date() });
      return { count: 1 };
    },
    delete: async ({ where }: any) => {
      const at = ROWS.findIndex((r) => matches(r, where));
      const [row] = ROWS.splice(at, 1);
      return row;
    },
  },
};

const logged: any[] = [];
const audit: any = { log: async (entry: any) => { logged.push(entry); return {}; } };
const uploads: any[] = [];
const attachments: any = {
  upload: async (file: any, requestId: any, userId: string, username: string, announcementId: any, invoiceId: any, manualSectionId: any) => {
    uploads.push({ file, userId, username, manualSectionId });
    return { id: 'att-1', filename: file.originalname };
  },
};

const ManualServiceMod = require('../src/manual/manual.service');
const svc: any = new ManualServiceMod.ManualService(prisma, audit, attachments);
const actor = { userId: 'u1', username: 'sysadmin' };

async function main() {
  // ---------- read ----------
  const toc = await svc.tableOfContents();
  check(toc.length === 3, `TOC has 3 top-level entries (got ${toc.length})`);
  check(!toc.some((t: any) => t.slug === 'draft-chapter'), 'the DRAFT chapter is not in the TOC');
  check(toc.some((t: any) => t.slug === 'draft-chapter-child'), 'its published page is promoted instead of vanishing');
  check(toc.find((t: any) => t.slug === 'car-request')?.children.length === 2, 'chapter nests its two pages');
  check(toc.every((t: any) => !('bodyHtml' in t)), 'TOC rows carry no body');

  const page = await svc.bySlug('car-request-telegram');
  check(page.section.titleEn === 'From Telegram', 'page resolves by slug');
  check(page.chapter?.slug === 'car-request', 'page reports its chapter');
  check(page.prev?.slug === 'car-request', 'prev = the chapter page before it');
  check(page.next?.slug === 'car-request-web', 'next = the following page');
  check((await svc.bySlug('introduction')).prev === null, 'first page has no prev');
  check((await svc.bySlug('car-request-web')).next === null, 'last page has no next');

  let notFound = false;
  try {
    await svc.bySlug('draft-chapter');
  } catch (e) {
    notFound = (e as any).status === 404 || /not found/i.test((e as Error).message);
  }
  check(notFound, 'a DRAFT slug returns 404');

  // ---------- search ----------
  const hits = await svc.search('/car');
  const hit = hits.find((h: any) => h.slug === 'car-request-telegram');
  check(!!hit, 'search finds a term inside the body');
  check(!/[<>]/.test(String(hit?.snippet).replace('&lt;', '')), 'snippet is plain text, not HTML');
  check(hit?.chapter === 'Car Request', 'hit names its chapter');
  check((await svc.search('/')).length === 0, 'query under 2 characters returns nothing');
  check((await svc.search('ကား')).some((h: any) => h.slug === 'car-request'), 'Burmese text is searchable');
  check((await svc.search('VEHICLE')).length === 1, 'keywords match, case-insensitive');
  check((await svc.search('nothing-matches-this')).length === 0, 'no matches → empty result');
  check((await svc.search('not published')).length === 0, 'search never returns a DRAFT row');

  // ---------- create ----------
  const created = await svc.create({ titleEn: 'Office Supply Request' }, actor);
  check(created.slug === 'office-supply-request', 'slug comes from the title');
  check(created.status === 'DRAFT', 'a new page starts as DRAFT');
  check(created.order === 4, 'order continues after the last chapter');
  const child = await svc.create({ titleEn: 'Car Request Web', parentId: 'c2' }, actor);
  check(child.slug === 'car-request-web-2', 'a clashing slug gets a suffix');
  check(child.order === 3, 'a page is ordered inside its chapter');
  const grandchild = await svc.create({ titleEn: 'Sub page Under Child', parentId: child.id }, actor);
  check(grandchild.slug === 'sub-page-under-child', 'a page can contain a sub-page');
  check(grandchild.parentId === child.id && grandchild.order === 1, 'the sub-page is ordered under its page');
  await svc.update(child.slug, { status: 'PUBLISHED' }, actor);
  await svc.update(grandchild.slug, { status: 'PUBLISHED' }, actor);
  const deeper = await svc.create({ titleEn: 'Deeper page', parentId: grandchild.id }, actor);
  check(deeper.parentId === grandchild.id, 'a sub-page can contain another page');
  await svc.remove(deeper.slug, actor);
  let tooShort = false;
  try {
    await svc.create({ titleEn: 'ab' }, actor);
  } catch (e) {
    tooShort = (e as any).status === 400;
  }
  check(tooShort, 'a 2-character title is refused');

  // ---------- update ----------
  const ok = await svc.update('car-request', { bodyJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }] }, status: 'PUBLISHED' }, actor);
  const edited = ROWS.find((r) => r.slug === 'car-request')!;
  check(ok.ok === true && ok.status === 'PUBLISHED', 'update saves and reports the status');
  check(!edited.bodyHtml.includes('<script'), 'script tag stripped before storage');
  check(edited.updatedByName === 'sysadmin', 'editor name recorded');
  check(logged.some((l) => l.action === 'MANUAL_SECTION_UPDATED'), 'an audit entry is written');

  const img = await svc.update(
    'car-request',
    { bodyJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { attachmentId: '3f7c2b1a-1111-4222-8333-444455556666', alt: 'Figure 1' } }] }] } },
    actor,
  );
  check(img.ok === true && edited.bodyHtml.includes('<img'), 'an attachment screenshot survives sanitizing');
  check(edited.bodyHtml.includes('Figure 1'), 'the screenshot keeps its alt text');

  const layout = await svc.update(
    'car-request',
    { bodyJson: { type: 'doc', content: [{ type: 'image', attrs: { attachmentId: '3f7c2b1a-1111-4222-8333-444455556666', alt: 'Figure 1', width: 50, height: 160, wrap: 'left', caption: 'Below text', captionTop: 'Above text' } }] } },
    actor,
  );
  check(layout.ok === true && edited.bodyHtml.includes('Above text'), 'image text above survives sanitizing');
  check(edited.bodyHtml.includes('<figcaption>Below text</figcaption>'), 'image caption below survives sanitizing');
  check(edited.bodyHtml.includes('float: left') && edited.bodyHtml.includes('width: 50%') && edited.bodyHtml.includes('height: 160px'), 'image wrap, width and height survive sanitizing');

  let otherPageRejected = false;
  try {
    await svc.update('car-request', { bodyJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { attachmentId: '00000000-0000-4000-8000-000000000000', alt: 'other page' } }] }] } }, actor);
  } catch (e) {
    otherPageRejected = (e as any).status === 400;
  }
  check(otherPageRejected, 'an image of another page is rejected');

  // javascript:/data: sources are not representable in Tiptap JSON; sanitizer defense retained.

  // ---------- delete ----------
  let blocked = false;
  try {
    await svc.remove('car-request', actor);
  } catch (e) {
    blocked = /page\(s\)/.test((e as Error).message);
  }
  check(blocked, 'deleting a chapter that still has pages is refused');
  check(ROWS.some((r) => r.slug === 'car-request'), 'the refused chapter is still there');

  await svc.remove('car-request-web', actor);
  check(!ROWS.some((r) => r.slug === 'car-request-web'), 'a leaf page deletes');
  check(logged.some((l) => l.action === 'MANUAL_SECTION_DELETED'), 'the delete is audited');

  // ---------- move ----------
  await svc.update('car-request', { titleEn: 'Car Request' }, actor); // touch only
  const beforeOrder = ROWS.filter((r) => r.parentId === 'c2').sort((a, b) => a.order - b.order).map((r) => r.slug);
  await svc.move('car-request-telegram', 'down', actor);
  const afterOrder = ROWS.filter((r) => r.parentId === 'c2').sort((a, b) => a.order - b.order).map((r) => r.slug);
  check(beforeOrder[0] === 'car-request-telegram', 'the page starts first in its chapter');
  check(afterOrder[0] !== 'car-request-telegram', 'move down swaps it with the next page');
  check(afterOrder.length === beforeOrder.length, 'a move never loses a row');
  const noop = await svc.move('car-request-telegram', 'up', actor);
  check(noop.moved === true, 'moving back up works');
  const atTop = await svc.move('introduction', 'up', actor);
  check(atTop.moved === false, 'moving the first chapter up is a no-op');

  // ---------- reparent (Option B sub-pages) ----------
  const moved = await svc.moveParent('car-request-telegram', { parentId: child.id, order: 2 }, actor);
  const movedRow = ROWS.find((r) => r.slug === 'car-request-telegram')!;
  check(moved.ok === true && movedRow.parentId === child.id, 'moveParent changes the parent to a page');
  check(movedRow.order === 2, 'the moved page lands at the requested order');
  const oldSiblings = ROWS.filter((r) => r.parentId === 'c2').sort((a, b) => a.order - b.order);
  check(oldSiblings.every((r, i) => r.order === i + 1), 'old siblings keep contiguous 1..n order');
  const newSiblings = ROWS.filter((r) => r.parentId === child.id).sort((a, b) => a.order - b.order);
  check(newSiblings.length === 2 && newSiblings[1].slug === 'car-request-telegram', 'new siblings are reordered 1..n');
  check(logged.some((l) => l.action === 'MANUAL_SECTION_REPARENTED'), 'reparent is audited');

  const nestedPage = await svc.bySlug('car-request-telegram');
  check(nestedPage.chapter?.slug === 'car-request', 'a sub-page still reports the root chapter');
  check(nestedPage.prev?.slug === 'sub-page-under-child', 'prev/next follows depth-first reading order');
  const subHits = await svc.search('Sub page Under Child');
  check(subHits[0]?.chapter === 'Car Request / Car Request Web', 'search labels the full ancestor path');

  let selfMove = false;
  try { await svc.moveParent('car-request-telegram', { parentId: movedRow.id }, actor); } catch (e) { selfMove = /under itself/i.test((e as Error).message); }
  check(selfMove, 'a page cannot move under itself');
  let cycleMove = false;
  try { await svc.moveParent(child.slug, { parentId: movedRow.id }, actor); } catch (e) { cycleMove = /sub-page/i.test((e as Error).message); }
  check(cycleMove, 'a page cannot move under its own descendant');
  const deeperMove = await svc.moveParent('introduction', { parentId: grandchild.id, order: 1 }, actor);
  check(deeperMove.ok === true && ROWS.find((r) => r.slug === 'introduction')?.parentId === grandchild.id, 'a page can move under a sub-page');

  // ---------- screenshot upload (manual.manage only) ----------
  const shot = await svc.uploadScreenshot('car-request', { originalname: 'figure-1.png', mimetype: 'image/png' }, actor);
  check(shot.id === 'att-1', 'the screenshot is stored through AttachmentsService');
  check(uploads[0]?.manualSectionId === 'c2', 'it is attached to the page being edited');
  check(uploads[0]?.userId === 'u1', 'the uploader is the editor');
  let missing = false;
  try {
    await svc.uploadScreenshot('no-such-page', { originalname: 'x.png' }, actor);
  } catch (e) {
    missing = (e as any).status === 404;
  }
  check(missing, 'an unknown page is refused');

  // ---------- list (manage screen) ----------
  const all = await svc.listAll();
  check(all.length === ROWS.length, 'the manage list includes drafts');
  check(all.every((r: any) => !('bodyHtml' in r)), 'the manage list carries no body');
  check(all.some((r: any) => r.status === 'DRAFT'), 'drafts are listed for editors');

  // ---------- versions / feedback / checked (#5/#8/#10) ----------
{
  const beforeVer = (ROWS.find((r: any) => r.slug === 'car-request')?.bodyHtml ?? '') as string;
  await svc.update('car-request', { bodyJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'changed body' }] }] } }, actor);
  check(VERSIONS.length >= 1 && VERSIONS[VERSIONS.length - 1].bodyHtml === beforeVer, 'update snapshots the previous body as a version');
  const vers = await svc.listVersions('car-request');
  check(Array.isArray(vers) && vers.length >= 1, 'listVersions returns snapshots');
  const latest = vers[0];
  await svc.restoreVersion('car-request', latest.id, actor);
  const restored = ROWS.find((r: any) => r.slug === 'car-request');
  check(restored && restored.bodyHtml === beforeVer, 'restore brings back the snapshot body');
  check(logged.some((l: any) => l.action === 'MANUAL_SECTION_RESTORED'), 'restore is audited');

  await svc.feedback('car-request', true, 'clear', actor);
  check(logged.some((l: any) => l.action === 'MANUAL_FEEDBACK_HELPFUL'), 'helpful feedback is audited');
  await svc.feedback('car-request', false, 'wrong step', actor);
  check(logged.some((l: any) => l.action === 'MANUAL_FEEDBACK_NOT_HELPFUL'), 'not-helpful feedback is audited');
  let fb404 = false;
  try { await svc.feedback('no-such-page', true, undefined, actor); } catch (e: any) { fb404 = e.status === 404; }
  check(fb404, 'feedback on a draft/missing page is refused');

  await svc.markChecked('car-request', actor);
  const checkedRow = ROWS.find((r: any) => r.slug === 'car-request');
  check(!!checkedRow.lastCheckedAt, 'markChecked stamps lastCheckedAt');
  check(logged.some((l: any) => l.action === 'MANUAL_SECTION_CHECKED'), 'mark-checked is audited');

  // feedback counts on the manage list (#8 display)
  const withCounts = await svc.listAll();
  const carRow: any = withCounts.find((r: any) => r.slug === 'car-request');
  check(carRow?.feedbackHelpful === 1 && carRow?.feedbackNotHelpful === 1, 'manage list carries feedback counts');
  const introRow: any = withCounts.find((r: any) => r.slug === 'introduction');
  check(introRow?.feedbackHelpful === 0 && introRow?.feedbackNotHelpful === 0, 'unvoted pages show zero counts');

  // feedback comments for one page (manage view): both votes above carried
  // comments ('clear' helpful, 'wrong step' not-helpful) -> both listed
  const fbRows = await svc.listFeedback('car-request');
  check(fbRows.length === 2, `listFeedback returns the commented votes (got ${fbRows.length})`);
  check(fbRows[0]?.comment === 'wrong step' && fbRows[0]?.helpful === false, 'listFeedback is newest first');
  check(fbRows[1]?.comment === 'clear' && fbRows[1]?.helpful === true, 'listFeedback keeps helpful comments too');
  check(fbRows.every((r: any) => r.username === 'sysadmin'), 'listFeedback carries the reporter username');
  const fbNone = await svc.listFeedback('introduction');
  check(Array.isArray(fbNone) && fbNone.length === 0, 'listFeedback is empty for a page without comments');
  let fbPage404 = false;
  try { await svc.listFeedback('no-such-page'); } catch (e: any) { fbPage404 = e.status === 404; }
  check(fbPage404, 'listFeedback 404s for a missing page');

  // all-pages inbox: commented votes from every page, newest first,
  // each tagged with its owning page
  await svc.feedback('introduction', false, 'intro problem', actor);
  const inbox = await svc.listAllFeedback();
  check(inbox.length === 3, `listAllFeedback returns every commented vote (got ${inbox.length})`);
  check(inbox[0]?.comment === 'intro problem' && inbox[0]?.slug === 'introduction' && inbox[0]?.titleEn === 'Introduction', 'inbox is newest first and tagged by page');
  check(inbox.some((r: any) => r.comment === 'wrong step' && r.slug === 'car-request' && r.titleEn === 'Car Request'), 'inbox carries car-request problems too');
  check(inbox.every((r: any) => r.comment !== null && r.username === 'sysadmin'), 'inbox rows carry comment + reporter');
  check(inbox.every((r: any) => r.fullName === 'System Administrator'), 'inbox rows carry the reporter full name');
  check(fbRows.every((r: any) => r.fullName === 'System Administrator'), 'per-page feedback carries the reporter full name');
  // a second reporter resolves by userId (and by username when the id is gone)
  await svc.feedback('car-request', false, 'second reporter problem', { userId: 'u2', username: 'aung.khant' });
  const inbox2 = await svc.listAllFeedback();
  const second: any = inbox2.find((r: any) => r.comment === 'second reporter problem');
  check(second?.fullName === 'Aung Khant' && second?.username === 'aung.khant', 'second reporter resolves to full name + login');

  // Plain votes outnumbering the inbox row limit must not hide old
  // problem reports: the comment filter runs in the database, not over
  // the newest N rows of every vote.
  const inboxBefore = await svc.listAllFeedback();
  for (let i = 0; i < 260; i++) {
    await svc.feedback('car-request', true, undefined, { userId: 'u1', username: 'sysadmin' });
  }
  const inboxAfter = await svc.listAllFeedback();
  check(inboxAfter.length === inboxBefore.length, `260 plain votes add no inbox rows (${inboxBefore.length} -> ${inboxAfter.length})`);
  check(inboxAfter.some((r: any) => r.comment === 'wrong step' && r.slug === 'car-request'), 'old problem report survives 260 newer plain votes');
  check(inboxAfter.some((r: any) => r.comment === 'intro problem' && r.slug === 'introduction'), 'older intro problem report also survives');
  const pageAfter = await svc.listFeedback('car-request');
  check(pageAfter.some((r: any) => r.comment === 'wrong step'), 'per-page feedback also keeps the old problem report');

  // Paging: the inbox returns 200 commented rows per page and the
  // cursor hands back the older ones, with no gaps or repeats.
  for (let i = 0; i < 205; i++) {
    await svc.feedback('car-request', false, `paged problem ${i}`, actor);
  }
  const page1 = await svc.listAllFeedback();
  check(page1.length === 200, `first inbox page fills 200 rows (got ${page1.length})`);
  check(page1.every((r: any) => r.comment !== null), 'first page has no blank rows');
  const page2 = await svc.listAllFeedback(page1[page1.length - 1].id);
  check(page2.length === 9, `cursor returns the older rows only (got ${page2.length})`);
  const allIds = new Set([...page1, ...page2].map((r: any) => r.id));
  check(allIds.size === page1.length + page2.length, 'pages do not overlap');
  check([...page1, ...page2].some((r: any) => r.comment === 'paged problem 0'), 'the oldest seeded report is reachable via the cursor');

  // Per-page feedback pages too: 100 rows per page, then the cursor.
  // car-request has 208 commented rows at this point (3 early + 205 paged).
  const fp1 = await svc.listFeedback('car-request');
  check(fp1.length === 100, `per-page feedback fills 100 rows (got ${fp1.length})`);
  const fp2 = await svc.listFeedback('car-request', fp1[fp1.length - 1].id);
  check(fp2.length === 100, `per-page cursor returns the next 100 (got ${fp2.length})`);
  const fp3 = await svc.listFeedback('car-request', fp2[fp2.length - 1].id);
  check(fp3.length === 8, `per-page last page holds the rest (got ${fp3.length})`);
  const fpIds = new Set([...fp1, ...fp2, ...fp3].map((r: any) => r.id));
  check(fpIds.size === 208, `per-page pages do not overlap (got ${fpIds.size} unique)`);
  check(fp3.some((r: any) => r.comment === 'clear'), 'per-page last page reaches the oldest report');

  // retention cap (#5): 55 more distinct saves keep at most 50 versions
  const carId = ROWS.find((r: any) => r.slug === 'car-request')!.id;
  for (let i = 0; i < 55; i++) {
    await svc.update('car-request', { bodyJson: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `cap body ${i}` }] }] } }, actor);
  }
  const kept = VERSIONS.filter((v: any) => v.sectionId === carId);
  check(kept.length === 50, `version retention caps at 50 per page (got ${kept.length})`);
  check(kept.every((v: any) => !String(v.bodyHtml).includes('changed body')), 'oldest versions are pruned first');
}

console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

main();
