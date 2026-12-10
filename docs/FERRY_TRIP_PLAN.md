# Plan — Ferry Trip (driver-initiated trips from Telegram)

**Progress: P0–P8 done — 10 / 10 phases (100 %)**, with §9's last line still open (a real driver has not yet run it in production)
_(update this line and the §2 tracker after every phase; see §8 for the rules)_
**The six rules (D1–D6) live in §7; the notification spec in §11.**
**Every notification rule — the two D1 cards, the stall alert, the daily digest —
lives in §11. Read that one section; the phases only point at it.**
**Second review the same day: every hook below is now named file-by-file — see §12.**

- **Goal:** a driver arrives at the office, types `/ferry` in Telegram, picks the
  car he is taking, photographs the dashboard and types the kilo. On return (and
  again in the evening) he repeats the photo + kilo to close that use. If he
  picked the wrong car, Administration can correct it afterwards, from the web
  UI, without losing the readings or the photos.
- **Status:** P0–P8 shipped and P9 deployed (both stacks on `7421365`) — the bot flow (`/ferry` start + return, `/cancel`), the Administration corrections, the Fleet → **⛴ Ferry trips** tab (now also its own sidebar entry), and the reporting half: the §11.2 stall guard (card + driver reminder + 24 h auto-cancel), the §11.3 17:40 digest, the §4 12 h **return** nudge (migration `20261201150000_ferry_return_nudge`), and the monthly usage report (screen + `usage.csv`) counting ferry distance. A day can carry two runs with a different driver and car, and both are recorded, labelled and counted. P8 now runs that e2e as a script (`scripts/server/verify-ferry-e2e.js`, 29 checks, re-runnable on `:8030`). **Still open:** §9's last line — a real driver using it end to end in production.
- **Author constraints:** Telegram bot copy is Burmese (like the rest of the bot);
  the web UI/admin side is English like the existing Fleet screens.

---

## 1. What already exists (and must be reused, not rewritten)

| Piece | Where | What it gives us |
|---|---|---|
| Slash-command dispatch | `backend/src/telegram/telegram.service.ts` → `handleUpdate()` → `this.commands.handleText()` | one place already routes `/car`, `/assign`, `/mytrips`, `/help` |
| Command implementation | `backend/src/cars/telegram-car-actions.service.ts` → `handleCommand()` | the pattern to copy: permission check → inline keyboard → callbacks |
| Driver ⇄ chat binding | `Driver.telegramChatId` (see `boundDriver` use at line ~1759 of the Telegram service) | we identify the driver, never a free-text name |
| Odometer capture (photo+number, pending state, OCR hook, `/cancel`, 24 h resume) | `telegram.service.ts` (`askOdometer`, `armOdo`, `handleOdoPhoto`, `handleOdoText`, `loadPending`), `cars.service.ts` → `captureOdometer()` | the whole hard part — reuse the *pattern*, not the `CarAssignment` row |
| Photo storage rules | `backend/src/cars/odometer-files.ts` + `captureOdometer()` | `UPLOAD_PATH/odometer/…`, UUID name, `0600`, metadata stripped, 5 MB cap, permission-guarded GET |
| Availability / conflicts | `cars.service.ts` `checkAvailability()`, `GET /api/cars/availability/conflicts` | "is this car free right now?" |
| Admin correction endpoints | `cars.controller.ts`: `PATCH requests/:id`, `POST …/reassign`, `POST …/admin-shift`, `POST …/admin-cancel`, `POST …/odometer` | the shape of an audited admin fix |
| Audit | `AuditService.log({ action, module, recordId, oldValue, newValue })` | every correction must land here |
| Monthly usage report | `GET /api/cars/usage` reads `car_assignments.startOdoKm/endOdoKm` | must learn about ferry trips or the totals lie |

**Storage/backup note.** Ferry photos live in the same uploads volume as the odometer photos, so the nightly `scripts/server/backup-uploads.sh` archives them with everything else, and the boot guard added on 2026-11-30 (`/api/health → uploads`, commit `447cf49`) reports `ephemeral` when no volume is mounted and `empty-but-expected` when the database names files the volume lost. No ferry-specific backup work is needed.

**Decision — a new table, not a fake `CarAssignment`.** A `CarAssignment` needs a
`RequestDocument` (unique FK, cascade) + `assignedById`; a ferry trip has no
requester and no approval. Creating phantom `CAR-…` documents for it would put
driver trips into the approvals queue, the doc-number sequence and the pending
panel. So: `FerryTrip` owns its own row, and we move the *odometer capture code*
into a shared service so both flows behave identically (§4 P1).

---

## 2. Progress tracker (the one table to look at)

Legend: ⬜ TODO · 🟨 IN PROGRESS · ✅ DONE · ⛔ BLOCKED

| Phase | Scope | Status | Done when (evidence) |
|---|---|---|---|
| **P0** | Schema: `FerryTrip` + `FerryTripStatus` + two `NotificationType` values + the `ferry.manage` permission; one migration | ✅ | `ferry_trips`, `FerryTripStatus`, `FERRY_STARTED`/`FERRY_START_STALLED` on `:8030`; `prisma migrate status` = *Database schema is up to date!*; `ferry_one_open_per_driver` rejected a second OPEN row and allowed a CLOSED one; `ferry.manage` seeded and granted to ADMINISTRATION |
| **P1** | Extract `OdometerCaptureService` (photo+km+confirm+cancel) from `captureOdometer`; `CarAssignment` flow still passes its tests | ✅ | `odometer-capture.service.ts` owns stage/number/photo, `captureOdometer` delegates (`8a7d1d6`); `tsc --noEmit` clean; 539 assertions pass + the 9 odometer suites; the only failure is the pre-existing `maintenance.test.ts` mock (`maintenanceSchedule.updateMany` is not mocked, untouched by this phase) |
| **P2** | Backend ferry API: start / finish / list / get-one + availability guard | ✅ | `ferry.service.ts` + `ferry.controller.ts` (`cc6fee5`); service probe 11/11 on `:8030` (D4 guards, D2 partial vs complete leg, close frees car+driver and bumps the kilo); HTTP: list/get/photo `200 image/jpeg`, `PATCH` km → distance 50 + note + audit, wrong car moved the trip and re-derived 1040→950 / 0→1040, 31-day trip `400`, employee `403`, cancel → `CANCELLED` + car `AVAILABLE`; `tsc` clean, 539 assertions pass (only the pre-existing `maintenance.test.ts` mock failure) |
| **P3** | Telegram: `/ferry` start flow (driver-only), car picker, photo → kilo | ✅ | `ferry-telegram.service.ts` (`b44a3ab`); probe on `:8030` 15/15 — non-driver and ON_LEAVE/INACTIVE refused, picker lists only free cars (sorted by plate), pick opens the row + takes the car, photo-then-number and number-then-photo both complete, a second pick/`/ferry` while open is refused, `/cancel` frees the car, the `FERRY_STARTED` card is claimed once and re-sending is blocked; boot log maps the 5 routes, `tsc` clean, 539 assertions pass (same pre-existing `maintenance.test.ts` failure) |
| **P4** | Telegram: return flow — same `/ferry` closes an open trip; numbers first / photos first / `/cancel` / restart-safe resume | ✅ | probe on `:8030` 9/9 — an unfinished start is resumed (never sent to the return leg); a complete one gets the `🏁 ရုံးပြန်ရောက်` card; the return number and photo close the trip in either order (a number alone stays `OPEN`); a below-departure reading is refused; a fresh service instance resumes from the row; a 12 h+ card carries the duration and a `✖️` that cancels (another driver’s is ignored); no Administration card on a return; `sendRaw()` now returns a boolean (R25) |
| **P5** | Admin correction API: change vehicle, fix km, close/cancel — all audited | ✅ | probe on `:8030` 7/7 — a note is required; a wrong car moves the photos and readings with the trip and re-derives **both** cars (the old one drops to its remaining readings, or keeps the last number it showed when the moved reading was its only one); a target busy **in that window** is refused (another ferry, or an office assignment not released before the run); km corrections obey the driver legs' monotonic rule (`below the car's last reading`); a cancelled trip keeps its row and photos and contributes no reading; nothing older than 30 days can be corrected or cancelled (D5); an OPEN trip moved to another car holds that car; the driver is the only person told (✏️ Telegram); `audit_logs` keeps old → new with both plates. HTTP: `GET` 200, unknown id 404, missing note 400. *Not built:* replacing a dashboard photo at correction time — §12 P5 lists only the three mistakes, and the engine's own photo is the evidence (§11.5) |
| **P6** | Web UI: Fleet → **⛴ Ferry trips** tab (`FerryTripsPanel.tsx`) | ✅ | `/fleet?tab=ferry` deep-links like the other tabs and only shows with `ferry.manage`; table = date · driver · car · start km · end km · distance · status · ⚠️ corrected; filters = date range, driver, car, status; CSV export (`GET /api/cars/ferry/export.csv`, same filters, the whole range — the table itself now pages 100 trips at a time, says "Showing N of M" and offers **Load older trips**, instead of stopping dead at 500 rows); row → drawer with both dashboard photos (click to enlarge), **Edit car**, **Edit km**, **Cancel**, each demanding a note and stating what the audit trail will record; an OPEN trip says “waiting for the return reading” and for how long |
| **P7** | Reporting & nudges: `ferry-reminders.service.ts` (§11.2 stall guard + 24 h auto-cancel, §11.3 17:40 digest); `GET /api/cars/usage` + `usage.csv` count ferry km | ✅ | probe inside `ams-test-backend-1` (real service + real testing DB) 30/30 — one card per stalled start (photo-only included), the second tick adds nothing, the driver reminder is written only after a successful send, a 03:00 Yangon stall is held and goes out on the next in-hours tick, a 25 h pick is auto-cancelled once and audited, the digest renders Started / Returned / Still open / Corrected / Cancelled / total and stays silent on an empty day, usage = assignment km + ferry km (ferry km inside `totalKm`, never a second total) and the CSV carries the `Source` column. Plus the 12 h **return** nudge (`returnNudgeAt`, migration `20261201150000_ferry_return_nudge`): probe 16/16 on `:8030` — one nudge at 13 h, a second tick silent, the marker only after a successful send — and a two-run day whose runs have a different driver and car is recorded as two rows, counts 20 km + 30 km in usage, and appears twice in the digest. The dashboard tiles read the same endpoint, so they follow automatically |
| **P8** | Tests: unit (guards) + scripted e2e on `:8030` with two driver accounts | ✅ | `backend/test/ferry-telegram-flow.test.ts` (bot routing, 14 checks), `backend/test/ferry-corrections.test.ts` (P5 rules, 20 checks) and `backend/test/ferry-reminders.test.ts` (§11.2 card/claim-rollback/quiet-hours/24 h-cancel and §11.3 digest, 15 checks) run under `npm test` — 34 / 34 suites green, `tsc --noEmit` clean. `scripts/server/verify-ferry-e2e.js` drives the **real** bot + `FerryService` on `:8030` with two bound drivers: **29/29** — morning round (picker → pick → photo → number → return number + photo → CLOSED 22 km, one start card, none on the return), evening round with a different driver **and** car (two runs in one day), a sysadmin wrong-car correction (photos + readings travel, the car it left keeps the 88,328 it last showed instead of being zeroed, the new car takes 88,328, audit holds both plates, only the driver is told) and a mid-capture `/cancel` (row CANCELLED with its photo, car and driver freed, the next `/ferry` starts fresh); the run restores every fixture, so it repeats cleanly |
| **P9** | Docs (`docs/DEPLOYMENT.md` §3c, this file’s status) + deploy to `:80` | ✅ | `deploy-prod.sh` exits 0 (both images stamped `4bb5e30`, provenance check OK); prod `/build.txt` = `4bb5e30`; `/api/health` → `db: up`, `uploads: ok` (29 files / 22 refs); `returnNudgeAt` present on the production `ferry_trips`; `prisma migrate status` = *Database schema is up to date!*; `/api/cars/ferry` and `/api/cars/usage.csv` return 401 without a token; testing rebuilt from the same commit |

**How to update (one minute per phase):** change the row’s Status, change the
header `x / 10`, append one line to §8. Nothing else in this file needs editing.

---

## 3. Data model (P0)

```prisma
enum FerryTripStatus {
  OPEN        // driver is out with the car — waiting for the return reading
  CLOSED      // returned, both readings recorded
  CANCELLED   // started by mistake / corrected away — never counts in reports
}

