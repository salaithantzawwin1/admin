# Car Trip Auto-Close, Stale-Return Handoff & Telegram Photo Routing — Implementation Plan

Status: proposed (docs-only, not implemented) — updated 2026-12-30 with live Testing findings (§9), edge-case checks (§11), and progress tracker
Date: 2026-12-30
Owner: Administration / Fleet (AMS)

## Progress tracker (updated 2026-12-30)

| Item | Status | Evidence / next step |
| --- | --- | --- |
| Plan created and linked | Done | Commit `4d41dd6`; linked from `CAR_TRIP_CHANGE_LOGIC_ANALYSIS_AND_PLAN.md` §24.15 |
| Testing live pass 1 (human-error matrix) | Done | §9; gate 166/166 + Phase1 8/8; human-error matrix 19 pass / 4 fail; recorded in `1c4eea5` |
| Weakness register W1–W4 | Done | §10; commit `7e5ad34`; current update adds W5 and edge-case results |
| Testing edge-case pass 2 | Done | §11; 8 pass / 1 fail (W5 confirmed) |
| Production read-only risk scan | Done | §11.3; no Production data changed |
| W1 rejected-photo reuse fix | Open / not implemented | P4 first: clear pending on reject, fresh photo required, attempt token, reject wording |
| W2 `/ferry` live-car preflight | Open / not implemented | P2/P3: no picker while old car trip is live; guided close first; photo owner precedence |
| W3 late return photo after number-first close | Open / not implemented | P3/P4: attach within agreed window and audit, or reply clearly; window = open question 4 |
| W4 live Ferry E2E repair | Open / not implemented | P5: real image fixture, dynamic odometer values, current D2 assertions, fix harness; add to Testing gate |
| W5 document-as-photo edge case | Open / not implemented | P3/P4: accept valid image documents or reply clearly; no silent drop; see §10–§11 |
| `MAX_TRIP_KM = 200` policy/config | Open — business decision | §11.2 and open question 5; make configurable if outstation >200 km is possible |
| CAR-0105 / 2P2942 data repair | Awaiting approval | §5 runbook; not executed |
| Production deploy of fixes | Not started | Separate approval after Testing verification; backup/migration check/rollback target required |

Progress log: `4d41dd6` plan created; `1c4eea5` Testing findings §9; `7e5ad34` weakness register §10; this update adds W5, edge-case pass §11, and this tracker.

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
4. How long after a return number closes a ferry trip should a late dashboard photo still attach to that trip as evidence? (Recommended: at least the existing capture TTL, e.g. 15–30 minutes, with an audit row; see §9.4.)
5. Is an outstation trip longer than 200 km expected? If yes, confirm the policy and make `MAX_TRIP_KM` configurable; it is currently hard-coded to 200 in car capture, ferry capture/correction, and handover checks (§11.2).
6. Should the bot accept an odometer image sent as a Telegram document (“send as file”), or reply with a clear “send it as Photo” instruction? (Recommended: accept a valid image through the same validation path, or at least always reply; see W5 in §10–§11.)

---

## 9. Live Testing results and `verify-ferry-e2e.js` failure analysis (2026-12-30)

Environment: Testing stack `http://127.0.0.1:8030` / backend `:3011`, build `ec6246e`; Production `:80` was read-only and was not changed. All temporary fixtures were removed after the run; Testing finished at the original baseline counts (docs 92, car_requests 47, car_assignments 35, car_trip_legs 38, car_trips 21, ferry_trips 3, open ferries 0; both vehicles and drivers restored; all three vehicles `AVAILABLE`; health/DB/uploads OK).

### 9.1 Automated gates (PASS)

- Full night gate on the Testing image at `03:00` Yangon: **166 / 166 suites passed**, including `announcement-mine-db` own `5 passed, 0 failed`.
- Phase 1 leg-sync consolidation gate: **8 / 8 passed**.
- Fleet future-window assignment live smoke (`verify-fleet-list-status.js`): vehicle and driver stayed `AVAILABLE` after a future assignment; cancelled fixture cleaned up. **PASS**.

