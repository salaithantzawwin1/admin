/**
 * Shared-trip seat capacity — warning only (never blocks).
 *
 * Mock Prisma, REAL CarsService + controller metadata. No DB, no HTTP.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/shared-seat-capacity.test.ts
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

const { CarsService } = require('../src/cars/cars.service');
const { CarsController } = require('../src/cars/cars.controller');
const { PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');
const ACTOR = { userId: 'u-admin', username: 'admin' };
const now = Date.now();
const minsAgo = (m: number) => new Date(now - m * 60000);
const minsAhead = (m: number) => new Date(now + m * 60000);

function partnerDefaults(over: Record<string, any> = {}) {
  const base: any = {
    requestId: 'rA',
    vehicleId: 'v1',
    driverId: 'd1',
    sharedTripId: null,
    passengers: 3,
    destination: 'Destination A',
    startDate: minsAgo(180),
    endDate: minsAgo(90),
    request: { docNumber: 'CAR-A', status: 'IN_PROGRESS', requesterId: 'u-req-a' },
    assignment: {
      id: 'aA',
      releasedAt: null,
      driverBackAtOfficeAt: null,
      endOdoAt: null,
      driverNotedAt: minsAgo(170),
      driverArrivedAt: minsAgo(160),
      departedAt: minsAgo(150),
      startOdoKm: 341890,
      startOdoPhoto: 'start-photo.jpg',
      startOdoAt: minsAgo(161),
      pendingOdoStage: null,
      estimatedReturnAt: null,
      requesterDelayUntil: null,
    },
  };
  return {
    ...base,
    ...over,
    request: { ...base.request, ...(over.request || {}) },
    assignment: over.assignment === null ? null : { ...base.assignment, ...(over.assignment || {}) },
  };
}

/** Assign/join world: mock transaction with real shared-group filtering. */
function assignWorld(opts: Record<string, any> = {}) {
  const state: any = {
    upserts: [], stamps: [], audits: [], docUpdates: [], vehicleUpdates: [],
    driverUpdates: [], locks: [], txStarted: false,
  };
  const partner = opts.partner === undefined ? null : opts.partner;
  const legacyPartner = opts.legacyPartner === undefined ? null : opts.legacyPartner;
  const groupMembers: any[] = opts.groupMembers ?? [];
  const bDoc: any = {
    id: 'rB',
    docNumber: 'CAR-B',
    docType: 'CAR_REQUEST',
    status: opts.bStatus ?? 'APPROVED',
    requesterId: 'u-req-b',
    requester: { fullName: 'Requester B' },
    carRequest: {
      id: 'crB',
      requestId: 'rB',
      destination: 'Destination B',
      startDate: opts.bStart ?? minsAhead(10),
      endDate: opts.bEnd ?? minsAhead(120),
      passengers: opts.passengers ?? 2,
      driverRequired: true,
      vehicleTypeRequired: null,
      sharedTripId: null,
      assignment: null,
    },
  };
  const vehicle = {
    id: 'v1',
    vehicleNo: opts.vehicleNo ?? '4E2241',
    brandModel: 'Hiace',
    vehicleType: 'VAN',
    status: 'AVAILABLE',
    capacity: opts.capacity ?? 4,
    currentMileage: 341000,
  };
  const filterGroup = (args: any) => {
    const w = args?.where || {};
    return groupMembers
      .filter((m) => (m.sharedTripId ?? null) === w.sharedTripId)
      .filter((m) => !w.requestId?.not || m.requestId !== w.requestId.not)
      .filter((m) => {
        const allowed = w.request?.status?.in;
        if (!allowed) return true;
        const st = m.request?.status ?? m.status ?? 'APPROVED';
        return allowed.includes(st);
      })
      .map((m) => ({ passengers: m.passengers }));
  };
  const findCarRequestUnique = async (args: any) => {
    if (args?.where?.requestId === 'rA') return partner ?? legacyPartner;
    return null;
  };
  const findCarRequestMany = async (args: any) => {
    if (args?.where?.sharedTripId) return filterGroup(args);
    return [];
  };
  const updateCarRequest = async (args: any) => {
    state.stamps.push(args);
    const target = [partner, legacyPartner].find((x) => x && x.requestId === args?.where?.requestId);
    if (target) Object.assign(target, args.data ?? {});
    return {};
  };
  const tx: any = {
    carAssignment: {
      findMany: async () => [],
      findFirst: async () => null,
      upsert: async (args: any) => {
        state.upserts.push(args);
        return { id: 'aB', requestId: 'rB', vehicleId: 'v1', driverId: 'd1', ...args.create };
      },
      findUnique: async (args: any) => {
        const create = state.upserts[state.upserts.length - 1]?.create ?? {};
        return { id: args.where.id, ...create };
      },
    },
    carRequest: {
      findUnique: findCarRequestUnique,
      findFirst: async () => legacyPartner,
      findMany: findCarRequestMany,
      update: updateCarRequest,
      updateMany: async () => ({ count: 1 }),
    },
    requestDocument: { update: async (a: any) => { state.docUpdates.push(a); return {}; }, updateMany: async () => ({ count: 1 }) },
    vehicle: { update: async (a: any) => { state.vehicleUpdates.push(a); return {}; } },
    driver: { update: async (a: any) => { state.driverUpdates.push(a); return {}; } },
    ferryTrip: { findFirst: async () => null },
    carTrip: { upsert: async (args: any) => ({ id: 'tripB', ...args.create }) },
    tripChangeLog: { create: async () => ({ id: 'log1' }) },
    $queryRaw: async (_strings: any, id: any) => { state.locks.push(String(id)); return []; },
  };
  const prisma: any = {
    requestDocument: { findUnique: async (args: any) => (args?.where?.id === 'rB' ? bDoc : null), update: async () => ({}) },
    vehicle: { findUnique: async () => vehicle },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async () => ({ name: 'Driver A' }), update: async () => ({}) },
    carRequest: {
      findUnique: findCarRequestUnique,
      findFirst: async () => null,
      findMany: findCarRequestMany,
      update: updateCarRequest,
    },
    carAssignment: { findMany: async () => [], findFirst: async () => null },
    ferryTrip: { findFirst: async () => null },
    auditLog: { create: async () => ({}) },
    $transaction: async (fn: any) => { state.txStarted = true; return fn(tx); },
  };
  const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
  const notifications = {
    notify: async () => ({}),
    notifyMany: async () => [],
    driverTemplates: async () => DEFAULT_DRIVER_TEMPLATES,
  };
  const audit = { log: async (a: any) => { state.audits.push(a); return {}; } };
  const telegram = {
    sendAssignment: async () => true,
    repaintDriverCards: async () => undefined,
    sendLiveShareNotice: async () => true,
    sendRequesterEtaCard: async () => true,
    notifyDriverOfReassign: async () => undefined,
    forgetOdometer: () => undefined,
  };
  const events = { publish: () => undefined };
  const timetable = { fleetBufferMinutes: async () => 30 };
  const svc: any = new CarsService(prisma, {} as any, {} as any, notifications as any, audit as any, telegram as any, timetable as any, events as any);
  return { svc, state, bDoc };
}

