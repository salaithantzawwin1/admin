# CAR Requester Delay & No-Show — Phased Spec (v3.6)

> AMS · `192.168.100.117` Production · 2026-12-07
> Repo: `/opt/admin` · `main` @ `fab75aa` · `git@github.com:salaithantzawwin1/admin.git`
> **v3 supersedes v2.** Migration: column ၁ ခုသာ။

## 0. v2 → v3 ဘာပြောင်းလဲ

| အချက် | v2 | **v3.3** |
|---|---|---|
| Schema | column ၁၄ ခု | **၃ ခု** (`requesterDelayReportedAt`, `requesterDelayClearedAt`, `requesterArrivedAt`) |
| Requester ရောက်ကြောင်း | signal မ‌ရှိ | **`requesterArrivedAt` column + ၃ signal (§15)** |
| History (who/why/outcome) | column များတွင် | **`audit_logs.newValue`** (ရှိပြီး) |
| Idempotency | `noShowDetectedAt` column | **`notifications.dedupeKey` `@unique`** (ရှိပြီး) |
| Hold လွှတ်ခြင်း | `holdReleasedAt` | **`releasedAt`** (ရှိပြီး) |
| ကား ပိတ်တဲ့ အကြောင်းရင်း | `effectiveEnd()`/clash-guard | **`outOnRoadWhere`** — §2 |
| No-show ဖြစ်ရင် | (မသတ်မှတ်) | **`CANCELLED`** — ရှိပြီးသား `cancelRequest` ကို ပြန်သုံး (§4.3) |
| Phase | P0–P5 (၆ ဆင့်) | **A–D (၄ ဆင့်)** |

**အကျဉ်းချုပ်:** history, idempotency, hold လွှတ်ခြင်း, ပယ်ဖျက်ခြင်း အားလုံး ကုဒ်ထဲ ရှိပြီးသားမို့ **migration တစ်ခု၊ column ၃ ခု** နဲ့ လုံလောက်တယ်။

---

## 1. ပြဿနာ (Verified on Production)

CAR-202612-0007 တွင် requester က 16:08:24 တွင် "၁၅ မိနစ် နောက်ကျမယ်" ကို ပို့ခဲ့သည်။

| အချိန် | မှတ်တမ်း |
|---|---|
| 16:08:24 | notification `CAR_ETA_SET` — "asked the driver to wait about 15 minutes (until 16:23)" |
| 16:08:27 | audit `CAR_REQUESTER_DELAY_REPORTED` |
| 16:10:35 | audit `REQUEST_AUTO_COMPLETED` |
| ယခု | `assignment.requesterDelayUntil = null` |

**မမြင်ရသည့် အကြောင်းရင်း ၃ ချက်**

1. Detail page တွင် delay chip **လုံးဝ မရှိ** — `frontend/src` တွင် ပါတာ `CarRequests.tsx` တစ်ဖိုင်တည်း။
2. Frontend က `!blocked && requesterDelayUntil > now` ဖြင့် **future-only** ပြသည် — ကုန်ဆုံးသည်နှင့် ပျောက်။
3. Completion/release တွင် value ကို **null** လုပ်လိုက်သည် — history မကျန်။

---

## 2. ကားကို ပိတ်ထားတာ ဘယ်အရာလဲ (v2 ရဲ့ အမှား ပြင်ဆင်ချက်)

> **`requesterDelayUntil` က ကားကို အကန့်အသတ်မဲ့ မပိတ်ပါ။** ၎င်းက `effectiveEnd()` ဖြင့် ဝင်းဒိုး/conflict တွက်ချက်မှုကိုသာ ဆွဲထုတ်တယ် — အချိန်ကုန်လျှင် အလိုအလျောက် အာနိသင် ကုန်တယ်။

**တကယ့် အကြောင်းရင်း = `outOnRoadWhere`** (`backend/src/cars/overdue.util.ts`):

```ts
export const outOnRoadWhere = {
  releasedAt: null,
  driverBackAtOfficeAt: null,
  endOdoAt: null,
  OR: [
    { startOdoKm: { not: null } },
    { startOdoAt: { not: null } },
    { driverArrivedAt: { not: null } },   // ← driver "Ready" tap
  ],
};
```

- ဒရိုင်ဘာ **Ready** နှိပ်လိုက်တာနှင့် ကား "ထွက်သွားပြီ၊ မပြန်ရောက်" ဖြစ်တယ်
- `assertVehicleNotHeld()` က ဤ assignment ရှိတဲ့ ကားကို `"still out on an overdue trip — close that trip first"` ဖြင့် ငြင်းတယ်
- `releaseExpired` (30 မိနစ်) က ဖြေရှင်းပေးတယ် — ဒါပေမဲ့ **no-show ကို မခွဲခြားပါ**

**ဒါကြောင့် no-show ဖြစ်ရင်:** ဒရိုင်ဘာက ကားနဲ့ စောင့်နေ၊ Back at Office မနှိပ် → `releasedAt` null → ကား **ပိတ်နေ**။ ဒါပေမဲ့ **အကန့်အသတ်မဲ့ မဟုတ်ပါ** — `releaseExpired` (`trip-reminders.service.ts` L293) က `carRequest.endDate < now - 15min` ဖြစ်တာနှင့် (cron `*/30`) ကားကို လွှတ်ပေးတယ်။

**အချိန် တွက်ချက် (CAR-202612-0007):** delay ကုန် 16:23 · planned end 17:30 → `releaseExpired` က 17:45 နောက်ပိုင်း ပထမ tick (≈18:00) တွင် လွှတ်မည် → **≈1h 37m ကြာ ကား ပိတ်နေ**။

