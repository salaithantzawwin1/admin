/**
 * Driver odometer-refusal wording is editable in Settings → Telegram (sysadmin):
 *  - the P4 default text asks for a new number + new dashboard photo (a
 *    rejected pending capture is cleared, so the old photo can never be reused);
 *    storage must not change the wording;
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
const { driverFerryReason, driverOdoRejectReason } = require('../src/settings/driver-error-messages');

const BACK_REASON = 'Return reading (342,329 km) cannot be less than the departure reading (342,423 km)';
const READY_REASON = 'Departure reading (235,211 km) is below the last recorded return of ABC-123 (253,195 km on 2026-12-05) — check the number, or correct that earlier entry first';

const EXPECTED_BACK = `⚠️ ပြန်ရောက် odometer ဂဏန်း 342,329 km ကို မှတ်တမ်းမတင်နိုင်ပါ
စထွက်ချိန် odometer ဂဏန်းက "342,423 km" ဖြစ်နေသဖြင့် ပြန်ရောက် ဂဏန်း 342,329 km သည် စထွက်ချိန်ထက် နည်းနေပါသည်။
မှန်သော ပြန်ရောက် odometer ဂဏန်းအသစ်နှင့် ဒက်ရှ်ဘုတ် ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။ ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။
(ပယ်ဖျက်ရန် /cancel ဟု ရိုက်ပါ)`;

const EXPECTED_READY = `⚠️ နောက်ဆုံး Odometer ဂဏန်းက 253,195 ဖြစ်ပါသည်။
🚗 Vehicle ABC-123
အခု ပို့ထားတာက 235,211 ဖြစ်ပြီး 253,195 ထက် နည်းနေပါသည်။
ဒီဟာကို မှန်လား အရင် စစ်ပေးပါ။ ပြီးရင် လက်ရှိ Odometer Photo ကို ပို့ပေးပါ။`;

const PREVIOUS_READY_DEFAULT = `⚠️ စထွက်ချိန် odometer ဂဏန်း {km} km ကို မှတ်တမ်းမတင်နိုင်ပါ
ကားရဲ့ နောက်ဆုံး မှတ်တမ်းတင်ထားသော ပြန်ရောက် odometer ဂဏန်းက "{lastReturnKm} km" ({lastReturnDate}) ဖြစ်သဖြင့် စထွက်ချိန် ဂဏန်း {km} km သည် ၎င်းထက် နည်းနေပါသည်။
မှန်သော စထွက်ချိန် odometer ဂဏန်းအသစ်နှင့် ဒက်ရှ်ဘုတ် ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။ ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။
(Administration က ယခင်မှတ်တမ်းကို ပြင်ရန် လိုပါက အကြောင်းကြားပါ — ပယ်ဖျက်ရန် /cancel)`;

const EXPECTED_GENERIC = `⚠️ ပြန်ရောက်ချိန် odometer ဂဏန်း 100 km ကို မှတ်တမ်းမတင်နိုင်ပါ — odometer ဓာတ်ပုံကို ပူးတွဲပို့ပါ။
မှန်သော ဂဏန်းအသစ်နှင့် odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ — ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။ ပယ်ဖျက်ရန် /cancel`;

(async () => {
  const svc: any = Object.create(TelegramService.prototype);

  await test('default wording is unchanged (BACK below departure, CAR-202612-0036)', async () => {
    const t = svc.odoRejectedText('BACK', 342329, BACK_REASON);
    assert.strictEqual(t, EXPECTED_BACK);
  });

  await test('default wording names the Vehicle Number and both numbers (READY below last return)', async () => {
    const t = svc.odoRejectedText('READY', 235211, READY_REASON);
    assert.strictEqual(t, EXPECTED_READY);
    assert.ok(t.includes('Vehicle ABC-123'), t);
    assert.ok(t.includes('253,195') && t.includes('235,211'), t);
  });

  await test('saved below-last-return wording replaces the default; {last} aliases {lastReturnKm}', async () => {
    const custom = { rejectBelowLastReturn: 'CAR {vehicleNo}: last {last} vs sent {km} on {lastReturnDate}' };
    assert.strictEqual(svc.odoRejectedText('READY', 235211, READY_REASON, custom), 'CAR ABC-123: last 253,195 vs sent 235,211 on 2026-12-05');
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
    assert.ok(t.startsWith('NOTICE ပြန်ရောက်ချိန် 342,329 vs 342,423 '), t);
    assert.ok(t.includes('ပြန်ရောက် odometer ဂဏန်း 342,329 km သည် စထွက်ချိန် odometer ဂဏန်း 342,423 km ထက် နည်းနေပါသည်'), t);
    assert.ok(t.endsWith(' {bogus}'), t);
    assert.ok(!t.includes('Return reading'), t);
    const g = svc.odoRejectedText('BACK', 100, 'Attach a photo of the odometer', custom);
    assert.strictEqual(g, 'GEN 100 odometer ဓာတ်ပုံကို ပူးတွဲပို့ပါ။');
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

  await test('legacy saved refusal/English defaults are upgraded at read time without a DB write', async () => {
    // Production's saved row still holds the pre-P4 wording (photo kept, retype number only)
    // and old English ferry sentence. normalize/merge must replace only those legacy shapes.
    const legacySaved = {
      rejectBelowLastReturn: PREVIOUS_READY_DEFAULT,
      rejectBelowDeparture: `⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ
Start Kilo က "{startKm} km" ဖြစ်ပြီး END Kilo က "{km} km" ဖြစ်နေလို့ END Kilo ကို စစ်ပြီး ပြန်ပို့ပါ။
ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းသာ ပြန်ရိုက်ထည့်ပါ (ဥပမာ: 342500) သို့မဟုတ် /cancel
({reason})`,
      rejectGeneric: `⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ — {reason}
ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ သို့မဟုတ် /cancel`,
      rejectRetryPrompt: '⚠️ {reason} — ဂဏန်း ပြန်ရိုက်ပါ သို့မဟုတ် /cancel',
      rejectSamePhotoCar: `⚠️ {stage} Kilo {km} km ကို မှတ်တမ်းတင် မရပါ
ပို့လိုက်တဲ့ ဓာတ်ပုံက အခြားတစ်ဖက်က ဖတ်ထားတဲ့ ပုံနှင့် တူနေပါတယ် — ပုံအသစ် ပြန်ရိုက်ပို့ပါ။
({reason})`,
      ferryReturnPhotoMissing: '(return photo not on file — Administration may ask for it later)',
      nextTripBlockedToast: '⛔ {doc} ခရီးစဉ် မပြီးသေးပါ — Back at Office အရင်လုပ်ပါ',
    } as any;
    const eff = normalizeDriverTemplates(legacySaved) as any;
    assert.strictEqual(eff.rejectBelowLastReturn, DEFAULT_DRIVER_TEMPLATES.rejectBelowLastReturn);
    assert.strictEqual(eff.rejectBelowDeparture, DEFAULT_DRIVER_TEMPLATES.rejectBelowDeparture);
    assert.strictEqual(eff.rejectGeneric, DEFAULT_DRIVER_TEMPLATES.rejectGeneric);
    assert.strictEqual(eff.rejectRetryPrompt, DEFAULT_DRIVER_TEMPLATES.rejectRetryPrompt);
    assert.strictEqual(eff.rejectSamePhotoCar, DEFAULT_DRIVER_TEMPLATES.rejectSamePhotoCar);
    assert.strictEqual(eff.ferryReturnPhotoMissing, DEFAULT_DRIVER_TEMPLATES.ferryReturnPhotoMissing);
    assert.strictEqual(eff.nextTripBlockedToast, DEFAULT_DRIVER_TEMPLATES.nextTripBlockedToast);
    assert.strictEqual(normalizeDriverTemplates({ issueAskLocation: 'MY-CUSTOM {location}' }).issueAskLocation, 'MY-CUSTOM {location}', 'genuine custom wording is preserved');
    const t = svc.odoRejectedText('BACK', 342329, BACK_REASON, eff);
    assert.ok(t.includes('ဓာတ်ပုံအသစ်'), t);
    assert.ok(!t.includes('ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ'), t);
    assert.ok(!t.includes('Start Kilo'), t);
  });

  await test('driver rejection copy is Burmese while the audit/Admin reason stays English and visible', async () => {
    const tg = fs.readFileSync(path.join(__dirname, '../src/telegram/telegram.service.ts'), 'utf8');
    assert.ok(tg.includes('await this.auditOdoRejection(assignmentId, pending.stage, km, reason)'), 'raw English reason still audited');
    assert.ok(tg.includes('reason: driverOdoRejectReason(reason)'), 'driver copy gets Burmese reason');
    assert.ok(tg.includes('await this.auditOdoRejection(pending.assignmentId, pending.stage, km, reason)'), 'text-path rejection still audited raw');
    const candidates = [process.env.FRONTEND_SRC, path.join(__dirname, '../../frontend/src'), '/fe/src'].filter(Boolean) as string[];
    let panel = '';
    for (const c of candidates) {
      try { panel = fs.readFileSync(path.join(c, 'components/CarPanel.tsx'), 'utf8'); break; } catch { /* next */ }
    }
    assert.ok(panel, 'CarPanel.tsx found');
    assert.ok(panel.includes("Driver's ${label.toLowerCase()}${km} was rejected — not recorded"), 'Admin panel keeps the rejection line');
    assert.ok(panel.includes('note: e.reason || undefined'), 'Admin panel keeps the English audit reason note');
    const t = svc.odoRejectedText('BACK', 342329, BACK_REASON);
    assert.ok(!t.includes('Return reading (342,329 km)'), 'driver message does not leak the English guard');
    assert.ok(t.includes('342,329 km') && t.includes('342,423 km'), 'driver message keeps the exact numbers');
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

  await test('RC-15: photo size refusal shows the actual size and the 200 px / 80,000 px rule', async () => {
    const reason = 'The odometer photo is too small (this one is 96×96 px) — it must be at least 200 px on the short edge and 80,000 total pixels';
    for (const fn of [driverFerryReason, driverOdoRejectReason]) {
      const t = fn(reason);
      assert.ok(t.includes('96×96 px'), 'shows actual size: ' + t);
      assert.ok(t.includes('200 px') && t.includes('80,000'), 'shows the rule: ' + t);
      assert.ok(t.includes('ဓာတ်ပုံအသစ်'), 'asks for a new photo');
    }
    const tiny = driverFerryReason('That image is too small to be an odometer photo (3 KB) — send the dashboard picture itself, not a thumbnail or a test image');
    assert.ok(tiny.includes('3 KB') && tiny.includes('10 KB') && tiny.includes('200 px') && tiny.includes('80,000'), tiny);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
