/**
 * Rejected odometer photo stays usable (CAR-202612-0036):
 *  - the driver's return number 342,329 was below the departure 342,423, so the
 *    reading was refused — but his dashboard PHOTO was kept (pendingOdoPhoto).
 *  - Administration must be able to (a) see that pending photo in the panel and
 *    (b) record the true number read off it, reusing the same photo file;
 *  - the driver must get a clear Burmese sentence with both numbers, not the
 *    bare English guard.
 *
 * Pins:
 *  1. TelegramService.odoRejectedText — Burmese sentence for the BACK-below-
 *     departure case and the READY-below-last-return case; English reason kept
 *     in brackets; photo-kept instruction present.
 *  2. CarsService.odometerPhoto — stage PENDING serves the armed driver photo
 *     from odometer/pending/, with the same request-access rule.
 *  3. CarsService.captureOdometer — with no uploaded file it reuses the pending
 *     photo of the same stage (a real image from disk), and refuses when there
 *     is neither a stored photo nor a pending one.
 *  4. Source pins: the panel payload carries pending fields and OdometerBox
 *     shows the pending photo and lets the save reuse it.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/car-odometer-pending-photo.test.ts
 */
process.env.CLAMAV_ENABLED = 'false';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.stack : e}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { TelegramService } = require('../src/telegram/telegram.service');
const { CarsService } = require('../src/cars/cars.service');

const BURMESE_START = 'စထွက်ချိန် odometer ဂဏန်း';
const BURMESE_END_CHECK = 'စထွက်ချိန်ထက် နည်းနေပါသည်';
const NEW_PHOTO_REQUIRED = 'ဓာတ်ပုံအသစ်';
const OLD_PHOTO_UNUSED = 'ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ';

function buildCarsService(prisma: any, audit?: any) {
  const { OdometerCaptureService } = require('../src/cars/odometer-capture.service');
  const noop = async () => undefined;
  return new CarsService(
    prisma,
    {} as any,
    {} as any,
    { notify: noop, notifyMany: noop } as any,
    audit ?? ({ log: noop } as any),
    { finishKiloGate: noop, completeAfterReturn: noop } as any,
    {} as any,
    { publish: () => undefined } as any,
    undefined,
    new OdometerCaptureService(),
  );
}

/** A JPEG the evidence guard accepts: SOI + APP0 + SOF0 (1280x720) + a COM
 *  segment padding past the 10 KB floor + EOI. imageSize reads the SOF;
 *  the metadata stripper walks segments and keeps the frame intact. */
function fakeJpeg(width = 1280, height = 720, padTo = 16 * 1024): Buffer {
  const seg = (marker: number, payload: Buffer) => {
    const len = payload.length + 2;
    const head = Buffer.from([0xff, marker, (len >> 8) & 0xff, len & 0xff]);
    return Buffer.concat([head, payload]);
  };
  const app0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01\x00\x01\x00\x01\x00\x00', 'binary'));
  const sofPayload = Buffer.alloc(15);
  sofPayload[0] = 8; // precision
  sofPayload.writeUInt16BE(height, 1);
  sofPayload.writeUInt16BE(width, 3);
  sofPayload[5] = 3; // components
  Buffer.from([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]).copy(sofPayload, 6);
  const sof0 = seg(0xc0, sofPayload);
  const base = Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof0]);
  const room = padTo - base.length - 4;
  const com = room > 4 ? seg(0xfe, Buffer.alloc(room - 4, 0x61)) : Buffer.alloc(0);
  return Buffer.concat([base, com, Buffer.from([0xff, 0xd9])]);
}

function panelSrc(rel: string): string {
  const candidates = [
    process.env.FRONTEND_SRC,
    path.join(__dirname, '../../frontend/src'),
    '/fe/src',
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    const full = path.join(c, rel);
    try { return fs.readFileSync(full, 'utf8'); } catch { /* next */ }
  }
  throw new Error(`frontend source ${rel} not found`);
}

