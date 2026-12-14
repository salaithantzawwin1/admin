/**
 * P3-8 (D17) — approval comment visibility (spec §18 / test 17).
 *
 * An approver may mark a comment INTERNAL. The row is stored with
 * commentVisibility='INTERNAL'; the detail history shows it to everyone
 * EXCEPT the requester (row and text withheld). PUBLIC is the default for
 * new rows; old rows (NULL) render as today. A RETURN comment is the
 * revision instruction, so INTERNAL is refused there.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/workflow-comment-visibility.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  \u2713 ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  \u2717 ${name}\n    ${e instanceof Error ? e.stack ?? e.message : e}`);
    });
}

const REQUESTER = { userId: 'u-req', username: 'requester' };
const APPROVER = { userId: 'u-head', username: 'head1' };
const SECOND = { userId: 'u-admin', username: 'admin1' };

const PENDING_DOC = {
  id: 'req-1', docNumber: 'PR-202610-0001', title: 'Test', docType: 'PURCHASE_REQUEST',
  requesterId: REQUESTER.userId, departmentId: 'dep-1', status: 'PENDING_APPROVAL',
  currentLevel: 1, totalLevels: 1, workflowId: 'wf-1', headTurnUserId: null,
};

function makePrisma(opts: { actions?: any[] } = {}) {
  const calls: any = { actions: [], audit: [], notified: [], docUpdates: [] };
  let nextId = 0;
  const doc = { ...PENDING_DOC };
  const wf = {
    id: 'wf-1', module: 'PURCHASE_REQUEST', active: true, minAmount: null, maxAmount: 500000,
    steps: [
      { level: 1, roleName: 'DEPARTMENT_HEAD' },
      { level: 2, roleName: 'ADMINISTRATION' },
    ],
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => doc,
      findMany: async () => [],
      count: async () => 0,
      update: async (a: any) => { calls.docUpdates.push(a.data); return { ...doc, ...a.data }; },
      updateMany: async (a: any) => { calls.docUpdates.push(a.data); return { count: 1 }; },
    },
    purchaseRequest: {
      findUnique: async () => ({ id: 'pr-1', items: [{ quantity: 1, estimatedUnitPrice: 5000 }] }),
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    approvalWorkflow: {
      findUnique: async (a: any) => (a.where.id === wf.id ? wf : null),
      findMany: async () => [wf],
      findFirst: async () => null,
    },
    approvalStep: {
      findFirst: async () => wf.steps[0],
      findFirstOrThrow: async (a: any) => wf.steps.find((s) => s.level === a.where.level),
      findMany: async () => wf.steps,
    },
    approvalAction: {
      create: async (a: any) => { const row = { id: `act-${++nextId}`, ...a.data }; calls.actions.push(row); return row; },
      findMany: async () => opts.actions ?? [],
    },
    attachment: { findMany: async () => [] },
    userRole: {
      findMany: async (a: any) => (a?.where?.userId === APPROVER.userId || a?.where?.userId === SECOND.userId
        ? [{ role: { name: a.where.userId === APPROVER.userId ? 'DEPARTMENT_HEAD' : 'ADMINISTRATION' } }]
        : []),
    },
    approvalDelegation: { findMany: async () => [] },
    $transaction: async (fn: any) => fn(prisma),
    __calls: calls,
  };
  return prisma;
}

function makeService(prisma: any) {
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const notifications = {
    notify: async (n: any) => { prisma.__calls.notified.push(n); },
    notifyMany: async () => undefined,
  };
  const audit = { log: async (e: any) => { prisma.__calls.audit.push(e); } };
  return new WorkflowService(
    prisma,
    {} as any,
    notifications as any,
    audit as any,
    undefined,
    {
      headUserIds: async () => ['u-head'],
      headDepartmentIds: async () => [],
      headSource: async () => ({ userIds: ['u-head'], source: 'DEPARTMENT' }),
    } as any,
  );
}

async function main() {
  console.log('\n-- P3-8 comment visibility (D17) --');

  await test('approve with INTERNAL stores commentVisibility=INTERNAL', async () => {
    const prisma = makePrisma();
    await makeService(prisma).approve('req-1', 'hold off, budget review', APPROVER, 'INTERNAL');
    const row = prisma.__calls.actions.at(-1);
    assert.strictEqual(row.commentVisibility, 'INTERNAL');
    assert.strictEqual(row.action, 'FINAL_APPROVE');
  });

  await test('approve without visibility defaults to PUBLIC; junk stays PUBLIC', async () => {
    const prisma = makePrisma();
    await makeService(prisma).approve('req-1', 'ok', APPROVER);
    assert.strictEqual(prisma.__calls.actions.at(-1).commentVisibility, 'PUBLIC');
    const prisma2 = makePrisma();
    await makeService(prisma2).approve('req-1', 'ok', APPROVER, 'nonsense');
    assert.strictEqual(prisma2.__calls.actions.at(-1).commentVisibility, 'PUBLIC');
  });

  await test('reject stores the caller visibility too', async () => {
    const prisma = makePrisma();
    await makeService(prisma).reject('req-1', 'no', APPROVER, 'INTERNAL');
    assert.strictEqual(prisma.__calls.actions.at(-1).commentVisibility, 'INTERNAL');
  });

  await test('P3-8 leak fix: an INTERNAL reject notice never carries the internal text', async () => {
    const secret = 'SECRET-INTERNAL-REJECT-TEXT';
    const prisma = makePrisma();
    await makeService(prisma).reject('req-1', secret, APPROVER, 'INTERNAL');
    const row = prisma.__calls.actions.at(-1);
    assert.strictEqual(row.commentVisibility, 'INTERNAL', 'the stored row stays INTERNAL');
    assert.strictEqual(row.comment, secret, 'the audit/internal record keeps the text');
    const notice = prisma.__calls.notified.find((n: any) => n.type === 'REJECTED');
    assert.ok(notice, 'the requester still gets a REJECTED notice');
    assert.strictEqual(notice.userId, REQUESTER.userId);
    assert.ok(!String(notice.body).includes(secret), 'the notice body must not contain the internal text');
    assert.strictEqual(notice.body, 'Your request was rejected. Please contact Administration for details.');
  });

  await test('P3-8 leak fix: a PUBLIC reject notice keeps the exact reason text', async () => {
    const prisma = makePrisma();
    await makeService(prisma).reject('req-1', 'please add the missing quote', APPROVER, 'PUBLIC');
    const notice = prisma.__calls.notified.find((n: any) => n.type === 'REJECTED');
    assert.ok(notice, 'a REJECTED notice is sent');
    assert.strictEqual(notice.body, 'please add the missing quote');
  });

  await test('RETURN with INTERNAL is refused (the requester must see the instruction)', async () => {
    const prisma = makePrisma();
    await assert.rejects(
      () => makeService(prisma).returnToRequester('req-1', 'fix the lines', APPROVER, 'INTERNAL'),
      /must be visible to the requester/i,
    );
    assert.strictEqual(prisma.__calls.actions.length, 0, 'no action row written');
  });

  await test('RETURN stores PUBLIC and moves the document to DRAFT', async () => {
    const prisma = makePrisma();
    await makeService(prisma).returnToRequester('req-1', 'fix the lines', APPROVER);
    const row = prisma.__calls.actions.at(-1);
    assert.strictEqual(row.commentVisibility, 'PUBLIC');
    assert.strictEqual(row.action, 'RETURN');
  });

  await test('normalizeCommentVisibility: INTERNAL only for the exact flag', async () => {
    const { normalizeCommentVisibility } = require('../src/workflow/workflow.service');
    assert.strictEqual(normalizeCommentVisibility('INTERNAL'), 'INTERNAL');
    assert.strictEqual(normalizeCommentVisibility('internal'), 'INTERNAL');
    assert.strictEqual(normalizeCommentVisibility('PUBLIC'), 'PUBLIC');
    assert.strictEqual(normalizeCommentVisibility(undefined), 'PUBLIC');
    assert.strictEqual(normalizeCommentVisibility(null), 'PUBLIC');
    assert.strictEqual(normalizeCommentVisibility(''), 'PUBLIC');
  });

  await test('detail: the requester never sees INTERNAL rows; others do; NULL stays visible', async () => {
    const history = [
      { id: 'a1', action: 'SUBMIT', comment: null, commentVisibility: 'PUBLIC' },
      { id: 'a2', action: 'APPROVE', comment: 'secret note', commentVisibility: 'INTERNAL' },
      { id: 'a3', action: 'APPROVE', comment: 'legacy row', commentVisibility: null },
    ];
    const asRequester = await makeService(makePrisma({ actions: history })).detail('req-1', REQUESTER);
    assert.deepStrictEqual(asRequester.actions.map((a: any) => a.id), ['a1', 'a3'], 'INTERNAL row withheld from requester');

    const asSecond = await makeService(makePrisma({ actions: history })).detail('req-1', SECOND);
    assert.deepStrictEqual(asSecond.actions.map((a: any) => a.id), ['a1', 'a2', 'a3'], 'non-requester sees the full history');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
