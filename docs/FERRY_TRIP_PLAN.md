# Plan — Ferry Trip (driver-initiated trips from Telegram)

**Progress: P0–P9 not started — 0 / 10 phases (0 %)**
_(update this line and the §2 tracker after every phase; see §8 for the rules)_
**Decisions: all six open questions answered on 2026-11-30 — see §7.**
**D1 was revised the same day: a completed start and a stalled start *do* notify
Administration (§7 D1, §11).**
**Second review the same day: every hook below is now named file-by-file — see §12.**
**Digest: exact time, recipients, sections and message template — see §14.**

- **Goal:** a driver arrives at the office, types `/ferry` in Telegram, picks the
  car he is taking, photographs the dashboard and types the kilo. On return (and
  again in the evening) he repeats the photo + kilo to close that use. If he
  picked the wrong car, Administration can correct it afterwards, from the web
  UI, without losing the readings or the photos.
- **Status:** plan only — nothing implemented. Estimate: **3–4 developer days**
  (P0–P5 + P7), plus half a day for the admin screen (P6) and the tests (P8).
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
| **P0** | Schema: `FerryTrip` + `FerryTripStatus` + two `NotificationType` values + the `ferry.manage` permission; one migration | ⬜ | `ferry_trips` + its partial index exist on `:8030`; the container log shows `prisma migrate deploy` applying it; the RBAC matrix shows `ferry.manage` |
| **P1** | Extract `OdometerCaptureService` (photo+km+confirm+cancel) from `captureOdometer`; `CarAssignment` flow still passes its tests | ⬜ | `npm test` green; a manual `/mytrips` Ready→kilo→Back still records both readings |
| **P2** | Backend ferry API: start / finish / list / get-one + availability guard | ⬜ | `curl` on `:8030` creates a trip, refuses an occupied car and a lower kilo (see §6 acceptance) |
| **P3** | Telegram: `/ferry` start flow (driver-only), car picker, photo → kilo | ⬜ | driver chat: `/ferry` → keyboard → pick → photo → number → row has `startOdoKm` + photo |
| **P4** | Telegram: return flow — same `/ferry` closes an open trip; numbers first / photos first / `/cancel` / restart-safe resume | ⬜ | `endOdoKm` + photo written; a backend restart mid-capture still finishes on the next message |
| **P5** | Admin correction API: change vehicle, fix km, replace photo, close/cancel — all audited | ⬜ | `PATCH /api/cars/ferry/:id` fixes the car; `audit_logs` has the old/new row; `currentMileage` of both cars recomputed |
| **P6** | Web UI: Fleet → “Ferry trips” tab (list + filter) and “Edit” dialog | ⬜ | on `:8030`: list shows the trips, edit changes the car and the kilo, photo preview opens |
| **P7** | Reporting: `GET /api/cars/usage` and the dashboard count ferry km; daily “no kilo yet” nudge | ⬜ | a month total equals assignment km + ferry km (checked by hand on one vehicle) |
| **P8** | Tests: unit (guards) + scripted e2e on `:8030` with two driver accounts | ⬜ | numbers recorded in §8 log: `npm test`, e2e pass, no new console errors |
| **P9** | Docs (`docs/DEPLOYMENT.md` §, this file’s status) + deploy to `:80` | ⬜ | `deploy-prod.sh` exits 0; `/build.txt` = deployed commit |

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
  /// §13: the stall clock runs from the LAST thing that arrived (pick, photo or
  /// number) — measuring from the pick alone alarms while the driver is still
  /// typing. Bumped by POST /start and every PATCH /start|end.
  lastActivityAt DateTime       @default(now())
  /// the one driver-side reminder per trip (§13), never one per cron tick
  driverNudgeAt  DateTime?
  /// §14 filters today's cancellations/corrections on this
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
- a photo is mandatory for both legs (`captureOdometer` refuses without one — keep
  parity; the number alone is not evidence).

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

