# CAR Requester Delay — Final Implementation Spec

**v5.0** · Repo `/opt/admin` · snapshot `main @ fab75aa` · NestJS + Prisma + React (Vite)

---

## 0. ဆုံးဖြတ်ချက်

**Timer မ‌လို၊ state machine မ‌လို၊ column မ‌လို။ ရှိပြီးသား column ၂ ခု၊ ရှိပြီးသား webhook နှင့် endpoint ၁ ခုဖြင့် ပြီးစီးမည်။**

| အရာ | အတိုင်းအတာ |
|---|---|
| Column အသစ် | **0** |
| Migration | **1** — enum value တစ်ခုသာ (`CAR_NO_SHOW`)၊ table/column မ‌ပါ |
| Endpoint အသစ် | **1** — `POST /cars/requests/:requestId/requester-delay` (§၆.５၊ requester ကိုယ်တိုင် web မှ နှိပ်ရန်) |
| Callback အသစ် | **1** (`drvnoshow:<assignmentId>`) |
| Page / route အသစ် | **0** |
| ပြောင်းမည့် ဖိုင် | **6** — `cars.service.ts`, `cars.controller.ts`, `telegram.service.ts`, `CarPanel.tsx`, `NotificationBell.tsx`, `schema.prisma` + migration ၁ |

လုပ်ငန်း ၄ ခု —

1. **Record ကို မ‌ဖျက်** — trip ပြီးချိန် `requesterDelayUntil/Minutes` ကို null လုပ်နေတာ ရပ် (နေရာ ၃ ခု)
2. **မြင်ရအောင်** — `CarPanel` trip record တွင် `⏰ Requester asked to wait` line အမြဲ ပြ
3. **သိရအောင်** — ဒရိုင်ဘာ ထံ `⚠️ Requester မ‌လာဘူး` ခလုတ် → admin bell + audit (status မ‌ပြောင်း)
4. **Telegram မ‌ရှိသူလည်း ပြောနိုင်ရအောင်** — Detail တွင် requester ကိုယ်တိုင် `[⏰ ၁၅] [⏰ ၃၀]` (§၆.５)

---

## 1. ပြဿနာ — ဒီနေ့ တကယ် ရှိတာ ၃ ခု

| # | ပြဿနာ | သက်ရောက်မှု |
|---|---|---|
| 1 | `CarPanel.tsx` တွင် `requesterDelay` **တစ်ခုမှ မ‌ပေါ်** | စောင့်ခိုင်းခဲ့တာ trip record မှာ လုံးဝ မ‌မြင် |
| 2 | Trip ပြီး/release/cancel ချိန် `until`/`minutes` ကို **null** လုပ် | history ပျက် — "ဘယ်တုန်းက ဘယ်လောက် စောင့်ခိုင်းခဲ့" ပြန်မ‌ကြည့်နိုင် |
| 3 | Requester မ‌လာတဲ့အခါ **ဒရိုင်ဘာ့ထံ ဘာခလုတ်မှ မ‌ရှိ** | ဒရိုင်ဘာ ကားထဲ စောင့်နေရင်း ဖုန်းဆက်ရ / ဘယ်သူမှ မ‌သိ |

**ဒီနေ့ ပြီးသားဖြစ်နေတာ (မ‌ထပ်လုပ်စရာ):**

- Requester က `⏰ ၁၅ / ⏰ ၃၀` နှိပ်လို့ ရပြီး → `requesterDelayUntil/Minutes` သိမ်း + ဒရိုင်ဘာကို စောင့်ခိုင်း + admin bell (`CAR_ETA_SET`) + audit `CAR_REQUESTER_DELAY_REPORTED` — **အားလုံး ရှိပြီး**
- `effectiveEnd()` က delay ကို ယူပြီး availability/assign/reassign/clash အားလုံး စစ်ပြီး

ဒါကြောင့် **"စောင့်ခိုင်း" requirement က ပြီးသား**။ ကွက်လပ်က **"မြင်ရ / သိရ"** သာ။

**ကွက်လပ်တစ်ခု ကျန်တယ်:** `rlate` ခလုတ်က **Telegram chat ရှိမှ** ရတယ် (L2330) — `telegramChatId` မ‌ရှိတဲ့ requester က delay ကို လုံးဝ ပြောနိုင်ခြင်း မ‌ရှိ → §၆.၅ တွင် web လမ်း ထည့်မည်။

---

## 2. အခြေခံ — ရှိပြီးသား column ၂ ခု

`CarAssignment` (`backend/prisma/schema.prisma` L1554, L1556):

| Field | Type | သဘောတူ |
|---|---|---|
| `requesterDelayUntil` | `DateTime?` | စောင့်ရမည့် အချိန် |
| `requesterDelayMinutes` | `Int?` | ဘယ်နှ မိနစ် တောင်းခံခဲ့ |

**ထပ်ထည့်စရာ မ‌ရှိ။** လိုအပ်တဲ့ တန်ဖိုးအားလုံး ဒီနှစ်ခုထဲက ဆင်းသက်နိုင်:

```
requestedAt ≈ requesterDelayUntil − requesterDelayMinutes
state := releasedAt != null      → CLOSED
         else until > now        → ACTIVE
         else                    → EXPIRED
waited  := releasedAt − requestedAt   (releasedAt ရှိရင်)
```

`reportedBy`/`reason` လိုရင် audit `CAR_REQUESTER_DELAY_REPORTED` ရဲ့ `newValue` မှာ ရှိပြီးသား (recordId = requestId) — column မ‌လို။

---

## 3. မ‌လုပ်တာ (ဒီ spec က ဖြုတ်ထားတာ)

