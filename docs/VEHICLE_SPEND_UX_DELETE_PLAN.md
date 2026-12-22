# Vehicle Repairs နှင့် Audited Delete — Deep Review + UI/UX Plan

- မူရင်းနေ့စွဲ: 2026-12-20 · Review နေ့စွဲ: 2026-12-20
- Check လုပ်သည့် code: Server `/opt/admin` · HEAD `00acc3b` (review စဉ်တွင် `git log` ပြသည့် နောက်ဆုံး commit)
- ဖိုင်: `docs/VEHICLE_SPEND_UX_DELETE_PLAN.md`
- Review တွင်ဖတ်သည့် ဖိုင်များ:
  - `frontend/src/pages/Spending.tsx` (1,119 ကြောင်း)
  - `frontend/src/components/ConfirmDialog.tsx`, `frontend/src/components/VehicleFuelModal.tsx`
  - `backend/src/fleet/fleet.service.ts` (2,027 ကြောင်း), `backend/src/fleet/fleet.controller.ts` (630 ကြောင်း)
  - `backend/src/spending/spending.service.ts` (551 ကြောင်း)
  - `backend/test/vehicle-fuel.test.ts`, `backend/test/spending.test.ts`
- ဤဖိုင်သည် အစီအစဉ် (Plan) သာဖြစ်သည်။ Code မပြောင်းရသေးပါ။ Prod data ကို မထိပါ။
- Progress record စည်းမျဉ်း: အလုပ်တစ်ခု ပြီးတိုင်း §၁၀ တွင် နေ့စွဲ / commit / test ဖြင့် အတန်းထည့်ရန်။

## ၀။ အနှစ်ချုပ်

- Audited delete သည် backend တွင် ခိုင်မာသည် — UUID စစ်၊ trip-linked row ကို ငြင်း၊ reason မပါလျှင် 400၊ audit `WARNING` ရေး။
- အားနည်းချက် ကို သုံးအုပ်စု ခွဲနိုင်သည် —
  1. **UI/UX** — Add Spend Entry ၏ Fuel/Vehicle အပိုင်းတွင် preset မကိုက်ခြင်း၊ repair တွင် asset ရွေးလို့ရသော်လည်း ပျောက်သွားခြင်း၊ odometer helper စာသား မှားခြင်း၊ delete dialog တွင် အသေးစိတ် မပြခြင်း။
  2. **Permission / data correctness** — Delete ခလုတ် မြင်ရသော်လည်း 403 ဖြစ်နိုင်ခြင်း၊ From/To filter အလုပ်မလုပ်ခြင်း၊ Petty Cash row နှင့် ချိတ်ဆက်မှု မရှိခြင်း။
  3. **Audit / maintainability** — Audit snapshot တွင် ယာဉ်နံပါတ် မပါခြင်း၊ delete နှင့် audit ကို transaction မထားခြင်း၊ ဖျက်သည့် ကုဒ် နှစ်ခု ပွားနေခြင်း၊ repair delete အတွက် automated test မရှိခြင်း။
- အကြံပြုချက် — P0 (၅) ခုကို အရင်လုပ်ပါ။ ပြီးမှ P1 (audit + duplicate code + test)။ P2 (schema ပြောင်းရသည့် PC link) ကို နောက်ဆုံးထားပါ။

## ၁။ လက်ရှိ Code ဘယ်လိုရှိသလဲ

### ၁.၁ Endpoint များ (`fleet.controller.ts`)

| Endpoint | Permission | လုပ်ငန်း |
|---|---|---|
| `GET /fleet/fuel-fills` | `fleet.read` OR `pettycash.read` | Standalone FUEL အားလုံး + per-vehicle km/L (`listAllFuelFills`) |
| `GET /fleet/vehicle-repairs` | `fleet.read` OR `pettycash.read` | Standalone REPAIR အားလုံး (`listAllVehicleRepairs`) |
| `DELETE /fleet/vehicle-expenses/:id` | `fleet.manage` OR `pettycash.manage` | Fuel/repair ဖျက် — Spend page က သုံးသည် |
| `DELETE /fleet/vehicles/:id/vehicle-repairs/:repairId` | `fleet.manage` OR `pettycash.manage` | ယာဉ်အလိုက် repair ဖျက် (`removeVehicleRepair`) |
| `DELETE /fleet/vehicles/:id/fuel-fills/:fillId` | `fleet.manage` OR `pettycash.manage` | ယာဉ်အလိုက် fuel ဖျက် (`removeVehicleFuelFill`) — VehicleFuelModal က သုံးသည် |

### ၁.၂ ဖျက်သည့် core — `FleetService.deleteStandaloneCarExpense()` (`fleet.service.ts` ~1567)

- `id` ကို UUID regex ဖြင့် စစ်; မကိုက်လျှင် 404။
- Row ကို `findUnique`; `tripId != null`၊ type mismatch၊ FUEL/REPAIR မဟုတ်လျှင် 404။
- `reason` trim ပြီး ဗလာဖြစ်လျှင် 400 (`A reason is required...`)။
- `prisma.carExpense.delete()` — hard delete (row ပျက်မည်)။
- `audit.log()` — action `VEHICLE_REPAIR_DELETED` / `VEHICLE_FUEL_DELETED`၊ module `FLEET`၊ recordId = row id၊ severity `WARNING`၊ `oldValue` တွင် vehicleId/date/amount/litres/odometerKm/description/type၊ `newValue` တွင် `{ reason }`။
- `removeVehicleRepair(vehicleId, repairId, reason, actor)` က vehicleId/model/type/tripId စစ်ပြီး core ကို `typeFilter='REPAIR'` ဖြင့် ခေါ်သည်။
- `removeVehicleExpense(id, reason, actor)` က core ကို တိုက်ရိုက်ခေါ်သည်။

### ၁.၃ အဟောင်း fuel-only path — `removeVehicleFuelFill()` (~1506)

- `deleteStandaloneCarExpense` နှင့် တူသော လုပ်ငန်းကို သပ်သပ် ရေးထားသည်။
- Audit snapshot က type မပါ; message က `Fuel fill not found` ဟု သီးသန့်။
- VehicleFuelModal က ဒီ endpoint ကို ခေါ်သည်။

### ၁.၄ Spend Entry မှ vehicle expense ရေးခြင်း (`spending.service.ts`)

