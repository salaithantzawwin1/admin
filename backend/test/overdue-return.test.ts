/**
 * Overdue-return guard — Step 1 (docs/OVERDUE_RETURN_GUARD_PLAN.md).
 *
 * Pins what the janitor now does with a ride that left the office and never came
 * back: hold it (assignment live, vehicle IN_USE, one audit) instead of
 * auto-completing it (CAR-202611-0039 was freed 15 minutes after its window
 * while the driver was still on the road). Also pins that the vehicle self-heal
 * counts that hold, and that the convoy branch still runs FIRST — a convoy
 * partner carries no tap of its own and must close with its group, not be held
 * for ever.
 *
 * Mock Prisma, REAL TripRemindersService. No DB, no HTTP.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/overdue-return.test.ts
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { CarsService } = require('../src/cars/cars.service');
const { isOutOnRoad, outOnRoadWhere, liveRideWhere } = require('../src/cars/overdue.util');
const { renormalizeVehicleStatuses } = require('../src/cars/janitor.util');

const endedAgo = (mins: number) => new Date(Date.now() - mins * 60 * 1000);

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1',
    releasedAt: null,
    driverNotedAt: endedAgo(200),
    driverArrivedAt: endedAgo(190), // Ready tapped — the car left the office
    driverBackAtOfficeAt: null,
    startOdoKm: null, startOdoAt: null, endOdoAt: null, estimatedReturnAt: null,
    vehicle: { vehicleNo: '9F1213' },
    driver: { name: 'Naing Naing Tun' },
    request: {
      docNumber: 'CAR-202611-0039', requesterId: 'u-req',
      carRequest: { endDate: endedAgo(180), sharedTripId: null },
    },
    ...over,
  };
}

/** One releaseExpired harness: sweep rows, convoy peers, other live holders. */
function sweep(rowOver: Record<string, unknown> = {}, opts: { peers?: any[]; holders?: any[] } = {}) {
  const ops: Array<[string, any]> = [];
  const audits: any[] = [];
  const vehicleRows: any[] = [];
  let sweepWhere: any = null;
  let vehicleQuery: any = null;
  const prisma: any = {
    carAssignment: {
      findMany: async ({ where }: any) => {
        if (where?.requestId?.not) return opts.peers ?? [];      // convoy peers
        if (where?.id?.not) return opts.holders ?? [];           // otherLiveHolders
        sweepWhere = where;
        return [row(rowOver)];
      },
      update: async (p: any) => { ops.push(['carAssignment.update', p.data]); return {}; },
    },
    vehicle: {
      update: async (p: any) => { ops.push(['vehicle.update', p.data]); return {}; },
      findMany: async (p: any) => { vehicleQuery = p; return vehicleRows; },
    },
    driver: {
      update: async (p: any) => { ops.push(['driver.update', p.data]); return {}; },
      findMany: async () => [],
    },
    carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p.data]); return {}; } },
    requestDocument: { update: async (p: any) => { ops.push(['requestDocument.update', p.data]); return {}; } },
    auditLog: {
      create: async (p: any) => { ops.push(['auditLog.create', p.data]); audits.push(p.data); return {}; },
      // the 12 h throttle: report what this run already wrote for the request
      findFirst: async ({ where }: any) =>
        audits.find((l) => l.action === where.action && l.recordId === where.recordId) ?? null,
    },
    notification: { create: async (p: any) => { ops.push(['notification.create', p.data]); return {}; } },
    $transaction: async (list: any[]) => { for (const op of list) await op; },
  };
  const svc: any = new TripRemindersService(
    prisma,
    { notify: async () => ({}), notifyMany: async () => ({}) } as any,
    { sendRaw: async () => ({}), mirrorToUser: async () => ({}) } as any,
    { usersWithPermissions: async () => [] } as any,
  );
  return {
    svc, prisma, ops, audits, vehicleRows,
    sweepWhere: () => sweepWhere,
    vehicleQuery: () => vehicleQuery,
  };
}

const auditsOf = (t: any, action: string) =>
  t.ops.filter((o: any) => o[0] === 'auditLog.create' && o[1].action === action);
const writes = (t: any, model: string) => t.ops.filter((o: any) => o[0] === `${model}.update`);

