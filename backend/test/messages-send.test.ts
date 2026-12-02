/**
 * POST /messages/send — the login template is the only message that carries a
 * credential, so these tests pin its server-side rules (the browser is never
 * trusted for them): SYSTEM_ADMIN only, system users with a linked chat only,
 * a full http(s) URL, and the password reaches Telegram while the transcript
 * and the audit entry never hold it.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/messages-send.test.ts
 */
const assert = require('assert');
const { MessagesService } = require('../src/messages/messages.service');
const { MessagesController } = require('../src/messages/messages.controller');
const { PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');
const { ForbiddenException, BadRequestException } = require('@nestjs/common');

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

const ADMIN = { userId: 'u-admin', username: 'sysadmin', roles: [{ name: 'SYSTEM_ADMIN' }] };
const REPLIER = { userId: 'u-reply', username: 'desk', roles: [{ name: 'ADMINISTRATION' }] };
const USER = { id: 'u-1', username: 'aungaung', fullName: 'Aung Aung', telegramChatId: '111' };
const DRIVER = { id: 'd-1', name: 'Lay Win', telegramChatId: '222' };
const PASSWORD = 'Sup3rSecret!';
const LOGIN = { userId: USER.id, template: 'LOGIN', password: PASSWORD, url: 'https://ams.example.com' };

/** Prisma + Telegram + Audit stand-ins that record what the service did. */
function makeWorld(over: { user?: any; driver?: any } = {}) {
  const calls: { sent: { chatId: string; text: string }[]; created: any[]; audited: any[] } = {
    sent: [],
    created: [],
    audited: [],
  };
  const prisma: any = {
    user: {
      findUnique: async (a: any) => (a.where.id === USER.id ? { ...USER, ...(over.user ?? {}) } : null),
    },
    driver: {
      findUnique: async (a: any) => (a.where.id === DRIVER.id ? { ...DRIVER, ...(over.driver ?? {}) } : null),
    },
    telegramInboundMessage: {
      create: async (a: any) => {
        calls.created.push(a.data);
        return { id: 'row-1' };
      },
    },
  };
  const telegram: any = {
    sendText: async (chatId: string, text: string) => {
      calls.sent.push({ chatId, text });
      return { messageId: 55 };
    },
  };
  const audit: any = {
    log: async (entry: any) => {
      calls.audited.push(entry);
    },
  };
  return { svc: new MessagesService(prisma, telegram, audit), calls };
}

/** A 400 that is about the request, never about something that went out. */
const isLogin400 = (e: any, pattern: RegExp) => e instanceof BadRequestException && pattern.test(e.message);

async function main() {
  console.log('messages send');

  await test('LOGIN is refused to a messages.reply holder who is not SYSTEM_ADMIN', async () => {
    const { calls, svc } = makeWorld();
    await assert.rejects(
      () => svc.sendDirect(LOGIN, REPLIER),
      (e: any) => e instanceof ForbiddenException && /System Admin/.test(e.message),
    );
    assert.deepStrictEqual(calls, { sent: [], created: [], audited: [] }, 'nothing sent, stored or audited');
  });

  await test('LOGIN only reaches a system user with a username and a linked chat', async () => {
    const cases: { name: string; world?: Parameters<typeof makeWorld>[0]; body: any; why: RegExp }[] = [
      { name: 'a driver', body: { ...LOGIN, userId: undefined, driverId: DRIVER.id }, why: /system user/ },
      { name: 'both recipient ids', body: { ...LOGIN, driverId: DRIVER.id }, why: /exactly one recipient/ },
      { name: 'no linked chat', world: { user: { telegramChatId: null } }, body: LOGIN, why: /not linked Telegram/ },
      { name: 'no username', world: { user: { username: '' } }, body: LOGIN, why: /no username/ },
    ];
    for (const c of cases) {
      const { calls, svc } = makeWorld(c.world);
      await assert.rejects(() => svc.sendDirect(c.body, ADMIN), (e: any) => isLogin400(e, c.why), c.name);
      assert.strictEqual(calls.sent.length, 0, `${c.name}: nothing may reach Telegram`);
    }
  });

  await test('a malformed URL or an empty password is a 400', async () => {
    const bad = [
      { ...LOGIN, url: 'ams.example.com' },
      { ...LOGIN, url: 'ftp://ams.example.com' },
      { ...LOGIN, url: 'javascript:alert(1)' },
      { ...LOGIN, password: '   ' },
    ];
    const { calls, svc } = makeWorld();
    for (const body of bad) {
      await assert.rejects(
        () => svc.sendDirect(body, ADMIN),
        (e: any) => isLogin400(e, /http\(s\)|Type the password/),
        JSON.stringify({ url: body.url, password: body.password }),
      );
    }
    assert.deepStrictEqual(calls.created, [], 'nothing stored');
  });

  await test('the password reaches Telegram; the transcript and audit never hold it', async () => {
    const { calls, svc } = makeWorld();
    await svc.sendDirect(LOGIN, ADMIN);

    assert.strictEqual(calls.sent.length, 1);
    assert.strictEqual(calls.sent[0].chatId, USER.telegramChatId);
    for (const part of [PASSWORD, LOGIN.url, USER.username]) {
      assert.ok(calls.sent[0].text.includes(part), `Telegram gets ${part}`);
    }

    const stored = calls.created[0];
    assert.strictEqual(stored.direction, 'OUT', 'a sent message joins the same transcript');
    assert.ok(!stored.text.includes(PASSWORD), 'the stored row must not contain the password');
    assert.ok(/Password: ••••••••/.test(stored.text), 'the stored row shows the mask');
    assert.ok(stored.text.includes(LOGIN.url), 'the rest of the message is kept for the record');

    const entry = calls.audited[0];
    assert.strictEqual(entry.action, 'MESSAGE_SENT');
    assert.strictEqual(entry.newValue.template, 'LOGIN');
    assert.strictEqual(entry.newValue.recipient, USER.fullName);
    assert.ok(!JSON.stringify(entry).includes(PASSWORD), 'no part of the audit entry may carry the password');
  });

  await test('list() masks a login row written before the masking rule', async () => {
    const legacy = {
      id: 'old-1',
      chatId: '111',
      telegramMessageId: 7n,
      replyToMessageId: null,
      mediaGroupId: null,
      userId: 'u-1',
      driverId: null,
      senderName: 'sysadmin',
      kind: 'TEXT',
      text: '🔐 AMS — login details\nURL: https://ams.example.com\nUsername: aungaung\nPassword: OldPlaintext\n\nSign in with these details.',
      photoFileId: null,
      photoWidth: null,
      photoHeight: null,
      documentName: null,
      announcementId: null,
      handledBy: 'GENERAL',
      state: 'READ',
      direction: 'OUT',
      readAt: new Date(),
      receivedAt: new Date('2026-11-10T01:00:00Z'),
    };
    const prisma: any = {
      telegramInboundMessage: { count: async () => 1, findMany: async () => [legacy] },
      user: { findMany: async () => [] },
    };
    const { items } = await new MessagesService(prisma, {}, {}).list({});
    assert.ok(!items[0].text.includes('OldPlaintext'), 'the read path masks it too');
    assert.ok(/Password: ••••••••/.test(items[0].text));
  });

  await test('a plain message with the same route is open to a replier, and roles reach the service', async () => {
    const plain = makeWorld();
    await plain.svc.sendDirect({ driverId: DRIVER.id, text: 'Please take CAR-001 today' }, REPLIER);
    assert.strictEqual(plain.calls.sent[0].chatId, DRIVER.telegramChatId);
    assert.strictEqual(plain.calls.created[0].text, 'Please take CAR-001 today');
    assert.strictEqual(plain.calls.audited[0].newValue.template, 'TEXT');

    const seen: any[] = [];
    const controller = new MessagesController(
      { sendDirect: async (body: any, actor: any) => seen.push({ body, actor }) } as any,
      {} as any,
    );
    const req = { user: { id: ADMIN.userId, username: ADMIN.username, roles: ADMIN.roles } };
    await controller.send(req, { ...LOGIN });
    assert.deepStrictEqual(seen[0].actor, ADMIN, 'roles must reach the service, or SYSTEM_ADMIN could never send');
    assert.deepStrictEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, controller.send),
      [PERMISSIONS.MESSAGES_REPLY],
      'the write route needs messages.reply',
    );
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
