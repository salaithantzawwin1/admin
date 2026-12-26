/**
 * Repeatable REMINDER-ONLY live Telegram E2E for TripRemindersService.endingSoonNudge() on :8030.
 * Runs INSIDE ams-test-backend-1 against the TEST database, using the compiled
 * testing build's TripRemindersService + NotificationsService + TelegramService
 * and the REAL bot API for outgoing messages. Production :80 is never touched.
 *
 * Checks: one live driver reminder send + requester bell (dedupeKey) + audit ->
 * tracker row REMINDER/ENDING_SOON -> second sweep deduped -> live cleanup
 * deletes the Telegram message + tracker DELETED -> temp rows/messages cleaned
 * and baseline restored.
 */
process.env.CLAMAV_ENABLED = 'false';
const crypto = require('crypto');

const DIST = '/app/dist';
const { PrismaService } = require(`${DIST}/prisma/prisma.module`);
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { NotificationsService } = require(`${DIST}/notifications/notifications.service`);
const { TripRemindersService } = require(`${DIST}/cars/trip-reminders.service`);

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
      promptArchive: await q('car_bot_prompt_archive'),
    };
  };
  const flags = async () => {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT key, value FROM system_settings WHERE key IN ('driver.clean_cards','car.leg_model','telegram.enabled') ORDER BY key`,
    );
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  };
  const baselineCounts = await countTables();
  const baselineFlags = await flags();
  console.log('baseline', JSON.stringify({ ...baselineCounts, flags: baselineFlags }));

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
  const lastMsgIdOf = (c) => (c && c.result && typeof c.result.message_id === 'number' ? c.result.message_id : null);

  const events = { publish() {} };
  const tg = new TelegramService(prisma, { log: async () => undefined }, {
    forUser: async () => ['cars.assign', 'requests.create', 'approvals.act'],
    userHas: async () => true,
    usersWithPermissions: async () => [sysadmin.id],
  }, events);
  tg.cachedToken = token;
  tg.cachedEnabled = true;
  tg.lastConfigCheck = Date.now() + 1e12;
  const notifications = new NotificationsService(prisma, tg, events);
  const permissions = {
    forUser: async () => ['cars.assign', 'requests.create', 'approvals.act'],
    userHas: async () => true,
    usersWithPermissions: async () => [sysadmin.id],
  };
  const reminders = new TripRemindersService(prisma, notifications, tg, permissions);

  const docIds = [];
  const crIds = [];
  const assignmentIds = [];
  const vehicleIds = [];
  const driverIds = [];
  let docId = null;
  let asId = null;
  let docNumber = '';
  let endDate = null;
  let tag = '';

  const trackerRows = async (assignmentId) => prisma.$queryRawUnsafe(
    `SELECT id, role, state, kind, "cleanupStatus", "messageId", "chatId", "cleanupAttemptedAt", "deletedAt", "lastError"
     FROM car_driver_messages WHERE "assignmentId"=$1::uuid AND role='REMINDER' ORDER BY "createdAt" ASC`,
    assignmentId,
  );
  const bellRows = async (requestId) => prisma.$queryRawUnsafe(
    `SELECT id, type, title, body, "dedupeKey", "requestId", "userId"
     FROM notifications WHERE "requestId"=$1::uuid AND type='WINDOW_ENDING' ORDER BY "createdAt" ASC`,
    requestId,
  );
  const auditRows = async (requestId) => prisma.$queryRawUnsafe(
    `SELECT action, module, "newValue" FROM audit_logs
     WHERE "recordId"=$1::uuid AND action='WINDOW_ENDING_NUDGE' ORDER BY "createdAt" ASC`,
    requestId,
  );

  let cleanupReport = null;
  try {
    tag = crypto.randomBytes(3).toString('hex').toUpperCase();
    docNumber = `CAR-REM-${tag}`;
    const startedAt = new Date(Date.now() - 30 * 60_000);
    endDate = new Date(Date.now() + 8 * 60_000);

    const createdDriver = await prisma.driver.create({
      data: { name: `E2E Reminder Driver ${tag}`, status: 'AVAILABLE', telegramChatId: CHAT },
      select: { id: true },
    });
    const driverId = createdDriver.id;
    driverIds.push(driverId);
    const createdVehicle = await prisma.vehicle.create({
      data: { vehicleNo: `RM-${tag}`, brandModel: 'Reminder Live Van' },
      select: { id: true },
    });
    const vehicleId = createdVehicle.id;
    vehicleIds.push(vehicleId);

    docId = crypto.randomUUID();
    const crId = crypto.randomUUID();
    asId = crypto.randomUUID();
    docIds.push(docId); crIds.push(crId); assignmentIds.push(asId);
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','Car Reminder Live E2E','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      docId, docNumber, employee1.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,purpose,"startDate","endDate","timeSlot",status,"vehicleId","driverId","sharedTripId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,2,'Reminder E2E','Reminder purpose',$3,$4,'FULL_DAY','IN_PROGRESS',$5::uuid,$6::uuid,NULL,now(),now())`,
      crId, docId, startedAt, endDate, vehicleId, driverId,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt","tripInstruction","releasedAt","driverBackAtOfficeAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,now(),$7,NULL,NULL)`,
      asId, docId, crId, vehicleId, driverId, sysadmin.id, 'Reminder E2E — no card',
    );

    // 1) One sweep: live driver reminder + requester bell + audit + tracker row.
    resetCalls();
    const firstFound = await reminders.endingSoonNudge();
    await settle(600);
    const sentCalls = callsOf('sendMessage').filter((c) => String(c.payload.chat_id) === String(CHAT)
      && String(c.payload.text || '').includes(docNumber));
    const reminderCall = sentCalls[0];
    const reminderId = lastMsgIdOf(reminderCall);
    check(!!reminderCall && reminderCall.ok === true && reminderId != null,
      'live: T-15 driver reminder sent to real Telegram chat',
      reminderId ? `message_id=${reminderId} (sweep found ${firstFound})` : JSON.stringify(reminderCall && { ok: reminderCall.ok, description: reminderCall.description }));
    check(!!reminderCall && String(reminderCall.payload.parse_mode || '') === 'HTML'
      && String(reminderCall.payload.text || '').includes(docNumber),
      'reminder text is HTML and names the car request document', reminderCall && String(reminderCall.payload.text || '').replace(/\n/g, ' | ').slice(0, 180));

    const bells = await bellRows(docId);
    const expectedKey = `WINDOW_ENDING:${docId}:${endDate.toISOString()}`;
    check(bells.length === 1 && bells[0].dedupeKey === expectedKey && String(bells[0].userId) === String(employee1.id),
      'WINDOW_ENDING requester bell written with effective-end dedupeKey',
      JSON.stringify(bells[0] && { type: bells[0].type, dedupeKey: bells[0].dedupeKey, userId: bells[0].userId }));
    check(bells.length === 1 && String(bells[0].title || '').includes(docNumber), 'bell title names the document');

    const audits = await auditRows(docId);
    const auditNew = audits[0] && audits[0].newValue ? (typeof audits[0].newValue === 'string' ? JSON.parse(audits[0].newValue) : audits[0].newValue) : null;
    check(audits.length === 1 && audits[0].module === 'CARS', 'WINDOW_ENDING_NUDGE audit written once');
    check(!!auditNew && String(auditNew.windowEnd || '').slice(0, 16) === endDate.toISOString().slice(0, 16),
      'audit newValue names the effective window end', JSON.stringify(auditNew));

    const tracked = await trackerRows(asId);
    const tr = tracked[0];
    check(tracked.length === 1 && tr.role === 'REMINDER' && tr.state === 'ENDING_SOON' && tr.kind === 'BOT'
      && tr.cleanupStatus == null && String(tr.chatId) === String(CHAT) && Number(tr.messageId) === Number(reminderId),
      'REMINDER tracker row created with live chat/message id',
      JSON.stringify(tracked).slice(0, 260));

    // 2) Second sweep: same window is deduped (no Telegram send, no bell, no audit).
    resetCalls();
    await reminders.endingSoonNudge();
    await settle(450);
    const dupSends = callsOf('sendMessage').filter((c) => String(c.payload.chat_id) === String(CHAT)
      && String(c.payload.text || '').includes(docNumber));
    check(dupSends.length === 0, 'second sweep: no duplicate live reminder');
    check((await bellRows(docId)).length === 1, 'second sweep: still one WINDOW_ENDING bell');
    check((await auditRows(docId)).length === 1, 'second sweep: still one WINDOW_ENDING_NUDGE audit');
    check((await trackerRows(asId)).length === 1, 'second sweep: still one REMINDER tracker row');

    // 3) Live cleanup: delete the reminder through the real Bot API, tracker DELETED.
    resetCalls();
    await tg.cleanupDriverReminders(asId, 'ALL');
    await settle(450);
    const delCalls = callsOf('deleteMessage');
    check(delCalls.some((c) => c.ok === true && String(c.payload.chat_id) === String(CHAT) && Number(c.payload.message_id) === Number(reminderId)),
      'cleanupDriverReminders deletes the reminder through the live Bot API',
      JSON.stringify(delCalls.map((c) => ({ ok: c.ok, chat: c.payload.chat_id, msg: c.payload.message_id }))));
    const trackedAfter = await trackerRows(asId);
    const tr2 = trackedAfter[0];
    check(trackedAfter.length === 1 && tr2.cleanupStatus === 'DELETED' && !!tr2.cleanupAttemptedAt && !!tr2.deletedAt && !tr2.lastError,
      'tracker marked cleanupStatus DELETED with timestamps', JSON.stringify(trackedAfter));
    const gone = await (await origFetch(API('deleteMessage'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT, message_id: reminderId }),
    })).json();
    check(gone.ok === false, 'reminder message is gone from the real chat', String(gone.description || JSON.stringify(gone)));
  } catch (e) {
    check(false, 'unexpected error: ' + (e && e.message ? e.message : String(e)));
    console.error(e && e.stack ? e.stack : e);
  } finally {
    const cleanup = { errors: [], deletedMessages: 0 };
    const runStep = async (label, fn) => {
      try { await fn(); } catch (e) { cleanup.errors.push(`${label}: ${e && e.message ? e.message : e}`); }
    };
    const allTempIds = [...new Set([...docIds, ...crIds, ...assignmentIds, ...vehicleIds, ...driverIds])];
    for (const [label, sql, params] of [
      ['delete messages', `DELETE FROM car_driver_messages WHERE "assignmentId"=$1::uuid`, [assignmentIds[0]]],
      ['delete archive', `DELETE FROM car_bot_prompt_archive WHERE "assignmentId"=$1::uuid`, [assignmentIds[0]]],
      ['delete assignment', `DELETE FROM car_assignments WHERE id=$1::uuid`, [assignmentIds[0]]],
      ['delete notifications', `DELETE FROM notifications WHERE "requestId"=$1::uuid`, [docIds[0]]],
      ['delete audit', `DELETE FROM audit_logs WHERE "recordId"::text = ANY($1::text[])`, [allTempIds.map(String)]],
      ['delete carRequest', `DELETE FROM car_requests WHERE id=$1::uuid`, [crIds[0]]],
      ['delete doc', `DELETE FROM request_documents WHERE id=$1::uuid`, [docIds[0]]],
      ['delete vehicle', `DELETE FROM vehicles WHERE id=$1::uuid`, [vehicleIds[0]]],
      ['delete driver', `DELETE FROM drivers WHERE id=$1::uuid`, [driverIds[0]]],
    ]) {
      await runStep(label, async () => {
        if (params && params[0]) await prisma.$executeRawUnsafe(sql, ...params);
      });
    }

    await runStep('leftover check', async () => {
      const q = async (sql, p) => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${sql}`, ...(p || [])))[0].n);
      cleanup.leftovers = {
        docs: await q(`request_documents WHERE id=$1::uuid`, [docIds[0]]),
        carRequests: await q(`car_requests WHERE id=$1::uuid`, [crIds[0]]),
        assignments: await q(`car_assignments WHERE id=$1::uuid`, [assignmentIds[0]]),
        vehicles: await q(`vehicles WHERE id=$1::uuid`, [vehicleIds[0]]),
        drivers: await q(`drivers WHERE id=$1::uuid`, [driverIds[0]]),
        messages: await q(`car_driver_messages WHERE "assignmentId"=$1::uuid`, [assignmentIds[0]]),
        notifications: await q(`notifications WHERE "requestId"=$1::uuid`, [docIds[0]]),
        audit: await q(`audit_logs WHERE "recordId"::text = ANY($1::text[])`, [allTempIds.map(String)]),
      };
      cleanup.noTempLeftovers = Object.values(cleanup.leftovers).every((n) => n === 0);
    });

    for (const id of msgIds) {
      try {
        const r = await origFetch(API('deleteMessage'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: CHAT, message_id: id }),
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
      cleanup.flagsRestored = JSON.stringify(afterFlags) === JSON.stringify(baselineFlags);
      cleanup.baseline = { ...baselineCounts, flags: baselineFlags };
    } catch (e) {
      cleanup.errors.push('verify cleanup: ' + (e && e.message ? e.message : e));
    }
    cleanupReport = cleanup;
    await prisma.$disconnect().catch(() => {});
  }

  console.log('--- cleanup ---');
  console.log(JSON.stringify(cleanupReport, null, 2));
  const failedChecks = results.filter((r) => !r.ok);
  const cleanupOk = !!(cleanupReport && cleanupReport.noTempLeftovers && cleanupReport.countsRestored
    && cleanupReport.flagsRestored && !(cleanupReport.errors || []).length);
  console.log(failedChecks.length === 0
    ? `ALL LIVE CHECKS PASSED (${results.length})`
    : `LIVE CHECKS FAILED (${failedChecks.length} of ${results.length})`);
  console.log(cleanupOk ? 'BASELINE RESTORED' : 'BASELINE MISMATCH');
  process.exit(failedChecks.length === 0 && cleanupOk ? 0 : 1);
})().catch((e) => {
  console.error('FATAL', e && e.stack ? e.stack : e);
  process.exit(1);
});