### 9.2 Why the stock Ferry E2E reported 15 passed / 14 failed — NOT 14 product bugs

The failures were real, but they came from **stale test fixtures/test expectations plus one real late-photo gap**, not from a broken ferry implementation. Each shared fixture failure cascaded into later checks:

1. **Invalid test photo (fixture drift).** `verify-ferry-e2e.js` embeds a 1×1 JPEG (`/9j/4AAQ...`) as its only dashboard photo. The current capture engine enforces a minimum image size and rejects it: **“That image is too small to be an odometer photo (0 KB) — send the dashboard picture itself, not a thumbnail or a test image.”** Every photo step therefore failed (start photo, return photo, evening run, correction photos, half-capture, usage). Refusing a 0 KB/1×1 thumbnail is **correct safety behaviour**, not a product bug.
2. **Hard-coded odometer numbers violate current `MAX_TRIP_KM = 200` against the current seed’s last recorded returns (fixture/seed drift).** Testing seed last records are: `YGN-1234` = 341,920; `YGN-5678` = 12,016; `YGN-9012` = 30,150. The script sends `45,210 → 45,232` (car A) and `88,310 → 88,328` (car B). These are below car A’s last return and more than 200 km above car B’s last return, so `attachStart`/`attachEnd` correctly reject them (“below the last recorded return…” / “more than 200 km above…”). Note the Testing seed itself is inconsistent: `vehicles.currentMileage` for `YGN-5678` is 45,268 while its last recorded return in assignments/ferries is 12,016 — a test-data weakness that also hides the live reading baseline.
3. **Old contract expectation (test contract drift).** The script asserts “a return number alone leaves the trip OPEN”. Current documented `D2 amended` behaviour is that a **valid return number alone closes the trip** (see `backend/test/ferry-telegram-flow.test.ts` “the typed return number alone closes the trip”). The script then sends a return photo after the trip is already `CLOSED`; the photo is silently dropped (see §9.4 real gap), which cascades into the remaining evening/correction/mileage/usage failures.
4. **Test harness hides its own exception.** In `verify-ferry-e2e.js`, the `finally` block calls `process.exit(1)` whenever earlier `failures.length > 0`. When `ferry.correct(...)` then throws (e.g. because the closed evening trip has no photos/readings), `process.exit(1)` suppresses the real error message and skips the remaining checks. A clean diagnostic run that wrapped the correction call and used a real photo reached **21 passed / 8 failed**; the remaining failures were still the old return-number expectation, the invalid `45,280` reading on `YGN-5678`, and correction/mileage cascades — no evidence of a regression in photo minimum-size validation, `MAX_TRIP_KM`, or return-number-closes-trip rules.
5. **Not a clean live verification of wrong-car correction.** Because the stock E2E fixture drifts, wrong-vehicle correction was not proven live in this pass; `ferry-corrections.test.ts` is green inside the 166/166 suite. This is a remaining test gap (see §9.5).

**Conclusion for the E2E:** the stock script is stale and its failures are expected under current rules. It must be repaired before it can be used as a release signal; the ferry code itself passed the unit suite and the live matrix below.

### 9.3 Live human-error matrix on Testing (19 passed / 4 failed)

Fixture path: real Testing API login (`employee1` requester, `sysadmin` approver/assigner), real Nest services in the Testing backend container, real Telegram handler methods with captured outbound messages and stubbed Telegram network calls. Temporary requests were moved to their test clock window through DB only after assignment (the create API correctly refuses a past start). All rows/photos restored/deleted at the end.

