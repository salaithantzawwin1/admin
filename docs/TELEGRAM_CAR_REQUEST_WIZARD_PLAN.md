# Telegram Car Request Wizard UX + Auto Clean Plan

**Status:** Planning + Review complete; implementation/testing/deploy not started  
**Date:** 2026-12-28 (Code vs Plan audit + Implementation Progress)  
**Scope:** Telegram `/car` → `အသစ်တောင်းခံမယ်` (New Car Request) card flow နှင့် မပြီးဆုံးသော form card များကို အချိန်သတ်မှတ် auto clean လုပ်ခြင်း  
**Unchanged:** `ရုံးချုပ်ပြန်` return flow၊ chooser card၊ destination/pickup ကို chat text ဖြင့် ရေးပို့သော လက်ရှိနည်းလမ်း၊ Production `:80` နှင့် legacy cron (ဤ Plan တွင် မထိ)။

---

## 1. User လိုအပ်ချက်အနှစ်ချုပ်

1. `/car` → `ရုံးချုပ်ပြန်` / `အသစ်တောင်းခံမယ်` chooser ထွက်လာသည် (လက်ရှိအတိုင်း)။
2. `အသစ်တောင်းခံမယ်` → **New Car Request** card တစ်ခုတည်းကို in-place edit လုပ်သည်။
3. ရွေးချယ်မှုအစဉ် (Priority):
   - **Date** (အရင် ပေါ်မည်)
   - **Time — Start** (Date ရွေးပြီးမှ ပေါ်မည်)
   - **Time — End** (Start ရွေးပြီးမှ ပေါ်မည်)
   - **Passenger** (End ရွေးပြီးမှ ပေါ်မည်)
4. Date တစ်ခုရွေးလိုက်ရင် ကျန် Date buttons (ဥပမာ Wed 30/12, Thu 31/12) အားလုံး ပျောက်သွားရမည်။ မှားရွေးမိလျှင် **Undo** ဖြင့် Date list ပြန်ပေါ်စေရမည်။
5. **Submit / Cancel / Undo** ခလုတ်များ ရရှိရမည်။ Undo သည် လက်ရှိ state မှ မှားခဲ့သော ရွေးချယ်မှုကို ပြန်ပြင်ခြင်းဖြစ်မည်။
6. သွားမည့်နေရာ (Destination) နှင့် ကြိုရမည့်နေရာ (Pickup) ကို Telegram Message Chat မှာ ရေးပို့သည့် **Current code အတိုင်းဘဲ** ထားမည်။
7. ရွေးချယ်မှုပြီးလျှင် **Submit** လုပ်မည်။
8. **Telegram Car Request Submitted (Completed) မဖြစ်သော card များ** (abandoned chooser/form/return/cancelled) ကို အချိန်တစ်ခု သတ်မှတ်ပြီး auto clean လုပ်မည်။

---

## 2. လက်ရှိ Code စစ်ဆေးချက်

### 2.1 အဓိကဖိုင်များ
- `backend/src/cars/telegram-car-actions.service.ts` — `/car` state, card rendering, buttons, submit/cancel, cleanup.
- `backend/src/cars/telegram-car-form.util.ts` — `weekDaysStatic`, `dayTimeSlotsStatic` (ယနေ့ + နောက် 6 ရက်; Start slot များသည် 15-min base မှ 15:30 အထိ), `parseCarDateStatic`, `parseTimeShorthandStatic`.
- `backend/src/settings/driver-templates.ts` — `/car` စာသား/button templates (`carChooser*`, `carCard*`, `carReturn*`, `carToast*`, `carFormExpired`, `carCancelledText` စသည်)။
- `backend/src/telegram/telegram.service.ts` — `/car` နှင့် `/cancel` ကို `carRequests.handleCarCommand` / `handleCarText` သို့ လွှဲသည်; callback `wfa:` routing ရှိသည်။
- `backend/test/telegram-car-request.test.ts` — unit test (mock Prisma + spy Bot API, pinned clock 11:00 Yangon).
- `backend/src/telegram/driver-message-cleanup.ts` — 48h limit ကျော် Bot message ကို edit လုပ်၍ keyboard ဖျက်သည့် fallback စံနှုန်း (auto clean တွင် ပြန်သုံးနိုင်သည်)။
- `backend/prisma/schema.prisma` — `CarDriverMessage` (သို့) `CarBotPromptArchive` style message tracking ရှိပြီး; `/car` form card tracking သီးသန့် မရှိပါ။

### 2.2 လက်ရှိ `/car` flow
1. `handleCarCommand()` သည် bare `/car` တွင် `draft.choose = 1` ထားပြီး chooser card ကို ပို့သည်။
   - Buttons: `wfa:carback` (`ရုံးချုပ်ပြန်`), `wfa:carnew` (`အသစ်တောင်းခံမယ်`), `wfa:carcancel`.
2. `wfa:carnew` → `actCarNew()` သည် `newDraftDefaultsStatic()` ဖြင့် Start (နောက် 30-min slot) နှင့် passengers `1` ကို အလိုအလျောက် ထည့်ပြီး full form ကို ချက်ချင်း ပြသည်။
3. `carKeyboard()` သည် အောက်ပါအားလုံးကို တစ်ခါတည်း ပြသည်:
   - 7 ရက်လုံး Date buttons (`wfa:carday:<ymd>`) — ရွေးပြီးရင်လည်း ကျန်ရက်များ ဆက်ပေါ်နေသည်။
   - ရွေးထားသည့်ရက်အတွက် Start time buttons (`wfa:carquick:<ymd|HH:MM>`) — အားလုံး တစ်ပြိုင်နက် ပေါ်သည်။
   - Passenger buttons `1–4` (`wfa:carpax:<n>`) — အမြဲပေါ်သည်။
   - `Submit` (`wfa:carsubmit`) + `Cancel` (`wfa:carcancel`) — အမြဲပေါ်သည်။
   - **End Time ရွေးသည့် button မရှိပါ။** Simple form တွင် `timeSlot` မသတ်မှတ်သဖြင့် Submit လုပ်ချိန် Company Time Table / 17:00 default ကို သုံးသည်; `CUSTOM_HOURS` ဖြစ်မှသာ `end` လိုအပ်သည်။
4. Text handler `handleCarText()` သည် Destination, Pickup, `Field: value`, ရက်စွဲ/အချိန် shorthand များကို လက်ခံသည်။ Destination/Pickup ကို chat မှာ ရေးပို့သည့် လက်ရှိနည်းလမ်းသည် ဤနေရာတွင် အလုပ်လုပ်နေသည်။
5. `sendRawCard()` သည် chat တစ်ခုလျှင် card message တစ်ခု (`carCardMessages`) ကို edit-in-place လုပ်သည်; `handleAction()` ထဲတွင် `CAR_FORM_ACTIONS` နှင့် `carCardMessages` ကို သုံးသည့် inline stale-card guard ရှိသည် (သီးသန့် `isStaleCard` function မရှိပါ)။
6. `actCarSubmit()` သည် workflow pre-flight, `createCarRequest()`, `workflow.submit()` ကို လုပ်ပြီး tracked card ကို success card (Open in AMS row သာ) အဖြစ် edit လုပ်ပြီး `carCardMessages` မှ ဖယ်သည်။
7. `actCarCancel()` သည် tracked card ကို cancelled notice (`keyboard: none`) အဖြစ် edit လုပ်ပြီး memory မှ ဖယ်သည်။

### 2.3 Auto clean အတွက် လက်ရှိ အားနည်းချက်များ
- `CAR_TTL_MS = 15 * 60 * 1000` သည် **memory draft** ကိုသာ သက်တမ်းကုန်စေသည်။ Button tap / `liveCarDraft()` expiry တွင် map ထဲမှ draft နှင့် `carCardMessages` ကို ဖျက်လိုက်ပြီး `carToastExpired` သာ ပြန်ပို့သည်; **Telegram chat ထဲရှိ card နှင့် buttons များကို မပြင်ဘဲ ထားသည်**။
- `sweepCarDrafts()` သည် memory ထဲမှ expired draft များကိုသာ ဖျက်သည် — Bot API ကို မခေါ်ပါ။ `carCardMessages` tracked id ကိုလည်း edit/delete မလုပ်ပါ။
- Expired draft ကို **text** ပို့သည့်အခါ `handleCarText()` သည် `sendRawCard(..., keyboard:'none')` ဖြင့် tracked card ကို expired notice အဖြစ် in-place edit လုပ်ပြီး keyboard ဖျက်သည်; ထို့နောက် `carCardMessages` ကိုဖျက်သည်။ သို့သော် ဤ path သည် tracked card တစ်ခုတည်းကိုသာ ရှင်းနိုင်သည်; အခြား/အဟောင်း untracked card များနှင့် button expiry path များတွင် buttons များ ဆက်ကျန်နိုင်သည်။
- `/car` အသစ်ထပ်ပို့လျှင် `carCardMessages` ကို အသစ်လှဲသည်; ယခင် abandoned card ၏ message id ကို မေ့သွားသဖြင့် နောက်ပိုင်း clean လုပ်ရန် မသိရှိတော့ပါ။
- Bot restart ဖြစ်လျှင် `pendingCarRequests` နှင့် `carCardMessages` (in-memory) ပျောက်သွားသည်; chat ထဲရှိ card များကို ပြန် clean လုပ်နိုင်မည့် tracking မရှိပါ။
- Submit/Cancel မလုပ်ဘဲ ထားခဲ့သော card များ အချိန်မရွေး chat ထဲတွင် active buttons များနှင့် ကျန်နေနိုင်သည်; auto clean sweep အလုပ်မရှိသေးပါ။

---

## 3. Proposed New Car Request Wizard

### 3.1 ကိုယ်စားပြု State
`pendingCarRequests` draft ကို ဆက်သုံးပြီး New form အတွက် wizard state ထည့်မည်:

```ts
type CarWizardStep = 'DATE' | 'START' | 'END' | 'PASSENGER' | 'READY';

{
  wizard: {
    step: CarWizardStep;
    dateYmd?: string;      // YYYY-MM-DD (Yangon)
    startHhmm?: string;    // HH:MM
    endHhmm?: string;      // HH:MM
    passengers?: number;
    history: Array<Pick<WizardState,'step'|'dateYmd'|'startHhmm'|'endHhmm'|'passengers'>>;
  },
  destination?: string,    // chat text (current code)
  pickup?: string,         // chat text (current code)
  ...
}
```

- `actCarNew` တွင် `newDraftDefaultsStatic()` ၏ Start/Passenger auto-default ကို **မသုံးတော့ပါ**; wizard သည် `step: 'DATE'` မှ စမည်။
- Card message တစ်ခုတည်းကို `sendRawCard()` ဖြင့် in-place edit လုပ်မည်။ Stage ပြောင်းတိုင်း keyboard သည် လက်ရှိ stage အတွက် button များကိုသာ ပြမည်။

### 3.2 Card Text (Summary + Current Step)
- Header: New request — `carCardTitle` (`🚗 ကားတောင်းခံမှု — New car request`); Return flow (`returnTrip === 1`) — `carReturnWizardTitle` (`🚗 ရုံးချုပ်ပြန် — Return to Head Office`, 2026-12-29).
- Destination/Pickup: လက်ရှိ `carCardDestinationSet/Ask`, `carCardPickupSet/Ask` အတိုင်း chat မှ ရေးသည့်စာသားကို ပြမည်။
- ရွေးပြီးသော အဆင့်များကို `✅` ဖြင့် ပြမည် (ဥပမာ `✅ ထွက်မယ့်ရက်: Today 28/12`).
- လက်ရှိအဆင့်အတွက် လမ်းညွှန်စာသား (`👉 ထွက်မယ့်ရက် ရွေးပါ`) ကို ပြမည်။
- Ready stage တွင် Date / Start / End / Passenger / Destination / Pickup summary အားလုံးကို ပြပြီး Submit လုပ်ရန် ဖိတ်ခေါ်မည်။

### 3.3 Stage-by-stage Keyboard (အစဉ်လိုက်)

**Stage 1 — DATE**
```
[Today 28/12] [Tomorrow 29/12]
[Tue 30/12]   [Wed 31/12] ...
[❌ Cancel]
```
- Date Card ဆိုသည်မှာ ဤ in-place card ၏ inline button row ဖြစ်သည်; Date တစ်ခုလျှင် message အသစ်မပို့ပါ။
- ရွေးရန် Date အားလုံး (`weekDaysStatic` — ယနေ့ + နောက် 6 ရက်) ကိုသာ ပြမည်။
- **Start/End slot မရှိတော့သော ရက်ကို မပြပါ** — ဥပမာ ယနေ့ 15:30 ကျော်ပြီး Start slot မရှိတော့လျှင် Today ကို ဖယ်ပြီး Tomorrow မှ စပြမည် (မဟုတ်ရင် ရွေးလိုက်တဲ့အခါ Start button လုံးဝမရှိဘဲ ပိတ်နေမည်)။
- Start / End / Passenger / Submit မပြပါ။
- Date တစ်ခုနှိပ်လိုက်လျှင် `dateYmd` သတ်မှတ်ပြီး `START` stage သို့ ရွှေ့မည်။ Date list ကို tap ချိန်တွင် `weekDaysStatic(Date.now())` ဖြင့် ပြန်စစ်မည်; ရက်လွန်သွားသော button ဖြစ်လျှင် `carToastBadDay` ပြ၍ card ကို ပြန် render မည်။

**Stage 2 — START**
```
✅ ထွက်မယ့်ရက်: Today 28/12

👉 ထွက်မယ့်အချိန် ရွေးပါ
[🕒 11:15 AM] [🕒 11:30 AM] [🕒 11:45 AM] [🕒 12:00 PM]
...
[↩️ Undo] [❌ Cancel]
```
- **ရွေးထားသော Date မှလွဲ၍ ကျန် Date buttons အားလုံး ပျောက်မည်** (summary line ဖြင့်သာ ပြမည်)။
- Start slots: `dayTimeSlotsStatic(dateYmd, now)` (လက်ရှိ 15-min/30-min slot စည်းမျဉ်းအတိုင်း; past times မပြပါ)။
- Start မရွေးရသေးလျှင် End / Passenger / Submit မပြပါ။

**Stage 3 — END**
```
✅ ထွက်မယ့်ရက်: Today 28/12
✅ ထွက်မယ့်အချိန်: 11:30 AM

👉 ပြန်ရောက်မည့်အချိန် (End) ရွေးပါ
[🕒 12:00 PM] [🕒 12:30 PM] [🕒 1:00 PM] [🕒 1:30 PM]
...
[↩️ Undo] [❌ Cancel]
```
- End slots: Start ထက် နောက်ကျရမည်; 30-min အဆင့်ဖြင့် ရုံးချိန်နောက်ဆုံး **17:30** အထိ ပြမည် (`dayEndTimeSlotsStatic()` အသစ်)။ အတိတ်/ Start ထက်စောသော အချိန် မပြပါ။
- End button များကို 4 ခုစီ တစ်တန်းနှင့် ပြမည်; ရွေးရလွယ်စေရန် ထိပ်တွင် အမြန်ရွေးချယ်စရာ `[+1h] [+2h] [5:00 PM] [5:30 PM]` ကဲ့သို့ preset row (လိုအပ်လျှင်) ထည့်နိုင်သည်။ Preset များသည်လည်း Start ထက် နောက်ကျပြီး 17:30 မကျော်ရ။
- Start ကို 17:30 သို့မဟုတ် End option မရှိသည့်အချိန် မရွေးနိုင်အောင် Start choices ကို End option ရှိသည့်အချိန်အထိသာ ပြမည် (ဥပမာ 17:00 အထိ; End 17:30)။
- End မရွေးရသေးလျှင် Passenger / Submit မပြပါ။

