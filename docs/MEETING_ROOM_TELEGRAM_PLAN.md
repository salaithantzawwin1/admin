# Meeting Room Telegram Lifecycle + Room Status Fix Plan

**Status:** Root-cause fix implemented, unit-tested, and deployed on Testing `:8030` (build `07fe151`); Production `:80` untouched. Telegram approval message / reminder / extend flow = planned, not implemented yet
**Date:** 2026-12-29
**Scope:** Meeting Room request lifecycle (Requester → Administration Approved → Assigned Room → Reminder 15 min before End → Extend / End Meeting) နှင့် Room Status (BOOKED → IN_USE) bug fix။
**Unchanged:** Production `:80` ကို ဤအဆင့်တွင် မထိပါ။ လက်ရှိ `/meeting` form, Web Meeting Room UI, `mtgend` End Meeting flow ကို ဆက်သုံးသည်။

---

## 1. User လိုအပ်ချက်အနှစ်ချုပ်

1. **Requester — Request:** Requester က Meeting Room request တင်သည်။
2. **Administration — Approved:** Administration က approve လုပ်သည်။
3. **Approved but not assigned:** Request ကို approve လုပ်ပြီး room မသတ်မှတ်ရသေးလျှင် Requester ရဲ့ Telegram သို့ message ပို့ရမည်။
4. **Administration — Assigned Room:** Room assign လုပ်လျှင် Requester Telegram သို့ **Room Assigned Card** (End Meeting ပါ) ပို့ရမည်။ လက်ရှိ code တွင် ဤ card ရှိပြီးသား — စစ်ဆေးအတည်ပြုမည်။
5. **Reminder:** Requester က ရွေးထားသော End Time မတိုင်မီ **15 မိနစ်** အလိုတွင် Telegram reminder ပို့ရမည်။
6. **Extend / End:** Reminder/Assigned Card မှာ Meeting Time ကို Extend လုပ်နိုင်သော **Time Card** ထည့်ရမည်။ Extend မလုပ်လိုလျှင် **End Meeting** နှိပ်မည်။ Extend လုပ်လိုလျှင် အချိန်ရွေးပြီး ဆက်လုပ်နိုင်မည်။
7. **Room status bug (fix required):** Room assign လုပ်ပြီးတာနဲ့ `IN_USE` ဖြစ်နေသည်။ ဥပမာ Request Time 12:00 PM, Approve + Assign Time 10:00 AM ဖြစ်လျှင် Room Status သည် **BOOKED** ဖြစ်ရမည်။ 12:00 PM ရောက်မှ **IN_USE** ဖြစ်ရမည်။

---

## 2. လက်ရှိ Code စစ်ဆေးချက်

### 2.1 အဓိကဖိုင်များ
- `backend/src/meeting-rooms/meeting-rooms.service.ts` — `assign()`, `complete()`, `adminCancel()`, `adminShiftTime()`, `autoCompleteEnded()`, `notifySupportTeams()`, room status updates။
- `backend/src/meeting-rooms/telegram-meeting-actions.service.ts` — `/meeting` request form (`mtgf:*`)။
- `backend/src/meeting-rooms/meeting-rooms.module.ts` — Workflow hooks: submit, cancel, final approve (`notifySupportTeams`), Telegram `meetingEndRef` wiring။
- `backend/src/telegram/telegram.service.ts` — `mtgf:*` form callbacks, `mtgend:<requestId>` End Meeting callback (`handleMeetingEnd`)။
- `backend/src/settings/driver-templates.ts` — `meet*` templates (`meetRoomCard`, `meetEndMeetingButton`, `meetApprovedTitle/Body`, `meetTimeChanged*` ... )။
- `backend/src/workflow/workflow.service.ts` — final approval → requester `FINAL_APPROVED` notify (generic) → `finalApproveHooks` → `notifySupportTeams()`။
- `frontend/src/pages/MeetingRooms.tsx`, `frontend/src/components/MeetingRoomPanel.tsx` — room status badge, room picker, assign/change/remove controls။
- Tests: `backend/test/meeting-room-request.test.ts`, `meeting-end.test.ts`, `meeting-room-status.test.ts`, `telegram-meeting-request.test.ts`။