**ဒီကွက်လပ်အတွင်း နှစ်ခု ဖြစ်တယ်:**

- ဒရိုင်ဘာ ကားနဲ့ စောင့်နေရ (လုပ်ခအတွက် ဆုံးရှုံးမှု)
- `escalateUnacknowledged` က `driverNotedAt || driverArrivedAt` ရှိသူကို **ကျော်တယ်** → ဒီကွက်လပ်မှာ ဘယ်သူ့ကိုမှ အသိမပေးပါ

**ဒါက Phase C ရဲ့ တကယ့် တန်ဖိုး:** ကား "အမြဲ" ပိတ်တာ မဟုတ်၊ **၁.၅ နာရီခန့် ပိတ်နေတာ + အသိမပေးတာ** ကို ၁–၂ မိနစ်အတွင်း escalation ဖြစ်အောင် လုပ်တာ။

---

## 3. Data model — column ၃ ခု

### ၃.၁ ထည့်မည့် column (သုံးခု)

| Field | Type | ဘာအတွက် |
|---|---|---|
| `requesterDelayReportedAt` | `DateTime?` | Trip record တွင် "ဘယ်အချိန် တောင်းခံခဲ့" ကို ပြရန် |
| `requesterDelayClearedAt` | `DateTime?` | delay ဝင်းဒိုး ပိတ်ချိန် (null မလုပ်ဘဲ မှတ်) |
| `requesterArrivedAt` | `DateTime?` | **requester တကယ် ရောက်ချိန်** — wait clock ရပ်ရန် + trip record (§15) |

**ဘာကြောင့် ဒီ ၂ ခု လဲ (ကျန် ၁၂ ခု မလိုဘူးလား):**

1. `until`/`minutes` — **ရှိပြီးသား**
2. `reportedAt` — trip record line က panel load တိုင်း ပြ → **hot path** မို့ column
3. `clearedAt` — `cars.service.ts` L666/L749/L950/L1945 တို့က `requesterDelayUntil: { gt: <start> }` ဖြင့် **`releasedAt` ကို မစစ်ဘဲ** ရှာတယ် → "ရုပ်သိမ်းပြီ" ကို ခွဲပြဖို့ မဖြစ်မနေ လို
4. ကျန် ၁၂ ခု (who/why/count/outcome) — ရှားပါးတဲ့ detail view မှာသာ လို → **audit**

> **စည်းမျဉ်း (တစ်ပြေးညီ):** *hot column, cold audit* — list/panel render တိုင်း လိုတဲ့ value = **column**၊ history/outcome = **audit**။

### ၃.၂ v2 columns → v3.3

| v2 column | v3.5 | ဘာကြောင့် |
|---|---|---|
| `requesterDelayReportedAt` | ✅ **column ကျန်တယ်** | panel render တိုင်း လို (hot) |
| `requesterDelayClearedAt` | ✅ **column အသစ်** | null မလုပ်ဘဲ "ရုပ်သိမ်းပြီ" မှတ် |
| `requesterArrivedAt` | ✅ **column (v3.5 ပြန်ထည့်)** | v3 က "signal မရှိ" လို့ ဖြုတ်ခဲ့၊ ယခု signal ရှိလာပြီ |
| `requesterDelayReportedById` | `audit_logs.userId` | cold |
| `requesterDelaySource` | `audit.newValue.source` | cold |
| `requesterDelayReason` / `Note` | `audit.newValue` | cold |
| `requesterDelayCount` | audit row အရေအတွက် | cold |
| `noShowDetectedAt` | audit `CAR_NO_SHOW_DETECTED` | cold |
| `noShowEscalatedAt` | `notifications.dedupeKey` `@unique` | တစ်ခုသာ ပို့ |
| `noShowResolution` | audit `CAR_NO_SHOW_*` | cold |
| `driverWaitMinutes` | audit timestamp ကွာခြားချက် | cold |
| `holdReleasedAt` | `releasedAt` (ရှိပြီး) | ထပ် မလို |

### ၃.၃ စည်းမျဉ်း

```
active_delay := requesterDelayUntil > now()
                AND requesterDelayClearedAt IS NULL
                AND releasedAt IS NULL
```

`state` ကို **server** တွက်သည် — **၃ မျိုးသာ**:

| state | အခြေအနေ |
|---|---|
| `ACTIVE` | `until > now` AND `clearedAt IS NULL` AND `releasedAt IS NULL` |
| `EXPIRED` | `until <= now` AND `clearedAt IS NULL` AND `releasedAt IS NULL` → no-show ဖြစ်နိုင် |
| `CLOSED` | `clearedAt IS NOT NULL` OR `releasedAt IS NOT NULL` |

**`CLOSED` ရဲ့ အဓိပ္ပာယ် (တိကျ):** "delay ဝင်းဒိုးက trip ပိတ်လို့ ကုန်သွားတယ်" — **"requester ရောက်ပြီ" လို့ မဆိုပါ**။ ရောက်/မရောက်ကို `outcome` (audit) က ပြ။

**v3 ရဲ့ `RESOLVED` နှင့် `CANCELLED` ကို ဖြုတ်လိုက်တယ်:**

- `RESOLVED` — "arrived" လို့ ဖတ်ရပေမဲ့ တကယ်က "trip ပိတ်" ဖြစ်နေတဲ့ ကြောင့် **`CLOSED`** လို့ အမည်ပြောင်း
- `CANCELLED` — request status `CANCELLED` နဲ့ နာမည်တူပြီး ရောထွေး → ပယ်ဖျက်မှုကို `CLOSED` + `outcome=CANCELLED` က ပြ

