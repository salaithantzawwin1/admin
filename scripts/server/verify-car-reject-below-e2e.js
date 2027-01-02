#!/usr/bin/env node
/**
 * Live Telegram E2E on the :8030 TESTING stack for Car Start/End odometer refusals.
 *
 * Clean-card mode must post the ⚠️ refusal as a NEW bot message below the
 * driver's rejected photo+caption (like Ferry), delete the older leg card above
 * the photo, and move the tracked leg card to the refusal message. Covers both
 * Start (READY, below last return) and End (BACK, below departure), plus a valid
 * retry that finalizes on the moved card and cleans the rejected inputs.
 *
 * Uses the real testing bot token/chat (no second poll loop; updates go through
 * TelegramService.handleUpdate). Restores fixtures, uploads and Telegram messages.
 * Set TG_DRY_RUN=1 to run the same checks against the testing build + testing DB
 * with a stubbed Bot API (no real Telegram messages sent) while the shared test
 * chat is in use.
 *
 * Run: docker cp scripts/server/verify-car-reject-below-e2e.js ams-test-backend-1:/tmp/ &&
 *      docker exec -e CLAMAV_ENABLED=false -e AMS_E2E_CONFIRM=yes ams-test-backend-1 node /tmp/verify-car-reject-below-e2e.js
 */
process.env.CLAMAV_ENABLED = 'false';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const DIST = process.env.AMS_DIST || '/app/dist';
const { PrismaService } = require(`${DIST}/prisma/prisma.module`);
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { CarsService } = require(`${DIST}/cars/cars.service`);
const { AuditService } = require(`${DIST}/audit/audit.service`);

const DRY = process.env.TG_DRY_RUN === '1';
const CHAT = DRY ? '990003' : (process.env.TG_CHAT || '1501493695');
const UPLOAD_PATH = process.env.UPLOAD_PATH || '/app/uploads';
const fmt = (n) => n.toLocaleString('en-US');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (process.env.AMS_E2E_CONFIRM !== 'yes') {
  console.error('Refusing: set AMS_E2E_CONFIRM=yes');
  process.exit(2);
}