### 2.2 လက်ရှိ flow အတိုချုပ်
| အဆင့် | လက်ရှိအခြေအနေ |
|---|---|
| Request တင် | `/meeting` သို့မဟုတ် Web form → `meetingRoomRequest` (DRAFT) → `workflow.submit()` → participants များကို invite ။ |
| Approve ပြီး room မရှိ | Requester ကို generic `FINAL_APPROVED` (in-app + Telegram mirror) ပို့သည်; **Meeting Room သီးသန့် “approved — room not assigned yet” message မရှိ**။ Participants ကိုသာ `meetApprovedTitle/Body` (“Administration is arranging the room”) ပို့သည်။ |
| Room Assign | `assign()` က requester ကို in-app notify + Telegram **Room Assigned Card** (`meetRoomCard`: title, room, location, when, attendees, Add-to-calendar link) နှင့် **End Meeting** button (`mtgend:<requestId>`) ပို့သည်။ Telegram chat id မရှိလျှင် မပို့။ **ဤ card ရှိပြီးသား**။ |
| End Meeting | Requester (သို့မဟုတ် `meeting-rooms.assign` ရှိသူ) က Telegram `mtgend:` သို့မဟုတ် Web မှ end လုပ်သည်။ `complete()` က doc/booking COMPLETED လုပ်ပြီး room ကို free လုပ်သည်။ |
| 15 မိနစ် Reminder | **မရှိ**။ လက်ရှိ cron များမှာ `autoCompleteEnded` (30 မိနစ်တစ်ခါ) နှင့် unassigned admin reminder (နေ့စဉ် 08:30) သာ။ |
| Extend Time | Requester အတွက် **မရှိ**။ Administration သာ Web `adminShiftTime()` ဖြင့် အချိန်ပြောင်းနိုင်သည်။ Telegram extend card/callback မရှိ။ |
| Room status bug | `assign()` က `meetingRoom.status = 'IN_USE'` ကို အချိန်မစစ်ဘဲ ချက်ချင်းသတ်မှတ်သည်; enum တွင် `BOOKED` မရှိ; start time ရောက်ချိန် status ပြောင်းသည့် logic/cron မရှိ။ |

---

## 3. Root Cause — Room Assign လုပ်ပြီး `IN_USE` ဖြစ်နေခြင်း (✅ Fixed)

### 3.1 Root cause
1. `MeetingRoomsService.assign()` ရဲ့ transaction ထဲတွင် —
   ```ts
   await tx.meetingRoom.update({ where: { id: roomId }, data: { status: 'IN_USE' } });
   ```
   ဟု meeting စတင်ချိန် (`startTime`) ကို မစစ်ဘဲ `IN_USE` သတ်မှတ်ထားသည်။
2. `MeetingRoomStatus` enum တွင် `AVAILABLE / IN_USE / UNDER_MAINTENANCE / OUT_OF_SERVICE` သာရှိပြီး **`BOOKED` မရှိ**။
3. Start time ရောက်လျှင် `BOOKED → IN_USE` ပြောင်းသည့် logic မရှိ။ `autoCompleteEnded` သည် 30 မိနစ်တစ်ခါ end time ကျော်မှသာ complete/free လုပ်သည်။
4. `freeRoom()` သည် အခြား live booking မရှိမှသာ `AVAILABLE` လုပ်သည်; ကျန် live booking ရှိလျှင် မည်သည့် status ဖြစ်သင့်သည်ကို ပြန်မတွက်ပါ။

ထို့ကြောင့် 10:00 AM တွင် 12:00 PM meeting အတွက် room assign လုပ်လျှင် room သည် 10:00 AM မှစပြီး `IN_USE` ဖြစ်နေသည်။

### 3.2 Fix
- **Schema:** `MeetingRoomStatus` enum တွင် `BOOKED` ထည့်သည် (migration `20261229120000_meeting_room_booked_status`: `ALTER TYPE "MeetingRoomStatus" ADD VALUE IF NOT EXISTS 'BOOKED';` — additive only)။
- **Status sync helper `syncRoomStatus(tx, roomId, exceptRequestId?, now)`:** Active booking များမှ လက်ရှိအချိန်အလိုက် status တွက်သည် —
  - `startTime <= now < endTime` booking ရှိ → `IN_USE`
  - မရှိသော်လည်း နောက်မှစမည့် booking ရှိ → `BOOKED`
  - မရှိ → `AVAILABLE`
  - `UNDER_MAINTENANCE` / `OUT_OF_SERVICE` ကို မပြောင်းပါ။