| ဖြုတ်တာ | အကြောင်း |
|---|---|
| `requesterDelayReportedAt` / `requesterDelayClearedAt` column | `until − minutes` က လုံလောက် |
| `requesterArrivedAt` / `✅ ရောက်ပြီ` tap | `clearedAt` မ‌ရှိတော့ arrival ကို ယုံကြည်စွာ မ‌ခွဲနိုင် — "record မြင်" ဆိုတဲ့ ရည်မှန်းချက်ကို မ‌ထိခိုက် |
| `waitDeadline` / escalation cron / `dedupeKey` | timer မ‌လို — လူ (ဒရိုင်ဘာ) က sensor |
| auto-cancel / auto-APPROVED | ကား ထွက်နေတဲ့ trip ကို စနစ်က မ‌ပယ်ရ |
| `delay` object အသစ် (read DTO) | `assignment` object တွင် column ၂ ခု ပါပြီးသား — ထပ်ထည့်ရင် နှစ်ကြိမ် ဖြစ်မယ် (web **write** endpoint ၁ ခုကို §၆.၈ တွင် ထည့်မည်) |
| `gt:` query များတွင် `clearedAt: null` ထည့်ခြင်း | `clearedAt` မ‌ရှိတော့ |

---

## 4. Patch 1 — Record ကို မ‌ဖျက် (null write ၃ နေရာ ဖြုတ်)

`grep -n "requesterDelayUntil: null"` → **နေရာ ၆ ခု** ရှိတယ်။ အားလုံး ဖြုတ်လို့ **မ‌ရ**။

| # | နေရာ | ဒီနေ့ | ဆုံးဖြတ်ချက် | အကြောင်း |
|---|---|---|---|---|
| 1 | `cars.service.ts` L1991–1992 (reassign — row ကို ကား/ဒရိုင်ဘာ အသစ်သို့ ပြန်ရေး) | null | **ထားမည်** | စောင့်ခိုင်းမှုက ကား+ဒရိုင်ဘာ **အတိတ်** ပိုင်ဆိုင်မှု — row အသစ်အတွက် မ‌သက်ဆိုင် |
| 2 | `cars.service.ts` L2113 (release → request ကို `APPROVED` ပြန်) | null | **ထားမည်** | `APPROVED` ကို `overlaps()`/`assign()` က စစ်တယ် → stale `until` က ကားကို ဆက်ပိတ်ထား |
| 3 | `cars.service.ts` L2201 (cancel → `CANCELLED`) | null | **ဖြုတ်မည်** | `CANCELLED` ကို query လုံးဝ မ‌စစ် → ဖျက်စရာ မ‌လို |
| 4 | `cars.service.ts` L2736 (`completeTrip`) | null | **ဖြုတ်မည်** | → `COMPLETED`; **အဓိက ကွက်လပ်** |
| 5 | `cars.service.ts` L2860–2861 (manual close — return km ဖြင့် ပိတ်) | null | **ဖြုတ်မည်** | → `COMPLETED`; record ကျန် |
| 6 | `telegram.service.ts` L2161 (Back at Office) | null | **ထားမည်** | `releasedAt` set ဖြစ်ပေမဲ့ request က `IN_PROGRESS` ကျန်နိုင် → stale `until` က conflict window ကို ဆွဲထား |

### ဘာကြောင့် ၃ နေရာ ဖြုတ်လို့ ဘေး မ‌ဖြစ်တာ

`requesterDelayUntil` ကို ဖတ်တဲ့ နေရာ ၄ ခု (`gt:` query) အားလုံး **active status** ကို စစ်ပြီးသား:

| query | status filter |
|---|---|
| L666 `overlaps()` | `SUBMITTED, PENDING_APPROVAL, APPROVED, IN_PROGRESS` |
| L749 `driverClash()` | `IN_PROGRESS` + `assignment.releasedAt: null` |
| L950 `assign()` conflict | `SUBMITTED … IN_PROGRESS` |
| L1945 reassign conflict | `activeStates` |

`COMPLETED` / `CANCELLED` request က ဘယ်တစ်ခုမှာ မ‌ပါ → ဖျက်ထားတဲ့ row ရဲ့ တန်ဖိုးကို ဘယ်သူမှ မ‌ဖတ်။
`assertVehicleNotHeld()` က `outOnRoadWhere` (releasedAt / driverArrivedAt) ကိုသာ ကြည့် — delay မ‌ပါ။

### Patch

```
cars.service.ts L2201   : data: { releasedAt: new Date(), estimatedReturnAt: null }
cars.service.ts L2736   : data: { releasedAt: new Date(), estimatedReturnAt: null }
cars.service.ts L2860–61: data: { endOdoKm, endOdoAt, releasedAt, estimatedReturnAt: null, ... }
```

`estimatedReturnAt: null` ကို မ‌ထိရ — အဲဒါက ကားလွတ်မှု အတွက် လိုတာ။ `requesterDelay*` နှစ်ကြောင်းသာ ဖြုတ်။
မှတ်ချက် (L2860) — `// the ride is over — a requester wait can no longer hold the car` ဆိုတဲ့ comment ကိုပါ ဖြုတ်/ပြင် (အခု အမှန် မ‌ဟုတ်တော့)။

---

## 5. Patch 2 — CarPanel trip record line

`frontend/src/components/CarPanel.tsx` — ရှိပြီးသား **Acknowledgements** block (`AckLine`, L610–640; row builder L1240–1265) တွင် line တစ်ခု ထပ်:

```
Driver Noted                     16:04  Kyaw Kyaw
Driver Ready (kilo)              16:08  Kyaw Kyaw
⏰ Requester asked to wait 15 min  16:08              until 16:23
Driver Back at office (kilo)     …
```

**အခြေအနေ ၃ မျိုး (render-only):**