**Migration:** `ALTER TABLE car_assignments ADD COLUMN requester_delay_reported_at timestamptz, ADD COLUMN requester_delay_cleared_at timestamptz;` — nullable၊ backfill မလို၊ rollback လွယ်။

---

## 4. API

### 4.1 Read — `delay` object (Phase A)

`GET /api/requests/:id` နှင့် `GET /api/cars/requests/:id` တွင် —

```json
"delay": {
  // column
  "reportedAt": "2026-12-07T09:38:24Z",
  "minutes": 15,
  "until": "2026-12-07T09:53:24Z",
  "clearedAt": null,
  "arrivedAt": "2026-12-07T09:45:00Z",   // requesterArrivedAt
  "state": "ACTIVE | EXPIRED | CLOSED",

  // audit — detail endpoint တွင်သာ
  "reportedBy": {"fullName": "Salai Thant Zaw Win"},
  "reportedVia": "TELEGRAM | WEB",
  "reason": "TRAFFIC", "note": null,
  "count": 1,
  "outcome": "WAITED | NO_SHOW | CANCELLED | null"
}
```

- **`reportedAt`/`minutes`/`until`/`clearedAt`/`arrivedAt`/`state` = column** (hot)
- **`reportedBy`/`reportedVia`/`reason`/`count`/`outcome` = `audit_logs`** (cold — `GET /api/requests/:id` တွင်သာ)
- audit action: `CAR_REQUESTER_DELAY_REPORTED` / `CAR_REQUESTER_ARRIVED` / `CAR_NO_SHOW_*`
- `outcome`: audit `CAR_NO_SHOW_CANCELLED` → `NO_SHOW`၊ ပယ်ဖျက် ရှိရင် `CANCELLED`၊ `arrivedAt` ရှိရင် `WAITED`

### 4.2 Write (Phase B) — schema မလို

```
POST   /api/cars/assignments/:id/requester-delay
PATCH  /api/cars/assignments/:id/requester-delay
DELETE /api/cars/assignments/:id/requester-delay
```

- `minutes` allowlist `10|15|30|45|60`၊ cap 120
- `until` ကို server က တွက် (client time မယုံ)
- Permission: requester(owner) တိုးရန်၊ `cars.assign` ရှိသူ အားလုံး၊ driver မရ
- **Audit `newValue`** တွင် `{minutes, until, reason, note, source}` — Telegram handler (L2960) ကို ချဲ့ရုံ
- Telegram နှင့် web က **တူညီ service method** ကို ခေါ်ရမည် (logic ၂ ခု မခွဲ)

### 4.3 No-show / escalation (Phase C) — schema မလို

`POST /api/cars/assignments/:id/no-show` body `{action: WAIT_EXTEND|LEFT|ARRIVED, minutes?}`

- `ARRIVED` — **`requesterArrivedAt = now()`**၊ delay `clearedAt` ပါ၊ audit `CAR_REQUESTER_ARRIVED`
- `WAIT_EXTEND` — `until += minutes` (cap 120)၊ `count++`၊ audit row အသစ်
- `LEFT` — `cancelRequest(origin:'system')`
- **Sweep က `waitDeadline` ကို ကြည့်ပါ (§15):**

```
waitDeadline(a) = a.requesterDelayUntil ?? (a.driverArrivedAt + 10 min)
```

  where: `driverArrivedAt != null` · `requesterArrivedAt IS NULL` · `requesterDelayClearedAt IS NULL` · `driverBackAtOfficeAt IS NULL` · `releasedAt IS NULL` · `request.status='IN_PROGRESS'` · `waitDeadline <= now`

  ⚠️ **`startOdoKm`/`startOdoAt` ကို guard အဖြစ် မသုံးရ** — အဲဒါက **Ready တင်ချိန်တွင် သတ်မှတ်ပြီးသား** (kilo gate)၊ trip စ/မစ ကို မဖော်ပြပါ။ v3.5 ရဲ့ guard ကို v3.6 တွင် ဖြုတ်ပြီ။

- Idempotency (admin bell): `dedupeKey = car-noshow:{assignmentId}:{waitDeadlineISO}`
- ⚠️ Driver card က notification row မဟုတ် → audit `CAR_NO_SHOW_ESCALATED` ရှိ/မရှိ စစ်ပြီး ပို့ပါ
- **`releaseExpired` ကို မခေါ်ပါ** → `cancelRequest()` ကို ခေါ်ပါ
- **တစ်ခုတည်းသော side-effect ကို မကာကွယ်နိုင်တာ `cancelRequest` သာ** — ဒါကြောင့် auto-cancel ကို ဖြုတ်ထားတယ် (§14B)

### ဆုံးဖြတ်ချက် — no-show ဖြစ်ရင် `CANCELLED`

1. **အဓိပ္ပာယ် ကိုက်တယ်** — `APPROVED` ပြန် queue ဆိုတာ "ကား ထပ်ပေးရမည်"။ no-show က requester မလာတာ → loop ဖြစ်တယ်။
2. **`releaseExpired` ရဲ့ APPROVED လမ်းက တစ်ခြား case** — "ဘယ်သူမှ tap မလုပ်ခဲ့"။
3. **ကုဒ် ရှိပြီးသား** — `cancelRequest()` (`cars.service.ts` ~L2160–2215)။ `origin: 'system'` ထည့်ရုံ။
4. **KPI ရနိုင်** — audit `CAR_NO_SHOW_CANCELLED`။