### P1 — extract the capture engine (the only refactor allowed)
`cars.service.ts` `captureOdometer()` already does: validate stage/km, monotonic
checks, store photo (`sniffImageType`, `stripPhotoMetadata`, `0o600`), move
`vehicle.currentMileage` forward, shared-trip fan-out, audit. Pull the generic half
into `backend/src/cars/odometer-capture.service.ts`:

```
capture({ entity: 'assignment' | 'ferry', id, stage, km, photo, actor }) → { stored, km }
```
`CarsService.captureOdometer()` keeps its signature and delegates. **No behaviour
change** — the existing tests are the gate for this phase.

### P2 — backend API (`backend/src/cars/ferry.controller.ts` + `ferry.service.ts`)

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

- a photo is mandatory on **both** legs (decision D2) — same rule as
  `captureOdometer()`, a number alone is not evidence: a leg is only *recorded*
  when its photo and its number are both present, and `end` never closes a trip on
  a number alone;
- `finish` must keep working even if the car's status changed meanwhile
  (e.g. Administration set it to `UNDER_MAINTENANCE` while the driver was out — that
  is the real enum value, `VehicleStatus` has no `MAINTENANCE`): the return
  leg closes the trip, it never refuses because the vehicle is no longer
  `AVAILABLE` (review finding R3).

### P3 — Telegram `/ferry` (start)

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
and, at the same moment, **one card to Administration** (§7 D1):

```
Administration (in-app + Telegram):
🚐 Ferry started — CAR-1234 · Probox · 45,210 km
   Driver: Aung Aung · 08:12 · photo attached
```

Implementation notes
- **driver-only**: resolve `Driver` by `telegramChatId`; a user account without a
  driver row gets `⛔ /ferry ကို ယာဉ်မောင်း အကောင့်သာ သုံးနိုင်သည်`;
  the check is the *binding*, not a typed name (no spoofing);
- car list is short (fleet is ~5 cars) — one keyboard message, `ferry:pick:<id>`;
- the capture is the same state machine as `/ferry` → photo → number, including
  number-first and `/cancel`; persist `pending*` on the `FerryTrip` row (P4 covers
  the resume);
- the Administration card is sent **once**, from the moment both the photo and the
  number are on the row (`adminStartAt`), never for `/ferry` alone and never for the
  pick alone — a driver who opens `/ferry` and changes his mind sends nothing (D1);
- **a kilo the driver typed before the photo must never be discarded** — this is
  the `341,626` bug from `askOdometer()`; copy that behaviour (`recentKm`).
  The buffered number does **not** create the trip: the row is written only when
  the photo arrives (D2), so a number-first driver is asked for the photo again
  instead of getting an evidence-free trip (mechanically: the pick calls
  `POST /ferry/start`, then each of the photo and the number calls
  `PATCH /ferry/:id/start` — in either order, and the row keeps whatever has
  arrived so far).

**Input hazard (review finding R2).** `handleUpdate()` sends any bare number, and
`/cancel`, into `handleOdoText()` first; a *different* slash command drops the
armed capture and falls through to the command handler. So `/ferry` typed while an
assignment Ready/Back capture is waiting would silently throw that capture away.
P3 must check the armed capture first and answer
`⚠️ Odometer မှတ်တမ်း မပြီးသေးပါ — ဂဏန်း ရိုက်ထည့်ပါ သို့မဟုတ် /cancel` instead of starting a new flow.

### P4 — Telegram return / evening round

`/ferry` is **state-aware**, one command for both legs:

| driver state | `/ferry` does |
|---|---|
| no OPEN trip | start flow (P3) |
| OPEN trip, `startOdoKm = null` | **resume the start**, not the return: the card names the missing half (photo or kilo) and takes just that. Jumping to `🏁 ရုံးပြန်ရောက်` here would close a trip that never recorded its departure reading (R21) |
| OPEN trip, start complete | `🏁 ရုံးပြန်ရောက် — CAR-1234` → photo → number → CLOSED |
| OPEN trip, start complete, > 12 h ago | same, but the card also shows the duration and offers `[✖️ ပယ်ဖျက်]` (no reminder button — P7 nudges automatically at 12 h) |