- `POST /spending/entries` — `fuel: { vehicleId, litres, odometerKm }` သို့မဟုတ် `repair: { vehicleId, odometerKm }`။ နှစ်ခုလုံး ပါလျှင် 400။
- Permission ကို `assertPartPermissions` ဖြင့် စစ် (vehicle အတွက် `fleet.manage` OR `pettycash.manage`)။
- `assertNotDuplicate` — ထို vehicle + type + day + amount (+ litres နှင့် odometer ရှိလျှင်) ကိုက်သည့် row ရှိလျှင် 409; operator က allowDuplicate ဖြင့် ပြန်ပို့မှ ရမည်။
- Odometer စစ်ချက် — FUEL အတွက်သာ; နောက်ဆုံး fill ထက် နည်းလျှင် 400။ REPAIR တွင် မစစ်ပါ။
- `$transaction` ထဲတွင် PC EXPENSE row (paidFrom=PETTY_CASH ဖြစ်လျှင်) + CarExpense row (FUEL/REPAIR, tripId null) ကို တစ်ပြိုင်နက် ရေးသည်။ Odometer ပိုမြင့်လျှင် `vehicle.currentMileage` ကို တင်သည်။
- Description တွင် PC code ထည့်သည် — `Fuel — KA-1234 · PC-0012` / `Repair — KA-1234 · PC-0012`။
- Audit `SPEND_ENTRY_CREATED` — `fuelVehicleNo`, `fuelLitres` သာ ပါသည်။ Repair ဖြစ်ကြောင်း သီးသန့် key မရှိ။
- Result တွင် `vehicleExpense` ပြန်ပေးသည်။

### ၁.၅ Frontend — Spend page (`Spending.tsx`)

- အပေါ်ပိုင်း: Entry list card — tab ၅ ခု (`Petty Cash`, `Fuel fills`, `Vehicle repairs`, `Service logs`, `Stock spending`)။ Tab ကို နှိပ်မှ load လုပ်သည်။
- Fuel fills tab — `/fleet/fuel-fills`; ပြသည့်ကော်လံ VEHICLE / DATE / LITRES / AMOUNT / ODOMETER / KM/L (PREV FILL) / Delete။
- Vehicle repairs tab — `/fleet/vehicle-repairs`; VEHICLE / DATE / AMOUNT / ODOMETER / DESCRIPTION / Delete။
- Delete ခလုတ်က `canWrite` (pettycash.manage OR assets.manage OR fleet.manage) ရှိလျှင် ပြ။ `setDeleteTarget({ id, label, kind })`။
- `ConfirmDialog` — title `Delete this entry?`, description `Remove {label}. This is recorded in the audit log.`, reason မဖြစ်မနေလို (`noteRequired`)၊ confirm က `DELETE /fleet/vehicle-expenses/:id` body `{ reason }`။ Dialog က error ကို အတွင်းတွင် ပြ၍ ပိတ်မသွားပါ။
- Add Spend Entry modal — preset ၆ ခု (`General spend`, `Vehicle fuel fill`, `Vehicle repair`, `Machine service`, `Stock purchase`, `Stock issue`)။
- Step 2 တွင် Asset select + Kind of spend + Vehicle box ("Fuel fill for a vehicle" / "Repair for a vehicle")။ Box သည် preset fuel/repair ဖြစ်မှ ရွှေရောင်မျဉ်းဖြင့် active ဖြစ်သည်။
- Fuel box fields — Vehicle (ယာဉ်စာရင်းမှ dropdown), Litres, Odometer, live "Price per litre" ။ Repair box — Vehicle, Odometer (Litres မပါ)။
- `ready` — vehicle ရွေးပြီး amount > 0 ဖြစ်မှ ရ။ `missing` က အလွတ်နေရာကို စာဖြင့်ပြ။ `summary` ("Will record:") က ရေးမည့်အရာကို live ပြ။
- Submit ပြီး modal ပိတ်; အပေါ်တွင် green "Recorded" banner ပြ; toast "Spend recorded"။ Duplicate 409 ဖြစ်လျှင် အတည်ပြု dialog ဖြင့် ပြန်ပို့နိုင်သည်။

### ၁.၆ Test

- `vehicle-fuel.test.ts` — `removeVehicleFuelFill` (reason မပါလျှင် ငြင်း၊ မသိသော id → 404၊ OK ဖြစ်လျှင် row ပျောက် + audit `VEHICLE_FUEL_DELETED`) ကို စစ်သည်။
- REPAIR delete (`removeVehicleRepair` / `removeVehicleExpense` + `VEHICLE_REPAIR_DELETED`)၊ `GET /fleet/vehicle-repairs`၊ Spend Entry မှ repair ရေးခြင်း အတွက် automated test မတွေ့ပါ။ Live (:8030) စမ်းထားပြီးသာ။

## ၂။ အားသာချက်များ

| # | အားသာချက် | အကျိုး |
|---|---|---|
| S1 | Reason ကို backend က အတင်းစစ်သည် (UI တစ်ခုတည်းတွင် မဟုတ်) | API မှ တိုက်ရိုက်ဖျက်လည်း ကျော်လွှားမရ |
| S2 | UUID guard + trip/type/vehicle စစ်ချက် | Invalid id က 500 မဖြစ်ဘဲ 404; trip expense ကို မထိမိ |
| S3 | Audit `oldValue` တွင် amount, litres, odometer, date, description ပါသည် | Row ပျက်သွားလည်း ပြန်ထည့်ရန် အချက်အလက် ပြည့်စုံ |
| S4 | Severity `WARNING` + module `FLEET` | Audit log တွင် လွယ်တွေ့; စစ်ဆေးသူ သတိထားမိမည် |
| S5 | Spend entry တစ်ခုတည်းက PC row + car row ကို `$transaction` ဖြင့် ရေး | ငွေရှိလျက် car record မရှိခြင်း မဖြစ် |
| S6 | Duplicate 409 tripwire — PC code မခွဲမီ စစ်သည် | Numbering မှာ ကွက်မကျ; ထပ်နှစ်ခါ ရေးမိတာ ကာကွယ် |
| S7 | Repair နှင့် fuel ကို တစ် entry တွင် နှစ်ခုလုံး မပို့ရ (400) | ငွေတစ်ခုကို နှစ်နေရာ ရေတွက်မိတာ မဖြစ် |
| S8 | Modal တွင် ၃ အဆင့် + preset chip + live "Will record" + disabled button နှင့် အကြောင်းပြ စာသား | မဖြည့်စုံမီ submit မဖြစ်; ရေးမည့်အရာကို ကြိုမြင်ရ |
| S9 | ConfirmDialog က error ဖြစ်လျှင် ပိတ်မသွား၊ အတွင်းတွင် ပြ | 403/400 စာသား ပျောက်မသွား |
| S10 | Fuel list တွင် per-vehicle km/L (prev fill) တွက်ပြသည် | စားသုံးမှုကို တစ်ချက်တည်း မြင်ရ |
| S11 | Permission ကို picker (read) နှင့် write ခွဲထားသည် | ဖတ်ခွင့်ရှိသူက picker မြင်ရ; ရေးခွင့်ကို route က ထိန်း |

## ၃။ အားနည်းချက်များ — Backend / Data / Audit

