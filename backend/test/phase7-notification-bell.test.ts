/**
 * Phase 7 (b1/b2) — remaining NotificationType enum values and NotificationBell
 * icon/colour metadata for the 3 existing Phase 4–5 types + 5 new Phase 7 types.
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/phase7-notification-bell.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const failures: string[] = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: unknown) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`);
  }
}

const BACKEND = path.join(__dirname, '..');
const FE = process.env.FE_SRC || path.join(BACKEND, '..', 'frontend', 'src');
const ALL_TYPES = [
  'CAR_ISSUE_REPORTED', 'CAR_REPLACEMENT_ASSIGNED', 'CAR_REQUEST_INCOMPLETE',
  'CAR_WAITING_HANDOVER', 'CAR_WAITING_REPLACEMENT', 'CAR_TRIP_CHANGED',
  'CAR_ODO_SUPERSEDED', 'CAR_REQUESTER_OVERDUE',
];
const NEW_TYPES = [
  'CAR_WAITING_HANDOVER', 'CAR_WAITING_REPLACEMENT', 'CAR_TRIP_CHANGED',
  'CAR_ODO_SUPERSEDED', 'CAR_REQUESTER_OVERDUE',
];

test('schema.prisma NotificationType has all 8 Phase 4–7 values', () => {
  const schema = fs.readFileSync(path.join(BACKEND, 'prisma', 'schema.prisma'), 'utf8');
  const m = schema.match(/enum NotificationType \{([\s\S]*?)\n\}/);
  assert.ok(m, 'NotificationType enum found');
  for (const t of ALL_TYPES) {
    assert.ok(new RegExp('^\\s*' + t + '\\s*$', 'm').test(m![1]), 'enum value: ' + t);
  }
});

test('migration adds the 5 new enum values with IF NOT EXISTS', () => {
  const sql = fs.readFileSync(
    path.join(BACKEND, 'prisma', 'migrations', '20261227150000_phase7_notification_types', 'migration.sql'),
    'utf8',
  );
  for (const t of NEW_TYPES) {
    assert.ok(sql.includes(`ADD VALUE IF NOT EXISTS '${t}'`), 'migration value: ' + t);
  }
});

test('NotificationBell TYPE_META covers all 8 types with valid NavIconName icons', () => {
  const bell = fs.readFileSync(path.join(FE, 'components', 'NotificationBell.tsx'), 'utf8');
  const icons = fs.readFileSync(path.join(FE, 'components', 'NavIcons.tsx'), 'utf8');
  const union = icons.match(/export type NavIconName =([\s\S]*?);/);
  assert.ok(union, 'NavIconName union found');
  const valid = new Set([...union![1].matchAll(/'([a-zA-Z]+)'/g)].map((x) => x[1]));
  for (const t of ALL_TYPES) {
    const line = bell.match(new RegExp('\\b' + t + ':\\s*\\{\\s*icon:\\s*\'([a-zA-Z]+)\''));
    assert.ok(line, 'TYPE_META entry: ' + t);
    assert.ok(valid.has(line![1]), `icon "${line![1]}" for ${t} is a NavIconName`);
  }
});

test('NotificationBell renders plain text and strips template HTML tags from title/body', () => {
  const bell = fs.readFileSync(path.join(FE, 'components', 'NotificationBell.tsx'), 'utf8');
  assert.ok(bell.includes('function plainNotificationText('), 'plain text helper exists');
  assert.ok(bell.includes(".replace(/<[^>]*>/g, '')"), 'helper strips HTML tags');
  assert.ok(bell.includes('plainNotificationText(n.title)'), 'bell title uses plain text helper');
  assert.ok(bell.includes('plainNotificationText(n.body)'), 'bell body uses plain text helper');
  assert.ok(!bell.includes('>{n.title}<'), 'bell title no longer renders raw title');
  assert.ok(!bell.includes('}>{n.body}<'), 'bell body no longer renders raw body');
});

console.log(`\nphase7-notification-bell: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