**အလိုအလျောက် ချက်ချင်း မပယ်ဖျက်ပါ** — ၃ ဆင့်:

1. `waitDeadline` ကျော် → sweep → ဒရိုင်ဘာ ထံ card + admin bell (`dedupeKey`)
2. ဖြေမှု — `ARRIVED` → ရပ် · `WAIT_EXTEND` → တိုး · `LEFT` → `cancelRequest(origin:'system')`
3. **၁၀ မိနစ် မဖြေ → auto-cancel မလုပ်ပါ** → admin bell အဆင့်မြှင့် `CAR_NO_SHOW_UNANSWERED`

### 4.4 Realtime

`assignment.updated` + `request.updated` ကို mutation တိုင်း publish (ရှိပြီး၊ L2965)။ CarPanel က subscribe + refetch လုပ်ပြီးသား — **အလုပ်မလို**။

---

## 5. UI

| နေရာ | ပြသပုံ | Phase |
|---|---|---|
| **CarPanel — Acknowledgements (trip record)** ★အဓိကကို | `⏰ Requester asked to wait 15 min` · `until 16:23` | A |
| ↳ ရောက်ချိန် | `✓ 16:15 requester arrived · waited 7 min` | A |
| ↳ မရောက်ချိန် | `✕ မလာခဲ့ — ခရီးစဉ် ပယ်ဖျက်ပြီ` | C |
| **Detail / CarPanel — `ရောက်ပြီ` button** | requester ကိုယ်တိုင် (`POST …/requester-arrived`) | A |
| CarPanel — header | ACTIVE ဆိုရင် amber strip + countdown | A |
| Request list row | `+15m` / `late!` chip + `delay=active` filter | A |
| Detail action bar | `+15` `+30` `မလာတော့ဘူး` | B |
| Driver Telegram card | `[+15 စောင့်] [ရောက်ပြီ] [ပြန်မယ်]` | C |
| Admin bell | escalation + `/requests/:id` link | C |

> **chip သည် အဓိက မဟုတ်တော့ပါ** — trip record line ကသာ အဓိက။
| Detail action bar | `+15` `+30` `မလာတော့ဘူး` | B |
| Driver Telegram card | countdown + `[+15 စောင့်] [ပြန်သွားမယ်] [ရောက်ပြီ]` | C |
| Admin bell | escalation + `/requests/:id` link | C |
| Handover | `noShowCount` ကို `delayedCount` နှင့် ခွဲ | C |

---

## 6. Phase ခွဲခြင်း (၄ ဆင့်)

| Phase | အလုပ် | Migration | ခန့်မှန်း |
|---|---|---|---|
| **A** | column ၃ ခု + null လုပ်တဲ့ နေရာ ၄ ခု ပြင် + `CarPanel` record line + API `delay`/`state` + list chip | **column ၃** | 1 ရက် |
| **B** | Web entry — POST/PATCH/DELETE + buttons + permission + audit `newValue` | မလို | 0.5–1 ရက် |
| **C** | No-show — ၁ မိနစ် sweep + driver card + `cancelRequest(origin:'system')` + admin bell | မလို | 1–2 ရက် |
| **D** | Audit API: `newValue` ပြ + `entityId`/`requestId` filter + KPI | မလို | နောက်ပိုင်း |

### Phase A — မြင်ရအောင် + မဖျက်တော့

**null လုပ်တဲ့ နေရာ ၄ ခုလုံး** (တစ်ခု လွတ်ရင် history ပြန်ပျောက်မည်):

| # | ဖိုင် / လိုင်း |
|---|---|
| 1 | `cars.service.ts` L1991–1992 |
| 2 | `cars.service.ts` L2113 |
| 3 | `cars.service.ts` L2201 |
| 4 | `telegram.service.ts` L2156–2161 (Back at Office) |

- နေရာတိုင်းတွင် `{ requesterDelayUntil: null, requesterDelayMinutes: null }` → `{ requesterDelayClearedAt: now() }`
- **ထပ်ဆောင်း (မဖြစ်မနေ):** `requesterDelayUntil: { gt: … }` ပါတဲ့ query ၄ ခု (L666/L749/L950/L1945) တွင် `requesterDelayClearedAt: null` ထည့်
- **ထပ်ဆောင်း ၂:** requester `ရောက်ပြီ` tap / driver `ARRIVED` / kilo → `requesterArrivedAt` (§15)
- **ထပ်ဆောင်း ၃:** ဒရိုင်ဘာ **kilo/Ready** သို့ **Back at Office** ကို `startOdoKm`/`startOdoAt`/`driverBackAtOfficeAt` သတ်မှတ်တဲ့ နေရာတွင်လည်း `clearedAt = now()` — ကား ထွက်ပြီဆိုတာ requester ပါသွားပြီဟု သွယ်ဝိုက် ကောက်ချက် (§14A)
- **မလုပ်ရ:** `effectiveEnd()` (L305) ကို ပြန်ရေးခြင်း — အလုပ်လုပ်ပြီးသား

**Acceptance:** trip ပြီးနောက်လည်း detail page တွင် delay chip ဆက်မြင်၊ `until`/`minutes` DB တွင် ရှိနေ။

### Phase B — Web entry

**Acceptance:** web မှ `+15` → ≤၂ စက္ကန့်အတွင်း chip ပေါ် (SSE)၊ audit `newValue` တွင် `{minutes, until, reason}` ပါ။

### Phase C — No-show / escalation

