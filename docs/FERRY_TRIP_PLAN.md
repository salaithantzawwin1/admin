# Plan — Ferry Trip (driver-initiated trips from Telegram)

**Progress: P0–P9 not started — 0 / 10 phases (0 %)**
_(update this line and the §2 tracker after every phase; see §8 for the rules)_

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
| **P0** | Schema: `FerryTrip` + enums, permissions `ferry.use` / `ferry.manage`, migration on **testing** | ⬜ | `npx prisma migrate deploy` on `:8030` applied; `prisma/seed` runs; `PERMISSIONS` catalog + `RbacMatrix` show the two rows |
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
  startOdoKm    Int
  startOdoPhoto String?         // UUID.ext under UPLOAD_PATH/ferry
  endedAt       DateTime?
  endOdoKm      Int?
  endOdoPhoto   String?

  /// 🛣️ a capture waiting for the driver's number — same shape/idea as
  /// CarAssignment.pendingOdo* so a deploy cannot lose the photo.
  pendingStage   String?        // 'READY' | 'BACK'
  pendingPhoto   String?
  pendingFileId  String?
  pendingKm      Int?
  pendingAt      DateTime?

  /// the car the driver actually picked, when Administration had to fix it
  correctedById     String?     @db.Uuid
  correctedAt       DateTime?
  correctionNote    String?
  /// set by the ORIGINAL vehicle's row when a correction moved this trip away —
  /// the km of a corrected trip must be re-counted, not silently doubled
  odometerReconciledAt DateTime?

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
- **one OPEN trip per vehicle** — a car already out cannot be picked by someone else;
- **a car with an active `CarAssignment`** (`releasedAt = null`, window not ended)
  is not in the picker;
- `startOdoKm >= vehicle.currentMileage` and `endOdoKm >= startOdoKm` (same
  monotonic rule `captureOdometer()` already enforces);
- a photo is mandatory for both legs (`captureOdometer` refuses without one — keep
  parity; the number alone is not evidence).

Photos live in `UPLOAD_PATH/ferry/<uuid>.jpg` (new folder beside `odometer/`), served
only through a permission-checked route — never through nginx.

---

## 4. Phase detail

### P0 — schema, permissions, seed
- add the model + enum to `backend/prisma/schema.prisma`; `npx prisma migrate dev --name ferry_trips` on **testing** only (`.env.test`), never on `:80`;
- permissions: `FERRY_USE: 'ferry.use'` (drivers — implicit via binding, but the
  catalog row keeps the RBAC matrix honest) and `FERRY_MANAGE: 'ferry.manage'`
  (Administration); `DEFAULT_GRANTS.ADMINISTRATION`, `PERMISSION_LABELS` in
  `frontend/src/pages/RbacMatrix.tsx`;
- backfill: none (new table).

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
| `GET /api/cars/ferry/available` | `ferry.use` (bound driver) | cars the driver may take now: `status = AVAILABLE`, no open ferry, no live assignment, not in an unavailability window |
| `POST /api/cars/ferry/start` | `ferry.use` | `{ vehicleId, km }` + photo → OPEN row |
| `POST /api/cars/ferry/:id/finish` | `ferry.use` (own trip) | `{ km }` + photo → CLOSED |
| `GET /api/cars/ferry` | `ferry.manage` | list (filters: date range, driver, vehicle, status) |
| `GET /api/cars/ferry/:id` | owner or `ferry.manage` | one trip |
| `GET /api/cars/ferry/:id/photo/:stage` | owner or `ferry.manage` | image (mirrors `odometer/:stage/photo`) |
| `PATCH /api/cars/ferry/:id` | `ferry.manage` | **correction** — see P5 |
| `POST /api/cars/ferry/:id/cancel` | owner (`OPEN` only) or `ferry.manage` | void a mis-started trip |

Every write: `AuditService.log` with `oldValue`/`newValue` (the audit chain is
append-only — a correction is a *new* entry, never an edit of history).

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

Implementation notes
- **driver-only**: resolve `Driver` by `telegramChatId`; a user account without a
  driver row gets `⛔ /ferry ကို ယာဉ်မောင်း အကောင့်သာ သုံးနိုင်သည်`;
  the check is the *binding*, not a typed name (no spoofing);
