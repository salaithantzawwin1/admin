# AMS User Manual — Editor Layout, Telegram Sub-pages, and Image Edit Smoothness Plan

Date: 2026-12-31
Production build checked: `513aac2` (frontend + backend; `/api/build` startedAt `2026-12-31T08:57:46.557Z`)
Status: **Read-only Production assessment + plan only.** No code, schema, DB data, config, or deploy change was made.

## 0. Scope and read-only rules

- Checked Production `http://192.168.100.117/manual/manage` and `http://192.168.100.117/manual/telegram-new-car-request` read-only.
- No Save, Restore, Delete, Move, or publish action was clicked. No manual section was changed.
- The image-width slider test was client-side only; the editor was closed with Discard and the local draft was removed.
- After checks: the four relevant `manual_sections` rows still have `updatedAt` from 2026-12-29, and `audit_logs` has 0 rows for module `USER_MANUAL` in the last 45 minutes.
- The temporary sysadmin token used in the preview tab was removed from `localStorage`, and the preview tab was closed.
- This plan is based on actual Production build `513aac2`. Existing `USER_MANUAL_TIPTAP_EDITOR_PLAN_v2_2.md` describes earlier class-based image HTML; current build uses inline figure styles, so verify against the files/lines below when implementing.

## 1. Executive summary

| # | Request / symptom | Finding | Severity | Recommended fix |
|---|---|---|---|---|
| 1 | Manual Edit screen paper collapses to a thin vertical strip (screenshot) | Confirmed root cause: reader page sets global `--reader-card-width` on `<html>`; in-app navigation to Manual Pages leaves it at `0px`; `.word-paper` accepts `0px`, so paper width becomes `56px` (only padding) and title wraps one character per line. Reproduced on Production. | High | Scope/clean the CSS variable, reject `0`/implausible widths, decouple editor paper width from reader card, add regression check. |
| 2 | Want “ရုံးချုပ်ပြန်တောင်းခံခြင်း Return to Head Office” and “Telegram New Car Request” under “Telegram မှ တောင်းခံခြင်း From Telegram” | Data model/UI/backend currently support only 2 levels: chapter → page. The two pages are already siblings directly after From Telegram (order 3, 4 under Car Request), not nested. Options: merge content into From Telegram, or add true 3-level sub-pages. | High (feature) | Recommend true sub-pages (Option B) so the two separate pages and their URLs remain; fallback Option A is a content merge into From Telegram. Needs user decision before implementation. |
| 3 | “Photo များကို Edit image လုပ်တဲ့အချိန် Smooth မဖြစ်ဘူး” | Confirmed multiple client-side causes: Edit image panel does not follow the image while width changes (overlap grows to 124px at 55%), panel auto-opens on the first photo and covers the other photos, every slider step recreates the `<img>` DOM node (`sameImg=false`), and each step commits a full editor transaction/JSON/HTML update while consecutive floated figures reflow the page. | High (UX) | Fix paper width first; dock or re-position panel on every transaction; resize selected figure directly with rAF and commit once; open panel only on user click; stop recreating image DOM each tick; restructure consecutive floats. |

## 2. Issue 1 — Manual Edit paper collapses (screenshot)

### 2.1 Production reproduction (read-only)

1. Open `http://192.168.100.117/manual/telegram-new-car-request` in a fresh tab. At 1181px viewport, `.manual-reader-card` measures `591px`; `<html>` inline style is `--reader-card-width: 591px`.
2. Click sidebar **Manual Pages** (in-app SPA link) to go to `/manual/manage`. The reader card is gone from the DOM, but `<html>` inline style becomes `--reader-card-width: 0px`.
3. Click **Edit** on **Meeting Room Request** (`အစည်းအဝေးအခန်း တောင်းခံခြင်း`). Result:
   - `.word-paper` width = `56px` (at x=550 in the 1181px viewport).
   - H2 box = `0 × 112px`: text wraps one character per line.
   - First image is selected (`ProseMirror-selectednode` is `FIGURE`); Edit image panel is open at `x=588, y=363, 268×316px`.
4. Control check: a fresh direct load of `/manual/manage` has `--reader-card-width` unset; `.word-paper` is `1020px`. This approves the failure is a leaked variable, not the normal editor layout.
5. The attached screenshot (1600×834) shows the same failure: pure-white paper column spans x=767–813 (47px; 56px box including borders/padding), vertical title, and the Edit image dialog open.

The reproduction was repeated after a full reload of the reader URL: `591px` before clicking Manual Pages, `0px` after. No data was saved.

### 2.2 Code cause

- `frontend/src/pages/Manual.tsx` (~lines 256–281): effect measures `.manual-reader-card` with `ResizeObserver` and writes `document.documentElement.style.setProperty('--reader-card-width', `${c.offsetWidth}px`)`. It does not clean up the property on unmount and does not reject `offsetWidth === 0`. On route transition, the callback runs while the card's measured width is `0`, leaving `0px` on `<html>` for the next page.
- `frontend/src/index.css` (~line 779, inside `@media (min-width: 1024px)`): `.word-paper { max-width: none; width: var(--reader-card-width, 1020px); padding: 44px 28px; }`. The fallback `1020px` is used only when the property is **unset**; `0px` is a valid value, so the paper becomes 28px padding + 0 content + 28px padding = `56px`.
- The same leak also means an editor opened from the reader can inherit `591px` (observed on `/manual/telegram-new-car-request`), which makes the Manage editor narrower than its intended `1020px` even when it is not collapsed.

### 2.3 Fix plan

1. **Stop writing an unscoped global property from the reader.** Set the measured width on a reader-only container (for example `.manual-reader-shell`) instead of `document.documentElement`, or use a local React state/ref for reader preview width.
2. **Clean up and validate the measurement.**
   - In `Manual.tsx` effect cleanup, remove the CSS property if it was set on a shared element.
   - Only write when the card is connected and `offsetWidth >= 320` (use `Math.max(320, offsetWidth)` or keep the previous valid value); ignore `0`/tiny measurements.
   - Prefer `ResizeObserver` entries, or guard `document.querySelector('.manual-reader-card')` plus `c.isConnected && c.offsetWidth > 0`.
3. **Decouple the editor from the reader by default.** `.word-paper` should have its own valid width (e.g. `width: min(1020px, calc(100vw - 32px))`) on `/manual/manage`. If WYSIWYG width matching is still wanted, pass the reader width explicitly, clamped to a safe minimum, via editor-local inline style/state.
4. **Defensive CSS fallback.** Do not let `0px` collapse content: use a valid fallback/clamp in the editor layout, or set `min-width: 320px` on desktop paper; keep mobile rule intact.
5. **Regression checks.**
   - Fresh direct `/manual/manage` → Edit: paper width ≥ 320px (currently 1020px).
   - Reader `/manual/telegram-new-car-request` → sidebar Manual Pages → Edit Meeting Room Request: paper is not 56px; H2 has non-zero width.
   - `document.documentElement.style.getPropertyValue('--reader-card-width')` is empty or valid (≥320px) after leaving the reader.
   - Repeat from any manual reader page and after browser reload.

## 3. Issue 2 — Put Return to Head Office and Telegram New Car Request under From Telegram

### 3.1 Current Production data (read-only)

Chapter `Car Request` / `ကားတောင်းခံခြင်း`, id `11111111-1111-4111-8111-111111111104`, order 6, has these published children:

| Order | Slug | Title (English) | parentId | Top-level nodes |
|---|---|---|---|---|
| 1 | `car-request-web` | From the Web Browser | chapter `...1104` | — |
| 2 | `car-request-telegram` | From Telegram | chapter `...1104` | 5 |
| 3 | `back-to-head-office` | Return to Head Office | chapter `...1104` | 21 |
| 4 | `telegram-new-car-request` | Telegram New Car Request | chapter `...1104` | 16 |

- `From Telegram` slug is `car-request-telegram`, id `11111111-1111-4111-8111-111111111106`.
- Reader TOC and Manual Pages currently show `Return to Head Office` and `Telegram New Car Request` immediately below `From Telegram`, but as siblings, not nested.
- `From Telegram` body is an overview: “Bot Chat တွင် /car ရိုက်ပြီး ပို့ပါ။ ရုံးချုပ်ပြန် သို့မဟုတ် အသစ်တောင်းခံမယ် ကို ရွေးပါ။ …”.
- `telegram-new-car-request` is 4 floated images + 12 empty paragraphs. `back-to-head-office` has 21 top-level nodes.
- No schema migration is needed to store a parentId that points to a page: `manual_sections.parentId` is a self-reference. However, the application currently enforces only 2 levels.

### 3.2 Current 2-level limits

- **Create:** `backend/src/manual/manual.service.ts` (~line 307) rejects a page whose chosen parent already has a parent: `A page cannot contain pages — pick a chapter`.
- **Manual Pages UI:** `frontend/src/pages/ManualManage.tsx` groups only top-level chapters and direct children (`lines ~145, 159`); `+ Page` is offered on chapters only; row menu has Mark reviewed / Move up / Move down / Delete (`~376–382`); no change-parent/reparent action.
- **Move:** `manual.service.ts` `move()` (~483–505) reorders only within the same `parentId`; controller has only `POST manage/sections/:slug/move` with `direction` (no reparent endpoint/DTO).
- **Reader TOC/prev-next:** `Manual.tsx` (~485–520) renders `toc.map(chapter)` and `chapter.children.map(child)` only; `manual.service.ts` `bySlug` (~129) flattens only `[c, ...c.children]`, so a 3rd-level page would not appear in prev/next and would not be reachable by keyboard/TOC navigation.
- **Search:** `manual.service.ts` `search()` (~172–177) maps only direct parent id → title as the chapter label; a nested page would label its parent page instead of showing the full ancestor path.
- **Partial backend capability:** `tableOfContents()` builds a node map and attaches each row to its parent, so nested objects can be produced internally; the frontend types/renderers and reading-order code assume 2 levels. Do not treat this as full sub-page support.
- **Delete safety:** delete already blocks deleting a section with children (`manual.service.ts` ~468–470), which is good for nested pages.

### 3.3 Options

| Option | What changes | Pros | Cons / risks | Recommendation |
|---|---|---|---|---|
| **A. Content merge into From Telegram** | Move/rewrite the two pages' bodies into `From Telegram` as H2/H3 sections; keep or retire the old slugs; optionally add redirects/anchors for old URLs. | No schema/backend tree changes; simple reader TOC. | One long page; separate version history/feedback per page is lost unless kept; existing deep links need redirect handling; separate pages cannot be bookmarked independently; more disruptive to content editing. | Fallback only if the user wants one combined page. |
| **B. True 3-level sub-pages** | Allow page under page (chapter → page → subpage, max depth 3); add reparent/move-to-parent API + UI; recursive TOC and depth-first prev/next; ancestor path in search; reparent the two pages under From Telegram. | Preserves separate pages, slugs, URLs, feedback, versions, permissions, and future nesting. No DB schema migration. | Backend + Manage UI + reader TOC/prev-next/search tests; must handle DRAFT/PUBLISHED parent states and cycle/depth validation. | **Recommended** — matches the request to put two existing separate pages under From Telegram. |

### 3.4 Option B implementation plan (recommended)

