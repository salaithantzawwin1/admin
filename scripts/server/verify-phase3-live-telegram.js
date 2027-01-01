/**
 * Phase 3A-D live Telegram chat E2E on the :8030 testing stack.
 * Runs INSIDE ams-test-backend-1 against the TEST database, using the compiled
 * testing build's TelegramService + CarsService and the REAL bot API for
 * outgoing messages/cards. Incoming updates go directly to TelegramService.handleUpdate.
 *
 * Refuses to run when driver U Aung Kyaw already has an active live assignment.
 * Cleanup removes only this run's rows/files/Telegram messages; concurrent real
 * user activity on the test stack is preserved and reported.
 */
process.env.CLAMAV_ENABLED = 'false';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIST = '/app/dist';
const { PrismaService } = require(`${DIST}/prisma/prisma.module`);
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { CarsService } = require(`${DIST}/cars/cars.service`);
const { AuditService } = require(`${DIST}/audit/audit.service`);

const CHAT = process.env.TG_CHAT || '1501493695';
if (process.env.AMS_E2E_CONFIRM !== 'yes') {
  console.error('Refusing: set AMS_E2E_CONFIRM=yes');
  process.exit(2);
}

const JPEG1 = fs.readFileSync('/tmp/odo1.jpg');
const JPEG2 = fs.readFileSync('/tmp/odo2.jpg');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (ok, label, extra) => {
  results.push({ ok: !!ok, label });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${label}${extra ? ` | ${extra}` : ''}`);
};

function walkFiles(root, base = '') {
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, base), { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => (e.isDirectory()
    ? walkFiles(root, base ? `${base}/${e.name}` : e.name)
    : [base ? `${base}/${e.name}` : e.name])).sort();
}

(async () => {
  const prisma = new PrismaService();
  await prisma.$connect();
  const tokenRow = await prisma.systemSetting.findUnique({ where: { key: 'telegram.bot_token' } });
  const token = tokenRow && tokenRow.value ? String(tokenRow.value).trim() : '';
  if (!token) throw new Error('test DB telegram.bot_token is empty');
  const API = (m) => `https://api.telegram.org/bot${token}/${m}`;

  const employee1 = await prisma.user.findUnique({ where: { username: 'employee1' }, select: { id: true, telegramChatId: true } });
  const sysadmin = await prisma.user.findUnique({ where: { username: 'sysadmin' }, select: { id: true } });
  const driver = await prisma.driver.findFirst({ where: { name: 'U Aung Kyaw' }, select: { id: true, status: true, telegramChatId: true } });
  if (!employee1 || !sysadmin || !driver) throw new Error('baseline employee1/sysadmin/driver U Aung Kyaw missing');
  if (String(employee1.telegramChatId) !== CHAT || String(driver.telegramChatId) !== CHAT) {
    throw new Error(`baseline chat bindings differ from ${CHAT}: requester=${employee1.telegramChatId} driver=${driver.telegramChatId}`);
  }

  const activeLiveAssignments = async (driverId) => Number((await prisma.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM car_assignments WHERE "driverId"=$1::uuid AND "releasedAt" IS NULL AND "driverBackAtOfficeAt" IS NULL`,
    driverId,
  ))[0].n);

  // Do not touch a live trip that a real user on the test stack is running.
  const activeLive = await activeLiveAssignments(driver.id);
  if (activeLive > 0) {
    console.error(`Refusing: driver U Aung Kyaw has ${activeLive} active live assignment(s) on the test stack; complete them first`);
    await prisma.$disconnect().catch(() => {});
    process.exit(2);
  }

  const botInfo = await (await fetch(API('getMe'))).json();
  check(botInfo.ok === true, 'live bot token works (getMe)', `bot=@${botInfo.result && botInfo.result.username}`);

  const countTables = async () => {
    const q = async (t) => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${t}`))[0].n);
    return {
      users: await q('users'), drivers: await q('drivers'), vehicles: await q('vehicles'),
      assignments: await q('car_assignments'), trips: await q('car_trips'), legs: await q('car_trip_legs'),
      logs: await q('trip_change_logs'), docs: await q('request_documents'), messages: await q('car_driver_messages'),
      audit: await q('audit_logs'), notifications: await q('notifications'),
    };
  };
  const flags = async () => {
    const rows = await prisma.$queryRawUnsafe(`SELECT key, value FROM system_settings WHERE key IN ('driver.clean_cards','car.leg_model','telegram.enabled') ORDER BY key`);
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  };
  const baselineCounts = await countTables();
  const baselineFlags = await flags();
  const uploadRoot = process.env.UPLOAD_PATH || '/app/uploads';
  const uploadFilesBefore = walkFiles(uploadRoot);
  console.log('baseline', JSON.stringify({ ...baselineCounts, flags: baselineFlags, uploads: uploadFilesBefore.length }));

  // Capture real Telegram API results made by this process only.
  const origFetch = globalThis.fetch;
  let apiCalls = [];
  let capturePromises = [];
  const msgIds = new Set();
  const parsePayload = (body) => {
    if (!body) return {};
    if (typeof body === 'string') { try { return JSON.parse(body); } catch { return {}; } }
    return body;
  };
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const res = await origFetch(url, init);
    if (u.includes('api.telegram.org/bot') && !u.includes('/file/bot')) {
      const method = (u.split('/bot')[1] || '').split('/')[1]?.split('?')[0] || '';
      const payload = parsePayload(init && init.body);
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
  const settle = async (ms = 250) => {
    await sleep(ms);
    const p1 = capturePromises.splice(0);
    await Promise.all(p1);
    await sleep(80);
    const p2 = capturePromises.splice(0);
    await Promise.all(p2);
  };
  const resetCalls = () => { apiCalls = []; };
  const callsOf = (method) => apiCalls.filter((c) => c.method === method);
  const toasts = () => callsOf('answerCallbackQuery').map((c) => String(c.payload.text || ''));
  const etaSends = () => callsOf('sendMessage').filter((c) => JSON.stringify(c.payload.reply_markup || {}).includes('reta:'));
  const callbackByCb = (cb) => callsOf('sendMessage').find((c) => JSON.stringify(c.payload.reply_markup || {}).includes(cb));
  const okMsg = (c) => !!(c && c.ok && c.result && typeof c.result.message_id === 'number');
  const lastMsgIdOf = (c) => (c && c.result && typeof c.result.message_id === 'number' ? c.result.message_id : null);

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

  const docIds = [];
  const crIds = [];
  const assignmentIds = [];
  const vehicleIds = [];
  let vehicleId = null;
  let tag = '';
  let seq = 0;

  const rawA = async (id) => (await prisma.$queryRawUnsafe(
    `SELECT "driverNotedAt", "driverArrivedAt", "departedAt", "driverBackAtOfficeAt", "releasedAt",
            "startOdoKm", "endOdoKm", "requesterEtaCardSentAt",
            "pendingOdoStage", "pendingOdoKm", "telegramMessageId"
     FROM car_assignments WHERE id = $1::uuid`, id))[0];
  const docStatus = async (id) => (await prisma.$queryRawUnsafe(`SELECT status FROM request_documents WHERE id=$1::uuid`, id))[0]?.status;
  const crStatus = async (id) => (await prisma.$queryRawUnsafe(`SELECT status FROM car_requests WHERE id=$1::uuid`, id))[0]?.status;
  const auditCount = async (recordId, action) => Number((await prisma.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM audit_logs WHERE "recordId"::text=$1 AND action=$2`, recordId, action))[0].n);
  const legCard = async (assignmentId, stage) => (await prisma.$queryRawUnsafe(
    `SELECT state, "messageId" FROM car_driver_messages WHERE "assignmentId"=$1::uuid AND "legStage"=$2 AND role='LEG_CARD' ORDER BY "createdAt" DESC LIMIT 1`, assignmentId, stage))[0];

  const createTrip = async (label, opts = {}) => {
    const docId = crypto.randomUUID();
    const crId = crypto.randomUUID();
    const asId = crypto.randomUUID();
    const docNumber = `CAR-L3-${tag}-${label}`;
    // Record IDs immediately so a partial insert is still cleaned up.
    docIds.push(docId); crIds.push(crId); assignmentIds.push(asId);
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','Phase 3 live E2E','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      docId, docNumber, employee1.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,purpose,"startDate","endDate","timeSlot",status,"vehicleId","driverId","sharedTripId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,2,'Live E2E','Phase 3 live E2E',$3,$4,'FULL_DAY','IN_PROGRESS',$5::uuid,$6::uuid,$7::uuid,now(),now())`,
      crId, docId, opts.startDate || new Date(Date.now() - 4 * 3600_000), opts.endDate || new Date(Date.now() - 3600_000),
      vehicleId, driver.id, opts.sharedTripId ?? null,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt","driverNotedAt","driverArrivedAt","departedAt","startOdoKm","startOdoAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,now(),$7,$8,$9,$10,$11)`,
      asId, docId, crId, vehicleId, driver.id, sysadmin.id,
      opts.driverNotedAt ?? null, opts.driverArrivedAt ?? null, opts.departedAt ?? null,
      opts.startOdoKm ?? null, opts.startOdoAt ?? null,
    );
    return { docId, crId, asId, docNumber };
  };

  const tap = async (data, messageId) => {
    resetCalls();
    const cbId = `cbl3${Date.now()}${++seq}`;
    await tg.handleUpdate({
      update_id: ++seq,
      callback_query: {
        id: cbId,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        message: { message_id: Number(messageId), chat: { id: Number(CHAT), type: 'private' } },
        data,
      },
    });
    await settle();
  };

  const postPhotoInbound = async (jpeg, caption) => {
    const form = new FormData();
    form.append('chat_id', CHAT);
    form.append('photo', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'odo-live.jpg');
    if (caption) form.append('caption', String(caption));
    const res = await origFetch(API('sendPhoto'), { method: 'POST', body: form });
    const j = await res.json();
    if (!j.ok || !j.result) throw new Error(`real sendPhoto failed: ${j.description || res.status}`);
    const m = j.result;
    msgIds.add(m.message_id);
    return {
      update_id: ++seq,
      message: {
        message_id: m.message_id,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        chat: { id: Number(CHAT), type: 'private' },
        date: Math.floor(Date.now() / 1000),
        photo: (m.photo || []).map((p) => ({ file_id: p.file_id, file_unique_id: p.file_unique_id, width: p.width, height: p.height, file_size: p.file_size })),
        ...(caption ? { caption: String(caption) } : {}),
      },
    };
  };
  const sendPhotoUpdate = async (jpeg, caption) => {
    const upd = await postPhotoInbound(jpeg, caption);
    resetCalls();
    await tg.handleUpdate(upd);
    await settle(350);
  };

  let cleanupReport = null;
  try {
    tag = crypto.randomBytes(3).toString('hex').toUpperCase();
    const createdVehicle = await prisma.vehicle.create({ data: { vehicleNo: `L3-${tag}`, brandModel: 'E2E Live Van' }, select: { id: true } });
    vehicleId = createdVehicle.id;
    vehicleIds.push(vehicleId);

    // ================================================================ Trip A
    const A = await createTrip('A', { startDate: new Date(Date.now() - 4 * 3600_000), endDate: new Date(Date.now() - 3600_000) });
    resetCalls();
    await tg.sendAssignment(A.asId);
    await settle(250);
    const sendACall = callsOf('sendMessage').find((c) => String(c.payload.chat_id) === CHAT);
    const cardA = okMsg(sendACall) ? lastMsgIdOf(sendACall) : null;
    const cardAKeys = callsOf('sendMessage').flatMap((c) => c.payload.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data).filter(Boolean);
    check(!!cardA, 'live: assignment card sent to real Telegram chat', cardA ? `message_id=${cardA}` : `api=${JSON.stringify(sendACall && { ok: sendACall.ok, description: sendACall.description })}`);
    check(
      ['noted', 'arrived', 'depart', 'returned'].every((a) => cardAKeys.includes(`${a}:${A.asId}`)),
      'live: assignment card carries 4 buttons Noted/Ready/Depart/Back',
      cardAKeys.join(','),
    );
    const a0 = await rawA(A.asId);
    check(a0.telegramMessageId === String(cardA), 'DB telegramMessageId matches live card', `${a0.telegramMessageId}`);

    await tap(`noted:${A.asId}`, cardA);
    let a = await rawA(A.asId);
    check(!!a.driverNotedAt, 'Noted tap: driverNotedAt stamped');

    // --- auto Ready: photo+caption, confirm card, odo:ok ---
    await sendPhotoUpdate(JPEG1, '45210');
    a = await rawA(A.asId);
    const readyConfirm = callbackByCb(`odo:ok:${A.asId}`);
    const readyConfirmId = lastMsgIdOf(readyConfirm);
    const readyConfirmText = readyConfirm ? String(readyConfirm.payload.text || '') : '';
    check(!a.startOdoKm && !a.driverArrivedAt && a.pendingOdoStage === 'READY', 'auto Ready: photo+caption armed READY pending, no write yet', `pending=${a.pendingOdoStage} pendingKm=${a.pendingOdoKm} start=${a.startOdoKm} arrived=${a.driverArrivedAt}`);
    check(okMsg(readyConfirm) && /Depart/.test(readyConfirmText), 'auto Ready: live confirm card (odo:ok) mentions next Depart', readyConfirm ? `msg=${readyConfirmId}` : 'no confirm card');
    check(etaSends().length === 0, 'auto Ready: no requester ETA card before Depart', `etaSends=${etaSends().length}`);

    await tap(`odo:ok:${A.asId}`, readyConfirmId);
    a = await rawA(A.asId);
    const readyEtaCount = etaSends().length;
    check(a.startOdoKm === 45210 && !!a.driverArrivedAt && !a.departedAt, 'auto Ready confirm: start reading + driverArrivedAt stamped, departedAt null', `start=${a.startOdoKm} arrived=${!!a.driverArrivedAt} departed=${!!a.departedAt}`);
    check(readyEtaCount === 0 && !a.requesterEtaCardSentAt, 'after Ready: ETA card still not sent', `etaSends=${readyEtaCount}`);
    check((await auditCount(A.docId, 'DRIVER_ARRIVED')) >= 1 && (await auditCount(A.docId, 'DRIVER_DEPARTED')) === 0, 'audit: DRIVER_ARRIVED written; DRIVER_DEPARTED not yet');
    const readyLeg = await legCard(A.asId, 'READY');
    check(readyLeg && readyLeg.state === 'SAVED', 'clean READY leg card finalized SAVED', readyLeg ? `msg=${readyLeg.messageId}` : 'no row');

    // --- Depart: ETA card once ---
    await tap(`depart:${A.asId}`, cardA);
    a = await rawA(A.asId);
    const etaAfterDepart = etaSends();
    const etaMsgId = okMsg(etaAfterDepart[0]) ? lastMsgIdOf(etaAfterDepart[0]) : null;
    check(!!a.departedAt && etaAfterDepart.length === 1 && !!a.requesterEtaCardSentAt, 'Depart: departedAt stamped + live ETA card sent once', `etaCalls=${etaAfterDepart.length} msg=${etaMsgId}`);
    check(etaMsgId != null, 'Depart: ETA card arrived in real Telegram chat', etaMsgId ? `message_id=${etaMsgId}` : 'no message_id');
    check((await auditCount(A.docId, 'DRIVER_DEPARTED')) === 1, 'audit: DRIVER_DEPARTED once', `n=${await auditCount(A.docId, 'DRIVER_DEPARTED')}`);
    const departedAt1 = a.departedAt;
    const etaSentAt1 = a.requesterEtaCardSentAt;

    await tap(`depart:${A.asId}`, cardA);
    a = await rawA(A.asId);
    check(String(a.departedAt) === String(departedAt1) && String(a.requesterEtaCardSentAt) === String(etaSentAt1), 'second Depart: no change to departedAt/ETA stamp');
    check(etaSends().length === 0, 'second Depart: ETA card not sent again', `etaSends=${etaSends().length}`);
    check((await auditCount(A.docId, 'DRIVER_DEPARTED')) === 1, 'second Depart: DRIVER_DEPARTED still once');

    // --- auto Back: window-over, photo+caption, confirm card, odo:ok ---
    await sendPhotoUpdate(JPEG2, '45300');
    a = await rawA(A.asId);
    const backConfirm = callbackByCb(`odo:ok:${A.asId}`);
    const backConfirmId = lastMsgIdOf(backConfirm);
    check(!a.endOdoKm && !a.driverBackAtOfficeAt && a.pendingOdoStage === 'BACK' && a.pendingOdoKm === 45300, 'auto Back: window-over photo+caption armed BACK pending, no write yet', `pending=${a.pendingOdoStage} pendingKm=${a.pendingOdoKm} end=${a.endOdoKm}`);
    check(okMsg(backConfirm), 'auto Back: live confirm card (odo:ok) sent', backConfirm ? `msg=${backConfirmId}` : 'no confirm card');
    check(etaSends().length === 0, 'auto Back pending: no extra ETA card', `etaSends=${etaSends().length}`);

    await tap(`odo:ok:${A.asId}`, backConfirmId);
    a = await rawA(A.asId);
    const docAStatus = await docStatus(A.docId);
    const crAStatus = await crStatus(A.crId);
    const backEtaCount = etaSends().length;
    check(a.endOdoKm === 45300 && !!a.driverBackAtOfficeAt && !!a.releasedAt, 'auto Back confirm: end reading + Back stamped + released', `end=${a.endOdoKm} back=${!!a.driverBackAtOfficeAt} released=${!!a.releasedAt}`);
    check(docAStatus === 'COMPLETED' && crAStatus === 'COMPLETED', 'auto Back confirm: request + document COMPLETED', `doc=${docAStatus} cr=${crAStatus}`);
    check(backEtaCount === 0, 'auto Back confirm: no extra ETA card', `etaSends=${backEtaCount}`);
    check((await auditCount(A.docId, 'DRIVER_RETURNED')) >= 1, 'audit: DRIVER_RETURNED written');
    const backLeg = await legCard(A.asId, 'BACK');
    check(backLeg && backLeg.state === 'SAVED', 'clean BACK leg card finalized SAVED', backLeg ? `msg=${backLeg.messageId}` : 'no row');
    const etaStamp = a.requesterEtaCardSentAt;
    check(!!etaStamp, 'Trip A: requester ETA card stamped once (persisted)', `stamp=${etaStamp}`);

    // ======================================================= guard scenario
    const B1 = await createTrip('B1', {
      startDate: new Date(Date.now() - 4 * 3600_000), endDate: new Date(Date.now() - 3600_000),
      driverNotedAt: new Date(Date.now() - 3 * 3600_000), driverArrivedAt: new Date(Date.now() - 3 * 3600_000),
      departedAt: new Date(Date.now() - 2 * 3600_000), startOdoKm: 46000, startOdoAt: new Date(Date.now() - 3 * 3600_000),
    });
    const B2 = await createTrip('B2', { startDate: new Date(Date.now() - 1 * 3600_000), endDate: new Date(Date.now() + 2 * 3600_000) });
    resetCalls();
    await tg.sendAssignment(B1.asId);
    await settle(250);
    const sendB1 = callsOf('sendMessage').find((c) => String(c.payload.chat_id) === CHAT);
    const cardB1 = okMsg(sendB1) ? lastMsgIdOf(sendB1) : null;

    await tap(`returned:${B1.asId}`, cardB1);
    let b1 = await rawA(B1.asId);
    const guardToasts = toasts();
    check(cardB1 != null, 'guard fixture: B1 live card sent', cardB1 ? `msg=${cardB1}` : 'no card');
    check(guardToasts.some((t) => t.includes(B2.docNumber)), 'runtime guard: Back tap blocked, toast names blocking live trip B2', `toast=${guardToasts.join(' / ').replace(/\n/g, ' ').slice(0, 160)}`);
    check(!b1.driverBackAtOfficeAt && !b1.pendingOdoStage, 'runtime guard: blocked Back tap stamped/armed nothing', `back=${!!b1.driverBackAtOfficeAt} pending=${b1.pendingOdoStage}`);

    tg.armOdo(CHAT, B1.asId, 'BACK');
    await sleep(300);
    await sendPhotoUpdate(JPEG1, '47000');
    b1 = await rawA(B1.asId);
    const guardMsg = callsOf('sendMessage').find((c) => String(c.payload.text || '').includes(B2.docNumber));
    check(okMsg(guardMsg), 'runtime guard: live chat message names blocking trip B2 on pending photo', guardMsg ? `msg=${lastMsgIdOf(guardMsg)} text=${String(guardMsg.payload.text || '').split('\n')[0].slice(0, 90)}` : 'no guard message');
    check(!b1.endOdoKm && !b1.driverBackAtOfficeAt && b1.pendingOdoStage === 'BACK', 'runtime guard: blocked photo wrote no reading/stamp', `end=${b1.endOdoKm} pending=${b1.pendingOdoStage}`);

    await tap(`odo:ok:${B1.asId}`, cardB1);
    b1 = await rawA(B1.asId);
    check(toasts().some((t) => t.includes(B2.docNumber)), 'runtime guard: odo:ok confirm blocked, toast names B2');
    check(!b1.endOdoKm && !b1.driverBackAtOfficeAt, 'runtime guard: blocked odo:ok wrote nothing', `end=${b1.endOdoKm} back=${!!b1.driverBackAtOfficeAt}`);
    await tg.clearPending(B1.asId);
    await sleep(150);
    // close the guard fixtures so they do not count as live trips in the shared-group scenario
    await prisma.$executeRawUnsafe(
      `UPDATE car_assignments SET "releasedAt"=now(), "driverBackAtOfficeAt"=now() WHERE id IN ($1::uuid,$2::uuid)`,
      B1.asId, B2.asId,
    );

    // ============================================== shared-group exemption
    const group = crypto.randomUUID();
    const C1 = await createTrip('C1', {
      sharedTripId: group,
      startDate: new Date(Date.now() - 4 * 3600_000), endDate: new Date(Date.now() - 3600_000),
      driverNotedAt: new Date(Date.now() - 3 * 3600_000), driverArrivedAt: new Date(Date.now() - 3 * 3600_000),
      departedAt: new Date(Date.now() - 2 * 3600_000), startOdoKm: 48000, startOdoAt: new Date(Date.now() - 3 * 3600_000),
    });
    const C2 = await createTrip('C2', {
      sharedTripId: group,
      startDate: new Date(Date.now() - 2 * 3600_000), endDate: new Date(Date.now() + 1 * 3600_000),
    });
    resetCalls();
    await tg.sendAssignment(C1.asId);
    await settle(250);
    const sendC1 = callsOf('sendMessage').find((c) => String(c.payload.chat_id) === CHAT);
    const cardC1 = okMsg(sendC1) ? lastMsgIdOf(sendC1) : null;
    await tap(`returned:${C1.asId}`, cardC1);
    let c1 = await rawA(C1.asId);
    const cToasts = toasts();
    const vehCall = callbackByCb(`vehconfirm:yes:${C1.asId}:BACK`);
    const vehMsgId = lastMsgIdOf(vehCall);
    check(cardC1 != null, 'shared fixture: C1 live card sent', cardC1 ? `msg=${cardC1}` : 'no card');
    check(!cToasts.some((t) => t.includes(C2.docNumber) || t.includes('Live trip')), 'shared-group exemption: Back tap not blocked by same-group peer C2', `toasts=${cToasts.join(' / ').slice(0, 120)}`);
    check(okMsg(vehCall), 'shared-group exemption: real vehicle confirm card sent for C1', vehCall ? `msg=${vehMsgId}` : 'no vehconfirm card');
    check(!c1.driverBackAtOfficeAt, 'shared-group exemption: C1 not stamped back yet (odometer still needed)');

    if (vehMsgId != null) {
      await tap(`vehconfirm:yes:${C1.asId}:BACK`, vehMsgId);
      c1 = await rawA(C1.asId);
      const cToasts2 = toasts();
      check(c1.pendingOdoStage === 'BACK', 'shared-group exemption: vehicle confirm passed guard and armed BACK capture', `pending=${c1.pendingOdoStage}`);
      check(!cToasts2.some((t) => t.includes(C2.docNumber)), 'shared-group exemption: vehconfirm not blocked by C2', `toasts=${cToasts2.join(' / ').slice(0, 120)}`);
    }
    await tg.clearPending(C1.asId);
  } catch (e) {
    check(false, 'unexpected error: ' + (e && e.message ? e.message : String(e)));
    console.error(e && e.stack ? e.stack : e);
  } finally {
    // ------------------------------------------------------------- cleanup
    const cleanup = { errors: [], deletedMessages: 0 };
    const whereSql = (clauses) => {
      const parts = [];
      const params = [];
      for (const [col, ids] of clauses) {
        if (!ids || !ids.length) continue;
        const ph = ids.map((v) => { params.push(String(v)); return `$${params.length}::text`; }).join(',');
        parts.push(`"${col}"::text IN (${ph})`);
      }
      return { sql: parts.join(' OR '), params };
    };
    const runStep = async (label, fn) => {
      try { await fn(); } catch (e) { cleanup.errors.push(`${label}: ${e && e.message ? e.message : e}`); }
    };
    const deleteWhere = async (table, clauses) => {
      const w = whereSql(clauses);
      if (w.sql) await prisma.$executeRawUnsafe(`DELETE FROM ${table} WHERE ${w.sql}`, ...w.params);
    };
    const countWhere = async (table, clauses) => {
      const w = whereSql(clauses);
      if (!w.sql) return 0;
      return Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${table} WHERE ${w.sql}`, ...w.params))[0].n);
    };
    const allTempIds = [...new Set([...docIds, ...crIds, ...assignmentIds, ...vehicleIds])];

    // Collect only file names named by our temporary assignments.
    const ourUploads = new Set();
    await runStep('read photo paths', async () => {
      if (!assignmentIds.length) return;
      const w = whereSql([['id', assignmentIds]]);
      const rows = await prisma.$queryRawUnsafe(
        `SELECT "startOdoPhoto","endOdoPhoto","pendingOdoPhoto" FROM car_assignments WHERE ${w.sql}`, ...w.params,
      );
      for (const row of rows) {
        for (const name of Object.values(row)) {
          if (typeof name === 'string' && /^[0-9a-f-]{36}\.(jpg|png|webp)$/.test(name)) {
            ourUploads.add(`odometer/${name}`);
            ourUploads.add(`odometer/pending/${name}`);
          }
        }
      }
    });

    await runStep('detach active legs', async () => {
      const w = whereSql([['id', assignmentIds]]);
      if (w.sql) await prisma.$executeRawUnsafe(`UPDATE car_assignments SET "activeLegId"=NULL WHERE ${w.sql}`, ...w.params);
    });
    for (const [table, clauses] of [
      ['trip_change_logs', [['requestId', docIds], ['assignmentId', assignmentIds]]],
      ['car_trips', [['assignmentId', assignmentIds]]],
      ['car_trip_legs', [['requestId', docIds], ['assignmentId', assignmentIds]]],
      ['car_driver_messages', [['assignmentId', assignmentIds]]],
      ['car_assignments', [['id', assignmentIds]]],
      ['car_requests', [['id', crIds]]],
      ['notifications', [['requestId', docIds]]],
      ['request_documents', [['id', docIds]]],
      ['audit_logs', [['recordId', allTempIds]]],
      ['vehicles', [['id', vehicleIds]]],
    ]) await runStep(`delete ${table}`, () => deleteWhere(table, clauses));
    await runStep('restore driver status', async () => {
      if (await activeLiveAssignments(driver.id) === 0 && driver.status) {
        const cur = await prisma.driver.findUnique({ where: { id: driver.id }, select: { status: true } });
        if (cur && cur.status !== driver.status && ['AVAILABLE', 'ON_TRIP'].includes(cur.status)) {
          await prisma.driver.update({ where: { id: driver.id }, data: { status: driver.status } });
        }
      }
    });

    // Confirm no fixture rows survive; concurrent real user rows are not touched.
    let leftovers = null;
    await runStep('leftover check', async () => {
      leftovers = {};
      for (const [key, table, clauses] of [
        ['docs', 'request_documents', [['id', docIds]]],
        ['carRequests', 'car_requests', [['id', crIds]]],
        ['assignments', 'car_assignments', [['id', assignmentIds]]],
        ['vehicles', 'vehicles', [['id', vehicleIds]]],
        ['trips', 'car_trips', [['assignmentId', assignmentIds]]],
        ['legs', 'car_trip_legs', [['requestId', docIds], ['assignmentId', assignmentIds]]],
        ['logs', 'trip_change_logs', [['requestId', docIds], ['assignmentId', assignmentIds]]],
        ['messages', 'car_driver_messages', [['assignmentId', assignmentIds]]],
        ['notifications', 'notifications', [['requestId', docIds]]],
        ['audit', 'audit_logs', [['recordId', allTempIds]]],
      ]) leftovers[key] = await countWhere(table, clauses);
    });
    cleanup.leftovers = leftovers;
    cleanup.noTempLeftovers = !!(leftovers && Object.values(leftovers).every((n) => n === 0));

    // Remove only upload files owned by this run.
    const beforeSet = new Set(uploadFilesBefore);
    let removedUploads = 0;
    for (const rel of ourUploads) {
      if (beforeSet.has(rel)) continue;
      try {
        fs.unlinkSync(path.join(uploadRoot, rel));
        removedUploads += 1;
      } catch (e) {
        if (e && e.code !== 'ENOENT') cleanup.errors.push(`unlink ${rel}: ${e.message}`);
      }
    }
    const uploadFilesFinal = walkFiles(uploadRoot);
    const finalSet = new Set(uploadFilesFinal);
    const missingBefore = uploadFilesBefore.filter((f) => !finalSet.has(f));
    const ourUploadsLeft = [...ourUploads].filter((f) => finalSet.has(f));
    const externalUploads = uploadFilesFinal.filter((f) => !beforeSet.has(f));
    cleanup.uploads = { owned: ourUploads.size, removed: removedUploads, left: ourUploadsLeft, missingBefore, external: externalUploads.length };
    cleanup.uploadsRestored = missingBefore.length === 0 && externalUploads.length === 0 && ourUploadsLeft.length === 0;
    cleanup.uploadsIntact = missingBefore.length === 0 && ourUploadsLeft.length === 0;

    // Delete real Telegram messages sent by this process (best effort).
    for (const id of msgIds) {
      try {
        const r = await origFetch(API('deleteMessage'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, message_id: id }),
        });
        const j = await r.json();
        if (j.ok) cleanup.deletedMessages += 1;
      } catch {}
    }
    cleanup.telegramMessages = msgIds.size;

    // Verify no baseline rows/files disappeared; allow concurrent additions.
    await sleep(150);
    try {
      const afterCounts = await countTables();
      const afterFlags = await flags();
      cleanup.counts = afterCounts;
      cleanup.flags = afterFlags;
      cleanup.deltas = Object.fromEntries(Object.keys(baselineCounts).map((k) => [k, afterCounts[k] - baselineCounts[k]]));
      cleanup.countsRestored = Object.values(cleanup.deltas).every((d) => d === 0);
      cleanup.countsNotReduced = Object.values(cleanup.deltas).every((d) => d >= 0);
      cleanup.flagsRestored = JSON.stringify(afterFlags) === JSON.stringify(baselineFlags);
      cleanup.baseline = { ...baselineCounts, flags: baselineFlags, uploads: uploadFilesBefore.length };
    } catch (e) {
      cleanup.errors.push('verify cleanup: ' + (e && e.message ? e.message : e));
    }
    cleanupReport = cleanup;
    await prisma.$disconnect().catch(() => {});
  }

  console.log('--- cleanup ---');
  console.log(JSON.stringify(cleanupReport, null, 2));
  const failedChecks = results.filter((r) => !r.ok);
  const cleanupOk = !!(cleanupReport && cleanupReport.noTempLeftovers && cleanupReport.countsNotReduced && cleanupReport.flagsRestored && cleanupReport.uploadsIntact && !(cleanupReport.errors || []).length);
  console.log(failedChecks.length === 0
    ? `ALL LIVE CHECKS PASSED (${results.length})`
    : `LIVE CHECKS FAILED (${failedChecks.length} of ${results.length})`);
  if (cleanupReport && cleanupReport.countsRestored && cleanupReport.uploadsRestored) console.log('BASELINE RESTORED');
  else if (cleanupOk) {
    const ext = Object.entries(cleanupReport.deltas || {}).filter(([, d]) => d > 0).map(([k, d]) => `${k}+${d}`);
    if (cleanupReport.uploads && cleanupReport.uploads.external > 0) ext.push(`uploads+${cleanupReport.uploads.external}`);
    console.log(`BASELINE INTACT (fixtures cleaned; concurrent external activity preserved: ${ext.join(', ') || 'none'})`);
  } else console.log('BASELINE MISMATCH');
  process.exit(failedChecks.length === 0 && cleanupOk ? 0 : 1);
})().catch((e) => {
  console.error('FATAL', e && e.stack ? e.stack : e);
  process.exit(1);
});
