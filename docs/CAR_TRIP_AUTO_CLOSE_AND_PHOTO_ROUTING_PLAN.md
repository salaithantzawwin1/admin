# Car Trip Auto-Close, Stale-Return Handoff & Telegram Photo Routing — Implementation Plan

Status: proposed (docs-only, not implemented)
Date: 2026-12-30
Owner: Administration / Fleet (AMS)

Related plans and records:

- `docs/CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md` §24.13, §24.14, §24.15
- `docs/OVERDUE_RETURN_GUARD_PLAN.md` — a STARTED ride is held until return evidence; never auto-complete a car that is still out
- `docs/FERRY_TRIP_PLAN.md` — `/ferry`, ferry trip lifecycle, and Fleet → Ferry trips
- `docs/ODOMETER_OCR_PLAN.md` — odometer photo reader (existing cross-check; not a prerequisite)
- `docs/CRON_AUDIT.md` — reminder/janitor schedules

Reference incident: **CAR-202612-0105** (vehicle `5P8390`, driver Naing Naing Tun) and the missing **30-Dec-2026 ferry 2P2942**.

Related delivery: closed ferry trips now use `endedAt` for the Fleet → Ferry list date/filter (`ec6246e`, §24.15). That fixes the “29-Dec-2026” display but not the car-trip/ferry workflow covered here.

---

## 1. Decision summary

Do **not** add a blind cron that completes a `STARTED` car trip with no return odometer. That would break the Overdue Return Guard and could double-book a car that is still out. Instead:

1. **Keep a STARTED car trip held when it is past its window + grace.** Show it as stale and keep asking for the real return reading. Administration already has the audited manual-close path (`POST /api/cars/requests/:requestId/trip/close`); make it prominent and usable at the moment it blocks the driver.
2. **Check the driver’s car work before `/ferry` shows a car picker.** If the driver still has a live car assignment, the bot first runs the Back-at-Office return capture for that car. It does not show a ferry picker that can only fail.
3. **Stop an old car trip from hijacking ferry photos.** After the stale cutoff, an arbitrary dashboard photo must not be auto-armed as that car’s BACK reading. Open ferry capture owns its photos; a stale car gets a clear “close the old car trip first” message.
4. **Bind every photo to one capture attempt.** A rejected or superseded photo is moved to rejected evidence and cleared from pending. It must never be paired with a later number. Confirm buttons carry the attempt token, so an old card cannot record against a new photo.

The safety rule stays: **a car never goes back to the pool without a return reading** (or an explicit Administration manual close with a reason and an estimate flag).

---

## 2. Incident evidence and root-cause map (2026-12-30, Yangon times)

| Time (Yangon) | Event | Evidence |
| --- | --- | --- |
| 29-Dec 14:56 | CAR-202612-0105 starts: vehicle 5P8390, driver Naing Naing Tun, start odo 168,222 | `car_trips.status = STARTED`; `car_assignments.startOdoKm = 168222` |
| 29-Dec 15:50 | CAR-0105 planned end passes; no Back at Office | `car_requests.endDate = 2026-12-29T09:20:00Z` |
| 30-Dec 06:59:12 | Driver sends `/ferry` | inbound msg 13432 |
| 30-Dec 06:59:33 | Photo 150,374 (2P2942) arrives | inbound msg 13435; no 2P2942 ferry row or `FERRY_TRIP_STARTED` audit |
| 30-Dec 08:29:59 | Photo 150,402 (2P2942 return) arrives | inbound msg 13461 |
| 30-Dec 08:38:21 | Confirm attempt rejects 150,402 because it is below CAR-0105 departure 168,222 | `CAR_ODOMETER_REJECTED`; photo kept as pending evidence |
| 30-Dec 08:39:55 | Text 168,249 arrives; CAR-0105 closes with the old 150,402 photo | `CAR_ODOMETER_RECORDED`; final `endOdoPhoto` file SHA-256 equals the rejected photo; image shows 150,402 km |
| 30-Dec 08:40:51 | Driver sends `/ferry` again; 2P2942 still has no row | inbound msg 13470 |

Root causes in current code:

1. `trip-reminders.service.ts:releaseExpired` deliberately excludes `trip.status = STARTED`. The car stays `IN_USE`, the driver stays `ON_TRIP`, and the assignment remains live indefinitely until someone closes it.
2. `ferry.service.ts:startForDriver` rejects a driver with a live car assignment (`liveRideWhere`). `/ferry` shows the vehicle picker first, so the driver only learns about the block after tapping 2P2942.
3. `telegram.service.ts:resolveAutoOdoTrip` treats a window-over, started car trip as an automatic `BACK` capture. Photos therefore enter the car BACK flow before the ferry handler.
4. `handleOdoPhoto` keeps a pending photo when a confirm/reading is rejected. `handleOdoText` / `pendingPhotoFromDb` / `recentOdoPhoto` can then reuse that old photo for a later number.
5. `odo:ok:<assignmentId>` confirms do not carry a capture-attempt token, so an old confirm card can refer to newer pending state.

---

## 3. Goals, non-goals, invariants

### Goals

1. A driver with a live car trip cannot accidentally start a ferry with the old car still open; the bot gives one clear next step and then lets the driver continue.
2. A car trip that is `STARTED` after its window + grace is visibly stale and can be closed only with a real return reading (driver Back capture or Administration manual close). No guessed/auto return is written by cron.
3. A photo is filed only to the trip/capture for which it was sent. Rejected or replaced photos are never reused.
4. A photo sent for a ferry trip never becomes a car Back-at-Office photo, and a photo sent for a car never becomes a ferry start/return photo.
5. Existing safety rules (Overdue Return Guard, shared-trip fan-out, ferry driver/vehicle guard, kilo gates, date display `ec6246e`) remain intact.

### Non-goals

- No OCR requirement for this fix; existing OCR cross-check stays optional.
- No automatic completion of a car trip without a return odometer.
- No change to the Production workflow without separate approval (this plan is documentation only).

### Invariants

- A vehicle with a live car hold or OPEN ferry trip is never offered as free.
- A driver cannot hold both a live car road trip and an OPEN ferry trip.
- Every pending odometer photo belongs to exactly one `(assignmentId, stage, attempt)`.
- A rejected/superseded photo may remain as Administration evidence, but never as pending input.
- If the driver’s action is ambiguous, the bot asks; it does not guess a car or ferry stage.

---

## 4. Proposed design

### 4.1 Auto-close policy — hold stale STARTED trips, do not fake completion

Keep `releaseExpired()`’s existing behaviour for `trip = null` / `NOT_STARTED` assignments. For `STARTED` trips:

- Compute the effective end = `max(car_requests.endDate, estimatedReturnAt, requesterDelayUntil)` (shared rides keep using the group plan’s latest end).
- Add a configurable stale threshold: `STALE_RETURN_AFTER_MINUTES` (default **240 minutes** after effective end; system setting, no hard-coded magic number in one place).
- Before the threshold: keep normal reminders and normal driver Back / auto-photo convenience.
- At/after the threshold:
  - Keep the assignment live and the vehicle/driver held (Overdue Return Guard).
  - Mark the assignment as **stale return required** in reminders/digests. Add/refine an idempotent audit row `CAR_STALE_RETURN_REQUIRED` (once per request per day) and include the stale duration in the existing Administration alerts/day-end digest.
  - Make the Car Panel/Fleet row show “old car trip still open — return reading needed” with the existing **Close trip manually** action (`trip/close`, return km + reason; `estimated=true` requires a reason). Do not add a new close mechanism; reuse `closeTripManually`.
  - Send the driver one clear message with the document/car and tell him to send the dashboard photo + return km for that car (or tap Back at Office).
  - **Never** write `endOdoKm`, `endOdoAt`, `releasedAt`, or `driverBackAtOfficeAt` from the cron. `driverBackAtOfficeAt` still means “the driver tapped Back”.

Rejected alternative: auto-closing a STARTED trip with no return km and freeing the car. Rejected because it hides missing evidence, breaks distance reporting, and can double-book a car still on the road (the exact failure `OVERDUE_RETURN_GUARD_PLAN.md` fixed for CAR-202611-0039).

### 4.2 `/ferry` preflight and guided car-return handoff

In `FerryTelegramService.handleCommand(chatId)` (before `freeCars()` and before sending the picker):

1. Resolve the driver and check live car work:
   - `carAssignment.findFirst({ driverId, ...liveRideWhere })`
   - `driverHasOpenReturnLeg(prisma, driverId)`
