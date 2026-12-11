/**
 * Editable driver Telegram wording (Settings -> Driver Messages).
 *
 * Pins:
 *  1. Built-in defaults are byte-identical to the hard-coded sentences.
 *  2. A saved template fills {docNumber}/{km}/{reason} etc.
 *  3. Blank/missing fields fall back to the default (never empty).
 *  4. TelegramConfigService persists/merges driverTemplates (mock prisma).
 *  5. Source pins: telegram.service + ferry service read via driverTemplates()/tpl().
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_DRIVER_TEMPLATES, normalizeDriverTemplates } from '../src/settings/driver-templates';
import { fillTemplate } from '../src/settings/odo-reject-templates';
import { TelegramConfigService } from '../src/settings/telegram-config.service';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { console.error('  FAIL - ' + name + '\n    ' + (e as Error).message); process.exitCode = 1; }
}

const EXPECTED_ASK_READY =
  '🚦 Ready — CAR-202612-0036\nခရီးမစရသေးပါ — ကားမထွက်ခွာမီ odometer (ကီလိုမီတာ) ဓာတ်ပုံကို ဒီ chat ထဲ ပို့ပါ 📷\n(ဓာတ်ပုံ + ဂဏန်း နှစ်ခုလုံး ပြီးမှ "Ready" မှတ်တမ်းတင်မည်)';
const EXPECTED_RECORD_BACK =
  '✅ Odometer 342,429 km မှတ်တမ်းတင်ပြီး — ကျေးဇူးတင်ပါသည်\n🏁 ရုံးပြန်ရောက် မှတ်တမ်းတင်ပြီး (Back at Office)';

async function main() {
  await test('defaults: askReadyHead fills {docNumber} byte-identically', () => {
    const t = fillTemplate(DEFAULT_DRIVER_TEMPLATES.askReadyHead, { docNumber: 'CAR-202612-0036' });
    assert.strictEqual(t, EXPECTED_ASK_READY);
  });

  await test('defaults: recordSuccessBack matches CAR-202612-0036 wording', () => {
    const t = fillTemplate(DEFAULT_DRIVER_TEMPLATES.recordSuccessBack, { km: '342,429' });
    assert.strictEqual(t, EXPECTED_RECORD_BACK);
  });

  await test('custom template fills placeholders, unknown stays visible', () => {
    const t = fillTemplate('PROBE {docNumber} {km} {bogus}', { docNumber: 'X', km: '1' });
    assert.strictEqual(t, 'PROBE X 1 {bogus}');
  });

  await test('normalize: blank/missing fields fall back to defaults', () => {
    const n = normalizeDriverTemplates({ askReadyHead: '   ', ferryNoCars: '' });
    assert.strictEqual(n.askReadyHead, DEFAULT_DRIVER_TEMPLATES.askReadyHead);
    assert.strictEqual(n.ferryNoCars, DEFAULT_DRIVER_TEMPLATES.ferryNoCars);
    assert.strictEqual(n.recordSuccessBack, DEFAULT_DRIVER_TEMPLATES.recordSuccessBack);
  });

  await test('normalize: a real override wins, others stay default', () => {
    const n = normalizeDriverTemplates({ ferryNoCars: 'CUSTOM-NOCARS' });
    assert.strictEqual(n.ferryNoCars, 'CUSTOM-NOCARS');
    assert.strictEqual(n.ferryAskPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto);
  });

  await test('config service persists + merges driverTemplates (mock store)', async () => {
    const store = new Map<string, string>();
    const audits: any[] = [];
    const prisma: any = {
      systemSetting: {
        findMany: async () => [...store.entries()].map(([key, value]) => ({ key, value })),
        findUnique: async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
        upsert: async ({ where, create, update }: any) => {
          const v = update?.value ?? create?.value;
          store.set(where.key, v);
          return { key: where.key, value: v };
        },
      },
    };
    const audit: any = { log: async (e: any) => audits.push(e) };
    const telegram: any = { invalidateConfig: () => undefined };
    const svc = new TelegramConfigService(prisma, audit, telegram);

    const before = await svc.getConfig();
    assert.strictEqual(before.driverTemplates.ferryNoCars, DEFAULT_DRIVER_TEMPLATES.ferryNoCars);

    await svc.setConfig({ enabled: true, driverTemplates: { ferryNoCars: 'CUSTOM-NOCARS', askReadyHead: 'CUSTOM-READY {docNumber}' } } as any, 'sysadmin-1');
    const after = await svc.getConfig();
    assert.strictEqual(after.driverTemplates.ferryNoCars, 'CUSTOM-NOCARS');
    assert.strictEqual(after.driverTemplates.askReadyHead, 'CUSTOM-READY {docNumber}');
    assert.strictEqual(after.driverTemplates.ferryAskPhoto, DEFAULT_DRIVER_TEMPLATES.ferryAskPhoto);
    assert.ok(store.has('telegram.driver.templates'), 'row persisted');
    const auditRow = audits.find((a) => a.action === 'TELEGRAM_CONFIG_UPDATED');
    assert.ok(auditRow, 'audit written');
    assert.strictEqual(auditRow.newValue.driverTemplates.ferryNoCars, 'CUSTOM-NOCARS');
  });

  await test('source pins: both services resolve wording via the template loaders', () => {
    const dir = path.join(__dirname, '..', 'src');
    const tg = fs.readFileSync(path.join(dir, 'telegram', 'telegram.service.ts'), 'utf8');
    const ferry = fs.readFileSync(path.join(dir, 'cars', 'ferry-telegram.service.ts'), 'utf8');
    assert.ok(tg.includes('driverTemplates()'), 'telegram loader present');
    assert.ok(tg.includes('DRIVER_TEMPLATES_KEY'), 'telegram reads the settings key');
    assert.ok(ferry.includes('DRIVER_TEMPLATES_KEY'), 'ferry reads the settings key');
    // the assignment card layout must NOT be template-driven (data shape, pinned by assign-e2e)
    assert.ok(tg.includes('assignmentBody'), 'assignment body untouched');
  });

  console.log(`\ntelegram-driver-messages-templates: ${passed} passed`);
  if (process.exitCode) throw new Error('failures above');
}

main().catch((e) => { console.error(e); process.exit(1); });
