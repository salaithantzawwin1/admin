/**
 * Stage-by-stage E2E for the car flow — runs INSIDE ams-test-backend-1.
 *
 *   Car Request → Approved → Assign Car/Driver → Noted → Ready (kilo photo +
 *   number) → Requester Delay → Back at Office (kilo photo + number)
 *
 * One Telegram account is BOTH the requester and the driver (User.telegramChatId
 * and Driver.telegramChatId both point at $TG_CHAT — different tables, so no
 * unique clash), exactly how a single person would walk through it by hand.
 *
 * Admin steps (submit/approve/assign) go through the running testing backend's
 * HTTP API; the driver/requester card taps and the two kilo photos are fed into
 * the real TelegramService router (Nest DI, token from production settings), so
 * every message you get is the one the app really sends.
 *
 * Writes only to the database it is pointed at (TEST). Cleans up in `finally`:
 * the trip's rows, notifications, audits, inbound log, chat bindings and the
 * vehicle/driver statuses go back to what they were.
 *
 * Env: TG_CHAT (required) · TG_TOKEN (optional) · AMS_E2E_CONFIRM=yes (required)
 *      API_BASE (default http://127.0.0.1:8030/api) · REQUESTER_USERNAME (default employee1)
 *
 * Exit: 0 every check passed · 1 a check failed · 2 bad config.
 */
const APP_DIR = process.env.AMS_APP_DIR || '/app';
const DIST = process.env.AMS_DIST || `${APP_DIR}/dist`;
const resolveFrom = (id) => require(require.resolve(id, { paths: [APP_DIR, __dirname] }));

const zlib = require('zlib');
const crypto = require('crypto');
const jwt = resolveFrom('jsonwebtoken');
const { NestFactory } = resolveFrom('@nestjs/core');
const { PrismaClient } = resolveFrom('@prisma/client');

const CHAT = process.env.TG_CHAT;
const API = process.env.API_BASE || 'http://127.0.0.1:3000/api';
const WANT_USER = process.env.REQUESTER_USERNAME || 'employee1';
if (!CHAT) {
  console.error('TG_CHAT is required');
  process.exit(2);
}
if (process.env.AMS_E2E_CONFIRM !== 'yes') {
  console.error('Refusing to run: this writes rows and sends real Telegram messages. Re-run with AMS_E2E_CONFIRM=yes.');
  process.exit(2);
}