const results = [];
const check = (ok, label, extra) => {
  results.push({ ok: !!ok, label });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${extra ? ` | ${extra}` : ''}`);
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
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rawBuffer, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function fileOf(name) {
  if (!name) return '';
  const candidates = [
    path.join(UPLOAD_PATH, 'odometer', 'pending', name),
    path.join(UPLOAD_PATH, 'odometer', name),
    path.join(UPLOAD_PATH, 'odometer', 'rejected', name),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

(async () => {
  const prisma = new PrismaService();
  await prisma.$connect();
  const tokenRow = await prisma.systemSetting.findUnique({ where: { key: 'telegram.bot_token' } });
  const token = tokenRow && tokenRow.value ? String(tokenRow.value).trim() : '';
  if (!token) throw new Error('test DB telegram.bot_token is empty');
  const API = (m) => `https://api.telegram.org/bot${token}/${m}`;

  // Dry-run mode exercises the deployed testing build + testing DB without
  // sending any message to the shared test chat (which may be in active use).
  const DRY_FILES = new Map();
  const makeDryFetch = () => {
    let seq = 500000;
    const jsonRes = (obj) => ({ ok: true, status: 200, json: async () => obj, clone: () => ({ json: async () => obj }) });
    return async (url, init) => {
      const u = String(url);
      if (u.includes('/file/bot')) {
        const m = /\/photos\/(dryfile-[^/]+)\.png/.exec(u);
        const buf = m ? DRY_FILES.get(m[1]) : Buffer.from('dry');
        return { ok: true, status: 200, arrayBuffer: async () => buf || Buffer.from('dry') };
      }
      const method = u.split('/').pop().split('?')[0];
      const fields = {};
      let fileBuf = null;
      const body = init && init.body;
      if (typeof body === 'string') {
        try { Object.assign(fields, JSON.parse(body)); } catch { /* ignore */ }
      } else if (body && typeof body.entries === 'function') {
        for (const [k, v] of body.entries()) {
          if (typeof v === 'string') fields[k] = v;
          else if (v && typeof v.arrayBuffer === 'function') fileBuf = Buffer.from(await v.arrayBuffer());
        }
      }
      if (method === 'getMe') return jsonRes({ ok: true, result: { id: 1, is_bot: true, username: 'glgadmintest_bot' } });
      if (method === 'getUpdates') return jsonRes({ ok: true, result: [] });
      if (method === 'deleteWebhook') return jsonRes({ ok: true, result: true });
      if (method === 'sendPhoto') {
        const id = ++seq;
        const fileId = `dryfile-${id}`;
        if (fileBuf) DRY_FILES.set(fileId, fileBuf);
        return jsonRes({
          ok: true,
          result: {
            message_id: id, chat: { id: fields.chat_id },
            photo: [{ file_id: fileId, file_unique_id: fileId, width: 962, height: 271, file_size: fileBuf ? fileBuf.length : 0 }],
          },
        });
      }
      if (method === 'sendMessage') return jsonRes({ ok: true, result: { message_id: ++seq, chat: { id: fields.chat_id } } });
      if (method === 'editMessageText' || method === 'editMessageMedia' || method === 'editMessageCaption') {
        return jsonRes({ ok: true, result: { message_id: Number(fields.message_id), chat: { id: fields.chat_id } } });
      }
      if (method === 'getFile') {
        return jsonRes({ ok: true, result: { file_id: fields.file_id, file_path: `photos/${fields.file_id}.png` } });
      }
      if (method === 'deleteMessage') return jsonRes({ ok: true, result: true });
      if (method === 'answerCallbackQuery') return jsonRes({ ok: true, result: true });
      return jsonRes({ ok: true, result: true });
    };
  };
  const origFetch = DRY ? makeDryFetch() : globalThis.fetch;

  const flags = async () => {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT key, value FROM system_settings WHERE key IN ('driver.clean_cards','car.leg_model','telegram.enabled') ORDER BY key`,
    );
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  };
  const baselineFlags = await flags();
  if (String(baselineFlags['driver.clean_cards']) !== '1') {
    throw new Error(`testing driver.clean_cards is not 1: ${JSON.stringify(baselineFlags)}`);
  }

  const employee1 = await prisma.user.findUnique({ where: { username: 'employee1' }, select: { id: true, telegramChatId: true } });
  const sysadmin = await prisma.user.findUnique({ where: { username: 'sysadmin' }, select: { id: true } });
  const driver = await prisma.driver.findFirst({
    where: { name: 'U Aung Kyaw' },
    select: { id: true, name: true, status: true, telegramChatId: true },
  });
  if (!employee1 || !sysadmin || !driver) throw new Error('baseline employee1/sysadmin/driver U Aung Kyaw missing');
  if (!DRY && String(driver.telegramChatId) !== CHAT) {
    throw new Error(`baseline driver chat differs from ${CHAT}: ${driver.telegramChatId}`);
  }
  const activeLive = async () => Number((await prisma.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM car_assignments WHERE "driverId"=$1::uuid AND "releasedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL`,
    driver.id,
  ))[0].n);
  const openFerry = async () => Number((await prisma.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM ferry_trips WHERE "driverId"=$1::uuid AND status='OPEN'`,
    driver.id,
  ))[0].n);
  if ((await activeLive()) > 0) throw new Error('driver U Aung Kyaw has an active live assignment on testing; refusing');
  if ((await openFerry()) > 0) throw new Error('driver U Aung Kyaw has an open ferry trip on testing; refusing');
  if (DRY) console.log('DRY RUN: Bot API is stubbed (testing build + testing DB; no real Telegram messages sent)');

  const botInfo = await (await origFetch(API('getMe'))).json();
  check(botInfo.ok === true, DRY ? 'dry-run Bot API stub responds (getMe)' : 'testing bot token works (getMe)', `bot=@${botInfo.result && botInfo.result.username}`);

  const countTables = async () => {
    const q = async (t) => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${t}`))[0].n);
    return {
      assignments: await q('car_assignments'), requests: await q('car_requests'), docs: await q('request_documents'),
      vehicles: await q('vehicles'), ferryTrips: await q('ferry_trips'), messages: await q('car_driver_messages'),
      audits: await q('audit_logs'), notifications: await q('notifications'), inbound: await q('telegram_inbound_messages'),
    };
  };
  const baselineCounts = await countTables();
  const inboundBefore = new Set((await prisma.$queryRawUnsafe(
    `SELECT id FROM telegram_inbound_messages WHERE "chatId"::text=$1`, CHAT,
  )).map((r) => String(r.id)));

  // Capture Telegram API results made by this process only.
  let apiCalls = [];
  let capturePromises = [];
  const msgIds = new Set();
  const parseBody = (body) => {
    if (!body) return {};
    if (typeof body === 'string') { try { return JSON.parse(body); } catch { return {}; } }
    if (typeof body.entries === 'function') {
      const payload = {};
      for (const [key, value] of body.entries()) {
        payload[key] = typeof value === 'string' ? value : `[file:${value && value.name ? value.name : 'blob'}]`;
      }
      if (payload.message_id != null) payload.message_id = Number(payload.message_id);
      return payload;
    }
    return body;
  };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const res = await origFetch(url, init);
    if (u.includes('api.telegram.org/bot') && !u.includes('/file/bot')) {
      const method = (u.split('/bot')[1] || '').split('/')[1]?.split('?')[0] || '';
      const payload = parseBody(init && init.body);
      const p = res.clone().json().then((j) => {
        apiCalls.push({ method, payload, ok: !!j.ok, result: j.result, description: j.description || null });
        if (j.ok && j.result && typeof j.result.message_id === 'number') msgIds.add(j.result.message_id);
      }).catch(() => {
        apiCalls.push({ method, payload, ok: false, result: null, description: 'non-json' });
      });
      capturePromises.push(p);
    }
    return res;
  };
  const settle = async (ms = 300) => {
    await sleep(ms);
    const p1 = capturePromises.splice(0);
    await Promise.all(p1);
    await sleep(100);
    const p2 = capturePromises.splice(0);
    await Promise.all(p2);
  };
  const resetCalls = () => { apiCalls = []; };
  const callsOf = (method) => apiCalls.filter((c) => c.method === method);
  const lastMsgIdOf = (c) => (c && c.ok && c.result && typeof c.result.message_id === 'number' ? c.result.message_id : null);

  const audit = new AuditService(prisma);
  const permissions = {
    forUser: async () => ['cars.assign', 'requests.create', 'approvals.act'],
    userHas: async () => true,
    usersWithPermissions: async () => [],
  };
  const events = { publish() {} };
  const tg = new TelegramService(prisma, audit, permissions, events);
  tg.cachedToken = token;
  tg.cachedEnabled = true;
  tg.lastConfigCheck = Date.now() + 1e12;
  const cars = new CarsService(prisma, permissions, {}, {}, audit, tg, {}, events);
  tg.odoRef = {
    capture: async (assignmentId, d, actor) => cars.captureOdometer(assignmentId, { stage: d.stage, km: d.km }, d.photo, actor),
  };

  const state = {
    docId: null, crId: null, asId: null, vehicleId: null, ferryTripId: null,
    tag: '', seq: 0, driverStatus: driver.status, driverChat: driver.telegramChatId,
  };
  let fatal = null;
  if (DRY) {
    await prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: CHAT } });
  }

  const rawA = async () => (await prisma.$queryRawUnsafe(
    `SELECT "driverNotedAt", "driverArrivedAt", "departedAt", "driverBackAtOfficeAt", "releasedAt",
            "startOdoKm", "endOdoKm", "startOdoPhoto", "endOdoPhoto", "pendingOdoStage", "pendingOdoKm", "pendingOdoPhoto"
     FROM car_assignments WHERE id = $1::uuid`, state.asId,
  ))[0];
  const legCard = async (stage) => {
    const row = (await prisma.$queryRawUnsafe(
      `SELECT state, "messageId", "cleanupStatus" FROM car_driver_messages
       WHERE "assignmentId"=$1::uuid AND "legStage"=$2 AND role='LEG_CARD'
       ORDER BY "createdAt" DESC LIMIT 1`, state.asId, stage,
    ))[0];
    return row ? { ...row, messageId: Number(row.messageId) } : null;
  };
  const inputRow = async (messageId) => {
    const row = (await prisma.$queryRawUnsafe(
      `SELECT role, state, "cleanupStatus" FROM car_driver_messages
       WHERE "assignmentId"=$1::uuid AND "messageId"=$2`, state.asId, messageId,
    ))[0];
    return row || null;
  };
  const rejectionAudits = async () => (await prisma.$queryRawUnsafe(
    `SELECT id, "newValue", "createdAt" FROM audit_logs
     WHERE "recordId"::text=$1 AND action='CAR_ODOMETER_REJECTED' ORDER BY "createdAt" ASC`, state.docId,
  ));

  const tap = async (data, messageId) => {
    resetCalls();
    const cbId = `cbrej${Date.now()}${++state.seq}`;
    await tg.handleUpdate({
      update_id: ++state.seq,
      callback_query: {
        id: cbId,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        message: { message_id: Number(messageId), chat: { id: Number(CHAT), type: 'private' } },
        data,
      },
    });
    await settle(350);
  };

  const sendPhotoUpdate = async (png, caption) => {
    const form = new FormData();
    form.append('chat_id', CHAT);
    form.append('photo', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'odo-live.png');
    if (caption != null) form.append('caption', String(caption));
    const res = await origFetch(API('sendPhoto'), { method: 'POST', body: form });
    const j = await res.json();
    if (!j.ok || !j.result) throw new Error(`real sendPhoto failed: ${j.description || res.status}`);
    const m = j.result;
    msgIds.add(m.message_id);
    const upd = {
      update_id: ++state.seq,
      message: {
        message_id: m.message_id,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        chat: { id: Number(CHAT), type: 'private' },
        date: Math.floor(Date.now() / 1000),
        photo: (m.photo || []).map((p) => ({
          file_id: p.file_id, file_unique_id: p.file_unique_id, width: p.width, height: p.height, file_size: p.file_size,
        })),
        ...(caption != null ? { caption: String(caption) } : {}),
      },
    };
    resetCalls();
    await tg.handleUpdate(upd);
    await settle(700);
    return m.message_id;
  };

  try {
    state.tag = crypto.randomBytes(3).toString('hex').toUpperCase();
    const vehicle = await prisma.vehicle.create({
      data: { vehicleNo: `L-REJ-${state.tag}`, brandModel: 'E2E Reject Sedan' },
      select: { id: true, vehicleNo: true },
    });
    state.vehicleId = vehicle.id;

    const now = Date.now();
    const lastReturnKm = 45200;
    const refusedStartKm = 45000;
    const fixedStartKm = 45250;
    const refusedEndKm = 45200;
    const fixedEndKm = 45300;

    // A closed ferry trip is the vehicle's last recorded return before this trip.
    const ferryFixture = await prisma.ferryTrip.create({
      data: {
        driverId: driver.id,
        vehicleId: state.vehicleId,
        status: 'CLOSED',
        startedAt: new Date(now - 6 * 3600_000),
        endedAt: new Date(now - 5 * 3600_000),
        startOdoKm: lastReturnKm - 100,
        endOdoKm: lastReturnKm,
        note: 'e2e car reject-below fixture',
      },
      select: { id: true },
    });
    state.ferryTripId = ferryFixture.id;

    state.docId = crypto.randomUUID();
    state.crId = crypto.randomUUID();
    state.asId = crypto.randomUUID();
    const docNumber = `CAR-L-REJ-${state.tag}`;
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','E2E car reject below','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      state.docId, docNumber, employee1.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,purpose,"startDate","endDate","timeSlot",status,"vehicleId","driverId","sharedTripId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,2,'E2E Reject Below','E2E car reject below',$3,$4,'FULL_DAY','IN_PROGRESS',$5::uuid,$6::uuid,NULL,now(),now())`,
      state.crId, state.docId, new Date(now - 4 * 3600_000), new Date(now + 3600_000), state.vehicleId, driver.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt","driverNotedAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$8)`,
      state.asId, state.docId, state.crId, state.vehicleId, driver.id, sysadmin.id,
      new Date(now - 3 * 3600_000), new Date(now - 2 * 3600_000),
    );
    console.log(`\nfixture: ${docNumber} · ${vehicle.vehicleNo} · ${driver.name} · last return ${fmt(lastReturnKm)} · start refusal ${fmt(refusedStartKm)} → fixed ${fmt(fixedStartKm)} · end refusal ${fmt(refusedEndKm)} → fixed ${fmt(fixedEndKm)}\n`);

    // Send the assignment card so the driver chat has a real card to tap.
    resetCalls();
    await tg.sendAssignment(state.asId);
    await settle(300);
    const cardSend = callsOf('sendMessage').find((c) => String(c.payload.chat_id) === CHAT);
    const assignCardId = lastMsgIdOf(cardSend);
    check(!!assignCardId, 'assignment card sent to real Telegram chat', assignCardId ? `msg=${assignCardId}` : JSON.stringify(cardSend && { ok: cardSend.ok, description: cardSend.description }));

    // ---------------- START (READY): below last return ----------------
    await tap(`arrived:${state.asId}`, assignCardId);
    let readyCard = await legCard('READY');
    check(readyCard && readyCard.state === 'ASK_VEHICLE', 'Start: Ready opens one clean READY leg card', JSON.stringify(readyCard));
    const readyCardId = readyCard.messageId;
    await tap(`vehconfirm:yes:${state.asId}:READY`, readyCardId);
    readyCard = await legCard('READY');
    check(readyCard && readyCard.state === 'ASK_PHOTO' && readyCard.messageId === readyCardId, 'Start: vehicle confirm edits the READY card to ASK_PHOTO', JSON.stringify(readyCard));

    const rejectedStartPhotoId = await sendPhotoUpdate(makePng(962, 271), String(refusedStartKm));
    const startRejectCall = callsOf('sendMessage').find(
      (c) => String(c.payload.chat_id) === CHAT && /45,000/.test(String(c.payload.text || '')),
    );
    const startRejectMsgId = lastMsgIdOf(startRejectCall);
    check(!!startRejectMsgId && /45,200/.test(String(startRejectCall.payload.text || '')), 'Start: real Telegram refusal names refused number and last return', startRejectCall ? `msg=${startRejectMsgId}` : 'no sendMessage');
    check(
      !!startRejectMsgId && startRejectMsgId > rejectedStartPhotoId && startRejectMsgId > readyCardId,
      'Start: refusal is a NEW message below the rejected photo and below the old card',
      `oldCard=${readyCardId} rejectedPhoto=${rejectedStartPhotoId} refusal=${startRejectMsgId}`,
    );
    const startOldDelete = callsOf('deleteMessage').find((c) => Number(c.payload.message_id) === readyCardId);
    check(!!startOldDelete && startOldDelete.ok, 'Start: old card above the photo deleted by real Bot API', startOldDelete ? JSON.stringify(startOldDelete.result) : 'no deleteMessage');
    check(
      !callsOf('editMessageText').some((c) => Number(c.payload.message_id) === readyCardId),
      'Start: old card above the photo is not edited with the refusal',
      `edits=${callsOf('editMessageText').length}`,
    );
    readyCard = await legCard('READY');
    check(readyCard && readyCard.state === 'ERROR' && readyCard.messageId === startRejectMsgId, 'Start: tracked READY leg card moved to the refusal message', JSON.stringify(readyCard));
    const startInput = await inputRow(rejectedStartPhotoId);
    check(!!startInput && startInput.role === 'INPUT', 'Start: rejected photo tracked as driver input for later cleanup', JSON.stringify(startInput));
    let audits = await rejectionAudits();
    const startAudit = audits.find((a) => a.newValue && a.newValue.stage === 'READY');
    check(
      !!startAudit && startAudit.newValue.km === refusedStartKm && !!startAudit.newValue.photoName && fs.existsSync(fileOf(startAudit.newValue.photoName)),
      'Start: rejection audited with kept rejected photo file',
      startAudit ? JSON.stringify({ km: startAudit.newValue.km, photoName: startAudit.newValue.photoName }) : 'no audit',
    );

    // ---------------- START retry: valid photo+caption finalizes on moved card ----------------
    await tap(`arrived:${state.asId}`, assignCardId);
    readyCard = await legCard('READY');
    check(readyCard && readyCard.state === 'ASK_VEHICLE' && readyCard.messageId === startRejectMsgId, 'Start retry: Ready re-arms on the moved card', JSON.stringify(readyCard));
    await tap(`vehconfirm:yes:${state.asId}:READY`, startRejectMsgId);
    readyCard = await legCard('READY');
    check(readyCard && readyCard.state === 'ASK_PHOTO', 'Start retry: vehicle confirm asks for fresh photo on the moved card', JSON.stringify(readyCard));
    const validStartPhotoId = await sendPhotoUpdate(makePng(962, 271), String(fixedStartKm));
    let a = await rawA();
    readyCard = await legCard('READY');
    check(a.startOdoKm === fixedStartKm && !!a.driverArrivedAt, 'Start retry: valid photo+caption recorded + Ready stamped', JSON.stringify({ startOdoKm: a.startOdoKm, arrived: !!a.driverArrivedAt }));
    check(readyCard && readyCard.state === 'SAVED' && readyCard.messageId === startRejectMsgId, 'Start retry: final Start card saved on the moved message', JSON.stringify(readyCard));
    const startFinalMedia = callsOf('editMessageMedia').find((c) => Number(c.payload.message_id) === startRejectMsgId);
    check(!!startFinalMedia && startFinalMedia.ok && /Start Odometer/.test(String(startFinalMedia.payload.media || '')), 'Start retry: final Start photo+caption edited in place on real Telegram', startFinalMedia ? `msg=${startRejectMsgId}` : 'no editMessageMedia');
    const startInputCleanup = callsOf('deleteMessage').map((c) => ({ id: Number(c.payload.message_id), ok: c.ok }));
    check(
      startInputCleanup.some((d) => d.id === rejectedStartPhotoId && d.ok) && startInputCleanup.some((d) => d.id === validStartPhotoId && d.ok),
      'Start retry: rejected + accepted photo inputs deleted by real Bot API',
      JSON.stringify(startInputCleanup),
    );

    // ---------------- Before Depart / before Back: live trip answers truthfully ----------------
    await sendPhotoUpdate(makePng(962, 271), '45255');
    const preDepartText = callsOf('sendMessage').map((c) => String(c.payload.text || '')).join('\n');
    const preDepartCall = callsOf('sendMessage').find((c) => /Depart/.test(String(c.payload.text || '')));
    const preDepartPromptId = lastMsgIdOf(preDepartCall);
    check(
      /Depart/.test(preDepartText) && !/live trip တစ်ခုတည်း မတွေ့ပါ/.test(preDepartText),
      'Before Depart: photo+caption asks for Depart, not "no live trip"',
      preDepartText.slice(0, 160),
    );
    const preDepartBtn = preDepartCall?.payload?.reply_markup?.inline_keyboard?.[0]?.[0];
    check(
      preDepartBtn?.callback_data === `departtap:${state.asId}` && /Depart/.test(String(preDepartBtn?.text || '')),
      'Before Depart: prompt carries a Depart button for this trip',
      JSON.stringify(preDepartBtn),
    );
    a = await rawA();
    check(a.startOdoKm === fixedStartKm && a.departedAt === null, 'Before Depart: nothing recorded before the Depart tap', JSON.stringify({ startOdoKm: a.startOdoKm, departedAt: a.departedAt }));

    // ---------------- END (BACK): below departure ----------------
    await tap(`departtap:${state.asId}`, preDepartPromptId);
    a = await rawA();
    check(!!a.departedAt, 'Depart tap: departedAt stamped before Back', JSON.stringify({ departedAt: a.departedAt }));

    // Photo+caption sent before the Back tap (window still open): the trip exists
    // and the bot must ask the driver to tap Back at Office, never "no live trip".
    await sendPhotoUpdate(makePng(962, 271), '45260');
    const preBackText = callsOf('sendMessage').map((c) => String(c.payload.text || '')).join('\n');
    const preBackCall = callsOf('sendMessage').find((c) => /Back at Office/.test(String(c.payload.text || '')));
    const preBackPromptId = lastMsgIdOf(preBackCall);
    check(
      preBackText.includes(docNumber) && /Back at Office/.test(preBackText) && !/live trip တစ်ခုတည်း မတွေ့ပါ/.test(preBackText),
      'Before Back tap: photo+caption names the trip and asks to tap Back at Office',
      preBackText.slice(0, 200),
    );
    const preBackBtn = preBackCall?.payload?.reply_markup?.inline_keyboard?.[0]?.[0];
    check(
      preBackBtn?.callback_data === `backtap:${state.asId}` && /Back at Office/.test(String(preBackBtn?.text || '')),
      'Before Back tap: prompt carries a Back at Office button for this trip',
      JSON.stringify(preBackBtn),
    );
    a = await rawA();
    check(a.endOdoKm === null && a.pendingOdoStage === null, 'Before Back tap: no End reading or capture armed', JSON.stringify({ endOdoKm: a.endOdoKm, pendingOdoStage: a.pendingOdoStage }));

    await tap(`backtap:${state.asId}`, preBackPromptId);
    let backCard = await legCard('BACK');
    check(backCard && backCard.state === 'ASK_PHOTO', 'End: Back at Office opens the BACK card directly (no vehicle confirm)', JSON.stringify(backCard));
    const backCardId = backCard.messageId;
    const rejectedEndPhotoId = await sendPhotoUpdate(makePng(962, 271), String(refusedEndKm));
    const endRejectCall = callsOf('sendMessage').find(
      (c) => String(c.payload.chat_id) === CHAT && /45,200/.test(String(c.payload.text || '')),
    );
    const endRejectMsgId = lastMsgIdOf(endRejectCall);
    check(!!endRejectMsgId && /45,250/.test(String(endRejectCall.payload.text || '')), 'End: real Telegram refusal names refused number and departure reading', endRejectCall ? `msg=${endRejectMsgId}` : 'no sendMessage');
    check(
      !!endRejectMsgId && endRejectMsgId > rejectedEndPhotoId && endRejectMsgId > backCardId,
      'End: refusal is a NEW message below the rejected photo and below the old card',
      `oldCard=${backCardId} rejectedPhoto=${rejectedEndPhotoId} refusal=${endRejectMsgId}`,
    );
    const endOldDelete = callsOf('deleteMessage').find((c) => Number(c.payload.message_id) === backCardId);
    check(!!endOldDelete && endOldDelete.ok, 'End: old card above the photo deleted by real Bot API', endOldDelete ? JSON.stringify(endOldDelete.result) : 'no deleteMessage');
    check(
      !callsOf('editMessageText').some((c) => Number(c.payload.message_id) === backCardId),
      'End: old card above the photo is not edited with the refusal',
      `edits=${callsOf('editMessageText').length}`,
    );
    backCard = await legCard('BACK');
    check(backCard && backCard.state === 'ERROR' && backCard.messageId === endRejectMsgId, 'End: tracked BACK leg card moved to the refusal message', JSON.stringify(backCard));
    const endInput = await inputRow(rejectedEndPhotoId);
    check(!!endInput && endInput.role === 'INPUT', 'End: rejected photo tracked as driver input for later cleanup', JSON.stringify(endInput));
    audits = await rejectionAudits();
    const endAudit = audits.find((a) => a.newValue && a.newValue.stage === 'BACK');
    check(
      !!endAudit && endAudit.newValue.km === refusedEndKm && !!endAudit.newValue.photoName && fs.existsSync(fileOf(endAudit.newValue.photoName)),
      'End: rejection audited with kept rejected photo file',
      endAudit ? JSON.stringify({ km: endAudit.newValue.km, photoName: endAudit.newValue.photoName }) : 'no audit',
    );

    // ---------------- END retry: valid photo+caption, no Back re-tap, finalizes on moved card ----------------
    // The planned endDate is still in the future (early return), so the cleared
    // pending capture used to drop this retry into "no live trip". It must stay
    // on the refused BACK trip and finalize on the moved card.
    const validEndPhotoId = await sendPhotoUpdate(makePng(962, 271), String(fixedEndKm));
    const falseNoTrip = callsOf('sendMessage').find(
      (c) => String(c.payload.chat_id) === CHAT && /live trip တစ်ခုတည်း မတွေ့ပါ/.test(String(c.payload.text || '')),
    );
    check(!falseNoTrip, 'End retry: no false "no live trip" reply after the refusal');
    a = await rawA();
    backCard = await legCard('BACK');
    const docStatus = (await prisma.$queryRawUnsafe(`SELECT status FROM request_documents WHERE id=$1::uuid`, state.docId))[0]?.status;
    check(a.endOdoKm === fixedEndKm && !!a.driverBackAtOfficeAt && !!a.releasedAt, 'End retry: valid photo+caption recorded + Back stamped + released', JSON.stringify({ endOdoKm: a.endOdoKm, back: !!a.driverBackAtOfficeAt, released: !!a.releasedAt }));
    check(backCard && backCard.state === 'SAVED' && backCard.messageId === endRejectMsgId, 'End retry: final End card saved on the moved message', JSON.stringify(backCard));
    const endFinalMedia = callsOf('editMessageMedia').find((c) => Number(c.payload.message_id) === endRejectMsgId);
    check(!!endFinalMedia && endFinalMedia.ok && /End Odometer/.test(String(endFinalMedia.payload.media || '')), 'End retry: final End photo+caption edited in place on real Telegram', endFinalMedia ? `msg=${endRejectMsgId}` : 'no editMessageMedia');
    const endInputCleanup = callsOf('deleteMessage').map((c) => ({ id: Number(c.payload.message_id), ok: c.ok }));
    check(
      endInputCleanup.some((d) => d.id === rejectedEndPhotoId && d.ok) && endInputCleanup.some((d) => d.id === validEndPhotoId && d.ok),
      'End retry: rejected + accepted photo inputs deleted by real Bot API',
      JSON.stringify(endInputCleanup),
    );
    check(
      !!preBackPromptId && endInputCleanup.some((d) => d.id === preBackPromptId && d.ok),
      'End retry: tap-Back prompt cleaned after the End card saved',
      `prompt=${preBackPromptId} deleted=${JSON.stringify(endInputCleanup.map((d) => d.id))}`,
    );
    check(
      !!preDepartPromptId && endInputCleanup.some((d) => d.id === preDepartPromptId && d.ok),
      'End retry: Depart prompt cleaned after the End card saved',
      `prompt=${preDepartPromptId} deleted=${JSON.stringify(endInputCleanup.map((d) => d.id))}`,
    );
    check(docStatus === 'COMPLETED', 'End retry: request document COMPLETED', `doc=${docStatus}`);
  } catch (e) {
    fatal = e;
    check(false, 'unexpected error: ' + (e && e.message ? e.message : String(e)));
    console.error(e && e.stack ? e.stack : e);
  } finally {
    const cleanup = { errors: [], deletedMessages: 0 };
    const runStep = async (label, fn) => {
      try { await fn(); } catch (e) { cleanup.errors.push(`${label}: ${e && e.message ? e.message : e}`); }
    };
    const allTempIds = [state.docId, state.crId, state.asId, state.vehicleId, state.ferryTripId].filter(Boolean);
    const ourUploads = new Set();
    await runStep('collect uploads', async () => {
      if (state.asId) {
        const row = await rawA().catch(() => null);
        for (const name of row ? [row.startOdoPhoto, row.endOdoPhoto, row.pendingOdoPhoto] : []) {
          if (typeof name === 'string' && name) {
            ourUploads.add(path.join(UPLOAD_PATH, 'odometer', name));
            ourUploads.add(path.join(UPLOAD_PATH, 'odometer', 'pending', name));
            ourUploads.add(path.join(UPLOAD_PATH, 'odometer', 'rejected', name));
          }
        }
      }
      if (state.docId) {
        for (const a of await rejectionAudits().catch(() => [])) {
          const name = a.newValue && a.newValue.photoName;
          if (typeof name === 'string' && name) {
            ourUploads.add(path.join(UPLOAD_PATH, 'odometer', name));
            ourUploads.add(path.join(UPLOAD_PATH, 'odometer', 'pending', name));
            ourUploads.add(path.join(UPLOAD_PATH, 'odometer', 'rejected', name));
          }
        }
      }
    });

    await runStep('detach active legs', async () => {
      if (state.asId) await prisma.$executeRawUnsafe(`UPDATE car_assignments SET "activeLegId"=NULL WHERE id=$1::uuid`, state.asId);
    });
    const delWhere = async (table, clauses) => {
      const parts = [];
      const params = [];
      for (const [col, ids] of clauses) {
        if (!ids || !ids.filter(Boolean).length) continue;
        const ph = ids.filter(Boolean).map((v) => { params.push(String(v)); return `$${params.length}::text`; }).join(',');
        parts.push(`"${col}"::text IN (${ph})`);
      }
      if (!parts.length) return;
      await prisma.$executeRawUnsafe(`DELETE FROM ${table} WHERE ${parts.join(' OR ')}`, ...params);
    };
    for (const [table, clauses] of [
      ['trip_change_logs', [['requestId', [state.docId]], ['assignmentId', [state.asId]]]],
      ['car_trips', [['assignmentId', [state.asId]]]],
      ['car_trip_legs', [['requestId', [state.docId]], ['assignmentId', [state.asId]]]],
      ['car_driver_messages', [['assignmentId', [state.asId]]]],
      ['car_assignments', [['id', [state.asId]]]],
      ['car_requests', [['id', [state.crId]]]],
      ['notifications', [['requestId', [state.docId]]]],
      ['request_documents', [['id', [state.docId]]]],
      ['audit_logs', [['recordId', allTempIds]]],
      ['ferry_trips', [['id', [state.ferryTripId]]]],
      ['vehicles', [['id', [state.vehicleId]]]],
    ]) await runStep(`delete ${table}`, () => delWhere(table, clauses));

    await runStep('delete new inbound rows', async () => {
      const rows = await prisma.$queryRawUnsafe(`SELECT id FROM telegram_inbound_messages WHERE "chatId"::text=$1`, CHAT);
      const newIds = rows.map((r) => String(r.id)).filter((id) => !inboundBefore.has(id));
      for (const id of newIds) await prisma.$executeRawUnsafe(`DELETE FROM telegram_inbound_messages WHERE id::text=$1`, id);
    });

    await runStep('restore driver status', async () => {
      await prisma.driver.update({
        where: { id: driver.id },
        data: { status: state.driverStatus, telegramChatId: state.driverChat },
      });
    });

    for (const file of ourUploads) {
      await runStep(`unlink ${path.basename(file)}`, async () => { try { fs.unlinkSync(file); } catch (e) { if (e && e.code !== 'ENOENT') throw e; } });
    }
    await runStep('delete telegram messages', async () => {
      for (const id of msgIds) {
        try {
          const r = await origFetch(API('deleteMessage'), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, message_id: id }),
          });
          const j = await r.json();
          if (j.ok) cleanup.deletedMessages += 1;
        } catch { /* already gone */ }
      }
    });
    await sleep(200);
    await runStep('verify cleanup', async () => {
      const leftovers = {
        docs: state.docId ? Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM request_documents WHERE id=$1::uuid`, state.docId))[0].n) : 0,
        assignments: state.asId ? Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM car_assignments WHERE id=$1::uuid`, state.asId))[0].n) : 0,
        vehicles: state.vehicleId ? Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM vehicles WHERE id=$1::uuid`, state.vehicleId))[0].n) : 0,
        ferryTrips: state.ferryTripId ? Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ferry_trips WHERE id=$1::uuid`, state.ferryTripId))[0].n) : 0,
        messages: state.asId ? Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM car_driver_messages WHERE "assignmentId"=$1::uuid`, state.asId))[0].n) : 0,
        audits: state.docId ? Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM audit_logs WHERE "recordId"::text=$1`, state.docId))[0].n) : 0,
        uploads: [...ourUploads].filter((f) => fs.existsSync(f)).length,
      };
      cleanup.leftovers = leftovers;
      cleanup.noTempLeftovers = Object.values(leftovers).every((n) => n === 0);
      cleanup.afterFlags = await flags();
      cleanup.flagsRestored = JSON.stringify(cleanup.afterFlags) === JSON.stringify(baselineFlags);
      cleanup.afterCounts = await countTables();
      cleanup.deltas = Object.fromEntries(Object.keys(baselineCounts).map((k) => [k, cleanup.afterCounts[k] - baselineCounts[k]]));
      cleanup.countsNotReduced = Object.values(cleanup.deltas).every((d) => d >= 0);
      cleanup.activeLive = await activeLive();
    });
    console.log('\n--- cleanup ---');
    console.log(JSON.stringify(cleanup, null, 2));
    const failed = results.filter((r) => !r.ok);
    const cleanupOk = !!(cleanup.noTempLeftovers && cleanup.countsNotReduced && cleanup.flagsRestored && !cleanup.errors.length && cleanup.activeLive === 0);
    console.log(`\n${results.length - failed.length}/${results.length} passed; cleanup=${cleanupOk ? 'OK' : 'FAIL'}`);
    await prisma.$disconnect().catch(() => {});
    if (fatal) process.exit(3);
    if (failed.length || !cleanupOk) process.exit(1);
  }
})().catch((e) => {
  console.error('FATAL', e && e.stack ? e.stack : e);
  process.exit(1);
});
