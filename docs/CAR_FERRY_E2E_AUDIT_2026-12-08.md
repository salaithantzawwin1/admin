# Car Request / Approve + Ferry — End-to-End Audit and Fix Plan

**Date:** 2026-12-08 · **Build audited:** `b8a5739` (production and testing in sync) · **Author:** audit run against the live backend and PostgreSQL
**Scope:** Car Request from creation through approval, assignment, driver acknowledgment, odometer gate, return and close-out; Ferry from `/ferry` pick through the start and return legs, corrections and admin close-out.
**Method:** full read of the state machines and guards in `cars.service.ts`, `telegram.service.ts`, `trip-reminders.service.ts`, `ferry.service.ts`, `ferry-telegram.service.ts`, `ferry-reminders.service.ts`, `telegram-car-actions.service.ts`, `workflow.service.ts`, `overdue.util.ts`, `cars.module.ts`, both controllers; plus 12 invariant checks against the live DB.

**Not covered:** the React front-end screens (only the copy audited earlier), Telegram transport itself, and load/concurrency testing beyond code inspection. No production data was modified.

---

## 1. The flows as implemented

### 1.1 Car request → approval

1. `POST /cars/requests` → `CarsService.createCarRequest()` writes a `RequestDocument` (docType `CAR_REQUEST`, status `DRAFT`) and the `CarRequest` extension row. End date is optional: half-day slots use the Company Time Table clock, other slots default to same-day 17:00.
2. The web form and Telegram `/car` immediately call `WorkflowService.submit()` → `PENDING_APPROVAL`, `currentLevel = first step`.
3. Live workflow for `CAR_REQUEST` today: **one step, `ADMINISTRATION`** (`approval_workflows` `18c21eca…`). A non-Administration requester gets one independent signature; an Administration-role requester is auto-signed by `autoSignAdministration()` and the document goes straight to `APPROVED`.
4. `approve()` enforces separation of duties, step role (or delegation), department scope for `DEPARTMENT_HEAD`, and writes `ApprovalAction` + the module status mirror in one transaction.
5. Final approval → `registerFinalApproveHook('CAR_REQUEST')` → `notifyReadyToAssign()`: bell + Telegram mirror to every `cars.assign` holder.

### 1.2 Assignment → driver → close

1. `assign(requestId, {vehicleId, driverId?, share?})` requires document status `APPROVED`. It checks: vehicle exists / not OUT_OF_SERVICE / not UNDER_MAINTENANCE; not held by an overdue ride (`assertVehicleNotHeld`); document compliance (VMS §6.5); no ACTIVE unavailability overlap; no driver absence overlap; no driver clash (unless shared). Inside a transaction it re-checks the hold, re-checks vehicle overlap, upserts the assignment, sets `CarRequest.status = IN_PROGRESS`, `request_documents.status = IN_PROGRESS`, `vehicle.status = IN_USE`, `driver.status = ON_TRIP`.
2. Telegram sends the driver card (`sendAssignment`). The driver taps **✓ Noted**, **🚦 Ready**, **⏰ Delay**, **🏁 Back at Office**.
3. **Kilo gate (since 2026-12):** Ready and Back do **not** stamp on tap. The tap arms a persisted capture (`pendingOdoStage` / `pendingOdoAt`), the driver sends the dashboard photo and the number in either order, `captureOdometer()` stores the reading + photo, and only then `finishKiloGate()` stamps `driverArrivedAt` / `driverBackAtOfficeAt`, frees the car on Back, and calls `completeAfterReturn()`.
4. If the driver never acts, `TripRemindersService.releaseExpired()` (every 30 min, 15 min grace) decides:
   - `driverBackAtOfficeAt` set → finalise COMPLETED;
   - shared group with a live partner → keep live;
   - `isOutOnRoad()` true (departure evidence, no return) → **hold** the vehicle IN_USE and audit;
   - `driverNotedAt || driverArrivedAt` → auto-COMPLETE ("window ended without Back");
   - otherwise → release, request back to `APPROVED`, later `expireStaleRequests()` cancels it 24 h after the window.
5. `startTrip()` / `completeTrip()` are a second, parallel close-out path fed by the Car Panel's trip form (`car_trips`), deliberately skipped by `completeAfterReturn()`.

### 1.3 Ferry

1. `/ferry` → driver resolved by `Driver.telegramChatId`; open trip resumed or a picker of `freeCars()` (status `AVAILABLE`, no `liveRideWhere` assignment, no OPEN ferry trip).
2. Pick → `FerryService.startForDriver()`: driver not ON_LEAVE/INACTIVE, no OPEN trip, no live car assignment, car `AVAILABLE` and not on a live assignment or another ferry. Creates the trip and sets car `IN_USE`, driver `ON_TRIP`.
3. Start leg and return leg each need **photo + number** (`attachStart`, `attachEnd`); either order, caption accepted. The return leg with both closes the trip, releases car/driver (only when nothing else holds them) and bumps the car's mileage.
4. Admin: `list` / `export.csv` / `photo` / `correct` (wrong car or reading, 30-day window, note required) / `cancel` / `end` (close an OPEN trip without inventing a reading). All routes `ferry.manage`, DTOs validated.
5. Reminders: start-stall nudge at 15 min + admin card, 12 h return nudge, 24 h auto-cancel of a trip whose start never completed, 17:40 Yangon digest.

