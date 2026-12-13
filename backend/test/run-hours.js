#!/usr/bin/env node
/**
 * `npm run test:hours` — run the suite at several simulated hours of the day.
 *
 * A test that reads the wall clock ("today", "after 17:30", "07:00–19:00 Yangon")
 * can pass all afternoon and fail at night — that is how `telegram-car-request`
 * and `ferry-reminders` broke, and nobody saw it until an evening run. This
 * script moves the clock to the hours where such a rule changes side and fails
 * if any of them turns red, so a new clock-dependent test is caught on the day
 * it lands instead of weeks later.
 *
 * The clock is MOVED, not frozen (test/clock-shift.js), so waits and elapsed-time
 * logic still work. A suite that answers differently at 03:00 is a bug: fix it
 * with `test/fake-clock.js` (pin the instant) rather than limiting this script.
 *
 * Note: only the Node clock moves. Postgres `now()` stays real, so a suite that
 * compares a JS "today" against a DB default stamp can fail here for a reason
 * that is not the suite's own — check the failing line before you pin it.
 *
 * Usage:
 *   npm run test:hours                          # every suite, 6 hours
 *   node test/run-hours.js --hours 03:00,23:30  # only these Yangon hours
 *   node test/run-hours.js --suites ferry-reminders,media-ticket
 *   node test/run-hours.js --verbose            # stream each run's output
 *   node test/run-hours.js --only-verbose <suite>
 *     stream ONLY that suite's output (gate proof); others stay captured
 */
const { spawnSync } = require('child_process');
const path = require('path');

const BACKEND = path.join(__dirname, '..');
const PRELOAD = path.join(__dirname, 'clock-shift.js').replace(/\\/g, '/');
const YANGON_MS = 6.5 * 3600 * 1000;
/** The hours where day rules flip: just past midnight, deep night, before
 *  07:00, just past it, past the 17:30 close, and late evening. */
const DEFAULT_HOURS = ['00:05', '03:00', '05:45', '07:05', '17:45', '23:30'];

function arg(flag) {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const verbose = process.argv.includes('--verbose');
/** Stream raw output for this one suite only (gate log trim). */
const onlyVerbose = arg('--only-verbose') ?? '';
const hours = (arg('--hours') ?? DEFAULT_HOURS.join(','))
  .split(',').map((s) => s.trim()).filter(Boolean);
const suites = (arg('--suites') ?? '')
  .split(',').map((s) => s.trim()).filter(Boolean);

/** "2026-12-11 03:00" for an epoch ms, in Yangon. */
function yangonStamp(ms) {
  const iso = new Date(ms + YANGON_MS).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

/** Hours to add to the real clock to land on HH:MM Yangon (nearest occurrence). */
function shiftFor(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  const h = m ? Number(m[1]) : NaN;
  const min = m ? Number(m[2]) : NaN;
  if (!(h >= 0 && h < 24 && min >= 0 && min < 60)) {
    throw new Error(`--hours wants HH:MM (Yangon), got "${hhmm}"`);
  }
  const now = Date.now();
  const y = new Date(now + YANGON_MS);
  let target = Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), y.getUTCDate(), h, min) - YANGON_MS;
  if (target - now < -12 * 3600e3) target += 24 * 3600e3; // earlier today → tomorrow
  if (target - now > 12 * 3600e3) target -= 24 * 3600e3; // far future → keep |shift| small
  return (target - now) / 3600e3;
}

function childEnv(shift) {
  return {
    ...process.env,
    CLOCK_SHIFT_HOURS: String(shift),
    // run-all.js spawns one node per suite; NODE_OPTIONS is the only way to give
    // the same preload to those children.
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require "${PRELOAD}"`].filter(Boolean).join(' '),
  };
}

function runOnce(file, shift) {
  const r = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', file], {
    cwd: BACKEND,
    env: childEnv(shift),
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 20 * 60_000,
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  return { ok: !r.error && r.status === 0, out, why: r.error ? r.error.message : `exit ${r.status}` };
}

const SUMMARY = /suites? passed|passed, \d+ failed|CHECKS? PASSED|CHECKS? FAILED|checks?, \d+ failed/i;

function summaryLine(out) {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  const hit = [...lines].reverse().find((l) => SUMMARY.test(l));
  return hit ?? lines[lines.length - 1] ?? '';
}

/** The named suite's own block inside run-all output: from its
 *  "──── <suite>.test.ts ────" header up to (not including) the next suite
 *  header. Same block shape the gate proof reads. Empty if absent. */
function suiteBlock(out, name) {
  const lines = out.split('\n');
  const start = lines.findIndex((l) => l.includes(`──── ${name}.test.ts`));
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^──── .* ────/.test(lines[i].trim())) { end = i; break; }
  }
  return lines.slice(start, end).join('\n') + '\n';
}

function redLines(out) {
  return out.split('\n').map((l) => l.trim())
    .filter((l) => /^✗|❌ FAIL|✗ /.test(l))
    .slice(0, 8);
}

const targets = suites.length
  ? suites.map((name) => ({ name, file: `test/${name}.test.ts` }))
  : [{ name: 'run-all (every suite)', file: 'test/run-all.js' }];

if (verbose) {
  console.log(`real now: ${yangonStamp(Date.now())} Yangon`);
  console.log(`preload:   ${PRELOAD}`);
}

const rows = [];
for (const hhmm of hours) {
  const shift = shiftFor(hhmm);
  const label = yangonStamp(Date.now() + shift * 3600e3);
  for (const t of targets) {
    const r = runOnce(t.file, shift);
    if (onlyVerbose) {
      // Gate proof trim: only the named suite's own output reaches the log.
      // Full form: its block inside run-all. Narrowed form: the target is it.
      if (t.name === 'run-all (every suite)') {
        const block = suiteBlock(r.out, onlyVerbose);
        if (block) process.stdout.write(`\n${block}`);
      } else if (t.name === onlyVerbose) {
        process.stdout.write(r.out);
      }
    } else if (verbose || process.env.MINE_DB_VERBOSE === '1') {
      process.stdout.write(r.out);
    }
    rows.push({ hhmm, label, shift, target: t.name, ...r });
    const status = r.ok ? 'ok  ' : 'FAIL';
    console.log(`${status}  ${label} Yangon  ${t.name.padEnd(24)} ${summaryLine(r.out)}`);
  }
}

const bad = rows.filter((r) => !r.ok);
console.log('');
if (!bad.length) {
  console.log(`${rows.length} run(s) at ${hours.length} simulated hour(s): all green`);
} else {
  for (const b of bad) {
    console.log(`✗ ${b.label} Yangon  ${b.target}  (${b.why}, shift ${b.shift.toFixed(2)}h)`);
    for (const line of redLines(b.out)) console.log(`    ${line}`);
  }
  console.log(`\n${bad.length} of ${rows.length} run(s) failed. Fix the suite (test/fake-clock.js), do not relax this check.`);
  process.exit(1);
}
