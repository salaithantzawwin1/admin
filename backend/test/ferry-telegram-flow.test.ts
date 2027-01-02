/**
 * The `/ferry` driver flow (docs/FERRY_TRIP_PLAN.md §12 P3 + P4) — the state
 * machine that carries a trip from pick → start photo/number → return
 * photo/number → CLOSED, plus `/cancel` and the 12 h card.
 *
 * This is the DB-free half: Prisma and FerryService are in-memory fakes that
 * obey the same rules (a leg records only with both halves; a return never goes
 * below the departure; a cancelled trip frees the car). The real DB path is
 * covered by the :8030 probes recorded in §8; what must never regress silently
 * is the bot's own routing/state decisions:
 *
 *  - an unfinished start is resumed, never turned into a return (R21);
 *  - the START leg needs photo + number; the END leg closes on its number (D2 amended);
 *  - photo/number work in either order, on both legs;
 *  - a restart loses nothing — the row holds the half-capture;
 *  - `/ferry` is one command for both legs (P4);
 *  - the start card is claimed once, and a return sends none (§11.1).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/ferry-telegram-flow.test.ts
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

const { FerryTelegramService } = require('../src/cars/ferry-telegram.service');
const { TelegramService } = require('../src/telegram/telegram.service');
const {
  bindTelegramApi, dispatchUpdate, photoUpdate, documentUpdate, withTelegramConfig,
} = require('./telegram-harness');

const PHOTO = Buffer.from('fake-jpeg');
const CHAT = '4242';
const OTHER_CHAT = '4343';

/**
 * An in-memory Prisma holding just what the bot reads: the driver by chat id,
 * free vehicles, and the trips (with their vehicle attached). `claimOnce`
 * mirrors `updateMany({ where: { adminStartAt: null } })`.
 */
function makeDb() {
  const db: any = {
    drivers: [] as any[],
    vehicles: [] as any[],
    trips: [] as any[],
    notifications: [] as any[],
    ferryMessages: [] as any[],
    seq: 0,
  };

  const withVehicle = (trip: any) => ({
    ...trip,
    vehicle: db.vehicles.find((v) => v.id === trip.vehicleId),
  });

  db.prisma = {
    driver: {
      findFirst: async ({ where }: any) => db.drivers.find((d) => d.telegramChatId === where.telegramChatId) ?? null,
    },
    vehicle: {
      findMany: async ({ where, orderBy }: any) => {
        // the picker now filters with `status: { notIn: [...] }` (audit P1-2)
        const blocked: string[] = where.status?.notIn ?? [];
        let rows = db.vehicles.filter((v) =>
          where.status?.notIn ? !blocked.includes(v.status) : v.status === where.status,
        );
        const notIn = where.id?.notIn ?? [];
        if (notIn.length) rows = rows.filter((v) => !notIn.includes(v.id));
        if (orderBy?.vehicleNo === 'asc') rows = [...rows].sort((a, b) => a.vehicleNo.localeCompare(b.vehicleNo));
        return rows.map(({ id, vehicleNo, brandModel, currentMileage }) => ({ id, vehicleNo, brandModel, currentMileage }));
      },
    },
    carAssignment: {
      findMany: async () => [],
      findFirst: async ({ where }: any) =>
        where?.driverId && db.liveCar && db.liveCar.driverId === where.driverId ? db.liveCar : null,
    },
    carTripLeg: {
      findFirst: async ({ where }: any) => {
        const leg = db.returningLeg;
        if (!leg) return null;
        if (where?.driverId && leg.driverId !== where.driverId) return null;
        if (where?.status && leg.status !== where.status) return null;
        if (where?.driverBackAtOfficeAt === null && leg.driverBackAtOfficeAt != null) return null;
        return leg;
      },
    },
    ferryDriverMessage: {
      findMany: async ({ where }: any) =>
        db.ferryMessages.filter((m) => m.chatId === where.chatId && (where.cleanupStatus === null ? m.cleanupStatus == null : true)),
      upsert: async ({ where, update, create }: any) => {
        const key = where.chatId_messageId_role;
        let row = db.ferryMessages.find(
          (m) => m.chatId === key.chatId && m.messageId === key.messageId && m.role === key.role,
        );
        if (row) {
          Object.assign(row, update);
        } else {
          row = { id: 'fdm-' + (db.ferryMessages.length + 1), createdAt: new Date(), updatedAt: new Date(), ...create };
          db.ferryMessages.push(row);
        }
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = db.ferryMessages.find((m) => m.id === where.id);
        if (!row) throw new Error('no ferry message row');
        Object.assign(row, data);
        return row;
      },
    },
    ferryTrip: {
      findFirst: async ({ where }: any) => {
        const trip = db.trips.find((t) => t.driverId === where.driverId && t.status === where.status);
        return trip ? withVehicle(trip) : null;
      },
      findMany: async ({ where }: any) =>
        db.trips.filter((t) => t.status === where.status).map(({ vehicleId }) => ({ vehicleId })),
      findUnique: async ({ where }: any) => {
        const trip = db.trips.find((t) => t.id === where.id);
        if (!trip) return null;
        const driver = db.drivers.find((d) => d.id === trip.driverId);
        return { ...withVehicle(trip), driver: driver ? { name: driver.name } : null };
      },
      updateMany: async ({ where, data }: any) => {
        const trip = db.trips.find((t) => t.id === where.id && (where.adminStartAt === null ? !t.adminStartAt : true));
        if (!trip) return { count: 0 };
        Object.assign(trip, data);
        return { count: 1 };
      },
    },
  };

  db.driver = (chatId: string, seed: any = {}) => {
    const row = { id: 'drv-' + chatId, name: 'Driver ' + chatId, status: 'AVAILABLE', telegramChatId: chatId, ...seed };
    db.drivers.push(row);
    return row;
  };
  db.car = (vehicleNo: string, seed: any = {}) => {
    const row = { id: 'veh-' + vehicleNo, vehicleNo, brandModel: 'Hiace', currentMileage: 0, status: 'AVAILABLE', ...seed };
    db.vehicles.push(row);
    return row;
  };
  return db;
}

