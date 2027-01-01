# Odometer Issues Feature — Improvement Plan (Deep-Checked)

## 1. Purpose and Scope

This plan covers the next work for the odometer issue feature after the
recent/older 30-day split. It does not change production data and does not
implement any phase yet.

## 2. Why This Plan Is Needed

- The feature now shows recent and older odometer issue counts.
- Production currently has 63 older car-trip odometer issues and 2 recent
  ferry issues.
- Counts and filtered lists exist, but staff still cannot see the exact
  reason, owner, status, or correction path for each issue.
- Without follow-up work, older issues can remain open forever and new
  issues can continue to appear.

## 3. Current State (Deep-Checked)

### 3.1 Backend

- `backend/src/cars/odometer-issues.service.ts`
  - `carSummary()` and `ferrySummary()`.
  - Returns `{ count, olderCount }`.
  - `count` = issues from the last 30 days.
  - `olderCount` = issues older than 30 days.
- `backend/src/workflow/workflow.service.ts`
  - `carOdometerIssueRequestIds(bucket)` repeats the same issue rules.
  - Supports `recent` and `older`.
  - `list()` applies the issue filter only when `docType === 'CAR_REQUEST'`.
- `backend/src/workflow/workflow.controller.ts`
  - Accepts `odometerIssue=1`, `odometerIssue=true`, and
    `odometerIssue=older`.

### 3.2 Frontend

- `frontend/src/pages/Dashboard.tsx`
  - Shows car and ferry recent issue counts.
  - Car card links to `/car-requests?tab=requests&odometerIssue=1`.
  - Shows an Older issues link when `olderCount > 0`.
- `frontend/src/pages/CarRequests.tsx`
  - Has `Odometer issues` and `Older issues` toggle buttons.
  - Shows counts on both buttons.
  - Shows a clear empty-state message for recent issues.

### 3.3 Tests and Production

- Backend odometer tests cover the recent/older split.
- Request list filter tests cover recent and older buckets.
- Night gate passed with 111/111 suites.
- Production API verified:
  - car: `{ count: 0, olderCount: 63 }`
  - ferry: `{ count: 2, olderCount: 0 }`
  - car recent list total: 0
  - car older list total: 63

### 3.4 Existing Related Systems

- `backend/src/cars/trip-reminders.service.ts`
  - Car kilo nudge after 15 minutes.
  - Car kilo stall alert after 60 minutes.
  - Uses `NotificationsService` and `TelegramService`.
- `backend/src/cars/ferry-reminders.service.ts`
  - Ferry rejected odometer nudge after 60 minutes.
  - Ferry 17:40 digest.
  - 24-hour auto-cancel handling.
- `backend/src/notifications/notifications.service.ts`
  - Uses `NotificationType.REMINDER`.
  - No dedicated odometer notification type exists.
- `backend/src/telegram/telegram.service.ts`
  - Handles odometer capture, rejected reason, pending photo, and OCR
    cross-check flow.
- `backend/prisma/schema.prisma`
  - `OdometerGapNote` model exists for fleet odometer gaps.
- `docs/odo-correction-plan.md`
  - Documents a manual wrong-vehicle odometer correction case.
- `docs/ODOMETER_OCR_PLAN.md`
  - Documents a planned OCR cross-check feature. It is not implemented.

### 3.5 Current Gaps

1. No issue reason is exposed to users.
2. No resolve, dismiss, or reopen action exists.
3. No owner, priority, or due date is tracked.
4. Missing odometer values are currently allowed and later flagged.
5. No bulk correction flow exists.
6. No filtered list exists for ferry odometer issues.
7. Issue rules are duplicated in two backend files.
8. The 30-day bucket uses query-time `NOW()`.
9. No management reporting exists for issue trends.
10. Existing reminder services are not connected to this issue view.

## 4. Issue Reason Catalog

### Car issue reasons

- `CAR_COMPLETED_MISSING_READING`
  - `request.status = COMPLETED`
  - `startOdoKm IS NULL OR endOdoKm IS NULL`
- `CAR_PENDING_READY_MISSING_START`
  - `pendingOdoStage = READY`
  - `startOdoKm IS NULL`
- `CAR_PENDING_BACK_MISSING_END`
  - `pendingOdoStage = BACK`
  - `endOdoKm IS NULL`
- `CAR_REJECTED_NOT_CORRECTED`
  - Audit log `CAR_ODOMETER_REJECTED` exists for READY or BACK.
  - No later `CAR_ODOMETER_RECORDED` or `CAR_ODOMETER_CORRECTED`
    for the same stage.

### Ferry issue reasons

- `FERRY_CLOSED_MISSING_READING`
  - `status = CLOSED`
  - `startOdoKm IS NULL OR endOdoKm IS NULL`
- `FERRY_OPEN_MISSING_START`
  - `status = OPEN`
  - `startOdoKm IS NULL`
- `FERRY_REJECTED_UNRESOLVED`
  - `rejectedOdoStage IS NOT NULL`
  - `rejectedOdoResolvedAt IS NULL`

### Trip date rule

- Car:
  `COALESCE(endOdoAt, driverBackAtOfficeAt, car_requests.endDate,
  assignedAt, request_documents.createdAt)`
- Ferry:
  `COALESCE(endedAt, startedAt)`

## 5. Expected Benefits After Completion

- Staff can see exactly why each trip is flagged.
- Older issues can be assigned, resolved, or dismissed with an audit trail.
- New odometer issues are reduced at the source.
- The backlog can be cleared faster with bulk actions.
- Management gets clear trend and root-cause visibility.
- Dashboard alerts become actionable instead of only informational.

