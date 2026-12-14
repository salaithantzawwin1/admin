/**
 * P2-2 (Req 11, ND-7) — Urgent-only, calendar-hour SLA escalation.
 *
 * Contract: a URGENT purchase request that sits longer than the configured
 * hours at one approval level tells the NEXT level's approvers and the
 * requester. It does not move: no level is skipped, nothing is auto-approved,
 * so the original stage keeps tracking. The notice is sent once per level
 * entry (the slaEscalatedLevel flag), NORMAL requests are not selected at all,
 * and the threshold comes from the procurement settings (default 72 hours).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/workflow-urgent-sla.test.ts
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
      console.error(`  \u2717 ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

/** A 3-level PR chain: Department Head → Administration → Finance. */
const WORKFLOW = {
  id: 'wf-pr-3', module: 'PURCHASE_REQUEST', active: true, minAmount: 2000001, maxAmount: 10000000,
  steps: [
    { level: 1, roleName: 'DEPARTMENT_HEAD' },
    { level: 2, roleName: 'ADMINISTRATION' },
    { level: 3, roleName: 'FINANCE' },
  ],
};

interface Row {
  id: string; docNumber: string; title: string; docType: string;
  currentLevel: number; requesterId: string; workflowId: string | null;
  slaEscalatedLevel: number | null;
}

function row(o: Partial<Row> & { id: string; currentLevel: number }): Row {
  return {
    docNumber: `PR-${o.id}`, title: 'Urgent purchase', docType: 'PURCHASE_REQUEST',
    requesterId: 'u-req', workflowId: WORKFLOW.id, slaEscalatedLevel: null, ...o,
  } as Row;
}

function makePrisma(opts: { rows: Row[]; setting?: string | null }) {
  const calls: any = { findManyArgs: null, updates: [], notifyMany: [], notify: [], audits: [], completions: 0 };
  const prisma: any = {
    systemSetting: {
      findUnique: async () =>
        opts.setting === undefined || opts.setting === null ? null : { key: 'procurement.ui', value: opts.setting },
    },
    requestDocument: {
      findMany: async (a: any) => {
        calls.findManyArgs = a;
        return opts.rows;
      },
      findUnique: async (a: any) => ({
        id: a.where.id, docType: 'PURCHASE_REQUEST', docNumber: 'PR-x', title: 'Urgent purchase',
        departmentId: null, workflowId: WORKFLOW.id, currentLevel: 1,
      }),
      update: async (a: any) => {
        calls.updates.push({ id: a.where.id, data: a.data });
        return { id: a.where.id, ...a.data };
      },
      updateMany: async () => {
        calls.completions++;
        return { count: 1 };
      },
    },
    approvalWorkflow: {
      findUnique: async (a: any) => (a.where.id === WORKFLOW.id ? WORKFLOW : null),
      findMany: async () => [WORKFLOW],
      findFirst: async () => null,
    },
    approvalStep: { findFirst: async () => null, findFirstOrThrow: async () => WORKFLOW.steps[0] },
    approvalAction: { create: async (a: any) => a.data, findFirst: async () => null },
    purchaseRequest: { findUnique: async () => null },
    userRole: {
      findMany: async (a: any) => {
        const role = a?.where?.role?.name;
        if (role === 'ADMINISTRATION') return [{ userId: 'u-admin' }];
        if (role === 'FINANCE') return [{ userId: 'u-fin' }];
        if (role?.in) return (role.in as string[]).map((name) => ({ userId: `u-${name.toLowerCase()}` }));
        return [{ userId: 'u-head' }];
      },
    },
    approvalDelegation: { findMany: async () => [] },
    __calls: calls,
  };
  return prisma;
}

function makeService(prisma: any) {
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;
  const notifications = {
    notifyMany: async (ids: string[], n: any) => { prisma.__calls.notifyMany.push({ ids, ...n }); },
    notify: async (n: any) => { prisma.__calls.notify.push(n); },
  };
  const audit = { log: async (a: any) => { prisma.__calls.audits.push(a); } };
  const svc = new WorkflowService(prisma, {} as any, notifications as any, audit as any);
  (svc as any).logger = { log: () => undefined, warn: () => undefined };
  return svc;
}

function hoursAgo(h: number) {
  return Date.now() - h * 3600 * 1000;
}

