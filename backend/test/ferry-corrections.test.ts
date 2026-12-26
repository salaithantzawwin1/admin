/**
 * The P5 correction rules (docs/FERRY_TRIP_PLAN.md §12 P5) — the checks that
 * used to live only in a throwaway :8030 probe.
 *
 * This suite runs the REAL `FerryService` against an in-memory Prisma that obeys
 * the same query shapes, so the rules themselves are under test (not a copy of
 * them):
 *
 *  - a wrong car must be free **for that window** — another ferry or an office
 *    assignment that overlaps the run is a contradiction, not a warning;
 *  - a corrected kilometre may not undercut the car's last reading, and a return
 *    may not fall below the departure;
 *  - nothing older than 30 days can be corrected or cancelled (D5);
 *  - the old car goes back to what its remaining readings say (or keeps the last
 *    number it showed when the moved reading was its only one — never wiped), the
 *    new car takes the highest reading it now owns;
 *  - a cancelled trip keeps its row and photos, frees the car and driver and
 *    contributes no reading; every correction is audited and the driver is told.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-corrections.test.ts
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

const { FerryService } = require('../src/cars/ferry.service');

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const ACTOR = { userId: 'u-admin', username: 'sysadmin' };

/** Just enough of Prisma's `where` to run the service's own queries. */
function matches(row: any, where: any): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    if (key === 'OR') {
      if (!(cond as any[]).some((w) => matches(row, w))) return false;
      continue;
    }
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      for (const [op, arg] of Object.entries(cond as any)) {
        if (op === 'not') {
          if (arg === null ? value == null : value === arg) return false;
        } else if (op === 'lt') {
          if (!(value != null && value < (arg as any))) return false;
        } else if (op === 'lte') {
          if (!(value != null && value <= (arg as any))) return false;
        } else if (op === 'gt') {
          if (!(value != null && value > (arg as any))) return false;
        } else if (op === 'gte') {
          if (!(value != null && value >= (arg as any))) return false;
        } else if (op === 'in') {
          if (!(arg as any[]).includes(value)) return false;
        }
      }
    } else if (cond === null ? value != null : value !== cond) return false;
  }
  return true;
}

function newest<T extends { getTime?: () => number }>(rows: any[], field: string): any[] {
  return [...rows].sort((a, b) => (b[field]?.getTime?.() ?? 0) - (a[field]?.getTime?.() ?? 0));
}

function maxOf(rows: any[], field: string) {
  const values = rows.map((r) => r[field]).filter((v) => v != null);
  return values.length ? Math.max(...values) : null;
}

