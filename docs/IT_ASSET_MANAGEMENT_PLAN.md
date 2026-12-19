# IT Asset Management Plan — Asset Register (Specs, Categories, Codes, Desktop Set, Process)

- မူရင်းရေးသားသည့်နေ့: 2026-12-17
- Review 1 (Expert review): 2026-12-17
- Review 2 (Plan + လက်ရှိ System + Prod data — code နှင့် တိုက်စစ်): 2026-12-17
- စာမျက်နှာ: `/asset-register` (`frontend/src/pages/Assets.tsx`, `frontend/src/components/AssetSetupTab.tsx`)
- Backend: `backend/src/assets/assets.service.ts`, `backend/src/assets/assets.controller.ts`, `backend/prisma/schema.prisma`
- Production build (check စဉ်): `f6dbd86` — attachment preview zoom + header polish deploy; Server HEAD: `f6dbd86`
- ဤဖိုင်မှာ `docs/IT_ASSET_MANAGEMENT_PLAN.md`
- အခြေအနေ: Assets Plan phases 1–5 + follow-ups + asset extras + P9 + review filter/attachment preview + preview wheel zoom/header polish deployed on Production :80 at build `f6dbd86` (152 migrations, newest `20261218160000_asset_ram_fields`); `IT Equipment` category decision (D10) — keep (Option C, 2026-12-19); optional P6/P10 not implemented.
- Progress record စည်းမျဉ်း: အလုပ်တစ်ခု ပြီးတိုင်း §၁၆ Progress record ဇယားတွင် မှတ်တမ်းတင်ရန်

---

## ၀။ ရည်ရွယ်ချက်

GLG ရဲ့ IT Assets ကို `/asset-register` မှာ စနစ်တကျ မှတ်တမ်းတင်ရန်။

လိုချင်သည့်အချက်များ —

1. IT Asset တစ်ခုချင်းစီအတွက် **Specification** ထည့်နိုင်ရမည် — CPU, RAM, HDD/SSD, GPU စသည်။
2. **Category** ခွဲနိုင်ရမည် — Desktop, Laptop, Server, Switch, NAS စသည်။
3. **Asset Code** ကို အမျိုးအစားအလိုက် ခွဲနိုင်ရမည် — Desktop, Laptop, Server, Switch, NAS စသည်။
4. **Desktop Set** = System box + Monitor + Keyboard + Mouse ကို စုံလင်စွာ မှတ်တမ်းတင်နိုင်ရမည်။
5. **Monitor / Keyboard / Mouse ကို တစ်ခုချင်း သီးခြား track** လုပ်နိုင်ရမည် (serial, ဝယ်ဈေး, လက်ခံသူ, လဲလှယ်မှတ်တမ်း)။
6. **Process track** — ဝယ်ယူ/လက်ခံ/မှတ်ပုံတင်/ပေးအပ်/လွှဲပြောင်း/ပြင်ဆင်/သိုလှောင်း/ဖျက်သိမ်း စသည့် လုပ်ငန်းစဉ်ကို ခြေရာခံနိုင်ရမည်။

---

## ၁။ လက်ရှိ System — ရှိပြီးသား အစိတ်အပိုင်းများ (ပြန်မလုပ်ရ၊ သုံးရမည်)

| အစိတ်အပိုင်း | နေရာ | လက်ရှိ လုပ်ဆောင်ချက် |
|---|---|---|
| Category + Spec fields | `AssetCategory.specFields` (Json) | Category တစ်ခုစီအတွက် fields သတ်မှတ်နိုင်သည် — `[{ key, label, type: text\|number\|select, options? }]` |
| Spec values | `Asset.specs` (Json) | `{ [fieldKey]: string }` — Category က သတ်မှတ်ထားသော key များသာ သိမ်းသည် |
| Spec filter | `GET /assets?sf_<key>=<value>` | Register filter bar မှ field တစ်ခုချင်း filter လုပ်နိုင်သည် |
| Spec CSV export | `GET /assets/csv` | specs များကို CSV ထဲ ထည့်ပေးသည် |
| Auto Asset Code | `NumberingService.nextAssetCode()` | `AST-<Category ၃ လုံး>-YYMM-####` — ကမ္ဘာ့ counter တစ်ခုတည်း၊ နံပါတ် ဘယ်တော့မှ ပြန်မစ |
| Prefix map | backend `CATEGORY_CODES` (~line 53) / frontend `FIXED_CATEGORY_CODES` (`util/assetCode.ts`) | လက်ရှိ Printer/Copier → `PRI` သာ ပုံသေ။ ကျန်တာ နာမည် ပထမ ၃ လုံး |
| Component link | `AssetInstallation` — `POST /assets/:id/components`, `DELETE /assets/:id/components/:linkId` | ပစ္စည်းတစ်ခုကို မိခင်စက်ထဲ တပ်ဆင်ခြင်း (Parent → Component, `installedAt`, `removedAt`, `note`, `costTransferred`) |
| Movement log | `AssetMovement` | `REGISTER / TRANSFER / DISPOSE / RESTORE / MAINTENANCE / INSTALL / UNINSTALL`, `fromLocation/toLocation`, `fromCustodian/toCustodian`, `note`, `createdBy` |
| Status | `Asset.status` — `ASSET_STATUSES` (line 17) | `ACTIVE / IN_STORAGE / MAINTENANCE / DISPOSED` |
| Tabs | `/asset-register?tab=setup`, `?tab=review` | Asset Register / Asset Setup (New) / Needs details (admin) |
| Permissions | `assets.read`, `assets.manage` | ဖတ်ခြင်း / ပြင်ခြင်း |
| Procurement link | `Asset.purchaseOrderItemId`, `POST /assets/register-from-po/:poItemId` | GRN မှ Asset အလိုလျောက် မှတ်ပုံတင်ခြင်း |
| QR / Photo | `GET /assets/:id/qr.svg`, `POST /assets/:id/photo` | Label QR (asset page link) နှင့် ဓာတ်ပုံ (1 ပုံ) |
| Maintenance / Cost | `MaintenanceRecord`, `MaintenanceSchedule`, `AssetCost` | ပြုပြင်မှု မှတ်တမ်းနှင့် ကုန်ကျစရိတ် |
| Audit log | `audit.log()` — `ASSET_CREATED/UPDATED/TRANSFERRED/...` | Specs/category/status/custodian အပြောင်းအလဲ မှတ်တမ်း (ရှိပြီးသား) |

**မှတ်ချက်** — Category က flat ဖြစ်သည် (parent/child မရှိ)။ Component link သည် "Installed components" ဟု အမည်တပ်ထားပြီး printer/cartridge အတွက် ရည်ရွယ်ထားသည်။ CSV **export** သာ ရှိပြီး **import** မရှိပါ။

### ၁.၁ Prod Data အနေအထား (Review 2 — read-only စစ်ဆေးချက်၊ 2026-12-17)

| အချက် | တန်ဖိုး |
|---|---|
| Asset စုစုပေါင်း | ၃ ခု (အားလုံး `ACTIVE`) |
| Category စုစုပေါင်း | ၉ ခု |
| Asset ရှိသော Category | `Display / Projector` (၁), `Printer / Copier` (၂) |
| `IT Equipment` Category | **ရှိပြီးသား — asset ၀**; specFields ၅ ခု ရှိပြီး — Connection (select: Wired / Wi-Fi / Wired + Wi-Fi), Operating system (text), CPU (text), RAM (text), Storage (text) |
| Active component link | ၀ |

**ဆိုလိုသည်မှာ** — CSV import သည် ယခုအချိန်တွင် အရေးကြီးဆုံး မဟုတ်တော့ပါ (asset ၃ ခုသာ)၊ သို့သော် နောင်အတွက် ထားသင့်သည်။ `IT Equipment` category ကို ဘာလုပ်မည်ဆိုသည်ကို §၃.၃ တွင် ဆုံးဖြတ်ရမည်။

---

## ၂။ ဒီဇိုင်း ဆုံးဖြတ်ချက် အကျဉ်း

1. **Desktop Set တစ်စုံ = Asset တစ်ခုတည်း မဟုတ်ပါ။** System box, Monitor, Keyboard, Mouse ကို Asset တစ်ခုချင်းစီ သီးခြား မှတ်မည်။
2. **RAM / CPU / GPU / SSD/HDD** သည် System box ထဲက အစိတ်အပိုင်းများ ဖြစ်၍ Desktop Category ရဲ့ **Spec fields** ထဲ ထည့်မည်။ သီးခြား Asset မလုပ်ပါ။ (spare အဖြစ် တစ်ချောင်းချင်း မှတ်ချင်မှသာ သီးခြား Asset + component link သုံးမည်။)
3. **Peripheral (Monitor/Keyboard/Mouse)** တစ်ခုချင်းစီကို သီးခြား Category + သီးခြား Asset + ကိုယ်ပိုင် Asset Code ပေးမည်။
4. **Desktop ↔ Peripheral ဆက်စပ်မှု** ကို **Peripheral link အသစ်** နဲ့ မှတ်မည်။ (လက်ရှိ `AssetInstallation` ကို တိုက်ရိုက် မသုံးရ — §၆ ကြည့်ပါ။)
5. **Asset Code prefix** ကို Category နာမည်မှ အလိုလျောက် ယူမည်။ ပိုကောင်းသည့် ပုံသေ prefix လိုပါက backend နှင့် frontend map နှစ်ခုလုံး တပြိုင်နက် ပြင်မည်။
6. **Asset Code ကို upper-case အမြဲ သိမ်းမည်** (Review 2 — §၃.၄).
7. **Custodian ကို master list မှသာ ရွေးခိုင်းမည်** (Review 2 — §၁၁).

---

## ၃။ Category နှင့် Asset Code Prefix

### ၃.၁ Category စာရင်း (အကြံပြုချက်)

| # | Category နာမည် | အသုံးပြုမည့်နေရာ | Auto prefix (လက်ရှိ) | အကြံပြု ပုံသေ prefix | နမူနာ Code |
|---|---|---|---|---|---|
| 1 | Desktop | System box (CPU/RAM/SSD/GPU) | `DES` | `DTP` | `AST-DTP-2612-0001` |
| 2 | Laptop | Laptop | `LAP` | `LTP` | `AST-LTP-2612-0002` |
| 3 | Server | Server | `SER` | `SRV` | `AST-SRV-2612-0003` |
| 4 | Switch | Network switch | `SWI` | `SWT` | `AST-SWT-2612-0004` |
| 5 | NAS | Network storage | `NAS` | `NAS` | `AST-NAS-2612-0005` |
| 6 | Monitor | မော်နီတာ (တစ်လုံးချင်း) | `MON` | `MON` | `AST-MON-2612-0006` |
| 7 | Keyboard | ကီးဘုတ် (တစ်ခုချင်း) | `KEY` | `KEY` | `AST-KEY-2612-0007` |
| 8 | Mouse | မောက်စ် (တစ်ခုချင်း) | `MOU` | `MOU` | `AST-MOU-2612-0008` |
| 9 | UPS | UPS (Capacity/VA, Battery type) | `UPS` | `UPS` | `AST-UPS-2612-0009` |
| 10 | Firewall | Network firewall | `FIR` | `FIR` | `AST-FIR-2612-0010` |

- Category နာမည်ကို အင်္ဂလိပ်ဖြင့်သာ ထားပါ။ မြန်မာစာပါလျှင် prefix မထွက်ဘဲ `AST-` သာဖြစ်သွားမည်။
- လက်ရှိ `Printer` / `Copier` → `PRI` ကို မပြောင်းပါ။
- Category နာမည်နှင့် prefix သည် **အမြဲ တွဲနေရမည်** — နာမည်ကို နောက်မှ ပြောင်းလျှင် fixed map key ကိုပါ ပြင်ရမည်။
- Fixed prefix မလုပ်လိုလျှင် လက်ရှိအတိုင်း ပထမ ၃ လုံး (`DES`, `LAP`, `SER`, `SWI`, `NAS`, `MON`, `KEY`, `MOU`) ဖြင့် အလိုလျောက် ရသည် — code မပြင်ရ။

### ၃.၂ Prefix ပြင်ရမည့် နေရာများ (fixed prefix ရွေးလျှင်)

| ဖိုင် | ကိန်းတန် | လုပ်ဆောင်ချက် |
|---|---|---|
| `backend/src/assets/assets.service.ts` (~line 53) | `CATEGORY_CODES` | `desktop: 'DTP'`, `laptop: 'LTP'`, `server: 'SRV'`, `switch: 'SWT'`, `nas: 'NAS'`, `monitor: 'MON'`, `keyboard: 'KEY'`, `mouse: 'MOU'` |
| `frontend/src/util/assetCode.ts` | `FIXED_CATEGORY_CODES` | အထက်ပါအတိုင်း အတိအကျ တူစေရမည် (Asset Setup preview နှင့် register dialog preview အတွက်) |

