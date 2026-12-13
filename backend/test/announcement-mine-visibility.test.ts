/**
 * Shared-link visibility for GET /announcements/mine/:id (employee view).
 *
 * The employee detail must use the same rule as the employee list: a published,
 * in-window notice targeted at the actor opens (200); draft, expired, future
 * and untargeted notices read as not found (404), so a shared link never leaks
 * a hidden notice. It also pins that listMine() and findOneForMe() build the
 * SAME where from visibleToMeWhere() — one rule, no drift.
 *
 * The fake Prisma applies the where filter in memory, so each case is a real
 * visibility decision, not a stubbed answer. The controller is called direct;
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
  if (where.id && a.id !== where.id) return false;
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

function makeService(rows: any[]) {
  const prisma: any = {
    userRole: { findMany: async () => [{ role: { name: ROLE } }] },
    employee: { findFirst: async () => ({ departmentId: DEPT, branchId: BRANCH }) },
    announcement: {
      findFirst: async (args: any) => (prisma.__one = args, rows.find((a) => matches(a, args.where)) ?? null),
      findMany: async (args: any) => (prisma.__list = args, rows.filter((a) => matches(a, args.where))),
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

  await test('listMine uses the same where as findOneForMe (no drift)', async () => {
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
    const stripDates = (w: any) => JSON.parse(JSON.stringify(w, (k, v) => (k === 'lte' || k === 'gt') ? 'NOW' : v));
    assert.strictEqual(prisma.__one.where.id, 'vis');
    const oneWhere = { ...prisma.__one.where }; delete oneWhere.id;
    assert.deepStrictEqual(stripDates(prisma.__list.where), stripDates(oneWhere),
      'findOneForMe where = listMine where + id');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
