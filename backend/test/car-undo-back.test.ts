/**
 * AD-3 / Q10: Admin undo of Driver Back at Office (and override Back), with a
 * mandatory reason + audit.
 *
 * Mock Prisma, REAL TelegramService.undoBackAtOffice + controller metadata.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-undo-back.test.ts
 */
require('reflect-metadata');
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

const { TelegramService } = require('../src/telegram/telegram.service');
const { CarsController } = require('../src/cars/cars.controller');
const { PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');

const REQ = 'req-0082';
const ASG = 'asg-0082';
const VEH = 'veh-1';
const DRV = 'drv-1';
const ACTOR = { userId: 'u-admin', username: 'admin1' };
const BACK_AT = new Date('2026-12-23T07:13:05.000Z');
const NOTED_AT = new Date('2026-12-23T06:40:00.000Z');
const READY_AT = new Date('2026-12-23T06:41:00.000Z');

function build(over: { doc?: any; assignment?: any; lastReturn?: any; others?: any[] } = {}) {
  const assignment = {
    id: ASG,
    requestId: REQ,
    vehicleId: VEH,
    driverId: DRV,
    releasedAt: null,
    driverNotedAt: NOTED_AT,
    driverArrivedAt: READY_AT,
    driverBackAtOfficeAt: BACK_AT,
    startOdoKm: 341900,
    startOdoAt: READY_AT,
    endOdoKm: null,
    endOdoAt: null,
    trip: { status: 'STARTED', endMileage: null },
    ...over.assignment,
  };
  const doc = over.doc ?? {
    status: 'IN_PROGRESS',
    docNumber: 'CAR-202612-0082',
    carRequest: { assignment },
  };
  const lastReturn = over.lastReturn === undefined
    ? {
        action: 'DRIVER_RETURNED_OVERRIDE',
        username: 'admin1',
        createdAt: BACK_AT,
        newValue: {
          manual: true,
          via: 'admin1',
          kiloOverride: true,
          driverBackAtOfficeAt: BACK_AT.toISOString(),
        },
      }
    : over.lastReturn;
  const writes: Array<{ table: string; args: any }> = [];
  const audits: any[] = [];
  const published: Array<{ topic: string; payload: any }> = [];
  const prisma: any = {
    requestDocument: {
      findUnique: async () => doc,
      update: async (args: any) => { writes.push({ table: 'requestDocument', args }); return {}; },
    },
    auditLog: {
      findFirst: async () => lastReturn,
      findMany: async () => [],
    },
    $transaction: async (fn: any) => fn(prisma),
    carAssignment: {
      findMany: async () => over.others ?? [],
      update: async (args: any) => { writes.push({ table: 'carAssignment', args }); return {}; },
    },
    vehicle: {
      update: async (args: any) => { writes.push({ table: 'vehicle', args }); return {}; },
    },
    driver: {
      update: async (args: any) => { writes.push({ table: 'driver', args }); return {}; },
    },
  };
  const svc: any = new TelegramService(
    prisma,
    { log: async (entry: any) => audits.push(entry) } as any,
    {} as any,
    { publish: (topic: string, payload: any) => published.push({ topic, payload }) } as any,
  );
  return { svc, writes, audits, published, assignment, doc };
}

async function codeOf(fn: () => Promise<unknown>) {
  try {
    await fn();
    return null;
  } catch (e: any) {
    const res = e?.getResponse?.();
    return {
      status: e?.getStatus?.(),
      code: res && typeof res === 'object' ? res.code : undefined,
      message: typeof res === 'string' ? res : (res?.message ?? e?.message),
    };
  }
}

async function main() {
  console.log('undo accidental Back at Office');

  await test('undo clears the Back stamp, restores vehicle/driver, keeps the request IN_PROGRESS and audits', async () => {
    const h = build();
    const res = await h.svc.undoBackAtOffice(REQ, ACTOR, '  clicked Override Back by mistake  ');
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.status, 'IN_PROGRESS');
    assert.strictEqual(res.vehicleStatus, 'IN_USE');
    assert.strictEqual(res.driverStatus, 'ON_TRIP');
    assert.deepStrictEqual(res.clearedStages, ['driverBackAtOfficeAt']);

    const assignmentWrite = h.writes.find((w) => w.table === 'carAssignment');
    assert.ok(assignmentWrite, 'assignment updated');
    assert.deepStrictEqual(assignmentWrite!.args.data, { driverBackAtOfficeAt: null }, 'only the Back stamp is cleared');
    assert.ok(assignmentWrite!.args.data.driverNotedAt === undefined, 'Noted stamp stays');
    assert.ok(assignmentWrite!.args.data.driverArrivedAt === undefined, 'Ready stamp stays');
    assert.strictEqual(h.writes.some((w) => w.table === 'requestDocument'), false, 'request status is not rewritten');

    const vehicleWrite = h.writes.find((w) => w.table === 'vehicle');
    assert.deepStrictEqual(vehicleWrite!.args, { where: { id: VEH }, data: { status: 'IN_USE' } });
    const driverWrite = h.writes.find((w) => w.table === 'driver');
    assert.deepStrictEqual(driverWrite!.args, { where: { id: DRV }, data: { status: 'ON_TRIP' } });

    assert.strictEqual(h.audits.length, 1);
    const a = h.audits[0];
    assert.strictEqual(a.action, 'CAR_BACK_AT_OFFICE_UNDONE');
    assert.strictEqual(a.module, 'CARS');
    assert.strictEqual(a.recordId, REQ);
    assert.strictEqual(a.userId, ACTOR.userId);
    assert.strictEqual(a.username, ACTOR.username);
    assert.strictEqual(new Date(a.oldValue.driverBackAtOfficeAt).getTime(), BACK_AT.getTime());
    assert.strictEqual(a.oldValue.overrideBy, 'admin1');
    assert.deepStrictEqual(a.newValue.clearedStages, ['driverBackAtOfficeAt']);
    assert.strictEqual(a.newValue.requestStatus, 'IN_PROGRESS');
    assert.strictEqual(a.newValue.vehicleStatus, 'IN_USE');
    assert.strictEqual(a.newValue.driverStatus, 'ON_TRIP');
    assert.strictEqual(a.newValue.comment, 'clicked Override Back by mistake');
    assert.strictEqual(a.newValue.reason, 'clicked Override Back by mistake');
    assert.strictEqual(a.newValue.returnedAction, 'DRIVER_RETURNED_OVERRIDE');
    assert.strictEqual(a.oldValue.overrideBy, 'admin1', 'audit names who recorded Back at Office');

    assert.ok(h.published.some((p) => p.topic === 'assignment.updated' && p.payload.requestId === REQ));
    assert.ok(h.published.some((p) => p.topic === 'request.updated' && p.payload.requestId === REQ));
    assert.ok(h.published.some((p) => p.topic === 'driver.updated' && p.payload.driverId === DRV));
  });

  await test('untouched (override back-filled) Noted/Ready stamps are cleared with the Back stamp', async () => {
    const h = build({
      assignment: {
        driverNotedAt: BACK_AT,
        driverArrivedAt: BACK_AT,
      },
      lastReturn: {
        action: 'DRIVER_RETURNED_OVERRIDE',
        username: 'admin1',
        createdAt: BACK_AT,
        newValue: {
          manual: true,
          via: 'admin1',
          kiloOverride: true,
          driverNotedAt: BACK_AT.toISOString(),
          driverArrivedAt: BACK_AT.toISOString(),
          driverBackAtOfficeAt: BACK_AT.toISOString(),
        },
      },
    });
    const res = await h.svc.undoBackAtOffice(REQ, ACTOR, 'driver Back tapped by mistake');
    assert.deepStrictEqual(res.clearedStages.sort(), ['driverArrivedAt', 'driverBackAtOfficeAt', 'driverNotedAt']);
    assert.strictEqual(h.audits[0].newValue.reason, 'driver Back tapped by mistake');
    const assignmentWrite = h.writes.find((w) => w.table === 'carAssignment');
    assert.deepStrictEqual(assignmentWrite!.args.data, {
      driverBackAtOfficeAt: null,
      driverArrivedAt: null,
      driverNotedAt: null,
    });
    assert.ok(h.audits[0].oldValue.driverArrivedAt);
    assert.ok(h.audits[0].oldValue.driverNotedAt);
  });

  await test('refuses any state that is no longer safely undoable (no writes, no audit)', async () => {
    const cases: Array<{ name: string; built: () => ReturnType<typeof build>; status: number; match: RegExp }> = [
      {
        name: 'request already COMPLETED',
        built: () => build({ doc: { status: 'COMPLETED', docNumber: 'CAR-1', carRequest: { assignment: build().assignment } } }),
        status: 400,
        match: /Cannot undo Back at Office from status COMPLETED/,
      },
      {
        name: 'request CANCELLED',
        built: () => build({ doc: { status: 'CANCELLED', docNumber: 'CAR-1', carRequest: { assignment: build().assignment } } }),
        status: 400,
        match: /Cannot undo Back at Office from status CANCELLED/,
      },
      {
        name: 'no assignment',
        built: () => build({ doc: { status: 'IN_PROGRESS', docNumber: 'CAR-1', carRequest: { assignment: null } } }),
        status: 404,
        match: /No assignment for this request/,
      },
      {
        name: 'assignment already released',
        built: () => build({ assignment: { releasedAt: new Date() } }),
        status: 409,
        match: /already released/,
      },
      {
        name: 'no Back stamp',
        built: () => build({ assignment: { driverBackAtOfficeAt: null } }),
        status: 409,
        match: /Back at Office is not recorded/,
      },
      {
        name: 'return odometer already recorded',
        built: () => build({ assignment: { endOdoKm: 342833 } }),
        status: 409,
        match: /return odometer is already recorded/,
      },
      {
        name: 'return odometer time already recorded',
        built: () => build({ assignment: { endOdoAt: new Date() } }),
        status: 409,
        match: /return odometer is already recorded/,
      },
      {
        name: 'trip row already COMPLETED',
        built: () => build({ assignment: { trip: { status: 'COMPLETED', endMileage: 342833 } } }),
        status: 409,
        match: /trip is already closed/,
      },
      {
        name: 'no return audit row',
        built: () => build({ lastReturn: null }),
        status: 400,
        match: /No driver Back at Office record found to undo/,
      },
      {
        name: 'vehicle or driver now on another live trip',
        built: () => build({ others: [{ id: 'asg-new' }] }),
        status: 409,
        match: /another live trip/,
      },
    ];
    for (const c of cases) {
      const h = c.built();
      const got = await codeOf(() => h.svc.undoBackAtOffice(REQ, ACTOR, 'admin reason'));
      assert.ok(got, `${c.name}: must be refused`);
      assert.strictEqual(got!.status, c.status, `${c.name}: status`);
      assert.match(String(got!.message), c.match, `${c.name}: message`);
      assert.strictEqual(h.writes.length, 0, `${c.name}: no writes`);
      assert.strictEqual(h.audits.length, 0, `${c.name}: no audit`);
      assert.strictEqual(h.published.length, 0, `${c.name}: no events`);
    }
  });

  await test('driver Back at Office (not an override) can be undone by Admin with a reason', async () => {
    const h = build({ lastReturn: { action: 'DRIVER_RETURNED', username: 'U Kyaw', createdAt: BACK_AT, newValue: {} } });
    const res = await h.svc.undoBackAtOffice(REQ, ACTOR, '  driver tapped Back by mistake  ');
    assert.strictEqual(res.success, true);
    assert.strictEqual(h.audits.length, 1);
    assert.strictEqual(h.audits[0].oldValue.returnedAction, 'DRIVER_RETURNED');
    assert.strictEqual(h.audits[0].oldValue.overrideBy, 'U Kyaw');
    assert.strictEqual(h.audits[0].newValue.reason, 'driver tapped Back by mistake');
  });

  await test('a reason is mandatory (missing/blank refused, no writes, no audit)', async () => {
    for (const reason of [undefined, '', '   ']) {
      const h = build();
      const got = await codeOf(() => h.svc.undoBackAtOffice(REQ, ACTOR, reason as any));
      assert.ok(got);
      assert.strictEqual(got!.status, 400);
      assert.match(String(got!.message), /reason is required/);
      assert.strictEqual(h.writes.length, 0);
      assert.strictEqual(h.audits.length, 0);
      assert.strictEqual(h.published.length, 0);
    }
  });

  await test('controller route is guarded by cars.assign', () => {
    const controller: any = new CarsController({} as any, {} as any, {} as any);
    assert.strictEqual(typeof controller.undoBack, 'function');
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, controller.undoBack), [PERMISSIONS.CARS_ASSIGN]);
  });

  await test('frontend pins: Undo Back action, confirmation and endpoint are present', () => {
    const feSrc = process.env.FE_SRC || path.join(__dirname, '../../frontend/src');
    const panel = fs.readFileSync(path.join(feSrc, 'components/CarPanel.tsx'), 'utf8');
    assert.ok(panel.includes('canUndoBackAtOffice'), 'panel reads the server verdict');
    assert.ok(panel.includes('Undo Back at Office'), 'button + confirmation label exist');
    assert.ok(panel.includes('/undo-back'), 'calls the undo endpoint');
    assert.ok(panel.includes('Back at Office undone'), 'trip log renders the undo audit row');
    assert.ok(panel.includes('reason: note.trim()'), 'panel sends the mandatory reason');
    assert.ok(panel.includes('A reason is required'), 'panel blocks an empty reason');
    assert.ok(panel.includes('{action && (') && !panel.includes('{!at && action && ('), 'an action button stays visible next to an existing stamp (Undo Back)');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error('  - ' + f));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
