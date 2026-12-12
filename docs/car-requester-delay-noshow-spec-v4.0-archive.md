# CAR Requester Delay & No-Show — Implementation Spec

**Repo:** `/opt/admin` · `main @ fab75aa` · Express/NestJS + Prisma + React (Vite)

---

## 0. ဆုံးဖြတ်ချက် (ဒီ spec ရဲ့ အခြေခံ)

**Requester ရောက်ကြောင်းကို ခြေရာခံမယ် — ဒါပေမဲ့ column အသစ်၊ endpoint အသစ်၊ page အသစ် မလိုအောင် လုပ်မယ်။**

| လုပ်မည် | ဘယ်လို |
|---|---|
| Arrival tap | requester ရဲ့ "🚗 ကား အသင့်" card မှာ button တတိယ တစ်ခု `✅ ရောက်ပြီ` |
| သိမ်းမည့်နေရာ | ရှိပြီးသား `requesterDelayClearedAt` (**write-once**) |
| Column အသစ် | **မလို** (arrival timestamp ကို clearedAt က ကိုယ်စားပြု) |
| Endpoint အသစ် | **မလို** — ရှိပြီးသား delay write endpoint က `action=ARRIVED` ကို လက်ခံ |
| Page အသစ် | **မလို** — Telegram button တစ်ခု + list chip |

**အကြောင်းရင်း — "ခြေရာမခံဘဲ အချိန်အလိုက် escalation သာ" ကို မရွေးတာ:**

1. arrival signal မရှိရင် deadline တိုင်း ဒရိုင်ဘာကို မေးရမယ် — **ကား ထွက်နေတုန်း** မေးတာ noise
2. ဒရိုင်ဘာ မဖြေရင် ၁၀ မိနစ်အကြာ **admin bell မှားထွက်** (requester ကား ထဲ ရောက်နေပြီး)
3. Requester က အဲဒီ card ကို ဖုန်းထဲ ဖွင့်ထားပြီးသား (delay tap လုပ်ခဲ့တဲ့ နေရာ) → button တစ်ခု နှိပ်ရုံ

**Tap မလုပ်ရင် ဘယ်လိုလဲ:** deadline တွင် ဒရိုင်ဘာကို မေးတဲ့ fallback ရှိတယ် (§4) → signal နှစ်လမ်း ရှိတယ်၊ ဘယ်တော့မှ auto-cancel မလုပ်ဘူး။

---

## 1. ရည်ရွယ်ချက်

- ဒရိုင်ဘာ **Ready** လုပ်ပြီးချိန် requester မအားဖြစ်နိုင်တယ် → requester က **"၁၅/၃၀ မိနစ် စောင့်ပါ"** ကို ပြောနိုင်ရမယ်
- စောင့်ခိုင်းမှုကို **car trip record** မှာ **အမြဲ** မြင်ရမယ် (chip မဟုတ်)
- ကား အလကား စောင့်နေတာကို **၁–၂ မိနစ်အတွင်း** သိနိုင်၊ ဘယ်သူမှ မသိတာမျိုး မဖြစ်ရ

---

## 2. ဒီနေ့ ကုဒ်က ဘာပေးပြီးသား (အခြေခံ)

| အချက် | နေရာ |
|---|---|
| ဒရိုင်ဘာ kilo (photo+number) + ✓ → `startOdoKm` + `driverArrivedAt` (**kilo gate**) | `telegram.service.ts` L1305–1336, L1470–1506 |
| requester ထံ "🚗 ကား အသင့်" + `⏰ ၁၅ / ⏰ ၃၀` card (`rlate:<min>:<assignmentId>`) | L2319–2350 |
| tap → `requesterDelayUntil/Minutes` + audit `CAR_REQUESTER_DELAY_REPORTED` + notification `CAR_ETA_SET` | L2849, L2905, L2960 |
| ကား ပိတ်နေမှု အကြောင်းရင်း = `outOnRoadWhere` (`driverArrivedAt != null`) | `cars/overdue.util.ts` |
| `releaseExpired` — endDate+15min နောက် tick တွင် ကား လွှတ် (≈30–45 မိနစ်) | `cars/trip-reminders.service.ts` L293 |
| ရှိပြီးသား ပယ်ဖျက် flow (`releasedAt` + `CANCELLED` + notify + audit) | `cars.service.ts` ~L2160–2215 |

**ကွက်လပ် ၄ ခု (ဒီ spec ဖြေရှင်းမည့်အရာ):**

