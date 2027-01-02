/**
 * RC-9: a departure reading refused for being below the last recorded return
 * alerts Administration and gives the desk a one-click, note-required override.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/odo-below-return-recovery.test.ts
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
const { OdometerCaptureService } = require('../src/cars/odometer-capture.service');
const { CarsService } = require('../src/cars/cars.service');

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

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-rc9-'));
  process.env.UPLOAD_PATH = root;
  try {
    const ACTOR = { userId: 'u-admin', username: 'sysadmin' };

    // ---------- Ferry ----------
    const prevTrip = {
      id: 'f0000000-0000-4000-8000-0000000000p1',
      vehicleId: 'v1',
      status: 'CLOSED',
      endOdoKm: 20000,
      endedAt: new Date(Date.now() - 86400_000),
    };
    const trip: any = {
      id: 'f0000000-0000-4000-8000-0000000000c1',
      driverId: 'd1',
      vehicleId: 'v1',
      status: 'OPEN',
      startedAt: new Date(Date.now() - 3600_000),
      startOdoKm: null,
      startOdoPhoto: null,
      startOdoAt: null,
      endOdoKm: null,
      endOdoPhoto: null,
      endedAt: null,
      lastActivityAt: new Date(Date.now() - 3600_000),
      rejectedOdoStage: null,
      rejectedOdoKm: null,
      rejectedOdoReason: null,
      rejectedOdoPhoto: null,
      rejectedOdoAt: null,
      rejectedOdoResolvedAt: null,
      rejectedNudgeAt: null,
      correctedById: null,
      correctedAt: null,
      vehicle: { id: 'v1', vehicleNo: 'YGN-5678' },
      driver: { id: 'd1', name: 'Test Driver' },
    };
    const ferryAudits: any[] = [];
    const ferryAlerts: any[] = [];
    const driverMessages: string[] = [];
    const withVehicle = (t: any) => ({ ...t, vehicle: { id: 'v1', vehicleNo: 'YGN-5678' }, driver: { id: 'd1', name: 'Test Driver' } });
    const ferryPrisma: any = {
      ferryTrip: {
        findUnique: async ({ where }: any) => {
          if (where.id === trip.id) return withVehicle(trip);
          if (where.id === prevTrip.id) return prevTrip;
          return null;
        },
        findFirst: async ({ where, select }: any) => {
          if (where?.status === 'CLOSED' && where?.id?.not !== prevTrip.id) {
            return prevTrip;
          }
          return null;
        },
        update: async ({ where, data }: any) => {
          assert.strictEqual(where.id, trip.id);
          Object.assign(trip, data);
          return withVehicle(trip);
        },
        aggregate: async () => ({ _max: { endOdoKm: 20000 } }),
      },
      carAssignment: { findFirst: async () => null, aggregate: async () => ({ _max: { endOdoKm: null } }) },
      carTrip: { findFirst: async () => null },
      vehicle: {
        findUnique: async () => ({ id: 'v1', vehicleNo: 'YGN-5678', currentMileage: 20000, status: 'IN_USE' }),
        update: async () => ({}),
      },
      driver: {
        findUnique: async () => ({ id: 'd1', name: 'Test Driver', status: 'ON_TRIP', telegramChatId: 'chat-1' }),
        update: async () => ({}),
      },
      auditLog: { findMany: async () => ferryAudits.map((a) => ({ ...a })) },
    };
    const ferryTg: any = { sendRaw: async (_chat: string, text: string) => void driverMessages.push(text) };
    const ferrylNotifications: any = { notifyMany: async (ids: string[], data: any) => void ferryAlerts.push({ ids, data }) };
    const ferryPermissions: any = { usersWithPermissions: async () => ['u-admin'] };
    const ferrySvc: any = new FerryService(
      ferryPrisma,
      { log: async (e: any) => void ferryAudits.push({ createdAt: new Date(), ...e }) },
      new OdometerCaptureService(),
      ferryTg,
      ferrylNotifications,
      ferryPermissions,
    );

    await test('below-last-return START refusal audits details and alerts Administration', async () => {
      await assert.rejects(
        () => ferrySvc.attachStart(trip.id, { km: 19000, photo: { buffer: fakeJpeg(0x61) } }, { userId: 'driver-1', username: 'driver-telegram' }),
        /below the last recorded return of YGN-5678 \(20,000 km/,
      );
      const row = ferryAudits.find((a) => a.action === 'FERRY_START_REJECTED');
      assert.ok(row, 'FERRY_START_REJECTED audit row written');
      assert.strictEqual(row.newValue.belowLastReturn, true);
      assert.strictEqual(row.newValue.lastReturnKm, 20000);
      assert.strictEqual(row.newValue.lastReturnRefId, prevTrip.id);
      assert.strictEqual(ferryAlerts.length, 1, 'one admin alert');
      assert.strictEqual(ferryAlerts[0].data.type, 'FERRY_START_STALLED');
      assert.ok(/19000|19,000/.test(ferryAlerts[0].data.title), 'alert names the refused reading');
      assert.strictEqual(ferryAlerts[0].data.link, `/fleet?tab=ferry&openTrip=${trip.id}`);
      assert.strictEqual(trip.startOdoKm, null, 'reading not stored by the refusal');
    });

    await test('override START requires a note', async () => {
      await assert.rejects(() => ferrySvc.overrideStart(trip.id, { note: '' }, ACTOR), /needs a short note/);
      assert.strictEqual(trip.startOdoKm, null);
    });

    await test('override START accepts the refused reading, audits it, resolves it and tells the driver', async () => {
      const before = driverMessages.length;
      await ferrySvc.overrideStart(trip.id, { note: 'earlier return was a typo' }, ACTOR);
      assert.strictEqual(trip.startOdoKm, 19000);
      assert.ok(trip.startOdoPhoto, 'refused photo becomes the departure evidence');
      assert.ok(trip.startOdoAt instanceof Date);
      assert.ok(trip.rejectedOdoResolvedAt instanceof Date, 'refusal resolved');
      const row = ferryAudits.find((a) => a.action === 'FERRY_START_OVERRIDE');
      assert.ok(row, 'FERRY_START_OVERRIDE audit row written');
      assert.strictEqual(row.newValue.note, 'earlier return was a typo');
      assert.strictEqual(row.newValue.startOdoKm, 19000);
      assert.strictEqual(driverMessages.length, before + 1);
      assert.ok(/19,000 km/.test(driverMessages[driverMessages.length - 1]), 'driver told in Burmese with the reading');
    });

    await test('override START is refused once resolved (no double apply)', async () => {
      await assert.rejects(() => ferrySvc.overrideStart(trip.id, { note: 'second try' }, ACTOR), /already resolved/);
    });

    // ---------- Car ----------
    const carAlerts: any[] = [];
    const carAudits: any[] = [];
    const carPrisma: any = {
      carAssignment: {
        findFirst: async () => ({ driver: { name: 'Car Driver' }, vehicle: { vehicleNo: 'YGN-1234' } }),
        findUnique: async ({ where }: any) => {
          if (where.id !== 'a1') return null;
          return {
            id: 'a1',
            requestId: 'req-1',
            startOdoKm: null,
            pendingOdoStage: 'READY',
            pendingOdoKm: 19000,
            pendingOdoPhoto: 'p.jpg',
          };
        },
      },
      auditLog: {
        findFirst: async () => ({
          createdAt: new Date(),
          newValue: {
            stage: 'READY',
            km: 19000,
            reason: 'Departure reading (19,000 km) is below the last recorded return of YGN-1234 (20,000 km on 2026-12-31) — check the number, or correct that earlier entry first',
          },
        }),
      },
      driver: { findUnique: async () => ({ telegramChatId: 'chat-car' }) },
    };
    const carSvc: any = new CarsService(
      carPrisma,
      { usersWithPermissions: async () => ['u-admin'] },
      {},
      { notifyMany: async (ids: string[], data: any) => void carAlerts.push({ ids, data }) },
      { log: async (e: any) => void carAudits.push(e) },
      { sendRaw: async () => true },
      {},
      { publish: () => undefined },
    );

    await test('car below-return alert reaches cars.assign users with the request link', async () => {
      await carSvc.alertAdminsBelowReturn(
        'req-1',
        'READY',
        19000,
        'Departure reading (19,000 km) is below the last recorded return of YGN-1234 (20,000 km on 2026-12-31)',
        { lastReturnKm: 20000, lastReturnDate: '2026-12-31', vehicleNo: 'YGN-1234' },
      );
      assert.strictEqual(carAlerts.length, 1);
      assert.strictEqual(carAlerts[0].data.type, 'CAR_ODO_SUPERSEDED');
      assert.strictEqual(carAlerts[0].data.link, '/requests/req-1');
      assert.ok(/19,000 km/.test(carAlerts[0].data.title));
    });

    await test('car override requires a note and passes the refused READING with overrideNote', async () => {
      await assert.rejects(() => carSvc.overrideOdometer('a1', { stage: 'READY', note: ' ' }, ACTOR), /needs a short note/);
      let captured: any = null;
      carSvc.captureOdometer = async (_id: string, data: any, _photo: any, _actor: any, opts: any) => {
        captured = { data, opts };
        return { assignmentId: 'a1', stage: 'READY', km: data.km };
      };
      const res = await carSvc.overrideOdometer('a1', { stage: 'READY', note: 'earlier return was a typo' }, ACTOR);
      assert.strictEqual(res.km, 19000);
      assert.deepStrictEqual(captured, {
        data: { stage: 'READY', km: 19000 },
        opts: { overrideNote: 'earlier return was a typo' },
      });
    });

    await test('car override refuses when the latest rejection is not below-last-return', async () => {
      carPrisma.auditLog.findFirst = async () => ({ createdAt: new Date(), newValue: { stage: 'READY', km: 19000, reason: 'Departure reading is already recorded' } });
      await assert.rejects(() => carSvc.overrideOdometer('a1', { stage: 'READY', note: 'try' }, ACTOR), /no below-last-return/);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