| ID | အလယ်အလတ်အန္တရာယ် | တည်နေရာ | ပြဿနာ | သက်ရောက်မှု |
|---|---|---|---|---|
| B1 | မြင့် | `deleteStandaloneCarExpense` | `carExpense.delete()` ပြီးမှ `audit.log()` ကို သပ်သပ် ခေါ်သည် | Audit ရေး fail ဖြစ်လျှင် row ပျက်သွားပြီး audit မရှိ — တိတ်တဆိတ် non-audited delete ဖြစ်နိုင် |
| B2 | မြင့် | audit `oldValue` | `vehicleId` (UUID) သာ ပါ; `vehicleNo` နှင့် PC code မပါ | Audit ဖတ်သူက ဘယ်ယာဉ်လဲ မသိ; ငွေစာရင်းနှင့် ပြန်ချိတ်ရ ခက်သည် |
| B3 | မြင့် | `SPEND_ENTRY_CREATED` audit | `fuelVehicleNo`, `fuelLitres` သာ ပါ | Repair entry ကို fuel နှင့် ခွဲမရ; repair odometer လည်း မမှတ် |
| B4 | အလယ် | `removeVehicleFuelFill` vs `deleteStandaloneCarExpense` | ဖျက်သည့် ကုဒ် နှစ်ခု ပွား; audit `oldValue` ပုံစံ ကွဲ (type မပါ) | နောက်ပြင်ရင် နှစ်နေရာ ပြင်ရ; audit ပုံစံ မညီ |
| B5 | အလယ် | Fuel delete | PC EXPENSE row (နှင့် invoice payment) ကို မထိပါ — design အတိုင်း | Fill ပျက်သွားသော်လည်း ငွေတန်း ကျန်; ချိတ်ဆက်မှုက description စာသား `· PC-xxxx` သာ; UI က သတိမပေး |
| B6 | အလယ် | Delete ပြီးနောက် | `vehicle.currentMileage` ကို ပြန်မချိန် | နောက်ဆုံး fill ကို ဖျက်လျှင် ယာဉ်၏ ပြသမိုင်နံပါတ် မြင့်နေမည်; ငွေစာရင်း/အစီရင်ခံ မှား |
| B7 | အလယ် | `GET /fleet/fuel-fills`, `GET /fleet/vehicle-repairs` | Date filter/pagination/`take` မရှိ; row အားလုံး ပြန် | Row များလာလျှင် စာမျက်နှာ နှေး; From/To filter နှင့် မကိုက် |
| B8 | နည်း | `removeVehicleRepair` | Row ကို နှစ်ခါ query (vehicleId/tripId စစ်ပြီး core က ပြန်စစ်) | အလုပ်ပို (အန္တရာယ်နည်း); ရှင်းရန် core ထဲသို့ vehicleId option ထည့်နိုင်သည် |
| B9 | နည်း | Repair odometer | Guard မရှိ; fuel ၏ "last fill" guard ကို မခံ | Repair odometer မှားထည့်လည်း ဖမ်းမရ (ဖြစ်နိုင်သည့် risk နည်း) |

## ၄။ အားနည်းချက်များ — UI / UX

### ၄.၁ Add Spend Entry — Fuel / Vehicle expand (Step 2)

| ID | အန္တရာယ် | ပြဿနာ | အသုံးပြုသူ ခံစားရမည့်ပုံ |
|---|---|---|---|
| U1 | မြင့် | `Repair` preset တွင် **Asset select enable ဖြစ်နေသည်** (`disabled={usingPurchase || logFuel}` — logRepair မပါ); ဒါပေမယ့် submit က `assetId: logVehicleExpense ? undefined : ...` ဖြင့် ဖြုတ်ပစ်သည် | Asset ရွေး၊ "Will record" တွင် `Asset cost (SERVICE) on AST-…` ပေါ်လာ; submit လုပ်တော့ asset cost မရှိ။ အသုံးပြုသူ ထင်သည့်အတိုင်း မဖြစ် |
| U2 | မြင့် | `vehicles.length === 0` သို့မဟုတ် `fleet.read` မရှိလျှင် Vehicle box ၎င်းတို့ ပျောက်နေမည်; သို့သော် `Vehicle fuel fill` / `Vehicle repair` chip များ ရွေးလို့ရနေဆဲ | Chip ရွေး → vehicle picker မရှိ → "Pick the vehicle to continue." ထွက်ပြီး ဘယ်တော့မှ ရှေ့ဆက်မရ — dead end |
| U3 | အလယ် | Vehicle box ခေါင်းစဉ်နှင့် ဖော်ပြချက် ("no trip needed — writes the petty cash expense and the car's fuel record together") ကို preset မည်သည့်ဟာဖြစ်စေ အမြဲ ပြသည် (active မဟုတ်လျှင် ရွှေရောင်မျဉ်း မရှိရုံ) | General/Service/Purchase preset တွင် "Fuel fill for a vehicle" ဟု ပြနေတာက ငွေတန်း + fuel record ရေးမည်ဟု ထင်မှတ်စေ |
| U4 | အလယ် | Repair preset တွင်လည်း Odometer helper စာသားက "The distance since the last fill and its km/L come from this" ဟု ပြ | Repair တွင် km/L မတွက်; စာသား မမှန် — နားလည်မှု ရှုပ် |
| U5 | အလယ် | Odometer ကို နောက်ဆုံး fill ထက် နည်းထည့်လျှင် error ကို submit ပြီးမှ (server 400) မြင်ရသည်; ဖောင်တွင် "On the clock now: x km" သာ ပြ၊ နောက်ဆုံး fill ၏ မိုင်နှင့် ရက်စွဲ မပြ | ထပ်ခါတလဲ ပြင်ရ; ဖြည့်ရင်းနှင့် မသိ |
| U6 | နည်း | Step 2 hint "a machine, or a car's fuel — pick one" | Repair ပါပြီဖြစ်သော်လည်း စာသား ဟောင်း |
| U7 | နည်း | Repair တွင် supplier invoice link မရ (invoice link section က general/fuel/service သာ) | Fuel က invoice ချိတ်ရသော်လည်း repair က မရ — မညီ |
| U8 | နည်း | Vehicle picker သည် dropdown ရိုးရိုး (ရှာလို့မရ) | ယာဉ်များလာလျှင် ရှာရခက် |
| U9 | နည်း | Duplicate 409 dialog ခေါင်းစဉ်က "This repair looks already recorded" ကို "This spend is already on file" ဟု ပြ | Repair-specific မဟုတ်; သေးငယ် |
| U10 | နည်း | Preset ပြောင်းလျှင် `vehicleId`, `litres`, `odometerKm` ကို မရှင်းပါ (assetId ကိုသာ ရှင်း) | ပြန်ရွေးလျှင် ဟောင်းက ကျန်နေ; မတော်တဆ အရင် vehicle အတွက် ဝင်နိုင် (amount/vehicle ကို user မစစ်မိ) |

### ၄.၂ Fuel fills / Vehicle repairs tab နှင့် Delete dialog

