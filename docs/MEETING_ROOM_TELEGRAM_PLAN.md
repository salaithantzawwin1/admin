# Meeting Room Telegram Lifecycle + Room Status Fix Plan

**Status:** ✅ Root-cause fix + Telegram lifecycle (approval wait message, 15-min reminder with retry on send failure, Extend Time Card, End Meeting, participant Join/Busy RSVP, RSVP Join/Busy/Pending summary to requester/admin, calendar attendee names + RSVP counts, Meeting Detail `Participate members` tab with live RSVP refresh, and `/meeting` step-by-step Telegram wizard Date → Start → End → Attendees → Ready with Undo/Cancel and 30-min TTL) implemented, unit-tested, live-verified (browser + test Telegram chat + reusable live E2E script `00c46ba`), reviewed and trimmed, and deployed on Testing `:8030` and Production `:80` (build `4b8418a`, 2026-12-29).
**Date:** 2026-12-29
**Scope:** Meeting Room request lifecycle (Requester → Administration Approved → Assigned Room → Reminder 15 min before End → Extend / End Meeting) နှင့် Room Status (BOOKED → IN_USE) bug fix။
**Updated (`4b8418a`):** `/meeting` Telegram form ကို `/car` လို step-by-step wizard (Date → Start → End → Attendees → Ready, Undo/Cancel, 30-min TTL) ဖြစ်အောင် ပြောင်းပြီး Testing `:8030` နှင့် Production `:80` တွင် deploy လုပ်သည်။ Web Meeting Room UI နှင့် `mtgend` End Meeting flow ကို ဆက်သုံးသည်။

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

## 4. Telegram Lifecycle Plan (✅ Implemented on Testing `:8030` — 2026-12-29)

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
- **Idempotency + retry:** နှစ်ကြိမ်မပို့ရန် `endReminderFor = endTime` ကို send မတိုင်မီ conditional update (`updateMany where endReminderFor != endTime OR null`); **Telegram send မအောင်မြင်လျှင်** (`sendRaw` false/throw) claim ကို `endReminderFor = null` ပြန်လွှတ်ပြီး log warn ရေးကာ နောက် cron (minute) တွင် ပြန်ကြိုးစားသည်။ ပို့အောင်မြင်မှသာ `sent++` ဖြစ်သည်။ restart ဖြစ်လျှင်လည်း DB flag ကြောင့် duplicate မဖြစ်။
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

### 4.6 Participant Invitation — Join / Busy RSVP (✅ Implemented)
- **Invite time:** `notifyParticipantsOnSubmit()` — submit hook — participants များကို in-app notification (`skipTelegram: true`) + email queue ပို့သည်။ Telegram chat ချိတ်ထားသော participant တစ်ဦးချင်းကို invitation card (`meetInviteTitle` + `meetInviteBody`) နှင့် buttons ပို့သည် — `✅ Join` (`mtgr:<requestId>:join`) နှင့် `❌ Busy` (`mtgr:<requestId>:busy`)။
- **DB:** `meeting_participants.rsvp` (`JOIN` / `BUSY` / null) နှင့် `rsvpAt` timestamp; migration `20261229130000_meeting_room_telegram_lifecycle`။
- **Tap handler:** `handleMeetingRsvp()` (TelegramService) → chat ကို AMS user နှင့်တွဲစစ် → `MeetingRoomsService.respondToInvite()` (participant row ရှိမရှိ၊ meeting cancelled/completed/rejected မဖြစ်စစ်) → `rsvp`/`rsvpAt` update + audit `MEETING_RSVP` → card keyboard ကို stamp (`✅ You joined` / `❌ You marked busy`) ပြောင်းပြီး toast ပြ။ Non-invited user နှင့် ပိတ်သွားသော meeting ကို ငြင်းပယ်သည်။
- **Templates:** `meetRsvpJoinButton`, `meetRsvpBusyButton`, `meetRsvpJoinedStamp`, `meetRsvpBusyStamp`, `meetRsvpJoinToast`, `meetRsvpBusyToast` (Settings → Driver Messages → Meeting room Telegram)။

