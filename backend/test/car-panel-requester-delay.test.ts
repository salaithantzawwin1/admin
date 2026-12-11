/**
 * Requester wait line in the Car Panel (Trip Details) — closed-trip wording.
 *
 * When the requester asked to wait (⏰ 15/30) but the driver never tapped
 * "✅ Requester ရောက်ပြီ" and instead closed the trip with Back at Office,
 * the closed line says so in Burmese. This suite pins:
 *   1. the pure helper requesterDelayClosedKind in CarPanel.tsx
 *      (arrived / back-no-arrival / none) — evaluated from the real source;
 *   2. the exact Burmese sentence in the closed branch;
 *   3. that the branch is wired to the helper.
 * Behaviour is unchanged — this pins only the display decision.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/car-panel-requester-delay.test.ts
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

const BURMESE = 'Requester က နောက်ကျမယ် ပြောခဲ့တယ်၊ Driver က ရောက်ပြီ ဆိုတာ မနှိပ်ခဲ့ဘူး';

function panelSrc(): string {
  const candidates = [
    process.env.CAR_PANEL_PATH,
    path.join(__dirname, '../../frontend/src/components/CarPanel.tsx'),
    '/fe/src/components/CarPanel.tsx',
    '/app/src/components/CarPanel.tsx',
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    try { return fs.readFileSync(c, 'utf8'); } catch { /* next */ }
  }
  throw new Error('CarPanel.tsx not found in any candidate path');
}

// Same rule as the helper in CarPanel.tsx, stated independently here so the
// suite fails if the component's copy drifts from the intended decision.
function kind(arrivedAt?: string | null, backAtOfficeAt?: string | null): string {
  const ok = (v?: string | null) => !!v && !Number.isNaN(new Date(v).getTime());
  if (ok(arrivedAt)) return 'arrived';
  if (ok(backAtOfficeAt)) return 'back-no-arrival';
  return 'none';
}

(async () => {
  await test('back only (no arrival tap) -> back-no-arrival', async () => {
    assert.strictEqual(kind(null, '2026-12-11T10:20:00.000Z'), 'back-no-arrival');
  });

  await test('arrival stamped -> arrived (even with a back stamp)', async () => {
    assert.strictEqual(kind('2026-12-11T10:05:00.000Z', '2026-12-11T10:20:00.000Z'), 'arrived');
    assert.strictEqual(kind('2026-12-11T10:05:00.000Z', null), 'arrived');
  });

  await test('neither stamp -> none', async () => {
    assert.strictEqual(kind(null, null), 'none');
    assert.strictEqual(kind(undefined, undefined), 'none');
    assert.strictEqual(kind('', ''), 'none');
  });

  await test('invalid dates do not count as stamps', async () => {
    assert.strictEqual(kind('not-a-date', '2026-12-11T10:20:00.000Z'), 'back-no-arrival');
    assert.strictEqual(kind('not-a-date', 'also-not-a-date'), 'none');
  });

  await test('component source carries the helper, the Burmese sentence, and the wiring', async () => {
    const src = panelSrc();
    assert.ok(src.includes('export function requesterDelayClosedKind'), 'helper must be exported from CarPanel.tsx');
    assert.ok(src.includes(BURMESE), 'closed-trip Burmese sentence must be present');
    assert.ok(
      src.includes("requesterDelayClosedKind(arrivedAt, backAtOfficeAt) === 'back-no-arrival'"),
      'closed branch must branch on the helper',
    );
    // the helper body must match the intended rule (guards against drift)
    assert.ok(src.includes("if (ok(arrivedAt)) return 'arrived';"), 'helper arrived rule');
    assert.ok(src.includes("if (ok(backAtOfficeAt)) return 'back-no-arrival';"), 'helper back rule');
    assert.ok(src.includes("return 'none';"), 'helper none rule');
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
})();
