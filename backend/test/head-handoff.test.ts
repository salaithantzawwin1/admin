/**
 * Sequential department-head routing.
 *
 * A department or branch can name up to three heads. Only one of them holds a
 * Department Head step: the first head with an active account. A backup can
 * sign only after the handoff clock passed the step on (HEAD_HANDOFF_AFTER_HOURS,
 * default 24h). The last head keeps the step, and single-head data never hands
 * off. The fallback order (own head → parent head → branch head) is unchanged.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/head-handoff.test.ts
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

// D: three heads in priority order (e1 is the old single head, e2/e3 backups)
// S: one head only — it must never hand off
const DEPARTMENTS = [
  { id: 'D', parentId: null, branchId: null, headEmployeeId: 'e1', headList: [{ employeeId: 'e2' }, { employeeId: 'e3' }] },
  { id: 'S', parentId: null, branchId: null, headEmployeeId: 'e4', headList: [] },
];
const EMPLOYEES = [
  { id: 'e1', userId: 'u1', user: { status: 'ACTIVE' } },
  { id: 'e2', userId: 'u2', user: { status: 'ACTIVE' } },
  { id: 'e3', userId: 'u3', user: { status: 'ACTIVE' } },
  { id: 'e4', userId: 'u4', user: { status: 'ACTIVE' } },
];

const HOUR = 3600 * 1000;

function doc(over: Record<string, unknown> = {}) {
  return {
    id: 'r1', docNumber: 'GEN-1', docType: 'GENERIC_REQUEST', title: 'Laptop',
    status: 'PENDING_APPROVAL', currentLevel: 1, totalLevels: 1,
    requesterId: 'u-req', departmentId: 'D',
    requester: { id: 'u-req', username: 'req', fullName: 'Requester' },
    department: { id: 'D', name: 'D' },
    headTurnUserId: null as string | null, headTurnAt: null as Date | null,
    submittedAt: new Date(),
    ...over,
  };
}

function makePrisma(docs: ReturnType<typeof doc>[]) {
  const state = { docs, notified: [] as string[], audits: [] as any[], actions: [] as any[] };
  const prisma: any = {
    department: { findMany: async () => DEPARTMENTS },
    branch: { findMany: async () => [] },
    employee: {
      findMany: async (args: any) => {
        const ids = args?.where?.id?.in ?? [];
        return EMPLOYEES.filter((e) => ids.includes(e.id));
      },
      findFirst: async () => null,
    },
    userRole: { findMany: async () => [] },
    approvalWorkflow: {
      findMany: async () => [{
        id: 'wf', module: 'GENERIC_REQUEST', active: true, minAmount: null, maxAmount: null,
        steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }],
      }],
    },
    purchaseRequest: { findUnique: async () => null },
    approvalStep: { findFirstOrThrow: async () => ({ level: 1, roleName: 'DEPARTMENT_HEAD' }) },
    approvalDelegation: { findMany: async () => [] },
    approvalAction: {
      create: async (args: any) => {
        state.actions.push(args.data);
        return args.data;
      },
    },
    requestDocument: {
      findUnique: async (args: any) => state.docs.find((d) => d.id === args.where.id) ?? null,
      // the handoff sweep asks for PENDING_APPROVAL rows past the cutoff
      findMany: async (args: any) => state.docs.filter((d) => {
        if (args?.where?.status && d.status !== args.where.status) return false;
        if (args?.where?.headTurnUserId === null && d.headTurnUserId !== null) return false;
        const lt = args?.where?.headTurnAt?.lt;
        if (lt) return d.headTurnAt !== null && d.headTurnAt < lt;
        return true;
      }),
      update: async (args: any) => {
        const row = state.docs.find((d) => d.id === args.where.id);
        Object.assign(row, args.data);
        return row;
      },
      updateMany: async (args: any) => {
        const row = state.docs.find((d) => d.id === args.where.id);
        Object.assign(row, args.data);
        return { count: 1 };
      },
    },
    $transaction: async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)),
  };
  return { prisma, state };
}

async function main() {
  const { DepartmentHeadsService } = require('../src/org/department-heads.service');
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;

  function build(docs: ReturnType<typeof doc>[]) {
    const { prisma, state } = makePrisma(docs);
    const heads = new DepartmentHeadsService(prisma);
    const svc: any = new WorkflowService(
      prisma,
      { next: async () => 'GEN-1' } as any,
      { notify: async (n: any) => state.notified.push(n.userId), notifyMany: async (ids: string[]) => state.notified.push(...ids) } as any,
      { log: async (e: any) => state.audits.push(e) } as any,
      undefined,
      heads,
    );
    return { prisma, state, svc };
  }

  console.log('\n-- who holds the step --');

  await test('the first head holds it — a backup cannot sign early', async () => {
    const { state, svc } = build([doc({ headTurnUserId: 'u1' })]);
    await assert.rejects(
      () => svc.approve('r1', undefined, { userId: 'u2', username: 'two' }),
      (e: unknown) => e instanceof ForbiddenException && /Another head holds this step/.test((e as Error).message),
      'the second head must not sign while the first holds the step',
    );
    assert.strictEqual(state.docs[0].status, 'PENDING_APPROVAL', 'nothing changed');
  });

  await test('the head on turn can approve', async () => {
    const { state, svc } = build([doc({ headTurnUserId: 'u1' })]);
    const done = await svc.approve('r1', 'ok', { userId: 'u1', username: 'one' });
    assert.strictEqual(done.status, 'APPROVED');
    assert.strictEqual(state.actions.length, 1, 'one signed action');
  });

  await test('an unrouted row is held by the first head', async () => {
    const { svc } = build([doc({ headTurnUserId: null })]);
    const done = await svc.approve('r1', undefined, { userId: 'u1', username: 'one' });
    assert.strictEqual(done.status, 'APPROVED');
  });

  console.log('\n-- handoff clock --');

  await test('the step passes to the next head after the window', async () => {
    const { state, svc } = build([doc({ headTurnUserId: 'u1', headTurnAt: new Date(Date.now() - 25 * HOUR) })]);
    await svc.advanceHeadTurns();
    assert.strictEqual(state.docs[0].headTurnUserId, 'u2', 'the first backup now holds it');
    assert.deepStrictEqual(state.notified, ['u2'], 'the next head is told, nobody else');
    const passed = state.audits.find((a) => a.action === 'HEAD_STEP_PASSED');
    assert.ok(passed, 'the handoff is audited');
    assert.deepStrictEqual(passed.newValue.head, 'u2');
  });

  await test('the step does not pass before the window', async () => {
    const { state, svc } = build([doc({ headTurnUserId: 'u1', headTurnAt: new Date(Date.now() - 1 * HOUR) })]);
    await svc.advanceHeadTurns();
    assert.strictEqual(state.docs[0].headTurnUserId, 'u1');
    assert.deepStrictEqual(state.notified, []);
  });

  await test('the second head may sign after the handoff, the first may not', async () => {
    const { svc } = build([doc({ headTurnUserId: 'u2', headTurnAt: new Date() })]);
    await assert.rejects(
      () => svc.approve('r1', undefined, { userId: 'u1', username: 'one' }),
      (e: unknown) => e instanceof ForbiddenException,
      'the first head gave up the step',
    );
    const done = await svc.approve('r1', undefined, { userId: 'u2', username: 'two' });
    assert.strictEqual(done.status, 'APPROVED');
  });

  await test('the last head keeps the step instead of looping', async () => {
    const { state, svc } = build([doc({ headTurnUserId: 'u3', headTurnAt: new Date(Date.now() - 40 * HOUR) })]);
    await svc.advanceHeadTurns();
    assert.strictEqual(state.docs[0].headTurnUserId, 'u3');
    assert.deepStrictEqual(state.notified, []);
  });

  await test('a single head never hands off', async () => {
    const { state, svc } = build([doc({ departmentId: 'S', headTurnUserId: 'u4', headTurnAt: new Date(Date.now() - 40 * HOUR) })]);
    await svc.advanceHeadTurns();
    assert.strictEqual(state.docs[0].headTurnUserId, 'u4');
    assert.deepStrictEqual(state.notified, []);
  });

  console.log('\n-- backfill of pending rows --');

  await test('backfill stamps the first head on an unstamped pending row', async () => {
    const { state, svc } = build([doc({ headTurnUserId: null, headTurnAt: null })]);
    const stamped = await svc.backfillHeadTurns();
    assert.strictEqual(stamped, 1);
    assert.strictEqual(state.docs[0].headTurnUserId, 'u1', 'the first head holds it now');
    assert.ok(state.docs[0].headTurnAt instanceof Date, 'and the handoff clock starts');
  });

  await test('backfill is idempotent and keeps an existing stamp', async () => {
    const started = new Date(Date.now() - 2 * HOUR);
    const { state, svc } = build([doc({ headTurnUserId: 'u2', headTurnAt: started })]);
    assert.strictEqual(await svc.backfillHeadTurns(), 0);
    assert.strictEqual(state.docs[0].headTurnUserId, 'u2');
    assert.strictEqual(state.docs[0].headTurnAt, started);
  });

  await test('backfill leaves a row that is not at the head step alone', async () => {
    const { state, svc } = build([doc({ currentLevel: 2, headTurnUserId: null })]);
    assert.strictEqual(await svc.backfillHeadTurns(), 0);
    assert.strictEqual(state.docs[0].headTurnUserId, null);
  });

  await test('backfill stamps a single head too', async () => {
    const { state, svc } = build([doc({ departmentId: 'S' })]);
    assert.strictEqual(await svc.backfillHeadTurns(), 1);
    assert.strictEqual(state.docs[0].headTurnUserId, 'u4');
  });

  console.log(`\n  ${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main();
