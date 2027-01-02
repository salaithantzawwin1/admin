# Announcements — Read Stats Redesign and Optional Acknowledgement for Normal Notices

Date: 2027-01-01 (UTC)
Environment implemented and verified: **Testing `:8030`** (`http://192.168.100.117:8030`), then **Production `:80`** (`http://192.168.100.117/`) on 2027-01-01.
Production `:80`: **deployed from commit `cdb24bd`** (follow-up included; see Section 5.6); no schema, DB or config change.
Status: All code committed and pushed to `origin main` through `cdb24bd` (includes the follow-up: ack-off guard, percent clamp, modal focus, tests, plan record). Testing `:8030` runs image stamp `7c6ebf8` built from the same source tree before commit (Section 5.5); Production `:80` runs `cdb24bd` (Section 5.6), rollback target `1eb341b`. All Section 4 recommendations are handled (Section 3.8).

## 1. Request / Scope

1. Redesign the Announcement **Read stats** modal to match the supplied mock (`deepseek_html_20270101_a8e764.html.txt`).
2. Allow **Normal** announcements to optionally require acknowledgement (the employee-facing Acknowledged button):
   - Normal can be created/edited with acknowledgement **ON** or **OFF**.
   - Important / Urgent / Emergency continue to always require acknowledgement (server-enforced).
3. Implement and verify on Testing `:8030`.
4. Record changes, verification, Announcement review recommendations, deploy record, and change record in this Plan file under `/opt/admin/docs`.

## 2. Implementation Record (Change Record)

### 2.1 Backend — optional `requiresAck` for Normal

| File | Change |
|---|---|
| `backend/src/announcements/announcements.controller.ts` | Added `IsBoolean` import. Added optional `@IsOptional() @IsBoolean() requiresAck?: boolean` to `CreateAnnouncementDto` and `UpdateAnnouncementDto`, so the validation whitelist accepts it. |
| `backend/src/announcements/announcements.service.ts` | `create()`: accepts `requiresAck?: boolean`; stores `requiresAck: priority === 'NORMAL' ? data.requiresAck === true : true`. `ANNOUNCEMENT_CREATED` audit `newValue` now records `requiresAck`. `update()`: accepts `requiresAck?: boolean`; computes `nextPriority` and `nextRequiresAck` (non-Normal forced `true`; Normal uses explicit boolean, otherwise keeps stored value unless priority changed from a higher priority, in which case it defaults to `false`). `ANNOUNCEMENT_UPDATED` audit records `requiresAck` in both `oldValue` and `newValue`. |

Rules preserved:
- `IMPORTANT`, `URGENT`, `EMERGENCY` always ignore a client-supplied `false` and store `requiresAck = true`.
- Backend ack endpoint (`POST /announcements/:id/ack`) still rejects notices with `requiresAck = false`.
- Existing employee-read/ack logic and Telegram ack-button wiring already keyed off `requiresAck`, so no change was needed there.

### 2.2 Frontend — admin form for Normal acknowledgement

File: `frontend/src/pages/Announcements.tsx`

- Added `requiresAck` to the admin form state (`false` by default on create; copied from the notice on edit).
- Added a checkbox in the Content tab, shown only when priority is **Normal**:
  - Label: `Require acknowledgement (show Acknowledged button)`
  - Checked → create/edit sends `requiresAck: true`; unchecked → sends `false`.
- For `IMPORTANT`/`URGENT`/`EMERGENCY`, the checkbox is replaced by the note: `Important, Urgent and Emergency announcements always show the Acknowledged button.`
- Priority change handler keeps the invariant: selecting a non-Normal priority forces `requiresAck` on; switching back to Normal defaults it off (the admin can tick it again).
- Submit payload now includes `requiresAck: form.priority === 'NORMAL' ? form.requiresAck : true` for both create and edit.
- Publish confirmation text now shows `Subscribers must acknowledge this notice.` for a Normal notice with acknowledgement enabled, instead of `(Normal)`.

### 2.3 Frontend — Read stats modal redesign

File: `frontend/src/pages/Announcements.tsx`

Replaced the old generic `<Modal>` read-stats layout with a dedicated `ReadStatsModal` component wired to real `/announcements/:id/read-stats` data:

- Fixed modal shell: `max-width: 580px`, `width: min(580px, calc(100vw - 24px))`, `height: 640px` (capped to viewport height on short screens), `border-radius: 16px`, soft shadow, centered on a dark translucent backdrop.
- Header: `Read stats — <CODE>` (or `Read stats` when no code yet) and close `×` button (Escape and backdrop click also close).
- 4 equal summary cards: **Target**, **Read**, **Unread**, **Acked** — large bold values, uppercase labels.
- Tabs: **By People (N)** and **By Department (N)** with ARIA `tablist`/`tab`/`tabpanel`, arrow/Home/End keyboard switching, and focus-visible outlines.
- Inner scrollable body (`flex: 1; min-height: 0; overflow-y: auto`); tab switch resets inner `scrollTop` to `0` and fades the pane in with a 0.16s opacity transition. Modal height stays fixed across tabs.
- **By People**:
  - Filter pills `All (N)` / `Unread (N)` / `Read (N)` with white active pill and subtle shadow.
  - Search input `Search name/dept...`; live filtering on name/department.
  - `Copy list` copies visible rows as `Name — Department` lines (HTTP-safe `execCommand` fallback for the LAN), changes to `Copied!` for 1.6s, disabled when there are no visible rows.
  - Table columns: `Name | Department | Read Status`; unread = gray `Not read` pill; read = green pill with Yangon timestamp including seconds (e.g. `1 Jan 2027, 16:57:48`).
  - Empty state: `No people match your search.` when search is active, otherwise `No people in this filter.`
  - When `requiresAck` is true, a small secondary line under the status badge shows `Acked <timestamp>` or `Not acked` (preserves per-person acknowledgement visibility from the old modal within the 3-column mock layout).