**သတိထားရန်** — Prefix ပြောင်းမှုသည် နောက်မှ ထုတ်မည့် code များအတွက်သာ ဖြစ်သည်။ ရှိပြီးသား Asset code များ မပြောင်းပါ။ နေရာ နှစ်ခုလုံး တူညီရမည်။

### ၃.၃ `IT Equipment` Category ရှိပြီးသား (Review 2 — အသစ်)

Prod တွင် `IT Equipment` category ရှိပြီး (asset ၀)၊ လက်ရှိ spec fields ၇ ခု (Connection, Operating system, CPU, RAM, RAM Speed, RAM Type, Storage) ရှိသည်။ ရွေးချယ်စရာ ၃ ခု —

| ရွေးချယ်စရာ | လုပ်ဆောင်ချက် | ဆိုးကျိုး |
|---|---|---|
| A (အကြံပြု) | `IT Equipment` ကို **ဖျက်** ပြီး Desktop/Laptop/Server/Switch/NAS/Monitor/Keyboard/Mouse ကို အသစ်ဖန်တီး | asset ၀ ဖြစ်လို့ ဖျက်ရ လွယ်သည်။ Category နာမည် ရှင်းမည် |
| B | `IT Equipment` ကို **rename** လုပ်ပြီး Desktop အဖြစ်သုံး၊ spec fields ကို ပြင်သည် | Connection field မလိုအပ်တော့ — ဖျက်ရမည် |
| C | `IT Equipment` ကို **ဆက်ထား**၊ သူ့အောက်မှာ subtype မရှိ (flat) ဖြစ်လို့ Desktop/Laptop များကို IT Equipment ထဲ ထည့်မည် | Category တစ်ခုတည်း ဖြစ်သွားမည် — Asset Code prefix ခွဲလို့မရ (all `ITE`) |

- လက်ရှိ `IT Equipment` ရဲ့ spec fields (Connection, OS, CPU, RAM, Storage) သည် Desktop အတွက် အသုံးဝင်သော်လည်း Connection က Desktop အတွက် မလိုအပ်ပါ။
- **ဆုံးဖြတ်ချက် (2026-12-19) — Option C: `IT Equipment` ကို ဆက်ထားမည်။** D10 (§၁၄) တွင် မှတ်တမ်းတင်ပြီး။
- အကြောင်းရင်း —
  - Prod နှင့် Testing နှစ်ဖက်လုံးတွင် asset ၀ ဖြစ်ပြီး ဖျက်ရန် မလိုအပ်ပါ။
  - Desktop/Laptop/Server စသော category သီးသန့်များနှင့် မလွှမ်းခြုံသော generic IT device များအတွက် ရွေးချယ်စရာ ထားရှိရန်။
  - Spec fields ၇ ခု (Connection, OS, CPU, RAM, RAM Speed, RAM Type, Storage) ကို Testing နှင့် Prod တွင် တူညီအောင် ထားပြီးသား ဖြစ်သဖြင့် ပြင်ဆင်စရာ မလိုပါ။
  - Asset code prefix `ITE` ကို asset မည်သည့်ခုမှ မသုံးရသေးသဖြင့် ရှိပြီးသား code ကို ထိခိုက်မှု မရှိပါ။
  - Code logic သည် `IT Equipment` အပေါ် မှီခိုမှု မရှိပါ (comment/example/test fixture သာ)။
  - Procurement PR line များ၏ category သည် free text ဖြစ်ပြီး category table နှင့် FK မချိတ်သဖြင့် သက်ရောက်မှု မရှိပါ။
- ဆက်ထားသော်လည်း Desktop/Laptop/Server စသည့် category များကို သီးသန့်ဆက်သုံးမည်။ `IT Equipment` ကို generic IT device များအတွက်သာ သုံးမည်။
- Category data ကို မပြောင်းပါ။ Code deploy မလိုပါ။

### ၃.၄ Asset Code Upper-case Normalize (Review 2 — အသစ်)

**တွေ့ရှိချက်** — `create()` (~line 264) နှင့် `update()` (~line 330) တွင် code ကို `trim()` သာ လုပ်ပြီး uniqueness ကို exact match (`findUnique`) ဖြင့် စစ်သည်။ Postgres unique index လည်း case-sensitive ဖြစ်သည်။ ထို့ကြောင့် `ast-dtp-2612-0001` နှင့် `AST-DTP-2612-0001` နှစ်ခုလုံး ရနိုင်သည်။

**ပြင်ဆင်ချက်**
- Create / update / CSV import အားလုံးတွင် `assetCode` ကို **upper-case** ပြောင်းပြီးမှ သိမ်းရမည် (`data.assetCode.trim().toUpperCase()`).
- Uniqueness စစ်ချိန်တွင်လည်း upper-case ဖြင့် စစ်ရမည်။
- UI တွင် uppercase preview ပြရမည် (သို့) lowercase ရိုက်လျှင် အလိုလျောက် uppercase ပြောင်းပေးရမည်။
- လက်ရှိ DB တွင် lowercase code ရှိ/မရှိ တစ်ကြိမ် စစ်ရန် — `SELECT "assetCode" FROM assets WHERE "assetCode" <> UPPER("assetCode");` (ယခု ၃ ခုသာ ရှိသဖြင့် စစ်ရ လွယ်သည်).

---

## ၄။ Specification Fields (Category အလိုက်)

Field အမျိုးအစား — `text`, `number`, `select` (options စာရင်း ပါရမည်)။ Label တစ် Category အတွင်း မထပ်ရ။ Key သည် label မှ အလိုလျောက် ထွက်သည်။

### ၄.၁ Desktop (System box)

| Field label | Type | Options / မှတ်ချက် |
|---|---|---|
| CPU | text | ဥပမာ Intel Core i5-12400 |
| RAM | select | 8GB / 16GB / 32GB / 64GB |
| Storage | text | ဥပမာ 512GB SSD / 1TB HDD |
| GPU | text | ဥပမာ Onboard / NVIDIA GTX 1650 |
| OS | select | Windows 11 / Windows 10 / Linux / မရှိ |
| Motherboard | text | (optional) |
| Hostname | text | Computer name (optional) |
| IP address | text | ကွန်ရက်ချိတ်ထားလျှင် (optional) |
| MAC address | text | ကွန်ရက်ချိတ်ထားလျှင် (optional) |

### ၄.၂ Laptop

CPU (text), RAM (select), Storage (text), GPU (text), Screen (select: 13" / 14" / 15.6" / 17"), OS (select), Hostname (text), IP address (text), MAC address (text) — နောက်ဆုံး ၃ ခု optional။

### ၄.၉ UPS

| Field label | Type | မှတ်ချက် |
|---|---|---|
| Capacity / VA | text | ဥပမာ 1000VA / 1500VA |
| Battery type | text | ဥပမာ Lead-acid / Li-ion |

### ၄.၃ Server

CPU (text), RAM (select), Storage (text), RAID (select: Yes / No), OS (text), IP Address (text), Service Tag (text — optional).

### ၄.၄ Switch

Ports (select: 8 / 16 / 24 / 48), Speed (select: 1G / 10G), Managed (select: Yes / No), IP Address (text).

### ၄.၅ NAS

Bays (number), Disks (text), Capacity (text), RAID (select), IP Address (text).

### ၄.၁၀ Firewall

IP address (text), Ports (text), Throughput (text), Firmware (text) — အားလုံး optional။

### ၄.၆ Monitor / Keyboard / Mouse

- Monitor — Size (select: 19" / 22" / 24" / 27"), Resolution (text), Panel (select: IPS / VA / TN), Ports (select: HDMI / VGA / DP).
- Keyboard — Connection (select: USB / Wireless), Type (select: Full / Compact).
- Mouse — Connection (select: USB / Wireless), Type (select: Optical / Laser).

**မှတ်ချက်** — Spec fields တစ်ခုချင်းစီကို Register filter bar မှ `sf_<key>` ဖြင့် စစ်နိုင်သည်။ Field key သည် label ပြောင်းလည်း မပြောင်းပါ။

### ၄.၇ Required spec flag (အသစ် — code လိုသည်)

လက်ရှိတွင် spec field တိုင်း optional ဖြစ်သည်။ IT asset အတွက် CPU/RAM/Storage ကို မဖြစ်မနေ ဖြည့်စေချင်လျှင် —

- `SpecField` မှာ `required?: boolean` ထည့်ရမည် (`assets.service.ts` `SpecField` interface, `normalizeSpecFields`).
- `normalizeSpecs()` တွင် required field မပါလျှင် 400 error ပြန်ရမည်။
- Asset form (`Assets.tsx`) တွင် required label `*` ပြရမည်။
- Category တစ်ခုကို required flag ပြောင်းလျှင် ရှိပြီးသား asset များကို ချက်ချင်း error မပေးရ — ဖြည့်စွက်မှီတဲ့ "Needs details" review tab တွင် ပြရမည်။

### ၄.၈ `incomplete()` ထဲ Required Specs ထည့်ရန် (Review 2 — အသစ်)

**တွေ့ရှိချက်** — `incomplete()` (~line 120) သည် `categoryId`, `custodian`, `supplierId`, `usefulLifeYears`, `depreciationMethod` သာ စစ်သည်။ Specs ကို မစစ်ပါ။

**ပြင်ဆင်ချက်**
- `incomplete()` တွင် Category ရဲ့ `specFields` ထဲက `required: true` field များကို asset ရဲ့ `specs` နှင့် နှိုင်းစစ်ရမည်။
- မပြည့်သော field များကို `missing` array တွင် `spec:<key>` သို့မဟုတ် `spec:<label>` အဖြစ် ထည့်ရမည်။
- Needs details tab တွင် "missing: CPU, RAM" စသည် ပြရမည်။
- Category မရှိသော asset အတွက် spec မစစ်ရ — category လိုနေကြောင်း ပြီးသား ပြထားသည်။

---

## ၅။ Desktop Set ဖွဲ့စည်းပုံ (တစ်ခုချင်း Track)

### ၅.၁ Asset ခွဲပုံ

```
Desktop Set (လူတစ်ယောက်ထံ ပေးအပ်သည်)
├── System box   → Asset 1  (Category: Desktop,  AST-DTP-2612-0001)  specs: CPU/RAM/Storage/GPU...
├── Monitor      → Asset 2  (Category: Monitor,  AST-MON-2612-0006)  serial, cost, custodian
├── Keyboard     → Asset 3  (Category: Keyboard, AST-KEY-2612-0007)  serial, cost, custodian
└── Mouse        → Asset 4  (Category: Mouse,    AST-MOU-2612-0008)  serial, cost, custodian
```

- Asset တစ်ခုချင်းစီတွင် — ကိုယ်ပိုင် `assetCode`, `name`, `serialNumber`, `brand`, `model`, `purchaseDate`, `purchaseCost`, `supplierId`, `usefulLifeYears`, `custodian`, `locationId`, `status`, `photo`, `specs` ရှိမည်။
- Serial number သည် unique (non-null) ဖြစ်ရမည် — တူနေလျှင် API က 409 ပြန်မည်။
- Serial မရှိတဲ့ ပစ္စည်း (Mouse/Keyboard) အတွက် Asset Code ကို အစားထိုး အမှတ်အသားအဖြစ် သုံးမည်။

### ၅.၂ ဆက်စပ်မှု — Peripheral link အသစ် (အရေးကြီး)

**လက်ရှိ Component link (`AssetInstallation`) ကို peripheral အတွက် တိုက်ရိုက် မသုံးသင့်ပါ။** Code စစ်တွေ့ရှိချက် ၃ ချက် —

1. `installComponent()` (`assets.service.ts` ~line 568) က component ရဲ့ status ကို `IN_USE` သတ်မှတ်သည်။ ဒါပေမယ့် `ASSET_STATUSES` (line 17) = `ACTIVE / IN_STORAGE / MAINTENANCE / DISPOSED` သာ ဖြစ်သည်။ Frontend status dropdown (`Assets.tsx` line 820/1075) မှာ `IN_USE` မရှိ။ → Edit dialog ပြန်တည်းရင် status မှားနိုင်သည်၊ filter မရ။
2. ထို function က component ရဲ့ ဝယ်ဈေးကို parent ရဲ့ cost ledger ထဲ ရွှေ့သည် (`AssetCost` sourceType `ASSET_INSTALL`, `costTransferred`). Monitor/Keyboard/Mouse က ကိုယ်ပိုင် တန်ဖိုးနှင့် depreciation ရှိသဖြင့် တန်ဖိုး နှစ်ခါ ရေတွက်မိမည်။
3. ဖြုတ်ရင် `retire=true` → `DISPOSED` + note "Used up — removed from ..." (consumable အတွက်)။ Peripheral အတွက် မကိုက်။