The evening round is simply the next start/close pair — nothing special, and it
must not be possible to have two OPEN trips (guard in P2). Out-of-hours and night
trips are allowed (decision D3): there is no time gate, the card just shows the
duration; all times are rendered with the `yangon*` helpers because the host clock
is UTC (review finding R4). A restart in the middle
of a capture resumes from the row itself — whatever of photo/number already arrived
is stored on the trip (`startOdoPhoto`, `startOdoKm`), the same idea as
`loadPending`, with no separate pending columns. Because the row now opens at the pick, a pick the driver wants to
abandon is cleared with `/cancel` (the OPEN row would otherwise block his next
start and keep the car out of the picker) — verify it explicitly by restarting the
test backend mid-flow.

### P5 — Administration correction (the user’s “wrong car” worry)

Three separate mistakes, three separate fixes — do not overload one dialog:

1. **Wrong car picked** → `PATCH /api/cars/ferry/:id { vehicleId }`
   - validates the target car was free for that window;
   - moves the *photos and km* with the trip (they are evidence of a physical run,
     not of a car) → the readings land on the corrected row;
   - recomputes `currentMileage` for **both** cars: old car goes back to the max
     of its remaining readings, new car takes `max(current, endOdoKm)` — the rule
     `captureOdometer()` uses;
   - sets `correctedById/At/note`, writes an audit entry with the old vehicle;
   - notifies the driver in Telegram: `✏️ Administration က ကားကို … ပြင်လိုက်သည်`.
2. **Wrong kilo** → `PATCH { startOdoKm? , endOdoKm? }` (same monotonic checks,
   `ferry.manage` only, audit old→new, `currentMileage` re-derived);
3. **Trip never happened / duplicated** → `POST /api/cars/ferry/:id/cancel` (keeps
   the row + photos, excludes it from reports; audit entry).

Notification scope (decision D5): the **driver** is told, and the change is in
`audit_logs`; no requester, HR or Telegram broadcast — a ferry trip has no
requester to notify.

Limits: no correction older than **30 days** without `ferry.manage` + a note
(keeps history honest), and never a silent delete — a deleted row is a rewritten
history.

### P6 — Web UI (`frontend/src/pages/Fleet.tsx` + `components/FerryTripsPanel.tsx`)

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

### P7 — Reporting & nudges
- **stalled-start alert (D1 revision)** — `@Cron('0 */5 * * * *')`
  `ferryStallGuard()`; the exact rules and a scenario table are in **§13**.
  One line each: an `OPEN` trip with `startOdoKm = null` **15 min after
  `lastActivityAt`** (not after the pick — a driver who sent the photo two minutes
  ago gets no alarm), a card only between **07:00–19:00 Yangon**, one card per
  trip, and none for a pick older than **24 h** (that one is auto-cancelled below
  and only the digest mentions it). The card says which of the two it is:
  `no kilo/photo yet` or `photo received, kilo missing` — two different problems;
- **auto-cancel of an unfinished start** (same cron): `OPEN`, `startOdoKm = null`,
  `now - startedAt >= 24 h` → `CANCELLED` with `note = 'auto-cancelled: start never
  completed'` + audit entry. Without it the partial unique index (P0) locks the
  driver out of today's `/ferry`: his yesterday pick still counts as “one OPEN”
  (review finding R22);
- the **D1 cards** (start complete / start stalled) go to
  `permissions.usersWithPermissions(['ferry.manage'])` through
  `notifications.notifyMany` + `mirrorToUser` — the in-app + Telegram path
  `notifyAdminsOfJoin()` uses. The **daily digest** is a different animal: sent
  once a day by `telegram.sendRaw()` like `dayEndDigest()`, with no bell row —
  see §14 for its time, recipients, sections and message template;
