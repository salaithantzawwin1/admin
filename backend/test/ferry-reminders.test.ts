/**
 * P7 — the ferry notifications of docs/FERRY_TRIP_PLAN.md §11.2 and §11.3.
 *
 * The stall guard and the 17:40 digest were proven only by a throwaway probe run
 * inside the :8030 backend, so nothing stopped them from regressing. This suite
 * runs the REAL `FerryRemindersService` against a small in-memory Prisma that
 * answers the same query shapes and a stubbed Telegram, so the rules themselves
 * are under test:
 *
 *  - one stall card per trip, claimed before the send and rolled back when the
 *    bell rows could not be written (so a later tick retries);
 *  - the driver reminder is marked only after a send that actually left;
 *  - the card waits for 07:00–19:00 Yangon, the driver reminder does not;
 *  - a start that is still being typed, and a completed start, are never stalls;
 *  - a 24 h unfinished start is cancelled once, with an `auto:` note;
 *  - the digest renders what happened today, lists a cancelled trip once (✖️,
 *    never also ✏️), stays silent on an empty day, writes no bell rows, and one
 *    failing chat does not stop the others.
 *
 * The clock is pinned (test/fake-clock.js) at 11:00 Yangon on one fixed day:
 * the 07:00–19:00 rule, the 15-minute stall and "today's" digest are provable
 * at any hour, including a night run.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-reminders.test.ts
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

const { FerryRemindersService } = require('../src/cars/ferry-reminders.service');
const { yangonClock } = require('../src/util/yangon-time');
const clock = require('./fake-clock');

/** 11:00 Yangon — inside office hours, so the stall card is allowed by default. */
const CLOCK_ISO = '2026-12-10T11:00:00+06:30';

const MIN = 60_000;
const HOUR = 3_600_000;
/** the real clock — the scenarios shift `Date.now` in one test and restore it */
const now = () => Date.now();
const ago = (ms: number) => new Date(now() - ms);

/** Just enough of Prisma's `where` for the queries this service runs. */
function matches(row: Record<string, any>, where: any): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    if (key === 'OR') {
      if (!(cond as any[]).some((w) => matches(row, w))) return false;
      continue;
    }
    const value = row[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      for (const [op, arg] of Object.entries(cond as any)) {
        if (op === 'not') {
          if (arg === null ? value == null : value === arg) return false;
        } else if (op === 'lt') {
          if (!(value != null && value < (arg as any))) return false;
        } else if (op === 'lte') {
          if (!(value != null && value <= (arg as any))) return false;
        } else if (op === 'gt') {
          if (!(value != null && value > (arg as any))) return false;
        } else if (op === 'gte') {
          if (!(value != null && value >= (arg as any))) return false;
        } else if (op === 'in') {
          if (!(arg as any[]).includes(value)) return false;
        }
      }
    } else if (cond === null ? value != null : value !== cond) return false;
  }
  return true;
}

function sortRows(rows: Record<string, any>[], orderBy: any) {
  if (!orderBy) return rows;
  const [key] = Object.keys(orderBy);
  const dir = orderBy[key] === 'desc' ? -1 : 1;
  const value = (r: Record<string, any>) => (r[key] instanceof Date ? r[key].getTime() : r[key] ?? 0);
  return [...rows].sort((a, b) => (value(a) - value(b)) * dir);
}

interface Trip {
  id: string;
  [key: string]: any;
}

/**
 * A tiny world: two drivers, two cars, one Administration holder. `trips` are
 * the rows the guard/digest will see; everything the service sends is captured.
 */
