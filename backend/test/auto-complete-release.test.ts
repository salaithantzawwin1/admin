/**
 * Auto-complete release — a request closed by completeAfterReturn() must also
 * release its assignment row. releasedAt=null on a COMPLETED request makes the
 * finishing trip come back in the handover/on-road lists (12 such prod rows
 * before this fix).
 *
 * Mock Prisma, REAL TelegramService.completeAfterReturn.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/auto-complete-release.test.ts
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { TelegramService } = require('../src/telegram/telegram.service');

const REQUEST = 'r-1';
const ASSIGN = 'a-1';

function build(over: Record<string, any> = {}) {
  const doc = {
    status: 'IN_PROGRESS',
    docNumber: 'CAR-202612-0001',
    requesterId: 'u-rq',
    carRequest: { endDate: null },
    carAssignment: {
      id: ASSIGN,
      releasedAt: null,
      driverBackAtOfficeAt: new Date('2026-12-10T08:03:00Z'),
      vehicleId: 'v-1',
      driverId: 'd-1',
      trip: { status: 'COMPLETED', endMileage: 235233 },
    },
    ...over,
  };
  const writes: Array<{ table: string; args: any }> = [];
  const tx: any = {
    requestDocument: {
      findUnique: async () => doc,
      update: async (a: any) => { writes.push({ table: 'requestDocument', args: a }); return {}; },
    },
    carRequest: { update: async (a: any) => { writes.push({ table: 'carRequest', args: a }); return {}; } },
    carAssignment: { update: async (a: any) => { writes.push({ table: 'carAssignment', args: a }); return {}; } },
  };
  const prisma: any = {
    $transaction: async (fn: any) => fn(tx),
    requestDocument: tx.requestDocument,
    notification: { create: async () => ({}) },
    user: { findUnique: async () => null },
  };
  const audit: any = { log: async () => undefined };
  const events: any = { publish: () => 0 };
  const svc: any = new TelegramService(prisma, audit, {} as any, events);
  svc.logger = { log: () => undefined, warn: () => undefined };
  return { svc, writes, doc };
}

async function main() {
  await test('completeAfterReturn: closes the request pair AND releases the assignment', async () => {
    const { svc, writes } = build();
    await svc.completeAfterReturn(REQUEST);
    const doc = writes.find((w) => w.table === 'requestDocument');
    const car = writes.find((w) => w.table === 'carRequest');
    const asg = writes.find((w) => w.table === 'carAssignment');
    assert.ok(doc && car, 'both request rows are closed');
    assert.strictEqual(doc.args.data.status, 'COMPLETED');
    assert.strictEqual(car.args.data.status, 'COMPLETED');
    assert.ok(asg, 'the assignment is written');
    assert.strictEqual(asg.args.where.id, ASSIGN);
    assert.ok(asg.args.data.releasedAt instanceof Date, 'releasedAt is stamped');
    assert.strictEqual(asg.args.data.estimatedReturnAt, null, 'the old ETA is cleared');
  });

  await test('completeAfterReturn: an assignment released earlier keeps its own time', async () => {
    const earlier = new Date('2026-12-09T09:00:00Z');
    const { svc, writes } = build({
      carAssignment: {
        id: ASSIGN,
        releasedAt: earlier,
        driverBackAtOfficeAt: null,
        vehicleId: 'v-1',
        driverId: 'd-1',
        trip: { status: 'COMPLETED', endMileage: 235233 },
      },
    });
    await svc.completeAfterReturn(REQUEST);
    assert.strictEqual(writes.some((w) => w.table === 'carAssignment'), false, 'no second release write');
  });

  await test('completeAfterReturn: an open STARTED trip closes nothing', async () => {
    const { svc, writes } = build({
      carAssignment: {
        id: ASSIGN,
        releasedAt: null,
        driverBackAtOfficeAt: new Date('2026-12-10T08:03:00Z'),
        vehicleId: 'v-1',
        driverId: 'd-1',
        trip: { status: 'STARTED', endMileage: null },
      },
    });
    await svc.completeAfterReturn(REQUEST);
    assert.deepStrictEqual(writes, [], 'no mileage — no close and no release');
  });

  await test('completeAfterReturn: an already closed request is not touched', async () => {
    const { svc, writes } = build({ status: 'COMPLETED' });
    await svc.completeAfterReturn(REQUEST);
    assert.deepStrictEqual(writes, []);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error('  - ' + f));
    process.exit(1);
  }
}

void main();
