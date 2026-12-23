/**
 * Late odometer after auto-close (CAR-202612-0081).
 *
 * The janitor closes a Noted-only trip COMPLETED at window end, then the driver's
 * READY/BACK odometer arrives. The readings must stamp the missing ack stages on
 * the assignment, while the request stays COMPLETED (never reopened, no duplicate
 * notifications/completion).
 *
 * Mock Prisma, REAL TelegramService.finishKiloGate.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/late-odometer.test.ts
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

const { TelegramService } = require('../src/telegram/telegram.service');

const ASG = 'asg-0081';
const REQ = 'req-0081';
const DRV = 'drv-1';

function build(opts: { docStatus?: string; row?: Record<string, any> } = {}) {
  const row: any = {
    id: ASG,
    requestId: REQ,
    driverId: DRV,
    driverNotedAt: new Date('2026-12-23T06:03:00.000Z'),
    driverArrivedAt: null,
    driverBackAtOfficeAt: null,
    releasedAt: new Date('2026-12-23T07:00:00.000Z'),
    startOdoKm: 180583,
    endOdoKm: 180590,
    ...opts.row,
  };
  const updates: any[] = [];
  const audits: any[] = [];
  const published: Array<{ topic: string; payload: any }> = [];
  const docUpdates: any[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async () => row,
      update: async (args: any) => {
        updates.push(args);
        Object.assign(row, args.data);
        return row;
      },
    },
    requestDocument: {
      findUnique: async () => ({ status: opts.docStatus ?? 'COMPLETED' }),
      update: async (args: any) => { docUpdates.push(args); return {}; },
    },
    carRequest: { update: async () => ({}) },
  };
  const svc: any = new TelegramService(
    prisma,
    { log: async (entry: any) => audits.push(entry) } as any,
    {} as any,
    { publish: (topic: string, payload: any) => published.push({ topic, payload }) } as any,
  );
  return { svc, row, updates, audits, published, docUpdates };
}

async function main() {
  console.log('late odometer after auto-close');

  await test('READY after auto-close stamps Ready on the assignment and keeps the request COMPLETED', async () => {
    const h = build();
    const ok = await h.svc.finishKiloGate(ASG, 'READY');
    assert.strictEqual(ok, true);
    assert.strictEqual(h.updates.length, 1);
    assert.ok(h.row.driverArrivedAt instanceof Date, 'Ready stamp lands');
    assert.strictEqual(h.row.driverBackAtOfficeAt, null, 'Back stays open');
    assert.ok(h.row.driverNotedAt, 'Noted stays');
    assert.strictEqual(h.docUpdates.length, 0, 'request status is not rewritten');
    const a = h.audits[0];
    assert.strictEqual(a.action, 'DRIVER_ARRIVED');
    assert.strictEqual(a.module, 'CARS');
    assert.strictEqual(a.recordId, REQ);
    assert.strictEqual(a.newValue.lateOdometer, true);
    assert.strictEqual(a.newValue.requestStatus, 'COMPLETED');
    assert.strictEqual(a.newValue.kiloGated, true);
    assert.strictEqual(a.newValue.startOdoKm, 180583);
    assert.ok(h.published.some((p) => p.topic === 'assignment.updated' && p.payload.requestId === REQ));
    assert.ok(h.published.some((p) => p.topic === 'request.updated' && p.payload.requestId === REQ));
  });

  await test('BACK after auto-close stamps Back (and back-fills Ready/Noted when absent), request stays COMPLETED', async () => {
    const h = build({ row: { driverNotedAt: null, driverArrivedAt: null } });
    const ok = await h.svc.finishKiloGate(ASG, 'BACK');
    assert.strictEqual(ok, true);
    assert.ok(h.row.driverBackAtOfficeAt instanceof Date, 'Back stamp lands');
    assert.ok(h.row.driverArrivedAt instanceof Date, 'Ready is back-filled');
    assert.ok(h.row.driverNotedAt instanceof Date, 'Noted is back-filled');
    assert.strictEqual(h.docUpdates.length, 0);
    const a = h.audits[0];
    assert.strictEqual(a.action, 'DRIVER_RETURNED');
    assert.strictEqual(a.newValue.lateOdometer, true);
    assert.strictEqual(a.newValue.requestStatus, 'COMPLETED');
    assert.strictEqual(a.newValue.endOdoKm, 180590);
  });

  await test('BACK after auto-close preserves a Ready stamp that already landed', async () => {
    const ready = new Date('2026-12-23T07:01:47.000Z');
    const h = build({ row: { driverArrivedAt: ready } });
    const ok = await h.svc.finishKiloGate(ASG, 'BACK');
    assert.strictEqual(ok, true);
    assert.strictEqual(h.row.driverArrivedAt.getTime(), ready.getTime(), 'Ready time untouched');
    assert.ok(h.row.driverBackAtOfficeAt instanceof Date);
    const patch = h.updates[0].data;
    assert.strictEqual(patch.driverArrivedAt, undefined, 'existing Ready is not overwritten');
  });

  await test('a repeated late stage is idempotent (no second write or audit)', async () => {
    const h = build({ row: { driverArrivedAt: new Date(), driverBackAtOfficeAt: new Date() } });
    assert.strictEqual(await h.svc.finishKiloGate(ASG, 'READY'), true);
    assert.strictEqual(await h.svc.finishKiloGate(ASG, 'BACK'), true);
    assert.strictEqual(h.updates.length, 0);
    assert.strictEqual(h.audits.length, 0);
  });

  await test('CANCELLED / REJECTED requests still refuse late odometer stages', async () => {
    for (const status of ['CANCELLED', 'REJECTED']) {
      const h = build({ docStatus: status });
      assert.strictEqual(await h.svc.finishKiloGate(ASG, 'READY'), false, `${status} READY refused`);
      assert.strictEqual(await h.svc.finishKiloGate(ASG, 'BACK'), false, `${status} BACK refused`);
      assert.strictEqual(h.updates.length, 0, `${status}: no stamps written`);
      assert.strictEqual(h.audits.length, 0, `${status}: no audit`);
    }
  });

  await test('READY after an already-stamped Back is not stamped later than the return', async () => {
    const h = build({ row: { driverBackAtOfficeAt: new Date(), driverArrivedAt: null } });
    assert.strictEqual(await h.svc.finishKiloGate(ASG, 'READY'), false);
    assert.strictEqual(h.updates.length, 0);
  });

  await test('frontend pins: released assignment stamps stay visible in Acknowledgements', () => {
    const feSrc = process.env.FE_SRC || path.join(__dirname, '../../frontend/src');
    const panel = fs.readFileSync(path.join(feSrc, 'components/CarPanel.tsx'), 'utf8');
    assert.ok(
      panel.includes('assignment?.driverNotedAt || assignment?.driverArrivedAt || assignment?.driverBackAtOfficeAt'),
      'release/auto-closed assignment block opens for recorded stamps',
    );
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