/** An in-memory Prisma plus the ferry service wired to it. */
function makeWorld() {
  const world: any = { drivers: [], vehicles: [], trips: [], assignments: [], audit: [], sent: [], seq: 0 };

  world.driver = (id: string, seed: any = {}) => {
    const row = { id, name: 'Driver ' + id, status: 'AVAILABLE', telegramChatId: 'chat-' + id, ...seed };
    world.drivers.push(row);
    return row;
  };
  world.vehicle = (id: string, seed: any = {}) => {
    const row = { id, vehicleNo: 'CAR-' + id.toUpperCase(), brandModel: 'Hiace', currentMileage: 0, status: 'AVAILABLE', ...seed };
    world.vehicles.push(row);
    return row;
  };
  world.trip = (seed: any = {}) => {
    const row = {
      id: 'trip-' + ++world.seq,
      status: 'CLOSED',
      startedAt: ago(3),
      endedAt: ago(2),
      startOdoKm: 1000,
      endOdoKm: 1042,
      startOdoPhoto: 'start.jpg',
      endOdoPhoto: 'end.jpg',
      note: null,
      correctedAt: null,
      correctionNote: null,
      ...seed,
    };
    world.trips.push(row);
    return row;
  };

  const prisma: any = {
    ferryTrip: {
      findUnique: async ({ where }: any) => {
        const trip = world.trips.find((t: any) => t.id === where.id);
        if (!trip) return null;
        return {
          ...trip,
          vehicle: world.vehicles.find((v: any) => v.id === trip.vehicleId) ?? null,
          driver: world.drivers.find((d: any) => d.id === trip.driverId) ?? null,
        };
      },
      findFirst: async ({ where, orderBy }: any = {}) => {
        let rows = world.trips.filter((t: any) => matches(t, where));
        if (orderBy?.endedAt === 'desc') rows = newest(rows, 'endedAt');
        return rows[0] ?? null;
      },
      update: async ({ where, data }: any) => {
        const trip = world.trips.find((t: any) => t.id === where.id);
        Object.assign(trip, data);
        return trip;
      },
      aggregate: async ({ where }: any) => ({
        _max: { endOdoKm: maxOf(world.trips.filter((t: any) => matches(t, where)), 'endOdoKm') },
      }),
      count: async () => 0,
    },
    carAssignment: {
      findMany: async ({ where }: any = {}) => world.assignments.filter((a: any) => matches(a, where)),
      findFirst: async ({ where, orderBy }: any = {}) => {
        let rows = world.assignments.filter((a: any) => matches(a, where));
        if (orderBy?.endOdoAt === 'desc') rows = newest(rows, 'endOdoAt');
        return rows[0] ?? null;
      },
      aggregate: async ({ where }: any) => ({
        _max: { endOdoKm: maxOf(world.assignments.filter((a: any) => matches(a, where)), 'endOdoKm') },
      }),
    },
    vehicle: {
      findUnique: async ({ where }: any) => world.vehicles.find((v: any) => v.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const car = world.vehicles.find((v: any) => v.id === where.id);
        if (!car) throw new Error('vehicle not found: ' + where.id);
        Object.assign(car, data);
        return car;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = world.vehicles.filter((v: any) => matches(v, where));
        rows.forEach((v: any) => Object.assign(v, data));
        return { count: rows.length };
      },
    },
    // releaseVehicle now asks whether the car is still booked for a later trip
    carRequest: { findFirst: async () => null },
    auditLog: {
      findMany: async ({ where, orderBy }: any = {}) => {
        let rows = world.audit.filter((a: any) => matches(a, where));
        if (orderBy?.createdAt === 'desc') {
          rows = [...rows].sort((a: any, b: any) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0));
        }
        return rows.map((a: any) => ({ ...a }));
      },
    },
    driver: {
      findUnique: async ({ where }: any) => world.drivers.find((d: any) => d.id === where.id) ?? null,
      updateMany: async ({ where, data }: any) => {
        const rows = world.drivers.filter((d: any) => matches(d, where));
        rows.forEach((d: any) => Object.assign(d, data));
        return { count: rows.length };
      },
    },
  };

  const audit = {
    log: async (entry: any) =>
      void world.audit.push({ createdAt: new Date(), ...entry }),
  };
  let photoCalls = 0;
  const capture = {
    kmOf: (km: any) => Number(km),
    storePhoto: async () => {
      photoCalls += 1;
      return { stored: 'unused.jpg' };
    },
    stageOf: (s: string) => s,
  };
  const telegram = {
    sendRaw: async (chat: string, text: string) => {
      world.sent.push({ chat, text });
      return true;
    },
  };

  world.prisma = prisma;
  world.svc = new FerryService(prisma, audit, capture, telegram);
  world.photoCalls = () => photoCalls;
  return world;
}

/** The two-car world almost every check needs. */
function world() {
  const w = makeWorld();
  w.driver('d1');
  w.vehicle('a', { currentMileage: 1042, status: 'IN_USE' });
  w.vehicle('b');
  w.vehicle('c');
  w.trip0 = w.trip({ driverId: 'd1', vehicleId: 'a' });
  return w;
}

