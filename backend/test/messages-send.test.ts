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
const { MessagesService, validateMessageFile } = require('../src/messages/messages.service');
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

  // ----- Messages file uploads: magic bytes + allowlist (Phase 1 regression) -----
  const PNG = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(PNG, 0);
  PNG.write('IHDR', 12, 'ascii');
  PNG.writeUInt32BE(10, 16);
  PNG.writeUInt32BE(10, 20);
  function makeZip(entries: { name: string; data: Buffer }[]) {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      const name = Buffer.from(entry.name, 'utf8');
      const data = entry.data;
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(0x800, 6);
      lh.writeUInt32LE(data.length, 18);
      lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(name.length, 26);
      const local = Buffer.concat([lh, name, data]);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0x800, 8);
      cd.writeUInt32LE(data.length, 20);
      cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt32LE(offset, 42);
      centrals.push(Buffer.concat([cd, name]));
      locals.push(local);
      offset += local.length;
    }
    const centralBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralBuf, eocd]);
  }
  const ZIP = makeZip([{ name: 'word/document.xml', data: Buffer.from('<w:document/>') }]);

  function makeFileWorld() {
    const calls: { sentFiles: any[]; created: any[]; audited: any[] } = { sentFiles: [], created: [], audited: [] };
    const prisma: any = {
      driver: { findUnique: async (a: any) => (a.where.id === DRIVER.id ? DRIVER : null) },
      user: { findUnique: async (a: any) => (a.where.id === USER.id ? USER : null) },
      telegramInboundMessage: {
        create: async (a: any) => {
          calls.created.push(a.data);
          return { id: 'row-file' };
        },
      },
    };
    const telegram: any = {
      sendFile: async (chatId: string, file: any, opts: any) => {
        calls.sentFiles.push({ chatId, file, opts });
        return { messageId: 77, fileId: 'tg-file', kind: file.mimeType.startsWith('image/') ? 'PHOTO' : 'DOCUMENT' };
      },
    };
    const audit: any = { log: async (entry: any) => calls.audited.push(entry) };
    return { svc: new MessagesService(prisma, telegram, audit), calls };
  }

  await test('Messages upload rejects disguised files, archives and HTML text before Telegram', async () => {
    const cases: { name: string; file: { buffer: Buffer; filename: string; mimeType: string }; why: RegExp }[] = [
      { name: 'EXE claimed as JPEG', file: { buffer: Buffer.from('MZ\x90\x00fake exe'), filename: 'a.jpg', mimeType: 'image/jpeg' }, why: /does not match/ },
      { name: 'PNG claimed as JPEG', file: { buffer: PNG, filename: 'a.jpg', mimeType: 'image/jpeg' }, why: /does not match/ },
      { name: 'HTML claimed as PNG', file: { buffer: Buffer.from('<html><script>alert(1)</script></html>'), filename: 'a.png', mimeType: 'image/png' }, why: /does not match/ },
      { name: 'ZIP is not on the allowlist', file: { buffer: ZIP, filename: 'a.zip', mimeType: 'application/zip' }, why: /not allowed/ },
      { name: 'GIF is not on the allowlist', file: { buffer: Buffer.from('GIF89a' + '\x00'.repeat(20)), filename: 'a.gif', mimeType: 'image/gif' }, why: /not allowed/ },
      { name: 'HTML hidden as plain text', file: { buffer: Buffer.from('<!doctype html><html><script>alert(1)</script></html>'), filename: 'a.txt', mimeType: 'text/plain' }, why: /HTML\/XML/ },
      { name: 'fake PDF', file: { buffer: Buffer.from('not a pdf at all'), filename: 'a.pdf', mimeType: 'application/pdf' }, why: /does not match/ },
    ];
    for (const c of cases) {
      const { calls, svc } = makeFileWorld();
      await assert.rejects(
        () => svc.sendFile(c.file, { driverId: DRIVER.id, caption: 'test' }, REPLIER),
        (e: any) => e instanceof BadRequestException && c.why.test(e.message),
        c.name,
      );
      assert.deepStrictEqual(calls, { sentFiles: [], created: [], audited: [] }, `${c.name}: nothing sent, stored or audited`);
    }
  });

  await test('Messages upload accepts only sniffed allowlisted types and passes the checked MIME on', async () => {
    const cases: { name: string; buffer: Buffer; filename: string; mimeType: string }[] = [
      { name: 'PNG photo', buffer: PNG, filename: 'photo.png', mimeType: 'image/png' },
      { name: 'PDF', buffer: Buffer.from('%PDF-1.7\nhello'), filename: 'doc.pdf', mimeType: 'application/pdf' },
      { name: 'DOCX', buffer: ZIP, filename: 'doc.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
      { name: 'plain text', buffer: Buffer.from('hello\nworld'), filename: 'note.txt', mimeType: 'text/plain' },
      { name: 'CSV', buffer: Buffer.from('a,b\n1,2'), filename: 'list.csv', mimeType: 'text/csv' },
    ];
    for (const c of cases) {
      const { calls, svc } = makeFileWorld();
      const result = validateMessageFile({ buffer: c.buffer, filename: c.filename, mimeType: c.mimeType });
      assert.strictEqual(result.mimeType, c.mimeType, `${c.name}: canonical MIME`);
      await svc.sendFile({ buffer: c.buffer, filename: c.filename, mimeType: c.mimeType }, { driverId: DRIVER.id }, REPLIER);
      assert.strictEqual(calls.sentFiles.length, 1, `${c.name}: reaches Telegram once`);
      assert.strictEqual(calls.sentFiles[0].file.mimeType, c.mimeType, `${c.name}: checked MIME passed on`);
      assert.strictEqual(calls.created.length, 1, `${c.name}: outbound row stored once`);
      assert.strictEqual(calls.audited[0].action, 'MESSAGE_FILE_SENT');
    }
  });

  await test('Messages upload rejects a file larger than 5 MB', async () => {
    const { calls, svc } = makeFileWorld();
    const big = Buffer.alloc(5 * 1024 * 1024 + 1, 0x61);
    await assert.rejects(
      () => svc.sendFile({ buffer: big, filename: 'big.txt', mimeType: 'text/plain' }, { driverId: DRIVER.id }, REPLIER),
      (e: any) => e instanceof BadRequestException && /too large/i.test(e.message),
    );
    assert.strictEqual(calls.sentFiles.length, 0);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
