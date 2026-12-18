# Spend Entry ပြင်ဆင်ရန် Plan (Deep-check + Single entry point update)

- မူရင်းနေ့စွဲ: 2026-12-15 · Deep check: 2026-12-15 · Single entry point update: 2026-12-15
- စာမျက်နှာ: `/spend` (Spend Entry, `frontend/src/pages/Spending.tsx`, ကြောင်း 584)
- Server HEAD (check စဉ်): `01d3469` (Announcements) — `a7c1432` ထက် နောက်ကျသော commit များ ရှိသည်
- ဤဖိုင်မှာ `docs/SPEND_ENTRY_PLAN.md` — commit `a7a730e` (2026-12-15) ဖြင့် သိမ်းထားပြီးဖြစ်သည်
- Prod data ကို မပြောင်းပါ။ Phase 1 ကို :8030 တွင်သာ စမ်းသပ်ပြီး၊ Prod deploy မလုပ်သေးပါ (§၁၀ အတန်း ၂၀)
- Fleet Fuel ဆုံးဖြတ်ချက်: 2026-12-15 — Modal ကို မပိတ်ပါ။ shortcut အဖြစ် ဆက်ထားသည် (§၂ အန္တရာယ် ၄)
- Audit ပြင်ဆင်ချက်: 2026-12-15 — Plan ကို code နှင့် ကိုက်စစ်ပြီး မှားသော အချက်များကို ပြင်ထားသည် (§၉ Audit အချုပ်)
- Progress record စည်းမျဉ်း: အလုပ်တစ်ခု ပြီးတိုင်း §၁၀ Progress record ဇယားတွင် မှတ်တမ်းတင်ရန်
- ဆုံးဖြတ်ချက်များ (2026-12-15): §၈ အမှတ် ၁, ၂, ၄, ၅, ၆, ၁၁ ကို ဆုံးဖြတ်ပြီး မှတ်တမ်းတင်ထားသည်။ အမှတ် ၇, ၈, ၉ ကို Phase 2 တွင် ဆုံးဖြတ်ရန် ချန်ထားသည်
- Phase 1 implementation: 2026-12-15 — commit `b6acc87`, :8030 deploy PASS (gate 101/101၊ provenance/SSE PASS)၊ Prod deploy မလုပ်သေးပါ
- Phase 1 review cleanup: 2026-12-16 — commit `9c89b3b` (dead code ဖယ်ခြင်း + Preset single-state)၊ :8030 deploy PASS (gate 101/101၊ provenance/SSE PASS)၊ Prod deploy မလုပ်သေးပါ
- Duplicate guard (အတန်း ၁၈ ကျန်): 2026-12-16 — commit `ec9bee9` + `73e7faf`၊ backend identical-repeat tripwire (409) + tests 14 PASS၊ :8030 live PASS (spend/fuel/fleet)။ Cleanup 200 အားလုံး; orphan fuel fills ၂ ခု (19993/29994) API မှ ဖျက်မရ — ဆက်ကျန်ရှိ။ Prod deploy မလုပ်သေးပါ
- Phase 1 live tests: 2026-12-15 — Preset ၅ ခု + Invoice two-call + Permission အားလုံး :8030 PASS (အထောက်အထား အတန်း ၁၈)၊ cleanup ပြီးပြီ (orphan fill ၁ ခုနှင့် deactivate item ၁ ခုသာ ကျန်)၊ Prod deploy မလုပ်သေးပါ
- Manual route guards + orphan fills: 2026-12-16 — commit `257f67c` + `0e2792d`၊ manual route ၄ ခု၏ identical repeat ကို backend 409 tripwire ဖြင့် ပိတ်ပြီး၊ standalone fuel fill removal endpoint + modal Remove ထည့်သည်။ :8030 live PASS (API ၄ လမ်းကြောင်း + cross-route + browser orphan Remove)၊ orphan fills ၉ ခု ရှင်းပြီး history 0 ခု။ Prod deploy မလုပ်သေးပါ (အတန်း ၂၉)
- Fresh-eyes review of `257f67c`/`0e2792d`: 2026-12-16 — guard placement + fuel removal logic ကို code ဖတ်စစ်ပြီး :8030 live ပြန်စမ်းသည်။ Night gate တွင် vehicle-fuel mock ID (non-UUID) ကြောင့် fail တွေ့ရှိ — prod code မပြောင်း၊ test mock ကို UUID ထုတ်စေရန် ပြင်ပြီး (`5431bc6`)။ Full gate 101/101 PASS၊ live API PASS (PC/MRC/cost/issue + cross-route)၊ cleanup 200 အားလုံး။ Prod deploy မလုပ်သေးပါ (အတန်း ၃၀)

## 0. ဆုံးဖြတ် အနှစ်ချုပ် — Single entry point

**Spend Entry တစ်ခုတည်းကိုသာ ဝင်ပေါက်အဖြစ် ထားပါ။**

အခြား စာမျက်နှာများ (Petty Cash, Maintenance, Assets, Fleet, Inventory) မှာ အသစ်သွင်းတဲ့ form များကို ပိတ်ပါ သို့မဟုတ် အဲ့ဒီနေရာကနေ Spend Entry modal ကိုပဲ ဖွင့်ပါ။ ရှိနေသော list / ကြည့်ရန် နေရာများကို ဆက်သုံးပါ။ Backend ရဲ့ ရေးသားမှုအားလုံးကို ပိတ်စရာ မလိုပါ — UI မှာ ဝင်ပေါက်တစ်ခု ဖြစ်စေရန် လုပ်ရုံသာ ဖြစ်သည်။ အကြောင်းမှာ backend endpoint များသည် အခြား module service များမှ တိုက်ရိုက် ခေါ်နိုင်သည့် အတွက် ဖြစ်သည်။

အကြောင်း — အခု ဝင်ပေါက် ၇ ခုအထက် ရှိသည် (Spend Entry, Petty Cash manual, Maintenance manual, Assets manual cost, Fleet Fuel, Inventory issue-to-asset, Trip expense)။ လူတစ်ယောက်တည်းက တစ်ကြိမ်တည်း လုပ်သော အလုပ်ကို နေရာ နှစ်ခု သုံးခုတွင် ထပ်ထည့်မိပါက ငွေကို နှစ်ကြိမ် သုံးကြိမ် ရေတွက်မိသွားမည်။

## ၁။ လက်ရှိ System — ရေးသူ (writer) အပြည့် စာရင်း

Backend မှာ တူညီသော table ကို ရေးသော service များ (grep ဖြင့် အတည်ပြုပြီး):

### PettyCashTransaction (EXPENSE)

| # | Writer | ခေါ်သော နေရာ | PC row ရေးသလား |
|---|---|---|---|
| 1 | `SpendingService.create()` | `POST /spending/entries` | ဟုတ် — `paidFrom=PETTY_CASH` နှင့် `money>0` တွင် (pcCode ရှိမှ) |
| 2 | `PettyCashService.create()` | `POST /petty-cash` — Petty Cash စာမျက်နှာ manual form | ဟုတ် — TOPUP နှင့် EXPENSE နှစ်မျိုးလုံး |
| 3 | `FleetService.addVehicleFuelFill()` | `POST /fleet/vehicles/:id/fuel-fills` — Fleet Fuel modal | ဟုတ် — `paidFrom=PETTY_CASH` ရွေးမှ (`wantMoney` နှင့် pcCode ရှိမှ) |

### AssetCost

| Writer | ခေါ်သော နေရာ | sourceType |
|---|---|---|
| `SpendingService` — asset + amount | Spend Entry form | `PETTY_CASH` သို့မဟုတ် `MANUAL` |
| `SpendingService` — stock issue | Spend Entry form | `STOCK_ISSUE` (sourceId = stock tx id) |
| `AssetsService.addCost()` | `POST /assets/:id/costs` — Assets စာမျက်နှာ manual cost form | `MANUAL` |
| `InventoryService.issueToAsset()` | `POST /inventory/items/:id/issue-to-asset` | `STOCK_ISSUE` |
| `InvoicesService.recordAssetCosts()` | Invoice posting | `INVOICE` (unique `(sourceType, sourceId)`) |
| `AssetsService.installComponent()` | Part တပ်ဆင်ခြင်း | `ASSET_INSTALL` |
| `MaintenanceService.syncCost()` | Maintenance record create/update — cost 0 ထက် ကျော်လျှင် | `MAINTENANCE` (unique `(sourceType, sourceId)`) |

### MaintenanceRecord (MRC-…)

| Writer | ခေါ်သော နေရာ |
|---|---|
| `SpendingService` — service log checkbox | Spend Entry form — cost 0 |
| `MaintenanceService.createRecord()` | `POST /maintenance/records` — Maintenance စာမျက်နှာ manual form — costParts/Labor/Other ထည့်နိုင် |
| `MaintenanceService.completeSchedule()` | Schedule “Mark done” — cost 0, PREVENTIVE |

**မှတ်ချက်** — `MaintenanceRecord.assetId` မှာ Asset သာဖြစ်သည်။ Vehicle Maintenance model မရှိပါ။ ကား ပြင်စရိတ်ကို Spend Entry မှ သွင်းမရပါ (Phase 2 တွင် ဆုံးဖြတ်ရန် လိုသည် — §၆ ဂ ကြည့်ပါ)။

### CarExpense

| Writer | tripId | Type |
|---|---|---|
| `SpendingService` — fuel fill | null | FUEL |
| `FleetService.addVehicleFuelFill()` | null | FUEL |
| `CarsService.addExpense()` | Trip id | FUEL / TOLL / PARKING / REPAIR / OTHER — Trip စနစ်ထဲ |

### StockTransaction (PURCHASE / ISSUE)

| Writer | ခေါ်သော နေရာ |
|---|---|
| `SpendingService` — stock issue / purchase | Spend Entry form |
| `InventoryService.applyTransaction()` | Inventory internal — purchase/restock (manual), adjustment, issue-to-asset |
| GRN receiving (`InventoryService.postStockIn` → `applyTransaction`) | PO lines disposition INVENTORY တွင် stock ထည့်သည် (PO workflow ၏ အစိတ်အပိုင်း) |
| `InventoryService.issueToAsset()` | `POST /inventory/items/:id/issue-to-asset` |
| GRN receiving (`purchase-orders.service.ts`) | PO lines disposition INVENTORY တွင် stock ထည့်သည် |

### Payment (PY-…)

| Writer | fundingSource |
|---|---|
| `PettyCashService.create()` — invoiceId ပါလျှင် | `PETTY_CASH` |
| `PettyCashService.linkInvoice()` | `PETTY_CASH` |
| `PaymentsService.create()` | `COMPANY_CASH` / `COMPANY_BANK` — `PETTY_CASH` ကို ပယ်သည် (BR-7) |

**Spend Entry မှာ Payment မဖြစ်ပါ။ Invoice picker လည်း မရှိပါ။**

## ၂။ Duplicate entry အန္တရာယ် — နေရာအလိုက်

### အန္တရာယ် ၁ — Petty Cash နှင့် Spend Entry (HIGH)

- **ပြဿနာ** — တူညီသော အသုံးစရိတ်ကို Petty Cash manual form နှင့် Spend Entry နှစ်ခုလုံးတွင် ထည့်ပါက PC EXPENSE နှစ်ကြိမ် ဖြစ်လာမည်။ Budget report (`BudgetService.spendBreakdown`) သည် PC EXPENSE အားလုံးကို ပေါင်းသောကြောင့် နှစ်ဆဖြစ်သွားမည်။
- **ပိတ်ရန်** — Petty Cash စာမျက်နှာတွင် EXPENSE ထည့်တဲ့ ခလုတ်ကို ဖယ်ပါ။ “+ Add Spend Entry” ခလုတ်သို့ လမ်းညွှန်ပါ။ TOPUP (ငွေဖြည့်ခြင်း) ကိုတော့ ဆက်ထားပါ — Spend Entry တွင် TOPUP မရှိပါ။
- **ကျန်ရှိသော အန္တရာယ်** — Backend `POST /petty-cash` ကို API တိုက်ရိုက် ခေါ်နိုင်သေးသည်။ Role များကို ပြန်စစ်ရန် လိုသည်။
- **Backend guard (2026-12-16, `ec9bee9`):** Spend Entry တွင် identical repeat (same day/amount/payee/description/account) ကို 409 ဖြင့် တားထားသည်။ PettyCash manual `POST /petty-cash` နှင့် အခြားလမ်းကြောင်း (Maintenance/Assets manual) တို့တွင်တော့ tripwire မရှိသေးပါ — တူညီသော စရိတ်ကို ထိုလမ်းကြောင်းများနှင့် ထပ်ထည့်လျှင် နှစ်ဆဖြစ်နိုင်ခြေ ကျန်နေဆဲဖြစ်သည်။

### အန္တရာယ် ၂ — Maintenance နှင့် Spend Entry (HIGH)

- **ပြဿနာ** — Spend Entry မှ Service log (cost 0) ထည့်ပြီး နောက်မှ Maintenance စာမျက်နှာတွင် တူညီသော service ကို cost ထည့်သွင်း၍ ထပ်ထည့်ပါက Maintenance history တွင် မှတ်တမ်းနှစ်ခု ဖြစ်လာမည်။ AssetCost ဘက်တွင်လည်း Spend ဘက်က `PETTY_CASH`/`MANUAL` row ရေးထားပြီး Maintenance ဘက်က `syncCost()` ဖြင့် `MAINTENANCE` row (sourceId = record id, unique) ရေးသောကြောင့် စုစုပေါင်းကုန်ကျစရိတ်ကို နှစ်ဆဖြစ်စေနိုင်သည် (`purchaseByAsset` က AssetCost အားလုံးကို ပေါင်းသည်)။
- **syncCost ကာကွယ်မှု** — `syncCost()` မှာ **upsert** ဖြစ်သည် — တူညီသော Maintenance record တစ်ခုမှ AssetCost row တစ်ခုတည်း ဖြစ်လာမည်။ Update တွင် amount ပြောင်းနိုင်သည်။ Delete တွင် `deleteMany` ဖြင့် ဖျက်ပေးသည်။ သို့သော် Spend Entry မှ ဖန်တီးသော MRC (cost 0) နှင့် Maintenance manual မှ ဖန်တီးသော MRC (cost > 0) တို့မှာ **record နှစ်ခု** ဖြစ်သောကြောင့် နှစ်ဆဖြစ်နိုင်ခြေ ကျန်နေဆဲ ဖြစ်သည်။
- **ပိတ်ရန်** — Maintenance စာမျက်နှာမှာ အသစ် record ထည့်တဲ့ form ကို ပိတ်ပါ။ ကြည့်ရန်၊ ပြင်ရန် (PATCH)၊ Schedule “Mark done” ကိုတော့ ဆက်ထားပါ — ၎င်းမှာ cost 0 ဖြစ်ပြီး schedule ချိတ်ဆက်မှု လိုအပ်သည်။
- **ခြွင်းချက်** — Maintenance record တွင် costParts / costLabor / costOther ထည့်နိုင်သည်။ Spend Entry ၏ service log မှာ cost 0 သာ ဖြစ်သည်။ Cost ထည့်သွင်းရန် လိုလျှင် Maintenance ကို ဆက်သုံးရန် လိုမလား၊ Spend Entry တွင် cost fields ထည့်မလား ဆုံးဖြတ်ပါ (§၇ မေးခွန်း ၇)။