- `GET /api/cars/usage` and the dashboard tiles: distance = assignment km **+** ferry
  km, aggregated per vehicle per month (`ferry_trips` where `status = CLOSED`);
- the existing “kilo missing” nudge (`odoNudgeAt`) gets a ferry twin: an OPEN trip
  with no return after **12 h** (the same threshold as the P4 card) pings the driver once, and lists the trip in a
  daily Administration summary (same channel as `listJoins` notifications);
- the `GET /api/cars/usage.csv` export gains a `source` column (`assignment` | `ferry`).

### P8 — Tests
- unit: not-driver refused · occupied car refused · second OPEN refused ·
  **driver with an active `CarAssignment` refused** · **photo missing on either leg
  refused (a number alone never closes a trip)** ·
  end < start refused · km below last reading refused · correction keeps photos ·
  cancel excludes from usage · resume from `pending*` after a restart;
- e2e on `:8030` with two driver bindings: full morning round, evening round,
  wrong-car correction by `sysadmin`, and a `/cancel` mid-capture;
- notifications: start complete → one admin card (count the rows, not the log);
  pick with no photo/number → the stall card fires once at 15 min and the cron
  ticks afterwards add nothing; **photo at 08:10 with no number → the card at
  08:25 says "photo received, kilo missing" and a photo sent at 08:14 pushes the
  alarm to 08:29 instead of firing at 08:15**; a pick outside 07:00–19:00 holds the
  card until the morning tick; a 24 h-old unfinished start is CANCELLED once and
  the driver can `/ferry` again; `/ferry` alone → no card; end complete → no
  extra card, the digest picks it up;
- record the exact commands and numbers in §8.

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
   goes for a driver who already holds an assignment or an open trip (D4), and a
   leg with a number but no photo never records (D2).
4. Administration fixes a wrong car in the UI within 30 days → both cars’
   `currentMileage` is right, photos travel with the trip, `audit_logs` shows
   old → new, the driver is notified.
5. Monthly usage for a car = assignments + ferry trips (spot-checked by hand).
6. Killing the backend between the photo and the number loses nothing: the next
   message completes the capture.
7. Administration gets exactly one Telegram card when a start completes, and
   exactly one when a picked car is still missing its photo/number 15 minutes after
   the last thing that arrived — **including the photo-sent-but-no-number case**;
   `/ferry` alone, or a pick finished normally, sends no stall card, and no card
   arrives outside 07:00–19:00 Yangon. A start left unfinished for 24 h is
   auto-cancelled so the driver can start again the next morning. The daily digest
   still arrives (D1).

---

## 7. Decisions (answered 2026-11-30 — no open questions left)

| # | Question | **Decision** | Where it lands |
|---|---|---|---|
| **D1** | Telegram card to Administration when a ferry starts? | **No card for `/ferry` or the bare pick.** One card when the **start completes** (car + photo + number), and one when a picked car is still missing its **photo/number after 15 min**. The daily digest stays. *Revised by the owner on 2026-11-30 — see §11* | P3 (card), P7 (stall guard), §11 |
| **D2** | Photo on both legs mandatory? | **Yes** — start and return each need the dashboard photo; a number alone never records | P2 (API refuses), P3/P4 (flow) |
| **D3** | Ferry outside office hours / at night? | **Allowed** — no time gate; the card shows the duration | P4 |
| **D4** | Two cars out with the same driver at once? | **No** — one OPEN trip per driver (and none while he holds an active `CarAssignment`) | §3 rules, P2 guard |
| **D5** | Who is told about a correction? | **The driver only** + the audit chain; no requester/HR/broadcast (a ferry trip has no requester) | P5 |
| **D6** | Printable daily ferry sheet (paper/Excel parity)? | **Not in v1** — the UI table + CSV export cover it | P6, §9 |

Nothing in this plan now depends on an unanswered question: an implementer can start
at P0 and only come back for a *new* requirement.