function world(overrides: { trips?: Record<string, any>[]; users?: any[]; driverTemplates?: string | null } = {}) {
  const drivers: Record<string, any> = {
    d1: { name: 'Aung Aung', telegramChatId: 'chat-1' },
    d2: { name: 'Kyaw Kyaw', telegramChatId: 'chat-2' },
  };
  const vehicles: Record<string, any> = {
    v1: { vehicleNo: 'CAR-1234' },
    v2: { vehicleNo: 'CAR-5678' },
  };
  const users = overrides.users ?? [{ id: 'u-admin', telegramChatId: 'chat-admin' }];

  const trips: Trip[] = (overrides.trips ?? []).map((t, i) => ({
    id: `t${i + 1}`,
    driverId: 'd1',
    vehicleId: 'v1',
    status: 'OPEN',
    startedAt: ago(20 * MIN),
    lastActivityAt: ago(20 * MIN),
    startOdoKm: null,
    startOdoPhoto: null,
    endOdoKm: null,
    endOdoPhoto: null,
    endedAt: null,
    adminStartAt: null,
    adminStallAt: null,
    driverNudgeAt: null,
    returnNudgeAt: null,
    rejectedOdoKm: null,
    rejectedOdoReason: null,
    rejectedOdoAt: null,
    rejectedOdoResolvedAt: null,
    rejectedNudgeAt: null,
    correctedAt: null,
    correctionNote: null,
    updatedAt: ago(MIN),
    isManual: false,
    ...t,
  }));

  const notifications: any[] = [];
  const sent: { chat: string; text: string }[] = [];
  const cancels: { id: string; note: string; opts: any }[] = [];
  const state = { sendOk: true, notifyRejects: false, throwingChats: new Set<string>() };

  const decorate = (t: Trip) => ({ ...t, driver: drivers[t.driverId] ?? null, vehicle: vehicles[t.vehicleId] ?? null });
  const find = (id: string) => trips.find((t) => t.id === id);

  const prisma = {
    ferryTrip: {
      findMany: async (args: any = {}) =>
        sortRows(trips.filter((t) => matches(t, args.where)), args.orderBy).map(decorate),
      findUnique: async ({ where }: any) => {
        const t = find(where.id);
        return t ? decorate(t) : null;
      },
      update: async ({ where, data }: any) => {
        const t = find(where.id) as Trip;
        Object.assign(t, data);
        return decorate(t);
      },
      updateMany: async ({ where, data }: any) => {
        const hit = trips.filter((t) => matches(t, where));
        for (const t of hit) Object.assign(t, data);
        return { count: hit.length };
      },
    },
    user: { findMany: async ({ where }: any) => users.filter((u) => matches(u, where)) },
    systemSetting: {
      findUnique: async ({ where }: any) =>
        where.key === 'telegram.driver.templates' && overrides.driverTemplates != null
          ? { key: where.key, value: overrides.driverTemplates }
          : null,
    },
  };

  const notificationsSvc = {
    notifyMany: async (userIds: string[], data: any) => {
      if (state.notifyRejects) throw new Error('notification rows could not be written');
      for (const userId of userIds) notifications.push({ userId, ...data });
    },
  };

  const telegram = {
    sendRaw: async (chat: string, text: string) => {
      if (state.throwingChats.has(chat)) throw new Error('telegram is down');
      if (!state.sendOk) return false;
      sent.push({ chat, text });
      return true;
    },
  };

  const permissions = { usersWithPermissions: async () => users.map((u) => u.id) };

  /** The real cancel() lives in FerryService and is covered by its own suite. */
  const ferry = {
    cancel: async (id: string, note: string, _actor: unknown, opts: any) => {
      cancels.push({ id, note, opts });
      const t = find(id) as Trip;
      t.status = 'CANCELLED';
      t.correctionNote = note;
      t.correctedAt = new Date();
      t.updatedAt = new Date();
      return decorate(t);
    },
  };

  const service = new FerryRemindersService(prisma, notificationsSvc, telegram, permissions, ferry);
  return { service, trips, notifications, sent, cancels, state, users };
}

