/**
 * Vehicle fuel fills — two roads, ONE record.
 *
 * A driver fills a car with no trip involved. The fill must land in exactly one
 * place no matter which door it came through:
 *   • Spend Entry (Administration Spend) with a fuel block, or
 *   • Fleet → the car's Fuel button,
 * both write the petty-cash EXPENSE (when paid from petty cash) and the FUEL
 * CarExpense (tripId null) together, in one transaction — never one without
 * the other.
 *
 * Rules pinned here:
 *  - litres and odometer are OPTIONAL readings (the money is what is required);
 *    both may be empty and the fill still records — distance/km/L simply stay
 *    blank until readings exist;
 *  - an odometer lower than the last fill (on/after its date) is refused;
 *  - a reading ahead of the car's mileage raises currentMileage, never lowers it;
 *  - Fleet path with petty cash re-checks pettycash.manage at the service;
 *  - fuel cannot be mixed with stock usage or stock purchases (400).
 *
 * REAL SpendingService + REAL FleetService, spy Prisma. No DB, no HTTP.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/vehicle-fuel.test.ts
 */
const assert = require('assert');
const { randomUUID } = require('crypto');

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

const { SpendingService } = require('../src/spending/spending.service');
const { FleetService } = require('../src/fleet/fleet.service');

const ACTOR = { userId: 'u-1', username: 'admin1' };

function numberingStub() {
  let seq = 0;
  return {
    next: async (prefix: string) => `${prefix}-202612-${String(++seq).padStart(4, '0')}`,
  };
}

/** Spy prisma covering both services' fuel writes. */
function makeEnv(opts: { perms?: string[] } = {}) {
  const vehicles = new Map<string, any>([
    ['v-1', { id: 'v-1', vehicleNo: 'YGN-1234', brandModel: 'Toyota Corolla', currentMileage: 341790 }],
  ]);
  const accounts = new Map<string, any>([['acc-1', { id: 'acc-1', name: 'Office supplies' }]]);
  const pettyCash: any[] = [];
  const fills: any[] = [];
  const audits: any[] = [];
  let seq = 0;
  // real fills carry UUID ids (@db.Uuid); the mock must too, or the
  // UUID guard in removeVehicleFuelFill (0e2792d) rejects every mock fill
  const nextId = (_p: string) => randomUUID();

  const prisma: any = {
    vehicle: {
      findUnique: async ({ where }: any) => vehicles.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const v = vehicles.get(where.id);
        Object.assign(v, data);
        return v;
      },
    },
    account: { findUnique: async ({ where }: any) => accounts.get(where.id) ?? null },
    supplier: { findUnique: async () => null },
    asset: { findUnique: async () => null },
    carExpense: {
      create: async ({ data }: any) => {
        const row = { id: nextId('fill'), ...data };
        fills.push(row);
        return row;
      },
      findMany: async ({ where }: any = {}) => {
        const gte = where?.expenseDate?.gte;
        const lt = where?.expenseDate?.lt;
        return fills.filter((f) =>
          (!where?.vehicleId || f.vehicleId === where.vehicleId) &&
          (!where?.type || f.type === where.type) &&
          (!gte || f.expenseDate >= gte) && (!lt || f.expenseDate < lt));
      },
      findUnique: async ({ where }: any) => fills.find((f) => f.id === where.id) ?? null,
      delete: async ({ where }: any) => {
        const i = fills.findIndex((f) => f.id === where.id);
        if (i < 0) throw new Error('Record not found');
        const [row] = fills.splice(i, 1);
        return row;
      },
      findFirst: async () => {
        const withOdo = fills.filter((f) => f.odometerKm != null);
        if (!withOdo.length) return null;
        const last = withOdo[withOdo.length - 1];
        return { odometerKm: last.odometerKm, expenseDate: last.expenseDate };
      },
    },
    pettyCashTransaction: {
      create: async ({ data }: any) => {
        const row = { id: nextId('pc'), ...data };
        pettyCash.push(row);
        return row;
      },
    },
    assetCost: { create: async () => { throw new Error('asset cost must not be written for fuel'); } },
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
  };

  const audit: any = { log: async (e: any) => { audits.push(e); } };
  const numbering = numberingStub();
  const permissions: any = { forUser: async () => opts.perms ?? ['pettycash.manage'] };

  const spending = new SpendingService(prisma, audit, numbering, permissions);
  const fleet = new FleetService(
    prisma, audit, {} as any, {} as any,
    { notify: async () => ({}) } as any,
    permissions,
    {} as any, // timetable
    undefined, // compliance
    undefined, // vehiclePhotos
    numbering,
  );
  return { prisma, vehicles, pettyCash, fills, audits, spending, fleet };
}