- **By Department**:
  - Same `All` / `Unread` / `Read` filter pills; Unread = `read === 0`, Read = `read >= 1`.
  - Flat list rows (no cards, no row radius), 3-column grid: bold department name | `x/y read` muted/right | 6px square progress bar + percentage.
  - Progress bar square edges (`border-radius: 0`), light gray track; colors: 0 read = blue, 1–49% = orange, ≥50% = green.
  - Row hover background and bottom border separators; empty state when a filter has no rows.
- Removed old `peopleFilter` state and `visiblePeople` helper from `AdminAnnouncements`; modal now owns its own tab/filter/search/copy state.

File: `frontend/src/index.css`

- Added `.read-stats-modal` and related classes with CSS variables (`--rs-radius`, `--rs-blue`, `--rs-orange`, `--rs-green`, `--rs-line`, `--rs-muted`), system font stack with Myanmar fallbacks, fixed height/width, shadow, fade animation, and focus-visible outline.
- Added narrow-screen rules below `520px`: modal height `90vh`, stats grid 2 columns, search width 100%/narrower, department rows collapse to 2 columns with progress bar spanning the full row.

### 2.4 Intentional mock deviations / details

- Data is real API data (`stats.people`, `stats.departments`, summary counts), not the mock's sample numbers.
- The mock's `Acked` summary card is always shown; per-person `Acked`/`Not acked` text appears only when `stats.requiresAck` is true.
- **Follow-up (`0b05b68`):** By People filters add a conditional `Not acked (N)` pill after `Read` when `stats.requiresAck` is true; it shows people with a read row and no `ackAt`. Non-ack notices keep the mock's 3 pills (`All` / `Unread` / `Read`), and `Copy list` follows the active filter. Modal size stays `580 × 640`.
- Department counts are computed from the returned department rows, so `Unread`/`Read` pill counts are exact for the actual data (e.g. Testing fixture showed `All (5) / Unread (2) / Read (3)`).
- Timestamps use `Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Yangon', ...seconds })`, matching the mock format `30 Dec 2026, 17:35:28`.

## 3. Verification Record (Testing `:8030`)

### 3.1 Build / deploy gates

- Command: `cd /opt/admin && NO_PULL=1 bash scripts/server/deploy-testing.sh > /tmp/ann-readstats-deploy.log 2>&1`
- Result: `EXIT=0`, completed; backend/frontend images rebuilt.
- Build provenance: checkout `ff58c25`; backend image `ff58c25`; frontend image `ff58c25`.
- Odo-status parity gate: `PASS — odoStatus active-leg SQL parity + leg history lists`.
- SSE auth gate: `PASS — /events streams frames to an Authorization header`.
- Ferry live E2E gate: `36 passed, 0 failed`.
- Health after deploy: `status: ok`, `db: up`, uploads `ok` (mounted/writable), env `testing`, backend build `ff58c25`, startedAt `2027-01-01T12:24:59.962Z`.
- `GET http://127.0.0.1:8030/api/build`: `{"backend":"ff58c25","env":"testing","version":"0.1.0",...}`.

Note: the deploy script stamps image build args with `git HEAD` (`ff58c25`) while the four source files were modified in the working tree (`NO_PULL=1`). The new code is what Testing is serving, but the visible build hash still reads `ff58c25` because no commit was made. Commit + redeploy is recommended once reviewed.

### 3.2 Backend API behaviour (temporary draft notices, deleted after test)

| Check | Result |
|---|---|
| Create NORMAL `requiresAck: true` | `requiresAck = true` |
| Create NORMAL `requiresAck: false` | `requiresAck = false` |
| Create NORMAL without flag | `requiresAck = false` |
| Create IMPORTANT `requiresAck: false` | forced `requiresAck = true` |
| PATCH NORMAL `requiresAck: false` | `false` |
| PATCH NORMAL `requiresAck: true` | `true` |
| PATCH IMPORTANT `requiresAck: false` | forced `true` |
| PATCH IMPORTANT → NORMAL `requiresAck: false` | `false` |
| PATCH NORMAL `requiresAck: true` | `true` |

### 3.3 Temporary UI fixture (published via SQL, then cleaned)

Fixture: `TEMP UI Read stats verification`, id `e9932022-7834-43d1-8632-396c1b90161a`, code `ANN-202701-9999`, status `PUBLISHED`, priority `NORMAL`, `requiresAck = true`, target `ALL`.