async function main() {
  // ---------------------------------------------------------------- window overlap
  await test('a car out on an office assignment in that window cannot be the corrected car', async () => {
    const w = world();
    w.assignments.push({ id: 'asg-1', vehicleId: 'b', assignedAt: ago(4), releasedAt: ago(1), endOdoKm: 500, endOdoAt: ago(1), request: { status: 'IN_PROGRESS', carRequest: { startDate: ago(4), endDate: ago(1) } } });

    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { vehicleId: 'b', note: 'wrong car' }, ACTOR),
      /was out on an assignment in that window/,
    );
    assert.strictEqual(w.trip0.vehicleId, 'a', 'a refused correction changes nothing');
    assert.strictEqual(w.audit.length, 0, 'and writes no audit entry');
  });

  await test('a car with another ferry trip overlapping the run is refused too', async () => {
    const w = world();
    w.vehicle('b', { currentMileage: 600 });
    w.trip({ driverId: 'd1', vehicleId: 'b', startedAt: ago(2.5), endedAt: ago(1.5), startOdoKm: 550, endOdoKm: 600 });

    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { vehicleId: 'b', note: 'wrong car' }, ACTOR),
      /already has a ferry trip in that window/,
    );
  });

  await test('a ferry that ended before the run began does not block the correction', async () => {
    const w = world();
    w.vehicle('b', { currentMileage: 600 });
    w.trip({ driverId: 'd1', vehicleId: 'b', startedAt: ago(9), endedAt: ago(6), startOdoKm: 550, endOdoKm: 600 });

    const saved = await w.svc.correct(w.trip0.id, { vehicleId: 'b', note: 'wrong car' }, ACTOR);
    assert.strictEqual(saved.vehicleId, 'b');
  });

  await test('a car that is off the road is not a correction target', async () => {
    const w = world();
    w.vehicles.find((v: any) => v.id === 'b').status = 'UNDER_MAINTENANCE';

    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { vehicleId: 'b', note: 'wrong car' }, ACTOR),
      /UNDER_MAINTENANCE/,
    );
  });

  // ---------------------------------------------------------------- both cars re-derived
  await test('the move re-derives both cars: the old one drops to its remaining reading, the new one takes it', async () => {
    const w = world();
    w.trip({ driverId: 'd1', vehicleId: 'a', startedAt: ago(9), endedAt: ago(6), startOdoKm: 860, endOdoKm: 900 });
    w.vehicle('a', { currentMileage: 1042 });

    const saved = await w.svc.correct(w.trip0.id, { vehicleId: 'c', note: 'wrong car' }, ACTOR);

    assert.strictEqual(saved.vehicleId, 'c');
    const oldCar = w.vehicles.find((v: any) => v.id === 'a');
    const newCar = w.vehicles.find((v: any) => v.id === 'c');
    assert.strictEqual(oldCar.currentMileage, 900, 'the old car keeps only the readings it still owns');
    assert.strictEqual(newCar.currentMileage, 1042, 'the new car takes the highest reading it now owns');
    assert.strictEqual(w.trip0.startOdoPhoto, 'start.jpg', 'the photos travel with the trip');
    assert.strictEqual(w.trip0.endOdoPhoto, 'end.jpg');
  });

  await test('the moved reading was the old car’s only one → it keeps the last number it showed, and the trip is audited with both plates', async () => {
    const w = world();
    const saved = await w.svc.correct(w.trip0.id, { vehicleId: 'c', note: 'wrong car' }, ACTOR);

    assert.strictEqual(saved.vehicleId, 'c');
    assert.strictEqual(
      w.vehicles.find((v: any) => v.id === 'a').currentMileage,
      1042,
      'the old car keeps the last number it showed when nothing else is left',
    );
    const entry = w.audit.at(-1);
    assert.strictEqual(entry.action, 'FERRY_TRIP_CORRECTED');
    assert.strictEqual(entry.oldValue.vehicleNo, 'CAR-A');
    assert.strictEqual(entry.newValue.vehicleNo, 'CAR-C');
    assert.strictEqual(entry.newValue.note, 'wrong car');
    assert.deepStrictEqual(entry.oldValue.startOdoKm, 1000);
    assert.deepStrictEqual(entry.newValue.endOdoKm, 1042);
    assert.strictEqual(w.sent.length, 1, 'the driver — and only the driver — is told');
    assert.strictEqual(w.sent[0].chat, 'chat-d1');
    assert.ok(w.sent[0].text.includes('✏️'));
  });

  await test('a hand-entered mileage is not wiped when the car has no readings left', async () => {
    const w = world();
    w.vehicles.find((v: any) => v.id === 'a').currentMileage = 5000;

    await w.svc.correct(w.trip0.id, { vehicleId: 'c', note: 'wrong car' }, ACTOR);

    assert.strictEqual(w.vehicles.find((v: any) => v.id === 'a').currentMileage, 5000, '5000 did not come from this run');
  });

  await test('an OPEN trip moved to another car holds that car (and frees the old one)', async () => {
    const w = world();
    w.trip0.status = 'OPEN';
    w.trip0.endedAt = null;
    w.trip0.endOdoKm = null;
    w.trip0.endOdoPhoto = null;

    await w.svc.correct(w.trip0.id, { vehicleId: 'c', note: 'wrong car' }, ACTOR);

    assert.strictEqual(w.vehicles.find((v: any) => v.id === 'c').status, 'IN_USE');
    assert.strictEqual(w.vehicles.find((v: any) => v.id === 'a').status, 'AVAILABLE');
  });

  // ---------------------------------------------------------------- monotonic kilometres
  await test('a corrected departure below the car’s last reading is refused', async () => {
    const w = world();
    w.trip({ driverId: 'd1', vehicleId: 'a', startedAt: ago(30), endedAt: ago(28), startOdoKm: 940, endOdoKm: 980, status: 'CLOSED' });

    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { startOdoKm: 950, note: 'typo' }, ACTOR),
      /below the car's last reading \(980 km\)/,
    );
  });

  await test('a return below the departure is refused', async () => {
    const w = world();
    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { endOdoKm: 990, note: 'typo' }, ACTOR),
      /cannot be less than the departure reading/,
    );
  });

  await test('after a car change the baseline is the NEW car’s last reading', async () => {
    const w = world();
    w.vehicle('c', { currentMileage: 2000 });
    w.trip({ driverId: 'd1', vehicleId: 'c', startedAt: ago(40), endedAt: ago(38), startOdoKm: 1950, endOdoKm: 2000, status: 'CLOSED' });

    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { vehicleId: 'c', startOdoKm: 1500, endOdoKm: 1600, note: 'wrong car' }, ACTOR),
      /Departure reading \(1,500 km\) is below the car's last reading \(2,000 km\)/
    );

    const saved = await w.svc.correct(w.trip0.id, { vehicleId: 'c', startOdoKm: 2010, endOdoKm: 2050, note: 'wrong car' }, ACTOR);
    assert.strictEqual(saved.vehicleId, 'c');
    assert.strictEqual(saved.startOdoKm, 2010);
    assert.strictEqual(saved.distanceKm, 40);
    assert.strictEqual(w.vehicles.find((v: any) => v.id === 'c').currentMileage, 2050);
  });

  await test('a correction that changes nothing is refused instead of writing an empty audit entry', async () => {
    const w = world();
    await assert.rejects(() => w.svc.correct(w.trip0.id, { note: 'nothing' }, ACTOR), /Nothing to correct/);
    assert.strictEqual(w.audit.length, 0);
  });

  await test('a correction without a note is refused (D5: every fix carries a reason)', async () => {
    const w = world();
    await assert.rejects(() => w.svc.correct(w.trip0.id, { vehicleId: 'c', note: ' ' }, ACTOR), /needs a short note/);
  });

  // ---------------------------------------------------------------- 30-day window (D5)
  await test('nothing older than 30 days can be corrected', async () => {
    const w = world();
    w.trip0.startedAt = new Date(Date.now() - 31 * 24 * HOUR);
    await assert.rejects(() => w.svc.correct(w.trip0.id, { vehicleId: 'c', note: 'late fix' }, ACTOR), /Only the last 30 days/);
  });

  await test('nothing older than 30 days can be cancelled either', async () => {
    const w = world();
    w.trip0.startedAt = new Date(Date.now() - 31 * 24 * HOUR);
    await assert.rejects(() => w.svc.cancel(w.trip0.id, 'late cancel', ACTOR), /Only the last 30 days/);
  });

  await test('a trip 29 days old is still inside the window', async () => {
    const w = world();
    w.trip0.startedAt = new Date(Date.now() - 29 * 24 * HOUR);
    const saved = await w.svc.correct(w.trip0.id, { vehicleId: 'c', note: 'late fix' }, ACTOR);
    assert.strictEqual(saved.correctedAt instanceof Date, true);
  });

  // ---------------------------------------------------------------- cancel (P5.3)
  await test('cancel keeps the row and photos, frees car and driver, and contributes no reading', async () => {
    const w = world();
    w.driver('d1', { status: 'ON_TRIP' });

    const saved = await w.svc.cancel(w.trip0.id, 'duplicate start', ACTOR);

    assert.strictEqual(saved.status, 'CANCELLED');
    assert.strictEqual(saved.startOdoPhoto, 'start.jpg', 'the evidence stays on the row');
    assert.strictEqual(saved.endOdoPhoto, 'end.jpg');
    assert.strictEqual(saved.correctionNote, 'duplicate start');
    assert.strictEqual(w.trips.length, 1, 'a cancelled trip is never deleted');
    const car = w.vehicles.find((v: any) => v.id === 'a');
    assert.strictEqual(car.status, 'AVAILABLE');
    assert.strictEqual(car.currentMileage, 1042, 'a cancelled run leaves the car’s own mileage where it was');
    assert.strictEqual(w.drivers[0].status, 'AVAILABLE');
    const entry = w.audit.at(-1);
    assert.strictEqual(entry.action, 'FERRY_TRIP_CANCELLED');
    assert.strictEqual(entry.newValue.note, 'duplicate start');
    assert.ok(w.sent[0].text.includes('ပယ်ဖျက်'), 'the driver is told in Burmese');
  });

  await test('cancel needs a note and refuses an already cancelled trip', async () => {
    const w = world();
    await assert.rejects(() => w.svc.cancel(w.trip0.id, 'x', ACTOR), /needs a short note/);
    await w.svc.cancel(w.trip0.id, 'duplicate start', ACTOR);
    await assert.rejects(() => w.svc.cancel(w.trip0.id, 'again', ACTOR), /already cancelled/);
  });

  await test('a cancelled trip cannot be corrected afterwards', async () => {
    const w = world();
    await w.svc.cancel(w.trip0.id, 'duplicate start', ACTOR);
    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { vehicleId: 'c', note: 'wrong car' }, ACTOR),
      /cancelled ferry trip cannot be corrected/,
    );
  });

  await test('an unknown trip is a 404, not a silent no-op', async () => {
    const w = world();
    await assert.rejects(() => w.svc.correct('nope', { vehicleId: 'c', note: 'wrong car' }, ACTOR), /Ferry trip not found/);
    await assert.rejects(() => w.svc.cancel('nope', 'duplicate start', ACTOR), /Ferry trip not found/);
  });

  // ---------------------------------------------------------------- end by admin
  await test('Administration can end an OPEN trip without inventing a reading', async () => {
    const w = world();
    w.driver('d1', { status: 'ON_TRIP' });
    w.trip0.status = 'OPEN';
    w.trip0.endedAt = null;
    w.trip0.endOdoKm = null;
    w.trip0.endOdoPhoto = null;

    const saved = await w.svc.endByAdmin(w.trip0.id, 'driver went home, no return sent', ACTOR);

    assert.strictEqual(saved.status, 'CLOSED');
    assert.strictEqual(saved.endOdoKm, null, 'no return reading is invented');
    assert.strictEqual(saved.startOdoKm, 1000, 'the real start reading is kept');
    assert.ok(saved.endedAt instanceof Date);
    assert.ok(String(saved.note).includes('driver went home, no return sent'));
    assert.strictEqual(w.vehicles.find((v: any) => v.id === 'a').status, 'AVAILABLE', 'the car is freed');
    assert.strictEqual(w.drivers[0].status, 'AVAILABLE', 'the driver is freed');
    const entry = w.audit.at(-1);
    assert.strictEqual(entry.action, 'FERRY_TRIP_ENDED');
    assert.strictEqual(entry.newValue.note, 'driver went home, no return sent');
    assert.strictEqual(entry.newValue.readingAdded, false);
    assert.strictEqual(w.sent[0].chat, 'chat-d1');
    assert.ok(w.sent[0].text.includes('ပိတ်'), 'the driver is told in Burmese');
  });

  await test('end needs a note and refuses a closed or cancelled trip', async () => {
    const w = world();
    await assert.rejects(() => w.svc.endByAdmin(w.trip0.id, ' ', ACTOR), /needs a short note/);
    // trip0 is CLOSED by default
    await assert.rejects(() => w.svc.endByAdmin(w.trip0.id, 'already back', ACTOR), /already closed/);
    w.trip0.status = 'CANCELLED';
    await assert.rejects(() => w.svc.endByAdmin(w.trip0.id, 'wrong state', ACTOR), /cannot be ended/);
  });

  await test('ending a trip that already holds a return number closes at endedAt and moves the car’s mileage', async () => {
    const w = world();
    w.trip0.status = 'OPEN';
    w.trip0.endedAt = null;
    w.trip0.endOdoKm = 1050; // typed without a photo: FERRY_END_RECORDED
    w.trip0.endOdoPhoto = null;
    const car = w.vehicles.find((v: any) => v.id === 'a');
    car.currentMileage = 1042;

    const saved = await w.svc.endByAdmin(w.trip0.id, 'return number was typed, no photo', ACTOR);

    assert.strictEqual(saved.status, 'CLOSED');
    assert.strictEqual(saved.endOdoKm, 1050, 'the reading it already held is kept');
    assert.ok(saved.endedAt instanceof Date, 'the return reading time is endedAt');
    assert.strictEqual(car.currentMileage, 1050, 'the car learns the newest reading');
    assert.strictEqual(w.audit.at(-1).newValue.mileageBumped, true);
  });

  await test('ending without a return number invents none and never moves the mileage', async () => {
    const w = world();
    w.trip0.status = 'OPEN';
    w.trip0.endedAt = null;
    w.trip0.endOdoKm = null;
    w.trip0.endOdoPhoto = null;
    const car = w.vehicles.find((v: any) => v.id === 'a');
    car.currentMileage = 1042;

    const saved = await w.svc.endByAdmin(w.trip0.id, 'phone died, no return sent', ACTOR);

    assert.strictEqual(saved.endOdoKm, null);
    assert.ok(saved.endedAt instanceof Date, 'endedAt is the close time even without a reading');
    assert.strictEqual(car.currentMileage, 1042, 'nothing to learn');
  });

  // ---------------------------------------------------------------- missing return on a CLOSED trip
  await test('a CLOSED trip ended without a return reading can be corrected with the missing return km', async () => {
    const w = world();
    w.trip0.status = 'CLOSED';
    w.trip0.endedAt = ago(2);
    w.trip0.startOdoKm = 1000;
    w.trip0.endOdoKm = null;
    w.trip0.endOdoPhoto = null;
    const car = w.vehicles.find((v: any) => v.id === 'a');
    car.currentMileage = 1000;

    // the Edit km dialog sends both drafts; Start km is unchanged
    const saved = await w.svc.correct(w.trip0.id, { startOdoKm: 1000, endOdoKm: 1042, note: 'return reading was missing' }, ACTOR);

    assert.strictEqual(saved.status, 'CLOSED');
    assert.strictEqual(saved.startOdoKm, 1000);
    assert.strictEqual(saved.endOdoKm, 1042, 'the missing return reading is recorded');
    assert.strictEqual(saved.distanceKm, 42, 'distance is derived from the new reading');
    assert.strictEqual(saved.correctionNote, 'return reading was missing');
    assert.ok(saved.correctedAt instanceof Date);
    assert.strictEqual(car.currentMileage, 1042, 'the car learns the newly recorded return reading');
    const entry = w.audit.at(-1);
    assert.strictEqual(entry.action, 'FERRY_TRIP_CORRECTED');
    assert.strictEqual(entry.oldValue.endOdoKm, null);
    assert.strictEqual(entry.newValue.endOdoKm, 1042);
    assert.strictEqual(entry.newValue.note, 'return reading was missing');
    assert.ok(w.sent[0].text.includes('1,042'), 'the driver is told the corrected reading');
  });

  await test('an older CLOSED trip with later readings on the same car still accepts its missing return km', async () => {
    const w = makeWorld();
    w.driver('d1');
    const car = w.vehicle('a', { currentMileage: 1300, status: 'IN_USE' });
    w.trip({ driverId: 'd1', vehicleId: 'a', startedAt: ago(60), endedAt: ago(59), startOdoKm: 800, endOdoKm: 900 });
    const older = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      startedAt: ago(50),
      endedAt: ago(49),
      startOdoKm: 1000,
      endOdoKm: null,
      endOdoPhoto: null,
    });
    // later readings on the same car: a ferry trip and an office assignment
    w.trip({ driverId: 'd1', vehicleId: 'a', startedAt: ago(10), endedAt: ago(9), startOdoKm: 1200, endOdoKm: 1250 });
    w.assignments.push({ id: 'asg-later', vehicleId: 'a', assignedAt: ago(8), releasedAt: ago(7), endOdoKm: 1300, endOdoAt: ago(7) });

    const saved = await w.svc.correct(older.id, { startOdoKm: 1000, endOdoKm: 1042, note: 'older return reading was missing' }, ACTOR);

    assert.strictEqual(saved.id, older.id);
    assert.strictEqual(saved.endOdoKm, 1042, 'the older trip gets its missing reading despite later readings');
    assert.strictEqual(saved.distanceKm, 42);
    assert.strictEqual(car.currentMileage, 1300, 'the car keeps the highest later reading');
    const entry = w.audit.at(-1);
    assert.strictEqual(entry.recordId, older.id);
    assert.strictEqual(entry.action, 'FERRY_TRIP_CORRECTED');
    assert.strictEqual(entry.oldValue.endOdoKm, null);
    assert.strictEqual(entry.newValue.endOdoKm, 1042);
  });

  // ---------------------------------------------------------------- no orphan photos
  await test('a departure number below the last reading is refused before its photo is written', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: null,
      endOdoKm: null,
      startOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachStart(open.id, { km: 100, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /below the last recorded return/,
    );
    assert.strictEqual(w.photoCalls(), 0, 'the rejected photo never reaches the volume');
    assert.strictEqual(open.startOdoPhoto, null, 'and the row is untouched');
  });

  await test('a return below the departure is refused before its photo is written', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachEnd(open.id, { km: 900, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /cannot be less than the departure reading/,
    );
    assert.strictEqual(w.photoCalls(), 0, 'the rejected photo never reaches the volume');
    assert.strictEqual(open.endOdoPhoto, null);
  });

  await test('a departure number exactly 200 km above the last return is accepted', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: null,
      endOdoKm: null,
      startOdoPhoto: null,
    });

    await w.svc.attachStart(open.id, { km: 1242, photo: { buffer: Buffer.from('photo') } }, ACTOR);
    assert.strictEqual(open.startOdoKm, 1242);
    assert.strictEqual(open.startOdoPhoto, 'unused.jpg', 'the accepted photo is stored on the row');
    assert.strictEqual(w.photoCalls(), 1, 'the accepted photo reaches the volume');
  });

  await test('a departure number 201 km above the last return is refused before its photo is written', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: null,
      endOdoKm: null,
      startOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachStart(open.id, { km: 1243, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /more than 200 km above the last recorded return/,
    );
    assert.strictEqual(w.photoCalls(), 0, 'the rejected photo never reaches the volume');
    assert.strictEqual(open.startOdoPhoto, null, 'and the row is untouched');
    assert.strictEqual(open.rejectedOdoStage, 'START');
    assert.strictEqual(open.rejectedOdoKm, 1243);
  });

  await test('a return number exactly 200 km above the departure is accepted', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    await w.svc.attachEnd(open.id, { km: 1200, photo: { buffer: Buffer.from('photo') } }, ACTOR);
    assert.strictEqual(open.endOdoKm, 1200);
    assert.strictEqual(open.endOdoPhoto, 'unused.jpg', 'the accepted photo is stored on the row');
    assert.strictEqual(open.status, 'CLOSED');
    assert.strictEqual(w.photoCalls(), 1, 'the accepted photo reaches the volume');
  });

  await test('a return number 201 km above the departure is refused before its photo is written', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachEnd(open.id, { km: 1201, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /more than 200 km above the departure reading/,
    );
    assert.strictEqual(w.photoCalls(), 0, 'the rejected photo never reaches the volume');
    assert.strictEqual(open.endOdoPhoto, null);
    assert.strictEqual(open.rejectedOdoStage, 'END');
  });

  await test('a corrected departure more than 200 km above the car’s last reading is refused', async () => {
    const w = world();
    w.trip({ driverId: 'd1', vehicleId: 'a', startedAt: ago(30), endedAt: ago(28), startOdoKm: 940, endOdoKm: 980, status: 'CLOSED' });
    w.trip0.endOdoKm = 1500;

    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { startOdoKm: 1181, note: 'typo' }, ACTOR),
      /more than 200 km above the car's last reading \(980 km\)/,
    );
  });

  await test('a corrected return more than 200 km above the departure is refused', async () => {
    const w = world();
    await assert.rejects(
      () => w.svc.correct(w.trip0.id, { endOdoKm: 1201, note: 'typo' }, ACTOR),
      /more than 200 km above the departure reading \(1,000 km\)/,
    );
  });

  // ------------------------------------------------- refused readings stay visible
  await test('a refused return reading is kept on the row with its reason and time', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachEnd(open.id, { km: 900, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /cannot be less than the departure reading/,
    );
    assert.strictEqual(open.rejectedOdoStage, 'END');
    assert.strictEqual(open.rejectedOdoKm, 900, 'the number the driver sent is kept');
    assert.match(open.rejectedOdoReason, /cannot be less than the departure reading/);
    assert.ok(open.rejectedOdoAt instanceof Date, 'and when it arrived');
    assert.strictEqual(open.rejectedOdoResolvedAt, null, 'still unresolved');
    assert.strictEqual(open.endOdoKm, null, 'the trip itself is untouched');
  });

  await test('a refused departure reading is kept the same way', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: null,
      endOdoKm: null,
      startOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachStart(open.id, { km: 100, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /below the last recorded return/,
    );
    assert.strictEqual(open.rejectedOdoStage, 'START');
    assert.strictEqual(open.rejectedOdoKm, 100);
    assert.ok(open.rejectedOdoAt instanceof Date);
  });

  await test('a refused return reading writes a FERRY_END_REJECTED audit row', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachEnd(open.id, { km: 900, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /cannot be less than the departure reading/,
    );
    const row = w.audit.find((a: any) => a.action === 'FERRY_END_REJECTED');
    assert.ok(row, 'the refusal is in the audit trail');
    assert.strictEqual(row.recordId, open.id);
    assert.strictEqual(row.username, 'sysadmin');
    assert.strictEqual(row.newValue.km, 900);
    assert.match(row.newValue.reason, /cannot be less than the departure reading/);
  });

  await test('a reading recorded after the fix marks the refusal resolved', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachEnd(open.id, { km: 900, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /cannot be less than the departure reading/,
    );
    await w.svc.attachEnd(open.id, { km: 1200, photo: { buffer: Buffer.from('photo') } }, ACTOR);
    assert.strictEqual(open.endOdoKm, 1200);
    assert.ok(open.rejectedOdoResolvedAt instanceof Date, 'the refusal is now resolved');
    assert.strictEqual(open.rejectedOdoKm, 900, 'and the refused number stays on the record');
  });

  await test('getOne names who refused the kept reading and when, from its audit row', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    await assert.rejects(
      () => w.svc.attachEnd(open.id, { km: 900, photo: { buffer: Buffer.from('photo') } }, ACTOR),
      /cannot be less than the departure reading/,
    );
    const one = await w.svc.getOne(open.id);
    assert.strictEqual(one.rejectedBy, 'sysadmin', 'the panel can name the refusal');
    assert.ok(one.rejectedByAt, 'and its time');
    assert.ok(!Number.isNaN(new Date(one.rejectedByAt).getTime()));
  });

  await test('a refusal written by the bot actor names the trip driver, not "driver-telegram"', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
    });

    // the driver's own Telegram send: the bot refuses it under its actor name
    await assert.rejects(
      () => w.svc.attachEnd(open.id, { km: 900, photo: { buffer: Buffer.from('photo') } }, { username: 'driver-telegram' }),
      /cannot be less than the departure reading/,
    );
    const one = await w.svc.getOne(open.id);
    assert.strictEqual(one.rejectedBy, 'Driver d1 (Telegram)', 'the panel names the driver who sent the refused reading');
  });

  await test('an older refusal for a different number is not shown as the one on the row', async () => {
    const w = world();
    const open = w.trip({
      driverId: 'd1',
      vehicleId: 'a',
      status: 'OPEN',
      startedAt: ago(1),
      endedAt: null,
      startOdoKm: 1000,
      startOdoPhoto: 'start.jpg',
      endOdoKm: null,
      endOdoPhoto: null,
      rejectedOdoStage: 'END',
      rejectedOdoKm: 900,
      rejectedOdoReason: 'old reason',
      rejectedOdoAt: ago(1),
      rejectedOdoResolvedAt: null,
    });
    w.audit.push({
      createdAt: ago(1),
      userId: 'u-old',
      username: 'old-admin',
      action: 'FERRY_END_REJECTED',
      module: 'CARS',
      recordId: open.id,
      newValue: { stage: 'END', km: 800, reason: 'older refusal' },
    });

    const one = await w.svc.getOne(open.id);
    assert.strictEqual(one.rejectedBy, undefined, 'no row matches the kept 900 km reading');
    assert.strictEqual(one.rejectedByAt, undefined);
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