(async () => {
  console.log('\n== vehicle fuel: two roads, one record ==');

  // ------------------------------------------------------ Spend Entry (path 1)
  await test('spend entry: fuel writes petty cash + fuel fill together, no asset cost', async () => {
    const env = makeEnv();
    const out = await env.spending.create({
      date: '2026-12-15', amount: 50400, paidFrom: 'PETTY_CASH',
      fuel: { vehicleId: 'v-1', litres: 18, odometerKm: 342030 },
    }, ACTOR);
    assert.strictEqual(env.pettyCash.length, 1, 'one petty cash expense');
    assert.strictEqual(env.pettyCash[0].type, 'EXPENSE');
    assert.strictEqual(Number(env.pettyCash[0].amount), 50400);
    assert.strictEqual(env.fills.length, 1, 'one fuel fill');
    assert.strictEqual(env.fills[0].type, 'FUEL');
    assert.strictEqual(env.fills[0].tripId, null, 'standalone — no trip');
    assert.strictEqual(Number(env.fills[0].litres), 18);
    assert.strictEqual(env.fills[0].odometerKm, 342030);
    assert.ok(String(env.fills[0].description).includes(env.pettyCash[0].code), 'fill description carries the PC code');
    assert.strictEqual(env.vehicles.get('v-1').currentMileage, 342030, 'mileage raised to the reading');
    assert.strictEqual(out.vehicleExpense.id, env.fills[0].id);
    assert.strictEqual(env.audits[0].newValue.fuelVehicleNo, 'YGN-1234');
  });

  await test('spend entry: litres and odometer are optional — the money alone still records', async () => {
    const env = makeEnv();
    await env.spending.create({
      date: '2026-12-15', amount: 10000, paidFrom: 'OTHER',
      fuel: { vehicleId: 'v-1' },
    }, ACTOR);
    assert.strictEqual(env.pettyCash.length, 0, 'OTHER → no petty cash row');
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.fills[0].litres, null, 'no litres typed → none stored');
    assert.strictEqual(env.fills[0].odometerKm, null, 'no reading typed → none stored');
    assert.strictEqual(env.vehicles.get('v-1').currentMileage, 341790, 'mileage untouched');
  });

  await test('spend entry: unknown vehicle, missing amount and mixed stock/purchase are refused', async () => {
    const env = makeEnv();
    await env.spending.create({ amount: 1000, fuel: { vehicleId: 'nope' } }, ACTOR).then(
      () => { throw new Error('unknown vehicle allowed'); },
      (e: any) => assert.ok(/Unknown vehicle/.test(e.message), e.message),
    );
    await env.spending.create({ fuel: { vehicleId: 'v-1', litres: 5 } }, ACTOR).then(
      () => { throw new Error('fuel without amount allowed'); },
      (e: any) => assert.ok(/amount spent on the fuel/.test(e.message), e.message),
    );
    await env.spending.create({ amount: 1000, fuel: { vehicleId: 'v-1' }, stockLines: [{ itemId: 'i-1', quantity: 1 }] }, ACTOR).then(
      () => { throw new Error('fuel + stock allowed'); },
      (e: any) => assert.ok(/cannot be combined with stock/.test(e.message), e.message),
    );
    await env.spending.create({ amount: 1000, fuel: { vehicleId: 'v-1' }, purchaseLines: [{ itemId: 'i-1', quantity: 1, unitPrice: 1000 }] }, ACTOR).then(
      () => { throw new Error('fuel + purchase allowed'); },
      (e: any) => assert.ok(/separate entries/.test(e.message), e.message),
    );
    assert.strictEqual(env.pettyCash.length + env.fills.length, 0, 'nothing written');
  });

  await test('spend entry: an odometer below the last fill is refused', async () => {
    const env = makeEnv();
    await env.spending.create({
      date: '2026-12-10', amount: 56000, paidFrom: 'OTHER',
      fuel: { vehicleId: 'v-1', litres: 20, odometerKm: 341790 },
    }, ACTOR);
    await env.spending.create({
      date: '2026-12-15', amount: 1000, fuel: { vehicleId: 'v-1', odometerKm: 340000 },
    }, ACTOR).then(
      () => { throw new Error('lower odometer allowed'); },
      (e: any) => assert.ok(/less than the last fuel fill/.test(e.message), e.message),
    );
    assert.strictEqual(env.fills.length, 1, 'only the first fill stands');
  });

  // ---------------------------------------------------------- Fleet (path 2)
  await test('fleet fuel: petty cash writes the fill and the expense together', async () => {
    const env = makeEnv();
    const out: any = await env.fleet.addVehicleFuelFill('v-1',
      { litres: 20, amount: 56000, expenseDate: '2026-12-10', odometerKm: 341790 },
      ACTOR, { withPettyCash: true, paidFrom: 'PETTY_CASH' });
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.pettyCash.length, 1);
    assert.strictEqual(env.pettyCash[0].type, 'EXPENSE');
    assert.strictEqual(Number(env.pettyCash[0].amount), 56000);
    assert.ok(String(env.fills[0].description).includes(env.pettyCash[0].code), 'fill row traces back to the PC code');
    assert.ok(out.pettyCash, 'response carries the petty cash row');
    assert.strictEqual(env.audits[0].newValue.pettyCashCode, env.pettyCash[0].code);
  });

  await test('fleet fuel: OTHER records the fill only, even without petty-cash rights', async () => {
    const env = makeEnv({ perms: ['fleet.manage'] });
    const out: any = await env.fleet.addVehicleFuelFill('v-1',
      { litres: 10, amount: 28000, expenseDate: '2026-12-10' },
      ACTOR, { withPettyCash: true, paidFrom: 'OTHER' });
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.pettyCash.length, 0, 'no money row for an already-paid fill');
    assert.ok(!out.pettyCash, 'no petty cash in the response');
  });

  await test('fleet fuel: petty cash without pettycash.manage is refused at the service', async () => {
    const env = makeEnv({ perms: ['fleet.manage'] });
    await env.fleet.addVehicleFuelFill('v-1',
      { litres: 10, amount: 28000 },
      ACTOR, { withPettyCash: true, paidFrom: 'PETTY_CASH' }).then(
      () => { throw new Error('money row written without rights'); },
      (e: any) => assert.strictEqual(e.status ?? e.getStatus?.(), 403, e.message),
    );
    assert.strictEqual(env.fills.length + env.pettyCash.length, 0, 'nothing written');
  });

  await test('fleet fuel: legacy call without petty-cash opts still records the fill alone', async () => {
    const env = makeEnv();
    await env.fleet.addVehicleFuelFill('v-1', { litres: 5, amount: 14000 }, ACTOR);
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.pettyCash.length, 0);
  });

  await test('fleet fuel: validation and odometer guard match the spend path', async () => {
    const env = makeEnv();
    await env.fleet.addVehicleFuelFill('v-1', { litres: 0, amount: 100 }, ACTOR).then(
      () => { throw new Error('zero litres allowed'); },
      (e: any) => assert.ok(/Litres/.test(e.message), e.message),
    );
    await env.fleet.addVehicleFuelFill('v-1', { litres: 5, amount: 100, expenseDate: '2026-12-10', odometerKm: 342000 }, ACTOR);
    await env.fleet.addVehicleFuelFill('v-1', { litres: 5, amount: 100, expenseDate: '2026-12-12', odometerKm: 341000 }, ACTOR).then(
      () => { throw new Error('odometer went backwards'); },
      (e: any) => assert.ok(/less than the last fill/.test(e.message), e.message),
    );
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.vehicles.get('v-1').currentMileage, 342000, 'mileage follows the valid reading');
  });

  await test('fleet fuel: removeVehicleFuelFill deletes a standalone fill with a reason', async () => {
    const env = makeEnv();
    const fill = await env.fleet.addVehicleFuelFill('v-1', { litres: 6, amount: 18000, expenseDate: '2026-12-14', odometerKm: 341000 }, ACTOR);
    const kept = await env.fleet.addVehicleFuelFill('v-1', { litres: 7, amount: 21000, expenseDate: '2026-12-15', odometerKm: 341100 }, ACTOR);
    // a reason is required, like petty-cash deletion
    await env.fleet.removeVehicleFuelFill('v-1', fill.id, '', ACTOR).then(
      () => { throw new Error('fill removed without a reason'); },
      (e: any) => assert.ok(/reason is required/.test(e.message), e.message),
    );
    assert.strictEqual(env.fills.length, 2, 'a refusal deletes nothing');
    // unknown fill / wrong vehicle is a 404-style refusal
    await env.fleet.removeVehicleFuelFill('v-1', '00000000-0000-0000-0000-000000000000', 'cleanup', ACTOR).then(
      () => { throw new Error('unknown fill removed'); },
      (e: any) => assert.ok(/not found/.test(e.message), e.message),
    );
    // a non-UUID id is a 404 too, never a driver error
    await env.fleet.removeVehicleFuelFill('v-1', 'missing', 'cleanup', ACTOR).then(
      () => { throw new Error('unknown fill removed'); },
      (e: any) => assert.ok(/not found/.test(e.message), e.message),
    );
    const res = await env.fleet.removeVehicleFuelFill('v-1', fill.id, 'entered against the wrong car', ACTOR);
    assert.strictEqual(res.success, true);
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.fills[0].id, kept.id);
    const a = env.audits.at(-1);
    assert.strictEqual(a.action, 'VEHICLE_FUEL_DELETED');
    assert.strictEqual(a.severity, 'WARNING');
    assert.strictEqual(a.newValue.reason, 'entered against the wrong car');
    assert.strictEqual(Number(a.oldValue.amount), 18000);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(f));
    process.exit(1);
  }
})();
