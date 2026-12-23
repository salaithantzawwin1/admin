/**
 * Joins list pagination (test env only — the old hard take:100 hid row 101+).
 *
 * This suite runs the REAL `TelegramService.listJoins()` against an in-memory
 * Prisma that obeys the same query shapes (where / orderBy / skip / take /
 * count), so the rules themselves are under test:
 *
 *  - pages 1..n together hold every row, newest first, with no overlap/gap;
 *  - `total` counts the whole filtered set, not the page ("Showing 50 of 253");
 *  - page / pageSize are clamped and a junk page falls back to 1;
 *  - the server search (q) matches display name, @username, chat id AND the
 *    live bound user/driver name — and shapes both the page and the total;
 *  - the bound enrichment still rides on every row.
 *
 * `refreshJoinProfile` is stubbed to a no-op in this suite (every generated row
 * already carries a name + username, so the budget path is never hit anyway).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-joins-list.test.ts
 */
const assert = require('assert');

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

const { TelegramService } = require('../src/telegram/telegram.service');

const realFetch = global.fetch;
let getChatCalls = 0;
global.fetch = (async (url: any) => {
  if (String(url).includes('/getChat')) {
    getChatCalls += 1;
    return { ok: true, status: 200, json: async () => ({ ok: true, result: null }) };
  }
  return realFetch(url);
}) as any;

const HOUR = 3_600_000;
/** 11 Dec 2026 09:00 UTC — every generated row steps back from here. */
const BASE = Date.UTC(2026, 11, 11, 9, 0, 0);

function matchWhere(row: any, where: any): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries<any>(where)) {
    if (k === 'OR') {
      if (!(cond as any[]).some((c) => matchWhere(row, c))) return false;
      continue;
    }
    if (k === 'AND') {
      if (!(cond as any[]).every((c) => matchWhere(row, c))) return false;
      continue;
    }
    const val = row[k];
    if (cond && typeof cond === 'object') {
      if ('contains' in cond) {
        if (val == null) return false;
        const hay = String(val);
        const needle = String(cond.contains);
        if (cond.mode === 'insensitive' ? !hay.toLowerCase().includes(needle.toLowerCase()) : !hay.includes(needle)) return false;
      } else if ('in' in cond) {
        if (!cond.in.includes(val)) return false;
      } else if ('not' in cond) {
        if (cond.not === null ? val == null : val === cond.not) return false;
      } else if (val !== cond) return false;
    } else if (val !== cond) return false;
  }
  return true;
}