- `@Cron('0 * * * * *')` sweep — **`waitDeadline` အခြေခံ** (§15)၊ delay tap ရှိ/မရှိ မကြည့်
- ဒရိုင်ဘာ ထံ မေးခွန်း — escalation `dedupeKey` ဖြင့် တစ်ခုသာ
- `LEFT` → **`cancelRequest(origin:'system')`**
- ၁၀ မိနစ် မဖြေ → **admin bell အဆင့်မြှင့်သာ၊ auto-cancel မလုပ်** (§14B)

**Acceptance:** `waitDeadline` ကျော်ပြီး ≤၁ မိနစ်အတွင်း ဒရိုင်ဘာ ထံ မေးခွန်း; `LEFT` ဖြစ်လျှင် request `CANCELLED`; မဖြေလျှင် cancel **မဖြစ်ရ** — admin bell တစ်ခုသာ။

---

## 7. Edge cases

| Case | လုပ်ရမည့်အရာ |
|---|---|
| Delay ကုန်ဆုံးပြီး မရောက် | `EXPIRED` → Phase C escalation |
| Requester ကား မထွက်ခင် ရောက် | `ARRIVED` သို့ `startOdoKm` → `clearedAt`၊ outcome `WAITED` |
| Trip completed/cancelled | `clearedAt = now()`၊ `until`/`minutes` မဖျက် |
| ထပ်ခါ tap | `PATCH` extend၊ cap 120၊ audit row အသစ် |
| Telegram + Web တစ်ချိန်တည်း | server time၊ last-write-wins |
| Trip မစခင် အလွန်စော | `startDate-60min` မတိုင်မီ 400 |
| Driver ၁၀ မိနစ် မဖြေ | admin bell အဆင့်မြှင့် — **auto-cancel မလုပ်** |
| Foreign chat callback | ignore + audit |
| Multiple instances | `dedupeKey` unique + CAS on `clearedAt` |

---

## 8. Test / rollout

- **Unit:** `state` တွက်ချက်မှု (ACTIVE / EXPIRED / CLOSED) — pure function
- **E2E arrival (§14A):** +15 → 16:15 ရောက် → `startOdoKm` → `clearedAt`၊ escalation မဖြစ်
- **E2E no-show LEFT (§14B):** +15 → expiry → ဒရိုင်ဘာ `ပြန်မယ်` → request `CANCELLED` + ကား AVAILABLE
- **E2E no-show no-answer:** +15 → expiry → ၁၀ မိနစ် မဖြေ → **cancel မဖြစ်**၊ admin bell တစ်ခု
- **E2E `verify-tg-car-realbot`:** assign → Ready → ⏰ +15 → expiry → driver card → tap → DB (`until` မပျက်၊ `clearedAt` set) → availability
- **Rollback:** Phase A column nullable မို့ code revert ရုံ
- **Feature flag:** `CAR_NO_SHOW_ENABLED` (Phase C)

---

## 9. ဖိုင်တည်နေရာ (repo root = `/opt/admin`, `fab75aa`)

| လုပ်ငန်း | ဖိုင် |
|---|---|
| Schema/migration | `backend/prisma/schema.prisma` — `CarAssignment` (L1533) |
| Hold အကြောင်းရင်း | `backend/src/cars/overdue.util.ts` — `outOnRoadWhere` |
| Delay သတ်မှတ်ခြင်း (ရှိပြီး) | `backend/src/telegram/telegram.service.ts` ~L2905 |
| Null လုပ်သော နေရာများ | `cars.service.ts` L1991/L2113/L2201 · `telegram.service.ts` L2161 |
| `gt:` query များ | `cars.service.ts` L666/L749/L950/L1945 |
| Sweep/cron | `backend/src/cars/trip-reminders.service.ts` |
| UI | `frontend/src/pages/CarRequests.tsx` (L492/745/778) · RequestDetail |

> ⚠️ ဒေသတွင်း `C:\Admin\ams-work` က Nov 26 snapshot မို့ **ဟောင်း** — implementation ကို `/opt/admin` မှာ လုပ်ပါ။

---

## 10. စွန့်လိုက်တာ (v2 မှ ဖြုတ်)

- ၁၄-column migration (P0)
- `requesterArrivedAt`, `driverWaitMinutes`, `noShowResolution`, `noShowDetectedAt`, `noShowEscalatedAt` columns
- `requesterDelayReason`/`Note`/`Source`/`Count`/`ReportedAt`/`ReportedById` columns → audit `newValue`
- `holdReleasedAt` → `releasedAt`
- `state` ၆ မျိုး → **၃ မျိုး** (ACTIVE / EXPIRED / CLOSED) + `outcome`

## 11. မှီခို

- **Phase C** သည် နည်းပညာအရ **Phase A မလိုပါ** (`until` + `releasedAt` + `driver*At` ရှိပြီး) — ဒါပေမဲ့ history အတွက် A ကို အရင် လုပ်တာ ပိုကောင်း
- **Phase D** သည် A+B+C ၏ audit data ပေါ် မှီသည်

---

## 12. ရည်ရွယ်ချက် ကိုက်ညီမှု ပြန်စစ် (2026-12-07)

