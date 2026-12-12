/**
 * The Messages tab reads one inbox and nothing else (plan §7–§8 / P5).
 *
 * These tests pin the parts the UI depends on and that are easy to break:
 *   1. `threads()` puts every message in exactly one thread — its announcement,
 *      or General — with total/unread/lastAt, and deleted announcements survive;
 *   2. `list()` filters by announcement/handledBy/kind/state/q, clamps paging,
 *      rejects an unknown enum value with 400, and never returns a raw BigInt;
 *   3. the sender join fills the department name, and `ackAt` comes from the same
 *      sender's announcement read record (null when they never acknowledged);
 *   4. `markRead` writes state/readAt/readById and 404s on an unknown id;
 *   5. `readAll` only touches NEW rows and honours General (`announcementId=none`);
 *   6. `conversations()` resolves the partner behind a chat from its newest
 *      inbound row (an OUT-only chat falls back to the linked account), marks
 *      driver chats as `kind: 'driver'`, and `source=direct|trips` narrows it;
 *   7. every route carries `messages.read` — an announcements-only caller is
 *      refused by the same guard the rest of the app uses.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/messages-api.test.ts
 */
const assert = require('assert');
const { MessagesService } = require('../src/messages/messages.service');
const { MessagesController } = require('../src/messages/messages.controller');
const { PermissionsGuard, PERMISSIONS_KEY } = require('../src/auth/permissions.guard');
const { PERMISSIONS } = require('../src/auth/permissions');
const { ForbiddenException, BadRequestException, NotFoundException } = require('@nestjs/common');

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

const ANN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ANN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

