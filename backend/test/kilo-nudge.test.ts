/**
 * Kilo nudge — a driver who tapped Ready / Back at office but never sent the
 * dashboard photo + number leaves the trip not started (or not closed). After
 * 15 minutes the bot reminds him once, in his own chat.
 *
 * Mock Prisma + a stubbed Telegram sender, REAL TripRemindersService.nudgePendingKilo.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/kilo-nudge.test.ts
 */
const assert = require('assert');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ✓ ${name}`);
    })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { TripRemindersService } = require('../src/cars/trip-reminders.service');

const CHAT = '777';

function row(over: Record<string, unknown> = {}) {
  return {
    id: 'a-1',
    pendingOdoStage: 'READY',
    pendingOdoAt: new Date(Date.now() - 20 * 60_000),
    driver: { telegramChatId: CHAT },
    request: { docNumber: 'CAR-202612-0001', status: 'IN_PROGRESS' },
    ...over,
  };
}

function build(rows: any[], opts: { deliver?: boolean } = {}) {
  const queries: any[] = [];
  const sent: any[] = [];
  const attempts: any[] = [];
  const prisma: any = {
    carAssignment: {
      findMany: async (args: any) => {
        queries.push(args);
        return rows;
      },
    },
  };
  const telegram: any = {
    sendRaw: async (chatId: string, text: string) => {
      attempts.push({ chatId, text });
      if (opts.deliver === false) return false;
      sent.push({ chatId, text });
      return true;
    },
  };
  const svc: any = new TripRemindersService(prisma, {} as any, telegram, {} as any);
  return { svc, queries, sent, attempts };
}

async function main() {
  console.log('\nkilo nudge');

  await test('a capture waiting 15+ minutes sends ONE reminder to the driver', async () => {
    const h = build([row()]);
    const n = await h.svc.nudgePendingKilo();
    assert.strictEqual(n, 1);
    assert.strictEqual(h.sent.length, 1);
    assert.strictEqual(h.sent[0].chatId, CHAT, 'the driver’s own chat');
    assert.match(h.sent[0].text, /Ready/, 'it names the stage that is waiting');
    assert.match(h.sent[0].text, /ဓာတ်ပုံ/, 'it asks for the photo');
    assert.match(h.sent[0].text, /ဂဏန်း/, 'and the number');
    assert.match(h.sent[0].text, /မပိတ်ရသေးပါ|မစရသေးပါ/, 'it says the trip is not started/closed yet');
    assert.match(h.sent[0].text, /CAR-202612-0001/);
  });

  await test('the 15-minute threshold and the live-stage filter ride in the query', async () => {
    const h = build([]);
    await h.svc.nudgePendingKilo();
    const w = h.queries[0].where;
    const waited = Date.now() - new Date(w.pendingOdoAt.lte).getTime();
    assert.ok(waited >= 14.5 * 60_000 && waited <= 16 * 60_000, 'pendingOdoAt is cut at about 15 minutes');
    const oldest = Date.now() - new Date(w.pendingOdoAt.gte).getTime();
    assert.ok(oldest >= 23.5 * 3600_000 && oldest <= 24.5 * 3600_000, 'a day-old half-capture is not nudged');
    assert.strictEqual(w.releasedAt, null, 'a released trip is not nudged');
    assert.strictEqual(w.pendingOdoStage.not, null, 'only an armed capture');
    assert.deepStrictEqual(w.OR, [
      { pendingOdoStage: 'READY', driverArrivedAt: null },
      { pendingOdoStage: 'BACK', driverBackAtOfficeAt: null },
    ], 'only the stage the driver touched and that is still missing');
  });

  await test('the same capture is never nudged twice', async () => {
    const h = build([row()]);
    await h.svc.nudgePendingKilo();
    const second = await h.svc.nudgePendingKilo();
    assert.strictEqual(second, 0);
    assert.strictEqual(h.sent.length, 1);
  });

  await test('a new capture on the same trip is nudged again (new pendingOdoAt)', async () => {
    const rows = [row()];
    const h = build(rows);
    await h.svc.nudgePendingKilo();
    rows[0] = row({ pendingOdoStage: 'BACK', pendingOdoAt: new Date(Date.now() - 30 * 60_000) });
    const n = await h.svc.nudgePendingKilo();
    assert.strictEqual(n, 1, 'a different capture is a different reminder');
    assert.match(h.sent[1].text, /Back at Office/);
  });

  await test('a completed or cancelled request is not nudged', async () => {
    const h = build([
      row({ request: { docNumber: 'CAR-1', status: 'COMPLETED' } }),
      row({ id: 'a-2', request: { docNumber: 'CAR-2', status: 'CANCELLED' } }),
    ]);
    assert.strictEqual(await h.svc.nudgePendingKilo(), 0);
    assert.strictEqual(h.attempts.length, 0);
  });

  await test('a failed delivery is retried on the next sweep instead of being marked sent', async () => {
    const h = build([row()], { deliver: false });
    assert.strictEqual(await h.svc.nudgePendingKilo(), 0);
    h.svc.telegram = { sendRaw: async () => true };
    const h2 = h.svc as any;
    const second = await h2.nudgePendingKilo();
    assert.strictEqual(second, 1, 'the same capture still gets its reminder');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.error(` - ${f}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