---

## 8. Progress log (append one line per phase — never edit history)

Format: `YYYY-MM-DD · Phase · status · commit · note`

```
(no entries yet — the first line appears when P0 is merged)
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
| **R12** | `startOdoKm Int` (non-null) plus “the row is written only when the photo arrives” left nowhere to keep a capture that is half finished — the state P3 promises to survive a restart | `startOdoKm` is nullable and the row opens at the pick; §11 then drops the `pending*` columns altogether |
| **R13** | “One OPEN trip per driver” was a service check only; two devices tapping `/ferry` at once can both pass it | partial unique index in the P0 migration |

Superseded the same day by §11 (D1 revision): the “no per-start Telegram card” line
below now holds only for `/ferry` and the bare pick.

Left as-is on purpose: no approval step (a ferry trip
is not a request), no paper sheet (D6), 30-day correction window, photo folder
`UPLOAD_PATH/ferry` (outside the odometer janitor's `odometer/pending` sweep).

---

## 11. D1 revised — 2026-11-30 (owner decision, after the review)

The owner wants Administration to *see* ferry starts, without a card on every keypress:

| Trigger | Telegram to Administration | Driver |
|---|---|---|
| `/ferry` typed, nothing picked | **nothing** | the car list |
| Car picked, photo and/or number still missing | **nothing at first**; after **15 min of quiet** (from the last photo/number/pick) one card `⏳ Ferry start not finished — …`, on 07:00–19:00 only, once per trip. **A photo without its number is exactly this case** — the card says `photo received, kilo missing` (§13) | one reminder, once (`driverNudgeAt`), skipped if the driver messaged in the last 2 min |
| Car picked + photo + number (start complete) | **one card** `🚐 Ferry started — car · km · driver · time · photo` (once, `adminStartAt`) | `✅ မှတ်တမ်းတင်ပြီး` |
| Return leg closed | **no extra card** — the 17:30 / daily digest lists it | `✅` |
| Correction / cancel | **no card** — digest + audit (D5) | notified (D5) |

Consequences carried into the plan:

- **the row opens at the pick**, not at the photo (`POST /ferry/start {vehicleId}`),
  so a pick that is never completed exists and the stall guard can see it;
- **`pending*` columns are gone** — the row itself holds a half-capture
  (`startOdoKm`/`startOdoPhoto` null until each arrives), which also removes the
  “kill between photo and number” hole the old design had to work around;
- `PATCH /ferry/:id/start|end` take `{ km?, photo? }`, so the photo-first,
  number-first and number-only-typed orderings all land on the same row;
- two dedupe columns (`adminStartAt`, `adminStallAt`) — a cron tick can never repeat
  a card;
- the same recipient set as the rest of Administration
  (`usersWithPermissions(['ferry.manage'])`, `notifications.notifyMany` +
  `mirrorToUser`), so the Telegram text shows up wherever join/odometer alerts do.

---

## 12. Implementation map (verified against the code, 2026-11-30)

Every row below was read in the working tree, so an implementer can start at P0 without
another survey. Line numbers are where the hook lives today; they move.

### 12.1 New files

| File | What |
|---|---|
| `backend/prisma/migrations/<ts>_ferry_trips/migration.sql` | the table + enum + the partial unique index from P0 (Prisma cannot express a partial index, so it is appended by hand) |
| `backend/src/cars/odometer-capture.service.ts` | P1: the generic capture (photo sniff/strip/`0o600`, monotonic checks, `currentMileage`, audit) extracted from `cars.service.ts` `captureOdometer()`; the assignment path delegates, signature unchanged |
| `backend/src/cars/ferry-files.ts` | mirror of `odometer-files.ts`: `FERRY_DIR = 'ferry'`, `ferryPath()`, uuid-ext regex, 24 h TTL — one place for the folder and the lifetime, like the odometer one |
| `backend/src/cars/ferry.service.ts` | start / start-patch / end / cancel / list / correct / photos; every guard in §3 |
| `backend/src/cars/ferry.controller.ts` | the P2 routes, `@RequirePermissions` like `cars.controller.ts` |
| `backend/src/cars/ferry-telegram.service.ts` | `/ferry`, the picker, the capture, the two D1 cards (it needs `TelegramService`, `FerryService`, `PermissionsService`, `NotificationsService`) |
| `backend/src/cars/ferry-reminders.service.ts` | `ferryStallGuard()` (5 min) **and** `ferryDailyDigest()` (17:40) — a separate file on purpose: `trip-reminders.service.ts` is already ~1500 lines. Both are modelled on the crons already in it (§13, §14) |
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
| same | `sendRaw()` (line 2423) | **return the result** (`return sent;`) — today it returns `undefined` and `call()` swallows failures, so “the message went out” is unknowable and `driverNudgeAt` would be set on a failed send (R25). One line, no caller breaks |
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
| **R20** | The stall clock ran from the pick, so a driver who photographed at 08:14 and typed 08:16 still alarmed at 08:15; and a “24 h give-up window” does **not** stop a 03:00 pick from alarming at 03:15 — the two promises contradicted each other | clock moved to `lastActivityAt`, quiet hours added, both written out in §13 |
| **R21** | P4 sent any `OPEN` trip to the return leg — including a trip whose departure kilo never arrived, which would close with no start reading | P4 table now resumes the start first |
| **R22** | An unfinished start was only alerted on, never cleared: the partial unique index would refuse that driver's `/ferry` the next morning | 24 h auto-cancel in the same cron |
| **R23** | “Daily digest” was a name with no time, no recipient list, no sections and no template — two implementers would have built two different messages | §14 written against `dayEndDigest()` |
| **R24** | §13 said “one reminder per trip (`driverNudgeAt`)” without saying *when* it is written — marking the row before sending, or on the 2-minute skip, silences the driver forever after one quiet tick | §13 now writes `driverNudgeAt` only after a successful send, leaves it NULL on skip/failure, and rolls the admin claim back only when the notification rows failed |
| **R25** | `sendRaw()` returns `undefined` and `call()` swallows Telegram errors (`telegram.service.ts:208`), so “after a successful send” was not observable at all | `sendRaw` returns its result; §12.2 lists the one-line change |
| **R26** | `captureOdometer()`'s monotonic check only looks at the last *assignment* reading (`cars.service.ts:1055`), so ferry km is invisible and the next departure may go backwards | one `lastReadingKm(vehicleId)` union helper, used by capture and by P5's recompute |
| **R27** | The driver picker (`telegram-car-actions.service.ts:782-812`) and the assignment-side car picker know nothing about ferry trips → the double booking D4 promised to prevent | both pickers exclude OPEN ferry ids |
| **R28** | `fleet.service.ts:477-527` derives the displayed vehicle status from bookings; a ferry leaves the car showing `AVAILABLE` while it is out | ferry in that derivation, and `Vehicle.status` set to `IN_USE` on start / restored on close like `release()`, guarded by “still no other live holder” |
| **R29** | The plan claimed `VehicleStatus.MAINTENANCE`; the enum is `AVAILABLE / IN_USE / UNDER_MAINTENANCE / OUT_OF_SERVICE` | corrected in P2 and R3 |
| **R30** | `ferry.use` was invented for a “DRIVER role” that does not exist, for drivers with no `User` row (prod: 3 drivers, 0 linked users) — the bot could never have called a permission-guarded route | driver surface = service methods called from the bot (binding is the auth); the API stays `ferry.manage`-only |

---

## 13. Stalled-start alert — the exact rules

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

   **`sendRaw()` cannot be used as-is for this.** Today it is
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

### Scenarios (all times Yangon)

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

## 14. Ferry daily digest (modelled on `dayEndDigest()`)

The reference implementation is `TripRemindersService.dayEndDigest()`
(`backend/src/cars/trip-reminders.service.ts:933`). Copy its shape, not just its idea:
a fixed cron, one plain-text message, silent when there is nothing to say.

### 14.1 When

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

### 14.2 Who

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

### 14.3 What — the sections and their data

The window is the **Yangon calendar day** `[00:00, now]` built with
`yangonNow()` + `YANGON_OFFSET_MS` (the shiftHandover arithmetic), so a trip started
at 00:10 and one started at 17:35 both belong to the same digest.

| Section (only when non-empty) | Rows | Source |
|---|---|---|
| `🚀 Started (n)` | `08:12 — CAR-1234 · Aung Aung · 45,210 km` (+ `· out 3 h 20 m` while open) | `FerryTrip` with `startedAt` in the window and `startOdoKm ≠ null` |
| `🏁 Returned (n)` | `09:05 — CAR-1234 · 45,232 km · 22 km · 53 m` | `CLOSED` with `endedAt` in the window: distance = `endOdoKm − startOdoKm`, duration = `endedAt − startedAt` |
| `⏳ Still open (n)` | two kinds, both named: `photo sent 08:14, kilo missing` and `out since 08:12 (3 h 20 m)`; carried over from earlier days with `· 1 d late` | `OPEN` rows of any day — an unclosed ferry is an open item until somebody closes it (the rule `dayEndDigest()` uses for held rides) |
| `✏️ Corrected (n)` | `CAR-1234 · 45,210 → 45,205 km · by sysadmin` (+ `· car fixed to CAR-5678`) | `correctedAt` in the window (D5: the driver was told, Administration was not) |
| `✖️ Cancelled (n)` | `CAR-1234 · Aung Aung · 08:12` (+ `· auto: start never completed` for the 24 h sweep of §13) | `CANCELLED` with `updatedAt` in the window |
| `📊 Total (n trips · km · busiest)` | `5 trips · 138 km · CAR-1234 (3 trips)` | sum of the CLOSED distances + the count |

Rules that keep it readable and honest:

- **One line per trip, capped at 10 per section**, then `• …and N more`
  (`shiftHandoverDigest()`'s cap) — a 40-trip day must not become a wall of text.
- **Silent when empty**: `started === 0 && returned === 0 && open-carried-over === 0 &&
  corrected === 0 && cancelled === 0` → `return` before building the text, and log
  `ferry digest: nothing to report — skipped`. This is the same early return as
  `dayEndDigest()`.
- **The digest repeats no action**: it deliberately does not re-ask for the missing
  kilo — the stall card (§13) already fired, once. The line is there so an
  Administration that missed the card can see the item.
- **Distances only from CLOSED trips**; an open trip shows `—` for km. Charter (ferry)
  km must never be counted twice with assignment km — the usage report (P7) sums
  ferry `CLOSED` + assignment, and the digest shows the same number.

### 14.4 The message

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

### 14.5 What it must not do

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

## 15. Deep end-to-end verification (2026-11-30, second pass)

Read end to end against the working tree, not from memory. Everything below was opened
and checked; the counts are from the production database.

### 15.1 Facts the plan now depends on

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

### 15.2 What this changed in the plan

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

### 15.3 Decided here, because the code gave no answer

| Question | Decision |
|---|---|
| Should a driver be limited to “his” car (`Vehicle.driverId`) or see the whole pool? | whole pool — office cars are shared; the picker lists every `AVAILABLE` car with no live assignment and no open ferry |
| Does a ferry make the driver unavailable for an assignment? | yes (R27) — the same one-person-one-car rule D4 asked for |
| Does a ferry change `Vehicle.status`? | yes, `IN_USE` while out and restored on close (R28), so the fleet table and the assignment picker agree |
| What happens to the photo of a trip cancelled mid-capture? | it stays on the row as evidence; the janitor reclaims only names no row references (R19) |
| Should the digest include a per-driver tally? | not in v1 — §14's five sections and a total are the agreed shape |