function applyOrder(rows: any[], orderBy: any): any[] {
  const keys = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((o) => Object.entries(o));
  return [...rows].sort((a, b) => {
    for (const [field, dir] of keys) {
      const av = a[field];
      const bv = b[field];
      const cmp = av < bv ? -1 : av > bv ? 1 : 0;
      if (cmp !== 0) return dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
}

function makePrisma(joins: any[], users: any[], drivers: any[]) {
  return {
    telegramJoinRequest: {
      findMany: async (args: any = {}) => {
        let rows = joins.filter((j) => matchWhere(j, args.where));
        rows = applyOrder(rows, args.orderBy ?? { createdAt: 'desc' });
        if (args.skip) rows = rows.slice(args.skip);
        if (args.take != null) rows = rows.slice(0, args.take);
        return rows;
      },
      count: async (args: any = {}) => joins.filter((j) => matchWhere(j, args.where)).length,
    },
    user: {
      findMany: async (args: any = {}) => users.filter((u) => matchWhere(u, args.where)),
    },
    driver: {
      findMany: async (args: any = {}) => drivers.filter((d) => matchWhere(d, args.where)),
    },
    systemSetting: {
      findMany: async () => [
        { key: 'telegram.bot_token', value: 'TESTTOKEN' },
        { key: 'telegram.enabled', value: 'true' },
      ],
    },
  };
}

function genJoins(n: number) {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const status = i % 10 === 0 ? 'REJECTED' : i % 3 === 0 ? 'PENDING' : 'APPROVED';
    out.push({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      chatId: `900000000${1000 + i}`,
      tgUsername: `user${i}`,
      displayName: `Joiner ${i}`,
      status,
      boundUserId: status === 'APPROVED' && i % 2 === 0 ? `u-${i}` : null,
      boundDriverId: status === 'APPROVED' && i % 2 === 1 ? `d-${i}` : null,
      decidedById: null,
      decidedAt: null,
      createdAt: new Date(BASE - i * HOUR),
      updatedAt: new Date(BASE - i * HOUR),
    });
  }
  return out;
}

function genPeople(joins: any[]) {
  const users: any[] = [];
  const drivers: any[] = [];
  for (const j of joins) {
    if (j.boundUserId) {
      users.push({
        id: j.boundUserId,
        username: `sys${j.chatId.slice(-4)}`,
        fullName: `Bound User ${j.chatId.slice(-4)}`,
        telegramChatId: j.chatId,
        telegramUsername: j.tgUsername,
      });
    }
    if (j.boundDriverId) {
      drivers.push({
        id: j.boundDriverId,
        name: `Bound Driver ${j.chatId.slice(-4)}`,
        telegramChatId: j.chatId,
        telegramUsername: j.tgUsername,
      });
    }
  }
  return { users, drivers };
}

function makeService(joins: any[], users: any[], drivers: any[]) {
  const svc: any = Object.create(TelegramService.prototype);
  svc.prisma = makePrisma(joins, users, drivers);
  svc.invalidateConfig();
  return svc;
}

const JOINS = genJoins(253);
const { users: USERS, drivers: DRIVERS } = genPeople(JOINS);
const svc = makeService(JOINS, USERS, DRIVERS);
const expectedPending = JOINS.filter((j) => j.status === 'PENDING').length;

(async () => {
  await test('pages hold every row exactly once, newest first, past the old 100 cap', async () => {
    const seen: string[] = [];
    for (let page = 1; page <= 6; page++) {
      const r = await svc.listJoins('ALL', { page, pageSize: 50 });
      assert.strictEqual(r.total, 253, `page ${page} total`);
      assert.strictEqual(r.page, page);
      assert.strictEqual(r.pageSize, 50);
      seen.push(...r.rows.map((x: any) => x.id));
    }
    assert.strictEqual(seen.length, 253);
    assert.strictEqual(new Set(seen).size, 253, 'no row repeats across pages');
    const sorted = [...JOINS].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    assert.deepStrictEqual(seen, sorted.map((j) => j.id));
    assert.strictEqual(seen[100], sorted[100].id, 'row 101 is reachable (was hidden by take:100)');
  });

  await test('status filter shapes the page AND the total', async () => {
    const r = await svc.listJoins('PENDING', { page: 1, pageSize: 50 });
    assert.strictEqual(r.total, expectedPending);
    assert.ok(r.rows.every((x: any) => x.status === 'PENDING'));
    const last = await svc.listJoins('PENDING', { page: 99, pageSize: 50 });
    assert.strictEqual(last.rows.length, 0);
    assert.strictEqual(last.total, expectedPending, 'total stays the full filtered count');
  });

  await test('junk page/pageSize are clamped', async () => {
    const r: any = await svc.listJoins('ALL', { page: 0, pageSize: 0 });
    assert.strictEqual(r.page, 1);
    assert.strictEqual(r.pageSize, 50, 'pageSize 0 falls back to 50');
    const big: any = await svc.listJoins('ALL', { page: -3, pageSize: 9999 });
    assert.strictEqual(big.page, 1);
    assert.strictEqual(big.pageSize, 200, 'pageSize capped at 200');
    assert.strictEqual(big.rows.length, 200);
  });

  await test('search matches display name, @username and chat id (case-insensitive)', async () => {
    const byName = await svc.listJoins('ALL', { q: 'joiner 7', pageSize: 200 });
    assert.ok(byName.rows.length >= 1 && byName.rows.every((x: any) => x.displayName.toLowerCase().includes('joiner 7')));
    const byUser = await svc.listJoins('ALL', { q: 'USER42', pageSize: 200 });
    assert.strictEqual(byUser.total, 1);
    assert.strictEqual(byUser.rows[0].tgUsername, 'user42');
    const one = JOINS[42];
    const byChat = await svc.listJoins('ALL', { q: one.chatId.slice(0, 6), pageSize: 200 });
    assert.ok(byChat.rows.some((x: any) => x.id === one.id));
    const none = await svc.listJoins('ALL', { q: 'no-such-person-zzz' });
    assert.strictEqual(none.total, 0);
    assert.strictEqual(none.rows.length, 0);
  });

  await test('search matches the LIVE bound user / driver name', async () => {
    const u = USERS[0];
    const byUser = await svc.listJoins('ALL', { q: u.fullName, pageSize: 200 });
    assert.strictEqual(byUser.total, 1);
    assert.strictEqual(byUser.rows[0].chatId, u.telegramChatId);
    assert.strictEqual(byUser.rows[0].bound?.name, `${u.fullName} (${u.username})`);
    const d = DRIVERS[0];
    const byDriver = await svc.listJoins('ALL', { q: d.name, pageSize: 200 });
    assert.strictEqual(byDriver.total, 1);
    assert.strictEqual(byDriver.rows[0].chatId, d.telegramChatId);
  });

  await test('every row still carries its bound enrichment', async () => {
    const r = await svc.listJoins('ALL', { page: 1, pageSize: 200 });
    const approved = r.rows.filter((x: any) => x.status === 'APPROVED');
    assert.ok(approved.length > 0);
    assert.ok(approved.every((x: any) => x.bound), 'approved rows keep their live bound');
    assert.ok(r.rows.filter((x: any) => x.status !== 'APPROVED').every((x: any) => x.bound == null));
  });

  await test('default call (no opts) still returns the first PENDING page', async () => {
    const r = await svc.listJoins();
    assert.strictEqual(r.page, 1);
    assert.strictEqual(r.pageSize, 50);
    assert.strictEqual(r.total, expectedPending);
    assert.ok(r.rows.every((x: any) => x.status === 'PENDING'));
  });

  await test('rows missing an identity return immediately and refresh in the background', async () => {
    const bare = genJoins(3).map((j) => ({ ...j, tgUsername: null, displayName: null }));
    const svc2: any = makeService(bare, [], []);
    const started = Date.now();
    getChatCalls = 0;
    const pending = svc2.listJoins('ALL', { page: 1, pageSize: 50 });
    const r: any = await Promise.race([pending, new Promise((res) => setTimeout(() => res('__timeout__'), 1500))]);
    assert.notStrictEqual(r, '__timeout__', 'listJoins resolves without waiting for the profile refresh');
    assert.ok(Date.now() - started < 1500, 'listJoins returns fast');
    assert.strictEqual(r.rows.length, 3);
    assert.ok(r.rows.every((x: any) => x.tgUsername == null), 'stored (missing) identity is returned as-is');
    await svc2.listJoins('ALL', { page: 1, pageSize: 50 });
    await new Promise((res) => setTimeout(res, 50));
    assert.ok(getChatCalls > 0, 'the background refresh still runs');
  });

  await test('rows that already have a display name never trigger a background refresh', async () => {
    const named = genJoins(4).map((j) => ({ ...j, tgUsername: null, displayName: `Named ${j.chatId}` }));
    const svc3: any = makeService(named, [], []);
    getChatCalls = 0;
    const r: any = await svc3.listJoins('ALL', { page: 1, pageSize: 50 });
    await new Promise((res) => setTimeout(res, 50));
    assert.strictEqual(r.rows.length, 4);
    assert.strictEqual(getChatCalls, 0, 'no getChat when displayName already exists, even if tgUsername is null');
    // the name-less rows still get the background refresh, and only once each
    const mixed = [...named, { ...genJoins(1)[0], id: '00000000-0000-4000-8000-000000009999', tgUsername: null, displayName: null }];
    const svc4: any = makeService(mixed, [], []);
    getChatCalls = 0;
    await svc4.listJoins('ALL', { page: 1, pageSize: 50 });
    await new Promise((res) => setTimeout(res, 50));
    assert.strictEqual(getChatCalls, 1, 'only the row without a display name is refreshed');
  });
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