async function rejects(fn: () => Promise<unknown>, re: RegExp): Promise<string> {
  let message = '';
  try { await fn(); } catch (e: any) { message = e?.message ?? String(e); }
  assert.match(message, re, `expected a refusal matching ${re}, got "${message}"`);
  return message;
}

function sharedCandidatesWorld() {
  const group = [
    { requestId: 'rA', passengers: 3, sharedTripId: 'g1', request: { status: 'IN_PROGRESS' } },
    { requestId: 'rC', passengers: 2, sharedTripId: 'g1', request: { status: 'APPROVED' } },
    { requestId: 'rOld', passengers: 9, sharedTripId: 'g1', request: { status: 'COMPLETED' } },
  ];
  const candidates = [
    {
      requestId: 'rA', destination: 'Taunggyi', vehicleId: 'v1', driverId: 'd1',
      startDate: minsAgo(60), endDate: minsAgo(10), sharedTripId: 'g1', passengers: 3,
      request: { docNumber: 'CAR-A' }, vehicle: { vehicleNo: '4E2241', capacity: 5 }, driver: { name: 'Driver A' },
      assignment: {
        driverNotedAt: minsAgo(55), driverArrivedAt: minsAgo(50), departedAt: minsAgo(45),
        startOdoKm: 341890, startOdoAt: minsAgo(51), pendingOdoStage: null,
        estimatedReturnAt: null, requesterDelayUntil: null,
      },
    },
    {
      requestId: 'rE', destination: 'Naypyidaw', vehicleId: 'v2', driverId: 'd2',
      startDate: minsAhead(20), endDate: minsAhead(90), sharedTripId: null, passengers: 2,
      request: { docNumber: 'CAR-E' }, vehicle: { vehicleNo: '2B-2222', capacity: 4 }, driver: { name: 'Driver E' },
      assignment: {
        driverNotedAt: minsAgo(5), driverArrivedAt: null, departedAt: null,
        startOdoKm: null, startOdoAt: null, pendingOdoStage: null,
        estimatedReturnAt: null, requesterDelayUntil: null,
      },
    },
  ];
  const docB: any = {
    id: 'rB', docNumber: 'CAR-B', docType: 'CAR_REQUEST', status: 'APPROVED',
    carRequest: {
      id: 'crB', requestId: 'rB', destination: 'Destination B',
      startDate: minsAhead(10), endDate: minsAhead(120), passengers: 2,
      driverRequired: true, vehicleId: null, sharedTripId: null,
    },
  };
  const prisma: any = {
    requestDocument: { findUnique: async () => docB },
    vehicle: {
      findUnique: async (args: any) => (
        args?.where?.id === 'v1'
          ? { vehicleNo: '4E2241', capacity: 5 }
          : args?.where?.id === 'v2' ? { vehicleNo: '2B-2222', capacity: 4 } : null
      ),
    },
    carRequest: {
      findUnique: async (args: any) => (
        args?.where?.requestId === 'rA' ? { passengers: 3, sharedTripId: 'g1' } : null
      ),
      findMany: async (args: any) => {
        const w = args?.where || {};
        if (w.sharedTripId) {
          return group
            .filter((m) => m.sharedTripId === w.sharedTripId)
            .filter((m) => !w.requestId?.not || m.requestId !== w.requestId.not)
            .filter((m) => !w.request?.status?.in || w.request.status.in.includes(m.request.status))
            .map((m) => ({ passengers: m.passengers }));
        }
        return candidates;
      },
    },
  };
  const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
  return { svc, candidates };
}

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
      create: async (args: any) => { newLeg = { id: 'leg2', seq: 2, ...args.data }; return newLeg; },
    },
    tripChangeLog: { create: async (args: any) => { changeLogs.push(args.data); return { id: 'log1' }; } },
    carTrip: { update: async () => ({}) },
    carExpense: { updateMany: async () => ({ count: 0 }) },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docNumber: 'CAR-202612-0100', docType: 'CAR_REQUEST', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          id: 'cr1', requestId: 'r1', sharedTripId: null, passengers: 5,
          startDate: new Date('2026-12-27T02:00:00Z'), endDate: new Date('2026-12-27T08:00:00Z'),
          destination: 'Site', pickupLocation: 'Office',
          vehicle: { vehicleNo: '2P2942', brandModel: 'Probox' },
          assignment: row,
        },
      }),
    },
    vehicle: { findUnique: async () => ({ id: 'v2', vehicleNo: 'SMALL', brandModel: 'Starex', status: 'AVAILABLE', capacity: 3 }) },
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
      retireDriverCard: async () => {}, sendHandoverRequest: async () => {},
    } as any,
    {} as any, { publish: () => undefined } as any,
  );
  return { svc, audits, changeLogs };
}

