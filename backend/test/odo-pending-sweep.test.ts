/**
 * Janitor sweep for dashboard photos nothing points at any more.
 *
 * assign()/reassign() clear startOdoPhoto/endOdoPhoto and clearPending() clears the
 * armed capture, but none of them deletes the file — so a re-assigned booking leaves
 * a saved reading behind, and a crash between the row write and an unlink leaves a
 * capture behind, and a ferry leg used to write its photo before the number guard
 * ran. The 6-hourly sweep must reclaim exactly those, in odometer/,
 * odometer/pending/ and ferry/: never a file a row still names, never one inside
 * the TTL, never anything this service did not write.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/odo-pending-sweep.test.ts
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

const { TripRemindersService } = require('../src/cars/trip-reminders.service');
const { ODO_REJECTED_TTL_MS } = require('../src/cars/odometer-files');

const OLD_SAVED = '11111111-1111-1111-1111-111111111111.jpg';
const OLD_CAPTURE = '22222222-2222-2222-2222-222222222222.jpg';
const REFERENCED = '33333333-3333-3333-3333-333333333333.jpg';
const NOT_OURS = 'notes.txt';
const HOUR = 3600 * 1000;

function build(
  rows: Partial<Record<'pendingOdoPhoto' | 'startOdoPhoto' | 'endOdoPhoto' | 'pendingOdoAt', any>>[] = [],
  rowsThrow = false,
  ferryRows: Partial<Record<'startOdoPhoto' | 'endOdoPhoto' | 'rejectedOdoPhoto', string>>[] = [],
  auditRows: Array<{ newValue: any; createdAt: Date }> = [],
) {
  const prisma: any = {
    carAssignment: {
      findMany: async () => {
        if (rowsThrow) throw new Error('db down');
        return rows;
      },
    },
    ferryTrip: { findMany: async () => ferryRows },
    auditLog: {
      findMany: async ({ where, orderBy, take }: any) => {
        let out = auditRows.filter(
          (r) =>
            where.action.in.includes('FERRY_END_REJECTED') &&
            (!where.createdAt || r.createdAt.getTime() >= new Date(where.createdAt.gte).getTime()),
        );
        const asc = orderBy && orderBy.createdAt === 'asc';
        out = [...out].sort((a, b) => (asc ? a.createdAt.getTime() - b.createdAt.getTime() : b.createdAt.getTime() - a.createdAt.getTime()));
        return typeof take === 'number' ? out.slice(0, take) : out;
      },
    },
  };
  const svc: any = new TripRemindersService(
    prisma,
    { notifyMany: async () => undefined } as any,
    {} as any,
    { usersWithPermissions: async () => [] } as any,
  );
  return svc;
}

/** A throwaway upload volume: <root>/odometer[/pending], <root>/ferry, wired through UPLOAD_PATH. */
async function withVolume(fn: (dirs: { saved: string; pending: string; ferry: string }) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ams-odo-sweep-'));
  const saved = path.join(root, 'odometer');
  const pending = path.join(saved, 'pending');
  const ferry = path.join(root, 'ferry');
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(ferry, { recursive: true });
  const prev = process.env.UPLOAD_PATH;
  process.env.UPLOAD_PATH = root;
  try {
    await fn({ saved, pending, ferry });
  } finally {
    if (prev === undefined) delete process.env.UPLOAD_PATH;
    else process.env.UPLOAD_PATH = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function write(dir: string, name: string, ageMs: number): string {
  const full = path.join(dir, name);
  fs.writeFileSync(full, 'jpeg-bytes');
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(full, at, at);
  return full;
}

async function main() {
  await test('a saved reading no row names is reclaimed, the one a row names is not', async () => {
    await withVolume(async ({ saved }) => {
      const orphan = write(saved, OLD_SAVED, 48 * HOUR);
      const kept = write(saved, REFERENCED, 48 * HOUR);
      const removed = await build([{ startOdoPhoto: REFERENCED }]).sweepOrphanedOdoPhotos();
      assert.strictEqual(removed, 1, 'exactly the unreferenced reading goes');
      assert.strictEqual(fs.existsSync(orphan), false);
      assert.strictEqual(fs.existsSync(kept), true, 'a referenced reading stays');
    });
  });

  await test('an abandoned capture is reclaimed from odometer/pending', async () => {
    await withVolume(async ({ pending }) => {
      const capture = write(pending, OLD_CAPTURE, 48 * HOUR);
      const removed = await build().sweepOrphanedOdoPhotos();
      assert.strictEqual(removed, 1);
      assert.strictEqual(fs.existsSync(capture), false);
    });
  });

  await test('nothing inside the TTL is touched, in either folder', async () => {
    await withVolume(async ({ saved, pending }) => {
      const freshSaved = write(saved, OLD_SAVED, 10 * 60 * 1000);
      const freshCapture = write(pending, OLD_CAPTURE, 10 * 60 * 1000);
      assert.strictEqual(await build().sweepOrphanedOdoPhotos(), 0);
      assert.strictEqual(fs.existsSync(freshSaved), true);
      assert.strictEqual(fs.existsSync(freshCapture), true);
    });
  });

  await test('only uuid-named images are touched', async () => {
    await withVolume(async ({ saved, pending }) => {
      const foreign = write(saved, NOT_OURS, 48 * HOUR);
      const sub = path.join(saved, 'some-folder');
      fs.mkdirSync(sub);
      assert.strictEqual(await build().sweepOrphanedOdoPhotos(), 0);
      assert.strictEqual(fs.existsSync(foreign), true, 'a foreign file is not ours to delete');
      assert.strictEqual(fs.existsSync(sub), true, 'a folder is not a capture');
      assert.strictEqual(fs.existsSync(pending), true);
    });
  });

  await test('a rejected ferry leg’s photo is reclaimed, a named one is kept', async () => {
    await withVolume(async ({ ferry }) => {
      const orphan = write(ferry, OLD_SAVED, 48 * HOUR);
      const kept = write(ferry, REFERENCED, 48 * HOUR);
      const removed = await build([], false, [{ startOdoPhoto: REFERENCED }]).sweepOrphanedOdoPhotos();
      assert.strictEqual(removed, 1, 'exactly the unreferenced ferry photo goes');
      assert.strictEqual(fs.existsSync(orphan), false);
      assert.strictEqual(fs.existsSync(kept), true, 'a photo the trip names is evidence, not an orphan');
    });
  });

  await test('a ferry return photo is protected by endOdoPhoto too', async () => {
    await withVolume(async ({ ferry }) => {
      const kept = write(ferry, OLD_CAPTURE, 48 * HOUR);
      assert.strictEqual(await build([], false, [{ endOdoPhoto: OLD_CAPTURE }]).sweepOrphanedOdoPhotos(), 0);
      assert.strictEqual(fs.existsSync(kept), true);
    });
  });

  await test('a ferry photo inside the TTL is never touched', async () => {
    await withVolume(async ({ ferry }) => {
      const fresh = write(ferry, OLD_SAVED, 10 * 60 * 1000);
      assert.strictEqual(await build().sweepOrphanedOdoPhotos(), 0);
      assert.strictEqual(fs.existsSync(fresh), true);
    });
  });

  await test('rejected evidence retention is two weeks (14 days)', () => {
    assert.strictEqual(ODO_REJECTED_TTL_MS, 14 * 24 * HOUR, 'ODO_REJECTED_TTL_MS is 14 days');
  });

  await test('a refused ferry photo the trip names is kept 14 days, then reclaimed', async () => {
    await withVolume(async ({ ferry }) => {
      const fresh = write(ferry, OLD_SAVED, 13 * 24 * HOUR);
      const old = write(ferry, OLD_CAPTURE, 15 * 24 * HOUR);
      const removed = await build([], false, [{ rejectedOdoPhoto: OLD_SAVED }, { rejectedOdoPhoto: OLD_CAPTURE }]).sweepOrphanedOdoPhotos();
      assert.strictEqual(removed, 1, 'only the 15-day refused photo goes');
      assert.strictEqual(fs.existsSync(fresh), true, '13-day refused photo is still panel evidence');
      assert.strictEqual(fs.existsSync(old), false);
    });
  });

  await test('a refused ferry history photo is kept 14 days (aged by refusal time)', async () => {
    await withVolume(async ({ ferry }) => {
      const keptName = '44444444-4444-4444-4444-444444444444.jpg';
      const expiredName = '55555555-5555-5555-5555-555555555555.jpg';
      const kept = write(ferry, keptName, 13 * 24 * HOUR);
      const expired = write(ferry, expiredName, 13 * 24 * HOUR);
      const now = Date.now();
      const auditRows = [
        { newValue: { photoName: keptName }, createdAt: new Date(now - 13 * 24 * HOUR) },
        { newValue: { photoName: expiredName }, createdAt: new Date(now - 15 * 24 * HOUR) },
      ];
      await build([], false, [], auditRows).sweepOrphanedOdoPhotos();
      assert.strictEqual(fs.existsSync(kept), true, 'refusal 13 days ago is still inside the 14-day window');
      assert.strictEqual(fs.existsSync(expired), false, 'refusal 15 days ago is reclaimed despite a fresh file mtime');
    });
  });

  await test('a confirmed pending capture inside 14 days is never swept', async () => {
    await withVolume(async ({ pending }) => {
      const kept = write(pending, OLD_CAPTURE, 13 * 24 * HOUR);
      const rows: any = [{ pendingOdoPhoto: OLD_CAPTURE, pendingOdoAt: new Date(Date.now() - 13 * 24 * HOUR) }];
      assert.strictEqual(await build(rows).sweepOrphanedOdoPhotos(), 0, 'referenced pending photo survives the 24 h orphan TTL inside 14 days');
      assert.strictEqual(fs.existsSync(kept), true);
    });
  });

  await test('a refused pending photo past 14 days is reclaimed even though the row names it', async () => {
    await withVolume(async ({ pending }) => {
      const old = write(pending, OLD_CAPTURE, 15 * 24 * HOUR);
      const fresh = write(pending, OLD_SAVED, 13 * 24 * HOUR);
      const rows: any = [
        { pendingOdoPhoto: OLD_CAPTURE, pendingOdoAt: new Date(Date.now() - 15 * 24 * HOUR) },
        { pendingOdoPhoto: OLD_SAVED, pendingOdoAt: new Date(Date.now() - 13 * 24 * HOUR) },
      ];
      const removed = await build(rows).sweepOrphanedOdoPhotos();
      assert.strictEqual(removed, 1, 'only the past-window refused photo goes');
      assert.strictEqual(fs.existsSync(old), false);
      assert.strictEqual(fs.existsSync(fresh), true, 'inside 14 days it is still panel evidence');
    });
  });

  await test('janitor reads the newest 5000 refusals, never the oldest (asc+take regression)', async () => {
    await withVolume(async ({ ferry }) => {
      const now = Date.now();
      const auditRows: Array<{ newValue: any; createdAt: Date }> = [];
      for (let i = 0; i < 5005; i++) {
        auditRows.push({
          newValue: { photoName: `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000.jpg` },
          createdAt: new Date(now - 13 * 24 * HOUR + i * 1000),
        });
      }
      const newestKept = auditRows[5004].newValue.photoName;
      const oldestKept = auditRows[0].newValue.photoName;
      const newestPath = write(ferry, newestKept, 13 * 24 * HOUR);
      const oldestPath = write(ferry, oldestKept, 13 * 24 * HOUR);
      const svc = build([], false, [], auditRows);
      await svc.sweepOrphanedOdoPhotos();
      assert.ok(fs.existsSync(newestPath), 'newest kept refusal photo survives (inside the 5000 window)');
      assert.ok(!fs.existsSync(oldestPath), 'oldest kept photo past the 5000 window is reclaimed');
    });
  });

  await test('a missing volume and a failing query are no-ops, not crashes', async () => {
    const prev = process.env.UPLOAD_PATH;
    process.env.UPLOAD_PATH = path.join(os.tmpdir(), 'ams-odo-sweep-absent');
    try {
      assert.strictEqual(await build().sweepOrphanedOdoPhotos(), 0, 'missing volume → 0');
    } finally {
      if (prev === undefined) delete process.env.UPLOAD_PATH;
      else process.env.UPLOAD_PATH = prev;
    }
    await withVolume(async ({ saved }) => {
      write(saved, OLD_SAVED, 48 * HOUR);
      assert.strictEqual(await build([], true).sweepOrphanedOdoPhotos(), 0, 'db error → 0');
    });
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
}

void main();