**Stage 4 — PASSENGER**
```
✅ ထွက်မယ့်ရက်: Today 28/12
✅ ထွက်မယ့်အချိန်: 11:30 AM
✅ ပြန်ရောက်မည့်အချိန်: 1:30 PM

👉 လိုက်ပါသူ ရွေးပါ
[👥 1] [👥 2] [👥 3] [👥 4]
[↩️ Undo] [❌ Cancel]
```
- Passenger 1–4 ကို ပြမည်; 4 ထက်ပိုလိုပါက လက်ရှိ code အတိုင်း `Passengers: 6` ဟု chat မှာ ရေးနိုင်သည်။
- Passenger မရွေးရသေးလျှင် Submit မပြပါ။

**Stage 5 — READY (Passenger ရွေးပြီးနောက်)**
```
✅ သွားမယ့်နေရာ: ...
✅ တက်မည့်နေရာ (Pickup): ... (မရေးရင် လက်ရှိ validation အတိုင်း)
✅ ထွက်မယ့်ရက်: Today 28/12
✅ ထွက်မယ့်အချိန်: 11:30 AM
✅ ပြန်ရောက်မည့်အချိန်: 1:30 PM
✅ လိုက်ပါသူ: 2

[✅ Submit] [↩️ Undo] [❌ Cancel]
```
- Submit သည် **Passenger ရွေးပြီးမှသာ** ပေါ်မည်။
- Destination/Pickup မပြည့်သေးလျှင် Submit နှိပ်သည့်အခါ လက်ရှိ `carReqDestination` validation အတိုင်း card ပေါ်တွင် ပြပြီး form ဆက်ဖွင့်ထားမည်။
- **Destination/Pickup chat text flow ကို လုံးဝ မပြောင်းပါ** — user သည် မည်သည့်အချိန်မဆို chat မှာ ရေးပို့နိုင်သည်; `handleCarText` parsing ကို ဆက်ထိန်းသည်။

### 3.4 Time Slot နှင့် Submit Mapping
- ယခု New wizard တွင် Start နှင့် End ကို တိတိကျကျ ရွေးသဖြင့် Submit တွင်:
  - `startDate` = `dateYmd + startHhmm` (Yangon → ISO, `parseCarDateStatic` အတိုင်း)
  - `endDate` = `dateYmd + endHhmm` (Yangon → ISO)
  - `timeSlot = 'CUSTOM_HOURS'` (သို့) ရုံးချိန် 17:30 နှင့် ကိုက်ညီလျှင် လက်ရှိ business rule နှင့် ညှိသည့် mapping — **implementation မတိုင်မီ CarsService validation နှင့် approval display ကို အတည်ပြုမည်**။
  - `passengers` = ရွေးထားသော 1–4 (သို့ text မှ 1–60)
  - `destination`, `pickupLocation`, `purpose`, `description` = လက်ရှိ `createCarRequest()` mapping အတိုင်း။
- `startDate < endDate`, past time မဟုတ်ခြင်း, 17:30 ကျော်ခြင်း စသည့် validation ကို လက်ရှိ `actCarSubmit` စည်းမျဉ်းအတိုင်း ထိန်းသိမ်းသည်။
- Form ဖွင့်ထားစဉ် အချိန်ကုန်သွား၍ Start/End က past ဖြစ်သွားလျှင် Submit သည် error ပြမည်; user ကို Undo ဖြင့် Start/Date ပြန်ရွေးစေမည် (တိတ်ဆိတ်စွာ auto-shift မလုပ်ပါ)။ Validation error ပြသည့်အခါ ပြဿနာရှိသော အဆင့်ကို ရှင်းပြပြီး Undo ကို ဆက်ပေးထားမည်။
- Workflow pre-flight, `create → submit`, retry, double-tap guard (`submitting`), `createdId` reuse ကို မပြောင်းပါ။
- Return flow (`ရုံးချုပ်ပြန်`) သည် `d5819a8` (2026-12-29) မှ စ၍ New request နှင့် အတူတူ staged DATE → START → END → PASSENGER → READY wizard ကို သုံးသည်; ခေါင်းစဉ် `carReturnWizardTitle` နှင့် မှတ်ချက် `ရုံးချုပ်ပြန် — {pickup} မှ ပြန်တက်ရန်` (pickup မရှိလျှင် `ရုံးချုပ်ပြန်`) သာ ကွဲသည်။ Pickup ပြောင်းတိုင်း (bare text နှင့် labelled `pickup:` ပါ) မှတ်ချက် sync ဖြစ်သည်။ `abe0878` ၏ date hide/Undo အပြုအမူလည်း ဆက်ရှိသည်။

### 3.5 Text Input နှင့် Backward Compatibility
- `Destination`, `Pickup`, `Purpose`, `Notes` နှင့် `Field: value` aliases များကို လက်ရှိ `CAR_FIELDS` အတိုင်း ဆက်လက်လက်ခံသည်။
- လက်ရှိ text shorthand (`5/10 09:00`, `3:30 PM / 2 / Fortune Office`, `ပြန်မယ်`) ကိုလည်း မဖျက်ပါ။ Text မှ Date/Start/End/Pax ဖြည့်လျှင် wizard state ကို ထိုတန်ဖိုးများနှင့် sync လုပ်ပြီး သင့်လျော်သော stage သို့ ရွှေ့မည်။
- Test များတွင် အသုံးပြုနေသော text flow များ မကျိုးစေရန် စစ်ဆေးမည်။
- **Flow branching:** `wfa:carday`, `wfa:carquick`, `wfa:carpax` ကို New wizard နှင့် Return (`draft.returnTrip === 1`) နှစ်ခုလုံး သုံးသည်။ `returnTrip === 1` ဖြစ်လျှင် လက်ရှိ return behavior ကို လုံးဝ မပြောင်းဘဲ ခွဲထုတ်ရမည်။ New wizard အတွက် callback အသစ် `wfa:carundo`, `wfa:carend` ကို `CAR_FORM_ACTIONS` နှင့် `handleAction()` routing ထဲ ထည့်ရမည်။
- Text မှ Date/Start/End/Pax ဖြည့်လျှင် ထို wizard တန်ဖိုးများကိုလည်း Undo history ထဲ ထည့်မည် (Destination/Pickup text မပါ)။

---

## 4. Undo / Submit / Cancel

### 4.1 Undo
- Button: `↩️ Undo` — callback `wfa:carundo`.
- ဤ button သည် **လက်ရှိ wizard ရွေးချယ်မှုများထဲမှ နောက်ဆုံးရွေးချယ်မှု တစ်ခုကို ဖျက်ပြီး ထို stage ကို ပြန်ပြသည်**:
  - Start stage တွင် Undo → Date ရွေးချယ်မှု ဖျက် → **Date buttons အားလုံး ပြန်ပေါ်** (ရက်မှားရွေးသည်ကို ပြင်ရန်)။
  - End stage တွင် Undo → Start ဖျက် → Start choices ပြန်ပေါ် (Date ကို ဆက်ထားသည်)။
  - Passenger stage တွင် Undo → End ဖျက် → End choices ပြန်ပေါ် (Date/Start ဆက်ထားသည်)။
  - Ready stage တွင် Undo → Passenger ဖျက် → Passenger choices ပြန်ပေါ် (Submit ပျောက်)။
- ထို့ကြောင့် Date မှားရွေးလျှင် Undo တစ်ချက်နှိပ်ရုံဖြင့် Date list ပြန်ရသည်။ အဆင့်များစွာ နောက်ပြန်လိုလျှင် Undo ကို ဆက်နှိပ်နိုင်သည်။
- Undo ဖျက်သည်မှာ **wizard selections (Date/Start/End/Passenger)** ကိုသာ ဖြစ်သည် — button နှိပ်၍ ဖြစ်စေ၊ text ဖြင့် ဖြည့်၍ ဖြစ်စေ ထို selections များ Undo history ထဲ ပါမည်။ Chat မှာ ရေးထားသော Destination/Pickup text ကို မဖျက်ပါ; မှားလျှင် `Destination: ...` / `Pickup: ...` ဟု လက်ရှိ code အတိုင်း ပြန်ရေးနိုင်သည်။
- Undo history သည် wizard selections အတွက် လုံလောက်သည် (အများဆုံး 4 အဆင့်; memory ထဲတွင်သာ; TTL အတိုင်း ဖျက်သည်)။
- Undo လုပ်နိုင်စရာ မရှိလျှင် button မပြပါ; stale tap ဖြစ်လျှင် toast `မပြင်စရာ မရှိတော့ပါ` ပြမည်။
- `submitting` state တွင် Undo/Cancel/Submit ကို ပိတ်ထားမည် (double action ကာကွယ်ရန်)။
- `/cancel` text နှင့် `wfa:carcancel` နှစ်ခုလုံးသည် tracked card ကို cancelled notice အဖြစ် edit လုပ်ပြီး DB row ကို `CANCELLED` + 5-min expiry သတ်မှတ်မည်။

### 4.2 Submit
- **Passenger ရွေးပြီး Ready stage ရောက်မှသာ** `✅ Submit` (`wfa:carsubmit`) ပေါ်မည်။
- Validation မအောင်မြင်လျှင် လက်ရှိ card ပေါ်တွင် error ပြပြီး form ဆက်ဖွင့်ထားမည်; user ပြင်ပြီး ပြန် Submit လုပ်နိုင်သည်။
- အောင်မြင်လျှင် tracked card ကို **Telegram Car Request Submitted** success card အဖြစ် in-place edit လုပ်မည် (Open in AMS row သာ); card status ကို `SUBMITTED` ဟု မှတ်မည်။
- `SUBMITTED` card သည် auto clean မလုပ်ပါ (user အတွက် confirmation အဖြစ် ကျန်သည်)။ Submit ပြီးနောက် ပြင်လိုလျှင် လက်ရှိ `/mytrips` / web cancel flow အတိုင်း သာ လုပ်နိုင်သည်; Submitted card ကို Undo မလုပ်ပါ။

### 4.3 Cancel
- `❌ Cancel` (`wfa:carcancel`) ကို Date stage မှစ၍ နေရာတိုင်းတွင် ပြမည်။
- နှိပ်လျှင် tracked card ကို cancelled notice (`carCancelledText`, keyboard မရှိ) အဖြစ် in-place edit လုပ်ပြီး memory draft ကို ဖျက်မည်။
- Cancelled notice ကို status `CANCELLED` ဖြင့် မှတ်ပြီး ခဏကြာလျှင် auto clean လုပ်မည် (အောက်ပိုင်း §5)။

---

## 5. Auto Clean Policy (အချိန်သတ်မှတ်ခြင်း)

### 5.1 အကြံပြုအချိန်
- **Default TTL: 30 မိနစ် inactivity** (နောက်ဆုံး valid interaction မှစ၍)။
  - လက်ရှိ memory TTL သည် 15 မိနစ်ဖြစ်သည်; Wizard တွင် Date → Start → End → Passenger လေးဆင့် ရွေးရသဖြင့် 30 မိနစ် ပိုသင့်လျော်သည်။
  - Config: `systemSetting` key `telegram.car_form_ttl_minutes` (default `30`; အကြံပြုအပိုင်းအခြား `5–120`)။ Code တွင် hardcode မလုပ်ဘဲ setting မရှိလျှင် 30 သုံးမည်။
  - **သတိထားရန်:** လက်ရှိ settings စနစ်တွင် key အသစ်ကို whitelist/UI/default ထဲ ထည့်ရန် လိုနိုင်သည်။ ထို wiring မလုပ်ရသေးလျှင် v1 တွင် constant `CAR_FORM_TTL_MS = 30 * 60 * 1000` ကို သုံးပြီး setting ကို နောက်မှ ထည့်နိုင်သည်။
  - Memory draft TTL နှင့် auto clean TTL ကို တူညီသော setting/constant မှ ယူမည်။
- **Cancel notice TTL: 5 မိနစ်** — cancelled notice သည် action မရှိသော်လည်း chat မရှုပ်စေရန် 5 မိနစ်အကြာ clean မည်။
- Superseded old card (user `/car` အသစ်ထပ်ပို့သောအခါ ယခင် open card) ကို **ချက်ချင်း** clean မည်။

### 5.2 Cleanup လုပ်ရမည့် Card များ
| Status | ဖြစ်ပေါ်ပုံ | Auto clean |
|---|---|---|
| `OPEN` | Chooser / New wizard / Return card တက်နေဆဲ | 30 မိနစ် inactivity |
| `CANCELLED` | Cancel နှိပ်ပြီး notice ပြ | 5 မိနစ် |
| `SUPERSEDED` | `/car` အသစ်ကြောင့် ဟောင်းသွား | ချက်ချင်း |
| `SUBMITTED` | Submit အောင်မြင် (Completed card) | **မဖျက်ပါ** |
| `EXPIRED` | TTL ကုန်ပြီး clean လုပ်ပြီး | — |

### 5.3 Cleanup အပြုအမူ
- TTL ကုန်လျှင် Bot က ပို့ထားသော card message ကို **Telegram `deleteMessage`** ဖြင့် ဖျက်မည် (chat ထဲမှ ပျောက်သွားမည်)။
- Delete မဖြစ်နိုင်လျှင် (ဥပမာ message 48h ကျော်၍ Telegram က မဖျက်ခွင့်မပြု / network error):
  - 48h age limit ဖြစ်လျှင် လက်ရှိ `driver-message-cleanup.ts` စံနှုန်းအတိုင်း Bot message ကို `—` သို့ edit လုပ်ပြီး keyboard ဖျက်မည် (active button လုံးဝ မကျန်စေရန်)။
  - Retryable error ဖြစ်လျှင် နောက် sweep တွင် အကန့်အသတ်ဖြင့် ထပ်ကြိုးစားမည် (ဥပမာ 3 ကြိမ်); ထို့နောက် log မှတ်ပြီး လက်လွှတ်မည်။
  - `message to delete not found` ဖြစ်လျှင် cleaned ဟု မှတ်မည်။
- **User ပို့သော message များကို မဖျက်ပါ**; Bot ၏ card message ကိုသာ ဖျက်သည်။
- Cleanup သည် user ရဲ့ `/mytrips`, submitted request, web data များကို မထိပါ။
- `SUBMITTED` card ကို cleanup sweep က ကျော်မည်။

### 5.4 Sweep အလုပ်လုပ်ပုံ
- Backend process အတွင်း `TelegramCarActionsService` တွင် `setInterval` sweep တစ်ခု (ဥပမာ **60 စက္ကန့်တစ်ကြိမ်**, `unref()` ဖြင့်) + service start ချိန်တွင် တစ်ကြိမ် run မည်။ Legacy cron ကို **မထိပါ**။
- Sweep တစ်ကြိမ်လျှင် DB မှ `expiresAt <= now AND status IN ('OPEN','CANCELLED','SUPERSEDED')` card များကို batch ဖြင့် ယူပြီး clean မည် (batch limit ဥပမာ 50; Telegram rate limit ကာကွယ်ရန်).
- Cleanup ပြီးလျှင် status `EXPIRED` (သို့) `DELETED`/`CLEANED` မှတ်မည်; retention ဥပမာ 7 ရက်အကြာ DB row များကို ဖျက်နိုင်သည်။
- Race protection:
  - Sweep မလုပ်မီ DB status ကို ပြန်စစ်မည်; Submit/Cancel လုပ်နေဆဲ သို့မဟုတ် status `SUBMITTED` ဖြစ်သွားလျှင် မဖျက်ပါ။
  - `actCarSubmit` စတင်ချိန်တွင် `expiresAt` ကို TTL ထပ်တိုးမည်; sweep နှင့် submit တစ်ပြိုင်နက် မဖြစ်စေရန် per-chat guard သုံးမည်။
  - Card buttons stale tap လာလျှင် `liveCarDraft` expired/မရှိကြောင့် `carToastExpired` သာ ပြန်ပို့မည်; message မဖန်တီးပါ။

### 5.5 Persistent Tracking (Restart ခံနိုင်ရန်)
လက်ရှိ in-memory `carCardMessages` သည် restart ဖြစ်လျှင် ပျောက်သဖြင့် auto clean အတွက် **အသေးစား Prisma table** အသစ် အကြံပြုသည်:

```prisma
model TelegramCarFormCard {
  id          String    @id @default(uuid()) @db.Uuid
  chatId      String
  messageId   Int
  flowType    String    // CHOOSER | NEW | RETURN
  status      String    @default("OPEN") // OPEN | SUBMITTED | CANCELLED | SUPERSEDED | EXPIRED
  expiresAt   DateTime?
  attempts    Int       @default(0)
  lastError   String?
  cleanedAt   DateTime?
  createdAt   DateTime  @default(now())
  updatedAt   DateTime  @updatedAt

  @@unique([chatId, messageId])
  @@index([status, expiresAt])
  @@map("telegram_car_form_cards")
}
```

- Card အသစ် ပို့သည့်အခါ row တစ်ခု `OPEN` + `expiresAt = now + TTL` ဖြင့် ဖန်တီးမည်။
- Interaction တစ်ခုစီ (button tap/text/submit start) တွင် `expiresAt` ကို touch မည်။
- Submit အောင်မြင်လျှင် `status = SUBMITTED`, `expiresAt = null`; Cancel လုပ်လျှင် `CANCELLED`, `expiresAt = now + 5 min`.
- `/car` အသစ်တွင် ယခင် `OPEN` row များကို `SUPERSEDED` လုပ်ပြီး ချက်ချင်း clean မည်။
- Backend restart ဖြစ်လျှင် startup sweep က expired row များကို chat ထဲမှ ရှာဖျက်နိုင်မည် (memory draft ပျောက်သော်လည်း card clean ဖြစ်မည်; user `/car` ပြန်ပို့ရမည်)။
- **Startup orphan cleanup:** memory draft ပျောက်သွားသောကြောင့် boot ချိန်တွင် ရှိပြီးသား `OPEN` card အားလုံးကို `expiresAt = now` သို့မဟုတ် `SUPERSEDED` လုပ်ပြီး startup sweep တွင် ချက်ချင်း clean မည် (TTL 30 မိနစ်ထိ dead buttons မစောင့်ပါ)။
- **Edit fallback message id:** `sendRawCard` သည် tracked card edit မရသဖြင့် message အသစ်ပို့လျှင် DB row ၏ `messageId` ကို အသစ်သို့ update လုပ်ပြီး row အဟောင်းကို `SUPERSEDED`/cleaned မှတ်မည်; မဟုတ်ရင် cleanup က message အဟောင်းကို ရှာ၍ မဖျက်နိုင်ပါ။
- Draft state ကို DB သိမ်းမည် မဟုတ်ပါ (scope ထိန်းရန်); open draft ကို restart ဖြစ်လျှင် expired ဟု သတ်မှတ်ပြီး card clean လုပ်မည်။

---

## 6. File / Code Impact (Implementation Phase)

| File | ပြောင်းလဲမည့်အရာ |
|---|---|
| `backend/src/cars/telegram-car-actions.service.ts` | Wizard state/stage, undo, `actCarNew` defaults ဖယ်, `actCarDay` stage advance, `actCarQuickTime` → Start/End slot handling, `actCarPax`, new `actCarUndo` (`wfa:carundo`), End slot callback (`wfa:carend:<ymd\|HH:MM>`), stage-aware `renderCarCard`/`carKeyboard`, submit `CUSTOM_HOURS` mapping, card tracking table + sweep timer (startup + 60s), `/car` supersede old cards, cancel TTL, templates for stage prompts။ **`CAR_FORM_ACTIONS` နှင့် `handleAction()` routing တွင် `carundo`, `carend` ထည့်ရမည်;** Return flow (`returnTrip === 1`) ကို မပြောင်းဘဲ branch ခွဲရမည်။ |
| `backend/src/cars/telegram-car-form.util.ts` | `dayEndTimeSlotsStatic(ymd, startHhmm, nowMs)` ထည့် — Start ထက် နောက်ကျသော 30-min slots များ 17:30 အထိ; existing helpers မပျက်စေရ။ |
| `backend/src/settings/driver-templates.ts` | New template keys (ဥပမာ `carWizardDatePrompt`, `carWizardStartPrompt`, `carWizardEndPrompt`, `carWizardPaxPrompt`, `carWizardReadyPrompt`, `carBtnUndo`, `carBtnEnd`, `carToastUndone`, `carToastNothingToUndo`, `carExpiredCleanText`)။ Default values + `DriverTemplates` type ထည့်; existing keys မဖျက်။ **Code vs Plan စစ်ဆေးချက်:** `TelegramService.driverTemplates()` သည် `mergeLegacyRefusal()` ကို သုံးပြီး `DEFAULT_DRIVER_TEMPLATES` key အားလုံးကို default ဖြင့် ဖြည့်ပေးပြီးသားဖြစ်သဖြင့် key အသစ်များကို `DEFAULT_DRIVER_TEMPLATES` နှင့် `DriverTemplates` type ထဲ ထည့်ရုံဖြင့် saved template များတွင် default fallback ရမည် (သို့သော် test ဖြင့် အတည်ပြုရမည်)။ |
| `backend/src/telegram/telegram.service.ts` | `sendRaw()` သည် လက်ရှိ `boolean` သာ ပြန်ပြီး card id ကို global `lastSentMessageId` hack ဖြင့် ယူနေသည်။ **message id ကို တိုက်ရိုက်ပြန်ပေးသည့် `sendRawTracked()` (သို့) `sendRaw` return value တိုးချဲ့ခြင်း** လုပ်ရန် အကြံပြုသည် (concurrent send ရှိလျှင် မှားသော card id များမဖြစ်စေရန်)။ `wfa:` prefix routing သည် `approvals.handleAction` သို့ ရောက်ကြောင်း စစ်ရုံသာ; `/car` command hook မပြောင်း။ |
| `backend/prisma/schema.prisma` + migration | `TelegramCarFormCard` model နှင့် migration (`telegram_car_form_cards`) ထည့်။ Existing tables မထိ။ |
| `backend/test/telegram-car-request.test.ts` | လက်ရှိ tests များကို staged wizard အတွက် update: (က) `full form keyboard has Submit` ကို Date stage တွင် Submit မရှိဟု ပြောင်း; (ခ) simple-form tests (all buttons/pax default 1/one-tap Submit/cardDay 17:30 quick) ကို staged flow အတွက် ပြန်ရေး; (ဂ) return flow tests များကို မပြောင်းဘဲ ဆက်အောင်စေ; new tests ထည့်။ |
| `backend/test/run-all.js` | New test file ရှိလျှင် register လုပ်။ |
| `scripts/server/verify-tg-car-request.sh` | Staged UX စစ်ဆေးမှုများ လိုအပ်သလို update (implementation phase တွင် run). |

### 6.1 Tests လိုအပ်ချက်များ
- `wfa:carnew` → Date stage သာ ပေါ်; Start/End/Passenger/Submit buttons မပါ။
- Date ရွေးလိုက်လျှင် ကျန် Date buttons အားလုံး ပျောက်; Start slots ပေါ်။
- Start ရွေးလိုက်လျှင် End slots ပေါ် (Start ထက် နောက်ကျ၊ ≤17:30); End ရွေးလိုက်လျှင် Passenger ပေါ်; Passenger ရွေးလိုက်လျှင် Submit ပေါ်။
- Undo တစ်ဆင့်စီ (wrong date ရွေး → Undo → Date list ပြန်ပေါ်; Start/End/Pax အဆင့်များ) နှင့် Undo မရှိလျှင် toast။
- Destination/Pickup chat text flow သည် လက်ရှိအတိုင်း အလုပ်လုပ်ခြင်း; `Destination:`/`Pickup:` overwrite; missing destination Submit error; pickup optional (current validation)။
- Submit သည် ရွေးထားသော start/end ကို `CUSTOM_HOURS` ဖြင့် create/submit လုပ်ခြင်း; past/after-close/double-tap/idempotency test များ ဆက်အောင်။
- Return flow (`wfa:carback`) နှင့် chooser မပြောင်းလဲခြင်း။
- Auto clean: TTL expiry တွင် `deleteMessage` ခေါ်; delete မရလျှင် edit+keyboard clear fallback; SUBMITTED ကို မဖျက်; Cancel 5-min; `/car` အသစ်က old OPEN card ကို supersede/clean; restart sweep row များကို clean; race (submit စလုပ်ထားချိန် expiry) ကာကွယ်။
- `dayEndTimeSlotsStatic` unit tests (time slots, past times, 17:30 cap, no End <= Start).
- **Late-time / date availability:** 15:30 ကျော်လျှင် Today ကို Date list မှ ဖယ်ခြင်း; ရက်လွန် stale Date button tap လျှင် `carToastBadDay` + card re-render; ရက်လွန် midnight ဖြစ်ပြီးနောက် Date validation။
- **Template fallback:** DB template object အဟောင်းတွင် key အသစ်များ မပါလျှင် `mergeLegacyRefusal()` default merge ကြောင့် key အသစ်များ default value ရကြောင်း အတည်ပြုခြင်း (UI/card တွင် `undefined` မပေါ်ခြင်း)။
- **Message id tracking:** send ပြီး DB row မှတ်ထားသော messageId မှန်; edit fallback ဖြစ်လျှင် row rebind; `/cancel` text နှင့် Cancel button နှစ်ခုလုံး DB status `CANCELLED` + 5-min expiry။
- **Startup orphan:** restart နောက် ရှိပြီးသား `OPEN` card များကို startup sweep တွင် ချက်ချင်း clean; `SUBMITTED` ကို မဖျက်။
- **Return regression:** `wfa:carday`, `wfa:carquick`, `wfa:carpax` ကို return flow တွင် နှိပ်လျှင် လက်ရှိ return behavior အတိုင်း ရလဒ်ထွက်; New wizard stage မဝင်ရ။

---

## 7. Risks / ကာကွယ်ချက်များ

| Risk | ကာကွယ်ချက် |
|---|---|
| လက်ရှိ text shorthand အသုံးပြုသူများ ကျိုးခြင်း | `handleCarText` နှင့် `CAR_FIELDS`, `parseTimeShorthandStatic`, `parseCarDateStatic` ကို မဖျက်; wizard sync test များ ထည့်။ |
| End ရွေးသဖြင့် `timeSlot` အပြောင်းအလဲက approval/car assignment display ကို သက်ရောက်ခြင်း | `CUSTOM_HOURS` mapping ကို `CarsService.createCarRequest` validation နှင့် approval display နှင့် ကိုက်ညီကြောင်း implementation မတိုင်မီ စစ်; test ထည့်။ |
| Sweep က Submit လုပ်နေသော card ကို ဖျက်ခြင်း | `expiresAt` touch on tap/submit start; status re-check; per-chat guard; SUBMITTED skip. |
| Bot restart ကြောင့် card tracking ပျောက်ခြင်း | `telegram_car_form_cards` table + startup sweep. |
| Telegram 48h delete limit / network error | `deleteMessage` မရလျှင် `—` + keyboard ဖျက် fallback; bounded retry; existing cleanup helper စံနှုန်း သုံး။ |
| Multiple abandoned cards chat ထဲ ကျန်ခြင်း | New `/car` တွင် old OPEN cards ကို supersede + clean; unique `(chatId,messageId)`. |
| Old card buttons stale tap များ | Stale guard + DB/ memory status check; toast only. |
| TTL ရွေးချယ်မှု အလွန်တို/ရှည် | Default 30 min; `telegram.car_form_ttl_minutes` setting ဖြင့် ပြင်နိုင်; Cancel 5 min; user အတည်ပြုနိုင်။ |
| Group chat/multiple users တစ် chat တည်း | လက်ရှိ chatId-based flow အတိုင်း; card cleanup သည် bot message ကိုသာ ဖျက်၍ user messages မထိ။ |
| DB template အဟောင်းတွင် key အသစ်မပါ၍ စာသား `undefined` ဖြစ်ခြင်း | လက်ရှိ `TelegramService.driverTemplates()` သည် `mergeLegacyRefusal()` ဖြင့် `DEFAULT_DRIVER_TEMPLATES` key အားလုံးကို ဖြည့်ပေးနေသည်; key အသစ်အားလုံးကို `DriverTemplates` type နှင့် `DEFAULT_DRIVER_TEMPLATES` တွင် မဖြစ်မနေ ထည့်ပြီး saved-template fallback test ထည့်မည်။ |
| Concurrent send ကြောင့် card message id မှားခြင်း | `lastSentMessageId` global hack ကို မမှီဘဲ `sendRaw` မှ message_id တိုက်ရိုက်ယူခြင်း; DB row ကို အမှန်တကယ် ပို့သည့် id ဖြင့် မှတ်ခြင်း။ |
| Return flow tests/behavior ကျိုးခြင်း | New wizard logic ကို `draft.wizard` ရှိမှသာ လုပ်ပြီး `returnTrip === 1` ကို မထိ; shared callback (`carday/carquick/carpax`) ကို flow အလိုက် branch; return regression tests ထည့်။ |
| Settings key အသစ် wiring မပြီးခြင်း | v1 တွင် 30-min constant သုံးနိုင်သည်; setting ထည့်လျှင် settings whitelist/UI/default ကို စစ်။ |

---

## 8. Rollout / Verification / Rollback (နောက်ပိုင်း Implementation အတွက်)

1. Code implement + Prisma migration (staging DB backup အရင်).
2. Unit test: `cd backend && node -r ts-node/register/transpile-only test/telegram-car-request.test.ts` နှင့် new cleanup tests; `run-all` သက်ဆိုင်ရာ test များ။
3. Staging/LAN test bot ဖြင့် စစ်ဆေးရမည့် checklist:
   - `/car` → chooser → `အသစ်တောင်းခံမယ်` → Date stage သာ ပေါ်။
   - Date ရွေး → ကျန် Date buttons ပျောက် + Start ပေါ်; Undo → Date list ပြန်။
   - Start → End → Passenger → Submit အစဉ်လိုက် ပေါ်; chat မှာ Destination/Pickup ရေးပို့ → Card မှာ ပြ; Submit → Submitted card + Open in AMS။
   - Cancel → notice + buttons မရှိ; 5 မိနစ်အကြာ card clean။
   - Form ကို ထားခဲ့ပြီး 30 မိနစ်အကြာ card chat မှာ ပျောက်/သို့မဟုတ် `—` no-buttons ဖြစ်; Submitted card မပျောက်။
   - `/car` ထပ်ပို့လျှင် ယခင် open card clean ဖြစ်။
4. Production deploy ကို သီးခြား user အတည်ပြုချက်ရမှသာ; လက်ရှိ `:80` runtime နှင့် legacy cron ကို ဤ Plan အရ မထိပါ။
5. Rollback: code commit revert + backend restart; `telegram_car_form_cards` table ကို မဖျက်ဘဲ ထားနိုင်သည် (unused); Telegram chat ထဲတွင် ကျန်နေသော card များကို လိုအပ်လျှင် လက်ဖြင့် clean (bot message) လုပ်နိုင်သည်။

---

## 9. အတည်ပြုရန် Default များ (Plan အဆိုပြုချက်)

- Auto clean TTL: **30 မိနစ် inactivity** (setting ဖြင့် ပြင်နိုင်), Cancel notice **5 မိနစ်**။
- Submit: **Passenger ရွေးပြီးမှသာ** ပေါ်; Ready stage တွင် Submit/Undo/Cancel အတူတကွ။
- Undo: Wizard selection (Date/Start/End/Passenger) တစ်ဆင့်စီ နောက်ပြန်; chat text Destination/Pickup မဖျက်။
- End options: 30-min steps, Start ထက် နောက်ကျ, ≤ 17:30; selected start/end → `CUSTOM_HOURS`.
- Chooser နှင့် `ရုံးချုပ်ပြန်` return card: လက်ရှိအတိုင်း မပြောင်း (auto clean tracking သာ ခံစားရမည်)။
- Destination/Pickup chat text flow: **Current code အတိုင်းဘဲ**။

---

## 10. Review Update (2026-12-28) — ထပ်တိုးအကြံပြုချက်များ

