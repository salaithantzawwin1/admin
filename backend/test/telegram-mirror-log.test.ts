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
 * Skips log too, with the reason, so a mirror that never left the server is
 * distinguishable from one Telegram accepted:
 *
 *   telegram mirror skipped user=<id> type=<type|- > reason=no-chat title="..."
 *   telegram mirror skipped user=<id> type=<type|- > reason=no-token|disabled chatId=<id> title="..."
 *   telegram mirror skipped user=<id> type=<type|- > reason=rejected chatId=<id> title="..."
 *
 * `rejected` means Telegram answered ok:false (chat not found, the user
 * blocked the bot, ...); call() still warns with Telegram's own description.
 * `network-error` means fetch threw and Telegram never answered, so the two
 * are told apart in the log instead of both reading as a refusal.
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

function build(opts: {
  bound?: boolean;
  ok?: boolean;
  messageId?: number;
  fetchThrows?: boolean;
  token?: string | null;
  enabled?: boolean;
  concurrent?: { networkChat: string; delayMs?: number };
} = {}) {
  const prisma: any = {
    systemSetting: {
      findMany: async () => {
        const rows: Array<{ key: string; value: string }> = [];
        if (opts.token !== null) rows.push({ key: 'telegram.bot_token', value: opts.token ?? 'test-token' });
        rows.push({ key: 'telegram.enabled', value: String(opts.enabled ?? true) });
        return rows;
      },
      findUnique: async () => null,
    },
    user: {
      findUnique: async (args: any) => {
        if (opts.bound === false) return { telegramChatId: null };
        if (opts.concurrent) return { telegramChatId: String(args?.where?.id).replace('user-', 'chat-') };
        return { telegramChatId: CHAT };
      },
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
    // concurrent mode: decide per chat id, and delay the NETWORK failure so
    // it lands after a concurrent refusal has already been sent/answered
    if (opts.concurrent) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      sentPayloads.push(body);
      const chat = String(body.chat_id);
      if (chat === opts.concurrent.networkChat) {
        await new Promise((r) => setTimeout(r, opts.concurrent.delayMs ?? 30));
        throw new Error('network down');
      }
      return {
        ok: false,
        status: 400,
        json: async () => ({ ok: false, description: 'chat not found' }),
      };
    }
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
    skippedLogs: () => logs.filter((l) => l.includes('telegram mirror skipped')),
    restore: () => {
      global.fetch = realFetch;
    },
  };
}

