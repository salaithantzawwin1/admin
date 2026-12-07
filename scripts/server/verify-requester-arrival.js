/**
 * Offline E2E for the driver's "✅ Requester ရောက်ပြီ" stamp (spec §12).
 *
 * Runs INSIDE ams-test-backend-1 against the TEST database and the compiled
 * testing build, and feeds updates straight into TelegramService.handleUpdate —
 * the real router. Unlike verify-tg-delay-realbot.js this one does NOT talk to
 * Telegram at all: `tg.call` is stubbed, so no card leaves the box, no bot token
 * is needed and nobody's phone rings. Everything that matters (the router, the
 * guards, the column write, the audit, the bell, the repainted keyboard) is the
 * production code path.
 *
 * Checks:
 *   1. no ⏰ ask → the driver card has NO ✅ button, and a stale reqin tap is refused
 *   2. requester taps ⏰ 15 → the driver card is repainted WITH the ✅ button
 *   3. driver taps ✅ → requesterArrivedAt stored, audit row, admin bell, ✅ label
 *   4. second tap → "မှတ်တမ်းတင်ပြီးသား", stamp unchanged
 *   5. foreign chat → "ခွင့်ပြုချက် မ‌ရှိပါ", nothing written
 *   6. closed trip → "ခရီးစဉ် ပြီးသွားပါပြီ", nothing written
 *
 * Exit: 0 all checks passed, 1 a check failed / error.
 *
 * Env: AMS_APP_DIR (default /app), AMS_E2E_CONFIRM=yes (it writes rows).
 */
const APP_DIR = process.env.AMS_APP_DIR || '/app';
const resolveFrom = (id) => require(require.resolve(id, { paths: [APP_DIR, __dirname] }));

const crypto = require('crypto');
const { PrismaClient } = resolveFrom('@prisma/client');
const { TelegramService } = require(`${APP_DIR}/dist/telegram/telegram.service`);
const { AuditService } = require(`${APP_DIR}/dist/audit/audit.service`);

if (process.env.AMS_E2E_CONFIRM !== 'yes') {
  console.error('Refusing to run: this creates and deletes a CAR-E2E trip. Re-run with AMS_E2E_CONFIRM=yes.');
  process.exit(2);
}

const REQ_CHAT = '900001';
const DRV_CHAT = '900002';
const prisma = new PrismaClient();
const results = [];
const check = (ok, label, extra) => {
  results.push({ ok, label });
  console.log(`${ok ? '✓' : '✗'} ${label}${extra !== undefined ? ` — ${extra}` : ''}`);
};