async function main() {
  // Every rule below is about "now" (15 quiet minutes, 12 h, 07:00–19:00 Yangon,
  // today's digest). Pin it so the answer never depends on the hour of the run.
  clock.useFixedClock(CLOCK_ISO);

  // ---------------------------------------------------------------- §11.2
  await test('two stalled starts get one card each — and a second tick sends nothing', async () => {
    const w = world({
      trips: [
        { driverId: 'd1', vehicleId: 'v1' },
        { driverId: 'd2', vehicleId: 'v2', startOdoPhoto: 'photo.jpg', lastActivityAt: ago(18 * MIN) },
      ],
    });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 2, 'one bell row per stalled trip');
    assert.ok(w.trips.every((t) => t.adminStallAt), 'both claims written');
    assert.strictEqual(w.sent.length, 2, 'one driver reminder each');

    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 2, 'a second tick repeats nothing');
    assert.strictEqual(w.sent.length, 2, 'and does not re-remind the drivers');
  });

  await test('the card names the missing half, stamped with the photo time', async () => {
    const pickedAt = ago(40 * MIN);
    const photoAt = ago(18 * MIN);
    const w = world({
      trips: [{ driverId: 'd1', vehicleId: 'v1', startedAt: pickedAt, lastActivityAt: photoAt, startOdoPhoto: 'photo.jpg' }],
    });
    await w.service.ferryStallGuard();
    const body = String(w.notifications[0].body);
    const stamp = body.match(/photo received at (\d\d:\d\d), kilo missing/);
    assert.ok(stamp, 'the card says a photo arrived and the kilo did not');
    assert.strictEqual(stamp[1], yangonClock(photoAt), 'the stamp is the photo time, not the pick time');
    assert.ok(body.includes(yangonClock(pickedAt)), 'the pick time is still named, separately');
  });

  await test('a start that is still being typed is not stalled', async () => {
    const w = world({ trips: [{ driverId: 'd1', vehicleId: 'v1', lastActivityAt: ago(10 * MIN) }] });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 0);
    assert.strictEqual(w.sent.length, 0);
  });

  await test('a completed start is never a stall', async () => {
    const w = world({ trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg' }] });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 0);
    assert.strictEqual(w.sent.length, 0);
  });

  await test('B-F1: a number-only start is an unfinished start — stalled, auto-cancelled at 24 h, no return nudge', async () => {
    const fresh = world({ trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: null }] });
    await fresh.service.ferryStallGuard();
    assert.strictEqual(fresh.notifications.length, 1, 'incomplete start gets the stall card');
    assert.strictEqual(fresh.sent.length, 1, 'and the driver reminder');

    const old = world({ trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: null, startedAt: ago(25 * HOUR), lastActivityAt: ago(25 * HOUR) }] });
    await old.service.ferryStallGuard();
    assert.strictEqual(old.cancels.length, 1, 'a number-only 24 h start is auto-cancelled');

    const out12 = world({ trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: null, startedAt: ago(13 * HOUR), lastActivityAt: ago(13 * HOUR) }] });
    await out12.service.ferryStallGuard();
    assert.strictEqual(out12.trips[0].returnNudgeAt, null, 'no return nudge before the departure photo exists');
    assert.ok(!out12.sent.some((m) => m.text.includes('13 နာရီ')), 'the 12 h return nudge is skipped');
  });

  await test('the card waits for 07:00–19:00 Yangon; the driver reminder does not', async () => {
    // picked at 03:00 Yangon — outside the card's window
    clock.setClock(clock.yangonDayAt(3));
    const w = world({ trips: [{ driverId: 'd1', vehicleId: 'v1' }] });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 0, 'held outside office hours');
    assert.strictEqual(w.trips[0].adminStallAt, null, 'no claim either');
    assert.strictEqual(w.sent.length, 1, 'the driver is still reminded');

    // the same trip, the next tick inside 07:00–19:00
    clock.setClock(CLOCK_ISO);
    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 1, 'the in-hours tick sends it');
  });

  await test('a reminder that did not leave leaves driverNudgeAt NULL and retries', async () => {
    const w = world({ trips: [{ driverId: 'd1', vehicleId: 'v1' }] });
    w.state.sendOk = false;
    await w.service.ferryStallGuard();
    assert.strictEqual(w.trips[0].driverNudgeAt, null, 'nothing marked on a failed send');
    assert.strictEqual(w.sent.length, 0);

    w.state.sendOk = true;
    await w.service.ferryStallGuard();
    assert.ok(w.trips[0].driverNudgeAt, 'the next tick marks it after a send that worked');
    assert.strictEqual(w.sent.length, 1);
  });

  await test('a failed bell write releases the claim so a later tick retries', async () => {
    const w = world({ trips: [{ driverId: 'd1', vehicleId: 'v1' }] });
    w.state.notifyRejects = true;
    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 0);
    assert.strictEqual(w.trips[0].adminStallAt, null, 'claim rolled back');

    w.state.notifyRejects = false;
    await w.service.ferryStallGuard();
    assert.strictEqual(w.notifications.length, 1, 'the card went out on the retry');
  });

  await test('a 24 h unfinished start is cancelled once, with an auto: note, and no driver message', async () => {
    const w = world({
      trips: [{ driverId: 'd1', vehicleId: 'v1', startedAt: ago(25 * HOUR), lastActivityAt: ago(25 * HOUR) }],
    });
    await w.service.ferryStallGuard();
    await w.service.ferryStallGuard();
    assert.strictEqual(w.cancels.length, 1, 'cancelled once, not once per tick');
    assert.match(w.cancels[0].note, /^auto:/);
    assert.strictEqual(w.cancels[0].opts.notifyDriver, false, 'no "Administration cancelled it" to the driver');
    assert.strictEqual(w.trips[0].status, 'CANCELLED');
    assert.strictEqual(w.notifications.length, 0, 'a 25 h pick is history, not an alert');
  });

  await test('a trip out 12 h with its departure reading gets one return nudge', async () => {
    const w = world({
      trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg', startedAt: ago(13 * HOUR), lastActivityAt: ago(13 * HOUR) }],
    });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.sent.length, 1, 'nudged once — with nothing stalled, which used to return early');
    assert.match(w.sent[0].text, /13 နာရီ/);
    assert.ok(w.trips[0].returnNudgeAt, 'the marker is written');

    await w.service.ferryStallGuard();
    assert.strictEqual(w.sent.length, 1, 'never twice');
  });

  await test('under 12 h, or already closed, is not nudged', async () => {
    const w = world({
      trips: [
        { driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg', startedAt: ago(5 * HOUR), lastActivityAt: ago(5 * HOUR) },
        { driverId: 'd2', vehicleId: 'v2', status: 'CLOSED', startOdoKm: 1000, startOdoPhoto: 's.jpg', endOdoKm: 1010, startedAt: ago(20 * HOUR), endedAt: ago(19 * HOUR), lastActivityAt: ago(19 * HOUR) },
      ],
    });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.sent.length, 0);
  });

  await test('a return nudge that did not leave retries on the next tick', async () => {
    const w = world({
      trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg', startedAt: ago(13 * HOUR), lastActivityAt: ago(13 * HOUR) }],
    });
    w.state.sendOk = false;
    await w.service.ferryStallGuard();
    assert.strictEqual(w.trips[0].returnNudgeAt, null, 'nothing marked on a failed send');

    w.state.sendOk = true;
    await w.service.ferryStallGuard();
    assert.ok(w.trips[0].returnNudgeAt);
    assert.strictEqual(w.sent.length, 1);
  });

  // ---------------------------------------------------------------- §11.3
  await test('the digest lists what happened today, section by section', async () => {
    const w = world({
      trips: [
        { driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg', startedAt: ago(3 * HOUR), lastActivityAt: ago(3 * HOUR) },
        { driverId: 'd2', vehicleId: 'v2', status: 'CLOSED', startOdoKm: 1000, startOdoPhoto: 's.jpg', endOdoKm: 1060, startedAt: ago(4 * HOUR), endedAt: ago(2 * HOUR), lastActivityAt: ago(2 * HOUR) },
        { driverId: 'd2', vehicleId: 'v2', startOdoKm: 1200, startOdoPhoto: 's.jpg', startedAt: ago(50 * MIN), lastActivityAt: ago(50 * MIN), correctedAt: ago(10 * MIN), correctionNote: 'wrong car' },
        { driverId: 'd1', vehicleId: 'v1', status: 'CANCELLED', startOdoKm: 900, startOdoPhoto: 's.jpg', startedAt: ago(5 * HOUR), lastActivityAt: ago(5 * HOUR), correctedAt: ago(HOUR), correctionNote: 'auto: start never completed (24 h)', updatedAt: ago(HOUR) },
      ],
    });
    await w.service.ferryDailyDigest();
    assert.strictEqual(w.sent.length, 1, 'one digest to the bound admin');
    const text = w.sent[0].text;
    assert.match(text, /Ferry digest/);
    assert.match(text, /🚀 Started \(\d+\)/);
    assert.match(text, /🏁 Returned \(1\)/);
    assert.match(text, /1,060 km · 60 km/, 'return distance is end − start');
    assert.match(text, /⏳ Still open \(\d+\)/);
    assert.match(text, /✏️ Corrected \(1\)/, 'the corrected trip, not the cancellation');
    assert.match(text, /probe|wrong car/);
    assert.match(text, /✖️ Cancelled \(1\)/);
    assert.match(text, /auto: start never completed/);
    assert.match(text, /📊 \d+ trips? today · [\d,]+ km/);
    assert.match(text, /နေ့စဉ် အနှစ်ချုပ်/, 'Burmese closing note');
    assert.strictEqual(w.notifications.length, 0, 'a digest creates no bell rows');
  });

  await test('a cancelled trip is listed once — ✖️, never also ✏️', async () => {
    const w = world({
      trips: [{ driverId: 'd1', vehicleId: 'v1', status: 'CANCELLED', startOdoKm: 900, startOdoPhoto: 's.jpg', correctedAt: ago(HOUR), correctionNote: 'auto: start never completed (24 h)', updatedAt: ago(HOUR) }],
    });
    await w.service.ferryDailyDigest();
    const text = w.sent[0].text;
    assert.ok(!/✏️ Corrected/.test(text), 'no corrected section for a cancellation');
    assert.match(text, /✖️ Cancelled \(1\)/);
  });

  await test('a trip that started and returned today is listed once — 🏁 Returned, never also 🚀 Started', async () => {
    const w = world({
      trips: [
        { driverId: 'd2', vehicleId: 'v2', status: 'CLOSED', startOdoKm: 1000, startOdoPhoto: 's.jpg', endOdoKm: 1060, startedAt: ago(4 * HOUR), endedAt: ago(2 * HOUR), lastActivityAt: ago(2 * HOUR) },
      ],
    });
    await w.service.ferryDailyDigest();
    const text = w.sent[0].text;
    assert.match(text, /🏁 Returned \(1\)/);
    assert.ok(!/🚀 Started/.test(text), 'the closed trip is not counted as a start as well');
  });

  await test('an empty day stays silent', async () => {
    const w = world();
    await w.service.ferryDailyDigest();
    assert.strictEqual(w.sent.length, 0);
    assert.strictEqual(w.notifications.length, 0);
  });

  await test('a holder without a chat gets nothing; one failing chat does not stop the rest', async () => {
    const w = world({
      users: [
        { id: 'u1', telegramChatId: 'chat-a' },
        { id: 'u2', telegramChatId: 'chat-b' },
        { id: 'u3', telegramChatId: null },
      ],
      trips: [{ driverId: 'd1', vehicleId: 'v1', status: 'CLOSED', startOdoKm: 1000, startOdoPhoto: 's.jpg', endOdoKm: 1010, startedAt: ago(3 * HOUR), endedAt: ago(2 * HOUR) }],
    });
    w.state.throwingChats.add('chat-a');
    await w.service.ferryDailyDigest();
    assert.strictEqual(w.sent.length, 1, 'chat-b still received it');
    assert.strictEqual(w.sent[0].chat, 'chat-b');
  });

  // ------------------------------------------------- refused kilo reminder
  await test('a refused kilo nobody fixed is nudged once, an hour later', async () => {
    const w = world({
      trips: [{
        driverId: 'd1',
        vehicleId: 'v1',
        startOdoKm: 342423,
        startOdoPhoto: 'start.jpg',
        rejectedOdoStage: 'END',
        rejectedOdoKm: 342329,
        rejectedOdoReason: 'Return reading (342,329 km) cannot be less than the departure reading (342,423 km)',
        rejectedOdoAt: ago(90 * MIN),
      }],
    });
    await w.service.ferryStallGuard();
    const nudge = w.sent.find((m) => m.text.includes('342,329'));
    assert.ok(nudge, 'the driver is told which number was refused');
    assert.strictEqual(nudge.chat, 'chat-1');
    assert.ok(nudge.text.includes('ပြန်ရောက် odometer ဂဏန်း 342,329 km သည် စထွက်ချိန် odometer ဂဏန်း 342,423 km ထက် နည်းနေပါသည်'), 'and why, in Burmese');
    assert.ok(nudge.text.startsWith('⏳ <b>သတိပေးချက် — CAR-1234</b>'), 'the car nudge shape: a titled card');
    assert.ok(nudge.text.includes('/cancel'), 'and the way out');
    assert.ok(w.trips[0].rejectedNudgeAt, 'the marker is written after the send');

    await w.service.ferryStallGuard();
    assert.strictEqual(w.sent.filter((m) => m.text.includes('342,329')).length, 1, 'a second tick repeats nothing');
  });

  await test('only an OPEN trip is nudged about a refused kilo — cancelled and closed trips are not', async () => {
    const w = world({
      trips: [
        { driverId: 'd1', vehicleId: 'v1', status: 'CANCELLED', startOdoKm: 1000, startOdoPhoto: 's.jpg', rejectedOdoKm: 900, rejectedOdoReason: 'bad number', rejectedOdoAt: ago(2 * HOUR), correctedAt: ago(HOUR), correctionNote: 'cancelled by admin' },
        { driverId: 'd2', vehicleId: 'v2', status: 'CLOSED', startOdoKm: 1000, startOdoPhoto: 's.jpg', endOdoKm: 1100, rejectedOdoKm: 900, rejectedOdoReason: 'bad number', rejectedOdoAt: ago(2 * HOUR) },
        { driverId: 'd1', vehicleId: 'v1', status: 'OPEN', startOdoKm: 1000, startOdoPhoto: 's.jpg', rejectedOdoKm: 950, rejectedOdoReason: 'bad number', rejectedOdoAt: ago(2 * HOUR) },
      ],
    });
    await w.service.ferryStallGuard();
    // string '900' appears in none of the nudge texts — only the OPEN trip's 950 may be sent
    const nudges = w.sent.filter((m) => m.text.includes('လက်မခံ'));
    assert.strictEqual(nudges.length, 1, 'one reminder, for the OPEN trip only');
    assert.ok(nudges[0].text.includes('950'), 'the OPEN trip number is the one named');
    assert.strictEqual(w.trips[0].rejectedNudgeAt, null, 'cancelled trip is never nudged');
    assert.strictEqual(w.trips[1].rejectedNudgeAt, null, 'closed trip is never nudged');
    assert.ok(w.trips[2].rejectedNudgeAt, 'the OPEN trip is nudged and marked');
  });

  await test('a fresh refusal waits, and a resolved one is never nudged', async () => {
    const w = world({
      trips: [
        { driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg', rejectedOdoKm: 900, rejectedOdoAt: ago(10 * MIN) },
        { driverId: 'd2', vehicleId: 'v2', startOdoKm: 1000, startOdoPhoto: 's.jpg', rejectedOdoKm: 900, rejectedOdoAt: ago(5 * HOUR), rejectedOdoResolvedAt: ago(4 * HOUR) },
      ],
    });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.sent.filter((m) => m.text.includes('လက်မခံ')).length, 0);
    assert.strictEqual(w.trips[0].rejectedNudgeAt, null, 'too fresh to remind');
    assert.strictEqual(w.trips[1].rejectedNudgeAt, null, 'already fixed');
  });

  // ------------------------------------------------- refused kilo reminder: wording from Settings
  await test('the refused-kilo reminder uses the Driver Messages template when a sysadmin saved one', async () => {
    const custom = '🚦 <b>TEST-NUDGE {vehicleNo}</b>\nRefused {km} km — {reason} — re-send please';
    const w = world({
      driverTemplates: JSON.stringify({ ferryRejectedOdoNudge: custom }),
      trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg', rejectedOdoKm: 9950, rejectedOdoReason: 'bad & <number>', rejectedOdoAt: ago(2 * HOUR) }],
    });
    await w.service.ferryStallGuard();
    assert.strictEqual(w.sent.length, 1, 'one message sent');
    assert.strictEqual(w.sent[0].text, '🚦 <b>TEST-NUDGE CAR-1234</b>\nRefused 9,950 km — ဖယ်ရီခရီးစဉ်ကို ဆက်လုပ်မရပါ — Administration ကို အကြောင်းကြားပါ။ — re-send please');
    assert.ok(w.trips[0].rejectedNudgeAt, 'marker written after the send');
  });

  await test('a failed send leaves the marker empty so the next tick retries', async () => {
    const w = world({
      trips: [{ driverId: 'd1', vehicleId: 'v1', startOdoKm: 1000, startOdoPhoto: 's.jpg', rejectedOdoKm: 900, rejectedOdoAt: ago(2 * HOUR) }],
    });
    w.state.sendOk = false;
    await w.service.ferryStallGuard();
    assert.strictEqual(w.trips[0].rejectedNudgeAt, null);
    w.state.sendOk = true;
    await w.service.ferryStallGuard();
    assert.ok(w.trips[0].rejectedNudgeAt, 'the retry lands');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