| state | ပြသပုံ |
|---|---|
| `until > now` | `⏰ Requester asked to wait 15 min` · `until 16:23` · amber |
| `until <= now` | `🔴 16:23 ကျော်ပြီ — မ‌ရောက်သေး` · red |
| `releasedAt != null` + driver `✅` stamp ရှိ | `✓ Asked 15 min · promised by 16:23 · arrived 16:31 (8 min late) · car released 18:00` · muted |
| `releasedAt != null` + stamp မ‌ရှိ | `✓ Asked 15 min · promised by 16:23 · no arrival recorded · car released 18:00 · 112 min after the ask` · muted |

> **မှတ်ချက် (Patch 5):** ၁၆:၂၃ ဆိုတာ *ကတိပေးချိန်* သာ — ရောက်ချိန် မ‌ဟုတ်။ ရောက်ချိန်ကို ဒရိုင်ဘာ နှိပ်တဲ့ `✅ Requester ရောက်ပြီ` က stamp လုပ်တယ် (§12)။ stamp မ‌ရှိရင် line က `no arrival recorded` လို့ တိုက်ရိုက် ပြောတယ်။

**လိုအပ်ချက်:** `CarPanel` ရဲ့ assignment type (L45–60 အနီး) တွင် `requesterDelayUntil?: string | null` နှင့် `requesterDelayMinutes?: number | null` ထည့် (API က `assignment` object တွင် ပါပြီးသား; type မှာ မ‌ပါလို့သာ ထည့်တာ)။

**List chip** (`frontend/src/pages/CarRequests.tsx`): လက်ရှိ `until > now` (future-only) ကို မ‌ထိ — list က "အခု စောင့်နေတာ" ကို ပြဖို့ ဖြစ်တာမို့ မှန်ပြီး။ **ဘာမှ မ‌ပြောင်း။**

---

## 6. Patch 3 — ဒရိုင်ဘာ ခလုတ် `⚠️ Requester မ‌လာဘူး`

### ၆.၁ ခလုတ် ထည့်မည့်နေရာ

`telegram.service.ts` `handleRequesterDelay()` — ဒရိုင်ဘာထံ ပို့တဲ့ "တောင်းခံသူ N မိနစ် နောက်ကျမည်" message (L2907–2914) တွင် keyboard ထည့်:

```ts
reply_markup: {
  inline_keyboard: [[
    { text: '⚠️ Requester မ‌လာဘူး', callback_data: `drvnoshow:${assignmentId}` },
  ]],
},
```

ဒရိုင်ဘာက အဲဒီ message ကို စောင့်နေတဲ့ ဖုန်းထဲ ဖွင့်ထားပြီးသား → နှိပ်ရုံ။ **ဒါက ခလုတ် ထည့်ရာ တစ်ခုတည်း** (§၆.၈ ကို ကြည့်)။

### ၆.၂ Router

L363 အနီး `rlate:` ရှေ့တွင်:

```ts
if (u.callback_query.data.startsWith('drvnoshow:')) {
  return this.handleDriverNoShow(u.callback_query.data, fromChatId, callbackId, u.callback_query.message?.message_id);
}
```

### ၆.၃ Handler (အသစ် ~၅၅ လိုင်း, `handleRequesterDelay` အောက်)

```
private async handleDriverNoShow(data, fromChatId, callbackId, tappedMessageId?) {

  1. assignmentId = data.split(':')[1]
     findUnique({ where:{id}, include:{ driver:true, vehicle:true, request:{ select:{id, docNumber, status, requesterId,
                       requester:{ select:{ fullName:true } } } } } })
     → null  : 'ခရီးစဉ် တာဝန်ပေးမှု မ‌တွေ့ပါ'

  2. SECURITY — ဒရိုင်ဘာ့ကိုယ်တိုင် မ‌ဟုတ်ရင် ငြင်း:
     a.driver?.telegramChatId !== fromChatId → 'ခွင့်ပြုချက် မ‌ရှိပါ'

  3. GUARD — ပြီးသွားရင် ငြင်း:
     a.releasedAt || a.driverBackAtOfficeAt || a.request.status !== 'IN_PROGRESS'
       → 'ခရီးစဉ် ပြီးသွားပါပြီ'

  4. GUARD — စောင့်ခိုင်းမှု မ‌ရှိရင် ငြင်း:
     !a.requesterDelayUntil → 'ဒီခရီးစဉ်မှာ စောင့်ခိုင်းမှု မ‌ရှိပါ'

  5. IDEMPOTENT — `AuditService` တွင် read method မ‌ရှိ (log() သာ) → prisma ကို တိုက်ရိုက်:
     const last = await this.prisma.auditLog.findFirst({
       where: { action: 'CAR_NO_SHOW_FLAGGED', recordId: a.request.id },
       orderBy: { createdAt: 'desc' }, select: { newValue: true },
     });
     const flagged = (last?.newValue as { assignmentId?: string } | null)?.assignmentId === assignmentId;
       → ရှိရင် 'မှတ်တမ်းတင်ပြီးသား' (ထပ်နှိပ်လို့ ထပ်ပို့ မ‌ဖြစ်ရ)
     (JSON path filter / Postgres JSON operator မ‌လို — row တစ်ခုသာ ဖတ်ပြီး JS မှာ နှိုင်းယှဉ်၊ version-independent)

  6. ADMIN BELL — usersWithPermissions(['cars.assign']).catch(()=>[]):
     notification.createMany + mirrorToUser (ရှိပြီးသား pattern, L2920–2943 အတိုင်း)
       type  : 'CAR_NO_SHOW'        // enum အသစ် — §၆.၄ migration
       title : `⚠️ Requester မ‌လာဘူး — ${doc}`
       body  : `${driver} က စောင့်နေရင်း ${who} မ‌ရောက်ကြောင်း အသိပေးတယ် · စောင့်ဆုံးချိန် ${fmtTime(until)}
                — ဆုံးဖြတ်ရန်: ဆက်စောင့် / ခရီးစဉ် ပယ်ဖျက်`
       link  : `/requests/${a.request.id}`

  7. AUDIT:
     audit.log({ action:'CAR_NO_SHOW_FLAGGED', module:'CARS', recordId:a.request.id,
                 username:'driver-telegram',
                 newValue:{ assignmentId, driverId, docNumber:doc, requesterDelayUntil: until.toISOString(),
                            minutes: a.requesterDelayMinutes, chatId: fromChatId, source:'telegram-driver' } })

  8. TAPPED CARD — ခလုတ် ဖြုတ် (ထပ်နှိပ် မ‌ရ):
     editMessageText(… '⚠️ Administration ကို အသိပေးပြီး — ဒီနေရာမှာ စောင့်နေပါ')

  9. answerCallbackQuery: '⚠️ Administration ကို အသိပေးလိုက်ပြီ'
}
```

