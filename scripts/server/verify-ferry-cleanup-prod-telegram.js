#!/usr/bin/env node
/**
 * Real-Telegram verification of Ferry chat cleanup on PRODUCTION.
 *
 * Runs inside ams-backend-1 against the production DB and the real bot token
 * (system_settings.telegram.bot_token) via the real Telegram Bot API. It does
 * NOT start a second poll loop: it constructs the real services directly.
 *
 * Flow: /ferry picker -> pick car -> start photo -> start number -> START
 * success -> /ferry return card -> end photo+number -> END success.
 * Old messages are deleted by the real Bot API; only the final END success
 * bubble stays in the chat (kept on purpose as evidence). A fresh bot message
 * is used to test the >48h "—" archive path with the real editMessageText API
 * (delete refusal simulated, because fresh messages cannot be 48h old), then
 * that archived message is deleted.
 *
 * Every temporary DB row, uploaded test photo, driver/vehicle change is
 * restored in finally. Run:
 *   docker cp scripts/server/verify-ferry-cleanup-prod-telegram.js ams-backend-1:/tmp/ &&
 *   docker exec -e CLAMAV_ENABLED=false ams-backend-1 node /tmp/verify-ferry-cleanup-prod-telegram.js
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const DIST = process.env.AMS_DIST || '/app/dist';
const { PrismaClient } = require('/app/node_modules/@prisma/client');
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { FerryService } = require(`${DIST}/cars/ferry.service`);
const { FerryTelegramService } = require(`${DIST}/cars/ferry-telegram.service`);
const { OdometerCaptureService } = require(`${DIST}/cars/odometer-capture.service`);
const { cleanupDriverMessage } = require(`${DIST}/telegram/driver-message-cleanup`);
const { listFerryFreeCars } = require(`${DIST}/cars/ferry-availability.util`);
const { lastVehicleReading } = require(`${DIST}/cars/vehicle-reading.util`);

const UPLOAD_PATH = process.env.UPLOAD_PATH || '/app/uploads';
const CHAT = process.env.TG_CHAT || '1501493695';
const toFilePath = (p) =>
  String(p).startsWith('/uploads/')
    ? path.join(UPLOAD_PATH, String(p).replace(/^\/uploads\//, ''))
    : path.join(UPLOAD_PATH, 'ferry', String(p));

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
  const prisma = new PrismaClient();
  const auditEntries = [];
  const auditStub = { log: async (entry) => { auditEntries.push(entry); return {}; } };
  const notificationsStub = { notifyMany: async () => [] };
  const permissionsStub = {
    usersWithPermissions: async () => [],
    forUser: async () => [],
    userHas: async () => false,
  };
  const tg = new TelegramService(prisma, auditStub, permissionsStub, { publish() {} });

  const tokenRow = await prisma.systemSetting.findUnique({ where: { key: 'telegram.bot_token' } });
  const token = tokenRow?.value?.trim();
  if (!token) throw new Error('production telegram.bot_token is missing — cannot run real Telegram check');
  tg.cachedToken = token;
  tg.cachedEnabled = true;
  tg.lastConfigCheck = Date.now() + 1e12;

  const sent = [];
  const apiLog = [];
  const origSendRawReturningId = tg.sendRawReturningId.bind(tg);
  tg.sendRawReturningId = async (chat, text, extra = {}) => {
    const id = await origSendRawReturningId(chat, text, extra);
    sent.push({ chat: String(chat), text, messageId: id });
    return id;
  };
  const origCleanupApi = tg.cleanupApi.bind(tg);
  tg.cleanupApi = async () => {
    const api = await origCleanupApi();
    if (!api) return api;
    return async (method, payload) => {
      const r = await api(method, payload);
      apiLog.push({
        method,
        chat_id: String(payload.chat_id ?? ''),
        message_id: Number(payload.message_id ?? 0),
        text: payload.text,
        caption: payload.caption,
        ok: !!r.ok,
        description: r.description,
        result: r.result,
      });
      return r;
    };
  };

  const capture = new OdometerCaptureService(auditStub);
  const ferry = new FerryService(prisma, auditStub, capture, tg, notificationsStub, permissionsStub);
  const bot = new FerryTelegramService(prisma, ferry, tg, notificationsStub, permissionsStub);
  bot.wire();

  const photoStart = makePng(962, 271);
  const photoEnd = makePng(962, 272);
  const state = { tripIds: [], driver: null, vehicle: null };
  let finalSuccessId = null;
  let fatal = null;
  const auditBefore = await prisma.auditLog.count();
  const notificationBefore = await prisma.notification.count();

  try {
    const driver = await prisma.driver.findFirst({
      where: { status: 'AVAILABLE' },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, status: true, telegramChatId: true },
    });
    const free = await listFerryFreeCars(prisma);
    if (!driver || !free.length) throw new Error(`no free production driver/car (driver=${!!driver}, cars=${free.length})`);
    const carRow = await prisma.vehicle.findUnique({
      where: { id: free[0].id },
      select: { id: true, vehicleNo: true, status: true, currentMileage: true },
    });
    state.driver = { ...driver };
    state.vehicle = { ...carRow };
    await prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: CHAT, status: 'AVAILABLE' } });

    const last = await lastVehicleReading(prisma, carRow.id);
    const base = last?.km ?? carRow.currentMileage ?? 0;
    const startKm = base + 5;
    const endKm = startKm + 7;
    console.log(`\nreal chat ${CHAT} · ${driver.name} · ${carRow.vehicleNo} · last ${base} · start ${startKm} · end ${endKm}\n`);

    await bot.handleCommand(CHAT);
    const picker = sent[sent.length - 1];
    ok('real Telegram picker sent', !!picker?.messageId, picker?.messageId ? `message_id=${picker.messageId}` : JSON.stringify(sent[sent.length - 1]));

    await bot.handleCallback(`ferry:pick:${carRow.id}`, CHAT);
    const askPhoto = sent[sent.length - 1];
    const trip = await prisma.ferryTrip.findFirst({ where: { driverId: driver.id, status: 'OPEN' } });
    if (!trip) throw new Error('pick did not open a ferry trip');
    state.tripIds.push(trip.id);
    ok('real Telegram start prompt sent', askPhoto.messageId > picker.messageId, `message_id=${askPhoto.messageId}`);

    await bot.handlePhoto(CHAT, { buffer: photoStart, size: photoStart.length });
    const askNumber = sent[sent.length - 1];
    await bot.handleText(CHAT, String(startKm));
    const startSuccess = sent[sent.length - 1];

    const startTrip = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, status: true },
    });
    ok('production trip stored START reading + photo', startTrip?.startOdoKm === startKm && !!startTrip?.startOdoPhoto, JSON.stringify(startTrip));
    const startPhotoFile = startTrip?.startOdoPhoto ? toFilePath(startTrip.startOdoPhoto) : '';
    ok('stored START photo file exists', !!startPhotoFile && fs.existsSync(startPhotoFile), startPhotoFile);
    ok('START success message is the last real Telegram message', /မှတ်တမ်းတင်ပြီး/.test(startSuccess.text), `message_id=${startSuccess.messageId}`);

    const rowsAfterStart = await prisma.ferryDriverMessage.findMany({ where: { chatId: CHAT } });
    const statusOf = (id) => rowsAfterStart.find((r) => r.messageId === id)?.cleanupStatus;
    ok(
      'real Bot API delete succeeded for picker/ask-photo/ask-number',
      [picker.messageId, askPhoto.messageId, askNumber.messageId].every((id) => statusOf(id) === 'DELETED') &&
        [picker.messageId, askPhoto.messageId, askNumber.messageId].every((id) =>
          apiLog.some((l) => l.method === 'deleteMessage' && l.message_id === id && l.ok),
        ),
      [picker.messageId, askPhoto.messageId, askNumber.messageId].map((id) => `${id}:${statusOf(id)}`).join(', '),
    );
    const pendingAfterStart = rowsAfterStart.filter((r) => r.cleanupStatus == null);
    ok(
      'only START success stays pending after START',
      pendingAfterStart.length === 1 && pendingAfterStart[0].messageId === startSuccess.messageId,
      `pending=${pendingAfterStart.map((r) => r.messageId).join(',')}`,
    );

    await bot.handleCommand(CHAT);
    const returnCard = sent[sent.length - 1];
    await bot.handlePhoto(CHAT, { buffer: photoEnd, size: photoEnd.length }, endKm);
    const endSuccess = sent[sent.length - 1];
    finalSuccessId = endSuccess.messageId;

    const endTrip = await prisma.ferryTrip.findUnique({
      where: { id: trip.id },
      select: { startOdoKm: true, startOdoPhoto: true, endOdoKm: true, endOdoPhoto: true, status: true },
    });
    ok(
      'production trip stored END reading + photo and closed',
      endTrip?.status === 'CLOSED' && endTrip?.endOdoKm === endKm && !!endTrip?.endOdoPhoto,
      JSON.stringify(endTrip),
    );
    const endPhotoFile = endTrip?.endOdoPhoto ? toFilePath(endTrip.endOdoPhoto) : '';
    ok('both stored photo files still exist after cleanup', fs.existsSync(startPhotoFile) && fs.existsSync(endPhotoFile), `${startPhotoFile}, ${endPhotoFile}`);
    ok(
      'END success carries start → end',
      endSuccess.text.includes(startKm.toLocaleString('en-US') + ' → ' + endKm.toLocaleString('en-US')),
      `message_id=${endSuccess.messageId}`,
    );

    const rowsAfterEnd = await prisma.ferryDriverMessage.findMany({ where: { chatId: CHAT } });
    const statusOf2 = (id) => rowsAfterEnd.find((r) => r.messageId === id)?.cleanupStatus;
    ok(
      'real Bot API delete succeeded for START success + return card',
      statusOf2(startSuccess.messageId) === 'DELETED' &&
        statusOf2(returnCard.messageId) === 'DELETED' &&
        [startSuccess.messageId, returnCard.messageId].every((id) =>
          apiLog.some((l) => l.method === 'deleteMessage' && l.message_id === id && l.ok),
        ),
      `${startSuccess.messageId}:${statusOf2(startSuccess.messageId)}, ${returnCard.messageId}:${statusOf2(returnCard.messageId)}`,
    );
    const pendingAfterEnd = rowsAfterEnd.filter((r) => r.cleanupStatus == null);
    ok(
      'only the final END success remains pending in the real chat flow',
      pendingAfterEnd.length === 1 && pendingAfterEnd[0].messageId === endSuccess.messageId && pendingAfterEnd[0].role === 'BOT',
      `pending=${pendingAfterEnd.map((r) => r.messageId).join(',')} · final message_id=${endSuccess.messageId}`,
    );
    ok('audit rows untouched (audit service stubbed, total never dropped, 0 DB audit rows for the test trip)', auditEntries.length > 0 && (await prisma.auditLog.count()) >= auditBefore && (await prisma.auditLog.count({ where: { recordId: trip.id } })) === 0, `stub_entries=${auditEntries.length} total_before=${auditBefore} total_after=${await prisma.auditLog.count()}`);
    ok('notification rows untouched (stub only, total never dropped)', (await prisma.notification.count()) >= notificationBefore);

    // ---- >48h archive path: real editMessageText to "—" ----
    const oldMsgId = await origSendRawReturningId(CHAT, 'E2E archive check old bot message', {});
    ok('fresh bot message sent for archive check', !!oldMsgId, `message_id=${oldMsgId}`);
    const realCleanupApi = await tg.cleanupApi();
    const forcedOldApi = async (method, payload) => {
      if (method === 'deleteMessage' && Number(payload.message_id) === Number(oldMsgId)) {
        return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
      }
      return realCleanupApi(method, payload);
    };
    const archiveOutcome = await cleanupDriverMessage(forcedOldApi, CHAT, oldMsgId, 'BOT');
    const archiveApi = apiLog.find(
      (l) => l.method === 'editMessageText' && l.message_id === Number(oldMsgId) && l.text === '—' && l.ok,
    );
    ok(
      'old-bot path edits the real Telegram message to "—" (simulated delete refusal)',
      archiveOutcome.status === 'ARCHIVED' && !!archiveApi,
      `status=${archiveOutcome.status} via=${archiveOutcome.archivedVia ?? 'none'} api_ok=${archiveApi?.ok ?? false}`,
    );
    const delArchived = await realCleanupApi('deleteMessage', { chat_id: CHAT, message_id: Number(oldMsgId) });
    ok('archived test message removed afterward', !!delArchived.ok, `ok=${delArchived.ok}`);
  } catch (e) {
    fatal = e;
  } finally {
    try {
      // Remove any remaining test bubbles except the final END success (kept as evidence).
      const realCleanup = await tg.cleanupApi();
      if (realCleanup) {
        for (const s of sent) {
          if (!s.messageId || s.messageId === finalSuccessId) continue;
          await realCleanup('deleteMessage', { chat_id: CHAT, message_id: Number(s.messageId) }).catch(() => undefined);
        }
      }
      const photoNames = [];
      for (const id of state.tripIds) {
        const t = await prisma.ferryTrip.findUnique({ where: { id }, select: { startOdoPhoto: true, endOdoPhoto: true, rejectedOdoPhoto: true } }).catch(() => null);
        if (t?.startOdoPhoto) photoNames.push(t.startOdoPhoto);
        if (t?.endOdoPhoto) photoNames.push(t.endOdoPhoto);
        if (t?.rejectedOdoPhoto) photoNames.push(t.rejectedOdoPhoto);
      }
      if (state.tripIds.length) {
        await prisma.auditLog.deleteMany({ where: { recordId: { in: state.tripIds } } }).catch(() => undefined);
        await prisma.ferryTrip.deleteMany({ where: { id: { in: state.tripIds } } });
      }
      await prisma.ferryDriverMessage.deleteMany({ where: { chatId: CHAT } });
      for (const rel of photoNames) {
        try {
          fs.unlinkSync(toFilePath(rel));
        } catch {
          /* already gone */
        }
      }
      if (state.vehicle) await prisma.vehicle.update({ where: { id: state.vehicle.id }, data: { status: state.vehicle.status, currentMileage: state.vehicle.currentMileage } });
      if (state.driver) await prisma.driver.update({ where: { id: state.driver.id }, data: { status: state.driver.status, telegramChatId: state.driver.telegramChatId } });
      ok(
        'production fixtures restored (no probe trip/cleanup rows left)',
        (await prisma.ferryTrip.count({ where: { id: { in: state.tripIds } } })) === 0 &&
          (await prisma.ferryDriverMessage.count({ where: { chatId: CHAT } })) === 0,
      );
      if (finalSuccessId) console.log(`\nkept in real Telegram chat ${CHAT}: final END success message_id=${finalSuccessId}`);
    } catch (restoreErr) {
      console.error('E2E RESTORE ERROR', restoreErr);
      if (!fatal) fatal = restoreErr;
    }
  }
  await prisma.$disconnect().catch(() => undefined);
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