/** A tiny in-memory prisma covering only what MessagesService reads. */
function makePrisma(opts: {
  rows: any[];
  users?: any[];
  drivers?: any[];
  announcements?: any[];
  reads?: any[];
  assignments?: any[];
}) {
  const calls: { listWhere?: any; listSkip?: any; listTake?: any; updateMany?: any; update?: any; readWhere?: any } = {};
  const eq = (value: any, cond: any) => {
    if (cond === null || typeof cond !== 'object') return value === cond;
    if (cond.not === null) return value !== null;
    if (cond.not !== undefined) return value !== cond.not;
    if (cond.in !== undefined) return cond.in.includes(value);
    if (cond.notIn !== undefined) return value != null && !cond.notIn.includes(value);
    return true;
  };
  const matches = (row: any, where: any): boolean => {
    if (!where) return true;
    if ('AND' in where && !where.AND.every((w: any) => matches(row, w))) return false;
    if ('OR' in where && !where.OR.some((w: any) => matches(row, w))) return false;
    if ('id' in where && !eq(row.id, where.id)) return false;
    if ('announcementId' in where && !(where.announcementId === null ? row.announcementId === null : eq(row.announcementId, where.announcementId))) {
      return false;
    }
    if ('userId' in where && !eq(row.userId, where.userId)) return false;
    if ('chatId' in where && !eq(row.chatId, where.chatId)) return false;
    if ('direction' in where && !eq(row.direction, where.direction)) return false;
    if ('driverId' in where && !eq(row.driverId, where.driverId)) return false;
    for (const key of ['handledBy', 'kind', 'state']) {
      if (where[key] !== undefined && !eq(row[key], where[key])) return false;
    }
    // Prisma `contains` + `mode: 'insensitive'` — enough for the search box.
    for (const key of ['text', 'senderName', 'documentName']) {
      const cond = where[key];
      if (cond && typeof cond === 'object' && cond.contains !== undefined) {
        if (!String(row[key] ?? '').toLowerCase().includes(String(cond.contains).toLowerCase())) return false;
      }
    }
    return true;
  };
  const prisma: any = {
    telegramInboundMessage: {
      groupBy: async (a: any) => {
        const byChat = Array.isArray(a?.by) && a.by.includes('chatId');
        const groups = new Map<string, any>();
        for (const r of opts.rows.filter((x: any) => matches(x, a?.where))) {
          const k = `${byChat ? (r.chatId ?? 'none') : (r.announcementId ?? 'none')}:${r.state}`;
          const g = groups.get(k) ?? {
            ...(byChat ? { chatId: r.chatId } : { announcementId: r.announcementId }),
            state: r.state,
            _count: { _all: 0 },
            _max: { receivedAt: r.receivedAt },
          };
          g._count._all += 1;
          if (r.receivedAt > g._max.receivedAt) g._max.receivedAt = r.receivedAt;
          groups.set(k, g);
        }
        return [...groups.values()];
      },
      // conversations() takes one newest (and one newest inbound) row per chat
      findFirst: async (a: any) => {
        const matched = opts.rows
          .filter((r: any) => matches(r, a.where))
          .sort((x: any, y: any) => y.receivedAt.getTime() - x.receivedAt.getTime());
        return matched[0] ?? null;
      },
      count: async (a: any) => opts.rows.filter((r) => matches(r, a?.where)).length,
      findMany: async (a: any) => {
        calls.listWhere = a.where;
        calls.listSkip = a.skip;
        calls.listTake = a.take;
        return opts.rows
          .filter((r) => matches(r, a.where))
          .sort((x, y) => y.receivedAt.getTime() - x.receivedAt.getTime())
          .slice(a.skip ?? 0, (a.skip ?? 0) + (a.take ?? 50));
      },
      // bucket() asks for the newest row of one slice (`_max.receivedAt`)
      aggregate: async (a: any) => {
        const matched = opts.rows.filter((r) => matches(r, a.where));
        const newest = matched.reduce<Date | null>(
          (max, r) => (!max || r.receivedAt > max ? r.receivedAt : max),
          null,
        );
        return { _max: { receivedAt: newest } };
      },
      findUnique: async (a: any) => opts.rows.find((r) => r.id === a.where.id) ?? null,
      update: async (a: any) => {
        calls.update = a;
        return { ...a.where, ...a.data };
      },
      updateMany: async (a: any) => {
        calls.updateMany = a;
        return { count: opts.rows.filter((r) => matches(r, a.where) && r.state === 'NEW').length };
      },
    },
    announcement: {
      findMany: async (a: any) =>
        (opts.announcements ?? []).filter((x) =>
          a.where.requiresAck ? x.requiresAck === true : (a.where.id?.in ?? []).includes(x.id),
        ),
    },
    user: {
      findMany: async (a: any) =>
        (opts.users ?? []).filter((u: any) =>
          a.where.id?.in ? a.where.id.in.includes(u.id) : (a.where.telegramChatId?.in ?? []).includes(u.telegramChatId),
        ),
    },
    driver: {
      findMany: async (a: any) =>
        ((opts as any).drivers ?? []).filter((d: any) =>
          a.where.id?.in ? a.where.id.in.includes(d.id) : (a.where.telegramChatId?.in ?? []).includes(d.telegramChatId),
        ),
    },
    carAssignment: {
      findMany: async (a: any) =>
        (opts.assignments ?? []).filter((x) => (a.where.driverId?.in ?? []).includes(x.driverId)),
    },
    announcementRead: {
      findMany: async (a: any) => {
        calls.readWhere = a.where;
        if (a.where.OR) {
          return (opts.reads ?? []).filter((r: any) =>
            a.where.OR.some((p: any) => p.announcementId === r.announcementId && p.userId === r.userId),
          );
        }
        // pendingAckFilter: acked rows of the ack-requiring announcements
        return (opts.reads ?? []).filter(
          (r: any) => (a.where.announcementId?.in ?? []).includes(r.announcementId) && r.ackAt != null,
        );
      },
    },
  };
  return { prisma, calls };
}

const row = (over: any) => ({
  id: over.id ?? 'row-1',
  chatId: '4242',
  telegramMessageId: 10n,
  replyToMessageId: null,
  mediaGroupId: null,
  userId: null,
  driverId: null,
  senderName: null,
  kind: 'TEXT',
  text: 'hi',
  photoFileId: null,
  photoWidth: null,
  photoHeight: null,
  documentName: null,
  announcementId: null,
  handledBy: 'GENERAL',
  state: 'NEW',
  direction: 'IN',
  readAt: null,
  receivedAt: new Date('2026-11-10T01:00:00Z'),
  ...over,
});