(async () => {
  // ---- 1) Burmese reject sentence ----
  await test('odoRejectedText BACK below departure -> Burmese with both numbers + new photo required', async () => {
    const svc = Object.create(TelegramService.prototype);
    const reason = 'Return reading (342,329 km) cannot be less than the departure reading (342,423 km)';
    const t = svc.odoRejectedText('BACK', 342329, reason);
    assert.ok(t.includes(`${BURMESE_START}က "342,423 km"`), t);
    assert.ok(t.includes('ပြန်ရောက် odometer ဂဏန်း 342,329 km'), t);
    assert.ok(t.includes(BURMESE_END_CHECK), t);
    assert.ok(t.includes(NEW_PHOTO_REQUIRED), t);
    assert.ok(t.includes(OLD_PHOTO_UNUSED), t);
    assert.ok(t.includes(`/cancel`), t);
    // the driver message is Burmese; the raw English reason stays on the audit row
    assert.ok(!t.includes('Return reading'), t);
  });

  await test('odoRejectedText READY below last return -> Burmese with the last return', async () => {
    const svc = Object.create(TelegramService.prototype);
    const reason = 'Departure reading (235,211 km) is below the last recorded return of ABC-123 (253,195 km on 2026-12-05) — check the number, or correct that earlier entry first';
    const t = svc.odoRejectedText('READY', 235211, reason);
    assert.ok(t.includes('နောက်ဆုံး Odometer ဂဏန်းက 253,195 ဖြစ်ပါသည်'), t);
    assert.ok(t.includes('Vehicle ABC-123'), t);
    assert.ok(t.includes('အခု ပို့ထားတာက 235,211 ဖြစ်ပြီး 253,195 ထက် နည်းနေပါသည်'), t);
    assert.ok(t.includes('လက်ရှိ Odometer Photo'), t);
    assert.ok(!t.includes('Departure reading'), t);
  });

  await test('odoRejectedText same-photo refusal -> new-photo wording, no old-photo reuse', async () => {
    const svc = Object.create(TelegramService.prototype);
    const { SAME_PHOTO_REASON } = require('../src/cars/odometer-capture.service');
    const t = svc.odoRejectedText('BACK', 149575, SAME_PHOTO_REASON);
    assert.ok(t.includes('149,575'), t);
    assert.ok(!t.includes(OLD_PHOTO_UNUSED), t);
    assert.ok(t.includes('ပုံအသစ်'), t);
  });

  await test('odoRejectedText generic refusal -> Burmese + reason + new photo required', async () => {
    const svc = Object.create(TelegramService.prototype);
    const t = svc.odoRejectedText('BACK', 100, 'Attach a photo of the odometer');
    assert.ok(t.includes('100 km'), t);
    assert.ok(t.includes(NEW_PHOTO_REQUIRED), t);
    assert.ok(t.includes(OLD_PHOTO_UNUSED), t);
    assert.ok(t.includes('odometer ဓာတ်ပုံကို ပူးတွဲပို့ပါ။'), t);
    assert.ok(!t.includes('Attach a photo'), t);
  });

  // ---- 2/3) pending photo endpoint + reuse — real temp upload tree ----
  await test('CarsService: PENDING photo serves the armed driver photo; capture reuses it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-odo-pending-'));
    const prevUpload = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = root;
    try {
      const pendDir = path.join(root, 'odometer', 'pending');
      fs.mkdirSync(pendDir, { recursive: true });
      const pendName = '377b2789-b4ba-4e90-8228-fce86731ad98.jpg';
      const png = fakeJpeg();
      assert.ok(png.length >= 10 * 1024, 'fake jpeg passes the size floor');
      fs.writeFileSync(path.join(pendDir, pendName), png);

      const assignmentId = 'f6fe4305-e9fe-49d8-9af5-a01d473197d6';
      const requestId = '47470b05-3d42-4b89-8dd0-4c843d116741';
      const row: any = {
        id: assignmentId,
        requestId,
        vehicleId: 'veh-1',
        startOdoKm: 342423,
        endOdoKm: null,
        startOdoPhoto: '5b8e27c0-29a0-45e7-b114-533de7b2ddaf.jpg',
        endOdoPhoto: null,
        pendingOdoStage: 'BACK',
        pendingOdoPhoto: pendName,
        pendingOdoKm: 342329,
        driverArrivedAt: new Date(),
        driverBackAtOfficeAt: null,
        releasedAt: null,
        vehicle: { id: 'veh-1', vehicleNo: 'YGN-0036', currentMileage: 342423 },
        request: { id: requestId, docNumber: 'CAR-202612-0036' },
        carRequest: { sharedTripId: null },
      };
      const prisma: any = {
        carAssignment: {
          findUnique: async ({ where }: any) => (where.id === assignmentId ? { ...row } : null),
          findFirst: async () => null,
          findMany: async () => [],
          count: async () => 0,
          update: async ({ data }: any) => { Object.assign(row, data); return row; },
        },
        carTrip: { upsert: async () => ({}), findUnique: async () => null },
        vehicle: { update: async () => ({}) },
        $transaction: async (fn: any) => fn(prisma),
      };
      // UPLOAD_PATH (set above) gives the real constructor the temp upload root
      const svc: any = buildCarsService(prisma);
      svc.findByRequest = async () => ({});
      // avoid the trip mirror needing a real tx shape
      const { syncTripMirror } = require('../src/cars/trip-mirror');
      void syncTripMirror;

      // endpoint
      const got = await svc.odometerPhoto(assignmentId, 'PENDING', { userId: 'u1', username: 'admin' });
      assert.ok(got.filePath.endsWith(path.join('pending', pendName)), got.filePath);
      assert.strictEqual(got.mime, 'image/jpeg');

      // capture with NO uploaded file reuses the pending photo
      const res = await svc.captureOdometer(assignmentId, { stage: 'BACK', km: 342512 }, undefined, { userId: 'u1', username: 'admin1' });
      assert.strictEqual(res.km, 342512);
      assert.ok(row.endOdoPhoto && row.endOdoPhoto !== pendName, 'a stored copy of the pending photo');
      assert.ok(fs.existsSync(path.join(root, 'odometer', row.endOdoPhoto)), 'stored photo on disk');
    } finally {
      if (prevUpload === undefined) delete process.env.UPLOAD_PATH; else process.env.UPLOAD_PATH = prevUpload;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('web refusal with a valid photo stores it in odometer/pending, serves it, and reuse clears it', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-odo-reject-'));
    const prevUpload = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = root;
    try {
      const assignmentId = 'b7fe4305-e9fe-49d8-9af5-a01d473197d6';
      const requestId = '57470b05-3d42-4b89-8dd0-4c843d116742';
      const startPhoto = '5b8e27c0-29a0-45e7-b114-533de7b2ddaf.jpg';
      const row: any = {
        id: assignmentId,
        requestId,
        vehicleId: 'veh-1',
        startOdoKm: 342423,
        endOdoKm: null,
        startOdoPhoto: startPhoto,
        endOdoPhoto: null,
        pendingOdoStage: null,
        pendingOdoPhoto: null,
        pendingOdoFileId: null,
        pendingOdoKm: null,
        pendingOdoAt: null,
        driverArrivedAt: new Date(),
        driverBackAtOfficeAt: null,
        releasedAt: null,
        vehicle: { id: 'veh-1', vehicleNo: 'YGN-0036', currentMileage: 342423 },
        request: { id: requestId, docNumber: 'CAR-202612-0036' },
        carRequest: { sharedTripId: null },
      };
      const audits: any[] = [];
      let auditSeq = 0;
      const audit = {
        log: async (entry: any) => {
          const saved = {
            id: `00000000-0000-4000-8000-${String(++auditSeq).padStart(12, '0')}`,
            createdAt: new Date(),
            ...entry,
          };
          audits.push(saved);
          return saved;
        },
      };
      const prisma: any = {
        carAssignment: {
          findUnique: async ({ where }: any) => (where.id === assignmentId ? { ...row } : null),
          findFirst: async () => null,
          findMany: async () => [],
          count: async () => 0,
          update: async ({ data }: any) => { Object.assign(row, data); return row; },
        },
        carTrip: { upsert: async () => ({}), findUnique: async () => null },
        vehicle: { update: async () => ({}) },
        auditLog: {
          findFirst: async ({ where }: any) =>
            audits.find((a) =>
              (!where.id || a.id === where.id) &&
              (!where.action || a.action === where.action) &&
              (!where.module || a.module === where.module) &&
              (!where.recordId || a.recordId === where.recordId) &&
              (!where.newValue?.path || a.newValue?.[where.newValue.path[0]] === where.newValue.equals) &&
              (!where.createdAt?.gte || new Date(a.createdAt).getTime() >= new Date(where.createdAt.gte).getTime()),
            ) ?? null,
        },
        $transaction: async (fn: any) => fn(prisma),
      };
      const svc: any = buildCarsService(prisma, audit);
      svc.findByRequest = async () => ({});
      const validJpeg = fakeJpeg();

      // below-departure refusal keeps the valid photo in odometer/pending/
      await assert.rejects(
        () => svc.captureOdometer(assignmentId, { stage: 'BACK', km: 342329 }, { buffer: validJpeg, size: validJpeg.length }, { userId: 'u1', username: 'admin1' }),
        /cannot be less than the departure/,
      );
      assert.strictEqual(row.pendingOdoStage, 'BACK');
      assert.match(row.pendingOdoPhoto, /^[0-9a-f-]{36}\.jpg$/);
      const rejectedAudit = audits.find((a) => a.action === 'CAR_ODOMETER_REJECTED');
      assert.ok(rejectedAudit, 'web refusal writes CAR_ODOMETER_REJECTED');
      assert.strictEqual(rejectedAudit.newValue.photoName, row.pendingOdoPhoto, 'audit keeps the kept photo name');
      const pendingPath = path.join(root, 'odometer', 'pending', row.pendingOdoPhoto);
      assert.ok(fs.existsSync(pendingPath), 'rejected photo is in odometer/pending/ (the PENDING route folder)');
      assert.strictEqual(fs.existsSync(path.join(root, 'odometer', row.pendingOdoPhoto)), false, 'not in the saved-reading root');

      // Administration can view it through the same PENDING endpoint the panel uses
      const got = await svc.odometerPhoto(assignmentId, 'PENDING', { userId: 'u1', username: 'admin' });
      assert.strictEqual(got.filePath, pendingPath);
      assert.strictEqual(got.mime, 'image/jpeg');

      // recording the true number without uploading reuses it and clears the pending state
      const res = await svc.captureOdometer(assignmentId, { stage: 'BACK', km: 342512 }, undefined, { userId: 'u1', username: 'admin1' });
      assert.strictEqual(res.km, 342512);
      assert.ok(row.endOdoPhoto && fs.existsSync(path.join(root, 'odometer', row.endOdoPhoto)));
      assert.strictEqual(row.pendingOdoStage, null, 'pending stage cleared after save');
      assert.strictEqual(row.pendingOdoPhoto, null, 'pending photo cleared after save');
      assert.strictEqual(row.pendingOdoKm, null, 'pending km cleared after save');
      assert.strictEqual(fs.existsSync(pendingPath), true, 'rejected photo kept after save for the 14-day audit history');

      // the trip log opens that refusal's kept photo through its audit row id
      const hist = await svc.odometerPhoto(assignmentId, `REJECTED_${rejectedAudit.id}`, { userId: 'u1', username: 'admin' });
      assert.strictEqual(hist.filePath, pendingPath);
      assert.strictEqual(hist.mime, 'image/jpeg');
    } finally {
      if (prevUpload === undefined) delete process.env.UPLOAD_PATH; else process.env.UPLOAD_PATH = prevUpload;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('a new rejection keeps the earlier rejected photo viewable through its own audit', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-odo-rej-history-'));
    const prevUpload = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = root;
    try {
      const assignmentId = 'd7fe4305-e9fe-49d8-9af5-a01d473197d8';
      const requestId = '67470b05-3d42-4b89-8dd0-4c843d116743';
      const row: any = {
        id: assignmentId, requestId, vehicleId: 'veh-1',
        startOdoKm: 342423, endOdoKm: null, startOdoPhoto: null, endOdoPhoto: null,
        pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoFileId: null, pendingOdoKm: null, pendingOdoAt: null,
        driverArrivedAt: new Date(), driverBackAtOfficeAt: null, releasedAt: null,
        vehicle: { id: 'veh-1', vehicleNo: 'YGN-0036', currentMileage: 342423 },
        request: { id: requestId, docNumber: 'CAR-202612-0036' },
        carRequest: { sharedTripId: null },
      };
      const audits: any[] = [];
      let auditSeq = 0;
      const audit = {
        log: async (entry: any) => {
          const saved = { id: `10000000-0000-4000-8000-${String(++auditSeq).padStart(12, '0')}`, createdAt: new Date(), ...entry };
          audits.push(saved);
          return saved;
        },
      };
      const prisma: any = {
        carAssignment: {
          findUnique: async ({ where }: any) => (where.id === assignmentId ? { ...row } : null),
          findFirst: async () => null, findMany: async () => [], count: async () => 0,
          update: async ({ data }: any) => { Object.assign(row, data); return row; },
        },
        carTrip: { upsert: async () => ({}), findUnique: async () => null },
        vehicle: { update: async () => ({}) },
        auditLog: {
          findFirst: async ({ where }: any) =>
            audits.find((a) =>
              (!where.id || a.id === where.id) &&
              (!where.action || a.action === where.action) &&
              (!where.recordId || a.recordId === where.recordId) &&
              (!where.newValue?.path || a.newValue?.[where.newValue.path[0]] === where.newValue.equals),
            ) ?? null,
        },
        $transaction: async (fn: any) => fn(prisma),
      };
      const svc: any = buildCarsService(prisma, audit);
      svc.findByRequest = async () => ({});
      const actor = { userId: 'u1', username: 'admin1' };
      const jpeg1 = fakeJpeg(1280, 720);
      const jpeg2 = fakeJpeg(1280, 800);

      await assert.rejects(() => svc.captureOdometer(assignmentId, { stage: 'BACK', km: 342329 }, { buffer: jpeg1, size: jpeg1.length }, actor), /cannot be less than/);
      const first = audits.find((a) => a.action === 'CAR_ODOMETER_REJECTED');
      const firstPhoto = first.newValue.photoName;
      const firstPath = path.join(root, 'odometer', 'pending', firstPhoto);
      assert.ok(fs.existsSync(firstPath));

      await assert.rejects(() => svc.captureOdometer(assignmentId, { stage: 'BACK', km: 342400 }, { buffer: jpeg2, size: jpeg2.length }, actor), /cannot be less than/);
      const rejectedAudits = audits.filter((a) => a.action === 'CAR_ODOMETER_REJECTED');
      assert.strictEqual(rejectedAudits.length, 2);
      const secondPhoto = rejectedAudits[1].newValue.photoName;
      assert.notStrictEqual(secondPhoto, firstPhoto, 'new rejection gets its own kept file');
      assert.strictEqual(row.pendingOdoPhoto, secondPhoto, 'pending route points at the newest rejection');
      assert.ok(fs.existsSync(firstPath), 'earlier rejected photo is still kept after a newer rejection arrives');

      const oldGot = await svc.odometerPhoto(assignmentId, `REJECTED_${first.id}`, { userId: 'u1', username: 'admin' });
      assert.strictEqual(oldGot.filePath, firstPath, 'trip log opens the earlier refusal with its own audit id');
      const newGot = await svc.odometerPhoto(assignmentId, `REJECTED_${rejectedAudits[1].id}`, { userId: 'u1', username: 'admin' });
      assert.strictEqual(newGot.filePath, path.join(root, 'odometer', 'pending', secondPhoto));
    } finally {
      if (prevUpload === undefined) delete process.env.UPLOAD_PATH; else process.env.UPLOAD_PATH = prevUpload;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('legacy rejected photo in odometer root is still served and reusable', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-odo-legacy-'));
    const prevUpload = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = root;
    try {
      const assignmentId = 'c7fe4305-e9fe-49d8-9af5-a01d473197d7';
      const name = '6b8e27c0-29a0-45e7-b114-533de7b2ddaf.jpg';
      fs.mkdirSync(path.join(root, 'odometer'), { recursive: true });
      fs.writeFileSync(path.join(root, 'odometer', name), fakeJpeg());
      const row: any = {
        id: assignmentId, requestId: 'r-1', vehicleId: 'v-1',
        startOdoKm: 100, endOdoKm: null, startOdoPhoto: null, endOdoPhoto: null,
        pendingOdoStage: 'BACK', pendingOdoPhoto: name, pendingOdoKm: 90, pendingOdoAt: new Date(),
        driverArrivedAt: new Date(), driverBackAtOfficeAt: null, releasedAt: null,
        vehicle: { id: 'v-1', vehicleNo: 'T', currentMileage: 100 },
        request: { id: 'r-1', docNumber: 'X' }, carRequest: { sharedTripId: null },
      };
      const prisma: any = {
        carAssignment: {
          findUnique: async () => ({ ...row }),
          findFirst: async () => null, findMany: async () => [], count: async () => 0,
          update: async ({ data }: any) => { Object.assign(row, data); return row; },
        },
        carTrip: { upsert: async () => ({}), findUnique: async () => null },
        vehicle: { update: async () => ({}) },
        $transaction: async (fn: any) => fn(prisma),
      };
      const svc: any = buildCarsService(prisma);
      svc.findByRequest = async () => ({});
      const got = await svc.odometerPhoto(assignmentId, 'PENDING', { userId: 'u1', username: 'admin' });
      assert.strictEqual(got.filePath, path.join(root, 'odometer', name));

      const res = await svc.captureOdometer(assignmentId, { stage: 'BACK', km: 150 }, undefined, { userId: 'u1', username: 'admin1' });
      assert.strictEqual(res.km, 150);
      assert.ok(row.endOdoPhoto && fs.existsSync(path.join(root, 'odometer', row.endOdoPhoto)), 'legacy pending photo reused');
      assert.strictEqual(row.pendingOdoStage, null, 'pending stage cleared after save');
      assert.strictEqual(row.pendingOdoPhoto, null, 'pending photo cleared after save');
    } finally {
      if (prevUpload === undefined) delete process.env.UPLOAD_PATH; else process.env.UPLOAD_PATH = prevUpload;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('capture refuses with neither a stored photo nor a pending one (unchanged guard)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-odo-pending-'));
    const prevUpload = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = root;
    try {
      const assignmentId = 'a-1';
      const row: any = {
        id: assignmentId, requestId: 'r-1', vehicleId: 'v-1',
        startOdoKm: 100, endOdoKm: null, startOdoPhoto: null, endOdoPhoto: null,
        pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoKm: null,
        driverArrivedAt: new Date(), driverBackAtOfficeAt: null, releasedAt: null,
        vehicle: { id: 'v-1', vehicleNo: 'T', currentMileage: 100 },
        request: { id: 'r-1', docNumber: 'X' }, carRequest: { sharedTripId: null },
      };
      const prisma: any = {
        carAssignment: {
          findUnique: async () => ({ ...row }),
          findFirst: async () => null, findMany: async () => [], count: async () => 0,
          update: async ({ data }: any) => { Object.assign(row, data); return row; },
        },
        carTrip: { upsert: async () => ({}), findUnique: async () => null },
        vehicle: { update: async () => ({}) },
        $transaction: async (fn: any) => fn(prisma),
      };
      const svc: any = buildCarsService(prisma);
      await assert.rejects(
        () => svc.captureOdometer(assignmentId, { stage: 'BACK', km: 150 }, undefined, { userId: 'u', username: 'a' }),
        /Attach a photo/i,
      );
    } finally {
      if (prevUpload === undefined) delete process.env.UPLOAD_PATH; else process.env.UPLOAD_PATH = prevUpload;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('source pins: panel carries pending fields, OdometerBox shows + reuses them', async () => {
    const box = panelSrc('components/OdometerBox.tsx');
    assert.ok(box.includes('pendingOdoPhoto'), 'OdometerBox pending field');
    assert.ok(box.includes('stage="PENDING"'), 'OdometerBox pending thumb');
    assert.ok(box.includes('assignment.pendingOdoStage === stage'), 'save reuses pending photo of this stage');
    const svcSrc = fs.readFileSync(path.join(__dirname, '../src/cars/cars.service.ts'), 'utf8');
    assert.ok(svcSrc.includes("stage === 'PENDING'"), 'service PENDING branch');
    assert.ok(svcSrc.includes('odometer\', \'pending\''), 'service pending dir');
    assert.ok(svcSrc.includes('photo: photo ?? pendingPhoto'), 'capture reuses pending photo');
    assert.ok(svcSrc.includes('REJECTED_'), 'service serves rejection audit photo');
    assert.ok(svcSrc.includes('photoName'), 'rejection audit carries photoName');
    const panel = panelSrc('components/CarPanel.tsx');
    assert.ok(panel.includes('REJECTED_${auditId}/photo'), 'trip log loads the rejected photo by audit id');
    assert.ok(panel.includes('RejectedCarPhoto'), 'trip log renders the rejected photo');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
