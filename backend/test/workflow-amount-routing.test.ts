/**
 * Phase 2 (R3) — amount-based approval routing (Procurement design §8).
 *
 * Contract: WorkflowService.submit() must resolve the approval workflow by the
 * PR's estimated total — the active ApprovalWorkflow whose amount band
 * [minAmount, maxAmount] (inclusive, optional bounds) contains the total —
 * falling back to the module's unbounded default workflow, then to the
 * GENERIC_REQUEST fallback. Non-amount doc types (cars, meetings, …) keep the
 * old by-docType routing and must never look up an amount at all.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/workflow-amount-routing.test.ts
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

const ACTOR = { userId: 'u-1', username: 'requester' };

/** The four PURCHASE_REQUEST bands seeded by seed.js (design §8 examples). */
const PR_BAND_WORKFLOWS = [
  { id: 'wf-band-1', module: 'PURCHASE_REQUEST', active: true, minAmount: null, maxAmount: 500000, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }] },
  { id: 'wf-band-2', module: 'PURCHASE_REQUEST', active: true, minAmount: 500001, maxAmount: 2000000, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }, { level: 2, roleName: 'ADMINISTRATION' }] },
  { id: 'wf-band-3', module: 'PURCHASE_REQUEST', active: true, minAmount: 2000001, maxAmount: 10000000, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }, { level: 2, roleName: 'ADMINISTRATION' }, { level: 3, roleName: 'FINANCE' }] },
  { id: 'wf-band-4', module: 'PURCHASE_REQUEST', active: true, minAmount: 10000001, maxAmount: null, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }, { level: 2, roleName: 'ADMINISTRATION' }, { level: 3, roleName: 'FINANCE' }, { level: 4, roleName: 'MANAGEMENT' }] },
];

const CAR_DEFAULT_WORKFLOW = { id: 'wf-car', module: 'CAR_REQUEST', active: true, minAmount: null, maxAmount: null, steps: [{ level: 1, roleName: 'ADMINISTRATION' }] };

const PR_DEFAULT_WORKFLOW = { id: 'wf-pr-default', module: 'PURCHASE_REQUEST', active: true, minAmount: null, maxAmount: null, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }, { level: 2, roleName: 'MANAGEMENT' }] };

function makePrisma(opts: { docType: string; items?: any[]; workflows?: any[]; prRow?: any }) {
  const calls: any = { docUpdates: [], actions: [], prLookups: 0 };
  const prisma: any = {
    requestDocument: {
      // P1-4: a PR needs a department whose head can sign, or submit is refused
      findUnique: async () => ({ id: 'req-1', docType: opts.docType, status: 'DRAFT', requesterId: ACTOR.userId, docNumber: 'PR-202610-0001', title: 'Test', currentLevel: 0, totalLevels: 0, departmentId: 'dep-1' }),
      update: async (a: any) => {
        calls.docUpdates.push(a.data);
        return a.data;
      },
      findMany: async () => [],
      updateMany: async () => ({ count: 0 }),
      count: async () => 0,
    },
    purchaseRequest: {
      findUnique: async () => {
        calls.prLookups++;
        if (opts.prRow !== undefined) return opts.prRow;
        return opts.items ? { id: 'pr-1', items: opts.items } : null;
      },
    },
    // Test 10 gate: the amount suite's lines are confirmed by construction,
    // so the submit guard reads an empty unconfirmed list (the dedicated
    // test-10 cases below override this mock)
    purchaseRequestItem: {
      findMany: async () => [],
    },
    approvalWorkflow: {
      findMany: async () => opts.workflows ?? PR_BAND_WORKFLOWS,
      findFirst: async () => null,
    },
    approvalStep: { findFirstOrThrow: async () => ({ level: 1, roleName: 'DEPARTMENT_HEAD' }) },
    approvalAction: {
      create: async (a: any) => {
        calls.actions.push(a.data);
        return a.data;
      },
    },
    userRole: { findMany: async () => [] },
    approvalDelegation: { findMany: async () => [] },
    $transaction: async (ops: any[]) => Promise.all(ops.map((op: any) => (typeof op === 'function' ? op(prisma) : op))),
    __calls: calls,
  };
  return prisma;
}

function makeService(prisma: any) {
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;
  return new WorkflowService(
    prisma,
    {} as any, // numbering (unused on submit)
    { notifyMany: noop, notify: noop } as any,
    { log: noop } as any,
    undefined,
    // P1-4: a normal department with one head — the guard lets it through
    {
      headUserIds: async () => ['u-head'],
      headDepartmentIds: async () => [],
      headSource: async () => ({ userIds: ['u-head'], source: 'DEPARTMENT' }),
    } as any,
  );
}