/** FerryService's rules, in memory: START needs both halves; END closes on its number. */
function makeFerry(db: any) {
  const calls: any[] = [];
  const ferry: any = {
    calls,
    startForDriver: async (driverId: string, vehicleId: string) => {
      calls.push(['startForDriver', driverId, vehicleId]);
      const driver = db.drivers.find((d) => d.id === driverId);
      if (driver.status !== 'AVAILABLE') throw new Error(`${driver.name} is ${driver.status} — cannot start a ferry trip`);
      if (db.trips.some((t) => t.vehicleId === vehicleId && t.status === 'OPEN')) throw new Error('that car is already out');
      const trip = {
        id: 'trip-' + ++db.seq,
        driverId,
        vehicleId,
        status: 'OPEN',
        startedAt: new Date(),
        endedAt: null,
        startOdoKm: null,
        startOdoPhoto: null,
        endOdoKm: null,
        endOdoPhoto: null,
        adminStartAt: null,
      };
      db.trips.push(trip);
      const car = db.vehicles.find((v) => v.id === vehicleId);
      car.status = 'IN_USE';
      if (driver.status) driver.status = 'ON_TRIP';
      return trip;
    },
    cancelForDriver: async (tripId: string, driverId: string) => {
      calls.push(['cancelForDriver', tripId, driverId]);
      const trip = db.trips.find((t) => t.id === tripId);
      if (!trip || trip.driverId !== driverId) throw new Error('no such trip');
      trip.status = 'CANCELLED';
      db.vehicles.find((v) => v.id === trip.vehicleId).status = 'AVAILABLE';
      db.drivers.find((d) => d.id === driverId).status = 'AVAILABLE';
      return trip;
    },
  };

  const leg = (which: 'start' | 'end') => async (tripId: string, input: any) => {
    const trip = db.trips.find((t) => t.id === tripId);
    if (!trip) throw new Error('no such trip');
    if (trip.status !== 'OPEN') throw new Error('trip is ' + trip.status);
    if (input.km != null) {
      const low = which === 'start' ? 0 : trip.startOdoKm ?? 0;
      if (Number(input.km) < low) throw new Error(`the return reading cannot be less than the departure (${low} km)`);
      trip[which + 'OdoKm'] = Number(input.km);
    }
    if (input.photo) trip[which + 'OdoPhoto'] = `/uploads/ferry/${tripId}-${which}.jpg`;
    const complete = which === 'end' ? trip[which + 'OdoKm'] != null : trip[which + 'OdoKm'] != null && !!trip[which + 'OdoPhoto'];
    if (complete && which === 'end') {
      trip.status = 'CLOSED';
      trip.endedAt = new Date();
      db.vehicles.find((v) => v.id === trip.vehicleId).status = 'AVAILABLE';
      db.drivers.find((d) => d.id === trip.driverId).status = 'AVAILABLE';
    }
    return { complete };
  };
  ferry.attachStart = leg('start');
  ferry.attachEnd = leg('end');
  const LATE_MS = 30 * 60_000;
  const closedTrips = (driverId: string) =>
    db.trips
      .filter((t) => t.driverId === driverId && t.status === 'CLOSED' && t.endOdoKm != null)
      .sort((a, b) => (b.endedAt?.getTime?.() ?? 0) - (a.endedAt?.getTime?.() ?? 0));
  const latestNoPhoto = (driverId: string) =>
    closedTrips(driverId).find((t) => !t.endOdoPhoto && !!t.endedAt && Date.now() - t.endedAt.getTime() <= LATE_MS);
  const latestClosed = (driverId: string) => closedTrips(driverId)[0];
  ferry.hasLateEndPhoto = async (driverId: string) => !!latestNoPhoto(driverId);
  ferry.attachLateEndPhoto = async (driverId: string, photo: any) => {
    calls.push(['attachLateEndPhoto', driverId, photo?.buffer?.length]);
    const noPhoto = latestNoPhoto(driverId);
    const t = noPhoto ?? latestClosed(driverId);
    if (!t) return { state: 'NO_TRIP' };
    const car = db.vehicles.find((v) => v.id === t.vehicleId);
    const base = { tripId: t.id, vehicleNo: car?.vehicleNo, endOdoKm: t.endOdoKm };
    if (!noPhoto) return { state: t.endOdoPhoto ? 'ALREADY' : 'EXPIRED', ...base };
    if (db.lateSameAsStart) return { state: 'SAME_PHOTO', ...base };
    t.endOdoPhoto = `/uploads/ferry/${t.id}-late.jpg`;
    return { state: 'READY', ...base };
  };
  return ferry;
}

function makeHarness(seed: (db: any) => void) {
  const db = makeDb();
  seed(db);
  const ferry = makeFerry(db);
  const sent: any[] = [];
  const cleanup: string[] = [];
  const cleanupCalls: any[] = [];
  const ageLimited = new Set<number>();
  let msgSeq = 0;
  const telegram: any = {
    ferryRef: null,
    sendRaw: async (chatId: string, text: string, extra: any = {}) => {
      sent.push({ chatId, text, extra });
      return true;
    },
    sendRawReturningId: async (chatId: string, text: string, extra: any = {}) => {
      const messageId = ++msgSeq;
      sent.push({ chatId, text, extra, messageId });
      return messageId;
    },
    cleanupApi: async () => async (method: string, payload: any) => {
      cleanupCalls.push({ method, ...payload });
      if (method === 'deleteMessage' && ageLimited.has(Number(payload.message_id))) {
        return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
      }
      return { ok: true, result: true };
    },
    mirrorToUser: async () => undefined,
    discardDanglingCarPendingForDriver: async (driverId: string) => {
      cleanup.push(driverId);
    },
  };
  const permissions: any = { usersWithPermissions: async () => ['admin-1'] };
  const notifications: any = {
    notifyMany: async (userIds: string[], n: any) => {
      db.notifications.push({ userIds, ...n });
      return [];
    },
  };
  const build = () => new FerryTelegramService(db.prisma, ferry, telegram, notifications, permissions);
  const bot = build();
  bot.wire();
  return { db, ferry, telegram, notifications, bot, build, sent, cleanup, cleanupCalls, ageLimited, last: () => sent[sent.length - 1] };
}

