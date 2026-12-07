/**
 * Real-bot E2E for the Telegram /car form — runs INSIDE ams-test-backend-1
 * (see verify-tg-car-realbot.sh, which copies it in and passes the env).
 *
 * Why it is built this way: the testing stack has no bot token, so its poll loop
 * never starts; the production bot is the only live one. This script therefore
 * constructs the SAME compiled services the running backend uses (dist), points
 * them at the TEST database, and feeds updates straight into
 * TelegramService.handleUpdate — the real router — while the outgoing Bot API
 * calls go to the real bot, so the cards land in a real chat.
 *
 * It writes only to the database it is pointed at: it links one ACTIVE user to
 * TG_CHAT, creates one CAR-E2E request, and deletes both in `finally`. The token
 * is never printed.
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
 * Checks (the /car fixes that keep regressing):
 *   1. /car paints the chooser card, ↩️ paints the return card
 *   2. a typed "8/12 09:00" fills the FETCH time (Start), and the ETA is pushed
 *      after it instead of keeping an End < Start
 *   3. quick times label the card (ဒီနေ့) / (မနက်ဖြန်) and switch both ways
 *   4. the approval card carries ⭐ Special, and the +30 repaint after the
 *      two-tap confirm still shows it
 */
const APP_DIR = process.env.AMS_APP_DIR || '/app';
const DIST = process.env.AMS_DIST || `${APP_DIR}/dist`;
const resolveFrom = (id) => require(require.resolve(id, { paths: [APP_DIR, __dirname] }));

const crypto = require('crypto');
const { PrismaClient } = resolveFrom('@prisma/client');
const { TelegramService } = require(`${DIST}/telegram/telegram.service`);
const { TelegramCarActionsService } = require(`${DIST}/cars/telegram-car-actions.service`);

