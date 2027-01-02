# Odometer Photo Error — Audit Report and Implementation Plan

**Date:** 2027-01-02 (Yangon)  
**Scope:** Car Request (Telegram Ready / Back at Office) and Ferry Trip (`/ferry` Start / End) odometer photo capture  
**Audit source:** Production and Testing audit logs (`/api/audit-logs`), read with `sysadmin` on 2027-01-02. All queries were read-only.  
**Code reference:** Server repo `/opt/admin` at `HEAD d1ff4a2` (parent `cdb24bd` = production build). All line refs below are from this server HEAD. The local workspace copy at `C:\BlessTech_Admin\ams` is older (`78da3fc`) and is not used for line refs.  
**Later change:** Photo size rule fix (RC-1) is in commit `97cfe43`; message constant cleanup is `d64a5b5`; docs commit is `694576d`; `odometer-evidence-guard.test.ts` passes 12/12. Deployed to testing `:8030` and production `:80` on 2027-01-02 (production deploy log `/tmp/ams-deploy-prod-694576d.log`). Testing `:8030` also passed a real HTTP upload E2E (section 3.1.2) and a Telegram ferry bot flow E2E (section 3.1.3). RC-14 and RC-15 are fixed in `ed7584e`, verified on testing `:8030` (`9a1a39f`, section 3.1.4), and deployed to production `:80` at `dda85e0` on 2027-01-02 (production deploy log `/tmp/ams-deploy-prod-dda85e0.log`, section 3.1.5). RC-16 (old refused photo reuse guard and ferry start wording) is fixed in commit `ebe101a` and verified on testing `:8030` (section 3.1.6). RC-17 (ferry return message names the vehicle; same-photo return refusal asks for a new photo; clearer panel rejection line) is fixed in commit `a205c9c`, simplified in `064e981`, and verified on testing `:8030` (image `064e981`, section 3.1.7). RC-16 and RC-17 were deployed to production `:80` at `6a0e7ed` on 2027-01-02 (log `/tmp/ams-deploy-prod-6a0e7ed.log`, rollback target `dda85e0`, section 3.1.8). RC-9 (below-last-return desk alert and one-click override) is fixed in commit `3335868` with live E2E `scripts/server/verify-rc9-below-return-e2e.js` (`2f5e609`), verified on testing `:8030`, and is already in production since `6a0e7ed`. The production `:80` UI was then browser-checked read-only (Ferry Trips panel and Settings → Driver Messages, section 3.1.9); that check found RC-18 (same-call close showed a resolved trip as rejected / kilo not recorded; old saved `rejectSamePhotoFerry` wording not upgraded; rejection line said “no return photo on file” without checking the photo). RC-18 is fixed in `6211e84`, verified on testing `:8030` (section 3.1.9), and deployed to production `:80` at `6211e84` on 2027-01-02 (log `/tmp/ams-deploy-prod-6211e84.log`, rollback target `6a0e7ed`, section 3.1.10). All later fixes in this document (sections 3.1.14–3.1.27, including Car prompt buttons/cleanup and Ferry return-done bold wording) were also deployed to production `:80`; the current production build is **`a71de7d`** (rollback target `3f999c2`, sections 3.1.26 and 3.1.27). Earlier sections that say “testing only” or “production not touched” describe the state at that time; they are now deployed.  
**Report location:** Repo `docs/` (server path `/opt/admin/docs`)

---

## 1. Executive Summary (အနှစ်ချုပ်)

Production audit log ကို ဝင်စစ်ပြီးနောက် အဓိကတွေ့ရှိချက်များ:

1. **Car Request — ဓာတ်ပုံကြောင့် အမှန်တကယ် error ဖြစ်နေသည်။**
   - 2026-12-24 တွင် CAR-202612-0099 ၏ BACK ဓာတ်ပုံ (962×271 px) ကို **နှစ်ကြိမ်ဆက်တိုက် ငြင်းခဲ့သည်**။ Driver က ဓာတ်ပုံအသစ်ပို့ပြီး ၂၉ စက္ကန့်အကြာ လက်ခံသွားသည်။
   - အကြောင်းရင်းက `odometer-capture.service.ts` ထဲက **400×400 px အနည်းဆုံးစည်းမျဉ်း** ဖြစ်သည်။ Dashboard ကို အကျယ်ရှည်ပြီး နိမ့်အောင် crop လုပ်ထားသော ဓာတ်ပုံ (962×271) သည် ဖတ်နိုင်သော်လည်း width/height နှစ်ခုလုံး ≥ 400 မဖြစ်သဖြင့် ငြင်းခံရသည်။ ဤအချက်ကို **`97cfe43` (message cleanup `d64a5b5`) တွင် ပြင်ပြီးပါပြီ** — rule အသစ်က short edge ≥ 200 px နှင့် total pixels ≥ 80,000 ဖြစ်သည်; `odometer-evidence-guard.test.ts` **12/12 pass** ဖြစ်ပြီး testing `:8030` အပြင် production `:80` မှာလည်း 2027-01-02 တွင် deploy လုပ်ပြီးပါပြီ (အသေးစိတ် section 3.1)။
2. **Car နှင့် Ferry flow ကြားတွင် pending odometer ရောနှောနေသည် (Cross-flow bug)။**
   - Production audit တွင် `180,425` နှင့် `180,749` သည် **6P5997 ကား၏ ferry start ကြိုးစားမှုများ** ဖြစ်သော်လည်း Car assignment (9F1213 / 4E2241) ၏ pending odometer အဖြစ် ရောက်နေသည်။ Admin note က “old build ec6246e” ဟု ဖော်ပြထားသည်။
   - Server HEAD `d1ff4a2` တွင် ဤပြဿနာအတွက် **W2/P3 fix များ ပါပြီး** — stale car pending ကို ဖျက်ပြီး open ferry ကို ပို့သည်။ Ferry start မလုပ်မီ live car assignment ရှိလျှင် ပိတ်သည်။ Ferry pick လုပ်ချိန်တွင် driver ရဲ့ dangling car pending ကို ရှင်းသည်။ ဆက်စပ် regression test များလည်း ရှိသည် (section 3.2)။
3. **Ferry Trip — ဓာတ်ပုံ rejection မရှိပါ။ ဂဏန်း guard က trip ကို ပိတ်ဆို့ခဲ့သည်။**
   - 2026-12-31 တွင် 9F1213 ၏ ferry start အတွက် `343,156` (last return 343,174 ထက်နည်း), `3,413,133` (extra digit), `343,173` (၁ km သာ နည်း) ဟူသော ဂဏန်း ၃ ကြိမ် ငြင်းခံရသည်။
   - Trip သည် 2027-01-01 05:00 Yangon cutoff တွင် auto-release ဖြစ်ပြီး Admin က နောက်မှ `343,156 → 343,173` ဖြင့် manual ပြီးစီးခဲ့သည်။ ဓာတ်ပုံ မရှိပါ။
   - 2026-12-23 တွင်လည်း 9F1213 start `342,832` သည် last return `342,833` ထက် ၁ km နည်းသဖြင့် ငြင်းခံရပြီး နောက်မှ `342,844` ဖြင့် လက်ခံခဲ့သည်။
4. **Server HEAD `d1ff4a2` တွင် ပြင်ပြီးသားနှင့် မပြင်ရသေးသော အချက်များ။**
   - **ပြင်ပြီး:** Photo error wording (“ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ” မဟုတ်တော့ပါ — ဂဏန်းအသစ် + ဓာတ်ပုံအသစ် တောင်းသည်); rejected photo ကို pending အဖြစ် ပြန်မထားတော့ဘဲ ဖျက်သည်; document ပို့လျှင် “Photo အဖြစ် ပြန်ပို့ပါ” ဟု ပြန်ဖြေသည်; ferry START/END တွင် 200 km upper-bound guard ရှိသည်; `FERRY_END_PHOTO_LATE` နှင့် `CAR_ODOMETER_PENDING_CLEARED` source ရှိသည်။
   - **ပြင်ပြီး (ထပ်တိုး):** 400×400 photo size rule ကို `97cfe43` / `d64a5b5` တွင် short-edge + pixel-area rule ဖြင့် အစားထိုးပြီး၊ test ကို update လုပ်ကာ 12/12 pass ဖြစ်သည်။ Production `:80` ကို 2027-01-02 တွင် `694576d` နဲ့ deploy လုပ်ပြီး (backup ယူ၊ gates pass၊ rollback target `cdb24bd`)၊ production container ထဲတွင် 962×271 / 408×248 လက်ခံပြီး 96×96 ငြင်းကြောင်း စစ်ပြီးသည်။
   - **ပြင်ပြီး (RC-9):** below-last-return rejection အတွက် admin alert နှင့် one-click override (`3335868`, E2E `2f5e609`) ရှိပြီး production `6a0e7ed` တွင် ပါပြီ။
   - **မပြင်ရသေး:** image document ကို odometer အဖြစ် တိုက်ရိုက်မလက်ခံခြင်း (HEAD က ရည်ရွယ်ချက်ရှိရှိ ပြန်ပို့ခိုင်းသည်); RC-9 တွင် driver ကို “Administration ပြင်နေသည် / စောင့်ပါ” ဟု သီးသန့်ပြသည့် status မရှိသေးခြင်း၊ ယခင် return မြင့်နေမှုကို ဖော်ထုတ်သည့် consistency check မရှိသေးခြင်း; RC-18 fix (`6211e84`) ကို production သို့ မတင်ရသေးခြင်း။
   - **Source မတွေ့ (ဆုံးဖြတ်ပြီး — external one-time correction, ကုဒ်မထည့်):** Production audit တွင် `CAR_ODOMETER_START_BACKFILLED` (2026-12-30, user `phoopyae`, 2 rows) ရှိသည်။ သို့သော် server HEAD source/test တွင် ဤ action မတွေ့ပါ။ 2027-01-02 တွင် “external one-time correction” အဖြစ် doc မှတ်ပြီး ကုဒ်မထည့်ဘဲ ထားရန် ဆုံးဖြတ်သည်; ဤ case ထပ်ပေါ်လာမှသာ feature လုပ်မည် (section 3.7)။
5. **Build references:** Server repo HEAD `d1ff4a2` (parent `cdb24bd` = production build); testing backend `7c6ebf8` (older); old local workspace `78da3fc` (stale). ဤ report ရဲ့ line refs အားလုံးကို server HEAD `d1ff4a2` နှင့် တိုက်စစ်ထားသည်။

---

## 2. Production Audit Evidence

Times are converted from UTC to Yangon (+06:30).

### 2.1 Production Car Request — `CAR_ODOMETER_REJECTED` (total 15)

| Yangon time | Record / doc | Vehicle | Stage | Reading | Reason / outcome |
|---|---|---|---:|---:|---|
| 2026-12-31 09:26:51 | `2c56b0ef…` / CAR-202612-0118 | 9F1213 | READY | 236,035 | Below last return 343,100. Resent `343,100` at 09:29:11 (accepted); BACK 343,119 at 10:47:13 |
| 2026-12-30 17:43:53 | `9e680653…` / CAR-202612-0110 | 4E2241 | READY | 180,749 | Below last return 235,930. Later audit says 180,749 belongs to 6P5997 ferry start; pending cleared; start inferred 235,959 |
| 2026-12-30 08:38:21 | `920d92bd…` | 5P8390 | BACK | 150,402 | Below departure 168,222 (typo). Accepted BACK 168,249 at 08:40:01 |
| 2026-12-24 09:30:37 | `4fda0c59…` / CAR-202612-0099 | — | BACK | 180,591 | **Photo refused: 962×271 px, minimum 400×400** |
| 2026-12-24 09:29:54 | same | — | BACK | 180,590 | **Photo refused: 962×271 px, minimum 400×400** |
| 2026-12-24 09:01:06 | same | — | BACK | 180,591 | Accepted with a photo (READY 180,590 accepted at 09:29:29) |
| 2026-12-18 07:10:04 | `6fc7f7e4…` / CAR-202612-0058 | 9F1213 → corrected 4E2241 | READY | 180,425 | Below 9F1213 last return 342,668. Admin correction: trip was assigned 9F1213 by mistake; pending 180,425 belongs to 6P5997 ferry; moved to 4E2241; recorded 235,471 → 235,510 |
| 2026-12-17 19:01:59 | same | 9F1213 | READY | 180,425 | Below last return 342,593; later corrected as above |
| 2026-12-17 17:33:27 | same | 9F1213 | READY | 180,395 | Below last return 342,593; corrected as above |
| 2026-12-17 13:10:23 | same | 9F1213 | READY | 235,471 | Below last return 342,593; corrected as above |
| 2026-12-15 11:07:55 | `f06e3c67…` | — | BACK | 167,739 | Same photo as departure. Resent new photo; accepted at 11:09:34 |
| 2026-12-14 12:43:24 | `2b92db77…` | 4E2241 | READY | 235,359 | Below last return 342,444 (4E2241 had wrong prior data; fixed later). Accepted READY later; BACK at 14:56:06 |
| 2026-12-14 12:26:19 | `1c6d3e6a…` | — | BACK | 167,699 | Same photo as departure. Accepted later; corrected 2026-12-28 |
| 2026-12-14 12:25:33 | same | — | BACK | 167,700 | Same photo as departure. Accepted later |
| 2026-12-11 17:11:25 | `47470b05…` | — | BACK | 342,329 | Below departure 342,423. Accepted BACK at 18:16:44 |

One rejection row was by `sysadmin` (web) on 2026-12-14; all others were `driver-telegram`.

### 2.2 Production Ferry Trip — `FERRY_START_REJECTED` (total 4)

| Yangon time | Trip | Vehicle | Reading | Reason / outcome |
|---|---|---|---:|---|
| 2026-12-31 19:20:47 | `5374a279…` | 9F1213 | 343,173 | Below last return 343,174 (1 km only). Trip auto-released 2027-01-01 05:00; manual completion 11:57 with start 343,156 / end 343,173, no photos |
| 2026-12-31 18:27:33 | same | 9F1213 | 3,413,133 | More than 200 km above last return 343,174 (extra digit) |
| 2026-12-31 18:09:32 | same | 9F1213 | 343,156 | Below last return 343,174 |
| 2026-12-23 18:09:57 | `394078d2…` | 9F1213 | 342,832 | Below last return 342,833 (1 km only). Resent 342,844; accepted 18:11:15; trip closed 19:41 |

### 2.3 Production Ferry Trip — `FERRY_END_REJECTED` (total 4)

| Yangon time | Trip | Reading | Reason / outcome |
|---|---|---:|---|
| 2026-12-24 08:29:46 | `5c959df9…` | 142,886 | Below departure 342,860. Trip closed 09:00 |
| 2026-12-23 20:42:10 | `2b798fce…` | 235,749 | Below departure 253,700. Later corrected |
| 2026-12-21 08:54:49 | `5422e268…` | 150,084 | Below departure 1,500,056 (start had an extra digit). Later corrected |
| 2026-12-14 19:06:08 | `807c398d…` | 149,830 | Same photo as start. Trip closed next day after correction |

Production `FERRY_END_PHOTO_LATE` count is 0.

### 2.4 Testing server (comparison)

- `CAR_ODOMETER_REJECTED` total 16; recent 2026-12-24 to 2026-12-27 were 4 number-guard errors and 1 test photo-size error (408×248).
- `FERRY_END_PHOTO_LATE` total 1 (2026-12-31). No recent ferry photo rejection.
- Testing build `7c6ebf8` and server HEAD `d1ff4a2` contain late-photo handling and the newer photo/ferry guards. Old local checkout `78da3fc` does not.

### 2.5 Deep Detail Check — photos, chain of events, tests

#### A. Ferry 5374a279 (2026-12-31) — chain proven from audit + photos

1. 09:55Z (16:25 Yangon): CAR-202612-0123 on 9F1213 (driver Kyaw Thiha Maw) READY 343,139 accepted.
2. 10:39Z (17:09 Yangon): same car BACK typed **343,174** accepted by Telegram (`CAR_ODOMETER_RECORDED`, driver-telegram).
3. 11:39Z (18:09 Yangon): Lay Win starts ferry on 9F1213 and sends **343,156** with a photo. The photo clearly reads **343,156** (timestamp on photo 18:07).
4. 11:57Z: Lay Win sends **3,413,133** with a photo that reads **343,139** — human typing error (extra/moved digits).
5. 12:50Z: Lay Win sends **343,173** with a photo that clearly reads **343,173** — correct reading, but still rejected because last recorded return is 343,174.
6. 22:30Z: trip still open with no accepted START → auto-release at 05:00 Yangon cutoff.
7. 2027-01-01 04:23Z (10:53 Yangon): sysadmin corrects CAR-202612-0123 BACK from **343,174 → 343,147** (`CAR_ODOMETER_RECORDED`, `previousKm: 343174`).
8. 04:27Z: Admin completes the ferry trip with 343,156 → 343,173, no photos.

**Conclusion:** The ferry driver's final photo and number were correct. A **human typing error on the previous car return (343,174 instead of 343,147)** raised the vehicle's last return above the next real departure. The **code guard was mathematically right**, but the system had **no fast recovery** at rejection time, so the trip waited 15 hours and needed manual completion. This is **upstream human data error + code/process gap**, not a ferry photo error.

#### B. Production photo-size case (CAR-202612-0099, 2026-12-24)

- Two `CAR_ODOMETER_REJECTED` rows: BACK 180,590 and 180,591, both reason `The odometer photo must be at least 400×400 pixels (this one is 962×271)`.
- Driver was `Internal Test Driver` in production data, so this was a production test trip, not a public driver. The code path is the same for all drivers.
- 29 seconds after the second refusal, BACK 180,591 was accepted with a photo. READY 180,590 was already accepted at 02:59:29Z.
- Local reproduction on old checkout `78da3fc` (real `OdometerCaptureService`, Bun):
  - 962×271 → **REJECTED**: `The odometer photo must be at least 400×400 pixels (this one is 962×271)`
  - 408×248 → **REJECTED**: same reason
  - 800×600 control → **ACCEPTED**
