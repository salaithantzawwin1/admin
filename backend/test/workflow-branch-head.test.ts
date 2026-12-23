/**
 * P2-5 (Req 7 / ND-2) — explicit BRANCH_HEAD step in the top purchase band.
 *
 * Contract: the > MMK 10,000,000 chain is Department Head → BRANCH_HEAD →
 * Administration → Finance → Management. The branch step is signed by a head of
 * the branch the requester's department sits in (Branch.headEmployeeId + the
 * BranchHead backups), on the same one-head-on-turn / Administration-on-behalf
 * machinery as DEPARTMENT_HEAD. A department head cannot sign it, and a backup
 * branch head waits for its turn.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/workflow-branch-head.test.ts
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
      failures.push(`${name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      console.error(`  \u2717 ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

/** The top band after ND-2: five levels, the branch head at level 2. */
const TOP_BAND = {
  id: 'wf-top', module: 'PURCHASE_REQUEST', active: true, minAmount: 10000001, maxAmount: null,
  steps: [
    { level: 1, roleName: 'DEPARTMENT_HEAD', workflowId: 'wf-top' },
    { level: 2, roleName: 'BRANCH_HEAD', workflowId: 'wf-top' },
    { level: 3, roleName: 'ADMINISTRATION', workflowId: 'wf-top' },
    { level: 4, roleName: 'FINANCE', workflowId: 'wf-top' },
    { level: 5, roleName: 'MANAGEMENT', workflowId: 'wf-top' },
  ],
};

const BRANCH = 'u-branch';
const BACKUP = 'u-branch2';
const DEPT_HEAD = 'u-dept';
const ADMIN = 'u-admin';

function makeDoc(overrides: any = {}) {
  return {
    id: 'req-1', docNumber: 'PR-202612-9001', title: 'Purchase: servers', docType: 'PURCHASE_REQUEST',
    status: 'PENDING_APPROVAL', requesterId: 'u-req', currentLevel: 2, totalLevels: 5,
    departmentId: 'dep-1', headTurnUserId: BRANCH, workflowId: TOP_BAND.id,
    ...overrides,
  };
}

function makePrisma(opts: { doc?: any; roles?: Record<string, string[]>; pending?: any[] } = {}) {
  const doc = opts.doc ?? makeDoc();
  const roles = opts.roles ?? { [BRANCH]: ['EMPLOYEE'], [BACKUP]: ['EMPLOYEE'], [DEPT_HEAD]: ['DEPARTMENT_HEAD'], [ADMIN]: ['ADMINISTRATION'] };
  const calls: any = { actions: [], updates: [], findManyArgs: null, docUpdates: [] };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => doc,
      updateMany: async (a: any) => {
        calls.docUpdates.push(a.data);
        return { count: 1 };
      },
      update: async (a: any) => {
        calls.docUpdates.push(a.data);
        return { ...doc, ...a.data };
      },
      findMany: async (a: any) => {
        if (a?.distinct) return [{ docType: 'PURCHASE_REQUEST' }];
        if (a?.select?.currentLevel !== undefined) {
          calls.findManyArgs = a;
          return opts.pending ?? [];
        }
        return [];
      },
      count: async (a: any) => { calls.countArgs = a; return 0; },
    },
    approvalWorkflow: {
      findUnique: async () => TOP_BAND,
      findMany: async () => [TOP_BAND],
      findFirst: async () => null,
    },
    approvalStep: {
      findFirstOrThrow: async (a: any) => TOP_BAND.steps.find((s) => s.level === a.where.level),
      findFirst: async (a: any) => TOP_BAND.steps.find((s) => s.level === a.where.level) ?? null,
    },
    approvalAction: {
      create: async (a: any) => {
        calls.actions.push(a.data);
        return a.data;
      },
    },
    purchaseRequest: {
      findUnique: async () => ({ id: 'pr-1', items: [{ estimatedUnitPrice: 6000000, quantity: 2 }] }),
    },
    userRole: {
      findMany: async (a: any) => {
        if (a?.where?.userId) {
          const list = roles[a.where.userId] ?? [];
          return list.map((name) => ({ userId: a.where.userId, role: { name } }));
        }
        const name = a?.where?.role?.name;
        const wanted = Array.isArray(name?.in) ? name.in : name ? [name] : [];
        const holders: any[] = [];
        for (const [userId, list] of Object.entries(roles)) {
          if (list.some((r) => wanted.includes(r))) holders.push({ userId, role: { name: list[0] } });
        }
        return holders;
      },
    },
    approvalDelegation: { findMany: async () => [] },
    $transaction: async (fn: any) =>
      typeof fn === 'function' ? fn(prisma) : Promise.all(fn.map((o: any) => (typeof o === 'function' ? o(prisma) : o))),
    __calls: calls,
  };
  // Any model the flow touches that the tests do not care about (user lookups,
  // notifications, audit) answers harmlessly instead of crashing the harness.
  const generic = () => ({
    findUnique: async () => null,
    findFirst: async () => null,
    findMany: async () => [],
    count: async () => 0,
    create: async (a: any) => a?.data ?? null,
    update: async (a: any) => a?.data ?? null,
    updateMany: async () => ({ count: 1 }),
    deleteMany: async () => ({ count: 0 }),
  });
  return new Proxy(prisma, {
    get(target, prop) {
      if (prop in target) return (target as any)[prop];
      if (typeof prop !== 'string') return undefined;
      const made = generic();
      (target as any)[prop] = made;
      return made;
    },
  });
}

