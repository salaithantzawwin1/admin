/**
 * Requests list search/filter — GET /requests?q=&departmentId=&driverId=
 *
 * The desk searches by the person and the car, not only by document number:
 * requester name, department and driver. This drives the REAL WorkflowService
 * list() with a fake Prisma that records the `where` it received, so the
 * contract is checked without a database:
 *   - `q` searches requester, driver, department, destination, vehicle and doc
 *     number, case-insensitively, and only adds car-relation clauses for
 *     CAR_REQUEST;
 *   - `departmentId` narrows to one department;
 *   - `driverId` matches the car's current driver OR the driver the booking was
 *     made for (a released booking keeps only the assignment row);
 *   - `odometerIssue` ('recent'/'older'/'1'/'true') narrows to the car-trip ids from
 *     the Dashboard alert query for that age bucket, and never matches a non-car doc type;
 *   - the scope rules still hold when a filter is used (mine = own rows only).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/requests-list-filters.test.ts
 */
const assert = require('assert');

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

const ACTOR = { userId: 'u-admin', username: 'sysadmin' };

function makePrisma() {
  const calls: { where?: any; orderBy?: any } = {};
  const prisma: any = {
    requestDocument: {
      findMany: async (a: any) => {
        calls.where = a?.where;
        calls.orderBy = a?.orderBy;
        return [];
      },
      count: async () => 0,
    },
    carRequest: { findMany: async () => [] }, // shared-ride ack lookup (empty list → early return)
    employee: { findFirst: async () => ({ departmentId: 'dept-own' }) },
    $queryRaw: async () => [{ requestId: 'req-issue-1' }],
    $transaction: async (ops: any[]) => Promise.all(ops),
  };
  return { prisma, calls };
}

function makeService(prisma: any) {
  const { WorkflowService } = require('../src/workflow/workflow.service');
  const noop = async () => undefined;
  return new WorkflowService(prisma, {} as any, { notifyMany: noop, notify: noop } as any, { log: noop } as any);
}

async function where(params: Record<string, unknown> = {}, actor = ACTOR) {
  const { prisma, calls } = makePrisma();
  const svc = makeService(prisma);
  await svc.list({ page: 1, pageSize: 10, docType: 'CAR_REQUEST', ...params }, actor);
  assert.ok(calls.where, 'list() must issue the paged findMany');
  return calls.where;
}

/** the text clauses (contains/mode) inside the top-level OR, by key path */
function textPaths(w: any): string[] {
  return (w.OR ?? []).map((c: any) => JSON.stringify(c));
}

