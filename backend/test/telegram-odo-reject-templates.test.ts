/**
 * Driver odometer-refusal wording is editable in Settings → Telegram (sysadmin):
 *  - the default text is byte-identical to the hard-coded Burmese sentences
 *    CAR-202612-0036 shipped with (BACK below departure, READY below last
 *    return, generic refusal) — storage must not change the wording;
 *  - a saved template (system_settings `telegram.odo_reject.templates`) is what
 *    the driver receives: {stage} {km} {startKm} {lastReturnKm} {lastReturnDate}
 *    {reason} are filled, unknown placeholders stay visible;
 *  - TelegramConfigService normalises (blank/missing → default) and persists
 *    merges, and the Settings DTO carries the nested odoReject object.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/telegram-odo-reject-templates.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.stack : e}`);
      console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
    });
}

const { TelegramService } = require('../src/telegram/telegram.service');
const { TelegramConfigService } = require('../src/settings/telegram-config.service');
const {
  DEFAULT_ODO_REJECT_TEMPLATES,
  ODO_REJECT_KEY,
  fillTemplate,
} = require('../src/settings/odo-reject-templates');
const { DEFAULT_DRIVER_TEMPLATES, normalizeDriverTemplates } = require('../src/settings/driver-templates');

const BACK_REASON = 'Return reading (342,329 km) cannot be less than the departure reading (342,423 km)';
const READY_REASON = 'Departure reading (235,211 km) is below the last recorded return of ABC-123 (253,195 km on 2026-12-05) — check the number, or correct that earlier entry first';

const EXPECTED_BACK = "⚠️ End (ရုံးပြန်ရောက်) Kilo 342,329 km ကို မှတ်တမ်းတင် မရပါ\nStart Kilo က \"342,423 km\" ဖြစ်ပြီး END Kilo က \"342,329 km\" ဖြစ်နေလို့ END Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n(Return reading (342,329 km) cannot be less than the departure reading (342,423 km))";

const EXPECTED_READY = "⚠️ Start (ထွက်ခွာ) Kilo 235,211 km ကို မှတ်တမ်းတင် မရပါ\nဒီကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားတဲ့ ပြန်ရောက် Kilo က \"253,195 km\" (2026-12-05) ဖြစ်လို့ Start Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel\n(Departure reading (235,211 km) is below the last recorded return of ABC-123 (253,195 km on 2026-12-05) — check the number, or correct that earlier entry first)";

const EXPECTED_GENERIC = "⚠️ End (ရုံးပြန်ရောက်) Kilo 100 km ကို မှတ်တမ်းတင် မရပါ — Attach a photo of the odometer\nဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ သို့မဟုတ် /cancel";

(async () => {
  const svc: any = Object.create(TelegramService.prototype);

  await test('default wording is unchanged (BACK below departure, CAR-202612-0036)', async () => {
    const t = svc.odoRejectedText('BACK', 342329, BACK_REASON);
    assert.strictEqual(t, EXPECTED_BACK);
  });

  await test('default wording is unchanged (READY below last return)', async () => {
    const t = svc.odoRejectedText('READY', 235211, READY_REASON);
    assert.strictEqual(t, EXPECTED_READY);
  });

  await test('default wording is unchanged (generic refusal)', async () => {
    const t = svc.odoRejectedText('BACK', 100, 'Attach a photo of the odometer');
    assert.strictEqual(t, EXPECTED_GENERIC);
  });

  await test('a saved template replaces the wording, placeholders filled, unknown kept visible', async () => {
    const custom = {
      rejectBelowDeparture: 'NOTICE {stage} {km} vs {startKm} {reason} {bogus}',
      rejectGeneric: 'GEN {km} {reason}',
    };
    const t = svc.odoRejectedText('BACK', 342329, BACK_REASON, custom);
    assert.strictEqual(t, `NOTICE End (ရုံးပြန်ရောက်) 342,329 vs 342,423 ${BACK_REASON} {bogus}`);
    const g = svc.odoRejectedText('BACK', 100, 'Attach a photo of the odometer', custom);
    assert.strictEqual(g, 'GEN 100 Attach a photo of the odometer');
    // fillTemplate leaves an unknown slot untouched (a typo must stay visible)
    assert.strictEqual(fillTemplate('x {km} {nope}', { km: '1' }), 'x 1 {nope}');
  });

  await test('blank/missing template fields fall back to the defaults', async () => {
    assert.deepStrictEqual(normalizeDriverTemplates({ rejectBelowDeparture: '   ', rejectGeneric: '' }), DEFAULT_DRIVER_TEMPLATES);
    assert.strictEqual(normalizeDriverTemplates({ rejectBelowDeparture: 'X' }).rejectBelowDeparture, 'X');
    assert.strictEqual(normalizeDriverTemplates({ rejectBelowDeparture: 'X' }).rejectBelowLastReturn, DEFAULT_DRIVER_TEMPLATES.rejectBelowLastReturn);
    assert.strictEqual(normalizeDriverTemplates({ rejectSamePhotoCar: 'SAME {km}' }).rejectSamePhotoCar, 'SAME {km}');
    assert.ok(DEFAULT_DRIVER_TEMPLATES.rejectSamePhotoCar.includes('{km}'), 'same-photo default wording');
  });

  await test('TelegramConfigService persists a merge and returns the effective wording', async () => {
    const store = new Map<string, string>();
    const prisma: any = {
      systemSetting: {
        findMany: async ({ where }: any) => {
          const keys = where.key.in as string[];
          return keys.filter((k) => store.has(k)).map((k) => ({ key: k, value: store.get(k) }));
        },
        findUnique: async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null),
        upsert: async ({ where, create }: any) => { store.set(where.key, create.value); },
      },
    };
    const cfg: any = Object.create(TelegramConfigService.prototype);
    cfg.prisma = prisma;
    cfg.audit = { log: async () => undefined };
    cfg.telegram = { invalidateConfig: () => undefined };

    // nothing stored → built-in wording
    const emptyCfg = await cfg.getConfig();
    assert.deepStrictEqual(emptyCfg.driverTemplates, DEFAULT_DRIVER_TEMPLATES);
    assert.deepStrictEqual(emptyCfg.odoReject, DEFAULT_ODO_REJECT_TEMPLATES);

    // save only one field → the other keeps the current (default) text; stored as one JSON row
    const saved = await cfg.setConfig(
      { odoReject: { belowDeparture: 'MINE {km}' } },
      { userId: 'u-1', username: 'sysadmin' },
    );
    assert.strictEqual(saved.odoReject.belowDeparture, 'MINE {km}');
    assert.strictEqual(saved.odoReject.samePhoto, DEFAULT_ODO_REJECT_TEMPLATES.samePhoto);
    assert.strictEqual(saved.odoReject.generic, DEFAULT_ODO_REJECT_TEMPLATES.generic);
    assert.ok(!store.has(ODO_REJECT_KEY), 'legacy row no longer written');
    const row = JSON.parse(store.get('telegram.driver.templates') as string);
    assert.strictEqual(row.rejectBelowDeparture, 'MINE {km}');
    assert.strictEqual(saved.driverTemplates.rejectBelowDeparture, 'MINE {km}');
    assert.strictEqual(saved.driverTemplates.rejectGeneric, DEFAULT_ODO_REJECT_TEMPLATES.generic);
    const driverEffective = await cfg.getDriverTemplates();
    assert.strictEqual(svc.odoRejectedText('BACK', 342329, BACK_REASON, driverEffective), 'MINE 342,329');
    assert.strictEqual(svc.odoRejectedText('BACK', 100, 'Attach a photo of the odometer', driverEffective), EXPECTED_GENERIC);

    // an empty patch does not clobber the saved wording, and the driver gets it verbatim
    await cfg.setConfig({}, { userId: 'u-1', username: 'sysadmin' });
    const effective = (await cfg.getConfig()).odoReject;
    assert.strictEqual(effective.belowDeparture, 'MINE {km}');
    const msg = svc.odoRejectedText('BACK', 342329, BACK_REASON, await cfg.getDriverTemplates());
    assert.strictEqual(msg, `MINE 342,329`);
  });

  await test('source pins: Driver Messages UI edits + saves the templates (moved from Telegram tab); DTO carries the nested object', async () => {
    const candidates = [
      process.env.FRONTEND_SRC,
      path.join(__dirname, '../../frontend/src'),
      '/fe/src',
    ].filter(Boolean) as string[];
    let settingsSrc = '';
    for (const c of candidates) {
      try { settingsSrc = fs.readFileSync(path.join(c, 'pages/Settings.tsx'), 'utf8'); break; } catch { /* next */ }
    }
    assert.ok(settingsSrc, 'Settings.tsx found');
    // the refusal fields now live in the Driver Messages groups (not the Telegram tab)
    for (const key of ['rejectBelowDeparture', 'rejectBelowLastReturn', 'rejectGeneric', 'rejectSamePhotoCar']) {
      assert.ok(settingsSrc.includes("['" + key + "'"), 'driver-messages field ' + key);
    }
    assert.ok(!settingsSrc.includes('settings-odo-reject-below'), 'Telegram-tab textarea removed');
    assert.ok(settingsSrc.includes('driverTemplates: tgCfg.driverTemplates'), 'driver-messages save sends the templates');

    const ctrl = fs.readFileSync(path.join(__dirname, '../src/settings/settings.controller.ts'), 'utf8');
    assert.ok(ctrl.includes('samePhoto?: string'), 'DTO carries samePhoto');
    assert.ok(ctrl.includes('class OdoRejectDto'), 'OdoRejectDto');
    assert.ok(ctrl.includes('@ValidateNested()') && ctrl.includes('odoReject?: OdoRejectDto'), 'DTO nested odoReject');

    const tg = fs.readFileSync(path.join(__dirname, '../src/telegram/telegram.service.ts'), 'utf8');
    assert.ok(tg.includes('await this.driverTemplates()'), 'reply path loads saved driver templates');
    assert.ok(tg.includes('rejectBelowDeparture'), 'reply path reads refusal wording from driver templates');
    assert.ok(!tg.includes('odoRejectTemplates()'), 'dead legacy loader removed');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