### 4.7 RSVP Summary + Calendar RSVP Count (✅ Implemented)
- **Summary notification:** `respondToInvite()` (Join/Busy tap) ပြီးတိုင်း `rsvpCounts(meetingRoomRequest.id)` ဖြင့် Join/Busy/Pending အရေအတွက်တွက်ပြီး requester နှင့် `meeting-rooms.assign` admin များကို `notifications.notifyMany()` ဖြင့် in-app notification + bound chat များသို့ Telegram mirror ပို့သည် (responding participant ကို ပြန်မပို့)။ Counts query သည် document id မဟုတ်ဘဲ `meetingRoomRequest.id` ကို သုံးသည်။
- **Templates:** `meetRsvpSummaryTitle` (`{doc}`), `meetRsvpSummaryBody` (`{title} {join} {busy} {pending}`)။
- **Calendar API:** `monthlyAvailability()` booking တစ်ခုစီတွင် `rsvpCounts: { join, busy, pending }` ပါသည်။
- **Calendar UI (`MeetingMonthCalendar.tsx`):** selected-day panel တွင် `✅ {join} Join · ❌ {busy} Busy · ⏳ {pending} Pending` ပြပြီး day cell chip tooltip တွင်လည်း ထည့်ပြသည်။

### 4.8 Template keys အားလုံး (✅ implemented, editable in Settings)
- Approval: `meetApprovedWaitRoom` (`{doc}` `{title}` `{when}`)
- Reminder: `meetEndReminder` (`{doc}` `{title}` `{room}` `{when}`)
- Extend: `meetExtendTimeButton`, `meetExtendCard` (`{doc}` `{title}` `{room}` `{end}`), `meetExtendBtn15`, `meetExtendBtn30`, `meetExtendBtn60`, `meetExtendBtn120`, `meetExtendChooseToast`, `meetExtendNotReady`, `meetExtendToast` (`{end}`), `meetExtendedCard` (`{doc}` `{title}` `{room}` `{end}`)
- RSVP: `meetRsvpJoinButton`, `meetRsvpBusyButton`, `meetRsvpJoinedStamp`, `meetRsvpBusyStamp`, `meetRsvpJoinToast` (`{title}`), `meetRsvpBusyToast` (`{title}`)
- အားလုံးကို `driver-templates.ts` default, `settings.controller.ts` DTO နှင့် `frontend/src/pages/Settings.tsx` field list တွင် ထည့်ပြီး။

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

### 5.2 Telegram lifecycle (✅ implemented on Testing)
- `backend/prisma/schema.prisma` + migration `20261229130000_meeting_room_telegram_lifecycle`: `MeetingRoomRequest.endReminderFor DateTime?`, `MeetingParticipant.rsvp String?`, `MeetingParticipant.rsvpAt DateTime?`။
- `backend/src/meeting-rooms/meeting-rooms.service.ts`: `notifySupportTeams()` requester approved-wait message; `notifyParticipantsOnSubmit()` RSVP card; `respondToInvite()`; `canExtend()`/`extendMeeting()`; `sendEndReminders()` + minute cron; `assign()` card keyboard (Extend + End)။
- `backend/src/meeting-rooms/meeting-rooms.module.ts`: wire `meetingExtendRef` (`mtgx:`) နှင့် `meetingRsvpRef` (`mtgr:`)။
- `backend/src/telegram/telegram.service.ts`: route `mtgx:` (`handleMeetingExtend`) နှင့် `mtgr:` (`handleMeetingRsvp`) callback; Time Card edit; RSVP stamp repaint။
- `backend/src/settings/driver-templates.ts` + `settings.controller.ts` + `frontend/src/pages/Settings.tsx`: template defaults, DTO, Driver Messages fields။
- `frontend/src/components/MeetingMonthCalendar.tsx`: attendee names + RSVP labels; BOOKED status badge။
- `frontend/src/pages/RequestDetail.tsx` + `MeetingRoomPanel.tsx`: Meeting Detail `Participate members` tab next to Approval History/Attachments with Join/Busy/Pending badges + summary counts; `MeetingRoomPanel` reports participants from its single meeting fetch and listens to `request.updated` for live RSVP refresh without page reload (deployed on Testing `79c5181` and Production `79c5181`, 2026-12-29)။
- `backend/src/meeting-rooms/meeting-rooms.service.ts`: `respondToInvite()` publishes `request.updated` with `requestId` after Join/Busy so open detail pages refresh; EventsService is injected from global EventsModule (optional constructor arg for unit tests)။
- Tests: `backend/test/meeting-room-telegram-lifecycle.test.ts` (18 checks — approval wait, invite card, RSVP + summary counts/recipients + `request.updated` publish, reminder idempotency/window/retry after failed send, extend/conflict/auth, Telegram `mtgx:` routing, calendar API/UI with `rsvpCounts`, Meeting Detail participants tab + single fetch + live refresh) registered in `run-all.js`; `telegram-driver-templates-wiring.test.ts` updated (28 passed)။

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