| ရည်ရွယ်ချက် | Phase | ကိုက်ညီလား |
|---|---|---|
| Delay ကို detail page တွင် မြင် | A | ✅ |
| History မပျောက် | A | ✅ (column ၃) |
| Web မှ ပြောနိုင် | B | ⚠️ Ready မတိုင်မီ ခွင့်ပြုရန် acceptance ထည့်ရမည် |
| No-show ကို ၁–၂ မိနစ်အတွင်း သိ | C | ✅ |
| ကား ပိတ်နေမှု ရပ် | C | ✅ — ဒါပေမဲ့ "အမြဲ" မဟုတ်၊ `releaseExpired` က ≈endDate+30–45m တွင် လွှတ်တယ် |
| KPI | D | ✅ (audit data အခြေခံ) |

### အတည်ပြုရန် လိုသော ဆုံးဖြတ်ချက်များ

1. ✅ **ဆုံးဖြတ်ပြီ — no-show = `CANCELLED`** (`cancelRequest(origin:'system')`၊ §4.3 တွင် အသေးစိတ်)
2. **Delay ကို Ready မတိုင်မီ ပြောခွင့် ပြုမလား?** — ဒီနေ့ လမ်းကြောင်းက Ready card ပေါ်တွင်သာ ရှိတယ်
3. ✅ **ဆုံးဖြတ်ပြီ — ၁၀ မိနစ် မ‌ဖြေ = admin bell (auto-cancel မ‌လုပ်)** — §14B
4. **Phase C ကို A မတိုင်မီ လုပ်ခွင့်** — နည်းပညာအရ ရနိုင်

### ပြင်ဆင်ချက် (v3 → v3.1)

- §2: ကား "အကန့်အသတ်မဲ့ ပိတ်" ဆိုတာ **မမှန်** — `releaseExpired` (L293) က ≈endDate+30–45 မိနစ်တွင် လွှတ်တယ် → အချိန်တွက်ချက် ထည့်ပြီ
- §4.3: `releaseExpired` ကို "helper" လို့ ခေါ်တာ **မမှန်** — cron method ဖြစ်ပြီး request status ပါ ပြောင်းတယ် → ကိုယ်ပိုင် helper
- §4.3: driver Telegram card အတွက် dedupe ကွက်လပ် ထည့်

---

## 13. Requirement အတည်ပြုချက် (v3.2 — Trip Record)

**ပိုင်ရှိ ရှင်းလင်းချက်:** "Driver Ready လုပ်ပြီးချိန် requester မအားဖြစ်နိုင်တယ် → ဒရိုင်ဘာကို ၁၅ မိနစ် စောင့်ခိုင်းချင်တယ်။ ဒီစောင့်ခိုင်းတာကို **Car trip ရဲ့ Record မှာ** မြင်ချင်တယ်။"

| အချက် | တန်ဖိုး |
|---|---|
| Trigger | ဒရိုင်ဘာ **Ready** (ကား အသင့်ဖြစ်ပြီ) — ယခုလမ်းကြောင်း မှန်ပြီး |
| လုပ်ဆောင်ချက် | requester က "စောင့်ပါ" ကို ရွေး (15/30) → ဒရိုင်ဘာကို ပို့ (✅ ရှိပြီး) |
| **အဓိက လိုအပ်ချက်** | ၎င်းစောင့်ခိုင်းမှုကို **trip record** တွင် အမြဲ မြင်ရ — chip မဟုတ် |

### အကောင်အထည်ဖော် နေရာ (တိကျ)

`frontend/src/components/CarPanel.tsx` — **Acknowledgements block** (~L607–640)၊ ရှိပြီးသား `<AckLine label at by action />` ကို ပြန်သုံး:

| Line | at | by |
|---|---|---|
| Driver Noted | `driverNotedAt` | driver |
| Driver Ready (kilo) | `driverArrivedAt` | driver |
| Driver Back at office (kilo) | `driverBackAtOfficeAt` | driver |
| Department manager ack | `managerAckAt` | manager |
| **⏰ Requester asked to wait 15 min** ← အသစ် | `requesterDelayReportedAt` | requester |

- `CarPanel.tsx` တွင် `requesterDelay` **တစ်ခုမှ မရှိ** (grep = 0) — ဒါက တကယ့် ကွက်လပ်
- `assignment` object တွင် `requesterDelayUntil`/`Minutes` **ပါပြီးသား** (API စစ်ပြီး) → column ၃ ခု + render ရုံ
- ပြီးဆုံးချိန် line ၃ မျိုး:

| အခြေအနေ | ပြသပုံ | ဘာ ဖြစ်လဲ |
|---|---|---|
| requester ရောက် (`ARRIVED` / `startOdoKm`) | `✓ 16:15 requester arrived · waited 7 min` | ဘာ status မှ မပြောင်း |
| ဒရိုင်ဘာ အတည်မပြု၊ trip ပြီး | `✓ 16:23 အထိ စောင့်ခဲ့` | ဘာ status မှ မပြောင်း |
| no-show (`LEFT`) | `✕ မလာခဲ့ — ခရီးစဉ် ပယ်ဖျက်ပြီ` | request `CANCELLED` (§4.3) |
| requester ကိုယ်တိုင် ပယ်ဖျက် | `✕ မလာတော့ဘူး` | `CAR_CANCELLED_BY_REQUESTER` |

### Phase A သို့ ထည့်

1. `requesterDelayReportedAt` column
2. `requesterArrivedAt` column + `POST …/requester-arrived` endpoint (§15)
3. `CarPanel.tsx` — AckLine အသစ် + `ရောက်ပြီ` button
4. null လုပ်တဲ့ နေရာ ၄ ခု → `clearedAt`
5. `gt:` query ၄ ခု → `clearedAt: null`
6. API `delay` object
7. `requesterArrivedAt` ကို **tap နှစ်မျိုးမှသာ** သတ်မှတ် (kilo မဟုတ် — §15)