### အန္တရာယ် ၃ — Assets cost နှင့် Spend Entry + Invoice (HIGH)

- **ပြဿနာ** — တူညီသော ကုန်ကျစရိတ်ကို Assets စာမျက်နှာ manual cost form နှင့် Spend Entry နှစ်ခုလုံးတွင် ထည့်ပါက AssetCost row နှစ်ခု ဖြစ်လာမည်။ Invoice posting မှာလည်း `sourceType=INVOICE` ဖြင့် ရေးသောကြောင့် Invoice မှာလည်း ရှိသည်၊ Spend မှာလည်း ထပ်ထည့်ပါက သုံးကြိမ်ဖြစ်နိုင်သည်။
- **Unique ကာကွယ်မှု** — `@@unique([sourceType, sourceId])` မှာ INVOICE rows အတွက်သာ အလုပ်လုပ်သည်။ MANUAL rows တွင် sourceId null ဖြစ်၍ unique မဖြစ်ပါ — ထပ်ထည့်ခြင်းကို မကာကွယ်နိုင်ပါ။
- **ပိတ်ရန်** — Assets စာမျက်နှာမှာ manual cost ထည့်တဲ့ form ကို ပိတ်ပါ။ Asset cost history ကို ကြည့်ရုံပဲ ထား။ Delete ကိုတော့ ပြင်ဆင်ရန် လိုအပ်ပါက ဆက်ထားနိုင်သည် (`removeCost` မှာ MANUAL rows သာဖျက်နိုင်ပြီး INVOICE rows ကို ပယ်သည် — schema comment အရ)။ သို့သော် past record များကို ရှင်းထုတ်ရန် အန္တရာယ်ရှိသည် — §၄ င ကြည့်ပါ။
- **ခြွင်းချက်** — `installComponent` (ASSET_INSTALL) နှင့် `recordAssetCosts` (INVOICE) တို့မှာ အလိုအလျောက် ရေးသော system rows ဖြစ်သောကြောင့် ပိတ်စရာ မလိုပါ။ ၎င်းတို့မှာ sourceId ချိတ်ဆက်မှု ရှိသောကြောင့် နှစ်ခါ ရေတွက်မှု မဖြစ်ပါ။

### အန္တရာယ် ၄ — Fleet Fuel နှင့် Spend Entry (MEDIUM — ဆုံးဖြတ်ပြီး: shortcut အဖြစ် ဆက်ထား)

- **ပြဿနာ** — ကား ဆီဖြည့်ခြင်းကို Fleet Fuel modal နှင့် Spend Entry နှစ်ခုလုံးတွင် သွင်းနိုင်သည်။ နှစ်ခုလုံးမှာ PC EXPENSE နှင့် CarExpense FUEL (tripId null) ကို တစ်ပြိုင်တည်း ရေးသောကြောင့် တူညီသော ဆီဖြည့်ခြင်းကို နှစ်ကြိမ် ထည့်ပါက PC နှင့် Fuel နှစ်ခုလုံး နှစ်ဆဖြစ်မည်။
- **ဆုံးဖြတ်ချက် (2026-12-15): Fleet Fuel modal ကို မပိတ်ပါ။ Shortcut အဖြစ် ဆက်ထားပါ။**
  - ကားအလိုက် ဝင်ပေါက်ဖြစ်သည် — အသုံးပြုသူက ကားစာရင်းတွင် ရှိနေပြီးသား ကားကို နှိပ်ရုံဖြင့် ဆီဖြည့်နိုင်သည်။ Vehicle ကို ပြန်ရွေးစရာ မလိုပါ။
  - မှတ်တမ်းတစ်ခု၊ အာမခံချက်နှစ်ထပ် — Fleet နှင့် Spend နှစ်ခုလုံးမှာ PC EXPENSE + CarExpense FUEL (tripId null) ကို တစ်ခု­တည်း transaction တွင် ရေးသည်။ Fleet ဘက်တွင် service-level `pettycash.manage` စစ်ဆေးမှု ရှိပြီး Spend ဘက်ထက် ပိုအားကောင်းသည်။
  - ယခင် ဆုံးဖြတ်ချက် “နှစ်နေရာ တစ်ခုတည်း” နှင့် ကိုက်ညီသည်။ ပိတ်လိုက်ပါက backend endpoint က ဆက်ရှိနေဦးမည် ဖြစ်သောကြောင့် အန္တရာယ်ကို လျော့ချမှု အနည်းငယ်သာရပြီး အသုံးပြုမှု အခက်အခဲသာ တိုးလာမည်။
- **ကျန်ရှိသော အန္တရာယ်ကို လျော့ချရန် လုပ်ဆောင်ချက်များ (Phase 1 တွင် ထည့်ရန်)**
  1. Modal တွင် ရှင်းလင်းသော သတိပေးစာသား ထည့်ပါ — “ဤဆီဖြည့်ခြင်းကို Spend Entry တွင်လည်း သွင်းနိုင်သည်။ တစ်နေရာတည်းသာ သွင်းပါ — နှစ်ကြိမ် သွင်းပါက ငွေကို နှစ်ဆ ရေတွက်မိမည်။”
  2. အောင်မြင်ပါက PC code ကို toast နှင့် modal history တွင် ရှင်းရှင်းလင်းလင်း ပြပါ။
  3. Odometer guard (နှစ်လမ်းလုံးတွင် ရှိ) က **တူညီသော odometer ဖြင့်** နှစ်ကြိမ် သွင်းခြင်းကို မပိတ်ပါ — guard မှာ “နောက်ဆုံး fill ထက် နည်းသော odometer” ကိုသာ ပယ်သည်။ တူညီသော odometer (တက္ကသိုလ်ထပ်) နှင့် ပိုကြီးသော odometer တို့ဖြင့် ပြန်သွင်းပါက **အောင်မြင်မည်**။ Odometer မထည့်လျှင်လည်း guard မလည်ပါ။ ဤကျန်ရှိသော အန္တရာယ်ကို လက်ခံထားပြီး Phase 2 unified list တွင် ပြန်စစ်မည်ဖြစ်သည်။
- **ပြန်စဉ်းစားရန် အချက်များ** — Phase 2 Option A (header table) အကောင်အထည်ဖော်ပြီးလျှင် သို့မဟုတ် duplicate fuel fill ဖြစ်ရပ်ကို audit/history တွင် တွေ့ရှိလျှင် ဤဆုံးဖြတ်ချက်ကို ပြန်သုံးသပ်ပါ။

### အန္တရာယ် ၅ — Inventory issue/purchase နှင့် Spend Entry + GRN (MEDIUM–HIGH)

- **ပြဿနာ ၁ (Issue)** — `POST /inventory/items/:id/issue-to-asset` သည် Stock ISSUE နှင့် AssetCost CONSUMABLE row ကို ရေးသည်။ Spend Entry ၏ stock issue မှာလည်း တူညီသော rows များကို ရေးသည် (`sourceType=STOCK_ISSUE`, `sourceId` = အသစ်ဖန်တီးသော stock tx id)။ နှစ်ခုလုံးတွင် ထည့်ပါက stock နှစ်ဆ လျော့သွားပြီး AssetCost နှစ်ဆ ဖြစ်မည်။ `(sourceType, sourceId)` unique မှာ tx id နှစ်ခု မတူသောကြောင့် **မတိုက်မိပါ** — ကာကွယ်မှု မရှိပေ။
- **ပြဿနာ ၂ (Purchase)** — Spend Entry ၏ purchase lines သည် Stock PURCHASE + (ရွေးလျှင်) PC EXPENSE ကို ရေးသည်။ PO GRN receiving မှာလည်း INVENTORY disposition ဖြင့် stock ထည့်သည်။ တူညီသော ပစ္စည်းဝယ်ယူမှုကို နှစ်နေရာတွင် ထည့်ပါက stock နှစ်ထပ် တက်သွားမည်။
- **ပိတ်ရန်** — Inventory စာမျက်နှာမှာ “Issue to asset” ခလုတ်ကို ပိတ်ပါ သို့မဟုတ် Spend Entry modal ကိုပဲ ဖွင့်ပါ။ GRN receiving ကိုတော့ ပိတ်မရပါ — ၎င်းမှာ PO workflow ၏ အစိတ်အပိုင်း ဖြစ်သောကြောင့် Purchase preset ကို “GRN မရှိသော တိုက်ရိုက်ဝယ်ယူမှု” အတွက်သာ သုံးကြောင်း UI တွင် ရှင်းပြပါ။

### အန္တရာယ် ၆ — Payment နှင့် Invoice link (MEDIUM)

- **ပြဿနာ** — Petty Cash manual EXPENSE မှာ invoiceId ချိတ်ထားလျှင် Payment (`PY-…`, fundingSource PETTY_CASH) အလိုအလျောက် ဖြစ်လာသည်။ Spend Entry မှာ invoice link မရှိပါ။ Payment စာမျက်နှာတွင် PETTY_CASH funding source ကို ပယ်ထားသောကြောင့် Spend Entry မှ ဖန်တီးသော PC row ကို Payment အဖြစ် တိုက်ရိုက် မပြောင်းနိုင်ပါ။
- **လုပ်ရန်** — Spend Entry modal တွင် “Invoice ချိတ်ရန်” picker ထည့်ပါ။ ရွေးချယ်သော အခါတွင် `PettyCashService.create()` ၏ invoice link logic ကို ပြန်သုံးပါ (သို့မဟုတ် PC row ဖန်တီးပြီးနောက် `linkInvoice()` ကို ခေါ်ပါ)။ Supplier picker မရှိလျှင် `linkInvoice` ၏ same-supplier check (`payee` free text vs supplier name) မှာ မှားနိုင်သည် — Supplier picker ထည့်ရန် လိုသည်။
- **အန္တရာယ်** — Spend Entry တွင် Payment ဖန်တီးပြီးနောက် Payment စာမျက်နှာတွင် ထပ်ဖန်တီးပါက နှစ်ကြိမ် ပေးချေမှု ဖြစ်နိုင်သည်။ `Payment.pettyCashTransactionId @unique` မှာ PC row တစ်ခုတည်းမှ Payment နှစ်ခု မဖြစ်နိုင်စေရန် ကာကွယ်ပေးသည် — ၎င်းမှာ ကောင်းသော ကာကွယ်ချက်ဖြစ်သည်။ သို့သော် **သီးခြား PC row နှစ်ခုဖြင့်** ပေးချေပါက နှစ်ကြိမ် ပေးချေမှု ဖြစ်နိုင်ဆဲဖြစ်သည်။

### အန္တရာယ် ၇ — Trip expense နှင့် standalone fuel (LOW)

- `CarsService.addExpense()` မှာ tripId ပါသော CarExpense ကို ရေးသည်။ Spend နှင့် Fleet မှာ tripId null ဖြစ်သည်။ တစ်ခုတည်းသော ဆီဖြည့်ခြင်းကို Trip ထဲတွင်လည်း ထည့်နိုင်သည် (Trip ဖွင့်နေဆဲ အခြေအနေတွင်)။ နှစ်ခုလုံးတွင် ထည့်ပါက Fuel နှစ်ဆ ဖြစ်မည်။
- **လျှော့ချရန်** — Trip expense form မှာ “ဆီဖြည့်ခြင်းကို Spend Entry / Fleet Fuel တွင် ထည့်ပါ” ဟု လမ်းညွှန်စာသား ထည့်ပါ။ Trip FUEL ကို လုံးဝ ပိတ်ရန် မလိုပါ — Trip အတွင်း ဆီဖြည့်ခြင်းမှာ ဖြစ်နိုင်သောကြောင့် ဖြစ်သည်။

## ၃။ Single entry point — နေရာအလိုက် လုပ်ဆောင်ချက်

| စာမျက်နှာ / Modal | ပိတ်ရမည့် form / ခလုတ် | ဆက်ထားရမည့် အရာ | ပြောင်းလဲမှု အမျိုးအစား |
|---|---|---|---|
| Spend Entry (`/spend`) | — (ဝင်ပေါက်) | Form ၃ ဆင့် + Preset ၅ ခု + Invoice/Supplier picker | Phase 1 UI (Modal အဖြစ် ပြောင်းရန်) |
| Petty Cash (`/petty-cash`) | EXPENSE manual entry form (“Record petty cash entry” မှာ EXPENSE ရွေးချယ်မှု) | TOPUP entry, List, Filter, CSV, Delete (audited), Invoice link (`linkInvoice`) | UI သာ — Backend `POST /petty-cash` မှာ EXPENSE ကို ဆက်လက်ခံပါ (linkInvoice အတွက် လိုသည်) |
| Maintenance | အသစ် record ထည့်တဲ့ form (POST /maintenance/records) | List, Schedule, Mark done, PATCH edit | UI သာ — Backend endpoint ကို မပိတ်ပါ |
| Assets | Manual cost ထည့်တဲ့ form (`POST /assets/:id/costs`) | Cost history ကြည့်ရန်, Asset CRUD, Install component | UI သာ |
| Fleet Fuel Modal | **မပိတ်ပါ — ဆုံးဖြတ်ပြီး (2026-12-15)** | Fuel history, km/L, PC code (toast) | UI သတိပေးစာသား ထည့်ရန် — §၂ အန္တရာယ် ၄ ကြည့်ပါ |
| Inventory | “Issue to asset” ခလုတ် (POST /inventory/items/:id/issue-to-asset) | Item list, Requests, GRN receiving (PO workflow) | UI သာ — Backend endpoint ကို မပိတ်ပါ |
| Payments | PETTY_CASH funding source ကို လက်ရှိ ပယ်ထားသည့်အတိုင်း ဆက်ထား | Manual payment (COMPANY_CASH/BANK) | ပြောင်းစရာ မလိုပါ |
| Trip expense form | ပိတ်စရာ မလိုပါ | Trip FUEL/TOLL/PARKING/REPAIR | UI လမ်းညွှန်စာသား ထည့်ရန် |

**Backend endpoint များကို မပိတ်ပါ။** အကြောင်း:

1. `POST /petty-cash` EXPENSE မှာ invoice link logic ရှိသည် — Spend Entry မှ ပြန်သုံးရန် လိုသည်။
2. `POST /maintenance/records` မှာ costParts/Labor ထည့်နိုင်သည် — Spend Entry မှာ မရှိပါ။
3. `issue-to-asset` မှာ maintenanceRecordId ချိတ်နိုင်သည် — Spend Entry မှာ မရှိပါ။
4. Endpoint များကို ပိတ်လိုက်ပါက အခြား service များ (integration, test) မှာ ကျိုးနိုင်သည်။
5. GRN receiving မှာ `InventoryService.postStockIn` ကို ခေါ်သည် — PO workflow ၏ အစိတ်အပိုင်း ဖြစ်သောကြောင့် ပိတ်မရပါ။

