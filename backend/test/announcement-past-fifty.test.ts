/**
 * A visible notice past the listMine cap (take 50) must still pass the
 * single-notice checks: markRead, ack, and the Telegram ack guard.
 *
 * Old behaviour: markRead/ack searched listMine() (capped at 50) for the id,
 * and Telegram isTargeted() did the same, so any targeted notice ranked
 * past 50 was not visible even though the shared link opened it fine.
 * The fix routes all three through findOneForMe(id, actor), which has no cap.
 *
 * The fake Prisma honours the where filter AND the take cap, so the 51st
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
  if (where.id && a.id !== where.id) return false;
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
        if (typeof args.take === 'number') out = out.slice(0, args.take);
        return out;
      },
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
