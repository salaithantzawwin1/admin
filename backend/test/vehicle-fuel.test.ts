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
  const invoices = new Map<string, any>();
  const users = new Map<string, any>([
    ['u-1', { id: 'u-1', username: 'admin1', fullName: 'Admin One' }],
  ]);
  const fills: any[] = [];
  const audits: any[] = [];
  let seq = 0;
  // real fills carry UUID ids (@db.Uuid); the mock must too, or the
  // UUID guard in removeVehicleFuelFill (0e2792d) rejects every mock fill
  const nextId = (_p: string) => randomUUID();
  let txDepth = 0;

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
      findMany: async ({ where, take, include }: any = {}) => {
        const gte = where?.expenseDate?.gte;
        const lt = where?.expenseDate?.lt;
        const rows = fills.filter((f) =>
          (!where?.vehicleId || f.vehicleId === where.vehicleId) &&
          (!where?.type || f.type === where.type) &&
          (!gte || f.expenseDate >= gte) && (!lt || f.expenseDate < lt));
        const sorted = [...rows].sort((a, b) =>
          (new Date(b.expenseDate).getTime() - new Date(a.expenseDate).getTime()) ||
          (new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime()));
        const out = take ? sorted.slice(0, take) : sorted;
        return out.map((r) => {
          if (!include?.pettyCash && !include?.createdBy) return r;
          const pc = r.pettyCashId ? pettyCash.find((p) => p.id === r.pettyCashId) ?? null : null;
          return {
            ...r,
            ...(include?.createdBy ? { createdBy: users.get(r.createdById) ?? null } : {}),
            ...(include?.pettyCash
              ? {
                  pettyCash: pc
                    ? {
                        ...pc,
                        ...(include?.pettyCash?.select?.invoice && pc.invoiceId
                          ? { invoice: invoices.get(pc.invoiceId) ?? null }
                          : {}),
                      }
                    : null,
                }
              : {}),
          };
        });
      },
      findUnique: async ({ where, include }: any) => {
        const row = fills.find((f) => f.id === where.id) ?? null;
        if (!row) return null;
        if (include?.vehicle) {
          const v = vehicles.get(row.vehicleId);
          return { ...row, vehicle: v ? { vehicleNo: v.vehicleNo, currentMileage: v.currentMileage } : null };
        }
        return row;
      },
      aggregate: async ({ where }: any = {}) => {
        const rows = fills.filter((f) =>
          (!where?.vehicleId || f.vehicleId === where.vehicleId) &&
          (where?.odometerKm?.not === null ? f.odometerKm != null : true));
        const max = rows.reduce((m: number | null, f: any) =>
          f.odometerKm != null && (m == null || f.odometerKm > m) ? f.odometerKm : m, null);
        return { _max: { odometerKm: max } };
      },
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
    // spy transaction: tracks nesting and restores the tables when the callback throws
    $transaction: async (fn: (tx: any) => Promise<any>) => {
      const snapFills = fills.map((f) => ({ ...f }));
      const snapPetty = pettyCash.map((p) => ({ ...p }));
      txDepth++;
      try {
        return await fn(prisma);
      } catch (e) {
        fills.length = 0; fills.push(...snapFills);
        pettyCash.length = 0; pettyCash.push(...snapPetty);
        throw e;
      } finally {
        txDepth--;
      }
    },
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
  return { prisma, vehicles, pettyCash, invoices, users, fills, audits, audit, txDepth: () => txDepth, spending, fleet };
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
    assert.strictEqual(env.fills[0].pettyCashId, env.pettyCash[0].id, 'P2-1: fill links to the PC row');
    assert.strictEqual(env.vehicles.get('v-1').currentMileage, 342030, 'mileage raised to the reading');
    assert.strictEqual(out.vehicleExpense.id, env.fills[0].id);
    assert.strictEqual(env.audits[0].newValue.fuelVehicleNo, 'YGN-1234');
    assert.deepStrictEqual(env.audits[0].newValue.vehicleExpense, {
      kind: 'FUEL', vehicleNo: 'YGN-1234', odometerKm: 342030, litres: 18,
    }, 'P1-3: audit carries the vehicleExpense block');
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
    assert.strictEqual(env.fills[0].pettyCashId, null, 'P2-1: no PC link without a petty-cash row');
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
      (e: any) => assert.ok(/amount spent/.test(e.message), e.message),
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

  await test('P2-1: a custom description without a PC code still links fill and petty cash', async () => {
    const env = makeEnv();
    await env.spending.create({
      date: '2026-12-15', amount: 30000, paidFrom: 'PETTY_CASH', description: 'Diesel for the field visit',
      fuel: { vehicleId: 'v-1', litres: 10 },
    }, ACTOR);
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.pettyCash.length, 1);
    assert.strictEqual(env.fills[0].description, 'Diesel for the field visit');
    assert.strictEqual(env.fills[0].pettyCashId, env.pettyCash[0].id, 'link does not depend on the description');
  });

  await test('P2-2: list rows carry the linked petty-cash row for the delete dialog', async () => {
    const env = makeEnv();
    await env.spending.create({
      date: '2026-12-15', amount: 50400, paidFrom: 'PETTY_CASH',
      fuel: { vehicleId: 'v-1', litres: 18 },
    }, ACTOR);
    await env.spending.create({
      date: '2026-12-16', amount: 88000, paidFrom: 'PETTY_CASH',
      repair: { vehicleId: 'v-1' },
    }, ACTOR);
    await env.fleet.addVehicleFuelFill('v-1',
      { litres: 5, amount: 14000, expenseDate: '2026-12-17' },
      ACTOR, { withPettyCash: true, paidFrom: 'OTHER' });
    const fuel = (await env.fleet.listAllFuelFills()).find((r: any) => r.amount === 50400);
    assert.ok(fuel && fuel.pettyCash, 'fuel list carries the linked PC row');
    assert.strictEqual(fuel.pettyCash.id, env.pettyCash[0].id);
    assert.strictEqual(fuel.pettyCash.code, env.pettyCash[0].code);
    assert.strictEqual(fuel.pettyCash.amount, 50400);
    assert.ok(fuel.pettyCash.date, 'linked PC row carries its date');
    const repair = (await env.fleet.listAllVehicleRepairs()).find((r: any) => r.amount === 88000);
    assert.ok(repair && repair.pettyCash, 'repair list carries the linked PC row');
    assert.strictEqual(repair.pettyCash.id, env.pettyCash[1].id);
    const other = (await env.fleet.listAllFuelFills()).find((r: any) => r.amount === 14000);
    assert.strictEqual(other.pettyCash, null, 'OTHER fill has no linked PC row');
    const modal = await env.fleet.listVehicleFuelFills('v-1');
    const modalRow = modal.fills.find((f: any) => f.amount === 50400);
    assert.ok(modalRow && modalRow.pettyCash, 'vehicle fuel modal list carries the linked PC row');
    assert.strictEqual(modalRow.pettyCash.id, env.pettyCash[0].id);
  });

  await test('Q1: per-vehicle repairs return the linked invoice and recorded-by user', async () => {
    const env = makeEnv();
    await env.spending.create({
      date: '2026-12-16', amount: 88000, paidFrom: 'PETTY_CASH',
      repair: { vehicleId: 'v-1' },
    }, ACTOR);
    const inv = { id: 'inv-1', invoiceNumber: 'INV-202612-0003', supplierInvoiceNumber: 'SUP-Q1' };
    env.invoices.set(inv.id, inv);
    env.pettyCash[0].invoiceId = inv.id;
    const out = await env.fleet.listVehicleRepairs('v-1');
    assert.strictEqual(out.repairs.length, 1, 'one repair for the vehicle');
    const row = out.repairs[0];
    assert.ok(row.pettyCash, 'repair carries its linked petty-cash row');
    assert.strictEqual(row.pettyCash.id, env.pettyCash[0].id);
    assert.strictEqual(row.pettyCash.code, env.pettyCash[0].code);
    assert.deepStrictEqual(row.pettyCash.invoice, inv, 'linked supplier invoice is returned');
    assert.strictEqual(row.recordedBy, 'Admin One', 'recordedBy resolves from the creator');
    assert.strictEqual(row.recordedById, 'u-1');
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
    assert.strictEqual(env.fills[0].pettyCashId, env.pettyCash[0].id, 'P2-1: fill links to the PC row');
    assert.ok(out.pettyCash, 'response carries the petty cash row');
    assert.strictEqual(env.audits[0].newValue.pettyCashCode, env.pettyCash[0].code);
    assert.strictEqual(env.audits[0].newValue.pettyCashId, env.pettyCash[0].id);
  });

  await test('fleet fuel: OTHER records the fill only, even without petty-cash rights', async () => {
    const env = makeEnv({ perms: ['fleet.manage'] });
    const out: any = await env.fleet.addVehicleFuelFill('v-1',
      { litres: 10, amount: 28000, expenseDate: '2026-12-10' },
      ACTOR, { withPettyCash: true, paidFrom: 'OTHER' });
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.fills[0].pettyCashId, null, 'P2-1: no PC link for OTHER');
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

  // ------------------------------------------------------ P1-3 repair audit
  await test('spend entry: repair writes the vehicleExpense audit block (kind, vehicleNo, odometer, no litres)', async () => {
    const env = makeEnv();
    const out: any = await env.spending.create({
      date: '2026-12-16', amount: 88000, paidFrom: 'PETTY_CASH',
      repair: { vehicleId: 'v-1', odometerKm: 342100 },
    }, ACTOR);
    assert.strictEqual(env.fills.length, 1);
    assert.strictEqual(env.fills[0].type, 'REPAIR');
    assert.strictEqual(env.fills[0].litres, null, 'repair carries no litres');
    assert.ok(String(env.fills[0].description).includes(env.pettyCash[0].code), 'repair description carries the PC code');
    assert.strictEqual(env.fills[0].pettyCashId, env.pettyCash[0].id, 'P2-1: repair links to the PC row');
    const a = env.audits.at(-1);
    assert.strictEqual(a.action, 'SPEND_ENTRY_CREATED');
    assert.deepStrictEqual(a.newValue.vehicleExpense, {
      kind: 'REPAIR', vehicleNo: 'YGN-1234', odometerKm: 342100, litres: null,
    });
    assert.strictEqual(a.newValue.fuelVehicleNo, 'YGN-1234', 'old key kept');
    assert.strictEqual(out.vehicleExpense.type, 'REPAIR');
  });

  await test('spend entry: repair duplicate refused (409), allowDuplicate records, fuel+repair together 400', async () => {
    const env = makeEnv();
    const repair = { date: '2026-12-17', amount: 25000, paidFrom: 'OTHER', repair: { vehicleId: 'v-1', odometerKm: 342200 } };
    await env.spending.create(repair, ACTOR);
    let err: any = null;
    await env.spending.create(repair, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /repair looks already recorded/.test(err.message), `repeat refused: ${err && err.message}`);
    assert.strictEqual(err.getStatus ? err.getStatus() : 409, 409, '409 Conflict');
    assert.strictEqual(env.fills.length, 1, 'duplicate wrote nothing');
    await env.spending.create({ ...repair, allowDuplicate: true }, ACTOR);
    assert.strictEqual(env.fills.length, 2, 'confirmed repeat recorded');
    let bothErr: any = null;
    await env.spending.create({
      date: '2026-12-18', amount: 1000, paidFrom: 'OTHER',
      fuel: { vehicleId: 'v-1' }, repair: { vehicleId: 'v-1' },
    }, ACTOR).catch((e: any) => { bothErr = e; });
    assert.ok(bothErr && /not both/.test(bothErr.message), 'fuel + repair refused');
    assert.strictEqual(env.fills.length, 2, 'mixed entry wrote nothing');
  });

  // ------------------------------------------------------ P1-5 repair delete
  await test('fleet repair: removeVehicleRepair deletes a standalone repair with full audit snapshot', async () => {
    const env = makeEnv();
    const out: any = await env.spending.create({
      date: '2026-12-18', amount: 42000, paidFrom: 'PETTY_CASH',
      repair: { vehicleId: 'v-1', odometerKm: 342300 },
    }, ACTOR);
    const repairId = out.vehicleExpense.id;
    const pcCode = env.pettyCash[0].code;
    await env.fleet.removeVehicleRepair('v-1', repairId, '   ', ACTOR).then(
      () => { throw new Error('repair removed without a reason'); },
      (e: any) => assert.ok(/reason is required/.test(e.message), e.message),
    );
    assert.strictEqual(env.fills.length, 1, 'blank reason deletes nothing');
    await env.fleet.removeVehicleRepair('v-2', repairId, 'wrong vehicle', ACTOR).then(
      () => { throw new Error('repair removed through the wrong vehicle'); },
      (e: any) => assert.ok(/not found/.test(e.message), e.message),
    );
    assert.strictEqual(env.fills.length, 1, 'wrong vehicle deletes nothing');
    const res = await env.fleet.removeVehicleRepair('v-1', repairId, 'wrong car selected', ACTOR);
    assert.strictEqual(res.success, true);
    assert.strictEqual(env.fills.length, 0);
    const a = env.audits.at(-1);
    assert.strictEqual(a.action, 'VEHICLE_REPAIR_DELETED');
    assert.strictEqual(a.severity, 'WARNING');
    assert.strictEqual(a.newValue.reason, 'wrong car selected');
    assert.strictEqual(a.oldValue.vehicleNo, 'YGN-1234', 'P1-2: vehicle number in snapshot');
    assert.strictEqual(a.oldValue.kind, 'REPAIR', 'P1-2: kind in snapshot');
    assert.strictEqual(a.oldValue.type, 'REPAIR');
    assert.strictEqual(a.oldValue.pettyCashCode, pcCode, 'P1-2: PC code in snapshot');
    assert.strictEqual(a.oldValue.pettyCashId, env.pettyCash[0].id, 'P2-1: PC row id in snapshot');
    assert.strictEqual(Number(a.oldValue.amount), 42000);
    assert.strictEqual(a.oldValue.odometerKm, 342300);
    assert.strictEqual(env.pettyCash.length, 1, 'petty cash row stays (separate correction)');
  });

  await test('fleet repair: fuel row and trip-linked row are refused through the repair endpoint', async () => {
    const env = makeEnv();
    const fuel: any = await env.fleet.addVehicleFuelFill('v-1', { litres: 5, amount: 10000, expenseDate: '2026-12-12' }, ACTOR);
    await env.fleet.removeVehicleRepair('v-1', fuel.id, 'wrong endpoint', ACTOR).then(
      () => { throw new Error('fuel deleted through repair endpoint'); },
      (e: any) => assert.ok(/not found/.test(e.message), e.message),
    );
    assert.strictEqual(env.fills.length, 1, 'fuel row kept');
    env.fills.push({
      id: randomUUID(), vehicleId: 'v-1', type: 'REPAIR', tripId: randomUUID(),
      amount: 5000, litres: null, odometerKm: null, description: 'trip repair',
      expenseDate: new Date('2026-12-12'), createdAt: new Date(),
    });
    const tripRow = env.fills[1];
    await env.fleet.removeVehicleExpense(tripRow.id, 'trip linked', ACTOR).then(
      () => { throw new Error('trip-linked row deleted'); },
      (e: any) => assert.ok(/not found/.test(e.message), e.message),
    );
    assert.strictEqual(env.fills.length, 2, 'trip-linked row kept');
  });

  // ------------------------------------------------------ P1-4 shared core
  await test('fleet fuel: delete through shared core records vehicleNo, kind and PC code in audit', async () => {
    const env = makeEnv();
    const fill: any = await env.fleet.addVehicleFuelFill('v-1',
      { litres: 20, amount: 56000, expenseDate: '2026-12-13', odometerKm: 342010 },
      ACTOR, { withPettyCash: true, paidFrom: 'PETTY_CASH' });
    const pcCode = env.pettyCash[0].code;
    assert.ok(String(fill.description).includes(pcCode), 'fill description carries the PC code');
    await env.fleet.removeVehicleFuelFill('v-1', fill.id, 'wrong car', ACTOR);
    assert.strictEqual(env.fills.length, 0);
    const a = env.audits.at(-1);
    assert.strictEqual(a.action, 'VEHICLE_FUEL_DELETED');
    assert.strictEqual(a.severity, 'WARNING');
    assert.strictEqual(a.oldValue.vehicleNo, 'YGN-1234');
    assert.strictEqual(a.oldValue.kind, 'FUEL');
    assert.strictEqual(a.oldValue.pettyCashCode, pcCode);
    assert.strictEqual(a.oldValue.pettyCashId, env.pettyCash[0].id, 'P2-1: PC row id in snapshot');
    assert.strictEqual(env.pettyCash.length, 1, 'petty cash row stays');
  });

  // ------------------------------------------------------ P1-1 transaction
  await test('delete + audit share one transaction — an audit failure keeps the row', async () => {
    const env = makeEnv();
    const fill: any = await env.fleet.addVehicleFuelFill('v-1',
      { litres: 6, amount: 18000, expenseDate: '2026-12-14' }, ACTOR);
    let auditInsideTx = false;
    env.audit.log = async () => {
      auditInsideTx = env.txDepth() === 1;
      throw new Error('audit store down');
    };
    let err: any = null;
    await env.fleet.removeVehicleExpense(fill.id, 'cleanup', ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /audit store down/.test(err.message), `audit failure surfaces: ${err && err.message}`);
    assert.strictEqual(auditInsideTx, true, 'audit write runs inside the delete transaction');
    assert.strictEqual(env.fills.length, 1, 'delete was rolled back');
    assert.strictEqual(env.fills[0].id, fill.id);
  });

  const { AuditService } = require('../src/audit/audit.service');
  await test('AuditService: rethrow option surfaces a failed audit write; default still swallows', async () => {
    const svc = new AuditService({ auditLog: { create: async () => { throw new Error('audit db down'); } } } as any);
    await svc.log({ action: 'X', module: 'FLEET' }); // old behavior: never breaks the caller
    await svc.log({ action: 'X', module: 'FLEET' }, undefined, { rethrow: true }).then(
      () => { throw new Error('strict audit failure swallowed'); },
      (e: any) => assert.ok(/audit db down/.test(e.message), e.message),
    );
  });

  // ------------------------------------------------------ P1-10 mileage recalc
  await test('delete lowers currentMileage to the highest remaining reading; never zeroes it', async () => {
    const env = makeEnv();
    const a: any = await env.fleet.addVehicleFuelFill('v-1', { litres: 5, amount: 10000, expenseDate: '2026-12-10', odometerKm: 342000 }, ACTOR);
    const b: any = await env.fleet.addVehicleFuelFill('v-1', { litres: 5, amount: 11000, expenseDate: '2026-12-11', odometerKm: 342500 }, ACTOR);
    assert.strictEqual(env.vehicles.get('v-1').currentMileage, 342500, 'highest fill raised the clock');
    await env.fleet.removeVehicleExpense(b.id, 'wrong reading', ACTOR);
    assert.strictEqual(env.vehicles.get('v-1').currentMileage, 342000, 'clock drops to the remaining fill');
    await env.fleet.removeVehicleExpense(a.id, 'cleanup', ACTOR);
    assert.strictEqual(env.vehicles.get('v-1').currentMileage, 342000, 'no readings left → keep the last known value');
  });

  // ------------------------------------------------------ P1-9 take cap
  await test('list endpoints cap rows with take and reject a bad take', async () => {
    const env = makeEnv();
    for (let i = 0; i < 3; i++) {
      await env.fleet.addVehicleFuelFill('v-1', { litres: 5, amount: 10000 + i, expenseDate: `2026-12-1${i}`, odometerKm: 342000 + i * 100 }, ACTOR);
      await env.spending.create({ date: `2026-12-1${i}`, amount: 20000 + i, paidFrom: 'OTHER', repair: { vehicleId: 'v-1', odometerKm: 342050 + i * 100 } }, ACTOR);
    }
    const allFuel = await env.fleet.listAllFuelFills();
    assert.strictEqual(allFuel.length, 3);
    const cappedFuel = await env.fleet.listAllFuelFills(undefined, undefined, 2);
    assert.strictEqual(cappedFuel.length, 2, 'fuel take caps the list');
    assert.ok(cappedFuel.every((r: any) => r.expenseDate >= new Date('2026-12-11T00:00:00.000Z')), 'take keeps the newest rows');
    const allRepairs = await env.fleet.listAllVehicleRepairs();
    assert.strictEqual(allRepairs.length, 3);
    const cappedRepairs = await env.fleet.listAllVehicleRepairs(undefined, undefined, '2');
    assert.strictEqual(cappedRepairs.length, 2, 'repair take caps the list');
    await env.fleet.listAllFuelFills(undefined, undefined, 0).then(
      () => { throw new Error('take 0 accepted'); },
      (e: any) => assert.ok(/take must be/.test(e.message), e.message),
    );
    await env.fleet.listAllVehicleRepairs(undefined, undefined, '999').then(
      () => { throw new Error('take 999 accepted'); },
      (e: any) => assert.ok(/take must be/.test(e.message), e.message),
    );
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(f));
    process.exit(1);
  }
})();