UI မှာ ခလုတ်များကို ပိတ်ရုံဖြင့် အသုံးပြုသူ၏ အလေ့အထကို ပြောင်းနိုင်သည်။ API တိုက်ရိုက် ခေါ်သူများအတွက် role များကို ပြန်စစ်ရန် လိုသည် (§၄ က ဂ ကြည့်ပါ)။

**ခြွင်းချက် တစ်ခု — Fleet Fuel modal (2026-12-15 ဆုံးဖြတ်ပြီး):** ပိတ်မည့်စာရင်းထဲတွင် မပါပါ။ Shortcut အဖြစ် ဆက်ထားသည်။ အကြောင်းပြချက်နှင့် ကျန်ရှိသော အန္တရာယ်ကို §၂ အန္တရာယ် ၄ တွင် မှတ်တမ်းတင်ထားသည်။

## ၄။ အထွေထွေ လိုအပ်ချက်များ

### က. Supplier picker

- Backend မှာ `supplierId` ကို လက်ခံထားပြီးသား ဖြစ်သည် (`SpendingService` input interface, DTO မရှိပါ — controller မှာ `@Body()` raw data ဖြစ်သည်)။ UI မှာ payee free text ပဲ ပို့သည် — supplierId ကို မပို့ပါ။
- **သတိထားရန်** — SpendingService မှာ PC row ဖန်တီးစဉ်တွင် `supplierId` ကို PC row ထဲသို့ **မထည့်ပါ** — payee တွင် supplier name ကိုသာ ချရေးသည် (`payee: data.payee || supplierName`)။ AssetCost/MRC/stock rows များတွင်သာ supplierId ပါဝင်သည်။ ထို့ကြောင့် `linkInvoice` ၏ same-supplier စစ်ဆေးမှုမှာ PC row ၏ `supplierId` ကို မသုံးနိုင်ပါ — payee စာသားနှင့် နှိုင်းယှဉ်သော လမ်းကြောင်း (name-match) ကို ပဲ သုံးရမည် သို့မဟုတ် SpendingService ကို ပြင်ပြီး PC row တွင် supplierId ထည့်ရမည် (Phase 1 UI-only စည်းမျဉ်း ချိုးဖောက်မည် — ကြည့်ပါ §၉)။
- လုပ်ရန် — Spend modal တွင် Supplier picker ထည့်ပါ (`GET /suppliers`, `suppliers.read` သို့မဟုတ် `procurement.manage` လိုသည်)။ ရွေးချယ်လျှင် payee ကို auto-fill လုပ်ပြီး supplierId ကို ပို့ပါ။
- အကျိုး — PC row တွင် supplierId ပါလျှင် `linkInvoice` မှာ ID တိုက်ရိုက် နှိုင်းယှဉ်နိုင်သည်။ မပါလျှင် payee စာသားနှင့် supplier name ကိုcase-insensitive နှိုင်းယှဉ်သော လမ်းကြောင်းကို သုံးရသည် (ဥပမာ “ABC Co., Ltd” vs “ABC Co Ltd” မှာ မတူပါက ပယ်ခံရမည်)။ Supplier picker ထည့်ခြင်းသည် payee ကို supplier name ဖြင့် auto-fill လုပ်ပေးသောကြောင့် name-match လမ်းကြောင်းကို သုံးလျှင်ပင် အမှားနည်းသွားမည်။

### ခ. Invoice link

- Spend Entry modal တွင် “Invoice ချိတ်ရန် (optional)” picker ထည့်ပါ — `GET /petty-cash/open-bills` ကို ပြန်သုံးပါ (ပိတ်ထားသော/ပေးချေပြီးသော bill များကို backend မှ ပယ်ထားပြီး balance ပါ ပါလာသည်)။
- ရွေးချယ်လျှင် နည်းလမ်း နှစ်ခုရှိသည်။ **(က) Two-call:** Spend Entry ဖန်တီးပြီးနောက် `linkInvoice` ကို ခေါ်ပါ — UI-only စည်းမျဉ်းကို မချိုးဖောက်ပါ။ သို့သော် linkInvoice မှာ အချိန်နှောင့်နှေးမှု/ယိုယွင်းမှု (partial failure) ဖြစ်နိုင်ပြီး same-supplier check မှာ payee name-match လမ်းကြောင်းကို သုံးရမည် (PC row တွင် supplierId မရှိပါ — §၄ က ကြည့်ပါ)။ **(ခ) One-call (backend ပြင်ရန်):** SpendingService input တွင် `invoiceId` ထည့်ပြီး PC row + Payment + rollup ကို တစ်ခု­တည်းသော transaction တွင် ရေးပါ — `PettyCashService.create()` ၏ logic ကို ပြန်သုံးပါ။ Payment number allocation မှာ transaction ပြင်ပ (numbering.next) ဖြစ်ပြီး rollback တွင် gap ကျန်နိုင်သည်။ Amount က outstanding balance ထက် ကျော်ပါက backend မှ ပယ်လိမ့်မည် (over-payment guard)။ Phase 1 တွင် UI-only လိုလျှင် (က) ကို သုံးပါ။
- Picker ကို ဖွင့်ရန်လိုသော ခွင့်ပြုချက်: `pettycash.read` / `payments.read` / `procurement.read` / `procurement.manage` (Petty Cash စာမျက်နှာ `canSeeBills` ပုံစံအတိုင်း)။

### ဂ. Backend permission ပြဿနာ

- `SpendingService` တွင် PermissionsService မရှိပါ။ `assets.manage` ရှိသူသည် Petty Cash, Stock, Fuel အားလုံးကို API တိုက်ရိုက် သွင်းနိုင်သည်။ UI က ဖျောက်ထားရုံသာ ဖြစ်သည်။
- `FleetService.addVehicleFuelFill()` မှာ service-level တွင် `pettycash.manage` စစ်ထားသည် — ဤပုံစံကို Spending တွင်လည်း ထည့်သင့်သည်။
- လုပ်ရန် (ရွေးချယ်စရာ) — SpendingService ထဲသို့ per-part permission check ထည့်ပါ။ ထည့်လျှင် backend test အသစ် လိုမည်။ မထည့်လျှင် အန္တရာယ်ကို plan တွင် လက်ခံထားကြောင်း မှတ်တမ်းတင်ရမည်။
- Petty Cash EXPENSE endpoint ကိုလည်း UI မှ ပိတ်ထားသော်လည်း API မှာ ဆက်ဖွင့်ထားသည် — role များကို ပြန်စစ်ရန် လိုသည်။

### ဃ. Loader gate များ ပြင်ရန်

Spend form က Assets ကို `assets.manage` ရှိမှ ခေါ်သည်။ တကယ် လိုသည်မှာ `assets.read` ဖြစ်သည်။ Accounts list ကိုလည်း `inventory.manage` အောက်မှာ ထားသည်။ Petty Cash စာမျက်နှာက accounts ကို စည်းကမ်းမရှိ ခေါ်သည်။

- Assets: `assets.read`
- Items: `inventory.read` သို့မဟုတ် `procurement.manage`
- Vehicles: `fleet.read`
- Accounts: gate ဖြုတ်ပါ (Petty Cash စာမျက်နှာနည်းအတိုင်း) — သို့မဟုတ် သင့်လျော်သော read permission ဖြင့် ထား

### င. Delete အန္တရာယ်

PC row တစ်ခုကို ဖျက်လျှင် ချိတ်ထားသော AssetCost (sourceType PETTY_CASH/MANUAL), Fuel fill, Stock rows များ **မပျက်ပါ** — orphan ဖြစ်သည်။ `PettyCashService.remove()` မှာ PC row နှင့် ၎င်းနှင့်ချိတ်ထားသော Payment (ရှိလျှင်) ကိုသာ ဖျက်ပြီး rollup ကို ပြန်လုပ်သည်။ AssetCost ၏ `sourceId` မှာ PC-linked rows တွင် PC id ဖြစ်နိုင်သော်လည်း FK cascade မရှိပါ (sourceId မှာ plain `@db.Uuid` column သာဖြစ်သည်)။

- Spend List ထဲတွင် Delete ခလုတ် မထည့်ပါနှင့်။
- လိုလျှင် Petty Cash စာမျက်နှာသို့ သွားဖျက်ရန် လမ်းညွှန်ပါ။ Delete မှာ audited ဖြစ်ပြီး reason လိုသည် (D-9/BR-14)။
- :8030 test data cleanup တွင် PC rows ဖျက်ရုံဖြင့် မရပါ — orphan CarExpense / AssetCost / Stock rows များပါ ဖျက်ပြီး Vehicle mileage ကို ပြန်ထားပါ။

## ၅။ Phase 1 — UI သာ ပြောင်းရန်

Backend code နှင့် Data ပုံစံကို မပြောင်းပါ။ Frontend တွင်သာ ပြင်ရန် လိုသည် (§၄ ဃ Loader gate အပါအဝင်)။ Invoice link picker ကို (က) two-call နည်းဖြင့် ထည့်လျှင် UI-only ဖြစ်ဆဲဖြစ်သည် (§၄ ခ ကြည့်ပါ)။

0. **အလုပ်တိုင်း ပြီးတိုင်း §၁၀ Progress record ဇယားတွင် မှတ်တမ်းတင်ပါ။** အဆင့်၊ လုပ်ဆောင်ချက်၊ ရက်စွဲ၊ commit/test အထောက်အထား၊ မှတ်ချက်တို့ကို ဖြည့်ပါ။ မှတ်တမ်းမရှိသော အလုပ်ကို ပြီးမြောက်သည်ဟု မှတ်ယူပါနှင့်။
1. `/spend` ကို List စာမျက်နှာအဖြစ် ပြောင်းပါ။
2. “+ Add Spend Entry” ခလုတ် ထည့်ပါ။ ခလုတ်သည် `pettycash.manage` သို့မဟုတ် `assets.manage` ရှိသူသာ မြင်ရမည်။
3. လက်ရှိ **ရှိပြီးသား** `Modal` component (`frontend/src/components/Modal.tsx`, `xl` size + footer) ကို သုံးပါ။ အသစ် မဆောက်ပါနှင့်။
4. Modal အပေါ်တွင် Preset ခလုတ် ၅ ခု ထည့်ပါ — ယေဘုယျ၊ ကား ဆီဖြည့်၊ စက် ပြင်/Service၊ ပစ္စည်း အဝင် (Purchase)၊ ပစ္စည်း အထွက် (Issue)။ Backend payload မပြောင်းပါ (UI state သာ)။
5. လက်ရှိ form ၃ ဆင့်ကို Modal ထဲသို့ ရွှေ့ပါ။ ရှိပြီးသား `ready` / `missing` / `Will record` summary logic ကို ဆက်သုံးပါ။
6. အောင်မြင်လျှင် Modal ပိတ်ပါ။ `toast` ပြပါ။ List ကို အသစ် ပြန်ဆွဲပါ။ Result အသေးစိတ် (PC code, MRC code) ကို List အပေါ်တွင် banner အဖြစ် ဆက်ပြပါ။
7. အောက်တွင် Entry List ပြပါ — `GET /petty-cash?type=EXPENSE` (+ date range) ကို ပြန်သုံးပါ။ `pettycash.read` မရှိသူအတွက် “စာရင်း ကြည့်ခွင့် မရှိပါ” စာသား ပြပါ (crash မဖြစ်စေရန်)။
8. Loader gate များ ပြင်ပါ (§၄ ဃ)။
9. Supplier picker နှင့် Invoice link picker ထည့်ပါ (§၄ က, ခ) — Phase 1 တွင် ထည့်ရန် အကြံပြုသည်။
10. အခြား စာမျက်နှာများ၏ entry form များကို §၃ ဇယားအတိုင်း ပိတ်ပါ/လမ်းညွှန်ပါ။
11. Spend List ထဲတွင် Delete ခလုတ် မထည့်ပါနှင့် (§၄ င)။

**Phase 1 ၏ အားသာချက်**

- လုပ်ရန် အန္တရာယ်နည်းသည်။ လက်ရှိ tests (`spending.test.ts` 9, `vehicle-fuel.test.ts` 9, `petty-cash.test.ts`) ကို ပြန်သုံးနိုင်သည်။
- Prod data ကို မထိခိုက်ပါ။

**Phase 1 ၏ ကန့်သတ်ချက်**

- List မှာ `paidFrom=PETTY_CASH` PC rows များသာ ပေါ်မည် — OTHER entries နှင့် Stock issue များ မပေါ်ပါ။ Fleet Fuel shortcut မှ ဖန်တီးသော PC rows များလည်း ဤစာရင်းတွင် ပါလာမည် (ခွဲခြားရန် မဖြစ်နိုင်ပါ)။
- Manual PC expenses များလည်း ပါလာမည်။ Spend entry ဟုတ် မဟုတ် ခွဲမရပါ (Phase 2 header table မှ ဖြေရှင်းနိုင်သည်)။
- Backend duplicate guard (2026-12-16): Spend Entry နှင့် Fleet Fuel shortcut တွင် တူညီသော spend/fuel ကို 409 ဖြင့် တားထားသည် (အတန်း ၂၅)। PettyCash manual `POST /petty-cash` နှင့် အခြားလမ်းကြောင်းများတွင်တော့ တူညီသောစရိတ်ကို ထပ်ထည့်နိုင်သေးသည်။

## ၆။ Phase 2 — လိုအပ်မှ လုပ်ရန်

### က. Unified list

ရွေးချယ်စရာ နှစ်မျိုးရှိသည်။ နှစ်မျိုးအနက် တစ်ခုကို ရွေးရမည်။

**Option A — SpendEntry header table အသစ် ဆောက်ရန် (အကြံပြုချက်)**

1. Entry အားလုံးကို တစ်စုတည်း ပြနိုင်သော header row တစ်ခုကို ရသောအချိန်တိုင်း (တစ်ပြိုင်တည်း transaction ထဲတွင်) ရေးပါ။
2. Header တွင် preset, paidFrom, account, createdBy နှင့် ချိတ်ထားသော row id များ (PC id, MRC code, Fuel id, Stock tx ids) သိမ်းပါ။
3. Unified list API မှာ date / account / preset filter နှင့် pagination ထည့်ပါ။
4. **အခက်အခဲ** — အဟောင်း entry များကို ပြန်ဖြည့်ရန် မလွယ်ပါ။ Audit log ၏ newValue မှာ တစ်စိတ်တစ်ပိုင်းသာ ရှိပြီး recordId `'n/a'` ဖြစ်သော အဟောင်းများလည်း ရှိသည်။ အဟောင်း entry များ list ထဲ မပါသည်ကို လက်ခံရန် လိုသည်။