ယခင် Plan ကို code နှင့် ပြန်စစ်ရာတွင် အောက်ပါအချက်များ ထပ်တိုးသင့်သည်ဟု တွေ့ရသည်။ အဓိကအချက်များကို အပေါ်ပိုင်း §3–§7 တွင် ထည့်သွင်းပြီးဖြစ်သည်။

1. **Today slot မရှိခြင်း:** ယနေ့ 15:30 ကျော်လျှင် `dayTimeSlotsStatic()` သည် slot လုံးဝမပြန်ပါ; Date stage တွင် Today ကို ဆက်ပြထားလျှင် ရွေးပြီးနောက် Start button မရှိဘဲ ပိတ်နေမည်။ ထို့ကြောင့် slot မရှိသောရက်ကို Date list မှ ဖယ်ရမည်။
2. **Callback routing နှင့် stale guard:** Callback အသစ် `wfa:carundo`, `wfa:carend` ကို `CAR_FORM_ACTIONS` နှင့် `handleAction()` ထဲ ထည့်ရမည်; မဟုတ်ရင် stale-card guard မကြည့်ဘဲ အဟောင်း card button က အသစ်ကို ပြောင်းနိုင်သည်။
3. **Card message id ယူပုံ:** လက်ရှိ `sendRawCard()` သည် global `lastSentMessageId` ကို ဖတ်သည်။ Concurrent send ရှိလျှင် မှားသော message id ကို track လုပ်နိုင်သည်။ `sendRaw` မှ message_id ကို တိုက်ရိုက်ယူသည့် method ထည့်ရန် အကြံပြုသည် (auto clean အတွက် id မှန်ရန် အရေးကြီးသည်)။
4. **Template fallback (corrected in Code vs Plan audit):** `resolveDriverTemplates()` သည် DB template ကို တိုက်ရိုက်ပြန်ပေးသော်လည်း `TelegramService.driverTemplates()` က `mergeLegacyRefusal()` ဖြင့် `DEFAULT_DRIVER_TEMPLATES` key အားလုံးကို default ဖြင့် ဖြည့်ပေးပြီးသားဖြစ်သည်။ ထို့ကြောင့် key အသစ်များကို `DEFAULT_DRIVER_TEMPLATES` နှင့် `DriverTemplates` type ထဲ ထည့်ရုံဖြင့် saved template fallback ရမည်; test ဖြင့် အတည်ပြုရမည်။
5. **Restart orphan card:** Bot restart ဖြစ်လျှင် memory draft မရှိတော့သဖြင့် `OPEN` card များကို TTL ကုန်သည်အထိ စောင့်မနေဘဲ startup sweep တွင် ချက်ချင်း clean လုပ်သင့်သည်။
6. **Edit fallback id ပြောင်းခြင်း:** `sendRawCard` edit မရ၍ message အသစ်ပို့လျှင် DB row ၏ `messageId` ကို အသစ်သို့ ပြောင်းမှသာ နောက်ပိုင်း cleanup က မှန်ကန်စွာ ဖျက်နိုင်မည်။
7. **Return flow ကို မထိရ:** `wfa:carday/carquick/carpax` ကို New wizard နှင့် Return နှစ်ခုလုံး သုံးသဖြင့် `returnTrip === 1` branch ကို မပြောင်းဘဲ ထားရမည်; return tests များ ဆက်အောင်ရမည်။
8. **Undo နှင့် text sync:** Text ဖြင့် Date/Start/End/Pax ဖြည့်သည်လည်း wizard selection ဖြစ်သဖြင့် Undo history ထဲ ထည့်သင့်သည်; Destination/Pickup text ကိုသာ Undo မလုပ်ပါ။
9. **Cancel နှစ်လမ်း:** `/cancel` text နှင့် `wfa:carcancel` နှစ်ခုလုံးကို DB `CANCELLED` + 5-min expiry အဖြစ် တူညီစွာ မှတ်ရမည်။
10. **Setting wiring:** `telegram.car_form_ttl_minutes` ကို settings whitelist/UI ထဲ မထည့်ရသေးလျှင် v1 တွင် constant 30 မိနစ် သုံးပြီး နောက်မှ setting ထည့်နိုင်သည်။
11. **Existing test updates:** `telegram-car-request.test.ts` ထဲရှိ New form tests များသည် Submit/pax/day/time အားလုံး တစ်ခါတည်းပေါ်သည်ဟု ယူထားသဖြင့် staged flow အတွက် ပြင်ရမည်; return flow tests ကိုတော့ မပြောင်းဘဲ ထားရမည်။
12. **End button အရေအတွက်:** Start မှ 17:30 အထိ 30-min slot များ များနိုင်သဖြင့် 4 per row ဖြင့် ပြပြီး ထိပ်တွင် `+1h`, `+2h`, `17:00`, `17:30` preset များ ထည့်ခြင်းက အသုံးပြုရလွယ်စေမည်။

---

## 11. Implementation Progress (2026-12-28)

**Overall:** Plan, Review, wizard implementation (`f72934f`) နှင့် fresh-eyes review cleanup (`78b5462`) ပြီးစီးသည်။ Unit tests နှင့် `tsc`/Prisma validation အောင်မြင်သည်။ Testing `:8030` deploy (`ae09444`) နှင့် live bot manual E2E (65/65 checks) ပြီးစီးသည်။ Production `:80` deploy (`78c2d30`, migration အပါ) ကိုလည်း လုပ်ပြီးပါပြီ။ ရုံးချုပ်ပြန် return-flow fix (`abe0878`) ကို Testing `:8030` နှင့် Production `:80` နှစ်ခုလုံး deploy လုပ်ပြီးပါပြီ။ Legacy cron ကို မထိထားပါ။

### 11.1 လုပ်ပြီးပြီ (Done)
| အလုပ် | Status | သက်သေ / Commit |
|---|---|---|
| လက်ရှိ `/car` code ကို စစ်ဆေး၍ Plan ရေးခြင်း | ✅ Done | `bd950aa` — `docs(cars): add Telegram car request wizard UX and auto-clean plan` |
| Plan ကို commit ၍ `origin/main` သို့ push ခြင်း | ✅ Done | `bd950aa`; `origin/main = bd950aa` (စစ်ဆေးချိန်) |
| Plan Review Update 2 (အကြံပြုချက် 12 ခု + §3–§7 amendment) | ✅ Done | `docs/TELEGRAM_CAR_REQUEST_WIZARD_PLAN.md` (committed in this update) |
| Code vs Plan audit (2026-12-28) | ✅ Done | Plan corrections applied before implementation |
| Wizard implementation (`telegram-car-actions.service.ts`, `telegram-car-form.util.ts`) | ✅ Done | `f72934f` — Staged DATE→START→END→PASSENGER→READY; Undo/Submit/Cancel; `CUSTOM_HOURS`; text sync; stale guard |
| Templates အသစ် (`DEFAULT_DRIVER_TEMPLATES` + `DriverTemplates` type) | ✅ Done | New wizard/button/toast/error keys with defaults |
| Card message id (`sendRawReturningId`) နှင့် auto-clean (`TelegramCarFormCard`, migration, sweep/recover/supersede) | ✅ Done | `backend/prisma/migrations/20261228120000_telegram_car_form_cards/`; setting `telegram.car_form_ttl_minutes` fallback 30 min |
| Destination/Pickup text flow နှင့် `ရုံးချုပ်ပြန်` return flow/chooser ထိန်းသိမ်းခြင်း | ✅ Done | Existing tests pass without branch changes |
| Unit tests update (`telegram-car-request.test.ts`) | ✅ Done | 290 checks, 0 failed (286 → 290 after `abe0878`); 6-hour `test:hours` all green at `78b5462` |
| TypeScript check + Prisma schema validation | ✅ Done | `tsc --noEmit` exit 0; `prisma validate` valid |
| Fresh-eyes code review + cleanup | ✅ Done | `78b5462` — dead code ဖြတ်ခြင်း၊ `clearWizardFieldsStatic` ထည့်ခြင်း၊ `sendRawCard` fallback ဖယ်ခြင်း၊ duplicate validation ဖြတ်ခြင်း; 4 files changed (+31/-56) |
| Testing `:8030` deploy (`bccc833`, migration အပါ) | ✅ Done | `deploy-testing.sh` exit 0; 170 migrations; table `telegram_car_form_cards` created; gates (night-clock, provenance, odo parity, SSE) passed |
| Live bot manual E2E (Plan §8 checklist) | ✅ Done | 65/65 checks passed: chooser, DATE→START→END→PASSENGER→READY, Undo at every stage, chat Destination/Pickup text, Submit (`CAR-202612-0202` E2E row cleaned), Cancel + 5-min sweep, 30-min open-card sweep, `/car` supersede, SUBMITTED card protected, `ရုံးချုပ်ပြန်` return flow + `/cancel` |
| E2E-found fix: card `flowType` sync | ✅ Done | `ae09444` — tracked-card edit သည် `flowType` ကို ပြန် sync မလုပ်သဖြင့် chooser→wizard card က `CHOOSER` ဟု ကျန်နေသည်; `touchTrackedCard` တွင် `flowType` update ထည့်ပြီး Testing `:8030` deploy + E2E 65/65 pass |
| Return-flow date hide fix (`ရုံးချုပ်ပြန်`) | ✅ Done | `abe0878` — ရက် ရွေးပြီးရင် date buttons ဖျောက်ပြီး `↩️ Undo` ပြပါသည်; card text မှာ ရွေးထားသည့်ရက် ဆက်ပြပါသည်; New wizard flow မပြောင်း |
| Return wizard title + Burmese synced note | ✅ Done | `fe91954` — `carReturnWizardTitle` default `🚗 <b>ရုံးချုပ်ပြန် — Return to Head Office</b>` (added to `DriverTemplates`, `DriverTemplatesDto`, Settings → Driver Messages); notes `ရုံးချုပ်ပြန် — {pickup} မှ ပြန်တက်ရန်` (`ရုံးချုပ်ပြန်` when empty); pickup sync covers bare, shorthand and labelled `pickup:` input (empty resets note). Tested on Testing `:8030`; deployed Production `:80` at `fe91954`; fresh-eyes cleanup applied before commit. |

### 11.2 လုပ်ငန်းစဉ် စစ်ဆေးမှတ်တမ်း (Checklist — All Done)
| # | အလုပ် | Status | မှတ်ချက် |
|---|---|---|---|
| 1 | Staging/LAN test bot checklist (§8) | ✅ Done | Testing `:8030` live bot E2E: 65/65 checks passed (2026-12-28) |
| 2 | Production deploy နှင့် verification | ✅ Done | `78c2d30` — backup, migration dry-run, `deploy-prod.sh`, verification အားလုံး pass (2026-12-28); `abe0878` redeploy — backup အသစ်, `ROLLBACK_COMMIT=78c2d30 deploy-prod.sh` exit 0; rollback target `78c2d30` |
| 3 | Push to `origin/main` | ✅ Done | `f72934f`, `78b5462`, `bccc833`, `ae09444`, `33b18e7`, `78c2d30`, `a4f3fe8`, `abe0878` push ပြီး; `origin/main = abe0878` |

### 11.3 Testing Status
| Test အမျိုးအစား | Status | မှတ်ချက် |
|---|---|---|
| Plan / static code review | ✅ Done | Read-only code review |
| Unit tests (`telegram-car-request.test.ts`) | ✅ Passed | 290 checks, 0 failed (286 → 290 after `abe0878`); wizard, Undo, validation, text sync, auto-clean, return-flow regression, return-flow date hide/Undo |
| `node test/run-hours.js --suites telegram-car-request` | ✅ Passed | 6 simulated Yangon hours: all green (286 checks each at `78b5462`) |
| TypeScript (`tsc -p tsconfig.json --noEmit`) | ✅ Passed | Exit 0 |
| Prisma schema validation | ✅ Passed | Valid (with dummy `DATABASE_URL`) |
| Review cleanup checks (`78b5462`) | ✅ Passed | `tsc` exit 0; `telegram-car-request` 286 checks, 0 failed; `test:hours` 6 simulated hours all green; `telegram-assign-e2e`, `telegram-driver-templates-wiring`, `r1-hotfixes`, `cars-fixes` pass; `car-next-trip-guard` 1 unrelated fail (missing `frontend/src/pages/Settings.tsx` in backend-only Docker mount) |
| Auto-clean / DB tracking tests | ✅ Passed | In-memory Prisma mock covers OPEN/SUBMITTED/CANCELLED/EXPIRED, sweep, startup recovery, supersede |
| Staging / LAN bot manual test (`:8030`) | ✅ Passed | Live bot E2E 65/65 checks (2026-12-28); first run 63/65 → `flowType` bug fix `ae09444` + test assertion fixes → 65/65 |
| Fix deploy (`abe0878`) | ✅ Passed | `deploy-testing.sh` exit 0; backend and frontend `BUILD_COMMIT = abe0878`; health 200; 0 ERROR/FAIL in logs |
| Fix checks (`ae09444`) | ✅ Passed | `tsc --noEmit` exit 0; `telegram-car-request` 286 checks, 0 failed; `deploy-testing.sh` gates passed |
| Fix checks (`abe0878`) | ✅ Passed | `tsc --noEmit` exit 0; `telegram-car-request` 290 checks, 0 failed; `deploy-testing.sh` gates passed; full E2E not re-run; return-flow live bot check below |
| Live bot return-flow check (`abe0878`) | ✅ Passed | Testing `:8030`, chat 1501493695 (2026-12-29), 16/16 checks: `/car` chooser → `wfa:carback` return card (7 day buttons, no Undo) → pick `Mon 4/1` (date buttons = 0, `↩️ Undo` shown, card text shows picked day, toast `ရက်: Mon 4/1`) → `wfa:carundo` (7 day buttons restored, Undo hidden, card text keeps picked day, toast). Cleanup: bot message deleted (`deleteMessage`), 1 card row + 2 inbound text rows deleted; chat row counts back to 6 / 129 |
| Unit tests (`telegram-car-request.test.ts`, return title/note) | ✅ Passed | 303 checks, 0 failed (297 + 6 new); backend + frontend `tsc --noEmit` exit 0; `telegram-driver-templates-wiring.test.ts` 28 passed, 0 failed; `git diff --check` clean |
| Testing `:8030` check (return title + Burmese note sync) | ✅ Passed | Final build `fe91954` deployed to Testing `:8030` (provenance `fe91954`); in-container Testing check (chat 1501493695, compiled testing build + test DB): 13/13 passed — title `🚗 ရုံးချုပ်ပြန် — Return to Head Office`, prefilled Burmese note, labelled `pickup: Fortune သာကေတ` updates pickup + note to `ရုံးချုပ်ပြန် — Fortune သာကေတ မှ ပြန်တက်ရန်`, old note gone; cleanup inbound_left=0 card_left=0; final title wording recheck 5/5 passed; fresh-eyes cleanup re-tested (303 checks) and redeployed. |
| Production verification (`fe91954`) | ✅ Passed | Production `:80` at `fe91954` (2026-12-29) — health ok, env production, db up, uploads ok (367 files); UI 200; backend and frontend `BUILD_COMMIT = fe91954`; night gate green; provenance, odoStatus parity and SSE auth gates PASS; 0 ERROR/FAIL in backend logs; `Return to Head Office` present in backend dist; DB `carReturnWizardTitle` absent → default used. |
| Production verification | ✅ Passed | Production `:80` deployed at `78c2d30`, then `abe0878`; backend and frontend `BUILD_COMMIT = abe0878`; health 200; verification gates passed |

### 11.4 Production / Environment Status

