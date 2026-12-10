/**
 * Odometer cross-trip check — two trips for the SAME driver on the SAME day
 * must never swap readings.
 *
 * Checked live (unit level) on 2026-12-10, then kept here permanently:
 *  1. Trip B's departure (READY) photo + number lands on B only; trip A is
 *     untouched.
 *  2. A stale confirm card for trip A (odo:ok:<A>) is refused while trip B
 *     is the armed capture — nothing is recorded for either trip.
 *  3. After a restart (empty in-memory map) loadPending() resumes the NEWEST
 *     armed row (B), not the older still-armed trip A.
 *  4. A dashboard photo with nothing armed re-arms from the newest trip
 *     first (resumeOdometerCapture), so B's photo cannot become A's BACK
 *     reading.
 *
 * Mock Prisma with an in-memory assignment store, REAL TelegramService
 * routing (photo → number → confirm card → resume). The capture executor is
 * a stub that writes the reading onto the row it was GIVEN, so a wrong
 * assignment id fails the snapshot assertion on the other trip.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-odometer-cross-trip.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-odo-cross-' + process.pid;

const assert = require('assert');
const fs = require('fs');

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

const { TelegramService } = require('../src/telegram/telegram.service');

const CHAT = '4242';
const DRIVER = 'drv-1';
const A = 'as-trip-a';
const B = 'as-trip-b';
const now = Date.now();
const HOUR = 3600_000;

function tripRow(id: string, seed: Record<string, unknown> = {}) {
  return {
    id,
    driverId: DRIVER,
    vehicleId: 'veh-1',
    assignedAt: new Date(now - 3 * HOUR),
    startOdoKm: null,
    endOdoKm: null,
    driverArrivedAt: null,
    driverBackAtOfficeAt: null,
    releasedAt: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    request: { carRequest: { endDate: new Date(now + 2 * HOUR) } },
    ...seed,
  } as any;
}

function build(rows: any[]) {
  const store: Record<string, any> = {};
  for (const r of rows) store[r.id] = r;
  const updates: any[] = [];
  const captures: any[] = [];
  const gateCalls: any[] = [];
  const calls: any[] = [];
  const marks: [string | null | undefined, string][] = [];
  let lastLoadQuery: any = null;
  let lastResumeQuery: any = null;

  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    driver: { findFirst: async () => ({ id: DRIVER }) },
    telegramInboundMessage: { findFirst: async () => null },
    carAssignment: {
      findUnique: async (args: any) => store[args?.where?.id] ?? null,
      // loadPending(): newest armed row wins — the mock honours the orderBy
      // it is given, so a wrong order in the service fails here.
      findFirst: async (args: any) => {
        lastLoadQuery = args;
        const since: Date = args.where.pendingOdoAt.gte;
        const armed = Object.values(store)
          .filter((r: any) => r.pendingOdoStage && r.pendingOdoAt >= since)
          .sort((x: any, y: any) => y.pendingOdoAt - x.pendingOdoAt);
        return armed[0] ?? null;
      },
      // resumeOdometerCapture(): today's trips, newest assignment first.
      findMany: async (args: any) => {
        lastResumeQuery = args;
        const since: Date = args.where.OR[0].driverBackAtOfficeAt.gte;
        const list = Object.values(store)
          .filter(
            (r: any) =>
              r.driverId === args.where.driverId &&
              ((r.driverBackAtOfficeAt != null && r.driverBackAtOfficeAt >= since) ||
                (r.driverArrivedAt != null && r.driverArrivedAt >= since)),
          )
          .sort((x: any, y: any) => y.assignedAt - x.assignedAt);
        return args.take ? list.slice(0, args.take) : list;
      },
      update: async (args: any) => {
        const row = store[args.where.id];
        updates.push(args);
        if (row) Object.assign(row, args.data);
        return row;
      },
    },
  };

  const svc: any = new TelegramService(prisma, {} as any, { usersWithPermissions: async () => [] } as any, {} as any);
  svc.inbound = {
    capture: async () => ({ id: 'row-1', announcementId: null }),
    markHandled: async (id: string, by: string) => {
      marks.push([id, by]);
    },
  };
  svc.config = async () => ({ token: 'test-token', enabled: true });
  svc.call = async (method: string, payload: any) => {
    calls.push({ method, payload });
    return { file_path: 'photos/odo.jpg', message_id: 1 };
  };
  // the executor writes the reading onto the assignment it was GIVEN
  svc.odoRef = {
    capture: async (assignmentId: string, data: any) => {
      captures.push({ assignmentId, ...data });
      const row = store[assignmentId];
      if (row) {
        if (data.stage === 'READY') row.startOdoKm = data.km;
        else row.endOdoKm = data.km;
      }
      return {};
    },
  };
  svc.finishKiloGate = async (assignmentId: string, stage: string) => {
    gateCalls.push({ assignmentId, stage });
  };

  const realFetch = global.fetch;
  global.fetch = (async () => ({
    ok: true,
    arrayBuffer: async () => Buffer.from('jpeg-bytes'),
  })) as any;

  return {
    svc,
    store,
    updates,
    captures,
    gateCalls,
    calls,
    marks,
    get lastLoadQuery() {
      return lastLoadQuery;
    },
    get lastResumeQuery() {
      return lastResumeQuery;
    },
    replies: () => calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.payload?.text ?? '')),
    restore: () => {
      global.fetch = realFetch;
    },
  };
}

const photoUpdate = {
  update_id: 1,
  message: { message_id: 71, chat: { id: Number(CHAT) }, photo: [{ file_id: 'file-b', file_size: 900 }] },
};
const textUpdate = (text: string) => ({ update_id: 2, message: { message_id: 72, chat: { id: Number(CHAT) }, text } });

// armOdo() persists fire-and-forget — give the row update time to land
const flush = () => new Promise((r) => setTimeout(r, 25));
const snap = (row: any) => JSON.stringify(row);

async function main() {
  console.log('telegram odometer cross-trip (two trips, one driver)');

  await test("trip B's start reading lands on B/READY only — trip A untouched", async () => {
    const a = tripRow(A, {
      assignedAt: new Date(now - 5 * HOUR),
      startOdoKm: 1000,
      driverArrivedAt: new Date(now - 4 * HOUR),
    });
    const b = tripRow(B, { assignedAt: new Date(now - 1 * HOUR) });
    const h = build([a, b]);
    try {
      const before = snap(h.store[A]);
      h.svc.armOdo(CHAT, B, 'READY');
      await flush();
      await h.svc.handleUpdate(photoUpdate);
      await h.svc.handleUpdate(textUpdate('45210'));
      await flush();

      assert.strictEqual(h.captures.length, 1, 'one reading recorded');
      assert.strictEqual(h.captures[0].assignmentId, B, 'recorded against trip B');
      assert.strictEqual(h.captures[0].stage, 'READY');
      assert.strictEqual(h.captures[0].km, 45210);
      assert.ok(h.captures[0].photo?.buffer?.length, 'the photo is the evidence');
      assert.strictEqual(h.store[B].startOdoKm, 45210, 'B carries its departure reading');
      assert.strictEqual(h.store[B].endOdoKm, null, 'B has no return reading yet');
      assert.deepStrictEqual(h.gateCalls, [{ assignmentId: B, stage: 'READY' }], 'only B is stamped Ready');
      assert.strictEqual(h.store[B].pendingOdoStage, null, 'B capture cleared');
      assert.strictEqual(snap(h.store[A]), before, 'trip A is byte-for-byte untouched');
    } finally {
      h.restore();
    }
  });

  await test("a stale confirm card for trip A is refused while trip B is armed", async () => {
    const a = tripRow(A, { startOdoKm: 1000 });
    const b = tripRow(B);
    const h = build([a, b]);
    try {
      const beforeA = snap(h.store[A]);
      h.svc.pendingOdo.set(CHAT, {
        assignmentId: B,
        stage: 'READY',
        at: Date.now(),
        photo: { buffer: Buffer.from('jpeg'), size: 4 },
        km: 45210,
      });

      await h.svc.handleOdoCallback(`odo:ok:${A}`, CHAT, 'cb-stale');

      assert.strictEqual(h.captures.length, 0, 'nothing recorded for the stale card');
      assert.strictEqual(h.gateCalls.length, 0, 'no stage stamped');
      const answered = h.calls.find((c) => c.method === 'answerCallbackQuery' && c.payload?.callback_query_id === 'cb-stale');
      assert.ok(answered, 'the driver is answered instead of silence');
      assert.ok(/အချိန်ကုန်သွားပြီ/.test(String(answered.payload.text)), 'told the card expired');
      assert.strictEqual(h.svc.pendingOdo.get(CHAT)?.assignmentId, B, 'B capture still armed');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A untouched');
      assert.strictEqual(h.store[B].startOdoKm, null, 'B not recorded through A’s card');
    } finally {
      h.restore();
    }
  });

  await test('after a restart, loadPending resumes the newest armed row (B), not A', async () => {
    const a = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoAt: new Date(now - 2 * HOUR),
    });
    const b = tripRow(B, {
      assignedAt: new Date(now - 30 * 60_000),
      pendingOdoStage: 'READY',
      pendingOdoAt: new Date(now - 5 * 60_000),
    });
    const h = build([a, b]);
    try {
      const beforeA = snap(h.store[A]);
      assert.ok(!h.svc.pendingOdo.has(CHAT), 'fresh process: nothing in memory');

      const pending = await h.svc.loadPending(CHAT);
      assert.ok(pending, 'a capture is resumed from the rows');
      assert.strictEqual(pending.assignmentId, B, 'the newest armed row wins');
      assert.strictEqual(pending.stage, 'READY');
      assert.strictEqual(h.lastLoadQuery?.orderBy?.pendingOdoAt, 'desc', 'service asks for newest first');

      // the driver now finishes B with a bare number (no photo yet → kept on B)
      const consumed = await h.svc.handleOdoText(CHAT, '45210');
      await flush();
      assert.strictEqual(consumed, true);
      assert.strictEqual(h.captures.length, 0, 'no photo yet → nothing recorded');
      assert.strictEqual(h.store[B].pendingOdoKm, 45210, 'the number is kept on trip B');
      assert.strictEqual(h.svc.pendingOdo.get(CHAT)?.assignmentId, B, 'still B in memory');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A untouched after restart resume');
    } finally {
      h.restore();
    }
  });

  await test("a photo with nothing armed re-arms the newest trip (B), never A's BACK", async () => {
    const a = tripRow(A, {
      assignedAt: new Date(now - 4 * HOUR),
      startOdoKm: 1000,
      driverArrivedAt: new Date(now - 4 * HOUR),
      driverBackAtOfficeAt: new Date(now - 3 * HOUR),
      endOdoKm: null,
    });
    const b = tripRow(B, {
      assignedAt: new Date(now - 1 * HOUR),
      driverArrivedAt: new Date(now - 1 * HOUR),
      startOdoKm: null,
    });
    const h = build([a, b]);
    try {
      const beforeA = snap(h.store[A]);
      await h.svc.handleUpdate(photoUpdate);
      await flush();

      const pending = h.svc.pendingOdo.get(CHAT);
      assert.ok(pending, 'the capture is armed again');
      assert.strictEqual(pending.assignmentId, B, 'armed for the newest trip');
      assert.strictEqual(pending.stage, 'READY', 'B still needs its departure reading');
      assert.strictEqual(h.lastResumeQuery?.orderBy?.assignedAt, 'desc', 'newest assignment first');
      assert.strictEqual(h.captures.length, 0, 'photo alone records nothing yet');
      assert.ok(h.replies().some((t: string) => /ဂဏန်း/.test(t)), 'the driver is asked for the number');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'no pending capture written to A');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A untouched');
    } finally {
      h.restore();
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  try {
    fs.rmSync(process.env.UPLOAD_PATH, { recursive: true, force: true });
  } catch {
    /* temp dir — the OS reclaims it */
  }
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