model FerryTrip {
  id            String          @id @default(uuid()) @db.Uuid
  driverId      String          @db.Uuid
  vehicleId     String          @db.Uuid
  status        FerryTripStatus @default(OPEN)

  startedAt     DateTime        @default(now())
  /// null while the start is incomplete; the row opens at the pick, so a kill
  /// between photo and number loses nothing (the row already holds the photo)
  startOdoKm    Int?
  startOdoPhoto String?         // UUID.ext under UPLOAD_PATH/ferry — written with the photo
  endedAt       DateTime?
  endOdoKm      Int?
  endOdoPhoto   String?

  /// D1: one Administration card when the start is complete, one when a picked
  /// car never got its photo/number — these two columns are the "already told
  /// them" flags so a cron tick can never repeat a card.
  adminStartAt  DateTime?
  adminStallAt  DateTime?
  /// §11.2: the stall clock runs from the LAST thing that arrived (pick, photo or
  /// number) — measuring from the pick alone alarms while the driver is still
  /// typing. Bumped by POST /start and every PATCH /start|end.
  lastActivityAt DateTime       @default(now())
  /// the one driver-side reminder per trip (§11.2), never one per cron tick
  driverNudgeAt  DateTime?
  /// §4 P7: the 12 h "the return reading never arrived" nudge — written only
  /// after the message left, so a failed send retries on the next tick
  returnNudgeAt  DateTime?
  /// §11.3 filters today's cancellations/corrections on this
  updatedAt      DateTime       @updatedAt

  /// the car the driver actually picked, when Administration had to fix it
  correctedById     String?     @db.Uuid
  correctedAt       DateTime?
  correctionNote    String?

  telegramMessageId String?     // the card we edit in place
  note          String?         // free text ("evening round", "workshop run")

  driver   Driver  @relation(fields: [driverId], references: [id])
  vehicle  Vehicle @relation(fields: [vehicleId], references: [id])

  @@index([driverId, status])
  @@index([vehicleId, startedAt])
  @@map("ferry_trips")
}
```

Rules the schema alone cannot express (P2):

- **one OPEN trip per driver** — a second `/ferry` while one is open *closes* it,
  it never starts another;
- a row with `startOdoKm = null` is a **capture in progress**: it already blocks
  that driver's second start and already hides the car from the picker, but it is
  not counted as distance or listed as a completed trip until the number lands;
  the row is written **the moment the driver picks the car**, so a pick that is
  never followed by a photo or a number still exists — that row is what the
  15-minute Administration alert (P7) reads (D1 revision);
- **a day may carry two runs** — morning pick-up and evening drop-off — and each run
  is its own row, so the morning and the evening can have a **different driver and a
  different car**; the table labels the pair `run 1/2` and the usage report counts both;
- **one OPEN trip per vehicle** — a car already out cannot be picked by someone else;
- **a car with an active `CarAssignment`** (`releasedAt = null`, window not ended)
  is not in the picker;
- **a driver with an active `CarAssignment`** cannot start a ferry trip, and the
  assignment picker must not offer a busy driver — otherwise the same person is
  booked twice (review finding R1);
- once present, `startOdoKm` must be at least the **last reading of that car wherever it
  was recorded** — `captureOdometer()` only compares against the last *assignment*
  (`cars.service.ts:1055`), so a ferry reading is invisible to it and the next
  assignment could legally go backwards. Both paths call one helper in the extracted
  capture service (`lastReadingKm(vehicleId)` = max of assignment `endOdoKm` and CLOSED
  ferry `endOdoKm`), and P5's recompute uses the same union (R26);
- `endOdoKm >= startOdoKm`;
- the driver must be `AVAILABLE` or `ON_TRIP` (`ON_LEAVE` / `INACTIVE` refused, like
  the driver picker at `telegram-car-actions.service.ts:812`);
- a photo is mandatory on both legs (§7 D2) — `captureOdometer` parity; a leg is
  recorded only when its photo **and** its number are present.

Photos live in `UPLOAD_PATH/ferry/<uuid>.jpg` (new folder beside `odometer/`), served
only through a permission-checked route — never through nginx.

---

## 4. Phase detail

### P0 — schema, permissions, seed
- add `FerryTrip` + `FerryTripStatus` to `backend/prisma/schema.prisma`, the two
  `NotificationType` values (§12.2), and `ferryTrips FerryTrip[]` on `Driver` and
  `Vehicle`; generate the migration with
  `npx prisma migrate dev --name ferry_trips` on **testing**;
- **the migration applies itself.** The backend container runs
  `npx prisma migrate deploy && node prisma/seed.js && node dist/main.js`
  (`backend/Dockerfile:30`), so whatever migration is in the checkout is applied by
  the next `deploy-prod.sh` — there is no manual prod step and no way to hold it
  back. It is additive (one table + two enum values), which is why that is safe;
- **one permission: `FERRY_MANAGE: 'ferry.manage'`** (Administration) — in
  `PERMISSIONS`, `DEFAULT_GRANTS.ADMINISTRATION`, and `PERMISSION_LABELS`
  (`frontend/src/pages/RbacMatrix.tsx`). There is **no `ferry.use`**: a driver is a
  `Driver` row with no `User` account (production: 3 drivers, 0 with a linked user),
  so RBAC cannot grant him anything and the bot never calls the API — the chat
  binding is the authorisation (R30);
- backfill: none (new table);
- a raw partial index in the migration —
  `CREATE UNIQUE INDEX ferry_one_open_per_driver ON ferry_trips(driver_id) WHERE status = 'OPEN'`
  — because the P2 guard is a *check*, and two devices tapping at once can beat a
  check but not an index (review finding R13). A driver whose last pick was never
  finished still holds that row, so switching cars goes through `/cancel` (P4).

### P1 — extract the capture engine (the only refactor allowed) ✅

`backend/src/cars/odometer-capture.service.ts` holds the half of a reading that a
ferry leg shares with a car trip:

```
capture({ entity, stage, km, photo, existing, stillUsed })
  → { stage, km, stored, replaced }
