/**
 * P1-4 — submit guard for the headless department chain (Req 7, plan §13 S-7.3).
 *
 * A PR whose approval chain starts with a Department Head step had no approver
 * when the department, its parents and its branch had no head: only
 * Administration-on-behalf or SYSTEM_ADMIN could sign, and nothing warned at
 * submit. The guard now:
 *   1. refuses a PR whose requester has no department (no head step can resolve);
 *   2. refuses a PR when no head exists anywhere up the tree or at the branch;
 *   3. lets the parent-department / branch fallback through, records WHY on the
 *      document, audits it and notifies Administration + the requester;
 *   4. warns the same way when the requester is the only head (self-approval is
 *      blocked, so Administration must sign);
 *   5. leaves every other document type unchanged.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/workflow-submit-guard.test.ts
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack ?? e.message : e}`);
    });
}

const ACTOR = { userId: 'u-req', username: 'requester' };

const PR_DOC = {
  id: 'req-1',
  docNumber: 'PR-202610-0001',
  title: 'Purchase: A4 Paper',
  docType: 'PURCHASE_REQUEST',
  requesterId: ACTOR.userId,
  departmentId: 'dep-1',
  status: 'DRAFT',
  currentLevel: 0,
  totalLevels: 1,
};

const HEAD_STEP_WORKFLOW = {
  id: 'wf-pr', module: 'PURCHASE_REQUEST', active: true, minAmount: null, maxAmount: 500000,
  steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }],
};

function makePrisma(over: { doc?: any; workflow?: any } = {}) {
  const doc = over.doc ?? PR_DOC;
  const workflow = over.workflow ?? HEAD_STEP_WORKFLOW;
  const calls: { updates: any[]; audit: any[]; notifyMany: any[]; actions: any[] } = {
    updates: [], audit: [], notifyMany: [], actions: [],
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => doc,
      update: async (a: any) => { calls.updates.push(a.data); return { ...doc, ...a.data }; },
    },
    approvalWorkflow: {
      findMany: async () => [workflow],
      findFirst: async () => null,
    },
    purchaseRequest: {
      findUnique: async () => ({ id: 'pr-1', items: [{ quantity: 1, estimatedUnitPrice: 90000 }] }),
      update: async () => ({}),
    },
    purchaseRequestItem: { findMany: async () => [] },
    approvalAction: { create: async (a: any) => { calls.actions.push(a.data); return a.data; } },
    userRole: {
      // role names of the requester (auto-sign check) vs the staff fan-out
      findMany: async (a: any) => (a?.where?.userId
        ? []
        : [{ userId: 'u-admin1' }, { userId: 'u-admin1' }, { userId: 'u-sys' }]),
    },
    approvalDelegation: { findMany: async () => [] },
    __calls: calls,
  };
  return prisma;
}

function makeService(prisma: any, heads?: any) {
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const notifications = {
    notifyMany: async (ids: string[], n: any) => { prisma.__calls.notifyMany.push({ ids, n }); },
    notify: async () => undefined,
  };
  const audit = { log: async (e: any) => { prisma.__calls.audit.push(e); } };
  return new WorkflowService(
    prisma,
    { next: async () => 'PR-202610-0001' } as any,
    notifications as any,
    audit as any,
    undefined,
    heads,
  );
}

const headsFor = (userIds: string[], source: 'DEPARTMENT' | 'PARENT' | 'BRANCH' | 'NONE') => ({
  headUserIds: async () => userIds,
  headDepartmentIds: async () => [],
  headSource: async () => ({ userIds, source }),
});

async function main() {
  console.log('\n-- P1-4 submit guard (PR department chain) --');

  await test('no department on the requester REJECTS with an actionable message', async () => {
    const prisma = makePrisma({ doc: { ...PR_DOC, departmentId: null } });
    await assert.rejects(() => makeService(prisma).submit('req-1', ACTOR), /has no department/i);
    assert.strictEqual(prisma.__calls.updates.length, 0, 'the status may not move');
  });

  await test('no head anywhere in the tree REJECTS instead of deadlocking', async () => {
    const prisma = makePrisma();
    await assert.rejects(
      () => makeService(prisma, headsFor([], 'NONE')).submit('req-1', ACTOR),
      /No Department Head is set/i,
    );
    assert.strictEqual(prisma.__calls.updates.length, 0);
  });

  await test('parent-department fallback is recorded, audited and notified', async () => {
    const prisma = makePrisma();
    await makeService(prisma, headsFor(['u-head'], 'PARENT')).submit('req-1', ACTOR);
    const data = prisma.__calls.updates[0];
    assert.strictEqual(data.status, 'PENDING_APPROVAL');
    assert.ok(/parent department head/i.test(data.fallbackReason), `reason: ${data.fallbackReason}`);
    const audit = prisma.__calls.audit.find((a: any) => a.action === 'REQUEST_ROUTED_FALLBACK');
    assert.ok(audit, 'the fallback must be audited');
    assert.strictEqual(audit.newValue.code, 'HEAD_FROM_PARENT');
    const note = prisma.__calls.notifyMany.find((n: any) => /fallback/i.test(n.n.title));
    assert.ok(note, 'Administration and the requester must be told');
    assert.ok(note.ids.includes('u-admin1') && note.ids.includes(ACTOR.userId), `ids: ${note.ids}`);
  });

  await test('branch fallback is recorded with the branch reason', async () => {
    const prisma = makePrisma();
    await makeService(prisma, headsFor(['u-branch'], 'BRANCH')).submit('req-1', ACTOR);
    assert.ok(/branch head/i.test(prisma.__calls.updates[0].fallbackReason));
    assert.strictEqual(
      prisma.__calls.audit.find((a: any) => a.action === 'REQUEST_ROUTED_FALLBACK').newValue.code,
      'HEAD_FROM_BRANCH',
    );
  });

  await test('requester is the only head: recorded (not blocked) for Administration', async () => {
    const prisma = makePrisma();
    await makeService(prisma, headsFor([ACTOR.userId], 'DEPARTMENT')).submit('req-1', ACTOR);
    const data = prisma.__calls.updates[0];
    assert.strictEqual(data.status, 'PENDING_APPROVAL');
    assert.ok(/requester is the only Department Head/i.test(data.fallbackReason), `reason: ${data.fallbackReason}`);
    assert.strictEqual(
      prisma.__calls.audit.find((a: any) => a.action === 'REQUEST_ROUTED_FALLBACK').newValue.code,
      'REQUESTER_IS_HEAD',
    );
  });

  await test('a normal department head leaves no fallback record', async () => {
    const prisma = makePrisma();
    await makeService(prisma, headsFor(['u-head'], 'DEPARTMENT')).submit('req-1', ACTOR);
    assert.strictEqual(prisma.__calls.updates[0].fallbackReason, undefined);
    assert.ok(!prisma.__calls.audit.some((a: any) => a.action === 'REQUEST_ROUTED_FALLBACK'));
  });

  await test('another document type without a head is still allowed (guard is PR-only)', async () => {
    const prisma = makePrisma({
      doc: { ...PR_DOC, docType: 'CAR_REQUEST' },
      workflow: { ...HEAD_STEP_WORKFLOW, module: 'CAR_REQUEST', minAmount: null, maxAmount: null },
    });
    await makeService(prisma, headsFor([], 'NONE')).submit('req-1', ACTOR);
    assert.strictEqual(prisma.__calls.updates[0].status, 'PENDING_APPROVAL');
  });

  await test('a workflow without a Department Head step is untouched', async () => {
    const prisma = makePrisma({
      workflow: { ...HEAD_STEP_WORKFLOW, steps: [{ level: 1, roleName: 'ADMINISTRATION' }] },
    });
    await makeService(prisma, headsFor([], 'NONE')).submit('req-1', ACTOR);
    assert.strictEqual(prisma.__calls.updates[0].status, 'PENDING_APPROVAL');
    assert.strictEqual(prisma.__calls.updates[0].fallbackReason, undefined);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('FAIL: ' + failures.join(' | '));
    process.exit(1);
  }
}

void main();