- **Apply at mutations:** `assign()` (fresh/re-assign), `clear room`, `re-assign` old room, `complete()`, `adminCancel()`, `adminShiftTime()` — အားလုံး `syncRoomStatus()` ကိုသုံးသည်။ Future meeting assign = `BOOKED`, လက်ရှိ run နေသော meeting assign = `IN_USE`။
- **Minute cron `syncRoomStatusesCron()` (`@Cron('0 * * * * *')`):** Active booking ရှိသော room များကို တစ်မိနစ်တစ်ခါ sync လုပ်သည်။ ထို့ကြောင့် `BOOKED` room သည် start time ရောက်သည်နှင့် (≤ 1 မိနစ်အတွင်း) `IN_USE` ဖြစ်မည်; end time ကျော်လျှင် `AVAILABLE` သို့မဟုတ် နောက် booking ရှိလျှင် `BOOKED` ပြန်ဖြစ်မည်။ Cron သည် manual maintenance/OOS ကို မထိ။
- **API/UI:** `UpdateRoomDto` status `@IsIn` တွင် `BOOKED` ထည့်; `MeetingRooms.tsx` badge တွင် `BOOKED: 'orange'`; `MeetingRoomPanel.tsx` assign/change room picker တွင် `BOOKED` room ကိုလည်း ရွေးနိုင်သည် (overlap check က double-booking ကို ဆက်တားသည်)။
- **Tests:**
  - `meeting-room-status.test.ts` (fake clock, pinned 10:00): 10:00 stale `IN_USE` → `BOOKED`; 11:59:59 `BOOKED`; 12:00:00 → `IN_USE`; 12:59:59 `IN_USE`; 13:00:01 → `AVAILABLE`; gap ရှိလျှင် `BOOKED`; back-to-back `IN_USE`; maintenance မပြောင်း — 8/8 passed။
  - `meeting-room-request.test.ts` updated: future assign → `BOOKED`; already-started assign → `IN_USE`; re-assign old room free — 16/16 passed။
  - `meeting-end.test.ts` updated mock/status sync — 16/16 passed။
  - backend/frontend `tsc --noEmit` exit 0။

### 3.3 Example check
| အချိန် | လုပ်ဆောင်ချက် | Room Status |
|---|---|---|
| 10:00 AM | Meeting 12:00 PM–1:00 PM အတွက် Approve + Assign | **BOOKED** |
| 11:59 AM | — | **BOOKED** |
| 12:00 PM | Meeting start | **IN_USE** |
| 1:00 PM | Meeting end | **AVAILABLE** (သို့မဟုတ် နောက် booking ရှိလျှင် BOOKED) |

---

## 4. Telegram Lifecycle Plan (Planned — မဖော်မြူလုပ်ရသေးပါ)

### 4.1 Approval ပြီး Room မရှိသေးလျှင် Requester ကို Message ပို့ခြင်း
- **Trigger:** Final approval ပြီးနောက် `finalApproveHooks` မှ `notifySupportTeams(requestId)` ကိုခေါ်သည်။ ထိုနေရာတွင် `meetingRequest.roomId == null` ဖြစ်လျှင် requester ရဲ့ `telegramChatId` ကိုစစ်ပြီး Telegram card/message တစ်ခုပို့မည်။
- **Content:** “Meeting request {doc} ကို approve လုပ်ပြီးပါပြီ။ Administration က room ကို စီစဉ်နေသည်။ Room သတ်မှတ်ပြီးလျှင် Room Assigned Card ပို့မည်။” + `Open in AMS` button (optional link: `/requests/{requestId}`)。
- **Template:** `meetApprovedWaitRoom` (Driver Messages field အသစ်; `{doc}`, `{title}`, `{when}`)။
- **Note:** Row-level in-app generic `FINAL_APPROVED` notification ကို မလျှော့ပါ; Telegram မှာ Meeting Room သီးသန့် message ဖြစ်သည်။ Chat မချိတ်ထားလျှင် မပို့ပါ။
- **Test:** final approve hook → requester chat bound → message content + doc; unbound → no send; room already assigned (edge) → no message။