2. If there is a live car assignment that has left/is on the road:
   - Do **not** show the ferry car picker.
   - Send a clear message naming the document, car and driver, e.g. “CAR-202612-0105 / 5P8390 is still open. Send its dashboard photo + return km first; after it closes, send `/ferry` again.”
   - Arm the normal Back-at-Office odometer capture for that car assignment (reuse the existing `armOdo` / Back capture path; no new photo parser). The driver’s return photo and km close the car normally.
3. If the live assignment has not left yet (`Noted`/`Ready` without road evidence):
   - Tell the driver the car is still assigned; Administration must release/reassign it before `/ferry`. Do not arm a return capture for a car that never left.
4. In `handleCallback('ferry:pick:<vehicleId>')`: repeat the same preflight check. If the driver became blocked between `/ferry` and the tap (or a picker card is old), send the same guided message instead of the generic `ferryError`. Keep the service-level guard in `FerryService.startForDriver` as the race-safe backstop.
5. After the car closes through this handoff, reply “Car trip <doc> closed. Send `/ferry` again to start the ferry trip.” (No hidden in-memory resume state; a deploy cannot lose it.)

Also add driver templates for these messages (Burmese bot copy, English admin copy where applicable) in `backend/src/settings/driver-templates.ts` with defaults so existing installations do not break.

### 4.3 Photo routing precedence (one owner per photo)

Define one order in `TelegramService.handleUpdate`’s photo branch and document it in code:

1. **Explicit car capture** — a valid, fresh `pendingOdo` / persisted `pendingOdoStage` on a live car assignment. (Driver tapped Ready/Back or already had a photo awaiting a number; reject stale captures whose assignment is closed, released, or past the stale cutoff.)
2. **Open ferry capture** — if `ferryRef.hasOpenTrip(chatId)` is true, run `handleOpenFerryPhoto` **before** any auto-derived car BACK capture. This is the §24.13 helper expanded to the non-blocked path too.
3. **Auto-derived car capture** — only when no open ferry trip exists, the car trip is not stale, and the existing Phase 3B rules allow auto READY/BACK.
4. **No owner** — store nothing as trip evidence; reply with the clear stale-car/ferry instruction or “send /ferry with the car photo” as appropriate.

Changes in `resolveAutoOdoTrip()`:

- It must use the same effective end + stale threshold as §4.1.
- If the live started car trip is past `effectiveEnd + STALE_RETURN_AFTER_MINUTES`, return a blocked result `{ blocked: 'STALE_CAR_RETURN', doc, assignmentId }` instead of `{ stage: 'BACK' }`.
- In the blocked branch, never call `storePendingPhoto` for the car. If there is an OPEN ferry trip, let the ferry handler consume the photo; otherwise send the stale-car close instruction and leave the photo unowned.
- Keep `NOTED_FIRST`, `DEPART_FIRST`, `MULTIPLE`, `SHARED`, and window-over-within-grace behaviour unchanged.

On successful `FerryService.startForDriver`, clear any dangling car `pendingOdo` columns for that driver’s stale/released assignments (or explicitly fail if a live car hold exists). This prevents a restart-persisted car capture from outranking a new OPEN ferry trip.

### 4.4 Photo ↔ number binding (no stale photo reuse)

This is the direct fix for the 150,402 photo landing on CAR-0105.

1. **Validate before keeping:** when a photo arrives with a caption km, or a number arrives for a pending photo, run the same odometer validation used by `captureOdometer` (whole km range, not below departure, not above last-return + trip maximum, guard checks) before showing a confirm card or recording. A clearly invalid reading is rejected immediately with the existing audit shape; the photo is not kept as pending.
2. **A rejection clears pending.** On any reject (below departure, above trip max, same-photo, next-trip guard, stale assignment), call the capture-clear path:
   - move/copy the photo to rejected evidence storage (for the existing rejected-photo UI/audit),
   - clear `pendingOdoStage`, `pendingOdoPhoto`, `pendingOdoFileId`, `pendingOdoKm`, `pendingOdoAt` (assignment and mirrored leg),
   - delete the in-memory `pendingOdo` entry.
   The file/audit may remain for Administration, but it must not be in the pending folder or pending columns.
3. **Lookups must ignore rejected/consumed photos:**
   - `pendingPhotoFromDb` reads a photo only when the row still has a matching `pendingOdoStage` and `pendingOdoAt` and the photo is not rejected evidence.
   - `recentOdoPhoto` must exclude inbound photos already used for a capture or recorded as rejected (mark the inbound message/handled state or record its `telegramMessageId` in the capture/rejection and exclude it). Otherwise a later text can resurrect the same rejected 150,402 photo from the Telegram inbound log even after clearing `pendingOdoPhoto`.