**ဖြေရှင်းချက် — `AssetAccessory` link အသစ် (သို့မဟုတ် `AssetInstallation` မှာ `kind` ထည့်ပြီး logic ခွဲ):**

| အချက် | Component link (လက်ရှိ) | Peripheral link (အသစ်) |
|---|---|---|
| သုံးသည့်နေရာ | Cartridge → Printer (consumable) | Monitor/Keyboard/Mouse → Desktop (durable) |
| Cost ရွှေ့ခြင်း | ဟုတ် (`costTransferred` + `AssetCost`) | **မရွှေ့** — ပစ္စည်းတစ်ခုချင်း တန်ဖိုး ဆက်ထား |
| Component status | `IN_USE` သတ်မှတ် | **မပြောင်း** — `ACTIVE` / ကိုယ်ပိုင် status ဆက်ထား |
| ဖြုတ်ရင် | `IN_STORAGE` သို့မဟုတ် `DISPOSED` (retire) | `IN_STORAGE` (သို့) ပြောင်းသည့် status ကို user ရွေး |
| Record | `parentAssetId`, `componentAssetId`, `installedAt`, `removedAt`, `note` | `parentAssetId`, `accessoryAssetId`, `attachedAt`, `detachedAt`, `note` |
| Rules | တစ်ခု = မိခင်တစ်ခုတည်း (active duplicate guard ရှိပြီး) | ထိုအတိုင်း — တစ်ခု = Desktop တစ်ခုတည်း |
| Audit | movement `INSTALL` / `UNINSTALL` + audit.log | movement `ATTACH` / `DETACH` + audit.log |

- Endpoint အသစ် — `POST /assets/:id/accessories` `{ accessoryAssetId, note }`, `DELETE /assets/:id/accessories/:linkId`.
- UI — Asset detail တွင် "Attached peripherals / ဆက်စပ်ပစ္စည်းများ" tab; Desktop မှာ ချိတ်ထားသည့် စာရင်း; Peripheral မှာ "Attached to: AST-DTP-..." ပြရမည်။
- **Alternate (ပိုလွယ်၊ schema မလို)** — `Asset.description`/note တွင် ရေးထားရုံသာ။ ဒါပေမယ့် track/transfer/filter မရ — မအကြံပြု။

### ၅.၃ Asset Delete Guard (Review 2 — အသစ်)

**တွေ့ရှိချက်** — `remove()` (~line 703) သည် procurement refs (PR item, invoice item, PO item) သာ စစ်သည်။ Component link သို့မဟုတ် peripheral link ရှိသည်ကို မစစ်ပါ။ ထို့ကြောင့် ပစ္စည်းချိတ်ထားသော Desktop ကို ဖျက်လို့ရနိုင်သည် (link row များ orphan/ပျောက်နိုင်သည်)။

**ပြင်ဆင်ချက်**
- `AssetAccessory` ထည့်သည့်အခါ `remove()` တွင် —
  - active (detachedAt = null) peripheral link ရှိသည့် parent ကို **ဖျက်မရ** — 409 "Remove attached peripherals first".
  - တစ်ခုခုနှင့် ချိတ်ထားသော (active) accessory ကိုလည်း **ဖျက်မရ** — 409.
- `AssetAccessory` FK ကို `onDelete: Restrict` (သို့) Cascade ရွေးရမည် — Restrict အကြံပြု (audit မပျောက်ရ).
- ဖျက်မီ link ကို အရင် detach လုပ်ရမည် (soft detach — link row ကျန်သည်).

### ၅.၄ လက်ခံသူ (Custodian)

- Set တစ်ခုလုံးကို လူတစ်ယောက်ထံ ပေးအပ်လျှင် Asset ၄ ခုလုံးမှာ တူညီသော `custodian` နှင့် `locationId` ထည့်မည်။
- တစ်ခုချင်း လွှဲပြောင်းလျှင် (ဥပမာ မောက်စ်သာ လဲ) — `POST /assets/:id/transfer` ဖြင့် သက်ဆိုင်ရာ Asset တစ်ခုတည်း လွှဲမည်။ Movement log တွင် မှတ်တမ်းတင်မည်။
- (optional) Set တစ်ခုလုံး လွှဲရန် — Desktop ကို transfer လုပ်ရင် ချိတ်ထားသော peripheral များပါ လွှဲပေးမည့် checkbox (§၁၁ Bulk assign).

---

## ၆။ Process / Lifecycle Tracking

### ၆.၁ လက်ရှိ ရှိပြီးသား အဆင့်များ

| အဆင့် | လက်ရှိ လုပ်ဆောင်ချက် | မှတ်တမ်း |
|---|---|---|
| ဝယ်ယူတောင်းခံ | PR → PO | Procurement module |
| လက်ခံ / မှတ်ပုံတင် | GRN မှ auto-register, သို့မဟုတ် Register မှာ ကိုယ်တိုင်ထည့် | Movement `REGISTER`, `Asset.createdAt` |
| အသေးစိတ် ဖြည့်စွက် | Category, specs, serial, photo, supplier, useful life | "Needs details" review tab |
| ပေးအပ် / လွှဲပြောင်း | `POST /assets/:id/transfer` | Movement `TRANSFER` (from/to custodian, from/to location) |
| ပြုပြင် / ထိန်းသိမ်း | Maintenance record/schedule, status `MAINTENANCE` | `MaintenanceRecord`, Movement `MAINTENANCE` |
| အစိတ်အပိုင်း တပ် / ဖြုတ် | Component link | `AssetInstallation` (installedAt, removedAt) |
| သိုလှောင်း | status `IN_STORAGE` | status |
| ဖျက်သိမ်း / ပြန်သုံး | status `DISPOSED` / `RESTORE` | Movement `DISPOSE` / `RESTORE` |

### ၆.၂ IT Asset အတွက် အကြံပြု Process အပြည့်အစုံ

```
၁။ တောင်းခံ/ဝယ်ယူ (PR → PO)
        ↓
၂။ လက်ခံ (GRN) → Asset auto-register (status: ACTIVE)
        ↓
၃။ မှတ်ပုံတင် ဖြည့်စွက် — Category, Specs, Serial, Photo, Supplier, Cost, Warranty, Useful life
        ↓
၄။ QR label ထုတ်ပြီး ပစ္စည်းပေါ် ကပ်
        ↓
၅။ ပေးအပ် / Handover — Custodian + Location သတ်မှတ် (TRANSFER movement)
        ↓
၆။ အသုံးပြုနေစဉ် (ACTIVE)
        ├── လွှဲပြောင်း → TRANSFER (custodian/location)
        ├── ပြုပြင်/ပြင်ဆင် → MAINTENANCE + MaintenanceRecord
        ├── Upgrade (RAM/SSD/Peripheral) → Peripheral link add/remove
        └── ပြန်အပ်သိုလှောင်း → IN_STORAGE
        ↓
၇။ ပျောက်ဆုံး → LOST (အသစ်)
        ↓
၈။ ဖျက်သိမ်း — Data wipe မှတ်တမ်း + အတည်ပြုချက် → DISPOSED (သို့) ပြန်သုံး RESTORE
```

### ၆.၃ Process Track အတွက် လိုအပ်သော ပြင်ဆင်ချက်များ

| # | အချက် | လက်ရှိ အခြေအနေ | လုပ်ရန် |
|---|---|---|---|
| P1 | Status transition guard | `MOVEMENT_FOR_TRANSITION` (line 32) တွင် `ACTIVE>DISPOSED`, `DISPOSED>ACTIVE`, `>MAINTENANCE`, `MAINTENANCE>` သာ ရှိသည်။ `ASSET_STATUSES` (line 17) = ၄ ခု | Transition map ကို အပြည့်စုံလုပ်ရန် — `DISPOSED` မှ တိုက်ရိုက် `ACTIVE` မရ (RESTORE ဖြင့်သာ)၊ illegal transition ကို 400 ပြန်ရန် |
| P2 | **Status change movement gap** | Transitions ၄ ခုသာ movement မှတ်သည်။ `ACTIVE → IN_STORAGE`၊ `IN_STORAGE → ACTIVE` စသည့် status ပြောင်းလျှင် movement row **မရှိ** | Status အားလုံးပြောင်းလျှင် movement မှတ်ရမည် — ဥပမာ `STORE` (→IN_STORAGE), `UNSTORE` (IN_STORAGE→ACTIVE) ထည့်ရန် |
| P3 | LOST / Stolen status | မရှိ | `LOST` status ထည့်ရန် (ASSET_STATUSES + frontend dropdown + badge map + movement `LOST`/`FOUND`) |
| P4 | Data wipe မှတ်တမ်း | မရှိ | Laptop/Desktop/Server ကို `DISPOSED` မလုပ်မီ wipe method/certificate မှတ်ရန် — `Asset.description` သို့မဟုတ် field အသစ် `disposalNote` / `wipedAt` |
| P5 | Disposal approval | `assets.manage` တစ်ယောက်တည်း လုပ်နိုင်သည် | ဖျက်သိမ်းရန် approver + evidence (note/photo) လိုရန် — သို့မဟုတ် အနည်းဆုံး audit log + confirmation dialog |
| P6 | Handover မှတ်တမ်း | Transfer ရှိပြီး၊ လက်ခံသူ အတည်ပြုချက် မရှိ | (optional) Handover note / acknowledged by / print |
| P7 | Physical verification (Stock-take) | မရှိ | **မဖြစ်မနေ** — လစဉ်/နှစ်စဉ် QR scan စစ်ဆေးမှု; Movement type `AUDIT` သို့မဟုတ် `lastVerifiedAt` field |
| P8 | Peripheral link | "Installed components" (printer) အတွက်သာ | §၅.၂ အတိုင်း `AssetAccessory` link အသစ် |
| P9 | Set တစ်ခုလုံး လွှဲပြောင်းခြင်း | တစ်ခုချင်း transfer သာ | (optional) Desktop transfer တွင် ချိတ်ထားသော peripheral များပါ လွှဲပေးသည့် checkbox — §၁၁ |
| P10 | IT Assets group | Category flat | (optional) `IT` group field (filter/report အတွက်) |
| P11 | **Maintenance ↔ Asset Status Link** | Maintenance record ဖွင့်လျှင် asset status အလိုလျောက် `MAINTENANCE` မပြောင်းပါ (maintenance.service တွင် status sync မရှိ)။ လက်ရှိတွင် user ကိုယ်တိုင် status ပြောင်းရသည် | ရွေးချယ်စရာ — (က) maintenance record create/complete လျှင် asset status ကို auto `MAINTENANCE` ↔ `ACTIVE` ပြောင်း (movement မှတ်ရမည်)၊ (သို့) (ခ) UI တွင် "asset ကို MAINTENANCE သတ်မှတ်ရန်" checkbox/သတိပေးချက် ထည့် |
| P12 | **Custodian validation** | Create/update/transfer မှာ `custodian` ကို free text လက်ခံသည် — master list နှင့် မစစ်ပါ | `Custodian` master list ထဲက နာမည်သာ လက်ခံရန် validate လုပ်ရမည် (blank/null ခွင့်ပြု) — §၁၁ |

---

## ၇။ CSV Import (အသစ် — အရေးကြီးတာ လျော့နည်း၊ နောင်အတွက်)

လက်ရှိ `GET /assets/csv` export သာ ရှိသည်။ IT asset အဟောင်း စာရင်း (Excel) ကို ရွှေ့ရန် import feature လိုသည်။ (Prod တွင် ယခု asset ၃ ခုသာ ရှိသဖြင့် ချက်ချင်း မလိုအပ်သော်လည်း နောင်အတွက် ထားသင့်သည်။)

- Endpoint အသစ် — `POST /assets/import` (multipart CSV).
- Template column — `name, category, brand, model, serialNumber, custodian, location, purchaseDate, purchaseCost, usefulLifeYears, depreciationMethod, warrantyUntil, <spec keys...>`, `status`.
- Dry-run mode — `?dryRun=1` ဖြင့် validation result သာ ပြန်၊ DB မထိ။
- Rules —
  - Category မရှိလျှင် row error (auto-create မလုပ်ရ)။
  - Spec key မသိလျှင် ဖယ် သို့မဟုတ် error (dry-run တွင် ပြရန်)။
  - Serial duplicate → error; assetCode မပါလျှင် auto-generate; manual code duplicate → error; code upper-case normalize (§၃.၄).
  - Row error အားလုံးကို report (row number + column + message) ပြန်၍ **တစ်ခုမှ မထည့်ရ** (all-or-nothing) — သို့မဟုတ် user ရွေး "valid rows only".
  - Audit log `ASSET_IMPORTED` (count, filename).