| ID | အန္တရာယ် | ပြဿနာ | အသုံးပြုသူ ခံစားရမည့်ပုံ |
|---|---|---|---|
| U11 | မြင့် | `From` / `To` ရက်စွဲ filter ကို tab အားလုံးတွင် ပြသည်; ဒါပေမယ့် `loadFuelFills()`, `loadRepairs()`, `loadMaint()` က `from`/`to` ကို မသုံးပါ | ရက်စွဲ ရွေးပြီး "ဒီလအတွက်" ဟု ထင်မှတ်; အမှန်တော့ row အားလုံး ပြနေဆဲ — မှားသော စာရင်းတွက်ချက် |
| U12 | မြင့် | Delete ခလုတ်ကို `canWrite = canSpend || canAssetsManage || canFleetManage` ဖြင့် ပြ; endpoints က `fleet.manage` OR `pettycash.manage` လိုသည် | `assets.manage` သမားသာ ဖြစ်လျှင် Delete ခလုတ် မြင်ရ → နှိပ်လျှင် 403 |
| U13 | အလယ် | Delete dialog တွင် "Remove KA-1234 fuel fill" သာ ပြ; amount, date, description, PC code မပါ | Row တစ်ခုတည်း မဟုတ်နိုင်သည့် စာရင်းတွင် မှားသော row ကို ဖျက်မိနိုင် |
| U14 | အလယ် | Fuel fill ဖျက်လျှင် PC EXPENSE row ကျန်မည်ကို dialog မှာ မပြ | ငွေတန်း နှစ်ခု မကိုက်တော့သည့်အခါ အသုံးပြုသူ နားမလည်; "ဖျက်ပြီးပြီ" ထင်နေ |
| U15 | နည်း | Fuel/repair tab တွင် Petty Cash tab ကဲ့သို့ "To correct a row…" မှတ်ချက် မရှိ; ဖျက်ပြီးနောက် toast မရှိ (list ပြန်တင်) | ဘာဖြစ်သွားလဲ ရှင်းလင်းမှု နည်း |
| U16 | နည်း | Fuel/repair ကော်လံတွင် "RECORDED BY" မရှိ; repair တွင် PC code/invoice link မပြ | မည်သူ ရေးထားလဲ / ငွေဘယ်ကနေ ဆက်စပ်လဲ စစ်ရခက် |
| U17 | နည်း | Delete ခလုတ်က စာသား link သေး (`text-xs`); mobile တွင် နှိပ်ရခက် | အသုံးပြုရလွယ်မှု နည်း (a11y) |

## ၅။ ဘာထည့်လျှင် ဘယ်လိုအကျိုးရှိမလဲ — အကြံပြုချက်များ

### P0 — ချက်ချင်းလုပ်သင့် (UI/UX + permission၊ schema မပြောင်း)

| # | လုပ်ရမည့်အရာ | ဘယ်လိုအကျိုးရှိမလဲ | အလုပ်ပမာဏ |
|---|---|---|---|
| P0-1 | **Repair preset တွင် Asset select ပိတ်** (`disabled={usingPurchase || logVehicleExpense}`) + hint "A repair goes on the car below" (logFuel/logRepair နှစ်ခုလုံး); disabled ဖြစ်လျှင် assetId ကို clear (U1) | Asset ရွေးပြီး ပျောက်သွားသည့် လှည့်စားမှု ပျောက်; "Will record" နှင့် တကယ်ရေးသည့်အရာ ကိုက် | S |
| P0-2 | **Preset chip များကို ဖွင့်နိုင်မှုပေါ် မူ** — `vehicles.length > 0 && canFleet` မရှိလျှင် fuel/repair chip ကို disable သို့မဟုတ် ဖျောက်; "No vehicles / no fleet.read" စာသား ပြ (U2) | Dead end မဖြစ်; user ဖောင်ကို ဘာကြောင့် ဆက်မရသည်ကို သိ | S |
| P0-3 | **Delete permission ကို ခွဲ** — `canDeleteVehicleExpense = canSpend || canFleetManage` (U12) | 403 ဖြစ်မည့် ခလုတ် မမြင်ရ; UI နှင့် API permission ကိုက် | XS |
| P0-4 | **Delete dialog တွင် အသေးစိတ် ပြ** — ယာဉ်နံပါတ်, ရက်စွဲ, amount, description; description တွင် `· PC-` ပါလျှင် "Petty cash row (PC-xxxx) ကို ဒီဖြင့် မဖျက်ပါ — Petty Cash မှာ သီးသန့်ပြင်ပါ" သတိပေးချက် (U13, U14) | မှားသော row ဖျက်မိတာ လျော့; ငွေစာရင်း မကိုက်တာကို ကြိုသိ | S |
| P0-5 | **From/To filter ကို အလုပ်လုပ်စေ သို့မဟုတ် ဖျောက်** — fuel/repair/service tab တွင် filter မထောက်ပံ့ရင် date input ကို tab ပေါ် မူ၍ ဖျောက်; ဒါမှမဟုတ် GET endpoint များတွင် `from`/`to` ထည့် (B7, U11) | "ရွေးထားပေမယ့် မစစ်ထားတဲ့" စာရင်းကို မမြင်ရ; စာရင်း မှန်လာ | M |
| P0-6 | **Box ခေါင်းစဉ်/ဖော်ပြချက်ကို preset ပေါ် မူ** — fuel/repair preset မဟုတ်လျှင် box ကို ခေါက်ထားပြီး "Choose Vehicle fuel fill or Vehicle repair above" သာ ပြ; odometer helper ကို fuel/repair ခွဲရေး; Step 2 hint ပြင်ရေး (U3, U4, U6) | မှားသော မျှော်လင့်ချက် မဖြစ်; စာသား မှန်လာ | S |
| P0-7 | **Preset ပြောင်းလျှင် vehicle box အကွက်များ ရှင်း** (`vehicleId`, `litres`, `odometerKm`) (U10) | အရင် entry ၏ vehicle/amount ဖြင့် မတော်တဆ မဝင်မိ | XS |

### P1 — Audit ခိုင်မာစေရန် + ကုဒ်ရှင်းရန် + test

