/**
 * PR pricing flow — requester asks Administration to estimate, procurement
 * fills the blanks and submits on the requester's behalf.
 *
 * Layers (same spy-prisma harness as procurement-pr.test.ts):
 *  1. DTO — a blank estimate is only allowed through askForPricing; an empty
 *     string is not a number and is rejected by the real DTO.
 *  2. create — askForPricing keeps the line price null and marks the doc.
 *  3. requestPricing — owner only, DRAFT only, needs an unpriced line, notifies
 *     buyers once (a second call inside 24 h sends nothing), audits.
 *  4. priceAndSubmit — every line needs a price, prices are saved, the
 *     description/total is rebuilt, the workflow is submitted on behalf of the
 *     requester, the requester is notified and the audit records the total.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/procurement-pr-pricing.test.ts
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

function validationMessages(plain: object): string[] {
  const { plainToInstance } = require('class-transformer');
  const { validateSync } = require('class-validator');
  const { PrItemDto } = require('../src/procurement/procurement.controller');
  const errors = validateSync(plainToInstance(PrItemDto, plain), { whitelist: true });
  return errors.flatMap((e: any) => (e.constraints ? Object.values(e.constraints) : [])) as string[];
}

const ACTOR = { userId: 'u-1', username: 'requester' };
const BUYER = { userId: 'u-9', username: 'procurement' };
const DOC_ID = 'req-1';

function pricingDoc(overrides: any = {}) {
  return {
    id: DOC_ID,
    docNumber: 'PR-202611-0007',
    docType: 'PURCHASE_REQUEST',
    title: 'Purchase: Mouse',
    requesterId: ACTOR.userId,
    status: 'DRAFT',
    purchaseRequest: {
      id: 'pr-1',
      justification: null,
      items: [
        { id: 'it-1', description: 'Wireless Mouse', quantity: 2, unit: 'pcs', estimatedUnitPrice: null, category: 'IT Equipment' },
        { id: 'it-2', description: 'Mouse Pad', quantity: 3, unit: 'pcs', estimatedUnitPrice: null, category: 'Office Supplies' },
      ],
    },
    ...overrides,
  };
}

/** Minimal mock Prisma; records writes so the tests can assert on them. */
function makePrisma(doc: any = pricingDoc(), recentNotification: any = null) {
  const calls: Record<string, any[]> = {
    requestCreate: [], prCreate: [], itemUpdate: [], docUpdate: [], audit: [], submits: [], notify: [], notifyMany: [], prUpdate: [],
  };
  const prisma: any = {
    employee: { findFirst: async () => ({ departmentId: 'dep-1' }) },
    account: { findFirst: async () => null },
    requestDocument: {
      create: async (a: any) => { calls.requestCreate.push(a.data); return { id: DOC_ID, ...a.data }; },
      findUnique: async () => doc,
      update: async (a: any) => { calls.docUpdate.push(a.data); return a.data; },
    },
    purchaseRequest: {
      create: async (a: any) => { calls.prCreate.push(a.data); return { id: 'pr-1', items: a.data.items?.create ?? [] }; },
      // P3-1: the IT gate recompute updates the PR row on pricing/category edits
      // (separate array — docUpdate[0] stays the description write the tests read)
      update: async (a: any) => { calls.prUpdate.push(a.data); return { id: 'pr-1', ...a.data }; },
    },
    purchaseRequestItem: {
      update: async (a: any) => { calls.itemUpdate.push(a); return a.data; },
    },
    notification: {
      findFirst: async () => recentNotification,
      // the category-correction rows land via prisma delegates inside the
      // transaction now; record them in the same audit/notify arrays
      create: async (a: any) => { calls.notify.push(a.data); return a.data; },
    },
    auditLog: {
      create: async (a: any) => { calls.audit.push(a.data); return a.data; },
    },
    $transaction: async (ops: any[]) => Promise.all(ops),
    __calls: calls,
  };
  return prisma;
}