**Acceptance (အသစ်):** ပြီးသွားတဲ့ trip တစ်ခုကို ပြန်ဖွင့်ရင် CarPanel ရဲ့ Acknowledgements တွင် **"⏰ Requester asked to wait 15 min · 16:08"** ကို အတိတ်ကာလအတိုင်း မြင်ရမည်။

---

## 14. Scenario walkthrough (v3.4)

**စတင်:** 16:08 — ဒရိုင်ဘာ **Ready** နှိပ်၊ requester က `+15` → `until 16:23`၊ ဒရိုင်ဘာ ထံ "၁၅ မိနစ် စောင့်ပါ" ပို့ (ရှိပြီး)။

### A. ၁၅ မိနစ်အတွင်း ရောက်လာတယ် (16:15)

| အချိန် | ဖြစ်ပျက် |
|---|---|
| 16:08 | ဒရိုင်ဘာ **kilo (photo+number) + ✓** → `startOdoKm` + **`driverArrivedAt`** (Ready) |
| 16:08 | requester ထံ "🚗 ကား အသင့်ဖြစ်ပါပြီ" + `⏰15 / ⏰30` card |
| 16:15 | requester ရောက်၊ ကား ထွက် — **စနစ် event မရှိ** (tap မလုပ်ရင်) |
| 16:15 | requester သို့ ဒရိုင်ဘာ `ရောက်ပြီ` tap ရင် → `requesterArrivedAt` |
| 16:23 | deadline ကျော်၊ `requesterArrivedAt` မရှိ → ဒရိုင်ဘာကို မေး (cancel မဖြစ်) |
| 17:00 | Back at Office → request `COMPLETED` |

- **အရေးကြီး:** kilo က **Ready မတိုင်မီ** (16:08) ဖြစ်တယ် — requester ရောက်ချိန် မဟုတ်ပါ → **arrival signal အဖြစ် မသုံးရ**
- trip "start" tap သီးခြား မရှိ — ကား ထွက်တာကို စနစ် မသိ
- ဒါကြောင့် arrival ကို **လူက tap မှသာ** သိ (requester သို့ ဒရိုင်ဘာ)
- Record: `⏰ 16:08 asked to wait 15 min` + `✓ 16:15 requester arrived · waited 7 min`

### B. ၁၅ မိနစ်အတွင်း မရောက် (16:23 ကျော်)

| အချိန် | ဖြစ်ပျက် |
|---|---|
| 16:23 | `until` ကုန် → `EXPIRED` — ကား ပိတ်နေဆဲ |
| 16:23–16:24 | sweep (၁ မိနစ်) → ဒရိုင်ဘာ ထံ `[+15] [ရောက်ပြီ] [ပြန်မယ်]` + admin bell |
| ဒရိုင်ဘာ `+15` | `until 16:38`, `count 2` → ပြန် မေး |
| ဒရိုင်ဘာ `ရောက်ပြီ` | `clearedAt`, trip ဆက် |
| ဒရိုင်ဘာ `ပြန်မယ်` | `cancelRequest(origin:'system')` → `CANCELLED`, ကား AVAILABLE, audit `CAR_NO_SHOW_CANCELLED` |
| 16:33 (၁၀ မိနစ် မဖြေ) | **auto-cancel မလုပ်** — admin bell အဆင့်မြှင့် `CAR_NO_SHOW_UNANSWERED` |
| admin မဆုံးဖြတ်ရင် | `releaseExpired` က endDate+30–45m → ကား လွှတ် (`APPROVED`) |
| requester ကိုယ်တိုင် ပယ် | ချက်ချင်း `CANCELLED` (`CAR_CANCELLED_BY_REQUESTER`) |

- Record: `⏰ 16:08 asked to wait 15 min` + `✕ မလာခဲ့ — ခရီးစဉ် ပယ်ဖျက်ပြီ 16:25`

**v3.3 → v3.4 ပြင်ဆင်ချက်:** ၁၀ မိနစ် မဖြေလျှင် auto-cancel လုပ်မယ့် အစီအစဉ်ကို **ဖြုတ်**လိုက်တယ် — ဒရိုင်ဘာ ကားမောင်းနေလို့ ဖုန်းမကြည့်တာ ဖြစ်နိုင်တယ်။ အဲဒီအချိန် requester ကား ထဲ ရောက်နေရင် trip တစ်ခုလုံး ပျက်မယ်။ **explicit `LEFT`** သို့ **requester ကိုယ်တိုင် ပယ်ဖျက်** မှသာ cancel။

---

## 15. Requester ရောက်/မ‌ရောက် ကို ဘယ်လိုသိမလဲ (v3.5)

### ဒီနေ့ အခြေအနေ — signal လုံးဝ မ‌ရှိ

| မေးခွန်း | ဒီနေ့ ဖြေ |
|---|---|
| 15 မိနစ်အတွင်း ရောက်လား? | **မ‌သိ** — requester "ရောက်ပြီ" ဆိုတဲ့ event စနစ်တွင် မ‌ရှိ |
| မ‌ရောက်ဘူးလား? | **မ‌သိ** — delay ကုန်လို့ ပျောက်သွားတာသာ |
| delay tap မ‌လုပ်ရင်? | **ဘာ escalation မှ မ‌ဖြစ်** — ဒရိုင်ဘာ ကားနဲ့ စောင့်နေတာကို ဘယ်သူမှ မ‌သိ |

သိနိုင်တဲ့ တစ်ခုတည်းသော သွယ်ဝိုက်လက္ခဏာ = ဒရိုင်ဘာ **kilo** / **Back at Office** tap။

