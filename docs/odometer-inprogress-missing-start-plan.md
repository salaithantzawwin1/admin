# Dashboard Odometer Issues — IN_PROGRESS Trips Missing Departure Reading

Date: 2026-12-22
Status: Proposed (no code changed yet)
Related: `docs/odometer-issues-improvement-plan.md`

## 1. Purpose and Scope

Close a blind spot in the car odometer-issue rule:

- A request can be `IN_PROGRESS` with no departure odometer and no
  `pendingOdoStage`.
- Today the dashboard does not count that trip as an odometer issue.
- This plan defines the rule change, its guards, tests, and rollout.
- Section 9 also defines the Web UI path to clear a pending READY capture
  before Change assignment (the CAR-202612-0077 case).

This plan does not change production data and does not implement code yet.

## 2. Problem Statement (Deep-Checked)

### 2.1 Production Evidence — CAR-202612-0077

On 2026-12-22 the trip was moved from 5P8390 to 4E2241 with the normal
`reassign` flow. That flow clears every odometer field and the armed capture:

- Request status: `IN_PROGRESS`
- Vehicle: 4E2241, assignment active
- `startOdoKm`, `startOdoAt`, `startOdoPhoto`: null
- `endOdoKm`: null
- `pendingOdoStage`: null
- `car_trips` row: none
- Driver has not sent the new departure photo/number yet

Because the pending capture was cleared, the current dashboard rule matches
none of its branches:

1. `COMPLETED` with missing start/end km — request is not `COMPLETED`.
2. `pendingOdoStage = 'READY'` with null start km — pending is null.
3. `pendingOdoStage = 'BACK'` with null end km — pending is null.
4. Unresolved `CAR_ODOMETER_REJECTED` audit — none for this request.

So CAR-202612-0077 disappeared from the dashboard count while its departure
reading is still missing.

### 2.2 Current Dashboard Counts

Production check before this change:

- Car recent (30 days): 1 — CAR-202612-0070
- Car older: 63
- Only live `IN_PROGRESS` car request: CAR-202612-0077
  (missing departure reading, no pending capture)

### 2.3 Current Rule Locations

The same rule is written in two places and both must stay in sync:

- `backend/src/cars/odometer-issues.service.ts` — `carSummary()`
- `backend/src/workflow/workflow.service.ts` —
  `carOdometerIssueRequestIds(bucket)`

If only one place changes, the dashboard count and the filtered
Car Requests list will disagree.

## 3. Recommendation — Should This Be Done?

**Yes, with a time gate.**

A blanket rule "every `IN_PROGRESS` trip with null start km and no pending
capture is an issue" is not safe. Assigning a future booking already sets the
request to `IN_PROGRESS`, sometimes days before the trip. Without a time gate
every newly assigned future trip would appear as an odometer issue and the
dashboard would become noisy.

Do it with these guards:

- Only the live assignment (`releasedAt IS NULL`).
- Only after the planned start time plus a grace period.
- Only when no departure reading exists in either store:
  `car_assignments.startOdoKm` and `car_trips.startMileage`.
- Do not flag a trip whose `car_trips` row is `STARTED` with a departure
  `startMileage` (web Start trip writes the reading only to `car_trips`).

With these guards the rule catches CAR-202612-0077 now and avoids false
alerts on normal future bookings.

### 3.1 Proposed Condition

Add this branch to both rule copies:

```sql
OR (
  r.status = 'IN_PROGRESS'
  AND a."releasedAt" IS NULL
  AND a."startOdoKm" IS NULL
  AND a."pendingOdoStage" IS NULL
  AND cr."startDate" <= NOW() - INTERVAL '15 minutes'
  AND NOT EXISTS (
    SELECT 1 FROM car_trips t
    WHERE t."assignmentId" = a.id
      AND (t.status = 'STARTED' OR t."startMileage" IS NOT NULL)
  )
)
```

Notes:

- 15 minutes matches the existing kilo-nudge delay
  (`KILO_NUDGE_AFTER_MS = 15 * 60 * 1000` in `trip-reminders.service.ts`).
  The constant is currently not exported: export it or move it to a shared
  module and use it in both rule queries so the value cannot drift.
- `car_trips.startMileage` is used by the web "Start trip" flow. Do not
  count a trip that already has that departure reading.
- The existing trip-date rule stays unchanged:
  `COALESCE(a."endOdoAt", a."driverBackAtOfficeAt", cr."endDate", a."assignedAt", r."createdAt")`.
  For CAR-202612-0077 this is `endDate` (2026-12-22 10:00 UTC), so it lands
  in the recent 30-day bucket.

### 3.2 Match Matrix

| State | Counted? |
|---|---|
| Future booking already assigned (`IN_PROGRESS`, before start + 15 min) | No |
| Active trip, driver tapped Ready, waiting for photo/km (pending READY) | Yes (existing branch) |
| Active trip, pending cleared by reassign, no departure km | Yes (new branch) |
| Active trip started from web with `car_trips.startMileage` | No |
| Active trip past start, no departure km, no pending | Yes (new branch) |
| Completed trip missing start or end km | Yes (existing branch) |
| Pending return (BACK) with null end km | Yes (existing branch) |

## 4. Expected Data Impact

Current production after the change:

- Car recent: 1 to **2** (CAR-202612-0070 and CAR-202612-0077)
- Car older: 63 stays **63**
- Recent filtered list adds CAR-202612-0077

No ferry rule changes.

## 5. Implementation Plan

### Phase 1 — Backend Rule

1. Add the new `IN_PROGRESS` branch to `carSummary()` in
   `backend/src/cars/odometer-issues.service.ts`.
2. Add the same branch to `carOdometerIssueRequestIds()` in
   `backend/src/workflow/workflow.service.ts` (inside the shared `WHERE`
   before `dateFilter`).
3. Keep both queries identical. Prefer extracting shared SQL text later
   (improvement plan Phase 7); for now copy the exact condition and add a
   comment pointing to the other file.
4. No controller, API shape, or frontend change is required. The existing
   `{ count, olderCount }` summary and `odometerIssue=1|older` filter keep
   working.

### Phase 2 — Tests

Add or extend tests:

- `backend/test/odometer-issues.test.ts`
  - IN_PROGRESS + null start + null pending + startDate older than 15 min = recent issue.
  - Same but assigned future startDate = not counted.
  - Same but `releasedAt` not null = not counted.
  - Same but `car_trips.startMileage` recorded = not counted.
  - Existing COMPLETED / READY / BACK / rejected cases unchanged.
  - Older bucket still counts by the existing trip-date rule.
- `backend/test/requests-list-filters.test.ts`
  - `odometerIssue=1` and `odometerIssue=older` return the same IDs as the summary rule.
- Keep the count parity check between dashboard count and list total.

### Phase 3 — Verification and Rollout

1. Run backend tests for odometer issues and request list filters.
2. Typecheck/build frontend if any touched file is shared (none expected).
3. Deploy to testing (`NO_PULL=1` or normal testing flow).
4. Verify on testing:
   - recent count increases for an active trip with missing departure km;
   - future assigned booking is not counted;
   - list count equals dashboard count for both buckets.
5. Production backup, then deploy to production.
6. Verify production:
   - car summary returns `{ count: 2, olderCount: 63 }`;
   - recent list contains CAR-202612-0077 and CAR-202612-0070;
   - older list total remains 63.

## 6. Risks and Mitigations

- **False positives for upcoming assigned trips** — mitigated by
  `startDate <= NOW() - 15 minutes`.
- **Duplicate counting** — one issue per assignment (`DISTINCT a.id`) and
  only live assignment for the new branch.
- **Old stuck IN_PROGRESS requests** — check before deploy. Current
  production has only one IN_PROGRESS car request (CAR-202612-0077).
- **Count/list mismatch** — change both queries and add parity test.

## 7. Out of Scope / Follow-ups

- Web UI path to clear a pending READY capture and then Change assignment —
  specified in Section 9 of this plan.