**Option B — Tab ခွဲ၍ ပြရန် (schema မပြောင်း)**

| Tab | ပြန်သုံးနိုင်သော စာရင်း | ကန့်သတ်ချက် |
|---|---|---|
| Petty Cash Expenses | `GET /petty-cash?type=EXPENSE` | OTHER entries မပါ |
| ကား ဆီဖြည့် | `GET /fleet/vehicles/:id/fuel-fills` (vehicle တစ်ခုချင်းစီ) | Global fuel list API မရှိပါ — API အသစ် လိုမည် |
| စက် ပြင် / Service | `GET /maintenance/records` | Asset maintenance သာ။ ကား မရ |
| Stock အဝင် / အထွက် | `GET /inventory/spending` | `inventory.manage` လိုသည်။ လအလိုက် အနှစ်ချုပ်သာ၊ entry list မဟုတ် |

### ခ. Backend per-part permission check

`SpendingService` ထဲသို့ per-part permission check ထည့်ပါ — PC ရေးလျှင် `pettycash.manage`, Stock ရေးလျှင် `inventory.manage`, Fuel ရေးလျှင် fleet right စစ်ပါ။ Phase 1 တွင် ထည့်လျှင် backend test အသစ် လိုမည်။

### ဂ. ကား Maintenance

ကား ပြင်စရိတ်ကို Spend Entry မှ သွင်းနိုင်အောင် လုပ်ရန် ဆုံးဖြတ်ရန် လိုသည်။

1. **အပေါ့စား** — `CarExpense` type REPAIR, tripId null ကို သုံးပါ။ Schema အသစ် မလိုပါ။ သို့သော် next due date / km မှတ်တမ်း မရှိပါ။
2. **အပြည့်** — `VehicleMaintenanceRecord` model အသစ် ဆောက်ပါ (`MaintenanceRecord` ပုံစံအတိုင်း၊ vehicleId, code, nextDueKm/date)။ Migration လိုသည်။

Phase 2 ကို Phase 1 လုပ်ပြီး လအနည်းငယ် သုံးကြည့်ပြီးမှ ဆုံးဖြတ်သင့်သည်။

**ဆုံးဖြတ်ချက် (2026-12-16, §၈ မေးခွန်း ၇-၉):** က (Unified list) → Option B (tab) · ဂ (ကား Maintenance) → အပေါ့စား `CarExpense REPAIR` · Maintenance parts/labor → လက်ရှိအတိုင်း ထား (မခွဲ)။

## ၇။ စမ်းသပ်ရန် အဆင့်များ

1. Backend tests: `spending.test.ts`, `vehicle-fuel.test.ts`, `petty-cash.test.ts` (gate ပုံစံ `docker run --network none`)
2. Frontend build PASS, Testing deploy (night gate 101/101) PASS
3. :8030 Testing တွင် Preset ၅ မျိုး အကုန်စမ်းပါ — ယေဘုယျ၊ Fuel၊ စက် Service၊ Purchase၊ Issue
4. Duplicate entry စမ်းသပ်ပါ — Spend Entry တွင် ထည့်ပြီးနောက် Petty Cash / Maintenance / Assets / Fleet Fuel / Inventory issue နေရာများတွင် ထပ်ထည့်နိုင်သေးသလား စစ်ပါ (UI ပိတ်ထားသော နေရာများမှာ ခလုတ် မပေါ်စေရန်။ Fleet Fuel ကိုတော့ shortcut အဖြစ် ဆက်ပေါ်နေစေရန်၊ သတိပေးစာသား ပေါ်နေစေရန်၊ တူညီသော fuel ကို နှစ်ကြိမ် သွင်းလျှင် 409 ပယ်ကြောင်း (2026-12-16 guard, အတန်း ၂၅)၊ နောက်ဆုံး fill ထက် နည်းသော odometer ဖြင့်လည်း 400 ပယ်ကြောင်း စစ်ပါ)
5. Permission case များ စမ်းပါ — `assets.manage` only, `pettycash.read` only, `inventory.read` only
6. Invoice link စမ်းပါ — Spend Entry မှ Invoice ချိတ်ရန် picker ဖြင့် Payment ဖြစ်လာသလား၊ over-payment guard အလုပ်လုပ်သလား စစ်ပါ
7. :8030 test data cleanup: PC rows ဖျက်ရုံဖြင့် မရပါ — orphan CarExpense / AssetCost / Stock rows များပါ ဖျက်ပြီး Vehicle mileage ကို ပြန်ထားပါ
8. Mobile ဖုန်းတွင်လည်း Modal ကို အဆင်ပြေပြေ သုံးနိုင်မလား စစ်ပါ (Modal က body scroll lock နှင့် focus trap ရှိပြီး)
9. **Progress record အပြည့် မှတ်တမ်းတင်ပြီးမှ** PASS ကို Prod သို့ တင်ပါ။ §၁၀ ဇယားတွင် ကျန်ရှိသော အလုပ်များကို ရှင်းလင်းစွာ ချန်ထားပါ။

## ၈။ ဆုံးဖြတ်ရန် လိုအပ်ချက်များ (လက်မှတ်ထိုးရန်)

1. ✅ ဆုံးဖြတ်ပြီး (2026-12-15): **ပုံစံ A — Phase 1 အရင်လုပ်ပါ။** Phase 2 ကို Plan ထဲတွင် ဆက်ထားပါ။ Phase 1 ပြီးမှ Phase 2 ကို ဆုံးဖြတ်ပါ။
2. ✅ ဆုံးဖြတ်ပြီး (2026-12-15): **Single entry point ပုံစံကို လက်ခံသည်။** (§၃ ဇယားအတိုင်း — Petty Cash EXPENSE form, Maintenance record form, Assets manual cost form, Inventory issue-to-asset တို့ကို UI မှာ ပိတ်ရန်။ TOPUP, Schedule Mark done, GRN, Fleet Fuel shortcut ကို ဆက်ထားပါ။ Backend endpoint ကို မပိတ်ပါ။)
3. ✅ ဆုံးဖြတ်ပြီး (2026-12-15): Fleet Fuel modal ကို မပိတ်ပါ — shortcut အဖြစ် ဆက်ထားသည်။ မေးခွန်းအဖြစ် မဟုတ်တော့ပါ (§၂ အန္တရာယ် ၄ တွင် အကြောင်းပြချက်၊ လျော့ချမှု၊ ပြန်သုံးသပ်ရန် အချက်များ မှတ်တမ်းတင်ထားသည်)
4. ✅ ဆုံးဖြတ်ပြီး (2026-12-15): **Preset ၅ ခုပုံစံကို လက်ခံသည်။** ယေဘုယျ သုံးငွေ၊ ကား ဆီဖြည့်၊ စက် ပြင်/Service၊ ပစ္စည်း အဝင် (Purchase)၊ ပစ္စည်း အထွက် (Issue)။ Backend payload မပြောင်းပါ (UI state သာ)။
5. ✅ ဆုံးဖြတ်ပြီး (2026-12-15): **Supplier picker နှင့် Invoice link picker ကို Phase 1 တွင် ထည့်ပါ။** UI-only two-call နည်းလမ်းကို သုံးပါ (§၄ ခ-က)။ Same-supplier check မှာ payee name-match ကို အားကိုးရမည်။ One-call လိုလျှင် backend ပြင်ရန် လိုသည် — Phase 1 တွင် မလုပ်ပါ။
6. ✅ ဆုံးဖြတ်ပြီး (2026-12-15): **Backend per-part permission check ကို Phase 1 တွင် မထည့်ပါ။** Phase 1 မှာ UI သာ ပြောင်းပါ။ API တိုက်ရိုက် အန္တရာယ်ကို လက်ခံထားပါ။ Phase 2 တွင် backend test အသစ်နှင့် အတူ ထည့်ပါ။ (§၄ ဂ)
7. ✅ ဆုံးဖြတ်ပြီး (2026-12-16): **B — လက်ရှိအတိုင်း ထားမည် (parts/labor မခွဲ)။** Spend Entry service preset က `MaintenanceRecord` cost ကို 0 ထားပြီး ငွေကို PC + AssetCost က ရေးသည့်အတိုင်း ဆက်ထားမည်။ Parts/labor ခွဲကြည့်ရန် တကယ်လိုလာမှ Option A (Spend Entry တွင် parts/labor/other ကွက်ထည့်) ကို ဆုံးဖြတ်မည်။ Option C (Maintenance စာမျက်နှာ ပြန်ဖွင့်) ကို မရွေးပါ။
8. ✅ ဆုံးဖြတ်ပြီး (2026-12-16): **Option B — Tab ခွဲပြရန် (schema မပြောင်း)။** Option A (header table + migration) ကို ယခု မလုပ်ပါ။ စာရင်းတစ်ခုတည်း audit list ကို တကယ်လိုလာမှ Option A ကို ဆုံးဖြတ်မည်။
9. ✅ ဆုံးဖြတ်ပြီး (2026-12-16): **အပေါ့စား — `CarExpense` type REPAIR, tripId null ကို သုံးမည်။** `VehicleMaintenanceRecord` model အသစ် + migration ကို ကား service schedule / next due km-date တကယ်လိုလာမှ ဆုံးဖြတ်မည်။
10. ဤ plan ဖိုင်ကို commit လုပ်မလား? (ယခု server ပေါ်တွင် untracked ဖြစ်သည်)
11. ✅ ဆုံးဖြတ်ပြီး (2026-12-15): **§၁၀ Progress record စည်းမျဉ်း (အလုပ်တစ်ခု ပြီးတိုင်း မှတ်တမ်းတင်) ကို လက်ခံသည်။**


## ၉။ Audit အချုပ် (2026-12-15 ပြန်စစ်ပြီး ပြင်ထားသောအချက်များ)

Plan ပါ claim တစ်ခုချင်းစီတိုင်းကို server code (HEAD `01d3469`) နှင့် ကိုက်စစ်ခဲ့သည်။ မှားသား/မပြည့်စုံသော အချက်များကို အောက်ပါအတိုင်း ပြင်ထားပြီး ဖြစ်သည်။

| # | အဟောင်းအချက်အလက် | အမှန်တရား | အရေးပါမှု |
|---|---|---|---|
| 1 | Maintenance မှာ AssetCost writer မရှိဟု မှတ်ထားသည် | `MaintenanceService.syncCost()` က AssetCost (sourceType MAINTENANCE) ကို upsert လုပ်သည်။ Update/Delete တွင်လည်း sync လုပ်သည် | HIGH — Risk 2 က ပိုဆိုးသည် |
| 2 | Stock issue unique ကာကွယ်မှု မရှိ (အကြောင်းပြချက် မရှင်းပါ) | `(STOCK_ISSUE, sourceId)` unique မှာ tx id ကွဲပြားသောကြောင့် မတိုက်မိပါ | MEDIUM — နိဂုံးတူ၊ အကြောင်းပြချက် ပြင်ထား |
| 3 | Odometer guard က တူညီသော odometer ဖြင့် နှစ်ကြိမ် သွင်းခြင်းကို ပိတ်သည်ဟု ရေးထားသည် | Guard မှာ “နောက်ဆုံး fill ထက် နည်းခြင်း” ကိုသာ ပယ်သည်။ တူ/ပိုကြီးလျှင် အောင်မြင်သည် | HIGH — Risk 4 ကျန်ရှိသော အန္တရာယ် ပိုကြီးသည် |
| 4 | Supplier picker ထည့်လျှင် supplierId ကို PC row တွင် သိမ်းနိုင်သည်ဟု အဓိပ္ပာယ်ရသည် | SpendingService မှာ PC row တွင် supplierId မထည့်ပါ — payee သာဖြစ်သည် | HIGH — Invoice link two-call နည်းတွင် name-match ကို အားကိုးရသည် |
| 5 | Invoice link ကို PC row ဖန်တီးစဉ်တွင် ထည့်နိုင်သည်ဟု ရေးထားသည် | SpendingService input တွင် invoiceId မရှိပါ။ Two-call (linkInvoice) သို့မဟုတ် backend ပြင်ရန် လိုသည် | HIGH — Phase 1 UI-only စည်းမျဉ်း ချိုးဖောက်နိုင်သည် |
| 6 | GRN receiving မှာ stock ထည့်သည်ဟု ယေဘုယျရေးထားသည် | `postStockIn` → `applyTransaction` လမ်းကြောင်းဖြစ်သည်။ Manual restock လည်း ရှိသည် | LOW |
| 7 | Phase 1 တွင် “နှစ်ချက်” ပြင်ရန်ဟု ရေးထားသည် | အမှန်မှာ loader gate အပါအဝင် frontend အပြောင်းအလဲ အများအပြား လိုသည် | LOW |
| 8 | Fleet Fuel shortcut ၏ PC rows များမှာ Spend list တွင် ပေါ်မည်ကို မဖော်ပြထားပါ | `GET /petty-cash?type=EXPENSE` မှာ Fleet PC rows များလည်း ပါလာမည် | MEDIUM |
| 9 | §၄ ဂ/ဃ အညွှန်းများ မှားယွင်းနေသည် (§၅ ဂ၊ §၁ ဇယား) | အမှန်မှာ §၆ ဂ၊ preset အဓိပ္ပာယ် ပြည့်စုံစွာ ရေးထားသည် | LOW |
| 10 | Test အရေအတွက် (spending 9, vehicle-fuel 9) | လက်ရှိ `it/test(` အရေအတွက်မှာ spending 16၊ vehicle-fuel 18 (grep) — သုံးသပ်ရမည့် အရေအတွက်မှာ မတူညီနိုင်ပါ | LOW — gate အတွင်း suites 101/101 မှာ အဓိက |

**ကိုက်ညီသော အချက်များ** — SpendingService ၏ transaction တစ်ခုတည်း ရေးသားပုံ၊ SpendEntryDto မရှိခြင်း၊ controller မှာ POST တစ်ခုတည်း၊ loader gate များ (assets.manage, accounts ကို inventory.manage အောက်ထား)၊ Budget spendBreakdown ၏ pettyCashId null စည်းမျဉ်း၊ AssetCost unique constraint၊ PurchaseByAsset မှာ AssetCost အားလုံးကို ပေါင်းခြင်း၊ Fleet ၏ pettycash.manage service-level check၊ PettyCash remove() မှာ Payment သာ ဖျက်ပြီး AssetCost/Fuel/Stock ကို orphan ထား၊ Modal component နှင့် xl size — အားလုံး code နှင့် ကိုက်ညီပါသည်။


## ၁၀။ Progress record

**စည်းမျဉ်း — အလုပ်တစ်ခု ပြီးတိုင်း ဤဇယားတွင် မှတ်တမ်းတင်ပါ။**