async function main() {
  // ---- who may use /ferry (the chat binding IS the authorisation, R30) ----
  await test('a chat with no driver binding is refused', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    const handled = await h.bot.handleCommand('0000'); // nobody is bound to this chat
    assert.strictEqual(handled, true);
    assert.match(h.last().text, /ယာဉ်မောင်း အကောင့်သာ/);
    assert.strictEqual(h.sent.length, 1);
  });

  await test('an ON_LEAVE or INACTIVE driver cannot start', async () => {
    for (const status of ['ON_LEAVE', 'INACTIVE']) {
      const h = makeHarness((db) => {
        db.driver(CHAT, { status });
        db.car('CAR-1');
      });
      await h.bot.handleCommand(CHAT);
      assert.match(h.last().text, /⛔/);
      assert.match(h.last().text, /မစနိုင်ပါ/);
      assert.strictEqual(h.sent.length, 1, 'no picker for ' + status);
    }
  });

  // ---- P3: pick → start photo/number ----
  await test('the picker lists only free cars, sorted, and no car means a clear message', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-2');
      db.car('CAR-1');
      db.car('CAR-3', { status: 'IN_USE' });
      db.car('CAR-4', { status: 'OUT_OF_SERVICE' });
    });
    await h.bot.handleCommand(CHAT);
    const rows = h.last().extra.reply_markup.inline_keyboard;
    // CAR-3 is IN_USE only because it is booked for a later car trip — it is
    // standing in the yard and must be offered (audit P1-2); CAR-4 is off the road.
    assert.deepStrictEqual(rows.map((r: any[]) => r[0].callback_data), [
      'ferry:pick:veh-CAR-1',
      'ferry:pick:veh-CAR-2',
      'ferry:pick:veh-CAR-3',
    ]);

    const empty = makeHarness((db) => db.driver(CHAT));
    await empty.bot.handleCommand(CHAT);
    assert.match(empty.last().text, /အားနေသော ကား မရှိပါ/);
  });

  // ---- W2: one driver, one trip — a live car trip blocks the ferry picker/pick ----
  await test('W2: /ferry hides the picker while a car trip is out, and names the doc + car in Burmese', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.liveCar = {
      id: 'car-live', driverId: 'drv-' + CHAT, releasedAt: null, driverBackAtOfficeAt: null,
      endOdoAt: null, startOdoKm: 1000, startOdoAt: new Date(), driverArrivedAt: new Date(),
      pendingOdoStage: null, trip: { status: 'STARTED' },
      request: { docNumber: 'CAR-202612-0105' }, vehicle: { vehicleNo: '5P8390' },
    };
    await h.bot.handleCommand(CHAT);
    assert.strictEqual(h.sent.length, 1, 'one guided message, no picker');
    assert.ok(!h.last().extra.reply_markup, 'no ferry picker while the car trip is open');
    assert.match(h.last().text, /CAR-202612-0105/);
    assert.match(h.last().text, /5P8390/);
    assert.match(h.last().text, /Back at Office/);
    assert.ok(h.last().text.includes('/ferry'));
    assert.ok(!/is on a car assignment/i.test(h.last().text), 'no raw English guard');
    assert.strictEqual(h.ferry.calls.length, 0, 'FerryService.startForDriver is not called');
  });

  await test('W2: a Noted/Ready car assignment that has not left is not offered for /ferry', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.liveCar = {
      id: 'car-held', driverId: 'drv-' + CHAT, releasedAt: null, driverBackAtOfficeAt: null,
      endOdoAt: null, startOdoKm: null, startOdoAt: null, driverArrivedAt: null,
      pendingOdoStage: null, trip: { status: 'NOT_STARTED' },
      request: { docNumber: 'CAR-202612-0106' }, vehicle: { vehicleNo: '2P2942' },
    };
    await h.bot.handleCommand(CHAT);
    assert.ok(!h.last().extra.reply_markup, 'no picker before the held assignment is released');
    assert.match(h.last().text, /CAR-202612-0106/);
    assert.match(h.last().text, /Administration/);
    assert.match(h.last().text, /သတ်မှတ်ထားဆဲ/);
    assert.strictEqual(h.ferry.calls.length, 0);
  });

  await test('W2: an old picker card cannot start a ferry trip while a car trip is live', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.liveCar = {
      id: 'car-live', driverId: 'drv-' + CHAT, releasedAt: null, driverBackAtOfficeAt: null,
      endOdoAt: null, startOdoKm: 1000, startOdoAt: new Date(), driverArrivedAt: new Date(),
      pendingOdoStage: null, trip: { status: 'STARTED' },
      request: { docNumber: 'CAR-202612-0105' }, vehicle: { vehicleNo: '5P8390' },
    };
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.strictEqual(h.ferry.calls.length, 0, 'startForDriver is never reached');
    assert.match(h.last().text, /CAR-202612-0105/);
    assert.match(h.last().text, /Back at Office/);
    assert.ok(h.last().text.includes('/ferry'));
  });

  await test('W2: an open ferry trip blocks a second pick from an old card', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    const started = h.ferry.calls.filter((c) => c[0] === 'startForDriver').length;
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.strictEqual(h.ferry.calls.filter((c) => c[0] === 'startForDriver').length, started, 'no second trip started');
    assert.match(h.last().text, /မပိတ်ရသေးသော ဖယ်ရီခရီးစဉ်/);
  });

  await test('W2: an old RETURNING leg blocks /ferry before the picker and gives Burmese guidance', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.returningLeg = {
      id: 'leg-old', driverId: 'drv-' + CHAT, status: 'RETURNING', driverBackAtOfficeAt: null,
    };
    await h.bot.handleCommand(CHAT);
    assert.strictEqual(h.sent.length, 1, 'one guided message, no picker');
    assert.ok(!h.last().extra.reply_markup, 'no ferry picker while the old car is returning');
    assert.match(h.last().text, /ကားအဟောင်း/);
    assert.match(h.last().text, /Back at Office/);
    assert.ok(h.last().text.includes('/ferry'));
    assert.strictEqual(h.ferry.calls.length, 0, 'FerryService.startForDriver is not called');
  });

  await test('W2: a stale ferry:pick callback is blocked while the old car leg is RETURNING', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.returningLeg = {
      id: 'leg-old', driverId: 'drv-' + CHAT, status: 'RETURNING', driverBackAtOfficeAt: null,
    };
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.strictEqual(h.ferry.calls.length, 0, 'startForDriver is never reached');
    assert.match(h.last().text, /ကားအဟောင်း/);
    assert.match(h.last().text, /Back at Office/);
  });

  await test('W2: a successful ferry start clears dangling car pending captures for the driver', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.deepStrictEqual(h.cleanup, ['drv-' + CHAT], 'dangling car pending cleared after startForDriver');
  });

  await test('W2: a service-level English guard is translated for the driver', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.ferry.startForDriver = async () => {
      throw new Error('Driver 4242 is still bringing an old car back to the office — finish that first');
    };
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.match(h.last().text, /ကားအဟောင်းကို ရုံးသို့ ပြန်ပို့ရန်/);
    assert.ok(!/still bringing/i.test(h.last().text), 'no raw English service guard');
  });

  await test('the pick opens the row and takes the car; the photo and number arrive in either order', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.strictEqual(h.last().text, 'Vehicle CAR-1 ကို ရွေးလိုက်ပါပြီ။ Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ');
    const trip = () => h.db.trips[0];
    assert.strictEqual(trip().status, 'OPEN');
    assert.strictEqual(h.db.vehicles[0].status, 'IN_USE');

    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /ဂဏန်း/, 'a photo alone asks for the number');
    assert.strictEqual(trip().startOdoKm, null, 'no reading yet (D2)');

    await h.bot.handleText(CHAT, '45,210');
    assert.strictEqual(trip().startOdoKm, 45210);
    assert.match(h.last().text, /မှတ်တမ်းတင်ပြီး/);
    assert.match(h.last().text, /45,210 km/);

    // number-first is equally fine
    const h2 = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h2.bot.handleCommand(CHAT);
    await h2.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h2.bot.handleText(CHAT, '7000');
    assert.strictEqual(h2.last().text, 'ဂဏန်း 7,000 မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ', 'the number is kept and a new photo is asked for');
    assert.strictEqual(h2.db.trips[0].startOdoKm, 7000);
    // a second bare number while the photo is still missing repeats the same message
    await h2.bot.handleText(CHAT, '7000');
    assert.strictEqual(h2.last().text, 'ဂဏန်း 7,000 မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ');
    assert.strictEqual(h2.db.trips[0].startOdoPhoto, null);
    await h2.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h2.last().text, /မှတ်တမ်းတင်ပြီး/);
    assert.strictEqual(h2.db.trips[0].startOdoKm, 7000, 'the earlier number is not thrown away');
  });

  await test('a photo with the number as its caption records both halves at once, with no re-ask', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 180010);
    const trip = h.db.trips[0];
    assert.strictEqual(trip.startOdoKm, 180010, 'the caption is the departure reading');
    assert.ok(trip.startOdoPhoto, 'and the photo is kept with it');
    assert.match(h.last().text, /180,010 km/);
    assert.doesNotMatch(h.last().text, /ရိုက်ထည့်ပါ/, 'the driver is not asked to type the number he already sent');

    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 180145);
    assert.strictEqual(trip.endOdoKm, 180145);
    assert.strictEqual(trip.status, 'CLOSED');
    assert.ok(trip.endedAt, 'the return caption + photo closes the trip');
    assert.strictEqual(h.db.vehicles[0].status, 'AVAILABLE');
    assert.doesNotMatch(h.last().text, /ရိုက်ထည့်ပါ/);
  });

  await test('a photo without a caption still asks for the number (the old path is intact)', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, null);
    assert.strictEqual(h.db.trips[0].startOdoKm, null);
    assert.match(h.last().text, /ဂဏန်း/);
  });

  await test('the Administration card is claimed once and never re-sent', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');
    assert.strictEqual(h.db.notifications.length, 1);
    assert.strictEqual(h.db.notifications[0].type, 'FERRY_STARTED');
    assert.match(h.db.notifications[0].title, /CAR-1/);
    assert.ok(h.db.trips[0].adminStartAt, 'the claim marks the row');

    // a second run of the same claim path cannot send again
    await h.bot.handleCommand(CHAT);
    assert.strictEqual(h.db.notifications.length, 1);
  });

  // ---- P4: one /ferry for the return leg ----
  await test('R21: an unfinished start is resumed, never turned into a return', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    // startOdoKm still missing
    await h.bot.handleCommand(CHAT);
    assert.match(h.last().text, /ဂဏန်း/);
    assert.doesNotMatch(h.last().text, /🏁/);
  });

  await test('/ferry with a complete start shows the return card (no picker), and the typed return number alone closes the trip', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');

    await h.bot.handleCommand(CHAT);
    const card = h.last().text;
    assert.match(card, /🏁 ရုံးပြန်ရောက် — CAR-1/);
    assert.strictEqual((card.match(/🏁 ရုံးပြန်ရောက်/g) ?? []).length, 1, 'return card repeats the head only once');
    assert.match(card, /📷 CAR-1 ရဲ့ End Odometer ဓာတ်ပုံ\/ဂဏန်း ပို့ပါ/);
    assert.ok(!h.last().extra.reply_markup, 'no picker on the return card');

    await h.bot.handleText(CHAT, '45268');
    assert.strictEqual(h.db.trips[0].endOdoKm, 45268);
    assert.strictEqual(h.db.trips[0].status, 'CLOSED', 'the typed return number closes the trip');
    assert.match(h.last().text, /<b>Start<\/b> <b>45,210<\/b> → <b>End<\/b> <b>45,268<\/b> km/);
  });

  await test('the return card names the vehicle when the return photo is already on the row and only the number is missing', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 45210);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.strictEqual(h.db.trips[0].endOdoKm, null);

    await h.bot.handleCommand(CHAT);
    const card = h.last().text;
    assert.match(card, /🏁 ရုံးပြန်ရောက် — CAR-1/);
    assert.match(card, /🔢 CAR-1 ရဲ့ End Odometer ဂဏန်းကို ရိုက်ထည့်ပါ/);
    assert.strictEqual((card.match(/🏁 ရုံးပြန်ရောက်/g) ?? []).length, 1, 'return card repeats the head only once');
  });

  await test('the return photo closes the trip, frees the car and the driver, and sends no card', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');
    const cards = h.db.notifications.length;

    await h.bot.handleCommand(CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /🔢 CAR-1 ရဲ့ End Odometer ဂဏန်းကို ရိုက်ထည့်ပါ/, 'photo-first asks for the number with the vehicle');
    assert.strictEqual(h.db.trips[0].status, 'OPEN');

    await h.bot.handleText(CHAT, '45268');
    assert.strictEqual(h.db.trips[0].status, 'CLOSED');
    assert.ok(h.db.trips[0].endedAt);
    assert.match(h.last().text, /<b>Start<\/b> <b>45,210<\/b> → <b>End<\/b> <b>45,268<\/b> km/);
    assert.match(h.last().text, /58 km/);
    assert.strictEqual(h.db.vehicles[0].status, 'AVAILABLE');
    assert.strictEqual(h.db.drivers[0].status, 'AVAILABLE');
    assert.strictEqual(h.db.notifications.length, cards, 'a return never sends the start card');
  });

  await test('a caption number finishes a leg whose photo is already on the row (start)', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    // photo first, without a number
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.strictEqual(h.db.trips[0].startOdoKm, null);
    // a second photo carries the number as its caption — it must be used, not dropped
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 45210);
    assert.strictEqual(h.db.trips[0].startOdoKm, 45210, 'the caption is the start number');
    assert.match(h.last().text, /45,210 km/);
    assert.doesNotMatch(h.last().text, /ဂဏန်း မရောက်သေးပါ/, 'the driver is not told the number is missing');
  });

  await test('a caption number finishes a return leg whose photo is already on the row', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 45210); // start complete
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }); // return photo, no number
    assert.strictEqual(h.db.trips[0].endOdoKm, null);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 45266);
    assert.strictEqual(h.db.trips[0].endOdoKm, 45266, 'the caption is the return number');
    assert.strictEqual(h.db.trips[0].status, 'CLOSED');
  });

  await test('a second return photo asks for the number instead of staying silent', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');

    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /🔢 CAR-1 ရဲ့ End Odometer ဂဏန်းကို ရိုက်ထည့်ပါ/, 'the first return photo asks for the number with the vehicle');
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /🔢 CAR-1 ရဲ့ End Odometer ဂဏန်းကို ရိုက်ထည့်ပါ/, 'a second one still asks for it — never silence');
    assert.strictEqual(h.db.trips[0].status, 'OPEN');
  });

  await test('retyping the return number after a photo still closes on the number', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');

    await h.bot.handleText(CHAT, '45268');
    assert.match(h.last().text, /<b>Start<\/b> <b>45,210<\/b> → <b>End<\/b> <b>45,268<\/b> km/, 'the number closes and confirms');
    assert.strictEqual(h.db.trips[0].endOdoKm, 45268, 'the recorded number');
    assert.strictEqual(h.db.trips[0].status, 'CLOSED');
    await h.bot.handleText(CHAT, '45269');
    assert.strictEqual(h.db.trips[0].endOdoKm, 45268, 'a closed trip is not overwritten');
  });

  await test('a return below the departure is refused and the trip stays open', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');
    await h.bot.handleText(CHAT, '100');
    assert.match(h.last().text, /⛔ .*စထွက်ချိန် odometer ဂဏန်း.*ထက် နည်းနေပါသည်/);
    assert.ok(!/cannot be less than/i.test(h.last().text), 'no raw English ferry guard');
    assert.strictEqual(h.db.trips[0].status, 'OPEN');
    assert.strictEqual(h.db.trips[0].endOdoKm, null);
  });

  await test('a START below the last recorded return uses the shared template with Vehicle Number and both numbers', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('YGN-5678');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-YGN-5678', CHAT);
    const realStart = h.ferry.attachStart;
    const belowMsg =
      'Departure reading (19,000 km) is below the last recorded return of YGN-5678 (20,000 km on 2026-12-31) — check the number, or correct that earlier entry first';
    h.ferry.attachStart = async () => {
      throw new Error(belowMsg);
    };
    await h.bot.handleText(CHAT, '19000');
    const text = h.last().text;
    assert.ok(text.includes('နောက်ဆုံး Odometer ဂဏန်းက 20,000 ဖြစ်ပါသည်'), text);
    assert.ok(text.includes('Vehicle YGN-5678'), text);
    assert.ok(text.includes('အခု ပို့ထားတာက 19,000 ဖြစ်ပြီး 20,000 ထက် နည်းနေပါသည်'), text);
    assert.ok(text.includes('လက်ရှိ Odometer Photo'), text);
    assert.ok(text.startsWith('⚠️'), 'not wrapped in the generic ferryError');
    assert.ok(!/below the last recorded return of/i.test(text), 'no raw English guard');
    assert.strictEqual(h.db.trips[0].status, 'OPEN');

    const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
    h.bot.tplCache = { ...DEFAULT_DRIVER_TEMPLATES, rejectBelowLastReturn: 'CUSTOM {vehicleNo} · {last} > {km} · {lastReturnDate}' };
    h.bot.tplCheck = Date.now() + 600_000;
    await h.bot.handleText(CHAT, '19000');
    assert.strictEqual(h.last().text, 'CUSTOM YGN-5678 · 20,000 > 19,000 · 2026-12-31');
    h.ferry.attachStart = realStart;
  });

  await test('a restart loses nothing: a new instance resumes from the row (and bare messages work)', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');
    await h.bot.handleText(CHAT, '45268'); // the return number, before the crash
    assert.strictEqual(h.db.trips[0].status, 'CLOSED', 'the typed number already closed it');

    const restarted = h.build(); // no in-memory state at all
    restarted.wire();
    assert.strictEqual(h.db.trips[0].status, 'CLOSED', 'a restart loses nothing: the close is on the row');
    assert.strictEqual(h.db.trips[0].endOdoKm, 45268);
  });

  await test('a trip open 12 h+ shows its duration and a ✖️ that only its own driver can use', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.driver(OTHER_CHAT, { name: 'Other' });
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');
    h.db.trips[0].startedAt = new Date(Date.now() - 13 * 3_600_000);

    await h.bot.handleCommand(CHAT);
    assert.match(h.last().text, /13 နာရီကြာ/);
    const button = h.last().extra.reply_markup.inline_keyboard[0][0];
    assert.strictEqual(button.callback_data, 'ferry:cancel:trip-1');

    assert.strictEqual(await h.bot.handleCallback(button.callback_data, OTHER_CHAT), false);
    assert.strictEqual(h.db.trips[0].status, 'OPEN', 'another driver cannot cancel it');

    await h.bot.handleCallback(button.callback_data, CHAT);
    assert.strictEqual(h.db.trips[0].status, 'CANCELLED');
    assert.match(h.last().text, /ပယ်ဖျက်ပြီး/);
    assert.strictEqual(h.db.vehicles[0].status, 'AVAILABLE');
  });

  // ---- /cancel and the poll loop's routing ----
  await test('/cancel frees the car and clears the trip, so the next start is not blocked', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.strictEqual(h.db.vehicles[0].status, 'IN_USE');
    await h.bot.handleText(CHAT, '/cancel');
    assert.strictEqual(h.db.trips[0].status, 'CANCELLED');
    assert.strictEqual(h.db.vehicles[0].status, 'AVAILABLE');

    // the car is offered again, and a new trip can start
    await h.bot.handleCommand(CHAT);
    assert.ok(h.last().extra.reply_markup, 'the picker is back');
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.strictEqual(h.db.trips[1].status, 'OPEN');
  });

  await test('/cancel after a complete start points at the return leg instead of discarding the reading', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    await h.bot.handleText(CHAT, '45210');
    assert.strictEqual(h.db.trips[0].startOdoKm, 45210, 'the start is complete');

    await h.bot.handleText(CHAT, '/cancel');
    assert.strictEqual(h.db.trips[0].status, 'OPEN', 'the trip and its readings survive');
    assert.match(h.last().text, /ရုံးပြန်ရောက်/, 'the driver is told how to finish it');
    assert.strictEqual(h.db.vehicles[0].status, 'IN_USE', 'the car stays with the trip');

    // the ✖️ on the 12 h card is still a deliberate cancel
    assert.strictEqual(await h.bot.handleCancel(CHAT), true);
    assert.strictEqual(h.db.trips[0].status, 'CANCELLED');
  });

  await test('hasOpenTrip is what the poll loop asks before routing a photo/number here (R2)', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    assert.strictEqual(await h.bot.hasOpenTrip(CHAT), false);
    assert.strictEqual(await h.bot.hasOpenTrip('no-such-chat'), false);
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    assert.strictEqual(await h.bot.hasOpenTrip(CHAT), true);
    await h.bot.handleText(CHAT, '/cancel');
    assert.strictEqual(await h.bot.hasOpenTrip(CHAT), false, 'a cancelled trip is no longer open');
  });

  await test('an open ferry photo is not swallowed by the car auto-odo NOTED_FIRST block', async () => {
    const calls: any[] = [];
    const marks: any[] = [];
    const ferryPhotos: any[] = [];
    const prisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
      driver: {
        findFirst: async (args: any) => (args?.where?.telegramChatId ? { id: 'drv-ferry' } : null),
      },
      carAssignment: {
        findMany: async (args: any) => {
          if (!args?.where?.driverId) return [];
          return [{
            id: 'as-car', driverId: 'drv-ferry', requestId: 'req-car',
            releasedAt: null, driverBackAtOfficeAt: null, driverNotedAt: null,
            driverArrivedAt: null, departedAt: null, startOdoKm: null, endOdoKm: null,
            assignedAt: new Date(),
            request: {
              docNumber: 'CAR-202612-0106', status: 'IN_PROGRESS',
              carRequest: { endDate: new Date(Date.now() + 24 * 3600_000), sharedTripId: null },
            },
          }];
        },
        findUnique: async () => null,
      },
      telegramInboundMessage: { findFirst: async () => null },
    };
    withTelegramConfig(prisma);
    const svc: any = new TelegramService(
      prisma, { log: async () => undefined } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    svc.inbound = {
      capture: async () => ({ id: 'row-1', announcementId: null }),
      markHandled: async (id: string, by: string) => { marks.push([id, by]); },
    };
    svc.ferryRef = {
      handleCommand: async () => false,
      handleCallback: async () => false,
      handleText: async () => false,
      handleCancel: async () => false,
      hasOpenTrip: async () => true,
      handlePhoto: async (chatId: string, photo: any, captionKm?: number | null) => {
        ferryPhotos.push({ chatId, size: photo.buffer.length, captionKm });
        return true;
      },
    };
    bindTelegramApi(svc, calls, { fileBytes: Buffer.from('ferry-return-photo') });
    await dispatchUpdate(svc, photoUpdate(CHAT, 'file-180749', '180749', { message_id: 13492 }));
    assert.strictEqual(ferryPhotos.length, 1, 'the open ferry handler receives the photo');
    assert.strictEqual(ferryPhotos[0].captionKm, 180749, 'the caption number reaches the ferry handler');
    assert.strictEqual(ferryPhotos[0].chatId, CHAT);
    assert.deepStrictEqual(marks, [['row-1', 'ODOMETER']], 'the inbound row is marked handled once');
  });

  await test('W3: a late ferry photo with no open trip falls to the late handler, never re-arms a closed car trip', async () => {
    const calls: any[] = [];
    const marks: any[] = [];
    const latePhotos: any[] = [];
    let carUpdates = 0;
    const prisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
      driver: {
        findFirst: async (args: any) => (args?.where?.telegramChatId ? { id: 'drv-ferry' } : null),
      },
      carAssignment: {
        findMany: async () => [],
        findFirst: async () => null,
        findUnique: async () => null,
        update: async () => { carUpdates++; return {}; },
        updateMany: async () => { carUpdates++; return { count: 0 }; },
      },
      telegramInboundMessage: { findFirst: async () => null },
    };
    withTelegramConfig(prisma);
    const svc: any = new TelegramService(
      prisma, { log: async () => undefined } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    svc.inbound = {
      capture: async () => ({ id: 'row-late', announcementId: null }),
      markHandled: async (id: string, by: string) => { marks.push([id, by]); },
    };
    svc.ferryRef = {
      handleCommand: async () => false,
      handleCallback: async () => false,
      handleText: async () => false,
      handleCancel: async () => false,
      hasOpenTrip: async () => false,
      handlePhoto: async () => false,
      hasLatePhoto: async () => true,
      handleLatePhoto: async (chatId: string, photo: any) => {
        latePhotos.push({ chatId, size: photo.buffer.length });
        return true;
      },
    };
    bindTelegramApi(svc, calls, { fileBytes: Buffer.from('late-ferry-return-photo') });
    await dispatchUpdate(svc, photoUpdate(CHAT, 'file-late', undefined, { message_id: 13493 }));
    assert.strictEqual(latePhotos.length, 1, 'the late ferry handler receives the photo');
    assert.strictEqual(latePhotos[0].chatId, CHAT);
    assert.strictEqual(carUpdates, 0, 'no closed car trip is re-armed or updated');
    assert.deepStrictEqual(marks, [['row-late', 'ODOMETER']], 'late photo inbound marked handled');
  });

  await test('W3: a live car trip photo is not sent to an old CLOSED ferry trip (no expired reply, CAR-202612-0237)', async () => {
    const calls: any[] = [];
    const marks: any[] = [];
    const latePhotos: any[] = [];
    let carUpdates = 0;
    const liveRow = {
      id: 'asg-live', driverId: 'drv-ferry', requestId: 'req-live', releasedAt: null,
      driverBackAtOfficeAt: null, driverNotedAt: new Date(), driverArrivedAt: new Date(),
      departedAt: new Date(), startOdoKm: 341920, startOdoAt: new Date(), endOdoKm: null, endOdoAt: null,
      pendingOdoStage: null, estimatedReturnAt: null, requesterDelayUntil: null, assignedAt: new Date(),
      trip: { status: 'STARTED' },
      request: {
        docNumber: 'CAR-202612-0237', status: 'IN_PROGRESS',
        carRequest: { endDate: new Date(Date.now() + 24 * 60 * 60_000), sharedTripId: null },
      },
    };
    const prisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
      driver: {
        findFirst: async (args: any) => (args?.where?.telegramChatId ? { id: 'drv-ferry' } : null),
      },
      carAssignment: {
        findMany: async () => [liveRow],
        findFirst: async () => null,
        findUnique: async () => null,
        update: async () => { carUpdates++; return {}; },
        updateMany: async () => { carUpdates++; return { count: 0 }; },
      },
      telegramInboundMessage: { findFirst: async () => null },
    };
    withTelegramConfig(prisma);
    const svc: any = new TelegramService(
      prisma, { log: async () => undefined } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    svc.inbound = {
      capture: async () => ({ id: 'row-live-car', announcementId: null }),
      markHandled: async (id: string, by: string) => { marks.push([id, by]); },
    };
    svc.ferryRef = {
      handleCommand: async () => false,
      handleCallback: async () => false,
      handleText: async () => false,
      handleCancel: async () => false,
      hasOpenTrip: async () => false,
      handlePhoto: async () => false,
      hasLatePhoto: async () => false,
      handleLatePhoto: async (chatId: string, photo: any) => {
        latePhotos.push({ chatId, size: photo.buffer.length });
        return true;
      },
    };
    bindTelegramApi(svc, calls, { fileBytes: Buffer.from('car-dashboard-photo') });
    await dispatchUpdate(svc, photoUpdate(CHAT, 'file-car', undefined, { message_id: 13494 }));
    assert.strictEqual(latePhotos.length, 0, 'the old ferry late handler is not called');
    assert.strictEqual(calls.filter((c) => c.method === 'sendMessage').length, 0, 'no ferry expired message is sent');
    assert.strictEqual(marks.length, 0, 'the photo stays unowned for the live car capture');
    assert.strictEqual(carUpdates, 0, 'no car capture row is re-armed');
  });

  await test('W5: ferry preflight keys are editable defaults and used by the ferry bot', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { DEFAULT_DRIVER_TEMPLATES } = require('../src/settings/driver-templates');
    const keys = [
      'ferryLiveCarBlock', 'ferryCarHeldBlock', 'ferryOldLegBlock', 'ferryOpenTripBlock',
      'ferryLatePhotoAttached', 'ferryLatePhotoExpired', 'ferryLatePhotoAlready',
      'ferryLatePhotoSamePhoto', 'ferryLatePhotoNoMatch',
    ];
    for (const k of keys) assert.ok(typeof (DEFAULT_DRIVER_TEMPLATES as any)[k] === 'string' && (DEFAULT_DRIVER_TEMPLATES as any)[k].length > 0, `${k} has a default`);
    const dto = fs.readFileSync(path.join(__dirname, '../src/settings/settings.controller.ts'), 'utf8');
    const bot = fs.readFileSync(path.join(__dirname, '../src/cars/ferry-telegram.service.ts'), 'utf8');
    const fe = path.join(process.env.FE_SRC || path.join(__dirname, '..', '..', 'frontend', 'src'), 'pages', 'Settings.tsx');
    const settings = fs.readFileSync(fe, 'utf8');
    for (const k of keys) {
      assert.ok(dto.includes(k + '?:'), `${k} in DTO`);
      assert.ok(settings.includes(k), `${k} in Settings editor`);
      assert.ok(bot.includes(k), `${k} used by ferry bot`);
    }
  });

  await test('W5: a document sent while an open ferry trip waits for a photo gets a clear send-as-Photo reply', async () => {
    const calls: any[] = [];
    const marks: any[] = [];
    let photoCalls = 0;
    const prisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
    };
    withTelegramConfig(prisma);
    const svc: any = new TelegramService(
      prisma, { log: async () => undefined } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    svc.inbound = {
      capture: async () => ({ id: 'row-doc', announcementId: null }),
      markHandled: async (id: string, by: string) => { marks.push([id, by]); },
    };
    svc.ferryRef = {
      handleCommand: async () => false,
      handleCallback: async () => false,
      handleText: async () => false,
      handleCancel: async () => false,
      hasOpenTrip: async () => true,
      handlePhoto: async () => { photoCalls++; return true; },
    };
    bindTelegramApi(svc, calls);
    await dispatchUpdate(svc, documentUpdate(CHAT, 'dashboard.pdf', { caption: '180749', message_id: 13500 }));
    const sent = calls.filter((c: any) => c.method === 'sendMessage').map((c: any) => String(c.payload?.text ?? ''));
    assert.ok(sent.some((t: string) => t.includes('Document') && t.includes('Photo')), 'clear Burmese send-as-Photo guidance');
    assert.strictEqual(photoCalls, 0, 'document is not passed to the ferry photo capture');
    assert.deepStrictEqual(marks, [['row-doc', 'ODOMETER']], 'inbound document marked handled');
  });

  await test('W5: a document sent inside the W3 late-photo window gets a clear send-as-Photo reply', async () => {
    const calls: any[] = [];
    const marks: any[] = [];
    let photoCalls = 0;
    const prisma: any = {
      systemSetting: { findMany: async () => [], findUnique: async () => null },
    };
    withTelegramConfig(prisma);
    const svc: any = new TelegramService(
      prisma, { log: async () => undefined } as any,
      { usersWithPermissions: async () => [] } as any,
      { publish: () => undefined } as any,
    );
    svc.inbound = {
      capture: async () => ({ id: 'row-late-doc', announcementId: null }),
      markHandled: async (id: string, by: string) => { marks.push([id, by]); },
    };
    svc.ferryRef = {
      handleCommand: async () => false,
      handleCallback: async () => false,
      handleText: async () => false,
      handleCancel: async () => false,
      hasOpenTrip: async () => false,
      handlePhoto: async () => { photoCalls++; return true; },
      hasLatePhoto: async () => true,
      handleLatePhoto: async () => { photoCalls++; return true; },
    };
    bindTelegramApi(svc, calls);
    await dispatchUpdate(svc, documentUpdate(CHAT, 'return-dashboard.pdf', { caption: '45268', message_id: 13501 }));
    const sent = calls.filter((c: any) => c.method === 'sendMessage').map((c: any) => String(c.payload?.text ?? ''));
    assert.ok(sent.some((t: string) => t.includes('Document') && t.includes('Photo')), 'clear Burmese send-as-Photo guidance');
    assert.strictEqual(photoCalls, 0, 'document is not passed to a late ferry photo capture');
    assert.deepStrictEqual(marks, [['row-late-doc', 'ODOMETER']], 'late document marked handled');
  });

  await test('wire() hands the poll loop all eight hooks', async () => {
    const h = makeHarness((db) => db.driver(CHAT));
    const ref = h.telegram.ferryRef;
    assert.ok(ref);
    for (const key of ['handleCommand', 'handleCallback', 'handlePhoto', 'handleText', 'handleCancel', 'hasOpenTrip', 'handleLatePhoto', 'hasLatePhoto']) {
      assert.strictEqual(typeof ref[key], 'function', key);
    }
  });

  await test('W3: late return photo inside the window attaches and confirms (reading unchanged)', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-late', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
      startedAt: new Date(Date.now() - 3600_000), endedAt: new Date(Date.now() - 5 * 60_000),
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-late-start.jpg',
      endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
    });
    const handled = await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.strictEqual(handled, true);
    assert.match(h.last().text, /ထည့်သွင်းပြီး/);
    assert.match(h.last().text, /CAR-1/);
    assert.match(h.last().text, /45,268 km/);
    assert.match(h.last().text, /မပြောင်းလဲပါ/);
    const t = h.db.trips[0];
    assert.ok(t.endOdoPhoto, 'photo attached');
    assert.strictEqual(t.endOdoKm, 45268, 'number-first reading untouched');
    assert.strictEqual(t.status, 'CLOSED', 'trip stays closed');
  });

  await test('W3: a newer photographed trip does not mask an older no-photo trip in the bot reply', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push(
      {
        id: 'trip-old-gap', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
        startedAt: new Date(Date.now() - 7200_000), endedAt: new Date(Date.now() - 10 * 60_000),
        startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-old-gap-start.jpg',
        endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
      },
      {
        id: 'trip-newer-photo', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
        startedAt: new Date(Date.now() - 1200_000), endedAt: new Date(Date.now() - 2 * 60_000),
        startOdoKm: 45270, startOdoPhoto: '/uploads/ferry/trip-newer-start.jpg',
        endOdoKm: 45290, endOdoPhoto: '/uploads/ferry/trip-newer-end.jpg', adminStartAt: new Date(),
      },
    );
    await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    const older = h.db.trips.find((t: any) => t.id === 'trip-old-gap');
    const newer = h.db.trips.find((t: any) => t.id === 'trip-newer-photo');
    assert.ok(older.endOdoPhoto, 'older no-photo trip receives the late photo');
    assert.strictEqual(older.endOdoKm, 45268);
    assert.strictEqual(newer.endOdoPhoto, '/uploads/ferry/trip-newer-end.jpg', 'newer photo untouched');
    assert.match(h.last().text, /45,268 km/);
    assert.match(h.last().text, /ထည့်သွင်းပြီး/);
  });

  await test('END: a return photo identical to the start photo is refused with a clear resend-new-photo reply', async () => {
    const { SAME_PHOTO_REASON } = require('../src/cars/odometer-capture.service');
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-same-end', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'OPEN',
      startedAt: new Date(Date.now() - 3600_000), endedAt: null,
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-same-end-start.jpg',
      endOdoKm: null, endOdoPhoto: null, adminStartAt: new Date(),
    });
    h.ferry.attachEnd = async () => { throw new Error(SAME_PHOTO_REASON); };
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /ပြန်ရောက်ချိန်/);
    assert.match(h.last().text, /တူနေပါသည်/);
    assert.match(h.last().text, /ဓာတ်ပုံအသစ်/);
    assert.match(h.last().text, /ပြန်ပို့ပါ/);
    assert.ok(!/End Odometer ဂဏန်းကို ရိုက်ထည့်ပါ/.test(h.last().text), 'does not only ask for the number');
  });

  await test('END: closing on the number after a same-photo refusal names the vehicle and asks for a new return photo', async () => {
    const { SAME_PHOTO_REASON } = require('../src/cars/odometer-capture.service');
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-end-msg', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'OPEN',
      startedAt: new Date(Date.now() - 120_000), endedAt: null,
      startOdoKm: 12016, startOdoPhoto: '/uploads/ferry/trip-end-msg-start.jpg',
      endOdoKm: null, endOdoPhoto: null, adminStartAt: new Date(),
      rejectedOdoStage: 'END', rejectedOdoReason: SAME_PHOTO_REASON, rejectedOdoResolvedAt: null,
    });
    await h.bot.handleText(CHAT, '12019');
    const trip = h.db.trips[0];
    assert.strictEqual(trip.status, 'CLOSED');
    assert.strictEqual(trip.endOdoPhoto, null, 'same photo is never the return photo');
    assert.match(h.last().text, /✅ Vehicle CAR-1 အတွက် Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — CAR-1 <b>Start<\/b> <b>12,016<\/b> → <b>End<\/b> <b>12,019<\/b> km \(3 km\)/);
    assert.match(h.last().text, /အရင်ပုံနှင့် တူနေသဖြင့် လက်မခံပါ/);
    assert.match(h.last().text, /ပြန်ရောက် odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ပြန်ပို့ပါ/);
    assert.ok(!/Administration က နောက်မှ တောင်းနိုင်ပါသည်/.test(h.last().text), 'old vague suffix is gone');
    assert.ok(!/ခရီးအသစ် စဖို့ \/ferry ရိုက်ပါ/.test(h.last().text), 'new-trip hint line is no longer appended');
  });

  await test('W3: an old expired gap does not hide the newer photographed ALREADY reply', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push(
      {
        id: 'trip-old-gap', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
        startedAt: new Date(Date.now() - 10800_000), endedAt: new Date(Date.now() - 2 * 3600_000),
        startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-old-gap-start.jpg',
        endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
      },
      {
        id: 'trip-newer-photo', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
        startedAt: new Date(Date.now() - 1200_000), endedAt: new Date(Date.now() - 2 * 60_000),
        startOdoKm: 45270, startOdoPhoto: '/uploads/ferry/trip-newer-start.jpg',
        endOdoKm: 45290, endOdoPhoto: '/uploads/ferry/trip-newer-end.jpg', adminStartAt: new Date(),
      },
    );
    await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /ရှိပြီးဖြစ်ပါသည်/);
    assert.strictEqual(h.db.trips.find((t: any) => t.id === 'trip-old-gap').endOdoPhoto, null);
    assert.strictEqual(h.db.trips.find((t: any) => t.id === 'trip-newer-photo').endOdoPhoto, '/uploads/ferry/trip-newer-end.jpg');
  });

  await test('W3: late return photo after 30 minutes gets a clear expired reply and is not attached', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-old', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
      startedAt: new Date(Date.now() - 3 * 3600_000), endedAt: new Date(Date.now() - 31 * 60_000),
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-old-start.jpg',
      endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
    });
    await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /30 မိနစ်/);
    assert.match(h.last().text, /ကျော်သွားပါပြီ/);
    assert.strictEqual(h.db.trips[0].endOdoPhoto, null, 'expired photo not attached');
    assert.strictEqual(h.db.trips[0].endOdoKm, 45268);
  });

  await test('W3: late return photo on an already-photographed trip replies clearly and does not overwrite', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-photo', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
      startedAt: new Date(Date.now() - 3600_000), endedAt: new Date(Date.now() - 5 * 60_000),
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-photo-start.jpg',
      endOdoKm: 45268, endOdoPhoto: '/uploads/ferry/trip-photo-end.jpg', adminStartAt: new Date(),
    });
    await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /ရှိပြီးဖြစ်ပါသည်/);
    assert.match(h.last().text, /ထပ်ထည့်ခြင်း မပြုပါ/);
    assert.strictEqual(h.db.trips[0].endOdoPhoto, '/uploads/ferry/trip-photo-end.jpg');
  });

  await test('W3: late return photo identical to the start photo replies clearly and is not attached', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
      db.lateSameAsStart = true;
    });
    h.db.trips.push({
      id: 'trip-same', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
      startedAt: new Date(Date.now() - 3600_000), endedAt: new Date(Date.now() - 5 * 60_000),
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-same-start.jpg',
      endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
    });
    await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /စထွက်ချိန် odometer ဓာတ်ပုံနှင့် တူနေ/);
    assert.strictEqual(h.db.trips[0].endOdoPhoto, null, 'same photo not attached');
  });

  await test('W3: wrong driver late photo gets no-trip guidance and cannot touch the other driver’s trip', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.driver(OTHER_CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-other', driverId: 'drv-' + OTHER_CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
      startedAt: new Date(Date.now() - 3600_000), endedAt: new Date(Date.now() - 5 * 60_000),
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-other-start.jpg',
      endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
    });
    await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length });
    assert.match(h.last().text, /ကိုက်ညီသော ဖယ်ရီခရီးစဉ် မတွေ့ပါ/);
    assert.strictEqual(h.db.trips[0].endOdoPhoto, null, 'other driver’s trip untouched');
    assert.strictEqual(await h.bot.hasLatePhoto(OTHER_CHAT), true, 'the real owner still has its window');
  });

  await test('W3: hasLatePhoto marks the W5 document window while it is open', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-doc', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
      startedAt: new Date(Date.now() - 3600_000), endedAt: new Date(Date.now() - 5 * 60_000),
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-doc-start.jpg',
      endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
    });
    assert.strictEqual(await h.bot.hasLatePhoto(CHAT), true);
    h.db.trips[0].endedAt = new Date(Date.now() - 31 * 60_000);
    assert.strictEqual(await h.bot.hasLatePhoto(CHAT), false, 'expired window closes the document hint');
  });

  await test('cleanup: START/END delete driver inputs and bot prompts, keeping only the final END success', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    await h.bot.handleCommand(CHAT); // picker
    const pickerId = h.last().messageId;
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT); // ask start photo
    const askPhotoId = h.last().messageId;
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, null, 101);
    const askNumberId = h.last().messageId;
    await h.bot.handleText(CHAT, '45210', 102); // START completes
    assert.strictEqual(h.db.trips[0].startOdoPhoto, '/uploads/ferry/trip-1-start.jpg', 'stored start photo kept');
    assert.strictEqual(h.db.trips[0].startOdoKm, 45210);
    assert.deepStrictEqual(
      h.cleanupCalls.filter((c) => c.method === 'deleteMessage').map((c) => c.message_id),
      [pickerId, askPhotoId, 101, askNumberId, 102],
      'START completion deletes picker, prompts and driver photo/number',
    );
    const afterStart = h.db.ferryMessages.filter((m) => m.cleanupStatus == null);
    assert.strictEqual(afterStart.length, 1, 'only the START success stays pending');
    assert.strictEqual(afterStart[0].messageId, h.last().messageId);
    assert.match(h.last().text, /မှတ်တမ်းတင်ပြီး/);

    const callsBeforeEnd = h.cleanupCalls.length;
    await h.bot.handleCommand(CHAT); // return card
    const returnCardId = h.last().messageId;
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 45268, 103); // END completes
    const endDeletes = h.cleanupCalls.slice(callsBeforeEnd).filter((c) => c.method === 'deleteMessage').map((c) => c.message_id);
    assert.deepStrictEqual(endDeletes, [afterStart[0].messageId, returnCardId, 103], 'END deletes START success, return card and return photo');
    assert.strictEqual(h.db.trips[0].endOdoPhoto, '/uploads/ferry/trip-1-end.jpg', 'stored end photo kept');
    assert.strictEqual(h.db.trips[0].endOdoKm, 45268);
    assert.strictEqual(h.db.trips[0].startOdoKm, 45210);
    assert.strictEqual(h.db.trips[0].startOdoPhoto, '/uploads/ferry/trip-1-start.jpg');
    const remaining = h.db.ferryMessages.filter((m) => m.cleanupStatus == null);
    assert.strictEqual(remaining.length, 1, 'only the final success remains');
    assert.strictEqual(remaining[0].messageId, h.last().messageId);
    assert.strictEqual(remaining[0].role, 'BOT');
    assert.match(h.last().text, /<b>Start<\/b> <b>45,210<\/b> → <b>End<\/b> <b>45,268<\/b> km/);
    assert.ok(h.db.ferryMessages.filter((m) => m.cleanupStatus === 'DELETED').every((m) => m.deletedAt));
  });

  await test('cleanup: refusals and wrong photos are cleaned at START; old bot is archived and old driver message is left alone', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    const origStart = h.ferry.attachStart;
    h.ferry.attachStart = async (tripId: string, input: any) => {
      if (Number(input.km) === 4000) {
        throw new Error('Departure reading (4,000 km) is below the last recorded return of 45,000 km (45,000 km on 2026-12-31)');
      }
      return origStart(tripId, input);
    };
    await h.bot.handleCommand(CHAT);
    await h.bot.handleCallback('ferry:pick:veh-CAR-1', CHAT);
    const pickerId = h.sent[0].messageId;
    await h.bot.handleText(CHAT, '4000', 101); // refused reading
    assert.match(h.last().text, /နောက်ဆုံး Odometer ဂဏန်းက 45,000/);
    await h.bot.handlePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, null, 102); // start photo
    assert.match(h.last().text, /ဂဏန်း/);
    h.ageLimited.add(pickerId); // picker older than 48 h
    h.ageLimited.add(102); // driver photo older than 48 h
    h.ferry.attachStart = origStart;
    await h.bot.handleText(CHAT, '45210', 103); // START completes
    assert.ok(h.cleanupCalls.some((c) => c.method === 'editMessageText' && Number(c.message_id) === pickerId && c.text === '—'), 'old bot prompt archived to —');
    assert.ok(!h.cleanupCalls.some((c) => c.method === 'editMessageText' && Number(c.message_id) === 102), 'old driver photo is never edited');
    const archived = h.db.ferryMessages.find((m) => m.messageId === pickerId);
    assert.strictEqual(archived.cleanupStatus, 'ARCHIVED');
    const skipped = h.db.ferryMessages.find((m) => m.messageId === 102);
    assert.strictEqual(skipped.cleanupStatus, 'SKIPPED_AGE');
    const remaining = h.db.ferryMessages.filter((m) => m.cleanupStatus == null);
    assert.strictEqual(remaining.length, 1, 'only the START success remains');
    assert.strictEqual(remaining[0].messageId, h.last().messageId);
    assert.strictEqual(h.db.trips[0].startOdoKm, 45210);
  });

  await test('cleanup: late return photo cleans the earlier success and leaves one attached confirmation', async () => {
    const h = makeHarness((db) => {
      db.driver(CHAT);
      db.car('CAR-1');
    });
    h.db.trips.push({
      id: 'trip-late', driverId: 'drv-' + CHAT, vehicleId: 'veh-CAR-1', status: 'CLOSED',
      startedAt: new Date(Date.now() - 3600_000), endedAt: new Date(Date.now() - 5 * 60_000),
      startOdoKm: 45210, startOdoPhoto: '/uploads/ferry/trip-late-start.jpg',
      endOdoKm: 45268, endOdoPhoto: null, adminStartAt: new Date(),
    });
    await h.bot.handleLatePhoto(CHAT, { buffer: PHOTO, size: PHOTO.length }, 201);
    const deletes = h.cleanupCalls.filter((c) => c.method === 'deleteMessage').map((c) => c.message_id);
    assert.deepStrictEqual(deletes, [201], 'late input photo deleted');
    assert.strictEqual(h.db.trips[0].endOdoPhoto, '/uploads/ferry/trip-late-late.jpg', 'late photo stored');
    assert.match(h.last().text, /ထည့်သွင်းပြီး/);
    const remaining = h.db.ferryMessages.filter((m) => m.cleanupStatus == null);
    assert.strictEqual(remaining.length, 1, 'only the attached confirmation remains');
    assert.strictEqual(remaining[0].messageId, h.last().messageId);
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
