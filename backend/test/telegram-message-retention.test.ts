/**
 * Plan §24.7 item 3 — Admin Telegram message retention:
 *  - informational/status mirrors (Delay, Ready to assign, Driver noted,
 *    Car ready, Returned, ...) are tracked with the 2h INFO TTL
 *  - digests (day-end, shift handover, weekly, ferry) use the 2–4h DIGEST TTL
 *  - action-required alerts (overdue, escalated, window ending, start passed,
 *    wait-cap/reminder, approval-needed, ...) are kept by default
 *  - only Administration recipients (cars.assign) are tracked; in-app
 *    notifications and audit logs are never touched
 *  - cleanup deletes due rows via Bot API deleteMessage, skips messages older
 *    than 48h, and retries FAILED rows on a later sweep
 *  - TTLs are configurable via Settings (telegram.message_retention)
 *
 * Mock Prisma + stubbed fetch, REAL TelegramService.
 * Run: cd backend && node -r ts-node/register/transpile-only test/telegram-message-retention.test.ts
 */
process.env.UPLOAD_PATH = require('os').tmpdir() + '/ams-msg-retention-' + process.pid;

const assert = require('assert');
const { TelegramService } = require('../src/telegram/telegram.service');
const { classifyNotificationType, normalizeMessageRetention, validateMessageRetention } = require('../src/telegram/message-retention');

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

const ADMIN = 'admin-1';
const RIDER = 'rider-1';
const ADMIN_CHAT = '9001';
const RIDER_CHAT = '9002';
const MIN = 60_000;

function build(opts: {
  retention?: { infoTtlMinutes?: number; digestTtlMinutes?: number; actionTtlMinutes?: number };
  failFirstDelete?: boolean;
  deleteDescription?: string;
} = {}) {
  const rows: any[] = [];
  const deleteCalls: any[] = [];
  const sendCalls: any[] = [];
  const settings: Record<string, string> = {
    'telegram.bot_token': 'TESTTOKEN',
    'telegram.enabled': 'true',
  };
  if (opts.retention) settings['telegram.message_retention'] = JSON.stringify(opts.retention);

  const prisma: any = {
    systemSetting: {
      findMany: async (args: any) => {
        const keys: string[] = args?.where?.key?.in ?? [];
        return Object.entries(settings)
          .filter(([k]) => keys.length === 0 || keys.includes(k))
          .map(([key, value]) => ({ key, value }));
      },
      findUnique: async (args: any) => {
        const key = args?.where?.key;
        return key && settings[key] !== undefined ? { key, value: settings[key] } : null;
      },
    },
    user: {
      findUnique: async (args: any) => ({
        telegramChatId: args?.where?.id === ADMIN ? ADMIN_CHAT : RIDER_CHAT,
      }),
    },
    telegramTrackedMessage: {
      upsert: async (args: any) => {
        const where = args.where.chatId_messageId;
        const idx = rows.findIndex((r) => r.chatId === where.chatId && r.messageId === where.messageId);
        if (idx >= 0) {
          rows[idx] = { ...rows[idx], ...args.update };
          return rows[idx];
        }
        const row = {
          id: `tm-${rows.length + 1}`,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...args.create,
        };
        rows.push(row);
        return row;
      },
      findMany: async (args: any) => {
        const now = args?.where?.deleteAfterAt?.lte;
        const or = args?.where?.OR ?? [];
        return rows
          .filter((r) => {
            if (!r.deleteAfterAt || !now) return false;
            if (new Date(r.deleteAfterAt).getTime() > new Date(now).getTime()) return false;
            return or.some((cond: any) => {
              if ('cleanupStatus' in cond && cond.cleanupStatus === null) return r.cleanupStatus == null;
              if (cond.cleanupStatus === 'FAILED') {
                return (
                  r.cleanupStatus === 'FAILED' &&
                  r.cleanupAttemptedAt &&
                  new Date(r.cleanupAttemptedAt).getTime() < new Date(cond.cleanupAttemptedAt.lt).getTime()
                );
              }
              return false;
            });
          })
          .sort((a, b) => new Date(a.deleteAfterAt).getTime() - new Date(b.deleteAfterAt).getTime())
          .slice(0, args?.take ?? 50)
          .map((r) => ({ ...r }));
      },
      update: async (args: any) => {
        const row = rows.find((r) => r.id === args.where.id);
        if (row) Object.assign(row, args.data);
        return row;
      },
    },
  };

  const permissions = {
    usersWithPermissions: async (codes: string[]) => (codes.includes('cars.assign') ? [ADMIN] : []),
  };
  const svc: any = new TelegramService(
    prisma,
    { log: async () => undefined },
    permissions,
    { publish: () => undefined },
  );
  svc.invalidateConfig();

  let nextMessageId = 500;
  let failFirstDelete = !!opts.failFirstDelete;
  const realFetch = global.fetch;
  global.fetch = (async (url: any, init: any) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (method === 'sendMessage') {
      sendCalls.push({ method, body });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: ++nextMessageId } }) };
    }
    if (method === 'deleteMessage') {
      deleteCalls.push(body);
      if (failFirstDelete) {
        failFirstDelete = false;
        return { ok: true, status: 200, json: async () => ({ ok: false, description: 'Too Many Requests: retry after 1' }) };
      }
      if (opts.deleteDescription) {
        return { ok: true, status: 200, json: async () => ({ ok: false, description: opts.deleteDescription }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: true }) };
  }) as any;

  return {
    svc,
    rows,
    sendCalls,
    deleteCalls,
    restore: () => {
      global.fetch = realFetch;
    },
  };
}