1. Trip record (CarPanel) တွင် `requesterDelay` **တစ်ခုမှ မပေါ်** → စောင့်ခိုင်းခဲ့တာ မမြင်ရ
2. Chip က `until > now` (future-only) → ကုန်တာနှင့် ပျောက်
3. trip ပြီး/release ချိန်တွင် `requesterDelayUntil/Minutes` ကို **null** လုပ်တယ် → history ပျက်
4. **Tap မလုပ်ရင် escalation လုံးဝ မရှိ** + requester ရောက်ကြောင်း signal မရှိ

---

## 3. Data model — column ၂ ခု

`CarAssignment` (`backend/prisma/schema.prisma`):

| Field | Type | ဘာအတွက် |
|---|---|---|
| `requesterDelayReportedAt` | `DateTime?` | ဘယ်အချိန် တောင်းခံခဲ့ (trip record + list) |
| `requesterDelayClearedAt` | `DateTime?` | စောင့်ဝင်းဒိုး ပိတ်ချိန် — **write-once** |

ရှိပြီးသား: `requesterDelayUntil`, `requesterDelayMinutes`

```sql
ALTER TABLE car_assignments
  ADD COLUMN requester_delay_reported_at timestamptz,
  ADD COLUMN requester_delay_cleared_at  timestamptz;
```

### ၃.၁ state (server တွက်၊ ၃ မျိုး)

| state | အခြေအနေ |
|---|---|
| `ACTIVE` | `until > now` AND `clearedAt IS NULL` AND `releasedAt IS NULL` |
| `EXPIRED` | `until <= now` AND `clearedAt IS NULL` AND `releasedAt IS NULL` |
| `CLOSED` | `clearedAt IS NOT NULL` OR `releasedAt IS NOT NULL` |

`CLOSED` = "စောင့်ဝင်းဒိုး ပိတ်ပြီ" — **"requester ရောက်ပြီ" လို့ မဆိုပါ**။

### ၃.၂ စည်းမျဉ်း

```
active_delay := requesterDelayUntil > now()
                AND requesterDelayClearedAt IS NULL
                AND releasedAt IS NULL

waitDeadline(a) := a.requesterDelayUntil                  // tap ရှိရင်
                   ?? (a.driverArrivedAt + 10 မိနစ်)      // tap မလုပ်ရင်
```

- `requesterDelayClearedAt` — **write-once**: `UPDATE … WHERE requester_delay_cleared_at IS NULL`
- `until`/`minutes` ကို **ဘယ်တော့မှ မဖျက်** (null မလုပ်)

---

## 4. Flow

```
Driver: 🚦 Ready → kilo (photo+number) → ✓
   → driverArrivedAt + startOdoKm  (wait clock စ)
   → requester: "🚗 ကား အသင့်ဖြစ်ပါပြီ"
       [⏰ ၁၅] [⏰ ၃၀] [✅ ရောက်ပြီ]
            │
   ┌────────┴─────────┬─────────────────────────┐
   ⏰15/30            ✅ ရောက်ပြီ              (ဘာမှ မနှိပ်)
   until = now+15    clearedAt = now          deadline = Ready+10
   (clock ရွှေ့)     → CLOSED                 │
   │                 → record ✓ 16:15        │
   └──────────────────────────────────────────┤
                                              ▼
                              deadline ကျော် → sweep (၁ မိနစ်)
                                              │
                        ┌─────────────────────┼──────────────────┐
                   ✅ ရောက်ပြီ            ⏰ +15            🏁 ပြန်မယ်
                   clearedAt            until += 15       cancelRequest(origin:'system')
                   → CLOSED             (ပြန် မေး)        → CANCELLED
                                                             (ဘာမှ မဖြေ → admin bell သာ)
```

### ၄.၁ outcome များ

| ဖြစ်ရပ် | `clearedAt` | request status | trip record |
|---|---|---|---|
| ရောက်ပြီ (tap) | **ရောက်ချိန်** | မပြောင်း | `✓ 16:15 requester arrived · waited 7 min` |
| trip ပြီး (Back at Office) | ပြီးချိန် | `COMPLETED` | `✓ 16:23 အထိ စောင့်ခဲ့` |
| ဒရိုင်ဘာ `ပြန်မယ်` | ပယ်ချိန် | **`CANCELLED`** | `✕ မလာခဲ့ — ခရီးစဉ် ပယ်ဖျက်ပြီ` |
| ဘာမှ မဖြေ | null | မပြောင်း | `⏰ စောင့်နေဆဲ` (အနီ) |

---

## 5. API

### ၅.၁ Read — `delay` object

`GET /api/requests/:id`, `GET /api/cars/requests/:id`:

```json
"delay": {
  "reportedAt": "2026-12-07T09:38:24Z",   // column
  "minutes": 15,                           // column
  "until": "2026-12-07T09:53:24Z",         // column
  "clearedAt": null,                       // column
  "state": "ACTIVE | EXPIRED | CLOSED",
  "reportedBy": {"fullName": "…"},         // audit (detail တွင်သာ)
  "reportedVia": "TELEGRAM | WEB",
  "reason": "TRAFFIC", "count": 1
}
```