function makeService(prisma: any, spy: Record<string, any> = {}, setting: { requesterPricing: boolean } = { requesterPricing: true }) {
  const { ProcurementService } = require('../src/procurement/procurement.service');
  const audit = { log: async (e: any) => { prisma.__calls.audit.push(e); } };
  const permissions = { usersWithPermissions: async () => [BUYER, { userId: 'u-10' }] };
  const notifications = {
    notifyMany: async (users: any[], n: any) => { prisma.__calls.notifyMany.push({ users, n }); },
    notify: async (n: any) => { prisma.__calls.notify.push(n); },
    publishCorrection: async (...a: any[]) => { prisma.__calls.publishedCorrection = (prisma.__calls.publishedCorrection ?? 0) + 1; prisma.__calls.mirroredCorrection = { args: a, notifyRows: prisma.__calls.notify.length }; },
  };
  const workflow = { submit: async (...args: any[]) => { prisma.__calls.submits.push(args); } };
  Object.assign(prisma.__calls, spy);
  return new ProcurementService(
    prisma,
    audit as any,
    { next: async (p: string) => `${p}-202611-0007` } as any,
    permissions as any,
    notifications as any,
    workflow as any,
    {
      get: async () => ({ requesterPricing: setting.requesterPricing, showPurchaseType: true, showBudgetCode: true }),
    } as any,
  );
}

const UNPRICED = { description: 'Wireless Mouse', quantity: 2, unit: 'pcs' };

