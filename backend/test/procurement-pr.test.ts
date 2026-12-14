/**
 * Purchase Request (procurement P1) — contract between the web form, the
 * Supplier PO-draft bridge and ProcurementService.
 *
 * Layers covered (same spy-prisma harness as fleet-vehicle-creation.test.ts):
 *  1. DTO validation contract — plainToInstance()/validateSync() exactly like
 *     Nest's global ValidationPipe — runs the REAL CreatePurchaseRequestDto.
 *  2. Service behaviour — REAL ProcurementService with a mock Prisma:
 *     - create: title fallback to first item, items persisted with
 *       unit/price/account/asset mapping, estimated total in the description,
 *       audit logged, docType PURCHASE_REQUEST with a PR- doc number;
 *     - create rejections: empty items, zero/negative quantity, bad price;
 *     - createFromSupplierDraft: draft lines (item code/name/unit/unitPrice)
 *       map 1:1 onto PR items — the P1 replacement for the old
 *       "lines flattened into description text" bridge;
 *     - update: only DRAFT + owner; items replaced wholesale.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/procurement-pr.test.ts
 */
const assert = require('assert');

// ------------------------------------------------------------------ harness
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

function plainPayloadOf(plain: object) {
  const { plainToInstance } = require('class-transformer');
  const { validateSync } = require('class-validator');
  const { CreatePurchaseRequestDto } = require('../src/procurement/procurement.controller');
  const dto = plainToInstance(CreatePurchaseRequestDto, plain);
  const errors = validateSync(dto, { whitelist: true });
  return { dto, errors };
}

function validationMessages(plain: object): string[] {
  const { errors } = plainPayloadOf(plain);
  return errors.flatMap((e: any) => (e.constraints ? Object.values(e.constraints) : [])) as string[];
}

const ACTOR = { userId: 'u-1', username: 'tester' };

/** Minimal mock Prisma that records calls and returns deterministic data. */
function makePrisma(overrides: any = {}) {
  const calls: Record<string, any[]> = { requestCreate: [], prCreate: [], prUpdate: [], itemDelete: [], docUpdate: [], itemUpdates: [], itemCreates: [], itemDeletes: [], audit: [] };
  const prisma: any = {
    employee: { findFirst: async () => ({ departmentId: 'dep-1' }) },
    account: { findFirst: async () => null, findUnique: async () => null, create: async (a: any) => a.data, update: async (a: any) => a.data },
    accountCategory: { upsert: async (a: any) => ({ id: 'cat-1', name: a.where.name }) },
    requestDocument: {
      create: async (a: any) => {
        calls.requestCreate.push(a.data);
        return { id: 'req-1', ...a.data, docNumber: a.data.docNumber };
      },
      findUnique: async (a: any) =>
        overrides.request ?? { id: a.where.id, docType: 'PURCHASE_REQUEST', requesterId: ACTOR.userId, status: 'DRAFT' },
      update: async (a: any) => {
        calls.docUpdate.push(a.data);
        return a.data;
      },
    },
    purchaseRequest: {
      create: async (a: any) => {
        calls.prCreate.push(a.data);
        return { id: 'pr-1', requestId: 'req-1', items: a.data.items?.create ?? [] };
      },
      findUnique: async (a: any) => overrides.pr ?? { id: 'pr-1', requestId: a.where.requestId ?? a.where.id },
      update: async (a: any) => {
        calls.prUpdate.push(a.data);
        return a.data;
      },
    },
    purchaseRequestItem: {
      deleteMany: async (a: any) => {
        calls.itemDelete.push(a.where);
        return { count: 0 };
      },
      update: async (a: any) => { calls.itemUpdates.push(a); return a.data; },
      create: async (a: any) => { calls.itemCreates.push(a.data); return a.data; },
      delete: async (a: any) => { calls.itemDeletes.push(a.where); return {}; },
      count: async () => 3,
    },
    $transaction: async (ops: any[]) => Promise.all(ops.map((op: any) => (typeof op === 'function' ? op(prisma) : op))),
    __calls: calls,
  };
  return prisma;
}