- Server HEAD `d1ff4a2` still had the same rule at `backend/src/cars/odometer-capture.service.ts` lines 83–84 and 112–126. **Fixed** in `97cfe43` (message constant cleanup `d64a5b5`); see section 3.1.
- **Conclusion:** pure **code error** in the photo size rule. It is now fixed and the rule test passes 12/12.

#### C. Driver wording — old checkout vs server HEAD

- Old checkout `78da3fc`: `odoRejectedText()` returned the old `rejectGeneric` wording “ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ — ဂဏန်းကို စစ်ပြီး ပြန်ရိုက်ထည့်ပါ” for photo errors. That was a code error, but it is **not** the HEAD wording.
- Server HEAD `d1ff4a2`:
  - `driver-templates.ts` line 1069: `rejectGeneric` now says “မှန်သော ဂဏန်းအသစ်နှင့် odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ — ဓာတ်ပုံအဟောင်းကို အသုံးမပြုတော့ပါ။”
  - `telegram.service.ts` `odoRejectedText()` lines 5642–5677 uses this template for unknown/photo errors.
  - `test/telegram-odo-reject-templates.test.ts` lines 69 and 134 expect the new number+new-photo wording for `Attach a photo of the odometer`; line 171 asserts the driver text does **not** include “ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ”.
- **Conclusion:** RC-2 wording is **fixed in server HEAD**. It still has no dedicated `rejectPhoto` template, but the generic wording no longer contains the false “photo saved, resend number only” claim. The old local test result must not be used as HEAD evidence.

#### D. Server HEAD source checks (verified against `d1ff4a2`)

- **Photo routing:** `routePhotoToOwner()` at `telegram.service.ts` lines 3714–3753 checks a car pending capture first; if it is live, the car gets the photo. If the pending is stale, it is discarded and an open ferry photo is routed by `handleOpenFerryPhoto()` (lines 3755–3773). Stale car pending yields to the open ferry.
- **Text routing:** outer handler lines 934–945 calls `handleOdoText()` first, but `handleOdoText()` (lines 4604–4622) clears an invalid/stale pending capture and returns `false`, so the ferry text handler runs next.
- **Ferry start vs live car:** `ferry.service.ts` `startForDriver()` lines 492–527 blocks a driver who still has a live car assignment. `ferry-telegram.service.ts` line 184 calls `discardDanglingCarPendingForDriver()` after a successful start; that method is at `telegram.service.ts` lines 6215–6225.
- **Cross-flow tests in HEAD:** `test/telegram-odo-auto-accept.test.ts` lines 419–483 covers “open ferry consumes photo before stale car auto BACK” and “stale explicit car pending yields to an open ferry trip and is cleared”; `test/ferry-telegram-flow.test.ts` lines 403–410 covers dangling car pending cleared on ferry start, and lines 779–829 cover open ferry photo not swallowed by car auto-odo.
- **Ferry guards:** `ferry.service.ts` `attachStart()` (lines 587–660) has below-last-return guard and 200 km upper-bound guard at lines 617–635. `attachEnd()` (lines 673–710) has the 200 km upper-bound guard at lines 692–703. Tests exist in `test/ferry-corrections.test.ts` lines 614–715.
- **PENDING clear:** `cars.service.ts` line 4768 writes `CAR_ODOMETER_PENDING_CLEARED`; `telegram.service.ts` `discardPendingOdo()` lines 6227–6265 clears the row, memory, and non-evidence photo.
- **Rejected photo is not reused:** `recordOdoReading()` catch block lines 5729–5740 audits the rejection and calls `discardPendingOdo()`; it no longer re-arms the refused photo. `handleOdoText()` lines 4653–4658 also drops a rejected pending photo and only reads a new unused inbound photo (`recentOdoPhoto()` lines 4571–4602).
- **Document handling:** `telegram.service.ts` lines 730–734 calls `handleOdoDocument()` (lines 3820–3840). It does **not** ingest document bytes; it replies with template `odoDocumentAsPhoto` (`driver-templates.ts` line 1058): “ဒီဓာတ်ပုံကို Document အဖြစ် ပို့ထားပါတယ် — ... Photo အဖြစ် ပြန်ပို့ပါ။” Tests: `ferry-telegram-flow.test.ts` lines 967–1015.
- **Backfill action:** `CAR_ODOMETER_START_BACKFILLED` is not found in server HEAD `backend/src` or `backend/test`. Production audit has two rows (2026-12-30T16:09:29Z, user `phoopyae`, records `f46d329c…` and `9e680653…`) with note “Missing departure capture: driver went NOTED -> BACK_AT_OFFICE without READY on old build. Inferred 235959 ... no start photo/timestamp exists; left null.” Source for this action is unverified in HEAD.
- **Photo-size test updated:** `test/odometer-evidence-guard.test.ts` now asserts the short-edge/pixel-area rule (199×500 refused, 250×300 refused, 962×271 / 408×248 / 200×400 accepted). Run inside Docker on the server: **12 passed, 0 failed**.

#### E. Per-event classification — Code error vs Human error (production, 23 rejection rows)

| Cause class | Rows | Events |
|---|---:|---|
| **Code error — false rejection** | 3 | CAR-202612-0099 photo 962×271 ×2 (test driver); CAR-202612-0110 180,749 routed from ferry 6P5997 to car 4E2241 (cross-flow pending — old build; fixed in HEAD) |
| **Human input/data error** | 17 | car READY 236,035 (wrong car range); car BACK 150,402 typo; CAR-202612-0058 assigned 9F1213 instead of 4E2241 ×4 rejects; 4E2241 wrong earlier reading ×1; same-photo resends ×5 (car 4, ferry 1); car BACK 342,329 typo; ferry START 3,413,133 extra digits; ferry END 142,886; ferry END 235,749; ferry END 150,084 (start 1,500,056 extra digit) |
| **Upstream human data + code/process gap** | 3 | ferry `5374a279` START 343,156 and 343,173 (both correct, blocked by prior 343,174); ferry `394078d2` START 342,832 (1 km below prior 342,833, accepted 342,844 next minute) |

Note: CAR-202612-0123 BACK **343,174** (typo; corrected to 343,147 next day) was accepted by the bot, so it is not one of the 23 rejection rows. It is the **separate upstream human error** that caused the 3 ferry `5374a279` rejections and the auto-release.

**Answer to “Code error or Human error?”:** Both, but in different places.

- **Photo size rule = Code error, now fixed (`97cfe43`, `d64a5b5`).** The old 400×400 rule rejected readable 962×271 dashboard crops. The new rule is short edge ≥ 200 px and total pixels ≥ 80,000; test 12/12 pass.
- **Photo-error wording/reuse = fixed in HEAD.** Wording asks for a new photo, and pending is cleared instead of re-arming the refused photo. Production evidence for those old behaviors came from older builds.
- **Cross-flow 6P5997 pending → car = Code error in old build; fixed in HEAD.** Car pending is still checked first for a live assignment, but stale pending is discarded, ferry start blocks live car assignments, and dangling car pending is cleared on ferry start.
- **Most number rejections (17 of 23 rows) = Human error** (typos, wrong car, same photo twice) or human data mistakes (wrong vehicle assignment). The guards caught them.
- **The 2026-12-31 ferry blockage = Human typo upstream + Code/process gap.** The driver's photo was correct (343,173); the previous car return typo 343,174 blocked it. At that time the code had no quick override/correction flow, so the trip auto-released. RC-9 now adds the desk alert and one-click override (`3335868`, in production `6a0e7ed`).

---

## 3. Root Cause Classification (checked against server HEAD `d1ff4a2`)

| ID | Finding | Cause type / HEAD status | Production evidence and HEAD refs |
|---|---|---|---|
| RC-1 | Wide/short dashboard photo (962×271 production; 408×248 testing) refused by 400×400 rule | **Fixed — commit `97cfe43` (message constant cleanup `d64a5b5`), docs `694576d`; test 12/12 pass; deployed to testing `:8030` and production `:80` (2027-01-02)** | CAR-202612-0099 rejected twice 2026-12-24; old rule at `odometer-capture.service.ts` lines 83–84, 112–126; new rule = short edge ≥ 200 px and total pixels ≥ 80,000; tests in `odometer-evidence-guard.test.ts`; production deploy record in section 3.1.1 |
| RC-2 | Photo error message says “photo is saved, resend number” | **Fixed in HEAD** (old build only) | `driver-templates.ts` line 1069 (new photo wording); `telegram.service.ts` lines 5642–5677; test lines 69, 134, 171 |
| RC-3 | Rejected photo stays armed; number-only retry fails again | **Fixed in HEAD** (old build only) | `telegram.service.ts` lines 5729–5740, 6227–6265, 4653–4658; `pendingPhotoRejected` lines 3154–3190 |
| RC-4 | Telegram photo sent as file/document is ignored | **Changed in HEAD: not silent, but document not ingested** | `telegram.service.ts` lines 730–734, 3820–3840; `driver-templates.ts` line 1058; tests `ferry-telegram-flow.test.ts` lines 967–1015 |
| RC-8 | Stale car pending swallows ferry odometer photo/number, or ferry input lands on car assignment | **Fixed in HEAD** (production incident on old build `ec6246e`) | `telegram.service.ts` `routePhotoToOwner` lines 3714–3773, `handleOdoText` lines 4604–4622, `discardDanglingCarPendingForDriver` lines 6215–6225; `ferry.service.ts` `startForDriver` lines 492–527; `ferry-telegram.service.ts` line 184; tests lines 403–410, 419–483, 779–829 |
| RC-9 | Below-last-return guard blocks driver with no in-flow recovery path; trip waits until auto-release/manual fix | **Fixed — commit `3335868`, live E2E `2f5e609`; verified on testing `:8030`; in production since `6a0e7ed`** | Ferry trip `5374a279…`; below-return refusal now writes a `belowLastReturn` audit shape (`lastReturnKm`, `lastReturnRefId`, `lastReturnDate`, `lastReturnSource`) and raises an in-app admin alert with the trip link; desk one-click override `POST /cars/ferry/:id/override-start` and `POST /cars/assignments/:id/odometer/override` (mandatory note, `FERRY_START_OVERRIDE` / car override audit, driver told the reading was recorded); panels show “Approve this reading (override)”. Live E2E `scripts/server/verify-rc9-below-return-e2e.js` on testing `:8030` covers refusal, alert, override, double-override refusal and fixture restore. Section 3.3. |
| RC-10 | Ferry start has no upper-bound guard in local code; extra-digit start accepted | **Fixed in HEAD** (missing only in old local `78da3fc`) | `ferry.service.ts` lines 617–635 (START), 692–703 (END); tests `ferry-corrections.test.ts` lines 614–715; trip `5422e268…` predates guard |
| RC-11 | Driver can reach BACK without READY; start odometer missing and inferred later | **Recorded as external one-time correction (2027-01-02); no code added — revisit if cases recur** | Production audit `CAR_ODOMETER_START_BACKFILLED` 2026-12-30 (user `phoopyae`, 2 rows); `git grep` at `d1ff4a2` finds no source/test; `CAR_ODOMETER_PENDING_CLEARED` exists at `cars.service.ts` line 4768 |
| RC-5 | Mistyped/misread odometer numbers rejected | **Driver input (guard works)** | 2026-12-30 BACK 150,402 vs 168,222; 2026-12-31 READY 236,035 vs 343,100; ferry 3,413,133 |
| RC-6 | Wrong vehicle on assignment causes “below last return” loop | **Data / admin flow** | CAR-202612-0058 assigned 9F1213 by mistake; later moved to 4E2241 |
| RC-7 | Old workspace/build behind deployed code | **Process / risk — resolved for this report** | Report refs use server HEAD `d1ff4a2` (parent `cdb24bd` = production); testing `7c6ebf8`; old local `78da3fc` |
| RC-12 | Prior car BACK typo 343,174 raises last return above next real ferry START (343,156 / 343,173) | **Human data error + code/process gap** | `5a3530d9` BACK 343,174 (corrected to 343,147 next day); ferry `5374a279` 3 rejects + auto-release |
| RC-13 | Existing tests encode the 400×400 rule and old photo wording | **Fixed — photo-size test updated in `97cfe43` (12/12 pass); wording tests fixed in HEAD** | `odometer-evidence-guard.test.ts` now tests the new size rule (199×500, 250×300 refused; 962×271, 408×248, 200×400 accepted); `telegram-odo-reject-templates.test.ts` lines 69, 134, 171 expect new-photo wording and assert no “photo saved” |
| RC-14 | Web/admin odometer photo-size refusal is not audited; too-small photo not kept as pending | **Fixed — commit `ed7584e`; verified on testing `:8030` (`9a1a39f`); deployed to production `:80` (`dda85e0`, section 3.1.5)** | `cars.service.ts` `captureOdometer` catch now calls `recordRejectedCar` for photo-guard reasons, writing `CAR_ODOMETER_REJECTED` (`via: web`, reason with actual size). Test: `test/car-odometer.test.ts` “too-small photo is refused and audited”. |
| RC-15 | Ferry Telegram bot: photo-size refusal has no `FERRY_START_REJECTED` audit row and the driver message is the generic ferry error | **Fixed — commit `ed7584e`; verified on testing `:8030` (`9a1a39f`); deployed to production `:80` (`dda85e0`, section 3.1.5)** | `ferry.service.ts` `attachStart`/`attachEnd` record rejected START/END on photo-guard errors; `recordRejectedPhotoOnly` audits even when the photo cannot be kept; `driver-error-messages.ts` maps size refusals to a Burmese message with actual size + 200 px / 80,000 px rule. Tests: `test/ferry-rejected-photo.test.ts` (2 RC-15 cases), `test/telegram-odo-reject-templates.test.ts`. |
| RC-16 | Ferry START: the refused old photo could be re-sent after the number was corrected and was accepted; number-only acceptance asked for the photo without saying the number was saved; the pick message did not ask for photo + number together | **Fixed — commit `ebe101a`; verified on testing `:8030` (section 3.1.6); deployed to production `:80` at `6a0e7ed` (section 3.1.8)** | `ferry.service.ts` refuses a photo identical to `rejectedOdoPhoto` on START (and END); `odometer-capture.service.ts` `REJECTED_PHOTO_REASON` + `driver-error-messages.ts` Burmese old-photo reply; `ferry-telegram.service.ts` sends new `ferryNumberSavedAskPhoto` ("ဂဏန်း {km} မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ"); `driver-templates.ts` `ferryAskPhoto` = "Vehicle {vehicleNo} ကို ရွေးလိုက်ပါပြီ။ Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ" (pick callback and `/ferry` resume pass the vehicle number). Tests: `test/ferry-rejected-photo.test.ts` (2 RC-16 cases), `test/ferry-telegram-flow.test.ts`, `test/telegram-driver-messages-templates.test.ts`; live E2E `scripts/server/verify-old-photo-guard-e2e.js` 13/13 pass. |
| RC-18 | Production UI check (section 3.1.9): (a) Ferry Trips panel showed trip `807c398d…` as “rejected — kilo 149,830 km was not recorded” although the kilo was recorded on the number; (b) the rejection line always said “no return photo on file”; (c) Settings → Driver Messages kept the old saved `rejectSamePhotoFerry` wording | **Fixed — commit `6211e84`; unit tests pass; verified on testing `:8030`; deployed to production `:80` at `6211e84` (section 3.1.10)** | Root cause (a): `rejectedHistoryOf` required `rejectedOdoResolvedAt >= audit.createdAt`; a same-call close stamps both 43 ms before the audit row is written. Now the snapshot refusal reads resolved from `rejectedOdoResolvedAt` (set on resolve, reset on a new refusal) and earlier rows compare the leg stamp with a 2 s tolerance against `createdAt`. (b): the END line checks `trip.endOdoPhoto`. (c): `upgradeLegacyDriverTemplate` matches the old production shape (`စထွက်ချိန် (Start) … ဂဏန်းနဲ့တင် ပိတ်လိုက်ပါမယ်`) and returns the new default. Tests: `test/ferry-history.test.ts` (1 new), `test/telegram-driver-messages-templates.test.ts` (1 new assertion); live E2E `verify-old-photo-guard-e2e.js` (1 new check). No production data changed. |
| RC-17 | Ferry return success message did not name the vehicle; a same-photo return photo was refused silently (driver only saw the vague “photo missing — Administration may ask later” line); the Ferry Trips panel said “Driver's return kilo 12,019 km was rejected — not recorded” although the kilo was recorded and did not say why | **Fixed — commit `a205c9c`, simplified in `064e981`; verified on testing `:8030` (image `064e981`, section 3.1.7); deployed to production `:80` at `6a0e7ed` (section 3.1.8)** | `driver-templates.ts` `ferryReturnDone` = "✅ Vehicle {vehicleNo} Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} {from} → {to} km{kmPart}{timePart}", new `ferryReturnPhotoSamePhoto`, updated `ferryReturnPhotoMissing` and `rejectSamePhotoFerry` (+ legacy upgrades); `ferry-telegram.service.ts` `finishEnd()` uses `ferryReturnPhotoSamePhoto` when the last END refusal was same-photo and a same-photo return photo gets the resend-new-photo reply; `FerryTripsPanel.tsx` rejection line names the same-photo reason and whether the kilo was recorded; Settings/DTO expose the new template. Tests: `test/ferry-telegram-flow.test.ts` (2 new), `test/telegram-driver-messages-templates.test.ts` (1 new); live E2E `scripts/server/verify-old-photo-guard-e2e.js` 18/18 pass. |

### 3.1 RC-1 — Real production photo error (main answer to “is it the code?”) — FIXED

At `d1ff4a2`, `backend/src/cars/odometer-capture.service.ts` lines 83–84, 112–126 had the old rule:

```ts
const MIN_BYTES = 10 * 1024;
const MIN_EDGE = 400;
...
if (!size || size.width < MIN_EDGE || size.height < MIN_EDGE) {
  ...
  'The odometer photo must be at least ' + MIN_EDGE + '×' + MIN_EDGE + ' pixels' + got,
}
```