---

## 2. Live-state snapshot (production, 2026-12-08)

| Check | Result |
|---|---|
| Vehicles `IN_USE` without a live assignment or OPEN ferry trip | **0** |
| Drivers `ON_TRIP` without a live hold | **0** |
| Live assignment on a COMPLETED/CANCELLED document | **0** |
| Same vehicle / same driver double-held | **0 / 0** |
| Car `endOdoKm < startOdoKm` | **0** |
| Ferry `endOdoKm < startOdoKm` | **0** |
| OPEN ferry trip older than 24 h | **0** |
| Odometer reading without its photo | **0** |
| Live assignment without a driver | **0** |
| `CarRequest` vehicle/driver differing from its live assignment | **0** |
| `car_assignments` | 100 total, 3 live, 13 with start km, 14 with end km |
| `car_trips` | **0 rows** |
| Ferry trips | 5, all CLOSED, 4 with both readings |
| Last 30 days | 32 assignments, 22 Ready taps, only 13 with a departure reading |

The invariants are clean: no half-released car, no double-held vehicle, no negative distance. The weak spot is not the stored state but **how often trips carry readings**: 9 of 22 Ready taps in 30 days have no departure km (~41%), and `car_trips` is never written by the Telegram path.

---

## 3. Findings

Severity: **P1** = can free/close a car while it is physically out (safety/availability); **P2** = wrong data or a check that can be bypassed; **P3** = copy, consistency, or low-probability edge.

### P1-1 — A Ready tap leaves no departure evidence until the odometer capture finishes — **SHIPPED in `b8a5739`**

`askOdometer()` arms the capture and persists `pendingOdoStage = 'READY'`, but does **not** set `driverArrivedAt`, `startOdoKm` or `startOdoAt`. Every "is the car out?" predicate ignores the armed capture:

- `overdue.util.ts` — `outOnRoadWhere` / `isOutOnRoad()` test only `startOdoKm`, `startOdoAt`, `driverArrivedAt`;
- `trip-reminders.service.ts` — `releaseExpired()` calls `isOutOnRoad()`; `renormalizeVehicleStatuses()` does **not** import the predicate but duplicates the same OR inline (`trip-reminders.service.ts:627`), so it needs its own edit;
- `ferry.service.ts` `startForDriver()` / `ferry-telegram.service.ts` `freeCars()` / `telegram-car-actions.service.ts` pickers use `liveRideWhere`.

So for a driver who taps **Ready** (car physically gone) and has not yet sent the photo/number:
- at window end + 15 min `releaseExpired()` sees `driverNotedAt` (if Noted was tapped) and **auto-COMPLETES** the trip, or with no Noted tap **releases** it and re-queues the request;
- `renormalizeVehicleStatuses()` can flip the car to `AVAILABLE` as soon as the booking window has passed;
- `expireStaleRequests()` then cancels the re-queued request 24 h later ("unserved");
- `assertVehicleNotHeld()` cannot block a new assignment of that car.

Evidence this was not theoretical: 32 assignments in the last 30 days, **22 Ready stamps but only 13 departure readings** (41% of Ready taps have no km), and the janitor produced 7 `VEHICLE_AUTO_FREED`, 4 `DRIVER_AUTO_FREED`, 2 `CAR_TRIP_WINDOW_RELEASED`, 2 `REQUEST_AUTO_EXPIRED` and 4 `REQUEST_AUTO_COMPLETED` in 7 days. The gate deliberately stops the stage from being stamped on tap; the safety predicates were not taught about the new "armed" middle state.

**Impact:** a car on the road can be offered to the next requester, and the driver's real trip can be cancelled as "unserved". This is the same failure class as CAR-202611-0039 that the overdue guard exists to prevent.
**Fix (shipped in `b8a5739`):** `outOnRoadWhere` and `isOutOnRoad()` now count `pendingOdoStage: 'READY'` as departure evidence (never `BACK`), `renormalizeVehicleStatuses()` imports `liveRideWhere` instead of copying the rule, and `releaseExpired()` holds such a row. `expireStaleRequests()` needed no change: its `APPROVED` branch already skips any request whose assignment has `releasedAt: null`, so stopping the release also stops the expiry.

### P1-2 — The ferry picker refuses cars that are only reserved for a later car trip

`assign()` sets `vehicle.status = IN_USE` at assignment time, including for a trip that starts tomorrow. `FerryTelegramService.freeCars()` (`ferry-telegram.service.ts:256`) lists `status: 'AVAILABLE'` only, and `startForDriver()` rejects anything not `AVAILABLE` (`ferry.service.ts:240`). The Telegram assign picker, by contrast, deliberately includes `IN_USE` cars because "DB status IN_USE also covers cars committed to a FUTURE trip". Consequence: a car sitting in the yard with a booking at 15:00 is invisible to `/ferry` all morning, and the driver gets "🚫 no car" while several cars are physically free.