function makeService(prisma: any, ui: Partial<{ requesterPricing: boolean; showPurchaseType: boolean; showBudgetCode: boolean }> = {}) {
  const { ProcurementService } = require('../src/procurement/procurement.service');
  const noop = async () => undefined;
  return new ProcurementService(
    prisma,
    { log: async (a: any) => { (prisma as any).__calls.audit.push(a); } } as any, // audit (captured for the test-7 cases)
    { next: async (p: string) => `${p}-202610-0001` } as any, // numbering
    {} as any, // permissions (unused on create/update)
    {} as any, // notifications (unused on create/update)
    {} as any, // workflow (unused on create/update)
    // P1-2/P1-3 settings — defaults are today's form
    { get: async () => ({ requesterPricing: true, showPurchaseType: true, showBudgetCode: true, ...ui }) } as any,
  );
}

const GOOD_ITEM = { description: 'A4 Paper', quantity: 10, unit: 'ream', estimatedUnitPrice: 8000 };

/**
 * ND-8 / D16 — spec stage names derived from the existing gate fields.
 * The derivation is pure (prStageOf); the list/detail reads attach it.
 * One row per stage the plan names, plus the no-PO fallback.
 */
async function testNd8Stages() {
  const { prStageOf } = require('../src/procurement/procurement.service');
  const cases: [string, any, string][] = [
    ['draft (priced, gate not required)', { status: 'DRAFT', itReviewStatus: 'NOT_REQUIRED', revisionNo: 0, pricingPending: false }, 'draft'],
    ['revision_required (IT returned)', { status: 'DRAFT', itReviewStatus: 'RETURNED', revisionNo: 0, pricingPending: false }, 'revision_required'],
    ['revision_required (revised, IT re-pended)', { status: 'DRAFT', itReviewStatus: 'PENDING', revisionNo: 1, pricingPending: false }, 'revision_required'],
    ['pending_estimation (blank lines)', { status: 'DRAFT', itReviewStatus: 'NOT_REQUIRED', revisionNo: 0, pricingPending: true }, 'pending_estimation'],
    ['it_reviewed (gate pending, first pass)', { status: 'DRAFT', itReviewStatus: 'PENDING', revisionNo: 0, pricingPending: false }, 'it_reviewed'],
    ['dept_approved (in approval)', { status: 'PENDING_APPROVAL', itReviewStatus: 'APPROVED', revisionNo: 0, pricingPending: false }, 'dept_approved'],
    ['purchasing (approved, PO draft)', { status: 'APPROVED', poStatuses: ['DRAFT'] }, 'purchasing'],
    ['purchasing (approved, no PO loaded)', { status: 'APPROVED' }, 'purchasing'],
    ['partially_received', { status: 'APPROVED', poStatuses: ['PARTIALLY_RECEIVED'] }, 'partially_received'],
    ['fully_received (all POs received)', { status: 'APPROVED', poStatuses: ['FULLY_RECEIVED', 'FULLY_RECEIVED'] }, 'fully_received'],
    ['fully_received (received + closed)', { status: 'APPROVED', poStatuses: ['FULLY_RECEIVED', 'CLOSED'] }, 'fully_received'],
    ['completed', { status: 'COMPLETED', poStatuses: ['FULLY_RECEIVED'] }, 'completed'],
    ['rejected passes through', { status: 'REJECTED' }, 'rejected'],
  ];
  for (const [name, input, want] of cases) {
    await test(`ND-8 stage: ${name} -> ${want}`, async () => {
      assert.strictEqual(prStageOf(input), want);
    });
  }
  await test('ND-8 stage: cancelled and closed pass through unchanged', async () => {
    assert.strictEqual(prStageOf({ status: 'CANCELLED' }), 'cancelled');
    assert.strictEqual(prStageOf({ status: 'CLOSED' }), 'closed');
  });
  await test('ND-8 stage: byRequest attaches the derived stage from the gate fields', async () => {
    const prRow: any = {
      id: 'pr-1', requestId: 'req-1', itReviewRequired: true, itReviewStatus: 'RETURNED',
      revisionNo: 0, items: [{ id: 'i1', estimatedUnitPrice: 100 }], purchaseOrders: [],
    };
    const prisma = makePrisma({ pr: prRow });
    const svc = makeService(prisma);
    (svc as any).workflow = { canView: async () => false };
    const out: any = await svc.byRequest('req-1', ACTOR as any);
    assert.strictEqual(out.purchaseRequest.stage, 'revision_required');
    assert.strictEqual(out.purchaseRequest.itReviewStatus, 'RETURNED', 'stored gate fields stay untouched');
  });
}