- Issue reason/detail labels in the Car Requests list
  (`docs/odometer-issues-improvement-plan.md`, Phase 1).
- Auto-resolving the issue when the driver sends the departure photo/number:
  the new branch stops matching once `startOdoKm` or
  `car_trips.startMileage` is set.

## 8. Open Questions

1. Grace period choice: 15 minutes (matches kilo nudge) or longer?
2. Should a still-active trip past its planned end count as a stronger
   "overdue return + missing departure" reason later?
3. Should the issue card label say "Departure reading missing (trip in
   progress)" once reason labels are added?

## 9. Related Fix — Web UI Path to Clear a Pending Capture and Change Assignment

### 9.1 Decision

- Keep clearing the pending capture and changing the assignment as two
  separate, explicit admin actions.
- Do NOT auto-clear inside `reassign`: an armed READY tap can mean the car
  is physically out. Admin must confirm the car did not leave the office.
- Clearing records an audit line. After it succeeds, the existing
  `reassign` guard (`isOutOnRoad`) passes without changes to `reassign`.

### 9.2 Backend

New endpoint:

`POST /cars/requests/:requestId/odometer/clear-pending`
(permission `cars.assign`, body `{ comment: string }`, 2-500 chars
required and trimmed; see Section 10.6)

Eligibility — all must match:

- Live assignment (`releasedAt IS NULL`) and request `IN_PROGRESS`.
- No `car_trips` row exists for this assignment at all — including
  `NOT_STARTED`, `STARTED`, `COMPLETED` or `CANCELLED` rows.
- `pendingOdoStage = 'READY'` only (never `BACK`).
- `startOdoKm`, `startOdoAt`, `startOdoPhoto`, `driverArrivedAt`,
  `endOdoKm` and `endOdoAt` are all null.
- If any check fails, return a clear 400/409 error with a stable error
  code (see Section 10.5), for example:
  "Departure km already recorded — close the trip with the return km".

Implementation:

1. Add `CarsService.clearPendingOdometer(requestId, comment, actor)` with
   the atomic conditional update and error propagation in Section 10.1-10.2.
2. Clear the pending columns on `car_assignments`:
   `pendingOdoStage`, `pendingOdoPhoto`, `pendingOdoFileId`,
   `pendingOdoKm`, `pendingOdoAt`.
3. Add a public async `TelegramService.discardPendingOdo(assignmentId)`.
   The existing `clearPending` is private and `forgetOdometer` does not
   await it. The new method clears the in-memory `pendingOdo` map, the DB
   pending columns and the pending photo file on disk. It must propagate
   failures (Section 10.1), not swallow them like `clearPending` does.
4. Write an audit log `CAR_ODOMETER_PENDING_CLEARED` with:
   `stage`, `pendingOdoAt`, `pendingOdoKm`, `hasPhoto`, admin actor and
   `comment`.
5. Do not change `reassign` or `release`. After the pending capture is
   cleared, `isOutOnRoad` becomes false and Change assignment works.

### 9.3 Frontend

`frontend/src/components/OdometerBox.tsx`:

- When `pendingOdoStage === 'READY'` and no pending photo exists, show:
  "🚦 Driver tapped Ready — waiting for odometer photo/number".
- When `canAssign` (`cars.assign`) is true and the assignment passes the
  safe UI check (`pendingOdoStage === 'READY'` and `startOdoKm` is null),
  show a "Clear pending Ready" button. Do not rely on `canManageOdometer`;
  the endpoint requires `cars.assign`. The server validates the remaining
  eligibility and returns a stable error code/message for the dialog.
- Confirm dialog explains: admin confirms the car has not left the office;
  after clearing, Change vehicle / driver becomes available. Ask for a
  required note and send it as `comment`.
- On success, reload the panel (`onSaved` / `load()`).

`frontend/src/components/CarPanel.tsx` (Change vehicle / driver section):

- When reassign fails while the assignment is pending READY with no
  departure reading, show a "Clear pending Ready first" hint and button.
  Detect this from assignment fields (not from the error message text).
  If an error code is added, use it; see Section 10.5.