1. **Backend validation and move/reparent API (`manual.service.ts`, `manual.controller.ts`, DTOs):**
   - Define max depth = 3 levels total (chapter = depth 0, page = depth 1, sub-page = depth 2). Compute parent depth; reject create if parent is already at max depth; reject self-parent and cycles.
   - Update `create()` so a page may choose a parent page when depth allows; keep chapter creation behavior unchanged.
   - Extend move/reparent API (new endpoint such as `POST manage/sections/:slug/move-parent` or extend `move` DTO with optional `parentId` + `order`) to change parent and reorder siblings atomically; validate target is allowed and clean old/new sibling orders 1..n; write audit action (e.g. `MANUAL_SECTION_REPARENTED`).
   - Update `bySlug` reading order to flatten the full depth-first tree (chapter, its children, each child's children) so prev/next works for nested pages.
   - Update search `chapter` label to include ancestor path (e.g. `Car Request / From Telegram`).
   - Decide DRAFT/PUBLISHED behavior for nested pages: if a parent is DRAFT and child PUBLISHED, either hide the child (strict) or promote it to root as the current chapter logic does; document and test.
2. **Manage UI (`ManualManage.tsx`):**
   - Render child pages under their parent page with indentation; show Add Page/sub-page on pages when depth allows.
   - Add a “Move to…”/reparent action in the `⋯` row menu (choose target parent/position); keep Mark reviewed/Delete behavior; update delete guard message for nested children.
   - Update row counts/labels and search/filter behavior for nested rows.
3. **Reader UI (`Manual.tsx`):**
   - Recursively render the TOC (depth ≤ 3), highlight active path; expand ancestor chapter when a nested page is active.
   - Ensure mobile TOC, bookmarks, search results, and prev/next use depth-first order.
   - Keep the reader width fix from Issue 1 independent of TOC changes.
4. **Data change (Testing first, then Production after approval):**
   - Set `back-to-head-office` and `telegram-new-car-request` `parentId` to `11111111-1111-4111-8111-111111111106` (`From Telegram`), order 1 and 2 under that parent. Keep existing slugs unchanged.
   - Keep `From Telegram` as the overview/intro page (its current text guides the user to choose Return or New Car).
   - Reorder the chapter siblings only if needed; no other sections change.
   - Backup DB before data change; provide rollback SQL (restore old parentId = chapter id and orders 3, 4).
5. **Tests/acceptance:**
   - Manage: add sub-page under page, reject depth >3 and cycles, reparent + reorder, delete guard, audit log.
   - Reader: TOC shows nested pages under From Telegram; prev/next order includes them; search returns ancestor path; mobile TOC works.
   - Direct URLs `/manual/back-to-head-office` and `/manual/telegram-new-car-request` still work; feedback and versions remain attached to the same rows.
   - Data check after migration: chapter children count = 2 direct pages (Web Browser, From Telegram), and From Telegram has children Return to Head Office, Telegram New Car Request in order.

## 4. Issue 3 — Image editing not smooth

### 4.1 Production observations on `/manual/telegram-new-car-request`

- Reader page at 1181px viewport: `.manual-reader-card` = `591px`; content width = `533px`.
- Body is 16 top-level nodes: 4 `image` figures (all `wrap: left`) + 12 empty paragraphs:
  - Figure 1: `width: 30`, caption “Date ရွေးပါ။”, reader rect x=585, y=372, 160×129px.
  - Figure 2: `width: 25`, caption “ထွက်ခွါမည့် အချိန်ကို ရွေးပါ။”, x=771, y=372, 133×154px.
  - Figure 3: `width: 20`, caption “ပြန်ရောက်နိုင်မဲ့ အချိန်ကို ‌ရွေးပါ။”, x=931, y=372, 107×147px.
  - Figure 4: `width: 25`, caption “လိုက်ပါမည့် လူဦးရေ ကို ရွေးပါ။”, x=585, y=705, 133×165px.
- The first three floated photos share one row, so their widths plus margins nearly fill the 533px content area; 12 empty paragraphs follow before the fourth photo. Changing one width reflows the neighbouring floats/empty paragraphs.
- Opening **✏️ Edit** from this reader page inherits `--reader-card-width: 591px`, so the editor paper is also `591px` (content `535px`) instead of the Manage default `1020px`.
- On open, the first image is auto-selected (`ProseMirror-selectednode` = `FIGURE`) and the **Edit image** panel auto-opens at x=489, y=217, 268×316px. Geometry: image 2 occupies x=505–639, image 3 x=665–772 — the panel (x=489–757) covers image 2 completely and part of image 3, so normal clicks on those photos hit the panel.

### 4.2 Width slider test (client-side only, discarded)

Programmatic range input steps on the selected first image (30% baseline, then 35→55→30; no Save):

| Step | Figure width | Figure right edge | Panel left | Panel/image overlap | Image DOM node kept? |
|---:|---:|---:|---:|---:|---|
| 30% | 161px | 479px | 489px | 0px | baseline |
| 35% | 187px | 505px | 489px | 17px | No (new `<img>` node) |
| 40% | 214px | 532px | 489px | 44px | No |
| 45% | 241px | 559px | 489px | 70px | No |
| 50% | 268px | 586px | 489px | 97px | No |
| 55% | 294px | 612px | 489px | 124px | No |
| back to 30% | 161px | 479px | 489px | 0px | No |

Each dispatched step took about 14ms beyond the 80ms wait, but the visible result is discontinuous: the panel stays fixed while the selected image grows over it, the image element is replaced on every step, and all adjacent floats reflow. The test was not saved; the editor was closed with Discard and no server write occurred.

### 4.3 Code causes

1. **Panel placement is stale during resize.** `TiptapEditor.tsx` lines ~225–262: placement `useLayoutEffect` depends on `[editor, imgSelected, tableOpen, selFrom]` and only listens to `resize`/`scroll`. `updateAttributes('image', { width })` changes the document without changing the selection `from`, so `place()` does not rerun; the fixed-position panel stays at old coordinates.
2. **Every slider step is a full editor transaction.** `TiptapEditor.tsx` slider (~line 655) calls `editor.commands.updateAttributes('image', { width: Number(e.target.value) })` on every `onChange` (step 5%). With `shouldRerenderOnTransaction: true` (~line 50), the React editor component re-renders on every transaction; `onUpdate` serializes JSON and HTML; `ManualEditor.tsx` (~line 895–897) sets both `bodyJson` and `body`; `countManualText` parses HTML (`~lines 71, 646`); draft/localStorage logic also reacts. None of this is needed for every tick of a drag.
3. **Image DOM is recreated each update.** Observed `sameImg=false` at every width step (the `<img>` node identity changes). The image-ticket swap `useLayoutEffect` with a `MutationObserver` over all editor images (~lines 100–130) reacts to those DOM changes, and a fresh `<img>` node repaints/decodes again. This adds flicker/instability to the resize experience.
4. **Consecutive floated figures amplify reflow.** All four photos use `wrap: left` inline float/percent widths; three side-by-side at 30/25/20% leave virtually no room on a 591px reader/editor paper. A width change moves all neighbours and the text flow. There is no transition or drag handle for continuous resizing.
5. **Panel opens before the user asks.** Initial ProseMirror selection lands on the first figure, so the panel covers neighbouring images immediately on editor open; the panel has no avoidance logic for other figures.

### 4.4 Fix plan

1. **Ship Issue 1 fix first** so editor paper geometry is stable and matches the intended width.
2. **Keep the panel from covering the selected image or siblings.**
   - Recalculate placement on editor `transaction`/`update` (and/or observe the selected figure with `ResizeObserver`) in addition to selection/resize/scroll.
   - Prefer docking the Edit image panel in a dedicated side column/toolbar drawer outside `.word-paper` on desktop (never over content); on narrow viewports, dock it below/above the editor or use a popover that closes on outside click.
   - If floating beside the image, clamp to viewport and avoid covering the selected figure; close/reposition when the figure width changes.
   - Do not auto-open the image panel on initial load; open only when the user clicks an image (or presses an explicit Edit image action).
3. **Make width dragging smooth.**
   - Keep a local draft width while dragging; apply preview with `requestAnimationFrame` directly to the selected figure/img (or a custom NodeView that updates style/attrs in place), with a short CSS transition if desired.
   - Commit one Tiptap update (history entry + onChange) on slider release/`change` or debounce (~100–150ms), not per input event.
   - Stop recreating the `<img>` DOM on every width tick; update the existing node view/attributes in place. Confirm `sameImg=true` across ticks.
   - Reduce full-editor React rerenders: replace `shouldRerenderOnTransaction: true` with targeted state/`useEditorState` selectors for active image/table state, or memoize toolbar/panel pieces; debounce expensive JSON/HTML serialization/counts and local draft writes until resize commit.
   - Restrict the ticket `MutationObserver` swap to unticketed images and debounce, so style/attribute changes do not trigger repeated ticket work.
4. **Improve the content layout that makes photo edits jump.**
   - Break consecutive left-floated screenshots with `clear: both`/own-row/center layout, or present the Telegram step screenshots as a stacked/gallery block; avoid three floats sharing a row at 20–30% widths on a 591px card.
   - Add a clear/overflow guard after image groups so floats never leak into following headings/sections.
   - At minimum document a content-edit pass for `telegram-new-car-request` and `meeting-room-request` (both contain adjacent floats).
5. **Acceptance checks (Testing first):**
   - Open `telegram-new-car-request` in reader → Edit, and Edit from Manual Pages; paper is stable, not collapsed.
   - Panel appears only after clicking an image, never covers the selected photo or blocks clicking another photo; panel stays anchored while width changes 10–100%.
   - Dragging slider is continuous (rAF), image node is not recreated each step, and exactly one save/dirty update occurs on release; no extra media-ticket requests per tick.
   - Captions/width/wrap persist after explicit Save; Discard restores original page and clears draft; mobile layout works.

## 5. Verification and rollout plan

- All code fixes and tests go to local/Testing (`:8030`) first. No Production button/click mutates data for verification.
- Issue 1 and Issue 3 are frontend-focused and can be tested with DOM/Playwright on Testing; Issue 2 needs backend + frontend integration tests plus a DB backup/rollback script before data reparenting.
- Suggested implementation order:
  1. Issue 1 paper-width leak fix + regression check (small, high impact; unblocks reliable Issue 3 testing).
  2. Issue 3 image editing fixes + content/layout cleanup.
  3. Issue 2: confirm Option A vs B, then implement backend/UI/data changes on Testing and verify.
- Rollout: build/deploy after user approval; verify build stamp and health; confirm no migration needed for Issue 1/3 or Option B; rollback frontend build if needed; for reparent data change, rollback SQL restores original `parentId`/`order`.
- This document records findings and a plan only. No commit/push/deploy was done as part of this assessment.

## 6. Implementation status (Testing `:8030`; Production `:80` untouched on `513aac2`)

All fixes were built and verified on Testing `:8030`. Production `:80` stayed on `513aac2`, and no Production data was changed.

| Commit | Scope | Result |
|---|---|---|
| `e217f1c` | Issue 1: scope `--reader-card-width` to the reader container, ignore widths < 320px | Editor paper no longer collapses |
| `1befe58` | Issue 2: unlimited nesting in the Manage tree and TOC | Sub-pages work at any depth |
| `c664bea` | Issue 3: image NodeView keeps one `<figure>/<img>` DOM, one in-flight ticket per picture, preview tickets only in preview mode | Width/height drag keeps `sameImg=true`, 0 image loads, 0 media-ticket calls |
| `f6662e3` | Edit image panel stays fixed while resizing; repositions only on selection/window change | Panel keeps the same coordinates during drag and release |
| `a296ff4` | Reader sticky header below the app bar in both TOC states, `scroll-margin-top` for jump targets, TOC sidebar card sticky with viewport-fitting `max-height` | See 6.1 |

### 6.1 Sticky rail / TOC card check at viewport height 700px (Testing `:8030`, 1366×700)

- **Layout sidebar rail** (`aside.nav-scroll`): inline `top: 69px; max-height: calc(-69px + 100vh)` → height 631px, rect y 69–700 at scroll 0 and 300. Fits the viewport; internal scroll reaches the last item (`scrollHeight 1723 > clientHeight 631`); no horizontal overflow (`scrollWidth = clientWidth`). `transition-all duration-200` animates the max-height change after a window resize (200ms). At the very bottom of a page (scroll 792) the sticky rail stops at the flex container bottom and moves to y 55–686, so its top 14px sits behind the sticky app bar; the bottom is not cut.
- **Manual TOC card** (`Manual.tsx`): inline `top` = 251px, `max-height` = `100vh - 69 - 158 - 24 - 16 - 38 - 12` = 383px at 700px height. Rect y 305–688 at scroll 0 (before sticking) and y 251–634 once sticky, so it fits the viewport at all scroll positions. Internal scroll reaches the last TOC item (`scrollHeight 456 > clientHeight 381`); no horizontal overflow.
- Sticky header card stays at y 81–239 below the app bar (y 0–69, z-30); the manual header uses z-20. The TOC card does not overlap the app bar or the header card.
- `scroll-margin-top` is 251px (`app bar 69 + 12 + header card 158 + 12`) for `.manual-reader-content` and headings inside `.manual-reader-card` at ≥1024px.

## 7. Next work for the Manual — prioritized backlog (2027-01-01)

Priority rules: **P1** = high reader/editor value and low risk; **P2** = content quality or polish; **P3** = new ideas to test. All items go to Testing `:8030` first; Production `:80` is not touched.

| Priority | Work | Why it helps |
|---|---|---|
| P1 | Content layout pass for `telegram-new-car-request` and `meeting-room-request` (stacked or centered screenshots; `clear: both` guard before headings; check other pages with adjacent floats) | Floated photos reflow neighbours on every width change, which makes editing jumpy. At reader width 591px, side-by-side floats leave too little room, and narrow screens wrap badly. A stacked layout is easier to read, edit and print, and stops float leaks into later headings. |
| P1 | Search result direct jump: open the page and scroll to the first matching heading/snippet with the match highlighted | Search currently opens the page at the top, so the reader must scroll and look again. Jumping to the match saves time and makes search feel reliable. |
| P1 | Mobile reader check and TOC drawer polish (375–430px wide): sticky header, TOC drawer scroll, search results, image lightbox | Only desktop widths were verified after the sticky changes. Manuals are often read on phones; checking now prevents broken header or hidden TOC on mobile. |
| P1 | Image alt text and caption field in the editor (with alt prompt on upload) | Alt text helps screen readers, image search and low-bandwidth users. Captions keep the photo context after content is moved to another page. |
| P2 | Small reader polish: fix the sidebar rail top 14px sliding behind the app bar at page bottom; revisit TOC card max-height so the sticky card can use more of the 66px free space at 700px height | Removes two visible rough edges from the recent sticky work. Low risk and quick to verify at 700px and 768px. |
| P2 | Stale-page review workflow: Manage filter/sort by "stale / never reviewed / older than N months", show last reviewer, and add a reminder list | A manual loses trust when steps are out of date. A simple dashboard shows which pages need review first, and who checked them last. |
| P2 | Split Review reminders and Manual insights into separate tabs in Manual Manage (Pages / Review reminders / Manual insights), with count badges — implemented in section 26 | Both cards are open by default and push the chapter/page tree below the fold. Separate tabs give each workflow room and keep counts visible. |
| P2 | Print / PDF check and fix: page breaks, keep image with caption, repeat table headers, page numbers and footer | Print and PDF are main uses of a user manual. Small CSS print rules prevent broken photos, split tables and missing page numbers. |
| P2 | Dock the Edit image panel as a side drawer/column on desktop, and close it on outside click | The floating panel can still cover nearby photos on crowded pages. Docking keeps all content visible while editing and avoids missed clicks. |
| P3 | "Copy link to this heading" button (deep link per heading) | Readers can share one exact step instead of telling a colleague to scroll. Low effort if headings already have ids for the TOC jump. |
| P3 | Manual insights in Manage: top viewed pages, top searches with 0 results, feedback with status | Shows real content gaps and pages that need better wording, so updating the manual is driven by reader needs, not guesswork. |
| P3 | Previous / next page links and related pages at the bottom of a reader page | Helps readers continue to the next step instead of going back to the TOC. Uses existing tree order and needs no new data. |
| P3 | Version diff view in History (highlight added / removed text between two versions) | Reviewers can see what changed between versions at a glance, which makes restore decisions safer. |
| P3 | Check image upload size and auto-compress large screenshots | Large PNG screenshots slow down loading on office Wi-Fi and mobile. Compressing on upload keeps pages fast without changing the stored page text. |

## 8. Completed on Testing `:8030` — rail bottom fix, content layout pass, TOC sticky height (2027-01-01)

All items were built and checked on Testing `:8030` at 1366×700. Production `:80` stayed untouched on `513aac2`. Source changes are in the server working tree (not committed at the time of writing).

### 8.1 Layout sidebar rail no longer slides under the app bar at page bottom

- **Cause:** the Manual TOC wrapper used `lg:h-full`; together with the 38px toggle button above the card it made the document 14px taller than the `.flex` wrapper (docHeight 1492 vs flex bottom 1478). At the last scroll position the flex container ended 14px above the viewport bottom, so the sticky rail (631px tall, `top: 69px`) was pushed up to y 55 and its top 14px sat behind the app bar.
- **Fix:** the Manual TOC `<aside>` is a flex column at `lg` (`lg:flex lg:flex-col`), and the wrapper is `lg:flex-1 lg:min-h-0` instead of `lg:h-full`. Added `.manual-toc-aside { margin-bottom: -12px }` at ≥1024px so the sticky card can keep its 12px bottom gap at the last scroll position. `Layout.tsx` was not changed.
- **Result (1366×700):** document height 1478px (no 14px leak), rail rect y 69–700 at scroll 0, mid and max. Checked on `/manual/telegram-bot` (max scroll 778) and `/manual/telegram-new-car-request` (max scroll 1673): at the page bottom rail top is 69px (not 55px), bottom 700px.

### 8.2 Content layout pass for Telegram New Car Request

- **Database (Testing only):** `telegram-new-car-request` had 4 `figure style="float: left; width: 30/25/20/25%"` pictures and 12 empty `<p></p>` placeholders. Changed to `style="width: 60%"` with `img width="60%"` (Tiptap `wrap: center`, `width: 60` in `bodyJson`), one per row and centred; removed the empty paragraphs; captions and attachment URLs are unchanged. `updatedAt` and `lockVersion` were updated.
- **Backups on server:** `/tmp/manual-tg-newcar-backup.html` (old HTML) and `/tmp/manual-tg-newcar-row-backup.json` (old row incl. `bodyJson`).
- **CSS:** added `.rich-content h2, .rich-content h3 { clear: both; }` and `.rich-content figure:not([style*="float"]) { clear: both; }` so headings and stacked/centred pictures start on a new row after a floated figure. Verified `clear: both` on an `h3` in `/manual/telegram-bot`.
- **Rendered check (1366×700):** 4 figures, each 546px wide (60% of the 910px content column), equal left/right gap 182px, `float: none`, tops 394 / 768 / 1197 / 1685 (one per row), 0 empty paragraphs.
- **`meeting-room-request`:** no row with this slug or title exists in the Testing DB (19 sections). No content change was possible there; the page must be created or synced to Testing first, then the same pass can be applied. The CSS clear rules already cover it once present.

### 8.3 TOC card uses more height while sticky

- `Manual.tsx` now tracks the stuck state (scroll/resize listener compares the card's `getBoundingClientRect().top` with its sticky `top`).
- Scroll 0: `max-height` 383px → card y 305–688 (still fits before sticking).
- Sticky: `max-height` = `100vh - 69 - 12 - 158 - 12 - 12` = 437px at 700px height → card y 251–688: 12px below the header card (bottom 239) and 12px above the viewport bottom. This is 54px more usable height than before (old bottom 634 / 66px gap).
- Checked on `/manual/telegram-new-car-request` and `/manual/telegram-bot` at scroll 300 and max scroll: card y 251–688, internal scroll reaches the last item (`scrollHeight 583 > clientHeight 435` on the Telegram page), no overlap with the header card or app bar.

## 9. P1 backlog follow-up — search jump, alt text and mobile check (2027-01-01)

Testing `:8030` only; Production `:80` untouched on `513aac2`.

### 9.1 P1 status

| P1 item | Status |
|---|---|
| Image layout pass for Telegram New Car Request / Meeting Room Request | `telegram-new-car-request` done (8.2). `meeting-room-request` is **blocked**: it exists in the Production DB (`meeting-room-request | Meeting Room Request`), but the Testing DB has no such slug/title. Nothing was changed on Production. The page must be created or synced to Testing first; the clear CSS rules are already in place for it. |
| Search result direct jump + highlight | Done. Body matches highlight and jump to the first match. Title-only matches now also highlight the matching word in the page title and land on the page top. Tested on Testing: `Telegram` result → `/manual/car-request` (body mark), `Car` → `/manual/car-request-web` (3 marks), same-page `Telegram` on `/manual/telegram-new-car-request` highlights the title word. |
| Mobile 375–430px check | Done, see 9.2. One bug fixed (mobile TOC card treated as stuck) and one readability improvement (chosen-width figures go full width on phones). |
| Image alt text and caption field | Done, see 9.3. |

### 9.2 Mobile check (375×812, 390×844, 430×932)

- **Sticky header / app bar:** app bar stays at y 0–69; the manual header card is static on phones (not `lg:sticky`); menu button and search are reachable. No horizontal overflow (`docScrollW 365/380/420` ≤ viewport; 0 elements outside the viewport on reader pages).
- **TOC drawer:** opens from the `📑` toggle, closes again. At 375×812 the card measured 327–850 before the fix (bottom 38px below the viewport) because the hidden 0×0 card counted as “stuck”. Fixed in `Manual.tsx`: stuck detection now runs only at `min-width: 1024px` and ignores zero-size cards. After the fix at 375×812: card 327–796 (fits, `max-height` 469px, card scroll reaches the last item); at 430×932: card 327–912 (fits).
- **Search:** typing `Telegram`, opening results, clicking `Telegram New Car Request` on `/manual/telegram-bot` lands on `/manual/telegram-new-car-request`; the drawer closes, the page scrolls to the content (scrollY 343), and `Telegram` is highlighted in the title. Search results card fits the viewport (12–368 at 390px).
- **Image lightbox:** tapping the first screenshot opens the lightbox (dialog 0–380 × 0–844 at 390px; image 348×210 inside viewport, natural 497×301). Escape closes it.
- **Figures on phones:** a chosen-width figure now goes full width under 768px (`index.css`: `.rich-content figure[style*="width"] { width: 100% !important; }`), so centred 60% screenshots stay readable on phones (322px wide at 390px, 362px at 430px instead of 193px). Desktop keeps 60% (546px at 1366px).
- **Desktop regression check (1366×700, fresh load):** TOC sticky card 251–688 (`max-height` 437px), rail y 69–700 at scroll 300 and at page bottom (1673), figures 546px.

### 9.3 Image alt text and caption fields

- `frontend/src/components/TiptapEditor.tsx`: the **Edit image** panel now has an **Alt text** input (max 200 chars) above **Caption (below)**; changing it updates the `alt` attribute of the selected image in the editor. Caption (below) and Text above image fields already existed and still show the saved values.
- Checked in the editor on `/manual/telegram-new-car-request`: panel fields = Width, Height (px), Alt text, Caption (below), Text above image. Alt changed to `Telegram New Car Request - Date field` and the editor `<img alt>` updated. Editor closed with **Discard**; the database row still has `alt="image.png"` (no save occurred).
- Reader/lightbox already use the image `alt` text; upload/paste keeps using the file name as the initial alt until the editor changes it.

## 10. P2 backlog — polish and workflow (Testing :8030)

Production `:80` was not touched (build still `513aac2`). Testing `:8030` runs build `26749d3` label with the uncommitted working tree deployed. `meeting-room-request` remains **blocked** (still absent from the Testing DB; Production read-only check only).

### 10.1 P2 #5 Reader polish — done (verified earlier)

- Rail at page bottom reaches y 69–700 (app bar height 69); TOC sticky card 251–688 at 1366×700, `max-height` 437px sticky vs 383px normal (old card left 66px and only 383/634px). No change needed in this pass.

### 10.2 P2 #6 Stale page review workflow — done

- **DB / backend:** new Prisma migration `20270101120000_manual_last_checked_by` adds `manual_sections.lastCheckedByName TEXT`. Applied on Testing (`information_schema.columns` shows the column, `_prisma_migrations` shows the migration after `20261218150000_asset_attachments`).
- `backend/src/manual/manual.service.ts`: `ManualPage`, `getBySlug`, `listAll`, save path (`dto.markChecked`) and `markChecked()` now store and return `lastCheckedByName: actor.username`; `MANUAL_SECTION_CHECKED` audit old/new values include the reviewer. Return shape: `{ ok, slug, lastCheckedAt, lastCheckedByName }`.
- `frontend/src/pages/ManualManage.tsx`: filter chips `All / Published / Stale / မစစ်ရသေးပါ / ၆ လကျော်`; sort select `Tree order / Oldest check first / Newest check first` (sort applies to chapters and child pages, ties keep tree order); every chapter and page row shows last reviewed date + reviewer (`name · date`) or `မစစ်ရသေးပါ`; new **Review reminders** card shows counts (never / older than 6 months / total), an expandable list (oldest first) with `Edit` and `✓ Mark reviewed` buttons and a shortcut button that sets the filter to `stale`.
- `frontend/src/pages/Manual.tsx`: footer after `Mark reviewed` now shows the reviewer returned by the API.
- **Checked on Testing (1366×700):** reminders card showed `မစစ်ရသေးပါ 16 · ၆ လကျော်ပြီ 0 — စုစုပေါင်း 16`, 16 list items, 5 filter chips, 3 sort options. On test page `zz-sticky-footer-check`: clicked `✓ Mark reviewed` → reminder count 16→15, item left the list, DB got `lastCheckedAt=2027-01-01 06:36:36+00`, `lastCheckedByName=sysadmin`. Temporarily set that test row to 200 days old + `Test Reviewer`: card showed `မစစ်ရသေးပါ 15 · ၆ လကျော်ပြီ 1 — စုစုပေါင်း 16`; `၆ လကျော်` filter showed the row with `Stale` + `Test Reviewer` + `15 Jun 2026` + `(၆ လ ကျော်ပြီ)`; sort oldest moved it last, newest moved it first, tree order restored. Test row reset to `lastCheckedAt=NULL, lastCheckedByName=NULL` afterwards (no content changed).

### 10.3 P2 #7 Print / PDF — print CSS and print portal fixed; PDF not physically printed in preview

- `Manual.tsx`: print-all book now mounts with `createPortal(..., document.body)` as `.manual-print-book`, so the print output does not include the app bar, sidebar or reader page.
- `index.css` `@media print`: `body:has(.manual-print-book) > #root { display:none }`, book `display:block`, html/body height auto + overflow visible; cover `break-after: page`; each `.manual-print-page` `break-before: page`; headings `break-after: avoid`; paragraphs `orphans/widows: 3`; figures `float:none`, `width:auto`, `max-width:100%`, `break-inside: avoid` (photo + caption stay together), images `max-width:100%; height:auto`, `figcaption { break-before: avoid }`; tables `border-collapse: collapse`, `thead { display: table-header-group }` (header repeats every page), `tfoot` footer group, `tr { break-inside: avoid }`, cell borders. Existing `@page { @bottom-center { content: counter(page); } }` kept for page numbers.
- **Checked on Testing:** clicked `Print / PDF` with `window.print` stubbed → portal `.manual-print-book` is a direct child of `<body>`, computed screen display `none`, 18 `.manual-print-page` elements + cover, first page heading `နိဒါန်း`, 17 images, tables present, 19 print rules loaded, `window.print` called once.
- **Not verified:** actual printed/PDF pages (page breaks, repeated table headers, page-number rendering). The preview has no print dialog, so run Print → Save as PDF in Chrome/Edge and check. Chromium support for CSS `@page` margin boxes (`@bottom-center`) is version dependent; if page numbers do not show, use the browser's header/footer page-number option.

### 10.4 P2 #8 Edit image panel docked on desktop — done

- `index.css` (`@media (min-width: 1280px)`): when `.word-photo` is open, `.word-canvas` gets `padding-right: 304px`, `.word-paper` width becomes `min(var(--reader-card-width, 1020px), calc(100vw - 340px))`, and `.word-float.word-photo` becomes a fixed right-side column: `left:auto`, `top:115px` (8px below the ribbon, which ends at y 107), `right:12px`, `bottom:12px`, `width:288px`, `max-height:none`, `overflow:auto`. Below 1280px the old floating placement in `TiptapEditor.tsx` is unchanged.
- **Checked on Testing:** at 1366×700 fresh load + Edit + click first image → panel rect `1056–1344 × 115–688` (288×573), paper `35–1003`, ribbon `0–1341 × 64–107`, overlap with figures 0, overlap with ribbon 0, panel does not need internal scroll. At 1280×700 → panel `970–1258 × 115–688`, paper `35–917`, gap 53px, overlap 0. Editor closed without saving; DB content unchanged.

### 10.5 Working tree state (uncommitted)

- Modified: `backend/prisma/schema.prisma`, `backend/src/manual/manual.service.ts`, `frontend/src/pages/Manual.tsx`, `frontend/src/pages/ManualManage.tsx`, `frontend/src/index.css`, `frontend/src/components/TiptapEditor.tsx` (alt text + earlier image panel changes), `docs/USER_MANUAL_LAYOUT_TELEGRAM_TREE_IMAGE_EDIT_PLAN.md`, plus noise `frontend/tsconfig.tsbuildinfo`.
- Untracked: `backend/prisma/migrations/20270101120000_manual_last_checked_by/`; pre-existing untracked docs/scripts were left alone.
- No commit or push was made. Backups from earlier layout pass remain in `/tmp/manual-tg-newcar-backup.html` and `/tmp/manual-tg-newcar-row-backup.json` on the server.

## 11. P3 ideas — implemented and checked (Testing :8030)

All five P3 ideas from section 7 are now implemented on Testing. Production `:80` was not touched (still build `513aac2`). No new Prisma migration or table was needed: views and searches are stored as `USER_MANUAL` audit rows (`MANUAL_PAGE_VIEWED`, `MANUAL_SEARCH`).

### 11.1 P3 #9 Copy link to this heading

- `frontend/src/components/ManualBody.tsx`: optional `copyHeadingSlug` prop adds a small `🔗` button (`heading-copy-link`) to every `h2`/`h3` after the existing stable id is set. Click copies `location.origin + /manual/<slug>?h=<heading-id>` (URL-encoded, Myanmar safe), shows `✓` for 1.5 s and a toast.
- `frontend/src/pages/Manual.tsx`: deep-link effect reads `?h=` from the query string (and keeps the old hash form), and repeats the jump after images load (timers 150/400/900 ms + `img` load listeners) because ticket images above the heading change layout after first paint.
- `frontend/src/index.css`: `.heading-copy-link` styling (subtle by default, full opacity on heading hover/focus, always visible on touch, hidden in print).
- **Checked on Testing:** `/manual/telegram-bot` has heading id `ams-account-နှင့်-ချိတ်ဆက်ခြင်း` with one `🔗` button; stub clipboard captured `http://192.168.100.117:8030/manual/telegram-bot?h=ams-account-%E1%80%94...` and the button changed to `✓`. Opening that URL fresh landed with heading top `251px` (exactly below the sticky header), scrollY 823. `/manual/telegram-new-car-request` has no h2/h3 (only figures), so no buttons there (expected).

### 11.2 P3 #10 Manual insights

- `backend/src/manual/manual.service.ts` + controller: `search(q, actor)` logs `MANUAL_SEARCH` with `{ query, resultCount }`; new `POST /manual/sections/:slug/view` logs `MANUAL_PAGE_VIEWED` with `{ slug, titleEn }`; new `GET /manual/manage/insights` returns `topViewed`, `zeroResultSearches` (aggregated from the latest 3000 search rows, lower-cased, count sorted), `searchesTotal`, and `feedback` (`helpful`, `notHelpful`, `comments`, `issuePages` with status `Needs attention` / `Helpful` / `Mixed`). Everything degrades to empty lists if the audit model is unavailable.
- `frontend/src/pages/Manual.tsx`: posts a view once per page mount for published pages only (draft previews and print-all fetches do not count).
- `frontend/src/pages/ManualManage.tsx`: new **Manual insights** card (with ↻ Refresh and collapse) showing three columns: top viewed pages (links to the reader), zero-result searches, and feedback status per page; clicking a page opens its feedback modal.
- **Checked on Testing:** searching `zzznotfound` showed 0 results and wrote audit row `{"query": "zzznotfound", "resultCount": 0}`; opening `telegram-new-car-request`, `introduction`, `telegram-bot` wrote view rows. Manage insights card showed `Telegram Bot ချိတ်ဆက်ခြင်း 2`, `နိဒါန်း 1`, `Telegram New Car Request 1`; zero-result list `“zzznotfound” × 1` and `Recent searches logged: 1`; feedback `👍 1 👎 1 💬 comments 1` with `နိဒါန်း 👍0 👎1 Needs attention` and `Telegram Bot ချိတ်ဆက်ခြင်း 👍1 👎0 Helpful`.

### 11.3 P3 #11 Previous / Next page and related pages

- Previous / Next already existed at the bottom of the reader (plus `←`/`→` shortcuts); this pass added a **ဆက်စပ်စာမျက်နှာများ** block above it. Related links come from the existing TOC tree (parent chapter, current page's children, siblings; current/prev/next excluded; max 6) — no API change.
- **Checked on Testing:** `/manual/telegram-new-car-request` shows related `ကားတောင်းခံခြင်း` with prev/next `← ရုံးချုပ်ပြန်တောင်းခံခြင်း` / `Cover Page →`; `/manual/telegram-bot` shows 6 related links; `/manual/introduction` shows children + sibling chapters.

### 11.4 P3 #12 Version diff view in History

- `backend/src/manual/manual.controller.ts` + service: new `GET /manual/manage/sections/:slug/versions/:versionId` returns `{ id, titleEn, titleMm, status, savedByName, createdAt, bodyHtml }` (no change to list/restore endpoints).
- `frontend/src/components/ManualEditor.tsx`: each History row now has a **Diff** button. It loads that version, converts old and current editor HTML to text lines (headings keep `##`/`###`, list items `•`, captions/paragraphs lines), and shows an LCS line diff: removed lines red `-`, added lines green `+`, unchanged lines gray. Title/status changes are shown separately. Restore/Delete buttons are unchanged.
- **Checked on Testing:** History on `Test Photo Source` showed 23 version rows with 23 Diff buttons. Newest versions showed `No text changes between this version and the current editor content.`; version `20 Dec 2026, 21:29:46` showed one added green line `+ arng`. Editor closed with **Discard**; no save and no DB change.

### 11.5 P3 #13 Image upload size check and auto-compress

- `frontend/src/components/ManualEditor.tsx`: `uploadImage` now runs `compressImageFile(file)` before the existing screenshot upload. It rejects non-images and files over 25 MB, skips SVG/GIF (5 MB limit), resizes images over 1600 px or heavier than 300 KB on a canvas, encodes WebP (JPEG fallback) with a 4-step quality loop targeting <= 450 KB, rejects if still over 5 MB, and toasts the before/after size. The server's existing 5 MB Multer limit is unchanged as a second guard.
- **Checked on Testing:** in the editor, a synthetic 2400×1600 PNG of 3,520,394 bytes was passed through the hidden file input. With the upload request intercepted (no real server write), the FormData file was `big-test.webp`, type `image/webp`, size 78,520 bytes (~98% smaller). Editor closed with **Discard**; no attachment row and no page save. The real upload route was already verified earlier and receives the same FormData with the compressed file.

### 11.6 Working tree state (P3 pass)

- Additional modified files this pass: `backend/src/manual/manual.controller.ts`, `frontend/src/components/ManualBody.tsx`, `frontend/src/components/ManualEditor.tsx`, `frontend/src/pages/Manual.tsx`, `frontend/src/pages/ManualManage.tsx`, `frontend/src/index.css`, plus P2 files from section 10. No new migration for P3.
- No commit or push was made. `meeting-room-request` remains blocked (still absent from Testing DB).

## 12. Editor top bar and ribbon review (red-boxed screenshot, `/manual/back-to-head-office`)

Reviewed from the user's screenshot (red boxes around the `.word-appbar` action cluster and the whole `.word-ribbon`) and checked live on Testing `:8030` at `/manual/back-to-head-office`, editor open, 1366×700 and 900×700. No code was changed in this pass; editor opened and closed without save (DB unchanged).

### 12.1 What the red-boxed areas contain

- **Top app bar (right side):** theme toggle `☾`, page info `⚙`, `🕘 History`, `📷 7/20`, `👁 Preview`, `↻ Reload`, `⬇ Download`, `▣ Save`, close `×`. Left side (not boxed) has the `A` logo and the Myanmar title input.
- **Ribbon:** undo/redo; Paragraph style select; Font size select; B / I / U / S; text color `A`; highlight `ab`; clear formatting `T`; bullet list; numbered list; quote; align left/center/right/justify; `🔗 Link`; `▦ Table`; `▣ Image`; Help `?` at the far right.
- **Measured at 1366×700:** appbar 0–54, title input 54–689, actions 699–1342 (no horizontal overflow); alerts strip 54–64; ribbon 64–107 (43px, single row); paper starts y 125; status bar 666–700. Appbar + ribbon take 107px of the 700px viewport (about 15%).
- **Measured at 900×700:** appbar still fits on one row (title shrinks to 169px); ribbon wraps to 2 rows (64–139, 75px tall); paper starts y 157. No horizontal overflow without unsaved changes.

### 12.2 What works well

- All controls have a hover tooltip (`title`), disabled states are visible (Redo disabled when clean), and the ribbon is sticky inside the scroll area so it stays visible while scrolling a long page.
- Paragraph style and Font size are labelled native selects; alignment buttons have SVG icons; Link/Table/Image keep text labels; Help sits apart at the right edge.
- `● Saved` status and word/character count are visible in the bottom status bar. History, Preview, theme and page info toggles open/close without errors.
- At 900px the ribbon wraps cleanly instead of overflowing.

### 12.3 Issues found (check results)

1. **Save looks ready even when nothing changed.** Measured clean state: status is `● Saved`, but the Save button is enabled (`disabled=false`) and uses the same primary teal style. A click saves/updates again and can create a needless version/audit row.
2. **`📷 7/20` looks like a button but does nothing.** It is a `<span>` with the same border/height as the other appbar buttons; CSS cursor is `default`; clicking it has no action. The count comes from `section._count.attachments` loaded once, so it does not update after a new image upload, and there is no warning/disable state at 20/20.
3. **History has no open state and can open off-screen.** The History button has no active style, `aria-pressed` or `aria-expanded` while open. The Version history panel renders at the top of `.word-main`; if the editor is scrolled down a long page, clicking History opens the panel above the viewport without scrolling to it.
4. **Confusing toolbar icons.** Strike uses the letter `S`, while Clear formatting uses `T` drawn with a strikethrough (the usual strike symbol). Image uses `▣`, the same glyph as Save. Emoji glyphs (`🕘`, `👁`, `↻`, `⬇`) mix with text symbols (`☾`, `⚙`, `▩`, `•≡`, `❝`) and render differently by OS/browser.
5. **Icon-only controls lack `aria-label`.** Undo/Redo, B/I/U/S, Clear formatting, bullet/numbered/quote, alignment, theme and close rely on `title` only. With button text like `B` or `↶`, the accessible name is just that character; screen readers do not hear “Bold” or “Undo”. Toggles also lack `aria-pressed`/`aria-expanded` (theme, page info, History, Preview).
6. **Gear `⚙` means app settings, but opens page info.** It shows English title / Status / Slug only. The icon misleads users looking for page settings.
7. **Reload wording/state.** Button label `Reload` with tooltip “Reload last saved”; when dirty it opens a confirm dialog. It is not disabled when clean, so clicking it when already saved does nothing visible.
8. **Close on a dirty page arms an inline `Discard` button in the app bar.** This adds another button to the already full action row. CSS wraps/hides labels only at `max-width: 760px`, so around 761–850px wide a dirty `Discard` button can squeeze the title or overflow the single row (900px clean was measured OK; dirty width is a risk from CSS).
9. **Empty alerts strip adds a 10px blank band** between the app bar and ribbon (`.word-alerts` always renders with top padding even when there is no alert).
10. **Density at 700px height.** Two bars (107px) plus status bar (34px) leave ~559px for the paper; at 900px the wrapped ribbon adds 32px. Acceptable, but a compact mode or grouping secondary actions would give more writing space on small laptops.

### 12.4 Suggestions (prioritized)

**High priority (small CSS/JSX changes, low risk):**
- Disable Save when `!dirty && !conflict` (keep it primary teal only when dirty; show check/`Saved` once clean). Avoid redundant saves/versions.
- Make `7/20` interactive or clearly informational: click opens a small “Screenshots on this page” list (with attachment names and cleanup), update the count when an upload finishes, and show a warning/disable Image upload at 20/20. If it stays passive, style it as a muted pill (no button border, no hover).
- Give History an `is-on`/active style and `aria-expanded`, and scroll the Version history panel into view when opened (or show History/Diff in a right side drawer/modal so the paper does not jump).
- Fix icon meanings: use a strikethrough symbol (e.g. `S̶`) for Strike, and an eraser/`Tx` for Clear formatting; use a picture icon (not `▣`) for Image so it does not match Save.
- Add `aria-label` to every icon-only button (e.g. “Bold (Ctrl+B)”,”Undo (Ctrl+Z)”,”Align center”, “Close editor”), `aria-pressed` to toggles (B/I/U/S, lists, alignment, theme, Preview, History), and `aria-expanded` to page info/History/Help.
- Change page info `⚙` to `ℹ` + label `Info` (or `Page info`) so it is not confused with settings; disable Reload when clean or give it a visible “nothing to reload” tooltip.

**Medium priority:**
- On dirty Close, open the existing confirm dialog directly instead of inserting a `Discard` button in the app bar; or keep Discard in the amber unsaved banner. Raise the responsive wrap breakpoint (around 1000px) or move secondary actions (Download, Reload, theme) into a `⋯` overflow menu so the title never squeezes.
- Render the `.word-alerts` wrapper only when an alert/draft/legacy banner exists, removing the 10px empty band.
- Consider a compact-height option (hide text labels on Download/Reload/Preview at short viewports) to return space to the paper on 700px screens.

**Low priority:**
- Use one consistent SVG icon set for appbar and ribbon instead of mixed emoji/Unicode characters; keep text labels for Link/Table/Image if space allows, or move all three into an Insert dropdown on narrow screens.

### 12.5 Notes

- Recording only: no UI code was changed for this review. If approved, the High priority items can be done in one small pass on Testing `:8030` (Production `:80` remains untouched).

## 13. Section 12.4 High-priority editor fixes — implemented and checked (Testing :8030)

Implemented all High-priority items from section 12.4 and deployed to Testing `:8030` (deploy gate passed, ferry E2E 36 passed). Production `:80` was not touched (still `513aac2`). Checked on `/manual/back-to-head-office` at 1366×700; editor opened and closed with Discard/no save; DB content unchanged. No migration was added.

### 13.1 Save button and Reload state

- `frontend/src/components/ManualEditor.tsx`: Save is disabled when clean (`!dirty`, except confirmed legacy pages that still need one save). Clean state shows a muted `✓ Saved` button (`word-save is-clean`, title `All changes saved`); dirty state shows the teal `Save` button. `save()` also returns early when clean, so Ctrl+S cannot create a needless save/version/audit row.
- Reload is disabled when clean with title `Nothing to reload — current content is saved`; it becomes enabled when dirty/conflict/draft-restored.
- **Checked:** clean load → Save `✓ Saved`, `disabled=true`, class `word-save is-clean`; Reload `disabled=true`. After changing the title → Save `Save`, enabled, Reload enabled, status `● Unsaved changes — press Save to update Live`. Closed with × then Discard; DB title/status unchanged.

### 13.2 Screenshots `7/20` panel, live count, and 20/20 guard

- Backend: `GET /manual/manage/sections/:slug/screenshots` returns `{ id, filename, mimeType, size, createdAt, used }` (used = attachment id appears in the page bodyHtml/bodyJson). `DELETE /manual/manage/sections/:slug/screenshots/:attachmentId` removes only unused screenshots; used ones return 400 `This screenshot is still used on the page. Remove it from the page content first.` `attachments.service.remove` now lets `manual.manage` holders remove manual screenshots (not only the uploader).
- Frontend: `📷 7/20` is now a real button with `aria-expanded`/`aria-pressed` and active style. Clicking opens a fixed panel (`word-shot-panel`, 340px wide, right side under appbar) listing filename, size, `In use on page` / `Unused`, and a Remove button (disabled `In use` for embedded screenshots). The count state increments after upload and updates from the list; it no longer relies only on the initial `_count`.
- Limit: `uploadImage` refuses at 20/20 (`A manual page is limited to 20 screenshots. Remove an unused screenshot first.`), the panel shows a limit warning at 20/20, and `TiptapEditor` disables the `🖼 Image` upload control and paste-insert with `aria-disabled` + an error toast when `imageDisabled` is true.
- **Checked:** clicking `7/20` opened the panel at rect `1002–1342 × 60–440` with header `Screenshots on this page (7/20)` and 7 rows: 2 `Unused` with enabled Remove, 5 `In use on page` with disabled `In use` and tooltip “Still used in the page body — remove it from the content first”. API list returned 200 (7 rows: 5 used, 2 unused); DELETE on a used screenshot returned 400 with the guard message (nothing deleted). A stubbed upload of a 459-byte PNG (below compression threshold) changed the appbar count `7/20` → `8/20`; editor closed with Discard, no server upload/save. The 20/20 visual state/disable was not reached live (page has 7/20); it is guarded in code. Unused real screenshots were not deleted in testing.

### 13.3 History active state and scroll-into-view

- History button gets `is-on` when open plus `aria-expanded`/`aria-pressed`; `loadVersions` scrolls the version panel into view (`scrollIntoView({ block: 'nearest', behavior: 'smooth' })` after render) so it is visible even when the editor was scrolled down.
- **Checked:** scrolled `.word-main` down, clicked History → button class `word-abtn is-on`, `aria-expanded=true`, `aria-pressed=true`; version panel rect `247–1095 × 54–165` (visible in the viewport) and scroll moved so the panel is shown.

### 13.4 Icon meanings and wording

- Ribbon Strike now uses `S` with strikethrough (`word-strike-t`); Clear formatting uses `Tx` (`word-clear-t`); Image uses `🖼 Image` instead of `▣`; Save shows `Save` / `✓ Saved` (no `▣` glyph shared with Image).
- Page info button changed from `⚙` to `ℹ Info` (visible label) and keeps title `Page info (English title / Status / Slug)`.
- **Checked:** ribbon buttons show `S` (struck), `Tx`, `🖼 Image`; appbar shows `ℹ Info` (56px wide); at 1366×700 appbar still fits with no overflow (actions 670–1342, title input 54–660 = 606px, appbar scrollWidth = clientWidth = 1356).

### 13.5 Accessibility labels and states

- Appbar: theme button `aria-label` “Switch to dark/light theme” + `aria-pressed`; page info `aria-label="Page info"` + `aria-expanded`/`aria-pressed`; History `aria-expanded`/`aria-pressed`; Preview already had `aria-pressed`; Close `aria-label="Close editor"`; reload title/disabled state above.
- Ribbon: `btn()` helper now adds `aria-label` from the action title and `aria-pressed` only for toggle buttons (non-toggles pass `null`). Verified: Undo `aria-label="Undo (Ctrl+Z)"`, Bold `aria-label="Bold (Ctrl+B)"` with `aria-pressed="false"`, Italic/Underline/Strike/lists/quote/alignment/Link have full action names and pressed states; Text color and Highlight color have `aria-expanded` + `aria-pressed`; Help has `aria-expanded` + `aria-pressed`.
- **Checked:** queried all ribbon buttons — every icon-only button has a full action `aria-label`; toggle buttons report `aria-pressed="true|false"`; non-toggles (Undo, Redo, Clear formatting, Insert table) have no `aria-pressed`. Clean reload button title verified; theme label verified.

### 13.6 What remains from section 12.4

- Medium/low items are still open backlog: dirty Close still arms inline `Discard` (close confirm dialog not changed), responsive wrap breakpoint ~1000px / `⋯` overflow menu not added, empty `.word-alerts` 10px band still exists, compact-height mode and full SVG icon replacement not done. (Status at section 13 time; Medium items are completed in section 15; Low items remain.)
- Working tree additions this pass: `backend/src/manual/manual.service.ts`, `backend/src/manual/manual.controller.ts`, `backend/src/attachments/attachments.service.ts`, `frontend/src/components/ManualEditor.tsx`, `frontend/src/components/TiptapEditor.tsx`, `frontend/src/index.css`. No commit/push was made at that time (superseded by section 14).

## 14. Section 13 follow-up — unused screenshot Remove end-to-end test, fresh-eyes review, fixes and commit

### 14.1 End-to-end test with test files and cleanup

Baseline on Testing `/manual/back-to-head-office`: 7 attachments on the page (all `filename=image.png`), backend uploads folder 89 files. Test images were generated as synthetic PNG files in the browser canvas; no test file was added to the project.

- **Test 1 — `zz-remove-test.png`:** uploaded via `POST /api/manual/manage/sections/back-to-head-office/screenshot` → 201, id `683fc142-7056-4ef9-a131-462fa4e53ea2`, 2463 bytes, storedName `6e184c63-c8f4-4799-9c6b-d542e5ec9a1e.png`. Editor appbar showed `📷 8/20`; opening `7/20` showed 8 rows including `zz-remove-test.png` / `2 KB · Unused` / enabled `Remove`. Clicked Remove → row gone, panel 7 rows, appbar `📷 7/20`; editor closed clean. Server after: page attachments 7, test id count 0, filename count 0, uploads folder 89 files, stored file absent, `ATTACHMENT_DELETED` audit row present.
- **Test 2 — `zz-remove2.png`:** audit log shows `ATTACHMENT_UPLOADED` at 07:43:15 and `ATTACHMENT_DELETED` at 07:43:22 (the long combined preview evaluation hit the 10 s limit before returning details, but the flow completed and cleaned the test file). Server after: filename count 0, uploads folder 89 files.
- **Test 3 — `zz-remove3.png` (after the confirm-dialog fresh-eyes fix):** upload 201, id `664d3216-6430-4ad8-9e4a-42d8a7ab712b`; editor `📷 8/20`; panel row `zz-remove3.png` / `1 KB · Unused` / enabled `Remove`. Clicked Remove → dialog showed `Remove “zz-remove3.png”?` / `Delete this unused screenshot file? This cannot be undone.` / `Cancel` / `Remove screenshot`. Clicked **Cancel** → dialog closed, row stayed. Clicked Remove again → **Remove screenshot** → row gone, dialog gone, panel 7 rows, appbar `📷 7/20`; editor closed clean. Server after: page attachments 7, test ids count 0, `filename LIKE 'zz-%'` count 0, uploads folder 89 files (baseline), audit `ATTACHMENT_DELETED` oldValue = `{ filename: "zz-remove3.png", manualSectionId: "08e639ab-05ed-434e-833d-6a1ddae001a9", ... }`.

All test attachments and files were removed; the test page is back to its baseline 7 attachments / 89 upload files.

### 14.2 Fresh-eyes review findings and fixes

1. **Bug (fixed) — unsaved in-editor image could be deleted.** A newly uploaded image inserted into the unsaved editor body was listed as `Unused` with an enabled Remove button, because backend `used` checks only the saved `bodyHtml`/`bodyJson`. Removing it would delete the file while it was still on the editor paper; a later save would leave a broken image. Fix in `ManualEditor.tsx`: panel computes `usedNow = s.used || body.includes(id) || JSON.stringify(bodyJson).includes(id)`, shows `In use` and disables Remove; `removeScreenshot()` also refuses if the current editor body contains the id. Verified with `zz-unsaved2.png`: upload via the editor file input → `📷 8/20`, panel row `1 KB · In use on page`, button `In use` disabled, tooltip “Still used on the page — remove it from the page content first”. Closed with Discard; test attachment cleaned with API DELETE 200 after discard.
2. **Safety (fixed) — Remove deleted immediately without confirmation.** Added `ConfirmDialog` `Remove “<filename>”?` with description “Delete this unused screenshot file? This cannot be undone.” and danger button `Remove screenshot`; Cancel/Close keeps the file. Verified Cancel and confirm paths in Test 3.
3. **Accessibility (fixed) — Escape did not close the screenshot panel.** Added a keydown listener while `screenshotsOpen`; verified `Escape` closes the panel (button/aria state resets).
4. **Audit completeness (fixed) — `ATTACHMENT_DELETED` oldValue lacked the manual section link.** Added `manualSectionId` to the removed-attachment audit oldValue; verified in latest audit row.
5. **Static check (fixed) — `git diff --check` found an extra blank line at EOF in `frontend/src/index.css`.** Removed before commit.
6. **Reviewed and OK:** Save clean/dirty state + Ctrl+S early return; Reload disabled/title; History active style, aria and scroll-into-view; `ℹ Info` label; ribbon Strike/Clear/Image icons and aria labels/pressed states; screenshot panel position at 1366×700; manual endpoints gated by `manual.manage` in both controller and `attachments.service.remove`; backend `used` mapping; count sync on load/upload/delete.
7. **Still open / not live-tested:** 20/20 limit visual state and disabled Image button (code guard only; test page has 7/20 and no 20-file fixture was created); screenshot panel does not close on outside click (Esc, × and the 7/20 button close it); existing page screenshots are all named `image.png` (thumbnails or unique labels would help later); Medium/Low items from section 12.4 remain backlog at section 14 time (Medium items are completed in section 15; Low items remain).

### 14.3 Completion

- Deployed to Testing `:8030` with deploy gate pass (ferry live E2E 36 passed). Production `:80` untouched (build `513aac2`).
- All completed Manual work (sections 10–14: P2 stale workflow/print/dock, P3 heading link/insights/related/diff/compress, section 12.4 High-priority editor fixes, section 14 screenshot remove fixes, migration + plan doc) committed and pushed to `origin/main`; `frontend/tsconfig.tsbuildinfo` and pre-existing unrelated untracked docs/scripts were not committed. Testing build hash verified after deploy.
- Main implementation commit: `ba09c2d feat(manual): complete P2/P3 manual work and editor top-bar fixes` (12 files, includes migration `20270101120000_manual_last_checked_by`). This section 14 record is in the follow-up docs commit on `origin/main`.

## 15. Section 12.4 Medium priority items — implemented and checked (Testing :8030)

Implemented all three Medium items from section 12.4 and deployed to Testing `:8030` (deploy gate passed, ferry live E2E 36 passed). Production `:80` was not touched (still `513aac2`). No database or backend change; no migration. Changed files: `frontend/src/components/ManualEditor.tsx`, `frontend/src/index.css`, and this plan doc. Testing currently runs the working tree on HEAD `e973b7b` (not committed/pushed in this pass).

### 15.1 Dirty Close — confirm dialog instead of inline Discard

- Removed the `discardArmed` state and the inline appbar `Discard` danger button. Closing a dirty editor now opens the existing `ConfirmDialog` directly: title `Close without saving?`, description `Unsaved changes (draft HH:MM) will be lost. Close the editor anyway?`, buttons `Cancel` / `Discard and close` (danger). New `confirmClose` state and `discardAndClose()` clear the save queue, remove the local draft, set dirty false and close the editor.
- Verified on `/manual/back-to-head-office` at 1366×700: edited title → Save button showed `Save` (dirty), 1 amber `.word-alerts` status panel, appbar danger buttons `[]`; clicking `×` showed dialog `Close without saving? | Unsaved changes (draft 02:28 PM) will be lost. Close the editor anyway? | Cancel | Discard and close`. Cancel → dialog gone, editor open, Save still `Save`; `×` again → `Discard and close` → editor closed, draft keys `[]`; the page was not saved (DB untouched).
- Deploy typecheck caught a leftover `setDiscardArmed(false)` in the dirty effect (TS2304); removed it and redeployed successfully.

### 15.2 Responsive breakpoint / `⋯` overflow menu

- Added class `word-appbar-secondary` to the Theme, Reload and Download buttons. At `≤1100px` CSS hides those three and shows a `⋯ More` button (`.word-more-wrap` / `.word-more-btn`) with a `role="menu"` popup (`.word-more-menu`): items `Switch to dark/light theme`, `Reload` (disabled when clean with the same title), `Download HTML`. The menu closes on outside mousedown, Escape, an action, or the button; `aria-haspopup="menu"` and `aria-expanded` update. Above 1100px More is hidden and the three secondary buttons show as before. The existing `≤760px` wrap and text-hide rules still work; menu item labels stay visible.
- Verified at 1366×700: appbar height 54, no overflow, title width 606px, secondary displays `[flex, flex, flex]`, More `none`.
- Verified at 1000×700: appbar height 54, no overflow, title width 390px, secondary displays `[none, none, none]`, More `flex`, actions rect `454–976` inside the 1000px viewport. Menu opened with `role=menu`, rect `648–848 × 50–164` (in viewport), items `☾ Switch to dark theme`, `↻ Reload` (disabled clean), `⬇ Download HTML`. Outside mousedown closed it; reopened + Escape closed it; reopened + theme item turned dark on and closed the menu (`aria-expanded=false`); reopened + light item restored light.
- Verified at 760×700: appbar height 85 (two rows), no appbar or page horizontal overflow, secondary `[none, none, none]`, More `flex`; menu rect `8–208 × 84–198` in viewport, all 3 item labels visible; clean editor closed directly with no confirm.

### 15.3 Empty alerts gap

- Added `showAlerts = !!error || draftRestored || (dirty && !draftRestored) || (legacy && !legacyConfirmed) || !!conflict || showVersions`, and the `.word-alerts` wrapper now renders only when that is true. A clean editor no longer renders the empty wrapper / 10px top band.
- Verified clean at 1366×700: `.word-alerts` count 0 and the first child of `.word-main` is `.word-ribbon` (no blank alerts band). The dirty test showed exactly 1 `.word-alerts` panel with the amber unsaved status; conflict/version/draft alerts still render when present.

### 15.4 What remains from section 12.4

- All section 12.4 items are complete: High in section 13, Medium in sections 15/17; full SVG icon replacement in section 16 and narrow-screen Insert dropdown in section 19 complete the Low priority bullet. No 12.4 backlog remains.
- Commit/push was not done in this pass (not requested); Testing `:8030` was deployed from the working tree on HEAD `e973b7b`. Production `:80` remains on `513aac2`.

## 16. Editor top bar and ribbon toolbar — UI/UX design suggestions and implemented design (Testing :8030)

### 16.1 Design suggestions considered

1. **Quiet grouped toolbars with one icon language (chosen).** Replace mixed emoji/text glyph icons with one 16px stroke SVG set. Put the top-bar buttons into small semantic groups with hairline separators, and put ribbon controls into soft bordered groups. Keep text labels on top-bar actions and on Link/Table/Image, and keep familiar typographic letters for B / I / U / S and color A / ab. Add visible keyboard focus rings. This gives clear hierarchy and a calmer look without hiding commands or adding height.
2. **Icon-only compact top bar with tooltips.** Saves horizontal space, but hides labels users know now, makes discovery harder, and raises the risk of wrong clicks for infrequent actions (Info, History, Reload). Not chosen.
3. **One `Insert / Format` menu or command palette instead of the ribbon.** Looks minimal, but adds clicks to the most frequent actions (bold, lists, align, link, table) and is slower for touch and keyboard use. Not chosen.

Smaller follow-up ideas (not built now): optional compact-height ribbon; a ribbon overflow / more menu on very narrow touch screens; short tooltip labels plus long descriptions on hover.

### 16.2 Implemented

- **New `frontend/src/components/EditorIcons.tsx`:** shared `EditorIcon` component with consistent 24px viewBox / 16px stroke icons: moon, sun, info, history, camera, eye, edit, reload, download, more, close, undo, redo, bullet list, ordered list, quote, link, table, image, help, clear formatting. Icons use `currentColor` and `aria-hidden` so they follow light/dark theme and screen readers use button labels.
- **Top bar (`ManualEditor.tsx`):** removed emoji/text glyphs from action buttons. Top bar is now four `role="group"` clusters with hairline separators: **Page** (Info, History, Screenshots count), **View** (Preview / Back to edit), **File** (Reload, Download, Theme, overflow More), **Save and close** (Save / ✓ Saved, Close). Theme moved beside the file actions so the overflow menu contains theme, reload and download. Overflow menu items now use the same SVG icons. Info/History/Preview labels still hide at ≤760px, and screenshots count `7/20` stays visible.
- **Ribbon (`TiptapEditor.tsx`):** replaced `•≡`, `1≡`, `❝`, `🔗`, `▦`, `🖼`, `?`, `Tx`, `↶`, `↷` with shared SVG icons; B / I / U / S and color A / ab kept as familiar editor marks. Controls are grouped into soft bordered chips: **History** (undo, redo), **Text style** (style, size, B I U S, color, highlight, clear formatting), **Lists and alignment** (bullets, numbers, quote, divider, align left/center/right/justify), **Insert** (Link, Table, Image), and **Help** (pushed right, popup unchanged). Each group has `role="group"` and `aria-label`; Image upload label has `aria-label="Insert image"`; alignment icon strokes now match the other icons.
- **CSS (`index.css`):** added `.word-appbar-group`, `.word-appbar-sep`, `.word-rb-group`, `.word-rb-sep`, `:focus-visible` outlines for top bar, ribbon, menus and screenshot controls; ribbon padding trimmed to 4px so grouped chips only add ~2px height. Mobile ≤760px hides top-bar separators and keeps ribbon groups wrapping cleanly.
- No backend, DB or API change; all existing commands, dialogs, overflow logic and editor behavior preserved.

### 16.3 Verification (Testing :8030)

- **Deploy:** `NO_PULL=1 bash scripts/server/deploy-testing.sh` passed with ferry live E2E 36 passed. Testing build `e973b7b` (working tree); Production `:80` untouched (`513aac2`).
- **1366×700:** editor opened on `/manual/back-to-head-office`; appbar 54px, no overflow, title width 573px, actions `637–1342` (705px), 4 top-bar groups + 3 separators, 9 SVG icons in actions, no emoji glyphs left in action buttons (only text `✓ Saved`). Ribbon height 45px (was 43px), no overflow, 5 groups `History / Text style / Lists and alignment / Insert / Help`; Help card `300×262` at `664–964 × 99–361` in viewport and closes on outside click. Visual screenshot checked: top bar clusters and ribbon chips read cleanly; controls align on one row.
- **1000×700:** appbar 54px, no overflow, title 363px, actions `427–976` (549px), secondary buttons hidden `[none, none, none]`, More visible; ribbon groups fit one row (sum ~955px in 975px ribbon), height 45px, no overflow; Help card in viewport; More menu has 3 SVG items (`Switch to dark theme`, `Reload` disabled clean, `Download HTML`) and closes with Escape. No page horizontal overflow.
- **760×700:** appbar 85px (two rows), no overflow; ribbon wraps to two rows (height 84px), groups at `8–79`, `82–461`, `464–706` on row 1 and Insert `8–212`, Help `215–253` on row 2; no ribbon/page horizontal overflow; More menu `200×114` at `23–223 × 84–198` in viewport with all 3 items; clean editor closed directly with no confirm. Resized back to 1366×700.
- **Tradeoff:** grouping and separators make top-bar actions ~27–33px wider, so title input is ~33px narrower at 1366 and ~27px narrower at 1000; there is still ample title room and no overflow. Ribbon is ~2px taller at desktop; mobile ribbon takes two rows.
- **Changed files (uncommitted):** `frontend/src/components/EditorIcons.tsx` (new), `frontend/src/components/ManualEditor.tsx`, `frontend/src/components/TiptapEditor.tsx`, `frontend/src/index.css`, this plan doc. Commit/push not done in this pass (not requested).

## 17. Section 12.4 Medium priority items — compact-height mode added; all Medium items complete (Testing :8030)

The three Medium items completed in section 15 (dirty Close confirm dialog, ≤1100px `⋯` overflow menu, empty-alerts gap) are joined by the fourth Medium item: **compact-height mode**. All four are now done on Testing `:8030`; Production `:80` was not touched (`513aac2`). No backend/DB change.

### 17.1 Compact-height mode (implemented)

- Added automatic compact-height CSS at `@media (max-height: 760px)` in `frontend/src/index.css`; no extra setting to remember, and tall screens keep the normal size.
- Added class `word-abtn-collapse` to the top-bar Preview, Reload and Download buttons (`ManualEditor.tsx`); in compact mode their text labels hide (icons + tooltips + `aria-label` remain). Info and History labels stay visible.
- Compact sizes: appbar min-height 46px / padding 4px 12px, logo 26px, title 30px / 16px font, action buttons 30px, Save 30px / 13px padding, separators 18px; ribbon padding 3px 8px, group padding 1px / radius 9px, toolbar buttons 28px, selects 28px / 11px font, separator 16px; status bar min-height 28px / padding 3px 12px / 11px font.

### 17.2 Verification (Testing :8030)

- **1366×700 (compact on):** appbar **46px** (was 54), ribbon **39px** (was 45), status bar **28px** (was 34); top UI total 113px vs 133px = **20px more paper height**; paper top **103px** (was 117px). Title width **787px** (was 573px), actions `845–1344` (499px), no appbar/ribbon overflow; Info label visible (`block`), Preview/Reload/Download labels hidden (`none`) with titles `Preview`, `Nothing to reload — current content is saved`, `Download as HTML`; `.word-alerts` count 0.
- **1366×900 (compact off):** appbar 54px, ribbon 45px, status bar 34px; Preview/Reload/Download labels visible (`block`); title 573px; `.word-alerts` count 0.
- **1000×700 (compact + overflow):** appbar 46px, ribbon 39px, title 462px, actions `520–978` (458px), secondary buttons `[none, none, none]`, More visible; no appbar/ribbon/page overflow; More menu `200×114` at `660–860 × 44–158` in viewport with 3 items; Escape closes.
- **760×700 (compact + mobile wrap):** appbar 77px (was 85), ribbon 80px (was 84) in two rows; no appbar/ribbon/page horizontal overflow; ribbon groups at `8–75`, `78–437`, `440–668` (row 1) and `8–200`, `203–239` (row 2). Dirty Close confirm dialog rechecked: `Close without saving? | Unsaved changes (draft 02:57 PM) will be lost. Close the editor anyway? | Cancel | Discard and close`; Cancel keeps editor open, `Discard and close` closes it and clears draft keys `[]`; clean editor closes directly.
- All Medium status: dirty Close confirm dialog (section 15.1, rechecked), ≤1100px `⋯` overflow menu (section 15.2, rechecked at 1000×700 and 760×700), empty alerts wrapper removed (section 15.3, rechecked count 0 at 1366×700/1000×700), compact-height mode (17.1/17.2).
- Deployed to Testing `:8030` with deploy gate pass (ferry live E2E 36 passed). Testing build `e973b7b` (working tree); Production `:80` untouched (`513aac2`). Changed in this pass: `frontend/src/components/ManualEditor.tsx`, `frontend/src/index.css`, plan doc (uncommitted; commit/push not requested).

## 18. Screenshot 20/20 limit state — fixture test and cleanup (Testing :8030)

Tested the full 20/20 screenshot limit on Testing `/manual/back-to-head-office` with synthetic fixture files and cleaned everything back to baseline. No production data touched; no source change was needed for this test.

### 18.1 Fixture setup

- Baseline before test: page attachments **7** (all `image.png`), backend uploads folder **89** files.
- Created **13** synthetic 120×70 PNG fixtures via the real upload route `POST /api/manual/manage/sections/back-to-head-office/screenshot`: `zz-limit-01.png` … `zz-limit-13.png` (all 201; ids kept for cleanup). DB page attachments became **20**; uploads folder became **102** files.
- 21st direct API upload (`zz-limit-21.png`) returned **400** with message `A manual page is limited to 20 screenshots`; no extra row/file (`zz-limit-21.png` count 0), confirming the backend guard too.

### 18.2 20/20 UI state and refusal behavior

- Opened editor at 1366×700 (compact mode): appbar count `20/20`; screenshot panel opened with **20** rows (13 fixture rows, first `zz-limit-01.png` / `1 KB · Unused` / enabled `Remove`), panel `60–480` inside the 700px viewport, list scrollHeight 958 / clientHeight 324. Limit warning visible: `Limit reached (20/20). Remove an unused screenshot before uploading a new one.`
- Ribbon Image upload button: class `word-tb word-upload-btn is-disabled`, opacity `0.35`, cursor `not-allowed`, `aria-disabled="true"`, inner file input `disabled=true`, title `Screenshot limit reached (20/20) — remove an unused screenshot first`.
- **Upload refusal:** set a synthetic `zz-limit-direct.png` file on the disabled file input and dispatched `change` → input stayed `disabled=true`, intercepted `fetch` calls `[]`, count stayed `20/20`, no upload occurred.
- **Paste refusal:** dispatched a synthetic image paste (`zz-limit-paste.png`) into `.ProseMirror` → event default prevented, intercepted `fetch` calls `[]`, no image inserted, count stayed `20/20`; error toast shown: `⚠️ Screenshot limit reached (20/20). Remove an unused screenshot first.` (single toast in repeat check).
- Server after refusal attempts: page attachments still **20**, `zz-limit-%` rows **13**, `zz-limit-21.png` **0**, uploads folder **102** files (no extra file from refused upload/paste).

### 18.3 Cleanup and baseline restoration

- Closed editor clean; deleted all 13 fixture attachments with `DELETE /api/manual/manage/sections/back-to-head-office/screenshots/:attachmentId` (7 + 6, all **200**).
- Final server state: page attachments **7** (baseline), `zz-limit-%` rows **0**, `zz-limit-21.png` **0**, uploads folder **89** files (baseline), no `zz` stored file remains (`grep zz` empty); screenshot list API returned **7** rows with 0 fixture rows.
- Reopened editor: count `7/20`; Image button class `word-tb word-upload-btn`, `aria-disabled="false"`, file input enabled, title `Insert image (paste from clipboard also works)`; closed clean. No test data left.
- Testing `:8030` build `e973b7b` (working tree); Production `:80` untouched (`513aac2`).

## 19. Section 12.4 Low priority — SVG icons/compact-height confirmed; narrow-screen Insert dropdown completes 12.4 (Testing :8030)

### 19.1 Review of remaining Low priority items

- Section 12.4 Low priority bullet: “Use one consistent SVG icon set for appbar and ribbon instead of mixed emoji/Unicode characters; keep text labels for Link/Table/Image if space allows, or move all three into an Insert dropdown on narrow screens.”
- The first parts were already completed: **consistent SVG icon set** in section 16 (`EditorIcons.tsx`, 23 icons including `plus` and `chevronDown` added in this pass) and **compact-height spacing option** in section 17 (automatic `max-height: 760px` mode). Rechecked in this pass: at 1366×700 ribbon height 39px, 16 SVG icons in ribbon, zero emoji/Unicode button texts; Help opens/closes.
- Remaining Low sub-item: narrow-screen Insert dropdown. Wide screens already keep text labels (Link / Table / Image); added an Insert dropdown for narrow screens (`≤820px`) so those three actions do not take three separate buttons when space is tight.

### 19.2 Implemented

- **`EditorIcons.tsx`:** added `plus` and `chevronDown` icons to the shared SVG set.
- **`TiptapEditor.tsx`:** added `insertMenuOpen` state and `imageInputRef` on the existing hidden file input. Insert group now contains:
  - `.word-rb-insert-wide`: the existing Link / Table / Image buttons with labels and SVG icons (shown above 820px).
  - `.word-pop-wrap.word-rb-insert-compact` (`data-insert-menu`): an `Insert` trigger button (`aria-label="Insert"`, `aria-haspopup="menu"`, `aria-expanded`, icon `plus` + text + icon `chevronDown`) that opens a `role="menu"` with SVG items **Link** (opens Add link dialog), **Table** (inserts 3×3 table), **Image** (clicks the hidden file input; disabled with 20/20 title when limit is reached). Menu closes after an action, on outside click, or on Escape; closing on outside click/Escape integrated with existing pop/help handlers.
- **`index.css`:** `.word-rb-insert-wide` inline-flex; `.word-pop-wrap.word-rb-insert-compact` hidden by default, inline-flex at `max-width: 820px`; `.word-rb-menu` absolute below the ribbon, right 8px, min-width 170px, z-index 95 (within viewport at 820 and 760 widths). No backend/DB change.

### 19.3 Verification (Testing :8030)

- **1366×700:** wide Insert display `flex` with buttons Link / Table / Image (`aria-label` `Link add/edit/remove (Ctrl+K)`, `Insert table`, `Insert image`), all SVG icons; compact Insert display `none`; ribbon 39px, no overflow. Ribbon SVG count 16; emoji/Unicode button texts `[]`; Help opens and closes on outside click.
- **820×700:** wide Insert `none`, compact Insert `flex`; trigger rect `672–751 × 51–79` (`Insert`, 2 SVG icons, `aria-haspopup="menu"`, `aria-expanded=false`); ribbon 75px (2 rows because Help wraps), no ribbon/page horizontal overflow. Opened menu: `role=menu`, rect `617–787 × 126–240` inside 820px viewport, items Link / Table / Image (all SVG, enabled). Outside mousedown closed it; reopened + Escape closed it; reopened + **Image** → hidden file input `.click()` called once, menu closed, input enabled; **Link** → `Add link` dialog opened, menu closed, Escape closed dialog; **Table** → 1 table inserted in `.ProseMirror`, menu closed, editor dirty (`Save` + unsaved alert). Closed via ConfirmDialog `Close without saving? | Unsaved changes (draft 03:07 PM) will be lost. Close the editor anyway? | Cancel | Discard and close` → editor closed, draft keys `[]`, page not saved (DB untouched).
- **760×700:** wide Insert `none`; ribbon 80px (2 rows), no ribbon/page overflow; Insert group `8–94`, Help `97–133` on row 2; menu opened with rect `557–727 × 162–276` inside 760px viewport, items Link / Table / Image; Escape closed; clean editor closed directly.
- **Server state after tests:** page attachments 7 (baseline), `zz-%` rows 0, uploads folder 89 files (baseline); no test data left.
- **Deploy:** Testing `:8030` deploy gate passed (ferry live E2E 36 passed). Testing build `e973b7b` (working tree); Production `:80` untouched (`513aac2`).
- **Section 12.4 status:** High (section 13), Medium (sections 15/17), Low (sections 16/19) all complete; compact-height toolbar option follow-up added in section 21; sections 20, 22 and 23 record fresh-eyes reviews and cleanup. Changed files (uncommitted, commit/push not requested): `frontend/src/components/EditorIcons.tsx`, `frontend/src/components/ManualEditor.tsx`, `frontend/src/components/TiptapEditor.tsx`, `frontend/src/index.css`, `frontend/src/components/ConfirmDialog.tsx`, this plan doc.

## 20. Fresh-eyes review — Section 12.4 Medium changes (dirty Close confirm, ≤1100px More menu, empty alerts gap)

Reviewed `ManualEditor.tsx` and `index.css` (plus small shared `ConfirmDialog.tsx` addition) on Testing `:8030`. Found and fixed keyboard/edge-case issues and removed dead CSS; no backend/DB change. Production `:80` untouched (`513aac2`).

### 20.1 Findings and fixes

1. **Ctrl+S could save underneath a confirmation dialog.** Global Ctrl+S still called `save()` while the Close confirm (or any modal) was open; the dialog stayed open and “Discard and close” would then close after a save. Fixed in the Ctrl+S handler: when any `[aria-modal="true"]` dialog is present, prevent the browser shortcut and return without saving. Verified under Close confirm with wrapped `fetch`: `calls []`, dialog stayed open, Save text stayed `Save` (no server write).
2. **Autosave could run while Close confirm was open (DRAFT pages).** Added `if (confirmClose) return;` to the debounced autosave effect and `confirmClose` to its dependencies. Static review fix; not live-tested on a DRAFT page.
3. **Close confirm semantics/label edge.** `ConfirmDialog` gained optional `role?: 'dialog' | 'alertdialog'` (default `dialog`, passed to `ConfirmPanel`); Close confirm now uses `role="alertdialog"`. If dirty clears while the dialog is open (e.g. a pending save finishes), label/variant switch from `Discard and close` (danger) to `Close editor` (primary). Verified: role `alertdialog`, `aria-modal=true`, `aria-label="Close without saving?"`, initial focus on `Cancel` inside dialog, focus trap, Escape closes and restores focus to `Close editor`, Cancel keeps editor open and restores focus, `Discard and close` closes and clears draft keys `[]`.
4. **More menu keyboard/focus accessibility and resize edge.** Added `moreBtnRef`/`moreMenuRef`, `aria-controls="word-more-menu"`, menu `id`, `tabIndex={-1}` on menu items. Opening (click, Enter/Space, ArrowDown/ArrowUp) moves focus to first/last enabled item; ArrowDown/ArrowUp wrap through enabled items only (disabled Reload skipped), Home/End jump; Escape closes and returns focus to trigger; Tab closes menu and returns focus to trigger; item click closes menu and returns focus to trigger; outside click closes without stealing focus. Added resize/matchMedia close when viewport grows past 1100px; max-width safety on both menus. Verified at 1000×700: menu items `Switch to dark theme`, `Reload` (disabled), `Download HTML`; focus nav sequence `Switch to dark theme → Download HTML → Switch to dark theme`, End/Home; Escape closed (expanded false) and focus `More actions`; ArrowDown on trigger opened menu with focus `Switch to dark theme`; Tab closed menu with focus `More actions`; theme item toggled dark then light, closed menu, focus returned to `More actions`; outside click closed. Preview viewport resize does not emit native window events, so resize-close logic was verified by dispatching `resize` at 1200px: expanded false, menu closed (real browsers fire resize/matchMedia). At 375×700: appbar 77px, no appbar/page overflow, More button 34px at 187–221, menu `21–221 × 76–190` in viewport, focus first item, Escape returns focus to `More actions`.
5. **Alerts accessibility.** Added `role="status"` to the draft-restored banner and `role="region" aria-label="Version history"` to the version history panel. Verified clean editor: `.word-alerts` count 0 and `.word-main` first child `.word-ribbon`; History open → alerts count 1 with the region panel; History closed → count 0 again.
6. **Dead CSS removed.** Removed `.word-abtn-danger` (old inline Discard button), `.word-sep` (old ribbon separators), `.word-clear-t` (old `Tx` clear icon); no references remain in `frontend/src` (grep empty) and build typecheck passes.

### 20.2 Verification / deploy

- Deployed to Testing `:8030`; deploy gate passed (ferry live E2E 36 passed). Testing build `e973b7b` (working tree); Production `:80` untouched (`513aac2`).
- Server after review tests: page attachments 7 (baseline), `zz-%` rows 0, uploads folder 89 files (baseline); no page saves from review tests (dirty edits discarded; Ctrl+S blocked under dialog).
- Changed files (uncommitted; commit/push not requested): `frontend/src/components/ConfirmDialog.tsx`, `frontend/src/components/ManualEditor.tsx`, `frontend/src/index.css`, this plan doc.

## 21. Section 12.4 Low priority follow-up — Compact-height toolbar option (Testing :8030)

Section 17 added automatic compact mode at `max-height: 760px` via CSS. This pass turns it into a real user option: users can choose a compact toolbar (more writing space) at any height, and their choice persists.

### 21.1 Implemented

- **`ManualEditor.tsx`:**
  - New `compactToolbar` state. On first load, an explicit saved value wins (`localStorage` key `ams_word_compact_toolbar`: `'1'` compact, `'0'` normal); with no saved value, it defaults to automatic `window.innerHeight <= 760` (same as before).
  - `toggleCompactToolbar()` flips the state and saves `'1'`/`'0'` to `localStorage`.
  - Before the user picks a preference (key absent), a matchMedia `(max-height: 760px)` `change` listener and `window` `resize` listener keep the default in sync with short viewports. After an explicit choice, automatic changes stop.
  - `.word-shell` gets class `is-compact-toolbar` when compact is on.
  - Controls: at width >1100px, an icon button in the appbar File group (`aria-label="Compact toolbar"`, `aria-pressed`, dynamic title; icon `compact`). At width ≤1100px this secondary button is hidden like the other secondary actions, and the **More** menu has a `role="menuitemcheckbox"` item **Compact toolbar** with `aria-checked`, a check icon when on, and the existing keyboard/focus behavior.
- **`EditorIcons.tsx`:** added `compact` (compress-height) and `check` SVG icons (25 icons total).
- **`index.css`:** replaced the `@media (max-height: 760px)` block with `.word-shell.is-compact-toolbar` rules (same compact sizes: appbar 46px, ribbon 39px, status bar 28px, 30px controls, icon-only Preview/Reload/Download). Added `.word-more-check { margin-left: auto }`. Inside `max-width: 760px`, compact rules keep the mobile horizontal paddings (appbar 6px 8px, ribbon 3px 8px, status 3px 10px, buttons 0 8px, save 0 10px).
- No backend/DB change.

### 21.2 Verification (Testing :8030)

- **1366×700 (fresh, no saved preference):** auto compact on load (`is-compact-toolbar` true, `pref null`); appbar 46px, ribbon 39px, status bar 28px, title 753px, actions 533px, no appbar overflow; topbar Compact button visible 30px, `aria-pressed=true`, title `Compact toolbar is on — click for normal height`.
- **1366×700 toggle off/on:** off → class removed, appbar 54px, ribbon 45px, status 34px, title 535px, actions 743px, no overflow, `aria-pressed=false`, pref `'0'`, title `Compact toolbar — more writing space`; on → compact sizes again (`46/39/28`), `aria-pressed=true`, pref `'1'`.
- **1366×900 with explicit compact (`'1'`):** stays compact immediately (appbar 46px, ribbon 39px) and after a fresh page load + editor open (pref `'1'`, pressed true). Toggling off at 900 gives normal sizes (`54/45`) and pref `'0'`.
- **1366×700 with explicit normal (`'0'`):** stays normal (appbar 54px, ribbon 45px, title 535px, pref `'0'`, pressed false) despite short viewport; explicit choice overrides auto.
- **1000×700 More menu (pref `'0'`, normal):** topbar Compact button `display:none`; More menu items: `Switch to dark theme` (menuitem), **Compact toolbar** (`menuitemcheckbox`, `aria-checked=false`), `Reload` (disabled), `Download HTML`; menu rect `645–845 × 50–198` inside viewport, initial focus first item. Clicking Compact toolbar → compact on (`is-compact-toolbar` true, appbar 46px), pref `'1'`, menu closed, focus returned to `More actions`. Reopened: Compact toolbar `aria-checked=true` with check icon; ArrowDown sequence `Switch to dark theme → Compact toolbar → Download HTML` (skips disabled Reload); Escape closed menu and returned focus to `More actions`.
- **375×700 (fresh, no saved preference):** auto compact (`is-compact-toolbar` true), appbar 77px, no appbar/page horizontal overflow, topbar Compact button hidden, More visible; More menu has 4 items (Switch to dark theme, Compact toolbar `menuitemcheckbox aria-checked=true`, Reload, Download HTML), rect `21–221 × 76–224` inside viewport; Escape closed; clean editor closed.
- **Cleanup:** removed `ams_word_compact_toolbar`; fresh load at 1366×700 auto compact again (`pref null`, compact true, pressed true, no overflow); clean editor closed, no dialog; viewport left at 1366×700 on reader page.
- **Server state:** page attachments 7 (baseline), `zz-%` rows 0, uploads 89 files (baseline); no page saves from tests.
- **Deploy:** Testing `:8030` deploy gate passed (ferry live E2E 36 passed). Testing build `e973b7b` (working tree); Production `:80` untouched (`513aac2`).
- **Changed files (uncommitted; commit/push not requested):** `frontend/src/components/EditorIcons.tsx`, `frontend/src/components/ManualEditor.tsx`, `frontend/src/index.css`, this plan doc.

## 22. Fresh-eyes review — Section 15–18 UI changes (compact mode, overflow menu, top bar/ribbon icons; Testing :8030)

Reviewed `ManualEditor.tsx`, `TiptapEditor.tsx`, `EditorIcons.tsx`, and `index.css` on Testing `:8030`. Removed small dead/redundant code and added stable accessible names for top bar buttons whose text labels hide in compact/mobile mode. No backend/DB change. Production `:80` untouched (`513aac2`).

### 22.1 Cleanup and fixes

- **Removed `.word-more-btn` class and CSS rule.** It only set `padding: 0 10px` (1px different from `.word-abtn` padding); the More trigger now uses plain `.word-abtn`.
- **Removed dead `font-size: 15px` from `.word-icon-btn`.** Compact/Theme/Close icon buttons contain only SVG, so the font-size did nothing. `.word-logo { font-size: 15px }` is a different rule and stays.
- **Simplified `.word-rb-menu`.** Was `{ left: auto; right: 8px; top: calc(100% + 6px); min-width: 170px; max-width: calc(100vw - 16px); }`. `left:auto` is default, and `top` + `max-width` repeated `.word-more-menu` (the Insert dropdown always has both classes). Now `{ right: 8px; min-width: 170px; }`; surface, padding, z-index, `top: calc(100% + 6px)`, and `max-width: calc(100vw - 16px)` come from `.word-more-menu`.
- **Removed duplicate More-menu item queries.** Added module helper `moreMenuItems(root)` and used it in the open-focus effect, trigger ArrowDown/ArrowUp handler, and menu keydown handler. Moved the compact preference key to module constant `COMPACT_PREF_KEY`.
- **Removed duplicate Escape branch in `onMoreMenuKeyDown`.** The window keydown listener already closes the menu and returns focus to the More button; keydown from a menu item bubbles to it. Arrow/Tab handling in the menu is unchanged.
- **Accessible names for collapsed/icon-only top bar buttons.** In compact mode Preview/Reload/Download hide their text; at ≤760px Info/History also hide text. Added explicit `aria-label`: History → `Version history`; Screenshots → `Screenshots on this page (${shotCount}/20)` (previously the button had only `7/20` + aria-hidden icon); Preview → `Preview` / `Back to edit` (and its `title` now also changes to `Back to edit` in preview mode); Reload → `Reload last saved`; Download → `Download HTML`. Compact, Theme, More, Close already had labels.
- **Icon/CSS usage audit.** All 25 `EditorIcons` cases are referenced in `ManualEditor.tsx`/`TiptapEditor.tsx`; all `.word-*` classes in `index.css` are referenced in those components.
- **Kept on purpose:** image/table floating panel headings still use small glyphs (`🖼 Edit image`, `▦ Table`) and the four image wrap-direction buttons use `◀ ▶ ● ■`. These are panel labels, not top bar/ribbon buttons; optional follow-up if a fully glyph-free UI is wanted.

### 22.2 Verification (Testing :8030)

- **1366×700 fresh, `ams_word_compact_toolbar` absent:** auto compact on (`is-compact-toolbar` true, pref `null`), appbar 46px, no appbar overflow. Top bar has 11 buttons, each with an SVG icon (Save is text-only): labels/titles: `Page info`, `Version history`, `Screenshots on this page (7/20)`, `Preview`, `Reload last saved` (disabled when clean, title explains why), `Download HTML`, `Compact toolbar`, `Switch to dark theme`, `More actions`, Save `✓ Saved`, `Close editor`. More trigger class is now `word-abtn` (no `word-more-btn`).
- **Preview toggle:** clicked Preview → button became `aria-label="Back to edit"`, title `Back to edit`, `aria-pressed=true`, compact button 36×30; clicked again → `Preview`, `aria-pressed=false`.
- **1000×700 More menu:** More display `flex`; all four `.word-appbar-secondary` buttons `display:none`; menu rect `660–860 × 44–192` inside viewport; items `Switch to dark theme`, `Compact toolbar` (`menuitemcheckbox`, `aria-checked=true` with check icon), `Reload` (disabled), `Download HTML`; initial focus first item; ArrowDown/Up sequence `Switch to dark theme → Compact toolbar → Download HTML → Compact toolbar` (disabled Reload skipped); Escape from a focused menu item (bubbles to the window listener) closed the menu, `aria-expanded=false`, focus returned to `More actions`; outside click closed the menu.
- **820×700 Insert dropdown after `.word-rb-menu` cleanup:** compact ribbon 75px, no ribbon/page overflow; Insert trigger `672–751 × 51–79`; dropdown computed `position:absolute`, `right:8px`, `top:80px`, `min-width:170px`, `max-width:804px`; rect `617–787 × 126–240` inside viewport, same as section 19; items Link / Table / Image; Escape closed it.
- **Server state:** page attachments 7 (baseline), `zz-%` rows 0, uploads 89 files (baseline); no page saves from tests. Clean editor closed (no dialog), preference key absent, viewport left at 1366×700 on reader page.
- **Deploy:** Testing `:8030` deploy gate passed (ferry live E2E 36 passed). Testing build `e973b7b` (working tree); Production `:80` untouched (`513aac2`).
- **Changed files (uncommitted; commit/push not requested):** `frontend/src/components/EditorIcons.tsx`, `frontend/src/components/ManualEditor.tsx`, `frontend/src/components/TiptapEditor.tsx`, `frontend/src/index.css`, `frontend/src/components/ConfirmDialog.tsx`, this plan doc.

## 23. Fresh-eyes review — Section 15–19 deduplication and cleanup (Testing :8030)

Reviewed the Section 15–19 editor UI work (base commit `781da97`) for unneeded code and duplicate branches. Removed duplicated handlers/threshold checks in `ManualEditor.tsx` and `TiptapEditor.tsx`; no behavior change intended. No backend/DB change. Production `:80` untouched (`513aac2`). This pass, together with the linked SVG wrap-icon and Manage-tab work and this plan update, was committed in `40047a1` and pushed to `origin/main`; current build status is in section 29.

### 23.1 Cleanup

- **Compact viewport threshold:** initial compact state now uses `window.matchMedia('(max-height: 760px)').matches`, and the effect callback uses the existing `mq.matches` instead of repeating `window.innerHeight <= 760`. Same threshold as before, one source of truth.
- **More menu resize handler:** `onMq` now uses the existing `mq.matches` from `matchMedia('(max-width: 1100px)')` instead of calling `window.matchMedia` again on every resize.
- **Reload branch deduplicated:** added `requestReload()` (`if (dirty || conflict) setConfirmReload(true); else void reloadLatest();`) and used it for both the top-bar Reload button and the More menu Reload item.
- **More menu Tab handler:** now calls the existing `closeMoreToTrigger()` instead of repeating `setMoreOpen(false); moreBtnRef.current?.focus();`.
- **Insert actions deduplicated in `TiptapEditor.tsx`:** added `insertLinkAction()`, `insertTableAction()` and `insertImageAction()` and used them for both the wide ribbon buttons (Link/Table) and the compact Insert dropdown items (Link/Table/Image). Removed duplicate inline table-insert chain and duplicate Link/Image handlers.
- **Removed redundant `aria-pressed={insertMenuOpen}` on the Insert trigger.** A menu button with `aria-haspopup="menu"` + `aria-expanded` does not need a pressed state; this now matches the More menu trigger.
- **Audits:** all `.word-*` CSS classes still match component usage (no unused classes; the pre-existing `word-counts` footer class has no CSS rule and was not touched); all 25 `EditorIcons` cases remain used; no leftover `discardArmed`/dead branches.

### 23.2 Verification (Testing :8030)

- **Deploy:** Testing `:8030` deploy gate passed (ferry live E2E 36 passed). At the original verification Testing `/api/build` backend showed `781da97`; after the later pushed commits/testing deploys it is `39ee306` at this plan update (section 29); Production `/api/build` remains `513aac2`.
- **1366×700 compact mode (fresh, pref null):** compact true, appbar 46px. Toggle off → compact false, appbar 54px, pref `0`; toggle on → compact true, appbar 46px, pref `1`. Cleared preference; after dispatching `resize` at 1366×900 → compact false, appbar 54px, `mq.matches=false`; back at 1366×700 after `resize` → compact true, appbar 46px, pref null. (Preview resize does not emit native window events, so `resize` was dispatched manually as in earlier sections.)
- **Dirty Reload dedupe (1366×700):** title edit made Save `Save` enabled and Reload enabled; top-bar Reload opened dialog title `Reload saved version?`; Escape closed it, dirty state stayed. At 1000×700 More menu had all four items enabled (Reload now enabled): clicking menu Reload opened the same dialog, menu closed, initial focus `Cancel`; Escape closed dialog and focus returned to `More actions`. More menu Tab synthetic closed menu and focused `More actions`. Close editor opened alertdialog `Close without saving?`; `Discard and close` closed editor, draft keys `[]`.
- **820×700 Insert dropdown dedupe:** compact ribbon 75px, no overflow; Insert trigger `aria-label="Insert"`, `aria-haspopup="menu"`, `aria-expanded=false`, no `aria-pressed` attribute. Opened menu inside viewport with items Link / Table / Image. Link → opened `Add link` dialog with focus on `Link URL`, Insert menu closed; Escape closed dialog. Table → inserted one `.ProseMirror table`, menu closed. Image (wrapped `HTMLInputElement.prototype.click` spy) → file input click count 1, menu closed. Closed dirty editor via `Close without saving?` → `Discard and close`; editor closed, draft keys `[]`, no page save.
- **Server state:** page attachments 7 (baseline), `zz-%` rows 0, uploads 89 files (baseline); preference key null; viewport left at 1366×700 on reader page.
- **Changed files (committed in `40047a1`, pushed to `origin/main`):** `frontend/src/components/ManualEditor.tsx`, `frontend/src/components/TiptapEditor.tsx`, this plan doc; `40047a1` also included the linked `EditorIcons.tsx`, `index.css` and `ManualManage.tsx` changes. `40047a1` replaced `781da97` as HEAD; the previously untracked docs/scripts and `frontend/tsconfig.tsbuildinfo` were committed later in `39ee306`.

## 24. UI proposal — separate tabs for Review reminders and Manual insights (implemented in section 26)

Idea raised: give **Review reminders** and **Manual insights** each a separate tab in Manual Manage instead of stacking both cards on the Pages screen.

### 24.1 Recommendation

**Agree — separate tabs are a better fit now.** In `frontend/src/pages/ManualManage.tsx`, the page currently shows the search/filter card, the Review reminders card (`remindersOpen` defaults to `true`), the Manual insights card (`insightsOpen` defaults to `true`), and only then the chapter/page tree. On a 1366×700 screen both open cards push the page list below the fold, and the two cards serve different jobs: reminders are a maintenance queue; insights are reading/content feedback.

Recommended structure: **3 tabs** at the top of Manual Manage:

- **Pages** (default): search, status filter chips, sort select and the chapter/page tree (current behavior unchanged).
- **Review reminders** (tab badge: `needReview.length`): counts (`မစစ်ရသေးပါ` / `၆ လကျော်ပြီ` / total), oldest-first list with `Edit` and `✓ Mark reviewed`. The existing `စစ်ဆေးရန်လိုသောစာမျက်နှာများ` action can stay as a shortcut that opens the Pages tab with the `stale` filter already set.
- **Manual insights** (optional badge: feedback issue count): Refresh + the three columns (top viewed pages, zero-result searches, feedback status); clicking a page still opens its feedback modal.

Details that make the tabs work well:

- Put counts in the tab labels so users still see pending work without opening the tab.
- Use accessible tabs: `role="tablist"` / `role="tab"` / `aria-selected`, with Left/Right arrow key support and `role="tabpanel"` for content.
- Keep the active tab in the URL query (for example `?tab=pages|reminders|insights`) so refresh/back keeps context; optional but low cost.
- Smaller alternative: two top-level tabs only (`Pages` + `Review & insights` with sub-tabs) if the team prefers fewer top-level tabs. With both cards open by default, three tabs are cleaner and easier to scan on laptop screens.

### 24.2 Scope and status

- **Implemented on Testing `:8030` — see section 26** (originally recorded as a proposal; no backend/DB change; Production `:80` untouched). The implementation was committed in `40047a1` and pushed to `origin/main`.
- Verified on Testing `:8030` at 1366×700 and 375px: tab wrapping, keyboard/focus, aria roles, reminder count/list, insights Refresh, URL deep link and the shortcut to filtered Pages; `✓ Mark reviewed` was not clicked to keep the DB unchanged (buttons present/enabled).

## 25. Image/table panel headings and image wrap buttons — glyphs replaced with EditorIcons SVG (Testing :8030)

Replaced the remaining glyphs `🖼`, `▦` and `◀ ▶ ● ■` in the Tiptap image/table floating panels with the shared EditorIcons SVG set. No backend/DB change. Production `:80` untouched (`513aac2`). Committed in `40047a1` (pushed to `origin/main`); the fresh-eyes CSS cleanup followed in `2d99553`.

### 25.1 Implemented

- **`EditorIcons.tsx`:** added four wrap-direction icons (`wrapLeft`, `wrapRight`, `wrapCenter`, `wrapBlock`) showing a small image block with text lines (left/right float, centered image, own-row block). Icon set now has 29 icons.
- **`TiptapEditor.tsx`:**
  - `WRAP_OPTIONS` now carries icon names (`wrapLeft`, `wrapRight`, `wrapCenter`, `wrapBlock`) instead of glyphs. Each wrap button renders `<EditorIcon name={icon} />`, and now has `aria-label={title}` and `aria-pressed={imgWrap === key}` (previous buttons had only `title`).
  - Image panel heading uses `<EditorIcon name="image" /> Edit image`; Table panel heading uses `<EditorIcon name="table" /> Table`; both wrapped in `.word-float-title` so the icon and text align.
  - Grep confirms no `🖼`, `▦`, `◀`, `▶`, `●`, `■` characters remain in `TiptapEditor.tsx`.
- **`index.css`:** added `.word-float-title { display: inline-flex; align-items: center; gap: 6px; }`; `.word-wrap-grid button` is now inline-flex and centers its SVG.

### 25.2 Verification (Testing :8030, 1366×700)

- **Deploy:** Testing `:8030` deploy gate passed (ferry live E2E 36 passed). At the original verification Testing `/api/build` backend showed `781da97`; after the later pushed commits/testing deploys it is `39ee306` at this plan update (section 29); Production `/api/build` remains `513aac2`.
- **Image panel (clicked first image in editor):** panel `.word-photo` rect `1056–1344 × 115–688` inside viewport; heading `.word-float-title` text `Edit image`, 1 SVG icon, no glyph; heading rect `1069–1156 × 130–150`. Wrap buttons 4: each `63×30`, text empty, 1 SVG icon each, `title` + `aria-label` = `Float left, text wraps on the right` / `Float right, text wraps on the left` / `Centered, no text wrap` / `Own row, left aligned, no text wrap`. Initial state: Float left `is-active`, `aria-pressed=true`; clicked Float right → it became `is-active` with `aria-pressed=true` and the other three `aria-pressed=false`.
- **Table panel:** clicked ribbon Insert table → 1 `.ProseMirror table`; panel `.word-table-panel` rect `215–491 × 264–634` inside viewport; heading `.word-float-title` text `Table`, 1 SVG icon (stroke inherits `rgb(31, 41, 55)`), no glyph; heading rect `228–282 × 279–299`.
- **Close/cleanup:** dirty close opened `Close without saving?` alertdialog; `Discard and close` closed editor; draft keys `[]`; no page save.
- **Server state:** page attachments 7 (baseline), `zz-%` rows 0, uploads 89 files (baseline); preference key null; viewport left at 1366×700 on reader page.
- **Changed files (committed in `40047a1`, pushed to `origin/main`; CSS cleanup in `2d99553`):** `frontend/src/components/EditorIcons.tsx`, `frontend/src/components/ManualEditor.tsx` (section 23 dedupe), `frontend/src/components/TiptapEditor.tsx`, `frontend/src/index.css`, `frontend/src/pages/ManualManage.tsx`, this plan doc. `40047a1` replaced `781da97` as HEAD.

## 26. Manual Manage tabs — Pages / Review reminders / Manual insights implemented (Testing :8030)

Implemented section 24 on Testing `:8030`: Review reminders and Manual insights are separate tabs, with Pages as the default. No backend/DB change. Production `:80` untouched (`513aac2`). Implementation committed in `40047a1` and pushed to `origin/main`.

### 26.1 Implemented (`frontend/src/pages/ManualManage.tsx`)

- **URL-backed tabs** with `useSearchParams`: `?tab=reminders` or `?tab=insights`; no `tab` param means Pages. Switching uses `replace` so history stays clean; unknown values fall back to Pages. Existing query params are preserved.
- **Accessible tabs:** `role="tablist"` (`aria-label="Manual manage sections"`) with three `role="tab"` buttons (`manage-tab-pages|reminders|insights`, `aria-selected`, `aria-controls`, roving `tabIndex` 0/-1). ArrowLeft/ArrowRight wrap, Home and End move selection and focus. Each panel is a `role="tabpanel"` section (`manage-panel-*`, `aria-labelledby`) with `hidden` when inactive.
- **Tab badges:** Review reminders shows `needReview.length` (amber when >0, gray when 0; 16 on Testing); Manual insights shows feedback issue count (red) only when >0 (1 on Testing). Deduplicated the issue count calculation that was repeated in the PageHeader Issues button; both use `issueCount`.
- **Pages panel:** search/filter/sort card, loading/empty states and chapter/page tree moved into the Pages panel. New `showStalePages()` switches to Pages, sets the `stale` filter and focuses the Pages tab; bound to the `စစ်ဆေးရန်လိုသောစာမျက်နှာများ` shortcut in Review reminders.
- **Review reminders panel:** summary counts + oldest-first list with `Edit` / `✓ Mark reviewed`; added loading and no-pages messages; removed the redundant collapse toggle (`remindersOpen` state) since the tab itself now shows/hides the list; list max height changed to `max-h-[60vh]`.
- **Manual insights panel:** Refresh + three columns wrapped in panel; removed the collapse toggle (`insightsOpen` state). Feedback modal links, page links, loading and error states are unchanged.
- Other modals and actions (Edit, + New chapter, feedback inbox, move/add/delete, Issues inbox) remain outside the panels and unchanged.

### 26.2 Verification (Testing :8030)

- **Deploy:** Testing `:8030` deploy gate passed (ferry live E2E 36 passed). At the original verification Testing `/api/build` backend showed `781da97`; after the later pushed commits/testing deploys it is `39ee306` at this plan update (section 29); Production `/api/build` remains `513aac2`.
- **1366×700 default (`/manual/manage`):** PageHeader `Manual Pages`; tablist label `Manual manage sections`; 3 tabs: Pages (selected `true`, tabIndex 0), Review reminders (`16`), Manual insights (`1`); all `aria-controls` point to existing panels; only `manage-panel-pages` is visible; Pages panel rect height 1763px at top 214px, chapter tree directly under filters. Screenshot of Pages tab looked correct.
- **Review reminders click:** URL gained `tab=reminders`; only `manage-panel-reminders` visible; 16 list items, 16 `Edit` + 16 `✓ Mark reviewed` buttons; summary `မစစ်ရသေးပါ 16 · ၆ လကျော်ပြီ 0 — စုစုပေါင်း 16`; shortcut button present; collapse button gone. Screenshot looked correct.
- **Manual insights click:** URL `tab=insights`; only `manage-panel-insights` visible; three column headings (`အများဆုံးကြည့်တဲ့ စာမျက်နှာ`, `0 result ရှာမှုများ`, `Feedback status`); only `↻ Refresh` action; content loaded.
- **Keyboard:** from insights ArrowLeft → reminders selected + focused, URL `tab=reminders`; Home → Pages selected + focused, tab param removed; ArrowRight → reminders; End → insights; ArrowRight from insights wraps → Pages. Focus, selection, URL and visible panel followed every step.
- **Shortcut:** in reminders clicked `စစ်ဆေးရန်လိုသောစာမျက်နှာများ` → Pages selected + focused, URL tab param removed, status filter `Stale` `aria-pressed=true`, 10 chapter cards shown for stale pages. (Visible chip label later changed to `Needs review` in section 28.5; internal key `stale` is unchanged.)
- **Deep link + Refresh:** fresh load `/manual/manage?cb=tab2&tab=insights` → insights selected and visible; clicking Refresh completed and returned to `↻ Refresh` with 3 columns and 7 top-viewed rows.
- **375×700:** no page horizontal overflow; tablist wraps into 2 rows (height 81px) with all tabs inside viewport (Pages `12–73`, Review reminders `77–241`, Manual insights `12–159` on row 2); each panel 341px wide with no horizontal overflow; insights grid is a single 315px column; reminders panel no overflow and `Edit` / `✓ Mark reviewed` buttons inside viewport.
- **Not done / cleanup:** did not click `✓ Mark reviewed` in this pass to keep Testing DB unchanged (buttons present and enabled; 16); baseline page attachments 7, `zz-%` 0, uploads 89; viewport restored to 1366×700; left on default Pages tab with clean URL (`/manual/manage?cb=tab2`).
- **Changed files (committed in `40047a1`):** `frontend/src/pages/ManualManage.tsx`, `frontend/src/components/EditorIcons.tsx`, `frontend/src/components/ManualEditor.tsx`, `frontend/src/components/TiptapEditor.tsx`, `frontend/src/index.css`, this plan doc.

## 27. Fresh-eyes review — panel headings and wrap buttons SVG (Testing :8030)

Reviewed the Section 25 SVG change fresh eyes and removed the one unused CSS rule pair found; deployed to Testing `:8030` and re-verified. Production `:80` untouched (`513aac2`).

### 27.1 Review

- **Kept (needed):** `WRAP_OPTIONS` icon names + `EditorIcon` rendering; all four new icons (`wrapLeft`, `wrapRight`, `wrapCenter`, `wrapBlock`) are used by those options; wrap buttons keep `type="button"`, `title`, `aria-label` (accessible name because the SVG is `aria-hidden`) and `aria-pressed`; `.word-float-title` inline-flex + gap 6 keeps one SVG per heading; no old wrap/heading glyphs (`◀ ▶ ● ■ ▦ 🖼`) remain in `TiptapEditor.tsx`.
- **Removed:** `.word-wrap-grid button` had `font-size: 11px` (dead now that buttons contain only an SVG, no text) and `padding: 0 2px`; removed the font-size and changed padding to `0`. No other redundant code found in the heading/wrap SVG change in `TiptapEditor.tsx` or `EditorIcons.tsx`.
- **Not changed:** close button `×` in panel headers is outside this change.

### 27.2 Verification after deploy (Testing :8030)

- **Deploy:** Testing deploy gate passed (ferry live E2E 36 passed). Testing `/api/build` backend `40047a1`; Production `/api/build` remains `513aac2`.
- **1366×700, `/manual/back-to-head-office?cb=s27` → Edit → select an image:** `.word-photo` panel rect `1056–1344 × 115–688` (288px wide); heading `.word-float-title` text `Edit image`, rect `1069–1156 × 130–150` (87×20), 1 SVG icon; 4 wrap buttons each `63×30` at `y=274–304`, `display:flex`, `padding:0`, no text inside, each 16×16 SVG centered (`e.g.` first button `1069–1132`, SVG `1092–1108`, button center y289 vs SVG center y288.5); buttons have `title`/`aria-label` and `aria-pressed` (`[true,false,false,false]` initially); clicking the second wrap button switched pressed state to `[false,true,false,false]` and `is-active`; screenshot looked correct (SVG icons centered in buttons).
- **Table panel:** clicked toolbar `Table` → 1 `.ProseMirror table` inserted and `.word-table-panel` appeared; heading `.word-float-title` text `Table`, rect `895–950 × 279–299` (54×20), 1 SVG icon, no glyph. Table panel checked by DOM only; the image panel was the one visually screenshot-checked.
- **Cleanup/state:** `Discard and close` closed the editor without saving (no alertdialog, no `.ProseMirror`, draft keys `[]`); server baseline unchanged: page attachments 7, `zz-%` 0, uploads 89; viewport stayed 1366×700; URL `/manual/back-to-head-office?cb=s27`.
- **Git:** The SVG change itself was already included in `40047a1`. This review + the remaining uncommitted repository files were committed and pushed to `origin/main` after this update; no deploy was run after the commit.

## 28. Pages tab UI/UX review and compact empty chapters (Testing :8030)

Reviewed the Pages tab of Manual Manage on Testing `:8030` at 1366×700 and 375×700. Two fixes were implemented; the rest are recorded as follow-ups.

### 28.1 Findings and recommendations

- **Empty chapters dominate the list — fixed:** 10 of 12 chapters have no child pages. Each empty chapter used 103px on desktop (171–195px on phone) because a second row `No pages yet — + Add first page` repeated the header `+ Page` button. The first chapter with pages started at y637, just below the 700px viewport; on phone the first page tree was far down. **Implemented:** removed the second row and its duplicate button; show a muted `No pages yet` label inline in the chapter header; keep the single `+ Page` action.
- **No count feedback for search/filter — fixed:** search and status filters changed the cards with no count of what matched. **Implemented:** a small live summary line under the filter card (`aria-live="polite"`): `12 chapters · 7 pages` normally, `Showing X of 12 chapters · Z of 7 pages` when search or filter is active.
- **Follow-ups (not implemented in this pass):**
  - ~~Status filter labels overlap~~ — **resolved in section 28.5:** the combined chip is now `Needs review` with a tooltip, the two subset chips are separated after a divider, and row badges no longer duplicate `Stale` with `မစစ်ရသေးပါ`.
  - Search/filter/sort state is not stored in the URL (tabs are); reload or back loses it. Could sync like `?tab=`.
  - On 375px the filter card is 190px tall (chips wrap to 2 rows, sort on a third row), so the list still starts low; consider collapsible filters or a compact phone layout.
  - Optional: sticky filter bar for very long manuals.

### 28.2 Implementation (`frontend/src/pages/ManualManage.tsx`)

- Added `countVisiblePages()` / `visiblePageCount` / `totalPages` (recursive count of visible child pages under visible chapters; total rows with `parentId`).
- Added the live summary line between the filter card and the card list (only when not loading and at least one chapter exists).
- In `visibleChapters.map`, computed `hasChildPages = childrenOf(chapter.id).length > 0`; inline `No pages yet` label in the chapter header when empty; removed the separate empty-chapter row with `+ Add first page` (kept the `No pages match the current search or filter.` row for chapters with children that are all filtered out).
- No API, backend, tab, filter, sort, menu, modal or page-row behavior change.

### 28.3 Verification (Testing :8030)

- **Deploy:** Testing deploy gate passed (ferry live E2E 36 passed). Testing `/api/build` backend `39ee306`; Production `/api/build` remains `513aac2`.
- **1366×700, `/manual/manage?cb=s28b`:** summary `12 chapters · 7 pages` at `y292–308`; 12 chapter cards; empty chapters are now 63px high (was 103px); `+ Add first page` buttons count 0; each empty chapter shows inline `No pages yet`; first page-tree card (`ကားတောင်းခံခြင်း`) starts at `y541` and its first 2 child pages are visible inside the 700px viewport; document height 1625px (was 2001px); screenshot reviewed.
- **Search/filter:** search `Web Browser` → summary `Showing 1 of 12 chapters · 1 of 7 pages`, 1 chapter card, `Clear` button appears; clicked `Clear` → summary restored and search empty. Filter `Stale` → `Showing 10 of 12 chapters · 6 of 7 pages`, 10 cards, `aria-pressed=true`; `All` → restored `12 chapters · 7 pages`. Search `zzzz-no-match` → `Showing 0 of 12 chapters · 0 of 7 pages`, empty-search card shown, `Clear search and filters` restored 12 cards.
- **375×700:** no page horizontal overflow (`documentElement.scrollWidth` 365 vs viewport 375; panel client/scroll width 341; card width 341); summary at `12–353 × 560–576`; empty chapter cards 131–155px high (was 171–195px); `No pages yet` wraps inside the header without overflow; screenshot reviewed.
- **Cleanup/state:** no DB writes; server baseline unchanged: page attachments 7, `zz-%` 0, uploads 89; viewport restored to 1366×700; page left on `/manual/manage?cb=s28b` with default Pages tab and no filters.
- **Changed files (committed and pushed in the follow-up commit on `origin/main`):** `frontend/src/pages/ManualManage.tsx`, this plan doc (which also updates sections 23–26 to the pushed `40047a1` state and adds section 29). No deploy was run after that commit; Testing backend remains `39ee306` at build check.

### 28.4 Fresh-eyes follow-up (Testing :8030)

- **Review:** re-reviewed the Section 28 changes. Kept `countVisiblePages()` / `visiblePageCount` / `totalPages` (needed for recursive sub-page counts and for chapters kept as ancestors by search), the inline `No pages yet` label (empty-state cue after removing the second row), and the `aria-live="polite"` summary. Corrected the earlier note: live data has **10 of 12** empty chapters, not 9.
- **Cleanup:** removed the redundant `!hasChildPages ? null : ...` branch; the child area now renders only with `hasChildPages && (...)`. Changed the summary line padding from `px-1` to `px-3` so its text aligns with card content (desktop text left 100px vs card title 101px; phone 24px vs 25px). No behavior change other than that alignment.
- **Deploy:** Testing `:8030` deploy gate passed (ferry live E2E 36 passed). Testing `/api/build` backend `4ab43e3`; Production `/api/build` remains `513aac2` (untouched). No backend/DB change.
- **1366×700, `/manual/manage?cb=s31b`:** summary `12 chapters · 7 pages` at `y292–308`, computed `padding-left: 12px`, text left 100 vs card left 88 / card title 101; 12 chapter cards, 10 empty chapters showing inline `No pages yet`, `+ Add first page` 0, empty card 63px, document height 1625px; screenshot reviewed. Filter `Published` → `Showing 11 of 12 chapters · 7 of 7 pages` (11 cards); `All` → restored. Search `Web Browser` → `Showing 1 of 12 chapters · 1 of 7 pages` (1 card); `Clear` → restored. Existing no-match row branch kept intact in code (not exercised by current data because no chapter has only-filtered-out children).
- **375×700:** no horizontal overflow (`documentElement.scrollWidth` 365 vs viewport 375; panel client/scroll width 341; card width 341); summary text left 24 vs card title 25; empty cards 131–155px; document height 3269px.
- **State:** fixture rows 0; page attachments 7; `zz-%` attachment rows 0; uploads 89; browser left at 1366×700 on `/manual/manage?cb=s31b`, default Pages tab, no filters.
- **Changed files (uncommitted; commit/push not requested this pass):** `frontend/src/pages/ManualManage.tsx`, `frontend/src/components/ManualEditor.tsx` (section 30), this plan doc. HEAD remains `4ab43e3`; Testing backend build remains `4ab43e3` (frontend serves the working tree).

### 28.5 Filter clarity follow-up — `Stale` → `Needs review` (Testing :8030)

- **Problem:** the old `Stale` chip was the union of never checked and older than 6 months, so it overlapped with `မစစ်ရသေးပါ` and `၆ လကျော်`; rows also showed both a `Stale` badge and `မစစ်ရသေးပါ` for never-checked pages.
- **Fix (`frontend/src/pages/ManualManage.tsx`):**
  - Renamed the visible combined chip from `Stale` to **`Needs review`**; kept the internal `statusFilter` key `'stale'`, `isStale()`, `showStalePages()` and all handlers unchanged so the Review reminders shortcut and earlier plan references to the `stale` key still work.
  - Added tooltips to all five chips: `All`, `Published`, `Needs review` (“Not checked yet, or last checked more than 6 months ago (both groups after the divider)”), `မစစ်ရသေးပါ` (“Never checked”), `၆ လကျော်` (“Last checked more than 6 months ago”).
  - Added a vertical divider between `Needs review` and the two subset chips on desktop (`sm:block`; hidden below `sm` so wrapping on phones does not leave a stray line).
  - Row badges are now mutually exclusive: never-checked rows show only `မစစ်ရသေးပါ`; rows checked more than 6 months ago show `၆ လကျော်` plus the date/reviewer; no `Stale` badge remains in the Pages panel.
- **Plan reference check:** section 10.2’s historical chip list and sections 24/26/28.1/28.3/28.4 references checked; the internal `'stale'` key and `showStalePages()` are unchanged. Section 26.2 has a note that the visible label is now `Needs review`. Review reminders shortcut still opens Pages with the combined filter and focuses the Pages tab.
- **Verification (Testing `:8030`, deploy gate passed, ferry 36 passed; Testing `/api/build` backend `4ab43e3`; Production `/api/build` remains `513aac2` untouched):**
  - **1366×700, `/manual/manage?cb=s32d`:** chips `All / Published / Needs review / မစစ်ရသေးပါ / ၆ လကျော်`, each with tooltip, `Needs review` width 97px; divider `display:block` at `x969–970`, height 20px; no `Stale` text in Pages panel; summary `12 chapters · 7 pages`; 12 cards; never-checked rows show only `မစစ်ရသေးပါ`. Screenshot reviewed.
  - **Temporary old-review state** (set `zz-sticky-footer-check` to `lastCheckedAt = now() - 200 days`, `lastCheckedByName = 'Test Reviewer'`, then reset to `NULL/NULL`): row showed one `၆ လကျော်` badge + `Test Reviewer · 15 Jun 2026`, no `Stale`/`မစစ်ရသေးပါ`. Filters: `Needs review` → `Showing 10 of 12 chapters · 6 of 7 pages` (includes old row), `မစစ်ရသေးပါ` → `Showing 9 of 12 chapters · 6 of 7 pages` (no old row), `၆ လကျော်` → `Showing 1 of 12 chapters · 0 of 7 pages` (old row only), `All` → `12 chapters · 7 pages`. Review reminders summary `မစစ်ရသေးပါ 15 · ၆ လကျော်ပြီ 1 — စုစုပေါင်း 16`; shortcut from reminders → Pages selected + focused, URL `?cb=s32b` (tab removed), pressed chip `Needs review`, summary `Showing 10 of 12 chapters · 6 of 7 pages`, old row included. Reset verified (`lastCheckedAt IS NULL`, `lastCheckedByName IS NULL`).
  - **375×700:** no horizontal overflow (`documentElement.scrollWidth` 365, panel client/scroll 341); chips wrap as 4 + 1 rows within filter group 315px; divider `display:none` (no stray line); summary `12 chapters · 7 pages`; first card top 584px; screenshot reviewed.
  - **Baseline after cleanup:** `manual_sections` 19, `manual_versions` 156, fixture slug 0, page attachments 7, `zz-%` attachment rows 0, uploads 89; browser left at 1366×700 on `/manual/manage?cb=s32d` with `All` selected.
- **Commit/push:** Pages tab changes + this plan update were committed and pushed to `origin/main` (no deploy after the commit; Testing backend stays `4ab43e3`; Production stays `513aac2`). `frontend/src/components/ManualEditor.tsx` from section 30 was not part of this commit.

## 29. Second fresh-eyes check — SVG headings/wrap buttons and git/build state (Testing :8030)

- **Fresh-eyes review:** re-reviewed `TiptapEditor.tsx` (`.word-float-title` headings + `WRAP_OPTIONS` buttons), `EditorIcons.tsx` (`wrapLeft`, `wrapRight`, `wrapCenter`, `wrapBlock`) and `index.css` after section 27. No further unused code found. Kept `type="button"`, `title` + `aria-label` (accessible name; the SVG is `aria-hidden`), `aria-pressed`, `.word-float-title` inline-flex + gap 6 and all four icons (each used by an option). Close button `×` stays outside this change. No code change from this check.
- **Re-verification on current Testing `:8030` at 1366×700, `/manual/back-to-head-office?cb=s29` → Edit → select image:** `.word-photo` panel rect `1056–1344 × 115–688`; heading `Edit image` rect `1069–1156 × 130–150`, 1 SVG, no glyph; 4 wrap buttons each `63×30`, no text, `padding: 0`, `display: flex`, with 16×16 SVGs centered (screenshot reviewed); clicking the second wrap button switched `aria-pressed` to `[false,true,false,false]` and `is-active` followed; `title`/`aria-label` present on all 4. Table: toolbar `Table` → 1 `.ProseMirror table` and `.word-table-panel`; heading `Table` rect `895–950 × 279–299`, 1 SVG, no glyph. `Discard and close` closed the editor without saving (alertdialogs 0, `.ProseMirror` absent, draft keys `[]`); DB baseline unchanged: page attachments 7, `zz-%` 0, uploads 89.
- **Git/build at this update (no deploy):** `40047a1`, `2d99553` and `39ee306` are pushed on `origin/main`; the remaining uncommitted Section 28 `ManualManage.tsx` + plan updates were committed and pushed in the follow-up commit on `origin/main`. Testing `/api/build` backend remains `39ee306` (frontend runs the working tree deployed for section 28; CSS cleanup was deployed and verified in section 27); Production `/api/build` remains `513aac2`. No deploy was run for this commit.

## 30. Version history review — Restore / Delete / Diff + Delete audit (Testing :8030)

Reviewed Version history in Manual Editor on Testing `:8030` and fixed the issues found, then re-reviewed with fresh eyes and added delete audit logging. Frontend `frontend/src/components/ManualEditor.tsx`; backend `backend/src/manual/manual.controller.ts`, `backend/src/manual/manual.service.ts`; no schema change. Production `:80` untouched (`513aac2`).

### 30.1 Findings and fixes

- **Restore failure closed the dialog and lost the inline error:** `ConfirmDialog` keeps itself open when `onConfirm` rejects, but `restoreVersion` caught and rethrew the error while `finally` cleared `confirmRestore`, unmounting the dialog and leaving only a top banner that can be off-screen. Fixed: `restoreVersion` now lets the error reject to `ConfirmDialog` (dialog stays open with the inline error); `confirmRestore` is cleared only on success and while not restoring. Success toast changed from `Version restored — reload the page` to `Version restored` because `onSaved` already reloads the page and closes the editor.
- **Delete closed the confirm dialog before the API call and could fail silently:** previously `onConfirm` closed the dialog immediately, `deleteVersion` caught errors into the global banner only, and there was no busy state. Fixed: `deleteVersion` tracks `deleting`, closes the dialog only on success, lets errors reject to `ConfirmDialog` (inline error, dialog stays open); row Diff/Restore/Delete buttons disable while restoring/deleting; Delete label shows `Deleting…`.
- **Deleting the version shown in Diff left a stale diff panel:** deleting that version now calls `closeDiff()`. `Close diff` now clears diff version/data/error/loading and bumps the request token.
- **Diff race:** clicking Diff on two versions quickly could let the older request overwrite the newer result. Added `diffSeqRef`; stale responses/errors/loading updates are ignored.
- **Diff missed image-only and table-cell changes:** `htmlToDiffLines` ignored `<img>`, so swapping an image with the same text showed “No changes”. It now adds a line `[Image <attachment-id> — <alt>]` for each image and joins table row cells with ` | `; empty-diff message now says `No changes in body text or images between this version and the current editor content.` (Limit: image width/wrap/height/style changes are not shown in line diff.)
- **Version list had no loading/error state:** a failed load left `No earlier versions yet.` showing. Added `versionsLoading` / `versionsError` with `Loading versions…`, inline error and `Retry` button, plus `aria-busy`; version dates now use `fmtDateTime`; closing History clears the open diff.
- **Fresh-eyes review:** reviewed the full `ManualEditor.tsx` diff; removed the duplicated `restoring !== null || deleting !== null` row-button condition (three copies) into one `versionsBusy` value. Kept the dialogs' busy-close guards, diff request token, diff close cleanup, loading/error/retry states and image/table diff lines — each covers a real failure path; no other redundancy found.
- **Delete version audit log:** `DELETE /manual/manage/sections/:slug/versions/:versionId` now passes the signed-in actor (`this.actor(req)`) to `deleteVersion`. After the version is deleted, the service writes `action: 'MANUAL_VERSION_DELETED'`, `module: 'USER_MANUAL'`, `recordId: section.id`, `severity: 'WARNING'`, with `userId`/`username` of the deleter and `oldValue` snapshot `{ slug, versionId, titleEn, status, savedByName, createdAt }`; `newValue` is empty. `AuditService.log` keeps audit failures from breaking the delete, like Restore.

### 30.2 Verification (Testing :8030, 1366×700)

- **Deploy:** Testing deploy gate passed (ferry live E2E 36 passed). Testing `/api/build` backend `4ab43e3`; Production `/api/build` remains `513aac2`. No commit/push requested.
- **Real page `/manual/back-to-head-office?cb=s30`:** opened editor → History → 3 rows with `Diff`/`Restore`/`Delete`; newest Diff showed `Diff — 1 Jan 2027, 15:14:53 → Current` and `No changes in body text or images between this version and the current editor content.` Editor closed cleanly (no alert, draft keys `[]`).
- **Temporary fixture `zz-s30-version-test`** (SQL fixture with 3 versions: current, image-only change, old title/body; deleted after the test):
  - **Diff image-only version:** lines `Current text`, red `-[Image 11111111-1111-4111-8111-111111111111 — Old shot]`, red `-Old caption` (image-only change detected; previously invisible).
  - **Delete newest version with its Diff open:** confirm dialog `Delete this version?`; `Delete version` → rows 3→2, diff panel closed, alertdialogs 0; DB version removed.
  - **Restore failure (simulated via `fetch` rejection):** dialog stayed open with inline `Simulated restore error`; editor stayed open; alertdialogs 0; draft keys `[]`.
  - **Real Restore of old version:** dialog closed, editor closed, page reloaded to `S30 Old Title` with `Old Title / Restored paragraph / Removed line`; DB section `titleEn=S30 Old Title`, `lockVersion 0→1`, `bodyHtml` restored, `bodyJson` null (legacy fixture); pre-restore snapshot created (history now 3 rows), audit `MANUAL_SECTION_RESTORED` recorded; draft keys `[]`.
  - **Load failure (simulated):** History panel showed `Simulated versions load error` + `Retry` (no false empty message); `Retry` loaded 3 rows, `aria-busy=false`.
  - **Delete failure (simulated):** confirm dialog stayed open with inline `Simulated delete error`; rows stayed 3; `Cancel` closed dialog; alertdialogs 0.
  - **Screenshot:** Version history panel with 3 rows (`Diff`/`Restore`/`Delete`) and restored legacy content looked correct (legacy content banner is fixture-specific because its restored version had `bodyJson=null`).
- **Cleanup:** fixture sections/versions/audit deleted; DB back to pre-fixture counts: `manual_sections` 19, `manual_versions` 156, fixture rows 0, fixture audit rows 0; page attachments 7, `zz-%` 0, uploads 89; local/server temp SQL removed; editor closed; viewport 1366×700; URL `/manual/zz-s30-version-test?cb=s30` (fixture gone from DB).

### 30.3 Fresh-eyes review and Delete audit verification (Testing :8030, 1366×700)

- **Deploy:** Testing deploy gate passed (ferry live E2E 36 passed). Testing `/api/build` backend `35c2e0b`; Production `/api/build` remains `513aac2` (untouched). Deployed before the commit; no deploy after the commit.
- **Temporary fixture `zz-s34-version-test`** (3 versions: newest, image-only, old draft; deleted with its audit rows after the test):
  - **History + image diff:** History showed 3 rows (`Diff`/`Restore`/`Delete` enabled, `aria-busy=false`); image-only Diff rendered `-[Image 11111111-1111-4111-8111-111111111111 — Old shot]`, `-Old caption`, `+Current S34 paragraph` and title change `- S34 Image Snapshot / + S34 Audit Test`.
  - **Delete busy state (real DELETE delayed 1.2s via fetch wrapper):** opened Diff for `S34 Newest Snapshot`, clicked Delete → confirm dialog `Delete this version?`; while the request was pending, all 9 version-row buttons were disabled (`Diff`/`Restore`/`Deleting…` etc.), the confirm dialog buttons were disabled (`Cancel`/`Working…`); after success rows went 3→2, the open diff panel closed, the dialog closed, and all row buttons became enabled again.
  - **Delete audit:** DB version `44444444-4444-4444-8444-444444444441` removed; audit row recorded `action=MANUAL_VERSION_DELETED`, `module=USER_MANUAL`, `recordId=33333333-3333-4333-8333-333333333333` (section id), `username=sysadmin`, `userId=07922632-b298-43b8-bddb-9ecde1a0a6d0`, `severity=WARNING`, `newValue=null`, `oldValue={slug:'zz-s34-version-test', versionId:'44444444-...441', titleEn:'S34 Newest Snapshot', status:'PUBLISHED', savedByName:'S34 Author One', createdAt:'2027-01-01T11:11:45.467Z'}`.
- **Cleanup/state:** fixture section (cascade versions) and its 2 audit rows deleted; DB back to baseline: `manual_sections` 19, `manual_versions` 156, `audit_logs` 3200, fixture section/version/audit rows 0; local fixture SQL removed; viewport 1366×700; URL `/manual/manage?cb=s34`. Draft keys empty.
- **Remaining recommendations (not changed):** History is capped at 50 versions with no pagination/load-more; image width/wrap/height/style changes are not shown in diff lines; old legacy versions without `bodyJson` trigger the `Legacy content` banner when restored (existing behavior).
- **Changed files / Git (this review round):** `frontend/src/components/ManualEditor.tsx`, `backend/src/manual/manual.controller.ts`, `backend/src/manual/manual.service.ts`, this plan doc — committed and pushed to `origin/main` as requested; no deploy after the commit. `frontend/src/pages/ManualManage.tsx` (Section 31 URL state) remains uncommitted.

## 31. Pages tab search, status filter and sort persisted in URL (Testing :8030)

Implemented URL query persistence for the Pages tab search, status filter and sort state. Frontend only (`frontend/src/pages/ManualManage.tsx`); no backend/DB/schema change. Production `:80` untouched (`513aac2`).

### 31.1 Implementation

- Removed the local `useState` values for `q`, `statusFilter` and `sortMode`; they are now derived from `useSearchParams`:
  - `q`: search text (`q` param; default empty).
  - `status`: `all | published | stale | never | old` (default `all`). `stale` is the internal key for the visible `Needs review` chip; unknown values fall back to `all`.
  - `sort`: `order | oldest | newest` (default `order`); unknown values fall back to `order`.
- `updatePageParams()` updates the URL with `{ replace: true }` and preserves other params (`tab`, `cb`). Default values are omitted (`q` empty deletes `q`, `status=all` deletes `status`, `sort=order` deletes `sort`). Search updates `q` on each change; filter/sort changes update their param.
- `clearFilters()` deletes `q` and `status` in one update and keeps `sort` (same behavior as before). `showStalePages()` deletes `tab` and sets `status=stale` in one update while keeping `q`/`sort`; it still focuses the Pages tab from the Review reminders shortcut.
- Tab switching (`setActiveTab`) preserves the page params; the active tab stays in `tab`. No per-keystroke history entries are added (replace), while reload and back from another page restore the URL state.

### 31.2 Verification (Testing :8030, 1366×700)

- **Deploy:** Testing deploy gate passed (ferry live E2E 36 passed). Testing `/api/build` backend `35c2e0b`; Production `/api/build` remains `513aac2`.
- **Initial `/manual/manage?cb=s33`:** URL clean; `All`, sort `Tree order`, search empty; summary `12 chapters · 7 pages`; first card `နိဒါန်း`.
- **State to URL:** sort `Oldest check first` → `?cb=s33&sort=oldest` and first card moved to `Telegram Bot ချိတ်ဆက်ခြင်း`; filter `Needs review` → `?cb=s33&sort=oldest&status=stale`, 10 cards, `Showing 10 of 12 chapters · 6 of 7 pages`; search `Bot` → `?cb=s33&sort=oldest&status=stale&q=Bot`, 1 card, `Showing 1 of 12 chapters · 0 of 7 pages`, pressed `Needs review`, sort `oldest`.
- **Reload:** fresh load of `/manual/manage?cb=s33&sort=oldest&status=stale&q=Bot` restored search input `Bot`, pressed chip `Needs review`, sort `oldest`, 1 card and the same summary.
- **Back:** clicked `Open manual` → `/manual/introduction`; `history.back()` restored `/manual/manage?cb=s33&sort=oldest&status=stale&q=Bot` with the same search, filter, sort, card and summary.
- **Clear and reset:** `Clear` from the filtered state → `?cb=s33&sort=oldest` (search/filter cleared, sort kept, 12 cards, `All` pressed); changing sort back to `Tree order` → clean `?cb=s33`, first card `နိဒါန်း`.
- **Tabs and shortcut:** with `q=Bot` and `sort=oldest`, clicking `Review reminders` gave `?cb=s33&sort=oldest&q=Bot&tab=reminders`; clicking `စစ်ဆေးရန်လိုသောစာမျက်နှာများ` returned to Pages selected + focused with URL `?cb=s33&sort=oldest&q=Bot&status=stale` (`tab` removed; `q`/`sort` kept), chip `Needs review` pressed and summary `Showing 1 of 12 chapters · 0 of 7 pages`.
- **Invalid params:** `/manual/manage?cb=s33e&status=bogus&sort=bogus&q=` loaded safely with `All`, `Tree order`, empty search, 12 cards and `12 chapters · 7 pages` (defaults; no crash).
- **Cleanup/state:** no DB writes; baseline unchanged: `manual_sections` 19, `manual_versions` 156, `zz-sticky-footer-check` `lastCheckedAt/BY` null, fixture slug 0, page attachments 7, `zz-%` attachment rows 0, uploads 89; viewport 1366×700; page left on the invalid-param URL after the fallback check.
- **Final release state:** commit `316bb3f` (`fix(manual): persist Pages tab search, filter and sort in URL`) was pushed to `origin/main` and deployed to Testing `:8030`; Production remained `513aac2`.

### 31.3 Final Testing verification at commit 316bb3f (Testing :8030, 1366×700)

- **Deploy:** Testing deployed at `316bb3f`; deploy gate passed (ferry live E2E 36 passed). Testing `/api/build` backend `316bb3f`; Production `/api/build` remains `513aac2` (untouched).
- **URL state:** `/manual/manage?cb=s37` loaded clean (`All`, `Tree order`, empty search, `12 chapters · 7 pages`, first card `နိဒါန်း`); sort `Oldest check first` → `?cb=s37&sort=oldest` (first card `Telegram Bot ချိတ်ဆက်ခြင်း`); `Needs review` → `?cb=s37&sort=oldest&status=stale` (10 cards, `Showing 10 of 12 chapters · 6 of 7 pages`); search `Bot` → `?cb=s37&sort=oldest&status=stale&q=Bot` (1 card, `Showing 1 of 12 chapters · 0 of 7 pages`).
- **Reload/back:** reloading `?cb=s37&sort=oldest&status=stale&q=Bot` restored search `Bot`, chip `Needs review`, sort `oldest`, 1 card and the same summary. `Open manual` → `/manual/introduction`; `history.back()` restored the full URL and state.
- **Tabs/shortcut/Clear:** reminders tab kept page params (`tab=reminders` added); shortcut removed `tab`, kept `q`/`sort`, set `status=stale`, selected + focused Pages tab; `Clear` removed `q`/`status` and kept `sort=oldest`; changing sort back to `Tree order` returned clean `?cb=s37` and first card `နိဒါန်း`. No horizontal overflow; no fixture DB writes (`manual_sections` 19, `manual_versions` 156).
- **Git:** `ManualManage.tsx` committed as `316bb3f`; working tree clean before this Plan update.

## 32. Production deploy — c76d7eb executed and verified

Deployed the production release package (Manual Manage Pages URL state, Version history hardening and Delete audit) on Production `:80` using `scripts/server/deploy-prod.sh` after taking DB and uploads backups. Production now serves checkout commit `c76d7eb`; previous known-good commit `513aac2` remains the rollback reference. No deploy was made after this Plan update.

### 32.1 Release contents and preflight

- **Commits on `origin/main`:** `f9c9058` (Version history hardening + `MANUAL_VERSION_DELETED` audit), `316bb3f` (Pages tab `q`/`status`/`sort` URL persistence) and the Plan doc commits (`c9c0a02` and `c76d7eb` corrected the production build-commit expectation). App code is `316bb3f`; the deploy stamped the checkout commit `c76d7eb` into both images and `/api/build`.
- **Testing evidence:** Testing `:8030` is deployed at `316bb3f`; deploy gate passed (ferry 36 passed); Pages URL state, reload/back, shortcut/tab behavior and Version history Delete audit were verified (Sections 30.3 and 31.3).
- **Pre-deploy Production build:** `/api/build` backend `513aac2`; container stamp `513aac2`; known-good rollback reference `513aac2` (full SHA `513aac253bc13ae15fd7079bfae222f26b7020f7`, verified in repo).
- **Prerequisites checked:** `.env.prod` exists; `scripts/server/deploy-prod.sh` present; no DB schema/migration change in this release (only existing `audit_logs` writes for version deletes and frontend/backend logic).
- **Files in this release:** `frontend/src/pages/ManualManage.tsx`, `frontend/src/components/ManualEditor.tsx`, `backend/src/manual/manual.controller.ts`, `backend/src/manual/manual.service.ts`, this Plan doc; earlier committed sections also include related Manual CSS/SVG/tab changes.

### 32.2 Backup and Production deploy

- **DB backup:** `/opt/admin/backups/ams-prod_2027-01-01_113249.sql.gz` — 127 tables, 1.5M, integrity OK.
- **Uploads backup:** `/opt/admin/backups/ams-uploads_2027-01-01_113250.tgz` — 434 files, 60M, integrity OK.
- **Command:** `cd /opt/admin && ROLLBACK_COMMIT=513aac2 bash scripts/server/deploy-prod.sh` → `EXIT=0`.
- **Deploy log:** checkout `c76d7eb`; backend and frontend images both `c76d7eb`; night-clock test gate suite green at 03:00 Yangon; `/app/uploads` mounted volume OK; build provenance OK; odoStatus active-leg parity + leg history PASS; SSE auth smoke PASS.
- **Post-deploy `/api/build`:** `backend=c76d7eb`, `env=production`; backend and frontend container stamps both `c76d7eb`.
- **Post-deploy health (`/api/health`):** `status=ok`, `db=up`, uploads `ok` (`mounted=true`, `writable=true`, 434 files, 173 DB refs).

### 32.3 Production verification after deploy (1366×700)

- **Manual Pages URL state (`/manual/manage?cb=prod-s40`):** initial URL clean, `All`, `Tree order`, empty search, `7 chapters · 6 pages`, 7 cards, first card `Cover Page`, no horizontal overflow. Sort `Oldest check first` → `?sort=oldest`; `Needs review` → `?sort=oldest&status=stale` (3 cards, `Showing 3 of 7 chapters · 2 of 6 pages`); search `Telegram` → `?sort=oldest&status=stale&q=Telegram` (1 card `ကားတောင်းခံခြင်း`, `Showing 1 of 7 chapters · 2 of 6 pages`). Reload restored search/chip/sort/cards/summary; `Open manual` → `/manual/cover-page`, `history.back()` restored the full URL and state. Reminders tab preserved page params; shortcut removed `tab`, kept `q`/`sort`, set `status=stale`, selected + focused Pages tab. `Clear` removed `q`/`status` and kept `sort=oldest`; sort reset to `Tree order` returned clean URL and first card `Cover Page`.
- **Version history Delete audit:** temporary fixture `zz-s40-version-test` (one version) opened in Production editor → History row 1 → Delete → confirm dialog; dialog closed and panel showed `No earlier versions yet.`. DB version was removed. Audit row recorded `action=MANUAL_VERSION_DELETED`, `module=USER_MANUAL`, `recordId=33333333-3333-4333-8333-333333333340`, `username=sysadmin`, `userId=6a32d231-cd47-4627-a59e-ac353e3688a2`, `severity=WARNING`, `newValue=null`, `oldValue={slug:'zz-s40-version-test', versionId:'44444444-4444-4444-8444-444444444461', titleEn:'S40 Prod Delete Audit Snapshot', status:'PUBLISHED', savedByName:'S40 Prod Author', createdAt:'2027-01-01T11:41:45.957Z'}`.
- **Cleanup:** fixture section, version and its audit rows deleted; Production baseline restored: `manual_sections` 13, `manual_versions` 115, fixture sections 0, `audit_logs` 5996 (fixture audit rows 0). Verification browser session cleared/logged out; Testing `:8030` remains `316bb3f` untouched.
- **Announcement observation (not a deploy defect):** Production announcements table has 5 rows, all `EXPIRED` (`published` 0, `draft` 0, `scheduled` 0); the employee Announcement list requires `PUBLISHED` and inside its publish/end window, so no active announcement is shown. The latest expired notice ended 31 Dec 2026 11:00. Create/publish a new notice or adjust an end date to show one.
- **Git note:** this Plan result update advances `origin/main` after the deploy; Production remains built from `c76d7eb` until the next approved deploy. No deploy was run for this Plan update.