## 7. Assumptions / Decisions (implemented)
- Extend choices: **+15 / +30 / +60 / +120 မိနစ်** (Time Card buttons)။
- Reminder ကို **Requester ကိုသာ** ပို့သည် (participants မပါ)။
- Extend ကို `IN_PROGRESS` နှင့် room assigned ဖြစ်နေသရွေ့ ခွင့်ပြုသည်; End Meeting ကို အချိန်မရွေး ဆက်ခွင့်ပြုသည်။
- Telegram callback data သည် 64-byte limit အောက်တွင် ရှိသည် (`mtgx:<uuid>:30` = 44 bytes, `mtgr:<uuid>:join` = 46 bytes)။
- Join/Busy သည် first answer ကို stamp လုပ်သည် (card buttons ပိတ်) — ပြန်ပြောင်းလိုလျှင် အနာဂတ် improvement အောက်တွင် ဖော်ပြထားသည်။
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

---

## 9. Meeting Calendar — Attendee Names နှင့် ဆက်စပ်အကြံပြုချက်များ

### 9.1 ✅ Implemented
- **Calendar API (`monthlyAvailability`):** booking တစ်ခုစီတွင် `attendeeNames` (requester ရိုက်ထည့်ထားသော အမည်များ), AMS participants (`name` + `rsvp: JOIN | BUSY | null`) နှင့် `rsvpCounts: { join, busy, pending }` ပါလာသည်။
- **Calendar UI (`MeetingMonthCalendar.tsx`):**
  - Selected-day booking တစ်ခုစီအောက်တွင် `👥 {names}` ဖြင့် attendee names ပြသည်; invited participants များအတွက် `Mg C (Join)` / `Mg D (Busy)` ဟု RSVP ပြသည်။
  - Selected-day panel တွင် `✅ 1 Join · ❌ 1 Busy · ⏳ 1 Pending` ကဲ့သို့ RSVP count summary ပြသည်။
  - Day cell chip tooltip တွင်လည်း attendee names + RSVP count ပါသည်။
  - Room status `BOOKED` badge (orange) ထည့်ပြီး room picker တွင် `BOOKED` room ကိုလည်း ရွေးနိုင်သည်။
- **Benefits:** Requester/Admin က meeting ဘယ်သူတွေတက်မလဲ၊ ဘယ်သူ Join/Busy ဖြစ်ပြီလဲ ကို Calendar ပေါ်တွင် တစ်ချက်တည်းမြင်နိုင်သည်; room conflict စစ်ချိန်တွင် လူအမည်အလိုက် ဆုံးဖြတ်နိုင်သည်။

### 9.2 ဆက်စပ်အကြံပြုချက်များ (အနာဂတ် — မလုပ်ရသေးပါ)
1. **RSVP Summary Card** — ✅ Implemented (အပိုင်း 4.7): Requester/Admin ကို “Join {n} · Busy {m} · Pending {k}” အနှစ်ချုပ် Web notification + Telegram mirror ပို့ပြီး response အသစ်တိုင်း update ဖြစ်သည်; Calendar တွင် RSVP count ပြသည်။
2. **Pending RSVP Reminder:** မဖြေသေးသော participants များကို မစမီ 1 နာရီ/15 မိနစ်အလိုတွင် Join/Busy ထပ်နှိုးဆော်ခြင်း (reminder flag participant row တွင် ထည့်)။
3. **RSVP ပြောင်းလဲခွင့်:** လက်ရှိတွင် Join/Busy ကို တစ်ကြိမ်သာ ရွေးသည် (buttons stamp ဖြစ်သွားသည်); ပြန်ပြောင်းလိုလျှင် `Change response` button ထည့်နိုင်သည်။
4. **Attendee-based Conflict Check:** Participant တစ်ဦးသည် ထို time slot တွင် အခြား meeting တစ်ခုတွင် Join ထားလျှင် သတိပေးခြင်း (calendar grid က participant အားလုံးရဲ့ busy slots ကို ကြည့်နိုင်မည်)။
5. **Calendar Invite / ICS:** External calendar invite တွင် attendee names နှင့် RSVP list ထည့်ခြင်း; Google Calendar link တွင် attendee list ထည့်ခြင်း။
6. **Capacity Suggestion:** Attendee count/names နှင့် room capacity ကို နှိုင်းယှဉ်ပြီး သေးလွန်း/ကြီးလွန်းသော room ကို အကြံပြုခြင်း။
7. **Attendance / Join Tracking:** တွေ့ဆုံမှုအချိန်တွင် ရောက်ရှိမှုကို Join/Accepted နှင့် ခွဲခြားမှတ်တမ်းတင်ခြင်း (meeting attendance report)။
8. **Calendar Export/Print:** လစဉ် meeting schedule ကို attendee names ပါသော PDF/Excel export လုပ်ခြင်း။
9. **Web Push / In-app Bell:** Telegram မချိတ်ထားသော participants များအတွက် Join/Busy ကို Web notification/in-app dialog မှလည်း ဖြေနိုင်ခြင်း။
10. **Room BOOKED / IN_USE Tooltip:** Calendar နှင့် Meeting Room panel တွင် “Booked 12:00–13:00” / “In use now” အချိန်အတိအကျ ပြခြင်း။

