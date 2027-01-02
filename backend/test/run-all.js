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
  'requester-eta',
  'requester-delay-window',
  'car-panel-requester-delay',
  'step3-guards',
  'kilo-nudge',
  'kilo-stall',
  'telegram-joins',
  'ferry-telegram-flow',
  'ferry-corrections',
  'ferry-eligibility',
  'ferry-list',
  'ferry-reminders',
  'procurement-pr',
  'workflow-amount-routing',
  'workflow-comment-visibility',
  'workflow-inbox',
  'workflow-urgent-sla',
  'workflow-branch-head',
  'workflow-it-review',
  'migration-identifier-case',
  'department-heads',
  'purchase-orders',
  'invoices',
  'budget',
  'accounts',
  'fleet-expiry',
  'fleet-documents',
  'assets',
  'asset-reports',
  'security',
  'upload-throttle',
  'upload-security',
  'clamav-health',
  'clamav-alerts',
  'petty-cash',
  'suppliers-guard',
  'request-detail-delegate',
  'meeting-room-request',
  'meeting-room-status',
  'meeting-room-telegram-lifecycle',
  'maintenance',
  'inventory-asset-issue',
  'spending',
  'budget-sources',
  'announcement-end-date',
  'overdue-return',
  'overdue-fleet',
  'audit-logs-guard',
  'notification-title-emoji-guard',
  'notifications-email',
  'messages-send',
  'procurement-visibility',
  'procurement-finance-review',
  'media-ticket',
  'force-password',
  'latest-guard-shared',
  'messages-composer-answerable',
  'odometer-gaps',
  'odometer-issues',
  'odometer-issue-workflow',
  'odometer-clear-pending',
  // Test files that existed but were never listed here, so `npm test` skipped
  // them silently — including the odometer sweep and evidence guards. Added
  // 2026-12-08 after a full-directory run.
  'announcement-chat-sends',
  'announcement-escalation',
  'announcement-inbound-capture',
  'announcement-list-order',
  'announcement-mine-visibility',
  'announcement-mine-pagination',
  'announcement-mine-db',
  'announcement-past-fifty',
  'announcement-duplicate-ack',
  'announcement-read-stats',
  'announcement-scheduled-publish',
  'car-lifecycle',
  'car-list-shared-acks',
  'car-odometer',
  'car-odometer-pending-photo',
  'telegram-odo-reject-templates',
  'telegram-driver-messages-templates',
  'telegram-driver-templates-wiring',
  'telegram-driver-template-history',
  'telegram-user-ack-approval-templates',
  'telegram-joins-list',
  'invoice-attachments',
  'license-images',
  'messages-api',
  'odo-pending-sweep',
  'odometer-7seg',
  'odometer-evidence-guard',
  'odometer-ocr-check',
  'odometer-ocr-shadow',
  'payments',
  'petty-cash-link',
  'procurement-pr-pricing',
  'purchase-types',
  'reports-summary',
  'rfq-quotation-edit',
  'rfq-recorded',
  'telegram-inbound-routing',
  'telegram-assign-e2e',
  'requests-list-filters',
  'telegram-odometer-evidence',
  'telegram-odometer-pending',
  'telegram-odometer-resume',
  'telegram-odometer-cross-trip',
  'telegram-mirror-log',
  'meeting-end',
  'telegram-meeting-request',
  'manual',
  'manual-tiptap',
  'tiptap-extensions-drift',
  // Unlisted until now, both pure unit suites: sequential department heads
  // (the 24 h handoff clock) and the Ready/Back car_trips mirror. Added
  // 2026-12-10 with the rest of the directory sweep.
  'head-handoff',
  'trip-mirror',
  // Remaining suites that were still absent from this list (2026-12-23).
  'announcement-attachments',
  'announcement-draft-cleanup',
  'auto-complete-release',
  'car-trip-instruction',
  'ferry-history',
  'ferry-auto-release',
  'ferry-manual',
  'ferry-rejected-photo',
  'odo-below-return-recovery',
  'odometer-same-photo',
  'rfq-attachments',
  'rfq-decision-paper',
  'ticket-path-upload',
  'vehicle-fuel',
  'workflow-submit-guard',
  // New suites for the Undo Back / late-odometer fixes.
  'car-undo-back',
  'car-plan-completion',
  'late-odometer',
  // Plan §16.8 — >48h driver-message cleanup fallback.
  'driver-message-cleanup',
  // Plan §16 — leg-card clean flow, DB tracker/restart cleanup, reminders, undo retraction.
  'driver-leg-card-clean-flow',
  // Shared-trip b2b two-tap confirm with pre-entered return reading.
  'shared-b2b-confirm',
  // R1 quick hotfix batch (Phase 2A/B-R5, 2B/B-R6, B-R3, B-C2, B-C1/B-C9).
  'r1-hotfixes',
  // Plan §17.6 Phase 1A — car_trip_legs / trip_change_logs additive schema.
  'phase1-leg-schema',
  // Plan §17.6 Phase 1B — idempotent Leg 1 backfill (dry-run/apply/verify).
  'phase1-leg-backfill',
  // Plan §17.6 Phase 1C — compat leg resolver + dual-write sync behind car.leg_model.
  'phase1-leg-dualwrite',
  // Plan §17.6.4 A11 — consolidated trip-mirror + leg sync helper & Prisma clearPending tx.
  'phase1-leg-sync-consolidation',
  // §11/§12 remaining bug batch (B-C3/B-C10/B-R1/B-R4/B-R8/B-R9; B-F1 in ferry-reminders).
  'car-remaining-bugs',
  // Phase 2C / Q18 — next-trip guard (assign + picker + tx race check).
  'car-next-trip-guard',
  // Plan §14 Phase 3A–3D — Depart/ETA move, Ready/Back auto-accept, runtime guard.
  'telegram-odo-auto-accept',
  // Requester delay/no-show follow-up — notice cleanup, Web UI actions, Depart acknowledgement.
  'car-requester-noshow-actions',
  // Driver stage order — Noted before Ready, Depart before Back.
  'telegram-stage-order',
  // Edit Trip Details driver notice + Acknowledge cleanup and audit record.
  'telegram-trip-change-ack',
  // Share Trip live-join driver notice + Acknowledge cleanup/repaint and both requester notices.
  'telegram-live-share-notice',
  // Plan §15 Phase 2 (Q6) — mandatory change reason saved to trip_change_logs + audit.
  'car-change-reason',
  // Plan §15 Phase 4–5 start (Q7/Q9/Q12) — shared-split confirm, INCOMPLETE close, cancel-after-depart, change impact.
  'phase45-handover',
  'phase45-replacement',
  // Plan §15 Phase 4–5 H5 — janitor exemption for WAITING_HANDOVER / WAITING_REPLACEMENT.
  'phase45-janitor-exemption',
  // Plan §24 — shared-trip Depart/ETA sync: one stage/ETA for every active member.
  'shared-trip-sync',
  // Plan shared-trip seat capacity — warning-only group total (assign/share/reassign).
  'shared-seat-capacity',
  // Plan shared-trip seat capacity + admin-only undo driver/vehicle change.
  'car-undo-change',
  // Plan §21 Q19 — live share after Ready/Depart (shareWithRequestId).
  'car-live-share',
  // Plan §21 Q19 — real-Postgres two-session race test for the live-share row lock.
  'car-live-share-lock-db',
  // Plan Phase 6 — T-30 requester card, requester overdue cadence, 120-min wait cap,
  // post-change ETA card, extend clash check / Admin confirm (fake clock).
  'phase6-reminders-eta',
  // Plan Phase 7 (a4) — correlated driver history + vehicle 360 list all legs.
  'phase7-history-legs',
  // Plan Phase 7 (b1/b2) — remaining NotificationType enum + NotificationBell metadata.
  'phase7-notification-bell',
  // Plan Phase 7 (b3/b4) — new notification types wired at call sites + no duplicates.
  'phase7-notification-callsites',
  // Plan §23 Phase A — RETURNING leg status, changeFromLegId schema, open-leg helpers.
  'phase8-returning-leg',
  'phase8-swap',
  'phase8-leg-return',
  // Plan §23.7 — old returning-leg reminders J6–J9 and T10 returning-card resend.
  'phase8-old-leg-reminders',
  // Phase 2 Backup & NAS API.
  'backup-api',
  // Plan §24.7 item 3 — Admin Telegram info/digest auto-delete retention.
  'telegram-message-retention',
  // W1/W6/double-tap odometer hardening — rejected prefill/reuse, manual-close cleanup, atomic confirm claim.
  'odometer-pending-hardening',
  // Future car assignment — defer the driver's Car Trip card until 20 minutes before start.
  'future-assignment-card',
];

// Fail loudly if a test file exists on disk but was never added to SUITES —
// the old hardcoded list silently skipped whole suites for months.
const fs = require('fs');
const onDisk = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith('.test.ts'))
  .map((f) => f.replace(/\.test\.ts$/, ''))
  .sort();
const missingFromList = onDisk.filter((n) => !SUITES.includes(n));
const duplicate = SUITES.filter((n, i) => SUITES.indexOf(n) !== i);
const stale = SUITES.filter((n) => !onDisk.includes(n));
if (missingFromList.length || duplicate.length || stale.length) {
  console.error('run-all.js SUITES does not match backend/test/*.test.ts');
  if (missingFromList.length) console.error('  missing from SUITES:', missingFromList.join(', '));
  if (duplicate.length) console.error('  duplicated in SUITES:', [...new Set(duplicate)].join(', '));
  if (stale.length) console.error('  listed but no file:', stale.join(', '));
  process.exit(1);
}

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
