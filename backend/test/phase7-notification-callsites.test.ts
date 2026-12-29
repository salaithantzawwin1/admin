/**
 * Phase 7 (b3/b4) — the 5 new NotificationType values are wired at their call
 * sites without duplicating existing notices, and their new wording is editable
 * (defaults + normalize + strip + DTO + Settings + cars.service wiring).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/phase7-notification-callsites.test.ts
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  DEFAULT_DRIVER_TEMPLATES,
  normalizeDriverTemplates,
  stripDefaultDriverTemplates,
} = require('../src/settings/driver-templates');
const { fillTemplate } = require('../src/settings/odo-reject-templates');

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
const cars = fs.readFileSync(path.join(BACKEND, 'src', 'cars', 'cars.service.ts'), 'utf8');
const reminders = fs.readFileSync(path.join(BACKEND, 'src', 'cars', 'trip-reminders.service.ts'), 'utf8');
const notifSvc = fs.readFileSync(path.join(BACKEND, 'src', 'notifications', 'notifications.service.ts'), 'utf8');
const bell = fs.readFileSync(path.join(FE, 'components', 'NotificationBell.tsx'), 'utf8');
const settings = fs.readFileSync(path.join(FE, 'pages', 'Settings.tsx'), 'utf8');
const dto = fs.readFileSync(path.join(BACKEND, 'src', 'settings', 'settings.controller.ts'), 'utf8');
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

test('call sites: each new Phase 7 type is emitted and the old generic/duplicate type is gone', () => {
  // waiting replacement — the existing reportIssue requester + admin notices switch type
  assert.ok(cars.includes("const issueType = 'CAR_WAITING_REPLACEMENT' as any;"), 'reportIssue uses CAR_WAITING_REPLACEMENT');
  assert.strictEqual(count(cars, 'type: issueType,'), 2, 'one requester notice + one admin notifyMany, both same type');
  assert.ok(!cars.includes("type: 'CAR_ISSUE_REPORTED'"), 'no second CAR_ISSUE_REPORTED notification');
  assert.ok(cars.includes("action: 'CAR_ISSUE_REPORTED'"), 'audit action stays CAR_ISSUE_REPORTED');

  // trip changed — admin edit + time shift keep their single notice, retyped
  assert.strictEqual(count(cars, "type: 'CAR_TRIP_CHANGED' as never"), 2, 'admin edit + time shift use CAR_TRIP_CHANGED');
  assert.ok(!cars.includes("type: 'CAR_ADMIN_EDITED'"), 'no CAR_ADMIN_EDITED notification left to duplicate it');

  // waiting handover — one bell to other admins (no requester duplicate)
  assert.strictEqual(count(cars, "type: 'CAR_WAITING_HANDOVER' as any"), 1, 'waiting-handover bell has one call site');
  assert.ok(cars.includes("type: 'CAR_ODO_SUPERSEDED' as any"), 'superseded odometer notice wired');
  assert.strictEqual(count(cars, "type: 'CAR_ODO_SUPERSEDED' as any"), 2, 'reassign + replacement paths, one notice each');

  // requester overdue — dedupe lookup + row use the new type; rich card still the single Telegram mirror
  assert.strictEqual(count(reminders, "type: 'CAR_REQUESTER_OVERDUE' as never"), 2, 'overdue lookup + create use CAR_REQUESTER_OVERDUE');
  const start = reminders.indexOf('if (overMins >= 15 && requesterId)');
  const end = reminders.indexOf('// 1) driver nudge', start);
  assert.ok(start > 0 && end > start, 'requester overdue block found');
  const block = reminders.slice(start, end);
  assert.ok(block.includes("type: 'CAR_REQUESTER_OVERDUE' as never"), 'block uses new type');
  assert.ok(!block.includes("'WINDOW_ENDING'"), 'block no longer uses generic WINDOW_ENDING');
  assert.ok(block.includes('sendRequesterOverdueCard'), 'rich Telegram overdue card still sent once');
  assert.ok(!/notifications\.(notify|notifyMany)/.test(block), 'no extra notify/mirror duplicate for overdue');
});

test('call sites: notify() still mirrors the caller type through mirrorToUser; reused notices stay single', () => {
  assert.ok(notifSvc.includes('this.telegram.mirrorToUser(params.userId, params.title, params.body, params.link, params.type, params.requestId)'), 'notify mirrors the same type and request id');
  const editStart = cars.indexOf('async adminEditCarRequest(');
  const editEnd = cars.indexOf('async updateCarRequest(', editStart);
  assert.ok(editStart > 0 && editEnd > editStart, 'adminEditCarRequest block found');
  assert.strictEqual(count(cars.slice(editStart, editEnd), 'this.notifications.notify('), 1, 'admin edit sends one requester notice');
  const shiftStart = cars.indexOf('async adminShiftTime(');
  const shiftEnd = cars.indexOf('/**', shiftStart + 10);
  assert.ok(shiftStart > 0 && shiftEnd > shiftStart, 'adminShiftTime block found');
  assert.strictEqual(count(cars.slice(shiftStart, shiftEnd), 'this.notifications.notify('), 1, 'time shift sends one requester notice');
  const issueStart = cars.indexOf('async reportIssue(');
  const issueEnd = cars.indexOf('async assignReplacement(', issueStart);
  assert.ok(issueStart > 0 && issueEnd > issueStart, 'reportIssue block found');
  const issue = cars.slice(issueStart, issueEnd);
  assert.strictEqual(count(issue, 'this.notifications.notify('), 1, 'reportIssue requester notice once');
  assert.strictEqual(count(issue, 'this.notifications.notifyMany('), 1, 'reportIssue admin notices once');
});

test('type/icon map and call sites agree for all 5 new Phase 7 types', () => {
  const map: Record<string, string> = {
    CAR_WAITING_HANDOVER: cars,
    CAR_WAITING_REPLACEMENT: cars,
    CAR_TRIP_CHANGED: cars,
    CAR_ODO_SUPERSEDED: cars,
    CAR_REQUESTER_OVERDUE: reminders,
  };
  for (const [type, src] of Object.entries(map)) {
    assert.ok(new RegExp('\\b' + type + ":\\s*\\{\\s*icon:\\s*'[a-zA-Z]+'").test(bell), 'NotificationBell TYPE_META: ' + type);
    assert.ok(src.includes("'" + type + "'"), 'production call site emits ' + type);
  }
});

test('Phase 7 waiting-handover + odometer-superseded templates: defaults, normalize, strip, DTO, Settings and service wiring', () => {
  const expected: Record<string, string> = {
    carWaitingHandoverAdminTitle: 'Driver handover waiting — {doc}',
    carWaitingHandoverAdminBody: '{vehicle}: {oldDriver} → {driver}. Waiting for Hand Over and Take Over with the handover odometer.',
    carOdoSupersededTitle: 'Start odometer superseded — {doc}',
    carOdoSupersededBody: 'The earlier start odometer {km} km on {vehicle} is no longer used after the driver/car change.',
  };
  const defaults = DEFAULT_DRIVER_TEMPLATES as unknown as Record<string, string>;
  for (const [k, text] of Object.entries(expected)) {
    assert.strictEqual(defaults[k], text, 'default exact: ' + k);
    assert.strictEqual((normalizeDriverTemplates({ [k]: '   ' } as any) as any)[k], text, 'blank falls back: ' + k);
    assert.strictEqual((normalizeDriverTemplates({ [k]: 'OVERRIDE-' + k } as any) as any)[k], 'OVERRIDE-' + k, 'override wins: ' + k);
    assert.strictEqual(k in (stripDefaultDriverTemplates({ [k]: text } as any) as any), false, 'default stripped: ' + k);
    assert.strictEqual((stripDefaultDriverTemplates({ [k]: 'OVERRIDE-' + k } as any) as any)[k], 'OVERRIDE-' + k, 'override kept: ' + k);
    assert.ok(dto.includes(k + '?:'), 'DTO field: ' + k);
    assert.ok(settings.includes("['" + k + "',"), 'Settings field: ' + k);
    assert.ok(cars.includes('.' + k), 'cars.service reads: ' + k);
  }
  assert.strictEqual(
    fillTemplate(expected.carWaitingHandoverAdminBody, { vehicle: 'YGN-1234', oldDriver: 'U Aung', driver: 'U Ba' }),
    'YGN-1234: U Aung → U Ba. Waiting for Hand Over and Take Over with the handover odometer.',
  );
  assert.strictEqual(
    fillTemplate(expected.carOdoSupersededBody, { km: 12345, vehicle: 'YGN-1234' }),
    'The earlier start odometer 12345 km on YGN-1234 is no longer used after the driver/car change.',
  );
});

console.log(`\nphase7-notification-callsites: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.error(failures.join('\n'));
  process.exit(1);
}