- `GET /announcements/:id/read-stats` returned: `target 9`, `read 3`, `unread 6`, `acked 1`, `requiresAck true`, 9 people, departments:
  - No department `1/3` (33% orange)
  - IT Department `0/2` (0% blue)
  - ChanYin `1/2` (50% green)
  - Administration Department `1/1` (100% green)
  - Finance `0/1` (0% blue)
- `GET /announcements/mine` returned the fixture with `requiresAck true`, `read true`, `acked` timestamp.
- `POST /announcements/:id/ack` on this Normal notice returned `201 {"success":true}`.
- Employee UI with `employee1` session: fixture showed `acknowledgement needed` and `Acknowledge…`; opening showed `ANN-202701-9999 — TEMP UI Read stats verification` with `I acknowledge this notice`; clicking acknowledged it (card then showed Acked state, Acknowledge button removed). Admin session was restored after the test.

### 3.4 Read stats modal checks (browser at Testing `:8030`)

- Modal geometry at 1366px viewport: `580 × 640`, `border-radius: 16px`, centered; 4 summary cards with equal 127.5px grid columns; header `Read stats — ANN-202701-9999`.
- Tabs: `By People (9)` / `By Department (5)`; modal height remained `640` after switching.
- By People filters: Unread → 6 rows; Read → 3 rows; All → 9 rows.
- Search: `chan` → 2 rows (`Finance2`, `Finance3`); `zzzz` → `No people match your search.`
- Copy list: clicking produced `Copied!` and copied via `execCommand` fallback (clipboard API is unavailable over LAN HTTP).
- By Department: scroll reset from `164` to `0` on tab switch; rows rendered flat (`border-radius: 0`), 3 columns (`317px 41px 150px`), bar height `6px`, bar radius `0px`; fills and colors verified:
  - 1/3 → 33%, orange `rgb(245, 158, 11)`
  - 0/2 → 0%, blue `rgb(37, 99, 235)`
  - 1/2 → 50%, green `rgb(5, 150, 105)`
  - 1/1 → 100%, green `rgb(5, 150, 105)`
  - 0/1 → 0%, blue `rgb(37, 99, 235)`
- Department filters: Unread → IT Department, Finance; Read → No department, ChanYin, Administration Department; All → 5 rows.
- Keyboard: ArrowLeft on the Department tab switched selection back to People; Escape closed the modal.
- Responsive at 500 × 800 viewport: modal `476 × 720` (width `calc(100vw - 24px)`, height `90vh`), stats grid 2 columns (`213px 213px`), department row 2 columns (`375px 41px`) with progress column `1 / -1` (full row), search-width narrow rule active.
- Form checks:
  - Edit existing Normal with `requiresAck = true`: checkbox present, checked.
  - Change priority to IMPORTANT: checkbox hidden, note `Important, Urgent and Emergency announcements always show the Acknowledged button.` shown.
  - Change priority back to NORMAL: checkbox returns, unchecked (fresh opt-in).
  - New announcement: checkbox present, unchecked by default.

### 3.5 Cleanup / state after verification

- Temporary draft notices created for API matrix: deleted via API; their audit rows removed.
- Temporary fixture `e9932022-7834-43d1-8632-396c1b90161a`: reads (4), targets (1), chat sends (0), audit rows (16), and announcement row deleted.
- Testing DB after cleanup:
  - Announcements: **1** — original baseline `Photo PDF demo - Testing only` (id `01f3ee23-ffd0-4b05-a6b4-dadadf76a268`, `DRAFT`, `NORMAL`, `requiresAck false`).
  - Fixture reads: 0; fixture targets: 0.
- Temporary scripts/files removed from server and containers (`/tmp/verify-ann-readstats.js`, `/tmp/verify-fixture.js`, SQL files).
- Browser tab returned to `/announcements` on Testing with the sysadmin session restored.
- Production `:80` was not deployed, modified, or queried for writes.

### 3.6 Follow-up verification (2027-01-01, later)

- **Duplicate ack fix (`44f98c8`, test suite registered in `06c8ae4`):**
  - `backend/test/announcement-duplicate-ack.test.ts`: Normal ON → `true`, Normal OFF → `false`, Important → forced `true`; `3 passed, 0 failed`.
  - Testing API (`06c8ae4`): duplicated Normal ON/OFF and Important matched the source flag; 6 temporary announcements removed, DB count restored.
- **Not acked filter pill (`0b05b68`):**
  - `requiresAck = true` fixture (`ANN-202701-9998`): pills `All (9)`, `Unread (6)`, `Read (3)`, `Not acked (2)`; modal `580 × 640`; clicking `Not acked` showed only the 2 read-not-acked people.
  - `requiresAck = false` fixture (`ANN-202701-9997`): only `All (9)`, `Unread (9)`, `Read (0)` — no `Not acked` pill.
  - Both temp fixtures and their reads/targets/audit rows deleted; Testing DB back to 2 announcements.
