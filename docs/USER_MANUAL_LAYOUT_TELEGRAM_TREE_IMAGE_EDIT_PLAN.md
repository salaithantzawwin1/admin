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
| P2 | Print / PDF check and fix: page breaks, keep image with caption, repeat table headers, page numbers and footer | Print and PDF are main uses of a user manual. Small CSS print rules prevent broken photos, split tables and missing page numbers. |
| P2 | Dock the Edit image panel as a side drawer/column on desktop, and close it on outside click | The floating panel can still cover nearby photos on crowded pages. Docking keeps all content visible while editing and avoids missed clicks. |
| P3 | "Copy link to this heading" button (deep link per heading) | Readers can share one exact step instead of telling a colleague to scroll. Low effort if headings already have ids for the TOC jump. |
| P3 | Manual insights in Manage: top viewed pages, top searches with 0 results, feedback with status | Shows real content gaps and pages that need better wording, so updating the manual is driven by reader needs, not guesswork. |
| P3 | Previous / next page links and related pages at the bottom of a reader page | Helps readers continue to the next step instead of going back to the TOC. Uses existing tree order and needs no new data. |
| P3 | Version diff view in History (highlight added / removed text between two versions) | Reviewers can see what changed between versions at a glance, which makes restore decisions safer. |
| P3 | Check image upload size and auto-compress large screenshots | Large PNG screenshots slow down loading on office Wi-Fi and mobile. Compressing on upload keeps pages fast without changing the stored page text. |
