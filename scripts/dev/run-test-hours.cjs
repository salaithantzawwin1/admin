const { spawnSync } = require('child_process');

// Runs the shifted-clock check (backend/test/run-hours.js) from the dev machine,
// over the share — the same way run-cars-tests.cjs runs a single suite.
//   node scripts/dev/run-test-hours.cjs
//   node scripts/dev/run-test-hours.cjs --hours 03:00,23:30
//   node scripts/dev/run-test-hours.cjs --suites ferry-reminders --hours 03:00
const args = process.argv.slice(2);
const res = spawnSync(
  process.execPath,
  ['test/run-hours.js', ...args],
  { cwd: '\\\\192.168.100.117\\admin\\backend', encoding: 'utf8', timeout: 3600000, windowsHide: true },
);
const out = (res.stdout || '').trim();
const err = (res.stderr || '').trim();
if (out) console.log(out);
if (err) console.error(err.slice(0, 6000));
console.log('exit code:', res.status);
process.exit(res.status === 0 ? 0 : 1);
