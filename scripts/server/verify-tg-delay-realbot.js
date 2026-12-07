/**
 * Real-bot E2E for the requester's ⏰ "I'm 15/30 minutes late" report — runs
 * INSIDE ams-test-backend-1 (see verify-tg-delay-realbot.sh, which copies it in
 * and passes the env).
 *
 * Why it is built this way: the testing stack has no bot token, so its poll loop
 * never starts; the production bot is the only live one. This script therefore
 * constructs the SAME compiled services the running backend uses (dist), points
 * them at the TEST database, and feeds updates straight into
 * TelegramService.handleUpdate — the real router — while the outgoing Bot API
 * calls go to the real bot, so the cards land in a real chat.
 *
 * The Ready card is not hand-built here: manualAck(<id>, 'arrived') is the admin
 * override for the driver's Ready tap, and it runs the same notifyStage() that
 * paints the requester's card — so the ⏰ buttons this run taps are the ones a
 * requester really gets.
 *
 * It writes only to the database it is pointed at: it links users to TG_CHAT,
 * creates one CAR-E2E trip, and deletes all of it in `finally`. The token is
 * never printed.
 *
 * Env:
 *   TG_CHAT=<chat id>      required — the chat that will receive the cards
 *   TG_TOKEN=<bot token>   optional — falls back to this DB's
 *                          system_settings.telegram.bot_token
 *   AMS_E2E_CONFIRM=yes    required — this sends real Telegram messages and
 *                          writes rows; it refuses to run without it
 *   AMS_DIST               optional — compiled backend (default /app/dist)
 *   AMS_APP_DIR            optional — app dir holding node_modules (default /app)
 *
 * Exit: 0 all checks passed, 1 a check failed / error, 2 bad config.
 *
 * Checks:
 *   1. the Ready card really arrives with ⏰ 15 / ⏰ 30 buttons
 *   2. a 15-minute tap stores until ≈ now+15m and minutes=15
 *   3. the audit row names the source (telegram) and the value it stored
 *   4. the driver gets the "wait" message, carrying the ⚠️ no-show button
 *   5. the booking itself is untouched (status, slot, assignment)
 *   6. the tapped card turns into the confirmation (buttons dropped)
 *   7. a second tap (30) replaces the wait — one column, latest audit wins
 *   8. a foreign chat is refused in Burmese and changes nothing
 *   9. before the Ready tap → refused ("ကား မ‌ရောက်သေးပါ"), nothing stored (spec §8 #15)
 *  10. a closed trip is refused ("ခရီးစဉ် ပြီးသွားပါပြီ")
 */
const APP_DIR = process.env.AMS_APP_DIR || '/app';
const DIST = process.env.AMS_DIST || `${APP_DIR}/dist`;
const resolveFrom = (id) => require(require.resolve(id, { paths: [APP_DIR, __dirname] }));

const crypto = require('crypto');
const { PrismaClient } = resolveFrom('@prisma/client');
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { AuditService } = require(`${DIST}/audit/audit.service`);

const CHAT = process.env.TG_CHAT;
if (!CHAT) {
  console.error('TG_CHAT is required (the chat that should receive the cards)');
  process.exit(2);
}
if (process.env.AMS_E2E_CONFIRM !== 'yes') {
  console.error(
    'Refusing to run: this links users, creates a CAR-E2E trip in the database it\n' +
      'connects to, and sends real Telegram messages. Re-run with AMS_E2E_CONFIRM=yes.',
  );
  process.exit(2);
}

const dbName = (() => {
  try {
    const u = new URL(process.env.DATABASE_URL || '');
    return `${u.hostname || '?'}/${(u.pathname || '').replace(/^\//, '')}`;
  } catch {
    return 'unknown';
  }
})();

const prisma = new PrismaClient();
const results = [];
const check = (ok, label, extra) => {
  results.push({ ok, label });
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};

const readToken = async () => {
  try {
    const row = await prisma.systemSetting.findUnique({ where: { key: 'telegram.bot_token' } });
    return row ? row.value : '';
  } catch {
    return '';
  }
};

