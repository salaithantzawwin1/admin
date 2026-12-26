/**
 * Repeatable Admin wait-cap live Telegram E2E — Phase 6 approval card on :8030.
 * Runs INSIDE ams-test-backend-1 against the TEST database, using the compiled
 * testing build (/app/dist) and the REAL bot API with an isolated chat.
 * Production :80 is never touched.
 *
 * Checks: requester tap over the 120-min cap rejected + Admin bell + live Admin
 * wait-cap card (HTML/doc number/+15/+30/+60 buttons) -> wrong-chat tap refused ->
 * Admin +30 tap -> live reason prompt -> reason text extends wait by 30 min
 * (150 total) + one CAR_REQUESTER_WAIT_ADMIN_EXTENDED audit + live confirmation ->
 * /cancel aborts with no extra extension/audit -> live messages deleted, temp
 * rows cleaned and baseline counts/flags restored.
 */
require('reflect-metadata');
process.env.CLAMAV_ENABLED = 'false';
const crypto = require('crypto');

const SRC = '/app/dist';
const { PrismaService } = require(`${SRC}/prisma/prisma.module`);
const { TelegramService } = require(`${SRC}/telegram/telegram.service`);
const { AuditService } = require(`${SRC}/audit/audit.service`);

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
  if (!token) throw new Error('isolated DB telegram.bot_token is empty');
  const API = (m) => `https://api.telegram.org/bot${token}/${m}`;

  const employee1 = await prisma.user.findUnique({ where: { username: 'employee1' }, select: { id: true, telegramChatId: true, username: true } });
  const sysadmin = await prisma.user.findUnique({ where: { username: 'sysadmin' }, select: { id: true, telegramChatId: true, username: true } });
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
    const rows = await prisma.$queryRawUnsafe(`SELECT key, value FROM system_settings WHERE key IN ('driver.clean_cards','car.leg_model','telegram.enabled') ORDER BY key`);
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
        if (j.ok && j.result && typeof j.result.message_id === 'number') {
          if (String(payload.chat_id) === String(CHAT)) msgIds.add(j.result.message_id);
        }
      }).catch(() => {
        apiCalls.push({ method, payload, ok: false, result: null, description: 'non-json' });
      });
      capturePromises.push(p);
    }
    return res;
  };
  const settle = async (ms = 500) => {
    await sleep(ms);
    const p1 = capturePromises.splice(0);
    await Promise.all(p1);
    await sleep(100);
    const p2 = capturePromises.splice(0);
    await Promise.all(p2);
  };
  const resetCalls = () => { apiCalls = []; };
  const callsOf = (method) => apiCalls.filter((c) => c.method === method);
  const msgIdOfCall = (c) => {
    if (c && c.result && typeof c.result.message_id === 'number') return c.result.message_id;
    if (c && c.payload && c.payload.message_id != null) return Number(c.payload.message_id);
    return null;
  };

  const audit = new AuditService(prisma);
  // Stub only the RBAC lookup; DB writes/reads and Telegram API are real.
  const permissions = { forUser: async () => ['cars.assign'], usersWithPermissions: async () => [sysadmin.id] };
  const events = { publish() {} };
  const tg = new TelegramService(prisma, audit, permissions, events);
  tg.cachedToken = token;
  tg.cachedEnabled = true;
  tg.lastConfigCheck = Date.now() + 1e12;
  tg.lastDriverTplCheck = Date.now() + 1e12;
  const origExtendWait = tg.extendRequesterWaitByAdmin.bind(tg);
  tg.extendRequesterWaitByAdmin = async (...args) => {
    try { return await origExtendWait(...args); }
    catch (e) { console.error('EXTEND_DIAG', e && e.message ? e.message : e); throw e; }
  };

  const docIds = [], crIds = [], asIds = [], vehicleIds = [], driverIds = [];
  let tag = '';
  let seq = 0;
  let cleanupReport = null;
  const origEmployeeChat = employee1.telegramChatId;
  const origSysadminChat = sysadmin.telegramChatId;

  const auditRows = async (recordId) => prisma.$queryRawUnsafe(
    `SELECT action, module, username, "oldValue", "newValue" FROM audit_logs WHERE "recordId"::text=$1 AND action='CAR_REQUESTER_WAIT_ADMIN_EXTENDED' ORDER BY "createdAt" ASC`,
    recordId,
  );
  const bellRows = async (docId) => prisma.$queryRawUnsafe(
    `SELECT "userId", type, title, body FROM notifications WHERE "requestId"::text=$1 AND type='CAR_ETA_SET' ORDER BY "createdAt" ASC`,
    docId,
  );
  const assignmentRow = async (id) => (await prisma.$queryRawUnsafe(
    `SELECT "requesterDelayUntil", "requesterDelayMinutes", "requesterDelayAskedAt" FROM car_assignments WHERE id=$1::uuid`, id))[0];
  const tap = async (fromChat, data, messageId) => {
    resetCalls();
    await tg.handleUpdate({
      update_id: ++seq,
      callback_query: {
        id: `cbwc${Date.now()}${++seq}`,
        from: { id: Number(fromChat), is_bot: false, first_name: fromChat === CHAT ? 'E2E' : 'WrongChat' },
        message: { message_id: Number(messageId), chat: { id: Number(fromChat), type: 'private' } },
        data,
      },
    });
    await settle(600);
  };
  const sendText = async (fromChat, text) => {
    resetCalls();
    await tg.handleUpdate({
      update_id: ++seq,
      message: {
        message_id: 700000 + (++seq),
        from: { id: Number(fromChat), is_bot: false, first_name: 'E2E' },
        chat: { id: Number(fromChat), type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text: String(text),
      },
    });
    await settle(700);
  };

  try {
    tag = crypto.randomBytes(3).toString('hex').toUpperCase();
    const docNumber = `CAR-WCAP-${tag}`;
    const now = Date.now();
    const driver = await prisma.driver.create({
      data: { name: `E2E WaitCap Driver ${tag}`, status: 'AVAILABLE' },
      select: { id: true },
    });
    driverIds.push(driver.id);
    const vehicle = await prisma.vehicle.create({
      data: { vehicleNo: `WC-${tag}`, brandModel: 'WaitCap Live Van' },
      select: { id: true },
    });
    vehicleIds.push(vehicle.id);
    const docId = crypto.randomUUID();
    const crId = crypto.randomUUID();
    const asId = crypto.randomUUID();
    docIds.push(docId); crIds.push(crId); asIds.push(asId);
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','WaitCap Live E2E','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      docId, docNumber, employee1.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,purpose,"startDate","endDate","timeSlot",status,"vehicleId","driverId","sharedTripId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,2,'WaitCap Site','WaitCap',$3,$4,'FULL_DAY','IN_PROGRESS',$5::uuid,$6::uuid,NULL,now(),now())`,
      crId, docId, new Date(now - 2 * 3600_000), new Date(now + 3600_000), vehicle.id, driver.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt",
        "driverNotedAt","driverArrivedAt","requesterDelayUntil","requesterDelayMinutes","requesterDelayAskedAt","telegramMessageId")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,$7,$7,$7,$8,120,$7,NULL)`,
      asId, docId, crId, vehicle.id, driver.id, sysadmin.id, new Date(now), new Date(now + 120 * 60_000),
    );
    // Isolated chat: free CHAT from the requester first, then bind Admin to it.
    // (requester has no chat, so no extra live sends; both restored in cleanup)
    await prisma.user.update({ where: { id: employee1.id }, data: { telegramChatId: null } });
    await prisma.user.update({ where: { id: sysadmin.id }, data: { telegramChatId: CHAT } });

    // 1) Requester tap over the 120-min cap -> rejected + Admin bell + live Admin card.
    resetCalls();
    let rejected = false;
    try {
      await tg.applyRequesterDelay(docId, 15, { userId: employee1.id, username: employee1.username }, 'web');
    } catch (e) {
      rejected = /120 minutes|Administration/i.test(String(e && e.message));
    }
    await settle(700);
    check(rejected, 'cap rejection: requester tap refused with Admin approval message');
    const adminCard = callsOf('sendMessage').find((c) => String(c.payload.chat_id) === String(CHAT)
      && JSON.stringify(c.payload.reply_markup || {}).includes(`rwcap:30:${asId}`));
    const cardId = msgIdOfCall(adminCard);
    check(!!(adminCard && adminCard.ok) && cardId != null, 'live: Admin wait-cap card sent to isolated Telegram chat',
      cardId ? `message_id=${cardId}` : JSON.stringify(adminCard && { ok: adminCard.ok, description: adminCard.description }));
    check(!!adminCard && String(adminCard.payload.text || '').includes(docNumber)
      && String(adminCard.payload.parse_mode || '') === 'HTML',
      'Admin card names the document and is HTML');
    const buttons = adminCard ? adminCard.payload.reply_markup.inline_keyboard.flat().map((b) => b.callback_data) : [];
    check([`rwcap:15:${asId}`, `rwcap:30:${asId}`, `rwcap:60:${asId}`].every((d) => buttons.includes(d)),
      'Admin card has +15/+30/+60 approve buttons', buttons.join(','));
    const bells = await bellRows(docId);
    check(bells.some((b) => b.userId === sysadmin.id && String(b.title).includes(docNumber)),
      'Admin bell notification written with document title');
    const afterReject = await assignmentRow(asId);
    check(new Date(afterReject.requesterDelayUntil).getTime() === now + 120 * 60_000,
      'rejected requester tap did not change the 120-min wait');
    check((await auditRows(docId)).length === 0, 'cap rejection alone writes no Admin-extension audit');

    // 2) Wrong chat tap is refused.
    await tap(String(Number(CHAT) + 1), `rwcap:30:${asId}`, cardId);
    const wrongToasts = callsOf('answerCallbackQuery').map((c) => String(c.payload.text || ''));
    check(wrongToasts.length > 0 && !callsOf('sendMessage').some((c) => /reason/i.test(String(c.payload.text || ''))),
      'wrong chat rwcap tap: refused toast, no reason prompt', wrongToasts.join(' / ').slice(0, 120));

    // 3) Admin taps +30, then sends the mandatory reason -> live extension + audit.
    await tap(CHAT, `rwcap:30:${asId}`, cardId);
    const prompt = callsOf('sendMessage').find((c) => String(c.payload.chat_id) === String(CHAT)
      && /reason/i.test(String(c.payload.text || '')));
    check(!!(prompt && prompt.ok) && String(prompt.payload.text || '').includes(docNumber),
      'Admin +30 tap: live reason prompt sent');
    const reasonText = `Traffic jam <E2E ${tag}>`;
    await sendText(CHAT, reasonText);
    const afterExtend = await assignmentRow(asId);
    const extMs = new Date(afterExtend.requesterDelayUntil).getTime();
    check(extMs >= now + 149 * 60_000 && extMs <= now + 151 * 60_000
      && Number(afterExtend.requesterDelayMinutes) === 150,
      'reason text: wait extended by 30 min (150 total)', `until=${new Date(extMs).toISOString()} minutes=${afterExtend.requesterDelayMinutes}`);
    const audits = await auditRows(docId);
    const newValue = audits[0] ? (typeof audits[0].newValue === 'string' ? JSON.parse(audits[0].newValue) : audits[0].newValue) : null;
    check(audits.length === 1 && audits[0].username === 'sysadmin' && audits[0].module === 'CARS'
      && Number(newValue && newValue.minutes) === 30 && newValue && newValue.reason === reasonText,
      'CAR_REQUESTER_WAIT_ADMIN_EXTENDED audit written once with reason', JSON.stringify(newValue));
    const confirm = callsOf('sendMessage').find((c) => String(c.payload.chat_id) === String(CHAT)
      && String(c.payload.text || '').includes(docNumber) && String(c.payload.text || '').includes('Traffic jam'));
    check(!!(confirm && confirm.ok), 'live: Admin confirmation message sent to isolated chat');

    // 4) Cancel aborts a second approval without another write/audit.
    resetCalls();
    await tap(CHAT, `rwcap:60:${asId}`, cardId);
    await sendText(CHAT, '/cancel');
    const afterCancel = await assignmentRow(asId);
    check(new Date(afterCancel.requesterDelayUntil).getTime() === extMs && (await auditRows(docId)).length === 1,
      '/cancel aborts the reason flow with no extra extension or audit');
  } catch (e) {
    check(false, 'unexpected error: ' + (e && e.message ? e.message : String(e)));
    console.error(e && e.stack ? e.stack : e);
  } finally {
    const cleanup = { errors: [], deletedMessages: 0 };
    const runStep = async (label, fn) => {
      try { await fn(); } catch (e) { cleanup.errors.push(`${label}: ${e && e.message ? e.message : e}`); }
    };
    await runStep('restore sysadmin chat', async () => {
      await prisma.user.update({ where: { id: sysadmin.id }, data: { telegramChatId: origSysadminChat } });
    });
    await runStep('restore employee chat', async () => {
      await prisma.user.update({ where: { id: employee1.id }, data: { telegramChatId: origEmployeeChat } });
    });
    if (asIds.length) await runStep('delete assignments', async () => {
      await prisma.$executeRawUnsafe(`UPDATE car_assignments SET "activeLegId"=NULL WHERE id::text = ANY($1::text[])`, asIds);
    });
    for (const [table, sql, params] of [
      ['car_trips', `DELETE FROM car_trips WHERE "assignmentId"::text = ANY($1::text[])`, [asIds]],
      ['car_trip_legs', `DELETE FROM car_trip_legs WHERE "requestId"::text = ANY($1::text[])`, [docIds]],
      ['car_driver_messages', `DELETE FROM car_driver_messages WHERE "assignmentId"::text = ANY($1::text[])`, [asIds]],
      ['car_assignments', `DELETE FROM car_assignments WHERE id::text = ANY($1::text[])`, [asIds]],
      ['car_requests', `DELETE FROM car_requests WHERE id::text = ANY($1::text[])`, [crIds]],
      ['notifications', `DELETE FROM notifications WHERE "requestId"::text = ANY($1::text[])`, [docIds]],
      ['request_documents', `DELETE FROM request_documents WHERE id::text = ANY($1::text[])`, [docIds]],
      ['audit_logs', `DELETE FROM audit_logs WHERE "recordId"::text = ANY($1::text[])`, [[...new Set([...docIds, ...crIds, ...asIds, ...vehicleIds, ...driverIds])]]],
      ['vehicles', `DELETE FROM vehicles WHERE id::text = ANY($1::text[])`, [vehicleIds]],
      ['drivers', `DELETE FROM drivers WHERE id::text = ANY($1::text[])`, [driverIds]],
    ]) {
      await runStep(`delete ${table}`, async () => {
        if (params[0] && params[0].length) await prisma.$executeRawUnsafe(sql, ...params);
      });
    }
    await runStep('leftover check', async () => {
      const q = async (sql, p) => Number((await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM ${sql}`, ...p))[0].n);
      const all = [...new Set([...docIds, ...crIds, ...asIds, ...vehicleIds, ...driverIds])];
      cleanup.leftovers = {
        docs: await q(`request_documents WHERE id::text = ANY($1::text[])`, [docIds]),
        carRequests: await q(`car_requests WHERE id::text = ANY($1::text[])`, [crIds]),
        assignments: await q(`car_assignments WHERE id::text = ANY($1::text[])`, [asIds]),
        trips: await q(`car_trips WHERE "assignmentId"::text = ANY($1::text[])`, [asIds]),
        legs: await q(`car_trip_legs WHERE "requestId"::text = ANY($1::text[])`, [docIds]),
        messages: await q(`car_driver_messages WHERE "assignmentId"::text = ANY($1::text[])`, [asIds]),
        notifications: await q(`notifications WHERE "requestId"::text = ANY($1::text[])`, [docIds]),
        audit: await q(`audit_logs WHERE "recordId"::text = ANY($1::text[])`, [all]),
        vehicles: await q(`vehicles WHERE id::text = ANY($1::text[])`, [vehicleIds]),
        drivers: await q(`drivers WHERE id::text = ANY($1::text[])`, [driverIds]),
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
      } catch { /* best effort */ }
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
    } catch (e) { cleanup.errors.push('verify cleanup: ' + (e && e.message ? e.message : e)); }
    cleanupReport = cleanup;
    await prisma.$disconnect().catch(() => {});
  }

  console.log('--- cleanup ---');
  console.log(JSON.stringify(cleanupReport, null, 2));
  const failedChecks = results.filter((r) => !r.ok);
  const cleanupOk = !!(cleanupReport && cleanupReport.noTempLeftovers && cleanupReport.countsRestored
    && cleanupReport.flagsRestored && !(cleanupReport.errors || []).length);
  console.log(failedChecks.length === 0 ? `ALL LIVE WAIT-CAP CHECKS PASSED (${results.length})` : `LIVE WAIT-CAP CHECKS FAILED (${failedChecks.length} of ${results.length})`);
  console.log(cleanupOk ? 'ISOLATED BASELINE RESTORED' : 'ISOLATED BASELINE MISMATCH');
  process.exit(failedChecks.length === 0 && cleanupOk ? 0 : 1);
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
