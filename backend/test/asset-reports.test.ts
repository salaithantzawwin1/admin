/**
 * Phase 5 — IT asset reports + CSV export (ReportsService / AssetReportsController):
 *  - assetList: filters (category/status/location/custodian/search), totals, buckets
 *  - assetsPerPerson: grouping by custodian, DISPOSED excluded, unassigned last
 *  - warrantyExpiry: window months, expired/due-soon/upcoming states
 *  - assetAgeDepreciation: straight-line age/life/annual/accumulated/book value
 *  - stockTakeDiscrepancy: LOST + not verified in period, period option
 *  - disposedRegister: disposed date from DISPOSE movement, note, wipe date
 *  - CSV for every report (header, rows, formula guard, CRLF ending)
 *  - controller: CSV headers/filenames and default/parsed query options
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/asset-reports.test.ts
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

const DAY = 86400000;
const NOW = new Date();

function makeEnv() {
  const assets: any[] = [];
  let seq = 0;

  const prisma: any = {
    asset: {
      findMany: async ({ where, include }: any) => {
        let list = [...assets];
        const w = where ?? {};
        if (w.status) {
          if (typeof w.status === 'string') list = list.filter((a) => a.status === w.status);
          else if (w.status.not) list = list.filter((a) => a.status !== w.status.not);
        }
        if (w.categoryId) list = list.filter((a) => a.categoryId === w.categoryId);
        if (w.locationId) list = list.filter((a) => a.locationId === w.locationId);
        if (w.custodian?.equals) {
          const needle = String(w.custodian.equals).toLowerCase();
          list = list.filter((a) => (a.custodian ?? '').toLowerCase() === needle);
        }
        if (w.warrantyUntil) {
          if (w.warrantyUntil.not === null) list = list.filter((a) => a.warrantyUntil != null);
          if (w.warrantyUntil.lte) list = list.filter((a) => a.warrantyUntil != null && a.warrantyUntil <= w.warrantyUntil.lte);
        }
        if (Array.isArray(w.OR)) {
          list = list.filter((a) => w.OR.some((cond: any) => {
            const key = Object.keys(cond)[0];
            const needle = cond[key]?.contains;
            return needle != null && String(a[key] ?? '').toLowerCase().includes(String(needle).toLowerCase());
          }));
        }
        list.sort((a, b) => String(a.assetCode).localeCompare(String(b.assetCode)));
        return list.map((a) => {
          const row: any = { ...a, category: a.category ?? null, location: a.location ?? null };
          if (include?.movements) {
            const mv = (a.movements ?? []).filter((m: any) => !include.movements.where?.type || m.type === include.movements.where.type);
            mv.sort((x: any, y: any) => y.createdAt - x.createdAt);
            const take = include.movements.take ?? mv.length;
            row.movements = mv.slice(0, take);
          }
          return row;
        });
      },
    },
  };

  const seedAsset = (overrides: any = {}) => {
    seq += 1;
    const row: any = {
      id: overrides.id ?? `ast-${seq}`,
      assetCode: overrides.assetCode ?? `AST-2612-${String(seq).padStart(4, '0')}`,
      name: overrides.name ?? `Asset ${seq}`,
      status: 'ACTIVE',
      categoryId: null,
      locationId: null,
      category: null,
      location: null,
      custodian: null,
      serialNumber: null,
      purchaseDate: null,
      purchaseCost: null,
      warrantyUntil: null,
      usefulLifeYears: null,
      depreciationMethod: null,
      lastVerifiedAt: null,
      disposalNote: null,
      disposalDate: null,
      disposalMethod: null,
      disposalProceeds: null,
      wipedAt: null,
      updatedAt: NOW,
      movements: [],
      ...overrides,
    };
    assets.push(row);
    return row;
  };

  return { prisma, assets, seedAsset };
}

const { ReportsService } = require('../src/reports/reports.service');
const { AssetReportsController } = require('../src/reports/reports.controller');

function makeSvc() {
  const env = makeEnv();
  const svc = new ReportsService(env.prisma, { list: async () => [] });
  return { svc, env };
}

function fakeRes() {
  const res: any = {
    headers: {} as Record<string, string>,
    body: '',
    setHeader(key: string, value: string) { this.headers[key.toLowerCase()] = value; },
    send(body: string) { this.body = body; },
  };
  return res;
}

const TODAY = new Date().toISOString().slice(0, 10);

async function main() {
  console.log('\n== Phase 5: asset list report ==');

  await test('filters by category, status, location, custodian (case-insensitive) and search q', async () => {
    const { svc, env } = makeSvc();
    const desktop = { id: '11111111-1111-4111-8111-111111111111', name: 'Desktop' };
    const laptop = { id: '22222222-2222-4222-8222-222222222222', name: 'Laptop' };
    const hq = { id: '33333333-3333-4333-8333-333333333333', name: 'Head Office' };
    env.seedAsset({ assetCode: 'AST-DTP-0001', name: 'Office PC', status: 'ACTIVE', categoryId: desktop.id, category: desktop, locationId: hq.id, location: hq, custodian: 'U Aung', serialNumber: 'SN-AAA', purchaseCost: 1500000, purchaseDate: NOW });
    env.seedAsset({ assetCode: 'AST-DTP-0002', name: 'Spare PC', status: 'IN_STORAGE', categoryId: desktop.id, category: desktop, purchaseCost: 500000 });
    env.seedAsset({ assetCode: 'AST-LTP-0003', name: 'Field Laptop', status: 'ACTIVE', categoryId: laptop.id, category: laptop, locationId: hq.id, location: hq, custodian: 'U Kyaw', purchaseCost: 2000000 });
    env.seedAsset({ assetCode: 'AST-DTP-0004', name: 'Retired PC', status: 'DISPOSED', categoryId: desktop.id, category: desktop, purchaseCost: 999999 });

    const all = await svc.assetList();
    assert.strictEqual(all.summary.count, 4);
    assert.strictEqual(all.summary.totalPurchaseCost, 4999999);
    assert.deepStrictEqual(all.summary.byStatus.map((b: any) => [b.key, b.count]), [['ACTIVE', 2], ['IN_STORAGE', 1], ['DISPOSED', 1]]);
    assert.deepStrictEqual(all.summary.byCategory.map((b: any) => [b.key, b.count]), [['Desktop', 3], ['Laptop', 1]]);
    assert.deepStrictEqual(all.summary.byLocation.map((b: any) => [b.key, b.count]), [['Head Office', 2], ['Unassigned', 2]]);

    const activeDesktop = await svc.assetList({ categoryId: desktop.id, status: 'ACTIVE' });
    assert.deepStrictEqual(activeDesktop.rows.map((r: any) => r.assetCode), ['AST-DTP-0001']);

    const byCustodian = await svc.assetList({ custodian: 'u aung' });
    assert.deepStrictEqual(byCustodian.rows.map((r: any) => r.assetCode), ['AST-DTP-0001'], 'case-insensitive custodian filter');

    const byLocation = await svc.assetList({ locationId: hq.id });
    assert.strictEqual(byLocation.summary.count, 2);

    const bySearch = await svc.assetList({ q: 'laptop' });
    assert.deepStrictEqual(bySearch.rows.map((r: any) => r.assetCode), ['AST-LTP-0003'], 'matches name');

    const bySerial = await svc.assetList({ q: 'sn-aaa' });
    assert.deepStrictEqual(bySerial.rows.map((r: any) => r.assetCode), ['AST-DTP-0001'], 'matches serial');
  });

  await test('invalid UUID filter is a 400 BadRequest', async () => {
    const { svc } = makeSvc();
    for (const [fn, label] of [
      [() => svc.assetList({ categoryId: 'not-a-uuid' }), 'categoryId'],
      [() => svc.assetList({ locationId: '123' }), 'locationId'],
    ] as const) {
      await assert.rejects(fn, (e: any) => e.getStatus?.() === 400 && new RegExp(`Invalid ${label}`).test(e.message));
    }
  });

  console.log('\n== Phase 5: assets per person ==');

  await test('groups live assets by custodian, excludes DISPOSED, puts unassigned last', async () => {
    const { svc, env } = makeSvc();
    env.seedAsset({ assetCode: 'A-1', custodian: 'U Kyaw', category: { id: 'c', name: 'Desktop' }, purchaseCost: 1000 });
    env.seedAsset({ assetCode: 'A-2', custodian: 'U Kyaw', purchaseCost: 500 });
    env.seedAsset({ assetCode: 'A-3', custodian: 'U Aung', purchaseCost: 2000 });
    env.seedAsset({ assetCode: 'A-4', custodian: null, purchaseCost: 300 });
    env.seedAsset({ assetCode: 'A-5', custodian: 'U Kyaw', status: 'DISPOSED', purchaseCost: 9999 });

    const res = await svc.assetsPerPerson();
    assert.deepStrictEqual(res.rows.map((g: any) => g.custodian), ['U Aung', 'U Kyaw', '(Unassigned)']);
    const kyaw = res.rows.find((g: any) => g.custodian === 'U Kyaw');
    assert.strictEqual(kyaw.count, 2);
    assert.strictEqual(kyaw.totalPurchaseCost, 1500);
    assert.deepStrictEqual(kyaw.assets.map((a: any) => a.assetCode), ['A-1', 'A-2']);
    assert.strictEqual(kyaw.assets[0].category, 'Desktop');
    assert.strictEqual(res.summary.people, 2, 'unassigned is not a person');
    assert.strictEqual(res.summary.assetCount, 4);
    assert.strictEqual(res.summary.totalPurchaseCost, 3800);
  });

  await test('merges legacy custodian spelling differences into one person (case-insensitive)', async () => {
    const { svc, env } = makeSvc();
    env.seedAsset({ assetCode: 'C-1', custodian: 'U Aung', purchaseCost: 1000 });
    env.seedAsset({ assetCode: 'C-2', custodian: 'u aung', purchaseCost: 500 });
    const res = await svc.assetsPerPerson();
    assert.strictEqual(res.rows.length, 1, 'one person, not two');
    assert.strictEqual(res.rows[0].custodian, 'U Aung', 'first spelling becomes the display name');
    assert.strictEqual(res.rows[0].count, 2);
    assert.strictEqual(res.rows[0].totalPurchaseCost, 1500);
    assert.strictEqual(res.summary.people, 1);
  });

  console.log('\n== Phase 5: warranty expiry ==');

  await test('default 3-month window includes expired/due-soon/upcoming, excludes far/disposed/none', async () => {
    const { svc, env } = makeSvc();
    env.seedAsset({ assetCode: 'W-EXP', warrantyUntil: new Date(NOW.getTime() - 5 * DAY) });
    env.seedAsset({ assetCode: 'W-SOON', warrantyUntil: new Date(NOW.getTime() + 10 * DAY) });
    env.seedAsset({ assetCode: 'W-UP', warrantyUntil: new Date(NOW.getTime() + 60 * DAY) });
    env.seedAsset({ assetCode: 'W-FAR', warrantyUntil: new Date(NOW.getTime() + 200 * DAY) });
    env.seedAsset({ assetCode: 'W-DIS', warrantyUntil: new Date(NOW.getTime() + 5 * DAY), status: 'DISPOSED' });
    env.seedAsset({ assetCode: 'W-NONE' });

    const res = await svc.warrantyExpiry();
    assert.deepStrictEqual(res.rows.map((r: any) => r.assetCode), ['W-EXP', 'W-SOON', 'W-UP']);
    assert.deepStrictEqual(res.rows.map((r: any) => r.state), ['EXPIRED', 'DUE_SOON', 'UPCOMING']);
    assert.ok(res.rows[0].daysLeft < 0, 'expired has negative days left');
    assert.ok(res.rows[1].daysLeft > 0 && res.rows[1].daysLeft <= 30);
    assert.deepStrictEqual(res.summary, { windowMonths: 3, count: 3, expired: 1, dueSoon: 1, upcoming: 1 });

    const wider = await svc.warrantyExpiry(12);
    assert.strictEqual(wider.summary.count, 4, '12-month window adds W-FAR');
    assert.ok(wider.rows.some((r: any) => r.assetCode === 'W-FAR'));
  });

  console.log('\n== Phase 5: age & depreciation ==');

  await test('straight-line depreciation: annual, accumulated, book value, due date and states', async () => {
    const { svc, env } = makeSvc();
    const twoYearsAgo = new Date(NOW.getTime() - 2 * 365.25 * DAY);
    const midLife = new Date(NOW.getTime()); midLife.setUTCFullYear(midLife.getUTCFullYear() - 4); midLife.setUTCDate(midLife.getUTCDate() + 100);
    const fiveYearsAgo = new Date(NOW.getTime() - 5 * 365.25 * DAY);
    env.seedAsset({ assetCode: 'D-2Y', purchaseCost: 100000, purchaseDate: twoYearsAgo, usefulLifeYears: 4 });
    env.seedAsset({ assetCode: 'D-RES', purchaseCost: 100000, purchaseDate: twoYearsAgo, usefulLifeYears: 4, residualValue: 20000 });
    env.seedAsset({ assetCode: 'D-DUE', purchaseCost: 4000, purchaseDate: midLife, usefulLifeYears: 4 });
    env.seedAsset({ assetCode: 'D-OLD', purchaseCost: 4000, purchaseDate: fiveYearsAgo, usefulLifeYears: 4 });
    env.seedAsset({ assetCode: 'D-NOLIFE', purchaseCost: 5000, purchaseDate: twoYearsAgo });
    env.seedAsset({ assetCode: 'D-DIS', purchaseCost: 9999, purchaseDate: twoYearsAgo, usefulLifeYears: 4, status: 'DISPOSED' });

    const res = await svc.assetAgeDepreciation();
    assert.strictEqual(res.rows.length, 5, 'DISPOSED excluded');
    const two = res.rows.find((r: any) => r.assetCode === 'D-2Y');
    assert.strictEqual(two.ageYears, 2);
    assert.strictEqual(two.annualDepreciation, 25000);
    assert.strictEqual(two.accumulatedDepreciation, 50000);
    assert.strictEqual(two.bookValue, 50000);
    assert.ok(two.daysToDue > 600, 'about two years of life left');
    assert.strictEqual(two.state, 'IN_USE');

    const due = res.rows.find((r: any) => r.assetCode === 'D-DUE');
    assert.strictEqual(due.state, 'DUE_SOON');
    assert.ok(due.daysToDue > 0 && due.daysToDue <= 365);

    const old = res.rows.find((r: any) => r.assetCode === 'D-OLD');
    assert.strictEqual(old.state, 'DUE');
    assert.strictEqual(old.accumulatedDepreciation, 4000, 'capped at purchase cost');
    assert.strictEqual(old.bookValue, 0, 'fully depreciated never goes negative');

    const withRes = res.rows.find((r: any) => r.assetCode === 'D-RES');
    assert.strictEqual(withRes.residualValue, 20000);
    assert.strictEqual(withRes.annualDepreciation, 20000, '(cost - residual) / life');
    assert.strictEqual(withRes.accumulatedDepreciation, 40000);
    assert.strictEqual(withRes.bookValue, 60000, 'book value stops at residual value');

    const noLife = res.rows.find((r: any) => r.assetCode === 'D-NOLIFE');
    assert.strictEqual(noLife.state, 'NO_LIFE');
    assert.strictEqual(noLife.bookValue, null);
    assert.strictEqual(noLife.annualDepreciation, null);

    assert.strictEqual(res.summary.count, 5);
    assert.strictEqual(res.summary.totalPurchaseCost, 213000);
    assert.strictEqual(res.summary.totalBookValue, Math.round((two.bookValue + due.bookValue + withRes.bookValue) * 100) / 100, '50000 + remaining book of due asset + residual book');
    assert.strictEqual(res.summary.dueSoon, 2, 'DUE_SOON + DUE both count as due');
    assert.strictEqual(res.summary.fullyDepreciated, 1);
    assert.strictEqual(res.summary.noLife, 1);
  });

  console.log('\n== Phase 5: stock-take discrepancy ==');

  await test('lists LOST + not-verified assets; verified in period is clean; period option works', async () => {
    const { svc, env } = makeSvc();
    env.seedAsset({ assetCode: 'S-OK', lastVerifiedAt: new Date(NOW.getTime() - 10 * DAY) });
    env.seedAsset({ assetCode: 'S-STALE', lastVerifiedAt: new Date(NOW.getTime() - 400 * DAY) });
    env.seedAsset({ assetCode: 'S-NEVER' });
    env.seedAsset({ assetCode: 'S-LOST', status: 'LOST', lastVerifiedAt: new Date(NOW.getTime() - 1 * DAY) });
    env.seedAsset({ assetCode: 'S-DIS', status: 'DISPOSED', lastVerifiedAt: new Date(NOW.getTime() - 400 * DAY) });

    const res = await svc.stockTakeDiscrepancy();
    assert.deepStrictEqual(res.rows.map((r: any) => [r.assetCode, r.reason]), [
      ['S-LOST', 'LOST'],
      ['S-NEVER', 'NEVER_VERIFIED'],
      ['S-STALE', 'NOT_VERIFIED_RECENTLY'],
    ]);
    assert.strictEqual(res.summary.periodDays, 180);
    assert.strictEqual(res.summary.total, 4, 'DISPOSED excluded');
    assert.strictEqual(res.summary.verified, 1, 'only S-OK is verified; a LOST asset never counts');
    assert.strictEqual(res.summary.notVerified, 2, 'S-STALE and S-NEVER');
    assert.strictEqual(res.summary.lost, 1);
    assert.strictEqual(res.summary.discrepancy, 3);
    assert.strictEqual(res.summary.verified + res.summary.notVerified + res.summary.lost, res.summary.total, 'buckets partition the checked assets');
    assert.strictEqual(res.summary.discrepancy, res.summary.notVerified + res.summary.lost);
    assert.strictEqual(res.rows.find((r: any) => r.assetCode === 'S-LOST').verified, false, 'LOST verified=false');

    const short = await svc.stockTakeDiscrepancy(5);
    assert.strictEqual(short.summary.periodDays, 5);
    assert.strictEqual(short.summary.verified, 0, 'S-STALE was 10 days ago and S-LOST is not verified');
    assert.strictEqual(short.summary.notVerified, 3);
    assert.strictEqual(short.summary.lost, 1);
    assert.ok(short.rows.some((r: any) => r.assetCode === 'S-OK' && r.reason === 'NOT_VERIFIED_RECENTLY'));
    assert.strictEqual(short.summary.discrepancy, 4);
  });

  console.log('\n== Phase 5: disposed register ==');

  await test('uses latest DISPOSE movement date, note fallback and wipe date', async () => {
    const { svc, env } = makeSvc();
    const older = new Date(NOW.getTime() - 20 * DAY);
    const newer = new Date(NOW.getTime() - 3 * DAY);
    const disposalDay = new Date(NOW.getTime() - 2 * DAY);
    env.seedAsset({
      assetCode: 'X-1', name: 'Old PC', status: 'DISPOSED', category: { id: 'c', name: 'Desktop' },
      location: { id: 'l', name: 'Head Office' }, purchaseCost: 1000,
      disposalNote: 'Board dead', disposalApprovedBy: 'IT Manager',
      disposalDate: disposalDay, disposalMethod: 'SOLD', disposalProceeds: 150, wipedAt: newer,
      movements: [
        { type: 'DISPOSE', createdAt: older, note: 'first' },
        { type: 'DISPOSE', createdAt: newer, note: 'latest' },
        { type: 'RESTORE', createdAt: NOW, note: 'ignored' },
      ],
    });
    env.seedAsset({
      assetCode: 'X-2', name: 'Old chair', status: 'DISPOSED', purchaseCost: 500,
      disposalNote: null,
      movements: [{ type: 'DISPOSE', createdAt: older, note: 'Status ACTIVE → DISPOSED' }],
    });
    const fallbackDate = new Date(NOW.getTime() - 9 * DAY);
    env.seedAsset({ assetCode: 'X-3', name: 'No movement', status: 'DISPOSED', updatedAt: fallbackDate, purchaseCost: 250 });
    env.seedAsset({ assetCode: 'X-ACTIVE', name: 'Live', status: 'ACTIVE', purchaseCost: 9999 });

    const res = await svc.disposedRegister();
    assert.deepStrictEqual(res.rows.map((r: any) => r.assetCode).sort(), ['X-1', 'X-2', 'X-3']);
    const x1 = res.rows.find((r: any) => r.assetCode === 'X-1');
    assert.ok(+new Date(x1.disposedAt) === disposalDay.getTime(), 'disposal date wins over movement date');
    assert.strictEqual(x1.disposalNote, 'Board dead');
    assert.strictEqual(x1.disposalApprovedBy, 'IT Manager');
    assert.strictEqual(x1.disposalMethod, 'SOLD');
    assert.strictEqual(x1.disposalProceeds, 150);
    assert.ok(x1.wipedAt && +new Date(x1.wipedAt) === newer.getTime());
    assert.strictEqual(x1.category, 'Desktop');
    assert.strictEqual(x1.location, 'Head Office');

    const x2 = res.rows.find((r: any) => r.assetCode === 'X-2');
    assert.strictEqual(x2.disposalNote, 'Status ACTIVE → DISPOSED', 'falls back to movement note');
    assert.strictEqual(x2.wipedAt, null);

    const x3 = res.rows.find((r: any) => r.assetCode === 'X-3');
    assert.ok(+new Date(x3.disposedAt) === fallbackDate.getTime(), 'falls back to updatedAt');

    assert.deepStrictEqual(res.summary, { count: 3, totalPurchaseCost: 1750, wiped: 1 });
  });

  console.log('\n== Phase 5: CSV exports ==');

  await test('asset list CSV: header, filtered rows, formula guard, CRLF ending', async () => {
    const { svc, env } = makeSvc();
    env.seedAsset({ assetCode: 'AST-001', name: '=HYPERLINK("http://evil","x")', status: 'ACTIVE', custodian: 'U, Aung', purchaseCost: 1500.5, purchaseDate: NOW, lastVerifiedAt: NOW });
    env.seedAsset({ assetCode: 'AST-002', name: 'Gone', status: 'DISPOSED', purchaseCost: 10 });
    const csv = await svc.assetListCsv({ status: 'ACTIVE' });
    const lines = csv.split('\r\n');
    assert.strictEqual(lines[0], 'Code,Name,Category,Status,Serial,Custodian,Location,Purchase date,Purchase cost,Warranty until,Useful life (years),Last verified');
    assert.strictEqual(lines.length, 3, 'header + 1 row + trailing empty after CRLF');
    assert.strictEqual(lines[2], '');
    const row = lines[1];
    assert.ok(row.startsWith('AST-001,"\'=HYPERLINK(""http://evil"",""x"")",,ACTIVE,,"U, Aung",'), `formula guard + quoted comma: ${row}`);
    assert.ok(!row.includes('AST-002'), 'filter applied to CSV');
    assert.ok(csv.endsWith('\r\n'));
  });

  await test('per-person, warranty, age, stock-take and disposed CSV shape', async () => {
    const { svc, env } = makeSvc();
    env.seedAsset({ assetCode: 'R-1', name: 'PC', custodian: 'U Aung', status: 'ACTIVE', purchaseCost: 1000, purchaseDate: NOW, usefulLifeYears: 4, warrantyUntil: new Date(NOW.getTime() + 5 * DAY), lastVerifiedAt: null });
    env.seedAsset({ assetCode: 'R-2', name: 'Old PC', custodian: 'U Aung', status: 'DISPOSED', purchaseCost: 200, disposalNote: 'Dead', wipedAt: NOW, movements: [{ type: 'DISPOSE', createdAt: NOW, note: 'Dead' }] });

    const people = await svc.assetsPerPersonCsv();
    assert.ok(people.startsWith('Custodian,Total assets,Total purchase cost,Code,Asset,Category,Location,Status,Purchase cost\r\n'));
    assert.strictEqual(people.trim().split('\r\n').length, 2, 'header + 1 live asset');
    assert.ok(people.includes('U Aung,1,1000,R-1,PC,'));
    assert.ok(!people.includes('R-2'), 'disposed excluded');

    const warranty = await svc.warrantyExpiryCsv(3);
    assert.ok(warranty.startsWith('Code,Name,Category,Custodian,Location,Status,Warranty until,Days left,State\r\n'));
    assert.ok(warranty.includes('R-1,PC,,U Aung,,ACTIVE,'));
    assert.ok(warranty.includes(',DUE_SOON\r\n'));

    const age = await svc.assetAgeDepreciationCsv();
    assert.ok(age.startsWith('Code,Name,Category,Status,Purchase date,Purchase cost,Residual value,Age (years),Useful life (years),Method,Disposal due,Days to due,Annual depreciation,Accumulated depreciation,Book value,State\r\n'));
    assert.ok(age.includes('R-1,PC,,ACTIVE,'));
    assert.ok(age.includes(',STRAIGHT_LINE,'));
    assert.ok(age.endsWith('\r\n'));

    const stock = await svc.stockTakeDiscrepancyCsv(180);
    assert.ok(stock.startsWith('Code,Name,Category,Custodian,Location,Status,Reason,Last verified,Purchase cost\r\n'));
    assert.ok(stock.includes('R-1,PC,,U Aung,,ACTIVE,NEVER_VERIFIED,'));
    assert.ok(!stock.includes('R-2'), 'disposed excluded');

    const disposed = await svc.disposedRegisterCsv();
    assert.ok(disposed.startsWith('Code,Name,Category,Serial,Custodian,Location,Purchase date,Purchase cost,Disposed on,Disposal method,Disposal proceeds,Disposal note,Approved by,Wiped on\r\n'));
    assert.ok(/^R-2,Old PC,,,U Aung,,,200,\d{4}-\d{2}-\d{2},,,Dead,,\d{4}-\d{2}-\d{2}$/m.test(disposed), `disposed row: ${disposed}`);
    assert.ok(disposed.endsWith('\r\n'));
  });

  console.log('\n== Phase 5: controller endpoints ==');

  await test('CSV routes set text/csv + dated attachment filename and send BOM + CSV body', async () => {
    const calls: string[] = [];
    const stub: any = {};
    for (const [method, csv] of [
      ['assetListCsv', 'asset-list'],
      ['assetsPerPersonCsv', 'assets-per-person'],
      ['warrantyExpiryCsv', 'warranty-expiry'],
      ['assetAgeDepreciationCsv', 'asset-age-depreciation'],
      ['stockTakeDiscrepancyCsv', 'stock-take-discrepancy'],
      ['disposedRegisterCsv', 'disposed-register'],
    ]) {
      stub[method] = async () => { calls.push(csv); return 'A,B\r\n'; };
    }
    const ctrl = new AssetReportsController(stub);
    const routes: [string, (res: any) => Promise<void>][] = [
      ['asset-list', (res) => ctrl.listCsv({}, res)],
      ['assets-per-person', (res) => ctrl.perPersonCsv(res)],
      ['warranty-expiry', (res) => ctrl.warrantyCsv(undefined, res)],
      ['asset-age-depreciation', (res) => ctrl.ageCsv(res)],
      ['stock-take-discrepancy', (res) => ctrl.stockTakeCsv(undefined, res)],
      ['disposed-register', (res) => ctrl.disposedCsv(res)],
    ];
    for (const [name, fn] of routes) {
      const res = fakeRes();
      await fn(res);
      assert.strictEqual(res.headers['content-type'], 'text/csv; charset=utf-8');
      assert.strictEqual(res.headers['cache-control'], 'no-store');
      assert.strictEqual(res.headers['content-disposition'], `attachment; filename="${name}-${TODAY}.csv"`);
      assert.strictEqual(res.body, '\uFEFF' + 'A,B\r\n', 'BOM for Excel');
    }
    assert.strictEqual(calls.length, 6, 'every CSV route reached the service');
  });

  await test('JSON routes pass filters/options and use defaults (warranty 3 months, stock 180 days)', async () => {
    const calls: any[] = [];
    const stub: any = {
      assetList: async (f: any) => { calls.push(['list', f]); return { rows: [], summary: {} }; },
      assetsPerPerson: async () => { calls.push(['people']); return { rows: [], summary: {} }; },
      warrantyExpiry: async (m: number) => { calls.push(['warranty', m]); return { rows: [], summary: {} }; },
      assetAgeDepreciation: async () => { calls.push(['age']); return { rows: [], summary: {} }; },
      stockTakeDiscrepancy: async (d: number) => { calls.push(['stock', d]); return { rows: [], summary: {} }; },
      disposedRegister: async () => { calls.push(['disposed']); return { rows: [], summary: {} }; },
      assetListCsv: async (f: any) => { calls.push(['listCsv', f]); return ''; },
      warrantyExpiryCsv: async (m: number) => { calls.push(['warrantyCsv', m]); return ''; },
      stockTakeDiscrepancyCsv: async (d: number) => { calls.push(['stockCsv', d]); return ''; },
    };
    const ctrl = new AssetReportsController(stub);
    const filters = { categoryId: 'cat-1', status: 'ACTIVE', locationId: 'loc-1', custodian: 'U Aung', q: 'pc' };
    await ctrl.list(filters);
    await ctrl.perPerson();
    await ctrl.warranty(undefined);
    await ctrl.warranty('6');
    await ctrl.age();
    await ctrl.stockTake(undefined);
    await ctrl.stockTake('90');
    await ctrl.disposed();
    await ctrl.warrantyCsv(undefined, fakeRes());
    await ctrl.stockTakeCsv('30', fakeRes());
    await ctrl.listCsv(filters, fakeRes());

    assert.deepStrictEqual(calls, [
      ['list', filters],
      ['people'],
      ['warranty', 3],
      ['warranty', 6],
      ['age'],
      ['stock', 180],
      ['stock', 90],
      ['disposed'],
      ['warrantyCsv', 3],
      ['stockCsv', 30],
      ['listCsv', filters],
    ]);
  });

  const summary = failures.length ? `\nFAILED (${failures.length}): ${failures.join(' | ')}` : `\n${passed} passed, 0 failed`;
  console.log(summary);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
