/**
 * §13–§15 Maintenance module — service records + preventive schedules.
 *
 * REAL MaintenanceService with a spy Prisma:
 *  - create: MRC-… code from the numbering service (stamped with the SERVICE
 *    date), cost columns normalised, and a SERVICE row written into the asset
 *    cost ledger when parts+labor+other is more than 0.
 *  - create with a zero cost writes no ledger row (a free warranty visit must
 *    not appear as spend).
 *  - update: the ledger row follows the new total (no stale amount left behind).
 *  - remove: the ledger row goes with the record.
 *  - schedules: next due is derived from last done + interval (day clamped),
 *    "mark done" rolls it forward, and the list decorates OVERDUE / DUE_SOON.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/maintenance.test.ts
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

const ACTOR = { userId: 'u-1', username: 'admin1' };

/** In-memory spy: one asset, one vendor, records, schedules and the ledger. */
function makeEnv() {
  const assets = new Map<string, any>([
    ['a-1', { id: 'a-1', assetCode: 'AST-AC-2611-0001', name: 'Aircon — Meeting room', status: 'ACTIVE' }],
  ]);
  const vendors = new Map<string, any>([['v-1', { id: 'v-1', name: 'Cool Air Services' }]]);
  const vehicles = new Map<string, any>([
    ['veh-1', { id: 'veh-1', vehicleNo: 'V1', status: 'UNDER_MAINTENANCE' }],
  ]);
  const assetMovements: any[] = [];
  const records = new Map<string, any>();
  const schedules = new Map<string, any>();
  const costs: any[] = [];
  const audits: any[] = [];
  let rseq = 0;
  let sseq = 0;
  let cseq = 0;
  let nseq = 0;

  const prisma: any = {
    asset: {
      findUnique: async ({ where }: any) => assets.get(where.id) ?? null,
      update: async ({ where, data }: any) => {
        const row = assets.get(where.id);
        if (!row) throw new Error('Asset not found');
        for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
        return { ...row };
      },
    },
    assetMovement: {
      create: async ({ data }: any) => {
        const row = { id: `am-${assetMovements.length + 1}`, ...data };
        assetMovements.push(row);
        return row;
      },
    },
    vehicle: {
      findUnique: async ({ where }: any) => {
        if (where.id) return vehicles.get(where.id) ?? null;
        if (where.vehicleNo) return [...vehicles.values()].find((v) => v.vehicleNo === where.vehicleNo) ?? null;
        return null;
      },
      update: async ({ where, data }: any) => {
        const row = vehicles.get(where.id);
        if (!row) throw new Error('Vehicle not found');
        for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
        return { ...row };
      },
    },
    supplier: { findUnique: async ({ where }: any) => vendors.get(where.id) ?? null },
    maintenanceRecord: {
      create: async ({ data }: any) => {
        const row = { id: `mr-${++rseq}`, createdAt: new Date(), updatedAt: new Date(), ...data };
        records.set(row.id, row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = records.get(where.id);
        if (!row) throw new Error('Record not found');
        for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
        return { ...row };
      },
      findUnique: async ({ where }: any) => {
        const row = records.get(where.id);
        return row ? { ...row, asset: assets.get(row.assetId) ?? null } : null;
      },
      findMany: async ({ where }: any = {}) => {
        let list = [...records.values()];
        if (where?.assetId) list = list.filter((r) => r.assetId === where.assetId);
        if (where?.type) list = list.filter((r) => r.type === where.type);
        if (where?.status) {
          const st = where.status;
          if (typeof st === 'string') list = list.filter((r) => r.status === st);
          else if (Array.isArray(st?.in)) list = list.filter((r) => st.in.includes(r.status));
        }
        if (where?.date?.gte && where?.date?.lt) list = list.filter((r) => r.date >= where.date.gte && r.date < where.date.lt);
        if (where?.costParts != null) list = list.filter((r) => Number(r.costParts) === Number(where.costParts));
        if (where?.costLabor != null) list = list.filter((r) => Number(r.costLabor) === Number(where.costLabor));
        if (where?.costOther != null) list = list.filter((r) => Number(r.costOther) === Number(where.costOther));
        if (where?.problem != null) list = list.filter((r) => r.problem === where.problem);
        if (where?.workDone != null) list = list.filter((r) => r.workDone === where.workDone);
        return list.map((r) => ({ ...r }));
      },
      delete: async ({ where }: any) => {
        records.delete(where.id);
        return { id: where.id };
      },
    },
    maintenanceSchedule: {
      create: async ({ data }: any) => {
        const row = { id: `ms-${++sseq}`, createdAt: new Date(), updatedAt: new Date(), active: true, ...data };
        schedules.set(row.id, row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = schedules.get(where.id);
        if (!row) throw new Error('Schedule not found');
        for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
        return { ...row };
      },
      // completeSchedule() claims the row with a compare-and-set on the due date
      // this caller read, so a second click cannot skip two intervals
      updateMany: async ({ where, data }: any) => {
        const row = schedules.get(where.id);
        if (!row) return { count: 0 };
        if (where.nextDueAt !== undefined) {
          const want = new Date(where.nextDueAt).getTime();
          const have = row.nextDueAt ? new Date(row.nextDueAt).getTime() : null;
          if (have !== want) return { count: 0 };
        }
        for (const [k, v] of Object.entries(data)) if (v !== undefined) row[k] = v;
        return { count: 1 };
      },
      findUnique: async ({ where }: any) => schedules.get(where.id) ?? null,
      findMany: async () =>
        [...schedules.values()].map((s) => ({ ...s, asset: assets.get(s.assetId) ?? null })),
      delete: async ({ where }: any) => {
        schedules.delete(where.id);
        return { id: where.id };
      },
    },
    assetCost: {
      // the service writes through the (sourceType, sourceId) unique key
      upsert: async ({ where, create, update }: any) => {
        const key = where.sourceType_sourceId;
        const existing = costs.find((c) => c.sourceType === key.sourceType && c.sourceId === key.sourceId);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { id: `ac-${++cseq}`, createdAt: new Date(), ...create };
        costs.push(row);
        return row;
      },
      deleteMany: async ({ where }: any) => {
        const before = costs.length;
        for (let i = costs.length - 1; i >= 0; i--) {
          if (costs[i].sourceType === where.sourceType && costs[i].sourceId === where.sourceId) costs.splice(i, 1);
        }
        return { count: before - costs.length };
      },
      findMany: async ({ where }: any = {}) =>
        costs.filter((c) => !where?.assetId || c.assetId === where.assetId),
    },
  };

  const audit = { log: async (e: any) => { audits.push(e); } };
  const numbering = { next: async (prefix: string) => `${prefix}-2611-${String(++nseq).padStart(4, '0')}` };
  return { prisma, audit, numbering, assets, vendors, vehicles, assetMovements, records, schedules, costs, audits };
}

const { MaintenanceService } = require('../src/maintenance/maintenance.service');

function makeSvc() {
  const env = makeEnv();
  return { svc: new MaintenanceService(env.prisma, env.audit, env.numbering), env };
}

async function main() {
  console.log('\n== maintenance records (§13/§14) ==');

  await test('a service job gets an MRC code and writes the cost into the asset ledger', async () => {
    const { svc, env } = makeSvc();
    const row = await svc.create({
      assetId: 'a-1', type: 'corrective', date: '2026-11-02',
      problem: 'Not cooling', workDone: 'Gas refill',
      vendorId: 'v-1', costParts: 20000, costLabor: 30000, costOther: 5000,
    }, ACTOR);

    assert.strictEqual(row.code, 'MRC-2611-0001');
    assert.strictEqual(row.type, 'CORRECTIVE');
    assert.strictEqual(row.status, 'COMPLETED', 'a recorded past job is complete by default');
    assert.strictEqual(row.costTotal, 55000);
    assert.strictEqual(env.costs.length, 1);
    assert.strictEqual(env.costs[0].kind, 'SERVICE');
    assert.strictEqual(Number(env.costs[0].amount), 55000);
    assert.strictEqual(env.costs[0].sourceType, 'MAINTENANCE');
    assert.strictEqual(env.costs[0].supplierId, 'v-1');
    assert.strictEqual(env.audits.at(-1).action, 'MAINTENANCE_RECORD_CREATED');
  });

  await test('a free visit (warranty) records history without inventing spend', async () => {
    const { svc, env } = makeSvc();
    await svc.create({ assetId: 'a-1', type: 'WARRANTY_SERVICE', workDone: 'Board replaced under warranty' }, ACTOR);
    assert.strictEqual(env.records.size, 1);
    assert.strictEqual(env.costs.length, 0);
  });

  await test('editing the cost keeps exactly one ledger row in step', async () => {
    const { svc, env } = makeSvc();
    const created = await svc.create({ assetId: 'a-1', costParts: 1000, costLabor: 2000 }, ACTOR);
    assert.strictEqual(env.costs.length, 1);
    assert.strictEqual(Number(env.costs[0].amount), 3000);

    await svc.update(created.id, { costLabor: 5000 }, ACTOR);
    assert.strictEqual(env.costs.length, 1, 'no duplicate ledger row on edit');
    assert.strictEqual(Number(env.costs[0].amount), 6000);

    // editing down to zero removes the row instead of leaving a 0 cost behind
    await svc.update(created.id, { costParts: 0, costLabor: 0, costOther: 0 }, ACTOR);
    assert.strictEqual(env.costs.length, 0);
  });

  await test('deleting a record takes its ledger row with it', async () => {
    const { svc, env } = makeSvc();
    const created = await svc.create({ assetId: 'a-1', costParts: 7000 }, ACTOR);
    assert.strictEqual(env.costs.length, 1);
    await svc.remove(created.id, ACTOR);
    assert.strictEqual(env.records.size, 0);
    assert.strictEqual(env.costs.length, 0);
    assert.strictEqual(env.audits.at(-1).action, 'MAINTENANCE_RECORD_DELETED');
  });

  await test('an identical cost-bearing job is refused 409; a free visit never trips it', async () => {
    const { svc, env } = makeSvc();
    const job = { assetId: 'a-1', type: 'CORRECTIVE', date: '2026-11-02', problem: 'Not cooling', workDone: 'Gas refill', costParts: 20000, costLabor: 30000 };
    await svc.create(job, ACTOR);
    await assert.rejects(() => svc.create(job, ACTOR), /already recorded/);
    assert.strictEqual(env.records.size, 1, 'the repeat wrote nothing');
    // a confirmed genuinely-separate repeat records (and writes its own cost row)
    await svc.create({ ...job, allowDuplicate: true }, ACTOR);
    assert.strictEqual(env.records.size, 2);
    assert.strictEqual(env.costs.length, 2);
    // a zero-cost visit writes no money, so the tripwire never refuses it
    await svc.create({ assetId: 'a-1', date: '2026-11-02', workDone: 'Free check' }, ACTOR);
    await svc.create({ assetId: 'a-1', date: '2026-11-02', workDone: 'Free check' }, ACTOR);
    assert.strictEqual(env.records.size, 4);
  });

  await test('editing a job to duplicate another completed job is refused until confirmed', async () => {
    const { svc, env } = makeSvc();
    const job = { assetId: 'a-1', type: 'CORRECTIVE', date: '2026-11-02', problem: 'Not cooling', workDone: 'Gas refill', costParts: 20000, costLabor: 30000 };
    await svc.create(job, ACTOR);
    const other = await svc.create({ assetId: 'a-1', type: 'CORRECTIVE', date: '2026-11-03', problem: 'Noise', workDone: 'Belt change', costParts: 5000, costLabor: 5000 }, ACTOR);
    assert.strictEqual(env.costs.length, 2);
    // edit the second job onto the first one's day/type/costs/text
    await assert.rejects(
      () => svc.update(other.id, { date: '2026-11-02', problem: 'Not cooling', workDone: 'Gas refill', costParts: 20000, costLabor: 30000, costOther: 0 }, ACTOR),
      /identical to/,
    );
    assert.strictEqual(env.costs.length, 2, 'the refused edit wrote no cost row');
    // a confirmed duplicate records its own cost row
    await svc.update(other.id, { date: '2026-11-02', problem: 'Not cooling', workDone: 'Gas refill', costParts: 20000, costLabor: 30000, costOther: 0, allowDuplicate: true }, ACTOR);
    assert.strictEqual(env.costs.length, 2, 'syncCost upserts this record row, never a second one');
    assert.strictEqual(Number(env.costs.find((c: any) => c.sourceId === other.id).amount), 50000);
    // a no-op edit on the original never trips the guard
    await svc.update(other.id, { note: 'checked' }, ACTOR);
  });

  await test('a bad type, an unknown asset/vendor or a negative cost is refused', async () => {
    const { svc } = makeSvc();
    await assert.rejects(() => svc.create({ assetId: 'nope' }, ACTOR), /Unknown asset/);
    await assert.rejects(() => svc.create({ assetId: 'a-1', type: 'MAGIC' }, ACTOR), /Unknown maintenance type/);
    await assert.rejects(() => svc.create({ assetId: 'a-1', vendorId: 'nope' }, ACTOR), /Unknown vendor/);
    await assert.rejects(() => svc.create({ assetId: 'a-1', costParts: -1 }, ACTOR), /must be 0 or more/);
  });

  console.log('\n== preventive schedules (§15) ==');

  await test('next due is derived from last done + interval (day clamped)', async () => {
    const { svc } = makeSvc();
    const row = await svc.createSchedule(
      { assetId: 'a-1', title: 'Aircon gas service', intervalMonths: 6, lastDoneAt: '2026-01-31' },
      ACTOR,
    );
    assert.strictEqual(row.nextDueAt.toISOString().slice(0, 10), '2026-07-31');
    // 31 Aug + 6 months would be 31 Feb → clamped to the last real day
    const clamped = await svc.createSchedule(
      { assetId: 'a-1', title: 'Generator oil', intervalMonths: 6, lastDoneAt: '2026-08-31' },
      ACTOR,
    );
    assert.strictEqual(clamped.nextDueAt.toISOString().slice(0, 10), '2027-02-28');
  });

  await test('marking a schedule done rolls it forward one interval', async () => {
    const { svc, env } = makeSvc();
    const row = await svc.createSchedule(
      { assetId: 'a-1', title: 'Aircon gas service', intervalMonths: 6, nextDueAt: '2026-11-01' },
      ACTOR,
    );
    await svc.completeSchedule(row.id, { doneAt: '2026-11-02' }, ACTOR);
    const after = env.schedules.get(row.id);
    assert.strictEqual(after.lastDoneAt.toISOString().slice(0, 10), '2026-11-02');
    assert.strictEqual(after.nextDueAt.toISOString().slice(0, 10), '2027-05-02');
  });

  await test('the list flags overdue and due-soon schedules', async () => {
    const { svc } = makeSvc();
    const day = 24 * 3600 * 1000;
    const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString().slice(0, 10);
    await svc.createSchedule({ assetId: 'a-1', title: 'Overdue job', intervalMonths: 3, nextDueAt: iso(-5) }, ACTOR);
    await svc.createSchedule({ assetId: 'a-1', title: 'Soon job', intervalMonths: 3, nextDueAt: iso(10) }, ACTOR);
    await svc.createSchedule({ assetId: 'a-1', title: 'Later job', intervalMonths: 3, nextDueAt: iso(90) }, ACTOR);

    const all = await svc.listSchedules({});
    const states = all.map((s: any) => s.dueState).sort();
    assert.deepStrictEqual(states, ['DUE_SOON', 'OK', 'OVERDUE']);

    const due = await svc.listSchedules({ dueOnly: true });
    assert.strictEqual(due.length, 2, 'the 90-day job is not due yet');
    const summary = await svc.summary();
    assert.deepStrictEqual(summary, { overdue: 1, dueSoon: 1, active: 3 });
  });

  await test('a schedule needs a title and a sane interval', async () => {
    const { svc } = makeSvc();
    await assert.rejects(() => svc.createSchedule({ assetId: 'a-1', title: '  ', intervalMonths: 6 }, ACTOR), /title/);
    await assert.rejects(() => svc.createSchedule({ assetId: 'a-1', title: 'x' }, ACTOR), /Interval/);
    await assert.rejects(() => svc.createSchedule({ assetId: 'a-1', title: 'x', intervalMonths: 0 }, ACTOR), /Interval/);
    await assert.rejects(() => svc.createSchedule({ assetId: 'nope', title: 'x', intervalMonths: 6 }, ACTOR), /Unknown asset/);
  });

  console.log('\n== P5 vehicle ↔ maintenance asset link ==');

  await test('completing the last open maintenance record releases the linked vehicle to AVAILABLE', async () => {
    const { svc, env } = makeSvc();
    env.assets.set('a-1', { ...env.assets.get('a-1'), status: 'ACTIVE', vehicleId: 'veh-1', assetCode: 'VEH-V1' });
    env.vehicles.get('veh-1').status = 'AVAILABLE';
    const rec = await svc.create({ assetId: 'a-1', type: 'CORRECTIVE', status: 'OPEN', problem: 'Brake fault', workDone: 'Inspect brake' }, ACTOR);
    assert.strictEqual(env.vehicles.get('veh-1').status, 'UNDER_MAINTENANCE', 'open record marks linked vehicle under maintenance');
    assert.strictEqual(env.assets.get('a-1').status, 'MAINTENANCE');

    await svc.update(rec.id, { status: 'COMPLETED', note: 'Brake fixed' }, ACTOR);
    assert.strictEqual(env.vehicles.get('veh-1').status, 'AVAILABLE', 'completed record releases the car');
    assert.strictEqual(env.assets.get('a-1').status, 'ACTIVE');
    assert.ok(env.assetMovements.some((m) => m.type === 'RESTORE' && /completed/.test(m.note)));
    const audit = env.audits.find((a) => a.action === 'VEHICLE_RELEASED_FROM_MAINTENANCE');
    assert.ok(audit, 'release is audited');
    assert.strictEqual(audit.recordId, 'veh-1');
    assert.deepStrictEqual(audit.oldValue, { status: 'UNDER_MAINTENANCE' });
    assert.strictEqual(audit.newValue.status, 'AVAILABLE');
    assert.strictEqual(audit.newValue.assetCode, 'VEH-V1');
    assert.strictEqual(audit.newValue.maintenanceCode, rec.code);
  });

  await test('another open record on the same asset keeps the vehicle UNDER_MAINTENANCE', async () => {
    const { svc, env } = makeSvc();
    env.assets.set('a-1', { ...env.assets.get('a-1'), status: 'MAINTENANCE', vehicleId: 'veh-1', assetCode: 'VEH-V1' });
    const first = await svc.create({ assetId: 'a-1', status: 'OPEN', problem: 'Tyre' }, ACTOR);
    const second = await svc.create({ assetId: 'a-1', status: 'OPEN', problem: 'Clutch' }, ACTOR);
    await svc.update(first.id, { status: 'COMPLETED' }, ACTOR);
    assert.strictEqual(env.vehicles.get('veh-1').status, 'UNDER_MAINTENANCE', 'second open job still holds the car');
    assert.strictEqual(env.assets.get('a-1').status, 'MAINTENANCE');
    await svc.update(second.id, { status: 'CANCELLED' }, ACTOR);
    assert.strictEqual(env.vehicles.get('veh-1').status, 'AVAILABLE', 'cancelling the last open job releases the car');
    assert.strictEqual(env.assets.get('a-1').status, 'ACTIVE');
  });

  await test('cancelling the only open record also releases the linked vehicle', async () => {
    const { svc, env } = makeSvc();
    env.assets.set('a-1', { ...env.assets.get('a-1'), status: 'MAINTENANCE', vehicleId: 'veh-1', assetCode: 'VEH-V1' });
    const rec = await svc.create({ assetId: 'a-1', status: 'OPEN', problem: 'Noise' }, ACTOR);
    await svc.update(rec.id, { status: 'CANCELLED' }, ACTOR);
    assert.strictEqual(env.vehicles.get('veh-1').status, 'AVAILABLE');
  });

  await test('a legacy VEH-<vehicleNo> asset releases the car even when vehicleId is not stored yet', async () => {
    const { svc, env } = makeSvc();
    env.assets.set('a-1', { id: 'a-1', assetCode: 'VEH-V1', status: 'MAINTENANCE', name: 'Fleet vehicle V1' });
    const rec = await svc.create({ assetId: 'a-1', status: 'OPEN', problem: 'Legacy job' }, ACTOR);
    await svc.update(rec.id, { status: 'COMPLETED' }, ACTOR);
    assert.strictEqual(env.vehicles.get('veh-1').status, 'AVAILABLE');
  });

  await test('an unlinked non-vehicle asset completion leaves vehicles untouched', async () => {
    const { svc, env } = makeSvc();
    env.assets.get('a-1').status = 'MAINTENANCE';
    const rec = await svc.create({ assetId: 'a-1', status: 'OPEN', problem: 'Aircon' }, ACTOR);
    await svc.update(rec.id, { status: 'COMPLETED' }, ACTOR);
    assert.strictEqual(env.assets.get('a-1').status, 'ACTIVE');
    assert.strictEqual(env.vehicles.get('veh-1').status, 'UNDER_MAINTENANCE');
  });

  await test('deleting the last open record also releases the linked vehicle', async () => {
    const { svc, env } = makeSvc();
    env.assets.set('a-1', { ...env.assets.get('a-1'), status: 'MAINTENANCE', vehicleId: 'veh-1', assetCode: 'VEH-V1' });
    const rec = await svc.create({ assetId: 'a-1', status: 'OPEN', problem: 'Delete me' }, ACTOR);
    await svc.remove(rec.id, ACTOR);
    assert.strictEqual(env.vehicles.get('veh-1').status, 'AVAILABLE');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
}

void main();