| Check | Result | Observation |
| --- | --- | --- |
| Normal car request: assign → Noted → READY 12,026 with photo → Depart → BACK 12,036 with photo | **PASS 7/7** | Request COMPLETED, assignment released, car/driver AVAILABLE, trip mirror COMPLETED, start/end photos saved. READY without Depart correctly refused BACK in an earlier harness attempt (stage-order rule works). |
| Admin manual close of stale STARTED trip (`POST /cars/requests/:id/trip/close` with return km + reason) | **PASS 3/3** | HTTP 201; request COMPLETED, return km saved, car/driver freed, `driverBackAtOfficeAt` stays null (does not fake the driver’s Back tap). |
| Stale car + `/ferry` preflight | **FAIL (B2)** | `/ferry` still showed the car picker (`🚐 ကား ရွေးပါ`); only after tapping a ferry car did it refuse with “U Aung Kyaw is on a car assignment right now — finish that trip first”. Direct `ferry:pick` guard itself works (PASS B3). |
| Stale car hijacks a ferry photo | **FAIL (B4, expected by current design)** | Sending photo caption `30,090` while the car trip was live and stale armed car **BACK** pending (`pendingOdoStage=BACK`, `pendingOdoKm=30090`, pending photo saved) instead of ferry capture. No ferry row was created (PASS B5). |
| Rejected low BACK reading and later valid number (CAR-0105 pattern) | **FAIL (B7/B8/B9) — confirmed live bug** | Confirm tap rejected `30,090` below departure `30,160` (`CAR_ODOMETER_REJECTED`) but pending stage/km/photo stayed. Sending valid `30,180` then showed a confirm card using the **same rejected photo** (`odo:ok:<assignmentId>`); tapping it closed the request COMPLETED with `endOdoKm=30180`. Final end-photo SHA-256 equals the rejected photo’s SHA-256: `a24558e72edae8abb630f58f3796ec56fc9b5630810b991b367ed941bb718ecc`. This is the exact CAR-202612-0105 failure. |
| Ferry normal start + return number close | **PASS D1–D3** | `/ferry` picker opened trip; departure photo + `341,930` recorded; return number `341,952` closed the trip (current D2 amended rule). |
| Ferry return number first, dashboard photo sent after close | **FAIL (D4) — real human-error gap** | After `341,952` closed the trip, sending the return dashboard photo produced **no reply** and `endOdoPhoto` stayed `null`; the evidence is silently lost. |

Additional finding from the live run: the rejection message currently tells the driver “ဂဏန်း ပြန်ရိုက်ပါ သို့မဟုတ် /cancel” (retype the number or cancel). That wording encourages the driver to retype a number without sending a fresh photo — which is exactly how the rejected 30,090 photo was reused for the valid 30,180 reading. Change the wording to say a **correct number AND a new dashboard photo** are required.

### 9.4 Plan changes required by the live findings

- **P4 (highest priority):** on rejection, quarantine the photo as evidence and clear `pendingOdoStage/Photo/FileId/Km/At`; subsequent number must ask for a fresh photo; include an attempt token in `odo:ok` / `odo:fix`; exclude rejected/consumed inbound photos from `recentOdoPhoto`/`pendingPhotoFromDb`; change reject template wording (above).
- **P2/P3:** `/ferry` must check live car assignment before showing the picker and guide the driver to close the old car first; stale STARTED car must stop auto-arming BACK from arbitrary photos (stale cutoff + blocked `STALE_CAR_RETURN`), unless an explicit car capture is armed.
- **P3/P4 late-photo evidence:** when a return number closes a ferry trip and the dashboard photo arrives shortly after (still from the same driver/chat), attach it to that trip and audit `FERRY_END_PHOTO_LATE` instead of dropping it silently. Open question 4 asks for the business window.
- **E2E script fixes (before trusting it as a gate):** use a real dashboard-sized image fixture (the existing ~61 KB fixture); derive odometer start/end from the vehicle’s actual last recorded return (or reset the fixture baseline) instead of hard-coded 45,210/88,310; align assertions with D2 amended and explicitly cover number-first/late-photo behaviour; fix the `finally` block to print the caught exception before exiting and never hide checks; run it in Testing deploy gate or scheduled live smoke. Also fix the seed inconsistency (`YGN-5678 currentMileage=45,268` vs last return `12,016`) or make tests independent of it.
- **Remaining live test gap:** rerun wrong-car correction live after the E2E fixture is repaired; until then rely on the green unit suite `ferry-corrections.test.ts`.