Both width **and** height had to be ≥ 400. The production photo 962×271 and the testing photo 408×248 are valid dashboard crops but were refused. The 962×271 case happened twice in a row on the same production test trip (CAR-202612-0099), then succeeded after the driver sent another photo.

**Fix (`97cfe43`, message constant cleanup `d64a5b5`):**

- `MIN_EDGE = 400` is replaced by `MIN_SHORT_EDGE = 200` and `MIN_PIXELS = 80_000`.
- `assertRealPhoto()` checks short edge ≥ 200 px and total pixels ≥ 80,000.
- `MIN_BYTES = 10 * 1024`, `MAX_BYTES = 5 MB`, image sniff and metadata strip are unchanged.
- Error message shows the actual size: `The odometer photo is too small (this one is WxH px) — it must be at least 200 px on the short edge and 80,000 total pixels`.
- `backend/test/odometer-evidence-guard.test.ts` updated: 199×500 refused, 250×300 refused, 96×96 refused, 962×271 / 408×248 / 200×400 accepted. Run in Docker on the server: **12 passed, 0 failed**.
- Deployed to testing `:8030` at `97cfe43`, then to production `:80` at `694576d` on 2027-01-02 (see section 3.1.1).
- Deployed-image smoke accepts 962×271, 408×248 and 200×400 and rejects 96×96 on both testing and the running production container.

### 3.1.1 Production deploy and live verification — 2027-01-02 (commit `694576d`)

Deploy log on server: `/tmp/ams-deploy-prod-694576d.log` (exit 0).

**Backup (before deploy):**

- DB: `/opt/admin/backups/ams-prod_2027-01-02_050635.sql.gz` (127 tables, 1.5M).
- Uploads: `/opt/admin/backups/ams-uploads_2027-01-02_050635.tgz` (435 files, 60M).

**Rollback target:** `ROLLBACK_COMMIT=cdb24bd` (`cdb24bdb9e6a76a3bc102fd9388ddd526715149f`), the build that was serving production before this deploy. Rollback command:

```bash
cd /opt/admin && ROLLBACK_COMMIT=cdb24bd NO_PULL=1 bash scripts/server/deploy-prod.sh
```

**Build and health:**

- Checkout and both images stamped `694576d`; build provenance gate OK.
- Health: `status ok`, `env production`, `db up`, uploads mounted (`files 435`).
- `:80/api/build` = `694576d`; `:8030/api/build` = `694576d`.

**Gates and tests:**

- Night-clock full test gate on the new image (03:00 Yangon): 172 / 172 suites passed.
- Phase 1 leg-sync consolidation suite gate: 8 passed, 0 failed.
- Odo-status parity gate: PASS (`RESULT: PASS — odoStatus active-leg SQL parity + leg history lists`).
- SSE auth smoke test: PASS (401 without session; stream works with Authorization header).
- `backend/test/odometer-evidence-guard.test.ts` inside the production image: 12 passed, 0 failed.

**Live photo size guard check (running production container `ams-backend-1`, build `694576d`):**

The guard was called through `OdometerCaptureService.storePhoto()` inside the running production container, with temp files in `/tmp` only (no database rows and no uploads volume writes):

| Size | Result |
|---|---|
| 962×271 | ACCEPTED |
| 408×248 | ACCEPTED |
| 200×400 | ACCEPTED |
| 96×96 | REJECTED — `The odometer photo is too small (this one is 96×96 px) — it must be at least 200 px on the short edge and 80,000 total pixels` |

Note: this checks the deployed production code path. No real Telegram or HTTP odometer upload was made to production, so production odometer data was not changed.

### 3.1.2 Live E2E on testing `:8030` — real HTTP odometer upload (2027-01-02)

Script: `scripts/server/verify-odo-photo-size-e2e.sh` (run on the server against testing build `694576d`). It creates one isolated car request + assignment, uploads REAL PNG images (random pixels, ≥10 KB) through `POST http://127.0.0.1:8030/api/cars/assignments/:id/odometer` (multipart `stage`, `km`, `file`), then restores every fixture.

| Size (file bytes) | Stage | HTTP result | Stored / evidence |
|---|---|---|---|
| 96×96 (27,817 B, 9,216 px) | READY | **400** — `The odometer photo is too small (this one is 96×96 px) — it must be at least 200 px on the short edge and 80,000 total pixels` | No reading stored; no pending photo kept; `GET …/odometer/PENDING/photo` → 404 |
| 962×271 (782,680 B, 260,702 px) | READY | **201** — `stage: READY`, `startOdoKm` set | Photo stored (UUID `.png`); `GET …/odometer/READY/photo` → 200, 782,680 bytes, `image/png`; pending cleared |
| 408×248 (303,958 B, 101,184 px) | BACK | **201** — `stage: BACK`, `usageKm: 15` | Photo stored (UUID `.png`); `GET …/odometer/BACK/photo` → 200 |

Cleanup verified: `request_documents` back to baseline 94, `car_assignments` back to baseline 36, audit rows for the fixture 0, both uploaded photos removed from testing uploads. Testing health stayed 200.

### 3.1.3 Live Telegram bot flow E2E on testing `:8030` (ferry `/ferry` flow, 2027-01-02)

Script: `scripts/server/verify-ferry-odo-size-e2e.js` (run inside `ams-test-backend-1`, testing build `694576d`). It drives the real `FerryTelegramService` bot handlers (`/ferry` → car pick → photo → number) with real PNG photos and restores every fixture.

| Driver | Photo | Bot flow result |
|---|---|---|
| A | 962×271 (782,680 B) | Departure photo accepted, stored as UUID `.png`; bot asks for the number; start reading recorded with that photo |
| A | 408×248 (303,958 B) | Return photo accepted, stored as UUID `.png`; return number closes the trip (`CLOSED`, `startOdoKm` + `endOdoKm` correct); both photo files exist on disk |
| B | 96×96 (27,817 B) | Departure photo refused; driver gets `⛔ ဖယ်ရီခရီးစဉ်ကို ဆက်လုပ်မရပါ — Administration ကို အကြောင်းကြားပါ။`; no start reading or photo stored; trip stays `OPEN` waiting for a new photo |

Result: **12 passed, 0 failed**. Cleanup verified: `ferry_trips` note `e2e%` = 0, test `telegramChatId` = 0, vehicles `YGN-1234` / `YGN-5678` back to `AVAILABLE`, both uploaded ferry photos removed from testing uploads.

**Finding from this bot E2E (RC-15, now fixed):** the 96×96 refusal in the ferry Telegram path produced no `FERRY_START_REJECTED` audit row and no kept rejected photo, and the driver message was the generic ferry error. Fixed in `ed7584e`; see section 3.1.4.

### 3.1.4 RC-14 / RC-15 fix and testing verification — 2027-01-02 (commit `ed7584e`, testing `9a1a39f`)

**Fix (`ed7584e`)**

- Web/admin (`cars.service.ts` `captureOdometer`): photo-guard refusals now call `recordRejectedCar`, writing a `CAR_ODOMETER_REJECTED` audit row (stage, km, English reason with actual size, `via: web`). The HTTP 400 message was already correct.
- Ferry START/END (`ferry.service.ts`): a photo-guard error from `storePhoto` is recorded on the trip and audited (`FERRY_START_REJECTED` / `FERRY_END_REJECTED`) before the error is rethrown; `recordRejectedPhotoOnly` audits even when the refused photo cannot be kept as evidence.
- Driver message (`settings/driver-error-messages.ts`): the size refusal now maps to Burmese text with the actual size and the rule — `odometer ဓာတ်ပုံက သေးငယ်လွန်းပါသည် (ဤပုံမှာ 96×96 px) — အနည်းဆုံး အတိုဘက် 200 px နှင့် စုစုပေါင်း 80,000 pixels ရှိရပါမည်။ မှန်သော odometer ဓာတ်ပုံအသစ်ကို ပြန်ပို့ပါ။` (the <10 KB file refusal also shows its KB and the rule).

**Unit tests (Docker on server, old test image mount)**

- `test/car-odometer.test.ts`: 60 passed, 0 failed (new RC-14 case checks the audit row).
- `test/ferry-rejected-photo.test.ts`: 17 passed, 0 failed (2 new RC-15 cases: with km and photo-only).
- `test/telegram-odo-reject-templates.test.ts`: new size-message test passed (2 unrelated source-pin tests fail in the backend-only mount because `frontend/src` is not mounted; not code failures).
- `test/ferry-corrections.test.ts` 41/41 and `test/odometer-evidence-guard.test.ts` 12/12 passed.

**Testing `:8030` deploy (`9a1a39f`, `NO_PULL=1 bash scripts/server/deploy-testing.sh`, exit 0)**

- Image stamps `9a1a39f`; night gate 172/172 suites; parity gate PASS; SSE smoke PASS; ferry E2E 36 passed; health OK.
- `:8030/api/build` = `9a1a39f`; production `:80/api/build` = `694576d` (untouched).

**Live E2E after fix**

- HTTP E2E (`verify-odo-photo-size-e2e.sh`, exit 0): 96×96 → HTTP 400 with the size message and now **1 `CAR_ODOMETER_REJECTED` audit row** (`via: web`, reason has `96×96 px`); 962×271 READY → 201; 408×248 BACK → 201.
- Telegram ferry bot E2E (`verify-ferry-odo-size-e2e.js`, **15 passed, 0 failed**): 962×271 start and 408×248 return accepted; 96×96 refused with the Burmese message containing `96×96 px`, `200 px`, `80,000`; trip keeps `rejectedOdoStage=START`, no km, no photo; **1 `FERRY_START_REJECTED` audit row**.
- Cleanup verified after both: `request_documents` 94, `car_assignments` 36, fixture audit rows 0, `ferry_trips` e2e 0, test chat ids 0, all uploaded photos removed.

**Findings from the earlier (pre-fix) test run — fixed in `ed7584e`:**

- The web/admin HTTP upload (`CarsService.captureOdometer`) returns the new size message correctly, but it does **not** write a `CAR_ODOMETER_REJECTED` audit row for a photo-size refusal. The Telegram path (`recordOdoReading`) audits it; the web path calls `recordRejectedCar` only for number-guard and same-photo refusals.
- A too-small refused photo is **not** kept as `pendingOdoPhoto`: `storeRejectedPhoto()` runs the same `assertRealPhoto()` size guard, so it returns null. The admin panel therefore cannot show that refused image. That is reasonable for an unreadable thumbnail, but the missing audit row above means the refusal leaves no trail on the web path.

### 3.1.5 Production deploy for RC-14 / RC-15 — 2027-01-02 (commit `dda85e0`)

