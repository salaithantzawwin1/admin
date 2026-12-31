# CAR Trip — Shared-Trip Seat Capacity Warning & Admin Undo Driver/Vehicle Change — Implementation Plan

- Date: 2026-12-31 (docs-only; proposed; no code/schema/config/deploy change)
- Baseline: Production `:80` = `7cdef32`; Testing `:8030` = `7cdef32`; server `main` = `origin/main` = `f089d79`
- Source gaps: `CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md` §21.4 (seat capacity rule) and §22.4 (undo change gap)
- Priority: P1 — both items; implement Testing-first, then Production only with separate approval
- Migration: **none expected** (new audit actions / `trip_change_logs.changeType` strings only; existing tables/fields are reused)
- Feature flag: seat-capacity warning needs none; undo change requires `car.leg_model=1` (currently enabled on both stacks — recheck before implementation)

---

## 1. Scope and decisions

### 1.1 Shared-trip seat capacity — warning only

**Decision:** show a clear warning when the shared-trip passenger total is above the assigned vehicle's `capacity`; **do not block** the assignment/change.

**Rule (BR-CAP-1):**

```text
For a shared trip on vehicle V:
seat load = current request passengers
          + passengers of every other active shared-group member
            (same sharedTripId, request status APPROVED or IN_PROGRESS)
warning if seat load > V.capacity
```

- Warning text includes: total passengers, vehicle number, capacity, and over-by count.
  Example: `Shared trip: 7 passengers exceed 4E2241's capacity of 4 (over by 3)`.
- A warning never changes HTTP success, request status, vehicle status, driver status, or shared-group membership.
- Existing single-request capacity warning stays as-is: one request over capacity still warns, never blocks.
- For a shared trip, use the **group total** in one warning; do not emit a second single-request capacity warning.
- `vehicle.capacity` remains the source of truth; no passenger-level records are added.

**Where the warning must appear:**

1. `assign()` — ordinary single assignment: existing warning unchanged.
2. `assign()` — shared trip with `share=true` or `shareWithRequestId` (live share): group total.
3. `assign()` — warning return value and `CAR_ASSIGNED` audit `newValue.warnings`.
4. `reassign()` — changing vehicle/driver moves this request off its old shared group; warn if this request's passengers exceed the new vehicle capacity, return it, and write it to `CAR_REASSIGNED` audit `newValue.warnings`.
5. `admin-edit` passengers on an assigned/shared trip: recompute warning with the new passenger count and include it in the response and the existing audit `newValue.warnings` (if this path is confirmed useful during Stage 1).
6. UI pre-check in `CarPanel`:
   - live share candidate selected: show group total before Assign;
   - single vehicle picked: existing capacity warning unchanged;
   - reassign target vehicle: show target capacity warning through `change-impact` preview;
   - plain shared partner (`share=true` without live candidate): show the server warning in the assignment result if partner is only resolved at commit time; do not fake a group total in the browser.

**Active member definition:** same `sharedTripId`, `request.status` is `APPROVED` or `IN_PROGRESS`, and `requestId` is not the current request. Exclude `DRAFT`, `SUBMITTED`, `PENDING_APPROVAL`, `REJECTED`, `CANCELLED`, `ON_HOLD`, `INCOMPLETE`, `COMPLETED`, `CLOSED`.

### 1.2 Admin-only undo driver/vehicle change

**Decision:** Administration (`cars.assign`) can undo the **latest** active driver/vehicle change on a request with a mandatory reason and an audit record.

**Actual change paths in scope** (all created by `CarsService.reassign()`):

| Mode | When it is used | Old leg after change | New leg after change |
|---|---|---|---|
| `REASSIGN` | Before departure (or no start odometer) | `RELEASED` | `ASSIGNED` |
| `DRIVER_TAKEOVER` | Start odometer recorded, before departure; same vehicle + new driver | `RELEASED` (keeps start odometer) | inherits start odometer / ready state |
| `DRIVER_HANDOVER` | After departure; same vehicle + new driver, waiting for Hand Over / Take Over | stays `DEPARTED` | `WAITING_HANDOVER` |
| `VEHICLE_DRIVER_CHANGE` | After departure; new vehicle + new driver | `RETURNING` | `ASSIGNED` (fresh cycle) |

**Not in scope for v1 (must return a clear 409/400, no data change):**

