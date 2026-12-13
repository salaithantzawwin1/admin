/**
 * GET /announcements/mine pagination (employee list).
 *
 * The employee list used to hard-cap at the newest 50 notices, so an older
 * visible notice opened by its shared link but never appeared in the list.
 * listMine now pages like listAll: { items, total, page, pageSize }, default
 * 50, max 100, whole-table total, and every page reachable by ?page=&pageSize=.
 *
 * Two invariants are pinned here:
 *  1. Pages tile the full sorted list exactly once (page 1 + 2 + ... = all),
 *     including a notice ranked past 50, and pageSize clamps to [1, 100].
 *  2. The F8 order (pinned, then needs-ack, unread, read; newest in rank)
 *     holds ACROSS pages, not just inside one page: an old needs-ack notice
 *     ranks above newer read notices even when they sit on different pages.
 *
 * The fake Prisma honours the where filter and applies the F8 order + LIMIT/
 * OFFSET slice for the $queryRaw id page, so paging really happens 'in the DB'.
 * The controller is called direct; the guard only maps the actor.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/announcement-mine-pagination.test.ts
 */
const assert = require('assert');
const { AnnouncementsService } = require('../src/announcements/announcements.service');
const { AnnouncementsController } = require('../src/announcements/announcements.controller');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log('  ok ' + name); })
    .catch((e: unknown) => { failures.push(name + ': ' + (e instanceof Error ? e.message : String(e))); console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.message : e)); });
}

const ACTOR = { userId: 'u-1', username: 'aung' };
const ROLE = 'SYSADMIN';
const now = Date.now();
const HOUR = 3600_000;

function row(id: string, over: any = {}) {
  const n = Number(id.replace('ann-', '')) || 0;
  return {
    id, code: 'ANN-' + id, title: 'Notice ' + id, content: 'Body', category: 'GENERAL',
    priority: 'NORMAL', status: 'PUBLISHED', requiresAck: false, pinnedAt: null,
    publishAt: new Date(now - n * HOUR), endAt: null,
    targets: [{ targetType: 'EMPLOYEE', targetId: ACTOR.userId }],
    reads: [], createdBy: { fullName: 'Admin' }, attachments: [], ...over,
  };
}

function matchTarget(t: any, cond: any): boolean {
  if (t.targetType !== cond.targetType) return false;
  const want = cond.targetId;
  if (want && typeof want === 'object' && 'in' in want) return want.in.includes(t.targetId);
  if (!('targetId' in cond)) return true;
  return Array.isArray(want) ? want.includes(t.targetId) : t.targetId === want;
}
function matches(a: any, where: any): boolean {
  if (where.id) { const w = where.id; if (typeof w === 'string') { if (a.id !== w) return false; } else if (w.in && !w.in.includes(a.id)) return false; else if (w.not !== undefined && a.id === w.not) return false; }
  if (where.status && a.status !== where.status) return false;
  if (where.publishAt?.lte && !(a.publishAt <= where.publishAt.lte)) return false;
  if (where.OR && !where.OR.some((c: any) => {
    if ('endAt' in c) { if (c.endAt === null) return a.endAt === null; return a.endAt !== null && c.endAt.gt ? a.endAt > c.endAt.gt : false; }
    return false;
  })) return false;
  if (where.AND) for (const part of where.AND) {
    if (part.OR && !part.OR.some((c: any) => a.targets.some((t: any) => matchTarget(t, c.targets?.some ?? c)))) return false;
  }
  return true;
}


// Fake "database page" for listMine: the service now asks $queryRaw for the
// page ids in F8 order with LIMIT/OFFSET + COUNT(*) OVER (), then loads just
// that page by id. This fake applies the same visible where, the same F8
// order (pinned, needs-ack rank, newest) and the same slice in JS, keyed on
// the SQL template text, so a missing join or wrong slice fails honestly.
// The LIMIT/OFFSET numbers are the last two bound params of the raw call.

// Prisma.sql fragments arrive as objects; unwrap to the single string value.
function unwrap(v: any): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    if (v.length === 1 && typeof v[0] === 'string') return v[0];
    // Prisma flattens Prisma.sql fragments: values[] holds the bound values.
    const vals = (v as any).values;
    if (Array.isArray(vals) && vals.length === 1) return String(vals[0]);
    return '';
  }
  if (v && Array.isArray(v.values) && v.values.length) return String(v.values[0]);
  if (v && Array.isArray(v.strings)) return String(v.strings.join(''));
  return v == null ? '' : String(v);
}

