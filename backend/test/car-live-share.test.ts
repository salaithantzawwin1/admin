/**
 * Plan §21 Q19 — post-departure live share (`shareWithRequestId`).
 *
 * A request (B, APPROVED) may join an explicitly chosen LIVE trip (A) on the
 * same car + driver even after A is Ready/Depart. The hold guard exempts ONLY
 * that chosen trip's own hold; any other held car, different vehicle/driver,
 * returned partner or non-overlapping window still blocks.
 *
 * Mock Prisma, REAL CarsService. No DB, no HTTP.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/car-live-share.test.ts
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

const { CarsService } = require('../src/cars/cars.service');
const ACTOR = { userId: 'u-admin', username: 'admin' };
const now = Date.now();
const minsAgo = (m: number) => new Date(now - m * 60000);
const minsAhead = (m: number) => new Date(now + m * 60000);

/** A live trip A: assigned, Ready + Depart already done, car on the road. */
function partnerDefaults(over: Record<string, any> = {}) {
  const base: any = {
    requestId: 'rA',
    vehicleId: 'v1',
    driverId: 'd1',
    sharedTripId: null,
    destination: 'Destination A',
    startDate: minsAgo(180),
    endDate: minsAgo(90), // planned window already over — held trip is open-ended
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

/** A noted-only trip with the given planned window (not out on the road yet). */
function notedPartner(over: Record<string, any> = {}) {
  return partnerDefaults({
    ...over,
    assignment: {
      driverNotedAt: minsAgo(5),
      driverArrivedAt: null,
      departedAt: null,
      startOdoKm: null,
      startOdoPhoto: null,
      startOdoAt: null,
      ...(over.assignment || {}),
    },
  });
}

/** The joining request B: APPROVED, no assignment, open window. */
function bDoc(over: Record<string, any> = {}) {
  const base: any = {
    id: 'rB',
    docNumber: 'CAR-B',
    docType: 'CAR_REQUEST',
    status: 'APPROVED',
    requesterId: 'u-req-b',
    requester: { fullName: 'Requester B' },
    carRequest: {
      id: 'crB',
      requestId: 'rB',
      destination: 'Destination B',
      startDate: minsAhead(10),
      endDate: minsAhead(120),
      sharedTripId: null,
      assignment: null,
      driverRequired: true,
      vehicleTypeRequired: null,
      passengers: 2,
    },
  };
  return {
    ...base,
    ...over,
    carRequest: { ...base.carRequest, ...(over.carRequest || {}) },
  };
}

function world(opts: Record<string, any> = {}) {
  const state: any = {
    upserts: [],
    stamps: [],
    vehicleUpdates: [],
    driverUpdates: [],
    audits: [],
    notified: [],
    docUpdate: null,
    txStarted: false,
    groupQueries: [],
    locks: [],
    published: [],
    trips: [],
    tg: { sentAssignments: [] as string[], repaints: [] as string[], etaCards: [] as string[], shareNotices: [] as any[] },
  };
  const partnerValue = opts.partner === undefined ? partnerDefaults() : opts.partner;
  const nextPartner = () => (opts.getPartner ? opts.getPartner() : partnerValue);
  const findCarRequest = async (args: any) => {
    const rid = args?.where?.requestId;
    if (rid === 'rA') return nextPartner();
    if (rid === 'rB' && args?.select?.sharedTripId) return { sharedTripId: opts.groupId || 'group-live' };
    return null;
  };
  const findCarAssignments = async (args: any) => {
    const where = args?.where || {};
    if (where.requestId && where.requestId.not) {
      // assertVehicleNotHeld was given the chosen partner as the exempt live trip
      return opts.otherHeld ? [{ id: 'a-other' }] : [];
    }
    return [];
  };
  const tx: any = {
    carAssignment: {
      findMany: findCarAssignments,
      upsert: async (args: any) => {
        state.upserts.push(args);
        return { id: 'aB', requestId: 'rB', vehicleId: 'v1', driverId: 'd1', ...args.create };
      },
      // syncTripMirror reads the just-written assignment row inside the tx
      findUnique: async (args: any) => {
        const create = state.upserts[state.upserts.length - 1]?.create ?? {};
        return { id: args.where.id, ...create };
      },
    },
    carTrip: {
      upsert: async (args: any) => {
        state.trips.push(args);
        return { id: 'tripB', ...args.create };
      },
    },
    carRequest: {
      findUnique: findCarRequest,
      findFirst: async (args: any) => {
        state.groupQueries.push(args);
        return null;
      },
      update: async (args: any) => {
        state.stamps.push(args);
        return {};
      },
      findMany: async () => [],
      updateMany: async () => ({ count: 1 }),
    },
    requestDocument: { update: async (a: any) => { state.docUpdate = a; return {}; }, updateMany: async () => ({ count: 1 }) },
    vehicle: { update: async (a: any) => { state.vehicleUpdates.push(a); return {}; } },
    driver: { update: async (a: any) => { state.driverUpdates.push(a); return {}; } },
    $queryRaw: async (_strings: any, id: any) => {
      state.locks.push(String(id));
      if (opts.onLock) opts.onLock();
      return [];
    },
  };
  const prisma: any = {
    requestDocument: {
      findUnique: async (a: any) => (a.where.id === 'rB' ? bDoc(opts.bDoc) : null),
      update: async () => ({}),
    },
    vehicle: {
      findUnique: async (a: any) => ({
        id: a.where.id, vehicleNo: '1A-1234', brandModel: 'Hiace', vehicleType: 'VAN',
        status: 'IN_USE', capacity: 10, currentMileage: 341000,
      }),
    },
    vehicleUnavailability: { findFirst: async () => null },
    driverAbsence: { findFirst: async () => null },
    driver: { findUnique: async () => ({ name: 'Driver A' }) },
    carRequest: {
      findUnique: findCarRequest,
      findMany: async () => (opts.candidates ? opts.candidates() : []),
      update: async () => ({}),
    },
    carAssignment: { findMany: findCarAssignments, findFirst: async () => null },
    auditLog: { create: async () => ({}) },
    $transaction: async (fn: any) => {
      state.txStarted = true;
      return fn(tx);
    },
  };
  const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
  const notifications = {
    notify: async (n: any) => { state.notified.push(n); return {}; },
    notifyMany: async () => [],
    driverTemplates: async () => opts.driverTemplates ?? DEFAULT_DRIVER_TEMPLATES,
  };
  const audit = { log: async (a: any) => { state.audits.push(a); return {}; } };
  const telegram = {
    sendAssignment: async (id: string) => { state.tg.sentAssignments.push(id); return true; },
    repaintDriverCards: async (id: string) => { state.tg.repaints.push(id); return undefined; },
    sendLiveShareNotice: async (id: string, info: any) => { state.tg.shareNotices.push({ id, info }); return true; },
    sendRequesterEtaCard: async (id: string) => { state.tg.etaCards.push(id); return true; },
    forgetOdometer: () => undefined,
  };
  const events = { publish: (evt: string, payload: any) => { if (evt === 'assignment.updated') state.published.push(payload?.requestId); } };
  const timetable = { fleetBufferMinutes: async () => 30 };
  const svc: any = new CarsService(prisma, {} as any, {} as any, notifications, audit, telegram, timetable, events);
  return { svc, state, opts };
}

function liveJoinArgs(over: Record<string, any> = {}) {
  return { vehicleId: 'v1', driverId: 'd1', share: true, shareWithRequestId: 'rA', routeConfirmed: true, ...over };
}

async function rejects(fn: () => Promise<unknown>, re: RegExp): Promise<string> {
  let message = '';
  try {
    await fn();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert.match(message, re, `expected a refusal matching ${re}, got "${message}"`);
  return message;
}

async function main() {
  console.log('\n§21 Q19 — live share after Ready/Depart');

  await test('live join after Depart: same car+driver allowed, group + stamps + start odo inherited', async () => {
    const { svc, state } = world();
    const result = await svc.assign('rB', liveJoinArgs(), ACTOR);
    assert.ok(result && result.id === 'aB', 'assignment row is returned');
    assert.strictEqual(result.sharedWithRequestId, 'rA', 'response names the joined trip');
    assert.strictEqual(result.partnerDocNumber, 'CAR-A', 'response carries the partner doc number');
    assert.match(String(result.sharedTripId), /^[0-9a-f-]{36}$/, 'response carries the shared group id');
    assert.strictEqual(result.inheritedStage, 'DEPARTED', 'response carries the inherited stage');

    // upsert carries the ONE ride's stamps and start reading
    assert.strictEqual(state.upserts.length, 1, 'one assignment upsert');
    const create = state.upserts[0].create;
    assert.strictEqual(create.startOdoKm, 341890, 'start odometer inherited');
    assert.strictEqual(create.startOdoPhoto, 'start-photo.jpg', 'start photo inherited');
    assert.ok(create.startOdoAt instanceof Date, 'start odometer time inherited');
    assert.ok(create.driverArrivedAt instanceof Date, 'Ready stamp inherited');
    assert.ok(create.departedAt instanceof Date, 'Depart stamp inherited');
    assert.ok(create.driverNotedAt instanceof Date, 'Noted stamp inherited');

    // one shared group: A is stamped (first member) and B carries the same id
    const aStamp = state.stamps.find((s: any) => s.where.requestId === 'rA');
    const bStamp = state.stamps.find((s: any) => s.where.requestId === 'rB');
    assert.ok(aStamp && bStamp, 'both requests are stamped with the shared group');
    const group = aStamp.data.sharedTripId;
    assert.match(String(group), /^[0-9a-f-]{36}$/, 'group id is a uuid');
    assert.strictEqual(bStamp.data.sharedTripId, group, 'same group id on both rows');
    assert.strictEqual(bStamp.data.status, 'IN_PROGRESS');
    assert.strictEqual(state.docUpdate.data.status, 'IN_PROGRESS');
    assert.strictEqual(state.vehicleUpdates[0].data.status, 'IN_USE');
    assert.ok(state.driverUpdates.some((u: any) => u.data.status === 'ON_TRIP'), 'driver stays ON_TRIP');

    // live join also creates B's car_trips mirror: STARTED with the inherited start km
    assert.strictEqual(state.trips.length, 1, 'B car_trips mirror upserted in the same tx');
    const tripRow = state.trips[0];
    assert.strictEqual(tripRow.where.assignmentId, 'aB', 'mirror keyed by B assignment');
    assert.strictEqual(tripRow.create.status, 'STARTED', 'mirror starts STARTED');
    assert.strictEqual(tripRow.create.startMileage, 341890, 'startMileage inherits A start odometer');
    assert.ok(tripRow.create.startedAt instanceof Date, 'startedAt inherits A start odometer time');
    assert.strictEqual(tripRow.update.startMileage, 341890, 'update keeps inherited start mileage');

    // audit: CAR_ASSIGNED flags the live share; CAR_SHARED_LIVE_TRIP records the join
    const assignedAudit = state.audits.find((a: any) => a.action === 'CAR_ASSIGNED');
    assert.ok(assignedAudit.newValue.liveShare === true, 'assignment audit flags liveShare');
    assert.strictEqual(assignedAudit.newValue.shareWithRequestId, 'rA');
    const joinAudit = state.audits.find((a: any) => a.action === 'CAR_SHARED_LIVE_TRIP');
    assert.ok(joinAudit, 'live share audit row written');
    assert.strictEqual(joinAudit.newValue.partnerDocNumber, 'CAR-A');
    assert.strictEqual(joinAudit.newValue.partnerStage, 'DEPARTED');
    assert.strictEqual(joinAudit.newValue.inheritedStartOdoKm, 341890);
    assert.strictEqual(joinAudit.newValue.sharedTripId, group);
    assert.strictEqual(joinAudit.newValue.routeConfirmed, true, 'route confirmation is audited');
    assert.ok(state.locks.includes('rA'), 'the chosen trip assignment row is locked in the tx');

    // requester notice uses the live shared-trip wording
    const notice = state.notified.find((n: any) => n.type === 'CAR_ASSIGNED');
    assert.ok(notice, 'B requester told once');
    assert.strictEqual(notice.userId, 'u-req-b', 'B requester receives CAR_ASSIGNED');
    assert.match(String(notice.body), /already on the way \(live shared ride\)/, 'live-share note included in B notice');
    assert.ok(String(notice.body).includes('CAR-A') && String(notice.body).includes('Destination A'), 'B notice names the live trip it joined');
    const aNotice = state.notified.find((n: any) => n.type === 'CAR_TRIP_CHANGED' && n.userId === 'u-req-a');
    assert.ok(aNotice, 'A requester is also notified that B joined');
    assert.ok(String(aNotice.title).includes('CAR-A'), 'A notice title carries A trip');
    assert.ok(String(aNotice.body).includes('CAR-B') && String(aNotice.body).includes('Requester B') && String(aNotice.body).includes('Destination B'), 'A notice names the joining B trip');
    assert.strictEqual(aNotice.link, '/requests/rA', 'A notice links to A trip');
    assert.strictEqual(aNotice.requestId, 'rA', 'A notice is for A request');

    // Stage 2: existing driver card repainted in place, NO new route card for B,
    // separate Share notice + Acknowledge sent to the live driver's card assignment
    assert.strictEqual(state.tg.shareNotices.length, 1, 'driver gets one share notice');
    assert.strictEqual(state.tg.shareNotices[0].id, 'aA', 'share notice attaches to the live card assignment');
    assert.deepStrictEqual(state.tg.shareNotices[0].info, {
      doc: 'CAR-A', partnerDoc: 'CAR-B', destination: 'Destination B', requester: 'Requester B',
    }, 'share notice carries joining trip details');
    // B requester ETA card once (A already departed), both panels pushed
    assert.deepStrictEqual(state.tg.sentAssignments, [], 'no new driver route card for the live joiner');
    assert.deepStrictEqual(state.tg.repaints, ['aB'], 'group cards repainted in place');
    assert.deepStrictEqual(state.tg.etaCards, ['aB'], 'B requester ETA card sent once (car departed)');
    assert.ok(state.published.includes('rB'), 'B panel pushed');
    assert.ok(state.published.includes('rA'), 'A panel pushed');
  });

  await test('live join after Ready (before Depart): allowed, no departedAt, editable live-share note, no ETA card yet', async () => {
    const partner = partnerDefaults({
      assignment: { departedAt: null, driverArrivedAt: minsAgo(10), startOdoKm: 341900, startOdoAt: minsAgo(11) },
    });
    const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
    const { svc, state } = world({
      partner,
      driverTemplates: { ...DEFAULT_DRIVER_TEMPLATES, carAssignedLiveShareNote: 'CUSTOM-LIVE-NOTE' },
    });
    await svc.assign('rB', liveJoinArgs(), ACTOR);
    assert.strictEqual(state.upserts.length, 1, 'join allowed at the Ready stage');
    assert.strictEqual(state.upserts[0].create.departedAt, null, 'no Depart stamp invented');
    const joinAudit = state.audits.find((a: any) => a.action === 'CAR_SHARED_LIVE_TRIP');
    assert.strictEqual(joinAudit.newValue.partnerStage, 'READY');
    const notice = state.notified.find((n: any) => n.type === 'CAR_ASSIGNED');
    assert.ok(String(notice.body).includes('CUSTOM-LIVE-NOTE'), 'template override reaches the requester notice');
    assert.deepStrictEqual(state.tg.etaCards, [], 'no ETA card before the car departs');
    assert.deepStrictEqual(state.tg.sentAssignments, [], 'no new driver route card');
    assert.deepStrictEqual(state.tg.repaints, ['aB'], 'existing card repainted in place');
    assert.strictEqual(state.tg.shareNotices.length, 1, 'driver still gets the separate share notice');
    assert.ok(state.notified.some((n: any) => n.type === 'CAR_TRIP_CHANGED' && n.userId === 'u-req-a'), 'A requester told at Ready stage too');
  });

  await test('live join reuses the partner existing shared group instead of stamping a new one', async () => {
    const { svc, state } = world({ partner: partnerDefaults({ sharedTripId: 'group-old' }) });
    await svc.assign('rB', liveJoinArgs(), ACTOR);
    assert.strictEqual(state.stamps.some((s: any) => s.where.requestId === 'rA'), false, 'partner group is not restamped');
    const bStamp = state.stamps.find((s: any) => s.where.requestId === 'rB');
    assert.strictEqual(bStamp.data.sharedTripId, 'group-old');
    const joinAudit = state.audits.find((a: any) => a.action === 'CAR_SHARED_LIVE_TRIP');
    assert.strictEqual(joinAudit.newValue.sharedTripId, 'group-old');
  });

  await test('Noted-only partner uses its planned window (overlap required)', async () => {
    // overlapping planned window → allowed
    const ok = world({ partner: notedPartner({ startDate: minsAhead(30), endDate: minsAhead(180) }) });
    await ok.svc.assign('rB', liveJoinArgs(), ACTOR);
    assert.strictEqual(ok.state.upserts.length, 1, 'overlapping Noted-only trip can be joined');
    assert.strictEqual(ok.state.trips.length, 0, 'no start reading → no car_trips row invented');

    // non-overlapping planned window → refused
    const bad = world({ partner: notedPartner({ startDate: minsAhead(240), endDate: minsAhead(300) }) });
    await rejects(() => bad.svc.assign('rB', liveJoinArgs(), ACTOR), /windows do not overlap/);
    assert.strictEqual(bad.state.txStarted, false, 'no transaction for a non-overlapping join');
    assert.strictEqual(bad.state.upserts.length, 0);
  });

  await test('refuses a different vehicle or a different driver', async () => {
    const otherVehicle = world();
    await rejects(
      () => otherVehicle.svc.assign('rB', liveJoinArgs({ vehicleId: 'v2' }), ACTOR),
      /same vehicle as CAR-A/,
    );
    assert.strictEqual(otherVehicle.state.txStarted, false);
    assert.strictEqual(otherVehicle.state.upserts.length, 0);

    const otherDriver = world();
    await rejects(
      () => otherDriver.svc.assign('rB', liveJoinArgs({ driverId: 'd2' }), ACTOR),
      /same driver as CAR-A/,
    );
    assert.strictEqual(otherDriver.state.txStarted, false);
    assert.strictEqual(otherDriver.state.upserts.length, 0);
  });

  await test('refuses a partner that is no longer live or missing', async () => {
    const returned = world({
      partner: partnerDefaults({ assignment: { driverBackAtOfficeAt: minsAgo(5), endOdoAt: minsAgo(5) } }),
    });
    await rejects(() => returned.svc.assign('rB', liveJoinArgs(), ACTOR), /no longer live/);
    assert.strictEqual(returned.state.upserts.length, 0);

    const released = world({ partner: partnerDefaults({ assignment: { releasedAt: minsAgo(5) } }) });
    await rejects(() => released.svc.assign('rB', liveJoinArgs(), ACTOR), /no longer live/);

    const completed = world({ partner: partnerDefaults({ request: { status: 'COMPLETED' } }) });
    await rejects(() => completed.svc.assign('rB', liveJoinArgs(), ACTOR), /not a live trip/);

    const missing = world({ partner: null });
    await rejects(() => missing.svc.assign('rB', liveJoinArgs(), ACTOR), /not found/);
  });

  await test('refuses a joining request whose own window already ended', async () => {
    const { svc, state } = world({
      bDoc: { carRequest: { startDate: minsAgo(180), endDate: minsAgo(10) } },
    });
    await rejects(() => svc.assign('rB', liveJoinArgs(), ACTOR), /window has already ended/);
    assert.strictEqual(state.txStarted, false);
  });

  await test('BR-10: the hold guard still blocks when ANOTHER trip holds the car', async () => {
    const { svc, state } = world({ otherHeld: true });
    await rejects(() => svc.assign('rB', liveJoinArgs(), ACTOR), /still out on an overdue trip/);
    assert.strictEqual(state.txStarted, false, 'no transaction when a different held trip blocks');
    assert.strictEqual(state.upserts.length, 0);
  });

  await test('lock race: partner returns while the join waits on the row lock → refused', async () => {
    let current = partnerDefaults();
    const gone = partnerDefaults({ assignment: { driverBackAtOfficeAt: minsAgo(1), endOdoAt: minsAgo(1) } });
    const { svc, state } = world({
      getPartner: () => current,
      // the pre-check saw A live; while the tx waits on FOR UPDATE, A returns
      onLock: () => { current = gone; },
    });
    await rejects(() => svc.assign('rB', liveJoinArgs(), ACTOR), /no longer live/);
    assert.ok(state.locks.includes('rA'), 'A assignment row locked before the re-check');
    assert.strictEqual(state.txStarted, true, 'the check ran again inside the transaction');
    assert.strictEqual(state.upserts.length, 0, 'no assignment written for a returned partner');
    assert.strictEqual(state.stamps.length, 0, 'no shared group stamped');
  });

  await test('shareCandidates returns only live trips overlapping B and maps the stage', async () => {
    const row = (over: Record<string, any> = {}) => ({
      requestId: 'rA', destination: 'Taunggyi',
      vehicleId: 'v1', driverId: 'd1', startDate: minsAgo(60), endDate: minsAgo(10),
      request: { docNumber: 'CAR-A' },
      vehicle: { vehicleNo: '1A-1234' }, driver: { name: 'Driver A' },
      assignment: {
        driverNotedAt: minsAgo(55), driverArrivedAt: minsAgo(50), departedAt: minsAgo(45),
        startOdoKm: 341890, startOdoAt: minsAgo(51), pendingOdoStage: null,
        estimatedReturnAt: null, requesterDelayUntil: null,
      },
      ...over,
    });
    const live = world({ candidates: () => [
      row(),
      row({ requestId: 'rOld', startDate: minsAhead(300), endDate: minsAhead(400), assignment: { ...row().assignment, departedAt: null, driverArrivedAt: null, startOdoKm: null, startOdoAt: null, pendingOdoStage: null } }),
      row({ requestId: 'rReady', startDate: minsAhead(30), endDate: minsAhead(90), assignment: { ...row().assignment, departedAt: null, driverArrivedAt: minsAgo(10) } }),
    ] });
    const candidates = await live.svc.shareCandidates('rB');
    assert.deepStrictEqual(candidates.map((c: any) => c.requestId), ['rA', 'rReady']);
    assert.strictEqual(candidates[0].stage, 'DEPARTED');
    assert.strictEqual(candidates[0].vehicleNo, '1A-1234');
    assert.strictEqual(candidates[0].driverName, 'Driver A');
    assert.strictEqual(candidates[1].stage, 'READY');

    const ended = world({ bDoc: { carRequest: { startDate: minsAgo(180), endDate: minsAgo(10) } }, candidates: () => [row()] });
    assert.deepStrictEqual(await ended.svc.shareCandidates('rB'), [], 'ended B window gets no candidates');
  });

  await test('refuses self-drive B, non-APPROVED B, a self-share and a driver-less share', async () => {
    const selfDrive = world({ bDoc: { carRequest: { driverRequired: false } } });
    await rejects(() => selfDrive.svc.assign('rB', liveJoinArgs(), ACTOR), /self-drive/);

    const notApproved = world({ bDoc: { status: 'IN_PROGRESS' } });
    await rejects(() => notApproved.svc.assign('rB', liveJoinArgs(), ACTOR), /Only APPROVED requests/);

    const selfShare = world();
    await rejects(
      () => selfShare.svc.assign('rB', liveJoinArgs({ shareWithRequestId: 'rB' }), ACTOR),
      /cannot be shared with itself/,
    );

    const noDriver = world();
    await rejects(
      () => noDriver.svc.assign('rB', liveJoinArgs({ driverId: undefined }), ACTOR),
      /Shared trips need a driver/,
    );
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