| Item | Status |
| --- | --- |
| Production `:80` | **Deployed at `fe91954`** (2026-12-29: return wizard title `🚗 ရုံးချုပ်ပြန် — Return to Head Office` + Burmese synced note; includes `2ba605f`, `d716025`, `d5819a8`). Rollback target `2ba605f`; earlier baseline `6b9182a`. `ams-backend-1`/`ams-frontend-1` rebuilt + restarted; `ams-db-1` not restarted. |
| Production verification | ✅ Passed at `fe91954` — health `status: ok`, env production, `db: up`, uploads ok (367 files); UI `:80` 200; backend and frontend `BUILD_COMMIT = fe91954`; night gate green; provenance, odoStatus parity and SSE auth gates PASS; 0 ERROR/FAIL in backend logs; backend dist contains `Return to Head Office`; DB `telegram.car_form_ttl_minutes` absent (default 30), `carReturnWizardTitle` absent (default title used). |
| Pre-deploy backup (`fe91954`) | ✅ Done — `backups/ams-prod_2026-12-29_041202.sql.gz` (112 tables, 1.2M) and `backups/ams-uploads_2026-12-29_041202.tgz` (367 files, 50M). Earlier `2ba605f` backups remain `ams-prod_2026-12-29_032641.sql.gz` + `ams-uploads_2026-12-29_032641.tgz`. |
| Deployment command (`fe91954`) | `ROLLBACK_COMMIT=2ba605f NO_PULL=1 bash scripts/server/deploy-prod.sh` → exit 0 (log `/tmp/prod-deploy-fe91954.log`). Rollback A not needed. |
| Rollback A ready | Target `2ba605f` (commit verified; previous production commit). Steps if needed: `cd /opt/admin && git checkout 2ba605f && ROLLBACK_COMMIT=2ba605f NO_PULL=1 bash scripts/server/deploy-prod.sh`, verify health + UI 200 + `BUILD_COMMIT = 2ba605f`, then `git checkout main`. |
| TTL setting feature (`2bdc3ca`) | Settings → Telegram field **Car request form auto-clean minutes (5–120)**, default 30; backend `telegram-config.service.ts` normalizes (integer 5–120), validates DTO `@IsInt @Min(5) @Max(120)` and writes audit; frontend validates client-side and saves. Deployed on Testing `:8030` + Production `:80` via `6b9182a` and `2ba605f`. |
| Browser TTL check (`2ba605f`, 2026-12-29) | ✅ Passed on Testing `:8030` — field shows default `30`; TTL `45` + Save shows “Telegram settings saved”; DB `telegram.car_form_ttl_minutes = 45`; reload still shows `45`; `driver.templates` unchanged. Test DB Telegram settings rows restored to snapshot after the check (`telegram.car_form_ttl_minutes` absent, default 30). Earlier `6b9182a` check: invalid `4`/`121` rejected on Production `:80` + Testing `:8030`; valid `45` failed with HTTP 400 because 12 default driver template keys were missing in DTO → fixed in `d716025` (DTO accepts all 12 keys; frontend sends `driverTemplates` only when wording changed); backend/frontend `tsc` passed. |
| Return staged wizard (`d5819a8`) | Telegram `ရုံးချုပ်ပြန်` return flow uses Plan §3.3 stages DATE → START → END → PASSENGER → READY with Undo/Submit; unit test 297 checks, 0 failed; 6-hour `test:hours` all green; Testing `:8030` live bot check 20/20 passed (chat 1501493695; bot message deleted, 1 card + 2 inbound rows cleaned). Now deployed on Production `:80` via `2ba605f`. |
| Testing environment (`:8030`) | Deployed `fe91954` (committed build; includes return wizard title/Burmese synced note changes); backend/frontend `BUILD_COMMIT = fe91954`; health 200; gates pass; in-container Testing check 13/13 + final title recheck 5/5 passed; Test DB Telegram settings restored (TTL key absent/default 30). |
| Database migration | `20261228120000_telegram_car_form_cards` remains applied on both DBs; no new migration in `2bdc3ca`, `6b9182a`, `d5819a8`, `d716025`, `2ba605f` or `fe91954`. |
| Server repo | Production deployed from `fe91954`; `origin/main = fe91954`; this Plan deploy-record commit pushed on `main`. Pre-existing untracked files untouched. |
| Deploy this turn | `fe91954` return title/note change — Testing `:8030` + Production `:80` (`deploy-prod.sh`, fresh backup, verification, rollback target `2ba605f`) deployed; legacy cron not touched. |

### 11.5 Commit History (သက်ဆိုင်ရာ Commit များ)
| Commit | Message | အခြေအနေ |
|---|---|---|
| `bd950aa` | `docs(cars): add Telegram car request wizard UX and auto-clean plan` | ✅ Commit + pushed `origin/main` (Plan) |
| `fb0d1f5` | `docs(cars): update wizard plan review and implementation progress` | ✅ Commit + pushed `origin/main` (Plan updates) |
| `f72934f` | `feat(cars): implement staged Telegram car request wizard` | ✅ Commit + pushed `origin/main` |
| `78b5462` | `refactor(cars): clean up Telegram car wizard implementation` | ✅ Committed on `main` + pushed `origin/main` |
| `bccc833` | `docs(cars): record review cleanup in wizard implementation progress` | ✅ Commit + pushed `origin/main`; deployed to Testing `:8030` |
| `ae09444` | `fix(cars): keep Telegram car form card flowType in sync` | ✅ Commit + pushed `origin/main`; Testing `:8030` deploy |
| `33b18e7` | `docs(cars): record :8030 wizard deploy and live bot E2E` | ✅ Commit + pushed `origin/main` (Plan update) |
| `78c2d30` | `docs(cars): record origin/main push status for ae09444 and 33b18e7` | ✅ Commit + pushed `origin/main`; deployed to Production `:80` (with migration `20261228120000_telegram_car_form_cards`) |
| `a4f3fe8` | `docs(cars): record Production :80 wizard deploy and verification` | ✅ Commit + pushed `origin/main` |
| `abe0878` | `fix(cars): hide return-flow date buttons after a date is picked` | ✅ Commit + pushed `origin/main`; Testing `:8030` + Production `:80` deployed |
| `2bdc3ca` | `feat(settings): edit Telegram car form auto-clean minutes (5-120)` | ✅ Commit + pushed `origin/main`; deployed Testing `:8030` + Production `:80` via `6b9182a` |
| `6b9182a` | `docs(cars): fix outdated Plan wording for return flow and remaining checklist` | ✅ Commit + pushed `origin/main`; deployed Testing `:8030` + Production `:80` |
| `d5819a8` | `feat(cars): stage the Telegram return-trip wizard like the new request flow` | ✅ Commit + pushed `origin/main`; Testing `:8030` live bot check 20/20; Production `:80` deployed via `2ba605f` |
| `d716025` | `fix(settings): allow all default driver templates when saving Telegram settings` | ✅ Commit + pushed `origin/main`; Testing `:8030` TTL `45` save passed, then Production `:80` deployed via `2ba605f` |
| `2ba605f` | `docs(cars): record 6b9182a deploy, TTL setting and browser check` | ✅ Commit + pushed `origin/main`; Testing `:8030` + Production `:80` deployed (with `d716025` + `d5819a8`) |
| `fe91954` | `feat(cars): return title and synced Burmese note for return wizard` | ✅ Commit + pushed `origin/main`; Testing `:8030` + Production `:80` deployed |
| `f4b82cc` | `docs(cars): record ef468e2 production deploy` | ✅ Pushed (pre-wizard docs) |
| `ef468e2` | `fix(cars): block late Telegram READY overwrite on finished trips` | ✅ Production baseline (pre-wizard) |
| `8f977b0` | `fix(cars): skip negative distance in requester usage` | ✅ Pre-wizard baseline |
| `4e82964` | `docs(cars): record negative-distance usage fix deploy` | ✅ Pre-wizard docs |
| `e3483b7` | `fix(cars): skip negative odometer distance in monthly usage` | ✅ Pre-wizard baseline |

> **Update rule:** Implementation commit, test run, staging verification, သို့မဟုတ် production deploy တစ်ခုပြီးတိုင်း ဤ §11 ကို commit hash / ရက်စွဲ / ရလဒ်ဖြင့် update လုပ်မည်။

---

## 12. Follow-up Ideas (2026-12-29; code-checked update 2026-12-29) — တန်ဖိုးအလိုက် စီထားသည်

**Status:** အကြံဉာဏ်များသာ — ဘာမှ မစတင်ထားပါ (Not started)။ Code မပြောင်း၊ Doc သာ။
**အခြေခံ:** လက်ရှိ `/car` wizard (New + Return staged flow, TTL setting, auto clean, Telegram ခွင့်ပြုချက် ခလုတ်များ) ကို code နှင့် ပြန်စစ်ပြီး စီထားသည်။

### 12.1 တန်ဖိုးအမြင့်ဆုံး (အရင်လုပ်သင့်)

> **Code-check note (2026-12-29):** #2, #3, #4 ကို code နှင့် ပြန်စစ်ပြီး အောက်ပါအတိုင်း မှန်ကန်အောင် ပြင်ထားသည်။ #3 သည် **ရှိပြီးသား** ဖြစ်၍ follow-up မဟုတ်တော့ပါ။ #2 နှင့် #4 သည် **အများစု ရှိပြီး** ဖြစ်၍ ကျန်သော ကွက်လပ်ကိုသာ ရေးထားသည်။

| # | အကြံ | လက်ရှိ (code-checked) | အကြံပြုချက် | တန်ဖိုး | အခြေအနေ |
|---|---|---|---|---|---|
| 1 | သက်တမ်းကုန် (TTL) wizard draft မပျောက်စေခြင်း | Draft ကို memory `pendingCarRequests` တွင်သာ ထားသည်; card row (`telegram_car_form_cards`) ကို DB မှတ်ထားသော်လည်း draft မသိမ်း။ TTL ကျော်လျှင် `carFormExpired` ပို့ပြီး draft ဖျက်သည်; restart လျှင် `recoverOrphanCards()` က OPEN card များကို SUPERSEDED လုပ်သည် | Draft ကို DB တွင် သိမ်းထားပြီး "ဆက်လုပ်မလား / အသစ်စမလား" ခလုတ် ပေးခြင်း — design ကို §12.5 တွင် ကြည့်ပါ | အသုံးပြုသူ ရိုက်ထည့်ထားသော အချက်အလက် မပျောက်; restart ကိုလည်း ခံနိုင်သည် | **ကျန် (Top)** |
| 2 | Requester ထံ အခြေအနေ အသိပေးချက် | **အများစု ရှိပြီး** — approve/reject/assign/ready/ETA/T-30/overdue/change/cancel/complete အားလုံးကို `notifications.notify()` + Telegram mirror (text + "Open in AMS" button) သို့မဟုတ် rich requester card ဖြင့် ပို့ပြီးသား။ **ကွက်လပ်:** အလယ်အလတ် ခွင့်ပြုချက် (`APPROVED_INTERMEDIATE`) ကို `notifyRequesterOnIntermediate` (default **false**) ဖြင့် ပိတ်ထားသည် | အလယ်အလတ် ခွင့်ပြုချက်ကို `CAR_REQUEST` အတွက် အမြဲ ဖွင့်ရုံသာ — matrix နှင့် design ကို §12.6 တွင် ကြည့်ပါ | ခွင့်ပြုချက် အဆင့်တက်မှုကို requester သိမည်။ အသစ်တည်ဆောက်ရန် မလို | **အများစု ရှိပြီး** |
| 3 | ခွင့်ပြုသူအတွက် Telegram Approve / Reject ခလုတ် | **ရှိပြီးသား** — submit လျှင် `onSubmittedTelegram` → `offerApprovalButtons()` က Approve / Reject / +30m / +1h / Open card ပို့သည်; `actApprove()` က အဆင့်များစွာ workflow ကို ကိုင်တွယ်သည်; `actBeginReject()` + နောက်စာသားကို `handleRejectText()` က အကြောင်းပြချက်ယူသည်; `wfa:av` → `offerAssignVehicle()` → `wfa:pv` / `wfa:pd` (ကား/ဒရိုက်ဗာ ရွေး) ကို `cars.assign` permission စစ်ပြီး token TTL ဖြင့် လုပ်သည် | **လုပ်ရန် မလို** — follow-up စာရင်းမှ ဖယ်ထားသည် | — | **ရှိပြီးသား** |
| 4 | အချိန်/ရက်စွဲ စစ်ဆေးမှု ပိုတင်းခြင်း | **အများစု ရှိပြီး** — button လမ်းကြောင်း: 7 ရက်အတွင်း slot ရှိသောရက်သာ (`availableWeekDaysStatic`), past/နောက်ဆက်တွဲမရှိသော Start ဖျောက် (`wizardStartSlotsStatic`), Start 15:30 ကျော် ငြင်း (`carWarnStartTooLate`), End က Start+30m မှ 17:30 အထိ, End ≤ Start / > 17:30 / past ငြင်း (`actCarEnd`), လူ 1–60 (`actCarPax`, `setCarField`); typed: မမှန် date/time/pax သတိပေး, End ≤ Start ကို Start+2h ပြင်သည် (`ensureEndAfterStart`); Submit: destination ≥ 2, start/end/pax ရှိ, End > Start, future စစ် (`actCarSubmit`); API: `createCarRequest`/`updateCarRequest` က End > Start, past window, past start (5 min grace) စစ် | **ကျန်သော ကွက်လပ်:** (၁) typed/API လမ်းကြောင်းတွင် 17:30 ပိတ်ချိန် မစစ် (wizard တွင် warning သာပြ၊ Submit/API က မငြင်း)၊ (၂) typed date ကို 7 ရက်ထက် နောက်သို့ ခွင့်ပြုသည် (Submit/API တွင် 7-day limit မရှိ)၊ (၃) `startTimeWarningStatic` warning ကို Submit တွင် block မလုပ် | ဤ ၃ ချက်ကို Submit နှင့် `CarsService` တွင် တူညီစွာ စစ် (block + ရှင်းသော error) | မှားသော စာရင်းများ လျော့သည် | **ကျန် (အသေးစား)** |

### 12.2 တန်ဖိုးအလယ်အလတ်

| # | အကြံ | လက်ရှိ | အကြံပြုချက် | တန်ဖိုး |
|---|---|---|---|---|
| 5 | `/car status` | ကိုယ့်တောင်းဆိုချက် အခြေအနေကို Telegram မှ မကြည့်နိုင် | နောက်ဆုံး တောင်းဆိုချက် (သို့) လက်ရှိ ခရီးစဉ်များ၏ အခြေအနေကို တိုက်ရိုက်ပြန်ပေးခြင်း | အခြေအနေ စစ်ရန် admin သို့ မဝင်ရ |
| 6 | ပြန်တက်ခရီးကို မူလခရီးစဉ်နှင့် ချိတ်ဆက်ခြင်း | ပြန်တက်ခရီးကို သီးခြား စာရင်းအဖြစ် သိမ်းသည် | ပြန်တက်ရန် ရွေးလျှင် မူလ outbound ကို ရွေးစေပြီး pickup ကို အလိုအလျောက် ဖြည့်ခြင်း; admin တွင် အတွဲအဖြစ် မြင်ရမည် | ထပ်ရိုက်ရမှု လျော့ပြီး အတွဲ ရှာရလွယ်သည် |
| 7 | ထပ်နေသော ခရီးစဉ် သတိပေးချက် | READY မတိုင်မီ ထပ်နေမှုကို မစစ် | ကိုယ်တိုင် (သို့) ကား တစ်စီးတည်း အချိန်ထပ်နေလျှင် READY မတိုင်မီ သတိပေးခြင်း | ခရီးစဉ် ထပ်နေမှု လျော့သည် |
| 8 | Admin စာရင်းကို Telegram အချက်အလက်နှင့် ပိုက်ဆက်ခြင်း | မည်သည့် chat/user မှ လာသည်၊ မည်သည့် အဆင့်တွင် ရပ်နားသည် ကို မမှတ်ထား | Wizard အဆင့်နှင့် chat/user အချက်အလက်ကို မှတ်တမ်းတင်ခြင်း | ပြဿနာရှာရ လွယ်သည် |

### 12.3 တန်ဖိုးနည်း (နောက်မှ)

