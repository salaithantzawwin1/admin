import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ferry-history-'));
process.env.UPLOAD_PATH = tmp;

import { FerryService } from '../src/cars/ferry.service';
import { OdometerCaptureService } from '../src/cars/odometer-capture.service';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`  ✗ ${name}: ${(e as Error).message}`);
  }
}

function fakeJpeg(pad: number, padTo = 16 * 1024): Buffer {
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
  const room = padTo - base.length - 4;
  return Buffer.concat([base, seg(0xfe, Buffer.alloc(room - 4, pad)), Buffer.from([0xff, 0xd9])]);
}

function world() {
  const audits: Array<{ action: string; recordId: string | null; username: string | null; newValue: any; createdAt: Date }> = [];
  const trip: any = {
    id: 'c0000000-0000-4000-8000-0000000000e1',
    driverId: 'd1',
    vehicleId: 'v1',
    status: 'OPEN',
    startedAt: new Date(),
    startOdoKm: null,
    startOdoPhoto: null,
    startOdoAt: null,
    endedAt: null,
    endOdoKm: null,
    endOdoPhoto: null,
    rejectedOdoStage: null,
    rejectedOdoKm: null,
    rejectedOdoReason: null,
    rejectedOdoPhoto: null,
    rejectedOdoAt: null,
    rejectedOdoResolvedAt: null,
    rejectedNudgeAt: null,
    lastActivityAt: new Date(),
    updatedAt: new Date(),
    driver: { id: 'd1', name: 'U Test Driver', phone: null },
    vehicle: { id: 'v1', vehicleNo: 'YGN-9999', brandModel: 'Test' },
  };
  const prisma: any = {
    ferryTrip: {
      findUnique: async ({ where }: any) => (where.id === trip.id ? { ...trip } : null),
      findFirst: async () => null,
      aggregate: async () => ({ _max: { endOdoKm: null } }),
      update: async ({ data }: any) => {
        Object.assign(trip, data);
        return { ...trip };
      },
      findMany: async () => [trip],
      count: async () => 0,
    },
    carAssignment: {
      findFirst: async () => null,
      aggregate: async () => ({ _max: { endOdoKm: null } }),
    },
    carRequest: { findFirst: async () => null },
    vehicle: {
      findUnique: async () => trip.vehicle,
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    driver: {
      findUnique: async () => trip.driver,
      update: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    auditLog: {
      findMany: async ({ where }: any) => {
        let rows = audits.filter((a) => a.recordId === where.recordId);
        rows = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return rows;
      },
      create: async ({ data }: any) => {
        const row = { ...data, createdAt: new Date() };
        audits.push(row);
        return row;
      },
    },
  };
  let seqMs = 0;
  const audit = {
    log: async (e: any) => {
      // monotonic real clock: each audit row is 1ms after the previous one,
      // so ordering never depends on timer resolution
      audits.push({ action: e.action, recordId: e.recordId, username: e.username, newValue: e.newValue, createdAt: new Date(Date.now() + seqMs++) });
    },
  };
  const svc = new FerryService(prisma, audit as never, new OdometerCaptureService() as never, undefined as never);
  return { svc, trip, audits };
}

const photoA = fakeJpeg(0x61);
const photoB = fakeJpeg(0x62);
const DRIVER = { username: 'driver-telegram' };

async function main() {
  const { svc, audits } = world();

  await test('departure recorded', async () => {
    const r = await svc.attachStart('c0000000-0000-4000-8000-0000000000e1', { km: 10000, photo: { buffer: photoA } }, DRIVER);
    assert.strictEqual(r.complete, true);
  });

  await test('kilo-wrong return refused AND kept', async () => {
    await assert.rejects(
      svc.attachEnd('c0000000-0000-4000-8000-0000000000e1', { km: 9999, photo: { buffer: photoB } }, DRIVER),
      /cannot be less/,
    );
  });

  await test('photo-only same-photo return refused AND kept (snapshot replaced, history keeps both)', async () => {
    await assert.rejects(
      svc.attachEnd('c0000000-0000-4000-8000-0000000000e1', { photo: { buffer: photoA } }, DRIVER),
      /same photo/i,
    );
  });

  await test('getOne history has BOTH refusals, newest first, with photos', async () => {
    const one: any = await svc.getOne('c0000000-0000-4000-8000-0000000000e1');
    assert.ok(Array.isArray(one.rejectedHistory), 'history array present');
    const endHist = one.rejectedHistory.filter((h: any) => h.stage === 'END');
    assert.strictEqual(endHist.length, 2, `expected 2 END entries, got ${endHist.length}`);
    const samePhoto = endHist.find((h: any) => h.km == null);
    const kiloWrong = endHist.find((h: any) => h.km === 9999);
    assert.ok(samePhoto, 'the photo-only refusal is in history');
    assert.ok(/same photo/i.test(samePhoto.reason || ''), 'its reason is same-photo');
    assert.ok(samePhoto.photoName, 'its photo name kept');
    assert.ok(kiloWrong, 'the kilo refusal is in history');
    assert.ok(/cannot be less/.test(kiloWrong.reason || ''), 'its reason is kilo');
    assert.ok(kiloWrong.photoName, 'its photo name kept');
    assert.strictEqual(samePhoto.resolved, false);
    assert.strictEqual(kiloWrong.resolved, false);
    // newest first: the later refusal (same-photo) precedes the kilo one
    assert.ok(endHist.indexOf(samePhoto) < endHist.indexOf(kiloWrong), 'history is newest first');
  });

  await test('REJECTED_0 and REJECTED_1 serve their own kept files', async () => {
    const p0 = await svc.photo('c0000000-0000-4000-8000-0000000000e1', 'REJECTED_0');
    const p1 = await svc.photo('c0000000-0000-4000-8000-0000000000e1', 'REJECTED_1');
    assert.ok(fs.existsSync(p0.filePath));
    assert.ok(fs.existsSync(p1.filePath));
    assert.notStrictEqual(p0.filePath, p1.filePath);
  });

  await test('a good return resolves both history entries', async () => {
    // let the real clock pass the fake audit stamps, then record properly
    await new Promise((res) => setTimeout(res, 25));
    const r = await svc.attachEnd('c0000000-0000-4000-8000-0000000000e1', { km: 10050, photo: { buffer: photoB } }, DRIVER);
    assert.strictEqual(r.complete, true);
    const one: any = await svc.getOne('c0000000-0000-4000-8000-0000000000e1');
    const endHist = (one.rejectedHistory || []).filter((h: any) => h.stage === 'END');
    assert.strictEqual(endHist.length, 2, 'both END refusals still in history');
    assert.ok(endHist.every((h: any) => h.resolved === true), 'a valid return resolves every earlier END refusal');
    assert.ok(one.rejectedOdoResolvedAt != null, 'snapshot resolved after a valid return');
  });

  await test('audit rows carry photoName for both refusals', async () => {
    const rej = audits.filter((a) => a.action.includes('REJECTED'));
    assert.ok(rej.length >= 2, `expected >=2 rejected audits, got ${rej.length}`);
    assert.ok(rej.every((a) => a.newValue?.photoName), 'every rejection audit has a photoName');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
