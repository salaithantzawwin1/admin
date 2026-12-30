/**
 * W1 / W6 / double-tap hardening tests.
 *
 * W1: a rejected reading/photo must never be prefilled or reused on the tap path.
 * W6: manual close clears the pending columns, and a stale confirm after close
 *     is refused without writing a duplicate odometer.
 * Double-tap: the confirm card consumes the pending stage atomically, so two
 *     concurrent taps record only one reading; a failed capture releases the claim.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/odometer-pending-hardening.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-odo-hardening-' + process.pid;
process.env.CLAMAV_ENABLED = 'false';

const assert = require('assert');
const fs = require('fs');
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

const { TelegramService } = require('../src/telegram/telegram.service');
const { CarsService } = require('../src/cars/cars.service');
const {
  bindTelegramApi,
  callbackUpdate,
  dispatchUpdate,
  flush,
  messageUpdate,
  photoUpdate,
  documentUpdate,
  withTelegramConfig,
} = require('./telegram-harness');

const CHAT = '4242';
const DRIVER = 'drv-1';
const A = 'as-hard-a';
const B = 'as-hard-b';
const now = Date.now();
const HOUR = 3600_000;
const REJECTED_PHOTO = '11111111-1111-4111-8111-111111111111.jpg';
const STALE_PHOTO = '22222222-2222-4222-8222-222222222222.jpg';
const DOUBLE_PHOTO = '33333333-3333-4333-8333-333333333333.jpg';
const FRESH_PHOTO = '44444444-4444-4444-8444-444444444444.jpg';

const pendingDir = () => path.join(process.env.UPLOAD_PATH!, 'odometer', 'pending');
const jpeg = (label: string) =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]),
    Buffer.from(label),
  ]);
function writePending(name: string, label: string) {
  fs.mkdirSync(pendingDir(), { recursive: true });
  fs.writeFileSync(path.join(pendingDir(), name), jpeg(label));
}
function removeDir() {
  try { fs.rmSync(process.env.UPLOAD_PATH!, { recursive: true, force: true }); } catch { /* ignore */ }
}

function tripRow(id: string, seed: Record<string, unknown> = {}) {
  return {
    id,
    requestId: 'req-' + id,
    driverId: DRIVER,
    vehicleId: 'veh-1',
    assignedAt: new Date(now - 3 * HOUR),
    startOdoKm: 45000,
    startOdoAt: new Date(now - 3 * HOUR),
    endOdoKm: null,
    endOdoAt: null,
    departedAt: new Date(now - 2 * HOUR),
    driverNotedAt: new Date(now - 4 * HOUR),
    driverArrivedAt: new Date(now - 4 * HOUR),
    driverBackAtOfficeAt: null,
    releasedAt: null,
    pendingOdoStage: 'BACK',
    pendingOdoPhoto: null,
    pendingOdoFileId: null,
    pendingOdoKm: null,
    pendingOdoAt: null,
    driver: { name: 'U Kyaw', telegramChatId: CHAT },
    vehicle: { brandModel: 'Toyota Hiace', vehicleNo: 'YC-1234' },
    carRequest: { pickupLocation: 'Office', destination: 'Site', endDate: new Date(now + 2 * HOUR) },
    request: {
      docNumber: 'CAR-202612-0001',
      status: 'IN_PROGRESS',
      requesterId: 'u-rq',
      requester: { telegramChatId: null },
      carRequest: { endDate: new Date(now + 2 * HOUR) },
    },
    ...seed,
  } as any;
}

