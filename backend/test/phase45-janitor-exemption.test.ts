/**
 * Plan §15 Phase 4–5 H5 — janitor exemption for WAITING_HANDOVER and WAITING_REPLACEMENT.
 *
 * releaseExpired() and expireStaleRequests() must leave a waiting handover /
 * replacement row untouched; those are Administration decisions, not janitor
 * close-outs. Mock Prisma, real TripRemindersService. No DB, no HTTP.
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

const endedAgo = (mins: number) => new Date(Date.now() - mins * 60 * 1000);

function assignmentRow(over: Record<string, unknown> = {}) {
  return {
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1',
    releasedAt: null,
    driverNotedAt: null, driverArrivedAt: null, driverBackAtOfficeAt: null,
    startOdoKm: null, startOdoAt: null, endOdoAt: null, estimatedReturnAt: null,
    trip: { status: 'NOT_STARTED' },
    activeLeg: { status: 'ASSIGNED' },
    vehicle: { vehicleNo: 'V1' },
    driver: { name: 'Driver 1' },
    request: {
      docNumber: 'CAR-H5-0001', requesterId: 'u-req',
      carRequest: { endDate: endedAgo(180), sharedTripId: null },
    },
    ...over,
  };
}

function releaseHarness(rows: any[]) {
  const ops: Array<[string, any]> = [];
  const audits: any[] = [];
  let sweepWhere: any = null;
  const prisma: any = {
    carAssignment: {
      findMany: async ({ where }: any) => {
        if (where?.requestId?.not) return [];       // convoy peers
        if (where?.id?.not) return [];              // otherLiveHolders
        sweepWhere = where;
        return rows;
      },
      update: async (p: any) => { ops.push(['carAssignment.update', p.data]); return {}; },
    },
    vehicle: {
      update: async (p: any) => { ops.push(['vehicle.update', p.data]); return {}; },
      findMany: async () => [],
    },
    driver: {
      update: async (p: any) => { ops.push(['driver.update', p.data]); return {}; },
      findMany: async () => [],
    },
    carRequest: {
      update: async (p: any) => { ops.push(['carRequest.update', p.data]); return {}; },
      findMany: async () => [],
    },
    requestDocument: { update: async (p: any) => { ops.push(['requestDocument.update', p.data]); return {}; } },
    auditLog: {
      create: async (p: any) => { ops.push(['auditLog.create', p.data]); audits.push(p.data); return {}; },
      findFirst: async () => null,
    },
    notification: { create: async (p: any) => { ops.push(['notification.create', p.data]); return {}; } },
    $transaction: async (list: any[]) => { for (const op of list) await op; },
    $queryRawUnsafe: async () => [{ ok: 1 }],
  };
  const svc: any = new TripRemindersService(
    prisma,
    { notify: async () => ({}), notifyMany: async () => ({}) } as any,
    { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
    { usersWithPermissions: async () => [] } as any,
  );
  return { svc, ops, audits, sweepWhere: () => sweepWhere };
}

function expireHarness(rows: any[]) {
  const ops: Array<[string, any]> = [];
  const prisma: any = {
    requestDocument: {
      findMany: async () => rows,
      update: async (p: any) => { ops.push(['requestDocument.update', p]); return {}; },
    },
    carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p]); return {}; } },
    // no live assignment for the APPROVED rows — only the H5 guard protects them
    carAssignment: { findFirst: async () => null },
    auditLog: { create: async (p: any) => { ops.push(['auditLog.create', p.data]); return {}; } },
    notification: { create: async (p: any) => { ops.push(['notification.create', p.data]); return {}; } },
    $transaction: async (list: any[]) => { for (const op of list) await op; },
    $queryRawUnsafe: async () => [{ ok: 1 }],
  };
  const svc: any = new TripRemindersService(
    prisma,
    { notify: async () => ({}), notifyMany: async () => ({}) } as any,
    { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
    { usersWithPermissions: async () => [] } as any,
  );
  return { svc, ops };
}

async function main() {
  await test('releaseExpired(): WAITING_HANDOVER trip is not released, completed, audited or notified', async () => {
    const h = releaseHarness([
      assignmentRow({
        id: 'a-wh', requestId: 'r-wh',
        driverNotedAt: endedAgo(200), driverArrivedAt: endedAgo(190),
        trip: { status: 'WAITING_HANDOVER' }, activeLeg: { status: 'WAITING_HANDOVER' },
      }),
    ]);
    await h.svc.releaseExpired();
    assert.strictEqual(h.ops.length, 0, `no writes for WAITING_HANDOVER (got ${JSON.stringify(h.ops)})`);
    assert.ok(h.sweepWhere(), 'releaseExpired ran its sweep query');
  });

  await test('releaseExpired(): WAITING_REPLACEMENT active leg is skipped even when trip mirror is null/NOT_STARTED', async () => {
    const h = releaseHarness([
      assignmentRow({
        id: 'a-wr', requestId: 'r-wr',
        driverNotedAt: endedAgo(200), driverArrivedAt: endedAgo(190),
        trip: { status: 'NOT_STARTED' }, activeLeg: { status: 'WAITING_REPLACEMENT' },
      }),
    ]);
    await h.svc.releaseExpired();
    assert.strictEqual(h.ops.length, 0, `no writes for WAITING_REPLACEMENT leg (got ${JSON.stringify(h.ops)})`);
  });

  await test('releaseExpired(): normal NOT_STARTED/no-evidence row is still released (guard is not over-broad)', async () => {
    const h = releaseHarness([
      assignmentRow({ id: 'a-normal', requestId: 'r-normal', trip: { status: 'NOT_STARTED' }, activeLeg: { status: 'ASSIGNED' } }),
    ]);
    await h.svc.releaseExpired();
    assert.ok(h.ops.some((o) => o[0] === 'carAssignment.update' && o[1].releasedAt instanceof Date), 'normal row gets releasedAt');
    assert.ok(h.ops.some((o) => o[0] === 'requestDocument.update'), 'normal row document is updated');
  });

  await test('expireStaleRequests(): WAITING_HANDOVER and WAITING_REPLACEMENT requests are not cancelled', async () => {
    const rows = [
      {
        id: 'r-wh', docNumber: 'CAR-H5-WH', status: 'APPROVED', requesterId: 'u1',
        carRequest: { assignment: { trip: { status: 'WAITING_HANDOVER' }, activeLeg: { status: 'WAITING_HANDOVER' } } },
      },
      {
        id: 'r-wr', docNumber: 'CAR-H5-WR', status: 'APPROVED', requesterId: 'u2',
        carRequest: { assignment: { trip: { status: 'WAITING_REPLACEMENT' }, activeLeg: { status: 'DEPARTED' } } },
      },
      {
        id: 'r-control', docNumber: 'CAR-H5-OK', status: 'APPROVED', requesterId: 'u3',
        carRequest: { assignment: null },
      },
    ];
    const h = expireHarness(rows);
    await h.svc.expireStaleRequests();
    const cancelled = h.ops
      .filter((o) => o[0] === 'requestDocument.update' && o[1].data.status === 'CANCELLED')
      .map((o) => o[1].where.id);
    assert.deepStrictEqual(cancelled, ['r-control'], 'only the control request is expired');
    const auditRecords = h.ops.filter((o) => o[0] === 'auditLog.create').map((o) => o[1].recordId);
    assert.deepStrictEqual(auditRecords, ['r-control'], 'no expiry audit for waiting requests');
    const notified = h.ops.filter((o) => o[0] === 'notification.create').map((o) => o[1].requestId);
    assert.deepStrictEqual(notified, ['r-control'], 'no expiry notice for waiting requests');
  });

  console.log(`\nphase45-janitor-exemption: ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error('FAIL:', f);
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
