/**
 * Repeatable live Telegram E2E for Edit Trip Details driver notice + Acknowledge on :8030.
 * Runs INSIDE ams-test-backend-1 against the TEST database, using the compiled
 * testing build's TelegramService + CarsService and the REAL bot API for
 * outgoing messages. Incoming callbacks go through TelegramService.handleUpdate.
 *
 * Checks: admin edit -> live notice + card repaint -> wrong chat refused ->
 * driver Acknowledge -> audit + real message delete + tracker ACKED/DELETED ->
 * Car Panel tripLog row -> second tap idempotent -> temp fixtures and Telegram
 * messages cleaned and test baseline verified. Production :80 is never touched.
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

  const employee1 = await prisma.user.findUnique({ where: { username: 'employee1' }, select: { id: true } });
  const sysadmin = await prisma.user.findUnique({ where: { username: 'sysadmin' }, select: { id: true } });
  if (!employee1 || !sysadmin) throw new Error('baseline employee1/sysadmin missing');

  const botInfo = await (await fetch(API('getMe'))).json();
  check(botInfo.ok === true, 'live bot token works (getMe)', `bot=@${botInfo.result && botInfo.result.username}`);

  const countTables = async () => {
    const q = async (t) => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${t}`))[0].n);
    return {
      users: await q('users'), drivers: await q('drivers'), vehicles: await q('vehicles'),
      assignments: await q('car_assignments'), trips: await q('car_trips'), legs: await q('car_trip_legs'),
      logs: await q('trip_change_logs'), docs: await q('request_documents'), carRequests: await q('car_requests'),
      messages: await q('car_driver_messages'), audit: await q('audit_logs'), notifications: await q('notifications'),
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
  const settle = async (ms = 350) => {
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
  const notifications = { notify: async () => {} };
  if (typeof tg.driverTemplates === 'function') notifications.driverTemplates = () => tg.driverTemplates();
  const cars = new CarsService(prisma, permissions, {}, notifications, audit, tg, {}, events);
  const actor = { userId: sysadmin.id, username: 'sysadmin' };
  const tpl = typeof tg.driverTemplates === 'function' ? await tg.driverTemplates() : {};

  const docIds = [];
  const crIds = [];
  const assignmentIds = [];
  const vehicleIds = [];
  const driverIds = [];
  let vehicleId = null;
  let driverId = null;
  let driverName = '';
  let tag = '';
  let seq = 0;

  const auditCount = async (recordId, action) => Number((await prisma.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM audit_logs WHERE "recordId"::text=$1 AND action=$2`, recordId, action))[0].n);
  const ackAuditRows = async (recordId) => prisma.$queryRawUnsafe(
    `SELECT action, module, username, "newValue" FROM audit_logs WHERE "recordId"::text=$1 AND action='CAR_TRIP_CHANGE_ACKNOWLEDGED' ORDER BY "createdAt" ASC`,
    recordId,
  );
  const trackerRows = async (assignmentId) => prisma.$queryRawUnsafe(
    `SELECT id, role, state, "cleanupStatus", "messageId", "chatId", "cleanupAttemptedAt", "deletedAt", "lastError"
     FROM car_driver_messages WHERE "assignmentId"=$1::uuid AND role='TRIP_CHANGE' ORDER BY "createdAt" ASC`,
    assignmentId,
  );

  const createTrip = async () => {
    const docId = crypto.randomUUID();
    const crId = crypto.randomUUID();
    const asId = crypto.randomUUID();
    const docNumber = `CAR-TC-${tag}`;
    docIds.push(docId); crIds.push(crId); assignmentIds.push(asId);
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','Car to Live E2E Old','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      docId, docNumber, employee1.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,purpose,"startDate","endDate","timeSlot",status,"vehicleId","driverId","sharedTripId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,2,'Live E2E Old','Old purpose',$3,$4,'FULL_DAY','IN_PROGRESS',$5::uuid,$6::uuid,NULL,now(),now())`,
      crId, docId, new Date(Date.now() - 4 * 3600_000), new Date(Date.now() - 3600_000), vehicleId, driverId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt","tripInstruction")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,now(),$7)`,
      asId, docId, crId, vehicleId, driverId, sysadmin.id, 'Old instruction — gate 1',
    );
    return { docId, crId, asId, docNumber };
  };

  const tap = async (fromChat, data, messageId) => {
    resetCalls();
    const cbId = `cbtc${Date.now()}${++seq}`;
    await tg.handleUpdate({
      update_id: ++seq,
      callback_query: {
        id: cbId,
        from: { id: Number(fromChat), is_bot: false, first_name: fromChat === CHAT ? 'E2E' : 'WrongChat' },
        message: { message_id: Number(messageId), chat: { id: Number(fromChat), type: 'private' } },
        data,
      },
    });
    await settle(600);
  };

  let cleanupReport = null;
  try {
    tag = crypto.randomBytes(3).toString('hex').toUpperCase();
    driverName = `E2E Driver ${tag}`;
    const createdDriver = await prisma.driver.create({
      data: { name: driverName, status: 'AVAILABLE', telegramChatId: CHAT },
      select: { id: true },
    });
    driverId = createdDriver.id;
    driverIds.push(driverId);
    const createdVehicle = await prisma.vehicle.create({ data: { vehicleNo: `TC-${tag}`, brandModel: 'Trip Change Live Van' }, select: { id: true } });
    vehicleId = createdVehicle.id;
    vehicleIds.push(vehicleId);
    const A = await createTrip();

    // 1) Initial assignment card to the real chat (also repaint target).
    resetCalls();
    await tg.sendAssignment(A.asId);
    await settle(350);
    const cardCall = callbackByCb(`noted:${A.asId}`);
    const cardId = lastMsgIdOf(cardCall);
    check(!!(cardCall && cardCall.ok) && cardId != null, 'live: initial assignment card sent to real Telegram chat', cardId ? `message_id=${cardId}` : JSON.stringify(cardCall && { ok: cardCall.ok, description: cardCall.description }));

    // 2) Admin edit destination/purpose/passengers/tripInstruction -> notice.
    resetCalls();
    const newDest = 'Live New <Place>';
    const newPurpose = 'New purpose & <check>';
    const newInstr = 'New gate 2 > call <requester>';
    const editRes = await cars.adminEditCarRequest(
      A.docId,
      { destination: newDest, purpose: newPurpose, passengers: 4, tripInstruction: newInstr },
      actor,
    );
    await settle(500);
    check(editRes && editRes.changed === 4, 'admin edit changed all four fields', JSON.stringify(editRes));

    const editRepaint = callsOf('editMessageText').find((c) => Number(c.payload.message_id) === Number(cardId));
    check(!!editRepaint && editRepaint.ok === true, 'admin edit repainted the live assignment card in place', `message_id=${cardId}`);
    check(!!editRepaint && newDest.split('<')[0].trim() !== '' && String(editRepaint.payload.text || '').includes('Live New &lt;Place&gt;')
      && String(editRepaint.payload.text || '').includes('New gate 2 &gt; call &lt;requester&gt;'),
      'repainted card carries the new destination and trip instructions (HTML-escaped)');

    const noticeCall = callbackByCb(`tchg:${A.asId}`);
    const noticeId = lastMsgIdOf(noticeCall);
    const noticeText = String((noticeCall && noticeCall.payload && noticeCall.payload.text) || '');
    check(!!(noticeCall && noticeCall.ok) && noticeId != null, 'edit sends a separate live driver notice with tchg button', noticeId ? `message_id=${noticeId}` : JSON.stringify(noticeCall && { ok: noticeCall.ok, description: noticeCall.description }));
    check(noticeText.includes(A.docNumber), 'notice names the car request document number');
    check(noticeText.includes('Live E2E Old') && noticeText.includes('Live New &lt;Place&gt;'),
      'notice shows destination old -> new (escaped)', noticeText.replace(/\n/g, ' | ').slice(0, 240));
    check(noticeText.includes('Old purpose') && noticeText.includes('New purpose &amp; &lt;check&gt;')
      && noticeText.includes('Old instruction — gate 1') && noticeText.includes('New gate 2 &gt; call &lt;requester&gt;'),
      'notice shows purpose + trip instruction changes (escaped)');
    const ackButton = noticeCall && noticeCall.payload && noticeCall.payload.reply_markup
      && noticeCall.payload.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === `tchg:${A.asId}`);
    check(!!ackButton && !!ackButton.text && (ackButton.text === tpl.tripChangeAckButton || /Acknowledge/.test(String(ackButton.text))),
      'notice Acknowledge button carries tchg:<assignmentId>', ackButton && ackButton.text);
    check(noticeCall && noticeCall.payload && noticeCall.payload.parse_mode === 'HTML', 'notice uses HTML parse mode');

    const trackerBefore = await trackerRows(A.asId);
    check(trackerBefore.length === 1 && trackerBefore[0].state === 'PENDING' && trackerBefore[0].cleanupStatus == null
      && Number(trackerBefore[0].messageId) === Number(noticeId) && String(trackerBefore[0].chatId) === CHAT,
      'TRIP_CHANGE tracker row created PENDING with chat/message ids', JSON.stringify(trackerBefore));

    // 3) Wrong chat tap must be refused: no audit, no delete, tracker stays PENDING.
    const wrongChat = String(Number(CHAT) + 1);
    await tap(wrongChat, `tchg:${A.asId}`, noticeId);
    const wrongToasts = toasts();
    const trackerAfterWrong = await trackerRows(A.asId);
    check(wrongToasts.length > 0 && (!tpl.toastNoPermission || wrongToasts.some((t) => t === tpl.toastNoPermission)),
      'wrong chat: live toast refuses the Acknowledge', wrongToasts.join(' / ').slice(0, 140));
    check((await auditCount(A.docId, 'CAR_TRIP_CHANGE_ACKNOWLEDGED')) === 0, 'wrong chat: no CAR_TRIP_CHANGE_ACKNOWLEDGED audit');
    check(callsOf('deleteMessage').length === 0, 'wrong chat: no deleteMessage call');
    check(trackerAfterWrong.length === 1 && trackerAfterWrong[0].state === 'PENDING' && trackerAfterWrong[0].cleanupStatus == null,
      'wrong chat: tracker stays PENDING');

    // 4) Driver Acknowledge: audit + toast + delete + tracker ACKED/DELETED.
    await tap(CHAT, `tchg:${A.asId}`, noticeId);
    const ackToasts = toasts();
    check(ackToasts.length > 0 && (!tpl.tripChangeAckToast || ackToasts.some((t) => t === tpl.tripChangeAckToast)),
      'driver Acknowledge: live toast confirms the record', ackToasts.join(' / ').slice(0, 140));

    const ackAudits = await ackAuditRows(A.docId);
    const ackAudit = ackAudits[0];
    const ackNew = ackAudit && ackAudit.newValue ? (typeof ackAudit.newValue === 'string' ? JSON.parse(ackAudit.newValue) : ackAudit.newValue) : null;
    check(ackAudits.length === 1, 'Acknowledge writes exactly one CAR_TRIP_CHANGE_ACKNOWLEDGED audit');
    check(!!ackAudit && ackAudit.module === 'CARS' && ackAudit.username === driverName,
      'audit carries module CARS and the driver name', ackAudit && `${ackAudit.module}/${ackAudit.username}`);
    check(!!ackNew && ackNew.assignmentId === A.asId && ackNew.docNumber === A.docNumber
      && Array.isArray(ackNew.messageIds) && ackNew.messageIds.map(Number).includes(Number(noticeId)),
      'audit newValue names assignment, document and notice message id', JSON.stringify(ackNew));

    const delCalls = callsOf('deleteMessage');
    check(delCalls.some((c) => c.ok === true && String(c.payload.chat_id) === CHAT && Number(c.payload.message_id) === Number(noticeId)),
      'Acknowledge deletes the notice through the real Bot API', JSON.stringify(delCalls.map((c) => ({ ok: c.ok, chat: c.payload.chat_id, msg: c.payload.message_id }))));

    const trackerAfterAck = await trackerRows(A.asId);
    const tr = trackerAfterAck[0];
    check(trackerAfterAck.length === 1 && tr.state === 'ACKED' && tr.cleanupStatus === 'DELETED'
      && !!tr.cleanupAttemptedAt && !!tr.deletedAt && !tr.lastError,
      'cleanup: tracker marked ACKED + cleanupStatus DELETED with timestamps', JSON.stringify(trackerAfterAck));

    const secondDelete = await (await origFetch(API('deleteMessage'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, message_id: noticeId }),
    })).json();
    check(secondDelete.ok === false && /not found|can't be deleted|delete/i.test(String(secondDelete.description || '')),
      'notice message is gone after Acknowledge cleanup', String(secondDelete.description || JSON.stringify(secondDelete)));

    let panelAck = null;
    try {
      const panel = await cars.findByRequest(A.docId, actor);
      panelAck = (panel && Array.isArray(panel.tripLog) ? panel.tripLog : []).find((r) => r.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED') || null;
    } catch (e) {
      panelAck = { error: e && e.message ? e.message : String(e) };
    }
    check(!!panelAck && panelAck.action === 'CAR_TRIP_CHANGE_ACKNOWLEDGED' && String(panelAck.by || '').includes(driverName),
      'Car Panel findByRequest tripLog exposes the driver Acknowledge record', JSON.stringify(panelAck).slice(0, 220));

    // 5) Second tap is idempotent: no duplicate audit or cleanup.
    await tap(CHAT, `tchg:${A.asId}`, noticeId);
    const secondToasts = toasts();
    check(secondToasts.length > 0 && (!tpl.toastAlreadyRecorded || secondToasts.some((t) => t === tpl.toastAlreadyRecorded)),
      'second Acknowledge tap: live toast says already recorded', secondToasts.join(' / ').slice(0, 140));
    check((await auditCount(A.docId, 'CAR_TRIP_CHANGE_ACKNOWLEDGED')) === 1, 'second Acknowledge tap: still one audit row');
    check(callsOf('deleteMessage').length === 0, 'second Acknowledge tap: no duplicate deleteMessage call');
    const trackerAfterSecond = await trackerRows(A.asId);
    check(trackerAfterSecond.length === 1 && trackerAfterSecond[0].state === 'ACKED' && trackerAfterSecond[0].cleanupStatus === 'DELETED',
      'second Acknowledge tap: tracker remains ACKED/DELETED');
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
    const allTempIds = [...new Set([...docIds, ...crIds, ...assignmentIds, ...vehicleIds, ...driverIds])];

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
      ['drivers', [['id', driverIds]]],
    ]) await runStep(`delete ${table}`, () => deleteWhere(table, clauses));

    let leftovers = null;
    await runStep('leftover check', async () => {
      leftovers = {};
      for (const [key, table, clauses] of [
        ['docs', 'request_documents', [['id', docIds]]],
        ['carRequests', 'car_requests', [['id', crIds]]],
        ['assignments', 'car_assignments', [['id', assignmentIds]]],
        ['vehicles', 'vehicles', [['id', vehicleIds]]],
        ['drivers', 'drivers', [['id', driverIds]]],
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

    const uploadFilesFinal = walkFiles(uploadRoot);
    cleanup.uploads = { before: uploadFilesBefore.length, after: uploadFilesFinal.length };
    cleanup.uploadsUnchanged = JSON.stringify(uploadFilesBefore) === JSON.stringify(uploadFilesFinal);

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
  const cleanupOk = !!(cleanupReport && cleanupReport.noTempLeftovers && cleanupReport.countsNotReduced
    && cleanupReport.flagsRestored && cleanupReport.uploadsUnchanged && !(cleanupReport.errors || []).length);
  console.log(failedChecks.length === 0
    ? `ALL LIVE CHECKS PASSED (${results.length})`
    : `LIVE CHECKS FAILED (${failedChecks.length} of ${results.length})`);
  if (cleanupReport && cleanupReport.countsRestored && cleanupReport.uploadsUnchanged) console.log('BASELINE RESTORED');
  else if (cleanupOk) {
    const ext = Object.entries(cleanupReport.deltas || {}).filter(([, d]) => d > 0).map(([k, d]) => `${k}+${d}`);
    console.log(`BASELINE INTACT (fixtures cleaned; concurrent external activity preserved: ${ext.join(', ') || 'none'})`);
  } else console.log('BASELINE MISMATCH');
  process.exit(failedChecks.length === 0 && cleanupOk ? 0 : 1);
})().catch((e) => {
  console.error('FATAL', e && e.stack ? e.stack : e);
  process.exit(1);
});
