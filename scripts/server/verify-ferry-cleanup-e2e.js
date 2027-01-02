#!/usr/bin/env node
/**
 * Live E2E on the :8030 TESTING stack for ferry Telegram chat cleanup.
 *
 * Drives the REAL TelegramService.handleUpdate router and real compiled Ferry
 * services against the TEST database, but stubs every outgoing Bot API call:
 *   - sendRaw / sendRawReturningId record bot messages and hand out fake ids
 *   - cleanupApi records deleteMessage / editMessageText calls (and simulates
 *     the >48h age-limit refusal for chosen ids)
 *   - fetchPhoto returns a generated PNG dashboard photo
 *
 * Flow: /ferry -> pick car -> below-return refusal -> start photo -> start
 * number+photo -> START success -> /ferry return card -> end photo+caption ->
 * END success. Verifies only the final success message stays pending, old bot
 * prompt is archived to "—", old driver message is skipped, and stored odometer
 * files + audit rows remain untouched. Cleans all fixtures in finally.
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
const toFilePath = (p) => (String(p).startsWith('/uploads/') ? path.join(UPLOAD_PATH, String(p).replace(/^\/uploads\//, '')) : path.join(UPLOAD_PATH, 'ferry', String(p)));
const CHAT = '99887766';
const CHAT_NUM = 99887766;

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

  const photoStart = makePng(962, 271);
  const photoEnd = makePng(962, 272);
  const sent = [];
  const cleanupCalls = [];
  const oldIds = new Set();
  let outSeq = 50000;
  let updateSeq = 0;

  tg.fetchPhoto = async (fileId) => {
    const p = String(fileId).includes('end') ? photoEnd : photoStart;
    return { buffer: p, size: p.length };
  };
  tg.sendRaw = async (chat, text, extra) => {
    const messageId = ++outSeq;
    sent.push({ chat: String(chat), text, extra, messageId });
    return true;
  };
  tg.sendRawReturningId = async (chat, text, extra = {}) => {
    const messageId = ++outSeq;
    sent.push({ chat: String(chat), text, extra, messageId });
    return messageId;
  };
  tg.cleanupApi = async () => async (method, payload) => {
    cleanupCalls.push({ method, ...payload });
    if (method === 'deleteMessage' && oldIds.has(Number(payload.message_id))) {
      return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
    }
    return { ok: true, result: true };
  };
  const realCall = tg.call.bind(tg);
  tg.call = async (method, payload) => {
    if (method === 'answerCallbackQuery') {
      cleanupCalls.push({ method, ...payload, _botApi: true });
      return { ok: true, result: true };
    }
    return realCall(method, payload);
  };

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
    const base = Math.max(last?.km ?? 0, carRow.currentMileage ?? 0) + 1000;
    const fixture = await prisma.ferryTrip.create({
      data: {
        driverId: driver.id,
        vehicleId: carRow.id,
        status: 'CLOSED',
        startedAt: new Date(now - 3 * 3600_000),
        endedAt: new Date(now - 1000),
        startOdoKm: base - 100,
        endOdoKm: base,
        note: 'e2e ferry cleanup fixture',
      },
    });
    state.fixtureId = fixture.id;
    const refusedKm = base - 50;
    const startKm = base + 60;
    const endKm = base + 120;
    console.log(`\nfixtures: ${driver.name} · ${carRow.vehicleNo} · last return ${base} · refused ${refusedKm} · start ${startKm} · end ${endKm}\n`);

    const sendUpdate = async (u) => {
      await tg.handleUpdate({ update_id: ++updateSeq, ...u });
    };
    const msg = (messageId, extra) => ({
      message: {
        message_id: messageId,
        from: { id: CHAT_NUM, is_bot: false, first_name: 'E2E' },
        chat: { id: CHAT_NUM, type: 'private' },
        date: Math.floor(Date.now() / 1000),
        ...extra,
      },
    });
    const photoMsg = (messageId, caption, tag = 'start') => msg(messageId, {
      photo: [
        { file_id: `e2e-${tag}-small`, file_size: 10, width: 10, height: 10 },
        { file_id: `e2e-${tag}-big`, file_size: 20, width: 962, height: 271 },
      ],
      ...(caption != null ? { caption } : {}),
    });

    await sendUpdate(msg(9001, { text: '/ferry' }));
    const pickerId = sent[sent.length - 1].messageId;
    ok('picker sent and tracked', /ကား.*ရွေးပါ|ferryPickCar|🚗/.test(sent[sent.length - 1].text), sent[sent.length - 1].text.slice(0, 80));

    await sendUpdate({
      callback_query: {
        id: 'cb-ferry-clean-1',
        from: { id: CHAT_NUM, is_bot: false, first_name: 'E2E' },
        message: { message_id: pickerId, chat: { id: CHAT_NUM, type: 'private' }, date: Math.floor(Date.now() / 1000) },
        chat_instance: 'e2e',
        data: `ferry:pick:${carRow.id}`,
      },
    });
    const askPhotoId = sent[sent.length - 1].messageId;
    const trip = await prisma.ferryTrip.findFirst({ where: { driverId: driver.id, status: 'OPEN' } });
    if (!trip) throw new Error('pick did not open a ferry trip');
    state.trips.push(trip.id);
    ok('start prompt sent after pick', askPhotoId > pickerId, `askPhotoId=${askPhotoId}`);

    // old bot picker (>48h) and old driver refusal number (>48h)
    oldIds.add(pickerId);
    oldIds.add(9002);

    await sendUpdate(msg(9002, { text: String(refusedKm) }));
    const refusalId = sent[sent.length - 1].messageId;
    const refusalText = sent[sent.length - 1].text;
    ok('below-return refusal message sent', refusalText.includes('နောက်ဆုံး Odometer ဂဏန်းက ' + base.toLocaleString('en-US')), refusalText.slice(0, 100));
    const auditAfterReject = await prisma.auditLog.count({ where: { recordId: trip.id } });

    await sendUpdate(photoMsg(9003));
    const askNumberId = sent[sent.length - 1].messageId;
    ok('start photo asks for the number', askNumberId > refusalId, `askNumberId=${askNumberId}`);

    await sendUpdate(photoMsg(9004, String(startKm)));
    const startSuccess = sent[sent.length - 1];
    const startTrip = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, endOdoKm: true, endOdoPhoto: true, status: true },
    });
    ok('START stored the reading and photo', startTrip?.startOdoKm === startKm && !!startTrip?.startOdoPhoto, JSON.stringify(startTrip));
    ok('START success is the last message', /မှတ်တမ်းတင်ပြီး/.test(startSuccess.text), startSuccess.text.slice(0, 100));

    const startPhotoFile = startTrip?.startOdoPhoto ? toFilePath(startTrip.startOdoPhoto) : '';
    ok('stored start photo file exists on disk', !!startPhotoFile && fs.existsSync(startPhotoFile), startPhotoFile);

    const startCleanup = cleanupCalls.filter((c) => !c._botApi);
    const deleteIds = startCleanup.filter((c) => c.method === 'deleteMessage').map((c) => Number(c.message_id));
    ok('START cleanup attempted delete on every tracked bubble', [pickerId, askPhotoId, 9002, refusalId, 9003, askNumberId, 9004].every((id) => deleteIds.includes(id)), `deletes=${deleteIds.join(',')}`);
    ok('old bot prompt was archived to — (not deleted)', startCleanup.some((c) => c.method === 'editMessageText' && Number(c.message_id) === pickerId && c.text === '—'));
    ok('old driver message was not edited', !startCleanup.some((c) => Number(c.message_id) === 9002 && c.method !== 'deleteMessage'));

    const rowsAfterStart = await prisma.ferryDriverMessage.findMany({ where: { chatId: CHAT } });
    const statusOf = (id) => rowsAfterStart.find((r) => r.messageId === id)?.cleanupStatus;
    ok('DB row statuses: archived / skipped / deleted', statusOf(pickerId) === 'ARCHIVED' && statusOf(9002) === 'SKIPPED_AGE' && statusOf(askPhotoId) === 'DELETED' && statusOf(9004) === 'DELETED', rowsAfterStart.map((r) => `${r.messageId}:${r.role}:${r.cleanupStatus}`).join(', '));
    const pendingAfterStart = rowsAfterStart.filter((r) => r.cleanupStatus == null);
    ok('only the START success stays pending', pendingAfterStart.length === 1 && pendingAfterStart[0].messageId === startSuccess.messageId, `pending=${pendingAfterStart.map((r) => r.messageId).join(',')}`);
    const auditAfterStart = await prisma.auditLog.count({ where: { recordId: trip.id } });
    ok('audit rows untouched by START cleanup (never removed)', auditAfterStart >= auditAfterReject && auditAfterReject >= 1 && (await prisma.auditLog.count({ where: { recordId: trip.id, action: 'FERRY_START_REJECTED' } })) >= 1, `before=${auditAfterReject} after=${auditAfterStart}`);

    // ---- END ----
    const cleanupBeforeEnd = cleanupCalls.filter((c) => !c._botApi).length;
    await sendUpdate(msg(9005, { text: '/ferry' }));
    const returnCard = sent[sent.length - 1];
    ok('return card asks for the return photo/number', /🏁 ရုံးပြန်ရောက်/.test(returnCard.text), returnCard.text.slice(0, 80));

    await sendUpdate(photoMsg(9006, String(endKm), 'end'));
    const endSuccess = sent[sent.length - 1];
    const endTrip = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, endOdoKm: true, endOdoPhoto: true, status: true },
    });
    ok('END closed the trip with reading and photo', endTrip?.status === 'CLOSED' && endTrip?.endOdoKm === endKm && !!endTrip?.endOdoPhoto, JSON.stringify(endTrip));
    ok('END success carries start → end', endSuccess.text.includes(startKm.toLocaleString('en-US') + ' → ' + endKm.toLocaleString('en-US')), endSuccess.text.slice(0, 100));

    const endPhotoFile = endTrip?.endOdoPhoto ? toFilePath(endTrip.endOdoPhoto) : '';
    ok('stored start + end photo files still exist after cleanup', fs.existsSync(startPhotoFile) && fs.existsSync(endPhotoFile), `${startPhotoFile}, ${endPhotoFile}`);

    const endCleanup = cleanupCalls.filter((c) => !c._botApi).slice(cleanupBeforeEnd);
    const endDeleteIds = endCleanup.filter((c) => c.method === 'deleteMessage').map((c) => Number(c.message_id));
    ok('END cleanup deleted START success, return card and return photo', endDeleteIds.includes(startSuccess.messageId) && endDeleteIds.includes(returnCard.messageId) && endDeleteIds.includes(9006), `deletes=${endDeleteIds.join(',')}`);

    const rowsAfterEnd = await prisma.ferryDriverMessage.findMany({ where: { chatId: CHAT } });
    const pendingAfterEnd = rowsAfterEnd.filter((r) => r.cleanupStatus == null);
    ok('only the final END success remains pending', pendingAfterEnd.length === 1 && pendingAfterEnd[0].messageId === endSuccess.messageId && pendingAfterEnd[0].role === 'BOT', `pending=${pendingAfterEnd.map((r) => r.messageId).join(',')}`);
    const auditAfterEnd = await prisma.auditLog.count({ where: { recordId: trip.id } });
    ok('audit rows untouched by END cleanup (never removed)', auditAfterEnd >= auditAfterStart && (await prisma.auditLog.count({ where: { recordId: trip.id, action: 'FERRY_START_REJECTED' } })) >= 1, `before=${auditAfterStart} after=${auditAfterEnd}`);
    ok('trip reading/photo columns unchanged by cleanup', endTrip?.startOdoKm === startKm && endTrip?.endOdoKm === endKm && endTrip?.startOdoPhoto === startTrip.startOdoPhoto && endTrip?.endOdoPhoto === endTrip.endOdoPhoto);
  } catch (e) {
    fatal = e;
  } finally {
    try {
      const ids = state.trips.filter(Boolean);
      const allIds = [...ids, state.fixtureId].filter(Boolean);
      const photoNames = [];
      for (const id of allIds) {
        const t = await prisma.ferryTrip.findUnique({ where: { id }, select: { startOdoPhoto: true, endOdoPhoto: true, rejectedOdoPhoto: true } }).catch(() => null);
        if (t?.startOdoPhoto) photoNames.push(t.startOdoPhoto);
        if (t?.endOdoPhoto) photoNames.push(t.endOdoPhoto);
        if (t?.rejectedOdoPhoto) photoNames.push(t.rejectedOdoPhoto);
      }
      if (allIds.length) {
        await prisma.auditLog.deleteMany({ where: { recordId: { in: allIds } } });
        await prisma.ferryTrip.deleteMany({ where: { id: { in: allIds } } });
      }
      await prisma.notification.deleteMany({ where: { createdAt: { gte: state.notifFrom }, link: '/fleet?tab=ferry' } });
      await prisma.ferryDriverMessage.deleteMany({ where: { chatId: CHAT } });
      await prisma.telegramInboundMessage.deleteMany({ where: { chatId: CHAT } });
      for (const rel of photoNames) {
        try {
          fs.unlinkSync(toFilePath(rel));
        } catch {
          /* already gone */
        }
      }
      if (state.vehicle) await prisma.vehicle.update({ where: { id: state.vehicle.id }, data: { status: state.vehicle.status, currentMileage: state.vehicle.currentMileage } });
      if (state.driver) await prisma.driver.update({ where: { id: state.driver.id }, data: { status: state.driver.status, telegramChatId: state.driver.telegramChatId } });
      ok('fixtures restored (no probe rows left)', (await prisma.ferryTrip.count({ where: { id: { in: allIds } } })) === 0 && (await prisma.ferryDriverMessage.count({ where: { chatId: CHAT } })) === 0);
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
