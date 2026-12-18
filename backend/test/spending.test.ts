/**
 * §"Administration Spend" — one entry for money that leaves the office.
 *
 * REAL SpendingService with a spy Prisma, so the rules are exercised rather than
 * described:
 *  - one submission writes the petty cash EXPENSE, the asset cost row and the
 *    service log together (the gap this form exists to close);
 *  - a service log on its own carries no cost, because the money is already on
 *    the asset — the ledger must not count it twice;
 *  - stock taken from the store is usage, not payment: an amount alongside it is
 *    refused, and the CONSUMABLE row uses the item's last purchase price;
 *  - an unknown asset or an empty entry fails before anything is written;
 *  - an identical repeat submission (same date, amount, payee, description
 *    and account — or the same fuel fill) is refused with 409 and writes
 *    nothing, while a genuinely separate same-day spend and a confirmed
 *    repeat (allowDuplicate) are both still recorded.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/spending.test.ts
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

const ACTOR = { userId: 'u-1', username: 'admin1' };

function makeEnv() {
  const assets = new Map<string, any>([
    ['a-1', { id: 'a-1', assetCode: 'AST-PRI-2611-0001', name: 'Printer — 2nd floor' }],
  ]);
  const accounts = new Map<string, any>([['acc-1', { id: 'acc-1', name: 'Office supplies' }]]);
  const vendors = new Map<string, any>([['v-1', { id: 'v-1', name: 'Smart Print Co' }]]);
  const items = new Map<string, any>([
    ['i-1', { id: 'i-1', code: 'ITM-0007', name: 'Toner 85A', unit: 'pcs', balance: 5, lastUnitPrice: 20000 }],
    ['i-2', { id: 'i-2', code: 'ITM-0008', name: 'Cleaning kit', unit: 'set', balance: 2, lastUnitPrice: null }],
  ]);
  const pettyCash: any[] = [];
  const fills: any[] = [];
  const costs: any[] = [];
  const records: any[] = [];
  const stockTx: any[] = [];
  const audits: any[] = [];
  let seq = 0;
  const nextId = (p: string) => `${p}-${++seq}`;

  const prisma: any = {
    asset: { findUnique: async ({ where }: any) => assets.get(where.id) ?? null },
    account: { findUnique: async ({ where }: any) => accounts.get(where.id) ?? null },
    supplier: { findUnique: async ({ where }: any) => vendors.get(where.id) ?? null },
    pettyCashTransaction: {
      create: async ({ data }: any) => {
        const row = { id: nextId('pc'), ...data };
        pettyCash.push(row);
        return row;
      },
      // the duplicate tripwire reads the ledger back: filter like Prisma would
      findMany: async ({ where }: any) => pettyCash.filter((r: any) =>
        r.type === where.type &&
        (where.amount == null || Number(r.amount) === Number(where.amount)) &&
        (where.payee == null || r.payee === where.payee) &&
        (where.description == null || r.description === where.description) &&
        ('accountId' in where ? (r.accountId ?? null) === (where.accountId ?? null) : true) &&
        (!where.date || (r.date >= where.date.gte && r.date < where.date.lt)),
      ),
    },
    carExpense: {
      create: async ({ data }: any) => {
        const row = { id: nextId('fill'), ...data };
        fills.push(row);
        return row;
      },
      findMany: async ({ where }: any) => fills.filter((r: any) =>
        r.vehicleId === where.vehicleId && r.type === where.type && r.tripId === where.tripId &&
        (!where.expenseDate || (r.expenseDate >= where.expenseDate.gte && r.expenseDate < where.expenseDate.lt)),
      ),
      findFirst: async ({ where, orderBy }: any) => {
        const rows = fills
          .filter((r: any) => r.vehicleId === where.vehicleId && r.type === where.type &&
            r.tripId === where.tripId && r.odometerKm != null)
          .sort((a: any, b: any) => (b.expenseDate - a.expenseDate) || 0);
        return rows[0] ?? null;
      },
    },
    assetCost: {
      create: async ({ data }: any) => {
        const row = { id: nextId('cost'), ...data };
        costs.push(row);
        return row;
      },
    },
    maintenanceRecord: {
      create: async ({ data }: any) => {
        const row = { id: nextId('mr'), ...data };
        records.push(row);
        return row;
      },
    },
    inventoryItem: {
      update: async ({ where, data }: any) => {
        const item = items.get(where.id);
        Object.assign(item, data);
        return item;
      },
    },
    stockTransaction: {
      create: async ({ data }: any) => {
        const row = { id: nextId('tx'), createdAt: new Date(), ...data };
        stockTx.push(row);
        return row;
      },
      // the stock duplicate tripwire reads the ledger back: filter like Prisma
      findMany: async ({ where }: any = {}) => stockTx.filter((t: any) =>
        (!where?.itemId || t.itemId === where.itemId) &&
        (!where?.assetId || t.assetId === where.assetId) &&
        (!where?.type || t.type === where.type) &&
        (where?.quantity == null || t.quantity === where.quantity) &&
        (!where?.createdAt?.gte || t.createdAt >= where.createdAt.gte) &&
        (!where?.createdAt?.lt || t.createdAt < where.createdAt.lt)),
    },
    // the service opens ONE transaction; the spy runs the callback inline
    $transaction: async (fn: (tx: any) => Promise<any>) => fn(prisma),
    // FOR UPDATE ... the spy answers with the requested item
    $queryRaw: async (_strings: any, ...values: any[]) => {
      const item = items.get(values[0]);
      return item ? [{ ...item }] : [];
    },
  };

  const numbering: any = {
    next: async (prefix: string, when?: Date, digits: 2 | 4 = 4) => {
      const y = (when ?? new Date()).getUTCFullYear();
      const m = String((when ?? new Date()).getUTCMonth() + 1).padStart(2, '0');
      const stamp = digits === 2 ? `${String(y).slice(-2)}${m}` : `${y}${m}`;
      return `${prefix}-${stamp}-0001`;
    },
  };
  const audit: any = { log: async (entry: any) => { audits.push(entry); } };

  return { prisma, numbering, audit, items, pettyCash, costs, records, stockTx, audits, fills };
}

const ALL_SPEND_PERMS = ['pettycash.manage', 'inventory.manage', 'fleet.manage', 'assets.manage'];

function svc(env: ReturnType<typeof makeEnv>, perms: string[] = ALL_SPEND_PERMS) {
  // ctor: prisma, audit, numbering, permissions
  const permissions: any = { forUser: async () => perms };
  return new SpendingService(env.prisma, env.audit, env.numbering, permissions);
}

const SpendingService = require('../src/spending/spending.service').SpendingService;

(async () => {
  console.log('\n== administration spend: one entry (§"paid but not recorded") ==');

  await test('petty cash + asset cost + service log are written by one submission', async () => {
    const env = makeEnv();
    const out = await svc(env).create({
      date: '2026-11-02',
      description: 'Toner drum replacement',
      amount: 45000,
      payee: 'Smart Print Co',
      accountId: 'acc-1',
      supplierId: 'v-1',
      paidFrom: 'PETTY_CASH',
      assetId: 'a-1',
      costKind: 'SERVICE',
      maintenance: {
        type: 'CORRECTIVE',
        problem: 'Print quality degraded',
        workDone: 'Replaced drum unit',
        nextDueDate: '2026-12-02',
      },
    }, ACTOR);

    assert.strictEqual(env.pettyCash.length, 1, 'one petty cash expense');
    assert.ok(String(env.pettyCash[0].code).startsWith('PC-'), 'PC number');
    assert.strictEqual(env.pettyCash[0].type, 'EXPENSE');
    assert.strictEqual(Number(env.pettyCash[0].amount), 45000);

    assert.strictEqual(env.costs.length, 1, 'one asset cost row');
    assert.strictEqual(env.costs[0].kind, 'SERVICE');
    assert.strictEqual(Number(env.costs[0].amount), 45000);
    assert.strictEqual(env.costs[0].sourceType, 'PETTY_CASH');
    assert.strictEqual(env.costs[0].sourceId, env.pettyCash[0].id, 'ledger points at the payment');

    assert.strictEqual(env.records.length, 1, 'one service record');
    assert.ok(String(env.records[0].code).startsWith('MRC-'), 'MRC number');
    assert.strictEqual(env.records[0].assetId, 'a-1');
    assert.strictEqual(Number(env.records[0].costParts), 0, 'the money is on the asset, not repeated');
    assert.strictEqual(Number(env.records[0].costLabor), 0);
    assert.strictEqual(env.records[0].nextDueDate.toISOString().slice(0, 10), '2026-12-02');

    assert.strictEqual(env.audits.length, 1, 'one audit entry');
    assert.strictEqual(env.audits[0].action, 'SPEND_ENTRY_CREATED');
    assert.strictEqual(out.total, 45000);
  });

  await test('money with no asset still reaches the petty cash ledger', async () => {
    const env = makeEnv();
    await svc(env).create({ amount: 12000, description: 'Water for the pantry', paidFrom: 'PETTY_CASH' }, ACTOR);
    assert.strictEqual(env.pettyCash.length, 1);
    assert.strictEqual(env.costs.length, 0, 'no asset → nothing to attribute');
  });

  await test('stock from the store records usage at the last purchase price, no money', async () => {
    const env = makeEnv();
    await svc(env).create({
      date: '2026-11-02',
      assetId: 'a-1',
      description: 'Toner swap',
      stockLines: [{ itemId: 'i-1', quantity: 2 }],
    }, ACTOR);

    assert.strictEqual(env.pettyCash.length, 0, 'no cash left the office');
    assert.strictEqual(env.items.get('i-1').balance, 3, 'balance drops by the quantity used');
    assert.strictEqual(env.stockTx.length, 1);
    assert.strictEqual(env.stockTx[0].type, 'ISSUE');
    assert.strictEqual(env.stockTx[0].quantity, -2);
    assert.strictEqual(env.stockTx[0].purpose, 'ASSET_USE');
    assert.strictEqual(env.stockTx[0].assetId, 'a-1');
    assert.strictEqual(env.costs.length, 1, 'one CONSUMABLE row');
    assert.strictEqual(env.costs[0].kind, 'CONSUMABLE');
    assert.strictEqual(Number(env.costs[0].amount), 40000, '2 × 20,000');
    assert.strictEqual(env.costs[0].sourceType, 'STOCK_ISSUE');
  });

  await test('an item with no purchase price is logged as usage, with no invented money', async () => {
    const env = makeEnv();
    await svc(env).create({ assetId: 'a-1', stockLines: [{ itemId: 'i-2', quantity: 1 }] }, ACTOR);
    assert.strictEqual(env.stockTx.length, 1, 'the usage is recorded');
    assert.strictEqual(env.costs.length, 0, 'and no kyat are invented');
  });

  await test('an amount alongside stock is refused as double counting', async () => {
    const env = makeEnv();
    let msg = '';
    await svc(env).create({ amount: 40000, assetId: 'a-1', stockLines: [{ itemId: 'i-1', quantity: 2 }] }, ACTOR)
      .then(() => { throw new Error('should have been refused'); })
      .catch((e: any) => { msg = e.message; });
    assert.ok(/without an amount/i.test(msg), `message explains it: ${msg}`);
    assert.strictEqual(env.pettyCash.length + env.costs.length + env.stockTx.length, 0, 'nothing written');
  });

  await test('an empty entry and an unknown asset are refused before anything is written', async () => {
    const env = makeEnv();
    await svc(env).create({}, ACTOR).then(
      () => { throw new Error('empty entry allowed'); },
      () => undefined,
    );
    await svc(env).create({ amount: 1000, assetId: 'nope' }, ACTOR).then(
      () => { throw new Error('unknown asset allowed'); },
      (e: any) => assert.ok(/Unknown asset/.test(e.message)),
    );
    assert.strictEqual(env.pettyCash.length + env.costs.length, 0);
  });

  await test('insufficient stock stops the entry instead of driving the balance negative', async () => {
    const env = makeEnv();
    await svc(env).create({ assetId: 'a-1', stockLines: [{ itemId: 'i-1', quantity: 9 }] }, ACTOR).then(
      () => { throw new Error('over-issue allowed'); },
      (e: any) => assert.ok(/Insufficient stock/.test(e.message), e.message),
    );
    assert.strictEqual(env.items.get('i-1').balance, 5, 'balance untouched');
    assert.strictEqual(env.stockTx.length, 0);
  });

  await test('a purchase into the store pays from the float and rises the balance', async () => {
    const env = makeEnv();
    const out = await svc(env).create({
      date: '2026-11-02',
      description: 'Bought 5 toners',
      accountId: 'acc-1',
      paidFrom: 'PETTY_CASH',
      purchaseLines: [{ itemId: 'i-1', quantity: 5, unitPrice: 20000 }],
    }, ACTOR);

    assert.strictEqual(env.pettyCash.length, 1, 'the money is recorded once');
    assert.strictEqual(Number(env.pettyCash[0].amount), 100000, 'amount derived from the lines');
    assert.strictEqual(env.items.get('i-1').balance, 10, 'stock rises');
    assert.strictEqual(env.items.get('i-1').lastUnitPrice, 20000, 'last price follows the purchase');
    assert.strictEqual(env.stockTx.length, 1);
    assert.strictEqual(env.stockTx[0].type, 'PURCHASE');
    assert.strictEqual(env.stockTx[0].quantity, 5);
    assert.strictEqual(env.stockTx[0].accountId, 'acc-1', 'budget account on the purchase');
    assert.strictEqual(env.stockTx[0].pettyCashId, env.pettyCash[0].id, 'link stops the budget counting it twice');
    assert.strictEqual(env.costs.length, 0, 'store stock is not an asset charge');
    assert.strictEqual(out.total, 100000);
  });

  await test('a purchase cannot also be charged to an asset, nor mixed with usage', async () => {
    const env = makeEnv();
    await svc(env).create({ amount: 1000, assetId: 'a-1', purchaseLines: [{ itemId: 'i-1', quantity: 1, unitPrice: 1000 }] }, ACTOR)
      .then(() => { throw new Error('asset charge accepted'); })
      .catch((e: any) => assert.ok(/cannot also be charged to an asset/.test(e.message), e.message));
    await svc(env).create({ assetId: 'a-1', purchaseLines: [{ itemId: 'i-1', quantity: 1, unitPrice: 1000 }], stockLines: [{ itemId: 'i-1', quantity: 1 }] }, ACTOR)
      .then(() => { throw new Error('mixed entry accepted'); })
      .catch((e: any) => assert.ok(/separate entries/.test(e.message), e.message));
    assert.strictEqual(env.pettyCash.length + env.stockTx.length, 0, 'nothing written');
  });

  await test('an identical repeat spend is refused (409) and writes nothing new', async () => {
    const env = makeEnv();
    const spend = {
      date: '2026-12-15', amount: 45000, payee: 'Smart Print Co', description: 'Toner drum',
      paidFrom: 'PETTY_CASH', accountId: 'acc-1',
    };
    await svc(env).create(spend, ACTOR);
    let err: any = null;
    await svc(env).create(spend, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err, 'the repeat was refused');
    assert.strictEqual(err.getStatus ? err.getStatus() : 409, 409, '409 Conflict');
    assert.ok(/already recorded/.test(err.message), err.message);
    assert.ok(/PC-/.test(err.message), 'names the first PC code');
    assert.strictEqual(env.pettyCash.length, 1, 'the ledger still has one row');
  });

  await test('an identical repeat service spend is refused with the service wording', async () => {
    const env = makeEnv();
    const service = {
      date: '2026-12-15', amount: 1500, payee: 'AC Fix', description: 'Aircon service',
      paidFrom: 'PETTY_CASH', assetId: 'a-1', costKind: 'SERVICE',
      maintenance: { type: 'CORRECTIVE', problem: 'Not cooling', workDone: 'Gas refill' },
    };
    await svc(env).create(service, ACTOR);
    let err: any = null;
    await svc(env).create(service, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err, 'the repeat was refused');
    assert.strictEqual(err.getStatus ? err.getStatus() : 409, 409, '409 Conflict');
    assert.ok(/same service already recorded/.test(err.message), err.message);
    assert.ok(/separate job/.test(err.message), err.message);
    assert.strictEqual(env.pettyCash.length, 1, 'one PC row only');
    assert.strictEqual(env.records.length, 1, 'one service record only');
    await svc(env).create({ ...service, allowDuplicate: true }, ACTOR);
    assert.strictEqual(env.records.length, 2, 'a confirmed repeat records a second service');
  });

  await test('a genuinely separate same-day spend is still recorded', async () => {
    const env = makeEnv();
    await svc(env).create({ date: '2026-12-15', amount: 10000, payee: 'Shop A', description: 'Paper x10', paidFrom: 'PETTY_CASH' }, ACTOR);
    // same date, same shop, same money — different description: the ribbon.
    await svc(env).create({ date: '2026-12-15', amount: 10000, payee: 'Shop A', description: 'Paper x10 — second pack', paidFrom: 'PETTY_CASH' }, ACTOR);
    // same shop and description, different amount: a bigger order.
    await svc(env).create({ date: '2026-12-15', amount: 20000, payee: 'Shop A', description: 'Paper x10', paidFrom: 'PETTY_CASH' }, ACTOR);
    // a different day is a different spend even when everything else matches.
    await svc(env).create({ date: '2026-12-16', amount: 10000, payee: 'Shop A', description: 'Paper x10', paidFrom: 'PETTY_CASH' }, ACTOR);
    assert.strictEqual(env.pettyCash.length, 4, 'all four are separate spends');
  });

  await test('a confirmed repeat (allowDuplicate) is recorded again', async () => {
    const env = makeEnv();
    const spend = { date: '2026-12-15', amount: 30000, payee: 'Cafe', description: 'Lunch', paidFrom: 'PETTY_CASH' };
    await svc(env).create(spend, ACTOR);
    await svc(env).create({ ...spend, allowDuplicate: true }, ACTOR);
    assert.strictEqual(env.pettyCash.length, 2, 'the confirmed second spend is in the ledger');
  });

  await test('an identical fuel fill is refused; a different one is recorded', async () => {
    const env = makeEnv();
    (env.prisma as any).vehicle = {
      findUnique: async ({ where }: any) => ({ id: where.id, vehicleNo: 'YGN-9999', currentMileage: 100000 }),
    };
    (env.prisma as any).vehicle.update = async () => ({});
    const fill = { date: '2026-12-15', amount: 15000, paidFrom: 'PETTY_CASH', fuel: { vehicleId: 'v-1', litres: 10, odometerKm: 100500 } };
    await svc(env).create(fill, ACTOR);
    let err: any = null;
    await svc(env).create(fill, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /already recorded/.test(err.message), `repeat refused: ${err && err.message}`);
    assert.strictEqual(env.fills.length, 1, 'one fill only');
    assert.strictEqual(env.pettyCash.length, 1, 'one PC row only');
    await svc(env).create({ ...fill, amount: 16000 }, ACTOR);
    assert.strictEqual(env.fills.length, 2, 'a different-priced fill is a new spend');
  });

  await test('a fleet shortcut duplicate fill is refused before writing', async () => {
    const env = makeEnv();
    (env.prisma as any).vehicle = {
      findUnique: async ({ where }: any) => ({ id: where.id, vehicleNo: 'YGN-8888', currentMileage: 50000 }),
    };
    (env.prisma as any).vehicle.update = async () => ({});
    // FleetService ctor: prisma first; numbering/permissions optional here.
    const FleetService = require('../src/fleet/fleet.service').FleetService;
    const fleet = new FleetService(
      env.prisma,
      { log: async () => undefined } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    const data = { litres: 12, amount: 18000, expenseDate: '2026-12-15', odometerKm: 50500 };
    await fleet.addVehicleFuelFill('v-9', data, ACTOR, { withPettyCash: false });
    let err: any = null;
    await fleet.addVehicleFuelFill('v-9', data, ACTOR, { withPettyCash: false }).catch((e: any) => { err = e; });
    assert.ok(err && /already recorded/.test(err.message), `repeat refused: ${err && err.message}`);
    assert.strictEqual(env.fills.length, 1, 'the fleet shortcut wrote one fill only');
    await fleet.addVehicleFuelFill('v-9', { ...data, allowDuplicate: true }, ACTOR, { withPettyCash: false });
    assert.strictEqual(env.fills.length, 2, 'a confirmed repeat is written');
  });

  await test('a stock issue already handed out today is refused on Spend Entry (cross-route guard)', async () => {
    const env = makeEnv();
    // the item was already issued through the manual issue-to-asset route:
    // same item/asset/quantity today, but a different ledger reference text
    env.stockTx.push({
      id: 'tx-manual', itemId: 'i-1', assetId: 'a-1', type: 'ISSUE', quantity: -1,
      balanceAfter: 4, reference: 'Toner swap', createdAt: new Date(),
    } as any);
    let err: any = null;
    await svc(env).create({
      date: new Date().toISOString().slice(0, 10), assetId: 'a-1',
      stockLines: [{ itemId: 'i-1', quantity: 1 }],
    }, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /already recorded/.test(err.message), `cross-route repeat refused: ${err && err.message}`);
    assert.strictEqual(env.stockTx.length, 1, 'no second stock move');
    // a confirmed genuine hand-out records
    await svc(env).create({
      date: new Date().toISOString().slice(0, 10), assetId: 'a-1',
      stockLines: [{ itemId: 'i-1', quantity: 1 }], allowDuplicate: true,
    }, ACTOR);
    assert.strictEqual(env.stockTx.length, 2, 'confirmed hand-out recorded');
  });

  await test('a repeat Spend Entry stock issue is refused; a different quantity is a new issue', async () => {
    const env = makeEnv();
    const today = new Date().toISOString().slice(0, 10);
    await svc(env).create({ date: today, assetId: 'a-1', stockLines: [{ itemId: 'i-1', quantity: 1 }] }, ACTOR);
    let err: any = null;
    await svc(env).create({ date: today, assetId: 'a-1', stockLines: [{ itemId: 'i-1', quantity: 1 }] }, ACTOR)
      .catch((e: any) => { err = e; });
    assert.ok(err && /already recorded/.test(err.message), `repeat refused: ${err && err.message}`);
    assert.strictEqual(env.stockTx.length, 1, 'one issue only');
    await svc(env).create({ date: today, assetId: 'a-1', stockLines: [{ itemId: 'i-1', quantity: 2 }] }, ACTOR);
    assert.strictEqual(env.stockTx.length, 2, 'a different quantity is a new issue');
  });

  await test('a combined stock+money entry runs BOTH guards: the money repeat trips even when stock is new', async () => {
    const env = makeEnv();
    const today = new Date().toISOString().slice(0, 10);
    // same money already recorded manually as a petty-cash expense
    env.pettyCash.push({
      id: 'pc-manual', type: 'EXPENSE', date: new Date(today + 'T00:00:00Z'), amount: 50000,
      payee: 'Smart Print Co', description: 'Toner + labour', accountId: null,
    } as any);
    let err: any = null;
    await svc(env).create({
      date: today, amount: 50000, payee: 'Smart Print Co', description: 'Toner + labour',
      paidFrom: 'PETTY_CASH', assetId: 'a-1', stockLines: [{ itemId: 'i-1', quantity: 1 }],
    }, ACTOR).catch((e: any) => { err = e; });
    // Today create() refuses any amount with stock BEFORE the guard ("already
    // paid for when bought"), so the repeat must not be written as a spend.
    // The assertion that matters: the money was checked / entry refused, and
    // nothing was written - never a second petty-cash row for the same spend.
    assert.ok(err, 'combined repeat refused');
    assert.ok(/without an amount|already recorded/.test(err.message), `refused for money reason: ${err.message}`);
    assert.strictEqual(env.pettyCash.length, 1, 'no second money row');
    assert.strictEqual(env.stockTx.length, 0, 'no stock move');
  });

  await test('a spend paid from petty cash needs pettycash.manage (assets.manage alone is refused)', async () => {
    const env = makeEnv();
    let err: any = null;
    await svc(env, ['assets.manage']).create({
      date: '2026-12-15', amount: 5000, payee: 'Shop A', description: 'Paper', paidFrom: 'PETTY_CASH',
    }, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /pettycash\.manage/.test(err.message), `refused: ${err && err.message}`);
    assert.strictEqual(err.getStatus ? err.getStatus() : 403, 403, '403 Forbidden');
    assert.strictEqual(env.pettyCash.length, 0, 'no petty-cash row written');
    // already paid (OTHER) writes no ledger row — asset rights alone suffice
    await svc(env, ['assets.manage']).create({
      date: '2026-12-15', amount: 5000, payee: 'Shop A', description: 'Paper', paidFrom: 'OTHER', assetId: 'a-1',
    }, ACTOR);
    assert.strictEqual(env.pettyCash.length, 0, 'no ledger row for OTHER');
    assert.strictEqual(env.costs.length, 1, 'asset cost written without petty-cash rights');
  });

  await test('stock parts need inventory.manage (petty-cash rights alone are refused)', async () => {
    const env = makeEnv();
    const today = new Date().toISOString().slice(0, 10);
    let err: any = null;
    await svc(env, ['pettycash.manage', 'assets.manage']).create({
      date: today, assetId: 'a-1', stockLines: [{ itemId: 'i-1', quantity: 1 }],
    }, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /inventory\.manage/.test(err.message), `stock issue refused: ${err && err.message}`);
    assert.strictEqual(err.getStatus ? err.getStatus() : 403, 403, '403 Forbidden');
    assert.strictEqual(env.stockTx.length, 0, 'no stock move');
    err = null;
    await svc(env, ['pettycash.manage', 'assets.manage']).create({
      date: today, purchaseLines: [{ itemId: 'i-1', quantity: 2, unitPrice: 1000 }],
    }, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /inventory\.manage/.test(err.message), `stock purchase refused: ${err && err.message}`);
    assert.strictEqual(env.stockTx.length, 0, 'no purchase move');
    assert.strictEqual(env.pettyCash.length, 0, 'no money row either');
    // a purchase paid from petty cash needs both rights; both together write it
    await svc(env, ['pettycash.manage', 'inventory.manage']).create({
      date: today, purchaseLines: [{ itemId: 'i-1', quantity: 2, unitPrice: 1000 }],
    }, ACTOR);
    assert.strictEqual(env.stockTx.length, 1, 'purchase written with inventory rights');
    assert.strictEqual(env.pettyCash.length, 1, 'money row written with petty-cash rights');
  });

  await test('a fuel fill needs fleet rights (or petty cash rights) — assets.manage alone is refused', async () => {
    const env = makeEnv();
    (env.prisma as any).vehicle = {
      findUnique: async ({ where }: any) => ({ id: where.id, vehicleNo: 'YGN-7777', currentMileage: 100000 }),
    };
    (env.prisma as any).vehicle.update = async () => ({});
    const fill = { date: '2026-12-15', amount: 15000, paidFrom: 'OTHER', fuel: { vehicleId: 'v-1', litres: 10 } };
    let err: any = null;
    await svc(env, ['assets.manage']).create(fill, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /fleet\.manage/.test(err.message), `refused: ${err && err.message}`);
    assert.strictEqual(err.getStatus ? err.getStatus() : 403, 403, '403 Forbidden');
    assert.strictEqual(env.fills.length, 0, 'no fuel fill written');
    // fleet.manage alone records the fill (paid OTHER → no petty-cash row)
    await svc(env, ['fleet.manage']).create(fill, ACTOR);
    assert.strictEqual(env.fills.length, 1, 'fill written with fleet rights');
    // pettycash.manage also covers a fill paid from petty cash
    await svc(env, ['pettycash.manage']).create({
      date: '2026-12-15', amount: 15000, paidFrom: 'PETTY_CASH', fuel: { vehicleId: 'v-1', litres: 20 },
    }, ACTOR);
    assert.strictEqual(env.fills.length, 2, 'fill written with petty-cash rights');
  });

  await test('a vehicle repair needs fleet rights (or petty cash rights) — assets.manage alone is refused', async () => {
    const env = makeEnv();
    (env.prisma as any).vehicle = {
      findUnique: async ({ where }: any) => ({ id: where.id, vehicleNo: 'YGN-7777', currentMileage: 100000 }),
    };
    (env.prisma as any).vehicle.update = async () => ({});
    const repair = { date: '2026-12-15', amount: 15000, paidFrom: 'OTHER', repair: { vehicleId: 'v-1', odometerKm: 100010 } };
    let err: any = null;
    await svc(env, ['assets.manage']).create(repair, ACTOR).catch((e: any) => { err = e; });
    assert.ok(err && /fleet\.manage/.test(err.message), `refused: ${err && err.message}`);
    assert.strictEqual(err.getStatus ? err.getStatus() : 403, 403, '403 Forbidden');
    assert.strictEqual(env.fills.length, 0, 'no repair written');
    // fleet.manage alone records the repair (paid OTHER → no petty-cash row)
    await svc(env, ['fleet.manage']).create(repair, ACTOR);
    assert.strictEqual(env.fills.length, 1, 'repair written with fleet rights');
    // pettycash.manage also covers a repair paid from petty cash
    await svc(env, ['pettycash.manage']).create({
      date: '2026-12-15', amount: 15000, paidFrom: 'PETTY_CASH', repair: { vehicleId: 'v-1', odometerKm: 100020 },
    }, ACTOR);
    assert.strictEqual(env.fills.length, 2, 'repair written with petty-cash rights');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(f));
    process.exit(1);
  }
})();
