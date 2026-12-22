/**
 * Odo meter issue resolve/dismiss workflow — real database + source pins.
 *
 * Exercises the REAL OdometerIssuesService against a throwaway Postgres built
 * from the Prisma migrations (including odometer_issue_states): reason catalog,
 * owner/status/reason updates, atomic audit trail, counts/list exclusion,
 * "Show closed" list parity, rollback on audit failure and route permissions.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/odometer-issue-workflow.test.ts
 */
require('reflect-metadata');
const assert = require('assert');
const { execSync } = require('child_process');
const { PrismaClient } = require('@prisma/client');
const { ForbiddenException } = require('@nestjs/common');
const { OdometerIssuesService } = require('../src/cars/odometer-issues.service');
const { OdometerIssuesController, UpdateCarIssueDto } = require('../src/cars/odometer-issues.controller');
const { WorkflowService } = require('../src/workflow/workflow.service');
const { PermissionsGuard, PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');
const { AuditService } = require('../src/audit/audit.service');
const { validate } = require('class-validator');
const { plainToInstance } = require('class-transformer');
const fs = require('fs');
const path = require('path');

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
      console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.message : e));
    });
}

const DB_REQUIRED = process.env.MINE_DB_REQUIRED === '1';

function pgUrlFromDocker(): string | null {
  try {
    const out = execSync(
      `docker exec ams-test-db-1 psql -U ams -d postgres -tAc "SELECT 'ok'"`,
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!out.includes('ok')) throw new Error('no ok');
    const pw = execSync(
      `docker exec ams-test-db-1 sh -c 'printenv POSTGRES_PASSWORD'`,
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return `postgresql://ams:${pw}@127.0.0.1:8032/ams_test_${process.pid}`;
  } catch {
    return null;
  }
}

async function main() {
  console.log('odometer issue resolve/dismiss workflow — real database + source pins');

  // ------------------------------------------------------------ DTO + permissions
  const dtoOk = plainToInstance(UpdateCarIssueDto, { status: 'RESOLVED', ownerId: null, reason: '  fixed  ' });
  const dtoErrors = await validate(dtoOk as any);
  await test('UpdateCarIssueDto accepts a valid status/owner/reason and trims the reason', () => {
    assert.strictEqual(dtoErrors.length, 0);
    assert.strictEqual((dtoOk as any).reason, 'fixed');
  });
  const dtoBad = plainToInstance(UpdateCarIssueDto, { status: 'CLOSED', ownerId: 'not-a-uuid' });
  await test('UpdateCarIssueDto refuses an invalid status and owner UUID', async () => {
    const errors = await validate(dtoBad as any);
    const props = errors.map((e: any) => e.property).sort();
    assert.deepStrictEqual(props, ['ownerId', 'status']);
  });

  const controller: any = new OdometerIssuesController({} as any);
  const reflector = {
    getAllAndOverride: (key: string, targets: any[]) => {
      for (const t of targets) {
        const v = Reflect.getMetadata(key, t);
        if (v) return v;
      }
      return undefined;
    },
  };
  const ctx = (handler: string, user: any = { id: 'u-1' }) =>
    ({ getHandler: () => controller[handler], getClass: () => OdometerIssuesController, switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as any;
  await test('car meta and update routes declare cars.assign; ferry stays ferry.manage', async () => {
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, controller.carMeta), [PERMISSIONS.CARS_ASSIGN]);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, controller.updateCar), [PERMISSIONS.CARS_ASSIGN]);
    assert.deepStrictEqual(Reflect.getMetadata(PERMISSIONS_KEY, controller.ferry), [PERMISSIONS.FERRY_MANAGE]);
    const guard = new PermissionsGuard(reflector as any, { forUser: async () => [PERMISSIONS.CARS_ASSIGN] } as any);
    assert.strictEqual(await guard.canActivate(ctx('carMeta')), true);
    assert.strictEqual(await guard.canActivate(ctx('updateCar')), true);
    await assert.rejects(
      () => guard.canActivate(ctx('ferry')),
      (e: any) => e instanceof ForbiddenException && e.getStatus() === 403,
    );
  });

  // ------------------------------------------------------------ database
  let dbUrl: string | null = process.env.DATABASE_URL || process.env.TEST_PG_URL || null;
  let ownDb = !!process.env.TEST_PG_URL && !process.env.DATABASE_URL;
  if (!dbUrl) {
    dbUrl = pgUrlFromDocker();
    if (dbUrl) ownDb = true;
  }
  if (!dbUrl) {
    if (DB_REQUIRED) {
      console.error('  FAIL real database required but unavailable: no DATABASE_URL / TEST_PG_URL');
      console.log(`\n${passed} passed, ${failures.length + 1} failed`);
      process.exit(1);
    }
    console.log('  SKIP — no database available; real-DB workflow tests not run');
    console.log(`\n${passed} passed, ${failures.length} failed (skipped real-DB workflow)`);
    if (failures.length) process.exit(1);
    return;
  }

  let client: any;
  try {
    if (ownDb) {
      const base = dbUrl.slice(0, dbUrl.lastIndexOf('/'));
      const dbName = dbUrl.slice(dbUrl.lastIndexOf('/') + 1).split('?')[0] || `ams_test_${process.pid}`;
      const setup = new PrismaClient({ datasources: { db: { url: base + '/postgres' } } });
      await setup.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await setup.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
      await setup.$disconnect();
      const cli = [process.cwd() + '/node_modules/.bin/prisma', 'node_modules/.bin/prisma', '/app/node_modules/.bin/prisma']
        .find((f) => require('fs').existsSync(f));
      if (!cli) throw new Error('prisma CLI not found under node_modules');
      execSync(`DATABASE_URL="${dbUrl}" "${cli}" migrate deploy --schema prisma/schema.prisma`,
        { cwd: process.cwd(), encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'] });
    }
    client = new PrismaClient({ datasources: { db: { url: dbUrl } } });
    await client.$connect();
  } catch (e: any) {
    if (DB_REQUIRED) {
      console.error('  FAIL real database not available: ' + (e?.message ?? e));
      console.log(`\n${passed} passed, ${failures.length + 1} failed`);
      process.exit(1);
    }
    console.log('  SKIP — real database not available: ' + (e?.message ?? e));
    console.log(`\n${passed} passed, ${failures.length} failed (skipped real-DB workflow)`);
    if (failures.length) process.exit(1);
    return;
  }

  const U = '00000000-0000-4000-8000-00000000e001';
  const O1 = '00000000-0000-4000-8000-00000000e002';
  const O2 = '00000000-0000-4000-8000-00000000e003';
  const V = '00000000-0000-4000-8000-00000000e004';
  const idOf = (s: string) => '00000000-0000-4000-8000-00000000' + s;
  const docs: string[] = [];
  const assignments: string[] = [];
  const auditIds: string[] = [];
  const actor = { userId: O1, username: 'owner-one' };

  const doc = async (id: string, status: string, daysAgo = 0) => {
    docs.push(id);
    await client.$executeRawUnsafe(
      `INSERT INTO request_documents (id, "docNumber", "docType", title, status, "requesterId", "createdAt", "updatedAt")
       VALUES ('${id}', 'ODO-WF-${id.slice(-4)}', 'CAR_REQUEST', 'Odo workflow test', '${status}', '${U}', now() - interval '${daysAgo} days', now())`,
    );
  };
  const assign = async (
    id: string,
    docId: string,
    values: { start?: number | null; end?: number | null; pending?: string | null; assignedDaysAgo?: number },
  ) => {
    assignments.push(id);
    await client.$executeRawUnsafe(
      `INSERT INTO car_assignments (id, "requestId", "vehicleId", "assignedById", "startOdoKm", "endOdoKm", "pendingOdoStage", "assignedAt")
       VALUES ('${id}', '${docId}', '${V}', '${U}', ${values.start ?? null}, ${values.end ?? null}, ${values.pending ? `'${values.pending}'` : 'null'}, now() - interval '${values.assignedDaysAgo ?? 0} days')`,
    );
  };
  const carRequestRow = async (id: string, docId: string, startSql: string, endSql: string) => {
    await client.$executeRawUnsafe(
      `INSERT INTO car_requests (id, "requestId", destination, "startDate", "endDate", status, "updatedAt")
       VALUES ('${id}', '${docId}', 'Odo workflow test', ${startSql}, ${endSql}, 'IN_PROGRESS', now())`,
    );
  };
  const rejectedAudit = async (id: string, docId: string, stage: string) => {
    auditIds.push(id);
    await client.$executeRawUnsafe(
      `INSERT INTO audit_logs (id, action, module, "recordId", "newValue", "createdAt")
       VALUES ('${id}', 'CAR_ODOMETER_REJECTED', 'CARS', '${docId}', '{"stage":"${stage}"}'::jsonb, now())`,
    );
  };

  const cleanup = async () => {
    const del = async (fn: () => Promise<unknown>) => {
      try { await fn(); } catch { /* best effort */ }
    };
    await del(() => client.odometerIssueState.deleteMany({ where: { issueKey: { in: docs } } }));
    await del(() => client.auditLog.deleteMany({ where: { id: { in: auditIds } } }));
    await del(() => client.auditLog.deleteMany({ where: { recordId: { in: docs } } }));
    await del(() => client.carAssignment.deleteMany({ where: { id: { in: assignments } } }));
    await del(() => client.carRequest.deleteMany({ where: { requestId: { in: docs } } }));
    await del(() => client.requestDocument.deleteMany({ where: { id: { in: docs } } }));
    await del(() => client.user.deleteMany({ where: { id: { in: [U, O1, O2] } } }));
    await del(() => client.vehicle.deleteMany({ where: { id: V } }));
  };

  const auditSvc: any = new AuditService(client);
  const svc: any = new OdometerIssuesService(client, auditSvc);
  const noop = async () => undefined;
  const wf: any = new WorkflowService(
    client,
    {} as any,
    { notifyMany: noop, notify: noop } as any,
    { log: noop } as any,
    { publish: () => undefined } as any,
  );
  const codeOf = async (fn: () => Promise<unknown>) => {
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
  };
  const auditRowsFor = (docId: string) =>
    client.auditLog.findMany({ where: { action: 'CAR_ODOMETER_ISSUE_UPDATED', recordId: docId }, orderBy: { createdAt: 'asc' } });

  try {
    await cleanup();
    await client.$executeRawUnsafe(
      `INSERT INTO users (id, username, "passwordHash", "fullName", "updatedAt")
       VALUES ('${U}', 'odo-wf-user', 'x', 'Odo Wf Requester', now()),
              ('${O1}', 'owner-one', 'x', 'Owner One', now()),
              ('${O2}', 'owner-two', 'x', 'Owner Two', now())`,
    );
    await client.$executeRawUnsafe(
      `INSERT INTO vehicles (id, "vehicleNo", "brandModel", "updatedAt")
       VALUES ('${V}', 'ODO-WF-1', 'Test', now())`,
    );

    // w101 completed missing start (older) → COMPLETED_MISSING_READING
    await doc(idOf('e101'), 'COMPLETED', 45);
    await assign(idOf('e201'), idOf('e101'), { start: null, end: 1000, assignedDaysAgo: 45 });
    // w102 completed missing end (recent)
    await doc(idOf('e102'), 'COMPLETED', 5);
    await assign(idOf('e202'), idOf('e102'), { start: 1000, end: null, assignedDaysAgo: 5 });
    // w103 pending READY snapshot (older) → PENDING_READY_MISSING_START
    await doc(idOf('e103'), 'IN_PROGRESS', 45);
    await assign(idOf('e203'), idOf('e103'), { start: null, pending: 'READY', assignedDaysAgo: 45 });
    // w104 rejected READY not corrected (older) → REJECTED_NOT_CORRECTED
    await doc(idOf('e104'), 'COMPLETED', 45);
    await assign(idOf('e204'), idOf('e104'), { start: null, end: 2000, assignedDaysAgo: 45 });
    await rejectedAudit(idOf('e304'), idOf('e104'), 'READY');
    // w105 completed with both readings — no issue
    await doc(idOf('e105'), 'COMPLETED', 45);
    await assign(idOf('e205'), idOf('e105'), { start: 1000, end: 1050, assignedDaysAgo: 45 });
    // w106 live IN_PROGRESS past grace with no departure → IN_PROGRESS_MISSING_DEPARTURE (recent)
    await doc(idOf('e106'), 'IN_PROGRESS', 0);
    await assign(idOf('e206'), idOf('e106'), { start: null, assignedDaysAgo: 0 });
    await carRequestRow(idOf('e406'), idOf('e106'), `now() - interval '20 minutes'`, `now() + interval '2 hours'`);
    // w107 pending BACK (older) → PENDING_BACK_MISSING_END
    await doc(idOf('e107'), 'IN_PROGRESS', 45);
    await assign(idOf('e207'), idOf('e107'), { start: 3000, end: null, pending: 'BACK', assignedDaysAgo: 45 });

    await test('carSummary counts open issues; carMeta returns one catalog reason per row', async () => {
      assert.deepStrictEqual(await svc.carSummary(), { count: 2, olderCount: 4 });
      const meta = await svc.carMeta([idOf('e101'), idOf('e102'), idOf('e103'), idOf('e104'), idOf('e105'), idOf('e106'), idOf('e107')]);
      const byId = Object.fromEntries(meta.items.map((m: any) => [m.requestId, m]));
      assert.strictEqual(meta.items.length, 6, 'only qualifying rows get meta');
      assert.strictEqual(byId[idOf('e101')].issueReason, 'CAR_COMPLETED_MISSING_READING');
      assert.strictEqual(byId[idOf('e102')].issueReason, 'CAR_COMPLETED_MISSING_READING');
      assert.strictEqual(byId[idOf('e103')].issueReason, 'CAR_PENDING_READY_MISSING_START');
      assert.strictEqual(byId[idOf('e104')].issueReason, 'CAR_REJECTED_NOT_CORRECTED');
      assert.strictEqual(byId[idOf('e106')].issueReason, 'CAR_IN_PROGRESS_MISSING_DEPARTURE');
      assert.strictEqual(byId[idOf('e107')].issueReason, 'CAR_PENDING_BACK_MISSING_END');
      for (const m of meta.items) {
        assert.strictEqual(m.status, 'OPEN');
        assert.strictEqual(m.ownerId, null);
        assert.ok(m.reasonLabel && m.reasonLabel.length > 5, 'reason label is exposed');
      }
    });

    await test('workflow list defaults to open issues, matches summary, and excludes non-issues', async () => {
      const recent = await wf.list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', odometerIssue: 'recent' }, actor);
      const older = await wf.list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', odometerIssue: 'older' }, actor);
      assert.deepStrictEqual(recent.items.map((r: any) => r.id).sort(), [idOf('e102'), idOf('e106')].sort());
      assert.deepStrictEqual(older.items.map((r: any) => r.id).sort(), [idOf('e101'), idOf('e103'), idOf('e104'), idOf('e107')].sort());
      assert.ok(!older.items.some((r: any) => r.id === idOf('e105')), 'non-issue excluded');
    });

    await test('assigning an owner and IN_PROGRESS status writes state + audit and keeps the issue counted', async () => {
      const res = await svc.updateCarIssue(idOf('e101'), {
        status: 'IN_PROGRESS',
        ownerId: O1,
        reason: 'Checking with the driver',
      }, actor);
      assert.strictEqual(res.status, 'IN_PROGRESS');
      assert.strictEqual(res.ownerId, O1);
      assert.strictEqual(res.ownerName, 'Owner One');
      assert.strictEqual(res.reason, 'Checking with the driver');
      assert.deepStrictEqual(await svc.carSummary(), { count: 2, olderCount: 4 });
      const audits = await auditRowsFor(idOf('e101'));
      assert.strictEqual(audits.length, 1);
      assert.strictEqual(audits[0].module, 'CARS');
      assert.strictEqual(audits[0].userId, O1);
      assert.strictEqual(audits[0].username, 'owner-one');
      assert.strictEqual(audits[0].oldValue.status, 'OPEN');
      assert.strictEqual(audits[0].oldValue.ownerId, null);
      assert.strictEqual(audits[0].newValue.status, 'IN_PROGRESS');
      assert.strictEqual(audits[0].newValue.ownerId, O1);
      assert.deepStrictEqual(audits[0].newValue.changed.sort(), ['ownerId', 'reason', 'status']);
    });

    await test('resolve refuses missing/short reason, invalid owner and missing issue with stable codes', async () => {
      let got = await codeOf(() => svc.updateCarIssue(idOf('e102'), { status: 'RESOLVED', ownerId: O1 }, actor));
      assert.strictEqual(got.status, 400);
      assert.strictEqual(got.code, 'ODO_ISSUE_REASON_REQUIRED');
      got = await codeOf(() => svc.updateCarIssue(idOf('e102'), { status: 'RESOLVED', ownerId: O1, reason: 'a' }, actor));
      assert.strictEqual(got.status, 400);
      assert.strictEqual(got.code, 'ODO_ISSUE_REASON_INVALID');
      got = await codeOf(() => svc.updateCarIssue(idOf('e102'), { status: 'RESOLVED', ownerId: idOf('efff'), reason: 'valid note' }, actor));
      assert.strictEqual(got.status, 400);
      assert.strictEqual(got.code, 'ODO_ISSUE_OWNER_INVALID');
      got = await codeOf(() => svc.updateCarIssue(idOf('efff'), { status: 'RESOLVED', reason: 'valid note' }, actor));
      assert.strictEqual(got.status, 404);
      assert.strictEqual(got.code, 'ODO_ISSUE_NOT_FOUND');
      got = await codeOf(() => svc.updateCarIssue('not-a-uuid', { status: 'RESOLVED', reason: 'valid note' }, actor));
      assert.strictEqual(got.status, 404);
      assert.strictEqual(await client.odometerIssueState.count({ where: { issueKey: idOf('e102') } }), 0);
      assert.strictEqual((await auditRowsFor(idOf('e102'))).length, 0);
    });

    await test('resolving removes the issue from counts/open list, keeps it in the closed list and audits', async () => {
      const res = await svc.updateCarIssue(idOf('e102'), {
        status: 'RESOLVED',
        ownerId: O1,
        reason: 'Return km recorded in CarPanel',
      }, actor);
      assert.strictEqual(res.status, 'RESOLVED');
      assert.ok(res.resolvedAt, 'resolvedAt is set');
      assert.deepStrictEqual(await svc.carSummary(), { count: 1, olderCount: 4 });
      const openList = await wf.list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', odometerIssue: 'recent' }, actor);
      assert.deepStrictEqual(openList.items.map((r: any) => r.id), [idOf('e106')]);
      const closedList = await wf.list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', odometerIssue: 'recent', odometerIssueIncludeClosed: true }, actor);
      assert.deepStrictEqual(closedList.items.map((r: any) => r.id).sort(), [idOf('e102'), idOf('e106')].sort());
      const meta = await svc.carMeta([idOf('e102')]);
      assert.strictEqual(meta.items[0].status, 'RESOLVED');
      assert.strictEqual(meta.items[0].reason, 'Return km recorded in CarPanel');
      const audits = await auditRowsFor(idOf('e102'));
      assert.strictEqual(audits.length, 1);
      assert.strictEqual(audits[0].newValue.status, 'RESOLVED');
      assert.strictEqual(audits[0].newValue.reason, 'Return km recorded in CarPanel');
      assert.ok(audits[0].newValue.changed.includes('status'));
    });

    await test('dismissing an older issue removes it from older counts and writes a second audit row', async () => {
      const res = await svc.updateCarIssue(idOf('e101'), {
        status: 'DISMISSED',
        ownerId: O2,
        reason: 'Duplicate of another request',
      }, actor);
      assert.strictEqual(res.status, 'DISMISSED');
      assert.strictEqual(res.ownerId, O2);
      assert.strictEqual(res.ownerName, 'Owner Two');
      assert.deepStrictEqual(await svc.carSummary(), { count: 1, olderCount: 3 });
      const openOlder = await wf.list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', odometerIssue: 'older' }, actor);
      assert.ok(!openOlder.items.some((r: any) => r.id === idOf('e101')));
      const closedOlder = await wf.list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', odometerIssue: 'older', odometerIssueIncludeClosed: true }, actor);
      assert.ok(closedOlder.items.some((r: any) => r.id === idOf('e101')));
      const audits = await auditRowsFor(idOf('e101'));
      assert.strictEqual(audits.length, 2);
      assert.strictEqual(audits[1].oldValue.status, 'IN_PROGRESS');
      assert.strictEqual(audits[1].newValue.status, 'DISMISSED');
      assert.strictEqual(audits[1].newValue.ownerId, O2);
    });

    await test('reopening returns the issue to counts and clears resolvedAt with another audit row', async () => {
      const res = await svc.updateCarIssue(idOf('e101'), {
        status: 'OPEN',
        ownerId: O2,
        reason: 'Reopened after review',
      }, actor);
      assert.strictEqual(res.status, 'OPEN');
      assert.strictEqual(res.resolvedAt, null);
      assert.deepStrictEqual(await svc.carSummary(), { count: 1, olderCount: 4 });
      const older = await wf.list({ page: 1, pageSize: 20, docType: 'CAR_REQUEST', odometerIssue: 'older' }, actor);
      assert.ok(older.items.some((r: any) => r.id === idOf('e101')));
      const audits = await auditRowsFor(idOf('e101'));
      assert.strictEqual(audits.length, 3);
      assert.strictEqual(audits[2].newValue.status, 'OPEN');
    });

    await test('owner-only update on a resolved issue keeps it closed without requiring a new reason', async () => {
      const before = (await svc.carMeta([idOf('e102')])).items[0];
      const res = await svc.updateCarIssue(idOf('e102'), { status: 'RESOLVED', ownerId: O2 }, actor);
      assert.strictEqual(res.status, 'RESOLVED');
      assert.strictEqual(res.ownerId, O2);
      assert.strictEqual(res.reason, before.reason, 'previous reason is kept');
      assert.strictEqual(res.resolvedAt, before.resolvedAt, 'resolvedAt is kept for the same closed status');
      assert.deepStrictEqual(await svc.carSummary(), { count: 1, olderCount: 4 });
      const audits = await auditRowsFor(idOf('e102'));
      assert.strictEqual(audits.length, 2);
      assert.deepStrictEqual(audits[1].newValue.changed, ['ownerId']);
    });

    await test('audit failure rolls back the state update and returns 500 ODO_ISSUE_UPDATE_FAILED', async () => {
      await doc(idOf('e108'), 'COMPLETED', 45);
      await assign(idOf('e208'), idOf('e108'), { start: null, end: 1500, assignedDaysAgo: 45 });
      const failingAudit: any = { log: async () => { throw new Error('audit down'); } };
      const failSvc: any = new OdometerIssuesService(client, failingAudit);
      const got = await codeOf(() => failSvc.updateCarIssue(idOf('e108'), {
        status: 'RESOLVED',
        ownerId: O1,
        reason: 'Should roll back',
      }, actor));
      assert.strictEqual(got.status, 500);
      assert.strictEqual(got.code, 'ODO_ISSUE_UPDATE_FAILED');
      assert.strictEqual(await client.odometerIssueState.count({ where: { issueKey: idOf('e108') } }), 0);
      assert.strictEqual((await auditRowsFor(idOf('e108'))).length, 0);
      const meta = await svc.carMeta([idOf('e108')]);
      assert.strictEqual(meta.items[0].status, 'OPEN', 'state was rolled back');
    });

    await test('frontend source pins the older-issue workflow controls and PATCH path', () => {
      const feSrc = process.env.FE_SRC || path.join(__dirname, '../../frontend/src');
      const page = fs.readFileSync(path.join(feSrc, 'pages/CarRequests.tsx'), 'utf8');
      for (const needle of [
        'Show resolved/dismissed',
        'Older issues',
        'Odometer issue',
        'Update issue',
        'Save issue',
        'Odometer issue status',
        'Odometer issue owner',
        'required to resolve or dismiss',
        'Every update is written to the audit trail',
        '/cars/odometer-issues/car/meta?requestIds=',
        '/cars/odometer-issues/car/${issueEdit.row.id}',
        "method: 'PATCH'",
        'issueClosed',
        'Why this trip is flagged',
      ]) {
        assert.ok(page.includes(needle), `CarRequests should include: ${needle}`);
      }
      const sql = fs.readFileSync(path.join(__dirname, '../src/cars/odometer-issues.sql.ts'), 'utf8');
      assert.ok(sql.includes('CAR_ODOMETER_REJECTED'), 'reason catalog covers rejected readings');
      assert.ok(sql.includes("status IN ('RESOLVED', 'DISMISSED')"), 'closed statuses are excluded from counts');
    });
  } finally {
    await cleanup();
    await client.$disconnect();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