**Fix:** decide the rule once — a car is ferry-eligible when it has no *live* ride (`liveRideWhere`) and no OPEN ferry trip, and its status is not UNDER_MAINTENANCE/OUT_OF_SERVICE. Apply the same rule in `freeCars()`, `startForDriver()` and `correct()`, and make `releaseVehicle()` return a still-booked car to `IN_USE` rather than `AVAILABLE` (see Plan step 2).

### P1-3 — Ferry start: check-then-create race allows two OPEN trips on one car

`startForDriver()` runs four independent reads (driver trip, driver ride, vehicle ride, vehicle ferry) and then a transaction that creates the row and updates statuses without re-checking or conditioning on `vehicle.status`. The only DB uniqueness is `ferry_one_open_per_driver` — a hand-written partial index in `prisma/migrations/20261201120000_ferry_trips/migration.sql`; there is **no** vehicle counterpart, even though the code comment above the `P2002` catch calls "the partial unique index" the real guard (it can only fire for the driver). Two drivers picking the same car at the same moment both pass and create two OPEN trips; the second `IN_USE` write is a no-op, and the first return releases the car while the second trip is still "open".
**Fix:** inside the transaction, re-check the car's `liveRideWhere` and claim it with the partial unique index `ferry_trips(vehicleId) WHERE status = 'OPEN'` (required, hand-written migration), aborting on `P2002`. A status-conditional `updateMany` cannot be the guard once P1-2 lets a car that is `IN_USE` for a later booking start a ferry trip.

### P1-4 — A requester delay cannot be recorded while the Ready capture is armed, and the janitor ignores the delay column — **SHIPPED in `b8a5739`**

The requester's ⏰ 15/30-minute delay is the safety net for exactly the P1-1 window (driver parked, car out, plan about to expire), and in that window it cannot be used:

- the delay card with the `rlate:15` / `rlate:30` buttons is sent only inside the `action === 'arrived'` branch of the stage handler (`telegram.service.ts` ≈2355) — i.e. only after `finishKiloGate()` has stamped `driverArrivedAt`. A driver who tapped **Ready** has `pendingOdoStage = 'READY'` and no `driverArrivedAt`, so the requester never receives the card;
- `applyRequesterDelay()` (`telegram.service.ts:3218`) throws `The car has not arrived yet — a delay can only be reported once the driver is there` whenever `driverArrivedAt` is null, so the web `POST /cars/requests/:id/requester-delay` is rejected for the same row as well.

Consequence: `requesterDelayUntil` stays null, the planned end is not stretched, and the only room the trip has is `releaseExpired()`'s fixed 15-minute grace. Once the row has been released, a later delay attempt is rejected with `The trip is already closed` — a misleading message for a ride that never closed.

Independently, the janitor never reads the delay column: `releaseExpired()` (`trip-reminders.service.ts:293`) filters on `carRequest.endDate` and `estimatedReturnAt` only. `requesterDelayUntil` stretches `effectiveEnd()` for the pickers, `assign()` and the conflict checks, so availability and the janitor disagree about when the booking ends. Live rows are currently rescued by `driverArrivedAt` (a recorded delay always implies the arrival stamp, which puts the row in the hold branch), so this half is latent, not active.

Data: the four rows still carrying a `pendingOdoStage` (READY 2, BACK 2) all have `releasedAt` set and `requesterDelayUntil` null.

**Impact:** the one lever the requester is given for a late pickup is unavailable precisely when the trip is unprotected, and it would not extend the janitor's window even if it were recorded.
**Fix (shipped in `b8a5739`):** `applyRequesterDelay()` accepts the report on an armed READY capture (`pendingOdoStage === 'READY'` and not released/back); the `rlate:*` card moved into `sendRequesterReadyCard()`, sent on the Ready tap and again (deduped per assignment) when the capture completes; `releaseExpired()` skips a row while `requesterDelayUntil` has not passed; and a delay on a released row now says "released — re-assign" rather than "trip already closed".

### P2-1 — `share: true` bypasses every overlap check, even when nothing overlaps

In `assign()` the in-transaction block is `if (stillRiding.length > 0 && !share) throw`, and a shared ride does not require an overlapping partner: if none is found it just stamps a fresh `sharedTripId` on the single row. The `share` flag also skips the driver-clash guard. Any caller with `cars.assign` can therefore pass `share: true` to put a second trip on a busy car, or to attach a different driver to the same car in the same window (the group lookup matches on `vehicleId` only).
**Fix:** make `share` conditional on a real partner: require an overlapping IN_PROGRESS booking on the same car (and same driver), reject otherwise; keep the group stamp only when the join succeeds.

### P2-2 — Ferry start leg drops a caption number when the photo is already on the row

`FerryTelegramService.handlePhoto()`:

```ts
const startDone = trip.startOdoKm != null && !!trip.startOdoPhoto;
if (!startDone && trip.startOdoPhoto) { say('🔢 Start ဂဏန်း မရောက်သေးပါ …'); return true; }
```

The branch runs **before** the `captionKm` is considered, so a driver who already sent the photo, then sends a second photo *with the number as its caption*, is told the number is missing and the number is discarded. Every other path in this file accepts the caption.
**Fix:** when `captionKm != null`, attach the leg with `{ photo, km }` before falling back to the "number missing" reply; same check on the return leg.