**ဒီ handler က ဘာမှ မ‌ပြောင်း:** request status မ‌ပြောင်း, assignment မ‌ထိ, cancel မ‌လုပ်, notification `type` အသစ် မ‌လို။
**ဆုံးဖြတ်ချက်က Administration ဆီမှာ** (ရှိပြီးသား `cancelRequest()` / manual close ဖြင့်)။

### ၆.၄ Enum + migration (`CAR_ETA_SET` မ‌သုံးရ)

**ဆုံးဖြတ်ချက် — `CAR_NO_SHOW` enum value အသစ် ထည့်မည်။**

| ရွေးချယ်မှု | ကုန်ကျစရိတ် | ဆိုးကျိုး |
|---|---|---|
| `CAR_ETA_SET` ပြန်သုံး | ၀ | **အဓိပ္ပာယ် မကိုက်** — `CAR_ETA_SET` က ဒရိုင်ဘာ ကိုယ်တိုင် ပြောတဲ့ ETA (L2381, L2413, telegram L2925)။ bell မှာ type အလိုက် filter/count လုပ်ရင် "ETA set" အရေအတွက် မှားမယ်၊ audit action နှစ်မျိုး ရောမယ် |
| **`CAR_NO_SHOW` အသစ်** | migration ၁ ကြောင်း + `TYPE_META` ၁ လိုင်း | မ‌ရှိ — additive၊ backfill မ‌လို၊ column မ‌ပါ |

**အကြောင်းရင်း:**

1. Repo ရဲ့ ရှိပြီးသား စည်းမျဉ်း = **event တစ်ခုလျှင် type တစ်ခု** — `LICENSE_EXPIRY`, `WINDOW_ENDING`, `TELEGRAM_JOIN_REQUESTED`, `SUPPLY_*`, `FERRY_STARTED`, `FERRY_START_STALLED` အားလုံး `ALTER TYPE … ADD VALUE` ဖြင့် ထည့်ခဲ့တာ
2. Frontend က string-based (`TYPE_META[type] || { icon:'bell' }`) → type အသစ်က ဘာ မ‌ချိုးဘူး
3. No-show က **လူက ဆုံးဖြတ်ရမည့် အခြေအနေ** — ETA နှင့် ရော မ‌ရမယ်

**Schema** (`backend/prisma/schema.prisma` L315 `enum NotificationType`) — `CAR_ETA_SET` အောက်:

```prisma
  /// the driver reports the requester never showed up at the pickup point
  CAR_NO_SHOW
```

**Migration** `backend/prisma/migrations/20261207150000_car_no_show_notification/migration.sql`:

```sql
-- Requester never showed up (driver ⚠️ button on the "N min late" message).
-- Enum value only — additive, no column, no backfill.
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_NO_SHOW';
```

- `ADD VALUE` ကို transaction ထဲ မ‌သုံးရင် ပြဿနာ မ‌ရှိ — repo တွင် precedent ၆ ခု ရှိပြီး (`00000000000019`, `…43`, `…80`, `…85`, `20261201120000_ferry_trips`) အားလုံး အတူတူ ဖြစ်တယ်
- deploy: `npx prisma migrate deploy` (dev တွင် `migrate dev --name car_no_show_notification`)
- migration ပြီးမှ `npx prisma generate` (typed `NotificationType` ရဖို့)

**Frontend** (`frontend/src/components/NotificationBell.tsx` `TYPE_META`, L19–54) — ၁ လိုင်း:

```ts
  CAR_NO_SHOW: { icon: 'bell', cls: 'bg-red-100 text-red-600' },
```

မ‌ထည့်လည်း ရ (default `bell` + grey ကျမယ်) — ဒါပေမဲ့ အနီရောင် ဖြစ်သင့်တဲ့ alert မို့ ထည့်ပါ။

### ၆.၅ Web entry — requester ကိုယ်တိုင် (Telegram မ‌ရှိရင်)

**ဆုံးဖြတ်ချက်: ထည့်မည်** — endpoint ၁ ခု၊ column ၀၊ cron ၀။

**ဘာကြောင့် (ကွက်လပ်က ရှိတဲ့ နေရာ):**