---

## 10. Testing `:8030` Deploy Record — Telegram Lifecycle (2026-12-29)

- **Backup:** `backups/ams-test_2026-12-29_060604.sql.gz` (1.6M, `gzip -t` OK)။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=07fe151 NO_PULL=1 bash scripts/server/deploy-testing.sh > /tmp/test-deploy-f018e68.log 2>&1` → exit 0။
- **Checkout/build:** `f62e1e7` (`f018e68` lifecycle implementation + `f62e1e7` test path fix); backend/frontend images built from same checkout။
- **Gate:** night gate `03:00 Yangon` — run-all **164/164 suites passed**; odoStatus parity PASS; SSE gate PASS။
- **Tests:** `meeting-room-telegram-lifecycle` 16/16; `meeting-room-status` 8/8; `meeting-room-request` 16/16; `meeting-end` 16/16; `telegram-driver-templates-wiring` 28/28; `telegram-driver-messages-templates` 26/26; `telegram-driver-template-history` 10/10; backend/frontend `tsc --noEmit` exit 0။
- **Health:** `env=testing`, `db=up`, uploads ok; UI `:8030` = 200။
- **Migrations:** `20261229130000_meeting_room_telegram_lifecycle` applied; columns `endReminderFor` (meeting_room_requests), `rsvp`, `rsvpAt` (meeting_participants) တည်ရှိသည်။
- **Build keys:** backend `dist` တွင် `meetApprovedWaitRoom`, `meetEndReminder`, `mtgx` (7), `mtgr` (2); frontend `Settings-Bg6J0iyr.js` တွင် field အသစ်များပါသည်။
- **Rollback:** `ROLLBACK_COMMIT=07fe151 NO_PULL=1 bash scripts/server/deploy-testing.sh` (previous Testing build `07fe151`)။ Additive migration ဖြစ်၍ old code နှင့်လည်း တွဲအလုပ်လုပ်သည်။
- **Production `:80`:** မထိပါ — backend build `d69291f`; `dist` တွင် `meetApprovedWaitRoom` မပါ။

---

## 11. Reminder Retry + RSVP Summary — Testing `:8030` Record (2026-12-29)

- **Commits:** `230d386` — reminder retry + RSVP summary + calendar counts (templates `meetRsvpSummaryTitle`/`meetRsvpSummaryBody` in defaults, DTO, Settings fields); `737e06e` — fix RSVP count query to use `meetingRoomRequest.id` instead of document id.
- **Deploy:** `cd /opt/admin && ROLLBACK_COMMIT=230d386 NO_PULL=1 bash scripts/server/deploy-testing.sh > /tmp/test-deploy-737e06e.log 2>&1` → exit 0; checkout/images `737e06e`; gate 164/164 suites PASS; health + UI `:8030` 200; odoStatus parity + SSE gate PASS.
- **Focused tests:** lifecycle 17/17; wiring 28/28; status 8/8; backend/frontend `tsc --noEmit` exit 0.
- **Live Telegram E2E (test chat 1501493695, real bot `@glgadmintest_bot`):** 32/32 checks PASS — approval-wait message, room-assigned card with Extend/End buttons, 15-min reminder (claim set after success), Time Card `+15/+30/+60/+120`, extend +30 repaint/DB endTime/reminder reset, End Meeting complete + room freed, invite card Join/Busy buttons, Join → summary `Join 1 / Busy 0 / Pending 1`, Busy → summary `Join 0 / Busy 1 / Pending 1`, summary recipient = requester/admin only, calendar API attendee names/participants/`rsvpCounts 0/1/1`. Fixtures and 6 Telegram messages cleaned; baseline counts restored (`docs 90, meetings 0, notifications 1106, audit 2981`).
- **Browser check (`:8030`, Chrome headless as `sysadmin`):** 10/10 PASS — calendar today cell shows booking, attendee names with `(Join)`/`(Busy)`, summary `✅ 1 Join · ❌ 1 Busy · ⏳ 1 Pending`, chip tooltip includes names + counts; Settings → Driver Messages shows new RSVP summary title/body fields, Join/Busy fields, 15-min end reminder field, Extend time card field. Screenshots saved in local scratch `.tmp-ams-meeting/` (not committed).
- **Cleanup:** UI fixture removed; meeting tables 0 rows, rooms `AVAILABLE`, test DB counts unchanged.
- **Production `:80`:** untouched — `/api/build` backend `d69291f`; `dist` has no `meetRsvpSummaryBody`.
- **Fresh-eyes review & trim (`252ff7d`):** RSVP summary is fully best-effort inside its try/catch (counts query moved inside), removed unused `counts` return value and permission `typeof` guard, simplified the calendar RSVP count helper, and removed a redundant catch assignment. Re-deployed Testing `252ff7d` via `ROLLBACK_COMMIT=737e06e NO_PULL=1 bash scripts/server/deploy-testing.sh > /tmp/test-deploy-252ff7d.log 2>&1` → exit 0, gate 164/164; lifecycle 17/17, wiring 28/28, backend/frontend `tsc --noEmit` PASS; live Telegram E2E 32/32 PASS; browser check 10/10 PASS; fixtures/messages cleaned, DB baseline restored. Production `:80` unchanged (`d69291f`, no `meetRsvpSummaryBody`).
- **Rollback (Testing):** `ROLLBACK_COMMIT=230d386 NO_PULL=1 bash scripts/server/deploy-testing.sh` (previous Testing build `230d386`, earlier `f62e1e7`)။

### 11.1 Production `:80` Deploy Record — 2026-12-29

- **Pre-deploy Production build:** `d69291f` (recorded before pull/build/restart); Development/Testing `:8030` stays `252ff7d`။
- **Backups (fresh, before deploy):** `backups/ams-prod_2026-12-29_074349.sql.gz` (112 tables, 1.3M, `gzip -t` OK) နှင့် `backups/ams-uploads_2026-12-29_074350.tgz` (380 files, 51M, `tar -tzf` OK) — `bash scripts/server/backup-db.sh` နှင့် `bash scripts/server/backup-uploads.sh` (both exit 0)။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=d69291f NO_PULL=1 bash scripts/server/deploy-prod.sh > /tmp/prod-deploy-331971b.log 2>&1` → exit 0; checkout/images `331971b` (includes trim `252ff7d` + docs `331971b`); log `/tmp/prod-deploy-331971b.log`။
- **Gate / verification:** night gate 164/164 suites PASS; uploads volume guard OK; health `env=production`, `db=up`, uploads ok (380 files); build provenance checkout/backend/frontend `331971b`; odoStatus parity PASS; SSE auth gate PASS; UI `:80` HTTP 200။
- **Migrations (auto on boot):** `20261229120000_meeting_room_booked_status` → enum `MeetingRoomStatus` has `BOOKED`; `20261229130000_meeting_room_telegram_lifecycle` → columns `endReminderFor`, `rsvp`, `rsvpAt` present။
- **Artifact check:** Production backend `dist` has `meetRsvpSummaryBody` + `mtgx:` callbacks; Production frontend `Settings-BYQPxXpd.js` has new Settings fields; backend logs show clean start, no errors။
- **Rollback A (ready, not needed):** `cd /opt/admin && git checkout d69291f && git rev-parse HEAD && ROLLBACK_COMMIT=d69291f NO_PULL=1 bash scripts/server/deploy-prod.sh` → verify health/build `d69291f`/UI/SSE → `git checkout main`။ Database ကို မပြန်ယူပါ — ဤ migration များသည် additive (enum value + nullable columns) ဖြစ်၍ old code `d69291f` သည် new schema ပေါ်တွင် ဆက်အလုပ်လုပ်နိုင်သည်။ Data ပျက်စီးမှသာ `bash scripts/server/restore-db.sh` ဖြင့် `backups/ams-prod_2026-12-29_074349.sql.gz` restore လုပ်ပြီး uploads backup ကို လိုအပ်သလို ပြန်တင်ပါ။