- When `pendingOdoStage = 'BACK'` or `startOdoKm` already exists, show only
  the existing "Close trip with return km" guidance.
- After clearing, admin picks the new vehicle and uses the existing Change
  assignment action.

### 9.4 Tests and Deploy

- Backend tests (`backend/test/odometer-issues.test.ts` or the car odometer
  tests):
  - READY pending capture can be cleared and audit `CAR_ODOMETER_PENDING_CLEARED` is written.
  - BACK pending, existing `startOdoKm`, STARTED trip, non-live assignment are refused.
  - Pending memory, DB columns and pending photo file are cleared.
  - `reassign` succeeds right after a successful clear.
- Frontend typecheck/build.
- Deploy to testing and verify the 0077-like flow:
  clear pending READY with a note → Change vehicle / driver succeeds.
- Production backup, deploy to production, verify.

### 9.5 Acceptance Criteria

- Admin can clear a pending READY capture with a note from the Web UI.
- BACK pending, existing readings and STARTED trips cannot be cleared by this action.
- Audit log `CAR_ODOMETER_PENDING_CLEARED` exists for every clear.
- Change assignment works immediately after the clear.
- `reassign` never clears a pending capture automatically.

## 10. Review Findings — Bug and Error Requirements Before Implementation

These findings amend Section 9 where they are stricter. Do not implement
Section 9 until items 10.1-10.5 are included.

### 10.1 Clear-pending error propagation (High)

- Current `TelegramService.clearPending` catches every error silently
  (`catch {}`). A new `discardPendingOdo()` that only wraps it can report
  success while the pending row is still present.
- `discardPendingOdo()` must await the DB update and throw on failure.
- Delete the pending photo file only after the DB update succeeds.
- Clear the in-memory `pendingOdo` map after the DB update succeeds.
- Write the audit log only after the DB clear is confirmed. If the clear
  fails, return an error and write no `CAR_ODOMETER_PENDING_CLEARED` audit.
- Add a test where the DB update fails: endpoint returns an error and no
  audit row is written.

### 10.2 Atomic conditional update (High)

Do not validate the row first and update it in a second step. A driver can
send a photo or number between the two steps.

Use one conditional write inside a transaction, for example:

```sql
UPDATE car_assignments
SET "pendingOdoStage" = NULL,
    "pendingOdoPhoto" = NULL,
    "pendingOdoFileId" = NULL,
    "pendingOdoKm" = NULL,
    "pendingOdoAt" = NULL
WHERE id = $assignmentId
  AND "releasedAt" IS NULL
  AND "pendingOdoStage" = 'READY'
  AND "startOdoKm" IS NULL
  AND "startOdoAt" IS NULL
  AND "startOdoPhoto" IS NULL
  AND "driverArrivedAt" IS NULL
  AND "endOdoKm" IS NULL
  AND "endOdoAt" IS NULL
RETURNING id;
```

- The request must also be `IN_PROGRESS` and have no `car_trips` row; check
  these in the same transaction or with the same row lock.
- If the update returns 0 rows, return 409 conflict and write no audit.
- A concurrent driver capture must cause the clear to fail as
  not-eligible, not silently drop the new reading.
- Audit `pendingOdoKm`, `pendingOdoAt` and `hasPhoto` must come from the
  row values read before the update (inside the same transaction).

### 10.3 Trip-row eligibility (Medium)

The wording "No `car_trips` row / trip is not `STARTED`" is ambiguous.

- Reject the clear when ANY `car_trips` row exists for the assignment,
  including `NOT_STARTED`, `STARTED`, `COMPLETED` and `CANCELLED` rows.
- Also reject when there is no live assignment, the request is not
  `IN_PROGRESS`, or `endOdoAt` / `endOdoKm` / `driverBackAtOfficeAt` are set.
- Add tests for a `NOT_STARTED` trip row and a `STARTED` trip row: both
  must be refused with the trip error code.

### 10.4 Frontend permission gating (Medium)