### 9.5 Test evidence index

- Commands run on Testing: full night gate on `ams-test-backend:latest` (`166/166`), Phase 1 gate (`8/8`), `verify-fleet-list-status.js` (PASS), stock `verify-ferry-e2e.js` (15 passed / 14 failed — fixture/expectation drift, see §9.2), live human-error matrix (19 passed / 4 failed — see §9.3).
- Production untouched: build remained `ec6246e`, startedAt `2026-12-30T03:51:59.147Z`; no deploy, migration, or data change was run in this test pass.
- Plan status remains **proposed / docs-only / not implemented**; no source code was changed for this test record.

---

## 10. Weakness register — confirmed findings to fix (recorded 2026-12-30)

These five weaknesses were confirmed live on Testing `:8030` (`ec6246e`) and are accepted into this plan. None is fixed in code yet; this section is the implementation checklist. See §9.2–§9.4 and §11 for the commands, fixture details, and raw evidence.

| ID | Severity | Confirmed weakness | Required behaviour / fix | Plan phase |
| --- | --- | --- | --- | --- |
| **W1** | Critical | **A rejected odometer photo can be reused.** Stale car BACK photo caption `30,090` was rejected because it was below departure `30,160`; pending stage/km/photo remained; sending valid `30,180` showed a confirm card with the old rejected photo, and confirming closed the request with the rejected photo bytes (SHA-256 equal on Testing: `a24558e7…`). This is the CAR-202612-0105 pattern. The reject message “ဂဏန်း ပြန်ရိုက်ပါ သို့မဟုတ် /cancel” also pushes the driver to retype a number without a new photo. | On any rejection: quarantine the photo as rejected evidence and clear `pendingOdoStage`, `pendingOdoPhoto`, `pendingOdoFileId`, `pendingOdoKm`, `pendingOdoAt` (assignment + leg + in-memory map). A later number must ask for a **new** photo; do not show a confirm card with rejected/superseded photo bytes. Bind `odo:ok` / `odo:fix` to a capture-attempt token; a stale card must fail harmlessly. Exclude rejected/consumed inbound photos from `recentOdoPhoto` / `pendingPhotoFromDb`. Change the reject wording to say a correct number **and a new dashboard photo** are needed. | **P4** (first) |
| **W2** | High | **`/ferry` shows the car picker before checking the driver’s live car trip.** A driver with a stale STARTED car saw `/ferry` picker; only after picking a ferry car did the bot say “U Aung Kyaw is on a car assignment right now — finish that trip first”. A ferry dashboard photo sent in this state was auto-armed as the old car’s BACK pending photo, not as ferry capture. | Before sending the `/ferry` picker, check the driver’s live car assignment and open return leg. If the old car trip is live: show no picker; send one clear message naming the document/car and tell the driver to close the old car first, then send `/ferry` again. If the car already left, arm/guide the normal car Back-at-Office capture. Repeat the check on `ferry:pick` callback; keep `FerryService.startForDriver` guard as backstop. Once an OPEN ferry exists, the ferry owns its photos; a stale STARTED car must not auto-BACK from arbitrary photos (stale cutoff / blocked `STALE_CAR_RETURN`). | **P2 / P3** |
| **W3** | High (human error) | **Ferry return number first, dashboard photo later = photo silently lost.** A valid return number alone closed the trip (current D2 amended rule). A dashboard photo sent just after close got no reply and `endOdoPhoto` stayed `null`; the trip is left without return-photo evidence. | If a return dashboard photo arrives shortly after the return number closed the trip (same driver/chat, within the agreed window), attach it to that CLOSED trip as return evidence and audit `FERRY_END_PHOTO_LATE`. If it cannot be attached (window expired, no matching trip, wrong driver), reply clearly with the next step; never drop it in silence. Keep the number-first close rule. | **P3 / P4** (open question 4 sets the window) |
| **W4** | Medium (test process) | **Live Ferry E2E script is stale and its harness hides errors.** Stock `verify-ferry-e2e.js` used a 1×1 JPEG rejected by minimum image validation (“too small … (0 KB)”), hard-coded odometer values that violate `MAX_TRIP_KM = 200` against current seed last readings (and the seed itself has `YGN-5678 currentMileage=45,268` vs last return `12,016`), and asserted the old rule “return number alone leaves trip OPEN”. The `finally` block calls `process.exit(1)` when earlier checks failed, which hid the correction exception and skipped checks. Result: unit gate green (166/166) while live E2E is red (15 pass / 14 fail). | Repair `scripts/server/verify-ferry-e2e.js`: use a real dashboard-sized photo fixture (e.g. existing ~61 KB JPEG); derive odometer start/end from the vehicle’s actual last recorded return or reset the fixture baseline; align assertions with D2 amended and explicitly cover number-first/late-photo behaviour; fix `finally` to print any exception before exiting; add live ferry E2E to the Testing gate or scheduled smoke. Fix the seed `currentMileage`/last-return mismatch or make tests independent of it. | **P5** (test harness) |
| **W5** | Medium (human error) | **Dashboard photo sent as a Telegram document (“send as file”) is silently ignored.** In the open-ferry live check, sending the odometer image as a document produced no bot reply and `startOdoPhoto` stayed `null` (`startOdoKm` null). Inspection shows the photo branch only reads `message.photo`; the same pattern applies to car odometer captures, so the car flow is likely affected too. | Detect image documents in the odometer/ferry capture paths (or reply immediately if documents are not accepted): either process a valid JPEG/PNG document through the same validation/capture path, or send a clear instruction to resend as a normal Photo. Never leave the driver without a reply; label the inbound message as handled/rejected in the audit/inbound log. | **P3 / P4** |

