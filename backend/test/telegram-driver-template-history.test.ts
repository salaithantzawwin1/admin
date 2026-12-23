/**
 * Driver Messages change log: who changed the wording, when, and restoring
 * the wording that existed before a change.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/telegram-driver-template-history.test.ts
 */
import * as assert from 'node:assert/strict';
import { TelegramConfigService } from '../src/settings/telegram-config.service';
import { DEFAULT_DRIVER_TEMPLATES, DRIVER_TEMPLATES_KEY, DRIVER_TEMPLATES_HISTORY_KEY } from '../src/settings/driver-templates';

let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.error('  ✗ ' + name + '\n    ' + (e instanceof Error ? e.stack : e));
  }
}

function build() {
  const store = new Map<string, string>();
  const audits: any[] = [];
  const prisma: any = {
    systemSetting: {
      findMany: async () => [...store.entries()].map(([key, value]) => ({ key, value })),
      findUnique: async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
      upsert: async ({ where, create, update }: any) => {
        const value = update?.value ?? create?.value;
        store.set(where.key, value);
        return { key: where.key, value };
      },
    },
    user: {
      findUnique: async () => ({ fullName: 'Daw Admin' }),
    },
  };
  const audit: any = { log: async (e: any) => audits.push(e) };
  const telegram: any = { invalidateConfig: () => undefined };
  const svc = new TelegramConfigService(prisma, audit, telegram);
  return { svc, store, audits };
}

async function main() {
  console.log('telegram-driver-template-history');

  await test('a save records who/when/changed fields and the wording before the change', async () => {
    const { svc, store } = build();
    await svc.setConfig({ driverTemplates: { driverBindInvalid: 'NEW-BIND {name}' } } as any, { userId: 'u-1', username: 'admin' });
    const hist = await svc.getDriverTemplateHistory();
    assert.strictEqual(hist.length, 1, 'one history entry');
    assert.strictEqual(hist[0].by, 'Daw Admin', 'full name shown');
    assert.strictEqual(hist[0].byUsername, 'admin');
    assert.ok(hist[0].at, 'timestamp');
    assert.deepStrictEqual(hist[0].changed, ['driverBindInvalid'], 'changed field listed');
    assert.strictEqual(hist[0].before.driverBindInvalid, DEFAULT_DRIVER_TEMPLATES.driverBindInvalid, 'before snapshot kept');
    assert.ok(store.has(DRIVER_TEMPLATES_KEY), 'templates saved');
    assert.ok(store.has(DRIVER_TEMPLATES_HISTORY_KEY), 'history row saved');
  });

  await test('an unchanged save adds no history entry', async () => {
    const { svc } = build();
    await svc.setConfig({ driverTemplates: { driverBindInvalid: 'SAME' } } as any, { userId: 'u-1', username: 'admin' });
    await svc.setConfig({ driverTemplates: { driverBindInvalid: 'SAME' } } as any, { userId: 'u-1', username: 'admin' });
    const hist = await svc.getDriverTemplateHistory();
    assert.strictEqual(hist.length, 1, 'second identical save not logged');
  });

  await test('restore puts back the wording before that change and logs the restore', async () => {
    const { svc, audits } = build();
    const actor = { userId: 'u-1', username: 'admin' };
    await svc.setConfig({ driverTemplates: { driverBindInvalid: 'FIRST' } } as any, actor);
    await svc.setConfig({ driverTemplates: { driverBindInvalid: 'SECOND' } } as any, actor);
    let hist = await svc.getDriverTemplateHistory();
    assert.strictEqual(hist.length, 2);
    const newest = hist[0];
    assert.strictEqual(newest.before.driverBindInvalid, 'FIRST', 'newest entry remembers FIRST');

    const res = await svc.restoreDriverTemplateVersion(newest.id, { userId: 'u-2', username: 'admin2' });
    assert.strictEqual(res.config.driverTemplates.driverBindInvalid, 'FIRST', 'wording restored to FIRST, not defaults');
    assert.strictEqual(res.history.length, 3, 'restore is logged as a new change');
    assert.strictEqual(res.history[0].restoredFrom, newest.id, 'history points at the restored version');
    assert.strictEqual(res.history[0].by, 'Daw Admin');
    assert.ok(audits.some((a) => a.action === 'TELEGRAM_DRIVER_TEMPLATES_RESTORED'), 'restore audited');
    hist = await svc.getDriverTemplateHistory();
    assert.strictEqual(hist[0].restoredFrom, newest.id, 'stored history keeps the restore entry');
    assert.strictEqual(hist[1].before.driverBindInvalid, 'FIRST', 'older entry untouched');
  });

  await test('restoring again from the original entry still returns the original default wording', async () => {
    const { svc } = build();
    const actor = { userId: 'u-1', username: 'admin' };
    await svc.setConfig({ driverTemplates: { driverBindInvalid: 'FIRST' } } as any, actor);
    const hist = await svc.getDriverTemplateHistory();
    const res = await svc.restoreDriverTemplateVersion(hist[0].id, { userId: 'u-2', username: 'admin2' });
    assert.strictEqual(res.config.driverTemplates.driverBindInvalid, DEFAULT_DRIVER_TEMPLATES.driverBindInvalid);
  });

  await test('unknown history id is refused', async () => {
    const { svc } = build();
    await assert.rejects(() => svc.restoreDriverTemplateVersion('nope', { userId: 'u-1', username: 'admin' }), /not found/);
  });

  await test('history keeps only the newest 30 changes', async () => {
    const { svc } = build();
    for (let i = 0; i < 32; i++) {
      await svc.setConfig({ driverTemplates: { driverBindInvalid: 'V' + i } } as any, { userId: 'u-1', username: 'admin' });
    }
    const hist = await svc.getDriverTemplateHistory();
    assert.strictEqual(hist.length, 30, 'capped at 30');
    assert.strictEqual(hist[0].before.driverBindInvalid, 'V30', 'newest first');
  });

  console.log(`\ntelegram-driver-template-history: ${passed} passed`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
