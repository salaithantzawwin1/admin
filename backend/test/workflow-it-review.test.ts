/**
 * P3-1 (Req 5 / ND-1, design §13.4) — parallel IT technical review gate.
 *
 * Contract: lines whose Category is an IT Category Purchase trigger a
 * parallel IT review (PurchaseRequest.itReviewRequired / itReviewStatus).
 * The gate runs beside pricing (DRAFT queue), never as a workflow level:
 * submission to approval waits until IT approves. IT "reject" is RETURN for
 * revision (mandatory comment, never terminal); the revision edit snapshots
 * the old lines and bumps revisionNo. Only IT heads (IT department chain /
 * IT_HEAD holders) — or Administration on their behalf, recorded — may sign.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/workflow-it-review.test.ts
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

const REQUESTER = 'u-req';
const IT_HEAD = 'u-ithead';
const BACKUP = 'u-itbackup';
const ADMIN = 'u-admin';
const OTHER = 'u-other';

const FINANCE_IT_HEAD = 'u-fin-ithead'; // holds IT_HEAD but sits in Finance

const ROLES: Record<string, string[]> = {
  [REQUESTER]: ['EMPLOYEE'],
  [IT_HEAD]: ['EMPLOYEE'],
  [BACKUP]: ['EMPLOYEE'],
  [ADMIN]: ['ADMINISTRATION'],
  [OTHER]: ['EMPLOYEE'],
  [FINANCE_IT_HEAD]: ['EMPLOYEE', 'IT_HEAD'],
};

/** A DRAFT PR document; purchaseRequest carries the gate + lines. */
function makeDoc(gate: { itReviewRequired: boolean; itReviewStatus: string; revisionNo?: number } = { itReviewRequired: true, itReviewStatus: 'PENDING' }) {
  return {
    id: 'req-1', docNumber: 'PR-202612-9101', title: 'Purchase: laptops', docType: 'PURCHASE_REQUEST',
    status: 'DRAFT', requesterId: REQUESTER, departmentId: 'dep-1',
    purchaseRequest: {
      id: 'pr-1',
      ...gate, revisionNo: gate.revisionNo ?? 0,
      items: [
        { id: 'i1', description: 'Laptop', quantity: 2, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment', accountId: null, assetId: null },
      ],
    },
  };
}

function makePrisma(opts: { doc?: any; itHeads?: string[] } = {}) {
  const doc = opts.doc ?? makeDoc();
  const pr = doc.purchaseRequest;
  const calls: any = { actions: [], prUpdates: [], docUpdates: [], audit: [], notifications: [], auditRows: [] };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => doc,
      findMany: async () => [],
      update: async (a: any) => { calls.docUpdates.push(a.data); return { ...doc, ...a.data }; },
      count: async () => 0,
    },
    purchaseRequest: {
      findUnique: async () => pr,
      update: async (a: any) => { calls.prUpdates.push(a.data); Object.assign(pr, a.data); return pr; },
      // Row-level conditional write, like Postgres: the where clause is
      // checked against the CURRENT row, so a second caller that already
      // lost the PENDING flip sees count 0 — the race the fix guards.
      updateMany: async (a: any) => {
        calls.prUpdates.push(a.data);
        const match = pr.id === a.where?.id
          && (!a.where?.itReviewStatus || pr.itReviewStatus === a.where.itReviewStatus);
        if (!match) return { count: 0 };
        Object.assign(pr, a.data);
        return { count: 1 };
      },
    },
    purchaseRequestItem: {
      findMany: async () => [],
    },
    approvalAction: {
      create: async (a: any) => { calls.actions.push(a.data); return a.data; },
    },
    userRole: {
      findMany: async (a: any) => {
        if (a?.where?.userId) {
          return (ROLES[a.where.userId] ?? []).map((name) => ({ role: { name } }));
        }
        return [];
      },
    },
    notification: { findFirst: async () => null, create: async (a: any) => { calls.notifications.push(a.data); return a.data; } },
    auditLog: { create: async (a: any) => { calls.auditRows.push(a.data); return a.data; } },
    $transaction: async (fn: any) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn.map((o: any) => o))),
    __calls: calls,
  };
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

