/**
 * User Manual service (Phase 1) — TOC tree, page lookup, search.
 *
 * Mock Prisma only; the REAL ManualService runs. Covers the rules that are
 * easy to break later: drafts never leak, a published child of a draft parent
 * is promoted instead of vanishing, reading order drives prev/next, and search
 * never matches (or shows) raw HTML.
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

const ROWS: any[] = [
  {
    id: 'c1', slug: 'introduction', parentId: null, titleEn: 'Introduction', titleMm: 'နိဒါန်း',
    bodyHtml: '<p>AMS သည် စီမံခန့်ခွဲရေး စနစ် ဖြစ်သည်။</p>', order: 1, status: 'PUBLISHED',
    keywords: 'intro', updatedAt: new Date('2026-12-11T03:00:00Z'), updatedByName: 'sysadmin',
  },
  {
    id: 'c2', slug: 'car-request', parentId: null, titleEn: 'Car Request', titleMm: 'ကားတောင်းခံခြင်း',
    bodyHtml: '<p>ကား တောင်းခံရန် လမ်းညွှန်။</p>', order: 2, status: 'PUBLISHED',
    keywords: 'vehicle', updatedAt: new Date('2026-12-11T03:00:00Z'), updatedByName: null,
  },
  {
    id: 'c2a', slug: 'car-request-telegram', parentId: 'c2', titleEn: 'From Telegram', titleMm: null,
    bodyHtml: '<p>Chat တွင် <b>/car</b> ရိုက်ပါ။</p>', order: 1, status: 'PUBLISHED',
    keywords: null, updatedAt: new Date('2026-12-11T03:00:00Z'), updatedByName: null,
  },
  {
    id: 'c2b', slug: 'car-request-web', parentId: 'c2', titleEn: 'From the Web', titleMm: null,
    bodyHtml: '<p>Sidebar → Car Requests.</p>', order: 2, status: 'PUBLISHED',
    keywords: null, updatedAt: new Date('2026-12-11T03:00:00Z'), updatedByName: null,
  },
  {
    id: 'c3', slug: 'draft-chapter', parentId: null, titleEn: 'Draft chapter', titleMm: null,
    bodyHtml: '<p>not published</p>', order: 3, status: 'DRAFT', keywords: null,
    updatedAt: new Date(), updatedByName: null,
  },
  {
    id: 'c3a', slug: 'draft-chapter-child', parentId: 'c3', titleEn: 'Published child of a draft', titleMm: null,
    bodyHtml: '<p>still visible</p>', order: 1, status: 'PUBLISHED', keywords: null,
    updatedAt: new Date(), updatedByName: null,
  },
];

function matches(row: any, where: any): boolean {
  if (where.status && row.status !== where.status) return false;
  if (where.parentId !== undefined && row.parentId !== where.parentId) return false;
  if (where.id?.in && !where.id.in.includes(row.id)) return false;
  if (where.OR) {
    return where.OR.some((clause: any) => {
      const [key, cond] = Object.entries(clause)[0] as [string, any];
      const value = String(row[key] ?? '').toLowerCase();
      return value.includes(String(cond.contains).toLowerCase());
    });
  }
  return true;
}

const prisma: any = {
  manualSection: {
    findMany: async ({ where = {}, select, orderBy }: any = {}) => {
      let rows = ROWS.filter((r) => matches(r, where));
      const order = Array.isArray(orderBy) ? orderBy[0] : orderBy;
      if (order?.order) rows = [...rows].sort((a, b) => a.order - b.order || a.titleEn.localeCompare(b.titleEn));
      return rows.map((r) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : r));
    },
    findFirst: async ({ where }: any) => ROWS.find((r) => r.slug === where.slug && r.status === where.status) ?? null,
    findUnique: async ({ where }: any) =>
      ROWS.find((r) => (where.id ? r.id === where.id : r.slug === where.slug)) ?? null,
    update: async ({ where, data }: any) => {
      const row = ROWS.find((r) => r.slug === where.slug)!;
      Object.assign(row, data, { updatedAt: new Date() });
      return row;
    },
  },
};

const audit: any = { log: async (entry: any) => { logged.push(entry); return {}; } };
const logged: any[] = [];

const ManualServiceMod = require('../src/manual/manual.service');
const svc: any = new ManualServiceMod.ManualService(prisma, audit);

async function main() {
  // 1. TOC: chapters with nested children, drafts excluded
  const toc = await svc.tableOfContents();
  check(toc.length === 3, `TOC has 3 top-level entries (got ${toc.length})`);
  check(!toc.some((t: any) => t.slug === 'draft-chapter'), 'the DRAFT chapter is not in the TOC');
  check(toc.some((t: any) => t.slug === 'draft-chapter-child'), 'its published child is promoted to the top level instead of vanishing');
  const car = toc.find((t: any) => t.slug === 'car-request');
  check(car?.children.length === 2, 'chapter nests its two sub-sections');
  check(car?.children[0]?.slug === 'car-request-telegram', 'sub-sections keep their order');
  check(toc.every((t: any) => !('bodyHtml' in t)), 'TOC rows carry no body (list stays small)');

  // 2. one page + chapter + prev/next in reading order
  const page = await svc.bySlug('car-request-telegram');
  check(page.section.titleEn === 'From Telegram', 'page resolves by slug');
  check(page.chapter?.slug === 'car-request', 'page reports its chapter');
  check(page.prev?.slug === 'car-request', 'prev = the chapter page before it');
  check(page.next?.slug === 'car-request-web', 'next = the following sub-section');

  const first = await svc.bySlug('introduction');
  check(first.prev === null, 'first page has no prev');
  const lastPage = await svc.bySlug('car-request-web');
  check(lastPage.next === null, 'the last page has no next link');

  // 3. drafts are unreachable
  let notFound = false;
  try {
    await svc.bySlug('draft-chapter');
  } catch (e) {
    notFound = (e as any).status === 404 || /not found/i.test((e as Error).message);
  }
  check(notFound, 'a DRAFT slug returns 404');

  // 4. search
  const hits = await svc.search('/car');
  check(hits.some((h: any) => h.slug === 'car-request-telegram'), 'search finds a term inside the body');
  const hit = hits.find((h: any) => h.slug === 'car-request-telegram');
  check(typeof hit?.snippet === 'string' && !/[<>]/.test(hit.snippet.replace('&lt;', '')), 'snippet is plain text, not HTML');
  check(hit?.chapter === 'Car Request', 'hit names its chapter');
  check((await svc.search('/')).length === 0, 'query under 2 characters returns nothing');
  check((await svc.search('ကား')).some((h: any) => h.slug === 'car-request'), 'Burmese text is searchable');
  check((await svc.search('VEHICLE')).length === 1, 'keywords match, case-insensitive');
  check((await svc.search('nothing-matches-this')).length === 0, 'no matches → empty result');
  check((await svc.search('not published')).length === 0, 'search never returns a DRAFT row');

  // 5. update: permission is checked at the controller; here the write is sanitized
  const res = await svc.update('car-request', { bodyHtml: '<p>ok</p><script>alert(1)</script>' }, { userId: 'u1', username: 'sysadmin' });
  const row = ROWS.find((r) => r.slug === 'car-request')!;
  check(res.ok === true, 'update returns ok');
  check(!row.bodyHtml.includes('<script'), 'script tag stripped before storage');
  check(row.updatedByName === 'sysadmin', 'editor name recorded');
  check(logged.some((l) => l.action === 'MANUAL_SECTION_UPDATED'), 'an audit entry is written');

  console.log(`\n${checks} checks, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exitCode = 1;
  }
}

main();