---

## 12. Meeting Detail RSVP Labels — Testing `:8030` Record (2026-12-29)

- **Commits:** `f0a17be` — Meeting Detail (`frontend/src/components/MeetingRoomPanel.tsx`) shows each participant with a `Join`/`Busy`/`Pending` badge and a `✅ n Join · ❌ n Busy · ⏳ n Pending` summary line; `d306d37` — fresh-eyes trim (single badge mapping per participant; source test checks label literals instead of exact JSX text).
- **Deploy:** `NO_PULL=1 bash scripts/server/deploy-testing.sh` for `f0a17be` (`/tmp/test-deploy-f0a17be.log`) and `d306d37` (`/tmp/test-deploy-trim.log`) → both exit 0; night gate PASS; health + UI `:8030` 200; odoStatus parity + SSE gate PASS; build provenance `d306d37`.
- **Focused tests:** frontend `tsc -b` PASS; `meeting-room-telegram-lifecycle` 18/18 PASS.
- **Browser check (`:8030`, build `d306d37`, Chrome headless as `sysadmin`):** 8/8 PASS with a Testing-only fixture (`MTG-UI-DETAIL-CHECK`, 3 participants): `Employee (Demo)` Join, `Finance1` Busy, `Finance2` Pending; summary `✅ 1 Join · ❌ 1 Busy · ⏳ 1 Pending`; labels paired correctly. Screenshot saved in local scratch `.tmp-ams-meeting/detail-rsvp-check.png` (not committed).
- **Cleanup:** fixture removed; `request_documents`/`meeting_room_requests`/`meeting_participants` for the fixture = 0 rows.
- **Production `:80`:** untouched — `/api/build` backend `331971b`; Meeting Detail RSVP labels are not deployed to Production.
- **Rollback (Testing):** `ROLLBACK_COMMIT=252ff7d NO_PULL=1 bash scripts/server/deploy-testing.sh` (previous Testing build before this change; feature build `f0a17be`, trimmed build `d306d37`)။