### 10.1 Acceptance notes for the register

- **W1:** a rejection must leave no pending photo/km; a new number asks for a fresh photo; old confirm button cannot write; new photo + number succeeds; reject message names “new photo”.
- **W2:** `/ferry` with a live car assignment never shows the picker; `ferry:pick` callback rechecks; after the old car closes, `/ferry` works; ferry photo never becomes car BACK pending.
- **W3:** return-number-first then photo inside window attaches to the closed trip and writes an audit row; late photo outside window still gets a clear reply (no silence).
- **W4:** live E2E is green on Testing with realistic fixtures/current rules; harness reports its own exceptions; run is part of the repeatable Testing gate.
- **W5:** a photo sent as a document either enters the same validated capture flow or gets a clear “send as Photo” reply; no silent drop; covered for car and ferry.
- These weaknesses remain **open** until a code/test change is implemented and verified on Testing; Production deployment still needs separate approval (backup, migration check, `deploy-prod.sh`, rollback target).

---

## 11. Additional edge-case checks and Production read-only scan (2026-12-30)

Environment: Testing `:8030` build `ec6246e`; Production `:80` build `ec6246e` was read-only. No data was changed and no deploy was run. Testing baseline was restored after the checks (docs 92, car_requests 47, car_assignments 35, car_trip_legs 38, car_trips 21, ferry_trips 3, open ferries 0; all three vehicles `AVAILABLE`; both drivers `AVAILABLE` with original chat ids; health OK).

### 11.1 Edge-case pass on Testing — 8 passed / 1 failed

| Check | Result | Observation |
| --- | --- | --- |
| Non-driver sends `/ferry` | **PASS** | Bot refused with a clear driver-only message; no picker or ferry row. |
| Assign a driver who has an open ferry trip | **PASS** | HTTP 409: “Driver is out on an open ferry trip — finish or cancel it before assigning”. |
| Assign a vehicle that has an open ferry trip | **PASS** | HTTP 409: “Vehicle YGN-1234 is out on an open ferry trip — close it before assigning”. |
| Send odometer photo as a Telegram document while ferry is open | **FAIL — W5 confirmed** | No bot reply; `startOdoPhoto` stayed `null` and `startOdoKm` stayed `null`. Code inspection: Telegram handling checks `message.photo`; image documents are stored in inbound log but not routed to capture. |
| Admin manual close below departure reading | **PASS** | HTTP 400; assignment `endOdoKm` stayed null and `releasedAt` stayed null (no partial write). |
| Admin manual close `estimated=true` with short reason | **PASS** | HTTP 400 because an estimated reading needs a reason of at least 5 characters. |
| Employee without `cars.assign` calls manual close | **PASS** | HTTP 403 “You do not have permission to perform this action”. |
| Valid manual close, then second close | **PASS** | First close HTTP 201 (`endOdoKm=12056`); second close HTTP 409, no second write. |