function f8cmp(a: any, b: any): number {
  const pa = a.pinnedAt ? 0 : 1, pb = b.pinnedAt ? 0 : 1;
  if (pa !== pb) return pa - pb;
  if (pa === 0 && pb === 0) { const d = (b.pinnedAt?.getTime() ?? 0) - (a.pinnedAt?.getTime() ?? 0); if (d) return d; }
  const rank = (x: any) => (x.requiresAck && !x.reads?.length ? 0 : x.reads?.length ? 2 : 1);
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  const d = (b.publishAt?.getTime() ?? 0) - (a.publishAt?.getTime() ?? 0);
  if (d) return d;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}
function dbPage(rows: any[], where: any, take: number, skip: number) {
  const vis = rows.filter((a) => matches(a, where)).sort(f8cmp);
  const total = vis.length;
  return vis.slice(skip, skip + take).map((a) => ({ id: a.id, total }));
}

function makeService(rows: any[]) {
  const prisma: any = {
    userRole: { findMany: async () => [{ role: { name: ROLE } }] },
    employee: { findFirst: async () => ({ departmentId: 'd-1', branchId: 'b-1' }) },
    announcement: {
      findFirst: async (args: any) => rows.find((a) => matches(a, args.where)) ?? null,
      findMany: async (args: any) => {
        let out = rows.filter((a) => matches(a, args.where));
        out.sort((x, y) => (y.pinnedAt?.getTime() ?? 0) - (x.pinnedAt?.getTime() ?? 0) || y.publishAt - x.publishAt);
        if (typeof args.take === 'number') out = out.slice(args.skip ?? 0, (args.skip ?? 0) + args.take);
        return out;
      },
      count: async (args: any) => rows.filter((a) => matches(a, args.where)).length,
    },
    $queryRaw: async (strings: any, ...params: any[]) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings);

    // Nested Prisma.sql fragments arrive as one object param holding
    // .values[]; splice them so indexes below line up with the SQL order.
    const flat: any[] = [];
    for (const pv of params) {
      if (pv && typeof pv === 'object' && !Array.isArray(pv) && !(pv instanceof Date) && Array.isArray(pv.values)) flat.push(...pv.values);
      else flat.push(pv);
    }
    params = flat;
      const p = params;
      if (/LIMIT\s+\?\s+OFFSET\s+\?/.test(sql)) {
        const take = p[p.length - 2], skip = p[p.length - 1];
        const where = { status: 'PUBLISHED', publishAt: { lte: p[1] }, OR: [{ endAt: null }, { endAt: { gt: p[1] } }], AND: [{ OR: [{ targets: { some: { targetType: 'ALL' } } }, { targets: { some: { targetType: 'EMPLOYEE', targetId: p[3] } } }, { targets: { some: { targetType: 'ROLE', targetId: { in: p[4] } } } }, ...(unwrap(p[5] ?? '') ? [{ targets: { some: { targetType: 'DEPARTMENT', targetId: unwrap(p[5] ?? '') } } }] : []), ...(unwrap(p[6] ?? '') ? [{ targets: { some: { targetType: 'BRANCH', targetId: unwrap(p[6] ?? '') } } }] : [])] }] };
        return dbPage(rows, where, take, skip).map((r: any) => ({ id: r.id }));
      }
      assert.ok(sql.includes('COUNT(*)'), 'count query must count the visible set: ' + sql.slice(0, 120));
      const where = { status: 'PUBLISHED', publishAt: { lte: p[0] }, OR: [{ endAt: null }, { endAt: { gt: p[0] } }], AND: [{ OR: [{ targets: { some: { targetType: 'ALL' } } }, { targets: { some: { targetType: 'EMPLOYEE', targetId: p[2] } } }, { targets: { some: { targetType: 'ROLE', targetId: { in: p[3] } } } }, ...(unwrap(p[4] ?? '') ? [{ targets: { some: { targetType: 'DEPARTMENT', targetId: unwrap(p[4] ?? '') } } }] : []), ...(unwrap(p[5] ?? '') ? [{ targets: { some: { targetType: 'BRANCH', targetId: unwrap(p[5] ?? '') } } }] : [])] }] };
      return [{ total: rows.filter((a: any) => matches(a, where)).length }];
    },
  };
  const svc: any = new AnnouncementsService(prisma, {} as any, {} as any, {} as any, {} as any);
  return { svc, prisma };
}

const req = { user: { id: ACTOR.userId, username: ACTOR.username } };

function fiftyFive() {
  const rows: any[] = [];
  for (let i = 1; i <= 55; i++) rows.push(row('ann-' + i));
  return rows;
}