function item(unitPrice: number, quantity: number) {
  return { estimatedUnitPrice: unitPrice, quantity, category: 'Office Supplies', categoryConfirmedAt: new Date() };
}

async function submitAndGetUpdate(opts: { docType: string; items?: any[]; workflows?: any[]; prRow?: any }) {
  const prisma = makePrisma(opts);
  const svc = makeService(prisma);
  await svc.submit('req-1', ACTOR);
  assert.strictEqual(prisma.__calls.docUpdates.length, 1, 'request document must be updated once');
  return prisma.__calls.docUpdates[0];
}

async function main() {
  console.log('\n-- amount-based workflow routing (Procurement design §8) --');

  await test('PR at 400,000 routes to the ≤500K band (1 level, L1 DEPARTMENT_HEAD)', async () => {
    const update = await submitAndGetUpdate({ docType: 'PURCHASE_REQUEST', items: [item(8000, 50)] });
    assert.strictEqual(update.totalLevels, 1);
    assert.strictEqual(update.currentLevel, 1);
  });

  await test('PR at exactly 500,000 stays in the ≤500K band (inclusive maxAmount)', async () => {
    const update = await submitAndGetUpdate({ docType: 'PURCHASE_REQUEST', items: [item(5000, 100)] });
    assert.strictEqual(update.totalLevels, 1);
  });

  await test('PR at 500,001 moves to the 500,001–2M band (2 levels)', async () => {
    const update = await submitAndGetUpdate({ docType: 'PURCHASE_REQUEST', items: [item(50001, 10)] });
    assert.strictEqual(update.totalLevels, 2);
  });

  await test('multi-item PR totals are summed before band matching (5M → 3-level band)', async () => {
    const update = await submitAndGetUpdate({ docType: 'PURCHASE_REQUEST', items: [item(1000000, 4), item(500000, 2)] });
    assert.strictEqual(update.totalLevels, 3);
  });

  await test('PR above 10,000,000 routes to the 4-level band', async () => {
    const update = await submitAndGetUpdate({ docType: 'PURCHASE_REQUEST', items: [item(5000000, 3)] });
    assert.strictEqual(update.totalLevels, 4);
    assert.strictEqual(update.currentLevel, 1);
  });

  await test('non-amount doc type (CAR_REQUEST) routes to the unbounded default and never looks up an amount', async () => {
    const update = await submitAndGetUpdate({ docType: 'CAR_REQUEST', workflows: [CAR_DEFAULT_WORKFLOW], items: [item(999, 1)] });
    assert.strictEqual(update.totalLevels, 1);
    const prisma = makePrisma({ docType: 'CAR_REQUEST', workflows: [CAR_DEFAULT_WORKFLOW], items: [item(999, 1)] });
    const svc = makeService(prisma);
    await svc.submit('req-1', ACTOR);
    assert.strictEqual(prisma.__calls.prLookups, 0, 'amountFor must short-circuit for non-amount doc types');
  });

  await test('PR with no priced line is refused — a 0 total would take the cheapest band', async () => {
    const prisma = makePrisma({ docType: 'PURCHASE_REQUEST', items: [{ estimatedUnitPrice: null, quantity: 3 }] });
    const svc = makeService(prisma);
    await assert.rejects(() => svc.submit('req-1', ACTOR), /estimated unit price/i);
    assert.strictEqual(prisma.__calls.docUpdates.length, 0, 'no status change before the estimate exists');
  });

  await test('PR without a purchaseRequest row falls back to the unbounded default workflow', async () => {
    const update = await submitAndGetUpdate({ docType: 'PURCHASE_REQUEST', workflows: [PR_DEFAULT_WORKFLOW, ...PR_BAND_WORKFLOWS], prRow: null });
    assert.strictEqual(update.totalLevels, 2, 'unbounded default workflow should win when no amount is known');
  });

  await test('no band matches and no default → GENERIC_REQUEST fallback is not silently broken (throws config error)', async () => {
    const prisma = makePrisma({ docType: 'PURCHASE_REQUEST', workflows: [], items: [item(1000, 1)] });
    const svc = makeService(prisma);
    await assert.rejects(() => svc.submit('req-1', ACTOR), /No active workflow configured/);
  });

  await test('submit freezes the resolved chain on the document and snapshots the step role', async () => {
    const prisma = makePrisma({ docType: 'PURCHASE_REQUEST', items: [item(8000, 50)] });
    const svc = makeService(prisma);
    await svc.submit('req-1', ACTOR);
    const update = prisma.__calls.docUpdates[0];
    assert.strictEqual(update.workflowId, 'wf-band-1', 'the resolved workflow is frozen on the document');
    assert.ok(update.levelEnteredAt instanceof Date, 'the level clock starts at submit');
    const submit = prisma.__calls.actions[0];
    assert.strictEqual(submit.workflowId, 'wf-band-1', 'the SUBMIT action records its chain');
    assert.strictEqual(submit.roleName, 'DEPARTMENT_HEAD', 'and the role the chain opens at');
  });

  await test('an in-flight PR keeps its frozen chain after the bands are edited', async () => {
    // The document was submitted on wf-frozen-old. The <=500K band now points at
    // a different workflow — the running approval must not move.
    const FROZEN = {
      id: 'wf-frozen-old', module: 'PURCHASE_REQUEST', active: true, minAmount: null, maxAmount: 500000,
      steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }, { level: 2, roleName: 'MANAGEMENT' }],
    };
    const EDITED_BAND = {
      id: 'wf-band-new', module: 'PURCHASE_REQUEST', active: true, minAmount: null, maxAmount: 500000,
      steps: [{ level: 1, roleName: 'FINANCE' }],
    };
    let stepQuery: any = null;
    const created: any[] = [];
    const prisma: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'req-1', docType: 'PURCHASE_REQUEST', status: 'PENDING_APPROVAL', requesterId: 'u-req',
          docNumber: 'PR-202610-0002', title: 'Test', currentLevel: 2, totalLevels: 2,
          departmentId: 'dep-1', workflowId: FROZEN.id,
        }),
        updateMany: async () => ({ count: 1 }),
        findMany: async () => [],
        count: async () => 0,
      },
      purchaseRequest: { findUnique: async () => ({ id: 'pr-1', items: [item(8000, 50)] }) },
      approvalWorkflow: {
        findUnique: async (a: any) => (a.where.id === FROZEN.id ? FROZEN : null),
        findMany: async () => [EDITED_BAND],
        findFirst: async () => null,
      },
      approvalStep: {
        findFirstOrThrow: async (a: any) => {
          stepQuery = a;
          return FROZEN.steps.find((s) => s.level === a.where.level);
        },
      },
      approvalAction: {
        create: async (a: any) => { created.push(a.data); return a.data; },
        findFirst: async () => null,
      },
      userRole: { findMany: async () => [{ userId: 'u-super', role: { name: 'SYSTEM_ADMIN' } }] },
      approvalDelegation: { findMany: async () => [] },
      $transaction: async (fn: any) =>
        typeof fn === 'function' ? fn(prisma) : Promise.all(fn.map((o: any) => (typeof o === 'function' ? o(prisma) : o))),
    };
    const svc = makeService(prisma);
    await svc.approve('req-1', 'ok', { userId: 'u-super', username: 'sysadmin' });
    assert.strictEqual(stepQuery?.where?.workflowId, FROZEN.id, 'the step must come from the frozen workflow');
    const final = created.find((a) => a.action === 'FINAL_APPROVE');
    assert.ok(final, 'the last level must be a final approval');
    assert.strictEqual(final.workflowId, FROZEN.id, 'the action records the frozen chain');
    assert.strictEqual(final.roleName, 'MANAGEMENT', 'and the role that actually signed');
    assert.ok(!created.some((a) => a.roleName === 'FINANCE'), 'the edited band must not leak into the running chain');
  });


  // ==== acceptance test 10: category confirmation gate ====
  await test('test10: a line with no category does not submit', async () => {
    const prisma = makePrisma({ docType: 'PURCHASE_REQUEST', items: [item(8000, 50)] });
    prisma.purchaseRequestItem.findMany = async () => [{ description: 'Blank category line' }];
    const svc = makeService(prisma);
    await assert.rejects(() => svc.submit('req-1', ACTOR), /confirm or set the category/i);
    assert.strictEqual(prisma.__calls.docUpdates.length, 0, 'no routing before confirmation');
  });

  await test('test10: a line Administration never confirmed does not submit', async () => {
    const prisma = makePrisma({ docType: 'PURCHASE_REQUEST', items: [item(8000, 50)] });
    prisma.purchaseRequestItem.findMany = async () => [{ description: 'Unconfirmed line' }];
    const svc = makeService(prisma);
    await assert.rejects(() => svc.submit('req-1', ACTOR), /Unconfirmed line/);
    assert.strictEqual(prisma.__calls.docUpdates.length, 0);
  });

  await test('test10: every line confirmed -> submit proceeds', async () => {
    const prisma = makePrisma({ docType: 'PURCHASE_REQUEST', items: [item(8000, 50)] });
    // default mock answers [] (all confirmed)
    const svc = makeService(prisma);
    await svc.submit('req-1', ACTOR);
    assert.strictEqual(prisma.__calls.docUpdates.length, 1);
    assert.strictEqual(prisma.__calls.docUpdates[0].status, 'PENDING_APPROVAL');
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
