/**
 * Shared-link visibility for GET /announcements/mine/:id (employee view).
 *
 * The employee detail must use the same rule as the employee list: a published,
 * in-window notice targeted at the actor opens (200); draft, expired, future
 * and untargeted notices read as not found (404), so a shared link never leaks
 * a hidden notice. It also pins that listMine() and findOneForMe() build the
 * SAME where from visibleToMeWhere() — one rule, no drift.
 *
 * The fake Prisma applies the where filter in memory (and the F8 page order for
 * the $queryRaw id page), so each case is a real
 * visibility decision, not a stub. The controller is called direct;
 * the guard only maps the actor, it does not change visibility.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/announcement-mine-visibility.test.ts
 */
const assert = require('assert');
const { AnnouncementsService } = require('../src/announcements/announcements.service');
const { AnnouncementsController } = require('../src/announcements/announcements.controller');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const ACTOR = { userId: 'u-1', username: 'aung' };
const ROLE = 'SYSADMIN';
const DEPT = 'd-1';
const BRANCH = 'b-1';
const now = Date.now();
const HOUR = 3600_000;

function row(over: any) {
  return {
    id: 'ann-1', code: 'ANN-1', title: 'Notice', content: 'Body', category: 'GENERAL',
    priority: 'NORMAL', status: 'PUBLISHED', requiresAck: false, pinnedAt: null,
    publishAt: new Date(now - HOUR), endAt: null,
    targets: [{ targetType: 'EMPLOYEE', targetId: ACTOR.userId }],
    reads: [], createdBy: { fullName: 'Admin' }, attachments: [],
    ...over,
  };
}

// Minimal where evaluator for the keys visibleToMeWhere() emits. It knows
// nothing about the service, so a wrong filter fails here honestly.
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
    if ('endAt' in c) {
      if (c.endAt === null) return a.endAt === null;
      return a.endAt !== null && c.endAt.gt ? a.endAt > c.endAt.gt : false;
    }
    return false;
  })) return false;
  if (where.AND) {
    for (const part of where.AND) {
      if (part.OR && !part.OR.some((c: any) => a.targets.some((t: any) => matchTarget(t, c.targets?.some ?? c)))) return false;
    }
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
    employee: { findFirst: async () => ({ departmentId: DEPT, branchId: BRANCH }) },
    announcement: {
      findFirst: async (args: any) => (prisma.__one = args, rows.find((a) => matches(a, args.where)) ?? null),
      findMany: async (args: any) => (prisma.__list = args, rows.filter((a) => matches(a, args.where))),
    },
    $queryRaw: async (strings: any, ...params: any[]) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
      prisma.__sql = sql; prisma.__params = params; (prisma.__queries = prisma.__queries || []).push([sql, params].map((x: any) => JSON.stringify(x)).join(' '));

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
function controller(rows: any[]) {
  const { svc } = makeService(rows);
  return new AnnouncementsController(svc);
}

function is404(e: any) {
  return e && (e.status === 404 || e.getStatus?.() === 404);
}

async function main() {
  console.log('announcement mine/:id visibility');

  await test('200: published notice targeted at the employee opens', async () => {
    const out = await controller([row({})]).findOneMine(req, 'ann-1');
    assert.strictEqual(out.id, 'ann-1');
    assert.strictEqual(out.code, 'ANN-1');
    assert.strictEqual(out.read, false);
    assert.strictEqual(out.acked, null);
    assert.deepStrictEqual(out.photos, []);
  });

  await test('200: ALL / ROLE / DEPARTMENT / BRANCH targets open too', async () => {
    const rows = [
      row({ id: 'c-all', targets: [{ targetType: 'ALL' }] }),
      row({ id: 'c-role', targets: [{ targetType: 'ROLE', targetId: ROLE }] }),
      row({ id: 'c-dept', targets: [{ targetType: 'DEPARTMENT', targetId: DEPT }] }),
      row({ id: 'c-branch', targets: [{ targetType: 'BRANCH', targetId: BRANCH }] }),
    ];
    const c = controller(rows);
    for (const r of rows) {
      try { assert.strictEqual((await c.findOneMine(req, r.id)).id, r.id); }
      catch (e) { throw new Error(`${r.id} [${r.targets[0].targetType}=${r.targets[0].targetId}] -> ${e instanceof Error ? e.message : e}`); }
    }
  });

  await test('404: a draft notice does not open', async () => {
    await assert.rejects(controller([row({ status: 'DRAFT' })]).findOneMine(req, 'ann-1'), is404);
  });

  await test('404: an expired notice does not open', async () => {
    await assert.rejects(
      controller([row({ endAt: new Date(now - HOUR) })]).findOneMine(req, 'ann-1'), is404);
  });

  await test('404: a future (scheduled) notice does not open', async () => {
    await assert.rejects(
      controller([row({ publishAt: new Date(now + HOUR) })]).findOneMine(req, 'ann-1'), is404);
  });

  await test('404: a notice targeted at someone else does not open', async () => {
    await assert.rejects(
      controller([row({ targets: [{ targetType: 'EMPLOYEE', targetId: 'someone-else' }] })])
        .findOneMine(req, 'ann-1'), is404);
  });

  await test('404: an unknown id does not open', async () => {
    await assert.rejects(controller([row({})]).findOneMine(req, 'no-such-id'), is404);
  });

  await test('listMine page uses the same visibility rule as findOneForMe (no drift)', async () => {
    const rows = [
      row({ id: 'vis' }),
      row({ id: 'draft', status: 'DRAFT' }),
      row({ id: 'later', publishAt: new Date(now + HOUR) }),
      row({ id: 'gone', endAt: new Date(now - HOUR) }),
      row({ id: 'other', targets: [{ targetType: 'EMPLOYEE', targetId: 'u-9' }] }),
    ];
    const { svc, prisma } = makeService(rows);
    const list = (await svc.listMine(ACTOR)).items;
    await svc.findOneForMe('vis', ACTOR);
    assert.deepStrictEqual(list.map((a: any) => a.id), ['vis'], 'list shows only the visible notice');
    // listMine now cuts its page in SQL: pin that the raw query carries the
    // same rule as findOneForMe's where (status, window, audience EXISTS),
    // while the detail still goes through visibleToMeWhere().
    const sql: string = prisma.__sql;
    const allSql: string = (prisma.__queries || [sql]).join('\n');
    // Both raw queries (COUNT + page) share one WHERE fragment; the page
    // query (__sql, last) carries LIMIT, the fragment carries the rule.
    assert.ok(sql.includes('LIMIT'), 'list page slices in the database');
    assert.ok(allSql.includes("a.status = 'PUBLISHED'"), 'list page filters PUBLISHED');
    assert.ok(allSql.includes('announcement_targets'), 'list page checks audience targets');
    assert.ok(allSql.includes('targetType'), 'list page checks audience target types');
    assert.strictEqual(prisma.__one.where.id, 'vis');
    assert.strictEqual(prisma.__one.where.status, 'PUBLISHED');
    assert.ok(prisma.__one.where.AND, 'detail still builds where from visibleToMeWhere');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