- car list is short (fleet is ~5 cars) — one keyboard message, `ferry:pick:<id>`;
- the capture is the same state machine as `/ferry` → photo → number, including
  number-first and `/cancel`; persist `pending*` on the `FerryTrip` row (P4 covers
  the resume);
- **a kilo the driver typed before the photo must never be discarded** — this is
  the `341,626` bug from `askOdometer()`; copy that behaviour (`recentKm`).

### P4 — Telegram return / evening round

`/ferry` is **state-aware**, one command for both legs:

| driver state | `/ferry` does |
|---|---|
| no OPEN trip | start flow (P3) |
| OPEN trip | `🏁 ရုံးပြန်ရောက် — CAR-1234` → photo → number → CLOSED |
| OPEN trip started > 12 h ago | same, but the card also shows the duration and offers `[⏰ ] [✖️ ပယ်ဖျက်]` |

The evening round is simply the next start/close pair — nothing special, and it
must not be possible to have two OPEN trips (guard in P2). A restart in the middle
of a capture resumes from `pendingStage/pendingPhoto/pendingKm` (`loadPending`
pattern, 24 h TTL) — verify it explicitly by restarting the test backend mid-flow.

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

Limits: no correction older than **30 days** without `ferry.manage` + a note
(keeps history honest), and never a silent delete — a deleted row is a rewritten
history.

### P6 — Web UI (`frontend/src/pages/Fleet.tsx` + `components/FerryTripsPanel.tsx`)

- new tab **Ferry trips** (permission `ferry.manage`) next to the existing fleet panel;
- table: date · driver · car · start km · end km · distance · status · ⚠️ corrected;
- filters: date range, driver, car, status; CSV export follows `GET /api/cars/usage.csv` style;
- row → drawer: photos (start/end, click to enlarge), **Edit car**, **Edit km**,
  **Cancel**; every dialog states the audit consequence (“this correction is recorded”);
- a trip still `OPEN` shows “waiting for the return reading” and how long.

### P7 — Reporting & nudges
- `GET /api/cars/usage` and the dashboard tiles: distance = assignment km **+** ferry
  km, aggregated per vehicle per month (`ferry_trips` where `status = CLOSED`);
- the existing “kilo missing” nudge (`odoNudgeAt`) gets a ferry twin: an OPEN trip
  with no return after N hours pings the driver once, and lists the trip in a
  daily Administration summary (same channel as `listJoins` notifications);
- the `GET /api/cars/usage.csv` export gains a `source` column (`assignment` | `ferry`).

### P8 — Tests
- unit: not-driver refused · occupied car refused · second OPEN refused ·
  end < start refused · km below last reading refused · correction keeps photos ·
  cancel excludes from usage · resume from `pending*` after a restart;
- e2e on `:8030` with two driver bindings: full morning round, evening round,
  wrong-car correction by `sysadmin`, and a `/cancel` mid-capture;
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

---

## 6. Acceptance criteria (what “done” means at the end)

1. A bound driver types `/ferry`, picks a free car, sends a dashboard photo and a
   number → one `OPEN` row, photo on disk, audit entry, no admin action needed.
2. The same driver later types `/ferry` → the return leg closes the trip;
   the trip shows distance = end − start.
3. A car that is out (assignment or another driver’s ferry) never appears in the
   picker; trying it by crafted callback returns a refusal, not a 500.
4. Administration fixes a wrong car in the UI within 30 days → both cars’
   `currentMileage` is right, photos travel with the trip, `audit_logs` shows
   old → new, the driver is notified.
5. Monthly usage for a car = assignments + ferry trips (spot-checked by hand).
6. Killing the backend between the photo and the number loses nothing: the next
   message completes the capture.

---

## 7. Risks / decisions to confirm with the user

| # | Question | Default if unanswered |
|---|---|---|
| 1 | Should Administration get a Telegram card for every ferry start (noise vs control)? | **No** — daily digest only |
| 2 | Is a photo mandatory on both legs? | **Yes** (parity with `captureOdometer`) |
| 3 | Ferry outside office hours (night trip)? | allowed; the trip just shows the duration |
| 4 | Multiple cars out with the same driver at once? | **No** — one OPEN trip per driver |
| 5 | Should a correction notify the requester/HR? | driver + audit only |
| 6 | Paper/Excel parity — is a printable daily ferry sheet needed? | not in v1 |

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
