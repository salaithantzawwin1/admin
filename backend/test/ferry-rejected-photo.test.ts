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
const { OdometerCaptureService, SAME_PHOTO_REASON, REJECTED_PHOTO_REASON } = require('../src/cars/odometer-capture.service');
const { driverReadingReason } = require('../src/settings/driver-error-messages');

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

/** Header-only PNG padded past the 10 KB file floor, with the given pixel size. */
function smallPng(width = 96, height = 96, padTo = 20 * 1024): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = 2;
  const iend = Buffer.alloc(12);
  iend.writeUInt32BE(0, 0);
  iend.write('IEND', 4, 'ascii');
  const head = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, iend]);
  return padTo > head.length ? Buffer.concat([head, Buffer.alloc(padTo - head.length)]) : head;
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
    let newerPhotoTrip: any = null;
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
        findFirst: async ({ where, select }: any) => {
          const rows = [trip, newerPhotoTrip].filter(Boolean).filter((t: any) => {
            if (where?.id && where.id !== t.id) return false;
            if (where?.driverId && where.driverId !== t.driverId) return false;
            if (where?.status && where.status !== t.status) return false;
            if (where?.endOdoKm?.not === null && t.endOdoKm == null) return false;
            if (where?.endOdoPhoto === null && t.endOdoPhoto != null) return false;
            if (where?.endedAt?.gte && !(t.endedAt instanceof Date && t.endedAt >= where.endedAt.gte)) return false;
            return true;
          });
          rows.sort((a: any, b: any) => (b.endedAt?.getTime?.() ?? 0) - (a.endedAt?.getTime?.() ?? 0));
          const row = rows[0];
          if (!row) return null;
          if (select?.id) return { id: row.id };
          return withVehicle(row);
        },
        update: async ({ where, data }: any) => {
          if (newerPhotoTrip && where?.id === newerPhotoTrip.id) {
            Object.assign(newerPhotoTrip, data);
            return withVehicle(newerPhotoTrip);
          }
          Object.assign(trip, data);
          return withVehicle(trip);
        },
        updateMany: async ({ where, data }: any) => {
          const target = newerPhotoTrip && where?.id === newerPhotoTrip.id ? newerPhotoTrip : trip;
          if (where?.id && where.id !== target.id) return { count: 0 };
          if (where?.status && where.status !== target.status) return { count: 0 };
          if (where?.endOdoKm?.not === null && target.endOdoKm == null) return { count: 0 };
          if (where?.endOdoPhoto === null && target.endOdoPhoto != null) return { count: 0 };
          Object.assign(target, data);
          return { count: 1 };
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

    await test('W3: hasLateEndPhoto is true inside the window, false outside or once photographed', async () => {
      const resetLate = (endedAt: Date, endPhoto: string | null = null) => {
        trip.status = 'CLOSED';
        trip.startOdoKm = 10000;
        trip.endOdoKm = 10155;
        trip.endOdoPhoto = endPhoto;
        trip.endedAt = endedAt;
      };
      resetLate(new Date(Date.now() - 5 * 60_000));
      assert.strictEqual(await svc.hasLateEndPhoto('d1'), true, 'recent number-only close is eligible');
      assert.strictEqual(await svc.hasLateEndPhoto('someone-else'), false, 'another driver is not eligible');
      resetLate(hourAgo(1));
      assert.strictEqual(await svc.hasLateEndPhoto('d1'), false, 'expired close is not eligible');
      resetLate(new Date(), '/uploads/ferry/has-photo.jpg');
      assert.strictEqual(await svc.hasLateEndPhoto('d1'), false, 'already photographed close is not eligible');
      resetLate(new Date());
    });

    await test('W3: late return photo outside the 30-minute window is refused and not stored', async () => {
      trip.status = 'CLOSED';
      trip.startOdoKm = 10000;
      trip.endOdoKm = 10155;
      trip.endOdoPhoto = null;
      trip.endedAt = hourAgo(1);
      const before = audit.filter((a) => a.action === 'FERRY_END_PHOTO_LATE').length;
      const r = await svc.attachLateEndPhoto('d1', { buffer: photoB }, ACTOR);
      assert.strictEqual(r.state, 'EXPIRED');
      assert.strictEqual(trip.endOdoPhoto, null, 'no photo attached after expiry');
      assert.strictEqual(trip.endOdoKm, 10155, 'reading untouched');
      assert.strictEqual(trip.status, 'CLOSED', 'status untouched');
      assert.strictEqual(audit.filter((a) => a.action === 'FERRY_END_PHOTO_LATE').length, before, 'no late audit row');
    });

    await test('W3: late return photo inside the window attaches once, keeps the number and audits', async () => {
      trip.status = 'CLOSED';
      trip.startOdoKm = 10000;
      trip.endOdoKm = 10155;
      trip.endOdoPhoto = null;
      trip.endedAt = new Date(Date.now() - 5 * 60_000);
      const r = await svc.attachLateEndPhoto('d1', { buffer: photoB }, ACTOR);
      assert.strictEqual(r.state, 'READY', JSON.stringify(r));
      assert.strictEqual(r.tripId, trip.id);
      assert.strictEqual(r.endOdoKm, 10155, 'closed reading returned');
      assert.ok(trip.endOdoPhoto, 'return photo attached');
      assert.ok(fs.existsSync(path.join(root, 'ferry', trip.endOdoPhoto)), 'photo file stored');
      assert.strictEqual(trip.endOdoKm, 10155, 'number untouched');
      assert.strictEqual(trip.status, 'CLOSED', 'trip stays closed');
      const row = audit.find((a) => a.action === 'FERRY_END_PHOTO_LATE');
      assert.ok(row, 'FERRY_END_PHOTO_LATE audited');
      assert.strictEqual(row.newValue.photoOnFile, undefined);
      assert.strictEqual(row.newValue.endOdoPhoto, trip.endOdoPhoto);
      assert.strictEqual(row.newValue.late, true);
    });

    await test('W3: a newer photographed trip does not mask an older no-photo trip inside the window', async () => {
      trip.status = 'CLOSED';
      trip.startOdoKm = 10000;
      trip.endOdoKm = 10155;
      trip.endOdoPhoto = null;
      trip.endedAt = new Date(Date.now() - 10 * 60_000);
      newerPhotoTrip = {
        ...trip,
        id: 'c0000000-0000-4000-8000-0000000000c2',
        startOdoKm: 10160,
        endOdoKm: 10180,
        endOdoPhoto: '/uploads/ferry/newer-photo.jpg',
        endedAt: new Date(Date.now() - 2 * 60_000),
      };
      const newerBefore = newerPhotoTrip.endOdoPhoto;
      const r = await svc.attachLateEndPhoto('d1', { buffer: photoB }, ACTOR);
      assert.strictEqual(r.state, 'READY', JSON.stringify(r));
      assert.strictEqual(r.tripId, trip.id, 'older no-photo trip is selected, not the newer photographed one');
      assert.strictEqual(r.endOdoKm, 10155);
      assert.ok(trip.endOdoPhoto, 'older no-photo trip receives the photo');
      assert.strictEqual(newerPhotoTrip.endOdoPhoto, newerBefore, 'newer photographed trip is untouched');
      assert.strictEqual(newerPhotoTrip.endOdoKm, 10180);
      newerPhotoTrip = null;
    });

    await test('W3: an old expired no-photo trip does not hide the newer photographed ALREADY reply', async () => {
      trip.status = 'CLOSED';
      trip.startOdoKm = 10000;
      trip.endOdoKm = 10155;
      trip.endOdoPhoto = null;
      trip.endedAt = hourAgo(2);
      newerPhotoTrip = {
        ...trip,
        id: 'c0000000-0000-4000-8000-0000000000c3',
        startOdoKm: 10160,
        endOdoKm: 10190,
        endOdoPhoto: '/uploads/ferry/newer-photo.jpg',
        endedAt: new Date(Date.now() - 2 * 60_000),
      };
      const r = await svc.attachLateEndPhoto('d1', { buffer: photoB }, ACTOR);
      assert.strictEqual(r.state, 'ALREADY', JSON.stringify(r));
      assert.strictEqual(r.tripId, newerPhotoTrip.id, 'newer photographed trip owns the ALREADY reply');
      assert.strictEqual(trip.endOdoPhoto, null, 'old expired gap is not touched');
      assert.strictEqual(newerPhotoTrip.endOdoPhoto, '/uploads/ferry/newer-photo.jpg');
      newerPhotoTrip = null;
    });

    await test('W3: a second late photo does not overwrite the attached photo', async () => {
      trip.status = 'CLOSED';
      trip.startOdoKm = 10000;
      trip.endOdoKm = 10155;
      trip.endOdoPhoto = '/uploads/ferry/attached-earlier.jpg';
      trip.endedAt = new Date();
      const first = trip.endOdoPhoto;
      const before = audit.filter((a) => a.action === 'FERRY_END_PHOTO_LATE').length;
      const r = await svc.attachLateEndPhoto('d1', { buffer: photoA }, ACTOR);
      assert.strictEqual(r.state, 'ALREADY');
      assert.strictEqual(trip.endOdoPhoto, first, 'existing photo kept');
      assert.strictEqual(trip.endOdoKm, 10155);
      assert.strictEqual(audit.filter((a) => a.action === 'FERRY_END_PHOTO_LATE').length, before, 'no second audit row');
    });

    await test('W3: late photo identical to the start photo is refused', async () => {
      trip.status = 'CLOSED';
      trip.startOdoKm = 10000;
      trip.endOdoKm = 10155;
      trip.endOdoPhoto = null;
      trip.endedAt = new Date();
      const lateAuditsBefore = audit.filter((a) => a.action === 'FERRY_END_PHOTO_LATE').length;
      const r = await svc.attachLateEndPhoto('d1', { buffer: fakeJpeg(0x61) }, ACTOR);
      assert.strictEqual(r.state, 'SAME_PHOTO');
      assert.strictEqual(trip.endOdoPhoto, null, 'duplicate photo not attached');
      assert.strictEqual(trip.endOdoKm, 10155);
      assert.strictEqual(audit.filter((a) => a.action === 'FERRY_END_PHOTO_LATE').length, lateAuditsBefore, 'no late audit row for the refused duplicate');
    });

    await test('W3: wrong driver late photo has no match and cannot touch the trip', async () => {
      trip.endOdoPhoto = null;
      trip.endedAt = new Date();
      const r = await svc.attachLateEndPhoto('other-driver', { buffer: photoB }, ACTOR);
      assert.strictEqual(r.state, 'NO_TRIP');
      assert.strictEqual(trip.endOdoPhoto, null);
      assert.strictEqual(trip.endOdoKm, 10155);
      assert.strictEqual(trip.status, 'CLOSED');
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

    await test('RC-15: a too-small departure photo is refused, audited and leaves no reading (with km)', async () => {
      trip.status = 'OPEN';
      trip.startOdoKm = null;
      trip.startOdoPhoto = null;
      trip.startOdoAt = null;
      trip.endOdoKm = null;
      trip.endOdoPhoto = null;
      trip.endedAt = null;
      trip.rejectedOdoStage = null;
      trip.rejectedOdoKm = null;
      trip.rejectedOdoReason = null;
      trip.rejectedOdoPhoto = null;
      const before = audit.filter((a) => a.action === 'FERRY_START_REJECTED').length;
      await assert.rejects(
        () => svc.attachStart(trip.id, { km: 10010, photo: { buffer: smallPng(96, 96) } }, ACTOR),
        /too small \(this one is 96×96 px\).*200 px on the short edge and 80,000 total pixels/,
      );
      assert.strictEqual(trip.startOdoKm, null, 'no departure reading stored');
      assert.strictEqual(trip.startOdoPhoto, null, 'no photo stored');
      assert.strictEqual(trip.rejectedOdoStage, 'START');
      assert.strictEqual(trip.rejectedOdoKm, 10010);
      assert.ok(/96×96 px/.test(trip.rejectedOdoReason), 'trip keeps the refusal reason');
      const rows = audit.filter((a) => a.action === 'FERRY_START_REJECTED');
      assert.strictEqual(rows.length, before + 1, 'one FERRY_START_REJECTED audit row');
      const hit = rows[rows.length - 1];
      assert.strictEqual(hit.recordId, trip.id);
      assert.strictEqual(hit.newValue.stage, 'START');
      assert.strictEqual(hit.newValue.km, 10010);
      assert.ok(/96×96 px/.test(hit.newValue.reason), 'audit reason carries the rule');
    });

    await test('RC-15: a photo-only too-small departure photo is audited without inventing a km', async () => {
      trip.rejectedOdoStage = null;
      trip.rejectedOdoKm = null;
      trip.rejectedOdoReason = null;
      trip.rejectedOdoPhoto = null;
      const before = audit.filter((a) => a.action === 'FERRY_START_REJECTED').length;
      await assert.rejects(
        () => svc.attachStart(trip.id, { photo: { buffer: smallPng(96, 96) } }, ACTOR),
        /too small \(this one is 96×96 px\)/,
      );
      assert.strictEqual(trip.startOdoKm, null);
      assert.strictEqual(trip.startOdoPhoto, null);
      assert.strictEqual(trip.rejectedOdoStage, 'START');
      assert.strictEqual(trip.rejectedOdoKm, null);
      const rows = audit.filter((a) => a.action === 'FERRY_START_REJECTED');
      assert.strictEqual(rows.length, before + 1);
      assert.strictEqual(rows[rows.length - 1].newValue.km, null);
      assert.ok(/96×96 px/.test(rows[rows.length - 1].newValue.reason));
    });

    await test('re-sent refused departure photo is refused; the corrected number stays saved', async () => {
      trip.status = 'OPEN';
      trip.startOdoKm = 341945;
      trip.startOdoPhoto = null;
      trip.startOdoAt = null;
      trip.endOdoKm = null;
      trip.endOdoPhoto = null;
      trip.endedAt = null;
      trip.rejectedOdoStage = 'START';
      trip.rejectedOdoKm = 341940;
      trip.rejectedOdoReason = 'Departure reading (341,940 km) is below the last recorded return';
      trip.rejectedOdoAt = new Date();
      trip.rejectedOdoResolvedAt = null;
      trip.rejectedNudgeAt = null;
      const oldRejected = await capture.storeRejectedPhoto('ferry', { buffer: photoA });
      trip.rejectedOdoPhoto = oldRejected;
      const before = audit.filter((a) => a.action === 'FERRY_START_REJECTED').length;

      await assert.rejects(
        () => svc.attachStart(trip.id, { km: 341945, photo: { buffer: photoA } }, ACTOR),
        (e: any) => e.message === REJECTED_PHOTO_REASON,
      );
      assert.strictEqual(trip.startOdoPhoto, null, 'the old refused photo is not accepted');
      assert.strictEqual(trip.startOdoKm, 341945, 'the corrected number stays saved');
      assert.strictEqual(trip.rejectedOdoPhoto, oldRejected, 'the kept evidence photo is not duplicated');
      assert.strictEqual(trip.rejectedOdoReason, REJECTED_PHOTO_REASON);
      assert.strictEqual(trip.rejectedOdoKm, 341945);
      assert.ok(trip.rejectedOdoResolvedAt == null, 'refusal not resolved');
      const rows = audit.filter((a) => a.action === 'FERRY_START_REJECTED');
      assert.strictEqual(rows.length, before + 1, 'refusal audited');
      assert.strictEqual(rows[rows.length - 1].newValue.reason, REJECTED_PHOTO_REASON);

      // photo-only resend of the same old photo is refused too and keeps the rejected km
      await assert.rejects(
        () => svc.attachStart(trip.id, { photo: { buffer: photoA } }, ACTOR),
        (e: any) => e.message === REJECTED_PHOTO_REASON,
      );
      assert.strictEqual(trip.startOdoPhoto, null);
      assert.strictEqual(trip.rejectedOdoKm, 341945, 'the refused number stays on the record');
      assert.strictEqual(trip.rejectedOdoPhoto, oldRejected);

      // a new photo completes the start with the saved number
      const ok = await svc.attachStart(trip.id, { photo: { buffer: photoB } }, ACTOR);
      assert.ok(ok.complete, JSON.stringify(ok));
      assert.strictEqual(ok.km, 341945, 'the earlier typed number is used');
      assert.ok(trip.startOdoPhoto && trip.startOdoPhoto !== oldRejected, 'a new photo is stored');
      assert.ok(trip.rejectedOdoResolvedAt instanceof Date, 'refusal resolved by the new photo');
      assert.ok(driverReadingReason(REJECTED_PHOTO_REASON)?.includes('ဓာတ်ပုံဟောင်း'), 'driver gets a Burmese old-photo reason');
    });

    await test('re-sent refused return photo: a valid number closes on the number, photo stays refused', async () => {
      trip.status = 'OPEN';
      trip.startOdoKm = 341945;
      trip.startOdoPhoto = null;
      trip.endOdoKm = null;
      trip.endOdoPhoto = null;
      trip.endedAt = null;
      trip.rejectedOdoStage = 'END';
      trip.rejectedOdoKm = 340000;
      trip.rejectedOdoReason = 'Return reading (340,000 km) cannot be less than the departure reading';
      trip.rejectedOdoAt = new Date();
      trip.rejectedOdoResolvedAt = null;
      const oldRejected = await capture.storeRejectedPhoto('ferry', { buffer: photoA });
      trip.rejectedOdoPhoto = oldRejected;
      const r = await svc.attachEnd(trip.id, { km: 342010, photo: { buffer: photoA } }, ACTOR);
      assert.ok(r.complete, 'the number closes the trip');
      assert.strictEqual(trip.status, 'CLOSED');
      assert.strictEqual(trip.endOdoKm, 342010);
      assert.strictEqual(trip.endOdoPhoto, null, 'the old refused photo is never the return photo');
      assert.strictEqual(trip.rejectedOdoReason, REJECTED_PHOTO_REASON);
      assert.strictEqual(trip.rejectedOdoPhoto, oldRejected);
    });

    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) process.exit(1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

void main();
