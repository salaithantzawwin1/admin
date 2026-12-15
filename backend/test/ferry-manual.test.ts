/**
 * Manual Ferry entry (backfill): Administration records a run the driver never
 * started in the bot (date/time out and back, driver, car, kilo text, photos,
 * note). The entry is marked Manual (correctionNote prefix + FERRY_TRIP_MANUAL
 * audit) and the CSV says Manual.
 *
 * Runs the REAL FerryService against an in-memory Prisma (same shape as
 * ferry-rejected-photo.test.ts); photos come from a temp UPLOAD_PATH.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-manual.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const { FerryService } = require('../src/cars/ferry.service');
const { OdometerCaptureService, SAME_PHOTO_REASON } = require('../src/cars/odometer-capture.service');

const ACTOR = { userId: 'u-admin', username: 'sysadmin' };
const hourAgo = (h: number) => new Date(Date.now() - h * 3600_000);

function fakeJpeg(pad: number) {
  const seg = (m: number, payload: Buffer) => {
    const len = payload.length + 2;
    return Buffer.concat([Buffer.from([0xff, m, (len >> 8) & 0xff, len & 0xff]), payload]);
  };
  const app0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01\x00\x01\x00\x01\x00\x00', 'binary'));
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(720, 1);
  sof.writeUInt16BE(1280, 3);
  sof[5] = 3;
  Buffer.from([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]).copy(sof, 6);
  const base = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, seg(0xc0, sof)]);
  const room = 16 * 1024 - base.length - 4;
  return Buffer.concat([base, seg(0xfe, Buffer.alloc(room - 4, pad)), Buffer.from([0xff, 0xd9])]);
}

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
        } else if (op === 'in') {
          if (!(arg as any[]).includes(value)) return false;
        } else if (op === 'lte') {
          if (!(value != null && value <= (arg as any))) return false;
        } else if (op === 'gte') {
          if (!(value != null && value >= (arg as any))) return false;
        } else if (op === 'lt') {
          if (!(value != null && value < (arg as any))) return false;
        } else if (op === 'gt') {
          if (!(value != null && value > (arg as any))) return false;
        }
      }
    } else if (cond === null ? value != null : value !== cond) return false;
  }
  return true;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-ferry-manual-'));
  process.env.UPLOAD_PATH = root;
  try {
    const photoA = fakeJpeg(0x61);
    const photoB = fakeJpeg(0x62);

    const drivers: any[] = [
      { id: 'd1', name: 'Kyaw Thiha Maw', status: 'AVAILABLE' },
      { id: 'd2', name: 'Old Driver', status: 'ON_LEAVE' },
    ];
    const vehicles: any[] = [
      { id: 'v1', vehicleNo: '6P5997', brandModel: 'Toyota', status: 'AVAILABLE', currentMileage: 180242 },
      { id: 'v2', vehicleNo: '6P0002', brandModel: 'Toyota', status: 'OUT_OF_SERVICE', currentMileage: 50000 },
      { id: 'v3', vehicleNo: '6P0003', brandModel: 'Toyota', status: 'AVAILABLE', currentMileage: 90000 },
    ];
    const trips: any[] = [];
    let seq = 0;
    const audit: any[] = [];

    const withVehicle = (t: any) => ({
      ...t,
      vehicle: vehicles.find((v) => v.id === t.vehicleId) ?? null,
      driver: drivers.find((d) => d.id === t.driverId) ?? null,
    });

    const prisma: any = {
      ferryTrip: {
        findUnique: async ({ where }: any) => {
          const t = trips.find((x) => x.id === where.id);
          return t ? withVehicle(t) : null;
        },
        findFirst: async ({ where }: any) => {
          const t = trips.find((x) => matches(x, where));
          return t ? { id: t.id, startedAt: t.startedAt } : null;
        },
        findMany: async ({ where }: any) => trips.filter((x) => matches(x, where)).map(withVehicle),
        count: async ({ where }: any) => trips.filter((x) => matches(x, where)).length,
        create: async ({ data, select }: any) => {
          seq++;
          const row: any = {
            id: `c0000000-0000-4000-8000-0000000000f${seq}`,
            rejectedOdoStage: null, rejectedOdoKm: null, rejectedOdoReason: null,
            rejectedOdoPhoto: null, rejectedOdoAt: null, rejectedOdoResolvedAt: null, rejectedNudgeAt: null,
            telegramMessageId: null, adminStartAt: null, adminStallAt: null, driverNudgeAt: null, returnNudgeAt: null,
            updatedAt: new Date(),
            ...data,
          };
          trips.push(row);
          return select ? row : withVehicle(row);
        },
        update: async () => ({}),
        aggregate: async ({ where }: any) => {
          const rows = trips.filter((x) => matches(x, where) && x.endOdoKm != null);
          return { _max: { endOdoKm: rows.length ? Math.max(...rows.map((r) => r.endOdoKm)) : null } };
        },
      },
      carAssignment: { findFirst: async () => null, aggregate: async () => ({ _max: { endOdoKm: null } }) },
      carRequest: { findFirst: async () => null },
      vehicle: {
        findUnique: async ({ where }: any) => vehicles.find((v) => v.id === where.id) ?? null,
        update: async ({ where, data }: any) => { Object.assign(vehicles.find((v) => v.id === where.id), data); return {}; },
        updateMany: async ({ where, data }: any) => {
          const v = vehicles.find((x) => x.id === where.id);
          if (!v) return { count: 0 };
          const st = where.status ?? {};
          const blocked = [...(st.notIn ?? []), ...(st.not ? [st.not] : [])];
          if (st.in) { if (!st.in.includes(v.status)) return { count: 0 }; }
          else if (blocked.includes(v.status)) return { count: 0 };
          Object.assign(v, data);
          return { count: 1 };
        },
      },
      driver: {
        findUnique: async ({ where }: any) => drivers.find((d) => d.id === where.id) ?? null,
        update: async ({ where, data }: any) => { Object.assign(drivers.find((d) => d.id === where.id), data); return {}; },
        updateMany: async ({ where, data }: any) => {
          const d = drivers.find((x) => x.id === where.id);
          if (!d) return { count: 0 };
          const st = where.status ?? {};
          const blocked = [...(st.notIn ?? []), ...(st.not ? [st.not] : [])];
          if (st.in) { if (!st.in.includes(d.status)) return { count: 0 }; }
          else if (blocked.includes(d.status)) return { count: 0 };
          Object.assign(d, data);
          return { count: 1 };
        },
      },
      auditLog: { findMany: async () => audit.map((a) => ({ ...a })) },
    };
    const capture = new OdometerCaptureService();
    const svc: any = new FerryService(prisma, { log: async (e: any) => void audit.push({ createdAt: new Date(), ...e }) }, capture, undefined);

    await test('a closed backfill is created with both legs and marked Manual', async () => {
      const out = hourAgo(26);
      const back = hourAgo(24);
      const saved = await svc.createManual({
        driverId: 'd1', vehicleId: 'v1',
        startedAt: out.toISOString(), endedAt: back.toISOString(),
        startOdoKm: 180242, endOdoKm: 180275,
        startPhoto: { buffer: photoA }, endPhoto: { buffer: photoB },
        note: 'driver used /ferry on another car this morning',
      }, ACTOR);
      assert.strictEqual(saved.status, 'CLOSED');
      assert.strictEqual(saved.startOdoKm, 180242);
      assert.strictEqual(saved.endOdoKm, 180275);
      assert.strictEqual(saved.distanceKm, 33);
      assert.ok(saved.startOdoPhoto && fs.existsSync(path.join(root, 'ferry', saved.startOdoPhoto)), 'start photo on disk');
      assert.ok(saved.endOdoPhoto && fs.existsSync(path.join(root, 'ferry', saved.endOdoPhoto)), 'end photo on disk');
      assert.ok((saved.correctionNote ?? '').startsWith('Manual entry:'), 'manual mark on the row');
      assert.ok(saved.correctedAt, 'corrected stamp set');
      const hit = audit.find((a) => a.action === 'FERRY_TRIP_MANUAL');
      assert.ok(hit && hit.newValue.manual === true, 'audit carries the manual flag');
      assert.ok(hit.newValue.note.includes('/ferry on another car'), 'audit carries the note');
      assert.strictEqual(vehicles[0].currentMileage, 180275, 'car mileage learns the return reading');
    });

    await test('an overlapping backfill for the same car is refused', async () => {
      await assert.rejects(
        () => svc.createManual({
          driverId: 'd1', vehicleId: 'v1',
          startedAt: hourAgo(25).toISOString(), endedAt: hourAgo(23).toISOString(),
          startOdoKm: 180275, endOdoKm: 180290,
          note: 'overlap check',
        }, ACTOR),
        /already has a ferry trip in that window/,
      );
    });

    await test('an on-leave driver cannot be manual-assigned', async () => {
      await assert.rejects(
        () => svc.createManual({
          driverId: 'd2', vehicleId: 'v3',
          startedAt: hourAgo(5).toISOString(), endedAt: hourAgo(4).toISOString(),
          startOdoKm: 90000, endOdoKm: 90010,
          note: 'leave check',
        }, ACTOR),
        /ON_LEAVE/,
      );
    });

    await test('an out-of-service car cannot be manual-assigned', async () => {
      await assert.rejects(
        () => svc.createManual({
          driverId: 'd1', vehicleId: 'v2',
          startedAt: hourAgo(5).toISOString(), endedAt: hourAgo(4).toISOString(),
          startOdoKm: 50000, endOdoKm: 50010,
          note: 'off road check',
        }, ACTOR),
        /OUT_OF_SERVICE|in service/,
      );
    });

    await test('end km below start km is refused', async () => {
      await assert.rejects(
        () => svc.createManual({
          driverId: 'd1', vehicleId: 'v3',
          startedAt: hourAgo(5).toISOString(), endedAt: hourAgo(4).toISOString(),
          startOdoKm: 90100, endOdoKm: 90000,
          note: 'kilo order check',
        }, ACTOR),
        /cannot be less than the departure/,
      );
    });

    await test('the same picture twice is refused as a duplicate', async () => {
      await assert.rejects(
        () => svc.createManual({
          driverId: 'd1', vehicleId: 'v3',
          startedAt: hourAgo(5).toISOString(), endedAt: hourAgo(4).toISOString(),
          startOdoKm: 90000, endOdoKm: 90010,
          startPhoto: { buffer: photoA }, endPhoto: { buffer: photoA },
          note: 'duplicate check',
        }, ACTOR),
        new RegExp(SAME_PHOTO_REASON.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 20)),
      );
    });

    await test('a run still out (no back time, no end leg) is created OPEN and holds the car', async () => {
      const saved = await svc.createManual({
        driverId: 'd1', vehicleId: 'v3',
        startedAt: hourAgo(1).toISOString(),
        startOdoKm: 90000,
        note: 'still out check',
      }, ACTOR);
      assert.strictEqual(saved.status, 'OPEN');
      assert.strictEqual(saved.endedAt, null);
      assert.strictEqual(saved.endOdoKm, null);
      assert.strictEqual(vehicles[2].status, 'IN_USE', 'car held in use');
      assert.strictEqual(drivers[0].status, 'ON_TRIP', 'driver held on trip');
    });

    await test('a backfill without a departure time is refused (no silent now)', async () => {
      await assert.rejects(
        () => svc.createManual({
          driverId: 'd1', vehicleId: 'v1',
          startOdoKm: 180275, endOdoKm: 180290,
          note: 'no departure time',
        }, ACTOR),
        /Date and time out is required/,
      );
    });

    await test('the CSV marks the backfill as Manual', async () => {
      const { csv } = await svc.csv({});
      assert.ok(csv.includes('Manual'), 'csv header or row has Manual');
      assert.ok(csv.includes('180275'), 'csv carries the return reading');
    });

    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) process.exit(1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void main();