- **Ack-enabled re-notify (`823829b`):**
  - `backend/test/announcement-escalation.test.ts`: 6 new tests (unacked-only, all-acked no-op, DRAFT no-op, ack OFF no-op, title edit no-op, priority raise + ack ON sends one card); suite `23 passed, 0 failed`.
  - Testing live API check (`06c8ae4` + working tree): published Normal notice `requiresAck false → true` → notification created for unacked sysadmin only (acked admin1 skipped); Telegram card audience 1, recipients 0 (unbound test users, no real sends), `ackButton: true`; audit `ANNOUNCEMENT_RENOTIFIED` with `oldValue.requiresAck=false`, `newValue={requiresAck:true, reason:'ack-enabled', renotified:1, alreadyAcked:1}`. Repeat PATCH with title edit did not notify again.
  - Temp announcement, notifications, deliveries, reads, targets and audit rows deleted; Testing DB back to 2 announcements.
- **Deployments:**
  - Testing `:8030`: `06c8ae4` image rebuilt with the later source (`startedAt 2027-01-01T14:50:41.566Z`), gates `run-all 172 / 172`, `EXIT=0`. It was not rebuilt after `0b05b68` / `823829b` were committed.
  - Production `:80`: `823829b` (see Section 5.2), health ok, gates `run-all 172 / 172`, Production announcements still 5 rows.

### 3.7 Follow-up verification — wording alignment and Read stats polish (`41fe0f2`, 2027-01-01)

- **Wording and comment alignment:**
  - Form checkbox label `Require acknowledgement (show Acknowledge button)`; help text names employee actions `Acknowledge…` and confirm `I acknowledge this notice`; Important/Urgent/Emergency note uses `Acknowledge button`.
  - Backend comments (`announcements.service.ts`, `announcements.module.ts`) and test comment (`announcement-duplicate-ack.test.ts`) now say `Acknowledge button` and `requiresAck notices — Normal opted in, or IMPORTANT/URGENT/EMERGENCY` instead of `Acknowledged button` / `IMPORTANT+`.
  - `grep` confirmed no remaining `Acknowledged button` in `backend/src`, `backend/test`, `frontend/src`.
- **Read stats polish (included in `41fe0f2`):**
  - Department rows show muted `· n acked` suffix when `stats.requiresAck`.
  - Refresh button in Read stats header reloads counts while keeping old numbers/filters; disabled and spinning while fetching.
  - People filter pills (`All (N)`, `Unread (N)`, `Read (N)`, conditional `Not acked (N)`), search box and `Copy list` button stay on one row at modal width: measured modal `580 × 640`, row height `36`, pills group / search / copy all top `261` bottom `293` center `277`, pills single row, row `flex-wrap: nowrap`, `scrollWidth − clientWidth = 0`, search width `153`. At `≤ 519.98px` viewport the existing responsive wrap remains.
- **Checks:** backend build `EXIT=0`; `announcement-duplicate-ack.test.ts` `3 passed, 0 failed`; `announcement-escalation.test.ts` `23 passed, 0 failed`; frontend build and `npx tsc --noEmit` `EXIT=0`.
- **Browser verification on Testing `:8030` (`41fe0f2`):**
  - New announcement form showed new checkbox label/help; selecting priority Important hid the checkbox and showed `Important, Urgent and Emergency announcements always show the Acknowledge button.`; old wording absent.
  - Employee view (fin2, `ANN-202701-0001`) showed `acknowledgement needed`, `Acknowledge…` and modal `I acknowledge this notice`; the read row created by opening the detail modal was deleted and the sysadmin session restored.
  - Read stats one-row fixture (`ANN-202701-9993`, requiresAck true, 3 reads) showed `All (9)`, `Unread (6)`, `Read (3)`, `Not acked (2)` on one row with search and `Copy list`; fixture rows and audit entry deleted; Testing DB back to 2 announcements.

### 3.8 Follow-up verification — remaining low items and ack-off guard (committed as `cdb24bd`, Testing `:8030` image `7c6ebf8`, 2027-01-02)

- **Small nonzero department reads no longer show 0%:** `pct` now uses `Math.min(100, Math.max(1, Math.round((d.read / d.target) * 100)))` when `d.read > 0`, so both the label and bar get at least 1%.
  - Browser check with a fetch-stubbed read-stats response (no DB writes): `Big Department 1/300 read · 0 acked 1%`; bar inline style `width: 1%` (`1.05px` inside a `106px` track). Fallback fetch restored afterwards.
- **Read stats modal focus no longer flashes the blue ring on close `×`:** `useFocusTrap` accepts an optional `initialFocusRef`, and `ReadStatsModal` focuses its `h2#rs-title` heading (`tabIndex={-1}`, `outline-none`). The Tab trap now handles a non-focusable initial target (`idx === -1`): Tab moves to the first focusable control, Shift+Tab to the last.
  - Browser check: after opening Read stats, `document.activeElement` was `H2#rs-title` (`Read stats — ANN-202701-0001`), outline color `rgba(0, 0, 0, 0)`, box-shadow `none`. Synthetic Tab moved focus to `Refresh read stats` inside the modal; Shift+Tab from the heading moved focus to `Copy list` inside the modal.