- Permission — `assets.manage`.
- Test — Testing တွင် sample 10 rows, error rows, dry-run; cleanup ပြီးမှ handle။

---

## ၈။ QR Label (အသစ်)

- လက်ရှိ `GET /assets/:id/qr.svg` ရှိပြီး — asset page link ကို ဖုတ်ထားသည် (`/asset-register?asset=<code>`).
- Register လုပ်ပြီးတာနဲ့ **QR sticker print** လုပ်နိုင်ရမည် —
  - တစ်ခုချင်း print / bulk print (Category/Location filter အလိုက်) — A4 sticker sheet layout (ဥပမာ 3×8).
  - Sticker ပေါ်တွင် — QR + Asset Code + အတိုချုပ် name + Category.
  - Print log/printed flag? (optional — `labelPrintedAt`)။
- Scan လုပ်ရင် — login ရှိပြီးသူက asset detail ကို ဖွင့်မည် (လက်ရှိအတိုင်း).
- Stock-take တွင် scan ဖြင့် စစ်ဆေးလို့ရမည်။

---

## ၉။ Warranty (warrantyUntil)

- `Asset` model တွင် `warrantyUntil DateTime?` (သို့မဟုတ် `warrantyExpiry`) ထည့်ရန် — migration လိုသည်။
- Asset form တွင် "Warranty until" date field (optional).
- Reports — ကုန်ဆုံးမည့် ၃ လအတွင်း warranty များ စာရင်း။
- မလိုချင်လျှင် spec field အဖြစ် ထည့်လည်းရသည် (code မလို) — ဒါပေမယ့် filter/alert report မလုပ်နိုင်ပါ။

---

## ၁၀။ Reports (အသစ်)

လက်ရှိ Reports မှာ asset spend report (`purchaseByAsset`) သာ ရှိသည်။ ထည့်သင့်သည့် IT asset report များ —

| Report | ပြရမည့်အချက် |
|---|---|
| Asset list by category/status/location/custodian | count, total purchase cost, filter + CSV export |
| Assets per person (custodian) | တစ်ယောက်ချင်း ကိုင်ထားသော asset စာရင်း (Desktop Set အလိုက်) |
| Warranty expiring | ကုန်ဆုံးမည့်ရက် ၃ လအတွင်း |
| Age / useful-life / depreciation | ဝယ်သည့်နေ့, useful life, ဖျက်သိမ်းရမည့်အချိန် |
| Stock-take discrepancy | စစ်ဆေးမှုတွင် မတွေ့ / တွေ့ (P7 နှင့်တွဲ) |
| Disposed register | ဖျက်သိမ်းပြီး asset, ရက်စွဲ, အကြောင်းရင်း, data wipe |

---

## ၁၁။ Bulk Assign နှင့် Custodian Validation (Review 2 — အသစ်)

### ၁၁.၁ Bulk Assign

**လက်ရှိ** — asset တစ်ခုချင်းစီ transfer လုပ်ရသည်။ Desktop Set ၄ ခု ပေးရင် ၄ ကြိမ်။

**ထည့်ရန်**
- Endpoint အသစ် — `POST /assets/bulk-assign` `{ assetIds: string[], custodian?: string, locationId?: string, note?: string }` (assets.manage).
- Asset တစ်ခုချင်းစီအတွက် `TRANSFER` movement + audit log မှတ်ရမည် (တစ်ခုချင်း transfer နှင့် တူညီသော logic ကို သုံးရမည်).
- `DISPOSED` asset မပါရ — 400 error.
- UI — Register table တွင် checkbox ထည့်၊ "Assign selected" button → custodian/location/note dialog.
- Desktop Set ကို parent + attached peripherals အတူ ရွေးလို့ရမည့် "Select set" shortcut (optional).
- Permission — `assets.manage`.

### ၁၁.၂ Custodian Validation

**လက်ရှိ** — `AssetDto`, `AssetUpdateDto`, `transfer()` က `custodian` ကို မည်သည့် string မဆို လက်ခံသည်။ Master list (`custodians` table) နှင့် မစစ်ပါ။ → typo/မတူသော နာမည်များ ဖြစ်နိုင်သည်။

**ထည့်ရန်**
- Create / update / transfer / bulk-assign အားလုံးတွင် `custodian` (non-blank) ကို `custodians` master list ထဲ ရှိ/မရှိ စစ်ရမည် — မရှိလျှင် 400 `Unknown custodian "..."`.
- Blank/null ကို ခွင့်ပြုရမည် (ဖယ်ရှားခြင်း).
- Master list ကို Asset Setup (New) → Custodians တွင် ကြိုတင် ထည့်ထားရမည်။
- (optional) နာမည်ကို case-insensitive စစ်ပြီး master list ရဲ့ spelling ကို ပြန်သုံးရမည်.

---

## ၁၂။ လုပ်ဆောင်ရမည့် အစီအစဉ် (Phases — ပြန်စီထားသည်)

### Phase 1 — Master Data Setup (code မပြင်ရ — ၁ နာရီခန့်)

1. `/asset-register` → **Asset Setup (New)** → Categories.
2. `IT Equipment` category — ဆုံးဖြတ်ပြီး (Option C: ဆက်ထား, §၃.၃); ဖျက်/rename မလုပ်ရ။
3. Category များ ဖန်တီး — Desktop, Laptop, Server, Switch, NAS, Monitor, Keyboard, Mouse.
4. Category တစ်ခုချင်းစီ → Spec fields ထည့် (§၄ အတိုင်း) → Save.
5. Register မှာ Asset ထည့်ကြည့်ပြီး spec fields ပေါ်ကြောင်း စစ်ရန်။
6. စမ်းသပ်မှုကို **Testing (:8030)** တွင် အရင်လုပ်ရန်။

### Phase 2 — Asset Code Prefix + Upper-case (code ပြင်ရ — ၁ နာရီခန့်)

1. §၃.၂ အတိုင်း backend `CATEGORY_CODES` နှင့် frontend `FIXED_CATEGORY_CODES` ပြင်ရန်။
2. §၃.၄ assetCode upper-case normalize — create/update/import.
3. `tsc` စစ်ရန်။ Testing (:8030) deploy → Asset အသစ်ဖန်တီး၍ code မှန်/မမန် စစ်ရန်။
4. Night gate + SSE gate PASS ပြီးမှသာ Prod deploy (user ခွင့်ပြုချက်ဖြင့်)။

### Phase 2.5 — Foundation Fixes (code + migration — ၁–၂ ရက်) — အရင်လုပ်သင့်

1. `AssetAccessory` link အသစ် — schema + service + controller + UI (§၅.၂) + delete guard (§၅.၃).
2. `warrantyUntil` field — schema + DTO + form + detail (§၉).
3. `required` spec flag — `SpecField.required`, `normalizeSpecFields`, `normalizeSpecs`, UI; `incomplete()` ထဲ required specs (§၄.၇, §၄.၈).
4. `tsc` + Testing စမ်းသပ်။

### Phase 3 — CSV Import + QR Label (၁–၂ ရက်)

1. CSV import endpoint (dry-run, validation, all-or-nothing/valid-only) (§၇).
2. QR sticker print — single + bulk, sticker layout (§၈).
3. Testing တွင် sample data စမ်း၊ cleanup.

### Phase 4 — Process Track + Bulk Assign (၂–၃ ရက်)

1. Status transition guard (P1) + status change movement gap (P2).
2. `LOST` status (P3) + movement.
3. Data wipe + disposal confirmation (P4, P5).
4. Stock-take / audit (P7) — QR scan, discrepancy report.
5. Maintenance ↔ status link (P11).
6. Custodian validation (P12).
7. Bulk assign (§၁၁.၁).
8. (optional) Handover (P6), Set transfer (P9), IT group (P10).

### Phase 5 — Reports (၁–၂ ရက်)

1. §၁၀ report များ — list, per-person, warranty, age/depreciation, stock-take, disposed.
2. CSV export ပါ။

### Phase 5 Follow-up — New Asset Modal Feedback (2026-12-18) — ပြီးပါပြီ (commit `4b8b816`)

1. **F1 — Category ကို Name* အရှေ့ ရွှေ့ရန် — ပြီးပါပြီ (commit `4b8b816`)**: New/Edit asset modal တွင် အကွက်အစီအစဉ်ကို Category → Name* → Asset code → Location → Custodian → Specifications → Hardware → Purchase & depreciation ဖြစ်စေရန်။ Asset code auto preview နှင့် specification fields များက Category ရွေးပြီးမှ ပေါ်လာသဖြင့် Category ကို အရင်ရွေးစေခြင်း။ Category မရွေးဘဲ "— none —" ခွင့်ပြုထားဆဲ (code ကို AST-YYMM-… fallback)။
2. **F2 — Custodian ကို AMS Employee (account) မှ type-and-search လုပ်နိုင်ရန် — ပြီးပါပြီ (commit `4b8b816`)**: လက်ရှိ Custodian dropdown (Custodian master list) အစား အလုပ်လုပ်နေသော AMS user များကို နာမည် (fullName) / username ဖြင့် ရိုက်ရှာ၍ ရွေးနိုင်သော searchable picker ထည့်ရန်။ လက်ရှိ `/api/users/directory` (id, fullName, username) ကို Meeting Rooms / Announcements ရဲ့ `EmployeePicker` ကဲ့သို့ သုံးနိုင်သည်။
   - Custodian အဖြစ် သိမ်းသည့် value ကို fullName (လက်ရှိ field အမျိုးအစား string) အတိုင်း ထိန်း၍ DB migration မလိုအပ်စေရန်။
   - လက်ရှိ custodian master list ("Testing — IT" စသည်) နှင့် compatibility ထိန်းရန် — old value များ မပျောက်စေရ။
   - Backend `assertCustodianName()` က master list ကိုသာ စစ်နေသဖြင့် active user account ကိုပါ လက်ခံမလား၊ master list ကို user directory မှ sync လုပ်မလား ဆုံးဖြတ်ရန် (D14)။
   - Transfer, Bulk assign, CSV import တို့တွင်လည်း Custodian ကို အလားတူ picker/search ဖြင့် သုံးရန် စဉ်းစားရမည်။

### Phase 5 Follow-up — Asset Fields အသစ် (2026-12-18) — ပြီးပါပြီ (commit `fda88e8`)

1. **Condition — ပြီးပါပြီ**: Asset တွင် `condition` (NEW / USED / REFURBISHED / DAMAGED) သိမ်းသည်။ Edit/New modal Hardware တွင် ရွေးနိုင်သည်။
2. **Invoice / PO reference — ပြီးပါပြီ**: `invoiceRef` (text) — PO မှ auto-register မဟုတ်ဘဲ ကိုယ်တိုင်ထည့်သော asset အတွက် ဝယ်ယူမှု အထောက်အထား။
3. **Custodian account ID — ပြီးပါပြီ**: `custodianUserId` (FK `users.id`, SetNull) — CustodianPicker မှ active AMS user ရွေးလျှင် name နှင့်အတူ user id သိမ်းသည်။ Master list name ဆိုလျှင် null။ Backend `resolveCustodian()` က `custodianUserId` → master list → active user fullName အစီအစဉ်ဖြင့် စစ်သည်။ Detail တွင် `@username` ပြသည်။ Create/Update/Transfer/Bulk assign/CSV import အားလုံး ပံ့ပိုးသည်။
4. **Residual / salvage value — ပြီးပါပြီ**: `residualValue` (Decimal 12,2) — `purchaseCost` ထက် မပိုရ။ Age & depreciation report တွင် (cost − residual) ÷ life × age, စုစုပေါင်း residual အထိသာ; book value က residual အောက် မကျ။ Report table/CSV တွင် Residual column ပါသည်။
5. **Desktop/Laptop spec fields — ပြီးပါပြီ (Testing data)**: Hostname, IP address, MAC address (text, optional) ကို Testing Desktop/Laptop category specs တွင် ထည့်ထားသည်။
6. **UPS category — ပြီးပါပြီ (Testing data)**: Testing တွင် UPS category အသစ် (auto code `AST-UPS-…`) နှင့် spec fields Capacity / VA, Battery type (text) ထည့်ထားသည်။
7. **Disposal Approved by — ပြီးပါပြီ**: `disposalApprovedBy` (text) — Edit modal Status = DISPOSED တွင် သီးခြား Approved by အကွက်; Disposed register table/CSV တွင် “Approved by” column ပါသည်။
8. **စစ်ဆေးမှု**: Migration `20261218100000_asset_fields`; assets.test.ts 52 passed, asset-reports.test.ts 12 passed; backend/frontend compile PASS; :8030 deploy PASS (gate 104/104, provenance `fda88e8`, SSE). Live API — temp asset ဖန်တီး/စစ်/ဖျက်ပြီး (Condition, Invoice, Residual, Custodian user link, Age report residual math, Disposal Approved by, CSV header, invalid condition/residual validation)။ UI စစ် — New/Edit modal fields (Desktop specs, UPS specs, Approved by), Age & depreciation + Disposed register columns, desktop 1280 + phone 390။
9. **Prod**: migration + code + Testing category/spec data ကို Prod တွင် မလုပ်ရသေးပါ — user ခွင့်ပြုချက် လိုသည်။

