/**
 * Force-password-change and employee numbering — the two rules behind the
 * "New user" and "New employee" dialogs.
 *
 *   1. EMP-#### numbering: one past the highest existing number, regardless of
 *      holes, growing past four digits instead of colliding;
 *   2. a flagged account may only read itself and change its password — every
 *      other path is 403 until the password is new, and the allowlist has no
 *      accidental match (a prefix like /api/auth/me-x is not /api/auth/me).
 *
 * Run:  cd backend && node -r ts-node/register/transpile-only test/force-password.test.ts
 */
const assert = require('assert');

const { nextEmployeeNo, formatEmployeeNo } = require('../src/org/employee-no');
const {
  passwordChangeIsAllowed,
  PASSWORD_CHANGE_REQUIRED,
} = require('../src/auth/password-change-gate');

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

(async () => {
  console.log('\nforce password change + employee numbers');

  await test('EMP-0015 exists → the next employee is EMP-0016', () => {
    assert.strictEqual(nextEmployeeNo(['EMP-0015']), 'EMP-0016');
  });

  await test('the highest number wins, not the last row', () => {
    assert.strictEqual(nextEmployeeNo(['EMP-0009', 'EMP-0012', 'EMP-0003']), 'EMP-0013');
  });

  await test('numbers outside the EMP-#### shape are ignored', () => {
    assert.strictEqual(nextEmployeeNo(['TEMP-9999', 'EMP-0002', 'emp-0005', '', null, undefined]), 'EMP-0003');
  });

  await test('an empty directory starts at EMP-0001', () => {
    assert.strictEqual(nextEmployeeNo([]), 'EMP-0001');
  });

  await test('the width grows past 9999 instead of wrapping', () => {
    assert.strictEqual(nextEmployeeNo(['EMP-9999']), 'EMP-10000');
  });

  await test('formatEmployeeNo pads to four digits and never emits EMP-0000', () => {
    assert.strictEqual(formatEmployeeNo(7), 'EMP-0007');
    assert.strictEqual(formatEmployeeNo(0), 'EMP-0001');
  });

  await test('the offset gives a retry a different number', () => {
    assert.strictEqual(nextEmployeeNo(['EMP-0015'], 1), 'EMP-0017');
  });

  await test('a flagged account may change its password and read itself', () => {
    assert.strictEqual(passwordChangeIsAllowed('/api/auth/me'), true);
    assert.strictEqual(passwordChangeIsAllowed('/api/auth/change-password'), true);
    assert.strictEqual(passwordChangeIsAllowed('/api/auth/change-password/'), true);
    assert.strictEqual(passwordChangeIsAllowed('/api/auth/change-password?x=1'), true);
  });

  await test('every other path stays closed while the flag is set', () => {
    for (const path of [
      '/api/requests',
      '/api/users?pageSize=100',
      '/api/org/employees',
      '/api/auth/permissions/matrix',
      '/api/auth/me-x',
      '/api/auth/change-password-extra',
    ]) {
      assert.strictEqual(passwordChangeIsAllowed(path), false, path);
    }
  });

  await test('the 403 body is a code the client can act on', () => {
    assert.strictEqual(PASSWORD_CHANGE_REQUIRED.statusCode, 403);
    assert.strictEqual(PASSWORD_CHANGE_REQUIRED.code, 'PASSWORD_CHANGE_REQUIRED');
    assert.ok(PASSWORD_CHANGE_REQUIRED.message.length > 10);
  });

  console.log(`\n  ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.error(`  FAILED: ${f}`);
    process.exit(1);
  }
})();