| # | လုပ်ရမည့်အရာ | ဘယ်လိုအကျိုးရှိမလဲ | အလုပ်ပမာဏ |
|---|---|---|---|
| P1-1 | **Delete + audit ကို transaction တစ်ခုထဲ** (B1) | Audit မရေးရင် row မပျက်စေရ — audited delete တကယ် အာမခံ | S |
| P1-2 | **Audit snapshot တွင် `vehicleNo`, `kind`, `pettyCashCode` ထည့်** (B2) — `deleteStandaloneCarExpense` တွင် vehicle include; description မှ PC code ဆွဲ သို့မဟုတ် link အသစ်ရလျှင် ထို link ကို သုံး | Audit ဖတ်ရုံဖြင့် "ဘယ်ယာဉ်၊ fuel/repair၊ ငွေ row ဘယ်ဟာ" ကို သိ | S |
| P1-3 | **`SPEND_ENTRY_CREATED` audit တွင် `vehicleExpense: { kind, vehicleNo, odometerKm, litres }`** ထည့် (B3) — key အဟောင်း မဖျက်ဘဲ ထည့်နိုင် | Repair/fuel entry ကို audit မှ ခွဲနိုင်လာ | XS |
| P1-4 | **`removeVehicleFuelFill` ကို core ကို လွှဲ** (B4) | ကုဒ်တစ်ခုတည်း; audit ပုံစံ တူ; နောက်ပြင်ရာ တစ်နေရာ; test အဟောင်း ဆက်ဖြတ် | S |
| P1-5 | **Repair delete test ထည့်** — `VEHICLE_REPAIR_DELETED` audit, reason မပါ 400, trip-linked 404, vehicleId မကိုက် 404, FUEL row ကို repair endpoint မဖျက်နိုင်; Spend Entry repair path (FUEL/REPAIR နှစ်ခုလုံး 400, permission, duplicate) | Regression ကို CI မှ ဖမ်းနိုင်မည် | M |
| P1-6 | **Inline odometer guard + last fill အချက်အလက်** — vehicle ရွေးလျှင် နောက်ဆုံး fill မိုင်နှင့် ရက်စွဲ ပြ; နည်းလျှင် ဖောင်တွင် ချက်ချင်း သတိပေး (U5) | Submit ပြီးမှ error မြင်ရသည့် ခရီး လျော့; odometer မှား မဝင် | M |
| P1-7 | **Repair invoice link ကို ဖွင့်မဖွင့် ဆုံးဖြတ်** (U7) — ဖွင့်လျှင် invoice section condition တွင် `preset === 'repair'` ထည့် | Fuel/repair မူဝါဒ တူညီ; supplier invoice နှင့် repair ကို ချိတ်နိုင် | XS (ဆုံးဖြတ်ချက် လို) |
| P1-8 | **Duplicate confirm ခေါင်းစဉ် repair-specific** + dialog copy တွင် row အချက်အလက် (U9, U13) | ရှင်းလင်းမှု | XS |
| P1-9 | **List endpoint များတွင် date range + `take`** (B7) | Row များလာလျှင် နှေးမည့် အန္တရာယ် လျော့; UI filter နှင့် ကိုက် | M |
| P1-10 | **Delete ပြီးနောက် `vehicle.currentMileage` ကို ပြန်ချိန်** (B6) — ဖျက်သည့် fill ၏ odometer သည် currentMileage နှင့် တူ/ကြီးလျှင် ကျန်ရှိသော အမြင့်ဆုံး fill/other odometer သို့ ပြန်ချ | ယာဉ်၏ မိုင်နံပါတ် မမှား | S |

### P2 — နောက်ပိုင်း (schema/migration လို)

| # | လုပ်ရမည့်အရာ | ဘယ်လိုအကျိုးရှိမလဲ |
|---|---|---|
| P2-1 | `CarExpense` တွင် `pettyCashId` (nullable FK) ထည့်; Spend Entry နှင့် Fleet Fuel Modal က ရေးချိန် ဖြည့်; backfill script ဖြင့် description မှ PC code ကို ချိတ် | Fill ↔ PC row ချိတ်ဆက်မှု စာသားပေါ် မမှီ; ဖျက်ချိန်/စာရင်းစစ်ချိန် တိကျ; "PC row ကို ဖျက်ရန်" deep link ပေးနိုင် |
| P2-2 | Delete dialog တွင် linked PC row ကို ချက်ချင်း ပြီး "Petty Cash မှာ ပြင်မလား" link | ငွေတန်း နှစ်ခု ကိုက်ညီစေရန် လမ်းကြောင်း ရှင်းလင်း |
| P2-3 | Fuel/repair tab တွင် RECORDED BY, PC code, linked invoice; AuditLogs တွင် recordId မှ မူလစာမျက်နှာသို့ deep link | စာရင်းစစ်ရ လွယ် |
| P2-4 | Vehicle picker တွင် search/filter (active vehicles သာ default) (U8) | ယာဉ်များလာလျှင် အမြန် |
| P2-5 | Vehicle detail (360) တွင် repair list + delete; VehicleFuelModal နှင့် Spend page delete ကို တူညီသော dialog component သုံး | နေရာတိုင်း အတွေ့အကြုံ တူ; ကုဒ် မပွား |
| P2-6 | Delete ခလုတ်ကို သေးငယ်သော text link အစား ပိုရှင်းသော button/aria-label (U17) | a11y နှင့် mobile |

## ၆။ အဆင့်လိုက် လုပ်ရန် အစီအစဉ် (အကြံပြု)

1. **Phase A (P0-1 … P0-7)** — `Spending.tsx` သာ (နှင့် endpoint filter လုပ်လျှင် controller/service အနည်းငယ်)။ Build + typecheck; :8030 live စမ်း (repair preset, asset disabled, delete dialog, fuel/repair tab filter)။
2. **Phase B (P1-1 … P1-5, P1-8)** — backend core + audit + test။ Unit test PASS; :8030 live delete (fuel + repair) ပြန်စမ်း။
3. **Phase C (P1-6, P1-9, P1-10)** — odometer UX, endpoint date/take, currentMileage။ :8030 live စမ်း။
4. **Phase D (P2)** — schema change; migration နှင့် backfill ကို testing DB တွင် အရင် စမ်းပြီး prod မှာ backup ယူမှ လုပ်ရန်။

## ၇။ စမ်းသပ်ရန် အဆင့်များ

- **Phase A UI (browser, :8030)**
  - `Vehicle repair` preset → Asset select disabled; "Will record" တွင် asset cost မပါ။
  - `Vehicle fuel fill` preset → Litres/Odometer helper မှန်; repair preset → helper မှန်။
  - fleet.read မရှိသော user → fuel/repair chip disable + ရှင်းလင်းသည့် စာသား။
  - `assets.manage` သာ ရှိသော user → Delete ခလုတ် မမြင်။
  - PC code ပါသော fuel row ကို ဖျက်ရန် နှိပ်လျှင် dialog တွင် PC warning မြင်။
  - From/To ရွေးလျှင် Fuel fills / Vehicle repairs row များ စစ်ထားသည် (သို့) date input မမြင်။
- **Phase B backend (unit test + :8030)**
  - REPAIR row + reason → row ပျောက်; audit `VEHICLE_REPAIR_DELETED`, severity `WARNING`, `oldValue.vehicleNo` ပါ။
  - Reason ဗလာ → 400; trip-linked → 404; FUEL row ကို repair endpoint → 404။
  - Audit log fail ဖြစ်သည့် case တွင် row မပျက်ရန် (transaction)။
  - `removeVehicleFuelFill` မှ audit `oldValue.type = 'FUEL'` ပါလာသည်။
- **Cleanup** — စမ်းသပ်သည့် row အားလုံး ဖျက်; prod data မထိ။

## ၈။ ဆုံးဖြတ်ရန် လိုအပ်ချက်များ