## 6. Implementation Plan

### Phase 0 — Baseline (Done)

- Split odometer issues into recent and older buckets.
- Add Dashboard count and Older issues link.
- Add Car Requests recent/older toggle.
- Add backend and frontend tests.
- Deploy and verify production.

Acceptance:
- Production counts are correct.
- Recent and older filters return the expected totals.

### Phase 1 — Issue Reason and Detail View

Deliverables:
- Add `reason` and `reasonLabel` to odometer issue responses.
- Show the reason in Car Requests list and detail view.
- Add tests for each reason.

Dependencies:
- None.

Acceptance:
- Every issue row has exactly one reason.
- Counts do not change.

### Phase 2 — Resolve and Dismiss Workflow

Deliverables:
- Add issue status: Open, In progress, Resolved, Dismissed.
- Add resolve and dismiss actions with required note.
- Store actor, timestamp, and reason.
- Write audit log entries for status changes.
- Exclude resolved and dismissed issues from counts.

Dependencies:
- Phase 1.

Acceptance:
- Resolved issues no longer appear in counts.
- Each status change has an audit record.

### Phase 3 — Prevention at Trip Close

Deliverables:
- Require departure odometer before a car trip can be marked ready.
- Require return odometer before a car trip can be closed.
- Require start and end odometer before a ferry trip can be closed.
- Keep existing monotonic checks.
- Show clear validation messages.

Dependencies:
- Phase 1.

Acceptance:
- Normal close paths cannot complete without required odometer values.
- Existing rejected-reading handling still works.

### Phase 4 — Bulk Correction and Backlog Cleanup

Deliverables:
- Add a bulk correction screen for older issues.
- Allow selecting multiple trips.
- Allow entering corrected odometer values.
- Show before and after values and reason.
- Add a dry-run preview before saving.
- Restrict the action to authorized users.

Dependencies:
- Phase 2.

Acceptance:
- The 63-item backlog can be corrected with full audit history.
- Vehicle mileage is not changed without review.

### Phase 5 — Notifications and Escalation

Deliverables:
- Add a daily or weekly digest for open older issues.
- Add threshold alerts, for example when older issues exceed 10.
- Reuse `NotificationsService`, existing cron services, and Telegram
  where appropriate.
- Add notification settings and opt-out rules.

Dependencies:
- Phase 2.

Acceptance:
- Notifications are sent once per period.
- No duplicate notifications are created.

### Phase 6 — Reporting and Analytics

Deliverables:
- Add trend charts by month.
- Break down issues by driver, vehicle, department, and reason.
- Add export for audit and management review.

Dependencies:
- Phase 1.

Acceptance:
- Report filters match the issue rules exactly.

### Phase 7 — Code Consolidation

Deliverables:
- Move shared issue rules into one backend helper.
- Make Dashboard summary and Car Requests list use the same rule source.
- Add tests that compare both outputs.

Dependencies:
- Phase 1.

Acceptance:
- No duplicated issue SQL remains.
- Summary and list counts always match.

### Phase 8 — Ferry Issue List Parity

Deliverables:
- Add a filtered list for ferry odometer issues.
- Reuse the recent/older pattern.
- Add Dashboard links for ferry issues.

Dependencies:
- Phase 7.

Acceptance:
- Ferry issues can be opened from the Dashboard.
- Ferry counts match the list totals.

### Phase 9 — Documentation Alignment

Deliverables:
- Cross-reference this plan with `docs/odo-correction-plan.md`.
- Cross-reference this plan with `docs/ODOMETER_OCR_PLAN.md`.
- Keep separate scopes clear.

Dependencies:
- None.

Acceptance:
- No duplicate or conflicting plan scope remains.

## 7. Plan Progress

| Phase | Work | Status | Notes |
|---|---|---|---|
| 0 | Recent/older split baseline | Done | Deployed and verified in production |
| 1 | Issue reason and detail view | Not started | Highest value next step |
| 2 | Resolve/dismiss workflow | Not started | Needed for backlog ownership |
| 3 | Prevention at trip close | Not started | Reduces future issues |
| 4 | Bulk correction | Not started | Clears existing backlog |
| 5 | Notifications and escalation | Not started | Reuse existing reminder services |
| 6 | Reporting and analytics | Not started | Management visibility |
| 7 | Rule consolidation | Not started | Reduces drift risk |
| 8 | Ferry list parity | Not started | Improves consistency |
| 9 | Documentation alignment | Not started | Avoids duplicate plans |

## 8. Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Summary and list counts can drift | Consolidate rules in Phase 7 |
| Bulk correction can corrupt vehicle mileage | Dry-run preview and audit trail |
| Close validation may block exceptional cases | Allow override with required reason |
| Notifications may spam users | Idempotent jobs and settings |
| Audit-log subqueries may be slow | Add indexes and test with production-size data |

## 9. Related Documents

- `docs/odo-correction-plan.md`
- `docs/ODOMETER_OCR_PLAN.md`
- `backend/src/cars/odometer-issues.service.ts`
- `backend/src/workflow/workflow.service.ts`
- `frontend/src/pages/Dashboard.tsx`
- `frontend/src/pages/CarRequests.tsx`

## 10. Out of Scope for This Plan

- No production data changes.
- No database migration until a phase is approved.
- No changes to unrelated request workflows.
- No automatic correction of odometer values without user review.
- No implementation of OCR, which remains in `docs/ODOMETER_OCR_PLAN.md`.