1. `rlate` ခလုတ်က **Telegram chat ရှိမှ** (L2330 `if (requesterChat)`)။ `telegramChatId` မ‌ရှိရင် requester က in-app `CAR_DRIVER_ARRIVED` သာ ရ — **delay ပြောရန် လမ်း လုံးဝ မ‌ရှိ**
2. ဒါဆို `requesterDelayUntil` မ‌ပြည့် → `effectiveEnd()` မ‌ဆွဲ → conflict check အားလုံး ကား လွတ်ဟု ယူဆ → **ဒရိုင်ဘာ စောင့်နေတာ ဘယ်သူမှ မ‌သိ** (ဒါက မူလ တိုင်ကြားချက်ရဲ့ အူတိုင်)
3. Telegram မ‌ချိတ်ထားတဲ့ ဝန်ထမ်း တကယ် ရှိနိုင် — ကုဒ်ကိုယ်တိုင် `telegramChatId` မ‌ရှိမှုကို ကိုင်တွယ်ထားတယ် (L1104 "the assignment never receives the trip card")

**ဒီဇိုင်း (က်ဥ်း၊ ထိန်းချုပ်):**

- **Endpoint ၁ ခု** — `POST /cars/requests/:requestId/requester-delay` `{ minutes: 15 | 30 }` (cap 120)
  - `@UseGuards(JwtAuthGuard)` သာ၊ `@RequirePermissions` မ‌ထည့်ရ (owner ကိုယ်တိုင် ခေါ်)
  - **Owner check ကို service ထဲ မ‌ဖြစ်မ‌နေ ထည့်ရ** — `request.requesterId !== actor.userId` → 403။ ဒီ guard မ‌ပါလို့ finance account က တစ်ဖက်လူ trip ကို 201 ရခဲ့ဖူးတယ် (eta endpoint ရဲ့ comment L278–281)
- **Logic တစ်ခုတည်း** — `telegram.service.ts` ရဲ့ `handleRequesterDelay` body ကို `applyRequesterDelay(requestId, minutes, actor)` **public** method အဖြစ် ထုတ်:
  - Telegram handler က chat-check ပြီး ခေါ် (`actor.username = 'requester-telegram'`, `source:'telegram'`)
  - Controller က JWT actor နှင့် ခေါ် (`source:'web'`) → column write + driver message + admin bell + audit အားလုံး အတူတူ
- **Cycle မ‌ဖြစ်ရ** — `CarsController` သည် `TelegramService` ကို **ရှိပြီးသား inject** လုပ်ထားတယ် (L96) → controller → telegram method။ service-to-service ခေါ်ဆိုမှု မ‌လို (Cycle ရှောင်ရန် `etaRef` pattern ကို မ‌လိုအပ်)
- **UI** — `CarPanel` (RequestDetail မှ render၊ `isOwner` prop ရှိပြီးသား):
  - ပြမည့် အခြေအနေ: `status === 'IN_PROGRESS'` · `assignment.releasedAt == null` · `assignment.driverArrivedAt != null` · `isOwner`
  - `[⏰ ၁၅ မိနစ်] [⏰ ၃၀ မိနစ်]` → POST → `load()`
  - active delay ရှိရင် `until = now + N` ဖြင့် **replace** (Telegram နှင့် အတူတူ)

**မ‌လုပ်တာ:** admin အတွက် ခလုတ် မ‌ထည့် (admin က ⏰ ETA ရှိပြီးသား — အဲဒါက ဒရိုင်ဘာ နောက်ကျမှု၊ အခြားအဓိပ္ပာယ်); မိနစ် လွတ်လပ် ရိုက်ထည့်ခွင့် မ‌ပေး (allowlist 15/30)

#### ကုဒ်နှင့် တိုက်စစ်ပြီး (verified)

| စစ်ချက် | ရလဒ် |
|---|---|
| သာမန် requester login ဝင်ပြီး `/requests/:id` ဖွင့်နိုင် | ✅ `App.tsx` L62–69 — `RequireAuth` + `Layout` အောက်၊ `MyRequests` က ဒီလမ်းကို link လုပ် |
| `GET /requests/:id` ကို owner ရ | ✅ `workflow.service.detail()` — `isOwner` ဖြစ်ရင် ဖွင့်၊ `isOwner: true` ပြန်တယ် → frontend `detail.isOwner` → CarPanel `isOwner` |
| Requester က CarPanel ကို မြင်ရ | ✅ `RequestDetail` L269 အမြဲ render; `canView={detail.canViewCar}` ဖြစ်ပေမဲ့ backend တွင် `canViewCar` **တစ်ခုမှ မ‌ရေးရသေး** (grep 0 hit) → `undefined` → `canView` default `true` |
| CarPanel ရဲ့ data fetch (`/cars/requests/:id`) | ✅ `findByRequest()` L170–180 — owner / SYSTEM_ADMIN / `cars.assign` / `approvals.act` / ack-manager ဖွင့်ခွင့်၊ ကျန် 403 |
| Endpoint ကို owner ခေါ်နိုင် | ✅ global guard ၃ ခု (`app.module.ts` L80–82)၊ `PermissionsGuard.canActivate` က `required` မ‌ရှိရင် `return true` (L28–30) → `@RequirePermissions` မ‌ထည့်ရင် any authenticated user ဝင်နိုင်၊ ပိတ်တာ service ထဲက owner check |

**ဒါကြောင့် သတိထားရမည့် အချက် ၃ ခု:**

1. **`@RequirePermissions(PERMISSIONS.CARS_ASSIGN)` မ‌ထည့်ရ** — ထည့်လိုက်ရင် requester ပိတ်ပြီး feature က မ‌အလုပ်တော့ (ဒါက admin-only)
2. **`canViewCar` ကို အားမ‌ကိုးရ** — backend တွင် မ‌ရှိသေးတဲ့ dead prop; နောက် တစ်ချိန် တကယ် ဖြည့်လိုက်ရင် owner ခလုတ်လည်း ပျောက်မယ်။ ခလုတ်ကို `isOwner` + assignment state အတွက်သာ ချိတ်ရ
3. **`isOwner` ကို server က ပေးတာ ယုံရ** — `workflow.service.detail()` က `request.requesterId === actor.userId` ဖြင့် တွက် (client က မ‌ပေး); ဒါ့အပြင် server 403 က ထပ်ကာရံ (CarPanel fetch fail → panel error၊ ခလုတ် မ‌ပေါ်)

