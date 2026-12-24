/**
 * Shared-trip b2b two-tap confirm with endOdoKm already present — combinedBackAtOffice
 * must close the trip mirrors from the reading, free the car/driver, complete every
 * member request, repaint each tracked assignment card and resolve existing clean
 * cards/pending without sending unsolicited cards.
 *
 * Runs the REAL TelegramService.combinedBackAtOffice + real syncTripMirror.
 * Run: node -r ts-node/register/transpile-only test/shared-b2b-confirm.test.ts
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

process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-b2b-confirm-' + process.pid;

const { TelegramService } = require('../src/telegram/telegram.service');

const GROUP = '11111111-1111-4111-8111-111111111111';

function project(value: any, select: any): any {
  if (value == null || !select || select === true) return value;
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) {
    const rule = select[key];
    if (!rule) continue;
    if (rule === true) out[key] = value[key];
    else if (rule && typeof rule === 'object' && rule.select) out[key] = project(value[key], rule.select);
    else out[key] = value[key];
  }
  return out;
}

type MemberSeed = {
  endOdoKm?: number | null;
  startOdoKm?: number | null;
  trip?: { status: string; startMileage: number | null; endMileage: number | null } | null;
};

function build(members: Record<string, MemberSeed>, opts: { vehicleMileage?: number } = {}) {
  const rows = new Map<string, any>();
  const docs = new Map<string, any>();
  const trips = new Map<string, any>();
  const stamps: Array<{ id: string; patch: any; action: string }> = [];
  const completed: string[] = [];
  const freed: string[] = [];
  const edits: string[] = [];
  const syncs: Array<{ id: string; stage: string; km: number | undefined; opts: any }> = [];
  const asks: Array<{ id: string; stage: string }> = [];
  const repaints: string[] = [];
  const audits: any[] = [];
  const mileageUpdates: Array<{ id: string; data: any }> = [];
  const vehicle = { id: 'v1', vehicleNo: 'YGN-1234', currentMileage: opts.vehicleMileage ?? 1500 };
  let n = 0;
  for (const [id, seed] of Object.entries(members)) {
    n++;
    const requestId = `r${id}`;
    const doc = {
      id: requestId,
      docNumber: `CAR-202612-00${n}`,
      status: 'IN_PROGRESS',
      requesterId: 'rq',
      requester: { fullName: 'Requester', employee: null, telegramChatId: null },
    };
    docs.set(requestId, doc);
    rows.set(id, {
      id,
      requestId,
      driverId: 'd1',
      vehicleId: 'v1',
      assignedById: 'u1',
      telegramMessageId: String(100 + n),
      driverNotedAt: null,
      driverArrivedAt: new Date('2026-12-24T01:00:00Z'),
      driverBackAtOfficeAt: null,
      startOdoKm: seed.startOdoKm === undefined ? 1000 : seed.startOdoKm,
      startOdoPhoto: 's.jpg',
      startOdoAt: new Date('2026-12-24T00:50:00Z'),
      endOdoKm: seed.endOdoKm === undefined ? 2000 : seed.endOdoKm,
      endOdoPhoto: 'e.jpg',
      endOdoAt: seed.endOdoKm === null ? null : new Date('2026-12-24T03:00:00Z'),
      pendingOdoStage: null,
      pendingOdoPhoto: null,
      pendingOdoFileId: null,
      pendingOdoKm: null,
      pendingOdoAt: null,
      driver: { id: 'd1', name: 'U Kyaw', telegramChatId: '4242' },
      vehicle,
      carRequest: { sharedTripId: GROUP },
      request: doc,
    });
    if (seed.trip !== undefined) {
      if (seed.trip) trips.set(id, { assignmentId: id, ...seed.trip });
    } else {
      trips.set(id, { assignmentId: id, status: 'STARTED', startMileage: seed.startOdoKm === undefined ? 1000 : seed.startOdoKm, endMileage: null });
    }
  }

  const prisma: any = {
    carAssignment: {
      findUnique: async ({ where, select }: any) => {
        const row = rows.get(where.id);
        if (!row) return null;
        const out = { ...row, trip: trips.get(row.id) ?? null };
        return select ? project(out, select) : out;
      },
      update: async ({ where, data }: any) => {
        const row = rows.get(where.id);
        Object.assign(row, data);
        return { ...row, trip: trips.get(row.id) ?? null };
      },
    },
    requestDocument: {
      findMany: async ({ where }: any) => {
        const group = where?.carRequest?.sharedTripId;
        if (!group) return [];
        return [...rows.values()]
          .filter((r) => r.carRequest?.sharedTripId === group && docs.get(r.requestId)?.status === 'IN_PROGRESS')
          .sort((a, b) => String(docs.get(a.requestId)?.docNumber).localeCompare(String(docs.get(b.requestId)?.docNumber)))
          .map((r) => ({ carAssignment: { id: r.id } }));
      },
    },
    carTrip: {
      findUnique: async ({ where }: any) => trips.get(where.assignmentId) ?? null,
      upsert: async ({ where, create, update }: any) => {
        const cur = trips.get(where.assignmentId);
        if (cur) Object.assign(cur, update);
        else trips.set(where.assignmentId, { assignmentId: where.assignmentId, ...create });
        return trips.get(where.assignmentId);
      },
    },
    vehicle: {
      update: async ({ where, data }: any) => {
        mileageUpdates.push({ id: where.id, data });
        if (where.id === vehicle.id) Object.assign(vehicle, data);
        return {};
      },
    },
  };

  const svc: any = new TelegramService(
    prisma,
    { log: async (e: any) => audits.push(e) } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  svc.applyAckStage = async (id: string, patch: any, action: string) => {
    stamps.push({ id, patch, action });
    const row = rows.get(id);
    Object.assign(row, patch);
    return { ...row, trip: trips.get(id) ?? null };
  };
  svc.editStageMessage = async (updated: any) => {
    edits.push(updated.id);
  };
  svc.completeAfterReturn = async (requestId: string) => {
    completed.push(requestId);
    const doc = docs.get(requestId);
    if (doc) doc.status = 'COMPLETED';
  };
  svc.freeVehicle = async (id: string) => {
    freed.push(id);
  };
  svc.syncLegCardsAfterCapture = async (id: string, stage: string, km: number | undefined, opts2: any) => {
    syncs.push({ id, stage, km, opts: opts2 });
  };
  svc.repaintDriverCards = async (id: string) => {
    repaints.push(id);
  };
  svc.askVehicleConfirm = async (id: string, stage: string) => {
    asks.push({ id, stage });
  };

  return { svc, rows, docs, trips, vehicle, stamps, completed, freed, edits, syncs, asks, repaints, audits, mileageUpdates };
}

(async () => {
  console.log('\nshared b2b confirm');

  await test('confirm with pre-entered endOdoKm closes STARTED trip mirrors, frees car/driver and completes all three requests', async () => {
    const h = build({
      A: { endOdoKm: 2000, startOdoKm: 1000 },
      B: { endOdoKm: 2000, startOdoKm: 1000 },
      C: { endOdoKm: 2000, startOdoKm: 1000 },
    });
    const results = await h.svc.combinedBackAtOffice('A', { username: 'driver' });
    assert.deepStrictEqual(results.map((r: any) => r.requestId), ['rA', 'rB', 'rC']);
    assert.ok(results.every((r: any) => r.done), 'all three results done');
    for (const id of ['A', 'B', 'C']) {
      const trip = h.trips.get(id);
      assert.strictEqual(trip.status, 'COMPLETED', `${id} trip mirror COMPLETED`);
      assert.strictEqual(trip.endMileage, 2000, `${id} trip mirror endMileage`);
    }
    assert.deepStrictEqual(h.stamps.map((s) => s.id).sort(), ['A', 'B', 'C']);
    assert.ok(h.stamps.every((s) => s.action === 'returned' && s.patch.driverBackAtOfficeAt instanceof Date));
    assert.deepStrictEqual(h.completed, ['rA', 'rB', 'rC']);
    assert.deepStrictEqual(h.freed, ['A'], 'vehicle/driver freed once');
    assert.ok(h.mileageUpdates.some((m) => m.id === 'v1' && m.data.currentMileage === 2000), 'fleet mileage updated to reading');
    assert.deepStrictEqual(h.edits.sort(), ['A', 'B', 'C'], 'every tracked assignment card repainted');
    assert.deepStrictEqual(h.syncs.map((s) => s.id).sort(), ['A', 'B', 'C'], 'existing clean cards/pending synced for every member');
    assert.ok(h.syncs.every((s) => s.stage === 'BACK' && s.km === 2000 && s.opts?.requireExistingCard === true));
    assert.deepStrictEqual(h.asks, [{ id: 'A', stage: 'BACK' }], 'no duplicate capture asked when return reading exists');
    assert.strictEqual(h.audits.filter((a) => a.action === 'DRIVER_RETURNED' && a.newValue?.combinedBack).length, 3);
  });

  await test('siblings missing endOdoKm get the confirmed return reading copied before their trip mirrors close', async () => {
    const h = build({
      A: { endOdoKm: 2000, startOdoKm: 1000 },
      B: { endOdoKm: null, startOdoKm: 1000 },
      C: { endOdoKm: null, startOdoKm: 1000 },
    });
    await h.svc.combinedBackAtOffice('A', { username: 'driver' });
    for (const id of ['A', 'B', 'C']) {
      assert.strictEqual(h.rows.get(id).endOdoKm, 2000, `${id} endOdoKm copied`);
      assert.strictEqual(h.rows.get(id).endOdoPhoto, 'e.jpg', `${id} endOdoPhoto copied`);
      assert.strictEqual(h.trips.get(id).status, 'COMPLETED', `${id} trip closed`);
      assert.strictEqual(h.trips.get(id).endMileage, 2000);
    }
    assert.deepStrictEqual(h.freed, ['A']);
    assert.deepStrictEqual(h.completed, ['rA', 'rB', 'rC']);
    assert.deepStrictEqual(h.syncs.map((s) => s.id).sort(), ['A', 'B', 'C']);
    assert.ok(h.syncs.every((s) => s.km === 2000));
  });

  await test('a truly open sibling trip (no start/end mileage to close) still keeps car/driver reserved', async () => {
    const h = build({
      A: { endOdoKm: 2000, startOdoKm: 1000 },
      B: { endOdoKm: 2000, startOdoKm: null, trip: { status: 'STARTED', startMileage: null, endMileage: null } },
      C: { endOdoKm: 2000, startOdoKm: 1000 },
    });
    await h.svc.combinedBackAtOffice('A', { username: 'driver' });
    assert.strictEqual(h.trips.get('B').status, 'STARTED', 'B trip stays open');
    assert.strictEqual(h.trips.get('B').endMileage, null);
    assert.strictEqual(h.trips.get('A').status, 'COMPLETED');
    assert.deepStrictEqual(h.freed, [], 'mileage guard keeps vehicle/driver reserved');
  });

  await test('admin combined-back with no return reading does not copy, update mileage or finalize clean cards', async () => {
    const h = build({
      A: { endOdoKm: null, startOdoKm: 1000, trip: null },
      B: { endOdoKm: null, startOdoKm: 1000, trip: null },
    });
    await h.svc.combinedBackAtOffice('A', { userId: 'u1', username: 'admin' });
    assert.strictEqual(h.rows.get('B').endOdoKm, null, 'no reading copied');
    assert.deepStrictEqual(h.syncs, [], 'no leg card finalized without a return reading');
    assert.deepStrictEqual(h.mileageUpdates, [], 'fleet mileage untouched');
    assert.deepStrictEqual(h.freed, ['A']);
    assert.deepStrictEqual(h.completed, ['rA', 'rB']);
    assert.deepStrictEqual(h.asks, [{ id: 'A', stage: 'BACK' }], 'return capture still requested');
  });

  console.log(`\n${failures.length ? `FAILED (${failures.length})` : `ALL CHECKS PASSED (${passed})`}`);
  if (failures.length) for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(2);
});
