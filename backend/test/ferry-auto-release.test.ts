/**
 * §13 ferry auto-release + complete-missing-end tests.
 *
 * Runs the REAL FerryService against an in-memory Prisma (same shape as
 * ferry-manual.test.ts), plus the Telegram post-release follow-up replies
 * (end number/photo, /cancel, old 12 h card) and the cutoff setting audit.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-auto-release.test.ts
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
const { FerryTelegramService } = require('../src/cars/ferry-telegram.service');
const { OdometerCaptureService } = require('../src/cars/odometer-capture.service');
const { TimetableService } = require('../src/settings/timetable.service');

const ACTOR = { userId: 'u-admin', username: 'sysadmin' };
// Yangon is UTC+06:30.
const BEFORE_CUTOFF = new Date('2026-12-30T22:29:00Z'); // 31 Dec 2026 04:59 Yangon
const AT_CUTOFF = new Date('2026-12-30T22:30:00Z');     // 31 Dec 2026 05:00 Yangon
const LATE_MORNING = new Date('2026-12-31T02:30:00Z');  // 31 Dec 2026 09:00 Yangon
const PREV_0900 = new Date('2026-12-30T02:30:00Z');     // 30 Dec 2026 09:00 Yangon
const PREV_2330 = new Date('2026-12-30T17:00:00Z');     // 30 Dec 2026 23:30 Yangon
const TODAY_0010 = new Date('2026-12-30T17:40:00Z');    // 31 Dec 2026 00:10 Yangon
const TODAY_0700 = new Date('2026-12-31T00:30:00Z');    // 31 Dec 2026 07:00 Yangon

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
        } else if (op === 'lt') {
          if (!(value != null && value < (arg as any))) return false;
        } else if (op === 'lte') {
          if (!(value != null && value <= (arg as any))) return false;
        } else if (op === 'gt') {
          if (!(value != null && value > (arg as any))) return false;
        } else if (op === 'gte') {
          if (!(value != null && value >= (arg as any))) return false;
        }
      }
    } else if (cond === null ? value != null : value !== cond) return false;
  }
  return true;
}

function sortRows(rows: any[], orderBy: any): any[] {
  const list = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
  if (!list.length) return rows;
  return [...rows].sort((a, b) => {
    for (const o of list) {
      const [field, dir] = Object.entries(o)[0] as [string, string];
      const av = a[field] instanceof Date ? a[field].getTime() : a[field];
      const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
      if (av === bv) continue;
      return (av < bv ? -1 : 1) * (dir === 'desc' ? -1 : 1);
    }
    return 0;
  });
}

function setup(input: { setting?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-ferry-auto-release-'));
  process.env.UPLOAD_PATH = root;

  const drivers: any[] = [
    { id: 'd1', name: 'Kyaw Thiha Maw', status: 'ON_TRIP', telegramChatId: 'chat-1' },
    { id: 'd2', name: 'Second Driver', status: 'ON_TRIP', telegramChatId: 'chat-2' },
  ];
  const vehicles: any[] = [
    { id: 'v1', vehicleNo: 'YGN-1234', brandModel: 'Toyota', status: 'IN_USE', currentMileage: 341900 },
    { id: 'v2', vehicleNo: 'YGN-5678', brandModel: 'Toyota', status: 'IN_USE', currentMileage: 120000 },
    { id: 'v3', vehicleNo: 'YGN-9999', brandModel: 'Toyota', status: 'AVAILABLE', currentMileage: 50000 },
  ];
  const trips: any[] = [];
  const settings = new Map<string, string>();
  if (input.setting !== undefined) settings.set('car.ferry_auto_release_time', JSON.stringify(input.setting));
  const audits: any[] = [];
  const messages: { chatId: string; text: string }[] = [];
  const adminNotices: any[] = [];
  const counts = { vehicleUpdateMany: 0, driverUpdateMany: 0 };
  let seq = 0;

  const attached = (t: any) => ({
    ...t,
    vehicle: vehicles.find((v) => v.id === t.vehicleId) ?? null,
    driver: drivers.find((d) => d.id === t.driverId) ?? null,
  });

  const prisma: any = {
    ferryTrip: {
      findUnique: async ({ where }: any) => {
        const t = trips.find((x) => x.id === where.id);
        return t ? attached(t) : null;
      },
      findFirst: async ({ where, orderBy }: any) => {
        const rows = sortRows(trips.filter((x) => matches(x, where)), orderBy);
        return rows[0] ? attached(rows[0]) : null;
      },
      findMany: async ({ where, orderBy }: any) =>
        sortRows(trips.filter((x) => matches(x, where)), orderBy).map(attached),
      count: async ({ where }: any) => trips.filter((x) => matches(x, where)).length,
      updateMany: async ({ where, data }: any) => {
        const rows = trips.filter((x) => matches(x, where));
        for (const r of rows) Object.assign(r, data);
        return { count: rows.length };
      },
      update: async ({ where, data }: any) => {
        const t = trips.find((x) => x.id === where.id);
        if (t) Object.assign(t, data);
        return t ? attached(t) : null;
      },
      aggregate: async ({ where }: any) => {
        const rows = trips.filter((x) => matches(x, where) && x.endOdoKm != null);
        return { _max: { endOdoKm: rows.length ? Math.max(...rows.map((r) => r.endOdoKm)) : null } };
      },
      create: async ({ data }: any) => {
        seq++;
        const row: any = {
          id: `a0000000-0000-4000-8000-0000000000${String(seq).padStart(2, '0')}`,
          autoReleasedAt: null, correctionNote: null, correctedAt: null, correctedById: null,
          endedAt: null, endOdoKm: null, endOdoPhoto: null, startOdoAt: null,
          rejectedOdoStage: null, rejectedOdoKm: null, rejectedOdoReason: null, rejectedOdoPhoto: null,
          rejectedOdoAt: null, rejectedOdoResolvedAt: null, rejectedNudgeAt: null,
          ...data,
        };
        trips.push(row);
        return attached(row);
      },
    },
    systemSetting: {
      findUnique: async ({ where }: any) =>
        settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null,
      upsert: async ({ where, update, create }: any) => {
        settings.set(where.key, (update ?? create).value);
        return { key: where.key, value: settings.get(where.key) };
      },
    },
    vehicle: {
      findUnique: async ({ where }: any) => vehicles.find((v) => v.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const v = vehicles.find((x) => x.id === where.id);
        if (v) Object.assign(v, data);
        return v ?? null;
      },
      updateMany: async ({ where, data }: any) => {
        counts.vehicleUpdateMany++;
        const v = vehicles.find((x) => x.id === where.id);
        if (!v) return { count: 0 };
        if (where.status && v.status !== where.status) return { count: 0 };
        Object.assign(v, data);
        return { count: 1 };
      },
    },
    driver: {
      findUnique: async ({ where }: any) => drivers.find((d) => d.id === where.id) ?? null,
      findFirst: async ({ where }: any) => drivers.find((d) => matches(d, where)) ?? null,
      update: async ({ where, data }: any) => {
        const d = drivers.find((x) => x.id === where.id);
        if (d) Object.assign(d, data);
        return d ?? null;
      },
      updateMany: async ({ where, data }: any) => {
        counts.driverUpdateMany++;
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
    carAssignment: {
      findFirst: async () => null,
      findMany: async () => [],
      aggregate: async () => ({ _max: { endOdoKm: null } }),
    },
    carRequest: { findFirst: async () => null },
    carTrip: { findFirst: async () => null },
    auditLog: { findMany: async () => [], count: async () => 0 },
  };

  const audit = { log: async (e: any) => void audits.push({ ...e }) };
  const telegram = { sendRaw: async (chatId: string, text: string) => void messages.push({ chatId, text }) };
  const notifications = { notifyMany: async (userIds: string[], payload: any) => void adminNotices.push({ userIds, payload }) };
  const permissions = { usersWithPermissions: async () => ['admin-1'] };
  const capture = new OdometerCaptureService();
  const svc: any = new FerryService(prisma, audit, capture, telegram, notifications, permissions);
  const timetable: any = new TimetableService(prisma, audit);

  const addTrip = (over: any = {}) => {
    seq++;
    const row: any = {
      id: `b0000000-0000-4000-8000-0000000000${String(seq).padStart(2, '0')}`,
      driverId: 'd1', vehicleId: 'v1', status: 'OPEN',
      startedAt: PREV_0900, endedAt: null,
      startOdoKm: 341925, startOdoPhoto: 'start-photo.jpg',
      endOdoKm: null, endOdoPhoto: null,
      autoReleasedAt: null, correctionNote: null, correctedAt: null, correctedById: null,
      startOdoAt: null, rejectedOdoStage: null, rejectedOdoKm: null, rejectedOdoReason: null,
      rejectedOdoPhoto: null, rejectedOdoAt: null, rejectedOdoResolvedAt: null, rejectedNudgeAt: null,
      ...over,
    };
    trips.push(row);
    return row;
  };

  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { prisma, svc, timetable, drivers, vehicles, trips, settings, audits, messages, adminNotices, counts, addTrip, cleanup, root, telegram };
}

async function main() {
  // ---------------------------------------------------------------
  // autoRelease()
  // ---------------------------------------------------------------
  {
    const w = setup();
    try {
      const prev = w.addTrip({ startedAt: PREV_0900 });
      await test('autoRelease: before cutoff (04:59 Yangon) releases nothing', async () => {
        const n = await w.svc.autoRelease(BEFORE_CUTOFF, { username: 'system' });
        assert.strictEqual(n, 0);
        assert.strictEqual(prev.status, 'OPEN');
        assert.strictEqual(prev.autoReleasedAt, null);
        assert.strictEqual(w.audits.filter((a) => a.action === 'FERRY_TRIP_AUTO_RELEASED').length, 0);
        assert.strictEqual(w.messages.length, 0);
      });

      await test('autoRelease: at cutoff releases a previous-day OPEN trip without inventing end readings', async () => {
        const n = await w.svc.autoRelease(AT_CUTOFF, { username: 'system' });
        assert.strictEqual(n, 1);
        assert.strictEqual(prev.status, 'CANCELLED');
        assert.strictEqual(prev.autoReleasedAt.getTime(), AT_CUTOFF.getTime());
        assert.strictEqual(prev.endOdoKm, null, 'end km not invented');
        assert.strictEqual(prev.endOdoPhoto, null, 'end photo not invented');
        assert.strictEqual(prev.endedAt, null, 'endedAt not invented');
        assert.ok(String(prev.correctionNote).includes('05:00'), 'cutoff recorded in note');
        assert.strictEqual(w.vehicles.find((v) => v.id === 'v1').status, 'AVAILABLE', 'vehicle freed');
        assert.strictEqual(w.drivers.find((d) => d.id === 'd1').status, 'AVAILABLE', 'driver freed');
        const hit = w.audits.find((a) => a.action === 'FERRY_TRIP_AUTO_RELEASED');
        assert.ok(hit, 'audit written');
        assert.strictEqual(hit.module, 'CARS');
        assert.strictEqual(hit.recordId, prev.id);
        assert.strictEqual(hit.oldValue.status, 'OPEN');
        assert.strictEqual(hit.newValue.status, 'CANCELLED');
        assert.strictEqual(hit.newValue.vehicleNo, 'YGN-1234');
        assert.strictEqual(hit.newValue.driverName, 'Kyaw Thiha Maw');
        assert.strictEqual(hit.newValue.cutoffTime, '05:00');
        assert.strictEqual(hit.newValue.timezone, 'Asia/Yangon');
        assert.strictEqual(hit.newValue.endOdoKm, null);
        assert.strictEqual(hit.newValue.endOdoPhoto, null);
        assert.strictEqual(hit.newValue.endedAt, null);
        assert.strictEqual(hit.newValue.startedDate, undefined);
        assert.ok(hit.newValue.dayBoundary, 'day boundary recorded');
        const dm = w.messages.find((m) => m.chatId === 'chat-1');
        assert.ok(dm, 'driver notice sent');
        assert.ok(dm.text.includes('YGN-1234'), 'driver notice has vehicle');
        assert.ok(dm.text.includes('30.12.2026'), 'driver notice has started date');
        assert.ok(dm.text.includes('31.12.2026'), 'driver notice has release date');
        assert.ok(dm.text.includes('05:00'), 'driver notice has cutoff');
        const an = w.adminNotices.find((x) => x.payload?.title?.includes('YGN-1234'));
        assert.ok(an, 'Admin notification sent');
        assert.deepStrictEqual(an.userIds, ['admin-1']);
        assert.ok(String(an.payload.body).includes('Kyaw Thiha Maw'));
        assert.ok(String(an.payload.body).includes('05:00'));
      });

      await test('autoRelease: a second tick is idempotent (no duplicate audit or notice)', async () => {
        const beforeAudits = w.audits.length;
        const beforeMsgs = w.messages.length;
        const beforeNotices = w.adminNotices.length;
        const n = await w.svc.autoRelease(LATE_MORNING, { username: 'system' });
        assert.strictEqual(n, 0);
        assert.strictEqual(w.audits.length, beforeAudits);
        assert.strictEqual(w.messages.length, beforeMsgs);
        assert.strictEqual(w.adminNotices.length, beforeNotices);
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const morning = w.addTrip({ startedAt: TODAY_0700, vehicleId: 'v1', driverId: 'd1' });
      w.vehicles.find((v) => v.id === 'v1').status = 'IN_USE';
      w.drivers.find((d) => d.id === 'd1').status = 'ON_TRIP';
      // second driver/car for the after-midnight trip
      const afterMidnight = w.addTrip({ startedAt: TODAY_0010, vehicleId: 'v2', driverId: 'd2' });
      w.vehicles.find((v) => v.id === 'v2').status = 'IN_USE';
      w.drivers.find((d) => d.id === 'd2').status = 'ON_TRIP';
      await test("autoRelease: today's trips (00:10 and 07:00 Morning Ferry) are never touched, even at 09:00", async () => {
        const n = await w.svc.autoRelease(LATE_MORNING, { username: 'system' });
        assert.strictEqual(n, 0);
        assert.strictEqual(morning.status, 'OPEN');
        assert.strictEqual(afterMidnight.status, 'OPEN');
        assert.strictEqual(morning.autoReleasedAt, null);
        assert.strictEqual(w.vehicles.find((v) => v.id === 'v1').status, 'IN_USE');
        assert.strictEqual(w.drivers.find((d) => d.id === 'd1').status, 'ON_TRIP');
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const a = w.addTrip({ startedAt: PREV_0900, vehicleId: 'v1', driverId: 'd1' });
      const b = w.addTrip({ startedAt: PREV_2330, vehicleId: 'v2', driverId: 'd2' });
      const today = w.addTrip({ startedAt: TODAY_0700, vehicleId: 'v3', driverId: 'd1' });
      w.vehicles.find((v) => v.id === 'v3').status = 'IN_USE';
      await test('autoRelease: releases both previous-day trips (09:00 and 23:30) and leaves the 07:00 trip open', async () => {
        const n = await w.svc.autoRelease(LATE_MORNING, { username: 'system' });
        assert.strictEqual(n, 2);
        assert.strictEqual(a.status, 'CANCELLED');
        assert.strictEqual(b.status, 'CANCELLED');
        assert.strictEqual(today.status, 'OPEN');
        assert.strictEqual(w.audits.filter((x) => x.action === 'FERRY_TRIP_AUTO_RELEASED').length, 2);
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const incomplete = w.addTrip({ startedAt: PREV_0900, startOdoKm: null, startOdoPhoto: null });
      await test('autoRelease: an incomplete start is released the same way', async () => {
        const n = await w.svc.autoRelease(AT_CUTOFF, { username: 'system' });
        assert.strictEqual(n, 1);
        assert.strictEqual(incomplete.status, 'CANCELLED');
        assert.strictEqual(incomplete.startOdoKm, null);
        assert.strictEqual(w.vehicles.find((v) => v.id === 'v1').status, 'AVAILABLE');
        assert.strictEqual(w.drivers.find((d) => d.id === 'd1').status, 'AVAILABLE');
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup({ setting: '06:30' });
    try {
      const prev = w.addTrip({ startedAt: PREV_0900 });
      await test('autoRelease: the configured cutoff (06:30) is honoured', async () => {
        assert.strictEqual(await w.svc.autoRelease(AT_CUTOFF, { username: 'system' }), 0);
        assert.strictEqual(prev.status, 'OPEN');
        const at0630 = new Date('2026-12-31T00:00:00Z'); // 06:30 Yangon
        assert.strictEqual(await w.svc.autoRelease(at0630, { username: 'system' }), 1);
        assert.strictEqual(prev.status, 'CANCELLED');
        const hit = w.audits.find((a) => a.action === 'FERRY_TRIP_AUTO_RELEASED');
        assert.strictEqual(hit.newValue.cutoffTime, '06:30');
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const prev = w.addTrip({ startedAt: PREV_0900 });
      // simulate a competing driver end / Admin close that won the race
      const origUpdateMany = w.prisma.ferryTrip.updateMany;
      w.prisma.ferryTrip.updateMany = async () => ({ count: 0 });
      await test('autoRelease: a lost atomic claim releases nothing and writes no audit/notice', async () => {
        const n = await w.svc.autoRelease(AT_CUTOFF, { username: 'system' });
        assert.strictEqual(n, 0);
        assert.strictEqual(prev.status, 'OPEN');
        assert.strictEqual(w.audits.filter((a) => a.action === 'FERRY_TRIP_AUTO_RELEASED').length, 0);
        assert.strictEqual(w.messages.length, 0);
        assert.strictEqual(w.adminNotices.length, 0);
      });
      w.prisma.ferryTrip.updateMany = origUpdateMany;
    } finally {
      w.cleanup();
    }
  }

  // ---------------------------------------------------------------
  // completeAutoReleased()
  // ---------------------------------------------------------------
  const cancelledTrip = (w: ReturnType<typeof setup>, over: any = {}) =>
    w.addTrip({
      status: 'CANCELLED',
      autoReleasedAt: AT_CUTOFF,
      correctionNote: 'Auto-released: previous-day trip still open at 05:00 Yangon cutoff',
      endedAt: null, endOdoKm: null, endOdoPhoto: null,
      ...over,
    });

  {
    const w = setup();
    try {
      const open = w.addTrip({ status: 'OPEN', vehicleId: 'v1', driverId: 'd1' });
      const closed = w.addTrip({
        status: 'CLOSED', vehicleId: 'v2', driverId: 'd2', startedAt: PREV_0900,
        endedAt: new Date('2026-12-30T04:00:00Z'), endOdoKm: 120020,
      });
      const manual = w.addTrip({ status: 'CANCELLED', autoReleasedAt: null, vehicleId: 'v3', driverId: 'd2' });
      await test('completeAutoReleased: rejects OPEN, CLOSED and manually cancelled rows', async () => {
        await assert.rejects(() => w.svc.completeAutoReleased(open.id, { note: 'finish open', endOdoKm: 341940 }, ACTOR), /Use End trip or correction for an open trip/);
        await assert.rejects(() => w.svc.completeAutoReleased(closed.id, { note: 'already done', endOdoKm: 120025 }, ACTOR), /already closed/);
        await assert.rejects(() => w.svc.completeAutoReleased(manual.id, { note: 'manual cancel', endOdoKm: 50030 }, ACTOR), /manually cancelled/);
        assert.strictEqual(manual.status, 'CANCELLED');
        assert.strictEqual(manual.endOdoKm, null);
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const auto = cancelledTrip(w);
      await test('completeAutoReleased: requires a note, a return reading and valid km/time bounds', async () => {
        const id = auto.id;
        await assert.rejects(() => w.svc.completeAutoReleased(id, { note: ' ', endOdoKm: 341940 }, ACTOR), /short note/);
        await assert.rejects(() => w.svc.completeAutoReleased(id, { note: 'missing km' }, ACTOR), /Return reading is required/);
        await assert.rejects(() => w.svc.completeAutoReleased(id, { note: 'below start', endOdoKm: 341900 }, ACTOR), /cannot be less than the departure/);
        await assert.rejects(() => w.svc.completeAutoReleased(id, { note: 'too high', endOdoKm: 341925 + 250 }, ACTOR), /more than 200 km/);
        await assert.rejects(
          () => w.svc.completeAutoReleased(id, { note: 'before start', endOdoKm: 341940, endedAt: '2026-12-30T01:00:00Z' }, ACTOR),
          /before the departure/,
        );
        await assert.rejects(
          () => w.svc.completeAutoReleased(id, { note: 'future', endOdoKm: 341940, endedAt: new Date(Date.now() + 86_400_000).toISOString() }, ACTOR),
          /future/,
        );
        assert.strictEqual(auto.status, 'CANCELLED');
        assert.strictEqual(auto.endOdoKm, null);
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const old = cancelledTrip(w, {
        startedAt: new Date(Date.now() - 31 * 86_400_000),
        autoReleasedAt: new Date(Date.now() - 30 * 86_400_000),
      });
      await test('completeAutoReleased: rejects a trip older than 30 days', async () => {
        await assert.rejects(() => w.svc.completeAutoReleased(old.id, { note: 'too old', endOdoKm: 341950 }, ACTOR), /Only the last 30 days/);
        assert.strictEqual(old.status, 'CANCELLED');
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const auto = cancelledTrip(w);
      w.vehicles.find((v) => v.id === 'v1').status = 'AVAILABLE';
      w.drivers.find((d) => d.id === 'd1').status = 'AVAILABLE';
      await test('completeAutoReleased: closes the trip, recomputes mileage, audits and notifies the driver', async () => {
        const endedAt = '2026-12-30T04:00:00Z';
        const beforeVehicleUpdates = w.counts.vehicleUpdateMany;
        const beforeDriverUpdates = w.counts.driverUpdateMany;
        const done = await w.svc.completeAutoReleased(auto.id, {
          note: 'missing end from driver',
          endOdoKm: 341945,
          endedAt,
        }, ACTOR);
        assert.strictEqual(done.status, 'CLOSED');
        assert.strictEqual(done.endOdoKm, 341945);
        assert.strictEqual(done.endedAt.getTime(), new Date(endedAt).getTime());
        assert.strictEqual(done.autoReleasedAt.getTime(), AT_CUTOFF.getTime(), 'autoReleasedAt kept for history');
        assert.ok(done.correctionNote.includes('Auto-released:'), 'original auto-release note kept');
        assert.ok(done.correctionNote.includes('Completed after auto-release: missing end from driver'));
        assert.strictEqual(done.distanceKm, 20);
        assert.strictEqual(w.vehicles.find((v) => v.id === 'v1').currentMileage, 341945, 'vehicle mileage recomputed');
        assert.strictEqual(w.vehicles.find((v) => v.id === 'v1').status, 'AVAILABLE');
        assert.strictEqual(w.drivers.find((d) => d.id === 'd1').status, 'AVAILABLE');
        assert.strictEqual(w.counts.vehicleUpdateMany, beforeVehicleUpdates, 'vehicle not released again');
        assert.strictEqual(w.counts.driverUpdateMany, beforeDriverUpdates, 'driver not released again');
        const hit = w.audits.filter((a) => a.action === 'FERRY_TRIP_AUTO_RELEASE_COMPLETED').pop();
        assert.ok(hit, 'completion audit written');
        assert.strictEqual(hit.module, 'CARS');
        assert.strictEqual(hit.recordId, auto.id);
        assert.strictEqual(hit.oldValue.status, 'CANCELLED');
        assert.strictEqual(hit.newValue.status, 'CLOSED');
        assert.strictEqual(hit.newValue.endOdoKm, 341945);
        assert.strictEqual(hit.newValue.note, 'missing end from driver');
        assert.strictEqual(hit.newValue.mileageAfter, 341945);
        const dm = w.messages.filter((m) => m.chatId === 'chat-1').pop();
        assert.ok(dm, 'driver completion notice sent');
        assert.ok(dm.text.includes('YGN-1234'));
        assert.ok(dm.text.includes('341,925'));
        assert.ok(dm.text.includes('341,945'));
        assert.ok(dm.text.includes('missing end from driver'));
      });

      await test('completeAutoReleased: a second submission is refused (already closed)', async () => {
        await assert.rejects(
          () => w.svc.completeAutoReleased(auto.id, { note: 'double submit', endOdoKm: 341946 }, ACTOR),
          /already closed/,
        );
        assert.strictEqual(w.audits.filter((a) => a.action === 'FERRY_TRIP_AUTO_RELEASE_COMPLETED').length, 1);
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const auto = cancelledTrip(w);
      w.addTrip({
        status: 'OPEN', vehicleId: 'v1', driverId: 'd2',
        startedAt: new Date('2026-12-30T06:00:00Z'), startOdoKm: 341990, startOdoPhoto: 'next-start.jpg',
      });
      await test('completeAutoReleased: next recorded reading guard refuses a higher return km', async () => {
        await assert.rejects(
          () => w.svc.completeAutoReleased(auto.id, { note: 'next guard', endOdoKm: 342000, endedAt: '2026-12-30T04:00:00Z' }, ACTOR),
          /next recorded reading/,
        );
        assert.strictEqual(auto.status, 'CANCELLED');
        assert.strictEqual(auto.endOdoKm, null);
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const auto = cancelledTrip(w);
      const overlap = w.addTrip({
        status: 'OPEN', vehicleId: 'v1', driverId: 'd2',
        startedAt: new Date('2026-12-30T03:00:00Z'), startOdoKm: 341925, startOdoPhoto: 'overlap-start.jpg',
      });
      await test('completeAutoReleased: overlapping trip and existing-photo guards refuse cleanly', async () => {
        const endedAt = '2026-12-30T04:00:00Z';
        await assert.rejects(
          () => w.svc.completeAutoReleased(auto.id, { note: 'overlap', endOdoKm: 341950, endedAt }, ACTOR),
          /already has a ferry trip in that window/,
        );
        overlap.status = 'CANCELLED';
        auto.endOdoPhoto = 'existing-end.jpg';
        await assert.rejects(
          () => w.svc.completeAutoReleased(auto.id, { note: 'photo exists', endOdoKm: 341950, endedAt, endPhoto: { buffer: fakeJpeg(0x71) } }, ACTOR),
          /Return photo already exists/,
        );
        auto.endOdoPhoto = null;
        assert.strictEqual(auto.status, 'CANCELLED');
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const auto = cancelledTrip(w);
      w.addTrip({
        status: 'CLOSED', vehicleId: 'v2', driverId: 'd1',
        startedAt: new Date('2026-12-30T02:45:00Z'), endedAt: new Date('2026-12-30T03:30:00Z'),
        startOdoKm: 120000, endOdoKm: 120010,
      });
      await test('completeAutoReleased: driver overlap guard refuses a second trip in the window', async () => {
        await assert.rejects(
          () => w.svc.completeAutoReleased(auto.id, { note: 'driver overlap', endOdoKm: 341950, endedAt: '2026-12-30T04:00:00Z' }, ACTOR),
          /Driver already has a ferry trip in that window/,
        );
        assert.strictEqual(auto.status, 'CANCELLED');
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const auto = cancelledTrip(w);
      await test('completeAutoReleased: accepts a new return photo and records it', async () => {
        const capture = w.svc.capture;
        const origStore = capture.storePhoto.bind(capture);
        capture.storePhoto = async () => ({ stored: 'auto-end-photo.jpg' });
        try {
          const done = await w.svc.completeAutoReleased(auto.id, {
            note: 'photo attached by admin',
            endOdoKm: 341955,
            endedAt: '2026-12-30T04:00:00Z',
            endPhoto: { buffer: fakeJpeg(0x63) },
          }, ACTOR);
          assert.strictEqual(done.status, 'CLOSED');
          assert.strictEqual(done.endOdoPhoto, 'auto-end-photo.jpg');
          const hit = w.audits.filter((a) => a.action === 'FERRY_TRIP_AUTO_RELEASE_COMPLETED').pop();
          assert.strictEqual(hit.newValue.newEndPhoto, 'auto-end-photo.jpg');
        } finally {
          capture.storePhoto = origStore;
        }
      });
    } finally {
      w.cleanup();
    }
  }

  // ---------------------------------------------------------------
  // Ferry auto-release cutoff setting (Settings UI / audit)
  // ---------------------------------------------------------------
  {
    const w = setup();
    try {
      await test('cutoff setting: defaults to 05:00 and saves with an audit row', async () => {
        assert.strictEqual(await w.timetable.ferryAutoReleaseTime(), '05:00');
        const saved = await w.timetable.setFerryAutoReleaseTime('06:15', ACTOR);
        assert.strictEqual(saved, '06:15');
        assert.strictEqual(JSON.parse(w.settings.get('car.ferry_auto_release_time')).valueOf(), '06:15');
        assert.strictEqual(await w.timetable.ferryAutoReleaseTime(), '06:15');
        const hit = w.audits.filter((a) => a.action === 'FERRY_AUTO_RELEASE_TIME_UPDATED').pop();
        assert.ok(hit, 'audit row written');
        assert.strictEqual(hit.module, 'SETTINGS');
        assert.strictEqual(hit.recordId, 'car.ferry_auto_release_time');
        assert.deepStrictEqual(hit.oldValue, { time: '05:00' });
        assert.deepStrictEqual(hit.newValue, { time: '06:15' });
      });

      await test('cutoff setting: rejects invalid times', async () => {
        await assert.rejects(() => w.timetable.setFerryAutoReleaseTime('25:00', ACTOR), /HH:mm/);
        await assert.rejects(() => w.timetable.setFerryAutoReleaseTime('5am', ACTOR), /HH:mm/);
        assert.strictEqual(await w.timetable.ferryAutoReleaseTime(), '06:15');
      });
    } finally {
      w.cleanup();
    }
  }

  // ---------------------------------------------------------------
  // Telegram follow-up after auto-release (editable reply)
  // ---------------------------------------------------------------
  {
    const w = setup();
    try {
      const auto = w.addTrip({
        status: 'CANCELLED', autoReleasedAt: AT_CUTOFF,
        startedAt: PREV_0900, endedAt: null, endOdoKm: null, endOdoPhoto: null,
      });
      const ferryStub = {
        attachEnd: async () => { throw new Error('must not attach a return number after auto-release'); },
        attachLateEndPhoto: async () => { throw new Error('must not attach a photo after auto-release'); },
        cancelForDriver: async () => { throw new Error('must not cancel again'); },
      };
      const svc = new FerryTelegramService(w.prisma, ferryStub, w.telegram, { notifyMany: async () => undefined }, { usersWithPermissions: async () => [] });
      svc.wire();

      const lastMsg = () => w.messages[w.messages.length - 1];

      await test('telegram: a return number after auto-release gets the editable follow-up and changes nothing', async () => {
        const before = w.messages.length;
        const handled = await svc.handleText('chat-1', '341945');
        assert.strictEqual(handled, true);
        assert.strictEqual(w.messages.length, before + 1);
        const text = lastMsg().text;
        assert.ok(text.includes('YGN-1234'));
        assert.ok(text.includes('05:00'));
        assert.ok(text.includes('အလိုအလျောက် cancel'));
        assert.ok(text.includes('Administration'));
        assert.strictEqual(auto.status, 'CANCELLED');
        assert.strictEqual(auto.endOdoKm, null);
      });

      await test('telegram: /cancel after auto-release gets the same follow-up, not a second cancel', async () => {
        const handled = await svc.handleText('chat-1', '/cancel');
        assert.strictEqual(handled, true);
        assert.ok(lastMsg().text.includes('အလိုအလျောက် cancel'));
        assert.strictEqual(auto.status, 'CANCELLED');
      });

      await test('telegram: a late return photo after auto-release is answered and not attached', async () => {
        const handled = await svc.handleLatePhoto('chat-1', { buffer: fakeJpeg(0x64), size: 16384 });
        assert.strictEqual(handled, true);
        assert.ok(lastMsg().text.includes('YGN-1234'));
        assert.strictEqual(auto.endOdoPhoto, null);
      });

      await test('telegram: an old 12 h card ✖️ for an auto-released trip gets the follow-up', async () => {
        const handled = await svc.handleCallback(`ferry:cancel:${auto.id}`, 'chat-1');
        assert.strictEqual(handled, true);
        assert.ok(lastMsg().text.includes('YGN-1234'));
        assert.strictEqual(auto.status, 'CANCELLED');
      });

      await test('telegram: a saved follow-up template and custom cutoff are used', async () => {
        const custom = new FerryTelegramService(
          {
            ...w.prisma,
            systemSetting: {
              findUnique: async ({ where }: any) => {
                if (where.key === 'telegram.driver.templates') return { key: where.key, value: JSON.stringify({ ferryAutoReleasedFollowUp: 'AUTO {vehicleNo} {autoReleaseTime}' }) };
                return w.prisma.systemSetting.findUnique({ where });
              },
            },
          },
          ferryStub, w.telegram, { notifyMany: async () => undefined }, { usersWithPermissions: async () => [] },
        );
        w.settings.set('car.ferry_auto_release_time', JSON.stringify('06:45'));
        await custom.handleText('chat-1', '341945');
        assert.strictEqual(lastMsg().text, 'AUTO YGN-1234 06:45');
      });
    } finally {
      w.cleanup();
    }
  }

  {
    const w = setup();
    try {
      const closed = w.addTrip({
        status: 'CLOSED', startedAt: PREV_0900,
        endedAt: new Date('2026-12-30T04:00:00Z'), endOdoKm: 341940, endOdoPhoto: 'end.jpg',
      });
      const ferryStub = { attachEnd: async () => { throw new Error('no open trip'); }, attachLateEndPhoto: async () => ({ state: 'ALREADY' }), cancelForDriver: async () => undefined };
      const svc = new FerryTelegramService(w.prisma, ferryStub, w.telegram, { notifyMany: async () => undefined }, { usersWithPermissions: async () => [] });
      await test('telegram: a driver whose latest trip is CLOSED keeps the old behavior (no follow-up)', async () => {
        const handled = await svc.handleText('chat-1', '341950');
        assert.strictEqual(handled, false);
        assert.strictEqual(w.messages.length, 0);
        assert.strictEqual(closed.status, 'CLOSED');
      });
    } finally {
      w.cleanup();
    }
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

void main();