- The endpoint requires `cars.assign`. `OdometerBox` receives
  `canManage`, which comes from `canManageOdometer` and can be true for
  users without `cars.assign`. That user would see the button and get 403.
- Gate the button on `canAssign` (`hasPermission('cars.assign')`), not on
  `canManageOdometer`. Pass `canAssign` into `OdometerBox` if needed.
- `OdometerBox` does not receive all server fields (`releasedAt`,
  `driverArrivedAt`, trip status). Do not copy the full eligibility logic
  into the UI. Use a minimal safe check (`pendingOdoStage === 'READY'` and
  `startOdoKm` is null) and let the server enforce the rest.
- Show the server error code/message in the confirm dialog and keep the
  panel unchanged on failure.

### 10.5 Stable error codes instead of message text (Medium)

Add stable error codes to clear-pending responses and test them:

| Code | HTTP | Meaning |
|---|---|---|
| `ODO_PENDING_NOT_FOUND` | 404 | No live assignment or request not IN_PROGRESS |
| `ODO_PENDING_NOT_READY` | 409 | Pending stage missing or not READY (BACK etc.) |
| `ODO_READING_ALREADY_EXISTS` | 409 | Start/end reading or arrival/back stamp exists |
| `ODO_TRIP_ALREADY_STARTED` | 409 | A `car_trips` row exists for the assignment |
| `ODO_PENDING_CLEAR_FAILED` | 500 | DB/clear write failed, no audit written |

- Response shape: `{ code, message }`; message stays human-readable.
  The UI must branch on `code`, not on message text.
- For the reassign "Ride is still out" hint, detect from assignment fields
  (`pendingOdoStage` and `startOdoKm`). If an error code is still wanted,
  add `ODO_RIDE_STILL_OUT` to the existing reassign error without changing
  its guard logic.

### 10.6 Other fixes and clarifications

- Validate `comment` in the request DTO: required, trimmed, 2-500 chars.
  Store `recordId = requestId`, `module = 'CARS'`, admin actor and
  `comment` in the audit log.
- `KILO_NUDGE_AFTER_MS` is a private const
  (`15 * 60 * 1000`). Export it or move it to a shared module and use it
  in both rule queries (see Section 3.1).
- The car summary and list queries call `NOW()` separately. At the exact
  15-minute boundary, count and list can differ for one request briefly.
  Document this tolerance or compute both from one timestamp; add a
  boundary test.
- Production impact numbers (recent 1 to 2) are a snapshot from
  2026-12-22. Re-check the count before deploy; 0077 may have received its
  departure reading by then.
- Existing related gap (not introduced by this plan): web "Start trip" and
  "Complete trip" write mileage only to `car_trips.startMileage` /
  `endMileage`; `car_assignments.startOdoKm` / `endOdoKm` stay null. The
  existing `COMPLETED` branch can therefore flag those trips. Decide the
  expected behaviour (sync the assignment fields on complete, or treat
  `car_trips` mileage as a recorded reading) and add tests. Do not hide
  this behind the new `IN_PROGRESS` branch.

### 10.7 Additional tests required

- Clear succeeds for READY pending with no readings/trip; audit written;
  pending memory, DB columns and pending photo file are cleared.
- Clear refused for BACK pending, existing start/end reading, arrival/back
  stamp, non-live assignment, `NOT_STARTED` trip row, `STARTED` trip row.
- Clear fails when DB update fails; no audit row; error code
  `ODO_PENDING_CLEAR_FAILED`.
- Concurrent capture test: a reading written between check and clear makes
  the clear return 409, and the new reading is kept.
- Permission test: user without `cars.assign` gets 403; frontend button is
  hidden for that user.
- Reassign succeeds right after a successful clear.
- Dashboard summary count equals filtered list total for recent and older
  buckets, including the 15-minute boundary case.

### 10.8 Additional acceptance criteria

- No pending capture is dropped silently on error.
- No audit row is written when the clear fails.
- Clear and Change assignment remain separate actions; `reassign` still
  never clears a pending capture automatically.
