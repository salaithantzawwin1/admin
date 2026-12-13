/**
 * Odometer gaps — the rule that decides which distance between two readings of
 * one car is unaccounted for.
 *
 * Ferry trips and car assignments both write readings on the same counter. The
 * distance is accounted for when a trip of that car covers the whole interval:
 * its own start -> end, or an overlapping trip that was still open on both
 * points (two trips on one car can run at the same time). Everything else that
 * moves the counter forward is usage nobody logged; a backwards reading is a
 * data problem.
 *
 * Run: cd backend && node -r ts-node/register/transpile-only test/odometer-gaps.test.ts
 */
const assert = require('assert');
import { OdoReading, computeOdoGaps, gapsStartingFrom, tripWindows, yangonDateString, yangonDayStart } from '../src/cars/odometer-gaps.logic';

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

test('two overlapping trips do not create a false gap between their readings', () => {
  // Trip A runs 08:00 -> 17:00. Trip B starts while A is still out, 11:00, and
  // returns at 13:00. Readings interleave: 1000 (A start), 1100 (B start),
  // 1200 (B end), 2000 (A end). None of the differences is an unlogged run.
  const readings = [
    reading('vA', '2026-12-05T08:00:00Z', 1000, 'CAR_START', 'CAR', 'a'),
    reading('vA', '2026-12-05T11:00:00Z', 1100, 'CAR_START', 'CAR', 'b'),
    reading('vA', '2026-12-05T13:00:00Z', 1200, 'CAR_END', 'CAR', 'b'),
    reading('vA', '2026-12-05T17:00:00Z', 2000, 'CAR_END', 'CAR', 'a'),
  ];
  assert.deepStrictEqual(computeOdoGaps(readings), []);
});

test('a one-reading trip cannot absorb a later gap', () => {
  // Trip B only has a start (its return never arrived) — it cannot prove that
  // the distance from 1100 to 1200 belongs to it.
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T08:00:00Z', 1000, 'CAR_START', 'CAR', 'a'),
    reading('vA', '2026-12-05T10:00:00Z', 1050, 'CAR_END', 'CAR', 'a'),
    reading('vA', '2026-12-05T11:00:00Z', 1100, 'CAR_START', 'CAR', 'b'),
    reading('vA', '2026-12-05T13:00:00Z', 1200, 'FERRY_START', 'FERRY', 'f1'),
  ]);
  const intoFerry = gaps.find((g) => g.toKm === 1200);
  assert.ok(intoFerry, 'the 1100 -> 1200 jump is still a gap');
  assert.strictEqual(intoFerry!.gapKm, 100);
  assert.strictEqual(intoFerry!.fromSource, 'CAR_START');
});

test('the gap after the overlapping trips closed is still reported', () => {
  const gaps = computeOdoGaps([
    reading('vA', '2026-12-05T08:00:00Z', 1000, 'CAR_START', 'CAR', 'a'),
    reading('vA', '2026-12-05T11:00:00Z', 1100, 'CAR_START', 'CAR', 'b'),
    reading('vA', '2026-12-05T13:00:00Z', 1200, 'CAR_END', 'CAR', 'b'),
    reading('vA', '2026-12-05T17:00:00Z', 2000, 'CAR_END', 'CAR', 'a'),
    reading('vA', '2026-12-06T09:00:00Z', 2100, 'CAR_START', 'CAR', 'c'),
  ]);
  assert.strictEqual(gaps.length, 1);
  assert.strictEqual(gaps[0].gapKm, 100);
  assert.strictEqual(gaps[0].fromKm, 2000);
  assert.strictEqual(gaps[0].toKm, 2100);
});

test('trip windows only exist for trips with both a start and an end', () => {
  const windows = tripWindows([
    reading('vA', '2026-12-05T08:00:00Z', 1000, 'CAR_START', 'CAR', 'a'),
    reading('vA', '2026-12-05T17:00:00Z', 2000, 'CAR_END', 'CAR', 'a'),
    reading('vA', '2026-12-06T08:00:00Z', 2100, 'FERRY_START', 'FERRY', 'f1'),
  ]);
  assert.strictEqual(windows.length, 1);
  assert.strictEqual(windows[0].vehicleId, 'vA');
  assert.strictEqual(windows[0].start, d('2026-12-05T08:00:00Z').getTime());
  assert.strictEqual(windows[0].end, d('2026-12-05T17:00:00Z').getTime());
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

test('the go-live day starts at 00:00 Yangon (UTC+06:30)', () => {
  assert.strictEqual(yangonDayStart('2026-12-07'), Date.parse('2026-12-07T00:00:00+06:30'));
  assert.strictEqual(yangonDateString(Date.parse('2026-12-07T00:00:00+06:30')), '2026-12-07');
  assert.strictEqual(yangonDayStart('07/12/2026'), null);
  assert.strictEqual(yangonDayStart('2026-13-40'), null);
});

test('a gap that starts before go-live is dropped; one after it stays', () => {
  const goLive = yangonDayStart('2026-12-07')!;
  const before = computeOdoGaps([
    reading('vA', '2026-11-19T03:00:00Z', 341_703, 'CAR_END', 'CAR', 'old'),
    reading('vA', '2026-12-09T03:00:00Z', 342_315, 'CAR_START', 'CAR', 'new'),
  ]);
  assert.strictEqual(before.length, 1);
  assert.deepStrictEqual(gapsStartingFrom(before, goLive), [], 'trial reading must not become a gap');

  const after = computeOdoGaps([
    reading('vA', '2026-12-08T03:00:00Z', 342_000, 'CAR_END', 'CAR', 'a'),
    reading('vA', '2026-12-09T03:00:00Z', 342_315, 'CAR_START', 'CAR', 'b'),
  ]);
  assert.strictEqual(gapsStartingFrom(after, goLive).length, 1, 'a real December gap is kept');
});


test("an impossible day (2026-02-31) is not a day at all", () => {
  assert.strictEqual(yangonDayStart("2026-02-31"), null);
  assert.strictEqual(yangonDayStart("2026-02-29"), null, "2026 is not a leap year");
  assert.notStrictEqual(yangonDayStart("2024-02-29"), null, "2024 leap day is real");
  assert.strictEqual(yangonDayStart("2026-04-31"), null);
  assert.strictEqual(yangonDayStart("2026-13-01"), null);
  assert.strictEqual(yangonDayStart("2026-00-10"), null);
  assert.strictEqual(yangonDayStart("2026-12-00"), null);
});

test("a broken reading is dropped, never paired into a fake gap", () => {
  const bad = reading("vA", "2026-12-05T08:00:00Z", 1000, "CAR_START", "CAR", "a", { at: new Date("not a date") } as Partial<OdoReading>);
  const gaps = computeOdoGaps([bad, reading("vA", "2026-12-06T08:00:00Z", 1100, "CAR_END", "CAR", "b")]);
  assert.deepStrictEqual(gaps, [], "the invalid reading pairs with nothing");
});

test("same-timestamp readings pair the same way in any input order", () => {
  const a = reading("vA", "2026-12-05T09:00:00Z", 1200, "CAR_END", "CAR", "c1");
  const b = reading("vA", "2026-12-05T09:00:00Z", 1300, "FERRY_START", "FERRY", "f1");
  const c = reading("vA", "2026-12-05T17:00:00Z", 1500, "FERRY_END", "FERRY", "f1");
  assert.deepStrictEqual(computeOdoGaps([a, b, c]), computeOdoGaps([c, b, a]));
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