### 11.2 Potential risks and business decisions

- **`MAX_TRIP_KM = 200` is hard-coded** in `CarsService` (`cars.service.ts:88`), `FerryService` (`ferry.service.ts:102`, used by start/end/correction), and handover checking (`cars.service.ts:5003`). A real trip longer than 200 km (outstation / long-distance trip) would be rejected with “more than 200 km above …”. Production history currently has no trip over the limit (max recorded car distance 105 km; max ferry distance 83 km), so there is no current data incident, but the policy must be confirmed. If outstation >200 km is possible, make the limit configurable via the existing settings mechanism and document the reason for any exception.
- **Testing seed mileage mismatch remains:** `YGN-5678 currentMileage=45,268` vs last recorded return `12,016`; `YGN-9012 currentMileage=30,150` vs last recorded return `0`. Production is clean (see §11.3). Fix the Testing seed or make E2E derive values from the actual last recorded return (W4).

### 11.3 Production read-only scan (build `ec6246e`, no writes)

- **Open car rides at check time: 3** — `CAR-202612-0108` (`9F1213`, Lay Win, start odo 343,033), `CAR-202612-0107` (`5P8390`, Naing Naing Tun, start odo 168,249), `CAR-202612-0106` (`4E2241`, Kyaw Thiha Maw, start odo 235,930). None was older than 4 hours past departure at check time; **open ferries: 0; pending odometer rows: 0.**
- **Watch item:** `CAR-202612-0106` has `trip.status=STARTED`, `startOdoKm=235,930`, but `departedAt=null`. If the driver returns without tapping Depart, Back capture is blocked until Depart is recorded or Administration uses manual close. No stale-4 h incident yet; monitor.
- **Vehicle mileage data is healthy:** all 5 Production vehicles have `currentMileage` equal to their last recorded return (difference 0). Production history has **0** recorded trips over 200 km (car max 105 km, ferry max 83 km).
- **Closed ferry trips with end km but no end photo: 2.** `6P5997` (ended 30-Dec, note “Ended by Administration: Fixing”; audit shows `FERRY_TRIP_ENDED` and later `FERRY_TRIP_CORRECTED` adding end km 180,720) is an Administration data-fix state, not new W3 proof. `2P2942` (ended 14-Dec, start 149,802 → end 149,830, no note) is an older evidence gap. Neither was modified by this scan.
- **Rejected odometer audits in the last 30 days: 13**, of which 9 had a later `CAR_ODOMETER_RECORDED` within 24 hours. Only `CAR-202612-0105` has a stored `photoName` on the rejection audit (`3f6e219f-…jpg`); this scan did not find file evidence of W1 photo reuse in the other Production rows, but the 13/9 rejection-then-record pattern shows the W1 risk is live and the P4 fix is still required.
- **Production build unchanged:** backend `ec6246e`, startedAt `2026-12-30T03:51:59.147Z`; no deploy, migration, or Production data change.

### 11.4 Next steps after this pass

1. Implement **W1 / P4** first (reject clears pending, fresh photo required, attempt token, wording), then **W2 / P2/P3** (`/ferry` preflight + photo owner), **W3 / P3/P4** (late return photo), and **W5 / P3/P4** (document edge case).
2. Decide open questions 4 (late-photo window), 5 (>200 km policy/config), and 6 (document acceptance).
3. Repair W4 E2E script and add live Testing smoke to the repeatable gate.
4. Keep this Progress tracker updated as each item moves from Open to Done.