```

- the stage vocabulary per flow (`READY`/`BACK` for an assignment, `START`/`END` for
  a ferry) and the whole-kilometre guard;
- the evidence photo: 5 MB cap, real-image sniff, metadata strip, `0o600`, a name
  only this service writes, `UPLOAD_PATH/odometer` for car trips and
  `UPLOAD_PATH/ferry` for ferry legs (the tree the schema names);
- dropping the file it replaced — only after the new one is on disk, and only when
  the caller's `stillUsed()` query says no other row names it.

It **loads no row and writes no row**: the monotonic comparisons, the driver-ack
stamp, the shared-trip fan-out, the `currentMileage` bump and the audit line stay in
`CarsService.captureOdometer()`, which keeps its signature and delegates the photo
half. The earlier `{ id, actor }` inputs were dropped on purpose — an engine that
reads and writes rows would have to know about requests and acks, which is exactly
what a ferry trip does not have. **No behaviour change**; the existing tests are the
gate, and they pass unchanged.

### P2 — backend API (`backend/src/cars/ferry.controller.ts` + `ferry.service.ts`) ✅

| Route | Permission | Purpose |
|---|---|---|
| `GET /api/cars/ferry` | `ferry.manage` | list (filters: date range, driver, vehicle, status) |
| `GET /api/cars/ferry/:id` | `ferry.manage` | one trip |
| `GET /api/cars/ferry/:id/photo/:stage` | `ferry.manage` | image, `:stage` = `START`/`END` — `res.sendFile()` + `Cache-Control: private, max-age=60`, exactly like `cars.controller.ts:195` |
| `PATCH /api/cars/ferry/:id` | `ferry.manage` | **correction** — see P5 |
| `POST /api/cars/ferry/:id/cancel` | `ferry.manage` | void a mis-started trip (the driver clears his own through the bot service call) |

Those four routes are the **web/Administration surface only**. The driver has no
JWT, so the bot does not call them: `ferry-telegram.service.ts` calls the service
directly, the way `cars.module.ts:50` wires `odoRef.capture` —
`FerryService.startForDriver(driverId, vehicleId)`,
`FerryService.attachStart(tripId, { km?, photo? }, actor)`,
`FerryService.attachEnd(tripId, { km?, photo? }, actor)` and
`FerryService.cancelForDriver(tripId, driverId)`, each with
`actor = { username: 'driver-telegram' }` and a driver-ownership check inside the
service (the trip's `driverId` must be the caller's). Nothing the driver reaches is
on the API (R30).

Every write: `AuditService.log` with `oldValue`/`newValue` (the audit chain is
append-only — a correction is a *new* entry, never an edit of history).

- **a leg records only with photo + number** (§7 D2): `attachStart`/`attachEnd`
  refuse a leg that has just one of the two, exactly as `captureOdometer()` does,
  and `end` never closes a trip on a number alone;
- both status rules are enforced inside the service, not in a caller:
  `startForDriver` refuses a driver who is `ON_LEAVE` / `INACTIVE` (the same set
  the assignment driver picker hides), and `correct` refuses a target car that is
  `OUT_OF_SERVICE` / `UNDER_MAINTENANCE`; both verified on `:8030`;
- `finish` must keep working even if the car's status changed meanwhile
  (e.g. Administration set it to `UNDER_MAINTENANCE` while the driver was out — that
  is the real enum value, `VehicleStatus` has no `MAINTENANCE`): the return
  leg closes the trip, it never refuses because the vehicle is no longer
  `AVAILABLE` (review finding R3).

### P3 — Telegram `/ferry` (start) ✅

```
driver: /ferry
bot:    🚐 <b>ကား ရွေးပါ</b>  (inline keyboard, 1 car per row)
        [ 🚗 CAR-1234 · Probox · 45,210 km ]
callback ferry:pick:<vehicleId>
bot:    📷 မထွက်ခွာမီ odometer ဓာတ်ပုံကို ပို့ပါ
driver: <photo>
bot:    🔢 ယခု odometer ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210)
driver: 45210
bot:    ✅ မှတ်တမ်းတင်ပြီး — CAR-1234 · ထွက်ခွာ 45,210 km
        ပြန်ရောက်ရင် /ferry ထပ်ရိုက်ပါ
