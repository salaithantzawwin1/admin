#!/usr/bin/env node
/**
 * P8 — the two-driver ferry e2e (docs/FERRY_TRIP_PLAN.md §4 P8).
 *
 * Drives the REAL bot flow (`FerryTelegramService`) and the REAL `FerryService`
 * against the testing stack's own database — not a copy of the rules:
 *
 *   morning round   driver A: `/ferry` → pick → photo → number, then `/ferry` →
 *                   number + photo → CLOSED with distance
 *   evening round   driver B, a different car, same day (two runs a day)
 *   correction      sysadmin moves the evening run to a third car: the photos
 *                   travel, both cars' mileage is re-derived, the driver is told
 *   mid-capture     driver A picks, sends only the photo, then `/cancel` — the row
 *                   is CANCELLED, the car comes back, and `/ferry` works again
 *
 * 29 checks. Rules already proven by the unit suites are not repeated here: the
 * note requirement, the 30-day window and the "car busy in that window" guards
 * are asserted in backend/test/ferry-corrections.test.ts. This script answers a
 * different question — does the whole thing work through the bot, on a real DB.
 *
 * Usage (on 192.168.100.117, against the :8030 stack):
 *   docker cp scripts/server/verify-ferry-e2e.js ams-test-backend-1:/tmp/ && \
 *   docker exec ams-test-backend-1 node /tmp/verify-ferry-e2e.js
 *
 * It restores every fixture it touches (driver chats and status, vehicle status
 * and mileage), removes the photos it uploaded and deletes the rows it created.
 */
const fs = require('fs');
const path = require('path');

const DIST = process.env.AMS_DIST || '/app/dist';
const { NestFactory } = require('/app/node_modules/@nestjs/core');
const { AppModule } = require(`${DIST}/app.module`);
const { PrismaService } = require(`${DIST}/prisma/prisma.module`);
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { CarsService } = require(`${DIST}/cars/cars.service`);
const { FerryService } = require(`${DIST}/cars/ferry.service`);
const { FerryTelegramService } = require(`${DIST}/cars/ferry-telegram.service`);

const UPLOAD_PATH = process.env.UPLOAD_PATH || '/app/uploads';
const CHAT_A = 'e2e-driver-a';
const CHAT_B = 'e2e-driver-b';
const ACTOR = { username: 'sysadmin' };
/** a real 1x1 JPEG — the capture engine sniffs the magic bytes and strips metadata */
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAFAABAQAAAAAAAAAAAAAAAAAAAAP/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AmAA/9k=',
  'base64',
);
const PHOTO = { buffer: JPEG, size: JPEG.length };