4. **After a rejection, a number alone does not record.** If the driver sends `168249` after the 150,402 photo was rejected, keep the number as pending (`pendingOdoKm`) and ask for a **new** dashboard photo of the correct car; do not call `recordOdoReading` without a fresh photo.
5. **Attempt token on confirm/fix buttons.** Include the attempt token (e.g. `pendingOdoAt` epoch + short photo hash) in `callback_data`:
   - `odo:ok:<assignmentId>:<attemptToken>`
   - `odo:fix:<assignmentId>:<attemptToken>`
   `handleOdoCallback` must reject a tap whose token is missing, expired, or does not match the current pending attempt (`confirmExpiredToast`) and must not write anything. A newer photo/number invalidates the older card. (No schema migration is required if the token is derived from the existing `pendingOdoAt` and pending photo/file metadata; if a dedicated capture id is chosen, add it to both assignment and leg rows in one forward-only migration with a rollback note.)
6. **One photo, one stage.** A photo consumed by an OPEN ferry trip is marked handled and cannot later be picked up by `recentOdoPhoto` for a car assignment. The same applies in reverse. Include the inbound/photo identity in the capture record or handled state.

### 4.5 Date display consistency (already done in `ec6246e`)

`FerryTripsPanel.tsx` and `FerryService.whereOf()` now use `endedAt` for closed trips and `startedAt` for open trips. Keep this rule in regression tests; do not change it back while implementing this plan.

---

## 5. Incident data repair (separate runbook; do not run as part of code deploy)

Production data was **not** changed by the code investigation. When Administration approves a repair:

1. Take fresh DB + uploads backups.
2. **CAR-202612-0105 (5P8390):**
   - `endOdoKm = 168249` is correct.
   - `endOdoPhoto = 5027d62d-c48a-4d80-ae5a-9b03d7c9c2fb.jpg` is the 2P2942 return photo showing 150,402 km (SHA-256 matches rejected pending `3f6e219f-d3bb-43dc-93db-762d972aba39.jpg`). Quarantine it as evidence; attach the correct 5P8390 168249 photo if the driver/Administration can verify one exists (`321f07c3-...jpg` was used for CAR-0107’s start and shows 168249 — verify car identity before reuse), otherwise clear the wrong photo and record that the return photo is missing on the active leg/assignment with an audit reason. Do not silently leave the ferry photo as car evidence.
3. **Missing 2P2942 ferry trip (30-Dec-2026):** create it through the existing manual ferry entry route (`POST /api/cars/ferry/manual`) with driver Naing Naing Tun, vehicle 2P2942, start photo/odo 150,374, return odo 150,402, note referencing the Telegram messages and the missing row; verify current mileage/usage total changes; audit.
4. Re-run ferry list/usage checks; keep backups and evidence until business sign-off.

---

## 6. Phased implementation

Tests are written first for Phases 1–4 and must fail against current code, then pass.

