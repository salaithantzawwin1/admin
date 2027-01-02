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
  const audits: Array<{ id: string; action: string; recordId: string | null; username: string | null; newValue: any; createdAt: Date }> = [];
  let auditSeq = 0;
  const nextAuditId = () => `00000000-0000-4000-8000-${String(++auditSeq).padStart(12, '0')}`;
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
      findMany: async ({ where, take, orderBy }: any) => {
        let rows = audits.filter((a) => a.recordId === where.recordId);
        const asc = orderBy && orderBy.createdAt === 'asc';
        rows = [...rows].sort((a, b) => (asc ? a.createdAt.getTime() - b.createdAt.getTime() : b.createdAt.getTime() - a.createdAt.getTime()));
        return typeof take === 'number' ? rows.slice(0, take) : rows;
      },
      create: async ({ data }: any) => {
        const row = { id: nextAuditId(), ...data, createdAt: new Date() };
        audits.push(row);
        return row;
      },
      findFirst: async ({ where }: any) => {
        const row = audits.find((a) => a.id === where.id && a.recordId === where.recordId);
        return row ? { newValue: row.newValue } : null;
      },
    },
  };
  let seqMs = 0;
  const audit = {
    log: async (e: any) => {
      // monotonic real clock: each audit row is 1ms after the previous one,
      // so ordering never depends on timer resolution
      audits.push({ id: nextAuditId(), action: e.action, recordId: e.recordId, username: e.username, newValue: e.newValue, createdAt: new Date(Date.now() + seqMs++) });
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
    assert.ok(samePhoto.auditId && kiloWrong.auditId && samePhoto.auditId !== kiloWrong.auditId, 'each entry carries its own audit id');
  });

  await test('REJECTED_<auditId> serves each refusal its own kept file', async () => {
    const one: any = await svc.getOne('c0000000-0000-4000-8000-0000000000e1');
    const withPhotos = (one.rejectedHistory || []).filter((h: any) => h.photoName);
    assert.ok(withPhotos.length >= 2, 'both refusals kept a photo');
    const served = new Set<string>();
    for (const h of withPhotos) {
      const p = await svc.photo('c0000000-0000-4000-8000-0000000000e1', `REJECTED_${h.auditId}`);
      assert.ok(fs.existsSync(p.filePath), `photo for ${h.auditId} exists`);
      served.add(p.filePath);
    }
    assert.strictEqual(served.size, withPhotos.length, 'each audit id serves a different file');
    // an unknown audit id never falls back to another refusal's photo
    await assert.rejects(
      svc.photo('c0000000-0000-4000-8000-0000000000e1', 'REJECTED_99999999-9999-4999-8999-999999999999'),
      /No photo/,
    );
  });

  await test('history read is capped at the newest 200 refusals', async () => {
    const { svc: svc2, audits: audits2 } = world();
    for (let i = 0; i < 205; i++) {
      audits2.push({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        action: 'FERRY_END_REJECTED',
        recordId: 'c0000000-0000-4000-8000-0000000000e1',
        username: 'driver-telegram',
        newValue: { stage: 'END', km: 9999, reason: 'spam', photoName: null },
        createdAt: new Date(Date.now() + i * 1000),
      });
    }
    const one: any = await svc2.getOne('c0000000-0000-4000-8000-0000000000e1');
    assert.strictEqual((one.rejectedHistory || []).length, 200, 'history capped at 200');
    assert.ok(one.rejectedHistory[0].at >= one.rejectedHistory[199].at, 'newest kept, oldest dropped');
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

  await test('same-call number close resolves the refusal even when the audit row is written 43 ms later', async () => {
    const { svc: s, trip: t, audits: au } = world();
    await s.attachStart(t.id, { km: 149802, photo: { buffer: photoA } }, DRIVER);
    const base = new Date();
    au.push({
      id: '00000000-0000-4000-8000-0000000000aa',
      action: 'FERRY_END_REJECTED',
      recordId: t.id,
      username: 'driver-telegram',
      newValue: { stage: 'END', km: 149830, reason: 'That is the same photo as the other reading — send a new dashboard photo for this reading', photo: true },
      createdAt: new Date(base.getTime() + 43),
    });
    t.rejectedOdoStage = 'END';
    t.rejectedOdoKm = 149830;
    t.rejectedOdoReason = 'That is the same photo as the other reading — send a new dashboard photo for this reading';
    t.rejectedOdoAt = base;
    t.rejectedOdoResolvedAt = base;
    t.endOdoKm = 149830;
    t.endOdoPhoto = null;
    t.status = 'CLOSED';
    t.endedAt = base;
    const one: any = await s.getOne(t.id);
    const entry = (one.rejectedHistory || []).find((h: any) => h.km === 149830);
    assert.ok(entry, 'refusal entry present');
    assert.strictEqual(entry.resolved, true, 'snapshot refusal is resolved even with the audit row 43 ms later');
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
