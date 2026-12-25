/**
 * Clear pending READY capture — unit guards for the Section 9/10 path.
 *
 * Covers the failure/atomicity cases that are hard to trigger in the real DB:
 * DB write failure, audit failure, concurrent capture (0-row conditional update),
 * comment validation, Telegram discard propagation, permission metadata and the
 * frontend source pins (canAssign gate + hint).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/odometer-clear-pending.test.ts
 */
require('reflect-metadata');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ForbiddenException } = require('@nestjs/common');
const { plainToInstance } = require('class-transformer');
const { validate } = require('class-validator');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log('  ok ' + name);
    })
    .catch((e: unknown) => {
      failures.push(name + ': ' + (e instanceof Error ? e.message : String(e)));
      console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.stack : e));
    });
}

const { CarsService } = require('../src/cars/cars.service');
const { CarsController, ClearPendingOdometerDto } = require('../src/cars/cars.controller');
const { TelegramService } = require('../src/telegram/telegram.service');
const { PermissionsGuard, PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');
const { bindTelegramApi, callbackUpdate, dispatchUpdate, flush, withTelegramConfig } = require('./telegram-harness');

const ACTOR = { userId: '11111111-1111-4111-8111-111111111111', username: 'admin1' };
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const ASSIGN_ID = '22222222-2222-4222-8222-222222222222';

function eligibleRow(over: Record<string, unknown> = {}) {
  return {
    assignmentId: ASSIGN_ID,
    pendingOdoStage: 'READY',
    pendingOdoPhoto: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
    pendingOdoKm: 341250,
    pendingOdoAt: new Date('2026-12-22T10:00:00Z'),
    startOdoKm: null,
    startOdoAt: null,
    startOdoPhoto: null,
    driverArrivedAt: null,
    endOdoKm: null,
    endOdoAt: null,
    driverBackAtOfficeAt: null,
    tripExists: false,
    ...over,
  };
}

async function codeOf(fn: () => Promise<unknown>) {
  try {
    await fn();
    return null;
  } catch (e: any) {
    const res = e?.getResponse?.();
    return {
      status: e?.getStatus?.(),
      code: res && typeof res === 'object' ? res.code : undefined,
      message: typeof res === 'string' ? res : (res?.message ?? e?.message),
    };
  }
}

function buildClear(opts: {
  row?: any;
  executeRaw?: (row: any) => Promise<number>;
  auditFail?: boolean;
  transactionFail?: boolean;
} = {}) {
  const row = opts.row ?? eligibleRow();
  const audits: any[] = [];
  const discardCalls: any[] = [];
  let txCalls = 0;
  const tx: any = {
    $queryRaw: async () => [row],
    carAssignment: {
      updateMany: async () => ({ count: opts.executeRaw ? await opts.executeRaw(row) : 1 }),
    },
  };
  const prisma: any = {
    $transaction: async (fn: any) => {
      txCalls++;
      if (opts.transactionFail) throw new Error('tx open failed');
      return fn(tx);
    },
  };
  const audit: any = {
    log: async (entry: any, client: any, auditOpts: any) => {
      if (opts.auditFail) throw new Error('audit write failed');
      audits.push({ entry, client, auditOpts });
    },
  };
  const telegram: any = {
    discardPendingOdo: async (...args: any[]) => {
      discardCalls.push(args);
    },
  };
  const svc: any = new CarsService(
    prisma,
    {} as any,
    {} as any,
    {} as any,
    audit,
    telegram,
    {} as any,
    { publish: () => undefined } as any,
  );
  return { svc, row, audits, discardCalls, tx, txCalls: () => txCalls };
}

async function main() {
  console.log('clear pending READY capture — unit guards');

  await test('clearPendingOdometer success audits inside tx and discards memory/file after commit', async () => {
    const h = buildClear();
    const res = await h.svc.clearPendingOdometer(REQUEST_ID, '  Car did not leave  ', ACTOR);
    assert.deepStrictEqual(res, { id: ASSIGN_ID, cleared: true });
    assert.strictEqual(h.audits.length, 1);
    assert.strictEqual(h.audits[0].client, h.tx, 'audit uses the transaction client');
    assert.strictEqual(h.audits[0].auditOpts?.rethrow, true, 'audit failure rolls back');
    assert.strictEqual(h.audits[0].entry.action, 'CAR_ODOMETER_PENDING_CLEARED');
    assert.strictEqual(h.audits[0].entry.module, 'CARS');
    assert.strictEqual(h.audits[0].entry.recordId, REQUEST_ID);
    assert.strictEqual(h.audits[0].entry.userId, ACTOR.userId);
    assert.strictEqual(h.audits[0].entry.username, ACTOR.username);
    assert.strictEqual(h.audits[0].entry.newValue.comment, 'Car did not leave');
    assert.strictEqual(h.audits[0].entry.newValue.stage, 'READY');
    assert.strictEqual(h.audits[0].entry.newValue.hasPhoto, true);
    assert.strictEqual(h.audits[0].entry.newValue.pendingOdoKm, 341250);
    assert.deepStrictEqual(h.discardCalls, [[ASSIGN_ID, {
      dbAlreadyCleared: true,
      photoName: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg',
    }]]);
  });

  await test('clearPendingOdometer maps a DB write failure to 500 ODO_PENDING_CLEAR_FAILED with no audit/discard', async () => {
    const h = buildClear({ executeRaw: async () => { throw new Error('write failed'); } });
    const got = await codeOf(() => h.svc.clearPendingOdometer(REQUEST_ID, 'valid note', ACTOR));
    assert.strictEqual(got.status, 500);
    assert.strictEqual(got.code, 'ODO_PENDING_CLEAR_FAILED');
    assert.strictEqual(h.audits.length, 0, 'no audit row');
    assert.strictEqual(h.discardCalls.length, 0, 'memory/file untouched');
  });

  await test('clearPendingOdometer maps transaction-open failure to 500 ODO_PENDING_CLEAR_FAILED', async () => {
    const h = buildClear({ transactionFail: true });
    const got = await codeOf(() => h.svc.clearPendingOdometer(REQUEST_ID, 'valid note', ACTOR));
    assert.strictEqual(got.status, 500);
    assert.strictEqual(got.code, 'ODO_PENDING_CLEAR_FAILED');
    assert.strictEqual(h.audits.length, 0);
    assert.strictEqual(h.discardCalls.length, 0);
  });

  await test('clearPendingOdometer audit failure returns 500 and does not discard memory/file', async () => {
    const h = buildClear({ auditFail: true });
    const got = await codeOf(() => h.svc.clearPendingOdometer(REQUEST_ID, 'valid note', ACTOR));
    assert.strictEqual(got.status, 500);
    assert.strictEqual(got.code, 'ODO_PENDING_CLEAR_FAILED');
    assert.strictEqual(h.discardCalls.length, 0, 'discard only after the transaction commits');
  });

  await test('concurrent capture makes the conditional update 0 rows → 409 and keeps the new reading', async () => {
    const row = eligibleRow();
    const h = buildClear({
      row,
      executeRaw: async (r: any) => {
        // the driver's capture committed between our lock check and conditional write
        r.startOdoKm = 777;
        return 0;
      },
    });
    const got = await codeOf(() => h.svc.clearPendingOdometer(REQUEST_ID, 'valid note', ACTOR));
    assert.strictEqual(got.status, 409);
    assert.strictEqual(got.code, 'ODO_READING_ALREADY_EXISTS');
    assert.strictEqual(row.startOdoKm, 777, 'the concurrent reading is kept');
    assert.strictEqual(h.audits.length, 0);
    assert.strictEqual(h.discardCalls.length, 0);
  });

  await test('comment must be 2–500 characters after trimming (service guard)', async () => {
    for (const bad of ['', ' ', ' a ', 'x'.repeat(501), undefined, null]) {
      const h = buildClear();
      const got = await codeOf(() => h.svc.clearPendingOdometer(REQUEST_ID, bad as any, ACTOR));
      assert.strictEqual(got.status, 400, `bad comment ${JSON.stringify(bad)}`);
      assert.strictEqual(h.txCalls(), 0, 'validation runs before the DB transaction');
    }
  });

  await test('ClearPendingOdometerDto trims and validates comment 2–500', async () => {
    const ok = plainToInstance(ClearPendingOdometerDto, { comment: '  car did not leave  ' });
    assert.strictEqual(ok.comment, 'car did not leave');
    assert.strictEqual((await validate(ok)).length, 0);
    for (const bad of [{}, { comment: '' }, { comment: '  a  ' }, { comment: 'x'.repeat(501) }]) {
      const dto = plainToInstance(ClearPendingOdometerDto, bad);
      assert.ok((await validate(dto)).length > 0, `must reject ${JSON.stringify(bad)}`);
    }
  });

  await test('discardPendingOdo propagates DB update failure and keeps memory + photo until success', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-discard-'));
    const prevUpload = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = tmpRoot;
    const pendDir = path.join(tmpRoot, 'odometer', 'pending');
    fs.mkdirSync(pendDir, { recursive: true });
    const photoName = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.jpg';
    const photoFile = path.join(pendDir, photoName);
    fs.writeFileSync(photoFile, 'photo');
    try {
      const updates: any[] = [];
      let fail = true;
      const rows: Record<string, any> = {
        'asg-1': {
          id: 'asg-1', pendingOdoPhoto: photoName, startOdoKm: null, endOdoKm: null,
          driverNotedAt: new Date(), driverArrivedAt: null,
          driver: { name: 'U Kyaw', telegramChatId: 'chat-1' },
          vehicle: { brandModel: 'Toyota Hiace', vehicleNo: 'YC-1234' },
          carRequest: { pickupLocation: 'Office', destination: 'Site' },
          request: { docNumber: 'CAR-1', requesterId: 'u-1', requester: { telegramChatId: null } },
        },
        other: {
          id: 'other', pendingOdoPhoto: null, startOdoKm: null, endOdoKm: null,
          driverNotedAt: new Date(), driverArrivedAt: null,
          driver: { name: 'U Kyaw', telegramChatId: 'chat-2' },
          vehicle: { brandModel: 'Toyota Hiace', vehicleNo: 'YC-1234' },
          carRequest: { pickupLocation: 'Office', destination: 'Site' },
          request: { docNumber: 'CAR-2', requesterId: 'u-1', requester: { telegramChatId: null } },
        },
      };
      const prisma: any = {
        carAssignment: {
          findUnique: async (args: any) => {
            const row = rows[args?.where?.id];
            if (!row) return null;
            if (args?.select?.pendingOdoPhoto && Object.keys(args.select).length === 1) return { pendingOdoPhoto: row.pendingOdoPhoto };
            return row;
          },
          update: async (args: any) => {
            if (fail) throw new Error('db write failed');
            updates.push(args);
            Object.assign(rows[args.where.id], args.data);
            return rows[args.where.id];
          },
        },
      };
      withTelegramConfig(prisma);
      const tg: any = new TelegramService(prisma, {} as any, {} as any, {} as any);
      const calls: any[] = [];
      bindTelegramApi(tg, calls);
      await dispatchUpdate(tg, callbackUpdate('chat-1', 'vehconfirm:yes:asg-1:READY', 'cb-arm-1'));
      await dispatchUpdate(tg, callbackUpdate('chat-2', 'vehconfirm:yes:other:READY', 'cb-arm-2'));
      await flush(20); // let the failed fire-and-forget writes settle

      await assert.rejects(() => tg.discardPendingOdo('asg-1'), /db write failed/);
      assert.ok(tg.pendingOdoState('chat-1'), 'memory kept on DB failure');
      assert.ok(fs.existsSync(photoFile), 'photo kept on DB failure');
      assert.strictEqual(updates.length, 0);

      fail = false;
      await tg.discardPendingOdo('asg-1');
      assert.strictEqual(tg.pendingOdoState('chat-1'), undefined, 'memory cleared after DB success');
      assert.ok(tg.pendingOdoState('chat-2'), 'other capture untouched');
      assert.strictEqual(fs.existsSync(photoFile), false, 'photo deleted after DB success');
      assert.strictEqual(updates.length, 1);
      assert.deepStrictEqual(updates[0].data, {
        pendingOdoStage: null,
        pendingOdoPhoto: null,
        pendingOdoFileId: null,
        pendingOdoKm: null,
        pendingOdoAt: null,
      });
    } finally {
      if (prevUpload === undefined) delete process.env.UPLOAD_PATH; else process.env.UPLOAD_PATH = prevUpload;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  await test('clear-pending route requires cars.assign (metadata + permission guard)', async () => {
    const controller: any = new CarsController({} as any, {} as any, {} as any);
    assert.deepStrictEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, controller.clearPendingOdometer),
      [PERMISSIONS.CARS_ASSIGN],
    );
    const reflector = {
      getAllAndOverride: (key: string, targets: any[]) => {
        for (const t of targets) {
          const v = Reflect.getMetadata(key, t);
          if (v) return v;
        }
        return undefined;
      },
    };
    const ctx = { getHandler: () => controller.clearPendingOdometer, getClass: () => CarsController, switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }) } as any;
    const denied = new PermissionsGuard(reflector as any, { forUser: async () => ['fleet.read'] } as any);
    await assert.rejects(
      () => denied.canActivate(ctx),
      (e: any) => e instanceof ForbiddenException && e.getStatus() === 403,
    );
    const allowed = new PermissionsGuard(reflector as any, { forUser: async () => [PERMISSIONS.CARS_ASSIGN] } as any);
    assert.strictEqual(await allowed.canActivate(ctx), true);
  });

  await test('frontend pins: Clear pending Ready is gated on cars.assign, asks a note, and shows the note hint', async () => {
    const feSrc = process.env.FE_SRC || path.join(__dirname, '../../frontend/src');
    const box = fs.readFileSync(path.join(feSrc, 'components/OdometerBox.tsx'), 'utf8');
    assert.ok(box.includes('clear-pending'), 'calls the clear-pending endpoint');
    assert.ok(box.includes('🚦 Driver tapped Ready — waiting for odometer photo/number'), 'waiting message');
    assert.ok(box.includes("canAssign && requestId && assignment.pendingOdoStage === 'READY' && start == null"), 'button gated on cars.assign + safe UI check');
    assert.ok(!box.includes("canManage && requestId && assignment.pendingOdoStage === 'READY'"), 'button is not gated on canManageOdometer');
    assert.ok(box.includes('noteRequired'), 'confirm dialog requires a note');
    assert.ok(box.includes('CLEAR_PENDING_ERROR_TEXT'), 'branches on stable error code');
    const panel = fs.readFileSync(path.join(feSrc, 'components/CarPanel.tsx'), 'utf8');
    assert.ok(panel.includes('canAssign={canAssign}'), 'passes canAssign into OdometerBox');
    assert.ok(panel.includes('requestId={requestId}'), 'passes requestId into OdometerBox');
    assert.ok(panel.includes('<ClearPendingReadyButton'), 'reassign section uses the clear button');
    assert.ok(panel.includes('Clear pending Ready first'), 'reassign hint text');
    assert.ok(panel.includes("liveAssignment.pendingOdoStage === 'BACK' || liveAssignment.startOdoKm != null"), 'detects held ride from assignment fields');
    assert.ok(panel.includes('close it with the return km instead of changing the car or driver'), 'return-km guidance');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