- Initial assignment (`CAR_ASSIGNED` / `SHARE_JOIN`) — use release/reassign instead.
- `Report Issue → Assign Replacement` / `INCOMPLETE` / manual close / cancel.
- A change that split a shared group (`confirmSharedSplit` / `CAR_REASSIGNED` `newValue.sharedSplit=true`); restoring a shared group automatically is a separate design.
- Undo after the new driver has Noted, or after the old leg has a return/end odometer, handover odometer, Back at Office, issue, completed/cancelled state, or new-leg expense.
- `car.leg_model` disabled.
- Change after a later change was already made (only the latest change is undoable; never skip over a newer change).

**Preconditions (all checked inside a locked transaction):**

1. Request is `IN_PROGRESS`, assignment exists and `releasedAt == null`.
2. `car.leg_model=1`; latest relevant `trip_change_logs` row has `changeType` in `REASSIGN | DRIVER_TAKEOVER | DRIVER_HANDOVER | VEHICLE_DRIVER_CHANGE` and its `newLegId === assignment.activeLegId`.
3. Old leg and new leg both exist for this assignment; old leg matches the change log.
4. No Back at Office, no end odometer, no `issueReportedAt`, trip is not `COMPLETED`/`CANCELLED`/`WAITING_REPLACEMENT`.
5. New leg has not progressed:
   - `newLeg.driverNotedAt == null` (the mandatory attachment rule);
   - no new driver action: `takeoverAt == null`, `handoverOdoAt == null`, `handoverConfirmedAt == null`;
   - no new end odometer, Back at Office, pending odometer, or expense attached to the new leg;
   - for fresh modes (`REASSIGN`, `VEHICLE_DRIVER_CHANGE`): no start odometer / Ready / Depart on the new leg.
6. Old leg has not finished:
   - `endOdoKm == null`, `endOdoAt == null`, `driverBackAtOfficeAt == null`;
   - handover stamps `handoverOdoAt == null` and `handoverConfirmedAt == null`;
   - for `VEHICLE_DRIVER_CHANGE`: old leg is still `RETURNING` (not returned);
   - for `DRIVER_HANDOVER`: old leg is still `DEPARTED` (Hand Over not completed).
7. Old vehicle/driver are not currently held by another live booking/assignment/ferry; old vehicle is not `OUT_OF_SERVICE`/`UNDER_MAINTENANCE`.
8. New vehicle/driver are only held by this request (so they can be released); no other live request uses them.
9. No shared-group split (`CAR_REASSIGNED.newValue.sharedSplit === true`) and request is not currently in another live shared group that would be disturbed.
10. Reason is mandatory after trimming (1–500 chars), same policy as `Undo Back at Office`.

---

## 2. Implementation design — A. Shared-trip seat capacity warning

### 2.1 Backend helper

Add one small helper in `backend/src/cars/cars.service.ts` (private method or local module) used by `assign()`, `reassign()`, `admin-edit`, and read-only preview:

```text
sharedSeatLoad(db, { requestId, passengers, sharedTripId, vehicle, excludeRequestId? })
  -> { capacity, requestPassengers, groupPassengers, totalPassengers, overBy, warning? }
```

- `groupPassengers`: sum of `passengers` for `car_requests` with the same `sharedTripId`, `requestId != current`, and active request status (`APPROVED`/`IN_PROGRESS`).
- If no `sharedTripId` or no other members: `groupPassengers = 0`; use the existing single-request capacity check.
- Warning is generated only when `totalPassengers > capacity`.
- Keep warning text in the existing English server-warning style; UI renders it in the existing amber warning block.

### 2.2 `shareCandidates()` and preview data

`backend/src/cars/cars.service.ts` `shareCandidates(requestId)` currently returns destination/vehicle/driver/stage only. Extend each candidate with read-only seat data:

- `passengers` (partner's own passengers) — needed by the UI;
- `sharedGroupLoad` / `totalPassengersWithThisRequest` and `vehicleCapacity` (or have the UI call the preview endpoint below; pick one shape and pin it in tests).

Recommended: add a small read-only preview endpoint so the browser shows one consistent calculation:

- `GET /cars/requests/:requestId/seat-preview?vehicleId=&driverId=&shareWithRequestId=`
- Same auth as `change-impact`; returns `{ capacity, requestPassengers, groupPassengers, totalPassengers, overBy, warning }` or `null` when no vehicle.
- Read-only; no writes, no audit row, no blocking.

Also extend `GET /cars/requests/:requestId/change-impact` response with a seat preview for the target vehicle/driver so the existing Change vehicle/driver dialog can show the warning before confirmation.

### 2.3 `assign()`

In `backend/src/cars/cars.service.ts` `assign()`:

1. Keep the existing single-request check for an ordinary assignment.
2. Inside the transaction, after the shared group is resolved/stamped (`txPartner` live share or the overlapping plain-share partner), query active group passengers and compute `sharedSeatLoad`.
3. If warning exists, push **one** capacity warning (avoid duplicate single-request capacity message).
4. Return it in the existing `warnings` array.
5. Write it to `CAR_ASSIGNED` audit `newValue.warnings`.
6. Never throw for capacity. Do not change the success shape or `IN_PROGRESS` transition.

Race note: because this is warning-only, a concurrent join can change the final load. Computing inside the transaction gives the best available snapshot; no lock/long transaction is added just for a warning.

### 2.4 `reassign()` and `admin-edit`

- `reassign()`: after the target vehicle is loaded, compute the target request's seat warning (this request's passengers, because reassign clears its shared-group stamp). Add to the returned result and `CAR_REASSIGNED` audit `newValue.warnings`.
- `admin-edit` (passenger change): after updating `passengers`, recompute with the current shared group and include the warning in the response/audit. If the existing admin-edit response is not shown in `CarPanel`, return it and toast/display in the dialog.
- `changeImpact()`: include `seatCapacity` warning for the selected target vehicle; UI shows it in the confirmation dialog.

### 2.5 Frontend (`frontend/src/components/CarPanel.tsx`)

- Assign dialog warning block (already around `typeWarning`/`paxWarning`):
  - single pick: keep existing message;
  - live share selected: show `Shared trip: X passengers exceed <vehicle>'s capacity of Y (over by Z)`;
  - share checkbox with picked vehicle/driver and no live candidate: call the preview endpoint when the vehicle/driver changes, show the warning if returned.
- Reassign dialog: show `seatCapacity.warning` from `change-impact` in the same amber block. Still allow `Change assignment`.
- Keep wording `warning` / `Assign only if ...` or `Change only if ...`; do not add a blocking confirm gate.
- Pin UI behavior in a test (existing frontend-pin style in `car-undo-back.test.ts` or a new test file).

### 2.6 Tests for A

New backend test: `backend/test/shared-seat-capacity.test.ts` (mock Prisma, real `CarsService`; add to `backend/test/run-all.js`):

1. Single request over capacity still warns and succeeds (existing behavior preserved).
2. Shared join with `2 + 3` passengers into a 4-seat car returns warning, succeeds (`IN_PROGRESS`), audit contains warning.
3. Shared join exactly equal to capacity returns no warning.
4. Live share with a partner that already has another active shared member sums **all** active members + current request.
5. Plain `share=true` resolves the overlapping partner and sums the group; no partner still returns the existing error.
6. Completed/cancelled/released group members are excluded from load.
7. `shareCandidates()` and preview return correct load/capacity/warning.
8. `reassign()` to a smaller car returns warning + audit; `changeImpact()` preview contains it.
9. `admin-edit` passenger change recomputes warning (if implemented in Stage 1).
10. Warning never blocks and never changes assignment status.

Frontend test/pins: `CarPanel.tsx` reads preview/warning fields and renders warning without blocking the Assign/Change button.

---

## 3. Implementation design — B. Admin-only undo driver/vehicle change

### 3.1 API and server verdict

New endpoint in `backend/src/cars/cars.controller.ts`:

```text
POST /cars/requests/:requestId/undo-change
  @RequirePermissions(PERMISSIONS.CARS_ASSIGN)
  body: { reason: string }        // required, trimmed, 1..500 chars
```

New service method in `backend/src/cars/cars.service.ts`:

```text
undoLastChange(requestId, actor, reason) -> {
  success, requestId, assignmentId,
  restoredLegId, restoredVehicleId, restoredDriverId,
  cancelledLegId, cancelledVehicleId, cancelledDriverId,
  auditAction: 'CAR_REASSIGN_UNDONE'
}
```

Panel response: in `findByRequest()` add a server verdict similar to `canUndoBackAtOffice`:

```text
canUndoChange: {
  allowed: boolean,
  reason?: string,              // why not allowed, for tooltip/disabled state
  oldVehicleNo?, oldDriverName?,
  newVehicleNo?, newDriverName?,
  changeType?: 'REASSIGN' | 'DRIVER_TAKEOVER' | 'DRIVER_HANDOVER' | 'VEHICLE_DRIVER_CHANGE'
}
```