Deploy command: `ROLLBACK_COMMIT=694576d NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0). Deploy log on server: `/tmp/ams-deploy-prod-dda85e0.log`.

**Backup (before deploy):**

- DB: `/opt/admin/backups/ams-prod_2027-01-02_053915.sql.gz` (127 tables, 1.5M)
- Uploads: `/opt/admin/backups/ams-uploads_2027-01-02_053915.tgz` (435 files, 60M)

**Rollback target:** `ROLLBACK_COMMIT=694576d` (`694576dad27813837d7d2524237d78365e39ea10`), the build that was serving production before this deploy. Rollback command:

```bash
cd /opt/admin && ROLLBACK_COMMIT=694576d NO_PULL=1 bash scripts/server/deploy-prod.sh
```

**Gates on the new image `dda85e0`:**

- Checkout and both images stamped `dda85e0`; build provenance gate OK; health OK (`uploads: ok`).
- Night-clock full test gate: **172 / 172 suites passed**.
- Phase 1 leg-sync gate: **8 passed, 0 failed**.
- Odo-status parity gate: **PASS**; SSE auth smoke: **PASS**.
- Production image unit runs: `ferry-rejected-photo.test.ts` **17 passed, 0 failed**; `car-odometer.test.ts` **60 passed, 0 failed**.

**Build stamps after deploy:** production `:80/api/build` = `dda85e0`; testing `:8030/api/build` = `9a1a39f`.

**Note:** No live E2E upload was made on production. The deploy only replaced the running containers, after backups; production data was not changed. Live E2E evidence for the fix is from testing `:8030` (section 3.1.4). Browser needs Ctrl+Shift+R after this frontend deploy.

### 3.1.6 RC-16 — Refused old photo re-sent after number fix (2027-01-02, commit `ebe101a`)

**What the driver saw (testing `:8030`, ferry trip `3dbf78e2-2b92-4667-a117-0781f6806058`, vehicle YGN-1234):**

1. Vehicle had a last recorded return of `341,940` km. Driver sent a photo + caption `341940` → refused as a below-last-return START reading. The photo was kept on the row as `rejectedOdoPhoto` evidence.
2. Driver sent text `341945` → the system saved the number as `startOdoKm` and asked only for the photo (`ferryAskPhoto`). This is correct: the corrected number must not be lost.
3. Driver sent the **same photo again** (byte-identical, md5 `0068ab29c98c6f693f076b21cf3119f6`) with caption `341945` → it was accepted as `startOdoPhoto`, because no guard compared the upload with `rejectedOdoPhoto`.

The refusal wording also did not say the old photo would not be reused, and after the number-only save the bot did not tell the driver the number was saved.

**Fix (`ebe101a`):**

- `backend/src/cars/odometer-capture.service.ts`: new constant `REJECTED_PHOTO_REASON`.
- `backend/src/cars/ferry.service.ts`: `attachStart` and `attachEnd` refuse a photo byte-identical to the trip's `rejectedOdoPhoto` for the same stage. The reading is refused; in START the already-saved `startOdoKm` stays; the kept `rejectedOdoPhoto` is not duplicated; the refusal is audited as `FERRY_START_REJECTED` / `FERRY_END_REJECTED` with the new reason. On END a valid number still closes the trip without the old photo.
- `backend/src/settings/driver-error-messages.ts`: Burmese message for the old-photo guard — “ဒီဓာတ်ပုံသည် ယခင်က ပယ်ခံရသော ဓာတ်ပုံဟောင်း ဖြစ်ပါသည် — ဓာတ်ပုံအဟောင်းကို ပြန်မသုံးပါ။ odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ဂဏန်းနှင့် တွဲပြီး ပို့ပါ။”
- `backend/src/cars/ferry-telegram.service.ts`: after a number-only start is saved, the bot sends the new template `ferryNumberSavedAskPhoto` — “ဂဏန်း {km} မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ”.
- `backend/src/settings/driver-templates.ts`, `settings.controller.ts`, `frontend/src/pages/Settings.tsx`: new editable template `ferryNumberSavedAskPhoto`; `ferryAskPhoto` default changed to “Vehicle {vehicleNo} ကို ရွေးလိုက်ပါပြီ။ Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ” and both call sites (`ferry:pick` callback after a started trip and `askNext` resume) fill `{vehicleNo}`; old saved default `ferryAskPhoto` wording upgrades automatically.
- `scripts/server/verify-old-photo-guard-e2e.js`: live E2E for this flow on testing `:8030`; creates and restores its own fixtures.

**Tests (Docker image `ams-test-backend:latest`):**

- `test/ferry-rejected-photo.test.ts`: **19 passed, 0 failed** (2 new RC-16 cases: old photo re-send on START keeps the saved number; old photo re-send on END closes on the number and keeps the photo refused).
- `test/ferry-telegram-flow.test.ts`: **44 passed, 0 failed** (new pick wording and the saved-number message pinned).
- `test/telegram-driver-messages-templates.test.ts`: **29 passed, 0 failed**.
- Related suites re-run clean: `odo-below-return-recovery.test.ts`, `odometer-same-photo.test.ts` (6/6), `ferry-corrections.test.ts` (41/41).

**Testing `:8030` deploy and verification (checkout and both images `ebe101a`):**

- Deploy: `NO_PULL=1 bash scripts/server/deploy-testing.sh` → exit 0. Log on server: `/tmp/deploy-oldphoto.log`. All gates passed: night-clock full suite, odo-status parity, SSE auth smoke, ferry live E2E gate (36 passed, 0 failed).
- Live E2E `verify-old-photo-guard-e2e.js`: **13 passed, 0 failed**. Fixture driver U Aung Kyaw, car YGN-1234, last return `342,450` km:
  - pick message = new `ferryAskPhoto` wording with the vehicle number: “Vehicle YGN-1234 ကို ရွေးလိုက်ပါပြီ။ Ferry မထွက်ခွာမီ odometer 📷 ဓာတ်ပုံကို ရိုက်ပြီး ဂဏန်း နှင့် တွဲပြီး ပို့ပါ”;
  - photo + `342150` (below last return) refused; photo kept as `rejectedOdoPhoto`;
  - text `342550` saved as `startOdoKm`; bot replied “ဂဏန်း 342,550 မှတ်ပြီးပါပြီ — ဓာတ်ပုံအသစ် ရိုက်ပြီး ပို့ပါ”;
  - re-sent old photo + `342550` refused (`REJECTED_PHOTO_REASON`); `startOdoPhoto` stayed null, `startOdoKm` stayed `342550`, `rejectedOdoPhoto` unchanged; driver got the Burmese old-photo message with no raw English;
  - a new photo completed the start with the saved number; refusal resolved; audit carried the guard reason with no duplicate photo name;
  - all fixtures (trips, audits, notifications, photos, statuses) restored.
- Build stamps after deploy: testing `:8030` = `ebe101a`; production `:80` = `dda85e0` (unchanged).

**Production:** deployed to production `:80` together with RC-17 at `6a0e7ed` on 2027-01-02 (section 3.1.8).

### 3.1.7 RC-17 — Ferry return message wording and same-photo refusal clarity (2027-01-02, commit `a205c9c`)

**What the user reported (ferry trip YGN-5678 · U Zaw Zaw, testing `:8030`):**

1. The return success message did not name the vehicle, unlike the start prompt. Requested example: “✅ Vehicle YGN-1234 Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — YGN-1234 341,945 → 341,950 km (5 km) · 33 မိနစ် / ခရီးအသစ် စဖို့ /ferry ရိုက်ပါ”.
2. The return photo was refused as “same photo” (identical to the start photo). The trip closed on the number `12,019`, and the driver only got “✅ ပြန်ရောက် မှတ်တမ်းတင်ပြီး — YGN-5678 12,016 → 12,019 km (3 km) · 2 မိနစ် (ပြန်ရောက် odometer ဓာတ်ပုံ မရှိပါ — Administration က နောက်မှ တောင်းနိုင်ပါသည်)”. This did not say the photo was the same as the earlier photo and did not ask the driver to resend a new return photo.
3. The Ferry Trips panel rejection box read “Driver's return kilo 12,019 km was rejected — not recorded”, which is unclear: the kilo WAS recorded (`12,016 → 12,019`) and the line did not say why (same photo).

**Fix (`a205c9c`):**

- `backend/src/settings/driver-templates.ts`: `ferryReturnDone` default = “✅ Vehicle {vehicleNo} Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} {from} → {to} km{kmPart}{timePart}” (old saved default upgrades automatically). New template `ferryReturnPhotoSamePhoto` — “(ပြန်ရောက် odometer ဓာတ်ပုံသည် အရင်ပုံနှင့် တူနေသဖြင့် လက်မခံပါ — ပြန်ရောက် odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ပြန်ပို့ပါ)”. `ferryReturnPhotoMissing` now says “(ပြန်ရောက် odometer ဓာတ်ပုံ မရှိပါ — ပြန်ရောက် odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ပြန်ပို့ပါ)”; old Burmese/English saved defaults upgrade automatically. `rejectSamePhotoFerry` now tells the driver to take a new odometer photo and send it with the number (old wording upgrades automatically).
- `backend/src/cars/ferry-telegram.service.ts`: `finishEnd()` uses `ferryReturnPhotoSamePhoto` when the last END refusal was same-photo and `ferryReturnPhotoMissing` otherwise. A same-photo return photo without a number now gets the `rejectSamePhotoFerry` reply (asks for a new return photo), not only the number prompt.
- `backend/src/settings/settings.controller.ts`, `frontend/src/pages/Settings.tsx`: the new template is editable in Driver Messages; the return-done label shows its placeholders.
- `frontend/src/components/FerryTripsPanel.tsx`: the rejection line now names the reason and the outcome, e.g. “Driver's return photo was rejected (same photo as the other reading) — kilo 12,019 km was recorded on the number (no return photo on file)” with the resolved badge; unresolved refusals still say “not recorded”.
- `scripts/server/verify-old-photo-guard-e2e.js`: extended with the return leg (18 checks).

**Tests (Docker image `ams-test-backend:latest`):**

- `test/ferry-telegram-flow.test.ts`: **46 passed, 0 failed** (2 new RC-17 cases: same-photo END photo reply asks for a new return photo; number close after a same-photo refusal names the vehicle and asks for a new return photo).
- `test/telegram-driver-messages-templates.test.ts`: **30 passed, 0 failed** (return-done default, same-photo suffix, missing-photo wording, legacy upgrades).
- Related suites re-run clean: `test/telegram-odo-reject-templates.test.ts` (10/10), `test/ferry-rejected-photo.test.ts` (19/19).

**Fresh-eyes review (`064e981`):** removed the extra `ferryReturnPhotoOldRefused` suffix (template, DTO, Settings field, `finishEnd()` branch, panel reason) — the old-refused return photo case is rare, and the generic `ferryReturnPhotoMissing` suffix already asks for a new return photo; the panel line for it stays clear via the kilo recorded/not-recorded wording. Unit tests re-ran clean (46/46, 30/30, 10/10, 19/19). Re-deployed to testing `:8030` (`/tmp/deploy-rc17b.log`, all gates pass, ferry E2E gate 36/36) and live E2E `verify-old-photo-guard-e2e.js` **18 passed, 0 failed** with the same driver message; fixtures restored. Testing image is now `064e981`.

**Testing `:8030` deploy and verification (first deploy image `2992dfa`; after the review, image `064e981`):**

- Deploy: `NO_PULL=1 bash scripts/server/deploy-testing.sh` → exit 0. Log on server: `/tmp/deploy-rc17.log`. All gates passed incl. the ferry live E2E gate (36 passed, 0 failed).
- Live E2E `verify-old-photo-guard-e2e.js`: **18 passed, 0 failed**. Fixture driver U Aung Kyaw, car YGN-1234; after the start leg, the same start photo + return number `342,567` closed the trip on the number (`endOdoPhoto` null, `rejectedOdoReason` = same-photo reason, resolved). Driver message: “✅ Vehicle YGN-1234 Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — YGN-1234 342,550 → 342,567 km (17 km) · 0 မိနစ် (ပြန်ရောက် odometer ဓာတ်ပုံသည် အရင်ပုံနှင့် တူနေသဖြင့် လက်မခံပါ — ပြန်ရောက် odometer ဓာတ်ပုံအသစ် ရိုက်ပြီး ပြန်ပို့ပါ) / ခရီးအသစ် စဖို့ /ferry ရိုက်ပါ”. A new late return photo then attached to the closed trip. All fixtures restored (no probe rows left).
- Build stamps after deploy: testing `:8030` = `064e981`; production `:80` = `dda85e0` (unchanged).

**Production:** deployed to production `:80` at `6a0e7ed` on 2027-01-02 (section 3.1.8).

### 3.1.8 Production deploy for RC-16 / RC-17 — 2027-01-02 (commit `6a0e7ed`)

- Pre-deploy backups: `backups/ams-prod_2027-01-02_081159.sql.gz` (127 tables) and `backups/ams-uploads_2027-01-02_081200.tgz` (435 files), both OK.
- Deploy command: `ROLLBACK_COMMIT=dda85e0 NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0). Log on server: `/tmp/ams-deploy-prod-6a0e7ed.log`. Rollback target: `dda85e0`.
- Checkout and both images stamped `6a0e7ed` (code identical to `064e981`; `6a0e7ed` is the RC-17 docs commit). Build provenance gate OK; night-clock test gate passed; odoStatus parity gate PASS; SSE auth gate PASS; health OK (`uploads: ok`, 435 files, mounted); uploads volume guard OK.
- Build stamps after deploy: production `:80` = `6a0e7ed`; testing `:8030` = `064e981` (unchanged).
- No migration and no production data change; no live E2E was run on production.
- After the deploy, the Ferry Trips panel rejection line and the Settings fields were viewed in the browser on testing `:8030` only (trip `ee8797ac`, YGN-5678: “Driver's return photo was rejected (same photo as the other reading) — kilo 12,019 km was recorded on the number (no return photo on file)”); the production UI was not browser-checked then (see section 3.1.9 for the later read-only production browser check).

### 3.1.9 Production UI check and RC-18 fix — 2027-01-02 (commit `6211e84`)

Read-only browser check on production `:80` (build `6a0e7ed`, logged in as System Administrator; no DB row, upload or setting changed):

- **Ferry Trips panel** (trip `807c398d-7d9f-4329-94f1-98b37abea78c`, 2P2942, Lay Win, 149,802 → 149,830): the panel showed “Driver's return photo was rejected (same photo as the other reading) — kilo 149,830 km not recorded” with the red `rejected` badge. **Wrong.** Production data: `endOdoKm = 149830`, `endOdoPhoto = null`, `rejectedOdoStage = END`, `rejectedOdoAt = rejectedOdoResolvedAt = endedAt = 2026-12-14 12:36:08.460`, audit row `FERRY_END_REJECTED` at `12:36:08.503`. Root cause: `rejectedHistoryOf` in `ferry.service.ts` required `rejectedOdoResolvedAt >= audit.createdAt`; the same-call close stamps both 43 ms before the audit row is written, so a resolved trip read “rejected / not recorded”. The line also always said “(no return photo on file)”.
- **Settings → Driver Messages** (`/settings?tab=driver-messages`): `ferryAskPhoto`, `ferryNumberSavedAskPhoto`, `ferryReturnDone`, `ferryReturnPhotoMissing` and `ferryReturnPhotoSamePhoto` show the new RC-17 values (`ferryReturnPhotoMissing` upgraded from the old DB value); `ferryReturnPhotoOldRefused` is absent. **But** `rejectSamePhotoFerry` still showed the old saved production wording (`⚠️ {stage} — … စထွက်ချိန် (Start) ဆိုရင် ပုံအသစ် ပြန်ရိုက်ပို့ပါ။ ပြန်ရောက်ချိန် (End) ဆိုရင် ဂဏန်းကို ရိုက်ထည့်ပါ — ဂဏန်းနဲ့တင် ပိတ်လိုက်ပါမယ်၊ ပုံကို Administration က နောက်မှ စစ်ပါမယ်။ ({reason})`), because `upgradeLegacyDriverTemplate` did not match that shape.

**Fix (`6211e84`):**

1. `backend/src/cars/ferry.service.ts` `rejectedHistoryOf`: the snapshot refusal (`stage === rejectedOdoStage && km === rejectedOdoKm`) reads resolved from `rejectedOdoResolvedAt`; other rows compare the leg stamp with a 2 s tolerance against the audit row `createdAt` (`legAt >= at - 2000`). Regression test in `test/ferry-history.test.ts` reproduces the 43 ms gap.
2. `frontend/src/components/FerryTripsPanel.tsx`: the resolved END line checks `trip.endOdoPhoto` — “was recorded (return photo on file)” or “was recorded on the number (no return photo on file)”.
3. `backend/src/settings/driver-templates.ts` `upgradeLegacyDriverTemplate`: old production `rejectSamePhotoFerry` wording (`စထွက်ချိန် (Start) … ဂဏန်းနဲ့တင် ပိတ်လိုက်ပါမယ်`) upgrades to the new default. Assertion added in `test/telegram-driver-messages-templates.test.ts`.
4. `scripts/server/verify-old-photo-guard-e2e.js`: new check that the same-photo END close leaves `getOne().rejectedHistory` with `resolved: true`.

**Verification:**

- Unit tests in Docker on the server: `ferry-history.test.ts` 9/9, `telegram-driver-messages-templates.test.ts` 30/30, `ferry-telegram-flow.test.ts` 46/46, `ferry-rejected-photo.test.ts` 19/19. `tsc --noEmit` reports no error in the changed files (6 pre-existing errors in `manual.service.ts` come from the stale host Prisma client; the image build runs `prisma generate` and passed).
- Testing `:8030` deployed from `6211e84` (`NO_PULL=1 bash scripts/server/deploy-testing.sh`, log `/tmp/deploy-rc18.log`, all gates pass). Live E2E on `ams-test-backend-1`: `verify-old-photo-guard-e2e.js` **19/19**, `verify-rc9-below-return-e2e.js` **12/12**; fixtures restored. The new E2E check returned `resolved: true` for the same-photo END refusal with `endOdoPhoto: null`.
- The panel line change in the browser was not viewed on testing `:8030`; only the API response behind it was checked. Production deploy record: section 3.1.10.

### 3.1.10 Production deploy for RC-18 — 2027-01-02 (commit `6211e84`, code identical to checkout `a00728d`)

- Pre-deploy backups: `backups/ams-prod_2027-01-02_083437.sql.gz` (127 tables, 1.5M) and `backups/ams-uploads_2027-01-02_083437.tgz` (435 files, 60M), both OK.
- Deploy command: `ROLLBACK_COMMIT=6a0e7ed NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0). Log on server: `/tmp/ams-deploy-prod-6211e84.log`. Rollback target: `6a0e7ed`.
- Checkout `a00728d` (docs commit; code = `6211e84`); both images built from this checkout with `BUILD_COMMIT a00728d`. Build provenance gate OK; night-clock test gate passed (suite green at 03:00 Yangon); odoStatus parity gate PASS; SSE auth gate PASS; health OK (`env: production`, `db: up`, `uploads: ok`, mounted, 435 files); uploads volume guard OK.
- No migration and no production data change; no live E2E was run on production.
- After the deploy, production `:80` serves the RC-18 code. The fixed panel line and the upgraded `rejectSamePhotoFerry` text were not re-viewed in the production browser after the deploy; they were verified on testing `:8030` (unit tests and section 3.1.9 E2E) before the deploy.

### 3.1.11 Car + Ferry below-last-return message shared in Settings → Driver Messages — 2027-01-02 (commits `c073373`, `b0b15df`; tested on `:8030`, later deployed to production through `a71de7d` — section 3.1.13)

**Decision recorded (product choice):** when a START reading is below the last recorded return, Car and Ferry use one shared Settings → Driver Messages template, `rejectBelowLastReturn`, with the Vehicle Number. Ferry no longer replies with the generic `ferryError` wrapper and the hard-coded reason for this case. Placeholders: `{vehicleNo}`, `{km}` (refused reading), `{lastReturnKm}` (alias `{last}`), `{lastReturnDate}`, `{stage}`, `{reason}`. Default wording:

```
⚠️ နောက်ဆုံး Odometer ဂဏန်းက {lastReturnKm} ဖြစ်ပါသည်။
🚗 Vehicle {vehicleNo}
အခု ပို့ထားတာက {km} ဖြစ်ပြီး {lastReturnKm} ထက် နည်းနေပါသည်။
ဒီဟာကို မှန်လား အရင် စစ်ပေးပါ။ ပြီးရင် လက်ရှိ Odometer Photo ကို ပို့ပေးပါ။
```

- `backend/src/settings/driver-templates.ts`: new `rejectBelowLastReturn` default; old saved default shape (`⚠️ စထွက်ချိန် odometer ဂဏန်း … ကားရဲ့ နောက်ဆုံး …`) upgrades automatically at read time; genuine custom wording is preserved.
- `backend/src/cars/ferry-telegram.service.ts`: `sayBelowLastReturn()` used by `handlePhoto` and `handleText`; sends the filled template directly (not wrapped in `ferryError`).
- `backend/src/telegram/telegram.service.ts`: `odoRejectedText()` captures the vehicle number from the guard reason and fills `{vehicleNo}` and `{last}`.
- `backend/src/settings/odo-reject-templates.ts`: legacy view default aligned with the shared template.
- `frontend/src/pages/Settings.tsx`: field label says “Car & Ferry”, placeholder hint adds `{last}`.
- Tests: `telegram-odo-reject-templates` 11/11, `ferry-telegram-flow` 47/47, `car-odometer-pending-photo` 10/10, `telegram-driver-messages-templates` 30/30, `ferry-rejected-photo` 19/19, `odo-below-return-recovery` 7/7.
- First testing deploy (`c073373`) stopped at the night-clock gate (03:00 Yangon) because `car-odometer-pending-photo` still asserted the old wording; fixed in `b0b15df`. Second deploy passed all gates (`/tmp/deploy-driver-msg2.log`).
- Live E2E on testing `:8030` (`verify-rc9-below-return-e2e.js`, 13/13): Ferry START below the last return sends the new message with Vehicle Number and both numbers; one `FERRY_START_REJECTED` audit row; admin alert; changing the `telegram.driver.templates` row changes the next driver message (`E2E CUSTOM {vehicleNo}: {last} > {km} ({lastReturnDate})`); override records the reading; fixtures restored.
- Car path smoke inside `ams-test-backend-1`: compiled `odoRejectedText('READY', 235211, below-return reason)` returns the same new wording with `Vehicle ABC-123`; a saved `{last}` template returns the custom text.
- At that time Production `:80` was still the RC-18 build; it was later deployed through `d11ab82` (section 3.1.13) and is now at `a71de7d` (sections 3.1.26, 3.1.27).

### 3.1.12 Watermark plan — photo metadata date/time and Administration backfill (DEFERRED — later work, not scheduled)

**Question:** can the watermark use the Date and time in photo metadata? Does it affect Administration backfill?

- The server does not parse EXIF today, and `backend/src/assets/photo-metadata.ts` strips metadata before storage: JPEG APP1 (EXIF/XMP), PNG text/eXIf/tIME chunks, WebP EXIF/XMP. Telegram standard photos are also recompressed and normally carry no EXIF. A device clock and timezone can be wrong.
- Therefore metadata date/time is not reliable as the “system current date and time”. Recommended: watermark the **server receive time** in Yangon time (UTC+6:30), read before metadata stripping. If product insists on metadata time, read it before stripping and fall back to receive time; do not treat it as official time. Record the time source in the audit trail.
- **Administration backfill:** database readings and backfill are independent of photo pixels. Backfill (desk entering a missing/changed reading without a photo) is not blocked; old stored photos are not changed retroactively. Same-photo detection must compare photo hashes **before** watermarking. If a device/metadata time is printed on the photo, it can disagree with the recorded trip time after a desk correction/backfill; receive time avoids that disagreement.
- **Status (2027-01-02): DEFERRED by product — will do later; not scheduled yet.** The watermark is not implemented. When it is picked up, the open choices are: server receive time in Yangon (UTC+6:30) vs metadata time, bitmap font (no new dependency; JPEG/PNG) vs `sharp` (JPEG/PNG/WebP), and the time format. No code change is pending for this item now.

### 3.1.13 Production deploy for the shared below-return message — 2027-01-02 (code `b0b15df`, checkout/docs `d11ab82`)

- Requested by product: deploy the Car + Ferry below-last-return message change to production `:80`, with backups, all gates and rollback target `356ad90`.
- Deploy command: `ROLLBACK_COMMIT=356ad90 NO_PULL=1 bash scripts/server/deploy-prod.sh` (log `/tmp/deploy-prod-driver-msg.log`). Previous production build stamp: `a00728d` (code `6211e84`, RC-18). Rollback target: `356ad90` (contains the same RC-18 code).
- **Backup note:** `deploy-prod.sh` does not take a backup by itself. Backups were taken right after the deploy finished: `backups/ams-prod_2027-01-02_093209.sql.gz` (127 tables, 1.5M) and `backups/ams-uploads_2027-01-02_093210.tgz` (435 files, 60M), both OK. This deploy had no migration and no data change. Process gap: take the backup before the deploy next time.
- Gates passed: night-clock suite green at 03:00 Yangon (all suites, including the new `rejectBelowLastReturn` assertions); provenance gate — both images built from checkout `d11ab82` (`BUILD_COMMIT d11ab82` in backend and frontend); `/app/uploads` mounted-volume guard OK; odoStatus active-leg parity PASS; SSE auth gate PASS; health check `env: production`, `db: up`, `uploads: ok` (435 files); production UI returns HTTP 200.
- Post-deploy read-only check inside `ams-backend-1`: the saved production `rejectBelowLastReturn` row is old built-in wording and is upgraded at read time to the new shared template; `odoRejectedText('READY', 235211, below-return reason)` returns the new message with `Vehicle ABC-123` and both numbers. No production data was changed; no live Telegram E2E was run on production.
- `Settings.tsx` label/placeholder update is in the production frontend image; the Settings screen was not re-viewed in the production browser after this deploy.

### 3.1.14 Ferry Telegram chat auto cleanup at START/END — 2027-01-02 (commits `5065f10`, `77c0fef`, `1bdf777`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.15)

**Request:** like the Car trip clean mode, clean the Ferry driver chat at START/END completion so only the last success message stays. Stored odometer photos and audit rows must not be touched.

- New migration `backend/prisma/migrations/20270102090000_ferry_driver_messages/migration.sql` and Prisma model `FerryDriverMessage` (`ferry_driver_messages`): `role` (`BOT`/`INPUT`), `kind` (`BOT`/`USER`), `chatId`, `messageId`, `cleanupStatus`, `cleanupAttemptedAt`, `deletedAt`, `lastError`; unique `(chatId, messageId, role)`. Applied automatically by `npx prisma migrate deploy` on container start.
- `backend/src/cars/ferry-telegram.service.ts`: all ferry bot messages now send through `sendRawReturningId` (falling back to `sendRaw` for legacy test doubles) and are tracked as `BOT`; the driver's photo/number/`/cancel` messages are tracked as `INPUT` via the message id passed from `TelegramService` (`handlePhoto`, `handleText`, `handleLatePhoto` and routing functions).
- `cleanupFerryChat(chatId)` reuses `cleanupDriverMessages()` + `TelegramService.cleanupApi()`: within 48 h the bot prompts/refusals and driver number/photo bubbles are deleted; old bot messages (>48 h) are edited to `—`; old driver messages are marked `SKIPPED_AGE` and left alone (Telegram does not allow a bot to edit/delete them). Status is saved per row (`DELETED`/`ARCHIVED`/`SKIPPED_AGE`/`NOT_FOUND`/`FAILED`/`FAILED_PERMANENT`) so a restart does not lose the list. Cleanup never throws and never blocks odometer recording.
- Cleanup points: `finishStart` (before the START success is sent), `finishEnd` (before the END success — also removes the earlier START success and return card), `/cancel` (before the cancelled message), and a late return photo `READY` (before the attached confirmation). Refusals/wrong photos are not deleted immediately; they are removed when the leg completes.
- Stored photo files under `/app/uploads/ferry` and audit rows are not touched by cleanup.
- Unit tests `backend/test/ferry-telegram-flow.test.ts`: **50/50** pass, including three new cleanup tests (START/END delete prompts+inputs and keep only END success; refusals/wrong photos cleaned, old bot archived to `—`, old driver message skipped; late photo cleans earlier success). Related suites `telegram-odo-reject-templates` 11/11 and `car-odometer-pending-photo` 10/10 still pass.
- Live E2E on testing `:8030` (`scripts/server/verify-ferry-cleanup-e2e.js`, **22/22**): drives real `TelegramService.handleUpdate` and compiled Ferry services with outgoing Bot API stubbed; `/ferry` picker → below-return refusal → start photo → start number+photo → START success → return card → end photo+caption → END success. Verified: only the final END success stays pending in `ferry_driver_messages`; old bot picker archived to `—`; old driver number skipped; START success and return card deleted at END; `startOdoKm`/`endOdoKm`/photo columns and audit rows unchanged; stored start/end image files still exist; fixtures (trip, fixture trip, audits, notification, inbound rows, ferry message rows, files, driver/car status) restored.
- Existing live scripts (`verify-ferry-e2e.js`, `verify-ferry-odo-size-e2e.js`, `verify-old-photo-guard-e2e.js`, `verify-rc9-below-return-e2e.js`) were updated to stub `sendRawReturningId`; after the change `verify-ferry-e2e.js` 36/36 and `verify-rc9-below-return-e2e.js` 13/13 pass on testing.
- Testing deploy details: see log `/tmp/deploy-ferry-clean2.log`; production `:80` was not deployed or changed at that time. It was later deployed (production deploy and real Telegram verification: section 3.1.15); current production build is `a71de7d`.

### 3.1.15 Production deploy + real Telegram chat verification for Ferry cleanup — 2027-01-02 (checkout/build `fee8ed5`; rollback target `d11ab82`)

- Requested by product: deploy Ferry chat cleanup to production `:80` and check the real Telegram chat that old messages are deleted / edited to “—” and only the success message stays.
- Pre-deploy backups (taken before the deploy): `backups/ams-prod_2027-01-02_101516.sql.gz` (127 tables, 1.5M) and `backups/ams-uploads_2027-01-02_101517.tgz` (435 files, 60M), both OK.
- Deploy command: `ROLLBACK_COMMIT=d11ab82 NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0, log `/tmp/deploy-prod-ferry-clean.log`). Previous production build stamp: `d11ab82` (code `b0b15df`, below-return message); rollback target `d11ab82`. New build stamp: `fee8ed5`.
- Gates passed: night-clock suite green at 03:00 Yangon (all suites on the new image); build provenance gate OK for backend and frontend; `/app/uploads` mounted-volume guard OK; odoStatus active-leg parity PASS; SSE auth gate PASS; production health `env: production`, `db: up`, `uploads: ok` (435 files, mounted, writable).
- Migration applied automatically on backend container start: `ferry_driver_messages` table now exists in production (0 rows after the test fixtures were restored). No existing production table rows were changed by the migration.
- Real Telegram verification: `scripts/server/verify-ferry-cleanup-prod-telegram.js` run inside `ams-backend-1` against the production DB and the real bot token / real Telegram Bot API, on chat `1501493695` (the test chat used by existing live Telegram scripts). Result **18/18** pass.
  - Real bot messages sent: picker `14592`, start prompt `14593`, ask-number `14594`, START success `14595`, return card `14596`, END success `14597`.
  - START cleanup used the real `deleteMessage` API: `14592`, `14593`, `14594` returned ok and were marked `DELETED`; only START success `14595` stayed pending.
  - END cleanup used the real `deleteMessage` API: START success `14595` and return card `14596` returned ok and were marked `DELETED`; only final END success `14597` stayed pending.
  - The final END success bubble (`14597`) was left in the real chat on purpose as evidence. The test chat already had older unrelated messages that the test did not touch.
  - Stored START/END photo files in `/app/uploads/ferry` existed after cleanup. Test trip row, test photos, driver/vehicle temporary changes and tracking rows were restored: driver `Kyaw Thiha Maw` back to `AVAILABLE` with original chat id, vehicle `2P2942` back to `AVAILABLE` with mileage `150485`, `ferry_driver_messages` 0 rows, open ferry trips 0, `audit_logs` 6086 (unchanged), `notifications` 12125 (unchanged), uploads 435 files.
  - >48 h archive path: a fresh real bot message (`14598`) was cleaned with a simulated delete refusal (`message can't be deleted for everyone`); cleanup called the real `editMessageText` API to set `—` (Telegram returned ok; row outcome `ARCHIVED` via `editMessageText`). The test message was deleted after the check. A genuinely >48 h old message cannot be created in a fresh test; the real age-limit refusal was simulated and the fallback is covered by unit tests.
  - Limitation: the bot cannot create a real driver-sent bubble; real `deleteMessage` was verified on real bot prompts/refusals/successes, while deletion of driver number/photo bubbles was verified on testing `:8030` with the same cleanup helper.
  - First real run scored 17/18 because the test wrongly counted its own audit-stub entries; the assertion was fixed and the rerun scored 18/18. No production data was left behind.