- **Turning acknowledgement OFF with existing acknowledgements is guarded:** `AnnouncementsService.update()` refuses `requiresAck true → false` (or a priority downgrade that turns it off) with HTTP 409 `This notice already has acknowledgements — keep the Acknowledge button on` when any `announcementRead.ackAt` rows exist; no update or audit row is written. The edit form locks the checkbox (disabled, checked) and shows an amber note when `editing.requiresAck && ackCount > 0`, and forces `requiresAck: true` on submit/priority change. With no acks yet, turning it OFF is still allowed.
  - Backend unit tests added in `announcement-escalation.test.ts`: ack OFF refused with existing acks (no audit row), and priority downgrade with existing acks refused. Existing "turning ack OFF on a live notice notifies nobody" test (no acks) still passes.
  - Browser check: Edit on `ANN-202701-0001` showed checkbox `disabled=true`, `checked=true`, label note `This notice already has acknowledgements, so the Acknowledge button must stay on.`
  - Live API guard check: `PATCH /api/announcements/bb34d042-a40c-4595-a837-19f5e47dc29c` with `{"priority":"NORMAL","requiresAck":false}` returned HTTP 409 with the message above. DB stayed `NORMAL | requiresAck=true`; Testing announcements stayed 2; `ANNOUNCEMENT_UPDATED` audit rows for that record remained 0.
- **Checks:** backend build `EXIT=0`; `announcement-escalation.test.ts` `25 passed, 0 failed` (2 new); `announcement-duplicate-ack.test.ts` `3 passed, 0 failed`; frontend build `EXIT=0`; `npx tsc --noEmit` `EXIT=0`.
- **Testing deploy:** `NO_PULL=1 bash scripts/server/deploy-testing.sh` → `EXIT=0`; image stamp `7c6ebf8` (built from the dirty working tree with these changes), `/api/build` startedAt `2027-01-02T03:34:38.301Z`; gates `run-all 172 / 172 suites passed`, Ferry `36 passed, 0 failed`. Production `:80` not touched (`1eb341b`).
- **Files:** `backend/src/announcements/announcements.service.ts`, `backend/test/announcement-escalation.test.ts`, `frontend/src/components/Modal.tsx`, `frontend/src/pages/Announcements.tsx`, this plan doc. No temporary fixtures were added; Testing DB unchanged (2 announcements).
- **Release:** committed and pushed to `origin main` as `cdb24bd`; Production `:80` deployed `cdb24bd` (Section 5.6).

## 4. Announcements Review — Additional Recommendations

These were identified while reviewing the Announcements module after the requested changes. Follow-ups marked **FIXED** were implemented, pushed and deployed later; the rest stay open for decision.

| Priority | Finding / recommendation | Evidence / notes |
|---|---|---|
| High | **FIXED in `44f98c8` (regression test `announcement-duplicate-ack.test.ts`, suite registered in `06c8ae4`)** — **Duplicate/template loses Normal acknowledgement choice.** `AnnouncementsService.duplicate()` calls `create()` without forwarding `requiresAck`, so duplicating a Normal notice that requires acknowledgement produces a draft with `requiresAck = false`. Pass `requiresAck: a.requiresAck` in `duplicate()` and add a regression test. | `backend/src/announcements/announcements.service.ts`, `duplicate()` around the `this.create({...})` call. |
| Medium | **FIXED in `823829b` (Option A chosen: re-notify unacked audience; tests in `announcement-escalation.test.ts`) + follow-up guard in `cdb24bd` (Section 3.8)** — **Turning acknowledgement ON for an already-live Normal notice is silent.** Editing a published notice from `requiresAck false → true` changes the flag but sends no new in-app/Telegram notification; only priority raises call `reNotifyPriorityRaise()`. Either lock `requiresAck` after publish or notify unacked subscribers when it turns on. Turning it OFF also leaves historical `ackAt` rows; document that ack history is kept, or guard the toggle for live notices. **Follow-up:** turning it OFF is now refused (409) when acks exist, and the edit checkbox is locked on. | `announcements.service.ts` `update(); Announcements.tsx` edit form. |
| Medium | **FIXED in `0b05b68` (conditional `Not acked (N)` pill, shown only when `requiresAck`)** — **No `Not acked` filter in Read stats.** The mock specifies only All/Unread/Read and the old `Not acked` pill was removed. For `requiresAck` notices with many readers, admins can see the Acked total but cannot filter the chase list to "read but not acked"; backend sorts unacked first, which helps only partially. Suggest adding a conditional `Not acked (N)` pill (only when `stats.requiresAck`) without changing the mock's default look, and/or honoring it in Copy list. | `ReadStatsModal` filter arrays in `Announcements.tsx`. |
| Medium | **FIXED in `41fe0f2`** — **Department rows hide acked counts for acknowledgement notices.** Department rows now show an optional muted `· n acked` suffix when `stats.requiresAck`, keeping the flat 3-column layout. | `ReadStatsModal` department row markup. |
| Low | **FIXED in `cdb24bd` (Section 3.8, deployed to Production `:80`)** — **Small nonzero department reads can round to 0%.** `pct` now clamps nonzero reads to `Math.min(100, Math.max(1, Math.round(read/target*100)))`; verified 1/300 shows `1%` and bar `width: 1%`. | `ReadStatsModal` `pct` calculation. |
| Low | **FIXED in `41fe0f2`** — **Read stats is a snapshot while open.** A small refresh button in the Read stats header reloads counts while keeping old numbers and filters; disabled and spinning while fetching. | `showStats()` loads once; modal has no refresh action besides Retry on error. |
| Low | **FIXED in `41fe0f2`** — **Label / comment consistency.** Form label, help text and comments now use "Acknowledge button" and `requiresAck notices — Normal opted in, or IMPORTANT/URGENT/EMERGENCY`; employee labels unchanged. | `Announcements.tsx` interface comment and form checkbox label. |
| Low | **FIXED in `cdb24bd` (Section 3.8, deployed to Production `:80`)** — **Focus on modal open.** Read stats now focuses the dialog heading (`h2#rs-title`, `tabIndex={-1}`, `outline-none`) instead of the close `×`; no visible ring on open, and Tab/Shift+Tab still enter and cycle inside the modal. | `ReadStatsModal` uses `useFocusTrap` with `initialFocusRef` (`Modal.tsx`). |
| Release | **FIXED — committed, pushed and deployed through `cdb24bd`.** Working tree committed in `e3f014d`, `44f98c8` / `06c8ae4`, `0b05b68`, `823829b`, `41fe0f2`, and `cdb24bd` (follow-up guard/clamp/focus/tests), with docs records updated through this plan update. Testing `:8030` runs image stamp `7c6ebf8` built from the same source tree as `cdb24bd` (Section 5.5); Production `:80` runs `cdb24bd` (deployed 2027-01-02 03:51 UTC, rollback target `1eb341b`, Section 5.6). | `git status` clean; `/api/build` Production `cdb24bd`, Testing `7c6ebf8` (same source). |

