/**
 * Odometer cross-trip check — several trips for the SAME driver on the SAME
 * day must never swap readings.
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
 *  5. THREE trips same day: A's BACK and B's READY are both still pending
 *     in the rows while C's READY reading is captured — it lands on C only.
 *  6. READY/BACK mix, other direction: the newest trip needs BACK while the
 *     older trips still need READY — a photo arms BACK for the newest only
 *     and the reading lands in its endOdoKm, nobody's startOdoKm.
 *  7. Expiry + restart, inside the DB window: the in-memory window (3 h) is
 *     long gone and the process restarted, but the persisted pending row is
 *     under a day old (ODO_FILE_TTL_MS), so loadPending() resumes it and the
 *     reading still finishes on the right trip.
 *  8. Expiry, past the DB window: a pending row older than a day is refused
 *     by loadPending() and a bare number is NOT consumed by the dead capture.
 *  9. Expired pending row, fresh taps: the row is too old to resume, but the
 *     trip's own taps this day prove the stage, so a photo re-arms from the
 *     taps (resumeOdometerCapture) and lands on that trip.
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
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, messageUpdate, photoUpdate: buildPhotoUpdate, withTelegramConfig } = require('./telegram-harness');

const CHAT = '4242';
const DRIVER = 'drv-1';
const A = 'as-trip-a';
const B = 'as-trip-b';
const C = 'as-trip-c';
const now = Date.now();
const HOUR = 3600_000;

function tripRow(id: string, seed: Record<string, unknown> = {}) {
  const row = {
    id,
    driverId: DRIVER,
    vehicleId: 'veh-1',
    assignedAt: new Date(now - 3 * HOUR),
    startOdoKm: null,
    endOdoKm: null,
    driverNotedAt: new Date(now - 4 * HOUR),
    driverArrivedAt: null,
    departedAt: null,
    driverBackAtOfficeAt: null,
    releasedAt: null,
    pendingOdoStage: null,
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    driver: { name: 'U Kyaw', telegramChatId: CHAT },
    vehicle: { brandModel: 'Toyota Hiace', vehicleNo: 'YC-1234' },
    carRequest: { pickupLocation: 'Office', destination: 'Site' },
    request: {
      docNumber: 'CAR-202612-0001',
      requesterId: 'u-rq',
      requester: { telegramChatId: null },
      carRequest: { endDate: new Date(now + 2 * HOUR) },
    },
    ...seed,
  } as any;
  if (seed.departedAt === undefined && (seed.startOdoKm as any) != null) {
    (row as any).departedAt = new Date(now - 2 * HOUR);
  }
  return row;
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
      findUnique: async (args: any) => {
        const row = store[args?.where?.id] ?? null;
        if (!row || !args?.select) return row;
        const picked: any = {};
        for (const k of Object.keys(args.select)) picked[k] = row[k];
        return picked;
      },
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
        // Phase 3D guard queries have no OR tap-window filter — answer empty.
        if (!args?.where?.OR) return [];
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

  // audit + events spies (optional sinks the service may write to)
  const audits: any[] = [];
  const published: any[] = [];
  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async (p: any) => { audits.push(p); } } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: (topic: string, payload: any) => { published.push({ topic, payload }); } } as any,
  );
  svc.inbound = {
    capture: async () => ({ id: 'row-1', announcementId: null }),
    markHandled: async (id: string, by: string) => {
      marks.push([id, by]);
    },
  };
  bindTelegramApi(svc, calls);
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
    restore: () => {},
    audits,
    published,
  };
}

const photoUpdate = buildPhotoUpdate(CHAT, 'file-b', undefined, { message_id: 71 });
const snap = (row: any) => JSON.stringify(row);

async function armViaTap(h: any, assignmentId: string, stage: 'READY' | 'BACK' = 'READY') {
  await dispatchUpdate(h.svc, callbackUpdate(CHAT, `vehconfirm:yes:${assignmentId}:${stage}`, 'cb-arm', 777));
  await flush();
  h.calls.length = 0;
}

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
      await armViaTap(h, B, 'READY');
      await dispatchUpdate(h.svc, photoUpdate);
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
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
      await armViaTap(h, B, 'READY');

      await dispatchUpdate(h.svc, callbackUpdate(CHAT, `odo:ok:${A}`, 'cb-stale', 71));

      assert.strictEqual(h.captures.length, 0, 'nothing recorded for the stale card');
      assert.strictEqual(h.gateCalls.length, 0, 'no stage stamped');
      const answered = h.calls.find((c) => c.method === 'answerCallbackQuery' && c.payload?.callback_query_id === 'cb-stale');
      assert.ok(answered, 'the driver is answered instead of silence');
      assert.ok(/အချိန်ကုန်သွားပြီ/.test(String(answered.payload.text)), 'told the card expired');
      assert.strictEqual(h.svc.pendingOdoState(CHAT)?.assignmentId, B, 'B capture still armed');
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
      assert.ok(!Boolean(h.svc.pendingOdoState(CHAT)), 'fresh process: nothing in memory');

      // the driver sends a bare number (no photo yet → kept on B); the capture
      // is rebuilt from the newest armed row
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
      await flush();
      assert.strictEqual(h.lastLoadQuery?.orderBy?.pendingOdoAt, 'desc', 'service asks for newest first');
      assert.strictEqual(h.svc.pendingOdoState(CHAT)?.assignmentId, B, 'the newest armed row wins');
      assert.strictEqual(h.svc.pendingOdoState(CHAT)?.stage, 'READY');
      assert.strictEqual(h.captures.length, 0, 'no photo yet → nothing recorded');
      assert.strictEqual(h.store[B].pendingOdoKm, 45210, 'the number is kept on trip B');
      assert.strictEqual(h.svc.pendingOdoState(CHAT)?.assignmentId, B, 'still B in memory');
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
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();

      const pending = h.svc.pendingOdoState(CHAT);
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

  await test("live regression: newest ASSIGNED trip is A's BACK, but B's READY capture is still armed in its row — a photo must land on B, never A", async () => {
    // The exact live shape (testing, 2026-12-10): B was assigned first and its
    // READY capture armed; A was assigned later and waits at BACK. Tap-inference
    // (newest assignedAt first) picked A — the persisted pending row must win.
    const b = tripRow(B, {
      assignedAt: new Date(now - 2 * HOUR),
      startOdoKm: 341330,
      driverArrivedAt: new Date(now - 2 * HOUR),
      pendingOdoStage: 'READY',
      pendingOdoAt: new Date(now - 5 * 60_000),
    });
    const a = tripRow(A, {
      assignedAt: new Date(now - 1 * HOUR),
      startOdoKm: 341326,
      driverArrivedAt: new Date(now - 1 * HOUR),
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
      endOdoKm: null,
      pendingOdoStage: 'BACK',
      pendingOdoAt: new Date(now - 10 * 60_000),
    });
    const h = build([b, a]);
    try {
      const beforeA = snap(h.store[A]);
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();
      const pending = h.svc.pendingOdoState(CHAT);
      assert.ok(pending, 'a capture is armed');
      assert.strictEqual(pending.assignmentId, B, 'armed for the trip whose capture is in its row (B), not the newest assigned (A)');
      assert.strictEqual(pending.stage, 'READY', 'B still needs its departure reading');
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '341355', { message_id: 72 }));
      await flush();
      assert.strictEqual(h.captures.length, 1, 'one reading recorded');
      assert.strictEqual(h.captures[0].assignmentId, B, 'recorded against B');
      assert.strictEqual(h.captures[0].stage, 'READY');
      assert.strictEqual(h.captures[0].km, 341355);
      assert.strictEqual(h.store[B].startOdoKm, 341355, 'B carries the reading');
      assert.strictEqual(h.store[A].endOdoKm, null, 'A still waits for its BACK reading');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A byte-for-byte untouched');
    } finally {
      h.restore();
    }
  });

  await test('three trips same day: C READY reading lands on C only (A BACK, B READY pending)', async () => {
    const a = tripRow(A, {
      assignedAt: new Date(now - 6 * HOUR),
      startOdoKm: 1000,
      driverArrivedAt: new Date(now - 5 * HOUR),
      driverBackAtOfficeAt: new Date(now - 4 * HOUR),
      endOdoKm: null,
      pendingOdoStage: 'BACK',
      pendingOdoAt: new Date(now - 2 * HOUR),
    });
    const b = tripRow(B, {
      assignedAt: new Date(now - 3 * HOUR),
      driverArrivedAt: new Date(now - 2 * HOUR),
      startOdoKm: null,
      pendingOdoStage: 'READY',
      pendingOdoAt: new Date(now - 1 * HOUR),
    });
    const c = tripRow(C, {
      assignedAt: new Date(now - 30 * 60_000),
      driverArrivedAt: new Date(now - 20 * 60_000),
      startOdoKm: null,
    });
    const h = build([a, b, c]);
    try {
      const beforeA = snap(h.store[A]);
      const beforeB = snap(h.store[B]);
      await armViaTap(h, C, 'READY');
      await flush();
      await dispatchUpdate(h.svc, photoUpdate);
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '47000', { message_id: 72 }));
      await flush();

      assert.strictEqual(h.captures.length, 1, 'one reading recorded');
      assert.strictEqual(h.captures[0].assignmentId, C, 'recorded against the newest trip C');
      assert.strictEqual(h.captures[0].stage, 'READY');
      assert.strictEqual(h.captures[0].km, 47000);
      assert.strictEqual(h.store[C].startOdoKm, 47000, 'C carries its departure reading');
      assert.strictEqual(h.store[C].endOdoKm, null, 'C has no return reading yet');
      assert.deepStrictEqual(h.gateCalls, [{ assignmentId: C, stage: 'READY' }], 'only C is stamped Ready');
      assert.strictEqual(h.store[C].pendingOdoStage, null, 'C capture cleared');
      assert.strictEqual(h.store[A].endOdoKm, null, 'A still waits for its BACK reading');
      assert.strictEqual(h.store[A].pendingOdoStage, 'BACK', 'A capture still armed in its row');
      assert.strictEqual(h.store[B].startOdoKm, null, 'B still waits for its READY reading');
      assert.strictEqual(h.store[B].pendingOdoStage, 'READY', 'B capture still armed in its row');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A byte-for-byte untouched');
      assert.strictEqual(snap(h.store[B]), beforeB, 'trip B byte-for-byte untouched');
    } finally {
      h.restore();
    }
  });

  await test('READY/BACK mix: newest trip needs BACK, older trips need READY — photo arms BACK on newest only', async () => {
    const a = tripRow(A, {
      assignedAt: new Date(now - 5 * HOUR),
      driverArrivedAt: new Date(now - 4 * HOUR),
      startOdoKm: null,
    });
    const b = tripRow(B, {
      assignedAt: new Date(now - 3 * HOUR),
      driverArrivedAt: new Date(now - 2 * HOUR),
      startOdoKm: null,
    });
    const c = tripRow(C, {
      assignedAt: new Date(now - 1 * HOUR),
      driverArrivedAt: new Date(now - 1 * HOUR),
      startOdoKm: 2000,
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
      endOdoKm: null,
    });
    const h = build([a, b, c]);
    try {
      const beforeA = snap(h.store[A]);
      const beforeB = snap(h.store[B]);
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();

      const pending = h.svc.pendingOdoState(CHAT);
      assert.ok(pending, 'the capture is armed');
      assert.strictEqual(pending.assignmentId, C, 'armed for the newest trip, not an older READY trip');
      assert.strictEqual(pending.stage, 'BACK', 'the newest trip already came back — BACK, not READY');
      assert.strictEqual(h.captures.length, 0, 'photo alone records nothing yet');

      await dispatchUpdate(h.svc, messageUpdate(CHAT, '46000', { message_id: 72 }));
      await flush();

      assert.strictEqual(h.captures.length, 1, 'one reading recorded');
      assert.strictEqual(h.captures[0].assignmentId, C);
      assert.strictEqual(h.captures[0].stage, 'BACK');
      assert.strictEqual(h.captures[0].km, 46000);
      assert.strictEqual(h.store[C].endOdoKm, 46000, 'C carries the return reading');
      assert.strictEqual(h.store[C].startOdoKm, 2000, 'C departure reading unchanged');
      assert.deepStrictEqual(h.gateCalls, [{ assignmentId: C, stage: 'BACK' }], 'only C is stamped Back');
      assert.strictEqual(h.store[A].startOdoKm, null, 'A still needs its READY reading');
      assert.strictEqual(h.store[B].startOdoKm, null, 'B still needs its READY reading');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A byte-for-byte untouched');
      assert.strictEqual(snap(h.store[B]), beforeB, 'trip B byte-for-byte untouched');
    } finally {
      h.restore();
    }
  });

  await test('window expired + restart: DB pending under a day old resumes and finishes on B', async () => {
    // armed 4 h ago: past the 3 h in-memory window, well inside the 24 h DB
    // resume window. Fresh process = empty pendingOdo map.
    const a = tripRow(A, {
      assignedAt: new Date(now - 6 * HOUR),
      startOdoKm: 1000,
      driverArrivedAt: new Date(now - 5 * HOUR),
      pendingOdoStage: 'BACK',
      pendingOdoAt: new Date(now - 5 * HOUR),
    });
    const b = tripRow(B, {
      assignedAt: new Date(now - 5 * HOUR),
      driverArrivedAt: new Date(now - 4 * HOUR),
      startOdoKm: null,
      pendingOdoStage: 'READY',
      pendingOdoAt: new Date(now - 4 * HOUR),
    });
    const h = build([a, b]);
    try {
      const beforeA = snap(h.store[A]);
      assert.ok(!Boolean(h.svc.pendingOdoState(CHAT)), 'restarted process: memory empty (window expired)');

      // the driver types the number first — the persisted row must rebuild the capture
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
      await flush();
      assert.strictEqual(h.svc.pendingOdoState(CHAT)?.assignmentId, B, 'resumed for B, the newest armed row');
      assert.strictEqual(h.svc.pendingOdoState(CHAT)?.stage, 'READY');
      assert.strictEqual(h.store[B].pendingOdoKm, 45210, 'the number is kept on trip B');
      assert.strictEqual(h.captures.length, 0, 'no photo yet → nothing recorded');

      // photo arrives → confirm card → driver taps ✓ — finishes on B only
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();
      const token = h.svc.odoAttemptToken(h.svc.pendingOdoState(CHAT));
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, `odo:ok:${B}:${token}`, 'cb-restart', 71));
      await flush();

      assert.strictEqual(h.captures.length, 1, 'one reading recorded after restart');
      assert.strictEqual(h.captures[0].assignmentId, B);
      assert.strictEqual(h.captures[0].stage, 'READY');
      assert.strictEqual(h.captures[0].km, 45210);
      assert.deepStrictEqual(h.gateCalls, [{ assignmentId: B, stage: 'READY' }]);
      assert.strictEqual(h.store[B].startOdoKm, 45210, 'B carries its departure reading');
      assert.strictEqual(h.store[B].pendingOdoStage, null, 'B capture cleared');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A byte-for-byte untouched');
    } finally {
      h.restore();
    }
  });

  await test('pending older than a day: loadPending refuses it and a bare number is not consumed', async () => {
    const a = tripRow(A, {
      assignedAt: new Date(now - 30 * HOUR),
      startOdoKm: 1000,
      driverArrivedAt: new Date(now - 29 * HOUR),
      pendingOdoStage: 'BACK',
      pendingOdoAt: new Date(now - 25 * HOUR),
    });
    const b = tripRow(B, {
      assignedAt: new Date(now - 28 * HOUR),
      driverArrivedAt: new Date(now - 27 * HOUR),
      startOdoKm: null,
      pendingOdoStage: 'READY',
      pendingOdoAt: new Date(now - 25 * HOUR - 30 * 60_000),
    });
    const h = build([a, b]);
    try {
      const beforeA = snap(h.store[A]);
      const beforeB = snap(h.store[B]);
      assert.ok(!Boolean(h.svc.pendingOdoState(CHAT)), 'nothing in memory');

      await dispatchUpdate(h.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
      await flush();
      assert.ok(!Boolean(h.svc.pendingOdoState(CHAT)), 'the dead capture is not re-armed in memory');
      assert.strictEqual(h.captures.length, 0, 'the number is not swallowed by a dead capture');
      assert.strictEqual(h.lastLoadQuery?.where?.pendingOdoAt?.gte instanceof Date, true);

      await dispatchUpdate(h.svc, photoUpdate);
      await flush();
      assert.ok(!Boolean(h.svc.pendingOdoState(CHAT)), 'yesterday taps do not resurrect a capture either');
      assert.strictEqual(h.gateCalls.length, 0, 'no stage stamped by yesterday taps');
      assert.strictEqual(h.gateCalls.length, 0, 'no stage stamped');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A untouched (stale row left as-is)');
      assert.strictEqual(snap(h.store[B]), beforeB, 'trip B untouched (stale row left as-is)');
    } finally {
      h.restore();
    }
  });

  await test('expired pending row but fresh taps: a photo re-arms from the taps and lands on B', async () => {
    const a = tripRow(A, {
      assignedAt: new Date(now - 40 * HOUR),
      startOdoKm: 1000,
      driverArrivedAt: new Date(now - 39 * HOUR),
    });
    const b = tripRow(B, {
      assignedAt: new Date(now - 30 * HOUR),
      driverArrivedAt: new Date(now - 1 * HOUR),
      startOdoKm: null,
      pendingOdoStage: 'READY',
      pendingOdoAt: new Date(now - 25 * HOUR),
    });
    const h = build([a, b]);
    try {
      const beforeA = snap(h.store[A]);
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();
      const pending = h.svc.pendingOdoState(CHAT);
      assert.ok(pending, 'the taps re-arm a capture for the photo');
      assert.strictEqual(pending.assignmentId, B, 're-armed for the trip whose tap is fresh');
      assert.strictEqual(pending.stage, 'READY');

      await dispatchUpdate(h.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
      await flush();
      assert.strictEqual(h.captures.length, 1, 'one reading recorded');
      assert.strictEqual(h.captures[0].assignmentId, B);
      assert.strictEqual(h.captures[0].stage, 'READY');
      assert.deepStrictEqual(h.gateCalls, [{ assignmentId: B, stage: 'READY' }]);
      assert.strictEqual(h.store[B].startOdoKm, 45210, 'B carries its departure reading');
      assert.strictEqual(snap(h.store[A]), beforeA, 'trip A byte-for-byte untouched');
    } finally {
      h.restore();
    }
  });

  await test('a rejected reading (BACK < start) writes CAR_ODOMETER_REJECTED and clears the pending capture (P4)', async () => {
    // CAR-202612-0029: start typo 253,195 recorded; the driver's true 235,211
    // BACK reading was refused. The ⚠️ reached the driver but left no trail:
    // Administration could not see why the trip sat IN_PROGRESS. The refusal
    // must now land as a CAR_ODOMETER_REJECTED audit row (stage/km/reason),
    // the driver still gets his ⚠️, and the rejected pending capture is cleared
    // so the rejected photo can never be reused (P4).
    const a = tripRow(A, {
      startOdoKm: 253195,
      driverArrivedAt: new Date(now - 2 * HOUR),
      driverBackAtOfficeAt: new Date(now - HOUR),
    });
    a.requestId = 'req-0029';
    const h = build([a]);
    try {
      // arm a BACK capture and send a number below the recorded start
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();
      const pending = h.svc.pendingOdoState(CHAT);
      assert.ok(pending && pending.stage === 'BACK', 'photo arms the BACK capture');
      const expectedPhoto = h.store[A].pendingOdoPhoto;
      const reason = 'Return reading (235,211 km) cannot be less than the departure reading (253,195 km)';
      h.svc.odoRef.capture = async () => { throw new Error(reason); };

      await dispatchUpdate(h.svc, messageUpdate(CHAT, '235211', { message_id: 72 }));
      await flush();

      const rejected = h.audits.filter((x: any) => x.action === 'CAR_ODOMETER_REJECTED');
      assert.strictEqual(rejected.length, 1, 'exactly one rejection audit row');
      assert.strictEqual(rejected[0].username, 'driver-telegram');
      assert.strictEqual(rejected[0].recordId, 'req-0029');
      assert.strictEqual(rejected[0].severity, 'WARNING');
      assert.strictEqual(rejected[0].newValue.stage, 'BACK');
      assert.strictEqual(rejected[0].newValue.km, 235211);
      assert.strictEqual(rejected[0].newValue.reason, reason);
      assert.strictEqual(rejected[0].newValue.via, 'telegram');
      assert.strictEqual(rejected[0].newValue.photoName, expectedPhoto, 'the refusal audit keeps the photo name for the trip log');
      assert.ok(h.published.some((p: any) => p.topic === 'request.updated' && p.payload.requestId === 'req-0029'), 'open panels repaint at once');
      assert.ok(h.replies().some((t) => t.includes('⚠️')), 'the driver still gets his warning');
      assert.ok(h.replies().some((t) => /ဓာတ်ပုံအသစ်/.test(t)), 'the warning asks for a new dashboard photo');
      assert.strictEqual(h.svc.pendingOdoState(CHAT), undefined, 'rejected capture is cleared');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'pending stage cleared on rejection');
      assert.strictEqual(h.store[A].pendingOdoPhoto, null, 'pending photo cleared on rejection');
      assert.strictEqual(h.store[A].pendingOdoKm, null, 'pending km cleared on rejection');
      assert.strictEqual(h.store[A].endOdoKm, null, 'nothing recorded for the rejected reading');
    } finally {
      h.restore();
    }
  });

  await test('a confirm-card reading (odo:ok) rejected writes the same CAR_ODOMETER_REJECTED trail', async () => {
    const a = tripRow(A, {
      startOdoKm: 253195,
      driverArrivedAt: new Date(now - 2 * HOUR),
      driverBackAtOfficeAt: new Date(now - HOUR),
    });
    a.requestId = 'req-ok-reject';
    const h = build([a]);
    try {
      await armViaTap(h, A, 'BACK');
      // number first, then photo → confirm card (no reading recorded yet)
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '235211', { message_id: 72 }));
      await flush();
      assert.strictEqual(h.captures.length, 0, 'number alone records nothing');
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();
      const card = h.calls.find((c) => JSON.stringify(c.payload?.reply_markup ?? {}).includes(`odo:ok:${A}:`));
      assert.ok(card, 'the photo + number pair produces the confirm card');
      assert.strictEqual(h.captures.length, 0, 'nothing recorded before odo:ok');
      const okData = card.payload.reply_markup.inline_keyboard.flat().find((b: any) => String(b.callback_data).startsWith(`odo:ok:${A}:`)).callback_data;
      const expectedPhoto = h.store[A].pendingOdoPhoto;

      const reason = 'Return reading (235,211 km) cannot be less than the departure reading (253,195 km)';
      h.svc.odoRef.capture = async () => { throw new Error(reason); };
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, okData, 'cb-ok-reject', 71));
      await flush();

      const rejected = h.audits.filter((x: any) => x.action === 'CAR_ODOMETER_REJECTED');
      assert.strictEqual(rejected.length, 1, 'exactly one rejection audit row');
      assert.strictEqual(rejected[0].username, 'driver-telegram');
      assert.strictEqual(rejected[0].module, 'CARS');
      assert.strictEqual(rejected[0].severity, 'WARNING');
      assert.strictEqual(rejected[0].recordId, 'req-ok-reject');
      assert.strictEqual(rejected[0].newValue.stage, 'BACK');
      assert.strictEqual(rejected[0].newValue.km, 235211);
      assert.strictEqual(rejected[0].newValue.reason, reason);
      assert.strictEqual(rejected[0].newValue.via, 'telegram');
      assert.strictEqual(rejected[0].newValue.photoName, expectedPhoto, 'the confirm-card refusal also keeps the photo name');
      assert.ok(h.published.some((p: any) => p.topic === 'request.updated' && p.payload.requestId === 'req-ok-reject'), 'open panels repaint at once');
      const replyTexts = h.calls
        .filter((c: any) => ['sendMessage', 'editMessageText', 'answerCallbackQuery'].includes(c.method))
        .map((c: any) => String(c.payload?.text ?? ''));
      assert.ok(replyTexts.some((t) => t.includes('ပြန်ရောက် odometer ဂဏန်း 235,211 km') && t.includes('စထွက်ချိန် odometer ဂဏန်းက "253,195 km"')), 'driver gets the detailed Burmese rejection');
      assert.ok(!replyTexts.some((t) => t.includes(reason)), 'raw English reason is not sent to the driver');
      assert.ok(!h.svc.pendingOdoState(CHAT), 'rejected capture is cleared');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'pending stage cleared on rejection');
      assert.strictEqual(h.store[A].pendingOdoPhoto, null, 'pending photo cleared on rejection');
      assert.strictEqual(h.store[A].pendingOdoKm, null, 'pending km cleared on rejection');
      assert.strictEqual(h.store[A].endOdoKm, null, 'nothing recorded for the rejected reading');
    } finally {
      h.restore();
    }
  });

  await test('a successful reading writes NO rejection audit', async () => {
    const a = tripRow(A, {
      driverArrivedAt: new Date(now - 2 * HOUR),
      driverBackAtOfficeAt: new Date(now - HOUR),
    });
    a.requestId = 'req-ok';
    const h = build([a]);
    try {
      await dispatchUpdate(h.svc, photoUpdate);
      await flush();
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '45210', { message_id: 72 }));
      await flush();
      assert.strictEqual(h.captures.length, 1, 'reading recorded');
      assert.strictEqual(h.audits.filter((x: any) => x.action === 'CAR_ODOMETER_REJECTED').length, 0, 'no rejection row on success');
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