| # | မေးခွန်း | အကြံပြုချက် |
|---|---|---|
| Q1 | Repair ကို supplier invoice နှင့် ချိတ်ခွင့်ပြုမလား (U7)? | ပြုပါ — fuel နှင့် တူညီစေရန် (ပြီး — Spend Entry invoice picker; per-vehicle list invoice fix `5eb0905`) |
| Q2 | Fuel fill ဖျက်လျှင် PC row ကို ဆက်မထိဘဲ သတိပေးရုံတား (လက်ရှိ design) သို့မဟုတ် တွဲဖျက်ခွင့်ပြုမလား? | လက်ရှိအတိုင်း ခွဲထား + သတိပေး; PC row ဖျက်ခြင်းကို Petty Cash မှသာ |
| Q3 | Odometer မိုင်ကို repair တွင်လည်း စစ်မလား (B9)? | "စစ်သည် — currentMileage ထက် နည်းလျှင်" သို့မဟုတ် မစစ်ဘူး; ဆုံးဖြတ်ပေးပါ |
| Q4 | Phase D (PC link column) ကို ယခုလုပ်မလား နောက်မှလား? | ယခု P0/P1 ပြီးမှ; migration လိုသဖြင့် သီးသန့် release |
| Q5 | Date filter ကို fuel/repair/service တွင် backend မှစစ်မလား UI မှဖျောက်မလား? | backend `from`/`to` ထည့်ခြင်းက ပိုကောင်း (B7 ကိုပါ ဖြေ) |

## ၉။ အန္တရာယ် သတိထားရန်

- Phase A သည် UI ပြောင်းရုံဖြစ်သော်လည်း `Spending.tsx` သည် ကြီးမားသည် — အစိတ်အပိုင်းတစ်ခုစီ ပြီးတိုင်း build + `git diff` စစ်ရန်။
- P1-1 (transaction) သည် service unit test mock တွင် `$transaction` ပါလာမည် — `vehicle-fuel.test.ts` ၏ Prisma mock ကို ချဲ့ရန် လိုနိုင်။
- P2-1 migration သည် prod data ကို ထိရမည် — `backup-db.sh` ဖြင့် backup အရင်ယူ၊ testing DB တွင် အရင်စမ်း၊ ခွင့်ပြုချက်ရမှ prod။
- Server `/opt/admin` တွင် ဤအလုပ်နှင့် မဆိုင်သော local changes (`TiptapEditor.tsx`) ရှိနေသည် — မထိရ။

## ၁၀။ Progress record

