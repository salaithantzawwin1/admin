/**
 * Gap-analysis follow-up batch (2026-10-19) — Asset register (spec §15–16,
 * §39–40) + §66 delete policy.
 *
 * REAL AssetsService with a spy Prisma:
 *  - create: auto AST-… code, custom-code duplicate 409, unknown refs 400,
 *    REGISTER movement + audit.
 *  - update: status transitions write DISPOSE/RESTORE/MAINTENANCE movements;
 *    a location change writes a TRANSFER movement automatically.
 *  - transfer: disposed asset refused, location+custodian moved + movement.
 *  - remove (§66): procurement-linked assets refused (DISPOSED instead),
 *    unused master rows hard-delete + audit.
 *  - registerFromPoLine (§39): consumable/already-registered lines refused;
 *    cost = accepted×unitPrice (fallback ordered), first GRN date, PO line
 *    back-reference, REGISTER movement with the PO number.
 *  - category-scoped auto codes (AST-ITE-… from "IT Equipment") + the retry
 *    that skips an occupied slot, and the Asset Setup (New) master CRUD:
 *    create/rename/delete for categories, locations and custodians, refused
 *    while still referenced.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/assets.test.ts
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

/** In-memory spy: assets keyed by id + codes, movements, audits, numbering. */
function makeEnv(opts: {
  takenCode?: string;
  poLine?: any; // purchaseOrderItem.findUnique result (null = not found)
  prRefs?: number;
  invRefs?: number;
  poRefs?: number;
} = {}) {
  const assets = new Map<string, any>();
  const movements: any[] = [];
  const audits: any[] = [];
  const poState = opts.poLine ? { ...opts.poLine } : null; // mutable PO line row
  let seq = 0;
  let nseq = 0; // numbering counter (bumped per next() call, like the real service)
  const assetCosts: any[] = []; // §14.5 asset cost ledger rows
  let costSeq = 0;
  const accessoryLinks: any[] = []; // peripheral links (asset_accessories)
  let accSeq = 0;

  // Asset Setup master lists — in-memory mirrors of the three Prisma delegates
  // the service touches (findUnique by id or unique name, findMany, create,
  // update, delete). Seeded so the existing reference checks keep working.
  const setupStores = {
    assetCategory: new Map<string, any>([
      ['cat-1', {
        id: 'cat-1', name: 'IT Equipment',
        // category-specific fields: what the asset form asks for this type
        specFields: [
          { key: 'connection', label: 'Connection', type: 'select', options: ['Wired', 'Wi-Fi'] },
          { key: 'ram', label: 'RAM', type: 'text' },
          { key: 'os', label: 'OS', type: 'text' },
        ],
      }],
      ['cat-2', { id: 'cat-2', name: 'Office Furniture' }],
      ['cat-desktop', { id: 'cat-desktop', name: 'Desktop', specFields: [] }],
      ['cat-mm', { id: 'cat-mm', name: 'စက်ပစ္စည်း' }], // no A-Z0-9 → plain AST-
    ]),
    location: new Map<string, any>([['loc-1', { id: 'loc-1', name: 'Head Office' }]]),
    // P12: custodians are validated against the master list, so seed the two
    // names the existing tests use
    custodian: new Map<string, any>([
      ['cust-1', { id: 'cust-1', name: 'U Aung' }],
      ['cust-2', { id: 'cust-2', name: 'U Kyaw' }],
    ]),
  };
  // AMS employee accounts available to the custodian picker / validation
  const directoryUsers = [
    { id: 'user-1', fullName: 'Aung Aung', username: 'aungaung', status: 'ACTIVE' },
    { id: 'user-2', fullName: 'Kyaw Kyaw', username: 'kyawkyaw', status: 'ACTIVE' },
    { id: 'user-3', fullName: 'Disabled User', username: 'disabled', status: 'DISABLED' },
    { id: 'user-4', fullName: 'Aung Aung', username: 'aungaung2', status: 'ACTIVE' },
  ];
  // active org departments that can be picked as custodian
  const departments = [
    { id: 'dept-1', name: 'Administration Department', isActive: true },
    { id: 'dept-2', name: 'Finance', isActive: true },
    { id: 'dept-old', name: 'Old Department', isActive: false },
  ];
  let setupSeq = 0;
  const setupModel = (store: Map<string, any>): any => ({
    findUnique: async ({ where }: any) => {
      const row = where.id
        ? store.get(where.id)
        : [...store.values()].find((r) => r.name === where.name) ?? null;
      return row ? { ...row } : null;
    },
    findFirst: async ({ where }: any) => {
      const want = where?.name?.equals;
      if (want == null) return null;
      const row = [...store.values()].find((r) =>
        where.name.mode === 'insensitive'
          ? r.name.toLowerCase() === String(want).toLowerCase()
          : r.name === want,
      ) ?? null;
      return row ? { ...row } : null;
    },
    findMany: async ({ orderBy }: any = {}) => {
      const rows = [...store.values()].map((r) => ({ ...r }));
      if (orderBy?.name) rows.sort((a, b) => a.name.localeCompare(b.name));
      return rows;
    },
    create: async ({ data }: any) => {
      const row = { id: `setup-${++setupSeq}`, createdAt: new Date('2026-10-20T00:00:00Z'), ...data };
      store.set(row.id, row);
      return { ...row };
    },
    update: async ({ where, data }: any) => {
      const row = store.get(where.id);
      if (!row) throw new Error('Record not found');
      Object.assign(row, data);
      return { ...row };
    },
    delete: async ({ where }: any) => {
      store.delete(where.id);
      return { id: where.id };
    },
  });

  /** Attach the category/location rows an `include` asked for — the service
   *  reads category.specFields to label specifications (CSV, detail). */
  const withRefs = (row: any, include: any) => ({
    ...row,
    ...(include?.category
      ? { category: row.categoryId ? setupStores.assetCategory.get(row.categoryId) ?? null : null }
      : {}),
    ...(include?.location
      ? { location: row.locationId ? setupStores.location.get(row.locationId) ?? null : null }
      : {}),
    ...(include?.department
      ? { department: row.departmentId ? (() => { const d = departments.find((x) => x.id === row.departmentId); return d ? { id: d.id, name: d.name } : null; })() : null }
      : {}),
    ...(include?.poItems ? { poItems: [] } : {}),
    ...(include?.costs
      ? { costs: assetCosts.filter((c) => c.assetId === row.id).sort((a, b) => +new Date(b.date) - +new Date(a.date)) }
      : {}),
    ...(include?._count
      ? { _count: { attachedAccessories: accessoryLinks.filter((l) => l.parentAssetId === row.id && l.detachedAt == null).length } }
      : {}),
  });

  const prisma: any = {
    asset: {
      // return copies like real Prisma — the service's before-state compares
      // must not see the same object update() mutates
      findUnique: async ({ where, include }: any) => {
        const row =
          (where.id ? assets.get(where.id) : undefined) ??
          (where.assetCode ? [...assets.values()].find((a) => a.assetCode === where.assetCode) ?? null : null);
        return row ? withRefs({ ...row }, include) : null;
      },
      findMany: async ({ where, include }: any) =>
        [...assets.values()]
          .filter((a) => {
            if (where?.status && a.status !== where.status) return false;
            if (where?.id?.in && !where.id.in.includes(a.id)) return false;
            return true;
          })
          .map((a) => withRefs({ ...a }, include)),
      findFirst: async ({ where }: any) => {
        const serial = where?.serialNumber?.equals;
        if (!serial) return null;
        const row = [...assets.values()].find(
          (a) => String(a.serialNumber ?? '').toLowerCase() === String(serial).toLowerCase()
            && !(where.NOT?.id && a.id === where.NOT.id),
        );
        return row ? { id: row.id, assetCode: row.assetCode } : null;
      },
      count: async ({ where }: any) =>
        [...assets.values()].filter((a) => Object.entries(where ?? {}).every(([k, v]) => a[k] === v)).length,
      create: async ({ data }: any) => {
        const row = { id: `a-${++seq}`, categoryId: null, locationId: null, status: 'ACTIVE', ...data };
        assets.set(row.id, row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = assets.get(where.id);
        if (!row) throw new Error('Asset not found');
        for (const [k, v] of Object.entries(data)) {
          if (v !== undefined) row[k] = v;
        }
        return { ...row };
      },
      delete: async ({ where }: any) => {
        assets.delete(where.id);
        return { id: where.id };
      },
    },
    assetMovement: {
      create: async ({ data }: any) => {
        movements.push(data);
        return data;
      },
      count: async ({ where }: any) =>
        movements.filter((m) => Object.entries(where ?? {}).every(([k, v]) => m[k] === v)).length,
    },
    assetCost: {
      findUnique: async ({ where }: any) => assetCosts.find((c) => c.id === where.id) ?? null,
      findMany: async ({ where }: any = {}) => {
        let list = assetCosts.filter((c) => !where?.assetId || c.assetId === where.assetId);
        if (where?.sourceType) list = list.filter((c) => c.sourceType === where.sourceType);
        if (where?.kind) list = list.filter((c) => c.kind === where.kind);
        if (where?.amount != null) list = list.filter((c) => Number(c.amount) === Number(where.amount));
        if (where?.date?.gte && where?.date?.lt) list = list.filter((c) => c.date >= where.date.gte && c.date < where.date.lt);
        if (where?.quantity != null) list = list.filter((c) => c.quantity === where.quantity);
        if (where && 'accountId' in where) list = list.filter((c) => (c.accountId ?? null) === (where.accountId ?? null));
        if (where && 'supplierId' in where) list = list.filter((c) => (c.supplierId ?? null) === (where.supplierId ?? null));
        if (where?.description != null) list = list.filter((c) => c.description === where.description);
        return list;
      },
      create: async ({ data }: any) => {
        const row = {
          id: `cost-${++costSeq}`, date: new Date('2026-10-20T00:00:00Z'),
          createdAt: new Date('2026-10-20T00:00:00Z'), sourceType: 'MANUAL', ...data,
        };
        assetCosts.push(row);
        return { ...row };
      },
      delete: async ({ where }: any) => {
        const i = assetCosts.findIndex((c) => c.id === where.id);
        if (i < 0) throw new Error('Record not found');
        assetCosts.splice(i, 1);
        return { id: where.id };
      },
    },
    account: {
      findUnique: async ({ where }: any) =>
        (where.id === 'acc-1' ? { id: 'acc-1', name: 'Office Supplies' } : null),
    },
    supplier: {
      findUnique: async ({ where }: any) =>
        (where.id === 'sup-1' ? { id: 'sup-1', name: 'ACME Trading' } : null),
    },
    assetAccessory: {
      count: async ({ where }: any) =>
        accessoryLinks.filter((l) => Object.entries(where ?? {}).every(([k, v]) => l[k] === v)).length,
      findFirst: async ({ where, include }: any) => {
        const link = accessoryLinks.find((l) => Object.entries(where ?? {}).every(([k, v]) => l[k] === v)) ?? null;
        if (!link) return null;
        const parent = assets.get(link.parentAssetId);
        return { ...link, ...(include?.parent ? { parent: parent ? { assetCode: parent.assetCode } : null } : {}) };
      },
      findMany: async ({ where, include }: any) => {
        const filter = (l: any) => {
          if (where?.detachedAt !== undefined && l.detachedAt !== where.detachedAt) return false;
          if (where?.parentAssetId !== undefined) {
            const p = where.parentAssetId;
            if (p && typeof p === 'object' && Array.isArray(p.in)) {
              if (!p.in.includes(l.parentAssetId)) return false;
            } else if (l.parentAssetId !== p) return false;
          }
          if (where?.accessoryAssetId !== undefined && l.accessoryAssetId !== where.accessoryAssetId) return false;
          return true;
        };
        return accessoryLinks.filter(filter).map((l) => {
          const accessory = assets.get(l.accessoryAssetId);
          return {
            ...l,
            ...(include?.accessory
              ? {
                accessory: accessory
                  ? {
                    id: accessory.id,
                    assetCode: accessory.assetCode,
                    status: accessory.status,
                    locationId: accessory.locationId ?? null,
                    custodian: accessory.custodian ?? null,
                  }
                  : null,
              }
              : {}),
          };
        });
      },
      findUnique: async ({ where, include }: any) => {
        const link = accessoryLinks.find((l) => l.id === where.id) ?? null;
        if (!link) return null;
        const accessory = assets.get(link.accessoryAssetId);
        const parent = assets.get(link.parentAssetId);
        return {
          ...link,
          ...(include?.accessory ? { accessory: accessory ? { id: accessory.id, assetCode: accessory.assetCode, name: accessory.name } : null } : {}),
          ...(include?.parent ? { parent: parent ? { assetCode: parent.assetCode } : null } : {}),
        };
      },
      create: async ({ data }: any) => {
        const row = { id: `accl-${++accSeq}`, attachedAt: new Date('2026-12-17T00:00:00Z'), detachedAt: null, createdAt: new Date('2026-12-17T00:00:00Z'), ...data };
        accessoryLinks.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = accessoryLinks.find((l) => l.id === where.id);
        if (!row) throw new Error('Record not found');
        Object.assign(row, data);
        return { ...row };
      },
    },
    $transaction: async (arg: any) => {
      if (typeof arg === 'function') return arg(prisma);
      return Promise.all(arg);
    },
    goodsReceipt: { count: async () => 0 },
    assetCategory: setupModel(setupStores.assetCategory),
    location: setupModel(setupStores.location),
    custodian: setupModel(setupStores.custodian),
    department: {
      findUnique: async ({ where }: any) => {
        const row = departments.find((d) => d.id === where.id);
        return row ? { id: row.id, name: row.name } : null;
      },
      findFirst: async ({ where }: any) => {
        const want = where?.name?.equals;
        const row = departments.find((d) =>
          (where?.isActive === undefined || d.isActive === where.isActive) &&
          (want == null ||
            (where?.name?.mode === 'insensitive'
              ? d.name.toLowerCase() === String(want).toLowerCase()
              : d.name === want)),
        );
        return row ? { name: row.name } : null;
      },
      findMany: async ({ where, orderBy }: any = {}) => {
        let rows = departments.filter((d) => (where?.isActive === undefined || d.isActive === where.isActive));
        if (orderBy?.name) rows = [...rows].sort((a, b) => a.name.localeCompare(b.name));
        return rows.map((d) => ({ id: d.id, name: d.name }));
      },
    },
    user: {
      findMany: async ({ where }: any = {}) =>
        directoryUsers
          .filter((u) => (where?.status ? u.status === where.status : true))
          .map((u) => ({ id: u.id, fullName: u.fullName })),
      findFirst: async ({ where }: any) => {
        const want = where?.fullName?.equals;
        const row = directoryUsers.find((u) =>
          (where?.status ? u.status === where.status : true) &&
          (where?.id ? u.id === where.id : true) &&
          (want == null ||
            (where?.fullName?.mode === 'insensitive'
              ? u.fullName.toLowerCase() === String(want).toLowerCase()
              : u.fullName === want)),
        );
        return row ? { id: row.id, fullName: row.fullName } : null;
      },
    },
    purchaseRequestItem: { count: async () => opts.prRefs ?? 0 },
    invoiceItem: { count: async () => opts.invRefs ?? 0 },
    purchaseOrderItem: {
      count: async () => opts.poRefs ?? 0,
      findUnique: async () => (poState ? { ...poState } : null),
      update: async ({ where, data }: any) => {
        if (poState && where.id === poState.id) Object.assign(poState, data);
        return { id: where.id, ...data };
      },
    },
  };
  const audit = { log: async (e: any) => { audits.push(e); } };
  const numbering = {
    // the real NumberingService bumps its counter on every call — model that,
    // so a retry (occupied slot) gets a DIFFERENT code like production does.
    // One continuous counter: 2610 here is just the issue-month stamp; the tail
    // never restarts at 0001 when the month changes.
    nextAssetCode: async (prefix: string) =>
      `${prefix}-2610-${String(1000 + ++nseq).slice(1)}`,
    /** test helper: the value the next nextAssetCode() will return, without consuming it */
    peek: () => String(1000 + nseq + 1).slice(1),
  };
  if (opts.takenCode) assets.set('a-taken', { id: 'a-taken', assetCode: opts.takenCode, name: 'Pre-existing' });
  return { prisma, audit, numbering, assets, movements, audits, setupStores, assetCosts };
}

const { AssetsService } = require('../src/assets/assets.service');

function makeSvc(opts: any = {}) {
  const env = makeEnv(opts);
  const svc = new AssetsService(env.prisma, env.audit, env.numbering, { maybeCompletePr: async () => null } as any);
  return { svc, env };
}

/** Standard procurement fixture for register-from-PO tests. */
function poLineFixture(over: any = {}) {
  return {
    id: 'pol-1',
    description: 'Dell OptiPlex 7090',
    inventoryItemId: null,
    quantity: 2,
    unitPrice: 1500000,
    assetId: null,
    purchaseOrder: {
      poNumber: 'PO-202610-0001',
      supplierId: 'sup-po-1', // F3: the PO's vendor, stamped onto the asset
      goodsReceipts: [{ receivedAt: new Date('2026-10-15T05:00:00Z') }],
    },
    grnItems: [{ acceptedQty: 1 }],
    ...over,
  };
}

async function main() {
  console.log('\n== asset create (§15/§16) ==');

  await test('auto code from numbering when omitted + REGISTER movement + audit', async () => {
    const { svc, env } = makeSvc();
    const asset = await svc.create({ name: 'Laptop', locationId: 'loc-1' }, ACTOR);
    assert.ok(asset.assetCode.startsWith('AST-'), `auto code, got ${asset.assetCode}`);
    assert.ok(/^AST-\d{4}-\d+$/.test(asset.assetCode), `auto code must be AST-YYMM-NNNN, got ${asset.assetCode}`);
    assert.strictEqual(env.movements.length, 1);
    assert.strictEqual(env.movements[0].type, 'REGISTER');
    assert.strictEqual(env.movements[0].toLocationId, 'loc-1');
    assert.strictEqual(env.audits[0].action, 'ASSET_CREATED');
  });

  await test('duplicate custom code → 409', async () => {
    const { svc } = makeSvc({ takenCode: 'AST-X-1' });
    await assert.rejects(() => svc.create({ name: 'Dup', assetCode: 'AST-X-1' }, ACTOR), /already exists/);
  });

  await test('unknown category / location → 400', async () => {
    const { svc } = makeSvc();
    await assert.rejects(() => svc.create({ name: 'X', categoryId: 'nope' }, ACTOR), /Unknown asset category/);
    await assert.rejects(() => svc.create({ name: 'X', locationId: 'nope' }, ACTOR), /Unknown location/);
    await assert.rejects(() => svc.create({ name: 'X', purchaseCost: -1 }, ACTOR), /non-negative/);
  });

  await test('review worklist: category, custodian and required specs only — accounting fields do not count', async () => {
    const { svc } = makeSvc();
    const done = await svc.create({ name: 'Ready Desktop', categoryId: 'cat-1', custodian: 'U Aung', specs: { ram: '16GB' } }, ACTOR);
    const noCustodian = await svc.create({ name: 'No Custodian', categoryId: 'cat-1', specs: { ram: '16GB' } }, ACTOR);
    const noSpec = await svc.create({ name: 'No Required Spec', categoryId: 'cat-1', custodian: 'U Aung', specs: { connection: 'Wired' } }, ACTOR);
    const noCategory = await svc.create({ name: 'No Category', custodian: 'U Aung' }, ACTOR);
    // mark RAM required after the rows exist (old rows stay on the list until filled)
    await svc.setCategorySpecFields('cat-1', [{ key: 'ram', label: 'RAM', type: 'text', required: true }], ACTOR);
    const rows = await svc.incomplete();
    const byId = new Map(rows.map((r: any) => [r.id, r]));
    assert.ok(!byId.has(done.id), 'missing supplier/useful life/depreciation alone must not put a manual asset on the review list');
    assert.deepStrictEqual(byId.get(noCustodian.id)?.missing, ['custodian']);
    assert.deepStrictEqual(byId.get(noSpec.id)?.missing, ['spec:ram']);
    assert.deepStrictEqual(byId.get(noCategory.id)?.missing, ['category']);
  });

  console.log('\n== status & location transitions (§40) ==');

  await test('status ACTIVE→DISPOSED writes a DISPOSE movement; restore writes RESTORE', async () => {
    const { svc, env } = makeSvc();
    const asset = await svc.create({ name: 'Printer' }, ACTOR);
    await svc.update(asset.id, { status: 'DISPOSED', disposalNote: 'Beyond repair' }, ACTOR);
    await svc.update(asset.id, { status: 'ACTIVE' }, ACTOR);
    const types = env.movements.map((m) => m.type);
    assert.deepStrictEqual(types, ['REGISTER', 'DISPOSE', 'RESTORE']);
  });

  await test('location change via edit writes a TRANSFER movement automatically', async () => {
    const { svc, env } = makeSvc();
    const asset = await svc.create({ name: 'Desk', locationId: 'loc-1' }, ACTOR);
    await svc.update(asset.id, { locationId: 'loc-1', name: 'Desk 2' }, ACTOR); // same location → no transfer
    assert.strictEqual(env.movements.filter((m) => m.type === 'TRANSFER').length, 0);
    await svc.update(asset.id, { custodian: 'U Aung' }, ACTOR);
    assert.strictEqual(env.movements.filter((m) => m.type === 'TRANSFER').length, 0);
    // P1-5: the handover is a CUSTODY movement carrying before/after custodian
    const custody = env.movements.filter((m) => m.type === 'CUSTODY');
    assert.strictEqual(custody.length, 1, 'custodian-only edit writes a CUSTODY movement');
    assert.strictEqual(custody[0].fromCustodian ?? null, null);
    assert.strictEqual(custody[0].toCustodian, 'U Aung');
    // …and the asset audit shows the custodian delta, not just status/location
    const handover = env.audits.at(-1);
    assert.strictEqual(handover.action, 'ASSET_UPDATED');
    assert.strictEqual(handover.oldValue.custodian ?? null, null);
    assert.strictEqual(handover.newValue.custodian, 'U Aung');
    // unknown status rejected
    await assert.rejects(() => svc.update(asset.id, { status: 'BOGUS' }, ACTOR), /Unknown asset status/);
  });

  await test('transfer: disposed asset refused; happy path moves location+custodian + movement', async () => {
    const { svc, env } = makeSvc();
    const asset = await svc.create({ name: 'Scanner', locationId: 'loc-1' }, ACTOR);
    const moved = await svc.transfer(asset.id, { toLocationId: 'loc-1', custodian: 'U Kyaw', note: 'Floor 2' }, ACTOR);
    assert.strictEqual(moved.custodian, 'U Kyaw');
    const transfer = env.movements.filter((m) => m.type === 'TRANSFER');
    assert.strictEqual(transfer.length, 1);
    assert.strictEqual(transfer[0].note, 'Floor 2');

    const disposed = await svc.create({ name: 'Old PC' }, ACTOR);
    await svc.update(disposed.id, { status: 'DISPOSED', disposalNote: 'Scrapped' }, ACTOR);
    await assert.rejects(() => svc.transfer(disposed.id, { toLocationId: 'loc-1' }, ACTOR), /disposed asset cannot be transferred/);
  });

  await test('P9 transfer: includeAccessories moves live peripherals to the same location+custodian', async () => {
    const { svc, env } = makeSvc();
    const desktop = await svc.create({ name: 'DTP Set', locationId: 'loc-1', custodian: 'U Aung' }, ACTOR);
    const monitor = await svc.create({ name: 'Monitor 24', locationId: 'loc-1', custodian: 'U Aung' }, ACTOR);
    const keyboard = await svc.create({ name: 'Keyboard', locationId: 'loc-1', custodian: 'U Aung' }, ACTOR);
    await svc.attachAccessory(desktop.id, { accessoryAssetId: monitor.id }, ACTOR);
    await svc.attachAccessory(desktop.id, { accessoryAssetId: keyboard.id }, ACTOR);
    // without the flag the peripherals stay put
    await svc.transfer(desktop.id, { toLocationId: 'loc-1', custodian: 'U Kyaw' }, ACTOR);
    assert.strictEqual(env.assets.get(monitor.id).custodian, 'U Aung');
    // with the flag all three move together (one TRANSFER per asset)
    await svc.transfer(desktop.id, { toLocationId: 'loc-1', custodian: 'U Aung', note: 'Set move', includeAccessories: true }, ACTOR);
    for (const id of [desktop.id, monitor.id, keyboard.id]) {
      const row = env.assets.get(id);
      assert.strictEqual(row.locationId, 'loc-1');
      assert.strictEqual(row.custodian, 'U Aung');
    }
    const moves = env.movements.filter((m) => m.type === 'TRANSFER' && m.note === 'Set move');
    assert.strictEqual(moves.length, 3, 'parent + 2 peripherals get TRANSFER movements');
    assert.ok(moves.some((m) => m.assetId === monitor.id), 'monitor movement recorded');
    assert.ok(moves.some((m) => m.assetId === keyboard.id), 'keyboard movement recorded');
    // a disposed peripheral blocks the whole set before any write
    await svc.update(keyboard.id, { status: 'DISPOSED', disposalNote: 'Dead' }, ACTOR);
    const before = env.movements.length;
    await assert.rejects(
      () => svc.transfer(desktop.id, { toLocationId: 'loc-1', custodian: 'U Kyaw', includeAccessories: true }, ACTOR),
      /Cannot transfer attached peripheral/,
    );
    assert.strictEqual(env.assets.get(desktop.id).custodian, 'U Aung', 'parent untouched when a peripheral blocks the set');
    assert.strictEqual(env.movements.length, before, 'no partial set transfer');
    // a legacy parent custodian still moves the set (peripherals copy the parent)
    const legacyDesktop = await svc.create({ name: 'Legacy DTP', locationId: 'loc-1' }, ACTOR);
    const legacyMouse = await svc.create({ name: 'Legacy Mouse', locationId: 'loc-1' }, ACTOR);
    await svc.attachAccessory(legacyDesktop.id, { accessoryAssetId: legacyMouse.id }, ACTOR);
    env.assets.get(legacyDesktop.id).custodian = 'Old Department';
    await svc.transfer(legacyDesktop.id, { toLocationId: 'loc-1', includeAccessories: true }, ACTOR);
    assert.strictEqual(env.assets.get(legacyMouse.id).custodian, 'Old Department');
  });

  console.log('\n== delete policy (§66) ==');

  await test('procurement-linked asset refused with a DISPOSED hint', async () => {
    const { svc } = makeSvc({ prRefs: 2, invRefs: 1 });
    const asset = await svc.create({ name: 'Linked' }, ACTOR);
    await assert.rejects(
      () => svc.remove(asset.id, ACTOR),
      (e: Error) => /3 procurement reference\(s\)/.test(e.message) && /DISPOSED/.test(e.message),
    );
  });

  await test('unused asset hard-deletes (movements cascade) + WARNING audit', async () => {
    const { svc, env } = makeSvc();
    const asset = await svc.create({ name: 'Scratch', assetCode: 'AST-TEST-1' }, ACTOR);
    const res = await svc.remove(asset.id, ACTOR);
    assert.strictEqual(res.success, true);
    assert.strictEqual(env.assets.has(asset.id), false);
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_DELETED');
    assert.strictEqual(env.audits.at(-1).severity, 'WARNING');
  });

  console.log('\n== register from PO line (§39) ==');

  await test('cost = accepted × unit price, first GRN date, PO back-reference + REGISTER movement', async () => {
    const { svc, env } = makeSvc({ poLine: poLineFixture() });
    const asset = await svc.registerFromPoLine('pol-1', { categoryId: 'cat-1', locationId: 'loc-1' }, ACTOR);
    assert.strictEqual(Number(asset.purchaseCost), 1500000); // 1 accepted × 1,500,000
    assert.strictEqual(asset.purchaseDate.getTime(), new Date('2026-10-15T05:00:00Z').getTime());
    assert.ok(asset.description.includes('PO-202610-0001'));
    const linked = await env.prisma.purchaseOrderItem.findUnique({ where: { id: 'pol-1' } });
    assert.strictEqual(linked.assetId, asset.id);
    const reg = env.movements.find((m) => m.type === 'REGISTER');
    assert.ok(reg.note.includes('PO-202610-0001'));
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_REGISTERED_FROM_PO');
  });

  await test('F3: registerFromPoLine stamps the PO supplier onto the created asset', async () => {
    const { svc, env } = makeSvc({ poLine: poLineFixture() });
    const asset = await svc.registerFromPoLine('pol-1', {}, ACTOR);
    assert.strictEqual(asset.supplierId, 'sup-po-1', 'the created asset carries the PO supplier');
    assert.strictEqual(asset.purchaseOrderItemId, 'pol-1', 'and the PO-line link');
    const stored = env.assets.get(asset.id);
    assert.strictEqual(stored.supplierId, 'sup-po-1', 'the stored row carries the PO supplier too');
  });

  await test('before any GRN: cost falls back to ordered quantity', async () => {
    const { svc } = makeSvc({ poLine: poLineFixture({ grnItems: [], purchaseOrder: { poNumber: 'PO-1', goodsReceipts: [] } }) });
    const asset = await svc.registerFromPoLine('pol-1', {}, ACTOR);
    assert.strictEqual(Number(asset.purchaseCost), 3000000); // 2 ordered × 1,500,000
  });

  await test('consumable line → 409; already-registered line → 409', async () => {
    const { svc } = makeSvc({ poLine: poLineFixture({ inventoryItemId: 'itm-1' }) });
    await assert.rejects(() => svc.registerFromPoLine('pol-1', {}, ACTOR), /received consumables into stock/);

    const { svc: svc2 } = makeSvc({ poLine: poLineFixture({ assetId: 'a-existing' }) });
    await assert.rejects(() => svc2.registerFromPoLine('pol-1', {}, ACTOR), /already registered/);

    const { svc: svc3 } = makeSvc({ poLine: null });
    await assert.rejects(() => svc3.registerFromPoLine('pol-1', {}, ACTOR), /PO line not found/);
  });

  console.log('\n== list filters ==');

  await test('unknown status → 400; valid filter passes through', async () => {
    const { svc } = makeSvc();
    await assert.rejects(() => svc.list({ status: 'BOGUS' }), /Unknown asset status/);
    await svc.create({ name: 'A' }, ACTOR);
    const rows = await svc.list({ status: 'ACTIVE' });
    assert.strictEqual(rows.length, 1);
  });

  console.log('\n== edit (PATCH) regression — "Edit does nothing" ==');

  await test('DTO: the exact payload the Edit form posts is accepted (assetCode was rejected)', async () => {
    const { validate } = require('class-validator');
    const { plainToInstance } = require('class-transformer');
    const { AssetUpdateDto } = require('../src/assets/assets.controller');
    // verbatim body from frontend/src/pages/Assets.tsx submitForm() on Edit —
    // main.ts runs ValidationPipe({ whitelist, forbidNonWhitelisted }), so any
    // property missing from AssetUpdateDto answers 400 "should not exist" and
    // the dialog silently failed to save
    const payload = {
      name: 'Dell OptiPlex 7090',
      assetCode: 'AST-2610-0001',
      categoryId: null,
      brand: 'Dell', model: '', serialNumber: '', custodian: '',
      locationId: null,
      purchaseDate: '2026-01-05',
      purchaseCost: 1500000,
      description: '',
      status: 'IN_STORAGE',
    };
    const errs = await validate(plainToInstance(AssetUpdateDto, payload), {
      whitelist: true, forbidNonWhitelisted: true,
    });
    assert.strictEqual(
      errs.length, 0,
      `Edit payload must be accepted, rejected: ${errs.map((e: any) => `${e.property} ${JSON.stringify(e.constraints)}`).join('; ')}`,
    );
  });

  await test('update: the row keeps its own code; a changed code applies; a taken code → 409', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({ name: 'Laptop A', assetCode: 'AST-1' }, ACTOR);
    const b = await svc.create({ name: 'Laptop B', assetCode: 'AST-2' }, ACTOR);
    // the Edit form always posts the existing code — must be a no-op, not a 409
    const same = await svc.update(a.id, { assetCode: 'AST-1', name: 'Laptop A v2' }, ACTOR);
    assert.strictEqual(same.assetCode, 'AST-1');
    assert.strictEqual(same.name, 'Laptop A v2');
    // a real rename is honoured…
    const renamed = await svc.update(a.id, { assetCode: 'AST-1-NEW' }, ACTOR);
    assert.strictEqual(renamed.assetCode, 'AST-1-NEW');
    // …but never onto another asset (same 409 wording as create)
    await assert.rejects(() => svc.update(b.id, { assetCode: 'AST-1-NEW' }, ACTOR), /already exists/);
    assert.strictEqual(env.assets.get(b.id).assetCode, 'AST-2', 'the losing row keeps its code');
  });

  await test('update: blank fields clear on edit, omitted fields stay untouched', async () => {
    const { svc } = makeSvc();
    const a = await svc.create({ name: 'Desk', categoryId: 'cat-1', locationId: 'loc-1', custodian: 'U Aung', description: 'old' }, ACTOR);
    // null = "clear it" (what the form sends for "— none —" / emptied inputs)
    const cleared = await svc.update(a.id, { custodian: null, categoryId: null, locationId: null, description: null }, ACTOR);
    assert.strictEqual(cleared.custodian, null, 'custodian cleared');
    assert.strictEqual(cleared.categoryId, null, 'category cleared');
    assert.strictEqual(cleared.locationId, null, 'location cleared');
    assert.strictEqual(cleared.description, null, 'description cleared');
    // undefined = "leave it" (field absent from the payload)
    const kept = await svc.update(a.id, { name: 'Desk 2' }, ACTOR);
    assert.strictEqual(kept.name, 'Desk 2');
    assert.strictEqual(kept.custodian, null, 'absent field must not resurrect a value');
    assert.strictEqual(kept.categoryId, null);
  });

  console.log('\n== category-scoped auto codes ==');

  await test('auto code carries the category segment (IT Equipment → AST-ITE-…)', async () => {
    const { svc } = makeSvc();
    const pc = await svc.create({ name: 'Laptop', categoryId: 'cat-1' }, ACTOR);
    assert.match(pc.assetCode, /^AST-ITE-2610-\d+$/, `got ${pc.assetCode}`);
    const chair = await svc.create({ name: 'Chair', categoryId: 'cat-2' }, ACTOR);
    assert.match(chair.assetCode, /^AST-OFF-2610-\d+$/, `got ${chair.assetCode}`);
  });

  await test('a Latin-free (Burmese) category name keeps the plain AST- prefix', async () => {
    const { svc } = makeSvc();
    const a = await svc.create({ name: 'စက်ပစ္စည်း', categoryId: 'cat-mm' }, ACTOR);
    assert.match(a.assetCode, /^AST-2610-\d+$/, `plain prefix expected, got ${a.assetCode}`);
    // no category at all behaves the same way
    const b = await svc.create({ name: 'Loose' }, ACTOR);
    assert.match(b.assetCode, /^AST-2610-\d+$/, `got ${b.assetCode}`);
  });

  await test('a hand-typed code occupying the next slot is skipped, not a 500', async () => {
    const { svc, env } = makeSvc();
    const occupied = `AST-ITE-2610-${env.numbering.peek()}`; // exactly what next() yields first
    await svc.create({ name: 'Pre-occupied', assetCode: occupied }, ACTOR);
    const a = await svc.create({ name: 'Laptop', categoryId: 'cat-1' }, ACTOR);
    assert.notStrictEqual(a.assetCode, occupied, 'the occupied slot must be skipped');
    assert.match(a.assetCode, /^AST-ITE-2610-\d+$/, `got ${a.assetCode}`);
  });

  console.log('\n== asset cost ledger (§14.5) ==');

  await test('a recorded cost shows up as spend on the asset, purchase price counted once', async () => {
    const { svc, env } = makeSvc();
    const pc = await svc.create({ name: 'Printer', categoryId: 'cat-2', purchaseCost: 500000 }, ACTOR);
    await svc.addCost(pc.id, {
      kind: 'service', amount: 80000, date: '2026-11-01', description: 'Compressor cleaning',
    }, ACTOR);
    await svc.addCost(pc.id, { kind: 'PART', amount: 25000.5, quantity: 1 }, ACTOR);

    const row = await svc.detail(pc.id);
    assert.deepStrictEqual(row.costSummary, {
      purchaseCost: 500000, recordedCost: 105000.5, totalCost: 605000.5, entries: 2,
    });
    assert.strictEqual(row.costs.length, 2);
    // kind is normalised to upper case so the UI filter never splits on case
    assert.strictEqual(env.assetCosts[0].kind, 'SERVICE');
    assert.strictEqual(env.assetCosts[0].sourceType, 'MANUAL');
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_COST_ADDED');
  });

  await test('an asset with no costs reports its purchase price as the total', async () => {
    const { svc } = makeSvc();
    const pc = await svc.create({ name: 'Chair', purchaseCost: 1200 }, ACTOR);
    const row = await svc.detail(pc.id);
    assert.deepStrictEqual(row.costSummary, { purchaseCost: 1200, recordedCost: 0, totalCost: 1200, entries: 0 });
  });

  await test('a 0 / negative amount, an unknown kind or a bad reference is refused', async () => {
    const { svc } = makeSvc();
    const pc = await svc.create({ name: 'Printer' }, ACTOR);
    await assert.rejects(() => svc.addCost(pc.id, { kind: 'SERVICE', amount: 0 }, ACTOR), /greater than 0/);
    await assert.rejects(() => svc.addCost(pc.id, { kind: 'SERVICE', amount: -5 }, ACTOR), /greater than 0/);
    await assert.rejects(() => svc.addCost(pc.id, { kind: 'BRIBE', amount: 10 }, ACTOR), /Unknown cost kind/);
    await assert.rejects(
      () => svc.addCost(pc.id, { kind: 'SERVICE', amount: 10, accountId: 'nope' }, ACTOR),
      /Unknown account/,
    );
    await assert.rejects(
      () => svc.addCost(pc.id, { kind: 'SERVICE', amount: 10, supplierId: 'nope' }, ACTOR),
      /Unknown supplier/,
    );
    await assert.rejects(() => svc.addCost('missing-asset', { kind: 'SERVICE', amount: 10 }, ACTOR), /not found/);
  });

  await test('an identical hand-typed cost is refused 409; a confirmed repeat records', async () => {
    const { svc, env } = makeSvc();
    const pc = await svc.create({ name: 'Printer' }, ACTOR);
    const cost = { kind: 'SERVICE', amount: 12000, date: '2026-11-05', description: 'Drum unit' };
    await svc.addCost(pc.id, cost, ACTOR);
    await assert.rejects(() => svc.addCost(pc.id, cost, ACTOR), /already recorded/);
    assert.strictEqual(env.assetCosts.length, 1, 'the repeat wrote nothing');
    await svc.addCost(pc.id, { ...cost, allowDuplicate: true }, ACTOR);
    assert.strictEqual(env.assetCosts.length, 2);
  });

  await test('a hand-typed cost can be removed, an invoice-posted one cannot', async () => {
    const { svc, env } = makeSvc();
    const pc = await svc.create({ name: 'Printer' }, ACTOR);
    const manual = await svc.addCost(pc.id, { kind: 'SERVICE', amount: 5000 }, ACTOR);
    await svc.removeCost(pc.id, manual.id, ACTOR);
    assert.strictEqual(env.assetCosts.length, 0);
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_COST_DELETED');

    // an invoice line writes a system row: removing it here would leave the
    // posted bill and the ledger disagreeing, so it must be refused
    env.assetCosts.push({
      id: 'cost-inv', assetId: pc.id, kind: 'PURCHASE', amount: 9000,
      date: new Date('2026-10-20T00:00:00Z'), sourceType: 'INVOICE', sourceId: 'ii-1',
    });
    await assert.rejects(() => svc.removeCost(pc.id, 'cost-inv', ACTOR), /posted invoice/);
    assert.strictEqual(env.assetCosts.length, 1);
    // a row of another asset is not found through this asset's id
    await assert.rejects(() => svc.removeCost('other-asset', 'cost-inv', ACTOR), /not found/);
  });

  console.log('\n== Asset Setup CRUD (categories / locations / custodians) ==');

  await test('list reports how many rows reference each entry', async () => {
    const { svc } = makeSvc();
    await svc.create({ name: 'PC', categoryId: 'cat-1', locationId: 'loc-1', custodian: 'U Aung' }, ACTOR);
    const cats = await svc.listSetup('categories');
    assert.strictEqual(cats.find((c: any) => c.name === 'IT Equipment').usage, 1);
    assert.strictEqual(cats.find((c: any) => c.name === 'Office Furniture').usage, 0);
    // the asset (locationId) + its REGISTER movement (toLocationId) both point at it
    assert.strictEqual((await svc.listSetup('locations')).find((l: any) => l.name === 'Head Office').usage, 2);
    const custRows = await svc.listSetup('custodians');
    assert.strictEqual(custRows.find((c: any) => c.name === 'U Aung').usage, 1);
    assert.strictEqual(custRows.find((c: any) => c.name === 'U Kyaw').usage, 0);
  });

  await test('create trims the name, rejects a duplicate / blank one, audits', async () => {
    const { svc, env } = makeSvc();
    const row = await svc.createSetup('categories', { name: '  Printers  ' }, ACTOR);
    assert.strictEqual(row.name, 'Printers', 'name is trimmed');
    assert.strictEqual(row.usage, 0);
    await assert.rejects(() => svc.createSetup('categories', { name: 'Printers' }, ACTOR), /already exists/);
    await assert.rejects(() => svc.createSetup('categories', { name: '   ' }, ACTOR), /Name is required/);
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_CATEGORY_CREATED');
  });

  await test('rename keeps the id, refuses a taken name, audits old → new', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.createSetup('locations', { name: 'Warehouse' }, ACTOR);
    await svc.createSetup('locations', { name: 'Annex' }, ACTOR);
    const renamed = await svc.updateSetup('locations', a.id, { name: 'Main Warehouse' }, ACTOR);
    assert.strictEqual(renamed.id, a.id, 'assets point at the id — a rename must not change it');
    assert.strictEqual(renamed.name, 'Main Warehouse');
    await assert.rejects(() => svc.updateSetup('locations', a.id, { name: 'Annex' }, ACTOR), /already exists/);
    await assert.rejects(() => svc.updateSetup('locations', 'setup-999', { name: 'X' }, ACTOR), /not found/);
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_LOCATION_UPDATED');
    assert.deepStrictEqual(env.audits.at(-1).oldValue, { name: 'Warehouse' });
    assert.deepStrictEqual(env.audits.at(-1).newValue, { name: 'Main Warehouse' });
  });

  await test('delete: referenced rows are refused with the reason, unused rows go', async () => {
    const { svc, env } = makeSvc();
    const asset = await svc.create({ name: 'PC', categoryId: 'cat-1', locationId: 'loc-1', custodian: 'U Aung' }, ACTOR);
    const cust = (await svc.listSetup('custodians')).find((c: any) => c.name === 'U Aung');
    await assert.rejects(() => svc.removeSetup('categories', 'cat-1', ACTOR), /still used by 1 asset/);
    await assert.rejects(() => svc.removeSetup('locations', 'loc-1', ACTOR), /still used by 1 asset/);
    await assert.rejects(() => svc.removeSetup('custodians', cust.id, ACTOR), /still used by 1 asset/);
    await assert.rejects(() => svc.removeSetup('categories', 'setup-999', ACTOR), /not found/);

    // movement history alone is enough to keep a location (§40/§66 audit trail)
    const wing = await svc.createSetup('locations', { name: 'Old Wing' }, ACTOR);
    env.movements.push({ assetId: asset.id, type: 'TRANSFER', fromLocationId: wing.id, createdById: ACTOR.userId });
    await assert.rejects(() => svc.removeSetup('locations', wing.id, ACTOR), /movement record/);

    const spare = await svc.createSetup('categories', { name: 'Spare' }, ACTOR);
    const res = await svc.removeSetup('categories', spare.id, ACTOR);
    assert.strictEqual(res.success, true);
    assert.ok(!(await svc.listSetup('categories')).some((c: any) => c.id === spare.id));
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_CATEGORY_DELETED');
    assert.strictEqual(env.audits.at(-1).severity, 'WARNING');
  });

  console.log('\n== category specification fields ==');

  await test('create keeps only the fields the category defines (and trims them)', async () => {
    const { svc } = makeSvc();
    const pc = await svc.create({
      name: 'Dell OptiPlex', categoryId: 'cat-1',
      specs: { connection: 'Wi-Fi', ram: '  16GB  ', os: '', madeUp: 'nope' },
    }, ACTOR);
    assert.deepStrictEqual(pc.specs, { connection: 'Wi-Fi', ram: '16GB' });
    // no category → nothing to validate against, so nothing is stored
    const loose = await svc.create({ name: 'Loose', specs: { connection: 'USB' } }, ACTOR);
    assert.ok(!loose.specs, 'an uncategorised asset keeps no specification values');
  });

  await test('a category change prunes stale answers, keeping the new category\'s fields', async () => {
    const { svc } = makeSvc();
    const pc = await svc.create({ name: 'PC', categoryId: 'cat-1', specs: { connection: 'Wired', ram: '8GB' } }, ACTOR);
    await svc.update(pc.id, { categoryId: null }, ACTOR);
    const row = await svc.detail(pc.id);
    assert.ok(!row.specs || !('connection' in (row.specs as any)), 'fields of the old category must not linger');
  });

  await test('setCategorySpecFields derives keys, keeps given ones, audits', async () => {
    const { svc, env } = makeSvc();
    const row = await svc.setCategorySpecFields('cat-1', [
      { label: 'Connection type', type: 'select', options: ['USB', 'Network (LAN)'] },
      { key: 'Paper size', label: 'Paper size', type: 'text' },
    ], ACTOR);
    assert.deepStrictEqual(row.specFields[0], {
      key: 'connection_type', label: 'Connection type', type: 'select', options: ['USB', 'Network (LAN)'],
    });
    assert.strictEqual(row.specFields[1].key, 'paper_size', 'an existing key survives a label change');
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_CATEGORY_SPECS_UPDATED');
  });

  await test('setCategorySpecFields refuses a bad type, a select without options and a blank label', async () => {
    const { svc } = makeSvc();
    await assert.rejects(() => svc.setCategorySpecFields('cat-1', [{ label: 'X', type: 'radio' }], ACTOR), /Unknown field type/);
    await assert.rejects(() => svc.setCategorySpecFields('cat-1', [{ label: 'X', type: 'select', options: [] }], ACTOR), /at least one option/);
    await assert.rejects(() => svc.setCategorySpecFields('cat-1', [{ label: '  ' }], ACTOR), /needs a label/);
    await assert.rejects(() => svc.setCategorySpecFields('nope', [], ACTOR), /not found/);
  });

  await test('CSV carries the specifications with their labels', async () => {
    const { svc } = makeSvc();
    await svc.create({ name: 'Printer X', categoryId: 'cat-1', specs: { connection: 'Wi-Fi', ram: '16GB' }, purchaseCost: 1000, residualValue: 200, condition: 'USED', invoiceRef: 'INV-9', departmentId: 'dept-1', ownershipType: 'LEASED', disposalDate: '2026-12-01', disposalMethod: 'SOLD', disposalProceeds: 500 }, ACTOR);
    const csv = await svc.csv();
    const [head, row] = csv.split('\n');
    assert.ok(head.includes('Specifications'), 'the sheet has a specifications column');
    assert.ok(row.includes('Connection: Wi-Fi') && row.includes('RAM: 16GB'), `labels must be readable, got ${row}`);
    assert.ok(head.includes('Condition') && head.includes('Invoice / PO ref') && head.includes('Residual value'), 'new asset fields are exported');
    assert.ok(head.includes('Department') && head.includes('Ownership type') && head.includes('Disposal date') && head.includes('Disposal method') && head.includes('Disposal proceeds'), 'department/ownership/disposal fields are exported');
    assert.ok(row.includes('USED') && row.includes('INV-9') && row.includes('200.00'), `new fields must be in the row, got ${row}`);
    assert.ok(row.includes('Administration Department') && row.includes('LEASED') && row.includes('2026-12-01') && row.includes('SOLD') && row.includes('500.00'), `department/ownership/disposal values must be in the row, got ${row}`);
  });

  await test('DTO: SetupNameDto accepts {name} and rejects empty / extra props', async () => {
    const { validate } = require('class-validator');
    const { plainToInstance } = require('class-transformer');
    const { SetupNameDto } = require('../src/assets/assets.controller');
    // main.ts runs ValidationPipe({ whitelist, forbidNonWhitelisted }) — a body
    // the form posts that the DTO does not whitelist would 400 every save
    const opts = { whitelist: true, forbidNonWhitelisted: true };
    assert.strictEqual((await validate(plainToInstance(SetupNameDto, { name: 'Printer' }), opts)).length, 0);
    assert.ok((await validate(plainToInstance(SetupNameDto, { name: '' }), opts)).length > 0, 'blank rejected');
    assert.ok((await validate(plainToInstance(SetupNameDto, { name: 'X', extra: 1 }), opts)).length > 0, 'extra prop rejected');
  });

  await test('asset photo: bytes are sniffed, the old file is deleted on replace, nothing leaks', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-asset-photo-'));
    const prevRoot = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = root; // the service reads this when constructed
    try {
      const { svc, env } = makeSvc();
      const asset = await svc.create({ name: 'Printer P' }, ACTOR);
      const upload = (buffer: Buffer, over: any = {}) =>
        ({ buffer, size: buffer.length, mimetype: 'image/png', originalname: 'x.png', ...over }) as any;

      // 1. an HTML document wearing the name "x.png" never reaches the disk
      await assert.rejects(
        () => svc.setPhoto(asset.id, upload(Buffer.from('<html>alert(1)</html>')), ACTOR),
        /Only JPEG, PNG or WebP/,
      );
      assert.strictEqual(fs.existsSync(path.join(root, 'asset-photos')), false, 'nothing written on a rejected upload');

      // 2. the size cap is enforced server-side
      const pngHead = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await assert.rejects(
        () => svc.setPhoto(asset.id, upload(pngHead, { size: 6 * 1024 * 1024 }), ACTOR),
        /too large/i,
      );

      // 3. a real PNG is stored under a uuid, extension taken from the BYTES (not "evil.php")
      const png = Buffer.concat([pngHead, Buffer.alloc(64)]);
      const saved = await svc.setPhoto(asset.id, upload(png, { originalname: 'evil.php' }), ACTOR);
      assert.strictEqual(saved.photo.mimeType, 'image/png');
      const dir = path.join(root, 'asset-photos');
      const firstFiles = fs.readdirSync(dir);
      assert.strictEqual(firstFiles.length, 1);
      assert.ok(/^[0-9a-f-]{36}\.png$/.test(firstFiles[0]), `uuid + sniffed extension, got ${firstFiles[0]}`);

      // 4. replacing swaps the file (no orphan); the detail exposes metadata only
      const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
      await svc.setPhoto(asset.id, upload(jpg, { mimetype: 'image/jpeg', originalname: 'a.jpg' }), ACTOR);
      const afterReplace = fs.readdirSync(dir);
      assert.strictEqual(afterReplace.length, 1, 'the replaced picture is deleted');
      assert.ok(afterReplace[0].endsWith('.jpg'));
      const detail = await svc.detail(asset.id);
      assert.ok(detail.photo && detail.photo.mimeType === 'image/jpeg', 'detail carries the photo metadata');
      assert.ok(!('photoStoredName' in detail), 'the on-disk file name never leaves the API');

      // 5. a tampered row can never point outside the photo directory
      await env.prisma.asset.update({ where: { id: asset.id }, data: { photoStoredName: '../../etc/passwd' } });
      await assert.rejects(() => svc.photoFile(asset.id), /No photo/);
      await env.prisma.asset.update({ where: { id: asset.id }, data: { photoStoredName: afterReplace[0] } });

      // 6. remove deletes the pointer AND the file
      await svc.removePhoto(asset.id, ACTOR);
      assert.strictEqual(fs.readdirSync(dir).length, 0, 'remove deletes the file');
      await assert.rejects(() => svc.photoFile(asset.id), /no photo/i);
    } finally {
      if (prevRoot === undefined) delete process.env.UPLOAD_PATH;
      else process.env.UPLOAD_PATH = prevRoot;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  await test('NumberingService.next(…, 2): two-digit year, same monthly counter key', async () => {
  await test('asset photo: EXIF/GPS is stripped, pixels and headers survive', async () => {
    const { stripPhotoMetadata } = require('../src/assets/photo-metadata');
    const seg = (marker: number, payload: Buffer) => {
      const head = Buffer.alloc(4);
      head[0] = 0xff; head[1] = marker; head.writeUInt16BE(payload.length + 2, 2);
      return Buffer.concat([head, payload]);
    };
    const jpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      seg(0xe1, Buffer.from('Exif\0\0GPS 16.8,96.1', 'latin1')),
      seg(0xe0, Buffer.from('JFIF\0', 'latin1')),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 1, 2, 3, 4, 5, 6]),
    ]);
    const outJpeg = stripPhotoMetadata(jpeg, 'image/jpeg');
    assert.ok(!outJpeg.includes(Buffer.from('Exif')), 'no EXIF marker survives');
    assert.ok(outJpeg.includes(Buffer.from('JFIF')), 'APP0 is kept (needed to decode)');
    assert.strictEqual(outJpeg.length, jpeg.length - seg(0xe1, Buffer.from('Exif\0\0GPS 16.8,96.1', 'latin1')).length, 'exactly the EXIF segment is removed');
    assert.ok(outJpeg.includes(Buffer.from([0xff, 0xda])), 'the scan survives');

    const chunk = (type: string, data: Buffer) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
      return Buffer.concat([head, data, Buffer.alloc(4)]);
    };
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', Buffer.alloc(13)),
      chunk('tEXt', Buffer.from('Author\0someone', 'latin1')),
      chunk('eXIf', Buffer.from('MM\0*', 'latin1')),
      chunk('IDAT', Buffer.alloc(8)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const outPng = stripPhotoMetadata(png, 'image/png');
    assert.ok(!outPng.includes(Buffer.from('tEXt')) && !outPng.includes(Buffer.from('eXIf')), 'text + EXIF chunks gone');
    assert.ok(outPng.includes(Buffer.from('IHDR')) && outPng.includes(Buffer.from('IDAT')), 'pixels kept');

    const riffChunk = (type: string, data: Buffer) => {
      const head = Buffer.alloc(8);
      head.write(type, 0, 'latin1'); head.writeUInt32LE(data.length, 4);
      return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
    };
    const exif = riffChunk('EXIF', Buffer.from('GPS 16.8,96.1', 'latin1'));
    const body = Buffer.concat([riffChunk('VP8X', Buffer.from([0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0])), exif]);
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'latin1'); riff.writeUInt32LE(4 + body.length, 4); riff.write('WEBP', 8, 'latin1');
    const webp = Buffer.concat([riff, body]);
    const outWebp = stripPhotoMetadata(webp, 'image/webp');
    assert.ok(!outWebp.includes(Buffer.from('EXIF')), 'the EXIF chunk is gone');
    assert.strictEqual(outWebp.readUInt32LE(4), outWebp.length - 8, 'RIFF size stays consistent');
    assert.strictEqual(outWebp[20] & 0x0c, 0, 'VP8X no longer announces EXIF/XMP');

    const gifSub = (data: Buffer) => Buffer.concat([Buffer.from([data.length]), data]);
    const gifApp = (id: string, data: Buffer) =>
      Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from(id, 'ascii'), gifSub(data), Buffer.from([0])]);
    const gifComment = Buffer.concat([
      Buffer.from([0x21, 0xfe]),
      gifSub(Buffer.from('Comment GPS 16.8,96.1', 'latin1')),
      Buffer.from([0]),
    ]);
    const gifImage = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0]);
    const gif = Buffer.concat([
      Buffer.from('GIF89a', 'ascii'),
      Buffer.from([1, 0, 1, 0, 0x80, 0, 0]),
      Buffer.alloc(6, 0x11),
      gifComment,
      gifApp('XMP DataXMP', Buffer.from('GPS 16.8,96.1', 'latin1')),
      gifApp('NETSCAPE2.0', Buffer.from([1, 0, 0])),
      Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00]),
      gifImage,
      Buffer.from([0x3b]),
    ]);
    const outGif = stripPhotoMetadata(gif, 'image/gif');
    assert.ok(!outGif.includes(Buffer.from('Comment GPS')) && !outGif.includes(Buffer.from('XMP DataXMP')), 'GIF comments and XMP gone');
    assert.ok(outGif.includes(Buffer.from('NETSCAPE2.0')), 'animation loop extension stays');
    assert.ok(outGif.includes(Buffer.from([0x21, 0xf9])), 'graphic control extension stays');
    assert.ok(outGif.includes(gifImage), 'image descriptor and pixel data stay');
    assert.strictEqual(outGif[outGif.length - 1], 0x3b, 'trailer stays');
    assert.ok(outGif.length < gif.length, 'GIF metadata segments removed');
  });

    const { NumberingService } = require('../src/numbering/numbering.service');
    const keys: string[] = [];
    let counter = 0;
    const prisma: any = {
      $transaction: async (fn: any) =>
        fn({
          $queryRaw: async (strings: any, ...values: any[]) => {
            keys.push(values[0]);
            return [{ counter: ++counter }];
          },
        }),
    };
    const svc = new NumberingService(prisma);
    const when = new Date('2026-10-20T05:00:00Z');
    assert.strictEqual(await svc.next('AST', when, 2), 'AST-2610-0001');
    assert.strictEqual(await svc.next('AST', when, 2), 'AST-2610-0002');
    assert.strictEqual(await svc.next('AST', when), 'AST-202610-0003', 'other documents keep the four-digit year');
    assert.deepStrictEqual(keys, ['AST-202610', 'AST-202610', 'AST-202610'], 'one monthly counter for old and new styles');
  });

  console.log('\n== test 21: serial duplicate under concurrent creates ==');

  await test('serial race: a P2002 on the serial index becomes the same 409 as the up-front check', async () => {
    const { PrismaClientKnownRequestError } = require('@prisma/client');
    const { svc, env } = makeSvc();
    const first = await svc.create({ name: 'Laptop A', serialNumber: 'RACE-SER-1' }, ACTOR);
    assert.strictEqual(first.serialNumberNormalized, 'RACE-SER-1', 'create writes the normalized key');
    assert.strictEqual(first.serialNumber, 'RACE-SER-1');

    // Two requests pass the up-front check before either row lands.
    // Model the database losing the race: the second insert hits the unique
    // index (P2002 on assets_serial_key_idx). The service must answer with
    // the same 409 the up-front check throws — not a raw 500.
    const orig = env.prisma.asset.create;
    env.prisma.asset.create = async () => {
      throw new PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['assets_serial_key_idx'] },
      });
    };
    let err: any = null;
    try {
      await svc.create({ name: 'Laptop B', serialNumber: 'race-ser-1' }, ACTOR);
    } catch (e) { err = e; }
    assert.ok(err, 'the losing create must fail');
    assert.strictEqual(err.getStatus?.() ?? 409, 409, 'loser gets Conflict (409)');
    assert.match(String(err.message), /already exists/, 'same wording as the up-front check');
    env.prisma.asset.create = orig;

    // An unrelated P2002 (e.g. assetCode) must NOT be masked as a serial error.
    env.prisma.asset.create = async () => {
      throw new PrismaClientKnownRequestError('assetCode unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['assetCode'] },
      });
    };
    await assert.rejects(
      () => svc.create({ name: 'Laptop C', serialNumber: 'OTHER-SER-9' }, ACTOR),
      (e: any) => e instanceof PrismaClientKnownRequestError,
      'a non-serial P2002 rethrows untouched',
    );
    env.prisma.asset.create = orig;

    // update() writes the same normalized key.
    const upd = await svc.update(first.id, { serialNumber: ' race-ser-2 ' }, ACTOR);
    assert.strictEqual(upd.serialNumberNormalized, 'RACE-SER-2');
    assert.strictEqual(upd.serialNumber, 'race-ser-2');
  });

  console.log('\n== Phase 4: status transitions + LOST ==');

  await test('every status change writes its movement; LOST and DISPOSED have one legal exit', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({ name: 'Status walk' }, ACTOR);
    await svc.update(a.id, { status: 'IN_STORAGE' }, ACTOR);
    await svc.update(a.id, { status: 'ACTIVE' }, ACTOR);
    await svc.update(a.id, { status: 'MAINTENANCE' }, ACTOR);
    await svc.update(a.id, { status: 'ACTIVE' }, ACTOR);
    await svc.update(a.id, { status: 'LOST' }, ACTOR);
    // same status is a no-op (no extra movement)
    await svc.update(a.id, { status: 'LOST', name: 'Status walk 2' }, ACTOR);
    await svc.update(a.id, { status: 'ACTIVE' }, ACTOR);
    assert.deepStrictEqual(
      env.movements.map((m) => m.type),
      ['REGISTER', 'STORE', 'UNSTORE', 'MAINTENANCE', 'RESTORE', 'LOST', 'FOUND'],
    );
    // LOST can only be FOUND (ACTIVE) and cannot move
    await svc.update(a.id, { status: 'LOST' }, ACTOR);
    await assert.rejects(
      () => svc.update(a.id, { status: 'DISPOSED', disposalNote: 'x' }, ACTOR),
      /LOST asset can only be marked FOUND/,
    );
    await assert.rejects(() => svc.transfer(a.id, { toLocationId: 'loc-1' }, ACTOR), /lost asset cannot be transferred/);
    await svc.update(a.id, { status: 'ACTIVE' }, ACTOR);
    // DISPOSED can only be RESTORED (ACTIVE)
    await svc.update(a.id, { status: 'DISPOSED', disposalNote: 'Retired' }, ACTOR);
    await assert.rejects(
      () => svc.update(a.id, { status: 'MAINTENANCE' }, ACTOR),
      /DISPOSED asset can only be RESTORED to ACTIVE/,
    );
    await assert.rejects(
      () => svc.update(a.id, { status: 'LOST' }, ACTOR),
      /DISPOSED asset can only be RESTORED to ACTIVE/,
    );
    await svc.update(a.id, { status: 'ACTIVE' }, ACTOR);
    // in-place edits on an IN_USE component row keep working (status unchanged is allowed)
    const part = await svc.create({ name: 'Cartridge' }, ACTOR);
    env.assets.get(part.id).status = 'IN_USE';
    const renamed = await svc.update(part.id, { name: 'Cartridge v2', status: 'IN_USE' }, ACTOR);
    assert.strictEqual(renamed.name, 'Cartridge v2');
  });

  console.log('\n== Phase 4: disposal evidence (P4/P5) ==');

  await test('dispose needs a note; Desktop/Laptop/Server also need a wipe date', async () => {
    const { svc, env } = makeSvc();
    const pc = await svc.create({ name: 'Desktop PC', categoryId: 'cat-desktop' }, ACTOR);
    await assert.rejects(() => svc.update(pc.id, { status: 'DISPOSED' }, ACTOR), /Disposal note is required/);
    await assert.rejects(
      () => svc.update(pc.id, { status: 'DISPOSED', disposalNote: 'Dead board' }, ACTOR),
      /wipedAt.*Desktop/,
    );
    assert.strictEqual(env.assets.get(pc.id).status, 'ACTIVE', 'refused disposal changes nothing');
    const done = await svc.update(pc.id, { status: 'DISPOSED', disposalNote: 'Dead board', wipedAt: '2026-12-17' }, ACTOR);
    assert.strictEqual(done.status, 'DISPOSED');
    assert.strictEqual(done.disposalNote, 'Dead board');
    assert.strictEqual(new Date(done.wipedAt).toISOString().slice(0, 10), '2026-12-17');
    const disp = env.movements.find((m) => m.type === 'DISPOSE');
    assert.ok(disp && disp.note.includes('Dead board'), 'DISPOSE movement carries the disposal note');
  });

  await test('clearing the category in the same edit cannot skip the Desktop wipe rule', async () => {
    const { svc } = makeSvc();
    const pc = await svc.create({ name: 'Desktop PC 2', categoryId: 'cat-desktop' }, ACTOR);
    await assert.rejects(
      () => svc.update(pc.id, { status: 'DISPOSED', disposalNote: 'x', categoryId: null }, ACTOR),
      /wipedAt.*Desktop/,
    );
    await assert.rejects(
      () => svc.update(pc.id, { status: 'DISPOSED', wipedAt: '2026-12-17', categoryId: null }, ACTOR),
      /Disposal note is required/,
    );
  });

  await test('non-IT categories dispose with a note and no wipe date; invalid wipe date refused', async () => {
    const { svc } = makeSvc();
    const chair = await svc.create({ name: 'Chair', categoryId: 'cat-2' }, ACTOR);
    const done = await svc.update(chair.id, { status: 'DISPOSED', disposalNote: 'Broken leg' }, ACTOR);
    assert.strictEqual(done.status, 'DISPOSED');
    const pc = await svc.create({ name: 'PC', categoryId: 'cat-desktop' }, ACTOR);
    await assert.rejects(
      () => svc.update(pc.id, { status: 'DISPOSED', disposalNote: 'x', wipedAt: 'not-a-date' }, ACTOR),
      /Invalid data wipe date/,
    );
  });

  console.log('\n== Phase 4: stock-take verification (P7) ==');

  await test('verify sets lastVerifiedAt, writes AUDIT movement + ASSET_VERIFIED audit', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({ name: 'Laptop' }, ACTOR);
    const v = await svc.verify(a.id, { note: 'Q4 stock-take' }, ACTOR);
    assert.ok(v.lastVerifiedAt, 'lastVerifiedAt set');
    const auditMove = env.movements.at(-1);
    assert.strictEqual(auditMove.type, 'AUDIT');
    assert.strictEqual(auditMove.note, 'Q4 stock-take');
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_VERIFIED');
    assert.strictEqual(env.audits.at(-1).recordId, a.id);
  });

  await test('verify refuses DISPOSED and LOST assets; unknown id is 404', async () => {
    const { svc } = makeSvc();
    const lost = await svc.create({ name: 'Lost one' }, ACTOR);
    await svc.update(lost.id, { status: 'LOST' }, ACTOR);
    await assert.rejects(() => svc.verify(lost.id, {}, ACTOR), /LOST asset cannot be verified/);
    const disposed = await svc.create({ name: 'Gone' }, ACTOR);
    await svc.update(disposed.id, { status: 'DISPOSED', disposalNote: 'Scrap' }, ACTOR);
    await assert.rejects(() => svc.verify(disposed.id, {}, ACTOR), /DISPOSED asset cannot be verified/);
    await assert.rejects(() => svc.verify('missing-id', {}, ACTOR), /Asset not found/);
  });

  console.log('\n== Phase 4: custodian validation (P12) ==');

  await test('create/update/transfer accept master-list custodians (case-insensitive) and refuse unknown ones', async () => {
    const { svc } = makeSvc();
    await assert.rejects(() => svc.create({ name: 'X', custodian: 'Nobody' }, ACTOR), /Unknown custodian "Nobody"/);
    const a = await svc.create({ name: 'PC', custodian: '  u aung  ' }, ACTOR);
    assert.strictEqual(a.custodian, 'U Aung', 'master spelling is stored');
    const blank = await svc.create({ name: 'Blank custodian' }, ACTOR);
    assert.ok(blank.custodian == null, 'blank custodian is allowed');
    await assert.rejects(() => svc.update(a.id, { custodian: 'Nobody' }, ACTOR), /Unknown custodian "Nobody"/);
    const moved = await svc.transfer(a.id, { toLocationId: 'loc-1', custodian: 'u kyaw' }, ACTOR);
    assert.strictEqual(moved.custodian, 'U Kyaw');
    await assert.rejects(
      () => svc.transfer(a.id, { toLocationId: 'loc-1', custodian: 'Nobody' }, ACTOR),
      /Unknown custodian "Nobody"/,
    );
    const cleared = await svc.update(a.id, { custodian: null }, ACTOR);
    assert.strictEqual(cleared.custodian, null, 'custodian can be cleared');
  });

  await test('active AMS employee fullName is accepted as custodian; disabled accounts are refused', async () => {
    const { svc } = makeSvc();
    const a = await svc.create({ name: 'PC Emp', custodian: '  aung aung  ' }, ACTOR);
    assert.strictEqual(a.custodian, 'Aung Aung', 'employee fullName spelling is stored');
    assert.strictEqual(a.custodianUserId, 'user-1', 'employee account id is linked');
    const explicit = await svc.create({ name: 'PC Emp 2', custodian: 'kyaw kyaw', custodianUserId: 'user-2' }, ACTOR);
    assert.strictEqual(explicit.custodian, 'Kyaw Kyaw');
    assert.strictEqual(explicit.custodianUserId, 'user-2', 'picker user id is kept');
    await assert.rejects(
      () => svc.create({ name: 'Bad Emp', custodian: 'Aung Aung', custodianUserId: 'user-3' }, ACTOR),
      /Unknown custodian account/,
      'disabled account id is refused',
    );
    const moved = await svc.transfer(a.id, { toLocationId: 'loc-1', custodian: 'KYAW KYAW' }, ACTOR);
    assert.strictEqual(moved.custodian, 'Kyaw Kyaw', 'transfer accepts an employee account');
    const updated = await svc.update(a.id, { custodian: 'kyaw kyaw' }, ACTOR);
    assert.strictEqual(updated.custodian, 'Kyaw Kyaw', 'update accepts an employee account');
    const bulk = await svc.bulkAssign({ assetIds: [a.id], custodian: 'aung aung' }, ACTOR);
    assert.strictEqual(bulk.updated, 1);
    await assert.rejects(
      () => svc.create({ name: 'Y', custodian: 'Disabled User' }, ACTOR),
      /Unknown custodian "Disabled User"/,
      'disabled account is not accepted',
    );
  });

  await test('active departments are accepted as custodians; inactive/unknown ones are refused', async () => {
    const { svc, env } = makeSvc();
    const deps = await svc.listCustodianDepartments();
    assert.deepStrictEqual(deps.map((d: any) => d.name), ['Administration Department', 'Finance'], 'only active departments are listed');
    const a = await svc.create({ name: 'Meeting Room TV', custodian: '  administration department  ' }, ACTOR);
    assert.strictEqual(a.custodian, 'Administration Department', 'department spelling is stored');
    assert.ok(a.custodianUserId == null, 'department has no employee account link');
    const moved = await svc.transfer(a.id, { toLocationId: 'loc-1', custodian: 'finance' }, ACTOR);
    assert.strictEqual(moved.custodian, 'Finance');
    assert.ok(moved.custodianUserId == null, 'transfer stores no account link for a department');
    const updated = await svc.update(a.id, { custodian: 'Administration Department' }, ACTOR);
    assert.strictEqual(updated.custodian, 'Administration Department');
    assert.strictEqual(env.assets.get(a.id).custodianUserId ?? null, null);
    const bulk = await svc.bulkAssign({ assetIds: [a.id], custodian: 'finance' }, ACTOR);
    assert.strictEqual(bulk.updated, 1);
    assert.strictEqual(env.assets.get(a.id).custodian, 'Finance');
    await assert.rejects(
      () => svc.create({ name: 'Old Dept TV', custodian: 'Old Department' }, ACTOR),
      /Unknown custodian "Old Department"/,
      'inactive department is refused',
    );
  });

  await test('two active users with the same full name keep the picked account id', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({ name: 'Dup PC 1', custodian: 'Aung Aung', custodianUserId: 'user-4' }, ACTOR);
    assert.strictEqual(a.custodian, 'Aung Aung');
    assert.strictEqual(a.custodianUserId, 'user-4', 'second same-name account id is stored');
    const b = await svc.create({ name: 'Dup PC 2', custodian: 'Aung Aung', custodianUserId: 'user-1' }, ACTOR);
    assert.strictEqual(b.custodianUserId, 'user-1', 'first same-name account id is stored');
    const moved = await svc.transfer(a.id, { toLocationId: 'loc-1', custodian: 'Aung Aung', custodianUserId: 'user-1' }, ACTOR);
    assert.strictEqual(moved.custodianUserId, 'user-1', 'transfer stores the picked account id');
    const updated = await svc.update(b.id, { custodian: 'Aung Aung', custodianUserId: 'user-4' }, ACTOR);
    assert.strictEqual(updated.custodianUserId, 'user-4', 'update stores the picked account id');
    const bulk = await svc.bulkAssign({ assetIds: [a.id], custodian: 'Aung Aung', custodianUserId: 'user-4' }, ACTOR);
    assert.strictEqual(bulk.updated, 1);
    assert.strictEqual(env.assets.get(a.id).custodianUserId, 'user-4', 'bulk assign stores the picked account id');
  });

  await test('condition, invoice ref, residual value and disposal approver are saved and validated', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({
      name: 'Field PC', purchaseCost: 1000, condition: 'used', invoiceRef: ' INV-77 ', residualValue: 200,
    }, ACTOR);
    assert.strictEqual(a.condition, 'USED');
    assert.strictEqual(a.invoiceRef, 'INV-77');
    assert.strictEqual(a.residualValue, 200);
    await assert.rejects(() => svc.create({ name: 'Bad cond', condition: 'BROKEN' }, ACTOR), /Condition must be one of/);
    await assert.rejects(
      () => svc.create({ name: 'High residual', purchaseCost: 100, residualValue: 150 }, ACTOR),
      /Residual value cannot exceed purchase cost/,
    );
    const updated = await svc.update(a.id, { condition: 'REFURBISHED', invoiceRef: null, residualValue: 150 }, ACTOR);
    assert.strictEqual(updated.condition, 'REFURBISHED');
    assert.strictEqual(updated.invoiceRef, null);
    assert.strictEqual(updated.residualValue, 150);
    await assert.rejects(() => svc.update(a.id, { residualValue: 2000 }, ACTOR), /Residual value cannot exceed purchase cost/);
    await svc.update(a.id, { status: 'DISPOSED', disposalNote: 'Dead', disposalApprovedBy: ' IT Manager ' }, ACTOR);
    assert.strictEqual(env.assets.get(a.id).disposalApprovedBy, 'IT Manager');
  });

  await test('department, ownership type and disposal fields are saved and validated', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({
      name: 'Owned PC', departmentId: 'dept-1', ownershipType: 'leased', disposalDate: '2026-12-01', disposalMethod: 'sold', disposalProceeds: 500,
    }, ACTOR);
    assert.strictEqual(a.departmentId, 'dept-1');
    assert.strictEqual(a.ownershipType, 'LEASED');
    assert.strictEqual(a.disposalMethod, 'SOLD');
    assert.strictEqual(a.disposalProceeds, 500);
    assert.ok(a.disposalDate && new Date(a.disposalDate).toISOString().startsWith('2026-12-01'));
    const updated = await svc.update(a.id, { departmentId: 'dept-2', ownershipType: 'OWNED', disposalMethod: null, disposalProceeds: null, disposalDate: null }, ACTOR);
    assert.strictEqual(updated.departmentId, 'dept-2');
    assert.strictEqual(updated.ownershipType, 'OWNED');
    assert.strictEqual(updated.disposalMethod, null);
    assert.strictEqual(updated.disposalProceeds, null);
    assert.strictEqual(updated.disposalDate, null);
    assert.strictEqual(env.assets.get(a.id).departmentId, 'dept-2');
    await assert.rejects(() => svc.create({ name: 'Bad dept', departmentId: 'nope' }, ACTOR), /Unknown department/);
    await assert.rejects(() => svc.create({ name: 'Bad own', ownershipType: 'STOLEN' }, ACTOR), /Ownership type must be one of/);
    await assert.rejects(() => svc.create({ name: 'Bad method', disposalMethod: 'BURNED' }, ACTOR), /Disposal method must be one of/);
    await assert.rejects(() => svc.create({ name: 'Bad proceeds', disposalProceeds: -1 }, ACTOR), /Disposal proceeds must be non-negative/);
  });

  await test('legacy custodian not in the master list stays saveable when unchanged', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({ name: 'Legacy PC' }, ACTOR);
    env.assets.get(a.id).custodian = 'Old Department';
    const saved = await svc.update(a.id, { custodian: 'Old Department', name: 'Legacy PC 2' }, ACTOR);
    assert.strictEqual(saved.custodian, 'Old Department');
    const savedWithNullId = await svc.update(a.id, { custodian: 'Old Department', custodianUserId: null, name: 'Legacy PC 3' }, ACTOR);
    assert.strictEqual(savedWithNullId.custodian, 'Old Department', 'frontend edit sends custodianUserId null');
    await assert.rejects(() => svc.update(a.id, { custodian: 'New Unknown' }, ACTOR), /Unknown custodian/);
  });

  await test('CSV import dry-run flags an unknown custodian and accepts master list + active employees', async () => {
    const { svc } = makeSvc();
    const csv = [
      'name,category,location,custodian',
      'CSV Bad,IT Equipment,Head Office,Nobody',
      'CSV Good,IT Equipment,Head Office,u aung',
      'CSV Employee,IT Equipment,Head Office,kyaw kyaw',
      'CSV Department,IT Equipment,Head Office,administration department',
    ].join('\n');
    const res = await svc.importCsv({ buffer: Buffer.from(csv), originalname: 'test.csv' }, { dryRun: true }, ACTOR);
    assert.strictEqual(res.total, 4);
    assert.strictEqual(res.valid, 3);
    assert.strictEqual(res.failed, 1);
    assert.ok(res.errors.some((e) => e.row === 2 && e.column === 'custodian' && /Unknown custodian/.test(e.message)));
    assert.strictEqual(res.imported, 0, 'dry-run writes nothing');
  });

  await test('CSV import accepts department and ownership type', async () => {
    const { svc } = makeSvc();
    const csv = [
      'name,department,ownershiptype',
      'CSV Dept PC,administration department,leased',
      'CSV Bad Dept,Nope,owned',
    ].join('\n');
    const res = await svc.importCsv({ buffer: Buffer.from(csv), originalname: 'test.csv' }, { dryRun: true }, ACTOR);
    assert.strictEqual(res.total, 2);
    assert.strictEqual(res.valid, 1);
    assert.strictEqual(res.failed, 1);
    assert.ok(res.errors.some((e) => e.row === 3 && e.column === 'department' && /Unknown department/.test(e.message)));
  });

  console.log('\n== Phase 4: bulk assign (§11.1) ==');

  await test('bulk assign moves custodian/location per asset with TRANSFER movement + audit', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({ name: 'PC A', locationId: 'loc-1' }, ACTOR);
    const b = await svc.create({ name: 'PC B' }, ACTOR);
    const res = await svc.bulkAssign(
      { assetIds: [a.id, b.id], custodian: 'u aung', locationId: 'loc-1', note: 'Handover' },
      ACTOR,
    );
    assert.strictEqual(res.updated, 2);
    assert.deepStrictEqual(res.assetIds, [a.id, b.id]);
    for (const id of [a.id, b.id]) {
      const row = env.assets.get(id);
      assert.strictEqual(row.custodian, 'U Aung');
      assert.strictEqual(row.locationId, 'loc-1');
    }
    const transfers = env.movements.filter((m) => m.type === 'TRANSFER' && m.note === 'Handover');
    assert.strictEqual(transfers.length, 2, 'one TRANSFER per asset');
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_BULK_ASSIGNED');
    assert.strictEqual(env.audits.at(-1).newValue.count, 2);
  });

  await test('bulk assign refuses unknown custodian, missing asset, DISPOSED/LOST and empty targets', async () => {
    const { svc, env } = makeSvc();
    const a = await svc.create({ name: 'PC A' }, ACTOR);
    const b = await svc.create({ name: 'PC B' }, ACTOR);
    const c = await svc.create({ name: 'PC C' }, ACTOR);
    await assert.rejects(() => svc.bulkAssign({ assetIds: [], custodian: 'U Aung' }, ACTOR), /Pick at least one asset/);
    await assert.rejects(() => svc.bulkAssign({ assetIds: [a.id] }, ACTOR), /Pick a custodian or a location/);
    await assert.rejects(() => svc.bulkAssign({ assetIds: [a.id], custodian: 'Nobody' }, ACTOR), /Unknown custodian "Nobody"/);
    await assert.rejects(() => svc.bulkAssign({ assetIds: [a.id, 'missing'], custodian: 'U Aung' }, ACTOR), /not found/);
    await svc.update(b.id, { status: 'LOST' }, ACTOR);
    await svc.update(c.id, { status: 'DISPOSED', disposalNote: 'Scrap' }, ACTOR);
    await assert.rejects(
      () => svc.bulkAssign({ assetIds: [a.id, b.id], custodian: 'U Aung' }, ACTOR),
      /Cannot assign .*LOST/,
    );
    await assert.rejects(
      () => svc.bulkAssign({ assetIds: [a.id, c.id], custodian: 'U Aung' }, ACTOR),
      /Cannot assign .*DISPOSED/,
    );
    // all-or-nothing: refused batches wrote nothing
    assert.strictEqual(env.assets.get(a.id).custodian ?? null, null, 'first asset untouched after refused batch');
    assert.strictEqual(env.movements.filter((m) => m.type === 'TRANSFER').length, 0);
  });

  await test('bulk assign dedupes repeated ids and requires a valid location', async () => {
    const { svc } = makeSvc();
    const a = await svc.create({ name: 'PC A' }, ACTOR);
    const res = await svc.bulkAssign({ assetIds: [a.id, a.id], locationId: 'loc-1' }, ACTOR);
    assert.strictEqual(res.updated, 1);
    await assert.rejects(
      () => svc.bulkAssign({ assetIds: [a.id], locationId: 'loc-missing' }, ACTOR),
      /Unknown location/,
    );
  });

  await test('P9 bulk assign: includeAccessories moves attached peripherals once and dedupes selected peripherals', async () => {
    const { svc, env } = makeSvc();
    const desktop = await svc.create({ name: 'DTP Set', locationId: 'loc-1' }, ACTOR);
    const monitor = await svc.create({ name: 'Monitor', locationId: 'loc-1' }, ACTOR);
    const mouse = await svc.create({ name: 'Mouse', locationId: 'loc-1' }, ACTOR);
    await svc.attachAccessory(desktop.id, { accessoryAssetId: monitor.id }, ACTOR);
    await svc.attachAccessory(desktop.id, { accessoryAssetId: mouse.id }, ACTOR);
    // selecting desktop + monitor must still move each once (mouse added automatically)
    const res = await svc.bulkAssign(
      { assetIds: [desktop.id, monitor.id], custodian: 'U Aung', locationId: 'loc-1', note: 'Set handover', includeAccessories: true },
      ACTOR,
    );
    assert.strictEqual(res.updated, 3);
    assert.deepStrictEqual(res.assetIds, [desktop.id, monitor.id, mouse.id]);
    for (const id of [desktop.id, monitor.id, mouse.id]) {
      assert.strictEqual(env.assets.get(id).custodian, 'U Aung');
      assert.strictEqual(env.assets.get(id).locationId, 'loc-1');
    }
    const moves = env.movements.filter((m) => m.type === 'TRANSFER' && m.note === 'Set handover');
    assert.strictEqual(moves.length, 3, 'one TRANSFER per asset including the attached mouse');
    assert.strictEqual(env.audits.at(-1).action, 'ASSET_BULK_ASSIGNED');
    assert.strictEqual(env.audits.at(-1).newValue.count, 3);
    assert.strictEqual(env.audits.at(-1).newValue.includeAccessories, true);
    // a disposed peripheral blocks the batch before any write
    const desktop2 = await svc.create({ name: 'DTP Set 2', locationId: 'loc-1' }, ACTOR);
    const badMonitor = await svc.create({ name: 'Bad Monitor', locationId: 'loc-1' }, ACTOR);
    await svc.attachAccessory(desktop2.id, { accessoryAssetId: badMonitor.id }, ACTOR);
    await svc.update(badMonitor.id, { status: 'DISPOSED', disposalNote: 'Dead' }, ACTOR);
    const before = env.movements.length;
    await assert.rejects(
      () => svc.bulkAssign({ assetIds: [desktop2.id], custodian: 'U Kyaw', includeAccessories: true }, ACTOR),
      /Cannot transfer attached peripheral/,
    );
    assert.strictEqual(env.assets.get(desktop2.id).custodian ?? null, null, 'parent untouched on refused set batch');
    assert.strictEqual(env.movements.length, before);
  });

  const summary = failures.length ? `\nFAILED (${failures.length}): ${failures.join(' | ')}` : `\n${passed} passed, 0 failed`;
  console.log(summary);
  process.exitCode = failures.length ? 1 : 0;
}

main();
