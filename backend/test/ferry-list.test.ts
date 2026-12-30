/**
 * The ferry table's pages (docs/FERRY_TRIP_PLAN.md §12 P6).
 *
 * `list()` used to stop dead at `take: 500`: the 501st trip back was missing
 * from the table the office reads, and nothing said so. This suite runs the
 * REAL `FerryService.list()` against an in-memory Prisma that obeys the same
 * query shapes, so the rules themselves are under test:
 *
 *  - pages 1..n together hold every row, newest first, with no overlap and no
 *    gap;
 *  - `total` counts the whole filtered set, not the page — it is what lets the
 *    table say "Showing 100 of 253";
 *  - page / pageSize are clamped and a junk page falls back to 1;
 *  - every filter shapes the page AND the total (date range uses endedAt for
 *    closed trips and startedAt for open trips);
 *  - a row still carries its derived distance.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-list.test.ts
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

const { FerryService } = require('../src/cars/ferry.service');

const HOUR = 3_600_000;
/** 10 Dec 2026 09:00 UTC — every generated trip steps back from here. */
const BASE = Date.UTC(2026, 11, 10, 9, 0, 0);
const TRIPS = 253;

/** Just enough of Prisma's `where` for the two queries `list()` makes. */
function matches(row: any, where: any): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    if (key === 'OR' && Array.isArray(cond)) {
      if (!cond.some((part: any) => matches(row, part))) return false;
      continue;
    }
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      for (const [op, arg] of Object.entries(cond as any)) {
        if (op === 'gte' && !(value >= (arg as any))) return false;
        if (op === 'lte' && !(value <= (arg as any))) return false;
        if (op === 'gt' && !(value > (arg as any))) return false;
        if (op === 'lt' && !(value < (arg as any))) return false;
        if (op === 'in' && !(arg as any[]).includes(value)) return false;
        if (op === 'not' && value === arg) return false;
        if (op === 'notIn' && (arg as any[]).includes(value)) return false;
      }
    } else if (value !== cond) {
      return false;
    }
  }
  return true;
}

function makeWorld(trips: any[]) {
  const drivers = [
    { id: 'd1', name: 'Daw One' },
    { id: 'd2', name: 'U Two' },
  ];
  const vehicles = [
    { id: 'a', vehicleNo: 'YGN-1234', brandModel: 'Corolla' },
    { id: 'b', vehicleNo: 'YGN-5678', brandModel: 'Hilux' },
  ];
  const prisma: any = {
    ferryTrip: {
      findMany: async ({ where, orderBy, skip = 0, take = 100 }: any = {}) => {
        let rows = trips.filter((t) => matches(t, where));
        if (orderBy?.startedAt === 'desc') rows = [...rows].sort((a, b) => b.startedAt - a.startedAt);
        return rows.slice(skip, skip + take).map((t) => ({
          ...t,
          driver: drivers.find((d) => d.id === t.driverId) ?? null,
          vehicle: vehicles.find((v) => v.id === t.vehicleId) ?? null,
        }));
      },
      count: async ({ where }: any = {}) => trips.filter((t) => matches(t, where)).length,
    },
  };
  const audit = { log: async () => undefined };
  const capture = { kmOf: (km: any) => Number(km), storePhoto: async () => ({ stored: 'x.jpg' }) };
  return { trips, svc: new FerryService(prisma, audit, capture) };
}

function trip(i: number, overrides: any = {}) {
  return {
    id: 'tr-' + String(i).padStart(3, '0'),
    driverId: i % 2 ? 'd1' : 'd2',
    vehicleId: i % 3 === 0 ? 'b' : 'a',
    // one OPEN trip, so the status filter has something to find
    status: i === 5 ? 'OPEN' : 'CLOSED',
    startedAt: new Date(BASE - i * HOUR),
    endedAt: new Date(BASE - i * HOUR + HOUR),
    startOdoKm: 1000 + i,
    endOdoKm: i === 5 ? null : 1010 + i,
    startOdoPhoto: null,
    endOdoPhoto: null,
    note: null,
    correctedAt: null,
    correctionNote: null,
    ...overrides,
  };
}

/** The record the paging checks need: 253 trips, newest at tr-001. */
function world() {
  const trips: any[] = [];
  for (let i = 1; i <= TRIPS; i++) trips.push(trip(i));
  return makeWorld(trips);
}

