/**
 * A refused ferry reading keeps its photo as panel evidence (the car panel's
 * pending-photo pattern):
 *  - the same picture sent for the return leg is NOT used as the return
 *    photo, but its number closes the trip (2026-12-14 rule) and the picture
 *    is kept as rejected evidence for Administration to check later;
 *  - a number below the departure keeps its photo too;
 *  - a different photo records normally and resolves the refusal;
 *  - the REJECTED photo route serves the kept file.
 *
 * Runs the REAL FerryService + REAL OdometerCaptureService against an
 * in-memory Prisma (same shape as ferry-corrections.test.ts) — the photo
 * comes from a temp UPLOAD_PATH, so the store/strip/hash path is real.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-rejected-photo.test.ts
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
        }
      }
    } else if (cond === null ? value != null : value !== cond) return false;
  }
  return true;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-ferry-rej-'));
  process.env.UPLOAD_PATH = root;
  try {
    const photoA = fakeJpeg(0x61);
    const photoB = fakeJpeg(0x62);

    const trip: any = {
      id: 'c0000000-0000-4000-8000-0000000000c1',
      driverId: 'd1',
      vehicleId: 'v1',
      status: 'OPEN',
      startedAt: hourAgo(2),
      startOdoKm: null,
      startOdoPhoto: null,
      startOdoAt: null,
      endOdoKm: null,
      endOdoPhoto: null,
      endedAt: null,
      lastActivityAt: hourAgo(2),
      rejectedOdoStage: null,
      rejectedOdoKm: null,
      rejectedOdoReason: null,
      rejectedOdoPhoto: null,
      rejectedOdoAt: null,
      rejectedOdoResolvedAt: null,
      rejectedNudgeAt: null,
      vehicle: { id: 'v1', vehicleNo: 'YGN-5678' },
      driver: { id: 'd1', name: 'Test Driver' },
    };
    const audit: any[] = [];
    const withVehicle = (t: any) => ({ ...t, vehicle: { id: 'v1', vehicleNo: 'YGN-5678' }, driver: { id: 'd1', name: 'Test Driver' } });
    const prisma: any = {
      ferryTrip: {
        findUnique: async ({ where, select }: any) => {
          if (where.id !== trip.id) return null;
          const full = select?.rejectedOdoPhoto !== undefined || select?.startOdoPhoto !== undefined;
          return full
            ? { startOdoPhoto: trip.startOdoPhoto, endOdoPhoto: trip.endOdoPhoto, rejectedOdoPhoto: trip.rejectedOdoPhoto }
            : withVehicle(trip);
        },
        findFirst: async () => null,
        update: async ({ where, data }: any) => {
          Object.assign(trip, data);
          return withVehicle(trip);
        },
        count: async () => 0,
        aggregate: async () => ({ _max: { endOdoKm: null } }),
      },
      carAssignment: { findFirst: async () => null, aggregate: async () => ({ _max: { endOdoKm: null } }) },
      carRequest: { findFirst: async () => null },
      vehicle: {
        findUnique: async () => ({ id: 'v1', vehicleNo: 'YGN-5678', currentMileage: 0, status: 'IN_USE' }),
        update: async () => ({}),
        updateMany: async () => ({ count: 1 }),
      },
      driver: { findUnique: async () => ({ id: 'd1', name: 'Test Driver', status: 'IN_USE' }), updateMany: async () => ({ count: 1 }) },
      auditLog: { findMany: async () => audit.map((a) => ({ ...a })) },
    };
    const capture = new OdometerCaptureService();
    const svc: any = new FerryService(prisma, { log: async (e: any) => void audit.push({ createdAt: new Date(), ...e }) }, capture, undefined);

    await test('departure photo + number recorded', async () => {
      const r = await svc.attachStart(trip.id, { km: 10000, photo: { buffer: photoA } }, ACTOR);
      assert.ok(r.complete, JSON.stringify(r));
      assert.ok(trip.startOdoPhoto, 'start photo stored');
    });

    await test('same picture as the return: number closes the trip, photo kept as evidence only', async () => {
      const r = await svc.attachEnd(trip.id, { km: 10120, photo: { buffer: photoA } }, ACTOR);
      assert.ok(r.complete, 'the typed number closes the trip');
      assert.strictEqual(trip.status, 'CLOSED');
      assert.ok(trip.endedAt, 'closed with a stamp');
      assert.strictEqual(trip.rejectedOdoKm, 10120, 'refused km kept');
      assert.strictEqual(trip.rejectedOdoReason, SAME_PHOTO_REASON);
      assert.ok(trip.rejectedOdoPhoto, 'refused photo kept as evidence');
      assert.ok(fs.existsSync(path.join(root, 'ferry', trip.rejectedOdoPhoto)), 'file on disk');
      assert.strictEqual(trip.endOdoKm, 10120, 'the number is the recorded return reading');
      assert.strictEqual(trip.endOdoPhoto, null, 'the duplicate picture is never the return photo');
      assert.ok(trip.rejectedOdoResolvedAt instanceof Date, 'refusal resolved by the close');
      const hit = audit.find((a) => a.action === 'FERRY_END_REJECTED');
      assert.ok(hit && hit.newValue.photo === true, 'audit carries the photo flag');
    });

    await test('a typed return number alone closes the trip (text-first)', async () => {
      trip.status = 'OPEN';
      trip.endOdoKm = null;
      trip.endOdoPhoto = null;
      trip.endedAt = null;
      trip.rejectedOdoResolvedAt = null;
      const r = await svc.attachEnd(trip.id, { km: 10155 }, ACTOR);
      assert.ok(r.complete, 'number alone completes the return leg');
      assert.strictEqual(trip.status, 'CLOSED');
      assert.strictEqual(trip.endOdoKm, 10155);
      assert.strictEqual(trip.endOdoPhoto, null, 'no photo invented');
    });

    await test('Administration follow-up: a correct photo can be added after the number-only close', async () => {
      const r = await svc.correct(trip.id, { note: 'driver re-sent the return dashboard', photo: { buffer: photoB } }, ACTOR);
      assert.strictEqual(trip.endOdoPhoto && fs.existsSync(path.join(root, 'ferry', trip.endOdoPhoto)), true, 'return photo now on file');
      assert.strictEqual(trip.endOdoKm, 10155, 'the closed number is untouched');
      assert.ok(r, 'correction returns the trip');
    });

    await test('REJECTED photo route serves the kept file', async () => {
      const got = await svc.photo(trip.id, 'REJECTED');
      assert.strictEqual(got.filePath, path.join(root, 'ferry', trip.rejectedOdoPhoto));
      assert.strictEqual(fs.readFileSync(got.filePath).length > 0, true);
    });

    await test('a different return photo records and resolves the refusal', async () => {
      trip.status = 'OPEN';
      trip.endOdoKm = null;
      trip.endOdoPhoto = null;
      const r = await svc.attachEnd(trip.id, { km: 10120, photo: { buffer: photoB } }, ACTOR);
      assert.ok(r.complete, JSON.stringify(r));
      assert.ok(trip.rejectedOdoResolvedAt instanceof Date, 'refusal resolved');
      assert.strictEqual(trip.endOdoKm, 10120);
      assert.strictEqual(trip.rejectedOdoKm, 10120, 'refused number stays on the record');
    });

    await test('a number below the departure keeps its photo too', async () => {
      trip.status = 'OPEN';
      trip.endOdoKm = null;
      trip.endOdoPhoto = null;
      await assert.rejects(
        () => svc.attachEnd(trip.id, { km: 9000, photo: { buffer: photoB } }, ACTOR),
        /cannot be less than the departure/,
      );
      assert.strictEqual(trip.rejectedOdoKm, 9000);
      assert.ok(trip.rejectedOdoPhoto, 'below-departure photo kept');
    });

    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) process.exit(1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void main();