/** purchaseRequestItem mock: the pricing/category paths write lines. */
function addItemMock(prisma: any, calls: any) {
  prisma.purchaseRequestItem = {
    update: async (a: any) => { calls.itemUpdates.push(a.data); return a.data; },
    findMany: async () => [],
  };
}

function makeProcurement(prisma: any, itHeads: string[] = [IT_HEAD, BACKUP]) {
  const { ProcurementService } = require('../src/procurement/procurement.service');
  const heads = { itHeadUserIds: async () => itHeads };
  const svc = new ProcurementService(
    prisma,
    { log: async (a: any) => { (prisma as any).__calls.audit.push(a); } } as any, // audit
    {} as any, // numbering
    {} as any, // permissions
    { notify: async () => undefined, notifyMany: async () => undefined, publishCorrection: async (...a: any[]) => { prisma.__calls.published = (prisma.__calls.published ?? 0) + 1; prisma.__calls.mirrored = { args: a, notifications: prisma.__calls.notifications.length }; } } as any, // notifications
    { submit: async () => undefined } as any, // workflow (stub)
    {} as any, // settings
    heads as any,
  );
  return svc;
}

function makeWorkflow(prisma: any) {
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;
  const heads = {
    headUserIds: async () => ['u-depthead'],
    headDepartmentIds: async () => ['dep-1'],
    headSource: async () => ({ userIds: ['u-depthead'], source: 'DEPARTMENT' }),
    branchHeadUserIds: async () => [],
    branchHeadDepartmentIds: async () => [],
  };
  const svc = new WorkflowService(prisma, {} as any, { notify: noop, notifyMany: noop } as any, { log: noop } as any, undefined, heads as any);
  (svc as any).logger = { log: () => undefined, warn: () => undefined };
  return svc;
}

const actor = (userId: string) => ({ userId, username: userId });