async function main() {
  console.log('\n-- requests list: search by requester, department and driver --');

  await test('no filter keeps the plain list (no OR / AND / departmentId)', async () => {
    const w = await where();
    assert.strictEqual(w.archivedAt, null, 'archived rows stay hidden by default');
    assert.strictEqual(w.OR, undefined, 'no search → no OR block');
    assert.strictEqual(w.AND, undefined, 'no driver filter → no AND block');
    assert.strictEqual(w.departmentId, undefined, 'no department filter');
  });

  await test('q searches the requester name (case-insensitive contains)', async () => {
    const w = await where({ q: 'aung' });
    assert.ok(
      textPaths(w).some((t) => t.includes('"requester":{"fullName":{"contains":"aung","mode":"insensitive"}}')),
      'requester fullName must be searchable: ' + JSON.stringify(w.OR),
    );
  });

  await test('q searches the driver (current car driver AND the released-booking row)', async () => {
    const w = await where({ q: 'kyaw' });
    const all = textPaths(w).join(' ');
    assert.ok(all.includes('"driver":{"name":{"contains":"kyaw","mode":"insensitive"}}'), 'carRequest.driver.name');
    assert.ok(all.includes('"assignment":{"driver":{"name":{"contains":"kyaw","mode":"insensitive"}}}'), 'assignment.driver.name');
  });

  await test('q also matches destination, vehicle number and doc number', async () => {
    const all = textPaths(await where({ q: 'bago' })).join(' ');
    assert.ok(all.includes('"destination":{"contains":"bago","mode":"insensitive"}'), 'destination');
    assert.ok(all.includes('"vehicle":{"vehicleNo":{"contains":"bago","mode":"insensitive"}}'), 'vehicleNo');
    assert.ok(all.includes('"docNumber":{"contains":"bago","mode":"insensitive"}'), 'docNumber');
    assert.ok(all.includes('"title":{"contains":"bago","mode":"insensitive"}'), 'title');
  });

  await test('q also matches the department name (any doc type)', async () => {
    const car = textPaths(await where({ q: 'IT' })).join(' ');
    assert.ok(
      car.includes('"department":{"name":{"contains":"IT","mode":"insensitive"}}'),
      'department name must be searchable: ' + car,
    );
    const generic = textPaths(await where({ q: 'IT', docType: 'GENERIC_REQUEST' })).join(' ');
    assert.ok(generic.includes('"department":{"name"'), 'department search works for every doc type');
  });

  await test('a non-car docType never gets car-relation clauses (valid query for every type)', async () => {
    const w = await where({ q: 'bago', docType: 'GENERIC_REQUEST' });
    const all = textPaths(w).join(' ');
    assert.ok(!all.includes('carRequest'), 'no carRequest clause for GENERIC_REQUEST: ' + all);
    assert.ok(all.includes('"requester":{"fullName"'), 'the requester search still applies');
  });

  await test('departmentId narrows to that department', async () => {
    const w = await where({ departmentId: 'dept-1' });
    assert.strictEqual(w.departmentId, 'dept-1');
  });

  await test('driverId matches the current driver or the booking driver', async () => {
    const w = await where({ driverId: 'd1' });
    const and = Array.isArray(w.AND) ? w.AND : [w.AND];
    const or = (and[0]?.OR ?? []) as any[];
    assert.ok(or.some((c) => c.carRequest?.driverId === 'd1'), 'carRequest.driverId');
    assert.ok(or.some((c) => c.carRequest?.assignment?.driverId === 'd1'), 'carRequest.assignment.driverId');
  });

  await test('search + department + driver combine (all conditions hold at once)', async () => {
    const w = await where({ q: 'kyaw', departmentId: 'dept-1', driverId: 'd1' });
    assert.strictEqual(w.departmentId, 'dept-1');
    assert.ok((w.OR ?? []).length > 0, 'search OR kept');
    const driverAnd = Array.isArray(w.AND) ? w.AND[0] : w.AND;
    assert.ok((driverAnd?.OR ?? []).some((c: any) => c.carRequest?.driverId === 'd1'), 'driver clause kept alongside the OR');
  });

  await test('scope mine still limits a filtered search to my own requests', async () => {
    const w = await where({ q: 'aung', mine: true });
    assert.strictEqual(w.requesterId, 'u-admin', 'own-requests scope survives a search');
    assert.ok((w.OR ?? []).length > 0, 'the search still applies inside the scope');
  });

  await test('odometerIssue recent narrows to the Dashboard issue request ids and combines with other filters', async () => {
    const w = await where({ odometerIssue: 'recent', q: 'kyaw' });
    const and = Array.isArray(w.AND) ? w.AND : [w.AND];
    assert.ok(and.some((c: any) => Array.isArray(c?.id?.in) && c.id.in.includes('req-issue-1')), 'issue id filter');
    assert.ok((w.OR ?? []).length > 0, 'search OR kept alongside the issue filter');
  });

  await test('odometerIssue older narrows to the Dashboard issue request ids', async () => {
    const w = await where({ odometerIssue: 'older' });
    const and = Array.isArray(w.AND) ? w.AND : [w.AND];
    assert.ok(and.some((c: any) => Array.isArray(c?.id?.in) && c.id.in.includes('req-issue-1')), 'issue id filter');
  });

  await test('odometerIssue matches nothing for a non-car doc type', async () => {
    const w = await where({ odometerIssue: 'recent', docType: 'GENERIC_REQUEST' });
    const and = Array.isArray(w.AND) ? w.AND : [w.AND];
    assert.ok(and.some((c: any) => Array.isArray(c?.id?.in) && c.id.in.length === 0), 'empty id filter');
  });

  await test('upcoming filters car requests by requested start date (future only)', async () => {
    const before = Date.now();
    const w = await where({ upcoming: true });
    const and = Array.isArray(w.AND) ? w.AND : [w.AND];
    const clause = and.find((c: any) => c?.carRequest?.startDate?.gte);
    assert.ok(clause, 'upcoming filter must be applied: ' + JSON.stringify(w));
    assert.ok(new Date(clause.carRequest.startDate.gte).getTime() >= before - 1000, 'start threshold is now');
  });

  await test('sort=startDate_asc orders car requests by requested start date, then newest created', async () => {
    const { prisma, calls } = makePrisma();
    const svc = makeService(prisma);
    await svc.list({ page: 1, pageSize: 10, docType: 'CAR_REQUEST', sort: 'startDate_asc', upcoming: true }, ACTOR);
    assert.deepStrictEqual(calls.orderBy, [{ carRequest: { startDate: 'asc' } }, { createdAt: 'desc' }]);
  });

  await test('sort=startDate_desc orders car requests latest requested start first', async () => {
    const { prisma, calls } = makePrisma();
    const svc = makeService(prisma);
    await svc.list({ page: 1, pageSize: 10, docType: 'CAR_REQUEST', sort: 'startDate_desc' }, ACTOR);
    assert.deepStrictEqual(calls.orderBy, [{ carRequest: { startDate: 'desc' } }, { createdAt: 'desc' }]);
  });

  await test('start-date sort does not apply to non-car document types', async () => {
    const { prisma, calls } = makePrisma();
    const svc = makeService(prisma);
    await svc.list({ page: 1, pageSize: 10, docType: 'GENERIC_REQUEST', sort: 'startDate_asc' }, ACTOR);
    assert.deepStrictEqual(calls.orderBy, { createdAt: 'desc' });
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exitCode = 1;
}

main();
