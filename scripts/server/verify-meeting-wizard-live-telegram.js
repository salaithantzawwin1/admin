/**
 * Live Telegram E2E for the /meeting wizard on the :8030 testing stack.
 * Runs INSIDE ams-test-backend-1 against the TEST database, using the compiled
 * testing build's TelegramService + TelegramMeetingActionsService and the REAL
 * Bot API for outgoing cards. Incoming commands/callbacks go through
 * TelegramService.handleUpdate, matching the poll loop.
 *
 * Flow: /meeting title -> Date -> Start -> End -> Attendees -> Ready
 *       -> Undo -> Attendees -> Ready -> IT toggle -> Submit -> DB check.
 * Temp request rows, sequence counter and real Telegram messages are cleaned;
 * production :80 is never touched.
 */
process.env.CLAMAV_ENABLED = 'false';
const crypto = require('crypto');

const DIST = '/app/dist';
const { PrismaService } = require(`${DIST}/prisma/prisma.module`);
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { TelegramMeetingActionsService } = require(`${DIST}/meeting-rooms/telegram-meeting-actions.service`);
const { MeetingRoomsService } = require(`${DIST}/meeting-rooms/meeting-rooms.service`);
const { WorkflowService } = require(`${DIST}/workflow/workflow.service`);
const { NumberingService } = require(`${DIST}/numbering/numbering.service`);
const { NotificationsService } = require(`${DIST}/notifications/notifications.service`);
const { AuditService } = require(`${DIST}/audit/audit.service`);
const { PermissionsService } = require(`${DIST}/auth/permissions.service`);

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
const p2 = (n) => String(n).padStart(2, '0');
const ymdOf = (d) => `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;

(async () => {
  const prisma = new PrismaService();
  await prisma.$connect();
  const tokenRow = await prisma.systemSetting.findUnique({ where: { key: 'telegram.bot_token' } });
  const token = tokenRow && tokenRow.value ? String(tokenRow.value).trim() : '';
  if (!token) throw new Error('test DB telegram.bot_token is empty');
  const API = (m) => `https://api.telegram.org/bot${token}/${m}`;

  const employee1 = await prisma.user.findUnique({ where: { username: 'employee1' }, select: { id: true, username: true, telegramChatId: true } });
  if (!employee1) throw new Error('employee1 missing');
  check(String(employee1.telegramChatId || '') === String(CHAT), 'TG chat is bound to employee1', `chat=${CHAT}`);

  const botInfo = await (await fetch(API('getMe'))).json();
  check(botInfo.ok === true, 'live bot token works (getMe)', `bot=@${botInfo.result && botInfo.result.username}`);

  const nowY = new Date(Date.now() + 6.5 * 3600 * 1000);
  const ymd = ymdOf(new Date(nowY.getTime() + 24 * 3600 * 1000)); // tomorrow — all slots available
  const tag = crypto.randomBytes(3).toString('hex').toUpperCase();
  const title = `Weekly Wizard Live E2E ${tag}`;
  const docTitle = `Meeting: ${title}`;
  const seqKey = `MTG-${ymd.slice(0, 4)}${ymd.slice(5, 7)}`;
  const seqRow = (await prisma.$queryRawUnsafe(`SELECT counter FROM document_sequences WHERE key=$1`, seqKey))[0];
  const baselineSeq = seqRow ? Number(seqRow.counter) : null;

  const count = async (sql, ...params) => Number((await prisma.$queryRawUnsafe(sql, ...params))[0].n);
  const baseline = {
    documents: await count(`SELECT count(*)::int AS n FROM request_documents`),
    meetings: await count(`SELECT count(*)::int AS n FROM meeting_room_requests`),
    notifications: await count(`SELECT count(*)::int AS n FROM notifications`),
    audits: await count(`SELECT count(*)::int AS n FROM audit_logs`),
  };
  console.log('baseline', JSON.stringify({ ...baseline, seqKey, baselineSeq }));

  const origFetch = globalThis.fetch;
  let apiCalls = [];
  let capturePromises = [];
  const sentMessages = new Map(); // message_id -> chat_id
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
        if (method === 'sendMessage' && j.ok && j.result && typeof j.result.message_id === 'number') {
          sentMessages.set(j.result.message_id, String(payload.chat_id ?? CHAT));
        }
      }).catch(() => {
        apiCalls.push({ method, payload, ok: false, result: null, description: 'non-json' });
      });
      capturePromises.push(p);
    }
    return res;
  };
  const settle = async (ms = 650) => {
    await sleep(ms);
    const p1 = capturePromises.splice(0);
    await Promise.all(p1);
    await sleep(80);
    const p2 = capturePromises.splice(0);
    await Promise.all(p2);
  };
  const resetCalls = () => { apiCalls = []; };
  const callsOf = (method) => apiCalls.filter((c) => c.method === method);
  const kbOf = (call) => {
    const rows = call && call.payload && call.payload.reply_markup && call.payload.reply_markup.inline_keyboard;
    return Array.isArray(rows) ? rows.flat() : [];
  };
  const callbacksOf = (call) => kbOf(call).map((b) => b.callback_data).filter(Boolean);
  const editOf = (messageId) => callsOf('editMessageText').find((c) => Number(c.payload.message_id) === Number(messageId));

  const audit = new AuditService(prisma);
  const permissions = new PermissionsService(prisma, audit);
  const events = { publish() {} };
  const tg = new TelegramService(prisma, audit, permissions, events);
  tg.cachedToken = token;
  tg.cachedEnabled = true;
  tg.lastConfigCheck = Date.now() + 1e12;
  const numbering = new NumberingService(prisma);
  const notifications = new NotificationsService(prisma, tg, events);
  if (typeof tg.driverTemplates === 'function') notifications.driverTemplates = () => tg.driverTemplates();
  const workflow = new WorkflowService(prisma, numbering, notifications, audit, events);
  const rooms = new MeetingRoomsService(prisma, numbering, notifications, audit, permissions, tg, events);
  const meeting = new TelegramMeetingActionsService(prisma, rooms, workflow, tg);
  meeting.wire();

  let seq = 0;
  let cardId = null;
  let docId = null;
  let mrId = null;
  let docNumber = null;

  const sendText = async (text) => {
    await tg.handleUpdate({
      update_id: ++seq,
      message: {
        message_id: 5000 + seq,
        chat: { id: Number(CHAT), type: 'private' },
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        text,
      },
    });
    await settle(800);
  };

  const tap = async (data) => {
    resetCalls();
    await tg.handleUpdate({
      update_id: ++seq,
      callback_query: {
        id: `cbm${Date.now()}${++seq}`,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        message: { message_id: Number(cardId), chat: { id: Number(CHAT), type: 'private' } },
        data,
      },
    });
    await settle(800);
    const edit = editOf(cardId);
    return {
      edit,
      ok: !!(edit && edit.ok),
      text: String((edit && edit.payload && edit.payload.text) || ''),
      cb: callbacksOf(edit),
      toasts: callsOf('answerCallbackQuery').map((c) => String(c.payload.text || '')),
    };
  };

  let cleanupReport = null;
  try {
    // 1. /meeting <title> -> real card in the Telegram chat at DATE
    resetCalls();
    await sendText(`/meeting ${title}`);
    const firstSend = callsOf('sendMessage').find((c) => String(c.payload.text || '').includes('New meeting request'));
    cardId = firstSend && firstSend.result && typeof firstSend.result.message_id === 'number' ? firstSend.result.message_id : null;
    check(!!(firstSend && firstSend.ok) && cardId != null, 'live: /meeting card sent to the Telegram chat', cardId ? `message_id=${cardId}` : JSON.stringify(firstSend && { ok: firstSend.ok, description: firstSend.description }));
    const dateKb = callbacksOf(firstSend);
    check(String(firstSend && firstSend.payload.text || '').includes(title), 'DATE card shows the prefilled title');
    check(dateKb.includes(`mtgf:day:${ymd}`), 'DATE card offers tomorrow date button', `day=${ymd}`);
    check(dateKb.includes('mtgf:cancel') && !dateKb.includes('mtgf:submit'), 'DATE card has Cancel and hides Submit');

    // 2. Date
    const startStep = await tap(`mtgf:day:${ymd}`);
    check(startStep.ok, 'live: tapping Date edits the real card', startStep.edit ? `message_id=${cardId}` : 'no edit');
    check(startStep.text.includes('စတင်ချိန်') && startStep.text.includes('ရက်စွဲ'), 'START card shows date prompt');
    check(startStep.cb.includes(`mtgf:start:${ymd}|09:00`) && startStep.cb.includes(`mtgf:start:${ymd}|17:00`), 'START card lists 30-min slots 09:00..17:00');
    check(!startStep.cb.some((d) => d.startsWith('mtgf:day:')) && startStep.cb.includes('mtgf:undo') && !startStep.cb.includes('mtgf:submit'), 'START card hides dates/Submit and shows Undo');

    // 3. Start
    const endStep = await tap(`mtgf:start:${ymd}|09:00`);
    check(endStep.ok, 'live: tapping Start edits the real card');
    check(endStep.text.includes('ပြီးဆုံးချိန်'), 'END card shows end prompt');
    check(endStep.cb.includes(`mtgf:end:${ymd}|09:30`) && endStep.cb.includes(`mtgf:end:${ymd}|17:30`), 'END card lists slots Start+30m..17:30');
    check(!endStep.cb.some((d) => d.startsWith('mtgf:start:')) && !endStep.cb.includes('mtgf:submit'), 'END card hides start/Submit');

    // 4. End
    const paxStep = await tap(`mtgf:end:${ymd}|10:00`);
    check(paxStep.ok, 'live: tapping End edits the real card');
    check(paxStep.text.includes('တက်ရောက်သူ'), 'ATTENDEES card shows attendee prompt');
    check(paxStep.cb.includes('mtgf:pax:1') && paxStep.cb.includes('mtgf:pax:10'), 'ATTENDEES card lists 1..10');
    check(!paxStep.cb.includes('mtgf:submit'), 'ATTENDEES card hides Submit');

    // 5. Attendees -> READY
    const ready = await tap('mtgf:pax:3');
    check(ready.ok, 'live: tapping Attendees edits the real card');
    check(ready.text.includes('တက်ရောက်သူ: 3') && ready.text.includes('Submit နှိပ်ပါ'), 'READY card shows attendees + ready prompt');
    check(['mtgf:submit', 'mtgf:undo', 'mtgf:cancel', 'mtgf:type', 'mtgf:it', 'mtgf:driver', 'mtgf:extra'].every((d) => ready.cb.includes(d)), 'READY card shows Submit, Undo, Cancel and optional toggles');

    // 6. Undo -> back to Attendees
    const undone = await tap('mtgf:undo');
    check(undone.ok, 'live: tapping Undo edits the real card');
    check(!undone.cb.includes('mtgf:submit') && undone.cb.includes('mtgf:pax:3'), 'UNDO returns to Attendees card and hides Submit');
    check(undone.text.includes('တက်ရောက်သူ') && !undone.text.includes('တက်ရောက်သူ: 3'), 'UNDO clears the chosen attendees');
    check(meeting.getDraft(CHAT) && meeting.getDraft(CHAT).attendees === undefined, 'UNDO clears attendees in the live draft');

    // 7. Attendees again + IT toggle
    const ready2 = await tap('mtgf:pax:3');
    check(ready2.ok && ready2.cb.includes('mtgf:submit'), 're-selecting Attendees returns to READY');
    const toggled = await tap('mtgf:it');
    check(toggled.ok && toggled.text.includes('IT assist: လိုအပ်'), 'IT toggle repaints the READY card');
    check(meeting.getDraft(CHAT) && meeting.getDraft(CHAT).it === 1, 'IT toggle stored in the live draft');

    // 8. Submit -> create + workflow submit, real success card, DB row
    resetCalls();
    await tg.handleUpdate({
      update_id: ++seq,
      callback_query: {
        id: `cbm${Date.now()}${++seq}`,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        message: { message_id: Number(cardId), chat: { id: Number(CHAT), type: 'private' } },
        data: 'mtgf:submit',
      },
    });
    await settle(1800);
    const submitEdit = editOf(cardId);
    const submitText = String((submitEdit && submitEdit.payload && submitEdit.payload.text) || '');
    check(!!(submitEdit && submitEdit.ok), 'live: Submit edits the real message card');
    check(submitText.includes('Submitted') && /MTG-\d{6}-\d{4}/.test(submitText), 'success card carries doc number + Submitted', submitText.replace(/\n/g, ' | ').slice(0, 220));
    check(!meeting.hasPending(CHAT), 'conversation cleared after submit');

    const rows = await prisma.$queryRawUnsafe(
      `SELECT rd.id AS doc_id, rd."docNumber" AS doc_number, rd.status AS status, rd."submittedAt" AS submitted_at, rd."workflowId" AS workflow_id,
              mrr.id AS mr_id, mrr.title AS title, mrr.attendees AS attendees, mrr."itAssist" AS it_assist,
              mrr."meetingType" AS meeting_type,
              to_char(mrr."startTime",'YYYY-MM-DD HH24:MI') AS start_local,
              to_char(mrr."endTime",'YYYY-MM-DD HH24:MI') AS end_local,
              round(extract(epoch from (mrr."endTime" - mrr."startTime")) / 60)::int AS duration_min
       FROM request_documents rd JOIN meeting_room_requests mrr ON mrr."requestId" = rd.id
       WHERE rd.title = $1 ORDER BY rd."createdAt" DESC LIMIT 1`,
      docTitle,
    );
    const row = rows[0];
    check(!!row, 'live: /meeting Submit created a real meeting request row');
    if (row) {
      docId = String(row.doc_id);
      mrId = String(row.mr_id);
      docNumber = String(row.doc_number || '');
      check(row.title === title, 'created meeting title matches chat input');
      check(Number(row.attendees) === 3, 'created attendees = 3');
      check(row.it_assist === true && row.meeting_type === 'INTERNAL', 'created IT assist + INTERNAL from wizard');
      check(Number(row.duration_min) === 60, 'created start/end duration = 60 minutes', `${row.start_local} -> ${row.end_local}`);
      check([`${ymd} 09:00`, `${ymd} 02:30`].includes(String(row.start_local)), 'created start time matches chosen slot', `${row.start_local} (chosen 09:00 Yangon)`);
      check(String(row.status) !== 'DRAFT' && !!row.submitted_at && !!row.workflow_id, 'created request is submitted through the workflow', `status=${row.status} workflow=${row.workflow_id ? 'set' : 'null'}`);
      const docs = await count(`SELECT count(*)::int AS n FROM request_documents WHERE id=$1::uuid AND "requesterId"=$2::uuid`, docId, employee1.id);
      check(docs === 1, 'request requester is the bound Telegram user (employee1)');
      const acts = await count(`SELECT count(*)::int AS n FROM approval_actions WHERE "requestId"=$1::uuid`, docId);
      check(acts >= 1, 'workflow created approval action(s)', `approval_actions=${acts}`);
      const succ = new RegExp(String(row.doc_number || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(submitText);
      check(succ, 'success card doc number matches created document', docNumber);
    }
  } finally {
    const cleanup = { errors: [], deletedMessages: 0 };
    const runStep = async (label, fn) => {
      try { await fn(); } catch (e) { cleanup.errors.push(`${label}: ${e && e.message ? e.message : e}`); }
    };
    if (!docId) {
      await runStep('find created doc', async () => {
        const found = await prisma.$queryRawUnsafe(`SELECT rd.id AS doc_id, mrr.id AS mr_id, rd."docNumber" AS doc_number FROM request_documents rd JOIN meeting_room_requests mrr ON mrr."requestId"=rd.id WHERE rd.title=$1 ORDER BY rd."createdAt" DESC LIMIT 1`, docTitle);
        if (found[0]) { docId = String(found[0].doc_id); mrId = String(found[0].mr_id); docNumber = String(found[0].doc_number || ''); }
      });
    }
    if (docId) {
      await runStep('delete approval_actions', () => prisma.$executeRawUnsafe(`DELETE FROM approval_actions WHERE "requestId"=$1::uuid`, docId));
      await runStep('delete notifications', () => prisma.$executeRawUnsafe(`DELETE FROM notifications WHERE "requestId"::text=$1::text`, docId));
      if (mrId) await runStep('delete meeting_participants', () => prisma.$executeRawUnsafe(`DELETE FROM meeting_participants WHERE "meetingRoomRequestId"=$1::uuid`, mrId));
      await runStep('delete meeting_room_requests', () => prisma.$executeRawUnsafe(`DELETE FROM meeting_room_requests WHERE "requestId"=$1::uuid`, docId));
      await runStep('delete request_documents', () => prisma.$executeRawUnsafe(`DELETE FROM request_documents WHERE id=$1::uuid`, docId));
      await runStep('delete audit_logs', () => prisma.$executeRawUnsafe(`DELETE FROM audit_logs WHERE "recordId" = ANY($1::text[])`, [docId, mrId].filter(Boolean)));
      if (docNumber) {
        await runStep('restore document sequence', async () => {
          const m = /-(\d{4})$/.exec(docNumber);
          const seqNum = m ? Number(m[1]) : null;
          if (!seqNum) return;
          const cur = (await prisma.$queryRawUnsafe(`SELECT counter FROM document_sequences WHERE key=$1`, seqKey))[0];
          if (baselineSeq === null) {
            if (cur && Number(cur.counter) === seqNum) await prisma.$executeRawUnsafe(`DELETE FROM document_sequences WHERE key=$1`, seqKey);
          } else if (baselineSeq === seqNum - 1 && cur && Number(cur.counter) === seqNum) {
            await prisma.$executeRawUnsafe(`UPDATE document_sequences SET counter=$2, "updatedAt"=now() WHERE key=$1`, seqKey, baselineSeq);
          }
        });
      }
    }
    const leftovers = docId ? {
      document: await count(`SELECT count(*)::int AS n FROM request_documents WHERE id=$1::uuid`, docId).catch(() => -1),
      meeting: await count(`SELECT count(*)::int AS n FROM meeting_room_requests WHERE "requestId"=$1::uuid`, docId).catch(() => -1),
      notifications: await count(`SELECT count(*)::int AS n FROM notifications WHERE "requestId"::text=$1::text`, docId).catch(() => -1),
      audits: await count(`SELECT count(*)::int AS n FROM audit_logs WHERE "recordId" = ANY($1::text[])`, [docId, mrId].filter(Boolean)).catch(() => -1),
      byTitle: await count(`SELECT count(*)::int AS n FROM request_documents WHERE title=$1`, docTitle).catch(() => -1),
    } : null;
    cleanup.leftovers = leftovers;
    cleanup.noTempLeftovers = !leftovers || Object.values(leftovers).every((n) => n === 0);

    for (const [messageId, chatId] of sentMessages) {
      try {
        const r = await origFetch(API('deleteMessage'), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
        });
        const j = await r.json();
        if (j.ok) cleanup.deletedMessages += 1;
        else if (!/not found|can't be deleted|delete/i.test(String(j.description || ''))) cleanup.errors.push(`deleteMessage ${messageId}: ${j.description}`);
      } catch (e) { cleanup.errors.push(`deleteMessage ${messageId}: ${e && e.message ? e.message : e}`); }
    }
    cleanup.telegramMessages = sentMessages.size;
    globalThis.fetch = origFetch;
    await sleep(200);
    await runStep('after counts', async () => {
      cleanup.after = {
        documents: await count(`SELECT count(*)::int AS n FROM request_documents`),
        meetings: await count(`SELECT count(*)::int AS n FROM meeting_room_requests`),
        notifications: await count(`SELECT count(*)::int AS n FROM notifications`),
        audits: await count(`SELECT count(*)::int AS n FROM audit_logs`),
      };
      cleanup.baseline = baseline;
      cleanup.countsRestored = JSON.stringify(cleanup.after) === JSON.stringify(baseline);
    });
    await runStep('sequence after', async () => {
      const cur = (await prisma.$queryRawUnsafe(`SELECT counter FROM document_sequences WHERE key=$1`, seqKey))[0];
      cleanup.sequence = { key: seqKey, baseline: baselineSeq, after: cur ? Number(cur.counter) : null };
      cleanup.sequenceRestored = cleanup.sequence.after === baselineSeq;
    });
    cleanupReport = cleanup;
    await prisma.$disconnect().catch(() => {});
  }

  console.log('--- cleanup ---');
  console.log(JSON.stringify(cleanupReport, null, 2));
  const failedChecks = results.filter((r) => !r.ok);
  const cleanupOk = !!(cleanupReport && cleanupReport.noTempLeftovers && cleanupReport.countsRestored && cleanupReport.sequenceRestored && !(cleanupReport.errors || []).length);
  console.log(failedChecks.length === 0
    ? `ALL LIVE CHECKS PASSED (${results.length})`
    : `LIVE CHECKS FAILED (${failedChecks.length} of ${results.length})`);
  console.log(cleanupOk ? 'CLEANUP OK — test rows, sequence and Telegram messages restored/removed' : 'CLEANUP MISMATCH');
  process.exit(failedChecks.length === 0 && cleanupOk ? 0 : 1);
})().catch((e) => {
  console.error('FATAL', e && e.stack ? e.stack : e);
  process.exit(1);
});