(async () => {
  const requester = await prisma.user.findFirst({
    where: { status: 'ACTIVE', username: 'employee1' },
    select: { id: true, username: true, fullName: true, telegramChatId: true },
  });
  if (!requester) throw new Error('no ACTIVE employee1 in this database');
  const driver =
    (await prisma.driver.findFirst({ orderBy: { createdAt: 'asc' }, select: { id: true, name: true, telegramChatId: true } })) ||
    (await prisma.driver.create({ data: { name: 'E2E arrival driver' }, select: { id: true, name: true, telegramChatId: true } }));
  const vehicle = await prisma.vehicle.findFirst({ select: { id: true } });
  if (!vehicle) throw new Error('no vehicle in this database');
  const assigner = (await prisma.user.findFirst({ where: { username: 'sysadmin' }, select: { id: true } })) || requester;

  const tag = Math.random().toString(16).slice(2, 6).toUpperCase();
  const docNumber = `CAR-E2E-ARR-${tag}`;
  const docId = crypto.randomUUID();
  const carRequestId = crypto.randomUUID();
  const assignmentId = crypto.randomUUID();

  const cleanup = async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM notifications WHERE "requestId" = $1::uuid`, docId).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM audit_logs WHERE "recordId" = $1::uuid`, docId).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM car_assignments WHERE id = $1::uuid`, assignmentId).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM car_requests WHERE "requestId" = $1::uuid`, docId).catch(() => {});
    await prisma.$executeRawUnsafe(`DELETE FROM request_documents WHERE id = $1::uuid`, docId).catch(() => {});
    await prisma.user.update({ where: { id: requester.id }, data: { telegramChatId: requester.telegramChatId } }).catch(() => {});
    await prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: driver.telegramChatId } }).catch(() => {});
  };

  await prisma.user.update({ where: { id: requester.id }, data: { telegramChatId: REQ_CHAT } });
  await prisma.driver.update({ where: { id: driver.id }, data: { telegramChatId: DRV_CHAT } });

  try {
    await prisma.$executeRawUnsafe(
      `INSERT INTO request_documents (id,"docNumber","docType",title,status,"requesterId","currentLevel","totalLevels",escalated,"createdAt","updatedAt")
       VALUES ($1::uuid,$2,'CAR_REQUEST','E2E requester arrival','IN_PROGRESS',$3::uuid,0,0,false,now(),now())`,
      docId,
      docNumber,
      requester.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_requests (id,"requestId",passengers,destination,"startDate","endDate","timeSlot",status,"vehicleId","driverId","createdAt","updatedAt")
       VALUES ($1::uuid,$2::uuid,1,'E2E requester arrival',now(),now()+interval '3 hours','FULL_DAY','IN_PROGRESS',$3::uuid,$4::uuid,now(),now())`,
      carRequestId,
      docId,
      vehicle.id,
      driver.id,
    );
    // the trip is already at the Ready stage: a requester delay only exists
    // once the car is there (applyRequesterDelay refuses otherwise)
    await prisma.$executeRawUnsafe(
      `INSERT INTO car_assignments (id,"requestId","carRequestId","vehicleId","driverId","assignedById","assignedAt","driverNotedAt","driverArrivedAt","telegramMessageId")
       VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::uuid,now(),now(),now(),'7000')`,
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
    tg.cachedToken = 'e2e-offline-token';
    tg.cachedEnabled = true;
    tg.lastConfigCheck = Date.now() + 1e12;

    let nextId = 8000;
    const sent = [];
    tg.call = async (method, payload) => {
      sent.push({ method, payload });
      if (method === 'sendMessage' || method === 'editMessageText') return { message_id: ++nextId };
      return { ok: true };
    };

    let seq = 0;
    const tap = async (data, chat = DRV_CHAT, messageId = 7000) => {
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
    const keysOf = (list) =>
      list.flatMap((s) => ((s.payload && s.payload.reply_markup && s.payload.reply_markup.inline_keyboard) || []).flat());
    const state = async () =>
      prisma.carAssignment.findUnique({
        where: { id: assignmentId },
        select: { requesterDelayUntil: true, requesterDelayMinutes: true, requesterArrivedAt: true },
      });

    // ------------------------------------------------- 1) no ask, no button
    sent.length = 0;
    await tg.sendAssignment(assignmentId);
    const beforeKeys = keysOf(sent.slice());
    check(!beforeKeys.some((k) => String(k.callback_data || '').startsWith('reqin:')), '1a no ⏰ ask → driver card has no ✅ button');
    check(!beforeKeys.some((k) => /Requester ရောက်ပြီ/.test(String(k.text || ''))), '1b no ⏰ ask → no ✅ label either');

    const staleTap = await tap(`reqin:${assignmentId}`);
    check(/စောင့်ခိုင်းမှု/.test(answered(staleTap)), '1c stale reqin tap refused', answered(staleTap));
    check((await state()).requesterArrivedAt === null, '1d stale tap wrote nothing');

    // ----------------------------- 2) requester ⏰ 15 → the card gains ✅
    const delayTap = await tap(`rlate:15:${assignmentId}`, REQ_CHAT);
    const afterDelay = await state();
    check(!!afterDelay.requesterDelayUntil, '2a ⏰ 15 stored the ask', afterDelay.requesterDelayMinutes);
    const repainted = keysOf(delayTap);
    check(
      repainted.some((k) => String(k.callback_data || '') === `reqin:${assignmentId}`),
      '2b driver card repainted with the ✅ button',
      answered(delayTap),
    );

    // ---------------------------------- 3) driver taps ✅ → stamp + bell
    const arrivedTap = await tap(`reqin:${assignmentId}`, DRV_CHAT);
    const afterArrive = await state();
    check(!!afterArrive.requesterArrivedAt, '3a requesterArrivedAt stamped', afterArrive.requesterArrivedAt);
    const arrivedKeys = keysOf(arrivedTap);
    const label = arrivedKeys.map((k) => String(k.text || '')).find((t) => /Requester ရောက်ပြီ/.test(t));
    check(!!label && !arrivedKeys.some((k) => String(k.callback_data || '').startsWith('reqin:')), '3b card shows the ✅ label (button gone)', label);
    check(/မှတ်တမ်းတင်ပြီး/.test(answered(arrivedTap)), '3c answered in Burmese', answered(arrivedTap));

    const auditRow = await prisma.auditLog.findFirst({
      where: { action: 'CAR_REQUESTER_ARRIVED', recordId: docId },
      orderBy: { createdAt: 'desc' },
      select: { newValue: true, username: true },
    });
    const nv = (auditRow && auditRow.newValue) || {};
    check(!!auditRow && typeof nv.lateMin === 'number' && nv.minutes === 15, '3d audit CAR_REQUESTER_ARRIVED with lateMin', JSON.stringify({ lateMin: nv.lateMin, minutes: nv.minutes, source: nv.source }));

    const bell = await prisma.notification.findFirst({
      where: { requestId: docId, type: 'CAR_REQUESTER_ARRIVED' },
      select: { title: true, userId: true },
    });
    check(!!bell && /Requester ရောက်ပြီ/.test(bell.title), '3e admin bell rang once', bell && bell.title);
    const bellCount = await prisma.notification.count({ where: { requestId: docId, type: 'CAR_REQUESTER_ARRIVED' } });
    check(bellCount === 1, '3f one bell entry, no duplicate', bellCount);

    // ---------------------------------------------- 4) second tap is a no-op
    const again = await tap(`reqin:${assignmentId}`, DRV_CHAT);
    const afterAgain = await state();
    check(/မှတ်တမ်းတင်ပြီးသား/.test(answered(again)), '4a second tap answered "already recorded"', answered(again));
    check(String(afterAgain.requesterArrivedAt) === String(afterArrive.requesterArrivedAt), '4b stamp unchanged');
    check((await prisma.notification.count({ where: { requestId: docId, type: 'CAR_REQUESTER_ARRIVED' } })) === 1, '4c no second bell');

    // ------------------------------------------------- 5) foreign chat refused
    await prisma.carAssignment.update({ where: { id: assignmentId }, data: { requesterArrivedAt: null } });
    const foreign = await tap(`reqin:${assignmentId}`, REQ_CHAT);
    check(/ခွင့်ပြုချက်/.test(answered(foreign)), '5a foreign chat refused', answered(foreign));
    check((await state()).requesterArrivedAt === null, '5b foreign tap wrote nothing');

    // ------------------------------------------------- 6) closed trip refused
    await prisma.$executeRawUnsafe(
      `UPDATE car_assignments SET "driverBackAtOfficeAt" = now(), "releasedAt" = now() WHERE id = $1::uuid`,
      assignmentId,
    );
    const closed = await tap(`reqin:${assignmentId}`, DRV_CHAT);
    check(/ပြီးသွားပါပြီ/.test(answered(closed)), '6a closed trip refused', answered(closed));
    check((await state()).requesterArrivedAt === null, '6b closed trip wrote nothing');

    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed}/${results.length} checks passed`);
    await cleanup();
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  } catch (e) {
    console.error('E2E error:', e && e.message ? e.message : e);
    await cleanup();
    await prisma.$disconnect();
    process.exit(1);
  }
})();