| # | အကြံ | လက်ရှိ | အကြံပြုချက် | တန်ဖိုး |
|---|---|---|---|---|
| 9 | READY အဆင့်မှ "တည်းဖြတ်" ခလုတ် | Undo ဖြင့် တစ်ဆင့်စီ နောက်ပြန်ရသည် | READY အဆင့်မှ ရက်စွဲ/အချိန် ပြန်ပြင်နိုင်ခြင်း | ပြင်ရန် အသစ်ပြန်စရမှု လျော့သည် |
| 10 | အသုံးပြုသူ စစ်ဆေးမှု ပိုတင်းခြင်း | စာရင်းမရှိသူကို တားထားပြီး | ရှင်းလင်းသော စာတိုဖြင့် တားခြင်း၊ စာပို့မှု အရေအတွက် ကန့်သတ်ခြင်း | အလွဲသုံးမှု လျော့သည် |

### 12.4 အကြံပြုအစီအစဉ် (code-check ပြီးနောက်)

- **ပထမအဆင့်:** #1 — TTL ကုန်/restart ဖြစ်လျှင် wizard draft မပျောက်စေခြင်း။ (§12.5)
- **ဒုတိယအဆင့်:** #2 (အလယ်အလတ် ခွင့်ပြုချက် အသိပေးချက် ဖွင့်ရုံ) နှင့် #4 (typed/API 17:30 + 7-day စစ်ဆေးမှု) — နှစ်ခုလုံး အလုပ်အနည်းငယ်သာ။ (§12.6)
- **တတိယအဆင့်:** #5, #6, #7, #8, #9, #10 — နောက်ပိုင်း တိုးချဲ့အလုပ်များ။
- **#3 ကို မလုပ်ရ:** Approve / Reject / shift / assign ခလုတ်များ ရှိပြီးသား။

---

## 12.5 Design — §12.1 #1: TTL ကုန်သော wizard draft ကို DB တွင် သိမ်းပြီး ပြန်ဆက်နိုင်ခြင်း

**Status:** Design သာ — code မပြောင်းရသေးပါ။

### 12.5.1 လက်ရှိ အပြုအမူ (code-checked)

- Live draft သည် `TelegramCarActionsService.pendingCarRequests` (Map: chatId → { draft, at }) တွင်သာ ရှိသည်။
- `TelegramCarFormCard` (`telegram_car_form_cards`) သည် card message တစ်ခုစီ၏ chatId, messageId, flowType, status (`OPEN`/`SUBMITTED`/`CANCELLED`/`SUPERSEDED`/`EXPIRED`), expiresAt, attempts ကိုသာ မှတ်သည်။ draft ၏ အချက်အလက် မပါ။
- TTL (`telegram.car_form_ttl_minutes`, default 30) ကျော်လျှင် — text ပို့လျှင် `carFormExpired` (keyboard မရှိ) ပို့ပြီး draft ဖျက်; button နှိပ်လျှင် `carToastExpired` ပြန်ပြီး ဘာမှမလုပ်; `sweepCarCards()` က `deleteMessage` ဖြင့် card ဖျက်သည်။
- Backend restart လျှင် `recoverOrphanCards()` က `OPEN` card အားလုံးကို `SUPERSEDED` လုပ်ပြီး sweep က ဖျက်သည်။ draft ပျောက်သည်။

### 12.5.2 Data model (Prisma migration အသစ်)

တစ် chat တွင် live/recoverable draft တစ်ခုသာ ရှိစေရန် `chatId` ကို primary key လုပ်သည်။ Card tracker နှင့် ခွဲထားရခြင်းမှာ card row ကို sweep က ဖျက်သော်လည်း draft က recovery window အတွင်း ဆက်ရှိနေရမည်ဖြစ်သောကြောင့် ဖြစ်သည်။

```prisma
model TelegramCarFormDraft {
  chatId        String    @id
  draft         Json      // wizard/extras fields; transient "submitting" မပါ
  flowType      String    // wizard_new | wizard_return | chooser | return_compact
  stage         String?   // DATE | START | END | PASSENGER | READY | CHOOSER | COMPACT
  status        String    @default("ACTIVE") // ACTIVE | EXPIRED | CONSUMED | CANCELLED | SUPERSEDED
  expiresAt     DateTime  // ACTIVE: နောက် TTL ကုန်ချိန်
  recoverUntil  DateTime? // EXPIRED: ပြန်ဆက်နိုင်သည့် နောက်ဆုံးအချိန်
  cardMessageId Int?      // expired prompt ကို edit လုပ်ရန် / stale guard အတွက်
  createdAt     DateTime  @default(now())
  updatedAt     DateTime  @updatedAt

  @@index([status, recoverUntil])
  @@map("telegram_car_form_drafts")
}
```

- `TelegramCarFormCard.status` တွင် တန်ဖိုးအသစ် `RECOVERABLE` ထည့်သည် (String column ဖြစ်၍ enum migration မလို)။
- Recovery window ကို v1 တွင် constant **24 နာရီ** ထားသည် (setting အသစ် မလုပ်ပါ)။
- Draft payload အများဆုံး byte limit (ဥပမာ 8 KB) စစ်ပြီး သိမ်းသည်။

### 12.5.3 သိမ်းသည့်နေရာ (write points)

- Helper အသစ် ၂ ခု: `saveDraft(chatId, entry)` (upsert; `expiresAt = now + carFormTtlMs`, `stage = wizardStepStatic` သို့မဟုတ် chooser/compact) နှင့် `clearDraft(chatId, status)` (`CONSUMED`/`CANCELLED`/`SUPERSEDED`).
- ခေါ်မည့်နေရာများ: `handleCarCommand` (chooser / wizard အစ), `handleCarText` (field တစ်ခုပြောင်းတိုင်း + touch), `actCarNew`, `actCarBack`, `actCarSlot`, `actCarDay`, `actCarPax`, `actCarQuickTime`, `actWizardStart`, `actCarEnd`, `actCarUndo`, `actCarextra`, `actCarCancel`, `actCarSubmit` (အောင်မြင် → `CONSUMED`; မအောင် → `ACTIVE` ပြန်သိမ်း).
- ရေးမရလျှင် logger.warn သာ လုပ်ပြီး wizard ကို မရပ်ပါ (live session တွင် memory က ဆက်အလုပ်လုပ်သည်)။
- `submitting` flag ကို DB မသိမ်း။ `createdId`/`docNumber` ကိုတော့ သိမ်းသည် — submit မအောင်ဘဲ ပြန်ကြိုးစားလျှင် DRAFT နှစ်ခု မဖြစ်စေရန် ရှိပြီးသား idempotency ကို ထိန်းသည်။

### 12.5.4 TTL ကုန်ချိန် အပြုအမူ နှင့် ခလုတ်များ

TTL ကုန်ကြောင်း တွေ့သည့်နေရာ (text, button tap, `liveCarDraft()`, sweep) အားလုံးတွင် တူညီစွာ —

1. Draft row: `status = EXPIRED`, `recoverUntil = now + 24h`, `expiresAt = now`။
2. Card row: `status = RECOVERABLE`, `expiresAt = null` (sweep က မဖျက်ရန်), `cardMessageId` ကို သိမ်း။ Card ကို **ဖျက်မည် မဟုတ်** — တူညီသော message ကို expired prompt အဖြစ် edit လုပ်သည်။
3. Expired prompt (keyboard ပါ):

```
⏰ <b>အချိန်ကုန်သွားပါပြီ — ဆက်လုပ်နိုင်ပါသည်</b>
📝 သိမ်းထားသည့် အချက်အလက်: {dest} · {day} · {time} · 👥 {pax}
[▶️ ဆက်လုပ်မယ်]  [🆕 အသစ်စမယ်]
[❌ ပိတ်မယ်]
```

4. Callback အသစ်: `wfa:carresume` (argument မလို; chatId + card messageId ဖြင့် သိသည်; 64-byte limit အောက်)။ `CAR_FORM_ACTIONS` ထဲ ထည့်ရမည်။ `wfa:carnew` နှင့် `wfa:carcancel` ကို ရှိပြီးသား ပြန်သုံးသည်။
5. `actCarResume(chatId, callbackId, messageId)`:
   - `TelegramCarFormDraft` (status `EXPIRED`, `recoverUntil > now`) နှင့် `TelegramCarFormCard` (`RECOVERABLE`, messageId === tap လုပ်သော messageId) ကို စစ်။ မကိုက်လျှင် `carToastStaleCard`, မရှိ/ကုန်လျှင် `carToastExpired` ပြီး ပြီးဆုံး။
   - Draft ကို `pendingCarRequests` ထဲ ပြန်ထည့် (`at = now`), `carCardMessages.set(chatId, messageId)`။ DB တွင် draft `ACTIVE`, `expiresAt = now + TTL`, `recoverUntil = null`; card `OPEN`, `expiresAt = now + TTL`။
   - §12.5.5 အရ ကုန်သွားသော အချိန်များကို ပြန်စစ်/rollback။
   - Toast `carToastDraftResumed` ပြန်ပြီး card ကို `sendRawCard` ဖြင့် ပုံမှန် wizard အဖြစ် ပြန်ရေးသည် (ရပ်ခဲ့သည့် stage မှ ဆက်)။
6. `wfa:carnew` (သို့ `wfa:carcancel`) ကို expired prompt တွင် နှိပ်လျှင် — `ACTIVE` draft မရှိသဖြင့် ရှိပြီးသား `actCarNew`/`actCarCancel` က `carToastExpired` ပြန်မည့်အစား expired/recoverable draft ရှိမရှိ စစ်ပြီး: `carnew` → draft အဟောင်း `SUPERSEDED`, card အဟောင်း ဖျက်/အစားထိုး၍ wizard အသစ် (`isWizard = 1`) ဖွင့်; `carcancel` → draft `CANCELLED`, card ကို "ပိတ်ပြီး" စာသား keyboard မရှိဖြင့် edit, sweep က ဖျက်။
7. Stale guard: expired prompt ၏ messageId ကို `carCardMessages` တွင် ဆက်ထားသည် (live session); restart နောက် tap လျှင် DB card row ၏ messageId နှင့် တိုက်စစ်သည်။ ဟောင်းသော card မှ နှိပ်လျှင် `carToastStaleCard`။

### 12.5.5 ပြန်ဆက်ချိန် စစ်ဆေးမှု (resume validation / rollback)

သက်တမ်းကုန်ပြီးနောက် ပြန်ဆက်လျှင် ရွေးထားသော အချိန် ကုန်သွားနိုင်သည်။ Helper အသစ် `resumeDraftStatic(draft, nowMs)` (pure function, `telegram-car-form.util.ts`) က အောက်ပါအတိုင်း ဆုံးဖြတ်သည် —

- Wizard mode: `availableWeekDaysStatic(now)` တွင် `wDate` မရှိ → `wDate/wStart/wEnd/wPax` + `start/end/slot/passengers` ရှင်း၍ **DATE** သို့ ပြန် (destination, pickup, notes, returnTrip ကို မဖျက်)။
- ရက်ရှိသော်လည်း `wizardStartSlotsStatic(wDate, now)` တွင် `wStart` မရှိ → `wStart/wEnd/wPax` + `start/end/slot/passengers` ရှင်း၍ **START** သို့ ပြန်။
- Start ရှိသော်လည်း `dayEndTimeSlotsStatic(wDate, wStart, now)` တွင် `wEnd` မရှိ → `wEnd/wPax` + `end/passengers/slot` ရှင်း၍ **END** သို့ ပြန်။
- Return compact / ဟောင်း non-wizard draft: `start` သည် past သို့မဟုတ် 17:30 ကျော်လျှင် `start/end` ရှင်း၍ time ရွေးသည့်အဆင့်သို့ ပြန် (pickup/notes မဖျက်)။
- တစ်ခုခု roll back ဖြစ်လျှင် card တွင် `carResumeAdjusted` ({stage}) သတိပေးစာသား ထည့်ပြီး toast နှင့် ပြောမည်။

### 12.5.6 Restart recovery

- `recoverOrphanCards()` ကို ပြောင်းသည် — `OPEN` card တစ်ခုစီအတွက် `telegram_car_form_drafts` (status `ACTIVE`) ရှိမရှိ စစ်:
  - ရှိပြီး `expiresAt > now` → card ကို မဖျက်; draft ကို `pendingCarRequests` နှင့် `carCardMessages` ထဲ ပြန်တင်၍ wizard ကို ဆက်သုံးနိုင်စေသည်။
  - ရှိပြီး `expiresAt <= now` → expired prompt သို့ ပြောင်း (§12.5.4 အတိုင်း)။
  - မရှိ (draft မသိမ်းရသေးသော ဟောင်း card) → လက်ရှိအတိုင်း `SUPERSEDED` + sweep ဖျက်။
- Restore ကို startup တစ်ကြိမ်သာ လုပ်သည်; sweep timer နှင့် ထပ်မတင်ရ။

### 12.5.7 Cleanup / retention / safety

- `sweepCarCards()`: `RECOVERABLE` card များကို မဖျက်ပါ; draft ၏ `recoverUntil <= now` ဖြစ်လျှင် `deleteMessage`, card row `EXPIRED` + `cleanedAt`, draft row ဖျက် (purge)။
- Auto-clean ကတိမပျက်: OPEN card (TTL ကုန်လျှင် expired prompt, 24h နောက် ဖျက်), CANCELLED (5 မိနစ်), SUPERSEDED (ချက်ချက်), SUBMITTED (မဖျက်) — အားလုံး အတိုင်းသား။
- `/car` အသစ်ဖွင့်လျှင် ရှိပြီးသား expired/recoverable card ကို supersede လုပ်ပြီး draft အဟောင်း `SUPERSEDED` (လက်ရှိ `supersedeOpenCards` ကို `RECOVERABLE` ပါ ထည့်)။
- Submit အောင်မြင်/ Cancel လုပ်လျှင် draft row ကို ချက်ချင်း `CONSUMED`/`CANCELLED` လုပ်ပြီး 24h မစောင့်ပါ။
- Draft တွင် user ရိုက်ထည့်ထားသော destination/pickup/notes/passengers သာ ပါသည်; password/token မပါ။

### 12.5.8 Template keys အသစ် (Driver Messages)

`DriverTemplates`, `DEFAULT_DRIVER_TEMPLATES`, `DriverTemplatesDto` (`settings.controller.ts`), `frontend/src/pages/Settings.tsx` Driver Messages list တို့တွင် ထည့်ရမည် —

| Key | Default (အကြမ်း) |
|---|---|
| `carExpiredRecoverTitle` | `⏰ <b>အချိန်ကုန်သွားပါပြီ — ဆက်လုပ်နိုင်ပါသည်</b>` |
| `carExpiredRecoverBody` | `📝 သိမ်းထားသည့် အချက်အလက်: {summary}` |
| `carExpiredResumeButton` | `▶️ ဆက်လုပ်မယ်` |
| `carExpiredNewButton` | `🆕 အသစ်စမယ်` |
| `carToastDraftResumed` | `ဆက်လုပ်ပါ — အချိန်ပြန်စတွက်ပြီးပါပြီ` |
| `carResumeAdjusted` | `⚠️ ရွေးထားသည့် အချိန် ကုန်သွားသဖြင့် {stage} အဆင့်သို့ ပြန်သွားပါပြီ` |

`btnCancel` ကို "❌ ပိတ်မယ်" အတွက် ပြန်သုံးသည်။ `carFormExpired`, `carToastExpired`, `carToastStaleCard` ကို ဆက်သုံးသည်။

### 12.5.9 ထိမည့် file များ

