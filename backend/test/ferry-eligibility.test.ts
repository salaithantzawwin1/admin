/**
 * Ferry eligibility, the car-side race and the release path (audit P1-2, P1-3).
 *
 * The rule under test: a car may take a ferry trip when it is IN SERVICE and
 * nothing LIVE holds it. `status = 'AVAILABLE'` is deliberately not the rule —
 * `assign()` sets IN_USE for a booking that starts tomorrow, and that car is
 * standing in the yard. The OPEN-trip race is a partial unique index, so the
 * second tap has to surface as a readable conflict, not a 500.
 *
 * Mock Prisma (just the reads these paths make), REAL FerryService and
 * FerryTelegramService.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-eligibility.test.ts
 */
const assert = require('assert');
const { listFerryFreeCars, releaseFerryVehicle } = require('../src/cars/ferry-availability.util');
const { Prisma } = require('@prisma/client');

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

const { FerryService } = require('../src/cars/ferry.service');
const { FerryTelegramService } = require('../src/cars/ferry-telegram.service');

/** Scalar equality and `{ notIn: [...] }` — the two shapes the services send. */
function match(row: any, where: any = {}): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR' || key === 'AND' || key === 'NOT') continue;
    const value = row[key];
    if (cond === null) {
      if (value != null) return false;
    } else if (cond && typeof cond === 'object') {
      if ('notIn' in cond) {
        if (value != null && (cond as any).notIn.includes(value)) return false;
      }
      // a date range or a relation filter is not part of what these checks read
    } else if (value !== cond) {
      return false;
    }
  }
  return true;
}

function makeWorld() {
  const world: any = {
    vehicles: [],
    drivers: [],
    trips: [],
    assignments: [],
    bookings: [],
    audits: [],
    sent: [],
    seq: 0,
    p2002: null,
  };

  world.vehicle = (id: string, seed: any = {}) => {
    const row = { id, vehicleNo: 'CAR-' + id.toUpperCase(), brandModel: 'Hiace', currentMileage: 0, status: 'AVAILABLE', ...seed };
    world.vehicles.push(row);
    return row;
  };
  world.driver = (id: string, seed: any = {}) => {
    const row = { id, name: 'Driver ' + id, status: 'AVAILABLE', telegramChatId: 'chat-' + id, ...seed };
    world.drivers.push(row);
    return row;
  };
  world.trip = (seed: any = {}) => {
    const row = { id: 'trip-' + ++world.seq, status: 'CLOSED', startedAt: new Date(), ...seed };
    world.trips.push(row);
    return row;
  };

  const prisma: any = {
    vehicle: {
      findMany: async ({ where }: any = {}) => world.vehicles.filter((v: any) => match(v, where)),
      findUnique: async ({ where }: any) => world.vehicles.find((v: any) => v.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const car = world.vehicles.find((v: any) => v.id === where.id);
        if (!car) throw new Error('vehicle not found: ' + where.id);
        Object.assign(car, data);
        return car;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = world.vehicles.filter((v: any) => match(v, where));
        rows.forEach((v: any) => Object.assign(v, data));
        return { count: rows.length };
      },
    },
    driver: {
      findUnique: async ({ where }: any) => world.drivers.find((d: any) => d.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const row = world.drivers.find((d: any) => d.id === where.id);
        if (!row) throw new Error('driver not found: ' + where.id);
        Object.assign(row, data);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = world.drivers.filter((d: any) => match(d, where));
        rows.forEach((d: any) => Object.assign(d, data));
        return { count: rows.length };
      },
    },
    ferryTrip: {
      findFirst: async ({ where }: any = {}) =>
        world.trips.find(
          (t: any) =>
            (where.id == null || t.id === where.id) &&
            (where.driverId == null || t.driverId === where.driverId) &&
            (where.vehicleId == null || t.vehicleId === where.vehicleId) &&
            (where.status == null || t.status === where.status),
        ) ?? null,
      findMany: async ({ where }: any = {}) =>
        world.trips.filter((t: any) => where.status == null || t.status === where.status),
      findUnique: async ({ where }: any) => {
        const trip = world.trips.find((t: any) => t.id === where.id);
        if (!trip) return null;
        return {
          ...trip,
          vehicle: world.vehicles.find((v: any) => v.id === trip.vehicleId) ?? null,
          driver: world.drivers.find((d: any) => d.id === trip.driverId) ?? null,
        };
      },
      create: async ({ data }: any) => {
        if (world.p2002) {
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test',
            meta: { target: world.p2002 === 'vehicle' ? ['vehicleId'] : ['driverId'] },
          });
        }
        const row = { id: 'trip-' + ++world.seq, status: 'OPEN', startedAt: new Date(), ...data };
        world.trips.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const trip = world.trips.find((t: any) => t.id === where.id);
        if (!trip) throw new Error('trip not found: ' + where.id);
        Object.assign(trip, data);
        return trip;
      },
    },
    carAssignment: {
      // every check these paths make is "is there a row for this car/driver at
      // all"; a released row is filtered out by the callers' tests themselves
      findFirst: async ({ where }: any = {}) =>
        world.assignments.find(
          (a: any) =>
            (where.vehicleId == null || a.vehicleId === where.vehicleId) &&
            (where.driverId == null || a.driverId === where.driverId),
        ) ?? null,
      findMany: async () => [],
      aggregate: async () => ({ _max: { endOdoKm: null } }),
    },
    carRequest: {
      findFirst: async ({ where }: any = {}) =>
        world.bookings.find((b: any) => where.vehicleId == null || b.vehicleId === where.vehicleId) ?? null,
    },
    auditLog: { create: async ({ data }: any) => void world.audits.push(data) },
    $transaction: async (fn: any) => fn(prisma),
  };

  const audit = { log: async (entry: any) => void world.audits.push(entry) };
  const capture = { kmOf: (km: any) => Number(km), storePhoto: async () => ({ stored: 'unused.jpg' }) };
  const telegram = {
    sendRaw: async (chat: string, text: string) => {
      world.sent.push({ chat, text });
      return true;
    },
  };
  world.prisma = prisma;
  world.svc = new FerryService(prisma, audit, capture, telegram);
  world.bot = new FerryTelegramService(prisma, {} as any, telegram, {} as any, {} as any);
  return world;
}

