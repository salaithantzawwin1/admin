#!/usr/bin/env node
/**
 * Photo size guard — live TELEGRAM BOT flow E2E on the :8030 TESTING stack.
 *
 * Boots the real compiled services inside ams-test-backend-1 against the
 * testing database and drives the real FerryTelegramService handlers
 * (`/ferry` → pick → photo → number) with REAL PNG photos:
 *   - driver A: 962×271 departure photo accepted, 408×248 return photo accepted,
 *               trip CLOSED with both photos on disk
 *   - driver B: 96×96 departure photo refused by the size guard; the driver gets
 *               the refusal message and no reading/photo is stored
 * It restores every fixture it touches (trips, audits, notifications, photos,
 * vehicle/driver status) on exit.
 *
 * Usage (on 192.168.100.117, against the :8030 stack):
 *   docker cp scripts/server/verify-ferry-odo-size-e2e.js ams-test-backend-1:/tmp/ && \
 *   docker exec ams-test-backend-1 node /tmp/verify-ferry-odo-size-e2e.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const DIST = process.env.AMS_DIST || '/app/dist';
const { NestFactory } = require('/app/node_modules/@nestjs/core');
const { AppModule } = require(`${DIST}/app.module`);
const { PrismaService } = require(`${DIST}/prisma/prisma.module`);
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { CarsService } = require(`${DIST}/cars/cars.service`);
const { FerryService } = require(`${DIST}/cars/ferry.service`);
const { FerryTelegramService } = require(`${DIST}/cars/ferry-telegram.service`);
const { listFerryFreeCars } = require(`${DIST}/cars/ferry-availability.util`);
const { lastVehicleReading } = require(`${DIST}/cars/vehicle-reading.util`);

const UPLOAD_PATH = process.env.UPLOAD_PATH || '/app/uploads';
const CHAT_A = 'e2e-odo-size-a';
const CHAT_B = 'e2e-odo-size-b';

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

/** A real PNG image (random RGB pixels, zlib-compressed) at exact dimensions. */
function makePng(width, height) {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const off = y * (1 + width * 3);
    raw[off] = 0;
    crypto.randomBytes(width * 3).copy(raw, off + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

(async () => {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  const tg = app.get(TelegramService);
  const cars = app.get(CarsService);
  const ferry = app.get(FerryService);
  const bot = app.get(FerryTelegramService);

  const said = [];
  let fakeMsgId = 900000;
  tg.sendRaw = async (chat, text) => {
    said.push({ chat, text });
    return true;
  };
  tg.sendRawReturningId = async (chat, text) => {
    said.push({ chat, text });
    return ++fakeMsgId;
  };
  const lastSay = (chat) => [...said].reverse().find((m) => m.chat === chat)?.text ?? '';

  const state = { trips: [], drivers: [], vehicles: [], notifFrom: new Date() };
  const openTripOf = (driverId) => prisma.ferryTrip.findFirst({ where: { driverId, status: 'OPEN' } });
  const vehicleOf = (id) => prisma.vehicle.findUnique({ where: { id }, select: { status: true, currentMileage: true, vehicleNo: true } });
  const driverOf = (id) => prisma.driver.findUnique({ where: { id }, select: { status: true, telegramChatId: true, name: true } });
  const lastKmOf = async (vehicleId) => (await lastVehicleReading(prisma, vehicleId))?.km ?? null;

  let fatal = null;
  try {
    // ------------------------------------------------------------ fixtures
    const drivers = await prisma.driver.findMany({
      where: { status: 'AVAILABLE' },
      orderBy: { name: 'asc' },
      take: 2,
      select: { id: true, name: true, status: true, telegramChatId: true },
    });
    const free = await listFerryFreeCars(prisma);
    if (drivers.length < 2 || free.length < 2) {
      throw new Error(`fixtures missing: ${drivers.length} free driver(s), ${free.length} free car(s) — need 2 and 2`);
    }
    const fleet = await prisma.vehicle.findMany({
      where: { id: { in: free.slice(0, 2).map((v) => v.id) } },
      orderBy: { vehicleNo: 'asc' },
      select: { id: true, vehicleNo: true, status: true, currentMileage: true },
    });
    state.drivers = drivers.map((d) => ({ ...d }));
    state.vehicles = fleet.map((v) => ({ ...v }));
    await prisma.driver.update({ where: { id: drivers[0].id }, data: { telegramChatId: CHAT_A, status: 'AVAILABLE' } });
    await prisma.driver.update({ where: { id: drivers[1].id }, data: { telegramChatId: CHAT_B, status: 'AVAILABLE' } });
    await prisma.ferryTrip.deleteMany({ where: { driverId: { in: drivers.map((d) => d.id) }, note: { startsWith: 'e2e' } } });

    const [carA, carB] = fleet;
    const ALICE = drivers[0];
    const BOB = drivers[1];
    const startA = ((await lastKmOf(carA.id)) ?? carA.currentMileage) + 10;
    const endA = startA + 22;

    const P962 = makePng(962, 271);
    const P408 = makePng(408, 248);
    const P96 = makePng(96, 96);
    console.log(
      `\nfixtures: ${ALICE.name} (${carA.vehicleNo}: ${startA} → ${endA}) · ${BOB.name} (${carB.vehicleNo} refusal)\n` +
        `photos: 962×271=${P962.length} B · 408×248=${P408.length} B · 96×96=${P96.length} B\n`,
    );

    // ------------------------------------------------------------ accepted round (Telegram bot flow)
    console.log('— driver A: 962×271 start photo + 408×248 return photo —');
    await bot.handleCommand(CHAT_A);
    await bot.handleCallback(`ferry:pick:${carA.id}`, CHAT_A);
    let trip = await openTripOf(ALICE.id);
    state.trips.push(trip?.id);
    ok('the pick opens the trip', trip?.status === 'OPEN');

    await bot.handlePhoto(CHAT_A, { buffer: P962, size: P962.length });
    trip = await prisma.ferryTrip.findUnique({ where: { id: trip.id }, select: { startOdoKm: true, startOdoPhoto: true } });
    ok('962×271 start photo accepted and stored', !!trip?.startOdoPhoto && /\.png$/.test(trip.startOdoPhoto), trip?.startOdoPhoto || 'none');
    ok('number still asked after the start photo', /odometer|ဂဏန်း/.test(lastSay(CHAT_A)));

    await bot.handleText(CHAT_A, String(startA));
    trip = await prisma.ferryTrip.findUnique({ where: { id: state.trips[0] }, select: { startOdoKm: true, startOdoPhoto: true } });
    ok('start reading recorded with the 962×271 photo', trip?.startOdoKm === startA && !!trip?.startOdoPhoto);

    await bot.handlePhoto(CHAT_A, { buffer: P408, size: P408.length });
    trip = await prisma.ferryTrip.findUnique({ where: { id: state.trips[0] }, select: { endOdoKm: true, endOdoPhoto: true } });
    ok('408×248 return photo accepted and stored', !!trip?.endOdoPhoto && /\.png$/.test(trip.endOdoPhoto), trip?.endOdoPhoto || 'none');

    await bot.handleText(CHAT_A, String(endA));
    const closed = await prisma.ferryTrip.findUnique({
      where: { id: state.trips[0] },
      select: { status: true, startOdoKm: true, endOdoKm: true, startOdoPhoto: true, endOdoPhoto: true },
    });
    ok('trip CLOSED with both readings', closed?.status === 'CLOSED' && closed.startOdoKm === startA && closed.endOdoKm === endA);
    const startFile = path.join(UPLOAD_PATH, 'ferry', closed?.startOdoPhoto || 'x');
    const endFile = path.join(UPLOAD_PATH, 'ferry', closed?.endOdoPhoto || 'x');
    ok('both photos exist on disk and are non-empty', fs.existsSync(startFile) && fs.existsSync(endFile) && fs.statSync(startFile).size > 0 && fs.statSync(endFile).size > 0);

    // ------------------------------------------------------------ refused round (Telegram bot flow)
    console.log('— driver B: 96×96 start photo —');
    await bot.handleCommand(CHAT_B);
    await bot.handleCallback(`ferry:pick:${carB.id}`, CHAT_B);
    let tripB = await openTripOf(BOB.id);
    state.trips.push(tripB?.id);
    ok('the pick opens the trip for driver B', tripB?.status === 'OPEN');

    const saidBefore = said.length;
    await bot.handlePhoto(CHAT_B, { buffer: P96, size: P96.length });
    const refusal = said.slice(saidBefore).filter((m) => m.chat === CHAT_B).map((m) => m.text).join('\n');
    ok('driver B receives a refusal message with the size rule', refusal.length > 0 && refusal.includes('96×96 px') && refusal.includes('200 px') && refusal.includes('80,000'), refusal.replace(/\s+/g, ' ').slice(0, 200));
    tripB = await prisma.ferryTrip.findUnique({
      where: { id: tripB.id },
      select: { status: true, startOdoKm: true, startOdoPhoto: true, endOdoKm: true, endOdoPhoto: true, rejectedOdoStage: true, rejectedOdoReason: true, rejectedOdoPhoto: true },
    });
    ok('no start reading or photo stored for 96×96', tripB?.startOdoKm === null && tripB?.startOdoPhoto === null && tripB?.endOdoKm === null && tripB?.endOdoPhoto === null);
    ok('trip keeps the refusal record without a km', tripB?.rejectedOdoStage === 'START' && tripB?.rejectedOdoPhoto === null && /96×96 px/.test(tripB?.rejectedOdoReason || ''));
    ok('trip stays OPEN and waits for a new photo', tripB?.status === 'OPEN');
    const rejectedAudit = await prisma.auditLog.count({ where: { recordId: state.trips[state.trips.length - 1], action: 'FERRY_START_REJECTED' } });
    ok('one FERRY_START_REJECTED audit row written', rejectedAudit === 1, `rows=${rejectedAudit}`);
    const auditRow = await prisma.auditLog.findFirst({ where: { recordId: state.trips[state.trips.length - 1], action: 'FERRY_START_REJECTED' }, select: { newValue: true } });
    ok('audit reason carries the rule and no invented km', !!auditRow && /96×96 px/.test(JSON.stringify(auditRow.newValue)) && auditRow.newValue.km == null, JSON.stringify(auditRow?.newValue || {}).slice(0, 160));
    void cars;
  } catch (e) {
    fatal = e;
  } finally {
    // ------------------------------------------------------------ restore everything
    try {
      const ids = state.trips.filter(Boolean);
      const photoNames = [];
      for (const id of ids) {
        const t = await prisma.ferryTrip.findUnique({ where: { id }, select: { startOdoPhoto: true, endOdoPhoto: true, rejectedOdoPhoto: true } }).catch(() => null);
        if (t?.startOdoPhoto) photoNames.push(t.startOdoPhoto);
        if (t?.endOdoPhoto) photoNames.push(t.endOdoPhoto);
        if (t?.rejectedOdoPhoto) photoNames.push(t.rejectedOdoPhoto);
      }
      if (ids.length) {
        await prisma.ferryTrip.deleteMany({ where: { id: { in: ids } } });
        await prisma.auditLog.deleteMany({ where: { recordId: { in: ids } } });
      }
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
    } catch (restoreErr) {
      console.error('E2E RESTORE ERROR', restoreErr);
      if (!fatal) fatal = restoreErr;
    }
  }

  await app.close().catch(() => undefined);
  console.log(`\n${pass} passed, ${failures.length} failed`);
  if (fatal) {
    console.error('E2E ERROR', fatal?.stack || fatal);
    process.exit(3);
  }
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
})();
