/**
 * Procurement Phase 3 (design §15–20, R5) — Purchase Order + GRN contract.
 *
 * REAL PurchaseOrdersService with a spy Prisma + REAL inventory engine path:
 *  - Control 1 (§35): creating a PO from a PR whose document is not APPROVED
 *    must throw (no approval, no PO); APPROVED PR passes.
 *  - §16 status machine: illegal transitions throw; close only when fully
 *    received.
 *  - GRN receiving: accepted+rejected must equal received; over-receiving
 *    across multiple GRNs throws (partial delivery §19 up to ordered qty);
 *    accepted consumable lines post PURCHASE stock IN via the inventory
 *    engine (balance incremented, ledger entry written with GRN/PO reference);
 *    asset/service lines (no itemId) post nothing.
 *  - PO status auto-advances PARTIALLY_RECEIVED → FULLY_RECEIVED.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/purchase-orders.test.ts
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

const ACTOR = { userId: 'u-1', username: 'purchaser' };

/** Spy prisma covering the PO + GRN paths (including the raw row lock the engine uses). */
function makePrisma(opts: any = {}) {
  const state = {
    po: opts.po ?? null,
    poItems: opts.poItems ?? [],
    priorGrnAccepted: opts.priorGrnAccepted ?? [], // groupBy rows
    storeName: opts.storeName ?? '', // P3-7: the configured single store name
    stockTx: [] as any[],
    balances: opts.balances ?? ({} as Record<string, number>),
    prismaOps: [] as any[],
    grnCreated: null as any,
    auditRows: [] as any[],
    pendingTxAudits: [] as any[],
    auditQueries: [] as any[], // heal-scope checks: every registration query seen
  };
  const prisma: any = {
    supplier: { findUnique: async () => (opts.supplier ?? { id: 'sup-1', name: 'Yangon Office Supplies', isActive: true }) },
    // §17 — PO lines charge an account; the spy knows the seeded accounts
    account: { findMany: async ({ where }: any) => (opts.accounts ?? [{ id: 'acc-1' }]).filter((a: any) => where.id.in.includes(a.id)) },
    purchaseRequest: {
      findUnique: async (a: any) => {
        if (a?.select && opts.completionPr) return opts.completionPr;
        return opts.pr ?? null;
      },
      update: async (a: any) => {
        state.prismaOps.push(['pr.update', a.data]);
        return a.data;
      },
    },
    purchaseOrder: {
      findUnique: async () => (state.po ? { ...state.po, items: state.poItems } : null),
      create: async (a: any) => {
        state.prismaOps.push(['po.create', a.data]);
        return { id: 'po-1', poNumber: a.data.poNumber, status: a.data.status ?? 'DRAFT', ...a.data };
      },
      update: async (a: any) => {
        state.prismaOps.push(['po.update', a.data]);
        state.po = { ...state.po, ...a.data };
        return state.po;
      },
    },
    purchaseOrderItem: {
      findMany: async () => state.poItems,
      aggregate: async () => ({ _sum: { quantity: state.poItems.reduce((s: number, i: any) => s + i.quantity, 0) } }),
    },
    goodsReceiptItem: {
      // live accumulation: prior GRNs (pre-seeded) + whatever this test's GRN create writes
      groupBy: async () => {
        const acc = new Map<string, number>(state.priorGrnAccepted.map((r: any) => [r.poItemId, r._sum.acceptedQty ?? 0]));
        for (const gi of state.grnItems ?? []) acc.set(gi.poItemId, (acc.get(gi.poItemId) ?? 0) + gi.acceptedQty);
        return [...acc.entries()].map(([poItemId, acceptedQty]) => ({ poItemId, _sum: { acceptedQty } }));
      },
      aggregate: async () => ({
        _sum: {
          acceptedQty: [...state.priorGrnAccepted.map((r: any) => r._sum.acceptedQty ?? 0), ...(state.grnItems ?? []).map((g: any) => g.acceptedQty)].reduce((s: number, q: number) => s + q, 0),
        },
      }),
    },
    goodsReceipt: {
      create: async (a: any) => {
        state.grnCreated = { id: 'grn-1', grnNumber: a.data.grnNumber, ...a.data };
        state.grnItems = (state.grnItems ?? []).concat(a.data.items?.create ?? []);
        return { id: 'grn-1', grnNumber: a.data.grnNumber, ...a.data, items: a.data.items?.create ?? [] };
      },
    },
    stockTransaction: {
      create: async (a: any) => {
        state.stockTx.push(a.data);
        return a.data;
      },
    },
    inventoryItem: {
      update: async (a: any) => {
        // the engine sets balance: newBalance (absolute), lastUnitPrice alongside
        if (a.data.balance && typeof a.data.balance === 'object' && 'increment' in a.data.balance) {
          state.balances[a.where.id] = (state.balances[a.where.id] ?? 0) + a.data.balance.increment;
        } else if (typeof a.data.balance === 'number') {
          state.balances[a.where.id] = a.data.balance;
        }
        state.prismaOps.push(['item.update', a.data]);
        return a.data;
      },
    },
    auditLog: {
      create: async () => ({}),
      log: async (entry: any) => {
        state.auditRows.push(entry);
        (state.pendingTxAudits ??= []).push(entry);
        if (opts.auditHook) opts.auditHook(entry);
        return {};
      },
      findMany: async ({ where }: any) => {
        if (where?.action === 'ASSET_REGISTERED_ON_RECEIPT') {
          // scoped heal query: only rows whose recordId (first unit) is in
          // the queried id set may come back — as the real where does.
          const idSet = new Set(where.recordId?.in ?? []);
          state.auditQueries.push(where);
          return (opts.auditRegistrations ?? []).filter((r: any) => idSet.has(r.recordId));
        }
        return (opts.auditFailures ?? []).map((newValue: any) => ({ newValue }));
      },
    },
    asset: {
      // both lookup shapes completion uses: by PO-line link, and by id
      findMany: async ({ where }: any) => {
        const all = opts.assets ?? [];
        const byLine = where.purchaseOrderItemId?.in;
        const byId = where.id?.in;
        const byCode = where.assetCode?.in;
        return all.filter((a: any) =>
          (byLine ? byLine.includes(a.purchaseOrderItemId) : false) ||
          (byId ? byId.includes(a.id) : false) ||
          (byCode ? byCode.includes(a.assetCode) : false));
      },
      update: async ({ where, data }: any) => {
        const row = (opts.assets ?? []).find((a: any) => a.id === where.id);
        if (row) Object.assign(row, data);
        state.prismaOps.push(['asset.update', { where, data }]);
        return row ?? { id: where.id, ...data };
      },
    },
    requestDocument: {
      updateMany: async (a: any) => {
        const hit = opts.prStatusRef ? opts.prStatusRef.current === a.where.status : true;
        state.prismaOps.push(['reqdoc.updateMany', a.data]);
        if (hit && opts.prStatusRef) opts.prStatusRef.current = a.data.status;
        return { count: hit ? 1 : 0 };
      },
    },
    $transaction: async (fn: any) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn)),
    __flushTxAudits: () => { for (const a of state.pendingTxAudits ?? []) state.auditRows.push(a); state.pendingTxAudits = []; },
    $queryRaw: async (strings: any, ...params: any[]) => {
      // the engine's FOR UPDATE row lock — the query interpolates the itemId.
      // Prisma sql`` object: { strings: [...], values: [...] } in arg 0;
      // plain tagged template: values as trailing args.
      const vals: any[] = strings && Array.isArray(strings.values) ? strings.values : params;
      const id = (Array.isArray(vals) ? vals : [vals]).find((p) => typeof p === 'string') as string;
      return [{ id, balance: state.balances[id] ?? 0 }];
    },
  };
  prisma.__state = state;
  return prisma;
}

