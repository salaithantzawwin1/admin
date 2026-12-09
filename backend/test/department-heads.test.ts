/**
 * Department-head resolution and approval scope.
 *
 * Departments form a tree and each department/branch can name a head. The
 * chosen head must be able to sign the DEPARTMENT_HEAD step even without the
 * DEPARTMENT_HEAD role, and the fallback order is:
 *   own department head → nearest parent head → branch head.
 * An unrelated head must never sign another department's request, and the
 * approval inbox must list exactly the departments that person heads.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/department-heads.test.ts
 */
const assert = require('assert');
const { ForbiddenException } = require('@nestjs/common');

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

// ---------------------------------------------------------------- fixture tree
// A (head eA) ── B (head eB) ── E (no head)
//            └─ C (no head)
// D (no head, same branch)   X = unrelated DEPARTMENT_HEAD in D
const DEPARTMENTS = [
  { id: 'A', parentId: null, branchId: 'br1', headEmployeeId: 'eA', headList: [] },
  { id: 'B', parentId: 'A', branchId: 'br1', headEmployeeId: 'eB', headList: [] },
  { id: 'C', parentId: 'A', branchId: 'br1', headEmployeeId: null, headList: [] },
  { id: 'D', parentId: null, branchId: 'br1', headEmployeeId: null, headList: [] },
  { id: 'E', parentId: 'B', branchId: 'br1', headEmployeeId: null, headList: [] },
  // F has no head and no role holder — only the branch head can sign
  { id: 'F', parentId: null, branchId: 'br1', headEmployeeId: null, headList: [] },
  // G: two backup heads, no primary — priority order must be kept
  { id: 'G', parentId: null, branchId: 'br1', headEmployeeId: null, headList: [{ employeeId: 'eG1' }, { employeeId: 'eG2' }] },
  // H: old single head plus one backup
  { id: 'H', parentId: null, branchId: 'br1', headEmployeeId: 'eH', headList: [{ employeeId: 'eH2' }] },
  // I: the first backup has no active account, the second must take over
  { id: 'I', parentId: null, branchId: 'br2', headEmployeeId: null, headList: [{ employeeId: 'eOff' }, { employeeId: 'eI2' }] },
  // J: no head at all, branch br2 has two heads
  { id: 'J', parentId: null, branchId: 'br2', headEmployeeId: null, headList: [] },
];
const EMPLOYEES = [
  { id: 'eA', userId: 'uA', user: { status: 'ACTIVE' } },
  { id: 'eB', userId: 'uB', user: { status: 'ACTIVE' } },
  { id: 'eBR', userId: 'uBR', user: { status: 'ACTIVE' } },
  { id: 'eG1', userId: 'uG1', user: { status: 'ACTIVE' } },
  { id: 'eG2', userId: 'uG2', user: { status: 'ACTIVE' } },
  { id: 'eH', userId: 'uH', user: { status: 'ACTIVE' } },
  { id: 'eH2', userId: 'uH2', user: { status: 'ACTIVE' } },
  { id: 'eI2', userId: 'uI2', user: { status: 'ACTIVE' } },
  { id: 'eBR1', userId: 'uBR1', user: { status: 'ACTIVE' } },
  { id: 'eBR2', userId: 'uBR2', user: { status: 'ACTIVE' } },
  // a chosen head with no linked user account must not resolve to anyone
  { id: 'eOff', userId: null, user: null },
];
const BRANCHES = [
  { id: 'br1', headEmployeeId: 'eBR', headList: [] },
  { id: 'br2', headEmployeeId: 'eBR1', headList: [{ employeeId: 'eBR2' }] },
];
// role holders: uX is DEPARTMENT_HEAD based in D (unrelated); uA/uB/uBR hold no role
const ROLE_HOLDERS = [{ userId: 'uX', user: { employee: { departmentId: 'D' } } }];

let inboxWhere: any;

function makePrisma() {
  return {
    department: { findMany: async () => DEPARTMENTS },
    branch: { findMany: async () => BRANCHES },
    employee: {
      findMany: async (args: any) => {
        const ids: string[] = args?.where?.id?.in ?? [];
        return EMPLOYEES.filter((e) => ids.includes(e.id) && e.userId);
      },
      findFirst: async (args: any) => {
        if (args?.where?.userId === 'uX') return { departmentId: 'D' };
        return null;
      },
    },
    userRole: {
      findMany: async (args: any) => {
        // snapshot query: all active DEPARTMENT_HEAD holders (no userId filter)
        if (!args?.where?.userId) return ROLE_HOLDERS;
        const userId = args.where.userId;
        if (userId === 'uX') return [{ userId, role: { name: 'DEPARTMENT_HEAD' } }];
        return [];
      },
    },
    // ---- workflow tables for the approve() check ----
    approvalWorkflow: {
      findMany: async () => [
        { id: 'wf-gen', module: 'GENERIC_REQUEST', active: true, minAmount: null, maxAmount: null, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }] },
      ],
      findFirst: async () => null,
    },
    purchaseRequest: { findUnique: async () => null },
    approvalStep: { findFirstOrThrow: async () => ({ level: 1, roleName: 'DEPARTMENT_HEAD' }) },
    requestDocument: {
      findMany: async (args: any) => {
        if (args?.distinct) return [{ docType: 'GENERIC_REQUEST' }];
        if (args?.include) inboxWhere = args.where;
        return [];
      },
      count: async () => 0,
      findUnique: async () => ({
        id: 'r1', docNumber: 'GEN-1', title: 'Test', docType: 'GENERIC_REQUEST',
        status: 'PENDING_APPROVAL', currentLevel: 1, totalLevels: 1,
        requesterId: 'u-req', departmentId: 'C',
        requester: { id: 'u-req', username: 'req', fullName: 'Requester' },
        department: { id: 'C', name: 'C' },
      }),
    },
    approvalDelegation: { findMany: async () => [] },
    $transaction: async (ops: any[]) => Promise.all(ops),
  };
}