async function main() {
  console.log('announcement mine pagination');

  await test('envelope: default page is 1 x 50 with the whole-table total', async () => {
    const { svc } = makeService(fiftyFive());
    const r = await svc.listMine(ACTOR);
    assert.strictEqual(r.page, 1);
    assert.strictEqual(r.pageSize, 50);
    assert.strictEqual(r.total, 55, 'total counts every visible notice, not one page');
    assert.strictEqual(r.items.length, 50);
  });

  await test('pages tile the list exactly once, incl. the notice past 50', async () => {
    const { svc } = makeService(fiftyFive());
    const seen: string[] = [];
    for (let p = 1; p <= 3; p++) {
      const r = await svc.listMine(ACTOR, p, 50);
      assert.strictEqual(r.page, p);
      assert.strictEqual(r.total, 55);
      seen.push(...r.items.map((a: any) => a.id));
    }
    assert.strictEqual(seen.length, 55);
    assert.strictEqual(new Set(seen).size, 55, 'no duplicates, none skipped');
    assert.ok(seen.includes('ann-51'), 'ann-51 reachable on page 2');
    const beyond = await svc.listMine(ACTOR, 99, 50);
    assert.strictEqual(beyond.items.length, 0, 'page past the end is empty, not an error');
    assert.strictEqual(beyond.total, 55);
  });

  await test('small pageSize walks older-to-newest without gaps', async () => {
    const { svc } = makeService(fiftyFive());
    const p1 = await svc.listMine(ACTOR, 1, 20);
    const p2 = await svc.listMine(ACTOR, 2, 20);
    const p3 = await svc.listMine(ACTOR, 3, 20);
    assert.deepStrictEqual([p1.items.length, p2.items.length, p3.items.length], [20, 20, 15]);
    assert.strictEqual(p3.items[p3.items.length - 1].id, 'ann-55', 'oldest notice is last');
  });

  await test('pageSize clamps to 100 max and 1 min; bad page falls back to 1', async () => {
    const { svc } = makeService(fiftyFive());
    assert.strictEqual((await svc.listMine(ACTOR, 1, 500)).pageSize, 100);
    assert.strictEqual((await svc.listMine(ACTOR, 1, 0)).pageSize, 50, '0 falls back to default 50');
    assert.strictEqual((await svc.listMine(ACTOR, 0, 10)).page, 1);
    assert.strictEqual((await svc.listMine(ACTOR, -3, 10)).page, 1);
    assert.strictEqual((await svc.listMine(ACTOR, NaN, NaN)).page, 1);
  });

  await test('F8 order holds ACROSS pages: old needs-ack outranks newer read on another page', async () => {
    const rows: any[] = [];
    // 30 newer read notices fill page 1 under the old DB order...
    for (let i = 1; i <= 30; i++) rows.push(row('ann-' + i, { reads: [{ readAt: new Date(now - i * HOUR), ackAt: null }] }));
    // ...but the oldest notice still needs an ack, so F8 puts it first overall.
    rows.push(row('ann-99', { requiresAck: true, publishAt: new Date(now - 99 * HOUR) }));
    const { svc } = makeService(rows);
    const p1 = await svc.listMine(ACTOR, 1, 10);
    assert.strictEqual(p1.items[0].id, 'ann-99', 'needs-ack first even on page 1 of 10');
    const all: string[] = [];
    for (let p = 1; p <= 4; p++) all.push(...(await svc.listMine(ACTOR, p, 10)).items.map((a: any) => a.id));
    assert.strictEqual(all[0], 'ann-99');
    assert.strictEqual(all[all.length - 1], 'ann-30', 'read notices keep newest-first after it');
  });

  await test('controller: ?page=&pageSize= reach the service; defaults page 1 size 50', async () => {
    const { svc } = makeService(fiftyFive());
    const c = new AnnouncementsController(svc);
    const dflt: any = await c.listMine(req);
    assert.strictEqual(dflt.page, 1); assert.strictEqual(dflt.pageSize, 50); assert.strictEqual(dflt.total, 55);
    const p2: any = await c.listMine(req, '2', '10');
    assert.strictEqual(p2.page, 2); assert.strictEqual(p2.pageSize, 10); assert.strictEqual(p2.items.length, 10);
    assert.strictEqual(p2.items[0].id, 'ann-11', 'newest-first walk from the top');
  });

  await test('hidden notices stay out of every page and the total', async () => {
    const rows = [
      ...fiftyFive(),
      row('ann-draft', { status: 'DRAFT' }),
      row('ann-future', { publishAt: new Date(now + HOUR) }),
      row('ann-gone', { endAt: new Date(now - HOUR) }),
      row('ann-other', { targets: [{ targetType: 'EMPLOYEE', targetId: 'u-9' }] }),
    ];
    const { svc } = makeService(rows);
    const r = await svc.listMine(ACTOR, 1, 100);
    assert.strictEqual(r.total, 55);
    assert.ok(!r.items.some((a: any) => ['ann-draft', 'ann-future', 'ann-gone', 'ann-other'].includes(a.id)));
  });

  console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