---

## ၁၃။ စမ်းသပ်မှုနှင့် Deploy

- စမ်းသပ်မှုအားလုံးကို Testing `http://192.168.100.117:8030` တွင် အရင်လုပ်ရမည်။
- Deploy တိုင်း — night gate PASS, provenance (`BUILD_COMMIT`), SSE gate PASS စစ်ရမည်။
- Prod deploy မလုပ်မှီ — `scripts/server/backup-db.sh` ဖြင့် DB backup ယူရမည်။
- Prod deploy ကို user ခွင့်ပြုချက်ရှိမှသာ လုပ်ရမည်။
- စမ်းသပ်ပြီးနောက် စမ်းသပ်ရန် ဖန်တီးထားသော Asset များကို ရှင်းလင်းရမည်။
- Test case များ — Desktop Set ၁ + Peripheral ၃ (code, spec filter, attach/detach, delete guard), transfer, bulk assign, disposal, CSV import dry-run, QR print, report, custodian validation.

---

## ၁၄။ ဆုံးဖြတ်ရန် ကျန်သောအချက်များ (Open Decisions)

| # | မေးခွန်း | အကြံပြုချက် |
|---|---|---|
| D1 | Fixed prefix သုံးမလား၊ ပထမ ၃ လုံးအတိုင်း ထားမလား? | `DTP / LTP / SRV / SWT / MON / KEY / MOU / NAS` သုံးရန် |
| D2 | Peripheral link ကို `AssetAccessory` အသစ်လုပ်မလား? | ဟုတ် — §၅.၂ (လက်ရှိ link ကို မသုံးရ) |
| D3 | "IT Assets" မိဘ group လိုသလား? | လိုလျှင် Phase 4 တွင် group field ထည့်ရန် |
| D4 | Process track ထဲမှာ ဘယ်အဆင့်တွေ လိုသလဲ? | P1, P2, P3, P4, P5, P7, P11, P12 မဖြစ်မနေ; P6, P9, P10 optional |
| D5 | Stock-take ကို ဘယ်နှစ်လတစ်ခါ လုပ်မလဲ? | IT asset အတွက် ၆ လ/၁ နှစ် |
| D6 | Desktop Set တစ်ခုလုံးကို တစ်ပြိုင်နက် လွှဲပြောင်းနိုင်ရမလား? | (optional) Phase 4 — Bulk assign နှင့်တွဲ |
| D7 | Warranty ကို field အသစ်လုပ်မလား၊ spec field အဖြစ်ထားမလား? | field အသစ် (`warrantyUntil`) — report လုပ်ရလွယ် |
| D8 | CSV import ကို all-or-nothing လုပ်မလား၊ valid-only လုပ်မလား? | dry-run + valid-only (error report နှင့်) |
| D9 | Disposal ကို approver လိုမလား? | လိုရန် — အနည်းဆုံး confirmation + data wipe note |
| D10 | `IT Equipment` category ရှိပြီးသားကို ဘာလုပ်မလဲ? | **ဆုံးဖြတ်ပြီး (2026-12-19) — Option C: ဆက်ထားမည်** — asset ၀ (Prod/Testing), spec fields ၇ ခု Testing/Prod တူညီ, prefix `ITE` မသုံးရသေး, generic IT device များအတွက် ရွေးချယ်စရာ ထားရှိရန်; category data မပြောင်း, deploy မလို |
| D11 | Maintenance record နှင့် asset status ကို auto ချိတ်မလား? | (က) auto MAINTENANCE ↔ ACTIVE (movement မှတ်) |
| D12 | Custodian ကို master list မှသာ ရွေးခိုင်းမလား? | ဟုတ် — validation ထည့်ရန် |
| D13 | Bulk assign ကို ဘယ်အချိန်လုပ်မလဲ? | Phase 4 — process နှင့်တွဲ |
| D14 | Custodian ကို AMS Employee account (active users) မှ type-and-search ဖြင့် ရွေးမလား? | ဟုတ် — `/users/directory` မှ fullName/username ရှာ၍ ရွေး၊ သိမ်းသည့် value ကို fullName string အတိုင်းထား; master list validation ကို active user fullName ပါ လက်ခံရန် — **ပြီးပါပြီ — commit `4b8b816` (master list + active user fullName နှစ်မျိုးလုံး လက်ခံ)** |
| D15 | New Asset modal တွင် Category ကို Name* အရှေ့ ရွှေ့မလား? | ဟုတ် — Category → Name* → Asset code → Location → Custodian; code preview/specs က Category ပေါ်မူတည်သည် — **ပြီးပါပြီ — commit `4b8b816`** |

---

## ၁၅။ လိုအပ်သော File များ (အနှစ်ချုပ်)

| ဖိုင် | ဘာအတွက် | Phase |
|---|---|---|
| `backend/src/assets/assets.service.ts` | `CATEGORY_CODES`, `AssetAccessory`, `warrantyUntil`, `required` flag, `incomplete()` specs, status guard + movement map, `remove()` guard, custodian validation, bulk assign, CSV import, reports query, assetCode upper-case | 2, 2.5, 4, 5 |
| `backend/src/assets/assets.controller.ts` | accessory endpoints, bulk-assign, import endpoint, DTOs, custodian validation | 2.5, 3, 4 |
| `backend/src/assets/asset-accessory` (သို့မဟုတ် service ထဲ) | peripheral link logic | 2.5 |
| `backend/src/maintenance/maintenance.service.ts` | maintenance ↔ asset status link (P11) | 4 |
| `frontend/src/util/assetCode.ts` | `FIXED_CATEGORY_CODES` (backend နှင့် တူညီရမည်) | 2 |
| `frontend/src/pages/Assets.tsx` | accessory tab, warranty field, required `*`, import dialog, QR print, status option (`LOST`), bulk select/assign | 2.5, 3, 4 |
| `frontend/src/components/AssetSetupTab.tsx` | category/spec setup UI (ရှိပြီးသား) + required toggle | 1, 2.5 |
| `backend/prisma/schema.prisma` | `warrantyUntil`, `AssetAccessory` (သို့) link `kind`, `lastVerifiedAt`, FK `Restrict` | 2.5, 4 |
| `backend/src/reports/reports.service.ts` | IT asset reports | 5 |

---

## ၁၆။ Progress Record