### P2-3 — `attachEnd()` can close a ferry trip with no departure reading

`complete = nextKm != null && !!stored`; there is no requirement that `startOdoKm` exists. The trip is then CLOSED with half a record, and `distanceKm` is computed as `nextKm - startOdoKm` where `startOdoKm` is null — JS coerces null to 0, so the reported distance is the **whole odometer reading** (not `NaN`, and not a small wrong number). The Telegram routing normally prevents this (END is only chosen once the start is complete), but the service is also reachable from admin flows and is the module's contract boundary.
**Fix:** require a recorded departure before an END leg can complete (`ConflictException` otherwise), and compute distance defensively.

### P2-4 — A convoy delay is reported as a "driver clash"

`setEstimatedReturn()` calls `driverClash(driverId, { start: now, end: eta }, { excludeRequestId })` but does **not** pass `sharedTripId`. `driverClash()` only exempts same-group rows when that option is supplied, so an ETA on a shared/convoy trip raises a false "⚠️ Driver clash … one driver cannot take both" notification and audit flag to Administration and the requester.
**Fix:** pass `{ excludeRequestId, sharedTripId: assignment.carRequest?.sharedTripId ?? null }` (the field is already selected).

### P2-5 — `approve()` has no optimistic guard against two approvers

`approve()` reads `PENDING_APPROVAL`/`currentLevel`, then updates by id with no `where: { status, currentLevel }`. Two approvers (or a double-delivered Telegram callback) tapping simultaneously both pass the check, both write an `ApprovalAction`, and when the next step is Administration's own, both calls can run `autoSignAdministration()` and advance the chain twice.
**Fix:** make the document update conditional (`updateMany({ where: { id, status: 'PENDING_APPROVAL', currentLevel }, data: … })`) and treat `count === 0` as "someone else already acted".

### P2-6 — `endByAdmin()` closes a trip with a return reading but never moves the car's odometer

`endByAdmin()` sets status/endedAt and releases the car, but does not `bumpMileage()` / `recomputeMileage()` and does not stamp `endOdoAt`, unlike `attachEnd()` and `closeTripManually()`. If the driver had typed the return km without a photo (`FERRY_END_RECORDED`, not CLOSED) and Administration then ends the trip, the trip is CLOSED with an `endOdoKm` that the vehicle's `currentMileage` never learns; service-due and the "below last reading" guard keep using the older number.
**Fix:** `await this.bumpMileage(trip.vehicleId, trip.endOdoKm)` when a return reading exists (and stamp `endOdoAt`), keeping "does not invent a reading" intact.

### P3-1 — Ferry admin notification says "Photo attached." but nothing is attached

`FerryTelegramService.adminStartCard()` builds the in-app notification body with `Photo attached.`. `NotificationsService.notifyMany()` writes bell rows only; the photo lives on the trip and is served by `GET /cars/ferry/:id/photo/START`.
**Fix:** "Photo on the trip (Fleet → Ferry trips)."

### P3-2 — Two parallel trip models; `car_trips` is unused

`car_trips` has 0 rows in production. The Telegram odometer path never creates one; the Car Panel form's `startTrip`/`completeTrip` does, and `completeAfterReturn()` deliberately refuses to close a document whose trip is `STARTED`. Practical effects: the panel's "Start trip" button creates a second record of the same journey, the driver's Telegram Back cannot close it, and `release()`/`adminCancelApproved()` block on a STARTED trip that the driver knows nothing about. `vehicleUsage()` reads `car_assignments`, so the monthly report does not need `car_trips` at all.
**Fix:** decide the single source of truth. Either retire the panel trip form (and drop `car_trips` from the close-out guards), or have the Telegram Ready/Back write the trip row too. Document the decision in `docs/`.

### P3-3 — Request-form validation gaps

