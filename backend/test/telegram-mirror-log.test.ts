/**
 * Telegram mirror success log — a delivered mirror must leave proof in the
 * log, not only the absence of a `Telegram sendMessage failed` warn.
 *
 * On 2026-12-10 a prod admin-edit notification could only be called
 * "delivered" because (a) the bell row existed and (b) no fail warn appeared.
 * mirrorToUser() now logs one info line per accepted sendMessage, with the
 * user, notification type, chat id and Telegram message_id:
 *
 *   telegram mirror sent user=<id> type=<type|- > chatId=<id> messageId=<id> title="..."
 *
 * Mock Prisma + stubbed fetch, REAL TelegramService.mirrorToUser / sendToChat
 * / call. No DB, no real Telegram.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-mirror-log.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-mirror-log-' + process.pid;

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
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
    });
}

const { TelegramService } = require('../src/telegram/telegram.service');

const USER = 'user-1';
const CHAT = '815361868';

function build(opts: { bound?: boolean; ok?: boolean; messageId?: number; fetchThrows?: boolean } = {}) {
  const prisma: any = {
    systemSetting: {
      findMany: async () => [
        { key: 'telegram.bot_token', value: 'test-token' },
        { key: 'telegram.enabled', value: 'true' },
      ],
      findUnique: async () => null,
    },
    user: {
      findUnique: async () => ({ telegramChatId: opts.bound === false ? null : CHAT }),
    },
  };
  const svc: any = new TelegramService(prisma, {} as any, {} as any, {} as any);
  svc.invalidateConfig();

  const logs: string[] = [];
  const warns: string[] = [];
  const origLog = svc.logger.log.bind(svc.logger);
  const origWarn = svc.logger.warn.bind(svc.logger);
  svc.logger.log = (msg: string) => {
    logs.push(String(msg));
    origLog(msg);
  };
  svc.logger.warn = (msg: string) => {
    warns.push(String(msg));
    origWarn(msg);
  };

  const realFetch = global.fetch;
  const sentPayloads: any[] = [];
  global.fetch = (async (_url: string, init: any) => {
    if (opts.fetchThrows) throw new Error('network down');
    sentPayloads.push(JSON.parse(String(init?.body ?? '{}')));
    return {
      ok: opts.ok !== false,
      status: opts.ok === false ? 400 : 200,
      json: async () =>
        opts.ok === false
          ? { ok: false, description: 'chat not found' }
          : { ok: true, result: { message_id: opts.messageId ?? 9001 } },
    };
  }) as any;

  return {
    svc,
    logs,
    warns,
    sentPayloads,
    mirrorLogs: () => logs.filter((l) => l.includes('telegram mirror sent')),
    restore: () => {
      global.fetch = realFetch;
    },
  };
}

async function main() {
  console.log('telegram mirror success log');

  await test('an accepted send logs user, type, chatId and messageId', async () => {
    const h = build({ messageId: 7428 });
    try {
      await h.svc.mirrorToUser(USER, 'Request CAR-202612-0029 updated by Administration', 'Destination: A → B', '/requests/r1', 'CAR_ADMIN_EDITED');
      const lines = h.mirrorLogs();
      assert.strictEqual(lines.length, 1, 'exactly one success line');
      assert.ok(lines[0].includes(`user=${USER}`), 'user in log');
      assert.ok(lines[0].includes('type=CAR_ADMIN_EDITED'), 'type in log');
      assert.ok(lines[0].includes(`chatId=${CHAT}`), 'chatId in log');
      assert.ok(lines[0].includes('messageId=7428'), 'Telegram message_id in log');
      assert.strictEqual(h.sentPayloads.length, 1);
      assert.strictEqual(h.sentPayloads[0].chat_id, CHAT);
      assert.ok(String(h.sentPayloads[0].text).includes('CAR-202612-0029'), 'title in the Telegram text');
    } finally {
      h.restore();
    }
  });

  await test('no type passed still logs (type=-), for direct mirrorToUser callers', async () => {
    const h = build({ messageId: 12 });
    try {
      await h.svc.mirrorToUser(USER, 'Car available — CAR-1');
      const lines = h.mirrorLogs();
      assert.strictEqual(lines.length, 1);
      assert.ok(lines[0].includes('type=-'), 'type falls back to -');
      assert.ok(lines[0].includes('messageId=12'));
    } finally {
      h.restore();
    }
  });

  await test('a rejected send logs NO success line (the fail warn still fires)', async () => {
    const h = build({ ok: false });
    try {
      await h.svc.mirrorToUser(USER, 'Title', undefined, undefined, 'CANCELLED');
      assert.strictEqual(h.mirrorLogs().length, 0, 'no false success proof');
      assert.ok(h.warns.some((w) => w.includes('sendMessage failed')), 'fail warn kept');
    } finally {
      h.restore();
    }
  });

  await test('a network throw logs NO success line', async () => {
    const h = build({ fetchThrows: true });
    try {
      await h.svc.mirrorToUser(USER, 'Title', undefined, undefined, 'CAR_ADMIN_EDITED');
      assert.strictEqual(h.mirrorLogs().length, 0);
      assert.ok(h.warns.some((w) => w.includes('sendMessage error')), 'error warn kept');
    } finally {
      h.restore();
    }
  });

  await test('an unbound user sends nothing but logs a skipped line with user and type', async () => {
    const h = build({ bound: false });
    try {
      await h.svc.mirrorToUser(USER, 'Title', undefined, undefined, 'CAR_ADMIN_EDITED');
      assert.strictEqual(h.sentPayloads.length, 0, 'no Telegram call without a chat id');
      assert.strictEqual(h.mirrorLogs().length, 0, 'no false success log');
      const skipped = h.logs.filter((l: string) => l.includes('telegram mirror skipped'));
      assert.strictEqual(skipped.length, 1, 'exactly one skipped line');
      assert.ok(skipped[0].includes(`user=${USER}`), 'user in skipped log');
      assert.ok(skipped[0].includes('type=CAR_ADMIN_EDITED'), 'type in skipped log');
      assert.ok(skipped[0].includes('reason=no-chat'), 'reason in skipped log');
    } finally {
      h.restore();
    }
  });

  await test('an unbound user without a type logs type=- in the skipped line', async () => {
    const h = build({ bound: false });
    try {
      await h.svc.mirrorToUser(USER, 'Title');
      const skipped = h.logs.filter((l: string) => l.includes('telegram mirror skipped'));
      assert.strictEqual(skipped.length, 1);
      assert.ok(skipped[0].includes('type=-'), 'type falls back to -');
      assert.ok(skipped[0].includes('reason=no-chat'));
    } finally {
      h.restore();
    }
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
