/**
 * R1 quick hotfix batch.
 *
 * Covers: Phase 2A/B-R5 (assign permission on Telegram + service), Phase
 * 2B/B-R6 (multi-level Telegram approval), B-R3 (reject race claim), B-C2
 * (completeTrip odometer never decreases), B-C1 (OPEN ferry keeps a car
 * IN_USE and blocks assignment), B-C9 (cancel refuses an out-on-road ride).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/r1-hotfixes.test.ts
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

const ACTOR = { userId: 'u-admin', username: 'admin' };
const { CarsService } = require('../src/cars/cars.service');
const { TelegramCarActionsService } = require('../src/cars/telegram-car-actions.service');
const { WorkflowService } = require('../src/workflow/workflow.service');
const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
const { freeVehicleAndDriver } = require('../src/telegram/telegram.service');
const { renormalizeVehicleStatuses } = require('../src/cars/janitor.util');

function cars(prisma: any, extra: any = {}) {
  return new CarsService(
    prisma,
    extra.permissions ?? ({} as any),
    {} as any,
    extra.notifications ?? ({ notify: async () => undefined } as any),
    extra.audit ?? ({ log: async () => undefined } as any),
    extra.telegram ?? ({} as any),
    {} as any,
    extra.events ?? ({ publish: () => 0 } as any),
  );
}

function telegramActions(prisma: any, opts: { permissions?: any; workflow?: any; cars?: any; telegram?: any } = {}) {
  const answers: any[] = [];
  const sends: any[] = [];
  const edits: any[] = [];
  const telegram: any = opts.telegram ?? {
    answer: async (cb: string, text: string) => answers.push({ cb, text }),
    sendRaw: async (chat: string, text: string, extra?: any) => sends.push({ chat, text, extra }),
    editCallbackMessage: async (chat: string, cb: string, text: string, extra?: any) => edits.push({ chat, cb, text, extra }),
  };
  const svc: any = new TelegramCarActionsService(
    prisma,
    { log: async () => undefined } as any,
    opts.workflow ?? { approve: async () => undefined } as any,
    opts.cars ?? { assign: async () => undefined } as any,
    telegram,
    opts.permissions ?? { forUser: async () => ['cars.assign'] } as any,
  );
  return { svc, answers, sends, edits };
}

async function main() {
  console.log('\n-- R1 quick hotfix batch --');

  // ---------------------------------------------------------------- templates
  await test('new template defaults exist for assign permission + intermediate approval', () => {
    assert.ok(DEFAULT_DRIVER_TEMPLATES.assignNoPermission.includes('cars.assign'));
    assert.ok(DEFAULT_DRIVER_TEMPLATES.approvalIntermediateCard.includes('{level}/{total}'));
    assert.ok(DEFAULT_DRIVER_TEMPLATES.approvalIntermediateToast.includes('{level}/{total}'));
  });

  // ---------------------------------------------------------------- Phase 2A / B-R5
  await test('CarsService.assign refuses an actor without cars.assign', async () => {
    let touched = false;
    const prisma: any = { requestDocument: { findUnique: async () => { touched = true; return null; } } };
    const svc: any = cars(prisma, { permissions: { forUser: async () => ['cars.view'] } });
    await assert.rejects(() => svc.assign('r1', { vehicleId: 'v1' }, ACTOR), /cars\.assign/);
    assert.strictEqual(touched, false, 'no DB work before the permission gate');
  });

  await test('Telegram av/pv/pd refuse a user without cars.assign', async () => {
    const prisma: any = {
      user: { findFirst: async () => ({ id: 'u-noperm', username: 'noperm', fullName: 'No Perm' }) },
    };
    const { svc, answers, sends, edits } = telegramActions(prisma, {
      permissions: { forUser: async () => [] },
      telegram: undefined,
    });
    for (const action of ['av', 'pv', 'pd']) {
      await svc.handleAction(`wfa:${action}:tok-1`, 'chat-1', `cb-${action}`);
    }
    assert.strictEqual(answers.length, 3, 'each denied tap answers the callback');
    assert.ok(answers.every((a) => a.text.includes('cars.assign')), 'toast names the required permission');
    assert.strictEqual(sends.length, 0, 'no picker or driver prompt is sent without permission');
    assert.strictEqual(edits.length, 0, 'no card is edited without permission');
  });

  await test('offerAssignVehicle direct call also refuses a user without cars.assign', async () => {
    const prisma: any = {
      user: { findFirst: async () => ({ id: 'u-noperm', username: 'noperm' }) },
      requestDocument: { findUnique: async () => { throw new Error('must not query the request'); } },
    };
    const { svc, sends } = telegramActions(prisma, { permissions: { forUser: async () => [] } });
    await svc.offerAssignVehicle('r1', 'chat-1');
    assert.strictEqual(sends.length, 1);
    assert.ok(sends[0].text.includes('cars.assign'));
  });

  // ---------------------------------------------------------------- Phase 2B / B-R6
  await test('Telegram approve at an intermediate level paints the next-level card, no Assign', async () => {
    const prisma: any = {
      user: { findFirst: async () => ({ id: 'u-admin', username: 'admin' }) },
      requestDocument: {
        findUnique: async (a: any) => a?.select?.carRequest
          ? { carRequest: { startDate: new Date('2026-12-24T02:00:00Z'), endDate: new Date('2026-12-24T04:00:00Z') } }
          : { id: 'r1', docNumber: 'CAR-202612-0001', status: 'PENDING_APPROVAL' },
      },
    };
    const workflow: any = {
      approve: async () => ({ status: 'PENDING_APPROVAL', currentLevel: 2, totalLevels: 2 }),
    };
    const { svc, answers, edits } = telegramActions(prisma, { workflow });
    const offered: string[] = [];
    svc.offerApprovalButtons = async (id: string) => { offered.push(id); };
    await svc.handleAction('wfa:approve:r1', 'chat-1', 'cb-1');
    assert.strictEqual(edits.length, 1);
    assert.ok(edits[0].text.includes('forwarded to the next approver'), 'intermediate wording');
    assert.ok(edits[0].text.includes('2/2'), 'shows the level reached');
    const buttons = JSON.stringify(edits[0].extra?.inline_keyboard ?? []);
    assert.ok(!buttons.includes('wfa:av:'), 'no Assign Car button before final approval');
    assert.ok(answers[0].text.includes('sent to the next approver'));
    assert.deepStrictEqual(offered, ['r1'], 'next-level approvers get their card');
  });

  await test('Telegram approve at the final level still paints Approved + Assign', async () => {
    const prisma: any = {
      user: { findFirst: async () => ({ id: 'u-admin', username: 'admin' }) },
      requestDocument: {
        findUnique: async (a: any) => a?.select?.carRequest
          ? { carRequest: { startDate: new Date('2026-12-24T02:00:00Z'), endDate: new Date('2026-12-24T04:00:00Z') } }
          : { id: 'r1', docNumber: 'CAR-202612-0001', status: 'PENDING_APPROVAL' },
      },
    };
    const workflow: any = { approve: async () => ({ status: 'APPROVED', currentLevel: 1, totalLevels: 1 }) };
    const { svc, edits } = telegramActions(prisma, { workflow });
    const offered: string[] = [];
    svc.offerApprovalButtons = async (id: string) => { offered.push(id); };
    await svc.handleAction('wfa:approve:r1', 'chat-1', 'cb-1');
    assert.strictEqual(edits.length, 1);
    const buttons = JSON.stringify(edits[0].extra?.inline_keyboard ?? []);
    assert.ok(buttons.includes('wfa:av:'), 'Assign button appears after final approval');
    assert.strictEqual(offered.length, 0, 'no next-level card on final approval');
  });

  // ---------------------------------------------------------------- B-R3
  await test('workflow.reject loses a race and throws ConflictException', async () => {
    const calls: any = { actions: [] };
    const doc: any = {
      id: 'r1', docNumber: 'CAR-202612-0002', title: 'Trip', docType: 'CAR_REQUEST',
      requesterId: 'u-req', departmentId: 'd1', status: 'PENDING_APPROVAL',
      currentLevel: 1, totalLevels: 2, workflowId: 'wf-1', headTurnUserId: null,
    };
    const wf: any = {
      id: 'wf-1', module: 'CAR_REQUEST', active: true, minAmount: null, maxAmount: null,
      steps: [{ level: 1, roleName: 'ADMINISTRATION' }, { level: 2, roleName: 'GM' }],
    };
    const prisma: any = {
      requestDocument: {
        findUnique: async () => doc,
        updateMany: async () => ({ count: 0 }),
      },
      approvalWorkflow: { findUnique: async () => wf, findMany: async () => [wf], findFirst: async () => null },
      approvalStep: { findFirst: async () => wf.steps[0], findFirstOrThrow: async (a: any) => wf.steps.find((s: any) => s.level === a.where.level), findMany: async () => wf.steps },
      approvalAction: { create: async (a: any) => { calls.actions.push(a); return { id: 'x', ...a.data }; }, findMany: async () => [] },
      userRole: { findMany: async () => [{ role: { name: 'ADMINISTRATION' } }] },
      approvalDelegation: { findMany: async () => [] },
      $transaction: async (fn: any) => fn(prisma),
    };
    const svc: any = new WorkflowService(
      prisma, {} as any,
      { notify: async () => undefined, notifyMany: async () => undefined } as any,
      { log: async () => undefined } as any,
    );
    await assert.rejects(
      () => svc.reject('r1', 'No car available', { userId: 'u-admin', username: 'admin' }),
      /Another approver already acted on this request/,
    );
    assert.strictEqual(calls.actions.length, 0, 'loser writes no approval action');
  });

  // ---------------------------------------------------------------- B-C2 + B-C1 completeTrip
  function completePrisma(opts: { openFerry?: boolean; currentMileage?: number } = {}) {
    const writes: any[] = [];
    const tx: any = {
      carTrip: { update: async (a: any) => { writes.push({ kind: 'trip', ...a }); return { id: 't1', ...a.data }; } },
      carAssignment: { update: async (a: any) => { writes.push({ kind: 'assignment', ...a }); }, count: async () => 0 },
      vehicle: { update: async (a: any) => { writes.push({ kind: 'vehicle', ...a }); } },
      carRequest: { update: async () => undefined },
      requestDocument: { update: async () => undefined },
      driver: { update: async () => undefined },
      ferryTrip: { findFirst: async () => (opts.openFerry ? { id: 'ferry-1' } : null) },
    };
    const prisma: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
          estimatedReturnAt: new Date(),
          vehicle: { currentMileage: opts.currentMileage ?? 100 },
          trip: { id: 't1', status: 'STARTED', startMileage: 100 },
        }),
        count: async () => 0,
      },
      requestDocument: { findUnique: async () => ({ requesterId: 'u1', docNumber: 'CAR-1' }) },
      $transaction: async (fn: any) => fn(tx),
    };
    return { prisma, writes };
  }

  await test('completeTrip keeps the higher fleet odometer (B-C2)', async () => {
    const { prisma, writes } = completePrisma({ currentMileage: 500 });
    await cars(prisma).completeTrip('r1', { endMileage: 150 }, ACTOR);
    const v = writes.find((w) => w.kind === 'vehicle');
    assert.ok(v, 'vehicle updated');
    assert.strictEqual(v.data.currentMileage, 500, 'a stale lower reading must not lower currentMileage');
    assert.strictEqual(v.data.status, 'AVAILABLE');
  });

  await test('completeTrip keeps the car IN_USE while an OPEN ferry holds it (B-C1)', async () => {
    const { prisma, writes } = completePrisma({ currentMileage: 500, openFerry: true });
    await cars(prisma).completeTrip('r1', { endMileage: 700 }, ACTOR);
    const v = writes.find((w) => w.kind === 'vehicle');
    assert.ok(v, 'vehicle updated');
    assert.strictEqual(v.data.currentMileage, 700);
    assert.notStrictEqual(v.data.status, 'AVAILABLE', 'ferry-held car must stay IN_USE');
  });

  // ---------------------------------------------------------------- B-C1 assign / release / adminCancel / Back / janitor
  await test('assign refuses a vehicle out on an OPEN ferry trip (B-C1)', async () => {
    let txCalled = false;
    const vehicle = { id: 'v1', vehicleNo: 'YGN-1', brandModel: 'Hiace', vehicleType: 'VAN', capacity: 10, status: 'AVAILABLE' };
    const request: any = {
      id: 'r1', docNumber: 'CAR-1', status: 'APPROVED', requesterId: 'u-req',
      carRequest: {
        id: 'cr1', requestId: 'r1', vehicleId: null, driverId: null, driverRequired: false,
        passengers: 2, vehicleTypeRequired: 'VAN', destination: 'Mandalay', pickupLocation: 'Office',
        startDate: new Date('2026-12-25T02:00:00Z'), endDate: new Date('2026-12-25T08:00:00Z'),
        assignment: null,
      },
    };
    const prisma: any = {
      requestDocument: { findUnique: async () => request },
      vehicle: { findUnique: async () => vehicle },
      carAssignment: { findMany: async () => [] },
      ferryTrip: { findFirst: async () => ({ id: 'ferry-1' }) },
      vehicleUnavailability: { findFirst: async () => null },
      $transaction: async () => { txCalled = true; },
    };
    const svc: any = cars(prisma, { permissions: { forUser: async () => ['cars.assign'] } });
    await assert.rejects(() => svc.assign('r1', { vehicleId: 'v1' }, ACTOR), /open ferry trip/);
    assert.strictEqual(txCalled, false, 'no assignment transaction is opened');
  });

  await test('release keeps the car IN_USE while an OPEN ferry holds it (B-C1)', async () => {
    const writes: any[] = [];
    const tx: any = {
      carAssignment: { update: async (a: any) => writes.push({ kind: 'assignment', ...a }) },
      carRequest: { update: async () => undefined, count: async () => 0 },
      requestDocument: { update: async () => undefined },
      vehicle: { update: async (a: any) => writes.push({ kind: 'vehicle', ...a }) },
      driver: { update: async (a: any) => writes.push({ kind: 'driver', ...a }) },
      ferryTrip: { findFirst: async () => ({ id: 'ferry-1' }) },
    };
    const prisma: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
          trip: null, request: { status: 'IN_PROGRESS', carRequest: { sharedTripId: null } },
        }),
      },
      $transaction: async (fn: any) => fn(tx),
    };
    // release requires request status inside assignment.request.status, but it also checks isOutOnRoad fields on the row
    const base: any = {
      carAssignment: {
        findUnique: async () => ({
          id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
          pendingOdoStage: null, driverArrivedAt: null, startOdoKm: null, startOdoAt: null,
          driverBackAtOfficeAt: null, endOdoAt: null, trip: null,
          request: { status: 'IN_PROGRESS', carRequest: { sharedTripId: null } },
        }),
      },
      $transaction: async (fn: any) => fn(tx),
    };
    await cars(base).release('r1', ACTOR);
    assert.ok(!writes.some((w) => w.kind === 'vehicle'), 'ferry-held car must not become AVAILABLE');
    assert.ok(writes.some((w) => w.kind === 'driver' && w.data.status === 'AVAILABLE'), 'driver still freed');
  });

  await test('adminCancelApproved refuses an out-on-road READY race (B-C9)', async () => {
    let txCalled = false;
    const prisma: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', docNumber: 'CAR-1', requesterId: 'u-req',
          carRequest: {
            vehicleId: 'v1', driverId: 'd1',
            assignment: {
              id: 'a1', releasedAt: null, pendingOdoStage: 'READY', driverArrivedAt: null,
              startOdoKm: null, startOdoAt: null, driverBackAtOfficeAt: null, endOdoAt: null,
              trip: null,
            },
          },
        }),
      },
      $transaction: async () => { txCalled = true; },
    };
    await assert.rejects(() => cars(prisma).adminCancelApproved('r1', undefined, ACTOR), /Ride is still out/);
    assert.strictEqual(txCalled, false);
  });

  await test('adminCancelApproved keeps the car IN_USE while an OPEN ferry holds it (B-C1)', async () => {
    const writes: any[] = [];
    const tx: any = {
      carAssignment: { update: async () => undefined, updateMany: async () => ({ count: 1 }) },
      carRequest: { count: async () => 0, update: async () => undefined },
      requestDocument: { update: async () => undefined },
      vehicle: { update: async (a: any) => writes.push({ kind: 'vehicle', ...a }) },
      driver: { update: async (a: any) => writes.push({ kind: 'driver', ...a }) },
      ferryTrip: { findFirst: async () => ({ id: 'ferry-1' }) },
    };
    const prisma: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docType: 'CAR_REQUEST', status: 'APPROVED', docNumber: 'CAR-1', requesterId: 'u-req',
          carRequest: {
            vehicleId: 'v1', driverId: 'd1', destination: 'Mandalay',
            startDate: new Date('2026-12-25T02:00:00Z'), endDate: new Date('2026-12-25T08:00:00Z'),
            assignment: {
              id: 'a1', releasedAt: null, pendingOdoStage: null, driverArrivedAt: null,
              startOdoKm: null, startOdoAt: null, driverBackAtOfficeAt: null, endOdoAt: null,
              trip: null,
            },
          },
        }),
      },
      $transaction: async (fn: any) => fn(tx),
    };
    await cars(prisma, { telegram: { notifyDriverOfCancellation: async () => undefined } }).adminCancelApproved('r1', undefined, ACTOR);
    assert.ok(!writes.some((w) => w.kind === 'vehicle'), 'ferry-held car stays IN_USE');
  });

  await test('Back at Office freeVehicleAndDriver keeps an OPEN-ferry car IN_USE (B-C1)', async () => {
    const updates: any[] = [];
    const prisma: any = {
      carAssignment: {
        findUnique: async () => ({ vehicleId: 'v1', driverId: 'd1', estimatedReturnAt: null, carRequest: { sharedTripId: null } }),
        findMany: async () => [],
        update: async (a: any) => updates.push({ table: 'carAssignment', ...a }),
      },
      vehicle: { update: async (a: any) => updates.push({ table: 'vehicle', ...a }) },
      driver: { update: async (a: any) => updates.push({ table: 'driver', ...a }) },
      ferryTrip: { findFirst: async () => ({ id: 'ferry-1' }) },
    };
    await freeVehicleAndDriver(prisma, 'a1');
    assert.ok(!updates.some((u) => u.table === 'vehicle'), 'ferry-held car must stay IN_USE');
    assert.ok(updates.some((u) => u.table === 'driver' && u.data.status === 'AVAILABLE'));
  });

  await test('janitor renormalize skips an OPEN-ferry car (B-C1)', async () => {
    let updated = false;
    const prisma: any = {
      vehicle: {
        findMany: async () => [{ id: 'v1', vehicleNo: 'YGN-1', carRequests: [], assignments: [] }],
        update: async () => { updated = true; },
      },
      ferryTrip: { findFirst: async () => ({ id: 'ferry-1' }) },
      auditLog: { create: async () => undefined },
    };
    await renormalizeVehicleStatuses(prisma);
    assert.strictEqual(updated, false, 'ferry-held car must not flip to AVAILABLE');
  });
}

main()
  .catch((e) => {
    failures.push(`unhandled: ${e instanceof Error ? e.stack ?? e.message : e}`);
  })
  .finally(() => {
    console.log(`\n${passed} passed, ${failures.length} failed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(failures.length ? 1 : 0);
  });