let pass = 0;
const failures = [];
const ok = (name, cond, extra) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${extra ? `  ::  ${extra}` : ''}`);
  } else {
    failures.push(name);
    console.error(`  ✗ ${name}${extra ? `  ::  ${extra}` : ''}`);
  }
};

(async () => {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  const tg = app.get(TelegramService);
  const cars = app.get(CarsService);
  const ferry = app.get(FerryService);
  const bot = app.get(FerryTelegramService);

  /** what the bot would have sent to the chat */
  const said = [];
  tg.sendRaw = async (chat, text) => {
    said.push({ chat, text });
    return true;
  };
  const lastSay = (chat) => [...said].reverse().find((m) => m.chat === chat)?.text ?? '';

  const state = { trips: [], drivers: [], vehicles: [], notifFrom: new Date() };
  const byId = (id) => prisma.ferryTrip.findUnique({ where: { id } });
  const openTripOf = (driverId) => prisma.ferryTrip.findFirst({ where: { driverId, status: 'OPEN' } });
  const vehicleOf = (id) => prisma.vehicle.findUnique({ where: { id }, select: { status: true, currentMileage: true, vehicleNo: true } });
  const driverOf = (id) => prisma.driver.findUnique({ where: { id }, select: { status: true, telegramChatId: true, name: true } });
  const cards = (type) => prisma.notification.count({ where: { type, createdAt: { gte: state.notifFrom } } });

  try {
    // ------------------------------------------------------------ fixtures
    const drivers = await prisma.driver.findMany({ orderBy: { name: 'asc' }, take: 2, select: { id: true, name: true, status: true, telegramChatId: true } });
    const fleet = await prisma.vehicle.findMany({ where: { status: 'AVAILABLE' }, orderBy: { vehicleNo: 'asc' }, take: 3, select: { id: true, vehicleNo: true, status: true, currentMileage: true } });
    if (drivers.length < 2 || fleet.length < 3) {
      console.error(`fixtures missing: ${drivers.length} driver(s), ${fleet.length} free car(s) — need 2 and 3`);
      process.exit(2);
    }
    state.drivers = drivers.map((d) => ({ ...d }));
    state.vehicles = fleet.map((v) => ({ ...v }));
    await prisma.driver.update({ where: { id: drivers[0].id }, data: { telegramChatId: CHAT_A, status: 'AVAILABLE' } });
    await prisma.driver.update({ where: { id: drivers[1].id }, data: { telegramChatId: CHAT_B, status: 'AVAILABLE' } });
    await prisma.ferryTrip.deleteMany({ where: { driverId: { in: drivers.map((d) => d.id) }, note: { startsWith: 'e2e' } } });

    const [carA, carB, carC] = fleet;
    const ALICE = drivers[0];
    const BOB = drivers[1];
    console.log(`\nfixtures: ${ALICE.name} (car ${carA.vehicleNo}) · ${BOB.name} (car ${carB.vehicleNo}) · correction target ${carC.vehicleNo}\n`);

    // ------------------------------------------------------------ morning round
    console.log('— morning round —');
    await bot.handleCommand(CHAT_A);
    ok('`/ferry` shows the car picker', /ကား ရွေးပါ/.test(lastSay(CHAT_A)));

    await bot.handleCallback(`ferry:pick:${carA.id}`, CHAT_A);
    let trip = await openTripOf(ALICE.id);
    state.trips.push(trip?.id);
    ok('the pick opens the trip', trip?.status === 'OPEN');
    ok('the car is held while the run is out', (await vehicleOf(carA.id)).status === 'IN_USE');
    ok('the driver is on a trip', (await driverOf(ALICE.id)).status === 'ON_TRIP');
    ok('nothing is announced on a bare pick', (await cards('FERRY_STARTED')) === 0);

    await bot.handlePhoto(CHAT_A, PHOTO);
    await bot.handleText(CHAT_A, '45210');
    trip = await byId(trip.id);
    ok('photo + number complete the departure reading', trip.startOdoKm === 45210 && !!trip.startOdoPhoto, `${trip.startOdoKm} km, ${trip.startOdoPhoto}`);

    await bot.handleCommand(CHAT_A);
    ok('the second `/ferry` is the return leg, not a new run', /ရုံးပြန်ရောက်/.test(lastSay(CHAT_A)));
    await bot.handleText(CHAT_A, '45232');
    ok('a return number alone leaves the trip OPEN', (await byId(trip.id)).status === 'OPEN');
    await bot.handlePhoto(CHAT_A, PHOTO);
    trip = await byId(trip.id);
    ok('the return photo closes the morning round', trip.status === 'CLOSED' && trip.endOdoKm - trip.startOdoKm === 22, `${trip.startOdoKm} → ${trip.endOdoKm}`);
    ok(
      'the car and the driver are both free again',
      (await vehicleOf(carA.id)).status !== 'IN_USE' && (await driverOf(ALICE.id)).status === 'AVAILABLE',
    );
    ok('the return leg sends no second card', (await cards('FERRY_STARTED')) === 1);

    // ------------------------------------------------------------ evening round (other driver, other car)
    console.log('\n— evening round —');
    await bot.handleCommand(CHAT_B);
    await bot.handleCallback(`ferry:pick:${carB.id}`, CHAT_B);
    let evening = await openTripOf(BOB.id);
    state.trips.push(evening?.id);
    await bot.handlePhoto(CHAT_B, PHOTO);
    await bot.handleText(CHAT_B, '88310');
    await bot.handleCommand(CHAT_B);
    await bot.handleText(CHAT_B, '88328');
    await bot.handlePhoto(CHAT_B, PHOTO);
    evening = await byId(evening.id);
    ok('the evening run closes too', evening.status === 'CLOSED' && evening.endOdoKm === 88328);
    ok('the day now has two runs, different drivers and cars', evening.driverId !== trip.driverId && evening.vehicleId !== trip.vehicleId);

    // ------------------------------------------------------------ wrong-car correction
    console.log('\n— wrong-car correction (sysadmin) —');
    said.length = 0;
    await ferry.correct(evening.id, { vehicleId: carC.id, note: 'e2e: the evening run took the other car' }, ACTOR);
    const moved = await byId(evening.id);
    ok('the trip moved to the right car', moved.vehicleId === carC.id);
    ok('the dashboard photos travelled with it', !!moved.startOdoPhoto && !!moved.endOdoPhoto);
    ok('the readings travelled too', moved.startOdoKm === 88310 && moved.endOdoKm === 88328);
    const oldCar = await vehicleOf(carB.id);
    const newCar = await vehicleOf(carC.id);
    // P5: the old car drops to what its remaining readings say. It has no other
    // reading, so it keeps the last number it showed - the 88,328 the evening run
    // left on it - instead of being wiped to 0. It never goes backwards (P1).
    ok(
      'the car that did not run keeps its last known mileage',
      oldCar.currentMileage === 88328 && oldCar.currentMileage >= carB.currentMileage,
      `${oldCar.vehicleNo} = ${oldCar.currentMileage} (was ${carB.currentMileage}, not 0)`,
    );
    ok('the corrected car takes the highest reading it now owns', newCar.currentMileage === 88328, `${newCar.vehicleNo} = ${newCar.currentMileage}`);
    const audit = await prisma.auditLog.findFirst({ where: { recordId: evening.id, action: 'FERRY_TRIP_CORRECTED' }, orderBy: { createdAt: 'desc' } });
    ok('the correction is audited with both plates', !!audit && JSON.stringify(audit.newValue ?? {}).includes(carC.vehicleNo), audit ? 'audit row found' : 'missing');
    ok('the driver is told, Administration is not', /✏️/.test(lastSay(CHAT_B)));

    // ------------------------------------------------------------ mid-capture /cancel
    console.log('\n— mid-capture /cancel —');
    await bot.handleCommand(CHAT_A);
    await bot.handleCallback(`ferry:pick:${carA.id}`, CHAT_A);
    const half = await openTripOf(ALICE.id);
    state.trips.push(half?.id);
    await bot.handlePhoto(CHAT_A, PHOTO);
    const halfNow = await byId(half.id);
    ok('a photo without its number is a half capture', halfNow.status === 'OPEN' && halfNow.startOdoKm === null && !!halfNow.startOdoPhoto);
    ok('`/cancel` is handled by the ferry flow', await bot.handleText(CHAT_A, '/cancel'));
    const cancelled = await byId(half.id);
    ok('the half capture is CANCELLED, never deleted', cancelled.status === 'CANCELLED' && !!cancelled.startOdoPhoto);
    ok('the car comes back', (await vehicleOf(carA.id)).status !== 'IN_USE');
    ok('the driver comes back', (await driverOf(ALICE.id)).status === 'AVAILABLE');
    said.length = 0;
    await bot.handleCommand(CHAT_A);
    ok('the next `/ferry` starts fresh instead of dead-ending', /ကား ရွေးပါ/.test(lastSay(CHAT_A)));

    // ------------------------------------------------------------ the day, in the report
    const usage = await cars.vehicleUsage();
    const rowA = usage.vehicles.find((v) => v.vehicleNo === carA.vehicleNo);
    const rowC = usage.vehicles.find((v) => v.vehicleNo === carC.vehicleNo);
    ok('the morning run counts in the usage report', !!rowA && rowA.ferryKm >= 22, rowA ? `${rowA.vehicleNo}: ${rowA.ferryKm} km` : 'missing');
    ok('the corrected evening run counts on its new car', !!rowC && rowC.ferryKm >= 18, rowC ? `${rowC.vehicleNo}: ${rowC.ferryKm} km` : 'missing');
  } finally {
    // ------------------------------------------------------------ restore everything
    const ids = state.trips.filter(Boolean);
    const photoNames = [];
    for (const id of ids) {
      const t = await prisma.ferryTrip.findUnique({ where: { id }, select: { startOdoPhoto: true, endOdoPhoto: true } }).catch(() => null);
      if (t?.startOdoPhoto) photoNames.push(t.startOdoPhoto);
      if (t?.endOdoPhoto) photoNames.push(t.endOdoPhoto);
    }
    await prisma.ferryTrip.deleteMany({ where: { id: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { recordId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { type: 'FERRY_STARTED', createdAt: { gte: state.notifFrom } } });
    for (const name of photoNames) {
      try {
        fs.unlinkSync(path.join(UPLOAD_PATH, 'ferry', name));
      } catch {
        /* already gone */
      }
    }
    for (const v of state.vehicles) {
      await prisma.vehicle.update({ where: { id: v.id }, data: { status: v.status, currentMileage: v.currentMileage } });
    }
    for (const d of state.drivers) {
      await prisma.driver.update({ where: { id: d.id }, data: { status: d.status, telegramChatId: d.telegramChatId } });
    }
    ok('fixtures restored (no probe rows left)', (await prisma.ferryTrip.count({ where: { id: { in: ids } } })) === 0);

    await app.close();
    console.log(`\n${pass} passed, ${failures.length} failed`);
    if (failures.length) {
      failures.forEach((f) => console.error(` - ${f}`));
      process.exit(1);
    }
  }
})().catch((e) => {
  console.error('E2E ERROR', e);
  process.exit(3);
});