async function main() {
  // ---------------------------------------------------------------- paging
  await test('page 1 is 100 trips, newest first, and says 253 exist', async () => {
    const { svc } = world();
    const res = await svc.list({});
    assert.strictEqual(res.items.length, 100);
    assert.strictEqual(res.total, TRIPS, 'total counts the whole record, not the page');
    assert.strictEqual(res.page, 1);
    assert.strictEqual(res.pageSize, 100);
    assert.strictEqual(res.items[0].id, 'tr-001', 'newest first');
  });

  await test('every trip is reachable across the pages — no overlap, no gap', async () => {
    const { svc } = world();
    const seen: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const res = await svc.list({}, page);
      assert.strictEqual(res.items.length, page < 3 ? 100 : 53, `page ${page} size`);
      seen.push(...res.items.map((t: any) => t.id));
    }
    assert.strictEqual(seen.length, TRIPS, 'all rows came back');
    assert.strictEqual(new Set(seen).size, TRIPS, 'no row is served twice');
  });

  await test('a page past the end is empty, not a different page', async () => {
    const { svc } = world();
    const res = await svc.list({}, 4);
    assert.strictEqual(res.items.length, 0);
    assert.strictEqual(res.total, TRIPS);
  });

  // ---------------------------------------------------------------- clamps
  await test('pageSize is clamped to 200, a junk size falls back to 100', async () => {
    const { svc } = world();
    const big = await svc.list({}, 1, 500);
    assert.strictEqual(big.pageSize, 200);
    assert.strictEqual(big.items.length, 200);
    assert.strictEqual((await svc.list({}, 1, 0)).pageSize, 100);
    assert.strictEqual((await svc.list({}, 1, -5)).pageSize, 100);
    assert.strictEqual((await svc.list({}, 1, NaN)).pageSize, 100);
  });

  await test('page 0 / a junk page falls back to page 1', async () => {
    const { svc } = world();
    assert.strictEqual((await svc.list({}, 0)).page, 1);
    assert.strictEqual((await svc.list({}, NaN)).page, 1);
    assert.strictEqual((await svc.list({}, 0)).items[0].id, 'tr-001');
  });

  // ---------------------------------------------------------------- filters
  await test('the status filter shapes both the page and the total', async () => {
    const { svc } = world();
    const res = await svc.list({ status: 'OPEN' });
    assert.strictEqual(res.total, 1);
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].id, 'tr-005');
  });

  await test('a driver filter counts only that driver', async () => {
    const { svc } = world();
    const res = await svc.list({ driverId: 'd2' }, 1, 10);
    assert.strictEqual(res.total, 126, 'odd i are d1, even i are d2');
    assert.ok(res.items.every((t: any) => t.driverId === 'd2'));
  });

  await test('a car filter counts only that car', async () => {
    const { svc } = world();
    const res = await svc.list({ vehicleId: 'b' });
    assert.strictEqual(res.total, 84, 'every third trip is YGN-5678');
    assert.ok(res.items.every((t: any) => t.vehicleId === 'b'));
  });

  await test('the date range narrows the total, not just the page', async () => {
    // one trip at noon UTC on three days — clear of any day boundary, so the
    // Yangon-day window of parseDay cannot change the answer
    const day = (d: string) => new Date(d + 'T12:00:00.000Z').getTime();
    const trips = [
      trip(1, { startedAt: new Date(day('2026-12-01')), endedAt: new Date(day('2026-12-01') + HOUR) }),
      trip(2, { startedAt: new Date(day('2026-12-02')), endedAt: new Date(day('2026-12-02') + HOUR) }),
      trip(3, { startedAt: new Date(day('2026-12-03')), endedAt: new Date(day('2026-12-03') + HOUR) }),
    ];
    const { svc } = makeWorld(trips);
    const res = await svc.list({ from: '2026-12-02', to: '2026-12-02' }, 1, 10);
    assert.strictEqual(res.total, 1, 'one trip started on 2 Dec');
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].id, 'tr-002');
  });

  await test('a closed overnight trip is filtered by its end date', async () => {
    const trips = [
      trip(10, {
        status: 'CLOSED',
        startedAt: new Date('2026-12-29T11:08:57.730Z'),
        endedAt: new Date('2026-12-30T03:01:38.748Z'),
      }),
      trip(11, {
        status: 'OPEN',
        startedAt: new Date('2026-12-30T00:43:12.546Z'),
        endedAt: null,
        endOdoKm: null,
      }),
    ];
    const { svc } = makeWorld(trips);
    const dec30 = await svc.list({ from: '2026-12-30', to: '2026-12-30' }, 1, 10);
    assert.strictEqual(dec30.total, 2, 'closed trip belongs to 30 Dec and open trip starts 30 Dec');
    assert.deepStrictEqual(dec30.items.map((t: any) => t.id).sort(), ['tr-010', 'tr-011']);
    const dec29 = await svc.list({ from: '2026-12-29', to: '2026-12-29' }, 1, 10);
    assert.strictEqual(dec29.total, 0, 'the closed trip no longer appears on its start date');
  });

  await test('a refused status is a 400, before any query', async () => {
    const { svc } = world();
    await assert.rejects(() => svc.list({ status: 'WHATEVER' }), /status must be OPEN, CLOSED or CANCELLED/);
  });

  // ---------------------------------------------------------------- rows
  await test('each row still carries its derived distance and its car', async () => {
    const { svc } = world();
    const res = await svc.list({}, 1, 3);
    assert.strictEqual(res.items[0].distanceKm, 10);
    assert.strictEqual(res.items[0].driver.name, 'Daw One');
    assert.strictEqual(res.items[0].vehicle.vehicleNo, 'YGN-1234');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
