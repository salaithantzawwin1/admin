/**
 * Stalled odometer capture — an armed READY that never completes holds the car
 * (audit P1-1 made it departure evidence), and the driver's one 15-minute nudge
 * can be missed. Administration is told once, then at most every 12 h, so the
 * booking cannot sit silent and reserved for days. Nothing is auto-released:
 * a car that is probably on the road must never be handed to the next request.
 *
 * Mock Prisma + stub notifications/permissions, REAL
 * TripRemindersService.escalateStalledCapture.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/kilo-stall.test.ts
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

const { TripRemindersService } = require('../src/cars/trip-reminders.service');

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'a-1',
    requestId: 'r-1',
    pendingOdoAt: new Date(Date.now() - 90 * 60_000),
    driver: { name: 'Aung Aung' },
    vehicle: { vehicleNo: '1A-1234' },
    request: { docNumber: 'CAR-202612-0007', status: 'IN_PROGRESS' },
    ...over,
  };
}

function build(rows: any[], opts: { admins?: string[] } = {}) {
  const world: any = { queries: [], audits: [], bells: [], admins: opts.admins ?? ['admin-1'] };
  const prisma: any = {
    carAssignment: {
      findMany: async (args: any) => {
        world.queries.push(args);
        return rows;
      },
    },
    auditLog: {
      findFirst: async ({ where }: any) =>
        world.audits.some(
          (a: any) =>
            a.action === where.action &&
            a.recordId === where.recordId &&
            a.createdAt >= where.createdAt.gte,
        )
          ? { id: 'seen' }
          : null,
      create: async ({ data }: any) => {
        world.audits.push({ ...data, createdAt: new Date() });
        return { id: 'audit-' + world.audits.length };
      },
    },
  };
  const notifications: any = {
    notifyMany: async (ids: string[], payload: any) => void world.bells.push({ ids, payload }),
  };
  const permissions: any = { usersWithPermissions: async () => world.admins };
  const svc: any = new TripRemindersService(prisma, notifications, { sendRaw: async () => true }, permissions);
  return { svc, world };
}

async function main() {
  console.log('\nstalled odometer capture');

  await test('a Ready capture with no photo/number for 60+ min alerts Administration', async () => {
    const h = build([row()]);
    const n = await h.svc.escalateStalledCapture();
    assert.strictEqual(n, 1);
    assert.strictEqual(h.world.bells.length, 1);
    const bell = h.world.bells[0];
    assert.deepStrictEqual(bell.ids, ['admin-1'], 'whoever can assign cars');
    assert.match(bell.payload.title, /Odometer not captured/);
    assert.match(bell.payload.title, /CAR-202612-0007/, 'the bell names the request');
    assert.match(bell.payload.body, /Ready/);
    assert.match(bell.payload.body, /still reserved|reserved/, 'it says the car is still held');
    assert.strictEqual(bell.payload.link, '/requests/r-1');
    assert.strictEqual(h.world.audits.length, 1, 'the 12h throttle marker is written');
    assert.strictEqual(h.world.audits[0].action, 'CAR_CAPTURE_STALLED');
  });

  await test('the same request is not escalated again inside 12 h', async () => {
    const h = build([row()]);
    assert.strictEqual(await h.svc.escalateStalledCapture(), 1);
    assert.strictEqual(await h.svc.escalateStalledCapture(), 0);
    assert.strictEqual(h.world.bells.length, 1);
  });

  await test('only an armed READY (never BACK) and only for a live capture ride', async () => {
    const h = build([]);
    await h.svc.escalateStalledCapture();
    const w = h.world.queries[0].where;
    assert.strictEqual(w.releasedAt, null);
    assert.strictEqual(w.pendingOdoStage, 'READY');
    assert.strictEqual(w.driverArrivedAt, null, 'a stamped arrival is not a stall');
    assert.strictEqual(w.driverBackAtOfficeAt, null);
    assert.strictEqual(w.endOdoAt, null);
    const waited = Date.now() - new Date(w.pendingOdoAt.lte).getTime();
    assert.ok(waited >= 59.5 * 60_000 && waited <= 61 * 60_000, 'the threshold is about an hour');
  });

  await test('a completed or cancelled request is skipped even if the row is armed', async () => {
    const h = build([
      row({ request: { docNumber: 'CAR-1', status: 'COMPLETED' } }),
      row({ id: 'a-2', requestId: 'r-2', request: { docNumber: 'CAR-2', status: 'CANCELLED' } }),
    ]);
    assert.strictEqual(await h.svc.escalateStalledCapture(), 0);
    assert.strictEqual(h.world.bells.length, 0);
  });

  await test('no Administration holder means nothing is written and the next tick retries', async () => {
    const h = build([row()], { admins: [] });
    assert.strictEqual(await h.svc.escalateStalledCapture(), 0);
    assert.strictEqual(h.world.audits.length, 0, 'no throttle marker without a bell');
    h.world.admins = ['admin-2'];
    assert.strictEqual(await h.svc.escalateStalledCapture(), 1);
  });

  await test('a lookup failure is swallowed (the scheduler must keep running)', async () => {
    const h = build([]);
    h.svc.prisma.carAssignment.findMany = async () => {
      throw new Error('db down');
    };
    assert.strictEqual(await h.svc.escalateStalledCapture(), 0);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