const baseRows = [
  row({ id: 'g1', receivedAt: new Date('2026-11-10T01:00:00Z') }),
  row({ id: 'g2', receivedAt: new Date('2026-11-10T03:00:00Z'), state: 'READ' }),
  row({ id: 'a1', announcementId: ANN_A, userId: 'u-1', handledBy: 'ANNOUNCEMENT_REPLY', receivedAt: new Date('2026-11-10T02:00:00Z') }),
  row({ id: 'a2', announcementId: ANN_A, userId: 'u-1', kind: 'PHOTO', photoFileId: 'F1', photoWidth: 800, photoHeight: 600, receivedAt: new Date('2026-11-10T04:00:00Z') }),
  row({ id: 'b1', announcementId: ANN_B, userId: 'u-2', receivedAt: new Date('2026-11-10T05:00:00Z') }),
];

async function main() {
  console.log('messages api');

  await test('threads(): one row per announcement + General, newest reply first', async () => {
    const { prisma } = makePrisma({
      rows: baseRows,
      announcements: [
        { id: ANN_A, code: 'ANN-A', title: 'Power cut', status: 'PUBLISHED', publishAt: new Date('2026-11-09T00:00:00Z'), requiresAck: true },
        { id: ANN_B, code: 'ANN-B', title: 'Water cut', status: 'PUBLISHED', publishAt: null, requiresAck: false },
      ],
    });
    const out = await new MessagesService(prisma).threads();

    assert.deepStrictEqual(
      { total: out.general.total, unread: out.general.unread },
      { total: 2, unread: 1 },
      'General counts everything that is not linked',
    );
    assert.deepStrictEqual(out.threads.map((t: any) => t.code), ['ANN-B', 'ANN-A'], 'B has the newest reply');
    const a = out.threads.find((t: any) => t.code === 'ANN-A');
    assert.deepStrictEqual({ total: a.total, unread: a.unread, requiresAck: a.requiresAck }, { total: 2, unread: 2, requiresAck: true });
  });

  await test('threads(): an announcement deleted under its replies still lists (SetNull keeps rows)', async () => {
    const { prisma } = makePrisma({
      rows: [row({ id: 'x', announcementId: ANN_A, userId: null })],
      announcements: [],
    });
    const out = await new MessagesService(prisma).threads();
    assert.strictEqual(out.threads.length, 1);
    assert.strictEqual(out.threads[0].title, 'Deleted announcement');
    assert.strictEqual(out.threads[0].code, null);
  });

  await test('list(): General, an announcement, or everything', async () => {
    const svc = new MessagesService(makePrisma({ rows: baseRows }).prisma);
    assert.deepStrictEqual((await svc.list({ announcementId: 'none' })).items.map((i: any) => i.id), ['g2', 'g1']);
    assert.deepStrictEqual((await svc.list({ announcementId: ANN_A })).items.map((i: any) => i.id), ['a2', 'a1']);
    assert.strictEqual((await svc.list({})).total, 5, 'no filter = the whole inbox');
  });

  await test('list(): kind / state / handledBy filters narrow the same way', async () => {
    const svc = new MessagesService(makePrisma({ rows: baseRows }).prisma);
    assert.deepStrictEqual((await svc.list({ kind: 'PHOTO' })).items.map((i: any) => i.id), ['a2']);
    assert.deepStrictEqual((await svc.list({ state: 'READ' })).items.map((i: any) => i.id), ['g2']);
    const reply = await svc.list({ handledBy: 'ANNOUNCEMENT_REPLY' });
    assert.deepStrictEqual(reply.items.map((i: any) => i.id), ['a1']);
    assert.strictEqual(reply.unread, 1, 'unread is reported for the filtered set');
  });

  await test('list(): q searches the text, the sender name and the document name', async () => {
    const rows = [
      row({ id: 's1', text: 'the car CAR-202611-0050 is late' }),
      row({ id: 's2', senderName: 'Naing Naing Tun', text: 'hello' }),
      row({ id: 's3', kind: 'DOCUMENT', documentName: 'invoice-2026.pdf', text: null }),
      row({ id: 's4', text: 'nothing relevant' }),
    ];
    const svc = new MessagesService(makePrisma({ rows }).prisma);
    const ids = async (q: string) => (await svc.list({ q })).items.map((i: any) => i.id);

    assert.deepStrictEqual(await ids('CAR-202611'), ['s1'], 'a trip/doc number is found in the text');
    assert.deepStrictEqual(await ids('naing'), ['s2'], 'sender name is case-insensitive');
    assert.deepStrictEqual(await ids('INVOICE'), ['s3'], 'document name is searchable too');
    assert.strictEqual((await svc.list({ q: '   ' })).total, 4, 'a blank search is no filter');
  });

  await test('list(): a trip-flow message carries the car and request it belongs to', async () => {
    const during = new Date('2026-11-10T02:00:00Z');
    const svc = new MessagesService(
      makePrisma({
        rows: [
          row({ id: 'odo', driverId: 'd-1', handledBy: 'ODOMETER', text: '167396', receivedAt: during }),
          // a plain chat message from the same driver is not a trip message
          row({ id: 'gen', driverId: 'd-1', handledBy: 'GENERAL', receivedAt: during }),
          // sent long after that trip ended: no chip rather than a wrong one
          row({ id: 'late', driverId: 'd-1', handledBy: 'ETA', receivedAt: new Date('2026-11-14T02:00:00Z') }),
          // a photo that arrived a couple of hours after the return is still this trip's
          row({ id: 'latePhoto', driverId: 'd-1', handledBy: 'ODOMETER', receivedAt: new Date('2026-11-10T11:00:00Z') }),
          // a car form is not an answer inside a trip, even mid-trip
          row({ id: 'form', driverId: 'd-1', handledBy: 'CAR_FORM', receivedAt: during }),
        ],
        assignments: [
          {
            driverId: 'd-1',
            assignedAt: new Date('2026-11-10T00:30:00Z'),
            releasedAt: new Date('2026-11-10T09:00:00Z'),
            driverBackAtOfficeAt: null,
            estimatedReturnAt: null,
            requestId: 'req-1',
            request: { docNumber: 'CAR-202611-0050' },
            vehicle: { vehicleNo: '4E-2241' },
            carRequest: { endDate: new Date('2026-11-10T10:00:00Z') },
          },
        ],
      }).prisma,
    );
    const byId = new Map<string, any>((await svc.list({})).items.map((i: any) => [i.id, i]));

    assert.deepStrictEqual(byId.get('odo').trip, {
      requestId: 'req-1',
      docNumber: 'CAR-202611-0050',
      vehicleNo: '4E-2241',
    });
    assert.deepStrictEqual(byId.get('latePhoto').trip, {
      requestId: 'req-1',
      docNumber: 'CAR-202611-0050',
      vehicleNo: '4E-2241',
    });
    assert.strictEqual(byId.get('gen').trip, null, 'only trip-flow messages get trip context');
    assert.strictEqual(byId.get('late').trip, null, 'a message outside the trip window is not linked');
    assert.strictEqual(byId.get('form').trip, null, 'a car form is not tied to the trip it interrupted');
  });

  await test('list(): paging is clamped and never asks for a negative page', async () => {
    const h = makePrisma({ rows: baseRows });
    const svc = new MessagesService(h.prisma);
    const page1 = await svc.list({ page: '1', pageSize: '2' });
    assert.deepStrictEqual({ page: page1.page, pageSize: page1.pageSize, n: page1.items.length }, { page: 1, pageSize: 2, n: 2 });
    assert.strictEqual(h.calls.listSkip, 0);
    assert.strictEqual(h.calls.listTake, 2);
    const clamped = await svc.list({ page: '-3', pageSize: '9999' });
    assert.deepStrictEqual({ page: clamped.page, pageSize: clamped.pageSize }, { page: 1, pageSize: 100 });
  });

  await test('list(): an unknown enum value is a 400, not an empty page', async () => {
    const svc = new MessagesService(makePrisma({ rows: baseRows }).prisma);
    for (const q of [{ kind: 'VIDEO' }, { state: 'DONE' }, { handledBy: 'MAYBE' }]) {
      await assert.rejects(() => svc.list(q), (e: any) => e instanceof BadRequestException && /must be one of/.test(e.message));
    }
  });

  await test('list(): sender gets their department and ackAt from their own read record', async () => {
    const acked = new Date('2026-11-10T04:30:00Z');
    const { prisma, calls } = makePrisma({
      rows: baseRows,
      users: [
        { id: 'u-1', fullName: 'Aung Aung', employee: { department: { name: 'Administration' } } },
        { id: 'u-2', fullName: 'Su Su', employee: null },
      ],
      reads: [{ announcementId: ANN_A, userId: 'u-1', ackAt: acked }],
    });
    const out = await new MessagesService(prisma).list({ announcementId: ANN_A });
    const photo = out.items.find((i: any) => i.id === 'a2');
    assert.deepStrictEqual(photo.sender, {
      userId: 'u-1',
      driverId: null,
      name: 'Aung Aung',
      department: 'Administration',
      linked: true,
    });
    assert.strictEqual(photo.ackAt, acked, 'IMPORTANT+ card was acknowledged by this sender');
    assert.deepStrictEqual(photo.photo, { fileId: 'F1', width: 800, height: 600 });
    assert.strictEqual(calls.readWhere.OR.length, 2, 'one ack lookup for the page, not one per row');
  });

  await test('list(): a General message has no ack and BigInt ids come back as strings', async () => {
    const out = await new MessagesService(makePrisma({ rows: baseRows }).prisma).list({ announcementId: 'none' });
    const g = out.items[0];
    assert.strictEqual(g.ackAt, null);
    assert.strictEqual(g.messageId, '10', 'JSON-safe, not a BigInt');
    assert.strictEqual(g.sender.linked, false, 'an unbound chat shows as Not linked');
  });

  await test('markRead(): stamps state, reader and time; unknown id 404s', async () => {
    const h = makePrisma({ rows: baseRows });
    const svc = new MessagesService(h.prisma);
    assert.deepStrictEqual(await svc.markRead('g1', 'u-9'), { ok: true, id: 'g1' });
    assert.strictEqual(h.calls.update.data.state, 'READ');
    assert.strictEqual(h.calls.update.data.readById, 'u-9');
    assert.ok(h.calls.update.data.readAt instanceof Date);
    await assert.rejects(() => svc.markRead('nope', 'u-9'), (e: any) => e instanceof NotFoundException);
  });

  await test('readAll(): clears only NEW rows, and General means announcementId IS NULL', async () => {
    const h = makePrisma({ rows: baseRows });
    const svc = new MessagesService(h.prisma);
    assert.deepStrictEqual(await svc.readAll({ announcementId: 'none' }, 'u-9'), { updated: 1 });
    assert.strictEqual(h.calls.updateMany.where.state, 'NEW', 'an existing read is never overwritten');
    assert.strictEqual(h.calls.updateMany.where.announcementId, null);
    assert.strictEqual(h.calls.updateMany.data.readById, 'u-9');
    assert.strictEqual((await svc.readAll({ announcementId: ANN_A }, 'u-9')).updated, 2);
    assert.strictEqual(h.calls.updateMany.where.announcementId, ANN_A);
  });

  await test('readAll(): the chip and the search clear only what they count', async () => {
    const rows = [
      row({ id: 'odo1', handledBy: 'ODOMETER', text: 'Odometer 167396', state: 'NEW' }),
      row({ id: 'odo2', handledBy: 'ODOMETER', text: 'Odometer 167397', state: 'NEW' }),
      row({ id: 'gen1', handledBy: 'GENERAL', text: 'Odometer 167396', state: 'NEW' }),
      row({ id: 'odo3', handledBy: 'ODOMETER', text: 'Odometer 167396', state: 'READ' }),
    ];
    const h = makePrisma({ rows });
    const svc = new MessagesService(h.prisma);

    assert.deepStrictEqual(await svc.readAll({ handledBy: 'ODOMETER', q: '167396' }, 'u-9'), { updated: 1 });
    assert.strictEqual(h.calls.updateMany.where.state, 'NEW');
    assert.ok(Array.isArray(h.calls.updateMany.where.AND), 'chip + search compose as AND, not last-wins');
    assert.deepStrictEqual(await svc.readAll({ source: 'direct', q: '167396' }, 'u-9'), { updated: 1 });
    await assert.rejects(
      () => svc.readAll({ handledBy: 'MAYBE' }, 'u-9'),
      (e: any) => e instanceof BadRequestException && /must be one of/.test(e.message),
    );
  });

  await test('handledBy=IN_PROGRESS is the flow-took-it filter, not replies or plain chat', async () => {
    const rows = [
      row({ id: 'odo', handledBy: 'ODOMETER' }),
      row({ id: 'car', handledBy: 'CAR_FORM' }),
      row({ id: 'reply', announcementId: ANN_A, handledBy: 'ANNOUNCEMENT_REPLY' }),
      row({ id: 'plain', handledBy: 'GENERAL' }),
    ];
    const out = await new MessagesService(makePrisma({ rows }).prisma).list({ handledBy: 'IN_PROGRESS' });
    assert.deepStrictEqual(out.items.map((i: any) => i.id).sort(), ['car', 'odo']);
  });

  await test('ack=pending lists ack-requiring thread rows whose sender never acked', async () => {
    const rows = [
      row({ id: 'a1', announcementId: ANN_A, userId: 'u-1', handledBy: 'ANNOUNCEMENT_REPLY' }),
      row({ id: 'a3', announcementId: ANN_A, userId: 'u-3' }),
      row({ id: 'b1', announcementId: ANN_B, userId: 'u-2' }),
      row({ id: 'g1' }),
    ];
    const out = await new MessagesService(
      makePrisma({
        rows,
        announcements: [
          { id: ANN_A, requiresAck: true },
          { id: ANN_B, requiresAck: false },
        ],
        reads: [{ announcementId: ANN_A, userId: 'u-1', ackAt: new Date() }],
      }).prisma,
    ).list({ ack: 'pending' });
    assert.deepStrictEqual(out.items.map((i: any) => i.id), ['a3'], 'u-1 acked, B needs no ack, General is not chased');
  });

  await test('ack=pending with no ack-requiring notice matches nothing (not everything)', async () => {
    const out = await new MessagesService(
      makePrisma({ rows: baseRows, announcements: [{ id: ANN_A, requiresAck: false }] }).prisma,
    ).list({ ack: 'pending' });
    assert.strictEqual(out.total, 0);
  });

  await test('conversations(): OUT-only chat keeps the partner name, driver chats are drivers, source narrows both', async () => {
    // chatId '111' has two rows: the newest is OUT (its senderName is the
    // admin, so it must NOT name the partner). The inbound row behind it is
    // User U One. chatId '222' belongs to a driver with one inbound trip row.
    const rows = [
      row({ id: 'emp-in-1', chatId: '111', userId: 'u-emp', senderName: 'User U One', text: 'hello from U One', state: 'READ', handledBy: 'GENERAL', receivedAt: new Date('2026-11-10T01:00:00Z') }),
      row({ id: 'adm-out-1', chatId: '111', userId: 'u-admin', senderName: 'The Admin', text: 'admin reply', state: 'READ', direction: 'OUT', handledBy: 'GENERAL', receivedAt: new Date('2026-11-10T02:00:00Z') }),
      row({ id: 'drv-in-1', chatId: '222', driverId: 'd-1', senderName: 'Driver One', text: 'odometer 12345', state: 'NEW', handledBy: 'ODOMETER', receivedAt: new Date('2026-11-10T03:00:00Z') }),
      // chatId '333' has ONLY an OUT row: the partner must still resolve from
      // the linked account behind the chatId (fallbackUser), never the admin.
      row({ id: 'adm-out-2', chatId: '333', userId: 'u-admin', senderName: 'The Admin', text: 'only outbound', state: 'READ', direction: 'OUT', handledBy: 'GENERAL', receivedAt: new Date('2026-11-10T04:00:00Z') }),
    ];
    const svc = new MessagesService(
      makePrisma({
        rows,
        users: [
          { id: 'u-emp', fullName: 'User U One', telegramChatId: '111', employee: { department: { name: 'IT Department' } }, userRoles: [] },
          { id: 'u-admin', fullName: 'The Admin', telegramChatId: '999', employee: null, userRoles: [] },
          { id: 'u-solo', fullName: 'Solo Out', telegramChatId: '333', employee: { department: { name: 'HR Department' } }, userRoles: [] },
        ],
        drivers: [{ id: 'd-1', name: 'Driver One', telegramChatId: '222' }],
      }).prisma,
    );

    const all = await svc.conversations();
    const byChat = new Map<string, any>(all.map((c: any) => [c.chatId, c]));

    const emp = byChat.get('111');
    assert.strictEqual(emp.name, 'User U One', 'newest OUT row names the admin, the partner comes from the inbound row');
    assert.strictEqual(emp.kind, 'user');
    assert.strictEqual(emp.partnerId, 'u-emp');
    assert.strictEqual(emp.subtitle, 'IT Department');
    assert.strictEqual(emp.linked, true);
    assert.strictEqual(emp.preview, 'admin reply', 'preview is the newest row either way');
    assert.strictEqual(emp.total, 2);
    assert.strictEqual(emp.unread, 0);

    const drv = byChat.get('222');
    assert.strictEqual(drv.kind, 'driver', 'a driver chat is marked driver');
    assert.strictEqual(drv.name, 'Driver One');
    assert.strictEqual(drv.partnerId, 'd-1');
    assert.strictEqual(drv.subtitle, 'Driver');
    assert.strictEqual(drv.total, 1);
    assert.strictEqual(drv.unread, 1);
    assert.strictEqual(drv.preview, 'odometer 12345');

    const solo = byChat.get('333');
    assert.strictEqual(solo.name, 'Solo Out', 'OUT-only chat resolves the partner via the chatId link');
    assert.strictEqual(solo.kind, 'user');
    assert.strictEqual(solo.partnerId, 'u-solo');
    assert.strictEqual(solo.linked, true);
    assert.strictEqual(solo.total, 1);
    assert.strictEqual(solo.preview, 'only outbound');

    // source=direct: only direct rows count (announcementId null + GENERAL/
    // ANNOUNCEMENT_REPLY), so the driver with a trip-only row disappears.
    const direct = await svc.conversations({ source: 'direct' });
    assert.deepStrictEqual(direct.map((c: any) => c.chatId).sort(), ['111', '333']);
    assert.strictEqual(direct.find((c: any) => c.chatId === '111').total, 2);
    assert.strictEqual(direct.find((c: any) => c.chatId === '222'), undefined, 'trip-only driver has no direct conversation');

    // source=trips: only trip-flow rows count, so only the driver remains.
    const trips = await svc.conversations({ source: 'trips' });
    assert.deepStrictEqual(trips.map((c: any) => c.chatId), ['222']);
    assert.strictEqual(trips[0].kind, 'driver');
    assert.strictEqual(trips[0].name, 'Driver One');
    assert.strictEqual(trips[0].total, 1);
    assert.strictEqual(trips[0].unread, 1);

    // An unknown source is a 400, same as the other filters.
    await assert.rejects(() => svc.conversations({ source: 'bogus' }), (e: any) => e instanceof BadRequestException && /must be one of/.test(e.message));

    // threads() carries the same list, unfiltered.
    const t = await svc.threads();
    assert.deepStrictEqual(t.conversations.map((c: any) => c.chatId).sort(), ['111', '222', '333']);
  });

  await test('unreadCount(): one number for the tab badge', async () => {
    const out = await new MessagesService(makePrisma({ rows: baseRows }).prisma).unreadCount();
    assert.deepStrictEqual(out, { count: 4 });
  });

  await test('every route requires messages.read (announcements-only caller is refused)', async () => {
    const handlers = ['threads', 'unreadCount', 'list', 'markRead', 'readAll'];
    const controller = new MessagesController({} as any);
    const reflector = {
      getAllAndOverride: (key: string, targets: any[]) => {
        for (const t of targets) {
          const v = Reflect.getMetadata ? Reflect.getMetadata(key, t) : undefined;
          if (v) return v;
        }
        return undefined;
      },
    };
    const guard = new PermissionsGuard(reflector as any, { forUser: async () => ['announcements.read', 'announcements.manage'] } as any);
    const ctx = (handler: string) =>
      ({
        getHandler: () => controller[handler],
        getClass: () => MessagesController,
        switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u-1' } }) }),
      }) as any;

    const required = reflector.getAllAndOverride(PERMISSIONS_KEY, [controller['threads'], MessagesController]);
    assert.deepStrictEqual(required, [PERMISSIONS.MESSAGES_READ], 'declared once at class level, inherited by all');
    for (const h of handlers) {
      await assert.rejects(
        () => guard.canActivate(ctx(h)),
        (e: any) => e instanceof ForbiddenException,
        `${h} must refuse a caller without messages.read`,
      );
    }
    const allowed = new PermissionsGuard(reflector as any, { forUser: async () => [PERMISSIONS.MESSAGES_READ] } as any);
    for (const h of handlers) assert.strictEqual(await allowed.canActivate(ctx(h)), true, `${h} allows messages.read`);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
