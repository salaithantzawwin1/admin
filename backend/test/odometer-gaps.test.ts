/**
 * Odometer gaps — the rule that decides which distance between two readings of
 * one car is unaccounted for.
 *
 * Ferry trips and car assignments both write readings on the same counter. The
 * only distance a trip accounts for is its own start -> its own end. Everything
 * else that moves the counter forward is usage nobody logged and must reach the
 * Fleet → Odometer gaps page; a backwards reading is a data problem.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/odometer-gaps.test.ts
 */
const assert = require('assert');
import { OdoReading, computeOdoGaps } from '../src/cars/odometer-gaps.logic';

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: unknown) {
    failures.push(`${name}: ${e instanceof Error ? e.stack : e}`);
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.stack : e}`);
  }
}

const d = (iso: string) => new Date(iso);
const reading = (
  vehicleId: string,
  at: string,
  km: number,
  source: OdoReading['source'],
  tripKind: OdoReading['tripKind'],
  tripId: string,
  extra: Partial<OdoReading> = {},
): OdoReading => ({
  vehicleId,
  vehicleNo: vehicleId === 'vA' ? 'Vehicle A' : 'Vehicle B',
  at: d(at),
  km,
  source,
  tripKind,
  tripId,
  label: tripKind === 'FERRY' ? 'Ferry · driver' : 'Car CR-1',
  ...extra,
});

test('a trip’s own start -> end is accounted for (no row)', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T08:00:00Z', 1000, 'FERRY_START', 'FERRY', 'f1'),
    reading('vA', '2026-12-05T17:00:00Z', 2000, 'FERRY_END', 'FERRY', 'f1'),
  ]);
  assert.deepStrictEqual(gaps, []);
});

test('ferry return 2000 km then car start 2500 km is a +500 gap', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T08:00:00Z', 1000, 'FERRY_START', 'FERRY', 'f1'),
    reading('vA', '2026-12-05T17:00:00Z', 2000, 'FERRY_END', 'FERRY', 'f1'),
    reading('vA', '2026-12-08T09:00:00Z', 2500, 'CAR_START', 'CAR', 'c1'),
  ]);
  assert.strictEqual(gaps.length, 1);
  assert.strictEqual(gaps[0].gapKm, 500);
  assert.strictEqual(gaps[0].kind, 'GAP');
  assert.strictEqual(gaps[0].fromSource, 'FERRY_END');
  assert.strictEqual(gaps[0].toSource, 'CAR_START');
  assert.strictEqual(gaps[0].fromKm, 2000);
  assert.strictEqual(gaps[0].toKm, 2500);
  assert.strictEqual(gaps[0].vehicleNo, 'Vehicle A');
});

test('car trip start -> back is accounted for, but the next trip start is checked', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-01T09:00:00Z', 1000, 'CAR_START', 'CAR', 'c1'),
    reading('vA', '2026-12-01T17:00:00Z', 1200, 'CAR_END', 'CAR', 'c1'),
    reading('vA', '2026-12-02T09:00:00Z', 1200, 'CAR_START', 'CAR', 'c2'),
    reading('vA', '2026-12-02T17:00:00Z', 1400, 'CAR_END', 'CAR', 'c2'),
  ]);
  assert.deepStrictEqual(gaps, [], 'back-to-back trips with matched readings leave no gap');
});

test('a backwards reading is REVERSED, not usage', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T08:00:00Z', 2000, 'CAR_END', 'CAR', 'c1'),
    reading('vA', '2026-12-06T08:00:00Z', 1900, 'FERRY_START', 'FERRY', 'f1'),
  ]);
  assert.strictEqual(gaps.length, 1);
  assert.strictEqual(gaps[0].gapKm, -100);
  assert.strictEqual(gaps[0].kind, 'REVERSED');
});

test('equal readings produce nothing', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T08:00:00Z', 2000, 'FERRY_END', 'FERRY', 'f1'),
    reading('vA', '2026-12-06T08:00:00Z', 2000, 'CAR_START', 'CAR', 'c1'),
  ]);
  assert.deepStrictEqual(gaps, []);
});

test('vehicles are independent', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T08:00:00Z', 1000, 'CAR_START', 'CAR', 'c1'),
    reading('vB', '2026-12-05T08:30:00Z', 90_000, 'FERRY_START', 'FERRY', 'f9'),
    reading('vA', '2026-12-05T17:00:00Z', 1200, 'CAR_END', 'CAR', 'c1'),
    reading('vB', '2026-12-05T18:00:00Z', 90_500, 'FERRY_END', 'FERRY', 'f9'),
  ]);
  assert.deepStrictEqual(gaps, []);
});

test('a start sorts before an end at the same timestamp', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T09:00:00Z', 1200, 'CAR_END', 'CAR', 'c1'),
    reading('vA', '2026-12-05T09:00:00Z', 1200, 'FERRY_START', 'FERRY', 'f1'),
  ]);
  assert.deepStrictEqual(gaps, []);
});

test('rows are newest first and carry a stable key', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-01T08:00:00Z', 1000, 'CAR_END', 'CAR', 'c0'),
    reading('vA', '2026-12-02T08:00:00Z', 1100, 'CAR_START', 'CAR', 'c1'),
    reading('vA', '2026-12-03T08:00:00Z', 1250, 'FERRY_START', 'FERRY', 'f1'),
    reading('vB', '2026-12-04T08:00:00Z', 5000, 'CAR_END', 'CAR', 'b0'),
    reading('vB', '2026-12-05T08:00:00Z', 5100, 'CAR_START', 'CAR', 'b1'),
  ]);
  assert.strictEqual(gaps.length, 3);
  assert.ok(gaps[0].toAt > gaps[1].toAt, 'newest gap first');
  assert.strictEqual(gaps[0].vehicleNo, 'Vehicle B');
  assert.ok(gaps.every((g) => g.key === `${g.vehicleId}|${g.fromAt}|${g.toAt}`));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