### 4.2 Room Assigned Card (လက်ရှိ + Extend button ထည့်မည်)
- လက်ရှိ `assign()` က `meetRoomCard` (title, room, location, when, attendees, calendar link) + `End Meeting` button (`mtgend:<requestId>`) ကို requester chat သို့ ပို့သည်။ **ဤအပိုင်းရှိပြီးသား**။
- Plan: Card keyboard ကို အောက်ပါအတိုင်း ဖြစ်စေမည် —
  - Row 1: `⏱ Extend time` → callback `mtgx:<requestId>` (Time Card ဖွင့်သည်)
  - Row 2: `🏁 End meeting` → callback `mtgend:<requestId>` (လက်ရှိ)
- Card ကို `assign()` တွင် re-assign လုပ်လျှင် အသစ်ပြန်ပို့မည် (လက်ရှိအတိုင်း)။
- **Test:** assign callback data `mtgend` + `mtgx` ပါ; requester chat မရှိလျှင် မပို့။

### 4.3 15 မိနစ် End Reminder
- **DB:** `MeetingRoomRequest` တွင် `endReminderFor DateTime?` (nullable) ထည့်မည် — မည်သည့် `endTime` အတွက် reminder ပိုပြီးပြီကို မှတ်သည်။ Migration အသစ် (additive column)။
- **Cron:** `@Cron('0 * * * * *')` (minute) `meetingEndReminderCron()` —
  - `status: 'IN_PROGRESS'`
  - `roomId != null`
  - `endTime > now && endTime <= now + 15 min`
  - `endReminderFor == null || endReminderFor != endTime`
  - requester `telegramChatId != null`
  - ထို row များအတွက် requester ကို reminder card ပို့ပြီး `endReminderFor = endTime` update။
- **Content:** Meeting title, room, current end time, “15 မိနစ်အတွင်း ပြီးဆုံးပါမည်။ Extend လုပ်လိုလျှင် Extend time ကို နှိပ်ပါ; မဟုတ်လျှင် End Meeting ကို နှိပ်ပါ။” + keyboard `Extend time` (`mtgx:<requestId>`) နှင့် `End Meeting` (`mtgend:<requestId>`)။
- **Template:** `meetEndReminder` / button `meetExtendTimeButton` (Settings UI field)။
- **Idempotency:** နှစ်ကြိမ်မပို့ရန် `endReminderFor = endTime` ကို send မတိုင်မီ conditional update (`updateMany where endReminderFor != endTime OR null`); send မအောင်မြင်လျှင် log သာ; restart ဖြစ်လျှင်လည်း DB flag ကြောင့် duplicate မဖြစ်။
- **Extension ပြီးလျှင်:** `endTime` ပြောင်းသောကြောင့် `endReminderFor != endTime` ဖြစ်ပြီး reminder အသစ်အတွက် အလိုအလျောက် re-arm ဖြစ်မည်။ Admin Web shift (`adminShiftTime`) တွင်လည်း အလားတူ။
- **Test (fake clock):** 14:45 reminder ပို့ (end 15:00); 14:46 ထပ်မပို့; 15:00 ကျော် မပို့; extend ပြီး 15:30 ဖြစ်လျှင် 15:15 တွင် reminder အသစ်; chat မရှိ / cancelled / completed / room မရှိ → မပို့။

### 4.4 Time Card — Extend Flow
- **Open Time Card:** `mtgx:<requestId>` callback (keyboard “Extend time” နှိပ်လျှင်) —
  - Chat သည် requester (သို့မဟုတ် `meeting-rooms.assign` holder) ဟုတ်ကြောင်းစစ်; doc `IN_PROGRESS` နှင့် room assigned ဖြစ်ရမည်။
  - Card တွင် လက်ရှိ end time နှင့် ရွေးချယ်စရာ buttons ပြသည် — `+15 min`, `+30 min`, `+1 hour`, `+2 hours` (default suggestion; လိုအပ်လျှင် Settings/constant ပြင်နိုင်သည်) + `Back`/`Cancel`။
  - Callback data: `mtgx:<requestId>:<mins>` (`mtgx:` + UUID 36 + `:` + `15|30|60|120` ≤ 64 bytes)။