| File | ပြောင်းလဲမှု |
|---|---|
| `backend/prisma/schema.prisma` | `TelegramCarFormDraft` model အသစ် |
| `backend/prisma/migrations/<timestamp>_telegram_car_form_drafts/migration.sql` | table + index အသစ် (additive only) |
| `backend/src/cars/telegram-car-actions.service.ts` | `saveDraft`/`clearDraft`; TTL ကုန်လျှင် expired prompt (မဖျက်); `actCarResume`; `actCarNew`/`actCarCancel` expired case; `recoverOrphanCards`; `sweepCarCards` (`RECOVERABLE`); `supersedeOpenCards`; `CAR_FORM_ACTIONS` ထဲ `carresume` |
| `backend/src/cars/telegram-car-form.util.ts` | `resumeDraftStatic(draft, nowMs)` rollback helper |
| `backend/src/settings/driver-templates.ts` | key အသစ် ၆ ခု + default |
| `backend/src/settings/settings.controller.ts` | `DriverTemplatesDto` key အသစ်များ (ယခင် `d716025` ကဲ့သို့ အားလုံး ထည့်ရမည်) |
| `frontend/src/pages/Settings.tsx` | Driver Messages list တွင် key အသစ်များ |
| `backend/test/telegram-car-request.test.ts` | လက်ရှိ TTL test များ (text expiry, expired Submit tap, auto clean) ကို အပြုအမူအသစ်အတိုင်း ပြင်ရမည်; resume/new/stale cases ထည့် |
| `backend/test/telegram-car-form-draft-recovery.test.ts` (အသစ်) | resume rollback, 24h purge, restart restore, submit/cancel က draft ရှင်းမှု |
| `backend/test/telegram-driver-templates-wiring.test.ts`, `telegram-driver-messages-templates.test.ts`, `telegram-driver-template-history.test.ts` | key အသစ် wiring/count |

မထိရ — `CarsService` validation, legacy cron, `/car` ရဲ့ New/Return wizard flow အဆင့်များ, driver flow, Production `:80` (ဒီအဆင့်တွင် မထိ)။

### 12.5.10 Test နှင့် စစ်ဆေးမှု အစီအစဉ်

1. `resumeDraftStatic` unit cases: DATE/START/END တစ်ဆင့်စီ နောက်ပြန်; destination/pickup/notes မပျက်; return compact past start.
2. TTL ကုန် → card မဖျက်ဘဲ expired prompt ပြင်ဆင်; `wfa:carresume` → draft ပြန်လာ, `expiresAt` အသစ်, ရပ်ခဲ့သည့် stage မှ ဆက်, Submit အောင်။
3. TTL ကုန် → `wfa:carnew` → wizard အသစ်; `wfa:carcancel` → ပိတ်။
4. `wfa:carresume` ကို ဟောင်း/မကိုက်သော message မှ နှိပ် → `carToastStaleCard`; 24h ကုန်ပြီးမှ နှိပ် → `carToastExpired` + ဖျက်။
5. Restart: service instance အသစ် (mock DB) တွင် ACTIVE draft ပြန်တင်, expired draft က prompt ပြောင်း။
6. `sweepCarCards` က RECOVERABLE ကို 24h မတိုင်မီ မဖျက်; 24h ကျော်လျှင် ဖျက်။
7. Template tests + `tsc --noEmit`; Testing `:8030` deploy (migration အပါ) → live bot check (expire, resume, new, stale); ပြီးမှ Production ကို အဆင့်လိုက်။

### 12.5.11 Rollout / rollback

- Migration သည် table အသစ်သာ ဖြစ်၍ rollback လုပ်လျှင် code အဟောင်း က မသိသောကြောင့် မထိခိုက် (table ကို ချန်ထား)။
- Rollback target ကို deploy အချိန် `origin/main` ၏ ယခင် commit ဖြင့် မှတ်ရမည်။

---

## 12.6 Design — §12.1 #2: Requester ထံ အခြေအနေ အသိပေးချက် (ရှိပြီးသားနှင့် ကျန်ကွက်လပ်)

**Status:** Design သာ — code မပြောင်းရသေးပါ။

### 12.6.1 Code-checked matrix (2026-12-29) — လက်ရှိ ပို့ပြီးသား

| အခြေအနေပြောင်းလဲမှု | ပို့သည့်နေရာ (file / function) | လက်ရှိ ပို့ပုံ | Template key | Gap? |
|---|---|---|---|---|
| Requester Submit | `telegram-car-actions.service.ts` `actCarSubmit` | Form card ကို "Submitted" card အဖြစ် ပြင်ပြီး "Open in AMS" button | `carSubmittedText` | မလို |
| Final approve | `workflow.service.ts` `approve()` | `notifications.notify` FINAL_APPROVED → in-app + Telegram mirror (text + "Open in AMS" URL) | `workflowApprovedFinalTitle` / `workflowApprovedFinalBody` | မလို |
| **Intermediate approve** | `workflow.service.ts` `approve()` → `notifyRequesterIntermediate()` | `APPROVED_INTERMEDIATE` ရှိသည်၊ သို့သော် `notifyRequesterOnIntermediate` (email-config, **default false**) ဖြင့် ပိတ်ထားသည် | `workflowApprovedIntermediateTitle` / `workflowApprovedIntermediateBody` | **G1 — ကွက်လပ်** |
| Reject | `workflow.service.ts` `reject()` | `REJECTED` → PUBLIC comment ပြသည်; INTERNAL ဆိုလျှင် `wfRejectedInternalBody` သာ | `workflowRejectedTitle` | မလို |
| Car assign / change | `cars.service.ts` assign path | `CAR_ASSIGNED` + `carAssignmentChangedTitle`; shared/live partner ကိုပါ အသိပေး | `carAssignedRequesterTitle` / `carAssignedRequesterBody` | မလို |
| Driver noted | `telegram.service.ts` driver noted handler | `CAR_DRIVER_NOTED` row + mirror | `driverNotedRequesterTitle` / `driverNotedRequesterBody` | မလို |
| Driver arrived / ready | `telegram.service.ts` arrived handler | `CAR_DRIVER_ARRIVED` row + `sendRequesterReadyCard()` (+15/+30 late buttons) | `carReadyTitle` / `carReadyRequesterBody` | မလို |
| Trip depart / start | `telegram.service.ts` depart (Telegram + web) | `sendRequesterEtaCard()` (ETA + extend buttons) | `requesterOverdueTitle` စသည့် ETA keys | မလို |
| T-30 / overdue | `trip-reminders.service.ts` | `sendRequesterT30Card()`, `sendRequesterOverdueCard()` | `requestT30Title`, `requesterOverdueTitle` / `Body` | မလို |
| ETA / vehicle / driver change | `cars.service.ts` + `telegram.service.ts` `refreshRequesterAfterChange()` | `CAR_TRIP_CHANGED` + requester card refresh | `carsEtaTitle` စသည့် | မလို |
| Time shift | `cars.service.ts` time shift | `CAR_TRIP_CHANGED` (`CAR_TIME_CHANGED`) | `carTimeChangedTitle` / `carTimeChangedBody` | မလို |
| Cancel | `cars.service.ts` cancel | `CANCELLED` (requester/admin wording) | `carsCancelTitleRequester` / `carsCancelTitleAdmin` | မလို |
| Issue / replacement / incomplete | `cars.service.ts` | `CAR_WAITING_REPLACEMENT`, `CAR_REPLACEMENT_ASSIGNED`, `CAR_REQUEST_INCOMPLETE` | `carIssueRequesterTitle`, `carReplacementAssignedTitle`, `carRequestIncompleteTitle` | မလို |
| Trip completed | `cars.service.ts` (leg return / manual close / trip complete) | `TRIP_COMPLETED` | `tripCompletedTitle`, `carTripCompletedTitle`, `carManualCloseRequesterTitle` | မလို |

မှတ်ချက် — Telegram mirror သည် user တွင် `telegramChatId` ရှိမှ ပို့သည် (`mirrorToUser`); မရှိလျှင် in-app notification သာ။ Mirror စာသားတွင် `Open in AMS` button ပါသည် (system setting `telegram.web_url` ရှိမှ)။

### 12.6.2 ကျန်ကွက်လပ် G1 — Intermediate approval ကို CAR_REQUEST အတွက် အမြဲ အသိပေးခြင်း

- **ဘယ်နေရာက ပို့မလဲ:** `backend/src/workflow/workflow.service.ts` → `notifyRequesterIntermediate(request, nextLevel)`. လက်ရှိ parameter တွင် `docType` မပါသဖြင့် `docType` ထည့်ပြီး `CAR_REQUEST` ဖြစ်လျှင် email-config setting ကို မစစ်ဘဲ `notifications.notify` ကို အမြဲ ခေါ်မည်။ အခြား module များအတွက် setting gate ကို မပြောင်းပါ။
- **ပို့ပုံ:** ရှိပြီးသား `notifications.notify({ userId: requesterId, type: 'APPROVED_INTERMEDIATE', title, body, link: '/requests/{id}' })` → in-app row + Telegram mirror (အခြား အားလုံးနှင့် တူသည်; နေရာအသစ် မလို)။
- **စာသား template:** key အသစ် မလို — ရှိပြီးသား `workflowApprovedIntermediateTitle` ("Request {p1} approved at level {p2}") နှင့် `workflowApprovedIntermediateBody` ({p1}=title, {p2}=nextLevel) ကို ဆက်သုံးမည်။ လိုလျှင် နောက်ပိုင်း Settings မှ စာသားပြင်နိုင်သည်။
- **Dedupe:** signature ဖြစ်သည့် အချိန်တစ်ကြိမ်သာ (လက်ရှိ `approve()` intermediate branch အတိုင်း); ထပ်မပို့။
- **မလုပ်ရန် အကြံပြု (G2 — single live status card):** status အားလုံးကို message တစ်ခုတည်း edit လုပ်ခြင်းသည် ရှိပြီးသား rich cards (ready card, ETA card, T30, overdue) နှင့် ထပ်နိုင်ပြီး ပြောင်းလဲမှု ကြီးသည်။ လက်ရှိ notification များက လုံလောက်သဖြင့် v1 တွင် မလုပ်ရန်။

### 12.6.3 ထိမည့် file / test

| File | ပြောင်းလဲမှု |
|---|---|
| `backend/src/workflow/workflow.service.ts` | `notifyRequesterIntermediate` တွင် `docType` လက်ခံပြီး `CAR_REQUEST` အတွက် setting gate ကျော်; call site က `docType` ပို့ရန် |
| `backend/test/notifications-email.test.ts` | default setting အပြုအမူ မပြောင်းကြောင်း ဆက်စစ်; CAR_REQUEST gate-skip case ထည့် |
| `backend/test/telegram-car-requester-notify.test.ts` (အသစ်) သို့ workflow test ရှိရာတွင် | intermediate approve → requester ကို `APPROVED_INTERMEDIATE` notify ရမည်; non-car module သည် setting false ဖြင့် မပို့ကြောင်း ဆက်ရှိရမည် |

မထိရ — DB schema, template keys, `notifications.service.ts`, `telegram.service.ts`, `/car` wizard။

### 12.6.4 စစ်ဆေးမှု

- Unit: CAR_REQUEST intermediate approve 2 အဆင့် workflow တွင် level 1 ပြီးနောက် requester notification row တစ်ခု တည်ရှိ; setting false ဖြစ်နေသော်လည်း ပို့သည်; အခြား doc type တွင် မပို့။
- Testing `:8030`: live bot မှာ 2-level workflow ဖြင့် စမ်း, requester chat (employee1) တွင် စာသား + "Open in AMS" button ရရှိကြောင်း စစ်။

---

## 12.7 Implemented — ရုံးချုပ်ပြန် wizard: END အဆင့် ဖျောက်ပြီး ETA အလိုအလျောက် (2026-12-29; Testing `:8030` + Production `:80`)

**Status:** ✅ Done on Testing `:8030` နှင့် Production `:80` (commit `29cab6e` / deploy checkout `1280f57`).

### 12.7.1 အပြုအမူ (အတည်ပြုပြီး)

- ရုံးချုပ်ပြန် wizard (`returnTrip=1`, `isWizard=1`) အဆင့်များ — **DATE → START → PASSENGER → READY**; **3️⃣ END အဆင့် မပြ**။
- Start ရွေးပြီးတာနဲ့ End ကို **Start + 2 နာရီ (အများဆုံး 17:30)** အလိုအလျောက် ထားသည်။ END ခလုတ် grid (Start+30, +60 …) ပေါ် ကိုက်သည့် အကြီးဆုံးအချိန်ကို ယူသည် — ဥပမာ 09:00 → 11:00; 15:30 → 17:30; 15:45 → 17:15; 17:15 နောက်ပိုင်း room မရှိလျှင် Start ကို ငြင်း (`carWarnStartTooLate`).
- READY card တွင် `✅ ပြန်ရောက်မည့်အချိန်: {end}` ပြသည်။ ပြောင်းလိုသူအတွက် **`✏️ ပြန်ရောက်ချိန် ပြောင်းမယ်`** (`carBtnChangeEta`, callback `wfa:caretaedit`) ခလုတ်ပါသည်။ နှိပ်လျှင် END slots (Start+30 မှ 17:30 အထိ၊ လက်ရှိ ETA တွင် ✓) ပေါ်သည်; ရွေးပြီးလျှင် လိုက်ပါသူ အရေအတွက် မပျက်ဘဲ READY သို့ ပြန်သည်။
- Typed/shorthand လမ်းကြောင်းလည်း အတူတူ — Start ပြောင်းလျှင် auto ETA အသစ် တွက်; `End:` ဖြင့် ကိုယ်တိုင်ထည့်လျှင် ထိုအချိန်ကို ထိန်း (`etaManual`).
- Undo — return wizard တွင် READY → PASSENGER → START → DATE (END မပါ); ETA ရွေးနေစဉ် Undo လျှင် ETA မပြောင်းဘဲ ပြန်။
- New Car Request wizard (returnTrip မဟုတ်)၊ chooser card နှင့် legacy return compact card ကို မပြောင်းပါ။

### 12.7.2 ထိခဲ့သော file များ

| File | ပြောင်းလဲမှု |
|---|---|
| `backend/src/cars/telegram-car-form.util.ts` | `returnAutoEndHhmmStatic` (Start+2h, cap 17:30, grid snap) |
| `backend/src/cars/telegram-car-actions.service.ts` | `wizardStepStatic` (return END skip), `applyReturnAutoEndStatic`, `syncWizardFromDraft`, `actWizardStart`, `actCarEnd`, `actCarUndo`, `actCarEtaEdit`, `wizardKeyboard` (change-ETA button + ✓), `CAR_FORM_ACTIONS`, `setCarField` (manual ETA) |
| `backend/src/settings/driver-templates.ts` | `carBtnChangeEta` key + default |
| `backend/src/settings/settings.controller.ts` | `DriverTemplatesDto.carBtnChangeEta` |
| `frontend/src/pages/Settings.tsx` | Driver Messages list — change-ETA button field |
| `backend/test/telegram-car-request.test.ts` | return flow tests အသစ်အတိုင်း update + auto ETA / change-ETA / undo cases |

### 12.7.3 စစ်ဆေးမှု ရလဒ်

- `node -r ts-node/register/transpile-only test/telegram-car-request.test.ts` → **315 checks, 0 failed**
- `telegram-driver-templates-wiring.test.ts` 28 passed; `telegram-driver-messages-templates.test.ts` 26 passed; `telegram-driver-template-history.test.ts` 10 passed; `telegram-odo-reject-templates.test.ts` 7 passed.
- Backend `tsc --noEmit` exit 0; frontend `tsc --noEmit` exit 0; `git diff --check` clean.
- Commit: `29cab6e` — `feat(cars): auto ETA on return wizard and skip the END step` (pushed `origin/main`).

### 12.7.4 Testing `:8030` deploy

- Command: `ROLLBACK_COMMIT=b651a7a NO_PULL=1 bash scripts/server/deploy-testing.sh` → exit 0 (log `/tmp/test-deploy-29cab6e.log`).
- Provenance: checkout `29cab6e`, backend image `29cab6e`, frontend image `29cab6e`; health ok; odo parity gate PASS; SSE gate PASS.
- Live check (compiled `/app/dist`, mock Telegram calls — real chat ကို စာမပို့၊ real test DB, chat `1501493695` employee1): **13/13 PASS** — chooser → return title + DATE → START 09:00 → auto ETA 11:00, END prompt/buttons မပြ → PASSENGER → READY ETA 11:00 + change button → change-ETA 09:30–17:30, ✓ 11:00 → 12:00 ရွေး (pax 2 မပျက်) READY ပြန် → Cancel ပိတ်။ Test DB card row သန့်ရှင်း (left 0); real Telegram message မပို့။