## 5. Deploy Record

| Field | Value |
|---|---|
| Date/time (server UTC) | Deploy log run 2027-01-01; `/api/build` startedAt `2027-01-01T12:24:59.962Z`; final checks at `2027-01-01 12:37:09 UTC` |
| Target | **Testing only** — `http://192.168.100.117:8030` (project `ams-test`) |
| Command | `cd /opt/admin && NO_PULL=1 bash scripts/server/deploy-testing.sh > /tmp/ann-readstats-deploy.log 2>&1` |
| Result | `EXIT=0` — images rebuilt, stack restarted, health ok, all deploy gates PASS |
| Build stamps | backend `ff58c25`, frontend `ff58c25` (stamped from `git HEAD`; source includes uncommitted working-tree changes) |
| Gates | Odo-status parity PASS; SSE auth PASS; Ferry live E2E `36 passed, 0 failed`; uploads volume mounted |
| Production `:80` | Not deployed during the Testing deploy; deployed later from commit `e3f014d` — see Section 5.1 |
| Rollback | Previous Testing images/checkout `ff58c25` unchanged in git; redeploy with `NO_PULL=1 bash scripts/server/deploy-testing.sh` after reverting/committing files if needed |
| Logs | `/tmp/ann-readstats-deploy.log` on server |

### 5.1 Production Deploy Record (2027-01-01)

| Field | Value |
|---|---|
| Date/time (server UTC) | Started 2027-01-01 14:08 UTC; `/api/build` startedAt `2027-01-01T14:12:02.624Z`; verified up to 2027-01-01 14:13 UTC |
| Target | **Production `:80`** — `http://192.168.100.117/` (project `ams`) |
| Pre-deploy backup | `bash scripts/server/backup-db.sh` → `/opt/admin/backups/ams-prod_2027-01-01_140759.sql.gz` (127 tables, 1.5M) |
| Commit | `e3f014d feat(announcements): redesign read stats modal and add optional Normal acknowledgement` (local commit; not pushed) |
| Command | `cd /opt/admin && ROLLBACK_COMMIT=ff58c25 NO_PULL=1 bash scripts/server/deploy-prod.sh > /tmp/ann-prod-deploy.log 2>&1` |
| Result | `EXIT=0` — images rebuilt, stack restarted, health ok, all deploy gates PASS |
| Build stamps | backend `e3f014d`, frontend `e3f014d` (`/api/build` env `production`; both image stamps match checkout) |
| Gates | Night-clock suite at 03:00 Yangon: `run-all` 171 / 171 suites passed, `announcement-mine-db` 5 passed, `phase1-leg-sync-consolidation` 8 passed; uploads volume mounted; Odo-status parity PASS; SSE auth PASS |
| Health | `status ok`, `db up`, uploads `ok` (mounted, writable) |
| Rollback | `ROLLBACK_COMMIT=ff58c25` (previous Production build `ff58c25`; git commit `ff58c25` unchanged) |
| Logs | `/tmp/ann-prod-deploy.log` on server |
| Notes | No schema/migration, DB data or config change. Production announcements before deploy: 5 rows (`requiresAck` false,false,true,false,false), unchanged after deploy. Testing `:8030` was not redeployed by this step and stays on stamp `ff58c25`. |

### 5.2 Production Deploy Record — 2027-01-01 14:54–14:58 UTC