- အဆင့် (Phase 1 / Phase 2 / ဆုံးဖြတ်ချက်) ကို ရွေးပါ။
- လုပ်ဆောင်ချက်ကို တိုတိုရှင်းရှင်း ရေးပါ။
- ရက်စွဲ၊ commit hash (ရှိလျှင်)၊ test ရလဒ် (PASS/FAIL)၊ အထောက်အထား လင့်ခ်/ဖိုင် ကို ဖြည့်ပါ။
- **မပြီးသေးသော အလုပ်ကို မှတ်တမ်းမတင်ပါနှင့်။** ပြီးမြောက်ကြောင်း အထောက်အထား ရှိမှသာ “ပြီးပြီ” ဟု မှတ်ပါ။
- အခက်အခဲ၊ rollback၊ သို့မဟုတ် စောင့်ဆိုင်းရသည့် အကြောင်းကို “မှတ်ချက်” တွင် ရေးပါ။
- §၈ ဆုံးဖြတ်ချက်များကို ဤဇယားတွင် မှတ်တမ်းတင်ပါ (ဆုံးဖြတ်ချက် ရက်စွဲနှင့် အတူ)။

### Progress ဇယား

| # | အဆင့် | လုပ်ဆောင်ချက် | အခြေအနေ | ရက်စွဲ | Commit / Test အထောက်အထား | မှတ်ချက် |
|---|---|---|---|---|---|---|
| 1 | Plan | Spend Entry Modal + List plan ရေးသား (§၅ Phase 1) | ပြီးပြီ (Plan) | 2026-12-15 | Docs-only, HEAD 01d3469 | Implementation မစတင်ရသေးပါ |
| 2 | Plan | Deep-check + Single entry point + Duplicate risk ထည့်သွင်း (§၀-၄) | ပြီးပြီ (Plan) | 2026-12-15 | Docs-only | §၂ အန္တရာယ် ၇ ချက် |
| 3 | ဆုံးဖြတ်ချက် | Fleet Fuel shortcut ဆက်ထား (§၂ အန္တရာယ် ၄) | ပြီးပြီ | 2026-12-15 | Docs-only | ပိတ်ရန် မဟုတ်ပါ |
| 4 | Plan | Audit ပြန်စစ် + အမှားပြင်ဆင် (§၉) | ပြီးပြီ (Plan) | 2026-12-15 | Docs-only | အချက် ၁၀ ချက် ပြင်ထား |
| 5 | Plan | Progress record စည်းမျဉ်း ထည့်သွင်း (ဤအပိုင်း) | ပြီးပြီ (Plan) | 2026-12-15 | Docs-only | အလုပ်တိုင်း ပြီးတိုင်း မှတ်တမ်းတင်ရန် |
| 6 | Phase 1 | `/spend` List စာမျက်နှာ + “+ Add Spend Entry” ခလုတ် (§၅.1-2) | ပြီးပြီ | 2026-12-15 | `b6acc87` | PageHeader `actions` တွင် ခလုတ် — `canWrite` (pettycash.manage/assets.manage) သာမြင် |
| 7 | Phase 1 | Modal + Preset ၅ ခု + Form ၃ ဆင့် ရွှေ့ပြောင်း (§၅.3-5) | ပြီးပြီ | 2026-12-15 | `b6acc87` | ရှိပြီးသား `Modal.tsx` (xl) သုံးသည်။ Preset မှာ UI state သာ — payload မပြောင်း |
| 8 | Phase 1 | အောင်မြင်ချက် banner/toast + List ပြန်ဆွဲ (§၅.6) | ပြီးပြီ | 2026-12-15 | `b6acc87` | toast + result banner (PC/MRC code) + `loadEntries()` ပြန်ဆွဲသည် |
| 9 | Phase 1 | Entry List (`GET /petty-cash?type=EXPENSE`) + permission စာသား (§၅.7) | ပြီးပြီ | 2026-12-15 | `b6acc87` | Date filter ပါ။ `pettycash.read` မရှိလျှင် စာသား + List မပြပါ။ Delete မထည့်ပါ (§၄ င) |
| 10 | Phase 1 | Loader gates ပြင်ရန် (§၄ ဃ) | ပြီးပြီ | 2026-12-15 | `b6acc87` | Assets→assets.read, Items→inventory.read/procurement.manage, Accounts→gate ဖြုတ် |
| 11 | Phase 1 | Supplier picker (§၄ က) | ပြီးပြီ | 2026-12-15 | `b6acc87` | ရွေးလျှင် payee auto-fill + supplierId ပို့။ PC row တွင် supplierId မထည့်ပါ (backendまま) |
| 12 | Phase 1 | Invoice link picker — two-call (§၄ ခ-က) | ပြီးပြီ (ကုဒ်) | 2026-12-15 | `b6acc87` | `POST /spending/entries` → `POST /petty-cash/:id/link-invoice`။ Live link ကို :8030 တွင် open bill မရှိသောကြောင့် မစမ်းရသေးပါ — အတန်း ၁၈ ကြည့်ပါ |
| 13 | Phase 1 | အခြားစာမျက်နှာ entry forms ပိတ်ရန်/လမ်းညွှန်ရန် (§၃) | ပြီးပြီ | 2026-12-15 | `b6acc87` | Maintenance အသစ်/Assets cost/Inventory Issue တို့ကို `/spend` link ဖြင့် အစားထိုး။ Backend endpoint မပိတ် |
| 14 | Phase 1 | Petty Cash EXPENSE form ဖယ်ရှားခြင်း + TOPUP ဆက်ထား (§၂.၁, §၃) | ပြီးပြီ | 2026-12-15 | `b6acc87` | Modal မှာ TOPUP သာ + `/spend` လမ်းညွှန်။ EXPENSE ရွေးစရာ မပါ |
| 15 | Phase 1 | Fleet Fuel သတိပေးစာသား + PC code ပြသခြင်း (§၂.၄) | ပြီးပြီ | 2026-12-15 | `b6acc87` | Modal ထိပ်တွင် သတိပေးစာ + toast တွင် PC code။ Trip ExpenseList တွင် လမ်းညွှန်စာ ထည့် |
| 16 | Test | Backend tests (`spending`, `vehicle-fuel`, `petty-cash`) (§၇.1) | ပြီးပြီ | 2026-12-15 | `b6acc87` (night gate အတွင်း) | Frontend-only ပြောင်းလဲမှု — backend suite 101/101 PASS |
| 17 | Test | Testing deploy :8030 + night gate (§၇.2-3) | ပြီးပြီ | 2026-12-15 | `b6acc87` | gate 101/101 PASS, provenance `b6acc87`, health ok, SSE PASS |
| 18 | Test | Preset ၅ မျိုး + Duplicate + Permission + Invoice link စမ်းသပ်ခြင်း (§၇.4-6) | ပြီးပြီ | 2026-12-15 | Live API (:8030, `b6acc87`) — `live_preset_test.py` + `live_cleanup.py` (server `/tmp/`, ပြန်စမ်းရန် `_spendwork/`) | **Invoice two-call PASS:** test supplier + DRAFT invoice INV-202612-0001 (5000) → open-bills တွင် တွေ့ → spend PC-202612-0012 (payee = supplier name) → `link-invoice` 201 → `paymentNumber PY-202612-0001`၊ link ပြီးနောက် open-bills မှ ဖယ်ထုတ်။ **Preset ၄ ခု PASS:** SERVICE PC-202612-0011 + MRC-2612-0001 + asset cost 20000 · FUEL PC-202612-0013 + CarExpense 15000/10L (odometer မပါ — mileage 341790 မပြောင်း) · PURCHASE PC-202612-0014 + stock +5 (balance 5) · ISSUE stock −2 (balance 3, amount 0). **Duplicate — backend guard ထည့်စမ်းပြီး PASS (2026-12-16, `ec9bee9`+`73e7faf`):** တူညီသော spend (ရက်စွဲ တစ်ရက်၊ ငွေ၊ payee၊ description၊ account) သို့မဟုတ် တူညီသော fuel (ကား၊ ရက်စွဲ၊ litres၊ ငွေ၊ odometer) ကို ထပ်သွင်းလျှင် backend မှ **409** နှင့် ပယ်သည် — နံပါတ်မထုတ်ခင် စစ်သောကြောင့် PC/MRC gap မဖြစ်။ တကယ် ကွဲပြားသော same-day spend (description/amount ကွဲ) ဆက်သွင်းရပြီး၊ တကယ် ထပ်စရိတ်ဆိုလျှင် `allowDuplicate: true` ဖြင့် ပို့မှ ဆက်ရသည်။ Live (:8030): spend 201 PC-202612-0019 → repeat 409 → ကွဲသော description 201 PC-202612-0020 → allowDuplicate 201 PC-202612-0021 · fuel (Spending) 201 PC-202612-0022 → repeat 409 · Fleet shortcut 201 → repeat 409 · odometer guard 400 (ယခင်ရှိပြီးသား)။ Unit tests spending.test.ts 14 PASS (အသစ် ၅ ခု အပါ)၊ deploy gate 101/101၊ provenance `73e7faf`။ Cleanup: PC ၇ ခု delete 200၊ verify 0 ကျန် · **orphan fuel fills ၂ ခု (19993/29994, YGN-1234) က API မှ ဖျက်မရပါ** — post/ledger tx မရှိ၊ delete endpoint မရှိ (အတန်း ၁၈ မူလ orphan 553a76f2 နှင့်အတူ စုစုပေါင်း ၃ ခု)။ **Permission PASS:** EMPLOYEE-only user (`spendtest20261215`) → spending create **403 Forbidden**၊ pettycash.read/manage မရှိ။ **Cleanup:** maintenance delete 200 · petty cash ၄ ခု delete 200 (link ပါ PC-202612-0012 မှာ `paymentRemoved PY-202612-0001`) · invoice cancel+delete 200 · supplier/asset delete 200 · test user delete 200 · asset cost PETTY_CASH row ကို assets API မှ ဖျက်မရ (409) — asset ကိုယ်တိုင် ဖျက်ပြီးနောက် 404 · item ITM-0011 ကို hard-delete မရ (409) → deactivate (isActive=false, balance 3) · **orphan CarExpense fill 553a76f2 (15000/10L, YGN-1234) က API မှ ဖျက်မရသေးပါ** — post/ledger tx မရှိ၊ delete endpoint မရှိ။ Prod (:80) မထိပါ |
| 19 | Test | :8030 cleanup + Mobile Modal စစ်ဆေးခြင်း (§၇.7-8) | ပြီးပြီ | 2026-12-15 | Browser screenshot (desktop + 390×844) | Test PC row ၁ ခု (PC-202612-0010, general spend မှသာ — orphan မပါ) ဖျက်ပြီး။ Mobile/modal ကိုက်ညီ |
| 20 | Prod | Prod deploy (PASS ပြီးမှသာ) (§၇.9) | ပြီးပြီ | 2026-12-18 | Prod deployed `762b36e` (DB backup ams-prod_2026-12-18_073229.sql.gz, 106 tables) · night gate 101/101 PASS | :8030 tests PASS (အတန်း ၁၆–၁၉) · Prod deploy ပြီးစီး (2026-12-18) |
| 21 | Phase 2 | Unified list Option ရွေးချယ်ခြင်း (§၆ က) | ဆုံးဖြတ်ရန် လိုသည် | — | — | §၈ မေးခွန်း ၈ |
| 22 | Phase 2 | Backend per-part permission check (§၆ ခ) | ပြီးပြီ | 2026-12-16 | `86a9559` · `GATE_SUITES=spending,vehicle-fuel` → spending 21 passed, vehicle-fuel 10 passed · `tsc --noEmit` TSC_OK | `SpendingService.assertPartPermissions()` — PC row → `pettycash.manage` · stock issue/purchase → `inventory.manage` · fuel fill → `fleet.manage` သို့မဟုတ် `pettycash.manage` (Fleet Fuel shortcut နှင့် တူညီသော pair)။ Number မခွဲမီ စစ်သည်။ `SpendingModule` က `AuthModule` import။ Test အသစ် ၃ ခု `spending.test.ts` တွင် |
| 23 | Phase 2 | ကား Maintenance ပုံစံ ရွေးချယ်ခြင်း (§၆ ဂ) | ဆုံးဖြတ်ပြီး | 2026-12-16 | Docs-only | §၈ မေးခွန်း ၉ — အပေါ့စား `CarExpense REPAIR` (tripId null) ကို ရွေးသည်။ model အသစ် မလုပ်ပါ |
| 24 | Phase 1 Review | Fresh-eyes review + dead-code cleanup of `b6acc87` | ပြီးပြီ | 2026-12-16 | `9c89b3b` | PettyCash BillOption interfaces/bills state၊ Assets costForm/submitCost၊ Inventory orphan comment၊ Maintenance create branches (Edit-only + RecordForm type) ဖယ်ပြီး။ Spending တွင် preset single state (logFuel/logService flags + fuel/service checkboxes ဖယ်၊ purchase/issue sections ကို preset gate)၊ ready/missing dead branch ဖယ်၊ canStock alias ဖယ်။ Behaviour/payload မပြောင်း — build PASS, gate 101/101, provenance `9c89b3b`, :8030 browser စမ်းချက် PASS (List/modal/preset ပတ်လမ်း၊ Stock purchase နှင့် Vehicle fuel fill တို့ preset အပြောင်းအလဲ အလုပ်လုပ်)။ Prod မထိပါ |
| 25 | Test (Duplicate) | အတန်း ၁၈ ကျန် duplicate entry ကို backend guard + test ဖြင့် ဖြေရှင်းခြင်း | ပြီးပြီ | 2026-12-16 | `ec9bee9` + `73e7faf` | Backend tripwire: `SpendingService.create` နှင့် `FleetService.addVehicleFuelFill` တွင် တူညီသော spend/fuel ကို numbering မထုတ်ခင် **409** ဖြင့် ပယ်သည် (တကယ်ကွဲသော same-day spend ဆက်သွင်းနိုင်၊ confirmed repeat ဆို `allowDuplicate: true`)။ Unit: spending.test.ts 14 PASS (အသစ် ၅ — identical repeat 409၊ distinct same-day၊ allowDuplicate၊ fuel repeat၊ fleet shortcut repeat)။ Live :8030 PASS: spend 201 PC-202612-0019 → repeat 409 “already recorded as PC-202612-0019” → distinct 201 PC-202612-0020 → allowDuplicate 201 PC-202612-0021 · fuel 201 PC-202612-0022 → repeat 409 · fleet shortcut 201 → repeat 409 · odometer-less-than-last 400။ Bug တစ်ခု တွေ့ပြင်ပြီး (`73e7faf`): CarExpense query တွင် မရှိသော `date` field သုံးမိ၍ fuel 500 ဖြစ်ခဲ့သည် → `expenseDate` ပြင်။ Cleanup: PC ၇ ခု delete 200 (verify 0 ကျန်) · orphan fuel fills ၂ ခု (19993/29994) က API မှ ဖျက်မရ (delete endpoint မရှိ) — ဆက်ကျန်ရှိ။ Deploy gate 101/101၊ provenance `73e7faf`။ Prod မထိပါ |
| 26 | Phase 1 UI | Spend Entry + Fleet Fuel တွင် duplicate 409 → အတည်ပြု၍ `allowDuplicate` ပြန်ပို့သော UI လမ်းကြောင်း | ပြီးပြီ | 2026-12-16 | `d95bc8b` | `api.ts` `isDuplicateError()` (409 + “already recorded”) ဖြင့် ဖမ်းပြီး Spend Entry နှင့် Fleet Fuel shortcut (`VehicleFuelModal`) နှစ်ခုစလုံးတွင် `ConfirmDialog` ဖွင့်သည် — ပထမမှတ်တမ်းကို ဖော်ပြပြီး၊ form state မပျက်ပါ။ “Record again anyway” / “Add fill anyway” နှိပ်မှ ပယ်ခံရသော body ကို အတိအကျ `allowDuplicate: true` ဖြင့် ပြန်ပို့သည်; ဒုတိယ 409 ရလျှင် dialog ဆက်ဖွင့်ပြီး message အသစ်ကို ပြသည် (Spend တွင် invoice link two-call ကိုလည်း ချိတ်ထားသည်)။ Frontend တည်း၊ backend guard မပြောင်း။ :8030 browser စမ်းချက် PASS: Spend fuel ပထမ သွင်း 201 `PC-202612-0023` → တူညီသောတန်ဖိုး ဒုတိယကြိမ် 409 dialog → “Record again anyway” → 201 `PC-202612-0024` · Fleet Fuel shortcut တွင် တူညီ 19993/10L/342500 ကို ထပ်သွင်း 409 dialog → “Add fill anyway” → 201 `PC-202612-0025`။ Cleanup: PC ၃ ခု delete 200 (verify 0 ကျန်); CarExpense fills ၂ ခု (19993 ×2၊ odometer 342500) က delete endpoint မရှိသဖြင့် API မှ ဖျက်မရဘဲ orphan အဖြစ် ဆက်ကျန်ရှိ (PC deleted ဖြစ်သွားသောကြောင့် petty cash ကို နှစ်ဆမရေတွက်ပါ)။ Build PASS, deploy gate PASS, provenance `d95bc8b`။ Prod မထိပါ |
| 27 | Phase 1 Review | `d95bc8b` fresh-eyes review — မလိုသော parameter + နှစ်ထပ် resubmit logic ဖယ်၊ dialog စာသား ရှင်းလင်း | ပြီးပြီ | 2026-12-16 | `0a8d325` | Review တွေ့ရှိချက်: (၁) `submit(allowDuplicate)` parameter ကို ဘယ်နေရာကမှ `true` ဖြင့် မခေါ်ပါ — သေနေသော parameter ဖြစ်သည်; (၂) Spending တွင် success/invoice-link logic နှစ်ထပ်ရှိသည် — `resubmitDuplicate` က `submit` ၏ body ကို ကူးယူထားသည်; (၃) dialog က backend ၏ raw developer စာသား (`"allowDuplicate": true` ဖြင့် ပြန်ပို့ရန်) ကို တိုက်ရိုက်ပြသည်; (၄) VF `resubmitDuplicate` က busy state မရှိဘဲ `.catch` တွင် throw လုပ်သဖြင့် dialog ၏ error box ကို မရောက်ပါ။ ပြင်ဆင်ချက်: parameter ဖယ်; Spending `sendEntry(body)` တစ်ခုတည်းက ပထမပို့ + confirm ပို့ နှစ်ခုစလုံးကို ကိုင်တွယ်သည် (invoice link တစ်နေရာတည်း); VF `sendFill(body)` တစ်ခုတည်းက ပို့ပြီး repeat တွင် body သိမ်းသည် — dialog က error ကို ဖမ်းပြီး busy state ပြသည်; `duplicateDialogText()` က “This fuel fill is already on file: … Record it again only if this is a new, separate fuel fill.” ဟူသော ရိုးရှင်းစာသားကို ဖန်တီးသည်။ ခလုတ်: “Record it again” / “Add it again”။ Behaviour/payload မပြောင်း (build PASS, deploy gate PASS, provenance `0a8d325`)။ :8030 browser စမ်းချက် PASS: SpendEntry fuel repeat 409 dialog (စာသားအသစ်) → “Record it again” → 201 `PC-202612-0026` · Fleet Fuel repeat 409 dialog → “Add it again” → 201 `PC-202612-0027`။ Cleanup: PC ၂ ခု delete 200 (verify 0 ကျန်); CarExpense fills ၂ ခု orphan ဆက်ကျန် (delete endpoint မရှိ)။ Prod မထိပါ |
| 28 | Test (Duplicate) | ယေဘုယျ (non-fuel) spend duplicate ကို :8030 browser ဖြင့် စမ်းခြင်း | ပြီးပြီ | 2026-12-16 | `0a8d325` | General spend preset (ကား/ဓာတ်ဆီ မပါ) — description “Office supplies TEST-20261216”, payee “TEST Supplier”, amount 7777, date 2026-12-15။ ပထမသွင်း 201 `PC-202612-0028` → တူညီသောတန်ဖိုး ဒုတိယသွင်း 409 dialog — စာသားအသစ် “This spend is already on file: 7,777 on 2026-12-15 to TEST Supplier — \"Office supplies TEST-20261216\”. Record it again only if this is a new, separate spend.” → “Record it again” → 201 `PC-202612-0029`။ Cleanup: PC ၂ ခု delete 200 (verify 0 ကျန်)။ Code မပြောင်း — test evidence သာဖြစ်သည်။ Prod မထိပါ |
| 29 | Backend guard | Manual route duplicate guards (PettyCash/Maintenance/Assets/Inventory) + standalone fuel-fill removal | ပြီးပြီ | 2026-12-16 | `257f67c` + `0e2792d` | UI မှာ manual form များ ပိတ်ထားပြီးသော်လည်း API တိုက်ရိုက် ခေါ်လျှင် တူညီသော စရိတ်ကို နှစ်ဆရေနိုင်သော လမ်းကြောင်း ၄ ခု (Plan §၂ အန္တရာယ် ၁/၂/၃/၅) ကို ပိတ်သည် — `POST /petty-cash` EXPENSE (UTC တစ်ရက် တူညီသော ငွေ/payee/description/account — TOPUP နှင့် invoice-linked မထိ)၊ `POST /maintenance/records` ကုန်ကျစရိတ် ပါသော COMPLETED job (asset/ရက်စွဲ/type/parts+labor+other — cost 0 ၏ free visit မထိ)၊ `POST /assets/:id/costs` MANUAL cost (asset/ရက်စွဲ/kind/ငွေ/qty/account/supplier/description)၊ `POST /inventory/items/:id/issue-to-asset` (item/asset/qty/reference — ယနေ့) — အားလုံး တူညီထပ်မှုကို နံပါတ်မထုတ်ခင် 409 ဖြင့် ပယ်၊ တကယ်ကွဲ/အတည်ပြုရန် `allowDuplicate: true`။ Spending က တူညီ PC row များကို စစ်ပြီးသားဖြစ်သောကြောင့် cross-route (manual PC → Spend entry) လည်း 409 ဖြစ်သည်။ Orphan fuel fills: standalone fill (tripId null) ကို `DELETE /fleet/vehicles/:id/fuel-fills/:fillId` ဖြင့် audited removal (reason မဖြစ်မနေ လိုသည် — PettyCash delete pattern အတိုင်း) ရနိုင်သည်; trip expense ကို ပယ်သည် (404)၊ PC EXPENSE ကို မထိ (ငွေလမ်းကြောင်းက Petty Cash တွင်သာ ပြင်ရန်)။ VehicleFuelModal history တွင် Remove ခလုတ် (fleet/pettycash manager သာ) ထည့်သည်။ Unit tests: အသစ် ၆ ခု PASS (petty-cash ၂၊ maintenance ၁၊ assets ၁၊ inventory ၁၊ vehicle-fuel ၁ — mock များကို guard query နှင့် ကိုက်အောင် ပြင်ပြီး); Non-UUID fill id က Prisma 500 မဖြစ်ဘဲ 404 ပြန်စေရန် ပြင်ထားသည် (`0e2792d`)။ Live :8030 API PASS — manual PC 201 `PC-202612-0030` → repeat 409 → allowDuplicate 201 `PC-202612-0031` · Spend Entry cross-route 409 · maintenance 201 `MRC-2612-0002` → repeat 409 → allowDuplicate 201 `MRC-2612-0003` · asset cost 201 → repeat 409 → allowDuplicate 201 · inventory issue 201 → repeat 409 → allowDuplicate 201 (item ITM-0012) · မသိသော fill DELETE 404။ Browser PASS: Fleet Fuel modal မှ SPENDTEST orphan fill (15,000) ကို Remove → DELETE 200 + history မှ ပျောက်။ Cleanup: PC ၂ ခု delete 200 · MRC ၂ ခု delete 200 (AssetCost ပါအတူ) · manual cost ၂ ခု removeCost 200 · test asset နှစ်ခု delete 200 · item ITM-0012 deactivate · **orphan fuel fills အားလုံး ၉ ခု (Phase 1 + duplicate round + 0022–0027) ကို removal endpoint ဖြင့် ရှင်းပြီးပြီ — YGN-1234 fuel history 0 ခု** (အတန်း ၁၈/၂၅/၂၆/၂၇ တွင် ကျန်ရှိခဲ့သော orphan ပြဿနာ ဖြေရှင်းပြီးဖြစ်သည်)။ Deploy gate PASS (night gate အပြည့်အစုံ — `257f67c` image ဖြင့် full run green၊ provenance `0e2792d` ဖြင့် နောက်ဆုံး deploy)။ Prod deploy ဆုံးဖြတ်ချက် မချရသေးပါ (အတန်း ၂၀)။ Prod မထိပါ |
| 30 | Phase 1 Review | `257f67c` + `0e2792d` fresh-eyes review + :8030 live re-test | ပြီးပြီ | 2026-12-16 | `257f67c` + `0e2792d` (review) · test fix `5431bc6` | **Review (code read, not rerun-only):** guard placements မှန်သည် — PettyCash တွင် TOPUP/invoice-linked ကို ချန်ထားပြီး numbering မခင် 409; Maintenance တွင် cost 0 ကို skip ပြီး `syncCost` upsert (sourceType_sourceId) မထိပါ; Assets တွင် `sourceType=MANUAL` filter ကြောင့် system/invoice rows မတိုက်မိ; Inventory issue တွင် reference + createdAt (UTC ယနေ့) — Spending ကို တိုက်ရိုက် မခေါ်သောကြောင့် /spend flow မကျိုး။ Fuel removal: trip expense 404၊ reason မဖြစ်မနေလိုသည်၊ audit WARNING `VEHICLE_FUEL_DELETED`၊ PC row မထိ (ငွေကို Petty Cash တွင်သာ ပြင်ရန်)၊ permission `AnyPermission(FLEET_MANAGE, PETTYCASH_MANAGE)` + modal `canManage` ကိုက်ညီ။ **တွေ့ရှိချက် (gate blocker):** `0e2792d` ၏ UUID guard ကြောင့် vehicle-fuel unit test fail ဖြစ်ခဲ့သည် — mock က `fill-1` ပုံစံ ID ထုတ်ပေးပြီး guard က ပယ်လိုက်သောကြောင့်ဖြစ်သည် (9 passed, 1 failed, night-clock 03:00 တွင်ပါ)။ Prod code အမှားမဟုတ်ပါ — တကယ့် CarExpense id များမှာ `@db.Uuid` ဖြစ်သည်; test mock ကို `randomUUID()` ထုတ်စေရန် ပြင်ပြီး (`5431bc6`, backend/src မပြောင်း)။ Cross-route Spending↔manual တို့ မညီသောနေရာ (ဥပမာ Spend Entry stock issue reference သည် manual issue ၏ note reference နှင့် မတူသောကြောင့် guard မတိုက်မိခြင်း) ကို risk အဖြစ် မှတ်တမ်းတင်ထားသည် — manual UI forms ပိတ်ထားသောကြောင့် လက်ရှိ production risk နိမ့်သည်။ **Unit (image `0e2792d`, mounted src/test, 03:00 Yangon):** narrowed ၆ suites PASS — petty-cash 9 · maintenance 10 · assets 38 · inventory-asset-issue 7 · vehicle-fuel 10 · spending 14; full gate `run-all` 101/101 PASS။ **Live :8030 re-test PASS (deployed image provenance `0e2792d`):** manual PC 201 `PC-202612-0032` → repeat 409 → allowDuplicate 201 `PC-202612-0033` · Spend Entry cross-route 409 (PC-202612-0033 နှင့် တိုက်မိ) · maintenance 201 `MRC-2612-0004` → repeat 409 → allowDuplicate 201 `MRC-2612-0005` · asset cost 201 → repeat 409 → allowDuplicate 201 · inventory issue (ITM-0013, restock-priced item) 201 → repeat 409 → allowDuplicate 201 · non-UUID fill DELETE 404။ Cleanup အားလုံး 200 (PC ၂၊ MRC ၂၊ cost ၂၊ asset ၂၊ item deactivate)။ Prod deploy ဆုံးဖြတ်ချက် မချရသေးပါ (အတန်း ၂၀)။ Prod မထိပါ |
| 31 | Cross-route stock-issue duplicate guard + Maintenance edit duplicate guard | ပြီးပြီ | 2026-12-15 | `7852e7f` | **Fix (code `7852e7f`):** Spend Entry `assertNotDuplicate` တွင် stockLines check ထည့်ပြီး item+asset+quantity+UTC today ဖြင့်သာ တိုက်သည် (ledger reference မသုံးပါ — Spend reference သည် `Spend entry PC-… — AST-…`၊ manual issue reference သည် operator note ဖြစ်၍ မတူပါ); Inventory `issueToAsset` guard မှ reference equality ဖယ်ထုတ်ပြီး item+asset+quantity+today ဖြင့်သာ တိုက်သည်; Maintenance `update` တွင် edit-to-duplicate guard ထည့်သည် (self exclusion + effective merged values + total 0 skip + `allowDuplicate` DTO) — syncCost က (sourceType,sourceId) upsert ဖြင့် self cost row တစ်ခုတည်းကို ပြန်ရေးသောကြောင့် နှစ်ဆမရေသော်လည်း တူညီသော job နှစ်ခုဖြစ်သွားခြင်းကို တားသည်။ **Unit (03:00 Yangon):** spending 16 · inventory-asset-issue 8 · maintenance 11 PASS; full gate 101/101 PASS။ **Live :8030 PASS (provenance `7852e7f`):** A cross-route manual→Spend 409→allowDuplicate 201 · B manual repeat different note 409→201 · C Spend→manual 409→201 · D maintenance edit-to-duplicate 409→allowDuplicate 200 + no-op edit 200။ Cleanup: maint deleted, item ITM-0014 deactivated (stock tx history ရှိ၍ hard-delete မရ), PC rows 0 ကျန်။ Prod မထိပါ |
| 32 | Combined stock+money Spend Entry — money duplicate guard must run after stock guard | ပြီးပြီ | 2026-12-15 | `9e520b2` | **Audit finding:** `assertNotDuplicate` ၏ stock branch တွင် early `return` ရှိပြီး combined entry (stockLines + petty-cash money) ၏ money duplicate check ကို ကျော်သွားနိုင်သည်။ အလားတူ fuel branch သည်လည်း return ရှိသော်လည်း fuel+stock ကို create() တွင် ခွင့်မပြုပါ။ **Fix (`9e520b2`):** stock early return ဖယ်ထုတ်၍ money check ကို fall-through စေသည် (money မရှိလျှင် money check ကိုယ်တိုင်က skip လုပ်ပါသေးသည်); fuel behavior မပြောင်းပါ။ မှတ်ချက်: create() သည် amount>0 + stockLines ကို "already paid for when bought" ဖြင့် 400 ငြင်းပယ်သောကြောင့် combined entry မှာ ယနေ့ guard သို့ မရောက်ပါ — guard structure ကို မှန်အောင် ပြင်ထားခြင်းမျှသာဖြစ်ပြီး ထိုစည်းမျဉ်း ပြောင်းလျှင် guard နှစ်ခုလုံး run ပါမည်။ **Unit (03:00 Yangon):** spending 17 (combined test အသစ်) · inventory-asset-issue 8 · maintenance 11 · assets 38 · petty-cash 9 · vehicle-fuel 10 PASS; full gate 101/101 PASS။ **Live :8030 PASS (provenance `9e520b2`):** A money 201→409 · B stock 201→409 · C combined (new stock + dup money) 400 refused, nothing written · D combined (dup stock + new money) 400 refused, nothing written · E distinct stock 201။ Cleanup: PC-202612-0034 deleted (200), test item deactivated။ Prod မထိပါ |
| 33 | Manual issue-to-asset + Maintenance edit UI confirm path (409 → allowDuplicate) | ပြီးပြီ | 2026-12-16 | `c054052` + `5508847` | **Fix (frontend):** Inventory Issue ခလုတ်သည် Spend Entry သို့ လမ်းညွှန်ရုံသာဖြစ်ခဲ့ရာမှ modal (asset picker + qty + note) ဖွင့်ပြီး `POST /inventory/items/:id/issue-to-asset` ကို ပို့ပေးသည်; 409 duplicate ရပါက exact body ကို သိမ်းပြီး ConfirmDialog မှ `allowDuplicate:true` ဖြင့် ပြန်ပို့သည်။ Maintenance edit (`PATCH /maintenance/records/:id`) တွင်လည်း တူညီသော confirm လမ်းကြောင်း ထည့်သည် (`Save it anyway`)။ `isDuplicateError` သည် maintenance edit စာသား (`would make the job identical`) ကိုလည်း မှတ်မိပြီး `duplicateDialogText` သည် stock issue / maintenance edit စာသားများကို ရိုးရှင်းစွာ ပြန်ရေးပေးသည် — server retry instruction (`submit again with allowDuplicate`) ကို ဖယ်ထုတ်ထားသည် (`5508847`)။ **Unit/full gate:** 101/101 PASS (03:00 Yangon, backend မပြောင်းပါ)။ **Live API (:8030, `mg_live_ui33.py`):** A manual issue 201 → repeat 409 → confirm resend 201 · C cancel path repeat 409 · B maintenance edit-to-duplicate 409 → confirm resend 200 — အားလုံး PASS (9/9)။ **Browser :8030 UI စစ်ဆေးမှု PASS:** Table view → MGTEST33 toner (ITM-0016) Issue → modal ဖွင့်ပြီး AST-2612-0005 ရွေး + note ရိုက်ပြီး Issue stock → "This stock issue is already on file" ConfirmDialog ပေါ်လာသည် (Cancel နှိပ်ပြီး ပိတ်သည် — stock မလှုပ်ပါ)။ Cleanup: maint records deleted, item ITM-0016 deactivated။ Prod မထိပါ |
| 34 | Browser click test — Maintenance edit 409 confirm path on :8030 | ပြီးပြီ | 2026-12-16 | (code မပြောင်း — `5508847` build) | **Browser :8030 PASS (actual clicks):** MGTEST34 records 2 ခုဖန်တီး (MRC-2612-0010 job1 · MRC-2612-0011 job2) → Maintenance page → job2 Edit modal → problem/workDone/costs/date ကို job1 နှင့် တူအောင် ပြောင်းပြီး Save → network `PATCH /maintenance/records/{job2} → 409` + "This edit matches another service" dialog ပေါ် → **'Save it anyway' click → network `PATCH → 200`** + "Service record updated" toast + list refresh။ Cleanup: records 2 ခု deleted, MGTEST34 maintenance rows 0 ကျန်။ Prod မထိပါ |
| 35 | Code review of `c054052` + `5508847` (confirm paths) | ပြီးပြီ | 2026-12-16 | `ffcf08b` | **Review findings → fixes:** (1) `duplicateDialogText` သည် maintenance service record duplicate (`same service already recorded as MRC-…`) ကို "spend" ဟု မှားခေါ်သည် — service branch ထည့်ပြီး "This service record is already on file…" ဟု ပြင်သည်။ (2) `.replace(...) ?? ''` သည် မလိုသော dead code — ဖယ်သည်။ (3) Maintenance edit တွင် `resubmitRecordDuplicate` က `saveRecord` ၏ success block (PATCH + toast + load + close) ကို ထပ်ရေးထားသည် — Spending/Inventory ပုံစံအတိုင်း `sendRecord(body)` တစ်ခုတည်းသုံးအောင် ပြောင်းသည်။ (4) Dialog title နှင့် description စာသား ထပ်ခြင်း ("This stock issue is already on file" နှစ်ကြိမ်) သည် Spending/Fuel ၏ မူရင်းပုံစံနှင့် တူသောကြောင့် မပြောင်းပါ။ **Re-test on :8030 (build `ffcf08b`, browser clicks):** Maintenance edit-to-duplicate → PATCH 409 → dialog "This edit would make the job the same as MRC-2612-0012: 50,000 on 2026-12-15 for this asset…" → Save it anyway → PATCH 200 → toast + list refresh PASS။ Inventory stock issue repeat (same UTC day) → POST 409 → dialog "This stock issue is already on file: 1 x ITM-0016 to this asset today. Issue it again only if these units were truly handed over a second time today." (retry instruction မပါ) → Cancel PASS။ Cleanup: MGTEST34 maint 2 ခု deleted (0 ကျန်); UTC ရက်လွန်ပြီးနောက် ပထမ issue (201) တစ်ခု ITM-0016 (test item, deactivated) အပေါ် ရေးမိသည် — Testing DB သာ။ Prod မထိပါ |
| 36 | Restore ITM-0016 balance + Spend Entry service duplicate dialog browser check | ပြီးပြီ | 2026-12-16 | (code မပြောင်း — `ffcf08b` build) | **Restore (Testing DB only):** ITM-0016 balance 17 → 18 — `POST /inventory/restock` +1 (reference "Correction: undo accidental MGTEST34 issue (review)") က `INVENTORY_RESTOCK` INFO audit + PURCHASE ledger row ရေးသည်; မတော်တဆ issue က ဖန်တီးခဲ့သော `asset_costs` CONSUMABLE 15,000 row ကို ဖျက်၍ `ASSET_COST_REVERSED` WARNING audit row ထည့်သည်။ **Browser :8030 (`ffcf08b`) Spend Entry service duplicate PASS:** Machine service preset · asset AST-2612-0005 · "MGTEST35 service check" · payee "MGTEST35 vendor" · 1,200 → first `POST /spending/entries` 201 (PC-202612-0035 + MRC-2612-0014) · repeat identical → `POST 409` + dialog "This spend is already on file: 1,200 on 2026-12-16 to MGTEST35 vendor — \"MGTEST35 service check\". Record it again only if this is a new, separate spend." (server retry instruction မပါ) → Cancel။ မှတ်ချက် — Spend Entry service duplicate သည် spend money guard စာသားကို ပြသည်; "This service record is already on file…" branch သည် `POST /maintenance/records` 409 အတွက်သာဖြစ်ပြီး လက်ရှိ UI မှ ထို endpoint ကို တိုက်ရိုက်မခေါ်ပါ။ **Cleanup:** PC-202612-0035 deleted (WARNING audit) · MRC-2612-0014 deleted · MGTEST35 asset_costs row ဖျက် + audit · MGTEST35 rows 0 · ITM-0016 balance 18။ ယခင် MGTEST31–33 စမ်းမှုများမှ asset_costs ၁၀ ခု AST-2612-0005 ပေါ် ကျန်နေသည် (မဖျက်ပါ)။ Prod မထိပါ |
| 37 | Browser check — Spend Entry service cost duplicate dialog wording (MGTEST37) | ပြီးပြီ (ရလဒ် — service-record စာသား မပေါ်) | 2026-12-16 | (code မပြောင်း — `ffcf08b` build) | **Browser :8030 PASS (actual clicks):** Machine service preset · AST-2612-0005 · "MGTEST37 service cost check" · "MGTEST37 vendor" · 1,500 · problem/workDone → first `POST /spending/entries` 201 · repeat identical → `POST 409` → dialog title+text "This spend is already on file: 1,500 on 2026-12-16 to MGTEST37 vendor — \"MGTEST37 service cost check\". Record it again only if this is a new, separate spend." **ရလဒ် —** "This service record is already on file…" စာသား မပေါ်ပါ။ စစ်ကြည့်သည့် server message က "This looks like the same spend already recorded as PC-202612-0036…" (spend money guard) ဖြစ်သည်; Spend Entry သည် maintenance create guard (`same service already recorded`) ကို မခေါ်သဖြင့် service-record branch သည် :8030 UI တွင် ဤလမ်းကြောင်းမှ မပေါ်ပါ။ **Cleanup:** PC-202612-0036 deleted (WARNING audit) · MRC-2612-0015 deleted · asset_costs SERVICE 1,500 row ဖျက် + `ASSET_COST_REVERSED` WARNING audit · MGTEST37 rows 0 · ITM-0016 balance 18။ Prod မထိပါ |
| 38 | Fresh-eyes review of `ffcf08b` (api.ts service branch + Maintenance sendRecord) | ပြီးပြီ | 2026-12-16 | `037c24c` | **Findings → fixes (commit `037c24c`):** (1) `api.ts` ၏ `/same service/i` branch သည် unreachable — Spend Entry service duplicate သည် spend-guard message ဖြင့်လာသည် (row 37 browser စစ်ပြီး); UI တွင် `POST /maintenance/records` ကို ခေါ်သည့်နေရာ မရှိသဖြင့် service-record 409 message သည် `isDuplicateError`/`duplicateDialogText` သို့ မရောက်ပါ — dead branch ကို ဖယ်သည်။ (2) `Maintenance.tsx` `resubmitRecordDuplicate` ရှိ `if (!recordForm || !recordDupBody)` မှ `!recordForm` သည် မလိုအပ် (dialog သည် `recordForm` ရှိမှသာ render ဖြစ်ပြီး နှစ်ခုလုံး အတူ ရှင်းသည်) — Inventory ပုံစံအတိုင်း `if (!recordDupBody) return;` သို့ ချုံ့သည်။ `sendRecord` refactor တွင် PATCH + toast + load + close အားလုံး တစ်ခုတည်းတွင်ရှိပြီး save/resend ကြား ထပ်နေမှု မရှိတော့ပါ။ **Re-test :8030 (build `037c24c`, browser clicks):** MGTEST38 records 2 ခု (MRC-2612-0016/0017) → job2 ကို job1 နှင့်တူအောင် edit → Save → `PATCH 409` → dialog "This edit would make the job the same as MRC-2612-0016: 50,000 on 2026-12-15 for this asset. Save it again only if this is a genuinely separate job." → Save it anyway → `PATCH 200` → "Service record updated" toast + list refresh PASS။ **Cleanup:** records ၂ ခု deleted (200), MGTEST38 rows 0။ Prod မထိပါ |
| 39 | Service cost duplicate dialog — hook backend spending guard to frontend dialog | ပြီးပြီ | 2026-12-16 | `841c7d5` + `052fde2` | **Backend (`841c7d5`):** `SpendingService.assertNotDuplicate` က `service: !!data.maintenance` ကို လက်ခံ; money guard ရဲ့ message သည် service log ပါသော entry ဖြစ်လျှင် "This looks like the same service already recorded as PC-…: … If it is a genuinely separate job, submit again with \"allowDuplicate\": true." ဟု ပြန်သည် (service မပါလျှင် မူလ spend message အတိုင်း)။ Detection မပြောင်း — တူညီသော date/amount/payee/description/account/paidFrom PETTY_CASH ကိုသာ တိုက်သည်။ **Frontend:** `api.ts` `duplicateDialogText` တွင် `/same service/i` branch ပြန်ထည့် ("This service record is already on file: … Record it again only if this is a new, separate job."); `Spending.tsx` ConfirmDialog title ကို service message ဖြစ်လျှင် "This service record is already on file" ဟု ပြောင်း (`052fde2`)။ **Test:** `backend/test/spending.test.ts` +1 test (service wording · 409 · PC 1 + MRC 1 · allowDuplicate ဖြင့် ဒုတိယ service record) → narrowed gate `GATE_SUITES=spending` **18 passed, 0 failed** (image `841c7d5`)။ **Browser :8030 (build `052fde2`):** Machine service preset · AST-2612-0005 · "MGTEST39 service label" · "MGTEST39 vendor" · 1,700 · problem/workDone → first `POST /spending/entries` 201 · repeat identical → `POST 409` → dialog title+text "This service record is already on file: 1,700 on 2026-12-16 to MGTEST39 vendor — \"MGTEST39 service label\". Record it again only if this is a new, separate job." ("This spend is already on file" မပါ) → Cancel။ **Cleanup:** 409 က nothing မရေးကြောင်း စစ်ပြီး (PC 1 · MRC 1 · COST 1) — PC/MRC deleted (WARNING audit) · asset_costs SERVICE row ဖျက် + `ASSET_COST_REVERSED` WARNING audit · MGTEST39 rows 0 · ITM-0016 balance 18။ Prod မထိပါ |
| 40 | Cleanup leftover MGTEST31–33 asset_costs on AST-2612-0005 (Testing DB) | ပြီးပြီ | 2026-12-16 | (data cleanup — code မပြောင်း) | **Before:** AST-2612-0005 ပေါ်တွင် `asset_costs` ၁၀ ခု ကျန် — MGTEST31 CONSUMABLE STOCK_ISSUE ၅ (ITM-0014, 15,000×3 + 30,000×2) · MGTEST32 ၃ (OTHER PETTY_CASH 50,000 + CONSUMABLE STOCK_ISSUE ITM-0015 15,000 + 60,000) · MGTEST33 CONSUMABLE STOCK_ISSUE ၂ (ITM-0016, 15,000×2)။ **Done (Testing DB `ams-test-db-1` only, one transaction):** rows ၁၀ ခု delete; တစ်ခုချင်းစီအတွက် `ASSET_COST_REVERSED` WARNING audit row ၁၀ ခု (oldValue = row snapshot, newValue = reason + batch `MGTEST31-33` + assetCode) ထည့်။ **Verify:** `MGTEST_LEFT 0` · `ASSET_TOTAL 0` · `AUDIT_INSERTED 10` · `COST_IDS_STILL 0`။ ITM-0016 balance 18 မပြောင်း။ Prod မထိပါ |
| 41 | Test | Full night gate on last code `841c7d5` + `052fde2` (Testing :8030) | ပြီးပြီ | 2026-12-16 | image `ams-test-backend:latest` BUILD_COMMIT `052fde2` · log server `/tmp/gate-full-052fde2.log` | `GATE_ALLOW_STALE=1 bash scripts/server/night-gate.sh ams-test-backend:latest 052fde2 :8030` — `GATE_SUITES` မပါဘဲ full run (hour 03:00 Yangon, gate Postgres REQUIRED=1) → **run-all 101 / 101 suites passed**, exit 0; `announcement-mine-db` own tally `5 passed, 0 failed` found in gate log; gate postgres/network cleanup ပြီး။ `git diff 052fde2..HEAD -- backend/src backend/test frontend/src scripts` မရှိ (HEAD `dbdc31e` docs-only) — gate စမ်းသော source = 052fde2 code။ :8030 running backend BUILD_COMMIT `052fde2`; health `status ok · env testing · db up`။ Prod (:80) မထိပါ — `ams-backend-1`/`ams-frontend-1` uptime မပြောင်း |
| 42 | Deploy | Prod (:80) deploy — `841c7d5` + `052fde2` (HEAD `a26ddf5`) | ပြီးပြီ | 2026-12-16 | backups `ams-prod_2026-12-16_022948.sql.gz` (97 tables, 788K) · log server `/tmp/deploy-prod-a26ddf5.log` | **Backup:** `bash scripts/server/backup-db.sh` → OK 2026-12-16 02:29 UTC (retention 1 old dump deleted)။ **Push:** `36a5944..a26ddf5 main -> main`။ **Deploy:** `bash scripts/server/deploy-prod.sh` → build `ams-backend`/`ams-frontend` (BUILD_COMMIT a26ddf5) · night gate on prod image **101 / 101 suites passed** at 03:00 Yangon (proof: announcement-mine-db 5 passed) · `ams-backend-1`/`ams-frontend-1` recreated, db healthy · uploads guard OK (mounted) · health `production · db up · uploads ok` · provenance checkout `a26ddf5` = backend `a26ddf5` = frontend `a26ddf5` · SSE auth smoke PASS · :80 HTTP 200။ Prod data backup ပြီးမှ ထိသည်။ :80 login/browser စစ်ဆေးမှုကို user က လုပ်ရန် ကျန် |
| 43 | Test | Prod (:80) login — Spend Entry service duplicate dialog check | ပြီးပြီ | 2026-12-16 | build `a26ddf5` · browser session (user logged in) · log server `/tmp/prod_cleanup_test.py` | **UI check:** `/spend` ဖွင့်၍ “+ Add Spend Entry” → preset ၅ မျိုး (General spend, Vehicle fuel fill, Machine service, Stock purchase, Stock issue)၊ Machine service တွင် Service type / Problem / Work done / Next service due ကွက်များ၊ asset ၃ ခု၊ account ၁၄ ခု။ **Duplicate test (user-approved test entry):** asset `AST-PRI-2610-0001`၊ 1,000 MMK၊ payee `PRODTEST vendor`၊ description `PRODTEST-20261216 service check`၊ account ACC-RM-001 → 201: `PC-202612-0001`, `MRC-2612-0001`, AssetCost SERVICE 1,000 (0/0 MRC cost)။ တူညီသော entry ထပ်သွင်း → 409 dialog: **title “This service record is already on file”**၊ message “This service record is already on file: 1,000 on 2026-12-16 to PRODTEST vendor — “PRODTEST-20261216 service check”. Record it again only if this is a new, separate job.” (Cancel / Record it again)။ Cancel နှိပ်ပြီး ထပ်မသွင်း။ **Cleanup (one transaction, `ams-db-1`):** PC/MRC/AssetCost rows ၃ ခု ဖျက် + audit row ၃ ခု (`ASSET_COST_REVERSED` WARNING, `MAINTENANCE_RECORD_DELETED`, `PETTY_CASH_DELETED`, batch `PRODTEST-20261216`) + `document_sequences` PC-202612/MRC-202612 (counter 1) ဖျက် → **Verify:** `PC_LEFT 0` · `MRC_LEFT 0` · `AC_LEFT 0` · `SEQ MRC-202611=1` (မူလအတိုင်း) · `AUDIT 3`။ `SPEND_ENTRY_CREATED` audit row ကို append-only အတိုင်း ချန်ထား။ Prod list refresh ပြီး “No spend entries in this range” ပြန် |
| 44 | ဆုံးဖြတ်ချက် | §၈ မေးခွန်း ၇, ၈, ၉ ဆုံးဖြတ်ချက် မှတ်တမ်းတင်ခြင်း | ပြီးပြီ (Plan) | 2026-12-16 | Docs-only | မေးခွန်း ၇ → **B** (parts/labor မခွဲ၊ လက်ရှိအတိုင်း) · မေးခွန်း ၈ → **Option B** (tabbed lists, schema မပြောင်း) · မေးခွန်း ၉ → **အပေါ့စား `CarExpense REPAIR`** (tripId null)။ §၆ နှင့် §၈ တွင် မှတ်တမ်းတင် |
| 45 | Phase 2 | အတန်း ၂၂ — Backend per-part permission check | ပြီးပြီ | 2026-12-18 | `86a9559`+deploy `c72a706` · spending 21 passed · vehicle-fuel 10 passed · TSC_OK · night gate 101/101 | `assertPartPermissions()` ကို `SpendingService.create()` တွင် costKind စစ်ပြီးနောက်၊ number မခွဲမီ၊ duplicate guard မတိုင်မီ ခေါ်သည် — PC row (`paidFrom='PETTY_CASH' && money>0`) → `pettycash.manage` · stock (`stockLines` သို့မဟုတ် `purchaseLines`) → `inventory.manage` · fuel → `fleet.manage` သို့မဟုတ် `pettycash.manage`။ မရှိလျှင် 403 Forbidden နှင့် ဘာမှ မရေးပါ။ Test အသစ် ၃ ခု — PC right, stock right, fuel right (assets.manage သီးသန့် ပယ်ခံရ၊ OTHER money နှင့် fleet.manage fuel ဖြတ်နိုင်)။ `vehicle-fuel.test.ts` က SpendingService ကို permissions stub ဖြင့် ခေါ်ရန် ပြင်ထား။ :8030 deploy ပြီး (night gate 101/101 PASS, provenance c72a706, SSE PASS)။ Prod မတင်ရသေး |
| 46 | Review | `duplicateDialogText` `/same service/i` branch fresh-eyes ပြန်စစ် | ပြန်စစ်ပြီး — မဖယ်ပါ | 2026-12-16 | Code-only (build မလုပ်) · HEAD `86a9559` | Backend `assertNotDuplicate` money branch (`service: !!data.maintenance`) → `This looks like the same service already recorded as PC-…` → `head` တွင် `/same service/i` ကိုက် → service message + title။ Row 39 (Testing `052fde2`) နှင့် row 43 (Prod `a26ddf5`) browser-verified။ ဖယ်လျှင် generic `spend` wording/title ပြန်ဖြစ်မည် (row 37/39 အမှားပြန်)။ **ထို့ကြောင့် ထားရမည်။** `detail` မရှိသော service fallback သည် backend က ငွေပမာဏ အမြဲထည့်သဖြင့် လက်တွေ့မရောက် — မလိုအပ်သော်လည်း မဖယ်ပါ |
| 47 | Phase 2 | Tabbed lists (Option B) — backend global fuel fills API + Spending page tabs | စတင်ပြီး (build PASS) | 2026-12-18 | NO_PULL deploy `c72a706` · night gate 101/101 PASS · frontend tsc build PASS | `GET /fleet/fuel-fills` (AnyPermission fleet.read/pettycash.read) → `FleetService.listAllFuelFills()` (km/L per vehicle)။ Spending.tsx တွင် tabs: Petty Cash / Fuel fills / Service logs / Stock spending; fuel/service/stock tables + loaders။ Car repair (CarExpense REPAIR) နှင့် header table (Option A) မလုပ်ရသေး။ Prod deployed `762b36e` (2026-12-18)။ Repair rows ကို Vehicle repairs tab တွင် ပြခြင်း ကျန်နေသေး (row 51 တွင် ပြီးစီး) |
| 48 | Phase 2 | Stock spending tab — raw JSON dump → proper tables | ပြီးပြီ | 2026-12-18 | `00e7ed9` · NO_PULL deploy `3510521` → `3510521` (containers recreated) · night gate 101/101 PASS · SSE PASS | `Spending.tsx` Stock tab ကို `<pre>` JSON dump မှ items table (CODE/ITEM/UNIT/QTY/COST/AVG per unit + total row) နှင့် by-supplier table ဖြင့် အစားထိုး။ :8030 browser test: tabs အားလုံး (Petty Cash/Fuel fills/Service logs/Stock spending) နှိပ်ပြီး data ပေါ် (Fuel fills 0, Service logs N, Stock spending empty period → "No purchases in this period")။ Console: login မဝင်မီ 401 5 ခု (auth/me, notifications, settings, pricing, announcements, requests) သည် expected pre-auth ဖြစ်ပြီး login ပြီးနောက် JS error မရှိ; API calls အားလုံး 200။ Prod မတင်ရသေး |