function buildAdminEditWorld() {
  const updates: any[] = [];
  const audits: any[] = [];
  const assignment: any = {
    id: 'a1', vehicleId: 'v1', releasedAt: null, telegramMessageId: null,
    tripInstruction: null, driverNotedAt: null, driverArrivedAt: null,
    departedAt: null, driverBackAtOfficeAt: null,
  };
  const tx: any = {
    carRequest: { update: async (args: any) => { updates.push(['carRequest', args]); return {}; } },
    requestDocument: { update: async () => ({}) },
    carAssignment: { update: async (args: any) => { updates.push(['carAssignment', args]); return {}; } },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async () => ({
        id: 'r1', docType: 'CAR_REQUEST', docNumber: 'CAR-1', status: 'IN_PROGRESS', requesterId: 'u1',
        carRequest: {
          requestId: 'r1', destination: 'Site', purpose: 'Work', passengers: 2,
          driverRequired: true, vehicleId: 'v1', sharedTripId: 'g1',
          startDate: minsAhead(10), endDate: minsAhead(120), assignment,
        },
      }),
    },
    carRequest: {
      findMany: async (args: any) => {
        assert.strictEqual(args?.where?.sharedTripId, 'g1');
        return [{ passengers: 3 }];
      },
    },
    vehicle: {
      findUnique: async () => ({ vehicleNo: '4E2241', capacity: 4 }),
    },
    $transaction: async (fn: any) => fn(tx),
  };
  const notifications = { notify: async () => ({}) };
  const audit = { log: async (entry: any) => { audits.push(entry); } };
  const telegram = { sendAssignment: async () => {}, sendTripChangeNotice: async () => {} };
  const svc: any = new CarsService(prisma, {} as any, {} as any, notifications as any, audit as any, telegram as any, {} as any, { publish: () => undefined } as any);
  return { svc, audits, updates };
}