| Row | နေ့စွဲ | အလုပ် | Commit / ရလဒ် | Prod deploy |
|---|---|---|---|---|
| 1 | 2026-12-17 | Plan ရေးသားပြီး (မူရင်း) | — | မလုပ်ရသေး |
| 2 | 2026-12-17 | Review 1 — Expert review (peripheral link, warrantyUntil, required flag, CSV import, QR, process, reports) | — | မလုပ်ရသေး |
| 3 | 2026-12-17 | Review 2 — Plan + System + Prod data စစ်ဆေး (IT Equipment, upper-case code, delete guard, incomplete specs, movement gap, maintenance link, bulk assign, custodian validation) | — | မလုပ်ရသေး |
| 4 | 2026-12-17 | Phase 1 — Categories + Spec fields (Testing) | Testing: IT Equipment ဖျက်ပြီး (asset ၁ Mouse → Mouse category)၊ Category ၈ + spec fields၊ Desktop Set ref ၄ (AST-DES-2612-0037..0040) — specs roundtrip/filter/select reject PASS; refs ထားသည် | မလုပ်ရသေး |
| 5 | 2026-12-17 | Phase 2 — Asset Code Prefix + Upper-case (Testing) | commit `5b88856`; :8030 deploy PASS (gate, provenance 688c0e8, SSE); AST-DTP/LTP/SRV/SWT/NAS စစ်ပြီး၊ lowercase→UPPERCASE + duplicate 409 PASS; ref AST-DTP-2612-0041; frontend bundle DTP စစ်ပြီး | မလုပ်ရသေး |
| 6 | 2026-12-17 | Phase 2.5 — Foundation Fixes (Testing) | commit `1857d02` (server၊ deploy မလုပ်ရသေး — Testing image ကို ထို code နှင့်ပင် build); migration `20261217090000_asset_accessories` (`asset_accessories` + `assets.warrantyUntil`); AssetAccessory link / warrantyUntil / required spec flag / `incomplete()` specs / delete guard; :8030 deploy PASS (gate 101/101, provenance 5b88856, SSE); tests — required 400, incomplete spec:gpu, warranty save+invalid 400, attach 3, duplicate 409, delete guards 409, detach IN_STORAGE + DETACH movement, reattach ACTIVE; ref set AST-DTP-2612-0041 + MON/KEY/MOU; Desktop required = cpu,ram,storage | မလုပ်ရသေး |
| 7 | 2026-12-17 | Phase 3 — CSV Import + QR Label (Testing) | commit `abe70fb` (server၊ Plan doc ပါ); backend `POST /api/assets/import` (multipart CSV, `?dryRun=1`; RFC-4180 parser `util/csv-parse.ts`) — category/location ရှိရမည်၊ specs (required အပါ) validate၊ serial/code unique၊ assetCode မပေးလျှင် auto (DTP)၊ manual code uppercase၊ row+column error list၊ unknown column warning၊ valid rows ကို `create()` ဖြင့် import၊ audit `ASSET_IMPORTED`; frontend Import CSV dialog (dry run + import) နှင့် `QrLabelBulk` A4 portrait sticker sheet — 3×8 (24 labels/page)၊ sticker 61×32mm၊ QR 26×26mm (SVG 320px ကို CSS ဖြင့်ချုံ့)၊ `.qr-page` 187×270mm (A4 10mm margin အတွင်း)၊ print copy ကို `<body>` portal ဖြင့်ထုတ်၍ app ကို `display:none`; 3×8 စစ်ပြီး — Chrome headless screen + print emulation + printToPDF: 25 labels → A4 2 pages (24+1)၊ PDF MediaBox 594.96×841.92 pt (A4)၊ app text မပါ၊ modal scrollW = clientW (ကျော်မထွက်); :8030 deploy PASS (gate, provenance 1857d02, SSE); API test PASS — dry-run total 5 valid 2 failed 3 (DB မပြောင်း)၊ real import 2 (AST-DTP-2612-0046 auto, AST-DTP-2612-0098 manual uppercase, specs/cost/warranty/custodian/location သိမ်း)၊ error — required RAM မပါ / unknown category+location / cost+life+date မမှန် / serial ထပ် / status IN_STORAGE / dup code၊ unknownCol warning၊ ပြန် import လျှင် serial+code dup ဖြင့် ပိတ်; QR svg HTTP 200; refs ထားသည် | မလုပ်ရသေး |
| 8 | 2026-12-17 | Phase 4 — Process Track + Bulk Assign (Testing) | commit `5f56744` (server၊ Plan doc ပါ); fresh-eyes review — maintenance sync unused select ဖြုတ်၊ disposal wipe check က category ဖျက်လိုက်ရင်လည်း မူလ category စစ်၊ audit တွင် disposalNote/wipedAt ပါ၊ bulk-assign locationId UUID validate၊ UI — SELECT column canManage သာပြ (read-only user အတွက်မပေါ်)၊ verify double-click busy guard၊ selection stale id prune၊ bulk modal error banner ဖုံး; refs/optional အတိုင်း; migration `20261217120000_asset_process_track` (`lastVerifiedAt`, `disposalNote`, `wipedAt`); P1 status transition guard (ACTIVE/IN_STORAGE/MAINTENANCE/DISPOSED/LOST၊ DISPOSED→ACTIVE RESTORE သာ၊ LOST→ACTIVE FOUND သာ) + P2 movement အားလုံးမှတ် (STORE/UNSTORE/LOST/FOUND/MAINTENANCE/DISPOSE/RESTORE) + P3 `LOST` status; P4/P5 disposal မှတ်ရမည် — `disposalNote` မဖြစ်မနေ၊ Desktop/Laptop/Server အတွက် `wipedAt` ပါ လိုအပ်; P7 `POST /assets/:id/verify` (`lastVerifiedAt` + AUDIT movement + audit log) + UI "Mark verified (stock-take)"; P11 maintenance OPEN/IN_PROGRESS → asset MAINTENANCE၊ open ကုန်လျှင် ACTIVE + movement; P12 custodian master validation (create/update/transfer/bulk-assign/CSV dry-run၊ case-insensitive→master spelling၊ blank ခွင့်ပြု); §11.1 `POST /assets/bulk-assign` (အရင် validate အားလုံး၊ DISPOSED/LOST ပိတ်၊ တစ်ခုချင်း TRANSFER movement + audit `ASSET_BULK_ASSIGNED`) + UI checkbox/Select page/Assign selected dialog; ဖိုင်များ — `assets.service.ts`, `assets.controller.ts`, `maintenance.service.ts`, `schema.prisma`, `test/assets.test.ts`, `Assets.tsx`; :8030 deploy PASS (gate 101/101, provenance 3de65ab, SSE); API 25/25 PASS (custodian 400/master spelling၊ status guard+movements+LOST၊ dispose 400/200၊ verify၊ maintenance auto MAINTENANCE↔ACTIVE၊ CSV dry-run custodian error၊ bulk assign 2 + 400 error cases)၊ UI Chrome headless စစ်ပြီး (checkbox/Assign dialog/Last verified/Disposal fields/status LOST); refs AST-DTP-2612-0047, AST-DTP-2612-0048; optional P6/P9/P10 မလုပ်ရသေး | မလုပ်ရသေး |
| 9 | 2026-12-17 | Phase 5 — Reports + UI/UX polish (Testing) | commit `92c2113` + `bd06ac8` + `df6a6ce` (server); backend `GET /api/reports/assets/{list, per-person, warranty, age, stock-take, disposed}` + တစ်ခုချင်း `.csv` (ASSETS_READ gate; CSV `csvCell` formula-safe, UTF-8, CRLF အဆုံး) — list filter q/categoryId/status/locationId/custodian (UUID မမှန် 400) + count/total cost/byStatus/byCategory/byLocation; per-person custodian အလိုက် group (DISPOSED မပါ); warranty `months` default 3 (expired/dueSoon/upcoming); age/depreciation straight-line (age, useful life, due date, annual/accumulated/book value); stock-take `days` default 180 (LOST + ကာလအတွင်း verify မရှိ assets = discrepancy); disposed register (DISPOSE movement ရဲ့ နေ့စွဲ + disposalNote + wipedAt); frontend `/asset-reports` page — tab ၆ ခု (Asset list, Per person, Warranty expiry, Age & depreciation, Stock-take, Disposed register), filter + summary tiles + per-person card + Export CSV (လက်ရှိ filter အတိုင်း) + sidebar "Asset Reports" (assets.read); **UI/UX polish** — Asset Register table ACTIONS ခလုတ်များ မကျအောင် `flex-nowrap`၊ table min-width + sticky ACTIONS (desktop)၊ phone တွင် sticky ဖြုတ် (`asset-register-table` CSS)၊ code column nowrap၊ subtitle "total purchase cost" မှန်၊ reports tile label wrap; :8030 deploy PASS (gate 101/101, provenance df6a6ce, SSE); API စစ် — 6 JSON + 6 CSV (list 29 rows/30 lines, per-person 16 assets)၊ bad filter 400၊ no token 401; UI စစ် — tab ၆ ခုလုံး + mobile 390px (tile/filter/tab wrap၊ table card အတွင်း horizontal scroll) console error မရှိ; Phase 4 unit tests `backend/test/assets.test.ts` 12 ခု ထည့်၍ 50 passed, 0 failed | မလုပ်ရသေး |
| 10 | 2026-12-17 | Phase 5 — Asset reports unit tests (Testing) | commit `53eef2f` (server); `backend/test/asset-reports.test.ts` — test 11 ခု (report service ၆ ခု + CSV export ၆ ခု + controller routes/headers/defaults): list filter/totals/buckets/search + invalid UUID 400, per-person grouping/unassigned last, warranty states/window, age depreciation annual/accumulated/book/DUE_SOON/DUE/NO_LIFE, stock-take LOST/never/stale + period option, disposed movement date/note fallback/wipe, CSV header+row+formula guard+CRLF, controller CSV headers/filenames + JSON query defaults (warranty 3, stock 180); `test/run-all.js` SUITES ထဲ `asset-reports` ထည့်; Testing image (`ams-test-backend:latest`) ပေါ်တွင် run — **11 passed, 0 failed**; live :8030 list API (29 assets, 8,842,000 MMK) + CSV HTTP 200 smoke PASS; app code မပြောင်း၍ deploy မလိုပါ | မလုပ်ရသေး |
| 11 | 2026-12-17 | Phase 5 — Fresh-eyes review + fixes (Testing) | commit `805a667` (server); ပြင်ခဲ့သည် — stock-take summary `verified` ထဲ LOST (recent verified) ပါနေတဲ့ double-count ဖြုတ်၍ verified = !LOST && recent, notVerified = total − lost − verified (verified + notVerified + lost = total, discrepancy = notVerified + lost); per-person grouping က custodian စာလုံးအကြီးအသေး ကွဲလျှင် person ၂ ခုဖြစ်နေတာ case-insensitive ပေါင်းပြီး ပထမ spelling ပြ; accumulated depreciation formula ရှင်းလင်း (double round ဖြုတ်); per-person Card က `overflow-hidden` ဖြုတ်၍ card `overflow-x-auto` တစ်ခုတည်း; stock-take subtitle verified+notVerified+lost = total ရှင်းလင်း; test 12 ခု (custodian merge test အသစ် + stock buckets invariant) 12 passed, 0 failed; :8030 deploy PASS (gate 102/102, provenance 805a667, SSE); live API stock-take total 16 verified 3 notVerified 13 lost 0 discrepancy 13 invariant True; per-person names unique case; stock CSV 200; UI 390px — stock-take subtitle/tiles no clip, per-person card scroll auto, Export CSV 105×38 in view, no page overflow | မလုပ်ရသေး |
| 12 | 2026-12-18 | Phase 5 — Asset Reports CSV UTF-8 BOM (Testing) | commit `64184b0` (server); `AssetReportsController.sendCsv` မှာ `'﻿'` BOM ထည့်၍ Excel က မြန်မာစာနှင့် ဂဏန်းများကို UTF-8 အဖြစ် ဖတ်နိုင်စေရန် (CSV ၆ ခုလုံး) + controller test မှာ BOM assert; unit test 12 passed, 0 failed; compile PASS; :8030 deploy PASS (gate 104/104, provenance 64184b0, SSE); live :8030 CSV ၆ ခုလုံး HTTP 200, BOM `EF BB BF`, CRLF အဆုံး, header column အရေအတွက် မှန်, ဂဏန်းများ plain numeric (formula guard မထိ) | မလုပ်ရသေး |
| 13 | 2026-12-18 | Phase 5 — New asset modal UI/UX fine tune (Testing) | commit `86e63d5` (server); `Assets.tsx` New/Edit asset modal — form ကို section ခွဲ (Basic details, Specifications, Hardware, Purchase & depreciation; edit တွင် Status), Category မရွေးရင် spec hint ပြ, Category ရွေးလျှင် spec fields (CPU/RAM/Storage/GPU…) ကို Basic details အောက်တွင် ချက်ချင်းပြ, Cancel/Create ကို Modal sticky footer ထဲရွှေ့၍ phone တွင် scroll မလုပ်ဘဲ အမြဲမြင်, required (*) များကို client တွင် စစ်၍ inline error + ပထမ missing field focus/scroll, submit နေစဉ် button disable + Creating…/Saving…, success toast, label htmlFor/id ချိတ်; compile PASS; :8030 deploy PASS (gate 104/104, provenance 86e63d5, SSE); UI စစ် desktop 1280 + phone 390 — sections/spec/required stars မှန်, name မပြည့်မချင်း Create disable, Desktop + name ဖြင့် Create နှိပ်လျှင် CPU/RAM/Storage inline error + CPU focus, POST မသွား, dialog မပိတ်; mobile footer y=731 in view (dialog 63–781), inputs no overflow, page scrollWidth 390 | မလုပ်ရသေး |
| 14 | 2026-12-18 | Plan update — New Asset modal feedback (Category first, Custodian employee search) | Plan doc only — code မပြင်ရသေး; F1 — Category ကို Name* အရှေ့ရွှေ့ရန် (Asset code/spec fields က Category ပေါ်မူတည်); F2 — Custodian ကို AMS Employee (account) မှ type-and-search (`/users/directory`, EmployeePicker ပုံစံ) ရွေးနိုင်ရန်; D14/D15 Open Decisions ထည့်; implementation ကို Testing တွင် စမ်းပြီးမှ Prod အတွက် စဉ်းစားရန် | မလုပ်ရသေး |
| 15 | 2026-12-18 | Phase 5 follow-up — Category first + Custodian employee search (Testing) — **ပြီးပါပြီ** | commit `4b8b816` (server); frontend — modal Basic details အစီအစဉ် Category → Name* → Asset code → Location → Custodian; `CustodianPicker.tsx` အသစ် (active AMS employee fullName/username type-and-search + custodian master list + legacy value; dropdown in-view/scrollable; Enter/Esc; clear option) ကို New/Edit asset, Transfer, Bulk assign တွင် သုံး; Needs details datalist တွင် employees ထည့်; `/users/directory` load; backend — `assertCustodianName()` က master list အပြင် active user fullName (case-insensitive) လက်ခံ, CSV import validation တွင်လည်း active users ထည့်; test အသစ် (employee create/update/transfer/bulk-assign, disabled user ငြင်း, CSV employee row) — assets.test.ts 51 passed, 0 failed; backend/frontend compile PASS; :8030 deploy PASS (gate 104/104, provenance 4b8b816, SSE); live API CSV dry-run — Employee (Demo) valid 1, Nobody failed 1, imported 0; UI စစ် desktop 1280 + phone 390 — Category ပထမ, Name* ဒုတိယ, Desktop ရွေးလျှင် AST-DTP preview + Specifications ပေါ်, custodian “employee” → Employee (Demo) employee1, “admin1” → Administration Officer admin1, unfiltered 11 options (employees + Testing — IT master list), mobile dropdown x=28 w=319 bottom=757 above footer, page scrollWidth 390, POST မလုပ်ဘဲ Cancel | မလုပ်ရသေး |
| 16 | 2026-12-18 | Asset fields အသစ် — Condition, Invoice/PO ref, Custodian account ID, Residual value, Desktop/Laptop network specs, UPS category, Disposal Approved by (Testing) — **ပြီးပါပြီ** | commit `fda88e8` (server); backend — migration `20261218100000_asset_fields` (`condition`, `invoiceRef`, `custodianUserId` FK SetNull, `residualValue`, `disposalApprovedBy`); DTO/validation; `resolveCustodian()` (userId → master list → active user fullName); create/update/transfer/bulk-assign/import CSV + detail `custodianUser`; reports — Age depreciation uses residual (depreciable = cost − residual, book ≥ residual), Residual value column/CSV; Disposed register Approved by column/CSV; tests — assets.test.ts 52 passed, asset-reports.test.ts 12 passed (CSV header/row + residual math); frontend — `CustodianPicker` passes userId, Assets.tsx Condition select, Residual, Invoice/PO ref, Approved by, Custodian account in detail, transfer/bulk userId, AssetReports.tsx Residual + Approved by columns + formula note; backend/frontend compile PASS; :8030 deploy PASS (gate 104/104, provenance `fda88e8`, SSE); Testing data — Desktop/Laptop specs + Hostname/IP address/MAC address, UPS category + Capacity / VA + Battery type; live API — temp asset create/detail/age math (cost 1000, residual 200, life 4, age 2 → annual 200, accum 400, book 600) /dispose/disposed CSV/delete + 400 validation; UI စစ် desktop 1280 — New/Edit modal fields, Desktop specs, UPS specs, Approved by, Age & depreciation + Disposed register tables; phone 390 modal ပုံစံ OK | မလုပ်ရသေး |
| 17 | 2026-12-18 | Review commit `fda88e8` — fresh-eyes fixes (Testing) — **ပြီးပါပြီ** | commit `38533f8` (server); ပြင်ခဲ့သည် — (1) legacy custodian asset ကို Edit လုပ်ရာတွင် frontend က `custodianUserId: null` ပါပို့သဖြင့် `resolveCustodian()` က legacy name ကို ငြင်းပယ်သည့် bug — `data.custodianUserId == null` ဖြစ်လျှင် မပြောင်းသော name ကို ဆက်လက်သိမ်း; test ထည့်; (2) `CustodianPicker` က fullName တူသော active user နှစ်ဦးကို key တူ၍ တစ်ဦးသာ ပြသည့် bug — user option များကို user id ဖြင့် key ခွဲ၍ နှစ်ဦးလုံးပြ၊ username ဖြင့် sort, `valueUserId` prop ဖြင့် ရွေးထားသူကို မှန်ကန်စွာ highlight; (3) asset register CSV export (`csv()`) တွင် Condition, Invoice / PO ref, Residual value column မပါသည့် gap — export တွင် ထည့်၍ import/export round-trip ညီ; test ထည့်; (4) `reports.service.ts` residual math ရှိ မလိုအပ်သော `depreciable` variable ဖယ်၍ ရှင်းလင်း; `update()` ရှိ ထပ်နေသော `&& data.custodianUserId !== null` ဖယ်; စစ်ဆေးမှု — assets.test.ts 52 passed, asset-reports.test.ts 12 passed; backend/frontend compile PASS; :8030 deploy PASS (gate 104/104, provenance `38533f8`, SSE); live API — temp asset ဖြင့် CSV export header/row အသစ်များ စစ်, master-list custodian + `custodianUserId: null` edit စစ်, temp asset ဖျက် | မလုပ်ရသေး |
| 18 | 2026-12-18 | CustodianPicker — same full name active users check (Testing) — **ပြီးပါပြီ** | `assets.test.ts` — active user နှစ်ဦး fullName တူသော case ထည့် (user-1 / user-4 “Aung Aung”); create/update/transfer/bulk-assign တွင် ရွေးထားသော `custodianUserId` မှန်ကန်စွာ သိမ်းကြောင်း စစ် — 53 passed, 0 failed; live UI Testing — temp active user `zz_dup_emp` (fullName “Employee (Demo)”) ဖန်တီး၍ New asset modal CustodianPicker တွင် “Employee (Demo)” ရိုက်ရှာ — employee1 နှင့် zz_dup_emp နှစ်ဦးလုံး username နှင့်တကွ ပြကြောင်း စစ်; zz_dup_emp ကို ရွေး၍ asset သိမ်း — GET detail တွင် custodianUserId = `ee047fba-b769-44e5-aa9a-e117fb3a54be` (zz_dup_emp) မှန်ကန်စွာ သိမ်းကြောင်း စစ်; temp asset နှင့် temp user ကို ဖျက်ပြီး directory ပြန်စစ် (remaining 0) | မလုပ်ရသေး |
| 19 | 2026-12-18 | **PRODUCTION :80 deploy — Asset fields changes** (Condition, Invoice/PO ref, Custodian account ID, Residual value, Disposal Approved by, CSV export, CustodianPicker fixes) — **ပြီးပါပြီ** | Backups — `backups/ams-prod_2026-12-18_103329.sql.gz` (106 tables, 876K), `backups/ams-uploads_2026-12-18_103329.tgz` (243 files, 38M); migration dry-run — dump restored into scratch `ams_dryrun` on ams-test-db-1, `prisma migrate deploy` applied `20261218100000_asset_fields` (149 migrations total), 5 columns present, assets 3/users 33 intact, scratch dropped; first deploy attempt failed at frontend typecheck (`Assets.tsx` used `backdropClassName` prop missing from committed `Modal.tsx`; Prod untouched because build stopped before `up -d`) — fixed by removing the prop from `Assets.tsx` (commit `caa1504`); deploy — `NO_PULL=1 bash scripts/server/deploy-prod.sh` at HEAD `caa1504`, night gate 104/104 suites passed, images built/stamped `caa1504`, uploads volume guard OK, SSE gate PASS; verify — `/api/health` ok (db up, uploads ok, 243 files, 93 refs), `http://192.168.100.117/` 200, `_prisma_migrations` 149 finished newest `20261218100000_asset_fields`, assets columns condition/custodianUserId/disposalApprovedBy/invoiceRef/residualValue present, assets 3/users 33 unchanged, backend dist has `resolveCustodian` + residual report, frontend bundles have “Residual / salvage value” + “Approved by”, backend log no errors; unrelated working-tree changes restored after deploy; rollback plan A unused (still valid: code-only checkout of previous build + rebuild backend/frontend, migration additive); **not applied on Prod**: Desktop/Laptop Hostname/IP/MAC specs + UPS category (Prod has no Desktop/Laptop/UPS categories; needs Prod admin/API or approval to seed) | ပြီးပါပြီ (2026-12-18) |
| 20 | 2026-12-18 | Category setup — Server Service Tag + Firewall and NAS categories (Testing) — **ပြီးပါပြီ** | Testing data — Server category specs တွင် `service_tag` (label “Service Tag”, text, optional) ထည့်; Firewall category အသစ် (`AST-FIR-…`) + specs IP address, Ports, Throughput, Firmware (text, optional); NAS category ရှိပြီးသား (Bays, Disks, Capacity, RAID, IP Address) စစ်ပြီး မပြောင်း; စစ်ဆေးမှု — API create temp Server asset (`service_tag: SVC-TEST-1`, `AST-SRV-2612-0054`) နှင့် Firewall asset (`AST-FIR-2612-0055`) specs သိမ်းကြောင်း စစ်, temp ၂ ခု ဖျက်; UI New asset modal — Category dropdown တွင် Firewall/NAS/Server ပါ, Server ရွေးလျှင် “Service Tag” အကွက် ပေါ်, Firewall ရွေးလျှင် IP address/Ports/Throughput/Firmware ပေါ်; Prod တွင် မလုပ်ရသေး (Prod ၌ Server/NAS/Firewall category မရှိ) | မလုပ်ရသေး |
| 21 | 2026-12-18 | **PRODUCTION :80 — Desktop/Laptop network specs + UPS category (sysadmin)** — **ပြီးပါပြီ** | Sysadmin account ဖြင့် Prod API — Desktop category အသစ် (CPU*, RAM*, Storage*, GPU, OS, Motherboard, Hostname, IP address, MAC address); Laptop category အသစ် (CPU, RAM, Storage, GPU, Screen, OS, Hostname, IP address, MAC address); UPS category အသစ် (Capacity / VA, Battery type); audit_logs — 3 × `ASSET_CATEGORY_CREATED` + 3 × `ASSET_CATEGORY_SPECS_UPDATED` by `sysadmin`; verify — Prod DB `asset_categories` တွင် Desktop/Laptop/UPS specs ရှိ, Prod UI :80 asset modal (sysadmin login) — Category dropdown တွင် Desktop/Laptop/UPS ပေါ်, Desktop တွင် Hostname/IP address/MAC address ပေါ်, Laptop တွင် Hostname/IP address/MAC address ပေါ်, UPS တွင် Capacity / VA + Battery type ပေါ်; Prod assets 3/users 33 မပြောင်း | ပြီးပါပြီ (2026-12-18) |
| 22 | 2026-12-18 | **Modal `backdropClassName` prop commit + asset photo modal prop restore** — **ပြီးပါပြီ** | Commit `1e16a7e` — `Modal.tsx` ၏ `backdropClassName` prop (default `bg-black/40`) commit; `Assets.tsx` photo modal တွင် `backdropClassName="bg-slate-900/90"` ပြန်ထည့်; Testing deploy `NO_PULL=1 bash scripts/server/deploy-testing.sh` EXIT=0 (gate 104/104, provenance 1e16a7e); Production :80 deploy `NO_PULL=1 bash scripts/server/deploy-prod.sh` EXIT=0 (provenance 1e16a7e, health ok, uploads guard OK, SSE PASS); Testing/Prod images `1e16a7e`; bundle နှစ်ခုလုံးတွင် `bg-slate-900/90` ပါ; unrelated dirty files မူလအတိုင်း ပြန်ထားပြီး commit မလုပ်ပါ | ပြီးပါပြီ (2026-12-18) |
| 23 | 2026-12-18 | **PRODUCTION :80 — Server (Service Tag), Firewall, NAS categories (sysadmin)** — **ပြီးပါပြီ** | Testing row 20 အတိုင်း Prod တွင် category သုံးခု ဖန်တီး — Server (CPU, RAM [8GB–256GB], Storage, RAID Yes/No, OS, IP Address, **Service Tag**); Firewall (IP address, Ports, Throughput, Firmware); NAS (Bays number, Disks, Capacity, RAID Yes/No, IP Address); audit_logs — 3 × `ASSET_CATEGORY_CREATED` + 3 × `ASSET_CATEGORY_SPECS_UPDATED` by `sysadmin`; verify — Prod DB specs ရှိ, Prod UI :80 asset modal (sysadmin) — dropdown တွင် Server/Firewall/NAS ပေါ်, Server တွင် Service Tag အပါ အချက်အလက်များ ပေါ်, Firewall/NAS specs ပေါ်; Prod assets 3/users 33 မပြောင်း | ပြီးပါပြီ (2026-12-18) |
| 24 | 2026-12-18 | **Custodian — Department ရွေးချယ်နိုင်ခြင်း (Testing :8030)** — **ပြီးပါပြီ (Testing)** | Commit `9c34db7` — `GET /assets/departments` (active departments, `assets.read`); `resolveCustodian` / CSV import တွင် master list → active department → active employee အစဉ်လိုက် လက်ခံ; `CustodianPicker` တွင် department option + “department” badge; New/Edit asset, Transfer, Bulk assign, Needs details review တွင် ရွေးနိုင်; backend `test/assets.test.ts` 54 passed (department create/update/transfer/bulk/CSV/inactive refused); Testing deploy `NO_PULL=1 bash scripts/server/deploy-testing.sh` EXIT=0 (gate 104/104, provenance `9c34db7`); API live proof: `/assets/departments` 4 active, temp asset “administration department” → `Administration Department`, `custodianUserId=null`, temp asset deleted 200; UI proof :8030 New asset modal — “Admin” ရှာလျှင် “Administration Department — department” ပေါ်၊ ရွေးလျှင် field တွင် “Administration Department” ဖြည့်; Production :80 deploy မလုပ်ရသေး (`1e16a7e`) | ပြီးပါပြီ — Testing သာ (2026-12-18) |
| 25 | 2026-12-18 | **PRODUCTION :80 — Switch category + Deploy Both (Custodian Department feature `496dc17`)** — **ပြီးပါပြီ** | Prod တွင် Switch category မရှိကြောင်း စစ်တွေ့ → Testing specs အတိုင်း `sysadmin` ဖြင့် ဖန်တီး — Ports (8/16/24/48), Speed (1G/10G), Managed (Yes/No), IP Address; audit_logs `ASSET_CATEGORY_CREATED` + `ASSET_CATEGORY_SPECS_UPDATED` by `sysadmin`; Prod UI :80 asset modal — category dropdown တွင် Switch ပေါ်, auto code `AST-SWT-YYMM-0001`, specs ပေါ်; Custodian picker တွင် “Administration Department — department” ပေါ်; Testing deploy EXIT=0 (gate 104/104), Production deploy EXIT=0 (provenance 496dc17, health ok, uploads guard OK, SSE PASS); Testing/Prod backend+frontend အားလုံး `496dc17`; Production assets 4 / users 33 (မူလအတိုင်း); unrelated dirty files ပြန်ထား | ပြီးပါပြီ (2026-12-18) |
| 26 | 2026-12-18 | **PRODUCTION :80 — Keyboard, Monitor, Mouse categories (sysadmin)** — **ပြီးပါပြီ** | Testing specs အတိုင်း Prod တွင် category သုံးခု ဖန်တီး — Keyboard (Connection USB/Wireless, Type Full/Compact); Monitor (Size 19"/22"/24"/27", Resolution, Panel IPS/VA/TN, Ports HDMI/VGA/DP); Mouse (Connection USB/Wireless, Type Optical/Laser); audit_logs — 3 × `ASSET_CATEGORY_CREATED` + 3 × `ASSET_CATEGORY_SPECS_UPDATED` by `sysadmin`; Prod UI :80 asset modal (sysadmin) — dropdown တွင် Keyboard/Monitor/Mouse ပေါ်, auto code `AST-KEY-…` / `AST-MON-…` / `AST-MOU-…`, specs များ ပေါ်; Production assets 4 / users 33 မပြောင်း; code deploy မလို (data only) | ပြီးပါပြီ (2026-12-18) |
| 27 | 2026-12-18 | **TESTING :8030 — Production နှင့် Category/specs တူညီအောင် ဖြည့်ခြင်း (admin1)** — **ပြီးပါပြီ** | Prod နှင့် နှိုင်းယှဉ်တွေ့သော ကွာဟချက်များ ဖြည့် — Display /  Projector category အသစ် (Screen size, Resolution, Connection); specs ထည့် — Air Conditioning (Type, Capacity (BTU), Inverter), Electrical Equipment (Voltage, Power rating (W)), Furniture (Material, Dimensions), IT Equipment (Connection, Operating system, CPU, RAM, Storage), Office Equipment (Type, Dimensions), Printer / Copier (Connection, Color, Functions, Paper size), Vehicle (Registration no., Engine no., Model year, Fuel); verify — API နှိုင်းယှဉ် Testing 19 / Prod 19, onlyTesting 0, onlyProd 0, specDiffs 0; Testing UI :8030 asset modal — Display / Projector, IT Equipment, Vehicle specs ပေါ်; code deploy မလို (data only) | ပြီးပါပြီ (2026-12-18) |
| 28 | 2026-12-18 | **TESTING :8030 — Assets fields အသစ် — Owning department, Ownership type, Disposal date/method/proceeds** — **ပြီးပါပြီ** | commit `72aaa3b` (server); backend — migration `20261218120000_asset_extra_fields` (`departmentId` FK departments SetNull + index, `ownershipType`, `disposalDate`, `disposalMethod`, `disposalProceeds` Decimal(12,2)); DTO validation — ownershipType OWNED/LEASED/RENTED/DONATED, disposalMethod SOLD/SCRAPPED/DONATED/RETURNED, disposalProceeds ≥ 0, departmentId UUID; create/update/detail/list include department; CSV export/import columns Department, Ownership type, Disposal date, Disposal method, Disposal proceeds; disposed register uses explicit disposalDate first, adds Method/Proceeds columns + CSV; frontend Assets.tsx — Owning department select, Ownership type select, Disposal date/method/proceeds inputs when status DISPOSED, detail display; AssetReports.tsx — Method/Proceeds columns; tests — assets.test.ts 56 passed, asset-reports.test.ts 12 passed; frontend tsc PASS; prisma validate PASS; migration dry-run PASS; Testing deploy `NO_PULL=1 bash scripts/server/deploy-testing.sh` EXIT=0 (gate 104/104, provenance `72aaa3b`, SSE PASS, migration applied); live API — temp asset create/update/detail/delete (department Administration Department, ownership LEASED→RENTED, disposal SOLD/SCRAPPED, proceeds 123.45/50) PASS; UI :8030 — New asset modal Owning department (4 depts) + Ownership type (Owned/Leased/Rented/Donated), Edit modal status DISPOSED → Disposal date/method/proceeds fields, detail modal shows Owning department/Ownership type/Disposal date/method/proceeds; Production :80 မထိပါ (prod frontend `496dc17`, migrations 149) | ပြီးပါပြီ — Testing သာ (2026-12-18) |
| 29 | 2026-12-18 | **PRODUCTION :80 — Assets deploy at commit `322e8ac`** (extra asset fields, shared attachment panel, DDR3 + RAM Speed/Type seed, Custodian beside Owning department) — **ပြီးပါပြီ** | Commits — `72aaa3b` extra fields (Owning department, ownership type, disposal date/method/proceeds), `6b49d10` disposalProceeds type fix, `899ed6e` shared `AttachmentPanel` + asset attachments + migration `20261218150000_asset_attachments`, `3cdcffb` DDR3 option + Custodian field beside Owning department, `6290fca`/`322e8ac` migration `20261218160000_asset_ram_fields`; Testing deploy PASS; Prod pre-deploy — backup `backups/ams-prod_2026-12-18_160530.sql.gz` (106 tables), migration dry-run PASS; deploy — `scripts/server/deploy-prod.sh` PASS (night gate 104/104, SSE gate PASS, provenance `322e8ac`, images built 2026-12-18 16:33–16:43 UTC, containers recreated 16:45 UTC); Prod DB — 152 migrations, newest `20261218160000_asset_ram_fields`; assets 7 (all ACTIVE), categories 19, asset_accessories 0; Desktop/Laptop/Server specs include RAM Speed + RAM Type (DDR3/DDR4/DDR5); Prod UI — build `322e8ac`, New asset modal (Category=Desktop) shows RAM Speed + RAM Type with DDR3, Owning department/Custodian adjacent, detail AST-DTP-2612-0005 shows RAM Speed 3200 / RAM Type DDR4 + Invoice / bill attachments panel; `IT Equipment` category remains (0 assets, 7 specs) | ပြီးပါပြီ (2026-12-18) |
| 30 | 2026-12-19 | Production `322e8ac` recheck against Plan — **ပြီးပါပြီ** | Rechecked code (`322e8ac`..HEAD assets files no diff), Prod DB (7 assets, 19 categories, 152 migrations, 0 active accessory links, `IT Equipment` 0 assets / 7 specs) and Prod UI (build `322e8ac`; RAM fields, Custodian beside Owning department, attachment panel); findings — row 28 Prod note superseded by row 29, D10 `IT Equipment` decision still open, optional P6/P9/P10 not implemented; no code or data changed | — |
| 31 | 2026-12-19 | **PRODUCTION :80 — P9 deploy at commit `1fae4d9`** (transfer/bulk-assign checkbox — attached peripherals ပါ လွှဲ/assign) — **ပြီးပါပြီ** | commit `1fae4d9` (server; origin/main သို့ push ပြီး) — `feat(assets): include attached peripherals in transfer and bulk assign (P9)`; Testing :8030 deploy PASS (gate 104/104, provenance `1fae4d9`, SSE PASS); Prod pre-deploy — backup DB `backups/ams-prod_2026-12-19_045519.sql.gz` (106 tables, 888K) + uploads `backups/ams-uploads_2026-12-19_045520.tgz` (242 files, 37M); migration dry-run PASS (backup → scratch `ams_dryrun`, `prisma migrate deploy` — 152 migrations, no pending migrations; P9 has no new migration; scratch dropped); deploy — `NO_PULL=1 bash scripts/server/deploy-prod.sh` EXIT=0 (unrelated dirty files stashed/pop; night gate 104/104, SSE gate PASS, uploads mount OK, health `ok`, provenance backend+frontend `1fae4d9`, containers recreated 2026-12-19 04:57 UTC); Prod DB — 152 migrations (newest `20261218160000_asset_ram_fields`), assets 7, categories 19, active accessory links 0; Prod verification — `http://192.168.100.117/` 200, served frontend bundle has `Also transfer attached peripherals` + `Also assign attached peripherals`, backend dist has `attachedPeripherals`, backend logs no errors; rollback plan A unused (still valid: `git checkout 219f214`, rebuild backend+frontend with `BUILD_COMMIT=219f214`, `up -d --no-deps backend frontend`, back to main; P9 adds no migration) | ပြီးပါပြီ (2026-12-19) |
| 32 | 2026-12-19 | **PRODUCTION :80 — Review filter + attachment preview deploy at commit `8eea4ca`** (Review worklist — category/custodian/required spec သာ; attachment photo/PDF preview) — **ပြီးပါပြီ** | commit `8eea4ca` (server; origin/main သို့ push ပြီး — docs commit `68b195b`); `fix(assets): scope review list to category/custodian/specs; preview bill attachments`; changes — `incomplete()` filter မှ supplier/usefulLife/depreciationMethod ဖယ်၍ category/custodian/required spec သာ စစ်, Review tab စာသား/empty label update, `AttachmentPanel` တွင် photo/PDF Preview ခလုတ် + full-screen overlay (image `<img>`, PDF `PdfPreview`); tests — `assets.test.ts` 59 passed, 0 failed; backend/frontend `tsc --noEmit` PASS; Testing :8030 deploy PASS (gate 104/104, provenance `8eea4ca`, SSE PASS; browser verified — Review tab 18 rows, PNG 240×160 preview + PDF canvas “Invoice test PDF”, temp attachments deleted); Prod pre-deploy — backup DB `backups/ams-prod_2026-12-19_053608.sql.gz` (106 tables, 888K) + uploads `backups/ams-uploads_2026-12-19_053608.tgz` (243 files, 37M); migration dry-run PASS (backup → scratch `ams_dryrun`, `prisma migrate deploy` — 152 migrations, no pending migrations; `8eea4ca` has no new migration; scratch dropped); deploy — `NO_PULL=1 bash scripts/server/deploy-prod.sh` EXIT=0 (unrelated dirty files stashed/pop; night gate 104/104, SSE gate PASS, uploads mount OK, health `ok`, provenance backend+frontend `8eea4ca`, containers recreated 2026-12-19 05:38 UTC); Prod DB — 152 migrations (newest `20261218160000_asset_ram_fields`), assets 7, categories 19, active accessory links 0, asset_attachments 1; Prod verification — `http://192.168.100.117/` 200, served frontend bundle has new review copy + preview code, `/api/assets/incomplete` returns 3 rows (`AST-DIS-2610-0001`, `AST-PRI-2610-0001`, `AST-PRI-2610-0002`; all `['custodian']`), backend logs no errors; rollback plan A unused (still valid: `git checkout 1fae4d9`, rebuild backend+frontend with `BUILD_COMMIT=1fae4d9`, `up -d --no-deps backend frontend`, back to main; `8eea4ca` adds no migration) | ပြီးပါပြီ (2026-12-19) |
| 33 | 2026-12-19 | Plan D10 — `IT Equipment` category ဆုံးဖြတ်ချက် — **ပြီးပါပြီ** | commit `0856d0c` (server; origin/main သို့ push ပြီး); **Option C — ဆက်ထား** (2026-12-19); facts — Prod/Testing asset 0, spec fields 7 (Connection, Operating system, CPU, RAM, RAM Speed, RAM Type, Storage) Testing/Prod တူညီ, asset code `AST-ITE-*` 0, code logic မှီခိုမှု မရှိ (comment/example/test fixture သာ), PR line category free text (Testing 7 lines, Prod 0); §၃.၃ + D10 + Phase 1 step 2 + header updated; category data မပြောင်း, deploy မလုပ် | — |
| 34 | 2026-12-19 | Attachment preview wheel zoom (commit `f231afd`) — Testing :8030 — **ပြီးပါပြီ** | commit `f231afd` (`fix(assets): add wheel zoom to attachment photo preview`) — `AttachmentPanel.tsx` image preview uses shared `ZoomableImage` (wheel/pinch zoom, drag-pan, double-click, −/%/+ controls); PDF preview unchanged; frontend `tsc --noEmit` PASS; Testing :8030 deploy PASS (gate 104/104, SSE PASS, provenance `f231afd`, containers recreated 2026-12-19 06:33 UTC); browser — `AST-MOU-2612-0040` photo preview: WheelEvent deltaY -120 → 100%→120% (`scale(1.197)`), deltaY 400 → 100%, overlay close OK; Prod not touched; pushed to origin/main with `f6dbd86` (`0856d0c..f6dbd86`) | — |
| 35 | 2026-12-19 | **PRODUCTION :80 — Attachment preview header + gold Download button deploy at commit `f6dbd86`** (photo zoom commit `f231afd` ပါ ရောက်) — **ပြီးပါပြီ** | commits `f231afd` + `f6dbd86` (`fix(assets): polish attachment preview header and download button`), server origin/main `f6dbd86`; changes — preview header filename ရှေ့ 3px gold bar, file size + type (`79 KB · JPEG` / `80 KB · PDF`), Download button gold bg + dark text, shared `formatSize()`; frontend `tsc --noEmit` PASS; Testing :8030 deploy PASS (gate 104/104, SSE PASS, provenance `f6dbd86`, containers recreated 2026-12-19 06:47 UTC; browser — image header `photo_2026-10-25_16-56-52.jpg | 79 KB · JPEG | Download | ×`, gold bar 3px rgb(201,162,39), button bg rgb(201,162,39) text rgb(15,23,42) weight 600, Download anchor blob + filename OK no error; PDF header `INVOICE-2026.pdf | 80 KB · PDF`; preview/detail closed); Prod pre-deploy — backup DB `backups/ams-prod_2026-12-19_065203.sql.gz` (106 tables, 888K) + uploads `backups/ams-uploads_2026-12-19_065203.tgz` (242 files, 37M); migration dry-run PASS (backup → scratch `ams_dryrun`, `prisma migrate deploy` — 152 migrations, no pending migrations; `f231afd`/`f6dbd86` have no new migration; scratch dropped); deploy — `NO_PULL=1 bash scripts/server/deploy-prod.sh` EXIT=0 (unrelated dirty files stashed/pop; night gate 104/104, SSE gate PASS, uploads mount OK, health `ok`, provenance backend+frontend `f6dbd86`, containers recreated 2026-12-19 06:54:55 backend / 06:55:06 frontend UTC); Prod DB — 152 migrations (newest `20261218160000_asset_ram_fields`), assets 7, categories 19, asset attachments 1; Prod verification — `http://192.168.100.117/` 200, `/api/health` 200, served bundles `AttachmentPanel-CPRubXX2.js` (gold header classes) + `ZoomableImage-Dx1s8IiQ.js`, backend logs no errors; rollback plan A unused (still valid: `git checkout 8eea4ca`, rebuild backend+frontend with `BUILD_COMMIT=8eea4ca`, `up -d --no-deps backend frontend`, back to main; no migration) | ပြီးပါပြီ (2026-12-19) |