### 12.7.5 Production `:80` deploy (2026-12-29) — Done

- **Pre-deploy state:** Production `BUILD_COMMIT` backend/frontend `fe91954`; health ok (env production, db up, uploads ok); server repo HEAD `1280f57`; diff `fe91954..1280f57` = code file 6 ခု၊ migration အသစ် မရှိ။
- **Backups (before deploy):**
  - `backups/ams-prod_2026-12-29_045710.sql.gz` — 112 tables, 1.2M။
  - `backups/ams-uploads_2026-12-29_045710.tgz` — 370 files, 50M။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=fe91954 NO_PULL=1 bash scripts/server/deploy-prod.sh` → exit 0 (log `/tmp/prod-deploy-29cab6e.log`)။
- **Verification:**
  - `BUILD_COMMIT` — backend `1280f57`, frontend `1280f57`; provenance gate PASS (checkout/image 1280f57)။
  - Health ok (env production, db up, uploads ok); UI `:80` 200; containers recreated at `2026-12-29T05:00Z`။
  - Night-clock gate: run-all 162/162 suites passed; phase1-leg-sync-consolidation 8/8 passed; odo-status parity gate PASS; SSE gate PASS။
  - Backend logs error/fail count 0; `dist` တွင် `caretaedit` (4) နှင့် `returnAutoEndHhmmStatic` (2) ပါ။
  - DB: migration အသစ် မရှိ; `telegram.driver.templates` မပြောင်း (custom override ရှိသော်လည်း `carBtnChangeEta` သည် default merge မှ ရ); `telegram.car_form_ttl_minutes` မထည့် (default 30)။
- **Rollback နည်း A (ready, target `fe91954`):**
```
cd /opt/admin
git checkout fe91954
ROLLBACK_COMMIT=fe91954 NO_PULL=1 bash scripts/server/deploy-prod.sh
# verify BUILD_COMMIT fe91954, health, UI 200
git checkout main
```
  DB restore ကို လိုအပ်မှသာ backup `ams-prod_2026-12-29_045710.sql.gz` / uploads `ams-uploads_2026-12-29_045710.tgz` မှ ပြန်သုံးမည်။
- **Production live Telegram check:** မလုပ်ထားပါ (Testing `:8030` live check 13/13 ဖြင့် အတည်ပြုထားပြီး; Production တွင် deploy verification များသာ စစ်သည်)။

---

## 12.8 Follow-up အကြံပြုချက် (2026-12-29) — ရုံးချုပ်ပြန် wizard: Auto Pickup အသတိပေးစာသား (Reminder)

**Status:** ✅ Done on Testing `:8030` နှင့် Production `:80` (commit `f86ef8a` / deploy checkout `d69291f`)။
**အခြေအနေ:** Requester က ရုံးချုပ်ပြန် wizard ဖွင့်လျှင် Pickup ကို အရင် Trip မှ အလိုအလျောက် ဖြည့်ပေးထားသည်။ ဥပမာ card တွင် `✅ တက်မည့်နေရာ (Pickup): LIVE TEST Trip B` ဟု ပေါ်နေသည်။ ၎င်းသည် ယခု ခရီးစဉ်အတွက် မဟုတ်ဘဲ Requester ၏ **နောက်ဆုံး သွားခဲ့သော ခရီးစဉ် (APPROVED / IN_PROGRESS / COMPLETED) ၏ destination** ဖြစ်သည်။

### 12.8.1 Code-checked အခြေအနေ

- `prefillReturnTrip()` (`backend/src/cars/telegram-car-actions.service.ts`) သည် `requestDocument` ထဲမှ ကိုယ်ပိုင် `CAR_REQUEST` အနက်မှ `orderBy createdAt desc` ပထမဆုံး (APPROVED / IN_PROGRESS / COMPLETED) ၏ `carRequest.destination` ကို ယူသည်။ `Head Office` မဟုတ်လျှင် `draft.pickup = lastDest` နှင့် `draft.notes = "ရုံးချုပ်ပြန် — {lastDest} မှ ပြန်တက်ရန်"` ကို ထည့်သည်။
- Requester သည် ထိုနောက်ပိုင်း အခြားနေရာသို့ သွားခဲ့လျှင် သို့မဟုတ် အရင် Trip ကို ပြန်မသုံးလိုလျှင် Pickup/နေရာ ဟောင်း ကျန်နေမည်။ လက်ရှိ card က Pickup ကို `✅` ဖြင့် ပြထားသဖြင့် "အသင့်ဖြစ်ပြီး၊ မှန်သည်" ဟု ထင်ရသည်။
- Pickup ပြောင်းလိုပါက `Pickup: နေရာအသစ်` ဟု ရိုက်ပို့နိုင်ပြီး လက်ရှိ `applyReturnPickup()` က Pickup နှင့် မှတ်ချက်ကို sync လုပ်ပေးသည်။ သို့သော် ပြောင်းရမည်ဟု သတိမပေးထားပါ။

### 12.8.2 အကြံပြုချက် — Auto Pickup Reminder

- Auto ဖြည့်ထားသော Pickup ရှိလျှင် return wizard card ရှိ Pickup လိုင်းအောက်တွင် သတိပေးစာသားတစ်လိုင်း ထည့်ပါ —

```
⚠️ အရင် Trip ("{last}") မှ အလိုအလျောက် ထည့်ထားသည်။
ပြန်တက်မည့်နေရာ ပြောင်းရင် "Pickup: နေရာအသစ်" ဟု ရိုက်ပြောင်းပါ။
```

- စာသားကို မလိုအပ်လျှင် ခဏဖျောက်နိုင်ရန် ခလုတ်မထည့်ဘဲ စာသားလိုင်းသာ ထားရန် အကြံပြုသည် (card မရှုပ်စေရန်)။
- Requester က Pickup ကို ကိုယ်တိုင် ပြင်ပြီးလျှင် (သို့) ဖျက်လျှင် သတိပေးစာသား ပျောက်သွားမည်။ ပြန်ပြင်ထားကြောင်း အတိုချုပ် ပြချင်လျှင် `✅ Pickup ကို ကိုယ်တိုင် ပြင်ထားသည်` ဟု ပြနိုင်သည် (optional)။
- အရင် Trip မရှိ၍ Pickup auto မဖြည့်ထားလျှင် သတိပေးစာသား မပြပါ (လက်ရှိ `carCardPickupAsk` သာ)။
- Reminder သည် card ၏ DATE / START / PASSENGER / READY အဆင့်အားလုံးတွင် ပြမည် (Pickup လိုင်းသည် အဆင့်အားလုံးတွင် ပါပြီးသား)။ READY မှာ အထူးသတိထားစေရန် စာသားတူတူပင် ပြန်ပြမည်။
- New Car Request wizard တွင် မပြပါ (returnTrip === 1 အတွက်သာ)။

### 12.8.3 အကောင်အထည်ဖော်ရန် အကြမ်း (ခွင့်ပြုမှ လုပ်ရန်)

| File | ပြောင်းလဲမှု |
|---|---|
| `backend/src/cars/telegram-car-actions.service.ts` | `prefillReturnTrip()` တွင် Pickup auto ဖြည့်စဉ် `draft.pickupAuto = 1` (နှင့် `draft.pickupAutoFrom = lastDest`) သတ်မှတ်; `applyReturnPickup()` တွင် user ပြင်လျှင်/ဖျက်လျှင် flag ရှင်း; `renderWizardCard()` တွင် `returnTrip === 1 && pickupAuto === 1` ဖြစ်လျှင် `carReturnPickupAutoNote` လိုင်း ထည့် |
| `backend/src/settings/driver-templates.ts` | key အသစ် `carReturnPickupAutoNote` (default: `⚠️ အရင် Trip ("{last}") မှ အလိုအလျောက် ထည့်ထားသည်။ ပြန်တက်မည့်နေရာ ပြောင်းရင် "Pickup: နေရာအသစ်" ဟု ရိုက်ပြောင်းပါ။`) |
| `backend/src/settings/settings.controller.ts` | `DriverTemplatesDto.carReturnPickupAutoNote` |
| `frontend/src/pages/Settings.tsx` | Driver Messages list — field အသစ် |
| `backend/test/telegram-car-request.test.ts` | auto pickup → reminder ပေါ်; `Pickup:` ပြင်ပြီးနောက် reminder ပျောက်; အရင် Trip မရှိလျှင် reminder မပြ; New wizard တွင် မပြ |

- Template tests (wiring/messages/history) key အသစ်အတွက် update; `tsc --noEmit`။
- Testing `:8030` တွင်သာ live check လုပ်ပြီး Production ကို သီးခြား ခွင့်ပြုချက်ရမှ deploy လုပ်မည်။
- Rollback: schema/migration မလို; template key အသစ်သာ။

### 12.8.4 တန်ဖိုး / ဦးစားပေး

- **တန်ဖိုး မြင့် (အလွယ်တကူ လုပ်နိုင်):** Pickup မှားသော ခရီးစဉ်များ လျော့မည်; အထူးသဖြင့် Requester က နေရာများစွာ သွားခဲ့ပြီး နောက်ဆုံး Trip က ဟောင်းနေချိန်တွင် အထောက်အကူရမည်။
- **အလုပ် အနည်းငယ်သာ:** string flag ၂ ခု + template key ၁ ခု + render လိုင်း ၁ လိုင်း + tests။ Migration မလို။

### 12.8.5 အကောင်အထည်ဖော်မှု (2026-12-29; Testing `:8030` + Production `:80`) — Done

- **Status:** ✅ Implemented on Testing `:8030` နှင့် Production `:80` (commit `f86ef8a` / deploy checkout `d69291f`)။
- **Code changes (commit `f86ef8a`, 5 files, +19 lines; migration မရှိ):**
  - `backend/src/cars/telegram-car-actions.service.ts`: `prefillReturnTrip()` → auto pickup ဖြည့်လျှင် `draft.pickupAuto = 1`, `draft.pickupAutoFrom = lastDest`; `applyReturnPickup()` → requester ကိုယ်တိုင် ပြင်လျှင်/ဖျက်လျှင် flag နှစ်ခု ရှင်း; `renderWizardCard()` → `returnTrip === 1 && pickupAuto === 1` ဖြစ်လျှင် Pickup လိုင်းအောက်တွင် `carReturnPickupAutoNote` လိုင်း ထည့်။
  - `backend/src/settings/driver-templates.ts`: key အသစ် `carReturnPickupAutoNote` (default `⚠️ အရင် Trip ("{last}") မှ အလိုအလျောက် ထည့်ထားသည်။\nပြန်တက်မည့်နေရာ ပြောင်းရင် "Pickup: နေရာအသစ်" ဟု ရိုက်ပြောင်းပါ။`)။
  - `backend/src/settings/settings.controller.ts`: `DriverTemplatesDto.carReturnPickupAutoNote`; `frontend/src/pages/Settings.tsx`: Driver Messages field အသစ်။
- **Tests:** `telegram-car-request.test.ts` 320 checks, 0 failed (reminder ပေါ်/ပျောက်, flag, new wizard မပြ အပါ); driver-templates wiring 28, messages 26, history 10, odo-reject 7 — အားလုံး passed; backend/frontend `tsc --noEmit` exit 0; `git diff --check` clean။
- **Testing `:8030` deploy:** `ROLLBACK_COMMIT=141240e NO_PULL=1 bash scripts/server/deploy-testing.sh` → exit 0 (log `/tmp/test-deploy-f86ef8a.log`); checkout/image `f86ef8a`; health/leg-sync/odo parity/SSE gates PASS။
- **Testing live check (compiled `/app/dist`, mock Telegram calls — real chat ကို စာမပို့; real test DB, chat `1501493695` = employee1, last trip `LIVE TEST Trip B`):** 14/14 PASS — auto pickup + reminder ပေါ် (START/READY အထိ ရှိ), READY auto ETA ရှိ, `Pickup: Updated Place` ပြီးနောက် reminder ပျောက် + note sync, `/skip` ပြီးနောက် reminder မပြ, Cancel ပိတ်, New car request wizard တွင် reminder မပြ။ ဖန်တီးထားသော card row 2 ခု ပြန်ဖျက်ပြီး request document အသစ် မဖန်တီးပါ။
- **Rollback:** Testing အတွက် `ROLLBACK_COMMIT=141240e NO_PULL=1 bash scripts/server/deploy-testing.sh` (docs commit, code ပြန်မလို) — schema/migration မပြောင်းသဖြင့် DB rollback မလို။
- **Settings UI visual check (2026-12-29, Testing `:8030`, build `f86ef8a`):** ✅ browser (sysadmin) → Settings → Driver Messages → `/car — command & form` → Form cards — `Return pickup auto-fill reminder (uses {last})` field (`#carReturnPickupAutoNote`) သည် `Return pickup ask` နှင့် `Return passengers` အကြားတွင် ပေါ်ပြီး default စာသား (မြန်မာ ၂ လိုင်း) နှင့် Preview link ပါသည်; layout ပြဿနာ မရှိ။

### 12.8.6 Production `:80` deploy (2026-12-29) — Done

- **Pre-deploy state:** Production backend `BUILD_COMMIT = 1280f57` (auto-ETA `29cab6e` ပါ); health ok (env production, db up, uploads ok); UI `:80` = 200; `dist` တွင် `carReturnPickupAutoNote` မပါ။ Server repo HEAD `d69291f`; diff `1280f57..d69291f` = backend/frontend file 5 ခု, +19 lines; migration အသစ် မရှိ။
- **Backups (before deploy):**
  - `backups/ams-prod_2026-12-29_052037.sql.gz` — 112 tables, 1.2M, `gzip -t` OK။
  - `backups/ams-uploads_2026-12-29_052037.tgz` — 370 files, 50M။
- **Deploy command:** `cd /opt/admin && ROLLBACK_COMMIT=1280f57 NO_PULL=1 bash scripts/server/deploy-prod.sh > /tmp/prod-deploy-d69291f.log 2>&1` → exit 0။
- **Verification:**
  - Build provenance gate: `checkout: d69291f`, backend image `d69291f`, frontend image `d69291f` — OK။ Backend `/app/dist/BUILD_COMMIT = d69291f`။
  - Health ok (env production, db up, uploads ok, 370 files); UI `:80` = 200; containers recreated at `2026-12-29T05:24Z`။
  - `dist`: backend `carReturnPickupAutoNote` (1), `pickupAuto` (8); frontend `Settings-DI-3M8Ub.js` တွင် `carReturnPickupAutoNote` ပါ။
  - Night gate: run-all 162/162 suites passed; phase1-leg-sync-consolidation 8/8 passed; odoStatus parity PASS; SSE gate PASS။
  - Backend logs error/fail count 0; migration အသစ် မရှိ (`20261227140000_phase7_leg_odo_status` သည် applied ရှိပြီးသား)။
  - Settings DB: `carReturnPickupAutoNote` ကို မထည့်ဘဲ default merge မှ ရသည်; settings row မပြောင်း။
- **Rollback နည်း A (ready, target `1280f57`):**
```
cd /opt/admin
git checkout 1280f57
ROLLBACK_COMMIT=1280f57 NO_PULL=1 bash scripts/server/deploy-prod.sh
# verify build provenance + BUILD_COMMIT 1280f57, health, UI 200
git checkout main
```
  DB restore ကို လိုအပ်မှသာ backup `ams-prod_2026-12-29_052037.sql.gz` / uploads `ams-uploads_2026-12-29_052037.tgz` မှ ပြန်သုံးမည်။ Schema/migration မပြောင်းသဖြင့် DB rollback မလို။
- **Production live Telegram check:** မလုပ်ထားပါ (Testing `:8030` live check 14/14 PASS နှင့် Settings UI browser check ပြီးသား; Production တွင် deploy verification များသာ စစ်သည်)။
