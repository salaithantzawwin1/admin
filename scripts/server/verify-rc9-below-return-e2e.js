#!/usr/bin/env node
/**
 * RC-9 — live E2E on the :8030 TESTING stack (compiled services in ams-test-backend-1).
 *
 * Flow: a closed fixture trip gives the car a last return; the Telegram bot
 * opens a trip, the driver sends a START reading below that return -> refusal
 * + FERRY_START_REJECTED audit row with last-return details + in-app admin
 * notification; the desk overrides with a note -> FERRY_START_OVERRIDE audit
 * row, reading stored, refusal resolved, driver told.
 * Restores all fixtures (trips, audits, notifications, photos, statuses).
 *
 * Run: docker cp scripts/server/verify-rc9-below-return-e2e.js ams-test-backend-1:/tmp/ &&
 *      docker exec ams-test-backend-1 node /tmp/verify-rc9-below-return-e2e.js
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

const UPLOAD_PATH = process.env.UPLOAD_PATH || '/app/uploads';
const CHAT = 'e2e-rc9-driver';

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
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  const tg = app.get(TelegramService);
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

  const state = { trips: [], fixtureId: null, driver: null, vehicle: null, notifFrom: new Date() };
  let fatal = null;
  try {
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
    const lastReturnKm = Math.max(last?.km ?? 0, carRow.currentMileage ?? 0) + 500;
    const fixture = await prisma.ferryTrip.create({
      data: {
        driverId: driver.id,
        vehicleId: carRow.id,
        status: 'CLOSED',
        startedAt: new Date(now - 3 * 3600_000),
        endedAt: new Date(now - 1000),
        startOdoKm: lastReturnKm - 300,
        endOdoKm: lastReturnKm,
        note: 'e2e rc9 fixture',
      },
    });
    state.fixtureId = fixture.id;
    const refusedKm = lastReturnKm - 300;
    console.log(`\nfixtures: ${driver.name} · ${carRow.vehicleNo} · last return ${lastReturnKm} · refused start ${refusedKm}\n`);

    await bot.handleCommand(CHAT);
    await bot.handleCallback(`ferry:pick:${carRow.id}`, CHAT);
    const trip = await prisma.ferryTrip.findFirst({ where: { driverId: driver.id, status: 'OPEN' } });
    if (!trip) throw new Error('pick did not open a ferry trip');
    state.trips.push(trip.id);

    const photo = makePng(962, 271);
    await bot.handlePhoto(CHAT, { buffer: photo, size: photo.length });
    await bot.handleText(CHAT, String(refusedKm));

    const afterRefusal = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { status: true, startOdoKm: true, startOdoPhoto: true, rejectedOdoStage: true, rejectedOdoKm: true, rejectedOdoReason: true, rejectedOdoResolvedAt: true },
    });
    ok('below-return START is refused and stored on the trip', afterRefusal?.startOdoKm === null && afterRefusal?.rejectedOdoStage === 'START' && afterRefusal?.rejectedOdoKm === refusedKm, JSON.stringify(afterRefusal));
    const fmt = (n) => n.toLocaleString('en-US');
    const refusalMsg = lastSay(CHAT);
    ok(
      'driver gets the new below-return message with Vehicle Number and both numbers',
      refusalMsg.includes('နောက်ဆုံး Odometer ဂဏန်းက ' + fmt(lastReturnKm) + ' ဖြစ်ပါသည်။') &&
        refusalMsg.includes('Vehicle ' + carRow.vehicleNo) &&
        refusalMsg.includes('အခု ပို့ထားတာက ' + fmt(refusedKm) + ' ဖြစ်ပြီး ' + fmt(lastReturnKm) + ' ထက် နည်းနေပါသည်။') &&
        refusalMsg.includes('ဒီဟာကို မှန်လား အရင် စစ်ပေးပါ။ ပြီးရင် လက်ရှိ Odometer Photo ကို ပို့ပေးပါ။') &&
        !refusalMsg.includes('စောင့်ပါ'),
      refusalMsg.slice(0, 200),
    );

    const rejCount = await prisma.auditLog.count({ where: { recordId: trip.id, action: 'FERRY_START_REJECTED' } });
    ok('one rejection audit row for the first refusal', rejCount === 1, `rows=${rejCount}`);

    const rej = await prisma.auditLog.findFirst({ where: { recordId: trip.id, action: 'FERRY_START_REJECTED' }, orderBy: { createdAt: 'desc' } });
    const rv = rej?.newValue ?? {};
    ok('FERRY_START_REJECTED audit carries below-last-return details', rv.belowLastReturn === true && rv.lastReturnKm === lastReturnKm && rv.lastReturnRefId === fixture.id, JSON.stringify(rv).slice(0, 200));

    const alerts = await prisma.notification.findMany({ where: { link: `/fleet?tab=ferry&openTrip=${trip.id}`, createdAt: { gte: state.notifFrom } } });
    ok('admin alert notification row written with trip link', alerts.length >= 1, `rows=${alerts.length}`);
    ok('admin alert names the refused reading and last return', alerts.length > 0 && /Odometer refused/.test(alerts[0].title) && /below last return/.test(alerts[0].title) && alerts[0].title.includes(fmt(refusedKm)) && (alerts[0].title + ' ' + (alerts[0].body || '')).includes(fmt(lastReturnKm)), alerts[0]?.title || 'none');

    // Settings -> Driver Messages row is the wording source (same template as Car)
    const tplKey = 'telegram.driver.templates';
    const originalTplRow = await prisma.systemSetting.findUnique({ where: { key: tplKey } });
    try {
      const customTpl = 'E2E CUSTOM {vehicleNo}: {last} > {km} ({lastReturnDate})';
      await prisma.systemSetting.upsert({
        where: { key: tplKey },
        create: { key: tplKey, value: JSON.stringify({ rejectBelowLastReturn: customTpl }) },
        update: { value: JSON.stringify({ rejectBelowLastReturn: customTpl }) },
      });
      bot.tplCheck = 0;
      await bot.handleText(CHAT, String(refusedKm));
      ok(
        'Settings -> Driver Messages wording is used for the ferry below-return message',
        lastSay(CHAT).startsWith(`E2E CUSTOM ${carRow.vehicleNo}: ${fmt(lastReturnKm)} > ${fmt(refusedKm)} (`),
        lastSay(CHAT),
      );
    } finally {
      if (originalTplRow) {
        await prisma.systemSetting.update({ where: { key: tplKey }, data: { value: originalTplRow.value } });
      } else {
        await prisma.systemSetting.deleteMany({ where: { key: tplKey } });
      }
      bot.tplCheck = 0;
    }

    const admin = await prisma.user.findFirst({ where: { username: 'sysadmin' }, select: { id: true, username: true } });
    const actor = { userId: admin?.id, username: admin?.username ?? 'sysadmin' };
    await ferry.overrideStart(trip.id, { note: 'e2e rc9: earlier return was wrong' }, actor);

    const afterOverride = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { status: true, startOdoKm: true, startOdoPhoto: true, startOdoAt: true, rejectedOdoResolvedAt: true },
    });
    ok('override records the refused READING with its kept photo', afterOverride?.startOdoKm === refusedKm && !!afterOverride?.startOdoPhoto && afterOverride?.startOdoAt != null, JSON.stringify(afterOverride));
    ok('override resolves the refusal', afterOverride?.rejectedOdoResolvedAt != null);
    const ov = await prisma.auditLog.findFirst({ where: { recordId: trip.id, action: 'FERRY_START_OVERRIDE' }, orderBy: { createdAt: 'desc' } });
    ok('FERRY_START_OVERRIDE audit row carries the note and old/new', ov?.newValue?.note === 'e2e rc9: earlier return was wrong' && ov?.newValue?.startOdoKm === refusedKm, JSON.stringify(ov?.newValue || {}).slice(0, 160));
    ok('driver is told the reading was recorded', new RegExp(String(refusedKm).replace(/\B(?=(\d{3})+(?!\d))/g, ',').replace(',', ',?')).test(lastSay(CHAT)) || /မှတ်တမ်းတင်/.test(lastSay(CHAT)), lastSay(CHAT).slice(0, 100));

    // once resolved, a second override is refused
    let doubleRefused = false;
    try {
      await ferry.overrideStart(trip.id, { note: 'e2e second try' }, actor);
    } catch {
      doubleRefused = true;
    }
    ok('second override is refused', doubleRefused);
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
      await prisma.notification.deleteMany({ where: { createdAt: { gte: state.notifFrom }, OR: [{ link: { contains: 'openTrip=' } }, { title: { startsWith: 'Odometer refused' } }] } });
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