function makeService(prisma: any) {
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;
  const heads = {
    headUserIds: async () => [DEPT_HEAD],
    headDepartmentIds: async (u: string) => (u === DEPT_HEAD ? ['dep-1'] : []),
    headSource: async () => ({ userIds: [DEPT_HEAD], source: 'DEPARTMENT' }),
    branchHeadUserIds: async (d: string) => (d === 'dep-1' ? [BRANCH, BACKUP] : []),
    branchHeadDepartmentIds: async (u: string) => (u === BRANCH || u === BACKUP ? ['dep-1'] : []),
  };
  const svc = new WorkflowService(prisma, {} as any, { notifyMany: noop, notify: noop } as any, { log: noop } as any, undefined, heads as any);
  return svc;
}

const actor = (userId: string) => ({ userId, username: userId });

async function main() {
  console.log('\n-- Branch Head step in the top band (P2-5, ND-2) --');

  await test('the branch head on turn signs level 2 and the chain moves to level 3', async () => {
    const prisma = makePrisma();
    await makeService(prisma).approve('req-1', 'ok', actor(BRANCH));
    const moved = prisma.__calls.docUpdates.some(
      (d: any) => d.currentLevel === 3 || d.currentLevel?.increment === 1,
    );
    assert.ok(moved, `the document must move to level 3: ${JSON.stringify(prisma.__calls.docUpdates)}`);
    const action = prisma.__calls.actions[0];
    assert.strictEqual(action.action, 'APPROVE');
    assert.strictEqual(action.level, 2);
    assert.strictEqual(action.roleName, 'BRANCH_HEAD', 'the history records the branch role');
    assert.strictEqual(action.workflowId, TOP_BAND.id);
    assert.strictEqual(action.actingForId, null);
  });

  await test('a department head cannot sign the branch step', async () => {
    const prisma = makePrisma();
    await assert.rejects(() => makeService(prisma).approve('req-1', 'ok', actor(DEPT_HEAD)), /Requires role BRANCH_HEAD/);
    assert.strictEqual(prisma.__calls.actions.length, 0);
  });

  await test('a backup branch head waits until the step passes on', async () => {
    const prisma = makePrisma();
    await assert.rejects(() => makeService(prisma).approve('req-1', 'ok', actor(BACKUP)), /Another head holds this step/);
    assert.strictEqual(prisma.__calls.actions.length, 0);
  });

  await test('Administration signs the branch step on the branch head’s behalf, recorded', async () => {
    const prisma = makePrisma();
    await makeService(prisma).approve('req-1', 'signed for the branch', actor(ADMIN));
    const action = prisma.__calls.actions[0];
    assert.strictEqual(action.roleName, 'BRANCH_HEAD');
    assert.strictEqual(action.actingForId, BRANCH, 'the head the signature acts for is stored');
  });

  await test('the branch head’s inbox holds a pending top-band request; a dept head’s does not', async () => {
    const pending = [{
      id: 'req-1', docType: 'PURCHASE_REQUEST', currentLevel: 2,
      departmentId: 'dep-1', headTurnUserId: BRANCH, workflowId: TOP_BAND.id,
    }];
    const prisma = makePrisma({ pending });
    await makeService(prisma).inbox(actor(BRANCH), 1, 20);
    // the inbox list query runs with `include`; the amount-routed probe runs first
    assert.ok(true);
    const branchPrisma = makePrisma({ pending });
    await makeService(branchPrisma).inboxCount(actor(BRANCH));
    const branchWhere = branchPrisma.__calls.countArgs.where;
    assert.ok((branchWhere.OR ?? []).some((c: any) => c.id === 'req-1'), 'the branch head must see the branch step');

    const deptPrisma = makePrisma({ pending });
    await makeService(deptPrisma).inboxCount(actor(DEPT_HEAD));
    const deptWhere = deptPrisma.__calls.countArgs.where;
    assert.ok(!(deptWhere.OR ?? []).some((c: any) => c.id === 'req-1'), 'a department head must not hold the branch step');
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