### ၆.၆ SSE

မ‌လို — DB မ‌ပြောင်းတာမို့ `assignment.updated` publish မ‌လုပ်ရ။

### ၆.၇ ဒုတိယ ခလုတ်နေရာ (optional, မ‌လည်း ရ)

`assignmentKeyboard()` (L2394–2425) တွင် wait active ဖြစ်နေရင် row ထပ် — ဒါပေမဲ့ ဒီ function က timestamp ၃ ခုသာ လက်ခံတာမို့ `requesterDelayUntil` ကို parameter ထပ်ဖြည့်ရမယ်။ **မဖြစ်မနေ မ‌လို** — §၆.၁ က လုံလောက်။

### ၆.၈ ဘာကြောင့် ဒီနေရာတစ်ခုတည်း

- message က ဒရိုင်ဘာ စောင့်နေတဲ့ အခိုက်အတန့်မှာ ရောက်တယ် (context မှန်)
- message က အဲဒီ wait အတွက် သတ်မှတ်ထားတာ → stale ခလုတ် မ‌ဖြစ်
- card အဟောင်း (Noted/Ready/Back) ရဲ့ keyboard ကို မ‌ထိ → ဒရိုင်ဘာ မြင်နေကျ layout မ‌ပြောင်း

---

## 7. Flow (အသစ်)

```
Driver: 🚦 Ready → kilo → ✓
   → driverArrivedAt + startOdoKm
   → requester: "🚗 ကား အသင့်"  [⏰ ၁၅] [⏰ ၃၀]
        │
        ├─ requester ⏰15 ─→ until = now+15
        │                    ├→ driver: "N မိနစ် စောင့်ပါ"  [⚠️ Requester မ‌လာဘူး]
        │                    └→ admin bell CAR_ETA_SET + audit DELAY_REPORTED
        │
        ├─ driver ⚠️ နှိပ် ─→ admin bell "Requester မ‌လာဘူး" + audit NO_SHOW_FLAGGED
        │                     (status မ‌ပြောင်း · cancel မ‌လုပ် · timer မ‌ရှိ)
        │
        └─ trip ပြီး / manual close ─→ COMPLETED · releasedAt
                                        until/minutes **ကျန်**  → panel ⏰ line
```

---

## 8. Acceptance

| # | စမ်းသပ်ချက် | မျှော်မှန်း |
|---|---|---|
| 1 | requester `⏰15` → trip ပြီး → panel ပြန်ဖွင့် | `⏰ Requester asked to wait 15 min · until 16:23` **အမြဲ** ပေါ် |
| 2 | စောင့်ချိန် ကုန်ပြီး trip မ‌ပြီးသေး | `🔴 16:23 ကျော်ပြီ — မ‌ရောက်သေး` |
| 3 | trip ပြီး | `✓ 16:23 အထိ စောင့်ခဲ့` (waited ပါ) |
| 4 | `completeTrip` ပြီး DB | `requester_delay_until` **မ‌ null** |
| 5 | cancel ပြီး | record ကျန်၊ conflict query မ‌ထိ (CANCELLED) |
| 6 | release (→APPROVED) / reassign | `until` **null ဖြစ်ရမည်** (patch မ‌လုပ်ရ) |
| 7 | ဒရိုင်ဘာ ⚠️ နှိပ် | admin ၁ ခု bell + audit ၁ ခု; request status **မ‌ပြောင်း** |
| 8 | ထပ် နှိပ် | bell မ‌ထပ်၊ "မှတ်တမ်းတင်ပြီးသား" |
| 9 | ဒရိုင်ဘာ မ‌ဟုတ်သူ ⚠️ နှိပ် | "ခွင့်ပြုချက် မ‌ရှိပါ" |
| 10 | delay မ‌ရှိဘဲ ⚠️ | "စောင့်ခိုင်းမှု မ‌ရှိပါ" |
| 11 | migration မ‌ပါးရင် (column မ‌ပါ) | table မ‌ထိ၊ enum value တစ်ခုသာ ထည့် |
| 12 | `CAR_NO_SHOW` bell | `type = 'CAR_NO_SHOW'`၊ အနီ icon၊ title `⚠️ Requester မ‌လာဘူး` — `CAR_ETA_SET` နှင့် **မ‌ရော** |
| 13 | Telegram မ‌ရှိသူ requester → Detail | `[⏰ ၁၅] [⏰ ၃၀]` ပေါ် (owner သာ); နှိပ် → `until` သိမ်း + audit `source:web` + admin bell |
| 14 | Owner မ‌ဟုတ်သူ web endpoint ကို ခေါ် | **403** |
| 15 | ကား မ‌ရောက်သေး / released / COMPLETED တွင် ခေါ် | **400** |
| 16 | Web နှိပ်ပြီး Detail ကို မ‌ပိတ်ဘဲ ကြည့် | ≤၂ စက္ကန့်အတွင်း ⏰ line ပေါ် (SSE `assignment.updated`) |

---

## 9. Final Implementation Stage

**Stage 1 — Backend history (Patch 1)** · ၁၅ မိနစ်

1. `cars.service.ts` L2201, L2736, L2860–2861 → `requesterDelayUntil/Minutes: null` နှစ်ကြောင်း ဖြုတ်
2. L2860 comment ပြင်
3. `grep -n "requesterDelayUntil: null" backend/src` → **၃ ခု** သာ ကျန်ရမည် (L1991, L2113, telegram L2161)
4. typecheck / build — DB မ‌လို၊ migration မ‌လို