| # | နေ့စွဲ | အလုပ် | Commit | Test / Live | မှတ်ချက် |
|---|---|---|---|---|---|
| P0 | 2026-12-20 | §၅ P0-1 … P0-7 — repair preset တွင် Asset select ပိတ်; fuel/repair chip အပိတ်အဖွင့် (vehicles/fleet.read); Delete permission ခွဲ; Delete dialog တွင် row အသေးစိတ် + PC code သတိပေး; vehicle box ကို preset fuel/repair တွင်သာ ပြ; odometer helper Copy ခွဲ; preset ပြောင်းလျှင် vehicle fields ရှင်း; fuel fills / vehicle repairs / service logs တွင် From/To filter | d6623be | typecheck backend+frontend PASS; vehicle-fuel 10 PASS, spending 22 PASS; :8030 deploy d6623be PASS (night gate 110/110, provenance, SSE); live UI PASS (repair asset disabled, hints, filter Nov empty / Dec row, fuel+repair delete dialog, repair delete via UI → audit WARNING); API PASS (from/to filter, bad date 400) | P0-2 / P0-3 limited-user browser PASS (2026-12-22; testing user p0test/IT_HEAD: assets.manage သာ → fuel/repair chip disabled + note; assets.manage+fleet.read+pettycash.read → fuel/repair tab row မြင် Delete button 0); test user + role perms + audits ရှင်း; prod မထိ |
| P1-1…P1-5 | 2026-12-21 | Delete + audit ကို transaction တစ်ခုတည်း (audit fail ဖြစ်လျှင် rollback); audit snapshot တွင် vehicleNo / kind / pettyCashCode; SPEND_ENTRY_CREATED တွင် vehicleExpense {kind, vehicleNo, odometerKm, litres}; removeVehicleFuelFill ကို core သို့လွှဲ; repair delete + rollback test များ | `091b913` | backend tsc PASS; vehicle-fuel 17 PASS, spending 22 PASS; :8030 deploy 091b913 PASS (night gate 111/111, provenance, SSE); live API PASS (spend entry fuel/repair → audit vehicleExpense; blank reason 400; fuel delete via vehicle endpoint + repair delete via vehicle-expenses → audit WARNING with vehicleNo/kind/pettyCashCode; test rows + PC rows cleaned) | P1-6…P1-10, P2 ကျန်သေး; prod မထိ |
| P1-6…P1-10 | 2026-12-21 | Spend form တွင် နောက်ဆုံး fuel fill ပြပြီး odometer နည်းလျှင် inline သတိပေး (fuel — Record spend ပိတ်; repair — သတိပေးရုံ); duplicate dialog တွင် repair/fuel fill/spend ခွဲ၍ row အသေးစိတ်ပြ; repair preset တွင် supplier invoice link ပြ; fuel/repair list endpoints တွင် `take` (1–500) ကန့်သတ်, UI က 200 တောင်း; delete လုပ်လျှင် `currentMileage` ကို ကျန်ရှိ odometer အမြင့်ဆုံးသို့ ပြန်ချိန် (မကျန်လျှင် နောက်ဆုံးတန်ဖိုးထား) | `fb214d6` | backend tsc PASS; vehicle-fuel 19 PASS, spending 22 PASS; frontend tsc PASS; :8030 deploy fb214d6 PASS (night gate 111/111, provenance, SSE); live API PASS (take=1 ok, 0/999/abc → 400; fuel 568600 ထည့် → mileage 568600, delete → 568458 ပြန်; seed + cleanup); live UI PASS (repair preset invoice link မြင်; last fuel fill 568,458 km on 2026-12-21 မြင်; repair odometer 568000 → warning သော်လည်း Record spend မပိတ်; fuel odometer 568000 → warning + Record spend ပိတ်; duplicate repair → dialog "This repair is already on file" + Vehicle/Date/Amount အသေးစိတ်; test rows + seed repair ရှင်း, mileage 568458 မပြောင်း) | P2 (PC link column/migration) ကျန်သေး; prod မထိ |
| P2-1 | 2026-12-21 | `CarExpense.pettyCashId` (nullable FK, index, `onDelete: SetNull`) migration; Spend Entry နှင့် Fleet Fuel Modal က ရေးချိန် PC row id ဖြည့် (custom description ဖြစ်လည်း ချိတ်); description မှ PC code ဖြင့် ချိတ်ပေးသော backfill script (`scripts/server/backfill-car-expense-petty-cash.js`; default dry-run, `--apply`); fuel/repair delete audit snapshot တွင် `pettyCashId` | `04c1e6f` | backend tsc PASS; vehicle-fuel 20 PASS, spending 22 PASS; :8030 deploy PASS (night gate 111/111, provenance, SSE); testing DB migration (column/index/FK) PASS; backfill live PASS (dry-run candidate 1, conflict amount_mismatch 1, skipped no_pc_code 1; apply linked 1; rerun candidates 0); live API PASS (Spend Entry + Fleet Fuel Modal default/custom description → pettyCashId; OTHER → null; delete audit snapshot carries pettyCashId); test rows + fixtures ရှင်း (counts 2 CE / 4 PC, PC counter 43, mileage 568458) | prod မထိ; prod အတွက် backup + ခွင့်ပြုချက် လိုသေး |
| P2-2 | 2026-12-21 | Fuel/repair list endpoints က linked `pettyCash` row (id, code, amount, date) ပြန်ပေး; Spend page နှင့် Fleet Fuel Modal delete dialog တွင် linked PC row ကို ပြ + "Open in Petty Cash →" link; Petty Cash page တွင် `?code=PC-…` filter (Show all entries ခလုတ်နှင့်) | `d9aea7b` | backend tsc PASS, frontend tsc PASS; vehicle-fuel 21 PASS, spending 22 PASS, petty-cash 9 PASS, petty-cash-link 7 PASS; :8030 deploy PASS (night gate 111/111, provenance, SSE); live API PASS (fuel/repair/modal list → pettyCash row; `/petty-cash?code=` → row 1 သာ); test rows + audits ရှင်း (2 CE / 4 PC, counter 43, mileage 568458) | browser UI မနှိပ်ရသေး; prod မထိ |
| P2-5 | 2026-12-21 | Shared audited-delete dialog component (`VehicleExpenseDeleteDialog`) used by Spend page and VehicleFuelModal; per-vehicle repairs view (`VehicleRepairsModal` + `GET /fleet/vehicles/:id/vehicle-repairs`) with repair list + delete; backend `vehicleDetail` (360) expenses now include linked pettyCash | `f3a8535` | backend tsc PASS; frontend tsc PASS; vehicle-fuel 21 PASS, spending 22 PASS; :8030 deploy (NO_PULL) PASS; live API smoke PASS (vehicle-repairs endpoint 200); prod untouched | browser UI not clicked; prod untouched |
| P2-3 | 2026-12-21 | Fuel/repair tabs show RECORDED BY, PC CODE, INVOICE columns; AuditLogs record ID deep-links to source page (Spending reads ?tab=) | `6629853` | backend tsc PASS; frontend tsc PASS; :8030 deploy PASS; live API smoke PASS (recordedBy + pettyCash present) | browser UI not clicked; prod untouched |
| P2-4 | 2026-12-22 | Vehicle picker တွင် search box (vehicleNo / brandModel) နှင့် active vehicles (OUT_OF_SERVICE မဟုတ်သော) ကို default ပြ; out-of-service vehicles ကို checkbox ဖြင့် ပြန်; ရွေးထားသော vehicle ကို filter ထဲတွင် မဖျောက် | `d50986e` | frontend tsc PASS; :8030 deploy PASS (build d50986e, provenance, SSE); browser UI PASS (default options 3 active vehicles + "Show out-of-service vehicles (1)"; search "hilux" → YGN-9012 သာ; "zzz" → "No vehicle matches"; checkbox → TEST-OOS ပြ; search "test" → TEST-OOS သာ; test vehicle ရှင်း) | prod မထိ |
| P2-6 | 2026-12-22 | Fuel/repair tab Delete ကို text link အစား danger Button; row-specific aria-label ထည့်; VehicleFuelModal / VehicleRepairsModal Remove ခလုတ်များတွင် aria-label ထည့်; Button component ကို ariaLabel prop ထောက်ပံ့ | `a9985af` | frontend tsc PASS; :8030 deploy PASS (d50986e); browser UI PASS (Fuel fills tab Delete button bg/border/height 38 / aria-label "Delete fuel fill for YGN-1234 on 2026-12-21" / click → dialog ပွင့်, Cancel ဖြင့် ပိတ်) | repair tab ကို ခဏ REPAIR row ဖြင့်လည်း browser စစ်ပြီး (aria-label "Delete repair for YGN-1234 on 2026-12-22", button bg/border/height 38, click → dialog ပွင့်, Cancel ပိတ်), test row ရှင်း; prod မထိ |
| Q1 | 2026-12-22 | Repair invoice link ကို fuel နှင့် တူညီစေရန် စစ်ပြီး per-vehicle repairs list (`GET /fleet/vehicles/:id/vehicle-repairs`) တွင် linked invoice နှင့် recordedBy ပါလာအောင် ပြင်သည်; Spend Entry repair preset invoice picker မှ link လုပ်ခြင်းသည် ရှိပြီးသား ဖြစ်ကြောင်း အတည်ပြုသည် | `5eb0905` | backend tsc PASS; vehicle-fuel 21 PASS, spending 22 PASS; :8030 deploy PASS (build 5eb0905, provenance, SSE); browser UI PASS (repair preset invoice picker → INV-202612-0003 ရွေး, "Will record: … Link invoice …" ပြ; submit → Recorded; Vehicle repairs tab row တွင် PC-202612-0044 + INV-202612-0003 ပြ; DB: PC row invoice/payment PAID 50,000); API PASS (vehicle-repairs → pettyCash.invoice + recordedBy); test rows + invoice + payment + audits ရှင်း, PC counter 43 / PY 2, baseline | prod မထိ; prod migration/release လိုသေး |
| Add Spend UI fix | 2026-12-22 | Add Spend Entry modal: sticky footer ဖြင့် Record spend/မပြည့်စုံသေးသည့် အကြောင်းရင်း အမြဲမြင်; စာရိုက်ထားလျှင် backdrop / × / Esc မပိတ်မီ "Discard this entry?" confirm; Date, Amount, Asset, Vehicle, Litres, Odometer, Invoice error များကို သက်ဆိုင်ရာ field အောက်တွင် ပြ (aria-describedby + aria-invalid ပါ) | `ed7ceb4` | frontend tsc PASS; :8030 deploy PASS (NO_PULL, provenance, SSE); browser PASS (desktop 1416×908 footer Record bottom 827 khi scroll; mobile 390×844 Record bottom 769; dirty × / Esc / backdrop → confirm, Keep editing က data ထိန်း, Discard ပိတ်; clean Esc ပိတ်; Vehicle/Amount/Odometer/Litres/Date error များ field အောက်တွင် ပြန် disable; valid General spend 1,234 → Recorded; test PC row + audits ရှင်း, PC counter 43, counts baseline) | sticky footer ကြောင့် body scroll သာ; prod မထိ |
| Add Spend a11y | 2026-12-22 | Add Spend Entry modal: FieldLabel တွင် htmlFor ထည့်ပြီး field အားလုံးကို id ချိတ်; supplier picker တွင် aria-label; Modal × ခလုတ်တွင် aria-label/title "Close"; preset ခလုတ်များတွင် aria-pressed; helper စာသား gray-400 → gray-600 (Spending modal + shared Input/Textarea/Select describe) | `667ae9a` | frontend tsc PASS; :8030 browser PASS (General/Repair/Fuel/Service/Purchase/Issue: controls အားလုံး label သို့မဟုတ် aria-label ရှိ, labelsWithoutControl 0, unlabelled 0; close aria-label "Close"; preset pressed 1 ခုသာ; helper contrast 7.56:1; amount error aria-describedby = spend-amount-error; label click focus focus ရ; no DB row created) | prod မထိ |
| Modal discard guard (system-wide) | 2026-12-22 | Shared `Modal` တွင် unsaved-data guard ထည့် — dialog ထဲက input/change ကို အလိုအလျောက် မှတ်ပြီး (သို့) page က `dirty` prop ပေးလျှင် ၎င်းကို သုံး; backdrop / × / Esc နှိပ်လျှင် "Discard changes?" panel (Keep editing / Discard and close) ပြ; Keep editing က data နှင့် focus ပြန်; Add Spend Entry ၏ သီးသန့် confirm ကို ဖယ်ပြီး shared guard (`dirty={formHasData}`) သုံး | `279669d` | frontend tsc PASS; :8030 browser PASS (Spend: clean Esc ပိတ်, typed × / Esc / backdrop → confirm, Keep editing data ထိန်း, Esc on confirm က confirm ပိတ်, Discard ပိတ်, preset-only × → confirm; Users: New user typed × / backdrop → confirm, Keep editing value ထိန်း, Discard ပိတ်, clean Esc ပိတ်; Departments: New branch typed Esc → confirm, Discard ပိတ်; DB users 9 / branches 1 မပြောင်း) | prod မထိ |
| Add Spend medium UX + choice guard | 2026-12-22 | Shared Modal auto-dirty guard ကို non-native choice (aria-pressed / aria-checked / role switch, checkbox, radio / data-dirty) click များအတွက်ပါ ဖမ်းသည်. Add Spend Entry: Invoice paid ကို Step 1 (The money) အောက်သို့ ရွှေ့; Step 3 ကို service/purchase/issue တွင်သာ ပြ (static "(choose…)" ဖယ်); Paid to ကို supplier suggestion combobox တစ်ခုတည်း ပေါင်းစပ်; Vehicle ကို single searchable combobox ပြောင်း (Escape က list ကိုသာ ပိတ်); Amount/Litres/Odometer/purchase/issue fields များကို NumberField သုံး (NumberField တွင် error/describe/onEmpty ထည့်); Clear ကို "Clear this entry?" confirm မေး; formHasData တွင် buy/pick/showOutOfService ပါ ထည့် | `f84b4be` | frontend tsc PASS; :8030 browser PASS (General: sections 2 ခုသာ, invoice Step 1 ထဲ; supplier combobox 5 options → pick; Clear confirm Keep editing/Esc/Clear form reset; Repair: Step 3 မရှိ, vehicle combobox 3 options, Escape list ပိတ် confirm မပေါ်, "hilux" → YGN-9012, error ပျောက်, text ပြင်လျှင် selection ရှင်း; Fuel: NumberField type=text, litres empty blur error မရှိ, amount blank blur 0 + error `spend-amount-error`; Step 3 service/purchase/issue တွင်သာ; General 2,345 MMK save → Recorded; Car Request modal aria-pressed button click → Esc → Confirm → Discard ပိတ်; DB row+audits ရှင်း, PC counter 43, pc 4 / ce 2 / users 9) | Reviewer အလယ်အလတ်အချက်များ ပြီး; prod မထိ |
| Add Spend automated UI tests | 2026-12-22 | Add `frontend/e2e/spend-entry-modal.test.cjs` + `npm run test:ui:spend` — sticky footer, discard confirm, inline field errors, supplier/vehicle combobox, Clear confirm; headless Edge/Chrome via CDP, Node 22+, default :8030 (refuses prod :80), never saves a spend entry | `b2d1251` | :8030 against `a7d0c3f` PASS 6/6 (sticky footer at 1280x640 after body scroll; clean Esc / dirty Esc + × with Keep editing + Discard; date/amount/litres/vehicle inline errors + aria-invalid/describedby; supplier filter/pick/Escape and vehicle pick/empty/Escape keep modal open; Clear Keep editing keeps / Clear form resets and disables; no uncaught page errors); test login audits deleted, pc 4 / ce 2 / payments 1 | Test only; prod မထိ |
| Review fixes: keyboard combobox, discard focus trap, validation cleanup | 2026-12-22 | Supplier/Vehicle combobox များတွင် ArrowUp/ArrowDown/Enter keyboard selection + `aria-activedescendant`; `ConfirmPanel` အသစ်ဖြင့် ConfirmDialog နှင့် Modal discard panel markup မျှဝေ; discard panel သီးသန့် focus trap (`useFocusTrap` suspended support) နှင့် focus ပြန်ရ; `showOutOfService`/`vehicleQuery` dirty မှ ဖယ်ပြီး `applyPreset` က vehicleQuery/filter/active index ရှင်း; `odometerInvalid`/`touched`/`data-dirty` ဖယ်; footer စာသား ထပ်မနေစေရန် "Complete the highlighted fields." သုံး; Step 3 purchase/issue မှ ထပ်နေသော `canStockRead` ဖယ်; UI test တွင် keyboard/focus/filter-dirty cases ထည့် | `8d89f95` | frontend tsc PASS; :8030 deploy 8d89f95 PASS (night gate 111/111 at 03:00 Yangon, provenance 8d89f95, health ok, SSE PASS); UI test 6/6 PASS (sticky footer; discard focus trap + keep/discard; inline errors + footer no duplication; supplier/vehicle Arrow/Enter/filter/Escape; Clear keep/reset; filter-only clean close; no page errors); test login audits 2 ခု ရှင်း, pc 4 / ce 2 / payments 1 | prod မထိ |
| Discard copy + unused dirty selector cleanup | 2026-12-22 | Discard confirm စာသားကို "You have unsaved changes." အတိအကျ ပြောင်း; အသုံးမရသော `data-discard-ignore` selector/check ဖယ်; UI test တွင် စာသားအသစ်နှင့် unused dirty attribute မရှိသည်ကို စစ် | `2b71de4` | frontend tsc PASS; :8030 deploy 2b71de4 PASS (night gate 111/111 at 03:00 Yangon, provenance 2b71de4, health ok, SSE PASS); UI test 6/6 PASS; test login audit ရှင်း, pc 4 / ce 2 / payments 1 | prod မထိ |
| Focus restore on modal close | 2026-12-22 | useFocusTrap cleanup ကို defer (setTimeout) ပြောင်း၍ modal unmount ပြီးမှ focus ကို opener element သို့ ပြန်ပေး; browser က modal removal ပြီး body သို့ focus ရွှေ့ခြင်းကို ရှောင်ရှား | 0d1e5f3 | frontend tsc PASS; :8030 deploy PASS; UI test 6/6 PASS (clean Esc close focus returns to opener button); prod မထိ |