| 49 | Phase 2 | ကား Repair ကို Spend Entry တွင် ထည့်ခြင်း (CarExpense REPAIR, tripId null) | ပြီးပြီ | 2026-12-18 | (local NO_PULL deploy, commit 7480faf, night gate 101/101 PASS) · backend tsc build PASS · frontend build PASS · :8030 browser test PASS (POST /spending/entries 201, PC-202612-0038, CarExpense REPAIR 5,000 MMK odometer 50,000 km; cleanup ပြီး) | `SpendingService.create()` တွင် `repair?: { vehicleId, odometerKm? }` field ထည့် — `fuel` နှင့် တစ်ပြိုင်တည်း မလုပ်ရ (400)။ `vehicleExpense` အဖြစ် normalize ပြီး CarExpense type REPAIR ဖြင့် tripId null ရေးသည်; odometer ရှိလျှင် mileage ပြန် update။ Permission ကို fuel နှင့် တူ (`fleet.manage` သို့မဟုတ် `pettycash.manage`)။ Duplicate guard က type REPAIR ဖြင့် စစ်သည်။ Frontend: `PresetId` တွင် 'repair' ထည့်၊ "Vehicle repair" preset, litres field မပြ (repair မှာ မလို)၊ result "Vehicle repair" ပြ။ Schema/migration မလုပ် (§၈ Q9 အပေါ့စား)။ Prod deployed `762b36e` (2026-12-18)။ Repair rows ကို Vehicle repairs tab တွင် ပြခြင်း ကျန်နေသေး (row 51 တွင် ပြီးစီး) |