| Field | Value |
|---|---|
| Changes deployed | `0b05b68` Not acked filter pill (Read stats, requiresAck notices only); `823829b` ack-enabled re-notify for live notices (unacked audience, Telegram ack card without album, acked skipped, audit `reason: ack-enabled`) + regression tests |
| Commits pushed | `06c8ae4..823829b` pushed to `origin main` |
| Pre-deploy backup | `bash scripts/server/backup-db.sh` → `/opt/admin/backups/ams-prod_2027-01-01_145404.sql.gz` (127 tables, 1.5M) |
| Command | `cd /opt/admin && ROLLBACK_COMMIT=e3f014d bash scripts/server/deploy-prod.sh > /tmp/ann-prod-deploy2.log 2>&1` |
| Result | `EXIT=0` — images rebuilt, stack restarted, health ok, all deploy gates PASS |
| Build stamps | backend `823829b`, frontend `823829b` (`/api/build` env `production`, startedAt `2027-01-01T14:58:09.489Z`; both images match checkout) |
| Gates | Night-clock `run-all` 172 / 172 suites passed; `announcement-mine-db` 5 passed; `phase1-leg-sync-consolidation` 8 passed; uploads mount, Odo parity and SSE gates PASS |
| Health | `status ok`, `db up`, uploads `ok` (mounted, writable) |
| Rollback | `ROLLBACK_COMMIT=e3f014d` (previous Production build) |
| Data | No schema/migration/config change. Production announcements remains 5 rows. |
| Logs | `/tmp/ann-prod-deploy2.log` on server |
| Testing `:8030` | Not redeployed by this step; still `06c8ae4` with the working-tree changes that were later committed as `0b05b68` and `823829b`. |

### 5.3 Testing Deploy Record — 2027-01-01 15:56–15:58 UTC

| Field | Value |
|---|---|
| Commit | `41fe0f2 feat(announcements): polish read stats filters and department ack counts` (pushed to `origin main`; includes dept acked suffix, Read stats refresh, wording/comment alignment, one-row people filters) |
| Command | `cd /opt/admin && bash scripts/server/deploy-testing.sh > /tmp/ann-onerow-deploy.log 2>&1` |
| Result | `EXIT=0` — images rebuilt, stack restarted, health ok, all deploy gates PASS |
| Build stamps | backend `41fe0f2`, frontend `41fe0f2` (`/api/build` env `testing`, startedAt `2027-01-01T15:57:07.417Z`) |
| Gates | Night-clock 03:00 Yangon: `run-all` 172 / 172 suites passed; uploads mount, Odo parity, SSE auth and Ferry live E2E `36 passed, 0 failed` PASS |
| Logs | `/tmp/ann-onerow-deploy.log` on server |
| Production `:80` | Untouched by this step; still `823829b` until Section 5.4 |

### 5.4 Production Deploy Record — 2027-01-01 16:04–16:09 UTC

| Field | Value |
|---|---|
| Changes deployed | `41fe0f2` department `acked` suffix for `requiresAck` notices, Read stats refresh button, wording/comment alignment with employee Acknowledge buttons, one-row people filters (`All`, `Unread`, `Read`, `Not acked`, search, `Copy list`) |
| Commits pushed | `fcbf30e..1eb341b` pushed to `origin main` |
| Pre-deploy backup | `bash scripts/server/backup-db.sh` → `/opt/admin/backups/ams-prod_2027-01-01_160410.sql.gz` (127 tables, 1.5M) |
| Command | `cd /opt/admin && ROLLBACK_COMMIT=823829b bash scripts/server/deploy-prod.sh > /tmp/ann-prod-deploy3.log 2>&1` |
| Result | `EXIT=0` — images rebuilt, stack restarted, health ok, all deploy gates PASS |
| Build stamps | backend `1eb341b`, frontend `1eb341b` (`/api/build` env `production`, startedAt `2027-01-01T16:08:11.417Z`; checkout `1eb341b`, which contains `41fe0f2`) |
| Gates | Night-clock 03:00 Yangon: `run-all` 172 / 172 suites passed; uploads mount, odoStatus SQL parity and SSE auth gates PASS |
| Health | `status ok`, `db up`, uploads `ok` (mounted, writable) |
| Rollback | `ROLLBACK_COMMIT=823829b` (previous Production build) |
| Data | No schema/migration/config change. Production announcements remains 5 rows (1 with `requiresAck`), unchanged after deploy. |
| Logs | `/tmp/ann-prod-deploy3.log` on server; backup log `/tmp/ann-prod-backup3.log` |
| Testing `:8030` | Unchanged; remains `41fe0f2` (`startedAt 2027-01-01T15:57:07.417Z`) |

### 5.5 Testing Follow-up Deploy — 2027-01-02 03:34 UTC (uncommitted working tree)