async function rejects(fn: () => Promise<unknown>, re: RegExp) {
  let message = '';
  try {
    await fn();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert.match(message, re, `expected a refusal matching ${re}, got "${message}"`);
}

async function main() {
  console.log('\nferry eligibility');

  await test('the picker offers an in-service car that is only reserved for a later car trip', async () => {
    const w = makeWorld();
    w.vehicle('v1', { status: 'IN_USE' }); // booked for 15:00 — still in the yard
    w.vehicle('v2', { status: 'UNDER_MAINTENANCE' });
    w.vehicle('v3', { status: 'OUT_OF_SERVICE' });
    w.vehicle('v4', { status: 'AVAILABLE' });
    w.trip({ vehicleId: 'v4', driverId: 'd9', status: 'OPEN' });

    const rows = await listFerryFreeCars(w.prisma);
    assert.deepStrictEqual(rows.map((r: any) => r.id), ['v1'], 'only the free, in-service car');
  });

  await test('startForDriver accepts a car held IN_USE for a later booking and reserves it', async () => {
    const w = makeWorld();
    w.driver('d1');
    w.vehicle('v1', { status: 'IN_USE' });

    const trip = await w.svc.startForDriver('d1', 'v1', { username: 'test' });
    assert.strictEqual(trip.status, 'OPEN');
    assert.strictEqual(w.vehicles[0].status, 'IN_USE');
    assert.strictEqual(w.drivers[0].status, 'ON_TRIP');
  });

  await test('startForDriver still refuses a car that is live on an assignment', async () => {
    const w = makeWorld();
    w.driver('d1');
    w.vehicle('v1', { status: 'IN_USE' });
    w.assignments.push({ id: 'a1', vehicleId: 'v1', driverId: 'd2' });

    await rejects(() => w.svc.startForDriver('d1', 'v1', { username: 'test' }), /out on an assignment right now/);
    assert.strictEqual(w.trips.length, 0, 'nothing was created');
  });

  await test('startForDriver refuses a car that is off the road', async () => {
    const w = makeWorld();
    w.driver('d1');
    w.vehicle('v1', { status: 'UNDER_MAINTENANCE' });

    await rejects(() => w.svc.startForDriver('d1', 'v1', { username: 'test' }), /under maintenance/);
  });

  await test('two simultaneous starts on one car: the vehicle index rejects the second', async () => {
    const w = makeWorld();
    w.driver('d1');
    w.vehicle('v1', { status: 'AVAILABLE' });
    w.p2002 = 'vehicle';

    await rejects(() => w.svc.startForDriver('d1', 'v1', { username: 'test' }), /only one open trip per car/);
  });

  await test('the driver index keeps its own message', async () => {
    const w = makeWorld();
    w.driver('d1');
    w.vehicle('v1', { status: 'AVAILABLE' });
    w.p2002 = 'driver';

    await rejects(() => w.svc.startForDriver('d1', 'v1', { username: 'test' }), /only one open trip is allowed/);
  });

  await test('ending a ferry trip keeps a car reserved for a later request', async () => {
    const w = makeWorld();
    w.vehicle('v1', { status: 'IN_USE' });
    w.bookings.push({ requestId: 'r1', vehicleId: 'v1', endDate: new Date(Date.now() + 3 * 3600_000) });

    await releaseFerryVehicle(w.prisma, 'v1');
    assert.strictEqual(w.vehicles[0].status, 'IN_USE', 'still committed to the 15:00 trip');
  });

  await test('ending a ferry trip frees a car with nothing left on it', async () => {
    const w = makeWorld();
    w.vehicle('v1', { status: 'IN_USE' });

    await releaseFerryVehicle(w.prisma, 'v1');
    assert.strictEqual(w.vehicles[0].status, 'AVAILABLE');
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