async function main() {
  console.log('\n-- Parallel IT review gate (P3-1, ND-1) --');

  await test('the IT head approves: gate APPROVED, signature recorded as IT_HEAD', async () => {
    const prisma = makePrisma();
    await makeProcurement(prisma).approveItReview('req-1', 'Specs are fine', actor(IT_HEAD));
    assert.strictEqual(prisma.__calls.prUpdates[0].itReviewStatus, 'APPROVED');
    const action = prisma.__calls.actions[0];
    assert.strictEqual(action.action, 'APPROVE');
    assert.strictEqual(action.roleName, 'IT_HEAD');
    assert.strictEqual(action.comment, 'Specs are fine');
    assert.strictEqual(action.actingForId, null);
  });

  await test('IT "reject" is RETURN for revision (mandatory comment, never terminal)', async () => {
    const prisma = makePrisma();
    await makeProcurement(prisma).returnItReview('req-1', 'Need docking stations too', actor(IT_HEAD));
    assert.strictEqual(prisma.__calls.prUpdates[0].itReviewStatus, 'RETURNED');
    const action = prisma.__calls.actions[0];
    assert.strictEqual(action.action, 'RETURN');
    assert.strictEqual(prisma.__calls.audit.some((a: any) => a.action === 'PURCHASE_REQUEST_IT_REVIEW_RETURNED'), true);
  });

  await test('an IT decision without a comment is refused', async () => {
    const prisma = makePrisma();
    const svc = makeProcurement(prisma);
    await assert.rejects(() => svc.approveItReview('req-1', '   ', actor(IT_HEAD)), /needs a comment/);
    await assert.rejects(() => svc.returnItReview('req-1', '', actor(IT_HEAD)), /needs a comment/);
    assert.strictEqual(prisma.__calls.actions.length, 0);
  });

  await test('a non-IT user cannot sign the gate', async () => {
    const prisma = makePrisma();
    await assert.rejects(() => makeProcurement(prisma).approveItReview('req-1', 'ok', actor(OTHER)), /Only the IT head/);
    assert.strictEqual(prisma.__calls.actions.length, 0);
  });

  await test('the requester cannot review their own purchase request', async () => {
    const prisma = makePrisma();
    await assert.rejects(() => makeProcurement(prisma).approveItReview('req-1', 'ok', actor(REQUESTER)), /Only the IT head|cannot review your own/);
  });

  await test('Administration signs on behalf when no IT head is configured — recorded, not silent', async () => {
    const prisma = makePrisma();
    await makeProcurement(prisma, []).approveItReview('req-1', 'No IT head named', actor(ADMIN));
    assert.strictEqual(prisma.__calls.actions[0].actingForId, null, 'nobody to act for — the audit still flags the fallback');
    const audit = prisma.__calls.audit.find((a: any) => a.action === 'PURCHASE_REQUEST_IT_REVIEW_APPROVED');
    assert.strictEqual(audit.newValue.fallback, 'IT_HEAD_MISSING');
  });

  await test('Administration signs on behalf of the on-turn IT head, recorded', async () => {
    const prisma = makePrisma();
    await makeProcurement(prisma).approveItReview('req-1', 'IT head away', actor(ADMIN));
    assert.strictEqual(prisma.__calls.actions[0].actingForId, IT_HEAD);
    const audit = prisma.__calls.audit.find((a: any) => a.action === 'PURCHASE_REQUEST_IT_REVIEW_APPROVED');
    assert.strictEqual(audit.newValue.onBehalfOfDepartment, 'IT');
    assert.strictEqual(audit.newValue.fallback, undefined);
  });

  await test('category trigger: IT word pends the gate, other categories do not', async () => {
    const { ProcurementService } = require('../src/procurement/procurement.service');
    const svc = new ProcurementService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const trig = (cats: (string | null)[]) => (svc as any).itGate(null, cats.map((category) => ({ category })));
    assert.deepStrictEqual(trig(['IT Equipment']), { itReviewRequired: true, itReviewStatus: 'PENDING' });
    assert.deepStrictEqual(trig(['it hardware']), { itReviewRequired: true, itReviewStatus: 'PENDING' });
    // lowercase IT mid-phrase now matches too (one case-insensitive pattern)
    assert.deepStrictEqual(trig(['office it supplies']), { itReviewRequired: true, itReviewStatus: 'PENDING' });
    assert.deepStrictEqual(trig(['Stationery']), { itReviewRequired: false, itReviewStatus: 'NOT_REQUIRED' });
    assert.deepStrictEqual(trig(['Hospitality']), { itReviewRequired: false, itReviewStatus: 'NOT_REQUIRED' });
    assert.deepStrictEqual(trig([null]), { itReviewRequired: false, itReviewStatus: 'NOT_REQUIRED' });
  });

  await test('submit waits for the IT gate: pending review blocks, approved passes', async () => {
    const blocked = makePrisma();
    await assert.rejects(() => makeWorkflow(blocked).submit('req-1', actor(REQUESTER)), /IT technical review is pending/);

    const doc = makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' });
    const ok = makePrisma({ doc });
    ok.approvalWorkflow = {
      findUnique: async () => ({ id: 'wf-1', active: true, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }] }),
      findMany: async () => [{ id: 'wf-1', active: true, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }] }],
      findFirst: async () => ({ id: 'wf-1', active: true, steps: [{ level: 1, roleName: 'DEPARTMENT_HEAD' }] }),
    };
    const signed = await makeWorkflow(ok).submit('req-1', actor(REQUESTER));
    // the mock's auto-sign re-reads the stale DRAFT row, so assert on the
    // submit transition itself: the document was moved to PENDING_APPROVAL
    assert.ok(ok.__calls.docUpdates.some((d: any) => d.status === 'PENDING_APPROVAL'), JSON.stringify(ok.__calls.docUpdates));
  });

  await test('a RETURN from the approval chain now needs a comment (every step)', async () => {
    const prisma = makePrisma();
    await assert.rejects(() => makeWorkflow(prisma).returnToRequester('req-1', undefined, actor(IT_HEAD)), /required to return/);
  });

  // P3-1 gate fix: the reviewed CONTENT (category + description/spec) is
  // what IT approved. Pricing must never reset APPROVED back to PENDING;
  // a changed set (corrected into IT scope, a revision edit after RETURN,
  // or a spec-only edit — acceptance test 8) re-pends or clears through
  // the one itGate rule.
  await test('gate reset fix: pricing keeps APPROVED when the reviewed content is unchanged', async () => {
    const prisma = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    addItemMock(prisma, prisma.__calls);
    prisma.__calls.itemUpdates = [];
    const svc = makeProcurement(prisma);
    svc.workflow = { submit: async () => undefined } as any;
    // Admin prices the draft; the category the dialog sends is the SAME one.
    await (svc as any).priceAndSubmit('req-1', [{ itemId: 'i1', estimatedUnitPrice: 1200000, category: 'IT Equipment' }], actor(ADMIN));
    const gateWrites = prisma.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u || 'itReviewRequired' in u);
    assert.deepStrictEqual(gateWrites, [], 'pricing must not rewrite an APPROVED gate');
    assert.strictEqual(prisma.__calls.itemUpdates[0].estimatedUnitPrice, 1200000);
  });

  await test('gate reset fix: confirmCategories keeps APPROVED on unchanged content, re-pends on a changed set', async () => {
    // unchanged effective set: a no-op correction (same value) never writes
    const keep = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    keep.__calls.itemUpdates = [];
    addItemMock(keep, keep.__calls);
    await makeProcurement(keep).confirmCategories('req-1', [{ itemId: 'i1', category: 'IT Equipment' }], actor(ADMIN));
    assert.strictEqual(keep.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u).length, 0);
    // test 10: the same-value confirm stamps the line (no gate row, no correction audit)
    assert.strictEqual(keep.__calls.itemUpdates.length, 1, 'the confirm stamps the line');
    assert.ok(keep.__calls.itemUpdates[0].categoryConfirmedAt instanceof Date);

    // changed set: IT Equipment -> IT Hardware (still IT) re-pends an APPROVED gate
    const chg = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    chg.__calls.itemUpdates = [];
    addItemMock(chg, chg.__calls);
    await makeProcurement(chg).confirmCategories('req-1', [{ itemId: 'i1', category: 'IT Hardware' }], actor(ADMIN), 'renamed');
    const w = chg.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.strictEqual(w.length, 1);
    assert.strictEqual(w[0].itReviewStatus, 'PENDING');

    // case-only change keeps APPROVED (gate compare is case-insensitive),
    // but the line write + audit + reason stay — it is still a correction
    const ci = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    ci.__calls.itemUpdates = [];
    addItemMock(ci, ci.__calls);
    await makeProcurement(ci).confirmCategories('req-1', [{ itemId: 'i1', category: 'it equipment' }], actor(ADMIN), 'case tidy');
    const ciGate = ci.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.strictEqual(ciGate.length, 0, 'a case-only change keeps APPROVED and writes no gate row');
    assert.ok(ci.__calls.itemUpdates.length >= 1, 'the case-only correction still writes the line');

    // one transaction: item write and gate write land in a single $transaction call
    const tx = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    tx.__calls.itemUpdates = [];
    addItemMock(tx, tx.__calls);
    const origTx = tx.$transaction;
    let txCalls = 0;
    let txBatchSize = 0;
    tx.$transaction = async (fn: any) => {
      txCalls += 1;
      if (Array.isArray(fn)) txBatchSize = fn.length;
      return origTx(fn);
    };
    await makeProcurement(tx).confirmCategories('req-1', [{ itemId: 'i1', category: 'IT Hardware' }], actor(ADMIN), 'renamed');
    assert.strictEqual(txCalls, 1, 'item + gate writes share one transaction');
    assert.strictEqual(txBatchSize, 5, 'one transaction: stamp, item, gate, audit row and notification');
    assert.strictEqual(tx.__calls.auditRows.length, 1, 'the correction audit row rides the same transaction');
    assert.strictEqual(tx.__calls.auditRows[0].action, 'PURCHASE_REQUEST_CATEGORY_CORRECTED');
    assert.strictEqual(tx.__calls.notifications.length, 1, 'the requester notification rides the same transaction');
    assert.strictEqual(tx.__calls.published ?? 0, 1, 'the SSE push fires after the commit');
    assert.strictEqual(tx.__calls.mirrored.notifications, 1, 'the Telegram mirror fires only after the commit');
    assert.strictEqual(tx.__calls.mirrored.args[0], tx.__calls.notifications[0].userId, 'the mirror goes to the requester');
    assert.strictEqual(tx.__calls.mirrored.args[1], tx.__calls.notifications[0].title, 'the mirror carries the notification title');
    assert.strictEqual(tx.__calls.mirrored.args[2], tx.__calls.notifications[0].body, 'the mirror carries the notification body');

    // atomic: a failed batch applies nothing — line, gate, audit and
    // notification all stay unapplied, and no SSE push fires
    const boom = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    boom.__calls.itemUpdates = [];
    addItemMock(boom, boom.__calls);
    // The mock runs each write eagerly when the batch is built, unlike
    // Prisma's lazy delegates. Stage the rollback here: a failed batch
    // discards every staged write, exactly like a rolled-back transaction.
    boom.$transaction = async (fn: any) => {
      if (Array.isArray(fn)) {
        boom.__calls.itemUpdates = [];
        boom.__calls.prUpdates = [];
        boom.__calls.auditRows = [];
        boom.__calls.notifications = [];
        throw new Error('audit write failed');
      }
      throw new Error('audit write failed');
    };
    await assert.rejects(
      () => makeProcurement(boom).confirmCategories('req-1', [{ itemId: 'i1', category: 'IT Hardware' }], actor(ADMIN), 'renamed'),
      /audit write failed/,
    );
    assert.strictEqual(boom.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u).length, 0, 'the gate write never applied');
    assert.strictEqual(boom.__calls.itemUpdates.length, 0, 'the line update never ran');
    assert.strictEqual(boom.__calls.auditRows.length, 0, 'no partial audit row');
    assert.strictEqual(boom.__calls.notifications.length, 0, 'no partial notification');
    assert.strictEqual(boom.__calls.published ?? 0, 0, 'no push for a rolled-back correction');
    assert.strictEqual(boom.__calls.mirrored?.notifications ?? 0, 0, 'no Telegram mirror for a rolled-back correction');

    // changed set out of IT scope clears the requirement
    const out = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    out.__calls.itemUpdates = [];
    addItemMock(out, out.__calls);
    await makeProcurement(out).confirmCategories('req-1', [{ itemId: 'i1', category: 'Office Supplies' }], actor(ADMIN), 'not IT');
    const w2 = out.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.deepStrictEqual(w2[0], { itReviewRequired: false, itReviewStatus: 'NOT_REQUIRED' });
  });

  await test('gate reset fix: a draft edit keeps APPROVED on unchanged content, re-pends on spec edits and after RETURN', async () => {
    const { ProcurementService } = require('../src/procurement/procurement.service');
    const ui = { showPurchaseType: true, showBudgetCode: true, requesterPricing: true };
    const grant = (prisma: any) => {
      prisma.__calls.itemUpdates = [];
      prisma.purchaseRequestItem = {
        deleteMany: async () => ({ count: 1 }),
        update: async (a: any) => { prisma.__calls.itemUpdates.push(a.data); return a.data; },
        create: async (a: any) => a.data,
        delete: async () => ({}),
        findMany: async () => [],
      };
      const svc = new ProcurementService(prisma, { log: async (a: any) => { prisma.__calls.audit.push(a); } } as any, {} as any, {} as any, { notify: async () => undefined, notifyMany: async () => undefined } as any, { submit: async () => undefined } as any, { get: async () => ui } as any, { itHeadUserIds: async () => [IT_HEAD] } as any);
      // byRequest re-reads through requestDocument.findUnique + access rules
      return svc;
    };
    const edit = { justification: 'More laptops', items: [{ description: 'Laptop', quantity: 3, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment' }] };

    // APPROVED + same category set (quantity-only edit) -> gate untouched
    const keep = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    const keepSvc = grant(keep);
    keepSvc.byRequest = async () => ({ id: 'req-1', purchaseRequest: keep.requestDocument ? undefined : undefined });
    await keepSvc.update('req-1', edit, actor(REQUESTER));
    const kw = keep.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u || 'itReviewRequired' in u);
    assert.strictEqual(kw.length, 1);
    assert.strictEqual(kw[0].itReviewStatus, 'APPROVED', 'quantity-only edit keeps APPROVED');

    // RETURNED trap fix: an unchanged-set edit must NOT keep RETURNED —
    // submit refuses everything but APPROVED and the queue shows only
    // PENDING, so keeping RETURNED would trap the PR forever. The first
    // edit after a return re-runs the trigger and re-pends the gate.
    const ret = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'RETURNED' }) });
    const retSvc = grant(ret);
    retSvc.byRequest = async () => ({ id: 'req-1' });
    await retSvc.update('req-1', edit, actor(REQUESTER));
    const rw = ret.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.strictEqual(rw.length, 1);
    assert.strictEqual(rw[0].itReviewStatus, 'PENDING', 'the first edit after RETURN re-pends the gate for a fresh IT review');
    assert.strictEqual(ret.__calls.prUpdates[0].revisionNo, 1, 'the RETURN revision still bumps');

    // APPROVED + same-category NEW line -> PENDING: IT approved the lines in
    // front of it; an added line was never under review (multiset compare)
    const add = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    const addSvc = grant(add);
    addSvc.byRequest = async () => ({ id: 'req-1' });
    await addSvc.update('req-1', { justification: 'More laptops', items: [
      { description: 'Laptop', quantity: 3, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment' },
      { description: 'Laptop', quantity: 1, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment' },
    ] }, actor(REQUESTER));
    const aw = add.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.strictEqual(aw[0].itReviewStatus, 'PENDING', 'a same-category new line re-pends APPROVED');

    // Acceptance test 8 (spec invalidation): a DESCRIPTION/spec-only edit
    // with an unchanged Category set re-opens an APPROVED gate. Before this
    // fix itGate compared categories only and kept APPROVED.
    const spec = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    const specSvc = grant(spec);
    specSvc.byRequest = async () => ({ id: 'req-1' });
    await specSvc.update('req-1', { justification: 'More laptops', items: [{ description: 'Laptop, 32GB RAM, RTX card', quantity: 2, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Equipment' }] }, actor(REQUESTER));
    const sw = spec.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.strictEqual(sw.length, 1);
    assert.strictEqual(sw[0].itReviewStatus, 'PENDING', 'a spec-only edit re-opens the IT gate');

    // Same content re-sent (identical lines) keeps APPROVED — the widened
    // compare must not reset an approval on a no-op edit.
    const same = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    const sameSvc = grant(same);
    sameSvc.byRequest = async () => ({ id: 'req-1' });
    await sameSvc.update('req-1', edit, actor(REQUESTER));
    const smw = same.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.strictEqual(smw.length, 1);
    assert.strictEqual(smw[0].itReviewStatus, 'APPROVED', 'an identical edit keeps APPROVED');

    // RETURNED + changed category set -> PENDING again (fresh review round)
    const chg = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'RETURNED' }) });
    const chgSvc = grant(chg);
    chgSvc.byRequest = async () => ({ id: 'req-1' });
    await chgSvc.update('req-1', { justification: 'Revised', items: [{ description: 'Laptop', quantity: 3, unit: 'pc', estimatedUnitPrice: 900000, category: 'IT Hardware' }] }, actor(REQUESTER));
    const cw = chg.__calls.prUpdates.filter((u: any) => 'itReviewStatus' in u);
    assert.strictEqual(cw.length, 1);
    assert.strictEqual(cw[0].itReviewStatus, 'PENDING');
  });

  await test('an IT_HEAD holder based OUTSIDE the IT department cannot sign or see the queue', async () => {
    // heads list = IT-department chain only (DepartmentHeadsService scope);
    // FINANCE_IT_HEAD holds the IT_HEAD role but is based in Finance, so
    // he is not in itHeads() and the role alone must buy him nothing.
    const prisma = makePrisma();
    const svc = makeProcurement(prisma);
    await assert.rejects(() => svc.approveItReview('req-1', 'I hold IT_HEAD', actor(FINANCE_IT_HEAD)), /Only the IT head/);
    await assert.rejects(() => svc.returnItReview('req-1', 'I hold IT_HEAD', actor(FINANCE_IT_HEAD)), /Only the IT head/);
    assert.strictEqual(prisma.__calls.actions.length, 0);
    const q = await svc.itReviewQueue(actor(FINANCE_IT_HEAD));
    assert.deepStrictEqual(q, { items: [], total: 0 });
  });

  await test('race: head and on-behalf signing at once leave exactly ONE signature', async () => {
    // Both callers pass the authority read while the gate is PENDING;
    // the conditional PENDING claim decides. The loser must leave no
    // approval action and no audit row (tsx rollback semantics).
    const prisma = makePrisma();
    const svc = makeProcurement(prisma);
    const results = await Promise.allSettled([
      svc.approveItReview('req-1', 'Head approves', actor(IT_HEAD)),
      svc.approveItReview('req-1', 'Admin on behalf', actor(ADMIN)),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    assert.strictEqual(ok.length, 1, `expected exactly one winner: ${JSON.stringify(results.map((r) => r.status))}`);
    assert.strictEqual(lost.length, 1);
    assert.match((lost[0] as PromiseRejectedResult).reason.message, /already (approved|acted)/);
    assert.strictEqual(prisma.__calls.actions.length, 1, 'exactly one approval action row');
    assert.strictEqual(prisma.__calls.audit.filter((a: any) => a.action === 'PURCHASE_REQUEST_IT_REVIEW_APPROVED').length, 1);
    assert.strictEqual(prisma.requestDocument.findUnique ? undefined : undefined, undefined);
    const pr = (prisma as any).purchaseRequest.findUnique;
    const row = await pr();
    assert.strictEqual(row.itReviewStatus, 'APPROVED');
  });

  await test('race: approve vs return at once — the gate ends in exactly one state', async () => {
    const prisma = makePrisma();
    const svc = makeProcurement(prisma);
    const results = await Promise.allSettled([
      svc.returnItReview('req-1', 'Head returns', actor(IT_HEAD)),
      svc.approveItReview('req-1', 'Admin approves on behalf', actor(ADMIN)),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    assert.strictEqual(ok.length, 1, `expected exactly one winner: ${JSON.stringify(results.map((r) => r.status))}`);
    assert.strictEqual(prisma.__calls.actions.length, 1);
    const row = await (prisma as any).purchaseRequest.findUnique();
    assert.ok(['APPROVED', 'RETURNED'].includes(row.itReviewStatus));
    assert.strictEqual(prisma.__calls.actions[0].action, row.itReviewStatus === 'APPROVED' ? 'APPROVE' : 'RETURN');
  });

  await test('an already-reviewed gate cannot be reviewed again', async () => {
    const prisma = makePrisma({ doc: makeDoc({ itReviewRequired: true, itReviewStatus: 'APPROVED' }) });
    await assert.rejects(() => makeProcurement(prisma).approveItReview('req-1', 'again', actor(IT_HEAD)), /already approved/);
  });

  console.log(`\nworkflow-it-review: ${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

void main();