```

At the same moment one card goes to Administration — trigger, text and the
once-only rule are in **§11.1**.

Implementation notes
- **driver-only**: resolve `Driver` by `telegramChatId`; a user account without a
  driver row gets `⛔ /ferry ကို ယာဉ်မောင်း အကောင့်သာ သုံးနိုင်သည်`;
  the check is the *binding*, not a typed name (no spoofing);
- car list is short (fleet is ~5 cars) — one keyboard message, `ferry:pick:<id>`;
- the capture is the same state machine as `/ferry` → photo → number, including
  number-first and `/cancel`; the trip row itself holds the half-capture, so P4 can
  resume it (no `pending*` columns — R12/§11);
- the Administration card fires when both the photo and the number are on the row —
  §11.1 has the trigger table and the once-only rule;
- **a kilo the driver typed before the photo must never be discarded** — this is
  the `341,626` bug from `askOdometer()`; copy that behaviour (`recentKm`).
  The buffered number does **not** complete the leg: the row opens at the pick and a
  leg is recorded only with both photo and number (D2), so a number-first driver is
  asked for the photo instead of getting an evidence-free trip (mechanically: the
  pick calls `POST /ferry/start`, then each of the photo and the number calls
  `PATCH /ferry/:id/start`, in either order).

**Input hazard (review finding R2).** `handleUpdate()` sends any bare number, and
`/cancel`, into `handleOdoText()` first; a *different* slash command drops the
armed capture and falls through to the command handler. So `/ferry` typed while an
assignment Ready/Back capture is waiting would silently throw that capture away.
P3 must check the armed capture first and answer
`⚠️ Odometer မှတ်တမ်း မပြီးသေးပါ — ဂဏန်း ရိုက်ထည့်ပါ သို့မဟုတ် /cancel` instead of starting a new flow.

### P4 — Telegram return / evening round ✅

`/ferry` is **state-aware**, one command for both legs:

| driver state | `/ferry` does |
|---|---|
| no OPEN trip | start flow (P3) |
| OPEN trip, `startOdoKm = null` | **resume the start**, not the return: the card names the missing half (photo or kilo) and takes just that. Jumping to `🏁 ရုံးပြန်ရောက်` here would close a trip that never recorded its departure reading (R21) |
| OPEN trip, start complete | `🏁 ရုံးပြန်ရောက် — CAR-1234` → photo → number → CLOSED |
| OPEN trip, start complete, > 12 h ago | same, but the card also shows the duration and offers `[✖️ ပယ်ဖျက်]` (no reminder button — P7 nudges automatically at 12 h) |

The evening round is simply the next start/close pair — nothing special, and two
OPEN trips are impossible (§7 D4, guard in P2). Night and out-of-hours trips are
allowed (§7 D3): no time gate, the card shows the duration; all times are rendered
with the `yangon*` helpers because the host clock is UTC (R4). A restart in the middle
of a capture resumes from the row itself — whatever of photo/number already arrived
is stored on the trip (`startOdoPhoto`, `startOdoKm`), the same idea as
`loadPending`, with no separate pending columns. Because the row now opens at the pick, a pick the driver wants to
abandon is cleared with `/cancel` (the OPEN row would otherwise block his next
start and keep the car out of the picker) — verify it explicitly by restarting the
test backend mid-flow.

### P5 — Administration correction (the user’s “wrong car” worry) ✅

Three separate mistakes, three separate fixes — do not overload one dialog:

1. **Wrong car picked** → `PATCH /api/cars/ferry/:id { vehicleId }`
   - validates the target car was free for that window;
   - moves the *photos and km* with the trip (they are evidence of a physical run,
     not of a car) → the readings land on the corrected row;
   - recomputes `currentMileage` for **both** cars: old car goes back to the max
     of its remaining readings (and keeps the number it last showed when the moved
     run was its only reading — never zeroed), new car takes
     `max(current, endOdoKm)` — the rule `captureOdometer()` uses;
   - sets `correctedById/At/note`, writes an audit entry with the old vehicle;
   - notifies the driver in Telegram: `✏️ Administration က ကားကို … ပြင်လိုက်သည်`.
2. **Wrong kilo** → `PATCH { startOdoKm? , endOdoKm? }` (same monotonic checks,
   `ferry.manage` only, audit old→new, `currentMileage` re-derived);
3. **Trip never happened / duplicated** → `POST /api/cars/ferry/:id/cancel` (keeps
   the row + photos, excludes it from reports; audit entry).

Who is told, how far back a correction may reach, and what may never be deleted:
§7 D5. Only the mechanics belong here — each of the three writes requires
`ferry.manage`, takes a `note`, and appends an `audit_logs` entry with old → new.

### P6 — Web UI (`frontend/src/pages/Fleet.tsx` + `components/FerryTripsPanel.tsx`) ✅

- new tab **Ferry trips** (permission `ferry.manage`) — `Fleet.tsx` already switches
  sections on a URL parameter: `tabParam` → `const fleetTab: 'main' | 'absences' |
  'unavail' | 'setup' | 'misses'` (line 251). Add `'ferry'` to that union and to
  `setFleetTab`, so `/fleet?tab=ferry` deep-links like the existing tabs;
- table: date · driver · car · start km · end km · distance · status · ⚠️ corrected;
- filters: date range, driver, car, status; CSV export follows `GET /api/cars/usage.csv` style;
- row → drawer: photos (start/end, click to enlarge), **Edit car**, **Edit km**,
  **Cancel**; every dialog states the audit consequence (“this correction is recorded”);
- a trip still `OPEN` shows “waiting for the return reading” and how long;
- the list is the full record; Telegram only carries the two D1 cards (start
  complete, start stalled) — every open/close/correction is in the **daily digest**
  built in P7, so the UI never depends on the chat history.

### P7 — Reporting & nudges ✅ (stall card + digest + usage + the 12 h return nudge)

This phase only **wires** the notifications; their rules, text, timings and recipients
are all in §11:

- `ferry-reminders.service.ts` — `ferryStallGuard()` (every 5 min, with the 24 h
  auto-cancel) per §11.2, and `ferryDailyDigest()` (17:40) per §11.3.
- `GET /api/cars/usage` and the dashboard tiles: distance = assignment km **+** ferry km,
  aggregated per vehicle per month (`ferry_trips` where `status = CLOSED`), using the
  union helper of R26 so neither source is counted twice.
- the `GET /api/cars/usage.csv` export gains a `source` column (`assignment` | `ferry`).
- the existing “kilo missing” nudge (`odoNudgeAt`) keeps its 12 h twin for ferry
  returns — that is a **driver** nudge and is not one of §11's Administration cards.
  **Built:** `nudgeReturnLeg()` rides the same 5-minute tick, finds `OPEN` trips whose
  departure reading landed and whose return never did (`startedAt` ≥ 12 h ago,
  `returnNudgeAt` still null), sends the driver one Burmese reminder naming the car and
  the hours, and writes `returnNudgeAt` **only** when the send left — the same
  retry-safe rule as `driverNudgeAt`. No quiet-hour gate: it is the driver's own trip.

### P8 — Tests
- unit: not-driver refused · occupied car refused · second OPEN refused ·
  **driver with an active `CarAssignment` refused** · **photo missing on either leg
  refused (a number alone never closes a trip)** ·
  end < start refused · km below last reading refused · correction keeps photos ·
  cancel excludes from usage · a half-capture resumes from the trip row after a
  restart;
- e2e on `:8030` with two driver bindings: full morning round, evening round,
  wrong-car correction by `sysadmin`, and a `/cancel` mid-capture;
- notifications, one line per §11 rule: completed start → one card; stalled start →
  one card at 15 min of quiet (photo-without-number included, and the card says so);
  `/ferry` alone → nothing; a restart mid-flow → nothing extra; a 03:00 pick → held
  until 07:00; a 24 h unfinished start → CANCELLED once and the driver can `/ferry`
  again; a failed send leaves `driverNudgeAt` NULL and retries; the digest arrives
  once at 17:40 and creates no bell rows.


### P9 — Docs & deploy
`docs/DEPLOYMENT.md`: one paragraph under “Fleet” + the new permission.
Then `bash scripts/server/deploy-testing.sh` → verify → `deploy-prod.sh`.

---

## 5. Bot copy (Burmese, copy-paste ready)

| Situation | Text |
|---|---|
| not a driver | `⛔ /ferry ကို ယာဉ်မောင်း အကောင့်သာ အသုံးပြုနိုင်သည်` |
| pick a car | `🚐 ကား ရွေးပါ` |
| no car free | `🚫 ယခု အားနေသော ကား မရှိပါ — Administration ကို အကြောင်းကြားပါ` |
| start photo | `📷 မထွက်ခွာမီ odometer ဓာတ်ပုံကို ပို့ပါ` |
| return photo | `🏁 ရုံးပြန်ရောက် — odometer ဓာတ်ပုံကို ပို့ပါ` |
| number | `🔢 ဂဏန်းကို ရိုက်ထည့်ပါ (ဥပမာ: 45210) · /cancel ဖြင့် ပယ်ဖျက်` |
| saved | `✅ မှတ်တမ်းတင်ပြီး — {car} · {km} km` |
| corrected | `✏️ Administration က ကားကို {old} → {new} ပြင်လိုက်သည်` |
| admin: start done | `🚐 Ferry started — {car} · {km} km · {driver} · {time} · photo attached` |
| admin: start stalled | `⏳ Ferry start not finished — {car} · {driver} picked {time}, no kilo/photo yet` |
| busy driver (assignment) | `⛔ သင့်တွင် မပြီးသေးသော ကားခရီး ရှိနေသည် — အဲဒါကို အရင် ပြီးအောင်လုပ်ပါ` |
| open trip exists | `🚐 CAR-{no} ဖြင့် ထွက်ခွာနေဆဲ — ပြန်ရောက် odometer ပြီးမှ ခရီးအသစ် စနိုင်သည် (/cancel ဖြင့် ပယ်ဖျက်)` |

---

## 6. Acceptance criteria (what “done” means at the end)

1. A bound driver types `/ferry`, picks a free car, sends a dashboard photo and a
   number → one `OPEN` row, photo on disk, audit entry, no admin action needed.
2. The same driver later types `/ferry` → the return leg closes the trip;
   the trip shows distance = end − start.
3. A car that is out (assignment or another driver’s ferry) never appears in the
   picker; trying it by crafted callback returns a refusal, not a 500. The same
   goes for a driver who already holds an assignment or an open trip (§7 D4), and a
   leg with a number but no photo never records (§7 D2).
4. Administration fixes a wrong car in the UI inside the 30-day window (§7 D5) →
   both cars’ `currentMileage` is right, photos travel with the trip, `audit_logs`
   shows old → new, the driver is notified.
5. Monthly usage for a car = assignments + ferry trips (spot-checked by hand).
6. Killing the backend between the photo and the number loses nothing: the next
   message completes the capture.
7. The §11 rules hold end to end: one card per completed start, one per stalled
   start (photo-without-number included), nothing outside 07:00–19:00, an unfinished
   start auto-cancelled at 24 h, and the daily digest still arriving.


---

## 7. Decisions — the single source of truth for the rules

These six rows are the whole rulebook. Every phase implements them and points back
here; if a rule needs to change, it changes in this table only.

| # | Question | **Rule** | Enforced in |
|---|---|---|---|
| **D1** | Telegram card to Administration when a ferry starts? | **Yes, at most twice per trip:** one when the start completes, one if the start stalls. Nothing for `/ferry` or a bare pick; a daily digest still arrives. | **§11** (the whole notification spec) |
| **D2** | Photo on both legs mandatory? | **Yes, no exception.** A leg records only when its dashboard photo **and** its number are both on the trip; a number alone is not evidence. Text-only entry is refused by the API, not merely hidden in the bot flow. | P2 refuses, P3/P4 flow, P8 test |
| **D3** | Ferry outside office hours / at night? | **Allowed — no time gate.** A trip may start or close at any hour and the card shows the duration. Only the *cards* keep 07:00–19:00 (§11.4); the trip itself never waits. | P4 |
| **D4** | Two cars out with the same driver? | **Never.** One OPEN ferry trip per driver, and a driver holding an active `CarAssignment` (or a car that is already out) cannot start one. A partial unique index makes it a database rule; both pickers hide what is taken. | §3 bullets, P2 guard, P0 index |
| **D5** | Who is told about a correction, and how far back? | **The driver only, and only within 30 days**, always with a note: wrong car moves the photos/km and recomputes both cars, wrong kilo recomputes, a trip that never happened is **cancelled, never deleted**. Nothing is broadcast (a ferry trip has no requester to tell); `audit_logs` keeps old → new. | P5 |
| **D6** | Printable daily ferry sheet (paper/Excel parity)? | **Not in v1** — the Fleet table plus the CSV export cover it. | P6, §9 |

Nothing in this plan depends on an unanswered question: an implementer can start at
P0 and only come back for a *new* requirement. Notifications have their own single
section (§11) because they carry text, timings and delivery; D1 is its index entry.

---

## 8. Progress log (append one line per phase — never edit history)

Format: `YYYY-MM-DD · Phase · status · commit · note`

```
2026-12-01 · P0 · ✅ · dc1e1d8 · ferry_trips + partial index migrated on :8030; ferry.manage seeded for ADMINISTRATION
2026-12-01 · P1 · ✅ · 8a7d1d6 · odometer-capture.service.ts extracted, captureOdometer delegates; tsc --noEmit clean; 539 assertions + 9 odometer suites pass
2026-12-01 · P2 · ✅ · cc6fee5 · ferry service + 5 ferry.manage routes on :8030; 11/11 service checks, HTTP corrections/cancel/photo verified; storePhoto() split out of the engine
2026-12-01 · P3 · ✅ · b44a3ab · /ferry start flow on :8030 (picker, photo/number in either order, one card, /cancel); ON_LEAVE/INACTIVE and off-road correction targets now refused
2026-12-01 · P4 · ✅ · state-aware /ferry · return leg closes the trip (9/9 on :8030), a restart resumes from the row, the 12 h card carries ✖️, `sendRaw()` returns success (R25)
2026-12-01 · P5 · ✅ · corrections · a wrong car needs a free window, a wrong kilo obeys the monotonic rule, cancel and correct stop at 30 days, both cars re-derived (7/7 on :8030); the ferry bot flow now has a regression test under `npm test`
2026-12-01 · P6 · ✅ · fleet ferry tab · FerryTripsPanel + /fleet?tab=ferry; CSV export route on :8030 (`text/csv`, BOM, CRLF, filename by range), list 200 / 401 without the token, one probe row exported and deleted again; `tsc -b --force` clean
2026-12-01 · tests · ✅ · test/run-all.js · `npm test` runs every suite even after a red one and exits 1 listing the failures (proved with a throwaway red suite: 1 / 2 suites passed, `✗ zz-probe-fail`, exit 1)
2026-12-01 · P5 tests · ✅ · ferry-corrections.test.ts · the window-overlap, monotonic-km, 30-day and both-cars-re-derived rules run under `npm test` against the real `FerryService` (20 checks) instead of the throwaway probe
2026-12-01 · P6 · ✅ · ferry drawer polish · browsing `/fleet?tab=ferry` on :8030 found two defects and fixed them: Escape in a correction dialog also closed the drawer (the drawer now steps aside while the dialog is open) and a photo whose file was gone stayed on “loading…” forever (now “photo unavailable”)
2026-12-01 · P7 · ⏳ · ferry-reminders.service.ts · §11.2 stall guard (15 min of quiet, 07:00–19:00 card, `adminStallAt` claim + rollback, `driverNudgeAt` only after a successful send), the 24 h auto-cancel, and the §11.3 17:40 digest; `GET /api/cars/usage` adds ferry km to each vehicle and `usage.csv` gains a `Source` column. Not built: the 12 h return nudge (needs a column)
2026-12-01 · P7 · ✅ · ferry-reminders.service.ts · probe 31/31 inside `ams-test-backend-1` on `:8030` (real service + real testing DB): one card per stalled start, a second tick silent, a 03:00 Yangon stall held until the next in-hours tick, the driver reminder only after a successful send, a 25 h pick auto-cancelled once + audited, digest with all six sections and silent on an empty day, usage = assignment + ferry km with `Source` in the CSV. Two fixes from that probe: the stall card now stamps the photo time from `lastActivityAt` (not the pick), and a cancelled trip is no longer listed under ✏️ Corrected as well as ✖️ Cancelled. Still open: the 12 h return nudge (needs a `returnNudgeAt` column)
2026-12-01 · P7 · ✅ · 12 h return nudge · `returnNudgeAt` column + migration `20261201150000_ferry_return_nudge` (applied on `:8030`); `nudgeReturnLeg()` rides the 5-min tick and no longer sits behind the "nothing stalled" early return; probe 16/16 on `:8030` (one nudge at 13 h, second tick silent, marker only after a send that left, no quiet-hours gate)
2026-12-01 · P6 · ✅ · sidebar + two-run day · a **⛴ Ferry Trips** entry next to Fleet (`ferry.manage`), with the fleet row's active state stepping aside on `?tab=ferry`; the table labels a multi-run day `run 1/2`; proven on `:8030` that the morning run's car and driver are freed for an evening run with a different driver and car, and both count in usage and the digest
2026-12-01 · P5 · ✅ · mileage on a moved run · `recomputeMileage()` no longer zeroes a car whose only reading was the run a sysadmin corrected onto another car — it keeps the last number the car showed (and the cancel path follows the same rule); `ferry-corrections.test.ts` asserts the kept 1042 instead of 0, and the e2e asserts the old car keeps the 88,328 it showed (never 0, never backwards)
2026-12-01 · P8 · ✅ · verify-ferry-e2e.js · the two-driver scripted e2e on `:8030` (33/33 then, trimmed to 29 checks the same day after a fresh-eyes pass — still green twice): morning round, evening round with a different driver and car, sysadmin wrong-car correction, mid-capture `/cancel`; fixtures (chats, statuses, mileage, photos, rows) restored so the script is re-runnable
2026-12-01 · P9 · ✅ · deploy · `4bb5e30` deployed to BOTH stacks (prod `/build.txt` = `4bb5e30`, testing stamp `4bb5e30`); migration `20261201150000_ferry_return_nudge` applied on both databases; prod health `db: up` / `uploads: ok`, ferry routes 401 without a token; `docs/DEPLOYMENT.md` gained §3c (ferry ops) and a decision-log entry
```

Example of a finished line:

```
2026-12-01 · P0 · ✅ · a1b2c3d · ferry_trips migrated on :8030; permissions seeded
```

---

## 9. Definition of Done (whole feature)

- [ ] all ten tracker rows ✅ and the header line reads `10 / 10 (100 %)`
- [ ] `npm test` green, e2e script recorded in §8
- [ ] no new console/backend errors on `:8030` during the e2e run
- [ ] deployed to `:80` with `/build.txt` equal to the merged commit
- [ ] one real driver has used it end-to-end (morning + evening) in production

---

## 10. Review pass — 2026-11-30

Read end-to-end against the code it touches (`telegram.service.ts` `handleUpdate`,
`cars.service.ts` `captureOdometer`, `cars.controller.ts`, `compose.yaml`,
`backup-uploads.sh`, `deploy-*.sh`). What changed in this pass:

| # | Finding | Fix applied |
|---|---|---|
| **R1** | Only the *vehicle* was guarded; a driver holding an active `CarAssignment` could still open a ferry and be booked twice | driver-level rule added to §3 and to the P2 guard list |
| **R2** | `/ferry` typed while an assignment odometer capture is armed: `handleOdoText()` deletes the in-memory arm for any other slash command and returns false, so the command runs but the driver is never told his odometer capture was let go (the DB row survives, so a later bare number still finds it — but a *photo* sent in that window can be misfiled, R14) | explicit conflict message + check added to P3 |
| **R3** | `finish` would be refused if the car's status changed while the driver was out (e.g. set to `UNDER_MAINTENANCE`) | P2 states the return leg always closes, independent of current `Vehicle.status` |
| **R4** | Times/thresholds assumed server time, but the host clock is UTC and users are Asia/Yangon | P4 requires the `yangon*` helpers (the same ones the car cards use) |
| **R5** | `odometerReconciledAt` was in the model but no phase ever wrote or read it (dead column) | removed from the model; `currentMileage` is recomputed on the fly in P5 |
| **R6** | Storage/backup story was implicit — it matters, because losing the volume is exactly what happened on 2026-11-30 | §1 now states that `backup-uploads.sh` covers ferry photos and that the boot guard reports `ephemeral` / `empty-but-expected` |
| **R7** | §7 asked questions the owner has now answered; an implementer would have had to chase them | §7 rewritten as decisions D1–D6 with the phase each one changes |
| **R8** | P0 granted `ferry.use` only to Administration while every route guards on it — drivers would have been refused even though P3's check is the *binding* | **superseded by R30**: the code has no `DRIVER` role and drivers have no user row, so the fix was to remove `ferry.use` and keep the driver surface in the bot |
| **R9** | The >12 h card offered `[⏰ ]` — a button with no label and no handler | removed; the P7 nudge covers reminding |
| **R10** | The open-trip nudge used an unspecified “N hours” while the card used 12 h | both now say 12 h |
| **R11** | The two guards this plan leans on (D2 photo on both legs, D4 driver not double-booked) had no test and no acceptance line | added to P8 and to §6.3 |
| **R12** | `startOdoKm Int` (non-null) plus “the row is written only when the photo arrives” left nowhere to keep a capture that is half finished — the state P3 promises to survive a restart | `startOdoKm` is nullable and the row opens at the pick, so the `pending*` columns were dropped entirely |
| **R13** | “One OPEN trip per driver” was a service check only; two devices tapping `/ferry` at once can both pass it | partial unique index in the P0 migration |

Superseded the same day by §11 (D1 revision): the “no per-start Telegram card” line
below now holds only for `/ferry` and the bare pick.

Left as-is on purpose: no approval step (a ferry trip
is not a request), no paper sheet (§7 D6), the 30-day correction window (§7 D5), photo folder
`UPLOAD_PATH/ferry` (outside the odometer janitor's `odometer/pending` sweep).

---

## 11. Notifications — the single source of truth

Everything Telegram/notification-related for ferry trips is written here once. §4 (P3,
P7) only says *when* an event happens and points back here; §7 D1 is a one-line
pointer; the digest is §11.3.

Recipients are always `permissions.usersWithPermissions(['ferry.manage'])`.

| Message | Delivery | Bell row? |
|---|---|---|
| start card (D1) | `notifications.notifyMany` → in-app row + Telegram mirror per bound chat | yes, one per holder |
| stall card (D1) | the same | yes |
| daily digest (§11.3) | `telegram.sendRaw` per admin chat | **no** — a summary must not fill the bell |
| correction / cancel (D5) | the **driver** only: chat message + `audit_logs`; the digest lists it | no |

`notifyMany()` writes the rows and then mirrors with a per-user `.catch()`, so it
rejects only when the **rows** could not be written — §11.2's claim/rollback depends on
that. A holder without a bound chat gets the bell and no Telegram; a digest holder
without one gets nothing. That is how `notifyAdminsOfJoin()` and `dayEndDigest()` have
always behaved, not a ferry quirk.

### 11.1 The triggers (D1)

| Trigger | Telegram to Administration | Driver |
|---|---|---|
| `/ferry` typed, nothing picked | **nothing** | the car list |
| Car picked, photo and/or number still missing | **nothing at first**; after **15 min of quiet** (from the last photo/number/pick) one card `⏳ Ferry start not finished — …`, on 07:00–19:00 only, once per trip. **A photo without its number is exactly this case** — the card says `photo received, kilo missing` (§11.2) | one reminder, once (`driverNudgeAt`), skipped if the driver messaged in the last 2 min |
| Car picked + photo + number (start complete) | **one card** `🚐 Ferry started — car · km · driver · time · photo` (once, `adminStartAt`) | `✅ မှတ်တမ်းတင်ပြီး` |
| Return leg closed | **no extra card** — the 17:40 digest (§11.3) lists it | `✅` |
| Return reading still missing 12 h after a completed start | **nothing** | one nudge (`returnNudgeAt`), once per trip, no quiet-hours gate |
| Correction / cancel | **no card** — digest + audit (D5) | notified (D5) |

Rules behind that table:

- **a completed start is the trigger** — the card leaves when both the photo and the
  number are on the row (`adminStartAt` set once, conditionally); `/ferry` alone and a
  bare pick send nothing;
- **a stalled start is the second trigger**, one card per trip, defined exactly in
  §11.2;
- **the return leg sends no card** — the digest (§11.3) is the record;
- **corrections and cancels send no card** — the driver is told (D5), Administration
  reads it in the digest.

### 11.2 Stall alert — the exact rules

One cron, `ferryStallGuard()`, `'0 */5 * * * *'` (the same cadence as the other
5-minute sweeps). A trip is **stalled** when all of these hold:

| Condition | Why |
|---|---|
| `status = 'OPEN'` and `startOdoKm IS NULL` | the start never completed — this is the only thing the alert is about. A photo with no number **is** this state, so yes: that case is caught |
| `now - lastActivityAt >= 15 min` | the clock restarts on the pick, on the photo and on the number, so a driver mid-capture is never alarmed (R20) |
| `now - startedAt < 24 h` | an old pick is history, not a thing to act on — the digest carries it |
| `adminStallAt IS NULL` | one card per trip |
| `yangonNow().getUTCHours()` in 07…18 | quiet hours: a 03:00 pick is **held**, not sent at 03:15; the first tick after 07:00 sends it if the trip is still stalled. Yangon is a fixed +06:30 with no DST, so the check is a plain hour range |

Three behaviours that make it safe to run every 5 minutes:

1. **The Administration card — claim, then send, roll the claim back only if the rows
   were not created.** The claim has to exist *before* the send (that is what makes it
   at-most-once), so the failure path has to undo it:

   ```ts
   const claimed = await prisma.ferryTrip.updateMany({
     where: { id: t.id, adminStallAt: null, startOdoKm: null, status: 'OPEN' },
     data: { adminStallAt: now },          // claim: no second tick can send
   });
   if (claimed.count === 0) continue;      // already told, or it completed meanwhile
   await this.notifications
     .notifyMany(adminIds, {
       type: 'FERRY_START_STALLED', title, body, link: '/fleet?tab=ferry',
     })
     .catch(async () => {
       // the bell rows are the durable part; if they were not written, the claim
       // must not swallow every later tick — release it and try again
       await prisma.ferryTrip
         .update({ where: { id: t.id }, data: { adminStallAt: null } })
         .catch(() => undefined);
     });
   ```

   `notifyMany()` creates the `Notification` rows and then mirrors to Telegram with
   its own `.catch()` per user, so it rejects **only** when the rows could not be
   written. That is exactly why the rollback hangs off it: a Telegram outage must
   **not** release the claim (the bell is already there, and re-firing every 5 minutes
   would pile up rows), while a database failure must.
2. **The driver reminder — `driverNudgeAt` is written only after the message actually
   left.** A skipped or failed reminder must leave the column `NULL`; otherwise one
   quiet tick would silence that driver for the rest of the trip (R24):

   ```ts
   if (t.driverNudgeAt) continue;                    // already reminded
   if (await this.recentInbound(chatId, 2 * 60_000)) continue;   // skip, write NOTHING
   const ok = await this.telegram.sendRaw(chatId, reminderText); // ← returns boolean (§12.2)
   if (ok) {
     await prisma.ferryTrip
       .update({ where: { id: t.id }, data: { driverNudgeAt: new Date() } })
       .catch(() => undefined);
   }                                                 // failure: stays NULL → next tick retries
   ```

   **`sendRaw()` could not be used as-is for this** — P4 landed the fix, it now
   returns `Boolean(sent?.message_id)`; before that it was
   `async sendRaw(chatId, text, extra)` → `await this.call(...)` → returns `undefined`,
   and `call()` swallows every Telegram error and returns `null` (`telegram.service.ts:208-2426`).
   P4 therefore has to change it to `return sent` (the `message_id` object) or return
   `Boolean(sent?.message_id)` — a one-line change, listed in §12.2 as R25. Without it
   every send “succeeds” and `driverNudgeAt` is set even when Telegram rejected the
   message; with it, the column means what its name says.

   The 2-minute skip is **not** consumed: it is a `continue` before any write, so the
   08:20 tick still reminds a driver who went quiet at 08:14. There is no quiet-hour
   gate on this one — it is the driver's own trip and he is demonstrably awake (he
   picked the car); only the Administration card is held until 07:00. When the bot is
   disabled/unconfigured the whole tick returns before the loop, so nothing spins.

   The deliberate trade-off: `driverNudgeAt` is set *after* the send, so a crash in
   the milliseconds between the two can repeat one reminder on the next tick. A rare
   duplicate is the right side to err on — the opposite ordering buys “never twice” at
   the price of “never again”, which is the bug this rule exists to prevent.
3. **Two cards, two problems.** `startOdoPhoto IS NULL` →
   `⏳ Ferry start not finished — CAR-1234 · picked 08:12, no kilo/photo yet`;
   `startOdoPhoto IS NOT NULL` →
   `⏳ Ferry start not finished — CAR-1234 · photo received at 08:14, kilo missing`.

#### 11.2.1 Scenarios (all times Yangon)

| # | What the driver did | What Administration gets |
|---|---|---|
| 1 | pick 08:00, nothing else | one card at the 08:15 tick: *no kilo/photo yet* |
| 2 | pick 08:00, photo 08:02, no number | one card at the 08:17 tick: *photo received, kilo missing* |
| 3 | pick 08:00, photo 08:14, number 08:16 | **no stall card** — `lastActivityAt` moved twice; the completion card (D1) is the only message |
| 4 | pick 03:00, nothing else | **nothing at 03:15** (quiet hours); one card at the first 07:00 tick if still stalled |
| 5 | pick 08:00, nothing; driver goes home | one card at 08:15; the same cron **auto-cancels** the trip at 08:00 the next day (audit + digest), freeing the driver's one-OPEN slot |
| 6 | pick 08:00, photo only, driver sends `/ferry` at 09:00 | no new card (already told once); `/ferry` resumes the **start** and asks for the number (R21) — the trip is not closed with a missing departure reading |

The alert never blocks anything: the driver can finish the start at any point before
the 24 h auto-cancel, and Administration can correct or cancel at any time (P5).

---

### 11.3 Daily digest

The reference implementation is `TripRemindersService.dayEndDigest()`
(`backend/src/cars/trip-reminders.service.ts:933`). Copy its shape, not just its idea:
a fixed cron, one plain-text message, silent when there is nothing to say.

#### 11.3.1 When

```ts
/** 17:40 Yangon — ten minutes after the car day-end digest, so the two
 *  Administration cards do not land in the same second. */