| Field | Value |
|---|---|
| Changes | Clamp nonzero department read % to 1% min; Read stats heading focus on open (focus trap supports `initialFocusRef`); guard `requiresAck` OFF when acknowledgements exist (backend 409 + locked edit checkbox) + 2 tests |
| Commit status | Uncommitted working tree on HEAD `7c6ebf8` (not committed, not pushed) |
| Command | `cd /opt/admin && NO_PULL=1 bash scripts/server/deploy-testing.sh > /tmp/ann-low-deploy.log 2>&1` |
| Result | `EXIT=0` — images rebuilt, stack restarted, health ok, all deploy gates PASS |
| Build stamps | backend `7c6ebf8`, frontend `7c6ebf8` (`/api/build` env `testing`, startedAt `2027-01-02T03:34:38.301Z`; built from dirty working tree with follow-up changes) |
| Gates | Night-clock 03:00 Yangon: `run-all` 172 / 172 suites passed; uploads mount, odoStatus parity, SSE auth and Ferry live E2E `36 passed, 0 failed` PASS |
| Logs | `/tmp/ann-low-deploy.log` on server |
| Production `:80` | Not touched by this step; remained `1eb341b` until Section 5.6 |

### 5.6 Production Deploy Record — 2027-01-02 03:47–03:52 UTC

| Field | Value |
|---|---|
| Changes deployed | `cdb24bd` (ack-off guard with existing acknowledgements + locked edit checkbox, 1% min department read clamp, Read stats heading focus + focus-trap support, 2 regression tests, plan update) |
| Commits pushed | `7c6ebf8..cdb24bd` pushed to `origin main` |
| Pre-deploy backup | `bash scripts/server/backup-db.sh` → `/opt/admin/backups/ams-prod_2027-01-02_034711.sql.gz` (127 tables, 1.5M; integrity OK) |
| Command | `cd /opt/admin && ROLLBACK_COMMIT=1eb341b bash scripts/server/deploy-prod.sh > /tmp/ann-prod-deploy4.log 2>&1` |
| Result | `EXIT=0` — images rebuilt, stack restarted, health ok, all deploy gates PASS |
| Build stamps | backend `cdb24bd`, frontend `cdb24bd` (`/api/build` env `production`, startedAt `2027-01-02T03:51:19.933Z`; both images match checkout) |
| Gates | Night-clock 03:00 Yangon: `run-all` 172 / 172 suites passed; uploads mount, odoStatus active-leg SQL parity + leg history, SSE auth gates PASS |
| Health | `status ok`, `db up`, uploads `ok` (mounted, writable; 435 files, 173 DB refs) |
| Rollback | `ROLLBACK_COMMIT=1eb341b` (previous Production build) |
| Data | No schema/migration/config change. Production announcements remains 5 rows (1 with `requiresAck`), unchanged after deploy. |
| Logs | `/tmp/ann-prod-deploy4.log` on server; backup log `/tmp/ann-prod-backup4.log` |
| Testing `:8030` | Not redeployed by this step; remains image stamp `7c6ebf8` (source matches `cdb24bd`) |

## 6. Change Summary

Commits on `main` (pushed to `origin main`):

| Commit | Change |
|---|---|
| `e3f014d` | Read stats modal redesign + optional `requiresAck` for Normal notices (`announcements.controller.ts`, `announcements.service.ts`, `Announcements.tsx`, `index.css`) + this plan file. |
| `51301f6` | Docs: Production deploy record for `e3f014d`. |
| `44f98c8` | Fix: `duplicate()` forwards `requiresAck`; new regression test `backend/test/announcement-duplicate-ack.test.ts`. |
| `06c8ae4` | Test: register `announcement-duplicate-ack` in `backend/test/run-all.js` suite list. |
| `0b05b68` | Feat: conditional `Not acked (N)` filter pill in Read stats for `requiresAck` notices (`Announcements.tsx`). |
| `823829b` | Fix: live notice ack-enabled re-notify to unacked audience + 6 regression tests in `backend/test/announcement-escalation.test.ts` (`announcements.service.ts`). |
| `9c13152` | Docs: Production deploy record for `823829b`; recommendation statuses. |
| `41fe0f2` | Feat/fix: department `acked` suffix for `requiresAck` notices, Read stats refresh button, wording/comment alignment with employee Acknowledge buttons, one-row people filter pills + search + Copy list (`Announcements.tsx`, backend comments, test comment). |
| `1eb341b` | Docs: Testing deploy `41fe0f2` record, follow-up verification and recommendation statuses. |
| `7c6ebf8` | Docs: Production deploy `1eb341b` record and recommendation statuses. |
| `cdb24bd` | Fix: clamp nonzero department read % to 1% min, focus Read stats heading on open, guard `requiresAck` OFF with existing acks (409 + locked checkbox) + 2 tests, plus plan update (`Announcements.tsx`, `Modal.tsx`, `announcements.service.ts`, `announcement-escalation.test.ts`, plan doc). |
| latest docs commit | Docs: Section 5.6 Production deploy `cdb24bd` record and final statuses (this change). |

Deployed state:
- Production `:80`: build `cdb24bd` (deployed 2027-01-02 03:51 UTC; previous build `1eb341b` is the rollback target).
- Testing `:8030`: image stamp `7c6ebf8` built from the dirty working tree with the same source as `cdb24bd` (deployed 2027-01-02 03:34 UTC; gates `run-all 172 / 172`).
- No schema/migration change. No DB data or config change. Temporary verification fixtures were deleted; Testing has 2 announcements, Production has 5 announcements.
