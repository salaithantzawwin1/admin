#!/usr/bin/env node
/**
 * RC-16 — live E2E on the :8030 TESTING stack (compiled services in ams-test-backend-1).
 *
 * Flow: a closed fixture trip gives the car a last return; the Telegram bot
 * opens a trip and asks photo + number with the new wording; the driver sends
 * a START reading below that return -> refused, photo kept as rejected evidence;
 * the driver sends the corrected number alone -> number saved + "send a new
 * photo" message; the driver re-sends the OLD refused photo -> refused (guard),
 * number stays, no photo stored; a new photo completes the start. Then the
 * return leg: the same start photo + return number closes the trip on the
 * number; the driver message names the vehicle and says the photo is the same
 * as the earlier photo, asking for a new return photo; a new late return photo
 * attaches to the closed trip.
 * Restores all fixtures (trips, audits, notifications, photos, statuses).
 *
 * Run: docker cp scripts/server/verify-old-photo-guard-e2e.js ams-test-backend-1:/tmp/ &&
 *      docker exec -e CLAMAV_ENABLED=false ams-test-backend-1 node /tmp/verify-old-photo-guard-e2e.js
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
const { FerryService } = require(`${DIST}/cars/ferry.service`);
const { FerryTelegramService } = require(`${DIST}/cars/ferry-telegram.service`);
const { listFerryFreeCars } = require(`${DIST}/cars/ferry-availability.util`);
const { lastVehicleReading } = require(`${DIST}/cars/vehicle-reading.util`);
const { REJECTED_PHOTO_REASON, SAME_PHOTO_REASON } = require(`${DIST}/cars/odometer-capture.service`);
const { DEFAULT_DRIVER_TEMPLATES } = require(`${DIST}/settings/driver-templates`);

const UPLOAD_PATH = process.env.UPLOAD_PATH || '/app/uploads';
const CHAT = 'e2e-old-photo-driver';
const fmt = (n) => n.toLocaleString('en-US');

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
  const rawBuffer = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const off = y * (1 + width * 3);
    rawBuffer[off] = 0;
    crypto.randomBytes(width * 3).copy(rawBuffer, off + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rawBuffer, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  const tg = app.get(TelegramService);
  const bot = app.get(FerryTelegramService);
  const ferrySvc = app.get(FerryService);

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

  const state = { trips: [], fixtureId: null, driver: null, vehicle: null, notifFrom: new Date() };
  let fatal = null;
  try {
    const preNotifIds = new Set((await prisma.notification.findMany({ select: { id: true } })).map((n) => n.id));
    state.preNotifIds = [...preNotifIds];
    state.notifFrom = new Date();

    const driver = await prisma.driver.findFirst({
      where: { status: 'AVAILABLE' },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, status: true, telegramChatId: true },
    });
    const free = await listFerryFreeCars(prisma);
    if (!driver || !free.length) throw new Error(`fixtures missing: driver=${!!driver}, free cars=${free.length}`);
    const carRow = await prisma.vehicle.findUnique({ where: { id: free[0].id }, select: { id: true, vehicleNo: true, status: true, currentMileage: true } });
    state.driver = { ...driver };
    state.vehicle = { ...carRow };
    await prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: CHAT, status: 'AVAILABLE' } });

    const now = Date.now();
    const last = await lastVehicleReading(prisma, carRow.id);
    const base = Math.max(last?.km ?? 0, carRow.currentMileage ?? 0);
    const lastReturnKm = base + 500;
    const refusedKm = base + 200; // below the last return
    const fixedKm = base + 600; // above the last return
    const fixture = await prisma.ferryTrip.create({
      data: {
        driverId: driver.id,
        vehicleId: carRow.id,
        status: 'CLOSED',
        startedAt: new Date(now - 3 * 3600_000),
        endedAt: new Date(now - 1000),
        startOdoKm: lastReturnKm - 300,
        endOdoKm: lastReturnKm,
        note: 'e2e old-photo fixture',
      },
    });
    state.fixtureId = fixture.id;
    console.log(`\nfixtures: ${driver.name} · ${carRow.vehicleNo} · last return ${lastReturnKm} · refused ${refusedKm} · fixed ${fixedKm}\n`);

    await bot.handleCommand(CHAT);
    await bot.handleCallback(`ferry:pick:${carRow.id}`, CHAT);
    const trip = await prisma.ferryTrip.findFirst({ where: { driverId: driver.id, status: 'OPEN' } });
    if (!trip) throw new Error('pick did not open a ferry trip');
    state.trips.push(trip.id);

    const askTemplate = 'Vehicle {vehicleNo} ကို ရွေးလိုက်ပါပြီ။ Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ';
    const expectedAsk = askTemplate.replace('{vehicleNo}', carRow.vehicleNo);
    ok('pick message names the picked vehicle and asks photo + number', lastSay(CHAT) === expectedAsk, lastSay(CHAT));

    // 1) old photo + below-return number -> whole reading refused, photo kept as evidence
    const photoOld = makePng(962, 271);
    await bot.handlePhoto(CHAT, { buffer: photoOld, size: photoOld.length }, refusedKm);
    const afterRefusal = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, rejectedOdoStage: true, rejectedOdoKm: true, rejectedOdoPhoto: true, rejectedOdoResolvedAt: true },
    });
    ok('below-return photo+number refused; photo kept as rejected evidence', afterRefusal.startOdoKm === null && afterRefusal.startOdoPhoto === null && afterRefusal.rejectedOdoStage === 'START' && afterRefusal.rejectedOdoKm === refusedKm && !!afterRefusal.rejectedOdoPhoto, JSON.stringify(afterRefusal));
    ok('driver gets the below-return refusal in Burmese', /Administration/.test(lastSay(CHAT)) && !/စောင့်ပါ/.test(lastSay(CHAT)), lastSay(CHAT).slice(0, 80));

    // 2) corrected number alone -> saved + "number saved, send new photo"
    await bot.handleText(CHAT, String(fixedKm));
    const afterNumber = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, rejectedOdoPhoto: true, rejectedOdoResolvedAt: true },
    });
    ok('corrected number saved; photo still missing', afterNumber.startOdoKm === fixedKm && afterNumber.startOdoPhoto === null, JSON.stringify(afterNumber));
    const expectedSaved = `ဂဏန်း ${fmt(fixedKm)} မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ`;
    ok('bot says the number is saved and asks for a new photo', lastSay(CHAT) === expectedSaved, lastSay(CHAT));

    // 3) old refused photo sent again with the corrected number -> refused, number stays
    const rejectedBefore = afterNumber.rejectedOdoPhoto;
    await bot.handlePhoto(CHAT, { buffer: photoOld, size: photoOld.length }, fixedKm);
    const afterResend = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, rejectedOdoPhoto: true, rejectedOdoKm: true, rejectedOdoReason: true, rejectedOdoResolvedAt: true },
    });
    ok('re-sent old photo refused; no departure photo stored', afterResend.startOdoPhoto === null && afterResend.rejectedOdoReason === REJECTED_PHOTO_REASON, JSON.stringify(afterResend));
    ok('the saved number and the kept evidence photo are unchanged', afterResend.startOdoKm === fixedKm && afterResend.rejectedOdoPhoto === rejectedBefore && afterResend.rejectedOdoResolvedAt === null);
    ok('driver is told the old photo is not reused (Burmese, no raw English)', /ဓာတ်ပုံဟောင်း/.test(lastSay(CHAT)) && !/old refused photo/i.test(lastSay(CHAT)), lastSay(CHAT).slice(0, 100));

    // 4) a new photo completes the start with the saved number
    const photoNew = makePng(962, 272);
    await bot.handlePhoto(CHAT, { buffer: photoNew, size: photoNew.length });
    const afterNewPhoto = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, startOdoAt: true, rejectedOdoPhoto: true, rejectedOdoResolvedAt: true },
    });
    ok('new photo completes the start with the saved number', afterNewPhoto.startOdoKm === fixedKm && !!afterNewPhoto.startOdoPhoto && afterNewPhoto.startOdoPhoto !== afterNewPhoto.rejectedOdoPhoto && afterNewPhoto.startOdoAt != null, JSON.stringify(afterNewPhoto));
    ok('refusal resolved by the new photo', afterNewPhoto.rejectedOdoResolvedAt != null);

    // 5) the departure photo re-sent with the return number -> number closes the trip; message names the vehicle and says the photo is the same as the earlier photo
    const endKm = fixedKm + 17;
    await bot.handlePhoto(CHAT, { buffer: photoNew, size: photoNew.length }, endKm);
    const afterEndClose = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { status: true, endOdoKm: true, endOdoPhoto: true, rejectedOdoStage: true, rejectedOdoReason: true, rejectedOdoResolvedAt: true },
    });
    ok('same photo + return number closes the trip on the number without a return photo', afterEndClose.status === 'CLOSED' && afterEndClose.endOdoKm === endKm && afterEndClose.endOdoPhoto === null && afterEndClose.rejectedOdoReason === SAME_PHOTO_REASON && afterEndClose.rejectedOdoResolvedAt != null, JSON.stringify(afterEndClose));
    const expectedDone = `✅ Vehicle ${carRow.vehicleNo} Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — ${carRow.vehicleNo} ${fmt(fixedKm)} → ${fmt(endKm)} km (17 km)`;
    ok('driver message names the vehicle and the trip numbers', lastSay(CHAT).includes(expectedDone), lastSay(CHAT));
    ok('driver message says the photo was the same as the earlier photo and asks to resend a new return photo', /အရင်ပုံနှင့် တူနေသဖြင့် လက်မခံပါ/.test(lastSay(CHAT)) && /ပြန်ရောက် odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ပြန်ပို့ပါ/.test(lastSay(CHAT)) && !/Administration က နောက်မှ တောင်းနိုင်ပါသည်/.test(lastSay(CHAT)), lastSay(CHAT));
    const one = await ferrySvc.getOne(trip.id);
    const endEntry = (one.rejectedHistory || []).find((h) => h.stage === 'END' && h.km === endKm);
    ok('panel history marks the same-photo END refusal resolved (kilo recorded)', !!endEntry && endEntry.resolved === true, JSON.stringify(endEntry));

    // 6) a new return photo (late photo) attaches to the closed trip
    const photoReturn = makePng(962, 273);
    await bot.handleLatePhoto(CHAT, { buffer: photoReturn, size: photoReturn.length });
    const afterLate = await prisma.ferryTrip.findUnique({ where: { id: trip.id }, select: { endOdoPhoto: true, endOdoKm: true } });
    ok('a new return photo attaches after the number-only close', !!afterLate.endOdoPhoto && afterLate.endOdoKm === endKm, JSON.stringify(afterLate));

    const rej = await prisma.auditLog.findMany({ where: { recordId: trip.id, action: 'FERRY_START_REJECTED' }, orderBy: { createdAt: 'asc' } });
    ok('old-photo resend audited with the guard reason, no duplicate photo name', rej.length === 2 && rej[1].newValue?.reason === REJECTED_PHOTO_REASON && rej[1].newValue?.photoName === undefined, JSON.stringify(rej.map((r) => r.newValue)).slice(0, 220));
    ok('default template carries the {vehicleNo} pick line', DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto === askTemplate);
    ok('default return-done template names the vehicle', DEFAULT_DRIVER_TEMPLATES.ferryReturnDone.startsWith('✅ Vehicle {vehicleNo} အတွက် Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး'));
  } catch (e) {
    fatal = e;
  } finally {
    try {
      const ids = state.trips.filter(Boolean);
      const photoNames = [];
      for (const id of [...ids, state.fixtureId].filter(Boolean)) {
        const t = await prisma.ferryTrip.findUnique({ where: { id }, select: { startOdoPhoto: true, endOdoPhoto: true, rejectedOdoPhoto: true } }).catch(() => null);
        if (t?.startOdoPhoto) photoNames.push(t.startOdoPhoto);
        if (t?.endOdoPhoto) photoNames.push(t.endOdoPhoto);
        if (t?.rejectedOdoPhoto) photoNames.push(t.rejectedOdoPhoto);
      }
      const allIds = [...ids, state.fixtureId].filter(Boolean);
      if (allIds.length) {
        await prisma.auditLog.deleteMany({ where: { recordId: { in: allIds } } });
        await prisma.ferryTrip.deleteMany({ where: { id: { in: allIds } } });
      }
      if (state.preNotifIds) await prisma.notification.deleteMany({ where: { id: { notIn: state.preNotifIds } } });
      for (const name of photoNames) {
        try {
          fs.unlinkSync(path.join(UPLOAD_PATH, 'ferry', name));
        } catch {
          /* already gone */
        }
      }
      if (state.vehicle) await prisma.vehicle.update({ where: { id: state.vehicle.id }, data: { status: state.vehicle.status, currentMileage: state.vehicle.currentMileage } });
      if (state.driver) await prisma.driver.update({ where: { id: state.driver.id }, data: { status: state.driver.status, telegramChatId: state.driver.telegramChatId } });
      ok('fixtures restored (no probe rows left)', (await prisma.ferryTrip.count({ where: { id: { in: allIds } } })) === 0);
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