**Stage 2 — Frontend record (Patch 2)** · ၃၀ မိနစ်

5. `CarPanel.tsx` assignment type တွင် column ၂ ခု ထည့်
6. AckLine row တစ်ခု + state ၃ မျိုး render
7. build; trip တစ်ခုကို (delay ရှိခဲ့တဲ့ `CAR-202612-0007`) ဖွင့်ပြီး line ပေါ်ကြောင်း ကြည့်

**Stage 3 — Driver button (Patch 3)** · ၁ နာရီ + migration

8. `enum NotificationType` တွင် `CAR_NO_SHOW` + migration file (§၆.၄) → `prisma migrate deploy` → `prisma generate`
9. `TYPE_META` တွင် `CAR_NO_SHOW` ၁ လိုင်း
10. `handleRequesterDelay()` ဒရိုင်ဘာ message တွင် keyboard
11. router line + `handleDriverNoShow()` handler
12. build + backend restart; delay tap → driver message တွင် ခလုတ် ပေါ်ကြောင်; နှိပ် → bell + audit

**Stage 4 — Web entry (Patch 4)** · ၄၅ မိနစ်

13. `handleRequesterDelay` body → `applyRequesterDelay(requestId, minutes, actor)` public method (owner check + side effects အားလုံး)
14. `cars.controller.ts` — endpoint ၁ ခု + DTO (`minutes` allowlist 15|30, cap 120)
15. `CarPanel` — owner-only `[⏰ ၁၅] [⏰ ၃၀]` row (အခြေအနေ ၄ ချက် စစ်ပြီးမှ)
16. build + restart; Telegram မ‌ချိတ်ထားတဲ့ အကောင့်နှင့် စမ်း

**Stage 5 — Verify** · ၂၀ မိနစ်

17. §8 ဇယား ၁–၁၆ အစဉ်လိုက်
18. `SELECT requester_delay_until, requester_delay_minutes FROM car_assignments WHERE id = '<completed>'` → null **မ‌ဖြစ်ရ**
19. `SELECT type, title FROM notifications WHERE type = 'CAR_NO_SHOW';` → ၁ ကြောင်း

**Rollback:** patch ၃ ခု သီးခြားဖြစ်တာမို့ တစ်ခုချင်း `git revert`. Schema/data မ‌ပြောင်းတာမို့ rollback ကာလအတွင်း data ပျက်စရာ မ‌ရှိ။

**Risk:** L2113/L2161 ကို မ‌ထိဖို့ လွန်စွာ အ​ရေးကြီး — ဖြုတ်မိရင် `APPROVED`/`IN_PROGRESS` request က ကားကို ဆက်ပိတ်ထားနိုင်တယ် (§4 ဇယား)။

---

## 10. ဖိုင်များ

| လုပ်ငန်း | ဖိုင် · လိုင်း |
|---|---|
| null write ဖြုတ် | `backend/src/cars/cars.service.ts` L2201, L2736, L2860–2861 |
| null write **ထား** | `cars.service.ts` L1991–1992, L2113 · `telegram/telegram.service.ts` L2161 |
| Record read (အခြေခံ) | `cars.service.ts` — `effectiveEnd()` L305 |
| Delay tap + driver message | `telegram/telegram.service.ts` L2849–2990 (`handleRequesterDelay`) |
| Router | `telegram/telegram.service.ts` L363 |
| Web endpoint (အသစ်) | `backend/src/cars/cars.controller.ts` — `POST requests/:requestId/requester-delay` (constructor L96 တွင် `telegram` inject ပြီး) |
| Shared delay logic | `telegram.service.ts` — `applyRequesterDelay()` (L2849–2990 body မှ ထုတ်) |
| Admin bell pattern | `telegram.service.ts` L2920–2943 |
| Notification enum | `backend/prisma/schema.prisma` L315 `enum NotificationType` |
| Migration | `backend/prisma/migrations/20261207150000_car_no_show_notification/migration.sql` (အသစ်) |
| Bell icon | `frontend/src/components/NotificationBell.tsx` — `TYPE_META` L19–54 |
| Audit helper (write) | `this.audit.log({...})` — read မ‌ရှိ → `this.prisma.auditLog.findFirst({ where: { action, recordId }, select: { newValue: true } })` + JS compare (JSON path filter မ‌လို) |
| UI record | `frontend/src/components/CarPanel.tsx` — `AckLine` L116, block L610–640, rows L1240–1265 |

---

## 11. နောက်ဆက်တွဲ (ဒီ spec တွင် မ‌ပါ)

ဒရိုင်ဘာ flag က ၁ လအတွင်း **၃ ကြိမ်အထက်** ရောက်လာရင် — `waitDeadline` + cron escalation ကို ပြန်စဉ်းစား။ `✅ ရောက်ပြီ` tap ကို Patch 5 (§12) တွင် ထည့်ပြီးပါပြီ — ဒါကြောင့် ယခု "15 မိနစ် မှန်ခဲ့လား" ကို data နဲ့ ဖြေနိုင်ပြီ။

---

## 12. Patch 5 — Requester ရောက်ချိန် stamp (`requesterArrivedAt`)

### ၁၂.၁ ရည်ရွယ်ချက်

