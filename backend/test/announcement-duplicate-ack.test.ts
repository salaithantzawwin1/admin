/**
 * Duplicating an announcement must keep the acknowledgement choice.
 *
 * A Normal notice can opt in to the Acknowledged button (`requiresAck`). It used
 * to be dropped by `duplicate()` because the copy called `create()` without it,
 * so a duplicate of an ack-required Normal notice silently lost the button.
 * Non-Normal priorities stay forced on by `create()`.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/announcement-duplicate-ack.test.ts
 */
const assert = require('assert');
const { AnnouncementsService } = require('../src/announcements/announcements.service');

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

const SRC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function makeDuplicateService(opts: { priority: string; requiresAck: boolean }) {
  const prisma: any = {
    announcement: {
      findUnique: async () => ({
        id: SRC,
        code: 'ANN-2',
        title: 'Power cut',
        content: '<p>Hello</p>',
        category: 'GENERAL',
        priority: opts.priority,
        requiresAck: opts.requiresAck,
        status: 'DRAFT',
        targets: [{ targetType: 'ALL', targetId: null }],
      }),
      create: async (a: any) => {
        prisma.__created = a;
        return {
          id: DST,
          code: null,
          title: a.data.title,
          priority: a.data.priority,
          requiresAck: a.data.requiresAck,
          status: a.data.status,
        };
      },
    },
    attachment: { findMany: async () => [], create: async () => ({}) },
  };
  const audit = { log: async () => ({}) };
  return { svc: new AnnouncementsService(prisma, {} as any, {} as any, audit as any, {} as any), prisma };
}

async function main() {
  console.log('announcement duplicate acknowledgement');
  const ACTOR = { userId: 'u-9', username: 'admin' };

  await test('duplicate(): Normal notice with acknowledgement ON keeps requiresAck=true', async () => {
    const { svc, prisma } = makeDuplicateService({ priority: 'NORMAL', requiresAck: true });
    const copy = await svc.duplicate(SRC, ACTOR);
    assert.strictEqual(prisma.__created.data.requiresAck, true);
    assert.strictEqual(copy.requiresAck, true);
  });

  await test('duplicate(): Normal notice with acknowledgement OFF stays off', async () => {
    const { svc, prisma } = makeDuplicateService({ priority: 'NORMAL', requiresAck: false });
    const copy = await svc.duplicate(SRC, ACTOR);
    assert.strictEqual(prisma.__created.data.requiresAck, false);
    assert.strictEqual(copy.requiresAck, false);
  });

  await test('duplicate(): Important notice still requires acknowledgement', async () => {
    const { svc, prisma } = makeDuplicateService({ priority: 'IMPORTANT', requiresAck: false });
    const copy = await svc.duplicate(SRC, ACTOR);
    assert.strictEqual(prisma.__created.data.requiresAck, true);
    assert.strictEqual(copy.requiresAck, true);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