(async () => {
  await test('policy classification keeps action alerts separate from info/digests', async () => {
    for (const t of ['CAR_ETA_SET', 'APPROVED', 'CAR_DRIVER_NOTED', 'CAR_DRIVER_ARRIVED', 'CAR_DRIVER_RETURNED']) {
      assert.strictEqual(classifyNotificationType(t), 'INFO', `${t} should be INFO`);
    }
    for (const t of [
      'CAR_REQUESTER_OVERDUE', 'ESCALATED', 'WINDOW_ENDING', 'START_PASSED', 'ADMIN_UNASSIGNED',
      'REMINDER', 'TELEGRAM_JOIN_REQUESTED', 'CAR_WAITING_HANDOVER', 'CAR_WAITING_REPLACEMENT',
      'TELEGRAM_MIRROR_FAILURE', 'FERRY_START_STALLED',
    ]) {
      assert.strictEqual(classifyNotificationType(t), 'ACTION', `${t} should be ACTION (kept)`);
    }
    assert.strictEqual(classifyNotificationType('UNKNOWN_NEW_TYPE'), 'ACTION', 'unknown types stay kept');
    assert.strictEqual(classifyNotificationType('DAY_END_DIGEST'), 'DIGEST');
    assert.deepStrictEqual(normalizeMessageRetention(null), { infoTtlMinutes: 120, digestTtlMinutes: 180, actionTtlMinutes: 0 });
    assert.strictEqual(validateMessageRetention({ infoTtlMinutes: 120, digestTtlMinutes: 180, actionTtlMinutes: 0 }), null);
    assert.ok(validateMessageRetention({ infoTtlMinutes: 120, digestTtlMinutes: 300, actionTtlMinutes: 0 }), 'digest >4h is invalid');
    assert.ok(validateMessageRetention({ infoTtlMinutes: 120, digestTtlMinutes: 180, actionTtlMinutes: 30 }), 'action cap 1–59 min is invalid');
  });

  await test('Admin INFO mirror is tracked with the 2h deleteAfterAt', async () => {
    const h = build();
    try {
      const before = Date.now();
      await h.svc.mirrorToUser(ADMIN, '⏰ Delay reported', 'CAR-1 delayed', '/requests/1', 'CAR_ETA_SET');
      const after = Date.now();
      assert.strictEqual(h.rows.length, 1, 'admin informational mirror tracked');
      const row = h.rows[0];
      assert.strictEqual(row.chatId, ADMIN_CHAT);
      assert.strictEqual(row.category, 'INFO');
      assert.strictEqual(row.notificationType, 'CAR_ETA_SET');
      assert.strictEqual(row.ttlMinutes, 120);
      const due = new Date(row.deleteAfterAt).getTime();
      assert.ok(due >= before + 120 * MIN && due <= after + 120 * MIN, 'deleteAfterAt ≈ now + 2h');
      assert.strictEqual(row.cleanupStatus, null);
    } finally {
      h.restore();
    }
  });

  await test('action-required alert is ACTION with no deleteAfterAt and sweep leaves it alone', async () => {
    const h = build();
    try {
      await h.svc.mirrorToUser(ADMIN, '🚨 Escalated', 'needs action', '/requests/2', 'ESCALATED');
      await h.svc.mirrorToUser(ADMIN, '⏰ Window ending', 'needs action', '/requests/2', 'WINDOW_ENDING');
      assert.strictEqual(h.rows.length, 2);
      for (const row of h.rows) {
        assert.strictEqual(row.category, 'ACTION');
        assert.strictEqual(row.deleteAfterAt, null, 'action alerts have no TTL by default');
        assert.strictEqual(row.ttlMinutes, null);
      }
      const result = await h.svc.sweepMirrorMessageRetention(new Date(Date.now() + 3 * 3600_000));
      assert.strictEqual(result.deleted, 0);
      assert.strictEqual(h.deleteCalls.length, 0, 'no deleteMessage for action alerts');
      assert.ok(h.rows.every((r) => r.cleanupStatus == null));
    } finally {
      h.restore();
    }
  });

  await test('non-Admin (requester) mirror is not tracked', async () => {
    const h = build();
    try {
      await h.svc.mirrorToUser(RIDER, '⏰ Delay reported', 'body', '/requests/3', 'CAR_ETA_SET');
      assert.strictEqual(h.sendCalls.length, 1, 'mirror still sent');
      assert.strictEqual(h.rows.length, 0, 'requester message is outside Admin policy');
    } finally {
      h.restore();
    }
  });

  await test('Admin digest is tracked as DIGEST with the default 3h TTL', async () => {
    const h = build();
    try {
      const before = Date.now();
      const ok = await h.svc.sendRawDigest(ADMIN_CHAT, '📅 Day-end digest', 'DAY_END_DIGEST');
      const after = Date.now();
      assert.strictEqual(ok, true);
      assert.strictEqual(h.rows.length, 1);
      const row = h.rows[0];
      assert.strictEqual(row.category, 'DIGEST');
      assert.strictEqual(row.notificationType, 'DAY_END_DIGEST');
      assert.strictEqual(row.ttlMinutes, 180);
      const due = new Date(row.deleteAfterAt).getTime();
      assert.ok(due >= before + 180 * MIN && due <= after + 180 * MIN, 'deleteAfterAt ≈ now + 3h');
    } finally {
      h.restore();
    }
  });

  await test('sweep deletes due INFO message via deleteMessage and marks DELETED', async () => {
    const h = build();
    try {
      await h.svc.mirrorToUser(ADMIN, '🚗 Car is ready', 'body', '/requests/4', 'CAR_DRIVER_ARRIVED');
      assert.strictEqual(h.rows.length, 1);
      const row = h.rows[0];
      const dueAt = new Date(Date.now() + 2 * 3600_000 + MIN);
      const result = await h.svc.sweepMirrorMessageRetention(dueAt);
      assert.strictEqual(result.deleted, 1);
      assert.strictEqual(h.deleteCalls.length, 1);
      assert.deepStrictEqual(h.deleteCalls[0], { chat_id: ADMIN_CHAT, message_id: row.messageId });
      assert.strictEqual(row.cleanupStatus, 'DELETED');
      assert.ok(row.deletedAt, 'deletedAt recorded');
    } finally {
      h.restore();
    }
  });

  await test('sweep skips rows older than 48h without calling deleteMessage', async () => {
    const h = build();
    try {
      const now = Date.now();
      h.rows.push({
        id: 'old-1', chatId: ADMIN_CHAT, messageId: 999, userId: ADMIN, category: 'INFO',
        notificationType: 'CAR_ETA_SET', ttlMinutes: 120,
        deleteAfterAt: new Date(now - 47 * 3600_000), cleanupStatus: null,
        createdAt: new Date(now - 49 * 3600_000),
      });
      const result = await h.svc.sweepMirrorMessageRetention(new Date(now));
      assert.strictEqual(result.skipped, 1);
      assert.strictEqual(h.deleteCalls.length, 0);
      assert.strictEqual(h.rows[0].cleanupStatus, 'SKIPPED_AGE');
    } finally {
      h.restore();
    }
  });

  await test('failed delete is marked FAILED and retried on a later sweep', async () => {
    const h = build({ failFirstDelete: true });
    try {
      await h.svc.mirrorToUser(ADMIN, '⏰ Delay reported', 'body', '/requests/5', 'CAR_ETA_SET');
      const t1 = new Date(Date.now() + 2 * 3600_000 + MIN);
      const first = await h.svc.sweepMirrorMessageRetention(t1);
      assert.strictEqual(first.failed, 1);
      assert.strictEqual(h.rows[0].cleanupStatus, 'FAILED');
      assert.ok(/Too Many Requests/.test(h.rows[0].lastError || ''));

      const t2 = new Date(t1.getTime() + 11 * MIN);
      const second = await h.svc.sweepMirrorMessageRetention(t2);
      assert.strictEqual(second.deleted, 1);
      assert.strictEqual(h.deleteCalls.length, 2, 'delete retried');
      assert.strictEqual(h.rows[0].cleanupStatus, 'DELETED');
    } finally {
      h.restore();
    }
  });

  await test('TTLs are configurable per bucket (info/digest/action)', async () => {
    const h = build({ retention: { infoTtlMinutes: 45, digestTtlMinutes: 240, actionTtlMinutes: 1440 } });
    try {
      const before = Date.now();
      await h.svc.mirrorToUser(ADMIN, '⏰ Delay reported', 'body', '/requests/6', 'CAR_ETA_SET');
      await h.svc.mirrorToUser(ADMIN, '🚨 Escalated', 'body', '/requests/6', 'ESCALATED');
      await h.svc.sendRawDigest(ADMIN_CHAT, '📅 Shift handover digest', 'SHIFT_HANDOVER_DIGEST');
      const after = Date.now();
      const info = h.rows.find((r) => r.category === 'INFO');
      const action = h.rows.find((r) => r.category === 'ACTION');
      const digest = h.rows.find((r) => r.category === 'DIGEST');
      assert.ok(info && action && digest);
      const dueInfo = new Date(info.deleteAfterAt).getTime();
      const dueDigest = new Date(digest.deleteAfterAt).getTime();
      const dueAction = new Date(action.deleteAfterAt).getTime();
      assert.ok(dueInfo >= before + 45 * MIN && dueInfo <= after + 45 * MIN);
      assert.ok(dueDigest >= before + 240 * MIN && dueDigest <= after + 240 * MIN);
      assert.ok(dueAction >= before + 1440 * MIN && dueAction <= after + 1440 * MIN);
    } finally {
      h.restore();
    }
  });

  await test('Telegram-disabled sweep leaves due rows pending (no false FAILED)', async () => {
    const h = build();
    try {
      const now = Date.now();
      h.rows.push({
        id: 'due-1', chatId: ADMIN_CHAT, messageId: 777, userId: ADMIN, category: 'INFO',
        notificationType: 'CAR_ETA_SET', ttlMinutes: 120,
        deleteAfterAt: new Date(now - MIN), cleanupStatus: null,
        createdAt: new Date(now - 3 * 3600_000),
      });
      // disable the bot for this sweep
      h.svc.config = async () => ({ token: 'TESTTOKEN', enabled: false });
      const result = await h.svc.sweepMirrorMessageRetention(new Date(now));
      assert.strictEqual(result.checked, 0);
      assert.strictEqual(h.rows[0].cleanupStatus, null, 'row stays pending for the next sweep');
    } finally {
      h.restore();
    }
  });

  if (failures.length) {
    console.error(`\n${passed} passed, ${failures.length} failed`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`\n✓ all ${passed} tests passed`);
})();