function build(rows: any[], opts: { auditLog?: any; inbound?: any[]; capture?: (ctx: any) => Promise<any>; captureId?: string; } = {}) {
  const store: Record<string, any> = {};
  for (const r of rows) store[r.id] = r;
  const calls: any[] = [];
  const updates: any[] = [];
  const updateManyCalls: any[] = [];
  const captures: any[] = [];
  const gateCalls: any[] = [];
  const fetchedFileIds: string[] = [];
  const inboundQueries: any[] = [];
  const inboundWrites: any[] = [];
  const inbound = opts.inbound ?? [];
  for (const m of inbound) {
    if (m.id == null) m.id = `in-${inbound.indexOf(m) + 1}`;
    if (m.odoUse == null) m.odoUse = 'NONE';
  }
  const auditLog = opts.auditLog ?? { findFirst: async () => null, create: async () => ({}) };

  const prisma: any = {
    systemSetting: { findMany: async () => [], findUnique: async () => null },
    auditLog,
    driver: {
      findFirst: async (args: any) => (args?.where?.telegramChatId === CHAT ? { id: DRIVER } : null),
    },
    telegramInboundMessage: {
      findFirst: async (args: any) => {
        inboundQueries.push(args);
        const where = args?.where ?? {};
        let list = inbound.filter((m: any) => {
          if (m.chatId !== where.chatId) return false;
          if (where.odoUse && (m.odoUse ?? 'NONE') !== where.odoUse) return false;
          if (where.kind?.in && !where.kind.in.includes(m.kind)) return false;
          if (where.kind && typeof where.kind === 'string' && m.kind !== where.kind) return false;
          if (where.text && typeof where.text === 'object' && where.text.not === null && m.text == null) return false;
          if (where.photoFileId && typeof where.photoFileId === 'object' && where.photoFileId.not === null && m.photoFileId == null) return false;
          if (where.announcementId === null && m.announcementId != null) return false;
          const r = where.receivedAt;
          if (r?.gt && !(m.receivedAt > r.gt)) return false;
          if (r?.gte && !(m.receivedAt >= r.gte)) return false;
          return true;
        });
        list = list.sort((x: any, y: any) => y.receivedAt - x.receivedAt);
        const row = list[0] ?? null;
        if (!row || !args?.select) return row;
        const picked: any = {};
        for (const k of Object.keys(args.select)) picked[k] = row[k];
        return picked;
      },
      updateMany: async (args: any) => {
        const where = args?.where ?? {};
        let count = 0;
        for (const m of inbound) {
          if (m.odoUse == null) m.odoUse = 'NONE';
          if (where.id != null) {
            if (typeof where.id === 'object' && Array.isArray(where.id.in)) {
              if (!where.id.in.includes(m.id)) continue;
            } else if (m.id !== where.id) continue;
          }
          if (where.chatId != null && m.chatId !== where.chatId) continue;
          if (where.odoUse != null && m.odoUse !== where.odoUse) continue;
          if (where.odoOwnerType != null && m.odoOwnerType !== where.odoOwnerType) continue;
          if (where.odoOwnerId != null && m.odoOwnerId !== where.odoOwnerId) continue;
          if (where.odoStage != null && m.odoStage !== where.odoStage) continue;
          if (
            where.odoAttemptAt instanceof Date &&
            (!(m.odoAttemptAt instanceof Date) || m.odoAttemptAt.getTime() !== where.odoAttemptAt.getTime())
          ) continue;
          Object.assign(m, args.data);
          count++;
        }
        inboundWrites.push({ ...args, count });
        return { count };
      },
    },
    carAssignment: {
      findUnique: async (args: any) => {
        const row = store[args?.where?.id] ?? null;
        if (!row || !args?.select) return { ...row };
        const picked: any = {};
        for (const k of Object.keys(args.select)) picked[k] = row[k];
        return picked;
      },
      findFirst: async (args: any) => {
        const where = args?.where ?? {};
        if (!where.pendingOdoStage) return null; // guard queries are not pending-capture queries
        const since: Date = where.pendingOdoAt?.gte;
        const stages: string[] = where.pendingOdoStage?.in ?? [];
        const list = Object.values(store)
          .filter((r: any) => {
            if (!r.pendingOdoStage || !stages.includes(r.pendingOdoStage)) return false;
            if (since && !(r.pendingOdoAt >= since)) return false;
            if (where.releasedAt === null && r.releasedAt != null) return false;
            if (where.request?.status?.in && r.request?.status && !where.request.status.in.includes(r.request.status)) return false;
            if (where.driver?.telegramChatId && r.driver?.telegramChatId !== where.driver.telegramChatId) return false;
            return true;
          })
          .sort((x: any, y: any) => y.pendingOdoAt - x.pendingOdoAt);
        const row = list[0] ?? null;
        if (!row || !args?.select) return row;
        const picked: any = {};
        for (const k of Object.keys(args.select)) picked[k] = row[k];
        return picked;
      },
      findMany: async () => [],
      update: async (args: any) => {
        const row = store[args.where.id];
        updates.push(args);
        if (row) Object.assign(row, args.data);
        return row ? { ...row } : null;
      },
      updateMany: async (args: any) => {
        const row = store[args.where.id];
        let count = 0;
        if (row) {
          const stageMatches = args.where.pendingOdoStage === undefined || row.pendingOdoStage === args.where.pendingOdoStage;
          const atMatches =
            !(args.where.pendingOdoAt instanceof Date) ||
            (row.pendingOdoAt != null && new Date(row.pendingOdoAt).getTime() === args.where.pendingOdoAt.getTime());
          if (stageMatches && atMatches) {
            Object.assign(row, args.data);
            count = 1;
          }
        }
        updateManyCalls.push({ ...args, count });
        return { count };
      },
    },
  };

  withTelegramConfig(prisma);
  const svc: any = new TelegramService(
    prisma,
    { log: async () => undefined } as any,
    { usersWithPermissions: async () => [] } as any,
    { publish: () => undefined } as any,
  );
  svc.inbound = { capture: async () => ({ id: opts.captureId ?? 'row-1', announcementId: null }), markHandled: async () => undefined };
  bindTelegramApi(svc, calls);
  svc.fetchPhoto = async (fileId: string) => {
    fetchedFileIds.push(fileId);
    const buf = jpeg('photo:' + fileId);
    return { buffer: buf, size: buf.length };
  };
  svc.odoRef = {
    capture: async (assignmentId: string, data: any) => {
      if (opts.capture) return opts.capture({ svc, store, captures, assignmentId, data });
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
    return true;
  };
  return {
    svc,
    prisma,
    store,
    calls,
    updates,
    updateManyCalls,
    captures,
    gateCalls,
    fetchedFileIds,
    inboundQueries,
    inboundWrites,
    inbound,
    answers: () => calls.filter((c) => c.method === 'answerCallbackQuery'),
    restore: () => { removeDir(); },
  };
}

function rejectionAudit(rejectedAt: Date, photoName: string) {
  return {
    findFirst: async (args: any) => {
      const w = args?.where ?? {};
      if (w.action !== 'CAR_ODOMETER_REJECTED') return null;
      if (w.newValue?.path?.[0] === 'photoName' && w.newValue.equals === photoName) {
        return { id: 'aud-rej', createdAt: rejectedAt, newValue: { photoName } };
      }
      if (!w.newValue) return { id: 'aud-rej', createdAt: rejectedAt, newValue: { photoName } };
      return null;
    },
    create: async () => ({ id: 'aud-new' }),
  };
}

function closer() {
  const row: any = {
    id: 'a1', requestId: 'r1', vehicleId: 'v1', driverId: 'd1',
    releasedAt: null, driverBackAtOfficeAt: null, endOdoAt: null,
    startOdoKm: 341626, startOdoAt: new Date(now - 240 * 60_000),
    pendingOdoStage: 'BACK', pendingOdoPhoto: STALE_PHOTO, pendingOdoKm: 12500, pendingOdoAt: new Date(now - 60_000),
    estimatedReturnAt: null,
    request: { docNumber: 'CAR-202611-0039', requesterId: 'u-req' },
    vehicle: { id: 'v1', vehicleNo: '9F1213', currentMileage: 341000 },
    driver: { id: 'd1', name: 'Naing Naing Tun', telegramChatId: 'chat-driver' },
    carRequest: { endDate: new Date(now - 180 * 60_000) },
    trip: null,
  };
  const ops: Array<[string, any]> = [];
  const discards: any[] = [];
  const prisma: any = {
    carAssignment: {
      findUnique: async () => ({ ...row }),
      update: async (p: any) => { ops.push(['carAssignment.update', p.data]); Object.assign(row, p.data); return {}; },
      count: async () => 0,
    },
    carTrip: { update: async () => ({}) },
    vehicle: { update: async (p: any) => { ops.push(['vehicle.update', p.data]); return {}; } },
    driver: { update: async (p: any) => { ops.push(['driver.update', p.data]); return {}; } },
    carRequest: { update: async (p: any) => { ops.push(['carRequest.update', p.data]); return {}; } },
    requestDocument: { update: async (p: any) => { ops.push(['requestDocument.update', p.data]); return {}; } },
    $transaction: async (fn: any) => fn(prisma),
  };
  const svc: any = new CarsService(
    prisma,
    { usersWithPermissions: async () => ['u-admin'] } as any,
    {} as any,
    { notify: async () => ({}) } as any,
    { log: async () => ({}) } as any,
    {
      sendRaw: async () => undefined,
      mirrorToUser: async () => ({}),
      discardPendingOdo: async (id: string, opts: any) => { discards.push({ id, ...opts }); },
    } as any,
    {} as any,
    { publish: () => undefined } as any,
  );
  return { svc, row, ops, discards };
}

async function main() {
  console.log('odometer pending hardening (W1 / W6 / double-tap)');
  fs.mkdirSync(pendingDir(), { recursive: true });

  await test('W1 tap path: a rejected number/photo before the rejection audit is not prefilled', async () => {
    writePending(REJECTED_PHOTO, 'rejected-old');
    const rejectedAt = new Date(now - 60_000);
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: REJECTED_PHOTO,
      pendingOdoKm: 12000,
      pendingOdoAt: new Date(now - 5 * 60_000),
    });
    const h = build([row], {
      auditLog: rejectionAudit(rejectedAt, REJECTED_PHOTO),
      inbound: [
        { chatId: CHAT, kind: 'TEXT', text: '12000', photoFileId: null, receivedAt: new Date(rejectedAt.getTime() - 60_000), announcementId: null },
        { chatId: CHAT, kind: 'PHOTO', text: '12000', photoFileId: 'file-old', receivedAt: new Date(rejectedAt.getTime() - 30_000), announcementId: null },
      ],
    });
    try {
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, `vehconfirm:yes:${A}:BACK`, 'cb-arm', 777));
      await flush();
      const pending = h.svc.pendingOdoState(CHAT);
      assert.ok(pending, 'capture is armed');
      assert.strictEqual(pending.assignmentId, A);
      assert.strictEqual(pending.stage, 'BACK');
      assert.strictEqual(pending.km, undefined, 'the rejected number is not prefilled');
      assert.strictEqual(pending.photo, undefined, 'the rejected photo is not prefilled');
      assert.strictEqual(h.captures.length, 0, 'nothing recorded');
      assert.ok(!h.fetchedFileIds.includes('file-old'), 'the pre-rejection photo was never fetched');
      const cardText = h.calls
        .filter((c) => c.method === 'sendMessage' || c.method === 'sendPhoto' || c.method === 'editMessageText')
        .map((c) => String(c.payload?.text ?? c.payload?.caption ?? c.text ?? ''))
        .join('\n');
      assert.ok(!/12,?000/.test(cardText), 'the card must not show the rejected 12,000');
      assert.ok(h.inboundQueries.some((q) => q.where?.receivedAt?.gt instanceof Date), 'reads after the rejection cutoff');
    } finally {
      h.restore();
    }
  });

  await test('W1 reuse guard: rejected pending photo is dropped on the old number and a fresh photo is required', async () => {
    writePending(REJECTED_PHOTO, 'rejected-old');
    const rejectedAt = new Date(now - 60_000);
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: REJECTED_PHOTO,
      pendingOdoKm: 12000,
      pendingOdoAt: new Date(now - 5 * 60_000),
    });
    const h = build([row], {
      auditLog: rejectionAudit(rejectedAt, REJECTED_PHOTO),
      inbound: [
        { chatId: CHAT, kind: 'PHOTO', text: '12000', photoFileId: 'file-old', receivedAt: new Date(rejectedAt.getTime() - 30_000), announcementId: null },
      ],
    });
    try {
      // The driver types the number while the rejected capture is still armed.
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '12500', { message_id: 80 }));
      await flush();
      assert.strictEqual(h.captures.length, 0, 'no reading before a fresh photo');
      const afterNumber = h.svc.pendingOdoState(CHAT);
      assert.ok(afterNumber, 'capture remains armed');
      assert.strictEqual(afterNumber.km, 12500, 'the new number is kept');
      assert.strictEqual(afterNumber.photo, undefined, 'the rejected photo is not reused');
      assert.ok(!h.fetchedFileIds.includes('file-old'), 'the pre-rejection photo is not fetched');
      const textAfterNumber = h.calls
        .filter((c) => c.method === 'sendMessage')
        .map((c) => String(c.payload?.text ?? ''))
        .join('\n');
      assert.ok(/photo|ဓာတ်ပုံ/i.test(textAfterNumber), 'the driver is asked for a fresh photo');

      // A fresh photo arrives, then the driver confirms.
      await dispatchUpdate(h.svc, photoUpdate(CHAT, 'file-fresh', undefined, { message_id: 81 }));
      await flush();
      assert.strictEqual(h.captures.length, 0, 'photo alone does not record');
      const afterPhoto = h.svc.pendingOdoState(CHAT);
      assert.ok(afterPhoto?.photo, 'fresh photo is attached');
      assert.ok(Buffer.from(afterPhoto.photo.buffer).toString().includes('fresh'), 'the fresh bytes are used');
      const token = h.svc.odoAttemptToken(h.svc.pendingOdoState(CHAT));
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, `odo:ok:${A}:${token}`, 'cb-ok', 777));
      await flush();

      assert.strictEqual(h.captures.length, 1, 'one reading recorded after fresh confirmation');
      assert.strictEqual(h.captures[0].km, 12500);
      assert.ok(Buffer.from(h.captures[0].photo.buffer).toString().includes('fresh'), 'the captured evidence is the fresh photo');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'pending columns cleared after save');
      assert.strictEqual(h.store[A].pendingOdoPhoto, null);
      assert.ok(fs.existsSync(path.join(pendingDir(), REJECTED_PHOTO)), 'the rejected photo remains as evidence');
    } finally {
      h.restore();
    }
  });

  await test('W6 manual close clears pending columns and discards the in-memory capture/file', async () => {
    const t = closer();
    await t.svc.closeTripManually(
      'r1',
      { endOdoKm: 341700, reason: 'driver phoned the reading in' },
      { userId: 'u-admin', username: 'admin' },
    );
    const asg = t.ops.find((o) => o[0] === 'carAssignment.update')![1];
    assert.strictEqual(asg.pendingOdoStage, null);
    assert.strictEqual(asg.pendingOdoPhoto, null);
    assert.strictEqual(asg.pendingOdoFileId, null);
    assert.strictEqual(asg.pendingOdoKm, null);
    assert.strictEqual(asg.pendingOdoAt, null);
    assert.deepStrictEqual(t.discards, [{ id: 'a1', dbAlreadyCleared: true, photoName: STALE_PHOTO }]);
  });

  await test('W6 stale confirm after manual close returns expired, records nothing, and clears pending', async () => {
    writePending(STALE_PHOTO, 'stale-photo');
    const rowA = tripRow(A, {
      releasedAt: new Date(now - 10 * 60_000),
      endOdoKm: 345000,
      endOdoAt: new Date(now - 10 * 60_000),
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: STALE_PHOTO,
      pendingOdoKm: 12000,
      pendingOdoAt: new Date(now - 5 * 60_000),
      request: {
        docNumber: 'CAR-202612-0001',
        status: 'COMPLETED',
        requesterId: 'u-rq',
        requester: { telegramChatId: null },
        carRequest: { endDate: new Date(now + 2 * HOUR) },
      },
    });
    const rowB = tripRow(B, {
      releasedAt: null,
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: STALE_PHOTO,
      pendingOdoKm: 12000,
      pendingOdoAt: new Date(now - 4 * 60_000),
      request: {
        docNumber: 'CAR-202612-0002',
        status: 'CANCELLED',
        requesterId: 'u-rq',
        requester: { telegramChatId: null },
        carRequest: { endDate: new Date(now + 2 * HOUR) },
      },
    });
    const h = build([rowA, rowB]);
    try {
      // A capture was armed in memory before the admin closed the ride.
      h.svc.pendingOdo.set(CHAT, {
        assignmentId: A,
        stage: 'BACK',
        at: Date.now(),
        km: 12000,
        photo: { buffer: jpeg('stale-memory'), size: jpeg('stale-memory').length },
      });
      await h.svc.handleOdoCallback('odo:ok:' + A, CHAT, 'cb-stale');
      assert.strictEqual(h.captures.length, 0, 'no duplicate odometer write');
      const ans = h.answers();
      assert.strictEqual(ans.length, 1, 'the driver is answered');
      assert.ok(/အချိန်ကုန်သွားပြီ/.test(String(ans[0].payload?.text)), 'told the card expired');
      assert.strictEqual(h.svc.pendingOdoState(CHAT), undefined, 'memory capture cleared');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'DB pending stage cleared');
      assert.strictEqual(h.store[A].pendingOdoPhoto, null, 'DB pending photo cleared');
      assert.strictEqual(h.store[A].pendingOdoKm, null, 'DB pending km cleared');
      assert.strictEqual(h.store[A].endOdoKm, 345000, 'the admin-close reading is untouched');

      // A closed/cancelled row is never resumed by loadPending either.
      const loaded = await h.svc.loadPending(CHAT);
      assert.strictEqual(loaded, null, 'no released/closed row resumes a capture');
    } finally {
      h.restore();
    }
  });

  await test('double-tap odo:fix: atomic token-bound consume lets only one fix succeed and rotates the attempt token', async () => {
    writePending(DOUBLE_PHOTO, 'fix-photo');
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: DOUBLE_PHOTO,
      pendingOdoKm: 46000,
      pendingOdoAt: new Date(now - 2 * 60_000),
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
    });
    const h = build([row]);
    try {
      const loaded = await h.svc.loadPending(CHAT);
      const oldToken = h.svc.odoAttemptToken(loaded);
      const fixData = `odo:fix:${A}:${oldToken}`;
      const okData = `odo:ok:${A}:${oldToken}`;
      const beforeAt = row.pendingOdoAt.getTime();
      await Promise.all([
        h.svc.handleOdoCallback(fixData, CHAT, 'cb-fix1'),
        h.svc.handleOdoCallback(fixData, CHAT, 'cb-fix2'),
      ]);
      const fixToasts = h.answers().map((c) => String(c.payload?.text ?? ''));
      assert.ok(fixToasts.some((t) => /ပြင်ဆင်ပါ|fix|ဂဏန်း/i.test(t)) || fixToasts.length === 2, 'both taps answered');
      assert.ok(fixToasts.some((t) => /အချိန်ကုန်သွားပြီ/.test(t)), 'the losing fix tap gets the expired toast');
      assert.strictEqual(h.store[A].pendingOdoStage, 'BACK', 'pending photo stays armed for the new number');
      assert.strictEqual(h.store[A].pendingOdoKm, null, 'number cleared once');
      assert.ok(h.store[A].pendingOdoAt.getTime() > beforeAt, 'pendingOdoAt rotated to a new attempt');
      assert.strictEqual(h.captures.length, 0, 'fix records no reading');
      const fixed = h.svc.pendingOdoState(CHAT);
      assert.ok(fixed && fixed.km === undefined);
      assert.notStrictEqual(h.svc.odoAttemptToken(fixed), oldToken, 'new attempt token differs from old card token');

      // The old confirm card is expired after the fix rotated pendingOdoAt.
      await h.svc.handleOdoCallback(okData, CHAT, 'cb-old-ok');
      assert.strictEqual(h.captures.length, 0, 'old confirm card cannot record');
      assert.ok(h.answers().some((c) => /အချိန်ကုန်သွားပြီ/.test(String(c.payload?.text))), 'old card gets the expired toast');
      const claims = h.updateManyCalls.filter((c) => c.data?.pendingOdoAt instanceof Date && c.data?.pendingOdoKm === null);
      assert.strictEqual(claims.length, 2, 'both fix taps attempted the atomic update');
      assert.ok(claims.some((c) => c.count === 1) && claims.some((c) => c.count === 0), 'exactly one fix consume won');
    } finally {
      h.restore();
    }
  });

  await test('double-tap: atomic stage claim makes two concurrent odo:ok callbacks record once', async () => {
    writePending(DOUBLE_PHOTO, 'double-photo');
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: DOUBLE_PHOTO,
      pendingOdoKm: 46000,
      pendingOdoAt: new Date(now - 2 * 60_000),
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
    });
    const h = build([row], {
      capture: async ({ store, captures, assignmentId, data }: any) => {
        captures.push({ assignmentId, ...data });
        await new Promise((r) => setTimeout(r, 40));
        store[assignmentId].endOdoKm = data.km;
        return {};
      },
    });
    try {
      const loaded = await h.svc.loadPending(CHAT);
      assert.ok(loaded, 'pending capture loaded');
      const token = h.svc.odoAttemptToken(loaded);
      const oldAt = row.pendingOdoAt.getTime();
      await Promise.all([
        h.svc.handleOdoCallback(`odo:ok:${A}:${token}`, CHAT, 'cb-tap1'),
        h.svc.handleOdoCallback(`odo:ok:${A}:${token}`, CHAT, 'cb-tap2'),
      ]);
      assert.ok(h.updateManyCalls.some((c) => c.where?.pendingOdoAt instanceof Date && c.where.pendingOdoAt.getTime() === oldAt), 'claim is bound to the exact attempt timestamp');
      assert.strictEqual(h.captures.length, 1, 'only one reading recorded');
      assert.strictEqual(h.gateCalls.length, 1, 'only one gate stamp');
      const claims = h.updateManyCalls.filter((c) => c.data?.pendingOdoStage === 'CLAIMED');
      assert.strictEqual(claims.length, 2, 'both taps attempted the atomic claim');
      assert.ok(claims.some((c) => c.count === 1) && claims.some((c) => c.count === 0), 'exactly one claim won');
      const ans = h.answers();
      assert.strictEqual(ans.length, 2, 'both taps answered');
      assert.ok(ans.some((c) => /အချိန်ကုန်သွားပြီ/.test(String(c.payload?.text))), 'the losing tap gets the expired toast');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'pending cleared after success');
      assert.strictEqual(h.svc.pendingOdoState(CHAT), undefined, 'memory pending cleared');
    } finally {
      h.restore();
    }
  });

  await test('a rejected confirm clears the pending capture (P4): no retry on the rejected photo', async () => {
    writePending(DOUBLE_PHOTO, 'double-photo');
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: DOUBLE_PHOTO,
      pendingOdoKm: 46000,
      pendingOdoAt: new Date(now - 2 * 60_000),
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
    });
    const h = build([row], {
      capture: async () => { throw new Error('reading below departure'); },
    });
    try {
      const loaded = await h.svc.loadPending(CHAT);
      const token = h.svc.odoAttemptToken(loaded);
      await h.svc.handleOdoCallback(`odo:ok:${A}:${token}`, CHAT, 'cb-fail');
      const claimed = h.updateManyCalls.find((c) => c.data?.pendingOdoStage === 'CLAIMED');
      assert.ok(claimed && claimed.count === 1, 'claim won once');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'rejected pending stage cleared');
      assert.strictEqual(h.store[A].pendingOdoPhoto, null, 'rejected pending photo cleared');
      assert.strictEqual(h.store[A].pendingOdoKm, null, 'rejected pending km cleared');
      assert.strictEqual(h.svc.pendingOdoState(CHAT), undefined, 'memory capture cleared');
      assert.strictEqual(h.store[A].endOdoKm, null, 'no reading written on failure');
      assert.strictEqual(h.captures.length, 0);
      assert.ok(h.answers().some((c) => /မအောင်မြင်ပါ|failed/i.test(String(c.payload?.text ?? '')) || String(c.payload?.text ?? '').length > 0));
    } finally {
      h.restore();
    }
  });

  await test('W5: a document sent while a car capture is armed gets a clear send-as-Photo reply', async () => {
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: null,
      pendingOdoKm: null,
      pendingOdoAt: new Date(now - 2 * 60_000),
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
    });
    const h = build([row]);
    try {
      h.svc.pendingOdo.set(CHAT, { assignmentId: A, stage: 'BACK', at: Date.now() - 1_000 });
      await dispatchUpdate(h.svc, documentUpdate(CHAT, 'dashboard.jpg', { caption: '46000', message_id: 90 }));
      await flush();
      const texts = h.calls
        .filter((c) => c.method === 'sendMessage')
        .map((c) => String(c.payload?.text ?? ''));
      assert.ok(texts.some((t) => t.includes('Document') && t.includes('Photo')), 'clear Burmese send-as-Photo guidance');
      assert.strictEqual(h.captures.length, 0, 'the document is not captured as a photo');
      assert.ok(h.svc.pendingOdoState(CHAT), 'the pending capture stays armed');
      assert.strictEqual(h.store[A].pendingOdoPhoto, null, 'no document photo stored');
    } finally {
      h.restore();
    }
  });

  await test('attempt token: missing/wrong token expires without clearing the live attempt; the matching token works', async () => {
    writePending(DOUBLE_PHOTO, 'token-photo');
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: DOUBLE_PHOTO,
      pendingOdoKm: 46000,
      pendingOdoAt: new Date(now - 2 * 60_000),
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
    });
    const h = build([row]);
    try {
      const loaded = await h.svc.loadPending(CHAT);
      const good = h.svc.odoAttemptToken(loaded);
      await h.svc.handleOdoCallback(`odo:ok:${A}`, CHAT, 'cb-no-token');
      await h.svc.handleOdoCallback(`odo:ok:${A}:wrong123`, CHAT, 'cb-wrong');
      assert.strictEqual(h.captures.length, 0, 'no reading with a bad token');
      assert.ok(h.answers().every((c) => /အချိန်ကုန်သွားပြီ/.test(String(c.payload?.text))), 'both bad taps get the expired toast');
      assert.ok(h.svc.pendingOdoState(CHAT), 'live pending attempt left intact');
      assert.strictEqual(h.store[A].pendingOdoStage, 'BACK', 'row still armed');

      await h.svc.handleOdoCallback(`odo:ok:${A}:${good}`, CHAT, 'cb-good');
      assert.strictEqual(h.captures.length, 1, 'matching token records once');
      assert.strictEqual(h.store[A].pendingOdoStage, null, 'pending cleared after success');
    } finally {
      h.restore();
    }
  });

  await test('inbound marker: rejected capture marks its inbound row REJECTED and later lookups skip it', async () => {
    writePending(DOUBLE_PHOTO, 'rej-marker');
    const row = tripRow(A, {
      pendingOdoStage: 'BACK',
      pendingOdoPhoto: DOUBLE_PHOTO,
      pendingOdoKm: 46000,
      pendingOdoAt: new Date(now - 2 * 60_000),
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
    });
    const rowB = tripRow(B, {
      pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoKm: null, pendingOdoAt: null,
    });
    const inboundRow = {
      id: 'in-rej', chatId: CHAT, kind: 'PHOTO', text: '46000', photoFileId: 'file-rej',
      receivedAt: new Date(now - 3 * 60_000), announcementId: null,
      odoUse: 'PENDING', odoOwnerType: 'CAR', odoOwnerId: A, odoStage: 'BACK',
      odoAttemptAt: new Date(row.pendingOdoAt), odoUsedAt: null,
    };
    const h = build([row, rowB], {
      inbound: [inboundRow],
      capture: async () => { throw new Error('reading below departure'); },
    });
    try {
      const loaded = await h.svc.loadPending(CHAT);
      const token = h.svc.odoAttemptToken(loaded);
      await h.svc.handleOdoCallback(`odo:ok:${A}:${token}`, CHAT, 'cb-rej-marker');
      assert.strictEqual(inboundRow.odoUse, 'REJECTED', 'the rejected input row is marked REJECTED');
      assert.ok(inboundRow.odoUsedAt instanceof Date, 'REJECTED row records when');
      const recent = await h.svc.recentOdoPhoto(CHAT, B);
      assert.strictEqual(recent, null, 'a later car capture cannot pick the rejected photo');
    } finally {
      h.restore();
    }
  });

  await test('inbound marker: car capture claims its photo/number PENDING then marks them CONSUMED on success', async () => {
    const row = tripRow(A, {
      pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoKm: null, pendingOdoAt: null,
      driverBackAtOfficeAt: new Date(now - 30 * 60_000),
    });
    // Rows exist before the tap but are older than assignedAt, so this tap does
    // not prefill them; they are claimed only when the photo/number arrive.
    const inbound = [
      { id: 'in-photo', chatId: CHAT, kind: 'PHOTO', text: null, photoFileId: 'file-new', receivedAt: new Date(now - 24 * 60 * 60_000), announcementId: null, odoUse: 'NONE' },
      { id: 'in-text', chatId: CHAT, kind: 'TEXT', text: '46002', photoFileId: null, receivedAt: new Date(now - 24 * 60 * 60_000), announcementId: null, odoUse: 'NONE' },
    ];
    const h = build([row], { inbound });
    try {
      h.svc.inbound.capture = async (input: any) => ({ id: input.photo ? 'in-photo' : 'in-text', announcementId: null });
      await dispatchUpdate(h.svc, callbackUpdate(CHAT, `vehconfirm:yes:${A}:BACK`, 'cb-arm', 777));
      await flush();
      await dispatchUpdate(h.svc, photoUpdate(CHAT, 'file-new', undefined, { message_id: 81 }));
      await flush();
      assert.strictEqual(inbound[0].odoUse, 'PENDING', 'the incoming photo is claimed by the attempt');
      assert.strictEqual(inbound[0].odoOwnerType, 'CAR');
      assert.strictEqual(inbound[0].odoOwnerId, A);
      assert.strictEqual(inbound[0].odoStage, 'BACK');
      assert.strictEqual(inbound[0].odoAttemptAt.getTime(), h.store[A].pendingOdoAt.getTime());
      await dispatchUpdate(h.svc, messageUpdate(CHAT, '46002', { message_id: 82 }));
      await flush();
      assert.strictEqual(h.captures.length, 1, 'one reading recorded');
      assert.strictEqual(inbound[0].odoUse, 'CONSUMED', 'photo row consumed after success');
      assert.strictEqual(inbound[1].odoUse, 'CONSUMED', 'number row consumed after success');
    } finally {
      h.restore();
    }
  });

  await test('inbound marker: ferry-consumed and earlier consumed photos are skipped; a fresh photo is claimed once', async () => {
    const rowA = tripRow(A, {
      pendingOdoStage: 'BACK', pendingOdoPhoto: null, pendingOdoKm: null, pendingOdoAt: new Date(now - 2 * 60_000),
    });
    const rowB = tripRow(B, {
      pendingOdoStage: null, pendingOdoPhoto: null, pendingOdoKm: null, pendingOdoAt: null,
    });
    const inbound = [
      { id: 'in-ferry', chatId: CHAT, kind: 'PHOTO', text: null, photoFileId: 'file-ferry', receivedAt: new Date(now - 10_000), announcementId: null, odoUse: 'NONE' },
      { id: 'in-used', chatId: CHAT, kind: 'PHOTO', text: null, photoFileId: 'file-used', receivedAt: new Date(now - 5_000), announcementId: null, odoUse: 'CONSUMED', odoOwnerType: 'CAR', odoOwnerId: B, odoStage: 'READY' },
      { id: 'in-fresh', chatId: CHAT, kind: 'PHOTO', text: null, photoFileId: 'file-fresh', receivedAt: new Date(now - 1_000), announcementId: null, odoUse: 'NONE' },
    ];
    const h = build([rowA, rowB], { inbound });
    try {
      h.svc.ferryRef = {
        handleCommand: async () => false, handleCallback: async () => false, handlePhoto: async () => true,
        handleText: async () => false, handleCancel: async () => false, hasOpenTrip: async () => true,
        handleLatePhoto: async () => false, hasLatePhoto: async () => false,
      };
      await h.svc.handleOpenFerryPhoto(CHAT, [{ file_id: 'file-ferry', file_size: 10 }], null, 'in-ferry');
      assert.strictEqual(inbound[0].odoUse, 'CONSUMED', 'ferry photo is marked CONSUMED');
      assert.strictEqual(inbound[0].odoOwnerType, 'FERRY');
      h.fetchedFileIds.length = 0;
      const loaded = await h.svc.loadPending(CHAT);
      assert.ok(loaded && loaded.assignmentId === A, 'capture loaded');
      await h.svc.handleOdoText(CHAT, '46003', 82, 'in-text');
      assert.strictEqual(h.fetchedFileIds.includes('file-ferry'), false, 'ferry photo not fetched for car capture');
      assert.strictEqual(h.fetchedFileIds.includes('file-used'), false, 'consumed photo not fetched for car capture');
      assert.ok(h.fetchedFileIds.includes('file-fresh'), 'fresh unowned photo is used');
      assert.strictEqual(inbound[2].odoUse, 'CONSUMED', 'fresh photo row consumed after record');
      assert.strictEqual(inbound[2].odoOwnerId, A);
      assert.strictEqual(inbound[1].odoUse, 'CONSUMED', 'earlier consumed row unchanged');
    } finally {
      h.restore();
    }
  });

  await test('confirm/fix callback_data fits Telegram 64 bytes and token <=19 ASCII bytes (odo:fix boundary)', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const pending = { assignmentId: id, at: Date.now(), photo: { buffer: Buffer.from('x'), size: 1234 } };
    const tpl = require('../src/settings/driver-templates').DEFAULT_DRIVER_TEMPLATES;
    const h = build([]);
    try {
      const token = h.svc.odoAttemptToken(pending);
      assert.ok(token.length > 0 && token.length <= 19, `token length ${token.length} <= 19`);
      assert.ok(/^[0-9a-z]+$/.test(token), 'token is ASCII base36/hex');
      const kb = h.svc.odoConfirmKeyboard(id, tpl, token);
      const buttons = kb.inline_keyboard.flat().map((b: any) => b.callback_data);
      assert.strictEqual(buttons.length, 2);
      assert.strictEqual(buttons[0], `odo:ok:${id}:${token}`);
      assert.strictEqual(buttons[1], `odo:fix:${id}:${token}`);
      for (const data of buttons) {
        assert.ok(Buffer.byteLength(data, 'ascii') <= 64, `${data.length} bytes fit 64`);
      }
      // Boundary: 45-byte odo:fix prefix + 19-byte token = exactly 64 bytes.
      const maxKb = h.svc.odoConfirmKeyboard(id, tpl, 'a'.repeat(19));
      const maxButtons = maxKb.inline_keyboard.flat().map((b: any) => b.callback_data);
      assert.strictEqual(Buffer.byteLength(maxButtons[0], 'ascii'), 63, 'odo:ok at max token is 63 bytes');
      assert.strictEqual(Buffer.byteLength(maxButtons[1], 'ascii'), 64, 'odo:fix at max token is exactly 64 bytes');
      assert.throws(() => h.svc.odoConfirmKeyboard(id, tpl, 'a'.repeat(20)), /64-byte limit/, 'a 20-byte token would make odo:fix 65 bytes and is rejected');
      const futureToken = h.svc.odoAttemptToken({ ...pending, at: new Date('2500-01-01T00:00:00Z').getTime() });
      assert.ok(futureToken.length <= 19, `far-future token length ${futureToken.length} <= 19`);
      const futureButtons = h.svc.odoConfirmKeyboard(id, tpl, futureToken).inline_keyboard.flat().map((b: any) => b.callback_data);
      for (const data of futureButtons) {
        assert.ok(Buffer.byteLength(data, 'ascii') <= 64, 'far-future callback_data fits 64 bytes');
      }
    } finally {
      h.restore();
    }
  });

  removeDir();
  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error(' - ' + f);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