const prisma = new PrismaClient();
const results = [];
const check = (ok, label, extra) => {
  results.push({ ok, label });
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const stage = (n, title) => console.log(`\n══ ${n}. ${title} ══`);

// ------------------------------------------------------------- a real photo
/** A valid 96×96 PNG — Telegram rejects a 1×1 JPEG with IMAGE_PROCESS_FAILED. */
const makePng = (size = 96) => {
  const crcTable = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = -1;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const p = row + 1 + x * 3;
      raw[p] = 40 + ((x * 2) % 200);
      raw[p + 1] = 40 + ((y * 2) % 200);
      raw[p + 2] = 200;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};
const TINY_PHOTO = makePng();

// ------------------------------------------------------------------ helpers
const readToken = async () => {
  const row = await prisma.systemSetting.findUnique({ where: { key: 'telegram.bot_token' } });
  return row ? row.value : '';
};
const sign = (user) => jwt.sign({ sub: user.id, username: user.username }, process.env.JWT_SECRET, { expiresIn: '30m' });

(async () => {
  const token = process.env.TG_TOKEN || (await readToken());

  const requester = await prisma.user.findFirst({
    where: { username: WANT_USER },
    select: { id: true, username: true, fullName: true, telegramChatId: true },
  });
  if (!requester) throw new Error(`user ${WANT_USER} not found in this database`);
  const admin = await prisma.user.findFirst({ where: { username: 'sysadmin' }, select: { id: true, username: true } });
  if (!admin) throw new Error('sysadmin not found');

  let driver = await prisma.driver.findFirst({
    where: process.env.DRIVER_NAME ? { name: process.env.DRIVER_NAME } : {},
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, status: true, telegramChatId: true },
  });
  let driverTemporary = false;
  if (!driver) {
    driver = await prisma.driver.create({ data: { name: 'E2E driver' }, select: { id: true, name: true, status: true, telegramChatId: true } });
    driverTemporary = true;
  }

  const vehicle = await prisma.vehicle.findFirst({ where: { status: 'AVAILABLE' }, select: { id: true, vehicleNo: true, status: true } });
  if (!vehicle) throw new Error('no AVAILABLE vehicle');

  // the odometer guard refuses a reading below the last return recorded for this
  // CAR or this DRIVER — start above whichever is higher so the numbers stay
  // valid on any database (the testing seed sits near zero, production does not)
  const [vehLast, drvLast] = await Promise.all([
    prisma.carAssignment.findFirst({
      where: { vehicleId: vehicle.id, endOdoKm: { not: null } },
      orderBy: { endOdoAt: 'desc' },
      select: { endOdoKm: true },
    }),
    prisma.carAssignment.findFirst({
      where: { driverId: driver.id, endOdoKm: { not: null } },
      orderBy: { endOdoAt: 'desc' },
      select: { endOdoKm: true },
    }),
  ]);
  const odoBase = Math.max(vehLast?.endOdoKm ?? 0, drvLast?.endOdoKm ?? 0, 0);
  const startKm = odoBase + 100;
  const endKm = startKm + 70;

  const rToken = sign(requester);
  const aToken = sign(admin);
  const api = async (method, path, body, tok = aToken) => {
    const r = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  };

  // Nest context = the real DI graph (odoRef, notifications, telegram all wired)
  const { AppModule } = require(`${DIST}/app.module`);
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  const tg = app.get(require(`${DIST}/telegram/telegram.service`).TelegramService);
  // the testing stack has no token, so this loop is idle — stop it anyway, this
  // process must never consume the production bot's updates
  tg.polling = false;
  // the poll loop keeps calling config() and would wipe this cache with the
  // (empty) testing settings row — pin the config for this process only
  tg.config = async () => ({ token: token || null, enabled: true });
  tg.cachedToken = token || null;
  tg.cachedEnabled = true;
  tg.lastConfigCheck = Date.now() + 1e12;

  const sent = [];
  const realCall = tg.call.bind(tg);
  tg.call = async (method, payload) => {
    const r = await realCall(method, payload);
    sent.push({ method, payload, r });
    return r;
  };

  let seq = 0;
  const feed = async (update) => {
    sent.length = 0;
    await tg.handleUpdate({ update_id: ++seq, ...update });
    return sent.slice();
  };
  const from = { id: Number(CHAT), is_bot: false, first_name: 'E2E' };
  const chat = { id: Number(CHAT), type: 'private' };
  const tap = (data, messageId) =>
    feed({ callback_query: { id: `cbe2e${Date.now()}${++seq}`, from, message: { message_id: messageId, chat }, data } });
  const text = (body) => feed({ message: { message_id: 900000 + ++seq, from, chat, date: Math.floor(Date.now() / 1000), text: body } });
  const photo = (fileId) =>
    feed({
      message: {
        message_id: 900000 + ++seq,
        from,
        chat,
        date: Math.floor(Date.now() / 1000),
        photo: [{ file_id: fileId, file_size: 1024, width: 1, height: 1 }],
      },
    });
  const lastText = (list) => {
    const t = list.filter((s) => s.method === 'sendMessage').map((s) => String(s.payload.text || ''));
    return t.length ? t[t.length - 1] : '';
  };
  const lastMsgId = (list) => {
    const s = list.filter((x) => x.method === 'sendMessage' && x.r && x.r.message_id).pop();
    return s ? s.r.message_id : null;
  };
  const keys = (list) =>
    list.flatMap((s) => ((s.payload && s.payload.reply_markup && s.payload.reply_markup.inline_keyboard) || []).flat());

  /** upload the tiny JPEG to the real bot, so the router has a real file_id to fetch */
  const uploadPhoto = async () => {
    const form = new FormData();
    form.append('chat_id', CHAT);
    form.append('photo', new Blob([TINY_PHOTO], { type: 'image/png' }), 'odo.png');
    const r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: form });
    const j = await r.json();
    if (!j.ok) throw new Error(`sendPhoto failed: ${JSON.stringify(j).slice(0, 200)}`);
    const sizes = j.result.photo || [];
    const best = sizes[sizes.length - 1];
    return best.file_id;
  };

  const oldChat = requester.telegramChatId;
  const oldDriverChat = driver.telegramChatId;
  const oldDriverStatus = driver.status;
  const oldVehicleStatus = vehicle.status;
  let docId = null;
  let docNumber = null;

  try {
    await prisma.user.update({ where: { id: requester.id }, data: { telegramChatId: CHAT } });
    await prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: CHAT } });
    console.log(
      `requester ${requester.username} + driver "${driver.name}" → chat ${CHAT} · vehicle ${vehicle.vehicleNo} · api ${API}`,
    );

    // ───────────────────────────────────────────── 1. Car Request → Approved
    stage(1, 'Car Request → Approved');
    const start = new Date(Date.now() + 2 * 86400000);
    start.setUTCHours(3, 0, 0, 0);
    const created = await api(
      'POST',
      '/cars/requests',
      { destination: 'E2E full flow', startDate: start.toISOString(), pickupLocation: 'Head Office', passengers: 2 },
      rToken,
    );
    docId = created.json && created.json.id;
    docNumber = created.json && created.json.docNumber;
    check(created.status === 201 || created.status === 200, 'the requester can create a car request', `${created.status} ${docNumber || ''}`);
    if (!docId) throw new Error(`create failed: ${JSON.stringify(created.json).slice(0, 300)}`);

    const drafted = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { status: true, requesterId: true } });
    check(!!drafted, 'the request document exists', drafted ? `status ${drafted.status}` : 'missing');

    const sub = await api('POST', `/requests/${docId}/submit`, null, rToken);
    const afterSubmit = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { status: true } });
    check(sub.status < 300 && ['SUBMITTED', 'PENDING', 'PENDING_APPROVAL'].includes(afterSubmit.status), 'the requester submits it', `${sub.status} · ${afterSubmit.status}`);

    const appr = await api('POST', `/requests/${docId}/approve`, {}, aToken);
    const afterApprove = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { status: true } });
    check(appr.status < 300 && afterApprove.status === 'APPROVED', 'the admin approves it', `${appr.status} · ${afterApprove.status}`);

    const reqNotif = await prisma.notification.findFirst({
      where: { requestId: docId, userId: requester.id },
      orderBy: { createdAt: 'desc' },
      select: { type: true, title: true },
    });
    check(!!reqNotif, 'the requester gets an approval notification', reqNotif ? `${reqNotif.type} · ${reqNotif.title}` : 'none');

    // ───────────────────────────────────────── 2. Assign Car / Driver
    stage(2, 'Assign Car / Driver');
    const assigned = await api('POST', `/cars/requests/${docId}/assign`, { vehicleId: vehicle.id, driverId: driver.id }, aToken);
    const row = await prisma.carAssignment.findUnique({
      where: { requestId: docId },
      select: { id: true, driverId: true, vehicleId: true, assignedById: true },
    });
    const asg = row ? row.id : null;
    check(assigned.status < 300 && !!row, 'the admin assigns car + driver', `${assigned.status} · assignment ${asg ? asg.slice(0, 8) : 'none'}`);
    check(!!row && row.driverId === driver.id && row.vehicleId === vehicle.id, 'the assignment points at that car and driver');
    const vehAfter = await prisma.vehicle.findUnique({ where: { id: vehicle.id }, select: { status: true } });
    check(vehAfter.status !== 'AVAILABLE', 'the car is no longer free', vehAfter.status);
    const asgNotif = await prisma.notification.findFirst({
      where: { requestId: docId, userId: requester.id, type: 'CAR_ASSIGNED' },
      select: { type: true, title: true },
    });
    check(!!asgNotif, 'the requester is told a car was assigned', asgNotif ? `${asgNotif.type} · ${asgNotif.title}` : 'none');
    if (!asg) throw new Error('no assignment — cannot continue');
    // the driver's card message id: the live backend sent that card to this chat,
    // and a tap on any OTHER message is refused as stale
    const driverCardId = async () =>
      (await prisma.carAssignment.findUnique({ where: { id: asg }, select: { telegramMessageId: true } }))?.telegramMessageId ?? 1;

    // ───────────────────────────────────────── 3a. Noted
    stage('3a', 'Noted → Ready (kilo photo + number)');
    let out = await tap(`noted:${asg}`, await driverCardId());
    const noted = await prisma.carAssignment.findUnique({ where: { id: asg }, select: { driverNotedAt: true } });
    check(!!noted.driverNotedAt, 'the driver taps Noted → driverNotedAt stamped', noted.driverNotedAt ? noted.driverNotedAt.toISOString() : 'null');
    check(sent.some((s) => s.method === 'sendMessage'), 'the requester hears about it', lastText(out).split('\n')[0]);

    // ───────────────────────────────────────── 3b. Ready → kilo gate
    /**
     * Tap the stage, send the dashboard photo, then the number. Which sentence
     * comes first depends on what the chat already holds (a number typed a few
     * seconds earlier shortens the prompt), so this checks the state, not one
     * exact wording.
     */
    const captureKilo = async (cb, label) => {
      let list = await tap(cb, await driverCardId());
      const prompts = list.filter((s) => s.method === 'sendMessage').map((s) => String(s.payload.text || ''));
      const ready = cb.startsWith('arrived');
      const col = ready ? 'driverArrivedAt' : 'driverBackAtOfficeAt';
      const kmCol = ready ? 'startOdoKm' : 'endOdoKm';
      check(
        prompts.some((t) => t.includes('ဓာတ်ပုံ') || t.includes('odometer') || t.includes('/cancel')),
        `${label} asks for the kilo evidence`,
        (prompts[0] || '').split('\n')[0],
      );
      const pre = await prisma.carAssignment.findUnique({ where: { id: asg }, select: { [col]: true, [kmCol]: true } });
      check(!pre[col] && pre[kmCol] == null, `the ${label} tap alone does NOT stamp it (kilo gate)`, `${col} ${pre[col] || 'null'}`);
      const file = await uploadPhoto();
      list = await photo(file);
      list = await text(String(ready ? startKm : endKm));
      return list;
    };

    out = await captureKilo(`arrived:${asg}`, 'Ready');
    const startDone = lastText(out);
    const afterReady = await prisma.carAssignment.findUnique({
      where: { id: asg },
      select: { driverArrivedAt: true, startOdoKm: true, startOdoAt: true, startOdoPhoto: true },
    });
    check(afterReady.startOdoKm === startKm, 'the typed number is recorded', `startOdoKm ${afterReady.startOdoKm}`);
    check(!!afterReady.driverArrivedAt, 'photo + number together stamp Ready', afterReady.driverArrivedAt ? afterReady.driverArrivedAt.toISOString() : 'null');
    check(startDone.includes('Odometer'), 'the driver gets the confirmation', startDone.split('\n')[0]);
    const inProgress = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { status: true } });
    check(inProgress.status === 'IN_PROGRESS', 'the booking is now IN_PROGRESS', inProgress.status);

    const readyCard = sent.filter((s) => s.method === 'sendMessage' && s.r && s.r.message_id).pop();
    const readyCardId = readyCard ? readyCard.r.message_id : null;
    const readyKeys = keys(sent);
    check(
      !!readyKeys.find((b) => b.callback_data === `rlate:15:${asg}`) && !!readyKeys.find((b) => b.callback_data === `rlate:30:${asg}`),
      'the requester gets the Ready card with ⏰ 15 / ⏰ 30',
      readyKeys.map((b) => b.text).join(' · ') || 'no buttons',
    );

    // ───────────────────────────────────────── 4. Requester Delay
    stage(4, 'Requester Delay (⏰)');
    out = await tap(`rlate:15:${asg}`, readyCardId);
    const delay = await prisma.carAssignment.findUnique({
      where: { id: asg },
      select: { requesterDelayUntil: true, requesterDelayMinutes: true },
    });
    check(
      delay.requesterDelayMinutes === 15 &&
        delay.requesterDelayUntil &&
        Math.abs(delay.requesterDelayUntil.getTime() - (Date.now() + 15 * 60000)) < 120000,
      'the ⏰ 15 tap stores until ≈ now+15m',
      `${delay.requesterDelayMinutes} min · ${delay.requesterDelayUntil ? delay.requesterDelayUntil.toISOString() : 'null'}`,
    );
    const delayAudit = await prisma.auditLog.findFirst({
      where: { action: 'CAR_REQUESTER_DELAY_REPORTED', recordId: docId },
      orderBy: { createdAt: 'desc' },
      select: { newValue: true },
    });
    check(!!delayAudit && delayAudit.newValue && delayAudit.newValue.source === 'telegram', 'the report is audited (source telegram)', delayAudit ? `minutes ${delayAudit.newValue.minutes}` : 'none');
    check(
      !!keys(out).find((b) => b.callback_data === `drvnoshow:${asg}`),
      'the driver gets "requester will be 15 min late" with the ⚠️ button',
      lastText(out).split('\n')[0],
    );
    const stillOpen = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { status: true } });
    check(stillOpen.status === 'IN_PROGRESS', 'the booking itself is untouched', stillOpen.status);

    // ───────────────────────────────────────── 3c. Back at Office → kilo gate
    stage('3b', 'Back at Office (kilo photo + number)');
    out = await captureKilo(`returned:${asg}`, 'Back at Office');
    const backDone = lastText(out);
    const afterBack = await prisma.carAssignment.findUnique({
      where: { id: asg },
      select: { driverBackAtOfficeAt: true, endOdoKm: true, endOdoAt: true, endOdoPhoto: true, startOdoPhoto: true, requesterDelayUntil: true, requesterDelayMinutes: true },
    });
    check(afterBack.endOdoKm === endKm, 'the return number is recorded', `endOdoKm ${afterBack.endOdoKm} (start ${startKm})`);
    check(!!afterBack.driverBackAtOfficeAt, 'photo + number close the trip', afterBack.driverBackAtOfficeAt ? afterBack.driverBackAtOfficeAt.toISOString() : 'null');
    check(backDone.includes('Back at Office'), 'the driver is told the trip closed', backDone.split('\n').pop());
    check(
      afterBack.requesterDelayMinutes === 15 && !!afterBack.requesterDelayUntil,
      'the reported delay SURVIVES the close (Stage 1 fix)',
      `${afterBack.requesterDelayMinutes} min · ${afterBack.requesterDelayUntil ? afterBack.requesterDelayUntil.toISOString() : 'null'}`,
    );
    const closed = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { status: true } });
    check(closed.status === 'COMPLETED', 'the document is COMPLETED', closed.status);
    const vehFree = await prisma.vehicle.findUnique({ where: { id: vehicle.id }, select: { status: true } });
    const drvFree = await prisma.driver.findUnique({ where: { id: driver.id }, select: { status: true } });
    check(vehFree.status === 'AVAILABLE', 'the car is free again', vehFree.status);
    check(['AVAILABLE', 'ACTIVE'].includes(drvFree.status), 'the driver is free again', drvFree.status);
    check(
      !!afterBack.startOdoPhoto && !!afterBack.endOdoPhoto,
      'both kilo photos are kept as evidence (startOdoPhoto / endOdoPhoto)',
      `start ${afterBack.startOdoPhoto ? 'yes' : 'no'} · end ${afterBack.endOdoPhoto ? 'yes' : 'no'}`,
    );
  } finally {
    try {
      if (docId) {
        const asgId = (await prisma.carAssignment.findUnique({ where: { requestId: docId }, select: { id: true } }))?.id;
        if (asgId) {
          await prisma.$executeRawUnsafe(`DELETE FROM car_assignments WHERE id = $1::uuid`, asgId).catch(() => 0);
        }
        await prisma.notification.deleteMany({ where: { requestId: docId } }).catch(() => 0);
        await prisma.auditLog.deleteMany({ where: { recordId: docId } }).catch(() => 0);
        if (asgId) await prisma.auditLog.deleteMany({ where: { recordId: asgId } }).catch(() => 0);
        await prisma.$executeRawUnsafe(`DELETE FROM car_requests WHERE "requestId" = $1::uuid`, docId).catch(() => 0);
        await prisma.$executeRawUnsafe(`DELETE FROM request_documents WHERE id = $1::uuid`, docId).catch(() => 0);
        const doc = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { id: true } }).catch(() => null);
        if (doc) console.log(`WARNING: document row ${doc.id} survived cleanup`);
      }
      await prisma.vehicle.update({ where: { id: vehicle.id }, data: { status: oldVehicleStatus } }).catch(() => 0);
      await prisma.driver.update({ where: { id: driver.id }, data: { status: oldDriverStatus, telegramChatId: oldDriverChat } }).catch(() => 0);
      if (driverTemporary) await prisma.driver.delete({ where: { id: driver.id } }).catch(() => 0);
      await prisma.user.update({ where: { id: requester.id }, data: { telegramChatId: oldChat } }).catch(() => 0);
      console.log(`cleanup: ${docNumber || 'trip'} removed, bindings + vehicle/driver statuses restored`);
    } catch (e) {
      console.log(`cleanup warning: ${(e && e.message) || e}`);
    }
    await app.close().catch(() => undefined);
    await prisma.$disconnect();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `\nFAILED (${failed.length} of ${results.length})` : `\nALL CHECKS PASSED (${results.length})`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('ERROR', (e && e.message) || e);
  process.exit(1);
});