@Cron('0 40 17 * * *')
async ferryDailyDigest() { … }
```

- **17:40, every day, Yangon time.** The compose file pins `TZ: Asia/Yangon`
  (`compose.yaml:47`), so a bare cron string is Yangon time in the container — the
  same assumption `@Cron('0 30 17 * * *')` and `@Cron('0 0 17 * * *')` already make.
  Building the instant inside the method still uses the `yangon*` helpers, never
  `toLocaleString()`, because CI and a developer laptop are not Yangon (that is the
  bug documented at the top of `util/yangon-time.ts`).
- 17:40 and not 17:30: Administration reads one card at a time; a ferry line inside
  the car digest would also make `dayEndDigest()` fail its “nothing to report” early
  return.
- **No catch-up and no backfill.** `@Cron` fires once; a restart at 17:41 simply
  skips that day (the D1 cards already covered the individual events). Do not add a
  “have I sent today's digest?” column — the digest is a convenience, not a record.
- Weekend and holidays: it runs. A ferry trip on a Saturday is still a trip.

#### 11.3.2 Who

```ts
const adminIds = await this.permissions.usersWithPermissions(['ferry.manage']);
const admins = await this.prisma.user.findMany({
  where: { id: { in: adminIds }, telegramChatId: { not: null } },
  select: { telegramChatId: true },
});
for (const a of admins) {
  if (a.telegramChatId) await this.telegram.sendRaw(a.telegramChatId, text).catch(() => undefined);
}
```

- **Recipients**: the same RBAC set the D1 cards use (`ferry.manage` holders), but
  filtered to those with a **linked Telegram chat** — exactly `dayEndDigest()`'s
  filter. An admin without a chat gets no digest (and no bell, because a digest
  creates no `Notification` row).
- **`sendRaw`, not `notifyMany`**: a daily summary must not leave 30 unread bell rows
  a month per admin. The D1 cards are action items and *do* use `notifyMany`; this is
  the deliberate difference (§7 D1).
- **A send failure for one chat never stops the loop** (`.catch(() => undefined)`),
  and the run ends with one log line:
  `ferry digest sent to N admin(s): X started, Y returned, Z open, C corrected, K cancelled`.
- Escaping: every value interpolated into the message goes through `escapeHtml()`
  (plate, driver name, note) — Telegram HTML mode is on and a `&` in a name breaks
  the card (the same rule `dayEndDigest()` follows).

#### 11.3.3 What — the sections and their data

The window is the **Yangon calendar day** `[00:00, now]` built with
`yangonNow()` + `YANGON_OFFSET_MS` (the shiftHandover arithmetic), so a trip started
at 00:10 and one started at 17:35 both belong to the same digest.

| Section (only when non-empty) | Rows | Source |
|---|---|---|
| `🚀 Started (n)` | `08:12 — CAR-1234 · Aung Aung · 45,210 km` (+ `· out 3 h 20 m` while open) | `FerryTrip` with `startedAt` in the window and `startOdoKm ≠ null` |
| `🏁 Returned (n)` | `09:05 — CAR-1234 · 45,232 km · 22 km · 53 m` | `CLOSED` with `endedAt` in the window: distance = `endOdoKm − startOdoKm`, duration = `endedAt − startedAt` |
| `⏳ Still open (n)` | two kinds, both named: `photo sent 08:14, kilo missing` and `out since 08:12 (3 h 20 m)`; carried over from earlier days with `· 1 d late` | `OPEN` rows of any day — an unclosed ferry is an open item until somebody closes it (the rule `dayEndDigest()` uses for held rides) |
| `✏️ Corrected (n)` | `CAR-1234 · 45,210 → 45,205 km · by sysadmin` (+ `· car fixed to CAR-5678`) | `correctedAt` in the window (D5: the driver was told, Administration was not) |
| `✖️ Cancelled (n)` | `CAR-1234 · Aung Aung · 08:12` (+ `· auto: start never completed` for the 24 h sweep of §11.2) | `CANCELLED` with `updatedAt` in the window |
| `📊 Total (n trips · km · busiest)` | `5 trips · 138 km · CAR-1234 (3 trips)` | sum of the CLOSED distances + the count |

Rules that keep it readable and honest:

- **One line per trip, capped at 10 per section**, then `• …and N more`
  (`shiftHandoverDigest()`'s cap) — a 40-trip day must not become a wall of text.
- **Silent when empty**: `started === 0 && returned === 0 && open-carried-over === 0 &&
  corrected === 0 && cancelled === 0` → `return` before building the text, and log
  `ferry digest: nothing to report — skipped`. This is the same early return as
  `dayEndDigest()`.
- **The digest repeats no action**: it deliberately does not re-ask for the missing
  kilo — the stall card (§11.2) already fired, once. The line is there so an
  Administration that missed the card can see the item.
- **Distances only from CLOSED trips**; an open trip shows `—` for km. Charter (ferry)
  km must never be counted twice with assignment km — the usage report (P7) sums
  ferry `CLOSED` + assignment, and the digest shows the same number.

#### 11.3.4 The message

```
🚐 <b>Ferry digest — 30/11 17:40</b>