### ဖြေရှင်းချက် — **Wait clock** (delay ရှိ/မရှိ မ‌ကြည့်)

```
waitDeadline = requesterDelayUntil            // tap ရှိရင်
               ?? driverArrivedAt + 10 မိနစ်  // tap မ‌လုပ်ရင် (default)
```

- **စ** = ဒရိုင်ဘာ **Ready** (`driverArrivedAt`)
- **ရပ်** = `requesterArrivedAt` · `driverBackAtOfficeAt` · `releasedAt`

### ရောက်ကြောင်း သိတဲ့ လမ်း ၂ ခု

| # | Signal | ဘယ်သူ | `requesterArrivedAt` |
|---|---|---|---|
| 1 | **`ရောက်ပြီ` tap** (Telegram / Web) | requester | တိတိ |
| 2 | driver card **`ရောက်ပြီ`** | ဒရိုင်ဘာ | တိတိ |

> ❌ **kilo photo (`startOdoKm`) ကို arrival signal အဖြစ် မ‌သုံးရ** — kilo က Ready မ‌တိုင်မီ (ကား အသင့်ဖြစ်ချိန်) တွင် သတ်မှတ်ပြီးသား။ v3.5 ရဲ့ signal ၃ ခု ကို v3.6 တွင် ၂ ခု သို့ ပြင်ပြီ။

### မ‌ရောက်ကြောင်း သိတဲ့ လမ်း

`waitDeadline` ကျော်ပြီး ရပ်ကြောင်း signal မ‌ရှိ → sweep → ဒရိုင်ဘာ card + admin bell (Phase C)

- delay tap **ရှိရင်** → deadline = `delay.until` (ဒီနေ့ လမ်းကြောင်း)
- delay tap **မ‌လုပ်ရင်** → deadline = `Ready + 10 မိနစ်` ← **ဒါက အသစ်**

### API အသစ်

```
POST /api/cars/assignments/:id/requester-arrived
```

- Permission: requester (owner) သို့ `cars.assign`
- Effect: `requesterArrivedAt = now()`၊ delay active ဆိုရင် `clearedAt` ပါ၊ audit `CAR_REQUESTER_ARRIVED`၊ SSE publish
- Idempotent: ထပ် နှိပ်ရင် **ပထမ timestamp** ကို မ‌ပြောင်း

### မေးခွန်း ၂ ခုရဲ့ ဖြေ

| မေးခွန်း | ဖြေ |
|---|---|
| «15 မိနစ်အတွင်း ရောက်လာတယ်/မ‌လာဘူး ဘယ်လိုသိမလဲ?» | လမ်း ၂ ခုမှ တစ်ခုခု → `requesterArrivedAt`။ တစ်ခုမှ မ‌ဖြစ်ရင် deadline ကျော်တာနှင့် escalation |
| «delay tap မ‌လုပ်စရာမ‌လိုဘူး၊ ဘယ် flow ရှိလဲ?» | **`Ready + 10 မိနစ်` clock** — tap မ‌လုပ်လည်း escalation ဖြစ်တယ် (ဒီနေ့ မရှိသေးတဲ့ flow) |

> **ဒီအချက်က no-show ကို delay tap ပေါ် မ‌မှီခိုစေပါ။** Delay ဆိုတာ "ထပ်စောင့်ခိုင်း" တာသာ၊ စောင့်ချိန်တိုင်းတာမှုက **Ready** ကတည်းက စတယ်။

---

## 16. Ready → noti/card ပို့ချိန် (v3.6 — ကုဒ်စစ်ပြီး)

| အဆင့် | ကုဒ် | ဘာဖြစ်လဲ |
|---|---|---|
| 1 | `telegram.service.ts` L1305–1336 | ဒရိုင်ဘာ **🚦 Ready** နှိပ် → `startOdoKm` မရှိရင် **kilo အရင် တောင်း** |
| 2 | `handleOdoPhoto` | ဓာတ်ပုံ + ဂဏန်း → "ကိုက်ညီပါသလား? ✓" |
| 3 | `stampStageAfterKilo` L1470–1506 | ✓ → `startOdoKm` + **`driverArrivedAt = now`** → audit `DRIVER_ARRIVED` |
| 4 | L2319–2350 | requester ထံ `CAR_DRIVER_ARRIVED` + TG card `🚗 ကား အသင့်ဖြစ်ပါပြီ` + **`⏰ ၁၅ / ⏰ ၃၀`** (`rlate:15:<id>`) |
| 5 | L2355–2370 | Administration ထံ `🚦 X ready` |

**ဆိုလိုတာ:**

- **Ready = kilo ✓ နှိပ်ချိန် တစ်ခုတည်း** — "Ready နှိပ်" နဲ့ "kilo ပို့" က နှစ်ဆင့် မဟုတ်၊ **kilo က Ready ရဲ့ အရှေ့က အခြေခံ** (kilo gate)
- `driverArrivedAt` နဲ့ `startOdoKm` က **တစ်ချိန်တည်းလောက်** သတ်မှတ်တယ် → **"requester ရောက်မှ kilo ပို့" ဆိုတာ မဟုတ်**
- **trip "start" tap သီးခြား မရှိ** — ကား ထွက်သွားတာကို စနစ်က event အနေနှင့် မမှတ်ပါ
- ဒါကြောင့် requester ရောက်ကြောင်းကို **လူ tap မှသာ** သိနိုင်တယ် (§15 signal ၂ ခု)