// Every direct mirrorToUser caller must pass a type label, so the sent/skipped
// log lines stay useful (no `type=-` holes). NotificationsService already
// passes its NotificationType; this guard covers the direct call sites.
function sourceGuard() {
  const fs = require('fs');
  const path = require('path');
  const srcRoot = path.join(__dirname, '..', 'src');
  const files: string[] = [];
  (function walk(dir: string) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts')) files.push(p);
    }
  })(srcRoot);
  const missing: string[] = [];
  // scan for call sites directly (a regex stops at the first ')' — often one
  // inside a template literal `${...}`, which would truncate the arguments)
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    let at = 0;
    while (true) {
      const idx = text.indexOf('mirrorToUser(', at);
      if (idx < 0) break;
      at = idx + 'mirrorToUser('.length;
      // the definition itself (`async mirrorToUser(`) is not a call site
      const before = text.slice(Math.max(0, idx - 12), idx);
      if (/async\s*$/.test(before)) continue;
      // capture the balanced argument list, honouring strings and templates
      let depth = 1;
      let inStr: string | null = null;
      const tmplDepths: number[] = [];
      let commas = 0;
      let end = -1;
      for (let i = at; i < text.length; i++) {
        const ch = text[i];
        if (inStr === '`') {
          if (ch === '\\') i++;
          else if (ch === '`') inStr = null;
          else if (ch === '$' && text[i + 1] === '{') {
            tmplDepths.push(depth);
            depth++;
            inStr = null;
            i++;
          }
          continue;
        }
        if (inStr) {
          if (ch === '\\') i++;
          else if (ch === inStr) inStr = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') inStr = ch;
        else if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']') {
          depth--;
          if (depth === 0) { end = i; break; }
        } else if (ch === '}') {
          depth--;
          if (tmplDepths.length && depth === tmplDepths[tmplDepths.length - 1]) {
            tmplDepths.pop();
            inStr = '`';
          }
        } else if (ch === ',' && depth === 1) commas++;
      }
      if (end < 0) continue;
      at = end + 1;
      if (commas < 4) {
        const args = text.slice(idx + 'mirrorToUser('.length, end);
        const rel = path.relative(srcRoot, file);
        missing.push(`${rel}: ${args.replace(/\s+/g, ' ').slice(0, 80)}`);
      }
    }
  }
  return missing;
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

  await test('a rejected send logs NO success line but a skipped line with reason=rejected (fail warn still fires)', async () => {
    const h = build({ ok: false });
    try {
      await h.svc.mirrorToUser(USER, 'Title', undefined, undefined, 'CANCELLED');
      assert.strictEqual(h.mirrorLogs().length, 0, 'no false success proof');
      assert.ok(h.warns.some((w) => w.includes('sendMessage failed')), 'fail warn kept');
      const skipped = h.skippedLogs();
      assert.strictEqual(skipped.length, 1, 'exactly one rejected line');
      assert.ok(skipped[0].includes(`user=${USER}`), 'user in rejected log');
      assert.ok(skipped[0].includes('type=CANCELLED'), 'type in rejected log');
      assert.ok(skipped[0].includes('reason=rejected'), 'reason in rejected log');
      assert.ok(skipped[0].includes(`chatId=${CHAT}`), 'chatId in rejected log');
      assert.ok(skipped[0].includes('title="Title"'), 'title in rejected log');
    } finally {
      h.restore();
    }
  });

  await test('a network throw logs NO success line but a skipped line with reason=network-error (error warn kept)', async () => {
    const h = build({ fetchThrows: true });
    try {
      await h.svc.mirrorToUser(USER, 'Title', undefined, undefined, 'CAR_ADMIN_EDITED');
      assert.strictEqual(h.mirrorLogs().length, 0);
      assert.ok(h.warns.some((w) => w.includes('sendMessage error')), 'error warn kept');
      const skipped = h.skippedLogs();
      assert.strictEqual(skipped.length, 1, 'exactly one network-error line');
      assert.ok(skipped[0].includes(`user=${USER}`), 'user in network-error log');
      assert.ok(skipped[0].includes('type=CAR_ADMIN_EDITED'), 'type in network-error log');
      assert.ok(skipped[0].includes('reason=network-error'), 'reason=network-error, not rejected');
      assert.ok(skipped[0].includes(`chatId=${CHAT}`), 'chatId in network-error log');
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

  await test('disabled Telegram logs a skipped line with reason=disabled and sends nothing', async () => {
    const h = build({ enabled: false });
    try {
      await h.svc.mirrorToUser(USER, 'Title', undefined, undefined, 'CAR_ADMIN_EDITED');
      assert.strictEqual(h.sentPayloads.length, 0, 'no Telegram call while disabled');
      assert.strictEqual(h.mirrorLogs().length, 0, 'no false success log');
      const skipped = h.skippedLogs();
      assert.strictEqual(skipped.length, 1, 'exactly one skipped line');
      assert.ok(skipped[0].includes(`user=${USER}`), 'user in skipped log');
      assert.ok(skipped[0].includes('type=CAR_ADMIN_EDITED'), 'type in skipped log');
      assert.ok(skipped[0].includes('reason=disabled'), 'reason in skipped log');
      assert.ok(skipped[0].includes(`chatId=${CHAT}`), 'chatId in skipped log');
    } finally {
      h.restore();
    }
  });

  await test('a missing bot token logs a skipped line with reason=no-token', async () => {
    const h = build({ token: null });
    try {
      await h.svc.mirrorToUser(USER, 'Title', undefined, undefined, 'TRIP_COMPLETED');
      assert.strictEqual(h.sentPayloads.length, 0, 'no Telegram call without a token');
      assert.strictEqual(h.mirrorLogs().length, 0);
      const skipped = h.skippedLogs();
      assert.strictEqual(skipped.length, 1);
      assert.ok(skipped[0].includes('reason=no-token'), 'reason in skipped log');
      assert.ok(skipped[0].includes('type=TRIP_COMPLETED'));
    } finally {
      h.restore();
    }
  });

  await test('no token while disabled reports reason=no-token (token checked first)', async () => {
    const h = build({ token: null, enabled: false });
    try {
      await h.svc.mirrorToUser(USER, 'Title');
      const skipped = h.skippedLogs();
      assert.strictEqual(skipped.length, 1);
      assert.ok(skipped[0].includes('reason=no-token'));
      assert.ok(skipped[0].includes('type=-'), 'type falls back to -');
    } finally {
      h.restore();
    }
  });

  await test('concurrent mirrors keep their own outcome: one rejected, one network-error, in both orders', async () => {
    const lineFor = (lines: string[], user: string) => lines.find((l) => l.includes(`user=${user}`));
    for (const order of ['net-first', 'rej-first'] as const) {
      const h = build({ concurrent: { networkChat: 'chat-net', delayMs: 30 } });
      try {
        const net = h.svc.mirrorToUser('user-net', 'NetTitle', undefined, undefined, 'TRIP_COMPLETED');
        const rej = h.svc.mirrorToUser('user-rej', 'RejTitle', undefined, undefined, 'CANCELLED');
        await Promise.all(order === 'net-first' ? [net, rej] : [rej, net]);
        assert.strictEqual(h.mirrorLogs().length, 0, `${order}: no success line`);
        const skipped = h.skippedLogs();
        assert.strictEqual(skipped.length, 2, `${order}: exactly two skipped lines`);
        const netLine = lineFor(skipped, 'user-net');
        const rejLine = lineFor(skipped, 'user-rej');
        assert.ok(netLine, `${order}: network mirror logged`);
        assert.ok(rejLine, `${order}: rejected mirror logged`);
        assert.ok(netLine.includes('reason=network-error'), `${order}: network mirror is network-error`);
        assert.ok(netLine.includes('type=TRIP_COMPLETED'), `${order}: network type kept`);
        assert.ok(rejLine.includes('reason=rejected'), `${order}: refused mirror stays rejected (no cross-talk)`);
        assert.ok(rejLine.includes('type=CANCELLED'), `${order}: rejected type kept`);
      } finally {
        h.restore();
      }
    }
  });

  await test('every direct mirrorToUser caller passes a type label (no type=- holes)', async () => {
    const missing = sourceGuard();
    assert.deepStrictEqual(missing, [], 'direct callers without a type argument');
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
