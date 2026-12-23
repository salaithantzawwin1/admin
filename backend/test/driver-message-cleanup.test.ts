/**
 * Plan §16.8 — cleanup fallback when Telegram refuses deleteMessage (>48h).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/driver-message-cleanup.test.ts
 */
require('reflect-metadata');
const assert = require('assert');
const {
  cleanupDriverMessage,
  cleanupDriverMessages,
  ARCHIVED_DRIVER_MESSAGE_TEXT,
} = require('../src/telegram/driver-message-cleanup');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log('  ok ' + name);
    })
    .catch((e: unknown) => {
      failures.push(name + ': ' + (e instanceof Error ? e.message : String(e)));
      console.error('  FAIL ' + name + '\n    ' + (e instanceof Error ? e.stack : e));
    });
}

type Call = { method: string; payload: Record<string, unknown> };
function fakeApi(handler: (method: string, payload: Record<string, unknown>) => any) {
  const calls: Call[] = [];
  const api = async (method: string, payload: Record<string, unknown>) => {
    calls.push({ method, payload });
    return handler(method, payload);
  };
  return { api, calls };
}

async function main() {
  await test('fresh bot message → deleteMessage succeeds → DELETED', async () => {
    const { api, calls } = fakeApi(() => ({ ok: true, result: true }));
    const out = await cleanupDriverMessage(api, '1501', 380, 'BOT');
    assert.strictEqual(out.status, 'DELETED');
    assert.strictEqual(out.retryable, false);
    assert.deepStrictEqual(calls.map((c) => c.method), ['deleteMessage']);
    assert.strictEqual(calls[0].payload.chat_id, '1501');
    assert.strictEqual(calls[0].payload.message_id, 380);
  });

  await test('fresh driver user message → deleteMessage succeeds → DELETED', async () => {
    const { api, calls } = fakeApi(() => ({ ok: true, result: true }));
    const out = await cleanupDriverMessage(api, '1501', 383, 'USER');
    assert.strictEqual(out.status, 'DELETED');
    assert.deepStrictEqual(calls.map((c) => c.method), ['deleteMessage']);
  });

  await test('old bot message (>48h) → delete refused → editMessageText archive + strip buttons → ARCHIVED', async () => {
    const { api, calls } = fakeApi((method) => {
      if (method === 'deleteMessage') {
        return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
      }
      if (method === 'editMessageText') return { ok: true, result: { message_id: 44 } };
      throw new Error('unexpected ' + method);
    });
    const out = await cleanupDriverMessage(api, '1501', 44, 'BOT');
    assert.strictEqual(out.status, 'ARCHIVED');
    assert.strictEqual(out.archivedVia, 'editMessageText');
    assert.strictEqual(out.retryable, false);
    assert.deepStrictEqual(calls.map((c) => c.method), ['deleteMessage', 'editMessageText']);
    const edit = calls[1].payload;
    assert.strictEqual(edit.chat_id, '1501');
    assert.strictEqual(edit.message_id, 44);
    assert.strictEqual(edit.text, ARCHIVED_DRIVER_MESSAGE_TEXT);
    assert.deepStrictEqual(edit.reply_markup, { inline_keyboard: [] });
  });

  await test('old bot photo card → text edit fails with no-text → editMessageCaption archive → ARCHIVED', async () => {
    const { api, calls } = fakeApi((method) => {
      if (method === 'deleteMessage') {
        return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
      }
      if (method === 'editMessageText') {
        return { ok: false, description: 'Bad Request: there is no text in the message to edit' };
      }
      if (method === 'editMessageCaption') return { ok: true, result: true };
      throw new Error('unexpected ' + method);
    });
    const out = await cleanupDriverMessage(api, '1501', 381, 'BOT');
    assert.strictEqual(out.status, 'ARCHIVED');
    assert.strictEqual(out.archivedVia, 'editMessageCaption');
    assert.deepStrictEqual(calls.map((c) => c.method), ['deleteMessage', 'editMessageText', 'editMessageCaption']);
    assert.strictEqual(calls[2].payload.caption, ARCHIVED_DRIVER_MESSAGE_TEXT);
  });

  await test('old bot message already showing archive marker → "message is not modified" counts as ARCHIVED', async () => {
    const { api, calls } = fakeApi((method) => {
      if (method === 'deleteMessage') {
        return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
      }
      if (method === 'editMessageText') {
        return { ok: false, description: 'Bad Request: message is not modified: specified new message content is the same' };
      }
      throw new Error('unexpected ' + method);
    });
    const out = await cleanupDriverMessage(api, '1501', 44, 'BOT');
    assert.strictEqual(out.status, 'ARCHIVED');
    assert.deepStrictEqual(calls.map((c) => c.method), ['deleteMessage', 'editMessageText']);
  });

  await test('old USER message (>48h) → delete refused → SKIPPED_AGE, no edit attempt, not retryable', async () => {
    const { api, calls } = fakeApi((method) => {
      assert.strictEqual(method, 'deleteMessage');
      return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
    });
    const out = await cleanupDriverMessage(api, '1501', 351, 'USER');
    assert.strictEqual(out.status, 'SKIPPED_AGE');
    assert.strictEqual(out.retryable, false);
    assert.ok(out.error && out.error.includes("can't be deleted"));
    assert.deepStrictEqual(calls.map((c) => c.method), ['deleteMessage']);
  });

  await test('old bot message where both edits fail → SKIPPED_AGE, not retryable', async () => {
    const { api } = fakeApi((method) => {
      if (method === 'deleteMessage') {
        return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
      }
      return { ok: false, description: 'Bad Request: message to edit not found' };
    });
    const out = await cleanupDriverMessage(api, '1501', 44, 'BOT');
    assert.strictEqual(out.status, 'SKIPPED_AGE');
    assert.strictEqual(out.retryable, false);
  });

  await test('already-deleted message → deleteMessage returns not found → NOT_FOUND', async () => {
    const { api, calls } = fakeApi(() => ({
      ok: false,
      description: 'Bad Request: message to delete not found',
    }));
    const out = await cleanupDriverMessage(api, '1501', 999, 'BOT');
    assert.strictEqual(out.status, 'NOT_FOUND');
    assert.strictEqual(out.retryable, false);
    assert.deepStrictEqual(calls.map((c) => c.method), ['deleteMessage']);
  });

  await test('transient network failure → retryable FAILED, batch retries up to maxAttempts then stops', async () => {
    const { api, calls } = fakeApi(() => ({ ok: false, networkError: true, description: 'fetch failed' }));
    const outs = await cleanupDriverMessages(api, '1501', [{ messageId: 380, kind: 'BOT' }], {
      maxAttempts: 3,
      retryDelayMs: 0,
    });
    assert.strictEqual(outs.length, 1);
    assert.strictEqual(outs[0].status, 'FAILED');
    assert.strictEqual(outs[0].retryable, true);
    assert.strictEqual(calls.length, 3);
  });

  await test('batch: fresh bot/user deleted, old user skipped, old bot archived, capture never throws', async () => {
    const calls: string[] = [];
    const api = async (method: string, payload: Record<string, unknown>) => {
      calls.push(method + ':' + payload.message_id);
      const id = Number(payload.message_id);
      if (method === 'deleteMessage') {
        if (id === 380 || id === 383) return { ok: true, result: true };
        return { ok: false, description: "Bad Request: message can't be deleted for everyone" };
      }
      if (method === 'editMessageText') return { ok: true, result: true };
      return { ok: true, result: true };
    };
    const outs = await cleanupDriverMessages(
      api,
      '1501',
      [
        { messageId: 380, kind: 'BOT' },
        { messageId: 383, kind: 'USER' },
        { messageId: 351, kind: 'USER' },
        { messageId: 44, kind: 'BOT' },
      ],
      { maxAttempts: 2, retryDelayMs: 1 },
    );
    assert.deepStrictEqual(outs.map((o) => o.status), ['DELETED', 'DELETED', 'SKIPPED_AGE', 'ARCHIVED']);
    assert.ok(!calls.includes('editMessageText:351'), 'user message is never edited');
  });

  await test('never throws even when the api function rejects', async () => {
    const api = async () => {
      throw new Error('socket hang up');
    };
    const out = await cleanupDriverMessage(api, '1501', 380, 'BOT');
    assert.strictEqual(out.status, 'FAILED');
    assert.strictEqual(out.retryable, true);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