- **Apply Extend:** `MeetingRoomsService.extendMeeting(requestId, minutes, actor)` —
  - Auth: requester သို့မဟုတ် `meeting-rooms.assign`; `status === 'IN_PROGRESS'`; room assigned။
  - `newEnd = oldEnd + minutes`; `newEnd > oldEnd` နှင့် minutes allowlist (15/30/60/120)။
  - **Conflict check:** ထို room ၏ အခြား active booking များနှင့် `[oldEnd, newEnd)` ထပ်မံမှုရှိမရှိစစ်သည်; ထပ်လျှင် `ConflictException` (“Room already booked 15:30–16:30”) နှင့် toast/card error ပြ၊ မပြောင်းပါ။
  - Update `meetingRoomRequest.endTime = newEnd` (startTime မပြောင်း), `endReminderFor` ကို မသတ်မှတ်တော့ (သို့မဟုတ် null) → reminder re-arm; audit `MEETING_TIME_EXTENDED`; requester/admin in-app notify (optional); Telegram card edit တွင် end time အသစ်ပြ; toast “Extended to {time}”; လက်ရှိ room `IN_USE` ဆက်ဖြစ်နေမည်။
  - Extend မလုပ်လိုလျှင် `End Meeting` (`mtgend:`) ကို နှိပ်ပြီး room ကို ချက်ချင်း free လုပ်နိုင်သည်။ Extend လုပ်လျှင် meeting ဆက်လုပ်နိုင်သည်။
- **Template:** `meetExtendCard`, `meetExtendBtn15/30/60/120`, `meetExtendToast`, `meetExtendConflict`, `meetExtendNotLive`, `meetExtendNoPerm`, `meetExtendNotFound` (Settings UI Driver Messages fields)။
- **Test:** requester tap `mtgx` → Time Card; tap `mtgx:<id>:30` → endTime +30, reminder flag reset, audit, card edited; conflict → 409-style toast/no write; stranger → refused; `COMPLETED`/`CANCELLED`/roomless → refused; Telegram poll routing `mtgx:` callback handled; End Meeting က ဆက်အလုပ်လုပ်သည်။

### 4.5 End Meeting (လက်ရှိအတိုင်း)
- `mtgend:<requestId>` → `hasPermission` (owner/admin) → `complete()` → booking/doc COMPLETED, room status sync (`AVAILABLE`/`BOOKED`/`IN_USE` depending other bookings), card button repaint `✅ Meeting ended`; audit + notification။

---

## 5. Files / Migrations / Templates အနှစ်ချုပ်

### 5.1 Root fix (done in this change)
- `backend/prisma/schema.prisma` — `MeetingRoomStatus.BOOKED`။
- `backend/prisma/migrations/20261229120000_meeting_room_booked_status/migration.sql` — additive enum value။
- `backend/src/meeting-rooms/meeting-rooms.service.ts` — `syncRoomStatus`, `syncRoomStatuses`, minute cron; `assign/free/complete/cancel/shift` use sync; no unconditional `IN_USE`။
- `backend/src/meeting-rooms/meeting-rooms.controller.ts` — DTO allows `BOOKED`။
- `frontend/src/pages/MeetingRooms.tsx` — `BOOKED` badge (orange)။
- `frontend/src/components/MeetingRoomPanel.tsx` — room picker includes `BOOKED`။
- `backend/test/meeting-room-request.test.ts`, `meeting-end.test.ts`, `meeting-room-status.test.ts`။

### 5.2 Planned Telegram work (not yet implemented)
- `backend/prisma/schema.prisma` + migration: `MeetingRoomRequest.endReminderFor DateTime?` (nullable)။
- `backend/src/meeting-rooms/meeting-rooms.service.ts`: `notifySupportTeams()` requester unassigned Telegram message; `sendEndReminder()` + minute cron; `extendMeeting()`; update `assign()` card keyboard (Extend + End)။
- `backend/src/meeting-rooms/meeting-rooms.module.ts`: expose `extendMeeting` via telegram ref (and maybe reminder service method)။
- `backend/src/telegram/telegram.service.ts`: route `mtgx:` callback (`handleMeetingExtend`) analogous to `mtgend:`; use callback message id edit for Time Card။
- `backend/src/settings/driver-templates.ts`: new `meetApprovedWaitRoom`, `meetEndReminder`, `meetExtend*` keys + defaults; `settings.controller.ts` DTO; `frontend/src/pages/Settings.tsx` Driver Messages fields။
- Tests: extend `telegram-meeting-request.test.ts` / new `meeting-reminder-extend.test.ts` with fake clock + mock Bot API (real service routing); template wiring tests။