The UI must use this verdict; the POST repeats all guards and is authoritative.

### 3.2 Undo algorithm

Use one transaction in `CarsService.undoLastChange()`:

1. **Serialize:** lock the assignment row (e.g. `SELECT ... FOR UPDATE` or the same advisory-lock pattern as leg sync) and re-run guards inside the transaction.
2. **Resolve target:** load latest `trip_change_logs` row for the assignment with an undoable `changeType`; require its `newLegId` equals `assignment.activeLegId`; no later change log for a new change/undo on top.
3. **Restore old leg:**
   - read old leg and change-log `before` snapshot;
   - restore old leg `status` to its pre-change status (`ASSIGNED` / `NOTED` / `READY` / `DEPARTED` as applicable; restore from `before.status` where present and verify against old-leg stamps);
   - clear old leg `releasedAt` if the change released it;
   - restore `odoStatus` with `deriveLegOdoStatus()` (old leg with start/end/departed keeps `ACTIVE`; a pre-run leg remains active when restored);
   - for `VEHICLE_DRIVER_CHANGE`, change old leg from `RETURNING` back to `DEPARTED`; for `DRIVER_HANDOVER`, keep old leg `DEPARTED` (it was not closed while waiting).
4. **Cancel new leg (do not delete history):**
   - mark the new leg `CANCELLED`, set `odoStatus` (`RELEASED` for an unused leg) and `releasedAt` now;
   - keep its `changeFromLegId`/`handoverFromLegId` history and audit links; no row deletion.