`assignment` object တွင် `requesterDelayUntil/Minutes` ပါပြီးသား — `CarPanel` က ဒါကို တိုက်ရိုက် သုံးနိုင်တယ်။

### ၅.၂ Write

```
POST   /api/cars/assignments/:id/requester-delay     {minutes, reason?, note?}
PATCH  /api/cars/assignments/:id/requester-delay     {minutes}
DELETE /api/cars/assignments/:id/requester-delay
POST   /api/cars/assignments/:id/no-show             {action: ARRIVED|WAIT_EXTEND|LEFT, minutes?}
```

- `minutes` allowlist `10|15|30|45|60`၊ cap 120
- `until` ကို **server က တွက်** (client time မယုံ)
- Permission: requester (owner) + `cars.assign` ရှိသူ၊ driver မရ
- `action=ARRIVED` → `clearedAt = now()` (write-once) + audit `CAR_REQUESTER_ARRIVED`
- `action=LEFT` → `cancelRequest(origin:'system')` (L2160–2215 ကို ပြန်သုံး) + audit `CAR_NO_SHOW_CANCELLED`
- Telegram နှင့် web က **service method တစ်ခုတည်း** ကို ခေါ်ရမယ် (logic ၂ ခု မခွဲ)
- SSE publish: ရှိပြီးသား `assignment.updated` pattern

---

## 6. UI

### ၆.၁ Trip record — `frontend/src/components/CarPanel.tsx`

ရှိပြီးသား **Acknowledgements** block (`AckLine`) တွင် line တစ်ခု ထပ်ထည့်:

```
Driver Noted                    16:04  Kyaw Kyaw
Driver Ready (kilo)             16:08  Kyaw Kyaw
⏰ Requester asked to wait 15 min  16:08  Salai Thant   (until 16:23)
✓ Requester arrived             16:15                 (waited 7 min)
Driver Back at office (kilo)    …
```

| state | ပြသပုံ |
|---|---|
| ACTIVE | `⏰ … wait 15 min` + amber + countdown |
| EXPIRED | `🔴 16:23 ကျော် — မရောက်သေး` |
| CLOSED (arrived) | `✓ 16:15 requester arrived` |
| CLOSED (trip ပြီး) | `✓ 16:23 အထိ စောင့်ခဲ့` |
| CLOSED (no-show) | `✕ မလာခဲ့ — ခရီးစဉ် ပယ်ဖျက်ပြီ` |

### ၆.၂ အခြား

| နေရာ | ပြသပုံ |
|---|---|
| `CarRequests.tsx` list row | `+15m` / `late!` chip (state > ACTIVE) + `delay=active` filter |
| Detail action bar | `+15` `+30` `မလာတော့ဘူး` (Phase B) |
| Telegram (requester) | `[⏰ ၁၅] [⏰ ၃၀] [✅ ရောက်ပြီ]` |
| Telegram (driver, deadline) | `[✅ ရောက်ပြီ] [⏰ +15] [🏁 ပြန်မယ်]` |
| Admin bell | escalation + `/requests/:id` link |

---

## 7. အလုပ် စာရင်း

### Phase A — မြင်ရအောင် + history မပျက်ရ (column ၂၊ migration ၁)

1. Migration: column ၂ ခု (nullable၊ backfill မလို၊ rollback လွယ်)
2. **null လုပ်တဲ့ နေရာ ၄ ခု** → `{ requesterDelayClearedAt: now() }` (write-once)

   | # | ဖိုင် / လိုင်း |
   |---|---|
   | 1 | `cars.service.ts` L1991–1992 |
   | 2 | `cars.service.ts` L2113 |
   | 3 | `cars.service.ts` L2201 |
   | 4 | `telegram.service.ts` L2156–2161 (Back at Office) |

3. **`gt:` query ၄ ခု** (`cars.service.ts` L666/L749/L950/L1945) တွင် `requesterDelayClearedAt: null` ထည့်
4. `delay` object + `state` (server တွက်)
5. `CarPanel.tsx` — AckLine အသစ် (§6.1)
6. List chip — state အခြေခံ (future-only မဖြစ်တော့)
7. Telegram card တွင် `✅ ရောက်ပြီ` button → `action=ARRIVED`

**Acceptance:** ပြီးသွားတဲ့ trip ပြန်ဖွင့်ရင် `⏰ Requester asked to wait 15 min · 16:08` ကို အမြဲ မြင်ရ။ ရောက်ခဲ့ရင် `✓ 16:15 arrived · waited 7 min` ပါ။

### Phase B — Web entry (schema မလို)