async function main() {
  // ========================= 1) DTO contract =========================
  console.log('\n-- CreatePurchaseRequestDto (blank price only via askForPricing) --');

  await test('blank estimate VALIDATES on a line', () => {
    assert.deepStrictEqual(validationMessages({ ...UNPRICED, estimatedUnitPrice: null }), []);
  });

  await test('empty-string estimate is not a number — REJECTED', () => {
    const msgs = validationMessages({ ...UNPRICED, estimatedUnitPrice: '' });
    assert.ok(msgs.some((m) => /estimatedUnitPrice must be a number/i.test(m)), `messages: ${msgs.join(' | ')}`);
  });

  // ========================= 2) create =========================
  console.log('\n-- create() --');

  await test('without askForPricing a missing estimate REJECTS', async () => {
    const prisma = makePrisma();
    await assert.rejects(() => makeService(prisma).create({ justification: 'New mice', items: [UNPRICED] }, ACTOR), /estimated unit price is required/i);
    assert.strictEqual(prisma.__calls.requestCreate.length, 0, 'nothing may be written');
  });

  await test('askForPricing persists a null price and marks the doc as pending', async () => {
    const prisma = makePrisma();
    await makeService(prisma).create({ justification: 'New mice', askForPricing: true, items: [UNPRICED] }, ACTOR);
    const item = prisma.__calls.prCreate[0].items.create[0];
    assert.strictEqual(item.estimatedUnitPrice, null);
    const desc = prisma.__calls.requestCreate[0].description as string;
    assert.ok(desc.includes('@ price pending'), `description: ${desc}`);
    assert.ok(desc.includes('(some prices pending)'), `description: ${desc}`);
  });

  await test('askForPricing still rejects a negative estimate', async () => {
    const prisma = makePrisma();
    await assert.rejects(
      () => makeService(prisma).create({ justification: 'New mice', askForPricing: true, items: [{ ...UNPRICED, estimatedUnitPrice: -1 }] }, ACTOR),
      /must be a positive number/i,
    );
  });

  // ================= 2b) requester-pricing setting (P1-2) =================
  console.log('\n-- requester-pricing setting (P1-2) --');

  await test('OFF refuses a price typed by the requester', async () => {
    const prisma = makePrisma();
    await assert.rejects(
      () => makeService(prisma, {}, { requesterPricing: false })
        .create({ justification: 'New mice', items: [{ ...UNPRICED, estimatedUnitPrice: 5000 }] }, ACTOR),
      /Requesters cannot set prices/i,
    );
    assert.strictEqual(prisma.__calls.requestCreate.length, 0, 'nothing may be written');
  });

  await test('OFF accepts an unpriced request and queues it for pricing', async () => {
    const prisma = makePrisma();
    await makeService(prisma, {}, { requesterPricing: false })
      .create({ justification: 'New mice', items: [UNPRICED] }, ACTOR);
    assert.strictEqual(prisma.__calls.prCreate[0].items.create[0].estimatedUnitPrice, null);
    assert.strictEqual(prisma.__calls.notifyMany.length, 1, 'buyers are told about the unpriced request');
  });

  await test('ON keeps a requester price', async () => {
    const prisma = makePrisma();
    await makeService(prisma).create({ justification: 'New mice', items: [{ ...UNPRICED, estimatedUnitPrice: 5000 }] }, ACTOR);
    assert.strictEqual(prisma.__calls.prCreate[0].items.create[0].estimatedUnitPrice, 5000);
  });

  // ========================= 3) requestPricing =========================
  console.log('\n-- requestPricing() --');

  await test('rejects a non-owner', async () => {
    const prisma = makePrisma(pricingDoc({ requesterId: 'someone-else' }));
    await assert.rejects(() => makeService(prisma).requestPricing(DOC_ID, ACTOR), /Not your request/i);
    assert.strictEqual(prisma.__calls.notifyMany.length, 0);
  });

  await test('rejects a non-DRAFT PR', async () => {
    const prisma = makePrisma(pricingDoc({ status: 'PENDING_APPROVAL' }));
    await assert.rejects(() => makeService(prisma).requestPricing(DOC_ID, ACTOR), /only be set on a draft/i);
  });

  await test('rejects a PR where every line already has a price', async () => {
    const doc = pricingDoc();
    doc.purchaseRequest.items.forEach((i: any) => (i.estimatedUnitPrice = 1000));
    const prisma = makePrisma(doc);
    await assert.rejects(() => makeService(prisma).requestPricing(DOC_ID, ACTOR), /already has an estimated price/i);
  });

  await test('notifies buyers once and audits the request', async () => {
    const prisma = makePrisma();
    const res = await makeService(prisma).requestPricing(DOC_ID, ACTOR);
    assert.deepStrictEqual(res, { success: true, lines: 2, notified: 2 });
    const sent = prisma.__calls.notifyMany[0];
    assert.strictEqual(sent.users.length, 2);
    assert.strictEqual(sent.n.title, 'Pricing needed — PR-202611-0007');
    assert.strictEqual(sent.n.requestId, DOC_ID);
    assert.ok(/Wireless Mouse ×2, Mouse Pad ×3/.test(sent.n.body), sent.n.body);
    const audit = prisma.__calls.audit.at(-1);
    assert.strictEqual(audit.action, 'PURCHASE_REQUEST_PRICING_REQUESTED');
    assert.strictEqual(audit.newValue.lines, 2);
    assert.strictEqual(audit.newValue.notified, 2);
  });

  await test('a repeat click inside 24 h sends no second notification', async () => {
    const prisma = makePrisma(pricingDoc(), { id: 'n-1' });
    const res = await makeService(prisma).requestPricing(DOC_ID, ACTOR);
    assert.deepStrictEqual(res, { success: true, lines: 2, notified: 0, alreadyRequested: true });
    assert.strictEqual(prisma.__calls.notifyMany.length, 0);
    assert.strictEqual(prisma.__calls.audit.length, 0, 'repeat is not a new audit event');
  });

  // ========================= 4) priceAndSubmit =========================
  console.log('\n-- priceAndSubmit() --');

  await test('refuses to submit while a line has no price', async () => {
    const prisma = makePrisma();
    await assert.rejects(
      () => makeService(prisma).priceAndSubmit(DOC_ID, [{ itemId: 'it-1', estimatedUnitPrice: 5000 }], BUYER),
      /Set a price for every line: Mouse Pad/i,
    );
    assert.strictEqual(prisma.__calls.submits.length, 0, 'the chain must not start');
  });

  await test('saves all prices, rebuilds the total, submits on behalf and notifies the requester', async () => {
    const prisma = makePrisma();
    const res = await makeService(prisma).priceAndSubmit(
      DOC_ID,
      [{ itemId: 'it-1', estimatedUnitPrice: 5000 }, { itemId: 'it-2', estimatedUnitPrice: 2000 }],
      BUYER,
    );
    assert.deepStrictEqual(res, { success: true, total: 5000 * 2 + 2000 * 3, categoryCorrections: 0 });

    const updates = prisma.__calls.itemUpdate;
    assert.deepStrictEqual(updates.map((u: any) => [u.where.id, u.data.estimatedUnitPrice]), [
      ['it-1', 5000], ['it-2', 2000],
    ]);
    const desc = prisma.__calls.docUpdate[0].description as string;
    assert.ok(desc.includes('Wireless Mouse ×2 pcs @ 5000'), desc);
    assert.ok(desc.includes('Estimated total: 16,000'), desc);
    assert.ok(!desc.includes('pending'), desc);

    assert.deepStrictEqual(prisma.__calls.submits[0].slice(0, 3), [DOC_ID, BUYER, { onBehalf: true }]);

    const note = prisma.__calls.notify[0];
    assert.strictEqual(note.userId, ACTOR.userId);
    assert.strictEqual(note.title, 'Priced — PR-202611-0007');
    assert.ok(note.body.includes('16,000'), note.body);

    const audit = prisma.__calls.audit.at(-1);
    assert.strictEqual(audit.action, 'PURCHASE_REQUEST_PRICED');
    assert.deepStrictEqual(audit.newValue, { docNumber: 'PR-202611-0007', estimatedTotal: 16000, items: 2 });
  });

  await test('keeps an already-set price when only the missing line is sent', async () => {
    const doc = pricingDoc();
    doc.purchaseRequest.items[0].estimatedUnitPrice = '4500';
    const prisma = makePrisma(doc);
    const res = await makeService(prisma).priceAndSubmit(DOC_ID, [{ itemId: 'it-2', estimatedUnitPrice: 2000 }], BUYER);
    assert.strictEqual(res.total, 4500 * 2 + 2000 * 3);
    assert.strictEqual(prisma.__calls.itemUpdate[0].data.estimatedUnitPrice, 4500);
  });

  // ================== 5) line Category (P2-4, Req 4) ==================
  console.log('\n-- line Category: confirm / correct (P2-4) --');

  await test('the requester category is stored (trimmed) on create', async () => {
    const prisma = makePrisma();
    await makeService(prisma).create(
      { justification: 'New mice', items: [{ ...UNPRICED, estimatedUnitPrice: 5000, category: '  IT Equipment  ' }] },
      ACTOR,
    );
    assert.strictEqual(prisma.__calls.prCreate[0].items.create[0].category, 'IT Equipment');
  });

  await test('a blank category is stored as null, not an empty string', async () => {
    const prisma = makePrisma();
    await makeService(prisma).create(
      { justification: 'New mice', items: [{ ...UNPRICED, estimatedUnitPrice: 5000, category: '   ' }] },
      ACTOR,
    );
    assert.strictEqual(prisma.__calls.prCreate[0].items.create[0].category, null);
  });

  await test('a correction without a reason is refused before anything is written', async () => {
    const prisma = makePrisma();
    await assert.rejects(
      () => makeService(prisma).priceAndSubmit(DOC_ID, [
        { itemId: 'it-1', estimatedUnitPrice: 5000, category: 'IT Hardware' },
        { itemId: 'it-2', estimatedUnitPrice: 2000, category: 'Office Supplies' },
      ], BUYER),
      /needs a reason/i,
    );
    assert.strictEqual(prisma.__calls.itemUpdate.length, 0, 'no line may change');
    assert.strictEqual(prisma.__calls.submits.length, 0, 'the chain must not start');
  });

  await test('a correction with a reason saves it, audits old → new and tells the requester', async () => {
    const prisma = makePrisma();
    const reason = 'Mouse is IT hardware, not general supplies';
    const res = await makeService(prisma).priceAndSubmit(
      DOC_ID,
      [
        { itemId: 'it-1', estimatedUnitPrice: 5000, category: 'IT Hardware' },
        { itemId: 'it-2', estimatedUnitPrice: 2000 },
      ],
      BUYER,
      reason,
    );
    assert.strictEqual(res.categoryCorrections, 1);
    const byId = Object.fromEntries(prisma.__calls.itemUpdate.map((u: any) => [u.where.id, u.data]));
    assert.deepStrictEqual([byId['it-1'].estimatedUnitPrice, byId['it-1'].category], [5000, 'IT Hardware']);
    assert.deepStrictEqual([byId['it-2'].estimatedUnitPrice, byId['it-2'].category], [2000, 'Office Supplies'], 'an omitted line keeps its category');

    const audit = prisma.__calls.audit.find((a: any) => a.action === 'PURCHASE_REQUEST_CATEGORY_CORRECTED');
    assert.ok(audit, 'the correction must be audited');
    assert.strictEqual(audit.oldValue.category, 'IT Equipment');
    assert.strictEqual(audit.newValue.category, 'IT Hardware');
    assert.strictEqual(audit.newValue.reason, reason);
    assert.strictEqual(audit.userId, BUYER.userId, 'the actor is recorded');

    const note = prisma.__calls.notify.find((n: any) => /Category corrected/.test(n.title));
    assert.ok(note, 'the requester must be told');
    assert.strictEqual(note.userId, ACTOR.userId);
    assert.ok(note.body.includes('IT Equipment → IT Hardware'), note.body);
    assert.ok(note.body.includes(reason), note.body);
  });

  await test('sending the same category is a confirmation — no correction audit, no extra notice', async () => {
    const prisma = makePrisma();
    const res = await makeService(prisma).priceAndSubmit(DOC_ID, [
      { itemId: 'it-1', estimatedUnitPrice: 5000, category: 'IT Equipment' },
      { itemId: 'it-2', estimatedUnitPrice: 2000, category: 'Office Supplies' },
    ], BUYER);
    assert.strictEqual(res.categoryCorrections, 0);
    assert.ok(!prisma.__calls.audit.some((a: any) => a.action === 'PURCHASE_REQUEST_CATEGORY_CORRECTED'));
    assert.strictEqual(prisma.__calls.notify.length, 1, 'only the Priced notice is sent');
  });

  // ============ 6) confirm/correct category on a priced DRAFT ============
  console.log('\n-- confirmCategories() on a priced draft --');

  await test('corrects a category with a reason, audits it and notifies — without submitting', async () => {
    const doc = pricingDoc();
    doc.purchaseRequest.items.forEach((i: any) => (i.estimatedUnitPrice = '5000'));
    const prisma = makePrisma(doc);
    const res = await makeService(prisma).confirmCategories(
      DOC_ID,
      [{ itemId: 'it-1', category: 'IT Hardware' }, { itemId: 'it-2', category: 'Office Supplies' }],
      BUYER,
      'A mouse is IT hardware',
    );
    assert.deepStrictEqual(res, { success: true, corrections: 1 });
    // test 10: the corrected line carries the confirmation stamp too
    const upd0 = prisma.__calls.itemUpdate.find((x: any) => x.where.id === 'it-1' && x.data.category === 'IT Hardware');
    assert.ok(upd0, 'the corrected line is written');
    assert.strictEqual(upd0.data.categoryConfirmedById, BUYER.userId);
    assert.ok(upd0.data.categoryConfirmedAt instanceof Date);
    const audit = prisma.__calls.audit.at(-1);
    assert.strictEqual(audit.action, 'PURCHASE_REQUEST_CATEGORY_CORRECTED');
    assert.strictEqual(audit.oldValue.category, 'IT Equipment');
    assert.strictEqual(audit.newValue.category, 'IT Hardware');
    assert.strictEqual(audit.newValue.reason, 'A mouse is IT hardware');
    assert.strictEqual(prisma.__calls.notify[0].title, 'Category corrected — PR-202611-0007');
    assert.strictEqual(prisma.__calls.publishedCorrection, 1, 'the SSE push fires once, after the commit');
    assert.strictEqual(prisma.__calls.mirroredCorrection.notifyRows, 1, 'the Telegram mirror fires after the commit too');
    assert.match(prisma.__calls.mirroredCorrection.args[1], /Category corrected/, 'the mirror carries the correction title');
    assert.strictEqual(prisma.__calls.submits.length, 0, 'the request must stay DRAFT');
  });

  await test('refuses a correction without a reason and writes nothing', async () => {
    const doc = pricingDoc();
    doc.purchaseRequest.items.forEach((i: any) => (i.estimatedUnitPrice = '5000'));
    const prisma = makePrisma(doc);
    await assert.rejects(
      () => makeService(prisma).confirmCategories(DOC_ID, [{ itemId: 'it-1', category: 'IT Hardware' }], BUYER),
      /needs a reason/i,
    );
    assert.strictEqual(prisma.__calls.itemUpdate.length, 0);
    assert.strictEqual(prisma.__calls.audit.length, 0);
  });

  await test('sending the stored category is a confirmation — stamps the line, no correction audit, no notice', async () => {
    const doc = pricingDoc();
    doc.purchaseRequest.items.forEach((i: any) => (i.estimatedUnitPrice = '5000'));
    const prisma = makePrisma(doc);
    const res = await makeService(prisma).confirmCategories(
      DOC_ID,
      [{ itemId: 'it-1', category: 'IT Equipment' }],
      BUYER,
    );
    assert.deepStrictEqual(res, { success: true, corrections: 0 });
    // test 10: a same-value confirmation now stamps the line (one write) and
    // records the confirmation audit — still no correction, no requester notice
    assert.strictEqual(prisma.__calls.itemUpdate.length, 1);
    assert.strictEqual(prisma.__calls.itemUpdate[0].data.categoryConfirmedById, BUYER.userId);
    assert.ok(prisma.__calls.itemUpdate[0].data.categoryConfirmedAt instanceof Date);
    assert.ok(!prisma.__calls.audit.some((a: any) => a.action === 'PURCHASE_REQUEST_CATEGORY_CORRECTED'));
    assert.ok(prisma.__calls.audit.some((a: any) => a.action === 'PURCHASE_REQUEST_CATEGORY_CONFIRMED'));
    assert.strictEqual(prisma.__calls.notify.length, 0);
  });

  await test('a request that already left DRAFT is refused', async () => {
    const doc = pricingDoc({ status: 'PENDING_APPROVAL' });
    const prisma = makePrisma(doc);
    await assert.rejects(
      () => makeService(prisma).confirmCategories(DOC_ID, [{ itemId: 'it-1', category: 'IT Hardware' }], BUYER, 'x'),
      /draft/i,
    );
  });

  // ------------------------------------------------------------------ report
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