async function main() {
  console.log('\nshared-trip seat capacity (warning only)');

  await test('single request over capacity still warns and succeeds', async () => {
    const { svc, state } = assignWorld({ passengers: 5, capacity: 4 });
    const res = await svc.assign('rB', { vehicleId: 'v1' }, ACTOR);
    assert.strictEqual(res.warnings.length, 1);
    assert.strictEqual(res.warnings[0], "5 passengers exceed 4E2241's capacity of 4");
    assert.strictEqual(state.docUpdates[0].data.status, 'IN_PROGRESS', 'assignment still succeeds');
    const audit = state.audits.find((a: any) => a.action === 'CAR_ASSIGNED');
    assert.deepStrictEqual(audit.newValue.warnings, res.warnings, 'audit carries the warning');
  });

  await test('plain shared join 2 + 3 passengers into a 4-seat car warns once and succeeds', async () => {
    const partner = partnerDefaults({ sharedTripId: null, passengers: 3 });
    const { svc, state } = assignWorld({ passengers: 2, capacity: 4, legacyPartner: partner, groupMembers: [partner] });
    const res = await svc.assign('rB', { vehicleId: 'v1', driverId: 'd1', share: true }, ACTOR);
    assert.deepStrictEqual(res.warnings, ["Shared trip: 5 passengers exceed 4E2241's capacity of 4 (over by 1)"]);
    assert.strictEqual(state.docUpdates[0].data.status, 'IN_PROGRESS');
    assert.strictEqual(state.stamps.some((s: any) => s.where.requestId === 'rB' && s.data.status === 'IN_PROGRESS'), true);
    const audit = state.audits.find((a: any) => a.action === 'CAR_ASSIGNED');
    assert.deepStrictEqual(audit.newValue.warnings, res.warnings);
  });

  await test('shared join exactly at capacity returns no warning', async () => {
    const partner = partnerDefaults({ sharedTripId: null, passengers: 2 });
    const { svc, state } = assignWorld({ passengers: 2, capacity: 4, legacyPartner: partner, groupMembers: [partner] });
    const res = await svc.assign('rB', { vehicleId: 'v1', driverId: 'd1', share: true }, ACTOR);
    assert.deepStrictEqual(res.warnings, []);
    const audit = state.audits.find((a: any) => a.action === 'CAR_ASSIGNED');
    assert.strictEqual(audit.newValue.warnings, undefined);
    assert.strictEqual(state.docUpdates[0].data.status, 'IN_PROGRESS');
  });

  await test('live share sums every active shared member and ignores inactive members', async () => {
    const partner = partnerDefaults({ sharedTripId: 'g1', passengers: 3 });
    const members = [
      partner,
      { requestId: 'rC', passengers: 2, sharedTripId: 'g1', request: { status: 'APPROVED' } },
      { requestId: 'rOld', passengers: 10, sharedTripId: 'g1', request: { status: 'COMPLETED' } },
      { requestId: 'rCancel', passengers: 2, sharedTripId: 'g1', request: { status: 'CANCELLED' } },
    ];
    const { svc, state } = assignWorld({ passengers: 2, capacity: 6, partner, groupMembers: members });
    const res = await svc.assign('rB', {
      vehicleId: 'v1', driverId: 'd1', share: true, shareWithRequestId: 'rA', routeConfirmed: true,
    }, ACTOR);
    assert.deepStrictEqual(res.warnings, ["Shared trip: 7 passengers exceed 4E2241's capacity of 6 (over by 1)"]);
    const audit = state.audits.find((a: any) => a.action === 'CAR_ASSIGNED');
    assert.deepStrictEqual(audit.newValue.warnings, res.warnings);
  });

  await test('plain share (share=true) resolves the overlapping partner; no partner still errors', async () => {
    const partner = partnerDefaults({ sharedTripId: 'g1', passengers: 2 });
    const members = [
      partner,
      { requestId: 'rOld', passengers: 12, sharedTripId: 'g1', request: { status: 'COMPLETED' } },
    ];
    const { svc, state } = assignWorld({ passengers: 2, capacity: 4, legacyPartner: partner, groupMembers: members });
    const res = await svc.assign('rB', { vehicleId: 'v1', driverId: 'd1', share: true }, ACTOR);
    assert.deepStrictEqual(res.warnings, [], 'completed member is excluded and exact capacity does not warn');
    assert.strictEqual(state.docUpdates[0].data.status, 'IN_PROGRESS');

    const noPartner = assignWorld({ legacyPartner: null });
    await rejects(
      () => noPartner.svc.assign('rB', { vehicleId: 'v1', driverId: 'd1', share: true }, ACTOR),
      /must join an overlapping booking/i,
    );
  });

  await test('shareCandidates and seat-preview return the shared load/capacity/warning', async () => {
    const { svc } = sharedCandidatesWorld();
    const candidates = await svc.shareCandidates('rB');
    assert.strictEqual(candidates.length, 2);
    const a = candidates.find((c: any) => c.requestId === 'rA');
    assert.strictEqual(a.passengers, 3);
    assert.strictEqual(a.vehicleCapacity, 5);
    assert.strictEqual(a.sharedGroupPassengers, 5, 'partner + other active member');
    assert.strictEqual(a.totalPassengersWithThisRequest, 7);
    assert.strictEqual(a.overBy, 2);
    assert.strictEqual(a.warning, "Shared trip: 7 passengers exceed 4E2241's capacity of 5 (over by 2)");
    const e = candidates.find((c: any) => c.requestId === 'rE');
    assert.strictEqual(e.totalPassengersWithThisRequest, 4);
    assert.strictEqual(e.warning, null);

    const preview = await svc.seatPreview('rB', { vehicleId: 'v1', shareWithRequestId: 'rA' });
    assert.strictEqual(preview.totalPassengers, 7);
    assert.strictEqual(preview.capacity, 5);
    assert.strictEqual(preview.overBy, 2);
    assert.strictEqual(preview.warning, "Shared trip: 7 passengers exceed 4E2241's capacity of 5 (over by 2)");
    assert.strictEqual(await svc.seatPreview('rB', {}), null, 'no vehicle returns null');
  });

  await test('changeImpact includes seatCapacity for a smaller target vehicle', async () => {
    const prisma: any = {
      requestDocument: {
        findUnique: async () => ({
          id: 'r1', docNumber: 'CAR-202612-0100', docType: 'CAR_REQUEST', status: 'IN_PROGRESS',
          carRequest: {
            id: 'cr1', requestId: 'r1', sharedTripId: null, passengers: 5,
            startDate: new Date('2026-12-27T02:00:00Z'), endDate: new Date('2026-12-27T08:00:00Z'),
            destination: 'Site', vehicleId: 'v1', driverId: 'd1',
            vehicle: { vehicleNo: 'BIG' }, driver: { name: 'Driver One' },
            assignment: { id: 'a1', releasedAt: null, trip: null },
          },
        }),
      },
      vehicle: { findUnique: async () => ({ vehicleNo: 'SMALL', capacity: 4 }) },
      carRequest: { findMany: async () => [] },
    };
    const svc: any = new CarsService(prisma, {} as any, {} as any, {} as any, {} as any, {} as any);
    svc.driverClash = async () => null;
    const impact = await svc.changeImpact('r1', { vehicleId: 'v2', driverId: 'd1' });
    assert.strictEqual(impact.seatCapacity.totalPassengers, 5);
    assert.strictEqual(impact.seatCapacity.capacity, 4);
    assert.strictEqual(impact.seatCapacity.overBy, 1);
    assert.strictEqual(impact.seatCapacity.warning, "5 passengers exceed SMALL's capacity of 4");
  });

  await test('reassign to a smaller car returns the warning and writes it to CAR_REASSIGNED audit', async () => {
    process.env.CAR_LEG_MODEL = '1';
    try {
      const { svc, audits } = buildReassignMock();
      const res = await svc.reassign('r1', { vehicleId: 'v2', driverId: 'd2', reason: 'Use available car' }, ACTOR);
      assert.deepStrictEqual(res.warnings, ["5 passengers exceed SMALL's capacity of 3"]);
      const audit = audits.find((a: any) => a.action === 'CAR_REASSIGNED');
      assert.deepStrictEqual(audit.newValue.warnings, res.warnings);
      assert.strictEqual(audit.newValue.reason, 'Use available car');
    } finally {
      delete process.env.CAR_LEG_MODEL;
    }
  });

  await test('admin-edit passenger change recomputes the shared-trip warning in response and audit', async () => {
    const { svc, audits, updates } = buildAdminEditWorld();
    const res = await svc.adminEditCarRequest('r1', { passengers: 3 }, ACTOR);
    assert.strictEqual(res.changed, 1);
    assert.deepStrictEqual(res.warnings, ["Shared trip: 6 passengers exceed 4E2241's capacity of 4 (over by 2)"]);
    assert.strictEqual(updates[0][0], 'carRequest');
    assert.strictEqual(updates[0][1].data.passengers, 3);
    const audit = audits.find((a: any) => a.action === 'CAR_REQUEST_ADMIN_EDITED');
    assert.deepStrictEqual(audit.newValue.warnings, res.warnings);
  });

  await test('seat-preview route is guarded by cars.assign; CarPanel renders warnings without blocking', () => {
    assert.deepStrictEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, CarsController.prototype.seatPreview),
      [PERMISSIONS.CARS_ASSIGN],
    );
    const src = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/CarPanel.tsx'), 'utf8');
    assert.ok(src.includes('/seat-preview?'), 'preview endpoint wired');
    assert.ok(src.includes('liveShareCandidate.warning'), 'live candidate group warning wired');
    assert.ok(src.includes('reassignImpact?.seatCapacity?.warning'), 'reassign preview warning wired');
    assert.ok(src.includes('assignWithWarning'), 'server warning shown after assignment');
    assert.ok(src.includes('disabled={!liveShareCandidate && !assignForm.vehicleId}'), 'capacity warning does not block Assign');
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
