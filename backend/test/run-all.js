#!/usr/bin/env node
/**
 * `npm test` — run every suite, even after a red one.
 *
 * The script used to be an `a.ts && b.ts && …` chain, so the first failure hid
 * every suite behind it: one broken mock and nine files never ran. This runner
 * keeps the same order, always runs all of them, and exits 1 with the list of
 * failures at the end (a single file's own `passed/failed` line stays in the
 * stream above it, so the per-test detail is unchanged).
 */
const { spawnSync } = require('child_process');
const path = require('path');

/** Same order as the old chain — the ferry bot flow sits with the Telegram ones. */
const SUITES = [
  'cars-fixes',
  'fleet-vehicle-creation',
  'delegations-override',
  'rbac-deny-memory',
  'telegram-car-request',
  'telegram-kilo-gate',
  'telegram-requester-late',
  'requester-delay-window',
  'kilo-nudge',
  'telegram-joins',
  'ferry-telegram-flow',
  'ferry-corrections',
  'ferry-reminders',
  'procurement-pr',
  'workflow-amount-routing',
  'workflow-inbox',
  'purchase-orders',
  'invoices',
  'budget',
  'accounts',
  'fleet-expiry',
  'fleet-documents',
  'assets',
  'security',
  'petty-cash',
  'suppliers-guard',
  'request-detail-delegate',
  'meeting-room-request',
  'maintenance',
  'inventory-asset-issue',
  'spending',
  'budget-sources',
  'announcement-end-date',
  'overdue-return',
  'overdue-fleet',
  'audit-logs-guard',
  'notification-title-emoji-guard',
  'messages-send',
  'procurement-visibility',
  'procurement-finance-review',
  'media-ticket',
  'force-password',
];

const results = [];
for (const name of SUITES) {
  const file = path.join(__dirname, `${name}.test.ts`);
  console.log(`\n──── ${name}.test.ts ────`);
  const started = Date.now();
  const run = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', file], {
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
    env: process.env,
  });
  results.push({
    name,
    ms: Date.now() - started,
    ok: !run.error && run.status === 0,
    reason: run.error ? run.error.message : run.signal ? `killed by ${run.signal}` : `exit ${run.status}`,
  });
}

const failed = results.filter((r) => !r.ok);
console.log('\n════════════════════════════════════════');
console.log(`${results.length - failed.length} / ${results.length} suites passed`);
if (failed.length) {
  console.log('failed:');
  for (const f of failed) console.log(`  ✗ ${f.name} (${f.reason})`);
  process.exit(1);
}