<b>🚀 Started (2)</b>
• 08:12 — CAR-1234 · Aung Aung · 45,210 km
• 13:40 — CAR-9988 · Kyaw Kyaw · 12,880 km · out 4 h 0 m

<b>🏁 Returned (1)</b>
• 09:05 — CAR-1234 · 45,232 km · 22 km · 53 m

<b>⏳ Still open (1)</b>
• CAR-9988 — Kyaw Kyaw · out since 13:40 (4 h 0 m)

<b>✏️ Corrected (1)</b>
• CAR-1234 · 45,210 → 45,205 km · by sysadmin

<b>📊 3 trips today · 22 km · CAR-1234 (1)</b>

<i>မော်တာကားစာရင်း (ferry) အတွက် ဒီစာမှာ နေ့စဉ် အနှစ်ချုပ် ပို့ပါသည် — အသေးစိတ်ကို Fleet → Ferry trips မှာ ကြည့်ပါ။</i>
```

The header uses `yangonShort(now)` (`30/11 17:40`), every clock time `yangonClock()`,
and the footer is the one Burmese line — the same mix the two existing digests use
(English body, Burmese closing note).

#### 11.3.5 What it must not do

- **No `adminStartAt`/`adminStallAt` writes** — the digest is read-only and must never
  suppress a stall card by "already telling" somebody (they are different channels:
  card = act now, digest = end-of-day record).
- **No per-trip notification rows**, no audit entry per message (only the one summary
  log line). The audit chain records the trips themselves, not the summaries about
  them.
- **No dependency on the Telegram poll loop being healthy** — it calls `sendRaw` with
  its own `.catch()`; a failing Telegram leaves the API unaffected, like every other
  cron here.

---

### 11.4 Rules that apply to all of it

- **quiet hours 07:00–19:00 Yangon** apply to the two cards only; the digest has its
  fixed 17:40 slot, and the digest's own content is the end-of-day record.
- **One message per trip per kind.** `adminStartAt`, `adminStallAt`, `driverNudgeAt` are
  the markers, and each is written only after its message went out (§11.2).
- **`escapeHtml()` on every interpolated value** — plate, driver name, note. It is a
  private helper already duplicated in three services; copy it once more, do not
  refactor (`telegram.service.ts:2635`).
- **No backfill.** A restart at 17:41 skips that day's digest; the cards already
  covered the events, and nothing re-sends on boot.
- **A card never blocks a trip.** The driver can finish at any point until the 24 h
  auto-cancel, and Administration can correct or cancel at any time (P5).

## 12. Implementation map (verified against the code, 2026-11-30)

Every row below was read in the working tree, so an implementer can start at P0 without
another survey. Line numbers are where the hook lives today; they move.

**Read this as that day's map.** P0–P7 have since shipped every row below; the only
touch-points still open are the P8 tests and the P9 deploy. Where a row says “today”
it describes the 2026-11-30 code, not the current checkout — §2 is the status that
counts.

### 12.1 New files

| File | What |
|---|---|
| `backend/prisma/migrations/<ts>_ferry_trips/migration.sql` | the table + enum + the partial unique index from P0 (Prisma cannot express a partial index, so it is appended by hand) |
| `backend/src/cars/odometer-capture.service.ts` | P1: the generic capture (photo sniff/strip/`0o600`, monotonic checks, `currentMileage`, audit) extracted from `cars.service.ts` `captureOdometer()`; the assignment path delegates, signature unchanged |
| `backend/src/cars/ferry-files.ts` | mirror of `odometer-files.ts`: `FERRY_DIR = 'ferry'`, `ferryPath()`, uuid-ext regex, 24 h TTL — one place for the folder and the lifetime, like the odometer one |
| `backend/src/cars/ferry.service.ts` | start / start-patch / end / cancel / list / correct / photos; every guard in §3 |
| `backend/src/cars/ferry.controller.ts` | the P2 routes, `@RequirePermissions` like `cars.controller.ts` |
| `backend/src/cars/ferry-telegram.service.ts` | `/ferry`, the picker, the capture, the two D1 cards (it needs `TelegramService`, `FerryService`, `PermissionsService`, `NotificationsService`) |
| `backend/src/cars/ferry-reminders.service.ts` | `ferryStallGuard()` (5 min) **and** `ferryDailyDigest()` (17:40) — a separate file on purpose: `trip-reminders.service.ts` is already ~1500 lines. Both are modelled on the crons already in it (§11.2, §11.3) |
| `frontend/src/components/FerryTripsPanel.tsx` | the P6 tab (table, filters, drawer, correction dialogs) |

### 12.2 Files to touch

| File | Touch point (today) | Change |
|---|---|---|
| `backend/prisma/schema.prisma` | `enum NotificationType` (line 312) | add `FERRY_STARTED`, `FERRY_START_STALLED` — without them the two D1 cards cannot be stored |
| same | `model Driver` (1357), `model Vehicle` | **back-relations** `ferryTrips FerryTrip[]` on both — a one-sided `@relation` fails `prisma validate` (R15) |
| `backend/src/auth/permissions.ts` | the `PERMISSIONS` catalog | add `FERRY_MANAGE: 'ferry.manage'` **only** — there is no `DRIVER` role and drivers have no user account, so a `ferry.use` code would have nobody to belong to (R30) |
| `backend/src/auth/permissions-seed.ts` | `DEFAULT_GRANTS` (line 9) | `ADMINISTRATION: [… 'ferry.manage']`; the roles here are ADMINISTRATION / EMPLOYEE / DEPARTMENT_HEAD / MANAGEMENT / MAINTENANCE_COORDINATOR / PURCHASING / FINANCE / SYSTEM_ADMIN |
| `backend/src/telegram/telegram.service.ts` | photo routing (356-390) | **the highest-risk edit.** Today a photo is consumed by (a) `pendingOdo` if armed, then (b) `resumeOdometerCapture()` (line 379), which *guesses* an assignment stage from any Ready/Back tap in the last 24 h. A ferry photo would be filed as that assignment's odometer evidence. Ferry routing must sit between the two: `pendingOdo` (an explicit arm) → **ferry capture (armed in memory, else a DB row with a missing leg)** → `resumeOdometerCapture` (R14) |
| same | text routing (394-400) | a bare number with a ferry capture pending must go to the ferry first; today `bareNumber` always enters `handleOdoText()` |
| same | `sendRaw()` (line 2423) | **done in P4** — it returned `undefined` and `call()` swallowed failures, so “the message went out” was unknowable and `driverNudgeAt` would have been set on a failed send (R25); it now returns `Boolean(sent?.message_id)` |
| same | `odoRef` declaration (line 135) | add `ferryRef` (start/end/photo) next to it, same shape |
| `backend/src/cars/telegram-car-actions.service.ts` | `handleCommand()` (line 68) | there is exactly **one** `telegram.commands` hook (wired in `wire()` at line 37); `/ferry` is matched here, before the `command !== '/assign'` fallback. `sendHelpCard()` lists the commands — it is the only discovery path (no `setMyCommands` anywhere), so `/ferry` must appear there (R16) |
| `backend/src/cars/cars.module.ts` | constructor, next to `this.telegram.odoRef = …` (line 50) | wire `this.telegram.ferryRef` / `ferryPhotoRef` to the new services |
| `backend/src/cars/trip-reminders.service.ts` | janitor, line 1463 | it reclaims `odometer/pending` and `odometer` only. Add `ferry/` to the same sweep (names no row references, older than the TTL) or a cancelled pick's photo leaks on the volume forever (R19) |
| `frontend/src/components/NotificationBell.tsx` | `TYPE_META` (line 19) | icons for the two new types, else the bell shows a blank chip |
| `frontend/src/pages/RbacMatrix.tsx` | `PERMISSION_LABELS` | label for `ferry.manage` |
| `backend/src/fleet/fleet.service.ts` | vehicle status derivation (477-527) | it computes the *displayed* status from bookings/windows instead of trusting `Vehicle.status`, so a car out on a ferry must read `IN_USE` there too or the fleet table lies (R28) |
| `backend/src/cars/telegram-car-actions.service.ts` | `busyDriverIds` (782) and the car picker it feeds | a driver with an OPEN ferry is busy: add the ferry ids, or Administration books him while he is out (R27). The assignment-side vehicle picker needs the same exclusion |
| `backend/Dockerfile` | line 30 | `prisma migrate deploy` runs on every container start — the migration ships with the code (P0) |
| `frontend/src/pages/Fleet.tsx` | the existing fleet tabs | mount `<FerryTripsPanel />` behind `ferry.manage` |

### 12.3 Details the code forces (not preferences)

- **Recipient list.** `usersWithPermissions(['ferry.manage'])` returns *user* ids;
  `notifications.notifyMany()` stores the row and then calls `telegram.mirrorToUser()`
  per user. An ADMINISTRATION user with no bound chat therefore gets the bell but no
  Telegram message — that is how every other admin alert behaves, not a ferry bug (R18).
- **Photo bytes.** `u.message.photo` carries only a `file_id`; the bytes come from
  `telegram.fetchPhoto(fileId)` (the same call `handleOdoPhoto` uses). `sniffImageType`
  + `stripPhotoMetadata` + mode `0o600` are the house rules for anything written under
  `UPLOAD_PATH` (`vehicle-photos.service.ts:120` is the reference implementation).
- **Night/timezone.** `telegram-car-actions.service.ts` already imports
  `yangonNow / yangonShort / yangonShortPadded / yangonClock` — use those; the container
  clock is UTC.
- **Cron cadence.** The app runs one scheduler (`app.module.ts:44`); the stall guard is
  `'0 */5 * * * *'` like the other 5-minute sweeps.
- **The capture signature.** `odoRef.capture(assignmentId, { stage, km, photo }, actor)`
  is what `cars.module.ts:50` wires into `cars.captureOdometer(...)`. P1 must keep that
  exact shape so the bot keeps working while the ferry path is added.

### 12.4 Added to this pass

| # | Finding | Fix |
|---|---|---|
| **R14** | Ferry photos would be stolen by the odometer branches: `pendingOdo` consumes any photo, and `resumeOdometerCapture()` grabs any photo when the driver tapped Ready/Back within 24 h (`telegram.service.ts:379`) | explicit routing priority written into 12.2 (odo arm → ferry → resume) |
| **R15** | `FerryTrip.driver`/`vehicle` had no back-relation, so `prisma validate`/`generate` fails before anything runs | back-relations added to the checklist |
| **R16** | `/ferry` had no home: commands all enter one hook (`telegram-car-actions.service.ts` `handleCommand`) and `/help` is the only place a driver can discover a command (no `setMyCommands`) | both named in 12.2 |
| **R17** | The two D1 cards need a `NotificationType` value *and* a bell icon, otherwise the notification is invisible in the UI | enum + `TYPE_META` in the checklist |
| **R18** | `notifyMany` mirrors only to chats that are bound; an admin without Telegram silently receives nothing | stated in 12.3 so nobody debugs it later |
| **R19** | The janitor sweeps `odometer/` and `odometer/pending` only — ferry photos written then abandoned would never be reclaimed | `ferry/` added to the sweep |
| **R20** | The stall clock ran from the pick, so a driver who photographed at 08:14 and typed 08:16 still alarmed at 08:15; and a “24 h give-up window” does **not** stop a 03:00 pick from alarming at 03:15 — the two promises contradicted each other | clock moved to `lastActivityAt`, quiet hours added, both written out in §11.2 |
| **R21** | P4 sent any `OPEN` trip to the return leg — including a trip whose departure kilo never arrived, which would close with no start reading | P4 table now resumes the start first |
| **R22** | An unfinished start was only alerted on, never cleared: the partial unique index would refuse that driver's `/ferry` the next morning | 24 h auto-cancel in the same cron |
| **R23** | “Daily digest” was a name with no time, no recipient list, no sections and no template — two implementers would have built two different messages | §11.3 written against `dayEndDigest()` |
| **R24** | §11.2 said “one reminder per trip (`driverNudgeAt`)” without saying *when* it is written — marking the row before sending, or on the 2-minute skip, silences the driver forever after one quiet tick | §11.2 now writes `driverNudgeAt` only after a successful send, leaves it NULL on skip/failure, and rolls the admin claim back only when the notification rows failed |
| **R25** | `sendRaw()` returns `undefined` and `call()` swallows Telegram errors (`telegram.service.ts:208`), so “after a successful send” was not observable at all | `sendRaw` returns its result; §12.2 lists the one-line change |
| **R26** | `captureOdometer()`'s monotonic check only looks at the last *assignment* reading (`cars.service.ts:1055`), so ferry km is invisible and the next departure may go backwards | one `lastReadingKm(vehicleId)` union helper, used by capture and by P5's recompute |
| **R27** | The driver picker (`telegram-car-actions.service.ts:782-812`) and the assignment-side car picker know nothing about ferry trips → the double booking D4 promised to prevent | both pickers exclude OPEN ferry ids |
| **R28** | `fleet.service.ts:477-527` derives the displayed vehicle status from bookings; a ferry leaves the car showing `AVAILABLE` while it is out | ferry in that derivation, and `Vehicle.status` set to `IN_USE` on start / restored on close like `release()`, guarded by “still no other live holder” |
| **R29** | The plan claimed `VehicleStatus.MAINTENANCE`; the enum is `AVAILABLE / IN_USE / UNDER_MAINTENANCE / OUT_OF_SERVICE` | corrected in P2 and R3 |
| **R30** | `ferry.use` was invented for a “DRIVER role” that does not exist, for drivers with no `User` row (prod: 3 drivers, 0 linked users) — the bot could never have called a permission-guarded route | driver surface = service methods called from the bot (binding is the auth); the API stays `ferry.manage`-only |

---

## 13. Deep end-to-end verification (2026-11-30, second pass)

Read end to end against the working tree, not from memory. Everything below was opened
and checked; the counts are from the production database.

### 13.1 Facts the plan now depends on

| Verified | Where |
|---|---|
| The backend applies migrations itself on every start: `npx prisma migrate deploy && node prisma/seed.js && node dist/main.js` | `backend/Dockerfile:30` |
| The container timezone is `Asia/Yangon`, so a bare `@Cron('0 30 17 * * *')` is 17:30 Yangon | `compose.yaml:47` |
| `VehicleStatus` = `AVAILABLE / IN_USE / UNDER_MAINTENANCE / OUT_OF_SERVICE` | `schema.prisma:872` |
| `DriverStatus` = `AVAILABLE / ON_TRIP / ON_LEAVE / INACTIVE` | `schema.prisma:989` |
| `Driver` has **no** `userId`; production has 3 drivers, 11 users, **0** shared chat bindings | `schema.prisma:1357`, prod SQL |
| `assign()` sets `Vehicle.status = IN_USE` and `Driver.status = ON_TRIP` in one transaction | `cars.service.ts:945-951` |
| `release()` restores `AVAILABLE` only when no other live assignment holds the car | `cars.service.ts:1944-1954` |
| The odometer monotonic check compares against the last **assignment** return only | `cars.service.ts:1055` |
| The odometer photo route checks permission in the service, then `sendFile` + `private, max-age=60` | `cars.controller.ts:193-199` |
| Photo write rule: `sniffImageType` → `stripPhotoMetadata` → `crypto.randomUUID()` → `writeFileSync(..., { mode: 0o600 })` → unlink if the row fails | `fleet/vehicle-photos.service.ts:114-140` |
| `escapeHtml` is a private function duplicated in three services (no shared util) | `telegram.service.ts:2635`, `telegram-car-actions:1848`, `trip-reminders:1497` |
| `audit.log({ userId?, username, action, module, recordId, oldValue?, newValue? })` | `audit/audit.service.ts:25` |
| The bot calls services directly (`odoRef.capture`), never HTTP with a JWT | `cars.module.ts:50` |
| One command hook; `/help` is the only command list | `telegram-car-actions.service.ts:37,68`, `sendHelpCard` |
| `Fleet.tsx` switches tabs on a `tabParam` union of five values | `Fleet.tsx:251` |
| A random photo can be claimed by `resumeOdometerCapture()` when a Ready/Back tap is recent | `telegram.service.ts:379` |

### 13.2 What this changed in the plan

- **P0** no longer invents `ferry.use`; the permission set is `ferry.manage` only, and
  the migration’s self-application on deploy is stated (R30, P0).
- **P2** separates the two surfaces: four `ferry.manage` HTTP routes for the web, and
  driver-facing **service methods** (`startForDriver`, `attachStart`, `attachEnd`,
  `cancelForDriver`) for the bot — the exact shape `odoRef.capture` uses (R30).
- The **monotonic rule** is one union helper across assignments and ferry trips, so a
  ferry cannot hide a backwards reading (R26).
- **Both pickers** must know about ferry trips, and the fleet table’s derived status
  must too (R27, R28).
- **`UNDER_MAINTENANCE`**, not `MAINTENANCE` (R29).
- **P6** names the real tab mechanism (`tabParam` union in `Fleet.tsx`), not an invented
  tab component.

### 13.3 Decided here, because the code gave no answer

| Question | Decision |
|---|---|
| Should a driver be limited to “his” car (`Vehicle.driverId`) or see the whole pool? | whole pool — office cars are shared; the picker lists every `AVAILABLE` car with no live assignment and no open ferry |
| Does a ferry make the driver unavailable for an assignment? | yes (R27) — the same one-person-one-car rule D4 asked for |
| Does a ferry change `Vehicle.status`? | yes, `IN_USE` while out and restored on close (R28), so the fleet table and the assignment picker agree |
| What happens to the photo of a trip cancelled mid-capture? | it stays on the row as evidence; the janitor reclaims only names no row references (R19) |
| Should the digest include a per-driver tally? | not in v1 — §11.3's five sections and a total are the agreed shape |
