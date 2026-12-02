/**
 * POST /messages/send — the “first message of a direct chat” composer.
 *
 * The login template is the only message that carries a credential, so these
 * tests pin its server-side rules (the browser is never trusted for them):
 *   1. only a SYSTEM_ADMIN may send it — a plain `messages.reply` holder is
 *      refused before anything is stored, sent or audited;
 *   2. it can only go to a system user account: a driver, both recipients at
 *      once, an account with no linked chat, or an account with no username is
 *      a 400 (not a message);
 *   3. the URL must be a full http(s) address — anything else is a 400;
 *   4. the password reaches Telegram, but the stored transcript keeps it masked
 *      and the audit entry never contains it;
 *   5. the controller forwards the caller's roles (otherwise the role check
 *      above could never pass) and the route needs `messages.reply`.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/messages-send.test.ts
 */
const assert = require('assert');
const { MessagesService } = require('../src/messages/messages.service');
const { MessagesController } = require('../src/messages/messages.controller');
const { PermissionsGuard, PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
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

const LOGIN_BODY = {
  userId: USER.id,
  template: 'LOGIN',
  password: 'Sup3rSecret!',
  url: 'https://ams.example.com',
};

/** Prisma + Telegram + Audit stand-ins that record what the service did. */
function makeWorld(over: { user?: any; driver?: any } = {}) {
  const calls: {
    sent: { chatId: string; text: string }[];
    created: any[];
    audited: any[];
  } = { sent: [], created: [], audited: [] };

  const prisma: any = {
    user: {
      findUnique: async (a: any) =>
        a.where.id === USER.id ? { ...USER, ...(over.user ?? {}) } : null,
    },
    driver: {
      findUnique: async (a: any) =>
        a.where.id === DRIVER.id ? { ...DRIVER, ...(over.driver ?? {}) } : null,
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
  const svc = new MessagesService(prisma, telegram, audit);
  return { svc, calls };
}

async function main() {
  console.log('messages send');

  await test('LOGIN is refused to a messages.reply holder who is not SYSTEM_ADMIN', async () => {
    const { svc, calls } = makeWorld();
    await assert.rejects(
      () => svc.sendDirect(LOGIN_BODY, REPLIER),
      (e: any) => e instanceof ForbiddenException && /System Admin/.test(e.message),
    );
    assert.strictEqual(calls.sent.length, 0, 'nothing may reach Telegram');
    assert.strictEqual(calls.created.length, 0, 'nothing may be stored');
    assert.strictEqual(calls.audited.length, 0, 'nothing to audit');
  });

  await test('LOGIN cannot go to a driver (system users only)', async () => {
    const { svc, calls } = makeWorld();
    await assert.rejects(
      () => svc.sendDirect({ ...LOGIN_BODY, userId: undefined, driverId: DRIVER.id }, ADMIN),
      (e: any) => e instanceof BadRequestException && /system user/.test(e.message),
    );
    assert.strictEqual(calls.sent.length, 0);
  });

  await test('exactly one recipient: both ids at once is a 400', async () => {
    const { svc } = makeWorld();
    await assert.rejects(
      () => svc.sendDirect({ ...LOGIN_BODY, driverId: DRIVER.id }, ADMIN),
      (e: any) => e instanceof BadRequestException && /exactly one recipient/.test(e.message),
    );
  });

  await test('a system user with no linked chat or no username gets no login details', async () => {
    const unlinked = makeWorld({ user: { telegramChatId: null } });
    await assert.rejects(
      () => unlinked.svc.sendDirect(LOGIN_BODY, ADMIN),
      (e: any) => e instanceof BadRequestException && /not linked Telegram/.test(e.message),
    );
    assert.strictEqual(unlinked.calls.sent.length, 0);

    const noUsername = makeWorld({ user: { username: '' } });
    await assert.rejects(
      () => noUsername.svc.sendDirect(LOGIN_BODY, ADMIN),
      (e: any) => e instanceof BadRequestException && /no username/.test(e.message),
    );
    assert.strictEqual(noUsername.calls.sent.length, 0);
  });

  await test('a malformed or non-http(s) login URL is a 400', async () => {
    const { svc, calls } = makeWorld();
    for (const url of ['ams.example.com', 'not a url', 'ftp://ams.example.com', 'javascript:alert(1)']) {
      await assert.rejects(
        () => svc.sendDirect({ ...LOGIN_BODY, url }, ADMIN),
        (e: any) => e instanceof BadRequestException && /http\(s\)/.test(e.message),
        `${url} must be refused`,
      );
    }
    assert.strictEqual(calls.sent.length, 0);
    assert.strictEqual(calls.created.length, 0);
  });

  await test('an empty password is a 400 (the template needs one)', async () => {
    const { svc, calls } = makeWorld();
    await assert.rejects(
      () => svc.sendDirect({ ...LOGIN_BODY, password: '   ' }, ADMIN),
      (e: any) => e instanceof BadRequestException && /Type the password/.test(e.message),
    );
    assert.strictEqual(calls.sent.length, 0);
  });

  await test('the password reaches Telegram, but the transcript keeps it masked', async () => {
    const { svc, calls } = makeWorld();
    await svc.sendDirect(LOGIN_BODY, ADMIN);

    assert.strictEqual(calls.sent.length, 1);
    assert.strictEqual(calls.sent[0].chatId, USER.telegramChatId, 'goes to the linked chat');
    assert.ok(calls.sent[0].text.includes(LOGIN_BODY.password), 'Telegram gets the full password');
    assert.ok(calls.sent[0].text.includes(LOGIN_BODY.url), 'and the URL');
    assert.ok(calls.sent[0].text.includes(USER.username), 'and the username');

    assert.strictEqual(calls.created.length, 1);
    const stored = calls.created[0];
    assert.strictEqual(stored.direction, 'OUT', 'a sent message is part of the same transcript');
    assert.strictEqual(stored.chatId, USER.telegramChatId);
    assert.ok(!stored.text.includes(LOGIN_BODY.password), 'the stored row must not contain the password');
    assert.ok(/Password: ••••••••/.test(stored.text), 'the stored row shows the mask');
    assert.ok(stored.text.includes(LOGIN_BODY.url), 'the rest of the message is kept for the record');
  });

  await test('the audit entry records the send, never the password', async () => {
    const { svc, calls } = makeWorld();
    await svc.sendDirect(LOGIN_BODY, ADMIN);

    assert.strictEqual(calls.audited.length, 1);
    const entry = calls.audited[0];
    assert.strictEqual(entry.action, 'MESSAGE_SENT');
    assert.strictEqual(entry.module, 'MESSAGES');
    assert.strictEqual(entry.recordId, 'row-1');
    assert.strictEqual(entry.newValue.template, 'LOGIN');
    assert.strictEqual(entry.newValue.recipient, USER.fullName);
    assert.strictEqual(entry.newValue.chatId, USER.telegramChatId);
    assert.ok(
      !JSON.stringify(entry).includes(LOGIN_BODY.password),
      'no part of the audit entry may carry the password',
    );
  });

  await test('a plain direct message to a driver still works (the template is the only gate)', async () => {
    const { svc, calls } = makeWorld();
    await svc.sendDirect({ driverId: DRIVER.id, text: 'Please take CAR-001 today' }, REPLIER);
    assert.strictEqual(calls.sent.length, 1);
    assert.strictEqual(calls.sent[0].chatId, DRIVER.telegramChatId);
    assert.strictEqual(calls.created[0].text, 'Please take CAR-001 today', 'plain text is stored as typed');
    assert.strictEqual(calls.audited[0].newValue.template, 'TEXT');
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
      telegramInboundMessage: {
        count: async () => 1,
        findMany: async () => [legacy],
      },
      user: { findMany: async () => [] },
    };
    const out = await new MessagesService(prisma, {}, {}).list({});
    assert.ok(!out.items[0].text.includes('OldPlaintext'), 'the read path masks it too');
    assert.ok(/Password: ••••••••/.test(out.items[0].text));
  });

  await test('the route forwards the caller roles and needs messages.reply', async () => {
    const seen: any[] = [];
    const controller = new MessagesController(
      { sendDirect: async (body: any, actor: any) => seen.push({ body, actor }) } as any,
      {} as any,
    );
    const req = { user: { id: ADMIN.userId, username: ADMIN.username, roles: ADMIN.roles } };
    await controller.send(req, { ...LOGIN_BODY });
    assert.deepStrictEqual(seen[0].actor, ADMIN, 'roles must reach the service, or SYSTEM_ADMIN could never send');
    assert.strictEqual(seen[0].body.password, LOGIN_BODY.password);

    const reflector = {
      getAllAndOverride: (key: string, targets: any[]) => {
        for (const t of targets) {
          const v = Reflect.getMetadata ? Reflect.getMetadata(key, t) : undefined;
          if (v) return v;
        }
        return undefined;
      },
    };
    assert.deepStrictEqual(
      reflector.getAllAndOverride(PERMISSIONS_KEY, [controller.send, MessagesController]),
      [PERMISSIONS.MESSAGES_REPLY],
      'POST /messages/send is the one write route that needs messages.reply',
    );
    const guard = new PermissionsGuard(reflector as any, { forUser: async () => [PERMISSIONS.MESSAGES_READ] } as any);
    const ctx = {
      getHandler: () => controller.send,
      getClass: () => MessagesController,
      switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u-1' } }) }),
    } as any;
    await assert.rejects(() => guard.canActivate(ctx), (e: any) => e instanceof ForbiddenException);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
