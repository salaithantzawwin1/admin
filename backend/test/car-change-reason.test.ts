/**
 * Plan §15 Phase 2 (Q6) — every vehicle/driver change needs a reason.
 *
 * Checks:
 *  - reassign() rejects a missing or blank reason before touching the DB;
 *  - a valid reason is trimmed and written to trip_change_logs.reason with
 *    old/new vehicle+driver, stage, actor and leg ids;
 *  - CAR_REASSIGNED audit carries the reason;
 *  - the HTTP controller forwards body.reason;
 *  - CarPanel change/self-drive dialogs require the reason and send `reason`
 *    (not `comment`).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

process.env.CAR_LEG_MODEL = '1';

const { CarsService } = require('../src/cars/cars.service');
const { CarsController } = require('../src/cars/cars.controller');

const ACTOR = { userId: 'u9', username: 'admin' };

function buildReassignMock() {
  const audits: any[] = [];
  const changeLogs: any[] = [];
  const oldLeg = {
    id: 'leg1', requestId: 'r1', assignmentId: 'a1', seq: 1, status: 'NOTED',
    vehicleId: 'v1', driverId: 'd1', releasedAt: null, driverNotedAt: null,
  };
  const row: any = {
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1', releasedAt: null,
    trip: null, driver: { name: 'Old Driver' }, vehicle: { vehicleNo: '2P2942' },
    driverNotedAt: new Date('2026-12-26T12:00:00Z'), driverArrivedAt: null, driverBackAtOfficeAt: null,
    estimatedReturnAt: null, telegramMessageId: null,
    startOdoKm: null, startOdoPhoto: null, startOdoAt: null,
    endOdoKm: null, endOdoPhoto: null, endOdoAt: null,
    activeLeg: oldLeg,
  };
  const updated: any = { ...row, vehicleId: 'v2', driverId: 'd2' };
  let newLeg: any = null;

  const tx: any = {
    $queryRawUnsafe: async () => [{ ok: 1 }],
    carAssignment: {
      findMany: async () => [],
      findUnique: async () => ({ ...updated, activeLeg: oldLeg }),
      update: async (args: any) => {
        if (args?.data?.activeLegId) updated.activeLegId = args.data.activeLegId;
        else Object.assign(updated, args?.data ?? {});
        return { ...updated, activeLeg: oldLeg };
      },
    },
    carRequest: {
      findMany: async () => [],
      count: async () => 0,
      update: async () => ({}),
    },
    vehicle: { update: async () => ({}) },
    driver: { update: async () => ({}) },
    ferryTrip: { findFirst: async () => null },
    carTripLeg: {
      findFirst: async () => ({ seq: 1 }),
      update: async () => ({ ...oldLeg, status: 'RELEASED' }),
      create: async (args: any) => {
        newLeg = { id: 'leg2', seq: 2, ...args.data };
        return newLeg;
      },
    },
    tripChangeLog: {
      create: async (args: any) => {
        changeLogs.push(args.data);
        return { id: 'log1' };
      },
    },
    carTrip: { update: async () => ({}) },
    carExpense: { updateMany: async () => ({ count: 0 }) },
  };

  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0100', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          id: 'cr1', requestId: 'r1', sharedTripId: null,
          startDate: new Date('2026-12-27T02:00:00Z'), endDate: new Date('2026-12-27T08:00:00Z'),
          destination: 'Site', pickupLocation: 'Office',
          vehicle: { vehicleNo: '2P2942', brandModel: 'Probox' },
          assignment: row,
        },
      }),
    },
    vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: '6P5997', brandModel: 'Starex', status: 'AVAILABLE' }) },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async () => ({ name: 'New Driver', employee: null }), update: async () => ({}) },
    carRequest: { findFirst: async () => null },
    carAssignment: { findUnique: async () => row, findMany: async () => [] },
    ferryTrip: { findFirst: async () => null },
    $transaction: async (fn: any) => fn(tx),
  };

  const svc: any = new CarsService(
    prisma, { usersWithPermissions: async () => [] } as any, {} as any,
    { notify: async () => {}, notifyMany: async () => {}, findMany: async () => [] } as any,
    { log: async (entry: any) => { audits.push(entry); } } as any,
    {
      sendAssignment: async () => {}, repaintDriverCards: async () => {},
      notifyDriverOfReassign: async () => {}, forgetOdometer: () => {}, mirrorToUser: async () => ({}),
    } as any,
    {} as any, { publish: () => undefined } as any,
  );
  return { svc, audits, changeLogs, prisma };
}

(async () => {
  await test('reassign(): missing reason is rejected for vehicle/driver/both before any DB read', async () => {
    for (const data of [
      { vehicleId: 'v2' },
      { vehicleId: 'v1', driverId: 'd2' },
      { vehicleId: 'v2', driverId: 'd2' },
      { vehicleId: 'v2', reason: '   ' },
    ]) {
      let reads = 0;
      const prisma: any = {
        requestDocument: { findUnique: async () => { reads++; return null; } },
      };
      const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
      let err: any = null;
      try { await svc.reassign('r1', data as any, ACTOR); } catch (e) { err = e; }
      assert.ok(err, `must reject ${JSON.stringify(data)}`);
      assert.strictEqual(err.status, 400, `must be a 400 Bad Request, got ${err.status}`);
      assert.ok(/reason is required/i.test(err.message), `error must mention the reason, got: ${err.message}`);
      assert.strictEqual(reads, 0, 'validation happens before the request lookup');
    }
  });

  await test('reassign(): reason is trimmed, saved to trip_change_logs.reason and added to CAR_REASSIGNED audit', async () => {
    const { svc, audits, changeLogs } = buildReassignMock();
    await svc.reassign('r1', {
      vehicleId: 'v2', driverId: 'd2', reason: '  Replacement driver assigned  ',
    }, ACTOR);
    assert.strictEqual(changeLogs.length, 1, 'one leg change log is written');
    const log = changeLogs[0];
    assert.strictEqual(log.reason, 'Replacement driver assigned');
    assert.strictEqual(log.changeType, 'LEG_REPLACED');
    assert.strictEqual(log.legId, 'leg2');
    assert.strictEqual(log.oldLegId, 'leg1');
    assert.strictEqual(log.actorId, 'u9');
    assert.strictEqual(log.after.vehicleId, 'v2');
    assert.strictEqual(log.after.driverId, 'd2');
    assert.strictEqual(log.after.status, 'ASSIGNED');
    assert.strictEqual(log.before.vehicleId, 'v1');
    assert.strictEqual(log.before.driverId, 'd1');
    assert.strictEqual(log.before.status, 'NOTED');
    const audit = audits.find((a) => a.action === 'CAR_REASSIGNED');
    assert.ok(audit, 'CAR_REASSIGNED audit is written');
    assert.strictEqual(audit.oldValue.vehicleId, 'v1');
    assert.strictEqual(audit.oldValue.driverId, 'd1');
    assert.strictEqual(audit.newValue.vehicleId, 'v2');
    assert.strictEqual(audit.newValue.driverId, 'd2');
    assert.strictEqual(audit.newValue.reason, 'Replacement driver assigned');
  });

  await test('reassign(): refuses a replacement driver with an OPEN ferry trip', async () => {
    const { svc, prisma } = buildReassignMock();
    prisma.ferryTrip = {
      findFirst: async (args: any) => (args?.where?.driverId === 'd2' ? { id: 'ferry-1' } : null),
    };
    let err: any = null;
    try {
      await svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Driver change' }, ACTOR);
    } catch (e) { err = e; }
    assert.ok(err && /open ferry/i.test(err.message), `open ferry must block reassign, got: ${err?.message}`);
  });

  await test('reassign(): saves trip_change_logs.reason even when car.leg_model is off', async () => {
    process.env.CAR_LEG_MODEL = '0';
    const { svc, audits, changeLogs } = buildReassignMock();
    try {
      await svc.reassign('r1', {
        vehicleId: 'v2', driverId: 'd2', reason: '  Flag-off replacement  ',
      }, ACTOR);
    } finally {
      process.env.CAR_LEG_MODEL = '1';
    }
    assert.strictEqual(changeLogs.length, 1, 'one change log is written with the leg model off');
    const log = changeLogs[0];
    assert.strictEqual(log.reason, 'Flag-off replacement');
    assert.strictEqual(log.changeType, 'REASSIGN');
    assert.strictEqual(log.requestId, 'r1');
    assert.strictEqual(log.assignmentId, 'a1');
    assert.strictEqual(log.legId, undefined);
    assert.strictEqual(log.actorId, 'u9');
    assert.strictEqual(log.actorName, 'admin');
    assert.strictEqual(log.before.vehicleId, 'v1');
    assert.strictEqual(log.before.driverId, 'd1');
    assert.strictEqual(log.before.status, 'NOTED');
    assert.strictEqual(log.after.vehicleId, 'v2');
    assert.strictEqual(log.after.driverId, 'd2');
    assert.strictEqual(log.after.status, 'ASSIGNED');
    const audit = audits.find((a) => a.action === 'CAR_REASSIGNED');
    assert.ok(audit && audit.newValue.reason === 'Flag-off replacement', 'audit also carries the reason with the flag off');
  });

  await test('POST /cars/requests/:id/reassign forwards body.reason to reassign()', async () => {
    let got: any = null;
    const fakeThis = {
      cars: { reassign: async (...args: any[]) => { got = args; return { ok: true }; } },
      actor: (req: any) => ({ userId: req?.user?.id ?? 'u9', username: req?.user?.username ?? 'admin' }),
    };
    await CarsController.prototype.reassign.call(fakeThis, { user: { id: 'u9', username: 'admin' } }, 'r1', {
      vehicleId: 'v2', driverId: 'd2', reason: 'Breakdown replacement',
    });
    assert.deepStrictEqual(got?.[1], { vehicleId: 'v2', driverId: 'd2', reason: 'Breakdown replacement' });
    assert.deepStrictEqual(got?.[2], { userId: 'u9', username: 'admin' });
  });

  await test('CarPanel change and self-drive dialogs require a reason and send `reason` (not `comment`)', async () => {
    const feBase = process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src');
    const src = fs.readFileSync(path.join(feBase, 'components', 'CarPanel.tsx'), 'utf8');
    const changeStart = src.indexOf('{confirmReassign && (');
    const selfStart = src.indexOf('{confirmSelfDrive && (');
    assert.ok(changeStart > 0 && selfStart > changeStart, 'both dialogs exist');
    const changeBlock = src.slice(changeStart, selfStart);
    assert.ok(changeBlock.includes('noteRequired'), 'change dialog requires the note/reason');
    assert.ok(changeBlock.includes('reason: note.trim()') && !changeBlock.includes('comment: note'), 'change dialog posts reason, not comment');
    const selfBlock = src.slice(selfStart, src.indexOf('{closeOpen && (', selfStart));
    assert.ok(selfBlock.includes('noteRequired'), 'self-drive dialog requires the reason');
    assert.ok(selfBlock.includes('reason: note.trim()') && !selfBlock.includes('comment'), 'self-drive dialog posts reason');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
})();