function makeHeads(prisma: any) {
  const { DepartmentHeadsService } = require('../src/org/department-heads.service');
  return new DepartmentHeadsService(prisma);
}

async function main() {
  const prisma = makePrisma();
  const heads = makeHeads(prisma);

  console.log('\n-- department head resolution --');

  await test('sub-department head signs for its own department', async () => {
    assert.deepStrictEqual(await heads.headUserIds('B'), ['uB']);
    assert.deepStrictEqual(await heads.headUserIds('E'), ['uB'], 'deep child falls back to B');
  });

  await test('parent head is the fallback when the department has no head', async () => {
    assert.deepStrictEqual(await heads.headUserIds('C'), ['uA']);
  });

  await test('branch head is the fallback when no department in the chain has a head', async () => {
    assert.deepStrictEqual(await heads.headUserIds('F'), ['uBR']);
  });

  await test('a chosen head needs no DEPARTMENT_HEAD role', async () => {
    assert.deepStrictEqual(await heads.headUserIds('A'), ['uA']);
    const roleRows = await prisma.userRole.findMany({ where: { userId: 'uA' } });
    assert.strictEqual(roleRows.length, 0, 'fixture: uA holds no role');
  });

  await test('two heads keep priority order', async () => {
    assert.deepStrictEqual(await heads.headUserIds('G'), ['uG1', 'uG2']);
  });

  await test('the old single head stays primary, with a backup after it', async () => {
    assert.deepStrictEqual(await heads.headUserIds('H'), ['uH', 'uH2']);
  });

  await test('a head with no active account is skipped for the next one', async () => {
    assert.deepStrictEqual(await heads.headUserIds('I'), ['uI2']);
  });

  await test('branch heads are returned in priority order as the last fallback', async () => {
    assert.deepStrictEqual(await heads.headUserIds('J'), ['uBR1', 'uBR2']);
  });

  await test('an unrelated head is not a head of this department', async () => {
    assert.ok(!(await heads.headUserIds('B')).includes('uX'));
    assert.ok(!(await heads.headUserIds('C')).includes('uX'));
  });

  console.log('\n-- inbox scope --');

  await test('parent head sees its own department and a child without a head, not the child with a head', async () => {
    const scope = await heads.headDepartmentIds('uA');
    assert.ok(scope.includes('A'), 'own department');
    assert.ok(scope.includes('C'), 'child with no head falls back to the parent head');
    assert.ok(!scope.includes('B'), 'child with its own head must not reach the parent inbox');
  });

  await test('branch head only sees departments with no head in their chain', async () => {
    const scope = await heads.headDepartmentIds('uBR');
    assert.deepStrictEqual(scope, ['F'], 'D has its own role holder, so the branch head must not see it');
  });

  await test('unrelated head scope is only its own department', async () => {
    assert.deepStrictEqual(await heads.headDepartmentIds('uX'), ['D']);
  });

  console.log('\n-- approval check --');

  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;
  const svc: any = new WorkflowService(
    prisma,
    { next: noop } as any,
    { notify: noop, notifyMany: noop } as any,
    { log: noop } as any,
    undefined,
    heads,
  );

  await test('an unrelated DEPARTMENT_HEAD cannot approve another department\'s request', async () => {
    await assert.rejects(
      () => svc.approve('r1', undefined, { userId: 'uX', username: 'x' }),
      (e: unknown) => e instanceof ForbiddenException,
      'approve() must refuse a head from another department',
    );
  });

  await test('a chosen branch head without the role gets the head-step rows in the inbox', async () => {
    inboxWhere = undefined;
    await svc.inbox({ userId: 'uBR', username: 'br' }, 1, 20);
    const head = (inboxWhere?.OR ?? []).find((c: any) => c.docType === 'GENERIC_REQUEST');
    assert.ok(head, 'the branch head must get a head-step row');
    // the head branch is now an OR of "on turn for me" and "not routed yet"
    const onTurn = (head.OR ?? []).find((c: any) => c.headTurnUserId?.in);
    assert.deepStrictEqual(onTurn?.departmentId, { in: ['F'] }, 'scoped to the department the branch head signs for');
    assert.deepStrictEqual(onTurn?.headTurnUserId.in, ['uBR'], 'and to the reader while they are on turn');
  });

  await test('an unrelated head inbox scope does not include the department', async () => {
    inboxWhere = undefined;
    await svc.inbox({ userId: 'uX', username: 'x' }, 1, 20);
    const head = (inboxWhere?.OR ?? []).find((c: any) => c.docType === 'GENERIC_REQUEST');
    assert.ok(head, 'a role holder still gets their own head-step row');
    const onTurn = (head.OR ?? []).find((c: any) => c.headTurnUserId?.in);
    assert.deepStrictEqual(onTurn?.departmentId, { in: ['D'] });
  });

  await test('the chosen head is accepted by the same check (reaches the transaction)', async () => {
    // uA is not in the role table; approve() must pass the authority check and
    // fail later on the missing transaction mock — not on a ForbiddenException.
    await assert.rejects(
      () => svc.approve('r1', undefined, { userId: 'uA', username: 'a' }),
      (e: unknown) => !(e instanceof ForbiddenException),
      'a chosen head must not be refused',
    );
  });

  console.log(`\n  ${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main();