`POST/PATCH/DELETE` + buttons + permission + audit `newValue {minutes, until, reason, source}` (L2960 handler ကို ချဲ့)

**Acceptance:** web မှ `+15` → ≤၂ စက္ကန့်အတွင်း panel ပြောင်း (SSE)၊ audit တွင် payload ပါ။

### Phase C — Escalation (schema မလို)

1. `@Cron('0 * * * * *')` sweep (`trip-reminders.service.ts`)
2. where: `driverArrivedAt != null` · `requesterDelayClearedAt IS NULL` · `driverBackAtOfficeAt IS NULL` · `releasedAt IS NULL` · `request.status = 'IN_PROGRESS'` · `waitDeadline <= now`
3. ဒရိုင်ဘာ ထံ card + admin bell — idempotency `dedupeKey = car-noshow:{assignmentId}:{waitDeadlineISO}` (`@unique`, `createMany skipDuplicates`)
4. ဒရိုင်ဘာ card က notification row မဟုတ် → audit `CAR_NO_SHOW_ESCALATED` ရှိ/မရှိ စစ်ပြီး ပို့
5. `LEFT` → `cancelRequest(origin:'system')`
6. **၁၀ မိနစ် မဖြေ → auto-cancel မလုပ်** → admin bell အဆင့်မြှင့်
7. `startOdoKm`/`startOdoAt` ကို **guard အဖြစ် မသုံးရ** (Ready တင်ချိန်တွင် သတ်မှတ်ပြီးသား)

**Acceptance:** deadline ကျော်ပြီး ≤၁ မိနစ်အတွင်း ဒရိုင်ဘာ ထံ message; `LEFT` → `CANCELLED` + ကား AVAILABLE + audit တစ်ခုသာ; မဖြေ → cancel **မဖြစ်ရ**၊ bell တစ်ခုသာ။

---

## 8. Edge cases

| Case | လုပ်ရမည့်အရာ |
|---|---|
| Tap မလုပ်ဘဲ requester ရောက် | deadline တွင် ဒရိုင်ဘာကို မေး → `✅ ရောက်ပြီ` → `clearedAt` |
| နှစ်ကြိမ် tap (TG + Web) | `clearedAt` write-once → ပထမ timestamp ကျန် |
| Trip ပြီး/release | `clearedAt = now()` (ရှိပြီးသားဆို မထိ)၊ `until`/`minutes` မဖျက် |
| Requester ကိုယ်တိုင် ပယ် | ရှိပြီးသား `CAR_CANCELLED_BY_REQUESTER` |
| ဒရိုင်ဘာ ၁၀ မိနစ် မဖြေ | admin bell သာ — **auto-cancel မလုပ်** |
| Admin မဆုံးဖြတ် | `releaseExpired` က endDate+30–45 မိနစ်တွင် ကား လွှတ် |
| Foreign chat callback | ignore + audit (ရှိပြီးသား `telegramChatId !== fromChatId` pattern) |
| Multiple instances | `dedupeKey` unique + `clearedAt` CAS |
| Trip မစခင် အလွန်စော | `startDate-60min` မတိုင်မီ 400 |

---

## 9. ဖိုင်များ

| လုပ်ငန်း | ဖိုင် |
|---|---|
| Schema/migration | `backend/prisma/schema.prisma` — `CarAssignment` (L1533) |
| Hold အကြောင်းရင်း | `backend/src/cars/overdue.util.ts` — `outOnRoadWhere` |
| Delay set/tap | `backend/src/telegram/telegram.service.ts` L2849/L2905/L2960 |
| Ready card + buttons | `telegram.service.ts` L2319–2350 |
| Null လုပ်တဲ့ နေရာ | `cars.service.ts` L1991/L2113/L2201 · `telegram.service.ts` L2161 |
| `gt:` query | `cars.service.ts` L666/L749/L950/L1945 |
| Escalation sweep | `backend/src/cars/trip-reminders.service.ts` |
| ပယ်ဖျက် flow | `cars.service.ts` ~L2160–2215 |
| UI | `frontend/src/components/CarPanel.tsx` (Acknowledgements) · `frontend/src/pages/CarRequests.tsx` |

---

## 10. မလုပ်တာ (out of scope)

- Requester arrival အတွက် column/endpoint/page အသစ်
- GPS / geofence ဖြင့် ရောက်ကြောင်း စစ်ဆေးခြင်း
- Delay ကို ကားဝင်းဒိုး/conflict ထဲ ထည့်တွက်ခြင်း (`effectiveEnd()` ကို မထိ)
- ကား အလိုအလျောက် ပြန်ခွဲဝေခြင်း (`APPROVED` re-queue)
- KPI dashboard (audit data ရှိပြီးသားမို့ နောက်မှ)