ဒီနေ့ ရှိတဲ့ requester-side အချက် ၂ ခု (`requesterDelayUntil` / `requesterDelayMinutes`) က **ကတိ** သာ — ဘယ်သူမှ ရောက်ချိန်ကို မ‌မှတ်ဘူး။ ဒါကြောင့် trip ပိတ်ပြီးချိန် panel က "16:23 အထိ စောင့်ခဲ့" လို့သာ ပြနိုင်ပြီး 15 မိနစ် မှန်ခဲ့လား ဆိုတာ မ‌ဖြေနိုင်ဘူး။ ဒရိုင်ဘာက ကားထဲမှာ စောင့်နေတဲ့ လူ — requester ရောက်တာကို မြင်တဲ့ တစ်ဦးတည်း။ ဒါကြောင့် **ဒရိုင်ဘာ ကတ်ပေါ်မှာ ခလုတ် ၁ ခု**။

### ၁၂.၂ သတ်မှတ်ချက် (အရေးကြီး)

**ခလုတ်က requester က Delay (⏰ 15/30) နှိပ်ပြီးမှသာ ပေါ်တယ် — မ‌နှိပ်ရင် မ‌ပေါ်ဘူး၊ မ‌လိုဘူး။**

| အခြေအနေ | ခလုတ် |
|---|---|
| `requesterDelayUntil` ရှိ · `requesterArrivedAt` မ‌ရှိ · trip မ‌ပိတ် | `✅ Requester ရောက်ပြီ` (နှိပ်လို့ရ) |
| `requesterArrivedAt` ရှိပြီ | `✅ Requester ရောက်ပြီ · 16:31` (no-op label) |
| delay မ‌ရှိ (⏰ မ‌နှိပ်) | ခလုတ် **မ‌ပေါ်** |
| trip ပိတ်ပြီ (`releasedAt` / Back at Office) | ခလုတ် **မ‌ပေါ်** |

### ၁၂.၃ DB

```sql
ALTER TABLE "car_assignments" ADD COLUMN "requesterArrivedAt" TIMESTAMP(3);
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'CAR_REQUESTER_ARRIVED';
```

- `backend/prisma/migrations/20261207180000_requester_arrived_at/migration.sql`
- Nullable + additive: row အားလုံး null ဖြစ်နေရင် အရင်အတိုင်း ("no arrival recorded")
- **မ‌ဖျက်ရ:** trip ပိတ်တဲ့အခါ (`completeTrip` / release) — panel က အဲဒီ stamp ကို ပိတ်ပြီးမှ ဖတ်တာမို့
- **ဖျက်ရ:** `reassign()` — ကား/ဒရိုင်ဘာ အသစ်က ဒီ requester ကို မ‌မြင်ရသေးဘူး (delay bytes နှစ်ခုနှင့်အတူ null)

### ၁၂.၄ Telegram

- `assignmentKeyboard()` — `requesterDelayUntil` ရှိ & `requesterArrivedAt` null & trip မ‌ပိတ် ဖြစ်မှ row ထည့်: `{ text: '✅ Requester ရောက်ပြီ', callback_data: 'reqin:<assignmentId>' }`
- `applyRequesterDelay()` — requester ⏰ နှိပ်ပြီး ဒရိုင်ဘာကို အသိပေးတဲ့အခါ ဒရိုင်ဘာ ကတ်ကို `sendAssignment(id, true)` နဲ့ ပြန်ဆွဲ (ခလုတ်က အဲဒီအခိုက် ပေါ်လာရမည်)
- Router: `reqin:` → `handleRequesterArrived()`
- `handleRequesterArrived()` — ဒရိုင်ဘာ chat သာ · trip ပိတ်ပြီ → `ခရီးစဉ် ပြီးသွားပါပြီ` · delay မ‌ရှိ → `ဒီခရီးစဉ်မှာ စောင့်ခိုင်းမှု မ‌ရှိပါ` · ထပ်နှိပ် → `မှတ်တမ်းတင်ပြီးသား` · ပြီးရင် stamp + audit `CAR_REQUESTER_ARRIVED` (`minutes`, `until`, `arrivedAt`, `lateMin`) + admin bell `CAR_REQUESTER_ARRIVED` + ကတ် `✅` label ပြောင်း + SSE

### ၁၂.၅ CarPanel wording

| အခြေအနေ | စာသား |
|---|---|
| stamp ရှိ | `✓ Asked 15 min · promised by 16:23 · arrived 16:31 (8 min late) · car released 18:00` |
| stamp မ‌ရှိ | `✓ Asked 15 min · promised by 16:23 · no arrival recorded · car released 18:00 · 112 min after the ask` |

`verdict` = `arrived − until`: + → `N min late`, − → `N min early`, 0 → `on time`။

### ၁၂.၆ Acceptance

| # | စမ်းသပ်ချက် | မျှော်မှန်း |
|---|---|---|
| 1 | delay မ‌ရှိဘဲ ဒရိုင်ဘာ ကတ် | `✅ Requester ရောက်ပြီ` **မ‌ပေါ်** |
| 2 | requester ⏰ 15 နှိပ် | ဒရိုင်ဘာ ကတ်တွင် ခလုတ် **ပေါ်လာ** (ကတ် ပြန်ဆွဲ) |
| 3 | ဒရိုင်ဘာ နှိပ် (အချိန်မှန်) | `requesterArrivedAt` သိမ်း, `lateMin≈0`, bell ၁ ခု, audit ၁ ခု |
| 4 | ထပ် နှိပ် | stamp မ‌ပြောင်း, `မှတ်တမ်းတင်ပြီးသား` |
| 5 | ဒရိုင်ဘာ မ‌ဟုတ်သူ နှိပ် | `ခွင့်ပြုချက် မ‌ရှိပါ` |
| 6 | trip ပိတ်ပြီးနောက် နှိပ် | `ခရီးစဉ် ပြီးသွားပါပြီ` |
| 7 | panel (trip ပိတ်, stamp ရှိ) | `arrived 16:31 (8 min late)` |
| 8 | panel (trip ပိတ်, stamp မ‌ရှိ) | `no arrival recorded` |