5. **Restore assignment projection:**
   - set `activeLegId = oldLeg.id`;
   - copy back old-leg values for vehicle/driver and stamps/odometer fields (`driverNotedAt`, `driverArrivedAt`, `departedAt`, `startOdo*`, `endOdo*`, `handover*`, `takeoverAt`, `telegramMessageId`, assignedAt/assignedBy, etc. — use the explicit `LEG_COPY_FIELDS`-style mapping, not a blind object overwrite);
   - keep requester ETA/wait fields consistent (do not accidentally clear the requester's current ETA/delay).
6. **Restore mirrors/request:**
   - update `car_trips` mirror: `legId = oldLeg.id`, trip status (`NOT_STARTED` / `STARTED` / `WAITING_HANDOVER` as pre-change), `startMileage` / `endMileage` from old leg;
   - restore `car_requests.vehicleId` / `driverId`; do **not** restore `sharedTripId` automatically in v1 (split changes are blocked).
7. **Restore vehicle/driver status:**
   - old vehicle `IN_USE` (only if not out of service/maintenance — guarded before), old driver `ON_TRIP` (if any);
   - new vehicle `AVAILABLE` only if no other live request/assignment/open ferry/returning leg uses it; new driver `AVAILABLE` only if no other live request/assignment uses them; otherwise abort/rollback.
8. **Audit and history:**
   - add `trip_change_logs` row: `changeType: 'UNDO_CHANGE'`, `oldLegId` = cancelled new leg, `newLegId` = restored old leg, `reason`, actor, `before`/`after` snapshots, `legId` = restored old leg;
   - write `audit_log` action `CAR_REASSIGN_UNDONE` with `oldValue` (current changed vehicle/driver, newLegId, change log id), `newValue` (restored old vehicle/driver, oldLegId, reason, prior change type, request status); never delete/rewrite the previous `CAR_REASSIGNED` audit.
9. **After commit (best effort, never roll back DB):**
   - `forgetOdometer(assignment.id)`;
   - remove/retract the new driver's card/leg card and pending Hand Over/Take Over cards using existing Telegram card helpers (`retireDriverCard`, `retractLegCard`, etc.);
   - re-send the old driver's assignment card if it is due (`isDriverCardDue` / started trip), otherwise the normal T-20 sweep handles a future card; do not leave a stale “trip is no longer yours” state;
   - refresh requester notification/card using the existing changed-assignment/requester refresh path (restored vehicle/driver wording; add/pin a template key only if existing wording cannot express “restored”);
   - publish SSE events: `assignment.updated`, `request.updated`, old and new `driver.updated`.

Idempotency/concurrency: a second click after success sees no undoable latest change (`UNDO_CHANGE` is latest) and returns 409; if two admins race, the assignment lock makes one win and the other re-check and fail with no partial DB change.

### 3.3 Frontend (`frontend/src/components/CarPanel.tsx`)

- Add `canUndoChange` type to the car panel payload (next to `canUndoBackAtOffice`).
- In the `Change vehicle / driver` disclosure (near the existing change controls), show:
  - button `↩ Undo last driver/vehicle change` only when `canUndoChange.allowed === true` and `canAssign`;
  - description naming the change to undo: old → current vehicle/driver and the mode (e.g. `Restore 4E2241 / Kyaw Thiha Maw`).
- ConfirmDialog:
  - title `Undo last driver/vehicle change?`;
  - `noteRequired` with placeholder `Reason (required) — logged in the audit trail`;
  - warning that the current new leg/card will be cancelled and the previous vehicle/driver restored;
  - POST `/cars/requests/${requestId}/undo-change` with `{ reason: note.trim() }`;
  - toast `Driver/vehicle change undone — previous assignment restored`; reload panel.
- If `canUndoChange.allowed` is false, do not show the button; optionally show the server `reason` in a muted hint under the change controls.
- Keep the existing `Undo Back at Office` flow separate; do not merge the two buttons.

### 3.4 Tests for B

New backend test: `backend/test/car-undo-change.test.ts` (mock Prisma, real `CarsService`, controller metadata; add to `backend/test/run-all.js`):

1. `REASSIGN` before departure: undo restores old vehicle/driver/old active leg; new leg is `CANCELLED`/`RELEASED`; old vehicle `IN_USE`, old driver `ON_TRIP`; new ones `AVAILABLE`; audit `CAR_REASSIGNED` + `CAR_REASSIGN_UNDONE` + `UNDO_CHANGE` log; request IN_PROGRESS.
2. `DRIVER_TAKEOVER` (start odometer recorded, same vehicle): undo restores old driver and old ready/start-odometer leg; new driver cancelled; vehicle stays IN_USE.
3. `DRIVER_HANDOVER` (WAITING_HANDOVER before old Hand Over/new Take Over): undo returns trip to `STARTED`, old leg `DEPARTED`, old driver restored; new leg cancelled; handover cards retracted.
4. `VEHICLE_DRIVER_CHANGE` (old leg `RETURNING`): undo before new driver Noted/old return end odometer restores old leg `DEPARTED` / trip `STARTED` / old vehicle+driver active; new leg cancelled; old returning leg not left open.
5. Guard tests — each returns 400/409 and changes nothing:
   - new driver already Noted;
   - new leg Ready/Depart/start or handover/takeover done;
   - old leg end odometer/Back at Office/Hand Over completed;
   - request completed/cancelled/INCOMPLETE/issue reported/Back at Office;
   - `sharedSplit=true` or live shared group;
   - old/new vehicle or driver now held by another live booking;
   - no prior change (initial assignment only);
   - `car.leg_model` off;
   - empty/too-long reason; missing `cars.assign` permission (controller metadata).
6. Idempotency/concurrency: second undo returns 409; no double-cancel, no double audit, no duplicate/negative vehicle-driver status.
7. Card/notification cleanup: new driver card retracted; old driver card reissued when due; requester notice refreshes; no stale pending odometer.
8. Frontend pin test: `CarPanel.tsx` contains `canUndoChange`, button/confirm dialog and `/undo-change` endpoint; `Undo Back at Office` flow unchanged.

Regression checks after implementation (future Testing stage): `car-undo-back`, `phase45-handover`, `shared-trip-sync`, `car-live-share`, `phase1-leg-sync-consolidation`, `driver-leg-card-clean-flow`, plus full night gate.

---

## 4. File touch list (implementation stage only)

| File | Change |
|---|---|
| `backend/src/cars/cars.service.ts` | seat-load helper; `shareCandidates()` fields/preview; warnings in `assign()`/`reassign()`/`admin-edit`; `changeImpact()` seat preview; `findByRequest()` `canUndoChange`; new `undoLastChange()` transaction |
| `backend/src/cars/cars.controller.ts` | `POST requests/:requestId/undo-change` (`cars.assign` + reason body); optional `GET requests/:requestId/seat-preview`; ensure `change-impact` exposes seat preview |
| `backend/src/cars/leg-model.ts` | small restore/status helpers if needed for old/new leg transition; no schema change |
| `backend/src/telegram/telegram.service.ts` | reuse card retraction/retirement and assignment resend; optionally add undo notice helper/template; no new bot command |
| `frontend/src/components/CarPanel.tsx` | shared seat preview/warning block; reassign warning; `canUndoChange` verdict; undo button + reason ConfirmDialog + API call |
| `backend/test/shared-seat-capacity.test.ts` | new tests for A |
| `backend/test/car-undo-change.test.ts` | new tests for B |
| `backend/test/run-all.js` | register the two new suites |
| `docs/...` | after implementation/testing, append Testing/Production evidence (not part of this plan edit) |

No Prisma schema/migration files are planned. No environment/config change is planned. No new vehicle/driver/request table is planned.

---

## 5. Testing and rollout plan (not executed now)

### Stage 0 — confirm business rule (before coding)

- Confirm `seat load > capacity` is **warning only** (no block) and includes active `APPROVED`/`IN_PROGRESS` group members.
- Confirm warning should also be returned for `reassign()` and `admin-edit passengers` (recommended yes).
- Confirm undo v1 excludes shared-group splits, initial assignments, replacement/issue flow, and completed handovers; only the four `reassign()` modes before new driver Noted / old leg return end odometer.
- Confirm `car.leg_model=1` on Testing and Production before enabling the undo endpoint/button.

### Stage 1 — A backend + unit tests

- Implement helper, `assign()`/`reassign()`/`admin-edit` warnings, preview fields/endpoint, audit entries.
- Add `shared-seat-capacity` tests and run the focused suite + `tsc --noEmit` in backend.

### Stage 2 — A frontend + pins

- Add preview/warning UI; add frontend pins; run frontend typecheck/build.

### Stage 3 — B backend + unit tests

- Implement `undoLastChange()` with transaction/locks/guards/audit/card cleanup and panel verdict.
- Add `car-undo-change` tests; run focused suites + `tsc --noEmit`.

### Stage 4 — B frontend + pins

- Add `canUndoChange` UI and ConfirmDialog; pins; run frontend build.

### Stage 5 — Testing `:8030` verification (requires explicit deploy; separate approval)

- Deploy Testing through documented `scripts/server/deploy-testing.sh`; no Production change.
- Live/browser checks:
  - capacity: shared 2+3 > 4 shows amber warning but Assign succeeds; audit shows warning; no group/capacity block;
  - undo: each of the four modes can be undone before the guards; after new driver Noted or old return reading, button hidden and POST 409;
  - inspect `car_trip_legs`, `car_trips`, `car_assignments`, `car_requests`, `trip_change_logs`, `audit_log`; check no stale Telegram cards/pending odometer;
  - restore Testing baseline fixtures/messages.
- Run full gate (including new suites); record evidence in docs.

### Stage 6 — Production rollout — A DEPLOYED (`8ed4abb`, 2026-12-31); B DEPLOYED (`513aac2`, 2026-12-31)

- **A — Shared-trip seat capacity warning: DEPLOYED on Production `:80` as build `8ed4abb` (2026-12-31).** Commits `3408e8b` (warning-only feature) and `8ed4abb` (review cleanup: JSDoc placement, unused `seat-preview` `driverId` removed, `shareCandidates` trimmed to the warning only; details come from preview). Testing `:8030` build `3408e8b` browser checks passed for preview, live share, and reassign dialog warnings; actions stayed unblocked and fixtures were removed. Testing remains `3408e8b`.
- **Backup:** `/opt/admin/backups/ams-prod_2026-12-31_073719.sql.gz` (127 tables, 1.4M; SHA-256 `4a24a2511d74a1ecce6c12f98a2b9d4083552107989a11cd84377361467acb88`) and `/opt/admin/backups/ams-uploads_2026-12-31_073719.tgz` (423 files, 58M; SHA-256 `5816a6424a36d620de23ef2a186e39824e8b7a3aaa95811066dce37d45f6e8ed`).
- **Migration dry-run:** `0` changed migration/Prisma files in `7cdef32..8ed4abb`; `prisma migrate status` 176 migrations up to date before and after.
- **Deploy command/log:** `ROLLBACK_COMMIT=7cdef32 bash scripts/server/deploy-prod.sh` exit `0`; log `/opt/admin/backups/deploy-prod_20261231_shared-seat_8ed4abb.log`; rollback target `7cdef32`, Rollback A not used.
- **Verification:** night gate `170/170` suites; backend/frontend provenance and `/api/build` = `8ed4abb`; uploads mount guard OK; health `status: ok`, `db: up`, uploads ok (423 files / 170 dbRefs); odoStatus parity PASS; SSE auth PASS; Production UI header `Production · build 8ed4abb`; `/build.txt` `8ed4abb`; unauthenticated `seat-preview` returned 401.
- **Evidence recorded:** `CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md` §21.4 and end-of-file status entry (commit `6368c58`).
- **B — Admin-only undo driver/vehicle change: IMPLEMENTED; Testing `:8030` verified and DEPLOYED on Production `:80` as build `513aac2` (2026-12-31).**
  - **Commits:** `68e969e` (endpoint + locked transaction/guards/verdict + CarPanel button/ConfirmDialog + `car-undo-change` suite), `8a18435` (cancel the new leg before restoring the old leg for the partial unique active-leg index; keep restored assignment live with `releasedAt=null`), `513aac2` (review cleanup: trim undo select, always restore HANDOVER/SWAP old leg to `DEPARTED`, verify REASSIGN/TAKEOVER `before.status` against old-leg stamps, make post-commit notifications best-effort, drop dead muted hint). Server `origin/main` = `513aac2`.
  - **Testing deploy:** `NO_PULL=1 bash scripts/server/deploy-testing.sh` exit `0`; logs `/opt/admin/backups/deploy-testing_20261231_stage6b_8a18435.log` and `/opt/admin/backups/deploy-testing_20261231_stage6b_modes_513aac2.log`. Backend/frontend stamps `513aac2`; health `status: ok`, `db: up`, uploads ok; night gate `171/171` suites + `phase1-leg-sync-consolidation` `8/8`; odoStatus parity PASS; SSE auth PASS; ferry live E2E `36/0`.
  - **Unit/type checks:** `car-undo-change.test.ts` `16/16` PASS; backend `tsc --noEmit` PASS; frontend `tsc -b` PASS; focused regressions (`car-undo-back`, `shared-seat-capacity`, `phase45-handover`, `phase8-returning-leg`, `shared-trip-sync`, `car-live-share`, `car-change-reason`) PASS.
  - **Live API/DB verification on Testing `:8030` build `513aac2` (temporary fixtures; all removed, residual fixture rows `0`):**
    - `REASSIGN`: panel `canUndoChange.allowed=true` (`changeType REASSIGN`, old/new vehicle+driver names); admin POST `201`; old leg `NOTED/ACTIVE/releasedAt=null`, new leg `CANCELLED/RELEASED`, trip `NOT_STARTED`, old vehicle/driver restored, new vehicle/driver `AVAILABLE`, `UNDO_CHANGE` log + `CAR_REASSIGN_UNDONE` audit, second POST `409`.
    - `DRIVER_TAKEOVER`: panel `allowed=true` (`DRIVER_TAKEOVER`); old leg `READY/ACTIVE/releasedAt=null`, new leg `CANCELLED/RELEASED`, trip `NOT_STARTED`, same vehicle `IN_USE`, old driver `ON_TRIP`, new driver `AVAILABLE`, audit/log correct, second POST `409`.
    - `DRIVER_HANDOVER`: panel `allowed=true` (`DRIVER_HANDOVER`); old leg `DEPARTED/ACTIVE/releasedAt=null`, new leg `CANCELLED/RELEASED`, trip `STARTED`, old vehicle/driver restored, audit/log correct, second POST `409`.
    - `VEHICLE_DRIVER_CHANGE` (SWAP): panel `allowed=true`; old leg `RETURNING` restored `DEPARTED/ACTIVE` with no returning leg left open, new leg `CANCELLED/RELEASED` (history links kept), trip `STARTED`, old vehicle/driver restored, new vehicle/driver `AVAILABLE`, audit/log correct, second POST `409`.
    - Guards live-checked per mode: non-admin `403`; empty/whitespace reason `400`; second undo `409`; requester ETA/delay fields preserved across undo; restored assignment has no pending odometer, Back at Office, or end odometer.
  - **Browser UI on `513aac2` (SWAP fixture):** panel showed old→new vehicle/driver names; confirm dialog required a reason; `POST /cars/requests/:id/undo-change` returned `201`; toast `Driver/vehicle change undone — previous assignment restored`; panel reloaded to old vehicle/driver with trip progress/stamps and undo button hidden; Administration changes showed the undo reason; console only had the expected fixture fake-photo `404` (no app error). REASSIGN browser UI was also verified earlier on `8a18435`.
  - **Production rollout (2026-12-31):** server `main` had docs commit `344a2f5` on top of the runtime commit; checkout was moved to exact `513aac2` for deploy and returned to `main` (`344a2f5`) after. **Backup:** DB `/opt/admin/backups/ams-prod_2026-12-31_085318.sql.gz` (127 tables, 1.4M; SHA-256 `52f4f10d0c23e3209363b2f3000b0e9dc5beaf7dee94c6de65f462f2f210b60e`) and uploads `/opt/admin/backups/ams-uploads_2026-12-31_085318.tgz` (424 files, 58M; SHA-256 `76205c705b4603d4dff88b5a775a83c79de31429088a8ff866314941afbe5faf`). **Migration dry-run:** `0` changed Prisma/migration files in `8ed4abb..513aac2`; `prisma migrate status` `176` migrations up to date before and after; DB row counts unchanged before/after (`audit_logs=5921`, `car_trip_legs=201`, `car_trips=95`). **Deploy command/log:** `ROLLBACK_COMMIT=8ed4abb NO_PULL=1 bash scripts/server/deploy-prod.sh` exit `0`; log `/opt/admin/backups/deploy-prod_20261231_stage6b-undo_513aac2.log`; rollback target `8ed4abb` not used. **Verification:** night gate `171/171` suites + `phase1-leg-sync-consolidation` `8/8`; backend/frontend provenance and `/api/build` `513aac2`; `/build.txt` `513aac2`; Production UI header `Production · v0.1.0 · build 513aac2 / 513aac2`; health `status: ok`, `db: up`, uploads ok (424 files / 171 dbRefs); odoStatus parity PASS (`monthly usage 3852/3852`, requester all-time `1882/1882`), correlated-history leg lists PASS; SSE auth PASS; unauthenticated `POST undo-change` `401`; no recent backend errors; Testing `:8030` remained `513aac2`. Rollback A not used; target `8ed4abb` remains available.

---

## 6. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Shared passenger count double-counts completed/released members | Fixed active filter (`APPROVED`/`IN_PROGRESS` + same sharedTripId); tests for excluded statuses |
| Warning missing on a plain shared join resolved only inside the transaction | Compute after group resolution inside tx; return warning + audit; UI uses preview for selected live/picked vehicle where available |
| Undo changes data after the new driver already acted | Hard guards: `newLeg.driverNotedAt == null`, no Ready/Depart/takeover/handover/odo/expense; recheck under row lock |
| Undo leaves the old `RETURNING` leg open or corrupts trip mirror | Explicit restore by mode + transaction updates to old/new leg, assignment, `car_trips`, `car_requests`; tests inspect all tables |
| Old driver/vehicle already reassigned elsewhere | Check no other live booking/assignment/ferry/maintenance; abort and rollback if conflict |
| Shared group split cannot be safely restored | v1 blocks `sharedSplit`/live shared group with clear 409; document manual path; separate design later |
| Duplicate/stale Telegram cards after undo | Reuse card tracker cleanup + `retireDriverCard`/`retractLegCard`, resend old driver card only when due; tested |
| Audit/history destroyed by undo | Never delete legs/logs/audit; append `UNDO_CHANGE` + `CAR_REASSIGN_UNDONE` |
| Flag off on old stack | Undo hidden when `canUndoChange.allowed=false`; endpoint returns 409 if `car.leg_model` is off |

---

## 7. Definition of done

- [ ] Business decisions in Stage 0 recorded in this plan or the main analysis doc.
- [ ] Shared-trip seat warning implemented for assign/share-live/reassign targets; warning shown in UI and audit; never blocks; tests pass.
- [x] Admin-only undo driver/vehicle change endpoint, panel verdict, button, mandatory reason, audit, and card cleanup implemented; all four modes + guard tests pass (Testing verified `513aac2`, 2026-12-31).
- [x] No Prisma migration added; no unrelated dirty/untracked files changed.
- [x] Testing `:8030` verification recorded for both features (shared-seat A on `3408e8b`/`8ed4abb`; undo B on `513aac2`, all four modes; Production unchanged for B).
- [x] Production rollout B recorded after explicit approval (Production `:80` = `513aac2`; backup + migration dry-run + `deploy-prod.sh` verification PASS; Rollback A target `8ed4abb` not used). A Production rollout remains recorded in its own bullet above.