### 12.1 Production `:80` Deploy Record — 2026-12-29

- **Pre-deploy Production build:** `331971b`; Testing `:8030` stays `d306d37`။
- **Backups (before deploy):** `backups/ams-prod_2026-12-29_081430.sql.gz` (112 tables, 1.3M, `gzip -t` OK) နှင့် `backups/ams-uploads_2026-12-29_081430.tgz` (380 files, 51M, `tar -tzf` OK; 387 entries) — `bash scripts/server/backup-db.sh` နှင့် `bash scripts/server/backup-uploads.sh` (both exit 0)။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=331971b NO_PULL=1 bash scripts/server/deploy-prod.sh > /tmp/prod-deploy-43e28ce.log 2>&1` → exit 0; checkout/images `43e28ce` (includes `f0a17be` + trim `d306d37` + docs); log `/tmp/prod-deploy-43e28ce.log`။
- **Gate / verification:** night gate 164/164 suites PASS (03:00 Yangon); uploads volume guard OK; health `env=production`, `db=up`, uploads ok (380 files); build provenance checkout/backend/frontend `43e28ce`; odoStatus parity PASS; SSE auth gate PASS; UI `:80` HTTP 200။
- **Artifact check:** Production frontend `RequestDetail-yirYt3MO.js` includes the RSVP labels/summary (`Join ... Busy ... Pending`); `MeetingRooms-BUliyUWx.js` still includes calendar `rsvpCounts`။
- **Browser check (`:80`, build `43e28ce`, read-only, Chrome headless with pre-set session token):** 5/5 PASS on real `MTG-202612-0021` (`bce1ada6-0a9f-40c9-ba56-3ac579795806`, `Testing Meeting`): Phoo Pyae Sone Aung shows `Join` badge; summary `✅ 1 Join · ❌ 0 Busy · ⏳ 0 Pending`; no write request attempted (GET only). Screenshot local scratch `.tmp-ams-meeting/prod-detail-rsvp-check.png` (not committed)။
- **Rollback A (ready, not needed):** `cd /opt/admin && git checkout 331971b && git rev-parse HEAD && ROLLBACK_COMMIT=331971b NO_PULL=1 bash scripts/server/deploy-prod.sh` → verify health/build `331971b`/UI/SSE → `git checkout main`။ Schema change မရှိ (frontend + docs only) ဖြစ်၍ data မထိပါ။ Data ပျက်စီးမှသာ `bash scripts/server/restore-db.sh` ဖြင့် `backups/ams-prod_2026-12-29_081430.sql.gz` restore လုပ်ပြီး uploads backup ကို လိုအပ်သလို ပြန်တင်ပါ။

### 12.2 Production `:80` Deploy Record — `Participate members` tab + live RSVP refresh (2026-12-29)

- **Pre-deploy Production build:** `43e28ce`; Testing `:8030` stays `79c5181`။
- **Backups (before deploy):** `backups/ams-prod_2026-12-29_090524.sql.gz` (112 tables, 1.3M, `gzip -t` OK) နှင့် `backups/ams-uploads_2026-12-29_090525.tgz` (382 files, 51M, `tar -tzf` OK; 389 entries) — `bash scripts/server/backup-db.sh` နှင့် `bash scripts/server/backup-uploads.sh` (both exit 0)။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=43e28ce NO_PULL=1 bash scripts/server/deploy-prod.sh > /tmp/prod-deploy-79c5181.log 2>&1` → exit 0; checkout/images `79c5181` (includes `08445cf` participants tab, `f5c8e7c` single-fetch trim, `dcae8df` live RSVP refresh, `79c5181` optional-events trim); log `/tmp/prod-deploy-79c5181.log`။
- **Gate / verification:** night gate 164/164 suites PASS (2026-12-30 03:00 Yangon); uploads volume guard OK; health `env=production`, `db=up`, uploads ok (382 files); build provenance checkout/backend/frontend `79c5181`; odoStatus parity PASS; SSE auth gate PASS; UI `:80` HTTP 200။
- **Artifact check:** Production frontend `RequestDetail-BuKKTqov.js` includes the `Participate members` tab / RSVP labels; Production backend `dist/meeting-rooms/meeting-rooms.service.js` includes `this.events?.publish('request.updated', { requestId })`; app startup confirms global EventsService injection။
- **Browser check (`:80`, build `79c5181`, read-only, Chrome headless with pre-set session token):** 12/12 PASS on real `MTG-202612-0021` (`bce1ada6-0a9f-40c9-ba56-3ac579795806`, `Testing Meeting`): tabs `Approval History (2)` / `Participate members (1)` / `Attachments (0)`; participant list is not inside Request Details card; tab shows Phoo Pyae Sone Aung `Join` and `✅ 1 Join · ❌ 0 Busy · ⏳ 0 Pending`; a read-only `request.updated` signal triggers one refresh fetch (meeting GET 1 → 2) with no page reload/navigation; no write request attempted. Screenshot local scratch `.tmp-ams-meeting/prod-members-rsvp-live.png` (not committed). The signal came through a test SSE shim; the backend `respondToInvite` publish path is covered by the lifecycle test (18/18)။
- **Rollback A (ready, not needed):** `cd /opt/admin && git checkout 43e28ce && git rev-parse HEAD && ROLLBACK_COMMIT=43e28ce NO_PULL=1 bash scripts/server/deploy-prod.sh` → verify health/build `43e28ce`/UI/SSE → `git checkout main`။ Schema change မရှိ (backend + frontend only) ဖြစ်၍ data မထိပါ။ Data ပျက်စီးမှသာ `bash scripts/server/restore-db.sh` ဖြင့် `backups/ams-prod_2026-12-29_090524.sql.gz` restore လုပ်ပြီး uploads backup ကို လိုအပ်သလို ပြန်တင်ပါ။