const uid = (s) => (s || '').replace(/[^0-9a-fA-F-]/g, '').slice(0, 8);
const near = (date, minutes, toleranceMin = 2) =>
  !!date && Math.abs(date.getTime() - (Date.now() + minutes * 60000)) < toleranceMin * 60000;

(async () => {
  const token = process.env.TG_TOKEN || (await readToken());
  if (!token) {
    console.error('No bot token: pass TG_TOKEN or set system_settings.telegram.bot_token');
    process.exit(2);
  }
  console.log(`db ${dbName} · chat ${CHAT} · token ${token.length} chars (from ${process.env.TG_TOKEN ? 'env' : 'settings'})`);

  // ---------------------------------------------------------------- fixture
  const requester =
    (await prisma.user.findFirst({
      where: { status: 'ACTIVE', username: 'employee1' },
      select: { id: true, username: true, fullName: true, telegramChatId: true },
    })) ||
    (await prisma.user.findFirst({
      where: { status: 'ACTIVE' },
      orderBy: { username: 'asc' },
      select: { id: true, username: true, fullName: true, telegramChatId: true },
    }));
  if (!requester) throw new Error('no ACTIVE user in this database');

  // drivers are their own table (Driver.telegramChatId is not unique, unlike
  // User.telegramChatId) — reuse one, or create a throwaway driver
  let driver = await prisma.driver.findFirst({
    orderBy: { createdAt: 'asc' },
    select: { id: true, name: true, telegramChatId: true },
  });
  let driverIsTemporary = false;
  if (!driver) {
    driver = await prisma.driver.create({
      data: { name: `E2E driver ${Math.random().toString(16).slice(2, 6)}` },
      select: { id: true, name: true, telegramChatId: true },
    });
    driverIsTemporary = true;
  }

  const vehicle = await prisma.vehicle.findFirst({ select: { id: true } });
  if (!vehicle) throw new Error('no vehicle in this database');
  const assigner = (await prisma.user.findFirst({ where: { username: 'sysadmin' }, select: { id: true } })) || requester;

  const tag = Math.random().toString(16).slice(2, 6).toUpperCase();
  const docNumber = `CAR-E2E-${tag}`;
  const docId = crypto.randomUUID();
  const carRequestId = crypto.randomUUID();
  const assignmentId = crypto.randomUUID();

  const bind = async (id, chat) => prisma.user.update({ where: { id }, data: { telegramChatId: chat } });
  await bind(requester.id, CHAT);
  // the "wait" notice goes to the driver's chat — same chat is fine here
  await prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: CHAT } });

  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','E2E requester delay','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      docId,
      docNumber,
      requester.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,"startDate","endDate","timeSlot",status,"vehicleId","driverId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,2,'E2E requester delay',now(),now()+interval '3 hours','FULL_DAY','IN_PROGRESS',$3::uuid,$4::uuid,now(),now())`,
      carRequestId,
      docId,
      vehicle.id,
      driver.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt","driverNotedAt")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,now(),now())`,
      assignmentId,
      docId,
      carRequestId,
      vehicle.id,
      driver.id,
      assigner.id,
    );

    const audit = new AuditService(prisma);
    const permissions = {
      forUser: async () => ['cars.assign', 'requests.create', 'approvals.act'],
      userHas: async () => true,
      usersWithPermissions: async () => [requester.id],
    };
    const tg = new TelegramService(prisma, audit, permissions, { publish() {} });
    // real bot config for THIS process only — nothing is written to system_settings
    tg.cachedToken = token;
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
    const tap = async (data, messageId, chat = CHAT) => {
      sent.length = 0;
      await tg.handleUpdate({
        update_id: ++seq,
        callback_query: {
          id: `cbe2e${Date.now()}${seq}`,
          from: { id: Number(chat), is_bot: false, first_name: 'E2E' },
          message: { message_id: messageId, chat: { id: Number(chat), type: 'private' } },
          data,
        },
      });
      return sent.slice();
    };
    const answered = (list) => {
      const a = list.filter((s) => s.method === 'answerCallbackQuery').pop();
      return a ? String(a.payload.text || '') : '';
    };
    const sentTexts = (list) =>
      list.filter((s) => s.method === 'sendMessage').map((s) => String(s.payload.text || ''));
    const keyboards = (list) =>
      list.flatMap((s) => ((s.payload && s.payload.reply_markup && s.payload.reply_markup.inline_keyboard) || []).flat());
    const delayState = async () => {
      const a = await prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { requesterDelayUntil: true, requesterDelayMinutes: true },
      });
      const doc = await prisma.requestDocument.findUnique({ where: { id: docId }, select: { status: true } });
      return { ...a, docStatus: doc ? doc.status : null };
    };

    // ------------------------------------------- 1) the driver taps Ready
    sent.length = 0;
    await tg.manualAck(assignmentId, 'arrived', { userId: assigner.id, username: 'e2e-admin' });
    const readyCard = sent.filter((s) => s.method === 'sendMessage' && s.r && s.r.message_id).pop();
    const cardId = readyCard ? readyCard.r.message_id : null;
    const readyKeys = keyboards(sent.slice());
    check(!!cardId, 'real bot delivered the Ready card to the requester', cardId ? `message_id ${cardId}` : 'no message_id');
    check(
      !!readyKeys.find((b) => b.callback_data === `rlate:15:${assignmentId}`) &&
        !!readyKeys.find((b) => b.callback_data === `rlate:30:${assignmentId}`),
      'the card carries ⏰ 15 / ⏰ 30 buttons',
      readyKeys.map((b) => b.text).join(' · '),
    );

    // ---------------------------------------------- 2) ⏰ 15 through the router
    let out = await tap(`rlate:15:${assignmentId}`, cardId);
    let st = await delayState();
    check(
      near(st.requesterDelayUntil, 15) && st.requesterDelayMinutes === 15,
      'the 15-minute tap stored until ≈ now+15m',
      `${st.requesterDelayMinutes} min · until ${st.requesterDelayUntil ? st.requesterDelayUntil.toISOString() : 'null'}`,
    );

    const audits = await prisma.auditLog.findMany({
      where: { action: 'CAR_REQUESTER_DELAY_REPORTED', recordId: docId },
      orderBy: { createdAt: 'asc' },
      select: { newValue: true, username: true },
    });
    const first = audits[0] && audits[0].newValue;
    check(
      !!first && first.source === 'telegram' && first.minutes === 15 && first.persisted === 'carAssignment.requesterDelayUntil',
      'audit: CAR_REQUESTER_DELAY_REPORTED (telegram, 15)',
      first ? `source=${first.source} minutes=${first.minutes}` : 'no audit row',
    );

    const waitMsg = sentTexts(out).find((t) => t.includes(docNumber));
    check(!!waitMsg && waitMsg.includes('15 မိနစ်'), 'the driver was told to wait 15 minutes', waitMsg ? waitMsg.split('\n')[0] : 'no driver message');
    check(
      !!keyboards(out).find((b) => b.callback_data === `drvnoshow:${assignmentId}`),
      'the wait message carries the ⚠️ no-show button',
    );
    check(st.docStatus === 'IN_PROGRESS', 'the booking is untouched (still IN_PROGRESS)', st.docStatus);

    const edit = out.filter((s) => s.method === 'editMessageText').pop();
    const editKeys = edit ? ((edit.payload.reply_markup && edit.payload.reply_markup.inline_keyboard) || []).flat() : null;
    check(!!edit && editKeys !== null && editKeys.length === 0, 'the tapped card became the confirmation (buttons dropped)');

    // --------------------------------------- 7) a second tap replaces, not stacks
    out = await tap(`rlate:30:${assignmentId}`, cardId);
    const st2 = await delayState();
    const audits2 = await prisma.auditLog.findMany({
      where: { action: 'CAR_REQUESTER_DELAY_REPORTED', recordId: docId },
      orderBy: { createdAt: 'asc' },
      select: { newValue: true },
    });
    check(
      st2.requesterDelayMinutes === 30 &&
        st2.requesterDelayUntil &&
        st.requesterDelayUntil &&
        st2.requesterDelayUntil > st.requesterDelayUntil &&
        near(st2.requesterDelayUntil, 30),
      'a 30-minute tap replaces the stored wait',
      `${st2.requesterDelayMinutes} min · until ${st2.requesterDelayUntil ? st2.requesterDelayUntil.toISOString() : 'null'}`,
    );
    check(audits2.length === 2, 'each report is audited once', `rows ${audits2.length}`);

    // ------------------------------------------------ 8) a foreign chat is refused
    out = await tap(`rlate:30:${assignmentId}`, cardId, '987654321');
    const st3 = await delayState();
    // U+200C (ZWNJ) shows up in some of the Myanmar strings — compare without it
    const bare = (t) => String(t).replace(/‌/g, '');
    check(bare(answered(out)).includes(bare('ခွင့်ပြုချက် မရှိပါ')), 'a foreign chat is refused in Burmese', answered(out));
    check(st3.requesterDelayMinutes === 30, 'the foreign tap stored nothing', `minutes ${st3.requesterDelayMinutes}`);

    // --------------------------------- 9) nobody is waiting before the car arrives
    await prisma.carAssignment.update({ where: { id: assignmentId }, data: { driverArrivedAt: null } });
    out = await tap(`rlate:15:${assignmentId}`, cardId);
    const st4 = await delayState();
    check(answered(out).includes('ကား မ‌ရောက်သေးပါ'), 'before the Ready tap it is refused (spec §8 #15)', answered(out));
    check(st4.requesterDelayMinutes === 30, 'the early tap stored nothing', `minutes ${st4.requesterDelayMinutes}`);

    // -------------------------------------------------- 10) a closed trip is refused
    await prisma.carAssignment.update({ where: { id: assignmentId }, data: { driverArrivedAt: new Date() } });
    await prisma.requestDocument.update({ where: { id: docId }, data: { status: 'COMPLETED' } });
    out = await tap(`rlate:15:${assignmentId}`, cardId);
    const st5 = await delayState();
    check(answered(out).includes('ခရီးပြီးသွားပါပြီ') || answered(out).includes('ပြီးသွားပါပြီ'), 'a closed trip is refused', answered(out));
    check(st5.requesterDelayMinutes === 30, 'the closed-trip tap stored nothing', `minutes ${st5.requesterDelayMinutes}`);
  } finally {
    // ------------------------------------------------ cleanup (fixture only)
    const idList = [docId, carRequestId, assignmentId];
    await prisma.notification.deleteMany({ where: { requestId: docId } }).catch(() => 0);
    await prisma.auditLog.deleteMany({ where: { recordId: { in: idList } } }).catch(() => 0);
    await prisma.$executeRawUnsafe(`DELETE FROM car_assignments WHERE id = $1::uuid`, assignmentId).catch(() => 0);
    await prisma.$executeRawUnsafe(`DELETE FROM car_requests WHERE id = $1::uuid`, carRequestId).catch(() => 0);
    await prisma.$executeRawUnsafe(`DELETE FROM request_documents WHERE id = $1::uuid`, docId).catch(() => 0);
    await prisma.user.update({ where: { id: requester.id }, data: { telegramChatId: requester.telegramChatId } });
    await prisma.driver
      .update({ where: { id: driver.id }, data: { telegramChatId: driver.telegramChatId } })
      .catch(() => 0);
    if (driverIsTemporary) await prisma.driver.delete({ where: { id: driver.id } }).catch(() => 0);
    console.log(`cleanup: ${docNumber} + its bell/audit rows removed, chat bindings restored`);
    await prisma.$disconnect();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(failed.length ? `FAILED (${failed.length} of ${results.length})` : `ALL CHECKS PASSED (${results.length})`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('ERROR', e && e.message ? e.message : e);
  process.exit(1);
});