`createCarRequest()` accepts a start in the past, `passengers` is not range-checked (the web/Telegram forms don't send negatives, the API does), and `assign()` never compares `vehicleTypeRequired` or passenger count with the chosen vehicle's type/capacity. The Telegram `/car` form deliberately allows a past window ("a rider may be filing a late entry"), so this is a policy gap rather than a clear bug — but the API and the assign step have no guard at all.
**Fix:** clamp `passengers ≥ 1`, warn (not block) on a past start, and surface a mismatch warning at assign when the vehicle type differs from the request.

**Status (2026-12-08): the passenger + assign half is shipped** — `createCarRequest()` / `updateCarRequest()` clamp `passengers` to 1–60 in the service (not only the DTO), and `assign()` returns a `warnings[]` list (and writes it to the `CAR_ASSIGNED` audit row) when the picked vehicle's type differs from `vehicleTypeRequired` or its `capacity` is below the passenger count. The Car Panel shows the same two warnings, in amber, under the assign picker: the assignment is allowed, never blocked. Pinned in `backend/test/cars-fixes.test.ts` (type mismatch, over-capacity, clean match, 0/negative/over-60 clamp). The past-start warning stays a Telegram policy choice.

### P3-4 — Ferry digest quirks

A trip started and returned on the same day appears in both **Started** and **Returned** (the Started query includes CLOSED trips) — counts are honest but the trip reads twice.

*(Correction: the quiet-hours code is NOT a bug. `yangonNow().getUTCHours()` is an integer Yangon hour and `hour < 7 || hour > 18` leaves 07:00–18:59 active, which matches the comment's 07:00–19:00 window. An earlier draft claimed 18:00–19:00 was silent; it is not.)*

**Fix:** exclude CLOSED from the Started list (or label it "Departed").

### P3-5 — Ferry `/cancel` is destructive past the mis-start case

`/cancel` (and the ✖️ on the long-open card) cancels the whole trip at any unfinished point, including after the return photo/number arrived but before the driver could confirm. `cancel()` keeps the row as evidence, so nothing is lost, but a driver correcting a single leg has no "redo this leg" path — only `✖️` + a new trip, which leaves the miles on a CANCELLED row that usage excludes.
**Fix:** if the start is complete, offer "send the return again" instead of cancel (or an admin-only cancel), and consider keeping a CANCELLED trip with both readings out of the "excluded" set for the monthly report.

### Observations (not defects)

- Separation of duties, delegation scope, department scoping, compliance checks, unavailability/absence overlaps, and the photo/number guards are genuinely consistent across web, Telegram and admin routes.
- Idempotency is handled well: `adminStartAt` claim for the start card, `adminStallAt` claim, `driverNudgeAt`/`returnNudgeAt` written only after a successful send, `pendingReqs` guard against double submit.
- The orphan-photo sweep already covers `uploads/ferry` and, since `f48932f`, reads `ferry_trips` and `pendingOdoPhoto`; the 24 h age gate is intentional.

---

## 4. Fix plan

*Re-verified against the code at `b8a5739` on 2026-12-08. The corrections folded into the steps below (vehicle index is required, the start claim cannot be status-based, the release path must respect a future booking, `expireStaleRequests()` needs no change, `share` partner state) are part of the plan, not separate findings.*

*Status: Step 1 shipped in `b8a5739`, Step 2 (ferry eligibility, vehicle index, release path) shipped in `d04ff2a`, Step 3 (share, caption, convoy ETA and double-approve guards) committed in `1d502a9`, Step 4 (data correctness and copy) committed in `d4c02bb` — Steps 3-4 are not yet deployed at the time of this note.*

### Step 1 — Protect an armed odometer capture and its requester delay (P1-1, P1-4) — **DONE in `b8a5739`**

The checks below are kept as the record of what shipped; each was verified in the deployed `b8a5739` build.

- Add a shared predicate in `overdue.util.ts`, e.g. `departureArmedWhere = { pendingOdoStage: 'READY', driverBackAtOfficeAt: null, releasedAt: null }`, and include it in `outOnRoadWhere`'s OR and in `isOutOnRoad()` (`pendingOdoStage === 'READY'`).
- `renormalizeVehicleStatuses()`: it does not import the shared predicate — replace its inline OR (`trip-reminders.service.ts:638`) with `liveRideWhere`, so the armed capture arrives with the rest instead of being a sixth copy of the rule.
- `releaseExpired()`: treat an armed READY as "riding" (hold branch) instead of the `driverNotedAt` auto-complete branch.
- `expireStaleRequests()`: **no change** — its `APPROVED` branch already skips a request whose assignment has `releasedAt: null`. Adding `pendingOdoStage: { not: null }` here would be wrong: a stale BACK capture belongs to a ride that already returned and must not block expiry.
- `applyRequesterDelay()`: accept the report when `driverArrivedAt != null` **or** an armed READY capture is live (`pendingOdoStage === 'READY' && releasedAt == null && driverBackAtOfficeAt == null`), so the P1-1 window has its safety net.
- Send the `rlate:*` card when the capture is armed, not only from the `arrived` branch — extract the card from the inline block in `answerCallback` (`telegram.service.ts:2358–2376`) into one helper and call it from both, deduped per assignment (only while `requesterDelayUntil == null` and no delay card has been recorded) so the gate's completion does not send it twice.
- `releaseExpired()`: use the same effective end as the pickers — skip a row while `requesterDelayUntil > now` (or OR it into the stale predicate), so a recorded 30-minute wait is not cut short by the fixed 15-minute grace.
- When a delay is refused on a row that is already `releasedAt`, answer "released / re-assign", not "trip already closed".
- Tests: `odo-pending-sweep`/`overdue-return` additions — armed READY is held, not freed; Noted-only still auto-completes; armed BACK still holds; a delay is accepted on an armed READY row but not before it; the janitor holds a row whose `requesterDelayUntil` has not passed.

### Step 2 — Ferry eligibility, start race, END contract (P1-2, P1-3, P2-3) — **DONE in `d04ff2a`**

- One eligibility rule in `ferry-telegram.service.ts` `freeCars()`, `ferry.service.ts` `startForDriver()` and `correct()`: no `liveRideWhere` assignment for the car, no OPEN ferry trip, status not `UNDER_MAINTENANCE`/`OUT_OF_SERVICE`. **Do not require `status: 'AVAILABLE'`** — `assign()` sets `IN_USE` for a future booking, which is exactly the car P1-2 wants to allow. (The web ferry controller has no car picker; the two entry points above are the whole surface.)
- The start claim **cannot** be `updateMany({ where: { id, status: 'AVAILABLE' } })`: a car reserved for a later car trip is `IN_USE`, so that claim would abort the start the new rule just allowed. Enforce one OPEN trip per car with a hand-written partial unique index and abort on its `P2002`:
  `CREATE UNIQUE INDEX "ferry_one_open_per_vehicle" ON ferry_trips("vehicleId") WHERE status = 'OPEN';`
  (Prisma cannot express a partial index — the driver twin is already hand-written in `20261201120000_ferry_trips/migration.sql`. Production has 0 OPEN trips, so it applies cleanly.) Keep a separate message for the existing driver-index collision, and re-check `liveRideWhere` for the car inside the same transaction.
- The release path must agree with the widened rule: `releaseVehicle()`/`releaseDriver()` only look at `liveRideWhere` and OPEN ferry, so ending a ferry trip on a car with a later car request would flip it to `AVAILABLE`. Either call `renormalizeVehicleStatuses()` for that vehicle or include the future booking (`car_requests.endDate >= now`, the test renormalize already uses) in the release check.
- `correct()`: `if (trip.status === 'OPEN' && target.status === 'AVAILABLE')` (`ferry.service.ts:586`) must use the same eligibility rule, or re-pointing an OPEN trip at a future-booked car leaves that car `AVAILABLE`.
- `attachEnd()`: refuse to complete when `startOdoKm == null` (the bot only offers END after a complete START, but the service is the contract boundary and admin flows reach it directly); guard `distanceKm` for null.
- Tests: two concurrent starts on one car (one wins), ferry start on a car with a later car booking, ending that ferry trip leaves the car `IN_USE` for the booking, START-missing END refused.

### Step 3 — Close the bypasses (P2-1, P2-2, P2-4, P2-5) — **DONE in `1d502a9` (not yet deployed)**

- `assign()`: `share` requires an overlapping partner on the same car whose document is `APPROVED` **or** `IN_PROGRESS` — today the lookup requires `IN_PROGRESS`, so sharing with a booking that has not started finds no partner and stamps a fresh `sharedTripId` on a single row (an orphan group the janitor later clears) — and the same driver when both are set; otherwise `BadRequestException`. Do not stamp a group id when no partner was found; only then may the driver-clash skip (`!share` / `!carReq.sharedTripId` both bypass it today) stand.
- `handlePhoto()`: use `captionKm` before the "number missing" reply on both legs.
- `setEstimatedReturn()`: pass `sharedTripId` to `driverClash()`.
- `WorkflowService.approve()`: make the `requestDocument.update` inside the existing `$transaction` conditional — `updateMany({ where: { id, status: 'PENDING_APPROVAL', currentLevel: request.currentLevel }, data: … })` — and throw `ConflictException` when `count === 0` **inside** that transaction, so the `ApprovalAction` row and `mirrorStatus()` write roll back too. Returning a conflict after the transaction would leave a second approval on record. `autoSignAdministration()` should be re-read after the conditional write rather than reusing the pre-check; add a test with two concurrent approvals.
- Tests: share without a partner refused; caption-number accepted; convoy ETA has no clash; double approve writes one action.

### Step 4 — Data correctness and copy (P2-6, P3-1, P3-4) — **DONE in `d4c02bb` (not yet deployed)**

- `endByAdmin()`: bump/recompute mileage and stamp `endOdoAt` from an existing `endOdoKm`.
- Ferry start-card body: drop "Photo attached.".
- Digest: Started excludes CLOSED (or relabel); quiet hours `hour >= 19`.
- `/cancel` UX: if the start is complete, explain that the return leg can simply be re-sent.

### Step 5 — Decide the trip-record strategy (P3-2, P3-3) — **DECIDED: option (b) — IMPLEMENTED in c346515**

**Decision: option (b)** — the Telegram Ready/Back odometer gate writes and closes the `car_trips` row, so one trip record serves both close-out paths. Option (a) (retire the panel form) is rejected: `CarExpense.tripId` is a `NOT NULL` FK to `CarTrip` (`schema.prisma` L1630), so (a) forces a schema migration to re-anchor expenses — a larger, riskier change than (b), for a table that is empty today (`car_trips` 0 rows, hence 0 expenses). The monthly report already reads `car_assignments` readings (`vehicleUsage()` L1358+), so neither option touches it.

- Add `passengers ≥ 1` validation and a vehicle-type mismatch warning at assign.
- Consider a small "trips without a departure reading" report: 9/19 Ready taps in 30 days have none, so this is an adoption problem as much as a code problem.

**Status (2026-12-08): implemented in `c346515`** (testing build; live 8030 E2E passed).

Shipped: `backend/src/cars/trip-mirror.ts` (`syncTripMirror`, idempotent upsert — never invents a reading, never re-opens a `COMPLETED` trip); `captureOdometer()` writes the reading and the mirror in one `$transaction` and mirrors each convoy sibling; `startTrip()` / `completeTrip()` return the existing trip instead of `409`; `completeAfterReturn()` defers only a `STARTED` trip with `endMileage == null`.

Verified: `tsc --noEmit` exit 0; 183 tests across the affected suites; live 8030 E2E — Ready → `STARTED` (+`driverArrivedAt`), Back → `COMPLETED` (+ request `COMPLETED`, car freed), a corrected departure keeps `COMPLETED` and updates `startMileage`, and a convoy writes two mirror rows.

Also done since: #1 — `passengers` is clamped to 1–60 in the service and `assign()` warns (audit + API reply + panel) on a vehicle-type mismatch or a seat count over the car's capacity, without blocking the assignment.

Done since: #8/#9 verified on 8030 with real rows — the `releaseExpired` filter excludes a `STARTED` trip, so a READY-only ride is never swept, and `liveRideWhere` is one `OR` filter, so a row matching both arms is counted once (both pinned in `overdue-return.test.ts`); #10 de-duped in `172cd4a`; #11 verified (`canManageAssignment` already excludes a trip, and the Back override now follows the live assignment instead — `6119aa0`); #12 expanded in `6119aa0` (`trip-mirror` BACK-without-READY, panel-start-after-Telegram, STARTED-trip sweep exclusion, convoy 360 de-dupe).

**BACK with no departure reading — accepted, no desk alert.** A BACK capture on a ride whose departure was never recorded (no `startOdoKm`, no panel-started trip) closes the request **without** writing a `car_trips` row: a `COMPLETED` row with a null start is a distance that can never be computed. No extra alert is added — `CAR_ODOMETER_RECORDED` already logs the stage with `usageKm: null`, the Car Panel's OdometerBox shows the blank departure, and `vehicleUsage()` reports the gap. A panel-started trip (its own `startMileage`) still closes normally.

#### (b) — files and functions to change

| # | File | Function / line | Change |
|---|------|-----------------|--------|
| 1 | `backend/src/cars/cars.service.ts` | new `syncTripMirror(assignmentId, stage)` near `captureOdometer` L1119 / `closeTripRow` L2805 | One transactional writer: `carTrip.upsert({ where: { assignmentId } })` — READY → `status: STARTED, startMileage: a.startOdoKm, startedAt`; BACK → `status: COMPLETED, endMileage: a.endOdoKm, completedAt`. Idempotent; skip when the leg's km is null (never invent a reading). |
| 2 | `backend/src/telegram/telegram.service.ts` | `finishKiloGate()` L1493 | After the gate confirms photo + number, call `syncTripMirror` **inside the same `$transaction` as the stage stamp**, then run the existing side effects (free vehicle, complete request). |
| 3 | `backend/src/telegram/telegram.service.ts` | `applyAckStage()` L2027 | Fold the assignment `update` and the trip mirror into one `this.prisma.$transaction` so a crash cannot stamp the stage without the trip row (or write the mirror without the stamp). |
| 4 | `backend/src/telegram/telegram.service.ts` | `completeAfterReturn()` L2219, guard L2252 | Change `if (trip.status === 'STARTED') return null` to `if (trip?.status === 'STARTED' && trip.endMileage == null) return null` — a BACK that closed the trip lets auto-complete run; a READY-only ride still waits for admin. |
| 5 | `backend/src/cars/cars.service.ts` | `captureOdometer()` L1119 | After writing the assignment reading, also upsert/refresh the mirror with the same numbers, so OdometerBox and any correction keep `car_trips` in sync; the shared-sibling loop copies the same reading to each member's mirror. |
| 6 | `backend/src/cars/cars.service.ts` | `startTrip()` L2625 / `completeTrip()` L2724 | Reconcile with a Telegram-created trip: `startTrip` returns the existing trip (idempotent) instead of `409` when it is already `STARTED`; `completeTrip` only closes a `STARTED` trip and is a no-op/`409` once `COMPLETED`. |
| 7 | `backend/src/cars/cars.service.ts` | `closeTripRow()` L2805 | Reuse as the single close-out (Telegram BACK and admin complete) so the two cannot drift; `closeTripManually` keeps its "no trip row" path. |
| 8 | `backend/src/cars/trip-reminders.service.ts` | `releaseExpired()` L380 / nightly digest L1162–1193 | No filter change (a `STARTED` trip is already excluded); verify the P1-1 armed-READY hold still wins when a mirror row is `STARTED`, and that the "Mileage open" digest now lists real rows. |
| 9 | `backend/src/cars/overdue.util.ts` | `liveRideWhere` / `isHeldRide` L44–55 | No logic change; confirm `trip STARTED` and `outOnRoadWhere` do not double-count once mirror rows exist. |
| 10 | `backend/src/fleet/fleet.service.ts` | vehicle detail `carTrip.findMany` L1252 | Rows now populate; de-dupe a convoy's identical mirror rows for display (by `sharedTripId`/time). |
| 11 | `frontend/src/components/CarPanel.tsx` | `canManageAssignment` L371, Start/Complete UI L1102–1118 | Hide "Start trip" when `assignment.trip` is already `STARTED`/`COMPLETED`; show the mirror status instead of offering a second start. |
| 12 | `backend/test/{cars-fixes,overdue-return,fleet-documents}.test.ts` + new | — | Update assertions that assume no trip row; add Ready→STARTED, Back→COMPLETED, READY-only→STARTED+hold, correction keeps the mirror, convoy mirror, panel-start-after-Telegram. |

#### (b) — step-by-step implementation plan

1. **Add the mirror writer.** `CarsService.syncTripMirror(assignmentId, stage)` runs in a `$transaction`: load the assignment's `startOdoKm`/`endOdoKm`, then `upsert` the `carTrip` keyed on `assignmentId`. READY sets `STARTED` + `startMileage`/`startedAt`; BACK sets `COMPLETED` + `endMileage`/`completedAt`. Guard: if the leg's km is null, do not create a row (never invent a reading). Idempotent for retries.
2. **Make the stage stamp and the mirror atomic.** Refactor `applyAckStage()` to do `prisma.$transaction(tx => { assignment.update(patch); syncTripMirrorTx(tx, …) })`, and call it from `finishKiloGate()` after the gate confirms photo + number. This is the "transaction အတွင်း trip mirror" the plan depends on — no stamp without its trip row.
3. **Fix the BACK close order.** In `finishKiloGate()` when `stage === 'BACK'`: (a) stamp `driverBackAtOfficeAt` and **close the mirror to `COMPLETED` in the same transaction**; (b) then `freeVehicle()`; (c) then `completeAfterReturn()`. Because the trip is already `COMPLETED` (endMileage set), the relaxed guard (step 4) lets the request auto-complete. If the close is skipped, `completeAfterReturn` returns null and the request stays `IN_PROGRESS` — the bug this ordering prevents.
4. **Relax the deferral guard.** `completeAfterReturn()` returns null only for a `STARTED` trip with `endMileage == null` (a READY-only ride the admin must still close). A `COMPLETED` mirror passes through.
5. **Mirror every reading source.** Route `captureOdometer()` (Telegram, OdometerBox, corrections) through the same upsert so `startMileage`/`endMileage` never lag the assignment columns; on a completed trip, a later corrected return updates `endMileage` and re-runs the `Math.max` mileage bump (never lowers `vehicle.currentMileage`).
6. **Convoy.** `car_trips.assignmentId` is `@unique`, so a shared ride writes **one mirror row per assignment** (same numbers via the existing sibling copy in `captureOdometer`). Keep it that way: primary-only would leave partner assignments "not started" to `release()`/`completeAfterReturn()` and risk re-queuing a live car. De-dupe the N identical rows in the fleet detail view.
7. **Correction path.** OdometerBox and re-sent Telegram readings both go through `captureOdometer` (step 5). Verify a corrected start after a completed trip updates `startMileage` without producing a negative `endMileage − startMileage`; keep the existing "below last return" refusal (`captureOdometer` L1141–1157).
8. **Panel reconciliation.** `startTrip()` becomes idempotent (return the existing `STARTED`/`COMPLETED` trip); CarPanel hides the Start button when a trip exists and shows its status. `completeTrip()` refuses a non-`STARTED` trip.
9. **Tests + verification.** Unit: Ready→STARTED, Back→COMPLETED, READY-only→STARTED + `releaseExpired` hold, correction keeps the mirror, convoy N rows, panel-start-after-Telegram. Then `npx tsc --noEmit`, the full suite (`node test/run-all.js`), and the §2 invariant queries (all must stay 0) on the testing stack before any production deploy.

### Suggested order and verification

1. Steps 1–2 (safety), deploy, watch `VEHICLE_AUTO_FREED` / `REQUEST_AUTO_COMPLETED` counts for a day.
2. Steps 3–4 (bypasses, data, copy), with the new tests.
3. Step 5 — done: option (b) shipped in `c346515` (status above); its remaining table rows are listed there.
4. After each deploy: `npx tsc --noEmit`, the full 69-suite run (`node test/run-all.js`), then the live invariant query set from §2 (all ten must stay at 0).

---

## 5. Queries used (re-runnable — four representative checks)

The table in §2 is twelve `count(*)` checks; the four below cover the shapes they use. Run them all against the same database and every figure in §2 can be re-derived.

```sql
-- no car held without a live claim
SELECT count(*) FROM vehicles v WHERE v.status='IN_USE'
  AND NOT EXISTS (SELECT 1 FROM car_assignments a WHERE a."vehicleId"=v.id AND a."releasedAt" IS NULL)
  AND NOT EXISTS (SELECT 1 FROM ferry_trips f WHERE f."vehicleId"=v.id AND f.status='OPEN');
-- no driver stuck ON_TRIP
SELECT count(*) FROM drivers d WHERE d.status='ON_TRIP'
  AND NOT EXISTS (SELECT 1 FROM car_assignments a WHERE a."driverId"=d.id AND a."releasedAt" IS NULL)
  AND NOT EXISTS (SELECT 1 FROM ferry_trips f WHERE f."driverId"=d.id AND f.status='OPEN');
-- no negative distance, either module
SELECT count(*) FROM car_assignments WHERE "endOdoKm" < "startOdoKm";
SELECT count(*) FROM ferry_trips   WHERE "endOdoKm" < "startOdoKm";
-- readings vs Ready taps (the P1-1 signal)
SELECT count(*), count(*) FILTER (WHERE "driverArrivedAt" IS NOT NULL),
       count(*) FILTER (WHERE "startOdoKm" IS NOT NULL)
FROM car_assignments WHERE "assignedAt" > now() - interval '30 days';
```
