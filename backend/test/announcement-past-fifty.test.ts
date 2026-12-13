/**
 * A visible notice past the listMine cap (take 50) must still pass the
 * single-notice checks: markRead, ack, and the Telegram ack guard.
 *
 * Old behaviour: markRead/ack searched listMine() (capped at 50) for the id,
 * and Telegram isTargeted() did the same, so any targeted notice ranked
 * past 50 was not visible even though the shared link opened it fine.
 * The fix routes all three through findOneForMe(id, actor), which has no cap.
 *
 * The fake Prisma honours the where filter and applies the F8 LIMIT/OFFSET
 * slice for the $queryRaw id page, so the 51st
 * row is genuinely absent from findMany but present via findFirst. If the
 * service reverts to listMine, the past-fifty tests fail honestly.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/announcement-past-fifty.test.ts
 */
const assert = require('assert');
const { AnnouncementsService } = require('../src/announcements/announcements.service');
const { TelegramService } = require('../src/telegram/telegram.service');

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
    priority: 'NORMAL', status: 'PUBLISHED', requiresAck: true, pinnedAt: null,
    // ann-1 is newest and ann-51 is oldest, so the take-50 cap drops ann-51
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
  const reads: any[] = [];
  const prisma: any = {
    userRole: { findMany: async () => [{ role: { name: ROLE } }] },
    employee: { findFirst: async () => ({ departmentId: 'd-1', branchId: 'b-1' }) },
    announcement: {
      findFirst: async (args: any) => rows.find((a) => matches(a, args.where)) ?? null,
      findMany: async (args: any) => {
        let out = rows.filter((a) => matches(a, args.where));
        out.sort((x, y) => y.publishAt - x.publishAt);
        if (typeof args.take === 'number') out = out.slice(args.skip ?? 0, (args.skip ?? 0) + args.take);
        return out;
      },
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
    announcementRead: {
      upsert: async (args: any) => {
        const w = args.where.announcementId_userId;
        const hit = reads.find((r) => r.announcementId === w.announcementId && r.userId === w.userId);
        if (hit) { if (args.update.ackAt) hit.ackAt = args.update.ackAt; }
        else reads.push({ announcementId: w.announcementId, userId: w.userId, readAt: new Date(), ackAt: args.create.ackAt ?? null });
        return hit ?? reads[reads.length - 1];
      },
    },
  };
  const audit: any = { log: async () => undefined };
  const svc: any = new AnnouncementsService(prisma, {} as any, {} as any, audit, {} as any);
  return { svc, prisma, reads };
}

function fiftyOne() {
  const rows: any[] = [];
  for (let i = 1; i <= 51; i++) rows.push(row('ann-' + i));
  return rows;
}

function is404(e: any) { return e && (e.status === 404 || e.getStatus?.() === 404); }
function isForbidden(e: any) { return e && (e.status === 403 || e.getStatus?.() === 403); }

async function main() {
  console.log('announcement past-fifty (markRead / ack / telegram guard)');

  await test('setup: first mine page holds 50, ann-51 is on page 2, findOneForMe opens it', async () => {
    const { svc } = makeService(fiftyOne());
    const page1 = await svc.listMine(ACTOR);
    assert.strictEqual(page1.items.length, 50, 'default page size 50');
    assert.strictEqual(page1.total, 51);
    assert.ok(!page1.items.some((a: any) => a.id === 'ann-51'), 'ann-51 absent from page 1');
    const page2 = await svc.listMine(ACTOR, 2, 50);
    assert.deepStrictEqual(page2.items.map((a: any) => a.id), ['ann-51'], 'ann-51 reached on page 2');
    assert.strictEqual((await svc.findOneForMe('ann-51', ACTOR)).id, 'ann-51');
  });

  await test('markRead: a visible notice past the first 50 passes', async () => {
    const { svc, reads } = makeService(fiftyOne());
    assert.deepStrictEqual(await svc.markRead('ann-51', ACTOR), { success: true });
    assert.strictEqual(reads.length, 1);
    assert.strictEqual(reads[0].announcementId, 'ann-51');
  });

  await test('ack: a visible notice past the first 50 passes', async () => {
    const { svc, reads } = makeService(fiftyOne());
    assert.deepStrictEqual(await svc.ack('ann-51', ACTOR), { success: true });
    assert.ok(reads[0].ackAt, 'ack stamped');
  });

  await test('telegram guard: isTargeted is true past the first 50, false when untargeted', async () => {
    const { svc } = makeService(fiftyOne());
    const tg: any = new TelegramService({} as any, {} as any, {} as any);
    tg.announcementsRef = svc;
    assert.strictEqual(await tg.isTargeted('ann-51', ACTOR.userId), true, 'past-fifty targeted passes');
    assert.strictEqual(await tg.isTargeted('ann-999', ACTOR.userId), false, 'unknown id fails');
    const other = makeService([row('ann-x', { targets: [{ targetType: 'EMPLOYEE', targetId: 'u-9' }] })]).svc;
    const tg2: any = new TelegramService({} as any, {} as any, {} as any);
    tg2.announcementsRef = other;
    assert.strictEqual(await tg2.isTargeted('ann-x', ACTOR.userId), false, 'untargeted fails');
  });

  await test('hidden notices still fail: draft/untargeted markRead and ack reject, no read row written', async () => {
    const rows = [row('ann-draft', { status: 'DRAFT' }), row('ann-other', { targets: [{ targetType: 'EMPLOYEE', targetId: 'u-9' }] })];
    const { svc, reads } = makeService(rows);
    await assert.rejects(svc.markRead('ann-draft', ACTOR), (e: any) => is404(e) || isForbidden(e));
    await assert.rejects(svc.ack('ann-other', ACTOR), (e: any) => is404(e) || isForbidden(e));
    assert.strictEqual(reads.length, 0, 'no read/ack row for hidden notices');
  });

  await test('ack still requires requiresAck (normal notice opens but ack is refused)', async () => {
    const { svc, reads } = makeService([row('ann-1', { requiresAck: false })]);
    await assert.rejects(svc.ack('ann-1', ACTOR), /does not require acknowledgement/);
    assert.strictEqual(reads.length, 0);
  });

  console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