async function main() {
  // ------------------------------------------------------------ 1) predicate
  await test('isOutOnRoad: a Ready tap alone is ride evidence', () => {
    assert.strictEqual(isOutOnRoad(row()), true);
  });

  await test('isOutOnRoad: a typed departure km alone is ride evidence', () => {
    assert.strictEqual(isOutOnRoad(row({ driverArrivedAt: null, driverNotedAt: null, startOdoKm: 341626 })), true);
  });

  await test('isOutOnRoad: a Back tap, a release or a return reading ends the hold', () => {
    assert.strictEqual(isOutOnRoad(row({ driverBackAtOfficeAt: new Date() })), false, 'Back tap closes the ride');
    assert.strictEqual(isOutOnRoad(row({ releasedAt: new Date() })), false, 'a released row is history');
    assert.strictEqual(isOutOnRoad(row({ endOdoAt: 341651 })), false, 'a return reading is proof of return');
  });

  await test('isOutOnRoad: a Noted-only row is not evidence the car left', () => {
    assert.strictEqual(isOutOnRoad(row({ driverArrivedAt: null })), false);
  });

  await test('isOutOnRoad: an ARMED Ready capture counts, its AWAITED stamp does not', () => {
    // P1-1: the kilo gate arms pendingOdoStage='READY' on the tap and stamps
    // driverArrivedAt only when the photo + number land.
    assert.strictEqual(
      isOutOnRoad(row({ driverArrivedAt: null, driverNotedAt: null, pendingOdoStage: 'READY' })),
      true,
      'the driver tapped Ready — the car is on the road',
    );
    assert.strictEqual(
      isOutOnRoad(row({ driverArrivedAt: null, driverNotedAt: null, pendingOdoStage: 'BACK' })),
      false,
      'BACK is the return tap, never evidence of being out',
    );
    assert.strictEqual(
      isOutOnRoad(row({ driverArrivedAt: null, pendingOdoStage: 'READY', releasedAt: new Date() })),
      false,
      'a released row is history',
    );
  });

  await test('outOnRoadWhere: one filter carries the three nulls and all three evidence arms', () => {
    assert.strictEqual(outOnRoadWhere.releasedAt, null);
    assert.strictEqual(outOnRoadWhere.driverBackAtOfficeAt, null);
    assert.strictEqual(outOnRoadWhere.endOdoAt, null);
    assert.deepStrictEqual(outOnRoadWhere.OR, [
      { startOdoKm: { not: null } },
      { startOdoAt: { not: null } },
      { driverArrivedAt: { not: null } },
      { pendingOdoStage: 'READY' },
    ]);
  });

  // ------------------------------------------------- 2) janitor holds, no close
  await test('releaseExpired: ride out past its window is HELD, not auto-completed', async () => {
    const t = sweep();
    await t.svc.releaseExpired();
    assert.strictEqual(writes(t, 'carAssignment').length, 0, 'the assignment must stay live (no releasedAt write)');
    assert.strictEqual(writes(t, 'carRequest').length, 0, 'the request must not be re-queued or completed');
    assert.strictEqual(writes(t, 'requestDocument').length, 0, 'the base document must stay IN_PROGRESS');
    assert.strictEqual(writes(t, 'driver').length, 0, 'the driver is still on the road — do not free them');
    assert.ok(
      writes(t, 'vehicle').some((w: any) => w[1].status === 'IN_USE'),
      'the held car must be pinned IN_USE for the pickers and conflict checks',
    );
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 1, 'the hold is audited once');
    assert.strictEqual(t.ops.filter((o: any) => o[0] === 'notification.create').length, 0,
      'no requester notice — the trip simply stays open');
  });

  await test('releaseExpired: the hold audit carries the ids and minutes over', async () => {
    const t = sweep();
    await t.svc.releaseExpired();
    const v = auditsOf(t, 'CAR_OVERDUE_RETURN_HELD')[0][1].newValue;
    assert.strictEqual(v.vehicleId, 'v1');
    assert.strictEqual(v.driverId, 'd1');
    assert.ok(v.minutesOver >= 178 && v.minutesOver <= 182, `minutesOver ~180 (got ${v.minutesOver})`);
    assert.strictEqual(v.auto, true);
  });

  await test('releaseExpired: an ARMED Ready capture is HELD — the car is on the road', async () => {
    // the exact P1-1 row: Ready tapped, photo/number still missing, so no
    // driverArrivedAt and no startOdoKm — and Noted was tapped earlier
    const t = sweep({ driverNotedAt: endedAgo(200), driverArrivedAt: null, startOdoKm: null, startOdoAt: null, pendingOdoStage: 'READY' });
    await t.svc.releaseExpired();
    assert.strictEqual(writes(t, 'carAssignment').length, 0, 'the row must stay live');
    assert.strictEqual(writes(t, 'requestDocument').length, 0, 'the request must not be auto-completed or re-queued');
    assert.strictEqual(writes(t, 'driver').length, 0, 'the driver is still out');
    assert.ok(writes(t, 'vehicle').some((w: any) => w[1].status === 'IN_USE'), 'the car stays IN_USE');
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 1, 'the hold is audited');
  });

  await test('releaseExpired: a requester wait still ahead keeps the row out of the sweep', async () => {
    const t = sweep({ pendingOdoStage: null, driverArrivedAt: endedAgo(190) });
    await t.svc.releaseExpired();
    const where = t.sweepWhere();
    const future = row({ pendingOdoStage: null, requesterDelayUntil: new Date(Date.now() + 20 * 60_000) });
    const past = row({ pendingOdoStage: null, requesterDelayUntil: new Date(Date.now() - 30 * 60_000) });
    assert.strictEqual(matchesWhere(future, where), false, 'a 30-minute wait is not cut short by the 15-minute grace');
    assert.strictEqual(matchesWhere(past, where), true, 'once the wait has passed the normal window applies');
    assert.strictEqual(matchesWhere(row({ pendingOdoStage: null }), where), true, 'no delay → unchanged');
  });

  await test('releaseExpired: a departure km without the Ready tap still holds the car', async () => {
    const t = sweep({ driverNotedAt: null, driverArrivedAt: null, startOdoKm: 341626 });
    await t.svc.releaseExpired();
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 1);
    assert.strictEqual(writes(t, 'requestDocument').length, 0);
  });

  await test('releaseExpired: the hold audit is throttled to one per 12 h', async () => {
    const t = sweep();
    await t.svc.releaseExpired();
    await t.svc.releaseExpired(); // the next 30-minute tick sees the same row
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 1, 'a 30-minute sweep must not repeat the audit');
  });

  // ------------------------------------------------ 3) the old paths still run
  await test('releaseExpired: Back tapped → COMPLETED (no hold, no notice)', async () => {
    const t = sweep({ driverBackAtOfficeAt: endedAgo(10), endOdoAt: 341651 });
    await t.svc.releaseExpired();
    assert.ok(writes(t, 'requestDocument').some((w: any) => w[1].status === 'COMPLETED'));
    assert.ok(writes(t, 'carAssignment').some((w: any) => w[1].releasedAt instanceof Date));
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 0);
    assert.strictEqual(t.ops.filter((o: any) => o[0] === 'notification.create').length, 0,
      'the driver did tap — no "never tapped" notice');
  });

  await test('releaseExpired: no ride evidence → released to the pool as before', async () => {
    const t = sweep({ driverNotedAt: null, driverArrivedAt: null, startOdoKm: null });
    await t.svc.releaseExpired();
    assert.ok(writes(t, 'requestDocument').some((w: any) => w[1].status === 'APPROVED'));
    assert.ok(writes(t, 'carRequest').some((w: any) => w[1].vehicleId === null));
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 0);
  });

  // ------------------------------------------------ 4) convoy ordering (Step 1.2)
  const sharedRow = (over: Record<string, unknown> = {}) => row({
    driverNotedAt: null,
    driverArrivedAt: null,
    ...over,
    request: {
      docNumber: 'CAR-202611-0039', requesterId: 'u-req',
      carRequest: { endDate: endedAgo(180), sharedTripId: 'group-1' },
    },
  });
  const peer = (over: Record<string, unknown> = {}) => ({
    releasedAt: null, driverBackAtOfficeAt: null, driverNotedAt: null, driverArrivedAt: null,
    request: { docNumber: 'CAR-202611-0040' },
    ...over,
  });

  await test('releaseExpired: a convoy partner with a live peer stays live (no hold on its own missing tap)', async () => {
    const t = sweep(sharedRow(), { peers: [peer({ releasedAt: null })] });
    await t.svc.releaseExpired();
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 0,
      'the convoy branch must run before the hold — a partner never carries the Back stamp');
    assert.strictEqual(writes(t, 'requestDocument').length, 0, 'the member stays open with its group');
    assert.strictEqual(writes(t, 'carAssignment').length, 0);
  });

  await test('releaseExpired: a convoy member closes with its group once the group rode', async () => {
    const t = sweep(sharedRow({ driverArrivedAt: endedAgo(190) }), {
      peers: [peer({ releasedAt: endedAgo(5), driverNotedAt: endedAgo(200), driverArrivedAt: endedAgo(190) })],
    });
    await t.svc.releaseExpired();
    assert.ok(writes(t, 'requestDocument').some((w: any) => w[1].status === 'COMPLETED'));
    assert.strictEqual(auditsOf(t, 'CAR_OVERDUE_RETURN_HELD').length, 0);
  });

  // ------------------------------------ 5) self-heal must not free the held car
  await test('renormalizeVehicleStatuses: the query is the shared live-ride predicate', async () => {
    const t = sweep();
    await renormalizeVehicleStatuses(t.prisma);
    const q = t.vehicleQuery().select.assignments;
    // imported, not copied: a sixth hand-written copy is how the armed capture
    // got missed in the first place (P1-1)
    assert.deepStrictEqual(q.where, liveRideWhere);
    assert.ok(
      q.where.OR[1].OR.some((arm: any) => arm.pendingOdoStage === 'READY'),
      'an armed Ready capture keeps the car IN_USE',
    );
  });

  await test('renormalizeVehicleStatuses: a held IN_USE car stays IN_USE (no VEHICLE_AUTO_FREED)', async () => {
    const t = sweep();
    t.vehicleRows.push({ id: 'v1', vehicleNo: '9F1213', carRequests: [], assignments: [{ id: 'a1' }] });
    await renormalizeVehicleStatuses(t.prisma);
    assert.strictEqual(writes(t, 'vehicle').length, 0, 'the held car must survive the 30-minute self-heal');
    assert.strictEqual(auditsOf(t, 'VEHICLE_AUTO_FREED').length, 0);
  });

  await test('renormalizeVehicleStatuses: a genuinely idle IN_USE car is still freed', async () => {
    const t = sweep();
    t.vehicleRows.push({ id: 'v2', vehicleNo: '2P2942', carRequests: [], assignments: [] });
    await renormalizeVehicleStatuses(t.prisma);
    assert.ok(writes(t, 'vehicle').some((w: any) => w[1].status === 'AVAILABLE'), 'an orphaned flag is still repaired');
    assert.strictEqual(auditsOf(t, 'VEHICLE_AUTO_FREED').length, 1);
  });

  // ------------------------------------------- 6) Step 2: escalation stages
  function escalation(rows: any[], presetAudits: any[] = []) {
    const audits: any[] = [...presetAudits];
    const notices: any[] = [];
    const sent: string[] = [];
    let args: any = null;
    const prisma: any = {
      carAssignment: { findMany: async (p: any) => { args = p; return rows; } },
      notification: {
        findFirst: async ({ where: w }: any) =>
          notices.find((n) => n.requestId === w.requestId && n.type === w.type) ?? null,
      },
      auditLog: {
        // honour the throttle window: a marker written now (no createdAt) counts as
        // fresh, a preset one only matches while it is younger than the cutoff
        findFirst: async ({ where: w }: any) => {
          const cutoff = w.createdAt?.gte as Date | undefined;
          return audits.find((x) =>
            x.action === w.action && x.recordId === w.recordId &&
            (!cutoff || !x.createdAt || x.createdAt >= cutoff),
          ) ?? null;
        },
        create: async (p: any) => { audits.push({ ...p.data, createdAt: new Date() }); return {}; },
      },
    };
    const svc: any = new TripRemindersService(
      prisma,
      { notifyMany: async (_ids: string[], n: any) => { notices.push(n); }, notify: async () => ({}) } as any,
      { sendRaw: async (_chat: string, text: string) => { sent.push(text); }, mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => ['u-admin'] } as any,
    );
    return { svc, args: () => args, audits, notices, sent };
  }

  const escalationRow = (over: Record<string, unknown> = {}) => ({
    id: 'a9', requestId: 'r9', vehicleId: 'v9', driverId: 'd9',
    estimatedReturnAt: null,
    driver: { id: 'd9', name: 'Naing Naing Tun', telegramChatId: 'chat-9' },
    vehicle: { vehicleNo: '9F1213', brandModel: 'Toyota HiAce' },
    request: {
      id: 'r9', docNumber: 'CAR-202611-0039',
      carRequest: { endDate: endedAgo(180), destination: 'Mandalay' },
    },
    trip: null,
    ...over,
  });

  await test('escalateOverdueRunning: the query is ETA-aware and reads the trip status', async () => {
    const t = escalation([]);
    await t.svc.escalateOverdueRunning();
    const { where, include } = t.args();
    assert.ok(where.request.carRequest.endDate.lt instanceof Date, 'planned end in the past');
    assert.strictEqual(where.AND.length, 2, 'ETA and requester delay are separate effective-end checks');
    assert.ok(where.AND[0].OR.some((w: any) => w.estimatedReturnAt === null), 'no ETA reported');
    assert.ok(where.AND[0].OR.some((w: any) => w.estimatedReturnAt?.lt instanceof Date), 'an expired ETA is overdue too');
    assert.ok(where.AND[1].OR.some((w: any) => w.requesterDelayUntil === null), 'no requester delay');
    assert.ok(where.AND[1].OR.some((w: any) => w.requesterDelayUntil?.lt instanceof Date), 'an expired requester delay counts too');
    assert.deepStrictEqual(include.trip, { select: { status: true } },
      'held rows must be distinguishable from STARTED');
  });

  await test('escalateOverdueRunning: a held ride under +2h nudges the driver only', async () => {
    const t = escalation([escalationRow({
      request: { id: 'r9', docNumber: 'CAR-202611-0039', carRequest: { endDate: endedAgo(30) } },
    })]);
    await t.svc.escalateOverdueRunning();
    assert.strictEqual(t.sent.length, 1, 'the driver is still nudged');
    assert.strictEqual(t.notices.length, 0, 'no admin alert before +2h');
    assert.strictEqual(t.audits.length, 0);
  });

  await test('escalateOverdueRunning: a held ride gets the manual-close alert once, from +2h', async () => {
    const t = escalation([escalationRow()]);
    await t.svc.escalateOverdueRunning();
    assert.strictEqual(t.audits.filter((a) => a.action === 'CAR_OVERDUE_CLOSE_REQUIRED').length, 1);
    assert.strictEqual(t.notices.length, 1);
    assert.match(t.notices[0].title, /Return overdue — CAR-202611-0039 \(3h 0m\)/);
    assert.match(t.notices[0].body, /Close the trip manually/);
    assert.ok(!t.notices.some((n) => /Trip overdue/.test(n.title)),
      'a held row must not also get the STARTED-style alert');
    await t.svc.escalateOverdueRunning(); // the next hourly tick
    assert.strictEqual(t.notices.length, 1, 'the close marker is throttled');
  });

  await test('escalateOverdueRunning: a STARTED trip keeps the immediate alert and no close marker', async () => {
    const t = escalation([escalationRow({
      trip: { status: 'STARTED' },
      request: { id: 'r9', docNumber: 'CAR-202611-0039', carRequest: { endDate: endedAgo(30) } },
    })]);
    await t.svc.escalateOverdueRunning();
    assert.strictEqual(t.notices.length, 1);
    assert.match(t.notices[0].title, /Trip overdue/);
    assert.strictEqual(t.audits.filter((a) => a.action === 'CAR_OVERDUE_CLOSE_REQUIRED').length, 0);
  });

  await test('escalateOverdueRunning: the ETA, not the planned end, sets the overdue minutes', async () => {
    const t = escalation([escalationRow({ estimatedReturnAt: endedAgo(30) })]);
    await t.svc.escalateOverdueRunning();
    assert.strictEqual(t.sent.length, 1, 'still nudged');
    assert.strictEqual(t.notices.length, 0, 'planned end was 3h ago, but the ETA was 30 min ago');
  });

  await test('escalateOverdueRunning: past 25h the close alert drops to once a day', async () => {
    const prior = { action: 'CAR_OVERDUE_CLOSE_REQUIRED', recordId: 'r9', createdAt: new Date(Date.now() - 13 * 3600 * 1000) };
    // 13h-old marker: the 12h window would re-alert, the daily one must not
    const daily = escalation([escalationRow({
      request: { id: 'r9', docNumber: 'CAR-202611-0039', carRequest: { endDate: endedAgo(26 * 60) } },
    })], [prior]);
    await daily.svc.escalateOverdueRunning();
    assert.strictEqual(daily.notices.length, 0, 'no second alert inside the day');

    const twelve = escalation([escalationRow()], [prior]);
    await twelve.svc.escalateOverdueRunning();
    assert.strictEqual(twelve.notices.length, 1, 'under 25h the 12h window still re-alerts');
  });

  await test('escalateOverdueRunning: the driver is nudged for the first 24 h only', async () => {
    const t = escalation([escalationRow({
      request: { id: 'r9', docNumber: 'CAR-202611-0039', carRequest: { endDate: endedAgo(30 * 60) } },
    })]);
    await t.svc.escalateOverdueRunning();
    assert.strictEqual(t.sent.length, 0, 'hourly pings stop after a day on the road');
    assert.strictEqual(t.notices.length, 1, 'Administration still gets the manual-close alert');
  });

  // ------------------------------------------------ 7) Step 2.6: day-end digest
  /**
   * Minimal Prisma `where` evaluator (OR/AND, dates, null, not) so the digest
   * tests run the QUERY, not only the in-memory bucket filters — a row that no
   * arm asks for must never reach the message.
   */
  function matchesWhere(row: any, where: any): boolean {
    return Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
      if (key === 'OR') return (cond as any[]).some((c) => matchesWhere(row, c));
      if (key === 'AND') return (cond as any[]).every((c) => matchesWhere(row, c));
      const value = row?.[key];
      if (cond === null) return value == null;
      if (cond instanceof Date) return value != null && new Date(value).getTime() === cond.getTime();
      if (typeof cond !== 'object') return value === cond;
      const ops = Object.keys(cond);
      if (!ops.some((op) => ['not', 'lt', 'lte', 'gt', 'gte'].includes(op))) return matchesWhere(value, cond);
      if ('not' in cond) return cond.not === null ? value != null : value !== cond.not;
      if (value == null) return false;
      const t = new Date(value).getTime();
      if ('lt' in cond && !(t < new Date(cond.lt).getTime())) return false;
      if ('lte' in cond && !(t <= new Date(cond.lte).getTime())) return false;
      if ('gt' in cond && !(t > new Date(cond.gt).getTime())) return false;
      if ('gte' in cond && !(t >= new Date(cond.gte).getTime())) return false;
      return true;
    });
  }

  function digest(assignments: any[]) {
    const sent: string[] = [];
    const prisma: any = {
      carAssignment: {
        findMany: async (args: any) => {
          assert.ok(args?.where, 'the digest must ask for a window');
          return assignments.filter((a) => matchesWhere(a, args.where));
        },
      },
      user: { findMany: async () => [{ telegramChatId: 'chat-admin' }] },
    };
    const svc: any = new TripRemindersService(
      prisma,
      { notify: async () => ({}), notifyMany: async () => ({}) } as any,
      { sendRaw: async (_chat: string, text: string) => { sent.push(text); }, mirrorToUser: async () => ({}) } as any,
      { usersWithPermissions: async () => ['u-admin'] } as any,
    );
    return { svc, sent };
  }

  const digestRow = (over: Record<string, unknown> = {}) => ({
    releasedAt: null, driverBackAtOfficeAt: null, endOdoAt: null,
    startOdoKm: 341626, startOdoAt: endedAgo(240), driverArrivedAt: endedAgo(230),
    estimatedReturnAt: null,
    driver: { name: 'Naing Naing Tun' },
    vehicle: { vehicleNo: '9F1213' },
    trip: null,
    request: { docNumber: 'CAR-202611-0039', status: 'IN_PROGRESS', carRequest: { endDate: endedAgo(180) } },
    ...over,
  });

  await test('dayEndDigest: a held ride gets its own bucket instead of vanishing', async () => {
    const t = digest([digestRow()]);
    await t.svc.dayEndDigest();
    assert.strictEqual(t.sent.length, 1, 'the digest is sent');
    assert.match(t.sent[0], /Overdue returns — close with the return km/);
    assert.match(t.sent[0], /CAR-202611-0039/);
  });

  await test('dayEndDigest: a ride whose ⏰ ETA is still ahead is not listed as overdue', async () => {
    const t = digest([digestRow({ estimatedReturnAt: new Date(Date.now() + 3600 * 1000) })]);
    await t.svc.dayEndDigest();
    assert.strictEqual(t.sent.length, 0, 'not overdue until the ETA passes');
  });

  await test('dayEndDigest: a ride held for days is still listed every evening', async () => {
    // the window ended four days ago — a `endDate >= dayStart` floor dropped it
    const t = digest([digestRow({
      request: { docNumber: 'CAR-202611-0039', status: 'IN_PROGRESS', carRequest: { endDate: endedAgo(4 * 24 * 60) } },
    })]);
    await t.svc.dayEndDigest();
    assert.strictEqual(t.sent.length, 1, 'a car stuck since last week still reports');
    assert.match(t.sent[0], /Overdue returns — close with the return km/);
    assert.match(t.sent[0], /4 d late/, 'the message says how long it has been out');
  });

  await test('dayEndDigest: an old ride that was closed is not dragged back in', async () => {
    const t = digest([digestRow({
      driverBackAtOfficeAt: endedAgo(4 * 24 * 60),
      request: { docNumber: 'CAR-202611-0030', status: 'COMPLETED', carRequest: { endDate: endedAgo(4 * 24 * 60) } },
    })]);
    await t.svc.dayEndDigest();
    assert.strictEqual(t.sent.length, 0, 'history stays history');
  });

  await test('dayEndDigest: a STARTED trip stays in the mileage bucket, not the hold', async () => {
    const t = digest([digestRow({ trip: { status: 'STARTED' } })]);
    await t.svc.dayEndDigest();
    assert.strictEqual(t.sent.length, 1);
    assert.match(t.sent[0], /Mileage open/);
    assert.doesNotMatch(t.sent[0], /Overdue returns/, 'a STARTED trip has its own close-out, not the manual hold');
  });

  // ------------------------------------------ 5) closeTripManually (Step 5)

  /**
   * A CarsService over a mock Prisma that keeps the assignment row alive, so a
   * second call sees what the first one wrote and must be refused.
   */
  function closer(over: Record<string, unknown> = {}) {
    const row: any = {
      id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1',
      releasedAt: null, driverBackAtOfficeAt: null, endOdoAt: null,
      startOdoKm: 341626, startOdoAt: endedAgo(240), driverArrivedAt: endedAgo(230),
      estimatedReturnAt: null,
      request: { docNumber: 'CAR-202611-0039', requesterId: 'u-req' },
      vehicle: { id: 'v1', vehicleNo: '9F1213', currentMileage: 341000 },
      driver: { id: 'd1', name: 'Naing Naing Tun', telegramChatId: 'chat-driver' },
      carRequest: { endDate: endedAgo(180) },
      trip: null,
      ...over,
    };
    const ops: Array<[string, any]> = [];
    const audits: any[] = [];
    const notes: any[] = [];
    const chats: string[] = [];
    const prisma: any = {
      carAssignment: {
        findUnique: async () => ({ ...row }),
        update: async (p: any) => { ops.push(['carAssignment.update', p.data]); Object.assign(row, p.data); return {}; },
        count: async () => 0,
      },
      carTrip: { update: async (p: any) => { ops.push(['carTrip.update', p.data]); return {}; } },
      vehicle: { update: async (p: any) => { ops.push(['vehicle.update', p.data]); return {}; } },
      driver: { update: async (p: any) => { ops.push(['driver.update', p.data]); return {}; } },
      carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p.data]); return {}; } },
      requestDocument: { update: async (p: any) => { ops.push(['requestDocument.update', p.data]); return {}; } },
      $transaction: async (fn: any) => fn(prisma),
    };
    const svc: any = new CarsService(
      prisma,
      { usersWithPermissions: async () => ['u-admin', 'u-actor'] } as any,
      {} as any,
      { notify: async (p: any) => { notes.push(p); return {}; } } as any,
      { log: async (p: any) => { audits.push(p); return {}; } } as any,
      { sendRaw: async (_chat: string, text: string) => { chats.push(text); }, mirrorToUser: async () => ({}) } as any,
      {} as any,
      { publish: () => undefined } as any,
    );
    return { svc, row, ops, audits, notes, chats };
  }

  await test('closeTripManually: records the BACK km, frees the car, keeps the missing tap missing', async () => {
    const t = closer();
    const res = await t.svc.closeTripManually(
      'r1',
      { endOdoKm: 341651, reason: 'driver phoned the reading in' },
      { userId: 'u-admin', username: 'admin' },
    );
    const asg = t.ops.find((o) => o[0] === 'carAssignment.update')![1];
    assert.strictEqual(asg.endOdoKm, 341651);
    assert.ok(asg.endOdoAt instanceof Date, 'the reading carries a capture time');
    assert.ok(asg.releasedAt instanceof Date, 'the assignment leaves the live set');
    assert.strictEqual(asg.driverBackAtOfficeAt, undefined, 'the driver never tapped — the miss stays visible');

    const veh = t.ops.find((o) => o[0] === 'vehicle.update')![1];
    assert.strictEqual(veh.status, 'AVAILABLE', 'the car returns to the pool');
    assert.strictEqual(veh.currentMileage, 341651, 'the fleet number follows the reading');
    assert.ok(t.ops.some((o) => o[0] === 'carRequest.update' && o[1].status === 'COMPLETED'));
    assert.ok(t.ops.some((o) => o[0] === 'requestDocument.update' && o[1].status === 'COMPLETED'));

    const odo = t.audits.filter((a) => a.action === 'CAR_ODOMETER_RECORDED');
    assert.strictEqual(odo.length, 1, 'exactly one BACK odometer audit');
    assert.strictEqual(odo[0].newValue.stage, 'BACK');
    assert.strictEqual(odo[0].newValue.source, 'ADMIN_MANUAL');
    assert.strictEqual(odo[0].newValue.photo, false);
    const closed = t.audits.filter((a) => a.action === 'CAR_TRIP_MANUALLY_CLOSED');
    assert.strictEqual(closed.length, 1);
    assert.strictEqual(closed[0].newValue.endOdoKm, 341651);
    assert.strictEqual(closed[0].newValue.minutesOver, 180);

    assert.strictEqual(t.notes.length, 1, 'the requester is told once');
    assert.strictEqual(t.chats.length, 1, 'the driver is told on Telegram');
    assert.match(t.chats[0], /341,651 km/);
    assert.strictEqual(res.driverBackAtOffice, false);
  });

  await test('closeTripManually: a second call is a 409, not a second write', async () => {
    const t = closer();
    await t.svc.closeTripManually('r1', { endOdoKm: 341651, reason: 'phoned in' }, { userId: 'u-admin', username: 'admin' });
    const before = t.ops.length;
    await assert.rejects(
      () => t.svc.closeTripManually('r1', { endOdoKm: 341700, reason: 'again' }, { userId: 'u-admin', username: 'admin' }),
      /already closed/,
    );
    assert.strictEqual(t.ops.length, before, 'the second call writes nothing');
  });

  await test('closeTripManually: an estimated reading without a reason is rejected', async () => {
    const t = closer();
    await assert.rejects(
      () => t.svc.closeTripManually('r1', { endOdoKm: 341651, estimated: true, reason: 'x' }, { userId: 'u-admin', username: 'admin' }),
      /needs a reason/,
    );
    assert.strictEqual(t.ops.length, 0);
  });

  await test('closeTripManually: a return km below the departure reading is rejected', async () => {
    const t = closer();
    await assert.rejects(
      () => t.svc.closeTripManually('r1', { endOdoKm: 341000 }, { userId: 'u-admin', username: 'admin' }),
      /cannot be less than/,
    );
    assert.strictEqual(t.ops.length, 0);
  });

  await test('closeTripManually: a STARTED trip cannot close below its trip-row start km', async () => {
    // the departure number of a STARTED trip is carTrips.startMileage, not the
    // assignment capture columns — the guard must read both
    const t = closer({ startOdoKm: null, startOdoAt: null, trip: { id: 't1', status: 'STARTED', startMileage: 341626 } });
    await assert.rejects(
      () => t.svc.closeTripManually('r1', { endOdoKm: 341600 }, { userId: 'u-admin', username: 'admin' }),
      /cannot be less than/,
    );
    assert.strictEqual(t.ops.length, 0);
  });

  await test('closeTripManually: a return km above MAX_TRIP_KM (200 km) is rejected without a write', async () => {
    const t = closer();
    await assert.rejects(
      () => t.svc.closeTripManually('r1', { endOdoKm: 341827 }, { userId: 'u-admin', username: 'admin' }),
      /more than 200 km above the departure reading/,
    );
    assert.strictEqual(t.ops.length, 0, 'no assignment/vehicle/request write');
    assert.strictEqual(t.audits.length, 0, 'no odometer or manual-close audit');
  });

  await test('closeTripManually: exactly +200 km above departure is still accepted', async () => {
    const t = closer();
    await t.svc.closeTripManually('r1', { endOdoKm: 341826 }, { userId: 'u-admin', username: 'admin' });
    const asg = t.ops.find((o) => o[0] === 'carAssignment.update')![1];
    assert.strictEqual(asg.endOdoKm, 341826, 'the 200 km boundary is inclusive');
  });

  await test('closeTripManually: STARTED trip upper bound uses trip-row start mileage', async () => {
    const t = closer({ startOdoKm: null, startOdoAt: null, trip: { id: 't1', status: 'STARTED', startMileage: 341626 } });
    await assert.rejects(
      () => t.svc.closeTripManually('r1', { endOdoKm: 341827 }, { userId: 'u-admin', username: 'admin' }),
      /more than 200 km above the departure reading/,
    );
    assert.strictEqual(t.ops.length, 0);
  });

  await test('CloseTripModal: warns about and blocks a return km above MAX_TRIP_KM', async () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../../frontend/src/components/CloseTripModal.tsx'), 'utf8');
    assert.match(src, /const MAX_TRIP_KM = 200/);
    assert.match(src, /value > departureKm \+ MAX_TRIP_KM/);
    assert.match(src, /Manual close cannot accept a trip over/);
    assert.match(src, /const kmOk = baseOk && !below && !tooFar/);
    assert.match(src, /disabled=\{saving \|\| !kmOk \|\| !reasonOk\}/);
  });

  await test('closeTripManually: a ride that never left cannot be closed this way', async () => {
    const t = closer({ startOdoKm: null, startOdoAt: null, driverArrivedAt: null });
    await assert.rejects(
      () => t.svc.closeTripManually('r1', { endOdoKm: 341651 }, { userId: 'u-admin', username: 'admin' }),
      /no ride to close/,
    );
  });

  await test('closeTripManually: a STARTED trip row closes through the same close-out', async () => {
    const t = closer({ trip: { id: 't1', status: 'STARTED' } });
    await t.svc.closeTripManually('r1', { endOdoKm: 341651 }, { userId: 'u-admin', username: 'admin' });
    const trip = t.ops.find((o) => o[0] === 'carTrip.update')![1];
    assert.strictEqual(trip.status, 'COMPLETED');
    assert.strictEqual(trip.endMileage, 341651);
  });

  // ------------------------------------------------------------------ summary
  // ------------------------------------------- 6) #8/#9 with real mirror rows
  await test('releaseExpired: the sweep filter excludes a STARTED trip — a READY-only ride waits for admin', async () => {
    // Once Ready writes the mirror row, the ride must never be swept: the
    // janitor's filter only considers trip null / NOT_STARTED.
    const t = sweep();
    await t.svc.releaseExpired();
    const w: any = t.sweepWhere();
    const tripArm = (w.AND as any[]).find((c) => c.OR?.some((o: any) => 'trip' in o));
    assert.deepStrictEqual(tripArm, { OR: [{ trip: null }, { trip: { status: 'NOT_STARTED' } }] });
  });

  await test('liveRideWhere: STARTED trip and out-on-road are ONE filter, never two counts', () => {
    assert.strictEqual(liveRideWhere.releasedAt, null);
    assert.strictEqual(liveRideWhere.OR.length, 2, 'one OR — a row matching both arms is still one row');
    assert.deepStrictEqual(liveRideWhere.OR[0], { trip: { status: 'STARTED' } });
    assert.strictEqual(liveRideWhere.OR[1], outOnRoadWhere, 'the evidence arm is the shared object, not a copy');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.error(failures.map((f) => `  ✗ ${f}`).join('\n'));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exit(1);
});