async function main() {
  // ========================= 1) DTO validation contract =========================
  console.log('\n-- CreatePurchaseRequestDto validation contract (as the web form submits) --');

  await test('valid form payload VALIDATES', () => {
    const { errors } = plainPayloadOf({
      priority: 'URGENT', requiredDate: '2026-10-15', budgetCode: 'B-2026',
      justification: 'Toner replacement',
      items: [GOOD_ITEM, { description: 'Stapler', quantity: 2 }],
    });
    assert.deepStrictEqual(
      errors.flatMap((e: any) => (e.constraints ? Object.values(e.constraints) : [])),
      [],
    );
  });

  await test('empty items array REJECTED — a PR without lines makes no sense', () => {
    const msgs = validationMessages({ items: [] });
    assert.ok(msgs.length > 0, 'expected array validation to fail for empty items');
  });

  await test('bad priority value REJECTED', () => {
    const msgs = validationMessages({ priority: 'WHENEVER', items: [GOOD_ITEM] });
    assert.ok(msgs.some((m) => /priority/i.test(m)), `unexpected messages: ${msgs.join(' | ')}`);
  });

  // ========================= 2) Service: create =========================
  console.log('\n-- ProcurementService.create (mock prisma) --');

  await test('create persists items 1:1 and falls back to first item as title', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma);
    const doc = await svc.create(
      { justification: 'Office restock', items: [GOOD_ITEM, { description: 'Stapler', quantity: 2, unit: 'pcs', estimatedUnitPrice: 5000 }] },
      ACTOR,
    );
    const reqData = prisma.__calls.requestCreate[0];
    assert.strictEqual(reqData.docType, 'PURCHASE_REQUEST');
    assert.strictEqual(reqData.docNumber, 'PR-202610-0001');
    assert.ok(reqData.title.startsWith('Purchase: A4 Paper'), `title fallback: ${reqData.title}`);
    assert.strictEqual(reqData.departmentId, 'dep-1');
    const items = prisma.__calls.prCreate[0].items.create;
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].description, 'A4 Paper');
    assert.strictEqual(items[0].quantity, 10);
    assert.strictEqual(Number(items[0].estimatedUnitPrice), 8000);
    assert.strictEqual(items[1].unit, 'pcs');
    assert.strictEqual(Number(items[1].estimatedUnitPrice), 5000);
    assert.ok(prisma.__calls.prCreate[0].items.create.every((i: any) => i.accountId === undefined));
    assert.ok(doc.purchaseRequest.items.length === 2);
  });

  await test('create rejects an empty item list', async () => {
    const svc = makeService(makePrisma());
    await assert.rejects(() => svc.create({ justification: 'x', items: [] }, ACTOR), /At least one item/i);
  });

  await test('create rejects quantity < 1, a negative price and a missing estimate', async () => {
    const svc = makeService(makePrisma());
    await assert.rejects(
      () => svc.create({ justification: 'x', items: [{ description: 'X', quantity: 0, unit: 'pcs', estimatedUnitPrice: 100 }] }, ACTOR),
      /quantity must be at least 1/i,
    );
    await assert.rejects(
      () => svc.create({ justification: 'x', items: [{ description: 'X', quantity: 2, unit: 'pcs', estimatedUnitPrice: -5 }] }, ACTOR),
      /must be a positive number/i,
    );
    // no price = total 0 = cheapest approval band, so it cannot be saved at all
    await assert.rejects(
      () => svc.create({ justification: 'x', items: [{ description: 'X', quantity: 2, unit: 'pcs' }] }, ACTOR),
      /estimated unit price is required/i,
    );
  });

  await test('create writes the estimated total into the request description', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma);
    await svc.create({ justification: 'Office restock', items: [GOOD_ITEM] }, ACTOR);
    const desc = prisma.__calls.requestCreate[0].description as string;
    assert.ok(desc.includes('A4 Paper ×10 ream @ 8000'), `description: ${desc}`);
    assert.ok(desc.includes('Estimated total: 80,000'), `total line: ${desc}`);
  });

  // ==================== 2b) form visibility settings (P1-3) ====================
  console.log('\n-- PR form visibility settings (P1-3) --');

  await test('showPurchaseType OFF forces NORMAL and drops the reason', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, { showPurchaseType: false });
    await svc.create(
      { justification: 'Urgent fix', purchaseType: 'EMERGENCY', purchaseReason: 'fire damage', items: [GOOD_ITEM] },
      ACTOR,
    );
    assert.strictEqual(prisma.__calls.prCreate[0].purchaseType, 'NORMAL');
    assert.strictEqual(prisma.__calls.prCreate[0].purchaseReason, undefined);
  });

  await test('showPurchaseType OFF does not demand a reason for a stray EMERGENCY', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, { showPurchaseType: false });
    // no purchaseReason: the hidden field must be ignored, not validated
    await svc.create({ justification: 'Urgent fix', purchaseType: 'EMERGENCY', items: [GOOD_ITEM] }, ACTOR);
    assert.strictEqual(prisma.__calls.prCreate[0].purchaseType, 'NORMAL');
  });

  await test('showBudgetCode OFF stores no budget code', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, { showBudgetCode: false });
    await svc.create({ justification: 'Office restock', budgetCode: 'B-2026', items: [GOOD_ITEM] }, ACTOR);
    assert.strictEqual(prisma.__calls.prCreate[0].budgetCode, undefined);
  });

  await test('both fields ON keep today\'s behaviour', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma);
    await svc.create(
      { justification: 'Urgent fix', purchaseType: 'DIRECT', purchaseReason: 'sole supplier', budgetCode: 'B-2026', items: [GOOD_ITEM] },
      ACTOR,
    );
    assert.strictEqual(prisma.__calls.prCreate[0].purchaseType, 'DIRECT');
    assert.strictEqual(prisma.__calls.prCreate[0].purchaseReason, 'sole supplier');
    assert.strictEqual(prisma.__calls.prCreate[0].budgetCode, 'B-2026');
  });

  // ========================= 3) Service: supplier draft bridge =========================
  console.log('\n-- createFromSupplierDraft (PO draft → PR) --');

  await test('draft lines map 1:1 onto PR items (P1 bridge replaces the text flattening)', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma);
    const doc = await svc.createFromSupplierDraft(
      {
        supplier: { name: 'ABC Technology' },
        lines: [
          { item: { code: 'ITM-0001', name: 'A4 Paper', unit: 'ream' }, quantity: 4, unitPrice: '150000' },
          { item: { code: 'ITM-0002', name: 'Ball Pen', unit: 'pcs' }, quantity: 10, unitPrice: '1200' },
        ],
        note: 'urgent restock',
      },
      ACTOR,
    );
    const items = prisma.__calls.prCreate[0].items.create;
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].description, 'A4 Paper (ITM-0001)');
    assert.strictEqual(items[0].quantity, 4);
    assert.strictEqual(Number(items[0].estimatedUnitPrice), 150000);
    assert.strictEqual(Number(items[1].estimatedUnitPrice), 1200);
    const reqData = prisma.__calls.requestCreate[0];
    assert.ok(reqData.title.includes('ABC Technology'), `title: ${reqData.title}`);
    assert.ok((reqData.description as string).includes('Vendor PO draft'), `justification: ${reqData.description}`);
    assert.strictEqual(doc.id, 'req-1');
  });

  // ========================= 4) Service: update guard =========================
  console.log('\n-- ProcurementService.update (draft guard) --');

  await test('update rejects a non-owner', async () => {
    const prisma = makePrisma();
    prisma.requestDocument.findUnique = async () => ({ id: 'req-1', docType: 'PURCHASE_REQUEST', requesterId: 'someone-else', status: 'DRAFT' });
    const svc = makeService(prisma);
    await assert.rejects(() => svc.update('req-1', { items: [GOOD_ITEM] }, ACTOR), /Not your request/i);
  });

  await test('update rejects a submitted (non-DRAFT) request', async () => {
    const prisma = makePrisma();
    prisma.requestDocument.findUnique = async () => ({ id: 'req-1', docType: 'PURCHASE_REQUEST', requesterId: ACTOR.userId, status: 'PENDING_APPROVAL' });
    const svc = makeService(prisma);
    await assert.rejects(() => svc.update('req-1', { items: [GOOD_ITEM] }, ACTOR), /Only DRAFT/i);
  });

  await test('update replaces items wholesale on an owned DRAFT', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma);
    await svc.update('req-1', { justification: 'Office restock', items: [GOOD_ITEM] }, ACTOR);
    assert.strictEqual(prisma.__calls.prUpdate.length, 1);
    assert.strictEqual(prisma.__calls.docUpdate.length, 1);
    // test 7: no whole-list re-create — the line is one create, nothing deleted wholesale
    assert.strictEqual(prisma.__calls.itemDelete.length, 0);
    assert.strictEqual(prisma.__calls.itemCreates.length, 1);
    assert.strictEqual(prisma.__calls.prUpdate[0].items, undefined);
  });

  // ==== test 7: line identity + changed fields ====
  await test('test7: an edited line keeps its id, only the changed fields are written, and the audit lists them', async () => {
    const prisma = makePrisma();
    prisma.purchaseRequest.findUnique = async () => ({
      id: 'pr-1',
      itReviewStatus: 'PENDING',
      itReviewRequired: true,
      revisionNo: 0,
      items: [
        { id: 'line-a', description: 'Laptop', quantity: 2, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment', accountId: null, assetId: null },
        { id: 'line-b', description: 'Mouse', quantity: 5, unit: 'pc', estimatedUnitPrice: 15000, category: 'IT Equipment', accountId: null, assetId: null },
      ],
    });
    const svc = makeService(prisma);
    await svc.update('req-1', {
      justification: 'Office restock',
      items: [
        { id: 'line-a', description: 'Laptop', quantity: 3, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment' },
        { id: 'line-b', description: 'Mouse', quantity: 5, unit: 'pc', estimatedUnitPrice: 15000, category: 'IT Equipment' },
      ],
    }, ACTOR);
    // line-a updated in place with its id; line-b unchanged -> no write at all
    assert.strictEqual(prisma.__calls.itemUpdates.length, 1);
    assert.strictEqual(prisma.__calls.itemUpdates[0].where.id, 'line-a');
    assert.deepStrictEqual(Object.keys(prisma.__calls.itemUpdates[0].data).sort(), ['quantity']);
    assert.strictEqual(prisma.__calls.itemCreates.length, 0);
    assert.strictEqual(prisma.__calls.itemDeletes.length, 0);
    assert.strictEqual(prisma.__calls.itemDelete.length, 0);
    const audit = prisma.__calls.audit[prisma.__calls.audit.length - 1];
    assert.strictEqual(audit.action, 'PURCHASE_REQUEST_UPDATED');
    const cf = audit.oldValue.changedFields;
    assert.strictEqual(cf.length, 1);
    assert.strictEqual(cf[0].itemId, 'line-a');
    assert.deepStrictEqual(cf[0].fields, ['quantity']);
  });

  await test('test7: an added line is created and a dropped line is deleted; the audit marks both', async () => {
    const prisma = makePrisma();
    prisma.purchaseRequest.findUnique = async () => ({
      id: 'pr-1',
      itReviewStatus: 'PENDING',
      itReviewRequired: true,
      revisionNo: 0,
      items: [
        { id: 'line-a', description: 'Laptop', quantity: 2, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment', accountId: null, assetId: null },
        { id: 'line-b', description: 'Mouse', quantity: 5, unit: 'pc', estimatedUnitPrice: 15000, category: 'IT Equipment', accountId: null, assetId: null },
      ],
    });
    const svc = makeService(prisma);
    await svc.update('req-1', {
      justification: 'Office restock',
      items: [
        { id: 'line-a', description: 'Laptop', quantity: 2, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment' },
        { description: 'Keyboard', quantity: 4, unit: 'pc', estimatedUnitPrice: 40000, category: 'IT Equipment' },
      ],
    }, ACTOR);
    assert.strictEqual(prisma.__calls.itemUpdates.length, 0);
    assert.strictEqual(prisma.__calls.itemCreates.length, 1);
    assert.strictEqual(prisma.__calls.itemCreates[0].description, 'Keyboard');
    assert.strictEqual(prisma.__calls.itemCreates[0].purchaseRequestId, 'pr-1');
    assert.strictEqual(prisma.__calls.itemDeletes.length, 1);
    assert.strictEqual(prisma.__calls.itemDeletes[0].id, 'line-b');
    const audit = prisma.__calls.audit[prisma.__calls.audit.length - 1];
    const cf = audit.oldValue.changedFields;
    assert.ok(cf.some((c: any) => c.added === true && c.description === 'Keyboard'));
    assert.ok(cf.some((c: any) => c.removed === true && c.itemId === 'line-b'));
  });

  // ------------------------------------------------------------------ report
  await testNd8Stages();

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
