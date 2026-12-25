/**
 * Live Telegram stage-order E2E on the :8030 testing stack.
 * Runs INSIDE ams-test-backend-1 against the TEST database, using the compiled
 * testing build's TelegramService + CarsService and the REAL bot API for
 * outgoing messages. Incoming taps/updates go to TelegramService.handleUpdate.
 *
 * Checks: Ready before Noted is blocked; Noted -> Ready (photo+number) ->
 * Depart -> Back at Office (photo+number) completes; baseline restored.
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
  const settle = async (ms = 300) => {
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

  const createTrip = async () => {
    const docId = crypto.randomUUID();
    const crId = crypto.randomUUID();
    const asId = crypto.randomUUID();
    const docNumber = `CAR-SO-${tag}`;
    docIds.push(docId); crIds.push(crId); assignmentIds.push(asId);
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','Stage order live E2E','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      docId, docNumber, employee1.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,purpose,"startDate","endDate","timeSlot",status,"vehicleId","driverId","sharedTripId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,2,'Live E2E','Stage order live E2E',$3,$4,'FULL_DAY','IN_PROGRESS',$5::uuid,$6::uuid,NULL,now(),now())`,
      crId, docId, new Date(Date.now() - 4 * 3600_000), new Date(Date.now() - 3600_000), vehicleId, driver.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,now())`,
      asId, docId, crId, vehicleId, driver.id, sysadmin.id,
    );
    return { docId, crId, asId, docNumber };
  };

  const tap = async (data, messageId) => {
    resetCalls();
    const cbId = `cbso${Date.now()}${++seq}`;
    await tg.handleUpdate({
      update_id: ++seq,
      callback_query: {
        id: cbId,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        message: { message_id: Number(messageId), chat: { id: Number(CHAT), type: 'private' } },
        data,
      },
    });
    await settle(350);
  };

  const sendPhotoUpdate = async (jpeg, caption) => {
    const form = new FormData();
    form.append('chat_id', CHAT);
    form.append('photo', new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }), 'odo-live.jpg');
    if (caption) form.append('caption', String(caption));
    const res = await origFetch(API('sendPhoto'), { method: 'POST', body: form });
    const j = await res.json();
    if (!j.ok || !j.result) throw new Error(`real sendPhoto failed: ${j.description || res.status}`);
    const m = j.result;
    msgIds.add(m.message_id);
    resetCalls();
    await tg.handleUpdate({
      update_id: ++seq,
      message: {
        message_id: m.message_id,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        chat: { id: Number(CHAT), type: 'private' },
        date: Math.floor(Date.now() / 1000),
        photo: (m.photo || []).map((p) => ({ file_id: p.file_id, file_unique_id: p.file_unique_id, width: p.width, height: p.height, file_size: p.file_size })),
        ...(caption ? { caption: String(caption) } : {}),
      },
    });
    await settle(500);
  };

  let cleanupReport = null;
  try {
    tag = crypto.randomBytes(3).toString('hex').toUpperCase();
    const createdVehicle = await prisma.vehicle.create({ data: { vehicleNo: `SO-${tag}`, brandModel: 'Stage Order Live Van' }, select: { id: true } });
    vehicleId = createdVehicle.id;
    vehicleIds.push(vehicleId);

    const A = await createTrip();
    resetCalls();
    await tg.sendAssignment(A.asId);
    await settle(350);
    const cardCall = callsOf('sendMessage').find((c) => JSON.stringify(c.payload.reply_markup || {}).includes(`noted:${A.asId}`));
    const cardId = lastMsgIdOf(cardCall);
    check(okMsg(cardCall) && cardId != null, 'live: assignment card sent to real Telegram chat', cardId ? `message_id=${cardId}` : JSON.stringify(cardCall && { ok: cardCall.ok, description: cardCall.description }));

    // 1) Ready tap before Noted must be blocked (no stamp, no capture, Noted toast).
    await tap(`arrived:${A.asId}`, cardId);
    let a = await rawA(A.asId);
    const blockedToasts = toasts();
    check(blockedToasts.some((t) => /Noted/.test(t)), 'Ready before Noted: live toast tells driver to tap Noted first', blockedToasts.join(' / ').slice(0, 140));
    check(!a.driverArrivedAt && !a.driverNotedAt && !a.pendingOdoStage, 'Ready before Noted: blocked, no Ready stamp and no capture armed', `arrived=${!!a.driverArrivedAt} noted=${!!a.driverNotedAt} pending=${a.pendingOdoStage}`);
    check((await auditCount(A.docId, 'DRIVER_ARRIVED')) === 0, 'Ready before Noted: no DRIVER_ARRIVED audit');
    check(!callsOf('sendMessage').some((c) => JSON.stringify(c.payload.reply_markup || {}).includes(`vehconfirm:yes:${A.asId}:READY`)), 'Ready before Noted: no vehicle confirm / odometer prompt');

    // 2) Noted tap.
    await tap(`noted:${A.asId}`, cardId);
    a = await rawA(A.asId);
    check(!!a.driverNotedAt, 'Noted tap: driverNotedAt stamped');
    check((await auditCount(A.docId, 'DRIVER_NOTED')) >= 1, 'Noted tap: DRIVER_NOTED audit written');

    // 3) Ready after Noted: vehicle confirm -> start photo+caption -> Ready stamped.
    await tap(`arrived:${A.asId}`, cardId);
    a = await rawA(A.asId);
    const vehCall = callbackByCb(`vehconfirm:yes:${A.asId}:READY`);
    const vehMsgId = lastMsgIdOf(vehCall);
    check(okMsg(vehCall), 'Ready after Noted: live vehicle confirm card sent', vehCall ? `message_id=${vehMsgId}` : 'no vehconfirm card');
    check(!a.driverArrivedAt && !a.startOdoKm, 'Ready tap: Ready not stamped until photo+number');

    await tap(`vehconfirm:yes:${A.asId}:READY`, vehMsgId);
    a = await rawA(A.asId);
    check(a.pendingOdoStage === 'READY' && !a.driverArrivedAt && !a.startOdoKm, 'Ready vehicle confirm: start capture armed, wait photo+number', `pending=${a.pendingOdoStage} arrived=${!!a.driverArrivedAt}`);

    await sendPhotoUpdate(JPEG1, '45210');
    a = await rawA(A.asId);
    check(a.startOdoKm === 45210 && !!a.driverArrivedAt && a.pendingOdoStage == null, 'Ready photo+caption: start 45,210 recorded and Ready stamped', `start=${a.startOdoKm} arrived=${!!a.driverArrivedAt} pending=${a.pendingOdoStage}`);
    check((await auditCount(A.docId, 'DRIVER_ARRIVED')) >= 1, 'Ready finish: DRIVER_ARRIVED audit written');
    const readyLeg = await legCard(A.asId, 'READY');
    check(readyLeg && readyLeg.state === 'SAVED', 'Ready: clean READY leg card finalized SAVED', readyLeg ? `msg=${readyLeg.messageId}` : 'no leg card');

    // 4) Depart: ETA card once, departedAt stamped.
    await tap(`depart:${A.asId}`, cardId);
    a = await rawA(A.asId);
    const etaSends = callsOf('sendMessage').filter((c) => JSON.stringify(c.payload.reply_markup || {}).includes('reta:'));
    check(!!a.departedAt && !!a.requesterEtaCardSentAt && etaSends.length === 1 && okMsg(etaSends[0]), 'Depart: departedAt stamped + live ETA card sent once', `etaCalls=${etaSends.length} msg=${lastMsgIdOf(etaSends[0])}`);
    check((await auditCount(A.docId, 'DRIVER_DEPARTED')) === 1, 'Depart: DRIVER_DEPARTED audit once');

    // 5) Back at Office: End Odometer card -> photo+caption -> Back stamped and request completed.
    await tap(`returned:${A.asId}`, cardId);
    a = await rawA(A.asId);
    const backLegAsk = await legCard(A.asId, 'BACK');
    check(!a.driverBackAtOfficeAt && a.pendingOdoStage === 'BACK' && !a.endOdoKm, 'Back tap: end capture armed, wait photo+number', `pending=${a.pendingOdoStage} back=${!!a.driverBackAtOfficeAt}`);
    check(backLegAsk && backLegAsk.state === 'ASK_PHOTO', 'Back tap: live End Odometer card opened', backLegAsk ? `state=${backLegAsk.state} msg=${backLegAsk.messageId}` : 'no BACK leg card');

    await sendPhotoUpdate(JPEG2, '45300');
    a = await rawA(A.asId);
    const finalDocStatus = await docStatus(A.docId);
    const finalCrStatus = await crStatus(A.crId);
    check(a.endOdoKm === 45300 && !!a.driverBackAtOfficeAt && !!a.releasedAt && a.pendingOdoStage == null, 'Back photo+caption: end 45,300 recorded, Back stamped and released', `end=${a.endOdoKm} back=${!!a.driverBackAtOfficeAt} released=${!!a.releasedAt}`);
    check(finalDocStatus === 'COMPLETED' && finalCrStatus === 'COMPLETED', 'Back finish: request + document COMPLETED', `doc=${finalDocStatus} cr=${finalCrStatus}`);
    check((await auditCount(A.docId, 'DRIVER_RETURNED')) >= 1, 'Back finish: DRIVER_RETURNED audit written');
    const backLeg = await legCard(A.asId, 'BACK');
    check(backLeg && backLeg.state === 'SAVED', 'Back: clean BACK leg card finalized SAVED', backLeg ? `msg=${backLeg.messageId}` : 'no leg card');
  } catch (e) {
    check(false, 'unexpected error: ' + (e && e.message ? e.message : String(e)));
    console.error(e && e.stack ? e.stack : e);
  } finally {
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