---

## 6. Testing / Deploy Plan (planned)

1. Unit tests + typecheck:
   - `meeting-room-status.test.ts`, `meeting-room-request.test.ts`, `meeting-end.test.ts`, `telegram-meeting-request.test.ts`, new reminder/extend suite; driver-templates wiring/message tests; backend/frontend `tsc --noEmit`။
2. **Testing `:8030` only** (Production `:80` မထိ):
   - DB backup (Testing) before migration; deploy with `ROLLBACK_COMMIT=<current-testing-build> NO_PULL=1 bash scripts/server/deploy-testing.sh`; verify health, build provenance, migration applied, UI Settings fields + Meeting Room page status badge။
   - Live check on Testing with real test DB + mock/spy Telegram: assign future meeting at 10:00 for 12:00 → room `BOOKED`; advance/simulate start → `IN_USE`; end → `AVAILABLE`; approval-unassigned message, reminder at -15 min, Time Card extend/conflict, End Meeting။
3. **Production `:80`:** user အတည်ပြုချက်ရရှိမှသာ backup + verification + rollback နည်း A (target = current Production build) ဖြင့် deploy။ Root fix migration သည် additive enum value ဖြစ်၍ old code နှင့်လည်း တွဲအလုပ်လုပ်နိုင်သည်။
4. Rollback: Testing = `ROLLBACK_COMMIT=<prev> NO_PULL=1 bash scripts/server/deploy-testing.sh`; Production = commit မတိုင်မီ rollback target သို့ deploy + backup restore (လိုအပ်မှသာ)။

---

## 7. Assumptions / Open Decisions
- Extend choices default: **+15 / +30 / +60 / +120 မိနစ်** (Time Card buttons)။ လိုအပ်လျှင် ပြောင်းနိုင်သည်။
- Reminder ကို **Requester ကိုသာ** ပို့မည် (participants မပါ) — user လိုချက်အတိုင်း။
- Extend ကို `IN_PROGRESS` နှင့် room assigned ဖြစ်နေသရွေ့ (end time မကျော်မီ/ကျော်ပြီး auto-complete မဖြစ်မီ) ခွင့်ပြုမည်။ End Meeting ကို အချိန်မရွေး ဆက်ခွင့်ပြုသည်။
- Telegram callback data သည် 64-byte limit အောက်တွင် ရှိသည် (`mtgx:<uuid>:30` = 44 bytes)။
- Production deploy ကို ဤ Plan တွင် မလုပ်သေးပါ။

---

## 8. Testing `:8030` Deploy Record (2026-12-29)

- **Backup:** `backups/ams-test_2026-12-29_054459.sql.gz` (1.6M, `gzip -t` OK)။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=f86ef8a NO_PULL=1 bash scripts/server/deploy-testing.sh > /tmp/test-deploy-6f52ded.log 2>&1` → exit 0။
- **Deploy checkout/build:** `07fe151` (root fix `6f52ded`; test registration `132ce95`; wiring mock fix `07fe151`); backend/frontend images built from same checkout။
- **Gate:** night gate `03:00 Yangon` — run-all **163/163 suites passed**; odoStatus parity PASS; SSE gate PASS။
- **Health:** `env=testing`, `db=up`, uploads ok; UI `:8030` = 200။
- **Migration:** `20261229120000_meeting_room_booked_status` applied; enum `MeetingRoomStatus` = `{AVAILABLE, IN_USE, UNDER_MAINTENANCE, OUT_OF_SERVICE, BOOKED}`။
- **Rollback:** `ROLLBACK_COMMIT=f86ef8a NO_PULL=1 bash scripts/server/deploy-testing.sh` (previous Testing build `f86ef8a`)။ Additive enum value ဖြစ်၍ old code နှင့်လည်း တွဲအလုပ်လုပ်သည်။
- **Production `:80`:** မထိပါ — backend build `d69291f` အတိုင်း။