### 3.1.16 Car Start/End refused odometer warning below rejected photo — 2027-01-02 (commit `f84cba8`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.17)

- Requested by product (screenshot CAR-202701-0004 · ddddd, vehicle YGN-5678, driver U Zaw Zaw): in Car Start and End odometer, show the rejection message under the rejected Driver Odometer Photo + Text, like Ferry, so the driver can tell whether their message was an error or actually arrived.
- Root cause: in Car clean-card mode (`driver.clean_cards=1`) the warning was an edit of the older `LEG_CARD` above the driver's photo (`editLegCardState(..., 'ERROR')`), so the ⚠️ bubble stayed above the rejected photo the driver just sent. The non-clean flow and Ferry already send a plain message after the driver's photo.
- Fix (`backend/src/telegram/telegram.service.ts`): new `postLegCardBelow()` sends the refusal as a NEW bot message after the driver's rejected photo/number, moves the tracked `LEG_CARD` row to the new `messageId` with state `ERROR`, and deletes/archives the superseded old card above it. Used in `recordOdoReading()` (photo+caption and number paths), `handleOdoConfirm()` (rejected confirm tap) and `handleOdoPhoto()` (`photoTooBig`, `photoGetFailed`) for both READY (Start) and BACK (End).
- Tests (`backend/test/driver-leg-card-clean-flow.test.ts`, **28 passed / 0 failed**): Start refusal assertion updated (new message + old card cleaned + moved row) and new End photo+caption below-departure refusal test added; both verify valid retry finalizes on the moved card and cleans rejected + accepted inputs.
- Testing deploy: build stamped `f84cba8` is live on `:8030`; build/provenance, health (`db: up`, `uploads: ok`), uploads volume guard, odoStatus parity, SSE auth and night-clock gate (173/173 suites) passed. The deploy script's Ferry live E2E gate stopped on fixtures: `1 free driver(s), 3 free car(s) — need 2 and 3` because testing has only two drivers and U Zaw Zaw is bound to the active manual test `CAR-202701-0004` (U Zaw Zaw / YGN-5678, chat `1501493695`); that active test and chat were left untouched. The stack still runs the new `f84cba8` images.
- Focused testing-stack E2E: `scripts/server/verify-car-reject-below-e2e.js` run inside `ams-test-backend-1` against the testing build and testing DB with `TG_DRY_RUN=1` (Bot API stubbed because the shared test chat is in active use) — **32/32 passed**, cleanup OK (all temp rows/files/audits 0, table deltas 0, flags restored, driver U Aung Kyaw chat/status restored).
  - Start (READY, photo+caption 45,000 below last return 45,200): old card `500002` < rejected photo `500003` < refusal `500004`; old card deleted by API; no refusal edit on old card; tracked READY card moved to `500004` state `ERROR`; audit `CAR_ODOMETER_REJECTED` READY with kept rejected photo file. Valid retry 45,250 finalizes Start card on `500004`, deletes both photo inputs (500003, 500005), Ready stamped.
  - End (BACK, photo+caption 45,200 below departure 45,250): old card `500008` < rejected photo `500009` < refusal `500010`; old card deleted; tracked BACK card moved to `500010` state `ERROR`; audit `CAR_ODOMETER_REJECTED` BACK with kept rejected photo file. Valid retry 45,300 finalizes End card on `500010`, deletes both photo inputs (500009, 500011), Back stamped/released, document `COMPLETED`.
- Limitation: real Telegram network send was not used for this check because chat `1501493695` is bound to the active manual test and sending there would disturb it; the same testing image/DB/services ran through the full flow with a stubbed Bot API, and real Bot API delete/edit behavior is already proven by section 3.1.15. At that time Production `:80` was not deployed or changed for this request; the fix was later deployed to production (section 3.1.17), and current production build is `a71de7d`.

### 3.1.17 Production deploy of Car Start/End rejected-photo cleanup — 2027-01-02 (checkout/build `56d411a`; rollback target `fee8ed5`)

- Pre-deploy backups (taken before the deploy): `backups/ams-prod_2027-01-02_112358.sql.gz` (128 tables, 1.5M) and `backups/ams-uploads_2027-01-02_112359.tgz` (435 files, 60M), both OK.
- Deploy command: `ROLLBACK_COMMIT=fee8ed5 NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0, log `/tmp/deploy-prod-car-reject-below.log`). Previous production build stamp: `fee8ed5`; rollback target `fee8ed5` (`fee8ed5120d4aed15dcea0ab14d0df29497d5e58`). New build stamp: `56d411a` (includes fix `f84cba8`, testing verification `5d33e54`, and `showLegCard` forceNew cleanup `56d411a`).
- Testing re-check before the production deploy: build `56d411a` on `:8030`; focused E2E `scripts/server/verify-car-reject-below-e2e.js` with `TG_DRY_RUN=1` passed **32/32**, cleanup OK.
- Gates passed: night-clock test gate at 03:00 Yangon 173/173 suites passed plus phase1-leg-sync 8 passed; build provenance OK for backend and frontend (`56d411a`); `/app/uploads` mounted-volume guard OK; odoStatus active-leg parity PASS; SSE auth gate PASS.
- Post-deploy check: `/api/build` returns `backend: 56d411a`, `env: production`; health `db: up`, `uploads: ok` (435 files, mounted, writable); production UI `:80` HTTP 200.
- No migration was added by this change; the deploy changed only the backend code. No real Telegram live E2E was run on the production chat for this deploy; real Bot API send/delete/edit behavior was proven in section 3.1.15, and the Car refusal flow on testing is in section 3.1.16 and the `56d411a` re-check above.
- Rollback: restore the backups if needed, then run `ROLLBACK_COMMIT=<previous-good-sha> NO_PULL=1 bash scripts/server/deploy-prod.sh`; `fee8ed5` is the recorded rollback target.

### 3.1.18 Car Start/End Driver Confirm message below the sent photo — 2027-01-02 (commits `b54d6f7`, `29f581b`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.20)

- Requested by product (screenshot: confirm card “Ready အလိုအလျောက် — … Depart” at 7:50 PM above driver photo `12035` at 7:51 PM): make the Driver Confirm message appear below the sent photo for both Start and End odometer.
- Root cause: in clean-card mode (`driver.clean_cards=1`) the auto confirm card edited the older `LEG_CARD` above the driver's photo (`showLegCard(..., 'CONFIRM', keyboard)` without `forceNew`). The non-clean flow and Ferry already send a new message after the photo.
- Fix (`b54d6f7`, `backend/src/telegram/telegram.service.ts`): all 4 clean-mode CONFIRM call sites in `handleOdoPhoto()` and `handleOdoText()` pass `{ forceNew: true }`; the new card is sent below the photo, the tracked `LEG_CARD` row moves to it, and the old card above is deleted. `showLegCard` keeps its card-state validation.
- Unit tests (`b54d6f7`, `backend/test/driver-leg-card-clean-flow.test.ts`, **33 passed / 0 failed**): 5 new tests cover Start auto confirm photo+caption, End auto confirm, number-first + photo, auto photo + number text, recent photo + number before Ready tap.
- Focused E2E (`29f581b`, `scripts/server/verify-car-confirm-below-e2e.js`): run inside `ams-test-backend-1` on testing build `29f581b` with `TG_DRY_RUN=1` (Bot API stubbed; chat `1501493695` was in active manual test) — **27/27 passed**, cleanup OK (deltas 0, flags restored, activeLive 0). Start order: old card `500002` < number `500003` < photo `500004` < confirm `500005`; End order: old card `500008` < number `500009` < photo `500010` < confirm `500011`; old cards deleted, never edited; confirm tap finalizes SAVED on the moved card; inputs deleted; document COMPLETED.
- Re-check after the retry fix (`5fefe93`) on testing build `5fefe93`: confirm E2E **27/27**, reject E2E **32/32**, cleanup OK both.
- Push: `b54d6f7` and `29f581b` were pushed to `origin/main` (`a442cce..29f581b`). At that time Production `:80` was not touched and stayed at build `56d411a`; it was later deployed (section 3.1.20) and is now at `a71de7d` (sections 3.1.26, 3.1.27).

### 3.1.19 Car End refusal retry fell into the “no live trip” reply — 2027-01-02 (commit `5fefe93`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.20)

- Reported by product with two screenshots after an End refusal (12,025 below departure 12,035): the refusal asked for a new number + dashboard photo, but the resend (photo+caption `12035`) got “🔢 ဂဏန်း 12035 ကို မှတ်ထားပါတယ် — live trip တစ်ခုတည်း မတွေ့ပါ။ Ready/Back ကို နှိပ်ပြီး odometer ဓာတ်ပုံ ပို့ပါ 📷”. The two messages contradict each other.
- Evidence on the testing DB (trip `CAR-202701-0005`, U Zaw Zaw, chat `1501493695`, vehicle `YGN-5678`): planned `endDate` `14:18 UTC`; End refusal `CAR_ODOMETER_REJECTED` BACK 12,025 at `13:39:55 UTC`; photo+caption `12035` at `13:40:30 UTC` got the `odoAutoNoTrip` text (backend log `TG text update ... "12035"`), photo row later `VOID`; the driver re-tapped Back at `13:44:51` and text `12045` finalized BACK at `13:45:16`.
- Root cause: a refusal clears the pending capture (P4) on purpose so the rejected photo/number is never reused. When the return is early (`endDate` still in the future), `resolveAutoOdoTrip()` and `resumeOdometerCapture()` both returned null (window open, no Back stamp yet), so the retry photo fell through to the bare-number text path, which matched no live trip. For Start the auto resolver already re-finds the trip through `driverNotedAt`; End before the planned time had no such path.
- Fix (`5fefe93`, `backend/src/telegram/telegram.service.ts`): new `recentOdoRejection(requestId, stage)` checks the latest `CAR_ODOMETER_REJECTED` audit row for the request within the pending-file TTL (24 h). When the single live trip has started + departed + no end reading yet and its latest refusal is for `BACK`, `resolveAutoOdoTrip()` returns `{ assignment, stage: 'BACK', retry: true }`. Callers arm it as the normal tapped flow (`auto = !retry`), so photo+caption records directly, a bare number asks for the photo, and a photo alone asks for the number — no re-tap of Back is needed and no rejected photo/number is reused.
- Unit tests (`5fefe93`, `backend/test/telegram-odo-auto-accept.test.ts`, **13 passed / 0 failed**): 2 new tests — BACK photo+caption after a refusal before window end records and stamps Back; bare BACK number after a refusal arms and asks for the photo, with no false no-live-trip text. Related suites also green: `odometer-pending-hardening` 13/13, `telegram-odometer-evidence` 5/5, `car-odometer-pending-photo` 10/10, `telegram-odo-reject-templates` 11/11, `driver-leg-card-clean-flow` 33/33, `telegram-odometer-pending` 7/7, `telegram-odometer-resume` 5/5, `odometer-evidence-guard` 12/12.
- `tsc --noEmit`: only the 6 pre-existing `src/manual/manual.service.ts` errors; none in changed files.
- Testing deploy: build `5fefe93` live on `:8030` (`/api/build` `backend: 5fefe93`, `env: testing`); `deploy-testing.sh` exit 0 with all gates passed (night-clock, provenance, uploads guard, odoStatus parity, SSE auth, Ferry live E2E 36/36).
- Focused E2E (`verify-car-reject-below-e2e.js`, updated in `5fefe93`): the End retry section no longer re-taps Back; it sends the corrected photo+caption while `endDate` is still in the future and checks no false “no live trip” reply — **32/32 passed**, cleanup OK. Re-run of `verify-car-confirm-below-e2e.js`: **27/27 passed**, cleanup OK.
- Limitation: same as sections 3.1.16/3.1.18 — `TG_DRY_RUN=1` used because the shared test chat is bound to real driver testing; no real Telegram network send. Existing testing trip `CAR-202701-0005` data was not changed; the fix was verified with temporary fixtures only. At that time Production `:80` was not touched (still `56d411a`); the fix was later deployed (section 3.1.20), and current production build is `a71de7d`.

### 3.1.20 Production deploy of Car confirm-below-photo and End reject retry fixes — 2027-01-02 (checkout/build `8591dfd`; rollback target `56d411a`)

- Pre-deploy backups: `backups/ams-prod_2027-01-02_140351.sql.gz` (128 tables, 1.4M) and `backups/ams-uploads_2027-01-02_140351.tgz` (435 files, 59M), both OK.
- Deploy command: `ROLLBACK_COMMIT=56d411a NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0, log `/tmp/deploy-prod-car-confirm-retry.log`). Previous production build stamp: `56d411a`; rollback target `56d411a` (`56d411adb5f318fcd1283b04bc34add7036abec6`). New build stamp: `8591dfd` (contains confirm fix `b54d6f7`, confirm E2E `29f581b`, End retry fix `5fefe93`, docs `8591dfd`).
- Gates passed: night-clock test gate at 03:00 Yangon 173/173 suites passed plus phase1-leg-sync 8 passed; uploads volume guard OK; build provenance OK for backend and frontend (`8591dfd`); odoStatus active-leg parity PASS; SSE auth gate PASS.
- Post-deploy check: `/api/build` returns `backend: 8591dfd`, `env: production`; health `db: up`, `uploads: ok` (435 files, mounted, writable); production UI `:80` HTTP 200.
- No migration was added by this change; only backend code changed. No real Telegram network E2E was run on production; the flows were verified on testing `:8030` with `TG_DRY_RUN=1` (sections 3.1.18, 3.1.19). Production data was not changed by this deploy.
- Rollback: restore the backups if needed, then run `ROLLBACK_COMMIT=<previous-good-sha> NO_PULL=1 bash scripts/server/deploy-prod.sh`; `56d411a` is the recorded rollback target.