| Phase | Work | Main files | Acceptance / tests |
| --- | --- | --- | --- |
| **P0** | Reproduction tests: stale STARTED trip blocks `/ferry`; photo captions 150374/150402 are captured by car BACK; rejected pending photo reused for 168249; confirm callback cross-talk | `backend/test/ferry-telegram-flow.test.ts`, `overdue-return.test.ts`, `telegram-odo-auto-accept.test.ts`, `car-next-trip-guard.test.ts` | New tests fail on current code for the incident sequence |
| **P1** | Stale return threshold + hold/escalation + Fleet/Car Panel badge and existing manual-close guidance; no cron auto-completion of STARTED | `trip-reminders.service.ts`, `overdue.util.ts` (shared stale helper), `cars.service.ts`/UI where manual close is surfaced | STARTED trip past threshold stays live/held, emits one audit/day, admin sees clear close action; normal releaseExpired branches unchanged |
| **P2** | `/ferry` preflight before picker, guided car Back capture, callback preflight, templates | `ferry-telegram.service.ts`, `ferry.service.ts`, `telegram.service.ts`, `settings/driver-templates.ts` | Driver with live car sees close-first message, no picker; direct `ferry:pick` callback is refused with same guidance; after valid car close, `/ferry` picker works; no `FERRY_TRIP_STARTED` without car close |
| **P3** | Photo precedence: valid explicit car capture → open ferry → auto car only when not stale; stale car blocked; clear dangling pending on ferry start | `telegram.service.ts` (`handleUpdate` photo branch, `resolveAutoOdoTrip`, `handleOpenFerryPhoto`) | Stale car’s caption photo never stored as car BACK; open ferry consumes its own photo; normal READY/BACK auto-odo still works inside grace |
| **P4** | Photo-number binding: validate earlier, rejection clears pending and quarantines evidence, `recentOdoPhoto` excludes consumed/rejected, attempt-token confirm/fix | `telegram.service.ts` (`handleOdoPhoto`, `handleOdoText`, `handleOdoCallback`, `storePendingPhoto`, `pendingPhotoFromDb`, `recentOdoPhoto`, `clearPending`), `odometer-capture.service.ts`/`cars.service.ts` if validation is shared, rejected-photo serving/cleanup | Rejected 150402 cannot be reused by later 168249; subsequent valid number asks for fresh photo; stale confirm returns expired toast and writes nothing; evidence still visible in rejected history |
| **P5** | Full verification on Testing `:8030`: unit/integration suites, night gate, temp fixture (stale car + `/ferry` + photos), untrusted photo checks, cleanup | Tests + `scripts/server/deploy-testing.sh` / night gate | Gate 166+ suites pass; temp fixture rows cleaned; Production untouched |
| **P6** | Production rollout only with separate approval: backup, migration check, `deploy-prod.sh`, verification, Rollback A if needed; update this plan/§24.15 | deploy scripts / docs | Build/provenance/health/parity/SSE PASS; rollback target recorded; no data mutation from deploy |

### Suggested regression matrix

1. STARTED car trip overdue 15 h + `/ferry` → no ferry picker; guided close prompt; photo 150402 caption rejected below departure; pending cleared; later text 168249 keeps number and asks for new photo; no end photo reuse.
2. Normal car trip within window → Ready/Back photo+text works unchanged; auto READY/BACK within grace works.
3. Overdue STARTED trip before stale cutoff → normal late Back capture still works; after cutoff → blocked stale guidance; admin `trip/close` works; vehicle/driver freed only by valid close.
4. Driver closes old car through `/ferry` handoff → then `/ferry` picker succeeds; 2P2942 ferry start/end photo goes to ferry trip; car assignment has no ferry photo.
5. Open ferry + legacy stale car (if encountered) → OPEN ferry photo wins; stale car blocked from auto BACK; audit/log shows owner.
6. Stale `odo:ok` card from previous photo → expired toast; no write; current card records only current attempt.
7. Shared rides/open return legs → group end calculation unchanged; open return leg still blocks ferry and is not swept.
8. `ec6246e` ferry date regression → closed overnight trip shows/end-date filters 30-Dec; open trip uses start date.

---

## 7. Configuration, schema and rollout notes

- Suggested settings (existing `system_setting` mechanism; no migration required for defaults):
  - `car.stale_return_after_minutes` = 240 (default; tune after operations review)
  - Existing capture TTL (`ODO_FILE_TTL_MS`) remains the upper bound for pending photo reuse.
- No new database column is required for P1–P4 if the attempt token uses existing `pendingOdoAt`/pending photo metadata and rejected/consumed inbound exclusion uses existing inbound/audit state. If implementation needs a `captureId`, add it forward-only to both `car_assignments` and `car_trip_legs` with the same migration/rollback discipline as prior plans.
- Do not mix the data repair (§5) with code deploy. Backups and audit rows are required.
- Deploy Testing first; Production only after explicit approval with backup/migration check/`deploy-prod.sh`/verification and Rollback A target.

---

## 8. Open questions for business sign-off

1. Is **4 hours after effective end** the right stale/auto-BACK cutoff, or should it be day-end/next morning (e.g. 06:00 Yangon)? (Plan default: 240 minutes, configurable.)
2. Should the `/ferry` handoff automatically resume the ferry picker after the old car closes, or tell the driver to send `/ferry` again? (Plan default: ask for `/ferry` again; no hidden state.)
3. Approve the manual data repair in §5 for CAR-202612-0105’s wrong end photo and the missing 30-Dec-2026 2P2942 ferry entry.