const CHAT = process.env.TG_CHAT;
if (!CHAT) {
  console.error('TG_CHAT is required (the chat that should receive the cards)');
  process.exit(2);
}
if (process.env.AMS_E2E_CONFIRM !== 'yes') {
  console.error(
    'Refusing to run: this links a user, creates a CAR-E2E request in the database it\n' +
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
const line = (text, re) => (text.match(re) || [])[0] || '';

(async () => {
  const token = process.env.TG_TOKEN || (await readToken());
  if (!token) {
    console.error('No bot token: pass TG_TOKEN or set system_settings.telegram.bot_token');
    process.exit(2);
  }
  console.log(`db ${dbName} · chat ${CHAT} · token ${token.length} chars (from ${process.env.TG_TOKEN ? 'env' : 'settings'})`);

  const user = await prisma.user.findFirst({
    where: { status: 'ACTIVE' },
    orderBy: { username: 'asc' },
    select: { id: true, username: true, telegramChatId: true },
  });
  if (!user) throw new Error('no ACTIVE user in this database');
  await prisma.user.update({ where: { id: user.id }, data: { telegramChatId: CHAT } });
  let docId = null;

  try {
    console.log(`test user ${user.username} bound to chat ${CHAT} for the run`);

    const audit = { log: async () => ({}) };
    const permissions = {
      forUser: async () => ['cars.assign', 'requests.create', 'approvals.act'],
      userHas: async () => true,
      usersWithPermissions: async () => [user.id],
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

    const workflow = {
      approverUserIds: async () => [user.id],
      submit: async () => ({}),
      approve: async () => ({}),
      reject: async () => ({}),
    };
    const cars = {
      slotEndClock: async () => undefined,
      // the shift itself is the unit tests' job; here it must land in the DB so
      // the repaint reads real rows
      adminShiftTime: async (id, data) => {
        await prisma.carRequest.update({
          where: { requestId: id },
          data: { startDate: new Date(data.startDate), endDate: new Date(data.endDate) },
        });
        return { success: true };
      },
    };
    const svc = new TelegramCarActionsService(prisma, audit, workflow, cars, tg, permissions);
    svc.wire();

    let uid = 0;
    let mid = 1;
    const textUpdate = (text) => ({
      update_id: ++uid,
      message: {
        message_id: mid++,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        chat: { id: Number(CHAT), type: 'private' },
        date: Math.floor(Date.now() / 1000),
        text,
      },
    });
    const cbUpdate = (data, messageId) => ({
      update_id: ++uid,
      callback_query: {
        id: `cbe2e${uid}`,
        from: { id: Number(CHAT), is_bot: false, first_name: 'E2E' },
        message: { message_id: messageId, chat: { id: Number(CHAT), type: 'private' } },
        data,
      },
    });
    const push = async (u) => {
      sent.length = 0;
      await tg.handleUpdate(u);
      return sent.slice();
    };
    const cardTexts = (list) =>
      list
        .filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText')
        .map((s) => String((s.payload && s.payload.text) || ''));
    const lastCard = (list) => {
      const c = cardTexts(list);
      return c.length ? c[c.length - 1] : '';
    };
    const msgIdOf = (list) => {
      const s = list.filter((x) => x.method === 'sendMessage' && x.r && x.r.message_id).pop();
      return s ? s.r.message_id : null;
    };

    // ---------------------------------------------------------------- 1) /car
    let out = await push(textUpdate('/car'));
    const cardMsg = msgIdOf(out);
    check(!!cardMsg, 'real bot delivered the /car chooser card', cardMsg ? `message_id ${cardMsg}` : 'no message_id');
    check(lastCard(out).includes('ဘယ်ဟာ လိုချင်လဲ'), 'chooser card rendered');

    // ------------------------------------------------------- 2) ↩️ return trip
    out = await push(cbUpdate('wfa:carback', cardMsg));
    check(lastCard(out).includes('ရုံးချုပ် ပြန်တောင်းခံမှု'), '↩️ ရုံးချုပ်ပြန် painted the return card');

    // ------------------------------------- 3) typed date ⇒ the FETCH time (Start)
    out = await push(textUpdate('8/12 09:00'));
    const c3 = lastCard(out);
    check(
      c3.includes('ကားလာခေါ်မယ့်အချိန်: 8/12 09:00'),
      'typed 8/12 09:00 filled the FETCH time (Start), not the ETA',
      line(c3, /ကားလာခေါ်မယ့်အချိန်:[^\n]*/),
    );
    check(
      c3.includes('(ETA): 8/12 11:00'),
      'the ETA was pushed after the new fetch time (no End < Start)',
      line(c3, /\(ETA\):[^\n]*/),
    );

    // --------------------------- 4) today quick time flips the label to (ဒီနေ့)
    const quickKb = out
      .flatMap((s) => (s.payload && s.payload.reply_markup && s.payload.reply_markup.inline_keyboard) || [])
      .flat()
      .map((b) => b && b.callback_data)
      .filter(Boolean);
    const todayBtn = quickKb.find((d) => /^wfa:carquick:today\|/.test(d));
    check(!!todayBtn, 'return card offers a today quick time', todayBtn || 'none offered (past 17:30)');
    if (todayBtn) {
      out = await push(cbUpdate(todayBtn, cardMsg));
      const cToday = lastCard(out);
      check(
        cToday.includes('(ဒီနေ့)') && !cToday.includes('(မနက်ဖြန်)'),
        'today quick time labels the card (ဒီနေ့)',
        line(cToday, /ကားလာခေါ်မယ့်အချိန်:[^\n]*/),
      );
    }

    // ------------------------------------ 5) tomorrow quick time ⇒ day label
    out = await push(cbUpdate('wfa:carquick:tomorrow|09:00', cardMsg));
    const c5 = lastCard(out);
    check(c5.includes('(မနက်ဖြန်)'), 'tomorrow quick time labels the card (မနက်ဖြန်)', line(c5, /ကားလာခေါ်မယ့်အချိန်:[^\n]*/));
    check(!c5.includes('(ဒီနေ့)'), 'and it no longer claims (ဒီနေ့)');

    // ------------------------------------------------- 6) close the form
    out = await push(textUpdate('/cancel'));
    check(lastCard(out).includes('ပယ်ဖျက်လိုက်ပါပြီ'), '/cancel closed the form');

    // ------------------------------- 7) approval card +30 keeps ⭐ Special
    docId = crypto.randomUUID();
    const docNo = `CAR-E2E-${Date.now().toString().slice(-6)}`;
    const start = new Date(Date.now() + 3 * 3600 * 1000);
    await prisma.requestDocument.create({
      data: {
        id: docId,
        docNumber: docNo,
        docType: 'CAR_REQUEST',
        title: 'Car to Head Office',
        description: 'E2E check — not a real request',
        status: 'PENDING_APPROVAL',
        requesterId: user.id,
        currentLevel: 1,
        totalLevels: 1,
        carRequest: {
          create: {
            destination: 'Head Office',
            startDate: start,
            endDate: new Date(start.getTime() + 2 * 3600 * 1000),
            timeSlot: 'CUSTOM_HOURS',
            passengers: 2,
            pickupLocation: 'Chan Yin',
            specialRequest: 'ပစ္စည်းသယ်မည် — E2E',
            status: 'PENDING_APPROVAL',
          },
        },
      },
    });

    sent.length = 0;
    await svc.offerApprovalButtons(docId);
    out = sent.slice();
    const apprMsg = msgIdOf(out);
    check(lastCard(out).includes('⭐ Special: ပစ္စည်းသယ်မည် — E2E'), 'approval card carries ⭐ Special');

    out = await push(cbUpdate(`wfa:ashift:${docId}:30`, apprMsg));
    check(
      out.some((s) => s.method === 'answerCallbackQuery' && String((s.payload && s.payload.text) || '').includes('ထပ်နှိပ်ပါ')),
      'first +30 tap only asks to confirm',
    );

    out = await push(cbUpdate(`wfa:ashift:${docId}:30`, apprMsg));
    const c7 = lastCard(out);
    check(c7.includes('+30 min'), 'second tap repainted the card with +30 min', line(c7, /📅[^\n]*/));
    check(c7.includes('⭐ Special: ပစ္စည်းသယ်မည် — E2E'), 'repainted approval card KEEPS ⭐ Special');
  } finally {
    if (docId) {
      await prisma.carRequest.deleteMany({ where: { requestId: docId } }).catch(() => {});
      await prisma.requestDocument.delete({ where: { id: docId } }).catch(() => {});
    }
    await prisma.user.update({ where: { id: user.id }, data: { telegramChatId: user.telegramChatId } }).catch(() => {});
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  }
})().catch(async (e) => {
  console.error('E2E ERROR:', e && e.message);
  try {
    await prisma.$disconnect();
  } catch {}
  process.exit(1);
});

/** Bot token from this database's Settings → Telegram row (never printed). */
async function readToken() {
  const row = await prisma.systemSetting.findUnique({ where: { key: 'telegram.bot_token' } }).catch(() => null);
  return row && row.value ? row.value : null;
}