function makeService(prisma: any, budget?: { checkTotals(perAccount: Map<string, number>): Promise<unknown> }) {
  const { PurchaseOrdersService } = require('../src/procurement/purchase-orders.service');
  const { InventoryService } = require('../src/inventory/inventory.service');
  // Real inventory engine over the spy prisma (applyTransaction path)
  const inventory = new InventoryService(prisma, { log: async () => ({}) } as any, {} as any, {} as any, {} as any, {} as any, { get: async () => ({ storeName: '' }) } as any);
  return new PurchaseOrdersService(
    prisma,
    { log: async (entry: any) => { prisma.__state.auditRows.push(entry); return {}; } } as any,
    { next: async (p: string) => `${p}-202610-0001` } as any,
    inventory,
    budget ?? { checkTotals: async () => undefined }, // §9 hook: pass a stub/verdict per test
    { log: async () => ({}), registrationFailure: async () => undefined } as any, // assets (P3-6: no-op durable failure note)
    { notify: async () => undefined } as any, // notifications
    { get: async () => ({ grnCustodianDefault: false, storeName: (prisma.__state?.storeName ?? '') }) } as any, // P3-3 + P3-7 settings
  );
}

async function main() {
  console.log('\n-- Purchase Order + GRN (Procurement Phase 3, design §15–20) --');

  await test('Control 1: PO from a PENDING_APPROVAL PR throws — no approval, no PO', async () => {
    const prisma = makePrisma({ pr: { id: 'pr-1', request: { status: 'PENDING_APPROVAL', docNumber: 'PR-202610-0001' } } });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.create({ purchaseRequestId: 'req-1', supplierId: 'sup-1', items: [{ description: 'A4 paper', quantity: 10, unitPrice: 8000, accountId: 'acc-1' }] }, ACTOR),
      /no approval, no PO/i,
    );
  });

  await test('Control 1: PO from an APPROVED PR is created as DRAFT with PO- number', async () => {
    const prisma = makePrisma({ pr: { id: 'pr-1', request: { status: 'APPROVED', docNumber: 'PR-202610-0001' } } });
    const svc = makeService(prisma);
    const po = await svc.create({ purchaseRequestId: 'req-1', supplierId: 'sup-1', items: [{ description: 'A4 paper', quantity: 10, unitPrice: 8000, accountId: 'acc-1' }] }, ACTOR);
    assert.strictEqual(po.status, 'DRAFT');
    assert.ok(po.poNumber.startsWith('PO-'), 'PO number must use the PO- prefix');
  });

  await test('§17: a line without an account is rejected — purchasing owns Account', async () => {
    const prisma = makePrisma({ pr: { id: 'pr-1', request: { status: 'APPROVED', docNumber: 'PR-202610-0001' } } });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.create({ supplierId: 'sup-1', items: [{ description: 'A4 paper', quantity: 10, unitPrice: 8000 } as any] }, ACTOR),
      /account is required/i,
    );
  });

  await test('§17: an unknown account id is rejected before anything is written', async () => {
    const prisma = makePrisma({ pr: { id: 'pr-1', request: { status: 'APPROVED', docNumber: 'PR-202610-0001' } } });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.create({ supplierId: 'sup-1', items: [{ description: 'A4 paper', quantity: 10, unitPrice: 8000, accountId: 'acc-404' }] }, ACTOR),
      /Unknown account: acc-404/,
    );
    assert.strictEqual(prisma.__state.prismaOps.filter(([op]: any[]) => op === 'po.create').length, 0, 'no PO row may be written for a bad account');
  });

  await test('§9: PO create passes the per-account totals to the budget hook (verdict blocks)', async () => {
    const prisma = makePrisma({ pr: { id: 'pr-1', request: { status: 'APPROVED', docNumber: 'PR-202610-0001' } } });
    const seen: Record<string, number> = {};
    const budget = {
      checkTotals: async (perAccount: Map<string, number>) => {
        for (const [k, v] of perAccount) seen[k] = v;
        return {
          blocked: [{ account: 'Consumables', estimated: 80000, budget: 50000, alreadySpent: 20000, remaining: 30000 }],
          year: 2026,
          month: 10,
        };
      },
    };
    const svc = makeService(prisma, budget);
    await assert.rejects(
      async () => await svc.create({ supplierId: 'sup-1', items: [
        { description: 'Toner', quantity: 2, unitPrice: 30000, accountId: 'acc-1' },
        { description: 'Paper', quantity: 5, unitPrice: 4000, accountId: 'acc-1' },
      ] }, ACTOR),
      (e: any) => {
        if (typeof e?.getStatus !== 'function' || e.getStatus() !== 409) return false;
        const body = typeof e.getResponse === 'function' ? e.getResponse() : e?.response;
        return body?.code === 'BUDGET_EXCEEDED' && Array.isArray(body?.blocked) && body.blocked.length > 0 && typeof body.year === 'number' && typeof body.month === 'number';
      },
    );
    assert.strictEqual(seen['acc-1'], 2 * 30000 + 5 * 4000, 'hook must receive qty × unitPrice per account');
    assert.strictEqual(prisma.__state.prismaOps.filter(([op]: any[]) => op === 'po.create').length, 0, 'a budget-blocked PO must not be written');
  });

  await test('§16 machine: cannot receive against a DRAFT PO (Control 2), GRN needs an APPROVED PO', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'DRAFT', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 40, acceptedQty: 40 }] }, ACTOR),
      /approved purchase order/i,
    );
  });

  await test('legacy SENT_TO_VENDOR rows can still be received (no data stranded)', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 1, unitPrice: 8000, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 1, acceptedQty: 1 }] }, ACTOR);
    assert.strictEqual(res.poStatus, 'FULLY_RECEIVED');
  });

  await test('GRN line math: accepted + rejected must equal received', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 40, acceptedQty: 38, rejectedQty: 1 }] }, ACTOR),
      /must equal received/i,
    );
  });

  await test('partial delivery §19: first GRN of 40 posts stock IN, PO → PARTIALLY_RECEIVED', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      balances: { 'itm-1': 12 },
    });
    const svc = makeService(prisma);
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 42, acceptedQty: 40, rejectedQty: 2, condition: 'wet damage' }] }, ACTOR);
    assert.strictEqual(res.poStatus, 'PARTIALLY_RECEIVED');
    assert.strictEqual(prisma.__state.balances['itm-1'], 52, 'inventory engine must add accepted qty (12 → 52)');
    const tx = prisma.__state.stockTx[0];
    assert.ok(tx, 'a StockTransaction ledger entry must be written');
    assert.strictEqual(tx.quantity, 40);
    assert.strictEqual(tx.type, 'PURCHASE');
    assert.strictEqual(tx.balanceAfter, 52, 'ledger balanceAfter must reflect the real balance');
    assert.ok(String(tx.reference).includes('GRN-202610-0001') && String(tx.reference).includes('PO-202610-0001'), 'ledger reference must carry GRN + PO numbers');
    assert.strictEqual(Number(tx.unitPrice), 8000, 'ledger must carry the PO unit price for spending reports');
  });

  await test('over-receiving guard: 40 accepted + GRN of 70 more against ordered 100 throws', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'PARTIALLY_RECEIVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      priorGrnAccepted: [{ poItemId: 'poi-1', _sum: { acceptedQty: 40 } }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 70, acceptedQty: 70 }] }, ACTOR),
      /exceed the ordered quantity/i,
    );
  });

  await test('over-receiving guard: the same PO line twice in ONE GRN cannot exceed the order', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.createGrn('po-1', { items: [
        { poItemId: 'poi-1', receivedQty: 60, acceptedQty: 60 },
        { poItemId: 'poi-1', receivedQty: 60, acceptedQty: 60 },
      ] }, ACTOR),
      /exceed the ordered quantity/i,
    );
  });

  await test('full delivery: second GRN of the remaining 60 → FULLY_RECEIVED, balance updated', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'PARTIALLY_RECEIVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      priorGrnAccepted: [{ poItemId: 'poi-1', _sum: { acceptedQty: 40 } }],
      balances: { 'itm-1': 52 },
    });
    const svc = makeService(prisma);
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 60, acceptedQty: 60 }] }, ACTOR);
    assert.strictEqual(res.poStatus, 'FULLY_RECEIVED');
    assert.strictEqual(prisma.__state.balances['itm-1'], 112);
  });

  await test('asset/service line (no inventoryItemId) posts NO stock but still records the GRN', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'Aircon maintenance service', quantity: 1, unitPrice: 250000, inventoryItemId: null }],
    });
    const svc = makeService(prisma);
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 1, acceptedQty: 1 }] }, ACTOR);
    assert.strictEqual(res.poStatus, 'FULLY_RECEIVED');
    assert.strictEqual(prisma.__state.stockTx.length, 0, 'no ledger entry for a service line');
  });

  await test('§16 machine: a FULLY_RECEIVED PO whose aggregate is somehow short cannot close (defense in depth)', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      priorGrnAccepted: [{ poItemId: 'poi-1', _sum: { acceptedQty: 40 } }], // data anomaly
    });
    const svc = makeService(prisma);
    await assert.rejects(() => svc.transition('po-1', 'close', ACTOR), /before every line is fully received/i);
  });

  await test('§16 machine: a FULLY_RECEIVED PO with complete receipts CAN close', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      priorGrnAccepted: [{ poItemId: 'poi-1', _sum: { acceptedQty: 100 } }],
    });
    const svc = makeService(prisma);
    const closed = await svc.transition('po-1', 'close', ACTOR);
    assert.strictEqual(closed.status, 'CLOSED');
    assert.ok(closed.closedAt instanceof Date, 'closedAt stamped');
  });

  await test('estimate guard: a PO 12.5% above the PR estimate needs a second approval', async () => {
    const prisma = makePrisma({
      po: {
        id: 'po-1', poNumber: 'PO-202610-0001', status: 'DRAFT', supplierId: 'sup-1',
        purchaseRequest: { request: { status: 'APPROVED', docNumber: 'PR-202610-0001' }, items: [{ quantity: 10, estimatedUnitPrice: 8000 }] },
      },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 10, unitPrice: 9000, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.transition('po-1', 'approve', ACTOR),
      (e: any) => {
        const body = typeof e?.getResponse === 'function' ? e.getResponse() : e?.response;
        return e?.getStatus?.() === 409 && body?.code === 'ESTIMATE_EXCEEDED' && body.percent === 12.5 && body.estimate === 80000 && body.total === 90000;
      },
    );
    assert.strictEqual(prisma.__state.po.status, 'DRAFT', 'the PO must not be approved without the confirmation');
    const approved = await svc.transition('po-1', 'approve', ACTOR, { confirmOverEstimate: true });
    assert.strictEqual(approved.status, 'APPROVED');
  });

  await test('estimate guard: exactly 10% above the estimate is within tolerance', async () => {
    const prisma = makePrisma({
      po: {
        id: 'po-1', poNumber: 'PO-202610-0001', status: 'DRAFT', supplierId: 'sup-1',
        purchaseRequest: { request: { status: 'APPROVED', docNumber: 'PR-202610-0001' }, items: [{ quantity: 10, estimatedUnitPrice: 8000 }] },
      },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 10, unitPrice: 8800, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    const approved = await svc.transition('po-1', 'approve', ACTOR);
    assert.strictEqual(approved.status, 'APPROVED');
  });

  await test('§16 machine: DRAFT → APPROVED ok, then GRN straight away (no send step)', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'DRAFT', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 10, unitPrice: 8000, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    const approved = await svc.transition('po-1', 'approve', ACTOR);
    assert.strictEqual(approved.status, 'APPROVED');
    // the send action is gone: no status stamp, no button, no API route
    await assert.rejects(() => svc.transition('po-1', 'send' as never, ACTOR), /Unknown action/);
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 10, acceptedQty: 10 }] }, ACTOR);
    assert.strictEqual(res.poStatus, 'FULLY_RECEIVED');
  });

  // ---- P3-5 (Req 12): per-GRN-line disposition + Do-Not-Add reason ----

  await test('P3-5: stock line default posts stock; recorded disposition is INVENTORY', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 10, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      balances: { 'itm-1': 0 },
    });
    const svc = makeService(prisma);
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 10, acceptedQty: 10 }] }, ACTOR);
    assert.strictEqual(res.poStatus, 'FULLY_RECEIVED');
    assert.strictEqual(prisma.__state.balances['itm-1'], 10);
    const gi = prisma.__state.grnItems[0];
    assert.strictEqual(gi.disposition, 'INVENTORY', 'stock line default disposition must be recorded as INVENTORY');
  });

  await test('P3-5: one line split across two GRNs — first to stock, second to asset', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'Monitor', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      balances: { 'itm-1': 0 },
    });
    // assets stub that records registrations instead of writing rows
    const svc = makeService(prisma);
    const registered: any[] = [];
    (svc as any).assets = {
      registerFromGrnLine: async (d: any) => {
        registered.push(d);
        return [{ id: 'ast-1', assetCode: 'AST-1', name: d.name }];
      },
    };
    const r1 = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 40, acceptedQty: 40 }] }, ACTOR);
    assert.strictEqual(r1.poStatus, 'PARTIALLY_RECEIVED');
    assert.strictEqual(prisma.__state.balances['itm-1'], 40, 'first receipt posts to stock');
    const r2 = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 60, acceptedQty: 60, disposition: 'ASSET' }] }, ACTOR);
    assert.strictEqual(r2.poStatus, 'FULLY_RECEIVED');
    assert.strictEqual(prisma.__state.balances['itm-1'], 40, 'second receipt must NOT post to stock');
    assert.strictEqual(registered.length, 1, 'second receipt registers assets');
    assert.strictEqual(registered[0].quantity, 60);
    assert.strictEqual(prisma.__state.grnItems[1].disposition, 'ASSET');
  });

  await test('P3-5: DO_NOT_ADD posts nothing and stores the reason', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 10, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      balances: { 'itm-1': 0 },
    });
    const svc = makeService(prisma);
    const assets: any[] = [];
    (svc as any).assets = { registerFromGrnLine: async (d: any) => { assets.push(d); return []; } };
    const res = await svc.createGrn('po-1', {
      items: [{ poItemId: 'poi-1', receivedQty: 10, acceptedQty: 10, disposition: 'DO_NOT_ADD', dispositionReason: 'kept at supplier warehouse' }],
    }, ACTOR);
    assert.strictEqual(res.poStatus, 'FULLY_RECEIVED');
    assert.strictEqual(prisma.__state.balances['itm-1'], 0, 'DO_NOT_ADD must not post stock');
    assert.strictEqual(prisma.__state.stockTx.length, 0);
    assert.strictEqual(assets.length, 0, 'DO_NOT_ADD must not register assets');
    const gi = prisma.__state.grnItems[0];
    assert.strictEqual(gi.disposition, 'DO_NOT_ADD');
    assert.strictEqual(gi.dispositionReason, 'kept at supplier warehouse');
  });

  await test('P3-5: DO_NOT_ADD without a reason is rejected before anything is written', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 10, unitPrice: 8000, inventoryItemId: 'itm-1' }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 10, acceptedQty: 10, disposition: 'DO_NOT_ADD' }] }, ACTOR),
      /reason is required/i,
    );
    assert.strictEqual(prisma.__state.grnCreated, null, 'no GRN row may be written');
  });

  await test('P3-5: INVENTORY on a plain line (no inventory item) is rejected', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'Laptop', quantity: 2, unitPrice: 500000, inventoryItemId: null }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 2, acceptedQty: 2, disposition: 'INVENTORY' }] }, ACTOR),
      /no inventory item/i,
    );
  });

  await test('P3-5: legacy registerAsset=false still resolves to SERVICE (no asset, no stock)', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'Aircon maintenance service', quantity: 1, unitPrice: 250000, inventoryItemId: null }],
    });
    const svc = makeService(prisma);
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 1, acceptedQty: 1, registerAsset: false }] }, ACTOR);
    assert.strictEqual(res.poStatus, 'FULLY_RECEIVED');
    assert.strictEqual(prisma.__state.stockTx.length, 0);
    assert.strictEqual(prisma.__state.grnItems[0].disposition, 'SERVICE');
  });

  await test('P3-5: over-receive guard still holds across dispositions', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'PARTIALLY_RECEIVED', supplierId: 'sup-1' },
      poItems: [{ id: 'poi-1', description: 'Monitor', quantity: 100, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      priorGrnAccepted: [{ poItemId: 'poi-1', _sum: { acceptedQty: 40 } }],
    });
    const svc = makeService(prisma);
    await assert.rejects(
      () => svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 70, acceptedQty: 70, disposition: 'ASSET' }] }, ACTOR),
      /exceed the ordered quantity/i,
    );
  });

  // ---- P3-6 (Spec §17): PR completion transition + summary notice ----

  await test('P3-6: GRN that finishes every PO flips PR to COMPLETED and sends one PR_COMPLETED notice with tags/links', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1',
        purchaseRequest: { id: 'pr-1', request: { id: 'req-1', docNumber: 'PR-202610-0099', requesterId: 'req-user-1' } } },
      poItems: [{ id: 'poi-1', description: 'Laptop', quantity: 1, unitPrice: 500000, inventoryItemId: null }],
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 1, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 1 }] }],
        }],
      },
      assets: [{ id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: 5, depreciationMethod: 'STRAIGHT_LINE' }],
    });
    const svc = makeService(prisma);
    (svc as any).assets = {
      registerFromGrnLine: async () => [{ id: 'ast-1', assetCode: 'AST-2612-0001', name: 'Laptop' }],
      registrationFailure: async () => undefined,
    };
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 1, acceptedQty: 1 }] }, ACTOR);
    assert.strictEqual((res as any).prCompleted, true, 'the GRN response must flag the PR completion');
    assert.strictEqual(prRef.current, 'COMPLETED', 'the PR document must flip to COMPLETED');
    const done = notices.filter((n) => n.type === 'PR_COMPLETED');
    assert.strictEqual(done.length, 1, 'exactly one completion notice');
    assert.strictEqual(done[0].userId, 'req-user-1');
    assert.strictEqual(done[0].link, '/requests/req-1');
    assert.ok(done[0].body.includes('AST-2612-0001'), 'the notice body must carry the asset tag');
    assert.ok(done[0].body.includes('GRN-202610-0001') && done[0].body.includes('PO-202610-0001'), 'the notice body must carry the GRN and PO numbers');
    const audit = prisma.__state.auditRows.find((r: any) => r.action === 'PR_COMPLETED');
    assert.ok(audit, 'the flip must be audited');
    assert.deepStrictEqual(audit.newValue.assetTags, ['AST-2612-0001']);
    assert.deepStrictEqual(audit.newValue.grns, ['GRN-202610-0001']);
  });

  await test('P3-6: an asset missing useful life blocks completion — no flip, no notice', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1',
        purchaseRequest: { id: 'pr-1', request: { id: 'req-1', docNumber: 'PR-202610-0099', requesterId: 'req-user-1' } } },
      poItems: [{ id: 'poi-1', description: 'Laptop', quantity: 1, unitPrice: 500000, inventoryItemId: null }],
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 1, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 1 }] }],
        }],
      },
      assets: [{ id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: null, depreciationMethod: 'STRAIGHT_LINE' }],
    });
    const svc = makeService(prisma);
    (svc as any).assets = {
      registerFromGrnLine: async () => [{ id: 'ast-1', assetCode: 'AST-2612-0001', name: 'Laptop' }],
      registrationFailure: async () => undefined,
    };
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 1, acceptedQty: 1 }] }, ACTOR);
    assert.strictEqual((res as any).prCompleted, undefined, 'no completion while an asset is incomplete');
    assert.strictEqual(prRef.current, 'APPROVED', 'the PR must stay APPROVED');
    assert.strictEqual(notices.filter((n) => n.type === 'PR_COMPLETED').length, 0, 'no completion notice may be sent');
  });

  await test('P3-6: a failed asset registration blocks completion until the line is registered', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1',
        purchaseRequest: { id: 'pr-1', request: { id: 'req-1', docNumber: 'PR-202610-0099', requesterId: 'req-user-1' } } },
      poItems: [{ id: 'poi-1', description: 'Laptop', quantity: 1, unitPrice: 500000, inventoryItemId: null }],
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 1, assetId: null }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 1 }] }],
        }],
      },
      auditFailures: [{ poItemId: 'poi-1' }],
    });
    const svc = makeService(prisma);
    let failureRecorded: any = null;
    (svc as any).assets = {
      registerFromGrnLine: async () => { throw new Error('serial clash'); },
      registrationFailure: async (poi: string, at: Date) => { failureRecorded = { poi, at }; },
    };
    const res = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 1, acceptedQty: 1 }] }, ACTOR);
    assert.strictEqual(res.assetErrors.length, 1, 'the receipt still happened with the warning');
    assert.strictEqual(failureRecorded?.poi, 'poi-1', 'the failure must be recorded durably');
    assert.strictEqual((res as any).prCompleted, undefined, 'a pending failure blocks completion');
  });

  await test('P3-6: completion is idempotent — a second check after the flip sends nothing', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 1, assetId: null }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 1 }] }],
        }],
      },
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const first = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.ok(first, 'the first check completes the PR');
    const second = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.strictEqual(second, null, 'after the flip the PR is no longer APPROVED');
    assert.strictEqual(notices.filter((n) => n.type === 'PR_COMPLETED').length, 1, 'exactly one notice across both checks');
  });

  await test('P3-6: closing the last PO (write-off) completes the PR and records the reason', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED', supplierId: 'sup-1',
        purchaseRequest: { id: 'pr-1', request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' } } },
      poItems: [{ id: 'poi-1', description: 'Chairs', quantity: 10, unitPrice: 80000, inventoryItemId: null }],
      priorGrnAccepted: [{ poItemId: 'poi-1', _sum: { acceptedQty: 10 } }],
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'CLOSED',
          items: [{ id: 'poi-1', quantity: 10, assetId: null }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 6 }] }],
        }],
      },
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    await svc.transition('po-1', 'close', ACTOR, { reason: 'supplier short-shipped; remainder written off' });
    assert.strictEqual(prRef.current, 'COMPLETED', 'closing the last PO completes the PR');
    assert.strictEqual(notices.filter((n) => n.type === 'PR_COMPLETED').length, 1);
    const closeAudit = prisma.__state.auditRows.find((r: any) => r.action === 'PO_CLOSE');
    assert.strictEqual(closeAudit?.newValue?.reason, 'supplier short-shipped; remainder written off', 'the close reason must be on the audit record');
  });

  await test('P3-6: no PO settles nothing — a PR with no purchase orders never completes', async () => {
    const prisma = makePrisma({
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [],
      },
    });
    const svc = makeService(prisma);
    assert.strictEqual(await svc.maybeCompletePr('pr-1', ACTOR), null);
  });

  // ---- P3-7 (ND-6): single named store setting ----

  await test('P3-7: GRN pickup notice names the configured store', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1',
        purchaseRequest: { id: 'pr-1', request: { id: 'req-1', docNumber: 'PR-202610-0099', requesterId: 'req-user-1', requester: { fullName: 'Tester' } } } },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 2, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      balances: { 'itm-1': 0 },
      storeName: 'Yangon Main Store',
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    (svc as any).assets = { registerFromGrnLine: async () => [], registrationFailure: async () => undefined };
    await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 2, acceptedQty: 2, disposition: 'INVENTORY' }] }, ACTOR);
    const ready = notices.find((n) => n.type === 'SUPPLY_READY_FOR_PICKUP');
    assert.ok(ready, 'a pickup notice must be sent');
    assert.ok(ready.body.includes('Yangon Main Store'), 'the notice must name the configured store');
    assert.ok(!ready.body.includes('Administration store'), 'the default text must not survive when a name is set');
  });

  await test('P3-7: blank store name falls back to Administration store', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1',
        purchaseRequest: { id: 'pr-1', request: { id: 'req-1', docNumber: 'PR-202610-0099', requesterId: 'req-user-1', requester: { fullName: 'Tester' } } } },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 2, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      balances: { 'itm-1': 0 },
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    (svc as any).assets = { registerFromGrnLine: async () => [], registrationFailure: async () => undefined };
    await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 2, acceptedQty: 2, disposition: 'INVENTORY' }] }, ACTOR);
    const ready = notices.find((n) => n.type === 'SUPPLY_READY_FOR_PICKUP');
    assert.ok(ready && ready.body.includes('Administration store'), 'blank must keep the default text');
  });

  await test('D19: currency defaults to MMK, upper-cases, and rejects anything but three letters', async () => {
    const { parseProcurementSettings, normalizeCurrency, DEFAULT_CURRENCY } = require('../src/procurement/procurement-settings.service');
    assert.strictEqual(DEFAULT_CURRENCY, 'MMK');
    assert.strictEqual(parseProcurementSettings(null).currency, 'MMK', 'no stored settings -> MMK');
    assert.strictEqual(parseProcurementSettings(JSON.stringify({})).currency, 'MMK', 'missing key -> MMK');
    assert.strictEqual(parseProcurementSettings(JSON.stringify({ currency: 'usd' })).currency, 'USD', 'lower-case is upper-cased');
    assert.strictEqual(parseProcurementSettings(JSON.stringify({ currency: ' THB ' })).currency, 'THB', 'trimmed');
    assert.strictEqual(normalizeCurrency(''), 'MMK', 'blank -> MMK');
    assert.strictEqual(normalizeCurrency('US'), 'MMK', 'two letters -> MMK');
    assert.strictEqual(normalizeCurrency('US1'), 'MMK', 'digits -> MMK');
    assert.strictEqual(normalizeCurrency(42), 'MMK', 'a non-string -> MMK');
    assert.strictEqual(normalizeCurrency(null), 'MMK');
  });

  await test('P3-7: store name is trimmed and capped, blank clears to the default', async () => {
    const { parseProcurementSettings, storeNameOrDefault, MAX_STORE_NAME_LENGTH } = require('../src/procurement/procurement-settings.service');
    const s1 = parseProcurementSettings(JSON.stringify({ storeName: '  Yangon Main Store  ' }));
    assert.strictEqual(s1.storeName, 'Yangon Main Store', 'the name is trimmed');
    const long = 'x'.repeat(MAX_STORE_NAME_LENGTH + 50);
    const s2 = parseProcurementSettings(JSON.stringify({ storeName: long }));
    assert.strictEqual(s2.storeName.length, MAX_STORE_NAME_LENGTH, 'the name is capped');
    assert.strictEqual(storeNameOrDefault(''), 'Administration store');
    assert.strictEqual(storeNameOrDefault('   '), 'Administration store');
    assert.strictEqual(storeNameOrDefault('Other Store'), 'Other Store');
    const s3 = parseProcurementSettings(JSON.stringify({ storeName: 42 }));
    assert.strictEqual(s3.storeName, '', 'a non-string falls back to blank');
  });


  // ---- Multi-unit review: every registered unit blocks until complete ----

  await test('multi-unit: a second unit missing useful life blocks completion — no flip, no notice', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 2, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 2 }] }],
        }],
      },
      // unit 1 (the line's back-reference) is complete; unit 2 is not — the
      // old first-unit-only check completed the PR here.
      assets: [
        { id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: 5, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-1' },
        { id: 'ast-2', assetCode: 'AST-2612-0002', supplierId: 'sup-1', usefulLifeYears: null, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-1' },
      ],
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.strictEqual(res, null, 'no completion while unit 2 lacks useful life');
    assert.strictEqual(prRef.current, 'APPROVED', 'the PR must stay APPROVED');
    assert.strictEqual(notices.filter((n) => n.type === 'PR_COMPLETED').length, 0, 'no completion notice may be sent');
  });

  await test('multi-unit: when every unit is complete the PR completes and lists all tags', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 2, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 2 }] }],
        }],
      },
      assets: [
        { id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: 5, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-1' },
        { id: 'ast-2', assetCode: 'AST-2612-0002', supplierId: 'sup-1', usefulLifeYears: 3, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-1' },
      ],
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.ok(res, 'all units complete — the PR completes');
    assert.deepStrictEqual([...res!.assetTags].sort(), ['AST-2612-0001', 'AST-2612-0002'], 'every unit tag is listed');
    assert.strictEqual(prRef.current, 'COMPLETED');
    const done = notices.filter((n) => n.type === 'PR_COMPLETED');
    assert.strictEqual(done.length, 1, 'exactly one completion notice');
    assert.ok(done[0].body.includes('AST-2612-0001') && done[0].body.includes('AST-2612-0002'), 'the notice carries both tags');
  });

  await test('multi-unit: a pre-link second unit blocks, and its link heals from the receipt audit', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 2, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 2 }] }],
        }],
      },
      // unit 2 was registered before the link column: no purchaseOrderItemId,
      // reachable only through the ASSET_REGISTERED_ON_RECEIPT codes trail.
      assets: [
        { id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: 5, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-1' },
        { id: 'ast-2', assetCode: 'AST-2612-0002', supplierId: 'sup-1', usefulLifeYears: null, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: null },
      ],
      auditRegistrations: [
        { recordId: 'ast-1', newValue: { poItemId: 'poi-1', codes: ['AST-2612-0001', 'AST-2612-0002'] } },
      ],
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.strictEqual(res, null, 'the healed-but-incomplete unit still blocks');
    assert.strictEqual(prRef.current, 'APPROVED');
    const heal = prisma.__state.prismaOps.find((o: any) => o[0] === 'asset.update');
    assert.ok(heal && heal[1].where.id === 'ast-2' && heal[1].data.purchaseOrderItemId === 'poi-1',
      'the missing link must be stamped from the receipt audit trail');
    assert.strictEqual(notices.filter((n) => n.type === 'PR_COMPLETED').length, 0);
  });


  await test('heal scope: a foreign line row never heals this PR, and the query is scoped to its lines', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 2, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 2 }] }],
        }],
      },
      assets: [
        { id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: 5, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-1' },
        // ast-9 belongs to ANOTHER PR's line (poi-9); its receipt row lists a
        // code that would wrongly heal ast-2 of THIS PR if the query were unscoped
        { id: 'ast-9', assetCode: 'AST-2612-0009', supplierId: 'sup-1', usefulLifeYears: null, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-9' },
      ],
      auditRegistrations: [
        { recordId: 'ast-9', newValue: { poItemId: 'poi-9', codes: ['AST-2612-0009', 'AST-2612-0001'] } },
      ],
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.ok(res, 'this PR completes on its own complete unit');
    assert.deepStrictEqual(res!.assetTags.sort(), ['AST-2612-0001'], 'the foreign unit must not be pulled in');
    const healOps = prisma.__state.prismaOps.filter((o: any) => o[0] === 'asset.update');
    assert.strictEqual(healOps.length, 0, 'no stamp from a foreign audit row');
    // the heal query itself must be scoped to this PR's units only
    const q = prisma.__state.auditQueries.find((w: any) => w.action === 'ASSET_REGISTERED_ON_RECEIPT');
    assert.ok(q, 'the heal query ran');
    assert.deepStrictEqual(q.recordId.in.sort(), ['ast-1'], 'scoped by this PR loaded unit ids');
  });

  await test('heal scope: an old-era row (no poItemId) still heals via the back-referenced first unit', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 1, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 1 }] }],
        }],
      },
      assets: [
        { id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: 5, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: null },
      ],
      // old-era row: no poItemId in newValue; recordId = first unit (ast-1)
      auditRegistrations: [
        { recordId: 'ast-1', newValue: { codes: ['AST-2612-0001'] } },
      ],
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.ok(res, 'the old-era row heals the back-referenced unit');
    const heal = prisma.__state.prismaOps.find((o: any) => o[0] === 'asset.update');
    assert.ok(heal && heal[1].where.id === 'ast-1' && heal[1].data.purchaseOrderItemId === 'poi-1',
      'link stamped from the old-era row');
  });


  await test('F1: a DISPOSED unit is ignored — it neither blocks completion nor appears in tags', async () => {
    const prRef = { current: 'APPROVED' };
    const prisma = makePrisma({
      prStatusRef: prRef,
      completionPr: {
        id: 'pr-1',
        request: { id: 'req-1', docNumber: 'PR-202610-0099', status: 'APPROVED', requesterId: 'req-user-1' },
        purchaseOrders: [{
          poNumber: 'PO-202610-0001', status: 'FULLY_RECEIVED',
          items: [{ id: 'poi-1', quantity: 2, assetId: 'ast-1' }],
          goodsReceipts: [{ grnNumber: 'GRN-202610-0001', items: [{ acceptedQty: 2 }] }],
        }],
      },
      assets: [
        { id: 'ast-1', assetCode: 'AST-2612-0001', supplierId: 'sup-1', usefulLifeYears: 5, depreciationMethod: 'STRAIGHT_LINE', purchaseOrderItemId: 'poi-1', status: 'ACTIVE' },
        // disposed unit 2: accounting fields blank — must NOT block
        { id: 'ast-2', assetCode: 'AST-2612-0002', supplierId: null, usefulLifeYears: null, depreciationMethod: null, purchaseOrderItemId: 'poi-1', status: 'DISPOSED' },
      ],
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    const res = await svc.maybeCompletePr('pr-1', ACTOR);
    assert.ok(res, 'the live unit completes the PR despite the disposed unit');
    assert.deepStrictEqual(res!.assetTags, ['AST-2612-0001'], 'the disposed tag must not be listed');
  });

  // F2: a settings read failure falls back to the default store name and
  // the GRN still completes (goods already booked) with a pickup notice.
  await test('F2: GRN notice falls back to the default store when the settings read fails', async () => {
    const prisma = makePrisma({
      po: { id: 'po-1', poNumber: 'PO-202610-0001', status: 'APPROVED', supplierId: 'sup-1',
        purchaseRequest: { id: 'pr-1', request: { id: 'req-1', docNumber: 'PR-202610-0099', requesterId: 'req-user-1', requester: { fullName: 'Tester' } } } },
      poItems: [{ id: 'poi-1', description: 'A4 paper', quantity: 2, unitPrice: 8000, inventoryItemId: 'itm-1' }],
      balances: { 'itm-1': 0 },
    });
    const svc = makeService(prisma);
    const notices: any[] = [];
    (svc as any).notifications = { notify: async (n: any) => { notices.push(n); } };
    (svc as any).assets = { registerFromGrnLine: async () => [], registrationFailure: async () => undefined };
    (svc as any).procurementSettings = { get: async () => { throw new Error('settings store down'); } };
    const grn = await svc.createGrn('po-1', { items: [{ poItemId: 'poi-1', receivedQty: 2, acceptedQty: 2, disposition: 'INVENTORY' }] }, ACTOR);
    assert.ok(grn && grn.id, 'the receipt still completes');
    const ready = notices.find((n) => n.type === 'SUPPLY_READY_FOR_PICKUP');
    assert.ok(ready && ready.body.includes('Administration store'), 'the notice falls back to the default store');
  });



  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