### 12.3 Production `:80` Deploy Record — `/meeting` step-by-step wizard (2026-12-29)

- **Pre-deploy Production build:** `79c5181`; Testing `:8030` already `4b8418a`။
- **Backups (before deploy):** `backups/ams-prod_2026-12-29_094629.sql.gz` (112 tables, 1.3M, `gzip -t` OK) နှင့် `backups/ams-uploads_2026-12-29_094629.tgz` (383 files, 51M, `tar -tzf` OK; 390 entries) — `bash scripts/server/backup-db.sh` နှင့် `bash scripts/server/backup-uploads.sh` (both exit 0)။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=79c5181 NO_PULL=1 bash scripts/server/deploy-prod.sh > /tmp/prod-deploy-4b8418a.log 2>&1` → exit 0; checkout/images `4b8418a`; log `/tmp/prod-deploy-4b8418a.log`။
- **Gate / verification:** night gate 164/164 suites PASS (2026-12-30 03:00 Yangon); uploads volume guard OK; health `env=production`, `db=up`, uploads ok (383 files); build provenance checkout/backend/frontend `4b8418a`; odoStatus parity PASS; SSE auth gate PASS; UI `:80` HTTP 200; backend startup log clean (`Nest application successfully started`, `AMS backend listening on :3000 (env=production)`)။
- **Artifact check:** Production backend `dist/settings/driver-templates.js` includes `meetWizardDatePrompt`, `meetWizardAttendeesPrompt`, `meetBtnUndo`, `meetCardDateSet`; `dist/meeting-rooms/telegram-meeting-actions.service.js` includes `mtgf:day:`, `mtgf:start:`, `mtgf:pax:`, `mtgf:undo`; Production frontend `Settings-Cbdptv__.js` includes new wizard Settings fields (`Wizard: ready prompt`, `meetWizardDatePrompt`, `meetWizardAttendeesPrompt`, `meetBtnUndo`)။
- **Browser check (`:80`, build `4b8418a`, read-only, Chrome headless with pre-set session token):** 6/6 PASS on Settings → Driver Messages: `/meeting — command & form` group present (73 fields); all 12 new wizard fields visible with labels; removed 6 legacy quick/dur fields absent; no horizontal overflow; no write requests attempted. Screenshot local scratch `.tmp-ams-meeting/prod-meeting-wizard-settings.png` (not committed). Live Telegram wizard E2E was verified on Testing `:8030` build `4b8418a` with real Bot API (`@glgadmintest_bot`, chat `1501493695`): 41/41 PASS, test rows/sequence/messages cleaned and baseline restored; Production verification created no data။
- **Rollback A (ready, not needed):** `cd /opt/admin && git checkout 79c5181 && git rev-parse HEAD && ROLLBACK_COMMIT=79c5181 NO_PULL=1 bash scripts/server/deploy-prod.sh` → verify health/build `79c5181`/UI/SSE → `git checkout main`။ Schema change မရှိ (backend + frontend only) ဖြစ်၍ data မထိပါ။ Data ပျက်စီးမှသာ `bash scripts/server/restore-db.sh` ဖြင့် `backups/ams-prod_2026-12-29_094629.sql.gz` restore လုပ်ပြီး uploads backup ကို လိုအပ်သလို ပြန်တင်ပါ။

### 12.4 Reusable Live Telegram E2E Script — `/meeting` Wizard (Testing `:8030`, 2026-12-29)

- **Commits:** `c016193` — added `scripts/server/verify-meeting-wizard-live-telegram.js` + `scripts/server/verify-meeting-wizard-live-telegram.sh` wrapper (Testing container guard, real Bot API cards/edits, incoming commands/callbacks through `TelegramService.handleUpdate`, DB checks, cleanup in `finally`); `00c46ba` — fresh-eyes trim (10 insertions, 28 deletions): Submit reuses the `tap()` helper, removed unused toast capture and redundant regex escaping, wrapper passes `AMS_E2E_CONFIRM`/`TG_CHAT` via `docker exec -e` instead of a temp env file။
- **Flow covered:** `/meeting <title>` → Date → Start → End → Attendees (1–10) → Ready → Undo → Attendees → Ready → IT toggle → Submit → real DB row/workflow check + success card, then cleanup of temp rows, sequence counter and Telegram messages။
- **Usage (Testing only, Production `:80` untouched):** `cd /opt/admin && bash scripts/server/verify-meeting-wizard-live-telegram.sh` (optional `TG_CHAT=<numeric chat id>`, default `1501493695` bound to `employee1`); refuses if `ams-test-backend-1` is not running။
- **Trim verification:** `bash -n` OK; wrapper run against Testing `:8030` build `4b8418a` → **41/41 PASS, 0 FAIL**, `CLEANUP OK` (`errors: []`, test rows/sequence/Telegram messages restored/removed; baseline `90` documents, `0` meeting requests, `1108` notifications, `2992` audit logs, sequence `MTG-202612=3`)။
- **Production `:80`:** untouched — build `4b8418a`; script commits are test-only (no app/image changes, no deploy required)။