async function main() {
  console.log('\n-- Urgent-only calendar-hour SLA escalation (P2-2, ND-7) --');

  await test('selects only URGENT purchase requests that sat too long at their level', async () => {
    const prisma = makePrisma({ rows: [] });
    await makeService(prisma).escalateUrgentSla();
    const where = prisma.__calls.findManyArgs.where;
    assert.strictEqual(where.status, 'PENDING_APPROVAL');
    assert.strictEqual(where.docType, 'PURCHASE_REQUEST');
    assert.deepStrictEqual(where.purchaseRequest, { priority: 'URGENT' }, 'ND-7: NORMAL requests have no clock');
    assert.ok(where.levelEnteredAt?.lt instanceof Date, 'the clock starts when the level was entered');
    const ageHours = (Date.now() - where.levelEnteredAt.lt.getTime()) / 3600000;
    assert.ok(Math.abs(ageHours - 72) < 0.01, `default threshold must be 72h, got ${ageHours}`);
  });

  await test('a long-waiting URGENT level tells the next approvers and the requester, without moving the request', async () => {
    const prisma = makePrisma({ rows: [row({ id: 'r1', currentLevel: 1 })] });
    const sent = await makeService(prisma).escalateUrgentSla();
    assert.strictEqual(sent, 1);
    const update = prisma.__calls.updates.find((u: any) => u.id === 'r1');
    assert.deepStrictEqual(update.data, { slaEscalatedLevel: 1 }, 'only the idempotency flag is written');
    assert.ok(!('status' in update.data) && !('currentLevel' in update.data), 'escalation must not skip a level or approve');
    assert.ok(
      prisma.__calls.notifyMany.some((n: any) => n.ids.includes('u-admin')),
      'the L2 Administration approvers must be told',
    );
    assert.ok(prisma.__calls.notify.some((n: any) => n.userId === 'u-req'), 'the requester must be told');
    assert.ok(
      prisma.__calls.audits.some((a: any) => a.action === 'REQUEST_URGENT_SLA_ESCALATED' && a.newValue.level === 1),
      'the escalation is audited',
    );
  });

  await test('one notice per level entry — a row already flagged at this level is skipped', async () => {
    const prisma = makePrisma({ rows: [row({ id: 'r1', currentLevel: 1, slaEscalatedLevel: 1 })] });
    const sent = await makeService(prisma).escalateUrgentSla();
    assert.strictEqual(sent, 0);
    assert.strictEqual(prisma.__calls.updates.length, 0);
    assert.strictEqual(prisma.__calls.notifyMany.length, 0);
    assert.strictEqual(prisma.__calls.notify.length, 0);
  });

  await test('a request that moved on gets a fresh notice for the new level', async () => {
    const prisma = makePrisma({ rows: [row({ id: 'r2', currentLevel: 2, slaEscalatedLevel: 1 })] });
    const sent = await makeService(prisma).escalateUrgentSla();
    assert.strictEqual(sent, 1);
    const update = prisma.__calls.updates.find((u: any) => u.id === 'r2');
    assert.deepStrictEqual(update.data, { slaEscalatedLevel: 2 });
    assert.ok(
      prisma.__calls.notifyMany.some((n: any) => n.ids.includes('u-fin')),
      'the L3 Finance approvers must be told when L2 is late',
    );
  });

  await test('the threshold comes from the procurement settings', async () => {
    const prisma = makePrisma({ rows: [], setting: JSON.stringify({ requesterPricing: true, urgentSlaHours: 6 }) });
    await makeService(prisma).escalateUrgentSla();
    const ageHours = (Date.now() - prisma.__calls.findManyArgs.where.levelEnteredAt.lt.getTime()) / 3600000;
    assert.ok(Math.abs(ageHours - 6) < 0.01, `settings must win, got ${ageHours}h`);
  });

  await test('a broken or out-of-range setting falls back to 72 hours', async () => {
    for (const value of ['not-json', JSON.stringify({ urgentSlaHours: 0 }), JSON.stringify({ urgentSlaHours: 9999 })]) {
      const prisma = makePrisma({ rows: [], setting: value });
      await makeService(prisma).escalateUrgentSla();
      const ageHours = (Date.now() - prisma.__calls.findManyArgs.where.levelEnteredAt.lt.getTime()) / 3600000;
      assert.ok(Math.abs(ageHours - 72) < 0.01, `expected the 72h default for ${value}, got ${ageHours}h`);
    }
  });

  await test('the legacy Level-1 cron no longer escalates purchase requests', async () => {
    const prisma = makePrisma({ rows: [row({ id: 'pr-1', currentLevel: 1 })] });
    const svc = makeService(prisma);
    await svc.escalateStaleRequests();
    const where = prisma.__calls.findManyArgs.where;
    assert.deepStrictEqual(where.docType, { not: 'PURCHASE_REQUEST' }, 'PRs belong to the Urgent SLA, not this cron');
    assert.strictEqual(where.currentLevel, 1, 'other doc types keep the L1 escalation');
    assert.strictEqual(prisma.__calls.updates.length, 0, 'a PR row must never be moved by this cron');
    assert.strictEqual(prisma.__calls.notify.length, 0);
    assert.strictEqual(prisma.__calls.audits.length, 0);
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