| 50 | Phase 2 | Per-part permission check ပြီးစီး + rename ပြီးစီး (controller gate + fleet.manage, repair coverage, fuelVehicle->vehicle, fuelFill->vehicleExpense) | ပြီးပြီ | 2026-12-18 | 4d165d4 · night gate 101/101 PASS (spending 22, vehicle-fuel 10) · :8030 deploy PASS · result banner Vehicle repair ပြ | Controller gate ကို AnyPermission(pettycash.manage, assets.manage, fleet.manage) သို့ တိုးခဲ့။ Frontend canWrite ကို fleet.manage ပါ ထည့်ခဲ့။ Backend assertPartPermissions parts.fuel -> vehicle ပြောင်း (repair ကိုပါ လွှမ်း)။ Service fuelVehicle -> vehicle, result field fuelFill -> vehicleExpense (frontend SpendResult နှင့် ကိုက်)။ Repair permission test အသစ် ထည့်ခဲ့။ vehicle-fuel test assertion ကို generalized message သို့ ပြင်ခဲ့။ Prod မတင်ရသေး |
| 51 | Phase 2 | Spend Entry Vehicle repairs tab ထည့်ခြင်း (repair rows ပြ) | ပြီးပြီ | 2026-12-18 | 171fd5a · night gate PASS · :8030 deploy PASS · provenance 171fd5a · Vehicle repairs tab ပြ (VEHICLE/DATE/AMOUNT/ODOMETER/DESCRIPTION) | Backend listAllVehicleRepairs() + GET /fleet/vehicle-repairs (type REPAIR, tripId null), AnyPermission(fleet.read, pettycash.read). Frontend listTab တွင် repair ထည့်၊ tab button Vehicle repairs (Fuel fills နှင့် Service logs ကြား)၊ empty state No vehicle repairs. Fuel fills tab သည် FUEL သက်သက် ဆက်ပြ (repair ကို သီးသန့် tab တွင် ပြ) |
| 52 | Phase 2 | Standalone CarExpense (fuel + repair) audited delete endpoint + UI | ပြီးပြီ | 2026-12-18 | NO_PULL deploy (night gate PASS) · provenance f1d3224 | Backend FleetService.deleteStandaloneCarExpense() + removeVehicleRepair()/removeVehicleExpense()/aliases + DELETE /fleet/vehicle-expenses/:id and /fleet/vehicles/:id/vehicle-repairs/:repairId (reason required, audit VEHICLE_FUEL_DELETED/VEHICLE_REPAIR_DELETED, WARNING). Frontend Delete button in Fuel fills & Vehicle repairs tabs via ConfirmDialog (reason required). Prod မတင်ရသေး |

**အခြေအနေ အဓိပ္ပာယ်များ**

- **ပြီးပြီ** — အလုပ်ပြီးမြောက်ပြီး အထောက်အထား (commit/test) ရှိသည်။
- **ပြီးပြီ (Plan)** — Plan ရေးသားခြင်း ပြီးမြောက်သည်; Implementation မဟုတ်ပါ။
- **လုပ်နေဆဲ** — စတင်ပြီးပြီး မပြီးသေးပါ။ မှတ်ချက်တွင် blocker ကို ရေးပါ။
- **မစတင်ရသေးပါ** — အလုပ်ကို မစတင်ရသေးပါ။
- **ဆုံးဖြတ်ရန် လိုသည်** — §၈ တွင် ဆုံးဖြတ်ချက်မချရသေးပါ။