### 3.1.21 Car photo+caption before the Back tap (window still open) — 2027-01-02 (commit `a711f98`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.23)

- Reported by product: with the return window still open and Back at Office not tapped yet, a driver photo+caption still got “live trip တစ်ခုတည်း မတွေ့ပါ”. The trip exists; the reply must say so and tell the driver to tap Back at Office.
- Root cause: after Depart and before the Back tap, `resolveAutoOdoTrip()` returned null for the single live trip (no auto BACK while the window is open, and no Back stamp yet), so the photo caption / bare number fell through to the bare-number text path and got the no-live-trip template. Before Depart the same fallthrough applied.
- Fix (`a711f98`, `backend/src/telegram/telegram.service.ts`): the single live trip now resolves as `BACK_TAP_FIRST` after Depart and `DEPART_FIRST` before Depart, with a new template `carBackTapFirst` (“🚗 ခရီးစဉ် {doc} ရှိပါတယ် — Back at Office ကို နှိပ်ပြီး odometer ဓာတ်ပုံနှင့် ဂဏန်း ဆက်ပို့ပါ 📷 …”) that names the trip and says the sent photo/number is kept for the Back tap. The new key is in `driver-templates.ts` (default), the Settings DTO and the Settings editor (`frontend/src/pages/Settings.tsx`). A photo with no caption stays unowned and silent only before Back (keeps the old closed-ferry guard `W3`); before Depart it still gets the Depart-first reply. A photo+caption, a bare number, or a Back-tap retry gets the accurate reply.
- Unit tests (`backend/test/telegram-odo-auto-accept.test.ts`, **16 passed / 0 failed**): 3 new tests cover photo+caption before Back, bare number before Back, and photo+caption before Depart; none gets the no-live-trip text. Related suites green: `ferry-telegram-flow` 50/50, `odometer-pending-hardening` 13/13, `driver-leg-card-clean-flow` 33/33, `telegram-odo-reject-templates` 11/11, `telegram-odometer-evidence` 5/5, `car-odometer-pending-photo` 10/10, `telegram-driver-messages-templates` PASS, `telegram-odometer-pending` 7/7, `telegram-odometer-resume` 5/5, `odometer-evidence-guard` 12/12.
- `tsc --noEmit`: only the 6 pre-existing `src/manual/manual.service.ts` errors; none in changed files.
- Testing deploy: build `a711f98` live on `:8030` (`/api/build` `backend: a711f98`, `env: testing`); first deploy attempt aborted at the night-clock gate on `ferry-telegram-flow` (`W3` no-caption photo silence) — fixed by keeping a caption-less photo silent, then `deploy-testing.sh` exit 0 with all gates passed (night-clock 173/173, provenance, uploads guard, odoStatus parity, SSE auth, Ferry live E2E 36/36).
- Focused E2E (`verify-car-reject-below-e2e.js`, updated in `a711f98`, `TG_DRY_RUN=1`): added checks for Before Depart (`🗣 Ready ပြီးရင် Depart ...`, no write) and Before Back (`🚗 ခရီးစဉ် CAR-L-REJ-… ရှိပါတယ် — Back at Office ...`, no End reading or capture armed) — **36/36 passed**, cleanup OK (deltas 0, activeLive 0).
- Fresh-eyes review (`64527ae`): `a711f98` had suppressed the caption-less photo reply for both `BACK_TAP_FIRST` and `DEPART_FIRST`, which removed the old Depart-first reply on window-over trips. The silent guard now covers only `BACK_TAP_FIRST`; a caption-less photo before Depart gets the Depart-first reply again. Added unit test (`telegram-odo-auto-accept` **17/17**). Re-deployed testing build `64527ae`; `deploy-testing.sh` exit 0; focused E2E **36/36**, cleanup OK. At that time Production `:80` stayed at `8591dfd`; it was later deployed (section 3.1.23) and is now at `a71de7d` (sections 3.1.26, 3.1.27).
- Limitation: same as sections 3.1.16/3.1.18 — `TG_DRY_RUN=1` (Bot API stub), no real Telegram network send. At that time Production `:80` was still at build `8591dfd`; these commits were later pushed to `origin/main` (`81332f7..e25614d`) and deployed to production (section 3.1.23); current production build is `a71de7d` (sections 3.1.26, 3.1.27).

### 3.1.22 Car photo-before-Back: auto-clean the tap-Back prompt and the reused driver photo — 2027-01-02 (commit `c44dfa0`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.23)

- Reported by product with screenshots of `CAR-202701-0007` (U Zaw Zaw, chat `1501493695`, vehicle `YGN-5678`): when the driver sent a photo+caption before tapping Back, the bot sent the `carBackTapFirst` prompt and then the final End card reused that photo, leaving two copies of the photo and the prompt in the chat.
- Evidence on the testing DB: assignment `e3e43ff2-29e3-4057-b460-f2ec40e0c33f`; inbound `PHOTO` caption `12055` message `1617` at `14:27:37 UTC` stayed `NONE` until the Back tap; Back opened `14:27:56` and picked the same photo/number; final End card `1619` saved `14:28:08`. `car_driver_messages` had no `INPUT` row for `1617` and no row for the prompt, so cleanup deleted neither.
- Root cause: (1) the tap-Back prompt was sent as an untracked plain `sendMessage`; (2) when `askOdometer()` / `handleOdoText()` reused a photo or number from the inbound log (sent before the tap), the driver\'s Telegram message id was never saved as an `INPUT` row, so leg cleanup did not delete it.
- Fix (`c44dfa0`, `backend/src/telegram/telegram.service.ts`): new `trackTransientBot()` saves the `BACK_TAP_FIRST` prompt as a `TRANSIENT` bot row for the BACK leg; `sendAutoBlockedReply()` sends the blocked reply and tracks that prompt. `recentOdoNumber()` / `recentOdoPhoto()` now return the inbound `telegramMessageId`; `askOdometer()` and `handleOdoText()` call `trackDriverInput()` for each reused number/photo message id. The existing `cleanupTrackedMessages()` then deletes the prompt and the driver photo/number when the leg saves.
- Unit tests (`backend/test/driver-leg-card-clean-flow.test.ts`, **34 passed / 0 failed**): 1 new test sends photo+caption before Back on an open-window trip, checks the prompt is tracked as `TRANSIENT`, taps Back, confirms, and checks the prompt and the reused photo input are deleted and marked `DELETED`. Related suites green: `telegram-odo-auto-accept` 17/17, `ferry-telegram-flow` 50/50, `odometer-pending-hardening` 13/13, `telegram-odo-reject-templates` 11/11, `car-odometer-pending-photo` 10/10, `telegram-odometer-evidence` 5/5, `telegram-odometer-pending` 7/7, `telegram-odometer-resume` 5/5, `odometer-evidence-guard` 12/12, `telegram-odometer-cross-trip` 13/13.
- `tsc --noEmit`: only the 6 pre-existing `src/manual/manual.service.ts` errors; none in changed files.
- Testing deploy: build `c44dfa0` live on `:8030`; `deploy-testing.sh` exit 0 with all gates passed. Focused E2E (`verify-car-reject-below-e2e.js`, updated in `c44dfa0`, `TG_DRY_RUN=1`): added check that the tap-Back prompt (`500011`) is deleted after the End card saves — **37/37 passed**, cleanup OK (deltas 0, activeLive 0).
- Limitation: same as sections 3.1.16/3.1.18 — `TG_DRY_RUN=1` (Bot API stub), no real Telegram network send. Existing testing trip `CAR-202701-0007` data was not changed; the fix was verified with temporary fixtures only. At that time Production `:80` stayed at build `8591dfd`; these commits were later pushed to `origin/main` (`81332f7..e25614d`) and deployed to production (section 3.1.23); current production build is `a71de7d` (sections 3.1.26, 3.1.27).

### 3.1.23 Production deploy of Car photo-before-Back prompt + reused-photo cleanup fixes — 2027-01-02 (checkout/build `e25614d`; rollback target `8591dfd`)

- Requested by product: push the testing-verified commits to origin `main` and deploy the Car photo-before-Back cleanup fix (`c44dfa0`) to Production `:80`, with backups, all gates and a rollback target.
- Push: `81332f7..e25614d main -> main` (6 commits: `a711f98`, `4df91dc`, `64527ae`, `6780d67`, `c44dfa0`, `e25614d`).
- Pre-deploy backups: `backups/ams-prod_2027-01-02_144646.sql.gz` (128 tables, 1.5M, gzip OK) and `backups/ams-uploads_2027-01-02_144646.tgz` (442 entries, 60M, mount `/app/uploads` volume `ams_uploads_data`).
- Deploy command: `ROLLBACK_COMMIT=8591dfd NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0, log `/tmp/deploy-prod-car-cleanup.log`). Previous production build: `8591dfd`; rollback target `8591dfd` (`8591dfdbbd9426790dda1b4b2d67e1f0c2f5e025`). New build stamp: `e25614d`.
- Gates passed: night-clock test gate at 03:00 Yangon 173/173 suites passed plus phase1-leg-sync 8 passed; uploads volume guard OK; build provenance OK for backend and frontend (`e25614d`); odoStatus active-leg parity PASS; SSE auth gate PASS.
- Post-deploy check: `/api/build` returns `backend: e25614d`, `env: production`; `/api/health` shows `db: up`, `uploads: ok` (435 files, mounted, writable); production UI `:80` HTTP 200; `ams-backend-1` / `ams-frontend-1` recreated and up.
- No migration was added; only backend code (plus docs) changed. No real Telegram network E2E was run on production; flows were verified on testing `:8030` with `TG_DRY_RUN=1` (sections 3.1.21, 3.1.22). Production data was not changed by this deploy.
- Rollback: restore backups if needed, then run `ROLLBACK_COMMIT=<previous-good-sha> NO_PULL=1 bash scripts/server/deploy-prod.sh`; `8591dfd` is the recorded rollback target.

### 3.1.24 Back at Office button on the Car tap-Back prompt — 2027-01-02 (commit `8f879df`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.26)

- Requested by product with a screenshot of `CAR-202701-0008`: when the driver sends the odometer photo + number before tapping Back, the `carBackTapFirst` prompt should carry a Back at Office button for that trip, so the driver can tap it right there.
- Fix (`8f879df`, `backend/src/telegram/telegram.service.ts`): `sendAutoBlockedReply()` sends the `BACK_TAP_FIRST` prompt with an inline keyboard row `[{ text: btnBackAtOffice, callback_data: "backtap:<assignmentId>" }]`. `handleCallback()` treats `backtap:` as `returned:` after the driver-binding check, and skips the stale-card guard for it because the prompt is a separate message from the assignment card. The prompt stays tracked as `TRANSIENT` and is still cleaned when the leg saves.
- Unit test (`backend/test/driver-leg-card-clean-flow.test.ts`, **34 passed / 0 failed**): the reused-photo test now checks the prompt button payload and taps `backtap:<assignmentId>` on the prompt message (not the assignment card) to open the confirm card. Related suites green: `telegram-odo-auto-accept` 17/17, `ferry-telegram-flow` 50/50, `odometer-pending-hardening` 13/13, `telegram-odo-reject-templates` 11/11. `tsc --noEmit`: only the 6 pre-existing `manual.service.ts` errors.
- Testing deploy: build `8f879df` live on `:8030`, all gates passed. Focused E2E (`verify-car-reject-below-e2e.js`, `TG_DRY_RUN=1`): new check for the prompt button and the Back flow starts from tapping the prompt button — **38/38 passed**, cleanup OK (deltas 0, activeLive 0).
- Limitation: `TG_DRY_RUN=1` (Bot API stub), no real Telegram send. Real Telegram button display and tap should be checked by the driver on the testing bot. At that time Production `:80` stayed at build `e25614d`; this commit was later pushed and deployed to production (section 3.1.26); current production build is `a71de7d` (section 3.1.27).

### 3.1.25 Noted and Depart buttons on the Car blocked prompts with cleanup — 2027-01-02 (commit `012159f`; tested on `:8030`, deployed to production through `a71de7d` — section 3.1.26)

- Requested by product: add a Noted button when the driver sends a photo/number before tapping Noted, and a Depart button when the driver sends one before tapping Depart, like the Back at Office prompt. Track those prompts as `TRANSIENT` and clean them when the leg saves.
- Fix (`012159f`, `backend/src/telegram/telegram.service.ts`): `resolveAutoOdoTrip()` now returns the assignment id for both `NOTED_FIRST` and `DEPART_FIRST` (single live trip). `sendAutoBlockedReply()` adds `{ text: btnNoted, callback_data: "notedtap:<assignmentId>" }` for `NOTED_FIRST` and `{ text: btnDepart, callback_data: "departtap:<assignmentId>" }` for `DEPART_FIRST`. `handleCallback()` maps `notedtap:` → `noted` and `departtap:` → `depart`, skipping the stale-card guard for prompt messages (the driver-binding check still runs). Prompts are tracked as `TRANSIENT`: Noted prompt on the READY leg (cleaned on READY save), Depart prompt on the BACK leg (cleaned on BACK save, since READY is already saved).
- Unit tests (`backend/test/driver-leg-card-clean-flow.test.ts`, **36 passed / 0 failed**): 2 new tests — (1) photo+caption before Noted shows the ✓ Noted prompt, tracked TRANSIENT READY; tapping `notedtap` stamps Noted; a new photo+caption auto-arms READY; confirming saves the Start reading and deletes the prompt; (2) photo+caption before Depart shows the 🚗 Depart prompt, tracked TRANSIENT BACK; tapping `departtap` stamps Depart; the Back tap reuses the photo; confirming saves the End reading and deletes the prompt and reused photo. Related suites green: `telegram-odo-auto-accept` 17/17, `ferry-telegram-flow` 50/50, `odometer-pending-hardening` 13/13, `telegram-odo-reject-templates` 11/11, `car-odometer-pending-photo` 10/10, `telegram-odometer-evidence` 5/5, `telegram-odometer-pending` 7/7, `telegram-odometer-resume` 5/5, `odometer-evidence-guard` 12/12, `telegram-odometer-cross-trip` 13/13. `tsc --noEmit`: only the 6 pre-existing `manual.service.ts` errors.
- Testing deploy: build `012159f` live on `:8030`, all gates passed. Focused E2E (`verify-car-reject-below-e2e.js`, `TG_DRY_RUN=1`): added Depart button check, taps `departtap` from the prompt, and checks Depart prompt cleanup after the End card saves — **40/40 passed**, cleanup OK (deltas 0, activeLive 0).
- Limitation: `TG_DRY_RUN=1` (Bot API stub), no real Telegram send. Real button display and tap should be checked by the driver on the testing bot. At that time Production `:80` stayed at build `e25614d`; these commits were later pushed and deployed to production (section 3.1.26); current production build is `a71de7d` (section 3.1.27).

### 3.1.26 Production deploy of prompt buttons and prompt cleanup fixes — 2027-01-02 (checkout/build `3f999c2`; rollback target `e25614d`)

- Requested by product: push the testing-verified commits and deploy prompt button changes to Production `:80`.
- Push: `eef5e4e..3f999c2 main -> main` (4 commits: `8f879df`, `373fe05`, `012159f`, `3f999c2`).
- Pre-deploy backups: `backups/ams-prod_2027-01-02_151241.sql.gz` (128 tables, 1.5M, gzip OK) and `backups/ams-uploads_2027-01-02_151241.tgz` (442 entries, 60M).
- Deploy command: `ROLLBACK_COMMIT=e25614d NO_PULL=1 bash scripts/server/deploy-prod.sh` (exit 0, log `/tmp/deploy-prod-prompt-buttons.log`). Previous production build: `e25614d`; rollback target `e25614d` (`e25614d1f4800357466ae5e91b79544e0d490aac`). New build stamp: `3f999c2`.
- Gates passed: night-clock test gate at 03:00 Yangon 173/173 suites plus phase1-leg-sync 8/8; uploads volume guard OK; build provenance OK for backend and frontend (`3f999c2`); odoStatus active-leg parity PASS; SSE auth gate PASS.
- Post-deploy check: `/api/build` returns `backend: 3f999c2`, `env: production`; `/api/health` shows `db: up`, `uploads: ok` (435 files); production UI `:80` HTTP 200; backend/frontend containers up.
- No migration was added; only backend code (plus docs) changed. Production data was not changed. No real Telegram network E2E was run on production; flows were verified on testing `:8030` with `TG_DRY_RUN=1` (sections 3.1.24, 3.1.25).
- Rollback: restore backups if needed, then run `ROLLBACK_COMMIT=<previous-good-sha> NO_PULL=1 bash scripts/server/deploy-prod.sh`; `e25614d` is the recorded rollback target.

### 3.1.27 Ferry return-done message wording + bold Start/End and kilo numbers — 2027-01-02 (commit `a71de7d`; testing `:8030` and production `:80`)

- Requested by product: change the Ferry return-done text to `✅ Vehicle {no} အတွက် Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {no} Start X → End Y km ...`, bold the Start/End labels, and color the kilo numbers if possible; drop the second line `ခရီးအသစ် စဖို့ /ferry ရိုက်ပါ`.
- Fix (`a71de7d`, `backend/src/settings/driver-templates.ts`, `backend/src/cars/ferry-telegram.service.ts`): new default `✅ Vehicle {vehicleNo} အတွက် Ferry ပြန်ရောက် မှတ်တမ်းတင်ပြီး — {vehicleNo} <b>Start</b> <b>{from}</b> → <b>End</b> <b>{to}</b> km{kmPart}{timePart}`; the Ferry bot already sends HTML parse mode. `finishEnd()` no longer appends `ferryReturnNewTrip`. Old saved default wording upgrades to the new default in `normalizeDriverTemplates()`.
- Text color: Telegram Bot API does not support colored text (only HTML tags such as bold/italic/underline/code). The kilo numbers are bold instead, and this limitation is recorded here.
- Tests: `ferry-telegram-flow` **50/50**, `telegram-driver-messages-templates` **30 passed**, `telegram-odo-auto-accept` 17/17, `driver-leg-card-clean-flow` 36/36; `verify-old-photo-guard-e2e.js` default-text check updated. `tsc --noEmit`: only the 6 pre-existing `manual.service.ts` errors.
- Deploy: commit `a71de7d` pushed to origin `main` (`b4ca2f7..a71de7d`). Testing deploy build `a71de7d` on `:8030` (gates all pass, Ferry E2E gate pass). Production backups `backups/ams-prod_2027-01-02_152551.sql.gz` (128 tables) and `backups/ams-uploads_2027-01-02_152551.tgz` (442 entries); deploy `ROLLBACK_COMMIT=3f999c2 NO_PULL=1 bash scripts/server/deploy-prod.sh` exit 0 (log `/tmp/deploy-prod-ferry-return.log`); rollback target `3f999c2` (`3f999c2cdcb3126c3fda3624ae09908bb59e7a46`). Gates: night-clock 173/173 suites, uploads guard, provenance, odoStatus parity, SSE auth.
- Post-deploy: `/api/build` = `a71de7d` on both `:8030` (testing) and `:80` (production); production `/api/health` db up, uploads ok; UI `:80` HTTP 200. No migration; production data not changed.

### 3.1.28 Admin Web UI stage actions vs driver Back-only — live check on testing `:8030` — 2027-01-02 (build `a71de7d`; no code change)

- Question checked with temporary fixtures on testing `:8030` (build `a71de7d`, compiled services and real HTTP API in `ams-test-backend-1`, fixtures cleaned afterwards): what happens when the driver does nothing / taps only Back at Office, and Administration records Noted, Ready, Depart and Back at Office from the Web UI.
- **Driver taps Back at Office only (no Noted/Ready/Depart)** — blocked. `returned:<assignmentId>` answers with the Ready-first toast (“မထွက်ခွာမီ odometer ဓာတ်ပုံ + ဂဏန်း (Ready) …”) and writes nothing: no Noted/Ready/Depart/Back stamps, no odometer capture armed, no end reading.
- **Admin Web UI (all worked):**
  - Noted (`POST /api/cars/assignments/simulate-ack` action `noted`) stamps `driverNotedAt`; audit `DRIVER_NOTED` has `manual: true`, `via: sysadmin`.
  - READY odometer (photo + km via `POST /api/cars/assignments/:id/odometer`) saves `startOdoKm` + photo and auto-stamps Ready (`driverArrivedAt`).
  - Depart (`simulate-ack` action `depart`) stamps `departedAt`.
  - BACK odometer (fresh photo + km) saves `endOdoKm` + photo, auto-stamps Back at Office, completes the request (`COMPLETED`), frees the vehicle (`AVAILABLE`), and audits `CAR_ODOMETER_RECORDED` with `sysadmin`.
  - Override Back (`simulate-ack` action `returned`, `override: true`, no odometer) stamps Back and back-fills missing Noted/Ready, completes the request, frees the vehicle; audit `DRIVER_RETURNED_OVERRIDE` has `manual: true`, `kiloOverride: true`, `via: sysadmin`.
- **Undo Back at Office (`POST /api/cars/requests/:requestId/undo-back`) — important limit:** undo does **not** work after Override Back has already completed the request. On the live check the override moved the request to `COMPLETED`, and undo returned `400 Cannot undo Back at Office from status COMPLETED`. Undo works only while the request is still `IN_PROGRESS`: a trip that was `STARTED` (admin recorded READY odometer) and then got Override Back without a return reading stayed `IN_PROGRESS`; undo then succeeded — Back stamp cleared, request `IN_PROGRESS`, vehicle `IN_USE`, and audit `CAR_BACK_AT_OFFICE_UNDONE` recorded. So the earlier general statement “Override Back can be undone” is true only in the open-request / STARTED-without-return-reading case, not after the override closes the request.
- **If the driver does nothing and Administration does nothing:** the janitor auto-release sweep (`releaseExpired`, every 30 min, window end + 15 min grace) frees vehicle and driver and returns the request to `APPROVED` (audit `CAR_TRIP_WINDOW_RELEASED`). This sweep was not run live on `:8030` during this check because it would also touch two pre-existing old unreleased fixture rows; it is covered by code/unit tests.
- No code change; no production change. Temporary requests, assignments, audits, notifications and photos were removed and driver/vehicle baselines restored.

### 3.2 RC-8 — Cross-flow pending bug (fixed in server HEAD; production incident from old build)

Production admin notes point to an old build:

- `CAR_ODOMETER_PENDING_CLEARED` (2026-12-30): “Stale pending from old build ec6246e; **180749 belongs to 6P5997 ferry start attempt, not 4E2241**”.
- `CAR_ODOMETER_CORRECTED` (2026-12-18): “CAR-202612-0058 was assigned 9F1213 by mistake; **pending 180425 belongs to 6P5997 ferry**”.

Server HEAD `d1ff4a2` has guards for this case:

- `routePhotoToOwner()` (`telegram.service.ts` lines 3714–3753): a live car pending still gets the photo first; a stale pending is discarded (`discardPendingOdo`) and the open ferry photo is routed by `handleOpenFerryPhoto()` (lines 3755–3773).
- `handleOdoText()` (lines 4604–4622): an invalid/stale car pending is cleared and returns `false`, so the outer handler’s ferry text path (lines 934–945) handles the number.
- `ferry-telegram.service.ts` line 184 calls `discardDanglingCarPendingForDriver()` after a successful ferry start; defined at `telegram.service.ts` lines 6215–6225.
- `ferry.service.ts` `startForDriver()` lines 492–527 refuses to start a ferry trip while the driver still has a live car assignment.
- Regression tests in HEAD: `test/telegram-odo-auto-accept.test.ts` lines 419–483 (stale car pending yields to open ferry and is cleared); `test/ferry-telegram-flow.test.ts` lines 403–410 (dangling pending cleared on ferry start), lines 779–829 (open ferry photo not swallowed by car auto-odo).

So the production incident remains a real code bug for the old build, but it is **not an open defect in `d1ff4a2`**. A residual design rule remains: a **live** car pending still outranks an open ferry, and ferry start blocks live car assignments, so the two should not coexist.

### 3.3 RC-9 — 1 km below last return blocks a whole trip — FIXED (`3335868`)

Ferry trip `5374a279…` (2026-12-31) showed the worst impact:

1. Driver started ferry with 9F1213; sent `343,156` → rejected because last recorded return was `343,174`.
2. Sent `3,413,133` (typo) → rejected (more than 200 km).
3. Sent `343,173` → rejected because it was 1 km below `343,174`.
4. No capture accepted; trip stayed open; auto-release ran at 05:00 next day; admin completed manually next morning with no photos.

The guard stays in place (`ferry.service.ts` `attachStart()`; `lastReading()`); its driver wording was later replaced by the shared Settings template with Vehicle Number (section 3.1.11). The missing desk recovery is now fixed in `3335868`:

- **Admin alert:** a below-last-return refusal records the earlier reading details on the rejection audit row (`belowLastReturn`, `lastReturnKm`, `lastReturnRefId`, `lastReturnDate`, `lastReturnSource`) and raises an in-app admin notification with the trip link.
- **One-click override:** the Ferry Trips panel and the car odometer panel show **Approve this reading (override)** for a below-last-return refusal. The desk must give a short note (`POST /cars/ferry/:id/override-start`, `POST /cars/assignments/:id/odometer/override`). The refused reading and its kept photo are recorded, the refusal is resolved, `FERRY_START_OVERRIDE` (or the car override audit row) carries the note and old/new values, and the driver is told the reading was recorded. A second override on the same refusal is refused.
- **Live E2E:** `scripts/server/verify-rc9-below-return-e2e.js` (`2f5e609`) on testing `:8030`: below-return START refused (no wait promise in the driver message), `FERRY_START_REJECTED` audit has the last-return details, admin alert row written and names both readings, override records the reading + photo, resolves the refusal, audits the note, tells the driver; second override refused; no duplicate rejection audits; fixtures restored.

**Still open for RC-9:** (a) no distinct driver “waiting for Administration” state — the driver still gets the normal refusal text and can send a corrected number at any time, and the trip is not held open beyond the normal auto-release if the desk does nothing; (b) no consistency check that flags an earlier return higher than the next known start/end; (c) the desk can override the current reading but a one-click “correct the earlier trip return” link from the rejection card is not added (the existing correction path is still used).

### 3.4 RC-10 — Ferry upper-bound guard (fixed in HEAD)

`backend/src/cars/ferry.service.ts` at `d1ff4a2`:

- `attachStart()` lines 617–635: rejects a departure reading more than `MAX_TRIP_KM` (200) above the last recorded return.
- `attachEnd()` lines 692–703: rejects a return reading more than 200 km above the departure.
- Tests: `test/ferry-corrections.test.ts` lines 614–715 (200 km boundary accepted, 201 km refused, corrected readings guarded).
- Production accepted `1,500,056` on 2026-12-21 before this guard; by 2026-12-31 the newer code rejected `3,413,133` with “more than 200 km above”. The old local checkout `78da3fc` lacks these guards; server HEAD has them.

### 3.5 RC-2 / RC-3 — Photo error recovery (fixed in server HEAD)

At `d1ff4a2`:

- `odoRejectedText()` (`telegram.service.ts` lines 5642–5677) uses templates from `driver-templates.ts`; `rejectGeneric` (line 1069) now asks for a new number **and** a new odometer photo and says the old photo is not reused. It no longer says “ဓာတ်ပုံက သိမ်းထားပြီးပါပြီ”.
- `recordOdoReading()` catch (lines 5729–5740) audits the rejection, settles inbound rows as rejected, calls `discardPendingOdo()` (lines 6227–6265), and does **not** re-arm the refused photo.
- `handleOdoText()` (lines 4653–4658) checks `pendingPhotoRejected()` and drops the rejected pending photo; the next attempt needs a new unused inbound photo (`recentOdoPhoto()` lines 4571–4602).
- Tests updated at `test/telegram-odo-reject-templates.test.ts` lines 69, 134, 171. There is still no dedicated `rejectPhoto` template, but the generic text is no longer false for photo errors.

### 3.6 RC-4 — Document images (changed in HEAD)

`telegram.service.ts` lines 730–734 detects `u.message.document` and calls `handleOdoDocument()` (lines 3820–3840). When an odometer capture or open ferry waits for a photo, it marks the inbound row and replies with `odoDocumentAsPhoto` (`driver-templates.ts` line 1058): the driver is told to resend the dashboard picture as a normal Telegram Photo. It does **not** ingest document bytes. This is no longer a silent drop; accepting image documents directly remains an optional enhancement (Phase 6).

### 3.7 RC-11 — Missing-READY backfill action — RECORDED as external one-time correction (2027-01-02); no code added

Production audit has two `CAR_ODOMETER_START_BACKFILLED` rows on 2026-12-30T16:09:29Z by user `phoopyae` (records `f46d329c…` and `9e680653…`). Notes say the driver went NOTED → BACK_AT_OFFICE without READY on an old build; start 235,959 was inferred with `inferred: true`, no start photo, start timestamp left null. However, `git grep` on server HEAD `d1ff4a2` (backend/src and backend/test) finds **no** source or test for `CAR_ODOMETER_START_BACKFILLED`, and `git log --all -S'CAR_ODOMETER_START_BACKFILLED'` finds the string only in docs commits — never in application code. The action came from a script or manual correction outside this source tree.

**Decision (2027-01-02): record as an external one-time correction by `phoopyae` on 2026-12-30; do not add code now.** The current build (`a71de7d`) gates Back at Office behind Ready/start odometer, so the old-build path NOTED → BACK without READY no longer occurs. Revisit and add a formal desk backfill action + tests (`inferred: true`, no invented photo, start timestamp null unless known) only if this case appears again.

---

## 4. Implementation Plan

### Phase 0 — Align source and prove deployed behavior (done for this report)

1. Report line refs now use server HEAD `d1ff4a2` (parent `cdb24bd` = production build). Old local workspace `78da3fc` is stale.
2. Confirmed in server HEAD: `FERRY_END_PHOTO_LATE`, `CAR_ODOMETER_PENDING_CLEARED`, ferry 200 km upper guard, photo-error wording, pending clear, document instruction.
3. `CAR_ODOMETER_START_BACKFILLED` is present in production audit but absent from server HEAD source/tests — investigate before changing anything.

**Acceptance:** No open code change is based on an old-build line ref; report matches `d1ff4a2`.

### Phase 1 — Cross-flow routing and stale pending (RC-8) — implemented in HEAD; verify regressions

1. Keep the HEAD rule: live car pending belongs to the car; stale pending is discarded; open ferry receives the photo/number.
2. Keep `discardDanglingCarPendingForDriver()` on ferry start and `startForDriver()` blocking live car assignments.
3. Run the existing regression tests (`telegram-odo-auto-accept.test.ts` lines 419–483, `ferry-telegram-flow.test.ts` lines 403–410, 779–829) and add a production-shaped test with 6P5997 and `180,749` if not already covered.

**Acceptance:** Stale car pending + open ferry routes to ferry; no ferry-owned reading is written to a car assignment.

### Phase 2 — Fix photo size rule (RC-1) — P0 — DONE (`97cfe43`, message cleanup `d64a5b5`)

1. `backend/src/cars/odometer-capture.service.ts`: “both edges ≥ 400” is replaced with:
   - short edge ≥ 200 px;
   - total pixels ≥ 80,000 (408×248 = 101,184 passes; 962×271 = 260,702 passes; 96×96 = 9,216 fails);
   - `MIN_BYTES = 10 * 1024`, `MAX_BYTES = 5 MB`, real-image sniff and metadata strip are kept.
2. Error message now shows the actual size and the accepted rule.
3. `backend/test/odometer-evidence-guard.test.ts` updated:
   - 408×248 accepted;
   - 962×271 accepted;
   - 200×400 boundary accepted;
   - 199×500 refused (short edge);
   - 250×300 refused (total pixels);
   - 96×96 refused;
   - 10 KB minimum still enforced.

**Result:** Test **12 passed, 0 failed** in Docker on the server. Deployed to testing `:8030` (`97cfe43`) and then to production `:80` (`694576d`) on 2027-01-02, with backup, gates and rollback target `cdb24bd` (section 3.1.1).

**Acceptance:** Production-sized crops accepted; tiny test gradients still refused — met.

### Phase 3 — Photo error wording and bad-photo retries (RC-2, RC-3) — fixed in HEAD; `rejectPhoto` template: WATCH (deferred)

1. No change needed for the false “photo saved” wording or pending re-arm; both are fixed at `d1ff4a2` (lines in 3.5).
2. **WATCH — will do only if real driver cases appear (recorded 2027-01-02).** Optional: add a dedicated `rejectPhoto` template if product wants photo errors to say only “send a new photo” instead of the generic new-number + new-photo text. Current generic wording is accurate, so no change is scheduled; revisit if drivers report confusion in real use.
3. Run `test/telegram-odo-reject-templates.test.ts` (lines 69, 134, 171) and `test/car-odometer-pending-photo.test.ts` to keep this behavior pinned.

**Acceptance:** Driver sees “send new number and new photo”; refused photo cannot be reused; number errors still work.

### Phase 4 — Recover from “last recorded return is higher than the dash” (RC-9) — P1 (done in `3335868`; sub-items 3–4 open)

1. **Done (`3335868`).** When a car or ferry START is rejected because the reading is below the last recorded return, Administration is alerted immediately (in-app notification with the trip link; audit row carries `belowLastReturn` and the last-return details).
2. **Partly done (`3335868`).** One-click desk action from the rejection card: **Approve this reading (override)** with a mandatory note and override audit row (`FERRY_START_OVERRIDE` / car odometer override). Correcting the earlier return still uses the existing correction path; no direct link from the rejection card.
3. **Open.** No distinct driver status “waiting for Administration to correct the earlier reading”; the driver gets the normal refusal text and the trip still auto-releases at 05:00 if the desk does nothing.
4. **Open.** No consistency check that flags previous-trip returns higher than the next known start/end in Fleet / Car Trip Details.
5. **Done (`2f5e609`).** Live E2E: ferry START below last return → refusal + `FERRY_START_REJECTED` with last-return details + admin alert; desk override records the reading, resolves the refusal, audits the note, tells the driver; second override refused; fixtures restored. Covered on testing `:8030`.

**Acceptance:** Reproducing the 2026-12-31 9F1213 case gives the desk a direct action; the trip can complete the same day.

### Phase 5 — Ferry guard parity and missing-READY backfill (RC-10, RC-11) — verify

1. RC-10 is fixed in HEAD (`ferry.service.ts` lines 617–635, 692–703; tests `ferry-corrections.test.ts` lines 614–715). Keep those tests passing.
2. RC-11: **recorded as an external one-time correction (2027-01-02) — no code added.** Production audit action `CAR_ODOMETER_START_BACKFILLED` (user `phoopyae`, 2026-12-30, 2 rows) has no source/test in repo history (docs commits only). Revisit and add a formal desk backfill action + tests only if the case appears again (section 3.7).

**Acceptance:** Ferry upper-bound tests pass; the backfill action is either in HEAD with tests or formally documented as an external operation.

### Phase 6 — Image documents (RC-4) — P2; WATCH — will do only if real driver cases appear (recorded 2027-01-02)

**Decision (2027-01-02): WATCH — defer until real driver cases appear.** Drivers normally use the Telegram camera, which sends a normal Telegram Photo (JPEG). The current clear `odoDocumentAsPhoto` reply (“resend as a Photo”) is enough for now; the PNG/other formats seen in testing come from test fixtures, not normal driver use. Keep watching production audit/log for real document uploads (including HEIC as a document); implement direct document ingestion only if such cases appear.

1. HEAD already replies with `odoDocumentAsPhoto` instead of dropping the document (`telegram.service.ts` lines 730–734, 3820–3840; template line 1058; tests `ferry-telegram-flow.test.ts` lines 967–1015).
2. If product wants direct ingestion: handle `u.message.document` when its MIME type / extension is `image/jpeg`, `image/png` or `image/webp`; send it through the same odometer handler.
3. For HEIC or other unsupported formats, keep the clear instruction to resend as a normal Telegram photo or convert to JPEG/PNG.
4. Test that an image document reaches `handleOdoPhoto`; non-image documents are ignored.

**Acceptance:** Either keep the clear resend instruction (current HEAD) or accept image documents directly by product decision.

### Phase 7 — Verification and rollout (0.5 day) — aligned to current production build `a71de7d` (2027-01-02)

1. **Focused tests — done for all shipped fixes.** Run again after any future change:
   - `cd backend && node -r ts-node/register/transpile-only test/odometer-evidence-guard.test.ts` (12/12)
   - `... test/telegram-odo-reject-templates.test.ts` (11/11)
   - `... test/car-odometer-pending-photo.test.ts` (10/10)
   - `... test/telegram-odometer-pending.test.ts` (7/7)
   - `... test/ferry-history.test.ts` (pass)
   - `... test/ferry-corrections.test.ts` (pass)
   - `... test/telegram-odo-auto-accept.test.ts` (17/17)
   - `... test/ferry-telegram-flow.test.ts` (50/50)
   - `... test/driver-leg-card-clean-flow.test.ts` (36/36); `test/telegram-driver-messages-templates.test.ts` (30 passed)
2. **Testing `:8030` verification — done for the shipped fixes; production is now at `a71de7d`.**
   - normal photo + number on Car READY/BACK — unit + focused E2E on testing `:8030` (`TG_DRY_RUN=1`, sections 3.1.16–3.1.26);
   - 962×271 and 408×248 crops accepted — done via real HTTP upload E2E on testing `:8030` (section 3.1.2); 96×96 refused; real Telegram driver test for these crops still open;
   - photo too small → driver told to send a new photo; number-only retry does not loop — covered by unit tests (`telegram-odo-reject-templates` 11/11, `odometer-evidence-guard` 12/12);
   - stale car pending + ferry photo/number → ferry receives it — covered by `telegram-odo-auto-accept` 17/17 and `ferry-telegram-flow` 50/50;
   - ferry START 1 km below last return → desk alert and same-day recovery — done via `scripts/server/verify-rc9-below-return-e2e.js` on testing `:8030` (section 3.3);
   - photo sent as file/document → clear send-as-Photo reply — covered by `ferry-telegram-flow` tests;
   - Car photo+caption before Noted/Ready/Depart/Back, reused photo/number cleanup, and prompt buttons (Noted / Depart / Back at Office) — unit `driver-leg-card-clean-flow` 36/36 and focused E2E `verify-car-reject-below-e2e.js` 40/40 on testing `:8030` (sections 3.1.21–3.1.25);
   - Ferry return-done wording with bold Start/End and kilo numbers — `ferry-telegram-flow` 50/50 and `telegram-driver-messages-templates` 30 passed; real production bot check confirmed 4 bold entities (section 3.1.27).
3. **Audit rows — checked in the E2E suites:** `CAR_ODOMETER_REJECTED` reason/photoName, `CAR_ODOMETER_RECORDED`, `FERRY_START_REJECTED`, `FERRY_END_REJECTED`, `FERRY_END_PHOTO_LATE`, `FERRY_START_OVERRIDE`; fixtures restored after each run.
4. **Production rollout — done through `a71de7d` on 2027-01-02.** Production deploys: `694576d` (photo size rule, section 3.1.1), `dda85e0` (RC-14/RC-15, section 3.1.5), `6a0e7ed` (RC-16/RC-17, section 3.1.8), `6211e84` (RC-18, section 3.1.10), `d11ab82` (shared below-return message, section 3.1.13), `fee8ed5` (Ferry cleanup, section 3.1.15), `56d411a` (Car reject-below-photo, section 3.1.17), `8591dfd` (Car confirm-below-photo + End retry, section 3.1.20), `e25614d` (photo-before-Back prompt + reused-photo cleanup, section 3.1.23), `3f999c2` (prompt buttons + cleanup, section 3.1.26), `a71de7d` (Ferry return-done wording + bold, section 3.1.27).
   - **Still open:** 48-hour production audit-log watch; real Telegram driver test for the 962×271 / 408×248 crops; real Telegram tap check for the Car Noted/Depart/Back prompt buttons; production data was not changed by these deploys.

---

## 5. Files to Change / Current State at Production Build `a71de7d`

| File | Current state at production `a71de7d` | Remaining change |
|---|---|---|
| `backend/src/cars/odometer-capture.service.ts` | **Fixed in `97cfe43`** (message constant cleanup `d64a5b5`): short edge ≥ 200 px, total pixels ≥ 80,000, clearer message; deployed to production since `694576d` and present in `a71de7d` | None for RC-1 |
| `backend/src/telegram/telegram.service.ts` | Routing/stale-pending fixes, new wording, pending clear, document reply; Car Start/End refusal cards below the rejected input (`f84cba8`, cleanup `56d411a`); photo-before-Back prompt + reused-photo cleanup (`a711f98`, `c44dfa0`); prompt buttons with `TRANSIENT` cleanup — Back (`8f879df`), Noted and Depart (`012159f`); all deployed to production and in `a71de7d` | None required for RC-2/3/4/8; watermark deferred (section 3.1.12) |
| `backend/src/settings/driver-templates.ts` | `rejectGeneric` asks for new number + new photo; `rejectBelowLastReturn` shared Car + Ferry wording with `{vehicleNo}` / `{last}` (`c073373`; old saved default upgrades); `odoDocumentAsPhoto`; RC-17 ferry return/same-photo templates; RC-18 fix (`6211e84`); Ferry return-done wording with `<b>Start</b>` / `<b>End</b>` and bold kilo numbers (`a71de7d`, old saved default upgrades); all in production `a71de7d` | Optional `rejectPhoto` template; watermark deferred (section 3.1.12) |
| `backend/src/cars/ferry.service.ts` | 200 km START/END guards; `FERRY_END_PHOTO_LATE`; below-last-return guard, `belowLastReturn` audit shape, admin alert, `overrideStart` (`FERRY_START_OVERRIDE`); RC-18 fix (`6211e84`); all in production `a71de7d` | RC-9 desk-recovery hook done (`3335868`); RC-9 sub-items 3–4 still open (section 3.3) |
| `backend/src/cars/ferry-telegram.service.ts` | Calls `discardDanglingCarPendingForDriver`; `sayBelowLastReturn()` uses shared `rejectBelowLastReturn` with Vehicle Number (`c073373`); ferry chat cleanup tracking + `cleanupFerryChat()` (`5065f10`/`77c0fef`); return-done message no longer appends the new-trip hint and uses bold Start/End wording (`a71de7d`); all in production `a71de7d` | None for shipped fixes; watermark deferred (section 3.1.12) |
| `backend/src/cars/cars.service.ts` | `CAR_ODOMETER_PENDING_CLEARED`; correction paths; RC-9 car below-return alert + `POST /cars/assignments/:id/odometer/override` (`3335868`) | None for RC-9; confirm backfill action (RC-11) |
| `frontend/src/components/FerryTripsPanel.tsx`, `CarPanel.tsx` | RC-17 clearer rejection line; RC-9 “Approve this reading (override)” dialog; RC-18 fix (`6211e84`): resolved END line checks `endOdoPhoto` before saying “no return photo on file”; all in production `a71de7d` | None known |
| `backend/test/odometer-evidence-guard.test.ts` | **Updated in `97cfe43`**: new size assertions, 962×271 / 408×248 / 200×400 accepted, 199×500 / 250×300 / 96×96 refused; 12/12 pass | None for RC-1 |
| `backend/test/telegram-odo-reject-templates.test.ts` | Lines 69, 134, 171 already expect new-photo wording and assert no “photo saved” | Optional photo-error-specific template test |
| `backend/test/car-odometer-pending-photo.test.ts`, `telegram-odometer-pending.test.ts` | Existing pending/rejection tests | Add any new desk-recovery tests |
| `backend/test/ferry-corrections.test.ts` | 200 km START/END boundary tests lines 614–715 | Keep passing |
| `backend/test/telegram-odo-auto-accept.test.ts`, `ferry-telegram-flow.test.ts` | `telegram-odo-auto-accept` 17/17 (incl. open-window prompts); `ferry-telegram-flow` 50/50 (incl. W2 cross-flow, document reply, Ferry return-done cause + bold text); `driver-leg-card-clean-flow` 36/36 (prompt buttons + cleanup); `telegram-driver-messages-templates` 30 passed | Add production-shaped 6P5997/180,749 regression if missing |
| Backfill action source (`CAR_ODOMETER_START_BACKFILLED`) | Not found in HEAD src/test (string appears only in docs commits) | Recorded as external one-time correction by `phoopyae` on 2026-12-30; no code added — revisit if cases recur (section 3.7) |
| Photo watermark (section 3.1.12) | Not implemented | **Deferred by product** — later work, not scheduled; choices to settle when picked up (Yangon receive time vs metadata time, bitmap font vs sharp, time format) |
| `scripts/server/verify-odo-photo-size-e2e.sh` | **Added 2027-01-02**: real HTTP upload E2E for the photo size rule on testing `:8030`; creates and restores its own fixture | Keep for regression runs |
| `scripts/server/verify-ferry-odo-size-e2e.js` | **Added 2027-01-02**: Telegram bot flow E2E (ferry `/ferry` handlers) for the photo size rule on testing `:8030`; restores all fixtures | Keep for regression runs |
| `scripts/server/verify-old-photo-guard-e2e.js` | **Added 2027-01-02 (RC-16), extended for RC-17 and RC-18**: live E2E for the old refused photo guard, ferry start wording, return-leg wording and resolved panel history on testing `:8030` (19 checks); default-text check updated for `a71de7d`; restores all fixtures | Keep for regression runs |
| `scripts/server/verify-rc9-below-return-e2e.js` | **Added 2027-01-02 (`2f5e609`)**: live E2E for RC-9 below-last-return refusal, admin alert, one-click override on testing `:8030`; restores all fixtures; `sendRawReturningId` stub added in `1bdf777` | Keep for regression runs |
| `scripts/server/verify-ferry-cleanup-e2e.js` | **Added 2027-01-02 (`1bdf777`)**: live E2E for Ferry START/END chat cleanup on testing `:8030` (22 checks); restores all fixtures | Keep for regression runs |
| `scripts/server/verify-ferry-cleanup-prod-telegram.js` | **Added 2027-01-02**: real Telegram Bot API verification of Ferry chat cleanup on production (chat `1501493695`, 18 checks); leaves the final END success bubble as evidence and restores all DB/file fixtures | Keep for production checks; run only intentionally |
| `scripts/server/verify-car-reject-below-e2e.js` | **Added 2027-01-02 (`5d33e54`)**: focused E2E for Car Start/End refusal messages below the rejected photo/number; extended for Before Depart/Before Back prompts, prompt buttons and prompt cleanup; supports `TG_DRY_RUN=1` stub or real Bot API; **40/40** on testing `:8030` at production build `a71de7d` (sections 3.1.16–3.1.25); restores all fixtures | Keep for regression runs |

---

## 6. Limitations of This Audit

- Audit logs were read from production (`cdb24bd`) and testing (`7c6ebf8`). No database rows or Telegram message bodies were read directly; state was read through the API.
- Line refs and decisions were checked against server repo HEAD `d1ff4a2` (copied from `/opt/admin/backend/src` and `/opt/admin/backend/test`). The old local workspace `78da3fc` is stale and was not used for line refs.
- The earlier Bun test runs (photo 962×271/408×248, old wording, old routing pins) were on local `78da3fc`. Server host has no `node` in PATH, so `odometer-evidence-guard.test.ts` was run inside the Docker image on the server after the fix: 12/12 pass.
- Three rejected ferry photos from `5374a279` (343,156 / 3,413,133 / 343,173) were downloaded and visually read; they confirm the readings above. The 962×271 car photo was not downloaded because its request record returns an empty response through the API; the size rule was reproduced with a synthetic image of the same dimensions on the old checkout and was present at `d1ff4a2`; it is now fixed in `97cfe43` and the rule test passes 12/12.
- `CAR_ODOMETER_START_BACKFILLED` appears in production audit (2026-12-30, user `phoopyae`) but has no source/test match in server HEAD or repo history (docs commits only); recorded as an external one-time correction, no code added (section 3.7).
- No production or testing data was changed by this audit. The production deploys changed the running containers to `694576d`, then `dda85e0`, and then `6a0e7ed` (DB and uploads backups taken first each time). No live E2E upload was run on production for the RC-14/RC-15 fix; production data was not changed by that deploy. The production photo size guard smoke test ran inside `ams-backend-1` with `/tmp` files only. On testing `:8030`, the guard was checked end to end with real HTTP multipart uploads (section 3.1.2) and with the real Telegram ferry bot flow (section 3.1.3), then re-checked after the RC-14/RC-15 fix (section 3.1.4), the RC-16 fix (section 3.1.6) and the RC-17 fix (section 3.1.7); all fixtures, photos and audit rows were removed afterward (baseline counts restored). The RC-16 and RC-17 changes were verified on testing `:8030` before the production deploy (section 3.1.8); the production `:80` containers were then updated to `6a0e7ed` on 2027-01-02 with backups, gates and rollback target `dda85e0`. No live E2E was run on production. The Ferry Trips panel rejection line and the Settings fields (RC-17) were viewed in the browser on testing `:8030` and then, read-only, on production `:80` (2027-01-02, section 3.1.9; no data changed). On production, the Settings fields showed the new RC-17 values except the old saved `rejectSamePhotoFerry` wording, and the panel on trip `807c398d…` wrongly read “rejected — kilo 149,830 km not recorded” although the kilo was recorded on the number. Both are fixed in `6211e84` (RC-18) and verified on testing `:8030`; production `:80` was then updated to `6211e84` on 2027-01-02 (section 3.1.10) so both are now deployed; the corrected production panel line and Settings text were not re-viewed in the browser after this deploy.
